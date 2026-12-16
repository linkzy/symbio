// A stand-in for the Claude Agent SDK (and the Claude Code processes behind it), for Symbio's
// end-to-end tests: the same calls, callbacks and messages Symbio's Claude Code runtime uses
// (src/server/claude/runtime.ts; shapes verified live in docs/claude-api.md), with the same
// scripted "model" as fake-opencode.mjs and fake-copilot.mjs. Symbio loads it in place of
// @anthropic-ai/claude-agent-sdk through SYMBIO_CLAUDE_SDK.
//
// The script lives in the messages. A line `@<agent> <step>` is run by that agent (matched on the
// end of its session's title, "<project> · <agent>"):
//
//   @core say Hello there                       a text reply
//   @core tool spawn_agent {"name":"writer",…}  call a Symbio tool, through Symbio's MCP server
//   @writer shell git commit -am "…"            run a command in the agent's folder
//   @writer write notes.txt Some text           write a file in the agent's folder
//   @core question Drink? | Tea | Coffee        ask the human (Claude Code's AskUserQuestion); waits
//   @core wait 1500                             pause (milliseconds)
//
// Every tool call goes through the session's PreToolUse hook first, as Claude Code's do. A session
// on the model "unavailable" fails every turn, like a model that doesn't exist.
//
// Run as a program (`node fake-claude.mjs auth login`), it stands in for Claude Code's own sign-in
// (SYMBIO_CLAUDE_CLI): it prints a page to open and signs in a moment later.

