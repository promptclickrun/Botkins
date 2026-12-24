// The dock smoke: the real app with the dock on, on a Mac, Windows and Linux. No model runs.
// Checks what the system does with the window and not only what the app asks for: it is there, clear,
// on top and without the focus, stands where each place says, opens without moving, follows a drag,
// keeps the droplet's spot, comes and goes with the setting, and draws nothing at rest. Then what a person
// must be able to trust: nothing is sent once it is closed, the keyboard goes back to the app they were in,
// a call never goes on unseen, and it doesn't keep the app running.
// Set DOCK_SHOTS to a folder to save a picture of each step.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron } from "@playwright/test";
import { DOCK_EDGE, DOCK_PAD, DOCK_PLACES, DOCK_STYLES, dockBox } from "../desktop/dock.mjs";
import { fullScreen, openDesk } from "./fixtures/desk.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-dock-"));
const shots = process.env.DOCK_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const env = { ...process.env, BOTKINS_DATA_DIR: dir, BOTKINS_PROVIDERS: "copilot", BOTKINS_SIGNED_OUT: "1", BOTKINS_DOCK: "on" };
delete env.ELECTRON_RUN_AS_NODE;

const now = Date.now(), HOUR = 3_600_000;
const team = [["gordie", "Gordie", "mallow"], ["glory", "Glory", "orbit"], ["alfie", "Alfie", "clover"], ["proof", "Proof", "wisp"], ["chirp", "Chirp", "ripple"], ["warren", "Warren", "dune"]];
const bots = team.map(([id, name, head]) => ({ id, name, role: "", instructions: name, face: "idle", look: { head, palette: "original" } }));
const chats = bots.map((bot, i) => ({ id: "main-" + bot.id, botId: bot.id, title: bot.name, main: true, time: now - i * HOUR, established: false, ...(i === 2 && { unread: true }),
  messages: [{ role: "user", text: "Are the ferry times in?", time: now - 2 * HOUR }, { role: "assistant", text: "Out 7:40 AM, back 4:10 PM.", time: now - HOUR }] }));
// A thread of Glory's has an answer that nobody has read: her number leads there, not to her Main.
chats.push({ id: "thread-glory", botId: "glory", title: "Cover proofs", time: now - HOUR / 2, established: false, unread: true,
  messages: [{ role: "user", text: "Send me the proofs.", time: now - HOUR }, { role: "assistant", text: "Three layouts are up.", time: now - HOUR / 2 }] });
const seed = (dir) => {
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(join(dir, "data", "workspace.json"), JSON.stringify({ bots, chats, runs: [], settings: { onboarded: true, aiSharing: "allow", dock: { enabled: true } } }));
};
seed(dir);

/** Said when something doesn't happen: how the dock stood then. */
let stands = async () => "";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, test, ms = 15_000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < ms) {
    last = await test();
    if (last) return last;
    await wait(60);
  }
  assert.fail(what + " (last: " + JSON.stringify(last) + ") " + (await stands().catch(String)));
}

