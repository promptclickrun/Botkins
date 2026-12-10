// Pull request presentation (src/shared/pullRequest.ts), shared with the phone, which runs these
// same cases from ../mobile/tests/pull-request-view.test.ts: states and their tones, the checks
// roll-up, review decisions, words, the timeline's order, the links a chat's card reads, and the
// bounded word diff inside a changed pair of lines.
import test from "node:test";
import assert from "node:assert/strict";
import { STATE_LOOK, CHECKS_LOOK, REVIEW_LOOK, ago, branchWords, checkDuration, checkLook, checkStatusOf, checksStateOf, conflictOf, countWords, diffStatOf, filesWords, languageOf, mergeLook, overlayRanges, pairWordDiffs, pullRequestLinksIn, pullRequestUrlOf, reviewDecisionOf, reviewEventLook, rowOf, runsByLine, stateLookOf, stateOf, timelineOf, updatedWords, wordDiff, latestTurnTexts } from "../src/shared/pullRequest.ts";

const url = "https://github.com/example/botkins/pull/42";

test("a pull request's state: open, draft, closed, merged, each with an icon, a tone and a word", () => {
  assert.equal(stateOf({ state: "open", draft: false }), "open");
  assert.equal(stateOf({ state: "open", draft: true }), "draft");
  assert.equal(stateOf({ state: "merged", draft: true }), "merged", "a merged draft is merged");
  assert.equal(stateOf({ state: "closed", draft: false }), "closed");
  assert.deepEqual(Object.fromEntries(Object.entries(STATE_LOOK).map(([key, look]) => [key, [look.icon, look.tone, look.label]])), {
    open: ["GitPullRequestArrow", "success", "Open"],
    draft: ["GitPullRequestDraft", "muted", "Draft"],
    closed: ["GitPullRequestClosed", "danger", "Closed"],
    merged: ["GitMerge", "info", "Merged"],
  });
  assert.equal(stateLookOf({ state: "open", draft: true }).label, "Draft");
});

test("a conflict shows only on an open, ready pull request, and names the base", () => {
  assert.deepEqual(conflictOf({ state: "open", draft: false, mergeable: "conflicting", base: "main" }), { icon: "TriangleAlert", tone: "danger", label: "Conflicts with main" });
  assert.equal(conflictOf({ state: "open", draft: false, mergeable: "conflicting" })?.label, "Has conflicts");
  for (const pr of [{ state: "open", draft: true, mergeable: "conflicting" }, { state: "closed", draft: false, mergeable: "conflicting" }, { state: "open", draft: false, mergeable: "mergeable" }, { state: "open", draft: false }])
    assert.equal(conflictOf(pr), null, JSON.stringify(pr));
});

test("the Summary's merge row says what GitHub knows, in plain words", () => {
  const open = { state: "open", draft: false, base: "main" };
  assert.deepEqual(mergeLook({ ...open, mergeable: "mergeable", mergeState: "clean" }), { icon: "CircleCheck", tone: "success", label: "No conflicts with main" });
  assert.equal(mergeLook({ ...open, mergeable: "conflicting" })?.label, "Conflicts with main");
  assert.equal(mergeLook({ ...open, mergeable: "mergeable", mergeState: "behind" })?.label, "Behind main");
  assert.equal(mergeLook({ ...open, mergeable: "mergeable", mergeState: "blocked" })?.label, "Blocked until its rules are met");
  assert.equal(mergeLook({ ...open, mergeable: "unknown" })?.label, "Checking for conflicts");
  assert.equal(mergeLook({ ...open, draft: true, mergeable: "mergeable" })?.label, "Draft: not ready to merge");
  assert.equal(mergeLook({ state: "merged", draft: false, base: "main" })?.label, "Merged into main");
  assert.equal(mergeLook({ state: "closed", draft: false })?.label, "Closed without merging");
  assert.equal(mergeLook(open), null, "an older computer sends no mergeability");
});

test("each check result maps to one of seven statuses, with a link-aware word for workflow approval", () => {
  const cases = {
    success: "success", failure: "failure", error: "failure", "timed out": "failure", "startup failure": "failure", stale: "failure",
    cancelled: "cancelled", skipped: "skipped", neutral: "neutral", "action required": "action-required",
    "in progress": "pending", queued: "pending", requested: "pending", waiting: "pending", pending: "pending", expected: "pending",
    completed: "neutral", unknown: "neutral", "": "neutral",
  };
  for (const [result, status] of Object.entries(cases)) assert.equal(checkStatusOf(result), status, result);
  assert.deepEqual(checkLook({ result: "success" }), { icon: "CircleCheck", tone: "success", label: "Passed" });
  assert.deepEqual(checkLook({ result: "failure" }), { icon: "CircleX", tone: "danger", label: "Failed" });
  assert.deepEqual(checkLook({ result: "in progress" }), { icon: "LoaderCircle", tone: "warning", label: "Running" });
  assert.equal(checkLook({ result: "action required" }).label, "Waiting for action");
  assert.equal(checkLook({ result: "action required", url: "https://github.com/o/r/actions/runs/12" }).label, "Waiting for approval");
  for (const result of ["cancelled", "skipped", "neutral"]) assert.equal(checkLook({ result }).tone, "muted");
});

