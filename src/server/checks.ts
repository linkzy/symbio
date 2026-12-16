// Project checks: commands the human approves (build, tests, a spellcheck, a link check, a render…)
// that Symbio runs itself in a helper's folder when it reports a task, and again before its work is
// merged. A failure goes back to the helper with the output; nobody takes "it passes" on trust.
// Core may propose a check; only the human approves one, and only approved checks run.

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { newId } from "./store.js";
import { killTreeSync, lowerPriority } from "./machine.js";

export interface Check {
  id: string;
  name: string;
  /** What runs. In a visual check (with pages), what serves the pages while they're taken, if anything. */
  command: string;
  /**
   * A visual check: pages Symbio opens in a headless browser (Chrome or Edge) and takes a screenshot
   * of, as evidence on the task. URLs, or files relative to the check's folder. It fails when a page
   * can't be opened.
   */
  pages?: string[];
  /** Where it runs, relative to the helper's folder (unset: the folder itself). */
  folder?: string;
  /** Time limit in seconds (unset: DEFAULT_CHECK_TIMEOUT). */
  timeout?: number;
  /** Approved by the human. Core's proposals wait for it; unapproved checks never run. */
  approved: boolean;
  proposedBy?: "coordinator";
}

export interface CheckResult {
  name: string;
  ok: boolean;
  exitCode: number | null;
  timedOut?: boolean;
  seconds: number;
  /** The end of what it printed (the part with the errors, usually). */
  output: string;
  /** A visual check's screenshots (absolute paths). */
  images?: string[];
}

/** The latest run of a task's checks. */
export interface CheckRun {
  state: "running" | "passed" | "failed";
  at: number;
  /** "report": when the helper reported the task; "merge": before its work was merged. */
  when: "report" | "merge";
  results: CheckResult[];
  /** What the folder looked like when they ran (git commit and changes), to skip running them again before a merge. */
  snapshot?: string | null;
}

export const DEFAULT_CHECK_TIMEOUT = 600;
const MAX_TIMEOUT = 3 * 3600;
const MAX_CHECKS = 20;
/** Output kept per check (its end). */
const KEEP_OUTPUT = 64 * 1024;
/** Output shown to the helper per failing check. */
const TELL_OUTPUT = 6000;

const ENV = { CI: "1", npm_config_yes: "true", GIT_TERMINAL_PROMPT: "0", PIP_NO_INPUT: "1" };

/** Validates checks from the human (the API); keeps ids of the ones that already exist. */
export function normalizeChecks(input: unknown): Check[] {
  if (!Array.isArray(input)) throw new Error("checks must be a list");
  if (input.length > MAX_CHECKS) throw new Error(`At most ${MAX_CHECKS} checks.`);
  const names = new Set<string>();
  return input.map((raw: any) => {
    const name = String(raw?.name ?? "").trim().slice(0, 80);
    const command = String(raw?.command ?? "").trim();
    const pages = cleanPages(raw?.pages);
    if (!name) throw new Error("Each check needs a name.");
    if (!command && !pages.length) throw new Error(`Check "${name}" needs a command, or pages to take screenshots of.`);
    if (command.length > 2000) throw new Error(`Check "${name}": the command is too long.`);
    if (names.has(name.toLowerCase())) throw new Error(`Two checks are named "${name}".`);
    names.add(name.toLowerCase());
    const folder = cleanFolder(raw?.folder);
    const timeout = raw?.timeout === undefined || raw?.timeout === null || raw?.timeout === "" ? undefined : Number(raw.timeout);
    if (timeout !== undefined && !(Number.isFinite(timeout) && timeout >= 1 && timeout <= MAX_TIMEOUT)) {
      throw new Error(`Check "${name}": the time limit is in seconds, from 1 to ${MAX_TIMEOUT}.`);
    }
    return {
      id: typeof raw?.id === "string" && /^chk_[\w-]+$/.test(raw.id) ? raw.id : newId("chk"),
      name,
      command,
      ...(pages.length ? { pages } : {}),
      ...(folder ? { folder } : {}),
      ...(timeout !== undefined ? { timeout: Math.round(timeout) } : {}),
      approved: raw?.approved !== false,
      ...(raw?.proposedBy === "coordinator" ? { proposedBy: "coordinator" as const } : {}),
    };
  });
}

const MAX_PAGES = 10;

