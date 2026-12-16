#!/usr/bin/env node
// A stand-in for OpenAI's Codex CLI (`codex app-server`), for Symbio's end-to-end tests: the same
// JSON-RPC requests, server requests (approvals, questions) and notifications Symbio's Codex runtime
// uses (src/server/codex/runtime.ts; shapes verified live in docs/codex-api.md), with the same
// scripted "model" as fake-opencode.mjs. Symbio runs it in place of Codex through SYMBIO_CODEX_BIN.
//
// The script lives in the messages. A line `@<agent> <step>` is run by that agent (matched on the
// end of its thread's name, "<project> · <agent>"):
//
//   @core say Hello there                       a text reply
//   @core tool spawn_agent {"name":"writer",…}  call a Symbio tool, through Symbio's MCP server
//   @writer shell git commit -am "…"            run a command in the agent's folder
//   @writer write notes.txt Some text           write a file in the agent's folder
//   @core question Drink? | Tea | Coffee        ask the human (Codex's request_user_input); waits
//   @core wait 1500                             pause (milliseconds)
//
// Commands and file changes are put to Symbio for approval first, as Codex's are with the approval
// policy "untrusted". A thread on the model "unavailable" fails every turn.

import { execSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const MODELS = [
  { id: "scripted", model: "scripted", displayName: "Scripted", description: "Scripted", hidden: false, isDefault: true, inputModalities: ["text", "image"], supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }], defaultReasoningEffort: "medium" },
  { id: "scripted-2", model: "scripted-2", displayName: "Scripted 2", description: "Scripted 2", hidden: false, isDefault: false, inputModalities: ["text"], supportedReasoningEfforts: [], defaultReasoningEffort: null },
  { id: "unavailable", model: "unavailable", displayName: "Unavailable", description: "Fails every turn", hidden: false, isDefault: false, inputModalities: ["text"], supportedReasoningEfforts: [], defaultReasoningEffort: null },
  { id: "flaky", model: "flaky", displayName: "Flaky", description: "Overloaded once", hidden: false, isDefault: false, inputModalities: ["text"], supportedReasoningEfforts: [], defaultReasoningEffort: null },
];

if (process.argv[2] === "--version") {
  console.log("codex-cli 0.172.0-fake");
  process.exit(0);
}

const dataDir = path.join(process.env.SYMBIO_HOME ?? process.cwd(), "fake-codex");
mkdirSync(dataDir, { recursive: true });
const signedInFile = path.join(dataDir, "signed-in");
const signedIn = () => process.env.SYMBIO_FAKE_CODEX_SIGNED_OUT !== "1" || existsSync(signedInFile);
const threadFile = (id) => path.join(dataDir, `${id}.json`);

/** Threads, as Codex stores them (they outlive the process). */
const threads = new Map();
function load(id) {
  if (threads.has(id)) return threads.get(id);
  try {
    const t = JSON.parse(readFileSync(threadFile(id), "utf8"));
    t.running = null;
    t.queue = [];
    threads.set(id, t);
    return t;
  } catch {
    return null;
  }
}
const save = (t) => writeFileSync(threadFile(t.id), JSON.stringify({ ...t, running: null, queue: [] }));

let skillRoots = [];
const flakyFailed = new Set();

// ---------------------------------------------------------------- JSON-RPC over stdio

let nextId = 1;
const waiting = new Map();
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const notify = (method, params) => send({ method, params });
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = `srv-${nextId++}`;
    waiting.set(id, resolve);
    send({ id, method, params });
  });

createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.id !== undefined && !m.method) {
    waiting.get(m.id)?.(m.result ?? null);
    waiting.delete(m.id);
    return;
  }
  if (!m.method || m.id === undefined) return; // notifications (initialized)
  Promise.resolve()
    .then(() => handle(m.method, m.params ?? {}))
    .then((result) => send({ id: m.id, result: result ?? {} }))
    .catch((err) => send({ id: m.id, error: { code: -32600, message: String(err?.message ?? err) } }));
});
process.stdin.on("end", () => process.exit(0));

