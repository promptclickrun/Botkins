// Writes the golden vectors the Rust tests replay: node tests/generate.mjs
// Every answer comes from the JavaScript modules in desktop/desktop, run as they are.
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const host = resolve(here, "../../../../desktop/desktop");
const NOW = 1_700_000_000_000;
Date.now = () => NOW;
const load = (file) => import(pathToFileURL(join(host, file)).href);
const jobs = await load("jobs.mjs");
const projects = await load("projects.mjs");
const coordinator = await load("coordinator.mjs");
const folders = await load("link/project-folders.mjs");
const prUrl = await load("link/pr-url.mjs");
const methods = await load("link/methods.mjs");

const cases = [];
const record = (fn, call, ...args) => {
  const copy = JSON.parse(JSON.stringify(args));
  let out;
  try {
    const value = call(...JSON.parse(JSON.stringify(args)));
    out = value === undefined ? {} : { ok: JSON.parse(JSON.stringify(value)) };
  } catch (error) {
    out = { error: String(error.message) };
  }
  cases.push({ fn, args: copy, ...out });
};
const each = (fn, call, lists) => lists.forEach((args) => record(fn, call, ...args));

each("topicOf", jobs.topicOf, [
  ["Fix the login bug"], [""], ["   "], ["Ünïcode ✓ café résumé naïve"], ["a".repeat(100)], ["..!!"], ["Fix: Foo/Bar baz qux quux corge grault garply waldo fred"],
  ["x\ny"], ["ＦＵＬＬ width ｔｅｘｔ"], ["ß straße"], ["one-two three_four"], ["12 34 56 78 90 12 34 56 78 90 12 34"], ["日本語のプロンプト"], ["Add a feature — now!"],
]);
each("branchFor", jobs.branchFor, [["Fix the login bug"], ["Fix the login bug", "feature/{topic}"], ["Fix", "{topic}-x"], ["Fix", "no-topic"], ["Fix", "a/{topic}/{topic}"]]);
const config = (value) => [value];
each("parseConfig", jobs.parseConfig, [
  [null], ["{"], ['{"setup":["npm i"]}'], ['{"setup":"npm i"}'], ['{"setup-worktree-unix":["a","b"],"branch":"x/{topic}"}'], ['{"setup-worktree":[" a "]}'], ['{"setup":[""]}'],
  ['{"branch":"bad"}'], ['{"branch":"a b/{topic}"}'], ['{"branch":"a..b/{topic}"}'], ['{"branch":"/{topic}"}'], ['{"branch":"{topic}.lock"}'], ['{"branch":"a@{x}/{topic}"}'],
  ['{"setup":[1]}'], ["[]"], ["null"], ["{}"], [JSON.stringify({ setup: Array.from({ length: 30 }, (_, i) => "c" + i) })], [JSON.stringify({ setup: ["x".repeat(1001)] })], ['{"setup":["a\\u0000b"]}'],
  [JSON.stringify({ setup: ["echo ✓", "make"], branch: "bots/{topic}" })], ['{"setup":{"a":1}}'], ['{"branch":7}'],
]);
each("parseMergeTree", jobs.parseMergeTree, [[0, ""], [1, "abc\na\nb\n\nmsg"], [2, ""], [1, "abc"], [1, "abc\na\na\nb"], [1, "abc\n\nrest"], [1, ""], [128, "x"]]);
each("parseNumstat", jobs.parseNumstat, [
  ["1\t2\ta.txt\0"], ["-\t-\tbin.png\0"], ["3\t0\t\0old\0new\0"], [""], [null], ["1\t1\ta\nb.txt\0"], ["x\ty\tz\0"], ["10\t20\tp\0 \t \tq\0"],
]);
each("githubRepoOf", jobs.githubRepoOf, [
  ["https://github.com/o/r.git"], ["https://user@github.com/o/r"], ["ssh://git@github.com/o/r"], ["ssh://git@github.com:22/o/r.git"], ["git@github.com:o/r.git"], ["git@github.com:o/r/"],
  ["https://gitlab.com/o/r"], ["https://github.com/./r"], ["https://github.com/o/.."], [" https://github.com/o/r "], [null], ["https://github.com/o/r/pull/3"], ["git@github.com:o/re.po.git"],
]);
each("pullRequestUrlOf", jobs.pullRequestUrlOf, [
  ["see https://github.com/o/r/pull/12 and more"], ["no link"], [null], ["https://github.com/o/r/pull/x"], ["http://github.com/o/r/pull/1"], ["https://github.com/o/r/pull/12/files"],
]);
each("pullRequestNumberOf", jobs.pullRequestNumberOf, [["https://github.com/o/r/pull/12"], ["12"], [" 7 "], ["x"], [null], ["https://github.com/o/r/pull/12/files"], ["007"], [""]]);
each("mergeMethodFlag", jobs.mergeMethodFlag, [
  [null], [{}], [{ viewerDefaultMergeMethod: "squash", squashMergeAllowed: true }], [{ viewerDefaultMergeMethod: "SQUASH", squashMergeAllowed: false, mergeCommitAllowed: true }],
  [{ viewerDefaultMergeMethod: " rebase ", rebaseMergeAllowed: true }], [{ viewerDefaultMergeMethod: "MERGE", mergeCommitAllowed: false, squashMergeAllowed: true }],
  [{ squashMergeAllowed: true }], [{ rebaseMergeAllowed: true }], [{ squashMergeAllowed: true, mergeCommitAllowed: true }], [{ rebaseMergeAllowed: true, squashMergeAllowed: true }],
  [{ mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true }], [7], ["x"],
]);
each("isBranchRuleRefusal", jobs.isBranchRuleRefusal, [
  ["Repository rule violations found"], ["merge conflict: policy prohibits"], ["Pull request is not mergeable: the base branch policy prohibits the merge"], ["required review"],
  ["Code owner review"], ["CodeOwner"], ["nothing"], [null], ["protected branch hook declined"], ["At least 1 approving review is required"], ["pull_request rule"],
]);
const merged = (list) => [JSON.stringify(list)];
each("parseMergedPrs", jobs.parseMergedPrs, [
  ["not json"], [""], [null], ["{}"], ["[]"],
  merged([{ url: "https://github.com/o/r/pull/1", mergeCommit: { oid: "abc " }, headRefOid: " def", mergedAt: "2024-01-01T00:00:00Z" }, { url: "https://github.com/o/r/pull/2", mergeCommit: "xyz", mergedAt: "2024-02-01T00:00:00Z" }]),
  merged([{ url: "bad" }, { mergeCommit: "only" }, null, 5, { url: "https://github.com/o/r/pull/9", mergedAt: "bad date" }]),
  merged([{ url: "https://github.com/o/r/pull/3", mergedAt: "2024-01-01T00:00:00Z" }, { url: "https://github.com/o/r/pull/4", mergedAt: "2024-01-01T00:00:00Z" }, { url: "https://github.com/o/r/pull/5" }]),
]);
each("parsePrView", jobs.parsePrView, [
  ["not json"], ["[]"], ["null"], [JSON.stringify({ state: " merged ", url: "https://github.com/o/r/pull/3", mergeCommit: { oid: "abc" }, headRefOid: "def", headRefName: "b", isCrossRepository: true })],
  [JSON.stringify({ state: 5, isCrossRepository: false })], ["{}"], [JSON.stringify({ url: "x", headRefName: "  " })],
]);
const res = (code, stdout, stderr) => [{ code, stdout, stderr }];
each("parsePullRequestChecks", jobs.parsePullRequestChecks, [
  res(0, "[]", ""), res(1, "", "no required checks reported"), res(0, "", ""), res(8, "", ""), res(1, "", "2 failing checks"), res(1, "", "GraphQL: failed"), res(4, "", "boom"), res(4, "", ""),
  res(0, JSON.stringify([{ name: "a", bucket: "pass" }, { name: "b", state: "SKIPPED", bucket: "skipping" }]), ""),
  res(1, JSON.stringify([{ name: "a", bucket: "fail", state: "FAILURE", description: "d", link: "http://l" }, { name: "b", bucket: "pending" }]), ""),
  res(8, JSON.stringify([{ name: "a", state: "IN_PROGRESS" }, { name: "", state: "QUEUED" }]), ""),
  res(8, JSON.stringify([{ name: "a", state: "SUCCESS" }]), ""),
  res(1, JSON.stringify(Array.from({ length: 14 }, (_, i) => ({ name: "n" + i, state: "ERROR" }))), ""),
  res(1, "[bad", "no checks reported"), [null], [{}],
]);
each("titleOf", jobs.titleOf, [["Fix the thing"], ["  line one\nline two"], ["x".repeat(81)], ["x".repeat(80)], [""], ["🙂".repeat(40)], ["é".repeat(90)]]);
each("catchUpPrompt", jobs.catchUpPrompt, [[{ base: "main", branch: "botkins/x" }, []], [{ base: "main", branch: "botkins/x" }, ["a.txt", "b.txt"]], [{ base: "main", branch: "b" }, null]]);

