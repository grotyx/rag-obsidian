import { Chunk } from "./chunker";
import { TextDoc, TextIndex } from "./textIndex";

/** Bump on any index schema change (or the on-disk persistence format): an index written
 *  under an older number cannot be restored into the new schema, so `IndexManager.restore`
 *  drops it and asks for a rebuild.
 *  Schema 4: stopped persisting the whole Orama DB (`@orama/plugin-data-persistence`, which
 *  wrote every vector twice as JSON text) in favor of `docs.json` (documents, no embedding
 *  field) + `vectors.f32` (one packed Float32Array) — see `serialize`/`load`. */
export const INDEX_SCHEMA = 4;

export interface StoredMeta {
  modelId: string;
  dim: number;
  chunkIds: Record<string, string[]>;
  count: number;
  /** note path → citekey (optional: absent in pre-0.3.1 metas). */
  paths?: Record<string, string>;
  /** note path → hash of its embedded chunk text (optional: absent in pre-0.4.1 metas). */
  hashes?: Record<string, string>;
  /** `INDEX_SCHEMA` this index was written under (absent = 1, the pre-facet schema). */
  schema?: number;
  /** Generation id of the `docs-<gen>.json` / `vectors-<gen>.f32` pair this meta commits (absent =
   *  legacy plain `docs.json` / `vectors.f32`). The meta write is the single commit point of a persist. */
  gen?: string;
  /** Number of document files of this generation (absent = 1). File 0 is `docs-<gen>.json`, file n is
   *  `docs-<gen>-<n>.json`; each is a standalone JSON array, so restore never holds one giant string. */
  docParts?: number;
  /** Endpoint fingerprint (origin + model, never a key) the vectors came from; absent in older metas. */
  endpoint?: string;
  /** note path → file mtime (ms) when its chunks were embedded; a newer file on disk is stale (absent in older metas). */
  mtimes?: Record<string, number>;
  /** False when the run that wrote this stopped early or left notes unembedded (absent = complete). */
  complete?: boolean;
}

export interface SearchHit {
  id: string;
  citekey: string;
  title: string;
  section: string;
  year: number;
  text: string;
  score: number;
  /** View onto this hit's row of the vector bank (no copy). Internal use (MMR) only. */
  vector?: Float32Array;
}

export interface SearchFilters {
  yearFrom?: number;
  yearTo?: number;
  /** A hit must carry **every** tag (AND). Matched exactly, so pass the tags as written. */
  tags?: string[];
  /** Author family name; matched exactly against the lowercased names on the chunk. */
  author?: string;
  /** Only references screened `include: include`. Decided per reference at search time (frontmatter), not stored per chunk. */
  included?: boolean;
  /** Screening `design` must equal one of these (case-insensitive). */
  design?: string[];
  /** Drop references whose frontmatter says `retracted: true`. */
  excludeRetracted?: boolean;
}

/** True when a filter needs the reference's frontmatter (not the index rows). */
export function needsReference(f: SearchFilters): boolean {
  return !!(f.included || f.design?.length || f.excludeRetracted);
}

/** The reference-level part of a filter set, applied to one note's frontmatter. */
export function referenceAllowed(f: SearchFilters, fm: Record<string, unknown> | null): boolean {
  const retracted = fm?.retracted === true || fm?.retracted === "true";
  if (f.excludeRetracted && retracted) return false;
  if (f.included && fm?.include !== "include") return false;
  if (f.design?.length) {
    const d = typeof fm?.design === "string" ? fm.design.trim().toLowerCase() : "";
    if (!f.design.some((v) => v.trim().toLowerCase() === d)) return false;
  }
  return true;
}

/** One-line, human-readable summary of a filter set, e.g. "2022–2025 · tag: endoscopy ·
 *  author: kim". Empty string when nothing is filtered, so callers can test it as a flag. */
