import { Editor, FileSystemAdapter, Notice, normalizePath, Platform } from "obsidian";
import type ScholarRagPlugin from "../../main";
import { CiteSuggestModal, UnsupportedClaimsModal } from "../ui/CiteSuggestModal";
import { Paragraph, paragraphsOf, rankHits, unsupportedClaims, citationEdit } from "../write/evidence";
import {
  extractCitekeys,
  buildBibliography,
  splitAtReferences,
} from "../cite/bibliography";
import { formatCitation } from "../cite/format";
import { renderCompiledManuscript } from "../write/manuscript";
import { exportDocx, findPandoc } from "../write/docx";
import { stripFrontmatter } from "../index/chunker";
import { StyleSuggestModal } from "../ui/StyleSuggestModal";
import { referenceProblems, refcheckReport, PROBLEM_RETRACTED, PROBLEM_UNCHECKED } from "../write/refcheck";
import { checkRetraction } from "../ingest/retraction";
import { mapPool } from "../util/pool";
import { RETRACTION_POOL_WIDTH } from "./openaccess";
import { rec } from "../util/json";

/** Scan the active note for [@citekey] and insert/refresh a "## References" section. */
export async function updateBibliography(plugin: ScholarRagPlugin): Promise<void> {
  const file = plugin.app.workspace.getActiveFile();
  if (!file) {
    new Notice("No active note");
    return;
  }
  const content = await plugin.app.vault.read(file);
  const keys = extractCitekeys(content);
  if (keys.length === 0) {
    new Notice("No [@citekey] citations found in this note");
    return;
  }
  const styleId = plugin.styleForNote(file);
  let bib: string;
  if (styleId) {
    try {
      const { bibliography } = await plugin.citeEngine.renderNote(
        styleId,
        keys,
        (k) => plugin.library.getItem(k)
      );
      bib = bibliography.join("\n\n");
    } catch (e) {
      new Notice(
        `Citation style "${styleId}" failed; using ${plugin.settings.citeStyle}. ${
          e instanceof Error ? e.message : ""
        }`
      );
      bib = buildBibliography(keys, plugin.library, plugin.settings.citeStyle);
    }
  } else {
    bib = buildBibliography(keys, plugin.library, plugin.settings.citeStyle);
  }
  const section = `## References\n\n${bib}\n`;
  // The style load above can take seconds; apply to the text as it is now, not as it was read.
  // A citation added meanwhile would be missing from the list: leave the note alone instead.
  let changed = false;
  await plugin.app.vault.process(file, (current) => {
    if (extractCitekeys(current).join("\n") !== keys.join("\n")) {
      changed = true;
      return current;
    }
    const { base, tail } = splitAtReferences(current);
    return `${base ? base + "\n\n" : ""}${section}${tail}`;
  });
  new Notice(
    changed
      ? "The note changed while the bibliography was rendering — run Update bibliography again"
      : `Bibliography updated: ${keys.length} reference(s)`
  );
}

/** What a compile/export Notice must not leave out: citekeys that stayed `[@key]` (not in the
 *  library) and a style that failed, so the plain formatter wrote the labels and list. */
function manuscriptWarnings(r: { missing: string[]; fallback: boolean }): string {
  const parts: string[] = [];
  if (r.missing.length) {
    const shown = r.missing.slice(0, 5).join(", ");
    parts.push(`${r.missing.length} citation(s) not in the library, left as written: ${shown}${r.missing.length > 5 ? ", …" : ""}`);
  }
  if (r.fallback) parts.push("citation style unavailable; used the plain formatter");
  return parts.length ? ` — ${parts.join("; ")}` : "";
}

/** Produce a sibling "(compiled)" note: [@citekey] resolved to in-text labels + a References list. */
export async function compileManuscript(plugin: ScholarRagPlugin): Promise<void> {
  const file = plugin.app.workspace.getActiveFile();
  if (!file) {
    new Notice("No active note");
    return;
  }
  let rendered;
  try {
    rendered = await renderCompiledManuscript({
      content: await plugin.app.vault.read(file),
      styleId: plugin.styleForNote(file),
      citeStyle: plugin.settings.citeStyle,
      getItem: (key) => plugin.library.getItem(key),
      renderStyle: (style, keys, getItem, clusters) => plugin.citeEngine.renderNote(style, keys, getItem, clusters),
    });
  } catch (error) {
    new Notice(error instanceof Error ? error.message.replace(/^NO_CITATIONS:\s*/, "") : String(error));
    return;
  }
  const outPath = normalizePath(file.path.replace(/\.md$/i, "") + " (compiled).md");
  const written = await plugin.writeAndOpen(outPath, rendered.content, { keepExisting: true });
  new Notice(`Compiled → ${written}` + manuscriptWarnings(rendered), rendered.missing.length || rendered.fallback ? 15000 : undefined);
}

