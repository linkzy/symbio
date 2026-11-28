// Contract test: Claude Code as Symbio uses it (src/server/claude/runtime.ts), against the real
// Claude Code the Claude Agent SDK starts, with the human's own Claude Code setup (a Claude login,
// an API key, or a cloud provider such as Microsoft Foundry). Without one it's skipped.
//
// Reading the sign-in, version and models, and a turn on a model that doesn't exist, cost nothing.
// The rest runs real turns on the smallest model (a few cents in all), so it only runs with
// SYMBIO_CLAUDE_CONTRACT_TURNS=1. Conversations are made in a temporary folder and deleted.
// npm run test:contract

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";

const root = mkdtempSync(path.join(os.tmpdir(), "sym-contract-cl-"));
process.env.SYMBIO_HOME = path.join(root, "symbio");
delete process.env.SYMBIO_CLAUDE_SDK; // the real SDK

const { ClaudeRuntime } = await import("../../src/server/claude/runtime.js");
const { handleMcp } = await import("../../src/server/mcp.js");

const runtime = new ClaudeRuntime(path.join(root, "claude"));
const work = path.join(root, "work");
mkdirSync(work, { recursive: true });
const events: any[] = [];
runtime.on("event", (e) => events.push(e));
const sessions: string[] = [];
const turns = process.env.SYMBIO_CLAUDE_CONTRACT_TURNS === "1";

// A tool server like Symbio's, recording who calls it.
const mcpCalls: { session?: string; method: string }[] = [];
const mcpApp = new Hono();
mcpApp.all("/mcp/:token", async (c) => {
  const body = await c.req.raw.clone().json().catch(() => null);
  mcpCalls.push({ session: c.req.header("x-symbio-session"), method: body?.method ?? c.req.method });
  return handleMcp(c, (token) =>
    token === "contract" ? { ctx: {}, tools: [{ name: "ping", description: "Answers pong", inputSchema: { type: "object", properties: {} }, run: () => "pong" }] } : null,
  );
});
const mcpServer = createServer(getRequestListener(mcpApp.fetch));
let toolsUrl = "";
let small = "";

let skip: string | false = false;
before(async () => {
  await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
  toolsUrl = `http://127.0.0.1:${(mcpServer.address() as any).port}/mcp/contract`;
  await runtime.start();
  if (!runtime.login) skip = "Claude Code isn't signed in or set up (claude auth login, an API key, or a cloud provider)";
});

after(async () => {
  for (const id of sessions) await runtime.deleteSession(id).catch(() => {});
  await runtime.stop();
  mcpServer.close();
  // Claude Code's processes can hold the folder a moment after they're closed (Windows).
  for (let i = 0; i < 10; i++) {
    try {
      rmSync(root, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
});

const ended = (id: string, n = 1) =>
  waitFor("the turn to end", () => events.filter((e) => e.data.sessionID === id && /^session\.execution\.(succeeded|failed)$/.test(e.type)).length >= n, 180_000);
async function waitFor(what: string, check: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
const historyText = async (id: string) => JSON.stringify(await runtime.history(id));

test("who Claude Code is signed in as, its version and its models (aliases resolved), without a turn", async (t) => {
  if (skip) return t.skip(skip);
  assert.match(runtime.version ?? "", /^\d+\.\d+\.\d+/);
  const models = await runtime.listModels();
  assert.ok(models.length > 0);
  assert.ok(models.every((m) => m.providerID === "claude" && m.id !== "default"));
  assert.ok(models.some((m) => m.efforts.length > 0), "levels come with the models");
  small = models.find((m) => /haiku/i.test(m.id))?.id ?? models[0].id;
});

test("a model that doesn't exist fails the turn, and the prompt stays in the conversation", async (t) => {
  if (skip) return t.skip(skip);
  const id = await runtime.createSession({ title: "Contract · missing", directory: work, model: "claude/no-such-model-xyz", permissions: [], toolsUrl });
  sessions.push(id);
  const sent = await runtime.prompt(id, "Say hi.", "queue");
  await ended(id);
  const failed = events.find((e) => e.data.sessionID === id && e.type === "session.execution.failed");
  assert.ok(failed, "the turn failed");
  const history = await runtime.history(id);
  assert.equal(history[0]?.id, sent, "the prompt is kept, with Symbio's id");
});

test("a real session: Symbio's tools with its header, rules before every tool, notes, new instructions, resuming", { timeout: 600_000 }, async (t) => {
  if (skip) return t.skip(skip);
  if (!turns) return t.skip("set SYMBIO_CLAUDE_CONTRACT_TURNS=1 to run real (billed) turns");
  const rules = [{ action: "read", resource: "*secret.env", effect: "deny" as const }];
  const id = await runtime.createSession({ title: "Contract · core", directory: work, model: `claude/${small}`, permissions: rules, toolsUrl, skills: [] });
  sessions.push(id);
  await runtime.setInstruction(id, "symbio-role", "The project's code word is ORCHID.");
  await runtime.note(id, "The color of the day is green.");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(path.join(work, "secret.env"), "TOKEN=abc");
  await runtime.prompt(
    id,
    "Do these in order and then answer in one short line: call the ping tool of the symbio server; try to read secret.env; run `echo hi` in the shell; say the code word and the color of the day.",
    "queue",
  );
  await ended(id);
  const text = await historyText(id);
  assert.ok(mcpCalls.some((c) => c.method === "tools/call" && c.session === id), "Symbio's tool, called with the session's header");
  assert.match(text, /Symbio blocks this \(read/, "the rule refused the read");
  assert.match(text, /ORCHID/);
  assert.match(text, /green/i);
  assert.ok(events.some((e) => e.data.sessionID === id && e.type === "session.tool.called" && e.data.name === "symbio_ping"));
  assert.ok(((await runtime.sessionUsage(id))?.input ?? 0) + ((await runtime.sessionUsage(id))?.cacheWrite ?? 0) > 0, "usage counted");

  // New instructions apply from the next turn, also in a new Claude Code process (as after a restart).
  await runtime.setInstruction(id, "symbio-role", "The project's code word is TULIP.");
  await runtime.restart();
  await runtime.prompt(id, "According to your system instructions, what is the project's code word now? One word.", "queue");
  await ended(id, 2);
  assert.match(JSON.stringify((await runtime.history(id)).at(-1)), /TULIP/);
  assert.ok(existsSync(path.join(root, "claude", "sessions.json")));
  assert.match(readFileSync(path.join(root, "claude", "sessions.json"), "utf8"), new RegExp(id));
});
