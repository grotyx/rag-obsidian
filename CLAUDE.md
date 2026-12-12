# Refwright — Project Rules (orchestrator)

> Display name: **Refwright** (was "Academic Paper Citation Manager" through 0.8.2) · plugin id:
> `academic-paper-citation-manager` (`rag-obsidian` through 0.5.2; see the 0.6 migration guide).

**Version**: 0.11.12 · **Status**: Community-ready desktop build + live-vault Claude Code/Codex MCP
**Docs**: [README](README.md) (user) · [User guide](docs/manual/README.md) (screenshots, en/ko/zh/ja/es; `scripts/manual/capture.py` reshoots them) · [MCP](docs/MCP.md) (Claude Code/Codex) · [PLAN](PLAN.md) (design/roadmap) · [CHANGELOG](CHANGELOG.md)

> This file orchestrates the project for any future session. Read it first when resuming.

## What this is

A **standalone, local-first, AI-native bibliography manager for Obsidian** — a Zotero/EndNote
replacement where **markdown (CSL-JSON frontmatter) is the database**, with semantic search,
citation-grounded chat, a citation graph, and PDF import layered on top. Pure TypeScript
Obsidian Desktop plugin, no backend, no Zotero dependency.

Born from a separate `rag_research` project (a Neo4j+Python medical GraphRAG system):
the *concepts* were ported to TS, generalized beyond medicine, and put inside Obsidian. No code
is shared — see PLAN.md §8 for what was ported conceptually.

## Locked decisions (do not silently revert)

| Decision | Choice |
|---|---|
| Architecture | Pure Obsidian plugin (TypeScript), local-first; optional desktop MCP uses an ephemeral authenticated loopback server, never a remote/standalone backend |
| Bib source of truth | One markdown note per reference, CSL-JSON field names in YAML frontmatter |
| Domain | General academic (domain-agnostic core) |
| Goal | Personal tool first, open-source later |

## Architecture / data flow

```
Add by DOI/PMID/arXiv ─┐                         ┌─ LibraryView (browse/filter)
Import PDF ────────────┤→ References/<citekey>.md │─ SearchView (hybrid retrieve)
                       │  (CSL-JSON frontmatter)  │─ ChatView (cited answers)
                       └──────────┬───────────────┘─ RelatedView (citation graph)
                                  ▼
        chunk (contextual prefix [title|section|year])
                                  ▼
        EmbeddingProvider → VectorStore (BM25 + vector bank)  ← persisted to plugin dir
                                  ▼
        retrieve top-K → LLMClient → answer with [n] anchors → citeproc/format → sources
        OpenAlex referenced_works → CitationGraph (related / coupled / "missing")

Claude Code / Codex → generated stdio bridge → authenticated 127.0.0.1 MCP server
                    → library/index/vault/cite engine (no plugin LLM calls)
```

## Module map (`src/`)

