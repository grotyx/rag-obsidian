import {
  Plugin,
  WorkspaceLeaf,
  TFile,
  TAbstractFile,
  Notice,
  SecretStorage,
  Platform,
  FileSystemAdapter,
  MarkdownView,
  setTooltip,
  debounce,
} from "obsidian";
import { ScholarRagSettings, DEFAULT_SETTINGS, SECRET_FIELDS, SecretField, loadedKeyOrigin } from "./src/types";
import { ScholarRagSettingTab } from "./src/settings";
import { LLMClient } from "./src/llm/client";
import { setCliVaultRoot } from "./src/llm/cli";
import { Library } from "./src/data/library";
import { IndexManager } from "./src/index/manager";
import { AddReferenceModal } from "./src/ui/AddReferenceModal";
import { PubmedSearchModal } from "./src/ui/PubmedSearchModal";
import { LibraryView, VIEW_TYPE_LIBRARY } from "./src/ui/LibraryView";
import { SearchView, VIEW_TYPE_SEARCH } from "./src/ui/SearchView";
import { ChatView, VIEW_TYPE_CHAT } from "./src/ui/ChatView";
import { RelatedView, VIEW_TYPE_RELATED } from "./src/ui/RelatedView";
import { ScreeningView, VIEW_TYPE_SCREENING } from "./src/ui/ScreeningView";
import { PrismaScopeModal } from "./src/ui/PrismaScopeModal";
import { EvidenceScopeModal } from "./src/commands/evidenceExport";
import { openVerifyFindings } from "./src/ui/VerifyFindingsModal";
import { SnowballScopeModal } from "./src/commands/snowball";
import { checkWatches, watchCitingActive } from "./src/commands/watches";
import { RobScopeModal } from "./src/commands/rob";
import { CitationGraph } from "./src/graph/citations";
import { ImportPdfModal } from "./src/ui/ImportPdfModal";
import { captureId } from "./src/util/capture";
import { CitationSuggest } from "./src/cite/suggest";
import {
  extractCitekeys,
  clusterLabelMap,
  inTextLabel,
  citePattern,
  keysInCite,
  resolveCluster,
} from "./src/cite/bibliography";
import { citationEditorExtension, setCiteLabel } from "./src/cite/editorCite";
import { itemMemo } from "./src/cite/itemMemo";
import { citeTooltip } from "./src/cite/format";
import { CiteEngine } from "./src/cite/csl";
import { ImportModal } from "./src/ui/ImportModal";
import { TagRenameModal } from "./src/ui/TagRenameModal";
import { MergeDuplicatesModal } from "./src/ui/MergeDuplicatesModal";
import { BackfillScopeModal } from "./src/ui/BackfillScopeModal";
import { normalizePath } from "obsidian";
import * as libraryCmd from "./src/commands/library";
import * as writingCmd from "./src/commands/writing";
import { buildMeshSynonyms } from "./src/commands/search";
import * as oaCmd from "./src/commands/openaccess";
import { backfillSummaries } from "./src/commands/backfill";
import { cancelBatch, startBatch } from "./src/ui/progress";
import { resummarizeActive, resummarizeOutdated } from "./src/commands/summaries";
import { indexLinkedPdfs, indexLinkedPdfActive, linkPdfsInFolder } from "./src/commands/pdfs";
import { FolderSuggestModal } from "./src/ui/FolderSuggestModal";
import { McpVault } from "./src/mcp/vault";
import { McpService, mcpToolsFor } from "./src/mcp/service";
import { assertVaultPath, McpHttpServer, McpServerStatus } from "./src/mcp/http";
import { connectAgents, connectSummary } from "./src/mcp/connect";
import { str, rec, text } from "./src/util/json";
import { keepExistingTarget, safeFileName, textHash } from "./src/util/sanitize";
import { compileMcpManuscript } from "./src/write/manuscript";

const LEGACY_PLUGIN_ID = "rag-obsidian";

export default class ScholarRagPlugin extends Plugin {
  settings!: ScholarRagSettings;
  library!: Library;
  indexManager!: IndexManager;
  citationGraph!: CitationGraph;
  citeEngine!: CiteEngine;
  private mcpServer: McpHttpServer | null = null;
  /** Set by onunload: a start that was waiting on the index restore must not open a listener afterwards. */
  private unloaded = false;

