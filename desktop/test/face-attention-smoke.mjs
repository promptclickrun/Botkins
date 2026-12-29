// What waits on the person, in the production renderer with an isolated workspace: a band opens Main, Main
// lists what waits in other threads with its original actions, nothing is read by being listed, an answer
// clears it in Main, on Home and in the profile at once, and a notification opens the exact request.
// The requests and the flow are drawn into the window's state; the calls they make are recorded.
//
//   xvfb-run -a node test/face-attention-smoke.mjs
//   BOTKINS_FACE_SHOTS=/tmp/face xvfb-run -a node test/face-attention-smoke.mjs   also saves screenshots
import { _electron, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { goHome, home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-face-attention-"));
const shots = process.env.BOTKINS_FACE_SHOTS;
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
seedApp(dir);
const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
const now = Date.now();
const team = [["gordie", "Gordie", "mallow", "Chief of staff"], ["glory", "Glory", "orbit", "Research"], ["alfie", "Alfie", "clover", "Reviewer"], ["warren", "Warren", "dune", "Finance"]];
ws.settings.onboarded = true;
ws.settings.appearance = { ...ws.settings.appearance, homeScreen: "faces" };
ws.settings.aiSharing = "allow";
ws.bots = team.map(([id, name, head, role]) => ({ id, name, role, instructions: "Help " + role.toLowerCase() + ".", face: "idle", look: { head, palette: "original" } }));
const chat = (id, botId, title, messages, extra = {}) => ({ id, botId, title, time: now - 60_000, established: true, messages: messages.map(([role, text]) => ({ role, text, runId: "run-" + id })), ...extra });
ws.chats = [
  chat("main-gordie", "gordie", "Main", [["user", "Morning."], ["assistant", "Morning. Two bots have something for you."]], { main: true }),
  chat("main-alfie", "alfie", "Main", [["user", "How is the review going?"], ["assistant", "Nearly there. The ferry post needs a yes from you."]], { main: true }),
  chat("ferry", "alfie", "Ferry post", [["user", "Publish it when it’s ready."], ["assistant", "It reads well. I need your yes."]], { unread: true }),
  chat("island", "alfie", "Island sources", [["user", "Check the ferry times to Kalsoy."], ["assistant", "The first boat leaves Klaksvík at 08:00 and the last one back is 17:10."]], { unread: true }),
  chat("main-warren", "warren", "Main", [["user", "Hi."], ["assistant", "Hi."]], { main: true }),
];
ws.runs = ws.chats.map(({ id, title }) => ({ id: "run-" + id, chatId: id, title, time: now - 60_000, status: "Completed", detail: "" }));
writeFileSync(file, JSON.stringify(ws));

const requests = [
  { id: "publish", kind: "permission", botId: "alfie", chatId: "ferry", title: "Publish the ferry post?", time: now - 30_000 },
  { id: "photo", kind: "question", botId: "alfie", chatId: "ferry", title: "Which cover photo?", time: now - 20_000, options: [{ label: "The harbor" }, { label: "The lighthouse" }] },
];
const workflowRuns = [{ id: "flow-run", workflowId: "flow", workflowName: "Studio invoices", trigger: "manual", status: "waiting_approval", startedAt: now, steps: [],
  pendingApproval: { nodeId: "pay", label: "Pay the studio invoice?", message: "Studio North, $420, due Friday.", requestedAt: now } }];

const app = await _electron.launch({ args: ["."], env });
const errors = [];
try {
  const page = await home(app);
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (error) => errors.push(error.message));
  const resize = (w, h) => app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [w, h]);
  const shot = async (name) => {
    if (!shots) return;
    mkdirSync(shots, { recursive: true });
    await page.mouse.move(2, 2);
    for (const theme of ["dark", "light"]) {
      await page.evaluate((value) => window.botkins.setPreferences({ appearance: { theme: value } }), theme);
      await page.waitForTimeout(700);
      await page.screenshot({ path: join(shots, name + "-" + theme + ".png") });
    }
  };
  // Every state the window reads carries what is waiting; an answer takes it out, as the computer would.
  await app.evaluate(({ ipcMain, BrowserWindow }, waiting) => {
    globalThis.waiting = waiting;
    globalThis.calls = [];
    const real = ipcMain._invokeHandlers.get("snapshot");
    const read = async (event) => ({ ...(await real(event)), ...globalThis.waiting });
    const { webContents } = BrowserWindow.getAllWindows()[0];
    const send = webContents.send.bind(webContents);
    webContents.send = (channel, value) => send(channel, channel === "changed" ? { ...value, ...globalThis.waiting } : value);
    const answer = (name, drop) => {
      ipcMain.removeHandler(name);
      ipcMain.handle(name, async (event, ...args) => {
        globalThis.calls.push([name, ...args]);
        drop(args[0]);
        send("changed", await read(event));
        return true;
      });
    };
    ipcMain.removeHandler("snapshot");
    ipcMain.handle("snapshot", read);
    // This computer's own plans never reach a screenshot.
    ipcMain.removeHandler("providerUsage");
    ipcMain.handle("providerUsage", () => []);
    answer("respond", (id) => { globalThis.waiting.requests = globalThis.waiting.requests.filter((request) => request.id !== id); });
    answer("workflowRespondApproval", () => { globalThis.waiting.workflowRuns = []; });
  }, { requests, workflowRuns });
  const calls = () => app.evaluate(() => globalThis.calls);
  const unread = () => page.evaluate(async () => (await window.botkins.snapshot()).chats.filter((c) => c.unread).map((c) => c.id).sort());
  await resize(1280, 860);
  await page.evaluate(async () => {
    await window.botkins.setPreferences({ appearance: { theme: "light" } });
  });
  await page.reload();
  await page.locator(".face-home").waitFor();
  const band = (name) => page.locator(".face-band", { has: page.locator(".face-name", { hasText: new RegExp("^" + name + "$") }) });
  const list = page.locator(".updates-panel .face-attention");
  // What waits is behind the pill under the face, and never over the messages.
  const pill = page.locator(".face-updates");
  const openList = async () => { await pill.click(); await list.waitFor(); };
  const heads = () => list.locator(".face-wait-head strong").allTextContents();

  await expect(band("Alfie")).toHaveAttribute("aria-label", "Alfie, Reviewer, Needs you");
  await expect(band("Warren")).not.toHaveAttribute("aria-label", /Needs you/);
  await shot("attention-home");

  // The band opens Main, which lists what waits in the threads. Listing it reads nothing.
  await band("Alfie").click({ position: { x: 60, y: 60 } });
  await expect(pill).toHaveText("2 need you · 1 update");
  await expect(page.locator(".face-attention")).toHaveCount(0);
  await shot("attention-pill");
  await openList();
  assert.deepEqual(await heads(), ["Publish the ferry post?", "Which cover photo?", "Island sources"]);
  await expect(page.locator(".face-chat article", { hasText: "Nearly there." })).toBeVisible();
  await expect(list.locator(".face-wait-head").first()).toHaveAttribute("aria-expanded", "true");
  assert.deepEqual(await unread(), ["ferry", "island"]);
  await expect(page.locator(".face-flight")).toHaveCount(0);
  await shot("attention-main");

  // Its original action answers the original request, once, and the next one stays closed.
  await list.getByRole("button", { name: /^(Allow|Approve)/ }).first().click();
  await expect(list.locator(".face-wait-head").first()).toContainText("Which cover photo?");
  const [answered] = await calls();
  assert.deepEqual(answered.slice(0, 2), ["respond", "publish"]);
  await expect(list.locator(".face-wait-head").first()).toHaveAttribute("aria-expanded", "false");

  // Closed and opened again, the same list is there.
  await page.keyboard.press("Escape");
  await expect(list).toBeHidden();
  await expect(pill).toHaveText("1 needs you · 1 update");

  // The profile shows the same rest.
  await page.locator(".face-head-avatar").click();
  const profile = page.locator(".work-pane");
  await expect(profile.locator(".face-wait-head").first()).toContainText("Which cover photo?");
  await shot("attention-profile");
  await page.keyboard.press("Escape");
  await expect(profile).toHaveCount(0);

  // Dismiss puts a request aside for today, everywhere at once. Undo and Restore dismissed bring it back.
  const photo = (from) => from.locator(".face-wait-head", { hasText: "Which cover photo?" });
  const putAside = () => list.getByRole("button", { name: "Dismiss Which cover photo? for today" }).click();
  await openList();
  await putAside();
  await expect(photo(list)).toHaveCount(0);
  await list.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(photo(list)).toHaveCount(1);
  await putAside();
  await shot("attention-dismissed");
  const restore = (from) => from.getByRole("button", { name: "Restore dismissed (1)" });
  await expect(restore(list)).toBeVisible({ timeout: 15_000 });
  await goHome(page);
  await expect(band("Alfie")).not.toHaveAttribute("aria-label", /Needs you/);
  await band("Alfie").click({ position: { x: 60, y: 60 } });
  await openList();
  await expect(restore(list)).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator(".face-head-avatar").click();
  await expect(photo(profile)).toHaveCount(0);
  await restore(profile).click();
  await expect(photo(profile)).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(profile).toHaveCount(0);
  await openList();
  await expect(photo(list)).toHaveCount(1);
  assert.equal((await calls()).length, 1, "putting a request aside answers nothing");

  // The way to the exact thread. Opening it is what reads it.
  // Its row says so once, inside: there is no second way on the row itself.
  const sources = list.locator("[data-wait]", { hasText: "Island sources" });
  await expect(sources.locator(".face-wait-go")).toHaveCount(0);
  await sources.locator(".face-wait-head").click();
  await sources.getByRole("button", { name: "Open chat", exact: true }).click();
  await expect(page.locator(".face-chat article", { hasText: "Klaksvík" })).toBeVisible();
  await expect.poll(unread).toEqual(["ferry"]);

  // A notification for a flow has no chat: it opens the primary's Main at that flow, which is answered there.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send("open-item", { kind: "workflow", id: "flow-run" }));
  await expect(list.locator(".face-wait-head").first()).toBeFocused();
  await expect(list.locator(".face-wait-head").first()).toContainText("Pay the studio invoice?");
  await expect(list).toContainText("Alfie needs you");
  await shot("attention-primary");
  await list.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(list).not.toContainText("Pay the studio invoice?");
  assert.deepEqual((await calls()).at(-1).slice(0, 4), ["workflowRespondApproval", "flow-run", "pay", "approved"]);

  // The other bot's row opens its Main. A narrow window keeps everything inside.
  await list.locator(".face-wait-head", { hasText: "Alfie needs you" }).click();
  await expect(list).toBeHidden();
  await openList();
  await expect(list.locator(".face-wait-head").first()).toContainText("Which cover photo?");
  await resize(480, 760);
  const [box, width] = [await list.boundingBox(), await page.evaluate(() => innerWidth)];
  assert.ok(box.x >= 0 && box.x + box.width <= width, JSON.stringify({ box, width }));
  await shot("attention-main-narrow");

  // A to-do's reminder opens the to-dos.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send("open-item", { kind: "todos" }));
  await expect(page.getByRole("dialog", { name: "My to-dos" })).toBeVisible();
  await shot("attention-todos");
  assert.deepEqual(errors, []);
  console.log("Face attention smoke passed.");
} finally {
  await app.close();
}
