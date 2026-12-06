/** Browser bookmarklet for one-click capture: finds the paper's identifier on the current page and
 *  opens `obsidian://refwright-add?id=…`. `cleanUrlDoi` and `findPaperId` are serialized into the
 *  bookmarklet with `toString()`, so they must stay self-contained (findPaperId may call only cleanUrlDoi):
 *  no other outer references, no inner functions, no comments. */

interface MetaLike { content?: string }
interface DocLike { querySelectorAll(sel: string): ArrayLike<MetaLike> }
interface LocLike { href: string }

/** A DOI read off a page URL: drop the publisher's route (`/full`, `/epdf`, ...) and a trailing `.pdf`.
 *  Only for URL-derived candidates, never a DOI typed directly (a registered DOI may end in `.pdf`).
 *  Serialized into the bookmarklet by name like `findPaperId`: self-contained, no comments in the body. */
export function cleanUrlDoi(d: string): string {
  return d.replace(/(\/(?:full|abstract|epdf|pdf|fulltext|html))+$/i, "").replace(/(\.full)?\.pdf$/i, "");
}

export function findPaperId(doc: DocLike, loc: LocLike): string | null {
  const doiRe = /10\.\d{4,9}\/[^\s"'<>?#]+/;
  const names = ["citation_pmid", "citation_arxiv_id", "citation_doi", "prism.doi", "dc.identifier"];
  for (let i = 0; i < names.length; i++) {
    const els = doc.querySelectorAll('meta[name="' + names[i] + '" i]');
    for (let j = 0; j < els.length; j++) {
      const v = (els[j].content || "").trim();
      if (!v) continue;
      if (names[i] === "citation_pmid") {
        if (/^\d{1,9}$/.test(v)) return "pmid:" + v;
      } else if (names[i] === "citation_arxiv_id") {
        const a = v.match(/\d{4}\.\d{4,5}/);
        if (a) return "arxiv:" + a[0];
      } else {
        const m = v.match(doiRe);
        if (m) return m[0];
      }
    }
  }
  const bare = loc.href.replace(/[?#].*$/, "");
  let href = bare;
  try {
    href = decodeURIComponent(bare);
  } catch {
    href = bare;
  }
  const pm = href.match(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d{1,9})/i);
  if (pm) return "pmid:" + pm[1];
  const ax = href.match(/arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})/i);
  if (ax) return "arxiv:" + ax[1];
  const doi = href.match(doiRe);
  if (!doi) return null;
  return cleanUrlDoi(doi[0]);
}

/** The `javascript:` URL to drag into the bookmarks bar. No `%` and no newlines in the body. */
export function bookmarkletUrl(): string {
  const flat = (fn: (...a: never[]) => unknown) => fn.toString().replace(/\s*\n\s*/g, " ");
  return (
    "javascript:(function(){" + flat(cleanUrlDoi) + ";var f=" + flat(findPaperId) + ";var id=f(document,location);" +
    "if(id){location.href='obsidian://refwright-add?id='+encodeURIComponent(id)}" +
    "else{alert('No DOI/PMID found on this page')}})()"
  );
}
