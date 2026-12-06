import { Library } from "../data/library";
import { formatCitation } from "./format";
import { CiteStyle, CSLItem } from "../types";
import { STASH_MARKER } from "../ingest/pdfStash";

const CITE_RE = /\[([^\]]*@[^\]]*)\]/g; // [@key]  ·  [-@key]  ·  [@a; @b]  ·  [@key, p. 23]
const KEY_RE = /-?@([A-Za-z0-9_][A-Za-z0-9_:.#$%&+?<>~/-]*)/g; // Pandoc citekey (locators ignored)

/** Fresh global regex over `[...@...]` citation brackets (own lastIndex per caller). */
export function citePattern(): RegExp {
  return new RegExp(CITE_RE.source, "g");
}

/** Citekeys inside one bracket body (`@a; @b, p. 3` → [a, b]). Prefix/locator/`-` are ignored. */
export function keysInCite(body: string): string[] {
  const keys: string[] = [];
  const re = new RegExp(KEY_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) if (!keys.includes(m[1])) keys.push(m[1]);
  return keys;
}

/** Document offsets `[from, to)` of fenced blocks, inline code and comments (Obsidian `%% … %%`,
 *  HTML `<!-- … -->`; an unclosed one is not a comment). A fence is ``` or ~~~ (any
 *  length >= 3) and closes on the same character at least as long, so a four-backtick block may
 *  hold ``` lines. The one scanner every citation path uses (reading view, compile, rename, the
 *  editor), so they agree on what is code. An unclosed fence runs to the end of the text.
 *  ponytail: line-based scan over the whole note per call; fine for notes, not megabyte files. */
export function codeRanges(text: string): [number, number][] {
  const code: [number, number][] = [];
  let fence: string | null = null;
  let fenceStart = 0;
  let pos = 0;
  for (const line of text.split("\n")) {
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fence === null && m && !(m[1][0] === "`" && m[2].includes("`"))) {
      fence = m[1];
      fenceStart = pos;
    } else if (fence !== null) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) {
        code.push([fenceStart, pos + line.length]);
        fence = null;
      }
    } else {
      for (const c of line.matchAll(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g)) code.push([pos + (c.index ?? 0), pos + (c.index ?? 0) + c[0].length]);
    }
    pos += line.length + 1;
  }
  if (fence !== null) code.push([fenceStart, text.length]);
  // Comments: an opener inside code is text, so only code found above can veto one.
  const opener = /%%|<!--/g;
  let c: RegExpExecArray | null;
  const codeOnly = code.slice();
  while ((c = opener.exec(text)) !== null) {
    const at = c.index;
    if (codeOnly.some(([a, b]) => at >= a && at < b)) continue;
    const close = c[0] === "%%" ? "%%" : "-->";
    const end = text.indexOf(close, at + c[0].length);
    if (end < 0) break;
    code.push([at, end + close.length]);
    opener.lastIndex = end + close.length;
  }
  return code;
}

/** Replace every `re` match that does not touch code; `fn` returns the replacement, or null to
 *  keep the match as written. */
export function replaceOutsideCode(text: string, re: RegExp, fn: (m: RegExpExecArray) => string | null): string {
  const code = codeRanges(text);
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const from = m.index;
    const to = from + m[0].length;
    if (!m[0]) re.lastIndex++;
    if (code.some(([a, b]) => from < b && to > a)) continue;
    const r = fn(m);
    if (r === null) continue;
    out += text.slice(last, from) + r;
    last = to;
  }
  return out + text.slice(last);
}

/** Rewrite `[…@key…]` citations that are NOT inside code. `render` gets one bracket's keys
 *  and its raw text, and returns the replacement — or null to leave the bracket as written
 *  (unknown citekey, an e-mail in brackets). Mirrors what `extractCitekeys` chooses to see. */
export function replaceCitations(
  text: string,
  render: (keys: string[], raw: string) => string | null
): string {
  return replaceOutsideCode(text, citePattern(), (m) => render(keysInCite(m[1]), m[0]));
}

