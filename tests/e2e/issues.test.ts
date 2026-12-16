// Starting from an issue (issues.ts): picked in core's chat box from the repositories the project
// pushes to, or given as a link, it reaches core as the brief, with its comments and how the pull
// request closes it. GitHub and Azure DevOps stand-ins.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, before, test } from "node:test";
import { fakeForge, type FakeForge } from "../fake-forge.js";
import { closeBrowser, gitRepo, history, idle, openPage, projectWithCore, startSymbio, until, type Symbio } from "./harness.js";

let symbio: Symbio;
let forge: FakeForge;
before(async () => {
  forge = await fakeForge();
  symbio = await startSymbio({ SYMBIO_GITHUB_API_URL: forge.github, SYMBIO_AZURE_DEVOPS_URL: forge.azure });
});
after(async () => {
  forge?.close();
  await closeBrowser();
  await symbio?.stop();
});

const said = async (projectId: string, agentId: string) => (await history(symbio, projectId, agentId)).replace(/\\n/g, "\n").replace(/\\"/g, '"');

test("an issue picked in core's chat box becomes its brief; a work item link too", async () => {
  forge.state.issues.set(12, { title: "Dark mode", body: "The site needs a dark mode.", comments: ["Also the menu, please."] });
  forge.state.issues.set(13, { title: "A pull request, not an issue", body: "", comments: [], pull: true });
  forge.state.workItems.set(55, { title: "The cart total", description: "<div>The total is <b>wrong</b>.</div>", state: "Active", comments: [] });
  const directory = gitRepo(symbio.folder("issues"));
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/site.git"], { cwd: directory });
  const { project, core } = await projectWithCore(symbio, "Issues", { directory });
  const github = await symbio.call("POST", "/connections", { type: "github", name: "GitHub", token: "gh-token" });
  const azure = await symbio.call("POST", "/connections", { type: "azure", name: "Azure", organization: "acme", token: "az-token" });
  await symbio.call("PATCH", `/projects/${project.id}`, { connections: [{ id: github.id, policy: "ask" }, { id: azure.id, policy: "ask" }] });

  // The button in core's chat box: the open issues of the repository it pushes to (not pull requests).
  const { page } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/p/${project.id}`);
  await page.locator('[data-testid="issue-button"]').click();
  const row = page.locator('[data-testid="issue-row"]', { hasText: "Dark mode" });
  await row.waitFor();
  assert.equal(await page.locator('[data-testid="issue-row"]').count(), 1);
  await row.click();
  await page.locator(".dialog input").nth(1).fill("Start with the header.");
  await page.locator(".dialog button", { hasText: "Send to core" }).click();
  await page.locator(".dialog").waitFor({ state: "detached" });
  await idle(symbio, project.id);
  const brief = await said(project.id, core.id);
  assert.match(brief, /Start with the header\.\s+Work from this issue: acme\/site#12 \(https:\/\/github\.com\/acme\/site\/issues\/12\)/);
  assert.match(brief, /# Dark mode[\s\S]*The site needs a dark mode\.[\s\S]*Also the menu, please\./);
  assert.match(brief, /"Closes acme\/site#12"/);

  // A work item, by its link; a link nothing can read says why.
  await symbio.call("POST", `/projects/${project.id}/issues/start`, { ref: "https://dev.azure.com/acme/Shop/_workitems/edit/55" });
  await idle(symbio, project.id);
  assert.match(await said(project.id, core.id), /Work from this user story: work item 55[\s\S]*# The cart total[\s\S]*The total is wrong\.[\s\S]*workItemRefs/);
  await assert.rejects(symbio.call("POST", `/projects/${project.id}/issues/start`, { ref: "https://dev.azure.com/other/Shop/_workitems/edit/1" }), /no Azure DevOps connection for the \\+"other\\+" organization/);
  await until("no errors on the page", async () => ((page as any).errors as unknown[]).length === 0);
});
