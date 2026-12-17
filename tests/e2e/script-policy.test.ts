// Windows: agents' PowerShell can run npm's script shims (npm.ps1) even where scripts are disabled,
// as on a new Windows (execution policy Restricted). Symbio sets the policy for the processes it
// starts only (machine.ts allowLocalScripts); an agent's shell inherits it through its runtime.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { closeBrowser, history, idle, projectWithCore, startSymbio, type Symbio } from "./harness.js";

const npmPs1 = path.join(path.dirname(process.execPath), "npm.ps1");
let symbio: Symbio;
before(async () => {
  // Not one this machine's terminal happens to pass on: Symbio's own.
  symbio = await startSymbio({ PSExecutionPolicyPreference: "" });
});
after(async () => {
  await closeBrowser();
  await symbio?.stop();
});

test("an agent's Windows PowerShell gets Symbio's script policy, and runs npm.ps1 with it", { skip: (process.platform !== "win32" || !existsSync(npmPs1)) && "Windows, with npm.ps1 next to node" }, async () => {
  const { project, core } = await projectWithCore(symbio, "Script policy");
  const ps = `powershell.exe -NoProfile -NonInteractive -Command "Write-Output ('policy=' + $env:PSExecutionPolicyPreference); & '${npmPs1}' --version"`;
  await symbio.call("POST", `/projects/${project.id}/agents/${core.id}/messages`, { text: `@core shell ${ps}` });
  await idle(symbio, project.id);
  const said = (await history(symbio, project.id, core.id)).replace(/\\r?\\n/g, "\n");
  assert.match(said, /policy=RemoteSigned/);
  assert.match(said, /policy=RemoteSigned\s*\n?\s*\d+\.\d+\.\d+/, "npm.ps1 ran");
});
