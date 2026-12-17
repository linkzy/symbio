// Which agent runtimes are installed, and installing them. Symbio doesn't ship any: the human
// installs the ones they want (Settings → Runtimes, or the first-run cards), and Symbio downloads
// the version it was tested with into its own folder (~/.symbio/runtimes/<kind>), with npm. Removing
// one deletes that folder. A copy already on the computer (on the PATH) can be used instead, when the
// human chooses it: with their own setup (sign-in, providers), and nothing big to download. Copilot
// and Claude Code are driven through their SDKs, so Symbio keeps the SDK (installed without the
// program it comes with: a few MB) and points it at the computer's program.
//
// A runtime is found, in order: a path given in the environment (development, the end-to-end tests'
// stand-ins), the computer's copy when chosen, Symbio's own copy, or (in a development checkout)
// the copy in Symbio's node_modules.

import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { globalDir } from "../store.js";
import { loadRuntimeSettings } from "./settings.js";
import type { RuntimeKind } from "./types.js";

export interface RuntimePackage {
  kind: RuntimeKind;
  label: string;
  /** What it is, for the cards. */
  description: string;
  /** What the human needs besides it. */
  needs: string;
  /** The npm package. The version Symbio installs is the one it's developed and tested with: its own dev dependency (package.json). */
  npm: string;
  /** About how much disk the install takes. */
  sizeMB: number;
  /** About how much npm downloads for it (measured: what lands in its cache), for the progress bar. */
  downloadMB: number;
  /** Where the runtime starts, inside an installed package folder (node_modules/<npm>). */
  entry(packageDir: string): string | null;
  /** Removes what the install left that the runtime doesn't need (node_modules, once it's in place). */
  trim?(nodeModules: string, entry: string): Promise<void>;
  /** An environment variable that points at the runtime instead (development, tests). */
  env: string;
  /** Its command, to find a copy already on the computer (on the PATH) and read its version. */
  command: string;
  /**
   * Driven through an SDK (Copilot, Claude Code): with the computer's copy, Symbio still needs the
   * SDK, installed without the program it comes with, and gives it the computer's program.
   */
  sdk?: { sizeMB: number; downloadMB: number };
}

