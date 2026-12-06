import { App, TFile } from "obsidian";
import { ScholarRagSettings, CSLItem } from "../types";
import { Library } from "../data/library";
import { extractPdfText, findIdentifier, isNoticeHead, titleInHead } from "./pdf";
import { appendStash, hasStashedText, stashRange } from "./pdfStash";
import { confirmModal } from "../ui/ConfirmModal";
import { fetchMetadata } from "./metadata";
import { LLMClient } from "../llm/client";
import { arr, rec, str } from "../util/json";

/** What an import produced: the note, its citekey, whether the note links THIS pdf, and whether
 *  a different PDF the note already had was kept (the incoming text is then not stashed;
 *  `keptIndexed`: the kept PDF had no text yet, so its text was stashed instead). */
export interface PdfImportResult { note: TFile; citekey: string; linked: boolean; keptOther: boolean; keptIndexed: boolean }

/** `body` with its stash (if any) replaced by `text`: the stash must describe the PDF the note links. */
export function replaceStash(body: string, text: string): string {
  const r = stashRange(body);
  return appendStash(r ? body.slice(0, r[0]) + body.slice(r[1]) : body, text);
}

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
      // The first 4,000 characters leave the machine for any provider but a local Ollama: ask first.
      if (this.settings.llmProvider !== "ollama") {
        const where = `${this.settings.llmProvider} / ${this.settings.llmModel}`;
        const ok = await confirmModal(this.app, "Send PDF text to a language model?", `No DOI or PMID was found on the PDF's first page. To read its metadata, the first 4,000 characters of ${pdf.name} will be sent to ${where}.`, `Send to ${where}`);
        if (!ok) throw new Error("no DOI or PMID found, and sending the text to the language model was declined");
      }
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
    let sameFile = false; // the note already linked this very file: its stash already describes it
    let kept = null as TFile | null;
    // Frontmatter first: processFrontMatter rewrites the file from its own copy, so a body
    // appended before it is silently dropped.
    await this.app.fileManager.processFrontMatter(note, (fm: Record<string, unknown>) => {
      citekey = typeof fm.citekey === "string" ? fm.citekey : "";
      // Keep a PDF the note already has (unless it is this very file): the `pdf:` link, then the
      // `PDFs/<citekey>.pdf` fallback every PDF command uses.
      const other = this.library.pdfFile(fm.pdf, note.path, citekey);
      if (!other || other.path === pdf.path) {
        sameFile = !!other;
        fm.pdf = `[[${pdf.path}]]`;
        linked = true;
      } else {
        keptOther = true;
        kept = other;
      }
    });
    if (linked) onLinked?.();
    let keptIndexed = false;
    if (linked) {
      // The stash must describe the PDF the note links: a dangling link left the old file's text behind, so replace it.
      await this.app.vault.process(note, (body) => (sameFile ? appendStash(body, text) : replaceStash(body, text)));
    } else if (kept && !hasStashedText(await this.app.vault.cachedRead(note))) {
      // A retained older PDF gets no new text, but it must not leave the note unsearchable.
      try {
        const keptText = (await extractPdfText(await this.app.vault.readBinary(kept))).text;
        await this.app.vault.process(note, (body) => appendStash(body, keptText));
        keptIndexed = true;
      } catch (e) {
        console.error("[Refwright] could not index the kept PDF", e);
      }
    }
    return { citekey, linked, keptOther, keptIndexed };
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
