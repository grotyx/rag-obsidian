// Plugin settings
export type EmbeddingProviderId = "ollama" | "openai";
/** `codex` / `opencode` run the locally installed, logged-in CLI instead of calling an API
 *  (desktop only, see `llm/cli.ts`). */
export type LLMProviderId = "anthropic" | "openai" | "ollama" | "codex" | "opencode";
export type CiteStyle = "apa" | "vancouver" | "plain";

/** A saved literature watch: a PubMed query, or the papers citing one reference. */
export interface Watch {
  id: string;
  kind: "pubmed" | "cites";
  label: string;
  query?: string; // pubmed
  citekey?: string; // cites
  openalexId?: string; // cites
  seen?: string[]; // ids already listed in a digest: OpenAlex ids (cites) or PMIDs (pubmed), newest last, capped
  lastChecked: string; // YYYY-MM-DD, local date
}

export interface ScholarRagSettings {
  referencesFolder: string;
  citekeyStyle: "authoryeartitle" | "authoryear";
  pubmedApiKey: string;

  // Phase 1 — retrieval
  embeddingProvider: EmbeddingProviderId;
  embeddingModel: string;
  ollamaUrl: string;
  openaiBaseUrl: string;
  openaiApiKey: string;
  /** Origin the key was saved for (device-local, kept in the keychain beside it): the key is sent only there. Empty = not bound yet. */
  openaiKeyOrigin: string;
  chunkChars: number;
  topK: number;
  /** Keep the search index in the OS cache folder instead of the plugin folder, so a synced
   *  vault (OneDrive, iCloud, Obsidian Sync) doesn't re-upload it on every reindex. */
  indexLocal: boolean;
  /** Ask the LLM to re-rank retrieved passages before the chat answers (one extra request). */
  llmRerank: boolean;
  /** Translate non-English queries to English (one LLM call, cached) before searching — the
   *  embedding model aligns Korean and English poorly. Search pane and chat only; never MCP. */
  translateQueries: boolean;
  /** Add synonyms (user vocabulary + cached MeSH entry terms) to the keyword half of every search. */
  queryExpansion: boolean;
  /** Vault path of a JSON search vocabulary (`{ version, concepts: [{ name, aliases, broader, narrower }] }`); "" = none. */
  searchVocabulary: string;
  /** Diversify results (MMR) so near-duplicate passages don't crowd out other papers. */
  searchDiversity: boolean;
  /** Rerank search-pane and chat results with a hosted cross-encoder (OpenRouter `/rerank`); replaces the LLM reranker. */
  hostedRerank: boolean;
  rerankModel: string;

  // Phase 2 — chat
  llmProvider: LLMProviderId;
  llmModel: string;
  /** Model for "Chat with library" only; "" = use `llmModel`. Answering over retrieved
   *  passages rewards a stronger model than the summarize / metadata-extract calls. */
  chatModel: string;
  /** Executable for the `codex` / `opencode` providers; "" = look in the usual install folders. */
  cliPath: string;
  anthropicApiKey: string;
  llmMaxTokens: number;
  citeStyle: CiteStyle; // lightweight fallback formatter (APA / Vancouver / Plain)
  cslStyleId: string; // CSL style id for citeproc bibliographies ("" = use the lightweight formatter)
  /** Language for AI-generated paper summaries: "en", "ko", "en+ko" (both, legacy default),
   *  or any free-text language name (e.g. "German"). */
  summaryLanguage: string;

  // Phase 4 — citation graph
  openalexMailto: string;
  watches: Watch[];
  /** path -> hash of what "Compile manuscript" / "Export library" last wrote there (≤50). */
  exportHashes: Record<string, string>;

  // Phase 5 — writing
  renderCitations: boolean;
  /** Pandoc executable for "Export manuscript to Word (.docx)"; "" = look in the usual install folders. */
  pandocPath: string;

