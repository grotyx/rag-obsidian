import type ScholarRagPlugin from "../../main";
import { openaiKey, type CSLItem, type SummarySections } from "../types";
import { detectId, fetchMetadata, SourceId } from "../ingest/metadata";
import { fetchPmcFullText, fetchPubmedRecord, PubmedHit, searchPubmedPage } from "../ingest/pubmedSearch";
import { stashRange, stashedText } from "../ingest/pdfStash";
import { referenceAllowed, SearchFilters } from "../index/store";
import type { RerankOutcome } from "../index/manager";
import { summaryBlock, keywordsToTags } from "../data/reference";
import { applyScreening, hasKq, INCLUDE_VALUES, LEVELS, ROB_OVERALL, ROB_TOOLS, ScreeningFields } from "../data/screening";
import { joinNote, splitNote } from "../data/merge";
import { searchLogNote, suffixedPath } from "../data/searchLog";
import { replaceSummaryBlock } from "../cite/bibliography";
import { McpTool } from "./protocol";
import { McpVault } from "./vault";
import { tagKey, tagsOf, text } from "../util/json";
import { Finding, findingText, isRestated, parseFindingInput, parseFindings, quoteInSource, saveFindings } from "../data/findings";
import { canHostedRerank, hostedRerank } from "../index/rerank";
import { citingWorks } from "../graph/openalex";

type JsonSchema = Record<string, unknown>;