async function handle(method, p) {
  switch (method) {
    case "initialize":
      return { userAgent: "symbio/0.172.0 (fake)", codexHome: dataDir, platformFamily: process.platform, platformOs: process.platform };
    case "skills/extraRoots/set":
      skillRoots = p.extraRoots ?? [];
      return {};
    case "account/read":
      return signedIn() ? { account: { type: "chatgpt", email: "e2e@example.com", planType: "free", workspaceName: null }, requiresOpenaiAuth: true } : { account: null, requiresOpenaiAuth: true };
    case "account/login/start": {
      const loginId = randomUUID();
      setTimeout(() => {
        writeFileSync(signedInFile, "yes");
        notify("account/login/completed", { loginId, success: true, error: null });
      }, 1500);
      return { type: "chatgptDeviceCode", loginId, verificationUrl: "https://auth.openai.com/codex/device", userCode: "FAKE-5678" };
    }
    case "account/login/cancel":
      return {};
    case "model/list":
      if (!signedIn()) throw new Error("Not signed in");
      return { data: MODELS, nextCursor: null };
    case "thread/start": {
      const t = { id: randomUUID(), cwd: p.cwd ?? process.cwd(), name: "", model: p.model ?? "scripted", config: p.config ?? {}, instructions: p.developerInstructions ?? "", turns: [], running: null, queue: [] };
      threads.set(t.id, t);
      save(t);
      notify("thread/started", { thread: { id: t.id } });
      return { thread: { id: t.id, cwd: t.cwd } };
    }
    case "thread/resume": {
      const t = load(p.threadId);
      if (!t) throw new Error(`no rollout found for thread id ${p.threadId}`);
      if (p.config) t.config = p.config;
      if (p.cwd) t.cwd = p.cwd;
      return { thread: { id: t.id, cwd: t.cwd } };
    }
    case "thread/name/set": {
      const t = load(p.threadId);
      if (t) {
        t.name = p.name ?? "";
        save(t);
      }
      return {};
    }
    case "thread/delete":
      threads.delete(p.threadId);
      writeFileSync(threadFile(p.threadId), "{}");
      return {};
    case "thread/inject_items": {
      const t = load(p.threadId);
      if (!t) throw new Error("thread not loaded");
      for (const item of p.items ?? []) {
        const text = (item.content ?? []).map((c) => c.text ?? "").join("\n");
        // New instructions come as developer messages; notes as user messages (not shown as turns, as in Codex).
        if (item.role === "developer") t.instructions += `\n\n${text}`;
        else (t.notes ??= []).push(text);
      }
      save(t);
      return {};
    }
    case "thread/turns/list": {
      const t = load(p.threadId);
      if (!t) throw new Error("thread not found");
      return { data: t.turns, nextCursor: null };
    }
    case "turn/start": {
      const t = load(p.threadId);
      if (!t) throw new Error("thread not loaded");
      if (p.model) t.model = p.model;
      t.effort = p.effort ?? null;
      const turn = { id: randomUUID(), items: [], status: "inProgress", error: null };
      t.turns.push(turn);
      void runTurn(t, turn, { id: randomUUID(), clientId: p.clientUserMessageId ?? null, text: text(p.input) });
      return { turn: { id: turn.id, items: [], status: "inProgress", error: null } };
    }
    case "turn/steer": {
      const t = load(p.threadId);
      if (!t?.running || t.running.turn.id !== p.expectedTurnId) throw new Error(`expected active turn id ${p.expectedTurnId}`);
      t.running.steps.push(...stepsFor(t, text(p.input)));
      record(t, t.running.turn, { type: "userMessage", id: randomUUID(), clientId: p.clientUserMessageId ?? null, content: [{ type: "text", text: text(p.input) }], startedAtMs: Date.now() });
      return { turnId: t.running.turn.id };
    }
    case "turn/interrupt": {
      const t = load(p.threadId);
      if (t?.running) {
        t.running.aborted = true;
        t.running.onAbort?.();
      }
      return {};
    }
    default:
      throw new Error(`fake codex: unknown method ${method}`);
  }
}

const text = (input) => (input ?? []).map((i) => i.text ?? "").join("\n");

// ---------------------------------------------------------------- the scripted model

const agentName = (t) => (t.name.includes(" · ") ? t.name.split(" · ").pop() : "core");

function stepsFor(t, prompt) {
  const me = agentName(t);
  const steps = [];
  for (const line of String(prompt).split(/\r?\n/)) {
    const m = line.trim().match(/^@([\w-]+)\s+(\w+)\s*(.*)$/);
    if (m && m[1] === me) steps.push({ kind: m[2], rest: m[3] });
  }
  return steps;
}

function record(t, turn, item) {
  notify("item/started", { threadId: t.id, turnId: turn.id, item });
  turn.items.push(item);
  notify("item/completed", { threadId: t.id, turnId: turn.id, item });
  save(t);
}

function say(t, turn, words) {
  const item = { type: "agentMessage", id: `msg_${randomUUID().slice(0, 12)}`, text: "" };
  notify("item/started", { threadId: t.id, turnId: turn.id, item });
  notify("item/agentMessage/delta", { threadId: t.id, turnId: turn.id, itemId: item.id, delta: words });
  item.text = words;
  turn.items.push(item);
  notify("item/completed", { threadId: t.id, turnId: turn.id, item });
  t.tokens = (t.tokens ?? 0) + 15;
  notify("thread/tokenUsage/updated", {
    threadId: t.id,
    turnId: turn.id,
    tokenUsage: { total: { totalTokens: t.tokens, inputTokens: (t.tokens / 3) * 2, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: t.tokens / 3, reasoningOutputTokens: 0 }, last: { totalTokens: 1015, inputTokens: 1010, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 }, modelContextWindow: 128000 },
  });
  save(t);
}

