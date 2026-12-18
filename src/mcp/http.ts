/* global Buffer, process -- desktop MCP server runs in Electron's Node.js context */
import { bridgeSource } from "./bridge";
import { handleProtocol, McpId, McpRequest, McpTool, mcpError } from "./protocol";
import { DEFAULT_CONFIG_DIR, validateMarkdownPath } from "./vault";
import {
  nodeRequire,
  type CryptoModuleLike,
  type FsPromisesLike,
  type HttpModuleLike,
  type IncomingMessageLike,
  type OsModuleLike,
  type PathModuleLike,
  type ServerLike,
  type ServerResponseLike,
} from "../util/nodeTypes";

type Server = ServerLike;
type IncomingMessage = IncomingMessageLike;
type ServerResponse = ServerResponseLike;

// Writes allow 2M characters (vault.ts MAX_WRITE_CHARS); 2M CJK characters are 6 MB of UTF-8,
// and JSON escaping adds more.
const MAX_REQUEST_BYTES = 8_000_000;

export interface McpConnectionInfo {
  running: true;
  port: number;
  token: string;
  vaultPath: string;
  bridgePath: string;
  discoveryPath: string;
}

export interface McpServerStatus {
  running: boolean;
  port?: number;
  vaultPath: string;
  bridgePath?: string;
}

interface McpHttpOptions {
  vaultPath: string;
  pluginPath: string;
  version: string;
  /** A function is re-read on every request, so a settings change applies without a restart. */
  tools: McpTool[] | (() => McpTool[]);
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}

/** Load Node built-ins only after the desktop guard; dynamic node: imports fail in Obsidian on Windows. */
export function loadDesktopNode(): {
  crypto: CryptoModuleLike;
  fs: FsPromisesLike;
  http: HttpModuleLike;
  os: OsModuleLike;
  pathApi: PathModuleLike;
} {
  return {
    crypto: nodeRequire<CryptoModuleLike>("node:crypto"),
    fs: nodeRequire<FsPromisesLike>("node:fs/promises"),
    http: nodeRequire<HttpModuleLike>("node:http"),
    os: nodeRequire<OsModuleLike>("node:os"),
    pathApi: nodeRequire<PathModuleLike>("node:path"),
  };
}

/** POSIX: '…' with ' written as '\''. Windows: the copied command is pasted into PowerShell, where a
 *  single-quoted string is literal and an embedded quote (straight or curly: PowerShell treats all of
 *  them as quotes) is doubled. */