function objectSchema(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

const string = (description: string): JsonSchema => ({ type: "string", description });
const integer = (description: string, minimum = 1, maximum = 100): JsonSchema => ({
  type: "integer", description, minimum, maximum,
});
const strings = (description: string): JsonSchema => ({ type: "array", description, items: { type: "string" } });
const readOnly = { readOnlyHint: true, destructiveHint: false };
// Below this, a stash is probably just a stub or a failed extraction — fall back to PMC/abstract.
const PDF_STASH_MIN_CHARS = 2_000;

export const MCP_TOOLS: McpTool[] = [
  {
    name: "library_status",
    description: "Check the live Obsidian vault and search-index status. Use this when connection or index state is uncertain. Makes no model request.",
    inputSchema: objectSchema({}), annotations: readOnly,
  },
  {
    name: "search_library",
    description: "Search the same hybrid BM25+vector index as Obsidian (keyword half expanded with the library's synonyms and MeSH entry terms when enabled). Use before factual writing; cite only returned citekeys as [@citekey]. Calls the embedding provider and, unless rerank=false, a hosted cross-encoder (OpenRouter /rerank). Never an LLM. Write the query in English (the index is English; a Korean query retrieves poorly). Tip: a short hypothetical answer passage as the query often retrieves better than the bare question.",
    inputSchema: objectSchema({
      query: string("Natural-language or keyword evidence query."),
      limit: integer("Maximum passages to return.", 1, 30),
      year_from: integer("Earliest publication year.", 1000, 3000),
      year_to: integer("Latest publication year.", 1000, 3000),
      author: string("Author family name, matched case-insensitively."),
      tags: strings("Tags that every result must contain."),
      included: { type: "boolean", description: "Only references screened include (screening field include = \"include\")." },
      design: strings("Only references whose screening design equals one of these, case-insensitive."),
      excludeRetracted: { type: "boolean", description: "Drop references marked retracted: true." },
      rerank: { type: "boolean", description: "Reorder results with the hosted cross-encoder (one extra network call, under a second; it raised nDCG@10 from 0.62 to 0.81 on a 96-question benchmark). Default true; pass false for a faster, retrieval-order search. The reply's `reranked` says whether it ran and `rerankSkipped` why not." },
    }, ["query"]),
    annotations: { ...readOnly, openWorldHint: true },
  },
  {
    name: "search_findings",
    description: "Find quantitative findings (outcome, intervention vs comparator or predictor, effect, CI, p, verbatim quote) extracted into reference notes' `## Evidence (extracted)` section. Retrieves candidate papers with the hybrid index (calls the embedding provider), then ranks their findings; with rerank=true (default) also OpenRouter's rerank endpoint when configured, else a lexical score. Never an LLM. Returns only papers whose notes carry an Evidence section. Write the query in English.",
    inputSchema: objectSchema({
      query: string("Clinical question or keywords, English recommended."),
      limit: integer("Maximum findings to return.", 1, 50),
      papers: strings("(Year/author/tag filters apply only without this.) Restrict to these citekeys (skips paper retrieval)."),
      year_from: integer("Earliest publication year.", 1000, 3000),
      year_to: integer("Latest publication year.", 1000, 3000),
      author: string("Author family name, matched case-insensitively."),
      tags: strings("Tags that every paper must contain."),
      included: { type: "boolean", description: "Only references screened include (screening field include = \"include\"). Also applies to `papers`." },
      design: strings("Only references whose screening design equals one of these, case-insensitive. Also applies to `papers`."),
      kind: { type: "string", enum: ["comparative", "prognostic"], description: "Only this kind of finding." },
      rerank: { type: "boolean", description: "Use the hosted cross-encoder when available. Default true." },
      excludeRetracted: { type: "boolean", description: "Skip papers marked retracted: true. Default true; each result carries `retracted`." },
    }, ["query"]),
    annotations: { ...readOnly, openWorldHint: true },
  },
  {
    name: "rebuild_search_index",
    description: "Start an update of Obsidian's private search index in the background (re-embeds only new or changed notes and drops deleted ones; a changed embedding model re-embeds everything) and return at once ({status: started | already-running}); poll library_status until rebuilding is false, then check lastRun (error, failed) — indexReady is true during an update, before the new notes are in. Use after an embedding-model change, when a write returned indexQueued:false (no index yet), or notes added outside Obsidian's own editing. Uses embeddings, never a chat or summary LLM.",
    inputSchema: objectSchema({}), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "list_references",
    description: "List reference metadata without model or network calls. Use to browse known papers, filtering by metadata, tags or screening fields (kq, include, guideline, study_id, rob_overall); use search_library for evidence passages.",
    inputSchema: objectSchema({
      limit: integer("Page size.", 1, 100), cursor: string("Path cursor returned by the previous page."),
      status: string("Reading status."), year_from: integer("Earliest publication year.", 1000, 3000),
      year_to: integer("Latest publication year.", 1000, 3000), author: string("Author family name."),
      tags: strings("Tags every reference must contain."),
      kq: string("Key-question id the reference's kq field must contain, e.g. \"3\" (matches \"03\")."),
      include: { type: "string", enum: [...INCLUDE_VALUES], description: "Screening decision the include field must equal." },
      guideline: string("Guideline the reference's guideline field must equal, e.g. \"BE\"."),
      study_id: string("Study id the reference's study_id field must equal exactly; lists every report of one study."),
      rob_overall: { type: "string", enum: [...ROB_OVERALL], description: "Risk-of-bias judgement the rob_overall field must equal." },
    }), annotations: readOnly,
  },
  {
    name: "get_reference",
    description: "Get one reference by citekey, including metadata and note text. Extracted PDF full text is omitted; use search_library or paged read_note for it.",
    inputSchema: objectSchema({ citekey: string("Exact citekey returned by another library tool.") }, ["citekey"]),
    annotations: readOnly,
  },
  {
    name: "get_reference_source",
    description: "Get the best text for an external AI to summarize: a linked PDF's extracted full text when substantial (e.g. from \"Index linked PDF files\"), else PMC open-access full text, else the PubMed or stored abstract. Never calls an LLM. Pass its hash and sourceType to save_reference_summary.",
    inputSchema: objectSchema({ citekey: string("Exact citekey returned by another library tool.") }, ["citekey"]),
    annotations: { ...readOnly, openWorldHint: true },
  },
  {
    name: "save_reference_summary",
    description: "Save a source-grounded summary generated by this MCP client. Replaces only the Summary block, preserves Notes and Highlights, records provenance, and refuses stale hashes. Never calls an LLM.",
    inputSchema: objectSchema({
      citekey: string("Exact citekey returned by get_reference_source."),
      expected_hash: string("Whole-note SHA-256 returned by get_reference_source."),
      source_type: { type: "string", enum: ["pdf-fulltext", "pmc-fulltext", "pubmed-abstract", "stored-abstract"], description: "Exact sourceType returned by get_reference_source." },
      summary_model: string("External client/model label; defaults to external-mcp-client."),
      background: string("Faithful background and objective from the source."),
      methods: string("Study design, population, interventions, outcomes, and statistics from the source."),
      results: string("Key results, preserving reported quantities and uncertainty."),
      conclusions: string("Authors' conclusions and source-stated limitations."),
      korean: string("Optional concise Korean summary."),
    }, ["citekey", "expected_hash", "source_type", "background", "methods", "results", "conclusions"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "save_reference_findings",
    description: "Save extracted findings (effect, CI, p, ...) into a reference note's `## Evidence (extracted)` section, where search_findings reads them. Every quote must appear verbatim in the note's source text (linked PDF text, else PMC full text, else abstract; see get_reference_source) — otherwise nothing is written and the failing quotes are listed. Appends de-duplicated by default; replace=true rewrites the section. Refuses stale hashes. Never calls an LLM.",
    inputSchema: objectSchema({
      citekey: string("Exact citekey returned by get_reference_source."),
      expected_hash: string("Whole-note SHA-256 returned by get_reference_source."),
      findings: {
        type: "array", minItems: 1, description: "Findings to save. Unknown fields are rejected.",
        items: objectSchema({
          kind: { type: "string", enum: ["comparative", "prognostic"], description: "comparative (intervention vs comparator) or prognostic (predictor)." },
          outcome: string("Outcome measured."),
          intervention: string("Intervention (comparative)."), comparator: string("Comparator (comparative)."),
          predictor: string("Predictor (prognostic)."), subgroup: string("Subgroup."), timepoint: string("Follow-up time point."),
          n: string("Sample size."), studies: string("Number of studies (pooled results)."),
          effect: string("Effect size as reported."), ci: string("Confidence interval as reported."), p: string("P value as reported."),
          direction: string("Direction of the effect."), heterogeneity: string("Heterogeneity (e.g. I2)."),
          page: string("PDF page number the quote is on, as plain digits (e.g. 4), when known. Not a link and not \"p. 4\"."),
          quote: string("Verbatim sentence from the source that reports this result."),
        }, ["kind", "outcome", "quote"]),
      },
      replace: { type: "boolean", description: "Replace the whole Evidence section instead of appending. Default false." },
    }, ["citekey", "expected_hash", "findings"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "list_tags", description: "List reference-library tags and counts without model or network calls.",
    inputSchema: objectSchema({}), annotations: readOnly,
  },
  {
    name: "search_pubmed",
    description: "Search PubMed when local evidence is missing. Results are relevance-sorted, capped at limit (max 150); when the returned truncated is true, the query matched more than was returned — narrow it (e.g. a shorter [dp] date range) rather than assume this call saw everything. Each result carries issueDate (the journal issue date, which item.issued holds) and epubDate (published online); a print issue can be dated months after the epub, so an issue date still in the future comes with dateNote (\"<issue> is the journal issue date; published online <epub>\") — that is normal, not a fabricated record. Review results, then pass an explicit PMID to add_reference. Does not add or summarize papers. With log=true it also writes a search-log note under Searches/ (exact query, date, filters, total, returned PMIDs) and returns logPath.",
    inputSchema: objectSchema({
      query: string("PubMed query."), limit: integer("Maximum results.", 1, 150),
      year_from: integer("Earliest publication year.", 1000, 3000), year_to: integer("Latest publication year.", 1000, 3000),
      log: { type: "boolean", description: "Write a Searches/ log note for this search (PRISMA-S). Default false." },
    }, ["query"]), annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "add_reference",
    description: "Add a reference from an explicit DOI, PMID:123, arXiv ID, or OpenAlex work ID. Returns an existing duplicate when present. A new note is tagged with its PubMed MeSH headings and author keywords; optional tags are added on create and merged onto an existing duplicate's note (safe to re-run over overlapping search results). It never itself calls an LLM or creates a summary; follow the returned nextAction unless the user requested metadata only.",
    inputSchema: objectSchema({
      identifier: string("Explicit DOI, prefixed PMID, arXiv ID, or OpenAlex work ID/URL."),
      tags: strings("Optional topic/screening tags (1-64 chars each) to set on the note, merged with any it already has."),
    }, ["identifier"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "find_citing_papers",
    description: "List later papers that cite one paper, newest first, from OpenAlex (only citations OpenAlex has indexed; very recent papers can be missing). Use before submission to catch newer work that updates or contradicts a key reference. Flags retracted papers and erratum/retraction notices, and marks papers already in the library. Discovery only: review a result and add it with add_reference before citing it. Never calls an LLM.",
    inputSchema: objectSchema({
      citekey: string("Citekey of a paper in the library."),
      identifier: string("Or an explicit DOI, PMID:123, or OpenAlex work ID for a paper not in the library."),
      limit: integer("Maximum papers to return.", 1, 100),
      year_from: integer("Only citing papers published in or after this year.", 1000, 3000),
    }),
    annotations: { ...readOnly, openWorldHint: true },
  },
  {
    name: "list_notes", description: "List Markdown notes outside Obsidian's private configuration folder. Bodies are not returned.",
    inputSchema: objectSchema({ folder: string("Optional vault-relative folder."), limit: integer("Page size.", 1, 100), cursor: string("Path cursor from the previous page.") }),
    annotations: readOnly,
  },
  {
    name: "read_note", description: "Read a bounded range of a Markdown note and receive the whole-note SHA-256 required for safe edits.",
    inputSchema: objectSchema({ path: string("Vault-relative .md path."), offset: integer("Character offset.", 0, 2_000_000), max_chars: integer("Maximum characters returned.", 1, 50_000) }, ["path"]),
    annotations: readOnly,
  },
  {
    name: "create_note", description: "Create a new Markdown note and missing parent folders. Fails instead of overwriting.",
    inputSchema: objectSchema({ path: string("Vault-relative .md path outside the config folder."), content: string("Complete Markdown content.") }, ["path", "content"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "update_note", description: "Replace a whole Markdown note only if expected_hash still matches. Read immediately before calling to avoid CONTENT_CHANGED.",
    inputSchema: objectSchema({ path: string("Vault-relative .md path."), content: string("Complete replacement Markdown."), expected_hash: string("SHA-256 returned by read_note.") }, ["path", "content", "expected_hash"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "replace_in_note", description: "Replace exactly one literal text span in a Markdown note, guarded by its current hash. Prefer this for a surgical edit.",
    inputSchema: objectSchema({ path: string("Vault-relative .md path."), old_text: string("Literal text that must occur exactly once."), new_text: string("Replacement text."), expected_hash: string("SHA-256 returned by read_note.") }, ["path", "old_text", "new_text", "expected_hash"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "move_note", description: "Move or rename a Markdown note through Obsidian so links follow user settings. Requires a current hash and never overwrites.",
    inputSchema: objectSchema({ path: string("Current vault-relative .md path."), new_path: string("New vault-relative .md path."), expected_hash: string("SHA-256 returned by read_note.") }, ["path", "new_path", "expected_hash"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "trash_note", description: "Move a Markdown note to Obsidian's trash — recoverable only if the vault's \"Deleted files\" setting isn't set to permanently delete. Read it immediately first and pass its current hash. This is destructive and should require user approval.",
    inputSchema: objectSchema({ path: string("Vault-relative .md path."), expected_hash: string("SHA-256 returned by read_note.") }, ["path", "expected_hash"]),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "compile_manuscript", description: "Compile [@citekey] citations and a bibliography into a sibling Markdown copy. Never overwrites the source.",
    inputSchema: objectSchema({ path: string("Source manuscript .md path."), output_path: string("Optional output .md path."), expected_output_hash: string("Required current hash when replacing an existing output.") }, ["path"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "set_reference_fields",
    description: "Set screening fields on a reference (key questions, include/exclude/pending decision, evidence level, study design, a free-text note, a risk-of-bias assessment) for a systematic-review workflow. Results are stored in the note's own fields (kq, include, level, design, screening_note, guideline, study_id, rob_tool, rob_overall, rob_note), not in tags; filter with list_references. Setting a field also removes the legacy mirrored tag (kq-*, include/exclude/pending, level-*, design-*). Hash-guarded like the note-edit tools; get the current hash from get_reference or a prior call's result.",
    inputSchema: objectSchema({
      citekey: string("Exact citekey returned by another library tool."),
      expected_hash: string("Whole-note SHA-256 from get_reference or a prior set_reference_fields result."),
      fields: {
        type: "object",
        description: "Only the keys below are accepted; any other key is rejected and nothing is written.",
        properties: {
          kq: strings("Key-question ids this reference bears on, e.g. [\"1\", \"3\"]."),
          include: { type: "string", enum: [...INCLUDE_VALUES], description: "Screening decision." },
          level: { type: "string", enum: [...LEVELS, ""], description: "Evidence level; empty string clears it." },
          design: string("Study design (free text); empty string clears it."),
          screening_note: string("Free-text screening note; empty string clears it."),
          guideline: string("Guideline the record was screened for, e.g. \"BE\"; empty string clears it."),
          study_id: string("Free-text id shared by all reports of one study (protocol, primary report, follow-up, correction); empty string clears it. Notes are not merged."),
          rob_tool: { type: "string", enum: [...ROB_TOOLS, ""], description: "Risk-of-bias tool used; empty string clears it." },
          rob_overall: { type: "string", enum: [...ROB_OVERALL, ""], description: "Overall risk-of-bias judgement; empty string clears it." },
          rob_note: string("Free-text risk-of-bias note; empty string clears it."),
          add_tags: strings("Additional tags to add, merged and deduped."),
          remove_tags: strings("Tags to remove."),
        },
        additionalProperties: false,
      },
    }, ["citekey", "expected_hash", "fields"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
];

interface ServiceDeps {
  searchPubmed: typeof searchPubmedPage;
  fetchMetadata: (id: SourceId, pubmedApiKey?: string, mailto?: string) => Promise<CSLItem>;
  fetchPubmedRecord: typeof fetchPubmedRecord;
  fetchPmcFullText: typeof fetchPmcFullText;
  citingWorks: typeof citingWorks;
  compile?: (path: string, outputPath?: string, expectedOutputHash?: string) => Promise<unknown>;
  vaultPath?: string;
}

const DEFAULT_DEPS: ServiceDeps = { searchPubmed: searchPubmedPage, fetchMetadata, fetchPubmedRecord, fetchPmcFullText, citingWorks };

function stringArg(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || !value.trim()) throw new Error(`INVALID_ARGUMENT: ${name} is required`);
  return value;
}

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`INVALID_ARGUMENT: ${name} must be a string`);
  return value;
}

function textArg(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== "string") throw new Error(`INVALID_ARGUMENT: ${name} must be a string`);
  return value;
}

function numberArg(args: Record<string, unknown>, name: string, fallback: number, min: number, max: number): number {
  const value = args[name];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`INVALID_ARGUMENT: ${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function stringArrayArg(args: Record<string, unknown>, name: string): string[] | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v.trim())) {
    throw new Error(`INVALID_ARGUMENT: ${name} must be an array of non-empty strings`);
  }
  return value as string[];
}

// Tag-shaped string arrays (add_reference's tags, set_reference_fields' kq/add_tags/remove_tags):
// same non-empty check as stringArrayArg plus a length cap so one bad element can't smuggle a
// paragraph into frontmatter.
function boundedStringArrayArg(args: Record<string, unknown>, name: string, maxLen = 64): string[] | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v.trim() || v.length > maxLen)) {
    throw new Error(`INVALID_ARGUMENT: ${name} must be an array of strings 1-${maxLen} characters`);
  }
  return value as string[];
}

function enumArg<T extends string>(args: Record<string, unknown>, name: string, allowed: readonly T[]): T | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new Error(`INVALID_ARGUMENT: ${name} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function yearOf(item: CSLItem): number {
  const year = item.issued?.["date-parts"]?.[0]?.[0];
  return typeof year === "number" ? year : 0;
}

/** `summary_source` / `summary_model` set and the summary block swapped in one pass over the parsed
 *  frontmatter, so a wrapped or multi-line value (a long `summary_model`) is rewritten whole instead
 *  of leaving its continuation lines behind. */
function withSummary(content: string, source: string, model: string, block: string[]): string {
  const note = splitNote(content);
  if (!note) throw new Error("INVALID_REFERENCE: reference note frontmatter does not parse");
  note.fm.summary_source = source;
  note.fm.summary_model = model;
  return joinNote(note.fm, replaceSummaryBlock(note.body, block));
}

/** General vault-editing tools, separable from the library tools by a setting. */
export const NOTE_TOOLS: ReadonlySet<string> = new Set([
  "list_notes", "read_note", "create_note", "update_note", "replace_in_note", "move_note", "trash_note",
  // The compiler reads any note that holds a citation and creates / updates any output note.
  "compile_manuscript",
]);

/** The tool list a client sees: every tool, or everything but the note tools. */
export function mcpToolsFor(noteTools: boolean): McpTool[] {
  return noteTools ? MCP_TOOLS : MCP_TOOLS.filter((tool) => !NOTE_TOOLS.has(tool.name));
}

export class McpService {
  private byName = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));
  private deps: ServiceDeps;

  constructor(
    private plugin: ScholarRagPlugin,
    private vault: McpVault,
    deps: Partial<ServiceDeps> = {}
  ) {
    this.deps = { ...DEFAULT_DEPS, ...deps };
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const tool = this.byName.get(name);
    // A client that listed the tools before the setting changed may still call a hidden one.
    if (!tool || (NOTE_TOOLS.has(name) && this.plugin.settings.mcpNoteTools === false)) {
      throw new Error(`UNKNOWN_TOOL: Unknown tool: ${name}`);
    }
    const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
    const unknown = Object.keys(args).find((key) => !(key in properties));
    if (unknown) throw new Error(`INVALID_ARGUMENT: Unknown argument: ${unknown}`);

    switch (name) {
      case "library_status": return this.status();
      case "search_library": return this.searchLibrary(args);
      case "search_findings": return this.searchFindings(args);
      case "rebuild_search_index": return this.startRebuild();
      case "list_references": return this.listReferences(args);
      case "get_reference": return this.getReference(stringArg(args, "citekey"));
      case "get_reference_source": return this.getReferenceSource(stringArg(args, "citekey"));
      case "save_reference_summary": return this.saveReferenceSummary(args);
      case "save_reference_findings": return this.saveReferenceFindings(args);
      case "list_tags": return this.listTags();
      case "search_pubmed": return this.searchPubmed(args);
      case "add_reference": return this.addReference(stringArg(args, "identifier"), boundedStringArrayArg(args, "tags"));
      case "set_reference_fields": return this.setReferenceFields(args);
      case "find_citing_papers": return this.findCitingPapers(args);
      case "list_notes": return this.vault.listNotes(optionalString(args, "folder"), numberArg(args, "limit", 50, 1, 100), optionalString(args, "cursor"));
      case "read_note": return this.vault.readNote(stringArg(args, "path"), numberArg(args, "offset", 0, 0, 2_000_000), numberArg(args, "max_chars", 12_000, 1, 50_000));
      case "create_note": return this.vault.createNote(stringArg(args, "path"), textArg(args, "content"));
      case "update_note": return this.vault.updateNote(stringArg(args, "path"), textArg(args, "content"), stringArg(args, "expected_hash"));
      case "replace_in_note": return this.vault.replaceInNote(stringArg(args, "path"), stringArg(args, "old_text"), optionalString(args, "new_text") ?? "", stringArg(args, "expected_hash"));
      case "move_note": return this.vault.moveNote(stringArg(args, "path"), stringArg(args, "new_path"), stringArg(args, "expected_hash"));
      case "trash_note": return this.vault.trashNote(stringArg(args, "path"), stringArg(args, "expected_hash"));
      case "compile_manuscript": {
        if (!this.deps.compile) throw new Error("UNAVAILABLE: manuscript compiler is not connected");
        return this.deps.compile(stringArg(args, "path"), optionalString(args, "output_path"), optionalString(args, "expected_output_hash"));
      }
      default: throw new Error(`UNKNOWN_TOOL: Unknown tool: ${name}`);
    }
  }

  /** Searches need a built index. With none (a new vault: notes written so far wait in the reindex queue for a
   *  first build nobody had started), start that build here instead of telling the agent to, and say so. */
  private requireIndex(): void {
    const m = this.plugin.indexManager;
    if (m.ready) return;
    if (m.rebuilding || m.rebuildPending) throw new Error("INDEX_BUILDING: the search index is being built; poll library_status until rebuilding is false, then search again");
    this.startRebuild();
    throw new Error("INDEX_BUILDING: no search index existed, so building it has started; poll library_status until rebuilding is false, then search again");
  }

  /** A full rebuild outlives the bridge's 30 s inactivity timeout, so start it and let the agent poll library_status. */
  private startRebuild(): Record<string, unknown> {
    if (this.plugin.indexManager.rebuilding || this.plugin.indexManager.rebuildPending) return { status: "already-running" };
    this.plugin.indexManager.rebuild().catch((e: unknown) => console.error("[Refwright] MCP index rebuild failed", e));
    return { status: "started" };
  }

  private status(): Record<string, unknown> {
    return {
      pluginVersion: this.plugin.manifest.version,
      vaultName: this.plugin.app.vault.getName(),
      vaultPath: this.deps.vaultPath ?? null,
      referenceFolder: this.plugin.library.folder(),
      indexReady: this.plugin.indexManager.ready,
      // False when the last run stopped early or left notes unembedded: searches work on what exists, but not on the whole library — call rebuild_search_index.
      indexComplete: this.plugin.indexManager.complete,
      // True from the request until the run settles (an update keeps the index searchable, so indexReady alone says nothing).
      rebuilding: !!(this.plugin.indexManager.rebuilding || this.plugin.indexManager.rebuildPending),
      // Outcome of the last finished run (null before one finishes): `error` is set when it failed or its save did.
      lastRun: this.plugin.indexManager.lastRun ?? null,
      chunkCount: this.plugin.indexManager.count,
      embeddingModel: this.plugin.indexManager.indexedModelId || null,
    };
  }

  /** year_from / year_to / author / tags → SearchFilters (shared by search_library and search_findings). */
  private filtersOf(args: Record<string, unknown>): SearchFilters {
    const filters: SearchFilters = {};
    if (args.year_from !== undefined) filters.yearFrom = numberArg(args, "year_from", 0, 1000, 3000);
    if (args.year_to !== undefined) filters.yearTo = numberArg(args, "year_to", 0, 1000, 3000);
    const author = optionalString(args, "author")?.trim();
    if (author) filters.author = author;
    const tags = stringArrayArg(args, "tags");
    if (tags) filters.tags = tags.map(tagKey).filter((t) => t !== "");
    if (args.included === true) filters.included = true;
    const design = stringArrayArg(args, "design");
    if (design?.length) filters.design = design;
    if (args.excludeRetracted === true) filters.excludeRetracted = true;
    return filters;
  }

  /** Whether a reference's real path is inside the vault — asked before any text leaves for the hosted reranker. */
  private eligibleFor(): (citekey: string) => Promise<boolean> {
    return async (citekey) => {
      const file = this.plugin.library.getFile(citekey);
      if (!file) return false;
      try { await this.vault.assertPath(file.path, false); return true; } catch { return false; }
    };
  }

  private async searchLibrary(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.requireIndex();
    const filters = this.filtersOf(args);
    const rr: RerankOutcome = { asked: false, ok: false };
    const hits = await this.plugin.indexManager.search(
      stringArg(args, "query"), filters, numberArg(args, "limit", this.plugin.settings.topK, 1, 30),
      { rerank: args.rerank !== false, translate: false, outcome: rr, eligible: this.eligibleFor() }
    );
    const results = [];
    for (const hit of hits) {
      const file = this.plugin.library.getFile(hit.citekey);
      if (!file) continue;
      try {
        await this.vault.assertPath(file.path, false);
        results.push({ ...hit, path: file.path });
      } catch {
        // A reference reached through a vault symlink must not expose outside text over MCP.
      }
    }
    return { results, reranked: rr.ok, ...(rr.asked && !rr.ok && rr.reason ? { rerankSkipped: rr.reason } : {}) };
  }

  private async searchFindings(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const query = stringArg(args, "query");
    const limit = numberArg(args, "limit", 15, 1, 50);
    const kind = optionalString(args, "kind");
    if (kind !== undefined && kind !== "comparative" && kind !== "prognostic") throw new Error("INVALID_ARGUMENT: kind must be comparative or prognostic");
    const rerank = args.rerank !== false;
    if (args.excludeRetracted !== undefined && typeof args.excludeRetracted !== "boolean") throw new Error("INVALID_ARGUMENT: excludeRetracted must be a boolean");
    const excludeRetracted = args.excludeRetracted !== false;
    // included / design are per-reference, so they scope an explicit `papers` list too.
    const { included, design } = this.filtersOf(args);
    const clinical: SearchFilters = { included, design };
    let keys = stringArrayArg(args, "papers");
    if (!keys) {
      this.requireIndex();
      const hits = await this.plugin.indexManager.search(query, { ...this.filtersOf(args), excludeRetracted }, 30, { rerank, translate: false, eligible: this.eligibleFor() });
      keys = hits.map((h) => h.citekey);
    }
    keys = [...new Set(keys)];
    // Read candidates in rank order and keep the first 20 that actually carry findings — most notes
    // may have no Evidence section, so truncating before reading could leave nothing.
    const pool: { citekey: string; title: string; year: number; path: string; retracted: boolean; finding: Finding }[] = [];
    let papersSearched = 0;
    let withFindings = 0;
    for (const citekey of keys) {
      if (withFindings >= 20) break;
      const file = this.plugin.library.getFile(citekey);
      const item = this.plugin.library.getItem(citekey);
      if (!file || !item) continue;
      const retracted = item.retracted === true || item.retracted === "true";
      if (excludeRetracted && retracted) continue;
      if (!referenceAllowed(clinical, item)) continue;
      try { await this.vault.assertPath(file.path, false); } catch { continue; }
      papersSearched++;
      const found = parseFindings(await this.plugin.app.vault.cachedRead(file)).filter((f) => !kind || f.kind === kind);
      if (found.length) withFindings++;
      for (const finding of found) pool.push({ citekey, title: text(item.title), year: yearOf(item), path: file.path, retracted, finding });
    }
    const s = this.plugin.settings;
    let reranked = false;
    // The reranker sees at most 100 findings (× 500 chars keeps the free model near 2 s), taken
    // round-robin across papers so one paper's 40 findings can't fill it; the lexical path scores all.
    const perPaper = new Map<string, typeof pool>();
    for (const p of pool) (perPaper.get(p.citekey) ?? perPaper.set(p.citekey, []).get(p.citekey)!).push(p);
    const lists = [...perPaper.values()];
    const fair: typeof pool = [];
    for (let r = 0; fair.length < pool.length && lists.some((l) => r < l.length); r++) for (const l of lists) if (l[r]) fair.push(l[r]);
    let ranked = fair.map((p, i) => ({ ...p, score: 0, i }));
    const canRerank = rerank && canHostedRerank(s) && !!openaiKey(s) && fair.length > 0;
    const docs = (canRerank ? ranked.slice(0, 100) : ranked).map((p) => ({ text: findingText(p.finding), p }));
    if (canRerank) {
      const r = await hostedRerank({ baseUrl: s.openaiBaseUrl, apiKey: openaiKey(s), model: s.rerankModel }, query, docs, {
        maxChars: 500,
        onFail: (why) => this.plugin.indexManager.rerankFailed(why),
      });
      if (r) {
        reranked = true;
        ranked = r.hits.map((d, i) => ({ ...d.p, score: r.scores[i] }));
      }
    }
    if (!reranked) {
      const terms = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3))];
      ranked = docs.map((d) => {
        const low = d.text.toLowerCase();
        return { ...d.p, score: terms.filter((t) => low.includes(t)).length };
      }).sort((a, b) => b.score - a.score || a.i - b.i);
    }
    return {
      // Restated results (another study's numbers quoted in a discussion/review) sink below the paper's own.
      results: ranked
        .map((r) => ({ ...r, restated: isRestated(r.finding.quote) }))
        .sort((a, b) => Number(a.restated) - Number(b.restated))
        .slice(0, limit)
        .map(({ citekey, title, year, path, retracted, finding, score, restated }) => ({ citekey, title, year, path, retracted, ...finding, score, restated })),
      papersSearched, findingsConsidered: docs.length, reranked,
      nextAction: "Cite as [@citekey]; quotes are verbatim from the paper but extracted automatically — check them against the source before relying on numbers. A review or discussion section may restate another study's result (e.g. \"X et al. reported…\"): cite the original study for such numbers, not this paper.",
    };
  }

  private async safeEntries(): Promise<ReturnType<ScholarRagPlugin["library"]["entries"]>> {
    const safe = [];
    for (const entry of this.plugin.library.entries()) {
      try {
        await this.vault.assertPath(entry.file.path, false);
        safe.push(entry);
      } catch {
        // Skip references whose real path leaves the vault.
      }
    }
    return safe;
  }

  private async listReferences(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const from = args.year_from === undefined ? 0 : numberArg(args, "year_from", 0, 1000, 3000);
    const to = args.year_to === undefined ? 9999 : numberArg(args, "year_to", 9999, 1000, 3000);
    const author = optionalString(args, "author")?.trim().toLowerCase();
    const status = optionalString(args, "status")?.trim().toLowerCase();
    const tags = (stringArrayArg(args, "tags") ?? []).map(tagKey).filter((t) => t !== "");
    const kq = optionalString(args, "kq")?.trim();
    const include = enumArg(args, "include", INCLUDE_VALUES);
    const guideline = optionalString(args, "guideline")?.trim();
    const studyId = optionalString(args, "study_id")?.trim();
    const robOverall = enumArg(args, "rob_overall", ROB_OVERALL);
    const cursor = optionalString(args, "cursor") ?? "";
    const limit = numberArg(args, "limit", 50, 1, 100);
    const candidates = this.plugin.library.entries()
      .filter((entry) => entry.file.path > cursor)
      // year_to alone must not pull in undated references (year 0).
      .filter((entry) => yearOf(entry.item) >= from && yearOf(entry.item) <= to && (yearOf(entry.item) > 0 || args.year_to === undefined))
      .filter((entry) => !author || (entry.authorsAll ?? entry.authors).toLowerCase().includes(author))
      .filter((entry) => !status || (typeof entry.item.status === "string" && entry.item.status.toLowerCase() === status))
      .filter((entry) => tags.every((tag) => tagsOf(entry.item.tags).includes(tag)))
      .filter((entry) => !kq || hasKq(entry.item.kq, kq))
      .filter((entry) => !include || entry.item.include === include)
      .filter((entry) => !guideline || entry.item.guideline === guideline)
      .filter((entry) => !studyId || text(entry.item.study_id).trim() === studyId)
      .filter((entry) => !robOverall || entry.item.rob_overall === robOverall)
      .sort((a, b) => (a.file.path < b.file.path ? -1 : a.file.path > b.file.path ? 1 : 0)); // code-unit order, same as the cursor `>`
    // Containment last, like McpVault.listNotes: check candidates in order until a page plus one
    // look-ahead is safe, so a 21k-note library costs ~limit realpath pairs, not 21k.
    const all: typeof candidates = [];
    for (const entry of candidates) {
      try {
        await this.vault.assertPath(entry.file.path, false);
        all.push(entry);
        if (all.length > limit) break;
      } catch {
        // Skip references whose real path leaves the vault; they never count toward the page.
      }
    }
    const page = all.slice(0, limit);
    return {
      references: page.map((entry) => ({
        citekey: entry.citekey, path: entry.file.path, title: entry.title, year: yearOf(entry.item),
        authors: entry.authors, status: entry.item.status ?? "", tags: tagsOf(entry.item.tags),
        DOI: entry.item.DOI ?? null, PMID: entry.item.PMID ?? null,
        summarySource: entry.item.summary_source ?? null,
        kq: Array.isArray(entry.item.kq) ? entry.item.kq : null,
        include: entry.item.include ?? null, level: entry.item.level ?? null, design: entry.item.design ?? null,
        guideline: entry.item.guideline ?? null,
        study_id: text(entry.item.study_id).trim() || null,
        rob_tool: entry.item.rob_tool ?? null, rob_overall: entry.item.rob_overall ?? null,
      })),
      ...(all.length > limit ? { nextCursor: page[page.length - 1].file.path } : {}),
    };
  }

  private async getReference(citekey: string): Promise<Record<string, unknown>> {
    const file = this.plugin.library.getFile(citekey);
    const item = this.plugin.library.getItem(citekey);
    if (!file || !item) throw new Error(`NOT_FOUND: reference not found: ${citekey}`);
    const note = await this.vault.readFullNote(file.path);
    const raw = note.content;
    // Only the stash goes; a section the user wrote below it stays.
    const stash = stashRange(raw);
    const own = stash ? `${raw.slice(0, stash[0])}${raw.slice(stash[1])}`.trimEnd() : raw;
    return {
      citekey, path: file.path, metadata: item,
      content: own.slice(0, 50_000),
      contentTruncated: own.length > 50_000,
      fullTextOmitted: stash !== null,
      hash: note.hash,
    };
  }

  /** `uncapped` lifts the 120k-character cap on `sourceText` (the quote guard needs all of it). */
  private async getReferenceSource(citekey: string, uncapped = false): Promise<Record<string, unknown>> {
    const cap = uncapped ? Infinity : 120_000;
    const file = this.plugin.library.getFile(citekey);
    const item = this.plugin.library.getItem(citekey);
    if (!file || !item) throw new Error(`NOT_FOUND: reference not found: ${citekey}`);
    const note = await this.vault.readFullNote(file.path);
    const stash = stashedText(note.content);
    if (stash.length >= PDF_STASH_MIN_CHARS) {
      const limited = stash.slice(0, cap);
      return {
        citekey, path: file.path, metadata: item, hash: note.hash, sourceType: "pdf-fulltext",
        sourceLabel: "Linked PDF text (extracted) — complete article body",
        sourceText: limited,
        sourceTruncated: limited.length < stash.length,
      };
    }
    const pmid = item.PMID ? String(item.PMID) : "";
    const record = pmid
      ? await this.deps.fetchPubmedRecord(pmid, this.plugin.settings.pubmedApiKey, this.plugin.settings.openalexMailto)
      : { abstract: "", pmc: "" };
    const storedPmc = typeof item.PMCID === "string" || typeof item.PMCID === "number" ? String(item.PMCID) : "";
    const pmc = storedPmc || record.pmc || "";
    let pmcFailed = false;
    let full = "";
    if (pmc) {
      try {
        full = await this.deps.fetchPmcFullText(pmc, this.plugin.settings.pubmedApiKey, this.plugin.settings.openalexMailto);
      } catch {
        pmcFailed = true; // NCBI failed us: say so, instead of passing the abstract off as "full text not available"
      }
    }
    const storedAbstract = typeof item.abstract === "string" ? item.abstract : "";
    const sourceText = full || record.abstract || storedAbstract;
    if (!sourceText) throw new Error("NO_SOURCE_TEXT: reference has no PMC full text or abstract");
    const sourceType = full ? "pmc-fulltext" : record.abstract ? "pubmed-abstract" : "stored-abstract";
    const limited = sourceText.slice(0, cap);
    return {
      citekey, path: file.path, metadata: item, hash: note.hash, sourceType,
      sourceLabel: full
        ? `PMC full text (${pmc}) — complete article body`
        : pmcFailed
          ? `${record.abstract ? "PubMed" : "Stored metadata"} abstract (PMC full text could not be fetched — try again later)`
          : record.abstract ? "PubMed abstract (full text not retrieved)" : "Stored metadata abstract (full text not retrieved)",
      sourceText: limited,
      sourceTruncated: limited.length < sourceText.length,
    };
  }

  private async saveReferenceSummary(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const citekey = stringArg(args, "citekey");
    const file = this.plugin.library.getFile(citekey);
    if (!file) throw new Error(`NOT_FOUND: reference not found: ${citekey}`);
    const source = stringArg(args, "source_type");
    if (!new Set(["pdf-fulltext", "pmc-fulltext", "pubmed-abstract", "stored-abstract"]).has(source)) {
      throw new Error("INVALID_ARGUMENT: source_type must match get_reference_source");
    }
    const sections: SummarySections = {
      background: stringArg(args, "background"), methods: stringArg(args, "methods"),
      results: stringArg(args, "results"), conclusions: stringArg(args, "conclusions"),
      kr: optionalString(args, "korean")?.trim() || undefined,
    };
    const expectedHash = stringArg(args, "expected_hash");
    const model = optionalString(args, "summary_model")?.trim() || "external-mcp-client";
    const result = await this.vault.editNote(file.path, expectedHash, (content) =>
      withSummary(content, source, model, summaryBlock(sections)));
    return { ...result, citekey, summarySource: source };
  }

  private async saveReferenceFindings(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (args.replace !== undefined && typeof args.replace !== "boolean") throw new Error("INVALID_ARGUMENT: replace must be a boolean");
    const citekey = stringArg(args, "citekey");
    const expectedHash = stringArg(args, "expected_hash");
    const findings = parseFindingInput(args.findings);
    const src = await this.getReferenceSource(citekey, true);
    if (src.hash !== expectedHash) throw new Error(`CONTENT_CHANGED: read ${String(src.path)} again before changing it`);
    const sourceText = String(src.sourceText);
    const missing = findings.map((f, i) => ({ i, quote: f.quote })).filter((x) => !quoteInSource(x.quote, sourceText));
    if (missing.length) {
      throw new Error(`QUOTE_NOT_IN_SOURCE: ${missing.length} quote${missing.length > 1 ? "s" : ""} not found verbatim in the ${String(src.sourceType)}; nothing was written. ${missing.map((m) => `findings[${m.i}]: "${m.quote.slice(0, 120)}"`).join(" | ")}`);
    }
    const file = this.plugin.library.getFile(citekey);
    if (!file) throw new Error(`NOT_FOUND: reference not found: ${citekey}`);
    let counts = { added: 0, total: 0 };
    const result = await this.vault.editNote(file.path, expectedHash, (content) => {
      const r = saveFindings(content, findings, args.replace === true);
      counts = r;
      return r.text;
    });
    return { ...result, citekey, sourceType: src.sourceType, added: counts.added, skippedDuplicates: findings.length - counts.added, total: counts.total };
  }

  private async listTags(): Promise<Record<string, unknown>> {
    const counts = new Map<string, number>();
    for (const entry of await this.safeEntries()) {
      for (const tag of tagsOf(entry.item.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return { tags: [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => a.tag.localeCompare(b.tag)) };
  }

  private async searchPubmed(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (args.log !== undefined && typeof args.log !== "boolean") throw new Error("INVALID_ARGUMENT: log must be a boolean");
    const query = stringArg(args, "query");
    const from = args.year_from === undefined ? undefined : numberArg(args, "year_from", 0, 1000, 3000);
    const to = args.year_to === undefined ? undefined : numberArg(args, "year_to", 0, 1000, 3000);
    const { hits, total }: { hits: PubmedHit[]; total: number } = await this.deps.searchPubmed(query, {
      n: numberArg(args, "limit", 8, 1, 150),
      from: from === undefined ? undefined : String(from),
      to: to === undefined ? undefined : String(to),
      apiKey: this.plugin.settings.pubmedApiKey,
      email: this.plugin.settings.openalexMailto,
    });
    const results = [];
    for (const hit of hits) {
      let existingCitekey = this.plugin.library.findDuplicate(hit.item);
      if (existingCitekey) {
        const file = this.plugin.library.getFile(existingCitekey);
        try {
          if (!file) existingCitekey = null;
          else await this.vault.assertPath(file.path, false);
        } catch {
          existingCitekey = null;
        }
      }
      results.push({ ...hit, existingCitekey });
    }
    const out: Record<string, unknown> = { results, totalCount: total, truncated: total > results.length };
    if (args.log === true) {
      // Imports happen later via add_reference, so none are recorded here.
      const note = searchLogNote({
        source: "PubMed", query, year_from: from, year_to: to, date: new Date().toISOString(),
        total, returnedPmids: hits.map((h) => h.pmid), importedPmids: [],
      });
      for (let n = 1; ; n++) {
        try {
          out.logPath = (await this.vault.createNote(suffixedPath(note.path, n), note.content)).path;
          break;
        } catch (e) {
          if (!(e instanceof Error && e.message.startsWith("ALREADY_EXISTS")) || n >= 100) throw e;
        }
      }
    }
    return out;
  }

  private async addReference(identifier: string, tags?: string[]): Promise<Record<string, unknown>> {
    const raw = identifier.trim();
    if (/^\d+$/.test(raw)) throw new Error("AMBIGUOUS_IDENTIFIER: use an explicit PMID such as PMID:12345");
    const id = detectId(raw);
    if (id.kind === "unknown") throw new Error("INVALID_IDENTIFIER: use an explicit identifier; search_pubmed can resolve a title");
    const { pubmedApiKey, openalexMailto } = this.plugin.settings;
    const item = await this.deps.fetchMetadata(id, pubmedApiKey, openalexMailto);
    const normalizedTags = tags ? keywordsToTags(tags) : [];
    // A new note gets the PubMed record's MeSH headings and author keywords as tags, like the
    // PubMed search modal (no LLM here, so no suggested-heading top-up). Best effort.
    let meshTags: string[] = [];
    if (item.PMID && !this.plugin.library.findDuplicate(item)) {
      try {
        const rec = await this.deps.fetchPubmedRecord(String(item.PMID), pubmedApiKey, openalexMailto);
        meshTags = keywordsToTags([...rec.descriptors, ...rec.keywords]);
        if (rec.pmc && !item.PMCID) item.PMCID = rec.pmc;
      } catch { /* metadata alone is still a valid note */ }
    }
    return this.vault.mutate(async () => {
      const duplicate = this.plugin.library.findDuplicate(item);
      if (duplicate) {
        const file = this.plugin.library.getFile(duplicate);
        if (!file) throw new Error(`NOT_FOUND: duplicate reference file not found: ${duplicate}`);
        await this.vault.assertPath(file.path, false);
        // Re-adding an already-imported paper (overlapping month chunks) must still tag it —
        // the duplicate short-circuit otherwise silently drops tags the caller asked for.
        let tagsAdded: string[] = [];
        if (normalizedTags.length) {
          await this.plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
            const tagsVal: unknown = fm.tags;
            const existing = Array.isArray(tagsVal)
              ? tagsVal.map((t: unknown) => text(t)).filter(Boolean)
              : text(tagsVal)
                ? [text(tagsVal)]
                : [];
            tagsAdded = normalizedTags.filter((t) => !existing.includes(t));
            if (tagsAdded.length) fm.tags = [...existing, ...tagsAdded];
          });
        }
        return { status: "existing", citekey: duplicate, path: file.path, metadata: item, tagsAdded, nextAction: this.summaryNextAction(duplicate) };
      }
      await this.vault.assertPath(`${this.plugin.library.folder()}/__mcp_write_probe__.md`, true);
      const newTags = [...new Set([...meshTags, ...normalizedTags])];
      const file = await this.plugin.library.createReference(item, newTags.length ? { tags: newTags } : {});
      const citekey = this.plugin.library.findDuplicate(item) ?? file.basename;
      return { status: "created", citekey, path: file.path, metadata: item, tagsAdded: newTags, nextAction: this.summaryNextAction(citekey) };
    });
  }

  private async findCitingPapers(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const citekey = optionalString(args, "citekey")?.trim();
    const identifier = optionalString(args, "identifier")?.trim();
    if (!citekey === !identifier) throw new Error("INVALID_ARGUMENT: pass exactly one of citekey or identifier");
    let item: CSLItem;
    if (citekey) {
      const file = this.plugin.library.getFile(citekey);
      const found = this.plugin.library.getItem(citekey);
      if (!file || !found) throw new Error(`NOT_FOUND: reference not found: ${citekey}`);
      try { await this.vault.assertPath(file.path, false); } catch { throw new Error(`NOT_FOUND: reference not found: ${citekey}`); }
      item = found;
    } else {
      if (/^\d+$/.test(identifier!)) throw new Error("AMBIGUOUS_IDENTIFIER: use an explicit PMID such as PMID:12345");
      const id = detectId(identifier!);
      if (id.kind === "doi") item = { type: "article-journal", DOI: id.value };
      else if (id.kind === "pmid") item = { type: "article-journal", PMID: id.value };
      else if (id.kind === "openalex") item = { type: "article-journal", openalex_id: id.value };
      else throw new Error("INVALID_IDENTIFIER: use a DOI, PMID:123, or OpenAlex work ID");
    }
    const found = await this.deps.citingWorks(item, {
      mailto: this.plugin.settings.openalexMailto,
      limit: numberArg(args, "limit", 25, 1, 100),
      fromYear: args.year_from === undefined ? undefined : numberArg(args, "year_from", 0, 1000, 3000),
    });
    if (!found) throw new Error("NOT_FOUND: paper not found on OpenAlex");
    const results = [];
    for (const w of found.works) {
      let existingCitekey = this.plugin.library.findDuplicate({ type: "article-journal", title: w.title, DOI: w.doi, PMID: w.pmid, openalex_id: w.openalexId });
      if (existingCitekey) {
        const dup = this.plugin.library.getFile(existingCitekey);
        try {
          if (!dup) existingCitekey = null;
          else await this.vault.assertPath(dup.path, false);
        } catch {
          existingCitekey = null;
        }
      }
      results.push({ ...w, existingCitekey });
    }
    return {
      paper: { citekey: citekey ?? null, openalexId: found.work.openalexId, title: found.work.title },
      totalCount: found.total,
      truncated: found.total > results.length,
      results,
      coverage: "Citations indexed by OpenAlex only; newest first. Verify each paper and add it with add_reference before citing it.",
    };
  }

  private async setReferenceFields(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const citekey = stringArg(args, "citekey");
    const expectedHash = stringArg(args, "expected_hash");
    const fieldsRaw = args.fields;
    if (!fieldsRaw || typeof fieldsRaw !== "object" || Array.isArray(fieldsRaw)) {
      throw new Error("INVALID_ARGUMENT: fields must be an object");
    }
    const fields = fieldsRaw as Record<string, unknown>;
    const allowedFields = new Set(["kq", "include", "level", "design", "screening_note", "guideline", "study_id", "rob_tool", "rob_overall", "rob_note", "add_tags", "remove_tags"]);
    const badKey = Object.keys(fields).find((k) => !allowedFields.has(k));
    if (badKey) throw new Error(`INVALID_ARGUMENT: unknown field: ${badKey}`);

    const screening: ScreeningFields = {
      kq: boundedStringArrayArg(fields, "kq"),
      include: enumArg(fields, "include", INCLUDE_VALUES),
      level: fields.level === "" ? "" : enumArg(fields, "level", LEVELS),
      design: optionalString(fields, "design"),
      screening_note: optionalString(fields, "screening_note"),
      guideline: optionalString(fields, "guideline"),
      study_id: optionalString(fields, "study_id"),
      rob_tool: optionalString(fields, "rob_tool"),
      rob_overall: optionalString(fields, "rob_overall"),
      rob_note: optionalString(fields, "rob_note"),
      add_tags: boundedStringArrayArg(fields, "add_tags"),
      remove_tags: boundedStringArrayArg(fields, "remove_tags"),
    };

    const file = this.plugin.library.getFile(citekey);
    if (!file) throw new Error(`NOT_FOUND: reference not found: ${citekey}`);
    // One atomic write like every other note edit: `editNote` checks the hash again inside
    // vault.process, so a change between the read and the write fails instead of being overwritten.
    let result: ReturnType<typeof applyScreening> | undefined;
    const mutation = await this.vault.editNote(file.path, expectedHash, (content) => {
      const note = splitNote(content);
      if (!note) throw new Error(`INVALID_REFERENCE: frontmatter of ${file.path} does not parse`);
      result = applyScreening(note.fm, screening);
      return joinNote(note.fm, note.body);
    });
    return { citekey, path: file.path, hash: mutation.hash, tags: result!.tags, fields: result!.fields };
  }

  private summaryNextAction(citekey: string): Record<string, unknown> {
    return {
      tool: "get_reference_source", arguments: { citekey },
      then: "Generate a source-grounded summary and call save_reference_summary with the returned hash and sourceType.",
    };
  }
}