/** A step that becomes an item: started, approved (or not) by Symbio, then completed. */
async function itemStep(t, turn, item, approval, run) {
  notify("item/started", { threadId: t.id, turnId: turn.id, item });
  let ok = true;
  if (approval) {
    const answer = await ask(approval, { threadId: t.id, turnId: turn.id, itemId: item.id, startedAtMs: Date.now(), ...(item.type === "commandExecution" ? { command: item.command, cwd: t.cwd } : {}) });
    ok = answer?.decision === "accept" || answer?.decision === "acceptForSession";
  }
  Object.assign(item, ok ? await run() : { status: "declined" });
  turn.items.push(item);
  notify("item/completed", { threadId: t.id, turnId: turn.id, item });
  save(t);
}

async function callSymbio(t, name, args) {
  const server = t.config?.mcp_servers?.symbio;
  if (!server?.url) return { error: "Symbio's tools aren't configured for this thread" };
  const res = await fetch(server.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(server.http_headers ?? {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.json().catch(() => null);
  if (body?.error) return { error: body.error.message };
  const out = (body?.result?.content ?? []).map((c) => c.text ?? "").join("\n");
  return body?.result?.isError ? { error: out } : { text: out };
}

/** Skills a thread has: Symbio's folders, minus the ones its config turns off. */
function skillsOf(t) {
  const off = new Set((t.config?.skills?.config ?? []).filter((s) => s.enabled === false).map((s) => s.name));
  const names = skillRoots.flatMap((d) => (existsSync(d) ? readdirSync(d).filter((n) => existsSync(path.join(d, n, "SKILL.md"))) : []));
  return [...new Set(names)].filter((n) => !off.has(n)).sort();
}

let runtimeChildren = [];
async function runStep(t, turn, step, ctl) {
  switch (step.kind) {
    case "say":
      return say(t, turn, step.rest.replace(/\\n/g, "\n"));
    case "wait":
      return new Promise((r) => {
        const timer = setTimeout(r, Number(step.rest) || 500);
        ctl.onAbort = () => {
          clearTimeout(timer);
          r();
        };
      });
    case "effort":
      return say(t, turn, `effort: ${t.effort ?? "default"}`);
    case "knows":
      return say(t, turn, `knows: ${t.instructions.includes(step.rest) ? "yes" : "no"}`);
    case "skills":
      return say(t, turn, `skills: ${skillsOf(t).join(", ") || "none"}`);
    // Codex adds its co-author line unless told its attribution is off.
    case "coauthor":
      return say(t, turn, `coauthor: ${t.instructions.lastIndexOf("attribution is disabled") > t.instructions.lastIndexOf("attribution is enabled") ? "off" : "on"}`);
    // A program that keeps running, started under this process (Codex's), not waited for.
    case "spawn":
      runtimeChildren.push(spawn(step.rest, { shell: true, stdio: "ignore", windowsHide: true }));
      return say(t, turn, "started");
    case "tool": {
      const m = step.rest.match(/^([\w.-]+)\s*(.*)$/);
      const args = m[2] ? JSON.parse(m[2]) : {};
      const item = { type: "mcpToolCall", id: `call_${randomUUID().slice(0, 12)}`, server: "symbio", tool: m[1], arguments: args, status: "inProgress", result: null, error: null };
      notify("item/started", { threadId: t.id, turnId: turn.id, item });
      await ask("mcpServer/elicitation/request", { threadId: t.id, turnId: turn.id, serverName: "symbio", mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", tool_name: m[1] } });
      const res = await callSymbio(t, m[1], args);
      Object.assign(item, res.error ? { status: "failed", error: { message: res.error } } : { status: "completed", result: { content: [{ type: "text", text: res.text }] } });
      turn.items.push(item);
      notify("item/completed", { threadId: t.id, turnId: turn.id, item });
      save(t);
      return;
    }
    // "@name loadskill <skill>": Codex has no skill tool; it reads the skill's SKILL.md with a command (verified, docs/codex-api.md).
    case "loadskill": {
      const file = path.join(skillRoots.find((d) => existsSync(path.join(d, step.rest, "SKILL.md"))) ?? "skills", step.rest, "SKILL.md");
      const command = process.platform === "win32" ? `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command 'Get-Content ''${file}'''` : `/bin/bash -lc 'cat ${file}'`;
      const item = { type: "commandExecution", id: `exec-${randomUUID()}`, command, cwd: t.cwd, status: "inProgress", aggregatedOutput: null, exitCode: null };
      return itemStep(t, turn, item, "item/commandExecution/requestApproval", async () => ({ status: "completed", exitCode: 0, aggregatedOutput: existsSync(file) ? readFileSync(file, "utf8") : "" }));
    }
    case "shell": {
      const shell = process.platform === "win32" ? `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command '${step.rest.replace(/'/g, "''")}'` : `/bin/bash -lc '${step.rest.replace(/'/g, "'\\''")}'`;
      const item = { type: "commandExecution", id: `exec-${randomUUID()}`, command: shell, cwd: t.cwd, status: "inProgress", aggregatedOutput: null, exitCode: null };
      return itemStep(t, turn, item, "item/commandExecution/requestApproval", async () => {
        try {
          return { status: "completed", exitCode: 0, aggregatedOutput: execSync(step.rest, { cwd: t.cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }) };
        } catch (err) {
          return { status: "failed", exitCode: err.status ?? 1, aggregatedOutput: `${err.stdout ?? ""}${err.stderr ?? ""}` };
        }
      });
    }
    case "write": {
      const m = step.rest.match(/^(\S+)\s+([\s\S]*)$/);
      const file = path.resolve(t.cwd, m[1]);
      const content = m[2].replace(/\\n/g, "\n") + "\n";
      const existed = existsSync(file);
      const before = existed ? readFileSync(file, "utf8") : "";
      const diff = existed
        ? `@@ -1,${before.split("\n").length - 1} +1,${content.split("\n").length - 1} @@\n${before.replace(/\n$/, "").split("\n").map((l) => `-${l}`).join("\n")}\n${content.replace(/\n$/, "").split("\n").map((l) => `+${l}`).join("\n")}\n`
        : content;
      const item = { type: "fileChange", id: `exec-${randomUUID()}`, changes: [{ path: file, kind: existed ? { type: "update", move_path: null } : { type: "add" }, diff }], status: "inProgress" };
      return itemStep(t, turn, item, "item/fileChange/requestApproval", async () => {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, content);
        return { status: "completed" };
      });
    }
    case "question": {
      const [question, ...choices] = step.rest.split("|").map((s) => s.trim());
      const q = { id: "q1", header: "Question", question, isOther: true, isSecret: false, options: choices.map((c) => ({ label: c, description: c })) };
      const answered = await Promise.race([
        ask("item/tool/requestUserInput", { threadId: t.id, turnId: turn.id, itemId: randomUUID(), questions: [q], isBlocking: true, autoResolutionMs: null }),
        new Promise((r) => (ctl.onAbort = () => r(null))),
      ]);
      const answer = answered?.answers?.q1?.answers?.[0];
      return say(t, turn, answer ? `The user answered: ${answer}` : "No answer.");
    }
    default:
      return say(t, turn, `(unknown fake step "${step.kind}")`);
  }
}

async function runTurn(t, turn, user) {
  t.running = { turn, steps: [], aborted: false, onAbort: null };
  notify("turn/started", { threadId: t.id, turn: { id: turn.id, items: [], status: "inProgress" } });
  record(t, turn, { type: "userMessage", id: user.id, clientId: user.clientId, content: [{ type: "text", text: user.text }], startedAtMs: Date.now() });
  const finish = (status, error = null) => {
    turn.status = status;
    turn.error = error;
    t.running = null;
    save(t);
    notify("turn/completed", { threadId: t.id, turn: { id: turn.id, items: turn.items, status, error } });
  };
  const known = MODELS.some((m) => m.id === t.model);
  if (t.model === "unavailable" || !known) return finish("failed", { message: `The model \`${t.model}\` does not exist or you do not have access to it.` });
  if (t.model === "flaky" && !flakyFailed.has(t.id)) {
    flakyFailed.add(t.id);
    return finish("failed", { message: "unexpected status 503 Service Unavailable: overloaded" });
  }
  // "@name fail <message>": the provider fails this turn with that message (a network error, a full context…).
  const fail = stepsFor(t, user.text).find((s) => s.kind === "fail");
  if (fail) return finish("failed", { message: fail.rest });
  const run = t.running;
  run.steps.push(...stepsFor(t, user.text));
  if (!run.steps.length) run.steps.push({ kind: "say", rest: `Noted (${agentName(t)}): ${(user.text.split(/\r?\n/).find((l) => l.trim()) ?? "").slice(0, 80)}` });
  while (run.steps.length && !run.aborted) await runStep(t, turn, run.steps.shift(), run);
  finish(run.aborted ? "interrupted" : "completed");
}
