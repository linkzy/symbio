// Project files for the chat: finding a path the way an agent meant it, refusing what mustn't be
// served, serving with ranges, and the record of files agents shared.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readFileSync, statSync } from "node:fs";
import { addShared, createEntry, deleteEntry, FileConflict, fileResponse, kindOf, listDir, listShared, refused, resolveFile, saveText, secretNames, setSecrets } from "../src/server/files.js";

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), "sym-files-"));
  const projectDir = path.join(root, "project");
  const helperDir = path.join(root, "worktrees", "ia");
  mkdirSync(path.join(projectDir, "docs", "regras"), { recursive: true });
  mkdirSync(path.join(helperDir, "docs", "regras"), { recursive: true });
  writeFileSync(path.join(projectDir, "docs", "regras", "checagem-ia.md"), "# main\n");
  writeFileSync(path.join(helperDir, "docs", "regras", "checagem-ia.md"), "# on the branch\n");
  writeFileSync(path.join(helperDir, "docs", "regras", "novo.md"), "# only on the branch\n");
  writeFileSync(path.join(projectDir, "video.mp4"), Buffer.alloc(1000, 1));
  writeFileSync(path.join(projectDir, ".env"), "SECRET=1\n");
  const helper = { id: "agt_ia", name: "ia", role: "worker", directory: helperDir, branch: "symbio/ia" } as any;
  const core = { id: "agt_core", name: "core", role: "coordinator", directory: projectDir, branch: null } as any;
  const project = { id: "p", directory: projectDir, agents: [core, helper] } as any;
  return { project, helper, core, projectDir, helperDir };
}

test("a path is found where the agent that mentioned it works first, then in the project and helpers' copies", async () => {
  const { project, helper, core, helperDir } = setup();
  const fromHelper = await resolveFile(project, "docs/regras/checagem-ia.md", helper);
  assert.equal(fromHelper?.where, "ia", "the helper's own copy first (its branch's version)");
  const fromCore = await resolveFile(project, "docs/regras/checagem-ia.md", core);
  assert.equal(fromCore?.where, "project");
  const onlyOnBranch = await resolveFile(project, "docs\\regras\\novo.md", core);
  assert.equal(onlyOnBranch?.where, "ia", "a file that's only on a helper's branch is found there");
  assert.equal(onlyOnBranch?.rel, "docs/regras/novo.md");
  assert.equal((await resolveFile(project, path.join(helperDir, "docs", "regras", "novo.md")))?.where, "ia", "absolute paths too");
  assert.equal(await resolveFile(project, "docs/missing.md", core), null);
  assert.equal(await resolveFile(project, path.join(os.tmpdir(), "elsewhere.txt"), core), null, "nothing outside the folders");
  assert.equal(await resolveFile(project, "../../etc/hosts", core), null);
  await assert.rejects(resolveFile(project, ".env", core), /may hold secrets/);
});

test("what isn't served, and what each kind of file is", () => {
  assert.match(refused(".git/config") ?? "", /git/);
  assert.match(refused(".symbio/questions.json") ?? "", /Symbio/);
  assert.equal(refused(".symbio/attachments/a.png"), null);
  assert.match(refused("certs/server.pem") ?? "", /secrets/);
  assert.match(refused("config/.env.production") ?? "", /secrets/);
  assert.equal(refused("src/environment.ts"), null);
  assert.equal(kindOf("a/b/Foo.cs").kind, "text");
  assert.equal(kindOf("clip.MP4").kind, "video");
  assert.equal(kindOf("report.xlsx").kind, "other");
});

test("files stream with ranges, so videos can seek", async () => {
  const { project, core } = setup();
  const f = (await resolveFile(project, "video.mp4", core))!;
  const whole = fileResponse(f, {});
  assert.equal(whole.headers.get("content-type"), "video/mp4");
  assert.equal((await whole.arrayBuffer()).byteLength, 1000);
  const part = fileResponse(f, { range: "bytes=100-199" });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 100-199/1000");
  assert.equal((await part.arrayBuffer()).byteLength, 100);
  assert.equal(fileResponse(f, { range: "bytes=5000-" }).status, 416);
  assert.match(fileResponse(f, { download: true }).headers.get("content-disposition") ?? "", /^attachment/);
});

test("shared files are recorded where they were found", async () => {
  const { project, helper } = setup();
  const s = await addShared(project, helper, "docs/regras/novo.md", "The new rule");
  assert.equal(s.where, "ia");
  assert.equal(s.kind, "markdown");
  assert.deepEqual((await listShared(project)).map((x) => [x.rel, x.caption]), [["docs/regras/novo.md", "The new rule"]]);
  await assert.rejects(addShared(project, helper, "nope.png"), /Not found/);
});

