/* PDF text extraction. The pinned pdfjs main/worker modules are bundled so the plugin never
 * executes downloaded JavaScript. The loader remains injectable for tests. */
/*! pdfjs-dist 4.6.82, Copyright 2024 Mozilla Foundation, Apache-2.0
 * https://www.apache.org/licenses/LICENSE-2.0 */

// @ts-expect-error pdfjs-dist does not expose declarations for its browser bundle subpaths.
import * as bundledPdfjs from "pdfjs-dist/build/pdf.mjs";
import "pdfjs-dist/build/pdf.worker.mjs";

import { cleanDoi } from "./metadata";
import { STASH_MAX_CHARS } from "./pdfStash";
import { num, rec, str, isNumberArray } from "../util/json";

/** The pdfjs types below describe only the fields this file actually reads off the library's
 *  (untyped) return values — not the full pdfjs API. */
interface PdfTextContent {
  items: unknown[];
}

interface PdfAnnotation {
  subtype?: unknown;
  quadPoints?: unknown;
  rect?: unknown;
  contentsObj?: unknown;
  contents?: unknown;
}

interface PdfPage {
  getTextContent(): Promise<PdfTextContent>;
  getAnnotations(): Promise<unknown[]>;
}

interface PdfDocument {
  numPages: unknown;
  getPage(n: number): Promise<PdfPage>;
}

export type PdfjsLike = {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument: (opts: { data: Uint8Array; isEvalSupported: boolean }) => {
    promise: Promise<PdfDocument>;
    destroy?: () => Promise<void>;
  };
};

let _pdfjs: PdfjsLike | null = null;
let _loader: () => Promise<PdfjsLike> = async () => bundledPdfjs as PdfjsLike;

/** Override the pdfjs loader (used by tests to inject the local Node build). */
export function setPdfjsLoader(fn: () => Promise<PdfjsLike>): void {
  _loader = fn;
  _pdfjs = null;
}

async function getPdfjs(): Promise<PdfjsLike> {
  if (!_pdfjs) _pdfjs = await _loader();
  return _pdfjs;
}

/** A malformed PDF can leave pdfjs waiting forever; past this the file counts as failed. */
export const PDF_EXTRACT_TIMEOUT_MS = 120_000;

