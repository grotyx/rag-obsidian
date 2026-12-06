import { requestUrl } from "obsidian";
import { requestWithRetry } from "../util/retry";
import { CSLItem } from "../types";
import { ncbiGate } from "./ncbi";
import { decodeEntities } from "../cite/bibliography";
import { resolveWork, type OAWork } from "../graph/openalex";
import { str, rec, arr, text, optStr } from "../util/json";
import { cleanUrlDoi } from "../util/bookmarklet";

export type SourceId =
  | { kind: "doi"; value: string }
  | { kind: "pmid"; value: string }
  | { kind: "arxiv"; value: string }
  | { kind: "openalex"; value: string }
  | { kind: "unknown"; value: string };

/** Strip trailing sentence punctuation from a matched DOI (reference-list pastes like
 * "10.1038/xxx."), but keep a trailing ')' that balances an unmatched '(' (legacy SICI DOIs). */
export function cleanDoi(doi: string): string {
  let d = doi.replace(/[.,;:)\]]+$/, "");
  const open = (d.match(/\(/g) || []).length;
  const close = (d.match(/\)/g) || []).length;
  if (open > close && doi[d.length] === ")") d += ")";
  return d;
}

/** Detect identifier type from a raw string (DOI, PMID, arXiv ID, or URL). */
export function detectId(raw: string): SourceId {
  const s = raw.trim();

  // arXiv (explicit prefix or arxiv.org URL)
  if (/^arxiv:/i.test(s) || /arxiv\.org\/(abs|pdf|html)\//i.test(s)) {
    const m = s.match(/(\d{4}\.\d{4,5})(v\d+)?/);
    if (m) return { kind: "arxiv", value: m[1] };
  }
  if (/^\d{4}\.\d{4,5}(v\d+)?$/.test(s)) {
    return { kind: "arxiv", value: s.replace(/v\d+$/, "") };
  }

  // OpenAlex work id, bare or as the URL the Related pane opens
  const oa = s.match(/^(?:https?:\/\/(?:www\.)?openalex\.org\/(?:works\/)?)?(W\d+)\/?$/i);
  if (oa) return { kind: "openalex", value: oa[1].toUpperCase() };

  // PubMed article URL
  const pm = s.match(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/i);
  if (pm) return { kind: "pmid", value: pm[1] };

  // DOI (also matches DOIs embedded in URLs)
  const doi = s.match(/10\.\d{4,9}\/[-._;()/:A-Z0-9]+/i);
  if (doi) {
    // A page URL's route / `.pdf` is not part of the DOI; a DOI typed directly (or a doi.org link) is kept whole.
    const fromPage = /^https?:\/\//i.test(s) && !/^https?:\/\/(?:dx\.)?doi\.org\//i.test(s);
    return { kind: "doi", value: fromPage ? cleanUrlDoi(cleanDoi(doi[0])) : cleanDoi(doi[0]) };
  }

  // PMID
  if (/^pmid:?\s*\d+$/i.test(s)) return { kind: "pmid", value: s.replace(/\D/g, "") };
  if (/^\d{1,9}$/.test(s)) return { kind: "pmid", value: s };

  return { kind: "unknown", value: s };
}

export async function fetchMetadata(id: SourceId, pubmedApiKey = "", mailto = ""): Promise<CSLItem> {
  switch (id.kind) {
    case "doi":
      return fetchCrossref(id.value, mailto);
    case "pmid":
      return fetchPubMed(id.value, pubmedApiKey);
    case "arxiv":
      return fetchArxiv(id.value);
    case "openalex": {
      // OpenAlex is a resolver, not a metadata source: get the DOI/PMID and fetch from there.
      const w = await resolveWork({ type: "article-journal", openalex_id: id.value }, mailto);
      if (!w) throw new Error(`OpenAlex work not found: ${id.value}`);
      return itemFromWork(w, pubmedApiKey, mailto);
    }
    default:
      throw new Error(`Unrecognized identifier: ${id.value}`);
  }
}

