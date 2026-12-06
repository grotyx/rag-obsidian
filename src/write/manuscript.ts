import { CSLItem, CiteStyle } from "../types";
import { McpVault } from "../mcp/vault";
import type ScholarRagPlugin from "../../main";
import { normalizePath, type TFile } from "obsidian";
import { formatCitation } from "../cite/format";
import {
  type CiteItem,
  decodeEntities,
  extractCitekeys,
  inTextLabel,
  parseCiteItems,
  replaceCitations,
  resolveCluster,
  splitAtReferences,
} from "../cite/bibliography";

export interface CompiledManuscript {
  content: string;
  cited: string[];
  missing: string[];
  /** A style was requested but could not render, so the lightweight formatter wrote the labels. */
  fallback: boolean;
}

export interface CompileInput {
  content: string;
  styleId: string;
  citeStyle: CiteStyle;
  getItem: (citekey: string) => CSLItem | null;
  /** `clusters` is one array of Pandoc citation items per bracket, in document order. A renderer
   *  that honours it returns `clusterText[i]` (HTML) for bracket i; one that does not (older
   *  mocks) returns only `inText`, and compile falls back to per-key labels. */
  renderStyle: (
    styleId: string,
    citekeys: string[],
    getItem: (citekey: string) => CSLItem | null,
    clusters?: CiteItem[][]
  ) => Promise<{ bibliography: string[]; inText: Record<string, string>; clusterText?: string[] }>;
}

function plainText(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, ""));
}

/** Marks a superscript citation so the space before it can be dropped ("text¹", not "text ¹"). */
const SUP_MARK = "\u0000";

/** A CSL in-text label as Markdown: superscript styles keep `<sup>` (Obsidian renders it; the
 *  Word export turns it into Pandoc `^…^`), everything else becomes plain text. */
function markdownLabel(html: string): string {
  // a style may emit "1" and "," as separate <sup> runs; merge them into one superscript
  if (/^\s*(<sup>[\s\S]*?<\/sup>\s*)+$/i.test(html)) {
    const inner = [...html.matchAll(/<sup>([\s\S]*?)<\/sup>/gi)].map((m) => m[1]).join("");
    return `${SUP_MARK}<sup>${plainText(inner)}</sup>`;
  }
  return plainText(html);
}

function lightweightBibliography(keys: string[], getItem: (citekey: string) => CSLItem | null, style: CiteStyle): string {
  return keys
    .map(getItem)
    .filter((item): item is CSLItem => !!item)
    .map((item) => formatCitation(item, style))
    .sort((a, b) => a.localeCompare(b))
    .map((entry) => `- ${entry}`)
    .join("\n");
}

/** Render a manuscript without UI or filesystem side effects so Obsidian and MCP share one path. */
export async function renderCompiledManuscript(input: CompileInput): Promise<CompiledManuscript> {
  const keys = extractCitekeys(input.content);
  if (!keys.length) throw new Error("NO_CITATIONS: no [@citekey] citations in this note");
  const missing = keys.filter((key) => !input.getItem(key));
  let body = input.content;
  let references = "";
  let fallback = false; // the style renderer threw (an empty bibliography alone is not a failure)
  const replace = (text: string, render: (key: string) => string | null): string =>
    replaceCitations(text, (cluster) => resolveCluster(cluster, render)?.join("; ") ?? null);

  if (input.styleId) {
    try {
      // One citeproc cluster per bracket (all keys known), in document order, so locators,
      // prefixes and `-@` survive and numeric styles merge `[@a; @b]` into one superscript.
      const clusters: CiteItem[][] = [];
      replaceCitations(input.content, (ks, raw) => {
        const items = parseCiteItems(raw.slice(1, -1));
        if (items.length && ks.every((k) => input.getItem(k))) clusters.push(items);
        return null;
      });
      const rendered = await input.renderStyle(input.styleId, keys, input.getItem, clusters);
      const texts = rendered.clusterText;
      if (texts) {
        let n = 0;
        body = replaceCitations(input.content, (ks, raw) => {
          if (!parseCiteItems(raw.slice(1, -1)).length || !ks.every((k) => input.getItem(k))) return null;
          const html = texts[n++];
          return html ? markdownLabel(html) : null;
        });
      } else {
        body = replace(input.content, (key) => (rendered.inText[key] ? markdownLabel(rendered.inText[key]) : null));
      }
      body = body.replace(new RegExp(`[ \\t]*${SUP_MARK}`, "g"), "");
      references = rendered.bibliography.join("\n\n");
    } catch {
      // A style failure uses the same lightweight fallback as the Obsidian command.
      fallback = true;
    }
  }
  if (!references) {
    body = replace(input.content, (key) => {
      const item = input.getItem(key);
      return item ? inTextLabel(item) : null;
    });
    references = lightweightBibliography(keys, input.getItem, input.citeStyle);
  }
  const { base, tail } = splitAtReferences(body);
  return {
    content: `${base ? base + "\n\n" : ""}## References\n\n${references}\n${tail}`,
    cited: keys,
    missing,
    fallback,
  };
}

/** Filesystem wrapper for the MCP tool; source is immutable and output writes stay hash-guarded. */
export async function compileMcpManuscript(
  plugin: ScholarRagPlugin,
  vault: McpVault,
  path: string,
  outputPath?: string,
  expectedOutputHash?: string
): Promise<CompiledManuscript & { path: string; hash: string; indexQueued: boolean }> {
  const source = plugin.app.vault.getAbstractFileByPath(path) as TFile | null;
  if (!source || typeof source.extension !== "string" || source.extension.toLowerCase() !== "md") {
    throw new Error(`NOT_FOUND: Markdown note not found: ${path}`);
  }
  const sourceNote = await vault.readFullNote(path);
  const target = outputPath || path.replace(/\.md$/i, "") + " (compiled).md";
  // Lexical equality misses "Draft.md" vs "./Draft.md" and two links to one file, so an existing
  // target is compared by its resolved path too (a target that does not exist yet cannot alias the source).
  const existing = plugin.app.vault.getAbstractFileByPath(target);
  const sameFile = normalizePath(target) === normalizePath(path) ||
    (!!existing && (await vault.canonicalPath(target, false))=== (await vault.canonicalPath(path, false)));
  if (sameFile) throw new Error("INVALID_PATH: compiled output must differ from its source");
  const rendered = await renderCompiledManuscript({
    content: sourceNote.content,
    styleId: plugin.styleForNote(source),
    citeStyle: plugin.settings.citeStyle,
    getItem: (key) => plugin.library.getItem(key),
    renderStyle: (style, keys, getItem, clusters) => plugin.citeEngine.renderNote(style, keys, getItem, clusters),
  });
  let mutation;
  if (existing) {
    if (!expectedOutputHash) throw new Error("EXPECTED_OUTPUT_HASH_REQUIRED: read the existing output before replacing it");
    mutation = await vault.updateNote(target, rendered.content, expectedOutputHash);
  } else {
    mutation = await vault.createNote(target, rendered.content);
  }
  return { ...rendered, ...mutation };
}
