import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanHours, inPeak, nextChange, PEAK_PRESETS, PeakBook } from "../src/server/peak.js";
import { PeakWatch } from "../src/server/team/peak.js";
import type { Project } from "../src/server/store.js";

const utc = (s: string) => Date.parse(`${s}Z`);
const deepseek = PEAK_PRESETS.find((p) => p.id === "deepseek")!.hours;

test("DeepSeek's peak: 01–04 and 06–10 UTC on weekdays; never on weekends", () => {
  // 2026-12-07 is a Monday.
  assert.equal(inPeak(deepseek, utc("2026-12-07T00:59:00")), false);
  assert.equal(inPeak(deepseek, utc("2026-12-07T01:00:00")), true);
  assert.equal(inPeak(deepseek, utc("2026-12-07T04:00:00")), false, "the end is exclusive");
  assert.equal(inPeak(deepseek, utc("2026-12-07T09:59:00")), true);
  assert.equal(inPeak(deepseek, utc("2026-12-05T02:00:00")), false, "Saturday");
  assert.equal(nextChange(deepseek, utc("2026-12-07T02:30:00")), utc("2026-12-07T04:00:00"));
  assert.equal(nextChange(deepseek, utc("2026-12-05T12:00:00")), utc("2026-12-07T01:00:00"), "after the weekend");
});

test("a window past midnight belongs to the day it starts", () => {
  const night = cleanHours({ timeZone: "UTC", windows: [{ days: [5], from: "22:00", to: "02:00" }] });
  assert.equal(inPeak(night, utc("2026-12-11T23:00:00")), true, "Friday night");
  assert.equal(inPeak(night, utc("2026-12-12T01:30:00")), true, "early Saturday, still Friday's");
  assert.equal(inPeak(night, utc("2026-12-13T01:30:00")), false, "early Sunday: Saturday has no window");
});

test("schedules are checked", () => {
  assert.throws(() => cleanHours({ timeZone: "Mars", windows: [] }), /UTC or local/);
  assert.throws(() => cleanHours({ timeZone: "UTC", windows: [{ days: [], from: "01:00", to: "02:00" }] }), /at least one day/);
  assert.throws(() => cleanHours({ timeZone: "UTC", windows: [{ days: [1], from: "1am", to: "02:00" }] }), /HH:MM/);
  assert.deepEqual(cleanHours({ timeZone: "local", windows: [{ days: [3, 1, 1], from: "09:00", to: "24:00" }] }).windows, [{ days: [1, 3], from: "09:00", to: "24:00" }]);
});

test("the watch marks a project's avoided models in their peak hours, tells the human, and clears them after", async () => {
  const book = new PeakBook(mkdtempSync(path.join(os.tmpdir(), "peak-")));
  await book.set("deepseek", deepseek);
  const project = { id: "p", name: "P", agents: [], allowedModels: ["deepseek/v4-flash", "deepseek/v4-pro", "kimi/k3"], avoidPeak: ["deepseek/v4-flash", "kimi/k3"] } as unknown as Project;
  const said: string[] = [];
  let enforced = 0;
  let now = utc("2026-12-07T05:00:00");
  const watch = new PeakWatch(
    book,
    { projects: () => [project], save: async () => {}, tellHuman: async (_p, t) => void said.push(t), enforce: async () => void enforced++ },
    () => now,
  );
  await watch.check(project);
  assert.equal(project.peakNow, undefined, "off-peak");
  now = utc("2026-12-07T06:30:00");
  await watch.check(project);
  // Only the models the project avoids, and only those with peak hours (kimi has none).
  assert.deepEqual(project.peakNow, ["deepseek/v4-flash"]);
  assert.equal(said.at(-1), "Peak hours for deepseek until 10:00 UTC: the team won't use deepseek/v4-flash until then. Agents on them move to another model at the end of their turn; pinned ones wait.");
  now = utc("2026-12-07T10:00:00");
  await watch.check(project);
  assert.equal(project.peakNow, undefined);
  assert.equal(said.at(-1), "deepseek's peak hours are over: deepseek/v4-flash can be used again.");
  assert.equal(enforced, 3);
});