/** Compile the active note (same core as `compileManuscript`) and convert it straight to a
 *  sibling .docx via Pandoc, styled with the bundled academic reference template — an
 *  EndNote/Zotero Word-plugin replacement for a clinician submitting in Word. */
export async function exportManuscriptDocx(plugin: ScholarRagPlugin): Promise<void> {
  const file = plugin.app.workspace.getActiveFile();
  if (!file) {
    new Notice("No active note");
    return;
  }
  const adapter = plugin.app.vault.adapter;
  if (!Platform.isDesktopApp || !(adapter instanceof FileSystemAdapter)) {
    new Notice("Export to Word needs Obsidian desktop");
    return;
  }
  const pandocPath = findPandoc(plugin.settings.pandocPath);
  if (!pandocPath) {
    new Notice("Pandoc not found — install it from pandoc.org (Settings → … Pandoc path to set it manually)");
    return;
  }
  let rendered;
  try {
    rendered = await renderCompiledManuscript({
      content: await plugin.app.vault.read(file),
      styleId: plugin.styleForNote(file),
      citeStyle: plugin.settings.citeStyle,
      getItem: (key) => plugin.library.getItem(key),
      renderStyle: (style, keys, getItem, clusters) => plugin.citeEngine.renderNote(style, keys, getItem, clusters),
    });
  } catch (error) {
    new Notice(error instanceof Error ? error.message.replace(/^NO_CITATIONS:\s*/, "") : String(error));
    return;
  }
  // Never overwrite an earlier export: <note>.docx, then <note> (2).docx, (3)…
  const stem = file.path.replace(/\.md$/i, "");
  let outRelPath = normalizePath(stem + ".docx");
  for (let n = 2; await adapter.exists(outRelPath); n++) outRelPath = normalizePath(`${stem} (${n}).docx`);
  const outAbsPath = adapter.getFullPath(outRelPath);
  const notice = new Notice("Exporting to Word…", 0);
  try {
    const noteDir = adapter.getFullPath(file.parent?.path ?? "");
    await exportDocx(stripFrontmatter(rendered.content), outAbsPath, pandocPath, noteDir);
    const renamed = outRelPath !== normalizePath(stem + ".docx");
    new Notice(
      `Exported → ${outRelPath}` + (renamed ? " (the earlier .docx was kept)" : "") + manuscriptWarnings(rendered),
      rendered.missing.length || rendered.fallback ? 15000 : undefined
    );
  } catch (e) {
    new Notice(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    notice.hide();
  }
}

export async function copyCitation(plugin: ScholarRagPlugin): Promise<void> {
  const r = plugin.activeRef();
  if (!r) return;
  const key = String(r.fm.citekey);
  const styleId = plugin.styleForNote(r.file);
  let text = "";
  if (styleId) {
    try {
      const { bibliography } = await plugin.citeEngine.renderNote(styleId, [key], (k) => plugin.library.getItem(k));
      // A one-item render under a numeric style is prefixed "1. " — anything else is the
      // entry's own text (e.g. an author named "3. Bundesliga …") and must survive.
      text = (bibliography[0] || "").replace(/^1[.)]\s+/, "");
    } catch {
      /* fall back below */
    }
  }
  if (!text) {
    const it = plugin.library.getItem(key);
    if (it) text = formatCitation(it, plugin.settings.citeStyle);
  }
  if (!text) {
    new Notice("Could not format citation");
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    new Notice("Citation copied to clipboard");
  } catch {
    new Notice(text); // clipboard unavailable (e.g. mobile) — show it instead
  }
}