export const RUNTIME_PACKAGES: Record<RuntimeKind, RuntimePackage> = {
  opencode: {
    kind: "opencode",
    label: "OpenCode",
    description: "Open-source agent runtime. Free models work right away, with no account; add providers (OpenAI, Anthropic, Azure, OpenRouter, local models…) for more.",
    needs: "nothing to start with: its free models need no account. Other providers in Settings → Model providers.",
    npm: "@opencode/cli",
    sizeMB: 240,
    downloadMB: 265,
    // The executable its package declares (its postinstall puts the platform binary there).
    entry: (dir) => {
      const pkg = readJson(path.join(dir, "package.json"));
      const rel = typeof pkg?.bin === "string" ? pkg.bin : pkg?.bin?.opencode;
      return rel ? path.resolve(dir, rel) : null;
    },
    // Its postinstall copies the platform's binary into @opencode/cli/bin, leaving the platform
    // packages it came from (two on x64: with and without AVX2) as dead weight: 235 MB each.
    trim: async (nodeModules, entry) => {
      if (statSync(entry).size < 1_000_000) return; // not the real binary: keep everything
      const scope = path.join(nodeModules, "@opencode");
      for (const name of await fs.readdir(scope).catch(() => [] as string[])) {
        if (name.startsWith("cli-")) await fs.rm(path.join(scope, name), { recursive: true, force: true }).catch(() => {});
      }
    },
    env: "SYMBIO_OPENCODE_BIN",
    command: "opencode",
  },
  copilot: {
    kind: "copilot",
    label: "GitHub Copilot CLI",
    description: "GitHub's agent runtime, through the Copilot SDK. Agents run on the models of your Copilot subscription (and providers you added to Copilot).",
    needs: "a GitHub account with a Copilot subscription (sign in from Settings).",
    npm: "@github/copilot-sdk",
    sizeMB: 210,
    downloadMB: 92,
    // The SDK's ES module entry (its platform runtime comes as an optional dependency).
    entry: (dir) => {
      const pkg = readJson(path.join(dir, "package.json"));
      const rel = pkg?.exports?.["."]?.import?.default ?? pkg?.main;
      return rel ? path.resolve(dir, rel) : null;
    },
    env: "SYMBIO_COPILOT_SDK",
    command: "copilot",
    sdk: { sizeMB: 12, downloadMB: 13 },
  },
  claude: {
    kind: "claude",
    label: "Claude Code",
    description: "Anthropic's agent runtime, through the Claude Agent SDK. Agents run on Claude models: with a Claude subscription, an Anthropic API key, or Claude on Microsoft Foundry, Amazon Bedrock or Google Vertex AI.",
    needs: "a Claude account (sign in from Settings), or Claude Code set up with an API key or a cloud provider.",
    npm: "@anthropic-ai/claude-agent-sdk",
    sizeMB: 430,
    downloadMB: 216,
    // The SDK's module (Claude Code itself comes as an optional dependency, the platform's binary).
    entry: (dir) => {
      const pkg = readJson(path.join(dir, "package.json"));
      const rel = pkg?.exports?.["."]?.default ?? pkg?.main;
      return rel ? path.resolve(dir, rel) : null;
    },
    env: "SYMBIO_CLAUDE_SDK",
    command: "claude",
    sdk: { sizeMB: 41, downloadMB: 38 },
  },
  codex: {
    kind: "codex",
    label: "Codex",
    description: "OpenAI's agent runtime (Codex CLI). Agents run on OpenAI's models: with a ChatGPT account (free ones included, with a monthly allowance) or an OpenAI API key.",
    needs: "a ChatGPT account (sign in from Settings) or an OpenAI API key set up in Codex.",
    npm: "@openai/codex",
    sizeMB: 530,
    downloadMB: 206,
    // Codex's own program, from the platform package that comes with it (vendor/<target>/bin).
    entry: (dir) => {
      const scope = path.dirname(dir);
      const exe = process.platform === "win32" ? "codex.exe" : "codex";
      const names = existsSync(scope) ? readdirSync(scope) : [];
      for (const name of names.filter((n) => n.startsWith(`codex-${process.platform}-${process.arch}`))) {
        const vendor = path.join(scope, name, "vendor");
        for (const target of existsSync(vendor) ? readdirSync(vendor) : []) {
          const file = path.join(vendor, target, "bin", exe);
          if (existsSync(file)) return file;
        }
      }
      return null;
    },
    env: "SYMBIO_CODEX_BIN",
    command: "codex",
  },
};

export const runtimesDir = () => path.join(globalDir, "runtimes");
const installDir = (kind: RuntimeKind) => path.join(runtimesDir(), kind);
const manifestFile = (kind: RuntimeKind) => path.join(installDir(kind), "runtime.json");

/** Where a runtime starts from, and how it got there. */
export interface Located {
  entry: string;
  source: "environment" | "path" | "symbio" | "development";
  version: string | null;
  /** Windows shims from npm are batch files: Node can only start them through cmd.exe. */
  shell?: boolean;
  /** For a runtime driven through its SDK (entry), the computer's program the SDK starts. */
  program?: string;
}

/** Whether Symbio's own copy is there (the whole runtime, or only its SDK), even when another source is preferred. */
export function hasInstalledCopy(kind: RuntimeKind): boolean {
  return installedCopy(kind) !== null;
}

/** Symbio's own copy: where it starts, and whether it's only the SDK. */
export function installedCopy(kind: RuntimeKind): { entry: string; sdkOnly: boolean; version: string | null } | null {
  const manifest = readJson(manifestFile(kind));
  if (typeof manifest?.entry !== "string" || !existsSync(manifest.entry)) return null;
  return { entry: manifest.entry, sdkOnly: manifest.sdkOnly === true, version: manifest.version ?? null };
}

