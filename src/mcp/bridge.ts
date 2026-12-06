/* global Buffer, process -- standalone bridge runs in Node.js */
import type {
  CryptoModuleLike,
  FsSyncLike,
  HttpModuleLike,
  OsModuleLike,
  PathModuleLike,
  ReadlineModuleLike,
} from "../util/nodeTypes";

// `bridgeMain`'s body is extracted via `.toString()` (see `bridgeSource` below) and run
// standalone, so it can't reference an imported helper like `util/nodeTypes.ts`'s `nodeRequire` —
// only bare `require` calls survive into that string. Declared locally (type-only, erased) so
// this file doesn't need `@types/node` for it either.
declare const require: (id: string) => unknown;

/** Standalone CommonJS bridge emitted beside main.js; intentionally Node-stdlib only. */
export function bridgeSource(): string {
  return `(${bridgeMain.toString()})();\n`;
}

function bridgeMain(): void {
  // Type-only casts below (`as <Type>`) are erased by the compiler and never appear in
  // `bridgeMain.toString()` — they don't change the emitted standalone bridge.
  const crypto = require("node:crypto") as CryptoModuleLike;
  const fs = require("node:fs") as FsSyncLike;
  const http = require("node:http") as HttpModuleLike;
  const os = require("node:os") as OsModuleLike;
  const path = require("node:path") as PathModuleLike;
  const readline = require("node:readline") as ReadlineModuleLike;

  const at = process.argv.indexOf("--vault");
  if (at < 0 || !process.argv[at + 1]) {
    process.stderr.write("rag-obsidian MCP: pass --vault /absolute/path/to/vault\n");
    process.exit(2);
  }
  let vault: string;
  let vaultId = "";
  let vaultReal = "";
  try {
    // Must match the same NFC normalization the plugin applies before hashing its discovery
    // filename (src/mcp/http.ts) — otherwise a vault path with decomposed Unicode (common from
    // cloud-sync clients on non-ASCII folder names) hashes differently on this side and the
    // discovery file the plugin wrote is never found. `.native` for the same reason on Windows:
    // the plugin resolves with fs.promises.realpath (native), which expands 8.3 short names
    // like RUNNER~1; the JS realpathSync does not, so the two sides would hash different paths.
    const real = fs.realpathSync.native(process.argv[at + 1]);
    vault = real.normalize("NFC");
    // The hash below cannot tell two folders apart whose names differ only in Unicode
    // normalization (Linux); the folder's device+inode can. Matches the server's `vaultId`.
    vaultReal = real;
    const st = fs.statSync(real);
    if (st.ino) vaultId = `${st.dev ?? 0}:${st.ino}`;
  } catch {
    process.stderr.write(`rag-obsidian MCP: vault not found: ${process.argv[at + 1]}\n`);
    process.exit(2);
    return;
  }
  const key = crypto.createHash("sha256").update(vault).digest("hex").slice(0, 24);
  const discovery = path.join(os.tmpdir(), `rag-obsidian-mcp-${key}.json`);
  let chain = Promise.resolve();

  function failure(id: string | number | null, message: string): string {
    return JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message },
    });
  }

  async function forward(line: string): Promise<void> {
    let request: { id?: string | number };
    try {
      request = JSON.parse(line) as { id?: string | number };
    } catch {
      process.stdout.write(failure(null, "Invalid JSON from MCP client") + "\n");
      return;
    }
    let info: { port: number; token: string; vaultId?: string; vaultReal?: string };
    try {
      // The discovery path is predictable (sha256 of the vault path) and lives in a shared temp
      // directory. On a multi-user machine, anyone can pre-plant a well-formed file there while
      // the real server is down (e.g. Obsidian not open yet, which is the normal state when an
      // agent auto-spawns this bridge) and point it at their own listener — this bridge would
      // then forward tool calls, including note contents, to that attacker's server. Requiring
      // the file's owner to match this process's own user closes that off; POSIX-only, since
      // Windows temp directories aren't shared across users the same way and Node exposes no
      // uid there.
      // Open once with O_NOFOLLOW and check the same descriptor we read from: a stat-then-read
      // pair leaves a window to swap in a symlink or another user's file in between. Windows has
      // no O_NOFOLLOW and no uid, so there it is a plain open + read.
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
      const fd = fs.openSync(discovery, flags);
      let raw: string;
      try {
        if (process.platform !== "win32" && typeof process.getuid === "function") {
          const st = fs.fstatSync(fd);
          if (st.uid !== process.getuid()) throw new Error("discovery file is not ours");
          if (!st.isFile() || (st.mode & 0o077) !== 0) throw new Error("discovery file is not private");
        }
        raw = fs.readFileSync(fd, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      info = JSON.parse(raw) as { port: number; token: string; vaultId?: string; vaultReal?: string };
      if (!Number.isInteger(info.port) || typeof info.token !== "string") throw new Error("invalid discovery file");
      // Another vault's server owns this file (same hash, different folder): never send it this vault's calls.
      // Compared by device:inode; when either side has none (some FUSE/SMB mounts report inode 0),
      // by the real folder path, byte for byte. A file from an older plugin names neither: accepted.
      if (vaultId && typeof info.vaultId === "string" && info.vaultId) {
        if (info.vaultId !== vaultId) throw new Error("discovery file belongs to another vault");
      } else if (typeof info.vaultReal === "string" && info.vaultReal !== vaultReal) {
        throw new Error("discovery file belongs to another vault");
      }
    } catch {
      if (request.id !== undefined) {
        process.stdout.write(failure(request.id, "Obsidian MCP is unavailable. Open this vault in Obsidian and enable MCP access.") + "\n");
      }
      return;
    }
    // A slow answer is not a closed Obsidian: a PMC fetch queued behind a PubMed batch, or a
    // rate-limit backoff, can legitimately take a minute or more. Say which one this was.
    let timedOut = false;
    try {
      const body = await new Promise<string>((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1",
          port: info.port,
          path: "/mcp",
          method: "POST",
          headers: {
            authorization: `Bearer ${info.token}`,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(line),
          },
          timeout: 120_000,
        }, (res: { statusCode?: number; on: (event: string, fn: (value?: Buffer) => void) => void }) => {
          // Collect raw Buffers and decode once: a multibyte character split across two TCP
          // chunks would otherwise become U+FFFD, and update_note could save that permanently.
          const parts: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk?: Buffer) => {
            if (!chunk) return;
            parts.push(chunk);
            size += chunk.length;
            if (size > 10_000_000) req.destroy(new Error("Obsidian MCP response is too large"));
          });
          res.on("end", () => {
            if (res.statusCode === 204) resolve("");
            else if (res.statusCode === 200) resolve(Buffer.concat(parts).toString("utf8"));
            else reject(new Error(`Obsidian MCP returned HTTP ${res.statusCode ?? 0}`));
          });
        });
        req.on("timeout", () => {
          timedOut = true;
          req.destroy(new Error("Obsidian MCP took longer than 120 s to answer. Obsidian is running, but this call is slow (a batch or a rate-limited service?) — try again shortly"));
        });
        req.on("error", reject);
        req.end(line);
      });
      if (body) process.stdout.write(body.trim() + "\n");
    } catch (error) {
      if (request.id !== undefined) {
        const message = error instanceof Error ? error.message : String(error);
        process.stdout.write(failure(request.id, timedOut ? `${message}.` : `${message}. Confirm Obsidian is open with MCP enabled.`) + "\n");
      }
    }
  }

  readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line: string) => {
    if (!line.trim()) return;
    chain = chain.then(() => forward(line)).catch((error: unknown) => {
      process.stderr.write(String(error) + "\n");
    });
  });
}