  async onload(): Promise<void> {
    await this.loadSettings();
    const pluginDir = this.manifest.dir ?? `.obsidian/plugins/${this.manifest.id}`;
    this.library = new Library(this.app, this.settings);
    this.indexManager = new IndexManager(this.app, this.library, this.settings, pluginDir);
    this.indexManager.notify = (message) => new Notice(message, 10000);
    this.indexManager.metadataReady = () => this.whenMetadataResolved();
    // Non-English searches → English before embedding (search pane and chat; MCP opts out).
    this.indexManager.translator = (query) =>
      new LLMClient(this.settings).chat(
        [{ role: "user", content: query }],
        "Translate this literature-search query into English, using standard biomedical terminology " +
          "(MeSH-style terms, expanded abbreviations where unambiguous). Reply with the English query only.",
        { maxTokens: 300, noReasoning: true }
      );
    this.citationGraph = new CitationGraph(this.app, this.library, this.settings, pluginDir);
    this.citeEngine = new CiteEngine(this.app, pluginDir);
    if (Platform.isDesktopApp && this.app.vault.adapter instanceof FileSystemAdapter) {
      const vaultPath = this.app.vault.adapter.getBasePath();
      setCliVaultRoot(vaultPath);
      const mcpVault = new McpVault(
        this.app,
        (path) => path.startsWith(this.library.folder() + "/") && this.indexManager.indexing,
        this.app.vault.configDir,
        (path, allowMissing) => assertVaultPath(vaultPath, path, allowMissing, this.app.vault.configDir)
      );
      const service = new McpService(this, mcpVault, {
        vaultPath,
        compile: (path, outputPath, expectedOutputHash) =>
          compileMcpManuscript(this, mcpVault, path, outputPath, expectedOutputHash),
      });
      this.mcpServer = new McpHttpServer({
        vaultPath,
        pluginPath: `${vaultPath}/${pluginDir}`,
        version: this.manifest.version,
        tools: () => mcpToolsFor(this.settings.mcpNoteTools),
        callTool: (name, args) => service.callTool(name, args),
      });
    }

    this.registerView(VIEW_TYPE_LIBRARY, (leaf) => new LibraryView(leaf, this));
    this.registerView(VIEW_TYPE_SEARCH, (leaf) => new SearchView(leaf, this));
    this.registerView(VIEW_TYPE_CHAT, (leaf) => new ChatView(leaf, this));
    this.registerView(VIEW_TYPE_RELATED, (leaf) => new RelatedView(leaf, this));
    this.registerView(VIEW_TYPE_SCREENING, (leaf) => new ScreeningView(leaf, this));

    this.addRibbonIcon("book-open", "Open library", () => {
      void this.activateView(VIEW_TYPE_LIBRARY);
    });
    this.addRibbonIcon("messages-square", "Chat with library", () => {
      void this.activateView(VIEW_TYPE_CHAT);
    });
    this.addRibbonIcon("search", "Search PubMed", () => {
      new PubmedSearchModal(this.app, this).open();
    });

    // obsidian://refwright-add?id=<DOI|PMID|arXiv|URL> — any web page can fire this, so it only opens
    // the Add dialog prefilled; the user still clicks "Fetch & add". (`tag` is ignored: the dialog has none.)
    this.registerObsidianProtocolHandler("refwright-add", (params) => {
      const id = captureId(params.id);
      if (!id) {
        new Notice("Refwright: that link has no valid DOI, PMID or arXiv ID.");
        return;
      }
      new AddReferenceModal(this.app, this, id).open();
    });

    this.addCommand({
      id: "add-reference",
      name: "Add reference by DOI / PMID / arXiv",
      callback: () => new AddReferenceModal(this.app, this).open(),
    });
    this.addCommand({
      id: "search-pubmed",
      name: "Search PubMed and add references",
      callback: () => new PubmedSearchModal(this.app, this).open(),
    });
    this.addCommand({
      id: "open-library",
      name: "Open library",
      callback: () => void this.activateView(VIEW_TYPE_LIBRARY),
    });
    this.addCommand({
      id: "search",
      name: "Search library (semantic)",
      callback: () => void this.activateView(VIEW_TYPE_SEARCH),
    });
    this.addCommand({
      id: "rebuild-index",
      name: "Update search index",
      callback: () => void this.rebuildIndex(),
    });
    this.addCommand({
      id: "rebuild-index-fresh",
      name: "Rebuild search index from scratch",
      callback: () => void this.rebuildIndex({ fresh: true }),
    });
    this.addCommand({
      id: "build-mesh-synonyms",
      name: "Build MeSH synonym list for search",
      callback: () => void buildMeshSynonyms(this),
    });
    this.addCommand({
      id: "chat",
      name: "Chat with library",
      callback: () => void this.activateView(VIEW_TYPE_CHAT),
    });
    this.addCommand({
      id: "save-chat-answer",
      name: "Save latest chat answer as note",
      callback: () => void this.saveChatAnswer(),
    });
    this.addCommand({
      id: "import-pdf",
      name: "Import PDF into library",
      callback: () => new ImportPdfModal(this.app, this).open(),
    });
    this.addCommand({
      id: "related",
      name: "Show related papers (citation graph)",
      callback: () => void this.activateView(VIEW_TYPE_RELATED),
    });
    this.addCommand({
      id: "build-citation-graph",
      name: "Build citation graph",
      callback: () => void this.buildCitationGraph(),
    });
    this.addCommand({
      id: "update-bibliography",
      name: "Update bibliography in current note",
      callback: () => void writingCmd.updateBibliography(this),
    });
    this.addCommand({
      id: "import-references",
      name: "Import references (BibTeX / RIS / CSL-JSON)",
      callback: () => new ImportModal(this.app, this).open(),
    });
    this.addCommand({
      id: "export-bibtex",
      name: "Export library → BibTeX",
      callback: () => void libraryCmd.exportLibrary(this, "bibtex"),
    });
    this.addCommand({
      id: "export-ris",
      name: "Export library → RIS",
      callback: () => void libraryCmd.exportLibrary(this, "ris"),
    });
    this.addCommand({
      id: "export-csl-json",
      name: "Export library → CSL-JSON",
      callback: () => void libraryCmd.exportLibrary(this, "csl-json"),
    });
    this.addCommand({
      id: "backfill-citation-counts",
      name: "Backfill citation counts (OpenAlex)",
      callback: () => void libraryCmd.backfillCitationCounts(this),
    });
    this.addCommand({
      id: "find-open-access",
      name: "Find open-access PDF for this reference (Unpaywall)",
      callback: () => void oaCmd.findOpenAccessForActive(this),
    });
    this.addCommand({
      id: "compile-manuscript",
      name: "Compile manuscript (resolve [@citekey] + references)",
      callback: () => void writingCmd.compileManuscript(this),
    });
    this.addCommand({
      id: "choose-citation-style",
      name: "Choose citation style…",
      callback: () => writingCmd.openStylePicker(this),
    });
    this.addCommand({
      id: "check-manuscript-references",
      name: "Check references in this manuscript",
      callback: () => void writingCmd.checkManuscriptReferences(this),
    });
    this.addCommand({
      id: "export-docx",
      name: "Export manuscript to Word (.docx)",
      callback: () => void writingCmd.exportManuscriptDocx(this),
    });
    for (const s of ["unread", "reading", "read"] as const) {
      this.addCommand({
        id: `mark-${s}`,
        name: `Mark reference as ${s}`,
        callback: () => void libraryCmd.setStatus(this, s),
      });
    }
    this.addCommand({
      id: "library-dashboard",
      name: "Open library dashboard",
      callback: () => void libraryCmd.buildDashboard(this),
    });
    this.addCommand({
      id: "find-duplicates",
      name: "Find duplicate references",
      callback: () => void libraryCmd.findDuplicates(this),
    });
    this.addCommand({
      id: "merge-duplicates",
      name: "Merge duplicate references…",
      callback: () => new MergeDuplicatesModal(this.app, this).open(),
    });
    this.addCommand({
      id: "open-reference-online",
      name: "Open this reference online (DOI / PubMed / OA)",
      callback: () => this.openReferenceOnline(),
    });
    this.addCommand({
      id: "copy-citation",
      name: "Copy formatted citation for this reference",
      callback: () => void writingCmd.copyCitation(this),
    });
    this.addCommand({
      id: "check-retraction",
      name: "Check retraction status (OpenAlex)",
      callback: () => void oaCmd.checkRetractionForActive(this),
    });
    this.addCommand({
      id: "check-retraction-all",
      name: "Check retraction status for all references",
      callback: () => void oaCmd.checkRetractionAll(this),
    });
    this.addCommand({
      id: "check-retraction-all-recheck",
      name: "Check retraction status for all references (re-check everything)",
      callback: () => void oaCmd.checkRetractionAll(this, true),
    });
    this.addCommand({
      id: "download-oa-pdf",
      name: "Download open-access PDF into the vault",
      callback: () => void oaCmd.downloadOaPdf(this),
    });
    this.addCommand({
      id: "download-oa-pdfs-all",
      name: "Download open-access PDF files for references without one",
      callback: () => void oaCmd.downloadOaPdfsAll(this),
    });
    this.addCommand({
      id: "suggest-related",
      name: "Suggest related papers (OpenAlex)",
      callback: () => void libraryCmd.suggestRelated(this),
    });
    this.addCommand({
      id: "annotated-bibliography",
      name: "Export annotated bibliography",
      callback: () => void writingCmd.annotatedBibliography(this),
    });
    this.addCommand({
      id: "suggest-citations",
      name: "Suggest citations for selection",
      editorCallback: (editor) => void writingCmd.suggestCitations(this, editor),
    });
    this.addCommand({
      id: "find-unsupported-claims",
      name: "Find unsupported claims",
      editorCallback: (editor) => void writingCmd.findUnsupportedClaims(this, editor),
    });
    this.addCommand({
      id: "rename-tag",
      name: "Rename a tag across the library",
      callback: () => new TagRenameModal(this.app, this).open(),
    });
    this.addCommand({
      id: "index-linked-pdfs",
      name: "Index linked PDF files",
      callback: () => void indexLinkedPdfs(this),
    });
    this.addCommand({
      id: "index-linked-pdf-active",
      name: "Index this note's PDF",
      callback: () => void indexLinkedPdfActive(this),
    });
    this.addCommand({
      id: "link-pdfs-in-folder",
      name: "Link PDF files in a folder to references",
      callback: () =>
        new FolderSuggestModal(this.app, (folder) => void linkPdfsInFolder(this, folder.path)).open(),
    });
    this.addCommand({
      id: "extract-highlights",
      name: "Extract PDF highlights into this note",
      callback: () => void oaCmd.extractHighlights(this),
    });
    this.addCommand({
      id: "reading-queue",
      name: "Open reading queue (unread / reading)",
      callback: () => void libraryCmd.readingQueue(this),
    });
    this.addCommand({
      id: "export-citation-network",
      name: "Export citation network (Mermaid)",
      callback: () => void libraryCmd.exportCitationNetwork(this),
    });
    this.addCommand({
      id: "backfill-summaries",
      name: "Summarize and tag references (fill gaps)",
      callback: () => void backfillSummaries(this),
    });
    this.addCommand({
      id: "backfill-summaries-active",
      name: "Summarize and tag this reference",
      callback: () => {
        const r = this.activeRef();
        if (r) void backfillSummaries(this, { kind: "note", path: r.file.path });
      },
    });
    this.addCommand({
      id: "backfill-summaries-scoped",
      name: "Summarize and tag references in a folder or tag…",
      callback: () => new BackfillScopeModal(this.app, this).open(),
    });
    this.addCommand({
      id: "check-watches",
      name: "Check literature watches",
      callback: () => void checkWatches(this),
    });
    this.addCommand({
      id: "watch-citing-active",
      name: "Watch new papers citing this reference",
      callback: () => void watchCitingActive(this),
    });
    this.addCommand({
      id: "cancel-batch",
      name: "Cancel current batch",
      callback: () => {
        if (!cancelBatch()) new Notice("No batch is running");
      },
    });
    this.addCommand({
      id: "resummarize-active",
      name: "Re-summarize this reference",
      callback: () => void resummarizeActive(this),
    });
    this.addCommand({
      id: "resummarize-outdated",
      name: "Re-summarize references made by an older model",
      callback: () => void resummarizeOutdated(this),
    });
    this.addCommand({
      id: "enrich-metadata",
      name: "Enrich library metadata (fill gaps)",
      callback: () => void libraryCmd.enrichMetadata(this),
    });
    this.addCommand({
      id: "open-screening",
      name: "Open screening pane",
      checkCallback: (checking) => this.reviewCommand(checking, () => { void this.activateView(VIEW_TYPE_SCREENING); }),
    });
    this.addCommand({
      id: "prisma-diagram",
      name: "Create PRISMA flow diagram…",
      checkCallback: (checking) => this.reviewCommand(checking, () => { new PrismaScopeModal(this.app, this).open(); }),
    });
    this.addCommand({
      id: "export-evidence-table",
      name: "Export evidence table (CSV)",
      checkCallback: (checking) => this.reviewCommand(checking, () => { new EvidenceScopeModal(this.app, this).open(); }),
    });
    this.addCommand({
      id: "verify-findings",
      name: "Verify findings in this note",
      callback: () => openVerifyFindings(this),
    });
    this.addCommand({
      id: "snowball-included",
      name: "Snowball from included records…",
      checkCallback: (checking) => this.reviewCommand(checking, () => { new SnowballScopeModal(this.app, this).open(); }),
    });
    this.addCommand({
      id: "rob-summary-table",
      name: "Risk-of-bias summary table…",
      checkCallback: (checking) => this.reviewCommand(checking, () => { new RobScopeModal(this.app, this).open(); }),
    });

    // Phase 5: @-autocomplete for citekeys.
    this.registerEditorSuggest(new CitationSuggest(this));

    // Phase 5: render [@citekey] inline in reading view — per the selected CSL style
    // (numeric / author-date) when one is set, else a lightweight (Author, Year).
    this.registerMarkdownPostProcessor((el, ctx) => {
      if (!this.settings.renderCitations) return;
      return this.renderCitations(el, ctx.sourcePath);
    });

    // Live Preview: render [@citekey] in the editor too, and hover a citation for its reference.
    this.registerEditorExtension(citationEditorExtension(this));

    this.addSettingTab(new ScholarRagSettingTab(this.app, this));

    // Restore persisted indexes once the vault metadata is ready.
    this.app.workspace.onLayoutReady(() => {
      void Promise.allSettled([this.indexManager.restore(), this.citationGraph.restore()]).then(async () => {
        // A corrupt/unreadable cache used to fail silently (empty search, empty graph).
        const indexErr = this.indexManager.restoreError;
        const graphErr = this.citationGraph.restoreError;
        if (indexErr) new Notice(`Search index not restored (${indexErr}) — rebuild it from the search pane.`);
        else if (this.indexManager.ready && !this.indexManager.complete) new Notice("The search index is incomplete — run “Update search index” to add the notes it is missing.", 10000);
        if (graphErr) new Notice(`Citation graph cache ignored (${graphErr}) — rebuild it from the command palette.`);
        // Load the search vocabulary + MeSH synonyms now, not on the first search (~seconds).
        if (this.settings.queryExpansion) void this.indexManager.ensureExpander().catch(() => undefined);
        if (this.settings.mcpEnabled) await this.startMcp();
      });
      // Independent of the restore chain above, which can take long or throw.
      void this.initReviewTools();
    });

    // Quit: Obsidian waits for these tasks (best effort), which `onunload` cannot make it do.
    this.registerEvent(this.app.workspace.on("quit", (tasks) => tasks.add(() => this.indexManager.flushPending())));

    // Incremental index maintenance.
    // The search vocabulary is a JSON file (no metadata events): rebuild the expander when it changes.
    this.registerEvent(
      this.app.vault.on("modify", (file: TAbstractFile) => this.vocabularyTouched(file.path))
    );
    this.registerEvent(
      this.app.vault.on("create", (file: TAbstractFile) => {
        this.vocabularyTouched(file.path);
        this.library.noteFileCreated(file.path);
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
        this.vocabularyTouched(file.path);
        this.vocabularyTouched(oldPath);
      })
    );
    this.registerEvent(
      this.app.metadataCache.on("changed", (file) => {
        if (file instanceof TFile) this.indexManager.enqueue(file);
        if (file instanceof TFile) this.citationGraph.enqueue(file); // new reference joins a built graph
        if (file.path.startsWith(this.library.folder() + "/")) {
          this.citeCache.clear(); // reference data changed
          this.pokeEditors(); // editors re-read labels and titles (debounced: imports write hundreds)
          this.rerenderReadingViews();
          this.library.invalidateKeyCache(file.path);
        } else void this.refreshCitations(file.path); // style or numbering in this note may have changed
      })
    );
    // Cold start: notes parsed after the first scan raise `resolved`, not `changed`; whatever the library
    // cached from the half-parsed vault (entry list, identifier map, citekey paths) is stale by then.
    this.registerEvent(
      this.app.metadataCache.on("resolved", () => {
        this.library.invalidateKeyCache();
        this.citeCache.clear();
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file: TAbstractFile) => {
        void this.indexManager.removeFile(file.path);
        void this.citationGraph.prune();
        this.citeCache.delete(file.path);
        this.library.invalidateKeyCache();
        if (file.path.startsWith(this.library.folder() + "/")) {
          this.citeCache.clear(); // a deleted reference leaves stale manuscript labels
          this.pokeEditors();
          this.rerenderReadingViews();
        }
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
        void this.indexManager.renamePath(oldPath, file.path); // same text: no re-embed
        this.citeCache.delete(oldPath); // labels were cached under the old path
        this.library.invalidateKeyCache();
        void this.citationGraph.prune();
        if (file instanceof TFile) this.indexManager.enqueue(file);
        if (file instanceof TFile) this.citationGraph.enqueue(file);
      })
    );
  }