import { execFileSync, execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const MODELS = [
  { value: "default", resolvedModel: "scripted", displayName: "Default", description: "Use the default model" },
  { value: "scripted", displayName: "Scripted", description: "Scripted", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
  { value: "scripted-2", displayName: "Scripted 2", description: "Scripted 2" },
  { value: "unavailable", displayName: "Unavailable", description: "Fails every turn" },
  { value: "flaky", displayName: "Flaky", description: "Overloaded once" },
];

/** Where the fake keeps conversations (Claude Code's ~/.claude/projects) and its sign-in. */
const dataDir = () => path.join(process.env.SYMBIO_HOME ?? process.cwd(), "fake-claude");
const signedInFile = () => path.join(dataDir(), "signed-in");
const signedIn = () => process.env.SYMBIO_FAKE_CLAUDE_SIGNED_OUT !== "1" || existsSync(signedInFile());
const transcriptFile = (id) => path.join(dataDir(), `${id}.json`);

function load(id) {
  try {
    return JSON.parse(readFileSync(transcriptFile(id), "utf8"));
  } catch {
    return null;
  }
}
function save(session) {
  mkdirSync(dataDir(), { recursive: true });
  writeFileSync(transcriptFile(session.id), JSON.stringify({ id: session.id, directory: session.directory, messages: session.messages }));
}

/** Sessions open in this process, so a second query on one (a reopen) continues it. */
const live = new Map();
/** Turns that failed once on "flaky", per session. */
const flakyFailed = new Set();

export async function getSessionMessages(id) {
  return (live.get(id)?.messages ?? load(id)?.messages ?? []).map((m) => ({ ...m }));
}
export async function deleteSession(id) {
  live.delete(id);
  try {
    writeFileSync(transcriptFile(id), "{}");
  } catch {
    // never stored
  }
}
export async function listSubagents() {
  return [];
}
export async function getSubagentMessages() {
  return [];
}

export function query({ prompt, options = {} }) {
  return new FakeQuery(prompt, options);
}

class FakeQuery {
  constructor(prompt, options) {
    this.options = options;
    this.out = [];
    this.waiting = null;
    this.closed = false;
    this.queue = [];
    this.running = false;
    this.ctl = null;
    this.effort = options.effort ?? null;
    this.model = options.model ?? "scripted";
    // Like the SDK: a Claude Code process per query (Symbio spawns it): here a small Node process
    // that starts each line it's sent in a shell ("@core spawn <command>"), so agents' programs run under it.
    this.child = options.spawnClaudeCodeProcess?.({
      command: process.execPath,
      args: [
        "-e",
        "require('readline').createInterface({ input: process.stdin }).on('line', (c) => " +
          "require('child_process').spawn(c, { shell: true, stdio: 'ignore', windowsHide: true }).on('spawn', () => console.log('spawned')))",
      ],
      cwd: options.cwd,
      env: process.env,
    });
    this.spawned = [];
    if (this.child?.stdout) createInterface({ input: this.child.stdout }).on("line", () => this.spawned.shift()?.());
    if (options.persistSession === false) {
      this.session = null;
    } else {
      const id = options.resume ?? options.sessionId ?? randomUUID();
      const stored = live.get(id) ?? (options.resume ? load(id) : null);
      this.missing = !!options.resume && !stored?.messages;
      this.session = { id, directory: options.cwd ?? process.cwd(), title: options.title ?? "", messages: stored?.messages ?? [] };
      if (!this.missing) live.set(id, this.session);
    }
    void this.read(prompt);
  }

  async read(prompt) {
    for await (const message of prompt) {
      if (this.closed) return;
      this.accept(message);
    }
  }

  accept(message) {
    if (!this.session) return;
    if (this.missing) {
      this.emit({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, errors: [`No conversation found with session ID: ${this.session.id}`], session_id: this.session.id });
      return;
    }
    const item = { uuid: message.uuid ?? randomUUID(), content: message.message?.content ?? "", shouldQuery: message.shouldQuery !== false };
    if (!item.shouldQuery) {
      // Into the conversation without a turn (verified); its result says nothing ran.
      this.record({ type: "user", uuid: item.uuid, message: { role: "user", content: item.content } });
      this.emit({ type: "user", isReplay: true, uuid: item.uuid, message: { role: "user", content: item.content }, parent_tool_use_id: null });
      if (!this.running) this.emit({ type: "result", subtype: "success", is_error: false, num_turns: 0, result: "", session_id: this.session.id });
      return;
    }
    if (message.priority === "now") this.queue.unshift(item);
    else this.queue.push(item);
    void this.drain();
  }

  // ---- the async iterator Symbio reads messages from

  emit(m) {
    this.out.push({ parent_tool_use_id: null, session_id: this.session?.id, ...m });
    this.waiting?.();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.out.length) yield this.out.shift();
      if (this.closed) return;
      await new Promise((r) => (this.waiting = r));
      this.waiting = null;
    }
  }

  // ---- control requests

  async initializationResult() {
    // The computer's Claude Code, when Symbio runs that one: its version, as it says it (a script in the tests).
    const program = this.options.pathToClaudeCodeExecutable;
    const said = program ? (/\.m?js$/.test(program) ? execFileSync(process.execPath, [program, "--version"], { encoding: "utf8" }) : execFileSync(program, ["--version"], { encoding: "utf8" })) : "";
    const version = program ? /\d+\.\d+\.\d+/.exec(said)?.[0] : null;
    // One this SDK can't drive (the tests' "9.x"): it ends before answering, as a real mismatch would.
    if (version?.startsWith("9.")) throw new Error("Claude Code process exited with code 1");
    return { claude_code_version: version ?? "2.1.332-fake", models: MODELS, account: await this.accountInfo() };
  }
  async accountInfo() {
    return signedIn() ? { email: "e2e@example.com", subscriptionType: "max", tokenSource: "claude.ai", apiProvider: "firstParty" } : { tokenSource: "none", apiProvider: "firstParty" };
  }
  async supportedModels() {
    return MODELS;
  }
  async setModel(model) {
    this.model = model ?? "scripted";
  }
  async applyFlagSettings(settings) {
    if ("effortLevel" in settings) this.effort = settings.effortLevel ?? null;
  }
  async interrupt() {
    if (!this.ctl) return { still_queued: [] };
    this.ctl.aborted = true;
    this.ctl.onAbort?.();
    return { still_queued: [] };
  }
  async stopTask() {}
  close() {
    this.closed = true;
    if (this.ctl) {
      this.ctl.aborted = true;
      this.ctl.onAbort?.();
    }
    this.child?.kill?.();
    this.waiting?.();
  }

  // ---- the scripted model

  record(m) {
    this.session.messages.push({ parent_tool_use_id: null, session_id: this.session.id, ...m });
    save(this.session);
  }

  usage(id) {
    return { id, model: this.model, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
  }

  /** One model call's text, streamed and then given whole, as Claude Code does. */
  say(text) {
    const id = `msg_${randomUUID().slice(0, 12)}`;
    this.emit({ type: "stream_event", event: { type: "message_start", message: { id } } });
    this.emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
    this.emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
    const m = { type: "assistant", uuid: randomUUID(), message: { ...this.usage(id), role: "assistant", type: "message", content: [{ type: "text", text }] } };
    this.record(m);
    this.emit(m);
    this.emit({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
  }

  /** One tool call: the model asks for it, the PreToolUse hook decides, it runs. */
  async toolCall(name, input, run) {
    const id = `toolu_${randomUUID().slice(0, 12)}`;
    const call = { type: "assistant", uuid: randomUUID(), message: { ...this.usage(`msg_${randomUUID().slice(0, 12)}`), role: "assistant", type: "message", content: [{ type: "tool_use", id, name, input }] } };
    this.record(call);
    this.emit(call);
    let result;
    const hook = this.options.hooks?.PreToolUse?.[0]?.hooks?.[0];
    const decision = hook ? await hook({ hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: id }, id, { signal: new AbortController().signal }) : {};
    const out = decision?.hookSpecificOutput;
    if (out?.permissionDecision === "deny") {
      result = { error: `PreToolUse:${name} hook error: ${out.permissionDecisionReason ?? "denied"}` };
    } else {
      try {
        if (!out?.permissionDecision) {
          const allowed = await this.options.canUseTool?.(name, input, { signal: new AbortController().signal, toolUseID: id });
          if (allowed && allowed.behavior !== "allow") throw new Error(allowed.message ?? "The user doesn't want to proceed with this tool use.");
          if (allowed?.updatedInput) input = allowed.updatedInput;
        }
        result = await run(input);
      } catch (err) {
        result = { error: String(err?.message ?? err) };
      }
    }
    const block = { type: "tool_result", tool_use_id: id, content: result.error ?? result.text, ...(result.error ? { is_error: true } : {}) };
    const m = { type: "user", uuid: randomUUID(), message: { role: "user", content: [block] } };
    this.record(m);
    this.emit(m);
  }

  async callSymbio(name, args) {
    const server = this.options.mcpServers?.symbio;
    if (!server?.url) return { error: "Symbio's tools aren't configured for this session" };
    const res = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(server.headers ?? {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: args } }),
    });
    const body = await res.json().catch(() => null);
    if (body?.error) return { error: body.error.message };
    const text = (body?.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    return body?.result?.isError ? { error: text } : { text };
  }

  agentName() {
    const t = this.session.title;
    return t.includes(" · ") ? t.split(" · ").pop() : "core";
  }

  stepsFor(text) {
    const me = this.agentName();
    const steps = [];
    for (const line of String(text).split(/\r?\n/)) {
      const m = line.trim().match(/^@([\w-]+)\s+(\w+)\s*(.*)$/);
      if (m && m[1] === me) steps.push({ kind: m[2], rest: m[3] });
    }
    return steps;
  }

  async runStep(step, ctl) {
    const o = this.options;
    switch (step.kind) {
      case "effort":
        return this.say(`effort: ${this.effort ?? "default"}`);
      case "spawn":
        if (this.child?.stdin) {
          const started = new Promise((resolve) => this.spawned.push(resolve));
          this.child.stdin.write(`${step.rest}\n`);
          await started;
        }
        return this.say("started");
      // The skills the session may use, as Claude Code would list them to the model.
      case "skills":
        if (!o.skills) return this.say("skills: (all)");
        return this.say(`skills: ${o.skills.map((s) => s.replace(/^symbio:/, "")).sort().join(", ") || "none"}`);
      case "knows":
        return this.say(`knows: ${String(o.systemPrompt?.append ?? "").includes(step.rest) ? "yes" : "no"}`);
      case "coauthor":
        return this.say(`coauthor: ${o.settings?.attribution?.commit === "" ? "off" : "on"}`);
      case "say":
        return this.say(step.rest.replace(/\\n/g, "\n"));
      case "wait":
        return new Promise((r) => setTimeout(r, Number(step.rest) || 500));
      case "tool": {
        const m = step.rest.match(/^([\w.-]+)\s*(.*)$/);
        const args = m[2] ? JSON.parse(m[2]) : {};
        return this.toolCall(`mcp__symbio__${m[1]}`, args, () => this.callSymbio(m[1], args));
      }
      // "@name loadskill <skill>": Claude Code's Skill tool, on Symbio's plugin (verified, docs/claude-api.md).
      case "loadskill":
        return this.toolCall("Skill", { skill: `symbio:${step.rest}` }, async () => ({ text: `Launching skill: symbio:${step.rest}` }));
      case "shell":
        return this.toolCall("Bash", { command: step.rest, description: "Run a command" }, async () => {
          try {
            return { text: execSync(step.rest, { cwd: this.session.directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }) };
          } catch (err) {
            return { error: `Exit code ${err.status ?? 1}\n${err.stdout ?? ""}${err.stderr ?? ""}` };
          }
        });
      case "write": {
        const m = step.rest.match(/^(\S+)\s+([\s\S]*)$/);
        const file = path.resolve(this.session.directory, m[1]);
        return this.toolCall("Write", { file_path: file, content: m[2].replace(/\\n/g, "\n") + "\n" }, async (input) => {
          const existed = existsSync(file);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, input.content);
          return { text: existed ? `The file ${file} has been updated successfully.` : `File created successfully at: ${file}` };
        });
      }
      case "question": {
        const [question, ...choices] = step.rest.split("|").map((s) => s.trim());
        const input = { questions: [{ question, header: "Question", options: choices.map((c) => ({ label: c, description: c })), multiSelect: false }] };
        return this.toolCall("AskUserQuestion", input, async (answered) => {
          if (ctl.aborted) throw new Error("The user didn't answer (interrupted).");
          const answer = answered.answers?.[question];
          if (answer === undefined) throw new Error("The user didn't answer.");
          return { text: `The user answered: "${question}"="${answer}". Read the answers carefully.` };
        });
      }
      default:
        return this.say(`(unknown fake step "${step.kind}")`);
    }
  }

  /** One waiting prompt at a time; each is one turn. */
  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length && !this.closed) {
        const item = this.queue.shift();
        this.record({ type: "user", uuid: item.uuid, message: { role: "user", content: item.content } });
        this.emit({ type: "user", isReplay: true, uuid: item.uuid, message: { role: "user", content: item.content } });
        this.emit({ type: "system", subtype: "init", model: this.model, cwd: this.session.directory });
        const known = MODELS.some((m) => m.value === this.model);
        const flaky = this.model === "flaky" && !flakyFailed.has(this.session.id);
        // "@name fail <message>": the provider fails this turn with that message (a network error, a full context…).
        const fail = this.stepsFor(typeof item.content === "string" ? item.content : (item.content ?? []).map((c) => c.text ?? "").join("\n")).find((s) => s.kind === "fail");
        if (this.model === "unavailable" || !known || flaky || fail) {
          // Like the real one: Claude Code's own message, then a failed result; the prompt stays.
          if (flaky) flakyFailed.add(this.session.id);
          const text = fail ? `API Error: ${fail.rest}` : flaky ? "API Error: 529 Overloaded" : `API Error: model "${this.model}" not found`;
          const m = { type: "assistant", uuid: randomUUID(), error: fail ? "unknown" : flaky ? "overloaded" : "model_not_found", message: { id: randomUUID(), model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] } };
          this.record(m);
          this.emit(m);
          this.emit({ type: "result", subtype: "success", is_error: true, result: text, num_turns: 1, user_message_uuid: item.uuid });
          continue;
        }
        const ctl = { aborted: false, onAbort: null };
        this.ctl = ctl;
        const text = typeof item.content === "string" ? item.content : (item.content ?? []).map((c) => c.text ?? "").join("\n");
        const steps = this.stepsFor(text);
        if (!steps.length) steps.push({ kind: "say", rest: `Noted (${this.agentName()}): ${(text.split(/\r?\n/).find((l) => l.trim()) ?? "").slice(0, 80)}` });
        for (const step of steps) {
          if (ctl.aborted) break;
          await this.runStep(step, ctl);
        }
        this.ctl = null;
        if (ctl.aborted) {
          this.record({ type: "user", uuid: randomUUID(), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
          this.emit({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, user_message_uuid: item.uuid });
          continue;
        }
        this.emit({ type: "result", subtype: "success", is_error: false, result: "done", num_turns: 1, user_message_uuid: item.uuid, modelUsage: { [this.model]: { contextWindow: 200000 } } });
      }
    } finally {
      this.running = false;
    }
  }
}

// ---- as a program: Claude Code's sign-in (`claude auth login`)

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, sub] = process.argv.slice(2);
  if (cmd === "auth" && sub === "login") {
    console.log("Opening browser to sign in…");
    console.log("If the browser didn't open, visit:");
    console.log("https://claude.ai/oauth/authorize?fake=1");
    setTimeout(() => {
      mkdirSync(dataDir(), { recursive: true });
      writeFileSync(signedInFile(), "yes");
      console.log("Login successful.");
      process.exit(0);
    }, 1500);
  } else {
    console.log("2.1.332 (Claude Code, fake)");
  }
}
