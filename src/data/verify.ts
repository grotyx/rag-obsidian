import { normalizeQuote } from "./findings";

/** Where a finding's quote sits in a PDF. Pure: the pages come from `extractPdfPages`. */

/** Permissive form for finding a page: `normalizeQuote`, lower case, and no whitespace or hyphens
 *  at all, so a PDF's line-break hyphenation ("random-\nized", "long-\nterm") and stray spacing
 *  match the clean quote. It only suggests where to look: it also drops signs, ranges and unit
 *  case ("−0.5" = "0.5", "2-3" = "23", "5 mM" = "5 mm"), so a loose match never counts as found.
 *  The acceptance check is `normalizeQuote` (case-preserving, sign kept), see `checkQuote`. */
export function normalizeText(s: string): string {
  return looseOf(normalizeQuote(s));
}

function looseOf(strict: string): string {
  return strict.toLowerCase().replace(/[\s-]+/g, "");
}

/** `normalizeText` once per page, so a run over many findings doesn't re-normalize the PDF each time. */
export function normalizePages(pages: string[]): string[] {
  return pages.map(normalizeText);
}

/** Index of the first entry of `parts` holding `q`, or a quote that runs over a break into the
 *  next entry (reported on the one it starts on); -1 when neither. */
function scan(parts: string[], q: string, sep: string): number {
  const at = parts.findIndex((p) => p.includes(q));
  if (at >= 0) return at;
  for (let i = 0; i + 1 < parts.length; i++) {
    if (`${parts[i]}${sep}${parts[i + 1]}`.includes(q)) return i;
  }
  return -1;
}

/** 1-based page holding `quote` (compared after `normalizeText`), or null. A page on its own wins;
 *  failing that, a quote that runs over a page break is reported on the page it starts on. */
export function locateQuote(quote: string, normPages: string[]): number | null {
  const q = normalizeText(quote);
  if (!q) return null;
  const at = scan(normPages, q, "");
  return at >= 0 ? at + 1 : null;
}

/** Wikilink that opens `pdfPath` at `page` (Obsidian's `#page=N` subpath). */
export function pageLink(pdfPath: string, page: number, label = `p. ${page}`): string {
  return `[[${pdfPath}#page=${page}|${label}]]`;
}

/** Source text prepared once: `strict` (`normalizeQuote`, case and signs kept) for acceptance,
 *  `loose` (`normalizeText`) for the page hint. One entry per PDF page, or one for a whole text. */
export interface PreparedSource {
  strict: string[];
  loose: string[];
}

export function prepareSource(parts: string[]): PreparedSource {
  const strict = parts.map(normalizeQuote);
  return { strict, loose: strict.map(looseOf) };
}

/** A near-miss: `source`'s `page` (null for the stash / abstract) reads almost like the quote. */
export interface QuoteHint {
  page: number | null;
  /** ~200 characters of the source around the loose match, for a human to compare. */
  excerpt: string;
}

export interface QuoteCheck {
  /** The quote is in the source word for word (whitespace, quotes and dashes folded, case and signs kept). */
  found: boolean;
  /** 1-based PDF page of an exact match; null for a match in the stash / abstract only. */
  page: number | null;
  /** Only when not `found`: where a looser comparison matches. Never grounds for "Mark verified". */
  hint: QuoteHint | null;
}

/** Where in `strict` the `len` loose characters starting at loose offset `pos` sit, with context. */
function excerptAround(strict: string, pos: number, len: number): string {
  // ponytail: assumes lower-casing keeps the length (true outside a few exotic letters).
  let kept = 0;
  let a = -1;
  let b = strict.length;
  for (let i = 0; i < strict.length; i++) {
    if (/[\s-]/.test(strict[i])) continue;
    if (kept === pos) a = i;
    if (kept === pos + len - 1) {
      b = i + 1;
      break;
    }
    kept++;
  }
  if (a < 0) a = Math.max(0, strict.length - 200);
  const from = Math.max(0, a - 80);
  const to = Math.min(strict.length, b + 80);
  return `${from > 0 ? "…" : ""}${strict.slice(from, to)}${to < strict.length ? "…" : ""}`;
}

/** Check `quote` against the linked PDF's pages (`pages`, null when none is readable) and then the
 *  stash / abstract (`text`). `found` needs the strict match: a changed sign, range or unit case
 *  ("−0.5" vs "0.5", "2-3" vs "23", "5 mM" vs "5 mm") is not found. A permissive match only fills
 *  `hint`. */
export function checkQuote(quote: string, pages: PreparedSource | null, text: PreparedSource): QuoteCheck {
  const q = normalizeQuote(quote);
  if (!q) return { found: false, page: null, hint: null };
  const at = pages ? scan(pages.strict, q, " ") : -1;
  if (pages && at >= 0) return { found: true, page: at + 1, hint: null };
  if (scan(text.strict, q, " ") >= 0) return { found: true, page: null, hint: null };
  const ql = looseOf(q);
  if (!ql) return { found: false, page: null, hint: null };
  for (const [src, isPdf] of [[pages, true], [text, false]] as const) {
    if (!src) continue;
    const i = scan(src.loose, ql, "");
    if (i < 0) continue;
    const own = src.loose[i].includes(ql) ? src.loose[i] : `${src.loose[i]}${src.loose[i + 1]}`;
    return { found: false, page: null, hint: { page: isPdf ? i + 1 : null, excerpt: excerptAround(src.strict[i], own.indexOf(ql), ql.length) } };
  }
  return { found: false, page: null, hint: null };
}
