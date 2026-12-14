// Symbio ships no agent runtime: a first run explains what one is and walks through what's needed
// (a runtime installed for Symbio, or the one already on the computer; the models; git; then a
// project), installs the one the human picks (here with a stand-in for npm that "installs" the
// stand-in runtimes), offers only installed ones for new projects, and installs again one that
// existing projects use but that's missing. A runtime already on the computer comes first, used as
// it's set up (its sign-in), and one that doesn't start falls back to Symbio's own copy.
// Claude Code signed out: the models step signs in to Claude.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { closeBrowser, idle, MODEL, openPage, RUNTIME, startSymbio, until, type Symbio } from "./harness.js";

const OTHER = RUNTIME === "opencode" ? "copilot" : "opencode";
const LABEL = { opencode: "OpenCode", copilot: "GitHub Copilot CLI", claude: "Claude Code", codex: "Codex" } as const;

// Nothing installed: no runtime from the environment, nor from Symbio's own node_modules.
// Given an earlier instance's folder, the same data (Symbio's, and the runtimes').
const freshEnv = (root?: string): Record<string, string> => ({
  SYMBIO_OPENCODE_BIN: "",
  SYMBIO_COPILOT_SDK: "",
  SYMBIO_CLAUDE_SDK: "",
  SYMBIO_CODEX_BIN: "",
  SYMBIO_NO_DEV_RUNTIMES: "1",
  SYMBIO_RUNTIME_INSTALLER: path.resolve(import.meta.dirname, "fake-installer.mjs"),
  // Without the runtimes the developer's own computer has (they'd come first on the first run).
  PATH: cleanPath(),
  Path: cleanPath(),
  ...(root
    ? Object.fromEntries([
        ["SYMBIO_HOME", path.join(root, "home")],
        ...["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"].map((k) => [k, path.join(root, k)]),
      ])
    : {}),
});

const running: Symbio[] = [];
after(async () => {
  await closeBrowser();
  for (const s of running) await s.stop();
});

test("a first run asks for an agent runtime, installs the one chosen, and offers only that one", async () => {
  const symbio = await startSymbio(freshEnv());
  running.push(symbio);
  const runtimes = await symbio.call("GET", "/runtimes");
  assert.deepEqual(
    runtimes.map((r: any) => [r.kind, r.installed]),
    [
      ["opencode", false],
      ["copilot", false],
      ["claude", false],
      ["codex", false],
    ],
  );

  const { page } = await openPage(symbio);
  const firstRun = page.locator('[data-testid="first-run"]');
  await firstRun.locator("h2", { hasText: "Getting started" }).waitFor();
  await firstRun.locator("p", { hasText: "Agents run on an agent runtime: a program like OpenCode, GitHub Copilot CLI, Claude Code or Codex." }).waitFor();
  assert.ok(await firstRun.locator('li[data-step="project"] button', { hasText: "New project" }).isDisabled(), "not before a runtime and models");
  assert.ok(await page.locator(".page-head button", { hasText: "New project" }).isDisabled(), "nothing to run agents on yet");
  // A project can't be created on a runtime that isn't installed.
  await assert.rejects(
    symbio.call("POST", "/projects", { name: "early", directory: symbio.folder("early"), coordinatorModel: MODEL, allowedModels: [MODEL], runtime: RUNTIME }),
    /isn't installed/,
  );

  const card = firstRun.locator(`.runtime-card[data-runtime="${RUNTIME}"]`);
  await card.locator("p", { hasText: "a separate copy in Symbio's own folder: it doesn't touch, replace or update one already on this computer" }).waitFor();
  await card.locator("button", { hasText: "Install it for Symbio" }).click();
  // While it installs: what's been downloaded, of about how much, then unpacking.
  const progress = card.locator('[data-testid="install-progress"]');
  await progress.locator("span", { hasText: /Downloading: \d+ of about \d+ MB/ }).waitFor();
  await progress.locator(".progress-fill").waitFor();
  await card.locator('[data-testid="install-progress"][data-phase="unpacking"]', { hasText: "Unpacking and finishing" }).waitFor();
  // Installed, then the models: the stand-ins come with them (OpenCode's provider, Copilot signed in).
  // Ready (OpenCode's free models, the stand-ins signed in): the steps give way to the first project.
  const noProjects = page.locator('[data-testid="no-projects"]');
  await noProjects.locator("text=No projects yet").waitFor({ timeout: 20_000 });
  assert.equal(await page.locator('[data-testid="first-run"]').count(), 0, "no checklist once ready");
  assert.ok(existsSync(path.join(symbio.root, "home", "runtimes", RUNTIME, "runtime.json")), "installed in Symbio's folder");

  // New project, from the last step: only the installed runtime.
  await noProjects.locator("button", { hasText: "New project" }).click();
  await page.getByPlaceholder("my-project", { exact: false }).fill(symbio.folder("first"));
  await page.locator("button.btn.primary", { hasText: "Continue" }).click();
  await page.locator(".runtime-choice .choice", { hasText: LABEL[RUNTIME] }).waitFor();
  assert.equal(await page.locator(".runtime-choice .choice").count(), 1, `${LABEL[OTHER]} isn't offered`);
  assert.ok(await page.getByRole("radio", { name: new RegExp(LABEL[RUNTIME]) }).isChecked());
  await page.keyboard.press("Escape");

  // Settings: the installed one can be removed, the other installed.
  await page.goto(`${symbio.base}/#/settings`);
  await page.locator(`.runtime-card[data-runtime="${RUNTIME}"] .list-sub`, { hasText: "Installed" }).waitFor();
  await page.locator(`.runtime-card[data-runtime="${OTHER}"] button`, { hasText: "Install" }).waitFor();
  assert.deepEqual((page as any).errors, []);
});

