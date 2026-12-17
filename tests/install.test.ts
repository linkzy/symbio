// Finding and installing agent runtimes (runtime/install.ts): Symbio ships none.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

process.env.SYMBIO_HOME = mkdtempSync(path.join(os.tmpdir(), "sym-install-home-"));
const { findOnPath, hasInstalledCopy, locate, programOf, RuntimeInstaller, runtimesDir, testedVersion } = await import("../src/server/runtime/install.js");
const { loadRuntimeSettings, setFromComputer } = await import("../src/server/runtime/settings.js");

const standIn = path.resolve(import.meta.dirname, "e2e", "fake-installer.mjs");
const saved = { ...process.env };
// Read from the live environment, which ignores case on Windows: the copy above keeps the name as
// the system spells it ("Path" on GitHub's runners), so saved.PATH can be missing there.
const savedPath = process.env.PATH;
// A fake executable on a temporary PATH: finding it only needs a file, running it is tested in e2e.
const pathDir = mkdtempSync(path.join(os.tmpdir(), "sym-path-bin-"));
const pathName = process.platform === "win32" ? "opencode.exe" : "opencode";
const pathExe = path.join(pathDir, pathName);
writeFileSync(pathExe, "");
if (process.platform !== "win32") chmodSync(pathExe, 0o755);
const usePath = () => {
  process.env.PATH = `${pathDir}${path.delimiter}${savedPath ?? ""}`;
};
afterEach(async () => {
  for (const k of ["SYMBIO_OPENCODE_BIN", "SYMBIO_COPILOT_SDK", "SYMBIO_NO_DEV_RUNTIMES", "SYMBIO_RUNTIME_INSTALLER", "SYMBIO_FAKE_INSTALL_FAILS"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  for (const kind of ["opencode", "copilot", "claude", "codex"] as const) await setFromComputer(kind, false);
});

test("a development checkout finds the runtimes in its own node_modules, at the versions it installs", () => {
  delete process.env.SYMBIO_OPENCODE_BIN;
  delete process.env.SYMBIO_COPILOT_SDK;
  for (const kind of ["opencode", "copilot"] as const) {
    const found = locate(kind);
    assert.equal(found?.source, "development", kind);
    assert.ok(existsSync(found!.entry), kind);
    // The installed version is the one Symbio is developed and tested with.
    assert.ok(testedVersion(kind).includes(found!.version!.split(".").slice(0, 2).join(".")), kind);
  }
});

test("without one installed (nor in the environment), a runtime isn't found", () => {
  process.env.SYMBIO_NO_DEV_RUNTIMES = "1";
  process.env.SYMBIO_OPENCODE_BIN = "  ";
  assert.equal(locate("opencode"), null);
  process.env.SYMBIO_OPENCODE_BIN = "/somewhere/opencode";
  assert.deepEqual(locate("opencode"), { entry: "/somewhere/opencode", source: "environment", version: null });
});

test("installing writes where the runtime starts; a failed install leaves nothing behind", async () => {
  process.env.SYMBIO_NO_DEV_RUNTIMES = "1";
  delete process.env.SYMBIO_COPILOT_SDK;
  process.env.SYMBIO_RUNTIME_INSTALLER = standIn;
  const installer = new RuntimeInstaller();
  const changes: string[] = [];
  installer.on("change", (kind) => changes.push(kind));

  process.env.SYMBIO_FAKE_INSTALL_FAILS = "copilot";
  await assert.rejects(installer.install("copilot"), /couldn't reach the registry/);
  assert.match(installer.state("copilot").error!, /couldn't reach the registry/);
  assert.equal(existsSync(path.join(runtimesDir(), "copilot")), false);
  assert.equal(locate("copilot"), null);

  delete process.env.SYMBIO_FAKE_INSTALL_FAILS;
  // Asking twice while it installs is one install.
  const first = installer.install("copilot");
  assert.equal(installer.install("copilot"), first);
  assert.equal(installer.state("copilot").installing, true);
  await first;
  const found = locate("copilot");
  assert.equal(found?.source, "symbio");
  assert.equal(found?.entry, path.resolve(import.meta.dirname, "e2e", "fake-copilot.mjs"));
  assert.equal(JSON.parse(readFileSync(path.join(runtimesDir(), "copilot", "runtime.json"), "utf8")).kind, "copilot");
  assert.deepEqual(installer.state("copilot"), { installing: false, log: [], error: null });
  assert.ok(changes.length >= 4);

  await installer.remove("copilot");
  assert.equal(existsSync(path.join(runtimesDir(), "copilot")), false);
  assert.equal(locate("copilot"), null);
});

test("an OpenCode on PATH is ignored unless the human opts in", async () => {
  process.env.SYMBIO_NO_DEV_RUNTIMES = "1";
  process.env.SYMBIO_OPENCODE_BIN = "  ";
  usePath();
  await setFromComputer("opencode", false);
  assert.equal(findOnPath("opencode")?.source, "path");
  assert.equal(locate("opencode"), null, "off by default");

  await setFromComputer("opencode", true);
  const found = locate("opencode");
  assert.equal(found?.source, "path");
  assert.equal(found?.entry, pathExe);
  assert.equal(found?.version, null);
  assert.equal(loadRuntimeSettings().usePathOpenCode, true, "the opt-in is persisted");
});

test("the PATH opt-in wins over Symbio's copy but not over an explicit override", async () => {
  process.env.SYMBIO_NO_DEV_RUNTIMES = "1";
  process.env.SYMBIO_COPILOT_SDK = "";
  delete process.env.SYMBIO_OPENCODE_BIN;
  process.env.SYMBIO_RUNTIME_INSTALLER = standIn;
  const installer = new RuntimeInstaller();
  await installer.install("opencode");
  assert.equal(locate("opencode")?.source, "symbio");
  assert.equal(hasInstalledCopy("opencode"), true);

  usePath();
  await setFromComputer("opencode", true);
  assert.equal(locate("opencode")?.source, "path", "PATH is preferred once opted in");
  assert.equal(hasInstalledCopy("opencode"), true, "Symbio's copy is still there and removable");

  process.env.SYMBIO_OPENCODE_BIN = "/override/opencode";
  assert.deepEqual(locate("opencode"), { entry: "/override/opencode", source: "environment", version: null });
});

test("relative folders on the PATH are skipped (they'd depend on where Symbio was started)", () => {
  const cwd = process.cwd();
  process.chdir(path.dirname(pathDir));
  try {
    process.env.PATH = path.basename(pathDir);
    assert.equal(findOnPath("opencode"), null);
    process.env.PATH = pathDir;
    assert.equal(findOnPath("opencode")?.entry, pathExe);
  } finally {
    process.chdir(cwd);
  }
});

test("a Copilot CLI on the computer runs through Symbio's SDK, installed without the program it comes with", async () => {
  process.env.SYMBIO_NO_DEV_RUNTIMES = "1";
  process.env.SYMBIO_COPILOT_SDK = "";
  process.env.SYMBIO_RUNTIME_INSTALLER = standIn;
  const copilot = path.join(pathDir, process.platform === "win32" ? "copilot.exe" : "copilot");
  writeFileSync(copilot, "");
  if (process.platform !== "win32") chmodSync(copilot, 0o755);
  usePath();
  await setFromComputer("copilot", true);
  assert.equal(locate("copilot"), null, "no SDK yet: nothing to drive it with");

  await new RuntimeInstaller().install("copilot", { sdkOnly: true });
  assert.equal(JSON.parse(readFileSync(path.join(runtimesDir(), "copilot", "runtime.json"), "utf8")).sdkOnly, true);
  const found = locate("copilot");
  assert.equal(found?.source, "path");
  assert.equal(found?.entry, path.resolve(import.meta.dirname, "e2e", "fake-copilot.mjs"), "the SDK is Symbio's");
  assert.equal(found?.program, copilot, "the program is the computer's");

  // Back to Symbio's own: an SDK alone isn't a runtime, so the whole copy is installed again.
  await setFromComputer("copilot", false);
  assert.equal(locate("copilot"), null);
  assert.equal(hasInstalledCopy("copilot"), true, "the SDK can still be removed");
  await new RuntimeInstaller().remove("copilot");
});

test("npm's Windows shims are started as the script they run, without a shell", { skip: process.platform !== "win32" && "npm's .cmd shims are Windows-only" }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sym-shim-"));
  const target = path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "");
  // As npm writes it (npm 11).
  const shim = path.join(dir, "codex.cmd");
  writeFileSync(
    shim,
    [
      "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
      'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    ].join("\r\n"),
  );
  assert.equal(programOf({ entry: shim, source: "path", version: null, shell: true }), target);
  // Something else (a hand-written batch file): started as it is.
  const other = path.join(dir, "other.cmd");
  writeFileSync(other, "@echo off\r\necho hi\r\n");
  assert.equal(programOf({ entry: other, source: "path", version: null, shell: true }), other);
});

test("the choice per runtime; OpenCode's earlier setting (usePathOpenCode) still counts", async () => {
  const { writeFileSync: write } = await import("node:fs");
  write(path.join(process.env.SYMBIO_HOME!, "runtime-settings.json"), JSON.stringify({ usePathOpenCode: true }));
  assert.deepEqual(loadRuntimeSettings(), { fromComputer: { opencode: true }, usePathOpenCode: true });
  const saved = await setFromComputer("opencode", false);
  assert.deepEqual(saved, { fromComputer: {}, usePathOpenCode: false });
  assert.deepEqual(JSON.parse(readFileSync(path.join(process.env.SYMBIO_HOME!, "runtime-settings.json"), "utf8")), saved, "written for older versions too");
});

test("the version of a copy on the computer is read from --version, once per file", async () => {
  const { computerVersion, knownVersion } = await import("../src/server/runtime/install.js");
  const dir = mkdtempSync(path.join(os.tmpdir(), "sym-ver-"));
  const script = path.join(dir, "v.mjs");
  writeFileSync(script, 'console.log("GitHub Copilot CLI 1.0.116.")');
  const exe = path.join(dir, process.platform === "win32" ? "tool.cmd" : "tool");
  writeFileSync(exe, process.platform === "win32" ? `@node "${script}" %*\r\n` : `#!/bin/sh\nexec node "${script}" "$@"\n`);
  if (process.platform !== "win32") chmodSync(exe, 0o755);
  const found = { entry: exe, source: "path" as const, version: null, ...(process.platform === "win32" ? { shell: true } : {}) };
  assert.equal(knownVersion(found), undefined);
  assert.equal(await computerVersion(found), "1.0.116");
  assert.equal(knownVersion(found), "1.0.116");
});

test("a computer's OpenCode too old to run Symbio is said so, with how to fix it; 2.x and unknown versions pass", async () => {
  const { incompatibleVersion } = await import("../src/server/runtime/install.js");
  assert.match(incompatibleVersion("opencode", "1.19.6") ?? "", /^OpenCode 1\.19\.6 on this computer is too old for Symbio: it needs OpenCode 2 or newer\. Update it \(npm(\.cmd)? install -g @opencode\/cli\)/);
  // On Windows the command the human types is npm.cmd: Windows PowerShell 5.1 refuses npm.ps1 where scripts are disabled.
  const { npmCommand } = await import("../src/server/runtime/install.js");
  assert.equal(npmCommand("win32"), "npm.cmd");
  assert.equal(npmCommand("darwin"), "npm");
  assert.equal(incompatibleVersion("opencode", "2.0.0"), null);
  assert.equal(incompatibleVersion("opencode", "2.5.1"), null);
  assert.equal(incompatibleVersion("opencode", "10.0.0"), null);
  assert.equal(incompatibleVersion("opencode", null), null, "not known yet: not judged");
  assert.equal(incompatibleVersion("codex", "0.1.0"), null, "no minimum for the others");
});

test("an OpenCode that prints its help instead of starting is explained", async () => {
  const { startupError } = await import("../src/server/opencode/runtime.js");
  const help = ["opencode serve", "starts a headless opencode server", "Options:", "  -h, --help      show help", "      --port      port to listen on"];
  assert.match(startupError("opencode exited during startup: …", help, '"C:\\Users\\w\\AppData\\Roaming\\npm\\opencode.cmd"'), /^The OpenCode at C:\\Users\\w\\AppData\\Roaming\\npm\\opencode\.cmd didn't start as Symbio's server: it printed its help/);
  assert.equal(startupError("opencode exited during startup: EADDRINUSE", ["listen EADDRINUSE"], "opencode"), "opencode exited during startup: EADDRINUSE");
});

test("npm runs without a shell beside Symbio's Node; through cmd.exe only as a last resort, every spaced argument quoted", async () => {
  const { npmLaunch } = await import("../src/server/runtime/install.js");
  const args = ["install", "x@1", "--cache", "C:\\Users\\José Silva\\.symbio\\cache"];
  assert.deepEqual(npmLaunch(args, "win32", "C:\\node\\node_modules\\npm\\bin\\npm-cli.js"), { command: process.execPath, args: ["C:\\node\\node_modules\\npm\\bin\\npm-cli.js", ...args], shell: false });
  assert.deepEqual(npmLaunch(args, "win32", null), { command: "npm.cmd", args: ["install", "x@1", "--cache", '"C:\\Users\\José Silva\\.symbio\\cache"'], shell: true });
  assert.deepEqual(npmLaunch(args, "linux", null), { command: "npm", args, shell: false });
});