/** Symbio's own copy when it's the whole runtime, not only the SDK kept for the computer's program. */
function wholeCopy(kind: RuntimeKind): Located | null {
  const copy = installedCopy(kind);
  return copy && !copy.sdkOnly ? { entry: copy.entry, source: "symbio", version: copy.version } : null;
}

/** The SDK of a runtime driven through one, from wherever Symbio has it (its whole copy included). */
export function sdkCopy(kind: RuntimeKind): string | null {
  const fromEnv = process.env[RUNTIME_PACKAGES[kind].env]?.trim();
  if (fromEnv) return fromEnv;
  return installedCopy(kind)?.entry ?? developmentCopy(kind)?.entry ?? null;
}

/**
 * What a program found on the PATH really runs. npm's Windows shims are batch files Node can't
 * start without a shell: the script or executable they name (`"%dp0%\node_modules\…\cli.js" %*`)
 * is started instead (a script with this Node). Anything else is started as it is.
 */
export function programOf(found: Located): string {
  if (!found.shell) return found.entry;
  try {
    const text = readFileSync(found.entry, "utf8");
    const targets = [...text.matchAll(/"([^"]+\.(?:m?js|cjs|exe))"\s*%\*/gi)].map((m) => m[1]);
    const target = targets.at(-1);
    if (!target) return found.entry;
    const file = path.resolve(path.dirname(found.entry), target.replace(/%~?dp0%?\\?/gi, ""));
    return existsSync(file) ? file : found.entry;
  } catch {
    return found.entry;
  }
}

/** A runtime's executable on the PATH (a copy installed on the computer), if there is one. */
export function findOnPath(kind: RuntimeKind): Located | null {
  const command = RUNTIME_PACKAGES[kind].command;
  // Windows npm shims are .cmd; the extensionless file is a shell script Node can't spawn directly.
  const names = process.platform === "win32" ? [`${command}.exe`, `${command}.cmd`] : [command];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    // Only absolute folders: a relative one (".", "bin") would depend on where Symbio was started from.
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const name of names) {
      const entry = path.resolve(dir, name);
      if (!existsSync(entry)) continue;
      try {
        if (!statSync(entry).isFile()) continue;
      } catch {
        continue; // a broken link on the PATH
      }
      return { entry, source: "path", version: null, ...(name.endsWith(".cmd") ? { shell: true } : {}) };
    }
  }
  return null;
}

/**
 * npm, as the human should type it in a terminal: on Windows `npm.cmd`, which runs in Windows
 * PowerShell 5.1 even where scripts are disabled (plain `npm` resolves to npm.ps1 there, and fails
 * with "running scripts is disabled on this system"), and in cmd and PowerShell 7 alike.
 */
export const npmCommand = (platform: NodeJS.Platform = process.platform) => (platform === "win32" ? "npm.cmd" : "npm");

/**
 * The oldest copy on the computer Symbio can run, per runtime. OpenCode 1.x (the "opencode-ai" package,
 * still what older guides and Windows package managers give) has another server API and no
 * `serve --stdio`: it prints its help and exits (verified with 1.19.6, 2026-12-14).
 */
const MIN_VERSIONS: Partial<Record<RuntimeKind, { version: string; how: string }>> = {
  opencode: { version: "2.0.0", how: `${npmCommand()} install -g @opencode/cli` },
};

const versionParts = (v: string) => (/^(\d+)\.(\d+)\.(\d+)/.exec(v) ?? []).slice(1).map(Number);

/** Why a copy of this version can't run Symbio's agents (null: it can, or its version isn't known). */
export function incompatibleVersion(kind: RuntimeKind, version: string | null | undefined): string | null {
  const min = MIN_VERSIONS[kind];
  if (!min || !version) return null;
  const have = versionParts(version);
  const need = versionParts(min.version);
  if (have.length !== 3) return null;
  for (let i = 0; i < 3; i++) {
    if (have[i] > need[i]) return null;
    if (have[i] < need[i]) {
      const label = RUNTIME_PACKAGES[kind].label;
      return `${label} ${version} on this computer is too old for Symbio: it needs ${label} ${need[0]} or newer. Update it (${min.how}), or use Symbio's own copy.`;
    }
  }
  return null;
}

