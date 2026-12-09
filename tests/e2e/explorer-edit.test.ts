// Changing files from the browser (#89): edit and save a text file (refused if it changed on disk
// since, unless the human saves theirs anyway), new files and folders, delete, and .env values set
// without ever being read back; core hears which names, never the values.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { closeBrowser, history, openPage, projectWithCore, startSymbio, until, type Symbio } from "./harness.js";

let symbio: Symbio;
before(async () => {
  symbio = await startSymbio();
});
after(async () => {
  await closeBrowser();
  await symbio?.stop();
});

test("the human edits, creates and deletes files, and sets .env values that never come back", async () => {
  const { project, core } = await projectWithCore(symbio, "Editing");
  const dir = project.directory;
  mkdirSync(path.join(dir, "docs"), { recursive: true });
  writeFileSync(path.join(dir, "docs", "notes.md"), "# Notes\n");

  const { page } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/p/${project.id}`);
  await page.locator(".tab", { hasText: "Explorer" }).click();
  const tree = page.locator(".explorer-tree");
  const view = page.locator(".explorer-view");
  const item = (name: string) => tree.locator(".explorer-item", { hasText: name });
  const log = async () => (await symbio.call("GET", `/projects/${project.id}/log`)).filter((m: any) => m.to === "human").map((m: any) => m.text as string);

  // Edit and save.
  await item("docs").click();
  await item("notes.md").click();
  await view.getByRole("button", { name: "Edit" }).click();
  await view.getByLabel("Editing docs/notes.md").fill("# Notes\n\nEdited in the browser.\n");
  await view.getByRole("button", { name: "Save", exact: true }).click();
  await view.locator("p", { hasText: "Edited in the browser." }).waitFor();
  assert.equal(readFileSync(path.join(dir, "docs", "notes.md"), "utf8"), "# Notes\n\nEdited in the browser.\n");
  await until("the edit to be logged", async () => (await log()).includes("You edited docs/notes.md in the project folder."));

  // Changed on disk meanwhile: refused, then saved anyway.
  await view.getByRole("button", { name: "Edit" }).click();
  writeFileSync(path.join(dir, "docs", "notes.md"), "# Written by an agent\n");
  await view.getByLabel("Editing docs/notes.md").fill("# Mine\n");
  await view.getByRole("button", { name: "Save", exact: true }).click();
  await view.getByText("This file changed on disk since you opened it").waitFor();
  await view.getByRole("button", { name: "Save mine anyway" }).click();
  await view.locator("h1", { hasText: "Mine" }).waitFor();
  assert.equal(readFileSync(path.join(dir, "docs", "notes.md"), "utf8"), "# Mine\n");

  // A new file in the folder last opened, then deleted.
  await tree.getByRole("button", { name: "New file" }).click();
  await tree.getByText("New file in docs").waitFor();
  await tree.getByLabel("File name, like notes.md or .env").fill("todo.md");
  await tree.getByRole("button", { name: "Create" }).click();
  await view.getByText("docs/todo.md").waitFor();
  assert.ok(existsSync(path.join(dir, "docs", "todo.md")));
  page.once("dialog", (d) => void d.accept());
  await item("todo.md").hover();
  await item("todo.md").getByRole("button", { name: "Delete this file" }).click();
  await until("the file to be deleted", async () => !existsSync(path.join(dir, "docs", "todo.md")));
  await item("todo.md").waitFor({ state: "detached" });

  // A .env at the top: its values set, never shown again; core hears the names only.
  await item("docs").click(); // closed: new things go to the top folder
  await tree.getByRole("button", { name: "New file" }).click();
  await tree.getByText("New file in the top folder").waitFor();
  await tree.getByLabel("File name, like notes.md or .env").fill(".env");
  await tree.getByRole("button", { name: "Create" }).click();
  const form = page.locator('[data-testid="secrets-form"]');
  await form.getByText("No values yet").waitFor();
  await form.getByRole("button", { name: "Add a value" }).click();
  await form.getByLabel("NAME").fill("API_KEY");
  await form.getByLabel("Value of API_KEY").fill("s3cr3t-value");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await form.getByText("Saved. The values are in the file").waitFor();
  assert.equal(readFileSync(path.join(dir, ".env"), "utf8"), "API_KEY=s3cr3t-value\n");
  await form.locator(".secrets-row .mono", { hasText: "API_KEY" }).waitFor();
  assert.ok(!(await page.content()).includes("s3cr3t-value"), "the value isn't in the page any more");
  // A note for core's next turn (Symbio's log of what it sent).
  const toCore = async () => (await symbio.call("GET", `/projects/${project.id}/log`)).filter((m: any) => m.to === core.id).map((m: any) => m.text as string).join("\n");
  await until("core to hear the name", async () => /the human set API_KEY in \.env/.test(await toCore()));
  assert.ok(!(await toCore()).includes("s3cr3t-value"), "core never gets the value");
  assert.ok(!(await history(symbio, project.id, core.id)).includes("s3cr3t-value"));
  assert.ok(!JSON.stringify(await symbio.call("GET", `/projects/${project.id}/files/secrets?path=.env`)).includes("s3cr3t"));
  assert.deepEqual((page as any).errors, []);
});
