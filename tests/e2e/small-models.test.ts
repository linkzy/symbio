// Small models (the feather in a project's models): core plans smaller tasks for helpers on them
// (prompts.ts). Marked in the model picker, saved with the project, unmarked the same way.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeBrowser, MODEL, MODEL_2, openPage, openProjectSettings, projectWithCore, startSymbio, until, type Symbio } from "./harness.js";

let symbio: Symbio;
before(async () => {
  symbio = await startSymbio();
});
after(async () => {
  await closeBrowser();
  await symbio?.stop();
});

test("a model marked small in the picker is saved with the project, and unmarked the same way", async () => {
  const { project } = await projectWithCore(symbio, "Small models", { models: [MODEL, MODEL_2] });
  const small = async () => (await symbio.call("GET", `/projects/${project.id}`)).smallModels ?? [];
  const { page } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/p/${project.id}`);
  await openProjectSettings(page, "team");
  const button = page.locator(".model-row", { has: page.locator(`.model-name[title="${MODEL_2}"]`) }).locator(".small-btn");
  await button.click();
  assert.equal(await button.getAttribute("aria-pressed"), "true");
  await page.locator("button", { hasText: "Save changes" }).click();
  await until("the mark to be saved", async () => JSON.stringify(await small()) === JSON.stringify([MODEL_2]));

  await page.reload();
  await openProjectSettings(page, "team");
  assert.equal(await button.getAttribute("aria-pressed"), "true", "still marked after a reload");
  await button.click();
  await page.locator("button", { hasText: "Save changes" }).click();
  await until("the mark to be removed", async () => (await small()).length === 0);
  assert.deepEqual((page as any).errors, []);
});
