// Symbio turning itself off when its last page closes (autostop.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { AutoStop, Pages, type AutoStopHost } from "../src/server/autostop.js";

function setup(over: Partial<AutoStopHost> = {}) {
  let now = 1_000_000;
  const told: string[] = [];
  let stopped = 0;
  const host: AutoStopHost = {
    busy: () => null,
    scheduled: async () => false,
    remoteActive: () => false,
    keepRunning: () => false,
    tell: (text) => told.push(text),
    shutdown: async () => {
      stopped++;
    },
    ...over,
  };
  const pages = new Pages();
  const auto = new AutoStop(host, pages, { graceMs: 60_000, tickMs: 1000, pollGapMs: 45_000, now: () => now });
  return { auto, pages, told, stopped: () => stopped, advance: (ms: number) => (now += ms), now: () => now };
}

test("not before a page was ever open; then off a grace period after the last one closes", async () => {
  const s = setup();
  assert.equal(await s.auto.tick(), "not armed", "started without a browser: left alone");
  const close = s.pages.opened();
  assert.equal(await s.auto.tick(), "open");
  close();
  assert.equal(await s.auto.tick(), "waiting");
  s.advance(59_000);
  assert.equal(await s.auto.tick(), "waiting", "a reload comes back within the grace period");
  s.advance(2_000);
  assert.equal(await s.auto.tick(), "stopping");
  assert.equal(s.stopped(), 1);
  assert.equal(await s.auto.tick(), "stopping", "once");
  assert.equal(s.stopped(), 1);
});

test("a page back during the grace period starts it over; two tabs count as open until both close", async () => {
  const s = setup();
  const a = s.pages.opened();
  const b = s.pages.opened();
  a();
  assert.equal(await s.auto.tick(), "open", "the other tab is still open");
  b();
  await s.auto.tick();
  s.advance(50_000);
  const again = s.pages.opened(); // a reload
  assert.equal(await s.auto.tick(), "open");
  again();
  await s.auto.tick();
  s.advance(50_000);
  assert.equal(await s.auto.tick(), "waiting", "the grace period counts from the last close");
});

test("agents working keep it on, said once; it turns off when they're done", async () => {
  let working: string | null = "core in Guide is working";
  const s = setup({ busy: () => working });
  s.pages.opened()();
  await s.auto.tick();
  s.advance(61_000);
  assert.equal(await s.auto.tick(), "kept: core in Guide is working");
  s.advance(15_000);
  await s.auto.tick();
  assert.equal(s.told.length, 1, "told once");
  assert.match(s.told[0], /keeps running until the work is done, then turns off/);
  working = null;
  assert.equal(await s.auto.tick(), "stopping");
});

test("scheduled work, remote access and the human's choice keep it running", async () => {
  for (const [over, why] of [
    [{ scheduled: async () => true }, "kept: scheduled work"],
    [{ remoteActive: () => true }, "kept: remote access is on"],
    [{ keepRunning: () => true }, "kept: in the background"],
  ] as const) {
    const s = setup(over);
    s.pages.opened()();
    await s.auto.tick();
    s.advance(61_000);
    assert.equal(await s.auto.tick(), why);
    assert.equal(s.stopped(), 0);
  }
});

test("a page on long polling (remote access) counts as open while a poll waits, and briefly after", async () => {
  const s = setup();
  const s2 = new AutoStop({ busy: () => null, scheduled: async () => false, remoteActive: () => false, keepRunning: () => false, tell: () => {}, shutdown: async () => {} }, s.pages, { graceMs: 60_000, tickMs: 1000, pollGapMs: 10_000, now: () => s.now() });
  const waiting = s.pages.opened(); // a poll held for up to 25 s
  s.advance(25_000);
  assert.equal(await s2.tick(), "open", "while its poll waits");
  waiting();
  s.pages.polled(s.now());
  s.advance(5_000);
  assert.equal(await s2.tick(), "open", "answered 5 s ago: the next one is on its way");
  s.advance(6_000);
  assert.equal(await s2.tick(), "waiting", "no new poll for 11 s: gone");
});
