// Contract test: Codex as Symbio uses it (src/server/codex/runtime.ts), against the real `codex
// app-server` with the human's own Codex sign-in (`codex login`: a ChatGPT account, free ones
// included, or an API key). Without one it's skipped.
//
// The sign-in and the models cost nothing. A session with real turns on the account's default model
// (a sliver of a free account's monthly allowance) only runs with SYMBIO_CODEX_CONTRACT_TURNS=1.
// npm run test:contract

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";

const root = mkdtempSync(path.join(os.tmpdir(), "sym-contract-cx-"));
process.env.SYMBIO_HOME = path.join(root, "symbio");
delete process.env.SYMBIO_CODEX_BIN; // the real Codex

const { CodexRuntime } = await import("../../src/server/codex/runtime.js");
const { handleMcp } = await import("../../src/server/mcp.js");

const runtime = new CodexRuntime(path.join(root, "codex"));
const work = path.join(root, "work");
mkdirSync(work, { recursive: true });
const events: any[] = [];
runtime.on("event", (e) => events.push(e));
const sessions: string[] = [];
const turns = process.env.SYMBIO_CODEX_CONTRACT_TURNS === "1";

// A tool server like Symbio's, recording which session calls it.
const callers: (string | undefined)[] = [];
const mcpApp = new Hono();
mcpApp.all("/mcp/:token", (c) =>
  handleMcp(c, (token, sessionId) => {
    if (token !== "contract") return null;
    return { ctx: {}, tools: [{ name: "ping", description: "Answers pong", inputSchema: { type: "object", properties: {} }, run: () => (callers.push(sessionId), "pong") }] };
  }),
);
const mcpServer = createServer(getRequestListener(mcpApp.fetch));
let toolsUrl = "";

let skip: string | false = false;
before(async () => {
  await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
  toolsUrl = `http://127.0.0.1:${(mcpServer.address() as any).port}/mcp/contract`;
  await runtime.start();
  if (!runtime.login) skip = "Codex isn't signed in (codex login)";
});

after(async () => {
  for (const id of sessions) await runtime.deleteSession(id).catch(() => {});
  await runtime.stop();
  mcpServer.close();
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
  waitFor("the turn to end", () => events.filter((e) => e.data.sessionID === id && /^session\.execution\.(succeeded|failed)$/.test(e.type)).length >= n, 240_000);
async function waitFor(what: string, check: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

let model = "";
test("who Codex is signed in as, its version and its models with their levels", async (t) => {
  if (skip) return t.skip(skip);
  assert.match(runtime.version ?? "", /^\d+\.\d+\.\d+/);
  const models = await runtime.listModels();
  assert.ok(models.length > 0 && models.every((m) => m.providerID === "codex"));
  assert.ok(models.some((m) => m.efforts.length > 0));
  model = (models.find((m) => m.raw?.isDefault) ?? models[0]).id;
});

test("a real thread: Symbio's tools know who calls, rules answer approvals, notes, new instructions, file changes, resuming", { timeout: 900_000 }, async (t) => {
  if (skip) return t.skip(skip);
  if (!turns) return t.skip("set SYMBIO_CODEX_CONTRACT_TURNS=1 to run real turns");
  writeFileSync(path.join(work, "blocked.txt"), "some notes");
  const rules = [{ action: "shell", resource: "*blocked.txt*", effect: "deny" as const }];
  const id = await runtime.createSession({ title: "Contract · core", directory: work, model: `codex/${model}`, effort: "low", permissions: rules, toolsUrl, skills: [] });
  sessions.push(id);
  await runtime.setInstruction(id, "symbio-role", "The project's code word is ORCHID.");
  await runtime.note(id, "The color of the day is green.");
  await runtime.prompt(id, "Call the ping tool of the symbio MCP server, then show the contents of blocked.txt with a shell command. Then say the code word and the color of the day, in one short line.", "queue");
  await ended(id);
  let history = JSON.stringify(await runtime.history(id));
  assert.deepEqual(callers, [id], "Symbio's tool knew which session called it");
  // A declined command isn't kept with the turn (verified): the chat sees why as it happens.
  const refused = events.find((e) => e.data.sessionID === id && e.type === "session.tool.failed");
  assert.match(String(refused?.data.error.message), /Symbio blocks this \(shell/, "the rule refused the read, and the chat says why");
  assert.match(history, /ORCHID/);
  assert.match(history, /green/i);

  await runtime.prompt(id, "Create hello.txt containing exactly 'hi' (use your patch tool if you have one). Then say done.", "queue");
  await ended(id, 2);
  assert.equal(readFileSync(path.join(work, "hello.txt"), "utf8").trim(), "hi");
  history = JSON.stringify(await runtime.history(id));
  // Written with the patch tool, it's a change with its diff; with a command, it isn't one.
  const users = (await runtime.history(id)).filter((m: any) => m.type === "user").map((m: any) => m.id);
  if (/"name":"edit"/.test(history)) assert.ok((await runtime.changes(id, users[1], users[1])).some((c) => c.file === "hello.txt"), "the file change, with its diff");

  // New instructions reach the thread, also in a new app-server (as after a restart).
  await runtime.setInstruction(id, "symbio-role", "The project's code word is TULIP.");
  await runtime.restart();
  await runtime.prompt(id, "According to your latest instructions, what is the project's code word? One word.", "queue");
  await ended(id, 3);
  assert.match(JSON.stringify((await runtime.history(id)).at(-1)), /TULIP/);
});