interface PdfOpts {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Open `data`, run `work` on the document, and always destroy the loading task (and its worker)
 *  afterwards. Rejects after `timeoutMs`, or as soon as `signal` aborts, so one stuck file can't
 *  hold a batch (or its cancel button) open forever. */
async function withPdf<T>(data: ArrayBuffer, opts: PdfOpts, work: (doc: PdfDocument) => Promise<T>): Promise<T> {
  const pdfjs = await getPdfjs();
  const task = pdfjs.getDocument({ data: new Uint8Array(data), isEvalSupported: false });
  let timer = 0;
  let onAbort = (): void => {};
  const stop = new Promise<never>((_, reject) => {
    const fail = (why: string) => reject(new Error(why));
    if (opts.signal?.aborted) return fail("Cancelled");
    onAbort = () => fail("Cancelled");
    opts.signal?.addEventListener("abort", onAbort);
    const ms = opts.timeoutMs ?? PDF_EXTRACT_TIMEOUT_MS;
    timer = window.setTimeout(() => fail(`PDF text extraction timed out after ${Math.round(ms / 1000)}s`), ms);
  });
  try {
    return await Promise.race([task.promise.then(work), stop]);
  } finally {
    window.clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    void Promise.resolve(task.destroy?.()).catch(() => {});
  }
}

/** Extract a PDF's text (see `withPdf` for the timeout / cancel / cleanup contract). */
export function extractPdfText(data: ArrayBuffer, opts: PdfOpts = {}): Promise<{ text: string; pages: number }> {
  return withPdf(data, opts, readText);
}

async function readText(doc: PdfDocument): Promise<{ text: string; pages: number }> {
  const pages = num(doc.numPages) ?? 0;
  let text = "";
  for (let i = 1; i <= pages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    text += content.items.map((it) => str(rec(it).str)).join(" ") + "\n\n";
    if (text.length > STASH_MAX_CHARS) break; // safety cap for huge PDFs
  }
  const trimmed = text.trim();
  // One check for every caller: a scanned/image PDF yields nothing worth stashing.
  if (!trimmed) throw new Error("No extractable text (scanned/image PDF?)");
  return { text: trimmed, pages };
}

/** Per-page text (same joining as `extractPdfText`, no size cap) — for locating a quote's page. */
export function extractPdfPages(data: ArrayBuffer, opts: PdfOpts = {}): Promise<string[]> {
  return withPdf(data, opts, async (doc) => {
    const out: string[] = [];
    for (let i = 1; i <= (num(doc.numPages) ?? 0); i++) {
      const content = await (await doc.getPage(i)).getTextContent();
      out.push(content.items.map((it) => str(rec(it).str)).join(" "));
    }
    return out;
  });
}

export interface PdfHighlight {
  page: number;
  type: "highlight" | "note";
  text: string; // highlighted text (for highlights) or the note body (for sticky notes)
}

function quadPoint(v: unknown): { x: number; y: number } {
  const p = rec(v);
  // NaN, not 0: a malformed point must match nothing rather than stretch the box to the origin.
  return { x: num(p.x) ?? NaN, y: num(p.y) ?? NaN };
}

function bbox(xs: number[], ys: number[]): number[] {
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** Push `box` only if every coordinate is finite; report whether it was. A malformed quad (NaN)
 *  is dropped and makes quadRects add `ann.rect` too, so that line's text is not lost. */
function pushFiniteBox(rects: number[][], box: number[]): boolean {
  if (!box.every(Number.isFinite)) return false;
  rects.push(box);
  return true;
}

function quadRects(ann: PdfAnnotation): number[][] {
  // pdfjs ≥ 4 hands quadPoints over as a Float32Array (flat x/y octets); older builds as an Array.
  const raw = ann.quadPoints;
  const q: unknown = ArrayBuffer.isView(raw) ? Array.from(raw as unknown as ArrayLike<number>) : raw;
  const rects: number[][] = [];
  let bad = false;
  if (Array.isArray(q) && q.length) {
    if (typeof q[0] === "number") {
      const nums = q as number[];
      for (let i = 0; i + 8 <= nums.length; i += 8) {
        if (!pushFiniteBox(rects, bbox([nums[i], nums[i + 2], nums[i + 4], nums[i + 6]], [nums[i + 1], nums[i + 3], nums[i + 5], nums[i + 7]]))) bad = true;
      }
    } else if (Array.isArray(q[0])) {
      for (const quad of q as unknown[][]) {
        const pts = quad.map(quadPoint);
        if (!pushFiniteBox(rects, bbox(pts.map((p) => p.x), pts.map((p) => p.y)))) bad = true;
      }
    } else if (q[0] && typeof q[0] === "object") {
      const pts = (q as unknown[]).map(quadPoint);
      for (let i = 0; i + 4 <= pts.length; i += 4) {
        const slice = pts.slice(i, i + 4);
        if (!pushFiniteBox(rects, bbox(slice.map((p) => p.x), slice.map((p) => p.y)))) bad = true;
      }
    }
  }
  if (!rects.length || bad) {
    const rect = ann.rect;
    if (isNumberArray(rect)) rects.push(rect);
  }
  return rects;
}

/** Extract highlight/underline text and sticky-note contents from a PDF's annotations. */
export function extractPdfHighlights(data: ArrayBuffer, opts: PdfOpts = {}): Promise<PdfHighlight[]> {
  return withPdf(data, opts, readHighlights);
}

async function readHighlights(doc: PdfDocument): Promise<PdfHighlight[]> {
  const out: PdfHighlight[] = [];
  const MARKUP = new Set(["Highlight", "Underline", "StrikeOut", "Squiggly"]);
  const numPages = num(doc.numPages) ?? 0;
  for (let p = 1; p <= numPages; p++) {
    const page = await doc.getPage(p);
    const anns = (await page.getAnnotations()).map(rec) as PdfAnnotation[];
    const markupOrNote = (a: PdfAnnotation) => {
      const s = str(a.subtype);
      return MARKUP.has(s) || s === "Text" || s === "FreeText";
    };
    if (!anns.some(markupOrNote)) continue;
    const content = await page.getTextContent();
    const items = content.items
      .map(rec)
      .filter((it) => str(it.str).trim())
      .map((it) => {
        const transform = Array.isArray(it.transform) ? (it.transform as unknown[]) : [];
        const x = num(transform[4]) ?? 0;
        const y = num(transform[5]) ?? 0;
        return { str: str(it.str), cx: x + (num(it.width) ?? 0) / 2, cy: y + (num(it.height) ?? 0) / 2 };
      });
    for (const a of anns) {
      const contentsObj = rec(a.contentsObj);
      const note = str(contentsObj.str ?? a.contents).replace(/\s+/g, " ").trim(); // one list line, no heading
      const subtype = str(a.subtype);
      if (MARKUP.has(subtype)) {
        const rects = quadRects(a);
        const picked = items
          .filter((t) => rects.some((r) => t.cx >= r[0] - 1 && t.cx <= r[2] + 1 && t.cy >= r[1] - 1 && t.cy <= r[3] + 1))
          .map((t) => t.str);
        const text = picked.join(" ").replace(/\s+/g, " ").trim();
        if (text) out.push({ page: p, type: "highlight", text: note ? `${text} — ${note}` : text });
        else if (note) out.push({ page: p, type: "note", text: note });
      } else if ((subtype === "Text" || subtype === "FreeText") && note) {
        out.push({ page: p, type: "note", text: note });
      }
    }
  }
  return out;
}

/** Find a DOI or arXiv id in the opening pages — preferred over LLM extraction. */
export function findIdentifier(text: string): { kind: "doi" | "arxiv"; value: string } | null {
  const head = text.slice(0, 6000);
  const doi = head.match(/10\.\d{4,9}\/[-._;()/:A-Z0-9]+/i);
  if (doi) return { kind: "doi", value: cleanDoi(doi[0]) };
  const arx = head.match(/arXiv:\s*(\d{4}\.\d{4,5})/i);
  if (arx) return { kind: "arxiv", value: arx[1] };
  return null;
}

const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** Does `title` open the PDF? A DOI printed early in the text may belong to a cited paper, so a
 *  fetched record is trusted only if its title (first 60 normalized characters, so a wrapped or
 *  hyphenated title still matches) sits in the first ~4,000 characters. */
export function titleInHead(title: string | undefined, text: string): boolean {
  const t = norm(title ?? "").slice(0, 60);
  return t.length > 0 && norm(text.slice(0, 4000)).includes(t);
}

/** Does the PDF open with a correction / retraction notice? Such a PDF quotes the original's title
 *  and DOI/PMID but is a different work, so it must not be matched to (or imported as) the original. */
export function isNoticeHead(text: string): boolean {
  return /\b(?:correction to|corrections? and|erratum|errata|corrigendum|corrigenda|retraction|expression of concern)\b|\bretracted:/i.test(text.slice(0, 300));
}

/** True when `data` starts with the PDF magic number. A repository can 200 with an HTML landing
 *  page instead of the file it links to — this is the guard against saving that as a `.pdf`. */
export function isPdfMagic(data: ArrayBuffer): boolean {
  return String.fromCharCode(...new Uint8Array(data.slice(0, 5))) === "%PDF-";
}
