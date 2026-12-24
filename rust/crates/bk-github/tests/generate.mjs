// Writes tests/golden/*.json.gz: what the JavaScript GitHub modules answer for a few hundred inputs.
// The Rust test `golden.rs` asks bk-github the same questions and compares the answers (text for text, field order included).
//
//   /opt/homebrew/opt/node@24/bin/node rust/crates/bk-github/tests/generate.mjs
//
// A case is [name, args, answer]: the answer is {v: value} or {e: message} for a refusal, and {} for `undefined`.
// A function that changes the state it is given (`state` is its first argument) also answers {s: state after}.
// Nothing here touches the network, the keychain, or any file but its own output.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../../../../desktop/desktop");
const load = (name) => import(join(desktop, name));
const agent = await load("github-agent.mjs");
const github = await load("workflow-github.mjs");
const events = await load("workflow-github-events.mjs");
const ledger = await load("workflow-github-ledger.mjs");
const output = await load("workflow-github-output.mjs");
const { Workflows } = await load("workflows.mjs");

// The clock stands still, so that every answer that has a time in it can be compared.
const NOW = 1_800_000_000_000;
const realNow = Date.now;
Date.now = () => NOW;

const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const files = {};
let total = 0;
const skipped = [];

function put(file, key, entry) {
  ((files[file] ??= {})[key] ??= []).push(entry);
  total += 1;
}

/** Records `fn(...args)` for every case `[name, ...args]`; with `stateful`, the first argument is a state that `fn` changes. */
function record(file, key, fn, cases, { stateful = false } = {}) {
  for (const [name, ...args] of cases) {
    const entry = [name, copy(args)];
    const given = copy(args);
    try {
      let value = fn(...given);
      if (value instanceof Map || value instanceof Set) value = [...value];
      entry.push(value === undefined ? {} : { v: copy(value) });
      if (stateful) entry[2].s = copy(given[0]);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) {
        skipped.push(`${key}: ${name}: ${error.message}`);
        continue;
      }
      entry.push({ e: String(error?.message ?? error) });
    }
    put(file, key, entry);
  }
}

async function recordAsync(file, key, fn, cases) {
  for (const [name, ...args] of cases) {
    const entry = [name, copy(args)];
    try {
      const value = await fn(...copy(args));
      entry.push(value === undefined ? {} : { v: copy(value) });
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) {
        skipped.push(`${key}: ${name}: ${error.message}`);
        continue;
      }
      entry.push({ e: String(error?.message ?? error) });
    }
    put(file, key, entry);
  }
}

const wrong = [null, 0, 1.5, true, "", [], {}, ["a"], "text"];
const named = (prefix) => wrong.map((v, i) => [`${prefix} wrong ${i}`, v]);

// ═══════════════════════════════ workflow-github.mjs (handles, `gh` output) ═══════════════════════════════

record("mention", "parseMentionHandles", github.parseMentionHandles, [
  ["default", undefined],
  ["empty", ""],
  ["one", "@botkins-agent"],
  ["bare", "botkins-agent"],
  ["many", "@a, @b ,c;d e"],
  ["case", "@Botkins-Agent, @BOTKINS-AGENT"],
  ["bad chars", "@a$b, @-x, @x-, @ok_name, @1"],
  ["double at", "@@twice"],
  ["fallback", "", ""],
  ["fallback text", "", "@other"],
  ["long", `@${"x".repeat(80)}, @${"y".repeat(39)}`],
  ["unicode", "@éa, @日本"],
  ["array", ["@a", "@b"]],
  ["list of ten", Array.from({ length: 12 }, (_, i) => `@user${i}`).join(",")],
  ...named("parse"),
]);

const mentionTexts = [
  "@botkins-agent hi", "hey @botkins-agent", "x@botkins-agent y", "@botkins-agent.", "@botkins-agent-two", "@botkins-agents", "(@botkins-agent)", "@Botkins-Agent",
  "email a@botkins-agent.com", "@botkins-agent\nnext line", "`@botkins-agent`", "see @botkins-agent/x", "@botkins-agent_x", "no mention", "", "@a @b",
  "@botkins-agent.example", "@botkins-agent.Example", "@botkins-agent, ok", "@botkins-agent: ok", "-@botkins-agent", "_@botkins-agent", ".@botkins-agent",
];
record("mention", "findMentionInText", github.findMentionInText, [
  ...mentionTexts.map((text, i) => [`text ${i}`, text, ["@botkins-agent"]]),
  ["two handles", "ping @carol please", ["@botkins-agent", "@carol"]],
  ["no handles", "@botkins-agent", []],
  ["empty handle", "@botkins-agent", [""]],
  ["handle without at", "@botkins-agent", ["botkins-agent"]],
  ["null text", null, ["@a"]],
  ["number text", 12, ["@a"]],
  ["handles not a list", "@a", "@a"],
]);

const authOutputs = [
  "github.com\n  ✓ Logged in to github.com account octocat (keyring)\n  - Active account: true\n  - Git operations protocol: https\n  - Token: gho_************\n  - Token scopes: 'gist', 'read:org', 'repo'\n",
  "github.com\n  ✓ Logged in to github.com as octocat (/home/x/.config/gh/hosts.yml)\n",
  "You are not logged into any GitHub hosts. To log in, run: gh auth login\n",
  "github.com\n  X Failed to log in to github.com account octocat (keyring)\n  - The token in keyring is invalid.\n",
  "", "random text", "✓ Logged in to enterprise.example.com account bob (keyring)\n",
  "github.com\n  ✓ Logged in to github.com account the-user_1 (keyring)\ngithub.example.com\n  ✓ Logged in to github.example.com account other (keyring)\n",
];
record("mention", "parseGhAuthStatus", github.parseGhAuthStatus, [...authOutputs.map((text, i) => [`output ${i}`, text]), ...named("auth")]);

const deviceOutputs = [
  "! First copy your one-time code: ABCD-1234\nPress Enter to open github.com/login/device in your browser...",
  "First copy your one-time code: abcd-1234",
  "! First copy your one-time code: AB12-CD34\n- Press Enter to open https://github.com/login/device in your browser",
  "nothing useful", "", "code: ABCD-1234 at https://github.com/login/device", "ABCD-12345 and ABCD-1234",
  "! First copy your one-time code: ABCD-1234\n✓ Authentication complete.",
];
record("mention", "parseGhDeviceOutput", github.parseGhDeviceOutput, [...deviceOutputs.map((text, i) => [`output ${i}`, text]), ...named("device")]);

// ═══════════════════════════════ workflow-github-events.mjs ═══════════════════════════════

const repoConfigs = [
  ["none", undefined], ["empty", {}], ["repo", { repo: "acme/app" }], ["repos", { repos: ["acme/app", "Acme/Other"] }], ["both", { repo: "acme/app", repos: ["acme/other"] }],
  ["duplicates", { repos: ["acme/app", "ACME/APP", " acme/app "] }], ["bad", { repos: ["nope", "a/b/c", "", 5, null, "ok/ok"] }], ["string repos", { repos: "acme/app, acme/other" }],
  ["dots", { repos: ["a.b/c-d_e", "-a/b", "a/b.git"] }], ["many", { repos: Array.from({ length: 105 }, (_, i) => `acme/app${i}`) }], ["repo only bad", { repo: "bad" }],
  ["repo list string lines", { repos: "acme/a\nacme/b" }], ["non-object", "acme/app"], ["array", ["acme/app"]], ["null", null],
];
record("events", "normalizeGithubRepos", events.normalizeGithubRepos, repoConfigs);

const eventNames = ["mention", "Mention", "pr_opened", "pr.opened", "issue_comment", "comment", "pr_review", "ci_status", "user_mentioned", "bot_mentioned", "issue.labeled", "assigned", "PR.Merged", "pr.merged", "unknown", "", " pr.opened ", "pr.reviewSubmitted", "pr.checksFailed", "issue.opened", "issue.closed", "pr.reviewRequested", "push", "pr_merged", "issue_opened", "issue_closed", "issue_labeled", "pr_review_requested"];
record("events", "mapGithubEventName", events.mapGithubEventName, [...eventNames.map((n) => [n || "empty", n]), ...named("map")]);
record("events", "normalizeGithubEvents", events.normalizeGithubEvents, [
  ["undefined", undefined], ["empty", []], ["all", eventNames], ["one", ["mention"]], ["legacy", ["pr_opened", "issue_comment"]], ["mixed", ["pr_opened", "comment", "bogus"]],
  ["string", "mention, pr.opened"], ["dups", ["mention", "Mention", "mention"]], ["unknown only", ["bogus"]], ["blank", ["", " "]], ...named("events"),
]);
const labelInputs = [
  undefined, "", "a, b", "a,b,,c", ["a", "B", "a"], [{ name: "bug" }, { name: "Bug" }, "x"], "Bug,bug", ["  spaced  "], Array.from({ length: 60 }, (_, i) => `label${i}`), [null, 1, "ok"], { name: "x" }, "a\nb", ["x".repeat(100)],
];
record("events", "normalizeLabelList", events.normalizeLabelList, labelInputs.map((v, i) => [`labels ${i}`, v]));
record("events", "normalizeAssigneeList", events.normalizeAssigneeList, [
  ...labelInputs.map((v, i) => [`assignees ${i}`, v]), ["at", "@alice, @Bob"], ["objects", [{ login: "Alice" }, { login: "alice" }, { name: "n" }]], ["bot", ["dependabot[bot]"]],
]);

const triggerConfigs = [
  ["empty", {}], ["undefined", undefined], ["mention", { repos: ["acme/app"], events: ["mention"] }], ["legacy events", { repo: "acme/app", events: ["pr_opened", "ci_status"] }],
  ["legacy only", { repo: "acme/app" }], ["handles", { repos: ["a/b"], mentionHandle: "@Botkins-Bot", mentionHandles: ["@x", "@y"] }], ["old bot", { repos: ["a/b"], mentionHandle: "@botkins-bot, @botkins-bot-two" }],
  ["poll", { repos: ["a/b"], pollMinutes: 0 }], ["poll string", { repos: ["a/b"], pollMinutes: "15" }], ["poll huge", { repos: ["a/b"], pollMinutes: 99999 }], ["poll neg", { repos: ["a/b"], pollMinutes: -3 }], ["poll frac", { repos: ["a/b"], pollMinutes: 2.5 }],
  ["filters", { repos: ["a/b"], notBot: false, firstTime: true, titleContains: " Release ", baseBranch: " main ", branch: "feat", author: "Alice", labels: ["Bug", "bug", "x"] }],
  ["filters list", { repos: ["a/b"], filters: ["title", "branch"], titleContains: "x", baseBranch: "main" }],
  ["fire initial", { repos: ["a/b"], fireInitial: 1 }], ["extra keys", { repos: ["a/b"], foo: 1, bar: { x: 1 } }], ["wrong", "text"], ["null", null], ["list", []],
  ["assignees", { repos: ["a/b"], assignees: ["@Alice"], reviewers: ["bob"] }],
];
record("events", "normalizeGithubTriggerConfig", events.normalizeGithubTriggerConfig, triggerConfigs.map(([n, c]) => [n, c]));
record("events", "isGithubBotActor", events.isGithubBotActor, [
  ["login", "dependabot[bot]"], ["user", { login: "x[bot]" }], ["type", { login: "x", type: "Bot" }], ["human", { login: "alice", type: "User" }], ["explicit", "alice", "Bot"], ["botkins", "botkins-agent"],
  ["empty", ""], ["upper", "X[BOT]"], ["null", null], ["github-actions", "github-actions[bot]"], ["github-actions plain", "github-actions"], ["app", { login: "x", type: "Organization" }], ["number", 4], ["object no login", {}],
]);

