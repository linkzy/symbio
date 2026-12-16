// Which skills agents used (team.ts skillUsed): loading one shows as its own step in the chat, the
// agent's skills chip says how many it used in this session (its dialog marks them), and the
// project's skills say how many times the team loaded each. Each stand-in loads a skill the way its
// runtime does ("@name loadskill <skill>"; verified live, docs/*-api.md).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeBrowser, idle, openPage, openProjectSettings, projectWithCore, startSymbio, until, type Symbio } from "./harness.js";

let symbio: Symbio;
before(async () => {
  symbio = await startSymbio();
});
after(async () => {
  await closeBrowser();
  await symbio?.stop();
});

test("a loaded skill: a step in the chat, used on the agent's chip and in its dialog, counted for the project", async () => {
  const { project, core } = await projectWithCore(symbio, "Skills used");
  await symbio.call("POST", `/projects/${project.id}/agents/${core.id}/messages`, { text: "@core loadskill glossary\n@core say Loaded it." });
  await idle(symbio, project.id);
  const agent = (await symbio.call("GET", `/projects/${project.id}`)).agents.find((a: any) => a.id === core.id);
  assert.equal(agent.skillsUsed?.glossary?.count, 1);
  assert.equal((await symbio.call("GET", `/projects/${project.id}`)).skillUses?.glossary, 1);

  const { page } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/p/${project.id}`);
  await page.getByText("Loaded the glossary skill").first().waitFor();
  const chip = page.locator(".chat-head .agent-skills");
  await until("the chip to say one was used", async () => / · 1 used$/.test(await chip.innerText()));
  await chip.click();
  await page.locator(".dialog .skill-check", { hasText: "glossary" }).locator('[data-testid="skill-used"]').waitFor();
  assert.equal(await page.locator('.dialog [data-testid="skill-used"]').count(), 1, "only the one it loaded");
  await page.keyboard.press("Escape");

  await openProjectSettings(page, "team");
  await page.locator("#project-skills .skill-check", { hasText: "glossary" }).first().locator('[data-testid="skill-uses"]', { hasText: "loaded 1×" }).waitFor();
  assert.deepEqual((page as any).errors, []);
});