export function describeFilters(f: SearchFilters): string {
  const parts: string[] = [];
  if (f.yearFrom || f.yearTo) parts.push(`${f.yearFrom ?? ""}–${f.yearTo ?? ""}`);
  if (f.tags?.length) parts.push(`${f.tags.length > 1 ? "tags" : "tag"}: ${f.tags.join(" + ")}`);
  if (f.author) parts.push(`author: ${f.author}`);
  if (f.included) parts.push("included only");
  if (f.design?.length) parts.push(`design: ${f.design.join(" / ")}`);
  if (f.excludeRetracted === false) parts.push("retracted included"); // excluding is the default: not worth a label on every answer
  return parts.join(" · ");
}

/** Text hits kept (every match is scored; past this rank the normalized BM25 share is small). */
const TEXT_LIMIT = 2000;

/** Size (chars) of one piece of the streamed docs.json. */
const PART_CHARS = 4_000_000;

/** File name of document part `i` of a generation: `docs-<gen>.json`, then `docs-<gen>-<i>.json`
 *  (no `gen` = the pre-generation `docs.json`). */
export function docPartName(gen: string | undefined, i: number): string {
  return gen ? `docs-${gen}${i ? `-${i}` : ""}.json` : "docs.json";
}

/** Largest document file (chars) a persist writes; V8 caps one string near 512 MiB, so the whole
 *  `docs` array must never be one string at ~375k chunks. */
export const DOC_PART_CHARS = 64_000_000;

/** Bank size (bytes) above which it grows by 5% steps instead of ×1.5. */
const BIG_BANK_BYTES = 64 * 1024 * 1024;

/** Largest packed slice of the vector bank handed to the writer at once (bytes). */
export const VECTOR_SLICE_BYTES = 64 * 1024 * 1024;

function unit(v: ArrayLike<number>, out: Float32Array, at: number): void {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) out[at + i] = v[i] / n;
}

/** `TextIndex` (BM25 + facets/filters, typed arrays) for the text arm; embeddings live in one packed
 *  Float32Array we scan ourselves. Row `r` addresses both. */
export class VectorStore {
  /** Gated fusion (default): measured on a 96-question held-out set it beat Orama's own hybrid
   *  formula (English nDCG@10 0.63 vs 0.55 with expansion). `false` reproduces Orama exactly — kept for the parity test. */
  gatedFusion = true;
  /** Size of the vector arm's top slice (500; tests shrink it). */
  vectorArm = 500;
  private ti: TextIndex | null = null;
  /** Row-major, L2-normalized (dot = cosine): rows `0 … baseRows-1` live in `bank` — the buffer a restore
   *  read, never copied or grown — and every later row in `tail`, which grows ×1.5 (5% past 64 MB). A
   *  restored 1.3 GB bank therefore never has to be copied just to make room for one new paper. */
  private bank = new Float32Array(0);
  private tail = new Float32Array(0);
  private baseRows = 0;
  private rowOf = new Map<string, number>();
  private idAt: (string | null)[] = [];
  /** Rows whose text postings are gone (reusable) / not yet gone (see `TextIndex.epoch`). */
  private free: number[] = [];
  private pending: number[] = [];
  private seenEpoch = 0;
  dim = 0;
  modelId = "";
  /** Where the vectors came from (see `IndexManager.endpointId`); "" = unknown (older index). */
  endpoint = "";
  chunkIds: Record<string, string[]> = {};
  /** note path → citekey, so deletes/renames can resolve chunks even when filename ≠ citekey. */
  paths: Record<string, string> = {};
  /** Reverse of `paths` (citekey → note paths), built on first use: a bulk update asks once per note. */
  private byKey: Map<string, Set<string>> | null = null;
  /** note path → chunk-text hash, so a frontmatter-only write doesn't re-embed the note. */
  hashes: Record<string, string> = {};
  /** note path → mtime of the file when it was embedded (0/absent = unknown, e.g. a pre-0.11.5 index). */
  mtimes: Record<string, number> = {};
  /** False once a run stopped early or left notes unembedded: the index answers, but not for the whole library. */
  complete = true;

  get ready(): boolean {
    return this.ti !== null;
  }