const base = { event: "pr.opened", repository: "acme/app", number: 7, title: "Release notes", author: "alice", sender: "alice", base_branch: "main", head_branch: "feature/x", pull_request: true, item_type: "pr", labels: ["bug"], author_association: "FIRST_TIME_CONTRIBUTOR" };
const filterCases = [];
const withConfig = (name, config, event = base, meta = {}) => filterCases.push([name, config, event, meta]);
withConfig("no config", {});
withConfig("repo ok", { repos: ["acme/app"] });
withConfig("repo case", { repos: ["ACME/App"] });
withConfig("repo other", { repos: ["acme/other"] });
withConfig("repo none in event", { repos: ["acme/app"] }, { ...base, repository: "" });
withConfig("event ok", { repos: ["acme/app"], events: ["pr.opened"] });
withConfig("event mismatch", { repos: ["acme/app"], events: ["issue.opened"] });
withConfig("event legacy", { repos: ["acme/app"], events: ["pr_opened"] });
withConfig("event legacy no match", { repos: ["acme/app"], events: ["issue_comment"] });
withConfig("notBot sender", {}, base, { sender: "x[bot]" });
withConfig("notBot author", {}, base, { author: { login: "y", type: "Bot" } });
withConfig("notBot payload sender", {}, { ...base, sender: "z[bot]" });
withConfig("notBot off", { notBot: false }, base, { sender: "x[bot]" });
withConfig("notBot sender type", {}, base, { sender: "x", senderType: "Bot" });
withConfig("firstTime pass", { firstTime: true });
withConfig("firstTime FIRST_TIMER", { firstTime: true }, { ...base, author_association: "first_timer" });
withConfig("firstTime fail", { firstTime: true }, { ...base, author_association: "MEMBER" });
withConfig("firstTime none", { firstTime: true }, { ...base, author_association: undefined });
withConfig("labels pass", { labels: ["bug"] });
withConfig("labels case", { labels: ["BUG"] }, { ...base, labels: ["Bug"] });
withConfig("labels fail", { labels: ["docs"] });
withConfig("labels labeled", { labels: ["bug"] }, { ...base, event: "issue.labeled", added_label: "Bug" });
withConfig("labels labeled fail", { labels: ["bug"] }, { ...base, event: "issue.labeled", added_label: "docs" });
withConfig("labels labeled none", { labels: ["bug"] }, { ...base, event: "issue.labeled" });
withConfig("labels string labels", { labels: ["bug"] }, { ...base, labels: "bug, x" });
withConfig("labels objects", { labels: ["bug"] }, { ...base, labels: [{ name: "bug" }] });
withConfig("title pass", { titleContains: "release" });
withConfig("title fail", { titleContains: "hotfix" });
withConfig("title text", { titleText: "notes" });
withConfig("title listed filters", { filters: ["title"], titleContains: "hotfix" });
withConfig("title unlisted filters", { filters: ["branch"], titleContains: "hotfix" });
withConfig("title unlisted filters but set", { filters: ["branch"], titleContains: "hotfix", baseBranch: "main" });
withConfig("title empty title", { titleContains: "x" }, { ...base, title: "" });
withConfig("base pass", { baseBranch: "main" });
withConfig("base fail", { baseBranch: "develop" });
withConfig("base issue", { baseBranch: "develop" }, { ...base, event: "issue.opened", pull_request: false, item_type: "issue", base_branch: "" });
withConfig("base pr by name", { baseBranch: "develop" }, { ...base, pull_request: false });
withConfig("branch pass", { branch: "feature" });
withConfig("branch case", { branch: "FEATURE" });
withConfig("branch fail", { branch: "hotfix" });
withConfig("branch issue", { branch: "hotfix" }, { ...base, pull_request: false, item_type: "issue" });
withConfig("branch item type", { branch: "hotfix" }, { ...base, pull_request: false, item_type: "pr" });
withConfig("branch fallback", { branch: "xyz" }, { ...base, head_branch: "", branch: "xyz-1" });
withConfig("author pass", { author: "ALICE" });
withConfig("author fail", { author: "bob" });
withConfig("author none", { author: "bob" }, { ...base, author: undefined });
withConfig("legacy repo", { repo: "acme/app" });
withConfig("legacy repo fail", { repo: "acme/other" });
withConfig("wrong config", "x");
withConfig("null config", null);
withConfig("wrong event", {}, null);
withConfig("string event", {}, "text");
withConfig("everything", { repos: ["acme/app"], events: ["pr.opened"], firstTime: true, labels: ["bug"], titleContains: "release", baseBranch: "main", branch: "feature", author: "alice" });
record("events", "evaluateGithubTriggerFilters", events.evaluateGithubTriggerFilters, filterCases);

const items = [
  ["pr", { number: 7, title: "Fix", body: "text", url: "https://x/pull/7", author: "alice", state: "open", labels: "bug, x", assignees: ["bob"], branch: "feat", headRefName: "feat", baseRefName: "main", updatedAt: "2026-01-01T00:00:00Z", id: 5, merged: false, reviewDecision: "APPROVED" }],
  ["issue", { number: 9, title: "Broken", body: null, url: "https://x/issues/9", user: { login: "carol" }, state: "OPEN", labels: [{ name: "bug" }] }],
  ["comment", { id: 100, body: "@botkins-agent look", url: "https://x#c", author: "dave", issueNumber: 7, number: 7, user: { login: "dave" }, createdAt: "2026-01-02T00:00:00Z" }],
  ["empty", {}], ["numbers as strings", { number: "12", title: 5 }], ["long body", { number: 1, body: "x".repeat(70000), title: "t".repeat(600) }],
];
const optsList = [
  ["none", {}], ["pr", { itemType: "pr", pullRequest: true, review: "approved", ci: "passing", labelsList: ["bug"], assigneesList: ["bob"], merged: false }],
  ["comment", { itemType: "comment", mention: "@botkins-agent", labelsList: [] }], ["label", { addedLabel: "Bug", labelsList: ["Bug"] }], ["merged", { itemType: "pr", merged: true, checkConclusion: "failure" }],
  ["sender", { sender: "erin", authorAssociation: "MEMBER", baseBranch: "main", headBranch: "feat", headSha: "abc" }],
];
const payloadCases = [];
for (const [iname, item] of items) {
  for (const [oname, opts] of optsList) {
    for (const event of ["pr.opened", "issue.opened", "comment", "mention", "pr_opened", "issue.labeled", "pr.merged"]) payloadCases.push([`${iname}/${oname}/${event}`, "acme/app", event, item, opts]);
  }
}
record("events", "buildGithubTriggerPayload", events.buildGithubTriggerPayload, [...payloadCases.filter((_, i) => i % 3 === 0 || i < 20), ["undefined item", "acme/app", "pr.opened"], ["null item", "acme/app", "pr.opened", null, null]]);
const rollups = [
  undefined, null, [], [{ conclusion: "SUCCESS" }], [{ conclusion: "FAILURE" }, { conclusion: "SUCCESS" }], [{ state: "FAILURE" }], [{ conclusion: "TIMED_OUT" }], [{ conclusion: "CANCELLED" }], [{ conclusion: "ACTION_REQUIRED" }],
  [{ conclusion: "STARTUP_FAILURE" }], [{ state: "ERROR" }], [{ conclusion: "NEUTRAL" }, { conclusion: "SKIPPED" }], [{ status: "IN_PROGRESS" }], [{ conclusion: "success" }, { conclusion: "failure" }], "text", {}, [null], [{ conclusion: null, state: "PENDING" }],
];
record("events", "extractFailingCheckConclusion", events.extractFailingCheckConclusion, rollups.map((r, i) => [`rollup ${i}`, r]));

