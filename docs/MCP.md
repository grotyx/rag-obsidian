# Claude Code / Codex MCP integration

**English** · [한국어](MCP.ko.md)

Version 0.5.0 introduced access to the vault currently open in Obsidian; 0.5.2 added the external
reference-summary workflow. Claude Code or Codex finds evidence and writes prose; the plugin
exposes its library, index, citation engine, and safe Markdown operations as MCP tools.

## How it works

```text
Claude Code / Codex
        │ MCP over stdio
        ▼
mcp-bridge.cjs (Node standard library only)
        │ authenticated request to 127.0.0.1
        ▼
running Obsidian plugin
        ├─ library / PubMed / search index
        ├─ create, edit, move, and trash Markdown
        └─ citeproc manuscript compilation
```

- Obsidian Desktop must remain open with this plugin enabled in the target vault.
- The MCP path **never calls Chat with library, the summary LLM, or the LLM reranker**. Claude
  Code or Codex performs all reasoning and generation.
- Only `search_library` and `rebuild_search_index` may call the configured embedding provider; `search_library` with `rerank: true` also calls OpenRouter's rerank endpoint. No MCP tool calls the plugin's LLM (so MCP never translates a query — write it in English).
- There is no account, remote MCP endpoint, persistent daemon, or standalone backend. The plugin
  listens only on a random `127.0.0.1` port and stops with Obsidian.
- Version 0.6.0 declares the complete plugin desktop-only because this bundle contains the
  Node-based MCP server.

## Connect a client

1. Open the target vault in Obsidian Desktop.
2. Go to **Settings → Refwright → External AI (MCP)**.
3. Enable **MCP access**.
4. Press **Connect** under **Connect Claude Code and Codex**. It runs `claude mcp add -s user …`
   and `codex mcp add …` for each tool installed on this computer (the Claude Code VS Code
   extension uses the same registration) and shows connected / already connected / not installed /
   failed per tool. An entry that already runs this vault's bridge with the same Node.js is left
   alone; any other `rag-obsidian` entry is replaced. It registers an absolute path to Node.js, which
   it needs (https://nodejs.org, or the one the ManuWright installer puts in `~/.manuwright/node`, which it prefers);
   press it again after moving the vault.
5. Start a new Claude Code or Codex session.

For other clients, or to do it by hand, copy the generated command or configuration instead: the
copy buttons quote the exact bridge and vault paths correctly.
After migrating from 0.5.x, copy the setup again because the plugin directory—and therefore the
bridge path—changed. The MCP server name `rag-obsidian` does not need to change.

### Claude Code

```bash
claude mcp add --transport stdio rag-obsidian -- node '/absolute/path/to/mcp-bridge.cjs' --vault '/absolute/path/to/vault'
claude mcp list
```

### Codex

Add the generated block to the Codex configuration:

```toml
[mcp_servers.rag-obsidian]
command = "node"
args = ["/absolute/path/to/mcp-bridge.cjs", "--vault", "/absolute/path/to/vault"]
```

To connect several vaults, give each server a distinct name and use the bridge/vault paths copied
from that vault's settings.

### OpenCode

Press **Copy OpenCode config** in settings, then paste the copied fragment inside the `mcp`
object of `~/.config/opencode/opencode.json`. Obsidian must be open with MCP enabled.

```json
{
  "rag-obsidian": {
    "type": "local",
    "command": ["node", "/absolute/path/to/mcp-bridge.cjs", "--vault", "/absolute/path/to/vault"],
    "enabled": true
  }
}
```

### Antigravity (agy)

Press **Copy Antigravity command** in settings, then run the copied command in a terminal.
Obsidian must be open with MCP enabled.

```bash
agy mcp add rag-obsidian node '/absolute/path/to/mcp-bridge.cjs' --vault '/absolute/path/to/vault'
```

## Recommended prompts

Search existing evidence:

```text
Find evidence in my Obsidian library about readmission risk after endoscopic spine surgery.
Check library_status first and use search_library more than once if needed. Cite every supported
claim with only the returned citekeys in [@citekey] form, then list the papers used.
```

Find and save papers:

```text
Search PubMed for cervical myelopathy frailty papers since 2023. Show the search_pubmed results
first. After I select papers, add each one with its explicit PMID, retrieve the best available
source, write a faithful structured English and Korean summary, and save it to the reference note.
```

`add_reference` accepts only an explicit DOI, `PMID:12345`, arXiv ID, or OpenAlex work ID. It
rejects bare numbers and titles so a fuzzy match cannot silently add the wrong paper.

### External summary workflow

For each selected paper, the client should perform this sequence:

```text
add_reference
  → get_reference_source
  → Claude Code / Codex writes Background, Methods, Results, Conclusions (+ optional Korean)
  → save_reference_summary
```

`get_reference_source` prefers a linked PDF's extracted text (the `## Full text (extracted)` stash
left by "Index linked PDF files" or PDF import) when it is substantial, then tries PMC open-access full
text when PMID/PMCID metadata identifies it, then falls back to the PubMed or stored metadata
abstract. It returns `sourceType` (`pdf-fulltext`, `pmc-fulltext`, `pubmed-abstract`, or
`stored-abstract`) and the current whole-note `hash`. The external client must use
only that returned text, preserve reported quantities and uncertainty, and pass both values to
`save_reference_summary`. The save replaces only `## Summary`, keeps `## Notes` and
`## Highlights`, and records `summary_source` and `summary_model` in frontmatter.