/** A visual check's pages: URLs (http, https) or files inside the helper's folder. */
function cleanPages(value: unknown): string[] {
  const list = (Array.isArray(value) ? value : typeof value === "string" ? value.split(/\r?\n/) : []).map((p) => String(p).trim()).filter(Boolean);
  if (list.length > MAX_PAGES) throw new Error(`At most ${MAX_PAGES} pages in a visual check.`);
  for (const page of list) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(page)) {
      if (!/^https?:\/\//i.test(page)) throw new Error(`"${page}": a page is a web address (http or https) or a file in the helper's folder.`);
    } else if (path.isAbsolute(page) || /^[a-z]:/i.test(page) || page.replace(/\\/g, "/").split("/").includes("..")) {
      throw new Error(`"${page}": a page file is relative to the helper's folder, and inside it.`);
    }
  }
  return list;
}

/** A folder inside the helper's folder: relative, without "..". */
function cleanFolder(value: unknown): string | undefined {
  const folder = String(value ?? "").trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (!folder || folder === ".") return undefined;
  if (path.isAbsolute(folder) || /^[a-z]:/i.test(folder) || folder.split("/").includes("..")) {
    throw new Error(`"${folder}": a check's folder is relative to the helper's folder, and inside it.`);
  }
  return folder;
}

export const approvedChecks = (checks: Check[] | undefined): Check[] => (checks ?? []).filter((c) => c.approved);

/**
 * Runs checks one after the other in a folder; all of them, so the helper hears every failure at once.
 * Visual checks put their screenshots in `shots`.
 */
export async function runChecks(checks: Check[], directory: string, when: CheckRun["when"], snapshot?: string | null, shots?: string): Promise<CheckRun> {
  const results: CheckResult[] = [];
  for (const check of checks) results.push(check.pages?.length ? await runVisualCheck(check, directory, shots ?? path.join(os.tmpdir(), "symbio-screenshots")) : await runCheck(check, directory));
  return { state: results.every((r) => r.ok) ? "passed" : "failed", at: Date.now(), when, results, ...(snapshot !== undefined ? { snapshot } : {}) };
}

/** Checks running now (pids), stopped when Symbio stops so none outlives it (see stopRunningChecks). */
const runningPids = new Set<number>();

/** Stops every check still running (Symbio is shutting down; they run again on the next start). */
export function stopRunningChecks() {
  for (const pid of runningPids) stop(pid);
  runningPids.clear();
}

export function runCheck(check: Check, directory: string): Promise<CheckResult> {
  const started = Date.now();
  const limit = (check.timeout ?? DEFAULT_CHECK_TIMEOUT) * 1000;
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    const keep = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > KEEP_OUTPUT * 2) output = output.slice(-KEEP_OUTPUT);
    };
    const done = (exitCode: number | null, extra = "") => {
      clearTimeout(timer);
      if (child?.pid) runningPids.delete(child.pid);
      resolve({
        name: check.name,
        ok: exitCode === 0 && !timedOut,
        exitCode,
        ...(timedOut ? { timedOut: true } : {}),
        seconds: Math.round((Date.now() - started) / 100) / 10,
        output: (output + extra).slice(-KEEP_OUTPUT),
      });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(check.command, {
        cwd: check.folder ? path.join(directory, check.folder) : directory,
        shell: true,
        windowsHide: true,
        // Its own process group off Windows, so a time limit stops what it started too.
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...ENV },
      });
    } catch (err: any) {
      resolve({ name: check.name, ok: false, exitCode: null, seconds: 0, output: String(err?.message ?? err) });
      return;
    }
    if (child.pid) runningPids.add(child.pid);
    // Like the agents' work: the human's own programs come first.
    void lowerPriority(child.pid);
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const timer = setTimeout(() => {
      timedOut = true;
      stop(child.pid);
    }, limit);
    child.on("error", (err) => done(null, `\n${err.message}`));
    child.on("close", (code) => done(code, timedOut ? `\n[stopped by Symbio after ${limit / 1000} s]` : ""));
  });
}

/**
 * A visual check: starts what serves the pages (the command, if any), waits for each page, takes a
 * screenshot of it with a headless browser, then stops what it started.
 */
