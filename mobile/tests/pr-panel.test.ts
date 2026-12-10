import assert from "node:assert/strict";
import test from "node:test";
import { PullRequests } from "../link-host/prs.mjs";
import { pullRequestUrl } from "../link-host/pr-url.mjs";
import { draftPulls, pullReference } from "../src/link/pr-reference";
import { authorize, defaultTeam } from "../link-host/team.mjs";
import { demoGitHub } from "../link-host/mock-prs.mjs";

const url = "https://github.com/example/botkins/pull/42";
const pr = { url };
const file = { url, path: "README.md" };
const host = (runGitHub = demoGitHub) => new PullRequests({ backend: { runGitHub }, searchPath: [] });

test("only GitHub pull request permalinks resolve to a PR", () => {
  for (const suffix of ["", "/", "/files", "/commits/", "#issuecomment-2", "/files#diff-abc"])
    assert.deepEqual(pullRequestUrl(url + suffix), { url, repository: "example/botkins", number: 42 });
  for (const other of [url + "/merge", url.replace("pull", "issues"), url.replace("42", "0"), url.replace("42", "-1"),
    url.replace("github.com", "github.com.evil.test"), url.replace("https:", "http:"), url.replace("github.com", "me@github.com"), url.replace("botkins", "..")])
    assert.equal(pullRequestUrl(other), null, other);
});

test("picker Markdown and the draft chip retain titles with brackets and backslashes", () => {
  const title = String.raw`Fix [paths] on C:\work`;
  const token = pullReference({ number: 42, state: "open", draft: false, url, title });
  assert.deepEqual(draftPulls("Review " + token), [{ url, label: "#42 " + title }]);
  assert.deepEqual(draftPulls(token.replace("github.com/", "other.test/")), []);
});

test("the demo detail and patch travel through the gh parser, concurrent detail reads share one pair of calls", async () => {
  const calls: string[][] = [];
  const prs = host(async (args: string[]) => { calls.push(args); return demoGitHub(args); });
  const [a, b] = await Promise.all([prs.panel(pr), prs.panel({ url: url + "/files" })]);
  assert.deepEqual(a, b);
  // The detail and its timeline are read side by side, each under its own output limit.
  assert.equal(calls.length, 2);
  for (const call of calls) assert.deepEqual(call.slice(0, 6), ["pr", "view", "42", "--repo", "github.com/example/botkins", "--json"]);
  assert.match(calls[0][6], /^number,title,url,state,isDraft,author,headRefName,baseRefName,updatedAt,body,createdAt,statusCheckRollup,reviewDecision,files,/);
  assert.equal(calls[1][6], "comments,reviews,commits");
  // The "pr-panel-v1" fields are as they were, so an older phone reads the same answer.
  const { number, title, draft, state, author, base, head, repository, body, createdAt, updatedAt, summary, review } = a.pull;
  assert.deepEqual({ number, title, draft, state, url: a.pull.url, author, base, head, repository, body, createdAt, updatedAt, summary, review }, {
    number: 42, title: "Share one in-flight token renewal per server", draft: false, state: "open", url, author: "mira-bot", base: "main",
    head: "share-token-renewal", repository: "example/botkins", body: a.pull.body, createdAt: "2026-11-20T12:00:00Z", updatedAt: "2026-11-21T13:00:00Z",
    summary: "Passing", review: "approved" });
  assert.match(body, /\*\*/);
  assert.deepEqual(a.pull.checks.map((check: { name: string; result: string }) => [check.name, check.result]), [["Unit tests", "success"], ["Lint", "success"], ["Build", "success"]]);
  assert.ok(a.pull.files.some((f: { path: string }) => f.path === "src/auth/token.ts"));
  assert.match((await prs.panel({ url, path: "src/auth/token.ts" }, true)).text, /\+export async function token\(server: string, force = false\)/);
  assert.equal((await prs.panel({ url, path: "other" }, true)).available, false);
});