  /** Floats the vector bank can hold (tests watch it to see that an edit did not reallocate it). */
  get bankCapacity(): number {
    return this.bank.length + this.tail.length;
  }

  /** Drop everything; store becomes not-ready until the next init/load. */
  reset(): void {
    this.ti = null;
    this.clearBank();
    this.byKey = null;
    this.dim = 0;
    this.modelId = "";
    this.endpoint = "";
    this.chunkIds = {};
    this.paths = {};
    this.hashes = {};
    this.mtimes = {};
    this.complete = true;
  }

  private clearBank(): void {
    this.bank = new Float32Array(0);
    this.tail = new Float32Array(0);
    this.baseRows = 0;
    this.rowOf = new Map();
    this.idAt = [];
    this.free = [];
    this.pending = [];
  }

  /** Freed rows become reusable once a compaction has dropped their stale text postings. */
  private syncFree(): void {
    if (!this.ti || this.ti.epoch === this.seenEpoch) return;
    for (const r of this.pending) this.free.push(r);
    this.pending = [];
    this.seenEpoch = this.ti.epoch;
  }

  private takeRow(id: string): number {
    let row = this.rowOf.get(id);
    if (row === undefined) {
      this.syncFree();
      row = this.free.pop();
      // Full (a restored bank is sized exactly): rather than grow the tail, take back a row freed a
      // moment ago. Its vector slot is free at once; only its stale text postings are not, and
      // `TextIndex.add` compacts them away on the row's re-add.
      if (row === undefined && (this.idAt.length + 1) * this.dim > this.bank.length + this.tail.length) row = this.pending.pop();
      if (row === undefined) {
        row = this.idAt.length;
        this.idAt.push(null);
        const need = (row + 1 - this.baseRows) * this.dim;
        if (need > this.tail.length) {
          const have = this.tail.length;
          // Past ~64 MB, ×1.5 would be a 600 MB step: grow by 5% (min 1024 rows).
          const next = have * 4 > BIG_BANK_BYTES ? have + Math.max(1024 * this.dim, Math.ceil(have * 0.05)) : Math.ceil(have * 1.5);
          const grown = new Float32Array(Math.max(need, next));
          grown.set(this.tail);
          this.tail = grown;
        }
      }
      this.rowOf.set(id, row);
      this.idAt[row] = id;
    }
    return row;
  }

  private freeRow(id: string): void {
    const row = this.rowOf.get(id);
    if (row === undefined) return;
    this.syncFree();
    this.rowOf.delete(id);
    this.idAt[row] = null;
    this.pending.push(row);
  }

  /** The array holding a row's vector and where it starts there. */
  private slot(row: number): [Float32Array, number] {
    return row < this.baseRows ? [this.bank, row * this.dim] : [this.tail, (row - this.baseRows) * this.dim];
  }

  private vectorOf(row: number): Float32Array {
    const [arr, at] = this.slot(row);
    return arr.subarray(at, at + this.dim);
  }

  /** Create a fresh DB for a given vector dimension + model id. Clears content. */
  init(dim: number, modelId: string, endpoint = ""): void {
    this.dim = dim;
    this.modelId = modelId;
    this.endpoint = endpoint;
    this.chunkIds = {};
    this.paths = {};
    this.byKey = null;
    this.hashes = {};
    this.mtimes = {};
    this.complete = true;
    this.clearBank();
    this.ti = new TextIndex();
    this.seenEpoch = 0;
  }

  async addChunks(chunks: Chunk[], vectors: number[][]): Promise<void> {
    const ti = this.ti;
    if (!ti) throw new Error("store not initialized");
    for (const v of vectors.slice(0, chunks.length)) {
      if (v?.length !== this.dim) throw new Error(`Vector dim ${v?.length} ≠ index dim ${this.dim}.`);
    }
    // stale ids (e.g. meta/DB desync) are replaced: free the old row, take a clean one
    for (const c of chunks) {
      const old = this.rowOf.get(c.id);
      if (old !== undefined) {
        ti.remove(old);
        this.freeRow(c.id);
      }
    }
    chunks.forEach((c, i) => {
      const row = this.takeRow(c.id); // may reallocate the bank, so take the row first
      const [arr, at] = this.slot(row);
      unit(vectors[i], arr, at);
      ti.add(row, {
        id: c.id,
        citekey: c.citekey,
        title: c.title,
        section: c.section,
        year: c.year,
        tags: c.tags,
        author: c.authors,
        text: c.text,
      });
    });
    for (const c of chunks) {
      if (!this.chunkIds[c.citekey]) this.chunkIds[c.citekey] = [];
      if (!this.chunkIds[c.citekey].includes(c.id)) this.chunkIds[c.citekey].push(c.id);
    }
  }

