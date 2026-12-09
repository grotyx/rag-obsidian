import { requestUrl } from "obsidian";
import { keywordsToTags } from "../data/reference";
import { esummaryToItem, parsePubDate } from "./metadata";
import { CSLItem } from "../types";
import { ncbiGate } from "./ncbi";
import { decodeEntities } from "../cite/bibliography";
import { requestWithRetry } from "../util/retry";
import { parseMeshList } from "./summarize";
import { str, rec, arr, numLike, optStr } from "../util/json";

/** One PubMed search hit: parsed CSL metadata plus identifiers for follow-up fetches. */
export interface PubmedHit {
  pmid: string;
  pmc: string; // "PMC1234567" when the article is in PubMed Central, else ""
  item: CSLItem;
  /** esummary `pubdate` as PubMed gives it — the journal issue date (what `item.issued` holds), which for a
   *  print issue can lie months after the online publication. */
  issueDate?: string;
  /** esummary `epubdate`: published online. */
  epubDate?: string;
  /** Set when the issue date is still in the future, so an agent does not take the record for a fabricated one. */
  dateNote?: string;
}

/** "issue date; published online <epub>" when `issueDate` is after `today` (missing month/day count as the
 *  first), else undefined. The metadata itself is never changed. */
export function futureIssueNote(issueDate: string | undefined, epubDate: string | undefined, today: Date): string | undefined {
  const dp = parsePubDate(issueDate)?.["date-parts"][0];
  if (!dp) return undefined;
  const issue = Date.UTC(dp[0], (dp[1] ?? 1) - 1, dp[2] ?? 1);
  const now = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  if (issue <= now) return undefined;
  return epubDate ? `${issueDate} is the journal issue date; published online ${epubDate}` : `${issueDate} is the journal issue date (not yet reached)`;
}

export interface PubmedSearchOpts {
  n?: number;
  from?: string; // YYYY
  to?: string; // YYYY
  start?: number; // esearch retstart: 0-based offset of the first hit (paging)
  sort?: "relevance" | "pub_date"; // pub_date = newest first
  since?: string; // YYYY-MM-DD: only records entered into PubMed (Entrez date) from this day on
  until?: string; // YYYY-MM-DD, with `since`; defaults to the far future
  apiKey?: string;
  email?: string;
}

const EUTILS = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";

function auth(apiKey?: string, email?: string): string {
  const p: string[] = [];
  if (apiKey) p.push(`api_key=${encodeURIComponent(apiKey)}`);
  if (email) p.push(`email=${encodeURIComponent(email)}`, "tool=rag-obsidian");
  return p.length ? "&" + p.join("&") : "";
}

/** The esearch URL: page (`n` hits from `start`), sort and the publication-year filter. */
export function esearchUrl(query: string, opts: PubmedSearchOpts & { n: number }): string {
  let url = `${EUTILS}/esearch.fcgi?db=pubmed&retmode=json&sort=${opts.sort ?? "relevance"}&retmax=${opts.n}` +
    `&term=${encodeURIComponent(query)}${auth(opts.apiKey, opts.email)}`;
  if (opts.start) url += `&retstart=${opts.start}`;
  // esearch ignores the date filter unless BOTH bounds are present, so an open end gets a sentinel.
  if (opts.since) url += `&datetype=edat&mindate=${opts.since.replace(/-/g, "/")}&maxdate=${(opts.until ?? "3000-01-01").replace(/-/g, "/")}`;
  else if (opts.from || opts.to) url += `&mindate=${opts.from || "1000"}&maxdate=${opts.to || "3000"}&datetype=pdat`;
  return url;
}

/** Tag each hit with whether the library already has that work (`isKnown` is the library's
 *  cached duplicate lookup — DOI / PMID / title — so this never scans the vault itself). */
export function markInLibrary(hits: PubmedHit[], isKnown: (item: CSLItem) => boolean): (PubmedHit & { inLibrary: boolean })[] {
  return hits.map((h) => ({ ...h, inLibrary: isKnown(h.item) }));
}

/** Parse a year box: a 4-digit year or nothing (anything else is ignored, not sent to NCBI). */
export function parseYear(v: string): string | undefined {
  const t = v.trim();
  return /^\d{4}$/.test(t) ? t : undefined;
}

/** esearch -> PMIDs -> esummary -> parsed CSL metadata (+ PMC id when present), alongside
 *  esearch's total match count so a caller can tell a capped page from the whole result set. */