| File | Responsibility |
|---|---|
| `types.ts` | `ScholarRagSettings`, `DEFAULT_SETTINGS`, CSL-JSON types, enums |
| `settings.ts` | Settings tab UI (Library / Retrieval / Chat / Citation graph / Writing) |
| `data/reference.ts` | citekey generation, CSL-JSON → markdown note builder |
| `data/library.ts` | CRUD over `References/` (`createReference` runs one at a time and reads the citekey of notes the metadata cache has not parsed, so keys stay unique), `getItem`/`getFile` (by frontmatter citekey, **not** filename), `entries()` single-pass scan (`list()` delegates), `findDuplicate` (add-time; DOI / PMID / OpenAlex id / title via `matchKeys`, session registry honoured only while the note still carries that key) + `matchKeys`/`duplicateGroups` (report, groups on any shared identifier) + `BackfillScope`/`inScope` (pure filter for fill-gaps scoping) |
| `data/pdfMatch.ts` | `matchPdf` — PDF ↔ reference by file name = citekey, then DOI / PMID / title+year in the first 4,000 chars only (reference lists name other papers) |
| `data/findings.ts` | `parseFindings` / `findingText` / `evidenceSection` / `saveFindings` + `quoteInSource` (the one writer, shared by merge and MCP `save_reference_findings`, which rejects any quote not found verbatim in the source) — the `## Evidence (extracted)` callout (Dataview `[key:: value]` fields + verbatim quote per finding); read by MCP `search_findings`, excluded from chunking by `index/chunker.ts` |
| `data/screening.ts` | `applyScreening` — the one screening write (kq / include / level / design / note / guideline, stored in fields only — never mirrored into tags; legacy mirrored tags are dropped when their field is set), shared by the MCP `set_reference_fields` tool and the Screening pane; include needs ≥1 KQ |
| `data/searchLog.ts` | `searchLogNote` / `parseSearchLog` / `searchLogTotals` — one Markdown record per PubMed search run under `Searches/` (`type: search-log`; query, date, filters, total, returned / imported PMIDs), written by the PubMed modal on import and by MCP `search_pubmed` with `log: true`; PRISMA lists them |
| `data/watches.ts` + `commands/watches.ts` | literature watches (`settings.watches`): PubMed since-date (`datetype=edat`) and OpenAlex citing-since queries, library de-dup, `Watches/Digest <date>.md` with `obsidian://refwright-add` links; `lastChecked` advances only on success |
| `data/verify.ts` + `ui/VerifyFindingsModal.ts` | "Verify findings in this note": `locateQuote` over per-page PDF text (`extractPdfPages`), open at `#page=N`, `setFindingFields` writes `verified::` / `page::` |
| `util/capture.ts` + `util/bookmarklet.ts` | `refwright-add` URI handler (`captureId` validates; opens the Add modal, never adds silently), bookmarklet built from `findPaperId` source, `uniquePath` for external PDF import |
| `data/snowball.ts` | `aggregateSnowball` / `snowballMarkdown` — backward + forward citation candidates of included records, de-duplicated against the library and ranked by links (`commands/snowball.ts` runs the OpenAlex lookups) |
| `data/rob.ts` | `robMarkdown` — the risk-of-bias summary note (one table per `rob_tool`, counts, included records not yet assessed); `commands/rob.ts` picks the scope |
| `data/prisma.ts` | `prismaCounts` / `prismaMarkdown` — PRISMA 2020 numbers and the Mermaid + table note (`commands/prisma.ts` gathers the records) |
| `data/merge.ts` | duplicate merge logic: `pickKeeper`, `mergeFrontmatter`, `mergeBodies` (`renameCiteKeys` lives in `cite/bibliography.ts`) |
| `ingest/metadata.ts` | `detectId` + Crossref / PubMed / arXiv fetchers → CSLItem |
| `ingest/ncbi.ts` | the one queue every E-utilities request waits in (3/s, 10/s with a key) |
| `ingest/pdf.ts` | bundled pinned pdfjs (dynamic evaluation disabled; injectable loader) text extraction + `findIdentifier` |
| `ingest/pdfImport.ts` | PDF → text → metadata (id-fetch or LLM) → dedup → note + stash text |
| `ingest/pdfStash.ts` | the one writer of the `## Full text (extracted)` stash (`stashRange`: heading on its own line, ends at the next `#`/`##` heading — shared by readers, writers, merge and MCP): `hasStashedText` / `appendStash` (idempotent, `STASH_MAX_CHARS` 200k cap + `…[truncated]`, the same cap `extractPdfText` stops at) / `resolvePdfLink` (`pdf:` frontmatter → linkpath, `#anchor`/`|alias` stripped) |
| `ingest/pubmedSearch.ts` | esearch/esummary + one `fetchPubmedRecord` efetch (abstract + MeSH + keywords + PMC id), PMC full text, `buildTags` (MeSH-first, tops up to `MIN_TAGS`, verifies suggestions against the MeSH database) |
| `ingest/summarize.ts` | structured-section summary (+ MeSH terms) from an LLM, language controlled by `summaryLanguage` (`en` / `ko` / `en+ko` default / free text) via `buildSysPrompt`; `maxTokens` 8192 |
| `ingest/unpaywall.ts` | `findOpenAccess` — scans every `oa_locations` entry for a PDF; requires a contact e-mail |
| `ingest/retraction.ts` | `checkRetraction` via OpenAlex `is_retracted` (+ "RETRACTED:" title guard) |
| `ingest/import.ts` | BibTeX / RIS / `.nbib` / CSL-JSON parsing → CSLItem[] |
| `ingest/zotero.ts` | Zotero 7 local API (`127.0.0.1:23119`, needs Zotero's "allow other applications"): collections ("Parent / Child" paths) + `format=csljson` items, paged; parsing is pure (`parseCollections`, `parseCslPage`) |
| `index/embedding.ts` | `EmbeddingProvider` interface + factory |
| `util/json.ts` | narrowing helpers for external JSON and frontmatter: `str`, `num`, `rec`, `arr`, `optStr`, `text` (numbers from unquoted YAML survive), `numLike`, `isNumberArray` — use these instead of `any` |
| `util/nodeTypes.ts` | minimal local types for the Node APIs the desktop-only files call, plus `nodeRequire<T>()`; `tsconfig` has `"types": []`, so the Community review's no-`@types/node` lint is what `npm run lint` sees. Exception: `child_process` is required directly so static scanners see it |
| `util/pool.ts` | `mapPool` bounded concurrency + `POOL_WIDTH` (15, sized for the LLM wait) + `poolWidth(settings)` (3 for the CLI providers) — the network/LLM half of a batch; vault writes stay sequential. Takes an optional `AbortSignal`: cancelling lets in-flight items finish, starts no new ones, and still resolves (unstarted slots come back empty) |
| `index/providers/{ollama,openai}.ts` | embedding backends |
| `index/chunker.ts` | contextual-prefix chunking, frontmatter helpers (`yearFromIssued`, `authorNames`), `chunkHash` (reindex change detector) |
| `index/store.ts` | `VectorStore`: rows shared by the packed `Float32Array` **vector bank** (L2-normalized) and `TextIndex` (BM25) — no Orama at runtime. `search` fuses them like Orama's hybrid (text/max + vector/max, 0.5 each) except **gated**: a text hit gets the vector half only inside the vector arm's top `vectorArm` (500); `gatedFusion=false` reproduces Orama exactly (parity test). Hits carry a `vector` view (internal; `IndexManager.search` strips it). Persist format (`INDEX_SCHEMA` 4): generation files `docs-<gen>.json` (+ `docs-<gen>-<n>.json` parts of ≤64M chars, `meta.docParts`, read one at a time) + `vectors-<gen>.f32`, then `meta.json` (with `gen`) last as the one commit point; a persist deletes only generations this process wrote or loaded (`staleIndexFiles`) — a synced folder may hold another computer's live generation; a meta without `gen` reads the legacy `docs.json` / `vectors.f32`; vectors are written in ≤64 MB `vectorSlices` (needs `FileIO.appendBinary`, Obsidian 1.12.3+; else one buffer); `SearchFilters` (year range, tag AND, author; `included` / `design` / `excludeRetracted` are checked per reference via `referenceAllowed` — chat excludes retracted by default; `IndexManager.search` turns them into an allowed-citekey set passed to `VectorStore.search`, which intersects it with the row mask **before** either arm truncates) + `describeFilters`. `load` validates rows against `meta.chunkIds`, indexes one part at a time and only marks the store ready when every part checked; any failure resets it |
| `index/textIndex.ts` | pure BM25 index mirroring Orama 3.1's tokenizer/scoring (k 1.2, b 0.75, d 0.5, prefix match, per-field df, `tagText` ×1.5): postings and doc fields live in typed arrays / one UTF-8 byte store, lazy removal + compaction — ~45 MB of heap at 106k chunks (Orama took ~1.85 GB) |
| `index/localFiles.ts` | `FileIO` (the vault adapter or `NodeFileIO` over fs.promises; `list` + optional `appendBinary`) + `cacheRoot`/`localIndexDir` — where the index lives when `indexLocal` keeps it out of a synced vault |
| `index/manager.ts` | build / incremental reindex / search / persist orchestration (all mutations serialized; unchanged notes skip re-embedding); `search` over-fetches ×3 and thins via `capPerReference`; `search(query, filters, k, {rerank, translate})`: optional LLM translation of non-English queries (`translator`, injected by main.ts, cached; MCP passes `translate:false`), query expansion of the BM25 term only (`expand`, `addMeshHeadings`, thesaurus at `<pluginDir>/mesh-thesaurus.json`), optional MMR, hosted rerank |
| `index/rerank.ts` | retrieval quality, no Obsidian imports: `capPerReference` (≤3 chunks per reference, tops back up from the spill so k is still returned), `rerankHits`/`buildRerankUser`/`parseRerankOrder` (optional LLM reranker behind `llmRerank`; any failure falls back to retrieval order), `coupledCandidates` (citation-graph papers coupled to a top hit, offered to the reranker as unscored candidates via the `CoupledLookup`/`CandidateLookup` shapes `chat/rag.ts` adapts the real `CitationGraph`/`Library` to); `mmr` (λ 0.7 over bank vectors) and `hostedRerank`/`parseRerankResponse` (OpenRouter `/rerank`, default `voyageai/rerank-3-lite`; `null` on any failure → retrieval order) |
| `index/expand.ts` | pure query expansion: `parseVocabulary` (user JSON vocabulary, any language), `buildExpander` (longest-match, Hangul substring / Latin word-edge matching, ≤12 added terms, label qualifiers stripped), `expandedTerm`, `isForeignQuery` |
| `index/thesaurus.ts` | `MeshThesaurus`: NLM entry terms per MeSH heading via esearch+esummary db=mesh through `ncbiGate`; resumable, cancellable cache |
| `graph/openalex.ts` | OpenAlex client (`resolveWork`, `fetchTitles`, `citingWorks` — later papers citing a work, newest first, via `filter=cites:`; `parseCitingPage` is the pure parser) |
| `graph/citations.ts` | citation graph build + `referencesInLibrary`/`citedByInLibrary`/`coupled`/`missingFrequent` + `refIds` (raw cited ids, for the map's dashed nodes) + incremental upkeep: `enqueue` (debounced, one OpenAlex lookup per newly added note, no-op until the graph has been built once), `prune` (drops nodes whose note is gone), `onChange` (views redraw when either fires) |
| `graph/layout.ts` | `layoutGraph` — deterministic force-directed layout (circle seeding, no RNG) + `topByDegree` node cap; pure math behind the Related pane's SVG map |
| `llm/cli.ts` | `codex` / `opencode` providers: spawns the logged-in CLI from an empty temp dir with its user config skipped (`--ignore-user-config`, `XDG_CONFIG_HOME`), prompt on stdin; `cliCandidates` (codex / opencode / claude) probes install folders because Obsidian from the Dock lacks the shell PATH |
| `llm/client.ts` | provider-agnostic chat (Anthropic / OpenAI / Ollama) via `requestUrl`, with 429/5xx backoff; `noReasoning` sends OpenRouter's `reasoning:{enabled:false}` (that host only — a plain OpenAI endpoint 400s on the unknown field) |
| `chat/rag.ts` | retrieve (under optional `SearchFilters`) → number sources → [n] grounded answer → resolve citations |
| `cite/csl.ts` | citeproc-js rendering: bundled styles + CSL-repo fetch/cache, per-note `csl:` override |
| `cite/format.ts` | CSL-JSON → APA / Vancouver / Plain (lightweight fallback; `cite/csl.ts` is primary) + `citeTooltip` (hover text) |
| `cite/itemMemo.ts` | `itemMemo(getItem)` — per-citekey item lookup with a memo (misses too) for the reading-view and editor renderers, so a render looks up only the cited keys instead of scanning the library |
| `cite/clusters.ts` | `citeClusters` — `[@…]` ranges in a note, skipping fenced and inline code (pure; the editor uses it) |
| `cite/editorCite.ts` | CodeMirror extension: Live Preview widgets with the note's CSL labels (source shown when the cursor touches one) + hover tooltip in every mode; `setCiteLabel` shared with reading view. Relies on `citeMapFor` returning the same promise until the cache is dropped |
| `cite/styleIndex.ts` | `parseStyleIndex` — Zotero's `styles.json` → `{id, title, short, format}` for the style picker |
| `cite/bibliography.ts` | citation grammar shared by every renderer: `extractCitekeys`, `citePattern`/`keysInCite`, `replaceCitations` (skips code), `resolveCluster` (all keys or none), `anchorsToCitekeys` (chat `[n]` → `[@key]` clusters), `splitAtReferences`, `buildBibliography`, `inTextLabel` |
| `cite/export.ts` | library → BibTeX / RIS / CSL-JSON |
| `cite/suggest.ts` | `@`-autocomplete EditorSuggest → inserts `[@citekey]` |
| `commands/library.ts` | dashboard, duplicates, reading queue, status, citation-count backfill, enrich, rename tag, export, citation network, suggest related |
| `write/evidence.ts` | `paragraphsOf` (prose paragraphs above `## References`, with offsets + `cited`; headings/fences/frontmatter/comments/callouts/tables skipped), `looksLikeClaim` heuristic, `unsupportedClaims`, `rankHits` (chunk hits → one row per citekey), `citationInsertion`/`citationEdit` (where a new `[@key]` goes: inside the sentence, merged into a known cluster) |
| `commands/writing.ts` | update bibliography, compile manuscript, copy citation, annotated bibliography, suggest citations for selection, find unsupported claims |
| `commands/openaccess.ts` | Unpaywall lookup, OA PDF download (+ stashes the saved PDF's text), retraction check, PDF highlight extraction |
| `commands/pdfs.ts` | `indexLinkedPdfs` / `indexLinkedPdfActive` — extract + stash the text of linked PDFs that have none (pool width 2: pdfjs is CPU-bound in the renderer; writes sequential, one note written as its text lands) + `findPdfFile`, the one resolver (`pdf:` link → `PDFs/<citekey>.pdf`) shared with `commands/openaccess.ts` |
| `commands/evidenceExport.ts` | "Export evidence table (CSV)": `evidenceCsv` (BOM, RFC 4180, values verbatim; reference columns + union of finding keys + quote) over `collectEvidenceRows` for all / folder / tag |
| `commands/merge.ts` | `mergeDuplicateGroups` — merge, rewrite `[@old]` across the vault, trash the others; skips a group whose files changed since the modal opened |
| `commands/backfill.ts` | `backfillSummaries` — summaries + MeSH tags for notes added without them, scoped via `BackfillScope`/`inScope` (`src/data/library.ts`) to all, one note, a folder, or a tag |
| `commands/summaries.ts` | re-summarize one note, or every note whose `summary_model` is not the current one |
| `commands/search.ts` | `buildMeshSynonyms` — entry terms for tags used by ≥5 references + stored `mesh_terms` ("Build MeSH synonym list for search") |
| `mcp/protocol.ts` | minimal JSON-RPC/MCP initialize, tools/list and tools/call contract |
| `mcp/bridge.ts` | source generator for the standalone Node stdio bridge written beside `main.js` |
| `mcp/http.ts` | desktop-only authenticated loopback lifecycle, discovery file, setup snippets, realpath containment |
| `mcp/connect.ts` | "Connect Claude Code and Codex" (Settings → External AI): `mcp get` first — an entry already running this bridge with this node is left untouched ("already connected"); otherwise `claude mcp add -s user` / `codex mcp add` for each installed CLI (earlier `rag-obsidian` entry removed first), `node` registered by absolute path (`nodeCandidates`: Dock-launched Obsidian lacks the shell PATH); argv builders, probe lists and the summary are pure |
| `mcp/vault.ts` | Markdown-only vault CRUD, pagination, hash-based concurrency checks, serialized writes |
| `mcp/service.ts` | library/PubMed/search/writing tool schemas and dispatch, including `add_reference` (tags a new note with its PubMed MeSH headings + author keywords, no LLM) and external source-read/summary-save (`get_reference_source` prefers a linked PDF's stashed extracted text over PMC full text over the abstract) and `find_citing_papers` (OpenAlex `citingWorks`, injectable dep) and `set_reference_fields` (screening kq/include/level/design/screening_note/guideline and rob_tool/rob_overall/rob_note, fields only; `list_references` filters on kq/include/guideline); deliberately bypasses chat/summary/rerank LLM paths |
| `write/docx.ts` + `write/pandoc.ts` | "Export manuscript to Word": Pandoc with the bundled `styles/manuscript-reference.docx` (esbuild `.docx` binary loader); `pandocCandidates` is the pure probe list |
| `write/refcheck.ts` | `referenceProblems` / `refcheckReport` for "Check references in this manuscript" — grouped by severity: retracted; missing DOI/PMID, preprint, metadata gaps; not yet retraction-checked, thin evidence (no summary or stashed text) |
| `write/manuscript.ts` | pure citation compilation shared by the Obsidian command and MCP output-copy tool |
| `ui/{LibraryView,SearchView}.ts` | sidebar panes |
| `ui/ScreeningView.ts` | one-record-at-a-time screening pane (scope, status filter, decisions, KQ/level/design, keyboard), mtime-guarded writes via `applyScreening` |
| `ui/libraryFilter.ts` | `filterAndSort` for the Library pane (sort keys, quick-filter chips, missing values last) |
| `ui/FilterRow.ts` | the year-range / author / tag-chip filter row shared by `SearchView` and `ChatView` (`new FilterRow(host, plugin)` → `.filters(): SearchFilters`, `.clear()`); state is pane-local and never persisted |
| `ui/RelatedView.ts` | citation-graph pane: SVG map (`graph/layout.ts`, ≤40 nodes; dashed node → `AddReferenceModal` prefilled with the OpenAlex id) above the text lists, plus an on-click "Later papers citing this (OpenAlex)" list (`citingWorks`, no network until clicked) |
| `ui/ChatView.ts` | chat pane — a `FilterRow` between log and input scopes the next answer (its `describeFilters` label rides along on the persisted turn and heads the source list), history persisted to `<pluginDir>/chat.json` (last 50 messages; the model still sees the last 8), Clear chat, and "Save as note" per answer → `Chat/<date> <question>.md` |
| `ui/progress.ts` | `startBatch`/`cancelBatch` — status-bar progress with a ✕ for the two batch commands, one batch at a time, hands out the `AbortSignal` |
| `ui/CiteSuggestModal.ts` | `CiteSuggestModal` (pick a retrieved reference → insert `[@citekey]`) + `UnsupportedClaimsModal` (uncited claim paragraphs, one **Suggest** button each) |
| `ui/{AddReferenceModal,ImportPdfModal,ImportModal,StyleSuggestModal,PubmedSearchModal,TagRenameModal,BackfillScopeModal,MergeDuplicatesModal,FolderSuggestModal,PrismaScopeModal}.ts` | modals |
| `main.ts` | plugin lifecycle, views, `addCommand` wiring, ribbons, events, citation rendering + shared plumbing (`writeAndOpen`, `activeRef`, `styleForNote`) |

## Commands (dev)

```bash
npm install            # deps
npm run dev            # esbuild watch → main.js (use while testing in a vault; Cmd-R to reload Obsidian)
npm run build          # tsc -noEmit + esbuild production
npm run typecheck      # tsc only
npm run lint            # eslint-plugin-obsidianmd over main.ts + src/ (community-store review checks)
npm run test:mcp       # MCP protocol/bridge/HTTP/service/vault security contract checks
npm run test:unit      # pure-logic unit checks (no network)
npm test               # unit + MCP checks + live integration suite
```

## Testing approach (important)

**Retrieval benchmark** (`scripts/eval/`, data in git-ignored `_eval/`): `run.mjs <variant>` sends the
96 held-out questions (rag_research `evaluation/gold_standard/heldout_questions_v2_LOCKED.json`, English
and Korean) through MCP `search_library` against the live vault; `judge-export.mjs` pools every run's
top-10 papers and writes one prompt per question for pairs not yet judged; `judge-worker.sh` grades
them with OpenCode (0/1/2); `score.mjs` merges `_eval/qrels.json` and prints nDCG@10 / R@10 / P@10.
Never commit `_eval/` — the questions are locked for a paper. Every retrieval default in 0.8.0 was
picked on this table; rerun it before changing fusion, expansion or rerank.

There is no Obsidian headless runner. `test/integration.ts` bundles the **real source modules**
with `obsidian` aliased to `test/obsidian-shim.ts` (a thin Node stand-in: `requestUrl`→fetch,
`stringifyYaml`/`parseYaml`→yaml). It exercises the genuine pipeline against **live** APIs
(Crossref, PubMed, OpenAlex), a mock LLM HTTP server, and a pdfjs stub. ~90% of the
plugin is validated this way. Run with `npm test`. Extend by adding numbered sections.

`test/mcp.ts` also launches the generated bridge as a real child process against the actual
loopback server. It covers JSON-RPC correlation, authentication, discovery-file permissions and
cleanup, request limits, traversal/symlink containment, edit hashes, serialized writes, tool
contracts, PubMed add/source/summary semantics, hash-conflict protection, and source-preserving
manuscript compilation.

**Verified live**: metadata fetch, note build, chunking, index persist/restore, embedding
provider contract (Ollama), LLM client request/parse (mock), citation formatting,
OpenAlex citation graph (real edges + "missing"), pdf text extraction (real 19-page PDF),
bibliography.

**Needs in-vault**: the bundled pdfjs path (the extraction algorithm is covered with an injected
test loader, while Electron integration still needs Obsidian).

**In-app testing without clicking**: launch with `open -a Obsidian --args --remote-debugging-port=9222`,
then drive the renderer over CDP (`http://127.0.0.1:9222/json/list` → `Runtime.evaluate`) — e.g.
`app.commands.executeCommandById("academic-paper-citation-manager:update-bibliography")`,
`app.plugins.plugins["academic-paper-citation-manager"].library.entries()`. This reaches the
real Obsidian API; the vault's plugin folder must hold copies of `main.js`/`manifest.json`/`styles.css`
(a symlink to the repo makes Obsidian hang on "loading plugins"). A minimized window stops
rendering (`document.visibilityState === "hidden"`, so reading-view checks return nothing) —
restore it from the same console with
`require("@electron/remote").getCurrentWindow().restore()`. Obsidian caches `manifest.json`, so
a version bump needs `app.commands.executeCommandById("app:reload")`, not just a plugin toggle — and a
`disablePlugin`/`enablePlugin` toggle has been seen to keep the *previous* `main.js`, so after copying a
new build, `app:reload` before trusting any in-app check.

**Environment**: `EMBED_MODEL` picks the Ollama model for the embedding section (default
`qwen2.5:0.5b`; without a local Ollama it falls back to a deterministic embedder and still
passes). `CONTACT_EMAIL` enables the live Unpaywall check — skipped when unset, so no personal
address lives in the repo.

**Test vault**: `_testvault/` is the hand-made click-test vault (plugin files copied into
`.obsidian/plugins/academic-paper-citation-manager/`); `npm test` builds its own throwaway `_testvault-auto/` and wipes it each
run. A vault elsewhere works too (see `.env` → `VAULT_PLUGIN_DIR`, and `npm run deploy`).

## Working style: plan on Opus, implement on Sonnet subagents

For any non-trivial coding task in this project (a new feature, a multi-file change, a bug whose
fix isn't a one-liner) — not a typo fix or a single-line tweak:

1. **Plan first, fully.** Read the relevant code, form the actual plan (which files, which
   functions, what the tricky part is), before writing any code.
2. **Delegate separable implementation to Sonnet subagents.** When the plan splits into sizeable,
   independent pieces (separate modules or files with clean interfaces), hand each to the `Agent`
   tool with `model: "sonnet"` and a narrow brief, in parallel `Agent` calls in one message, and ask
   for a compact report back. Work directly when the change is tightly coupled, when explaining it
   would take as long as making it, or when a piece still has unresolved judgment calls.
3. **The orchestrator still verifies.** A subagent's report is not proof — read its diff, run
   `npm run build` / `npm run lint` / `npm test`, and do the in-vault CDP check (see Testing
   approach above) before trusting the work is done. This project's whole testing discipline
   (mutation-check new assertions, verify live in `_testvault`) applies to subagent output too,
   not just code written directly.

This does not override the tool's own bar for when to reach for `Agent` at all — a change small
enough to just make directly should still be made directly, plan-then-delegate is for work that
actually has a planning step worth separating from typing.

**Option B: Meta's Muse Code CLI (`muse`), not a default.** Installed and authenticated on this
machine. Run it in a visible Orca tab (or Terminal window), never headless `muse exec` — see
`~/.claude/CLAUDE.md` for the command and the TUI-only options. Reach for it only when stuck
or a genuine second opinion is worth it, or for one large, truly independent chunk of work — never
as the default path, and always as a deliberate, visible call, never with blanket `--yolo`/
`--trust-workspace` baked into a habit. Two specific things to hold in mind each time: by default
it treats this workspace as untrusted (skips `CLAUDE.md`, disables its own internal agent
delegation) until `--trust-workspace` is passed, and running it unattended needs an explicit
approval-mode choice (`--approval-mode never` or `--yolo`) — that is handing an external agent
shell + write access with no per-call approval, so decide that trust level per invocation, not
once and forget it. Verify its output exactly like a Sonnet subagent's — diff, build/lint/test,
in-vault CDP check — before trusting it.

## Conventions

- TypeScript, strict null checks, esbuild single-file bundle (`main.js`, gitignored — ship via release).
- **Lint is the Community review's lint** (0.7.2+): no severity downgrades. External JSON and
  frontmatter are `unknown` narrowed through `src/util/json.ts` — no `any`. Timers are
  `window.setTimeout`/`window.clearTimeout` (tests define `window` in `test/obsidian-shim.ts`).
  UI text is sentence case; proper names go in the rule's allowlist in `eslint.config.mjs`, and
  text quoting another label keeps that label's casing (covered by the rule's `ignoreRegex`).
- **Pure-logic modules must not import `obsidian`** beyond `requestUrl`/`stringifyYaml`/`parseYaml`/
  `normalizePath` (so they stay testable via the shim). UI/manager modules may use the full API.
- All plugin network calls go through Obsidian `requestUrl`, never raw `fetch`.
- The pinned pdfjs main/worker modules are bundled. Never add runtime-downloaded executable code.
- Frontmatter uses **CSL-JSON field names verbatim** (`container-title`, `issued.date-parts`, …).
- Embedding index is tagged with `provider:model`; on mismatch it won't restore → user rebuilds.
- API keys live in Obsidian `secretStorage` (synced from in-memory settings on save; `data.json`
  stores them blanked). `minAppVersion` is 1.11.4 (0.7.3+), the release that added `secretStorage`;
  the `data.json` fallback stays for vaults last opened on an older app.
- **Desktop rule**: `manifest.json` is desktop-only because `src/mcp/{bridge,http}.ts` uses Node
  built-ins behind `Platform.isDesktopApp`. Keep the guard even though mobile installation is no
  longer claimed.

## Providers & defaults

- **Embeddings**: OpenAI-compatible `openai/text-embedding-3-small` against OpenRouter (default —
  one key also covers chat) · Ollama `nomic-embed-text` (local, needs `ollama pull` + a server
  started with embeddings). Dimension is discovered from the first response.
- **LLM (chat)**: OpenAI-compatible against OpenRouter (default: `deepseek/deepseek-v4-flash-0731`,
  chat `deepseek/deepseek-v4-pro-0813`) · Anthropic · Ollama · **Codex CLI / OpenCode CLI** (desktop,
  the user's own login, no key; deliberately no Claude CLI).
  `chatModel` (optional) overrides `llmModel` for "Chat with library" only. The chat answer, the reranker,
  summaries, MeSH suggestions and PDF metadata extraction all pass `noReasoning`, so on OpenRouter they send `reasoning:{enabled:false}` — both
  read already-ranked sources, and a hybrid-reasoning model otherwise spends ~4k thinking tokens
  (50s vs 8s measured on a 40-passage rerank) for no gain. `llmMaxTokens`
  (default 8192) caps the **Anthropic** body only; the OpenAI-compatible and Ollama bodies send
  no cap. Reasoning models bill thinking against that budget — a low cap returns empty content.

## Known gotchas

- Ollama may run **without embeddings** (`501 … start with --embeddings`); chat still works.
- Node `fetch` to `localhost` can hit IPv6 `::1` while Ollama is IPv4 — use `127.0.0.1` in tests
  (Obsidian's `requestUrl` handles this itself).
- Crossref often omits abstracts; PubMed efetch supplies them.
- `openalexMailto` (settings: "Contact e-mail") is one address shared by OpenAlex, Unpaywall and
  PubMed. Unpaywall **requires** it — without one, `findOpenAccess` throws with a message naming
  the setting rather than reporting "no OA copy".
- Obsidian Properties UI may warn on nested CSL frontmatter (`author`/`issued`) — data is valid.
- Cross-identifier dedup on add: session registry + normalized-DOI/PMID/title match in
  `findDuplicate`; bare-digit PMID input requires a confirm click in the Add modal.
- Plugin-managed frontmatter (`citekey`, `status`, `added`, `tags`, `mesh_terms`, `pdf`,
  `summary_source`, `summary_model`, `oa_url`, `oa_pdf`, `oa_version`, `retracted`, `cited_by_count`,
  `openalex_id`) shares the note with CSL-JSON fields and is stripped in `cite/csl.ts`
  (`PLUGIN_FIELDS`) — CSL defines `status`, so leaving it in printed "Unread." in every entry.
  `PMCID` sits beside them but is **not** stripped: it is a real CSL variable, so citeproc may
  legitimately print it. `mesh_terms` stores the canonical headings behind `tags` so the
  fill-gaps command can reuse them instead of re-asking the model.
  `oa_url` is the record a human opens; `oa_pdf` is what the download command fetches.
  `summary_model` records the `llmModel` that wrote the summary — "Re-summarize references made
  by an older model" selects on it, so a note missing the key counts as stale.
- secretStorage vs sync: `data.json` (keys blanked) syncs, the OS keychain doesn't. A device
  without `secretStorage` keeps its key in `data.json`; a non-empty key found there is adopted
  as newer on load, but every save re-blanks it, so mixed setups must re-enter keys per device.

## Roadmap / next

See [ROADMAP.md](ROADMAP.md). Community submission instructions are in
`docs/STORE_SUBMISSION.md`; Phase 4 (sqlite-vec) remains deferred until a library outgrows the in-memory `VectorStore`.

Done: citeproc-js full CSL (v0.3.0) · cross-identifier dedup on add · secretStorage for API keys
(v0.4.0) · `main.ts` split into `src/commands/` + the concept-pack feature dropped (MeSH covers it).

## Resuming from another folder

```bash
git clone <repo> rag-obsidian && cd rag-obsidian && npm install
echo 'VAULT_PLUGIN_DIR=/path/to/Vault/.obsidian/plugins/academic-paper-citation-manager' >> .env
npm run deploy   # build + copy main.js/manifest.json/styles.css (a symlink makes Obsidian hang)
# Obsidian: enable community plugins, enable Refwright; after each deploy run "Reload app without saving"
```

## Version bump procedure

Update **all three** on a release: `manifest.json`, `package.json`, `versions.json` (+ a
CHANGELOG.md entry + the Version line in this file and the **version badge in every
`README*.md`** (en, ko, zh, ja, es, de, fr, pt — `sed -i '' 's/version-OLD-/version-NEW-/' README*.md`) — the Korean badge sat at 0.3.0 for four releases because
only the English one was being edited). Community releases use an exact `X.Y.Z` tag with no `v`
prefix. **Push the tag and let `.github/workflows/release.yml` build, attest and publish** the
release (the Community review recommends artifact attestations); don't `gh release create` by hand. A release commit may use `X.Y.Z: summary`.
The deck (`presentation/build_deck.py`) reads its version from `manifest.json`, but the prose
docs (`lecture_script.md`, `slides_content.md`, `lecture_script_tts.md`) hardcode it — grep `v0.X`
under `presentation/`; the TTS script spells it in Hangul (`영 점 육`), grep `점` there.
`docs/STORE_SUBMISSION.md`'s release-contract table also hardcodes the version (twice) and the
maintainer checklist's tag instruction (once); nothing points at it on a normal release, so grep
the old version there too.

## Git

- Branch `main`, solo dev, direct push.
- Never commit: `node_modules/`, `main.js`, `data.json`, `_test*`, `_testvault/`, `.obsidian/` (all gitignored).
- Commit subjects: `feat:`/`fix:`/`docs:`/`chore:` or `X.Y.Z: summary` for Community releases.