  async removeCitekey(citekey: string): Promise<void> {
    const ti = this.ti;
    if (!ti) return;
    for (const id of this.chunkIds[citekey] ?? []) {
      const row = this.rowOf.get(id);
      if (row !== undefined) ti.remove(row);
      this.freeRow(id);
    }
    delete this.chunkIds[citekey];
    for (const p of this.pathsOf(citekey)) {
      delete this.paths[p];
      delete this.hashes[p];
      delete this.mtimes[p];
    }
    this.byKey?.delete(citekey);
  }

  /** Citekeys with chunks in the index. */
  citekeys(): string[] {
    return Object.keys(this.chunkIds);
  }

  /** Note paths currently holding this citekey's chunks (empty for a key the index has never seen). */
  pathsOf(citekey: string): string[] {
    if (!this.byKey) {
      this.byKey = new Map();
      for (const [p, ck] of Object.entries(this.paths)) {
        const set = this.byKey.get(ck);
        if (set) set.add(p);
        else this.byKey.set(ck, new Set([p]));
      }
    }
    return [...(this.byKey.get(citekey) ?? [])];
  }

  /** Record which note path holds a citekey's chunks (and the hash of the text embedded). */
  setPath(path: string, citekey: string, hash?: string, mtime?: number): void {
    const prev = this.paths[path];
    if (prev !== citekey) this.byKey?.get(prev)?.delete(path);
    this.paths[path] = citekey;
    if (this.byKey) {
      const set = this.byKey.get(citekey);
      if (set) set.add(path);
      else this.byKey.set(citekey, new Set([path]));
    }
    if (hash) this.hashes[path] = hash;
    if (mtime) this.mtimes[path] = mtime;
  }

  /** Re-key a tracked note path (rename/move) with its hash; false when `from` owns no chunks. */
  movePath(from: string, to: string): boolean {
    const ck = this.paths[from];
    if (!ck) return false;
    delete this.paths[from];
    this.paths[to] = ck;
    this.byKey?.get(ck)?.delete(from);
    this.byKey?.get(ck)?.add(to);
    if (this.hashes[from]) this.hashes[to] = this.hashes[from];
    delete this.hashes[from];
    if (this.mtimes[from]) this.mtimes[to] = this.mtimes[from];
    delete this.mtimes[from];
    return true;
  }

  citekeyForPath(path: string): string | undefined {
    return this.paths[path];
  }

  hashForPath(path: string): string | undefined {
    return this.hashes[path];
  }

  /** mtime of the note when its chunks were embedded; undefined when unknown. */
  mtimeForPath(path: string): number | undefined {
    return this.mtimes[path];
  }

