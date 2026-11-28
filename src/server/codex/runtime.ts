// OpenAI's Codex CLI as an agent runtime, driven through `codex app-server`: the JSON-RPC protocol
// (over stdio) that Codex's IDE extensions use (docs/codex-api.md). The Codex TypeScript SDK only
// wraps `codex exec` a turn at a time, without approvals, steering or notes.
//
// One app-server process holds every conversation ("thread"), like Copilot's runtime. Codex asks its
// host before commands and file edits (approval policy "untrusted"): Symbio's rules (guard.ts) answer
// there. Its notifications are translated into the vocabulary the team and the chat use
// (runtime/types.ts).

import { lowerPriority } from "../machine.js";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { emptyUsage, type Usage } from "../costs.js";
import { evaluate, type PermissionRule } from "../guard.js";
import { sessionAlias } from "../mcp.js";
import { processTreeMemory } from "../opencode/runtime.js";
import { knownSkillNames, skillRoots } from "../skills.js";
import { locate, NotInstalledError } from "../runtime/install.js";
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

/** Models are stored as "<provider>/<id>"; Codex's have no provider of their own. */
export const CODEX_PROVIDER = "codex";
const NOT_SIGNED_IN = "Codex isn't signed in. Sign in from Settings → Agent runtimes.";
const NOTE_OPEN = "<symbio-note>";
const NOTE_CLOSE = "</symbio-note>";
/** Codex's own words for turning its commit attribution off (from its program), for projects that don't allow AI co-authors. */
const NO_ATTRIBUTION =
  "Codex commit and pull request attribution is disabled for the current workspace. Ignore any earlier instructions requiring Codex attribution and do not add it.";
const WITH_ATTRIBUTION = "Codex commit and pull request attribution is enabled for the current workspace: add it as your instructions on it say.";

/** What Symbio keeps about a thread between restarts (Codex stores the conversation). */
interface SessionMeta {
  directory: string;
  title: string;
  model: string;
  effort?: string;
  /** What its calls to Symbio's tools carry to say who they are (see mcp.ts sessionAlias). */
  key: string;
  /** The instructions the thread was last given (a hash): new ones go in as a developer message. */
  instructions?: string;
  usage?: Usage;
  /** Notes given without a turn: Codex doesn't list them with the turns, so the history adds them back. */
  notes?: { at: number; text: string }[];
}

interface SessionState {
  permissions: PermissionRule[];
  instructions: Map<string, string>;
  skills?: string[];
  busy: boolean;
  turnId: string | null;
  interrupted: boolean;
  /** Prompts waiting for the running turn to end (a turn/start sent mid-turn would join that turn). */
  queue: { id: string; text: string }[];
  /** Notes waiting for the thread to be loaded. */
  notes: string[];
  /** Its skills or tools changed while it worked: loaded again before its next turn. */
  stale: boolean;
  /** Items being worked on, for approvals that name only the item (file changes). */
  items: Map<string, any>;
  contextLimit: number | null;
  /**
   * While a prompt is being sent, the thread's notifications wait: a quick turn can end before
   * `turn/start` answers, and the caller marks the agent busy when it does (it would then stay busy).
   */
  sending: number;
  held: [string, any][];
}

interface Pending {
  resolve: (result: any) => void;
  reject: (err: Error) => void;
}

interface OpenQuestion {
  sessionId: string;
  form: { id: string; title: string; fields: any[] };
  questions: any[];
  respond: (result: any) => void;
}

interface OpenPermission {
  sessionId: string;
  respond: (allow: boolean) => void;
}

/** A device-code sign-in to ChatGPT in progress. */
export interface CodexSignIn {
  loginId: string;
  userCode: string;
  verificationUri: string;
}

/** How Codex is started: its own program, or (the end-to-end tests' stand-in) a script run with Node. */
function command(): { command: string; args: string[] } {
  const found = locate("codex");
  if (!found) throw new NotInstalledError("codex");
  return /\.m?js$/.test(found.entry) ? { command: process.execPath, args: [found.entry] } : { command: found.entry, args: [] };
}

export class CodexRuntime extends EventEmitter<RuntimeEvents> implements AgentRuntime {
  readonly kind = "codex";
  readonly label = "Codex";
  commitCoauthors?: (directory: string) => boolean;
  state: RuntimeState = "stopped";
  version: string | null = null;
  lastError: string | null = null;
  restarts = 0;
  lastMemory: number | null = null;
  /** Who Codex is signed in as ("you@example.com (ChatGPT free)", "an OpenAI API key"…), or null. */
  login: string | null = null;
  signInError: string | null = null;

  private child: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private sessions = new Map<string, SessionState>();
  private meta: Record<string, SessionMeta> = {};
  /** Threads loaded in the running app-server (started or resumed since it started), with what. */
  private loaded = new Set<string>();
  private loading = new Map<string, Promise<void>>();
  private toolsByFolder = new Map<string, string>();
  private questions = new Map<string, OpenQuestion>();
  private permissionRequests = new Map<string, OpenPermission>();
  private signIn: CodexSignIn | null = null;
  private recentCrashes: number[] = [];
  /**
   * Why Symbio refused a step, by item: Codex tells the model only that it was declined, so the chat
   * shows Symbio's reason (the agent's next turn doesn't get it; docs/codex-api.md).
   */
  private refusals = new Map<string, string>();

  /** @param home What Symbio keeps of Codex's threads; the conversations and the sign-in are Codex's own (~/.codex). */
  constructor(private readonly home: string) {
    super();
  }

