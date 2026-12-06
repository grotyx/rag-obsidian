import { normalizeQuote } from "./findings";

/** Where a finding's quote sits in a PDF. Pure: the pages come from `extractPdfPages`. */

/** Permissive form for finding a page: `normalizeQuote`, lower case, and no whitespace or hyphens
 *  at all, so a PDF's line-break hyphenation ("random-\nized", "long-\nterm") and stray spacing
 *  match the clean quote. It only suggests where to look; the acceptance check
 *  (`quoteInSource`) is the strict one. */
export function normalizeText(s: string): string {
  return normalizeQuote(s).toLowerCase().replace(/[\s-]+/g, "");
}

/** `normalizeText` once per page, so a run over many findings doesn't re-normalize the PDF each time. */
export function normalizePages(pages: string[]): string[] {
  return pages.map(normalizeText);
}

/** 1-based page holding `quote` (compared after `normalizeText`), or null. A page on its own wins;
 *  failing that, a quote that runs over a page break is reported on the page it starts on. */
export function locateQuote(quote: string, normPages: string[]): number | null {
  const q = normalizeText(quote);
  if (!q) return null;
  const at = normPages.findIndex((p) => p.includes(q));
  if (at >= 0) return at + 1;
  for (let i = 0; i + 1 < normPages.length; i++) {
    if (`${normPages[i]}${normPages[i + 1]}`.includes(q)) return i + 1;
  }
  return null;
}

/** Where a finding's quote was found: `page` in the linked PDF, else just somewhere in `normText`
 *  (`normalizeText` of the stashed text / abstract) — a PDF whose text layer is unreadable or
 *  paginates oddly still counts as found when the stash has the quote. */
export function checkQuote(quote: string, normPages: string[] | null, normText: string): { found: boolean; page: number | null } {
  const page = normPages ? locateQuote(quote, normPages) : null;
  if (page !== null) return { found: true, page };
  const q = normalizeText(quote);
  return { found: q.length > 0 && normText.includes(q), page: null };
}

/** Wikilink that opens `pdfPath` at `page` (Obsidian's `#page=N` subpath). */
export function pageLink(pdfPath: string, page: number, label = `p. ${page}`): string {
  return `[[${pdfPath}#page=${page}|${label}]]`;
}