  async search(
    queryVec: number[],
    term: string,
    k: number,
    filters: SearchFilters = {},
    /** Reference-level filters (included / design / retracted) already decided per citekey: only these
     *  references' rows are scored, before either arm truncates, so a rare eligible paper is not
     *  crowded out of the candidate slice by ineligible ones. */
    allowedCitekeys?: ReadonlySet<string>
  ): Promise<SearchHit[]> {
    const ti = this.ti;
    if (!ti) throw new Error("Index not built yet — run “Update search index”.");
    if (queryVec.length !== this.dim) {
      throw new Error(`Query dim ${queryVec.length} ≠ index dim ${this.dim}. Run “Update search index”.`);
    }
    let allowed = ti.allowedRows(filters);
    if (allowedCitekeys) {
      const byRef = new Uint8Array(this.idAt.length);
      for (const ck of allowedCitekeys) for (const id of this.chunkIds[ck] ?? []) byRef[this.rowOf.get(id) ?? -1] = 1;
      if (allowed) for (let r = 0; r < byRef.length; r++) if (!allowed[r]) byRef[r] = 0;
      allowed = byRef;
    }
    // Text arm: BM25 (a boost, not a filter, on tagged passages), top score → 1.
    const textHits = ti.search(term, allowed, TEXT_LIMIT);
    const merged = new Map<number, number>();
    const maxText = textHits.length ? textHits[0].score : 0;
    if (maxText > 0) for (const h of textHits) merged.set(h.row, (0.5 * h.score) / maxText);
    // Vector arm: cosine vs every live row (inside the filter), > 0 only, top this.vectorArm, top → 1.
    const q = new Float32Array(this.dim);
    unit(queryVec, q, 0);
    const dim = this.dim;
    const base = this.baseRows;
    // Orama's hybrid gives *every* text hit its vector score too (its vector arm returns all docs
    // above `similarity: 0`), so score every row once and look scores up for text hits — keeping
    // only a top slice of the vector arm dropped that half for text-only hits and reordered results.
    const sim = new Float32Array(this.idAt.length);
    let maxVec = 0;
    let cand: { row: number; s: number }[] = [];
    let cut = 0;
    for (let row = 0; row < this.idAt.length; row++) {
      if (this.idAt[row] === null || (allowed && !allowed[row])) continue;
      let sc = 0;
      const arr = row < base ? this.bank : this.tail;
      for (let j = 0, o = (row < base ? row : row - base) * dim; j < dim; j++) sc += q[j] * arr[o + j];
      sim[row] = sc;
      if (sc > maxVec) maxVec = sc;
      if (sc <= cut) continue;
      cand.push({ row, s: sc });
      if (cand.length >= this.vectorArm * 2) {
        cand.sort((x, y) => y.s - x.s);
        cand = cand.slice(0, this.vectorArm);
        cut = Math.max(cut, cand[this.vectorArm - 1].s);
      }
    }
    cand.sort((x, y) => y.s - x.s);
    cand = cand.slice(0, this.vectorArm);
    if (maxVec > 0) {
      // `gated`: only passages in the vector arm's top slice get its share — a keyword-only match the
      // embedding ranks far down is not lifted by a vector score it barely has.
      const near = this.gatedFusion ? new Set(cand.map((c) => c.row)) : null;
      for (const row of merged.keys()) {
        if (near && !near.has(row)) continue;
        const sc = sim[row];
        if (sc > 0) merged.set(row, (merged.get(row) ?? 0) + (0.5 * sc) / maxVec);
      }
      for (const c of cand) if (!merged.has(c.row)) merged.set(c.row, (0.5 * c.s) / maxVec);
    }
    const top = [...merged].sort((x, y) => y[1] - x[1]).slice(0, k);
    const out: SearchHit[] = [];
    for (const [row, score] of top) {
      const d = ti.doc(row);
      if (!d) continue;
      out.push({
        id: d.id,
        citekey: d.citekey,
        title: d.title,
        section: d.section,
        year: Number(d.year) || 0,
        text: d.text,
        score,
        vector: this.vectorOf(row),
      });
    }
    return out;
  }

  get count(): number {
    return Object.values(this.chunkIds).reduce((a, b) => a + b.length, 0);
  }

  /** Join of `serializeStream()` — one big string and one big buffer; the writer should prefer the stream. */
  async serialize(): Promise<{ docs: string; vectors: ArrayBuffer; meta: StoredMeta }> {
    const { parts, vectorSlices, meta } = await this.serializeStream();
    const [vectors] = [...vectorSlices(Infinity)];
    return { docs: [...parts].join(""), vectors, meta };
  }

  /** Merge the text index's recent adds into its typed arrays and drop dead bytes (cheap to call often). */
  flush(): void {
    this.ti?.compact();
    this.syncFree();
  }

