import { ItemView, WorkspaceLeaf, Notice, TFile } from "obsidian";
import type ScholarRagPlugin from "../../main";
import { BackfillScope, extractYear, formatAuthors, inScope } from "../data/library";
import {
  applyScreening,
  dedupeKq,
  DESIGNS,
  EXCLUDE_REASONS,
  excludeNeedsReason,
  IncludeValue,
  hasKq,
  kqChipIds,
  Level,
  LEVELS,
  ROB_OVERALL,
  ROB_TOOLS,
  ScreeningFields,
  toggleKq,
} from "../data/screening";
import { extractSummaryBlock } from "../cite/bibliography";
import { activatable } from "./RelatedView";
import { text } from "../util/json";

export const VIEW_TYPE_SCREENING = "rag-obsidian-screening";

type StatusFilter = "unscreened" | "pending" | "included" | "excluded" | "all";
type Entry = ReturnType<ScholarRagPlugin["library"]["entries"]>[number];
type QueueItem = { citekey: string; file: TFile };
/** What the pane shows of one record, built from the note's own metadata, not a library scan. */
type Shown = Pick<Entry, "file" | "citekey" | "authors" | "year" | "journal" | "item">;

function matchesStatus(e: Entry, status: StatusFilter): boolean {
  switch (status) {
    case "all":
      return true;
    case "unscreened":
      return !e.item.include;
    case "pending":
      return e.item.include === "pending";
    case "included":
      return e.item.include === "include";
    case "excluded":
      return e.item.include === "exclude";
  }
}

/** One-record-at-a-time abstract screening: decide include/exclude/pending, tag key questions,
 *  evidence level and study design, and write it through the same `applyScreening` the MCP
 *  `set_reference_fields` tool uses, so a human and an external AI screener can never disagree
 *  about what a decision writes (frontmatter fields only, never tags). */
export class ScreeningView extends ItemView {
  private plugin: ScholarRagPlugin;
  private scopeTag = ""; // "" = all references
  private statusFilter: StatusFilter = "unscreened";
  private queue: QueueItem[] = [];
  private index = 0;
  private working: { kq: string[]; level?: Level; design?: string; note: string } = { kq: [], note: "" };
  /** What the note held when it was shown: a field is cleared ("") only if it had a value then. */
  private loaded: { level?: Level; design?: string; note: string } = { note: "" };
  private loadedMtime: number | null = null;
  private writing = false;
  /** Bumped per `showCurrent`: a render that lost the race must not append its controls, or the
   *  pane shows two records and a decision lands on the one the user is not looking at. */
  private renderGen = 0;
  private rendering = false;
  /** The in-flight risk-of-bias save: a click on Include blurs the note field first, so commit waits for it. */
  private robSave: Promise<void> = Promise.resolve();

  private progressEl!: HTMLElement;
  private bodyEl!: HTMLElement;
  private errorEl!: HTMLElement;
  private noteInput!: HTMLTextAreaElement;
  private levelChips: { lvl: Level; el: HTMLElement }[] = [];

  constructor(leaf: WorkspaceLeaf, plugin: ScholarRagPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_SCREENING;
  }
  getDisplayText(): string {
    return "Screening";
  }
  getIcon(): string {
    return "check-check";
  }

  async onOpen(): Promise<void> {
    const c = this.contentEl;
    c.empty();
    c.addClass("rag-obsidian-screening");

    const header = c.createDiv({ cls: "srag-header" });
    const scopeSelect = header.createEl("select");
    scopeSelect.createEl("option", { value: "", text: "All references" });
    const tagSet = new Set<string>();
    for (const e of this.plugin.library.entries()) {
      const raw = e.item.tags;
      const tags = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? [raw] : [];
      for (const t of tags) tagSet.add(t);
    }
    for (const tag of [...tagSet].sort()) scopeSelect.createEl("option", { value: tag, text: `#${tag}` });
    scopeSelect.value = this.scopeTag;
    scopeSelect.onchange = () => {
      this.scopeTag = scopeSelect.value;
      this.index = 0;
      this.recompute();
    };

    const statusSelect = header.createEl("select");
    const statuses: [StatusFilter, string][] = [
      ["unscreened", "Unscreened"], ["pending", "Pending"], ["included", "Included"],
      ["excluded", "Excluded"], ["all", "All"],
    ];
    for (const [value, text] of statuses) statusSelect.createEl("option", { value, text });
    statusSelect.value = this.statusFilter;
    statusSelect.onchange = () => {
      this.statusFilter = statusSelect.value as StatusFilter;
      this.index = 0;
      this.recompute();
    };

    this.progressEl = c.createDiv({ cls: "srag-count" });
    this.errorEl = c.createDiv({ cls: "srag-badge-error" });
    this.bodyEl = c.createDiv({ cls: "srag-screening-body" });

    // On the pane itself (not `document`): a pop-out window has its own document. tabindex lets a
    // click on blank space keep focus inside the pane, so the shortcuts still reach it.
    c.tabIndex = -1;
    this.registerDomEvent(c, "keydown", this.onKeydown);
    this.recompute();
  }

