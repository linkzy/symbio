// Claude Code as an agent runtime, driven through the Claude Agent SDK (docs/claude-api.md).
//
// Unlike OpenCode and Copilot, there is no runtime process holding every session: each open session
// is a Claude Code process of its own (the SDK's `query()`, with its input streamed), started when
// the session is needed and closed when it has been idle a while (it is resumed from its stored
// conversation). Symbio's rules (guard.ts) are applied in a hook before every tool, and Claude
// Code's messages are translated into the vocabulary the team and the chat use (runtime/types.ts).

import { lowerPriority } from "../machine.js";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { emptyUsage, type Usage } from "../costs.js";
import { evaluate, type PermissionRule } from "../guard.js";
import { processTreeMemory } from "../opencode/runtime.js";
import { listSkills } from "../skills.js";
import { computerVersion, findOnPath, importRuntime, locate, NotInstalledError } from "../runtime/install.js";
import type {
  AgentRuntime,
  BackgroundShell,
  ChildSession,
  FileChange,
  NewSession,
  RuntimeEvent,
  RuntimeEvents,
  RuntimeModel,
  RuntimeState,
} from "../runtime/types.js";

/** Models are stored as "<provider>/<id>"; Claude Code's have no provider of their own. */
export const CLAUDE_PROVIDER = "claude";
const NOT_SIGNED_IN = "Claude Code isn't signed in. Sign in from Settings → Agent runtimes.";
/** Symbio's skills reach Claude Code as a local plugin of this name: they are "symbio:<skill>" there. */
const PLUGIN = "symbio";
/** An open session with nothing to do is closed after this long (each is a process of ~165 MB). */
const IDLE_CLOSE_MS = Number(process.env.SYMBIO_CLAUDE_IDLE_SECONDS ?? 600) * 1000;
/** Notes go into the conversation wrapped in this, so the history can show them as notes again. */
const NOTE_OPEN = "<symbio-note>";
const NOTE_CLOSE = "</symbio-note>";
/** Claude Code's tools that change files, and where their file is. */
const EDIT_TOOLS: Record<string, string> = { Edit: "file_path", MultiEdit: "file_path", Write: "file_path", NotebookEdit: "notebook_path" };
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

// What Symbio uses of the SDK, so tests can stand in for it.
export interface ClaudeQuery extends AsyncIterable<any> {
  interrupt(): Promise<unknown>;
  setModel(model?: string): Promise<void>;
  applyFlagSettings(settings: Record<string, unknown>): Promise<void>;
  supportedModels(): Promise<any[]>;
  initializationResult(): Promise<any>;
  accountInfo(): Promise<any>;
  stopTask(taskId: string): Promise<void>;
  close(): void;
}

export interface ClaudeSdk {
  query(params: { prompt: AsyncIterable<any>; options: any }): ClaudeQuery;
  getSessionMessages(sessionId: string, options?: { dir?: string }): Promise<any[]>;
  deleteSession(sessionId: string, options?: { dir?: string }): Promise<void>;
  listSubagents?(sessionId: string, options?: { dir?: string }): Promise<string[]>;
  getSubagentMessages?(sessionId: string, agentId: string, options?: { dir?: string }): Promise<any[]>;
}

/**
 * The SDK where it's installed (runtime/install.ts), or a stand-in module named by
 * SYMBIO_CLAUDE_SDK (the end-to-end tests' tests/e2e/fake-claude.mjs) with the same exports.
 */
const defaultSdk = async (): Promise<ClaudeSdk> => (await importRuntime("claude")) as ClaudeSdk;

/** What Symbio keeps about a session between restarts (Claude Code stores the conversation). */
interface SessionMeta {
  directory: string;
  title: string;
  model: string;
  effort?: string;
  /** Its conversation exists (a first message was sent): it is resumed, not started. */
  started?: boolean;
}

interface Open {
  query: ClaudeQuery;
  push: (message: any) => void;
  end: () => void;
  pid: number | null;
  idleTimer: NodeJS.Timeout | null;
}

interface SessionState {
  permissions: PermissionRule[];
  instructions: Map<string, string>;
  /** The skills it may use (unset: whatever Claude Code finds). */
  skills?: string[];
  /** Instructions, skills or tools changed since it was opened: reopened before its next turn. */
  stale: boolean;
  /** Notes waiting for the session to open (an open one takes them at once). */
  notes: string[];
  /** Ids of the notes sent, whose echo and empty result aren't a turn. */
  noteIds: Set<string>;
  busy: boolean;
  interrupted: boolean;
  turnError: { type: string; message: string } | null;
  /** Prompts sent and not yet in the conversation. */
  queued: Map<string, { text: string; at: number }>;
  turnStartedAt: number;
  /** Usage per model call (message id): Claude Code repeats a call's usage on each of its parts. */
  calls: Map<string, Usage>;
  usageLoaded: boolean;
  contextLimit: number | null;
  /** The model call being streamed, and its text blocks streamed and not yet given whole. */
  streaming: string | null;
  textBlocks: string[];
  /** Commands it started (Claude Code's tasks), by task id. */
  tasks: Map<string, BackgroundShell>;
  /** Messages wait while a prompt is being sent (see prompt). */
  sending: number;
  held: any[];
}

interface OpenQuestion {
  sessionId: string;
  form: { id: string; title: string; fields: any[] };
  questions: any[];
  resolve: (result: any) => void;
}

interface OpenPermission {
  sessionId: string;
  resolve: (decision: { allow: boolean; reason?: string }) => void;
}

/** A sign-in to a Claude account in progress: the page to open. */
export interface ClaudeSignIn {
  url: string;
  startedAt: number;
}

export class ClaudeRuntime extends EventEmitter<RuntimeEvents> implements AgentRuntime {
  readonly kind = "claude";
  readonly label = "Claude Code";
  commitCoauthors?: (directory: string) => boolean;
  state: RuntimeState = "stopped";
  version: string | null = null;
  lastError: string | null = null;
  restarts = 0;
  lastMemory: number | null = null;
  /** Who Claude Code is signed in as ("you@example.com", "Microsoft Foundry"…), or null. */
  login: string | null = null;

  private sdk: ClaudeSdk | null = null;
  private open = new Map<string, Open>();
  private opening = new Map<string, Promise<Open>>();
  private sessions = new Map<string, SessionState>();
  private meta: Record<string, SessionMeta> = {};
  private toolsByFolder = new Map<string, string>();
  private questions = new Map<string, OpenQuestion>();
  private permissionRequests = new Map<string, OpenPermission>();
  private models: { at: number; list: RuntimeModel[] } | null = null;
  private signIn: { process: ChildProcess; info: ClaudeSignIn } | null = null;
  /** How the last sign-in ended, when it didn't work. */
  signInError: string | null = null;

  /**
   * @param home Symbio's folder for Claude Code: what it keeps about sessions, and the plugin its
   *   skills come in. Conversations and the sign-in are Claude Code's own (~/.claude).
   */
  constructor(
    private readonly home: string,
    private readonly loadSdk: () => Promise<ClaudeSdk> = defaultSdk,
  ) {
    super();
  }