/** Export a styled citation + its summary for each reference (active note's citations, else whole library). */
export async function annotatedBibliography(plugin: ScholarRagPlugin): Promise<void> {
  const active = plugin.app.workspace.getActiveFile();
  let keys: string[] = [];
  if (active) keys = extractCitekeys(await plugin.app.vault.cachedRead(active));
  const wholeLib = keys.length === 0;
  if (wholeLib) keys = plugin.library.list().map((e) => e.citekey);
  if (!keys.length) {
    new Notice("No references found");
    return;
  }
  const styleId = active ? plugin.styleForNote(active) : plugin.settings.cslStyleId;
  const notice = new Notice(`Building annotated bibliography (${keys.length})…`, 0);
  const blocks: string[] = [];
  try {
    // One citeproc pass for the whole list (an engine per key froze the UI on big libraries);
    // entries come back in the style's own order, so numbered styles read 1..N.
    let ordered: { key: string; cite: string }[] = [];
    if (styleId) {
      try {
        // Bibliography only: renderNote also runs an in-text cluster per key, which froze the UI
        // on a big library.
        const r = await plugin.citeEngine.renderBibliographyOnly(styleId, keys, (x) => plugin.library.getItem(x));
        ordered = r.entryIds.map((key, i) => ({ key, cite: r.bibliography[i] }));
      } catch (e) {
        new Notice(`Style "${styleId}" failed; using ${plugin.settings.citeStyle}. ${e instanceof Error ? e.message : ""}`);
      }
    }
    // Fill in any key citeproc skipped (or all of them, if the style failed).
    const rendered = new Set(ordered.map((e) => e.key));
    for (const key of keys) {
      if (rendered.has(key)) continue;
      const item = plugin.library.getItem(key);
      if (item) ordered.push({ key, cite: formatCitation(item, plugin.settings.citeStyle) });
    }
    for (const { key, cite } of ordered) {
      const file = plugin.library.getFile(key);
      const summary = file ? extractSummary(await plugin.app.vault.cachedRead(file)) : "";
      blocks.push(`### ${cite}\n\n${summary || "_(no summary)_"}\n`);
    }
  } finally {
    notice.hide();
  }
  const title = wholeLib ? "Annotated bibliography (library)" : `Annotated bibliography — ${active?.basename}`;
  await plugin.writeAndOpen(`${title}.md`, `# ${title}\n\n${blocks.join("\n")}`);
}

/** Hybrid-search the selection (else the paragraph at the cursor) and insert the chosen `[@citekey]`. */
export async function suggestCitations(plugin: ScholarRagPlugin, editor: Editor): Promise<void> {
  const raw = editor.getSelection();
  const selected = raw.trim();
  const paras = paragraphsOf(editor.getValue());
  let off = editor.posToOffset(editor.getCursor(selected ? "to" : "from"));
  let text = selected;
  if (selected) {
    // A triple-click selection carries its trailing newline — citing at the raw end would land
    // at the start of the next line. Use the paragraph's own end, else step back over it.
    const whole = paras.find((p) => p.text === selected);
    off = whole ? whole.end : off - (raw.length - raw.replace(/\s+$/, "").length);
  } else {
    const para = paras.find((p) => off >= p.start && off <= p.end);
    if (!para) {
      new Notice("Select some text, or put the cursor in a paragraph");
      return;
    }
    text = para.text;
  }
  // Where the citation goes, as "this much into this text": the search below is async, so the
  // offset is re-found by text afterwards, as insertAtParagraph does.
  let anchor: { text: string; delta: number; paragraph: boolean } = { text: selected, delta: selected.length, paragraph: false };
  const own = paras.find((p) => off >= p.start && off <= p.end);
  if (own) anchor = { text: own.text, delta: off - own.start, paragraph: true };
  await suggestFor(plugin, text, (key) => {
    const content = editor.getValue();
    let at = -1;
    if (anchor.paragraph) {
      const now = paragraphsOf(content).find((p) => p.text === anchor.text);
      if (now) at = now.start + anchor.delta;
    } else {
      const i = anchor.text ? content.indexOf(anchor.text) : -1;
      if (i >= 0) at = i + anchor.delta;
    }
    if (at < 0) {
      new Notice("Paragraph has changed — citation not inserted");
      return;
    }
    insertCitation(plugin, editor, at, key);
  });
}

/** List the paragraphs that assert something and cite nothing; "Suggest" cites one. */
export async function findUnsupportedClaims(plugin: ScholarRagPlugin, editor: Editor): Promise<void> {
  const claims = unsupportedClaims(editor.getValue());
  if (!claims.length) {
    new Notice("Every claim paragraph has a citation");
    return;
  }
  new UnsupportedClaimsModal(plugin.app, claims, (claim) => {
    void suggestFor(plugin, claim.text, (key) => insertAtParagraph(plugin, editor, claim, key));
  }).open();
}

/** Shared half of both commands: search → pick → insert. */
async function suggestFor(
  plugin: ScholarRagPlugin,
  text: string,
  insert: (citekey: string) => void
): Promise<void> {
  if (!plugin.indexManager.ready) {
    new Notice("Update search index first");
    return;
  }
  const notice = new Notice("Searching for evidence…", 0);
  // The note the offsets belong to: the search is async, and inserting into whatever note the
  // user opened meanwhile would corrupt it.
  const file = plugin.app.workspace.getActiveFile();
  let hits;
  try {
    // Retrieve well past topK: `rankHits` keeps one row per reference, and a full-text-indexed
    // paper can easily own all topK chunks — the modal would then offer a single reference.
    hits = rankHits(await plugin.indexManager.search(text, { excludeRetracted: true }, plugin.settings.topK * 5));
  } catch (e) {
    new Notice(`Search failed: ${e instanceof Error ? e.message : String(e)}`);
    return;
  } finally {
    notice.hide();
  }
  if (!hits.length) {
    new Notice("No matching references in the library");
    return;
  }
  new CiteSuggestModal(plugin.app, hits, (h) => {
    if (plugin.app.workspace.getActiveFile() !== file) {
      new Notice("Active note changed — citation not inserted");
      return;
    }
    insert(h.citekey);
  }).open();
}

