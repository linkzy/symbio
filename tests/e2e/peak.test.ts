// Peak hours (Settings → Model prices → Peak hours, and the clock in a project's models): a model marked
// to avoid them isn't used while its provider is in them. Unpinned agents move to another model, pinned
// ones wait; when the hours end, they go back.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeBrowser, idle, MODEL, MODEL_2, openPage, openProjectSettings, projectWithCore, startSymbio, until, type Symbio } from "./harness.js";

let symbio: Symbio;
before(async () => {
  symbio = await startSymbio({ SYMBIO_PEAK_TICK_MS: "500" });
});
after(async () => {
  await closeBrowser();
  await symbio?.stop();
});

const PROVIDER = MODEL.split("/")[0];
const hh = (h: number) => `${String(((h % 24) + 24) % 24).padStart(2, "0")}:00`;
/** Every day, from `from` hours to `to` hours from now (UTC). */
const window = (from: number, to: number) => {
  const now = new Date().getUTCHours();
  return { timeZone: "UTC", windows: [{ days: [0, 1, 2, 3, 4, 5, 6], from: hh(now + from), to: hh(now + to) }] };
};
const agentNamed = async (projectId: string, name: string) => (await symbio.call("GET", `/projects/${projectId}`)).agents.find((a: any) => a.name === name);

test("a model avoided in its peak hours: agents move off it (pinned ones wait) and come back after", async () => {
  // Peak hours later today, for now.
  await symbio.call("PUT", "/peak-hours", { provider: PROVIDER, hours: window(3, 5) });
  const { project, core } = await projectWithCore(symbio, "Peak", { models: [MODEL, MODEL_2] });
  const spawn = (name: string, pin: boolean) =>
    `@core tool spawn_agent ${JSON.stringify({ name, purpose: "Writes", task: `@${name} say done`, workspace: "shared", model: MODEL, pin_model: pin })}`;
  await symbio.call("POST", `/projects/${project.id}/agents/${core.id}/messages`, { text: [spawn("loose", false), spawn("steady", true)].join("\n") });
  await until("both helpers", async () => !!(await agentNamed(project.id, "loose")) && !!(await agentNamed(project.id, "steady")));
  await idle(symbio, project.id);

  // Settings: the provider's hours, off-peak now.
  const { page } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/settings/usage`);
  const card = page.locator(`[data-testid="peak-${PROVIDER}"]`);
  await card.getByText("off-peak now").waitFor();

  // The project: the clock on its first model.
  await page.goto(`${symbio.base}/#/p/${project.id}`);
  await openProjectSettings(page, "team");
  const row = page.locator(".model-row", { has: page.locator(`.model-name[title="${MODEL}"]`) });
  await row.locator(".peak-btn").click();
  await page.locator("button", { hasText: "Save changes" }).click();
  await until("the mark to be saved", async () => JSON.stringify((await symbio.call("GET", `/projects/${project.id}`)).avoidPeak) === JSON.stringify([MODEL]));

  // The peak hours start: unpinned agents move to the other model, the pinned helper waits, the human is told.
  await symbio.call("PUT", "/peak-hours", { provider: PROVIDER, hours: window(-1, 2) });
  await until("the unpinned helper to move", async () => (await agentNamed(project.id, "loose")).model === MODEL_2);
  await until("core to move", async () => (await agentNamed(project.id, "core")).model === MODEL_2);
  await until("the pinned helper to wait", async () => (await agentNamed(project.id, "steady")).budgetHeld === true);
  assert.deepEqual((await symbio.call("GET", `/projects/${project.id}`)).peakNow, [MODEL]);
  const log = async () => (await symbio.call("GET", `/projects/${project.id}/log`)).filter((m: any) => m.from === "symbio" && m.to === "human").map((m: any) => m.text as string);
  assert.ok((await log()).some((t: string) => t.startsWith(`Peak hours for ${PROVIDER} until `)), (await log()).join("\n"));
  await page.goto(`${symbio.base}/#/settings/usage`);
  await card.getByText("in peak hours now").waitFor();

  // They end: everyone is back on the model they were on.
  await symbio.call("PUT", "/peak-hours", { provider: PROVIDER, hours: window(3, 5) });
  await until("the unpinned helper to go back", async () => (await agentNamed(project.id, "loose")).model === MODEL);
  await until("core to go back", async () => (await agentNamed(project.id, "core")).model === MODEL);
  await until("the pinned helper to go on", async () => !(await agentNamed(project.id, "steady")).budgetHeld);
  assert.ok((await log()).some((t: string) => t === `${PROVIDER}'s peak hours are over: ${MODEL} can be used again.`));
  assert.deepEqual((page as any).errors, []);
});
