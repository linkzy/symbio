// Opens a visible browser on the admin login; the human signs in. Then it waits for commands in a
// file (go <path> | shot <name> | full <name> | html <name> | quit), so pages can be looked at one by one.
import { chromium } from "playwright-core";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const dir = String.raw`C:\Users\Danilo\.copilot\session-state\2186ba6d-f07c-45dc-93c2-33f696d4ccb3\files\admin-review`;
const cmd = dir + "\\cmd.txt";
const browser = await chromium.launch({ channel: "msedge", headless: false });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const hosts = new Set(); page.on("request", (r) => hosts.add(new URL(r.url()).host));
await page.goto("https://symbio.linkzy.dev/admin/login");
console.log("ready");
for (;;) {
  await new Promise((r) => setTimeout(r, 500));
  if (!existsSync(cmd)) continue;
  const [op, arg] = readFileSync(cmd, "utf8").trim().split(/\s+/, 2);
  rmSync(cmd);
  try {
    if (op === "quit") break;
    if (op === "go") await page.goto("https://symbio.linkzy.dev" + arg, { waitUntil: "networkidle" });
    if (op === "shot") await page.screenshot({ path: dir + "\\" + arg + ".png" });
    if (op === "phone") await page.setViewportSize({ width: 360, height: 780 });
    if (op === "desk") await page.setViewportSize({ width: 1440, height: 900 });
    if (op === "dark") await page.emulateMedia({ colorScheme: arg === "off" ? "light" : "dark" });
    if (op === "net") writeFileSync(dir + "\\net.txt", [...hosts].join("\n"));
    if (op === "full") await page.screenshot({ path: dir + "\\" + arg + ".png", fullPage: true });
    if (op === "html") writeFileSync(dir + "\\" + arg + ".txt", page.url() + "\n" + (await page.evaluate(() => document.body.innerText)) + "\n\nLINKS:\n" + (await page.evaluate(() => [...document.querySelectorAll("a")].map((a) => a.textContent.trim() + " -> " + a.getAttribute("href")).join("\n"))));
    writeFileSync(dir + "\\done.txt", op + " " + (arg ?? "") + " " + page.url());
  } catch (e) {
    writeFileSync(dir + "\\done.txt", "error " + e.message);
  }
}
await browser.close();

