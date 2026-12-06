import { App, FuzzySuggestModal, TFile, Notice, normalizePath } from "obsidian";
import type ScholarRagPlugin from "../../main";
import { PdfImporter } from "../ingest/pdfImport";
import { isPdfMagic } from "../ingest/pdf";
import { resolvePdfLink } from "../ingest/pdfStash";
import { safePdfName } from "../data/library";
import { MAX_PDF_BYTES, uniquePath } from "../util/capture";

/** What to tell the user when the note already had a PDF and kept it. */
const keptText = (indexed: boolean): string =>
  indexed ? "that one was kept and its text was added (it had none); this PDF's text was not added" : "that one was kept and this PDF's text was not added";

/** Pick a PDF from the vault — or from the computer (button / drop) — to import as a reference. */
export class ImportPdfModal extends FuzzySuggestModal<TFile> {
  constructor(app: App, private plugin: ScholarRagPlugin) {
    super(app);
    this.setPlaceholder("Pick a PDF to import…");
  }

  onOpen(): void {
    void super.onOpen();
    const row = this.modalEl.createDiv({ cls: "setting-item-description" });
    this.modalEl.prepend(row); // top of the modal, above the vault list
    const input = row.createEl("input", { type: "file", attr: { accept: "application/pdf,.pdf", multiple: "", hidden: "" } });
    const btn = row.createEl("button", { text: "Choose files from your computer…" });
    row.createSpan({ text: " or drop them here" });
    btn.onclick = () => input.click();
    input.onchange = () => this.fromComputer(Array.from(input.files ?? []));
    this.modalEl.addEventListener("dragover", (e) => e.preventDefault());
    this.modalEl.addEventListener("drop", (e) => {
      e.preventDefault();
      this.fromComputer(Array.from(e.dataTransfer?.files ?? []));
    });
  }

  private fromComputer(files: File[]): void {
    if (!files.length) return;
    this.close();
    void importExternalPdfs(this.app, this.plugin, files);
  }

  getItems(): TFile[] {
    return this.app.vault.getFiles().filter((f) => f.extension.toLowerCase() === "pdf");
  }

  getItemText(f: TFile): string {
    return f.path;
  }

  onChooseItem(f: TFile): void {
    const notice = new Notice(`Importing ${f.name}…`, 0);
    const importer = new PdfImporter(this.app, this.plugin.library, this.plugin.settings);
    importer
      .importFile(f)
      .then(({ note, keptOther, keptIndexed }) => {
        notice.hide();
        new Notice(`Imported: ${note.basename}${keptOther ? `. It already had a PDF: ${keptText(keptIndexed)}.` : ""}`);
        void this.app.workspace.getLeaf(true).openFile(note);
      })
      .catch((e) => {
        notice.hide();
        new Notice(`Import failed: ${e instanceof Error ? e.message : String(e)}`);
      });
  }
}


/** Copy one PDF from outside the vault into `PDFs/` (never over an existing file), run the normal
 *  import on the copy, then name it after the note's citekey when that name is free. Throws on failure. */
async function importOne(app: App, plugin: ScholarRagPlugin, file: File): Promise<{ note: TFile; keptOther: boolean; keptIndexed: boolean }> {
  if (file.size > MAX_PDF_BYTES) {
    throw new Error(`${(file.size / 1048576).toFixed(0)} MB is over the ${MAX_PDF_BYTES / 1048576} MB limit`);
  }
  let copy: TFile | null = null;
  try {
    const data = await file.arrayBuffer();
    if (!isPdfMagic(data)) throw new Error("not a PDF file");
    const dir = normalizePath("PDFs");
    if (!app.vault.getAbstractFileByPath(dir)) await app.vault.createFolder(dir).catch(() => {});
    const base = safePdfName(file.name.replace(/\.pdf$/i, "")) || "imported";
    const path = uniquePath(dir, base, "pdf", (p) => !!app.vault.getAbstractFileByPath(p));
    const made = await app.vault.createBinary(path, data);
    copy = made;
    // Once the note links the copy, a later failure (the text stash) must not trash it.
    const res = await new PdfImporter(app, plugin.library, plugin.settings).importFile(made, () => { copy = null; });
    if (!res.linked) {
      await app.fileManager.trashFile(made); // the note already had another PDF
      copy = null;
    } else {
      // Name the copy after the citekey (the convention the PDF commands look for) and point the note at it.
      const safe = safePdfName(res.citekey);
      const target = normalizePath(`${dir}/${safe}.pdf`);
      if (safe && target !== made.path && !app.vault.getAbstractFileByPath(target)) {
        const before = made.path;
        let renamed = false;
        try {
          await app.fileManager.renameFile(made, target);
          renamed = true;
          // With automatic link updates on, the link already follows the file. Otherwise point it at
          // the new name, but only while it still names the old one: never override a newer choice.
          await app.fileManager.processFrontMatter(res.note, (fm: Record<string, unknown>) => {
            if (resolvePdfLink(fm.pdf) === before) fm.pdf = `[[${target}]]`;
          });
        } catch (e) {
          if (renamed) {
            // The note may now name a file that is gone: put the file back under the name it links.
            try {
              await app.fileManager.renameFile(made, before);
            } catch {
              throw new Error(`the PDF was renamed to ${target} but the note's link could not be updated (${e instanceof Error ? e.message : String(e)}); relink it by hand`);
            }
          }
          /* else the rename failed: the note still links the file under its old name */
        }
      }
    }
    return { note: res.note, keptOther: res.keptOther, keptIndexed: res.keptIndexed };
  } catch (e) {
    if (copy) await app.fileManager.trashFile(copy).catch(() => {});
    throw e;
  }
}

/** Import PDFs from outside the vault one after another; one file opens its note, several get a summary. */
export async function importExternalPdfs(app: App, plugin: ScholarRagPlugin, files: File[]): Promise<void> {
  const notice = new Notice(`Importing ${files.length > 1 ? `${files.length} PDFs` : files[0]?.name ?? ""}…`, 0);
  const done: { note: TFile; keptOther: boolean; keptIndexed: boolean }[] = [];
  const failed: string[] = [];
  for (const [i, file] of files.entries()) {
    if (files.length > 1) notice.setMessage(`Importing ${i + 1}/${files.length}: ${file.name}…`);
    try {
      done.push(await importOne(app, plugin, file));
    } catch (e) {
      failed.push(`${file.name} (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  notice.hide();
  const kept = done.filter((d) => d.keptOther).length;
  const keptIdx = done.filter((d) => d.keptOther && d.keptIndexed).length;
  const keptMsg = kept ? ` ${kept === 1 ? "The reference" : `${kept} references`} already had a PDF: it was kept and the new PDF's text was not added.${keptIdx ? ` ${keptIdx === 1 ? "The kept PDF" : `${keptIdx} kept PDFs`} had no text, so ${keptIdx === 1 ? "its" : "their"} text was added.` : ""}` : "";
  if (files.length === 1) {
    if (failed.length) new Notice(`Import failed: ${failed[0]}`);
    else {
      new Notice(`Imported: ${done[0].note.basename}.${keptMsg}`, keptMsg ? 10000 : undefined);
      void app.workspace.getLeaf(true).openFile(done[0].note);
    }
    return;
  }
  const shown = failed.slice(0, 3).join("; ");
  new Notice(
    `Imported ${done.length} of ${files.length} PDFs.${keptMsg}${failed.length ? ` Failed: ${shown}${failed.length > 3 ? `; and ${failed.length - 3} more` : ""}.` : ""}`,
    failed.length || kept ? 15000 : undefined
  );
}
