// On a Node.js with a known vulnerability (src/server/node-advisories.ts), Symbio says so in the app,
// with what to do, and refuses remote access. SYMBIO_NODE_VERSION_FOR_TESTS stands in for that Node.js.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeBrowser, openPage, startSymbio, type Symbio } from "./harness.js";

let symbio: Symbio;
before(async () => {
  symbio = await startSymbio({ SYMBIO_NODE_VERSION_FOR_TESTS: "26.15.0" });
});
after(async () => {
  await closeBrowser();
  await symbio?.stop();
});

test("a vulnerable Node.js: a red banner says what to do, and remote access stays off", async () => {
  const { page, context } = await openPage(symbio);
  const banner = page.getByTestId("node-banner");
  await banner.waitFor();
  const text = await banner.innerText();
  assert.match(text, /Node\.js 26\.15\.0/);
  assert.match(text, /CVE-2026-143945/);
  assert.match(text, /Update Node\.js to 26\.15\.1 or later/);
  assert.match(text, /Remote access stays off/);

  await assert.rejects(symbio.call("POST", "/remote/start"), /409.*Remote access is off while Symbio runs on Node\.js 26\.15\.0/);
  assert.equal((await symbio.call("GET", "/remote")).active, false);
  await context.close();
});