each("parseStatus", projects.parseStatus, [
  ["## main...origin/main [ahead 2, behind 3]\0 M a.txt\0?? b.txt\0A  c.txt\0"], ["## No commits yet on main\0"], ["## main\0R  new.txt\0old.txt\0 D gone.txt\0"], ["## HEAD (no branch)\0"],
  ["## main...origin/main [gone]\0"], ["## main...origin/main [behind 1]\0MM both.txt\0"], [""], ["## feature/x...origin/feature/x [ahead 1]\0AM added.txt\0"],
]);
each("migrateProject", projects.migrateProject, [
  [{ id: "p", name: "N", path: "/a/b", lastUsed: 5 }], [{ id: "p", name: "N" }], [{ id: "p", folders: ["/a", "/a/", "rel", 5, "/b/../c"], folder: "/z" }],
  [{ id: "p", folder: "/a", mode: "plan", todos: "no", artifacts: ["x", 4, "x", "y"] }], [{ id: "p", mode: "other", artifacts: [] }],
  [{ id: "p", coordinatorBotId: "bot1", brief: { text: "t" } }], [{ id: "p", coordinator: { botId: 5 }, brief: "x" }], [{ id: "p", coordinator: "x", coordinatorBotId: "b" }],
  [{ id: "p", folders: Array.from({ length: 20 }, (_, i) => "/f" + i) }], [{ id: "p", description: null }],
]);
each("repositoryName", folders.repositoryName, [
  ["owner/repo"], ["https://github.com/o/r.git"], ["git@github.com:o/r.git"], ["ssh://git@github.com/o/r"], ["https://github.com/o/r/"], [" o/r "], ["o/r/s"], ["o"], [5], ["o/.git"], ["o/-r"], ["o/r."], ["-o/r"], ["o/" + "r".repeat(101)], ["x".repeat(513)], ["HTTPS://GITHUB.COM/o/R"], [""],
]);
each("changedFolders", folders.changedFolders, [
  [["/a"], "add", "/b"], [["/a"], "add", "/a"], [Array.from({ length: 12 }, (_, i) => "/f" + i), "add", "/z"], [["/a", "/b"], "default", "/b"], [["/a", "/b"], "remove", "/a"], [["/a"], "remove", "/q"],
  [["/a"], "bogus", "/a"], [["/a"], "default", "/a"],
]);
each("pullRequestUrl", prUrl.pullRequestUrl, [
  ["https://github.com/o/r/pull/12"], ["https://github.com/o/r/pull/12/files#diff"], ["https://github.com/O/R/PULL/12/commits/"], ["https://github.com/o/r/pull/012"], ["https://github.com/o/../pull/1"], ["https://github.com/o/r/pull/1234567890"],
  ["http://github.com/o/r/pull/1"], [7], [null], ["https://github.com/o/r/pull/1#"], ["https://github.com/o/r/pull/1 x"], ["https://github.com/" + "o".repeat(40) + "/r/pull/1"],
]);
each("projectPromptOptions", methods.projectPromptOptions, [
  [null], [[]], ["x"], [{ prompt: "p", botId: "b", from: { kind: "bot" }, agentOrigin: {}, author: {}, turn: 1, topic: "t", handoffFrom: 1, where: "chat" }], [{ from: { kind: "agent" } }], [{ from: 5, prompt: "q" }],
]);
const names = (id) => "bot:" + id;
each("cardText", (card) => coordinator.cardText(card, names), [
  [{ kind: "thread", state: "started", title: "T", botId: "b1", branch: "br" }], [{ kind: "thread", state: "done", title: "T" }],
  [{ kind: "task", state: "review", needsYou: true, title: "T", stage: "qa", botId: "b" }], [{ kind: "task", state: "review", title: "T" }], [{ kind: "epic", state: "doing", title: "E", summary: "S" }],
  [{ kind: "task", state: "done", title: "T", history: [{ state: "doing", stage: "dev" }, { state: "review" }, { state: "done" }] }], [{ kind: "task", state: "x", title: "T", history: [{ state: "only" }] }],
]);

mkdirSync(join(here, "golden"), { recursive: true });
writeFileSync(join(here, "golden/pure.json"), JSON.stringify({ now: NOW, cases }) + "\n");
console.log(cases.length + " cases");