function shellQuote(value: string, platform: string): string {
  if (platform === "win32") return `'${value.replace(/['‘’‚‛]/g, (q) => q + q)}'`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function mcpSetupSnippets(
  vaultPath: string,
  bridgePath: string,
  platform: string = process.platform
): { claudeCode: string; codex: string; opencode: string; agy: string } {
  const q = (v: string) => shellQuote(v, platform);
  return {
    claudeCode: `claude mcp add --transport stdio rag-obsidian -- node ${q(bridgePath)} --vault ${q(vaultPath)}`,
    codex: `[mcp_servers.rag-obsidian]\ncommand = "node"\nargs = [${JSON.stringify(bridgePath)}, "--vault", ${JSON.stringify(vaultPath)}]`,
    opencode: JSON.stringify({ "rag-obsidian": { type: "local", command: ["node", bridgePath, "--vault", vaultPath], enabled: true } }, null, 2),
    agy: `agy mcp add rag-obsidian node ${q(bridgePath)} --vault ${q(vaultPath)}`,
  };
}

function inside(root: string, target: string, pathApi: PathModuleLike): boolean {
  const relative = pathApi.relative(root, target);
  return relative === "" || (!relative.startsWith(".." + pathApi.sep) && relative !== ".." && !pathApi.isAbsolute(relative));
}

/** OS-level containment check that catches symlinks after lexical vault-path validation. The
 *  resolved target must itself still be a Markdown note outside the configuration folder (an
 *  in-vault link to `.obsidian/…` or to a non-`.md` file passes the lexical checks). Returns the
 *  canonical vault-relative path of an existing target, else the validated path. */
export async function assertVaultPath(
  vaultPath: string,
  relativePath: string,
  allowMissing: boolean,
  configDir = ""
): Promise<string> {
  const { fs, pathApi } = loadDesktopNode();
  const safe = validateMarkdownPath(relativePath);
  const root = await fs.realpath(vaultPath);
  const target = pathApi.resolve(root, ...safe.split("/"));
  let resolved: string;
  let existed = true;
  try {
    resolved = await fs.realpath(target);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (!allowMissing || code !== "ENOENT") throw error;
    existed = false;
    // realpath also reports ENOENT for a dangling symlink, whose target may lie outside the
    // vault: the parent walk below would pass and a create would write through the link.
    // Whatever lstat finds at the target or a missing ancestor is therefore rejected.
    const missing = [target];
    let parent = pathApi.dirname(target);
    while (true) {
      try {
        resolved = await fs.realpath(parent);
        break;
      } catch (parentError) {
        if ((parentError as { code?: string }).code !== "ENOENT" || parent === root) throw parentError;
        missing.push(parent);
        parent = pathApi.dirname(parent);
      }
    }
    for (const p of missing) {
      const found = await fs.lstat(p).then(() => true, (lstatError: unknown) => {
        if ((lstatError as { code?: string }).code === "ENOENT") return false;
        throw lstatError;
      });
      if (found) throw new Error(`INVALID_PATH: path resolves outside vault: ${relativePath}`);
    }
  }
  if (!inside(root, resolved, pathApi)) throw new Error(`INVALID_PATH: path resolves outside vault: ${relativePath}`);
  const canonical = pathApi.relative(root, resolved).split(pathApi.sep).join("/");
  const first = canonical.split("/")[0].toLowerCase();
  if (first === DEFAULT_CONFIG_DIR || (configDir && first === configDir.toLowerCase())) {
    throw new Error(`INVALID_PATH: path resolves into private configuration: ${relativePath}`);
  }
  if (existed && !/\.md$/i.test(canonical)) throw new Error(`INVALID_PATH: path resolves to a file that is not a Markdown note: ${relativePath}`);
  return existed ? canonical : safe;
}

async function guardToolPaths(vaultPath: string, request: McpRequest, visible: Set<string>): Promise<void> {
  if (request.method !== "tools/call") return;
  const name = request.params?.name;
  // A hidden tool must answer UNKNOWN_TOOL (from the service) whatever the path is; checking the
  // path first would tell a caller which files exist.
  if (typeof name !== "string" || !visible.has(name)) return;
  const args = request.params?.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  const values = args as Record<string, unknown>;
  const check = async (field: string, allowMissing: boolean): Promise<void> => {
    const value = values[field];
    if (typeof value === "string" && value) await assertVaultPath(vaultPath, value, allowMissing);
  };
  if (["read_note", "update_note", "replace_in_note", "trash_note"].includes(String(name))) await check("path", false);
  if (name === "create_note") await check("path", true);
  if (name === "move_note") {
    await check("path", false);
    await check("new_path", true);
  }
  if (name === "compile_manuscript") {
    await check("path", false);
    await check("output_path", true);
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    let bytes = 0;
    let tooLarge = false;
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_REQUEST_BYTES) tooLarge = true;
      else body += chunk;
    });
    req.on("end", () => tooLarge ? reject(new Error("REQUEST_TOO_LARGE")) : resolve(body));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

export class McpHttpServer {
  private server: Server | null = null;
  private info: McpConnectionInfo | null = null;
  /** The discovery file's content, so `refreshDiscovery` can put it back unchanged. */
  private discovery = "";
  private refreshTimer: number | null = null;

  constructor(private options: McpHttpOptions) {}

  status(): McpServerStatus {
    return this.info
      ? { running: true, port: this.info.port, vaultPath: this.info.vaultPath, bridgePath: this.info.bridgePath }
      : { running: false, vaultPath: this.options.vaultPath };
  }

  /** The vault and bridge every agent registration points at. */
  connectPaths(): { vaultPath: string; bridgePath: string } {
    return { vaultPath: this.options.vaultPath, bridgePath: `${this.options.pluginPath}/mcp-bridge.cjs` };
  }

  setupSnippets(): { claudeCode: string; codex: string; opencode: string; agy: string } {
    const { vaultPath, bridgePath } = this.connectPaths();
    return mcpSetupSnippets(vaultPath, bridgePath);
  }