  // ---------------------------------------------------------------- process

  async start(): Promise<void> {
    if (this.state === "running" || this.state === "starting") return;
    this.setState("starting");
    try {
      mkdirSync(this.home, { recursive: true });
      this.sdk = await this.loadSdk();
      // The computer's Claude Code: its version decides how MCP servers reach it (programOption).
      const onPath = locate("claude")?.program ? findOnPath("claude") : null;
      if (onPath) await computerVersion(onPath);
      this.meta = readJson(this.metaFile()) ?? {};
      this.writePlugin();
      await this.checkLogin();
      this.setState("running");
    } catch (err) {
      this.sdk = null;
      this.lastError = (err as Error).message;
      this.setState(err instanceof NotInstalledError ? "stopped" : "crashed");
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.cancelSignIn();
    for (const id of [...this.open.keys()]) this.close(id);
    this.opening.clear();
    for (const p of this.permissionRequests.values()) p.resolve({ allow: false, reason: "Symbio stopped." });
    this.permissionRequests.clear();
    for (const q of this.questions.values()) q.resolve({ behavior: "deny", message: "Symbio stopped." });
    this.questions.clear();
    for (const s of this.sessions.values()) s.busy = false;
    this.sdk = null;
    this.setState("stopped");
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
    this.restarts++;
    this.emit("restarted");
  }

  /** There is no runtime process: each open session is one (see pids). */
  get pid(): number | null {
    return this.pids()[0] ?? null;
  }

  /** The Claude Code processes of open sessions (the programs agents start run under them). */
  pids(): number[] {
    return [...this.open.values()].map((o) => o.pid).filter((p): p is number => typeof p === "number");
  }

  async memoryUsage(): Promise<number | null> {
    const pids = this.pids();
    if (!pids.length) return this.state === "running" ? 0 : null;
    let total = 0;
    for (const pid of pids) total += (await processTreeMemory(pid)) ?? 0;
    this.lastMemory = total;
    return total;
  }

  // ---------------------------------------------------------------- models and signing in

  /**
   * Reads who Claude Code is signed in as, and its version and models, from a session opened and
   * closed without a turn (Claude Code answers these before any prompt, docs/claude-api.md).
   */
  async checkLogin(): Promise<string | null> {
    const probe = this.probe();
    try {
      const init = await probe.query.initializationResult();
      if (init?.claude_code_version) this.version = String(init.claude_code_version);
      const account = await probe.query.accountInfo().catch(() => init?.account ?? null);
      this.login = accountLabel(account);
      this.models = this.login ? { at: Date.now(), list: toModels(await probe.query.supportedModels().catch(() => init?.models ?? [])) } : null;
    } finally {
      probe.end();
    }
    this.lastError = this.login ? null : NOT_SIGNED_IN;
    return this.login;
  }

  async listModels(): Promise<RuntimeModel[]> {
    if (!this.models || Date.now() - this.models.at > 5 * 60_000) await this.checkLogin();
    if (!this.login) throw new Error(NOT_SIGNED_IN);
    return this.models?.list ?? [];
  }

  get pendingSignIn(): ClaudeSignIn | null {
    return this.signIn?.info ?? null;
  }

  /**
   * Signs in to a Claude account (`claude auth login`, docs/claude-api.md): it gives a page to open,
   * where the human signs in; it then finishes by itself, or asks for the code the page shows
   * (`sendSignInCode`).
   */
  async beginSignIn(): Promise<ClaudeSignIn> {
    if (this.signIn) return this.signIn.info;
    this.signInError = null;
    const cli = claudeCli();
    if (!cli) throw new Error("Claude Code's program wasn't found where Symbio installed it.");
    const child = spawn(cli.command, [...cli.args, "auth", "login"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: claudeEnv() });
    return new Promise((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`Claude Code didn't give a sign-in page: ${out.trim().slice(-300) || "no answer"}`));
      }, 30_000);
      const read = (d: Buffer) => {
        out += d.toString();
        const url = /https:\/\/\S+/.exec(out)?.[0];
        if (url && !this.signIn) {
          clearTimeout(timer);
          this.signIn = { process: child, info: { url, startedAt: Date.now() } };
          resolve(this.signIn.info);
        }
      };
      child.stdout?.on("data", read);
      child.stderr?.on("data", read);
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        if (this.signIn?.process !== child) return reject(new Error(`Claude Code's sign-in ended: ${out.trim().slice(-300)}`));
        this.signIn = null;
        if (code !== 0) this.signInError = out.trim().split(/\r?\n/).pop()?.slice(0, 300) || "The sign-in didn't complete.";
        if (this.state !== "running") return;
        void this.checkLogin()
          .then(() => {
            if (this.login) this.signInError = null;
          })
          .catch(() => {});
      });
    });
  }

  /** The code the sign-in page showed, when Claude Code asks for it. */
  sendSignInCode(code: string) {
    if (!this.signIn) throw new Error("No sign-in in progress.");
    this.signIn.process.stdin?.write(`${code.trim()}\n`);
  }

  cancelSignIn() {
    const flow = this.signIn;
    this.signIn = null;
    flow?.process.kill();
  }

  // ---------------------------------------------------------------- sessions

  async createSession(opts: NewSession): Promise<string> {
    const id = randomUUID();
    this.toolsByFolder.set(opts.directory, opts.toolsUrl);
    this.meta[id] = { directory: opts.directory, title: opts.title, model: opts.model, ...(opts.effort ? { effort: opts.effort } : {}) };
    this.saveMeta();
    const state = this.state_(id);
    state.permissions = opts.permissions;
    state.skills = opts.skills;
    // Claude Code starts a conversation with its first message: nothing to open until then.
    return id;
  }

  async deleteSession(sessionId: string): Promise<void> {
    const meta = this.meta[sessionId];
    this.close(sessionId);
    this.sessions.delete(sessionId);
    delete this.meta[sessionId];
    this.saveMeta();
    if (meta?.started) await this.api().deleteSession(sessionId, { dir: meta.directory }).catch(() => {});
  }

  async setPermissions(sessionId: string, rules: PermissionRule[]): Promise<void> {
    // Applied by Symbio before each tool (the PreToolUse hook): nothing to send.
    this.state_(sessionId).permissions = rules;
  }

  skillsChanged(): void {
    this.writePlugin();
    for (const [id, state] of this.sessions) if (state.skills && this.live(id)) state.stale = true;
  }

  async setSkills(sessionId: string, skills: string[]): Promise<void> {
    const state = this.state_(sessionId);
    if (state.skills && state.skills.length === skills.length && state.skills.every((s, i) => s === skills[i])) return;
    state.skills = [...skills];
    if (this.live(sessionId)) state.stale = true;
  }

  async setInstruction(sessionId: string, key: string, value: string | null): Promise<void> {
    const state = this.state_(sessionId);
    if ((state.instructions.get(key) ?? null) === value) return;
    if (value === null) state.instructions.delete(key);
    else state.instructions.set(key, value);
    // Claude Code takes its instructions when a session opens: an open one is reopened before its next turn.
    if (this.live(sessionId)) state.stale = true;
  }

  async prompt(sessionId: string, text: string, delivery: "queue" | "steer"): Promise<string | undefined> {
    const state = this.state_(sessionId);
    if (state.stale && this.idle(state)) {
      // Still opening with the old options: let it open, then reopen it with the new ones.
      await this.opening.get(sessionId)?.catch(() => {});
      if (state.stale && this.idle(state)) this.close(sessionId);
    }
    const open = await this.session(sessionId);
    const id = randomUUID();
    state.queued.set(id, { text, at: Date.now() });
    state.sending++;
    try {
      // "now" reaches the running turn after its current step (verified); otherwise it waits for the turn to end.
      open.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, uuid: id, ...(delivery === "steer" ? { priority: "now" } : {}) });
      this.markStarted(sessionId);
      return id;
    } finally {
      // After the caller has seen the result (and marked the agent busy).
      setImmediate(() => {
        if (--state.sending > 0) return;
        for (const m of state.held.splice(0)) this.translate(sessionId, m);
      });
    }
  }

  async note(sessionId: string, text: string): Promise<void> {
    const state = this.state_(sessionId);
    const open = this.open.get(sessionId);
    if (open && !state.stale) this.pushNote(sessionId, open, text);
    else state.notes.push(text);
  }

  /** Into the conversation without a turn (`shouldQuery: false`, verified): the agent reads it on its next one. */
  private pushNote(sessionId: string, open: Open, text: string) {
    const state = this.state_(sessionId);
    const id = randomUUID();
    state.noteIds.add(id);
    open.push({ type: "user", message: { role: "user", content: `${NOTE_OPEN}\n${text}\n${NOTE_CLOSE}` }, parent_tool_use_id: null, uuid: id, shouldQuery: false });
    this.markStarted(sessionId);
  }

  private markStarted(sessionId: string) {
    const meta = this.meta[sessionId];
    if (meta && !meta.started) {
      meta.started = true;
      this.saveMeta();
    }
  }

  async interrupt(sessionId: string): Promise<void> {
    const open = this.open.get(sessionId);
    const state = this.sessions.get(sessionId);
    if (!open || !state?.busy) return;
    state.interrupted = true;
    this.dropWaiting(sessionId, "The turn was interrupted.");
    await open.query.interrupt().catch(() => {});
  }

  /** Questions and permissions the session waits on end with its turn (or its process). */
  private dropWaiting(sessionId: string, reason: string) {
    for (const [id, p] of this.permissionRequests) {
      if (p.sessionId !== sessionId) continue;
      this.permissionRequests.delete(id);
      p.resolve({ allow: false, reason });
    }
    for (const [id, q] of this.questions) {
      if (q.sessionId !== sessionId) continue;
      this.questions.delete(id);
      q.resolve({ behavior: "deny", message: reason });
    }
  }

  async switchModel(sessionId: string, model: string, effort?: string | null): Promise<void> {
    const meta = this.meta[sessionId];
    if (!meta) throw new Error(`Unknown Claude Code session ${sessionId}.`);
    meta.model = model;
    if (effort) meta.effort = effort;
    else delete meta.effort;
    this.saveMeta();
    const open = this.open.get(sessionId);
    if (!open) return;
    try {
      await open.query.setModel(modelId(model));
      // null goes back to the model's default level.
      await open.query.applyFlagSettings({ effortLevel: effort ?? null });
    } catch {
      this.state_(sessionId).stale = true;
    }
  }

  async queued(sessionId: string): Promise<string[]> {
    return [...(this.sessions.get(sessionId)?.queued.keys() ?? [])];
  }

  /** Claude Code has no public way to take a sent message back (docs/claude-api.md). */
  async cancelQueued(): Promise<boolean> {
    return false;
  }

  // ---------------------------------------------------------------- questions and permissions

  async forms(sessionId: string): Promise<any[]> {
    return [...this.questions.values()].filter((q) => q.sessionId === sessionId).map((q) => q.form);
  }

  async answerForm(sessionId: string, formId: string, answer: Record<string, unknown>): Promise<void> {
    const q = this.questions.get(formId);
    if (!q || q.sessionId !== sessionId) throw new Error("That question is no longer open.");
    this.questions.delete(formId);
    // Answers by question text (verified: the model reads them back).
    const answers: Record<string, string> = {};
    q.questions.forEach((question, i) => {
      const value = answer[`q${i}`];
      answers[String(question.question)] = Array.isArray(value) ? value.join(", ") : String(value ?? "");
    });
    q.resolve({ behavior: "allow", updatedInput: { questions: q.questions, answers } });
  }

  async answerPermission(sessionId: string, requestId: string, decision: "once" | "reject", message?: string | null): Promise<void> {
    const p = this.permissionRequests.get(requestId);
    if (!p || p.sessionId !== sessionId) return;
    this.permissionRequests.delete(requestId);
    p.resolve(decision === "once" ? { allow: true } : { allow: false, reason: message || "The human refused this." });
    this.emitEvent(sessionId, "permission.replied", { requestID: requestId });
  }

  // ---------------------------------------------------------------- history, usage, changes

  async history(sessionId: string): Promise<any[]> {
    return toHistory(await this.messages(sessionId));
  }

  async historyPage(sessionId: string, limit: number, before?: string): Promise<{ messages: any[]; hasMore: boolean }> {
    const all = await this.history(sessionId);
    const at = before ? all.findIndex((m) => m.id === before) : -1;
    const end = at < 0 ? all.length : at;
    const start = Math.max(0, end - limit);
    return { messages: all.slice(start, end), hasMore: start > 0 };
  }

  async sessionUsage(sessionId: string): Promise<Usage | null> {
    const state = this.state_(sessionId);
    if (!state.usageLoaded) {
      // From the stored conversation once (after a restart), then counted as calls come.
      for (const m of await this.messages(sessionId).catch(() => [] as any[])) if (!m?.parent_tool_use_id) countCall(state.calls, m.message);
      state.usageLoaded = true;
    }
    return sumCalls(state.calls);
  }

  /** Claude Code's sub-agents (its Task tool) keep conversations of their own, with their usage. */
  async childSessions(sessionId: string): Promise<ChildSession[]> {
    const sdk = this.api();
    const meta = this.meta[sessionId];
    if (!sdk.listSubagents || !sdk.getSubagentMessages || !meta?.started) return [];
    const out: ChildSession[] = [];
    for (const agentId of await sdk.listSubagents(sessionId, { dir: meta.directory }).catch(() => [] as string[])) {
      const calls = new Map<string, Usage>();
      let model: string | null = null;
      for (const m of await sdk.getSubagentMessages(sessionId, agentId, { dir: meta.directory }).catch(() => [] as any[])) {
        countCall(calls, m?.message);
        const used = m?.message?.model;
        if (typeof used === "string" && used !== "<synthetic>") model = `${CLAUDE_PROVIDER}/${used}`;
      }
      out.push({ id: `${sessionId}:${agentId}`, model, usage: sumCalls(calls) });
    }
    return out;
  }

  /**
   * Claude Code keeps no diff of a session: the files the turns from `from` to `to` edited, with what
   * each edit changed, from the edit tools' calls in the conversation (docs/claude-api.md).
   */
  async changes(sessionId: string, from: string, to: string): Promise<FileChange[]> {
    const directory = this.meta[sessionId]?.directory ?? "";
    return changesBetween(await this.messages(sessionId), from, to, directory);
  }

  // ---------------------------------------------------------------- tools and processes

  async ensureTools(directory: string, url: string, force?: boolean): Promise<void> {
    // Claude Code's MCP servers are per session, given when one opens.
    if (this.toolsByFolder.get(directory) === url && !force) return;
    this.toolsByFolder.set(directory, url);
    for (const [id, meta] of Object.entries(this.meta)) if (samePath(meta.directory, directory) && this.live(id)) this.state_(id).stale = true;
  }

  /** Commands the folder's open sessions started that still run (Claude Code's tasks; ids "<session>:<task>"). */
  async shells(directory: string): Promise<BackgroundShell[]> {
    const out: BackgroundShell[] = [];
    for (const [id, state] of this.sessions) {
      const dir = this.meta[id]?.directory;
      if (!dir || !samePath(dir, directory) || !this.open.has(id)) continue;
      out.push(...[...state.tasks.values()].filter((t) => t.running));
    }
    return out;
  }

  async stopShell(_directory: string, id: string): Promise<void> {
    const at = id.lastIndexOf(":");
    const sessionId = at > 0 ? id.slice(0, at) : "";
    const open = this.open.get(sessionId);
    const task = this.sessions.get(sessionId)?.tasks.get(id.slice(at + 1));
    if (!open || !task?.running) throw new Error(`No background process "${id}".`);
    await open.query.stopTask(id.slice(at + 1));
  }

  // ---------------------------------------------------------------- internals

  private api(): ClaudeSdk {
    if (this.sdk && (this.state === "running" || this.state === "starting")) return this.sdk;
    throw new Error(`${this.label} is not running (${this.state})`);
  }

  private metaFile = () => path.join(this.home, "sessions.json");

  private saveMeta() {
    try {
      writeFileSync(this.metaFile(), JSON.stringify(this.meta, null, 2));
    } catch (err) {
      console.error("[claude] couldn't save its sessions:", (err as Error).message);
    }
  }

  private pluginDir = () => path.join(this.home, "plugin");

  /**
   * Symbio's skills as a Claude Code plugin: links to each skill's folder (verified: Claude Code
   * follows them). Each session is then limited to its own (`skills: ["symbio:<name>"]`).
   */
  private writePlugin() {
    const dir = this.pluginDir();
    try {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
      mkdirSync(path.join(dir, "skills"), { recursive: true });
      writeFileSync(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: PLUGIN, version: "1.0.0", description: "Symbio's skills" }, null, 2));
      for (const s of listSkills()) {
        const link = path.join(dir, "skills", s.name);
        try {
          symlinkSync(s.dir, link, process.platform === "win32" ? "junction" : "dir");
        } catch {
          cpSync(s.dir, link, { recursive: true });
        }
      }
    } catch (err) {
      console.error("[claude] couldn't prepare Symbio's skills:", (err as Error).message);
    }
  }

  private state_(sessionId: string): SessionState {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = {
        permissions: [],
        instructions: new Map(),
        stale: false,
        notes: [],
        noteIds: new Set(),
        busy: false,
        interrupted: false,
        turnError: null,
        queued: new Map(),
        turnStartedAt: 0,
        calls: new Map(),
        usageLoaded: false,
        contextLimit: null,
        streaming: null,
        textBlocks: [],
        tasks: new Map(),
        sending: 0,
        held: [],
      };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  private async messages(sessionId: string): Promise<any[]> {
    const meta = this.meta[sessionId];
    if (!meta?.started) return [];
    return this.api().getSessionMessages(sessionId, { dir: meta.directory });
  }

  /** A session opened for questions only (sign-in, version, models), with no prompt and nothing stored. */
  private probe(): { query: ClaudeQuery; end: () => void } {
    const input = inputStream();
    const query = this.api().query({ prompt: input.stream, options: { cwd: this.home, settingSources: ["user"], persistSession: false, env: claudeEnv(), ...programOption() } });
    return {
      query,
      end: () => {
        input.end();
        try {
          query.close();
        } catch {
          // already gone
        }
      },
    };
  }

  /** The session's options, as Claude Code takes them when it opens. */
  private options(sessionId: string, meta: SessionMeta, state: SessionState, onSpawn: (pid: number) => void) {
    const url = this.toolsByFolder.get(meta.directory);
    const instructions = [...state.instructions.values()].join("\n\n");
    const coauthors = this.commitCoauthors?.(meta.directory) ?? false;
    return {
      cwd: meta.directory,
      ...(meta.started ? { resume: sessionId } : { sessionId }),
      model: modelId(meta.model),
      ...(meta.effort ? { effort: meta.effort } : {}),
      title: meta.title,
      // Claude Code's own instructions, then Symbio's. Not snapshotted: a resumed session takes
      // Symbio's current ones (verified, docs/claude-api.md).
      systemPrompt: { type: "preset", preset: "claude_code", ...(instructions ? { append: instructions } : {}), snapshot: false },
      // The human's Claude Code settings and the project's (CLAUDE.md, .claude/), as Claude Code would.
      settingSources: ["user", "project", "local"],
      // Claude Code adds its own trailer to commits unless told not to.
      ...(coauthors ? {} : { settings: { attribution: { commit: "", pr: "" } } }),
      plugins: [{ type: "local", path: this.pluginDir() }],
      ...(state.skills ? { skills: state.skills.map((s) => `${PLUGIN}:${s}`) } : {}),
      mcpServers: url ? { symbio: { type: "http", url, headers: { "x-symbio-session": sessionId } } } : {},
      // A hook that fails or times out would let the tool run ("continue", the SDK's default): it
      // blocks instead, and waits as long as the human takes to answer an "ask".
      hooks: { PreToolUse: [{ hooks: [(input: any) => this.onPreToolUse(sessionId, input)], timeout: 7 * 24 * 3600, onFailure: "block" }] },
      canUseTool: (name: string, input: any) => this.onCanUseTool(sessionId, name, input),
      includePartialMessages: true,
      // Echoes each message as it joins the conversation: a queued prompt being delivered.
      extraArgs: { "replay-user-messages": null },
      env: claudeEnv(),
      ...programOption(),
      spawnClaudeCodeProcess: (o: any) => {
        // A Claude Code that's a script (npm's) runs with the Node running Symbio, which may not be on the PATH.
        const child = spawn(o.command === "node" ? process.execPath : o.command, o.args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, signal: o.signal });
        if (child.pid) onSpawn(child.pid);
        return child;
      },
    };
  }

  /** An open session, opening it (after a restart, idle, or with new instructions) when needed. */
  private async session(sessionId: string): Promise<Open> {
    const live = this.open.get(sessionId);
    if (live) return live;
    let pending = this.opening.get(sessionId);
    if (!pending) {
      pending = (async () => {
        const meta = this.meta[sessionId];
        if (!meta) throw new Error(`Unknown Claude Code session ${sessionId}.`);
        const state = this.state_(sessionId);
        // Cleared before the options are read: a change while it opens marks it stale again.
        state.stale = false;
        const input = inputStream();
        const open: Open = { query: null as unknown as ClaudeQuery, push: input.push, end: input.end, pid: null, idleTimer: null };
        open.query = this.api().query({
          prompt: input.stream,
          options: this.options(sessionId, meta, state, (pid) => {
            open.pid = pid;
            // Agents' commands run under it: at low priority, the computer stays usable (machine.ts).
            void lowerPriority(pid);
          }),
        });
        this.open.set(sessionId, open);
        void this.pump(sessionId, open);
        for (const note of state.notes.splice(0)) this.pushNote(sessionId, open, note);
        return open;
      })().finally(() => this.opening.delete(sessionId));
      this.opening.set(sessionId, pending);
    }
    return pending;
  }

  /** Nothing in flight: no turn, and nothing sent it hasn't taken yet (closing would lose it). */
  private idle(state: SessionState): boolean {
    return !state.busy && state.queued.size === 0 && state.noteIds.size === 0;
  }

  /** Open, or being opened: a change to its options needs a reopen. */
  private live(sessionId: string): boolean {
    return this.open.has(sessionId) || this.opening.has(sessionId);
  }

  private close(sessionId: string) {
    const open = this.open.get(sessionId);
    if (!open) return;
    this.open.delete(sessionId);
    if (open.idleTimer) clearTimeout(open.idleTimer);
    open.end();
    try {
      open.query.close();
    } catch {
      // already gone
    }
    const state = this.sessions.get(sessionId);
    if (state) for (const t of state.tasks.values()) t.running = false;
  }

  /** Nothing to do for a while (no turn, no command running): its process goes; it reopens when needed. */
  private scheduleIdleClose(sessionId: string) {
    const open = this.open.get(sessionId);
    if (!open) return;
    if (open.idleTimer) clearTimeout(open.idleTimer);
    open.idleTimer = setTimeout(() => {
      const state = this.sessions.get(sessionId);
      if (this.open.get(sessionId) !== open) return;
      const waiting = [...this.permissionRequests.values(), ...this.questions.values()].some((w) => w.sessionId === sessionId);
      if (!state || state.busy || state.queued.size || waiting || [...state.tasks.values()].some((t) => t.running)) return this.scheduleIdleClose(sessionId);
      this.close(sessionId);
    }, IDLE_CLOSE_MS);
    open.idleTimer.unref?.();
  }

  /** Reads the session's messages as they come, until it closes. */
  private async pump(sessionId: string, open: Open) {
    let failure: string | null = null;
    try {
      for await (const m of open.query) {
        const state = this.state_(sessionId);
        if (state.sending > 0) state.held.push(m);
        else this.translate(sessionId, m);
      }
    } catch (err) {
      failure = (err as Error).message;
    }
    if (this.open.get(sessionId) !== open) return; // closed on purpose
    this.open.delete(sessionId);
    if (open.idleTimer) clearTimeout(open.idleTimer);
    const state = this.state_(sessionId);
    for (const t of state.tasks.values()) t.running = false;
    if (failure) console.error(`[claude] session ${sessionId} ended: ${failure}`);
    this.dropWaiting(sessionId, "Claude Code stopped.");
    // A turn under way, or a prompt it hadn't taken yet (it died first): the turn failed, or the agent would stay busy.
    if (state.busy || state.queued.size) {
      state.busy = false;
      state.queued.clear();
      state.noteIds.clear();
      this.emitEvent(sessionId, "session.execution.failed", { error: { type: "error", message: failure ?? "Claude Code stopped." } });
    }
  }

  private emitEvent(sessionId: string, type: string, data: Record<string, unknown> = {}) {
    const event: RuntimeEvent = { id: randomUUID(), type, data: { sessionID: sessionId, ...data } };
    this.emit("event", event);
  }

  private started(sessionId: string) {
    const state = this.state_(sessionId);
    if (state.busy) return;
    state.busy = true;
    state.interrupted = false;
    state.turnError = null;
    state.turnStartedAt = Date.now();
    const open = this.open.get(sessionId);
    if (open?.idleTimer) clearTimeout(open.idleTimer);
    this.emitEvent(sessionId, "session.execution.started");
  }

  /** Claude Code's messages in the vocabulary of runtime/types.ts. */
  private translate(sessionId: string, m: any) {
    const state = this.state_(sessionId);
    // A sub-agent's own steps (Claude Code's Task tool) aren't the agent's: its result comes as the tool's.
    if (m?.parent_tool_use_id) return;
    switch (m?.type) {
      case "user": {
        const id = typeof m.uuid === "string" ? m.uuid : null;
        if (m.isReplay) {
          if (id && state.noteIds.delete(id)) return;
          if (id && state.queued.delete(id)) this.emitEvent(sessionId, "session.inbox.delivered", { inboxID: id });
          this.started(sessionId);
          return;
        }
        for (const block of Array.isArray(m.message?.content) ? m.message.content : []) {
          if (block?.type !== "tool_result") continue;
          if (block.is_error) this.emitEvent(sessionId, "session.tool.failed", { id: block.tool_use_id, error: { message: resultText(block.content) || "The step failed." } });
          else this.emitEvent(sessionId, "session.tool.success", { id: block.tool_use_id, content: [{ type: "text", text: resultText(block.content) }] });
        }
        return;
      }
      case "stream_event": {
        const e = m.event;
        if (e?.type === "message_start") {
          state.streaming = String(e.message?.id ?? randomUUID());
          state.textBlocks = [];
        } else if (e?.type === "content_block_start" && e.content_block?.type === "text") {
          this.started(sessionId);
          const id = `${state.streaming}:${e.index ?? 0}`;
          state.textBlocks.push(id);
          this.emitEvent(sessionId, "session.text.started", { assistantMessageID: id });
        } else if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") {
          this.emitEvent(sessionId, "session.text.delta", { assistantMessageID: `${state.streaming}:${e.index ?? 0}`, delta: e.delta.text ?? "" });
        } else if (e?.type === "content_block_delta" && e.delta?.type === "thinking_delta") {
          this.emitEvent(sessionId, "session.reasoning.delta", { assistantMessageID: `${state.streaming}:${e.index ?? 0}`, delta: e.delta.thinking ?? "" });
        }
        return;
      }
      case "assistant": {
        this.started(sessionId);
        const msg = m.message ?? {};
        if (m.error) state.turnError = { type: String(m.error), message: textOf(msg.content) || String(m.error) };
        if (msg.model === "<synthetic>") return;
        for (const block of Array.isArray(msg.content) ? msg.content : []) {
          if (block?.type === "text" && block.text) {
            // The block streamed just before (Claude Code gives each block whole once it's done).
            const id = (msg.id === state.streaming ? state.textBlocks.shift() : undefined) ?? `${msg.id ?? m.uuid}:text`;
            this.emitEvent(sessionId, "session.text.ended", { assistantMessageID: id, text: block.text });
          } else if (block?.type === "tool_use") {
            const name = toolName(block.name);
            this.emitEvent(sessionId, "session.tool.input.started", { id: block.id, name });
            this.emitEvent(sessionId, "session.tool.called", { id: block.id, name, input: block.input });
          }
        }
        if (countCall(state.calls, msg)) {
          this.emitEvent(sessionId, "session.usage.updated");
          const u = msg.usage ?? {};
          const tokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
          if (tokens) this.emitEvent(sessionId, "session.context.updated", { tokens, limit: state.contextLimit });
        }
        return;
      }
      case "system": {
        if (m.subtype === "api_retry") {
          this.emitEvent(sessionId, "session.retry", { attempt: m.attempt, error: { message: String(m.error ?? "retrying"), status: m.error_status ?? undefined } });
        } else if (m.subtype === "task_started" && m.task_id) {
          state.tasks.set(String(m.task_id), { id: `${sessionId}:${m.task_id}`, command: String(m.description ?? ""), started: Date.now(), running: true, sessionId });
        } else if (m.subtype === "task_notification" && m.task_id) {
          const task = state.tasks.get(String(m.task_id));
          if (task) task.running = false;
          if (state.tasks.size > 50) for (const [k, t] of state.tasks) if (!t.running) state.tasks.delete(k);
        }
        return;
      }
      case "result": {
        for (const u of Object.values<any>(m.modelUsage ?? {})) if (typeof u?.contextWindow === "number") state.contextLimit = u.contextWindow;
        const errors: string[] = Array.isArray(m.errors) ? m.errors.map(String) : [];
        if (errors.some((e) => /no conversation found/i.test(e))) {
          // Its stored conversation is gone (Claude Code's folder was cleared): it starts anew next time.
          const meta = this.meta[sessionId];
          if (meta?.started) {
            meta.started = false;
            this.saveMeta();
          }
          state.turnError = { type: "error", message: `${errors.join("; ")}. Its conversation is gone; the next message starts a new one.` };
          // What it was sent goes with the next message, as notes.
          state.notes.push(...[...state.queued.values()].map((q) => q.text));
          setImmediate(() => this.close(sessionId));
        }
        if (!state.busy) {
          // A note's (it ran no turn); but a prompt that failed before its turn began (verified: a
          // session that can't be resumed) ends as a failed turn.
          if (!m.is_error || !state.queued.size) return;
          const pending = state.turnError;
          this.started(sessionId);
          state.turnError = pending ?? { type: String(m.subtype ?? "error"), message: errors.join("; ") || String(m.result ?? "The turn failed.") };
        }
        const aborted = state.interrupted;
        const failed = !aborted && (m.is_error || m.subtype !== "success");
        const error = aborted
          ? { type: "aborted", message: "The turn was interrupted." }
          : failed
            ? (state.turnError ?? { type: String(m.subtype ?? "error"), message: String(m.result ?? ((m.errors ?? []).join("; ") || "The turn failed.")) })
            : null;
        // Prompts sent before this turn began were taken into it (Claude Code joins waiting ones).
        for (const [id, q] of state.queued) if (q.at <= state.turnStartedAt) state.queued.delete(id);
        state.busy = false;
        state.interrupted = false;
        state.turnError = null;
        this.emitEvent(sessionId, error ? "session.execution.failed" : "session.execution.succeeded", error ? { error } : {});
        // New instructions waited for the turn to end: it reopens with them for the next.
        if (state.stale && this.idle(state)) setImmediate(() => state.stale && this.idle(state) && this.close(sessionId));
        else this.scheduleIdleClose(sessionId);
        return;
      }
    }
  }

  /** Before every tool (verified: also commands and reads Claude Code wouldn't ask about): Symbio's rules decide. */
  private async onPreToolUse(sessionId: string, input: any): Promise<any> {
    // Its question tool goes on to canUseTool, where the human's answers are given back.
    if (input?.tool_name === "AskUserQuestion") return {};
    const call = permissionCall(input?.tool_name, input?.tool_input);
    const decision = call ? await this.decide(sessionId, call) : { allow: true };
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: decision.allow ? "allow" : "deny",
        ...(decision.allow ? {} : { permissionDecisionReason: decision.reason ?? "Symbio blocks this." }),
      },
    };
  }

  /**
   * Claude Code asks its host: the agent's questions to the human. Anything else was decided by the
   * hook; should Claude Code ask anyway, the rules decide again rather than letting it through.
   */
  private async onCanUseTool(sessionId: string, name: string, input: any): Promise<any> {
    if (name !== "AskUserQuestion") {
      const call = permissionCall(name, input);
      const decision = call ? await this.decide(sessionId, call) : { allow: true };
      return decision.allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: decision.reason ?? "Symbio blocks this." };
    }
    const questions: any[] = Array.isArray(input?.questions) ? input.questions : [];
    const id = randomUUID();
    const fields = questions.map((q, i) => {
      const options = Array.isArray(q?.options) ? q.options.map((o: any) => ({ value: String(o?.label ?? ""), label: String(o?.label ?? "") })) : [];
      return {
        key: `q${i}`,
        type: q?.multiSelect ? "array" : "string",
        title: String(q?.question ?? ""),
        required: true,
        ...(options.length ? { options, custom: true } : {}),
      };
    });
    const title = questions.length === 1 ? String(questions[0]?.question ?? "") : "Questions";
    return new Promise((resolve) => this.questions.set(id, { sessionId, form: { id, title, fields }, questions, resolve }));
  }

  /** The rules' answer for a call; "ask" waits for the human (or Symbio answers for them, permissions.ts). */
  private async decide(sessionId: string, call: { action: string; resources: string[] }): Promise<{ allow: boolean; reason?: string }> {
    const { effect } = evaluate(this.state_(sessionId).permissions, call.action, call.resources);
    if (effect === "allow") return { allow: true };
    if (effect === "deny") return { allow: false, reason: `Symbio blocks this (${call.action}: ${call.resources.join("; ")}). Your instructions say what to do instead.` };
    const id = randomUUID();
    return new Promise((resolve) => {
      this.permissionRequests.set(id, { sessionId, resolve });
      this.emitEvent(sessionId, "permission.asked", { id, action: call.action, resources: call.resources, save: [] });
    });
  }

  private setState(state: RuntimeState) {
    if (this.state === state) return;
    this.state = state;
    this.emit("state", state);
  }
}

