import { App, ButtonComponent, Modal, Notice, Setting, TextComponent } from "obsidian";
import type ScholarRagPlugin from "../../main";
import { CSLItem } from "../types";
import { BuildNoteOpts } from "../data/reference";
import { LLMClient } from "../llm/client";
import { mapPool, poolWidth } from "../util/pool";
import { startBatch, cancelBatch, Batch } from "./progress";
import { summarizeSource } from "../ingest/summarize";
import { addPubmedWatch } from "../commands/watches";
import { searchLogNote, suffixedPath, SEARCH_LOG_FOLDER } from "../data/searchLog";
import {
  searchPubmedPage,
  markInLibrary,
  parseYear,
  fetchPubmedRecord,
  fetchPmcFullText,
  PMC_FAILED_LABEL,
  buildTagsWithMesh,
  PubmedHit,
} from "../ingest/pubmedSearch";

/** A caught value is `unknown` by nature; almost always an Error or (rarely) a string in this
 *  codebase, so those are the only cases worth a real message. */
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : typeof e === "string" ? e : "unknown error");

/** One finished search: what ran, what it returned, and when the results arrived. */
interface SearchRun {
  query: string;
  total: number;
  pmids: string[];
  next: number; // raw esearch offset of the next page (dropped hits must not shift it)
  exhausted?: boolean; // a page came back empty: stop offering more, `total` stays the source total
  size: number; // page size this run uses
  date: string; // ISO timestamp
  from?: string; // the year filter and sort this run used — "Load more" repeats them
  to?: string;
  sort: "relevance" | "pub_date";
}

export class PubmedSearchModal extends Modal {
  private plugin: ScholarRagPlugin;
  private query = "";
  private maxResults = 20;
  private summarize = true;
  private yearFrom = "";
  private yearTo = "";
  private sort: "relevance" | "pub_date" = "relevance";
  private countEl: HTMLElement | null = null;
  private moreBtn: ButtonComponent | null = null;
  private rows: { hit: PubmedHit; checkbox: HTMLInputElement }[] = [];
  private resultsEl!: HTMLDivElement;
  private footerEl!: HTMLDivElement;
  private addBtn: ButtonComponent | null = null;
  private batch: Batch | null = null;
  /** A search or an import is running: a new search would clear the rows the import reads. */
  private searching = false;
  private importing = false;
  private searchBtn: ButtonComponent | null = null;
  /** The search the shown results came from — the query box may have been edited since. */
  private searched: SearchRun | null = null;

