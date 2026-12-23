// The pull request pill over the message box, in the window, in an isolated data
// folder. No turns, and no real GitHub: a stand-in `gh` program (a shell script that prints what
// the real one prints for `pr view` and `api .../files`) is the first thing on PATH, and the
// window's "open this link" call is replaced so nothing opens a browser.
//
//   - a chat whose messages name no pull request has no pull request pill;
//   - with one pull request, the pill opens it in the side pane's pull request panel: its
//     header, the tabs Summary, Timeline, Code and Checks, and a file's diff with line numbers;
//   - with several, the pill opens a short list over the message box; a row opens that pull
//     request in the side pane and the list closes; Escape and a click elsewhere close it too.
//
// Set RAIL_PULLS_SHOTS to a folder for pictures.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-rail-pulls-"));
const bin = join(dir, "bin");
mkdirSync(join(bin, "fixtures"), { recursive: true });
const env = { ...process.env, BOTKINS_DATA_DIR: join(dir, "app"), PATH: bin + delimiter + (process.env.PATH ?? "") };
delete env.ELECTRON_RUN_AS_NODE;
seedApp(join(dir, "app"));

const REPO = "example/botkins";
const link = (n) => "https://github.com/" + REPO + "/pull/" + n;
const PULLS = {
  41: { title: "Add a greeting to the welcome page", state: "OPEN", file: "src/greet.js" },
  42: { title: "Fix the flaky relay test", state: "MERGED", file: "test/relay.test.js" },
  43: { title: "Speed up the chat list", state: "OPEN", file: "src/list.js" },
};
const now = new Date().toISOString();
const PATCH = ["@@ -1,3 +1,4 @@", ' const greeting = "hi";', '-const name = "world";', '+const name = "Botkins";', '+const mark = "!";', " console.log(greeting, name);"].join("\n");

// The stand-in `gh`: `pr view N --repo github.com/x/y --json FIELDS` and `api ... pulls/N/files`.
for (const [number, pull] of Object.entries(PULLS)) {
  writeFileSync(join(bin, "fixtures", "pr-" + number + ".json"), JSON.stringify({
    number: Number(number), title: pull.title, url: link(number), state: pull.state, isDraft: false, author: { login: "octocat" },
    headRefName: "feature-" + number, baseRefName: "main", updatedAt: now, createdAt: now, body: "This changes " + pull.file + ".",
    statusCheckRollup: [{ name: "build", status: "COMPLETED", conclusion: "SUCCESS", workflowName: "CI", startedAt: now, completedAt: now }],
    reviewDecision: "APPROVED", files: [{ path: pull.file, additions: 2, deletions: 1 }], additions: 2, deletions: 1, changedFiles: 1,
    mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", labels: [], reviewRequests: [],
  }));
  writeFileSync(join(bin, "fixtures", "timeline-" + number + ".json"), JSON.stringify({
    comments: [{ author: { login: "hubot" }, createdAt: now, body: "Looks good to me.", url: "https://github.com/" + REPO + "/pull/" + number + "#c1" }],
    reviews: [], commits: [{ oid: "abcdef1234567", authors: [{ login: "octocat" }], committedDate: now, messageHeadline: "Change it" }],
  }));
  writeFileSync(join(bin, "fixtures", "files-" + number + ".json"), JSON.stringify([[{ filename: pull.file, patch: PATCH }]]));
}
writeFileSync(join(bin, "gh"), `#!/bin/sh
here="$(dirname "$0")"
echo "$*" >> "$here/calls.log"
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  if [ "$7" = "comments,reviews,commits" ]; then cat "$here/fixtures/timeline-$3.json"; else cat "$here/fixtures/pr-$3.json"; fi
  exit 0
fi
if [ "$1" = "api" ]; then
  n="\${6#*pulls/}"; n="\${n%%/*}"
  cat "$here/fixtures/files-$n.json"
  exit 0
fi
echo "unexpected gh call: $*" >&2
exit 1
`);
chmodSync(join(bin, "gh"), 0o755);
const ghCalls = () => { try { return readFileSync(join(bin, "calls.log"), "utf8").split("\n").filter(Boolean); } catch { return []; } };

