import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Allowances, forecast, type Reading } from "../src/server/allowance.js";
import { UsageLedger } from "../src/server/usage-ledger.js";
import { emptyUsage } from "../src/server/costs.js";
import type { SecretVault } from "../src/server/secrets.js";
import type { Project } from "../src/server/store.js";

const H = 3600_000;
const at = (h: number, percent: number, resetsAt = "2026-12-14T00:00:00.000Z"): Reading => ({
  at: Date.parse("2026-12-08T00:00:00Z") + h * H,
  meters: { weekly: { status: "ok", percent, resetsAt } },
});

test("the pace: reaching the limit before it resets, or where it ends", () => {
  const start = Date.parse("2026-12-08T00:00:00Z");
  // 2% an hour: 60% now, full in 20 hours, well before Monday.
  const fast = [at(0, 50), at(5, 60)];
  const f = forecast(fast, "weekly", start + 5 * H);
  assert.equal(f.perHour, 2);
  assert.equal(f.fullAt, start + 25 * H);
  assert.equal(f.endPercent, null);
  // 0.1% an hour: it ends the week around 70%.
  const slow = forecast([at(0, 60), at(10, 61)], "weekly", start + 10 * H);
  assert.equal(slow.fullAt, null);
  assert.equal(slow.endPercent, Math.round(61 + 0.1 * (Date.parse("2026-12-14T00:00:00Z") - (start + 10 * H)) / H));
});

test("the pace needs readings far enough apart, from the same window", () => {
  const start = Date.parse("2026-12-08T00:00:00Z");
  assert.equal(forecast([at(0, 10), at(0.05, 11)], "weekly", start + 0.05 * H).perHour, null, "three minutes: too soon");
  // A new week: the old window's readings don't count.
  const reset = [at(0, 90, "2026-12-07T00:00:00.000Z"), at(1, 2), at(1.5, 3)];
  assert.equal(forecast(reset, "weekly", start + 1.5 * H).perHour, 2);
});

function vault() {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k),
    has: async (k: string) => m.has(k),
    set: async (k: string, v: string) => void m.set(k, v),
    deletePrefix: async (p: string) => {
      for (const k of [...m.keys()]) if (k.startsWith(p)) m.delete(k);
    },
  } as unknown as SecretVault;
}

test("OpenCode Go's meters are read with the key, kept, and the key never shown", async () => {
  const seen: string[] = [];
  const fetcher = (async (_url: string, init: any) => {
    seen.push(init.headers.authorization);
    if (init.headers.authorization !== "Bearer go-key-123") return new Response(JSON.stringify({ error: { message: "no" } }), { status: 401 });
    return new Response(
      JSON.stringify({ usage: { rolling: { status: "ok", percent: 30, resetsAt: "2026-12-08T05:00:00.000Z" }, weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-14T00:00:00.000Z" }, secret: "x" } }),
    );
  }) as typeof fetch;
  const a = new Allowances(mkdtempSync(path.join(os.tmpdir(), "allow-")), vault(), fetcher);
  await a.setKey("opencode-go", "wrong-key-1");
  let [go] = await a.status();
  assert.equal(go.error, "The key was refused (401): check it.");
  await a.setKey("opencode-go", "go-key-123");
  [go] = await a.status();
  assert.equal(go.hasKey, true);
  assert.equal(go.error, null);
  assert.deepEqual(go.meters.map((m) => [m.name, m.percent, m.status]), [["rolling", 30, "ok"], ["weekly", 100, "rate-limited"]]);
  assert.ok(!JSON.stringify(go).includes("go-key-123"), "the key isn't in what the page gets");
  await a.setKey("opencode-go", null);
  [go] = await a.status();
  assert.deepEqual([go.hasKey, go.meters], [false, []]);
});

test("the daily record adds what grew since the last check to the day, from its first check on", async () => {
  const usage = { "deepseek/v4": 100 };
  const project = () => ({ agents: [{ model: "deepseek/v4", usageByModel: Object.fromEntries(Object.entries(usage).map(([m, n]) => [m, { ...emptyUsage(), input: n }])) }] }) as unknown as Project;
  let now = new Date(2026, 11, 7, 10).getTime();
  const ledger = new UsageLedger(mkdtempSync(path.join(os.tmpdir(), "ledger-")), () => [project()], () => now);
  await ledger.record(); // where counting starts: the 100 before isn't a day's
  usage["deepseek/v4"] = 130;
  await ledger.record();
  now += 24 * H;
  usage["deepseek/v4"] = 140;
  const days = await ledger.days(3);
  assert.deepEqual(days.map((d) => [d.day, d.models["deepseek/v4"]?.input ?? 0]), [["2026-12-06", 0], ["2026-12-07", 30], ["2026-12-08", 10]]);
});
