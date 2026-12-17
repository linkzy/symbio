// The Office tab: a live 3D view of the team, with a marker for each agent.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeBrowser, openPage, projectWithCore, startSymbio, type Symbio } from "./harness.js";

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
  const { page } = await openPage(symbio);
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
});