test("the Explorer lists one folder at a time, folders first, without git's internals, Symbio's own files or secrets", async () => {
  const { project, helper, core, projectDir } = setup();
  mkdirSync(path.join(projectDir, ".git", "objects"), { recursive: true });
  mkdirSync(path.join(projectDir, ".symbio", "attachments"), { recursive: true });
  mkdirSync(path.join(projectDir, ".symbio", "sessions"), { recursive: true });
  writeFileSync(path.join(projectDir, ".symbio", "state.json"), "{}");
  writeFileSync(path.join(projectDir, "id_ed25519"), "key");
  writeFileSync(path.join(projectDir, "notes10.txt"), "x");
  writeFileSync(path.join(projectDir, "notes9.txt"), "x");

  const top = await listDir(project, "", core);
  assert.equal(top.where, "project");
  // .env is listed (its values are set with the secrets form), never read; the key file stays hidden.
  assert.deepEqual(top.entries.map((e) => e.name), [".symbio", "docs", ".env", "notes9.txt", "notes10.txt", "video.mp4"]);
  assert.deepEqual(top.entries.find((e) => e.name === ".env"), { name: ".env", dir: false, secret: true });
  assert.deepEqual(top.entries.find((e) => e.name === "video.mp4"), { name: "video.mp4", dir: false, kind: "video", size: 1000 });
  assert.deepEqual((await listDir(project, ".symbio", core)).entries.map((e) => e.name), ["attachments"]);
  assert.deepEqual((await listDir(project, "docs\\regras/", core)).entries.map((e) => e.name), ["checagem-ia.md"]);

  const branch = await listDir(project, "docs/regras", helper);
  assert.equal(branch.where, "ia", "a helper's own copy");
  assert.deepEqual(branch.entries.map((e) => e.name), ["checagem-ia.md", "novo.md"]);

  await assert.rejects(listDir(project, ".git", core), /git's internal/);
  await assert.rejects(listDir(project, ".symbio/sessions", core), /Symbio's own/);
  await assert.rejects(listDir(project, "../", core), /inside the folder/);
  await assert.rejects(listDir(project, path.join(projectDir, "docs"), core), /inside the folder/);
  await assert.rejects(listDir(project, "missing", core), /not found/);
});

test("the human edits a text file, unless it changed on disk since they opened it", async () => {
  const { project, core, helper, projectDir, helperDir } = setup();
  const file = path.join(projectDir, "docs", "regras", "checagem-ia.md");
  const opened = statSync(file).mtimeMs;
  const saved = await saveText(project, "docs/regras/checagem-ia.md", core, "# edited\n", opened);
  assert.equal(readFileSync(file, "utf8"), "# edited\n");
  await assert.rejects(saveText(project, "docs/regras/checagem-ia.md", core, "# stale\n", opened - 5000), (e: Error) => e instanceof FileConflict);
  await saveText(project, "docs/regras/checagem-ia.md", core, "# again\n", saved.modified);
  // In a helper's copy, the helper's file.
  await saveText(project, "docs/regras/novo.md", helper, "# helper\n");
  assert.equal(readFileSync(path.join(helperDir, "docs", "regras", "novo.md"), "utf8"), "# helper\n");
  await assert.rejects(saveText(project, "video.mp4", core, "x"), /only text files/);
  await assert.rejects(saveText(project, ".env", core, "X=1"), /secrets form/);
  await assert.rejects(saveText(project, "../outside.md", core, "x"), /inside the folder/);
  await assert.rejects(saveText(project, path.join(projectDir, "docs", "x.md"), core, "x"), /inside the folder/);
});

test("new files and folders, and deleting a file or an empty folder; never git's or Symbio's own", async () => {
  const { project, core, projectDir } = setup();
  mkdirSync(path.join(projectDir, ".git"));
  await createEntry(project, "docs", "plan.md", false, core);
  assert.equal(readFileSync(path.join(projectDir, "docs", "plan.md"), "utf8"), "");
  await assert.rejects(createEntry(project, "docs", "plan.md", false, core), /already exists/);
  await assert.rejects(createEntry(project, "docs", "a/b.md", false, core), /without \//);
  await createEntry(project, "", "drafts", true, core);
  await assert.rejects(createEntry(project, ".git", "hooks2", true, core), /git's internal/);
  await assert.rejects(createEntry(project, ".symbio", "x.json", false, core), /Symbio's own/);
  await deleteEntry(project, "docs/plan.md", core);
  await deleteEntry(project, "drafts", core);
  await assert.rejects(deleteEntry(project, "docs", core), /Only empty folders/);
  await assert.rejects(deleteEntry(project, "docs/missing.md", core), /not found/);
});

test(".env values are set without being read back: names only, other lines kept, removing with null", async () => {
  const { project, core, projectDir } = setup();
  writeFileSync(path.join(projectDir, ".env"), "# keys\nexport API_KEY=old\nOTHER=1\n");
  assert.deepEqual((await secretNames(project, ".env", core)).names, ["API_KEY", "OTHER"]);
  const r = await setSecrets(project, ".env", core, { API_KEY: "new value #1", TOKEN: "abc123", OTHER: "", GONE: null });
  assert.deepEqual([r.changed, r.removed, r.names], [["API_KEY", "TOKEN"], [], ["API_KEY", "OTHER", "TOKEN"]]);
  assert.equal(readFileSync(path.join(projectDir, ".env"), "utf8"), '# keys\nexport API_KEY="new value #1"\nOTHER=1\nTOKEN=abc123\n');
  await setSecrets(project, ".env", core, { OTHER: null });
  assert.deepEqual((await secretNames(project, ".env", core)).names, ["API_KEY", "TOKEN"]);
  // A new .env in a folder, and only dotenv files take values.
  await setSecrets(project, "docs/.env.local", core, { A: "1" });
  assert.equal(readFileSync(path.join(projectDir, "docs", ".env.local"), "utf8"), "A=1\n");
  await assert.rejects(setSecrets(project, "id_rsa", core, { A: "1" }), /only .env files/);
  await assert.rejects(setSecrets(project, ".env", core, { "1BAD": "x" }), /isn't a name/);
  await assert.rejects(setSecrets(project, ".symbio/.env", core, { A: "1" }), /Symbio's own/);
});