test("the roll-up: any failure or cancel fails, anything running is pending, else passing; nothing to say is null", () => {
  const checks = (...results) => results.map((result, i) => ({ name: "c" + i, result }));
  assert.equal(checksStateOf([]), null);
  assert.equal(checksStateOf(checks("success", "in progress", "failure")), "failing");
  assert.equal(checksStateOf(checks("success", "cancelled")), "failing");
  assert.equal(checksStateOf(checks("success", "queued")), "pending");
  assert.equal(checksStateOf(checks("success", "action required")), "pending");
  assert.equal(checksStateOf(checks("success", "skipped")), "passing");
  assert.equal(checksStateOf(checks("skipped", "neutral")), null);
  assert.deepEqual(Object.values(CHECKS_LOOK).map((look) => look.tone), ["success", "danger", "warning"]);
});

test("review decisions read the computer's words, old and new", () => {
  assert.equal(reviewDecisionOf("approved"), "approved");
  assert.equal(reviewDecisionOf("changes requested"), "changes-requested");
  assert.equal(reviewDecisionOf("review required"), "review-required");
  assert.equal(reviewDecisionOf("no review decision"), null);
  assert.equal(reviewDecisionOf(undefined), null);
  assert.deepEqual(REVIEW_LOOK.approved, { icon: "UserCheck", tone: "success", label: "Approved" });
  assert.deepEqual(REVIEW_LOOK["changes-requested"], { icon: "UserRoundX", tone: "warning", label: "Changes requested" });
  assert.deepEqual(REVIEW_LOOK["review-required"], { icon: "UserRound", tone: "muted", label: "Waiting for review" });
  assert.equal(reviewEventLook("approved").label, "approved");
  assert.equal(reviewEventLook("changes requested").label, "requested changes");
  assert.equal(reviewEventLook("commented").label, "reviewed");
  assert.equal(reviewEventLook("dismissed").tone, "muted");
});

test("diff stat, counts, branches and times in plain words", () => {
  assert.deepEqual(diffStatOf({ files: [{ additions: 2, deletions: 4 }, { additions: 9, deletions: 0 }] }), { additions: 11, deletions: 4, files: 2 });
  assert.deepEqual(diffStatOf({ files: [{ additions: 1, deletions: 0 }], additions: 1200, deletions: 30, changedFiles: 140 }), { additions: 1200, deletions: 30, files: 140 }, "GitHub's own totals win over a shortened list");
  assert.deepEqual([0, 7, 999, 1000, 1250, 15_400, 2_000_000].map(countWords), ["0", "7", "999", "1k", "1.3k", "15k", "2M"]);
  assert.equal(filesWords(1), "1 file");
  assert.equal(filesWords(3), "3 files");
  assert.equal(branchWords({ base: "main", head: "fix/x" }), "main ← fix/x");
  assert.equal(branchWords({ base: "main", head: "fix/x" }, "row"), "fix/x → main");
  assert.equal(branchWords({ base: "main" }), "");
  const now = Date.parse("2026-12-09T12:00:00Z");
  assert.deepEqual(["2026-12-09T11:59:40Z", "2026-12-09T11:55:00Z", "2026-12-09T09:00:00Z", "2026-12-07T12:00:00Z", "2026-10-01T12:00:00Z", "2025-10-01T12:00:00Z", "nonsense", undefined].map((at) => ago(at, now)),
    ["now", "5m", "3h", "2d", "Oct 1", "Oct 1, 2025", "", ""]);
  assert.deepEqual(["2026-12-09T11:59:40Z", "2026-12-09T09:00:00Z", "2026-10-01T12:00:00Z", undefined].map((at) => updatedWords(at, now)), ["Updated just now", "Updated 3h ago", "Updated Oct 1", ""]);
  assert.equal(checkDuration({ startedAt: "2026-12-09T12:00:00Z", completedAt: "2026-12-09T12:00:42Z" }), "42s");
  assert.equal(checkDuration({ startedAt: "2026-12-09T12:00:00Z", completedAt: "2026-12-09T12:03:05Z" }), "3m 5s");
  assert.equal(checkDuration({ startedAt: "2026-12-09T12:00:00Z", completedAt: "2026-12-09T13:02:00Z" }), "1h 2m");
  assert.equal(checkDuration({ startedAt: "2026-12-09T12:00:00Z" }), undefined, "a running check has no duration yet");
  assert.equal(checkDuration({ startedAt: "0001-01-01T00:00:00Z", completedAt: "2026-12-09T12:00:00Z" }), undefined, "GitHub's unset time");
});