/** Insert `[@key]` at offset `off`, merging into the cluster the cursor sits behind
 *  (`[@a].` → `[@a; @b].`). */
function insertCitation(plugin: ScholarRagPlugin, editor: Editor, off: number, key: string): void {
  const ins = citationEdit(editor.getValue().slice(0, off), key, (k) => !!plugin.library.getItem(k));
  if (!ins) {
    new Notice(`Already cited: [@${key}]`);
    return;
  }
  const pos = editor.offsetToPos(off - ins.back);
  editor.replaceRange(ins.text, pos, pos);
}

/** Insert at the end of `claim` — offsets are recomputed, so an earlier insert can't shift it. */
function insertAtParagraph(plugin: ScholarRagPlugin, editor: Editor, claim: Paragraph, key: string): void {
  const now = paragraphsOf(editor.getValue()).find((p) => p.text === claim.text);
  if (!now) {
    new Notice("Paragraph has changed — citation not inserted");
    return;
  }
  insertCitation(plugin, editor, now.end, key);
}

/** Pull the EN summary (else KR) section body out of a reference note. */
function extractSummary(content: string): string {
  // `## Summary` (0.4.14+, any language) or the older `## Summary (EN)`.
  const en = content.match(/##\s+Summary(?:\s*\([^)\n]*\))?\s*\n([\s\S]*?)(?=\n#{1,2}\s|$)/i);
  if (en && en[1].trim()) return en[1].trim();
  const kr = content.match(/##\s+요약 \(KR\)\s*\n([\s\S]*?)(?=\n#{1,2}\s|$)/);
  return kr ? kr[1].trim() : "";
}

/** "Choose citation style…": fuzzy picker over bundled + Zotero/CSL styles. */
export function openStylePicker(plugin: ScholarRagPlugin): void {
  new StyleSuggestModal(plugin.app, plugin).open();
}

/** Check every [@citekey] of the active note (library presence, metadata gaps, retraction) → report note. */
export async function checkManuscriptReferences(plugin: ScholarRagPlugin): Promise<void> {
  const file = plugin.app.workspace.getActiveFile();
  if (!file) {
    new Notice("No active note");
    return;
  }
  const keys = extractCitekeys(await plugin.app.vault.read(file));
  if (!keys.length) {
    new Notice("No citations in this note");
    return;
  }
  const byKey = new Map(plugin.library.entries().map((e) => [e.citekey, e]));
  const fmOf = (k: string): Record<string, unknown> => {
    const f = byKey.get(k)?.file;
    return f ? rec(plugin.app.metadataCache.getFileCache(f)?.frontmatter) : {};
  };
  const rows = await Promise.all(
    keys.map(async (key) => {
      const f = byKey.get(key)?.file;
      const body = f ? await plugin.app.vault.cachedRead(f) : undefined;
      return { key, problems: referenceProblems(byKey.get(key)?.item ?? null, fmOf(key), body) };
    }),
  );
  const toCheck = rows.filter((r) => byKey.has(r.key) && !r.problems.includes(PROBLEM_RETRACTED));
  const notice = new Notice(`Checking ${keys.length} references…`, 0);
  let failed = 0;
  try {
    await mapPool(toCheck, RETRACTION_POOL_WIDTH, async (r) => {
      try {
        const res = await checkRetraction(byKey.get(r.key)!.item, plugin.settings.openalexMailto);
        if (!res) failed++; // no identifier OpenAlex knows, or the lookup failed (429/5xx)
        else {
          // the live lookup just answered, so "not checked yet" no longer holds
          r.problems = r.problems.filter((p) => p !== PROBLEM_UNCHECKED);
          if (res.retracted) r.problems.unshift(PROBLEM_RETRACTED);
        }
      } catch {
        failed++;
      }
    });
  } finally {
    notice.hide();
  }
  const notes = failed ? [`Retraction status could not be checked for ${failed} reference(s).`] : [];
  const folder = file.parent && file.parent.path !== "/" ? file.parent.path + "/" : "";
  await plugin.writeAndOpen(`${folder}${file.basename} (reference check).md`, refcheckReport(file.basename, rows, notes));
}
