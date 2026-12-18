import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import http from "node:http";
import crypto from "node:crypto";
import * as yaml from "yaml";
import { handleProtocol, McpTool } from "../src/mcp/protocol";
import { bridgeSource } from "../src/mcp/bridge";
import { contentHash, McpVault, validateMarkdownPath } from "../src/mcp/vault";
import { McpService, MCP_TOOLS, mcpToolsFor } from "../src/mcp/service";
import { parseFindings, setFindingFields } from "../src/data/findings";
import { compileMcpManuscript, renderCompiledManuscript } from "../src/write/manuscript";
import { assertVaultPath, loadDesktopNode, mcpSetupSnippets, McpHttpServer } from "../src/mcp/http";
import { DEFAULT_SETTINGS } from "../src/types";
import { CiteEngine } from "../src/cite/csl";

async function protocolChecks(): Promise<void> {
  const tools: McpTool[] = [{
    name: "echo",
    description: "Return text.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
  }];
  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => ({ name, ...args });

  const init = await handleProtocol(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    tools,
    call
  );
  assert.equal(init?.result?.protocolVersion, "2025-06-18");
  assert.equal((init?.result?.serverInfo as Record<string, unknown>).name, "rag-obsidian");
  assert.match(String(init?.result?.instructions), /get_reference_source.*save_reference_summary/);
  const defaultInit = await handleProtocol({ jsonrpc: "2.0", id: 10, method: "initialize" }, tools, call);
  assert.equal(defaultInit?.result?.protocolVersion, "2025-11-25");
  assert.equal((defaultInit?.result?.serverInfo as Record<string, unknown>).version, "0.6.0");
  const modernInit = await handleProtocol(
    { jsonrpc: "2.0", id: 11, method: "initialize", params: { protocolVersion: "2026-07-28" } }, tools, call
  );
  assert.equal(modernInit?.result?.protocolVersion, "2025-11-25");
  const discover = await handleProtocol({ jsonrpc: "2.0", id: 12, method: "server/discover" }, tools, call);
  assert.equal(discover?.error?.code, -32601);

  const listed = await handleProtocol({ jsonrpc: "2.0", id: 2, method: "tools/list" }, tools, call);
  assert.deepEqual((listed?.result?.tools as McpTool[]).map((t) => t.name), ["echo"]);

  const called = await handleProtocol({
    jsonrpc: "2.0",
    id: "call-1",
    method: "tools/call",
    params: { name: "echo", arguments: { text: "hello" } },
  }, tools, call);
  assert.deepEqual(called?.result?.structuredContent, { name: "echo", text: "hello" });
  assert.equal(JSON.parse(String((called?.result?.content as Array<Record<string, unknown>>)[0].text)).text, "hello");

  const ping = await handleProtocol({ jsonrpc: "2.0", id: 3, method: "ping" }, tools, call);
  assert.deepEqual(ping?.result, {});

  const missing = await handleProtocol({ jsonrpc: "2.0", id: 4, method: "missing" }, tools, call);
  assert.equal(missing?.error?.code, -32601);

  const invalid = await handleProtocol({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { arguments: {} },
  }, tools, call);
  assert.equal(invalid?.error?.code, -32602);

  const failed = await handleProtocol({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "echo", arguments: {} },
  }, tools, async () => { throw new Error("broken"); });
  assert.equal(failed?.result?.isError, true);
  assert.match(String((failed?.result?.content as Array<Record<string, unknown>>)[0].text), /broken/);

  assert.equal(await handleProtocol({ jsonrpc: "2.0", method: "notifications/initialized" }, tools, call), null);
}

function bridgeChecks(): void {
  const source = bridgeSource();
  assert.match(source, /--vault/);
  assert.match(source, /127\.0\.0\.1/);
  assert.doesNotThrow(() => new vm.Script(source, { filename: "mcp-bridge.cjs" }));
}