/** One Pandoc citation item, in citeproc's `citationItems` shape. */
export interface CiteItem {
  id: string;
  prefix?: string;
  suffix?: string;
  locator?: string;
  label?: string;
  "suppress-author"?: boolean;
}

const LOCATOR_LABELS: Record<string, string> = {
  p: "page", pp: "page", page: "page", pages: "page",
  chap: "chapter", chaps: "chapter", ch: "chapter", chapter: "chapter",
  sec: "section", secs: "section", sect: "section", section: "section", "§": "section",
  fig: "figure", figs: "figure", figure: "figure",
  vol: "volume", vols: "volume", volume: "volume",
  para: "paragraph", paras: "paragraph", "¶": "paragraph", paragraph: "paragraph",
  col: "column", cols: "column", column: "column",
  pt: "part", part: "part", bk: "book", book: "book",
};
const LOCATOR_VALUE = String.raw`(\d[\d\-–]*(?:\s*[,&]\s*\d[\d\-–]*)*|[ivxlcdm]+(?![A-Za-z]))`;

/** Split the text after a citekey into locator (with label) and suffix, Pandoc style:
 *  `, p. 23, emphasis added` / ` chap. 3` / `, 23`. A bare number is a page; anything else
 *  is all suffix. */
function parseTrail(trail: string): { locator?: string; label?: string; suffix?: string } {
  const t = trail.replace(/^\s*,?\s*/, "");
  if (!t) return {};
  const labelled = t.match(new RegExp(String.raw`^([A-Za-z]+|§|¶)\.?\s*${LOCATOR_VALUE}(?![\w])(.*)$`));
  let label: string | undefined;
  let locator: string | undefined;
  let rest: string;
  if (labelled && LOCATOR_LABELS[labelled[1].toLowerCase()]) {
    label = LOCATOR_LABELS[labelled[1].toLowerCase()];
    locator = labelled[2].trim();
    rest = labelled[3];
  } else {
    const bare = t.match(new RegExp(String.raw`^(\d[\d\-–]*(?:\s*[,&]\s*\d[\d\-–]*)*)(?![\w])(.*)$`));
    if (!bare) return { suffix: trail.trim().startsWith(",") ? trail.trim() : ` ${t}` };
    label = "page";
    locator = bare[1].trim();
    rest = bare[2];
  }
  const suffix = rest.trim();
  return { locator, label, suffix: suffix ? (suffix.startsWith(",") ? suffix : ` ${suffix}`) : undefined };
}

/** Parse one bracket body (`see @a, p. 23; -@b`) into Pandoc citation items: prefix, key,
 *  locator with label, suffix, suppress-author. Segments without a key are dropped. */
export function parseCiteItems(body: string): CiteItem[] {
  const out: CiteItem[] = [];
  for (const seg of body.split(";")) {
    const re = new RegExp(KEY_RE.source, "g");
    const m = re.exec(seg);
    if (!m) continue;
    const item: CiteItem = { id: m[1] };
    const prefix = seg.slice(0, m.index).trim();
    if (prefix) item.prefix = `${prefix} `;
    if (m[0].startsWith("-")) item["suppress-author"] = true;
    const { locator, label, suffix } = parseTrail(seg.slice(m.index + m[0].length));
    if (locator) {
      item.locator = locator;
      item.label = label;
    }
    if (suffix) item.suffix = suffix;
    out.push(item);
  }
  return out;
}

/** In-text label per bracket for the preview (reading view, Live Preview), keyed by the bracket's
 *  source text (`[see @a, p. 23; @b]`; a citekey never starts with `[`, so keys cannot collide).
 *  Every bracket whose keys all exist is one citeproc cluster, like the compiled manuscript, so
 *  `[@a; @b; @c]` is "¹⁻³" and locators / prefixes / `-@` survive. `render` gets those clusters in
 *  document order and returns their HTML (or nothing: the preview then falls back per key). */