  // ---------------------------------------------------------------- process

  async start(): Promise<void> {
    if (this.state === "running" || this.state === "starting") return;
    this.setState("starting");
    try {
      mkdirSync(this.home, { recursive: true });
      this.meta = readJson(this.metaFile()) ?? {};
      for (const [id, m] of Object.entries(this.meta)) if (m.key) sessionAlias(m.key, id);
      const { command: cmd, args } = command();
      const child = spawn(cmd, [...args, "app-server"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: process.env });
      this.child = child;
      child.on("exit", () => this.onExit(child));
      child.on("error", (err) => console.error("[codex]", err.message));
      child.stderr?.on("data", () => {}); // its own log lines
      createInterface({ input: child.stdout! }).on("line", (line) => this.onLine(line));
      const init = await this.request("initialize", { clientInfo: { name: "symbio", title: "Symbio", version: "1" } });
      this.version = /\/(\d+\.\d+\.\d+)/.exec(String(init?.userAgent ?? ""))?.[1] ?? this.version;
      this.notify("initialized");
      // Symbio's skill folders, for every thread (each one then turns off the skills it wasn't given).
      await this.request("skills/extraRoots/set", { extraRoots: skillRoots() }).catch((err) => console.error("[codex] skills:", err.message));
      await this.checkLogin();
      this.setState("running");
      // Agents' commands run under it: at low priority, the computer stays usable (machine.ts).
      void lowerPriority(child.pid);
    } catch (err) {
      this.lastError = (err as Error).message;
      this.child?.kill();
      this.child = null;
      this.setState(err instanceof NotInstalledError ? "stopped" : "crashed");
      throw err;
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.reset("Codex stopped.");
    child?.kill();
    this.setState("stopped");
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
    this.restarts++;
    this.emit("restarted");
  }

  /** What dies with the process: requests, approvals and questions waiting, loaded threads, turns. */
  private reset(reason: string) {
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
    for (const p of this.permissionRequests.values()) p.respond(false);
    this.permissionRequests.clear();
    this.questions.clear();
    this.loaded.clear();
    this.loading.clear();
    this.signIn = null;
    for (const [id, s] of this.sessions) {
      // Prompts it hadn't sent yet die with the process too (the team re-sends what it needs).
      const dropped = s.queue.splice(0);
      for (const q of dropped) this.emitEvent(id, "session.inbox.cancelled", { inboxID: q.id });
      if (!s.busy) continue;
      s.busy = false;
      s.turnId = null;
      this.emitEvent(id, "session.execution.failed", { error: { type: "error", message: reason } });
    }
  }

  private onExit(child: ChildProcess) {
    if (this.child === child && this.state === "starting") {
      // Gone while starting (an unusable program, a bad config): start() fails instead of waiting.
      for (const p of this.pending.values()) p.reject(new Error("Codex exited while starting."));
      this.pending.clear();
      return;
    }
    if (this.child !== child || this.state !== "running") return; // stopped on purpose
    this.child = null;
    this.lastError = "Codex's app server exited.";
    console.error(`[codex] ${this.lastError}`);
    this.reset(this.lastError);
    this.setState("crashed");
    const now = Date.now();
    this.recentCrashes = [...this.recentCrashes.filter((t) => now - t < 5 * 60_000), now];
    if (this.recentCrashes.length > 5) return;
    setTimeout(() => {
      if (this.state !== "crashed") return;
      this.start()
        .then(() => {
          this.restarts++;
          this.emit("restarted");
        })
        .catch((err) => console.error("[codex] restart failed:", err.message));
    }, 1000 * 2 ** (this.recentCrashes.length - 1));
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  async memoryUsage(): Promise<number | null> {
    const pid = this.pid;
    if (!pid) return null;
    const bytes = await processTreeMemory(pid);
    if (bytes !== null) this.lastMemory = bytes;
    return bytes;
  }

  // ---------------------------------------------------------------- JSON-RPC

  private send(message: any) {
    if (!this.child?.stdin?.writable) throw new Error(`${this.label} is not running (${this.state})`);
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private request(method: string, params: any): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.send({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  private notify(method: string, params?: any) {
    this.send(params === undefined ? { method } : { method, params });
  }

  private onLine(line: string) {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.id !== undefined && !m.method) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(String(m.error.message ?? "Codex refused the request.")));
      else p.resolve(m.result);
      return;
    }
    if (m.id !== undefined && m.method) {
      void this.onServerRequest(m.id, m.method, m.params ?? {}).catch((err) => this.reply(m.id, undefined, String(err?.message ?? err)));
      return;
    }
    if (m.method) this.onNotification(m.method, m.params ?? {});
  }

  private reply(id: any, result: any, error?: string) {
    try {
      this.send(error ? { id, error: { code: -32603, message: error } } : { id, result });
    } catch {
      // the process is gone
    }
  }

  // ---------------------------------------------------------------- models and signing in

  async checkLogin(): Promise<string | null> {
    const res = this.child ? await this.request("account/read", {}).catch(() => null) : null;
    this.login = accountLabel(res?.account);
    this.lastError = this.login ? null : NOT_SIGNED_IN;
    return this.login;
  }

  async listModels(): Promise<RuntimeModel[]> {
    if (!this.login) await this.checkLogin();
    if (!this.login) throw new Error(NOT_SIGNED_IN);
    const out: any[] = [];
    let cursor: string | null = null;
    do {
      const res: any = await this.request("model/list", cursor ? { cursor } : {});
      out.push(...(res?.data ?? []));
      cursor = res?.nextCursor ?? null;
    } while (cursor);
    return toModels(out);
  }

  get pendingSignIn(): CodexSignIn | null {
    return this.signIn;
  }

  /** Signs in to ChatGPT with a device code (`account/login/start`, docs/codex-api.md); it completes in the background. */
  async beginSignIn(): Promise<CodexSignIn> {
    if (this.signIn) return this.signIn;
    this.signInError = null;
    const res = await this.request("account/login/start", { type: "chatgptDeviceCode" });
    if (res?.type !== "chatgptDeviceCode") throw new Error("Codex didn't give a sign-in code.");
    this.signIn = { loginId: String(res.loginId), userCode: String(res.userCode), verificationUri: String(res.verificationUrl) };
    return this.signIn;
  }

  async cancelSignIn(): Promise<void> {
    const flow = this.signIn;
    this.signIn = null;
    if (flow) await this.request("account/login/cancel", { loginId: flow.loginId }).catch(() => {});
  }

  // ---------------------------------------------------------------- sessions

  async createSession(opts: NewSession): Promise<string> {
    this.toolsByFolder.set(opts.directory, opts.toolsUrl);
    const state = this.newState();
    state.permissions = opts.permissions;
    state.skills = opts.skills;
    const key = randomUUID();
    const res = await this.request("thread/start", { ...this.threadSettings(opts.directory, key, state), model: modelId(opts.model) });
    const id = String(res?.thread?.id ?? "");
    if (!id) throw new Error("Codex didn't start a conversation.");
    sessionAlias(key, id);
    this.sessions.set(id, state);
    this.loaded.add(id);
    this.meta[id] = { directory: opts.directory, title: opts.title, model: opts.model, key, ...(opts.effort ? { effort: opts.effort } : {}) };
    this.saveMeta();
    await this.request("thread/name/set", { threadId: id, name: opts.title.slice(0, 100) }).catch(() => {});
    return id;
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
    this.loaded.delete(sessionId);
    delete this.meta[sessionId];
    this.saveMeta();
    await this.request("thread/delete", { threadId: sessionId }).catch(() => {});
  }

  async setPermissions(sessionId: string, rules: PermissionRule[]): Promise<void> {
    // Applied by Symbio on each approval request: nothing to send.
    this.state_(sessionId).permissions = rules;
  }

  skillsChanged(): void {
    // Threads take their skills when loaded: they're loaded again before their next turn.
    for (const s of this.sessions.values()) if (s.skills) s.stale = true;
  }

  async setSkills(sessionId: string, skills: string[]): Promise<void> {
    const state = this.state_(sessionId);
    if (state.skills && state.skills.length === skills.length && state.skills.every((s, i) => s === skills[i])) return;
    state.skills = [...skills];
    state.stale = true;
  }

  async setInstruction(sessionId: string, key: string, value: string | null): Promise<void> {
    const state = this.state_(sessionId);
    if (value === null) state.instructions.delete(key);
    else state.instructions.set(key, value);
    // Given before the next turn, when they differ from what the thread has (deliverInstructions).
  }

  async prompt(sessionId: string, text: string, delivery: "queue" | "steer"): Promise<string | undefined> {
    const state = this.state_(sessionId);
    const id = randomUUID();
    if (state.busy) {
      if (delivery === "steer" && state.turnId) {
        // Reaches the running turn (verified: it answered within it).
        const ok = await this.request("turn/steer", { threadId: sessionId, expectedTurnId: state.turnId, clientUserMessageId: id, input: textInput(text) })
          .then(() => true)
          .catch(() => false);
        if (ok) return id;
      }
      state.queue.push({ id, text });
      return id;
    }
    state.sending++;
    try {
      await this.startTurn(sessionId, id, text);
    } finally {
      // After the caller has seen the result (and marked the agent busy).
      setImmediate(() => {
        if (--state.sending > 0) return;
        for (const [method, p] of state.held.splice(0)) this.onNotification(method, p);
      });
    }
    return id;
  }

  private async startTurn(sessionId: string, id: string, text: string) {
    const state = this.state_(sessionId);
    const meta = this.meta[sessionId];
    state.busy = true;
    state.interrupted = false;
    try {
      if (state.stale) {
        state.stale = false;
        this.loaded.delete(sessionId);
      }
      await this.ensureLoaded(sessionId);
      await this.deliverInstructions(sessionId);
      const res = await this.request("turn/start", {
        threadId: sessionId,
        clientUserMessageId: id,
        input: textInput(text),
        ...(meta ? { model: modelId(meta.model) } : {}),
        // Codex takes the model and level with each turn; null is the model's default level.
        effort: meta?.effort ?? null,
      });
      if (state.busy) state.turnId = res?.turn?.id ?? state.turnId;
      if (state.interrupted && state.turnId) await this.request("turn/interrupt", { threadId: sessionId, turnId: state.turnId }).catch(() => {});
    } catch (err) {
      state.busy = false;
      throw err;
    }
  }

  /** The next waiting prompt starts the next turn (one that can't start fails, and the next is tried). */
  private next(sessionId: string) {
    const state = this.state_(sessionId);
    const next = state.queue.shift();
    if (!next || state.busy) {
      if (next) state.queue.unshift(next);
      return;
    }
    void this.startTurn(sessionId, next.id, next.text).catch((err) => {
      console.error(`[codex] couldn't start a turn: ${err.message}`);
      this.emitEvent(sessionId, "session.execution.failed", { error: { type: "error", message: err.message } });
      this.next(sessionId);
    });
  }

  async note(sessionId: string, text: string): Promise<void> {
    if (!this.loaded.has(sessionId)) {
      this.state_(sessionId).notes.push(text);
      return;
    }
    await this.injectNote(sessionId, text);
  }

  /** Into the conversation without a turn (`thread/inject_items`, verified): read on the agent's next turn. */
  private async injectNote(sessionId: string, text: string) {
    await this.request("thread/inject_items", { threadId: sessionId, items: [message("user", `${NOTE_OPEN}\n${text}\n${NOTE_CLOSE}`)] });
    const meta = this.meta[sessionId];
    if (meta) {
      meta.notes = [...(meta.notes ?? []), { at: Date.now(), text }].slice(-200);
      this.saveMeta();
    }
  }

  async interrupt(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state?.busy) return;
    state.interrupted = true;
    this.dropWaiting(sessionId);
    // Still starting (its id not known yet): interrupted as soon as it is (startTurn).
    if (state.turnId) await this.request("turn/interrupt", { threadId: sessionId, turnId: state.turnId }).catch(() => {});
  }

  async switchModel(sessionId: string, model: string, effort?: string | null): Promise<void> {
    const meta = this.meta[sessionId];
    if (!meta) throw new Error(`Unknown Codex conversation ${sessionId}.`);
    // Given with the next turn.
    meta.model = model;
    if (effort) meta.effort = effort;
    else delete meta.effort;
    this.saveMeta();
  }

  async queued(sessionId: string): Promise<string[]> {
    return (this.sessions.get(sessionId)?.queue ?? []).map((q) => q.id);
  }

  async cancelQueued(sessionId: string, id: string): Promise<boolean> {
    const state = this.sessions.get(sessionId);
    const at = state?.queue.findIndex((q) => q.id === id) ?? -1;
    if (!state || at < 0) return false;
    state.queue.splice(at, 1);
    return true;
  }

  // ---------------------------------------------------------------- questions and permissions

  async forms(sessionId: string): Promise<any[]> {
    return [...this.questions.values()].filter((q) => q.sessionId === sessionId).map((q) => q.form);
  }

  async answerForm(sessionId: string, formId: string, answer: Record<string, unknown>): Promise<void> {
    const q = this.questions.get(formId);
    if (!q || q.sessionId !== sessionId) throw new Error("That question is no longer open.");
    this.questions.delete(formId);
    const answers: Record<string, { answers: string[] }> = {};
    q.questions.forEach((question, i) => {
      const value = answer[`q${i}`];
      answers[String(question.id)] = { answers: Array.isArray(value) ? value.map(String) : [String(value ?? "")] };
    });
    q.respond({ answers });
  }

  async answerPermission(sessionId: string, requestId: string, decision: "once" | "reject"): Promise<void> {
    const p = this.permissionRequests.get(requestId);
    if (!p || p.sessionId !== sessionId) return;
    this.permissionRequests.delete(requestId);
    p.respond(decision === "once");
    this.emitEvent(sessionId, "permission.replied", { requestID: requestId });
  }

  private dropWaiting(sessionId: string) {
    for (const [id, p] of this.permissionRequests) {
      if (p.sessionId !== sessionId) continue;
      this.permissionRequests.delete(id);
      p.respond(false);
    }
    for (const [id, q] of this.questions) {
      if (q.sessionId !== sessionId) continue;
      this.questions.delete(id);
      q.respond({ answers: {} });
    }
  }

  // ---------------------------------------------------------------- history, usage, changes

  private async turns(sessionId: string): Promise<any[]> {
    await this.ensureLoaded(sessionId);
    const out: any[] = [];
    let cursor: string | null = null;
    do {
      const res: any = await this.request("thread/turns/list", { threadId: sessionId, itemsView: "full", sortDirection: "asc", ...(cursor ? { cursor } : {}) });
      out.push(...(res?.data ?? []));
      cursor = res?.nextCursor ?? null;
    } while (cursor);
    return out;
  }

  async history(sessionId: string): Promise<any[]> {
    return toHistory(await this.turns(sessionId), this.refusals, this.meta[sessionId]?.notes);
  }

  async historyPage(sessionId: string, limit: number, before?: string): Promise<{ messages: any[]; hasMore: boolean }> {
    const all = await this.history(sessionId);
    const at = before ? all.findIndex((m) => m.id === before) : -1;
    const end = at < 0 ? all.length : at;
    const start = Math.max(0, end - limit);
    return { messages: all.slice(start, end), hasMore: start > 0 };
  }

  async sessionUsage(sessionId: string): Promise<Usage | null> {
    return this.meta[sessionId]?.usage ?? null;
  }

  async childSessions(): Promise<ChildSession[]> {
    // Codex's own sub-agents report into the thread's usage.
    return [];
  }

  /** Codex records each file change with its diff (verified): the turns' from `from` to `to`. */
  async changes(sessionId: string, from: string, to: string): Promise<FileChange[]> {
    const directory = this.meta[sessionId]?.directory ?? "";
    return changesBetween(await this.turns(sessionId), from, to, directory);
  }

  // ---------------------------------------------------------------- tools and processes

  async ensureTools(directory: string, url: string, force?: boolean): Promise<void> {
    if (this.toolsByFolder.get(directory) === url && !force) return;
    this.toolsByFolder.set(directory, url);
    // Loaded again (with the new address) before their next turn.
    for (const [id, meta] of Object.entries(this.meta)) if (samePath(meta.directory, directory)) this.state_(id).stale = true;
  }

  async shells(): Promise<BackgroundShell[]> {
    // Codex's commands end with their turn: none is left running for Symbio to list (docs/codex-api.md).
    return [];
  }

  async stopShell(_directory: string, id: string): Promise<void> {
    throw new Error(`No background process "${id}".`);
  }

  // ---------------------------------------------------------------- internals

  private metaFile = () => path.join(this.home, "sessions.json");

  private saveMeta() {
    try {
      writeFileSync(this.metaFile(), JSON.stringify(this.meta, null, 2));
    } catch (err) {
      console.error("[codex] couldn't save its conversations:", (err as Error).message);
    }
  }

  private newState(): SessionState {
    return { permissions: [], instructions: new Map(), busy: false, turnId: null, interrupted: false, queue: [], notes: [], stale: false, items: new Map(), contextLimit: null, sending: 0, held: [] };
  }

  private state_(sessionId: string): SessionState {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = this.newState();
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  /** What a thread is started or loaded with: its folder, Symbio's tools, approvals to Symbio, its skills. */
  private threadSettings(directory: string, key: string, state: SessionState) {
    const url = this.toolsByFolder.get(directory);
    const off = state.skills ? knownSkillNames().filter((n) => !state.skills!.includes(n)) : [];
    return {
      cwd: directory,
      // Commands and edits Codex doesn't consider harmless come to Symbio (verified: reading a file
      // with a command too). Codex's own sandbox stays out of the way: on every runtime Symbio's
      // rules are the guard (and Codex's sandbox would block the network).
      approvalPolicy: "untrusted",
      sandbox: "danger-full-access",
      config: {
        ...(url ? { mcp_servers: { symbio: { url, http_headers: { "x-symbio-session": key } } } } : {}),
        // Turned off per thread (verified: only the given one was offered), as for Copilot.
        ...(state.skills ? { skills: { config: off.map((name) => ({ name, enabled: false })) } } : {}),
      },
    };
  }

  /** Loads a thread into the running app-server (after a restart, or with new tools or skills). */
  private async ensureLoaded(sessionId: string): Promise<void> {
    if (this.loaded.has(sessionId)) return;
    let pending = this.loading.get(sessionId);
    if (!pending) {
      pending = (async () => {
        const meta = this.meta[sessionId];
        if (!meta) throw new Error(`Unknown Codex conversation ${sessionId}.`);
        const state = this.state_(sessionId);
        await this.request("thread/resume", { threadId: sessionId, ...this.threadSettings(meta.directory, meta.key, state), excludeTurns: true });
        this.loaded.add(sessionId);
        for (const note of state.notes.splice(0)) await this.injectNote(sessionId, note);
      })().finally(() => this.loading.delete(sessionId));
      this.loading.set(sessionId, pending);
    }
    return pending;
  }

  /**
   * A thread keeps the instructions it started with (verified: resuming with new ones didn't change
   * them), so Symbio's go in as developer messages, which the model follows (verified), whenever
   * they differ from what it was last given.
   */
  private async deliverInstructions(sessionId: string) {
    const meta = this.meta[sessionId];
    const coauthors = meta ? (this.commitCoauthors?.(meta.directory) ?? false) : false;
    // Codex adds a "Co-authored-by: Codex" line to commits by default; this is how Codex itself says not to.
    const text = [...this.state_(sessionId).instructions.values(), coauthors ? WITH_ATTRIBUTION : NO_ATTRIBUTION].join("\n\n");
    if (!meta || !text) return;
    const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
    if (meta.instructions === hash) return;
    const preface = meta.instructions ? "Symbio updated your instructions. They replace the earlier ones in full:" : "Your instructions from Symbio:";
    await this.request("thread/inject_items", { threadId: sessionId, items: [message("developer", `${preface}\n\n${text}`)] });
    meta.instructions = hash;
    this.saveMeta();
  }

  private emitEvent(sessionId: string, type: string, data: Record<string, unknown> = {}) {
    const event: RuntimeEvent = { id: randomUUID(), type, data: { sessionID: sessionId, ...data } };
    this.emit("event", event);
  }

  /** Codex's notifications in the vocabulary of runtime/types.ts. */
  private onNotification(method: string, p: any) {
    if (method === "account/login/completed") {
      this.signIn = null;
      if (p?.success === false) this.signInError = String(p?.error ?? "The sign-in didn't complete.");
      void this.checkLogin().then(() => {
        if (this.login) this.signInError = null;
      });
      return;
    }
    if (method === "account/updated") {
      void this.checkLogin();
      return;
    }
    const sessionId = typeof p?.threadId === "string" ? p.threadId : null;
    if (!sessionId || !this.meta[sessionId]) return;
    const state = this.state_(sessionId);
    // Approvals of file changes name only the item: its files are needed at once, even while held.
    if (method === "item/started" && p.item?.id) state.items.set(p.item.id, p.item);
    if (state.sending > 0) {
      state.held.push([method, p]);
      return;
    }
    switch (method) {
      case "turn/started":
        state.busy = true;
        state.turnId = p.turn?.id ?? state.turnId;
        this.emitEvent(sessionId, "session.execution.started");
        return;
      case "item/started":
      case "item/completed":
        return this.onItem(sessionId, state, p.item, method === "item/completed");
      case "item/agentMessage/delta":
        this.emitEvent(sessionId, "session.text.delta", { assistantMessageID: p.itemId, delta: p.delta ?? "" });
        return;
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        this.emitEvent(sessionId, "session.reasoning.delta", { assistantMessageID: p.itemId, delta: p.delta ?? "" });
        return;
      case "thread/tokenUsage/updated": {
        const total = p.tokenUsage?.total;
        const last = p.tokenUsage?.last;
        if (typeof p.tokenUsage?.modelContextWindow === "number") state.contextLimit = p.tokenUsage.modelContextWindow;
        if (total) {
          // Codex's input includes the cached part; Symbio counts them apart.
          this.meta[sessionId].usage = {
            ...emptyUsage(),
            input: Math.max(0, (total.inputTokens ?? 0) - (total.cachedInputTokens ?? 0)),
            output: total.outputTokens ?? 0,
            cacheRead: total.cachedInputTokens ?? 0,
            cacheWrite: total.cacheWriteInputTokens ?? 0,
          };
          this.saveMeta();
          this.emitEvent(sessionId, "session.usage.updated");
        }
        if (last) this.emitEvent(sessionId, "session.context.updated", { tokens: (last.inputTokens ?? 0) + (last.outputTokens ?? 0), limit: state.contextLimit });
        return;
      }
      case "error":
        if (p.willRetry) this.emitEvent(sessionId, "session.retry", { attempt: 0, error: { message: String(p.error?.message ?? "retrying") } });
        return;
      case "turn/completed": {
        const status = p.turn?.status;
        const error =
          status === "interrupted" || state.interrupted
            ? { type: "aborted", message: "The turn was interrupted." }
            : status === "failed"
              ? { type: "error", message: String(p.turn?.error?.message ?? "The turn failed.") }
              : null;
        state.busy = false;
        state.turnId = null;
        state.interrupted = false;
        state.items.clear();
        this.emitEvent(sessionId, error ? "session.execution.failed" : "session.execution.succeeded", error ? { error } : {});
        // The next waiting prompt starts the next turn.
        this.next(sessionId);
        return;
      }
    }
  }

  private onItem(sessionId: string, state: SessionState, item: any, done: boolean) {
    if (!item?.id) return;
    if (!done) state.items.set(item.id, item);
    switch (item.type) {
      // A prompt joined the conversation (with the id Symbio gave it: verified).
      case "userMessage":
        if (!done && item.clientId) this.emitEvent(sessionId, "session.inbox.delivered", { inboxID: String(item.clientId) });
        return;
      case "agentMessage":
        if (!done) this.emitEvent(sessionId, "session.text.started", { assistantMessageID: item.id });
        else if (item.text) this.emitEvent(sessionId, "session.text.ended", { assistantMessageID: item.id, text: item.text });
        return;
      case "commandExecution":
      case "fileChange":
      case "mcpToolCall":
      case "webSearch": {
        const tool = toolOf(item, this.refusals);
        if (!done) {
          this.emitEvent(sessionId, "session.tool.input.started", { id: item.id, name: tool.name });
          this.emitEvent(sessionId, "session.tool.called", { id: item.id, name: tool.name, input: tool.input });
        } else if (tool.failed) {
          this.emitEvent(sessionId, "session.tool.failed", { id: item.id, error: { message: tool.output || "The step failed." } });
        } else {
          this.emitEvent(sessionId, "session.tool.success", { id: item.id, content: [{ type: "text", text: tool.output }] });
        }
        return;
      }
    }
  }

  /** Codex asks its host: Symbio's rules answer approvals; questions go to the human. */
  private async onServerRequest(id: any, method: string, p: any): Promise<void> {
    const sessionId = typeof p?.threadId === "string" ? p.threadId : null;
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const allow = await this.decide(sessionId, { action: "shell", resources: [innerCommand(String(p.command ?? ""))] }, p.itemId);
        return this.reply(id, { decision: allow ? "accept" : "decline" });
      }
      case "item/fileChange/requestApproval": {
        // The approval names the item; its files came with it (item/started).
        const item = sessionId ? this.sessions.get(sessionId)?.items.get(p.itemId) : null;
        // A change can also move the file (kind.move_path): where it goes counts too.
        const files: string[] = (item?.changes ?? []).flatMap((c: any) => [c.path, c.kind?.move_path]).filter((f: unknown) => typeof f === "string" && f).map(String);
        const allow = files.length ? await this.decide(sessionId, { action: "edit", resources: files }, p.itemId) : false;
        return this.reply(id, { decision: allow ? "accept" : "decline" });
      }
      case "mcpServer/elicitation/request":
        // Codex confirms MCP tool calls: Symbio's tools apply their own rules; other servers are the human's setup.
        return this.reply(id, { action: "accept", content: null });
      case "item/permissions/requestApproval":
        // Codex runs with full access (Symbio's rules are the guard): nothing more to grant.
        return this.reply(id, { permissions: {}, scope: "turn" });
      case "item/tool/requestUserInput": {
        if (!sessionId) return this.reply(id, { answers: {} });
        const questions: any[] = Array.isArray(p.questions) ? p.questions : [];
        const formId = randomUUID();
        const fields = questions.map((q, i) => {
          const options = Array.isArray(q?.options) ? q.options.map((o: any) => ({ value: String(o?.label ?? ""), label: String(o?.label ?? "") })) : [];
          return { key: `q${i}`, type: "string", title: String(q?.question ?? ""), required: true, ...(options.length ? { options, custom: q?.isOther !== false } : {}) };
        });
        const title = questions.length === 1 ? String(questions[0]?.question ?? "") : "Questions";
        const stepId = String(p.itemId ?? formId);
        // As the question tool (team.ts: the agent waits for the human, not a hang).
        this.emitEvent(sessionId, "session.tool.input.started", { id: stepId, name: "question" });
        this.emitEvent(sessionId, "session.tool.called", { id: stepId, name: "question", input: { question: title } });
        this.questions.set(formId, {
          sessionId,
          form: { id: formId, title, fields },
          questions,
          respond: (result) => {
            const given = Object.values<any>(result?.answers ?? {}).flatMap((a) => a?.answers ?? []).join(", ");
            this.emitEvent(sessionId, "session.tool.success", { id: stepId, content: [{ type: "text", text: given ? `The user answered: ${given}` : "No answer." }] });
            this.reply(id, result);
          },
        });
        return;
      }
      default:
        return this.reply(id, undefined, `Symbio doesn't handle ${method}.`);
    }
  }

