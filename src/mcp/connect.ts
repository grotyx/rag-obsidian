/* global process -- desktop CLI calls run in Electron's Node.js context */
import { Platform } from "obsidian";
import { buildCliEnv, cliCandidates, shouldUseShell, spawnInvocation } from "../llm/cli";
import {
  nodeRequire,
  type ChildProcessModuleLike,
  type FsPromisesLike,
  type FsSyncLike,
  type OsModuleLike,
  type PathModuleLike,
} from "../util/nodeTypes";

// child_process is required directly (not through nodeRequire) so static scanners, including the
// Community directory review, can see that this file runs external programs — it is disclosed:
// "Connect Claude Code and Codex" runs the user's own `claude mcp add` / `codex mcp add`.
declare const require: (id: string) => unknown;

export type ConnectAgent = "claude" | "codex";
export const CONNECT_AGENTS: ConnectAgent[] = ["claude", "codex"];
const SERVER = "rag-obsidian";
const TIMEOUT_MS = 60 * 1000;

/** `name` in each PATH directory (Windows: `.exe` then `.cmd`). */
export function onPath(name: string, pathDirs: string[], platform: string): string[] {
  const sep = platform === "win32" ? "\\" : "/";
  const names = platform === "win32" ? [`${name}.exe`, `${name}.cmd`] : [name];
  return pathDirs.filter((d) => d).flatMap((d) => names.map((n) => `${d.replace(/[\\/]+$/, "")}${sep}${n}`));
}

