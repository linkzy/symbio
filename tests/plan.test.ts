import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { byPriority, describeTask, PlanStore } from "../src/server/plan.js";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "orq-plan-"));

test("propose resolves keys to ids and dependencies", async () => {
  const store = await PlanStore.load(tmp());
  const plan = await store.propose("Build a site", [
    { key: "skeleton", title: "Skeleton", description: "pages + nav" },
    { key: "menu", title: "Menu page", description: "prices", depends_on: ["skeleton"], assets: ["stylesheet"] },
    { title: "Contact page", description: "form", depends_on: ["skeleton"] },
  ]);
  assert.equal(plan.status, "proposed");
  assert.deepEqual(plan.tasks.map((t) => t.id), ["T1", "T2", "T3"]);
  assert.deepEqual(store.task("t2").dependsOn, ["T1"]);
  assert.deepEqual(store.openDependencies(store.task("T2")).map((t) => t.id), ["T1"]);
  await store.update("T1", { status: "done" });
  assert.equal(store.openDependencies(store.task("T2")).length, 0);
});

test("rejects unknown dependencies and cycles", async () => {
  const store = await PlanStore.load(tmp());
  await assert.rejects(store.propose("g", [{ title: "A", description: "", depends_on: ["nope"] }]), /unknown task/);
  await assert.rejects(
    store.propose("g", [
      { key: "a", title: "A", description: "", depends_on: ["b"] },
      { key: "b", title: "B", description: "", depends_on: ["a"] },
    ]),
    /Circular/,
  );
});

test("a revision keeps progress of reused task ids", async () => {
  const dir = tmp();
  const store = await PlanStore.load(dir);
  await store.propose("v1", [
    { title: "A", description: "" },
    { title: "B", description: "" },
  ]);
  await store.decide(true, null);
  await store.update("T1", { status: "in-progress", assignee: "agent-1", note: { by: "x", text: "started" } });
  const plan = await store.propose("v2", [
    { key: "T1", title: "A (renamed)", description: "" },
    { title: "C", description: "", depends_on: ["T1"] },
  ]);
  assert.equal(plan.revision, 2);
  assert.equal(plan.status, "proposed");
  const t1 = store.task("T1");
  assert.equal(t1.title, "A (renamed)");
  assert.equal(t1.status, "in-progress");
  assert.equal(t1.assignee, "agent-1");
  assert.equal(t1.notes.length, 1);
  assert.equal(plan.tasks[1].id, "T3", "new ids don't reuse dropped ones");
  assert.equal((await PlanStore.load(dir)).plan.revision, 2, "persisted");
});

test("decide only applies to a proposed plan", async () => {
  const store = await PlanStore.load(tmp());
  await assert.rejects(store.decide(true, null), /no proposed plan/);
  await store.propose("g", [{ title: "A", description: "" }]);
  const plan = await store.decide(false, "split A in two");
  assert.equal(plan.status, "changes-requested");
  assert.equal(plan.feedback, "split A in two");
});

test("Done when: set when planning, kept by a revision that leaves it out, changed or cleared", async () => {
  const store = await PlanStore.load(tmp());
  await store.propose("Site", [{ key: "home", title: "Home page", description: "x", done_when: " Loads without errors\nShows the menu " }]);
  assert.equal(store.task("T1").doneWhen, "Loads without errors\nShows the menu");
  await store.propose("Site", [{ key: "T1", title: "Home page", description: "x" }]);
  assert.equal(store.task("T1").doneWhen, "Loads without errors\nShows the menu", "kept when a revision doesn't say");
  const added = await store.addTask({ title: "About page", done_when: "Says who we are" });
  assert.equal(added.doneWhen, "Says who we are");
  await store.update("T2", { doneWhen: "Says who we are and where" });
  assert.equal(store.task("T2").doneWhen, "Says who we are and where");
  await store.update("T2", { doneWhen: "  " });
  assert.equal(store.task("T2").doneWhen, undefined);
});

test("priorities: set when planning, kept by a revision that doesn't give one, changed, and first in order", async () => {
  const store = await PlanStore.load(tmp());
  await store.propose("Site", [
    { key: "a", title: "A", description: "" },
    { key: "b", title: "B", description: "", priority: "low" },
    { key: "c", title: "C", description: "", priority: "Urgent" },
    { key: "d", title: "D", description: "", priority: "high" },
  ]);
  assert.deepEqual(byPriority(store.plan.tasks).map((t) => t.id), ["T3", "T4", "T1", "T2"]);
  assert.equal(store.task("T1").priority, undefined, "normal isn't stored");
  assert.match(describeTask(store.task("T3"), () => undefined), /^T3 \[todo\] \[urgent\] C/);
  await assert.rejects(store.addTask({ title: "E", priority: "asap" }), /priority is one of: urgent, high, normal, low/);

  // A revision without priorities keeps them; one with a priority changes it.
  await store.propose("Site", [
    { key: "T2", title: "B", description: "" },
    { key: "T3", title: "C", description: "", priority: "normal" },
  ]);
  assert.equal(store.task("T2").priority, "low");
  assert.equal(store.task("T3").priority, undefined);
  await store.update("T2", { priority: "urgent" });
  assert.equal(store.task("T2").priority, "urgent");
  await store.update("T2", { priority: "normal" });
  assert.equal(store.task("T2").priority, undefined);
});
