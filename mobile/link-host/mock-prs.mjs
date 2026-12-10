// The demo's gh answers. These pass through the same parser and limits as a real tool result.
// Between them the pull requests show every state the panels draw: open, draft, conflicting,
// merged and closed; checks passing, failing, running and waiting for approval; approved, changes
// requested and waiting for review; and a timeline of comments, reviews and commits.
const repo = "example/botkins";
const at = (day, hour, minute = 0) => new Date(Date.UTC(2026, 10, day, hour, minute)).toISOString();
const run = (name, conclusion, started, seconds, more = {}) => ({
  __typename: "CheckRun", name, workflowName: "CI", status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion: conclusion ?? "",
  startedAt: started, completedAt: conclusion ? new Date(Date.parse(started) + seconds * 1000).toISOString() : "0001-01-01T00:00:00Z",
  detailsUrl: "https://github.com/" + repo + "/actions/runs/" + (9000 + name.length) + "/job/" + (100 + seconds), ...more,
});

// Patches, as GitHub's files API gives them: each starts at a hunk header.
const tokenPatch = [
  "@@ -1,14 +1,20 @@",
  ' import { fetchToken } from "./fetch";',
  " ",
  "-let renewing: Promise<string> | null = null;",
  "+const renewing = new Map<string, Promise<string>>();",
  " ",
  "-export async function token(server: string) {",
  "-  return fetchToken(server);",
  "+export async function token(server: string, force = false) {",
  "+  const running = renewing.get(server);",
  "+  if (running && !force) return running;",
  "+  const next = fetchToken(server).finally(() => renewing.delete(server));",
  "+  renewing.set(server, next);",
  "+  return next;",
  " }",
  " ",
  " // Tokens last an hour; renew five minutes early.",
  "-export const RENEW_BEFORE_MS = 60 * 1000;",
  "+export const RENEW_BEFORE_MS = 5 * 60 * 1000;",
  " ",
  " export function expiresSoon(expiresAt: number, now = Date.now()) {",
  "   return expiresAt - now < RENEW_BEFORE_MS;",
  " }",
].join("\n");
const testPatch = [
  "@@ -0,0 +1,9 @@",
  '+import { test } from "node:test";',
  '+import assert from "node:assert/strict";',
  '+import { token } from "./token";',
  "+",
  '+test("two callers share one renewal", async () => {',
  '+  const [a, b] = await Promise.all([token("s"), token("s")]);',
  "+  assert.equal(a, b);",
  "+});",
  "+",
].join("\n");
const readmePatch = "@@ -1 +1,2 @@\n Botkins\n+Ready for review.";
// A long, generated change: enough lines to scroll and to show that the list stays smooth.
const FIXTURE_ROWS = 1200;
const fixturePatch = [
  "@@ -1," + (FIXTURE_ROWS + 2) + " +1," + (FIXTURE_ROWS + 2) + " @@",
  " export const fixtures = [",
  ...Array.from({ length: FIXTURE_ROWS }, (_, i) => '-  [' + i + ', "item-' + i + '", ' + (i % 7) + "],"),
  ...Array.from({ length: FIXTURE_ROWS }, (_, i) => '+  [' + i + ', "item-' + i + '", ' + ((i * 3) % 7) + "],"),
  " ];",
].join("\n");
const stat = (patch) => ({ additions: patch.split("\n").filter((line) => line.startsWith("+")).length, deletions: patch.split("\n").filter((line) => line.startsWith("-")).length });
const file = (path, patch) => ({ path, patch, ...stat(patch) });