function distributionSecurityChecks(): void {
  const source = [
    "src/ingest/pdf.ts",
    "src/index/providers/transformers.ts",
  ].filter(fs.existsSync).map((file) => fs.readFileSync(file, "utf8")).join("\n");
  assert.doesNotMatch(source, /new Function\s*\(/, "plugin code must not evaluate downloaded modules");
  assert.doesNotMatch(source, /https:\/\/(?:cdn\.jsdelivr\.net|esm\.sh)/, "runtime dependencies must be bundled");
}

interface FakeFile {
  path: string;
  name: string;
  basename: string;
  extension: string;
  stat: { mtime: number; size: number };
}

function fakeApp(initial: Record<string, string> = {}): {
  app: any;
  files: Map<string, { file: FakeFile; content: string }>;
  trashed: string[];
} {
  const files = new Map<string, { file: FakeFile; content: string }>();
  const folders = new Set<string>();
  const trashed: string[] = [];
  const put = (path: string, content: string): FakeFile => {
    const name = path.split("/").pop() as string;
    const file = {
      path,
      name,
      basename: name.replace(/\.md$/i, ""),
      extension: "md",
      stat: { mtime: Date.now(), size: content.length },
    };
    files.set(path, { file, content });
    return file;
  };
  for (const [path, content] of Object.entries(initial)) put(path, content);
  const app = {
    vault: {
      getMarkdownFiles: () => [...files.values()].map((x) => x.file),
      getAbstractFileByPath: (path: string) => files.get(path)?.file ?? (folders.has(path) ? { path } : null),
      read: async (file: FakeFile) => files.get(file.path)?.content ?? "",
      cachedRead: async (file: FakeFile) => files.get(file.path)?.content ?? "",
      create: async (path: string, content: string) => put(path, content),
      process: async (file: FakeFile, fn: (data: string) => string) => {
        const next = fn(files.get(file.path)?.content ?? "");
        put(file.path, next);
        return next;
      },
      createFolder: async (path: string) => { folders.add(path); },
    },
    fileManager: {
      renameFile: async (file: FakeFile, newPath: string) => {
        const content = files.get(file.path)?.content ?? "";
        files.delete(file.path);
        put(newPath, content);
      },
      trashFile: async (file: FakeFile) => {
        trashed.push(file.path);
        files.delete(file.path);
      },
      // Mirrors the real Obsidian API: parse frontmatter into an object, let the caller mutate
      // it in place, then write the note back with the updated YAML.
      processFrontMatter: async (file: FakeFile, fn: (fm: Record<string, unknown>) => void) => {
        const entry = files.get(file.path);
        if (!entry) throw new Error(`NOT_FOUND: ${file.path}`);
        const match = entry.content.match(/^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/);
        const fm = (match ? yaml.parse(match[1]) : {}) as Record<string, unknown> ?? {};
        fn(fm);
        const body = match ? entry.content.slice(match[0].length) : "\n" + entry.content;
        put(file.path, `---\n${yaml.stringify(fm, { lineWidth: 0 }).trimEnd()}\n---${body}`);
      },
    },
  };
  return { app, files, trashed };
}

async function vaultChecks(): Promise<void> {
  for (const bad of [
    "/tmp/x.md", "../x.md", "a/../x.md", ".obsidian/data.md", ".OBSIDIAN/x.md",
    "PDFs/a.pdf", "C:\\x.md", "%2e%2e/x.md", "",
  ]) assert.throws(() => validateMarkdownPath(bad), undefined, bad);
  assert.equal(validateMarkdownPath("Manuscripts//paper.md"), "Manuscripts/paper.md");
  assert.equal(await contentHash("same"), await contentHash("same"));
  assert.notEqual(await contentHash("same"), await contentHash("different"));

  // The note changes in the editor after the tool read it but before the write lands: the
  // comparison inside vault.process must fail with CONTENT_CHANGED and write nothing.
  {
    const racy = fakeApp({ "Notes/r.md": "one two" });
    const rv = new McpVault(racy.app);
    const hash = await contentHash("one two");
    const realRead = racy.app.vault.read;
    racy.app.vault.read = async (f: FakeFile) => {
      const c = await realRead(f);
      const entry = racy.files.get(f.path);
      if (entry) entry.content = "one two (edited in the editor)";
      return c;
    };
    await assert.rejects(rv.updateNote("Notes/r.md", "replaced", hash), /CONTENT_CHANGED/);
    assert.equal(racy.files.get("Notes/r.md")?.content, "one two (edited in the editor)", "update_note wrote nothing");
    await assert.rejects(rv.replaceInNote("Notes/r.md", "one", "1", hash), /CONTENT_CHANGED/);
    assert.equal(racy.files.get("Notes/r.md")?.content, "one two (edited in the editor)", "replace_in_note wrote nothing");
    racy.app.vault.read = realRead;
    const ok = await rv.updateNote("Notes/r.md", "fine", await contentHash("one two (edited in the editor)"));
    assert.equal(racy.files.get("Notes/r.md")?.content, "fine");
    assert.equal(ok.hash, await contentHash("fine"));
  }

  const fake = fakeApp({
    "Notes/a.md": "alpha beta alpha",
    "References/ref.md": "reference",
  });
  const vault = new McpVault(fake.app, (path) => path.startsWith("References/"));
  const page = await vault.readNote("Notes/a.md", 6, 4);
  assert.deepEqual({ content: page.content, nextOffset: page.nextOffset, totalChars: page.totalChars }, {
    content: "beta", nextOffset: 10, totalChars: 16,
  });
  assert.equal((await vault.listNotes("Notes", 10)).notes[0].path, "Notes/a.md");

  // Mixed-case names page in one (code-unit) order: nothing skipped, nothing repeated.
  const mixed = fakeApp({ "Notes/a.md": "1", "Notes/B.md": "2", "Notes/c.md": "3", "Notes/D.md": "4" });
  const mixedVault = new McpVault(mixed.app, () => false);
  const seen: string[] = [];
  let cursor = "";
  for (let i = 0; i < 10; i++) {
    const p = await mixedVault.listNotes("Notes", 1, cursor);
    seen.push(...p.notes.map((n) => n.path));
    if (!p.nextCursor) break;
    cursor = p.nextCursor;
  }
  assert.deepEqual(seen, ["Notes/B.md", "Notes/D.md", "Notes/a.md", "Notes/c.md"], "list_notes pages without omission or repeat");

  const created = await vault.createNote("Drafts/new.md", "draft");
  assert.equal(created.path, "Drafts/new.md");
  assert.equal(created.indexQueued, false);
  await assert.rejects(() => vault.createNote("Drafts/new.md", "overwrite"), /already exists/i);

  const read = await vault.readNote("Notes/a.md");
  await assert.rejects(() => vault.updateNote("Notes/a.md", "changed", "stale"), /CONTENT_CHANGED/);
  const updated = await vault.updateNote("Notes/a.md", "changed", read.hash);
  assert.equal(fake.files.get("Notes/a.md")?.content, "changed");
  assert.equal(updated.hash, await contentHash("changed"));

  const current = await vault.readNote("Notes/a.md");
  await assert.rejects(() => vault.replaceInNote("Notes/a.md", "missing", "x", current.hash), /exactly once/i);
  await vault.updateNote("Notes/a.md", "same same", current.hash);
  const repeated = await vault.readNote("Notes/a.md");
  await assert.rejects(() => vault.replaceInNote("Notes/a.md", "same", "x", repeated.hash), /exactly once/i);
  await vault.updateNote("Notes/a.md", "aaa", repeated.hash);
  const overlapping = await vault.readNote("Notes/a.md");
  await assert.rejects(() => vault.replaceInNote("Notes/a.md", "aa", "x", overlapping.hash), /exactly once/i);
  await vault.updateNote("Notes/a.md", "same same", overlapping.hash);
  const exact = await vault.readNote("Notes/a.md");
  await vault.replaceInNote("Notes/a.md", "same same", "done", exact.hash);
  assert.equal(fake.files.get("Notes/a.md")?.content, "done");

  const beforeMove = await vault.readNote("Notes/a.md");
  await assert.rejects(() => vault.moveNote("Notes/a.md", "References/ref.md", beforeMove.hash), /already exists/i);
  const moved = await vault.moveNote("Notes/a.md", "Archive/a.md", beforeMove.hash);
  assert.equal(moved.path, "Archive/a.md");

  await assert.rejects(() => vault.trashNote("Archive/a.md", "stale"), /CONTENT_CHANGED/);
  const beforeTrash = await vault.readNote("Archive/a.md");
  await vault.trashNote("Archive/a.md", beforeTrash.hash);
  assert.deepEqual(fake.trashed, ["Archive/a.md"]);

  const customConfig = fakeApp({ ".settings/private.md": "secret" });
  const guarded = new McpVault(customConfig.app, () => false, ".settings");
  await assert.rejects(() => guarded.readNote(".settings/private.md"), /private configuration/i);

  const guardCalls: Array<[string, boolean]> = [];
  const pathGuarded = new McpVault(fake.app, () => false, ".obsidian", async (path, allowMissing) => {
    guardCalls.push([path, allowMissing]);
    if (path === "References/ref.md") throw new Error("outside vault");
  });
  await pathGuarded.readNote("Drafts/new.md");
  await assert.rejects(() => pathGuarded.readNote("References/ref.md"), /outside vault/);
  assert.deepEqual((await pathGuarded.listNotes()).notes.map((note) => note.path), ["Drafts/new.md"]);
  await pathGuarded.createNote("Drafts/guarded.md", "ok");
  assert.deepEqual(guardCalls, [
    ["Drafts/new.md", false], ["References/ref.md", false], ["Drafts/new.md", false],
    ["References/ref.md", false], ["Drafts/guarded.md", true],
  ]);
}

async function serviceChecks(): Promise<void> {
  assert.doesNotMatch(
    fs.readFileSync(path.join(process.cwd(), "src/mcp/service.ts"), "utf8"),
    /from ["'][^"']*(?:llm\/|ingest\/summarize)/,
  );
  assert.deepEqual(MCP_TOOLS.map((t) => t.name), [
    "library_status", "search_library", "search_findings", "rebuild_search_index", "list_references",
    "get_reference", "get_reference_source", "save_reference_summary", "save_reference_findings", "list_tags", "search_pubmed", "add_reference", "find_citing_papers", "list_notes",
    "read_note", "create_note", "update_note", "replace_in_note", "move_note",
    "trash_note", "compile_manuscript", "set_reference_fields",
  ]);
  const robSchema = (MCP_TOOLS.find((t) => t.name === "set_reference_fields")!.inputSchema as any).properties.fields.properties;
  assert.deepEqual(robSchema.rob_tool.enum, ["RoB 2", "ROBINS-I", "QUADAS-2", "NOS", "AMSTAR 2", "other", ""]);
  assert.deepEqual(robSchema.rob_overall.enum, ["low", "some concerns", "moderate", "serious", "critical", "high", "unclear", "critically low", ""]);
  assert.equal(robSchema.rob_note.type, "string");
  assert.deepEqual((MCP_TOOLS.find((t) => t.name === "list_references")!.inputSchema as any).properties.rob_overall.enum, ["low", "some concerns", "moderate", "serious", "critical", "high", "unclear", "critically low"]);
  assert.equal(MCP_TOOLS.find((t) => t.name === "search_library")?.annotations?.readOnlyHint, true);
  assert.equal(MCP_TOOLS.find((t) => t.name === "trash_note")?.annotations?.destructiveHint, true);
  const libraryOnly = mcpToolsFor(false).map((t) => t.name);
  assert.equal(libraryOnly.length, 14, "note tools off leaves the 14 library tools");
  for (const hidden of ["list_notes", "read_note", "create_note", "update_note", "replace_in_note", "move_note", "trash_note", "compile_manuscript"]) {
    assert.ok(!libraryOnly.includes(hidden), `${hidden} hidden when note tools are off`);
  }
  assert.equal(mcpToolsFor(true), MCP_TOOLS);

  const fake = fakeApp({
    "References/ev.md": "---\ncitekey: jones2023\n---\n\n## Evidence (extracted)\n\n> [!quote]- 3 findings\n> - [kind:: comparative] [outcome:: fusion rate] [intervention:: cage A] [comparator:: cage B] [effect:: 96%]\n>   \"Fusion was 96% with cage A.\"\n> - [kind:: prognostic] [outcome:: reoperation] [predictor:: age > 65] [effect:: OR 2.1]\n>   \"Older patients had more reoperation.\"\n> - [kind:: comparative] [outcome:: pain] [mystery:: x]\n\n## Notes\n",
    "References/ref.md": "---\ncitekey: smith2024\ntitle: Trial\n---\n\n## Summary\n\nUseful.\n\n##\tNotes\n\n##\tHighlights\n\n## Full text (extracted)\n\nvery long",
  });
  const item = {
    type: "article-journal", title: "Trial", citekey: "smith2024", status: "read",
    tags: ["Spine", "Outcome"], PMID: "123", issued: { "date-parts": [[2024]] },
  };
  let searchArgs: unknown[] = [];
  let rebuilt = 0;
  let created = false;
  const file = fake.files.get("References/ref.md")?.file;
  const plugin: any = {
    manifest: { version: "0.5.0" },
    app: {
      ...fake.app,
      vault: { ...fake.app.vault, getName: () => "Research" },
    },
    settings: {
      referencesFolder: "References", topK: 20, pubmedApiKey: "", openalexMailto: "", openaiBaseUrl: "http://127.0.0.1:1", openaiApiKey: "",
    },
    indexManager: {
      ready: true,
      complete: true,
      count: 10,
      indexedModelId: "test:embed",
      search: async (...args: unknown[]) => {
        searchArgs = args;
        // Report a rerank through the per-call outcome, like the real manager.
        const o = (args[3] as any)?.outcome;
        if (o?.asked !== undefined) { o.asked = !!(args[3] as any).rerank; o.ok = o.asked; }
        return [{ id: "smith2024#0", citekey: "smith2024", title: "Trial", section: "abstract", year: 2024, text: "evidence", score: 0.9 }];
      },
      rebuild: async () => { rebuilt++; return 11; },
    },
    library: {
      folder: () => "References",
      entries: () => [{ citekey: "smith2024", item, file, year: "2024", authors: "Smith et al.", authorsAll: "Smith Park Ohtori", title: "Trial" }],
      getFile: (citekey: string) => citekey === "outside2020" ? { path: "Elsewhere/x.md" } : citekey === "smith2024" ? file : citekey === "jones2023" ? fake.files.get("References/ev.md")?.file : null,
      getItem: (citekey: string) => citekey === "smith2024" ? item : citekey === "jones2023" ? { ...item, title: "Cages", issued: { "date-parts": [[2023]] } } : null,
      findDuplicate: (candidate: Record<string, unknown>) => candidate.PMID === "123" ? "smith2024" : null,
      createReference: async () => { created = true; return { path: "References/new.md" }; },
    },
  };
  const vault = new McpVault(plugin.app, (path) => path.startsWith("References/"));
  const service = new McpService(plugin, vault, {
    vaultPath: "/vault/Research",
    searchPubmed: async () => ({ hits: [{ pmid: "123", pmc: "", item }], total: 1 }),
    fetchMetadata: async () => ({ type: "article-journal", title: "New", PMID: "999" }),
    fetchPubmedRecord: async () => ({ abstract: "PubMed abstract", descriptors: [], keywords: [], pmc: "PMC123" }),
    fetchPmcFullText: async () => "Complete article body with quantitative results.",
  });

  assert.deepEqual(await service.callTool("library_status", {}), {
    pluginVersion: "0.5.0", vaultName: "Research", referenceFolder: "References",
    vaultPath: "/vault/Research", indexReady: true, indexComplete: true, rebuilding: false, lastRun: null, chunkCount: 10, embeddingModel: "test:embed",
  });
  // review 2 #21: library_status carries the last finished run, so a client can tell a failed update from a done one
  plugin.indexManager.lastRun = { mode: "update", embedded: 3, removed: 1, failed: 2, unchanged: 7, error: "quota exhausted" };
  assert.deepEqual(((await service.callTool("library_status", {})) as any).lastRun, { mode: "update", embedded: 3, removed: 1, failed: 2, unchanged: 7, error: "quota exhausted" });
  assert.match(MCP_TOOLS.find((t) => t.name === "rebuild_search_index")!.description, /until rebuilding is false/, "the tool tells clients to poll rebuilding, not indexReady");
  plugin.indexManager.lastRun = null;
  const search = await service.callTool("search_library", {
    query: "question", limit: 4, year_from: 2020, tags: ["Spine"],
  }) as any;
  assert.equal(search.results[0].citekey, "smith2024");
  assert.equal(search.results[0].path, "References/ref.md");
  // MCP never translates (no plugin LLM) and reranks unless told not to.
  assert.deepEqual(searchArgs.slice(0, 3), ["question", { yearFrom: 2020, tags: ["Spine"] }, 4]);
  const { eligible, ...searchOpts } = searchArgs[3] as { eligible: (k: string) => Promise<boolean> };
  assert.deepEqual(searchOpts, { rerank: true, translate: false, outcome: { asked: true, ok: true } });
  // The guard the manager runs BEFORE the hosted rerank: in-vault real path yes; outside / unknown no.
  assert.equal(await eligible("smith2024"), true);
  assert.equal(await eligible("nobody"), false, "an unknown citekey is not eligible");
  const eligVault = new McpVault(plugin.app, (path) => path.startsWith("References/"), ".obsidian", async (p) => {
    if (!p.startsWith("References/")) throw new Error("outside vault");
  });
  await new McpService(plugin, eligVault, { vaultPath: "/vault/Research" }).callTool("search_library", { query: "q" });
  const guarded = (searchArgs[3] as { eligible: (k: string) => Promise<boolean> }).eligible;
  assert.equal(await guarded("smith2024"), true);
  assert.equal(await guarded("outside2020"), false, "a reference whose real path leaves the vault is not eligible");
  assert.equal(search.reranked, true, "reranked comes from this call's own outcome");
  const plain = await service.callTool("search_library", { query: "question", rerank: false }) as any;
  assert.deepEqual({ ...(searchArgs[3] as object), eligible: undefined }, { rerank: false, translate: false, outcome: { asked: false, ok: false }, eligible: undefined });
  assert.equal(plain.reranked, false);
  const ff = await service.callTool("search_findings", { query: "reoperation in older patients", papers: ["jones2023", "smith2024"], rerank: false }) as any;
  assert.equal(ff.results.length, 2, "quote-less finding skipped, paper without section ignored");
  assert.equal(ff.results[0].outcome, "reoperation", "lexical rank");
  assert.equal(ff.results[0].citekey, "jones2023");
  assert.equal(ff.results[0].year, 2023);
  assert.equal(ff.reranked, false);
  assert.equal(ff.papersSearched, 2);
  const fk = await service.callTool("search_findings", { query: "cage", papers: ["jones2023"], kind: "comparative" }) as any;
  assert.deepEqual(fk.results.map((r: any) => r.outcome), ["fusion rate"]);
  // The rebuild is started, not awaited (the bridge times out at 30 s); a running one is not doubled.
  assert.deepEqual(await service.callTool("rebuild_search_index", {}), { status: "started" });
  assert.equal(rebuilt, 1);
  plugin.indexManager.rebuilding = true;
  assert.deepEqual(await service.callTool("rebuild_search_index", {}), { status: "already-running" });
  assert.equal(rebuilt, 1, "no second rebuild while one is running");
  assert.equal(((await service.callTool("library_status", {})) as any).rebuilding, true);
  plugin.indexManager.rebuilding = false;
  // Queued but not yet running: rebuilding is still false, rebuildPending is what guards and reports.
  plugin.indexManager.rebuildPending = true;
  assert.deepEqual(await service.callTool("rebuild_search_index", {}), { status: "already-running" });
  assert.equal(rebuilt, 1, "no second rebuild while one is pending");
  assert.equal(((await service.callTool("library_status", {})) as any).rebuilding, true, "pending counts as rebuilding in library_status");
  plugin.indexManager.rebuildPending = false;
  // 0.11.12: no index yet (a new vault) — notes written so far wait for a first build nobody had started.
  // A search starts that build and says so, instead of INDEX_NOT_READY forever.
  plugin.indexManager.ready = false;
  await assert.rejects(service.callTool("search_library", { query: "x" }), /INDEX_BUILDING: no search index existed/);
  assert.equal(rebuilt, 2, "a search with no index starts the first build");
  plugin.indexManager.rebuilding = true;
  await assert.rejects(service.callTool("search_library", { query: "x" }), /INDEX_BUILDING: the search index is being built/);
  await assert.rejects(service.callTool("search_findings", { query: "x" }), /INDEX_BUILDING/);
  assert.equal(rebuilt, 2, "no second build while one runs");
  plugin.indexManager.rebuilding = false;
  plugin.indexManager.ready = true;
  const realRebuild = plugin.indexManager.rebuild;
  const loggedErrors: unknown[][] = [];
  const realError = console.error;
  console.error = (...a: unknown[]) => { loggedErrors.push(a); };
  plugin.indexManager.rebuild = async () => { throw new Error("embedding down"); };
  assert.deepEqual(await service.callTool("rebuild_search_index", {}), { status: "started" }, "a failing rebuild does not reject the call");
  await new Promise((resolve) => setTimeout(resolve, 0));
  console.error = realError;
  plugin.indexManager.rebuild = realRebuild;
  assert.match(String(loggedErrors[0]?.[0]), /^\[Refwright\]/, "the failure is logged");

  const mixedPaths = ["References/a.md", "References/B.md", "References/c.md", "References/D.md"];
  const mixedPlugin = {
    ...plugin,
    library: {
      ...plugin.library,
      entries: () => mixedPaths.map((p, i) => ({ citekey: `k${i}`, item, file: { path: p }, year: "2024", authors: "Smith", title: "Trial" })),
    },
  };
  const mixedService = new McpService(mixedPlugin, vault);
  const refSeen: string[] = [];
  let refCursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const p = await mixedService.callTool("list_references", { limit: 1, ...(refCursor ? { cursor: refCursor } : {}) }) as any;
    refSeen.push(...p.references.map((r: any) => r.path));
    if (!p.nextCursor) break;
    refCursor = p.nextCursor;
  }
  assert.deepEqual(refSeen, ["References/B.md", "References/D.md", "References/a.md", "References/c.md"], "list_references pages without omission or repeat");

  // Containment is checked lazily, after filter+sort: a denied entry mid-page is skipped and never
  // counted, pages stay full, and only about a page's worth of paths is ever checked.
  const refChecked: string[] = [];
  const refGuardVault = new McpVault(plugin.app, (path) => path.startsWith("References/"), ".obsidian", async (p) => {
    refChecked.push(p);
    if (p === "References/D.md") throw new Error("outside vault");
  });
  const refGuardService = new McpService(mixedPlugin, refGuardVault);
  const g1 = await refGuardService.callTool("list_references", { limit: 2 }) as any;
  assert.deepEqual(g1.references.map((r: any) => r.path), ["References/B.md", "References/a.md"], "denied D skipped, page still full");
  assert.equal(g1.nextCursor, "References/a.md");
  assert.deepEqual(refChecked, ["References/B.md", "References/D.md", "References/a.md", "References/c.md"], "limit + look-ahead checked, in order");
  refChecked.length = 0;
  const g1b = await refGuardService.callTool("list_references", { limit: 1 }) as any;
  assert.deepEqual(g1b.references.map((r: any) => r.path), ["References/B.md"]);
  assert.deepEqual(refChecked, ["References/B.md", "References/D.md", "References/a.md"], "a page does not check the whole library");
  const g2 = await refGuardService.callTool("list_references", { limit: 2, cursor: g1.nextCursor }) as any;
  assert.deepEqual(g2.references.map((r: any) => r.path), ["References/c.md"]);
  assert.equal(g2.nextCursor, undefined);
  const gSeen: string[] = [];
  let gCursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const p = await refGuardService.callTool("list_references", { limit: 1, ...(gCursor ? { cursor: gCursor } : {}) }) as any;
    gSeen.push(...p.references.map((r: any) => r.path));
    if (!p.nextCursor) break;
    gCursor = p.nextCursor;
  }
  assert.deepEqual(gSeen, ["References/B.md", "References/a.md", "References/c.md"], "paging returns every allowed entry exactly once");

  // Carbon B6: the author filter sees every author, not just "First et al."
  const byLast = await service.callTool("list_references", { author: "ohtori" }) as any;
  assert.equal(byLast.references[0]?.citekey, "smith2024", "list_references: author filter matches a non-first author");
  const refs = await service.callTool("list_references", { tags: ["Spine"] }) as any;
  assert.equal(refs.references[0].citekey, "smith2024");
  // review 2 #19: a leading # on a tag argument means the same tag, in list_references and search filters
  const hashed = await service.callTool("list_references", { tags: ["#Spine"] }) as any;
  assert.equal(hashed.references[0]?.citekey, "smith2024", "list_references: '#Spine' matches the Spine tag");
  await service.callTool("search_library", { query: "question", tags: [" #Spine"] });
  assert.deepEqual((searchArgs[1] as { tags?: string[] }).tags, ["Spine"], "search_library: '#' stripped from tag filters");
  await service.callTool("search_library", { query: "question", included: true, design: ["RCT"], excludeRetracted: true });
  assert.deepEqual(searchArgs[1], { included: true, design: ["RCT"], excludeRetracted: true }, "search_library: clinical filters reach the index");
  const schemaProps = (MCP_TOOLS.find((t) => t.name === "search_library")!.inputSchema as { properties: Record<string, unknown> }).properties;
  assert.ok(["included", "design", "excludeRetracted"].every((k) => k in schemaProps), "search_library schema lists the clinical filters");
  assert.equal(refs.references[0].summarySource, null);
  const ref = await service.callTool("get_reference", { citekey: "smith2024" }) as any;
  assert.equal(ref.fullTextOmitted, true);
  assert.doesNotMatch(ref.content, /very long/);
  const source = await service.callTool("get_reference_source", { citekey: "smith2024" }) as any;
  assert.equal(source.sourceType, "pmc-fulltext");
  assert.match(source.sourceLabel, /PMC123/);
  assert.match(source.sourceText, /Complete article body/);
  assert.equal(source.hash, ref.hash);
  const saved = await service.callTool("save_reference_summary", {
    citekey: "smith2024",
    expected_hash: source.hash,
    source_type: source.sourceType,
    summary_model: "claude-code",
    background: "Background.",
    methods: "Methods.",
    results: "Results.",
    conclusions: "Conclusions.",
    korean: "한국어 요약.",
  }) as any;
  const summarized = fake.files.get("References/ref.md")?.content ?? "";
  assert.equal(saved.summarySource, "pmc-fulltext");
  assert.match(summarized, /^summary_source: pmc-fulltext$/m);
  assert.match(summarized, /^summary_model: claude-code$/m);
  assert.match(summarized, /\*\*Results\*\*\nResults\./);
  assert.match(summarized, /\*\*한국어 요약 \(KR\)\*\*\n한국어 요약\./);
  assert.match(summarized, /##\tNotes\n\n##\tHighlights/);
  assert.doesNotMatch(summarized, /Useful\./);
  await assert.rejects(() => service.callTool("save_reference_summary", {
    citekey: "smith2024", expected_hash: source.hash, source_type: "pmc-fulltext",
    background: "B", methods: "M", results: "R", conclusions: "C",
  }), /CONTENT_CHANGED/);
  const storedReference = fake.files.get("References/ref.md");
  if (storedReference) storedReference.content = "x".repeat(60_000);
  {
    // save_reference_summary: an editor change between the read and the write is CONTENT_CHANGED.
    const before = "---\ncitekey: smith2024\n---\nBody.";
    const stash = fake.files.get("References/ref.md");
    if (stash) stash.content = before;
    const raceHash = await contentHash(before);
    const realRead = plugin.app.vault.read;
    plugin.app.vault.read = async (f: FakeFile) => {
      const c = await realRead(f);
      const entry = fake.files.get(f.path);
      if (entry) entry.content = before + " edited";
      return c;
    };
    try {
      await assert.rejects(service.callTool("save_reference_summary", {
        citekey: "smith2024", expected_hash: raceHash, source_type: "pmc-fulltext",
        background: "B", methods: "M", results: "R", conclusions: "C",
      }), /CONTENT_CHANGED/);
    } finally {
      plugin.app.vault.read = realRead;
    }
    assert.equal(fake.files.get("References/ref.md")?.content, before + " edited", "save_reference_summary wrote nothing");
    const entry = fake.files.get("References/ref.md");
    if (entry) entry.content = "x".repeat(60_000);
  }
  const truncatedRef = await service.callTool("get_reference", { citekey: "smith2024" }) as any;
  assert.equal(truncatedRef.content.length, 50_000);
  assert.equal(truncatedRef.contentTruncated, true);
  const tags = await service.callTool("list_tags", {}) as any;
  assert.deepEqual(tags.tags, [{ tag: "Outcome", count: 1 }, { tag: "Spine", count: 1 }]);

  const pubmed = await service.callTool("search_pubmed", { query: "trial" }) as any;
  assert.equal(pubmed.results[0].existingCitekey, "smith2024");
  assert.equal(pubmed.totalCount, 1);
  assert.equal(pubmed.truncated, false);

  await assert.rejects(() => service.callTool("search_pubmed", { query: "trial", limit: 151 }), /INVALID_ARGUMENT/);
  let cappedAt = 0;
  const noNotes = new McpService({ ...plugin, settings: { ...plugin.settings, mcpNoteTools: false } } as never, vault);
  await assert.rejects(noNotes.callTool("list_notes", {}), /UNKNOWN_TOOL/, "a hidden note tool is refused even if called directly");
  await assert.rejects(noNotes.callTool("compile_manuscript", { path: "References/ref.md" }), /UNKNOWN_TOOL/, "the compiler reads and writes arbitrary notes, so it goes with the note tools (review #2)");
  const cap150 = await new McpService(plugin, vault, {
    searchPubmed: async (_q: string, opts: { n?: number }) => { cappedAt = opts.n ?? 0; return { hits: [], total: 0 }; },
  }).callTool("search_pubmed", { query: "trial", limit: 150 }) as any;
  assert.equal(cappedAt, 150, "limit 150 is accepted and passed through");
  assert.deepEqual(cap150, { results: [], totalCount: 0, truncated: false });

  const truncatedService = new McpService(plugin, vault, {
    searchPubmed: async () => ({ hits: [{ pmid: "1", pmc: "", item }, { pmid: "2", pmc: "", item }], total: 500 }),
  });
  const truncated = await truncatedService.callTool("search_pubmed", { query: "trial", limit: 2 }) as any;
  assert.equal(truncated.results.length, 2);
  assert.equal(truncated.totalCount, 500);
  assert.equal(truncated.truncated, true, "totalCount above the returned page means truncated");

  const logged = await service.callTool("search_pubmed", { query: "trial", year_from: 2020, log: true }) as any;
  assert.match(logged.logPath, /^Searches\/\d{4}-\d{2}-\d{2} \d{4} PubMed - trial\.md$/);
  const logFile = fake.files.get(logged.logPath);
  assert.ok(logFile && /type: search-log/.test(logFile.content) && /year_from: 2020/.test(logFile.content) && /imported: 0/.test(logFile.content), "log note written through the vault");
  const loggedAgain = await service.callTool("search_pubmed", { query: "trial", year_from: 2020, log: true }) as any;
  assert.match(loggedAgain.logPath, / 2\.md$/, "same-minute collision gets a numeric suffix");
  assert.equal(((await service.callTool("search_pubmed", { query: "trial", log: false })) as any).logPath, undefined, "log:false writes nothing");
  await assert.rejects(() => service.callTool("search_pubmed", { query: "trial", log: "yes" }), /INVALID_ARGUMENT/);

  await assert.rejects(() => service.callTool("add_reference", { identifier: "123" }), /explicit PMID/i);
  await assert.rejects(() => service.callTool("add_reference", { identifier: "a title" }), /explicit identifier/i);
  const added = await service.callTool("add_reference", { identifier: "PMID:999" }) as any;
  assert.equal(added.status, "created");
  assert.deepEqual(added.tagsAdded, []);
  assert.deepEqual(added.nextAction, {
    tool: "get_reference_source",
    arguments: { citekey: added.citekey },
    then: "Generate a source-grounded summary and call save_reference_summary with the returned hash and sourceType.",
  });
  assert.equal(created, true);

  await assert.rejects(
    () => service.callTool("add_reference", { identifier: "PMID:999", tags: ["ok", 5] }),
    /INVALID_ARGUMENT/,
    "a non-string tag is rejected"
  );

  // find_citing_papers: citekey or explicit identifier → OpenAlex lookup item; results marked
  // with the library citekey they duplicate.
  let citingAsked: Record<string, unknown> | null = null;
  let citingOpts: Record<string, unknown> | null = null;
  const citingService = new McpService(plugin, vault, {
    citingWorks: async (it, opts) => {
      citingAsked = it as unknown as Record<string, unknown>;
      citingOpts = opts as Record<string, unknown>;
      return {
        work: { openalexId: "W1", title: "Trial", citedByCount: 2, referencedWorks: [] },
        total: 7,
        works: [
          { openalexId: "W9", title: "Newer", year: 2026, retracted: true, type: "article", citedByCount: 0, pmid: "123" },
          { openalexId: "W8", title: "Other", year: 2025, retracted: false, type: "erratum", citedByCount: 0 },
        ],
      };
    },
  });
  const citing = await citingService.callTool("find_citing_papers", { citekey: "smith2024", limit: 2, year_from: 2024 }) as any;
  assert.equal(citingAsked, item, "a citekey looks up the library item");
  assert.deepEqual(citingOpts, { mailto: plugin.settings.openalexMailto, limit: 2, fromYear: 2024 });
  assert.equal(citing.totalCount, 7);
  assert.equal(citing.truncated, true);
  assert.equal(citing.results[0].existingCitekey, "smith2024", "a citing paper already in the library is marked");
  assert.equal(citing.results[0].retracted, true);
  assert.equal(citing.results[1].existingCitekey, null);
  await citingService.callTool("find_citing_papers", { identifier: "PMID:42" });
  assert.deepEqual(citingAsked, { type: "article-journal", PMID: "42" });
  await assert.rejects(() => citingService.callTool("find_citing_papers", {}), /exactly one/);
  await assert.rejects(() => citingService.callTool("find_citing_papers", { citekey: "smith2024", identifier: "PMID:1" }), /exactly one/);
  await assert.rejects(() => citingService.callTool("find_citing_papers", { identifier: "42" }), /explicit PMID/);
  await assert.rejects(() => citingService.callTool("find_citing_papers", { citekey: "nope" }), /NOT_FOUND/);
  // Containment: a reference outside the allowed paths is NOT_FOUND before any OpenAlex request,
  // and a duplicate whose note is denied is not named.
  let guardedCalls = 0;
  const guardedVault = new McpVault(plugin.app, () => false, ".obsidian", async (p) => {
    if (p === "References/ref.md") throw new Error("outside vault");
  });
  const guardedService = new McpService(plugin, guardedVault, {
    citingWorks: async () => {
      guardedCalls++;
      return {
        work: { openalexId: "W1", title: "Trial", citedByCount: 1, referencedWorks: [] },
        total: 1,
        works: [{ openalexId: "W9", title: "Newer", year: 2026, retracted: false, type: "article", citedByCount: 0, pmid: "123" }],
      };
    },
  });
  await assert.rejects(() => guardedService.callTool("find_citing_papers", { citekey: "smith2024" }), /NOT_FOUND/);
  assert.equal(guardedCalls, 0, "a denied reference makes no OpenAlex request");
  const guardedCiting = await guardedService.callTool("find_citing_papers", { identifier: "PMID:42" }) as any;
  assert.equal(guardedCalls, 1);
  assert.equal(guardedCiting.results[0].existingCitekey, null, "a duplicate outside the allowed paths is not named");
  // The duplicate lookup carries the OpenAlex id.
  const dupArgs: Array<Record<string, unknown>> = [];
  const dupPlugin = { ...plugin, library: { ...plugin.library, findDuplicate: (c: Record<string, unknown>) => { dupArgs.push(c); return null; } } };
  await new McpService(dupPlugin, vault, { citingWorks: citingService["deps"].citingWorks }).callTool("find_citing_papers", { citekey: "smith2024" });
  assert.equal(dupArgs[0].openalex_id, "W9");
  const notOnOpenAlex = new McpService(plugin, vault, { citingWorks: async () => null });
  await assert.rejects(() => notOnOpenAlex.callTool("find_citing_papers", { citekey: "smith2024" }), /not found on OpenAlex/);

  const abstractService = new McpService(plugin, vault, {
    fetchPubmedRecord: async () => ({ abstract: "API abstract", descriptors: [], keywords: [], pmc: "PMC123" }),
    fetchPmcFullText: async () => "",
  });
  const abstractSource = await abstractService.callTool("get_reference_source", { citekey: "smith2024" }) as any;
  assert.equal(abstractSource.sourceType, "pubmed-abstract");
  assert.equal(abstractSource.sourceText, "API abstract");

  const storedPlugin = {
    ...plugin,
    library: {
      ...plugin.library,
      getItem: () => ({ type: "article-journal", title: "DOI paper", DOI: "10.1/example", abstract: "Crossref abstract" }),
    },
  };
  const storedSource = await new McpService(storedPlugin, vault).callTool("get_reference_source", { citekey: "smith2024" }) as any;
  assert.equal(storedSource.sourceType, "stored-abstract");
  assert.equal(storedSource.sourceText, "Crossref abstract");

  // A substantial linked-PDF stash (>= 2,000 chars) wins over PMC/PubMed, and skips both fetches.
  let pmcCalls = 0;
  const countingDeps = {
    fetchPubmedRecord: async () => { pmcCalls++; return { abstract: "", descriptors: [], keywords: [], pmc: "PMC999" }; },
    fetchPmcFullText: async () => { pmcCalls++; return "Fallback PMC body."; },
  };
  const refEntry = fake.files.get("References/ref.md");
  if (!refEntry) throw new Error("test fixture missing References/ref.md");
  const pdfStashText = "Extracted PDF sentence. ".repeat(100).trim(); // ~2,500 chars
  refEntry.content = `---\ncitekey: smith2024\ntitle: Trial\n---\n\n## Summary\n\nOld.\n\n##\tNotes\n\n##\tHighlights\n\n## Full text (extracted)\n\n${pdfStashText}`;
  const pdfService = new McpService(plugin, vault, countingDeps);
  const pdfSource = await pdfService.callTool("get_reference_source", { citekey: "smith2024" }) as any;
  assert.equal(pdfSource.sourceType, "pdf-fulltext");
  assert.match(pdfSource.sourceLabel, /Linked PDF/);
  assert.equal(pdfSource.sourceText, pdfStashText);
  assert.equal(pmcCalls, 0, "a substantial PDF stash must skip fetchPubmedRecord/fetchPmcFullText entirely");

  // save_reference_summary accepts source_type "pdf-fulltext" and records it in frontmatter
  // (must run before the content below changes, so pdfSource.hash still matches).
  const pdfSaved = await pdfService.callTool("save_reference_summary", {
    citekey: "smith2024", expected_hash: pdfSource.hash, source_type: "pdf-fulltext",
    background: "B.", methods: "M.", results: "R.", conclusions: "C.",
  }) as any;
  assert.equal(pdfSaved.summarySource, "pdf-fulltext");
  assert.match(fake.files.get("References/ref.md")?.content ?? "", /^summary_source: pdf-fulltext$/m);

  // save_reference_findings: verbatim-quote guard, hash guard, round trip, de-duplicating append.
  {
    const fSchema = MCP_TOOLS.find((t) => t.name === "save_reference_findings")!.inputSchema as any;
    assert.deepEqual(fSchema.required, ["citekey", "expected_hash", "findings"]);
    assert.deepEqual(fSchema.properties.findings.items.required, ["kind", "outcome", "quote"]);
    assert.equal(fSchema.properties.findings.items.additionalProperties, false);
    const noteNow = () => fake.files.get("References/ref.md")?.content ?? "";
    const src = await pdfService.callTool("get_reference_source", { citekey: "smith2024" }) as any;
    const good = { kind: "comparative", outcome: "fusion rate", intervention: "cage A", comparator: "cage B", effect: "96%", ci: "[0.5, 0.9]", p: "0.01",
      quote: "Extracted  PDF sentence. Extracted PDF sentence." };
    const base = { citekey: "smith2024", expected_hash: src.hash };
    const before = noteNow();
    // fabricated quote: whole call rejected, note untouched
    await assert.rejects(() => pdfService.callTool("save_reference_findings", { ...base, findings: [good, { kind: "prognostic", outcome: "o", quote: "Never said in the paper." }] }), /QUOTE_NOT_IN_SOURCE.*findings\[1\].*Never said/);
    assert.equal(noteNow(), before, "fabricated quote writes nothing");
    // unknown key, bad kind
    await assert.rejects(() => pdfService.callTool("save_reference_findings", { ...base, findings: [{ ...good, mystery: "x" }] }), /unknown field mystery/);
    await assert.rejects(() => pdfService.callTool("save_reference_findings", { ...base, findings: [{ ...good, kind: "other" }] }), /kind must be/);
    // stale hash
    await assert.rejects(() => pdfService.callTool("save_reference_findings", { ...base, expected_hash: "0".repeat(64), findings: [good] }), /CONTENT_CHANGED/);
    assert.equal(noteNow(), before, "hash mismatch writes nothing");
    // good save
    const r = await pdfService.callTool("save_reference_findings", { ...base, findings: [good] }) as any;
    assert.deepEqual([r.added, r.skippedDuplicates, r.total, r.sourceType], [1, 0, 1, "pdf-fulltext"]);
    const saved = noteNow();
    assert.match(saved, /> \[!quote\]- 1 finding\n/);
    assert.ok(saved.indexOf("## Evidence (extracted)") < saved.indexOf("## Full text (extracted)"), "section sits above the stash");
    assert.ok(saved.endsWith(pdfStashText), "stash untouched");
    const back = parseFindings(saved);
    assert.equal(back.length, 1);
    assert.deepEqual([back[0].outcome, back[0].ci, back[0].p], ["fusion rate", "[0.5, 0.9]", "0.01"]);
    const sf = await pdfService.callTool("search_findings", { query: "fusion cage", papers: ["smith2024"], rerank: false }) as any;
    assert.equal(sf.results[0]?.outcome, "fusion rate", "search_findings reads the saved finding");
    // append: the same finding again is skipped, a new one added and the title recounted
    const src2 = await pdfService.callTool("get_reference_source", { citekey: "smith2024" }) as any;
    const r2 = await pdfService.callTool("save_reference_findings", { citekey: "smith2024", expected_hash: src2.hash, findings: [good, { kind: "prognostic", outcome: "reoperation", predictor: "age", quote: "Extracted PDF sentence." }] }) as any;
    assert.deepEqual([r2.added, r2.skippedDuplicates, r2.total], [1, 1, 2]);
    assert.match(noteNow(), /> \[!quote\]- 2 findings\n/);
    assert.equal(parseFindings(noteNow()).length, 2);
    // replace rewrites the section
    const src3 = await pdfService.callTool("get_reference_source", { citekey: "smith2024" }) as any;
    const r3 = await pdfService.callTool("save_reference_findings", { citekey: "smith2024", expected_hash: src3.hash, replace: true, findings: [{ kind: "prognostic", outcome: "only", quote: "Extracted PDF sentence." }] }) as any;
    assert.deepEqual([r3.added, r3.total], [1, 1]);
    assert.deepEqual(parseFindings(noteNow()).map((f) => f.outcome), ["only"]);
    assert.equal((noteNow().match(/## Evidence \(extracted\)/g) ?? []).length, 1);
  }

  // ── 0.11.8 evidence ──
  {
    const entry = () => fake.files.get("References/ref.md")!;
    const stash = "Extracted PDF sentence. ".repeat(100).trim();
    const gm = { kind: "prognostic", outcome: "o", quote: "Extracted PDF sentence." };
    const hashNow = async () => ((await pdfService.callTool("get_reference", { citekey: "smith2024" })) as any).hash as string;
    const save = async (findings: unknown[], replace = false) => pdfService.callTool("save_reference_findings", { citekey: "smith2024", expected_hash: await hashNow(), findings, replace });
    // Astra #5: a section the user wrote below the stash is not article text.
    entry().content = `---\ncitekey: smith2024\ntitle: Trial\n---\n\n## Notes\n\n## Full text (extracted)\n\n${stash}\n\n## Reviewer notes\n\nMy private hunch about sentinel wording.\n`;
    const srcNotes = await pdfService.callTool("get_reference_source", { citekey: "smith2024" }) as any;
    assert.equal(srcNotes.sourceText, stash, "source text ends where the stash does");
    await assert.rejects(() => save([{ ...gm, quote: "My private hunch about sentinel wording." }]), /QUOTE_NOT_IN_SOURCE/);
    // Astra #7: the acceptance check keeps case (5 mM is not 5 mm).
    await assert.rejects(() => save([{ ...gm, quote: "extracted pdf sentence." }]), /QUOTE_NOT_IN_SOURCE/);
    // Astra #9 / Carbon 1.6: a client cannot stamp a finding verified.
    await assert.rejects(() => save([{ ...gm, verified: "2026-01-01" }]), /unknown field verified/);
    // ... and a replace that repeats a human-verified finding keeps the stamp.
    await save([gm]);
    entry().content = setFindingFields(entry().content, parseFindings(entry().content)[0], { verified: "2026-12-01", page: "3" })!;
    await save([gm], true);
    const kept = parseFindings(entry().content);
    assert.deepEqual([kept.length, kept[0].verified, kept[0].page], [1, "2026-12-01", "3"], "replace keeps verified and page of a repeated finding");
    assert.match(String(((MCP_TOOLS.find((t) => t.name === "save_reference_findings")!.inputSchema as any).properties.findings.items.properties.page).description), /plain digits/);
    // Carbon 1.3: a wrapped summary_model is rewritten whole.
    entry().content = `---\ncitekey: smith2024\ntitle: Trial\nsummary_model: >-\n  a very long model name that\n  wraps over two lines\n---\n\n## Notes\n`;
    await pdfService.callTool("save_reference_summary", {
      citekey: "smith2024", expected_hash: await hashNow(), source_type: "stored-abstract", summary_model: "claude-code",
      background: "B.", methods: "M.", results: "R.", conclusions: "C.",
    });
    const fmAfter = yaml.parse(entry().content.split(/^---$/m)[1]) as Record<string, unknown>;
    assert.deepEqual([fmAfter.summary_model, fmAfter.summary_source, Object.keys(fmAfter).sort().join()], ["claude-code", "stored-abstract", "citekey,summary_model,summary_source,title"], "summary_model: no wrapped lines left behind");
    // Carbon 1.5: search_findings skips retracted papers unless asked, and says which are.
    const retractedService = new McpService({ ...plugin, library: { ...plugin.library, getItem: (k: string) => k === "jones2023" ? { ...plugin.library.getItem(k), retracted: true } : plugin.library.getItem(k) } }, vault);
    const skipped = await retractedService.callTool("search_findings", { query: "cage", papers: ["jones2023"], rerank: false }) as any;
    assert.equal(skipped.results.length, 0, "search_findings: retracted paper skipped by default");
    const shown = await retractedService.callTool("search_findings", { query: "cage", papers: ["jones2023"], rerank: false, excludeRetracted: false }) as any;
    assert.ok(shown.results.length > 0 && shown.results.every((r: any) => r.retracted === true), "search_findings: excludeRetracted=false lists them flagged");
    // 0.11.8 r2 evidence: search_findings takes included / design like search_library, also on an explicit papers list.
    const screenedF = new McpService({ ...plugin, library: { ...plugin.library, getItem: (k: string) => k === "jones2023" ? { ...plugin.library.getItem(k), include: "include", design: " RCT " } : plugin.library.getItem(k) } }, vault);
    const sfKeys = async (extra: Record<string, unknown>) => [...new Set(((await screenedF.callTool("search_findings", { query: "cage", papers: ["jones2023", "smith2024"], rerank: false, ...extra })) as any).results.map((r: any) => r.citekey))];
    assert.deepEqual(await sfKeys({ included: true }), ["jones2023"], "search_findings: included keeps screened-include papers only");
    assert.deepEqual(await sfKeys({ design: ["rct"] }), ["jones2023"], "search_findings: design matches case-insensitively");
    assert.deepEqual(await sfKeys({ design: ["cohort"] }), [], "search_findings: a design nobody has finds nothing");
    assert.ok((await sfKeys({})).includes("jones2023"), "search_findings: no clinical filter changes nothing");
    assert.ok(JSON.stringify(MCP_TOOLS.find((t) => t.name === "search_findings")!.inputSchema).includes('"included"'), "search_findings: schema advertises included / design");
    // Carbon 1.19b: year_to alone does not pull in undated references.
    const dated = { ...item, issued: { "date-parts": [[2019]] } };
    const undated = { ...item, issued: undefined };
    const yearService = new McpService({ ...plugin, library: { ...plugin.library, entries: () => [
      { citekey: "d", item: dated, file: { path: "References/d.md" }, year: "2019", authors: "", title: "D" },
      { citekey: "u", item: undated, file: { path: "References/u.md" }, year: "", authors: "", title: "U" },
    ] } }, vault);
    assert.deepEqual(((await yearService.callTool("list_references", { year_to: 2020 })) as any).references.map((r: any) => r.citekey), ["d"], "year_to alone excludes undated");
    assert.equal(((await yearService.callTool("list_references", {})) as any).references.length, 2, "no year filter keeps undated");
  }

  // A short stash (< 2,000 chars) is not substantial: falls back to the PMC/PubMed path.
  // (updateNote/save above replaced the map entry, so re-fetch it before mutating.)
  const refEntryAfterSave = fake.files.get("References/ref.md");
  if (!refEntryAfterSave) throw new Error("test fixture missing References/ref.md");
  refEntryAfterSave.content = `---\ncitekey: smith2024\ntitle: Trial\n---\n\n## Full text (extracted)\n\ntoo short`;
  const shortStashSource = await pdfService.callTool("get_reference_source", { citekey: "smith2024" }) as any;
  assert.equal(shortStashSource.sourceType, "pmc-fulltext");
  assert.equal(shortStashSource.sourceText, "Fallback PMC body.");
  assert.equal(pmcCalls, 2, "a short stash falls back to fetchPubmedRecord + fetchPmcFullText");

  const blank = await service.callTool("create_note", { path: "Blank.md", content: "" }) as any;
  assert.equal(blank.path, "Blank.md");

  await assert.rejects(() => service.callTool("search_library", { query: "q", typo: 1 }), /Unknown argument/);
  await assert.rejects(() => service.callTool("not_a_tool", {}), /Unknown tool/);

  const blockedVault = new McpVault(plugin.app, () => true, ".obsidian", async (path) => {
    if (path.startsWith("References/")) throw new Error("outside vault");
  });
  const blocked = new McpService(plugin, blockedVault, {
    searchPubmed: async () => ({ hits: [], total: 0 }),
    fetchMetadata: async () => ({ type: "article-journal", title: "Blocked", PMID: "999" }),
    fetchPubmedRecord: async () => ({ abstract: "", descriptors: [], keywords: [], pmc: "" }),
  });
  const safeSearch = await blocked.callTool("search_library", { query: "q" }) as any;
  assert.deepEqual(safeSearch.results, []);
  await assert.rejects(() => blocked.callTool("add_reference", { identifier: "PMID:999" }), /outside vault/);
  const blockedDuplicate = new McpService(plugin, blockedVault, {
    fetchMetadata: async () => item,
  });
  await assert.rejects(() => blockedDuplicate.callTool("add_reference", { identifier: "PMID:123" }), /outside vault/);

  let concurrentCreates = 0;
  let concurrentExists = false;
  const concurrentFile = { ...file, path: "References/concurrent.md", basename: "concurrent" };
  const concurrentPlugin: any = {
    ...plugin,
    library: {
      ...plugin.library,
      findDuplicate: (candidate: Record<string, unknown>) => candidate.PMID === "777" && concurrentExists ? "concurrent" : null,
      getFile: (citekey: string) => citekey === "concurrent" ? concurrentFile : null,
      createReference: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        concurrentCreates++;
        concurrentExists = true;
        return concurrentFile;
      },
    },
  };
  const concurrentService = new McpService(concurrentPlugin, vault, {
    fetchMetadata: async () => ({ type: "article-journal", title: "Concurrent", PMID: "777" }),
    fetchPubmedRecord: async () => ({ abstract: "", descriptors: [], keywords: [], pmc: "" }),
  });
  const concurrent = await Promise.all([
    concurrentService.callTool("add_reference", { identifier: "PMID:777" }),
    concurrentService.callTool("add_reference", { identifier: "PMID:777" }),
  ]) as any[];
  assert.equal(concurrentCreates, 1);
  assert.deepEqual(concurrent.map((result) => result.status).sort(), ["created", "existing"]);
}

/** add_reference's optional `tags`: normalized on create, and merged onto an already-imported
 *  duplicate's frontmatter without duplicating tags it already carries (the PubMed import
 *  workflow re-runs overlapping date ranges, so a re-add must stay idempotent). */
async function addReferenceTagsChecks(): Promise<void> {
  const fake = fakeApp({
    "References/dup.md": "---\ncitekey: dup2024\ntitle: Existing\ntags:\n  - spine\n---\n\nBody\n",
  });
  const file = fake.files.get("References/dup.md")?.file;
  let createOpts: unknown = null;
  const plugin: any = {
    manifest: { version: "0.6.6" },
    app: fake.app,
    settings: { referencesFolder: "References", pubmedApiKey: "", openalexMailto: "" },
    indexManager: { ready: false, count: 0, indexedModelId: null, search: async () => [], rebuild: async () => 0 },
    library: {
      folder: () => "References",
      entries: () => [],
      getFile: (citekey: string) => citekey === "dup2024" ? file : null,
      getItem: () => null,
      findDuplicate: (candidate: Record<string, unknown>) => candidate.PMID === "555" ? "dup2024" : null,
      createReference: async (_item: unknown, opts?: unknown) => { createOpts = opts; return file; },
    },
  };
  const vault = new McpVault(plugin.app, (path: string) => path.startsWith("References/"));

  const create = new McpService(plugin, vault, {
    fetchMetadata: async () => ({ type: "article-journal", title: "New", PMID: "111" }),
    fetchPubmedRecord: async () => ({ abstract: "", descriptors: ["Spinal Fusion", "Humans"], keywords: ["spine"], pmc: "PMC42" }),
  });
  const created = await create.callTool("add_reference", { identifier: "PMID:111", tags: ["Spine", "New Finding"] }) as any;
  assert.equal(created.status, "created");
  // MeSH headings + author keywords from the PubMed record lead, "Humans" is dropped, "spine" is not doubled.
  assert.deepEqual(created.tagsAdded, ["spinal-fusion", "spine", "new-finding"]);
  assert.deepEqual(createOpts, { tags: ["spinal-fusion", "spine", "new-finding"] }, "MeSH and caller tags reach createReference's opts");
  assert.equal(created.metadata.PMCID, "PMC42", "the PubMed record's PMC id is kept on the new note");

  const dup = new McpService(plugin, vault, {
    fetchMetadata: async () => ({ type: "article-journal", title: "Dup", PMID: "555" }),
  });
  const merged = await dup.callTool("add_reference", { identifier: "PMID:555", tags: ["Spine", "New Finding"] }) as any;
  assert.equal(merged.status, "existing");
  assert.deepEqual(merged.tagsAdded, ["new-finding"], "the already-present 'spine' tag is not reported as newly added");
  const fm = yaml.parse((fake.files.get("References/dup.md")?.content.match(/^---\n([\s\S]*?)\n---/) || ["", ""])[1]) as any;
  assert.deepEqual(fm.tags, ["spine", "new-finding"], "existing tags are preserved, new ones appended once");

  const rerun = await dup.callTool("add_reference", { identifier: "PMID:555", tags: ["Spine"] }) as any;
  assert.equal(rerun.status, "existing");
  assert.deepEqual(rerun.tagsAdded, [], "re-adding a duplicate with an already-present tag adds nothing");
}

/** set_reference_fields: whitelist enforcement, hash guard, field writes (never tags), legacy
 *  mirrored tags removed when their field is set, guideline set/clear, list_references filters. */
async function screeningFieldChecks(): Promise<void> {
  const fake = fakeApp({
    "References/kq.md": "---\ncitekey: kq2024\ntitle: Trial\ntags:\n  - existing-tag\n  - kq-05\n  - pending\n  - level-1\n  - design-old\n---\n\nBody\n",
  });
  const file = fake.files.get("References/kq.md")?.file;
  const item = { type: "article-journal", title: "Trial", citekey: "kq2024", tags: ["existing-tag"] };
  const plugin: any = {
    manifest: { version: "0.6.6" },
    app: fake.app,
    settings: { referencesFolder: "References", pubmedApiKey: "", openalexMailto: "" },
    indexManager: { ready: false, count: 0, indexedModelId: null, search: async () => [], rebuild: async () => 0 },
    library: {
      folder: () => "References",
      entries: () => [{ citekey: "kq2024", item, file, year: "2024", authors: "", title: "Trial" }],
      getFile: (citekey: string) => citekey === "kq2024" ? file : null,
      getItem: (citekey: string) => citekey === "kq2024" ? item : null,
      findDuplicate: () => null,
      createReference: async () => file,
    },
  };
  const vault = new McpVault(plugin.app, (path: string) => path.startsWith("References/"));
  const service = new McpService(plugin, vault);

  await assert.rejects(
    () => service.callTool("set_reference_fields", { citekey: "kq2024", expected_hash: "irrelevant", fields: { bogus: "x" } }),
    /INVALID_ARGUMENT: unknown field: bogus/,
    "an unknown fields key is rejected before anything is written"
  );
  assert.doesNotMatch(fake.files.get("References/kq.md")?.content ?? "", /bogus/);

  const before = await vault.readFullNote("References/kq.md");
  await assert.rejects(
    () => service.callTool("set_reference_fields", { citekey: "kq2024", expected_hash: "stale-hash", fields: { include: "pending" } }),
    /CONTENT_CHANGED/
  );

  const pending = await service.callTool("set_reference_fields", {
    citekey: "kq2024", expected_hash: before.hash,
    fields: { kq: ["1", "3"], include: "pending", level: "2", design: "Randomized controlled trial", screening_note: "looks relevant" },
  }) as any;
  assert.deepEqual(pending.fields.kq, ["1", "3"]);
  assert.equal(pending.fields.include, "pending");
  assert.equal(pending.fields.level, "2");
  assert.equal(pending.fields.design, "Randomized controlled trial");
  assert.equal(pending.fields.screening_note, "looks relevant");
  assert.deepEqual(pending.tags, ["existing-tag"], "no mirrored tags are added; legacy kq-/pending/level-/design- tags are removed");

  const included = await service.callTool("set_reference_fields", {
    citekey: "kq2024", expected_hash: pending.hash, fields: { include: "include", guideline: " BE " },
  }) as any;
  assert.ok(!included.tags.includes("include") && !included.tags.includes("pending"));
  assert.equal(included.fields.include, "include");
  assert.equal(included.fields.guideline, "BE", "guideline is trimmed and stored");
  assert.deepEqual(included.fields.kq, ["1", "3"], "fields not touched by this call keep their prior value");
  assert.equal(included.fields.level, "2");

  const cleared = await service.callTool("set_reference_fields", {
    citekey: "kq2024", expected_hash: included.hash, fields: { guideline: "" },
  }) as any;
  assert.equal(cleared.fields.guideline, null, "an empty guideline removes the field");
  included.hash = cleared.hash;

  const studied = await service.callTool("set_reference_fields", {
    citekey: "kq2024", expected_hash: included.hash, fields: { study_id: " NCT0123 " },
  }) as any;
  assert.equal(studied.fields.study_id, "NCT0123", "study_id is trimmed and stored");
  assert.ok(!studied.tags.includes("NCT0123"), "study_id is never mirrored into tags");
  const studyCleared = await service.callTool("set_reference_fields", {
    citekey: "kq2024", expected_hash: studied.hash, fields: { study_id: "" },
  }) as any;
  assert.equal(studyCleared.fields.study_id, null, "an empty study_id removes the field");
  included.hash = studyCleared.hash;

  const rob = await service.callTool("set_reference_fields", {
    citekey: "kq2024", expected_hash: included.hash,
    fields: { rob_tool: "RoB 2", rob_overall: "some concerns", rob_note: " randomisation unclear " },
  }) as any;
  assert.equal(rob.fields.rob_tool, "RoB 2");
  assert.equal(rob.fields.rob_overall, "some concerns");
  assert.equal(rob.fields.rob_note, "randomisation unclear");
  assert.ok(!rob.tags.includes("RoB 2") && !rob.tags.includes("some concerns"), "rob fields are never mirrored into tags");
  await assert.rejects(
    () => service.callTool("set_reference_fields", { citekey: "kq2024", expected_hash: rob.hash, fields: { rob_overall: "fine" } }),
    /INVALID_ARGUMENT: rob_overall must be one of/
  );
  await assert.rejects(
    () => service.callTool("set_reference_fields", { citekey: "kq2024", expected_hash: rob.hash, fields: { rob_tool: "Cochrane" } }),
    /INVALID_ARGUMENT: rob_tool must be one of/
  );
  const robCleared = await service.callTool("set_reference_fields", {
    citekey: "kq2024", expected_hash: rob.hash, fields: { rob_overall: "", rob_note: "" },
  }) as any;
  assert.equal(robCleared.fields.rob_overall, null, "an empty rob_overall removes the field");
  assert.equal(robCleared.fields.rob_note, null);
  assert.equal(robCleared.fields.rob_tool, "RoB 2", "rob_tool, not named, is untouched");
  included.hash = robCleared.hash;

  // 0.11.8 r2 evidence: level / design / screening_note clear with "" like guideline (the pane already does).
  const lvlCleared = await service.callTool("set_reference_fields", {
    citekey: "kq2024", expected_hash: included.hash, fields: { level: "", design: "", screening_note: "" },
  }) as any;
  assert.deepEqual([lvlCleared.fields.level, lvlCleared.fields.design, lvlCleared.fields.screening_note], [null, null, null], "an empty level / design / screening_note clears the field");
  assert.ok(!/^(level|design|screening_note):/m.test(fake.files.get("References/kq.md")?.content ?? ""), "the cleared keys are gone from the note");
  included.hash = lvlCleared.hash;
  await assert.rejects(
    () => service.callTool("set_reference_fields", { citekey: "kq2024", expected_hash: included.hash, fields: { level: "9" } }),
    /INVALID_ARGUMENT: level must be one of/,
    "level still only takes the known values"
  );

  const retagged = await service.callTool("set_reference_fields", {
    citekey: "kq2024", expected_hash: included.hash,
    fields: { add_tags: ["extra-tag"], remove_tags: ["existing-tag"] },
  }) as any;
  assert.ok(retagged.tags.includes("extra-tag"));
  assert.ok(!retagged.tags.includes("existing-tag"), "remove_tags takes effect");
  assert.equal(retagged.hash, await contentHash(fake.files.get("References/kq.md")?.content ?? ""), "the returned hash is that of the text written");

  // The note changes in the editor between the hash check and the write: the write must fail, not
  // overwrite it (review #13). The change lands right after the tool's read.
  {
    const realRead = fake.app.vault.read;
    const edited = "---\ncitekey: kq2024\ntitle: Human edit\n---\n\nBody\n";
    fake.app.vault.read = async (f: any) => {
      const c = await realRead(f);
      const entry = fake.files.get(f.path);
      if (entry) entry.content = edited;
      return c;
    };
    await assert.rejects(
      () => service.callTool("set_reference_fields", { citekey: "kq2024", expected_hash: retagged.hash, fields: { include: "include", kq: ["1"], level: "1", design: "rct" } }),
      /CONTENT_CHANGED/
    );
    fake.app.vault.read = realRead;
    assert.equal(fake.files.get("References/kq.md")?.content, edited, "the human's edit survives; the stale decision wrote nothing");
    fake.files.get("References/kq.md")!.content = edited.replace("Human edit", "Trial");
  }

  const withScreening = { ...item, kq: ["1"], include: "include", level: "2", design: "rct", guideline: "BE", study_id: "S1", rob_tool: "RoB 2", rob_overall: "high" };
  const screenedService = new McpService(
    { ...plugin, library: { ...plugin.library, entries: () => [{ citekey: "kq2024", item: withScreening, file, year: "2024", authors: "", title: "Trial" }] } },
    vault
  );
  const listed = (await screenedService.callTool("list_references", {}) as any).references[0];
  assert.deepEqual(
    { kq: listed.kq, include: listed.include, level: listed.level, design: listed.design, guideline: listed.guideline },
    { kq: ["1"], include: "include", level: "2", design: "rct", guideline: "BE" },
    "list_references surfaces the screening fields"
  );

  const count = async (args: Record<string, unknown>) => ((await screenedService.callTool("list_references", args)) as any).references.length;
  assert.equal(await count({ kq: "01" }), 1, "kq filter matches 01 against stored \"1\"");
  assert.equal(await count({ kq: "1" }), 1);
  assert.equal(await count({ kq: "2" }), 0);
  assert.equal(await count({ include: "include" }), 1);
  assert.equal(await count({ include: "exclude" }), 0);
  assert.equal(await count({ guideline: "BE" }), 1);
  assert.equal(await count({ guideline: "XX" }), 0);
  assert.equal(listed.study_id, "S1", "list_references surfaces study_id");
  assert.equal(await count({ study_id: "S1" }), 1);
  assert.equal(await count({ study_id: "S" }), 0, "study_id filter is an exact match");
  assert.equal(await count({ study_id: "S1", include: "include" }), 1, "study_id combines with the other filters");
  const numericService = new McpService(
    { ...plugin, library: { ...plugin.library, entries: () => [{ citekey: "kq2024", item: { ...withScreening, study_id: 2019001 }, file, year: "2024", authors: "", title: "Trial" }] } },
    vault
  );
  const countNum = async (args: Record<string, unknown>) => ((await numericService.callTool("list_references", args)) as any).references.length;
  assert.equal(await countNum({ study_id: "2019001" }), 1, "study_id filter matches an unquoted numeric study_id");
  assert.equal(((await numericService.callTool("list_references", {})) as any).references[0].study_id, "2019001", "list_references reports a numeric study_id as text");
  assert.equal(await countNum({ kq: "01" }), 1, "kq filter still matches 01 against 1");
  assert.equal(await count({ kq: "1", include: "include", guideline: "BE" }), 1, "filters combine with AND");
  assert.equal(listed.rob_tool, "RoB 2", "list_references surfaces rob_tool");
  assert.equal(listed.rob_overall, "high", "list_references surfaces rob_overall");
  assert.equal(await count({ rob_overall: "high" }), 1);
  assert.equal(await count({ rob_overall: "low" }), 0);
  assert.equal(await count({ include: "include", rob_overall: "high" }), 1, "rob_overall combines with the other filters");
  await assert.rejects(() => screenedService.callTool("list_references", { rob_overall: "bad" }), /INVALID_ARGUMENT/);
  await assert.rejects(() => screenedService.callTool("list_references", { include: "maybe" }), /INVALID_ARGUMENT/);

  const engineFields = (CiteEngine as unknown as { PLUGIN_FIELDS: Set<string> }).PLUGIN_FIELDS;
  for (const key of ["kq", "include", "level", "design", "screening_note", "guideline", "study_id", "rob_tool", "rob_overall", "rob_note", "search_chunk", "sweep_category", "imported_from"]) {
    assert.ok(engineFields.has(key), `PLUGIN_FIELDS must strip ${key} from citeproc rendering`);
  }
}

async function manuscriptChecks(): Promise<void> {
  const items: Record<string, any> = {
    known: { type: "article-journal", title: "Known", author: [{ family: "Kim" }], issued: { "date-parts": [[2024]] } },
  };
  const source = "Finding [@known] and missing [@unknown]. Code `[@known]`.\n\n## References\n\nold\n";
  const rendered = await renderCompiledManuscript({
    content: source,
    styleId: "test-style",
    citeStyle: "apa",
    getItem: (key) => items[key] ?? null,
    renderStyle: async () => ({ bibliography: ["1. Known citation"], inText: { known: "<i>1</i>" } }),
  });
  assert.match(rendered.content, /Finding 1 and missing \[@unknown\]/);
  assert.match(rendered.content, /Code `\[@known\]`/);
  assert.match(rendered.content, /## References\n\n1\. Known citation/);
  assert.deepEqual(rendered.cited, ["known", "unknown"]);
  assert.deepEqual(rendered.missing, ["unknown"]);

  const superscript = await renderCompiledManuscript({
    content: "Finding [@known].",
    styleId: "spine",
    citeStyle: "apa",
    getItem: (key) => items[key] ?? null,
    renderStyle: async () => ({ bibliography: ["1. Known"], inText: { known: "<sup>1</sup>" } }),
  });
  assert.match(superscript.content, /Finding<sup>1<\/sup>\./); // kept as superscript, no space before it

  const fallback = await renderCompiledManuscript({
    content: "Finding [@known].",
    styleId: "broken",
    citeStyle: "apa",
    getItem: (key) => items[key] ?? null,
    renderStyle: async () => { throw new Error("style failed"); },
  });
  assert.doesNotMatch(fallback.content, /\[@known\]/);
  assert.match(fallback.content, /## References/);

  const fake = fakeApp({ "Draft.md": "Finding [@known].", "Manuscripts/Notes.md": "Finding [@known].", "Alias.md": "Finding [@known]." });
  const vault = new McpVault(fake.app);
  const plugin: any = {
    app: fake.app,
    settings: { citeStyle: "apa" },
    library: { getItem: (key: string) => items[key] ?? null },
    citeEngine: { renderNote: async () => ({ bibliography: ["Known citation"], inText: { known: "1" } }) },
    styleForNote: () => "style",
  };
  const output = await compileMcpManuscript(plugin, vault, "Draft.md") as any;
  assert.equal(output.path, "Draft (compiled).md");
  assert.match(fake.files.get(output.path)?.content ?? "", /Known citation/);
  await assert.rejects(() => compileMcpManuscript(plugin, vault, "Draft.md"), /expected_output_hash/i);

  // "Manuscripts/Notes.md" and "Manuscripts//Notes.md" are the same file — a lexical
  // `target === path` check misses that. Deliberately NOT "./Draft.md": that variant happens to
  // get rejected downstream anyway (validateMarkdownPath refuses any literal "." path segment as
  // traversal), which would make this test pass whether or not the guard being tested does
  // anything — the double-slash form has no such coincidental protection, so only this guard
  // stands between a client and overwriting the source via output_path.
  await assert.rejects(
    () => compileMcpManuscript(plugin, vault, "Manuscripts/Notes.md", "Manuscripts//Notes.md"),
    /INVALID_PATH/,
    "an output_path that normalizes to the source is rejected, not just an identical string"
  );
  // Two names for one file (a link inside the vault): the guard resolves "Alias.md" to "Draft.md".
  const aliasVault = new McpVault(fake.app, () => false, ".obsidian", async (p) => (p === "Alias.md" ? "Draft.md" : p));
  const draftBefore = fake.files.get("Draft.md")?.content;
  const draftHash = await contentHash(draftBefore ?? "");
  await assert.rejects(
    () => compileMcpManuscript(plugin, aliasVault, "Draft.md", "Alias.md", draftHash),
    /INVALID_PATH: compiled output must differ/,
    "an output_path that is a link to the source is rejected by resolved path (review #12)"
  );
  assert.equal(fake.files.get("Draft.md")?.content, draftBefore, "the source was not overwritten through the alias");
}

async function httpChecks(): Promise<void> {
  const desktopNode = loadDesktopNode();
  assert.equal(typeof desktopNode.crypto.randomBytes, "function");
  assert.equal(typeof desktopNode.http.createServer, "function");
  assert.equal(desktopNode instanceof Promise, false);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rag-obsidian-mcp-test-"));
  const vaultPath = path.join(root, "vault");
  const pluginPath = path.join(vaultPath, ".obsidian", "plugins", "rag-obsidian");
  fs.mkdirSync(pluginPath, { recursive: true });
  fs.writeFileSync(path.join(vaultPath, "inside.md"), "inside");
  fs.writeFileSync(path.join(root, "outside.md"), "outside");
  // Creating a file symlink on Windows needs SeCreateSymbolicLinkPrivilege (admin or Developer
  // Mode) — not guaranteed on every runner. Skip the symlink-dependent containment checks rather
  // than failing the whole suite on a privilege error that has nothing to do with the code under
  // test; everything else in this function still runs.
  let symlinksWork = true;
  try {
    fs.symlinkSync(path.join(root, "outside.md"), path.join(vaultPath, "linked.md"));
  } catch (error) {
    symlinksWork = false;
    console.log(`  (skipping symlink containment checks: cannot create symlinks here — ${(error as Error).message})`);
  }
  const bridgeTarget = path.join(root, "bridge-target.cjs");
  fs.writeFileSync(bridgeTarget, "do not overwrite");
  if (symlinksWork) {
    try {
      fs.symlinkSync(bridgeTarget, path.join(pluginPath, "mcp-bridge.cjs"));
    } catch (error) {
      symlinksWork = false;
      console.log(`  (skipping symlink bridge-overwrite check: cannot create symlinks here — ${(error as Error).message})`);
    }
  }
  await assertVaultPath(vaultPath, "inside.md", false);
  if (symlinksWork) await assert.rejects(() => assertVaultPath(vaultPath, "linked.md", false), /outside vault/i);
  await assertVaultPath(vaultPath, "new/future.md", true);
  // In-vault links whose target is private configuration or not a Markdown note (review #12).
  if (symlinksWork) {
    fs.writeFileSync(path.join(vaultPath, "plain.txt"), "not a note");
    fs.writeFileSync(path.join(pluginPath, "data.md"), "private");
    fs.symlinkSync(path.join(vaultPath, "plain.txt"), path.join(vaultPath, "txtalias.md"));
    fs.symlinkSync(path.join(pluginPath, "data.md"), path.join(vaultPath, "cfgalias.md"));
    fs.symlinkSync(path.join(vaultPath, "inside.md"), path.join(vaultPath, "okalias.md"));
    await assert.rejects(() => assertVaultPath(vaultPath, "txtalias.md", false), /not a Markdown note/);
    await assert.rejects(() => assertVaultPath(vaultPath, "cfgalias.md", false), /private configuration/);
    assert.equal(await assertVaultPath(vaultPath, "okalias.md", false), "inside.md", "a link to another note resolves to its canonical path");
    assert.equal(await assertVaultPath(vaultPath, "inside.md", false), "inside.md");
  }
  // A dangling symlink: realpath says ENOENT for it too, but a create would write through it.
  if (symlinksWork) {
    fs.symlinkSync(path.join(root, "not-yet-outside.md"), path.join(vaultPath, "dangling.md"));
    await assert.rejects(() => assertVaultPath(vaultPath, "dangling.md", true), /outside vault/i);
    fs.symlinkSync(path.join(root, "not-yet-dir"), path.join(vaultPath, "danglingdir"));
    await assert.rejects(() => assertVaultPath(vaultPath, "danglingdir/x.md", true), /outside vault/i);
    await assertVaultPath(vaultPath, "still-missing/deeper/note.md", true);
  }
  const setup = mcpSetupSnippets("/Vault With Space", "/Plugin Path/mcp-bridge.cjs");
  assert.match(setup.claudeCode, /'\/Plugin Path\/mcp-bridge\.cjs'/);
  assert.match(setup.codex, /args = \["\/Plugin Path\/mcp-bridge\.cjs", "--vault", "\/Vault With Space"\]/);
  assert.deepEqual((JSON.parse(setup.opencode) as { "rag-obsidian": { command: string[] } })["rag-obsidian"].command, ["node", "/Plugin Path/mcp-bridge.cjs", "--vault", "/Vault With Space"]);
  assert.match(setup.agy, /^agy mcp add rag-obsidian node /);
  assert.match(setup.agy, /'\/Plugin Path\/mcp-bridge\.cjs'/);

  const echoTool = { name: "echo", description: "Echo.", inputSchema: { type: "object" as const, properties: {} } };
  let noteToolsOn = true;
  const server = new McpHttpServer({
    vaultPath,
    pluginPath,
    version: "0.5.0",
    tools: () => noteToolsOn
      ? [echoTool, { name: "read_note", description: "Read.", inputSchema: { type: "object", properties: {} } }]
      : [echoTool],
    callTool: async (name, args) => {
      if (name === "read_note" && !noteToolsOn) throw new Error(`UNKNOWN_TOOL: Unknown tool: ${name}`);
      return args;
    },
  });
  const info = await server.start();
  try {
    assert.equal(info.running, true);
    // Windows has no POSIX permission bits — fs.stat().mode there reflects only the read-only
    // attribute, never a specific 0o600, so this assertion is meaningless off POSIX platforms.
    if (process.platform === "win32") {
      console.log("  (skipping discovery-file 0o600 mode check on Windows: no POSIX permission bits)");
    } else {
      assert.equal(fs.statSync(info.discoveryPath).mode & 0o777, 0o600);
    }
    assert.equal(fs.statSync(info.bridgePath).isFile(), true);
    const vst = fs.statSync(fs.realpathSync.native(vaultPath));
    assert.equal(JSON.parse(fs.readFileSync(info.discoveryPath, "utf8")).vaultId, `${vst.dev}:${vst.ino}`, "the discovery file names the folder by device and inode");
    // macOS clears temp files untouched for 3 days while the server keeps running.
    const discoveryBefore = fs.readFileSync(info.discoveryPath, "utf8");
    assert.equal(await server.refreshDiscovery(), false, "an intact discovery file is left alone");
    fs.unlinkSync(info.discoveryPath);
    assert.equal(await server.refreshDiscovery(), true, "a deleted discovery file is written back");
    assert.equal(fs.readFileSync(info.discoveryPath, "utf8"), discoveryBefore, "with the same port and token");
    if (process.platform !== "win32") assert.equal(fs.statSync(info.discoveryPath).mode & 0o777, 0o600);
    if (symlinksWork) {
      assert.equal(fs.lstatSync(info.bridgePath).isSymbolicLink(), false);
      assert.equal(fs.readFileSync(bridgeTarget, "utf8"), "do not overwrite");
    }

    const unauthorized = await fetch(`http://127.0.0.1:${info.port}/mcp`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    assert.equal(unauthorized.status, 401);

    // A Bearer value can match the token's *string* length while its UTF-8 byte length differs
    // — crypto.timingSafeEqual throws on a buffer-length mismatch rather than returning false, so
    // comparing string length before it isn't enough. Must still answer 401, not hang. U+00C8 (È)
    // is one UTF-16 unit like any ASCII char, but 2 UTF-8 bytes; kept within the Latin-1 range
    // (≤ U+00FF) so `fetch` accepts it as a header value at all.
    const nonAsciiSameStringLength = "È".repeat(info.token.length);
    assert.equal(nonAsciiSameStringLength.length, info.token.length, "test setup: string lengths match");
    assert.notEqual(
      Buffer.from(nonAsciiSameStringLength).length,
      Buffer.from(info.token).length,
      "test setup: UTF-8 byte lengths differ"
    );
    const nonAsciiAuth = await fetch(`http://127.0.0.1:${info.port}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${nonAsciiSameStringLength}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(nonAsciiAuth.status, 401, "a same-string-length, different-byte-length Bearer value is rejected cleanly, not hung");

    const wrongMethod = await fetch(`http://127.0.0.1:${info.port}/mcp`, {
      headers: { authorization: `Bearer ${info.token}` },
    });
    assert.equal(wrongMethod.status, 405);

    const response = await fetch(`http://127.0.0.1:${info.port}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as any).result.tools[0].name, "echo");

    const blockedPath = await fetch(`http://127.0.0.1:${info.port}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "read_note", arguments: { path: "linked.md" } } }),
    });
    const blockedResult = await blockedPath.json() as any;
    assert.equal(blockedResult.id, 12);
    assert.equal(blockedResult.result.isError, true);

    // A hidden note tool answers UNKNOWN_TOOL even for a path that does not exist, and the
    // message carries no path (a path check first would say which files exist).
    noteToolsOn = false;
    const hidden = await fetch(`http://127.0.0.1:${info.port}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "read_note", arguments: { path: "no-such-dir/secret-name.md" } } }),
    });
    const hiddenText = (await hidden.json() as any).result.content[0].text as string;
    assert.equal(hiddenText, "UNKNOWN_TOOL: Unknown tool: read_note");
    noteToolsOn = true;

    // 1.5 MB (a large note write) passes; the cap is 8 MB.
    const big = await fetch(`http://127.0.0.1:${info.port}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 14, method: "ping", pad: "한".repeat(500_000) }),
    });
    assert.equal(big.status, 200);
    assert.equal((await big.json() as any).id, 14);
    const oversized = await fetch(`http://127.0.0.1:${info.port}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
      body: "x".repeat(8_000_001),
    });
    assert.equal(oversized.status, 413);

    const bridged = await new Promise<any>((resolve, reject) => {
      const child = spawn(process.execPath, [info.bridgePath, "--vault", vaultPath], { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`bridge timeout: ${stderr}`));
      }, 5_000);
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        const newline = stdout.indexOf("\n");
        if (newline < 0) return;
        clearTimeout(timer);
        child.kill();
        resolve(JSON.parse(stdout.slice(0, newline)));
      });
      child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }) + "\n");
    });
    assert.equal(bridged.result?.tools?.[0]?.name, "echo", `bridge tools/list: ${JSON.stringify(bridged)}`);
  } finally {
    await server.stop();
    assert.equal(fs.existsSync(info.discoveryPath), false);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Spawns the real emitted bridge, sends one request and collects the whole stdout line as bytes
 *  (decoded once, so this helper cannot itself mangle a split character). */
function bridgeCall(bridgePath: string, vaultArg: string, request: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bridgePath, "--vault", vaultArg], { stdio: ["pipe", "pipe", "pipe"] });
    const parts: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`bridge timeout: ${stderr}`)); }, 15_000);
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.stdout.on("data", (chunk: Buffer) => {
      parts.push(chunk);
      const all = Buffer.concat(parts);
      if (all.indexOf(10) < 0) return;
      clearTimeout(timer);
      child.kill();
      resolve(JSON.parse(all.toString("utf8").trim()));
    });
    child.stdin.end(JSON.stringify(request) + "\n");
  });
}

/** The generated bridge against a hand-made server: a multibyte character split across TCP
 *  chunks must survive, and the discovery file is only trusted when it is a private regular file. */
async function bridgeRobustnessChecks(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rag-obsidian-mcp-bridge-"));
  const vaultPath = path.join(root, "vault");
  fs.mkdirSync(vaultPath);
  const bridgePath = path.join(root, "bridge.cjs");
  fs.writeFileSync(bridgePath, bridgeSource());
  const key = crypto.createHash("sha256").update(fs.realpathSync.native(vaultPath).normalize("NFC")).digest("hex").slice(0, 24);
  const discovery = path.join(os.tmpdir(), `rag-obsidian-mcp-${key}.json`);

  const text = "한국어 노트 본문입니다. ".repeat(10_000);
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text } }));
  assert.ok(body.length >= 120_000, "test setup: body is large");
  const cut = 4099; // not a multiple of 3, so cuts land inside 3-byte characters
  let midCharacter = 0;
  for (let at = cut; at < body.length; at += cut) if ((body[at] & 0xc0) === 0x80) midCharacter++;
  assert.ok(midCharacter > 0, "test setup: some chunk boundaries fall inside a character");

  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      res.writeHead(200, { "content-type": "application/json" });
      for (let at = 0; at < body.length; at += cut) {
        await new Promise<void>((done) => res.write(body.subarray(at, at + cut), () => setTimeout(done, 2)));
      }
      res.end();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const port = (server.address() as { port: number }).port;
  const plant = (): void => {
    fs.rmSync(discovery, { force: true });
    fs.writeFileSync(discovery, JSON.stringify({ port, token: "t" }), { mode: 0o600 });
  };
  try {
    plant();
    const reply = await bridgeCall(bridgePath, vaultPath, { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(reply.result?.text, text, "Korean body split across chunks arrives intact");
    assert.ok(!JSON.stringify(reply).includes("\uFFFD"), "no replacement character");

    if (process.platform === "win32") {
      console.log("  (skipping discovery-file mode/symlink checks on Windows)");
    } else {
      fs.chmodSync(discovery, 0o644);
      let unavailable = await bridgeCall(bridgePath, vaultPath, { jsonrpc: "2.0", id: 2, method: "ping" });
      assert.match(unavailable.error?.message ?? "", /unavailable/, "a group/world-readable discovery file is not trusted");
      plant();
      const real = path.join(root, "real-discovery.json");
      fs.renameSync(discovery, real);
      fs.symlinkSync(real, discovery);
      unavailable = await bridgeCall(bridgePath, vaultPath, { jsonrpc: "2.0", id: 3, method: "ping" });
      assert.match(unavailable.error?.message ?? "", /unavailable/, "a symlinked discovery file is not followed");
    }

    // ── 0.11.8: two folders sharing one discovery hash (names differing only in Unicode form on Linux) ──
    const st = fs.statSync(fs.realpathSync.native(vaultPath));
    const plantId = (vaultId: string): void => {
      fs.rmSync(discovery, { force: true });
      fs.writeFileSync(discovery, JSON.stringify({ port, token: "t", vaultId }), { mode: 0o600 });
    };
    plantId(`${st.dev}:${st.ino + 1}`);
    const other = await bridgeCall(bridgePath, vaultPath, { jsonrpc: "2.0", id: 4, method: "ping" });
    assert.match(other.error?.message ?? "", /unavailable/, "a discovery file written for another folder is not used");
    plantId(`${st.dev}:${st.ino}`);
    const same = await bridgeCall(bridgePath, vaultPath, { jsonrpc: "2.0", id: 5, method: "ping" });
    assert.equal(same.result?.text, text, "a discovery file for this very folder is used");

    // ── 0.11.8 r2 security-index: a side with no usable inode id falls back to the real folder path ──
    const plantReal = (extra: Record<string, unknown>): void => {
      fs.rmSync(discovery, { force: true });
      fs.writeFileSync(discovery, JSON.stringify({ port, token: "t", ...extra }), { mode: 0o600 });
    };
    plantReal({ vaultReal: path.join(root, "some-other-folder") });
    const otherReal = await bridgeCall(bridgePath, vaultPath, { jsonrpc: "2.0", id: 6, method: "ping" });
    assert.match(otherReal.error?.message ?? "", /unavailable/, "no inode id on the file: another folder's real path is refused");
    plantReal({ vaultReal: fs.realpathSync.native(vaultPath) });
    const sameReal = await bridgeCall(bridgePath, vaultPath, { jsonrpc: "2.0", id: 7, method: "ping" });
    assert.equal(sameReal.result?.text, text, "no inode id on the file: this folder's real path is used");
    plantReal({});
    const legacy = await bridgeCall(bridgePath, vaultPath, { jsonrpc: "2.0", id: 8, method: "ping" });
    assert.equal(legacy.result?.text, text, "a discovery file from an older plugin (no id, no path) is still used");
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    fs.rmSync(discovery, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * On macOS + a cloud-sync client (OneDrive, Dropbox…), a vault folder with non-ASCII characters
 * can be materialized in decomposed Unicode (NFD) even though the user's own typing/copy-paste
 * of the same path is precomposed (NFC). The plugin (http.ts) and the standalone bridge
 * (bridge.ts) hash the vault path independently to find the same discovery file — if either side
 * skips normalization, a visually identical path hashes two different ways and the bridge reports
 * "Obsidian MCP is unavailable" against a server that is actually running. Reproduces the real
 * failure end to end: the server is started with an NFD vault path (as Obsidian would hand back
 * from such a folder), the bridge is invoked with the NFC form (as a user would type it), and the
 * exchange must still succeed.
 */
/** Spawns the real emitted bridge and round-trips one tools/list call, exactly as
 *  Claude Code / Codex would over stdio. */
function runBridgeTools(bridgePath: string, vaultArg: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bridgePath, "--vault", vaultArg], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`bridge timeout: ${stderr}`)); }, 5_000);
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      child.kill();
      resolve(JSON.parse(stdout.slice(0, newline)));
    });
    child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
  });
}

async function unicodeVaultPathChecks(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rag-obsidian-mcp-nfd-"));
  const nfdName = "개인".normalize("NFD"); // decomposes into jamo — byte-distinct from the NFC form
  const nfdVault = path.join(root, nfdName);
  fs.mkdirSync(nfdVault, { recursive: true });
  const nfcVault = path.join(root, "개인".normalize("NFC"));
  // Only meaningful on a normalization-insensitive filesystem (APFS default) — elsewhere the two
  // forms are simply different paths and the scenario this guards against cannot occur.
  if (!fs.existsSync(nfcVault)) {
    console.log("  (skipping: filesystem is not Unicode-normalization-insensitive)");
    return;
  }
  const pluginPath = path.join(nfdVault, ".obsidian", "plugins", "academic-paper-citation-manager");
  fs.mkdirSync(pluginPath, { recursive: true });
  const tools = [{ name: "echo", description: "Echo.", inputSchema: { type: "object", properties: {} } }];

  // Direction 1: Obsidian hands back the decomposed (NFD) form — exercises http.ts's normalize.
  const serverA = new McpHttpServer({ vaultPath: nfdVault, pluginPath, version: "0.6.0", tools, callTool: async (_n, a) => a });
  const infoA = await serverA.start();
  try {
    const bridged = await runBridgeTools(infoA.bridgePath, nfcVault);
    assert.equal(bridged.result?.tools?.[0]?.name, "echo", "NFD server path + NFC bridge --vault must still connect (http.ts normalizes)");
  } finally {
    await serverA.stop();
  }

  // Direction 2: the server sees the precomposed (NFC) form but the user's --vault is decomposed
  // (e.g. pasted from a source that already normalizes to NFD) — exercises bridge.ts's normalize.
  const serverB = new McpHttpServer({ vaultPath: nfcVault, pluginPath, version: "0.6.0", tools, callTool: async (_n, a) => a });
  const infoB = await serverB.start();
  try {
    const bridged = await runBridgeTools(infoB.bridgePath, nfdVault);
    assert.equal(bridged.result?.tools?.[0]?.name, "echo", "NFC server path + NFD bridge --vault must still connect (bridge.ts normalizes)");
  } finally {
    await serverB.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * The bridge path is fixed (<pluginPath>/mcp-bridge.cjs) and the discovery path is a predictable
 * hash of the vault path — both live in locations another local process could plant something at
 * before this server ever starts. `start()`'s replace() already refuses to touch a planted
 * directory (only a plain file/symlink gets clobbered), but it used to rethrow the raw ENOENT/
 * EPERM from the OS, which tells the user nothing actionable. Confirms it now fails with a message
 * naming the actual problem.
 */
async function discoveryPrePlantChecks(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rag-obsidian-mcp-preplant-"));
  const vaultPath = path.join(root, "vault");
  const pluginPath = path.join(vaultPath, ".obsidian", "plugins", "rag-obsidian");
  fs.mkdirSync(pluginPath, { recursive: true });
  // A directory where the bridge file should go — start() must neither delete it nor silently
  // succeed; it must fail loudly with something the user can act on.
  fs.mkdirSync(path.join(pluginPath, "mcp-bridge.cjs"));
  const server = new McpHttpServer({
    vaultPath,
    pluginPath,
    version: "0.0.0-test",
    tools: [],
    callTool: async () => ({}),
  });
  try {
    await assert.rejects(
      () => server.start(),
      /Cannot replace .*mcp-bridge\.cjs.*isn't this plugin's own/,
      "a planted directory at the bridge path fails with an actionable message, not a raw ENOTDIR/EPERM"
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * `stop()` used to warn-and-walk-away on a corrupt discovery file instead of removing it, leaving
 * a stale file behind that points the bridge at a dead port until the next start() overwrites it.
 * A parse failure can't be a live instance's valid file either way, so it's safe to clear.
 */
async function staleDiscoveryCleanupChecks(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rag-obsidian-mcp-stale-"));
  const vaultPath = path.join(root, "vault");
  const pluginPath = path.join(vaultPath, ".obsidian", "plugins", "rag-obsidian");
  fs.mkdirSync(pluginPath, { recursive: true });
  const server = new McpHttpServer({
    vaultPath,
    pluginPath,
    version: "0.0.0-test",
    tools: [],
    callTool: async () => ({}),
  });
  try {
    const info = await server.start();
    fs.writeFileSync(info.discoveryPath, "not json{{{");
    await server.stop();
    assert.equal(fs.existsSync(info.discoveryPath), false, "a corrupted discovery file is removed on stop(), not left stale");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** start / stop / restart overlap (review #3): `info` is assigned after several awaits, so a stop (or a second
 *  start) landing inside that window used to leave a listener nothing tracked. */
async function lifecycleChecks(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rag-obsidian-mcp-life-"));
  const vaultPath = path.join(root, "vault");
  const pluginPath = path.join(vaultPath, ".obsidian", "plugins", "rag-obsidian");
  fs.mkdirSync(pluginPath, { recursive: true });
  const make = () => new McpHttpServer({ vaultPath, pluginPath, version: "0.0.0-test", tools: [], callTool: async () => ({}) });
  const reachable = (port: number): Promise<boolean> =>
    fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST" }).then(() => true, () => false);
  try {
    const twice = make();
    const [a, b] = await Promise.all([twice.start(), twice.start()]);
    assert.equal(a.port, b.port, "two overlapping starts share one listener");
    await twice.stop();
    assert.equal(await reachable(a.port), false, "stop closes it");

    const raced = make();
    const starting = raced.start();
    const stopping = raced.stop();
    const info = await starting;
    await stopping;
    assert.equal(raced.status().running, false, "a stop issued while start is in flight wins");
    assert.equal(await reachable(info.port), false, "no untracked listener is left behind");

    const restarted = make();
    const first = await restarted.start();
    const [second] = await Promise.all([restarted.restart(), restarted.stop()]);
    assert.equal(restarted.status().running, false, "restart then stop ends stopped");
    assert.equal(await reachable(first.port), false);
    assert.equal(await reachable(second.port), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  assert.equal(DEFAULT_SETTINGS.mcpEnabled, false);
  await protocolChecks();
  bridgeChecks();
  distributionSecurityChecks();
  await vaultChecks();
  await serviceChecks();
  await addReferenceTagsChecks();
  await screeningFieldChecks();
  await manuscriptChecks();
  await httpChecks();
  await bridgeRobustnessChecks();
  await unicodeVaultPathChecks();
  await discoveryPrePlantChecks();
  await staleDiscoveryCleanupChecks();
  await lifecycleChecks();
  console.log("MCP checks passed");
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
