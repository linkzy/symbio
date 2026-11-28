// Codex as an agent runtime (src/server/codex/runtime.ts), against the end-to-end tests' stand-in for
// `codex app-server` (tests/e2e/fake-codex.mjs), which keeps its threads under SYMBIO_HOME like
// Codex keeps them under ~/.codex.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = mkdtempSync(path.join(os.tmpdir(), "symbio-codex-test-"));
process.env.SYMBIO_HOME = home;
process.env.SYMBIO_CODEX_BIN = path.resolve(import.meta.dirname, "e2e/fake-codex.mjs");
const { CodexRuntime, accountLabel, changesBetween, innerCommand, toHistory, toModels } = await import("../src/server/codex/runtime.js");

const folder = () => mkdtempSync(path.join(os.tmpdir(), "symbio-codex-work-"));

async function runtime() {
  const r = new CodexRuntime(path.join(home, "codex"));
  const events: any[] = [];
  r.on("event", (e) => events.push(e));
  await r.start();
  return { r, events };
}

const until = async (what: string, check: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${what}`);
};
const turnEnded = (events: any[], id: string, n = 1) =>
  until("the turn to end", () => events.filter((e) => e.data.sessionID === id && /^session\.execution\.(succeeded|failed)$/.test(e.type)).length >= n);
const historyText = async (r: any, id: string) => JSON.stringify(await r.history(id));

test("a thread works in its folder; its turn, text and usage reach the team, and its prompt keeps Symbio's id", async () => {
  const { r, events } = await runtime();
  assert.equal(r.login, "e2e@example.com (ChatGPT free)");
  assert.deepEqual((await r.listModels()).map((m: any) => m.id), ["scripted", "scripted-2", "unavailable", "flaky"]);
  const id = await r.createSession({ title: "P · core", directory: folder(), model: "codex/scripted", permissions: [], toolsUrl: "http://127.0.0.1:1/mcp", skills: ["review"] });
  await r.setInstruction(id, "symbio-role", "You are core.");
  const sent = await r.prompt(id, "@core say Hello\n@core knows You are core.\n@core skills", "queue");
  await turnEnded(events, id);
  const mine = events.filter((e) => e.data.sessionID === id).map((e) => e.type);
  assert.ok(mine.includes("session.execution.started") && mine.includes("session.text.ended") && mine.includes("session.usage.updated"));
  assert.equal(events.find((e) => e.type === "session.inbox.delivered")?.data.inboxID, sent);
  const history = await r.history(id);
  assert.equal(history[0].id, sent);
  assert.match(JSON.stringify(history), /Hello.*knows: yes.*skills: review/);
  assert.ok(((await r.sessionUsage(id))?.output ?? 0) > 0);
  await r.stop();
});

test("prompts sent mid-turn wait for it (and can be taken back); steering reaches the turn", async () => {
  const { r, events } = await runtime();
  const id = await r.createSession({ title: "P · core", directory: folder(), model: "codex/scripted", permissions: [], toolsUrl: "http://127.0.0.1:1/mcp" });
  await r.prompt(id, "@core wait 1500\n@core say first", "queue");
  await until("the turn to start", () => events.some((e) => e.type === "session.execution.started"));
  const queued = await r.prompt(id, "@core say second", "queue");
  const taken = await r.prompt(id, "@core say never", "queue");
  await r.prompt(id, "@core say steered", "steer");
  assert.deepEqual(await r.queued(id), [queued, taken]);
  assert.equal(await r.cancelQueued(id, taken!), true);
  await turnEnded(events, id, 2);
  const text = await historyText(r, id);
  assert.match(text, /first.*steered|steered.*first/);
  assert.match(text, /second/);
  assert.doesNotMatch(text, /never/);
  await r.stop();
});

test("Symbio's rules answer Codex's approvals: refused with Symbio's reason in the chat, asked of the human, or allowed", async () => {
  const { r, events } = await runtime();
  const dir = folder();
  const rules = [
    { action: "edit", resource: "*blocked.txt", effect: "deny" as const },
    { action: "shell", resource: "echo asked*", effect: "ask" as const },
  ];
  const id = await r.createSession({ title: "P · core", directory: dir, model: "codex/scripted", permissions: rules, toolsUrl: "http://127.0.0.1:1/mcp" });
  await r.prompt(id, "@core write blocked.txt nope\n@core write fine.txt yes\n@core shell echo asked", "queue");
  await until("the shell to be asked about", () => events.some((e) => e.type === "permission.asked"));
  const asked = events.find((e) => e.type === "permission.asked");
  assert.deepEqual([asked.data.action, asked.data.resources], ["shell", ["echo asked"]], "the command without Codex's shell around it");
  await r.answerPermission(id, asked.data.id, "once");
  await turnEnded(events, id);
  assert.ok(!existsSync(path.join(dir, "blocked.txt")));
  assert.equal(readFileSync(path.join(dir, "fine.txt"), "utf8"), "yes\n");
  const text = await historyText(r, id);
  assert.match(text, /Symbio blocks this \(edit/);
  assert.match(text, /asked/);
  await r.stop();
});

test("notes join without a turn and show in the history; after a restart the thread resumes, and new instructions reach it", async () => {
  const first = await runtime();
  const dir = folder();
  const id = await first.r.createSession({ title: "P · core", directory: dir, model: "codex/scripted", effort: "high", permissions: [], toolsUrl: "http://127.0.0.1:1/mcp" });
  await first.r.setInstruction(id, "symbio-role", "OLD BRIEF");
  await first.r.note(id, "A note from Symbio");
  await first.r.prompt(id, "@core knows OLD BRIEF", "queue");
  await turnEnded(first.events, id);
  assert.equal(first.events.filter((e) => e.type === "session.execution.started").length, 1, "the note ran no turn");
  await first.r.stop();

  const again = await runtime();
  await again.r.ensureTools(dir, "http://127.0.0.1:2/mcp");
  await again.r.setInstruction(id, "symbio-role", "NEW BRIEF");
  await again.r.prompt(id, "@core knows NEW BRIEF\n@core effort", "queue");
  await turnEnded(again.events, id);
  const history = await again.r.history(id);
  assert.equal(history.find((m: any) => m.type === "synthetic")?.text, "A note from Symbio");
  assert.match(JSON.stringify(history), /knows: yes.*knows: yes.*effort: high/);
  await again.r.stop();
});

test("Codex's accounts, models, commands and stored turns as Symbio sees them", () => {
  assert.equal(accountLabel({ type: "chatgpt", email: "a@b.c", planType: "plus" }), "a@b.c (ChatGPT plus)");
  assert.equal(accountLabel({ type: "apiKey" }), "an OpenAI API key");
  assert.equal(accountLabel(null), null);
  assert.deepEqual(
    toModels([
      { id: "gpt-6-luna", model: "gpt-6-luna", displayName: "GPT-6-Luna", hidden: false, inputModalities: ["text", "image"], supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] },
      { id: "secret", model: "secret", hidden: true },
    ]).map((m) => [m.providerID, m.id, m.name, m.efforts, m.raw.capabilities.input]),
    [["codex", "gpt-6-luna", "GPT-6-Luna", ["low", "high"], ["text", "image"]]],
  );
  // As Codex asks about them on Windows (verified) and elsewhere.
  assert.equal(innerCommand(`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command 'Get-Content ''my file.txt'''`), "Get-Content 'my file.txt'");
  assert.equal(innerCommand(`/bin/bash -lc 'git status'`), "git status");
  assert.equal(innerCommand(`/bin/bash -lc "echo \\"it's \\$HOME\\""`), `echo "it's $HOME"`);
  assert.equal(innerCommand("ls"), "ls");

  const dir = path.resolve("/work");
  const turns = [
    {
      id: "t1",
      status: "completed",
      items: [
        { type: "userMessage", id: "i1", clientId: "u1", startedAtMs: 10, content: [{ type: "text", text: "First" }] },
        { type: "fileChange", id: "f1", status: "completed", changes: [{ path: path.join(dir, "new.txt"), kind: { type: "add" }, diff: "one\ntwo\n" }, { path: path.join(dir, "old.txt"), kind: { type: "update" }, diff: "@@ -1 +1 @@\n-a\n+b\n" }] },
        { type: "commandExecution", id: "c1", command: "bash -lc 'ls'", status: "declined", aggregatedOutput: null },
        { type: "agentMessage", id: "m1", text: "done" },
      ],
    },
    { id: "t2", status: "failed", error: { message: "model not found" }, items: [{ type: "userMessage", id: "i2", clientId: null, startedAtMs: 30, content: [{ type: "text", text: "Second" }] }] },
  ];
  const history = toHistory(turns, new Map([["c1", "Symbio blocks this (shell: ls)."]]), [{ at: 20, text: "A note" }]);
  assert.deepEqual(history.map((m: any) => m.type), ["user", "assistant", "synthetic", "user", "assistant"]);
  assert.equal(history[0].id, "u1");
  assert.equal(history[1].content[1].state.error.message, "Symbio blocks this (shell: ls).");
  assert.equal(history[4].error.message, "model not found");
  assert.deepEqual(
    changesBetween(turns, "u1", "u1", dir).map((c) => [c.file, c.status, c.additions, c.deletions]),
    [
      ["new.txt", "added", 2, 0],
      ["old.txt", "modified", 1, 1],
    ],
  );
});