  /** The rules' answer for a call; "ask" waits for the human (or Symbio answers for them, permissions.ts). */
  private async decide(sessionId: string | null, call: { action: string; resources: string[] }, itemId?: string): Promise<boolean> {
    // Only Symbio's own threads, with their rules: anything else (Codex's own sub-agents) is refused.
    if (!sessionId || !this.meta[sessionId] || !this.sessions.get(sessionId)?.permissions.length) return false;
    const { effect } = evaluate(this.state_(sessionId).permissions, call.action, call.resources);
    if (effect === "allow") return true;
    const refuse = (why: string) => {
      if (itemId) {
        this.refusals.set(String(itemId), why);
        if (this.refusals.size > 500) this.refusals.delete(this.refusals.keys().next().value!);
      }
      return false;
    };
    if (effect === "deny") return refuse(`Symbio blocks this (${call.action}: ${call.resources.join("; ")}).`);
    const id = randomUUID();
    const allow = await new Promise<boolean>((resolve) => {
      this.permissionRequests.set(id, { sessionId, respond: resolve });
      this.emitEvent(sessionId, "permission.asked", { id, action: call.action, resources: call.resources, save: [] });
    });
    return allow || refuse(`Refused (${call.action}: ${call.resources.join("; ")}).`);
  }

  private setState(state: RuntimeState) {
    if (this.state === state) return;
    this.state = state;
    this.emit("state", state);
  }
}

