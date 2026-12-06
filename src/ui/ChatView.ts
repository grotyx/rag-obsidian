import { citedNumbers } from "../util/anchors";
import { ItemView, WorkspaceLeaf, Notice, MarkdownRenderer, normalizePath } from "obsidian";
import type ScholarRagPlugin from "../../main";
import { RagChat, RagAnswer, AnswerSource, ChatTurn } from "../chat/rag";
import { anchorsToCitekeys } from "../cite/bibliography";
import { describeFilters } from "../index/store";
import { suffixedPath } from "../data/searchLog";
import { FilterRow } from "./FilterRow";
import { activatable } from "./RelatedView";
import { formatCitation } from "../cite/format";
import { rec, arr } from "../util/json";
import { sanitizeModelMarkdown, chatNotePath } from "../util/sanitize";
import { localDate } from "../data/reference";

export const VIEW_TYPE_CHAT = "rag-obsidian-chat";

const MAX_TURNS = 50; // messages kept on disk
const CONTEXT_TURNS = 8; // messages replayed to the model (unchanged prompt budget)

export class ChatView extends ItemView {
  private plugin: ScholarRagPlugin;
  private rag: RagChat;
  private history: ChatTurn[] = [];
  private logEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private filterRow!: FilterRow;
  private sendBtn!: HTMLButtonElement;
  private epoch = 0; // bumped by Clear chat: an answer that was in flight must not come back
  private pending = false;

  constructor(leaf: WorkspaceLeaf, plugin: ScholarRagPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.rag = new RagChat(plugin.indexManager, plugin.library, plugin.settings, plugin.citationGraph);
  }

  getViewType(): string {
    return VIEW_TYPE_CHAT;
  }
  getDisplayText(): string {
    return "Chat";
  }
  getIcon(): string {
    return "messages-square";
  }

  async onOpen(): Promise<void> {
    const c = this.contentEl;
    c.empty();
    c.addClass("rag-obsidian-chat");

    this.logEl = c.createDiv({ cls: "srag-chat-log" });
    // Scopes the next question only — view-local, never stored with the chat log.
    this.filterRow = new FilterRow(c, this.plugin);

    const composer = c.createDiv({ cls: "srag-chat-composer" });
    this.inputEl = composer.createEl("textarea", {
      cls: "srag-chat-input",
      attr: { rows: "2", placeholder: "Ask your library…  (Enter to send, Shift+Enter for newline)" },
    });
    const send = (this.sendBtn = composer.createEl("button", { text: "Send", cls: "mod-cta" }));
    send.onclick = () => void this.send();
    const clear = composer.createEl("button", { text: "Clear", attr: { "aria-label": "Clear chat" } });
    clear.onclick = () => void this.clear();
    this.inputEl.addEventListener("keydown", (e) => {
      // Enter that confirms an IME composition (Korean, Japanese, Chinese) must not send the question.
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void this.send();
      }
    });

