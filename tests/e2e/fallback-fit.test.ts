// Model fallback (team/fallback.ts): a model that can't be reached is tried again before switching;
// a conversation that outgrew its model goes to one whose context holds it; when none does, the human
// chooses in Needs you. The stand-in models fail a turn on "@name fail <message>".
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeBrowser, history, idle, MODEL, MODEL_2, openPage, projectWithCore, RUNTIME, startSymbio, until, type Symbio } from "./harness.js";

let symbio: Symbio;
before(async () => {
  symbio = await startSymbio({ SYMBIO_NETWORK_RETRY_SECONDS: "1" });
});
after(async () => {
  await closeBrowser();
  await symbio?.stop();
});

const said = async (projectId: string, agentId: string) => (await history(symbio, projectId, agentId)).replace(/\\n/g, "\n").replace(/\\"/g, '"');
const agentNamed = async (projectId: string, name: string) => (await symbio.call("GET", `/projects/${projectId}`)).agents.find((a: any) => a.name === name);
const spawn = (name: string, task: string) => `@core tool spawn_agent ${JSON.stringify({ name, purpose: "Writes", task, workspace: "shared", model: MODEL })}`;
const TOO_BIG = "Upstream request failed: [400003] Input tokens exceed the model context limit";
// OpenCode and Copilot list each model's context window; Claude Code and Codex don't, so there no model is known to hold more.
const windowsListed = RUNTIME === "opencode" || RUNTIME === "copilot";

test("an unreachable model is tried again; a conversation that outgrew its model moves to one that holds it", async () => {
  const { project, core } = await projectWithCore(symbio, "Fallback", { models: [MODEL, MODEL_2] });
  await symbio.call("POST", `/projects/${project.id}/agents/${core.id}/messages`, { text: spawn("net", "@net fail getaddrinfo ENOTFOUND api.example.invalid") });
  await until("the helper", async () => !!(await agentNamed(project.id, "net")));
  const net = await agentNamed(project.id, "net");
  await until("its model to be tried again", async () => /trying your model .* again/.test(await said(project.id, net.id)), 30_000);
  await idle(symbio, project.id);
  assert.equal((await agentNamed(project.id, "net")).model, MODEL, "not switched");

  await symbio.call("POST", `/projects/${project.id}/agents/${core.id}/messages`, { text: spawn("big", `@big fail ${TOO_BIG}`) });
  await until("the helper", async () => !!(await agentNamed(project.id, "big")));
  if (windowsListed) {
    await until("the switch to the bigger model", async () => (await agentNamed(project.id, "big")).model === MODEL_2, 30_000);
    // The model changes first, then the agent is told: the message may arrive a moment later.
    const big = (await agentNamed(project.id, "big")).id;
    await until("it to be told why", async () => /no longer fits .* You were switched to .*, which holds it/.test(await said(project.id, big)), 30_000);
  } else {
    await until("the human to be asked", async () => !!(await agentNamed(project.id, "big")).tooLarge, 30_000);
  }
});

test("when no model holds the conversation, the human chooses in Needs you: a fresh session", async () => {
  const { project, core } = await projectWithCore(symbio, "Too large", { models: [MODEL] });
  await symbio.call("POST", `/projects/${project.id}/agents/${core.id}/messages`, { text: spawn("huge", `@huge fail ${TOO_BIG}`) });
  await until("the human to be asked", async () => !!(await agentNamed(project.id, "huge"))?.tooLarge, 30_000);
  const huge = await agentNamed(project.id, "huge");
  assert.equal(huge.tooLarge.canWait, false);
  await idle(symbio, project.id);

  const { page } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/p/${project.id}`);
  // Its own banner (not "every allowed model failed"), which opens Needs you.
  await page.locator('[data-testid="too-large-banner"]', { hasText: "huge can't continue" }).waitFor();
  assert.equal(await page.getByText("every allowed model failed").count(), 0);
  await page.locator('[data-testid="too-large-banner"] button', { hasText: "Choose how it goes on" }).click();
  const item = page.locator(".inbox-item", { hasText: "Conversation doesn't fit" });
  await item.locator(".inbox-reason", { hasText: "no longer fits" }).waitFor();
  assert.equal(await item.getByRole("button", { name: /^Wait for/ }).count(), 0, "waiting wouldn't make it fit");
  assert.equal(await item.locator("select").count(), 0, "no other model to pick");
  await item.getByRole("button", { name: "Continue in a fresh session" }).click();
  await until("a fresh session", async () => (await agentNamed(project.id, "huge")).previousSessions?.length === 1);
  const after = await agentNamed(project.id, "huge");
  assert.equal(after.tooLarge, null);
  assert.equal(after.problem, null);
  await until("it to be told", async () => /the human had you continue in this fresh session/.test(await said(project.id, after.id)));
  await item.waitFor({ state: "detached" });
  await page.locator('[data-testid="too-large-banner"]').waitFor({ state: "detached" });
  assert.deepEqual((page as any).errors, []);
});
