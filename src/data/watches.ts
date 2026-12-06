import type { CSLItem, Watch } from "../types";
import { arr, rec, str } from "../util/json";

export const WATCH_FOLDER = "Watches";

/** One new paper a watch found. */
export interface WatchRecord {
  title: string;
  author?: string; // first author's family name
  year?: number;
  journal?: string;
  pmid?: string;
  doi?: string;
  openalexId?: string; // citing watches: Add-link fallback and the seen-set key
  retracted?: boolean;
}

/** What one watch returned in a check; `error` set means the check failed (lastChecked stays).
 *  `truncated`: the source has more results than the cap fetched, so `lastChecked` stays too. */
export interface WatchResult {
  watch: Pick<Watch, "kind" | "label" | "lastChecked">;
  records: WatchRecord[];
  error?: string;
  truncated?: { shown: number; total: number };
  /** Every id fetched this check (citing: OpenAlex ids, PubMed: PMIDs), to merge into `Watch.seen`. */
  fetchedIds?: string[];
}

/** Results per request, and the most one watch fetches per check. */
export const WATCH_PAGE = 200;
export const WATCH_CAP = 1000;
/** Citing watches re-ask this many days before `lastChecked`: OpenAlex indexes a paper's references
 *  weeks after its publication date, so a citation can show up "in the past". */
export const CITING_LOOKBACK_DAYS = 90;
export const SEEN_CAP = 2000;
/** A new watch's first check looks back this far, so it shows something. */
export const FIRST_CHECK_DAYS = 14;

/** `YYYY-MM-DD` shifted by `days` (calendar arithmetic in UTC, no DST drift). */
export function shiftDate(d: string, days: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
}

export interface WatchFetch<T> {
  items: T[];
  total: number;
  truncated: boolean;
}

/** Page a source from offset 0 until `total` is covered or `cap` items are fetched. */
export async function collectPages<T>(
  page: (offset: number) => Promise<{ items: T[]; total: number }>,
  size = WATCH_PAGE,
  cap = WATCH_CAP
): Promise<WatchFetch<T>> {
  const items: T[] = [];
  let total = 0;
  let truncated = false;
  for (let offset = 0; offset < cap; offset += size) {
    const p = await page(offset);
    total = p.total;
    items.push(...p.items);
    // An empty page while the source says more remain is a hole, not the end: report it as
    // incomplete so lastChecked holds. A page that is only a few records short (an ESummary record
    // that did not parse, e.g. a withdrawn PMID) is accepted — treating it as a hole would freeze
    // the watch for good, since that record never parses. ponytail: per-record shortfall not tracked.
    if (p.items.length === 0 && total > offset) return { items, total, truncated: true };
    if (offset + size >= total) return { items, total, truncated: false };
  }
  truncated = true;
  return { items, total, truncated };
}

/** Add `fresh` ids to the seen list (newest last), keeping the last `SEEN_CAP`. */
export const mergeSeen = (prev: readonly string[] | undefined, fresh: readonly string[]): string[] =>
  [...new Set([...arr(prev).map(str), ...fresh])].slice(-SEEN_CAP);

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A stored `lastChecked` is hand-editable data.json: only a real-looking date reaches a URL. */
export const isWatchDate = (d: unknown): d is string => typeof d === "string" && DATE.test(d);

export function newWatchId(now = Date.now(), rnd = Math.random()): string {
  return now.toString(36) + rnd.toString(36).slice(2, 6);
}

/** The settings list as stored: a hand-edited data.json may hold anything. */
export function validWatches(v: unknown): Watch[] {
  return arr(v).filter((x): x is Watch => {
    const w = rec(x);
    return typeof w.id === "string" && typeof w.label === "string" && (w.kind === "pubmed" || w.kind === "cites") && isWatchDate(w.lastChecked);
  });
}

/** CSL item (PubMed hit) → digest record. */
export function recordFromItem(item: CSLItem): WatchRecord {
  return {
    title: item.title || "(untitled)",
    author: item.author?.[0]?.family || undefined,
    year: item.issued?.["date-parts"]?.[0]?.[0],
    journal: item["container-title"] || undefined,
    pmid: item.PMID ? String(item.PMID) : undefined,
    doi: item.DOI ? String(item.DOI) : undefined,
  };
}

/** Drop what the library already has (`known`) and repeats inside the list: same PMID / DOI / OpenAlex
 *  id, or the same title when it is longer than 12 characters and the two records do not carry
 *  different PMIDs or DOIs ("Editorial" twice is two papers). */
export function newRecords(records: WatchRecord[], known: (r: WatchRecord) => boolean): WatchRecord[] {
  const seen = new Set<string>();
  const titles = new Map<string, WatchRecord[]>();
  const differ = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() !== b.toLowerCase();
  return records.filter((r) => {
    const keys = [r.pmid && `pmid:${r.pmid}`, r.doi && `doi:${r.doi.toLowerCase()}`, r.openalexId && `oa:${r.openalexId}`].filter((k): k is string => !!k);
    const t = r.title.length > 12 ? r.title.toLowerCase() : "";
    const prior = (t && titles.get(t)) || [];
    if (keys.some((k) => seen.has(k)) || prior.some((p) => !differ(p.pmid, r.pmid) && !differ(p.doi, r.doi) && !differ(p.openalexId, r.openalexId)) || known(r)) return false;
    keys.forEach((k) => seen.add(k));
    if (t) titles.set(t, [...prior, r]);
    return true;
  });
}