/** The installed runtime, or null. */
export function locate(kind: RuntimeKind): Located | null {
  const spec = RUNTIME_PACKAGES[kind];
  const fromEnv = process.env[spec.env]?.trim();
  // A program named in the environment wins (development, tests); an SDK named there (the stand-ins)
  // still runs the computer's program when that's chosen.
  if (fromEnv && !spec.sdk) return { entry: fromEnv, source: "environment", version: null };
  // Chosen by the human: PATH can hold any version, so never use it silently.
  if (loadRuntimeSettings().fromComputer[kind]) {
    const onPath = findOnPath(kind);
    // One too old to run (its version read already, see computerVersion) is passed over: Symbio's own, if any.
    if (onPath && !incompatibleVersion(kind, versions.get(onPath.entry)?.version)) {
      const version = versions.get(onPath.entry)?.version ?? null;
      if (spec.sdk) {
        // Driven through the SDK: without it (not downloaded yet) there's nothing to run.
        const sdk = sdkCopy(kind);
        return sdk ? { entry: sdk, source: "path", version, program: programOf(onPath) } : null;
      }
      // The program an npm shim names, started directly (no cmd.exe: it splits paths at spaces, and Node
      // warns about it); a shim it can't read is started through cmd.exe as it is.
      const program = programOf(onPath);
      if (kind === "opencode" && program === onPath.entry) return { ...onPath, version };
      return { entry: program, source: "path", version };
    }
  }
  if (fromEnv) return { entry: fromEnv, source: "environment", version: null };
  const own = wholeCopy(kind);
  if (own) return own;
  return developmentCopy(kind);
}

/** A development checkout's runtime, in its own node_modules (dev dependencies). */
function developmentCopy(kind: RuntimeKind): Located | null {
  const spec = RUNTIME_PACKAGES[kind];
  if (process.env.SYMBIO_NO_DEV_RUNTIMES === "1") return null;
  // Only there: an installed Symbio could otherwise pick up a copy someone installed globally next to it.
  try {
    const dir = packageDir(spec.npm);
    const root = symbioRoot();
    if (!root || !path.resolve(dir).startsWith(path.join(root, "node_modules") + path.sep)) return null;
    const entry = spec.entry(dir);
    if (entry && existsSync(entry)) return { entry, source: "development", version: readJson(path.join(dir, "package.json"))?.version ?? null };
  } catch {
    // not there: a normal install
  }
  return null;
}

export const isInstalled = (kind: RuntimeKind) => locate(kind) !== null;

/** Versions read from executables found on the computer, by path (and file time: an update changes it). */
const versions = new Map<string, { mtime: number; version: string | null }>();

/** What `<command> --version` says, as x.y.z (or null), read once per file and kept. */
export async function computerVersion(found: Located): Promise<string | null> {
  let mtime = 0;
  try {
    mtime = statSync(found.entry).mtimeMs;
  } catch {
    return null;
  }
  const known = versions.get(found.entry);
  if (known && known.mtime === mtime) return known.version;
  // The program an npm shim names, run directly (a script with this Node); through cmd.exe only when
  // the shim can't be read (the path is quoted, and comes from the PATH, not from a request).
  const program = programOf(found);
  const [file, args, shell] =
    program !== found.entry
      ? /\.[cm]?js$/i.test(program)
        ? [process.execPath, [program, "--version"], false]
        : [program, ["--version"], false]
      : [found.shell ? `"${found.entry}"` : found.entry, ["--version"], !!found.shell];
  const output = await new Promise<string>((resolve) =>
    execFile(file, args, { timeout: 8000, windowsHide: true, shell }, (_err, stdout) => resolve(String(stdout ?? ""))),
  );
  const version = /\d+\.\d+\.\d+(?:[-.][\w.]+)?/.exec(output)?.[0]?.replace(/\.$/, "") ?? null;
  versions.set(found.entry, { mtime, version });
  return version;
}

