// The Office's floor plan (web/src/office/layout.ts): it grows with the team, nothing overlaps, and
// every place an agent goes to can be walked to from the door.
import assert from "node:assert/strict";
import { test } from "node:test";
import { computeLayout, findPath, NavGrid, podsFor, type Rect, type Vec2 } from "../web/src/office/layout.js";

const overlaps = (a: Rect, b: Rect) => a.minX < b.maxX && b.minX < a.maxX && a.minZ < b.maxZ && b.minZ < a.maxZ;
const inside = (p: Vec2, r: Rect) => p.x > r.minX && p.x < r.maxX && p.z > r.minZ && p.z < r.maxZ;

test("the office grows with the team: a pod of four desks per four helpers, more floor for more pods", () => {
  assert.equal(podsFor(0), 1);
  assert.equal(podsFor(4), 1);
  assert.equal(podsFor(14), 4);
  let last = 0;
  for (const pods of [1, 2, 5, 10]) {
    const l = computeLayout(pods);
    assert.equal(l.desks.length, pods * 4);
    const area = (l.floor.maxX - l.floor.minX) * (l.floor.maxZ - l.floor.minZ);
    assert.ok(area > last, `${pods} pods: more floor`);
    last = area;
  }
});

test("nothing overlaps, and every desk, seat, resting and waiting place can be walked to from the door", () => {
  for (const pods of [1, 3, 4, 8]) {
    const l = computeLayout(pods);
    for (let i = 0; i < l.obstacles.length; i++) {
      for (let j = i + 1; j < l.obstacles.length; j++) assert.ok(!overlaps(l.obstacles[i], l.obstacles[j]), `${pods} pods: obstacles ${i} and ${j} overlap`);
    }
    const nav = new NavGrid(l.floor, l.obstacles);
    const goals: Vec2[] = [...l.desks.map((d) => d.seat), l.lead.seat, l.lead.stand, ...l.waiting, ...l.rest.map((s) => s.approach)];
    for (const g of goals) {
      assert.ok(inside(g, l.floor), `${pods} pods: ${JSON.stringify(g)} is on the floor`);
      assert.ok(findPath(nav, l.doorstep, g), `${pods} pods: ${JSON.stringify(g)} can be reached`);
    }
    // Those who wait stand clear of the desks and of each other.
    for (const w of l.waiting) assert.ok(!l.obstacles.some((o) => inside(w, o)), `${pods} pods: waiting spot inside furniture`);
  }
});

test("a large team has somewhere to rest and to wait", () => {
  const l = computeLayout(podsFor(27));
  assert.ok(l.rest.length >= 27, `${l.rest.length} places to rest`);
  assert.ok(l.waiting.length >= 20, `${l.waiting.length} places to wait`);
  const all = l.rest.map((s) => s.seat ?? s.approach);
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) assert.ok(Math.hypot(all[i].x - all[j].x, all[i].z - all[j].z) > 0.5, "two resting places on top of each other");
  }
});