export async function searchPubmedPage(query: string, opts: PubmedSearchOpts = {}): Promise<{ hits: PubmedHit[]; total: number }> {
  const n = opts.n ?? 8;
  const a = auth(opts.apiKey, opts.email);

  const url = esearchUrl(query, { ...opts, n });

  await ncbiGate(!!opts.apiKey);
  const sr = await requestUrl({ url });
  const srJson: unknown = sr.json;
  const esearchresult = rec(srJson).esearchresult;
  const pmids = arr(rec(esearchresult).idlist).map((v) => str(v));
  const total = numLike(rec(esearchresult).count) ?? 0;
  if (!pmids.length) return { hits: [], total };

  await ncbiGate(!!opts.apiKey);
  const sum = await requestUrl({
    url: `${EUTILS}/esummary.fcgi?db=pubmed&retmode=json&id=${pmids.join(",")}${a}`,
  });
  const sumJson: unknown = sum.json;
  const result = rec(rec(sumJson).result);
  const uidsField = result.uids;
  const uids = uidsField === undefined || uidsField === null ? pmids : arr(uidsField).map((v) => str(v));

  const hits: PubmedHit[] = [];
  for (const uid of uids) {
    const parsed = esummaryToItem(uid, result[uid]);
    if (!parsed) continue;
    const r = rec(result[uid]);
    const issueDate = optStr(r.pubdate) || undefined;
    const epubDate = optStr(r.epubdate) || undefined;
    const dateNote = futureIssueNote(issueDate, epubDate, new Date());
    hits.push({ pmid: uid, pmc: parsed.pmc, item: parsed.item, issueDate, epubDate, ...(dateNote ? { dateNote } : {}) });
  }
  return { hits, total };
}

/** Thin wrapper over `searchPubmedPage` for callers that only need the hits (the PubMed search
 *  modal, tests) — kept so the total-count plumbing doesn't ripple past the MCP tool that needs it. */
export async function searchPubmed(query: string, opts: PubmedSearchOpts = {}): Promise<PubmedHit[]> {
  return (await searchPubmedPage(query, opts)).hits;
}

export interface PubmedRecord {
  abstract: string; // <AbstractText> sections joined (labels kept)
  descriptors: string[]; // assigned NLM MeSH headings (empty when not yet indexed — keeps the LLM MeSH fallback alive)
  keywords: string[]; // author-supplied keywords
  pmc: string; // "PMC…" when a full text exists, else "" — the note only stores the PMID
}

/** One efetch per PMID: abstract, MeSH descriptors and author keywords all come from the same XML. */
export async function fetchPubmedRecord(pmid: string, apiKey?: string, email?: string): Promise<PubmedRecord> {
  const a = auth(apiKey, email);
  try {
    await ncbiGate(!!apiKey);
    const res = await requestUrl({
      url: `${EUTILS}/efetch.fcgi?db=pubmed&id=${pmid}&rettype=abstract&retmode=xml${a}`,
    });
    const doc = new DOMParser().parseFromString(res.text, "text/xml");
    const texts = (sel: string) =>
      Array.from(doc.querySelectorAll(sel))
        .map((n) => (n.textContent || "").replace(/\s+/g, " ").trim())
        .filter(Boolean);
    const abstract = Array.from(doc.querySelectorAll("Abstract > AbstractText"))
      .map((n) => {
        const label = n.getAttribute("Label");
        const t = (n.textContent || "").replace(/\s+/g, " ").trim();
        return t && label ? `${label}: ${t}` : t;
      })
      .filter(Boolean)
      .join("\n\n");
    // Scoped to the article's own id list, a direct child of PubmedData — efetch's XML also
    // carries each *cited reference*'s ArticleIdList inside PubmedData > ReferenceList > Reference,
    // and an unscoped `querySelectorAll("ArticleId")` picks up the first pmc id anywhere in
    // document order, including a reference's. An article with no PMC of its own but whose
    // first-listed reference happens to have one would silently return that reference's full
    // text as if it were the article's — confirmed live (PMID 39261320, no PMC, first reference
    // with one is PMC9002063 — a different paper entirely — and that's exactly what came back).
    const pmc =
      Array.from(doc.querySelectorAll("PubmedData > ArticleIdList > ArticleId"))
        .find((n) => n.getAttribute("IdType") === "pmc")
        ?.textContent?.trim() || "";
    return {
      abstract,
      descriptors: texts("MeshHeading > DescriptorName"),
      keywords: texts("KeywordList > Keyword"),
      pmc,
    };
  } catch {
    return { abstract: "", descriptors: [], keywords: [], pmc: "" };
  }
}

