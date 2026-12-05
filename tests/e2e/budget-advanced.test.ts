// The advanced budget (Project settings → Budget → Advanced): limits for core and for the helpers,
// per model here. At a helpers' model limit the team goes on: an unpinned helper moves to another
// model, a pinned one waits; raising the limit lets it go on. Under a budget, models without a price
// (or, per model, without a limit) aren't used, and a budget leaving a side no model can't be saved.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeBrowser, FLAKY_MODEL, idle, MODEL, MODEL_2, openPage, openProjectSettings, projectWithCore, startSymbio, until, type Symbio } from "./harness.js";

let symbio: Symbio;
before(async () => {
  symbio = await startSymbio({ FAKE_UNPRICED_MODEL: "1" });
});
after(async () => {
  await closeBrowser();
  await symbio?.stop();
});

// A model without a price: OpenCode's stand-in prices its others (at 0 for the flaky one); the other runtimes publish none.
const UNPRICED = MODEL.startsWith("fake/") ? "fake/unpriced" : FLAKY_MODEL;
const agentNamed = async (projectId: string, name: string) => (await symbio.call("GET", `/projects/${projectId}`)).agents.find((a: any) => a.name === name);

test("a helpers' model limit moves unpinned helpers off it and holds pinned ones, without pausing; raising it frees them", async () => {
  for (const model of [MODEL, MODEL_2]) await symbio.call("PUT", "/prices", { model, price: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 } });
  const { project, core } = await projectWithCore(symbio, "Split budget", { models: [MODEL, MODEL_2, UNPRICED] });
  const spawn = (name: string, pin: boolean) =>
    `@core tool spawn_agent ${JSON.stringify({ name, purpose: "Writes", task: `@${name} say done`, workspace: "shared", model: MODEL, pin_model: pin })}`;
  await symbio.call("POST", `/projects/${project.id}/agents/${core.id}/messages`, { text: [spawn("loose", false), spawn("steady", true)].join("\n") });
  await until("both helpers", async () => !!(await agentNamed(project.id, "loose")) && !!(await agentNamed(project.id, "steady")));
  await idle(symbio, project.id);
  const helpersOn = async () => {
    const status = await symbio.call("GET", `/projects/${project.id}/budget`);
    return status.sides.helpers.models.find((m: any) => m.model === MODEL)?.spent ?? 0;
  };
  await until("the helpers' use to be counted", async () => (await helpersOn()) > 0);
  const limit = Number(((await helpersOn()) / 2).toPrecision(2));

  const { page } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/p/${project.id}`);
  await openProjectSettings(page, "usage");
  const section = page.locator("#budget");
  await section.getByRole("radio", { name: "Advanced" }).click();
  const helpers = section.locator('[data-testid="budget-helpers"]');
  await helpers.getByRole("radio", { name: "Per model" }).click();
  // A model without a price can't have a limit (its fields are off), and isn't used; per model, neither is one
  // without a limit: with none set, the helpers would have no model, so it can't be saved.
  assert.equal(await helpers.getByLabel(`Helpers: ${UNPRICED}, In all`).isDisabled(), true);
  await helpers.locator("tr", { hasText: UNPRICED }).getByText(/^No price: not used/).waitFor();
  await helpers.getByText("The helpers would have no model they can use under this budget").waitFor();
  assert.equal(await section.getByRole("button", { name: "Save", exact: true }).isDisabled(), true);
  await helpers.getByLabel(`Helpers: ${MODEL}, In all`).fill(String(limit));
  await helpers.locator("tr", { hasText: MODEL }).first().getByText("Not saved yet").waitFor();
  await helpers.locator("tr", { hasText: MODEL_2 }).getByText("No limit: not used").waitFor();
  await helpers.getByLabel(`Helpers: ${MODEL_2}, In all`).fill("100");
  await section.getByRole("button", { name: "Save", exact: true }).click();
  await until("the limit to be saved", async () => (await symbio.call("GET", `/projects/${project.id}`)).budget?.helpers?.rows?.[MODEL]?.total === limit);

  // The unpinned helper moves to the next model it may use; the pinned one waits; the team isn't paused.
  await until("the unpinned helper to move", async () => (await agentNamed(project.id, "loose")).model === MODEL_2);
  await until("the pinned helper to wait", async () => (await agentNamed(project.id, "steady")).budgetHeld === true);
  const after = await symbio.call("GET", `/projects/${project.id}`);
  assert.ok(!after.paused, "the team goes on");
  assert.deepEqual(after.budgetState.blocked.helpers, [MODEL, UNPRICED].sort(), "used up, and without a price");
  assert.equal(after.agents.find((a: any) => a.role === "coordinator").model, MODEL, "core's use of it isn't limited");
  const log = async () => (await symbio.call("GET", `/projects/${project.id}/log`)).filter((m: any) => m.kind === "budget").map((m: any) => m.text as string);
  const said = await log();
  assert.ok(said.some((t: string) => /^The helpers' budget for .* is reached .*: the helpers won't use .* until you raise the limit/.test(t)), said.join("\n"));
  assert.ok(said.some((t: string) => t.startsWith(`Budget: the helpers can't use ${UNPRICED}: without a price`)), said.join("\n"));
  await helpers.locator("tr", { hasText: MODEL }).first().getByText("limit reached, not in use").waitFor();

  // Raised: the pinned helper goes on, on its own model.
  await helpers.getByLabel(`Helpers: ${MODEL}, In all`).fill("100");
  await section.getByRole("button", { name: "Save", exact: true }).click();
  await until("the pinned helper to go on", async () => !(await agentNamed(project.id, "steady")).budgetHeld);
  assert.equal((await agentNamed(project.id, "steady")).model, MODEL);
  await until("the human to be told", async () => (await log()).some((t: string) => t === `Budget: the helpers can use ${MODEL} again.`));
  assert.deepEqual((page as any).errors, []);
});