/** The version already read for an executable (undefined: not yet, or it changed since). */
export function knownVersion(found: Located): string | null | undefined {
  const known = versions.get(found.entry);
  try {
    return known && known.mtime === statSync(found.entry).mtimeMs ? known.version : undefined;
  } catch {
    return undefined;
  }
}

/** The version range of a runtime Symbio was tested with (its dev dependency). */
export function testedVersion(kind: RuntimeKind): string {
  const root = symbioRoot();
  const range = root ? readJson(path.join(root, "package.json"))?.devDependencies?.[RUNTIME_PACKAGES[kind].npm] : null;
  if (typeof range !== "string") throw new Error(`Symbio's package.json doesn't name the ${RUNTIME_PACKAGES[kind].label} version to install.`);
  return range;
}

/** The folder Symbio itself is in (its package.json), found from this file in src/ or dist/. */
function symbioRoot(): string | null {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (readJson(path.join(dir, "package.json"))?.name === "symbio") return dir;
    dir = path.dirname(dir);
  }
  return null;
}

/** Loads a module runtime (the Copilot or Claude Agent SDK, or a stand-in for it) from where it was located. */
export async function importRuntime(kind: RuntimeKind): Promise<any> {
  const found = locate(kind);
  // From the computer, the module is still Symbio's SDK (and `program` the computer's).
  if (!found || (found.source === "path" && !found.program)) throw new NotInstalledError(kind);
  return import(pathToFileURL(path.resolve(found.entry)).href);
}

export class NotInstalledError extends Error {
  constructor(readonly kind: RuntimeKind) {
    super(`${RUNTIME_PACKAGES[kind].label} isn't installed. Install it in Settings → Runtimes.`);
  }
}

// ---------------------------------------------------------------- installing

export interface InstallState {
  installing: boolean;
  /** The last lines npm printed, for the card while it works and when it fails. */
  log: string[];
  error: string | null;
  /**
   * How far it got, for a progress bar: what's been downloaded (MB) of about how much, then
   * unpacking. The total is an estimate (measured per runtime), so the bar never claims to be done.
   */
  progress?: { phase: "downloading" | "unpacking"; downloadedMB: number; totalMB: number; startedAt: number };
}

/**
 * Installs a runtime into Symbio's folder: `npm install <package>@<tested version>` in
 * ~/.symbio/runtimes/<kind>, then a manifest saying where it starts. SYMBIO_RUNTIME_INSTALLER can
 * name a module whose `install(kind, dir)` does it instead (the end-to-end tests' stand-in).
 */
export class RuntimeInstaller extends EventEmitter<{ change: [RuntimeKind] }> {
  private states = new Map<RuntimeKind, InstallState>();
  private running = new Map<RuntimeKind, Promise<void>>();

  private onChange(kind: RuntimeKind) {
    this.emit("change", kind);
  }

  state(kind: RuntimeKind): InstallState {
    return this.states.get(kind) ?? { installing: false, log: [], error: null };
  }

  /**
   * Starts installing (or returns the install under way); resolves when it's done. `sdkOnly`: only
   * the SDK of a runtime driven through one (its program is the computer's), without the program.
   */
  install(kind: RuntimeKind, { sdkOnly = false }: { sdkOnly?: boolean } = {}): Promise<void> {
    let job = this.running.get(kind);
    if (!job) {
      job = this.run(kind, sdkOnly && !!RUNTIME_PACKAGES[kind].sdk).finally(() => this.running.delete(kind));
      this.running.set(kind, job);
    }
    return job;
  }

