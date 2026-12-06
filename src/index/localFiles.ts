import { nodeRequire, type CryptoModuleLike, type FsPromisesLike, type OsModuleLike, type PathModuleLike } from "../util/nodeTypes";

/** Minimal file interface the vault's `DataAdapter` already satisfies structurally
 *  (exists/mkdir/read/write/readBinary/writeBinary/remove/rename), so `IndexManager` can
 *  point at either it or `NodeFileIO` without a branch at every call site. */
export interface FileIO {
  exists(path: string): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  /** Append text to an existing file (docs.json is written in pieces, never as one string). */
  append(path: string, data: string): Promise<void>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  /** Append bytes to an existing file. Optional: the vault adapter only has it from Obsidian 1.12.3
   *  (our minimum is 1.11.4), so callers fall back to one `writeBinary` when it is missing. */
  appendBinary?(path: string, data: ArrayBuffer): Promise<void>;
  /** Paths (as `dir/name`) of the files directly inside `dir`. */
  list(dir: string): Promise<{ files: string[] }>;
  remove(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

/** Every index file name: `<kind>[-<gen>[-<part>]].<ext>[.tmp]` — groups: 1 kind, 3 generation, 4 doc part. */
export const INDEX_FILE_RE = /^(docs|vectors|meta|orama)(-([a-z0-9]+))?(?:-(\d+))?\.(json|f32)(\.tmp)?$/;

/** Which index files a persist may delete once its own generation is committed. The folder can be
 *  shared by two synced computers, each writing its own generations: a generation is removed only when
 *  this process wrote or loaded it (`own`, already superseded by the committed one), plus files from
 *  before generations existed (`docs.json`, `vectors.f32`, `orama.json`, their `.tmp` stages). A
 *  generation nobody here knows is another computer's live index, so it is left alone. */
export function staleIndexFiles(names: string[], keep: Set<string>, own: Set<string>): string[] {
  return names.filter((name) => {
    const m = INDEX_FILE_RE.exec(name);
    if (!m || keep.has(name)) return false;
    // meta.json.tmp may be another computer's commit in flight, and a restore promotes a leftover one.
    if (name === "meta.json.tmp") return false;
    return m[3] === undefined || own.has(m[3]);
  });
}

/** Load Node built-ins only when called, exactly like `mcp/http.ts`'s `loadDesktopNode`
 *  (a top-level `require` would still get bundled into main.js and break on mobile). */
function loadNode(): {
  fs: FsPromisesLike;
  crypto: CryptoModuleLike;
  os: OsModuleLike;
  pathApi: PathModuleLike;
} {
  return {
    fs: nodeRequire<FsPromisesLike>("node:fs/promises"),
    crypto: nodeRequire<CryptoModuleLike>("node:crypto"),
    os: nodeRequire<OsModuleLike>("node:os"),
    pathApi: nodeRequire<PathModuleLike>("node:path"),
  };
}

/** `fs.readFile` ceiling is 2 GiB; stay under it, and read bigger files in pieces of this size. */
const READ_FILE_LIMIT = 1.9e9;
const READ_PIECE = 256 * 1024 * 1024;

/** `FileIO` over `fs.promises`, absolute paths — the index-outside-the-vault location.
 *  Construct only behind `Platform.isDesktopApp`. */
export class NodeFileIO implements FileIO {
  private fs = loadNode().fs;
  /** Files above this many bytes are read in pieces (a field so a test can shrink it). */
  readLimit = READ_FILE_LIMIT;
  readPiece = READ_PIECE;

  async exists(path: string): Promise<boolean> {
    try {
      await this.fs.access(path);
      return true;
    } catch {
      return false;
    }
  }
  async mkdir(path: string): Promise<void> {
    await this.fs.mkdir(path, { recursive: true });
  }
  read(path: string): Promise<string> {
    return this.fs.readFile(path, "utf8");
  }
  async write(path: string, data: string): Promise<void> {
    await this.fs.writeFile(path, data, "utf8");
  }
  async append(path: string, data: string): Promise<void> {
    await this.fs.writeFile(path, data, { flag: "a" });
  }
  async readBinary(path: string): Promise<ArrayBuffer> {
    // readFile fails past 2 GiB (a 212k x 1536 vector file is 1.3 GB and growing): read in pieces.
    const size = (await this.fs.stat(path)).size;
    if (size > this.readLimit) {
      const out = new Uint8Array(size);
      const fh = await this.fs.open(path, "r");
      try {
        for (let at = 0; at < size; ) {
          const { bytesRead } = await fh.read(out, at, Math.min(this.readPiece, size - at), at);
          if (bytesRead <= 0) throw new Error(`${path} ended early (${at} of ${size} bytes)`);
          at += bytesRead;
        }
      } finally {
        await fh.close();
      }
      return out.buffer;
    }
    const buf = await this.fs.readFile(path);
    // A Buffer that owns its whole ArrayBuffer hands it over; copying would hold the file twice.
    if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength) return buf.buffer;
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    await this.fs.writeFile(path, Buffer.from(data));
  }
  async appendBinary(path: string, data: ArrayBuffer): Promise<void> {
    await this.fs.writeFile(path, Buffer.from(data), { flag: "a" });
  }
  async list(dir: string): Promise<{ files: string[] }> {
    const entries = await this.fs.readdir(dir, { withFileTypes: true });
    return { files: entries.filter((e) => e.isFile()).map((e) => `${dir}/${e.name}`) };
  }
  async remove(path: string): Promise<void> {
    await this.fs.unlink(path);
  }
  async rename(from: string, to: string): Promise<void> {
    await this.fs.rename(from, to);
  }
}

/** Local app-data root for the given platform/env/home — pure, so it's unit-testable without
 *  touching the real OS. Not the OS *cache* folder: cleaners and the OS empty `~/Library/Caches`
 *  and `~/.cache` at will, and a 0.5 GB index then silently vanished (rebuild + embedding cost).
 *  macOS: `~/Library/Application Support`. Windows: `%LOCALAPPDATA%` (fallback `~/AppData/Local`).
 *  Else: `$XDG_DATA_HOME` or `~/.local/share`. */
export function cacheRoot(platform: string, env: Record<string, string | undefined>, home: string): string {
  if (platform === "darwin") return `${home}/Library/Application Support`;
  if (platform === "win32") return env.LOCALAPPDATA || `${home}/AppData/Local`;
  return env.XDG_DATA_HOME || `${home}/.local/share`;
}

/** Where 0.7.x–0.8.x kept the index (the OS cache folder), for a one-time move. */
export function legacyCacheRoot(platform: string, env: Record<string, string | undefined>, home: string): string {
  if (platform === "darwin") return `${home}/Library/Caches`;
  if (platform === "win32") return env.LOCALAPPDATA || `${home}/AppData/Local`;
  return env.XDG_CACHE_HOME || `${home}/.cache`;
}

/** `<OS cache>/academic-paper-citation-manager/<key>/index` for a vault, where `key` is the
 *  first 24 hex chars of sha256(vault realpath, NFC-normalized) — the same formula
 *  `mcp/http.ts` uses for its discovery-file key (duplicated here rather than shared: two
 *  lines, different module). Resolves the vault's realpath itself (desktop-only). */
export async function localIndexDir(vaultBasePath: string): Promise<string> {
  const { fs, crypto, os, pathApi } = loadNode();
  // NFC on purpose: a sync client can hand back the same folder in NFD, and one vault must keep one
  // index. Two Linux folders that differ only in normalization therefore share a cache folder; the
  // owner accepted that over re-indexing every non-ASCII vault (the MCP bridge tells them apart by inode).
  const real = (await fs.realpath(vaultBasePath)).normalize("NFC");
  const key = crypto.createHash("sha256").update(real).digest("hex").slice(0, 24);
  const at = (root: string) => pathApi.join(root, "academic-paper-citation-manager", key);
  const dir = at(cacheRoot(process.platform, process.env, os.homedir()));
  const legacy = at(legacyCacheRoot(process.platform, process.env, os.homedir()));
  // Move an index left in the old cache location (same path on Windows: nothing to do).
  if (legacy !== dir) {
    const exists = (p: string) => fs.stat(p).then(() => true, () => false);
    if ((await exists(legacy)) && !(await exists(dir))) {
      await fs.mkdir(pathApi.dirname(dir), { recursive: true });
      await fs.rename(legacy, dir).catch(() => undefined);
    }
  }
  return pathApi.join(dir, "index");
}