/** An OpenAlex work → a CSLItem: fetched from its DOI / PMID when it has one, else just the title.
 *  Either way the item keeps `openalex_id` and `cited_by_count`, so the citation graph needs no second lookup. */
export async function itemFromWork(w: OAWork, pubmedApiKey = "", mailto = ""): Promise<CSLItem> {
  const sub = detectId(w.doi || w.pmid || "");
  const base: CSLItem = sub.kind === "unknown"
    ? { type: "article-journal", title: w.title }
    : await fetchMetadata(sub, pubmedApiKey, mailto);
  return { ...base, openalex_id: w.openalexId, cited_by_count: w.citedByCount };
}

/** Decode entities, then strip real markup (`<i>`, `</sup>`, `<jats:p>`, `<scp>`, `<mi>`,
 *  `<ext-link ext-link-type="uri">`…) — but not a bare comparator pair like "aged <65 and >80" or
 *  "grade <II and >IV": the old `<[^>]+>` ate everything between them. A tag is a name followed
 *  directly by `>`/`/>` or by `attr="value"` pairs; comparator text has neither. */
function stripTags(s: string | undefined): string {
  if (!s) return "";
  return decodeEntities(s)
    .replace(/<\/?[A-Za-z][\w.:-]*(?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*\/?>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function clean(item: CSLItem): CSLItem {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out as CSLItem;
}

const CROSSREF_TYPE: Record<string, string> = {
  "journal-article": "article-journal",
  "proceedings-article": "paper-conference",
  "book": "book",
  "book-chapter": "chapter",
  "posted-content": "article",
  "dissertation": "thesis",
  "report": "report",
  "dataset": "dataset",
};

async function fetchCrossref(doi: string, mailto = ""): Promise<CSLItem> {
  // `mailto` puts the request in Crossref's polite pool; without it a batch of 15 parallel lookups
  // is anonymous and the first 429 would end the paper. 429/5xx are retried with backoff.
  const res = await requestWithRetry({
    url: `https://api.crossref.org/works/${encodeURIComponent(doi)}${mailto.trim() ? `?mailto=${encodeURIComponent(mailto.trim())}` : ""}`,
    headers: { Accept: "application/json" },
    throw: false,
  });
  if (res.status >= 400) throw new Error(res.status === 404 ? "DOI not found in Crossref" : `Crossref returned ${res.status}`);
  const json: unknown = res.json;
  const msgRaw = rec(json).message;
  if (msgRaw === undefined || msgRaw === null) throw new Error("Crossref returned no data");
  const m = rec(msgRaw);

  const titleRaw = m.title;
  const ctRaw = m["container-title"];
  const sctRaw = m["short-container-title"];
  const issuedDateParts = rec(m.issued)["date-parts"];

  const item: CSLItem = {
    type: (typeof m.type === "string" ? CROSSREF_TYPE[m.type] : undefined) || "article-journal",
    title: stripTags(str(Array.isArray(titleRaw) ? titleRaw[0] : titleRaw)), // <i> markup, newlines
    author: arr(m.author).map((a) => {
      const ar = rec(a);
      return { family: optStr(ar.family), given: optStr(ar.given), literal: optStr(ar.name) };
    }),
    "container-title": str(Array.isArray(ctRaw) ? ctRaw[0] : ctRaw),
    "container-title-short": str(Array.isArray(sctRaw) ? sctRaw[0] : sctRaw),
    volume: text(m.volume),
    issue: text(m.issue),
    page: text(m.page),
    DOI: str(m.DOI),
    URL: str(m.URL),
    publisher: str(m.publisher),
    issued: Array.isArray(issuedDateParts) ? { "date-parts": issuedDateParts as number[][] } : undefined,
    abstract: stripTags(optStr(m.abstract)),
  };
  return clean(item);
}

/** Parse one PubMed esummary record (`result[uid]` from esummary.fcgi) into a CSLItem plus its
 *  PMC id. Shared by the add-by-PMID path (`fetchPubMed` below) and PubMed search
 *  (`searchPubmedPage` in pubmedSearch.ts), which used to duplicate — and drift on — this
 *  mapping. Deliberate choices where the two had diverged:
 *  - title: strip HTML tags (PubMed titles can carry <i>/<sup>) AND collapse whitespace — the
 *    add-by-PMID behavior; search skipped tag-stripping.
 *  - PMCID: always set on the item (a real CSL variable) — matches add-by-PMID; search only
 *    handed back `pmc` alongside the item, which every caller (PubmedSearchModal, mcp/service.ts,
 *    commands/backfill.ts) already treats as equivalent or falls back to, so adding it here is a
 *    no-op for them, not a new divergence.
 *  - doi/pmc articleid: take the FIRST match (what search did, and what PubMed lists as primary),
 *    not the last.
 *  - empty volume/issue/page: map "" to undefined (what search did) — callers that don't run the
 *    result through `clean()` (search hits) need it mapped directly, not left for a cleanup pass
 *    that may not happen.
 *  Returns null for a missing or error esummary record. */
export function esummaryToItem(uid: string, record: unknown): { item: CSLItem; pmc: string } | null {
  if (record === undefined || record === null) return null;
  const r = rec(record);
  if (r.error) return null;

  const authors = arr(r.authors)
    .filter((a) => {
      const ar = rec(a);
      return !ar.authtype || ar.authtype === "Author";
    })
    .map((a) => splitName(str(rec(a).name)));

  let doi = "";
  let pmc = "";
  for (const aidRaw of arr(r.articleids)) {
    const aid = rec(aidRaw);
    if (!doi && aid.idtype === "doi") doi = str(aid.value);
    if (!pmc && aid.idtype === "pmc") pmc = str(aid.value);
  }

  const item: CSLItem = {
    type: "article-journal",
    title: stripTags(optStr(r.title)),
    author: authors,
    "container-title": str(r.fulljournalname) || str(r.source),
    "container-title-short": str(r.source) || undefined,
    volume: text(r.volume) || undefined,
    issue: text(r.issue) || undefined,
    page: text(r.pages) || undefined,
    PMID: uid,
    PMCID: pmc || undefined,
    DOI: doi || undefined,
    issued: parsePubDate(optStr(r.pubdate)),
  };

  return { item, pmc };
}

async function fetchPubMed(pmid: string, apiKey: string): Promise<CSLItem> {
  const key = apiKey ? `&api_key=${encodeURIComponent(apiKey)}` : "";
  await ncbiGate(!!apiKey);
  const sum = await requestUrl({
    url: `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${pmid}&retmode=json${key}`,
    throw: false,
  });
  if (sum.status >= 400) throw new Error(`PubMed request failed (HTTP ${sum.status})`);
  const sumJson: unknown = sum.json;
  const rRaw = rec(rec(sumJson).result)[pmid];
  const parsed = esummaryToItem(pmid, rRaw);
  if (!parsed) throw new Error(`PubMed returned no data for ${pmid}`);
  const item = parsed.item;

  // abstract via efetch (best-effort) — retmode=xml so we get the real abstract,
  // not the full formatted citation (journal/authors/affiliations/DOI footer)
  try {
    await ncbiGate(!!apiKey);
    const ab = await requestUrl({
      url: `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=${pmid}&rettype=abstract&retmode=xml${key}`,
      throw: false,
    });
    let abstract = ab.status < 400 && ab.text ? extractAbstractXml(ab.text) : "";
    // An article that parsed with no <AbstractText> (editorial, letter, erratum) has no abstract: the
    // text fallback would store its citation header and affiliations as one.
    const parsedArticle = ab.status < 400 && /<Pubmed(?:Book)?Article[\s>]/.test(ab.text || "");
    if (!abstract && !parsedArticle) {
      // the XML request failed or was not an article: fall back to the plain-text fetch
      await ncbiGate(!!apiKey);
      const txt = await requestUrl({
        url: `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=${pmid}&rettype=abstract&retmode=text${key}`,
        throw: false,
      });
      abstract = txt.status < 400 ? (txt.text || "").replace(/\s+/g, " ").trim() : "";
    }
    if (abstract) item.abstract = abstract.slice(0, 5000);
  } catch {
    /* abstract is optional */
  }

  return clean(item);
}

/** Pull the abstract out of a PubMed efetch XML response: concatenate all
 * <AbstractText> sections, prefixing "LABEL: " when a Label attribute exists. */
export function extractAbstractXml(xml: string): string {
  const parts: string[] = [];
  // a translated <OtherAbstract> has its own <AbstractText>s — not part of the abstract
  xml = xml.replace(/<OtherAbstract\b[\s\S]*?<\/OtherAbstract>/gi, "");
  const re = /<AbstractText([^>]*)>([\s\S]*?)<\/AbstractText>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const label = m[1].match(/\bLabel="([^"]*)"/i)?.[1];
    const text = stripTags(m[2]); // decodes entities internally now
    if (!text) continue;
    parts.push(label ? `${label}: ${text}` : text);
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** PubMed "Family Initials" → CSL name parts (shared with pubmedSearch.ts). */
export function splitName(name: string): { family?: string; given?: string } {
  const parts = (name || "").trim().split(/\s+/);
  if (parts.length < 2) return { family: name };
  const given = parts.pop() as string;
  return { family: parts.join(" "), given };
}

const MONTHS: Record<string, number> = {
  Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
  Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
};

/** PubMed pubdate ("2020 Mar 15", "2020 Mar", "2020") → CSL date-parts (shared with pubmedSearch.ts). */
export function parsePubDate(pubdate: string | undefined): { "date-parts": number[][] } | undefined {
  if (!pubdate) return undefined;
  const m = pubdate.match(/(\d{4})(?:\s+([A-Za-z]{3}))?(?:\s+(\d{1,2}))?/);
  if (!m) return undefined;
  const dp = [parseInt(m[1], 10)];
  if (m[2] && MONTHS[m[2]]) dp.push(MONTHS[m[2]]);
  if (m[3] && dp.length === 2) dp.push(parseInt(m[3], 10));
  return { "date-parts": [dp] };
}

async function fetchArxiv(arxivId: string): Promise<CSLItem> {
  const res = await requestUrl({
    url: `https://export.arxiv.org/api/query?id_list=${arxivId}`,
  });
  const xml = new DOMParser().parseFromString(res.text, "text/xml");
  const entry = xml.querySelector("entry");
  if (!entry) throw new Error("arXiv returned no data");

  const text = (sel: string) => entry.querySelector(sel)?.textContent?.trim() || "";
  const title = text("title").replace(/\s+/g, " ");
  const summary = text("summary").replace(/\s+/g, " ");
  const published = text("published");
  const year = published ? parseInt(published.slice(0, 4), 10) : undefined;
  const authors = Array.from(entry.querySelectorAll("author > name")).map((n) =>
    splitName(n.textContent || "")
  );

  let doi = "";
  const doiEls = entry.getElementsByTagName("arxiv:doi");
  if (doiEls.length) doi = doiEls[0].textContent?.trim() || "";

  const item: CSLItem = {
    type: "article",
    title,
    author: authors,
    abstract: summary,
    URL: `https://arxiv.org/abs/${arxivId}`,
    "container-title": "arXiv",
    number: arxivId,
    DOI: doi || undefined,
    issued: year ? { "date-parts": [[year]] } : undefined,
    keyword: ["preprint", "arxiv"],
  };
  return clean(item);
}
