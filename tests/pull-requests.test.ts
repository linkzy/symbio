import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.SYMBIO_HOME = mkdtempSync(path.join(os.tmpdir(), "sym-prs-home-"));
const { tail } = await import("../src/server/team/pull-requests.js");

test("a CI log's end: its last lines, without timestamps, and not too long", () => {
  const log = Array.from({ length: 100 }, (_, i) => `2026-12-16T10:00:${String(i % 60).padStart(2, "0")}.1234567Z line ${i}`).join("\r\n");
  const end = tail(log);
  assert.equal(end.split("\n").length, 60);
  assert.match(end, /^line 40\n/);
  assert.match(end, /line 99$/);
  assert.doesNotMatch(end, /2026-12-16/);
  assert.ok(tail("x".repeat(10_000)).length <= 4001);
});

test("a GitHub Actions log ends at its last error, without the job's cleanup after it", () => {
  const log = [
    "2026-12-16T23:00:00.1Z ##[group]Run test -f ok.txt",
    "2026-12-16T23:00:00.2Z ##[endgroup]",
    "2026-12-16T23:00:00.3Z Error: ok.txt is missing from the change",
    "2026-12-16T23:00:00.4Z ##[error]Process completed with exit code 1.",
    "2026-12-16T23:00:00.5Z Post job cleanup.",
    "2026-12-16T23:00:00.6Z [command]/usr/bin/git version",
  ].join("\n");
  assert.equal(tail(log), "##[group]Run test -f ok.txt\nError: ok.txt is missing from the change\n##[error]Process completed with exit code 1.");
});