This is intentionally a two-tool operation around the external model: the MCP server cannot make
Claude/Codex generate text from inside a tool call, and it never redirects the request to the
Obsidian summary LLM. If the note changes while the model is writing, saving fails with
`CONTENT_CHANGED`; retrieve the source again before retrying.

To fill summaries for references that were already imported:

```text
Page through list_references and find entries whose summarySource is null. For each one, call
get_reference_source, write a source-grounded structured summary, and save it with
save_reference_summary. Process them sequentially and report any NO_SOURCE_TEXT failures.
```

Write with citations:

```text
Read Manuscripts/Review.md and strengthen the Outcomes section. Find evidence with search_library
and cite it as [@citekey]. Immediately before editing, use read_note to get the current hash, make
one precise replace_in_note call, then create a cited copy with compile_manuscript.
```

## Tools

| Tool | Purpose | Effect |
|---|---|---|
| `library_status` | Vault, plugin, and index status (`indexReady`, `rebuilding`, `indexComplete` — false when the last run stopped part-way) | Local read |
| `search_findings` | Individual results (effect size, p, CI, verbatim quote) from the notes' `## Evidence (extracted)` sections of the best-matching papers, reranked against the question | Embeddings + rerank call; read-only |
| `search_library` | Search the same BM25+vector index as Obsidian (keyword half expanded with the library's synonyms). Query in English; pass `rerank: true` for the hosted cross-encoder (recommended for evidence) | Embeddings; rerank call when asked; read-only |
| `rebuild_search_index` | Start an index update in the background (re-embeds only new or changed notes, drops deleted ones; a first run or a changed embedding model builds everything) and return at once (`started` / `already-running`); poll `library_status` until `indexReady` | Embeddings possible; index write |
| `list_references` | Page and filter reference metadata (year, author, status, tags, and the screening fields `kq`, `include`, `guideline`, `study_id`, `rob_overall`) | Read-only |
| `get_reference` | Read metadata and note content by citekey | Read-only |
| `get_reference_source` | Get a linked PDF's extracted text, else PMC full text, else the abstract, for external summarization | Network possible; read-only |
| `save_reference_summary` | Save the external model's structured summary under a hash guard | Edits a reference note |
| `save_reference_findings` | Save extracted findings (kind, outcome, effect, CI, p, ... + a required `quote`) into the note's `## Evidence (extracted)` section under a hash guard; every quote must occur verbatim in the same source `get_reference_source` returns (whitespace, quote marks, dashes and case ignored) or nothing is written; appends de-duplicated, `replace: true` rewrites the section | Network possible; edits a reference note |
| `list_tags` | List library tags and counts | Read-only |
| `search_pubmed` | Search PubMed (`limit` up to 150; `totalCount`/`truncated` report if the query matched more than was returned; `log: true` also writes a PRISMA-S search-log note under `Searches/` and returns `logPath`) | Network; creates a note only with `log` |
| `add_reference` | Add a paper from an explicit identifier, tagged with its PubMed MeSH headings and author keywords, plus optional `tags` (merged onto an existing duplicate too) | Network; creates or edits a note |
| `find_citing_papers` | Later papers citing one paper (`citekey`, or `identifier` DOI / `PMID:` / OpenAlex id), newest first from OpenAlex, flagged retracted / erratum / already in library; optional `limit`, `year_from` | Network (OpenAlex); read-only |
| `set_reference_fields` | Set screening fields (key questions, include/exclude/pending, evidence level, design, note), `guideline`, `study_id` (groups the reports of one study; notes are not merged) and risk-of-bias (`rob_tool`, `rob_overall`, `rob_note`; empty string clears) for a systematic-review workflow, stored as note fields (never tags; legacy mirrored tags are removed) | Edits a reference note |
| `list_notes` | Page through Markdown note paths | Read-only |
| `read_note` | Read a bounded range and return the whole-note SHA-256 | Read-only |
| `create_note` | Create a note and missing parent folders | Creates a note |
| `update_note` | Replace a whole note if its hash still matches | Edits a note |
| `replace_in_note` | Replace one exact literal span under a hash guard | Edits a note |
| `move_note` | Move/rename through Obsidian's file manager | Moves a note |
| `trash_note` | Move a note to Obsidian's trash | Destructive, recoverable per the vault's trash setting |
| `compile_manuscript` | Render `[@citekey]` and bibliography into a copy | Creates/updates output note |

The seven note tools (`list_notes` through `trash_note`) can be hidden: **Settings → External AI
(MCP) → Allow note editing tools**, off. Clients then see only the 14 library tools, and a direct
call to a hidden tool is refused with `UNKNOWN_TOOL`. Clients read the tool list when a session
starts, so start a new Claude Code / Codex / OpenCode session after changing it.

## Editing and deletion safeguards

- Tools can access only `.md` files inside the vault. Absolute paths, traversal, encoded traversal,
  and the vault's Obsidian configuration folder are rejected.
- Symlinks are checked by resolved OS path. Links leaving the vault are excluded from listings,
  search results, reads, and writes.
- `create_note` never overwrites an existing path.
- Edit, move, and trash tools require the whole-note SHA-256 returned by `read_note`. If Obsidian,
  sync, or another client changes the note, the operation stops with `CONTENT_CHANGED`.
- `replace_in_note` stops unless `old_text` occurs exactly once.
- `move_note` never overwrites and uses Obsidian's file manager, including its link-update setting.
- `trash_note` uses Obsidian's configured trash — recoverable only if the vault's "Deleted files"
  setting isn't set to permanently delete. Also review the external client's destructive-tool
  approval prompt.
- Reads are capped at 50,000 characters per call; writes at 2,000,000 characters. Writes are
  serialized.

## Local authentication

Each start creates a 256-bit session token. A mode-`0600` discovery file in the OS temporary
directory lets the bridge find the random port and token; neither appears in Claude/Codex config.
**Restart and rotate token** invalidates existing connections. **Stop server** or plugin unload
closes the port and removes discovery state.

The generated `mcp-bridge.cjs` lives beside the plugin's `main.js`, uses only Node built-ins, and
does not log vault content, API keys, or the token. This is a local same-user boundary; it cannot
protect against malicious software already able to inspect your user processes and temporary files.

## Troubleshooting

| Symptom | Action |
|---|---|
| Bridge cannot find Obsidian | Open the exact vault in Desktop, enable MCP, then restart the client |
| `CONNECTION_CLOSED` and no `mcp-bridge.cjs` on Windows | Update to 0.5.1 or later, reload Obsidian, then toggle MCP off/on |
| `ECONNREFUSED` or authentication failure | **Restart and rotate token**, then restart the client |
| `INDEX_BUILDING` | No index existed (search started building it) or one is being built: poll `library_status` until `rebuilding` is false, then search again. A write returning `indexQueued: false` means no index exists yet |
| `CONTENT_CHANGED` | Read again, review the current text, and retry with the new hash |
| `NO_SOURCE_TEXT` | The reference has neither retrievable PMC text nor an abstract; summarize only after supplying a source |
| `INVALID_PATH` | Use a vault-relative `.md` path outside config/external symlinks |
| `ALREADY_EXISTS` | Choose another path, or read existing compiled output and pass its expected hash |
| PubMed rate/error messages | Check the PubMed API key and contact e-mail in plugin settings |
| Plugin unavailable on mobile | Expected: version 0.6.0 is desktop-only |

To disconnect permanently, remove the `rag-obsidian` entry from the external client and disable
**MCP access** in Obsidian.