// ---------------------------------------------------------------- helpers

/** A prompt stream for `query()`: messages are pushed into it; ending it ends the session's input. */
function inputStream() {
  const queue: any[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  async function* stream() {
    for (;;) {
      while (queue.length) yield queue.shift();
      if (ended) return;
      await new Promise<void>((r) => (wake = r));
      wake = null;
    }
  }
  return {
    stream: stream(),
    push(message: any) {
      queue.push(message);
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
  };
}

/** The environment Claude Code runs in: Symbio's, minus what says it runs inside another Claude Code. */
function claudeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CLAUDECODE;
  return env;
}

/** Who the account is, for people; null when Claude Code isn't signed in (verified: tokenSource "none"). */
export function accountLabel(account: any): string | null {
  if (!account) return null;
  const provider = String(account.apiProvider ?? "firstParty");
  const names: Record<string, string> = {
    foundry: "Microsoft Foundry",
    bedrock: "Amazon Bedrock",
    vertex: "Google Vertex AI",
    anthropicAws: "Claude on AWS",
    anthropicGoogleCloud: "Claude on Google Cloud",
    gateway: "an LLM gateway",
  };
  if (provider !== "firstParty") return names[provider] ?? provider;
  if (account.email) return String(account.email);
  if (account.apiKeySource && account.apiKeySource !== "none") return "an Anthropic API key";
  if (account.tokenSource && account.tokenSource !== "none") return "a Claude account";
  return null;
}

/**
 * Claude Code's models as Symbio lists them. It lists aliases ("sonnet", "opus") with the model each
 * resolves to (a deployment's name on Microsoft Foundry): Symbio keeps the resolved id, so a stored
 * model doesn't move when an alias does, and prices can be matched by name.
 */
export function toModels(list: any[]): RuntimeModel[] {
  const out: RuntimeModel[] = [];
  const seen = new Set<string>();
  for (const m of Array.isArray(list) ? list : []) {
    if (!m?.value || m.value === "default") continue;
    const id = String(m.resolvedModel ?? m.value);
    if (seen.has(id)) continue;
    seen.add(id);
    const name = String(m.displayName ?? id);
    out.push({
      providerID: CLAUDE_PROVIDER,
      id,
      name,
      efforts: m.supportsEffort !== false && Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.map(String) : [],
      raw: { ...m, providerID: CLAUDE_PROVIDER, id, name, capabilities: { input: ["text", "image"] } },
    });
  }
  return out;
}

/** "claude/claude-sonnet-5-5" → "claude-sonnet-5-5". */
export function modelId(ref: string): string {
  return ref.startsWith(`${CLAUDE_PROVIDER}/`) ? ref.slice(CLAUDE_PROVIDER.length + 1) : ref;
}

/** Tool names as the chat knows them: Symbio's MCP tools as "symbio_<tool>", the question tool as "question". */
export function toolName(name: unknown): string {
  const n = String(name ?? "tool");
  const mcp = /^mcp__symbio__(.+)$/.exec(n);
  if (mcp) return `symbio_${mcp[1]}`;
  if (n === "AskUserQuestion") return "question";
  return n;
}

/** A tool call as Symbio's rules see it (action + resources); null for ones no rule covers. */
export function permissionCall(tool: unknown, input: any): { action: string; resources: string[] } | null {
  const name = String(tool ?? "");
  if (SHELL_TOOLS.has(name)) return { action: "shell", resources: [String(input?.command ?? "")] };
  if (EDIT_TOOLS[name]) return { action: "edit", resources: [String(input?.[EDIT_TOOLS[name]] ?? "")] };
  if (name === "Read") return { action: "read", resources: [String(input?.file_path ?? "")] };
  // Symbio's own tools, searching, web reads, sub-agents.
  return null;
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c: any) => (typeof c?.text === "string" ? c.text : c?.type === "tool_reference" ? String(c.tool_name ?? "") : "")).join("\n");
}