  /** Documents (without their embedding — `parts`) + every embedding in the same order
   *  (`vectorSlices`), instead of persisting the whole Orama DB (which wrote each vector twice, as
   *  JSON text). Order follows `this.chunkIds`. `parts` yields ≤ ~`PART_CHARS` strings whose
   *  concatenation is docs.json, so it is never one 150 MB+ string; `vectorSlices(maxBytes)` packs the
   *  bank into consecutive ≤ `maxBytes` buffers (concatenation = vectors.f32), so the full 1+ GB copy
   *  never exists. Both read live store state: consume them inside the manager's serialized job. */
  async serializeStream(): Promise<{
    parts: Generator<string>;
    /** The same rows as `parts`, cut into standalone JSON arrays of ≤ ~`maxChars` each (≥1, `[]` when empty). */
    docParts: (maxChars?: number) => Generator<string>;
    vectorSlices: (maxBytes?: number) => Generator<ArrayBuffer>;
    meta: StoredMeta;
  }> {
    const ti = this.ti;
    if (!ti) throw new Error("store not initialized");
    const ids: string[] = [];
    for (const arr of Object.values(this.chunkIds)) ids.push(...arr);
    const dim = this.dim;
    const rows = new Int32Array(ids.length);
    ids.forEach((id, i) => {
      const row = this.rowOf.get(id);
      if (row === undefined || !ti.has(row)) throw new Error(`index/meta desync — rebuild required (missing doc ${id})`);
      rows[i] = row;
    });
    const vectorOf = (row: number) => this.vectorOf(row);
    function* vectorSlices(maxBytes = VECTOR_SLICE_BYTES): Generator<ArrayBuffer> {
      const per = Math.max(1, Math.floor(maxBytes / (Math.max(dim, 1) * 4)));
      // do-while: an empty store still yields one (empty) buffer, so the file gets created
      let from = 0;
      do {
        const to = Math.min(rows.length, from + per);
        const out = new Float32Array((to - from) * dim);
        for (let i = from; i < to; i++) out.set(vectorOf(rows[i]), (i - from) * dim);
        yield out.buffer;
        from = to;
      } while (from < rows.length);
    }
    const index: TextIndex = ti;
    function* parts(): Generator<string> {
      let out = "[";
      let first = true;
      for (const row of rows) {
        const doc = index.doc(row);
        if (!doc) throw new Error("index/meta desync — rebuild required");
        out +=
          (first ? "" : ",") +
          JSON.stringify({
            id: doc.id,
            citekey: doc.citekey,
            title: doc.title,
            section: doc.section,
            year: doc.year,
            tags: doc.tags,
            author: doc.author,
            text: doc.text,
          });
        first = false;
        if (out.length >= PART_CHARS) {
          yield out;
          out = "";
        }
      }
      yield out + "]";
    }
    function* docParts(maxChars = DOC_PART_CHARS): Generator<string> {
      let rowsJson: string[] = [];
      let size = 0;
      for (const row of rows) {
        const doc = index.doc(row);
        if (!doc) throw new Error("index/meta desync — rebuild required");
        const j = JSON.stringify({
          id: doc.id,
          citekey: doc.citekey,
          title: doc.title,
          section: doc.section,
          year: doc.year,
          tags: doc.tags,
          author: doc.author,
          text: doc.text,
        });
        rowsJson.push(j);
        size += j.length + 1;
        if (size >= maxChars) {
          yield "[" + rowsJson.join(",") + "]";
          rowsJson = [];
          size = 0;
        }
      }
      if (rowsJson.length || rows.length === 0) yield "[" + rowsJson.join(",") + "]";
    }
    const meta: StoredMeta = {
      modelId: this.modelId,
      dim: this.dim,
      chunkIds: this.chunkIds,
      count: this.count,
      paths: this.paths,
      hashes: this.hashes,
      mtimes: this.mtimes,
      complete: this.complete,
      schema: INDEX_SCHEMA,
      endpoint: this.endpoint,
    };
    return { parts: parts(), docParts, vectorSlices, meta };
  }

