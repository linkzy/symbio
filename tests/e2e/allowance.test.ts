// Settings → Usage and costs: a subscription's allowance read live (a stand-in for OpenCode Go's usage
// endpoint here), with the key kept on the server; and every project's use per day and provider.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { closeBrowser, idle, MODEL, openPage, projectWithCore, startSymbio, until, type Symbio } from "./harness.js";

let symbio: Symbio;
let usage: Server;
const keys: string[] = [];
before(async () => {
  // The usage endpoint: a 5-hour window and a week, for the key it expects.
  usage = createServer((req, res) => {
    keys.push(String(req.headers.authorization));
    if (req.headers.authorization !== "Bearer go-test-key-1") {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { message: "bad key" } }));
      return;
    }
    const soon = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({ usage: { rolling: { status: "ok", percent: 30, resetsAt: soon(3) }, weekly: { status: "ok", percent: 64, resetsAt: soon(50) } } }),
    );
  });
  await new Promise<void>((r) => usage.listen(0, "127.0.0.1", r));
  const port = (usage.address() as { port: number }).port;
  symbio = await startSymbio({ SYMBIO_GO_USAGE_URL: `http://127.0.0.1:${port}/v1/usage`, SYMBIO_LEDGER_TICK_MS: "500" });
});
after(async () => {
  await closeBrowser();
  await symbio?.stop();
  usage?.close();
});

test("an allowance read with a key the page never gets back, and the day's use per provider", async () => {
  const { project } = await projectWithCore(symbio, "Daily");
  await idle(symbio, project.id);
  const { page } = await openPage(symbio);
  await page.goto(`${symbio.base}/#/settings/usage`);
  const plan = page.locator('[data-testid="allowance-opencode-go"]');
  const key = plan.getByLabel("OpenCode Go key");

  // A wrong key says so; the right one shows the meters.
  await key.fill("wrong-key-12");
  await plan.getByRole("button", { name: "Save", exact: true }).click();
  await plan.getByText("The key was refused (401): check it.").waitFor();
  await plan.getByRole("button", { name: "Change key" }).click();
  await key.fill("go-test-key-1");
  await plan.getByRole("button", { name: "Save", exact: true }).click();
  await plan.locator('[data-testid="meter-rolling"]', { hasText: "30%" }).waitFor();
  await plan.locator('[data-testid="meter-weekly"]', { hasText: "64%" }).waitFor();
  await plan.locator('[data-testid="meter-weekly"]').getByText("Pace: a few more readings needed").waitFor();
  assert.ok(keys.includes("Bearer go-test-key-1"));
  const status = await symbio.call("GET", "/allowances");
  assert.ok(!JSON.stringify(status).includes("go-test-key-1"), "the key isn't sent back");

  // The day's use: core's greeting, under its provider, and per model.
  const daily = page.locator("#daily-usage");
  const provider = MODEL.split("/")[0];
  await until("the day's use to be recorded", async () => {
    const d = await symbio.call("GET", "/usage/daily?days=7");
    return (d.days.at(-1).models[MODEL]?.tokens ?? 0) > 0;
  });
  await page.reload();
  await daily.locator("tbody td.mono", { hasText: new RegExp(`^${provider}$`) }).waitFor();
  await daily.getByRole("radio", { name: "Model" }).click();
  await daily.locator("tbody td.mono", { hasText: MODEL }).first().waitFor();
  assert.deepEqual((page as any).errors, []);
});
