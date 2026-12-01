// Symbio turns itself off when its last window closes and nothing is working (autostop.ts), unless
// the human keeps it running in the background; and Settings → This computer turns it off now.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeBrowser, openPage, startSymbio, until, type Symbio } from "./harness.js";

const running: Symbio[] = [];
after(async () => {
  await closeBrowser();
  for (const s of running) await s.stop();
});
// Quick, for the test: off 6 s after the last page closes (more than a page reload takes on a busy
// machine), checked every 0.5 s.
const quick = { SYMBIO_AUTOSTOP: "", SYMBIO_AUTOSTOP_DEBUG: "1", SYMBIO_AUTOSTOP_GRACE_MS: "6000", SYMBIO_AUTOSTOP_TICK_MS: "500" };

test("closing the last window turns Symbio off, but not before a window was ever open", async () => {
  const symbio = await startSymbio(quick);
  running.push(symbio);
  // Started without a browser (scripts): left alone.
  await new Promise((r) => setTimeout(r, 7500));
  assert.equal(symbio.exited(), false, "not armed until a page opens");
  const { page, context } = await openPage(symbio);
  await page.locator(".page-head").first().waitFor();
  // Connected (a busy machine can show the page before its event stream is up).
  await until("the page to connect", async () => /\[autostop\] open/.test(symbio.output()), 20_000, symbio.output);
  await context.close();
  await until("Symbio to turn itself off", async () => symbio.exited(), 30_000, symbio.output);
  assert.match(symbio.output(), /nothing is working: turning off/);
});

test("Keep running in the background keeps it on with its window closed, until turned back off", async () => {
  const symbio = await startSymbio(quick);
  running.push(symbio);
  const { page, context } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/settings/computer`);
  const section = page.locator("#running");
  await section.locator("h2", { hasText: "Running Symbio" }).waitFor();
  await section.getByRole("checkbox", { name: /Keep running in the background when I close Symbio/ }).check();
  await until("saved", async () => (await symbio.call("GET", "/machine")).settings.keepRunning === true);
  await until("the page to connect", async () => /\[autostop\] open/.test(symbio.output()), 20_000, symbio.output);
  await context.close();
  await new Promise((r) => setTimeout(r, 9000));
  assert.equal(symbio.exited(), false, "kept running in the background");
  // Turned back off with no window open: it turns off.
  await symbio.call("PUT", "/machine/settings", { keepRunning: false });
  await until("Symbio to turn itself off", async () => symbio.exited(), 30_000, symbio.output);
});

test("Turn off Symbio in Settings stops it, and the page says it's off", async () => {
  const symbio = await startSymbio({ SYMBIO_AUTOSTOP: "off" });
  running.push(symbio);
  const { page } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/settings/computer`);
  page.once("dialog", (d) => void d.accept());
  await page.locator("#running").getByRole("button", { name: "Turn off Symbio" }).click();
  await page.locator('[data-testid="symbio-off"]', { hasText: "Symbio is off" }).waitFor();
  await until("Symbio to stop", async () => symbio.exited(), 30_000, symbio.output);
  assert.deepEqual((page as any).errors, []);
});


