// Stand-in for installing an agent runtime with npm (SYMBIO_RUNTIME_INSTALLER): "installs" the
// end-to-end tests' stand-in runtimes, after a moment so the cards show it installing. Returns where
// the runtime starts, as the real installer does.
import { writeFileSync } from "node:fs";
import path from "node:path";

const here = import.meta.dirname;
const ENTRIES = { opencode: "fake-opencode.mjs", copilot: "fake-copilot.mjs", claude: "fake-claude.mjs", codex: "fake-codex.mjs" };

export async function install(kind, dir, { totalMB = 100, progress } = {}) {
  if (process.env.SYMBIO_FAKE_INSTALL_FAILS === kind) throw new Error("npm couldn't reach the registry (stand-in)");
  // As npm's would: the download comes in, then it unpacks.
  for (const share of [0.2, 0.5, 0.8]) {
    progress?.(totalMB * share, "downloading");
    await new Promise((r) => setTimeout(r, 500));
  }
  progress?.(totalMB, "unpacking");
  // Long enough for a busy machine's page to show it (the first-run test looks for it).
  await new Promise((r) => setTimeout(r, 2000));
  writeFileSync(path.join(dir, "installed-by-stand-in.txt"), kind);
  return path.join(here, ENTRIES[kind]);
}