  private async run(kind: RuntimeKind, sdkOnly: boolean) {
    const spec = RUNTIME_PACKAGES[kind];
    const totalMB = sdkOnly ? spec.sdk!.downloadMB : spec.downloadMB;
    const state: InstallState = { installing: true, log: [], error: null, progress: { phase: "downloading", downloadedMB: 0, totalMB, startedAt: Date.now() } };
    this.states.set(kind, state);
    this.onChange(kind);
    const dir = installDir(kind);
    // npm downloads everything into its cache first, then unpacks it into node_modules at the end:
    // a cache of its own, in the install's folder, shows how much has come in (it's deleted after).
    const cache = path.join(dir, ".npm-cache");
    const report = (downloadedMB: number, phase: "downloading" | "unpacking") => {
      const before = state.progress!;
      const next = { ...before, phase, downloadedMB: Math.round(Math.max(before.downloadedMB, downloadedMB)) };
      if (next.phase === before.phase && next.downloadedMB === before.downloadedMB) return;
      state.progress = next;
      this.onChange(kind);
    };
    let idle = 0;
    let last = -1;
    const poll = setInterval(() => {
      void folderMB(cache).then((mb) => {
        if (!state.installing) return;
        // Nothing more coming in, with most of it there: npm is unpacking.
        idle = mb > 0 && mb === last ? idle + 1 : 0;
        last = mb;
        report(mb, mb >= totalMB * 0.97 || (idle >= 3 && mb >= totalMB * 0.5) ? "unpacking" : state.progress!.phase);
      });
    }, 1000);
    try {
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true });
      let entry: string | null;
      const standIn = process.env.SYMBIO_RUNTIME_INSTALLER?.trim();
      if (standIn) {
        entry = await (await import(pathToFileURL(path.resolve(standIn)).href)).install(kind, dir, { sdkOnly, cache, totalMB, progress: report });
      } else {
        await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name: `symbio-runtime-${kind}`, private: true }, null, 2));
        // The program comes in the SDK's optional dependencies (the platform's package): left out.
        // Without install scripts too: leaving out optional packages leaves Copilot's FFI library
        // (koffi) without its prebuilt binaries, and its script then tries to compile it (it isn't
        // used when the SDK starts a program; verified).
        // The cache relative to the folder npm runs in: no path of the human's (spaces, accents) on its command line.
        await npmInstall(dir, `${spec.npm}@${testedVersion(kind)}`, [...(sdkOnly ? ["--omit=optional", "--ignore-scripts"] : []), "--cache", path.relative(dir, cache)], (line) => {
          state.log = [...state.log, line].slice(-12);
          this.onChange(kind);
        });
        entry = spec.entry(path.join(dir, "node_modules", ...spec.npm.split("/")));
        if (entry && existsSync(entry)) await spec.trim?.(path.join(dir, "node_modules"), entry);
      }
      clearInterval(poll);
      await fs.rm(cache, { recursive: true, force: true }).catch(() => {});
      if (!entry || !existsSync(entry)) throw new Error(`${spec.label} was downloaded, but its program isn't where its package says.`);
      await fs.writeFile(manifestFile(kind), JSON.stringify({ kind, npm: spec.npm, version: installedVersion(entry), entry, installedAt: Date.now(), ...(sdkOnly ? { sdkOnly: true } : {}) }, null, 2));
      state.installing = false;
      delete state.progress;
    } catch (err) {
      clearInterval(poll);
      state.installing = false;
      delete state.progress;
      state.error = (err as Error).message;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    } finally {
      this.onChange(kind);
    }
  }

  /** Deletes Symbio's copy (the caller checks nothing uses it and stops it first). */
  async remove(kind: RuntimeKind): Promise<void> {
    if (this.running.has(kind)) throw new Error(`${RUNTIME_PACKAGES[kind].label} is being installed.`);
    // Files of a process that just stopped can stay locked on Windows for a moment.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rm(installDir(kind), { recursive: true, force: true });
        break;
      } catch (err) {
        if (attempt >= 5) throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    this.states.delete(kind);
    this.onChange(kind);
  }
}