const textOf = (content: unknown): string =>
  Array.isArray(content) ? content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n") : typeof content === "string" ? content : "";

/** Counts a model call's usage once (each of its parts repeats it); true when the totals changed. */
function countCall(calls: Map<string, Usage>, msg: any): boolean {
  const u = msg?.usage;
  if (!u || msg?.role !== "assistant" || msg?.model === "<synthetic>" || !msg?.id) return false;
  const usage: Usage = {
    ...emptyUsage(),
    input: u.input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? 0,
  };
  const before = calls.get(String(msg.id));
  calls.set(String(msg.id), usage);
  return !before || before.input !== usage.input || before.output !== usage.output || before.cacheRead !== usage.cacheRead || before.cacheWrite !== usage.cacheWrite;
}

function sumCalls(calls: Map<string, Usage>): Usage {
  const total = emptyUsage();
  for (const u of calls.values()) {
    total.input += u.input;
    total.output += u.output;
    total.cacheRead += u.cacheRead;
    total.cacheWrite += u.cacheWrite;
  }
  return total;
}

/** A note as stored (see note) → its text; null for other messages. */
export function noteText(content: unknown): string | null {
  const text = typeof content === "string" ? content : Array.isArray(content) && content.length === 1 && content[0]?.type === "text" ? String(content[0].text) : null;
  const t = text?.trim();
  if (!t || !t.startsWith(NOTE_OPEN) || !t.endsWith(NOTE_CLOSE)) return null;
  return t.slice(NOTE_OPEN.length, t.length - NOTE_CLOSE.length).trim();
}