test("a runtime agents run on can't be removed; one projects use is installed again when missing", async () => {
  const symbio = await startSymbio(freshEnv());
  running.push(symbio);
  await symbio.call("POST", `/runtimes/${RUNTIME}/install`);
  await until("the install", async () => (await symbio.call("GET", "/runtimes")).find((r: any) => r.kind === RUNTIME).installed, 20_000, symbio.output);
  const project = await symbio.call("POST", "/projects", {
    name: "kept",
    directory: symbio.folder("kept"),
    coordinatorModel: MODEL,
    allowedModels: [MODEL],
    runtime: RUNTIME,
  });
  await symbio.call("POST", `/projects/${project.id}/start`);
  await idle(symbio, project.id);
  await assert.rejects(symbio.call("DELETE", `/runtimes/${RUNTIME}`), /stop them first/);

  // The copy is gone (as after updating from a Symbio that came with OpenCode): the next start installs it.
  const home = path.join(symbio.root, "home");
  await symbio.stop();
  rmSync(path.join(home, "runtimes", RUNTIME), { recursive: true, force: true });
  const again = await startSymbio(freshEnv(symbio.root));
  running.push(again);
  await until("the runtime to be installed again", async () => (await again.call("GET", "/runtimes")).find((r: any) => r.kind === RUNTIME).installed, 20_000, again.output);
  assert.match(again.output(), /isn't installed, and projects use it/);
  await idle(again, project.id);
  const core = (await again.call("GET", `/projects/${project.id}`)).agents[0];
  assert.notEqual(core.status, "error", "core carries on");
  assert.equal((await again.call("GET", "/runtimes")).find((r: any) => r.kind === OTHER).installed, false, "only what projects use");

  // Without agents on it, it can be removed.
  await again.call("DELETE", `/projects/${project.id}`);
  await again.call("DELETE", `/runtimes/${RUNTIME}`);
  assert.equal((await again.call("GET", "/runtimes")).find((r: any) => r.kind === RUNTIME).installed, false);
  assert.ok(!existsSync(path.join(home, "runtimes", RUNTIME)));
});

// What each runtime's program says it is on the computer (`--version`): Copilot and Claude Code
// report it once Symbio runs them, which shows the computer's program is the one running.
const PROGRAM_VERSION = { opencode: "9.9.9", copilot: "1.0.200", claude: "2.1.400", codex: "0.172.0-fake" } as const;

/**
 * A runtime's program on a temporary PATH, as npm puts one there: a .cmd shim on Windows, a shell
 * script elsewhere. OpenCode and Codex run their stand-ins; Copilot's and Claude Code's only say
 * their version (their SDK stand-ins do the work). `broken`: one this Symbio can't run.
 */
function programOnPath(root: string, broken = false, old = false): Record<string, string> {
  const dir = path.join(root, "path-bin");
  mkdirSync(dir, { recursive: true });
  let source: string;
  if (old) {
    // OpenCode 1.x: its version, and its help instead of a server (it has no `serve --stdio`).
    source = path.join(root, "old.mjs");
    writeFileSync(
      source,
      'if (process.argv[2] === "--version") console.log("1.19.6"); else { console.error("opencode serve\\n\\nstarts a headless opencode server\\n\\nOptions:\\n  -h, --help  show help\\n      --port  port to listen on"); process.exit(1); }\n',
    );
  } else if (broken) {
    source = path.join(root, "broken.mjs");
    writeFileSync(source, 'if (process.argv[2] === "--version") console.log("9.0.0"); else process.exit(1);\n');
  } else if (RUNTIME === "opencode" || RUNTIME === "codex") {
    source = path.resolve(import.meta.dirname, `fake-${RUNTIME}.mjs`);
  } else {
    source = path.join(root, "version.mjs");
    writeFileSync(source, `console.log(${JSON.stringify(RUNTIME === "copilot" ? `GitHub Copilot CLI ${PROGRAM_VERSION.copilot}.` : `${PROGRAM_VERSION.claude} (Claude Code)`)});\n`);
  }
  const command = RUNTIME;
  if (process.platform === "win32") {
    writeFileSync(path.join(dir, `${command}.cmd`), `@echo off\r\nnode "${source}" %*\r\n`);
  } else {
    const file = path.join(dir, command);
    writeFileSync(file, `#!/bin/sh\nexec node "${source}" "$@"\n`);
    chmodSync(file, 0o755);
  }
  const value = `${dir}${path.delimiter}${cleanPath()}`;
  return { PATH: value, Path: value };
}

/** The PATH without the folders that hold a runtime (the human's own OpenCode, Copilot, Claude Code or Codex). */
function cleanPath(): string {
  const names = ["opencode", "copilot", "claude", "codex"].flatMap((n) => (process.platform === "win32" ? [`${n}.exe`, `${n}.cmd`] : [n]));
  return (process.env.PATH ?? process.env.Path ?? "")
    .split(path.delimiter)
    .filter((d) => d && !names.some((n) => existsSync(path.join(d, n))))
    .join(path.delimiter);
}

/** Who the runtime on the computer is set up with, in its own files (a temporary home). */
function accountFiles(root: string): Record<string, string> {
  const home = path.join(root, "accounts");
  mkdirSync(path.join(home, ".copilot"), { recursive: true });
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  writeFileSync(path.join(home, ".copilot", "config.json"), JSON.stringify({ lastLoggedInUser: { host: "https://github.com", login: "octo-e2e" } }));
  writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "e2e@example.com" } }));
  const jwt = ["e30", Buffer.from(JSON.stringify({ email: "e2e@example.com" })).toString("base64url"), "sig"].join(".");
  writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: jwt } }));
  return { SYMBIO_ACCOUNTS_HOME: home };
}
const ACCOUNT_LINE = { opencode: "Its free models work right away.", copilot: "Signed in: octo-e2e.", claude: "Signed in: e2e@example.com.", codex: "Signed in: e2e@example.com." } as const;