export async function clusterLabelMap(
  content: string,
  known: (citekey: string) => boolean,
  render: (clusters: CiteItem[][]) => Promise<string[] | undefined>
): Promise<Record<string, string>> {
  const raws: string[] = [];
  const clusters: CiteItem[][] = [];
  replaceCitations(content, (keys, raw) => {
    const items = parseCiteItems(raw.slice(1, -1));
    if (items.length && keys.every(known)) {
      raws.push(raw);
      clusters.push(items);
    }
    return null;
  });
  const out: Record<string, string> = {};
  if (!clusters.length) return out;
  const texts = (await render(clusters)) ?? [];
  raws.forEach((raw, i) => {
    if (texts[i] && !(raw in out)) out[raw] = texts[i];
  });
  return out;
}

/** Resolve one bracket's citekeys, or null if ANY of them is unknown — the caller then leaves
 *  the citation exactly as the author wrote it. All-or-nothing on purpose: silently dropping a
 *  typo'd key from `[@real; @typo]` would hide the mistake, and reading view and
 *  "Compile manuscript" must agree on what a citation looks like. */
export function resolveCluster<T>(keys: string[], lookup: (key: string) => T | null): T[] | null {
  if (!keys.length) return null;
  const out: T[] = [];
  for (const k of keys) {
    const v = lookup(k);
    if (v == null) return null;
    out.push(v);
  }
  return out;
}

/** Source anchors are small ([1]…[k]); a number at/above this is a year ("[2020]"), never an
 *  anchor. Libraries with ≥1000 cited sources in one answer would break this. */
export const YEAR_BRACKET_MIN = 1000;

/** One answer anchor bracket: `[3]`, `[1, 3]`, `[1–3]` (comma list and/or range). */
export const ANCHOR_BRACKET = /\[\d+(?:\s*[,–-]\s*\d+)*\]/g;

/** The source numbers one anchor bracket names (`[1, 3]` → 1, 3; `[1–3]` → 1, 2, 3), or null
 *  when it is not an anchor: every number must lie in 1..`count` (the number of sources), so
 *  prose like `[0-10]`, `[18-65]`, `[2, 7]`, years and backwards ranges are left alone, and a
 *  range can never expand past `count` entries. */
export function anchorNumbers(bracket: string, count = YEAR_BRACKET_MIN - 1): number[] | null {
  const out: number[] = [];
  for (const part of bracket.slice(1, -1).split(",")) {
    const m = part.trim().match(/^(\d+)(?:\s*[–-]\s*(\d+))?$/);
    if (!m) return null;
    const lo = parseInt(m[1], 10);
    const hi = m[2] ? parseInt(m[2], 10) : lo;
    if (hi < lo || lo < 1 || hi > count || hi >= YEAR_BRACKET_MIN) return null;
    for (let n = lo; n <= hi; n++) out.push(n);
  }
  return out;
}

/** Plain `[n]` with a source-sized (non-year) n, else null: the only shape an out-of-range
 *  anchor is reported for (`[?]`) — a list or range outside 1..count is prose. */
function singleAnchor(bracket: string): number | null {
  const m = bracket.match(/^\[(\d+)\]$/);
  const n = m ? parseInt(m[1], 10) : NaN;
  return n < YEAR_BRACKET_MIN ? n : null;
}

/** Every source number cited in `text` (`[3]`, `[1, 2]`, `[2-4]`, in range 1..`count`, outside
 *  code) — the same rules as `markDanglingAnchors` and `anchorsToCitekeys`. */
export function citedNumbers(text: string, count: number): Set<number> {
  const out = new Set<number>();
  replaceOutsideCode(text, new RegExp(ANCHOR_BRACKET.source, "g"), (m) => {
    for (const n of anchorNumbers(m[0], count) ?? []) out.add(n);
    return null;
  });
  return out;
}