async function meshLookup(term: string, a: string, hasKey: boolean): Promise<string | null> {
  // Exact MeSH-heading match ONLY. A free-text fallback snaps ambiguous fragments to the
  // wrong descriptor (e.g. "percutaneous" → "Percutaneous Coronary Intervention"), so when a
  // term isn't a real heading we keep it verbatim instead of guessing.
  await ncbiGate(hasKey);
  const sr = await requestUrl({
    url: `${EUTILS}/esearch.fcgi?db=mesh&retmode=json&term=${encodeURIComponent(`${term}[MeSH Terms]`)}${a}`,
  });
  // A 429 must surface as an error, not as "no such heading": the caller only caches verdicts.
  if (sr.status >= 400) throw new Error(`MeSH lookup failed (HTTP ${sr.status})`);
  const srJson: unknown = sr.json;
  const id = str(arr(rec(rec(srJson).esearchresult).idlist)[0]);
  if (!id) return null;
  await ncbiGate(hasKey);
  const su = await requestUrl({ url: `${EUTILS}/esummary.fcgi?db=mesh&id=${id}&retmode=json${a}` });
  if (su.status >= 400) throw new Error(`MeSH lookup failed (HTTP ${su.status})`);
  const suJson: unknown = su.json;
  const entry = rec(rec(rec(suJson).result)[id]);
  return str(arr(entry.ds_meshterms)[0]) || null;
}

/** Snap LLM-suggested terms to official NLM MeSH Descriptor names; keep non-MeSH terms as-is. */
/** Headings repeat constantly across a batch — the same "Lumbar Vertebrae" for every paper in a
 *  spine search — and each miss costs two gated round-trips, so remember what NLM answered. */
const meshCache = new Map<string, string | null>();

async function canonicalizeMeshTerms(
  terms: string[],
  apiKey?: string,
  email?: string,
  opts: { dropUnmatched?: boolean; splitFallback?: boolean; unverified?: string[] } = {}
): Promise<string[]> {
  const a = auth(apiKey, email);
  const hasKey = !!apiKey;
  // null = NLM answered "not a heading"; undefined = we could not ask (429, offline). Only a
  // real verdict is cached — a transient failure must not strip tags for the rest of the session.
  const lookup = async (term: string): Promise<string | null | undefined> => {
    const key = term.toLowerCase();
    const cached = meshCache.get(key);
    if (cached !== undefined) return cached;
    try {
      const hit = await meshLookup(term, a, hasKey);
      meshCache.set(key, hit);
      return hit;
    } catch {
      return undefined;
    }
  };

  const out: string[] = [];
  for (const raw of terms) {
    const term = raw.trim();
    if (!term) continue;
    const hit = await lookup(term);
    if (hit) {
      out.push(hit);
      continue;
    }
    if (hit === undefined) {
      // Unverifiable, not unknown: keep the term whole as a tag rather than drop it, and report
      // it so the caller never records it as a canonical heading. Not splitting keeps an inverted
      // heading ("Decompression, Surgical") intact for the verified split on a later run.
      out.push(term);
      opts.unverified?.push(term);
      continue;
    }
    // The line was not a heading on its own. It may still be a comma-separated list from a model
    // that ignored "one per line" — but it may equally be an inverted heading the database simply
    // does not carry, so let the database decide each piece rather than assuming either shape.
    if (opts.splitFallback && term.includes(",")) {
      let matched = false;
      const pieces = term.split(",").map((p) => p.trim()).filter(Boolean);
      for (let i = 0; i < pieces.length; i++) {
        // "A, B" first: an inverted heading ("Decompression, Surgical") splits into two pieces,
        // and "Surgical" alone is a heading too, so taking singles first would mis-split it.
        const pairHit = i + 1 < pieces.length ? await lookup(`${pieces[i]}, ${pieces[i + 1]}`) : null;
        if (pairHit) {
          out.push(pairHit);
          matched = true;
          i++;
          continue;
        }
        const pieceHit = await lookup(pieces[i]);
        if (pieceHit) {
          out.push(pieceHit);
          matched = true;
        }
      }
      if (matched) continue;
    }
    // Model-suggested terms are dropped when the database does not know them; PubMed's own
    // descriptors are never routed through here, so nothing authoritative is lost.
    if (!opts.dropUnmatched) out.push(term);
  }
  return out;
}

/** Row break marker for `tablesToText`: survives the whitespace collapse of the body text, then
 *  becomes a newline. A private-use character, so it cannot collide with article text. */
const ROW = "\uE000";

/** Replace each JATS `<table-wrap>` with plain text in reading order: label + caption, then one
 *  line per row, cells joined with " | ". Tables are where arm-level counts live, so a "complete
 *  article body" without them can miss the one number a summary needs. Pure; the XML is NCBI's
 *  efetch output, so a regex over its fixed element names is enough. */