  // Local MCP bridge for Claude Code / Codex.
  mcpEnabled: boolean;
  /** Expose the seven Markdown note tools (list/read/create/update/replace/move/trash) over MCP.
   *  Off = library, PubMed and manuscript tools only. */
  mcpNoteTools: boolean;
  /** Systematic-review commands (screening pane, PRISMA, snowballing, risk of bias, evidence CSV)
   *  and PubMed search logs. Unset until the first layout-ready, which turns it on only for a
   *  library that already has screening fields; a new library starts with it off. */
  reviewTools?: boolean;
}

/** Settings fields holding API keys — kept in Obsidian secretStorage (1.11.4+) when available,
 *  and blanked in data.json so secrets never persist in plaintext. */
export const SECRET_FIELDS = ["pubmedApiKey", "openaiApiKey", "anthropicApiKey"] as const;
export type SecretField = (typeof SECRET_FIELDS)[number];

export const DEFAULT_SETTINGS: ScholarRagSettings = {
  referencesFolder: "References",
  citekeyStyle: "authoryeartitle",
  pubmedApiKey: "",

  // Defaults point at OpenRouter through the OpenAI-compatible provider: one key covers chat,
  // paper summaries and embeddings, and nothing has to be installed locally. Swap the base URL
  // for api.openai.com (and drop the `openai/` model prefix) to talk to OpenAI directly.
  embeddingProvider: "openai",
  embeddingModel: "openai/text-embedding-3-small",
  ollamaUrl: "http://localhost:11434",
  openaiBaseUrl: "https://openrouter.ai/api/v1",
  openaiApiKey: "",
  openaiKeyOrigin: "",
  chunkChars: 1200,
  topK: 20,
  indexLocal: false,
  llmRerank: false,
  translateQueries: true,
  queryExpansion: true,
  searchVocabulary: "",
  searchDiversity: false,
  hostedRerank: true,
  rerankModel: "voyageai/rerank-3-lite",

  llmProvider: "openai",
  llmModel: "deepseek/deepseek-v4-flash-0731",
  chatModel: "deepseek/deepseek-v4-pro-0813",
  cliPath: "",
  anthropicApiKey: "",
  llmMaxTokens: 8192,
  citeStyle: "apa",
  cslStyleId: "spine",
  summaryLanguage: "en+ko",

  openalexMailto: "",
  watches: [],
  exportHashes: {},

  renderCitations: true,
  pandocPath: "",

  mcpEnabled: false,
  mcpNoteTools: true,
};

/** Section-wise summary produced by the LLM (see ingest/summarize.ts). */
export interface SummarySections {
  background?: string;
  methods?: string;
  results?: string;
  conclusions?: string;
  kr?: string;
  mesh?: string; // comma/line-separated MeSH-style terms (LLM fallback when PubMed has none)
}

// Minimal CSL-JSON item (https://citationstyles.org/) — field names verbatim
// so frontmatter feeds citeproc-js directly with zero mapping in later phases.
export interface CSLName {
  family?: string;
  given?: string;
  literal?: string;
}

export interface CSLDate {
  "date-parts"?: number[][];
  raw?: string;
}

export interface CSLItem {
  type: string;
  title?: string;
  author?: CSLName[];
  issued?: CSLDate;
  "container-title"?: string;
  "container-title-short"?: string;
  volume?: string;
  issue?: string;
  page?: string;
  DOI?: string;
  PMID?: string;
  URL?: string;
  abstract?: string;
  keyword?: string[];
  publisher?: string;
  number?: string;
  [key: string]: unknown;
}

/** A path/URL setting as it is used: trimmed, and the shipped default when left empty. The
 *  settings tab stores whatever the user types (so clearing a field to retype it doesn't snap
 *  back); every consumer reads the value through here. */
export function effective(settings: ScholarRagSettings, key: "referencesFolder" | "ollamaUrl" | "openaiBaseUrl"): string {
  return (settings[key] || "").trim() || DEFAULT_SETTINGS[key];
}

/** scheme + host + port of a URL, lowercased; "" when it does not parse. */
export function originOf(url: string): string {
  try {
    return new URL(url.trim()).origin.toLowerCase();
  } catch {
    return "";
  }
}