test("the timeline puts the description first, then comments, reviews and commits by time", () => {
  const pr = {
    author: "mira", createdAt: "2026-12-01T10:00:00Z", body: "Why",
    timeline: [
      { kind: "review", author: "lee", at: "2026-12-03T10:00:00Z", body: "", state: "approved" },
      { kind: "commit", author: "mira", at: "2026-12-01T11:00:00Z", title: "First", sha: "a1" },
      { kind: "comment", author: "lee", at: "2026-12-02T10:00:00Z", body: "Hm" },
      { kind: "commit", author: "mira", at: "2026-12-02T10:00:00Z", title: "Same time keeps its place", sha: "b2" },
      { kind: "comment", author: "x", at: "not a time", body: "Undated goes last" },
    ],
  };
  assert.deepEqual(timelineOf(pr).map((item) => item.kind + ":" + (item.kind === "commit" ? item.title : item.body)),
    ["description:Why", "commit:First", "comment:Hm", "commit:Same time keeps its place", "review:", "comment:Undated goes last"]);
  assert.deepEqual(timelineOf({ createdAt: "2026-12-01T10:00:00Z", body: "" }).map((item) => item.kind), ["description"], "an empty description still opens the timeline");
  assert.deepEqual(timelineOf({ body: "x" }).length, 1, "an older computer sends no timeline");
});

test("a chat's card reads the newest few distinct github.com pull requests named in its messages", () => {
  for (const suffix of ["", "/", "/files", "/commits/", "#issuecomment-2", "/files#diff-abc"])
    assert.deepEqual(pullRequestUrlOf(url + suffix), { url, repository: "example/botkins", number: 42 });
  for (const other of [url + "/merge", url.replace("pull", "issues"), url.replace("42", "0"), url.replace("github.com", "github.com.evil.test"), url.replace("https:", "http:"), url.replace("botkins", "..")])
    assert.equal(pullRequestUrlOf(other), null, other);
  const texts = [
    "Opened " + url + ".",
    "See (https://github.com/example/botkins/pull/7/files) and https://github.com/example/botkins/pull/42#issuecomment-1",
    "Not these: https://github.com/example/botkins/issues/9 http://github.com/example/botkins/pull/8 https://gitlab.com/a/b/pull/3",
    "[the fix](https://github.com/acme/api/pull/310), then <https://github.com/acme/api/pull/311>",
  ];
  assert.deepEqual(pullRequestLinksIn(texts), ["https://github.com/acme/api/pull/311", "https://github.com/acme/api/pull/310", url]);
  assert.deepEqual(pullRequestLinksIn(texts, 5), ["https://github.com/acme/api/pull/311", "https://github.com/acme/api/pull/310", url, "https://github.com/example/botkins/pull/7"]);
  assert.deepEqual(pullRequestLinksIn([]), []);
  assert.deepEqual(pullRequestLinksIn(["x".repeat(300_000) + " " + url]), [url], "a long message is still read");
});

test("word diff marks only what changed inside a pair of lines, trimmed and merged", () => {
  assert.deepEqual(wordDiff("const a = getUser(id);", "const a = getUser(id, cache);"), { old: [], next: [{ start: 20, end: 27 }] });
  assert.deepEqual(wordDiff("return total + tax;", "return total - tax;"), { old: [{ start: 13, end: 14 }], next: [{ start: 13, end: 14 }] });
  assert.equal(wordDiff("same", "same"), null, "nothing changed");
});

