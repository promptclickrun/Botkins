// The side pane's Files tab ("workspace-files-v1"), in the window, against the real main process,
// in an isolated data folder. No turns. The chat works in a project folder that the smoke makes in
// its temporary folder: folders and files, one git-ignored, one hidden, a link that leads back to
// its own folder, and a folder the system refuses (chmod 000, restored at the end).
//
//   - the tab opens at the working folder (the path bar says so) and marks the hidden and ignored files;
//   - a folder opens when clicked and a file opens in the preview with line numbers and coloured code;
//   - chat paths, attachments, Artifacts and Files open Markdown in the same reader;
//   - Up goes to the parent and the path bar shows it; Back to the workspace returns;
//   - find-by-name finds a file below (and once only, though a link leads back into its folder);
//   - the arrow keys, Home, End and Enter move and open;
//   - a folder the system refuses says so in plain words, and the tab goes on working.
//
// Set FILES_PANEL_SHOTS to a folder for pictures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-files-panel-"));
const box = join(dir, "box");
const proj = join(box, "proj");
mkdirSync(join(proj, "src"), { recursive: true });
mkdirSync(join(proj, "docs", "guide"), { recursive: true });
mkdirSync(join(proj, "locked"));
writeFileSync(join(proj, "README.md"), "# Project\n\nA small project for the Files tab.\n");
writeFileSync(join(proj, "trip.markdown"), "# Travel\n\n## Arrival\n\nMonday\n");
writeFileSync(join(proj, ".gitignore"), "*.log\n");
writeFileSync(join(proj, "ignored.log"), "noise\n");
writeFileSync(join(proj, ".hidden-config"), "mode=quiet\n");
writeFileSync(join(proj, "src", "app.js"), ["// The entry point.", 'const greeting = "hello";', "function main() {", "  console.log(greeting, 42);", "}", "main();", ""].join("\n"));
writeFileSync(join(proj, "src", "util.js"), "export const twice = (n) => n * 2;\n");
writeFileSync(join(proj, "docs", "guide", "needle-notes.md"), "Notes about the needle.\n");
writeFileSync(join(proj, "locked", "secret.txt"), "not for you\n");
// A big folder: its first page (500) shows at once and Show more brings the next.
mkdirSync(join(proj, "zbig"));
for (let i = 0; i < 1200; i++) writeFileSync(join(proj, "zbig", "item-" + String(i).padStart(4, "0") + ".txt"), "");
symlinkSync(".", join(proj, "loop"));
try {
  execFileSync("git", ["init", "-q"], { cwd: proj });
} catch (error) {
  rmSync(dir, { recursive: true, force: true });
  throw new Error("This smoke needs git to mark the ignored file: " + error.message);
}
chmodSync(join(proj, "locked"), 0o000);
const work = realpathSync(proj);