  /** `docsJson` is one JSON array, or the standalone JSON arrays of a multi-file index in order (one is
   *  parsed at a time, so the peak string is one part). */
  async load(docsJson: string | AsyncIterable<string>, vectors: ArrayBuffer, meta: StoredMeta): Promise<void> {
    // Built from scratch: any failure (bad shape, count mismatch — docs/vectors/meta are written
    // separately, so a crash can desync them) leaves the store empty / not ready, never partial.
    this.reset();
    try {
      const lists = Object.values(meta.chunkIds || {});
      if (!lists.every((l) => Array.isArray(l))) throw new Error("index meta is malformed — rebuild required");
      const tracked = lists.reduce((a, b) => a + b.length, 0);
      if (!Number.isInteger(meta.dim) || meta.dim < 1) throw new Error("index meta has a bad dimension — rebuild required");
      const expectedBytes = tracked * meta.dim * 4;
      if (vectors.byteLength !== expectedBytes) {
        throw new Error(
          `index/meta desync (vectors ${vectors.byteLength} bytes vs ${expectedBytes} expected) — rebuild required`
        );
      }
      // The ids meta says the shards hold: a same-count shard with other ids would address the wrong rows.
      const expected = new Set<string>();
      for (const l of lists) for (const id of l) expected.add(id);
      if (expected.size !== tracked) throw new Error("index meta repeats a chunk id — rebuild required");
      this.init(meta.dim, meta.modelId, meta.endpoint ?? "");
      // Staged: the store is not ready (searchable) until every shard is read and checked, so a
      // search during a slow restore never sees half the rows. `ready` flips at the very end.
      const ti = this.ti as TextIndex;
      this.ti = null;
      // The loaded buffer is the bank (normalized in place): a second 1.3 GB array would double the peak.
      const view = new Float32Array(vectors);
      this.bank = view;
      this.baseRows = tracked;
      // Each part's rows are indexed as soon as it is parsed, so only one part's objects are alive.
      let i = 0;
      for await (const part of typeof docsJson === "string" ? [docsJson] : docsJson) {
        const rows: unknown = JSON.parse(part);
        if (!Array.isArray(rows)) throw new Error("index document part is not an array — rebuild required");
        for (const d of rows as unknown[]) {
          if (!isTextDoc(d)) throw new Error(`index document ${i} is malformed — rebuild required`);
          if (i >= tracked || this.rowOf.has(d.id)) {
            throw new Error(`index/meta desync (more or repeated docs than the ${tracked} tracked) — rebuild required`);
          }
          if (!expected.has(d.id)) throw new Error(`index/meta desync (document ${i} is not one meta tracks) — rebuild required`);
          const o = i * meta.dim;
          unit(view.subarray(o, o + meta.dim), view, o);
          this.rowOf.set(d.id, i);
          this.idAt.push(d.id);
          ti.add(i, d);
          i++;
        }
      }
      if (i !== tracked) throw new Error(`index/meta desync (${i} docs vs ${tracked} tracked) — rebuild required`);
      ti.compact();
      this.seenEpoch = ti.epoch;
      this.ti = ti;
      this.chunkIds = meta.chunkIds || {};
      this.paths = meta.paths || {};
      this.byKey = null;
      this.hashes = meta.hashes || {};
      this.mtimes = meta.mtimes || {};
      this.complete = meta.complete !== false;
    } catch (e) {
      this.reset();
      throw e;
    }
  }
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** A persisted document row has the shape `TextIndex.add` reads; anything else is a corrupt shard. */
function isTextDoc(d: unknown): d is TextDoc {
  const r = d as Record<string, unknown> | null;
  return (
    !!r && typeof r === "object" &&
    typeof r.id === "string" && typeof r.citekey === "string" && typeof r.title === "string" &&
    typeof r.section === "string" && typeof r.text === "string" &&
    (typeof r.year === "number" || typeof r.year === "string") &&
    isStrings(r.tags) && isStrings(r.author)
  );
}
