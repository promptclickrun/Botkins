// "@" and "#" mentions and the Teamwork rail, in an isolated data folder. No Copilot turns unless BOTKINS_LIVE=1.
// Seeds a project, a chat and a file in Pip's folder; picks each from the composer menus, removes chips and
// checks what Send passes (the send IPC is wrapped, so no model turn runs). "@" opens teammates and records
// in a one-bot chat, and members + "everyone" in a group chat. Then checks a stored chat with sent mentions and teammate asks.
// Set BOTKINS_MENTION_SHOTS to a folder to save light and dark screenshots.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { atHome, home, openBot, openChat, search } from "./welcome-helper.mjs";
import { readPersistedWorkspace, seedApp } from "./starter.mjs";
import { closeWork, openWork } from "./work-pane-helper.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-mentions-ui-"));
const dataDir = join(dir, "app");
const env = { ...process.env, BOTKINS_DATA_DIR: dataDir };
// A new workspace has no bots; this smoke starts with the three test bots (test/starter.mjs).
seedApp(dataDir);
delete env.ELECTRON_RUN_AS_NODE;
const live = process.env.BOTKINS_LIVE === "1";
const shots = process.env.BOTKINS_MENTION_SHOTS;
let app, page;
const errors = [];
const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
const entry = () => page.getByRole("combobox", { name: "Message", exact: true });
const snap = () => page.evaluate(() => window.botkins.snapshot());
const theme = (mode) => page.evaluate((mode) => window.botkins.setPreferences({ appearance: { theme: mode } }), mode);
const chips = () => page.locator(".composer-shell").getByRole("list", { name: "Mentions" });
const tags = () => page.locator(".composer-editor .prompt-tag");
const noMenu = async () => {
  await page.waitForTimeout(150);
  await expect(page.locator(".record-menu")).toHaveCount(0);
};
async function shot(name, locator, keepFocus = false) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.mode)).toBe(mode);
    if (keepFocus) await entry().focus();
    await page.waitForTimeout(250);
    const path = join(shots, name + "-" + mode + ".png");
    // The composer's menus open above it, so its shots include the space over it.
    if (keepFocus && locator) {
      const box = await locator.boundingBox();
      const top = Math.max(0, box.y - 330);
      await page.screenshot({ path, clip: { x: box.x, y: top, width: box.width, height: box.y + box.height - top } });
    } else await (locator ?? page).screenshot({ path });
  }
  await theme("light");
  if (keepFocus) await entry().focus();
}
async function launch() {
  app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });
  page = await home(app);
  page.on("pageerror", (e) => errors.push(e.message));
  await atHome(page);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1240, 860));
}
/** Types at the end of the message, the way a person does. */
async function typeAtEnd(text) {
  await entry().focus();
  await entry().press("End");
  await page.keyboard.type(text);
}