test("word diff is bounded: few ranges, a coverage cap, long lines and a comparison budget", () => {
  assert.equal(wordDiff("alpha beta gamma delta", "one two three four"), null, "a rewritten line is shown whole");
  assert.equal(wordDiff("a b c d e f g h i j k l", "a X c Y e Z g W i V k U"), null, "more than four ranges");
  assert.equal(wordDiff("x".repeat(1001), "y".repeat(1001)), null, "a line over 1,000 characters");
  const rows = [
    { kind: "hunk", text: "@@ -1,3 +1,3 @@" },
    { kind: "del", text: "-const a = getUser(id);" },
    { kind: "del", text: "-return total + tax;" },
    { kind: "add", text: "+const a = getUser(id, cache);" },
    { kind: "add", text: "+return total - tax;" },
    { kind: "context", text: " done();" },
    { kind: "add", text: "+lonely();" },
  ];
  const marks = pairWordDiffs(rows);
  assert.deepEqual([...marks.keys()].sort(), [2, 3, 4], "pairs in order inside each change block; a lone add is not compared");
  assert.deepEqual(marks.get(3), [{ start: 20, end: 27 }], "ranges are inside the line's text, after its sign");
  const many = [];
  for (let i = 0; i < 1500; i++) many.push({ kind: "del", text: "-value = " + i + ";" });
  for (let i = 0; i < 1500; i++) many.push({ kind: "add", text: "+value = " + (i + 1) + ";" });
  const counted = pairWordDiffs(many);
  assert.ok(counted.size <= 2000, "at most 1,000 comparisons");
  assert.ok(![...counted.keys()].some((index) => index >= 1000 && index < 1500), "pairs past the budget are left plain");
});

test("highlighted runs split by line, and changed ranges laid over them", () => {
  const runs = [{ text: "const", scope: "keyword" }, { text: " a = 1;\nlet" }, { text: " b", scope: "variable" }, { text: "\n" }];
  assert.deepEqual(runsByLine(runs), [[{ text: "const", scope: "keyword" }, { text: " a = 1;" }], [{ text: "let" }, { text: " b", scope: "variable" }], []]);
  assert.deepEqual(overlayRanges([{ text: "const", scope: "keyword" }, { text: " a = 1;" }], [{ start: 3, end: 7 }]), [
    { text: "con", scope: "keyword" }, { text: "st", scope: "keyword", changed: true }, { text: " a", changed: true }, { text: " = 1;" },
  ]);
  assert.deepEqual(overlayRanges([], []), []);
  assert.equal(languageOf("src/app/Thing.tsx"), "typescript");
  assert.equal(languageOf("scripts/run.mjs"), "javascript");
  assert.equal(languageOf("Dockerfile"), "dockerfile");
  assert.equal(languageOf("notes/README"), undefined);
});

test("a card row shows checks and review only while open, and reads as one sentence", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  const pr = { number: 42, title: "Fix it", url, state: "open", draft: false, head: "fix", base: "main", updatedAt: "2026-12-09T09:00:00Z", body: "", createdAt: "", summary: "Failing", review: "approved",
    checks: [{ name: "a", result: "failure" }], files: [{ path: "a", additions: 3, deletions: 1 }], mergeable: "conflicting" };
  const row = rowOf(pr, now);
  assert.deepEqual([row.state.label, row.conflict?.label, row.checks?.label, row.review?.label, row.repository, row.branches, row.updated], ["Open", "Conflicts with main", "Some checks failed", "Approved", "example/botkins", "fix → main", "3h"]);
  assert.deepEqual(row.stat, { additions: 3, deletions: 1, files: 1 });
  assert.equal(row.spoken, "Pull request 42, Fix it, Open, Conflicts with main, Some checks failed, Approved, example/botkins");
  const merged = rowOf({ ...pr, state: "merged" }, now);
  assert.deepEqual([merged.state.label, merged.conflict, merged.checks, merged.review], ["Merged", null, null, null]);
});

test("the rail's pull requests are the latest turn's: the person's newest message and what followed", () => {
  const messages = [
    { role: "user", text: "see https://github.com/example/app/pull/1" },
    { role: "assistant", text: "Read it." },
    { role: "user", text: "now compare https://github.com/example/app/pull/2" },
    { role: "assistant", text: "Done, and it builds on https://github.com/example/app/pull/3." },
  ];
  assert.deepEqual(latestTurnTexts(messages), [messages[2].text, messages[3].text]);
  assert.deepEqual(pullRequestLinksIn(latestTurnTexts(messages)), ["https://github.com/example/app/pull/3", "https://github.com/example/app/pull/2"], "the earlier turn's pull request is not in the rail");
  // A newer turn that names none: nothing shows.
  assert.deepEqual(pullRequestLinksIn(latestTurnTexts([...messages, { role: "user", text: "thanks" }, { role: "assistant", text: "Any time." }])), []);
  // A chat that begins with the bot has one turn: all of it.
  assert.deepEqual(latestTurnTexts([{ role: "assistant", text: "hello" }, { role: "assistant" }]), ["hello", ""]);
  assert.deepEqual(latestTurnTexts([]), []);
});
