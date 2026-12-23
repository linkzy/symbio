// Node.js versions with a known vulnerability (src/server/node-advisories.ts): which are caught,
// and what the human is told to do.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { nodeAdvisories, nodeWarning } from "../src/server/node-advisories.js";

test("CVE-2026-143945: Node.js 26 before 26.15.1 and 27 alphas before alpha.0.4.0, nothing else", () => {
  const caught = (v: string) => nodeAdvisories(v).map((a) => a.advisory.id);
  for (const v of ["26.0.0", "v26.13.0", "26.15.0", "27.0.0-alpha.0.3.0"]) assert.deepEqual(caught(v), ["CVE-2026-143945"], v);
  for (const v of ["26.15.1", "26.16.0", "27.0.0-alpha.0.4.0", "27.0.0-alpha.0.10.0", "27.0.0", "24.24.0", "22.23.4", "25.1.0"]) assert.deepEqual(caught(v), [], v);
});

test("the fix: run the installer again for its own Node.js, update Node.js otherwise", () => {
  const home = path.resolve("/home/ana/.symbio");
  const own = nodeWarning(home, path.join(home, "node", "bin", "node"), "26.15.0", "linux")!;
  assert.equal(own.own, true);
  assert.match(own.fix, /curl -fsSL https:\/\/symbio\.linkzy\.dev\/install \| sh$/);
  const ownWin = nodeWarning(home, path.join(home, "node", "node.exe"), "26.14.0", "win32")!;
  assert.match(ownWin.fix, /irm https:\/\/symbio\.linkzy\.dev\/install\.ps1 \| iex$/);
  const theirs = nodeWarning(home, path.resolve("/usr/local/bin/node"), "26.13.1", "linux")!;
  assert.equal(theirs.own, false);
  assert.match(theirs.fix, /Update Node\.js to 26\.15\.1 or later/);
  // A folder that only starts like Symbio's ("node-old") isn't its Node.js.
  assert.equal(nodeWarning(home, path.join(home, "node-old", "bin", "node"), "26.15.0", "linux")!.own, false);
  assert.equal(nodeWarning(home, path.join(home, "node", "bin", "node"), "26.15.1", "linux"), null);
});