test("the demo computer shows every state: open, draft, merged, closed, conflicting; checks passing, failing and running; reviews", async () => {
  const prs = host();
  const read = async (n: number) => (await prs.panel({ url: "https://github.com/example/botkins/pull/" + n })).pull;
  const [open, draft, conflicting, merged, closed] = await Promise.all([42, 41, 43, 39, 37].map(read));
  assert.deepEqual([open.state, open.draft, open.mergeable, open.summary, open.review], ["open", false, "mergeable", "Passing", "approved"]);
  assert.deepEqual([draft.draft, draft.summary, draft.review, draft.reviewers], [true, "Pending", "review required", ["lee", "Design"]]);
  assert.deepEqual([conflicting.mergeable, conflicting.mergeState, conflicting.summary, conflicting.review], ["conflicting", "dirty", "Failing", "changes requested"]);
  assert.ok(conflicting.checks.some((check: { result: string; url?: string }) => check.result === "action required" && /\/actions\/runs\/\d+$/.test(check.url ?? "")));
  assert.deepEqual([merged.state, typeof merged.mergedAt], ["merged", "string"]);
  assert.deepEqual([closed.state, closed.checks.length, typeof closed.closedAt], ["closed", 0, "string"]);
  assert.deepEqual(new Set(open.timeline.map((event: { kind: string }) => event.kind)), new Set(["comment", "review", "commit"]));
  const big = await prs.panel({ url, path: "src/data/fixtures.ts" }, true);
  assert.ok(big.available && big.text.split("\n").length > 2000, "a long patch to scroll");
});