/** nvm's version folders, newest first ("v22.11.0" > "v20.18.1" > "v9.0.0"). */
export function newestFirst(versions: string[]): string[] {
  const key = (v: string) => v.replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  return [...versions].sort((a, b) => {
    const x = key(a);
    const y = key(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if ((y[i] ?? 0) !== (x[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
    }
    return 0;
  });
}

/** Where `node` may live. Obsidian launched from the Dock has only /usr/bin:/bin:/usr/sbin:/sbin
 *  on PATH, so the registered command must be an absolute path found by probing. The ManuWright
 *  installer's own Node.js comes first: it adds one only when the computer's is missing or too old. */
export function nodeCandidates(
  home: string,
  platform: string,
  pathDirs: string[],
  nvmVersions: string[],
  env: { programFiles?: string; localAppData?: string } = {}
): string[] {
  if (platform === "win32") {
    return [
      ...(env.localAppData ? [`${env.localAppData}\\manuwright\\node\\node.exe`] : []),
      ...(env.programFiles ? [`${env.programFiles}\\nodejs\\node.exe`] : []),
      ...(env.localAppData ? [`${env.localAppData}\\Programs\\nodejs\\node.exe`] : []),
      ...onPath("node", pathDirs, platform),
    ];
  }
  return [
    `${home}/.manuwright/node/bin/node`,
    ...onPath("node", pathDirs, platform),
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    `${home}/.local/bin/node`,
    `${home}/.volta/bin/node`,
    ...newestFirst(nvmVersions).map((v) => `${home}/.nvm/versions/node/${v}/bin/node`),
  ];
}

/** The two commands per agent: remove any earlier registration (its failure is ignored), then add
 *  this vault's bridge, run by an absolute `node`. */
export function connectCommands(
  agent: ConnectAgent,
  node: string,
  bridge: string,
  vault: string
): { remove: string[]; add: string[] } {
  const server = [node, bridge, "--vault", vault];
  return agent === "claude"
    ? {
        remove: ["mcp", "remove", "-s", "user", SERVER],
        add: ["mcp", "add", "-s", "user", "--transport", "stdio", SERVER, "--", ...server],
      }
    : { remove: ["mcp", "remove", SERVER], add: ["mcp", "add", SERVER, "--", ...server] };
}

/** `<cli> mcp get rag-obsidian` argv (the same for claude and codex). */
export const GET_COMMAND = ["mcp", "get", SERVER];

/** Paths as they compare in `mcp get` output: Unicode NFC (macOS paths can come back decomposed);
 *  on Windows also case-insensitive, with `\\` (codex escapes backslashes) and `\` read as `/`. */
function comparable(text: string, platform: string): string {
  const nfc = text.normalize("NFC");
  return platform === "win32" ? nfc.replace(/\\\\/g, "\\").replace(/\\/g, "/").toLowerCase() : nfc;
}

/** True when an existing registration already runs this bridge with this node — then nothing is
 *  removed or re-added, so a working entry can never be lost to a failed add. */
export function alreadyRegistered(getOutput: string, node: string, bridge: string, platform: string): boolean {
  const out = comparable(getOutput, platform);
  return out.includes(comparable(bridge, platform)) && out.includes(comparable(node, platform));
}

export type ConnectResult = {
  agent: ConnectAgent;
  status: "connected" | "already" | "missing" | "failed";
  detail?: string;
};

const LABEL: Record<ConnectAgent, string> = { claude: "Claude Code", codex: "Codex" };

/** One message for the Notice. `null` results = no Node.js found, nothing was run. */
export function connectSummary(results: ConnectResult[] | null): string {
  if (!results) {
    return "Node.js is needed to connect (it runs the library bridge). Install it from https://nodejs.org, or run the ManuWright installer, which installs it. Nothing was changed.";
  }
  const lines = results.map((r) =>
    r.status === "connected"
      ? `${LABEL[r.agent]}: connected`
      : r.status === "already"
        ? `${LABEL[r.agent]}: already connected`
      : r.status === "missing"
        ? `${LABEL[r.agent]}: not installed`
        : `${LABEL[r.agent]}: failed${r.detail ? ` (${r.detail})` : ""}`
  );
  const any = results.some((r) => r.status === "connected");
  return lines.join("\n") + (any ? "\nStart a new Claude Code or Codex session to use the library." : "");
}

/** First line of a CLI's error output, trimmed for a Notice. */
export function firstLine(text: string): string {
  return (text.split(/\r?\n/).find((l) => l.trim()) ?? "").trim().slice(0, 160);
}

function firstExisting(paths: string[], fs: FsSyncLike): string | undefined {
  return paths.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
}

/** Register this vault's MCP bridge with each installed agent. Returns null when no Node.js is
 *  found (nothing is run). Desktop only. */
export async function connectAgents(bridge: string, vault: string): Promise<ConnectResult[] | null> {
  if (!Platform.isDesktopApp) throw new Error("Connecting AI tools needs Obsidian desktop");
  const cp = require("node:child_process") as ChildProcessModuleLike;
  const fs = nodeRequire<FsSyncLike>("node:fs");
  const fsp = nodeRequire<FsPromisesLike>("node:fs/promises");
  const os = nodeRequire<OsModuleLike>("node:os");
  const path = nodeRequire<PathModuleLike>("node:path");
  const home = os.homedir();
  const hostPath = Object.entries(process.env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  const pathDirs = hostPath.split(path.delimiter);
  const nvm = await fsp
    .readdir(`${home}/.nvm/versions/node`, { withFileTypes: true })
    .then((entries) => entries.map((e) => e.name))
    .catch(() => [] as string[]);
  const node = firstExisting(
    nodeCandidates(home, process.platform, pathDirs, nvm, {
      programFiles: process.env.ProgramFiles ?? process.env.PROGRAMFILES,
      localAppData: process.env.LOCALAPPDATA,
    }),
    fs
  );
  if (!node) return null;

  const run = (bin: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> =>
    new Promise((resolve) => {
      const shell = shouldUseShell(process.platform, bin);
      const invocation = spawnInvocation(bin, args, shell);
      // npm-installed claude/codex are `#!/usr/bin/env node` scripts: node's folder goes on PATH.
      const env = buildCliEnv(process.env, [path.dirname(node), path.dirname(bin), hostPath].join(path.delimiter));
      let out = "";
      let err = "";
      let done = false;
      const finish = (code: number | null, message = "") => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        resolve({ code, out, err: err || message });
      };
      let child: ReturnType<ChildProcessModuleLike["spawn"]>;
      try {
        child = cp.spawn(invocation.command, invocation.args, { cwd: home, env, shell, stdio: ["ignore", "pipe", "pipe"] });
      } catch (e) {
        resolve({ code: null, out: "", err: e instanceof Error ? e.message : String(e) });
        return;
      }
      const timer = window.setTimeout(() => {
        child.kill();
        finish(null, "timed out");
      }, TIMEOUT_MS);
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (d: string) => (out += d));
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (d: string) => (err += d));
      child.on("error", (e) => finish(null, e.message));
      child.on("close", (code) => finish(code));
    });

  const results: ConnectResult[] = [];
  for (const agent of CONNECT_AGENTS) {
    const bin = firstExisting(
      [...cliCandidates(agent, home, process.platform), ...onPath(agent, pathDirs, process.platform)],
      fs
    );
    if (!bin) {
      results.push({ agent, status: "missing" });
      continue;
    }
    const current = await run(bin, GET_COMMAND);
    if (current.code === 0 && alreadyRegistered(current.out + current.err, node, bridge, process.platform)) {
      results.push({ agent, status: "already" });
      continue;
    }
    const { remove, add } = connectCommands(agent, node, bridge, vault);
    await run(bin, remove);
    const added = await run(bin, add);
    results.push(
      added.code === 0
        ? { agent, status: "connected" }
        : { agent, status: "failed", detail: firstLine(added.err) || `exit ${added.code ?? "?"}` }
    );
  }
  return results;
}
