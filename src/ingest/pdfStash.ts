/** The one writer of the extracted-PDF-text stash: the `## Full text (extracted)` section the
 *  indexer chunks along with the abstract and the note body. PDF import, "Index linked PDF files"
 *  and the OA download all append through here so the marker and the cap stay in one place. */

export const STASH_MARKER = "## Full text (extracted)";

/** Roughly a book chapter — the same ceiling `extractPdfText` stops reading at. */
export const STASH_MAX_CHARS = 200000;

export function hasStashedText(body: string): boolean {
  return body.includes(STASH_MARKER);
}

/** `[start, end)` of the stash in `body`: the marker through the line before the next `## `
 *  heading, or EOF. `appendStash` writes the stash last, but the user (or a merge, or Highlights)
 *  may add sections below it, and those are not article text. null when there is no stash.
 *  ponytail: a line of the PDF text itself that starts with "## " would end the stash early. */
export function stashRange(body: string): [number, number] | null {
  const start = body.indexOf(STASH_MARKER);
  if (start < 0) return null;
  const from = start + STASH_MARKER.length;
  const next = body.indexOf("\n## ", from);
  return [start, next < 0 ? body.length : next + 1];
}

/** The stash's text, trimmed; "" when the body carries no stash. The one place that reads the
 *  stash back out, mirroring `appendStash`'s write, and it stops where the stash does. */
export function stashedText(body: string): string {
  const r = stashRange(body);
  return r ? body.slice(r[0] + STASH_MARKER.length, r[1]).trim() : "";
}

/** Append `text` under the marker. Idempotent: a body that already carries the section comes
 *  back untouched, so re-running a command never duplicates the full text. */
export function appendStash(body: string, text: string, maxChars: number = STASH_MAX_CHARS): string {
  if (hasStashedText(body)) return body;
  const clean = text.trim();
  if (!clean) return body;
  const cut = clean.length > maxChars;
  const kept = cut ? `${clean.slice(0, maxChars).trimEnd()}\n\n…[truncated]` : clean;
  return `${body.replace(/\s*$/, "")}\n\n${STASH_MARKER}\n\n${kept}\n`;
}

/** `pdf:` frontmatter → a linkpath for `metadataCache.getFirstLinkpathDest`.
 *  `[[folder/a.pdf|alias]]` → `folder/a.pdf`, `[[a.pdf#page=3]]` → `a.pdf`; anything that is
 *  not a .pdf → null. */
export function resolvePdfLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const wiki = value.trim().match(/^\[\[([\s\S]+)\]\]$/);
  const path = (wiki ? wiki[1] : value).split("|")[0].split("#")[0].trim();
  return path && /\.pdf$/i.test(path) ? path : null;
}