{
  const file = join(dir, "app", "data", "workspace.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  const time = Date.now() - 60_000;
  const talk = (id, title, text, offset) => ({
    id, botId: "pip", title, time: time - offset, established: false,
    messages: [{ role: "user", text: "What happened?", time: time - offset }, { role: "assistant", text, time: time - offset, botId: "pip" }],
  });
  const many = talk("many", "Three pull requests", "Opened " + link(41) + ", then " + link(42) + " and " + link(43) + ".", 2000);
  // Enough history to scroll and see the timeline behind the PR list.
  for (let i = 1; i <= 24; i++) {
    const at = many.time - 1000 * i;
    many.messages.unshift({ role: "user", text: `Earlier question ${i}`, time: at }, { role: "assistant", text: `Answer ${i}`, botId: "pip", time: at + 1 });
  }
  data.chats.push(
    talk("none", "No pull requests", "The notes are at https://github.com/" + REPO + "/issues/7 and https://github.com/" + REPO + ".", 0),
    talk("one", "One pull request", "I opened " + link(41) + " for the greeting.", 1000),
    many,
  );
  writeFileSync(file, JSON.stringify(data));
}

const shots = process.env.RAIL_PULLS_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const errors = [];
const app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });
try {
  const page = await home(app);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 860));
  // Nothing opens a browser: the call that would is replaced by one that writes the link down.
  await app.evaluate(({ ipcMain }) => {
    globalThis.__opened = [];
    ipcMain.removeHandler("openLink");
    ipcMain.handle("openLink", (_event, url) => void globalThis.__opened.push(url));
  });
  const opened = () => app.evaluate(() => globalThis.__opened);
  const shot = (name) => shots && page.screenshot({ path: join(shots, name + ".png") });
  const openChat = async (id, text) => {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), id);
    await expect(page.locator("article.assistant").filter({ hasText: text }).first()).toBeVisible({ timeout: 30000 });
  };
  const rail = page.getByRole("toolbar", { name: "Attached to this chat" });
  const pane = page.getByRole("complementary", { name: "Studio" });
  const pulls = (name) => page.getByRole("button", { name, exact: true });
  const card = page.getByRole("region", { name: "Pull requests in this chat" });

  // An issue link and a repository link are not pull requests.
  await openChat("none", "The notes are at");
  await page.locator(".composer-glass").waitFor();
  assert.equal(await page.getByRole("button", { name: /^Pull request/ }).count(), 0, "no pill without a pull request link");
  await expect(page.locator(".canvas-chips")).toHaveCSS("height", "0px");
  assert.equal(await rail.count(), 0, "nothing is attached to this chat, so there is no rail");

  // One pull request opens directly in Studio.
  await openChat("one", "I opened");
  const one = pulls("Pull request");
  await one.waitFor();
  assert.equal(await one.getAttribute("aria-description"), "Opens this chat's pull request");
  await expect(one).toHaveText("PR");
  await expect(rail).toHaveCount(0);
  const pill = await one.boundingBox();
  const composerBox = await page.locator(".composer-glass").boundingBox();
  assert.ok(pill.y + pill.height <= composerBox.y && Math.abs(pill.x - composerBox.x) < 2, "the PR pill aligns with the left edge above the composer");
  assert.ok(pill.width > pill.height && pill.height < 44, "a compact pill, not a round rail button");
  assert.deepEqual(ghCalls(), [], "showing the pill does not fetch a pull request");
  await shot("1-one-pill");
  await one.click();
  const panel = pane.getByRole("region", { name: "Pull request" });
  await panel.waitFor();
  await expect(card).toHaveCount(0);
  await expect(pane.locator(".work-name")).toHaveText("Pull request");
  // The header: state, repository and number, title, author, branches and totals.
  await panel.getByRole("heading", { level: 2, name: PULLS[41].title }).waitFor();
  const header = panel.locator("header.pr-head");
  await expect(header).toContainText("Open");
  await expect(header).toContainText(REPO + " #41");
  await expect(header).toContainText("@octocat");
  await expect(header).toContainText("feature-41");
  // The four tabs.
  const views = panel.getByRole("tablist", { name: "Pull request views" });
  for (const name of ["Summary", "Timeline", "Code", "Checks"]) await views.getByRole("tab", { name: new RegExp("^" + name) }).waitFor();
  assert.equal(await views.getByRole("tab").count(), 4, "four tabs");
  await expect(views.getByRole("tab", { name: /^Summary/ })).toHaveAttribute("aria-selected", "true");
  await panel.getByText("This changes src/greet.js.").waitFor();
  await views.getByRole("tab", { name: /^Timeline/ }).click();
  await panel.getByText("Looks good to me.").waitFor();
  await panel.getByText("Change it").waitFor();
  await views.getByRole("tab", { name: /^Checks/ }).click();
  await panel.getByRole("button", { name: /^build, / }).or(panel.getByText("build")).first().waitFor();
  await views.getByRole("tab", { name: /^Code/ }).click();
  await panel.getByRole("navigation", { name: "Changed files" }).getByRole("button", { name: /src\/greet\.js/ }).waitFor();
  const diff = panel.getByRole("region", { name: "Diff for src/greet.js" });
  await diff.waitFor();
  // Line numbers: the new line is 2 and 3, the removed one was 2, and the last context line is 3 then 4.
  const numbers = (kind) => diff.locator(".pr-dl." + kind).evaluateAll((rows) => rows.map((row) => [...row.querySelectorAll(".pr-num")].map((n) => n.textContent.trim())));
  assert.deepEqual(await numbers("add"), [["", "2"], ["", "3"]], "added lines carry their new numbers");
  assert.deepEqual(await numbers("del"), [["2", ""]], "a removed line carries its old number");
  assert.deepEqual(await numbers("context"), [["1", "1"], ["3", "4"]], "unchanged lines carry both numbers");
  await expect(diff).toContainText('const name = "Botkins";');
  await shot("2-panel-code");
  assert.ok(ghCalls().some((call) => call.startsWith("pr view 41 ")), "the panel read the pull request through the stand-in gh: " + ghCalls().join(" | "));
  assert.deepEqual(await opened(), [], "nothing was opened outside the window");

  // Several: the pill opens a short list over the message box.
  await openChat("many", "Opened");
  const many = pulls("Pull requests, 3");
  await many.waitFor();
  await expect(many).toHaveText("3 PRs");
  assert.equal(await many.getAttribute("aria-description"), "Shows this chat's pull requests");
  await expect(many).toHaveAttribute("aria-expanded", "false");
  const minimum = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const previous = win.getMinimumSize();
    win.setMinimumSize(600, 560);
    win.setSize(620, 650);
    return previous;
  });
  const messages = page.locator(".messages");
  await expect.poll(() => messages.evaluate(el => el.clientWidth)).toBeLessThan(620);
  await messages.hover({ position: { x: 40, y: 90 } });
  await page.mouse.wheel(0, -480);
  const latest = page.getByRole("button", { name: "Scroll to latest message" });
  await expect(latest).toBeVisible();
  await expect(page.locator(".scroll-timeline.visible")).toBeAttached();
  await many.click();
  await card.waitFor();
  await expect(many).toHaveAttribute("aria-expanded", "true");
  const rowOf = (n) => card.getByRole("link").filter({ hasText: "#" + n });
  for (const n of [41, 42, 43]) await rowOf(n).waitFor();
  assert.equal(await card.getByRole("link").count(), 3, "one row for each pull request");
  // Each row reads its pull request: title, and the repository.
  await rowOf(42).getByText(PULLS[42].title).waitFor();
  await expect(rowOf(42)).toContainText(REPO);
  const listBox = await card.boundingBox();
  const composer = await page.locator(".composer-glass").boundingBox();
  assert.ok(listBox.y + listBox.height <= composer.y + 4, "the list sits over the message box, not on it: " + JSON.stringify({ listBox, composer }));
  await shot("3-list-open");
  // At the bottom edge and the right edge the scroll controls must not intercept the list.
  const hits = await card.evaluate(async el => {
    await Promise.all([el, document.querySelector(".to-latest")].flatMap(node => node.getAnimations().map(a => a.finished)));
    const box = el.getBoundingClientRect();
    const points = [[box.left + box.width / 2, box.bottom - 3], [box.right - 12, box.top + 52]];
    return points.map(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return el.contains(hit) ? "list" : hit?.className;
    });
  });
  assert.deepEqual(hits, ["list", "list"]);
  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  await latest.click();
  await expect(latest).toBeHidden();
  await app.evaluate(({ BrowserWindow }, minimum) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setSize(1280, 860);
    win.setMinimumSize(...minimum);
  }, minimum);
  await many.click();
  // A row opens that pull request in the side pane, and the list closes.
  await many.focus();
  await page.keyboard.press("Tab");
  await expect(rowOf(43)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(card).toHaveCount(0);
  await pane.getByRole("region", { name: "Pull request" }).getByRole("heading", { level: 2, name: PULLS[43].title }).waitFor();
  await expect(many).toHaveAttribute("aria-expanded", "false");
  assert.deepEqual(await opened(), [], "a row opens in the side pane, not outside");
  // Escape closes the list.
  await many.click();
  await card.waitFor();
  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  // A click elsewhere closes it: on the messages' edge, below the floating header.
  await many.click();
  await card.waitFor();
  await page.locator(".messages-wrap").click({ position: { x: 6, y: 120 } });
  await expect(card).toHaveCount(0);
  // The pill toggles it.
  await many.click();
  await card.waitFor();
  await many.click();
  await expect(card).toHaveCount(0);
  // A second row, after the first: the panel changes to it.
  await many.click();
  await rowOf(42).click();
  await pane.getByRole("heading", { level: 2, name: PULLS[42].title }).waitFor();
  await expect(pane.locator("header.pr-head")).toContainText("Merged");

  // Back on the chat with none: still no pill.
  await openChat("none", "The notes are at");
  assert.equal(await page.getByRole("button", { name: /^Pull request/ }).count(), 0, "still no pull request pill");
  assert.deepEqual(errors, []);
  console.log("Left PR pill: one opens in Studio, several open a list. Verified the diff, row selection, Escape, toggle and outside click.");
} finally {
  await app.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
