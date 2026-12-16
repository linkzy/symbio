import assert from "node:assert/strict";
import { test } from "node:test";
import { htmlText, issueBrief, parseIssueRef, remoteRepo } from "../src/server/issues.js";

test("issue references: GitHub links and owner/name#12, Azure DevOps work item links", () => {
  assert.deepEqual(parseIssueRef("https://github.com/acme/site/issues/12"), { provider: "github", repo: "acme/site", number: 12 });
  assert.deepEqual(parseIssueRef(" acme/site#3 "), { provider: "github", repo: "acme/site", number: 3 });
  assert.deepEqual(parseIssueRef("https://dev.azure.com/acme/My%20Shop/_workitems/edit/55"), { provider: "azure", organization: "acme", project: "My Shop", number: 55 });
  assert.deepEqual(parseIssueRef("https://acme.visualstudio.com/Shop/_workitems/edit/7"), { provider: "azure", organization: "acme", project: "Shop", number: 7 });
  assert.equal(parseIssueRef("fix the bug"), null);
  assert.equal(parseIssueRef("https://example.com/acme/site/issues/12"), null);
});

test("remotes: GitHub over HTTPS and SSH, Azure DevOps over HTTPS and SSH", () => {
  assert.deepEqual(remoteRepo("https://github.com/acme/site.git"), { provider: "github", repo: "acme/site" });
  assert.deepEqual(remoteRepo("git@github.com:acme/site.git"), { provider: "github", repo: "acme/site" });
  assert.deepEqual(remoteRepo("https://acme@dev.azure.com/acme/Shop/_git/web"), { provider: "azure", organization: "acme", project: "Shop" });
  assert.deepEqual(remoteRepo("git@ssh.dev.azure.com:v3/acme/Shop/web"), { provider: "azure", organization: "acme", project: "Shop" });
  assert.equal(remoteRepo("https://gitlab.com/acme/site.git"), null);
});

test("the brief: the issue, its comments, and how the pull request closes it", () => {
  const brief = issueBrief(
    { provider: "github", connectionId: "c", repo: "acme/site", number: 12, url: "https://github.com/acme/site/issues/12", title: "Dark mode", body: "Add it.", state: "open", comments: [{ by: "ana", at: "2026-12-01T10:00:00Z", text: "Also the menu." }] },
    "Start with the header.",
  );
  assert.match(brief, /^Start with the header\.\n\nWork from this issue: acme\/site#12 \(https:\/\/github\.com\/acme\/site\/issues\/12\)/);
  assert.match(brief, /# Dark mode/);
  assert.match(brief, /- ana \(2026-12-01\): Also the menu\./);
  assert.match(brief, /"Closes acme\/site#12"/);
  const work = issueBrief({ provider: "azure", connectionId: "c", repo: "Shop", number: 55, url: "u", title: "Cart", body: "", state: "New", type: "Bug", comments: [] }, "");
  assert.match(work, /^Work from this bug: work item 55/);
  assert.match(work, /workItemRefs/);
  assert.equal(htmlText("<div>One<br>two</div><ul><li>a &amp; b</li></ul>"), "One\ntwo\n- a & b");
});