  constructor(app: App, plugin: ScholarRagPlugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: "Search PubMed" });
    contentEl.createEl("p", {
      text: "Search PubMed by keyword, then add selected papers as reference notes — optionally auto-summarized by your chat LLM (open-access papers use the full text).",
      cls: "setting-item-description",
    });

    let queryComp: TextComponent | undefined;
    new Setting(contentEl).setName("Query").addText((t) => {
      queryComp = t;
      t.setPlaceholder("Biportal endoscopic discectomy outcomes");
      t.onChange((v) => (this.query = v));
      t.inputEl.addClass("srag-input-full");
      t.inputEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter") void this.runSearch();
      });
    });

    new Setting(contentEl).setName("Max results").addText((t) => {
      t.setValue(String(this.maxResults));
      t.onChange((v) => (this.maxResults = Math.max(1, Math.min(50, parseInt(v, 10) || 20))));
      t.inputEl.type = "number";
      t.inputEl.addClass("srag-input-narrow");
    });

    new Setting(contentEl)
      .setName("Publication year")
      .setDesc("Optional range, four digits each.")
      .addText((t) => {
        t.setPlaceholder("From").onChange((v) => (this.yearFrom = v));
        t.inputEl.addClass("srag-input-narrow");
      })
      .addText((t) => {
        t.setPlaceholder("To").onChange((v) => (this.yearTo = v));
        t.inputEl.addClass("srag-input-narrow");
      });

    new Setting(contentEl).setName("Sort by").addDropdown((d) =>
      d
        .addOption("relevance", "Relevance")
        .addOption("pub_date", "Newest")
        .setValue(this.sort)
        .onChange((v) => (this.sort = v === "pub_date" ? "pub_date" : "relevance"))
    );

    new Setting(contentEl)
      .setName("Summarize with LLM")
      .setDesc("Use the configured chat model to write a section summary into each note.")
      .addToggle((tg) => tg.setValue(this.summarize).onChange((v) => (this.summarize = v)));

    new Setting(contentEl).addButton((b) => {
      this.searchBtn = b;
      b.setButtonText("Search").setCta().onClick(() => void this.runSearch());
    }).addButton((b) =>
      b
        .setButtonText("Save as watch")
        .setTooltip("Check this query for new records with “Check literature watches”")
        .onClick(() => {
          if (!this.query.trim()) new Notice("Enter a search query");
          else void addPubmedWatch(this.plugin, this.query);
        })
    );

    this.resultsEl = contentEl.createDiv({ cls: "rag-pubmed-results" });
    this.footerEl = contentEl.createDiv();

    window.setTimeout(() => queryComp?.inputEl.focus(), 0);
  }

  private busy(): boolean {
    return this.searching || this.importing;
  }

  private syncSearchBtn(): void {
    this.searchBtn?.setDisabled(this.busy());
  }

  private async runSearch(): Promise<void> {
    if (this.busy()) return; // button is disabled; this covers Enter in the query box
    const q = this.query.trim();
    if (!q) {
      new Notice("Enter a search query");
      return;
    }
    this.searching = true;
    this.syncSearchBtn();
    try {
      await this.doSearch(q);
    } finally {
      this.searching = false;
      this.syncSearchBtn();
    }
  }

  private async doSearch(q: string): Promise<void> {
    this.resultsEl.empty();
    this.footerEl.empty();
    this.rows = [];
    this.searched = null;
    this.countEl = null;
    this.moreBtn = null;
    const loading = this.resultsEl.createEl("p", { text: `Searching PubMed for "${q}"…` });
    const run: SearchRun = {
      query: q,
      total: 0,
      pmids: [],
      next: 0,
      size: this.maxResults,
      date: new Date().toISOString(),
      from: parseYear(this.yearFrom),
      to: parseYear(this.yearTo),
      sort: this.sort,
    };
    try {
      const hits = await this.fetchPage(run);
      loading.remove();
      this.searched = run;
      if (!hits.length) {
        this.resultsEl.createEl("p", { text: "No results." });
        return;
      }
      this.renderResults(hits);
    } catch (e) {
      loading.remove();
      console.error("[Refwright] PubMed search failed", e);
      this.resultsEl.createEl("p", {
        text: `Search failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }

  /** The next page of `run` (retstart = hits already shown); records the total and the PMIDs on it. */
  private async fetchPage(run: SearchRun): Promise<PubmedHit[]> {
    const { hits, total } = await searchPubmedPage(run.query, {
      n: run.size,
      start: run.next,
      from: run.from,
      to: run.to,
      sort: run.sort,
      apiKey: this.plugin.settings.pubmedApiKey,
      email: this.plugin.settings.openalexMailto,
    });
    const seen = new Set(run.pmids);
    const fresh = hits.filter((h) => !seen.has(h.pmid)); // a shifting result set can repeat a hit
    run.total = total;
    run.next += run.size;
    run.pmids.push(...fresh.map((h) => h.pmid));
    return fresh;
  }

  private async loadMore(): Promise<void> {
    const run = this.searched;
    if (!run || this.busy()) return;
    this.searching = true;
    this.syncSearchBtn();
    this.moreBtn?.setDisabled(true);
    try {
      const hits = await this.fetchPage(run);
      this.renderRows(hits);
      // An empty page means the result set shifted or ended: stop offering more.
      if (!hits.length) run.exhausted = true;
    } catch (e) {
      console.error("[Refwright] PubMed load more failed", e);
      new Notice(`Load more failed: ${errMsg(e)}`);
    } finally {
      this.searching = false;
      this.syncSearchBtn();
      this.syncMore();
    }
  }

  private syncMore(): void {
    const run = this.searched;
    if (!run) return;
    this.countEl?.setText(`Showing ${this.rows.length} of ${run.total} results`);
    this.moreBtn?.buttonEl.toggle(!run.exhausted && run.next < run.total);
    this.moreBtn?.setDisabled(false);
  }

  private renderRows(hits: PubmedHit[]): void {
    for (const hit of markInLibrary(hits, (it) => !!this.plugin.library.findDuplicate(it))) {
      const { item } = hit;
      const row = this.resultsEl.createDiv({ cls: "rag-pubmed-row" });

      const cb = row.createEl("input", { type: "checkbox" });
      cb.checked = !hit.inLibrary;
      this.rows.push({ hit, checkbox: cb });

      const meta = row.createDiv();
      meta.createDiv({ text: item.title || "(untitled)", cls: "rag-pubmed-title" });
      const year = item.issued?.["date-parts"]?.[0]?.[0] ?? "n.d.";
      const authors = (item.author?.[0]?.family || "") + (item.author && item.author.length > 1 ? " et al." : "");
      const sub = meta.createDiv({ cls: "setting-item-description" });
      sub.setText(`${authors} · ${item["container-title"] || ""} · ${year}`);
      if (hit.pmc) {
        sub.createSpan({ text: "  Open Access", cls: "rag-pubmed-oa-badge" });
      }
      if (hit.inLibrary) {
        sub.createSpan({ text: "  In library", cls: "rag-pubmed-lib-badge" });
      }
    }
  }

  private renderResults(hits: PubmedHit[]): void {
    this.renderRows(hits);

    this.countEl = this.footerEl.createDiv({ cls: "setting-item-description" });
    new Setting(this.footerEl).addButton((b) => {
      this.moreBtn = b;
      b.setButtonText("Load more").onClick(() => void this.loadMore());
    });
    this.syncMore();

    const sel = this.footerEl.createDiv();
    new Setting(sel)
      .addExtraButton((b) =>
        b.setIcon("check-square").setTooltip("Select all").onClick(() => {
          for (const r of this.rows) r.checkbox.checked = true;
        })
      )
      .addExtraButton((b) =>
        b.setIcon("square").setTooltip("Deselect all").onClick(() => {
          for (const r of this.rows) r.checkbox.checked = false;
        })
      )
      .addButton((b) => {
        this.addBtn = b;
        // Doubles as the cancel button while a batch runs — one button, one place to look.
        b.setButtonText("Add selected")
          .setCta()
          .onClick(() => {
            if (this.batch) cancelBatch();
            else if (!this.importing)
              // A throw here would otherwise leave the status bar stuck on a finished batch.
              this.addSelected().catch((e) => {
                console.error("[Refwright] add selected failed", e);
                this.endBatch("Adding failed (see console)");
              });
          });
      });
  }

  /** Clear the status bar and put the button back. Safe to call when no batch is running. */
  private endBatch(summary: string): void {
    if (!this.batch) return;
    this.batch.finish(summary);
    this.batch = null;
    this.addBtn?.setButtonText("Add selected");
  }

  /** One Markdown record per search run (PRISMA-S). Never blocks or fails the import. */
  private async writeSearchLog(s: SearchRun | null, imported: string[]): Promise<void> {
    if (!s || this.plugin.settings.reviewTools !== true) return;
    try {
      const { path, content } = searchLogNote({
        source: "PubMed",
        query: s.query,
        date: s.date,
        total: s.total,
        year_from: s.from ? Number(s.from) : undefined,
        year_to: s.to ? Number(s.to) : undefined,
        returnedPmids: s.pmids,
        importedPmids: imported,
      });
      const vault = this.app.vault;
      if (!vault.getAbstractFileByPath(SEARCH_LOG_FOLDER)) await vault.createFolder(SEARCH_LOG_FOLDER);
      let n = 1;
      while (vault.getAbstractFileByPath(suffixedPath(path, n))) n++;
      await vault.create(suffixedPath(path, n), content);
    } catch (e) {
      console.error("[Refwright] search log failed", e);
      new Notice(`Search log not saved: ${errMsg(e)}`);
    }
  }

  private async addSelected(): Promise<void> {
    this.importing = true;
    this.syncSearchBtn();
    try {
      await this.doAddSelected();
    } finally {
      this.importing = false;
      this.syncSearchBtn();
    }
  }

  private async doAddSelected(): Promise<void> {
    const chosen = this.rows.filter((r) => r.checkbox.checked).map((r) => r.hit);
    if (!chosen.length) {
      new Notice("Select at least one paper");
      return;
    }
    // The import is slow and the user may run another search meanwhile: log the search these
    // papers came from, not whatever `this.searched` holds when the import ends.
    const searched = this.searched;
    const apiKey = this.plugin.settings.pubmedApiKey;
    const email = this.plugin.settings.openalexMailto;
    const llm = new LLMClient(this.plugin.settings);

    // Duplicates first and in order: findDuplicate reads a session registry that only the
    // creates below write to, so it has to see them one at a time.
    const fresh = chosen.filter((hit) => !this.plugin.library.findDuplicate(hit.item));
    const skipped = chosen.length - fresh.length;
    if (!fresh.length) {
      await this.writeSearchLog(searched, []); // the search was acted on even though nothing is new
      new Notice(`All ${skipped} selected paper(s) are already in the library.`);
      return;
    }

    const batch = startBatch(this.plugin, "Adding", fresh.length);
    if (!batch) return;
    this.batch = batch;
    this.addBtn?.setButtonText("Cancel");
    let done = 0;
    let failed = 0;
    let added = 0;
    let lastFile = null as import("obsidian").TFile | null;
    const importedPmids: string[] = [];

    let summary = "Adding failed (see console)";
    try {
      // The slow half — one PubMed record, maybe a PMC full text, and the summary — runs several
      // papers at a time. The vault writes afterwards stay sequential.
      const prepared = await mapPool(fresh, poolWidth(this.plugin.settings), async (hit) => {
        const item: CSLItem = { ...hit.item };
        const opts: BuildNoteOpts = {};
        try {
          const { abstract, descriptors, keywords } = await fetchPubmedRecord(hit.pmid, apiKey, email);
          if (abstract) item.abstract = abstract.replace(/\s+/g, " ").trim().slice(0, 6000);
          if (hit.pmc) item.PMCID = hit.pmc; // PMCID is a CSL variable — it belongs on the note

          if (this.summarize) {
            let src = abstract;
            let label = "PubMed abstract (not open access — full text not retrieved)";
            let tag = "pubmed-abstract";
            if (hit.pmc) {
              try {
                const full = await fetchPmcFullText(hit.pmc, apiKey, email);
                if (full) {
                  src = full;
                  label = `PMC full text (${hit.pmc}) — summarized from the complete article body`;
                  tag = "pmc-fulltext";
                }
              } catch (e) {
                // NCBI failed us: not the same thing as "not open access".
                label = PMC_FAILED_LABEL;
                console.warn("[Refwright] PMC full text failed", hit.pmc, e);
              }
            }
            if (src) {
              try {
                opts.summary = await summarizeSource(llm, item, src, label, this.plugin.settings.summaryLanguage);
                opts.summarySource = tag;
                opts.summaryModel = this.plugin.settings.llmModel;
                opts.summarySourceLabel = label;
              } catch (e) {
                new Notice(`Summary failed for PMID ${hit.pmid}; adding without summary.`);
                console.error("[Refwright] summarize failed", e);
              }
            }
          }

          const { tags, mesh } = await buildTagsWithMesh({
            descriptors,
            keywords,
            meshFromSummary: opts.summary?.mesh,
            apiKey,
            email,
          });
          if (tags.length) opts.tags = tags;
          if (mesh.length) opts.meshTerms = mesh;
          return { hit, item, opts, error: null as unknown };
        } catch (e: unknown) {
          failed++;
          return { hit, item, opts, error: e };
        } finally {
          batch.tick(++done, failed);
        }
      }, batch.signal);

      for (const p of prepared) {
        // Empty slot: the batch was cancelled before this paper started.
        if (!p) continue;
        if (p.error) {
          console.error("[Refwright] add failed", p.hit.pmid, p.error);
          new Notice(`Failed PMID ${p.hit.pmid}: ${errMsg(p.error)}`);
          continue;
        }
        // Re-check: two selected hits can be the same work under different PMIDs.
        if (this.plugin.library.findDuplicate(p.item)) continue;
        try {
          lastFile = await this.plugin.library.createReference(p.item, p.opts);
          added++;
          importedPmids.push(p.hit.pmid);
        } catch (e) {
          console.error("[Refwright] create failed", p.hit.pmid, e);
          new Notice(`Failed PMID ${p.hit.pmid}: ${errMsg(e)}`);
        }
      }

      const notStarted = fresh.length - done;
      summary =
        `Added ${added} reference${added === 1 ? "" : "s"}` +
        (chosen.length - added - notStarted ? `, skipped ${chosen.length - added - notStarted}` : "") +
        (notStarted ? ` · cancelled, ${notStarted} not started` : "") +
        ".";
    } finally {
      // Always runs: a stranded batch leaves the status bar stuck and refuses every later batch.
      await this.writeSearchLog(searched, importedPmids);
      this.endBatch(summary);
    }
    new Notice(summary);
    // Close only while the modal still shows this batch's results.
    if (this.searched === searched) this.close();
    if (lastFile) await this.app.workspace.getLeaf(true).openFile(lastFile);
  }
}
