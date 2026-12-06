/**
 * Integration test: runs the REAL plugin source (metadata, reference, chunker,
 * store, ollama provider) against live APIs + Ollama + Orama, with the Obsidian
 * API replaced by a thin Node shim. Validates ~90% of the plugin end-to-end.
 *
 * Run: node esbuild bundles this with `obsidian` aliased to ./obsidian-shim.ts.
 */
import "./dom-shim"; // sets globalThis.DOMParser before any ingest module that relies on it loads
import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import * as yaml from "yaml";

import { detectId, fetchMetadata, parsePubDate } from "../src/ingest/metadata";
import { duplicateGroups, matchKeys, inScope, BackfillScope, Library } from "../src/data/library";
import { mapPool, POOL_WIDTH } from "../src/util/pool";
import { buildTags, MIN_TAGS, fetchPubmedRecord, searchPubmedPage } from "../src/ingest/pubmedSearch";
import { ncbiGate, ncbiGapMs, resetNcbiGate } from "../src/ingest/ncbi";
import { parseMeshList, buildSysPrompt, summarizeSource } from "../src/ingest/summarize";
import { exportRefs } from "../src/cite/export";
import { generateCitekey, buildNote, summaryBlock } from "../src/data/reference";
import { chunkReference, stripFrontmatter, yearFromIssued, chunkHash } from "../src/index/chunker";
import { VectorStore, INDEX_SCHEMA, SearchFilters, SearchHit, describeFilters } from "../src/index/store";
import { paragraphsOf, looksLikeClaim, unsupportedClaims, rankHits, citationInsertion, citationEdit } from "../src/write/evidence";
import { OllamaProvider } from "../src/index/providers/ollama";
import { LLMClient } from "../src/llm/client";
import { RagChat } from "../src/chat/rag";
import { OpenAIProvider } from "../src/index/providers/openai";
import { OllamaProvider } from "../src/index/providers/ollama";
import { formatCitation } from "../src/cite/format";
import { CiteEngine } from "../src/cite/csl";
import { TFile } from "obsidian";
import { backfillSummaries } from "../src/commands/backfill";
import { citingWorks } from "../src/graph/openalex";
import { CitationGraph } from "../src/graph/citations";
import { capPerReference, parseRerankOrder, buildRerankUser, coupledCandidates } from "../src/index/rerank";
import { layoutGraph, topByDegree, LayoutNode, LayoutEdge } from "../src/graph/layout";
import { findIdentifier, extractPdfText, setPdfjsLoader } from "../src/ingest/pdf";
import { hasStashedText, appendStash, resolvePdfLink, STASH_MARKER } from "../src/ingest/pdfStash";
import { findOpenAccess } from "../src/ingest/unpaywall";
import { exportDocx } from "../src/write/docx";
import { setCliVaultRoot } from "../src/llm/cli";
import { checkRetraction } from "../src/ingest/retraction";
import {
  anchorsToCitekeys,
  extractCitekeys,
  buildBibliography,
  inTextLabel,
  citePattern,
  keysInCite,
  replaceCitations,
  resolveCluster,
  splitAtReferences,
  replaceSummaryBlock,
} from "../src/cite/bibliography";
import { ScholarRagSettings, DEFAULT_SETTINGS, CSLItem } from "../src/types";
import { IndexManager, endpointFingerprint } from "../src/index/manager";
import { NodeFileIO } from "../src/index/localFiles";
import ScholarRagPlugin from "../main";

const MODEL = process.env.EMBED_MODEL || "qwen2.5:0.5b"; // any local Ollama model works for /api/embed
const VAULT = path.resolve("_testvault-auto"); // wiped on every run — keep `_testvault` for manual click-testing
const REFS = path.join(VAULT, "References");

function log(s: string) {
  console.log(s);
}

/** In-process mock LLM endpoint returning Ollama- and OpenAI-shaped chat responses.
 *  `openaiReply` overrides the canned `/chat/completions` content (used to feed
 *  `summarizeSource` a marker-formatted reply instead of the default chat sentence). */
async function startMockLLM(openaiReply?: string): Promise<{
  server: http.Server;
  port: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lastBody: () => any;
}> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let captured: any = {};
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      try {
        captured = JSON.parse(body || "{}");
      } catch {
        captured = {};
      }
      res.setHeader("content-type", "application/json");
      if (req.url?.includes("/api/chat")) {
        res.end(JSON.stringify({ message: { role: "assistant", content: "Deep learning is representation learning with deep neural networks [1][2]." } }));
      } else if (req.url?.includes("/chat/completions")) {
        const content = openaiReply ?? "Deep learning uses neural networks [1].";
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const port = (server.address() as any).port;
  return { server, port, lastBody: () => captured };
}

/** Deterministic local embedder (bag-of-words hashed, L2-normalized) — test-only
 *  fallback so the pipeline can be validated without a live embedding service. */
function hashEmbed(text: string, dim: number): number[] {
  const v = new Array(dim).fill(0);
  for (const tok of text.toLowerCase().split(/\W+/).filter(Boolean)) {
    let h = 0;
    for (let i = 0; i < tok.length; i++) h = (h * 31 + tok.charCodeAt(i)) >>> 0;
    v[h % dim] += 1;
  }
  const norm = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1;
  return v.map((x) => x / norm);
}
function ok(cond: boolean, label: string) {
  console.log(`  ${cond ? "✅" : "❌"} ${label}`);
  if (!cond) process.exitCode = 1;
}

/** The rerank / reasoning features need a real https://openrouter.ai base URL (isOpenRouter). Tests
 *  keep that URL in the settings and send what it would receive to a local mock instead. */
const OPENROUTER = "https://openrouter.ai/api/v1";
function redirectOpenRouter(target: string): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) =>
    real(typeof url === "string" && url.startsWith(OPENROUTER) ? target + url.slice(OPENROUTER.length) : url, init)) as typeof fetch;
  return () => { globalThis.fetch = real; };
}

