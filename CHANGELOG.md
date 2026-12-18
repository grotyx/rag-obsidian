# Changelog

All notable changes to Refwright (formerly Academic Paper Citation Manager; plugin id
`academic-paper-citation-manager`; `rag-obsidian` through 0.5.2).
Format loosely follows [Keep a Changelog](https://keepachangelog.com/); versions follow SemVer.

## [Unreleased]

## [0.11.13] — 2026-12-18

### Fixed
- **Claude Code / Codex no longer lose a vault left open for days.** macOS deletes temporary files nobody has touched for three days, and the file that tells the bridge where the running plugin listens lives there — so after a few days every agent reported "Obsidian MCP is unavailable" although the plugin was still serving. The plugin now checks for that file every hour and when **Connect Claude Code and Codex** is pressed, and writes it back if it is gone.

## [0.11.12] — 2026-12-09

### Fixed
- **Claude Code / Codex: searching a new vault no longer fails forever with INDEX_NOT_READY.** Notes written before any search index existed waited for a first build that nothing started. `search_library` / `search_findings` now start that build and answer `INDEX_BUILDING` (poll `library_status` until `rebuilding` is false); while a build runs they answer `INDEX_BUILDING` too. A write now returns `indexQueued: true` only when an index exists or is being built.
- **`search_pubmed` shows the online and issue dates.** Each result carries `issueDate` (the journal issue date, which the citation uses) and `epubDate` (published online). A print issue can be dated months after the online article — e.g. an issue dated next week for a paper online since March — so an issue date still in the future comes with a `dateNote` naming the online date. The metadata is unchanged.

## [0.11.11] — 2026-12-09

### Fixed
- **Connect Claude Code and Codex prefers the ManuWright installer's Node.js.** The installer adds its own Node.js (`~/.manuwright/node`, `%LOCALAPPDATA%\manuwright\node`) only when the computer's is missing or older than 18; Connect now registers that one before an older Node.js on PATH or in Program Files, which cannot run the library bridge.

## [0.11.10] — 2026-12-08

### Fixed
- **Connect Claude Code and Codex no longer removes a working connection.** It first checks the existing `rag-obsidian` entry; if it already runs this vault's library with the same Node.js, it reports "already connected" and changes nothing. Before, it always removed the entry first, so a failed re-add left the tool with no connection.
- Connect now finds the Node.js the ManuWright installer puts in `~/.manuwright/node` (Windows: `%LOCALAPPDATA%\manuwright\node`).

## [0.11.9] — 2026-12-08

### Added
- **One-click connect for Claude Code and Codex.** Settings → External AI (MCP) → **Connect Claude Code and Codex** registers this vault's library with each tool installed on this computer (`claude mcp add -s user`, `codex mcp add`; the Claude Code VS Code extension uses the same registration), replacing an earlier `rag-obsidian` entry, and reports connected / not installed / failed per tool. No command to paste. The registration runs Node.js by its absolute path, because Obsidian opened from the Dock does not see the shell PATH; if Node.js is missing it says so and changes nothing.

## [0.11.8] — 2026-12-06

Fixes from two external reviews of 0.11.7 and three code reviews of the fixes.

### Fixed — data safety
- **"Update bibliography" no longer deletes an appendix** placed directly after `## References` (and notes with Windows line endings now split correctly).
- **Compile manuscript and Export library no longer overwrite your edits.** The file is refreshed in place only while it still holds exactly what Refwright last wrote; if you (or another app) edited it, the new output goes to `name (2).ext`.
- At start-up the index no longer drops references whose notes Obsidian has not finished reading (which cost a re-embed), and the Library pane fills in once reading finishes.
- A damaged index file no longer leaves a half-loaded index; large indexes load one part at a time with less memory. A failed "Keep the index outside the vault" move no longer deletes another computer's index, and the setting rolls back with a message if the local folder cannot be found.
- Re-summarizing keeps a summary you edited while the model was working, and writes summary and labels together. "Summarize and tag" now uses extracted PDF text, so PDF-imported notes get summaries and tags.
- Claude Code / Codex `save_reference_summary` no longer breaks the note's properties when a label was wrapped over several lines.
- Merging duplicates rewrites links so they still point at the kept note when another note has the same name, and keeps a "verified" stamp from the merged-away copy.

### Fixed — evidence and citations
- **Exclude retracted** now also applies to chat answers with re-ranking, "Suggest citations" and `search_findings`.
- **Included only / Design filters** are applied before results are cut, so they no longer come back empty when a matching paper exists.
- The verbatim-quote check is case- and sign-sensitive ("5 mM" ≠ "5 mm", "−0.5" ≠ "0.5"). **Verify findings** marks a finding found only on an exact match; a near match shows "Possible match on p. N — wording differs" with the source text beside it and no Mark verified. "Open at page" opens the PDF beside the note. MCP clients can no longer set `verified`.
- The extracted-PDF-text section now ends at the next heading, so your own notes below it are never treated as paper text.
- Chat: `[1, 3]` and `[1–3]` citations are kept when saving as a note; number ranges in prose such as `[0-10]` are left alone; sources the answer cited are listed first ("Also retrieved" for the rest). Typing Korean/Japanese no longer sends on the Enter that confirms a character, and a failed question stays in the box.
- `@` autocomplete inside `[@a; …` inserts `@key` without extra brackets, and `-@` works.
- Word export / Compile name any citekeys that could not be found.

### Fixed — watches, capture and import
- Literature watches page through up to 1,000 new results, never move their date past results they could not fetch, look 90 days back for late-indexed citing papers without repeating ones already shown, and a new watch's first check covers the last 14 days.
- The bookmarklet prefers the PMID on PubMed pages, reads DOIs from publisher URLs with `/full`, `.pdf`, query strings or percent-encoding, and handles arXiv HTML pages.
- Importing several PDFs at once works (picker and drag-and-drop). After an import from your computer the `pdf:` link follows the renamed file. A note that already has a different PDF keeps it (and its text); a broken link is replaced together with its text.
- Before a PDF without DOI/PMID is sent to a hosted model to read its title page, Refwright asks first.
- PubMed records without an abstract no longer get author affiliations saved as the abstract.

### Security
- A Codex/OpenCode path set in settings must be absolute (a relative path could run a program inside the vault); the configured path itself is run, so Volta/nvm installs keep working.
- The OpenAI-compatible API key is only sent to the base URL it was saved for. After changing the base URL, re-enter the key.
- The MCP bridge checks that it is talking to this vault's server.

## [0.11.7] — 2026-11-26

### Added
- **Literature watches.** "Save as watch" in Search PubMed keeps a query; "Watch new papers citing this reference" follows a paper through OpenAlex. **"Check literature watches"** collects what is new since the last check, leaves out papers already in the library, and writes `Watches/Digest <date>.md` with an **Add** link per paper. A watch that fails keeps its date and is retried next time. Watches are listed (and deleted) under Settings → Literature watches.
- **"Verify findings in this note"** checks each quote of the `## Evidence (extracted)` section against the linked PDF and shows the page (**Open at page**), or the extracted text when there is no PDF. A quote that cannot be found is flagged. **Mark verified** records `verified::` and `page::` on that finding.
- **Add from the browser.** Settings → Library → "Copy bookmarklet" gives a bookmark that finds the DOI / PMID / arXiv id of the page you are reading and opens Refwright's Add reference window filled in (`obsidian://refwright-add?id=…`). Nothing is added until you click; the links in a watch digest use the same window.
- **Import a PDF from your computer**: the Import PDF window has "Choose a PDF from your computer…" and accepts a PDF dropped on it. The file is copied into `PDFs/` (never over an existing file) and imported as usual.

### Changed
- "Extract PDF highlights" links each highlight to its page (`[[PDFs/x.pdf#page=4|p. 4]]`), so a click opens the PDF there.

## [0.11.6] — 2026-11-26

### Added
- **Clinical filters** in Search, Chat and the filter row: "Included only" (screening include), "Design" (e.g. RCT, cohort study) and "Exclude retracted". **Chat leaves out retracted references by default**; untick the box to include them. Claude Code / Codex: `search_library` takes `included`, `design` and `excludeRetracted`.
- **Claude Code / Codex can save extracted findings**: new MCP tool `save_reference_findings` writes the `## Evidence (extracted)` section that `search_findings` and "Export evidence table (CSV)" read. Every quote must appear word for word in the paper's source text (extracted PDF text, else PMC full text, else abstract); if one does not, nothing is written.
- **Search PubMed**: shows "Showing N of TOTAL results" with a "Load more" button, marks papers already in the library (left unticked), and has a year range and a Relevance / Newest sort. The search log records the true total and every PMID retrieved.

### Fixed
- Very large search indexes (roughly 375,000+ passages, e.g. with full-text PDFs indexed) could save fine but then fail to load at the next start. The index text is now saved in parts of about 64 MB and read one part at a time. Existing indexes load as before; nothing needs rebuilding.
- "Summarize and tag (fill gaps)": a note left marked as summarized without summary text (Obsidian closed mid-write, or an older version) is picked up again.

## [0.11.5] — 2026-11-26

Fixes from two more outside reviews (GPT-6.2 Astra and Gemini 4 Carbon), each checked against the code with a failing test first.

### Fixed — notes and reviews
- **Merging duplicates kept only the keeper's text below the extracted PDF text.** A section the other note had after its `## Full text (extracted)` (your own `## Reviewer notes`, `## Highlights`) was dropped; it now moves into the merged note.
- Merging links the keeper to a PDF the other note had only as `PDFs/<its citekey>.pdf`, instead of leaving the PDF orphaned. Merged findings written in the fenced format stay inside the fence, and "1 finding" is recounted.
- Merging no longer re-reads every note in the vault uncached (on OneDrive Files On-Demand that downloaded every online-only note).
- **PRISMA: "Records after duplicates removed" showed the screened count.** It now shows identified minus duplicates (= screened + awaiting decision). Two different DOIs that share a citekey with a sparse copy are never counted as one record, whatever order the notes are read in.
- Risk of bias: a record with only the tool chosen is listed as not yet assessed, not counted as assessed. AMSTAR 2 "critically low" is accepted.
- Screening pane: key questions written as `1` / `3` (e.g. by Claude Code) light up the `01` / `03` chips and are not duplicated; key questions outside 01–13 get their own chip. Moving between records no longer rescans the library.
- "Summarize and tag (fill gaps)" no longer overwrites a summary you (or MCP) saved while the model was answering.

### Fixed — search index
- An edit that failed to embed (network down, no key) is retried, and an edit made while Obsidian was closed is noticed on the next start; before, the old text could stay in search until a manual update.
- Many new notes found on start (e.g. synced from another computer) are embedded in batches with a progress notice and stop after 5 failures in a row, instead of one request per note with no way to stop.
- **A first build that stopped part-way is marked incomplete**: the Search pane says so, Claude Code / Codex see `indexComplete: false` in `library_status`, and the next "Update search index" finishes it.
- A reference with only a title (no abstract, no notes) is now findable in search, marked as metadata only so chat does not treat it as evidence.
- Two computers sharing a synced index folder no longer delete each other's index files.
- Adding the first new note after start no longer copies the whole restored index in memory.
- The Search pane no longer says "Index not built" after a search when it was opened while the index was still loading.

### Fixed — network and lookups
- **Korean titles now match in OpenAlex**, and a title that reduces to a short code (e.g. "L4-5") no longer matches an unrelated paper and writes the wrong OpenAlex id.
- A server's "retry after" wait is respected (up to 2 minutes) instead of retrying too early. OpenAlex, Crossref and Unpaywall requests retry on rate limits; Crossref requests carry your contact e-mail.
- "Build citation graph" shows progress, can be cancelled, saves as it goes and stops when OpenAlex keeps refusing; "Backfill citation counts" only rewrites notes whose count changed.
- An Unpaywall or PMC outage is reported as a failed lookup, not as "no open-access copy" / "not open access". PMC full text keeps table captions and cells.
- A model that returns an empty answer (token cap, reasoning model) now shows an error instead of a blank chat bubble.
- Claude Code / Codex: slow tool calls get 2 minutes before the bridge gives up, and the message no longer claims Obsidian is closed.
- "Rename tag" works on tags written as a single value, with `#`, or as numbers, and lists only tags used by references. "Find open-access PDF" no longer writes into a note that is not a reference.

### Fixed — library, writing and import
- **Library filter, `@` citation suggestions and `list_references` match every author**, not only the first ("Park" finds papers where Park is the last author). The Library filter also matches tags. `@` suggestions no longer rescan the library on every keystroke.
- After changing the references folder, adding a paper no longer reports a duplicate from the old folder.
- Search / Chat filters: a tag typed (or picked from the list) but not confirmed with Enter is now applied.
- "Save as note" in chat: a question containing `/` ("L4/5 stenosis?") no longer creates a subfolder, and the date is your local date.
- **Reading view and Live Preview render a citation group as one citation** (`[@a; @b; @c]` → ¹⁻³, APA `(A, 2020; B, 2021)`), keeping `see …`, page locators and `-@`.
- Citations inside `%% … %%` or `<!-- … -->` comments are no longer added to the reference list.
- Export to Word: `L4~5` no longer becomes subscript, `![[figure.png]]` embeds become images and `[[links]]` become plain text; the terminal script does the same.
- BibTeX import reads quoted values containing accents (`"M{\"u}ller"`) and keeps PMID / PMCID; BibTeX and RIS export write them.
- Windows: the copied Claude Code setup command is quoted for PowerShell, and Pandoc is found in more install locations (WinGet, Scoop, Chocolatey, Program Files (x86)).

## [0.11.4] — 2026-11-23

### Changed — search index
- **"Rebuild search index" is now "Update search index"** and re-embeds only notes that are new or changed since the last run; deleted notes are dropped. An update with nothing to do takes seconds and costs nothing (a 24,000-note library no longer re-sends ~7,000 embedding requests). The Search pane button reads "Update index".
- New command **"Rebuild search index from scratch"** re-embeds every note. Changing the embedding model or endpoint switches to it automatically.
- **One failed embedding request no longer throws away the whole run**: only the notes in that request are skipped (they keep their old entry and are retried by the next update). After 5 failures in a row the run stops, saves what it finished and says so. A 200 response with a missing or short embedding list is retried.
- Small edits no longer rewrite the whole index on disk each time: changes are saved at most every 5 minutes and when Obsidian closes.
- On start, notes deleted while Obsidian was closed (e.g. on another device) leave search, and notes added meanwhile are indexed; changing the references folder does the same.
- An index built against one endpoint is not mixed with vectors from another endpoint serving the same model name.
- A malformed embedding response no longer drops a note from search; moving the index between the vault and local storage keeps the old copy if the move fails; the first note added after start no longer briefly doubles the index memory.
- A `tags:` value written as a single string is now usable in search filters, and `#tag` and `tag` match the same notes.
- Closing Obsidian waits for pending index changes to be saved; a failed save is retried by the next update instead of being reported as unchanged; a malformed embedding reply never removes a note; a first build that stops part-way keeps what it finished.
- Claude Code / Codex: `library_status` reports the last index run (embedded, failed, error); poll until `rebuilding` is false.

### Fixed — notes
- **"Extract PDF highlights" deleted the section after `## Highlights`** (usually the extracted PDF text). It now replaces only the highlights.
- Summary backfill writes each note as soon as its summary arrives, so a failed note or a cancelled run keeps everything already paid for.
- Saving the same chat question twice ("…?") no longer overwrites the first answer.
- A summary directly followed by another heading, or a note with Windows line endings, no longer loses that heading or gets a second summary.
- "Update bibliography" leaves the note unchanged (and asks to run again) if citations were added while it rendered.
- Merging duplicates moves every kind of link to the removed notes (including markdown links and embeds) and keeps a removed note when a link to it could not be moved. Groups matched by title alone are no longer pre-selected; different OpenAlex ids mean different papers.
- Importing a large library no longer rescans the whole library for every new note; a note synced in from another device is seen before the next citekey is chosen.
- Merging keeps a removed note while any note still links to it, and a group is pre-selected only when DOI / PMID / OpenAlex ids alone connect every member.

### Fixed — security
- Chat answers no longer render raw HTML (shown as text instead), so an answer steered by a hostile document cannot load remote content, on screen or in a saved note.
- The pandoc path for Word export must be an absolute path to a `pandoc` program outside the vault, and pandoc runs without the host's environment secrets.
- With MCP note tools off, `compile_manuscript` is off too; MCP path checks apply to the resolved file behind a symlink; screening writes from MCP check for concurrent edits atomically; the MCP server cannot be left listening after it is turned off.
- The hosted reranker and OpenRouter-only request fields are used only for an https `openrouter.ai` address.
- A notice appears when an API key cannot be stored in the system keychain.

### Fixed — other
- PRISMA counts only decided records as screened and counts two notes with the same citekey as a duplicate.
- A PDF is matched to a reference by DOI or PMID only when the reference's title is also in the PDF, so an erratum is not attached to the original paper; correction, erratum and retraction notices are never matched to the original.
- PDF reading always releases pdf.js resources; highlight extraction has the same timeout as text extraction.
- The citation graph follows corrected OpenAlex ids and drops papers OpenAlex no longer finds.
- The citation style locale is cached, so citations render offline after a restart.
- Reading view refreshes citation labels when a reference changes; screening shortcuts work in pop-out windows and screening always writes to the note on screen; clearing the chat during an answer no longer brings it back.
- Findings with bracketed values (`[ci:: [0.52, 0.91]]`) and citations inside double-backtick code are read correctly.

## [0.11.3] — 2026-11-07

Fixes from a full code review (all of `src/` and `main.ts`).

### Fixed — writing and citations
- **Compiled manuscripts and Word exports keep locators and prefixes**: `[see @a, p. 23; @b]` becomes "(see A, 2020, p. 23; B, 2020)" instead of dropping "see" and "p. 23", `[-@a]` suppresses the author, and with superscript styles `[@a; @b]` becomes one superscript instead of two.
- In-text citations now match the bibliography when two works by the same author and year need "2020a / 2020b".
- Vancouver / AMA bibliography numbers are separated from the entry; "Copy citation" strips them correctly.
- Citations inside `~~~` code blocks and 4-backtick fences are no longer rewritten by merges or compiles, and a `## References` line inside a code block is no longer taken for the bibliography.
- "Update bibliography", "Suggest citations" and MCP note edits no longer overwrite text typed while they run; Word export no longer overwrites an existing `.docx` (it writes `… (2).docx`).
- BibTeX export no longer fails on a string `keyword` and escapes `& % $ # _` and stray braces; CSL-JSON export no longer includes plugin fields (which printed "Unread." in Pandoc).
- "Annotated bibliography" of a large library no longer freezes Obsidian.

### Fixed — library data
- **"Re-summarize references made by an older model" asks which model's summaries to redo** (with counts) and never touches summaries made from PDF full text; it shows progress, can be cancelled and asks before starting. Previously it treated every summary written over Claude Code / Codex as outdated.
- New notes keep every CSL field — notably the journal abbreviation (`container-title-short`, needed for "Spine J" in AMA / Spine styles), editors, ISBN and the OpenAlex id.
- Duplicate detection compares Korean and other non-Latin titles in full, and two papers with different DOIs or PMIDs are never duplicates by title alone. Adding the same paper twice at the same moment makes one note.
- Merging duplicates keeps every section and note of the removed copies, not only Notes and Highlights. PRISMA keeps the screened copy of a duplicate.
- Summaries are inserted above the extracted PDF text instead of inside it.
- Crossref titles lose `<i>` markup and line breaks; translated abstracts (PubMed `OtherAbstract`) are no longer appended; MeSH headings with a comma ("Decompression, Surgical") are no longer split into wrong tags.
- Imports: BibTeX LaTeX accents (`M{\"u}ller` → Müller), corporate authors and DOI prefixes; MEDLINE `.nbib` records without full author names; wrapped RIS lines. Unpaywall records the version of the PDF actually downloaded.

### Fixed — search index
- Editing a note right after Obsidian starts no longer allocates a second ~2 GB copy of the vector index; restoring uses less memory and works past 2 GB.
- Renaming or moving a reference no longer re-embeds it (or drops it from search when offline).
- Embedding requests retry on rate limits and server errors, so a large rebuild is not lost to one failed request.
- Changes made while the index is loading are no longer lost, and a rebuild started during loading is no longer mixed with the old index.
- References with a year written as text are no longer excluded by year filters; a duplicate passage is no longer created after a short paragraph.
- With both embeddings and chat on Ollama, nothing is sent to the hosted reranker.

### Fixed — security and reliability
- **Korean and other non-ASCII text could be corrupted** in Claude Code / Codex replies longer than one network packet (and in long OpenCode CLI answers); with `update_note` the corruption could be saved into a note.
- A dangling symlink can no longer be used to write outside the vault over MCP; the CLI executable may not live inside the vault; the MCP bridge reads its discovery file without following links.
- A cleared API key no longer comes back from the pre-0.6 keychain entry after a restart.
- Screening pane: navigating quickly can no longer show two records and save a decision to the wrong one. Import and PubMed windows ignore double clicks and a second search during an import. Chat "Save as note" no longer overwrites an earlier note.
- Library, search and chat result rows, and tag-filter chips, can be used with the keyboard; selected chips are announced to screen readers.

## [0.11.2] — 2026-11-04

Fixes from an independent Codex review of 0.8.9–0.11.1.

### Fixed
- **The "Systematic review tools" setting could not be switched** — clicking it changed nothing. It now turns the tools on and off (a test now flips every toggle in the settings tab to catch this class of bug).
- Merging duplicates no longer reverts a property (title, screening decision, study id, risk of bias) edited while the merge runs: the merged note is written in one step, only if the keeper is unchanged.
- Merging duplicates keeps the removed notes' extracted evidence (`## Evidence (extracted)`) in the kept note instead of sending it to the trash.
- MCP `search_library` / `search_findings` check vault containment before candidate text is sent to the hosted reranker, not after.
- Requesting a search-index rebuild while another index job is queued no longer starts a second full (paid) rebuild.
- An index recovered from its temporary metadata file is made durable straight away, so a second interrupted save cannot leave it unrestorable.
- Changing the references folder updates duplicate detection immediately.
- The PubMed search log records the search the imported papers came from, even if another search was run during the import.
- Snowballing keeps filling the list after dropping papers already in the library, instead of cutting at 200 first (which could leave no candidates).

## [0.11.1] — 2026-11-04

Fixes from a code review of 0.10.0–0.11.0.

### Fixed
- PubMed search: one paper that fails to save no longer leaves the progress bar stuck (which blocked every later batch command until reload); the rest are still added and the search is still logged. A search whose results were all already in the library is now logged too.
- PRISMA: running the same PubMed search again no longer counts its matches twice; repeats stay listed but are marked as not counted.
- After the update, "Systematic review tools" is decided only once Obsidian has read every note, so a library that screens can no longer start with the tools off.
- A study id written as a plain number (`study_id: 2019001`) now works everywhere: PRISMA study counts, the risk-of-bias table, the Screening pane and MCP `list_references`. Key questions `3` and `03` are the same everywhere, including snowballing.
- The risk-of-bias note is named after its scope (`Risk of bias <date> - <scope>.md`), so tables for different scopes on the same day no longer overwrite each other.
- The Screening pane no longer shows other reports for a study id that was not saved.
- Evidence table export: a second export within the same minute gets its own file instead of failing silently, and cells that Excel would read as formulas (e.g. `-0.45 (-0.8 to -0.1)`, `=…`) are kept as text; plain numbers stay numbers.
- "Check references in this manuscript" flags preprints only on real signals (preprint server, DOI or URL), so guidelines, software and websites imported from BibTeX `@misc` are no longer called preprints.

## [0.11.0] — 2026-11-04

### Added
- **Group the reports of one study.** A new `study_id` property (Screening pane "Study" field, or MCP `set_reference_fields`; filter with `list_references`) marks references that report the same study — protocol, main report, follow-up, correction. The Screening pane lists the other reports of the study. The PRISMA diagram then reports "studies included" and "reports of included studies" separately (a record without a study id counts as its own study; without any study ids the diagram is unchanged). The evidence CSV gains a `study_id` column and the risk-of-bias tables a "Study ID" column when any record has one. Notes are never merged.

## [0.10.1] — 2026-11-03

### Changed
- **New setting "Systematic review tools"** (Settings → Systematic review). It shows or hides the screening pane, the PRISMA flow diagram, snowballing, risk of bias, the evidence table export, and the search log note written on each PubMed import. A library that already has screening fields (key questions or include decisions) keeps the tools on after the update; a new library starts with them off. Turning it off never removes fields already saved in notes, and Claude Code / Codex tools are not affected.

## [0.10.0] — 2026-11-03

New systematic-review tools.

### Added
- **Search log.** Importing from the PubMed search window writes a note under `Searches/` with the exact query, date, filters, total matches, and the PMIDs returned and imported. MCP `search_pubmed` writes the same note with `log: true`. "Create PRISMA flow diagram" lists the logged searches and the records they identified per source (PRISMA-S reporting).
- **Snowball from included records.** For every record marked include (optionally one key question), collects the papers it cites and the newest papers citing it (OpenAlex), drops what is already in the library, and writes a ranked candidate note (top 200) for screening.
- **Risk of bias.** New properties `rob_tool` (RoB 2, ROBINS-I, QUADAS-2, NOS, AMSTAR 2, other), `rob_overall` and `rob_note`, set in the Screening pane or with MCP `set_reference_fields` (and filterable in `list_references`). "Risk-of-bias summary table" writes one table per tool with counts and the included records still to assess. They are kept out of printed bibliographies.
- **Export evidence table (CSV).** All extracted findings in a scope (all, folder or tag) as one CSV for R or RevMan, with the reference and screening columns; values are copied verbatim, and Excel opens Korean text correctly.

### Changed
- "Check references in this manuscript" also reports retracted papers first, then references with no DOI or PMID and preprints (check for a published version), then references never checked for retraction and ones whose note has no summary or full text — grouped by severity, report only.

## [0.9.0] — 2026-11-03

Second round of fixes from the two code reviews: index safety, large-library speed, and safer merges.

### Fixed
- **The search index survives a crash while it is being saved.** It is now written as a new set of files and switched over in one step, so a crash mid-save leaves the previous index intact instead of pairing one paper's text with another paper's vector. Existing indexes load as before; no rebuild is needed.
- Saving the index after an edit no longer makes a second full copy of every vector in memory (about 1.3 GB on a 200,000-passage library); vectors are written in 64 MB pieces. A burst of deletions saves the index once instead of once per file.
- Merging duplicates no longer loses an edit made while the merge runs: a group whose notes changed is skipped, and a duplicate edited after its text was copied is kept instead of being trashed.
- Importing a PDF uses the DOI found in its text only when the fetched paper's title appears on the PDF's first pages; a DOI from the reference list no longer attaches the PDF to the cited paper.
- The Codex / OpenCode CLI setting only runs a program named `codex` or `opencode`, and the CLI no longer receives unrelated environment variables such as API keys.

### Changed
- Large libraries: duplicate checks use one identifier map instead of scanning every note per result; MCP `list_references` checks paths for one page only; citation rendering and the Related pane look up only the papers they show; the citation graph tidies up once after a bulk delete.
- Related pane rows can be reached with Tab and opened with Enter or Space.

## [0.8.9] — 2026-11-03

Fixes from two independent code reviews.

### Fixed
- Deleting or renaming a note outside the references folder (for example `Drafts/smith2024.md`) no longer removes the reference with citekey `smith2024` from search.
- After changing the API key or base URL, embeddings use the new key and endpoint right away instead of after an Obsidian restart.
- After changing the embedding model, search says the index must be rebuilt instead of comparing vectors from two different models, and edited notes are not re-embedded into the old index.
- PubMed search with only a start year (or only an end year) now applies that limit; before, PubMed ignored a one-sided date range.
- "Download open-access PDF" no longer overwrites a PDF that is already in `PDFs/`, and importing a PDF for a paper that already links one keeps the existing link.
- An OpenAlex outage is reported as an error instead of "not found", and a title-only lookup no longer accepts a different paper whose title merely contains this one ("… a randomized trial" vs "… a randomized trial protocol").
- Screening: clearing the key questions of an included record is refused, the same rule as including one without a key question.
- Duplicate checks also match the OpenAlex id, skip notes without a citekey (which could not be opened), and follow a corrected citekey or DOI instead of the value the note was created with.
- MCP: `find_citing_papers` applies the same vault containment as the other library tools; paging through `list_notes` / `list_references` no longer skips names with mixed case; `rebuild_search_index` starts the rebuild and returns at once (a large library took longer than the bridge's 30-second timeout, and a retry queued a second rebuild), and `library_status` reports `rebuilding`.

## [0.8.8] — 2026-11-03

### Added
- **Later papers citing a reference.** The Related papers pane has a new section, "Later papers citing this (OpenAlex)": click **Find newest citing papers** to list the newest 30 papers anywhere that cite the open note, with year and journal. Retracted papers and erratum / retraction notices are flagged, papers already in the library are marked (click opens them), and any other paper opens Add reference prefilled. Only citations OpenAlex has indexed are shown, so very recent papers can be missing.
- MCP tool `find_citing_papers` (by `citekey`, or `identifier` for a paper not in the library; optional `limit`, `year_from`) returns the same list for Claude Code / Codex, newest first, with `existingCitekey`, `retracted` and `type` per paper. Discovery only: results are added with `add_reference` before they are cited.

## [0.8.7] — 2026-10-08

### Fixed
- Two references added at about the same time (or added right after Obsidian starts, before it has read every note) could get the same citekey. New notes are now created one at a time, and notes Obsidian has not parsed yet are read directly when a key is chosen.
- MCP `add_reference` now tags a new note with its PubMed MeSH headings and author keywords (as the PubMed search window does), and keeps the PMC id. Bulk imports through Claude Code / Codex were landing untagged.

### Changed
- The key setting is now labelled **API key (OpenRouter or OpenAI)** (was "OpenAI API key"), so it is clear the default base URL expects an OpenRouter key; searching settings for "OpenAI API key" still finds it.

### Docs
- User guide: the setup step names OpenRouter and links to its key page, and says an OpenAI key needs the base URL changed first; install instructions search for "Refwright"; every screenshot re-shot with the Refwright name.

## [0.8.6] — 2026-10-08

### Changed
- Screening results are stored only in note properties (`kq`, `include`, `level`, `design`, `screening_note`) and are no longer copied into tags. Setting a field also removes the old copy-tag (`kq-01`, `include`, `level-2`, `design-…`) from that note. The Screening pane and the MCP `set_reference_fields` tool both follow this.
- New `guideline` property (for example `BE`), settable through `set_reference_fields`, and `list_references` can filter by `kq`, `include` and `guideline` instead of tags.

## [0.8.5] — 2026-10-07

### Fixed
- A PDF that pdfjs never finishes no longer stalls "Link PDF files in a folder", "Index linked PDFs" or the OA download batch: extraction fails that file after 120 s, and the status-bar ✕ now stops in-flight extractions at once instead of waiting on them.

### Changed
- Default rerank model is now `voyageai/rerank-3-lite` (same price as `rerank-2.5-lite`, nDCG@10 0.79 vs 0.78 on a 10-question English recheck). A stored `rerank-2.5-lite` or free Nemotron setting moves to it on load; any other chosen model is kept.

## [0.8.4] — 2026-10-05

### Fixed

- Concurrent MCP searches no longer report each other's rerank outcome (`reranked` / `rerankSkipped`
  came from one shared field; it is now per call).
- Searching during a full index rebuild no longer answers from the part rebuilt so far: Search and
  Chat say the index is being rebuilt, MCP returns `INDEX_REBUILDING`.

### Docs

- README in 8 languages (English, 한국어, 中文, 日本語, Español, Deutsch, Français, Português) and the
  user guide in German, French and Portuguese (English screenshots); every page links all eight.

## [0.8.3] — 2026-10-05

### Changed

- **Renamed to "Refwright"** (display name only, a companion to the manuscript tool manuwright). The
  plugin id stays `academic-paper-citation-manager`, so settings, the search index, keychain entries,
  hotkeys and the MCP server name (`rag-obsidian`) are unchanged.

## [0.8.2] — 2026-10-04

### Changed

- **Korean summaries keep medical terms in English** ("Degenerative spondylolisthesis 환자에서 decompression
  단독군과…"). In a blinded review, mistranslated terms were the most common summary error
  (cauda equina syndrome → a spinal-tumor syndrome, PACU → ICU); term accuracy rose 4.3 → 4.8 of 5.
- MCP `search_library` reranks by default (pass `rerank: false` to skip) and reports `reranked` /
  `rerankSkipped`.

### Added

- A notice when reranking is skipped and why (OpenRouter's daily free-model cap, a rejected key, no
  credits, a missing model, a timeout) — before, results silently fell back to retrieval order.
- `search_findings` flags `restated` findings — a quote reporting another study's result ("X et al.
  reported…", "[7]", "previous studies") — and ranks them below the paper's own results.

### Changed

- **The search index no longer uses Orama at runtime.** A compact BM25 index (`index/textIndex.ts`)
  that keeps postings and passage text in typed arrays replaces it, with identical rankings (unit
  parity against Orama; 30/30 identical top-10 on real queries). On a 106k-passage library the index
  takes ~45 MB of JavaScript heap instead of ~1.85 GB, loads in 4.7 s instead of 18 s, and searches in
  ~140 ms instead of ~240 ms — Obsidian's renderer has a fixed ~4.4 GB heap, which a large library
  (and especially a rebuild) had been exhausting.
- **Index rebuilds stream** in 400-note windows instead of holding every passage and embedding until
  the end, and `docs.json` is written in pieces instead of one 150 MB string: a 19k-note rebuild had
  crashed the renderer; its heap peak is now 3.4 GB instead of 4.1 GB (of a ~4.4 GB cap).

### Fixed

- **The search index no longer lives in the OS cache folder** (*Keep the search index outside the
  vault*): `~/Library/Caches` / `~/.cache` are emptied by cleaner apps and the OS, and the 0.5 GB index
  vanished, forcing a rebuild. It now lives in the app-data folder (`~/Library/Application Support`,
  `~/.local/share`; unchanged on Windows), and an index found in the old place is moved once.

## [0.8.1] — 2026-10-03

### Added

- **Finding-level search** — MCP tool `search_findings`: finds the relevant papers with the normal
  search, then returns their individual results (outcome, comparison, timepoint, n, effect size, CI,
  p, direction, and the verbatim quote), reranked against the question. Reads a note's
  `## Evidence (extracted)` section (a collapsed callout of Dataview inline fields); the section is
  kept out of the search index, so it costs no memory. `scripts/evidence-from-rag-research.mjs`
  fills that section from rag_research extraction JSON (matched by PMID/DOI, verbatim quotes only).

### Changed

- **Reranking scores the paper** (title + abstract, one document per paper) over a 3× candidate pool
  instead of each passage over a 2× pool, and the default rerank model is now
  `voyageai/rerank-2.5-lite` (about $0.0002 a search). The free Nemotron model of 0.8.0 stops working
  after OpenRouter's daily free-tier cap (50 requests on a small balance) and then silently fell back
  to retrieval order; settings still on it move to the new default. Held-out nDCG@10: 0.76 → 0.81
  (English), 0.77 → 0.83 (Korean); a search is about a second faster.
- The search vocabulary and MeSH synonyms load at startup instead of on the first search, and query
  embeddings are cached (first search ~7 s → ~4.5 s; a repeated question skips the embedding call).

### Fixed

- Chat kept no reranker at all when the hosted reranker was on but no OpenRouter key was set (Anthropic
  / Ollama users with *Rerank chat results with the LLM*); the LLM reranker now applies in that case.
- The search vocabulary is picked up when its file is created or renamed onto the configured path,
  not only when edited.
- A vocabulary edit during *Build MeSH synonym list for search* no longer drops the headings fetched
  so far.

## [0.8.0] — 2026-10-02

Retrieval, measured. A 96-question held-out benchmark (English and Korean versions of each
question, LLM-judged pooled relevance) drove every default below; on a 16,578-reference library
nDCG@10 went from 0.53 to 0.78 for English questions and from 0.18 to 0.78 for Korean ones.

### Added

- **Cross-encoder reranking** (OpenRouter `/rerank`, free `nvidia/llama-nemotron-rerank-vl-1b-v2`
  by default) for the search pane and chat — the largest single gain (English nDCG@10 0.62 → 0.78),
  about one second per search. Replaces the LLM reranker when on; falls back to retrieval order on
  any failure. MCP `search_library` takes `rerank: true` to use it.
- **Translate non-English searches.** A Korean question sat far from its English twin in embedding
  space (cosine ≈ 0.45), so the search pane and chat translate it to English with the chat model
  first (one short request, cached). MCP never calls the plugin's LLM; its tool description asks the
  agent to query in English.
- **Query expansion** for the keyword half of every search: aliases from a user-owned **search
  vocabulary** (JSON in the vault; any language — this is how Korean terms reach English papers) and
  NLM **MeSH entry terms** for the library's common subject tags, built once with *Build MeSH synonym
  list for search* and cached in the plugin folder. The meaning half keeps the user's words.
- **Diversify results** (maximal marginal relevance) as an option; off by default — it measured
  slightly worse here.
- `scripts/eval/`: the benchmark runner, judge and scorer. Questions and judgments stay local
  (`_eval/`, git-ignored).

### Changed

- **Search index memory**: vectors live in one packed `Float32Array` instead of Orama documents —
  about 1.4 GB less JS heap on a 59,000-passage index (3.7 → 2.3 GB, plus 0.5 GB outside the heap),
  and local search 261 → 198 ms. The on-disk format is unchanged; no rebuild needed.
- **Score fusion**: a keyword match only gets the vector half of its score when the embedding also
  ranks it among the top 500 passages (Orama's formula gave every keyword match a vector share).
  Measured better (English nDCG@10 0.55 → 0.63 with expansion).

## [0.7.9] — 2026-09-30

### Added

- **Citations in Live Preview.** `[@citekey]` now shows as its styled label (superscript number,
  `[1]` or author–date) while you edit, the same as in reading view; put the cursor on it to edit
  the source. Turned off together with reading-view rendering by the existing setting.
- **Hover a citation** in any view to see its authors, year, title and journal.
- **Choose citation style…**: search about 10,000 journal styles by journal name. Picking one sets
  the open manuscript's `csl:` (or the default style when no manuscript is open). The style list is
  downloaded once from the Zotero style repository and cached for 30 days.
- **Check references in this manuscript**: a report of every cited reference that is missing from
  the library, retracted (checked live against OpenAlex), without a DOI/PMID, or missing title,
  authors, year, journal, volume or pages.
- **Import straight from Zotero 7**: *Import references → From Zotero* reads the whole library or
  one collection from a running Zotero (enable *Allow other applications on this computer to
  communicate with Zotero* in Zotero's advanced settings). Duplicates are skipped as with files.

### Changed

- The MCP *Stop server* button no longer uses the deprecated `setWarning()` (same look on every
  supported Obsidian version).

## [0.7.8] — 2026-09-27

### Added

- **User guide** in English, Korean, Chinese, Japanese and Spanish (`docs/manual/`), with numbered screenshots from the
  real plugin, linked from both READMEs. `scripts/manual/capture.py <lang>` reshoots the
  screenshots by driving Obsidian, so the guide can follow UI changes and new languages.

### Fixed

- **Citation styles renamed in the CSL repository** resolve again: `csl: vancouver` (now
  `nlm-citation-sequence`) used to fail and fall back to APA. Unknown ids are looked up in the
  repository's `renamed-styles.json`.
- **Reading view** re-renders a note's citations when its `csl:` style or numbering changes;
  paragraphs whose text had not changed kept their old labels until the note was reopened.
- **Superscript styles** (Spine, AMA) keep superscript citations through Compile manuscript
  (`text<sup>1</sup>`, with no space before the number) and Export to Word; the compiled copy
  showed "text 1" and the Word file lost the superscript.

## [0.7.7] — 2026-09-24

### Fixed

- **PDF highlights:** a highlight with a malformed quad point no longer drops its text — the
  annotation's own rectangle is added whenever any quad is unusable, not only when all are.
- **PubMed titles:** entities are decoded — "&amp;" stayed escaped. Decoding runs once, first, so
  entity-escaped markup (`&lt;i&gt;`) is stripped like real markup and `&amp;lt;` stays "&lt;";
  numeric entities (`&#x3b2;`) decode too, through the same helper citeproc output uses.
- **Settings text fields** keep what you type, spaces included: clearing "References folder",
  "Ollama URL" or "OpenAI base URL" to retype it no longer snaps back to the default mid-edit, and
  the empty field shows the default as its placeholder. One helper, `effective()`, trims the value
  and applies the default (OpenRouter's base URL, not api.openai.com) wherever it is used.
- **OpenAI base URL / API key and Ollama URL** show whenever either the embedding provider or the
  chat LLM uses them — with embeddings on Ollama and chat on OpenRouter the key field was hidden.
- **Custom summary language** no longer hides itself while you type (typing "en" made it vanish).
- **Abstracts and titles:** tag stripping keeps comparators ("grade <II and >IV", "ASA <I and
  >III") and still removes any real tag — JATS (`<jats:p>`), MathML (`<mi>`), `<scp>`, and tags
  with attributes. A tag is a name followed by `>` or by `attr="value"` pairs.
- **Settings search on 1.13+:** every row is declared once with a `visible` rule, so a row shows
  up in search as soon as it applies (e.g. "Ollama URL" right after switching the provider). The
  definitions are now type-checked against Obsidian's own `SettingDefinitionItem` (no cast).
- Ollama embeddings are validated with the same `isNumberArray` check as the OpenAI path.

### Changed

- **Release workflow split:** a read-only `build` job runs `npm ci`, lint, build and tests; only
  the `publish` job holds write, OIDC and attestation permissions, and it signs the artifact the
  build produced. Code from a dependency no longer runs with a token that can create releases or
  request a signing token; the attestation still only proves which workflow and commit built the
  files.
- The 0.7 talk ships as a narrated video (`presentation/v07/video/`): MiniMax Speech 2.8 HD via
  OpenRouter, every sentence transcribed back and checked against the script, deck frames
  rendered exactly, captions and chapters for YouTube.

## [0.7.6] — 2026-09-24

### Changed

- **Settings are searchable on Obsidian 1.13+.** The settings tab is described once as
  declarative definitions (`getSettingDefinitions()`), which 1.13+ renders and indexes for its
  settings search ("Contact e-mail", "OpenRouter", "API key" now find the plugin). On 1.11.4–1.12
  `display()` draws the same definitions with the older Setting API, so there is one source of
  truth. Password fields and multi-button rows (MCP, CLI test) use the definitions' `render` rows.
- **One PubMed record mapping.** Add-by-PMID and PubMed search shared a copy-pasted esummary →
  CSL conversion that had drifted; both now use `esummaryToItem`. Titles have HTML tags stripped
  in search results too, PMCID is set in both paths, and the first DOI/PMC article id wins.
- **CI on Windows, macOS and Linux** (`.github/workflows/ci.yml`): lint, build, unit and MCP
  tests on every push, including a real `.cmd` spawn test for the CLI providers on Windows.

### Fixed

- **MCP on Windows:** the bridge resolved the vault with the JS `realpathSync`, the plugin with
  native `realpath`; on Windows only the native one expands 8.3 short names (`RUNNER~1`), so the
  two sides hashed different paths and the bridge never found the server. Both use native now.
  Found by the new Windows CI job.

## [0.7.5] — 2026-09-24

### Changed

- `child_process` is required directly again in the Codex/OpenCode CLI provider and the Word
  export. Routing it through the shared `nodeRequire` helper in 0.7.4 hid it from the Community
  review's static scan, so the review stopped reporting that the plugin runs external programs.
  It does (only when those features are used, and the README says so); the scan should see it.
- Embedding vectors and PDF highlight rectangles are checked with an `isNumberArray` type guard
  instead of a cast.

## [0.7.4] — 2026-09-24

Answers the Community directory's automated review of 0.7.3.

### Changed

- **Type-checks without `@types/node`.** The review lints without Node's type definitions, so
  every `typeof import("node:…")` in the desktop-only files (local index cache, Codex/OpenCode
  CLI, MCP bridge and server, Word export) became an unresolved type and hundreds of
  type-safety warnings. Those files now use small local interfaces for exactly the Node APIs
  they call (`src/util/nodeTypes.ts`), and `tsconfig.json` sets `"types": []` so the local lint
  sees what the review sees. Runtime code is unchanged.
- **Releases are built, attested and published by GitHub Actions** when an `X.Y.Z` tag is
  pushed (`.github/workflows/release.yml`), so `main.js`, `manifest.json` and `styles.css` carry
  build-provenance attestations.
- Dropped the unused `js-yaml` and `@orama/plugin-data-persistence` dependencies.

### Fixed

- A CLI process error always rejects with an `Error`.

## [0.7.3] — 2026-09-23

Answers the Community directory's automated review of 0.7.1.

### Changed

- **Minimum Obsidian version is 1.11.4** (was 1.7.2). The plugin keeps API keys in
  `secretStorage`, which arrived in 1.11.4; the review counts using it under an older
  `minAppVersion` as an error. The `data.json` fallback remains for vaults last opened on an
  older app.
- `LICENSE` is the plain MIT text so GitHub and the review recognize it; the CC BY-SA 3.0 note
  for the bundled CSL styles moved to `THIRD_PARTY_NOTICES.md`.
- Dev dependencies: `builtin-modules` replaced by Node's own `node:module` list, `js-yaml` by
  `yaml` in the tests (the review's module-replacement advice). Nothing shipped changes.

### Fixed

- A scalar numeric tag (`tags: 2024`) survives `add_reference`'s tag merge, and an unquoted
  numeric PMID now matches in "Link PDF files in a folder".
- Ollama embeddings are validated like OpenAI's: an empty or non-numeric vector fails loudly.
- A malformed PDF highlight point no longer stretches the highlight box to the page origin.
- Quoted labels match what the user sees ("Chat with library", "New tag", "Citation style"),
  the CSL style id placeholder is the literal id `nature`, and "Obsidian desktop" is spelled one
  way.

## [0.7.2] — 2026-09-23

Prepared for the Obsidian Community directory review.

### Changed

- **Lint runs at the review's severity.** The type-safety rules (`no-unsafe-*`,
  `no-base-to-string`, `restrict-template-expressions`) are no longer downgraded to warnings,
  and all 574 findings are fixed: external JSON (Crossref, PubMed, OpenAlex, Unpaywall, LLM and
  embedding responses, pdfjs, citeproc, Orama) is read as `unknown` and narrowed through small
  helpers in `src/util/json.ts`, keeping every fallback value as it was. Seven warnings remain
  on purpose: secretStorage feature detection and `setWarning` (both keep Obsidian 1.7.2
  supported) and the advisory to adopt declarative settings.
- UI text is sentence case. Command ids are unchanged, so hotkeys keep working; three visible
  names changed: "Download open-access PDF files for references without one", "Index linked PDF
  files", "Link PDF files in a folder to references".
- Timers use `window.setTimeout` for popout-window compatibility.

### Fixed

- Values YAML reads as numbers survive: an unquoted `PMID: 12345678` still opens PubMed, a
  numeric tag (`2024`) is kept when `add_reference` merges tags, and a quoted
  `cited_by_count: "57"` still shows in the reading queue and dashboard (new `text()` /
  `numLike()` helpers).
- An OpenAI-compatible embeddings response without a numeric `embedding` array (e.g. base64)
  now fails loudly instead of indexing empty vectors.
- Text that names another label keeps that label's casing ("Contact e-mail", "Find open-access
  PDF", ## References, `.ris`, NCBI E-utilities, ChatGPT).

## [0.7.1] — 2026-09-23

### Fixed

- **Link PDFs in a folder** no longer extracts every orphan PDF when no reference is left to
  link. One PDF whose name held `#`, `|`, `[`, `]` or `^` bypassed the early exit, so a fully
  linked library still ran pdfjs over the whole folder and reported every file as unmatched.

## [0.7.0] — 2026-09-23

Driven by running the plugin on a 1,265-reference library for a clinical guideline, and by a
feature comparison against Zotero and EndNote.

### Changed

- **Search index is ~8.6× smaller on disk.** The Orama database is no longer dumped as JSON
  (every embedding written as text, twice). The index is now `docs.json` + `vectors.f32`
  (raw Float32) + `meta.json`, and the Orama database is rebuilt on load. Measured: 1,000
  chunks at 1536 dimensions went from 64 MB to 7.5 MB; the owner's 8,151-chunk index from
  512 MB to about 61 MB. `INDEX_SCHEMA` is 4 — **run "Rebuild search index" once after
  updating**; the plugin says so on start-up. A leftover `orama.json` is deleted on the
  first save.
- **Enrich library metadata** now also re-queries notes missing only `volume` or `page`
  (ahead-of-print papers: 108 and 178 of 1,265 in the measured library were skipped before),
  runs through the batch pool with a progress bar and Cancel, and reports filled / unchanged /
  failed.
- **Library pane**: sort (newest/oldest year, title, first author, most cited, recently added),
  quick filters (has PDF, no PDF, unread, retracted), badges (PDF, retracted, status, citation
  count), journal in the meta line and the text filter, and 200 rows at a time so a large
  library stays responsive.

### Added

- **Codex CLI and OpenCode CLI as LLM providers** (desktop). Chat, reranking, summaries, MeSH
  suggestions and PDF metadata extraction run through your installed, logged-in CLI — no API
  key stored. Calls run from an empty temp folder with the CLI's own user config skipped (its
  MCP servers and hooks would otherwise start on every call: 23 s → 4 s for OpenCode, 9.5 s
  → 6 s for Codex). Batches use 3 workers instead of 15 for these providers (`poolWidth`).
  Settings: executable path (blank = probe the usual install folders) and a Test button.
  Embeddings still need OpenRouter/OpenAI or Ollama.
- **Keep the search index outside the vault** (setting, desktop): stores it in the OS cache
  folder so OneDrive / iCloud / Obsidian Sync stop re-uploading it after every reindex.
- **Link PDFs in a folder to references**: matches every PDF in a chosen folder to a reference
  by file name = citekey, then by DOI, PMID or title (+ year) found in the first 4,000
  characters of the PDF, and writes the `pdf:` link (and the extracted text when the note has
  none). Unmatched files are listed in `PDF link report.md`. Nothing is renamed or moved.
- **Check retraction status for all references** (and a re-check-everything variant): OpenAlex,
  8 at a time, writes `retracted:` and lists hits in `Retracted references.md`.
- **Download open-access PDFs for references without one**: Unpaywall, 4 at a time, saves
  `PDFs/<citekey>.pdf` only when the download is really a PDF (`%PDF` header), links it and
  stashes its text.
- **Merge duplicate references…**: a review modal per duplicate group with a proposed keeper;
  merges frontmatter (keeper wins, gaps filled, tags and MeSH unioned, `retracted: true` wins),
  appends the other notes' `## Notes`, moves a PDF text stash when the keeper has none,
  rewrites `[@old]` citations across the vault (code spans untouched, clusters de-duplicated),
  then trashes the others. A group whose files changed since the modal opened is skipped.
- **Export manuscript to Word (.docx)**: compiles citations the same way "Compile manuscript"
  does and runs Pandoc with the bundled academic template (Times New Roman 12 pt, double
  spaced). Pandoc path setting, blank = auto-detect.
- **Screening pane** (systematic reviews): one record at a time with its abstract; Include /
  Exclude / Maybe, key-question chips, evidence level, study design, a note, and one-click
  exclusion reasons; keyboard I / E / M, J / K, 1–5. Scoped to all references or a tag, with a
  running count of included / excluded / pending / unscreened. Writes through the same code as
  the MCP `set_reference_fields` tool (`src/data/screening.ts`), so tags always match.
- **Create PRISMA flow diagram…**: PRISMA 2020 counts for all references or a tag — identified,
  duplicates, screened, excluded (with reasons), full text retrieved or not, included — as a
  Mermaid flowchart plus a table, in `PRISMA flow (<scope>).md`.
- **MCP**: setup buttons for OpenCode and Antigravity (`agy`), and a setting to hide the seven
  note-editing tools (`list_notes`, `read_note`, `create_note`, `update_note`,
  `replace_in_note`, `move_note`, `trash_note`) so a client sees only the 12 library tools.

- **`set_reference_fields` refuses `include: include` without a key question** (none passed and
  none already on the note), and a blank `design`. The owner's screening pipeline already sent
  both; a client that didn't was writing includes the evidence tables could never place.
- A full index rebuild embeds four batches at a time (22,622 chunks took 19.5 min one at a time).

### Fixed

- **Search could null the stored embeddings.** Orama's `includeVectors: false` clears the
  vector on the *stored* document, not just on the returned hit, so a search followed by a
  save wrote empty vectors. `search()` now asks for vectors and simply doesn't read them.
- **The Word template never applied.** Its zip entries used Windows backslash paths
  (`word\styles.xml`); Pandoc looks for `word/styles.xml` and silently fell back to its own
  defaults (Aptos). Repacked, with the style fonts set to Times New Roman directly.
- A CLI that exits before reading its prompt no longer raises an unhandled EPIPE.

## [0.6.8] — 2026-09-22

### Changed

- **`get_reference_source` prefers a linked PDF's extracted text.** Bulk guideline work now
  downloads open-access PDFs into `PDFs/<citekey>.pdf` and runs "Index linked PDFs", stashing
  the full body under `## Full text (extracted)` — that stash is now tried first (when it is at
  least 2,000 characters), ahead of PMC full text and the PubMed/stored abstract. New
  `sourceType`/`source_type` value `"pdf-fulltext"`. New `stashedText()` helper in
  `src/ingest/pdfStash.ts` keeps the marker logic in one place. `summary_source: pdf-fulltext`
  counts as "full text" everywhere the plugin distinguishes full text from an abstract.

## [0.6.7] — 2026-09-22

### Added

Three MCP changes for running a systematic literature import and screening from an external
client (the owner's biportal endoscopy clinical-guideline project: ~1,200 PubMed papers searched month by
month, screened by abstract, summarized only when included).

- **`search_pubmed` caps at 150 results (was 50) and reports truncation.** PubMed's busiest
  months for this topic run to ~100 papers — every paper whose record carries only a year is
  indexed on January 1st — so a 50-cap forced topic-splitting of the query; 150 lets a plain
  month-by-month sweep cover everything. The response now carries `totalCount` (PubMed's own
  match count, previously discarded) and `truncated`, so a client can *see* that a query
  matched more than it returned instead of silently assuming it saw everything. New
  `searchPubmedPage` in `ingest/pubmedSearch.ts`; the modal's `searchPubmed` is unchanged.
- **`add_reference` takes optional `tags`.** Written on create, and *merged* onto the existing
  note when the paper is already in the library — so re-running an overlapping search chunk
  still tags what it finds. Returns `tagsAdded` (only what was newly written).
- **New `set_reference_fields` tool** for screening: sets `kq`, `include`
  (`include`/`exclude`/`pending`), `level` (1–5), `design`, `screening_note`, plus `add_tags`/
  `remove_tags`, under the same whole-note hash guard as every other write. It keeps a tag
  mirror (`kq-03`, `include`, `level-2`, `design-rct`) so `list_references`'s tag filter, the
  fill-gaps scope, and the chat pane's tag chips can all scope by screening state with no
  further changes; `list_references` also returns the four fields. Any key outside the
  whitelist is rejected before anything is written. The five keys are plugin-managed frontmatter
  and are stripped before citeproc rendering.

Regression tests for all three, each mutation-checked; the orchestrator independently
re-ran lint/build/test and re-verified one mutation claim before releasing.

## [0.6.6] — 2026-09-22

### Fixed

- **PubMed full-text lookup could silently attach a different paper's PMC article to a note**
  (`ingest/pubmedSearch.ts`'s `fetchPubmedRecord`). Its PMC-id query, `querySelectorAll
  ("ArticleId")`, searched the *entire* efetch XML document — but NCBI's XML also nests an
  `ArticleIdList` per *cited reference* inside `<ReferenceList>`, and an unscoped query returns
  the first `pmc`-typed id anywhere in document order, a cited reference's included. An article
  with no PMC of its own, whose earliest-listed reference happens to have one, got that
  reference's full text fetched and treated as its own. Confirmed live and not hypothetical: PMID
  39261320 (a letter, no PMC) returned PMC9002063 — a completely different, unrelated paper —
  caught only because an external client asked for the source text and noticed it didn't match
  the note it was pulled for, rather than writing a summary from it. Scoped the query to the
  article's own `PubmedData > ArticleIdList`, which excludes every nested per-reference one. This
  path is shared by PubMed search import, the MCP `get_reference_source` tool, and every
  re-summarize/backfill command, so the exposure wasn't limited to any one feature — a fix worth
  flagging even though it can't retroactively find notes it may have already mis-attached.
  Regression test added (`test/dom-shim.ts`, a from-scratch minimal DOMParser polyfill for Node,
  since `fetchPubmedRecord` relies on the real DOM global Electron provides and Node has none —
  its absence meant this whole function's XML-parsing logic ran untested until now, silently
  exercising only its catch-all fallback instead); mutation-checked against the live NCBI record.

## [0.6.5] — 2026-09-13

### Fixed

Follow-up to the 0.6.4 review (second review pass, six findings).

- **Graph-build failures are logged per paper with a summary count** (`graph/citations.ts`).
  The per-item catch swallowed offline/429 failures silently; each now warns with the
  citekey and the build ends with a failed-lookup count. The return shape is unchanged.
- **Heading-boundary rules unified at `#{1,6}` with tab support** (`cite/bibliography.ts`).
  `replaceSummaryBlock` still used `#{1,2}` after `splitAtReferences` moved to `#{1,6}`
  (its "same boundary rule" comment is true again), and both tails now accept a tab
  after the hashes.
- **Year-anchor threshold named** (`chat/rag.ts`). The `1000` cutoff is now
  `YEAR_BRACKET_MIN` with its limit documented (≥1000 cited sources in one answer).

### Added

- Retry-path tests for `requestWithRetry` via an injectable transport (immediate 200,
  one network throw then success, 429 then success); `test:unit` grows 108 → 111.
- Stale-cache regression test: a delete beating the invalidation never resurrects a
  ghost file.

## [0.6.4] — 2026-09-13

### Fixed

Correctness and robustness pass over the review findings (full-project code review).
All but the test-only change are covered by the existing suites (`test:unit` 108 checks,
live `test/integration.ts` sections); `test:mcp` still needs a real loopback listener.

- **One paper's network failure no longer aborts the whole citation-graph build**
  (`graph/citations.ts`). `buildNow` had no per-item catch, so a single throw discarded
  the entire pass; it now keeps going and preserves the previously resolved node on
  transient failures, like the incremental path already did.
- **A corrupt citation-graph cache is validated instead of trusted** (`graph/citations.ts`).
  `restore()` assigned the parsed JSON unchecked; it now shape-checks and records
  `restoreError` so the plugin reports it instead of failing silently.
- **Editing a note with a duplicate citekey no longer wipes the other note's index**
  (`index/manager.ts` + `index/store.ts`). `removeCitekey` clears every path under the
  key, so reindexing the second note deleted the first note's chunks; the reindex now
  skips with a warning, matching what a full rebuild already does.
- **Bracketed years (`[2020]`) survive chat history and answers** (`chat/rag.ts`). Both
  the history rewrite and the dangling-anchor sanitizer treated any `[digits]` as a
  source anchor; 4-digit brackets are now left alone.
- **`splitAtReferences` recognizes `###`-level headings** (`cite/bibliography.ts`). A
  `### References` heading was missed entirely and a `###` subsection after the
  bibliography was dropped from the reattached tail.
- **`getFile` no longer scans the whole vault per lookup** (`data/library.ts`). A lazy
  citekey→path cache (invalidated on create/change/move/delete) replaces the per-call
  scan that `buildBibliography` repeated once per cited key.
- **LLM calls retry network failures and surface empty answers** (`llm/client.ts`).
  `requestWithRetry` only retried status codes; connection resets/timeouts now get the
  same backoff. An Anthropic 200 with no text content throws instead of saving an
  empty answer that looks like success.
- **A failed index/graph restore is reported, not silent** (`main.ts`). `restoreError`
  from either store produces a Notice pointing at the rebuild command.

### Added

- Offline `test:unit` suite (108 checks) for the pure functions in `src/ingest/*` and
  `src/data/*`, wired into `npm test` ahead of the MCP and live integration suites.
- Regression checks for `###`-level References headings in `test/integration.ts`.

## [0.6.3] — 2026-09-13

### Fixed

Independent security review of the MCP module (Meta's Muse Code, high reasoning effort), every
finding verified against the actual source before being trusted and fixed. Nothing here is
reachable except by another process already running on the same machine.

- **A malformed Bearer header could crash the MCP server, not just fail to authenticate**
  (`http.ts`'s `authorized`). It compared the *string* length of the supplied token to the real
  one before `crypto.timingSafeEqual` — but a non-ASCII value can match that string length while
  its UTF-8 buffer is a different size, and `timingSafeEqual` throws on a buffer-length mismatch
  rather than returning `false`. Uncaught, that crashed the whole process (confirmed: an isolated
  repro threw and terminated Node outright, worse than the hang originally suspected). Any local
  process could trigger it, no authentication required. Now compares actual buffer length.
- **The bridge trusted its discovery file with no ownership check** (`bridge.ts`). The file's path
  is a predictable hash of the vault path, sitting in the shared OS temp directory — on a
  multi-user machine, another local user could plant a file there pointing at their own listener
  while Obsidian is closed (the normal state when an agent auto-spawns the bridge), and every tool
  call — including note contents — would be forwarded to it. The bridge now refuses a discovery
  file it doesn't own (POSIX only; Windows temp directories aren't shared the same way).
- **A pre-planted file or directory at the bridge/discovery path failed with a bare, unhelpful
  filesystem error** instead of naming the actual problem, and the recovery logic only handled
  `EEXIST`/`EPERM` — a directory in the way throws `EISDIR` on this platform and skipped the
  self-heal path entirely. The error now says what's blocking it and how to clear it.
- **`compile_manuscript`'s never-overwrite-the-source guard compared paths lexically**, so
  `Draft.md` and `./Draft.md` — the same file — passed as "different". Downstream checks happened
  to catch the one case tested by hand, which is exactly the kind of protection that stops working
  the moment the coincidence changes; the guard now compares normalized paths.
- **Error responses for an unexpected server failure always carried `id: null`**, so a client
  couldn't correlate the error to the request that caused it. Now echoes the parsed request's id
  when one was available.
- **`trash_note`'s description overclaimed recoverability.** It said the tool moves a note to
  "recoverable trash" unconditionally; Obsidian's `trashFile` honors the vault's own "Deleted
  files" setting, which can be permanent deletion. The description now says so.
- **A corrupted discovery file was left behind on `stop()`** instead of being cleared, pointing
  the bridge at a dead port until the next start overwrites it — self-healing but confusing in the
  meantime. Unparseable content can't be a live instance's valid file either way, so it's removed.



## [0.6.2] — 2026-09-11

### Added

- **MeSH terms/tags now count toward search relevance, not just filtering.** Until now `tags`
  was an Orama `enum[]` facet — exact-match only, invisible to full-text ranking, so a query
  mentioning a MeSH heading got no credit for a paper carrying that exact heading unless the
  user manually picked it from the filter chips. A tokenized copy of the same tags (`tagText`)
  is now indexed as a boosted full-text field (`INDEX_SCHEMA` bumped to 3 — rebuild the search
  index once after updating). It's a boost, not a filter: an unrelated query still ranks on
  passage text/vector alone, this only sways close calls and tag-only term matches.

- **The citation graph can now widen the reranker's candidate pool.** Vector/BM25 search and the
  citation graph (OpenAlex `referenced_works`) were entirely separate systems — one answered "what
  reads like the question", the other "what does this paper cite", and neither fed the other. With
  the LLM reranker on (`Settings → Rerank chat results with the LLM`) and the citation graph built,
  the top retrieved papers now seed a lookup for structurally coupled papers (sharing ≥2 references)
  that the text search missed entirely, offered to the reranker as unscored candidates — it decides
  whether they actually answer the question, so a bad match just sorts to the back rather than
  displacing a real hit. Skipped for a filtered question (the graph doesn't know about year/tag/
  author filters) and a no-op when the graph was never built or the reranker is off.

## [0.6.1] — 2026-09-11

### Fixed

- **MCP connection failed on a vault path with non-ASCII characters** (e.g. a OneDrive-synced
  folder with Korean/accented text in the name): `connect ECONNREFUSED` or "Obsidian MCP is
  unavailable" even with the plugin open and MCP enabled. macOS and cloud-sync clients can hand
  back the same visible path pre-composed (NFC) or decomposed (NFD) depending on how the folder
  was created, and the plugin (deciding the discovery filename) and the standalone bridge
  (`mcp-bridge.cjs`, finding it) hashed the vault path independently — a form mismatch on either
  side meant the bridge was looking for a file the plugin never wrote under that name. Both sides
  now normalize to NFC before hashing. Root-caused and reproduced end to end (a real Obsidian
  instance on a Korean-named OneDrive vault, and a regression test that starts the server with one
  Unicode form and connects the real emitted bridge with the other, in both directions).

## [0.6.0] — 2026-09-10

### Changed

- Changed the manifest id from `rag-obsidian` to `academic-paper-citation-manager` for Obsidian
  Community directory compatibility. Existing 0.5.x installations require the documented
  one-time plugin-folder migration; the GitHub repository and MCP connection name stay unchanged.
- Declared the plugin desktop-only because the shipped bundle contains the optional Node-based
  live MCP server.
- Updated every version file, deployment path, installation guide, MCP guide, and Community
  submission checklist for the exact unprefixed `0.6.0` release contract.
- Bundled pinned PDF.js code with its dynamic-evaluation paths disabled, and made the production
  build reject runtime code evaluation or executable CDN imports. Removed the experimental
  CDN-loaded Transformers.js provider; existing selections migrate to the default OpenAI-compatible
  embedding provider.

### Migration and privacy

- Legacy SecretStorage API-key values are copied to the new plugin-id keys on first load without
  deleting the old copies, preserving both migration and rollback.
- Added English and Korean migration guides and explicit disclosures for network services, LLM
  providers, runtime CDNs, API-key storage, local MCP access, and its temporary outside-vault
  discovery file.

## [0.5.2] — 2026-09-10

### Added

- **Claude Code and Codex can now complete reference summaries without using Obsidian's LLM.**
  `get_reference_source` returns PMC open-access full text when available and otherwise an abstract;
  `save_reference_summary` writes the external model's structured summary with source/model
  provenance while preserving Notes and Highlights.
- `add_reference` now returns the next MCP action, and the server instructions teach clients the
  default `add_reference` → `get_reference_source` → external generation →
  `save_reference_summary` workflow.

### Safety

- Summary writes require the source read's current SHA-256 and stop with `CONTENT_CHANGED` instead
  of overwriting a note edited during generation. The plugin performs no LLM request in this flow.

## [0.5.1] — 2026-09-10

### Fixed

- **MCP now starts on Windows Obsidian.** Electron's renderer cannot resolve dynamic imports such
  as `import("node:crypto")`, which stopped startup before `mcp-bridge.cjs` could be generated and
  left Claude Code with `CONNECTION_CLOSED`. Desktop Node built-ins are now loaded synchronously
  with a lazy `require()` only after the existing desktop guard. Mobile paths remain untouched.

## [0.5.0] — 2026-09-10

### Added

- **Claude Code and Codex can use the live Obsidian vault through MCP.** Enable it in
  Settings → External AI (MCP), then copy the generated Claude Code command or Codex config.
  A standalone stdio bridge connects to the running desktop plugin over an authenticated
  `127.0.0.1` port; there is no remote service or persistent companion daemon.
- **Sixteen focused MCP tools** cover library/index status, hybrid evidence search, index rebuild,
  reference/tag browsing, PubMed search, explicit-identifier reference import, paged Markdown
  reads, create/update/exact-replace/move/trash, and cited manuscript compilation.
- **Safe external note management.** Paths are vault-relative Markdown only, the Obsidian config
  folder and traversal are blocked, symlinks are checked by real path, creates never overwrite,
  writes are serialized, and edits/moves/trash require the latest whole-note SHA-256. Trash uses
  Obsidian's recoverable trash behavior.
- **MCP contract and security checks** exercise the generated bridge as a child process, actual
  loopback HTTP authentication, discovery-file permissions and cleanup, request limits, JSON-RPC
  request correlation, path/symlink containment, mutation conflicts, every tool family, and
  source-preserving manuscript compilation.
- Complete English and Korean setup, workflow, security, and troubleshooting guides in
  `docs/MCP.md` and `docs/MCP.ko.md`.

### Changed

- Manuscript rendering is now shared pure logic used by both the existing Obsidian command and
  MCP. MCP compilation writes a separate output note and requires its current hash before replacing
  an existing output; the source manuscript is never changed.
- Production builds keep Node built-ins external for the desktop-only MCP transport. The rest of
  the plugin remains mobile-capable and the MCP controls explain their desktop requirement.

### Privacy

- The MCP path does **not** call Chat with library, paper-summary LLMs, or the LLM reranker. Claude
  Code or Codex owns all reasoning and prose. Library search and index rebuild may use only the
  embedding provider already configured in Obsidian.
- A new random 256-bit token is created per server start. Discovery and bridge files use owner-only
  permissions where supported; stopping/unloading removes discovery state and closes the port.

## [0.4.19] — 2026-09-09

### Changed

- **Summaries, MeSH suggestions and PDF metadata extraction skip the thinking pass too.** Same
  reasoning as the chat answer: each has its source text in front of it and a fixed output shape,
  so on OpenRouter they now send `reasoning: {enabled: false}`. Honest measurement: unlike the
  reranker (4,223 thinking tokens, 50s → 8s), these paths barely reasoned to begin with (~145
  tokens), so the saving is small — a real re-summarize takes ~20s either way and still returns
  full EN sections plus the Korean block.

## [0.4.18] — 2026-09-09

### Added

- **A per-reference cap on retrieval.** One paper whose PDF full text is stashed in the note splits
  into dozens of chunks and used to take every slot: on a real question, 20 retrieved passages came
  from only 10 papers, half of them from two. Retrieval now over-fetches and keeps at most three
  chunks per reference, topping the list back up from what it skipped when few papers match — so a
  question only three papers can answer still gets its full top-k. Same question, after: 20 passages
  across 13 papers.

- **Chat answers no longer wait on the model thinking first.** On OpenRouter, "Chat with library"
  and the reranker both send `reasoning: {enabled: false}`: the sources are already retrieved and
  ranked, so the answer is a reading-and-citing job that thinking tokens were only slowing down.
  Sent to OpenRouter only — a plain OpenAI endpoint rejects the unknown field.

- **Optional LLM reranking of chat results** (`Settings → Rerank chat results with the LLM`, off by
  default). With it on, chat retrieves twice as many passages and has the model order them by how
  well they answer the question before the answer is written — one extra request per question. A
  reranker that fails, times out, or replies with something unparseable falls back to the retrieval
  order, so an answer is never blocked on it.

### Changed

- **Retrieval returns 20 chunks, not 8.** Eight passages is thin for a real question against a
  library of any size — an answer would lean on two or three papers when a dozen had something to
  say. New installs default to 20 (`Settings → Results (top-k)`, still 3–30); an existing vault
  keeps whatever it already had.

## [0.4.17] — 2026-09-09

### Added

- **"Build citation graph" is a command.** It used to exist only as a button inside the Related
  pane, which you had to open first to find it. It is now in the palette next to "Show related
  papers"; the button stays and runs the same job.

### Fixed

- **The citation graph keeps itself current.** It was built once, by hand, from the Related pane's
  button — every reference added afterwards was invisible to it until you remembered to press that
  button again, which is what made the pane look broken on a growing library. A note added to a
  built graph now joins it on its own (one OpenAlex request for the new paper; the papers already
  citing it need no re-fetch), and a deleted or renamed-away note is pruned. Views subscribed via
  `CitationGraph.onChange` redraw when that happens, so the Related pane fills in behind you
  instead of showing "this note isn't in the citation graph yet". A graph that was never built
  stays empty and silent — no background traffic for a feature you haven't used.

- **The chat can build the search index itself.** With no index, the chat pane told you to go to
  the search pane and click "Rebuild index" — a dead end at the moment you asked your first
  question. The notice now carries the button.

## [0.4.16] — 2026-09-08

### Added

- **Citations land inside the sentence.** Suggest-citations / unsupported-claims insert `[@key]` before the terminal full stop and after a space (`stays [@key].`), merging into an existing cluster when the cursor sits on one.

- **The search pane's filters reach the chat.** The year-range / author / tag-chip row is now a
  shared component (`src/ui/FilterRow.ts`) and sits in the chat pane too, between the log and the
  input: whatever is set there scopes the retrieval behind the next answer. A scoped answer labels
  its source list with what it was narrowed to (`Sources (2022–2025 · tag: endoscopy · author: kim)`),
  an unscoped one still just says `Sources`, and a question that filters everything away says so
  and suggests loosening the filters. The label is kept with the persisted turn, so a replayed
  conversation still shows the scope each answer was given under; the filter row itself is
  pane-local and starts empty, and "Clear" resets it.
- **Evidence for the paragraph you are writing.** Two editor commands. **Suggest citations for
  selection** hybrid-searches the selected text (or the paragraph under the cursor), lists the
  best-matching references with title · year · score and the matching chunk, and inserts
  `[@citekey]` at the cursor — merging into the cluster the cursor sits right behind, so
  `[@a]` becomes `[@a; @b]`. **Find unsupported claims** walks the paragraphs above
  `## References`, flags the ones that assert something (≥ 8 words, ends in a full stop, not a
  question, not signposting or a figure pointer) and cite nothing, and offers a one-click
  *Suggest* per paragraph that inserts the citation at that paragraph's end.
- **Index the PDFs you already have.** A note whose `pdf:` links a file in the vault (an OA
  download, or a link you made by hand) contributed nothing to search beyond its abstract. Two
  commands now fix that: **Index linked PDFs** walks the library, extracts the text of every
  linked PDF that has no `## Full text (extracted)` section yet, and stashes it in the note so the
  incremental reindex embeds it (progress + ✕ cancel in the status bar); **Index this note's PDF**
  does the one in the active pane. **Download open-access PDF** now stashes the text of the file it
  just saved, so a downloaded paper is searchable without a second command — if pdfjs cannot load
  (mobile webview, CDN blocked) the download still succeeds and says the text was not indexed.
  The stash marker, the ~200k-character cap and the `pdf:` link parsing live in one place
  (`src/ingest/pdfStash.ts`), which PDF import now writes through too — so its stash grew from
  20k to the same 200k cap.

### Fixed

- **Annotated bibliography reads the new `## Summary` heading** (0.4.14 changed the heading; the export still only matched `## Summary (EN)`).
- **A whole-paragraph selection cites at the right place.** A triple-click selection carries its
  trailing newline, so "Suggest citations for selection" put the `[@key]` at the start of the
  *next* line; the insertion point is now the paragraph's own end.
- **Suggest citations offers more than one reference.** Only the top-K chunks were retrieved
  before being collapsed to one row per reference, so a paper indexed with its full text could
  own the whole list; retrieval now asks for five times top-K.
- **"Index linked PDFs" and "Extract PDF highlights" find the same file.** Both now share one
  resolver: the `pdf:` link first, then `PDFs/<citekey>.pdf`. A link with a page anchor
  (`[[paper.pdf#page=3]]`) resolves too, instead of counting as "no PDF".
- **A citation can no longer land in the wrong note.** If you open another note while the
  evidence search is running, the suggestion says so instead of inserting into the note you
  switched to.
- **Cancelling "Index linked PDFs" reports honestly.** The notes the cancel stopped are counted
  as `· N cancelled` rather than as "skipped (no PDF / already indexed)".
- **Cluster merge is stricter and punctuation-aware.** Citing next to `[@a].` now yields
  `[@a; @b].` instead of `[@a] [@b].`, and a bracket that merely contains an `@` (an e-mail
  address, say) is left alone: a cluster is only merged into when every key in it is a citekey
  in your library.
- **Callouts, tables and comments are not claims.** `%%…%%` and `<!-- … -->` blocks, `>` quote
  lines and `|` table rows are no longer offered by "Find unsupported claims" or picked up as
  the paragraph under the cursor.

### Changed

- Internal: the extracted-text cap and the "no extractable text" check live once in
  `src/ingest/pdf.ts`/`src/ingest/pdfStash.ts` instead of at each call site; "Index linked PDFs"
  writes each note as its text lands (a crash mid-batch keeps what is done); `RagAnswer` no
  longer echoes the filters back and `FilterRow` lost its unused `onChange` argument.

## [0.4.15] — 2026-09-08

> Requires Obsidian 1.7.2 or newer (`Workspace.revealLeaf`); earlier releases claimed 1.5.0.

### Added

- **A drawn citation map in the Related pane.** Above the existing lists, the pane renders the
  active reference's neighbourhood as an SVG force layout: the active paper pinned at the centre,
  the library papers it cites and that cite it as solid nodes (a small arrowhead shows which way
  the citation runs), bibliographically coupled papers on a dashed edge, and the frequently-cited
  works you *don't* have as dashed nodes. Clicking a solid node opens that note; clicking a dashed
  one opens **Add reference** prefilled with the work's OpenAlex id, so a gap in the library is one
  click from being filled. Hovering a node shows the full title. The map caps at the 40
  best-connected nodes so a hub paper stays readable, and says how many were left out; the text
  lists below are unchanged and remain the accessible fallback.

### Changed

- **Review pass on the Phase 3 work.** The citation map draws its local neighbourhood immediately and adds the dashed "missing" nodes when OpenAlex answers (offline, the local map stays and the list heading says so); titles are looked up once per pane refresh instead of one vault scan per node; `missingFrequent` is cached per graph build; rim labels are no longer clipped. `detectId` recognises OpenAlex ids and `openalex.org` URLs (`fetchMetadata` resolves them to a DOI/PMID), so the Add-reference box and the map's dashed nodes share one path. A MeSH term NCBI could not be asked about stays a tag but is no longer written to `mesh_terms`.

- **Citation map nodes render.** `createSvg` adds class tokens one at a time, so the node group's two classes are passed as an array; a space-joined string threw and left the map with edges only (caught in the vault, not by the layout tests).

- **`npm run lint` is a usable gate.** The untyped-JSON `no-unsafe-*` backlog and the six documented exceptions (feature-detected `secretStorage`, the two CDN loaders) are warnings in `eslint.config.mjs`; the run fails only on findings a store review would block on.
- **Unverifiable MeSH terms split on commas.** When NCBI cannot be reached, a comma-separated suggestion is kept as its pieces rather than as one long tag.

- **Mobile guards.** Code-level mobile audit (no device changes behavior on desktop): the
  citation-graph "missing paper" link now falls back to a `Notice` when `window.open` isn't
  available, the pdfjs/Transformers.js CDN loaders raise a clear "…is unavailable" message
  instead of a raw fetch error when the dynamic import is blocked, and the settings tab now
  states whether API keys are in the OS keychain or in `data.json`. See `docs/MOBILE.md` for
  the full feature matrix and a manual iOS QA script.
- **Community-store review pass.** Added `eslint-plugin-obsidianmd` (`npm run lint`) and worked
  through its findings against the [plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines):
  settings-tab headings now use `setHeading()` instead of raw `<h2>`, inline `element.style.*`
  assignments moved to CSS classes, `document.createElement`/`createDocumentFragment` in the
  citation-rendering path switched to the cross-window-safe `createSpan`/`createEl`/`createFragment`
  helpers, stray `console.log` calls became `console.debug`, redundant ribbon/pane "RAG Obsidian"
  self-branding was dropped, and `minAppVersion` was corrected to `1.7.2` (the real floor for
  `Workspace.revealLeaf`, found by the linter's API-version check). See
  `docs/STORE_SUBMISSION.md` for the full checklist, the remaining known exceptions (the CDN
  dynamic-import trick, `secretStorage` feature-detection, and the untyped-JSON `no-unsafe-*`
  backlog), and the submission text.

## [0.4.14] — 2026-09-08

### Added

- **Chat that survives closing the pane.** The chat log is persisted to the plugin folder
  (`chat.json`, last 50 messages) and replayed when the pane reopens — sources and all. The
  model still only sees the last 8 messages, so prompt cost is unchanged. A **Clear** button
  next to Send wipes the log and the file.
- **"Save as note"** on every answer, plus the command **Save latest chat answer as note**
  (`save-chat-answer`). It writes `Chat/<yyyy-mm-dd> <question>.md` holding the question and the
  answer with its `[n]` anchors rewritten to `[@citekey]` clusters — so a chat result is a
  citable draft that **Update bibliography** can finish. Adjacent anchors (`[1][3]`) collapse
  into one `[@a; @c]` cluster; a run holding a number with no source behind it is left exactly
  as written, and anchors inside code are never touched.
- **Scope for "Summarize and tag references (fill gaps)"** — three new ways to run it besides
  the whole library: **"Summarize and tag this reference"** (the active note), and
  **"Summarize and tag references in a folder or tag…"**, which opens a fuzzy picker over the
  folders under the references folder and every distinct tag in the library. The batch command
  itself is unchanged when run with no scope.
- **Year, tag and author filters in the search pane.** Under the query box: a **From**/**To**
  year range, an **Author** box (family name, case-insensitive), and a **Tag** box that
  autocompletes from the tags already in the library and turns each entry into a removable
  chip. Several chips are ANDed — a hit must carry every one of them. The filters live on the
  pane (not in settings), so they reset when Obsidian restarts, and they apply to **"Search
  library"** only; chat retrieval is unfiltered.

- **Summary language setting** — a new "Summary language" dropdown (English / Korean /
  English + Korean / Custom…) controls what language `summarizeSource` writes AI paper
  summaries in. Default `en+ko` keeps the existing English-sections-plus-Korean behaviour;
  `en` or `ko` write structured sections in one language only; a free-text language name (via
  Custom…) asks for the same structured summary in that language instead. The note heading is
  now a single stable `## Summary` regardless of language (previously `## Summary (EN)` /
  `## 요약 (KR)`), so "Re-summarize this reference" and the backfill still find and replace it —
  the matcher also still recognises the old two-heading shape on existing notes.

### Changed

- **Search index schema bumped to 2** — chunks now carry `author` (family names, lowercased) as
  a filterable facet, and `tags` changed from a full-text field to an exact-value one so a
  multi-word tag such as `Spinal Fusion` can be filtered on as a single value. An index built
  by an older version can't answer the new filters, so it is dropped on load exactly like an
  embedding-model change: the pane shows *"Index not built"* until you run **Rebuild search
  index** once. Nothing in the vault changes — only the plugin's own index files.

### Fixed

- **MeSH verification treats an HTTP error as an error.** A 4xx/5xx from the NCBI mesh database used to read as "no such heading" and be cached, so one rate-limit reply could strip tags for the rest of the session.
- **A two-sided year filter no longer throws.** `SearchFilters` sent Orama `{ gte, lte }` on one
  property, which it rejects with `INVALID_FILTER_OPERATION` — nothing exercised both bounds at
  once until the search pane started offering them. It now uses `between`.

## [0.4.13] — 2026-09-08

### Added

- **Cancel and progress for the two batch operations** — "Add selected" in the PubMed search
  modal and "Summarize and tag references (fill gaps)". Both now show live progress in the
  status bar (`Adding 12/50 · 3 failed`) with a ✕ that stops the batch; the command palette's
  **Cancel current batch** does the same for the keyboard. Cancelling lets the papers already
  in flight finish and writes them — the closing notice says how many were written and how many
  were never started. Only one batch runs at a time. Previously a 50-paper add could only be
  stopped by quitting Obsidian.
- **"Re-summarize this reference"** — redoes the summary on the active reference note and
  replaces the existing `## Summary (EN)` / `## 요약 (KR)` block in place (a following
  `## Notes` / `## References` / `# Appendix` survives). Source is the same as the batch
  backfill: PMC full text when the PubMed record has one, else the abstract. Until now a poor
  summary — or one from a cheaper model — could only be redone by hand-editing frontmatter,
  because the batch command skips notes that already have one.
- **"Re-summarize references made by an older model"** — rewrites every note whose summary a
  different model produced. Notes with no source text are skipped; progress is shown as it goes.
- **`summary_model` frontmatter** — the `llmModel` id that wrote the summary, recorded on note
  creation, by the backfill and by both commands above. A note without the key counts as stale,
  so the first run after upgrading picks up everything summarized before 0.4.13.

### Removed

- **`scripts/fetch-refs.cjs` and `scripts/retag.cjs`.** Both predate the in-app commands
  ("Search PubMed" and "Summarize and tag references (fill gaps)") they duplicate.
  `retag.cjs` was worse than redundant: it still branched on `descriptors.length` instead of
  counting what `keywordsToTags` actually yields — the tagging bug fixed in the plugin in
  0.4.9 — so running it would re-introduce four-tag notes. `scripts/to-docx.cjs` and
  `scripts/deploy.cjs` are unaffected; they have no in-app equivalent.
- **The ontology pack.** It never worked as advertised: the toggle that was supposed to enable it
  read nothing, and a pack path that did not resolve fell back silently to an 8-concept spine
  demo, so "Tag note with ontology concepts" tagged papers with a handful of unrelated ids. Real
  MeSH headings on every PubMed reference cover the use case. Gone: `src/ontology/`, the
  `tag-concepts` command, the "Ontology (optional)" settings section, the `ontologyPackPath`
  setting and the `concepts` frontmatter field.

### Changed

- **Notes now keep what a lookup already learned: `PMCID` and `mesh_terms`.** A PubMed note
  stores its PMC id (CSL's own `PMCID` variable — not stripped from citations) and the canonical
  MeSH headings that produced its tags. "Summarize and tag references (fill gaps)" reads both
  instead of re-fetching the PubMed record and re-asking the model for headings it already
  produced; a note that already has an abstract, a `PMCID` and `mesh_terms` makes no network
  call at all for the MeSH step.
- **`main.ts` split into `src/commands/`** (`library`, `writing`, `openaccess`, `backfill`).
  `main.ts` keeps the plugin lifecycle, command wiring and the shared plumbing the modules call.
  Internal only — command ids, names and behaviour are unchanged.

### Fixed
- MeSH verification no longer caches a transient NCBI error (429/offline) as "not a heading"; unverifiable terms are kept verbatim instead of being dropped for the rest of the session.

## [0.4.12] — 2026-09-08

### Fixed

- **Mixed-tier NCBI requests keep the stricter spacing.** The queue timed each turn by that
  turn's own tier, but the wait is measured from the *previous* request — so a call made with an
  API key could fire 110 ms after a keyless one that had counted against the address's 3/s
  budget. The gap is now the larger of the two neighbours.

## [0.4.11] — 2026-09-07

Second review pass. The tag top-up was splitting MeSH headings in half.

### Fixed

- **Inverted MeSH headings are no longer torn apart.** NLM publishes names like
  "Decompression, Surgical" and "Diabetes Mellitus, Type 2" — the comma is part of the heading —
  and the parser split on commas, turning one real heading into two fragments. "Surgical" is
  itself a heading, so nothing looked wrong while the correct term was lost. Headings are read
  one per line, and a line that is not a heading is offered to the MeSH database piece by piece,
  so a model that answers with a comma list still works.
- **Suggested headings are verified, not pattern-matched.** Anything the MeSH database does not
  recognise is dropped instead of kept verbatim, which removes the whole class of "a sentence
  became a tag" bugs — no prose heuristics left to tune.
- **Real headings that begin with a digit survive** ("5-Methylcytosine", "3T3 Cells"); the
  list-marker strip was eating them.
- **A failed MeSH request no longer excludes a note forever.** `mesh_backfilled` was written
  before the call, so an expired key marked every under-tagged note in one run with no way back
  except hand-editing YAML. It is written only when a reply arrived and the note is still short.
- **Notes with nothing to work from** — no PubMed record and no abstract — are skipped instead
  of re-queued on every run.
- **Retry backoff is jittered.** 15 workers that hit the limit together also woke together and
  reproduced the burst; the delay is now spread across a random 0.5–1.5× window.
- MeSH lookups are memoised, so the same handful of headings is not re-resolved for every paper
  in a batch.

### Changed

- Tests: the retry path had no coverage at all (`MAX_ATTEMPTS = 1` left the suite green) and the
  gate test had dropped the stricter keyless tier. Both are covered now — a mock endpoint that
  answers 429 with `Retry-After` and then 200, and an assertion on the 3/s ceiling — along with
  inverted headings, digit-leading headings and list markers. The obsidian shim forwards real
  response headers so the `Retry-After` branch is reachable.

## [0.4.10] — 2026-09-07

Review pass over 0.4.9. Raising the worker pool to 15 exposed everything below.

### Fixed

- **Rate-limited LLM calls are retried instead of dropped.** 15 papers in flight can push a
  provider over its per-minute budget; the client threw on the first 429 and the paper was
  added without its summary. HTTP 408/409/429/5xx now back off (honouring `Retry-After`) and
  retry up to four times.
- **A failed MeSH suggestion no longer throws away the summary** that was just paid for, and
  the note is no longer marked failed for it.
- **A model that answers in prose cannot write a sentence into your tags.** Unmatched terms
  survive canonicalisation verbatim, so "Here are 8 MeSH headings…" became a tag. The heading
  list is parsed at the point tags are built, so every caller is covered.
- **`tags:` written as a bare string** (`tags: ube`) is read as one tag instead of being spread
  into single letters.
- **"Fill gaps" is idempotent again.** A note that cannot reach five tags — no PubMed record, a
  niche topic — was re-selected on every run and re-charged an LLM call plus a round of MeSH
  lookups. The attempt is recorded in `mesh_backfilled` and not repeated.
- **The MeSH-only request asks for 4096 tokens**, not 512: a reasoning model spent the smaller
  budget on thinking and returned empty text, so tags were silently never added.
- **The NCBI queue no longer charges for an idle wait** (it sleeps only the remainder of the
  gap since the last request), and it stopped inferring the rate tier by searching the query
  string for "api_key" — a contact address containing that substring selected the wrong tier.
- **Every NCBI request goes through one queue.** The gate covered `ingest/pubmedSearch.ts` only,
  leaving three call sites in `ingest/metadata.ts` free to blow the same limit; it now lives in
  `ingest/ncbi.ts` and both modules route through it.

### Changed

- Tests: the pool/gate checks compared constants to constants and could not fail. They now
  measure the gate's actual spacing across concurrent callers, assert an idle gate returns at
  once, and check the tag minimum against `MIN_TAGS` rather than a lower literal. Each was
  mutation-checked.

## [0.4.9] — 2026-09-07

### Changed

- **Notes get at least five topic tags.** PubMed's MeSH is authoritative but thin on recent
  papers, and blanket headings such as "Humans" are dropped, so a paper could land with three or
  four tags — or with author keywords only. When the tags that would actually be written come to
  fewer than five, the summary's own MeSH suggestions top them up, snapped to official NLM
  headings first (never invented). "Summarize and tag references (fill gaps)" now also picks up
  notes that have too few tags, not only notes with none, and asks for headings alone rather
  than re-summarizing a paper it already summarized.
- **The worker pool is sized for the LLM, not for PubMed.** 15 papers are in flight regardless
  of the PubMed key; NCBI's own ceiling (3 requests/second, 10 with a key) is held by a request
  gate inside the PubMed client, so extra workers queue there instead of drawing HTTP 429s.

## [0.4.8] — 2026-09-07

### Changed

- **Adding papers and filling gaps now run several at a time.** Both walked their list one
  paper at a time, and each paper waits on a PubMed record, sometimes a PMC full text, and a
  summary — so a batch took as long as the sum of its parts. The network and LLM half now runs
  3 at a time, or 6 when a PubMed API key is set (NCBI allows 3 requests/second without one and
  10 with). Measured in a real vault: 14 papers added with summaries and MeSH tags in 119 s,
  about 9 s each.
- Vault writes stay sequential on purpose: `createReference` derives the citekey and filename
  from what is already in the vault, so concurrent creates could pick the same name. Duplicates
  are also checked before and after the parallel phase, since two selected hits can be the same
  work.

## [0.4.7] — 2026-09-07

### Added

- **"Summarize and tag references (fill gaps)"** — writes the AI summary and MeSH tags into
  references that were added without them: the LLM key missing at the time, the summary toggle
  off, or the paper not yet MeSH-indexed. Notes that already have both are skipped, so it is
  safe to re-run. It re-reads each PubMed record once for the abstract, the MeSH headings and
  the PMC id, so open-access papers are summarized from the full text here too. The docs had
  promised this batch backfill since 0.3.0; it never existed outside a terminal script.

### Changed

- **Search PubMed: "Max results" now starts at 20** instead of 8.

## [0.4.6] — 2026-09-07

### Changed

- **A fresh install is configured for OpenRouter.** Both providers now default to
  OpenAI-compatible with the base URL set to `https://openrouter.ai/api/v1`, chat on
  `deepseek/deepseek-v4-flash-0731` (answers on `deepseek/deepseek-v4-pro-0813`) and embeddings
  on `openai/text-embedding-3-small`. One key then covers chat, summaries and embeddings and
  nothing has to be installed locally. Existing vaults keep their own settings.
- The provider, model and base-URL hints in settings now say which id shape belongs to which
  endpoint, since OpenRouter prefixes model ids and OpenAI does not.

### Removed

- **The "Enable ontology" toggle**, which never did anything — no code read it. MeSH tags are
  attached automatically when a paper is added from PubMed; an ontology pack is an optional
  extra applied by its own command, and the settings text says so now. The pack path hint also
  spells out that the `.json` extension is required.

### Fixed

- Korean README: the version badge had been stuck at 0.3.0 since that release — only the
  English badge was being bumped. CLAUDE.md's release procedure now names both.

## [0.4.5] — 2026-09-07

### Fixed

- **"Find duplicates" now catches the case it was written for** — it compared one signature
  per note (DOI, else PMID, else title), so the same paper added once by DOI and once from
  PubMed sat in different groups and the report said "No duplicates found". Notes are
  grouped when they share **any** identifier, transitively, which is the rule add-time dedup
  has always used. The grouping is now a pure function (`duplicateGroups`) with a test.
- **Docs pointed at a citation style that does not exist** — every example used
  `csl: european-spine-journal`, which is not in the CSL repository (404) and not bundled,
  so anyone following the README got "Citation style not found" and a silent fall back to
  the lightweight formatter. The bundled id for European Spine Journal is
  `springer-basic-brackets`.

### Changed

- README (en + ko): the install section leads with **BRAT** and a plain release download,
  so the plugin can be installed without a terminal. Building from source moved down to
  option C.

## [0.4.4] — 2026-09-07

### Changed

- **Renamed to "Academic Paper Citation Manager"** — Obsidian's community-plugin guidelines
  do not allow "Obsidian" in a plugin name (none of the 7 371 listed plugins carry it), and the
  store listing is the next step. The plugin **id stays `rag-obsidian`**, so the settings
  folder, `data.json` and the OS-keychain entries are untouched: existing vaults just see the
  shorter name.

- Docs: CLAUDE.md module map covers the 0.3.x/0.4.x modules (PubMed search, summarize,
  Unpaywall, retraction, import, export) and records the plugin-managed frontmatter, the
  `CONTACT_EMAIL` test variable, and the in-app CDP testing notes. READMEs list the two
  commands the tables had missed (find open-access PDF, tag with ontology concepts) and the
  Korean one gains the contact-e-mail note.

## [0.4.3] — 2026-09-07

Correctness release: three review passes over the 0.4.1/0.4.2 work plus in-vault testing
against a live Obsidian, OpenRouter, PubMed, OpenAlex and Unpaywall. No breaking changes.

### Fixed

- **Paper summaries stopped failing on Anthropic models** — the summarize call asked for
  16 384 output tokens, above the 8 192 ceiling of several Claude models, so the API answered
  400 for every paper. It asks for 8 192 now.
- **The raised token default now reaches existing vaults** — a stored `llmMaxTokens: 1024`
  (the pre-0.4.2 default) shadowed the new one, so upgrading users kept getting empty
  answers from reasoning models. That exact value is lifted once on load.
- **"Download open-access PDF" works on notes saved by older versions** — those keep the PDF
  link in `oa_url`; the command only read the new `oa_pdf`. It falls back, and the `%PDF-`
  check still rejects a landing page.
- **A re-run of "Find open-access PDF" clears a stale link** instead of leaving a dead
  `oa_pdf` behind to 404 on every download.
- **A citation with an unknown key stays visible** — `[@real; @typo]` rendered as if the typo
  were not there. Reading view and "Compile manuscript" now share one rule: a bracket is
  rewritten only when every key resolves.
- **Annotated bibliography no longer drops a reference** that citeproc skipped; the
  lightweight formatter fills the gap per key, not only when the whole style fails.
- **"Copy citation" only strips a leading `1. `**, so an entry whose text genuinely starts
  with a number (a corporate author like "3. Bundesliga …") survives.
- Reading-view rendering scans the library once per block instead of once per citekey, and
  the citation cache is evicted when a note is deleted or renamed.
- **"Check retraction status" is labelled OpenAlex**, which is what it queries — the command
  said Crossref.
- Talk scripts and deck: the citation style follows the note's `csl:` line, not its journal
  name (the container-title→style map was never wired up and has been removed); the command
  count says 33, matching `main.ts`.
- **Open-access lookup works once you set your e-mail, and says so when you have not** — the
  hardcoded `anonymous@example.com` fallback made Unpaywall answer 422 for every request, so
  "Find open-access PDF" always reported "No open-access copy found". It now asks for the
  OpenAlex contact e-mail instead.
- **"Compile manuscript" no longer rewrites citations inside code** — a manuscript that
  documents the `[@citekey]` syntax had its code spans and fenced blocks replaced with
  rendered citations. Reading view already skipped code; compile now shares that rule.
- **Bibliographies no longer print "Unread."** — the whole note frontmatter was handed to
  citeproc, and CSL defines a `status` variable, so every reference note's plugin-managed
  `status: unread` rendered into the entry (bibliography, compiled manuscript, copied
  citation, annotated bibliography). Plugin-managed fields are now stripped at the citeproc
  boundary. Found by running the plugin in a real vault.

## [0.4.2] — 2026-09-07

### Fixed

- `reasoning_effort` is recognised on router-prefixed model ids too (OpenRouter's
  `openai/gpt-5.1`), not only bare `o*` / `gpt-5*`.

### Added

- **Separate chat model** — Settings → *Chat model (optional)*: "Chat with library" can run a
  stronger model than paper summaries and PDF metadata extraction, which keep the default
  model. Empty means "same as default", so nothing changes for existing setups.
- README (en + ko): OpenRouter setup — one key and base URL drive both chat and embeddings.
- Settings: "OpenAlex contact email" is now **"Contact e-mail"** — the same address goes to
  OpenAlex, Unpaywall and PubMed, and open-access lookup does not work without it.
- 52 integration checks (chat-model routing).

### Changed

- **Max answer tokens** default 1024 → 8192, slider range 1024–32768, and the setting now says
  it applies to Anthropic only (OpenAI-compatible and Ollama endpoints use their own default).
  Reasoning models spend the budget on thinking before they emit an answer, so 1024 could
  return an empty reply; paper summaries ask for 16384 for the same reason.
- The integration suite builds its throwaway vault in `_testvault-auto/`, so a hand-made
  `_testvault/` for click-testing survives `npm test` (the suite wipes its vault each run).

## [0.4.1] — 2026-09-06

Code-review release: two review passes (`main.ts`, then all of `src/`) — 30 findings, all
fixed, no breaking changes. The index `meta.json` gains per-note content hashes: run
**"Rebuild search index" once** after upgrading; until then each note re-embeds once on its
first edit (as before) and then settles.

### Fixed (main.ts)

- **"Rebuild search index" command now rebuilds** (it only opened the Search view).
- **Citation syntax is one grammar everywhere** — reading view and "Compile manuscript" now
  use the same Pandoc rules as `extractCitekeys`: `[@a; @b]` renders both keys,
  `[@key, p. 23]` / `[-@key]` / `[see @key]` resolve, `[@key]` inside code spans / fenced
  blocks is left alone, and unknown brackets (e.g. an e-mail) are not turned into spans.
- **Open-access PDF download** refuses non-PDF bodies (a landing page stored in `oa_url` was
  saved as `PDFs/<citekey>.pdf`), and network failures in Unpaywall / Crossref-retraction /
  download show a notice instead of a stuck "Downloading…" toast and an unhandled rejection.
- **"Update bibliography" / "Compile manuscript"** recognise `## References` on the first
  line and without a trailing newline (no more duplicated sections).
- **"Extract PDF highlights"** no longer swallows a following `# H1` section on re-extraction.
- **"Find duplicates"** uses the same DOI/title normalisation as add-time dedup (no more
  false groups for short titles like "Editorial", `doi.org/` prefixes now match).
- **"Enrich metadata"** counts only notes it actually changed and asks PubMed first when the
  gap is the abstract (Crossref rarely has one).
- Generated notes ("Related to …", "Annotated bibliography — …") sanitise citekey-derived
  file names in one place (`writeAndOpen`).
- A key pasted or synced into `data.json` after the secretStorage migration is adopted
  (it was silently discarded in favour of the keychain copy).

### Changed (main.ts)

- **Annotated bibliography** renders the whole list in one citeproc pass (was one engine
  build per reference — seconds of UI freeze on big libraries) and lists entries in the
  style's order; "Copy citation" strips the `1. ` prefix of numeric styles.
- Export / citation-count backfill use the single-pass `Library.entries()` (no per-note
  vault scans).
- Reading-view citation cache is invalidated per note (whole cache only when a reference
  note changes), shares one in-flight render between blocks, and never caches a failed render.

### Fixed (src/)

- **Clicking a search hit / chat source / related-paper row opens the note again** — the
  views built `<folder>/<citekey>.md`, but notes are named `YYYY-Journal-Author-Word.md`
  since 0.3.x; they now resolve through `Library.getFile`.
- **Re-adding a paper deleted earlier in the session** no longer reports "Already in
  library" (session dedup entries are ignored once their note is gone).
- **Index persistence can no longer corrupt itself** — rebuild, debounced reindex and
  delete/rename are serialized, and a burst of edits persists once instead of per note.
- **PDF highlight extraction** honours `quadPoints` (pdfjs ≥ 4 returns a `Float32Array`),
  so multi-line highlights no longer pull in whole lines / the neighbouring column.
- **Retraction check** flags only `is_retracted` or "RETRACTED:" / "Retracted article:"
  titles (a paper *about* retractions is not retracted); DOIs are normalized + encoded.
- **OpenAI summaries** — `reasoning_effort` is only sent to reasoning models
  (`gpt-4o-*` answered 400); **Anthropic summaries** get a 4096-token cap so the KR summary
  and MeSH sections are no longer truncated away.
- **BibTeX / RIS export** tolerates numeric `page:` / `volume:` frontmatter.
- **Import PDF** dedups like every other add path; a PDF of a paper already in the library
  is attached to the existing note (text appended once).
- `detectId` accepts PubMed article URLs; PubMed dates keep the day in both add paths.
- Chat context escapes `</source>` inside retrieved passages (prompt-injection boundary).
- `added:` is the local calendar date, not UTC.

### Changed (src/)

- **Citation-graph build** no longer re-embeds every note: writing `openalex_id` (or any
  other plugin-managed frontmatter) leaves the chunk text unchanged and the indexer skips it
  (content hash stored in `meta.json`). One vault pass instead of `getItem()` per note.
- Embedding provider instance is cached per `provider:model` (Transformers.js kept
  rebuilding its ONNX pipeline on every search).
- PubMed add fetches each record's XML once (abstract + MeSH + keywords) and shares the
  name/date parsers with `metadata.ts`.
- 50 integration checks.

## [0.4.0] — 2026-06-10

Stability & security release: a deep code review pass (bug fixes), key storage migration,
and a security audit with hardening. No breaking changes; the index format gains a
path→citekey map (older indexes load fine).

### Added

- **secretStorage for API keys** — Anthropic / OpenAI / PubMed keys migrate automatically
  into Obsidian's `secretStorage` (OS keychain); `data.json` keeps them blanked. Older
  Obsidian versions fall back to the previous `data.json` behavior.
- **Add-time dedup hardening** — a session registry of normalized DOI / PMID / title
  catches double-adds that the metadata cache is too stale to see (including the same
  paper added once by DOI and once by PMID).
- **PMID confirmation** — typing bare digits into the Add modal now previews the fetched
  title / author / year and asks for a confirm click before creating the note (a pasted
  year like `2024` no longer silently adds an unrelated 1970s paper).
- **Multi-turn chat citations** — assistant turns remember their source order; earlier
  `[n]` anchors are rewritten to `[@citekey]` for the model, so follow-up answers can no
  longer mis-attribute claims to the wrong paper.

### Fixed

- **"Update bibliography" / "Compile manuscript" no longer delete content after the
  `## References` section** (e.g. an `## Appendix`) — only the References section itself
  is replaced.
- **"Rename tag" only touches library notes**, not the entire vault.
- **Index integrity**: an empty-library rebuild no longer poisons the index (which made
  all later indexing silently no-op); switching embedding models then editing a note no
  longer drops that note from the index; deleting a note whose filename differs from its
  citekey no longer leaves stale chunks behind; index writes are atomic (crash-safe) and
  validated on restore; duplicate citekeys can't abort a rebuild halfway.
- **Citation graph**: DOIs are normalized/encoded for OpenAlex (https://doi.org/-prefixed
  and SICI DOIs resolve now); titles with commas no longer 403 the title-search fallback;
  a wrong title match can no longer permanently backfill a bad `openalex_id`; transient
  failures keep the previous graph nodes instead of dropping them; "missing papers"
  counts deduplicate per-paper references (the sample-library count corrects 10 → 9).
- **Metadata**: trailing punctuation stripped from pasted DOIs; PubMed abstracts parsed
  from XML instead of storing the whole formatted citation blob; non-Latin first authors
  get an `anon` citekey fallback instead of colliding bare-year keys.
- **Citations & writing**: `[@key, p. 23]` locators and `[-@key]` parse correctly and
  code blocks are ignored; author-less references format without a leading orphan period;
  `@`-autocomplete no longer doubles brackets after a typed `[`.
- **Ontology**: cyclic packs can't hang `descendants()`; aliases containing punctuation
  ("Diabetes Mellitus, Type 2") now match; invalid pack files surface a Notice instead of
  a silent sample-pack fallback.
- **UI**: Add modal guards against double-submits; library pane only re-renders for
  reference-folder changes (debounced); PubMed key field is masked; progress notices
  always close on errors; export/report commands reliably open the file they create.

### Security

- `window.open` is restricted to http(s) URLs — a poisoned metadata record can no longer
  supply a `javascript:` URL.
- Open-access PDF downloads sanitize the citekey before building the save path and
  require an http(s) source URL.
- Rendered chat answers strip image/embed syntax (no auto-loading external beacons or
  note transclusions from model output); retrieved passages are delimited as quoted data
  with an explicit instruction that they are not instructions.
- CSL style ids from frontmatter are validated (no path traversal into vault reads or the
  styles CDN); PubMed API key is URL-encoded and kept out of thrown error messages.

## [0.3.0] — 2026-06-06

Rounds the tool into a full Zotero / EndNote replacement: journal-accurate citations
(citeproc-js / CSL), library import & export, and ~30 library-management commands.

### Added

- **Journal-style citations (CSL)** — "Update bibliography" renders the `## References`
  list in a real journal style via citeproc-js over the CSL-JSON frontmatter, and
  reading-view `[@citekey]` renders the matching in-text label (numeric `[1]` /
  superscript / author-date), numbered in document order. Bundled offline styles: Spine,
  The Spine Journal, European Spine Journal, AMA, APA + en-US locale; any other CSL style
  id is fetched from the CSL repo and cached. (`cite/csl.ts`)
- **Per-manuscript citation style** — a note's own `csl:` (or `citation-style:`)
  frontmatter overrides the global style, so each paper targets its journal
  (e.g. `csl: european-spine-journal`).
- **Import existing libraries** — "Import references": paste or load a **BibTeX / RIS /
  CSL-JSON** export (Zotero / EndNote / Mendeley) → reference notes, duplicates skipped.
  (`ingest/import.ts`, `ui/ImportModal.ts`)
- **Export** — library → **BibTeX / RIS / CSL-JSON** (`cite/export.ts`).
- **Duplicate detection** — match by DOI / PMID / normalized title on add / import; the
  Add modal opens the existing note instead.
- **Add by title** — free text in the Add modal runs an OpenAlex title search → metadata.
- **Compile manuscript** — a `(compiled)` copy with every `[@citekey]` resolved to its
  styled in-text label + a `## References` list (Pandoc-ready).
- **Library utilities** (~30 commands) — reading status + **reading queue** · live
  **Dataview dashboard** · **find duplicates** · **citation counts** + **retraction check**
  (OpenAlex) · **open-access PDF** download + **PDF highlight extraction** · **open online** ·
  **copy citation** · **suggest related papers** · **annotated bibliography** · **rename
  tags** · **enrich metadata** · **export citation network** (Mermaid).

### Fixed

- `openCitekey` / `getItem` resolve by frontmatter citekey (filenames are decoupled).
- Review pass: decode arbitrary numeric HTML entities; brace-aware BibTeX field parsing
  (deep nesting); `$`-safe highlight insertion; dependent-style cycle guard; non-Latin
  `authorTag` fallback.

## [0.2.0] — 2026-06-06

Renamed to **Academic Paper Obsidian Citation Manager** (display name; plugin id stays
`rag-obsidian`). Adds an in-app PubMed → summary → tagged-note workflow plus CLI tooling.

### Added

- **PubMed keyword search** — ribbon/command "Search PubMed": query → results (with
  open-access badge) → select → add as reference notes. (`ingest/pubmedSearch.ts`,
  `ui/PubmedSearchModal.ts`)
- **LLM paper summaries** — section-wise English (Background/Methods/Results/Conclusions)
  + concise Korean, written into each note. Uses the full text for open-access papers
  (PMC), the abstract otherwise. Runs at `reasoning_effort: high` (Gemini 3.x thinking).
  (`ingest/summarize.ts`)
- **MeSH topic tags for the graph view** — real PubMed MeSH descriptors when indexed;
  otherwise LLM-suggested terms snapped to official NLM MeSH headings (db=mesh); author
  keywords always appended; generic check-tags dropped and spelling variants folded.
- **Readable note filenames** — `YYYY-JournalAbbr-AuthorInitials-TitleWord` (e.g.
  `2022-SpineJ-ParkSM-Biportal.md`), decoupled from the short `[@citekey]`.
- **Tooling** — `scripts/fetch-refs.cjs` (CLI: search→summary→tagged note),
  `scripts/retag.cjs` (re-tag existing notes), `npm run deploy` (build + copy into vault),
  `.env` config.

### Fixed

- OpenAI/Gemini embedding order when the provider omits the `index` field for item 0.
- LLM MeSH fallback now triggers on zero MeSH *descriptors* (not zero terms), so an
  un-indexed paper with only author keywords still gets proper topic tags.

## [0.1.0] — 2026-06-04

First consolidated release. Phases 0–5 + optional ontology, verified by a 40-check
integration harness (live Crossref / PubMed / OpenAlex, Orama, mock LLM, pdfjs).

### Added

- **Bibliography manager (Phase 0)** — add references by DOI / PMID / arXiv (Crossref,
  PubMed E-utilities, arXiv); creates `References/<citekey>.md` notes with CSL-JSON
  frontmatter; unique-citekey collision handling; Library sidebar (browse + filter).
- **Semantic search (Phase 1)** — contextual-prefix chunking; Orama hybrid (BM25 + vector)
  index with JSON persistence and incremental reindex on edit/create/delete; pluggable
  embeddings (Ollama default · OpenAI/compatible · Transformers.js experimental); dimension
  auto-discovery; Search sidebar with rebuild.
- **Citation-grounded chat (Phase 2)** — provider-agnostic LLM client (Anthropic / OpenAI /
  Ollama); retrieval → numbered sources → `[n]`-anchored answer → formatted source list
  (APA / Vancouver / Plain); Chat sidebar.
- **PDF import (Phase 3)** — pdfjs text extraction (loaded from CDN at runtime); embedded
  DOI/arXiv detection → metadata fetch, else LLM metadata extraction; creates a note and
  stashes extracted text for indexing.
- **Citation graph (Phase 4)** — OpenAlex `referenced_works` edges (no LLM); per-note
  references-in-library, cited-by-in-library, bibliographic coupling, and "papers you're
  missing"; back-fills `openalex_id` into frontmatter; Related sidebar.
- **Writing support (Phase 5)** — `@` citekey autocomplete inserting `[@citekey]`;
  "Update bibliography" command rendering a sorted `## References` section; in-text
  `(Author, Year)` rendering in reading view (toggle).
- **Ontology (optional)** — pluggable JSON packs (`{ scheme, concepts:[{id,label,synonyms?,parents?}] }`)
  with alias linking and IS_A ancestor/descendant/expand; built-in spine sample; "Tag note
  with ontology concepts" command. SNOMED not bundled (license) — supply your own export.
- **Test harness** — `npm test` bundles real source against an Obsidian shim and runs a live
  integration suite.

### Notes

- Pure TypeScript plugin; `main.js` is built (esbuild) and shipped via release, not committed.
- API keys stored in `data.json` for now; `secretStorage` migration planned.
- Lightweight citation formatter; full CSL (citeproc-js) planned.

[0.1.0]: #010--2026-06-04