test("gh's extra fields map to the contract's, bounded and in plain words", async () => {
  const core = {
    number: 7, title: "T", url: "https://github.com/o/r/pull/7", state: "OPEN", isDraft: false, author: { login: "a" }, headRefName: "h", baseRefName: "main",
    updatedAt: "2026-12-01T00:00:00Z", createdAt: "2026-11-30T00:00:00Z", body: "", reviewDecision: "CHANGES_REQUESTED", files: [],
    additions: 1200, deletions: 30, changedFiles: 140, mergeable: "CONFLICTING", mergeStateStatus: "HAS_HOOKS", mergedAt: null, closedAt: null,
    labels: [{ name: "bug", color: "D73A4A", description: "x" }, { name: "odd", color: "red" }, { name: "" }],
    reviewRequests: [{ login: "lee" }, { name: "Design", slug: "design" }, { slug: "ops" }, {}],
    statusCheckRollup: [
      { __typename: "CheckRun", name: "Unit", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://github.com/o/r/actions/runs/1/job/2", startedAt: "2026-12-01T00:00:00Z", completedAt: "2026-12-01T00:02:00Z", workflowName: "CI" },
      { __typename: "StatusContext", context: "deploy", state: "PENDING", targetUrl: "http://insecure.example/x", startedAt: "0001-01-01T00:00:00Z" },
    ],
  };
  const events = {
    comments: [{ author: { login: "lee" }, body: "x".repeat(5000), createdAt: "2026-12-01T03:00:00Z", url: "https://github.com/o/r/pull/7#issuecomment-1" }],
    reviews: [
      { author: { login: "lee" }, body: "Please fix", state: "CHANGES_REQUESTED", submittedAt: "2026-12-01T02:00:00Z" },
      { author: { login: "me" }, body: "draft", state: "PENDING", submittedAt: null },
    ],
    commits: [{ oid: "abc123", messageHeadline: "First", committedDate: "2026-12-01T01:00:00Z", authors: [{ login: "a", name: "A" }] }],
  };
  const gh = (timeline: unknown) => async (args: string[]) => {
    if (args.at(-1) === "comments,reviews,commits") { if (timeline instanceof Error) throw timeline; return JSON.stringify(timeline); }
    return JSON.stringify(core);
  };
  const { pull } = await host(gh(events)).panel({ url: core.url });
  assert.deepEqual([pull.additions, pull.deletions, pull.changedFiles, pull.mergeable, pull.mergeState], [1200, 30, 140, "conflicting", "has hooks"]);
  assert.equal("mergedAt" in pull, false, "a null time is left out");
  assert.deepEqual(pull.labels, [{ name: "bug", color: "d73a4a" }, { name: "odd" }]);
  assert.deepEqual(pull.reviewers, ["lee", "Design", "ops"]);
  assert.deepEqual(pull.checks, [
    { name: "Unit", result: "success", url: "https://github.com/o/r/actions/runs/1/job/2", startedAt: "2026-12-01T00:00:00Z", completedAt: "2026-12-01T00:02:00Z", workflow: "CI" },
    { name: "deploy", result: "pending" },
  ]);
  assert.deepEqual(pull.timeline.map((event: { kind: string }) => event.kind), ["commit", "review", "comment"]);
  assert.deepEqual(pull.timeline[0], { kind: "commit", author: "a", at: "2026-12-01T01:00:00Z", title: "First", sha: "abc123" });
  assert.deepEqual(pull.timeline[1], { kind: "review", author: "lee", at: "2026-12-01T02:00:00Z", body: "Please fix", state: "changes requested" });
  assert.equal(pull.timeline[2].body.length, 4000);
  assert.equal(pull.timelineNote, undefined);

  const many = { comments: Array.from({ length: 200 }, (_, i) => ({ author: { login: "x" }, body: String(i), createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() })), reviews: [], commits: [] };
  const cut = (await host(gh(many)).panel({ url: core.url })).pull;
  assert.equal(cut.timeline.length, 150);
  assert.equal(cut.timeline[0].body, "50", "the newest are kept");
  assert.equal(cut.timelineNote, "Showing the newest 150 of 200 events.");

  for (const [error, note] of [[Object.assign(new Error(), { kind: "output" }), "The timeline is too long to show here."], [Object.assign(new Error(), { kind: "exit", detail: "secret words" }), "The timeline couldn't be read."]] as const) {
    const answer = await host(gh(error)).panel({ url: core.url });
    assert.equal(answer.available, true, "the pull request still opens");
    assert.equal(answer.pull.timeline, undefined);
    assert.equal(answer.pull.timelineNote, note);
  }
});

test("check runs and legacy contexts contribute to the overall result", async () => {
  const raw = JSON.parse(await demoGitHub(["pr", "view", "42"]));
  for (const [summary, contexts] of Object.entries({
    "No checks": [], Pending: [{ status: "IN_PROGRESS" }, { state: "SUCCESS" }],
    Failing: [{ status: "QUEUED" }, { context: "build", state: "ERROR" }],
    Neutral: [{ conclusion: "SKIPPED" }], Passing: [{ state: "SUCCESS" }],
  })) {
    const answer = await host(async () => JSON.stringify({ ...raw, statusCheckRollup: contexts })).panel(pr);
    assert.equal(answer.pull.summary, summary);
    if (summary === "Failing") assert.deepEqual(answer.pull.checks[1], { name: "build", result: "error" });
  }
});

test("oversize diffs and tool failures have bounded, actionable answers", async () => {
  for (const patch of ["+".repeat(128 * 1024 + 1), "+a\n".repeat(3000)])
    assert.match((await host(async () => JSON.stringify([[{ filename: file.path, patch }]])).panel(file, true)).reason, /too large/);
  for (const [kind, detail, reason] of [
    ["output", "", /too large/], ["missing", "", /Install/], ["timeout", "", /too long/],
    ["exit", "HTTP 403 private detail", /access/], ["exit", "HTTP 401 private detail", /Sign in/],
  ] as const) {
    const result = await host(async () => { throw { kind, detail }; }).panel(file, true);
    assert.match(result.reason, reason);
    assert.doesNotMatch(result.reason, /private detail/);
  }
});

test("PR panel reads require the same owner credential as PR search", () => {
  const team = defaultTeam();
  for (const method of ["link.pullRequest", "link.pullRequestDiff"]) {
    assert.equal(authorize({ kind: "owner" }, team, method), "");
    assert.equal(authorize({ kind: "member", groupId: team.groups[0].id }, team, method), "Only the owner can do that.");
  }
});