const env = { ...process.env, BOTKINS_DATA_DIR: join(dir, "app") };
delete env.ELECTRON_RUN_AS_NODE;
seedApp(join(dir, "app"));
{
  const file = join(dir, "app", "data", "workspace.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  const time = Date.now() - 60_000;
  data.projects = [{ id: "p-files", name: "Files project", description: "", color: "teal", folder: work, folders: [work], todos: [], lastUsed: time, createdAt: time }];
  data.chats.push({
    id: "files", botId: "patch", projectId: "p-files", title: "Files chat", time, established: true, mode: "default",
    messages: [
      { role: "user", text: "Show me the project.", time, attachments: [{ name: "README.md", path: join(work, "README.md") }] },
      { role: "assistant", text: `It is in the Files tab.\n\n\`${join(work, "README.md")}\`\n\nMEDIA:${join(work, "trip.markdown")}`, time, botId: "patch" },
    ],
  });
  writeFileSync(file, JSON.stringify(data));
}

const shots = process.env.FILES_PANEL_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const errors = [];
const app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });
try {
  const page = await home(app);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 860));
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), "files");
  await expect(page.locator("article.assistant")).toContainText("It is in the Files tab.", { timeout: 30000 });
  const shot = (name) => shots && page.screenshot({ path: join(shots, name + ".png") });

  const reader = page.getByRole("dialog", { name: "README.md" });
  const closeFile = reader.getByRole("button", { name: "Close file" });
  await page.locator("article.assistant a").filter({ hasText: "README.md" }).first().click({ timeout: 10000 });
  await expect(reader.locator("h1")).toHaveText("Project");
  await reader.getByRole("button", { name: "Edit" }).click();
  const editor = reader.locator(".ProseMirror");
  await editor.click();
  await editor.press(process.platform === "darwin" ? "Meta+End" : "Control+End");
  await page.keyboard.insertText(" Latest edit.");
  await app.evaluate(({ BrowserWindow }, path) => {
    BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_, item) => { item.setSavePath(path); });
  }, join(dir, "copy.md"));
  await reader.getByRole("button", { name: "Download Markdown" }).click();
  await expect.poll(() => {
    try { return readFileSync(join(dir, "copy.md"), "utf8"); }
    catch (e) { if (e.code !== "ENOENT") throw e; }
  }).toContain("Latest edit.");
  assert.doesNotMatch(readFileSync(join(work, "README.md"), "utf8"), /Latest edit/);
  await reader.getByRole("button", { name: "Save", exact: true }).click();
  await expect(reader.locator("article")).toContainText("Latest edit.");
  assert.equal(readFileSync(join(work, "README.md"), "utf8"), readFileSync(join(dir, "copy.md"), "utf8"));
  await closeFile.click();
  await page.locator(".attach-chip-open").filter({ hasText: "README.md" }).first().click({ timeout: 10000 });
  await expect(reader.locator("article")).toContainText("Latest edit.");
  await closeFile.click();

  // The side pane, on its Files tab.
  const pane = page.getByRole("complementary", { name: "Studio" });
  if (!(await pane.count())) await page.getByRole("button", { name: "Open Studio", exact: true }).click();
  await pane.waitFor();
  const trip = page.getByRole("dialog", { name: "trip.markdown" });
  await pane.getByRole("tab", { name: /^Artifacts/ }).click();
  const tripRow = pane.locator(".artifact-row").filter({ hasText: "trip.markdown" }).first();
  await tripRow.click({ timeout: 10000 });
  await expect(trip.getByRole("navigation")).toContainText("Arrival");
  await trip.getByRole("button", { name: "Close file" }).click();
  await tripRow.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Preview in Artifacts" }).click();
  await expect(trip.locator("h1")).toHaveText("Travel");
  await trip.getByRole("button", { name: "Close file" }).click();
  await page.locator(".chat-media-chip").filter({ hasText: "trip.markdown" }).click({ timeout: 10000 });
  await expect(trip.locator("article")).toContainText("Monday");
  await trip.getByRole("button", { name: "Close file" }).click();
  await pane.getByRole("tab", { name: "Files", exact: true }).click();
  const files = pane.getByRole("region", { name: "Files" });
  await files.waitFor();
  const here = basename(work);
  const tree = files.getByRole("tree");
  const path = files.getByRole("navigation", { name: "Folder path" });
  const here_ = () => path.locator('button[aria-current="location"]');
  const up = files.getByRole("button", { name: "Up one folder" });
  const back = files.getByRole("button", { name: "Back to the workspace" });
  const find = files.getByRole("searchbox", { name: "Find a file by name" }).or(files.locator('input[type="search"]'));
  const row = (name) => tree.getByRole("treeitem").filter({ has: page.locator(".files-name", { hasText: new RegExp("^" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$") }) });
  const focused = () => tree.locator(".files-row.focused .files-name").textContent();

  // ---- It opens at the working folder.
  await expect(tree).toHaveAttribute("aria-label", "Files in " + here);
  await expect(here_()).toHaveText(here);
  await expect(here_()).toHaveAttribute("title", work);
  await expect(up).toBeEnabled();
  await expect(back).toBeDisabled();
  for (const name of ["docs", "locked", "loop", "src", "README.md", ".gitignore", ".hidden-config", "ignored.log", "zbig"]) await row(name).waitFor();
  assert.equal(await row("src").getAttribute("aria-expanded"), "false");
  assert.equal(await row("README.md").getAttribute("aria-level"), "1");
  // A hidden file and a git-ignored one are marked (dimmed, and the title says why for the ignored one).
  await expect(row(".hidden-config")).toHaveClass(/dim/);
  await expect(row("ignored.log")).toHaveClass(/dim/);
  await expect(row("ignored.log")).toHaveAttribute("title", /\(ignored by git\)/);
  await expect(row("README.md")).not.toHaveClass(/dim/);
  await expect(row("loop")).toHaveAttribute("title", /\(a link\)/);
  await shot("1-opens-at-the-workspace");
  await row("README.md").click();
  await expect(reader.locator("article")).toContainText("Latest edit.");
  await closeFile.click();
  const source = "---\ntitle: Example\n---\n\n![Diagram](diagram.png)\n";
  writeFileSync(join(work, "README.md"), source);
  await row("README.md").click();
  await reader.getByRole("button", { name: "Edit" }).click();
  await reader.getByLabel("Edit Markdown source").fill(source + "More text");
  await reader.getByRole("button", { name: "Save", exact: true }).click();
  await expect(reader.locator("article")).toContainText("More text");
  assert.equal(readFileSync(join(work, "README.md"), "utf8"), source + "More text");
  await closeFile.click();

  // ---- A folder opens when clicked; a file opens in the preview with line numbers and colours.
  await row("src").click();
  await expect(row("src")).toHaveAttribute("aria-expanded", "true");
  await row("app.js").waitFor();
  assert.equal(await row("app.js").getAttribute("aria-level"), "2", "a file in a folder is one level in");
  await row("util.js").waitFor();
  await row("app.js").click();
  const preview = files.locator(".files-preview");
  await preview.waitFor();
  await expect(preview.locator(".files-preview-head strong")).toHaveText("app.js");
  const code = preview.getByRole("region", { name: "app.js" });
  await code.waitFor();
  assert.deepEqual(await code.locator(".code-number").allTextContents(), ["1", "2", "3", "4", "5", "6"], "the code has line numbers");
  await expect(code.locator(".code-line").nth(1)).toContainText('const greeting = "hello";');
  const classes = await code.locator("[class*='hljs-']").evaluateAll((spans) => [...new Set(spans.map((span) => [...span.classList].find((name) => name.startsWith("hljs-"))))]);
  assert.ok(classes.includes("hljs-keyword") && classes.includes("hljs-string"), "the code is coloured by its parts: " + classes.join(", "));
  const colours = await code.evaluate((el) => ({
    text: getComputedStyle(el.querySelector(".code-text")).color,
    string: getComputedStyle(el.querySelector(".hljs-string")).color,
    comment: getComputedStyle(el.querySelector(".hljs-comment")).color,
  }));
  assert.notEqual(colours.string, colours.text, "a string is not the colour of plain text: " + JSON.stringify(colours));
  assert.notEqual(colours.comment, colours.text, "a comment is not the colour of plain text: " + JSON.stringify(colours));
  await shot("2-code-preview");
  await preview.getByRole("button", { name: "Close app.js" }).click();
  await preview.waitFor({ state: "detached" });
  await row("src").click();
  await expect(row("src")).toHaveAttribute("aria-expanded", "false");
  await expect(row("app.js")).toHaveCount(0);

  // ---- A big folder lists its first page, says how many are left, and Show more brings the next page.
  //      Closed and opened again, it shows its rows at once from what was read (then reads again behind them).
  // Tap to first row, timed in the window itself: the click, then each frame until the row is drawn.
  const tapToRow = () =>
    page.evaluate(
      () =>
        new Promise((done) => {
          const name = [...document.querySelectorAll(".files-name")].find((el) => el.textContent === "zbig");
          const start = performance.now();
          name.closest("[role=treeitem]").click();
          const frames = { feedback: null };
          const look = () => {
            if (frames.feedback === null && name.closest("[role=treeitem]")?.getAttribute("aria-expanded") === "true") frames.feedback = performance.now() - start;
            if ([...document.querySelectorAll(".files-name")].some((el) => el.textContent === "item-0000.txt")) return done({ row: Math.round(performance.now() - start), feedback: Math.round(frames.feedback ?? performance.now() - start) });
            requestAnimationFrame(look);
          };
          requestAnimationFrame(look);
        }),
    );
  const firstOpen = await tapToRow();
  const firstOpenMs = firstOpen.row;
  // The list draws only the rows in view: scroll to its end to reach Show more.
  const toEnd = () => files.locator(".files-scroll").evaluate((el) => el.scrollTo(0, el.scrollHeight));
  const toTop = () => files.locator(".files-scroll").evaluate((el) => el.scrollTo(0, 0));
  await toEnd();
  await tree.getByRole("button", { name: "Show more (700 left)" }).click();
  // The next page grows the list below the view: scroll to its new end until the button is drawn.
  await expect(async () => {
    await toEnd();
    await expect(tree.getByRole("button", { name: "Show more (200 left)" })).toHaveCount(1, { timeout: 250 });
  }).toPass({ timeout: 10000 });
  assert.ok((await tree.getByRole("treeitem").count()) < 200, "a long folder mounts only the rows near the view");
  await toTop();
  await row("zbig").click();
  await expect(row("item-0000.txt")).toHaveCount(0);
  const again = await tapToRow();
  const againMs = again.row;
  assert.ok(againMs < 100, "opened again, the folder shows from what was read: " + againMs + " ms");
  console.log("A 1,200-entry folder: first open " + firstOpenMs + " ms to its first row (open state in " + firstOpen.feedback + " ms), opened again " + againMs + " ms.");
  await shot("2b-big-folder");
  await row("zbig").click();
  await expect(row("item-0000.txt")).toHaveCount(0);

  // ---- A link that leads back into its own folder opens without trouble.
  await row("loop").click();
  // Read ahead on hover, its children (a second "loop" among them) can already be drawn.
  await expect(row("loop").first()).toHaveAttribute("aria-expanded", "true");
  // The link shows its folder's files again, one level in.
  await expect(tree.getByRole("treeitem").filter({ has: page.locator(".files-name", { hasText: /^README\.md$/ }) })).toHaveCount(2);
  await row("loop").first().click();
  await expect(tree.getByRole("treeitem").filter({ has: page.locator(".files-name", { hasText: /^README\.md$/ }) })).toHaveCount(1);

  // ---- A folder the system refuses says so in plain words, and the tab goes on working.
  await row("locked").click();
  const refusal = tree.locator(".files-note-row.error");
  await refusal.waitFor();
  const said = (await refusal.textContent()).trim();
  assert.match(said, /^Botkins can't open “locked”: the computer doesn't allow it\./, "the refusal is in plain words: " + said);
  assert.doesNotMatch(said, /EACCES|EPERM|errno|Error:|ENOENT/, "no system code in it: " + said);
  await shot("3-folder-refused");
  await row("locked").click();
  await expect(refusal).toHaveCount(0);
  await expect(row("README.md")).toBeVisible();

  // ---- Up goes to the parent and the path bar shows it; find-by-name finds a file below, once.
  await up.click();
  await expect(tree).toHaveAttribute("aria-label", "Files in " + basename(dirname(work)));
  await expect(here_()).toHaveText(basename(dirname(work)));
  await expect(path.getByRole("button", { name: here, exact: true })).toHaveCount(0);
  await expect(back).toBeEnabled();
  await row(here).waitFor();
  await shot("4-parent-folder");
  await find.fill("needle");
  const found = files.getByRole("listbox", { name: "Files found" });
  await found.waitFor();
  const options = found.getByRole("option");
  await expect(options).toHaveCount(1);
  await expect(options.first()).toContainText("needle-notes.md");
  await expect(options.first()).toContainText(here + "/docs/guide");
  await shot("5-find-in-the-parent");
  await find.press("Escape");
  await expect(found).toHaveCount(0);
  await expect(find).toHaveValue("");

  // ---- Back to the workspace returns.
  await back.click();
  await expect(here_()).toHaveText(here);
  await expect(tree).toHaveAttribute("aria-label", "Files in " + here);
  await expect(back).toBeDisabled();
  await row("README.md").waitFor();

  // ---- Find a file below the workspace's folder, and open it from the list.
  await find.fill("needle");
  await expect(found.getByRole("option")).toHaveCount(1);
  await expect(found.getByRole("option").first()).toContainText("docs/guide");
  await found.getByRole("option").first().click();
  const foundDoc = page.getByRole("dialog", { name: "needle-notes.md" });
  await expect(foundDoc.locator("article")).toContainText("Notes about the needle.");
  await foundDoc.getByRole("button", { name: "Close file" }).click();
  await find.fill("nothing-by-this-name");
  await files.getByText("Nothing found.").waitFor();
  await find.press("Escape");

  // ---- The keyboard: arrows move, Right opens a folder, Left goes back out, Enter opens a file.
  await tree.focus();
  const firstRow = (await tree.getByRole("treeitem").first().locator(".files-name").textContent()).trim();
  await page.keyboard.press("End");
  await page.keyboard.press("Home");
  assert.equal(await focused(), firstRow, "Home goes to the first row");
  for (let step = 0; step < 20 && (await focused()) !== "docs"; step++) await page.keyboard.press("ArrowDown");
  assert.equal(await focused(), "docs", "the arrows reach a folder");
  await page.keyboard.press("ArrowRight");
  await expect(row("docs")).toHaveAttribute("aria-expanded", "true");
  await row("guide").waitFor();
  await page.keyboard.press("ArrowRight");
  assert.equal(await focused(), "guide", "Right on an open folder goes into it");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await focused(), "docs", "Left on a closed folder goes to its parent");
  await page.keyboard.press("ArrowLeft");
  await expect(row("docs")).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("ArrowDown");
  const next = await focused();
  assert.notEqual(next, "docs", "Down moves to the next row: " + next);
  await page.keyboard.press("ArrowUp");
  assert.equal(await focused(), "docs", "Up moves to the one before");
  assert.equal(await tree.getAttribute("aria-activedescendant"), await row("docs").getAttribute("id"), "the tree names the row in focus");
  await page.keyboard.press("End");
  const lastRow = (await tree.getByRole("treeitem").last().locator(".files-name").textContent()).trim();
  assert.equal(await focused(), lastRow, "End goes to the last row");
  await page.keyboard.press("Home");
  for (let step = 0; step < 20 && (await focused()) !== "README.md"; step++) await page.keyboard.press("ArrowDown");
  assert.equal(await focused(), "README.md", "the arrows reach a file");
  await page.keyboard.press("Enter");
  await expect(reader.locator("article")).toContainText("More text");
  await shot("6-keyboard-opened-a-file");
  await closeFile.click();
  // Backspace goes up a folder, as in a file manager.
  await tree.focus();
  await page.keyboard.press("Backspace");
  await expect(here_()).toHaveText(basename(dirname(work)));

  assert.deepEqual(errors, []);
  console.log("Files tab: opens at the working folder with hidden and git-ignored files marked; folders open on a click; a file opens with line numbers and coloured code; Up and Back to the workspace move the path bar; find-by-name finds a file below, once; arrows, Home, End, Enter and Backspace move and open; a folder the system refuses says so in plain words; a big folder pages with Show more and shows at once when opened again.");
} finally {
  try {
    chmodSync(join(proj, "locked"), 0o755);
  } catch {}
  await app.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