/** Rewrite an answer's source anchors (`[n]`, `[1, 3]`, `[1–3]`) into Pandoc `[@citekey]`
 *  clusters, so a saved chat answer is a citable draft that "Update bibliography" understands.
 *  `citekeys[n-1]` is the source behind `[n]`; adjacent anchors (`[1][3]`) collapse into one
 *  cluster. A run holding any unknown number is left exactly as written (same all-or-nothing
 *  rule as `resolveCluster`), and anchors inside code are skipped, like `replaceCitations`. */
export function anchorsToCitekeys(text: string, citekeys: string[]): string {
  return replaceOutsideCode(text, new RegExp(`(?:${ANCHOR_BRACKET.source})+`, "g"), (m) => {
    const nums = (m[0].match(new RegExp(ANCHOR_BRACKET.source, "g")) ?? []).map((b) => anchorNumbers(b, citekeys.length));
    if (nums.some((n) => !n)) return null;
    const keys = resolveCluster((nums.flat() as number[]).map(String), (d) => citekeys[Number(d) - 1] ?? null);
    return keys ? `[${keys.map((k) => `@${k}`).join("; ")}]` : null;
  });
}

/** An earlier assistant turn's anchors made stable for the next prompt: each `[n]`, `[1, 3]`,
 *  `[1–3]` becomes a `[@citekey; …]` label from that turn's source order; a plain `[n]` it cannot
 *  resolve (or any, when the turn has no source order) is stripped so it cannot collide with the
 *  current numbering. Year-like brackets and lists/ranges outside the turn's sources stay. */
export function historyAnchors(content: string, turnSources?: string[]): string {
  return replaceOutsideCode(content, new RegExp(ANCHOR_BRACKET.source, "g"), (m) => {
    const nums = anchorNumbers(m[0], turnSources?.length ?? 0);
    if (!nums) return singleAnchor(m[0]) === null ? null : "";
    const keys = nums.map((n) => turnSources?.[n - 1]).filter((k): k is string => !!k);
    return keys.length ? `[${keys.map((k) => `@${k}`).join("; ")}]` : "";
  });
}

/** Mark a plain `[n]` that points past the source list (n outside 1..`count`) as a visible
 *  `[?]`, so a wrong citation is seen instead of silently vanishing. Lists and ranges that are
 *  not wholly inside 1..count, year-sized brackets and code are left exactly as written. */
export function markDanglingAnchors(text: string, count: number): string {
  return replaceOutsideCode(text, new RegExp(ANCHOR_BRACKET.source, "g"), (m) =>
    anchorNumbers(m[0], count) || singleAnchor(m[0]) === null ? null : "[?]"
  );
}

/** What the `@` autocomplete should do with the text before the cursor, or null when no
 *  citation is being typed. `at` is where the typed `@` (or `-@`) starts; `query` what follows.
 *  `wrap` = a fresh `[@key]` is inserted (`bracket`: a `[` the user already typed sits right
 *  before `at` and is replaced too); `!wrap` = the cursor is inside an open bracket
 *  (`[@a; @k`, `[see @k`), so only `@key` goes in — nested brackets would break the cluster.
 *  `suppress` = the author-suppressed `-@` form. */