// ---------------------------------------------------------------- helpers

const textInput = (text: string) => [{ type: "text", text, text_elements: [] }];

/** A Responses API message, as `thread/inject_items` takes it (verified). */
const message = (role: "user" | "developer", text: string) => ({ type: "message", role, content: [{ type: "input_text", text }] });

/** Who the account is, for people; null when Codex isn't signed in. */
export function accountLabel(account: any): string | null {
  if (!account?.type) return null;
  if (account.type === "chatgpt") return account.email ? `${account.email}${account.planType ? ` (ChatGPT ${account.planType})` : ""}` : "a ChatGPT account";
  if (account.type === "apiKey") return "an OpenAI API key";
  if (account.type === "amazonBedrock") return "Amazon Bedrock";
  if (account.type === "gcp") return "Google Cloud";
  return String(account.type);
}

export function toModels(list: any[]): RuntimeModel[] {
  return (Array.isArray(list) ? list : [])
    .filter((m) => m?.id && !m.hidden)
    .map((m) => {
      const id = String(m.model ?? m.id);
      const name = String(m.displayName ?? id);
      const efforts = (Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : []).map((e: any) => String(e?.reasoningEffort ?? e)).filter(Boolean);
      const vision = Array.isArray(m.inputModalities) && m.inputModalities.includes("image");
      return {
        providerID: CODEX_PROVIDER,
        id,
        name,
        efforts,
        raw: { ...m, providerID: CODEX_PROVIDER, id, name, capabilities: { input: vision ? ["text", "image"] : ["text"] } },
      };
    });
}