/** `(` and `)` end a Markdown link early and DOIs may contain them. */
const mdUrl = (u: string): string => u.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20");

/** The link the "Add" handler reads: PMID, then DOI, then OpenAlex id. Null when the record has none. */
export function addLink(r: WatchRecord): string | null {
  const id = r.pmid || r.doi || r.openalexId;
  return id ? mdUrl(`obsidian://refwright-add?id=${encodeURIComponent(id)}`) : null;
}

function recordLine(r: WatchRecord): string {
  const meta = [r.author, r.year, r.journal].filter((x) => x !== undefined && x !== "").join(", ");
  const add = addLink(r);
  const links = [
    r.pmid && `[PMID ${r.pmid}](https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(r.pmid)}/)`,
    r.doi && `[DOI](${mdUrl(`https://doi.org/${r.doi}`)})`,
    add && `[Add](${add})`,
  ].filter(Boolean);
  return `- ${r.retracted ? "[Retracted] " : ""}**${r.title.replace(/\s+/g, " ")}**${meta ? ` — ${meta}` : ""}${links.length ? ` · ${links.join(" · ")}` : ""}`;
}

/** One `##` section per watch: its new records, "nothing new", or the failure. */
export function watchSection(r: WatchResult): string {
  const since = r.watch.kind === "pubmed" ? `since ${r.watch.lastChecked}` : `since ${r.watch.lastChecked}, citations looked up from ${shiftDate(r.watch.lastChecked, -CITING_LOOKBACK_DAYS)}`;
  const head = `## ${r.watch.label} (${r.watch.kind === "pubmed" ? "PubMed" : "citing"}, ${since})`;
  if (r.error !== undefined) return `${head}\n\nCheck failed: ${r.error}. It will be retried next time.\n`;
  const warn = r.truncated
    ? `\n(showing ${r.truncated.shown} of ${r.truncated.total}) The rest was not fetched, so this watch keeps its start date. Narrow the query to see all of it.\n`
    : "";
  if (!r.records.length) return `${head}\n\nNothing new.\n${warn}`;
  return `${head}\n\n${r.records.map(recordLine).join("\n")}\n${warn}`;
}

/** The two lookups a check needs; the command wires the real PubMed / OpenAlex clients. */
export interface WatchDeps {
  pubmed(query: string, since: string, until: string): Promise<WatchFetch<CSLItem>>;
  citing(openalexId: string, since: string): Promise<WatchFetch<WatchRecord>>;
}

/** Run one watch. Never throws: a failure comes back as `error` so the others still run. */
export async function runWatch(w: Watch, today: string, deps: WatchDeps): Promise<WatchResult> {
  const watch = { kind: w.kind, label: w.label, lastChecked: w.lastChecked };
  try {
    if (w.kind === "pubmed") {
      if (!w.query?.trim()) throw new Error("the watch has no query");
      const f = await deps.pubmed(w.query, w.lastChecked, today);
      const all = f.items.map(recordFromItem);
      // A truncated watch keeps lastChecked, so the next check re-fetches the same newest records: skip the ones already listed.
      const seen = new Set(arr(w.seen).map(str));
      return {
        watch,
        records: all.filter((r) => !r.pmid || !seen.has(r.pmid)),
        truncated: f.truncated ? { shown: f.items.length, total: f.total } : undefined,
        fetchedIds: all.flatMap((r) => (r.pmid ? [r.pmid] : [])),
      };
    }
    if (!w.openalexId) throw new Error("the watch has no OpenAlex id");
    const f = await deps.citing(w.openalexId, shiftDate(w.lastChecked, -CITING_LOOKBACK_DAYS));
    const seen = new Set(arr(w.seen).map(str));
    return {
      watch,
      records: f.items.filter((r) => !r.openalexId || !seen.has(r.openalexId)),
      truncated: f.truncated ? { shown: f.items.length, total: f.total } : undefined,
      fetchedIds: f.items.flatMap((r) => (r.openalexId ? [r.openalexId] : [])),
    };
  } catch (e) {
    return { watch, records: [], error: e instanceof Error ? e.message : String(e) };
  }
}

/** `Watches/Digest <date>.md` content: a new note, or `existing` with the new sections appended
 *  (a second check on the same day; records already listed in that file are not repeated). */
export function digestNote(existing: string | null, date: string, results: WatchResult[]): string {
  const fresh = existing === null ? results : results.map((r) => ({ ...r, records: r.records.filter((x) => !existing.includes(recordLine(x))) }));
  const body = fresh.map(watchSection).join("\n");
  if (existing !== null) return `${existing.trimEnd()}\n\n${body}`;
  return `---\ntype: watch-digest\ndate: ${date}\n---\n\n# Literature watches ${date}\n\nRecords already in the library are left out. A paper found before may reappear on the day after the last check; add it, or ignore it.\n\n${body}`;
}