export function citeTrigger(
  before: string
): { query: string; at: number; wrap: boolean; bracket: boolean; suppress: boolean } | null {
  const m = before.match(/(^|[\s([;])(-?)@([^\s\]@;]*)$/);
  if (!m) return null;
  const at = m.index! + m[1].length;
  const bracket = m[1] === "[";
  // Blank out inline code so a `[` inside a code span is not an open cluster, then require the
  // text after the open `[` to look like a cluster so far: `item; item; prefix` where an item
  // holds one `@` and the prefix none (a stray `[…` with `;` or another bracket in it is prose).
  let head = before.slice(0, at);
  for (const [a, b] of codeRanges(head)) head = head.slice(0, a) + " ".repeat(b - a) + head.slice(b);
  const lb = head.lastIndexOf("[");
  const open = lb > head.lastIndexOf("]") && /^(?:[^@;[\]]*@[^@;[\]]*;\s*)*[^@;[\]]*$/.test(head.slice(lb + 1));
  return { query: m[3], at, wrap: bracket || !open, bracket, suppress: m[2] === "-" };
}

/** Rewrite `[@key]` citations under a citekey rename map (merge-duplicates' loser → keeper).
 *  Preserves everything else in the bracket verbatim — separators, locators (`, p. 3`) — by
 *  replacing only the matched key tokens in place. A cluster that maps two keys onto the same
 *  new key (`[@a; @b]` where both rename to the same keeper) collapses to one, dropping any
 *  locators, since there is no single locator left to keep. Keys not in `map` are untouched;
 *  code spans are skipped, like `replaceCitations`. */
export function renameCiteKeys(text: string, map: Record<string, string>): string {
  if (!Object.keys(map).length) return text;
  return replaceCitations(text, (keys, raw) => {
    const mapped = keys.map((k) => map[k] ?? k);
    if (mapped.every((k, i) => k === keys[i])) return null; // nothing renamed in this cluster
    const unique = [...new Set(mapped)];
    if (unique.length !== mapped.length) return `[${unique.map((k) => `@${k}`).join("; ")}]`;
    return raw.replace(new RegExp(KEY_RE.source, "g"), (tok, key: string) =>
      tok.startsWith("-@") ? `-@${map[key] ?? key}` : `@${map[key] ?? key}`
    );
  });
}

/** Pull unique citekeys (in first-seen order) out of `[@citekey]` Pandoc citations. */
export function extractCitekeys(text: string): string[] {
  const keys: string[] = [];
  replaceCitations(text, (ks) => {
    for (const k of ks) if (!keys.includes(k)) keys.push(k);
    return null;
  });
  return keys;
}

/** Build a Markdown bibliography (sorted) for the given citekeys. */
export function buildBibliography(citekeys: string[], library: Library, style: CiteStyle): string {
  const formatted = citekeys
    .map((ck) => library.getItem(ck))
    .filter((it): it is CSLItem => !!it)
    .map((it) => formatCitation(it, style));
  formatted.sort((a, b) => a.localeCompare(b));
  return formatted.map((e) => `- ${e}`).join("\n");
}

/** Split a note around its References section (any heading depth: `##` or `###`):
 *  `base` is everything before the heading (trailing whitespace trimmed), `tail` is any
 *  later section (e.g. "## Appendix", "### Notes") to reattach after the bibliography. */
export function splitAtReferences(content: string): { base: string; tail: string } {
  const code = codeRanges(content);
  const inCode = (i: number) => code.some(([a, b]) => i >= a && i < b);
  const heading = /(^|\n)#{1,6}\s+References[ \t]*\r?(\n|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = heading.exec(content)) !== null && inCode(m.index + m[1].length)) heading.lastIndex = m.index + 1;
  if (!m) return { base: content.replace(/\s+$/, ""), tail: "" };
  const nextRe = /\n#{1,6}[ \t]/g;
  // From the heading's own newline: a directly following heading starts with that very `\n`.
  nextRe.lastIndex = m.index + m[0].length - (m[0].endsWith("\n") ? 1 : 0);
  let next: RegExpExecArray | null;
  while ((next = nextRe.exec(content)) !== null && inCode(next.index + 1)) nextRe.lastIndex = next.index + 1;
  return {
    base: content.slice(0, m.index).replace(/\s+$/, ""),
    tail: next ? content.slice(next.index) : "",
  };
}

/** Compact in-text label `(Author, Year)` for inline rendering. */
export function inTextLabel(item: CSLItem): string {
  const fam = item.author?.[0]?.family || item.author?.[0]?.literal || "?";
  const dp = item.issued?.["date-parts"]?.[0];
  const yr = dp && dp[0] ? dp[0] : "n.d.";
  return `(${fam}, ${yr})`;
}

/** Decode HTML entities (citeproc's `&#38;`/`&amp;`, escaped markup in PubMed/Crossref text) and
 *  collapse whitespace. One pass, so `&amp;lt;` becomes the text "&lt;", not "<". */
export function decodeEntities(s: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return s
    .replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos|nbsp));/g, (_m: string, h?: string, d?: string, n?: string) =>
      h ? safeCodePoint(parseInt(h, 16)) : d ? safeCodePoint(parseInt(d, 10)) : named[n ?? ""]
    )
    .replace(/\s+/g, " ")
    .trim();
}