/** Stored as the key's origin when it was entered while the base URL did not parse. It never equals
 *  a real origin, so the key stays blocked until it is entered again against a valid URL. */
export const INVALID_ORIGIN = "invalid-base-url";

/** The origin to record for a key being entered now: the effective base URL's origin, or
 *  `INVALID_ORIGIN` when that URL does not parse (never "", which would read as "not bound yet"). */
export function originToBind(s: Pick<ScholarRagSettings, "openaiBaseUrl">): string {
  return originOf((s.openaiBaseUrl || "").trim() || DEFAULT_SETTINGS.openaiBaseUrl) || INVALID_ORIGIN;
}

/** The origin to use after loading settings. The keychain copy wins: it is device-local like the key,
 *  while data.json syncs and may carry another device's origin. data.json's copy (non-empty only after a
 *  failed keychain write) is used only when the keychain has none; if the keychain copy is stale the key
 *  is blocked until re-entered (fails closed). A key with neither (saved before origins existed) adopts
 *  the current base URL, but only when that parses. ponytail: one-time upgrade risk accepted — if a
 *  synced data.json changed the URL before this device upgraded, the old key is bound to the new host;
 *  the alternative is making every existing user re-enter a working key. */
export function loadedKeyOrigin(
  key: string,
  dataOrigin: string,
  keychainOrigin: string,
  s: Pick<ScholarRagSettings, "openaiBaseUrl">
): string {
  // The keychain copy wins: data.json syncs, so its origin may come from another device. It is used
  // only when the keychain holds none (this device's keychain write failed, or no keychain).
  const stored = keychainOrigin || dataOrigin || "";
  if (!key || stored) return stored;
  return originOf((s.openaiBaseUrl || "").trim() || DEFAULT_SETTINGS.openaiBaseUrl);
}

/** The OpenAI-compatible API key, but only for the origin it was saved for: a changed (or synced)
 *  base URL must not receive the previous host's key, and a base URL that does not parse gets none.
 *  A key with no recorded origin (saved before origins existed) is still sent; `loadSettings` binds it. */
export function openaiKey(s: Pick<ScholarRagSettings, "openaiApiKey" | "openaiKeyOrigin" | "openaiBaseUrl">): string {
  if (!s.openaiApiKey) return "";
  const current = originOf((s.openaiBaseUrl || "").trim() || DEFAULT_SETTINGS.openaiBaseUrl);
  if (!current) return "";
  const bound = s.openaiKeyOrigin;
  return !bound || bound === current ? s.openaiApiKey : "";
}

/** Error text for a missing key, naming the cause when a key exists but belongs to another host. */
export function openaiKeyMissing(s: Pick<ScholarRagSettings, "openaiApiKey" | "openaiKeyOrigin" | "openaiBaseUrl">): string {
  if (s.openaiApiKey && !originOf((s.openaiBaseUrl || "").trim() || DEFAULT_SETTINGS.openaiBaseUrl)) {
    return "The OpenAI base URL is not a valid address (use https://…) — fix it in Settings → Refwright, then enter the API key again";
  }
  return s.openaiApiKey && !openaiKey(s)
    ? "The API key was saved for a different base URL — enter it again in Settings → Refwright → API key (OpenRouter or OpenAI)"
    : "API key not set — Settings → Refwright → API key (OpenRouter or OpenAI)";
}

/** True only for an https URL whose host is openrouter.ai or a subdomain — not for a URL that merely
 *  contains the text (`https://openrouter.ai.evil.test`, `http://x/?openrouter.ai`). Gates the
 *  OpenRouter-only features (`/rerank`, the `reasoning` field). */
export function isOpenRouter(url: string): boolean {
  try {
    const u = new URL(url.trim());
    const host = u.hostname.toLowerCase();
    return u.protocol === "https:" && (host === "openrouter.ai" || host.endsWith(".openrouter.ai"));
  } catch {
    return false;
  }
}