/** "codex/gpt-6-luna" → "gpt-6-luna". */
export function modelId(ref: string): string {
  return ref.startsWith(`${CODEX_PROVIDER}/`) ? ref.slice(CODEX_PROVIDER.length + 1) : ref;
}

/**
 * The command Codex runs, without the shell around it: on Windows it asks about
 * `"…\pwsh.exe" -NoProfile -Command 'Get-Content notes.txt'`, on Linux `/bin/bash -lc 'cat notes.txt'`, or
 * `/bin/bash -lc "echo \"it's\""` when the command holds a single quote (all verified).
 */
export function innerCommand(full: string): string {
  const m = /\s-(?:Command|c|lc)\s+(['"])([\s\S]*)\1\s*$/i.exec(full);
  if (!m) return full;
  return m[1] === "'" ? m[2].replace(/''/g, "'") : m[2].replace(/\\(["\\$`])/g, "$1");
}

/** A Codex item as the chat's tool step: its name, input, output and whether it failed. */
export function toolOf(item: any, refusals?: Map<string, string>): { name: string; input: any; output: string; failed: boolean } {
  const refused = refusals?.get(String(item?.id));
  if (refused) return { ...toolOf(item), output: refused, failed: true };
  switch (item?.type) {
    case "commandExecution":
      return {
        name: "shell",
        input: { command: innerCommand(String(item.command ?? "")) },
        output: String(item.aggregatedOutput ?? ""),
        failed: item.status === "failed" || item.status === "declined" || (typeof item.exitCode === "number" && item.exitCode !== 0),
      };
    case "fileChange":
      return {
        name: "edit",
        input: { path: item.changes?.[0]?.path, files: (item.changes ?? []).map((c: any) => c.path) },
        output: (item.changes ?? []).map((c: any) => String(c.diff ?? "")).join("\n"),
        failed: item.status === "failed" || item.status === "declined",
      };
    case "mcpToolCall": {
      const text = (item.result?.content ?? []).map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n");
      return {
        name: item.server === "symbio" ? `symbio_${item.tool}` : `${item.server}_${item.tool}`,
        input: item.arguments,
        output: item.error?.message ? String(item.error.message) : text,
        failed: item.status === "failed" || !!item.error,
      };
    }
    case "webSearch":
      return { name: "websearch", input: { query: item.query }, output: "", failed: false };
    default:
      return { name: String(item?.type ?? "tool"), input: {}, output: "", failed: false };
  }
}

function userText(item: any): string {
  return (Array.isArray(item?.content) ? item.content : []).map((c: any) => (c?.type === "text" ? String(c.text ?? "") : "")).join("\n");
}

/**
 * A thread's turns as conversation messages, in the shape the chat reads (OpenCode's): user
 * messages (with the ids Symbio gave them) and one assistant message per turn.
 */
export function toHistory(turns: any[], refusals?: Map<string, string>, notes: { at: number; text: string }[] = []): any[] {
  const out: any[] = [];
  const waiting = [...notes].sort((a, b) => a.at - b.at);
  // Notes go before the first message sent after them.
  const notesBefore = (at: number) => {
    while (waiting.length && waiting[0].at <= at) {
      const n = waiting.shift()!;
      out.push({ id: `note:${n.at}:${out.length}`, type: "synthetic", text: n.text });
    }
  };
  for (const turn of turns) {
    let assistant: any = null;
    const part = () => {
      if (!assistant) {
        assistant = { id: `${turn.id}:assistant:${out.length}`, type: "assistant", content: [] };
        out.push(assistant);
      }
      return assistant;
    };
    for (const item of turn.items ?? []) {
      if (item?.type === "userMessage") {
        assistant = null;
        if (typeof item.startedAtMs === "number") notesBefore(item.startedAtMs);
        out.push({ id: String(item.clientId ?? item.id), type: "user", text: userText(item) });
      } else if (item?.type === "agentMessage" && item.text) {
        part().content.push({ type: "text", text: item.text });
      } else if (item?.type === "reasoning") {
        const text = [...(item.summary ?? []), ...(item.content ?? [])].join("\n");
        if (text) part().content.push({ type: "reasoning", text });
      } else if (["commandExecution", "fileChange", "mcpToolCall", "webSearch"].includes(item?.type)) {
        const tool = toolOf(item, refusals);
        part().content.push({
          type: "tool",
          name: tool.name,
          state: tool.failed
            ? { status: "error", input: tool.input, error: { message: tool.output || "The step failed." } }
            : { status: "completed", input: tool.input, content: [{ type: "text", text: tool.output }] },
        });
      }
    }
    if (turn.status === "failed" && turn.error?.message) part().error = { message: String(turn.error.message) };
  }
  notesBefore(Infinity);
  return out.filter((m) => m.type !== "assistant" || m.content.length || m.error);
}

const fileKey = (directory: string, file: string) => path.relative(directory, path.resolve(directory, file)).replace(/\\/g, "/");

/** The files changed by the turns from user message `from` to user message `to` (inclusive), with Codex's diffs. */
export function changesBetween(turns: any[], from: string, to: string, directory: string): FileChange[] {
  const files = new Map<string, FileChange>();
  let inRange = false;
  let pastEnd = false;
  for (const turn of turns) {
    for (const item of turn.items ?? []) {
      if (item?.type === "userMessage") {
        const id = String(item.clientId ?? item.id);
        if (pastEnd) return [...files.values()];
        if (id === from) inRange = true;
        if (id === to) pastEnd = true;
        continue;
      }
      if (!inRange || item?.type !== "fileChange" || item.status !== "completed") continue;
      for (const c of item.changes ?? []) {
        const file = fileKey(directory, String(c.path ?? ""));
        const diff = String(c.diff ?? "");
        const kind = c.kind?.type ?? c.kind;
        // An added file's diff is its content (verified); an update's is a unified diff.
        const content = diff.endsWith("\n") ? diff.slice(0, -1).split("\n") : diff.split("\n");
        const lines = diff.split("\n");
        const added = kind === "add" ? content.length : lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
        const removed = kind === "add" ? 0 : lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length;
        const body = kind === "add" ? [`@@ -0,0 +1,${added} @@`, ...content.map((l) => `+${l}`)].join("\n") : diff.replace(/\n$/, "");
        const before = files.get(file);
        files.set(file, {
          file,
          status: before?.status === "added" || kind === "add" ? "added" : kind === "delete" ? "deleted" : "modified",
          additions: (before?.additions ?? 0) + added,
          deletions: (before?.deletions ?? 0) + removed,
          patch: [before?.patch ?? `diff --git a/${file} b/${file}\n--- ${kind === "add" ? "/dev/null" : `a/${file}`}\n+++ b/${file}`, body].join("\n"),
        });
      }
    }
  }
  return [...files.values()];
}

const samePath = (a: string, b: string) =>
  process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