export async function runVisualCheck(check: Check, directory: string, shots: string): Promise<CheckResult> {
  const started = Date.now();
  const limit = (check.timeout ?? DEFAULT_CHECK_TIMEOUT) * 1000;
  const cwd = check.folder ? path.join(directory, check.folder) : directory;
  const lines: string[] = [];
  const images: string[] = [];
  let ok = true;
  let server: ReturnType<typeof spawn> | null = null;
  let served = "";
  const result = (extra?: string) => ({
    name: check.name,
    ok,
    exitCode: ok ? 0 : 1,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    output: [served.trim() ? `${check.command}:\n${served.trim().slice(-4000)}\n` : "", ...lines, extra ?? ""].filter(Boolean).join("\n").slice(-KEEP_OUTPUT),
    ...(images.length ? { images } : {}),
  });
  const browser = findBrowser();
  if (!browser) {
    ok = false;
    return result("There's no Chrome or Edge on this computer to take the screenshots with (or set SYMBIO_BROWSER to one).");
  }
  const profile = mkdtempSync(path.join(os.tmpdir(), "symbio-shot-"));
  try {
    if (check.command) {
      server = spawn(check.command, { cwd, shell: true, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...ENV, BROWSER: "none" } });
      if (server.pid) runningPids.add(server.pid);
      void lowerPriority(server.pid);
      const keep = (chunk: Buffer) => (served = (served + chunk.toString("utf8")).slice(-KEEP_OUTPUT));
      server.stdout?.on("data", keep);
      server.stderr?.on("data", keep);
    }
    mkdirSync(shots, { recursive: true });
    for (const [i, page] of (check.pages ?? []).entries()) {
      const left = limit - (Date.now() - started);
      let url: string;
      if (/^https?:\/\//i.test(page)) {
        url = page;
        const why = await reachable(url, Math.max(0, left), () => server?.exitCode !== null && server?.exitCode !== undefined);
        if (why) {
          ok = false;
          lines.push(`${page}: ${why}`);
          continue;
        }
      } else {
        const file = path.resolve(cwd, page);
        if (!existsSync(file)) {
          ok = false;
          lines.push(`${page}: not found in ${cwd}`);
          continue;
        }
        url = pathToFileURL(file).href;
      }
      const out = path.join(shots, `${slug(check.name)}-${i + 1}-${Date.now()}.png`);
      const why = await screenshot(browser, url, out, profile, Math.min(90_000, Math.max(10_000, left)));
      if (why) {
        ok = false;
        lines.push(`${page}: no screenshot (${why})`);
        continue;
      }
      images.push(out);
      lines.push(`${page}: screenshot ${out}`);
    }
  } finally {
    if (server?.pid) {
      runningPids.delete(server.pid);
      stop(server.pid);
    }
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
  return result();
}

/** Waits for a page to answer (what serves it may still be starting). Returns why it didn't, or null. */
async function reachable(url: string, ms: number, gone: () => boolean): Promise<string | null> {
  const until = Date.now() + ms;
  let last = "";
  for (;;) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "follow" });
      await res.arrayBuffer().catch(() => {});
      if (res.status < 500) return null;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = (err as Error).message;
    }
    if (gone()) return `it couldn't be opened (${last}), and the command that serves it ended`;
    if (Date.now() > until) return `it couldn't be opened within the time limit (${last})`;
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** One screenshot with the browser's own headless mode. Returns why it failed, or null. */
function screenshot(browser: string, url: string, out: string, profile: string, timeout: number): Promise<string | null> {
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "--mute-audio",
    // Its own profile: never the human's, and never handed to a browser they have open.
    `--user-data-dir=${profile}`,
    "--window-size=1280,800",
    // Time for scripts and fonts to load before the picture is taken.
    "--virtual-time-budget=5000",
    `--screenshot=${out}`,
    url,
  ];
  return new Promise((resolve) => {
    execFile(browser, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      if (existsSync(out) && statSync(out).size > 0) return resolve(null);
      resolve((err?.message ?? `${stdout}${stderr}`).trim().split("\n")[0] || "the browser wrote no picture");
    });
  });
}

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "page";

/** A Chrome or Edge to take screenshots with (SYMBIO_BROWSER, or where they're installed). */
export function findBrowser(): string | null {
  if (process.env.SYMBIO_BROWSER) return existsSync(process.env.SYMBIO_BROWSER) ? process.env.SYMBIO_BROWSER : null;
  const candidates: string[] = [];
  if (process.platform === "win32") {
    for (const root of [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
      if (!root) continue;
      candidates.push(path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"), path.join(root, "Google", "Chrome", "Application", "chrome.exe"));
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
      for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable"]) candidates.push(path.join(dir, name));
    }
  }
  return candidates.find((c) => existsSync(c)) ?? null;
}

function stop(pid: number | undefined) {
  if (!pid) return;
  if (process.platform === "win32") return killTreeSync(pid);
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // already gone
  }
}

/** What a helper (or core) is told about failed checks: each failure with the end of its output. */
export function describeFailures(run: CheckRun): string {
  return run.results
    .filter((r) => !r.ok)
    .map((r) => {
      const why = r.timedOut ? "took longer than its time limit" : r.exitCode === null ? "couldn't run" : `exited with ${r.exitCode}`;
      const tail = r.output.trim().slice(-TELL_OUTPUT);
      return `Check "${r.name}" failed (${why}, ${r.seconds} s):\n\`\`\`\n${tail || "(no output)"}\n\`\`\``;
    })
    .join("\n\n");
}

export const passedNames = (run: CheckRun): string => run.results.map((r) => r.name).join(", ");
