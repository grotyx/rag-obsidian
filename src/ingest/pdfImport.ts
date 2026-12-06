import { App, Notice, TFile } from "obsidian";
import { ScholarRagSettings, CSLItem } from "../types";
import { Library } from "../data/library";
import { extractPdfText, findIdentifier, isNoticeHead, titleInHead } from "./pdf";
import { appendStash, resolvePdfLink } from "./pdfStash";
import { fetchMetadata } from "./metadata";
import { LLMClient } from "../llm/client";
import { arr, rec, str } from "../util/json";

/** What an import produced: the note, its citekey, whether the note links THIS pdf, and whether
 *  a different PDF the note already had was kept (the incoming text is then not stashed). */
export interface PdfImportResult { note: TFile; citekey: string; linked: boolean; keptOther: boolean }

/** Import a PDF: extract text → resolve metadata (by embedded DOI/arXiv, else LLM)
 *  → create a reference note → stash extracted text so the indexer embeds it. */
export class PdfImporter {
  constructor(
    private app: App,
    private library: Library,
    private settings: ScholarRagSettings
  ) {}

  /** `onLinked` fires once the note's `pdf:` link to this file is on disk, so a caller cleaning up
   *  after a later failure (the stash write) knows not to trash a file the note now links. */
  async importFile(pdf: TFile, onLinked?: () => void): Promise<PdfImportResult> {
    const data = await this.app.vault.readBinary(pdf);
    const { text } = await extractPdfText(data); // throws on a scanned/image PDF

    let item: CSLItem | null = null;
    // A correction / retraction notice prints the original's DOI but is its own work: no id lookup.
    const id = isNoticeHead(text) ? null : findIdentifier(text);
    if (id) {
      try {
        item = await fetchMetadata(id, this.settings.pubmedApiKey, this.settings.openalexMailto);
        if (!titleInHead(item.title, text)) {
          // The first DOI may belong to a paper this one only cites.
          console.debug(`PDF import: ${id.value} resolved to "${item.title}", which is not on the PDF's first page — using LLM extraction`);
          item = null;
        }
      } catch {
        /* fall back to LLM extraction */
      }
    }
    if (!item) {
      new Notice("No DOI or PMID found on the PDF's first page: sending its opening text to the configured language model to read the metadata.", 8000);
      item = await this.llmExtract(text);
    }
    if (!item.title) item.title = pdf.basename;

    // Same paper already in the library (added by DOI earlier, or the PDF imported twice):
    // attach the PDF + text to the existing note instead of creating a duplicate.
    const dup = this.library.findDuplicate(item);
    const note = (dup && this.library.getFile(dup)) || (await this.library.createReference(item));
    const res = await this.attach(note, pdf, text, onLinked);
    return { note, ...res };
  }

  private async attach(note: TFile, pdf: TFile, text: string, onLinked?: () => void): Promise<Omit<PdfImportResult, "note">> {
    let citekey = "";
    let linked = false;
    let keptOther = false;
    // Frontmatter first: processFrontMatter rewrites the file from its own copy, so a body
    // appended before it is silently dropped.
    await this.app.fileManager.processFrontMatter(note, (fm: Record<string, unknown>) => {
      citekey = typeof fm.citekey === "string" ? fm.citekey : "";
      // Keep a PDF the note already links to (unless it is this very file).
      const cur = resolvePdfLink(fm.pdf);
      const other = cur ? this.app.metadataCache.getFirstLinkpathDest(cur, note.path) : null;
      if (!other || other.path === pdf.path) {
        fm.pdf = `[[${pdf.path}]]`;
        linked = true;
      } else {
        keptOther = true;
      }
    });
    if (linked) onLinked?.();
    // The stash must describe the PDF the note keeps, so a retained older PDF gets no new text.
    if (!keptOther) await this.app.vault.process(note, (body) => appendStash(body, text));
    return { citekey, linked, keptOther };
  }

  private async llmExtract(text: string): Promise<CSLItem> {
    const head = text.slice(0, 4000);
    const llm = new LLMClient(this.settings);
    const prompt =
      "Extract bibliographic metadata from this article's opening text. " +
      'Return ONLY minified JSON with keys: title (string), authors (array of {family, given}), ' +
      "year (number), container_title (string), abstract (string). Use null when unknown.\n\nTEXT:\n" +
      head;
    const raw = await llm.chat([{ role: "user", content: prompt }], "You output only valid minified JSON.", {
      noReasoning: true, // copying fields off a title page needs no thinking pass
    });
    const json = rec(this.parseJson(raw));
    return {
      type: "article-journal",
      title: str(json.title),
      author: arr(json.authors) as CSLItem["author"],
      "container-title": typeof json.container_title === "string" ? json.container_title : undefined,
      abstract: typeof json.abstract === "string" ? json.abstract : undefined,
      issued: json.year ? { "date-parts": [[Number(json.year)]] } : undefined,
    };
  }

  private parseJson(raw: string): unknown {
    const m = raw.match(/\{[\s\S]*\}/);
    try {
      return m ? JSON.parse(m[0]) : {};
    } catch {
      return {};
    }
  }
}