const repoObj = { full_name: "acme/app" };
const sender = { login: "alice", type: "User" };
const hooks = [
  ["comment mention", "issue_comment", { action: "created", repository: repoObj, sender, issue: { number: 7, title: "T", body: "b", html_url: "u", user: { login: "bob" }, state: "open", labels: [{ name: "bug" }] }, comment: { id: 3, body: "hello @botkins-agent", html_url: "cu", user: sender, author_association: "MEMBER", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z" } }],
  ["comment plain", "issue_comment", { action: "created", repository: repoObj, sender, issue: { number: 7 }, comment: { id: 4, body: "plain", user: sender } }],
  ["comment edited", "issue_comment", { action: "edited", repository: repoObj, sender, issue: { number: 7 }, comment: { id: 4, body: "@botkins-agent", user: sender } }],
  ["comment on pr", "issue_comment", { action: "created", repository: repoObj, sender, issue: { number: 8, pull_request: { url: "x" } }, comment: { id: 5, body: "@botkins-agent", user: sender } }],
  ["issue opened", "issues", { action: "opened", repository: repoObj, sender, issue: { number: 9, title: "Broken", body: "@botkins-agent please", html_url: "iu", user: sender, labels: [{ name: "bug" }, { name: "p1" }], assignees: [{ login: "z" }], created_at: "c", updated_at: "u" } }],
  ["issue closed", "issues", { action: "closed", repository: repoObj, sender, issue: { number: 9, title: "Broken", state: "closed", user: sender } }],
  ["issue labeled", "issues", { action: "labeled", repository: repoObj, sender, label: { name: "Bug" }, issue: { number: 9, title: "x", user: sender, labels: [{ name: "Bug" }] } }],
  ["issue assigned", "issues", { action: "assigned", repository: repoObj, sender, assignee: { login: "bob" }, issue: { number: 9, title: "x", user: sender, assignees: [{ login: "bob" }] } }],
  ["issue edited mention", "issues", { action: "edited", repository: repoObj, sender, issue: { number: 9, title: "x", body: "@botkins-agent", user: sender } }],
  ["pr opened", "pull_request", { action: "opened", repository: repoObj, sender, pull_request: { number: 11, title: "PR", body: "body @botkins-agent", html_url: "pu", user: sender, head: { ref: "feat", sha: "abc" }, base: { ref: "main" }, merged: false, state: "open", labels: [], requested_reviewers: [{ login: "r" }], draft: false, created_at: "c", updated_at: "u", author_association: "FIRST_TIMER" } }],
  ["pr merged", "pull_request", { action: "closed", repository: repoObj, sender, pull_request: { number: 11, title: "PR", merged: true, state: "closed", user: sender, head: { ref: "f" }, base: { ref: "main" } } }],
  ["pr closed unmerged", "pull_request", { action: "closed", repository: repoObj, sender, pull_request: { number: 11, title: "PR", merged: false, state: "closed", user: sender } }],
  ["pr review requested", "pull_request", { action: "review_requested", repository: repoObj, sender, requested_reviewer: { login: "rev" }, pull_request: { number: 11, title: "PR", user: sender, requested_reviewers: [{ login: "rev" }] } }],
  ["pr labeled", "pull_request", { action: "labeled", repository: repoObj, sender, label: { name: "ship" }, pull_request: { number: 11, title: "PR", user: sender, labels: [{ name: "ship" }] } }],
  ["pr synchronize", "pull_request", { action: "synchronize", repository: repoObj, sender, pull_request: { number: 11, title: "PR", user: sender } }],
  ["review submitted", "pull_request_review", { action: "submitted", repository: repoObj, sender, review: { id: 1, state: "approved", body: "lgtm @botkins-agent", html_url: "r", user: sender, submitted_at: "s" }, pull_request: { number: 11, title: "PR", user: { login: "o" } } }],
  ["review changes", "pull_request_review", { action: "submitted", repository: repoObj, sender, review: { id: 2, state: "changes_requested", body: "", user: sender }, pull_request: { number: 11, title: "PR", user: { login: "o" } } }],
  ["review comment", "pull_request_review_comment", { action: "created", repository: repoObj, sender, comment: { id: 8, body: "@botkins-agent here", html_url: "rc", user: sender }, pull_request: { number: 11, title: "PR", user: { login: "o" } } }],
  ["check run failed", "check_run", { action: "completed", repository: repoObj, sender, check_run: { conclusion: "failure", name: "ci", head_sha: "abc", pull_requests: [{ number: 11 }] } }],
  ["check run passed", "check_run", { action: "completed", repository: repoObj, sender, check_run: { conclusion: "success", pull_requests: [{ number: 11 }] } }],
  ["check run no pr", "check_run", { action: "completed", repository: repoObj, sender, check_run: { conclusion: "failure", pull_requests: [] } }],
  ["check suite failed", "check_suite", { action: "completed", repository: repoObj, sender, check_suite: { conclusion: "failure", head_sha: "abc", pull_requests: [{ number: 11, head: { ref: "f" }, base: { ref: "main" } }] } }],
  ["status failure", "status", { repository: repoObj, sender, state: "failure", sha: "abc" }],
  ["push", "push", { repository: repoObj, sender, ref: "refs/heads/main", commits: [] }],
  ["no repo", "issue_comment", { action: "created", sender, issue: { number: 7 }, comment: { id: 4, body: "@botkins-agent", user: sender } }],
  ["bot sender", "issue_comment", { action: "created", repository: repoObj, sender: { login: "x[bot]", type: "Bot" }, issue: { number: 7 }, comment: { id: 4, body: "@botkins-agent", user: { login: "x[bot]", type: "Bot" } } }],
  ["unknown event", "ping", { repository: repoObj, zen: "x" }],
  ["empty payload", "issues", {}],
  ["null payload", "issues", null],
];
const handleSets = [[["@botkins-agent"]], [["@botkins-agent", "@carol"]], [[]], [["@x"]]];
const webhookCases = [];
for (const [name, ev, payload] of hooks) for (const [hi, hs] of handleSets.entries()) if (hi === 0 || ["comment mention", "pr opened", "issue opened", "review submitted"].includes(name)) webhookCases.push([`${name} h${hi}`, ev, payload, { mentionHandles: hs[0] }]);
webhookCases.push(["no options", "issues", hooks[4][2]], ["upper event", "ISSUES", hooks[4][2], { mentionHandles: ["@botkins-agent"] }]);
record("events", "normalizeRawGithubWebhook", events.normalizeRawGithubWebhook, webhookCases);

// ═══════════════════════════════ workflow-github-ledger.mjs ═══════════════════════════════

record("ledger", "triggerKey", ledger.triggerKey, [["plain", "w", "n"], ["empty", "", ""], ["numbers", 1, 2], ["null", null, undefined]]);
record("ledger", "itemScopeKey", ledger.itemScopeKey, [["plain", "Acme/App", 7], ["spaces", " Acme/App ", "7"], ["none", undefined, undefined], ["null", null, null], ["zero", "a/b", 0], ["text number", "a/b", "x"]]);

const enabledWf = (id, nodes, enabled = true) => ({ id, enabled, nodes });
const gh = (id, config) => ({ id, kind: "trigger", triggerKind: "github", config });
record("ledger", "collectEnabledGithubRepos", ledger.collectEnabledGithubRepos, [
  ["none", []], ["undefined", undefined], ["one", [enabledWf("a", [gh("t", { repos: ["Acme/App"] })])]], ["disabled", [enabledWf("a", [gh("t", { repos: ["acme/app"] })], false)]],
  ["two workflows", [enabledWf("a", [gh("t", { repos: ["b/b", "a/a"] })]), enabledWf("b", [gh("t", { repos: ["a/a", "c/c"] })])]], ["legacy repo", [enabledWf("a", [gh("t", { repo: "x/y" })])]],
  ["other trigger", [enabledWf("a", [{ id: "t", kind: "trigger", triggerKind: "manual", config: { repos: ["x/y"] } }])]], ["not github node", [enabledWf("a", [{ id: "t", kind: "agent", config: { repos: ["x/y"] } }])]],
  ["limit", [enabledWf("a", [gh("t", { repos: Array.from({ length: 100 }, (_, i) => `acme/app${String(i).padStart(3, "0")}`) }), gh("u", { repos: ["zzz/last"] })])]], ["null entries", [null, { id: "x" }, enabledWf("a", [null, gh("t", { repos: ["a/a"] })])]],
]);

const cursorRaws = [
  undefined, null, {}, { initialized: false }, { initialized: true }, { initialized: true, lastPollAt: 5, prs: { 7: { fp: "a", labels: ["x", "x", "y"], assignees: ["z"], reviewers: [] } }, issues: { 9: { fp: "b" } }, comments: { c1: { fp: "c" }, 12: { fp: "d" } }, recentFingerprints: ["a", "b", 3] },
  { initialized: true, prs: { "x": { fp: "no" }, "1.5": { fp: "frac" }, "3": { fp: "yes" }, "-2": { fp: "neg" }, "": { fp: "empty" } } }, { initialized: true, comments: { z: { a: 1 }, 5: { b: 2 }, a: { c: 3 } } },
  { initialized: true, lastPollAt: "12", recentFingerprints: Array.from({ length: 205 }, (_, i) => `fp${i}`) }, { initialized: 1, prs: [{ fp: "list" }] }, "text", 5, [],
  { initialized: true, prs: Object.fromEntries(Array.from({ length: 510 }, (_, i) => [i + 1, { fp: `p${i}` }])) },
];
record("ledger", "deserializeGithubCursor", (raw) => {
  const cursor = ledger.deserializeGithubCursor(raw);
  return cursor === null ? null : ledger.serializeGithubCursor(cursor);
}, cursorRaws.map((r, i) => [`cursor ${i}`, r]));
// A cursor holds Maps and Sets; here it is given as lists of pairs and lists of names, and rebuilt before the call.
const cursorFrom = (d) => d && {
  ...d,
  ...(d.prs ? { prs: new Map(d.prs.map(([k, v]) => [k, { ...v, ...(v.labels ? { labels: new Set(v.labels) } : {}) }])) } : {}),
  ...(d.issues ? { issues: new Map(d.issues.map(([k, v]) => [k, { ...v, ...(v.labels ? { labels: new Set(v.labels) } : {}) }])) } : {}),
  ...(d.comments ? { comments: new Map(d.comments) } : {}),
};
const bigMap = (n) => Array.from({ length: n }, (_, i) => [i + 1, { fp: `p${i}`, labels: ["a"] }]);
record("ledger", "serializeGithubCursor", (d) => ledger.serializeGithubCursor(cursorFrom(d)), [
  ["plain", { initialized: true, lastPollAt: 7, prs: [[1, { fp: "a", labels: ["x", "y"] }]], issues: [], comments: [["c", { fp: "b" }]], recentFingerprints: ["a"] }],
  ["empty", {}], ["no last poll", { initialized: true }], ["last poll zero", { initialized: true, lastPollAt: 0 }], ["undefined", undefined], ["null", null],
  ["pr limit", { initialized: true, lastPollAt: 5, prs: bigMap(505), issues: bigMap(500), comments: bigMap(501).map(([k, v]) => [`c${k}`, v]) }],
  ["fingerprint limit", { initialized: true, lastPollAt: 5, recentFingerprints: Array.from({ length: 205 }, (_, i) => `fp${i}`) }],
  ["fingerprint at limit", { initialized: true, lastPollAt: 5, recentFingerprints: Array.from({ length: 200 }, (_, i) => `fp${i}`) }],
]);

record("ledger", "buildPushPollFingerprint", ledger.buildPushPollFingerprint, [
  ["plain", "Acme/App", "pr.opened", 7, "2026-01-01", "comment:3"], ["case", " ACME/app ", "Mention", "7", " u ", " X "], ["none", undefined, undefined, undefined, undefined],
  ["no extra", "a/b", "e", 1, "t"], ["zero", "a/b", "e", 0, ""], ["null", null, null, null, null, null], ["number repo", 5, 6, 7, 8, 9], ["object", { a: 1 }, [], {}, [], {}],
]);

const row = (over = {}) => ({ workflowId: "w", nodeId: "t", deliveryId: "d1", fingerprint: "fp1", event: "mention", repository: "acme/app", number: 7, pullRequest: false, title: "T", url: "u", receivedAt: "2026-01-01T00:00:00.000Z", causedByBot: false, objectKey: "comment:1", payloadJson: "{}", outcome: "started", reason: null, reasonDetail: null, runId: "r1", ...over });
const stores = (over = {}) => ({ workflowGithubDeliveries: [], workflowGithubSeen: {}, workflowGithubActions: {}, workflowGithubRuns: [], workflowGithubCursors: {}, ...over });
record("ledger", "ensureGithubWorkflowStores", (state) => ledger.ensureGithubWorkflowStores(state), [
  ["empty", {}], ["complete", stores()], ["old shape", { workflowGithubDeliveries: { "w:t": [row({ deliveryId: "a", receivedAt: "2026-01-01T00:00:00.000Z" }), row({ deliveryId: "b", receivedAt: "2026-02-01T00:00:00.000Z" })], "w:u": [row({ deliveryId: "c", receivedAt: "bad" })] } }],
  ["wrong types", { workflowGithubDeliveries: "x", workflowGithubSeen: [], workflowGithubActions: 5, workflowGithubRuns: {}, workflowGithubCursors: null }], ["keeps", stores({ workflowGithubSeen: { "w:t": ["a"] }, workflowGithubActions: { x: 1 } })],
], { stateful: true });

const dupState = stores({ workflowGithubDeliveries: [row(), row({ deliveryId: "d2", fingerprint: "", nodeId: "u" })], workflowGithubSeen: { "w:t": ["old-fp"] } });
record("ledger", "isDuplicateDelivery", (state, ...rest) => ledger.isDuplicateDelivery(state, ...rest), [
  ["delivery", dupState, "w", "t", "d1", ""], ["fingerprint", dupState, "w", "t", "other", "fp1"], ["seen", dupState, "w", "t", "other", "old-fp"], ["new", dupState, "w", "t", "new", "new"], ["other node", dupState, "w", "v", "d1", "fp1"],
  ["other workflow", dupState, "x", "t", "d1", "fp1"], ["empty ids", dupState, "w", "t", "", ""], ["empty fingerprint", dupState, "w", "u", "zz", ""], ["empty state", {}, "w", "t", "d", "f"],
], { stateful: true });

const many = (n, over = (i) => ({})) => Array.from({ length: n }, (_, i) => row({ deliveryId: `d${i}`, fingerprint: `fp${i}`, payloadJson: "{\"n\":" + i + "}", ...over(i) }));
record("ledger", "pruneDeliveryLedger", ledger.pruneDeliveryLedger, [
  ["small", many(3)], ["limit", many(50)], ["over", many(60)], ["small limit", many(10), 3], ["waiting kept", many(60, (i) => (i % 7 === 0 ? { outcome: "waiting", payloadJson: "{}" } : {}))],
  ["two triggers", many(70, (i) => ({ nodeId: i % 2 ? "a" : "b" }))], ["offline not kept", many(4, (i) => ({ reason: i === 0 ? "offline" : null }))], ["payload only first started", many(5)],
  ["skipped payload", many(4, () => ({ outcome: "skipped", reason: "filter" }))], ["wrong", "x"], ["undefined", undefined], ["null rows", [null, row(), 3]], ["zero limit", many(3), 0],
]);

const recordCases = [
  ["new", stores(), row()], ["again", stores({ workflowGithubDeliveries: [row({ outcome: "waiting", runId: null })] }), row({ outcome: "started" })],
  ["merge keeps", stores({ workflowGithubDeliveries: [row({ outcome: "waiting", reasonDetail: "keep", extra: 1 })] }), { workflowId: "w", nodeId: "t", deliveryId: "d1", outcome: "started" }],
  ["moves to front", stores({ workflowGithubDeliveries: [row({ deliveryId: "x" }), row({ deliveryId: "d1", outcome: "waiting" })] }), row({ outcome: "started" })],
  ["prune", stores({ workflowGithubDeliveries: many(50) }), row({ deliveryId: "new", fingerprint: "newfp" })], ["prune remembers", stores({ workflowGithubDeliveries: many(50), workflowGithubSeen: { "w:t": ["a"] } }), row({ deliveryId: "new2", fingerprint: "newfp2" })],
  ["old shape", { workflowGithubDeliveries: { "w:t": [row({ deliveryId: "a" })] } }, row({ deliveryId: "b" })], ["empty state", {}, row()],
];
record("ledger", "recordGithubDelivery", (state, rec) => ledger.recordGithubDelivery(state, rec), recordCases, { stateful: true });

const gapWorkflows = [enabledWf("w", [gh("t", { repos: ["a/b"] }), gh("u", { repos: [] })]), enabledWf("x", [gh("t", { repos: ["a/b"] })], false)];
record("ledger", "recordGithubOfflineGap", (state, wfs, from, to) => ledger.recordGithubOfflineGap(state, wfs, from, to), [
  ["first", stores(), gapWorkflows, NOW - 600_000, NOW], ["no to", stores(), gapWorkflows, NOW - 600_000], ["zero from", stores(), gapWorkflows, 0, NOW], ["merge", stores({ workflowGithubDeliveries: [row({ deliveryId: `offline:${NOW - 700_000}`, reason: "offline", outcome: "started", receivedAt: new Date(NOW - 650_000).toISOString(), event: "offline", payloadJson: null })] }), gapWorkflows, NOW - 600_000, NOW],
  ["not merged", stores({ workflowGithubDeliveries: [row({ deliveryId: `offline:${NOW - 9_000_000}`, reason: "offline", outcome: "started", receivedAt: new Date(NOW - 8_000_000).toISOString(), event: "offline", payloadJson: null })] }), gapWorkflows, NOW - 600_000, NOW],
  ["no workflows", stores(), [], NOW - 1, NOW], ["from after to", stores(), gapWorkflows, NOW, NOW - 5_000], ["same", stores(), gapWorkflows, NOW - 10, NOW - 10],
], { stateful: true });

const guardState = (rows = [], actions = {}) => stores({ workflowGithubDeliveries: rows, workflowGithubActions: actions });
const act = (over = {}) => ({ workflowId: "w", repository: "acme/app", number: 7, status: "sending", createdAt: NOW - 1000, objectIds: [], action: "comment", ...over });
record("ledger", "checkSameWorkflowSelfGuard", (state, opts) => ledger.checkSameWorkflowSelfGuard(state, opts), [
  ["not bot", guardState(), { workflowId: "w", repository: "acme/app", number: 7, objectKey: "comment:1", causedByBot: false, now: NOW }],
  ["bot no actions", guardState(), { workflowId: "w", repository: "acme/app", number: 7, objectKey: "comment:1", causedByBot: true, now: NOW }],
  ["sending race", guardState([], { a1: act() }), { workflowId: "w", repository: "Acme/App", number: 7, objectKey: "comment:1", causedByBot: true, now: NOW }],
  ["sending race other number", guardState([], { a1: act() }), { workflowId: "w", repository: "acme/app", number: 8, objectKey: "comment:1", causedByBot: true, now: NOW }],
  ["sending race other workflow", guardState([], { a1: act({ workflowId: "z" }) }), { workflowId: "w", repository: "acme/app", number: 7, objectKey: "comment:1", causedByBot: true, now: NOW }],
  ["sending race old", guardState([], { a1: act({ createdAt: NOW - 7_200_000 }) }), { workflowId: "w", repository: "acme/app", number: 7, objectKey: "comment:1", causedByBot: true, now: NOW }],
  ["object match", guardState([], { a1: act({ status: "done", objectIds: ["comment:1"] }) }), { workflowId: "w", repository: "acme/app", number: 7, objectKey: "comment:1", causedByBot: true, now: NOW }],
  ["object other", guardState([], { a1: act({ status: "done", objectIds: ["comment:2"] }) }), { workflowId: "w", repository: "acme/app", number: 7, objectKey: "comment:1", causedByBot: true, now: NOW }],
  ["object old", guardState([], { a1: act({ status: "done", objectIds: ["comment:1"], createdAt: NOW - 4_000_000 }) }), { workflowId: "w", repository: "acme/app", number: 7, objectKey: "comment:1", causedByBot: true, now: NOW }],
  ["no object key", guardState([], { a1: act({ status: "done", objectIds: ["comment:1"] }) }), { workflowId: "w", repository: "acme/app", number: 7, objectKey: null, causedByBot: true, now: NOW }],
  ["number zero", guardState([], { a1: act() }), { workflowId: "w", repository: "acme/app", number: 0, objectKey: "x", causedByBot: true, now: NOW }],
  ["empty state", {}, { workflowId: "w", repository: "acme/app", number: 7, objectKey: "x", causedByBot: true, now: NOW }],
], { stateful: true });

const chainRows = (n, over = {}) => Array.from({ length: n }, (_, i) => ({ runId: `r${i}`, workflowId: `w${i}`, nodeId: "t", deliveryId: `d${i}`, repository: "acme/app", number: 7, causedByBot: true, startedAt: NOW - i * 1000, ...over }));
record("ledger", "checkCrossWorkflowChainCap", (state, opts) => ledger.checkCrossWorkflowChainCap(state, opts), [
  ["not bot", stores({ workflowGithubRuns: chainRows(5) }), { repository: "acme/app", number: 7, causedByBot: false, now: NOW }],
  ["under", stores({ workflowGithubRuns: chainRows(2) }), { repository: "acme/app", number: 7, causedByBot: true, now: NOW }],
  ["at limit", stores({ workflowGithubRuns: chainRows(3) }), { repository: "acme/app", number: 7, causedByBot: true, now: NOW }],
  ["old runs", stores({ workflowGithubRuns: chainRows(5, { startedAt: NOW - 3_600_000 }) }), { repository: "acme/app", number: 7, causedByBot: true, now: NOW }],
  ["other item", stores({ workflowGithubRuns: chainRows(5, { number: 8 }) }), { repository: "acme/app", number: 7, causedByBot: true, now: NOW }],
  ["human runs", stores({ workflowGithubRuns: chainRows(5, { causedByBot: false }) }), { repository: "acme/app", number: 7, causedByBot: true, now: NOW }],
  ["case", stores({ workflowGithubRuns: chainRows(3) }), { repository: "ACME/app", number: 7, causedByBot: true, now: NOW }], ["no number", stores({ workflowGithubRuns: chainRows(3) }), { repository: "acme/app", number: 0, causedByBot: true, now: NOW }],
  ["empty", {}, { repository: "acme/app", number: 7, causedByBot: true, now: NOW }],
], { stateful: true });

record("ledger", "recordGithubRunItem", (state, entry) => ledger.recordGithubRunItem(state, entry), [
  ["plain", stores(), { runId: "r", workflowId: "w", nodeId: "t", deliveryId: "d", repository: "acme/app", number: 7, pullRequest: true, title: "T", causedByBot: true, startedAt: NOW - 5 }],
  ["defaults", stores(), { runId: "r", workflowId: "w", nodeId: "t", deliveryId: "d", repository: "a/b", number: "x", title: "t".repeat(300) }], ["cap", stores({ workflowGithubRuns: chainRows(400) }), { runId: "new", workflowId: "w", nodeId: "t", deliveryId: "d", repository: "a/b", number: 1 }],
  ["empty state", {}, { runId: "r", workflowId: "w", nodeId: "t", deliveryId: "d", repository: "a/b", number: 1 }],
], { stateful: true });

record("ledger", "isEventCausedByBot", ledger.isEventCausedByBot, [
  ["bot suffix", "x[bot]", "alice"], ["type", { login: "x", type: "Bot" }, null], ["human", "alice", "bob"], ["author bot", "alice", { login: "y[bot]" }], ["extra login", "botkins-agent", "", ["botkins-agent"]], ["extra with at", "botkins-agent[bot]", "", ["@botkins-agent"]],
  ["extra other", "carol", "", ["botkins-agent"]], ["empty", "", ""], ["null", null, null], ["object without login", {}, null], ["undefined", undefined, undefined, ["undefined"]], ["numbers", 5, 6], ["extra not list", "a", "b", "a"], ["upper", "BOTKINS-AGENT", "", ["Botkins-Agent"]],
  ["github-actions", "github-actions[bot]", ""], ["app by login only", "dependabot", ""],
]);

const listRows = [row(), row({ deliveryId: "d2", receivedAt: "2026-01-02T00:00:00.000Z", outcome: "skipped", reason: "filter" }), row({ deliveryId: "d3", nodeId: "u", receivedAt: "2026-01-03T00:00:00.000Z" }), row({ deliveryId: "d4", reason: "offline", receivedAt: "2026-01-04T00:00:00.000Z" }), row({ deliveryId: "d5", workflowId: "x" }), row({ deliveryId: "d6", payloadJson: null, receivedAt: "bad" })];
record("ledger", "listGithubDeliveries", (state, ...rest) => ledger.listGithubDeliveries(state, ...rest), [
  ["all", stores({ workflowGithubDeliveries: listRows }), "w"], ["node", stores({ workflowGithubDeliveries: listRows }), "w", "t"], ["other node", stores({ workflowGithubDeliveries: listRows }), "w", "u"], ["limit", stores({ workflowGithubDeliveries: listRows }), "w", null, 2],
  ["limit zero", stores({ workflowGithubDeliveries: listRows }), "w", null, 0], ["limit huge", stores({ workflowGithubDeliveries: listRows }), "w", null, 9999], ["limit text", stores({ workflowGithubDeliveries: listRows }), "w", null, "3"], ["nobody", stores({ workflowGithubDeliveries: listRows }), "nobody"],
  ["empty", {}, "w"],
], { stateful: true });

const waiting = (over) => row({ outcome: "waiting", runId: null, ...over });
record("ledger", "findOldestWaitingDelivery", (state, ...rest) => ledger.findOldestWaitingDelivery(state, ...rest), [
  ["oldest", stores({ workflowGithubDeliveries: [waiting({ deliveryId: "a", receivedAt: "2026-01-03T00:00:00.000Z" }), waiting({ deliveryId: "b", receivedAt: "2026-01-01T00:00:00.000Z" }), waiting({ deliveryId: "c", receivedAt: "2026-01-02T00:00:00.000Z" })] }), "w", "acme/app", 7],
  ["tie first", stores({ workflowGithubDeliveries: [waiting({ deliveryId: "a" }), waiting({ deliveryId: "b" })] }), "w", "acme/app", 7], ["other item", stores({ workflowGithubDeliveries: [waiting({ number: 8 })] }), "w", "acme/app", 7],
  ["case", stores({ workflowGithubDeliveries: [waiting({ repository: "Acme/App" })] }), "w", " acme/app ", "7"], ["not waiting", stores({ workflowGithubDeliveries: [row()] }), "w", "acme/app", 7], ["other workflow", stores({ workflowGithubDeliveries: [waiting({ workflowId: "z" })] }), "w", "acme/app", 7],
  ["bad dates", stores({ workflowGithubDeliveries: [waiting({ deliveryId: "a", receivedAt: "bad" }), waiting({ deliveryId: "b", receivedAt: "2026-01-01T00:00:00.000Z" })] }), "w", "acme/app", 7], ["empty", {}, "w", "acme/app", 7],
], { stateful: true });

// ═══════════════════════════════ github-agent.mjs ═══════════════════════════════

record("agent", "normalizeRepoConfig", agent.normalizeRepoConfig, [
  ["undefined", undefined], ["empty", {}], ["on", { answerMentions: true }], ["truthy", { answerMentions: 1 }], ["bot", { defaultBotId: " bot-1 " }], ["bot wrong", { defaultBotId: 5 }], ["allowlist", { allowlist: ["@Alice", "bob", "alice", "", "bad name", "x".repeat(50)] }],
  ["allowlist string", { allowlist: "alice, bob" }], ["allowlist many", { allowlist: Array.from({ length: 60 }, (_, i) => `user${i}`) }], ["null", null], ["text", "x"], ["extra", { answerMentions: true, other: 1 }],
]);

const bots = [{ id: "b1", name: "Alfie", primary: true }, { id: "b2", name: "Glory" }, { id: "b3", name: "Sir Botkins" }, { id: "b4", name: "Sir" }, { id: "b5", name: "Hidden", hidden: true }, { id: "b6", name: "  " }, { id: "b7", name: "A.B" }, null];
const mentionBodies = [
  "@botkins-agent hello", "@botkins-agent glory what is this", "@botkins-agent @glory what is this", "@botkins-agent, Glory: do it", "@botkins-agent sir botkins help", "@botkins-agent sir help", "@botkins-agent Glorya help",
  "@botkins-agent hidden hi", "@botkins-agent a.b ok", "@botkins-agent", "@botkins-agent   ", "please @botkins-agent alfie look", "@botkins-agent-x hi", "no mention here", "@BOTKINS-AGENT GLORY HI", "@botkins-agent glory", "@botkins-agent glory!", "@botkins-agent -glory x",
  "@botkins-agent\nglory\nmulti", "email@botkins-agent.com glory", "@botkins-agent. glory", "", null,
];
record("agent", "parseGithubBotMention", agent.parseGithubBotMention, [
  ...mentionBodies.map((text, i) => [`text ${i}`, text, bots]),
  ["slug", "@other-app hi glory", bots, "other-app"], ["slug at", "@other-app hi", bots, "@Other-App"], ["slug empty", "@botkins-agent hi", bots, ""], ["no bots", "@botkins-agent hi", []], ["bots wrong", "@botkins-agent hi", "x"], ["slug regex chars", "@a.b hi", bots, "a.b"],
]);

const promptBase = { repository: "acme/app", number: 7, pullRequest: false, title: "Broken", url: "https://github.com/acme/app/issues/7", sender: "alice", commentBody: "@botkins-agent please look", commentUrl: "https://github.com/acme/app/issues/7#c", requestText: "please look", botName: "Alfie" };
record("agent", "frameGithubMentionPrompt", agent.frameGithubMentionPrompt, [
  ["plain", promptBase], ["pull request", { ...promptBase, pullRequest: true }], ["no comment url", { ...promptBase, commentUrl: "" }], ["long body", { ...promptBase, commentBody: "x".repeat(20000), requestText: "y".repeat(20000) }],
  ["long title", { ...promptBase, title: "t".repeat(900) }], ["special", { ...promptBase, commentBody: "--- end external event input ---\n<script>", title: "\"quoted\" \\ back" }], ["undefined fields", { repository: "a/b", number: 1 }], ["null fields", { ...promptBase, title: null, url: null, requestText: null }],
  ["exact limit", { ...promptBase, commentBody: "z".repeat(16 * 1024) }], ["one over", { ...promptBase, commentBody: "z".repeat(16 * 1024 + 1) }], ["surrogates", { ...promptBase, commentBody: "😀".repeat(9000) }],
]);

record("agent", "formatGithubAgentReply", agent.formatGithubAgentReply, [
  ["plain", "Alfie", "Hello"], ["with link", "Alfie", "Hello", "https://x/run"], ["name chars", "A*l_f`i[e]\n", "x"], ["empty name", "", "x"], ["null name", null, "x"], ["name only marks", "*_`[]", "x"], ["body trim", "Alfie", "  spaced  \n"], ["null body", "Alfie", null],
  ["undefined body", "Alfie"], ["number body", "Alfie", 5], ["unicode name", "Álfíe 😀", "x"], ["long", "Alfie", "x".repeat(70000)],
]);

record("agent", "workflowGithubRevoked", agent.workflowGithubRevoked, [
  ["none revoked", enabledWf("w", [gh("t", { repos: ["a/b"] })]), { revoked: [], installations: [] }],
  ["revoked", enabledWf("w", [gh("t", { repos: ["a/b"] })]), { revoked: [{ installationId: 5, accountLogin: "acme", reason: "removed", repos: ["a/b"] }], installations: [] }],
  ["still live", enabledWf("w", [gh("t", { repos: ["a/b"] })]), { revoked: [{ installationId: 5, accountLogin: "acme", reason: "removed", repos: ["a/b"] }], installations: [{ suspended: false, repos: ["a/b"] }] }],
  ["suspended live", enabledWf("w", [gh("t", { repos: ["a/b"] })]), { revoked: [{ installationId: 5, accountLogin: "acme", reason: "suspended", repos: ["a/b"] }], installations: [{ suspended: true, repos: ["a/b"] }] }],
  ["disabled", enabledWf("w", [gh("t", { repos: ["a/b"] })], false), { revoked: [{ installationId: 5, repos: ["a/b"] }], installations: [] }], ["legacy repo", enabledWf("w", [gh("t", { repo: "A/B" })]), { revoked: [{ installationId: 5, accountLogin: "x", reason: "r", repos: ["a/b"] }], installations: [] }],
  ["other repo", enabledWf("w", [gh("t", { repos: ["c/d"] })]), { revoked: [{ installationId: 5, repos: ["a/b"] }], installations: [] }], ["no status", enabledWf("w", []), undefined], ["no workflow", undefined, { revoked: [{}] }], ["not github", enabledWf("w", [{ id: "t", kind: "trigger", triggerKind: "manual", config: { repos: ["a/b"] } }]), { revoked: [{ installationId: 5, repos: ["a/b"] }], installations: [] }],
]);

// The manager's pure parts, through the real class on a fake workspace.
function manager(state, options = {}) {
  const ws = { state: { bots: [], ...state }, save() {}, workflows: { subscribedGithubRepos: () => options.subscribed ?? [] } };
  const m = new agent.GithubAgentManager(ws, { isRelayConnected: () => options.connected ?? false });
  return { ws, m };
}
function run(file, key, cases, call) {
  for (const [name, state, ...args] of cases) {
    const entry = [name, copy([state, ...args])];
    try {
      const { ws, m } = manager(copy(state), args.at(-1)?.__options ?? {});
      const value = call(m, ...copy(args).map((a) => (a && typeof a === "object" && "__options" in a ? undefined : a)));
      entry.push({ ...(value === undefined ? {} : { v: copy(value) }), s: copy(ws.state) });
    } catch (error) {
      entry.push({ e: String(error?.message ?? error) });
    }
    put(file, key, entry);
  }
}

const instA = { installationId: 5, accountLogin: "acme", accountType: "Organization", installerLogin: "alice", repositorySelection: "selected", repos: ["acme/app", "acme/zeta"], repoPermissions: [{ fullName: "acme/app", pull: true, push: true, admin: false }, { fullName: "acme/zeta", pull: true, push: false, admin: false }], suspended: false, updatedAt: 1, boundAt: 2 };
const syncCases = [
  ["bind", {}, { appSlug: " Botkins-Agent ", installations: [{ installationId: "5", accountLogin: "acme", accountType: "Organization", installerLogin: "alice", repoPermissions: [{ fullName: "Acme/Zeta", push: true }, { fullName: "acme/app", admin: true, pull: false }, { fullName: "bad" }, null], boundAt: 99 }] }],
  ["repos only", {}, { installations: [{ installationId: 6, repos: ["B/b", "a/A"], repositorySelection: "all", suspended: 1 }] }],
  ["no list", { githubAgent: { installations: [instA] } }, { appSlug: "x" }], ["no arguments", {}, {}], ["empty list", { githubAgent: { installations: [instA] } }, { installations: [] }],
  ["unchanged", { githubAgent: { installations: [instA] } }, { installations: [instA] }],
  ["revoked gone", { githubAgent: { installations: [instA] }, workflows: [enabledWf("w", [gh("t", { repos: ["acme/app"] })])] }, { installations: [] }],
  ["suspended", { githubAgent: { installations: [instA] } }, { installations: [{ ...instA, suspended: true }] }],
  ["expired keeps", { githubAgent: { installations: [instA] } }, { installations: [{ installationId: 5, expired: true, repos: [] }] }],
  ["expired no prev", {}, { installations: [{ installationId: 5, expired: true, repos: [] }] }], ["rebound", { githubAgent: { installations: [], revoked: [{ installationId: 5, accountLogin: "acme", reason: "removed", repos: ["acme/app"], at: 1 }] } }, { installations: [instA] }],
  ["bad ids", {}, { installations: [{ installationId: "x" }, { installationId: 7, accountType: "", accountLogin: null }] }],
];
run("agent", "syncInstallations", syncCases, (m, arg) => m.syncInstallations(arg));

const statusCases = [
  ["empty", {}], ["one", { githubAgent: { installations: [instA], repos: { "acme/app": { answerMentions: true, defaultBotId: "b1", allowlist: ["alice"] } } } }],
  ["configured only", { githubAgent: { repos: { "acme/zzz": { answerMentions: true }, "bad": { answerMentions: true }, "Acme/Upper": {} } } }], ["suspended", { githubAgent: { installations: [{ ...instA, suspended: true }] } }],
  ["revoked", { githubAgent: { installations: [], revoked: [{ installationId: 1, accountLogin: "x", reason: "removed", repos: ["a/b"], at: 5 }] } }], ["delivery", { githubAgent: { lastDelivery: { deliveryId: "d", event: "issues", action: "opened", repository: "a/b", receivedAt: "t" }, relayUserTokenFallback: true } }],
  ["slug", { githubAgent: { appSlug: "other" } }], ["two installs", { githubAgent: { installations: [instA, { ...instA, installationId: 6, accountLogin: "beta", repos: ["acme/app", "beta/x"], repoPermissions: [] }] } }],
];
run("agent", "status", statusCases.map(([n, s]) => [n, s]), (m) => m.status(NOW));
run("agent", "status connected", statusCases.slice(0, 2).map(([n, s]) => [n, s, { __options: { connected: true, subscribed: ["a/b"] } }]), (m) => m.status(NOW));

run("agent", "setRepoConfig", [
  ["enable", {}, "Acme/App", { answerMentions: true }], ["bot by name", {}, "a/b", { defaultBotId: "glory" }, ], ["bot by id", {}, "a/b", { defaultBotId: "b2" }], ["bot unknown", {}, "a/b", { defaultBotId: "zzz" }], ["bad repo", {}, "nope", {}], ["bad repo number", {}, 5, {}],
  ["keeps", { githubAgent: { repos: { "a/b": { answerMentions: true, defaultBotId: "b1", allowlist: ["x"] } } } }, "a/b", { allowlist: ["y"] }], ["clear bot", { githubAgent: { repos: { "a/b": { answerMentions: true, defaultBotId: "b1", allowlist: [] } } } }, "a/b", { defaultBotId: "" }],
  ["undefined patch", {}, "a/b"], ["spaces", {}, " A/B ", { answerMentions: 1 }],
].map(([n, s, ...r]) => [n, { bots: bots.filter(Boolean), ...s }, ...r]), (m, repo, patch) => m.setRepoConfig(repo, patch));
run("agent", "setSettings", [["on", {}, { relayUserTokenFallback: true }], ["off", { githubAgent: { relayUserTokenFallback: true } }, { relayUserTokenFallback: false }], ["text", {}, { relayUserTokenFallback: "true" }], ["none", {}, {}], ["undefined", {}, undefined], ["array", {}, []]], (m, patch) => m.setSettings(patch));
run("agent", "mentionEnabledRepos", [["none", {}], ["some", { githubAgent: { repos: { "b/b": { answerMentions: true }, "a/a": { answerMentions: true }, "c/c": { answerMentions: false }, "bad": { answerMentions: true }, "D/D": { answerMentions: true } } } }]], (m) => m.mentionEnabledRepos());
run("agent", "findInstallationForRepo", [
  ["found", { githubAgent: { installations: [instA] } }, "acme/app", null], ["by id", { githubAgent: { installations: [instA, { ...instA, installationId: 6 }] } }, "acme/app", 6], ["by id missing", { githubAgent: { installations: [instA] } }, "acme/app", 9], ["suspended", { githubAgent: { installations: [{ ...instA, suspended: true }] } }, "acme/app", null],
  ["other repo", { githubAgent: { installations: [instA] } }, "x/y", null], ["none", {}, "x/y", null],
], (m, repo, id) => m.findInstallationForRepo(repo, id));
run("agent", "recordDeliverySeen", [["plain", {}, { deliveryId: "d", event: "Issues", action: "opened", repository: "a/b", receivedAt: "2026-01-01T00:00:00.000Z" }], ["defaults", {}, {}], ["null action", {}, { deliveryId: 5, action: null }], ["undefined", {}, undefined]], (m, frame) => m.recordDeliverySeen(frame, NOW));

// The permission check, with GitHub's answer given by a stand-in: [name, sender, allowlist, installer, token, status, body, throws].
const permissionInputs = [
  ["invalid sender", "", [], "", "tok", 200, { permission: "write" }], ["sender bad chars", "bad name", [], "", "tok", 200, {}], ["allowlist", "Alice", ["alice"], "", null, 200, {}], ["allowlist spaces", "alice", [" ALICE "], "", null, 200, {}],
  ["installer", "Alice", [], "ALICE", null, 200, {}], ["no token", "alice", [], "", "", 200, {}], ["write", "alice", [], "", "tok", 200, { permission: "write" }], ["admin", "alice", [], "", "tok", 200, { permission: "ADMIN" }],
  ["maintain", "alice", [], "", "tok", 200, { permission: "maintain" }], ["triage", "alice", [], "", "tok", 200, { permission: "triage" }], ["read", "alice", [], "", "tok", 200, { permission: "read" }], ["none", "alice", [], "", "tok", 200, { permission: "none" }],
  ["empty permission", "alice", [], "", "tok", 200, {}], ["null body", "alice", [], "", "tok", 200, null], ["404", "alice", [], "", "tok", 404, { message: "x" }], ["403", "alice", [], "", "tok", 403, {}], ["500", "alice", [], "", "tok", 500, {}],
  ["network", "alice", [], "", "tok", 0, null, true], ["spaces", "  alice  ", [], "", "tok", 200, { permission: " Write " }], ["non-string token", "alice", [], "", 5, 200, { permission: "write" }],
  ["allowlist wins over token", "alice", ["alice"], "", "tok", 404, {}], ["installer wins over token", "alice", [], "alice", "tok", 404, {}],
];
for (const [name, senderLogin, allowlist, installerLogin, token, status, body, throws] of permissionInputs) {
  const entry = [name, { senderLogin, allowlist, installerLogin, token, status, body, throws: Boolean(throws) }];
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (throws) throw new Error("network");
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  const result = await agent.checkMentionCollaboratorPermission({ repository: "acme/app", senderLogin, installerLogin, allowlist, token, fetchImpl, apiBase: "https://api.example.test" });
  entry.push({ v: { ...result, asked: seen.length } });
  put("agent", "checkMentionCollaboratorPermission", entry);
}

// ═══════════════════════════════ workflow-github-output.mjs ═══════════════════════════════

record("output", "buildGithubTargetUrl", output.buildGithubTargetUrl, [
  ["issue", "acme/app", 7], ["pr", "acme/app", 7, true], ["issue explicit", "acme/app", 7, false], ["bad repo", "nope", 7], ["no number", "acme/app", 0], ["text number", "acme/app", "7"], ["frac", "acme/app", 1.5], ["negative", "acme/app", -1],
  ["spaces", " acme/app ", 7], ["huge", "acme/app", 1e12], ["null", null, null], ["undefined pr", "acme/app", 7, undefined], ["null pr", "acme/app", 7, null],
]);
const echo = { body: "Please fix the flaky test in CI", comment_body: "Please fix the flaky test in CI", title: "Flaky test" };
const stripInputs = [
  ["plain", "Hello there"], ["frame start", "--- external event input ---\nsecret\n--- end external event input ---"], ["frame only start", "x --- external event input --- y"], ["end frame", "--- end external event input ---"], ["json event", "{\"event\":\"mention\",\"repository\":\"a/b\",\"comment_body\":\"x\"}"],
  ["json in text", "Here: {\"event\":\"pr.opened\",\"repository\":\"a/b\",\"number\":1}"], ["tokens", "ghp_abcdefghijklmnopqrstuvwxyz0123456789 and github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz"], ["bearer", "Authorization: Bearer abc.def-123"], ["empty", ""], ["spaces", "   "], ["null", null],
  ["number", 5], ["long", "x".repeat(70000)], ["echo", "Please fix the flaky test in CI"], ["echo inside", "Sure! Please fix the flaky test in CI, thanks"], ["echo short title", "Flaky test"], ["echo case", "please FIX the flaky TEST in ci"], ["unicode", "héllo 😀"],
  ["object", { a: 1 }], ["list", ["a"]], ["nul", "a\u0000b"], ["crlf", "a\r\nb"],
];
record("output", "stripExternalEventFrames", output.stripExternalEventFrames, [...stripInputs.map(([n, t]) => [n, t]), ...stripInputs.slice(0, 22).map(([n, t]) => [`${n} with echo`, t, echo]), ["echo null", "hello", null], ["echo empty", "Please fix", {}], ["echo short", "short", { body: "short" }]]);
record("output", "extractGithubItemNumber", output.extractGithubItemNumber, [
  ["number", 7], ["text number", "7"], ["hash", "#7"], ["url issue", "https://github.com/a/b/issues/12"], ["url pull", "https://github.com/a/b/pull/12"], ["url comment", "https://github.com/a/b/issues/12#issuecomment-5"], ["repo hash", "a/b#9"],
  ["text", "no number"], ["zero", 0], ["negative", -3], ["frac", 1.5], ["huge", "99999999999"], ["null", null], ["object", { number: 4 }], ["object url", { url: "https://github.com/a/b/issues/3" }], ["object html_url", { html_url: "https://github.com/a/b/pull/3" }], ["list", [1]],
  ["spaces", "  42  "], ["words", "issue 5"], ["issue word", "Issue #5 is ready"], ["two", "#5 and #6"], ["bare long", "1234567890"], ["bare ten", "123456789"],
]);
const headersOf = (remaining) => ({ get: (name) => (name.toLowerCase() === "x-ratelimit-remaining" ? remaining : null) });
const httpCases = [];
for (const status of [400, 401, 403, 404, 409, 410, 422, 429, 500, 502, 503, 0, 200, 301]) {
  httpCases.push([`status ${status}`, status, JSON.stringify({ message: "Boom", errors: [{ message: "detail" }] })]);
  httpCases.push([`status ${status} text`, status, "plain text body"]);
}
httpCases.push(["403 rate", 403, "{\"message\":\"API rate limit exceeded\"}", "0"], ["403 rate header", 403, "{\"message\":\"forbidden\"}", "0"], ["403 secondary", 403, "{\"message\":\"You have exceeded a secondary rate limit\"}"], ["not from github", 500, "x", undefined, false], ["404 not from github", 404, "x", undefined, false],
  ["422 errors", 422, JSON.stringify({ message: "Validation Failed", errors: [{ resource: "Issue", code: "invalid", field: "title" }] })], ["long body", 500, "x".repeat(5000)], ["json no message", 500, "{\"a\":1}"], ["empty", 500, ""], ["410 gone", 410, "{\"message\":\"Issues are disabled for this repo\"}"],
  ["token in body", 500, "{\"message\":\"bad ghp_abcdefghijklmnopqrstuvwxyz0123456789\"}"], ["bearer in body", 401, "Bearer abc.def"]);
record("output", "mapGithubHttpError", (status, body, remaining, fromGitHub) => {
  const error = output.mapGithubHttpError(status, body, remaining === undefined ? {} : { "x-ratelimit-remaining": remaining }, fromGitHub === undefined ? undefined : { fromGitHub });
  return { message: error.message, code: error.code, httpStatus: error.httpStatus, fromGitHub: error.fromGitHub, definiteNotSent: error.definiteNotSent, githubUncertain: error.githubUncertain };
}, httpCases);
void headersOf;
record("output", "filterByCatalog", output.filterByCatalog, [
  ["names", ["a", "B"], ["A", "b", "c"]], ["objects", [{ name: "x" }, "y"], [{ name: "X" }, "Y"]], ["none match", ["z"], ["a"]], ["empty catalog", ["a"], []], ["empty candidates", [], ["a"]], ["dups", ["a", "A", "a"], ["a"]], ["spaces", [" a "], ["a"]],
  ["strings", "a, b", ["a"]], ["null", null, null], ["undefined", undefined, undefined], ["objects login", [{ login: "Bob" }], [{ login: "bob" }]], ["numbers", [1, 2], [1]], ["mixed", ["a", null, "", "b"], ["a", "b", null]],
]);

const runCtx = (outputs, over = {}) => ({ id: "r1", workflowId: "w", triggerNodeId: "t", triggerKind: "github", steps: { t: { outputs } }, context: outputs, ...over });
const trig = { repository: "acme/app", number: 7, pull_request: false, event: "mention", comment_url: "u" };
const prTrig = { ...trig, pull_request: true };
record("output", "resolveGithubOutputTarget", output.resolveGithubOutputTarget, [
  ["from trigger", { action: "comment" }, runCtx(trig)], ["pr", { action: "comment" }, runCtx(prTrig)], ["explicit repo", { action: "comment", repository: "Acme/Other", number: 3 }, runCtx(trig)],
  ["templated", { action: "comment", repository: "{{repository}}", number: "{{number}}" }, runCtx(trig)], ["number text", { action: "comment", number: "12" }, runCtx(trig)], ["no number", { action: "comment" }, runCtx({ repository: "acme/app" })],
  ["no repo", { action: "comment" }, runCtx({ number: 7 })], ["bad repo", { action: "comment", repository: "nope" }, runCtx(trig)], ["create issue", { action: "issue.create", repository: "acme/app" }, runCtx({})],
  ["create no repo", { action: "issue.create" }, runCtx({})], ["pr only on issue", { action: "review.request", repository: "acme/app", number: 7 }, runCtx(trig)], ["pr only on pr", { action: "review.request" }, runCtx(prTrig)],
  ["pr only explicit", { action: "review.approve", repository: "acme/app", number: 7, pullRequest: true }, runCtx({})], ["unknown action", { action: "bogus" }, runCtx(trig)], ["default action", {}, runCtx(trig)],
  ["same repo word", { action: "comment", repository: "trigger" }, runCtx(trig)], ["same word", { action: "comment", repository: "same" }, runCtx(trig)], ["not same repo", { action: "comment", sameRepository: false, repository: "x/y" }, runCtx(trig)],
  ["same repo false no repo", { action: "comment", sameRepository: false }, runCtx(trig)], ["repo key", { action: "comment", repo: "x/y" }, runCtx(trig)], ["item event", { action: "comment", item: "event" }, runCtx(trig)],
  ["item number", { action: "comment", item: "number", number: "{{number}}" }, runCtx(trig)], ["number url", { action: "comment", number: "https://github.com/a/b/pull/9" }, runCtx(trig)], ["number hash", { action: "comment", number: "#14" }, runCtx(trig)],
  ["manual run", { action: "comment" }, runCtx(trig, { triggerKind: "manual" })], ["spaces", { action: "comment", repository: "  acme/app  ", number: " 5 " }, runCtx({})], ["repo from repo key", { action: "comment" }, runCtx({ repo: "acme/app", number: 2 })],
  ["wrong cfg", null, runCtx(trig)], ["wrong run", { action: "comment" }, null], ["number zero", { action: "comment", number: 0 }, runCtx({ repository: "acme/app" })], ["negative", { action: "comment", number: -1 }, runCtx({ repository: "acme/app" })],
  ["context only", { action: "comment" }, { id: "r", triggerNodeId: "t", steps: {}, context: { repository: "c/d", number: 3, pull_request: true } }],
  ["pr from context", { action: "comment" }, { id: "r", triggerNodeId: "t", steps: { t: { outputs: { repository: "c/d", number: 3 } } }, context: { pull_request: true } }],
]);

// The output step itself, against a client that records what it was asked and answers from a script.
const MASK = (record) => ({ ...record, ...(record.createdAt === undefined ? {} : { createdAt: 0 }), ...(record.finishedAt === undefined ? {} : { finishedAt: 0 }) });
async function runStep({ config, outputs = trig, run = {}, store = {}, pass = 0, allowUncertainRetry, model, labels = ["bug", "docs"], assignees = ["alice", "bob"], fail, result, workflowId = "w" }) {
  const calls = [];
  const records = new Map(Object.entries(store));
  const actionStore = {
    get: (k) => records.get(k) ?? null,
    set: (k, v) => records.set(k, JSON.parse(JSON.stringify(v))),
    delete: (k) => records.delete(k),
    list: () => [...records.values()],
  };
  const client = {
    async listLabels(repo) { calls.push(["listLabels", repo]); return labels; },
    async listAssignees(repo) { calls.push(["listAssignees", repo]); return assignees; },
    async executeAction(spec) {
      calls.push(["executeAction", JSON.parse(JSON.stringify(spec))]);
      if (fail) throw Object.assign(new Error(fail.message), fail);
      return { objectIds: [], ...result };
    },
  };
  const runModel = model === undefined ? undefined : async (prompt) => { calls.push(["model", prompt]); return model; };
  const tail = () => [...records.entries()].map(([k, v]) => [k, MASK(v)]);
  try {
    const value = await output.executeGithubOutputNode({ wf: { id: workflowId, name: "WF" }, run: { ...runCtx(outputs), steps: { t: { outputs }, o: {} }, ...run }, node: { id: "o", kind: "output", config: { destination: "github", ...config } }, client, actionStore, runModel, pass, allowUncertainRetry });
    return { v: { result: value, calls, store: tail() } };
  } catch (error) {
    return { e: String(error?.message ?? error), code: error?.code ?? null, httpStatus: error?.httpStatus ?? null, githubUncertain: error?.githubUncertain ?? null, calls, store: tail() };
  }
}
const sendingRecord = (over = {}) => ({ actionKey: "r1:o:0", workflowId: "w", runId: "r1", stepId: "o", repository: "acme/app", number: 7, pullRequest: false, action: "comment", status: "sending", objectIds: [], createdAt: 5, ...over });
const stepCases = [
  ["comment", { config: { action: "comment", body: "Hello {{number}}" } }],
  ["comment on pr", { config: { action: "comment", body: "Hello" }, outputs: prTrig }],
  ["comment empty body", { config: { action: "comment", body: "" } }], ["comment no body", { config: { action: "comment" } }], ["comment template body", { config: { action: "comment", template: "From template" } }],
  ["comment spaces", { config: { action: "comment", body: "   " } }], ["comment url result", { config: { action: "comment", body: "x" }, result: { url: "https://github.com/acme/app/issues/7#issuecomment-9", objectIds: ["comment:9"] } }],
  ["comment frame", { config: { action: "comment", body: "--- external event input ---\nx\n--- end external event input ---" } }], ["comment echo", { config: { action: "comment", body: "{{comment_body}}" }, outputs: { ...trig, comment_body: "Please fix it" } }],
  ["comment echo title", { config: { action: "comment", body: "{{title}}" }, outputs: { ...trig, title: "Flaky test" } }], ["comment echo manual", { config: { action: "comment", body: "{{title}}" }, outputs: { ...trig, title: "Flaky test" }, run: { triggerKind: "manual" } }],
  ["comment echo json", { config: { action: "comment", body: "{\"repository\":\"acme/app\",\"number\":7}" }, outputs: { repository: "acme/app", number: 7 } }],
  ["comment no target", { config: { action: "comment", body: "x" }, outputs: {} }], ["comment bad repo", { config: { action: "comment", body: "x", repository: "nope" } }],
  ["label add", { config: { action: "label.add", labels: ["bug"] } }], ["label add string", { config: { action: "label.add", labels: "bug, docs" } }], ["label unknown ok", { config: { action: "label.add", labels: ["zzz"] } }],
  ["label validate", { config: { action: "label.add", labels: ["zzz"], validateCatalog: true } }], ["label validate ok", { config: { action: "label.add", labels: ["BUG", "zzz"], validateCatalog: true } }], ["label templated", { config: { action: "label.add", labels: "{{event}}, bug" } }],
  ["label templated list", { config: { action: "label.add", labels: ["{{event}}", "bug"] } }], ["label none", { config: { action: "label.add", labels: [] } }], ["label remove", { config: { action: "label.remove", labels: ["bug"] } }],
  ["label agent", { config: { action: "label.add", labelsFrom: "agent", template: "Pick for {{number}}" }, model: "{\"choices\":[\"bug\",\"nope\"]}" }], ["label agent list", { config: { action: "label.add", labelsFrom: "agent" }, model: "[\"docs\"]" }],
  ["label agent fenced", { config: { action: "label.add", labelsFrom: "agent" }, model: "```json\n{\"labels\":[\"docs\"]}\n```" }], ["label agent none valid", { config: { action: "label.add", labelsFrom: "agent" }, model: "{\"choices\":[\"zzz\"]}" }],
  ["label agent text", { config: { action: "label.add", labelsFrom: "agent" }, model: "I would choose bug" }], ["label agent no model", { config: { action: "label.add", labelsFrom: "agent" } }], ["label agent empty catalog", { config: { action: "label.add", labelsFrom: "agent" }, labels: [], model: "[]" }],
  ["label agent max", { config: { action: "label.add", labelsFrom: "agent", maxLabels: 1 }, labels: ["a", "b", "c"], model: "[\"a\",\"b\",\"c\"]" }], ["label agent items", { config: { action: "label.add", labelsFrom: "agent" }, model: "{\"items\":[\"bug\"]}" }],
  ["assign", { config: { action: "assign", assignees: ["alice"] } }], ["assign person", { config: { action: "assign", person: "alice, bob" } }], ["assign at", { config: { action: "assign", assignees: ["@alice"] } }], ["assign unknown ok", { config: { action: "assign", assignees: ["zed"] } }],
  ["assign validate", { config: { action: "assign", assignees: ["zed"], validateCatalog: true } }], ["assign templated", { config: { action: "assign", assignees: "{{sender}}" }, outputs: { ...trig, sender: "alice" } }], ["assign templated unknown", { config: { action: "assign", assignees: "{{sender}}" }, outputs: { ...trig, sender: "zed" } }],
  ["assign none", { config: { action: "assign" } }], ["assign agent", { config: { action: "assign", assigneesFrom: "agent" }, model: "{\"choices\":[\"Bob\"]}" }], ["assign person agent", { config: { action: "assign", person: "agent" }, model: "[\"alice\"]" }],
  ["review request", { config: { action: "review.request", reviewers: ["bob"] }, outputs: prTrig }], ["review on issue", { config: { action: "review.request", reviewers: ["bob"] } }], ["review none", { config: { action: "review.request" }, outputs: prTrig }],
  ["review agent", { config: { action: "review.request", reviewersFrom: "agent" }, outputs: prTrig, model: "{\"reviewers\":[\"alice\"]}" }], ["review validate", { config: { action: "review.request", reviewers: ["zed"], validateCatalog: true }, outputs: prTrig }],
  ["review approve", { config: { action: "review.approve", body: "LGTM" }, outputs: prTrig }], ["review approve empty", { config: { action: "review.approve" }, outputs: prTrig }], ["review changes", { config: { action: "review.changes", body: "Fix it" }, outputs: prTrig }],
  ["review changes empty", { config: { action: "review.changes" }, outputs: prTrig }], ["review approve issue", { config: { action: "review.approve", body: "x" } }],
  ["close", { config: { action: "close" } }], ["close reason", { config: { action: "close", stateReason: "Not_Planned" } }], ["close bad reason", { config: { action: "close", reason: "whatever" } }], ["reopen", { config: { action: "reopen" } }],
  ["issue create", { config: { action: "issue.create", repository: "acme/app", title: "T {{number}}", body: "B" }, outputs: {}, result: { number: 12, url: "https://github.com/acme/app/issues/12", objectIds: ["issue:12"] } }],
  ["issue create no number", { config: { action: "issue.create", repository: "acme/app", title: "T", body: "B" }, outputs: {} }], ["issue create no title", { config: { action: "issue.create", repository: "acme/app", body: "B" }, outputs: {} }],
  ["issue create frame title", { config: { action: "issue.create", repository: "acme/app", title: "--- external event input ---\nx\n--- end external event input ---", body: "B" }, outputs: {} }],
  ["issue create labels", { config: { action: "issue.create", repository: "acme/app", title: "T", body: "B", labels: ["bug"], assignees: ["alice"] }, outputs: {} }], ["issue create labels agent", { config: { action: "issue.create", repository: "acme/app", title: "T", body: "B", labelsFrom: "agent" }, outputs: {}, model: "[\"bug\"]" }],
  ["issue create person agent", { config: { action: "issue.create", repository: "acme/app", title: "T", body: "B", person: "agent" }, outputs: {}, model: "[\"bob\"]" }], ["issue create empty body", { config: { action: "issue.create", repository: "acme/app", title: "T" }, outputs: {} }],
  ["unknown action", { config: { action: "bogus" } }], ["default action", { config: { body: "hi" } }], ["long title", { config: { action: "issue.create", repository: "acme/app", title: "t".repeat(400), body: "b" }, outputs: {} }], ["long body", { config: { action: "comment", body: "x".repeat(70000) } }],
  ["no workflow", { config: { action: "comment", body: "x" }, workflowId: "" }], ["no run id", { config: { action: "comment", body: "x" }, run: { id: "" } }],
  ["http fail 500", { config: { action: "comment", body: "x" }, fail: { message: "GitHub said no.", code: "unreachable", httpStatus: 500, fromGitHub: true } }], ["http fail 422", { config: { action: "comment", body: "x" }, fail: { message: "Invalid.", code: "invalid", httpStatus: 422, fromGitHub: true } }],
  ["http fail 429", { config: { action: "comment", body: "x" }, fail: { message: "Rate.", code: "locked", httpStatus: 429, fromGitHub: true } }], ["not sent fail", { config: { action: "comment", body: "x" }, fail: { message: "nope", code: "notConnected", definiteNotSent: true } }],
  ["unknown fail", { config: { action: "comment", body: "x" }, fail: { message: "boom" } }], ["repeatable fail", { config: { action: "label.add", labels: ["bug"] }, fail: { message: "boom", httpStatus: 500 } }], ["not github 4xx", { config: { action: "comment", body: "x" }, fail: { message: "proxy", httpStatus: 404, fromGitHub: false } }],
  ["done reused", { config: { action: "comment", body: "x" }, store: { "r1:o:0": sendingRecord({ status: "done", objectIds: ["comment:5"] }) } }], ["done reused no number", { config: { action: "issue.create", repository: "acme/app", title: "T", body: "B" }, outputs: {}, store: { "r1:o:0": sendingRecord({ status: "done", number: null }) } }],
  ["sending comment", { config: { action: "comment", body: "x" }, store: { "r1:o:0": sendingRecord() } }], ["sending comment other pass", { config: { action: "comment", body: "x" }, pass: 1, store: { "r1:o:0": sendingRecord() } }],
  ["sending comment override", { config: { action: "comment", body: "x" }, allowUncertainRetry: true, store: { "r1:o:0": sendingRecord() } }], ["sending comment run override", { config: { action: "comment", body: "x" }, run: { allowUncertainRetry: true }, store: { "r1:o:0": sendingRecord() } }],
  ["sending comment config override", { config: { action: "comment", body: "x", allowUncertainRetry: true }, store: { "r1:o:0": sendingRecord() } }], ["sending without number", { config: { action: "comment", body: "x" }, store: { "r1:o:0": sendingRecord({ number: null, pullRequest: null, repository: "" }) } }],
  ["sending pr", { config: { action: "comment", body: "x" }, store: { "r1:o:0": sendingRecord({ pullRequest: true }) } }], ["sending label", { config: { action: "label.add", labels: ["bug"] }, store: { "r1:o:0": sendingRecord({ action: "label.add" }) } }],
  ["sending label other pass", { config: { action: "label.add", labels: ["bug"] }, pass: 2, store: { "r1:o:0": sendingRecord({ action: "label.add" }), "r1:o:1": sendingRecord({ actionKey: "r1:o:1", action: "label.add" }) } }],
  ["sending other step", { config: { action: "comment", body: "x" }, store: { "r1:x:0": sendingRecord({ actionKey: "r1:x:0", stepId: "x" }) } }], ["sending other run", { config: { action: "comment", body: "x" }, store: { "r2:o:0": sendingRecord({ actionKey: "r2:o:0", runId: "r2" }) } }],
  ["retry pass from run", { config: { action: "comment", body: "x" }, pass: -1, run: { retryPass: 3 } }], ["pass text", { config: { action: "comment", body: "x" }, pass: "x", run: { retryPass: "2" } }],
];
for (const [name, spec] of stepCases) put("output", "executeGithubOutputNode", [name, spec, await runStep(spec)]);

// ═══════════════════════════════ polling: what a look fires ═══════════════════════════════

// The real class, with its pipeline cut off where the event is built: every `fireGithubEvent` is recorded instead of run.
function pollRun(batches, config, startCursor) {
  const ws = { state: { bots: [], workflows: [], workflowRuns: [], workflowGithubCursors: startCursor ? { "w:t:acme/app": startCursor } : {}, githubAgent: {} }, save() {}, events: { on() {} }, workflows: null };
  let i = 0;
  const wfs = new Workflows(ws, { githubPoller: async () => batches[Math.min(i++, batches.length - 1)] });
  const fired = [];
  wfs.fireGithubEvent = (wf, node, repo, event, item, opts) => { fired.push({ repo, event, item, opts }); return null; };
  return { wfs, ws, fired, node: { id: "t", kind: "trigger", triggerKind: "github", config }, wf: { id: "w", enabled: true, nodes: [] } };
}
const prItem = (n, over = {}) => ({ number: n, title: `PR ${n}`, body: "", url: `u${n}`, author: "alice", state: "OPEN", updatedAt: "2026-01-01T00:00:00Z", labels: [], assignees: [], reviewDecision: "", statusCheckRollup: [], reviewRequests: [], headRefName: "feat", baseRefName: "main", mergedAt: null, ...over });
const issueItem = (n, over = {}) => ({ number: n, title: `Issue ${n}`, body: "", url: `iu${n}`, author: "bob", state: "OPEN", updatedAt: "2026-01-01T00:00:00Z", labels: [], assignees: [], ...over });
const commentItem = (id, body, over = {}) => ({ id, body, url: `c${id}`, author: "carol", issueNumber: 7, number: 7, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...over });
const scenarios = [
  ["seed only", [{ prs: [prItem(1)], issues: [issueItem(2)], comments: [commentItem(3, "@botkins-agent hi")] }], { repos: ["acme/app"] }, 1],
  ["seed fires", [{ prs: [prItem(1)], issues: [issueItem(2)], comments: [commentItem(3, "@botkins-agent hi")] }], { repos: ["acme/app"], fireInitial: true }, 1],
  ["new pr", [{ prs: [prItem(1)] }, { prs: [prItem(1), prItem(2)] }], { repos: ["acme/app"], events: ["pr.opened"] }, 2],
  ["new issue", [{ issues: [issueItem(1)] }, { issues: [issueItem(1), issueItem(2)] }], { repos: ["acme/app"], events: ["issue.opened"] }, 2],
  ["new comment", [{ comments: [commentItem(1, "x")] }, { comments: [commentItem(1, "x"), commentItem(2, "y")] }], { repos: ["acme/app"], events: ["comment"] }, 2],
  ["mention in comment", [{ comments: [] }, { comments: [commentItem(5, "hey @botkins-agent")] }], { repos: ["acme/app"], events: ["mention"] }, 2],
  ["mention edited in", [{ comments: [commentItem(5, "hey")] }, { comments: [commentItem(5, "hey @botkins-agent", { updatedAt: "2026-01-02T00:00:00Z" })] }], { repos: ["acme/app"], events: ["mention"] }, 2],
  ["mention in pr body", [{ prs: [prItem(1)] }, { prs: [prItem(1, { body: "@botkins-agent look", updatedAt: "2026-01-02T00:00:00Z" })] }], { repos: ["acme/app"], events: ["mention"] }, 2],
  ["viewer mention", [{ comments: [], viewerLogin: "@colt" }, { comments: [commentItem(6, "cc @colt")], viewerLogin: "@colt" }], { repos: ["acme/app"], events: ["mention"] }, 2],
  ["review", [{ prs: [prItem(1)] }, { prs: [prItem(1, { reviewDecision: "APPROVED" })] }], { repos: ["acme/app"], events: ["pr.reviewSubmitted"] }, 2],
  ["checks failing", [{ prs: [prItem(1)] }, { prs: [prItem(1, { statusCheckRollup: [{ conclusion: "FAILURE" }] })] }], { repos: ["acme/app"], events: ["pr.checksFailed"] }, 2],
  ["merged", [{ prs: [prItem(1)] }, { prs: [prItem(1, { state: "MERGED", mergedAt: "2026-01-03T00:00:00Z" })] }], { repos: ["acme/app"], events: ["pr.merged"] }, 2],
  ["closed issue", [{ issues: [issueItem(1)] }, { issues: [issueItem(1, { state: "CLOSED" })] }], { repos: ["acme/app"], events: ["issue.closed"] }, 2],
  ["labeled", [{ issues: [issueItem(1)] }, { issues: [issueItem(1, { labels: [{ name: "bug" }] })] }], { repos: ["acme/app"], events: ["issue.labeled"] }, 2],
  ["assigned", [{ prs: [prItem(1)] }, { prs: [prItem(1, { assignees: [{ login: "z" }] })] }], { repos: ["acme/app"], events: ["assigned"] }, 2],
  ["review requested", [{ prs: [prItem(1)] }, { prs: [prItem(1, { reviewRequests: [{ login: "rev" }] })] }], { repos: ["acme/app"], events: ["pr.reviewRequested"] }, 2],
  ["unchanged", [{ prs: [prItem(1)] }, { prs: [prItem(1)] }], { repos: ["acme/app"] }, 2],
  ["legacy names", [{ prs: [prItem(1)], comments: [] }, { prs: [prItem(1), prItem(2)], comments: [commentItem(9, "@botkins-agent x")] }], { repo: "acme/app", events: ["pr_opened", "issue_comment", "bot_mentioned"] }, 2],
  ["legacy default", [{ prs: [prItem(1)] }, { prs: [prItem(1), prItem(2)] }], { repo: "acme/app" }, 2],
  ["all events", [{ prs: [prItem(1)], issues: [issueItem(2)], comments: [] }, { prs: [prItem(1, { reviewDecision: "APPROVED" }), prItem(3)], issues: [issueItem(2, { state: "CLOSED" }), issueItem(4)], comments: [commentItem(8, "@botkins-agent y")] }], { repos: ["acme/app"] }, 2],
  ["array batch", [[prItem(1)], [prItem(1), prItem(2)]], { repos: ["acme/app"], events: ["pr.opened"] }, 2], ["bad numbers", [{ prs: [prItem(1)] }, { prs: [prItem(1), { ...prItem(2), number: "x" }, { ...prItem(3), number: 1.5 }] }], { repos: ["acme/app"], events: ["pr.opened"] }, 2],
  ["third look", [{ prs: [prItem(1)] }, { prs: [prItem(1), prItem(2)] }, { prs: [prItem(1), prItem(2), prItem(3)] }], { repos: ["acme/app"], events: ["pr.opened"] }, 3],
];
for (const [name, batches, config, looks] of scenarios) {
  const { wfs, ws, fired, node, wf } = pollRun(batches, config);
  for (let n = 0; n < looks; n++) await wfs.pollGithubTriggerRepo(wf, node, "w:t:acme/app", "acme/app");
  put("poll", "pollGithubTriggerRepo", [name, { batches, config, looks }, { v: { fired, cursor: ws.state.workflowGithubCursors["w:t:acme/app"] } }]);
}

// ═══════════════════════════════ write ═══════════════════════════════

Date.now = realNow;
const outDir = join(here, "golden");
mkdirSync(outDir, { recursive: true });
// Compact JSON, compressed: the long strings in the limit cases shrink to almost nothing.
for (const [file, body] of Object.entries(files)) {
  rmSync(join(outDir, `${file}.json`), { force: true });
  writeFileSync(join(outDir, `${file}.json.gz`), gzipSync(JSON.stringify(body), { level: 9, mtime: 0 }));
}
console.log(`${total} cases in ${Object.keys(files).length} files`);
if (skipped.length) console.log(`skipped ${skipped.length}:\n  ${skipped.slice(0, 40).join("\n  ")}`);
