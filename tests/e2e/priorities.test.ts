// Task priorities (plan.ts): core sets them when it plans and can change them; the board shows them
// and sorts its columns by them; the human changes one on the board and core is told (woken when it
// became urgent); a helper gets it with its task, and can't change it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeBrowser, history, idle, openPage, projectWithCore, startSymbio, until, type Symbio } from "./harness.js";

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
const tasks = async (projectId: string) => (await symbio.call("GET", `/projects/${projectId}/plan`)).tasks;

test("priorities: set by core, shown and sorted on the board, changed by the human (core is told), given to the helper", async () => {
  const { project, core } = await projectWithCore(symbio, "Priorities");
  const say = async (agentId: string, text: string) => {
    await symbio.call("POST", `/projects/${project.id}/agents/${agentId}/messages`, { text });
    await idle(symbio, project.id);
  };
  await say(
    core.id,
    tool("core", "submit_plan", {
      goal: "A site",
      tasks: [
        { key: "about", title: "About page", description: "x", priority: "low" },
        { key: "home", title: "Home page", description: "x" },
        { key: "fix", title: "Fix the broken link", description: "x", priority: "urgent" },
      ],
    }),
  );
  await symbio.call("POST", `/projects/${project.id}/plan/decision`, { approved: true });

  // The board: urgent first, low last, each marked.
  const { page } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/p/${project.id}`);
  await page.locator("button.tab", { hasText: "Plan" }).click();
  const todo = page.locator(".column.col-todo .task-card .task-title");
  await until("the cards", async () => (await todo.count()) === 3);
  assert.deepEqual(await todo.allInnerTexts(), ["Fix the broken link", "Home page", "About page"]);
  await page.locator(".task-card", { hasText: "Fix the broken link" }).locator('[data-testid="priority-tag"]', { hasText: "Urgent" }).waitFor();
  await page.locator(".task-card", { hasText: "About page" }).locator('[data-testid="priority-tag"]', { hasText: "Low" }).waitFor();
  assert.equal(await page.locator(".task-card", { hasText: "Home page" }).locator('[data-testid="priority-tag"]').count(), 0, "normal isn't marked");

  // The human makes the About page urgent: it moves up, and core is told (and woken: it's urgent now).
  await page.locator(".task-card", { hasText: "About page" }).click();
  await page.locator(".priority-seg button", { hasText: "Urgent" }).click();
  await until("the priority to be saved", async () => (await tasks(project.id)).find((t: any) => t.id === "T1").priority === "urgent");
  await until("core to be told", async () => /the human changed T1 "About page"'s priority from low to urgent\. Pick it up before less urgent work/.test(await said(project.id, core.id)));
  await page.keyboard.press("Escape");
  await until("the card to move up", async () => JSON.stringify(await todo.allInnerTexts()) === JSON.stringify(["About page", "Fix the broken link", "Home page"]));
  await idle(symbio, project.id);

  // core lists the most urgent first, and changes one; the helper gets it with its task and can't change it.
  await say(core.id, [tool("core", "update_task", { task_id: "T2", priority: "high" }), tool("core", "list_tasks", {})].join("\n"));
  assert.match(await said(project.id, core.id), /- T1 \[todo\] \[urgent\] About page[\s\S]*- T3 \[todo\] \[urgent\] Fix the broken link[\s\S]*- T2 \[todo\] \[high\] Home page/);
  await say(core.id, tool("core", "spawn_agent", { name: "web", purpose: "Pages", task_id: "T1", task: tool("web", "update_task", { task_id: "T1", priority: "low" }), workspace: "shared" }));
  const web = (await symbio.call("GET", `/projects/${project.id}`)).agents.find((a: any) => a.name === "web");
  await until("the helper's answer", async () => /Only the coordinator changes a task's priority/.test(await said(project.id, web.id)));
  assert.match(await said(project.id, web.id), /Task T1: About page \(priority: urgent\)/);
  assert.equal((await tasks(project.id)).find((t: any) => t.id === "T1").priority, "urgent");
  assert.deepEqual((page as any).errors, []);
});