test("a runtime already on the computer comes first, and is used as it's set up: Symbio downloads at most its SDK", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "sym-e2e-path-"));
  const symbio = await startSymbio({ ...freshEnv(root), ...programOnPath(root), ...accountFiles(root) });
  running.push(symbio);

  const views = await symbio.call("GET", "/runtimes");
  assert.deepEqual(views.map((r: any) => [r.kind, r.installed]), [["opencode", false], ["copilot", false], ["claude", false], ["codex", false]], "not used before it's chosen");
  assert.equal(views.filter((r: any) => r.computer).map((r: any) => r.kind).join(), RUNTIME, "the one on the PATH is found");

  // The first run leads with it: who it's set up with, and one button. A fresh copy is the other choice, folded.
  const { page } = await openPage(symbio);
  const firstRun = page.locator('[data-testid="first-run"]');
  await firstRun.locator('[data-testid="found-intro"]', { hasText: "Already on this computer: use one as it is, with your account and settings." }).waitFor();
  const card = firstRun.locator(`[data-testid="computer-choice"][data-runtime="${RUNTIME}"]`);
  await card.locator("p", { hasText: ACCOUNT_LINE[RUNTIME] }).waitFor();
  await card.locator(".list-title", { hasText: PROGRAM_VERSION[RUNTIME] }).waitFor({ timeout: 15_000 });
  await card.locator("p", { hasText: RUNTIME === "copilot" || RUNTIME === "claude" ? "it only downloads a small connector" : "nothing to install, no new sign-in" }).waitFor();
  assert.equal(await firstRun.locator("details.runtime-fresh").getAttribute("open"), null, "a fresh copy is folded away");
  await card.getByRole("button", { name: `Use ${LABEL[RUNTIME]}` }).click();
  await page.locator('[data-testid="no-projects"]', { hasText: "No projects yet" }).waitFor({ timeout: 20_000 });

  const own = path.join(root, "home", "runtimes", RUNTIME);
  if (RUNTIME === "copilot" || RUNTIME === "claude") {
    assert.equal(JSON.parse(readFileSync(path.join(own, "runtime.json"), "utf8")).sdkOnly, true, "only the SDK it's driven through");
    // The computer's program is the one running: its version.
    await until("the computer's program to run", async () => (await symbio.call("GET", "/runtimes")).find((r: any) => r.kind === RUNTIME).version === PROGRAM_VERSION[RUNTIME], 20_000, symbio.output);
  } else {
    assert.equal(existsSync(own), false, "nothing was downloaded");
    assert.equal((await symbio.call("GET", "/runtimes")).find((r: any) => r.kind === RUNTIME).removable, false, "there's no Symbio copy to remove");
  }

  const project = await symbio.call("POST", "/projects", { name: "from-path", directory: symbio.folder("from-path"), coordinatorModel: MODEL, allowedModels: [MODEL], runtime: RUNTIME });
  await symbio.call("POST", `/projects/${project.id}/start`);
  await idle(symbio, project.id);
  assert.notEqual((await symbio.call("GET", `/projects/${project.id}`)).agents[0].status, "error");
  assert.equal((await symbio.call("GET", "/runtime/settings")).fromComputer[RUNTIME], true, "the choice is kept");

  // Settings: the same choice in the card, with who it's set up with.
  await page.goto(`${symbio.base}/#/settings/agents`);
  const settingsCard = page.locator(`#runtimes .runtime-card[data-runtime="${RUNTIME}"]`);
  await settingsCard.locator(".list-sub", { hasText: "Using the one on this computer" }).waitFor();
  assert.equal(await settingsCard.getByRole("checkbox", { name: /Use the one on this computer/ }).isChecked(), true);
  if (RUNTIME !== "opencode") await settingsCard.locator("p", { hasText: ACCOUNT_LINE[RUNTIME] }).waitFor();
  assert.deepEqual((page as any).errors, []);
});