/** The first start of a host that was just built: 16 seconds on CI's Mac. */
const FIRST = 180_000;
let app, desk, said = "";
const errors = [];
/** The app on a data folder. What it and its host say is kept for the message of a start that fails. */
async function launch(root, ...args) {
  const begun = Date.now();
  said = "";
  app = await _electron.launch({ args: [".", ...args], env: { ...env, BOTKINS_DATA_DIR: root } });
  app.process().stderr.on("data", (text) => (said = (said + text).slice(-4000)));
  stands = async () => {
    let log = "";
    try {
      log = readFileSync(join(root, "logs", "host.log"), "utf8").slice(-4000);
    } catch {
      log = "none";
    }
    return "\nwindows: " + JSON.stringify(app.windows().map((one) => one.url())) + "\nthe app said: " + said + "\nthe host's log: " + log;
  };
  return () => console.log("started in", Math.round((Date.now() - begun) / 1000) + " s");
}
try {
  const started = await launch(dir);
  app.on("window", (page) => page.on("pageerror", (error) => errors.push(error.message)));
  const page = await until("the main window", () => app.windows().find((one) => one.url().endsWith("index.html")), FIRST);
  await page.waitForFunction(() => !!window.botkins);
  started();
  let dock = await until("the dock's page", () => app.windows().find((one) => one.url().includes("mode=dock")));
  /** The window as the system has it now. */
  const seen = () => app.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows().find((one) => one.webContents.getURL().includes("mode=dock"));
    return win ? { bounds: win.getBounds(), visible: win.isVisible(), focused: win.isFocused(), top: win.isAlwaysOnTop(), area: screen.getPrimaryDisplay().workArea } : null;
  });
  const setting = async () => (await page.evaluate(() => window.botkins.snapshot())).settings.dock;
  const set = (patch) => page.evaluate((patch) => window.botkins.setPreferences({ dock: patch }), patch);
  const state = () => dock.evaluate(() => window.botkins.dockState());
  /** Where the glass is on the screen, by the system's own word for the window. */
  const glass = async () => {
    const [{ bounds }, said] = [await seen(), await state()];
    const { bar, width, height } = said.open ? said.room : said.rest;
    return { x: bounds.x + bar.x, y: bounds.y + bar.y, right: Math.abs(bounds.width - width) + Math.abs(bounds.height - height) <= 2 };
  };
  // The last things its page heard, for the message of a step that fails.
  await dock.evaluate(() => {
    const heard = (window.__heard = []);
    const note = (event) => {
      const on = event.target instanceof Element ? event.target.className || event.target.tagName : "window";
      heard.push(event.type + (event.key ? " " + event.key : "") + " on " + on + " in " + document.querySelector(".dock-stage")?.dataset.mode);
      if (heard.length > 24) heard.shift();
    };
    for (const type of ["keydown", "click", "focus", "blur", "visibilitychange"]) window.addEventListener(type, note, true);
  });
  stands = async () => JSON.stringify({ window: await seen(), page: await dock.evaluate(() => ({ mode: document.querySelector(".dock-stage")?.dataset.mode, hidden: document.hidden, focus: document.hasFocus(), on: document.activeElement?.outerHTML.slice(0, 120), dragging: document.querySelector(".dock-stage")?.dataset.dragging, mark: document.querySelector(".dock-mark")?.title, call: document.querySelector(".dock-call")?.textContent, heard: window.__heard })) });
  const near = (a, b, by = 2) => Math.abs(a.x - b.x) <= by && Math.abs(a.y - b.y) <= by;
  /** The bot the person presses. A droplet's row of small faces has the same names while it fades. */
  const gordie = (style) => (style === "droplet" ? dock.locator(".dock-drop") : dock.getByRole("button", { name: /^Gordie/ }).first());
  let step = 0;
  async function shot(name) {
    if (!shots) return;
    const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows().find((one) => one.webContents.getURL().includes("mode=dock")).webContents.capturePage()).toPNG().toString("base64"));
    writeFileSync(join(shots, String(++step).padStart(2, "0") + "-" + name + ".png"), Buffer.from(png, "base64"));
  }

  // ---- There, on top, and not in the way.
  const first = await until("the dock is shown, on top", async () => { const now = await seen(); return now?.visible && now.top ? now : null; });
  assert.equal(first.focused, false);
  const asks = await dock.evaluate(() => ["prefers-reduced-transparency: reduce", "prefers-reduced-motion: reduce", "prefers-contrast: more"].filter((one) => matchMedia("(" + one + ")").matches));
  console.log("work area", JSON.stringify(first.area), "on", process.platform, asks.length ? "with " + asks.join(", ") : "", await dock.evaluate(() => (document.querySelector(".dock-stage[data-plain]") ? "without WebGL" : "")));
  // A Mac focuses a new window's first button by itself. No one is using the keyboard, so there is no ring.
  await dock.evaluate(() => document.querySelector(".dock-drop").focus());
  const ring = () => dock.evaluate(() => getComputedStyle(document.activeElement).outlineColor);
  assert.equal(await ring(), "rgba(0, 0, 0, 0)", "a ring round a dock no one is using");
  // Some machines that run this ask for less transparency. The pictures show the glass.
  await app.evaluate(async ({ BrowserWindow }) => {
    const { debugger: tools } = BrowserWindow.getAllWindows().find((one) => one.webContents.getURL().includes("mode=dock")).webContents;
    tools.attach();
    await tools.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "no-preference" }] });
  });

  // ---- Every style stands where each place says, wholly on the screen, and opens without moving.
  for (const style of DOCK_STYLES) for (const place of DOCK_PLACES) {
    await set({ style, place });
    const want = dockBox({ style, place, along: 0.5, spot: null }, first.area, bots.length);
    await until(style + " stands at " + place, async () => { const at = await glass(); return at.right && near(at, want); });
    assert.ok(want.x >= first.area.x + DOCK_EDGE && want.y >= first.area.y + DOCK_EDGE);
    if (place !== "top") continue;
    await wait(400);
    await shot(style + "-rest");
    await gordie(style).click();
    if (style === "droplet") await dock.getByRole("button", { name: "Message", exact: true }).click();
    await until(style + " opens in place", async () => (await state()).open && (await glass()).right && near(await glass(), want));
    await until("the message box has the keyboard", () => dock.evaluate(() => document.activeElement?.tagName === "TEXTAREA"));
    const pushed = () => dock.evaluate(() => [...document.querySelectorAll("[data-piece]")].filter((one) => getComputedStyle(one).margin !== "0px").map((one) => one.dataset.piece));
    assert.deepEqual(await pushed(), [], "pieces that a page's own rules push off their glass");
    await dock.keyboard.insertText("Which cover?");
    await wait(500);
    await shot(style + "-open");
    // A draft is kept from one style to the next, so this one is taken out again.
    await dock.locator(".dock-field textarea").fill("");
    await dock.keyboard.press("Escape");
    await until(style + " is back at rest", async () => !(await state()).open && (await glass()).right && near(await glass(), want));
    // The keyboard went back with it, so no ring is left on a dock no one is using.
    assert.equal(await dock.evaluate(() => "keys" in document.documentElement.dataset), false, "a ring after Escape");
  }

  // ---- A drag follows the pointer. The pointer is the test's; the window is the system's.
  await set({ style: "droplet", place: "top" });
  await until("the droplet is back", async () => (await glass()).right && (await state()).style === "droplet");
  const pointer = (x, y) => app.evaluate(({ screen }, at) => { globalThis.__pointer = at; screen.getCursorScreenPoint = () => globalThis.__pointer; }, { x, y });
  const grip = { x: 40, y: 30 }, at = await glass();
  await pointer(at.x + grip.x, at.y + grip.y);
  await dock.evaluate((grip) => window.botkins.dockDrag("start", grip), grip);
  for (let i = 1; i <= 12; i++) {
    await pointer(Math.round(first.area.x + 200 + 30 * i), Math.round(first.area.y + 80 + 20 * i));
    await wait(20);
  }
  const put = { x: first.area.x + 560 - grip.x, y: first.area.y + 320 - grip.y };
  await until("the window is under the pointer", async () => near(await glass(), put, 3));
  await dock.evaluate(() => window.botkins.dockDrag("end"));
  const saved = await until("its spot is kept", async () => (await setting()).spot);
  await until("it stays exactly there", async () => near(await glass(), put, 3));
  assert.ok(saved.x > 0 && saved.y > 0, JSON.stringify(saved));

  // ---- Another style in the middle of a drag, from a phone say, waits until the dock is let go.
  await dock.evaluate((grip) => window.botkins.dockDrag("start", grip), grip);
  await set({ style: "composer" });
  await wait(300);
  assert.deepEqual([(await seen()).bounds.width, await dock.locator(".dock-drop").count()], [first.bounds.width, 1], "it changed in the person's hand");
  await dock.evaluate(() => window.botkins.dockDrag("end"));
  await until("it has the other style once it is let go", async () => (await state()).style === "composer" && (await dock.locator(".dock-stand").count()) === 1);
  await set({ style: "droplet", spot: saved });
  await until("the droplet is on its spot again", async () => (await state()).style === "droplet" && near(await glass(), put, 3));

  // ---- Nothing is drawn at rest.
  await wait(1200);
  const frames = await dock.evaluate(() => new Promise((done) => {
    let count = 0;
    const real = window.requestAnimationFrame;
    window.requestAnimationFrame = (fn) => (count++, real.call(window, fn));
    setTimeout(() => done(count), 1500);
  }));
  assert.equal(frames, 0, "frames asked for at rest");

  // ---- Closed, it is closed: what is typed next goes to no bot, and the keyboard goes back.
  const chat = async (id) => (await page.evaluate(() => window.botkins.snapshot())).chats.find((one) => one.id === id);
  const written = async () => (await page.evaluate(() => window.botkins.snapshot())).chats.reduce((sum, one) => sum + (one.count ?? one.messages.length), 0);
  await set({ style: "composer", place: "top" });
  await until("the composer is back", async () => (await state()).style === "composer" && (await glass()).right);
  const before = await written();
  const field = dock.locator(".dock-field textarea");
  await field.click();
  await until("it is open", async () => (await state()).open);
  await dock.keyboard.insertText("Half a thought");
  await dock.evaluate(() => {
    window.__hid = 0;
    document.addEventListener("visibilitychange", () => window.__hid++);
  });
  await dock.keyboard.press("Escape");
  await until("it is closed", async () => !(await state()).open && !(await seen()).focused);
  // The window hasn't the keyboard any more. Typed at its page all the same, the words go nowhere.
  await dock.keyboard.insertText(" and a password");
  await dock.keyboard.press("Enter");
  await wait(500);
  console.log("hidden and shown while it gave the keyboard back:", await dock.evaluate(() => window.__hid));
  assert.deepEqual([await field.inputValue(), await written()], ["Half a thought", before]);
  // A Mac's page gave its focus to the next button, and Enter opened the choice of bots. Escape goes back a step at a time.
  for (let steps = 0; steps < 2 && (await state()).open; steps++) {
    await dock.keyboard.press("Escape");
    await wait(900);
  }
  await until("it is at rest", async () => !(await state()).open);

  // ---- Another style keeps the chat and the draft.
  await field.click();
  await until("it is open again", async () => (await state()).open);
  await set({ style: "roster" });
  await until("the roster has the draft", async () => (await state()).style === "roster" && (await state()).open && (await field.inputValue().catch(() => "")) === "Half a thought");
  await dock.keyboard.press("Escape");
  await until("the roster is at rest", async () => !(await state()).open);

  // ---- A number leads to the thread that waits, and what is read here is read.
  assert.equal((await chat("thread-glory")).unread, true);
  await dock.getByRole("button", { name: /^Glory/ }).first().click();
  await until("Glory's thread", () => dock.locator(".dock-card header small").textContent().then((text) => text === "Cover proofs", () => false));
  await until("it is read", async () => !(await chat("thread-glory")).unread);
  await shot("thread");
  await dock.keyboard.press("Escape");
  await until("back at rest", async () => !(await state()).open);

  // ---- Links to the web and Copy work from a reply, and no other kind of link does.
  await dock.evaluate(() => window.botkins.copyText("Miss the last boat"));
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), "Miss the last boat");
  await assert.rejects(dock.evaluate(() => window.botkins.openLink("file:///etc/hosts")), /Open this link in Botkins/);

  // ---- Only the page whose voice needs it may connect peer to peer.
  const policies = () => app.evaluate(({ BrowserWindow }) => {
    const all = BrowserWindow.getAllWindows().map((one) => one.webContents), is = (mode) => all.find((one) => (mode ? one.getURL().includes("mode=dock") : one.getURL().endsWith("index.html")));
    return [is(false), is(true)].map((one) => (one.getWebRTCIPHandlingPolicy() === "default_public_interface_only" ? "open" : "shut"));
  });
  const voice = (where, name, ...args) => where.evaluate(([name, args]) => window.botkins[name](...args), [name, args]);
  const bound = { provider: "elevenlabs", selection: (await page.evaluate(() => window.botkins.snapshot())).remote?.selection };
  await voice(page, "beginLiveVoice", "main-gordie", bound);
  await voice(page, "startLiveVoice", "main-gordie", { prepare: true });
  assert.deepEqual(await policies(), ["open", "shut"]);
  await voice(dock, "beginLiveVoice", "main-gordie", bound);
  assert.deepEqual(await policies(), ["shut", "shut"], "the main window's call was taken over");
  await voice(dock, "startLiveVoice", "main-gordie", { prepare: true });
  assert.deepEqual(await policies(), ["shut", "open"]);
  await voice(dock, "endLiveVoice", "");
  await voice(page, "previewLiveVoice", { prepare: true });
  assert.deepEqual(await policies(), ["open", "shut"], "a preview in Settings after a call in the dock");
  await voice(page, "previewLiveVoice", { stop: true });
  assert.deepEqual(await policies(), ["shut", "shut"]);

  // ---- A call that is put aside is still seen, survives another style and place, and one click ends it.
  await app.evaluate(({ ipcMain }) => {
    // The provider is a stand-in that never answers: the call stays "starting".
    ipcMain.removeHandler("voiceSettings");
    ipcMain.handle("voiceSettings", () => ({ ready: true, live: { provider: "elevenlabs" }, providers: { codex: {}, openai: {}, azure: {}, gemini: {}, elevenlabs: { hasKey: true } } }));
    ipcMain.removeHandler("startLiveVoice");
    // Held on to: Electron answers for a promise that was collected, with "reply was never sent", and the call would fail.
    globalThis.__unanswered = [];
    ipcMain.handle("startLiveVoice", () => new Promise((resolve) => globalThis.__unanswered.push(resolve)));
  });
  await dock.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => new AudioContext().createMediaStreamDestination().stream;
  });
  const mark = dock.getByRole("button", { name: "End live voice with Gordie" });
  const call = async (style) => {
    await gordie(style).click();
    await until("open for a call", async () => (await state()).open);
    await dock.getByRole("button", { name: style === "droplet" ? "Talk" : "Talk with Gordie", exact: true }).click();
    await until("the call", () => dock.locator(".dock-call strong").textContent().then((text) => /Gordie/.test(text)));
  };
  // The droplet holds the bot the person was with last.
  await dock.getByRole("button", { name: /^Gordie/ }).first().click();
  await until("with Gordie", async () => (await state()).open);
  await dock.keyboard.press("Escape");
  await until("Gordie is put aside", async () => !(await state()).open);
  await set({ style: "droplet", place: "top" });
  await until("the droplet", async () => (await state()).style === "droplet" && (await glass()).right);
  await call("droplet");
  assert.equal(await mark.count(), 0);
  // A bot asks meanwhile: the call says so, before its caption.
  const asking = await page.evaluate(() => window.botkins.snapshot());
  asking.requests = [{ id: "ask-1", chatId: "main-alfie", botId: "alfie", kind: "permission", title: "Book the 7:40 ferry?", time: Date.now() }];
  const tell = (state) => app.evaluate(({ BrowserWindow }, state) => BrowserWindow.getAllWindows().find((one) => one.webContents.getURL().includes("mode=dock")).webContents.send("changed", state), state);
  await tell(asking);
  await until("the call says who needs an answer", async () => (await dock.locator(".dock-call strong").textContent()) === "Alfie needs you" && (await dock.locator(".dock-call small").textContent()) === "Book the 7:40 ferry?");
  assert.equal(await dock.getByRole("button", { name: "Open in Botkins: Alfie needs you" }).count(), 1);
  await wait(600);
  await shot("call-asks");
  await tell({ ...asking, requests: [] });
  await until("and goes on when it has one", async () => /Gordie/.test(await dock.locator(".dock-call strong").textContent()));
  await set({ place: "right" });
  await until("the call goes on at the right side", async () => (await state()).open && (await dock.locator(".dock-call:not([inert])").count()) === 1);
  await set({ style: "composer", place: "top" });
  await until("the call goes on in the composer", async () => (await state()).style === "composer" && (await state()).open && (await dock.locator(".dock-call:not([inert])").count()) === 1);
  await set({ style: "droplet" });
  await until("and back in the droplet", async () => (await state()).style === "droplet" && (await state()).open && (await dock.locator(".dock-call:not([inert])").count()) === 1);
  // A click puts it aside.
  await gordie("droplet").click();
  await until("at rest with a call", async () => !(await state()).open && (await mark.count()) === 1);
  await wait(500);
  await shot("call-at-rest");
  await mark.click();
  await until("the call is over", async () => (await mark.count()) === 0);
  assert.equal((await state()).open, false);

  // ---- What the system says, on a Mac and Windows.
  desk = await openDesk(dir);
  if (desk) {
    const pid = await app.evaluate(() => process.pid), box = async () => (await seen()).bounds;
    const other = await desk.other();
    await until(other + " is in front", async () => (await desk.front()).app.toLowerCase() === other.toLowerCase(), 25_000);
    const at = await box();
    // The pointer of the steps before still lies on the glass, where the window is whole.
    await dock.mouse.move(2, 2);
    await wait(300);
    if (desk.at) {
      // The corner of the resting window is the other app's, or the desktop's. The glass is the dock's.
      assert.equal((await desk.at(at.x + at.width / 2, at.y + at.height / 2)).title, "Botkins dock");
      assert.notEqual((await desk.at(at.x + 3, at.y + 3)).title, "Botkins dock", "the clear corner takes clicks");
      await desk.click(at.x + at.width / 2, at.y + at.height / 2);
      await until("a real click opens it", async () => (await state()).open);
      await until("and gives it the keyboard", async () => (await seen()).focused);
    } else {
      await gordie("droplet").click();
      await dock.getByRole("button", { name: "Message", exact: true }).click();
      await until("it has the keyboard", async () => (await seen()).focused);
      assert.equal((await desk.front()).app, other, "a panel takes the keyboard and leaves the other app in front");
    }
    await dock.keyboard.press("Escape");
    await until("it gives the keyboard back", async () => !(await seen()).focused);
    assert.equal((await desk.front()).app.toLowerCase(), other.toLowerCase());
    await until("it rests", async () => !(await state()).open);
    const rested = await seen();
    assert.deepEqual([rested.visible, rested.top], [true, true]);

    // An app in full screen has the screen to itself: the dock goes out of its way, and comes back after it.
    // What Windows told a dock made from here on, and how the dock stood at each step, for the message of a failure.
    await app.evaluate(({ BrowserWindow }) => {
      const told = (globalThis.dockTold = []), hook = BrowserWindow.prototype.hookWindowMessage;
      if (hook) BrowserWindow.prototype.hookWindowMessage = function (message, fn) {
        told.push("listening");
        return hook.call(this, message, (word, value) => (told.push(word.readUInt32LE(0) + ":" + value.readUInt32LE(0)), fn(word, value)));
      };
    });
    const steps = [], how = stands;
    const step = async (name) => {
      const now = await seen();
      steps.push(name + ": " + (now ? (now.visible ? "shown" : "hidden") + (now.top ? ", on top" : ", not on top") : "no window"));
    };
    stands = async () => {
      await step("now");
      return JSON.stringify({ steps, told: await app.evaluate(() => globalThis.dockTold) }) + " " + (await how());
    };
    const big = await fullScreen(dir);
    await step("beside it");
    const onScreen = desk.shown
      ? async () => (await desk.shown(pid)).some((one) => one.layer > 0 && Math.abs(one.width - at.width) < 3 && Math.abs(one.height - at.height) < 3)
      : async () => (await desk.at(at.x + at.width / 2, at.y + at.height / 2)).title === "Botkins dock";
    // Windows may leave a new app behind the one in front; a click in its middle brings it up, as a person would.
    if (desk.click) {
      const { area } = await seen();
      await desk.click(area.x + area.width / 2, area.y + area.height / 2);
    }
    await until("the dock is out of its way", async () => !(await onScreen()));
    await step("out of its way");
    // Turned on beside it, it stays out too.
    const gone = dock;
    await set({ enabled: false });
    await until("turned off", async () => (await seen()) === null);
    await set({ enabled: true });
    dock = await until("the dock's new page", () => app.windows().find((one) => one !== gone && one.url().includes("mode=dock")));
    await dock.waitForFunction(() => !!window.botkins);
    await wait(3000);
    await step("turned on beside it");
    assert.equal(await onScreen(), false, "turned on beside an app in full screen, it came over it");
    await big.close();
    await step("alone again");
    await until("and back after it", onScreen);
    // Also the one that was made beside it: on Windows it has to get back on top.
    await until("and on top again", async () => (await seen()).top);
    const back = (await seen()).bounds;
    assert.ok(near(back, at), JSON.stringify({ back, at }));
    console.log("beside an app in full screen:", JSON.stringify(steps));
    stands = how;
  }

  // ---- Off, it is gone; on again, it is where it was put.
  await set({ style: "droplet", spot: saved });
  await until("the droplet is back on its spot", async () => near(await glass(), put, 3));
  await set({ enabled: false });
  await until("the window is gone", async () => (await seen()) === null);
  await set({ enabled: true });
  await until("it comes back", async () => (await seen())?.visible);
  const back = await seen();
  assert.ok(near({ x: back.bounds.x + DOCK_PAD, y: back.bounds.y + DOCK_PAD }, put, 3), JSON.stringify({ back: back.bounds, put }));
  assert.deepEqual(errors, []);

  // ---- With "Keep running" off, it goes with the last window beside it.
  await page.evaluate(() => window.botkins.setPreferences({ background: { keepRunning: false } }));
  const over = new Promise((resolve) => app.process().once("exit", resolve));
  await app.evaluate(({ BrowserWindow }) => void setTimeout(() => BrowserWindow.getAllWindows().find((one) => one.webContents.getURL().endsWith("index.html")).close(), 50));
  await Promise.race([over, wait(12_000).then(() => assert.fail("the dock alone keeps the app running"))]);

  // ---- Started with the computer, there is no window but the dock. Turning it off leaves the app and its tray icon.
  const quiet = join(dir, "quiet");
  seed(quiet);
  await launch(quiet, "--hidden");
  const alone = await until("the dock with no other window", () => app.windows().find((one) => one.url().includes("mode=dock")), FIRST);
  await until("it is shown", async () => (await seen())?.visible);
  assert.equal(app.windows().some((one) => one.url().endsWith("index.html")), false);
  await app.evaluate(({ Tray }) => {
    const set = Tray.prototype.setContextMenu;
    Tray.prototype.setContextMenu = function (menu) {
      globalThis.trayMenu = menu;
      return set.call(this, menu);
    };
  });
  // The icon's menu is made again after a change to the dock.
  await alone.evaluate(async () => {
    await window.botkins.dockDrag("start", { x: 4, y: 4 });
    await window.botkins.dockDrag("end");
  });
  const checked = (click) => app.evaluate((_, click) => {
    const item = globalThis.trayMenu?.items.find((one) => one.label === "Show dock");
    const was = item?.checked ?? null;
    if (click) item.click();
    return was;
  }, click);
  await until("the tray says it is on", async () => (await checked(false)) === true);
  const running = app.process();
  await checked(true);
  await until("the tray turned it off", async () => (await seen().catch(() => null)) === null);
  await wait(1500);
  assert.equal(running.exitCode, null, "turning the dock off quit the app");
  await until("the tray says it is off", async () => (await checked(false)) === false);
  await checked(true);
  await until("the tray turned it on", async () => (await seen())?.visible);
  console.log("dock smoke passed");
} finally {
  await desk?.close();
  await app?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