function safeCodePoint(n: number): string {
  try {
    return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
  } catch {
    return "";
  }
}

/** Where a note's summary block starts (its heading line) and ends (the next heading that is
 *  not its own `## 요약 (KR)` half, or end of content), or null when there is none. The opening
 *  heading is `## Summary` (current, language-agnostic) or, for notes written before the heading
 *  was unified, the legacy `## Summary (EN)` — optionally followed by its `## 요약 (KR)` other
 *  half, which the walk below also skips over. Shared by `replaceSummaryBlock` (insert) and
 *  `extractSummaryBlock` (read) so they can never disagree on the boundary. */
function summaryBlockRange(content: string): { start: number; end: number } | null {
  const m = content.match(/(^|\n)##[ \t]+(Summary(?:[ \t]*\([^)\n]*\))?|요약 \(KR\))[ \t]*(\r?\n|$)/);
  if (!m || m.index === undefined) return null;
  const start = m.index + m[1].length;
  let cur = m.index + m[0].length;
  for (;;) {
    // From cur - 1: the heading's own newline may be the one the next heading needs.
    const next = content.slice(Math.max(cur - 1, 0)).search(/\n#{1,2}[ \t]+/);
    if (next < 0) return { start, end: content.length };
    const at = Math.max(cur - 1, 0) + next + 1;
    // The KR heading is the block's own second half — keep walking past it.
    const kr = content.slice(at).match(/^##[ \t]+요약 \(KR\)[ \t]*(\r?\n|$)/);
    if (kr) {
      cur = at + kr[0].length;
      continue;
    }
    return { start, end: at };
  }
}

/** Replace a note's summary block with `newBlockLines`, appending it at the end when the note
 *  has none (see `summaryBlockRange` for the boundary rule, same one `splitAtReferences` uses,
 *  so a following `## Notes` / `## References` / `# Appendix` survives). */
export function replaceSummaryBlock(content: string, newBlockLines: string[]): string {
  const block = newBlockLines.join("\n").replace(/\s*$/, "");
  const range = summaryBlockRange(content);
  if (!range) {
    // A new block goes above `## Notes` / the extracted full-text stash (whichever comes
    // first), never inside the stash, which is a few hundred KB of PDF text.
    const at = [/(^|\n)##[ \t]+Notes[ \t]*(\n|$)/, new RegExp(`(^|\\n)${STASH_MARKER.replace(/[()]/g, "\\$&")}`)]
      .map((re) => {
        const m = content.match(re);
        return m?.index === undefined ? -1 : m.index + m[1].length;
      })
      .filter((i) => i >= 0)
      .sort((a, b) => a - b)[0];
    if (at === undefined) return `${content.replace(/\s*$/, "")}\n\n${block}\n`;
    return `${content.slice(0, at).replace(/\s*$/, "")}\n\n${block}\n\n${content.slice(at)}`;
  }
  const { start, end } = range;
  if (end >= content.length) return `${content.slice(0, start)}${block}\n`;
  return `${content.slice(0, start)}${block}\n\n${content.slice(end)}`;
}

/** The note's summary block as written (heading line included), trimmed — or null when the note
 *  has no block, or the block is heading-only with no text under it. The read-side counterpart
 *  of `replaceSummaryBlock`, used by merge-duplicates to move a loser's summary into the keeper. */
export function extractSummaryBlock(content: string): string | null {
  const range = summaryBlockRange(content);
  if (!range) return null;
  const text = content.slice(range.start, range.end).trim();
  // Headings alone (`## Summary`, legacy `## 요약 (KR)`) are not a summary.
  const body = text.replace(/^#{1,6}[ \t].*$/gm, "").trim();
  return body ? text : null;
}