export function tablesToText(xml: string): string {
  const plain = (frag: string | undefined): string =>
    decodeEntities((frag ?? "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  // The result is parsed as XML again: decoded `<` / `&` ("p<0.05") must go back to entities.
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return xml.replace(/<table-wrap\b[\s\S]*?<\/table-wrap>/g, (block) => {
    const head = [plain(/<label>([\s\S]*?)<\/label>/.exec(block)?.[1]), plain(/<caption>([\s\S]*?)<\/caption>/.exec(block)?.[1])]
      .filter(Boolean)
      .join(" ");
    const rows = [...block.matchAll(/<tr\b[\s\S]*?<\/tr>/g)]
      .map((tr) => [...tr[0].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/g)].map((c) => plain(c[1])).join(" | "))
      .filter((r) => r.replace(/[ |]/g, "") !== "");
    const parts = [head, ...rows].filter(Boolean);
    return parts.length ? esc(`${ROW}${parts.join(ROW)}${ROW}`) : "";
  });
}

/** efetch a PubMed Central full-text body (open-access articles only). Returns "" only when PMC
 *  answered with nothing usable (a stub record); a request that FAILED (HTTP error, offline) throws,
 *  so a caller never reports an open-access paper as "not open access" because NCBI was busy. */
export async function fetchPmcFullText(pmc: string, apiKey?: string, email?: string): Promise<string> {
  const a = auth(apiKey, email);
  const numeric = String(pmc).replace(/^PMC/i, "");
  await ncbiGate(!!apiKey);
  const res = await requestWithRetry(
    { url: `${EUTILS}/efetch.fcgi?db=pmc&id=${numeric}&retmode=xml${a}`, throw: false },
    requestUrl,
    new Set([429])
  );
  if (res.status >= 400) throw new Error(`PMC full text request failed (HTTP ${res.status})`);
  try {
    const doc = new DOMParser().parseFromString(tablesToText(res.text), "text/xml");
    doc.querySelectorAll("ref-list, fig").forEach((n) => n.remove());
    const body = doc.querySelector("body");
    const text = (body?.textContent || "")
      .replace(/\s+/g, " ")
      .replace(new RegExp(` ?${ROW} ?`, "g"), "\n")
      .trim();
    return text.length > 400 ? text : ""; // PMC sometimes returns only a stub record
  } catch {
    return ""; // unparseable body: nothing usable, but the request itself worked
  }
}

/** Source label for a summary that had to fall back to the abstract because the PMC request failed. */
export const PMC_FAILED_LABEL = "PubMed abstract (PMC full text could not be fetched — abstract only)";

/** A note should carry enough topic tags for the graph view to cluster it. PubMed's own MeSH
 *  is authoritative but thin (or absent) on recent papers, so the summary's MeSH suggestions
 *  top it up — snapped to official NLM headings first, never invented. */
export const MIN_TAGS = 5;

/** Build a note's tags: real MeSH headings first, topped up from the summary's MeSH line when
 *  PubMed has fewer than `MIN_TAGS`, with author keywords appended last. */
export async function buildTags(opts: {
  descriptors: string[];
  keywords: string[];
  meshFromSummary?: string;
  apiKey?: string;
  email?: string;
}): Promise<string[]> {
  return (await buildTagsWithMesh(opts)).tags;
}

/** Same as `buildTags`, but also hands back the canonical headings that survived the tag pass —
 *  the note stores them (`mesh_terms`) so a later backfill need not re-ask the model for them. */
export async function buildTagsWithMesh(opts: {
  descriptors: string[];
  keywords: string[];
  meshFromSummary?: string;
  apiKey?: string;
  email?: string;
}): Promise<{ tags: string[]; mesh: string[] }> {
  // Count what actually lands on the note: keywordsToTags drops blanket headings such as
  // "Humans", so five descriptors can still leave four tags.
  const tags = keywordsToTags([...opts.descriptors, ...opts.keywords]);
  if (tags.length >= MIN_TAGS || !opts.meshFromSummary) return { tags, mesh: [] };

  // Parse here, not at the call site, so every caller is covered — and verify each candidate
  // against the MeSH database rather than pattern-matching prose: a heading the database does
  // not recognise is dropped, so a chatty reply cannot reach the note's frontmatter.
  const suggested = parseMeshList(opts.meshFromSummary);
  if (!suggested.length) return { tags, mesh: [] };
  const unverified: string[] = [];
  const canon = await canonicalizeMeshTerms(suggested, opts.apiKey, opts.email, {
    dropUnmatched: true,
    splitFallback: true,
    unverified,
  });
  const all = keywordsToTags([...opts.descriptors, ...canon, ...opts.keywords]);
  // Only the headings that actually reached the note: a blanket term such as "Humans" is
  // dropped by keywordsToTags, and storing it would re-suggest a tag that never lands. A term
  // NLM could not be asked about stays a tag but is not a heading — `mesh_terms` is what the
  // fill-gaps command trusts without re-checking.
  const mesh = canon.filter((m) => {
    if (unverified.includes(m)) return false;
    const [slug] = keywordsToTags([m]);
    return !!slug && all.includes(slug);
  });
  return { tags: all, mesh };
}
