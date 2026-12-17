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

test("by default it keeps running with its window closed; turned off in Settings, closing the window turns it off", async () => {
  const symbio = await startSymbio(quick);
  running.push(symbio);
  assert.equal((await symbio.call("GET", "/machine")).settings.keepRunning, true, "on by default");

  // The window closes: Symbio stays, for agents to work while the human is away.
  const first = await openPage(symbio);
  await first.page.goto(`${symbio.base}/#/settings/computer`);
  const section = first.page.locator("#running");
  const box = section.getByRole("checkbox", { name: /Keep running in the background when I close Symbio/ });
  await section.locator("h2", { hasText: "Running Symbio" }).waitFor();
  // Unticked and disabled until the settings load, then ticked.
  await until("the setting to load", async () => box.isEnabled());
  assert.equal(await box.isChecked(), true);
  await until("the page to connect", async () => /\[autostop\] open/.test(symbio.output()), 20_000, symbio.output);
  await first.context.close();
  await new Promise((r) => setTimeout(r, 9000));
  assert.equal(symbio.exited(), false, "kept running in the background");

  // Unticked: the window closes, and Symbio turns off once nothing is working.
  const second = await openPage(symbio);
  await second.page.goto(`${symbio.base}/#/settings/computer`);
  const again = second.page.locator("#running").getByRole("checkbox", { name: /Keep running in the background/ });
  // Unticked while the settings load: unticking it then would do nothing (the flake in #84).
  await until("the setting to load again", async () => (await again.isEnabled()) && (await again.isChecked()));
  await again.uncheck();
  await until("saved", async () => (await symbio.call("GET", "/machine")).settings.keepRunning === false);
  await second.context.close();
  await until("Symbio to turn itself off", async () => symbio.exited(), 30_000, symbio.output);
  assert.match(symbio.output(), /nothing is working: turning off/);
});

test("not before a window was ever open (started without a browser), even with Keep running off", async () => {
  const symbio = await startSymbio(quick);
  running.push(symbio);
  await symbio.call("PUT", "/machine/settings", { keepRunning: false });
  await new Promise((r) => setTimeout(r, 7500));
  assert.equal(symbio.exited(), false, "not armed until a page opens");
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