/** A prompt's text (written by the human or Symbio), or null for tool results. */
function promptText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.some((c: any) => c?.type === "tool_result")) return null;
  const text = content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n");
  return text || null;
}

/**
 * A session's stored messages as conversation messages, in the shape the chat reads (OpenCode's):
 * user messages, notes, and one assistant message per turn with its text, reasoning and tool parts.
 */
export function toHistory(messages: any[]): any[] {
  const out: any[] = [];
  let assistant: any = null;
  let model: string | null = null;
  const tools = new Map<string, any>();
  const turn = (id: string) => {
    if (!assistant) {
      assistant = { id, type: "assistant", content: [] };
      out.push(assistant);
    }
    return assistant;
  };
  for (const m of messages) {
    if (m?.parent_tool_use_id) continue;
    const msg = m?.message ?? {};
    const id = String(m?.uuid ?? randomUUID());
    if (m?.type === "user") {
      const note = noteText(msg.content);
      if (note !== null) {
        out.push({ id, type: "synthetic", text: note });
        continue;
      }
      const text = promptText(msg.content);
      if (text !== null) {
        // Claude Code's marker after an interrupted turn isn't the human's.
        if (/^\[Request interrupted by user/.test(text)) continue;
        assistant = null;
        out.push({ id, type: "user", text });
        continue;
      }
      for (const block of Array.isArray(msg.content) ? msg.content : []) {
        const part = block?.type === "tool_result" ? tools.get(block.tool_use_id) : undefined;
        if (!part) continue;
        part.state = block.is_error
          ? { ...part.state, status: "error", error: { message: resultText(block.content) || "The step failed." } }
          : { ...part.state, status: "completed", content: [{ type: "text", text: resultText(block.content) }] };
      }
      continue;
    }
    if (m?.type !== "assistant") continue;
    if (msg.model === "<synthetic>") {
      // Claude Code's own message about a failure ("API Error: …").
      const text = textOf(msg.content);
      if (text) turn(id).error = { message: text };
      continue;
    }
    if (typeof msg.model === "string" && model && msg.model !== model) {
      assistant = null;
      out.push({ id: `${id}:model`, type: "model-switched", model: { providerID: CLAUDE_PROVIDER, id: msg.model } });
    }
    if (typeof msg.model === "string") model = msg.model;
    for (const block of Array.isArray(msg.content) ? msg.content : []) {
      if (block?.type === "text" && block.text) turn(id).content.push({ type: "text", text: block.text });
      else if (block?.type === "thinking" && block.thinking) turn(id).content.push({ type: "reasoning", text: block.thinking });
      else if (block?.type === "tool_use") {
        const part = { type: "tool", name: toolName(block.name), state: { status: "running", input: block.input } as any };
        tools.set(block.id, part);
        turn(id).content.push(part);
      }
    }
  }
  return out.filter((m) => m.type !== "assistant" || m.content.length || m.error);
}

const fileKey = (directory: string, file: string) => path.relative(directory, path.resolve(directory, file)).replace(/\\/g, "/");

/**
 * The files edited by the turns from user message `from` to user message `to` (inclusive), with
 * what each edit changed, from the edit tools' calls that worked.
 */
export function changesBetween(messages: any[], from: string, to: string, directory: string): FileChange[] {
  const calls = new Map<string, { name: string; input: any }>();
  const files = new Map<string, { status: FileChange["status"]; lines: string[]; additions: number; deletions: number }>();
  let inRange = false;
  let pastEnd = false;
  for (const m of messages) {
    if (m?.parent_tool_use_id) continue;
    const content = m?.message?.content;
    if (m?.type === "user" && promptText(content) !== null && noteText(content) === null) {
      if (pastEnd) break;
      if (m.uuid === from) inRange = true;
      if (m.uuid === to) pastEnd = true;
      continue;
    }
    if (!inRange || !Array.isArray(content)) continue;
    for (const block of content) {
      if (m.type === "assistant" && block?.type === "tool_use" && EDIT_TOOLS[block.name]) calls.set(block.id, { name: block.name, input: block.input });
      if (m.type !== "user" || block?.type !== "tool_result" || block.is_error) continue;
      const call = calls.get(block.tool_use_id);
      const target = call ? String(call.input?.[EDIT_TOOLS[call.name]] ?? "") : "";
      if (!call || !target) continue;
      const rel = fileKey(directory, target);
      const entry = files.get(rel) ?? { status: "modified" as FileChange["status"], lines: [], additions: 0, deletions: 0 };
      const hunks: [string, string][] =
        call.name === "Write"
          ? [["", String(call.input?.content ?? "")]]
          : call.name === "MultiEdit"
            ? (Array.isArray(call.input?.edits) ? call.input.edits : []).map((e: any) => [String(e?.old_string ?? ""), String(e?.new_string ?? "")])
            : call.name === "NotebookEdit"
              ? [["", String(call.input?.new_source ?? "")]]
              : [[String(call.input?.old_string ?? ""), String(call.input?.new_string ?? "")]];
      // Claude Code's Write says "File created successfully" for a new file.
      if (call.name === "Write" && !files.has(rel) && /created/i.test(resultText(block.content))) entry.status = "added";
      for (const [before, after] of hunks) {
        const old = before ? before.replace(/\n$/, "").split("\n") : [];
        const now = after ? after.replace(/\n$/, "").split("\n") : [];
        entry.lines.push(`@@ -${old.length ? 1 : 0},${old.length} +${now.length ? 1 : 0},${now.length} @@`, ...old.map((l) => `-${l}`), ...now.map((l) => `+${l}`));
        entry.additions += now.length;
        entry.deletions += old.length;
      }
      files.set(rel, entry);
    }
  }
  return [...files.entries()].map(([file, e]) => ({
    file,
    status: e.status,
    additions: e.additions,
    deletions: e.deletions,
    patch: [`diff --git a/${file} b/${file}`, `--- ${e.status === "added" ? "/dev/null" : `a/${file}`}`, `+++ b/${file}`, ...e.lines].join("\n"),
  }));
}

const samePath = (a: string, b: string) =>
  process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);