/**
 * The environment with the Node.js running Symbio first on the PATH, so `npm` is the one beside
 * it: the one-line installer's private Node.js isn't on the PATH at all.
 */
export function withOwnNode(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  return { ...env, [key]: `${path.dirname(process.execPath)}${path.delimiter}${env[key] ?? ""}` };
}

/**
 * npm's own script beside the Node.js running Symbio (Windows: node_modules\npm\bin; elsewhere
 * lib/node_modules/npm/bin), to run npm with this Node and no shell. Null when it isn't there.
 */
export function npmCliBeside(execPath = process.execPath, platform = process.platform): string | null {
  const base = path.dirname(execPath);
  const file = platform === "win32" ? path.join(base, "node_modules", "npm", "bin", "npm-cli.js") : path.join(base, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  return existsSync(file) ? file : null;
}

/**
 * How npm is started with these arguments. Without a shell when npm's script is beside this Node:
 * on Windows `npm.cmd` needs cmd.exe, which splits arguments at spaces (a cache folder under
 * C:\Users\José Silva broke every runtime install). Otherwise through cmd.exe, each argument quoted.
 */
export function npmLaunch(args: string[], platform = process.platform, cli = npmCliBeside(process.execPath, platform)): { command: string; args: string[]; shell: boolean } {
  if (cli) return { command: process.execPath, args: [cli, ...args], shell: false };
  if (platform !== "win32") return { command: "npm", args, shell: false };
  return { command: "npm.cmd", args: args.map((a) => (/[\s&^|<>()%!"]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a)), shell: true };
}

/** `npm install <spec>` in a folder, with npm's output line by line. */
function npmInstall(dir: string, spec: string, extra: string[], onLine: (line: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    // In the folder itself (cwd), so its path isn't an argument.
    const launch = npmLaunch(["install", spec, "--no-audit", "--no-fund", "--omit=dev", ...extra, "--loglevel=http"]);
    const child = spawn(launch.command, launch.args, {
      cwd: dir,
      shell: launch.shell,
      windowsHide: true,
      env: { ...withOwnNode(process.env), npm_config_update_notifier: "false" },
    });
    let tail = "";
    const read = (chunk: Buffer) => {
      for (const line of chunk.toString().split(/\r?\n/)) if (line.trim()) onLine(line.trim().slice(0, 200));
      tail = (tail + chunk.toString()).slice(-2000);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    const timer = setTimeout(() => child.kill(), 20 * 60_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`npm couldn't run: ${err.message}`));
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`npm couldn't install ${spec}: ${tail.trim().split(/\r?\n/).slice(-4).join(" ").slice(0, 500)}`));
    });
  });
}

/** Where a package is in Symbio's node_modules: by its package.json, or (when it doesn't export it) its main file. */
function packageDir(name: string): string {
  const require = createRequire(import.meta.url);
  try {
    return path.dirname(require.resolve(`${name}/package.json`));
  } catch {
    let dir = path.dirname(require.resolve(name));
    while (readJson(path.join(dir, "package.json"))?.name !== name && path.dirname(dir) !== dir) dir = path.dirname(dir);
    return dir;
  }
}

/** How much a folder holds, in MB (0 when it isn't there yet). */
async function folderMB(dir: string): Promise<number> {
  let bytes = 0;
  const walk = async (d: string): Promise<void> => {
    const entries = await fs.readdir(d, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) bytes += (await fs.stat(full).catch(() => null))?.size ?? 0;
    }
  };
  await walk(dir);
  return bytes / 1_048_576;
}

/** The version in the package.json nearest above a file (the package it belongs to). */
function installedVersion(file: string): string | null {
  let dir = path.dirname(file);
  for (let i = 0; i < 5; i++) {
    const version = readJson(path.join(dir, "package.json"))?.version;
    if (typeof version === "string") return version;
    dir = path.dirname(dir);
  }
  return null;
}

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
