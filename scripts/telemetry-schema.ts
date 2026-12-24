// Writes docs/telemetry-schema.json from src/server/telemetry/schema.ts (docs/telemetry.md).
import { writeFileSync } from "node:fs";
import path from "node:path";
import { publishedSchema } from "../src/server/telemetry/schema.js";

const file = path.resolve(import.meta.dirname, "../docs/telemetry-schema.json");
writeFileSync(file, JSON.stringify(publishedSchema(), null, 2) + "\n");
console.log(`wrote ${path.relative(process.cwd(), file)}`);
