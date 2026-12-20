// The production renderer, preload, frame bridge and database in an isolated
// workspace. Seed snapshots stand in for model tools. No live provider is used.
import { _electron, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-studio-"));
const shots = process.env.BOTKINS_STUDIO_SHOTS;
const photo = process.env.BOTKINS_STUDIO_COVER;
const cover = photo ? "linear-gradient(#10242c60, transparent 75%),url(data:image/jpeg;base64," + readFileSync(photo).toString("base64") + ") center / cover" : "#13424a";
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
seedApp(dir);
const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
const now = Date.now();
const projectId = "fieldnotes";
ws.projects = [{ id: projectId, name: "Fieldnotes", description: "Prepare the island issue.", todos: [], lastUsed: now, createdAt: now }];
const names = ["Mira", "Scout", "Orbit"];
const heads = ["mallow", "clover", "orbit"];
const colors = [["#e5658e", "#de577e", "#ffebe0"], ["#80b740", "#b6d650", "#fff0c9"], ["#4487f3", "#f6af37", "#ffedcb"]];
const titles = ["Write the feature", "Verify island facts", "Build the issue page"];
const frame = randomUUID();
const rich = { id: randomUUID(), botId: "pip", kind: "rich_ui", frame, title: "Issue 08", createdAt: now, updatedAt: now };
ws.settings.onboarded = true;
ws.settings.timezones = { home: "Pacific/Honolulu" };
ws.bots.forEach((bot, i) => {
  bot.name = names[i];
  bot.look = { head: heads[i], palette: "custom", eyes: "oval", colors: [...colors[i], "#482412"] };
  const id = randomUUID();
  const runId = randomUUID();
  ws.chats.push({ id, botId: bot.id, projectId, title: titles[i], time: now - 60_000 * i, established: false,
    messages: [
      { role: "user", runId, text: i ? titles[i] : "Turn the island notes into our next issue. Keep it personal." },
      { role: "assistant", runId, text: i ? "The island notes are ready." : "I built the story around the walk to Kallur. Scout checked the route. How does the opening feel?" },
    ] });
  ws.runs.push({ id: runId, chatId: id, title: titles[i], time: now - 60_000 * i, status: "Completed", detail: "" });
});
const thread = ws.chats[0].id;
ws.chats[0].pane = { panels: [rich], active: rich.id };
ws.frames = [{ id: frame, owner: "chat:" + thread, botId: "pip", createdAt: now }];
ws.tasks = [{ id: "review", projectId, title: "Review the Fieldnotes issue", body: "", chatId: thread,
  botId: "pip", priority: "high", review: "person", status: "review", createdBy: "person", createdAt: now, updatedAt: now }];
const frames = join(dir, "data", "frames");
mkdirSync(frames, { recursive: true });
writeFileSync(join(frames, frame + ".json"), "null");
writeFileSync(join(frames, frame + ".html"), `<!doctype html><html><head><meta name="viewport" content="width=device-width">
<style>body{margin:0;color:var(--ink);font:clamp(16px,2.3vw,20px)/1.48 system-ui;letter-spacing:-.014em}header{box-sizing:border-box;height:51vw;min-height:200px;padding:18px 30px;color:white;background:${cover}}
h1{margin:0;font:bold 10.4vw/1.05 system-ui;letter-spacing:-.07em}small{font:bold 14px system-ui;letter-spacing:.08em}
main{padding:26px 32px}h2{font-size:6.1vw;letter-spacing:-.05em;line-height:1.08;margin:0}
button{background:var(--ink);color:var(--canvas);border:0;border-radius:10px;padding:11px 18px;font:600 15px system-ui}</style></head>
<body><header><h1>Fieldnotes</h1><small>ISSUE 08 &nbsp; / &nbsp; FAROE ISLANDS</small></header>
<main><h2>At the edge of Kalsoy</h2><p>The walk to Kallur lighthouse is short on paper. I spent half of it standing still. A narrow path winds along a green ridge, the ocean dropping away on both sides.</p>
<p>Clouds spill over the peaks. By the time the lighthouse comes into view, I’ve lost track of how long I’ve been out here.</p>
<button onclick="window.botkins.sendAnswer('Tighten the intro')">Tighten the intro</button></main></body></html>`);
writeFileSync(file, JSON.stringify(ws));

const app = await _electron.launch({ args: ["."], env });
let page;
const errors = [];
const resize = (w, h) => app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setSize(w, h), [w, h]);
const shot = async name => {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.mouse.move(0, 0);
  await page.waitForTimeout(380);
  await page.screenshot({ path: join(shots, name + ".png") });
};
const button = name => page.getByRole("button", { name, exact: true });
// `byPerson`: a button the person pressed opens Studio. A bot's own open ask (older hosts) never does.
const ask = (seq, panels, close = false, byPerson = !close) => app.evaluate(async ({ BrowserWindow, ipcMain }, { seq, panels, close, byPerson, thread }) => {
  const sender = BrowserWindow.getAllWindows()[0].webContents;
  const state = await ipcMain._invokeHandlers.get("snapshot")({ senderFrame: sender.mainFrame, sender });
  const chat = state.chats.find(c => c.id === thread);
  const active = panels.at(-1)?.id ?? null;
  const previous = chat.pane.ask;
  chat.pane = { panels, active, ask: seq ? { seq, panelId: active, close, byPerson, botId: chat.botId, runId: "issue", at: Date.now() } : previous };
  sender.send("changed", state);
}, { seq, panels, close, byPerson, thread });
try {
  page = await home(app);
  page.setDefaultTimeout(10000);
  page.on("pageerror", e => errors.push(e.message));
  await resize(1487, 1058);
  await page.evaluate(async () => {
    await window.botkins.setPreferences({ appearance: { theme: "light" }, sidebar: { collapsed: false } });
    localStorage.setItem("botkins.startScreen.v1", "inbox");
  });
  await page.reload();
  await button("Briefing").waitFor();
  await app.evaluate(async ({ BrowserWindow, ipcMain }) => {
    const sender = BrowserWindow.getAllWindows()[0].webContents;
    const state = await ipcMain._invokeHandlers.get("snapshot")({ senderFrame: sender.mainFrame, sender });
    const run = state.runs.find(r => r.title === "Build the issue page");
    Object.assign(run, { status: "Working", todos: ["Outline", "Photos", "Layout", "Proof", "Export"].map((title, i) =>
      ({ title, status: i < 3 ? "done" : i === 3 ? "in_progress" : "pending" })) });
    sender.send("changed", state);
  });
  await expect(page.locator(".brief-composer textarea")).toBeVisible();
  await expect(page.locator(".brief-greeting")).toContainText("1 bot is working");
  await shot("Briefing");
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("chooseFiles");
    ipcMain.handle("chooseFiles", () => [{ path: "/tmp/notes.md", name: "notes.md" }]);
  });
  await page.locator(".brief-composer textarea").fill("Keep this draft");
  await button("Attach files").click();
  await page.getByRole("menuitem", { name: "Choose files" }).click();
  await expect(page.locator(".brief-composer .composer-tiles")).toContainText("notes.md");
  await button("Canvas").click();
  await resize(1586, 992);
  await expect(page.locator(".map-ask textarea")).toHaveValue("Keep this draft");
  await expect(page.locator(".map-ask .composer-tiles")).toContainText("notes.md");
  await page.locator(".map-ask .composer-tiles button").first().click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
  await page.locator(".map-ask textarea").fill("");
  await page.locator(".map-project").click();
  await page.getByRole("menuitemradio", { name: "Fieldnotes" }).click();
  const nodes = page.locator(".graph-area .node.branch");
  await expect(nodes).toHaveCount(3);
  await shot("Canvas");
  const box = await nodes.first().boundingBox();
  await page.mouse.move(box.x + 65, box.y + 44);
  await page.mouse.down();
  await page.mouse.move(box.x + 100, box.y + 56, { steps: 5 });
  await page.mouse.up();
  assert.ok(Math.abs((await nodes.first().boundingBox()).x - box.x - 35) < 3);
  await button("Zoom in").click();
  await button("Fit").click();
  await expect(button("100%")).toBeVisible();
  await button("List").click();
  await expect(page.locator(".graph-area.list")).toBeVisible();
  await shot("List");
  await button("Map").click();
  await page.locator(".graph .output").click();
  const pane = page.locator(".side-pane");
  const editor = page.locator(".chat-main .composer textarea");
  await expect(pane).toBeVisible();
  await resize(1487, 1058);
  const preview = page.frameLocator(".pane-rich iframe");
  const revise = preview.getByRole("button", { name: "Tighten the intro" });
  await expect(revise).toBeVisible();
  await shot("Studio");
  await button("Review task").click();
  await expect(page.getByRole("dialog", { name: "Review task" })).toContainText("Review the Fieldnotes issue");
  await button("Request changes").click();
  await page.getByRole("dialog").getByRole("textbox").fill("Mention the ferry");
  await shot("Review");
  await button("Close review").click();
  await editor.fill("Existing text");
  await button("Suggest edits").click();
  await page.getByRole("dialog").getByRole("textbox").fill("trim the opening.");
  await button("Add to draft").click();
  await expect(editor).toHaveValue("Existing text\n\nFor “Issue 08”, trim the opening.");
  const divider = page.getByRole("separator", { name: "Resize Studio" });
  const paneWidth = () => pane.evaluate(el => el.offsetWidth);
  const dragDivider = async dx => {
    await expect.poll(() => divider.evaluate(el => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
    })).toBe(true);
    const box = await divider.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await expect(divider).toHaveAttribute("data-resizing", "true");
    await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
  };
  const initial = await paneWidth();
  await preview.locator("body").evaluate(el => el.dataset.ready = "yes");
  await dragDivider(176);
  await expect.poll(paneWidth).toBe(initial - 176);
  await expect(preview.locator("body")).toHaveAttribute("data-ready", "yes");
  await shot("Resized");
  await divider.press("ArrowLeft");
  await expect.poll(paneWidth).toBe(initial - 160);
  await button("Close Studio").click();
  await button("Open Studio").click();
  await expect.poll(paneWidth).toBe(initial - 160);
  await resize(970, 820);
  await expect(page.locator(".side-pane.drawer")).toBeVisible();
  await page.waitForTimeout(300);
  const drawerWidth = await paneWidth();
  await dragDivider(96);
  await expect.poll(paneWidth).toBe(drawerWidth - 96);
  await resize(1487, 1058);
  await expect.poll(paneWidth).toBe(initial - 160);
  await divider.dblclick();
  await expect.poll(paneWidth).toBe(initial);
  await editor.fill("Keep the ending");
  await button("Focus").click();
  await expect(editor).toBeHidden();
  await revise.click();
  await expect(editor).toBeVisible();
  await expect(editor).toHaveValue("Keep the ending\n\nTighten the intro");
  await expect(revise).toBeVisible();
  await button("Phone preview").click();
  await expect(revise).toBeVisible();
  await shot("Phone");
  await button("Desktop preview").click();
  await button("Focus").click();
  await expect(editor).toBeHidden();
  await button("Show chat").click();
  await expect(editor).toBeVisible();

  // A person's button can reopen Studio; a bot's ask can't. Closing the final item should dismiss
  // the stage, except when the person is using a different, local view.
  const table = { id: randomUUID(), kind: "table", title: "Proofs", botId: "pip",
    createdAt: now, updatedAt: now, columns: ["Story"], rows: [["Kalsoy"]] };
  await ask(1, [rich, table]);
  await expect(pane.locator("td")).toHaveText("Kalsoy");
  await ask(null, [rich]);
  await expect(revise).toBeVisible();
  await ask(null, []);
  await expect(pane).toHaveCount(0);
  await ask(2, [{ ...table, unseen: true }], false, false);
  await expect(pane).toHaveCount(0);
  await expect(page.locator(".chathead-details .pane-dot")).toBeVisible();
  await ask(3, [table]);
  await expect(pane).toBeVisible();
  await page.getByRole("tab", { name: "Plan", exact: true }).click();
  await ask(null, []);
  await expect(page.getByRole("tabpanel", { name: "Plan" })).toBeVisible();
  await ask(4, [table]);
  await expect(pane.locator("td")).toHaveText("Kalsoy");
  await ask(5, [table], true);
  await expect(pane).toHaveCount(0);
  await button("Open Studio").click();
  await expect(pane.locator("td")).toHaveText("Kalsoy");
  await button("Close tab Proofs").click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(pane.locator("td")).toHaveText("Kalsoy");
  await button("Close Studio").click();
  await expect(editor).toHaveValue("Keep the ending\n\nTighten the intro");
  await page.locator(".team-inbox").click();
  await expect(button("Briefing")).toBeVisible();
  await button("Settings").click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await shot("Settings");
  await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Close dialog" }).click();
  // Use the genuine new project thread path with a stand-in at the provider boundary.
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("send");
    ipcMain.handle("send", (_, id, text) => { globalThis.submitted = [id, text]; });
  });
  await page.locator(".brief-composer textarea").fill("Add the ferry timetable");
  await page.locator(".brief-composer .composer-send").click();
  await expect.poll(() => app.evaluate(() => globalThis.submitted?.[1])).toBe("Add the ferry timetable");
  const submitted = await app.evaluate(() => globalThis.submitted[0]);
  const destination = await page.evaluate(async id => (await window.botkins.snapshot()).chats.find(c => c.id === id), submitted);
  assert.equal(destination.projectId, projectId);
  assert.equal(destination.botId, "pip");
  await page.locator(".team-inbox").click();
  await expect(button("Briefing")).toBeVisible();
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "dark" } }));
  await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");
  await shot("Dark");
  await resize(760, 600);
  await expect(page.locator(".brief-composer textarea")).toBeVisible();
  const fits = async selector => {
    const overflow = await page.locator(selector).evaluateAll(els => els.filter(el => el.scrollWidth > el.clientWidth + 2).map(el => el.className));
    assert.deepEqual(overflow, []);
  };
  await shot("Compact");
  await fits(".brief-composer, .inbox-scroll, .brief-decision, .brief-composer .composer-bar");
  await button("Canvas").click();
  await expect(page.locator(".map-ask textarea")).toBeVisible();
  await shot("SmallMap");
  await fits(".work-map .desk-bar, .map-ask, .map-ask .composer-bar");
  await button("Studio").click();
  await expect(page.locator(".side-pane.drawer")).toBeVisible();
  await shot("SmallStudio");
  await fits(".side-pane.drawer .pane-head, .side-pane.drawer .pane-meta");
  assert.deepEqual(errors, []);
  console.log("Briefing, project Canvas, Studio, drag, keyboard, reset and width persistence, frame responses, last item, agent open/close, preserved local view and draft passed.");
} catch (error) {
  await shot("error");
  console.error(errors, (await page?.locator("body").innerText())?.slice(0, 950));
  throw error;
} finally {
  await app.close();
}
