// Claude Code as an agent runtime (src/server/claude/runtime.ts), against the end-to-end tests'
// stand-in for the Claude Agent SDK (tests/e2e/fake-claude.mjs), which keeps its conversations
// under SYMBIO_HOME like Claude Code keeps them under ~/.claude.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const home = mkdtempSync(path.join(os.tmpdir(), "symbio-claude-test-"));
process.env.SYMBIO_HOME = home;
const fake = path.resolve(import.meta.dirname, "e2e/fake-claude.mjs");
const { ClaudeRuntime, accountLabel, changesBetween, permissionCall, toHistory, toModels, toolName } = await import("../src/server/claude/runtime.js");
const { AGENT_PERMISSIONS } = await import("../src/server/guard.js");
const loadSdk = async () => (await import(pathToFileURL(fake).href)) as any;

const folder = () => mkdtempSync(path.join(os.tmpdir(), "symbio-claude-work-"));

async function runtime() {
  const r = new ClaudeRuntime(path.join(home, "claude"), loadSdk);
  const events: any[] = [];
  r.on("event", (e) => events.push(e));
  await r.start();
  return { r, events };
}

const until = async (what: string, check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${what}`);
};
const turnEnded = (events: any[], sessionId: string, n = 1) =>
  until("the turn to end", () => events.filter((e) => e.data.sessionID === sessionId && /^session\.execution\.(succeeded|failed)$/.test(e.type)).length >= n);
const textOf = async (r: any, id: string) => JSON.stringify(await r.history(id));

test("a session starts with its first message, in its folder, and its turn reaches the team as events", async () => {
  const { r, events } = await runtime();
  assert.equal(r.login, "e2e@example.com");
  const dir = folder();
  const id = await r.createSession({ title: "P · core", directory: dir, model: "claude/scripted", permissions: AGENT_PERMISSIONS, toolsUrl: "http://127.0.0.1:1/mcp", skills: ["review"] });
  assert.equal(r.pids().length, 0, "nothing runs before a message");
  await r.setInstruction(id, "symbio-role", "You are core.");
  const sent = await r.prompt(id, "@core say Hello\n@core skills\n@core knows You are core.", "queue");
  await turnEnded(events, id);
  const mine = events.filter((e) => e.data.sessionID === id).map((e) => e.type);
  assert.ok(mine.indexOf("session.execution.started") >= 0 && mine.indexOf("session.execution.started") < mine.indexOf("session.text.ended"));
  assert.ok(mine.includes("session.inbox.delivered"));
  assert.ok(mine.includes("session.text.delta") && mine.includes("session.text.ended"));
  assert.ok(mine.includes("session.usage.updated") && mine.includes("session.context.updated"));
  assert.equal(mine.at(-1), "session.execution.succeeded");
  assert.equal(events.find((e) => e.type === "session.inbox.delivered").data.inboxID, sent);
  const history = await r.history(id);
  assert.equal(history[0].id, sent, "the prompt keeps the id Symbio gave it");
  assert.match(JSON.stringify(history), /Hello.*skills: review.*knows: yes/);
  assert.equal(r.pids().length, 1, "one Claude Code process while it's open");
  const usage = await r.sessionUsage(id);
  assert.deepEqual([usage?.input, usage?.output], [30, 15], "each model call counted once");
  await r.stop();
});

test("notes join the conversation without a turn; instructions changed later apply from the next turn", async () => {
  const { r, events } = await runtime();
  const id = await r.createSession({ title: "P · core", directory: folder(), model: "claude/scripted", permissions: [], toolsUrl: "http://127.0.0.1:1/mcp" });
  await r.note(id, "A note from Symbio");
  await r.prompt(id, "@core knows NEW BRIEF", "queue");
  await turnEnded(events, id);
  assert.equal(events.filter((e) => e.type === "session.execution.started").length, 1, "the note ran no turn");
  await r.setInstruction(id, "symbio-role", "NEW BRIEF");
  await r.note(id, "Another note");
  await r.prompt(id, "@core knows NEW BRIEF", "queue");
  await turnEnded(events, id, 2);
  const history = await r.history(id);
  assert.deepEqual(history.filter((m: any) => m.type === "synthetic").map((m: any) => m.text), ["A note from Symbio", "Another note"]);
  assert.match(JSON.stringify(history), /knows: no.*knows: yes/, "reopened with the new instructions");
  await r.stop();
});

test("Symbio's rules decide every tool: refused with a reason, asked of the human, or allowed", async () => {
  const { r, events } = await runtime();
  const dir = folder();
  const rules = [
    { action: "edit", resource: "*blocked.txt", effect: "deny" as const },
    { action: "shell", resource: "echo asked*", effect: "ask" as const },
  ];
  const id = await r.createSession({ title: "P · core", directory: dir, model: "claude/scripted", permissions: rules, toolsUrl: "http://127.0.0.1:1/mcp" });
  await r.prompt(id, "@core write blocked.txt nope\n@core write fine.txt yes\n@core shell echo asked", "queue");
  await until("the shell to be asked about", () => events.some((e) => e.type === "permission.asked"));
  const asked = events.find((e) => e.type === "permission.asked");
  assert.deepEqual([asked.data.action, asked.data.resources], ["shell", ["echo asked"]]);
  await r.answerPermission(id, asked.data.id, "once");
  await turnEnded(events, id);
  assert.ok(!existsSync(path.join(dir, "blocked.txt")));
  assert.equal(readFileSync(path.join(dir, "fine.txt"), "utf8"), "yes\n");
  const history = await textOf(r, id);
  assert.match(history, /Symbio blocks this \(edit/);
  assert.match(history, /asked/);
  await r.stop();
});

test("the agent's questions (AskUserQuestion) become forms the human answers", async () => {
  const { r, events } = await runtime();
  const id = await r.createSession({ title: "P · core", directory: folder(), model: "claude/scripted", permissions: [], toolsUrl: "http://127.0.0.1:1/mcp" });
  await r.prompt(id, "@core question Drink? | Tea | Coffee", "queue");
  await until("the question", () => events.some((e) => e.type === "session.tool.called" && e.data.name === "question"));
  let forms: any[] = [];
  await until("the form", () => {
    void r.forms(id).then((f: any[]) => (forms = f));
    return forms.length > 0;
  });
  assert.equal(forms[0].title, "Drink?");
  assert.deepEqual(forms[0].fields[0].options.map((o: any) => o.value), ["Tea", "Coffee"]);
  await r.answerForm(id, forms[0].id, { q0: "Coffee" });
  await turnEnded(events, id);
  assert.match(await textOf(r, id), /The user answered: \\"Drink\?\\"=\\"Coffee\\"/);
  await r.stop();
});

test("after Symbio restarts, a session resumes in its folder with its model; a lost conversation starts anew", async () => {
  const first = await runtime();
  const dir = folder();
  const id = await first.r.createSession({ title: "P · core", directory: dir, model: "claude/scripted", effort: "high", permissions: [], toolsUrl: "http://127.0.0.1:1/mcp" });
  await first.r.prompt(id, "@core say before", "queue");
  await turnEnded(first.events, id);
  await first.r.stop();

  const again = await runtime();
  await again.r.ensureTools(dir, "http://127.0.0.1:2/mcp");
  await again.r.prompt(id, "@core effort", "queue");
  await turnEnded(again.events, id);
  assert.match(await textOf(again.r, id), /before.*effort: high/);
  await again.r.stop();

  // Claude Code's conversations were cleared: the turn fails, saying so, and the next one starts a new conversation.
  await (await loadSdk()).deleteSession(id);
  const third = await runtime();
  await third.r.prompt(id, "@core say lost", "queue");
  await turnEnded(third.events, id);
  const failed = third.events.find((e) => e.type === "session.execution.failed");
  assert.match(failed.data.error.message, /No conversation found.*starts a new one/);
  await third.r.prompt(id, "@core say anew", "queue");
  await turnEnded(third.events, id, 2);
  assert.match(await textOf(third.r, id), /@core say lost.*anew/, "what was lost went with the next message");
  await third.r.stop();
});

test("an interrupted turn ends as aborted, and its marker isn't shown as the human's", async () => {
  const { r, events } = await runtime();
  const id = await r.createSession({ title: "P · core", directory: folder(), model: "claude/scripted", permissions: [], toolsUrl: "http://127.0.0.1:1/mcp" });
  await r.prompt(id, "@core wait 3000\n@core say late", "queue");
  await until("the turn to start", () => events.some((e) => e.type === "session.execution.started"));
  await r.interrupt(id);
  await turnEnded(events, id);
  assert.equal(events.find((e) => e.type === "session.execution.failed")?.data.error.type, "aborted");
  assert.doesNotMatch(await textOf(r, id), /Request interrupted/);
  await r.stop();
});

test("Claude Code's models, accounts, tool names and permission calls as Symbio sees them", () => {
  const models = toModels([
    { value: "default", resolvedModel: "code-claude-sonnet-5-5", displayName: "Default" },
    { value: "sonnet", resolvedModel: "code-claude-sonnet-5-5", displayName: "code-claude-sonnet-5-5", supportsEffort: true, supportedEffortLevels: ["low", "max"] },
    { value: "opus", resolvedModel: "code-claude-opus-5-5", displayName: "code-claude-opus-5-5" },
    { value: "claude-fable-5-2", displayName: "Fable", supportsEffort: false, supportedEffortLevels: ["low"] },
  ]);
  assert.deepEqual(
    models.map((m) => [m.providerID, m.id, m.name, m.efforts]),
    [
      ["claude", "code-claude-sonnet-5-5", "code-claude-sonnet-5-5", ["low", "max"]],
      ["claude", "code-claude-opus-5-5", "code-claude-opus-5-5", []],
      ["claude", "claude-fable-5-2", "Fable", []],
    ],
  );
  assert.equal(accountLabel({ apiProvider: "foundry" }), "Microsoft Foundry");
  assert.equal(accountLabel({ email: "me@x.com", apiProvider: "firstParty" }), "me@x.com");
  assert.equal(accountLabel({ tokenSource: "none", apiProvider: "firstParty" }), null);
  assert.equal(toolName("mcp__symbio__send_message"), "symbio_send_message");
  assert.equal(toolName("AskUserQuestion"), "question");
  assert.deepEqual(permissionCall("Bash", { command: "ls" }), { action: "shell", resources: ["ls"] });
  assert.deepEqual(permissionCall("Write", { file_path: "C:\\a.txt" }), { action: "edit", resources: ["C:\\a.txt"] });
  assert.deepEqual(permissionCall("Read", { file_path: "/x" }), { action: "read", resources: ["/x"] });
  assert.equal(permissionCall("mcp__symbio__send_message", {}), null);
});

test("stored messages read back as the chat's history, and a task's changes are what its turns edited", () => {
  const user = (uuid: string, content: any) => ({ type: "user", uuid, parent_tool_use_id: null, message: { role: "user", content } });
  const assistant = (uuid: string, id: string, model: string, content: any[]) => ({ type: "assistant", uuid, parent_tool_use_id: null, message: { id, model, role: "assistant", content } });
  const dir = path.resolve("/work");
  const messages = [
    user("u1", "First task"),
    assistant("a1", "m1", "m-a", [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: path.join(dir, "new.txt"), content: "one\ntwo\n" } }]),
    user("r1", [{ type: "tool_result", tool_use_id: "t1", content: "File created successfully at: new.txt" }]),
    assistant("a2", "m2", "m-a", [{ type: "tool_use", id: "t2", name: "Edit", input: { file_path: path.join(dir, "old.txt"), old_string: "a", new_string: "b" } }]),
    user("r2", [{ type: "tool_result", tool_use_id: "t2", content: "The file has been updated." }]),
    assistant("a3", "m3", "m-a", [{ type: "tool_use", id: "t3", name: "Edit", input: { file_path: path.join(dir, "failed.txt"), old_string: "a", new_string: "b" } }]),
    user("r3", [{ type: "tool_result", tool_use_id: "t3", content: "String not found", is_error: true }]),
    user("n1", "<symbio-note>\nFYI\n</symbio-note>"),
    user("u2", "Second task"),
    assistant("a4", "m4", "m-b", [{ type: "text", text: "done" }]),
    user("i1", [{ type: "text", text: "[Request interrupted by user]" }]),
    { ...assistant("a5", "m5", "x", [{ type: "text", text: "sub-agent" }]), parent_tool_use_id: "t9" },
  ];
  const history = toHistory(messages);
  assert.deepEqual(
    history.map((m: any) => m.type),
    ["user", "assistant", "synthetic", "user", "model-switched", "assistant"],
  );
  assert.equal(history[1].content.length, 3);
  assert.equal(history[1].content[2].state.status, "error");
  assert.equal(history[2].text, "FYI");
  const changes = changesBetween(messages, "u1", "u1", dir);
  assert.deepEqual(
    changes.map((c: any) => [c.file, c.status, c.additions, c.deletions]),
    [
      ["new.txt", "added", 2, 0],
      ["old.txt", "modified", 1, 1],
    ],
  );
  assert.match(changes[1].patch, /-a\n\+b/);
  assert.deepEqual(changesBetween(messages, "u2", "u2", dir), [], "the second task edited nothing");
});