const pulls = [
  {
    number: 42, title: "Share one in-flight token renewal per server", state: "OPEN", isDraft: false, author: "mira-bot", head: "share-token-renewal",
    createdAt: "2026-11-20T12:00:00Z", updatedAt: "2026-11-21T13:00:00Z", reviewDecision: "APPROVED", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
    body: "Two requests that both find an expired token now wait for **one** renewal instead of starting two.\n\n- `token()` keeps the running renewal per server\n- renews five minutes early\n- adds a test",
    labels: [{ name: "performance", color: "0E8A16" }, { name: "auth", color: "1D76DB" }],
    reviewRequests: [],
    checks: [run("Unit tests", "SUCCESS", at(21, 12, 40), 134), run("Lint", "SUCCESS", at(21, 12, 40), 38), run("Build", "SUCCESS", at(21, 12, 41), 251)],
    files: [file("src/auth/token.ts", tokenPatch), file("src/auth/token.test.ts", testPatch), file("README.md", readmePatch), file("src/data/fixtures.ts", fixturePatch)],
    comments: [
      { author: { login: "lee" }, body: "Does this also cover the phone's own renewals?", createdAt: at(20, 15) },
      { author: { login: "mira-bot" }, body: "Yes: both go through `token()`. I added a test for two callers.", createdAt: at(20, 16) },
    ],
    reviews: [{ author: { login: "lee" }, body: "Looks good. Thanks for the test.", state: "APPROVED", submittedAt: at(21, 13) }],
    commits: [
      { oid: "4f1c2aa9e0d34b6f8a1b2c3d4e5f60718293a4b5", messageHeadline: "Share one renewal per server", committedDate: at(20, 12, 30), authors: [{ login: "mira-bot" }] },
      { oid: "8b2e9d0c1a3f4e5d6c7b8a9f0e1d2c3b4a596877", messageHeadline: "Renew five minutes early", committedDate: at(20, 14), authors: [{ login: "mira-bot" }] },
      { oid: "c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6", messageHeadline: "Test two callers", committedDate: at(20, 16, 30), authors: [{ login: "mira-bot" }] },
    ],
  },
  {
    number: 41, title: "Pricing page: final copy pass", state: "OPEN", isDraft: true, author: "quill-bot", head: "pricing-copy",
    createdAt: "2026-11-19T09:00:00Z", updatedAt: "2026-11-21T10:30:00Z", reviewDecision: "REVIEW_REQUIRED", mergeable: "MERGEABLE", mergeStateStatus: "DRAFT",
    body: "Still working on the FAQ.", labels: [{ name: "copy", color: "FBCA04" }],
    reviewRequests: [{ login: "lee" }, { name: "Design", slug: "design" }],
    checks: [run("Unit tests", null, at(21, 10, 25), 0), { __typename: "CheckRun", name: "Deploy preview", status: "QUEUED", conclusion: "", startedAt: "0001-01-01T00:00:00Z" }],
    files: [file("site/pricing.md", "@@ -3,3 +3,3 @@\n ## Plans\n-Pick the plan that fits your team best.\n+Pick the plan that fits your team.\n Every plan includes the phone app.")],
    comments: [], reviews: [],
    commits: [{ oid: "d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0", messageHeadline: "Tighten pricing copy", committedDate: at(21, 10, 20), authors: [{ login: "quill-bot" }] }],
  },
  {
    number: 43, title: "Move settings to one file", state: "OPEN", isDraft: false, author: "mira-bot", head: "settings-one-file",
    createdAt: "2026-11-18T08:00:00Z", updatedAt: "2026-11-21T09:15:00Z", reviewDecision: "CHANGES_REQUESTED", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY",
    body: "Puts every setting in `settings.json`.", labels: [{ name: "refactor", color: "C5DEF5" }],
    reviewRequests: [],
    checks: [
      run("Unit tests", "FAILURE", at(21, 9), 92), run("Lint", "SUCCESS", at(21, 9), 31),
      { __typename: "CheckRun", name: "Deploy", workflowName: "Deploy", status: "COMPLETED", conclusion: "ACTION_REQUIRED", detailsUrl: "https://github.com/" + repo + "/actions/runs/9100" },
      run("Docs", "SKIPPED", at(21, 9), 0),
    ],
    files: [file("src/settings.ts", "@@ -1,4 +1,4 @@\n-import { load } from \"./config\";\n+import { load } from \"./settings-file\";\n \n export const settings = load();\n-export const theme = settings.theme ?? \"light\";\n+export const theme = settings.theme ?? \"system\";")],
    comments: [{ author: { login: "lee" }, body: "This conflicts with the theme change on `main`.", createdAt: at(21, 9, 10) }],
    reviews: [{ author: { login: "lee" }, body: "Please keep the old file readable for one release.", state: "CHANGES_REQUESTED", submittedAt: at(21, 9, 12) }],
    commits: [{ oid: "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4", messageHeadline: "Move settings", committedDate: at(18, 8), authors: [{ login: "mira-bot" }] }],
  },
  {
    number: 39, title: "Compress hero images", state: "MERGED", isDraft: false, author: "mira-bot", head: "compress-hero",
    createdAt: "2026-11-15T12:00:00Z", updatedAt: "2026-11-16T13:00:00Z", mergedAt: "2026-11-16T13:00:00Z", reviewDecision: "APPROVED", mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN",
    body: "Hero images are 60% smaller.", labels: [], reviewRequests: [],
    checks: [run("Unit tests", "SUCCESS", at(16, 12), 120)],
    files: [file("README.md", readmePatch)],
    comments: [], reviews: [{ author: { login: "lee" }, body: "", state: "APPROVED", submittedAt: at(16, 12, 50) }],
    commits: [{ oid: "f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5", messageHeadline: "Compress hero images", committedDate: at(15, 12), authors: [{ login: "mira-bot" }] }],
  },
  {
    number: 37, title: "Try a darker footer", state: "CLOSED", isDraft: false, author: "mira-bot", head: "dark-footer",
    createdAt: "2026-11-10T12:00:00Z", updatedAt: "2026-11-12T13:00:00Z", closedAt: "2026-11-12T13:00:00Z", reviewDecision: "", mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN",
    body: "", labels: [], reviewRequests: [], checks: [],
    files: [file("site/footer.css", "@@ -1,3 +1,3 @@\n footer {\n-  background: #f4f1ec;\n+  background: #2b2622;\n }")],
    comments: [{ author: { login: "lee" }, body: "Let's keep the light one.", createdAt: at(12, 12) }], reviews: [], commits: [],
  },
].map((pull) => ({
  ...pull,
  url: "https://github.com/" + repo + "/pull/" + pull.number,
  author: { login: pull.author }, baseRefName: "main", headRefName: pull.head,
  statusCheckRollup: pull.checks,
  files: pull.files.map(({ path, additions, deletions }) => ({ path, additions, deletions })),
  patches: pull.files,
  additions: pull.files.reduce((sum, item) => sum + item.additions, 0),
  deletions: pull.files.reduce((sum, item) => sum + item.deletions, 0),
  changedFiles: pull.files.length,
}));

export async function demoGitHub(args) {
  if (args[1] === "list") {
    const query = args.find((arg) => arg.startsWith("--search="))?.slice(9).toLowerCase() ?? "";
    return JSON.stringify(pulls.filter((pull) => pull.title.toLowerCase().includes(query)));
  }
  if (args[1] === "view" && (!args.includes("--repo") || args.includes("github.com/" + repo))) {
    const pull = pulls.find((item) => item.number === Number(args[2]));
    if (pull) return JSON.stringify(pull);
  }
  const files = pulls.find((item) => args.at(-1) === "repos/" + repo + "/pulls/" + item.number + "/files?per_page=100");
  if (args[0] === "api" && files) return JSON.stringify([files.patches.map(({ path, patch }) => ({ filename: path, patch }))]);
  throw Object.assign(new Error(), { kind: "exit", detail: "HTTP 404" });
}