/**
 * Claude Code's own program, for `claude auth login`: the platform package's binary next to the
 * SDK, or (the end-to-end tests) a script named by SYMBIO_CLAUDE_CLI, run with Node.
 */
function claudeCli(): { command: string; args: string[] } | null {
  const fromEnv = process.env.SYMBIO_CLAUDE_CLI?.trim();
  if (fromEnv) return /\.m?js$/.test(fromEnv) ? { command: process.execPath, args: [fromEnv] } : { command: fromEnv, args: [] };
  const sdk = locate("claude");
  if (!sdk) return null;
  if (sdk.program) return /\.[cm]?js$/i.test(sdk.program) ? { command: process.execPath, args: [sdk.program] } : { command: sdk.program, args: [] };
  // …/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs → …/@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude[.exe]
  const scope = path.dirname(path.dirname(sdk.entry));
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  for (const suffix of [`${process.platform}-${process.arch}`, `${process.platform}-${process.arch}-musl`]) {
    const file = path.join(scope, `claude-agent-sdk-${suffix}`, exe);
    if (existsSync(file)) return { command: file, args: [] };
  }
  return null;
}

/**
 * The Claude Code on the computer, when the human chose it: the SDK starts that one instead of its
 * own. MCP servers (Symbio's, with the header naming the agent) then go to Claude Code over its
 * input, not on its command line where other users of the machine could read them, when it's at
 * least the version the SDK comes with (older ones can't read them there).
 */
function programOption(): { pathToClaudeCodeExecutable?: string; mcpServersDelivery: "argv" | "initialize" } {
  const found = locate("claude");
  if (!found?.program) return { mcpServersDelivery: "initialize" };
  // Only one known to be older gets them on its command line (the URL carries a token). Unknown
  // (its --version unreadable): over its input, and one really too old stops with the SDK's error.
  const bundled = sdkClaudeCodeVersion(found.entry);
  const older = !!bundled && !!found.version && compareVersions(found.version, bundled) < 0;
  return { pathToClaudeCodeExecutable: found.program, mcpServersDelivery: older ? "argv" : "initialize" };
}

/** The Claude Code version the SDK comes with (its package.json's claudeCodeVersion). */
function sdkClaudeCodeVersion(entry: string): string | null {
  let dir = path.dirname(entry);
  for (let i = 0; i < 4; i++) {
    const v = readJson(path.join(dir, "package.json"))?.claudeCodeVersion;
    if (typeof v === "string") return v;
    dir = path.dirname(dir);
  }
  return null;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