  async onClose(): Promise<void> {
    this.contentEl.empty();
  }

  private currentScope(): BackfillScope {
    return this.scopeTag ? { kind: "tag", tag: this.scopeTag } : { kind: "all" };
  }

  private recompute(): void {
    const scoped = this.plugin.library.entries().filter((e) => inScope(e, this.currentScope()));
    this.queue = scoped.filter((e) => matchesStatus(e, this.statusFilter)).map((e) => ({ citekey: e.citekey, file: e.file }));
    if (this.index >= this.queue.length) this.index = Math.max(0, this.queue.length - 1);
    this.renderProgress(scoped);
    void this.showCurrent();
  }

  private renderProgress(scoped: Entry[]): void {
    const included = scoped.filter((e) => e.item.include === "include").length;
    const excluded = scoped.filter((e) => e.item.include === "exclude").length;
    const pending = scoped.filter((e) => e.item.include === "pending").length;
    const unscreened = scoped.filter((e) => !e.item.include).length;
    const pos = this.queue.length ? this.index + 1 : 0;
    this.progressEl.setText(
      `${pos} of ${this.queue.length} in queue · included ${included} · excluded ${excluded} · pending ${pending} · unscreened ${unscreened}`
    );
  }

  /** The queued note's record, read straight from its metadata: a full `entries()` scan on every
   *  keypress is O(library). */
  private currentEntry(): Shown | null {
    const item = this.queue[this.index];
    if (!item) return null;
    const file = this.plugin.app.vault.getAbstractFileByPath(item.file.path);
    if (!(file instanceof TFile)) return null;
    const fm = this.plugin.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm || !fm.citekey) return null;
    return {
      file,
      citekey: String(fm.citekey),
      item: fm as unknown as Entry["item"],
      authors: formatAuthors(fm.author),
      year: extractYear(fm.issued),
      journal: fm["container-title"] ? String(fm["container-title"]) : undefined,
    };
  }

  private async showCurrent(): Promise<void> {
    const gen = ++this.renderGen;
    this.rendering = true;
    try {
      await this.renderCurrent(gen);
    } finally {
      if (gen === this.renderGen) this.rendering = false;
    }
  }

  private async renderCurrent(gen: number): Promise<void> {
    this.errorEl.setText("");
    this.bodyEl.empty();
    const entry = this.currentEntry();
    if (!entry) {
      this.bodyEl.createEl("p", { text: "No records match this scope and filter.", cls: "srag-count" });
      this.loadedMtime = null;
      return;
    }
    this.loadedMtime = entry.file.stat.mtime;
    const item = entry.item;
    const kq = Array.isArray(item.kq) ? (item.kq as unknown[]).map(String) : [];
    this.working = {
      kq: dedupeKq(kq),
      level: LEVELS.includes(String(item.level) as Level) ? (String(item.level) as Level) : undefined,
      design: typeof item.design === "string" ? item.design : undefined,
      note: text(item.screening_note),
    };
    this.loaded = { level: this.working.level, design: this.working.design, note: this.working.note.trim() };

    this.bodyEl.createEl("h2", { text: item.title || entry.citekey });
    const meta = [entry.authors, entry.year, entry.journal].filter(Boolean).join(" · ");
    this.bodyEl.createEl("p", { text: meta, cls: "srag-count" });

    const links = this.bodyEl.createDiv({ cls: "srag-badges" });
    if (item.PMID) {
      const a = links.createEl("a", { text: `PMID: ${item.PMID}`, href: "#" });
      a.onclick = (evt) => { evt.preventDefault(); this.plugin.safeOpenExternal(`https://pubmed.ncbi.nlm.nih.gov/${item.PMID}/`); };
    }
    if (item.DOI) {
      const a = links.createEl("a", { text: `DOI: ${item.DOI}`, href: "#" });
      a.onclick = (evt) => { evt.preventDefault(); this.plugin.safeOpenExternal(`https://doi.org/${item.DOI}`); };
    }
    const openBtn = links.createEl("a", { text: "Open note", href: "#" });
    openBtn.onclick = (evt) => { evt.preventDefault(); void this.plugin.app.workspace.getLeaf(false).openFile(entry.file); };

    const tags = Array.isArray(item.tags) ? item.tags.map(String) : [];
    if (tags.length) {
      const tagsEl = this.bodyEl.createDiv({ cls: "srag-badges" });
      for (const t of tags) tagsEl.createSpan({ cls: "srag-badge", text: t });
    }

    const abstractEl = this.bodyEl.createEl("p", { text: "Loading…", cls: "srag-snippet" });
    const abstract = await this.currentAbstract(entry);
    if (gen !== this.renderGen) return; // a newer render owns the pane now
    abstractEl.setText(abstract);

    this.renderControls(entry);
  }

  private async currentAbstract(entry: Shown): Promise<string> {
    if (typeof entry.item.abstract === "string" && entry.item.abstract.trim()) return entry.item.abstract;
    try {
      const content = await this.plugin.app.vault.cachedRead(entry.file);
      return extractSummaryBlock(content) || "(no abstract)";
    } catch {
      return "(no abstract)";
    }
  }

  private renderControls(entry: Shown): void {
    const controls = this.bodyEl.createDiv({ cls: "srag-screening-controls" });

    const decisionRow = controls.createDiv({ cls: "srag-header" });
    const includeBtn = decisionRow.createEl("button", { text: "Include (i)" });
    includeBtn.onclick = () => void this.commit("include");
    const excludeBtn = decisionRow.createEl("button", { text: "Exclude (e)" });
    excludeBtn.onclick = () => void this.commit("exclude");
    const maybeBtn = decisionRow.createEl("button", { text: "Maybe / pending (m)" });
    maybeBtn.onclick = () => void this.commit("pending");

    controls.createDiv({ text: "Key questions", cls: "srag-count" });
    const kqRow = controls.createDiv({ cls: "srag-quick-chips" });
    for (const id of kqChipIds(this.working.kq)) {
      const chip = kqRow.createEl("button", { text: id, cls: "srag-quick-chip" });
      const sync = () => {
        const on = hasKq(this.working.kq, id);
        chip.toggleClass("is-active", on);
        chip.setAttribute("aria-pressed", String(on));
      };
      sync();
      chip.onclick = () => {
        this.working.kq = toggleKq(this.working.kq, id);
        sync();
      };
    }

    controls.createDiv({ text: "Level", cls: "srag-count" });
    const levelRow = controls.createDiv({ cls: "srag-quick-chips" });
    this.levelChips = [];
    for (const lvl of LEVELS) {
      const chip = levelRow.createEl("button", { text: lvl, cls: "srag-quick-chip" });
      chip.toggleClass("is-active", this.working.level === lvl);
      chip.setAttribute("aria-pressed", String(this.working.level === lvl));
      chip.onclick = () => this.setLevel(lvl);
      this.levelChips.push({ lvl, el: chip });
    }

    controls.createDiv({ text: "Design", cls: "srag-count" });
    const designSelect = controls.createEl("select");
    designSelect.createEl("option", { value: "", text: "(Unset)" });
    for (const d of DESIGNS) designSelect.createEl("option", { value: d, text: d });
    designSelect.value = this.working.design ?? "";
    designSelect.onchange = () => { this.working.design = designSelect.value || undefined; };

    controls.createDiv({ text: "Risk of bias", cls: "srag-count" });
    const robRow = controls.createDiv({ cls: "srag-header" });
    const robField = (el: HTMLSelectElement | HTMLInputElement, name: "rob_tool" | "rob_overall" | "rob_note") => {
      el.onchange = () => void this.saveRob({ [name]: el.value.trim() }, entry.citekey);
    };
    const toolSelect = robRow.createEl("select");
    toolSelect.createEl("option", { value: "", text: "(No tool)" });
    for (const t of ROB_TOOLS) toolSelect.createEl("option", { value: t, text: t });
    toolSelect.value = text(entry.item.rob_tool).trim();
    robField(toolSelect, "rob_tool");
    const overallSelect = robRow.createEl("select");
    overallSelect.createEl("option", { value: "", text: "(No judgement)" });
    for (const o of ROB_OVERALL) overallSelect.createEl("option", { value: o, text: o });
    overallSelect.value = text(entry.item.rob_overall).trim();
    robField(overallSelect, "rob_overall");
    const robNote = robRow.createEl("input", { type: "text", placeholder: "Risk-of-bias note" });
    robNote.value = text(entry.item.rob_note);
    robField(robNote, "rob_note");

    controls.createDiv({ text: "Study", cls: "srag-count" });
    const studyInput = controls.createEl("input", { type: "text", placeholder: "Study id shared by all reports of one study" });
    let savedStudy = text(entry.item.study_id).trim();
    studyInput.value = savedStudy;
    const otherReports = controls.createDiv();
    const renderOthers = () => this.renderOtherReports(otherReports, entry.citekey, savedStudy);
    studyInput.onchange = () => {
      const wanted = studyInput.value.trim();
      void this.saveRob({ study_id: wanted }, entry.citekey).then((saved) => {
        if (saved) {
          savedStudy = wanted;
          renderOthers();
        } else {
          new Notice("Study ID was not saved.");
          studyInput.value = savedStudy;
        }
      });
    };
    renderOthers();

    controls.createDiv({ text: "Screening note", cls: "srag-count" });
    this.noteInput = controls.createEl("textarea", { cls: "srag-chat-input" });
    this.noteInput.value = this.working.note;
    this.noteInput.rows = 3;
    this.noteInput.oninput = () => { this.working.note = this.noteInput.value; };

    const reasonRow = controls.createDiv({ cls: "srag-quick-chips" });
    for (const reason of EXCLUDE_REASONS) {
      const chip = reasonRow.createEl("button", { text: reason, cls: "srag-quick-chip" });
      chip.onclick = () => {
        this.working.note = reason;
        this.noteInput.value = reason;
      };
    }
  }

  /** "Other reports of this study": the other references sharing `studyId`, each opens its note. */
  private renderOtherReports(host: HTMLElement, citekey: string, studyId: string): void {
    host.empty();
    if (!studyId) return;
    const others = this.plugin.library.entries().filter((e) => e.citekey !== citekey && text(e.item.study_id).trim() === studyId);
    if (!others.length) return;
    host.createDiv({ text: "Other reports of this study", cls: "srag-count" });
    for (const o of others) {
      const row = host.createDiv({ text: `${o.citekey} · ${o.item.title || o.citekey}`, cls: "srag-snippet" });
      activatable(row, () => void this.plugin.app.workspace.getLeaf(false).openFile(o.file));
    }
  }

  private buildFields(include: IncludeValue): ScreeningFields {
    return {
      kq: dedupeKq(this.working.kq),
      include,
      level: this.working.level ?? (this.loaded.level ? "" : undefined),
      design: this.working.design ?? (this.loaded.design ? "" : undefined),
      screening_note: this.working.note.trim() || (this.loaded.note ? "" : undefined),
    };
  }

  /** The one mtime-guarded write: refuses (and reloads) when the note changed since it was shown. */
  private async writeFields(item: QueueItem, fields: ScreeningFields): Promise<boolean> {
    const fresh = this.plugin.app.vault.getAbstractFileByPath(item.file.path);
    if (!(fresh instanceof TFile) || (this.loadedMtime !== null && fresh.stat.mtime !== this.loadedMtime)) {
      new Notice("This note changed on disk — reloading it instead of overwriting.");
      this.recompute();
      return false;
    }
    try {
      await this.plugin.app.fileManager.processFrontMatter(fresh, (fm: Record<string, unknown>) => {
        applyScreening(fm, fields);
      });
    } catch (e) {
      this.errorEl.setText(e instanceof Error ? e.message : String(e));
      return false;
    }
    return true;
  }

  /** Save the risk-of-bias row; stays on the same record. Resolves true only when it wrote. */
  private saveRob(fields: ScreeningFields, citekey: string): Promise<boolean> {
    const run = this.robSave.then(() => this.doSaveRob(fields, citekey));
    this.robSave = run.then(() => undefined);
    return run;
  }

  private async doSaveRob(fields: ScreeningFields, citekey: string): Promise<boolean> {
    const item = this.queue[this.index];
    if (this.writing || !item || item.citekey !== citekey) return false;
    this.errorEl.setText("");
    this.writing = true;
    try {
      if (!(await this.writeFields(item, fields))) return false;
      this.plugin.library.invalidateKeyCache();
      // our own write moved the mtime: take the new one so a later Include is not refused as "changed on disk"
      const written = this.plugin.app.vault.getAbstractFileByPath(item.file.path);
      if (written instanceof TFile) this.loadedMtime = written.stat.mtime;
      return true;
    } finally {
      this.writing = false;
    }
  }

  private async commit(include: IncludeValue): Promise<void> {
    await this.robSave;
    if (this.writing || this.rendering) return;
    const item = this.queue[this.index];
    if (!item) return;
    const note = this.working.note.trim();
    if (include === "include" && this.working.kq.length === 0) {
      this.errorEl.setText("Include requires at least one key question.");
      return;
    }
    if (include === "exclude" && excludeNeedsReason(note)) {
      this.errorEl.setText("Exclude requires a reason — pick one or type it in the note.");
      return;
    }
    this.errorEl.setText("");
    this.writing = true;
    try {
      if (!(await this.writeFields(item, this.buildFields(include)))) return;
      this.plugin.library.invalidateKeyCache();
      // metadataCache re-parses the note asynchronously, so entries() still holds the old
      // decision here — overlay the one we just wrote.
      const scoped = this.plugin.library
        .entries()
        .filter((e) => inScope(e, this.currentScope()))
        .map((e) => (e.file.path === item.file.path ? { ...e, item: { ...e.item, include } } : e));
      this.queue = scoped.filter((e) => matchesStatus(e, this.statusFilter)).map((e) => ({ citekey: e.citekey, file: e.file }));
      const stillAt = this.queue.findIndex((q) => q.file.path === item.file.path);
      this.index = stillAt >= 0 ? Math.min(stillAt + 1, this.queue.length - 1) : Math.min(this.index, Math.max(0, this.queue.length - 1));
      this.renderProgress(scoped);
      await this.showCurrent();
    } finally {
      this.writing = false;
    }
  }

  private onKeydown = (evt: KeyboardEvent): void => {
    // Not while typing in any field (the design <select> jumps by letter), and never with a
    // modifier: Cmd+E / Cmd+I are Obsidian's own shortcuts. instanceOf, not instanceof: the
    // element may belong to a pop-out window's realm.
    const active = this.contentEl.ownerDocument.activeElement;
    if (active?.instanceOf(HTMLInputElement) || active?.instanceOf(HTMLSelectElement) || active?.instanceOf(HTMLTextAreaElement)) return;
    if (evt.metaKey || evt.ctrlKey || evt.altKey) return;
    switch (evt.key) {
      case "i": case "I": evt.preventDefault(); void this.commit("include"); break;
      case "e": case "E": evt.preventDefault(); void this.commit("exclude"); break;
      case "m": case "M": evt.preventDefault(); void this.commit("pending"); break;
      case "j": case "J": case "ArrowRight":
        evt.preventDefault();
        if (!this.writing && !this.rendering && this.index < this.queue.length - 1) { this.index++; void this.showCurrent(); }
        break;
      case "k": case "K": case "ArrowLeft":
        evt.preventDefault();
        if (!this.writing && !this.rendering && this.index > 0) { this.index--; void this.showCurrent(); }
        break;
      case "1": case "2": case "3": case "4": case "5":
        evt.preventDefault();
        this.setLevel(evt.key);
        break;
    }
  };

  private setLevel(lvl: Level): void {
    const next = this.working.level === lvl ? undefined : lvl; // a second click clears the level
    this.working.level = next;
    for (const { lvl: l, el } of this.levelChips) {
      el.toggleClass("is-active", l === next);
      el.setAttribute("aria-pressed", String(l === next));
    }
  }
}