    await this.loadHistory();
    if (!this.plugin.indexManager.ready) {
      this.notReadyBubble();
    } else if (!this.history.length) {
      this.bubble("system", "Ask a question — answers are grounded in your reference notes with [n] citations.");
    }
    await this.replay();
  }

  async onClose(): Promise<void> {
    this.contentEl.empty();
  }

  // ---- persistence (plugin dir, next to the index — never in data.json settings) ----

  private historyPath(): string {
    const dir = this.plugin.manifest.dir ?? `.obsidian/plugins/${this.plugin.manifest.id}`;
    return normalizePath(`${dir}/chat.json`);
  }

  private async loadHistory(): Promise<void> {
    try {
      const adapter = this.app.vault.adapter;
      const path = this.historyPath();
      if (!(await adapter.exists(path))) return;
      const raw: unknown = JSON.parse(await adapter.read(path));
      this.history = arr(raw)
        .filter((t): t is ChatTurn => {
          const r = rec(t);
          return (
            typeof r.content === "string" &&
            (r.role === "user" || r.role === "assistant") &&
            (r.sources === undefined || Array.isArray(r.sources)) &&
            (r.filterSummary === undefined || typeof r.filterSummary === "string")
          );
        })
        .slice(-MAX_TURNS);
    } catch {
      this.history = []; // a truncated/corrupt log just starts the conversation over
    }
  }

  private async saveHistory(): Promise<void> {
    try {
      await this.app.vault.adapter.write(this.historyPath(), JSON.stringify(this.history));
    } catch (e) {
      new Notice(`Could not save chat history: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async replay(): Promise<void> {
    for (let i = 0; i < this.history.length; i++) {
      const turn = this.history[i];
      if (turn.role === "user") {
        this.bubble("user", turn.content);
        continue;
      }
      const sources = this.sourcesFor(turn.sources ?? []);
      await this.renderAnswer({ text: turn.content, sources }, this.questionBefore(i), turn.filterSummary);
    }
  }

  private async clear(): Promise<void> {
    this.epoch++;
    this.history = [];
    this.logEl.empty();
    const adapter = this.app.vault.adapter;
    const path = this.historyPath();
    if (await adapter.exists(path)) await adapter.remove(path);
    this.filterRow.clear();
    this.bubble("system", "Chat cleared.");
  }

  /** The user question a stored assistant turn answered ("" if the log starts mid-conversation). */
  private questionBefore(i: number): string {
    const prev = this.history[i - 1];
    return prev && prev.role === "user" ? prev.content : "";
  }

  /** Rebuild the numbered source list of a stored answer from its citekeys. */
  private sourcesFor(citekeys: string[]): AnswerSource[] {
    const style = this.plugin.settings.citeStyle;
    return citekeys.map((ck, i) => {
      const item = this.plugin.library.getItem(ck);
      return {
        n: i + 1,
        citekey: ck,
        title: item?.title ? String(item.title) : ck,
        formatted: item ? formatCitation(item, style) : ck,
      };
    });
  }

  private bubble(role: "user" | "assistant" | "system", text: string): HTMLElement {
    const el = this.logEl.createDiv({ cls: `srag-bubble srag-${role}` });
    el.createSpan({ text });
    this.logEl.scrollTop = this.logEl.scrollHeight;
    return el;
  }

  private async send(): Promise<void> {
    const query = this.inputEl.value.trim();
    if (!query || this.pending) return;
    this.inputEl.value = "";
    this.bubble("user", query);
    const epoch = this.epoch;
    this.pending = true;
    this.sendBtn.disabled = true;

    const thinking = this.bubble("assistant", "…");
    try {
      const filters = this.filterRow.filters();
      const ans = await this.rag.answer(query, this.history.slice(-CONTEXT_TURNS), filters);
      const summary = describeFilters(filters);
      thinking.remove();
      if (epoch !== this.epoch) return; // chat was cleared while this answer was in flight
      const rendered = await this.renderAnswer(ans, query, summary);
      // Clear may have run while the Markdown renderer was awaited: drop the late bubble, keep history empty.
      if (epoch !== this.epoch) {
        rendered.remove();
        return;
      }
      this.history.push({ role: "user", content: query });
      // Keep this turn's source order so follow-up turns can resolve its [n] anchors, and
      // the filter label so a replayed answer still shows the scope it was answered in.
      this.history.push({
        role: "assistant",
        content: ans.text,
        sources: ans.sources.map((s) => s.citekey),
        ...(summary ? { filterSummary: summary } : {}),
      });
      if (this.history.length > MAX_TURNS) this.history = this.history.slice(-MAX_TURNS);
      await this.saveHistory();
    } catch (e) {
      thinking.remove();
      if (!this.plugin.indexManager.ready) {
        this.notReadyBubble();
        return;
      }
      if (epoch !== this.epoch) return;
      const msg = e instanceof Error ? e.message : String(e);
      this.bubble("system", `⚠ ${msg}`);
      if (!this.inputEl.value) this.inputEl.value = query; // keep the question so a retry is one click
    } finally {
      this.pending = false;
      this.sendBtn.disabled = false;
    }
  }

  /** Chat needs the embedding index; building it is one click from here rather than a
   *  trip to the search pane, which is where users were previously sent. */
  private notReadyBubble(): void {
    const el = this.bubble("system", "Search index not built yet — chat answers come from it.");
    const btn = el.createEl("button", { text: "Build index", cls: "mod-cta" });
    btn.onclick = async () => {
      btn.disabled = true;
      await this.plugin.rebuildIndex();
      if (this.plugin.indexManager.ready) {
        el.remove();
        this.bubble("system", "Index ready — ask a question.");
      } else {
        btn.disabled = false;
      }
    };
  }

  private async renderAnswer(ans: RagAnswer, question: string, filterSummary = ""): Promise<HTMLElement> {
    const wrap = this.logEl.createDiv({ cls: "srag-bubble srag-assistant" });
    const body = wrap.createDiv({ cls: "srag-answer" });
    // Neutralize embeds and loading HTML before rendering (`![[…]]` → `[[…]]`, `<img>`/`<iframe>`
    // dropped): model output steered by a malicious note could otherwise auto-load an external
    // resource (exfil beacon) or transclude a private note. History keeps ans.text as is.
    const safeText = sanitizeModelMarkdown(ans.text);
    await MarkdownRenderer.render(this.app, safeText, body, "", this);

    if (ans.sources.length) {
      const src = wrap.createDiv({ cls: "srag-sources" });
      src.createDiv({
        cls: "srag-sources-head",
        text: filterSummary ? `Sources (${filterSummary})` : "Sources",
      });
      const cited = citedNumbers(ans.text);
      const used = ans.sources.filter((s) => cited.has(s.n));
      // Sources the answer cites come first; the rest are marked as retrieved only. Nothing cited
      // (no [n] in the text): list them all as before.
      const row = (s: AnswerSource): void => {
        const r = src.createDiv({ cls: "srag-source" });
        r.createSpan({ cls: "srag-source-n", text: `[${s.n}]` });
        r.createSpan({ cls: "srag-source-text", text: ` ${s.formatted}` });
        activatable(r, () => void this.openCitekey(s.citekey));
      };
      if (!used.length) ans.sources.forEach(row);
      else {
        used.forEach(row);
        const rest = ans.sources.filter((s) => !cited.has(s.n));
        if (rest.length) {
          src.createDiv({ cls: "srag-sources-head", text: "Also retrieved (not cited in the answer)" });
          rest.forEach(row);
        }
      }
    }
    const save = wrap.createEl("button", { cls: "srag-save-answer", text: "Save as note" });
    save.onclick = () =>
      void this.saveAnswer(question, ans.text, ans.sources.map((s) => s.citekey));
    this.logEl.scrollTop = this.logEl.scrollHeight;
    return wrap;
  }

  /** Write one answer to `Chat/<date> <question>.md` with its `[n]` anchors rewritten to
   *  `[@citekey]`, so "Update bibliography" can finish the draft. */
  private async saveAnswer(question: string, text: string, citekeys: string[]): Promise<void> {
    const folder = "Chat";
    if (!this.app.vault.getAbstractFileByPath(folder)) {
      await this.app.vault.createFolder(folder).catch(() => {});
    }
    const out = `## Question\n\n${question}\n\n## Answer\n\n${sanitizeModelMarkdown(anchorsToCitekeys(text, citekeys))}\n`;
    // Never overwrite an earlier answer to the same question: -2, -3 … until the name is free.
    // Check the name writeAndOpen will really use (it rewrites `?` `:` etc.), not the raw one.
    const path = chatNotePath(folder, localDate(), question); // local date, not the UTC one
    let n = 1;
    while (this.app.vault.getAbstractFileByPath(normalizePath(suffixedPath(path, n)))) n++;
    await this.plugin.writeAndOpen(suffixedPath(path, n), out);
  }

  /** Command entry point: save the most recent answer in this pane. */
  async saveLastAnswer(): Promise<void> {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const turn = this.history[i];
      if (turn.role !== "assistant") continue;
      await this.saveAnswer(this.questionBefore(i), turn.content, turn.sources ?? []);
      return;
    }
    new Notice("No answer to save yet");
  }

  private async openCitekey(citekey: string): Promise<void> {
    const file = this.plugin.library.getFile(citekey); // note filename ≠ citekey
    if (file) await this.app.workspace.getLeaf(false).openFile(file);
    else new Notice(`Note not found: ${citekey}`);
  }
}