  onunload(): void {
    this.unloaded = true;
    this.citationGraph?.dispose();
    this.pokeEditors.cancel();
    this.rerenderReadingViews.cancel();
    void this.mcpServer?.stop();
    void this.indexManager?.dispose();
  }

  mcpStatus(): McpServerStatus {
    return this.mcpServer?.status() ?? { running: false, vaultPath: "" };
  }

  mcpSetupSnippets(): { claudeCode: string; codex: string; opencode: string; agy: string } | null {
    return this.mcpServer?.setupSnippets() ?? null;
  }

  /** "Connect Claude Code and Codex": register this vault's bridge with each installed agent. */
  async connectMcpClients(): Promise<void> {
    const paths = this.mcpServer?.connectPaths();
    if (!paths) {
      new Notice("MCP access is available in Obsidian desktop only");
      return;
    }
    const notice = new Notice("Connecting Claude Code and Codex…", 0);
    try {
      await this.mcpServer?.refreshDiscovery();
      const results = await connectAgents(paths.bridgePath, paths.vaultPath);
      notice.hide();
      new Notice(connectSummary(results), 15000);
    } catch (error) {
      notice.hide();
      new Notice(`Connect failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async setMcpEnabled(enabled: boolean): Promise<void> {
    this.settings.mcpEnabled = enabled;
    await this.saveSettings();
    if (!this.mcpServer) {
      if (enabled) new Notice("MCP access is available in Obsidian desktop only");
      return;
    }
    if (enabled) await this.startMcp();
    else await this.mcpServer.stop();
  }

  async startMcp(): Promise<void> {
    if (!this.mcpServer || this.unloaded) return;
    try {
      await this.mcpServer.start();
    } catch (error) {
      console.error("[Refwright] MCP server failed", error);
      new Notice(`MCP server failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async restartMcp(): Promise<void> {
    if (!this.mcpServer || this.unloaded) return;
    try {
      await this.mcpServer.restart();
    } catch (error) {
      console.error("[Refwright] MCP restart failed", error);
      new Notice(`MCP restart failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async stopMcp(): Promise<void> {
    await this.mcpServer?.stop();
  }

  /** Obsidian's OS-keychain secret store (1.11.4+), or null on an app older than
   *  minAppVersion 1.11.4 (a vault last opened there keeps its key in data.json). */
  private secretStore(): SecretStorage | null {
    return this.app.secretStorage ?? null;
  }

  /** True when API keys are kept in the OS keychain; false when they fall back to plaintext in data.json (settings tab). */
  hasSecretStorage(): boolean {
    return this.secretStore() !== null;
  }

  /** secretStorage id for a settings field — lowercase alphanumeric + dashes, as the API requires. */
  private secretId(field: SecretField | "openaiKeyOrigin"): string {
    return `${this.manifest.id}-${field.toLowerCase()}`;
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, rec(await this.loadData()));
    let migrated = false;
    // 0.8.0 shipped the free Nemotron reranker as default; its OpenRouter free tier caps requests
    // per day (50 on a small balance) and then silently stops reranking. voyage-2.5-lite measured
    // better (nDCG@10 0.81 vs 0.80) and faster for ~$0.0002 a search. 0.8.5 moved the default to
    // voyage-3-lite: same price as 2.5-lite, nDCG@10 0.79 vs 0.78 (en) on a 10-question recheck.
    if (["nvidia/llama-nemotron-rerank-vl-1b-v2:free", "voyageai/rerank-2.5-lite"].includes(this.settings.rerankModel)) {
      this.settings.rerankModel = DEFAULT_SETTINGS.rerankModel;
      migrated = true;
    }
    if ((this.settings.embeddingProvider as string) === "transformers") {
      this.settings.embeddingProvider = DEFAULT_SETTINGS.embeddingProvider;
      this.settings.embeddingModel = DEFAULT_SETTINGS.embeddingModel;
      migrated = true;
    }
    // 1024 was the default through 0.4.1 and is below the current slider floor. Reasoning models
    // spend that entire budget on thinking and return an empty answer, so lift the stored value
    // for anyone who never moved the slider (a deliberate setting is any other number).
    if (this.settings.llmMaxTokens === 1024) this.settings.llmMaxTokens = DEFAULT_SETTINGS.llmMaxTokens;
    const store = this.secretStore();
    if (!store) {
      // No keychain: key and origin both live in data.json and travel together.
      const origin = loadedKeyOrigin(this.settings.openaiApiKey, this.settings.openaiKeyOrigin, "", this.settings);
      if (origin !== this.settings.openaiKeyOrigin) {
        this.settings.openaiKeyOrigin = origin;
        migrated = true;
      }
      if (migrated) await this.saveSettings();
      return;
    }
    for (const field of SECRET_FIELDS) {
      const fromData = Boolean(this.settings[field]);
      const currentId = this.secretId(field);
      const current = store.getSecret(currentId);
      // The legacy id is a migration source only while the current id was never set (null). A key
      // the user cleared is stored as "" and must stay cleared, not come back from the old id.
      const legacyId = `${LEGACY_PLUGIN_ID}-${field.toLowerCase()}`;
      const legacy = current == null ? store.getSecret(legacyId) : null;
      const stored = current || legacy;
      if (stored && !this.settings[field]) {
        // Empty string means "never set / blanked" — don't let it shadow a key in data.json.
        this.settings[field] = stored;
      }
      if (this.settings[field] && (fromData || current !== this.settings[field])) {
        // Plaintext key in data.json: first run (migrate) — or, after migration, one pasted or
        // synced in from another device, which is newer than the keychain copy. The legacy id
        // also lands here after the 0.6 plugin-id change.
        try {
          store.setSecret(currentId, this.settings[field]);
          migrated = true;
          // Copied: blank the old id so a key cleared later cannot be resurrected from it.
          if (legacy) store.setSecret(legacyId, "");
        } catch (e) {
          console.warn(`${this.manifest.id}: secretStorage write failed for ${field}; key stays in data.json`, e);
          this.warnSecretFallback(field);
        }
      }
    }
    // The key goes only to the origin it was saved for. That origin is device-local like the key
    // (keychain), so the keychain copy wins over data.json (which syncs from other devices); the
    // data.json copy is used only when the keychain has none, and a key with no origin anywhere adopts the current URL if it parses (see loadedKeyOrigin).
    const dataOrigin = this.settings.openaiKeyOrigin;
    const keychainOrigin = store.getSecret(this.secretId("openaiKeyOrigin")) || "";
    this.settings.openaiKeyOrigin = loadedKeyOrigin(this.settings.openaiApiKey, dataOrigin, keychainOrigin, this.settings);
    if (this.settings.openaiKeyOrigin !== (keychainOrigin || dataOrigin)) migrated = true;
    if (migrated) await this.saveSettings(); // re-persist data.json with the keys blanked
  }

  async saveSettings(): Promise<void> {
    const store = this.secretStore();
    if (store) {
      // Keys live in the OS keychain; data.json gets a copy with the secret fields blanked.
      // (In-memory settings keep the keys — providers read them directly.)
      const data: ScholarRagSettings = { ...this.settings };
      for (const field of SECRET_FIELDS) {
        try {
          store.setSecret(this.secretId(field), this.settings[field]);
          data[field] = ""; // only blank in data.json once the keychain write succeeded
        } catch (e) {
          console.warn(`${this.manifest.id}: secretStorage write failed for ${field}; keeping key in data.json`, e);
          this.warnSecretFallback(field);
        }
      }
      try {
        store.setSecret(this.secretId("openaiKeyOrigin"), this.settings.openaiKeyOrigin);
        data.openaiKeyOrigin = "";
      } catch (e) {
        // data.json keeps the origin (copied in by the spread above); loadSettings prefers it.
        console.warn(`${this.manifest.id}: secretStorage write failed for openaiKeyOrigin; origin stays in data.json`, e);
      }
      await this.saveData(data);
    } else {
      await this.saveData(this.settings);
    }
    this.citeCache.clear(); // style may have changed
    this.rerenderReadingViews(); // ...so open reading views redraw their labels
  }

  private secretWarned = new Set<string>();
  /** The key stays in data.json (which can sync) when the keychain write fails: say so, once per field. */
  private warnSecretFallback(field: string): void {
    if (this.secretWarned.has(field)) return;
    this.secretWarned.add(field);
    new Notice(`API key (${field}) could not be saved to the keychain; it is stored in data.json instead.`, 10000);
  }

  /** Build the citation graph over the whole library (one OpenAlex request per paper).
   *  Needed once; afterwards `CitationGraph.enqueue` keeps it current on its own. */
  async buildCitationGraph(): Promise<void> {
    const batch = startBatch(this, "Citation graph", this.library.entries().length);
    if (!batch) return;
    let outcome = "Citation graph build failed (see console)";
    try {
      const n = await this.citationGraph.build((done, _total, failed) => batch.tick(done, failed), batch.signal);
      const r = this.citationGraph.lastBuild;
      outcome = `Citation graph: ${n} papers linked`;
      if (r) {
        outcome += ` · ${r.resolved} resolved · ${r.failed} failed`;
        if (r.stopped === "api-refused") {
          outcome += ` · stopped early: OpenAlex kept refusing requests (rate limit or outage) — previous nodes kept, try again later`;
        } else if (r.stopped === "cancelled") {
          outcome += " · cancelled";
        }
      }
    } catch (e) {
      console.error("[Refwright] citation graph build failed", e);
      outcome = `Graph build failed: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      batch.finish(outcome);
    }
    new Notice(outcome, 10000);
  }

  /** Update the search index (or rebuild it from scratch) with a progress notice (command palette + panes). */
  async rebuildIndex(opts?: { fresh?: boolean }): Promise<void> {
    const notice = new Notice(opts?.fresh ? "Building index…" : "Updating index…", 0);
    const m = this.indexManager;
    m.lastRun = null;
    try {
      const n = await m.rebuild((done, total) => notice.setMessage(`Indexing ${done}/${total} notes…`), opts);
      const r = m.lastRun as IndexManager["lastRun"]; // set by the run; TS still sees the null above
      let msg =
        r && r.mode === "update"
          ? `Index updated: ${r.embedded.toLocaleString()} notes embedded, ${r.removed.toLocaleString()} removed, ${r.unchanged.toLocaleString()} unchanged`
          : `Index built: ${n.toLocaleString()} chunks`;
      if (r && r.failed > 0) msg += ` · ${r.failed.toLocaleString()} notes failed — run “Update search index” again to retry them`;
      new Notice(msg, r && r.failed > 0 ? 15000 : undefined);
    } catch (e) {
      console.error("[Refwright] rebuild failed", e);
      const r = m.lastRun as IndexManager["lastRun"];
      const part = r ? ` (${r.embedded.toLocaleString()} embedded, ${r.removed.toLocaleString()} removed, ${r.failed.toLocaleString()} failed${r.remaining ? `, ${r.remaining.toLocaleString()} not reached` : ""})` : "";
      const left = r && r.remaining > 0 && m.ready ? " The index is incomplete: run “Update search index” again to finish it." : "";
      new Notice(`Index update failed: ${e instanceof Error ? e.message : String(e)}${part}.${left}`, 15000);
    } finally {
      notice.hide();
    }
  }

  // Per-file [@citekey] → in-text label map (CSL). The in-flight promise is cached so
  // concurrent post-processor blocks share one engine build; a failed render is evicted.
  private citeCache = new Map<string, Promise<Record<string, string>>>();
  private pokeEditors = debounce(() => this.app.workspace.updateOptions(), 1000, true);
  /** Reading view keeps rendered paragraphs whose text did not change, so after the cite cache is
   *  dropped (reference edited/deleted, style or settings changed) redraw every open preview. */
  private rerenderReadingViews = debounce(
    () => {
      for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
        if (leaf.view instanceof MarkdownView) leaf.view.previewMode?.rerender(true);
      }
    },
    1000,
    true
  );

  /** Citation style for a note: its `csl` / `citation-style` frontmatter, else the global setting. */
  styleForNote(file: TFile | null): string {
    if (file) {
      const fm = rec(this.app.metadataCache.getFileCache(file)?.frontmatter);
      const s = fm.csl ?? fm["citation-style"];
      if (typeof s === "string" && s.trim()) return s.trim();
    }
    return this.settings.cslStyleId;
  }

  /** Reading view keeps rendered paragraphs whose text didn't change, so a new `csl:` style or
   *  shifted numbering stayed stale until reopen; re-render the note's open views when its labels change. */
  private async refreshCitations(path: string): Promise<void> {
    const old = this.citeCache.get(path);
    this.citeCache.delete(path);
    if (!old) return; // never rendered in reading view
    const [before, after] = await Promise.all([old.catch(() => ({})), this.citeMapFor(path)]);
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    this.app.workspace.updateOptions(); // Live Preview editors pick up the new labels
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === path) view.previewMode.rerender(true);
    }
  }

  /** Whole-note CSL in-text labels for a file (numbered styles need document order). */
  citeMapFor(sourcePath: string): Promise<Record<string, string>> {
    let p = this.citeCache.get(sourcePath);
    if (!p) {
      // One stable promise per cache entry: the editor compares identity to spot a cache drop.
      // A failure stays cached as {} until the note or a reference changes; evicting it here made
      // the editor retry (and re-fetch the style) in a loop.
      p = this.computeCiteMap(sourcePath).catch(() => ({}));
      this.citeCache.set(sourcePath, p);
    }
    return p;
  }

  private async computeCiteMap(sourcePath: string): Promise<Record<string, string>> {
    const file = this.app.vault.getAbstractFileByPath(sourcePath);
    if (!(file instanceof TFile)) return {};
    const styleId = this.styleForNote(file);
    if (!styleId) return {};
    const content = await this.app.vault.cachedRead(file);
    const keys = extractCitekeys(content);
    if (!keys.length) return {};
    const getItem = (k: string) => this.library.getItem(k);
    // Keyed by each bracket's source text: the preview renders whole clusters, as compile does.
    return clusterLabelMap(
      content,
      (k) => !!getItem(k),
      async (clusters) => (await this.citeEngine.renderNote(styleId, keys, getItem, clusters)).clusterText
    );
  }

  /** Replace [@citekey] text nodes with clickable, styled in-text labels in reading view. */
  async renderCitations(root: HTMLElement, sourcePath?: string): Promise<void> {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const targets: Text[] = [];
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.includes("@")) continue;
      if (node.parentElement?.closest("code, pre")) continue; // extractCitekeys skips code too
      targets.push(node as Text);
    }
    if (!targets.length) return;
    const cslMap = sourcePath ? await this.citeMapFor(sourcePath) : null;
    // getItem() is a citekey→path lookup: ask only for the keys this block cites, once each,
    // instead of scanning the whole library per render.
    const items = itemMemo((k) => this.library.getItem(k));
    for (const text of targets) {
      const value = text.nodeValue ?? "";
      const frag = createFragment();
      let last = 0;
      let touched = false;
      const re = citePattern();
      let m: RegExpExecArray | null;
      while ((m = re.exec(value)) !== null) {
        const keys = keysInCite(m[1]);
        // The whole bracket's label (one citeproc cluster: "¹⁻³", "(A, 2020; B, 2021)", locators kept).
        const whole = (cslMap && cslMap[m[0]]) || null;
        const resolved = resolveCluster(keys, (k) => {
          const item = items.get(k);
          return item || whole ? { key: k, item, label: null as string | null } : null;
        });
        if (!resolved) continue; // unknown key, or not a citation (an e-mail in brackets)
        // A superscript citation sits on the word ("text¹"), so drop the space typed before it.
        const sup = /^\s*<sup>/i.test(whole ?? "");
        const before = value.slice(last, m.index);
        if (before) frag.appendChild(document.createTextNode(sup ? before.replace(/[ \t]+$/, "") : before));
        const shown = whole
          ? [{ ...resolved[0], label: whole, tip: resolved.map((r) => (r.item ? citeTooltip(r.item) : "")).filter(Boolean).join("\n") }]
          : resolved.map((r) => ({ ...r, tip: r.item ? citeTooltip(r.item) : "" }));
        shown.forEach(({ key: k, item, label, tip }, i) => {
          if (i) frag.appendChild(document.createTextNode("; "));
          const span = createSpan({ cls: "srag-cite" });
          if (label) setCiteLabel(span, label);
          else span.textContent = item ? inTextLabel(item) : `[@${k}]`;
          if (item) span.onclick = () => void this.openCitekey(k);
          if (tip) setTooltip(span, tip);
          frag.appendChild(span);
        });
        last = m.index + m[0].length;
        touched = true;
      }
      if (!touched) continue;
      if (last < value.length) frag.appendChild(document.createTextNode(value.slice(last)));
      text.replaceWith(frag);
    }
  }

  async openCitekey(citekey: string): Promise<void> {
    const file = this.library.getFile(citekey);
    if (file) await this.app.workspace.getLeaf(false).openFile(file);
  }

  private vocabularyTouched(path: string): void {
    if (this.settings.searchVocabulary && path === normalizePath(this.settings.searchVocabulary)) {
      this.indexManager.invalidateExpander();
    }
  }

  /** "Save latest chat answer as note" — the chat pane owns the history, so open it if needed. */
  private async saveChatAnswer(): Promise<void> {
    // Always activate: a deferred leaf exists but its view is not a ChatView until it loads.
    await this.activateView(VIEW_TYPE_CHAT);
    const view = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0]?.view;
    if (view instanceof ChatView) await view.saveLastAnswer();
    else new Notice("Open the chat pane first");
  }

  /** Write `content` to `path` (create or overwrite) and open it. vault.create/modify register
   *  the file synchronously — adapter.write + getAbstractFileByPath can race the vault index
   *  and return null for a just-created file, silently skipping the open. */
  /** Systematic-review commands show in the palette only while "Systematic review tools" is on. */
  private reviewCommand(checking: boolean, run: () => void): boolean {
    if (this.settings.reviewTools !== true) return false;
    if (!checking) run();
    return true;
  }

  /** `resolved` is not in the typings; only an explicit false means "still parsing". */
  private metadataResolved(): boolean {
    return (this.app.metadataCache as unknown as { resolved?: boolean }).resolved !== false;
  }

  /** Resolves once Obsidian has parsed every note's frontmatter (immediately when it already has). */
  private whenMetadataResolved(): Promise<void> {
    if (this.metadataResolved()) return Promise.resolve();
    const mc = this.app.metadataCache;
    return new Promise<void>((done) => {
      const ref = mc.on("resolved", () => {
        mc.offref(ref);
        done();
      });
      this.registerEvent(ref);
    });
  }

  /** First run of 0.10.1+: keep the tools on for a library that already screens, off otherwise. */
  private async initReviewTools(): Promise<void> {
    if (this.settings.reviewTools !== undefined) return;
    // entries() reads the metadata cache: before it has resolved, a screening library looks empty.
    if (!this.metadataResolved()) {
      await this.whenMetadataResolved();
      if (this.settings.reviewTools !== undefined) return;
    }
    this.settings.reviewTools = this.library
      .entries()
      .some((e) => e.item.include !== undefined || (Array.isArray(e.item.kq) && e.item.kq.length > 0));
    await this.saveSettings();
  }

  /** Write `content` to `rawPath` and open it. A regenerated report overwrites its earlier run;
   *  `keepExisting` (compiled manuscript, library export) refreshes the file in place only while
   *  it still holds exactly what this plugin last wrote there, else writes `name (2).ext`, so a
   *  hand-edited file is never lost. Returns the path written. */
  async writeAndOpen(rawPath: string, content: string, opts: { keepExisting?: boolean } = {}): Promise<string> {
    let path = normalizePath(safeFileName(rawPath)); // basenames come from citekeys / titles
    if (opts.keepExisting) {
      const there = this.app.vault.getAbstractFileByPath(path);
      const current = there instanceof TFile ? textHash(await this.app.vault.read(there)) : null;
      const target = keepExistingTarget(
        path,
        (p) => !!this.app.vault.getAbstractFileByPath(p),
        current,
        this.settings.exportHashes[path]
      );
      if (target.overwrite) new Notice(`Updated ${path}`);
      else if (there) new Notice(`Saved ${target.path} (existing file was edited, kept it)`);
      path = target.path;
    }
    const existing = this.app.vault.getAbstractFileByPath(path);
    let file: TFile;
    if (existing instanceof TFile) {
      await this.app.vault.modify(existing, content);
      file = existing;
    } else {
      file = await this.app.vault.create(path, content);
    }
    if (opts.keepExisting) {
      // Fresh object every time: the default settings' `{}` is shared and must never be mutated.
      const next = { ...this.settings.exportHashes };
      delete next[path];
      next[path] = textHash(content);
      for (const old of Object.keys(next).slice(0, -50)) delete next[old];
      this.settings.exportHashes = next;
      await this.saveSettings();
    }
    await this.app.workspace.getLeaf(true).openFile(file);
    return path;
  }

  /** The active note if it is a reference note (has a `citekey`), else null (with a notice). */
  activeRef(): { file: TFile; fm: Record<string, unknown> } | null {
    const file = this.app.workspace.getActiveFile();
    const fm = file ? (this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown>) : undefined;
    if (!file || !fm || !fm.citekey) {
      new Notice("Open a reference note");
      return null;
    }
    return { file, fm };
  }

  /** Open a URL externally — http(s) only, so frontmatter can't smuggle javascript:/file: schemes. */
  safeOpenExternal(url: string): void {
    if (!/^https?:\/\//i.test(url)) {
      new Notice("Blocked non-HTTP(s) URL");
      return;
    }
    if (typeof window !== "undefined" && window.open) window.open(url, "_blank");
    else new Notice(url); // no window.open (e.g. mobile) — show the URL
  }

  openReferenceOnline(): void {
    const r = this.activeRef();
    if (!r) return;
    const fm = r.fm;
    const doi = str(fm.DOI);
    const pmid = text(fm.PMID);
    const url = doi
      ? `https://doi.org/${doi}`
      : pmid
      ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`
      : str(fm.oa_url) || str(fm.URL);
    if (!url) {
      new Notice("No DOI / PMID / URL on this note");
      return;
    }
    this.safeOpenExternal(url);
  }

  async activateView(type: string): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(type)[0] ?? null;
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type, active: true });
    }
    await workspace.revealLeaf(leaf);
  }
}
