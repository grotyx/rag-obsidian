import {
  Editor,
  EditorPosition,
  EditorSuggest,
  EditorSuggestContext,
  EditorSuggestTriggerInfo,
  TFile,
} from "obsidian";
import type ScholarRagPlugin from "../../main";
import { RefEntry } from "../data/library";
import { citeTrigger } from "./bibliography";

/** Type `@` in any note → autocomplete library citekeys → inserts `[@citekey]`. */
export class CitationSuggest extends EditorSuggest<RefEntry> {
  constructor(private plugin: ScholarRagPlugin) {
    super(plugin.app);
  }

  onTrigger(cursor: EditorPosition, editor: Editor, _file: TFile | null): EditorSuggestTriggerInfo | null {
    const line = editor.getLine(cursor.line).slice(0, cursor.ch);
    const t = citeTrigger(line);
    if (!t) return null;
    return {
      start: { line: cursor.line, ch: t.at },
      end: cursor,
      query: t.query,
    };
  }

  getSuggestions(ctx: EditorSuggestContext): RefEntry[] {
    const q = ctx.query.toLowerCase();
    return this.plugin.library
      .cachedEntries()
      .filter((e) => `${e.citekey} ${e.title} ${e.authorsAll ?? e.authors}`.toLowerCase().includes(q))
      .slice(0, 20);
  }

  renderSuggestion(e: RefEntry, el: HTMLElement): void {
    el.addClass("srag-suggestion");
    el.createDiv({ cls: "srag-sug-key", text: e.citekey });
    el.createDiv({ cls: "srag-sug-meta", text: `${e.authors} · ${e.year} · ${e.title}` });
  }

  selectSuggestion(e: RefEntry): void {
    const ctx = this.context;
    if (!ctx) return;
    let { start, end } = ctx;
    const line = ctx.editor.getLine(start.line);
    const t = citeTrigger(line.slice(0, end.ch));
    if (!t) return;
    const key = `${t.suppress ? "-" : ""}@${e.citekey}`;
    if (!t.wrap) {
      ctx.editor.replaceRange(key, start, end); // inside an open `[…]`: no nested brackets
      return;
    }
    if (t.bracket) {
      // user already typed '[' (and maybe ']') — replace them so we don't double-bracket
      start = { line: start.line, ch: start.ch - 1 };
      if (line[end.ch] === "]") end = { line: end.line, ch: end.ch + 1 };
    }
    ctx.editor.replaceRange(`[${key}]`, start, end);
  }
}
