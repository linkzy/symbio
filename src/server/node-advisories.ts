// Node.js releases with a known vulnerability that matters to Symbio, which runs on whatever Node.js
// it was started with (the one-line installer's private copy, or the user's own) and starts Copilot
// CLI and Claude Code with it too. Symbio warns at start and in the app, and refuses remote access
// on them (docs/security.md, "Node.js with a known vulnerability"). A new advisory is one entry here.

import path from "node:path";

export interface NodeAdvisory {
  id: string;
  severity: "critical" | "high";
  /** What it is, in a line, for the human. */
  summary: string;
  url: string;
  /** Affected: this major (prereleases only, when set), below `fixed`. */
  ranges: { major: number; prerelease?: boolean; fixed: string }[];
}

export const NODE_ADVISORIES: NodeAdvisory[] = [
  {
    id: "CVE-2026-143945",
    severity: "critical",
    summary: "malformed JSON can corrupt Node.js's memory, and can crash it or run code (Node.js 26 before 26.15.1)",
    url: "https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability",
    ranges: [
      { major: 26, fixed: "26.15.1" },
      { major: 27, prerelease: true, fixed: "27.0.0-alpha.0.4.0" },
    ],
  },
];

/** Every number in a version, in order: "27.0.0-alpha.0.3.0" → [27, 0, 0, 0, 3, 0]. */
function numbers(v: string): number[] {
  return (v.replace(/^v/, "").match(/\d+/g) ?? []).map(Number);
}

function below(a: string, b: string): boolean {
  const x = numbers(a);
  const y = numbers(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  }
  return false;
}

/** The advisories that apply to a Node.js version (by default the one running), and the version that fixes each. */
export function nodeAdvisories(version = process.versions.node): { advisory: NodeAdvisory; fixed: string }[] {
  const v = version.replace(/^v/, "");
  const major = numbers(v)[0];
  const pre = v.includes("-");
  const out: { advisory: NodeAdvisory; fixed: string }[] = [];
  for (const advisory of NODE_ADVISORIES) {
    const range = advisory.ranges.find((r) => r.major === major && (!r.prerelease || pre));
    if (range && below(v, range.fixed)) out.push({ advisory, fixed: range.fixed });
  }
  return out;
}

export interface NodeWarning {
  version: string;
  /** The one-line installer's private Node.js: running the installer again replaces it. */
  own: boolean;
  /** What to do, in one line. */
  fix: string;
  advisories: { id: string; severity: string; summary: string; url: string; fixed: string }[];
}

/** What Symbio tells the human about the Node.js it runs on, or null when nothing is known against it. */
export function nodeWarning(home: string, execPath = process.execPath, version = process.env.SYMBIO_NODE_VERSION_FOR_TESTS || process.versions.node, platform = process.platform): NodeWarning | null {
  const found = nodeAdvisories(version);
  if (!found.length) return null;
  const own = path.resolve(execPath).toLowerCase().startsWith((path.resolve(home, "node") + path.sep).toLowerCase());
  const installer = platform === "win32" ? "irm https://symbio.linkzy.dev/install.ps1 | iex" : "curl -fsSL https://symbio.linkzy.dev/install | sh";
  const fixed = found.map((f) => f.fixed).join(" / ");
  const fix = own
    ? `Run the installer again; it replaces Symbio's Node.js with a fixed one: ${installer}`
    : `Update Node.js to ${fixed} or later (or to the 24 LTS line), then restart Symbio.`;
  return {
    version: version.replace(/^v/, ""),
    own,
    fix,
    advisories: found.map(({ advisory, fixed }) => ({ id: advisory.id, severity: advisory.severity, summary: advisory.summary, url: advisory.url, fixed })),
  };
}