async function main() {
  fs.rmSync(VAULT, { recursive: true, force: true });
  fs.mkdirSync(REFS, { recursive: true });

  const settings: ScholarRagSettings = {
    ...DEFAULT_SETTINGS,
    embeddingProvider: "ollama",
    embeddingModel: MODEL,
    chunkChars: 800,
    ollamaUrl: "http://127.0.0.1:11434", // node fetch: force IPv4 (Obsidian requestUrl handles localhost itself)
  };

  // ---- 1. fetch metadata (live Crossref + PubMed) and write notes ----
  log("\n[1] Metadata fetch + note creation (Crossref, PubMed)");
  const ids = ["10.1038/nature14539", "pmid:26017442", "10.1109/5.726791"];
  const created: string[] = [];
  const items = new Map<string, CSLItem>();
  const used = new Set<string>();
  const unique = (base: string): string => {
    if (!used.has(base)) { used.add(base); return base; }
    for (const s of "abcdefghij") if (!used.has(base + s)) { used.add(base + s); return base + s; }
    return base + used.size;
  };
  for (const raw of ids) {
    const id = detectId(raw);
    ok(id.kind !== "unknown", `detectId(${raw}) → ${id.kind}`);
    const item = await fetchMetadata(id, "");
    ok(!!item.title, `  title: ${String(item.title).slice(0, 60)}`);
    const citekey = unique(generateCitekey(item, settings)); // mirrors Library.uniqueCitekey
    items.set(citekey, item);
    const note = buildNote(item, citekey);
    // add a body note so chunker has more than the abstract to work with
    const withNote = note + "\nKey idea: this work is foundational for the field.\n";
    const file = path.join(REFS, `${citekey}.md`);
    fs.writeFileSync(file, withNote);
    created.push(file);
    log(`     wrote ${citekey}.md`);
  }

  // ---- 2. chunk every note (real chunker + frontmatter parse) ----
  log("\n[2] Chunking");
  const allChunks = [];
  for (const file of created) {
    const content = fs.readFileSync(file, "utf8");
    const fmBlock = content.match(/^---\n([\s\S]*?)\n---/);
    const fm = fmBlock ? (yaml.parse(fmBlock[1]) as Record<string, unknown>) : {};
    const chunks = chunkReference(
      {
        citekey: String(fm.citekey),
        title: String(fm.title ?? ""),
        year: yearFromIssued(fm.issued),
        tags: [],
        abstract: typeof fm.abstract === "string" ? fm.abstract : undefined,
        body: stripFrontmatter(content),
      },
      settings.chunkChars
    );
    log(`     ${fm.citekey}: ${chunks.length} chunk(s) [${[...new Set(chunks.map((c) => c.section))].join(", ")}]`);
    allChunks.push(...chunks);
  }
  ok(allChunks.length > 0, `total chunks: ${allChunks.length}`);
  ok(
    allChunks.every((c) => c.embedText.startsWith("[")),
    "every chunk carries a [title | section | year] prefix"
  );

  // ---- 3. embed: try live Ollama, else deterministic local fallback ----
  log(`\n[3] Embedding`);
  const provider = new OllamaProvider(settings);
  let embed: (texts: string[]) => Promise<number[][]>;
  let providerId: string;
  try {
    await provider.embed(["probe"]);
    embed = (texts) => provider.embed(texts);
    providerId = provider.id;
    log(`     using live Ollama (${MODEL})`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log(`     ⚠ Ollama embeddings unavailable (${msg.slice(0, 70)})`);
    log(`     → falling back to deterministic local embedder (pipeline test only)`);
    embed = async (texts) => texts.map((t) => hashEmbed(t, 256));
    providerId = "hash:256";
  }
  const vectors = await embed(allChunks.map((c) => c.embedText));
  ok(vectors.length === allChunks.length, `embedded ${vectors.length}/${allChunks.length}`);
  const dim = vectors[0].length;
  ok(dim > 0, `dim discovered: ${dim}`);

  // ---- 4. Orama store: add, search, remove ----
  log("\n[4] Index + hybrid search");
  const store = new VectorStore();
  store.init(dim, providerId);
  await store.addChunks(allChunks, vectors);
  ok(store.count === allChunks.length, `store.count = ${store.count}`);

  const [qv] = await embed(["neural networks that learn features from data"]);
  const hits = await store.search(qv, "deep learning neural network", settings.topK, {});
  log("     query: 'neural networks that learn features from data'");
  for (const h of hits.slice(0, 5)) log(`       ${h.score.toFixed(3)}  [${h.section}] ${h.title}`);
  ok(hits.length > 0, "search returned hits");

  // year filter
  const filtered = await store.search(qv, "learning", settings.topK, { yearFrom: 2014 });
  ok(filtered.every((h) => h.year === 0 || h.year >= 2014), "year filter (>=2014) respected");

  // remove one citekey
  const victim = allChunks[0].citekey;
  const before = store.count;
  await store.removeCitekey(victim);
  ok(store.count < before, `removeCitekey(${victim}): ${before} → ${store.count}`);

  // ---- 5. persist -> restore round-trip ----
  log("\n[5] Persist → restore");
  const hitsBeforeSerialize = await store.search(qv, "deep learning neural network", settings.topK, {});
  const { docs, vectors: serializedVectors, meta } = await store.serialize();
  ok(typeof docs === "string" && docs.length > 0, `serialized ${docs.length} bytes of docs`);
  ok(
    serializedVectors.byteLength === meta.count * meta.dim * 4,
    `vectors buffer ${serializedVectors.byteLength} bytes = count × dim × 4`
  );
  const store2 = new VectorStore();
  await store2.load(docs, serializedVectors.slice(0), meta);
  ok(store2.count === store.count, `restored count = ${store2.count}`);
  const hits2 = await store2.search(qv, "deep learning neural network", settings.topK, {});
  ok(hits2.length > 0, "search works on restored index");
  ok(
    hits2[0]?.id === hitsBeforeSerialize[0]?.id,
    `round-trip search returns the same top hit (${hits2[0]?.id})`
  );

  // a truncated vectors buffer must be rejected, not silently mis-read
  let truncatedRejected = false;
  try {
    await new VectorStore().load(docs, serializedVectors.slice(0, serializedVectors.byteLength - 4), meta);
  } catch {
    truncatedRejected = true;
  }
  ok(truncatedRejected, "load() rejects a truncated vectors buffer");

  // an oversized buffer (one whole extra vector's worth of bytes) leaves every individual
  // doc's slice the right length — only the explicit byteLength check (not Orama's own
  // per-vector length validation) can catch this one, so this is the mutation-sensitive case.
  const oversized = new Uint8Array(serializedVectors.byteLength + meta.dim * 4);
  oversized.set(new Uint8Array(serializedVectors));
  let oversizedRejected = false;
  try {
    await new VectorStore().load(docs, oversized.buffer, meta);
  } catch {
    oversizedRejected = true;
  }
  ok(oversizedRejected, "load() rejects an oversized vectors buffer");

  // ---- 6. citation formatting (real CSL-JSON from fetched items) ----
  log("\n[6] Citation formatting");
  const sample = [...items.keys()][1] ?? [...items.keys()][0];
  const item = items.get(sample)!;
  for (const style of ["apa", "vancouver", "plain"] as const) {
    const s = formatCitation(item, style);
    ok(s.length > 10 && /\d{4}|n\.d\./.test(s), `${style}: ${s.slice(0, 90)}`);
  }

  // ---- 7. citation-grounded chat (real RAG assembly + live Ollama /api/chat) ----
  log("\n[7] Citation-grounded chat");
  const hitsC = await store2.search(qv, "deep learning neural networks", settings.topK, {});
  const order: string[] = [];
  for (const h of hitsC) if (!order.includes(h.citekey)) order.push(h.citekey);
  const numOf = (ck: string) => order.indexOf(ck) + 1;
  const context = hitsC.map((h) => `[${numOf(h.citekey)}] (${h.title}, ${h.year || "n.d."}) ${h.text}`).join("\n\n");
  ok(order.length > 0 && context.includes("[1]"), `assembled ${order.length} numbered sources`);

  // Validate LLM client request+parse deterministically against an in-process mock
  // (covers ollama + openai response shapes; independent of any live service).
  const { server, port, lastBody } = await startMockLLM();
  try {
    const system = "Answer ONLY from the provided sources. Cite claims with [n].";
    const user = `Question: What is deep learning, briefly?\n\nSources:\n${context}`;

    const ollama = new LLMClient({ ...settings, llmProvider: "ollama", llmModel: "mock", ollamaUrl: `http://127.0.0.1:${port}` });
    const a1 = await ollama.chat([{ role: "user", content: user }], system);
    ok(a1.includes("[1]") && a1.includes("Deep learning"), `ollama parse: ${a1.slice(0, 70)}`);
    ok(lastBody().messages?.[0]?.content === system, "ollama request injects system message");

    const openai = new LLMClient({ ...settings, llmProvider: "openai", llmModel: "mock", openaiApiKey: "x", openaiBaseUrl: `http://127.0.0.1:${port}` });
    const a2 = await openai.chat([{ role: "user", content: user }], system);
    ok(a2.includes("Deep learning"), `openai parse: ${a2.slice(0, 70)}`);

    // "Chat with library" uses `chatModel` when set; everything else keeps `llmModel`.
    const twoModel = {
      ...settings,
      llmProvider: "openai" as const,
      llmModel: "default-model",
      chatModel: "chat-model",
      openaiApiKey: "x",
      openaiBaseUrl: `http://127.0.0.1:${port}`,
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const idx: any = { ready: true, search: async () => hitsC };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const lib: any = { getItem: (ck: string) => items.get(ck) ?? null };
    await new RagChat(idx, lib, twoModel).answer("what is deep learning?");
    ok(lastBody().model === "chat-model", `RagChat used chatModel: ${lastBody().model}`);
    await new LLMClient(twoModel).chat([{ role: "user", content: "x" }], "sys");
    ok(lastBody().model === "default-model", `other calls used llmModel: ${lastBody().model}`);

    // The reranker is an optimisation, so it must never change what the answer is grounded in
    // beyond order — and it must not send OpenRouter's `reasoning` field to a plain OpenAI host.
    const rerankOn = { ...twoModel, llmRerank: true };
    await new RagChat(idx, lib, rerankOn).answer("what is deep learning?");
    ok(lastBody().model === "chat-model", "rerank on: the answer still comes from chatModel");
    ok(lastBody().reasoning === undefined, "no `reasoning` field for a non-OpenRouter endpoint");
    {
      // Only the real OpenRouter host gets the `reasoning` field (review #17): the mock sits behind a fetch redirect.
      const mockBase = `http://127.0.0.1:${port}`;
      const unredirect = redirectOpenRouter(mockBase);
      try {
        const asOr = new LLMClient({ ...twoModel, openaiBaseUrl: OPENROUTER });
        await asOr.chat([{ role: "user", content: "x" }], "sys", { noReasoning: true });
        ok(JSON.stringify(lastBody().reasoning) === '{"enabled":false}', "noReasoning: the real OpenRouter host gets reasoning:{enabled:false}");
        const lookalike = new LLMClient({ ...twoModel, openaiBaseUrl: `${mockBase}/openrouter.ai` });
        await lookalike.chat([{ role: "user", content: "x" }], "sys", { noReasoning: true });
        ok(lastBody().reasoning === undefined, "noReasoning: a URL that merely contains openrouter.ai gets no reasoning field");
      } finally {
        unredirect();
      }
    }

    // Coupled papers reach the reranker's candidate pool — check by name, since the mock server's
    // canned reply means parseRerankOrder can't tell us anything about what actually got sent.
    const coupledTitle = "A structurally coupled paper the search never touched";
    const libWithCoupled: any = {
      getItem: (ck: string) => (ck === "coupled-extra" ? { title: coupledTitle, abstract: "shares references with the top hit" } : items.get(ck) ?? null),
    };
    const graphBuilt = { size: 1, coupled: (ck: string) => (ck === order[0] ? [{ citekey: "coupled-extra", shared: 2 }] : []) };
    await new RagChat(idx, libWithCoupled, rerankOn, graphBuilt).answer("what is deep learning?");
    ok(lastBody().messages?.some((m: any) => typeof m.content === "string" && m.content.includes(coupledTitle)), "rerank on + a built graph: a coupled paper the search missed reaches the LLM's candidate pool");

    await new RagChat(idx, libWithCoupled, rerankOn, { size: 0, coupled: () => [{ citekey: "coupled-extra", shared: 2 }] }).answer("what is deep learning?");
    ok(!lastBody().messages?.some((m: any) => typeof m.content === "string" && m.content.includes(coupledTitle)), "an unbuilt graph (size 0) is a no-op, even if coupled() would return something");

    await new RagChat(idx, libWithCoupled, rerankOn, graphBuilt).answer("what is deep learning?", [], { yearFrom: 2020 });
    ok(!lastBody().messages?.some((m: any) => typeof m.content === "string" && m.content.includes(coupledTitle)), "a filtered question stays within the filtered index — no unfiltered graph candidates added");

    // resolve sources to formatted citations (the grounding payload the UI renders)
    const sources = order.map((ck, i) => ({
      n: i + 1,
      formatted: items.get(ck) ? formatCitation(items.get(ck)!, settings.citeStyle) : ck,
    }));
    for (const s of sources) log(`       [${s.n}] ${s.formatted.slice(0, 90)}`);
    ok(sources.every((s) => s.formatted.length > 0), "every source resolved to a formatted citation");
  } finally {
    server.close();
  }

  // ---- 8. citation graph (live OpenAlex via stub app/library) ----
  log("\n[8] Citation graph (live OpenAlex)");
  {
    const seeds = [
      { citekey: "lecun2015deep", title: "Deep learning", DOI: "10.1038/nature14539" },
      { citekey: "lecun1998", title: "Gradient-based learning", DOI: "10.1109/5.726791" },
      { citekey: "he2016resnet", title: "Deep Residual Learning", DOI: "10.1109/cvpr.2016.90" },
    ];
    const seedMap = new Map<string, CSLItem>(
      seeds.map((s) => [s.citekey, { type: "article-journal", title: s.title, DOI: s.DOI }])
    );
    const addedFile = new TFile("References/krizhevsky2017imagenet.md");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stubApp: any = {
      vault: { adapter: { exists: async () => false, read: async () => "{}", write: async () => {}, mkdir: async () => {} } },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fileManager: { processFrontMatter: async (_f: any, fn: any) => fn({}) },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stubLib: any = {
      entries: () =>
        seeds.map((s) => ({
          citekey: s.citekey,
          item: seedMap.get(s.citekey)!,
          file: { path: `References/${s.citekey}.md` },
          title: s.title,
          authors: "",
          year: "",
        })),
      getItem: (ck: string) => seedMap.get(ck) ?? null,
      folder: () => "References", // CitationGraph.enqueue() routes the referencesFolder prefix through here
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const graph = new CitationGraph(stubApp, stubLib, { ...settings, openalexMailto: "test@example.com" } as any, "_x");
    const n = await graph.build();
    ok(n >= 2, `graph built: ${n}/3 papers resolved on OpenAlex`);

    const refsLib = graph.referencesInLibrary("he2016resnet");
    const citedBy = graph.citedByInLibrary("lecun1998");
    const coupled = graph.coupled("lecun2015deep", 1);
    log(`     he2016resnet → refs in library: [${refsLib.join(", ") || "—"}]`);
    log(`     lecun1998 → cited by in library: [${citedBy.join(", ") || "—"}]`);
    log(`     lecun2015deep → coupled (≥1 shared): ${coupled.map((c) => `${c.citekey}:${c.shared}`).join(", ") || "—"}`);
    ok(Array.isArray(refsLib) && Array.isArray(citedBy) && Array.isArray(coupled), "graph queries return arrays");

    // Later citing papers from all of OpenAlex (Related pane + MCP find_citing_papers).
    const citing = await citingWorks(seedMap.get("lecun2015deep")!, { mailto: "test@example.com", limit: 5 });
    ok(!!citing && citing.total > 1000 && citing.works.length === 5, `citingWorks: ${citing?.total} papers cite lecun2015deep, 5 returned`);
    const years = (citing?.works ?? []).map((w) => w.year ?? 0);
    ok(years.every((y, i) => i === 0 || y <= years[i - 1]), `citingWorks: newest first (${years.join(", ")})`);
    const since = await citingWorks(seedMap.get("lecun2015deep")!, { mailto: "test@example.com", limit: 5, fromYear: 2025 });
    ok(!!since && since.total < citing!.total && since.works.every((w) => (w.year ?? 0) >= 2025), `citingWorks: fromYear 2025 narrows to ${since?.total}`);

    // Incremental maintenance: a note added after the build joins the graph without a rebuild,
    // and a deleted one is pruned — this is what keeps the Related pane from going stale.
    const added: CSLItem = { type: "article-journal", title: "ImageNet classification with deep convolutional neural networks", DOI: "10.1145/3065386" };
    seeds.push({ citekey: "krizhevsky2017imagenet", title: String(added.title), DOI: String(added.DOI) });
    seedMap.set("krizhevsky2017imagenet", added);
    stubApp.vault.getAbstractFileByPath = (path: string) => (path === "References/krizhevsky2017imagenet.md" ? addedFile : null);
    stubApp.metadataCache = {
      getFileCache: () => ({ frontmatter: { citekey: "krizhevsky2017imagenet", ...added } }),
    };
    const sizeBefore = graph.size;
    graph.enqueue(addedFile);
    // 3s debounce, then one OpenAlex round trip — poll rather than guess a sleep.
    for (let i = 0; i < 30 && graph.size === sizeBefore; i++) await new Promise((r) => setTimeout(r, 500));
    ok(graph.size === sizeBefore + 1, `enqueue adds one node without a rebuild: ${sizeBefore} → ${graph.size}`);

    let notified = 0;
    const off = graph.onChange(() => notified++);
    seeds.splice(seeds.findIndex((s) => s.citekey === "krizhevsky2017imagenet"), 1); // note "deleted"
    await graph.prune();
    off();
    ok(graph.size === sizeBefore, `prune drops the node whose note is gone: back to ${graph.size}`);
    ok(notified === 1, "prune notifies subscribed views once");

    const missing = await graph.missingFrequent(2);
    log(`     missing frequently-cited (≥2): ${missing.length}`);
    for (const m of missing.slice(0, 3)) log(`       ×${m.count}  ${m.title.slice(0, 60)}`);
    ok(missing.every((m) => m.count >= 2), "missing entries respect minCount");
  }

  // ---- 9. PDF logic (findIdentifier + extractPdfText via injected pdfjs) ----
  log("\n[9] PDF logic");
  ok(findIdentifier("see doi:10.1038/nature14539 for details")?.value === "10.1038/nature14539", "findIdentifier: DOI");
  ok(findIdentifier("preprint arXiv:2005.11401 cs.CL")?.value === "2005.11401", "findIdentifier: arXiv");
  ok(findIdentifier("nothing here") === null, "findIdentifier: none");

  setPdfjsLoader(async () => ({
    GlobalWorkerOptions: { workerSrc: "" },
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async () => ({ getTextContent: async () => ({ items: [{ str: "Hello" }, { str: "world" }] }) }),
      }),
    }),
  }));
  const ex = await extractPdfText(new ArrayBuffer(8));
  ok(ex.pages === 2 && /Hello world/.test(ex.text), `extractPdfText: ${ex.pages}p "${ex.text.replace(/\n/g, " ").trim()}"`);

  // Unpaywall rejects placeholder addresses; say so instead of reporting "no OA copy".
  {
    let msg = "";
    await findOpenAccess("10.1038/nature14539", "").catch((e) => (msg = String(e.message)));
    let msg2 = "";
    await findOpenAccess("10.1038/nature14539", "anonymous@example.com").catch((e) => (msg2 = String(e.message)));
    ok(
      /contact e-mail/i.test(msg) && /contact e-mail/i.test(msg2),
      `findOpenAccess demands a real contact address: ${msg.slice(0, 60)}`
    );
    // PLOS: best_oa_location carries only a landing page, the PDF sits in another oa_location.
    // Unpaywall requires a real contact address, so this one runs only when CONTACT_EMAIL is set.
    const contact = process.env.CONTACT_EMAIL;
    if (contact) {
      const oa = await findOpenAccess("10.1371/journal.pmed.1000097", contact).catch(() => null);
      ok(
        !!oa?.isOA && !!oa?.pdfUrl && /\.pdf/i.test(oa.pdfUrl),
        `findOpenAccess scans every oa_location for a PDF: ${oa?.pdfUrl ?? "none"}`
      );
    } else {
      log("     (set CONTACT_EMAIL to also check the live oa_locations scan)");
    }
  }

  // checkRetraction: a real, permanently-retracted paper (the Surgisphere/Lancet hydroxychloroquine
  // "multinational registry analysis", retracted May 2020) must come back retracted:true, and the
  // retitled-to-"RETRACTED:" title guard applies too — a live OpenAlex-shape check, same pattern
  // as the findOpenAccess live calls above.
  {
    const retracted = await checkRetraction({ type: "article-journal", DOI: "10.1016/S0140-6736(20)31180-6" });
    ok(retracted?.retracted === true, `checkRetraction: known-retracted DOI → ${JSON.stringify(retracted)}`);
    const clean = await checkRetraction({ type: "article-journal", DOI: "10.1038/nature14539" });
    ok(clean?.retracted === false, `checkRetraction: non-retracted DOI → ${JSON.stringify(clean)}`);
  }

  // ---- 10. bibliography / citations (Phase 5) ----
  log("\n[10] Bibliography / citations");
  {
    const keys = [...items.keys()];
    const doc = `Foundational [@${keys[0]}] and combined [@${keys[1]}; @${keys[2]}].`;
    const found = extractCitekeys(doc);
    ok(found.length === 3 && found[0] === keys[0], `extractCitekeys: [${found.join(", ")}]`);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stubLib: any = { getItem: (ck: string) => items.get(ck) ?? null };
    const bib = buildBibliography(found, stubLib, "apa");
    bib.split("\n").forEach((l) => log("       " + l.slice(0, 92)));
    ok(bib.split("\n").length >= 2, "bibliography rendered");
    // Every field buildNote writes must be either a real CSL variable or declared plugin-managed,
    // or citeproc renders it into the entry (that is how `status: unread` printed "Unread.").
    {
      // PMCID and mesh_terms ride along: one is CSL (citeproc may use it), the other is ours.
      const noteText = buildNote(
        { ...items.get(keys[0])!, PMCID: "PMC2707599" },
        "x2024test",
        { tags: ["t"], summarySource: "s", meshTerms: ["Lumbar Vertebrae"] }
      );
      const fmKeys = (noteText.match(/^---\n([\s\S]*?)\n---/) || ["", ""])[1]
        .split("\n")
        .filter((l) => /^[A-Za-z][A-Za-z0-9_-]*:/.test(l))
        .map((l) => l.split(":")[0]);
      const CSL_VARS = new Set([
        "type", "title", "author", "editor", "container-title", "container-title-short", "collection-title", "publisher",
        "publisher-place", "page", "volume", "issue", "number", "issued", "accessed", "DOI",
        "PMID", "PMCID", "ISBN", "ISSN", "URL", "abstract", "keyword", "language", "note",
        "edition", "genre", "medium", "source", "archive", "call-number", "citation-key",
      ]);
      const PLUGIN_FIELDS = new Set([
        "citekey", "status", "added", "tags", "pdf", "summary_source", "mesh_terms", "summary_model", "oa_url",
        "oa_pdf", "oa_version", "retracted", "cited_by_count", "openalex_id", "csl",
        "citation-style", "aliases", "position",
      ]);
      const stray = fmKeys.filter((k) => !CSL_VARS.has(k) && !PLUGIN_FIELDS.has(k));
      ok(stray.length === 0, `every buildNote field is CSL or declared plugin-managed${stray.length ? ": " + stray.join(", ") : ""}`);
      ok(
        fmKeys.includes("PMCID") && fmKeys.includes("mesh_terms"),
        `a PubMed note carries its PMC id and the MeSH headings behind its tags: ${fmKeys.join(", ")}`
      );
      // What citeproc actually sees: mesh_terms is stripped, PMCID is not (CSL defines it).
      const engineFields = (CiteEngine as unknown as { PLUGIN_FIELDS: Set<string> }).PLUGIN_FIELDS;
      ok(
        engineFields.has("mesh_terms") && !engineFields.has("PMCID"),
        "CiteEngine strips mesh_terms and leaves PMCID for citeproc"
      );
    }

    // Plugin-managed frontmatter must not reach citeproc: CSL has a `status` variable, so
    // `status: unread` used to print "Unread." into every bibliography entry.
    const noteFm = { ...items.get(keys[0])!, citekey: keys[0], status: "unread", added: "2026-09-07", tags: ["x"] };
    ok(
      !/unread/i.test(formatCitation(noteFm as CSLItem, "apa")),
      "plugin frontmatter stays out of the formatted citation"
    );

    const label = inTextLabel(items.get(keys[0])!);
    ok(/\(LeCun, 2015\)/.test(label), `inTextLabel: ${label}`);

    // Pandoc grammar shared by extractCitekeys, reading-view rendering and compile:
    // multi-key clusters, locators, suppress-author, prefixes — and code is skipped.
    const grammar = "[@a; @b] [@c, p. 23] [-@d] [see @e] `[@code]` [mail@example.com]";
    const brackets = [...grammar.matchAll(citePattern())].map((m) => keysInCite(m[1]));
    ok(
      JSON.stringify(brackets) === JSON.stringify([["a", "b"], ["c"], ["d"], ["e"], ["code"], ["example.com"]]),
      `citePattern+keysInCite: ${JSON.stringify(brackets)}`
    );
    ok(extractCitekeys(grammar).join() === "a,b,c,d,e,example.com", "extractCitekeys skips code spans");

    // Reading view and compile share one rule: a bracket renders only when EVERY key resolves.
    const known2: Record<string, string> = { a: "(A)", b: "(B)" };
    const look = (k: string) => known2[k] ?? null;
    ok(
      JSON.stringify(resolveCluster(["a", "b"], look)) === '["(A)","(B)"]' &&
        resolveCluster(["a", "typo"], look) === null &&
        resolveCluster([], look) === null,
      "resolveCluster: all keys or nothing"
    );

    // Compile-manuscript rewrites citations; code must survive verbatim, unknown keys stay.
    const src = "Cite [@a; @b] and `[@a]` plus\n```\n[@b]\n```\nand [@zz].";
    const known: Record<string, string> = { a: "(A, 2020)", b: "(B, 1998)" };
    const compiled = replaceCitations(src, (ks) => {
      const l = ks.map((k) => known[k] ?? null);
      return l.length && l.every(Boolean) ? l.join("; ") : null;
    });
    ok(
      compiled.includes("(A, 2020); (B, 1998)") &&
        compiled.includes("`[@a]`") &&
        compiled.includes("```\n[@b]\n```") &&
        compiled.includes("[@zz]"),
      `replaceCitations keeps code + unknown keys: ${JSON.stringify(compiled.slice(0, 60))}`
    );

    // "## References" on the first line / without a trailing newline / with a later section.
    const s1 = splitAtReferences("Intro [@a]\n\n## References");
    ok(s1.base === "Intro [@a]" && s1.tail === "", `splitAtReferences (no trailing \\n): ${JSON.stringify(s1)}`);
    const s2 = splitAtReferences("## References\n\n- old\n");
    ok(s2.base === "" && s2.tail === "", `splitAtReferences (first line): ${JSON.stringify(s2)}`);
    const s3 = splitAtReferences("Body\n\n## References\n\n- old\n\n# Appendix\nkeep\n");
    ok(s3.base === "Body" && s3.tail === "\n# Appendix\nkeep\n", `splitAtReferences (tail kept): ${JSON.stringify(s3)}`);
    const s4 = splitAtReferences("Body\n\n### References\n\n- old\n");
    ok(s4.base === "Body" && s4.tail === "", `splitAtReferences (### heading): ${JSON.stringify(s4)}`);
    const s5 = splitAtReferences("Body\n\n## References\n\n- old\n\n### Notes\nkeep\n");
    ok(s5.base === "Body" && s5.tail === "\n### Notes\nkeep\n", `splitAtReferences (### tail kept): ${JSON.stringify(s5)}`);
    const s6 = splitAtReferences("Body\n\n## References\n\n- old\n\n##\tNotes\nkeep\n");
    ok(s6.tail === "\n##\tNotes\nkeep\n", `splitAtReferences (tabbed tail kept): ${JSON.stringify(s6)}`);

    // "Re-summarize this reference" swaps the EN+KR block; anything after it must survive.
    const fresh = ["## Summary (EN)", "", "**Methods**", "new", "", "## 요약 (KR)", "", "새 요약", ""];
    const old =
      "# T\n\n## Summary (EN)\n\n**Methods**\nold\n\n## 요약 (KR)\n\n옛 요약\n\n# Appendix\nkeep\n";
    const r1 = replaceSummaryBlock(old, fresh);
    ok(
      r1.includes("new") && r1.includes("새 요약") && !r1.includes("old") && !r1.includes("옛 요약") &&
        r1.endsWith("# Appendix\nkeep\n") && r1.startsWith("# T\n\n## Summary (EN)"),
      `replaceSummaryBlock replaces EN+KR, keeps the appendix: ${JSON.stringify(r1)}`
    );
    const r2 = replaceSummaryBlock("# T\n\n## Notes\n\n## Highlights\n", fresh);
    ok(
      r2.startsWith("# T\n\n## Summary (EN)") && r2.includes("새 요약") && r2.endsWith("## Notes\n\n## Highlights\n"),
      `replaceSummaryBlock inserts above ## Notes when absent: ${JSON.stringify(r2)}`
    );
    const r3 = replaceSummaryBlock("## Summary (EN)\n\nold\n\n## References\n\n- ref\n", fresh);
    ok(
      r3.includes("## References\n\n- ref\n") && !r3.includes("old"),
      `replaceSummaryBlock leaves ## References alone: ${JSON.stringify(r3)}`
    );
  }

  // ---- 12. small pure helpers touched by the src/ review ----
  log("\n[12] Helpers");
  {
    // mapPool: order preserved, concurrency capped, all items visited.
    {
      let inFlight = 0;
      let peak = 0;
      const out = await mapPool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 10 + (n % 3) * 5));
        inFlight--;
        return n * 2;
      });
      ok(
        out.join() === "2,4,6,8,10,12,14" && peak <= 3 && peak > 1,
        `mapPool keeps order and caps concurrency (peak ${peak})`
      );
      ok(POOL_WIDTH >= 10, `the worker pool is sized for the LLM wait (${POOL_WIDTH})`);

      // Cancelling a batch: in-flight items finish, no new ones start, and the promise still
      // resolves so the caller can write what completed.
      {
        const ctl = new AbortController();
        let ran = 0;
        let ranAfterAbort = 0;
        const part = await mapPool(
          [1, 2, 3, 4, 5, 6, 7],
          3,
          async (n) => {
            ran++;
            if (ctl.signal.aborted) ranAfterAbort++;
            await new Promise((r) => setTimeout(r, 10));
            if (ran === 3) ctl.abort(); // the first batch of 3 has settled
            return n * 2;
          },
          ctl.signal
        );
        ok(
          ranAfterAbort <= 3 &&
            ran <= 6 &&
            part.filter((v) => v !== undefined).length === ran &&
            part[0] === 2,
          `mapPool stops starting work when aborted and still resolves (ran ${ran}/7)`
        );
      }

      // The retry is the headline fix of 0.4.10 and had no coverage: answer 429 once, then 200.
    {
      let hits = 0;
      const flaky = http.createServer((req, res) => {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          hits++;
          if (hits === 1) {
            res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "1" });
            res.end(JSON.stringify({ error: "slow down" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: "recovered" } }] }));
        });
      });
      await new Promise<void>((r) => flaky.listen(0, "127.0.0.1", r));
      const fport = (flaky.address() as { port: number }).port;
      const started = Date.now();
      const reply = await new LLMClient({
        ...settings,
        llmProvider: "openai",
        llmModel: "mock",
        openaiApiKey: "x",
        openaiBaseUrl: `http://127.0.0.1:${fport}`,
      }).chat([{ role: "user", content: "hi" }], "sys");
      flaky.close();
      ok(
        reply === "recovered" && hits === 2 && Date.now() - started >= 400,
        `a 429 is retried after a wait, not surfaced (${hits} attempts, ${Date.now() - started}ms)`
      );
    }

    // The gate is what lets a 15-wide pool talk to an API that allows 10 requests/second.
      // Measure it: fire concurrently, record when each turn is released.
      resetNcbiGate();
      const stamps: number[] = [];
      await Promise.all(
        Array.from({ length: 5 }, async () => {
          await ncbiGate(true);
          stamps.push(Date.now());
        })
      );
      stamps.sort((a, b) => a - b);
      const gaps = stamps.slice(1).map((t, i) => t - stamps[i]);
      const slack = 25; // timer coarseness
      ok(
        gaps.every((g) => g >= ncbiGapMs(true) - slack) && 1000 / ncbiGapMs(true) < 10,
        `ncbiGate spaces concurrent callers ${gaps.join("/")}ms apart (needs ~${ncbiGapMs(true)})`
      );

      // An idle gate must not charge for a wait nobody owes.
      resetNcbiGate();
      const t0 = Date.now();
      await ncbiGate(false);
      ok(Date.now() - t0 < 50, `an idle gate releases immediately (${Date.now() - t0}ms)`);
      ok(
        1000 / ncbiGapMs(false) < 3 && ncbiGapMs(false) > ncbiGapMs(true),
        `the keyless tier stays under NCBI's 3/s (${(1000 / ncbiGapMs(false)).toFixed(1)}/s)`
      );

      // Mixed tiers: a keyed call following a keyless one must not fire 110ms after it. The
      // keyless request counted against the address's 3/s budget, so the wait between the two
      // has to honour the stricter neighbour, not just the newcomer's own tier.
      resetNcbiGate();
      await ncbiGate(false);
      const mixed = Date.now();
      await ncbiGate(true);
      const waited = Date.now() - mixed;
      ok(
        waited >= ncbiGapMs(false) - 25,
        `a keyed call after a keyless one still waits the keyless gap (${waited}ms, needs ${ncbiGapMs(false)})`
      );
    }

    // fetchPubmedRecord's PMC id must come from the article's OWN ArticleIdList, not the first
    // one anywhere in the XML — efetch also nests an ArticleIdList per *cited reference* inside
    // <ReferenceList>, and an unscoped selector picks up a reference's pmc id as if it were the
    // article's. PMID 39261320 (Sellier 2024, a letter with no PMC of its own) reproduces this
    // live: its third listed reference (Chu 2022) does have one (PMC9002063) and is exactly what
    // an unscoped query returns first. Confirmed against the raw efetch XML before fixing.
    {
      const sellier = await fetchPubmedRecord("39261320");
      ok(sellier.pmc === "", `an article with no PMC of its own reports none, not a cited reference's: pmc="${sellier.pmc}"`);
      ok(sellier.abstract === "", "this record has no <AbstractText> either (it's a Letter) — confirms real efetch XML was parsed, not a stub");
    }

    // esearch drops a one-sided date filter; searchPubmedPage must send both bounds.
    {
      const q = "lumbar spinal stenosis endoscopic";
      // esearch answers a rate-limited call with an error body (total 0), so retry a few times.
      const total = async (o: { from?: string; to?: string }) => {
        for (let i = 0; i < 4; i++) {
          const t = (await searchPubmedPage(q, { n: 1, ...o })).total;
          if (t > 0) return t;
          await new Promise((r) => setTimeout(r, 3000));
        }
        return 0;
      };
      const all = { total: await total({}) };
      const fromOnly = { total: await total({ from: "2024" }) };
      const toOnly = { total: await total({ to: "2010" }) };
      ok(fromOnly.total > 0 && fromOnly.total < all.total, `PubMed from-only date filter narrows the result (${all.total} -> ${fromOnly.total})`);
      ok(toOnly.total > 0 && toOnly.total < all.total, `PubMed to-only date filter narrows the result (${all.total} -> ${toOnly.total})`);
    }

    // Tags: PubMed MeSH is authoritative but thin on recent papers, so the summary's MeSH line
    // tops it up to MIN_TAGS. Author keywords ride along but never substitute for MeSH.
    {
      const many = await buildTags({
        descriptors: ["Spinal Stenosis", "Decompression, Surgical", "Lumbar Vertebrae", "Endoscopy", "Humans", "Treatment Outcome"],
        keywords: ["biportal"],
      });
      ok(many.length >= MIN_TAGS && many.includes("biportal"), `full MeSH kept as-is (${many.length} tags)`);

      // The real case that slipped through: PubMed gave five headings, but "Humans" is dropped
      // as a blanket term, so the note ended up with four and no top-up was attempted.
      const blanket = await buildTags({
        descriptors: ["Humans", "Postoperative Complications", "Endoscopy", "Minimally Invasive Surgical Procedures", "Spinal Diseases"],
        keywords: [],
        meshFromSummary: "Lumbar Vertebrae, Treatment Outcome, Spinal Fusion",
      });
      ok(
        blanket.length >= MIN_TAGS && !blanket.includes("humans"),
        `a blanket heading does not count toward the minimum: ${blanket.join(", ")}`
      );

      // Two real headings + a summary line: the LLM terms are only asked for because we are short.
      const thin = await buildTags({
        descriptors: ["Spinal Stenosis", "Humans"],
        keywords: ["ube"],
        // A model ignoring "one per line" sends exactly this shape, inverted headings and all.
        meshFromSummary: "Lumbar Vertebrae, Decompression, Surgical, Endoscopy, Spinal Fusion, Laminectomy",
      });
      ok(
        thin.length >= MIN_TAGS && thin.includes("spinal-stenosis"),
        `thin MeSH topped up to ${MIN_TAGS}: ${thin.join(", ")}`
      );

      // A model that wraps the list in a sentence must not turn that sentence into a tag —
      // canonicalizeMeshTerms keeps unmatched terms verbatim, so prose would land in frontmatter.
      // NLM publishes inverted names with commas; splitting on commas silently turned one real
      // heading into two fragments, and "Surgical" is itself a heading, so nothing looked wrong.
      const inverted = parseMeshList("Decompression, Surgical\nDiabetes Mellitus, Type 2\n- 5-Methylcytosine");
      ok(
        inverted.length === 3 &&
          inverted[0] === "Decompression, Surgical" &&
          inverted[2] === "5-Methylcytosine",
        `inverted headings and leading digits survive: ${JSON.stringify(inverted)}`
      );

      const chatty = await buildTags({
        descriptors: ["Humans"],
        keywords: [],
        meshFromSummary:
          "Here are 8 MeSH headings for this article: Lumbar Vertebrae, Endoscopy, Treatment Outcome",
      });
      ok(
        chatty.includes("endoscopy") && !chatty.some((t) => /here-are|mesh-headings|article/.test(t)),
        `prose is dropped, the headings beside it are not: ${chatty.join(", ")}`
      );
      ok(
        parseMeshList("1. Spinal Fusion\n2) Endoscopy.").join("|") === "Spinal Fusion|Endoscopy",
        "list markers and a trailing period are stripped, the heading is not"
      );
    }

    // "Find duplicates" must group on ANY shared identifier, like add-time dedup does.
    const notes = [
      { name: "byDoi", item: { DOI: "10.1/X", PMID: "111", title: "Deep learning for spine" } },
      { name: "byPmid", item: { PMID: "111", title: "Deep learning for spine surgery" } },
      { name: "unrelated", item: { DOI: "10.9/Z", title: "Something else entirely here" } },
      { name: "noIds", item: { title: "Editorial" } },
      { name: "noIds2", item: { title: "Editorial" } },
    ];
    const groups = duplicateGroups(notes).map((g) => g.map((n) => n.name).sort().join("+"));
    ok(
      groups.length === 1 && groups[0] === "byDoi+byPmid",
      `duplicateGroups joins on a shared PMID and ignores short titles: ${JSON.stringify(groups)}`
    );

    // A just-created reference must resolve before Obsidian's metadata cache catches up, because
    // MCP immediately follows add_reference with get_reference_source.
    const freshFiles = new Map<string, TFile>();
    const freshText = new Map<string, string>();
    let freshFrontmatter: Record<string, unknown> | null = null;
    const freshApp: any = {
      vault: {
        getAbstractFileByPath: (p: string) => freshFiles.get(p) ?? null,
        getMarkdownFiles: () => [...freshFiles.values()],
        createFolder: async () => undefined,
        create: async (p: string, content: string) => {
          const f = new TFile(p);
          freshFiles.set(p, f);
          freshText.set(p, content);
          return f;
        },
        cachedRead: async (f: TFile) => freshText.get(f.path) ?? "",
      },
      metadataCache: { getFileCache: () => freshFrontmatter ? { frontmatter: freshFrontmatter } : null },
    };
    const freshLibrary = new Library(freshApp, settings);
    const freshItem: CSLItem = { type: "article-journal", title: "Immediate MCP source", PMID: "999999" };
    const freshFile = await freshLibrary.createReference(freshItem);
    const freshCitekey = freshLibrary.findDuplicate(freshItem)!;
    ok(
      freshLibrary.getFile(freshCitekey) === freshFile && freshLibrary.getItem(freshCitekey)?.title === freshItem.title,
      "a just-created reference resolves before metadata-cache refresh"
    );
    // Citekeys stay unique while the metadata cache has parsed nothing: a note already on disk
    // from before this session (only its text is readable), and two overlapping creates.
    const sameKeyItem = (t: string): CSLItem => ({ type: "article-journal", title: t, author: [{ family: "Same", given: "A" }], issued: { "date-parts": [[2024]] } });
    const before = new TFile("References/older.md");
    freshFiles.set(before.path, before);
    freshText.set(before.path, `---\ncitekey: ${generateCitekey(sameKeyItem("Spine outcomes alpha"), settings)}\n---\n`);
    freshLibrary.invalidateKeyCache(); // a note synced in from outside: the plugin's metadata-cache handler drops the key caches
    const [fa, fb] = await Promise.all([
      freshLibrary.createReference(sameKeyItem("Spine outcomes alpha two")),
      freshLibrary.createReference(sameKeyItem("Spine outcomes alpha three")),
    ]);
    const keyOf = (f: TFile) => /^citekey: (\S+)/m.exec(freshText.get(f.path) ?? "")?.[1];
    const threeKeys = new Set([keyOf(before), keyOf(fa), keyOf(fb)]);
    ok(threeKeys.size === 3, `citekeys stay unique before the metadata cache parses anything: ${[...threeKeys].join(", ")}`);
    // review 2 #14: a note synced in after the key cache is warm, before its first metadata parse
    {
      const nextKey = `${generateCitekey(sameKeyItem("Spine outcomes alpha four"), settings)}c`; // the free one after base, a, b
      const synced = new TFile("References/synced-in.md");
      freshFiles.set(synced.path, synced);
      freshText.set(synced.path, `---\ncitekey: ${nextKey}\n---\n`);
      freshLibrary.noteFileCreated(synced.path); // the plugin's vault "create" handler
      const fn = await freshLibrary.createReference(sameKeyItem("Spine outcomes alpha four"));
      ok(keyOf(fn) !== nextKey && keyOf(fn) !== undefined, `a note synced in after the key cache warmed is not given the same citekey (${keyOf(fn)} vs ${nextKey})`);
      freshLibrary.noteFileCreated(fn.path); // its own create event: nothing to drop
      freshFiles.delete(synced.path);
      freshText.delete(synced.path);
    }
    freshFrontmatter = { ...freshItem, citekey: freshCitekey, title: "Updated after cache refresh" };
    ok(
      freshLibrary.getItem(freshCitekey)?.title === "Updated after cache refresh",
      "metadata cache replaces the temporary just-created item"
    );

    // Session registries yield to corrected metadata, findDuplicate matches OpenAlex ids, and a
    // note without a frontmatter citekey is never offered as a duplicate (getFile could not find it).
    {
      const files = new Map<string, TFile>();
      const createdText = new Map<string, string>();
      const fms = new Map<string, Record<string, unknown>>(); // parsed frontmatter per path; absent = not parsed yet
      const app2: any = {
        vault: {
          getAbstractFileByPath: (p: string) => files.get(p) ?? null,
          getMarkdownFiles: () => [...files.values()],
          createFolder: async () => undefined,
          create: async (p: string, content?: string) => {
            const f = new TFile(p);
            files.set(p, f);
            createdText.set(p, content ?? "");
            return f;
          },
          cachedRead: async () => "",
        },
        metadataCache: { getFileCache: (f: TFile) => (fms.has(f.path) ? { frontmatter: fms.get(f.path) } : null) },
      };
      const lib2 = new Library(app2, settings);
      const item: CSLItem = { type: "article-journal", title: "Registry yields to corrections", DOI: "10.5/Old", PMID: "424242" };
      const f = await lib2.createReference(item);
      const oldKey = lib2.findDuplicate(item)!;
      ok(lib2.getFile(oldKey) === f, "registry: unparsed just-created note still resolves");
      ok(lib2.findDuplicate({ type: "article-journal", DOI: "10.5/old" }) === oldKey, "registry: unparsed note still a duplicate by DOI");

      fms.set(f.path, { ...item, citekey: oldKey });
      ok(lib2.getFile(oldKey) === f, "registry: parsed note with the same citekey resolves");
      fms.set(f.path, { ...item, citekey: "newkey" });
      ok(lib2.getFile(oldKey) === null, "registry: after the citekey is renamed the old key no longer resolves");
      ok(lib2.getFile("newkey") === f, "registry: the new key resolves");
      ok(!lib2.citekeyExists(oldKey), "registry: the old key is free again");
      ok(lib2.findDuplicate(item) === "newkey", "registry: a duplicate reports the current citekey");

      fms.set(f.path, { ...item, citekey: "newkey", DOI: "10.5/corrected" });
      lib2.invalidateKeyCache(); // a real edit fires the metadata-cache "changed" handler
      ok(lib2.findDuplicate({ type: "article-journal", DOI: "10.5/old" }) === null, "registry: a corrected DOI frees the old one");
      ok(lib2.findDuplicate({ type: "article-journal", DOI: "10.5/corrected" }) === "newkey", "registry: the new DOI matches");
      ok(lib2.findDuplicate({ type: "article-journal", PMID: "424242" }) === "newkey", "registry: unchanged PMID still matches");

      // openalex_id: URL form vs bare id, case-insensitive; session registry and frontmatter scan.
      const oaItem: CSLItem = { type: "article-journal", title: "From an OpenAlex id", openalex_id: "https://openalex.org/W123456" };
      const fo = await lib2.createReference(oaItem);
      ok(lib2.findDuplicate({ type: "article-journal", openalex_id: "w123456" }) !== null, "openalex: session registry matches a bare lower-case id");
      fms.set(fo.path, { title: "From an OpenAlex id", citekey: "oa2024", openalex_id: "W123456" });
      ok(
        lib2.findDuplicate({ type: "article-journal", openalex_id: "https://openalex.org/w123456" }) === "oa2024",
        "openalex: frontmatter scan matches across URL / bare / case"
      );
      ok(lib2.findDuplicate({ type: "article-journal", openalex_id: "W999" }) === null, "openalex: a different id is not a duplicate");
      // a note on disk from an earlier session (never in the registry), matched by scan only
      const lib3 = new Library(app2, settings);
      ok(lib3.findDuplicate({ type: "article-journal", openalex_id: "W123456" }) === "oa2024", "openalex: fresh library finds it by scan");

      // A note with a DOI but no citekey is not a duplicate (getFile / entries() cannot see it).
      const nk = new TFile("References/nokey.md");
      files.set(nk.path, nk);
      fms.set(nk.path, { title: "A note that has no citekey at all", DOI: "10.7/nokey" });
      ok(lib3.findDuplicate({ type: "article-journal", DOI: "10.7/nokey" }) === null, "a note without a frontmatter citekey is not a duplicate");

      // Identifier map vs. the original full scan: identical answers for DOI / PMID / OpenAlex /
      // title / multi-key queries (earliest note in scan order wins), then invalidation.
      {
        const scan = (q: CSLItem): string | null => {
          const keys = matchKeys(q);
          for (const file of files.values()) {
            const fm = fms.get(file.path);
            if (!fm || !fm.citekey) continue;
            if (matchKeys(fm).some((k) => keys.includes(k))) return String(fm.citekey);
          }
          return null;
        };
        const mk = (name: string, fm: Record<string, unknown>) => {
          const f = new TFile(`References/${name}.md`);
          files.set(f.path, f);
          fms.set(f.path, fm);
          return f;
        };
        const fA = mk("mapA", { citekey: "mapA", title: "Map note A: a long unique title here", DOI: "10.9/AAA", PMID: "9001" });
        const fB = mk("mapB", { citekey: "mapB", title: "Map note B with another long title", DOI: "10.9/bbb", openalex_id: "W9002" });
        mk("mapC", { citekey: "mapC", title: "Map note A: a long unique title here", PMID: "9003" }); // shares A's title
        const lib4 = new Library(app2, settings);
        const queries: CSLItem[] = [
          { type: "article-journal", DOI: "https://doi.org/10.9/aaa" },
          { type: "article-journal", PMID: "9001" },
          { type: "article-journal", PMID: "9003" },
          { type: "article-journal", openalex_id: "https://openalex.org/w9002" },
          { type: "article-journal", title: "MAP NOTE A: a long unique title here" },
          { type: "article-journal", PMID: "9001", DOI: "10.9/bbb" }, // two keys, two notes: the earlier note wins, not the first key
          { type: "article-journal", PMID: "9003", DOI: "10.9/aaa" },
          { type: "article-journal", DOI: "10.9/none", title: "short" },
        ];
        for (const q of queries) {
          ok(lib4.findDuplicate(q) === scan(q), `id map matches the scan: ${JSON.stringify(q).slice(0, 70)} → ${scan(q)}`);
        }
        ok(lib4.findDuplicate(queries[0]) === "mapA", "id map: DOI hit");
        // frontmatter edit + invalidation
        fms.set(fA.path, { ...fms.get(fA.path)!, DOI: "10.9/edited" });
        lib4.invalidateKeyCache();
        ok(lib4.findDuplicate(queries[0]) === null, "id map: invalidated after a frontmatter edit (old DOI free)");
        ok(lib4.findDuplicate({ type: "article-journal", DOI: "10.9/edited" }) === "mapA", "id map: new DOI matches after invalidation");
        // stale map (no invalidation) never returns an edited-away or deleted note
        fms.set(fA.path, { ...fms.get(fA.path)!, DOI: "10.9/edited-again" });
        ok(lib4.findDuplicate({ type: "article-journal", DOI: "10.9/edited" }) === null, "id map: stale entry verified against frontmatter");
        files.delete(fB.path);
        fms.delete(fB.path);
        ok(lib4.findDuplicate({ type: "article-journal", DOI: "10.9/bbb" }) === null, "id map: a deleted note does not match");
        ok(lib4.findDuplicate({ type: "article-journal", openalex_id: "W9002" }) === null, "id map: deleted note gone for every key");
        // a note created after the map was built still matches through the registry
        const nItem: CSLItem = { type: "article-journal", title: "Registry beats the map", DOI: "10.9/fresh" };
        const nf = await lib4.createReference(nItem);
        const nk4 = lib4.findDuplicate(nItem);
        ok(nk4 !== null && lib4.getFile(nk4) === nf, "id map: unparsed new note matches via registry");

        // A title match yields to a differing DOI / PMID, on the map path and the registry path
        const gen = "A generic review title that two papers share";
        mk("titleA", { citekey: "titleA", title: gen, DOI: "10.9/ta", PMID: "7001" });
        const lib5 = new Library(app2, settings);
        ok(lib5.findDuplicate({ type: "article-journal", title: gen, DOI: "10.9/tb" }) === null, "title match: map path ignores a note with a different DOI");
        ok(lib5.findDuplicate({ type: "article-journal", title: gen, PMID: "7002" }) === null, "title match: map path ignores a note with a different PMID");
        ok(lib5.findDuplicate({ type: "article-journal", title: gen }) === "titleA", "title match: map path still matches a bare title");
        ok(lib5.findDuplicate({ type: "article-journal", title: gen, DOI: "10.9/ta" }) === "titleA", "title match: map path matches when the DOI agrees");
        const regItem: CSLItem = { type: "article-journal", title: "Another generic title shared by many papers", DOI: "10.9/r1" };
        await lib5.createReference(regItem);
        ok(lib5.findDuplicate({ type: "article-journal", title: regItem.title, DOI: "10.9/r2" }) === null, "title match: registry path ignores a different DOI");
        ok(lib5.findDuplicate({ type: "article-journal", title: regItem.title }) !== null, "title match: registry path still matches a bare title");

        // Korean titles that share only their ASCII part are different works
        mk("koA", { citekey: "koA", title: "Biportal endoscopy 의 합병증 연구" });
        const lib6 = new Library(app2, settings);
        ok(lib6.findDuplicate({ type: "article-journal", title: "Biportal endoscopy 의 장기 결과 연구" }) === null, "title match: Korean titles differing only in Hangul are not duplicates");
        ok(lib6.findDuplicate({ type: "article-journal", title: "Biportal endoscopy 의 합병증 연구" }) === "koA", "title match: identical Korean title matches");

        // Two overlapping creates of the same work produce one note
        const before = files.size;
        const raceItem: CSLItem = { type: "article-journal", title: "Concurrent add of one work", DOI: "10.9/race" };
        const lib7 = new Library(app2, settings);
        const [r1, r2] = await Promise.all([lib7.createReference(raceItem), lib7.createReference({ ...raceItem })]);
        ok(r1 === r2 && files.size === before + 1, `concurrent createReference of one DOI makes one note (${files.size - before} new)`);
        const [s1, s2] = await Promise.all([
          lib7.createReference({ type: "article-journal", title: "Race two first", DOI: "10.9/race2" }),
          lib7.createReference({ type: "article-journal", title: "Race two second", DOI: "10.9/race3" }),
        ]);
        ok(s1 !== s2, "concurrent createReference of different works makes two notes");

        // A batch of creates does not rescan the library per insert (review #26): the full
        // scans run once, keys stay unique, and a note created here parsing for the first time
        // does not drop the caches, while an outside change does.
        const lib8 = new Library(app2, settings);
        const realGet = app2.vault.getMarkdownFiles;
        let scans = 0;
        app2.vault.getMarkdownFiles = () => {
          scans++;
          return realGet();
        };
        const batchKeys: string[] = [];
        const N = 200;
        for (let i = 0; i < N; i++) {
          const it: CSLItem = {
            type: "article-journal",
            title: `Batch import paper number ${i} with a long distinct title`,
            author: [{ family: "Batch", given: "A" }],
            issued: { "date-parts": [[2020]] },
            DOI: `10.8/batch${i}`,
          };
          if (lib8.findDuplicate(it)) continue;
          const bf = await lib8.createReference(it);
          lib8.invalidateKeyCache(bf.path); // metadataCache "changed" for the note's first parse
          batchKeys.push(String(/^citekey: (\S+)/m.exec(String(createdText.get(bf.path)))?.[1]));
        }
        ok(batchKeys.length === N && new Set(batchKeys).size === N, `${N} batch creates keep citekeys unique (${new Set(batchKeys).size} distinct)`);
        ok(scans <= 6, `${N} batch creates run the full vault scans a handful of times, not per insert (${scans} getMarkdownFiles calls)`);
        const scansBefore = scans;
        lib8.invalidateKeyCache("References/someone-else.md");
        await lib8.createReference({ type: "article-journal", title: "One after an outside change", DOI: "10.8/after" });
        ok(scans > scansBefore, "an outside change drops the caches so the next create rescans");
        app2.vault.getMarkdownFiles = realGet;
      }
    }

    // "Add by PMID" keeps the PMC id the esummary payload already carries, so the fill-gaps
    // command need not re-fetch the record to find it. PMID 19621072 = the PRISMA statement.
    const prisma = await fetchMetadata(detectId("pmid:19621072"), "");
    ok(
      /^PMC\d+$/.test(String(prisma.PMCID || "")),
      `fetchMetadata(PMID) keeps the PMC id: ${String(prisma.PMCID)}`
    );

    const pm = detectId("https://pubmed.ncbi.nlm.nih.gov/26017442/");
    ok(pm.kind === "pmid" && pm.value === "26017442", `detectId(pubmed URL) → ${pm.kind}:${pm.value}`);
    const oaUrl = detectId("https://openalex.org/W2741809807");
    const oaBare = detectId("w2741809807");
    ok(
      oaUrl.kind === "openalex" && oaUrl.value === "W2741809807" && oaBare.kind === "openalex" && oaBare.value === "W2741809807",
      `detectId(OpenAlex URL / bare id) → ${oaUrl.kind}:${oaUrl.value}, ${oaBare.kind}:${oaBare.value}`
    );
    ok(detectId("W2741809807 is great").kind !== "openalex", "a sentence starting with W+digits is not an OpenAlex id");
    ok(JSON.stringify(parsePubDate("2020 Mar 15")) === '{"date-parts":[[2020,3,15]]}', "parsePubDate keeps the day");
    ok(JSON.stringify(parsePubDate("2020")) === '{"date-parts":[[2020]]}', "parsePubDate year only");
    const numericPage = { ...items.get([...items.keys()][0])!, page: 155 as unknown as string };
    const bib = exportRefs([{ citekey: "x", item: numericPage }], "bibtex");
    const ris = exportRefs([{ citekey: "x", item: numericPage }], "ris");
    ok(/pages\s*=\s*\{155\}/.test(bib) && /SP {2}- 155/.test(ris), "export tolerates numeric page");
    const c1 = chunkReference({ citekey: "k", title: "T", year: 2020, tags: ["a"], body: "same body" }, 800);
    const c2 = chunkReference({ citekey: "k", title: "T", year: 2020, tags: ["a"], body: "same body" }, 800);
    const c3 = chunkReference({ citekey: "k", title: "T", year: 2021, tags: ["a"], body: "same body" }, 800);
    ok(chunkHash(c1) === chunkHash(c2) && chunkHash(c1) !== chunkHash(c3), "chunkHash: stable, and sees a prefix change");
  }

  // ---- 13. chat answer → citable note ([n] anchors → [@citekey] clusters) ----
  log("\n[13] Chat answer → citable note");
  {
    const src = ["smith2020", "doe2019", "lee2021"];
    const one = anchorsToCitekeys("Deep nets learn features [2].", src);
    ok(one === "Deep nets learn features [@doe2019].", `single anchor → citekey: ${one}`);

    const many = anchorsToCitekeys("Two lines of work agree [1][3].", src);
    ok(many === "Two lines of work agree [@smith2020; @lee2021].", `[1][3] → one cluster: ${many}`);

    // A number with no source behind it stays exactly as the model wrote it — as does the
    // whole run it sits in, so a half-rewritten cluster can never be produced.
    const dangling = anchorsToCitekeys("Unsupported [9] and mixed [1][9].", src);
    ok(
      dangling === "Unsupported [9] and mixed [1][9].",
      `unmatched anchors left untouched: ${dangling}`
    );

    // Code is data, not prose: `[1]` in a snippet is an array index.
    const code = anchorsToCitekeys("Use `xs[1]` here [1].\n\n```\nys[2]\n```\n", src);
    ok(
      code.includes("`xs[1]`") && code.includes("ys[2]") && code.includes("[@smith2020]"),
      `anchors inside code survive, prose ones do not: ${JSON.stringify(code)}`
    );

    // The whole point: the saved note must be readable by "Update bibliography".
    ok(
      extractCitekeys(many).join("|") === "smith2020|lee2021",
      `extractCitekeys reads the rewritten cluster: ${extractCitekeys(many).join("|")}`
    );
  }

  // ---- 14. "fill gaps" scope (inScope) ----
  log("\n[14] Fill-gaps scope (inScope)");
  {
    const spineA = { file: { path: "References/Spine/a.md" }, item: { tags: ["Spine", "endoscopy"] } };
    const spineB = { file: { path: "References/Spine/b.md" }, item: { tags: "#Spine" } };
    const spine2 = { file: { path: "References/Spine2/c.md" }, item: { tags: ["spine"] } };
    const untagged = { file: { path: "References/other.md" }, item: {} };

    const all: BackfillScope = { kind: "all" };
    ok(
      [spineA, spineB, spine2, untagged].every((e) => inScope(e, all)),
      "all scope matches every entry"
    );

    const note: BackfillScope = { kind: "note", path: spineA.file.path };
    ok(
      inScope(spineA, note) && !inScope(spineB, note) && !inScope(spine2, note),
      "note scope matches only the exact path"
    );

    const folder: BackfillScope = { kind: "folder", folder: "References/Spine" };
    ok(
      inScope(spineA, folder) && inScope(spineB, folder) && !inScope(spine2, folder) && !inScope(untagged, folder),
      "folder scope matches notes under it but not a sibling folder with the same prefix (Spine vs Spine2)"
    );

    const tagPlain: BackfillScope = { kind: "tag", tag: "spine" };
    const tagHash: BackfillScope = { kind: "tag", tag: "#Spine" };
    ok(
      inScope(spineA, tagPlain) && inScope(spineB, tagPlain) && inScope(spine2, tagPlain) && !inScope(untagged, tagPlain),
      "tag scope matches case-insensitively across array/string tags"
    );
    ok(
      inScope(spineA, tagHash) && inScope(spineB, tagHash),
      "tag scope tolerates a leading # on either the scope tag or the stored tag"
    );
    ok(
      !inScope(untagged, { kind: "tag", tag: "endoscopy" }) && !inScope(spineA, { kind: "tag", tag: "nope" }),
      "tag scope does not match an unrelated or missing tag"
    );
  }

  // ---- 15. search filters: year range, tag AND, author facet ----
  log("\n[15] Search filters");
  {
    const mk = (citekey: string, title: string, year: number, tags: string[], authors: string[]) =>
      chunkReference(
        { citekey, title, year, tags, authors, body: `${title}: a study of fusion outcomes.` },
        800
      );
    const docs = [
      ...mk("old2001", "Lumbar fusion", 2001, ["Spinal Fusion", "Outcome"], ["Kim", "Choi"]),
      ...mk("mid2012", "Cervical fusion", 2012, ["Spinal Fusion"], ["Park"]),
      ...mk("new2022", "Adult deformity", 2022, ["Spinal Fusion", "Outcome"], ["Lee", "Kim"]),
    ];
    const fstore = new VectorStore();
    fstore.init(dim, providerId);
    await fstore.addChunks(docs, await embed(docs.map((c) => c.embedText)));
    const [fq] = await embed(["fusion outcomes"]);
    const keys = async (f: SearchFilters, st: VectorStore = fstore) =>
      [...new Set((await st.search(fq, "fusion outcomes", 20, f)).map((h) => h.citekey))].sort().join(",");

    ok((await keys({})) === "mid2012,new2022,old2001", `no filter returns all three: ${await keys({})}`);
    ok((await keys({ yearFrom: 2010 })) === "mid2012,new2022", "yearFrom 2010 drops the 2001 note");
    ok((await keys({ yearFrom: 2005, yearTo: 2015 })) === "mid2012", "yearFrom+yearTo keeps only 2012");
    ok((await keys({ tags: ["Spinal Fusion"] })) === "mid2012,new2022,old2001", "multi-word tag matches whole");
    ok(
      (await keys({ tags: ["Spinal Fusion", "Outcome"] })) === "new2022,old2001",
      "two tags are ANDed (the note missing 'Outcome' drops out)"
    );
    ok((await keys({ tags: ["Nonexistent"] })) === "", "an unknown tag matches nothing");
    ok((await keys({ author: "kim" })) === "new2022,old2001", "author facet matches a non-first author");
    ok((await keys({ author: "Park" })) === "mid2012", "author input is case-insensitive");
    ok(
      (await keys({ author: "Kim", yearFrom: 2015, tags: ["Outcome"] })) === "new2022",
      "author + year + tag combine"
    );

    // persist/restore keeps the new facets filterable, and stamps the schema version
    const fser = await fstore.serialize();
    ok(fser.meta.schema === INDEX_SCHEMA, `meta carries schema ${fser.meta.schema}`);
    const fstore2 = new VectorStore();
    await fstore2.load(fser.docs, fser.vectors.slice(0), fser.meta);
    ok(
      (await keys({ tags: ["Spinal Fusion", "Outcome"], yearFrom: 2010 }, fstore2)) === "new2022",
      "filters still work on a restored index"
    );

    // MeSH/tags sitting outside relevance was the actual gap: a query term hitting ONLY a
    // paper's tags (not its title/body) should move its rank. Isolate it — same title/body on
    // both notes (so `embedText` is identical, meaning the vector score ties exactly), and put
    // the query term in ONLY one note's tags. Any score gap can only come from the tag boost.
    // Bodies differ by one filler word so the two vectors aren't bit-identical (Orama's hybrid
    // normalization needs a non-zero score range across candidates). The query pairs the tag-only
    // term with a word both bodies share ("outcomes"), giving every candidate a real vector score
    // — a query with zero vector signal anywhere degenerates Orama's hybrid fusion to NaN, which
    // would test that edge case instead of the boost.
    const boosted = mk("boostedTag", "Study of outcomes alpha", 2020, ["Neurostimulation"], []);
    const plain = mk("plainText", "Study of outcomes beta", 2020, ["Other"], []);
    const bstore = new VectorStore();
    bstore.init(dim, providerId);
    await bstore.addChunks([...boosted, ...plain], await embed([...boosted, ...plain].map((c) => c.embedText)));
    const [bq] = await embed(["neurostimulation outcomes"]);
    const bhits = await bstore.search(bq, "neurostimulation outcomes", 5, {});
    const bscore = (ck: string) => bhits.find((h) => h.citekey === ck)?.score ?? -1;
    ok(
      bscore("boostedTag") > bscore("plainText"),
      `a tag-only term match outranks an identical note without it: boosted=${bscore("boostedTag")} plain=${bscore("plainText")}`
    );
  }

  // ---- 16. summary language setting ----
  log("\n[16] Summary language setting");
  {
    // The prompt: "en+ko" is the only mode that asks for a ===KR=== block; every other mode
    // (including free-text languages) asks for the structured sections in that language instead.
    const pEn = buildSysPrompt("en");
    ok(!pEn.includes("===KR===") && !/not English/.test(pEn), `en: English sections only, no KR marker`);

    const pKo = buildSysPrompt("ko");
    ok(
      !pKo.includes("===KR===") &&
        /Write the BACKGROUND\/METHODS\/RESULTS\/CONCLUSIONS sections in Korean, not English\./.test(pKo),
      "ko: structured sections asked for in Korean, no separate KR marker"
    );

    const pBoth = buildSysPrompt("en+ko");
    ok(
      pBoth.includes("===KR===") && pBoth.includes("Korean summary must stay concise"),
      "en+ko: unchanged two-block behaviour (EN sections + concise KR)"
    );

    const pCustom = buildSysPrompt("German");
    ok(
      !pCustom.includes("===KR===") &&
        /Write the BACKGROUND\/METHODS\/RESULTS\/CONCLUSIONS sections in German, not English\./.test(pCustom),
      "custom language: one summary in that language, no KR marker"
    );

    // summarizeSource against the mock LLM server: the mock ignores the prompt and always
    // replies with the same marker text, so this exercises the request (language passed through
    // to buildSysPrompt) and the response parse (parseSections) together — for "en" the
    // caller only cares that a KR-shaped reply CAN be parsed, and for "en+ko" that it is.
    const { server: sumServer, port: sumPort, lastBody: sumBody } = await startMockLLM(
      "===BACKGROUND===\nB\n===METHODS===\nM\n===RESULTS===\nR\n===CONCLUSIONS===\nC\n===MESH===\nX, Y"
    );
    try {
      const sumLlm = new LLMClient({
        ...settings,
        llmProvider: "openai",
        llmModel: "mock",
        openaiApiKey: "x",
        openaiBaseUrl: `http://127.0.0.1:${sumPort}`,
      });
      const fakeItem: CSLItem = { title: "T", "container-title": "J", issued: { "date-parts": [[2020]] } };
      const outEn = await summarizeSource(sumLlm, fakeItem, "source text", "abstract", "en");
      ok(
        outEn.background === "B" && outEn.kr === undefined,
        `summarizeSource("en"): structured sections parsed, no kr field: ${JSON.stringify(outEn)}`
      );
      ok(!sumBody().messages?.[0]?.content.includes("===KR==="), "summarizeSource threaded \"en\" into the prompt");
    } finally {
      sumServer.close();
    }

    // summaryBlock: one stable "## Summary" heading regardless of language, so a note
    // summarized in any mode is still found by replaceSummaryBlock later.
    const enBlock = summaryBlock({ background: "B", methods: "M", results: "R", conclusions: "C" });
    ok(enBlock[0] === "## Summary" && !enBlock.some((l) => l.includes("요약")), `en-only block: ${JSON.stringify(enBlock)}`);
    const bothBlock = summaryBlock({ background: "B", kr: "K" });
    ok(
      bothBlock.filter((l) => l === "## Summary").length === 1 && bothBlock.includes("**한국어 요약 (KR)**"),
      `en+ko block: single heading, KR as an inline label: ${JSON.stringify(bothBlock)}`
    );

    // replaceSummaryBlock must still recognise notes written before the heading was unified
    // ("## Summary (EN)" / "## 요약 (KR)"), plus the new bare "## Summary" and a
    // language-suffixed variant, so re-summarize/backfill find and replace all three shapes.
    const freshBlock = ["## Summary", "", "**Methods**", "new", ""];
    const legacyNote =
      "# T\n\n## Summary (EN)\n\n**Methods**\nold\n\n## 요약 (KR)\n\n옛 요약\n\n# Appendix\nkeep\n";
    const rLegacy = replaceSummaryBlock(legacyNote, freshBlock);
    ok(
      rLegacy.includes("new") && !rLegacy.includes("old") && !rLegacy.includes("옛 요약") &&
        rLegacy.endsWith("# Appendix\nkeep\n"),
      `replaceSummaryBlock recognises the legacy EN+KR heading pair: ${JSON.stringify(rLegacy.slice(0, 40))}`
    );
    const newNote = "# T\n\n## Summary\n\n**Methods**\nold\n\n# Appendix\nkeep\n";
    const rNew = replaceSummaryBlock(newNote, freshBlock);
    ok(
      rNew.includes("new") && !rNew.includes("old") && rNew.endsWith("# Appendix\nkeep\n"),
      "replaceSummaryBlock recognises the new bare ## Summary heading"
    );
    const langNote = "# T\n\n## Summary (German)\n\n**Methods**\nalt\n\n# Appendix\nkeep\n";
    const rLang = replaceSummaryBlock(langNote, freshBlock);
    ok(
      rLang.includes("new") && !rLang.includes("alt") && rLang.endsWith("# Appendix\nkeep\n"),
      "replaceSummaryBlock recognises a language-suffixed ## Summary (X) heading"
    );
  }

  // ---- 17. citation map layout (pure force-directed layout behind RelatedView's SVG) ----
  log("\n[17] Citation map layout");
  {
    const W = 320;
    const H = 260;
    // a = the active note (pinned centre) with one cited paper b; c—d are a separate pair.
    const mapNodes: LayoutNode[] = [{ id: "a", pinned: true }, { id: "b" }, { id: "c" }, { id: "d" }];
    const mapEdges: LayoutEdge[] = [
      { source: "a", target: "b" },
      { source: "c", target: "d" },
    ];
    const p1 = layoutGraph(mapNodes, mapEdges, { width: W, height: H });

    ok(p1.size === mapNodes.length, `every node placed: ${p1.size}/${mapNodes.length}`);
    ok(
      [...p1.values()].every(
        (p) => Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.x <= W && p.y >= 0 && p.y <= H
      ),
      `all positions finite and inside ${W}×${H}: ${JSON.stringify([...p1.entries()])}`
    );

    const centre = p1.get("a");
    ok(centre?.x === W / 2 && centre?.y === H / 2, `pinned node stays at the centre: ${JSON.stringify(centre)}`);

    const dist = (i: string, j: string) => {
      const a = p1.get(i);
      const b = p1.get(j);
      if (!a || !b) return Infinity;
      return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2);
    };
    ok(
      dist("a", "b") < dist("a", "c") && dist("c", "d") < dist("a", "c"),
      `springs pull connected nodes together: a-b ${dist("a", "b").toFixed(1)}, c-d ${dist("c", "d").toFixed(
        1
      )}, both under the unconnected a-c ${dist("a", "c").toFixed(1)}`
    );

    // Seeded on a circle by index, never Math.random — same input, same output.
    const p2 = layoutGraph(mapNodes, mapEdges, { width: W, height: H });
    ok(
      [...p1.keys()].every((k) => p1.get(k)?.x === p2.get(k)?.x && p1.get(k)?.y === p2.get(k)?.y),
      "layout is deterministic across two runs"
    );

    // Degree cap: a hub note's map keeps the pinned centre plus the best-connected nodes.
    const hubNodes: LayoutNode[] = [{ id: "hub", pinned: true }];
    for (let i = 0; i < 6; i++) hubNodes.push({ id: `n${i}` });
    // n0 has 3 edges, n1 has 2, n2 has 1, n3..n5 none.
    const hubEdges: LayoutEdge[] = [
      { source: "n0", target: "n1" },
      { source: "n0", target: "n2" },
      { source: "n0", target: "hub" },
      { source: "n1", target: "hub" },
    ];
    const keptIds = topByDegree(hubNodes, hubEdges, 3).map((n) => n.id);
    ok(
      JSON.stringify(keptIds) === JSON.stringify(["hub", "n0", "n1"]),
      `degree cap keeps the pinned node then the best-connected: ${JSON.stringify(keptIds)}`
    );
    ok(
      topByDegree(hubNodes, hubEdges, 99).length === hubNodes.length,
      "degree cap is a no-op when the graph already fits"
    );
  }

  // ---- 19. filters reach the chat ----
  log("\n[19] Filters in the chat pane");
  {
    ok(describeFilters({}) === "", "no filter describes as the empty string");
    ok(
      describeFilters({ yearFrom: 2022, yearTo: 2025 }) === "2022–2025",
      `two-sided year range: "${describeFilters({ yearFrom: 2022, yearTo: 2025 })}"`
    );
    ok(describeFilters({ yearFrom: 2022 }) === "2022–", "an open-ended 'from' keeps the dash");
    ok(describeFilters({ yearTo: 2025 }) === "–2025", "an open-ended 'to' keeps the dash");
    ok(describeFilters({ tags: ["endoscopy"] }) === "tag: endoscopy", "one tag is singular");
    ok(
      describeFilters({ tags: ["endoscopy", "stent"], author: "kim" }) ===
        "tags: endoscopy + stent · author: kim",
      `tags (ANDed with +) and author: "${describeFilters({ tags: ["endoscopy", "stent"], author: "kim" })}"`
    );

    // End-to-end: the same question, filtered and not, against a real Orama index.
    const cdocs = chunkReference(
      { citekey: "old2001", title: "Lumbar fusion", year: 2001, tags: [], authors: ["Kim"], body: "Fusion outcomes at ten years." },
      800
    );
    const cstore = new VectorStore();
    cstore.init(dim, providerId);
    await cstore.addChunks(cdocs, await embed(cdocs.map((c) => c.embedText)));
    const { server: cserver, port: cport } = await startMockLLM();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cidx: any = {
        ready: true,
        search: async (q: string, f: SearchFilters = {}) =>
          cstore.search((await embed([q]))[0], q, 20, f),
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const clib: any = { getItem: () => null };
      const chat = new RagChat(cidx, clib, {
        ...settings,
        llmProvider: "openai" as const,
        llmModel: "mock",
        openaiApiKey: "x",
        openaiBaseUrl: `http://127.0.0.1:${cport}`,
      });
      const open = await chat.answer("fusion outcomes");
      ok(open.sources.length > 0, `unfiltered chat retrieves ${open.sources.length} source(s)`);
      const scoped = await chat.answer("fusion outcomes", [], { yearFrom: 2030 });
      ok(scoped.sources.length === 0, "a yearFrom past every note leaves the answer with no sources");
    } finally {
      cserver.close();
    }
  }

  // ---- 21. Evidence for the paragraph you are writing (pure logic) ----
  log("\n[21] Writing evidence (paragraphs, claim heuristic, hit ranking)");
  {
    const manuscript = [
      "---",
      "title: Draft",
      "---",
      "",
      "# Intro",
      "",
      "Some prose paragraph that cites work properly and runs well beyond eight words [@smith2020].",
      "",
      "This paragraph asserts something substantial about the world without any citation at all.",
      "",
      "```js",
      'const cite = "[@fake]";',
      "```",
      "",
      "Is this a claim that needs a citation for its assertion to hold?",
      "",
      "- alpha",
      "- beta",
      "",
      "## References",
      "",
      "- Smith. A cited work whose entry also runs beyond eight words here.",
    ].join("\n");

    const paras = paragraphsOf(manuscript);
    ok(paras.length === 4, `paragraphsOf: heading/fence/frontmatter/blank skipped → ${paras.length} paragraphs`);
    ok(
      paras.every((p) => manuscript.slice(p.start, p.end) === p.text),
      "paragraphsOf: start/end offsets address the paragraph exactly (insertion point)"
    );
    ok(
      !paras.some((p) => p.text.includes("title: Draft")),
      "paragraphsOf: frontmatter is not a paragraph"
    );
    ok(!paras.some((p) => p.text.includes("fake")), "paragraphsOf: fenced code block is skipped");
    ok(
      !paras.some((p) => p.text.includes("Smith.")),
      "paragraphsOf: nothing below ## References is returned"
    );
    ok(
      paras.filter((p) => p.cited).length === 1 && paras[0].cited,
      "paragraphsOf: only the [@smith2020] paragraph is cited (the fenced [@fake] does not count)"
    );
    ok(
      paras.some((p) => p.text === "- alpha\n- beta"),
      "paragraphsOf: a list block survives as one paragraph"
    );

    ok(
      looksLikeClaim("Regular aspirin use lowers the incidence of colorectal adenoma in older adults."),
      "looksLikeClaim: a long declarative sentence is a claim"
    );
    ok(!looksLikeClaim("Aspirin lowers risk."), "looksLikeClaim: under eight words is not a claim");
    ok(
      !looksLikeClaim("Regular aspirin use lowers the incidence of colorectal adenoma in adults"),
      "looksLikeClaim: no full stop is not a claim"
    );
    ok(
      !looksLikeClaim("Why does this matter? The mechanism is still unclear in every published cohort."),
      "looksLikeClaim: a paragraph that asks a question is not a claim"
    );
    ok(
      !looksLikeClaim("We describe a retrospective cohort of two hundred consecutive patients."),
      "looksLikeClaim: the author's own plan language is not a claim"
    );
    ok(
      !looksLikeClaim("This section explains how the retrieval index is built and then persisted."),
      "looksLikeClaim: signposting is not a claim"
    );
    ok(
      !looksLikeClaim("Figure 2 shows the distribution of scores across the whole evaluation corpus."),
      "looksLikeClaim: a pointer to the author's own exhibit is not a claim"
    );
    ok(
      !looksLikeClaim("In summary, the retrieval index improved precision on every benchmark run."),
      "looksLikeClaim: a hedged wrap-up is not a claim"
    );

    const claims = unsupportedClaims(manuscript);
    ok(
      claims.length === 1 && claims[0].text.startsWith("This paragraph asserts"),
      `unsupportedClaims: exactly the one uncited assertion → ${JSON.stringify(claims.map((c) => c.text.slice(0, 30)))}`
    );

    const hit = (citekey: string, id: string, score: number): SearchHit => ({
      id,
      citekey,
      title: citekey.toUpperCase(),
      section: "abstract",
      year: 2020,
      text: `chunk ${id}`,
      score,
    });
    const hits = [hit("a", "a#1", 0.4), hit("b", "b#1", 0.9), hit("a", "a#2", 0.7), hit("c", "c#1", 0.2)];
    const ranked = rankHits(hits);
    ok(
      ranked.length === 3 && ranked.map((h) => h.citekey).join(",") === "a,b,c",
      `rankHits: one row per citekey, retrieval order kept → ${ranked.map((h) => h.citekey).join(",")}`
    );
    ok(ranked[0].score === 0.7, `rankHits: keeps the best-scoring chunk per reference → ${ranked[0].score}`);
    ok(rankHits(hits, 2).length === 2, "rankHits: caps at max");

    const ins1 = citationInsertion("Outcomes were comparable.", "a");
    const ins2 = citationInsertion("Outcomes were comparable", "a");
    const ins3 = citationInsertion("Outcomes were comparable ", "a");
    ok(
      ins1.back === 1 && ins1.text === " [@a]" && ins2.back === 0 && ins2.text === " [@a]" && ins3.back === 0 && ins3.text === "[@a]",
      `citationInsertion: before the full stop, after a space → ${JSON.stringify([ins1, ins2, ins3])}`
    );
    ok(citationInsertion("", "a").text === "[@a]" && citationInsertion("wait...", "a").back === 0, "citationInsertion: empty prefix and an ellipsis are left alone");

    // Non-prose blocks: a callout, a table row and a comment must never be offered as claims.
    const only = (md: string) => paragraphsOf(md).map((p) => p.text).join(" | ");
    ok(
      only("> [!note] Tip\n> A quoted sentence long enough to read like ordinary prose.") === "",
      `paragraphsOf: a callout/blockquote is not prose → "${only("> [!note] Tip\n> A quoted sentence.")}"`
    );
    ok(
      only("| head | value |\n| --- | --- |\n| alpha | beta |") === "",
      "paragraphsOf: a table is not prose"
    );
    ok(
      only("%%\nA private comment that asserts something about the world.\n%%") === "",
      "paragraphsOf: a %% comment block is skipped"
    );
    ok(
      only("%% inline comment %%\nReal prose that follows the comment.") === "Real prose that follows the comment.",
      "paragraphsOf: a one-line %% comment is skipped, the prose after it is not"
    );
    ok(
      only("<!--\nA hidden editorial note.\n-->\nReal prose that follows the comment.") === "Real prose that follows the comment.",
      "paragraphsOf: an HTML comment block is skipped"
    );

    // Cluster merge: what citationEdit says to insert, applied to the text before the cursor.
    const known = (k: string) => k === "a" || k === "b";
    const apply = (before: string, key: string): string => {
      const e = citationEdit(before, key, known);
      if (!e) return "(already cited)";
      return before.slice(0, before.length - e.back) + e.text + before.slice(before.length - e.back);
    };
    ok(
      apply("Outcomes were comparable [@a].", "b") === "Outcomes were comparable [@a; @b].",
      `citationEdit: merges into the cluster behind terminal punctuation → "${apply("Outcomes were comparable [@a].", "b")}"`
    );
    ok(
      apply("Mail me at [john@x.org]", "b") === "Mail me at [john@x.org] [@b]",
      `citationEdit: [john@x.org] is not a citation cluster → "${apply("Mail me at [john@x.org]", "b")}"`
    );
    ok(apply("Outcomes were comparable [@a]", "a") === "(already cited)", "citationEdit: the key is already in the cluster");
    ok(
      apply("Outcomes were comparable [@zz]", "b") === "Outcomes were comparable [@zz] [@b]",
      "citationEdit: a bracket whose keys are not in the library is not a cluster"
    );
  }

  // ---- 20. Linked-PDF stash (pdfStash + chunk growth) ----
  log("\n[20] Linked-PDF stash");
  {
    const bare = "# Paper\n\n## Notes\n\nA sentence.";
    ok(!hasStashedText(bare), "hasStashedText: a bare note has no stash");
    const once = appendStash(bare, "Full text of the paper.");
    ok(
      hasStashedText(once) && once.includes(STASH_MARKER) && once.includes("Full text of the paper."),
      "appendStash: writes the marker and the text"
    );
    ok(appendStash(once, "OTHER TEXT") === once, "appendStash: idempotent — a second call changes nothing");
    ok(appendStash(bare, "   \n ") === bare, "appendStash: nothing to stash leaves the body alone");
    const cut = appendStash(bare, "x".repeat(500), 100);
    const kept = ((cut.split(STASH_MARKER)[1] ?? "").match(/x/g) || []).length;
    ok(kept === 100 && /…\[truncated\]/.test(cut), `appendStash: trims to maxChars (${kept} kept) and says so`);

    ok(resolvePdfLink("[[a.pdf]]") === "a.pdf", "resolvePdfLink: [[a.pdf]]");
    ok(resolvePdfLink("[[folder/a.pdf|alias]]") === "folder/a.pdf", "resolvePdfLink: strips folder alias");
    ok(resolvePdfLink("a.pdf") === "a.pdf", "resolvePdfLink: a bare path works too");
    ok(resolvePdfLink("[[a.pdf#page=3]]") === "a.pdf", "resolvePdfLink: a #page anchor is not part of the path");
    ok(
      resolvePdfLink("[[folder/a.pdf#page=3|alias]]") === "folder/a.pdf",
      "resolvePdfLink: anchor and alias together"
    );
    ok(resolvePdfLink("[[a.md]]") === null, "resolvePdfLink: a non-PDF link is not a PDF");
    ok(resolvePdfLink(undefined) === null, "resolvePdfLink: missing frontmatter → null");

    // A linked PDF's text must actually reach the index: extract it the way the command does
    // (pdfjs behind the injectable loader), stash it, and re-chunk the note.
    setPdfjsLoader(async () => ({
      GlobalWorkerOptions: { workerSrc: "" },
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 19,
          getPage: async (p: number) => ({
            getTextContent: async () => ({
              items: [{ str: `Page ${p}. ` + "clinical outcome after endoscopic decompression. ".repeat(40) }],
            }),
          }),
        }),
      }),
    }));
    const doc = await extractPdfText(new ArrayBuffer(8));
    const input = { citekey: "k", title: "T", year: 2020, tags: [] as string[], abstract: "A short abstract." };
    const before = chunkReference({ ...input, body: bare }, 800);
    const after = chunkReference({ ...input, body: appendStash(bare, doc.text) }, 800);
    ok(
      doc.pages === 19 && after.length > before.length,
      `stashed full text chunks into more pieces: ${before.length} → ${after.length} (${doc.pages}p)`
    );

    // The "nothing extractable" check lives in extractPdfText itself, so every caller gets it.
    setPdfjsLoader(async () => ({
      GlobalWorkerOptions: { workerSrc: "" },
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({ getTextContent: async () => ({ items: [] }) }),
        }),
      }),
    }));
    let scanned = "";
    try {
      await extractPdfText(new ArrayBuffer(8));
    } catch (e) {
      scanned = e instanceof Error ? e.message : String(e);
    }
    ok(/no extractable text/i.test(scanned), `extractPdfText: an image-only PDF throws for every caller → "${scanned}"`);

    // A PDF pdfjs never finishes must not hold a batch (or its cancel button) open forever.
    let destroyed = 0;
    setPdfjsLoader(async () => ({
      GlobalWorkerOptions: { workerSrc: "" },
      getDocument: () => ({ promise: new Promise<never>(() => {}), destroy: async () => void destroyed++ }),
    }));
    const why = async (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => (e instanceof Error ? e.message : String(e)));
    const timedOut = await why(extractPdfText(new ArrayBuffer(8), { timeoutMs: 50 }));
    ok(/timed out/i.test(timedOut), `extractPdfText: a stuck PDF times out → "${timedOut}"`);
    const ctl = new AbortController();
    const pending = why(extractPdfText(new ArrayBuffer(8), { signal: ctl.signal, timeoutMs: 60_000 }));
    ctl.abort();
    const cancelled = await pending;
    ok(cancelled === "Cancelled" && destroyed === 2, `extractPdfText: cancel rejects a stuck PDF at once and destroys its task → "${cancelled}", destroyed ${destroyed}`);
  }

  log("\nDONE.");

  // ---- 22. Retrieval diversity cap + LLM rerank parsing ----
  log("\n[22] Retrieval cap & rerank");
  {
    const hit = (citekey: string, id: number, score: number) =>
      ({ id: `${citekey}#${id}`, citekey, title: citekey, section: "abstract", year: 2024, text: `t${id}`, score }) as any;
    // One paper with a stashed full text produces many chunks; it used to take every slot.
    const greedy = [
      hit("a", 0, 9), hit("a", 1, 8), hit("a", 2, 7), hit("a", 3, 6), hit("a", 4, 5),
      hit("b", 0, 4), hit("c", 0, 3), hit("d", 0, 2),
    ];
    const capped = capPerReference(greedy, 5, 3);
    ok(capped.length === 5, `cap returns k hits: ${capped.length}`);
    ok(capped.filter((h) => h.citekey === "a").length === 3, "cap keeps at most 3 chunks per reference");
    ok(new Set(capped.map((h) => h.citekey)).size === 3, "cap spreads 5 slots over 3 papers (uncapped: 1)");
    ok(capped[0].id === "a#0", "cap preserves score order among what it keeps");

    // A question only two papers can answer must still return k passages.
    const narrow = [hit("a", 0, 9), hit("a", 1, 8), hit("a", 2, 7), hit("a", 3, 6), hit("b", 0, 5)];
    const topped = capPerReference(narrow, 5, 3);
    ok(topped.length === 5, "cap tops back up from the spill when diversity runs out");
    ok(topped[4].citekey === "a" && topped[4].id === "a#3", "topped-up hit is the best of the spill");

    ok(capPerReference([], 5, 3).length === 0, "cap on an empty result set");

    // Rerank replies are model output: tolerate prose, repeats, and out-of-range numbers.
    ok(parseRerankOrder("[3,1,2]", 3).join() === "2,0,1", "rerank order: clean JSON array");
    ok(parseRerankOrder("Sure! Here you go: [2, 1]", 3).join() === "1,0,2", "rerank order: prose around the array, missing index appended");
    ok(parseRerankOrder("[2,2,9,1]", 3).join() === "1,0,2", "rerank order: repeats and out-of-range dropped");
    ok(parseRerankOrder("no numbers at all", 3).join() === "0,1,2", "rerank order: unusable reply keeps retrieval order");
    ok(parseRerankOrder("[3,2,1]", 3).length === 3, "rerank order returns every index exactly once");

    const longHit = hit("x", 0, 1);
    longHit.text = "y".repeat(900);
    const prompt = buildRerankUser("does it work?", [longHit]);
    ok(prompt.includes("[1] (x, 2024)"), "rerank prompt numbers each passage with its title/year");
    ok(prompt.includes("…") && prompt.length < 700, `rerank prompt truncates long passages: ${prompt.length} chars`);

    // Structural candidates from the citation graph: papers coupled to a top hit that the
    // search itself never surfaced, offered to the reranker (not the answer) as unscored hits.
    const graphLib = new Map<string, { title: string; abstract?: string; issued?: unknown }>([
      ["e", { title: "Coupled to a", abstract: "shares references with a" }],
      ["f", { title: "Coupled to a, second", abstract: "also shares references with a" }],
      ["g", { title: "Coupled to a, third — should be cut by maxPerHit", abstract: "text" }],
      ["h", { title: "Coupled to c but has no abstract — should be skipped", abstract: undefined }],
      ["b", { title: "Coupled to b but already a hit — should be skipped", abstract: "text" }],
    ]);
    const fakeLib = { getItem: (ck: string) => graphLib.get(ck) ?? null };
    const fakeGraph = {
      coupled: (citekey: string, minShared?: number) => {
        ok(minShared === 2, `coupledCandidates asks the graph for its own default minShared: ${minShared}`);
        if (citekey === "a") return [{ citekey: "e", shared: 3 }, { citekey: "f", shared: 2 }, { citekey: "g", shared: 2 }];
        if (citekey === "b") return [{ citekey: "b", shared: 5 }]; // already a hit
        if (citekey === "c") return [{ citekey: "h", shared: 2 }]; // no abstract in the library
        return [];
      },
    };
    const seedHits = [hit("a", 0, 9), hit("b", 0, 4), hit("c", 0, 3), hit("d", 0, 2)]; // d is the 4th distinct citekey, past the default top-3 anchor cutoff
    const extra = coupledCandidates(seedHits, fakeGraph, fakeLib);
    ok(extra.map((h) => h.citekey).sort().join() === "e,f", `coupled: only e,f survive (g cut by maxPerHit, h has no abstract, b already a hit): ${extra.map((h) => h.citekey)}`);
    ok(extra.every((h) => h.score === 0), "coupled candidates are unscored — the reranker decides, not retrieval order");
    ok(extra.every((h) => h.section === "abstract"), "coupled candidates carry the paper's abstract as their text");

    const queriedFor: string[] = [];
    const trackingGraph = { coupled: (ck: string) => { queriedFor.push(ck); return []; } };
    coupledCandidates(seedHits, trackingGraph, fakeLib, { anchorHits: 1 });
    ok(queriedFor.join() === "a", `anchorHits: 1 queries only the top hit's citekey, not b/c/d: [${queriedFor}]`);
  }

  // ---- 23. Plugin id migration ----
  log("\n[23] Plugin id migration");
  {
    const secrets = new Map<string, string>([["rag-obsidian-openaiapikey", "legacy-key"]]);
    let saved = 0;
    const plugin = Object.assign(Object.create(ScholarRagPlugin.prototype), {
      app: {
        secretStorage: {
          getSecret: (id: string) => secrets.get(id) ?? null, // the real API: null = never set
          setSecret: (id: string, value: string) => secrets.set(id, value),
        },
      },
      manifest: { id: "academic-paper-citation-manager" },
      loadData: async () => ({}),
      saveSettings: async () => { saved += 1; },
    }) as ScholarRagPlugin;

    await plugin.loadSettings();
    ok(plugin.settings.openaiApiKey === "legacy-key", "the renamed plugin reads the legacy keychain id");
    ok(
      secrets.get("academic-paper-citation-manager-openaiapikey") === "legacy-key",
      "the legacy key is copied to the current keychain id"
    );
    ok(saved === 1, "key migration persists settings once");
    ok(secrets.get("rag-obsidian-openaiapikey") === "", "the legacy keychain id is blanked after the copy");

    // A key the user cleared (current id stored as "") must not come back from the legacy id.
    const cleared = new Map<string, string>([
      ["rag-obsidian-openaiapikey", "old-key"],
      ["academic-paper-citation-manager-openaiapikey", ""],
    ]);
    const clearedPlugin = Object.assign(Object.create(ScholarRagPlugin.prototype), {
      app: { secretStorage: { getSecret: (id: string) => cleared.get(id) ?? null, setSecret: (id: string, v: string) => cleared.set(id, v) } },
      manifest: { id: "academic-paper-citation-manager" },
      loadData: async () => ({}),
      saveSettings: async () => undefined,
    }) as ScholarRagPlugin;
    await clearedPlugin.loadSettings();
    ok(clearedPlugin.settings.openaiApiKey === "", "a key cleared at the current id stays cleared across a reload");
    ok(cleared.get("academic-paper-citation-manager-openaiapikey") === "", "…and the current id is not refilled from the legacy id");

    let plaintextSaved = 0;
    const plaintext = Object.assign(Object.create(ScholarRagPlugin.prototype), {
      app: {
        secretStorage: {
          getSecret: (id: string) => id.endsWith("-openaiapikey") ? "same-key" : null,
          setSecret: () => undefined,
        },
      },
      manifest: { id: "academic-paper-citation-manager" },
      loadData: async () => ({ openaiApiKey: "same-key" }),
      saveSettings: async () => { plaintextSaved += 1; },
    }) as ScholarRagPlugin;
    await plaintext.loadSettings();
    ok(plaintextSaved === 1, "a plaintext data.json key is blanked even when keychain already matches");

    let providerSaved = 0;
    const legacyProvider = Object.assign(Object.create(ScholarRagPlugin.prototype), {
      app: {},
      manifest: { id: "academic-paper-citation-manager" },
      loadData: async () => ({ embeddingProvider: "transformers", embeddingModel: "Xenova/old" }),
      saveSettings: async () => { providerSaved += 1; },
    }) as ScholarRagPlugin;
    await legacyProvider.loadSettings();
    ok(
      legacyProvider.settings.embeddingProvider === "openai" &&
        legacyProvider.settings.embeddingModel === DEFAULT_SETTINGS.embeddingModel,
      "the removed remote-code provider migrates to the safe default"
    );
    ok(providerSaved === 1, "the provider migration is persisted without SecretStorage");
  }
  // ---- 24. IndexManager: stray deletes, provider refresh, model switch ----
  log("\n[24] IndexManager (path-safe removal, provider cache key, model switch)");
  {
    const embedCalls: { auth: string; model: string }[] = [];
    const embUrls: string[] = [];
    let embBroken = false; // answer 400 (not retried), to prove nothing is re-embedded
    // Failure hooks for the index-update checks: embedding requests / texts seen, a marker that makes
    // a batch fail (400), requests after the first N that fail, and a number of short 200 payloads.
    let embReqs = 0;
    let embTexts = 0;
    let embFailMarker = "";
    let embFailAfter = Infinity;
    let embShortNext = 0;
    let embOddDim = ""; // a text holding this gets a 4-d vector among the 16-d ones
    let embHold: Promise<void> | null = null; // answers wait for it (a request in flight)
    const embSrv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", async () => {
        const b = JSON.parse(body || "{}") as { model: string; input: string[] };
        embedCalls.push({ auth: String(req.headers.authorization ?? ""), model: b.model });
        embUrls.push(req.url ?? "");
        res.setHeader("content-type", "application/json");
        if (embBroken) {
          res.statusCode = 400;
          res.end("{}");
          return;
        }
        if (req.url?.includes("rerank")) {
          res.end("{}"); // a rerank call; the reranker falls back to retrieval order
          return;
        }
        if (req.url === "/api/embed") {
          res.end(JSON.stringify({ embeddings: b.input.map((t) => hashEmbed(t, 16)) }));
          return;
        }
        embReqs++;
        embTexts += b.input.length;
        if (embHold) await embHold;
        if (embReqs > embFailAfter || (embFailMarker && b.input.some((t) => t.includes(embFailMarker)))) {
          res.statusCode = 400;
          res.end("{}");
          return;
        }
        if (embShortNext > 0) {
          embShortNext--;
          res.end(JSON.stringify({ data: b.input.slice(1).map((t, index) => ({ index, embedding: hashEmbed(t, 16) })) }));
          return;
        }
        res.end(JSON.stringify({ data: b.input.map((t, index) => ({ index, embedding: hashEmbed(t, embOddDim && t.includes(embOddDim) ? 4 : 16) })) }));
      });
    });
    await new Promise<void>((r) => embSrv.listen(0, "127.0.0.1", () => r()));
    const embPort = (embSrv.address() as { port: number }).port;

    const disk = new Map<string, string | ArrayBuffer>();
    let readGate: Promise<void> | null = null;
    let appends = 0;
    const adapter = {
      exists: async (p: string) => disk.has(p) || [...disk.keys()].some((k) => k.startsWith(`${p}/`)),
      mkdir: async () => undefined,
      read: async (p: string) => String(disk.get(p)),
      write: async (p: string, d: string) => void disk.set(p, d),
      append: async (p: string, d: string) => void disk.set(p, String(disk.get(p) ?? "") + d),
      readBinary: async (p: string) => {
        if (readGate) await readGate; // a slow disk, for the restore-ordering test
        return (disk.get(p) as ArrayBuffer).slice(0); // a real adapter hands out a fresh buffer (the store takes it over)
      },
      writeBinary: async (p: string, d: ArrayBuffer) => void disk.set(p, d),
      appendBinary: async (p: string, d: ArrayBuffer) => {
        appends++;
        const old = (disk.get(p) as ArrayBuffer | undefined) ?? new ArrayBuffer(0);
        const joined = new Uint8Array(old.byteLength + d.byteLength);
        joined.set(new Uint8Array(old), 0);
        joined.set(new Uint8Array(d), old.byteLength);
        disk.set(p, joined.buffer);
      },
      list: async (dir: string) => ({ files: [...disk.keys()].filter((k) => k.startsWith(`${dir}/`) && !k.slice(dir.length + 1).includes("/")) }),
      remove: async (p: string) => void disk.delete(p),
      rename: async (a: string, b: string) => {
        disk.set(b, disk.get(a) as string);
        disk.delete(a);
      },
    };
    // Test hooks: make a write to one path throw (a crash), count writes per path.
    let crashOn = "";
    const writes: string[] = [];
    const realWrite = adapter.write;
    adapter.write = async (p: string, d: string) => {
      writes.push(p);
      if (crashOn && p.endsWith(crashOn)) throw new Error("simulated crash");
      return realWrite(p, d);
    };
    const notes = new Map<string, { fm: Record<string, unknown>; body: string }>([
      ["References/a.md", { fm: { citekey: "smith2024", title: "Alpha", abstract: "alpha alpha study" }, body: "alpha body" }],
      ["References/b.md", { fm: { citekey: "jones2023", title: "Beta", abstract: "beta beta study" }, body: "beta body" }],
    ]);
    const tfile = (p: string) => new TFile(p);
    const app = {
      vault: {
        adapter,
        getMarkdownFiles: () => [...notes.keys()].map(tfile),
        read: async (f: TFile) => `---\n---\n${notes.get(f.path)?.body ?? ""}`,
        getAbstractFileByPath: (p: string) => (notes.has(p) ? tfile(p) : null),
      },
      metadataCache: { getFileCache: (f: TFile) => ({ frontmatter: notes.get(f.path)?.fm }) },
    };
    const mset: ScholarRagSettings = {
      ...DEFAULT_SETTINGS,
      embeddingProvider: "openai",
      embeddingModel: "model-a",
      openaiBaseUrl: `http://127.0.0.1:${embPort}`,
      openaiApiKey: "key-one",
      queryExpansion: false,
      indexLocal: false,
    };
    const mgr = new IndexManager(app as never, { folder: () => "References", getItem: () => undefined } as never, mset, "plugin");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const priv = mgr as any;
    await mgr.rebuild();
    const built = mgr.count;
    ok(built > 0 && mgr.indexedModelId === "openai:model-a", `rebuilt over 2 notes: ${built} chunks, model ${mgr.indexedModelId}`);

    // 1. untracked paths own no chunks
    await mgr.removeFile("Drafts/smith2024.md");
    ok(mgr.count === built, "deleting Drafts/smith2024.md leaves reference smith2024 indexed");
    await priv.reindexNow(tfile("Drafts/smith2024.md")); // no frontmatter → no chunks
    ok(mgr.count === built, "a chunkless untracked note does not drop smith2024 either");
    notes.set("References/b.md", { fm: {}, body: "" });
    await priv.reindexNow(tfile("References/b.md"));
    ok(mgr.count < built, "a tracked note that lost its chunks is still removed from the index");
    notes.set("References/b.md", { fm: { citekey: "jones2023", title: "Beta", abstract: "beta beta study" }, body: "beta body" });
    await mgr.removeFile("References/a.md");
    ok(mgr.count < built, "removing the tracked path still removes its chunks");
    await mgr.rebuild();
    const full = mgr.count;

    // 2. provider cache key
    const p0 = priv.getProvider();
    mset.topK = 5;
    mset.ollamaUrl = "http://127.0.0.1:1";
    ok(priv.getProvider() === p0, "unrelated settings (topK, ollamaUrl while on OpenAI) keep the provider");
    mset.openaiApiKey = "key-two";
    const p1 = priv.getProvider();
    ok(p1 !== p0, "changing the API key creates a new provider");
    const p1b = priv.getProvider();
    ok(p1b === p1, "...and it is then cached");
    mset.openaiBaseUrl = `http://localhost:${embPort}`;
    const p2 = priv.getProvider();
    ok(p2 !== p1, "changing the base URL creates a new provider");
    ok(!priv.providerKey.includes("key-two"), "the raw API key is not kept in the cache key");

    // query cache follows the provider
    embedCalls.length = 0;
    await mgr.search("alpha", {}, 5, { translate: false });
    await mgr.search("alpha", {}, 5, { translate: false });
    ok(embedCalls.length === 1, `a repeated query is served from the cache (${embedCalls.length} call)`);
    mset.openaiApiKey = "key-three";
    await mgr.search("alpha", {}, 5, { translate: false });
    ok(
      embedCalls.length === 2 && embedCalls[1].auth === "Bearer key-three",
      `a new key clears the query cache and is sent: ${embedCalls.map((c) => c.auth)}`
    );

    // 3. model switch with the store loaded
    mset.embeddingModel = "model-b";
    let msg = "";
    try {
      await mgr.search("alpha", {}, 5, { translate: false });
    } catch (e) {
      msg = e instanceof Error ? e.message : String(e);
    }
    ok(/embedding model changed/.test(msg) && /Update search index/.test(msg), `search after a model change asks for a rebuild: ${msg}`);
    notes.set("References/a.md", { fm: { citekey: "smith2024", title: "Alpha", abstract: "edited abstract" }, body: "x" });
    const warns: string[] = [];
    const realWarn = console.warn;
    console.warn = (...a: unknown[]) => void warns.push(a.join(" "));
    embedCalls.length = 0;
    let wrote: boolean;
    try {
      wrote = await priv.reindexNow(tfile("References/a.md"));
    } finally {
      console.warn = realWarn;
    }
    ok(
      wrote === false && embedCalls.length === 0 && mgr.count === full && mgr.indexedModelId === "openai:model-a",
      "incremental reindex under a different model writes nothing"
    );
    ok(warns.some((w) => /rebuild required/.test(w)), "...and says why with a console warning");
    await mgr.rebuild();
    ok(mgr.indexedModelId === "openai:model-b", "rebuild() relabels the index with the new model");
    const after = await mgr.search("alpha", {}, 5, { translate: false });
    ok(after.length > 0, `search works again after the rebuild (${after.length} hits)`);

    // ---- 25. generation files: crash-safe persist, legacy layout, cleanup, chunked vectors ----
    log("\n[25] Index persistence (generation files)");
    const dir = "plugin/index";
    const indexFiles = () => [...disk.keys()].filter((k) => k.startsWith(`${dir}/`)).map((k) => k.slice(dir.length + 1)).sort();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const snap = (m: IndexManager) => (m as any).store.serialize() as Promise<{ docs: string; vectors: ArrayBuffer; meta: unknown }>;
    const sameStore = async (a: IndexManager | Awaited<ReturnType<typeof snap>>, b: IndexManager): Promise<boolean> => {
      const sa = a instanceof IndexManager ? await snap(a) : a;
      const sb = await snap(b);
      if (sa.docs !== sb.docs || sa.vectors.byteLength !== sb.vectors.byteLength) return false;
      const va = new Float32Array(sa.vectors);
      const vb = new Float32Array(sb.vectors);
      return va.every((x, i) => Math.abs(x - vb[i]) < 1e-5);
    };
    const fresh = () => new IndexManager(app as never, { folder: () => "References", getItem: () => undefined } as never, mset, "plugin");
    const restoredCount = async (m: IndexManager) => {
      await m.restore();
      return m.count;
    };

    // normal round trip: meta names one generation; no plain files, no tmp
    const files1 = indexFiles();
    const metaNow = JSON.parse(disk.get(`${dir}/meta.json`) as string) as { gen?: string };
    ok(
      !!metaNow.gen &&
        files1.length === 3 &&
        files1.includes(`docs-${metaNow.gen}.json`) &&
        files1.includes(`vectors-${metaNow.gen}.f32`) &&
        files1.includes("meta.json"),
      `persist leaves meta.json + one generation: ${files1.join(", ")}`
    );
    const mgrR = fresh();
    ok((await restoredCount(mgrR)) === mgr.count && (await sameStore(mgr, mgrR)), "round trip: a fresh manager restores identical docs and vectors");

    // a second persist replaces the first generation
    await priv.persist();
    const files2 = indexFiles();
    const gen2 = (JSON.parse(disk.get(`${dir}/meta.json`) as string) as { gen: string }).gen;
    ok(gen2 !== metaNow.gen && files2.length === 3 && files2.includes(`docs-${gen2}.json`), `old generation is deleted after the commit: ${files2.join(", ")}`);

    // crash after docs + vectors are written, before meta: the old index must come back intact
    disk.set(`${dir}/docs-orphan1.json`, "[");
    disk.set(`${dir}/vectors-orphan1.f32.tmp`, new ArrayBuffer(4));
    disk.set(`${dir}/meta.json.tmp`, "{ half");
    const snapBefore = await snap(mgr);
    notes.set("References/a.md", { fm: { citekey: "smith2024", title: "Alpha", abstract: "crash crash abstract" }, body: "crash body" });
    ok(await priv.reindexNow(tfile("References/a.md")), "setup: the edited note replaced its chunks in memory");
    crashOn = "meta.json.tmp";
    let crashed = false;
    try {
      await priv.persist();
    } catch {
      crashed = true;
    }
    crashOn = "";
    ok(crashed, "the simulated crash aborted the persist");
    const orphans = indexFiles().filter((f) => /^(docs|vectors)-/.test(f) && !f.includes(gen2) && !f.includes("orphan"));
    ok(orphans.length === 2, `the crash left the new generation's two data files orphaned (${orphans.length})`);
    const mgrC = fresh();
    ok((await restoredCount(mgrC)) > 0 && !mgrC.restoreError, "restore after the crash succeeds");
    const crashedHits = await mgrC.search("abstract", {}, 5, { translate: false });
    const crashedText = crashedHits.filter((h) => h.citekey === "smith2024").map((h) => h.text).join(" ");
    ok(/edited abstract/.test(crashedText) && !/crash/.test(crashedText), "...with the OLD content of smith2024, not the unpersisted edit");
    // the old docs/vectors pair stays consistent (what the pre-generation layout got wrong)
    ok(await sameStore(snapBefore, mgrC), "...and every restored vector still belongs to its restored text");
    // the next successful persist sweeps this process's own crashed generation and the stray meta tmp, but not a
    // generation it never wrote or loaded (another computer's live index, as far as it can tell)
    await priv.persist();
    const files3 = indexFiles();
    ok(files3.filter((f) => !f.includes("orphan")).length === 3 && !files3.includes("meta.json.tmp"), `next persist sweeps its own orphans and the tmp: ${files3.join(", ")}`);
    ok(files3.includes("docs-orphan1.json"), "...and leaves a generation it does not know");
    disk.delete(`${dir}/docs-orphan1.json`);
    disk.delete(`${dir}/vectors-orphan1.f32.tmp`);

    // a recovered meta.json.tmp becomes the real meta.json at once; a later torn tmp write can't lose it
    {
      const mp = `${dir}/meta.json`;
      disk.set(`${mp}.tmp`, disk.get(mp) as string);
      disk.delete(mp);
      const mgrP = fresh();
      ok((await restoredCount(mgrP)) > 0 && !mgrP.restoreError, "restore from a lone meta.json.tmp succeeds");
      ok(disk.has(mp) && !disk.has(`${mp}.tmp`), "...and promotes it to meta.json (tmp gone)");
      crashOn = "meta.json.tmp";
      try { await (mgrP as unknown as { persist(): Promise<void> }).persist(); } catch { /* simulated crash */ }
      crashOn = "";
      disk.set(`${mp}.tmp`, "{ half"); // the torn stage a real crash leaves
      const mgrQ = fresh();
      ok((await restoredCount(mgrQ)) > 0 && !mgrQ.restoreError, "...so an interrupted next write still leaves a restorable index");
    }

    // legacy layout (no gen): plain docs.json / vectors.f32 still restore, then migrate on persist
    const legacy = await priv.store.serialize();
    for (const f of indexFiles()) disk.delete(`${dir}/${f}`);
    const { gen: _g, ...legacyMeta } = legacy.meta;
    disk.set(`${dir}/docs.json`, legacy.docs);
    disk.set(`${dir}/vectors.f32`, legacy.vectors);
    disk.set(`${dir}/meta.json`, JSON.stringify(legacyMeta));
    const mgrL = fresh();
    ok((await restoredCount(mgrL)) === mgr.count && (await sameStore(mgrL, mgr)), "legacy layout (meta without gen) restores from docs.json / vectors.f32");
    await (mgrL as unknown as { persist(): Promise<void> }).persist();
    const files4 = indexFiles();
    ok(files4.length === 3 && !files4.includes("docs.json") && !files4.includes("vectors.f32"), `persisting a legacy index migrates it: ${files4.join(", ")}`);

    // several vector slices appended, and the no-appendBinary fallback
    priv.vectorSliceBytes = 16 * 4 * 2; // two 16-dim rows per slice
    appends = 0;
    await priv.persist();
    const mgrS = fresh();
    ok(
      appends === Math.ceil(mgr.count / 2) - 1 && (await restoredCount(mgrS)) === mgr.count && (await sameStore(mgrS, mgr)),
      `vectors written as ${appends + 1} slices (1 write + ${appends} appends) restore identically`
    );
    const savedAppend = adapter.appendBinary;
    (adapter as { appendBinary?: unknown }).appendBinary = undefined;
    await priv.persist();
    adapter.appendBinary = savedAppend;
    priv.vectorSliceBytes = 64 * 1024 * 1024;
    const mgrF = fresh();
    ok((await restoredCount(mgrF)) === mgr.count && (await sameStore(mgrF, mgr)), "without appendBinary the single-buffer fallback still writes a valid generation");

    // MCP's eligibility guard runs before the hosted reranker: a denied reference's text is never sent
    {
      const savedUrl = mset.openaiBaseUrl;
      const rerankBodies: string[] = [];
      const unredirect = redirectOpenRouter(`${savedUrl}/openrouter.ai`);
      const savedFetch = globalThis.fetch;
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        if (!String(url).endsWith("/rerank")) return savedFetch(url, init);
        const body = String(init?.body);
        rerankBodies.push(body);
        const docs = (JSON.parse(body) as { documents: string[] }).documents;
        return new Response(JSON.stringify({ results: docs.map((_, index) => ({ index, relevance_score: 1 - index / 10 })) }), { status: 200 });
      }) as typeof fetch;
      mset.openaiBaseUrl = OPENROUTER; // the rerank host check wants the real host; the fetch above redirects it
      // an index really built against OpenRouter records that endpoint (review #16 compares it)
      const savedEndpoint = priv.store.endpoint;
      priv.store.endpoint = endpointFingerprint(mset);
      try {
        const asked: string[] = [];
        const hits = await mgr.search("crash beta", {}, 5, {
          rerank: true,
          translate: false,
          eligible: async (k) => { asked.push(k); return k !== "smith2024"; },
        });
        ok(rerankBodies.length === 1 && /beta/.test(rerankBodies[0]), "eligible: the allowed reference is still reranked");
        ok(!/crash|alpha/i.test(JSON.stringify((JSON.parse(rerankBodies[0]) as { documents: string[] }).documents)), "eligible: the denied reference's text never appears in the rerank request");
        ok(hits.length > 0 && hits.every((h) => h.citekey !== "smith2024"), "eligible: the denied reference is not returned");
        ok(new Set(asked).size === asked.length, `eligible: asked once per citekey (${asked.join(",")})`);
        rerankBodies.length = 0;
        await mgr.search("crash beta", {}, 5, { rerank: true, translate: false });
        ok(rerankBodies.length === 1 && /crash/.test(JSON.stringify((JSON.parse(rerankBodies[0]) as { documents: string[] }).documents)), "no eligible callback: nothing is filtered (other callers unchanged)");
      } finally {
        unredirect();
        mset.openaiBaseUrl = savedUrl;
        priv.store.endpoint = savedEndpoint;
      }
    }

    // two rebuild requests while the queue is busy run one rebuild job
    {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const held = priv.serialized(() => gate);
      const realNow = priv.rebuildNow.bind(priv);
      let jobs = 0;
      priv.rebuildNow = (...a: unknown[]) => { jobs++; return realNow(...a); };
      const p1 = mgr.rebuild();
      const p2 = mgr.rebuild();
      ok(p1 === p2, "a second rebuild() while one is pending returns the same promise");
      ok(mgr.rebuildPending && !mgr.rebuilding, "rebuildPending is true while queued, before rebuilding starts");
      release();
      await held;
      await Promise.all([p1, p2]);
      ok(jobs === 1, `one rebuild job ran for two requests (${jobs})`);
      ok(!mgr.rebuildPending, "rebuildPending clears once it settles");
      await mgr.rebuild();
      ok(jobs === 2, "a later request starts a fresh rebuild");
      priv.rebuildNow = realNow;
    }

    // a burst of deletes persists once
    for (const k of ["c", "d", "e", "f"]) {
      notes.set(`References/${k}.md`, { fm: { citekey: `extra${k}`, title: k, abstract: `${k} ${k} paper` }, body: `${k} body` });
    }
    await mgr.rebuild();
    const before = mgr.count;
    writes.length = 0;
    await Promise.all(["c", "d", "e", "f", "a"].map((k) => mgr.removeFile(`References/${k}.md`)));
    for (const k of ["c", "d", "e", "f", "a"]) notes.delete(`References/${k}.md`);
    ok(mgr.count < before && writes.filter((w) => w.endsWith("meta.json.tmp")).length === 0, "removals hit the in-memory index at once, without writing");
    await new Promise((r) => setTimeout(r, 1800));
    await priv.chain;
    ok(writes.filter((w) => w.endsWith("meta.json.tmp")).length === 0, "...and the disk copy waits for the persist window, not the 1.5 s debounce");
    await mgr.flushPending(); // what plugin unload runs
    const metaWrites = writes.filter((w) => w.endsWith("meta.json.tmp")).length;
    ok(metaWrites === 1, `5 removals persisted once, not 5 times (${metaWrites})`);
    const mgrD = fresh();
    ok((await restoredCount(mgrD)) === mgr.count && (await sameStore(mgrD, mgr)), "...and the persisted index has the removals");

    // clearing removes every generation file
    disk.set(`${dir}/docs-stale.json`, "[");
    await priv.clearPersisted();
    ok(indexFiles().length === 0, `clearPersisted removes generation files and orphans: [${indexFiles().join(", ")}]`);

    // NodeFileIO (the local-cache location): appendBinary and list over a real folder
    {
      const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "refwright-io-"));
      const nio = new NodeFileIO();
      await nio.writeBinary(`${tmp}/v.f32`, new Uint8Array([1, 2]).buffer);
      await nio.appendBinary(`${tmp}/v.f32`, new Uint8Array([3]).buffer);
      await nio.write(`${tmp}/m.json`, "{}");
      const listed = (await nio.list(tmp)).files.map((f) => f.slice(tmp.length + 1)).sort();
      ok(
        [...fs.readFileSync(`${tmp}/v.f32`)].join() === "1,2,3" && listed.join() === "m.json,v.f32",
        `NodeFileIO.appendBinary appends and list names the files: ${listed}`
      );
      fs.rmSync(tmp, { recursive: true });
    }

    // ---- 26. rename keeps the note, restore is queued, embedding retry, hosted-rerank privacy ----
    log("\n[26] Rename / restore ordering / embed retry / rerank privacy");
    const settle = async (m: unknown) => {
      await new Promise((r) => setTimeout(r, 1800)); // the debounced flush
      await (m as { chain: Promise<unknown> }).chain;
    };
    notes.clear();
    notes.set("References/a.md", { fm: { citekey: "smith2024", title: "Alpha", abstract: "alpha alpha study" }, body: "alpha body" });
    notes.set("References/b.md", { fm: { citekey: "jones2023", title: "Beta", abstract: "beta beta study" }, body: "beta body" });
    mset.embeddingModel = "model-a";
    mset.openaiApiKey = "key-one";
    mset.openaiBaseUrl = `http://127.0.0.1:${embPort}`;
    await mgr.rebuild();
    const built26 = mgr.count;
    await settle(mgr);

    // rename: the provider is down, the note must stay searchable under its new path, with no embed call
    notes.set("References/a2.md", notes.get("References/a.md")!);
    notes.delete("References/a.md");
    embBroken = true;
    embedCalls.length = 0;
    await mgr.renamePath("References/a.md", "References/a2.md");
    priv.reindexQueue.add("References/a2.md"); // what main.ts's enqueue does
    await priv.flushReindex();
    embBroken = false;
    ok(
      mgr.count === built26 && embedCalls.length === 0 && priv.store.citekeyForPath("References/a2.md") === "smith2024" && !priv.store.citekeyForPath("References/a.md"),
      `rename moves the tracked path without re-embedding (${mgr.count}/${built26} chunks, ${embedCalls.length} embed calls)`
    );
    ok((await mgr.search("alpha", {}, 5, { translate: false })).some((h) => h.citekey === "smith2024"), "...and the renamed note is still found");
    await mgr.renamePath("References/a2.md", "Elsewhere/a2.md");
    ok(mgr.count < built26, "moving a note out of the library folder drops it, like a delete");
    await settle(mgr);

    // restore is queued: a rebuild requested during a slow restore is not clobbered by it
    notes.set("References/c.md", { fm: { citekey: "extrac", title: "C", abstract: "gamma gamma paper" }, body: "gamma body" });
    notes.set("References/a.md", { fm: { citekey: "smith2024", title: "Alpha", abstract: "alpha alpha study" }, body: "alpha body" });
    notes.delete("References/a2.md");
    await mgr.rebuild(); // disk now holds a, b, c
    const diskCount = mgr.count;
    await settle(mgr);
    notes.set("References/d.md", { fm: { citekey: "extrad", title: "D", abstract: "delta delta paper" }, body: "delta body" });
    const slow = fresh();
    let release: () => void = () => undefined;
    readGate = new Promise<void>((r) => (release = r));
    const restoring = slow.restore();
    const rebuilding = slow.rebuild(); // d is new: a finished rebuild has more chunks than the disk copy
    await new Promise((r) => setTimeout(r, 200));
    ok(!slow.ready && slow.count === 0, "nothing runs ahead of a slow restore");
    release();
    readGate = null;
    await Promise.all([restoring, rebuilding]);
    ok(slow.ready && slow.count > diskCount && slow.restoreError === null, `the rebuild queued behind the restore wins (${slow.count} chunks > ${diskCount} on disk)`);
    await settle(slow);
    notes.set("References/e.md", { fm: { citekey: "extrae", title: "E", abstract: "epsilon epsilon paper" }, body: "epsilon body" });
    const late = fresh(); // an index is on disk; a path enqueued while it loads must still be reindexed
    readGate = new Promise<void>((r) => (release = r));
    const lateRestore = late.restore();
    late.enqueue(new TFile("References/e.md"));
    await new Promise((r) => setTimeout(r, 1800)); // the debounced flush fires while the restore is stuck
    release();
    readGate = null;
    await lateRestore;
    await settle(late);
    ok((await late.search("epsilon", {}, 5, { translate: false })).some((h) => h.citekey === "extrae"), "a path enqueued during the restore is reindexed after it");
    // no index at all: queued paths are kept for the next restore/rebuild instead of dropped
    const none = fresh();
    for (const k of [...disk.keys()]) if (k.startsWith("plugin/index/")) disk.delete(k);
    none.enqueue(new TFile("References/e.md"));
    await (none as unknown as { flushReindex(): Promise<void> }).flushReindex();
    ok((none as unknown as { reindexQueue: Set<string> }).reindexQueue.has("References/e.md"), "with no index yet, queued paths are kept");

    // embedding requests retry transient failures
    {
      const hits: Record<string, number> = {};
      const flaky = http.createServer((req, res) => {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          const url = req.url ?? "";
          hits[url] = (hits[url] ?? 0) + 1;
          const b = JSON.parse(body || "{}") as { input: string[] };
          res.setHeader("content-type", "application/json");
          if (hits[url] <= 2) {
            res.statusCode = url === "/embeddings" ? 429 : 503;
            res.setHeader("retry-after", "0");
            res.end("{}");
            return;
          }
          res.end(
            JSON.stringify(
              url === "/embeddings"
                ? { data: b.input.map((t, index) => ({ index, embedding: hashEmbed(t, 8) })) }
                : { embeddings: b.input.map((t) => hashEmbed(t, 8)) }
            )
          );
        });
      });
      await new Promise<void>((r) => flaky.listen(0, "127.0.0.1", () => r()));
      const fport = (flaky.address() as { port: number }).port;
      const o = await new OpenAIProvider({ ...DEFAULT_SETTINGS, openaiApiKey: "k", openaiBaseUrl: `http://127.0.0.1:${fport}`, embeddingModel: "m" }).embed(["x", "y"]);
      ok(o.length === 2 && o[0].length === 8 && hits["/embeddings"] === 3, `OpenAI embeddings: two 429s then success (${hits["/embeddings"]} requests)`);
      const ol = await new OllamaProvider({ ...DEFAULT_SETTINGS, ollamaUrl: `http://127.0.0.1:${fport}`, embeddingModel: "m" }).embed(["x"]);
      ok(ol.length === 1 && hits["/api/embed"] === 3, `Ollama embeddings: two 503s then success (${hits["/api/embed"]} requests)`);
      flaky.close();
    }

    // ---- 26b. Update search index: only new/changed notes are embedded, failures are tolerated ----
    log("\n[26b] Index update (incremental rebuild, failure tolerance)");
    {
      const savedNotes = new Map(notes);
      notes.clear();
      const gnote = (k: string, extra = "") => ({ fm: { citekey: k, title: k, abstract: `abstract ${k} common study ${extra}` }, body: `body of ${k} ${extra}` });
      const gk = Array.from({ length: 16 }, (_, i) => `g${String(i + 1).padStart(2, "0")}`);
      for (const k of gk) notes.set(`References/${k}.md`, gnote(k));
      notes.set("References/victim.md", gnote("victim", "victimold"));
      notes.set("References/tail.md", gnote("tail", "sixteenthword"));
      const uset: ScholarRagSettings = { ...mset, embeddingModel: "model-a", openaiApiKey: "key-one", openaiBaseUrl: `http://127.0.0.1:${embPort}` };
      const um = new IndexManager(app as never, { folder: () => "References", getItem: () => undefined } as never, uset, "plugin3");
      const silent = async <T,>(fn: () => Promise<T>): Promise<T> => {
        const w = console.warn;
        console.warn = () => undefined;
        try { return await fn(); } finally { console.warn = w; }
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const priv2 = (m: IndexManager) => m as any;
      // does the search for `word` return a passage of `key` that contains it?
      const has = async (key: string, word: string) => (await um.search(word.toLowerCase(), {}, 60, { translate: false })).some((h) => h.citekey === key && h.text.toLowerCase().includes(word.toLowerCase())); // lower-cased: the query must not trip the mock's failure marker

      embReqs = 0; embTexts = 0;
      await um.rebuild();
      ok(um.lastRun?.mode === "fresh" && um.lastRun.embedded === 18 && um.count === 36, `[26b-1] no index yet: first rebuild is a fresh build of all 18 notes (${JSON.stringify(um.lastRun)}, ${um.count} chunks)`);

      embReqs = 0; embTexts = 0; writes.length = 0;
      const before = um.count;
      await um.rebuild();
      ok(embReqs === 0 && embTexts === 0, `[26b-2] update with no changes sends no embedding request (${embReqs})`);
      ok(um.lastRun?.mode === "update" && um.lastRun.unchanged === 18 && um.lastRun.embedded === 0 && um.lastRun.removed === 0 && um.lastRun.failed === 0, `[26b-2] ...and reports 18 unchanged (${JSON.stringify(um.lastRun)})`);
      ok(!writes.some((w) => w.startsWith("plugin3/")) && um.count === before, "[26b-2] ...and rewrites no index file");

      notes.set("References/g01.md", gnote("g01", "editedword"));
      notes.set("References/newnote.md", gnote("newnote", "zyxwv"));
      notes.delete("References/tail.md"); // the file is gone; the index still tracks it
      embReqs = 0; embTexts = 0;
      await um.rebuild();
      ok(um.lastRun?.embedded === 2 && um.lastRun.removed === 1 && um.lastRun.unchanged === 16 && um.lastRun.failed === 0, `[26b-3] edit + add + delete: 2 embedded, 1 removed, 16 unchanged (${JSON.stringify(um.lastRun)})`);
      ok(embTexts === 4, `[26b-3] only the two changed notes' chunks were embedded (${embTexts} texts)`);
      ok((await has("newnote", "zyxwv")) && (await has("g01", "editedword")), "[26b-3] the new and the edited note are searchable");
      ok(!(await has("tail", "sixteenthword")), "[26b-3] the deleted note's chunks are gone");

      // a batch of 32 chunks holds the 16 good notes; victim (edited) and newbad (new) fall in the next one and fail
      for (const k of gk) notes.set(`References/${k}.md`, gnote(k, "second"));
      notes.set("References/victim.md", gnote("victim", "BADMARK"));
      notes.set("References/newbad.md", gnote("newbad", "BADMARK"));
      embFailMarker = "BADMARK";
      const warnLog: string[] = [];
      const w0 = console.warn;
      console.warn = (...a: unknown[]) => void warnLog.push(a.map(String).join(" "));
      try { await um.rebuild(); } finally { console.warn = w0; }
      ok(um.lastRun?.embedded === 16 && um.lastRun.failed === 2 && um.lastRun.unchanged === 1, `[26b-4] failing notes do not stop the run: 16 embedded, 2 failed, 1 unchanged (${JSON.stringify(um.lastRun)})`);
      ok(warnLog.some((m) => /embedding batch failed/.test(m)), "[26b-4] the failed batch is logged");
      ok((await has("victim", "victimold")) && priv2(um).store.hashForPath("References/victim.md") !== undefined, "[26b-4] the failing note's old chunks are still in the index");
      ok(!(await has("newbad", "BADMARK")) && !priv2(um).store.citekeyForPath("References/newbad.md"), "[26b-4] the failing new note is simply absent");
      embFailMarker = "";
      embTexts = 0;
      await um.rebuild();
      ok(um.lastRun?.embedded === 2 && um.lastRun.failed === 0 && embTexts === 4, `[26b-5] the next update retries exactly the failed notes (${JSON.stringify(um.lastRun)}, ${embTexts} texts)`);
      ok((await has("newbad", "BADMARK")) && (await has("victim", "BADMARK")) && !(await has("victim", "victimold")), "[26b-5] ...and they are now indexed with their new text");

      // a 200 with a short payload is asked again
      notes.set("References/g01.md", gnote("g01", "third"));
      embReqs = 0; embShortNext = 1;
      await um.rebuild();
      ok(embShortNext === 0 && embReqs === 2 && um.lastRun?.embedded === 1 && um.lastRun.failed === 0, `[26b-6] one malformed 200 is retried (${embReqs} requests, ${JSON.stringify(um.lastRun)})`);

      // five failed batches in a row: stop early, keep and persist what was done
      for (let i = 1; i <= 300; i++) notes.set(`References/m${i}.md`, gnote(`m${i}`, "bulk"));
      embReqs = 0; embFailAfter = 2;
      let upErr = "";
      await silent(async () => { try { await um.rebuild(); } catch (e) { upErr = e instanceof Error ? e.message : String(e); } });
      embFailAfter = Infinity;
      const kept = um.count;
      ok(/saved/.test(upErr) && /400/.test(upErr), `[26b-7] 5 failed batches in a row: update throws, naming the cause and that progress was saved: ${upErr}`);
      ok(embReqs < 19, `[26b-7] ...and stops starting requests early (${embReqs} of 19)`);
      ok((um.lastRun?.embedded ?? 0) > 0 && (um.lastRun?.failed ?? 0) > 0 && um.ready, `[26b-7] ...the index stays searchable with the finished notes (${JSON.stringify(um.lastRun)})`);
      const reread = new IndexManager(app as never, { folder: () => "References", getItem: () => undefined } as never, uset, "plugin3");
      await reread.restore();
      ok(reread.count === kept && kept > before, `[26b-7] ...and they were written to disk (${reread.count}/${kept} chunks restored)`);

      // fresh mode with the same breakage restores the previous index
      embReqs = 0; embFailAfter = 0;
      let freshErr = "";
      await silent(async () => { try { await um.rebuild(undefined, { fresh: true }); } catch (e) { freshErr = e instanceof Error ? e.message : String(e); } });
      embFailAfter = Infinity;
      ok(freshErr !== "" && !/saved/.test(freshErr) && um.ready && !um.rebuilding && um.count === kept, `[26b-8] a broken fresh rebuild restores the previous index (${um.count}/${kept} chunks): ${freshErr}`);

      // fresh re-embeds everything
      embTexts = 0;
      await um.rebuild(undefined, { fresh: true });
      ok(um.lastRun?.mode === "fresh" && um.lastRun.unchanged === 0 && embTexts === um.count && um.count > kept, `[26b-9] rebuild({fresh: true}) re-embeds every note (${embTexts} texts, ${um.count} chunks, ${JSON.stringify(um.lastRun)})`);

      notes.clear();
      for (const [k, v] of savedNotes) notes.set(k, v);
    }

    // hosted rerank only when embeddings or chat use a hosted endpoint
    {
      const lset: ScholarRagSettings = {
        ...DEFAULT_SETTINGS,
        embeddingProvider: "ollama",
        llmProvider: "ollama",
        ollamaUrl: `http://127.0.0.1:${embPort}`,
        embeddingModel: "nomic-embed-text",
        openaiBaseUrl: OPENROUTER,
        openaiApiKey: "k",
        queryExpansion: false,
        indexLocal: false,
      };
      const unredirectLocal = redirectOpenRouter(`http://127.0.0.1:${embPort}/openrouter.ai`);
      const local = new IndexManager(app as never, { folder: () => "References", getItem: () => undefined } as never, lset, "plugin2");
      await local.rebuild();
      embUrls.length = 0;
      const outcome = { asked: false, ok: false };
      await local.search("alpha", {}, 5, { translate: false, rerank: true, outcome });
      ok(!outcome.asked && !embUrls.some((u) => u.includes("rerank")), `both providers on Ollama: no rerank request (${embUrls.join(",")})`);
      lset.llmProvider = "openai";
      embUrls.length = 0;
      await local.search("alpha", {}, 5, { translate: false, rerank: true, outcome });
      ok(outcome.asked && embUrls.some((u) => u.includes("rerank")), "chat on a hosted endpoint: rerank is allowed");
      await settle(local);
      unredirectLocal();
      let askedRerank: boolean | undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ridx: any = { ready: true, search: async (_q: string, _f: unknown, _k: number, o: { rerank?: boolean }) => ((askedRerank = o.rerank), []) };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rlib: any = { getItem: () => null };
      const chatSettings = { ...DEFAULT_SETTINGS, hostedRerank: true, openaiApiKey: "k", openaiBaseUrl: "https://openrouter.ai/api/v1" };
      await new RagChat(ridx, rlib, { ...chatSettings, embeddingProvider: "ollama", llmProvider: "ollama" }).answer("q");
      const offLocal = askedRerank;
      await new RagChat(ridx, rlib, { ...chatSettings, embeddingProvider: "ollama", llmProvider: "openai" }).answer("q");
      ok(offLocal === false && askedRerank === true, `RagChat: hosted rerank off on Ollama-only (${offLocal}), on with a hosted chat model (${askedRerank})`);
    }

    // ---- 27. review fixes: persist window, restore reconcile, relocate, bad vectors, endpoint, tags ----
    log("\n[27] Index review fixes (#9 #10 #11 #14 #15 #16 #36)");
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const metaWritesNow = () => writes.filter((w) => w.endsWith("meta.json.tmp")).length;
    mset.embeddingModel = "model-a";
    mset.openaiApiKey = "key-one";
    mset.openaiBaseUrl = `http://127.0.0.1:${embPort}`;
    notes.clear();
    for (const k of ["a", "b", "c", "d", "e"]) {
      notes.set(`References/${k}.md`, {
        fm: { citekey: `key${k}`, title: k, abstract: `${k}${k} abstract text`, ...(k === "c" ? { tags: "diskectomy" } : { tags: ["#plain"] }) },
        body: `${k} body words`,
      });
    }
    await mgr.rebuild();

    // #36 a scalar `tags: diskectomy` is a tag in the index too
    const tagHits = await mgr.search("abstract", { tags: ["diskectomy"] }, 5, { translate: false });
    ok(tagHits.length > 0 && tagHits.every((h) => h.citekey === "keyc"), `#36 tags: diskectomy (scalar) is filterable in the index (${tagHits.length} hits)`);
    const hashHits = await mgr.search("abstract", { tags: ["plain"] }, 5, { translate: false });
    ok(hashHits.some((h) => h.citekey === "keya"), "#36 a #-prefixed tag is stored without the #");

    // #10 the restored bank is exactly sized (a second copy would double the peak)
    {
      const m = fresh();
      await m.restore();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const st = (m as any).store as { bankCapacity: number; dim: number };
      ok(st.bankCapacity === m.count * st.dim, `#10 a restored bank is the read buffer, not a grown copy (${st.bankCapacity} floats for ${m.count * st.dim} used)`);
    }

    // #9 incremental changes persist on a window, not per burst; unload persists at once
    priv.persistEveryMs = 400;
    writes.length = 0;
    await mgr.removeFile("References/c.md");
    notes.delete("References/c.md");
    await sleep(100);
    await mgr.removeFile("References/b.md");
    notes.delete("References/b.md");
    ok(metaWritesNow() === 0, "#9 removals write nothing inside the window");
    await sleep(800);
    await priv.chain;
    ok(metaWritesNow() === 1, `#9 two removals in one window → one persist (${metaWritesNow()})`);
    priv.persistEveryMs = 60_000;
    writes.length = 0;
    notes.set("References/a.md", { fm: { citekey: "keya", title: "a", abstract: "edited aa abstract" }, body: "a body edited" });
    priv.reindexQueue.add("References/a.md");
    await priv.flushReindex();
    ok(metaWritesNow() === 0 && priv.dirty === true && priv.persistTimer !== null, "#9 an incremental reindex only marks the index dirty and arms the timer");
    await mgr.flushPending();
    ok(metaWritesNow() === 1 && priv.dirty === false && priv.persistTimer === null, "#9 flushPending (plugin unload) persists a dirty index at once and disarms the timer");
    await mgr.flushPending();
    ok(metaWritesNow() === 1, "#9 ...and does nothing when nothing changed");

    // #11 restore drops notes that vanished while Obsidian was closed and queues new ones
    notes.delete("References/e.md");
    notes.set("References/f.md", { fm: { citekey: "keyf", title: "f", abstract: "ff abstract text" }, body: "f body words" });
    {
      const m = fresh();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pm = m as any;
      pm.persistEveryMs = 60_000;
      await m.restore();
      ok(!pm.store.chunkIds["keye"] && !!pm.store.chunkIds["keya"], "#11 restore drops the tracked note whose file is gone");
      ok(pm.reindexQueue.has("References/f.md") || !!pm.store.chunkIds["keyf"], "#11 ...and queues the live note the index never saw");
      ok(pm.dirty === true, "#11 ...and marks the index for a (windowed) persist");
      await m.flushPending();
      ok(!!pm.store.chunkIds["keyf"], "#11 the queued note is embedded");
      ok((await m.search("ff", {}, 5, { translate: false })).some((h) => h.citekey === "keyf") && !(await m.search("ee", {}, 5, { translate: false })).some((h) => h.citekey === "keye"), "#11 search no longer returns the ghost and finds the new note");

      // a changed references folder reconciles the same way (debounced; the work itself is reconcileNow)
      let folder = "References";
      const m2 = new IndexManager(app as never, { folder: () => folder, getItem: () => undefined } as never, mset, "plugin");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const p2 = m2 as any;
      p2.persistEveryMs = 60_000;
      await m2.restore();
      const had = m2.count;
      folder = "Elsewhere";
      await p2.serialized(() => p2.reconcileNow());
      ok(had > 0 && m2.count === 0 && p2.dirty === true, `#11 after the folder changes, the old folder's notes leave the index (${had} → ${m2.count} chunks)`);
      let soon = 0;
      p2.reconcileSoon = () => soon++;
      m2.folderChanged();
      ok(soon === 1, "#11 folderChanged() schedules the reconcile");
      await m2.flushPending();
    }

    // #15 a response that does not fit the index leaves the note's chunks alone and re-queues it
    {
      await mgr.rebuild();
      const m = fresh();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pm = m as any;
      pm.persistEveryMs = 60_000;
      await m.restore();
      const prov = pm.getProvider();
      const realEmbed = prov.embed.bind(prov);
      const base = m.count;
      const nChunks = (pm.store.chunkIds["keya"] ?? []).length;
      notes.set("References/a.md", { fm: { citekey: "keya", title: "a", abstract: "changed abstract once more" }, body: "changed body once more" });
      const warnsOff = console.warn;
      console.warn = () => undefined;
      try {
        prov.embed = async (t: string[]) => { const v = await realEmbed(t); v[v.length - 1] = v[v.length - 1].slice(0, 3); return v; };
        const r1 = await pm.reindexNow(tfile("References/a.md"));
        ok(nChunks >= 2 && r1 === false && m.count === base && pm.store.chunkIds["keya"].length === nChunks, `#15 one short vector: nothing removed (${m.count}/${base} chunks)`);
        ok(pm.reindexQueue.has("References/a.md"), "#15 ...and the path is queued again");
        pm.reindexQueue.clear();
        prov.embed = async (t: string[]) => { const v = await realEmbed(t); v.pop(); return v; };
        const r2 = await pm.reindexNow(tfile("References/a.md"));
        ok(r2 === false && m.count === base && pm.reindexQueue.has("References/a.md"), "#15 too few vectors: nothing removed, queued again");
      } finally {
        console.warn = warnsOff;
      }
      prov.embed = realEmbed;
      pm.reindexQueue.clear();
      ok((await pm.reindexNow(tfile("References/a.md"))) === true, "#15 a valid response still replaces the note");
      await m.flushPending();
    }

    // #16 the index remembers the endpoint (never the key); another endpoint is a model change
    {
      const fp = endpointFingerprint;
      ok(fp({ ...mset, openaiBaseUrl: "http://localhost:1234/v1" }) === fp({ ...mset, openaiBaseUrl: "http://127.0.0.1:1234/v1/" }), "#16 localhost and 127.0.0.1 (and a trailing slash) are one endpoint");
      ok(fp({ ...mset, openaiBaseUrl: "https://gw.example/route-a/v1" }) !== fp({ ...mset, openaiBaseUrl: "https://gw.example/route-b/v1" }), "review2 #7 two routes of one gateway are different endpoints");
      ok(fp({ ...mset, openaiBaseUrl: "https://openrouter.ai/api/v1" }) !== fp({ ...mset, openaiBaseUrl: "https://api.openai.com/v1" }), "#16 different hosts differ");
      ok(!fp({ ...mset, openaiApiKey: "sekrit" }).includes("sekrit") && fp({ ...mset, openaiApiKey: "a" }) === fp({ ...mset, openaiApiKey: "b" }), "#16 the key is not part of it");
      const meta = JSON.parse(disk.get(`${dir}/meta.json`) as string) as { endpoint?: string };
      ok(meta.endpoint === fp(mset), `#16 meta records the endpoint (${meta.endpoint})`);
      const goodUrl = mset.openaiBaseUrl;
      const m = fresh();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pm = m as any;
      await m.restore();
      mset.openaiBaseUrl = `http://127.0.0.1:${embPort + 1}`;
      let msg2 = "";
      try { await m.search("alpha", {}, 5, { translate: false }); } catch (e) { msg2 = e instanceof Error ? e.message : String(e); }
      ok(/embedding model changed/.test(msg2), `#16 search after an endpoint change asks for a rebuild: ${msg2}`);
      const warnsOff = console.warn;
      console.warn = () => undefined;
      notes.set("References/a.md", { fm: { citekey: "keya", title: "a", abstract: "endpoint edit abstract" }, body: "endpoint body" });
      embedCalls.length = 0;
      const wrote = await pm.reindexNow(tfile("References/a.md"));
      console.warn = warnsOff;
      ok(wrote === false && embedCalls.length === 0, "#16 incremental reindex against another endpoint writes nothing and sends nothing");
      const other = fresh();
      await other.restore();
      ok(other.count === 0 && !other.restoreError, "#16 restore refuses an index built at another endpoint");
      // an index written before endpoints were recorded is accepted
      const raw = JSON.parse(disk.get(`${dir}/meta.json`) as string) as Record<string, unknown>;
      delete raw.endpoint;
      disk.set(`${dir}/meta.json`, JSON.stringify(raw));
      const old = fresh();
      await old.restore();
      ok(old.count > 0, "#16 an older meta without endpoint still restores");
      mset.openaiBaseUrl = goodUrl;

      // an embedQuery that was in flight when the endpoint changed does not poison the new cache
      const q = fresh();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pq = q as any;
      const prov = pq.getProvider();
      const realEmbed = prov.embed.bind(prov);
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      prov.embed = async (t: string[]) => { await gate; return realEmbed(t); };
      const pending = pq.embedQuery("zeta race");
      mset.openaiApiKey = "key-race";
      pq.getProvider(); // what the next call after a settings change does: new provider, cache cleared
      release();
      await pending;
      ok(pq.queryVecs.size === 0, `#16 a query vector from the previous endpoint is not cached (${pq.queryVecs.size})`);
      mset.openaiApiKey = "key-one";
    }

    // #14 a failed move keeps the old location; a good one clears it
    {
      await mgr.rebuild();
      await mgr.flushPending();
      const m = fresh();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pm = m as any;
      await m.restore();
      const before = indexFiles();
      pm.resolveLocation = async () => ({ io: { ...adapter, write: async () => { throw new Error("disk full"); } }, dir: "elsewhere/index" });
      let err = "";
      try { await m.relocate(); } catch (e) { err = e instanceof Error ? e.message : String(e); }
      ok(/disk full/.test(err) && pm.io === adapter && pm.dir === `${dir}` && pm.metaPath === `${dir}/meta.json`, `#14 a failed write rejects and keeps the old location (${err})`);
      ok(indexFiles().join() === before.join() && disk.has(`${dir}/meta.json`), "#14 ...the old copy is untouched");
      ok((await restoredCount(fresh())) > 0, "#14 ...and a restart still restores it");
      pm.resolveLocation = async () => ({ io: adapter, dir: "plugin/index-moved" });
      await m.relocate();
      ok(disk.has("plugin/index-moved/meta.json") && !disk.has(`${dir}/meta.json`) && pm.dir === "plugin/index-moved", "#14 a good move writes the new location and clears the old one");
    }


    // ---- 28. review 2: update safety (#2 #5 #6 #7 #9 #10 #12 #13) ----
    log("\n[28] Index update safety (review 2)");
    {
      const savedNotes28 = new Map(notes);
      const savedSet = { m: mset.embeddingModel, k: mset.openaiApiKey, u: mset.openaiBaseUrl };
      mset.embeddingModel = "model-a";
      mset.openaiApiKey = "key-one";
      mset.openaiBaseUrl = `http://127.0.0.1:${embPort}`;
      let folder28 = "References";
      const mk = (plugin: string) => new IndexManager(app as never, { folder: () => folder28, getItem: () => undefined } as never, mset, plugin);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pv = (m: IndexManager) => m as any;
      const rn = (k: string, extra = "") => ({ fm: { citekey: k, title: k, abstract: `abstract ${k} ${extra}` }, body: `body ${k} ${extra}` });
      const quiet = async <T,>(fn: () => Promise<T>): Promise<T> => {
        const w = console.warn;
        const e = console.error;
        console.warn = () => undefined;
        console.error = () => undefined;
        try { return await fn(); } finally { console.warn = w; console.error = e; }
      };
      const found = async (m: IndexManager, word: string, key: string) => (await m.search(word, {}, 40, { translate: false })).some((h) => h.citekey === key && h.text.toLowerCase().includes(word));

      // #5 a failed save is retried by the next update even though nothing needs re-embedding
      {
        notes.clear();
        for (const k of ["a", "b"]) notes.set(`References/${k}.md`, rn(k, `old5${k}`));
        const m = mk("plugin28a");
        await m.rebuild();
        notes.set("References/a.md", rn("a", "edited5"));
        const good = pv(m).io;
        pv(m).io = { ...good, write: async (p: string, d: string) => { if (p.includes("/docs-")) throw new Error("disk full"); return good.write(p, d); } };
        let err = "";
        await quiet(async () => { try { await m.rebuild(); } catch (e) { err = e instanceof Error ? e.message : String(e); } });
        ok(/disk full/.test(err) && m.lastRun?.embedded === 1 && /disk full/.test(m.lastRun?.error ?? ""), `#5 a failed save throws and the run reports it (${err})`);
        pv(m).io = good;
        embTexts = 0;
        await m.rebuild();
        ok(embTexts === 0 && m.lastRun?.embedded === 0, `#5 the retry embeds nothing again (${embTexts} texts)`);
        const again = mk("plugin28a");
        await again.restore();
        ok(await found(again, "edited5", "a"), "#5 ...yet it wrote the edit to disk");
      }

      // #6 one bad vector fails its batch; no note is dropped or half-replaced
      {
        notes.clear();
        for (const k of ["n1", "n2", "n3"]) notes.set(`References/${k}.md`, rn(k, `old6${k}`));
        const m = mk("plugin28b");
        await m.rebuild();
        const c0 = m.count;
        for (const k of ["n1", "n2"]) notes.set(`References/${k}.md`, rn(k, `new6${k}`));
        notes.set("References/n3.md", rn("n3", "new6n3 ODDDIM"));
        embOddDim = "ODDDIM";
        await quiet(() => m.rebuild());
        embOddDim = "";
        ok(m.lastRun?.embedded === 0 && m.lastRun.failed === 3 && m.count === c0, `#6 the batch with an odd-sized vector fails whole (${JSON.stringify(m.lastRun)}, ${m.count}/${c0} chunks)`);
        ok((await found(m, "old6n1", "n1")) && (await found(m, "old6n2", "n2")) && (await found(m, "old6n3", "n3")), "#6 every note keeps its old entry");
        await m.rebuild();
        ok(m.lastRun?.embedded === 3 && (await found(m, "new6n3", "n3")), `#6 the next update replaces them (${JSON.stringify(m.lastRun)})`);
      }

      // #7 a fresh build is labelled with the endpoint it started on, not the one the settings hold when the first reply lands
      {
        notes.clear();
        notes.set("References/e1.md", rn("e1"));
        const fp0 = endpointFingerprint(mset);
        const m = mk("plugin28c");
        let release!: () => void;
        embHold = new Promise<void>((r) => { release = r; });
        const run = m.rebuild();
        await sleep(300);
        mset.openaiBaseUrl = `http://127.0.0.1:${embPort}/other-route`;
        release();
        embHold = null;
        await run;
        ok(pv(m).store.endpoint === fp0 && fp0 !== endpointFingerprint(mset), `#7 the new index carries the starting endpoint (${pv(m).store.endpoint})`);
        mset.openaiBaseUrl = `http://127.0.0.1:${embPort}`;
      }

      // #9 a fresh build that dies halfway keeps its work unless a usable index is on disk
      {
        notes.clear();
        for (let i = 1; i <= 300; i++) notes.set(`References/p${i}.md`, rn(`p${i}`, "bulk9"));
        const m = mk("plugin28d");
        embFailAfter = embReqs + 2;
        let err = "";
        await quiet(async () => { try { await m.rebuild(); } catch (e) { err = e instanceof Error ? e.message : String(e); } });
        embFailAfter = Infinity;
        const partial = m.count;
        ok(/saved/.test(err) && partial > 0 && m.ready, `#9 no previous index: the partial build is kept and saved (${partial} chunks; ${err})`);
        const reread = mk("plugin28d");
        await reread.restore();
        ok(reread.count === partial, `#9 ...and restores after a restart (${reread.count})`);
        embTexts = 0;
        await m.rebuild();
        ok(m.lastRun?.mode === "update" && m.count === 600 && embTexts < 600, `#9 the next update resumes: only the missing notes are embedded (${embTexts} of 600 texts, ${m.count} chunks)`);
        // now a complete index is on disk: a failing from-scratch build goes back to it
        embFailAfter = embReqs + 2;
        err = "";
        await quiet(async () => { try { await m.rebuild(undefined, { fresh: true }); } catch (e) { err = e instanceof Error ? e.message : String(e); } });
        embFailAfter = Infinity;
        ok(err !== "" && !/saved/.test(err) && m.ready && m.count === 600, `#9 a compatible index on disk is restored after a failed fresh build (${m.count} chunks)`);
      }

      // #10 the final flush waits for a reindex in flight; unload stops the timers
      {
        notes.clear();
        for (const k of ["f1", "f2"]) notes.set(`References/${k}.md`, rn(k, `old10${k}`));
        const m = mk("plugin28e");
        await m.rebuild();
        notes.set("References/f1.md", rn("f1", "edited10"));
        pv(m).reindexQueue.add("References/f1.md");
        let release!: () => void;
        embHold = new Promise<void>((r) => { release = r; });
        const inflight = pv(m).flushReindex();
        await sleep(200);
        const last = m.dispose(); // unload while the embedding is still in flight
        release();
        embHold = null;
        await inflight;
        await last;
        const again = mk("plugin28e");
        await again.restore();
        ok(await found(again, "edited10", "f1"), "#10 the edit made just before unload is on disk");
        ok(pv(m).persistTimer === null, "#10 no persist timer is left running");
        pv(m).schedulePersist();
        pv(m).enqueue({ path: "References/f2.md" });
        ok(pv(m).persistTimer === null && pv(m).reindexQueue.size === 0, "#10 an unloaded manager schedules nothing more");
      }

      // #12 once the new location holds the index, the move is done even if the old files cannot be deleted
      {
        notes.clear();
        notes.set("References/r1.md", rn("r1"));
        const m = mk("plugin28f");
        await m.rebuild();
        const old = pv(m).io;
        pv(m).io = { ...old, remove: async () => { throw new Error("locked by sync"); } };
        pv(m).resolveLocation = async () => ({ io: adapter, dir: "plugin28f/index-moved" });
        let err = "";
        await quiet(async () => { try { await m.relocate(); } catch (e) { err = e instanceof Error ? e.message : String(e); } });
        ok(err === "" && disk.has("plugin28f/index-moved/meta.json") && pv(m).dir === "plugin28f/index-moved", `#12 a stuck old file does not undo the move (${err})`);
      }

      // #13 a path queued before a folder change is not re-added afterwards
      {
        notes.clear();
        notes.set("References/q1.md", rn("q1"));
        const m = mk("plugin28g");
        await m.rebuild();
        notes.set("References/q2.md", rn("q2", "late13"));
        pv(m).reindexQueue.add("References/q2.md");
        folder28 = "Elsewhere";
        await pv(m).flushReindex();
        folder28 = "References";
        ok(!pv(m).store.citekeyForPath("References/q2.md"), "#13 a queued note outside the references folder is dropped, not indexed");
        ok(pv(m).reindexQueue.size === 0, "#13 ...and the queue is empty");
      }

      // #2 the host is checked where the request is sent: a base URL switched during the search gets nothing
      {
        notes.clear();
        notes.set("References/s1.md", rn("s1", "rerank2 text"));
        notes.set("References/s2.md", rn("s2", "rerank2 text"));
        const lset: ScholarRagSettings = { ...DEFAULT_SETTINGS, embeddingProvider: "openai", llmProvider: "openai", openaiBaseUrl: OPENROUTER, openaiApiKey: "k", embeddingModel: "model-a", queryExpansion: false, indexLocal: false, hostedRerank: true };
        const un = redirectOpenRouter(`http://127.0.0.1:${embPort}/openrouter.ai`);
        const m = new IndexManager(app as never, { folder: () => "References", getItem: () => undefined } as never, lset, "plugin28h");
        await m.rebuild();
        embUrls.length = 0;
        const outcome = { asked: false, ok: false, reason: undefined as string | undefined };
        const hits = await m.search("rerank2", {}, 5, { translate: false, rerank: true, outcome, eligible: async () => { lset.openaiBaseUrl = "https://evil.example/v1"; return true; } });
        un();
        ok(hits.length > 0 && !embUrls.some((u) => u.includes("rerank")) && /not OpenRouter/.test(outcome.reason ?? ""), `#2 a host switched mid-search receives no rerank request (${embUrls.filter((u) => u.includes("rerank")).length}; ${outcome.reason})`);
      }

      notes.clear();
      for (const [k, v] of savedNotes28) notes.set(k, v);
      mset.embeddingModel = savedSet.m;
      mset.openaiApiKey = savedSet.k;
      mset.openaiBaseUrl = savedSet.u;
    }

    embSrv.close();
  }

    // ---- 27. backfill: one failed note write does not drop the rest; a failed body write takes provenance back ----
    {
      const { server: bfSrv, port: bfPort } = await startMockLLM(
        "===BACKGROUND===\nB\n===METHODS===\nM\n===RESULTS===\nR\n===CONCLUSIONS===\nC\n===MESH===\nX, Y"
      );
      try {
        const run = async (failFm: string | null, failBody: string | null) => {
          const tags = Array.from({ length: MIN_TAGS }, (_, i) => `t${i}`);
          const files = new Map<string, { f: TFile; fm: Record<string, unknown>; body: string }>();
          const entries = ["a2020", "b2020", "c2020"].map((citekey) => {
            const f = new TFile(`References/${citekey}.md`);
            files.set(f.path, { f, fm: {}, body: `---\ncitekey: ${citekey}\n---\n# T\n` });
            return { citekey, file: f, item: { title: citekey, abstract: "abs", tags } };
          });
          const span = () => ({ setAttr: () => undefined, setText: () => undefined, remove: () => undefined, onclick: null as unknown });
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const plugin: any = {
            settings: { ...settings, llmProvider: "openai", llmModel: "mock", openaiApiKey: "x", openaiBaseUrl: `http://127.0.0.1:${bfPort}`, summaryLanguage: "en" },
            library: { entries: () => entries },
            addStatusBarItem: () => ({ createSpan: span, remove: () => undefined }),
            app: {
              fileManager: {
                processFrontMatter: async (f: TFile, fn: (fm: Record<string, unknown>) => void) => {
                  if (f.path.includes(failFm ?? "\0")) throw new Error("fm boom");
                  fn(files.get(f.path)!.fm);
                },
              },
              vault: {
                cachedRead: async (f: TFile) => files.get(f.path)!.body,
                process: async (f: TFile, fn: (c: string) => string) => {
                  if (f.path.includes(failBody ?? "\0")) throw new Error("body boom");
                  const e = files.get(f.path)!;
                  e.body = fn(e.body);
                },
              },
            },
          };
          await backfillSummaries(plugin);
          return files;
        };
        // 0.11.8: summary, provenance and tags are written in one vault.process (frontmatter lives in
        // the content), so a failed write leaves that note untouched and never half-labelled.
        const f1 = await run(null, "b2020");
        const body = (k: string) => f1.get(`References/${k}.md`)!.body;
        ok(
          body("a2020").includes("## Summary") && body("c2020").includes("## Summary") && !body("b2020").includes("## Summary"),
          "backfill: a note whose write fails does not stop the notes after it"
        );
        ok(
          /summary_source: stored-abstract/.test(body("a2020")) && !/summary_source/.test(body("b2020")),
          `backfill: provenance lands with the summary in the one write, and not at all when it fails (${JSON.stringify(body("b2020"))})`
        );
      } finally {
        bfSrv.close();
      }
    }
  // ---- 25. Export to Word: the pandoc setting is checked like the CLI path (review #1) ----
  if (process.platform !== "win32") {
    const root = fs.mkdtempSync(path.join(require("os").tmpdir(), "refwright-docx-"));
    const vaultDir = path.join(root, "vault");
    const binDir = path.join(root, "bin");
    fs.mkdirSync(vaultDir);
    fs.mkdirSync(binDir);
    // A stand-in pandoc that writes its own environment to the -o file.
    const script = '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; fi; shift; done\nenv > "$out"\n';
    for (const dir of [vaultDir, binDir]) {
      fs.writeFileSync(path.join(dir, "pandoc"), script, { mode: 0o755 });
    }
    const rejects = async (bin: string): Promise<string> => {
      try {
        await exportDocx("# t", path.join(root, "never.docx"), bin);
        return "";
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };
    setCliVaultRoot(vaultDir);
    ok(/must point to a file named pandoc/.test(await rejects("/bin/sh")), "exportDocx: a pandoc setting naming another program is refused");
    ok(/inside this vault/.test(await rejects(path.join(vaultDir, "pandoc"))), "exportDocx: a pandoc inside the vault is refused");
    ok(!fs.existsSync(path.join(root, "never.docx")), "exportDocx: nothing ran for a refused binary");
    const rel = path.relative(process.cwd(), path.join(binDir, "pandoc")); // a working executable, named relatively
    ok(/absolute path/.test(await rejects(rel)) && /absolute path/.test(await rejects("./pandoc")), "exportDocx: a relative pandoc path is refused, never resolved against a working directory (review 2 #1)");
    ok(!fs.existsSync(path.join(root, "never.docx")), "exportDocx: nothing ran for a relative path");
    process.env.REFWRIGHT_TEST_SECRET = "leak-me";
    const out = path.join(root, "env.txt");
    await exportDocx("# t", out, path.join(binDir, "pandoc"));
    const seen = fs.readFileSync(out, "utf8");
    ok(!seen.includes("REFWRIGHT_TEST_SECRET") && /^PATH=/m.test(seen), "exportDocx: pandoc runs with a scrubbed environment (no secrets from the host process)");
    delete process.env.REFWRIGHT_TEST_SECRET;
    setCliVaultRoot("");
    fs.rmSync(root, { recursive: true, force: true });
  }

}

main().then(() => process.exit(), (e) => {
  console.error("\nTEST ERROR:", e);
  process.exit(1);
});
