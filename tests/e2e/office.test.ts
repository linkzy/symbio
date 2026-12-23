// The Office tab: a live 3D view of the team, with a marker for each agent, and the messages
// between them (#97): flying across the room, said in a bubble, and listed beside the scene.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeBrowser, idle, MODEL, openPage, projectWithCore, startSymbio, until, type Symbio } from "./harness.js";

let symbio: Symbio;
before(async () => {
  symbio = await startSymbio();
});
after(async () => {
  await closeBrowser();
  await symbio?.stop();
});

test("the Office tab shows the team scene and an agent marker", async () => {
  const { project, core } = await projectWithCore(symbio, "Office");
  const { page, context } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/p/${project.id}`);

  await page.locator("button.tab", { hasText: "Office" }).click();
  await page.getByTestId("office-view").waitFor();
  await page.getByTestId("office-canvas").waitFor();

  const markers = page.getByTestId("office-agent");
  assert.equal(await markers.count(), 1);
  assert.equal(await markers.first().isVisible(), true);
  assert.equal(await markers.first().getAttribute("data-agent-id"), core.id);
  assert.match(await markers.first().innerText(), /core/);

  // The 3D scene renders a canvas when WebGL is available; otherwise the fallback explains why.
  await page.waitForFunction(() => {
    const root = document.querySelector('[data-testid="office-canvas"]');
    if (!root) return false;
    return !!root.querySelector("canvas") || !!root.querySelector(".office-fallback");
  });
  const canvasCount = await page.locator('[data-testid="office-canvas"] canvas').count();
  const fallbackCount = await page.locator(".office-fallback").count();
  assert.equal(canvasCount + fallbackCount > 0, true, "scene container has a canvas or fallback");

  // The credit for the scene it was adapted from is always shown.
  const credit = page.getByTestId("office-credit");
  assert.equal(await credit.isVisible(), true);
  assert.match(await credit.innerText(), /agent-office-3d/);

  // With WebGL, every agent also has a character in the scene (its floating label is DOM).
  if (canvasCount > 0) {
    const characters = page.getByTestId("office-character");
    await characters.first().waitFor({ timeout: 15000 });
    assert.equal(await characters.count(), 1);
    assert.equal(await characters.first().getAttribute("data-agent-id"), core.id);
  }
  // A 3D page left open keeps drawing: closed, so it doesn't slow the next test down.
  await context.close();
});

test("the Office shows the messages: listed beside the scene, said in a bubble; a waiting helper waves, a stopped one leaves", async () => {
  const { project, core } = await projectWithCore(symbio, "Office messages");
  const agents = async () => (await symbio.call("GET", `/projects/${project.id}`)).agents as any[];
  const say = (agentId: string, text: string) => symbio.call("POST", `/projects/${project.id}/agents/${agentId}/messages`, { text });
  await say(core.id, `@core tool spawn_agent ${JSON.stringify({ name: "scout", purpose: "Looks around", task: "@scout say ready", workspace: "shared", model: MODEL })}`);
  await until("the helper", async () => (await agents()).some((a) => a.name === "scout" && a.status === "idle"));
  const scout = (await agents()).find((a) => a.name === "scout");
  // core may still be reading the helper's report: the team quiet first, so core is idle when the tab opens.
  await idle(symbio, project.id);

  const { page, context } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/p/${project.id}`);
  await page.locator("button.tab", { hasText: "Office" }).click();
  await page.getByTestId("office-messages").waitFor();
  await page.waitForFunction(() => !!document.querySelector('[data-testid="office-canvas"] canvas, .office-fallback'));
  const canvas = (await page.locator('[data-testid="office-canvas"] canvas').count()) > 0;
  const doing = (id: string) => page.locator(`.office-label-stack:has([data-agent-id="${id}"])`);
  if (canvas) {
    await page.getByTestId("office-character").first().waitFor();
    // core, idle since before the tab opened, stands by its desk in the corner, looking over the team
    // (just after a turn it would still be sitting at its desk).
    await until("core to look over the team", async () => (await doing(core.id).getAttribute("data-activity")) === "oversee");
  }

  // A message from the helper to core: in the list beside the scene, and (with WebGL) in a bubble over the helper.
  await say(scout.id, `@scout tool send_message ${JSON.stringify({ to: "core", message: "Found the old notes in the archive" })}`);
  const listed = page.getByTestId("office-messages").locator(".event", { hasText: "Found the old notes in the archive" });
  await listed.waitFor();
  if (canvas) {
    // Picking the bubble points at the message in the list. It shows for a few seconds, over a speaker
    // that may still be walking (a slow machine draws few frames): picked as soon as it's there, again if needed.
    const bubble = page.getByTestId("office-bubble").filter({ hasText: "Found the old notes" });
    await until("the message to be pointed at", async () => {
      await bubble.dispatchEvent("click", undefined, { timeout: 1000 }).catch(() => {});
      return (await listed.getAttribute("class"))!.includes("flash");
    }, 20_000);
  }

  // Only the picked agent's messages.
  await page.locator('[data-testid="office-agent"]', { hasText: "core" }).click();
  await page.getByLabel("Only core's").check();
  await listed.waitFor();
  await page.locator('[data-testid="office-agent"]', { hasText: "scout" }).click();
  await page.getByLabel("Only scout's").uncheck();

  if (canvas) {
    // A helper waiting for the human waves.
    await say(scout.id, "@scout question Which archive first? | Old | New");
    await until("the helper to wait", async () => (await agents()).find((a) => a.id === scout.id).status === "waiting");
    await until("the helper to wave", async () => (await doing(scout.id).getAttribute("data-activity")) === "wave", 20_000);
    // Picking one waving for an answer opens Needs you, with its question.
    await page.locator(`[data-testid="office-character"][data-agent-id="${scout.id}"]`).dispatchEvent("click");
    await page.locator(".drawer", { hasText: "Which archive first?" }).waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".drawer").waitFor({ state: "detached" });
    // Stopped, it leaves through the door, and the roster folds it away.
    await symbio.call("POST", `/projects/${project.id}/agents/${scout.id}/stop`);
    await until("the helper to leave the room", async () => (await doing(scout.id).getAttribute("data-away")) === "true", 30_000);
    await page.getByTestId("office-stopped").filter({ hasText: "1 stopped" }).waitFor();
  }
  await context.close();
});