test("a runtime on the computer that doesn't start with this Symbio offers Symbio's own copy instead", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "sym-e2e-broken-"));
  const symbio = await startSymbio({ ...freshEnv(root), ...programOnPath(root, true) });
  running.push(symbio);
  await symbio.call("PUT", "/runtime/settings", { kind: RUNTIME, fromComputer: true });
  await until("chosen", async () => (await symbio.call("GET", "/runtimes")).find((r: any) => r.kind === RUNTIME).installed, 20_000, symbio.output);
  await symbio.call("POST", `/runtimes/${RUNTIME}/check`).catch(() => {});

  const { page } = await openPage(symbio);
  const failed = page.locator('[data-testid="first-run"] [data-testid="computer-failed"]');
  await failed.locator(".error", { hasText: `${LABEL[RUNTIME]} on this computer didn't start with Symbio` }).waitFor({ timeout: 30_000 });
  // And under the top bar, on every page, with the same way out.
  await page.locator(`[data-testid="runtime-problem-${RUNTIME}"]`).getByText(`${LABEL[RUNTIME]} can't start.`).waitFor();
  await failed.getByRole("button", { name: /Use Symbio's own copy instead/ }).click();
  await page.locator('[data-testid="no-projects"]', { hasText: "No projects yet" }).waitFor({ timeout: 30_000 });
  assert.equal((await symbio.call("GET", "/runtime/settings")).fromComputer[RUNTIME], undefined, "back to Symbio's own");
  await page.locator(`[data-testid="runtime-problem-${RUNTIME}"]`).waitFor({ state: "detached", timeout: 30_000 });
  assert.deepEqual((page as any).errors, []);
});