try {
  await launch();

  // Seed a project and a file in Pip's folder.
  const projectId = await page.evaluate(() => window.botkins.createProject({ name: "Mail migration", description: "Cutover code word: PELICAN-7" }));
  mkdirSync(join(dataDir, "data", "files", "pip", "notes"), { recursive: true });
  writeFileSync(join(dataDir, "data", "files", "pip", "report.md"), "# Report\n");
  writeFileSync(join(dataDir, "data", "files", "pip", "notes", "older.txt"), "old\n");
  const hourAgo = new Date(Date.now() - 3600000);
  utimesSync(join(dataDir, "data", "files", "pip", "notes", "older.txt"), hourAgo, hourAgo);

  // A chat with Pip in the project.
  await search(page, "New chat");
  await page.getByRole("dialog").getByRole("button", { name: /Pip/ }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  const chatId = (await snap()).chats[0].id;
  await page.evaluate(([id, p]) => window.botkins.setChatProject(id, p), [chatId, projectId]);
  await expect(page.locator(".project-label")).toContainText("Mail migration");

  // Send goes to a stand-in, so no model turn runs.
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("link.pullRequests");
    ipcMain.handle("link.pullRequests", (_event, where, query) => ({
      available: true, items: where.chatId && query === "42" ? [{ number: 42, title: "Fix [login]", url: "https://github.com/example/botkins/pull/42", state: "open" }] : [],
    }));
    globalThis.__sent = [];
    ipcMain.removeHandler("send");
    ipcMain.handle("send", (_e, id, text, options) => {
      globalThis.__sent.push({ id, text, options });
    });
  });

  // "@" or "#" inside a word opens nothing, and "/" still opens the command menu.
  await entry().fill("");
  await typeAtEnd("mail me@example.com");
  await noMenu();
  await entry().fill("");
  await typeAtEnd("I write C#");
  await noMenu();
  await entry().fill("");
  await typeAtEnd("/");
  await expect(page.getByRole("listbox", { name: "Commands, skills and tools" })).toBeVisible();
  await entry().fill("");
  await expect(page.getByRole("listbox", { name: "Commands, skills and tools" })).toHaveCount(0);
  console.log("me@example.com and C# open no menu; / still opens commands.");

  // "@" in a one-bot chat offers teammates and records (projects, wiki, files).
  await typeAtEnd("ask @sc");
  const atOneBot = page.getByRole("listbox", { name: "Mention a person, bot, project, epic, task, page or file" });
  await expect(atOneBot.getByRole("group", { name: "Teammates" }).getByRole("option")).toHaveText([/^Scout/]);
  await page.keyboard.press("Enter");
  await expect(entry()).toHaveValue("ask @Scout ");
  await entry().fill("");
  console.log("@ lists teammates and inserts @Scout in a one-bot chat.");

  await typeAtEnd("#42");
  await page.getByRole("option", { name: /#42 Fix/ }).click();
  // The field shows it as a person reads it; it is sent as a link, with the marks in its title kept as text.
  await expect(entry()).toHaveValue("#42 Fix [login] ");
  await button("Send message").click();
  await expect.poll(() => app.evaluate(() => globalThis.__sent.splice(0).map((one) => one.text.trim()))).toEqual([String.raw`[#42 Fix \[login\]](https://github.com/example/botkins/pull/42)`]);
  await expect(entry()).toHaveValue("");

  // "#" lists projects (the chat's own marked) and files, newest first.
  await typeAtEnd("about #");
  const records = page.getByRole("listbox", { name: "Mention a project, epic, task, wiki page or file" });
  await expect(records.getByRole("group", { name: "Projects" }).getByRole("option")).toHaveText([/Mail migration.*This chat/]);
  await expect(records.getByRole("group", { name: "Files" }).getByRole("option")).toHaveText([/report\.md.*Bot files/, /older\.txt.*notes · Bot files/]);
  await shot("hash-menu", page.locator(".composewrap"), true);
  // Keyboard for the project.
  await page.keyboard.press("Enter");
  await expect(entry()).toHaveValue("about #Mail migration ");
  // Click for the file.
  await typeAtEnd("and #rep");
  await expect(records.getByRole("option")).toHaveCount(1);
  await records.getByRole("option", { name: /report\.md/ }).click();
  await expect(entry()).toHaveValue("about #Mail migration and #report.md ");
  // A project or file is marked where it stands in the message; only a card from the board is a chip.
  await expect(tags()).toHaveText(["#Mail migration", "#report.md"]);
  await expect(chips()).toHaveCount(0);
  await shot("composer-chips", page.locator(".composewrap"), true);
  console.log("# lists the project (This chat) and files; keyboard and click each insert a token, marked in the text.");

  // Deleting a token drops its mark, and what is sent below no longer names it there.
  await entry().fill("about #Mail migration and ");
  await expect(tags()).toHaveText(["#Mail migration"]);
  await entry().fill("about it and ");
  await expect(tags()).toHaveCount(0);
  // Pick the file, then the project, so the order picked shows in what is sent.
  await typeAtEnd("#rep");
  await page.keyboard.press("Enter");
  await expect(tags()).toHaveText(["#report.md"]);
  await typeAtEnd("#Mail");
  await page.keyboard.press("Tab");
  await expect(tags()).toHaveText(["#report.md", "#Mail migration"]);
  console.log("Deleting a token drops its mark.");

  // Send passes the text and the mentions in the order picked, minus removed ones.
  const files = await page.evaluate((chatId) => window.botkins.mentionables(chatId), chatId);
  const report = files.files.find((f) => f.name === "report.md");
  assert.ok(report, "report.md is listed");
  await button("Send message").click();
  await expect.poll(() => app.evaluate(() => globalThis.__sent.length)).toBe(1);
  const [sent] = await app.evaluate(() => globalThis.__sent);
  assert.equal(sent.id, chatId);
  assert.equal(sent.text, "about it and #report.md #Mail migration");
  assert.deepEqual(sent.options.mentions, [
    { kind: "file", path: report.path },
    { kind: "project", id: projectId },
  ]);
  await expect(chips()).toHaveCount(0);
  await expect(entry()).toHaveValue("");
  console.log("Send passed the text and mentions [file, project].");

  // Main's composer lists the bot's records before anything is said there.
  await openBot(page, "Pip");
  await expect(page.locator(".emptychat")).toBeVisible();
  await typeAtEnd("#");
  await expect(page.getByRole("listbox", { name: "Mention a project, epic, task, wiki page or file" }).getByRole("option", { name: /report\.md/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await entry().fill("");
  console.log("An empty Main chat's composer lists the bot's records.");

  // In a group chat "@" lists its bots and "everyone"; a bot is picked as plain text, with no chip.
  const groupId = await page.evaluate(() => window.botkins.createGroupChat(["pip", "scout"], "Mentions group"));
  await openChat(app, groupId);
  await expect(page.locator(".chathead h2")).toHaveText("Mentions group");
  await expect(entry()).toBeVisible();
  await typeAtEnd("@");
  const members = page.getByRole("listbox", { name: "Mention a person, bot, project, epic, task, page or file" });
  await expect(members.getByRole("group", { name: "Bots" })).toBeVisible();
  await expect(members.getByRole("group", { name: "Bots" }).getByRole("option")).toHaveText([/^Pip/, /^Scout/, /^everyone/]);
  await page.keyboard.type("Sc");
  await expect(members.getByRole("option")).toHaveCount(1);
  await expect(members.getByRole("option")).toHaveText(/^Scout/);
  await shot("at-menu", page.locator(".composewrap"), true);
  await page.keyboard.press("Enter");
  await expect(entry()).toHaveValue("@Scout ");
  await expect(members).toHaveCount(0);
  await expect(chips()).toHaveCount(0);
  // A query that matches nothing shows one muted line; Escape closes and keeps the text.
  await typeAtEnd("@zzz");
  await expect(page.getByRole("listbox", { name: "Mention a person, bot, project, epic, task, page or file" })).toContainText("No matching people, bots or records");
  await page.keyboard.press("Escape");
  await noMenu();
  await expect(entry()).toHaveValue("@Scout @zzz");
  await entry().fill("");
  console.log("In a group chat @ lists the members and everyone; Enter inserts @Scout as text with no chip; no match shows a muted line.");

  // Stored data: a sent message with mentions and a turn with teammate asks.
  await app.close();
  app = undefined;
  // The app keeps the workspace in workspace.db; seed it as a file again, which the next launch takes in.
  const stored = join(dataDir, "data");
  const file = join(stored, "workspace.json");
  const data = readPersistedWorkspace(stored);
  for (const name of readdirSync(stored)) if (name.startsWith("workspace.db") || name.startsWith("workspace.json.migrated")) rmSync(join(stored, name));
  const chat = data.chats.find((c) => c.id === chatId);
  const t = Date.now() - 600000;
  const step = (id, name, label, status, start, secs) => ({ id, name, label, status, started: t + start, finished: t + start + secs * 1000 });
  chat.title = "Migration check-in";
  // Nothing was sent in it above (the send is a stand-in), so leaving it archived it. With messages it is a conversation again.
  delete chat.archived;
  chat.messages = [
    {
      role: "user",
      text: "@Contoso how is #Mail migration going? See #report.md",
      time: t,
      runId: "run-team",
      mentions: [
        // An unrecognized saved reference must not open a record.
        { kind: "retired", id: "r1", label: "Contoso" },
        { kind: "project", id: projectId, label: "Mail migration" },
        { kind: "file", path: report.path, label: "report.md" },
      ],
    },
    { role: "assistant", text: "Scout checked the cutover notes. Finance moves Friday.", time: t + 90000, runId: "run-team" },
    { role: "user", text: "Is legal ready?", time: t + 91000, runId: "run-asks" },
    { role: "assistant", text: "Legal is ready.", time: t + 99000, runId: "run-asks" },
    { role: "user", text: "Ask the others too", time: t + 100000, runId: "run-live" },
    { role: "assistant", text: "Still collecting answers.", time: t + 200000, runId: "run-live" },
  ];
  const ask = (id, botId, status, extra = {}) => ({ id, botId, fromBotId: "pip", message: "Can you help?", status, started: t + 5000, ...extra });
  data.runs.unshift(
    {
      id: "run-live", chatId, title: "Ask the others too", time: t + 100000, finished: t + 200000, status: "Completed", detail: "",
      teamwork: [
        ask("a5", "patch", "waiting"),
        ask("a6", "scout", "working", { intent: "Searching the web" }),
        ask("a7", "gone-bot", "working"),
        ask("a8", "scout", "stopped", { finished: t + 9000 }),
      ],
    },
    {
      id: "run-asks", chatId, title: "Is legal ready?", time: t + 91000, finished: t + 99000, status: "Completed", detail: "",
      teamwork: [ask("a9", "scout", "answered", { message: "Is legal ready?", reply: "Legal signed off on Monday.", started: t + 92000, finished: t + 98000 })],
    },
    {
      id: "run-team", chatId, title: "@Contoso how is #Mail migration going?", time: t, finished: t + 90000, status: "Completed", detail: "",
      steps: [step("own", "view", "Reading report.md", "Done", 2000, 1)],
      teamwork: [
        ask("a1", "scout", "answered", {
          message: "What is the Contoso mail cutover date?",
          expecting: "A date and who signed off",
          finished: t + 47000,
          reply: "**Friday, 14:00 UTC.** Signed off by:\n\n- Ada Park\n- Lin Ortiz",
          steps: [step("s1", "web_search", "Searching for Contoso cutover", "Done", 6000, 12), step("s2", "view", "Reading report.md", "Done", 20000, 3)],
        }),
        ask("a2", "patch", "failed", { error: "Patch is busy in another chat.", finished: t + 50000 }),
        ask("a3", "scout", "answered", { reply: "Pilot group is done.", finished: t + 60000 }),
        ask("a4", "scout", "answered", { message: "And the legal hold?", reply: "Still pending review.", finished: t + 70000 }),
      ],
    },
  );
  writeFileSync(file, JSON.stringify(data));
  await launch();
  await openChat(app, chatId);
  // A named thread is headed by its name, with its bot under it.
  await expect(page.locator(".chathead h2")).toHaveText("Migration check-in");
  await expect(page.locator(".chathead-title small")).toContainText("Pip");

  // Sent chips under the user message.
  const sentChips = page.locator("article.user").first().getByRole("list", { name: "Mentions" });
  await expect(sentChips.getByRole("listitem")).toHaveText(["Contoso", "Mail migration", "report.md"]);
  await expect(sentChips.getByRole("button", { name: /^Remove/ })).toHaveCount(0);
  await expect(sentChips.getByRole("listitem").nth(2)).toHaveAttribute("title", report.path);
  // The retired reference has no target.
  await expect(sentChips.getByRole("listitem").first().getByRole("button")).toHaveCount(0);
  await shot("sent-chips", page.locator("article.user").first());

  // Each ask to another bot has its lines in the chat, in the order things happened.
  await page.evaluate(() => window.botkins.setPreferences({ foldTools: true, showThinking: false }));
  const lines = page.locator(".conversation .handoff-divider");
  await expect(lines).toHaveText([
    "Pip called Scout", "Pip called Patch", "Pip called Scout", "Pip called Scout", "Scout responded", "Patch failed", "Scout responded", "Scout responded",
    "Pip called Scout", "Scout responded",
    "Pip called Patch", "Pip called Scout", "Pip called A teammate", "Pip called Scout", "Scout stopped",
  ]);
  await expect(page.locator(".conversation .handoff-divider.live")).toHaveCount(3);
  await shot("asks");

  // A turn's Activity has the asks themselves: the message, what they need back, the reply as Markdown and the steps.
  const rail = page.locator(".work-pane").getByRole("region", { name: "Agent messages" });
  const asks = rail.getByRole("button", { name: /^Message to / });
  const names = () => asks.evaluateAll((all) => all.map((el) => el.getAttribute("aria-label")));
  const openTurn = async (n) => {
    const turn = page.locator(".conversation").getByRole("region", { name: "Turn activity" }).nth(n);
    await turn.locator(".work-story-line").click();
    await turn.getByRole("button", { name: "Log", exact: true }).click();
  };
  await openTurn(0);
  await rail.getByRole("button", { name: /^4 asks to Scout and Patch/ }).click();
  await expect.poll(names).toEqual(["Message to Scout, Answered", "Message to Patch, Failed", "Message to Scout, Answered", "Message to Scout, Answered"]);
  const row = (n) => rail.locator(".agent-rail-row").nth(n);
  await asks.nth(0).click();
  await expect(asks.nth(0)).toHaveAttribute("aria-expanded", "true");
  await expect(row(0)).toContainText("What is the Contoso mail cutover date?");
  await expect(row(0)).toContainText("Needs: A date and who signed off");
  await expect(row(0).locator("strong", { hasText: "Friday, 14:00 UTC." })).toBeVisible();
  await expect(row(0).getByRole("listitem").filter({ hasText: "Ada Park" })).toBeVisible();
  await expect(row(0).getByRole("button", { name: "2 tool steps" })).toHaveAttribute("aria-expanded", "true");
  await expect(row(0).locator(".team-steps")).toContainText("Searching for Contoso cutover");
  await expect(row(0).locator(".team-steps")).toContainText("Reading report.md");
  await shot("ask-detail", page.locator(".work-pane"));
  await asks.nth(0).click();
  await expect(asks.nth(0)).toHaveAttribute("aria-expanded", "false");
  // The failed ask shows its error, and the last message has its own answer.
  await asks.nth(1).click();
  await expect(row(1)).toContainText("Patch is busy in another chat.");
  await asks.nth(3).click();
  await expect(row(3)).toContainText("And the legal hold?");
  await expect(row(3)).toContainText("Still pending review.");
  // The turn at the end, with asks still out. A deleted bot shows as "a bot" without crashing.
  // The pane stays on the turn it was opened for, so it is closed first; the chat's own menu opens the latest.
  await closeWork(page);
  await openWork(page, "Activity");
  await expect.poll(names).toEqual(["Message to Patch, Asked", "Message to Scout, Working · Searching the web", "Message to a bot, Working", "Message to Scout, Stopped"]);
  await asks.nth(2).click();
  await expect(row(2)).toContainText("Can you help?");
  await shot("asks-live", page.locator(".work-pane"));
  await closeWork(page);
  await expect(page.locator(".work-pane")).toHaveCount(0);
  console.log("Sent chips render; the chat marks each ask and answer; a turn's Activity has each ask's message, answer and steps.");

  // The smallest window still fits the lines and chips.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560));
  await page.waitForTimeout(300);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  assert.equal(overflow, false, "no horizontal scroll at 760×560");
  await shot("small-window");
  await typeAtEnd("#");
  await expect(page.getByRole("listbox", { name: "Mention a project, epic, task, wiki page or file" })).toBeVisible();
  await shot("small-hash-menu", undefined, true);
  await page.keyboard.press("Escape");
  await entry().fill("");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1240, 860));

  // The project chip opens its channel.
  await button("Open project Mail migration").click();
  await expect(page.getByRole("region", { name: "Mail migration", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Mail migration" }).first()).toBeVisible();
  console.log("The project chip opens its channel; the retired reference stays a plain label.");

  if (live) {
    await search(page, "New chat");
    await page.getByRole("dialog").getByRole("button", { name: /Pip/ }).click();
    await typeAtEnd("What is the cutover code word of #Mail");
    await page.keyboard.press("Enter");
    await typeAtEnd("? Answer with the code word only.");
    await page.keyboard.press("Enter");
    const id = (await snap()).chats[0].id;
    await expect
      .poll(async () => (await snap()).chats.find((c) => c.id === id)?.messages.find((m) => m.role === "assistant")?.text ?? "", { timeout: 180000 })
      .toContain("PELICAN-7");
    console.log("Live: the reply used the mentioned project's description.");
  } else console.log("Set BOTKINS_LIVE=1 for a real turn that mentions a project.");

  assert.equal(errors.length, 0, errors.join("\n"));
  console.log("Mentions smoke passed. No renderer exceptions." + (shots ? " Screenshots in " + shots : ""));
} finally {
  if (app) await app.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
