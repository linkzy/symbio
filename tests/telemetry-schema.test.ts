// The telemetry schema (src/server/telemetry/schema.ts): consistent, within the endpoint's limits,
// and published as it is (docs/telemetry-schema.json).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { COUNTERS, CONTEXT, FIRST_RUN_STEPS, LIMITS, publishedSchema } from "../src/server/telemetry/schema.js";

test("every counter fits what the endpoint accepts", () => {
  const name = new RegExp(LIMITS.name);
  assert.ok(Object.keys(COUNTERS).length <= LIMITS.counters);
  for (const [n, spec] of Object.entries(COUNTERS)) {
    assert.match(n, name, n);
    assert.ok(spec.question.endsWith("?"), `${n}: a question`);
    const values: readonly string[] = spec.kind === "values" ? spec.values : spec.kind === "range" ? spec.ranges : [];
    assert.ok(values.length <= LIMITS.valuesPerCounter, `${n}: too many values`);
    assert.equal(new Set(values).size, values.length, `${n}: a value twice`);
    for (const v of values) assert.ok(v.length > 0 && v.length <= LIMITS.valueLength, `${n}: ${v}`);
    if (spec.kind === "pattern") {
      assert.ok(spec.maxValues <= LIMITS.valuesPerCounter);
      new RegExp(spec.pattern);
    }
  }
  for (const c of Object.values(CONTEXT)) if ("pattern" in c) new RegExp(c.pattern);
  assert.equal(new Set(FIRST_RUN_STEPS.map((s) => s.step)).size, FIRST_RUN_STEPS.length);
});

test("docs/telemetry-schema.json is the schema as it is now (npm run telemetry:schema)", () => {
  const published = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../docs/telemetry-schema.json"), "utf8"));
  assert.deepEqual(published, JSON.parse(JSON.stringify(publishedSchema())));
});