test("an OpenCode on the computer too old for Symbio is said so, not offered; chosen before, Symbio's own takes over", { skip: RUNTIME !== "opencode" && "only OpenCode has a minimum version on the computer (1.x can't run Symbio's server)" }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "sym-e2e-old-"));
  const symbio = await startSymbio({ ...freshEnv(root), ...programOnPath(root, false, true) });
  running.push(symbio);

  // The first run says why, with no button to use it; installing Symbio's own is open below.
  const { page } = await openPage(symbio);
  const firstRun = page.locator('[data-testid="first-run"]');
  await firstRun.locator('[data-testid="computer-incompatible"]', { hasText: "OpenCode 1.19.6 on this computer is too old for Symbio: it needs OpenCode 2 or newer" }).waitFor({ timeout: 15_000 });
  assert.equal(await firstRun.getByRole("button", { name: "Use OpenCode" }).count(), 0);
  assert.notEqual(await firstRun.locator("details.runtime-fresh").getAttribute("open"), null, "Symbio's own copy is offered open");
  await assert.rejects(symbio.call("PUT", "/runtime/settings", { kind: "opencode", fromComputer: true }), /too old for Symbio/);

  // Chosen before Symbio checked (a saved setting): it's passed over. Without a copy of its own, OpenCode
  // counts as not installed (the first run above still says why); with one, Symbio's own runs.
  writeFileSync(path.join(root, "home", "runtime-settings.json"), JSON.stringify({ fromComputer: { opencode: true } }));
  await assert.rejects(symbio.call("GET", "/models?runtime=opencode"));
  assert.equal((await symbio.call("GET", "/runtimes")).find((r: any) => r.kind === "opencode").installed, false);
  await firstRun.locator('.runtime-card[data-runtime="opencode"]').getByRole("button", { name: /^Install/ }).click();
  await until("Symbio's own to run", async () => {
    await symbio.call("GET", "/models?runtime=opencode").catch(() => {});
    const view = (await symbio.call("GET", "/runtimes")).find((r: any) => r.kind === "opencode");
    return view.state === "running" && view.source === "symbio";
  }, 30_000, symbio.output);
  // Settings says so too, and the old choice can be turned off.
  await page.goto(`${symbio.base}/#/settings/agents`);
  const card = page.locator('#runtimes .runtime-card[data-runtime="opencode"]');
  await card.locator('[data-testid="computer-incompatible"]', { hasText: "too old for Symbio" }).waitFor();
  // Controlled by the saved setting: it changes once Symbio has it.
  await card.getByRole("checkbox", { name: /Use the one on this computer/ }).click();
  await until("the choice off", async () => (await symbio.call("GET", "/runtime/settings")).fromComputer.opencode === undefined);
  assert.deepEqual((page as any).errors, []);
});

