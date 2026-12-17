// A visual check (checks.ts): pages Symbio opens in a headless browser when a helper reports a task.
// The screenshots are the task's evidence, for the reviewer and the human; a page that can't be
// opened sends the task back. Needs a Chrome or Edge on the machine.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { findBrowser } from "../../src/server/checks.js";
import { closeBrowser, gitRepo, history, idle, openPage, openProjectSettings, projectWithCore, startSymbio, until, type Symbio } from "./harness.js";

let symbio: Symbio;
before(async () => {
  symbio = await startSymbio();
});
after(async () => {
  await closeBrowser();
  await symbio?.stop();
});

const said = async (projectId: string, agentId: string) => (await history(symbio, projectId, agentId)).replace(/\\n/g, "\n").replace(/\\"/g, '"');
const tool = (agent: string, name: string, args: object) => `@${agent} tool ${name} ${JSON.stringify(args)}`;
const task = async (projectId: string) => (await symbio.call("GET", `/projects/${projectId}/plan`)).tasks[0];
const agentNamed = async (projectId: string, name: string) => (await symbio.call("GET", `/projects/${projectId}`)).agents.find((a: any) => a.name === name);
const commit = (agent: string, message: string) => [`@${agent} shell git add -A`, `@${agent} shell git -c user.name=${agent} -c user.email=a@example.invalid commit -qm ${message}`];

test("a visual check: added in the settings; a missing page sends the task back, then its screenshot is the task's evidence", { skip: !findBrowser() && "no Chrome or Edge on this machine" }, async () => {
  const directory = gitRepo(symbio.folder("visual"));
  const { project, core } = await projectWithCore(symbio, "Visual", { directory });
  const say = async (agentId: string, text: string) => {
    await symbio.call("POST", `/projects/${project.id}/agents/${agentId}/messages`, { text });
    await idle(symbio, project.id);
  };

  // The human adds it in the project's settings: screenshots of a page, nothing to start.
  const { page } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/p/${project.id}`);
  await openProjectSettings(page, "quality");
  await page.locator("#checks button", { hasText: "Add check" }).click();
  await page.locator(".dialog input").first().fill("home page");
  await page.locator('[data-testid="check-visual"]').click();
  await page.locator(".dialog textarea").fill("index.html");
  await page.locator(".dialog .btn.primary").click();
  await until("the check to be saved", async () => JSON.stringify((await symbio.call("GET", `/projects/${project.id}`)).checks?.[0]?.pages) === JSON.stringify(["index.html"]));
  await page.locator("#checks .check-pages", { hasText: "index.html" }).waitFor();

  await say(core.id, tool("core", "submit_plan", { goal: "A page", tasks: [{ key: "page", title: "Write the page", description: "index.html" }] }));
  await symbio.call("POST", `/projects/${project.id}/plan/decision`, { approved: true });
  // Reported without the page: it comes back with why.
  await say(core.id, tool("core", "spawn_agent", { name: "web", purpose: "Pages", task_id: "T1", task: tool("web", "update_task", { task_id: "T1", status: "review", note: "Done." }), workspace: "own" }));
  const web = await agentNamed(project.id, "web");
  // Screenshots take a browser start each: generous limits, and what the task shows if they run out.
  let seen = "";
  const shows = async () => (seen = JSON.stringify({ status: (await task(project.id)).status, checks: (await task(project.id)).checks }).slice(0, 2500));
  await until("the task to come back", async () => (await shows(), /came back to you[\s\S]*Check "home page" failed[\s\S]*index\.html: not found/.test(await said(project.id, web.id))), 120_000, () => seen);
  await idle(symbio, project.id);

  // With the page: the check passes, and its screenshot is on the task.
  await say(web.id, ["@web write index.html <h1 style='color:#3fb27f'>Welcome</h1>", ...commit("web", "page"), tool("web", "update_task", { task_id: "T1", status: "review", note: "The page is there." })].join("\n"));
  await until("core to get the report", async () => (await shows(), /T1 "Write the page" → review: The page is there\.\s*Symbio's checks passed: home page/.test(await said(project.id, core.id))), 120_000, () => seen);
  const shots = (await symbio.call("GET", `/projects/${project.id}/shared-files`)).filter((f: any) => f.taskId === "T1" && f.tag === "evidence");
  assert.equal(shots.length, 1);
  assert.match(shots[0].rel, /^\.symbio\/screenshots\/T1\/home-page-1-\d+\.png$/);

  await page.locator("button.tab", { hasText: "Plan" }).click();
  await page.locator(".task-card", { hasText: "Write the page" }).click();
  await page.locator(".task-evidence .shared-file", { hasText: "home-page-1" }).waitFor();
  await until("the screenshot to show", () => page.locator(".task-evidence .shared-file img").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0));
  assert.equal((await task(project.id)).checks.state, "passed");
  assert.deepEqual((page as any).errors, []);
});