  /** start / stop / restart run one at a time: `info` is only set after several awaits, so an
   *  overlapping call would otherwise leave a listener nothing tracks (and nothing could stop). */
  private queue: Promise<unknown> = Promise.resolve();
  private serial<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.catch(() => undefined);
    return run;
  }

  start(): Promise<McpConnectionInfo> {
    return this.serial(() => this.startNow());
  }

  stop(): Promise<void> {
    return this.serial(() => this.stopNow());
  }

  restart(): Promise<McpConnectionInfo> {
    return this.serial(async () => {
      await this.stopNow();
      return this.startNow();
    });
  }

  private async startNow(): Promise<McpConnectionInfo> {
    if (this.info) return this.info;
    const { crypto, fs, http, os, pathApi } = loadDesktopNode();
    // macOS filesystems (and cloud-sync clients like OneDrive) can hand back non-ASCII path
    // components pre-composed or decomposed (NFC vs NFD) depending on how the folder was
    // created — the same visible path then hashes to two different discovery filenames on the
    // server side (here) and the bridge side (mcp-bridge.cjs), so the bridge can never find the
    // file this process just wrote. Normalize once, right after resolving the real path.
    const realVault = await fs.realpath(this.options.vaultPath);
    const vaultPath = realVault.normalize("NFC");
    const token = crypto.randomBytes(32).toString("hex");
    const tokenBuf = Buffer.from(token);
    let port = 0;
    const authorized = (header: string | undefined): boolean => {
      const supplied = header?.startsWith("Bearer ") ? header.slice(7) : "";
      // Compare byte length, not string length: a non-ASCII Bearer value can match the token's
      // *string* length while its UTF-8 buffer is a different size, and timingSafeEqual throws
      // (not just returns false) on a buffer-length mismatch — uncaught here, that becomes an
      // unhandled rejection with no response ever sent, hanging the caller until the socket
      // timeout. Any unauthenticated local process could trigger it.
      const suppliedBuf = Buffer.from(supplied);
      if (suppliedBuf.length !== tokenBuf.length) return false;
      return crypto.timingSafeEqual(suppliedBuf, tokenBuf);
    };
    const server = http.createServer((req, res) => {
      void this.handle(req, res, port, authorized);
    });
    server.requestTimeout = 125_000; // just above the bridge's 120 s, so the bridge is the one to give up
    server.headersTimeout = 10_000;
    server.maxHeadersCount = 32;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("MCP server did not receive a TCP port");
    }
    port = address.port;
    const key = crypto.createHash("sha256").update(vaultPath).digest("hex").slice(0, 24);
    const discoveryPath = pathApi.join(os.tmpdir(), `rag-obsidian-mcp-${key}.json`);
    const bridgePath = pathApi.join(this.options.pluginPath, "mcp-bridge.cjs");
    // The hash above folds Unicode spellings together, so two different folders can share one
    // discovery file (Linux keeps NFC and NFD names apart). The folder's device+inode tells them
    // apart, and survives a path spelled differently on macOS: the bridge checks it.
    const vst = await fs.stat(realVault);
    const vaultId = vst.ino ? `${vst.dev ?? 0}:${vst.ino}` : undefined;
    const discovery = JSON.stringify({ port, token, pluginVersion: this.options.version, vaultPath, vaultReal: realVault, vaultId, pid: process.pid });
    const replace = async (temp: string, target: string): Promise<void> => {
      // `target` sits at a predictable path (bridgePath is fixed; discoveryPath is a hash of the
      // vault path) in a shared location — a foreign-owned file or directory planted there before
      // this runs blocks every attempt to replace it (a sticky-bit temp dir refuses even `unlink`
      // on a file you don't own). Same-machine-only and DoS at worst, but the raw ENOENT/EPERM
      // this would otherwise throw gives the user nothing to act on, so name the actual problem.
      const blocked = (): Error =>
        new Error(
          `Cannot replace ${target}: a file or folder already there isn't this plugin's own — remove ` +
            `it (or check for another process using the same path) and try again.`
        );
      try {
        await fs.rename(temp, target);
      } catch {
        // Whatever the OS's error code for "occupied" turns out to be here (EEXIST and EPERM for
        // a file/symlink, but a directory in the way is EISDIR on some platforms, ENOTEMPTY/EPERM
        // on others) — a self-heal is only correct when what's occupying `target` is a plain file
        // or symlink we can safely replace (e.g. our own leftover from a previous run). Anything
        // else, or a failure figuring that out, is `blocked()`, not a guess at the original code.
        let existing;
        try {
          existing = await fs.lstat(target);
        } catch {
          throw blocked();
        }
        if (!existing.isFile() && !existing.isSymbolicLink()) throw blocked();
        try {
          await fs.unlink(target);
          await fs.rename(temp, target);
        } catch {
          throw blocked();
        }
      }
    };
    let bridgeTemp = "";
    let discoveryTemp = "";
    try {
      await fs.mkdir(this.options.pluginPath, { recursive: true });
      bridgeTemp = pathApi.join(this.options.pluginPath, `.mcp-bridge.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);
      await fs.writeFile(bridgeTemp, bridgeSource(), { mode: 0o600, flag: "wx" });
      await replace(bridgeTemp, bridgePath);
      bridgeTemp = "";
      await fs.chmod(bridgePath, 0o600);
      discoveryTemp = `${discoveryPath}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
      await fs.writeFile(discoveryTemp, discovery, { mode: 0o600, flag: "wx" });
      await fs.chmod(discoveryTemp, 0o600);
      await replace(discoveryTemp, discoveryPath);
      discoveryTemp = "";
      this.server = server;
      this.info = { running: true, port, token, vaultPath, bridgePath, discoveryPath };
      this.discovery = discovery;
      // macOS deletes temp files nobody touched for 3 days, so a vault left open for days lost its
      // discovery file while the server kept running and every bridge said "unavailable".
      this.refreshTimer = window.setInterval(() => void this.refreshDiscovery(), 60 * 60 * 1000);
      return this.info;
    } catch (error) {
      server.close();
      await Promise.all([bridgeTemp, discoveryTemp].filter(Boolean).map(async (temp) => {
        try { await fs.unlink(temp); } catch { /* best-effort cleanup */ }
      }));
      throw error;
    }
  }

  private async handle(
    req: IncomingMessage,
    res: ServerResponse,
    port: number,
    authorized: (header: string | undefined) => boolean
  ): Promise<void> {
    const remote = req.socket.remoteAddress ?? "";
    if (remote !== "127.0.0.1" && remote !== "::ffff:127.0.0.1") {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    if (req.url !== "/mcp" || req.headers.host !== `127.0.0.1:${port}`) {
      res.writeHead(404).end();
      return;
    }
    if (!authorized(req.headers.authorization)) {
      res.writeHead(401).end();
      return;
    }
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      res.writeHead(415).end();
      return;
    }
    // Captured outside the try so a failure past parsing can still echo it — a client can't
    // correlate an error response to the request it sent without this.
    let requestId: McpId | null = null;
    try {
      const raw = await readBody(req);
      let request: McpRequest;
      try {
        request = JSON.parse(raw) as McpRequest;
      } catch {
        json(res, 200, mcpError(null, -32700, "Parse error"));
        return;
      }
      requestId = request.id ?? null;
      const tools = typeof this.options.tools === "function" ? this.options.tools() : this.options.tools;
      const visible = new Set(tools.map((tool) => tool.name));
      const response = await handleProtocol(request, tools, async (name, args) => {
        await guardToolPaths(this.options.vaultPath, { ...request, params: { name, arguments: args } }, visible);
        return this.options.callTool(name, args);
      }, this.options.version);
      if (!response) res.writeHead(204).end();
      else json(res, 200, response);
    } catch (error) {
      if (error instanceof Error && error.message === "REQUEST_TOO_LARGE") res.writeHead(413).end();
      else json(res, 200, mcpError(requestId, -32603, error instanceof Error ? error.message : String(error)));
    }
  }

  /** Writes the discovery file back if something deleted it while the server runs. True when it did. */
  refreshDiscovery(): Promise<boolean> {
    return this.serial(async () => {
      const info = this.info;
      if (!info) return false;
      const { crypto, fs } = loadDesktopNode();
      try {
        await fs.lstat(info.discoveryPath);
        return false;
      } catch (error) {
        if ((error as { code?: string }).code !== "ENOENT") return false;
      }
      const temp = `${info.discoveryPath}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
      try {
        await fs.writeFile(temp, this.discovery, { mode: 0o600, flag: "wx" });
        await fs.chmod(temp, 0o600);
        await fs.rename(temp, info.discoveryPath);
        return true;
      } catch (error) {
        try { await fs.unlink(temp); } catch { /* best-effort cleanup */ }
        console.warn("[Refwright] MCP discovery refresh failed", error);
        return false;
      }
    });
  }

  private async stopNow(): Promise<void> {
    if (this.refreshTimer !== null) window.clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    const server = this.server;
    const info = this.info;
    this.server = null;
    this.info = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (!info) return;
    const { fs } = loadDesktopNode();
    const warn = (error: unknown): void => {
      if ((error as { code?: string }).code !== "ENOENT") console.warn("[Refwright] MCP discovery cleanup failed", error);
    };
    let raw: string;
    try {
      raw = await fs.readFile(info.discoveryPath, "utf8");
    } catch (error) {
      warn(error);
      return;
    }
    let current: { token?: string };
    try {
      current = JSON.parse(raw) as { token?: string };
    } catch (error) {
      // Unparseable content can't be another live instance's valid discovery file — it's ours,
      // half-written by a crash, or garbage either way — so it's safe (and better than leaving it
      // behind: the bridge would otherwise treat a stale file as "unavailable" until this plugin
      // starts again) to clear it rather than only warn and walk away.
      try {
        await fs.unlink(info.discoveryPath);
      } catch (unlinkError) {
        warn(unlinkError);
      }
      warn(error);
      return;
    }
    // A token mismatch means a different (newer) instance owns this file now — leave it alone.
    if (current.token === info.token) {
      try {
        await fs.unlink(info.discoveryPath);
      } catch (error) {
        warn(error);
      }
    }
  }
}