test("first run with GitHub Copilot signed out: the models step is signing in", async () => {
  const symbio = await startSymbio({ ...freshEnv(), SYMBIO_FAKE_COPILOT_SIGNED_OUT: "1" });
  running.push(symbio);
  await symbio.call("POST", "/runtimes/copilot/install");
  await until("the install", async () => (await symbio.call("GET", "/runtimes")).find((r: any) => r.kind === "copilot").installed, 20_000, symbio.output);
  const { page } = await openPage(symbio);
  const models = page.locator('[data-testid="first-run"] li[data-step="models"]');
  // Copilot is started to read its sign-in: signed out, the step asks for it.
  await models.locator("span", { hasText: "sign in with your GitHub account" }).waitFor({ timeout: 20_000 });
  await models.getByRole("button", { name: "Sign in with GitHub" }).waitFor();
  assert.ok(await page.locator('li[data-step="project"] button', { hasText: "New project" }).isDisabled());
  assert.deepEqual((page as any).errors, []);
});

test("first run with Claude Code signed out: the models step signs in to Claude", async () => {
  const symbio = await startSymbio({ ...freshEnv(), SYMBIO_FAKE_CLAUDE_SIGNED_OUT: "1" });
  running.push(symbio);
  await symbio.call("POST", "/runtimes/claude/install");
  await until("the install", async () => (await symbio.call("GET", "/runtimes")).find((r: any) => r.kind === "claude").installed, 20_000, symbio.output);
  const { page } = await openPage(symbio);
  const models = page.locator('[data-testid="first-run"] li[data-step="models"]');
  // Claude Code is started to read its sign-in: signed out, the step asks for it.
  await models.locator("span", { hasText: "sign in with your Claude account" }).first().waitFor({ timeout: 20_000 });
  assert.ok(await page.locator('li[data-step="project"] button', { hasText: "New project" }).isDisabled());
  // Claude Code gives a page to sign in on (the stand-in signs in a moment later).
  await models.getByRole("button", { name: "Sign in to Claude" }).click();
  await models.getByRole("link", { name: "Open the sign-in page" }).waitFor();
  assert.equal(await models.getByRole("link", { name: "Open the sign-in page" }).getAttribute("href"), "https://claude.ai/oauth/authorize?fake=1");
  await page.locator('[data-testid="no-projects"]', { hasText: "No projects yet" }).waitFor({ timeout: 20_000 });
  assert.deepEqual((page as any).errors, []);
});

test("first run with Codex signed out: the models step signs in to ChatGPT with a code", async () => {
  const symbio = await startSymbio({ ...freshEnv(), SYMBIO_FAKE_CODEX_SIGNED_OUT: "1" });
  running.push(symbio);
  await symbio.call("POST", "/runtimes/codex/install");
  await until("the install", async () => (await symbio.call("GET", "/runtimes")).find((r: any) => r.kind === "codex").installed, 20_000, symbio.output);
  const { page } = await openPage(symbio);
  const models = page.locator('[data-testid="first-run"] li[data-step="models"]');
  await models.locator("span", { hasText: "sign in with your ChatGPT account" }).first().waitFor({ timeout: 20_000 });
  assert.ok(await page.locator('li[data-step="project"] button', { hasText: "New project" }).isDisabled());
  // A code to enter on OpenAI's page (the stand-in signs in a moment later).
  await models.getByRole("button", { name: "Sign in with ChatGPT" }).click();
  await models.locator("code.device-code", { hasText: "FAKE-5678" }).waitFor();
  assert.equal(await models.getByRole("link", { name: "Open the sign-in page" }).getAttribute("href"), "https://auth.openai.com/codex/device");
  await page.locator('[data-testid="no-projects"]', { hasText: "No projects yet" }).waitFor({ timeout: 20_000 });
  assert.deepEqual((page as any).errors, []);
});
