// Pull requests the team opens are watched (team/pull-requests.ts): a failing CI goes back to whoever
// opened it, with the failing checks and the end of the log, and its task back in progress; a passing
// one is reported to core; a merge ends the watch. On GitHub and on Azure DevOps (stand-ins).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fakeForge, type FakeForge } from "../fake-forge.js";
import { closeBrowser, history, idle, openPage, projectWithCore, startSymbio, until, type Symbio } from "./harness.js";

let symbio: Symbio;
let forge: FakeForge;
before(async () => {
  forge = await fakeForge();
  symbio = await startSymbio({ SYMBIO_GITHUB_API_URL: forge.github, SYMBIO_AZURE_DEVOPS_URL: forge.azure, SYMBIO_PR_POLL_MS: "400" });
});
after(async () => {
  forge?.close();
  await closeBrowser();
  await symbio?.stop();
});

const said = async (projectId: string, agentId: string) => (await history(symbio, projectId, agentId)).replace(/\\n/g, "\n").replace(/\\"/g, '"');
const tool = (agent: string, name: string, args: object) => `@${agent} tool ${name} ${JSON.stringify(args)}`;
const agentNamed = async (projectId: string, name: string) => (await symbio.call("GET", `/projects/${projectId}`)).agents.find((a: any) => a.name === name);
// What Symbio told an agent (notes that don't wake it reach its conversation only with its next turn).
const toldTo = async (projectId: string, agentId: string) =>
  ((await symbio.call("GET", `/projects/${projectId}/log`)) as any[]).filter((m) => m.from === "symbio" && m.to === agentId).map((m) => m.text).join("\n");
const watched = async (projectId: string) => (await symbio.call("GET", `/projects/${projectId}`)).pullRequests ?? [];

/** A project with a connection, a one-task plan, and a helper who reports it and opens a pull request. */
async function helperOpensPullRequest(name: string, connection: object, open: { tool: string; args: object }) {
  const conn = await symbio.call("POST", "/connections", connection);
  const { project, core } = await projectWithCore(symbio, name);
  await symbio.call("PATCH", `/projects/${project.id}`, { connections: [{ id: conn.id, policy: "allow" }] });
  const say = async (agentId: string, text: string) => {
    await symbio.call("POST", `/projects/${project.id}/agents/${agentId}/messages`, { text });
    await idle(symbio, project.id);
  };
  await say(core.id, tool("core", "submit_plan", { goal: "A page", tasks: [{ key: "page", title: "Write the page", description: "A page." }] }));
  await symbio.call("POST", `/projects/${project.id}/plan/decision`, { approved: true });
  const work = [tool("dev", "update_task", { task_id: "T1", status: "review", note: "The page is written." }), tool("dev", open.tool, open.args)].join("\n");
  await say(core.id, tool("core", "spawn_agent", { name: "dev", purpose: "Pages", task_id: "T1", task: work, workspace: "shared" }));
  await until("the pull request to be watched", async () => (await watched(project.id)).length === 1);
  return { project, core, dev: await agentNamed(project.id, "dev"), say };
}

test("GitHub: a failing CI goes back to the helper with the log, a passing one reaches core, a merge ends the watch", async () => {
  forge.state.checks.set("sha-1", [
    { name: "build", status: "completed", conclusion: "success" },
    { name: "tests", status: "completed", conclusion: "failure", log: "2026-12-16T10:00:00.0000000Z Running 12 tests\n2026-12-16T10:00:01.0000000Z Error: the page has no title (page.test.js:3)" },
  ]);
  const opened = { tool: "github_api", args: { connection: "GitHub", method: "POST", path: "/repos/acme/site/pulls", body: { title: "T1: the page", head: "symbio/dev", base: "main" }, reason: "Open the pull request" } };
  const { project, core, dev } = await helperOpensPullRequest("CI on GitHub", { type: "github", name: "GitHub", token: "gh-token" }, opened);
  const [pr] = await watched(project.id);
  assert.equal(pr.number, 7);
  assert.equal(pr.taskId, "T1");

  // The checks failed: the helper gets the failing check and the end of its log; the task is back in progress.
  await until("the helper to hear of it", async () => /CI failed on pull request #7 "T1: the page"[\s\S]*- tests failed[\s\S]*Error: the page has no title/.test(await said(project.id, dev.id)));
  assert.doesNotMatch(await said(project.id, dev.id), /2026-12-16T10/, "without the timestamps");
  await until("the task to be back in progress", async () => (await symbio.call("GET", `/projects/${project.id}/plan`)).tasks[0].status === "in-progress");
  assert.equal((await watched(project.id))[0].ci, "failed");

  // The task shows it.
  const { page } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/p/${project.id}`);
  await page.locator("button.tab", { hasText: "Plan" }).click();
  await page.locator(".task-card", { hasText: "Write the page" }).click();
  await page.locator('[data-testid="task-pr"].failed', { hasText: "#7 T1: the page" }).waitFor();
  await page.locator('[data-testid="task-pr"]', { hasText: "tests" }).waitFor();

  // A new commit with passing checks: core is told, and the helper hears it passes now.
  await idle(symbio, project.id);
  forge.state.checks.set("sha-2", [
    { name: "build", status: "completed", conclusion: "success" },
    { name: "tests", status: "in_progress" },
  ]);
  forge.state.pulls.get(7)!.head = "sha-2";
  await until("the checks to be running", async () => (await watched(project.id))[0].ci === "running");
  forge.state.checks.set("sha-2", [
    { name: "build", status: "completed", conclusion: "success" },
    { name: "tests", status: "completed", conclusion: "success" },
  ]);
  await until("core to hear CI passed", async () => /CI passed on pull request #7 "T1: the page" \(https:\/\/github\.com\/acme\/site\/pull\/7\): build, tests/.test(await said(project.id, core.id)));
  await until("the helper to hear it passes now", async () => /CI passes now on pull request #7/.test(await toldTo(project.id, dev.id)));
  await page.locator('[data-testid="task-pr"].passed', { hasText: "CI passed" }).waitFor();

  // Merged: core is told, and the watch ends.
  forge.state.pulls.get(7)!.merged = true;
  await until("the watch to end", async () => (await watched(project.id))[0].state === "merged");
  await until("core to hear it was merged", async () => /pull request #7 "T1: the page" was merged/.test(await toldTo(project.id, core.id)));
  const before = forge.state.requests.length;
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(forge.state.requests.filter((r, i) => i >= before && r.includes("/pulls/7")).length, 0, "no more reads once merged");
  assert.deepEqual((page as any).errors, []);
});

test("Azure DevOps: a failing pipeline goes back with the failing step's log", async () => {
  forge.state.checks.set("sha-1", [{ name: "Shop CI", status: "completed", conclusion: "failure", log: "npm test\nFAIL cart.test.js: the total is wrong" }]);
  const opened = {
    tool: "azure_devops_api",
    args: { connection: "Azure", method: "POST", path: "Shop/_apis/git/repositories/web/pullrequests", body: { sourceRefName: "refs/heads/symbio/dev", targetRefName: "refs/heads/main", title: "The cart" }, reason: "Open the pull request" },
  };
  const { project, dev } = await helperOpensPullRequest("CI on Azure", { type: "azure", name: "Azure", organization: "acme", token: "az-token" }, opened);
  const [pr] = await watched(project.id);
  assert.equal(pr.provider, "azure");
  assert.equal(pr.url, `https://dev.azure.com/acme/Shop/_git/web/pullrequest/${pr.number}`);
  await until("the helper to hear of it", async () => new RegExp(`CI failed on pull request #${pr.number} "The cart"[\\s\\S]*- Shop CI failed[\\s\\S]*FAIL cart\\.test\\.js: the total is wrong`).test(await said(project.id, dev.id)));
});
