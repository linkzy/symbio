// Stand-ins for GitHub's and Azure DevOps' REST APIs, for the end-to-end tests (Symbio reads
// SYMBIO_GITHUB_API_URL and SYMBIO_AZURE_DEVOPS_URL). Only what Symbio and the tests use: pull
// requests and their checks, issues and work items. Tests change `state` to move things along.
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeCheck {
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "cancelled";
  /** Its log (a GitHub Actions job, or an Azure Pipelines build's failing step). */
  log?: string;
}

export interface FakeForge {
  github: string;
  azure: string;
  state: {
    /** Pull requests by number: the latest commit and whether it was merged. */
    pulls: Map<number, { title: string; body: string; head: string; merged: boolean; closed: boolean }>;
    /** The checks on each commit. */
    checks: Map<string, FakeCheck[]>;
    /** GitHub issues, by number. */
    issues: Map<number, { title: string; body: string; comments: string[]; pull?: boolean }>;
    /** Azure DevOps work items, by id. */
    workItems: Map<number, { title: string; description: string; state: string; comments: string[] }>;
    /** Every request, "METHOD /path". */
    requests: string[];
  };
  close(): void;
}

export async function fakeForge(): Promise<FakeForge> {
  const state: FakeForge["state"] = { pulls: new Map(), checks: new Map(), issues: new Map(), workItems: new Map(), requests: [] };
  let nextPull = 7;
  let jobIds = 100;
  const jobs = new Map<number, string>();

  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname;
    state.requests.push(`${req.method} ${p}`);
    const json = (data: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const text = (data: string) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(data);
    };
    let m: RegExpExecArray | null;

    // ---- GitHub (under /gh)
    if (req.method === "POST" && (m = /^\/gh\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(p))) {
      const number = nextPull++;
      state.pulls.set(number, { title: body.title, body: body.body ?? "", head: "sha-1", merged: false, closed: false });
      return json({ number, title: body.title, html_url: `https://github.com/${m[1]}/${m[2]}/pull/${number}`, head: { sha: "sha-1", ref: body.head } }, 201);
    }
    if ((m = /^\/gh\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(p))) {
      const pr = state.pulls.get(Number(m[1]));
      if (!pr) return json({ message: "Not Found" }, 404);
      return json({ number: Number(m[1]), title: pr.title, state: pr.merged || pr.closed ? "closed" : "open", merged: pr.merged, head: { sha: pr.head } });
    }
    if ((m = /^\/gh\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/check-runs$/.exec(p))) {
      const runs = (state.checks.get(m[1]) ?? []).map((c) => {
        const id = jobIds++;
        if (c.log) jobs.set(id, c.log);
        return { id, name: c.name, status: c.status, conclusion: c.conclusion ?? null, html_url: `https://github.com/run/${id}`, app: { slug: "github-actions" }, output: {} };
      });
      return json({ total_count: runs.length, check_runs: runs });
    }
    if (/^\/gh\/repos\/[^/]+\/[^/]+\/commits\/[^/]+\/status$/.test(p)) return json({ state: "pending", statuses: [] });
    if ((m = /^\/gh\/repos\/[^/]+\/[^/]+\/actions\/jobs\/(\d+)\/logs$/.exec(p))) {
      return text(jobs.get(Number(m[1])) ?? "");
    }
    if ((m = /^\/gh\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(p))) {
      const issue = state.issues.get(Number(m[1]));
      if (req.method === "POST") {
        issue?.comments.push(body.body);
        return json({ id: 1, body: body.body }, 201);
      }
      return json((issue?.comments ?? []).map((c, i) => ({ id: i + 1, body: c, user: { login: "someone" }, created_at: "2026-12-01T10:00:00Z" })));
    }
    if ((m = /^\/gh\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(p))) {
      const issue = state.issues.get(Number(m[1]));
      if (!issue) return json({ message: "Not Found" }, 404);
      return json({ number: Number(m[1]), title: issue.title, body: issue.body, state: "open", comments: issue.comments.length, html_url: `https://github.com/acme/site/issues/${m[1]}`, user: { login: "someone" } });
    }
    if (/^\/gh\/repos\/[^/]+\/[^/]+\/issues$/.test(p)) {
      return json(
        [...state.issues].map(([n, i]) => ({ number: n, title: i.title, state: "open", html_url: `https://github.com/acme/site/issues/${n}`, ...(i.pull ? { pull_request: {} } : {}), updated_at: "2026-12-01T10:00:00Z" })),
      );
    }
    if (p === "/gh/user") return json({ login: "tester" });

    // ---- Azure DevOps (under /az/<organization>)
    if (req.method === "POST" && (m = /^\/az\/[^/]+\/([^/]+)\/_apis\/git\/repositories\/([^/]+)\/pullrequests$/i.exec(p))) {
      const number = nextPull++;
      state.pulls.set(number, { title: body.title, body: body.description ?? "", head: "sha-1", merged: false, closed: false });
      return json(
        {
          pullRequestId: number,
          title: body.title,
          status: "active",
          lastMergeSourceCommit: { commitId: "sha-1" },
          repository: { id: "repo-id-1", name: m[2], webUrl: `https://dev.azure.com/acme/${m[1]}/_git/${m[2]}`, project: { name: decodeURIComponent(m[1]) } },
        },
        201,
      );
    }
    if ((m = /^\/az\/[^/]+\/[^/]+\/_apis\/git\/repositories\/[^/]+\/pullrequests\/(\d+)$/i.exec(p))) {
      const pr = state.pulls.get(Number(m[1]));
      if (!pr) return json({ message: "Not Found" }, 404);
      return json({ pullRequestId: Number(m[1]), status: pr.merged ? "completed" : pr.closed ? "abandoned" : "active", lastMergeSourceCommit: { commitId: pr.head } });
    }
    if (/^\/az\/[^/]+\/[^/]+\/_apis\/git\/repositories\/[^/]+\/pullRequests\/\d+\/statuses$/i.test(p)) return json({ value: [] });
    if (/^\/az\/[^/]+\/[^/]+\/_apis\/build\/builds$/i.test(p)) {
      const pr = state.pulls.get(Number(/refs\/pull\/(\d+)\/merge/.exec(url.searchParams.get("branchName") ?? "")?.[1]));
      const builds = (pr ? (state.checks.get(pr.head) ?? []) : []).map((c, i) => {
        const id = jobIds++;
        if (c.log) jobs.set(id, c.log);
        return {
          id,
          definition: { name: c.name },
          status: c.status === "completed" ? "completed" : "inProgress",
          result: c.conclusion === "success" ? "succeeded" : c.conclusion === "failure" ? "failed" : c.conclusion === "cancelled" ? "canceled" : undefined,
          triggerInfo: { "pr.sourceSha": pr!.head },
          _links: { web: { href: `https://dev.azure.com/acme/_build/results?buildId=${id}` } },
          queueTime: new Date(Date.now() - i).toISOString(),
        };
      });
      return json({ count: builds.length, value: builds });
    }
    if ((m = /^\/az\/[^/]+\/[^/]+\/_apis\/build\/builds\/(\d+)\/timeline$/i.exec(p))) {
      return json({ records: [{ type: "Task", name: "Run tests", result: "failed", log: { id: 3 } }] });
    }
    if ((m = /^\/az\/[^/]+\/[^/]+\/_apis\/build\/builds\/(\d+)\/logs\/\d+$/i.exec(p))) return text(jobs.get(Number(m[1])) ?? "");
    if ((m = /^\/az\/[^/]+\/[^/]+\/_apis\/wit\/workitems\/(\d+)\/comments$/i.exec(p))) {
      const item = state.workItems.get(Number(m[1]));
      if (req.method === "POST") {
        item?.comments.push(body.text);
        return json({ id: 1, text: body.text });
      }
      return json({ comments: (item?.comments ?? []).map((c, i) => ({ id: i + 1, text: c, createdBy: { displayName: "Someone" }, createdDate: "2026-12-01T10:00:00Z" })) });
    }
    if ((m = /^\/az\/[^/]+\/[^/]+\/_apis\/wit\/workitems\/(\d+)$/i.exec(p))) {
      const item = state.workItems.get(Number(m[1]));
      if (!item) return json({ message: "Not Found" }, 404);
      return json({
        id: Number(m[1]),
        fields: { "System.Title": item.title, "System.Description": item.description, "System.State": item.state, "System.WorkItemType": "User Story" },
        _links: { html: { href: `https://dev.azure.com/acme/Shop/_workitems/edit/${m[1]}` } },
      });
    }
    if (req.method === "POST" && /^\/az\/[^/]+\/[^/]+\/_apis\/wit\/wiql$/i.test(p)) {
      return json({ workItems: [...state.workItems.keys()].map((id) => ({ id })) });
    }
    if (/^\/az\/[^/]+\/[^/]+\/_apis\/wit\/workitems$/i.test(p)) {
      const ids = (url.searchParams.get("ids") ?? "").split(",").map(Number);
      return json({
        value: ids
          .filter((id) => state.workItems.has(id))
          .map((id) => ({ id, fields: { "System.Title": state.workItems.get(id)!.title, "System.State": state.workItems.get(id)!.state, "System.WorkItemType": "User Story" } })),
      });
    }
    json({ message: `Not handled by the stand-in: ${req.method} ${p}` }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { github: `http://127.0.0.1:${port}/gh`, azure: `http://127.0.0.1:${port}/az`, state, close: () => server.close() };
}
