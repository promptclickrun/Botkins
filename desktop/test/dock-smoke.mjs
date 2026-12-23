// The dock smoke: the real app with the dock on, on a Mac, Windows and Linux. No model runs.
// Checks what the system does with the window and not only what the app asks for: it is there, clear,
// on top and without the focus, stands where each place says, opens without moving, follows a drag,
// keeps the droplet's spot, comes and goes with the setting, and draws nothing at rest.
// Set DOCK_SHOTS to a folder to save a picture of each step.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron } from "@playwright/test";
import { DOCK_EDGE, DOCK_PAD, DOCK_PLACES, DOCK_STYLES, dockBox } from "../desktop/dock.mjs";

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
mkdirSync(join(dir, "data"), { recursive: true });
writeFileSync(join(dir, "data", "workspace.json"), JSON.stringify({ bots, chats, runs: [], settings: { onboarded: true, aiSharing: "allow", dock: { enabled: true } } }));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, test, ms = 15_000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < ms) {
    last = await test();
    if (last) return last;
    await wait(60);
  }
  assert.fail(what + " (last: " + JSON.stringify(last) + ")");
}

let app;
const errors = [];
try {
  app = await _electron.launch({ args: ["."], env });
  app.on("window", (page) => page.on("pageerror", (error) => errors.push(error.message)));
  const page = await until("the main window", () => app.windows().find((one) => one.url().endsWith("index.html")));
  await page.waitForFunction(() => !!window.botkins);
  const dock = await until("the dock's page", () => app.windows().find((one) => one.url().includes("mode=dock")));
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
  const near = (a, b, by = 2) => Math.abs(a.x - b.x) <= by && Math.abs(a.y - b.y) <= by;
  let step = 0;
  async function shot(name) {
    if (!shots) return;
    const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows().find((one) => one.webContents.getURL().includes("mode=dock")).webContents.capturePage()).toPNG().toString("base64"));
    writeFileSync(join(shots, String(++step).padStart(2, "0") + "-" + name + ".png"), Buffer.from(png, "base64"));
  }

  // ---- There, on top, and not in the way.
  const first = await until("the dock is shown", async () => ((await seen())?.visible ? seen() : null));
  assert.deepEqual([first.top, first.focused], [true, false]);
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
    await dock.getByRole("button", { name: /^Gordie/ }).first().click();
    if (style === "droplet") await dock.getByRole("button", { name: "Message", exact: true }).click();
    await until(style + " opens in place", async () => (await state()).open && (await glass()).right && near(await glass(), want));
    await until("the message box has the keyboard", () => dock.evaluate(() => document.activeElement?.tagName === "TEXTAREA"));
    const pushed = () => dock.evaluate(() => [...document.querySelectorAll("[data-piece]")].filter((one) => getComputedStyle(one).margin !== "0px").map((one) => one.dataset.piece));
    assert.deepEqual(await pushed(), [], "pieces that a page's own rules push off their glass");
    await dock.keyboard.insertText("Which cover?");
    await wait(500);
    await shot(style + "-open");
    await dock.keyboard.press("Escape");
    await until(style + " is back at rest", async () => !(await state()).open && (await glass()).right && near(await glass(), want));
    // The keyboard was used, so the focus that came back is seen.
    if (style === "droplet") assert.notEqual(await ring(), "rgba(0, 0, 0, 0)");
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

  // ---- Nothing is drawn at rest.
  await wait(1200);
  const frames = await dock.evaluate(() => new Promise((done) => {
    let count = 0;
    const real = window.requestAnimationFrame;
    window.requestAnimationFrame = (fn) => (count++, real.call(window, fn));
    setTimeout(() => done(count), 1500);
  }));
  assert.equal(frames, 0, "frames asked for at rest");

  // ---- Off, it is gone; on again, it is where it was put.
  await set({ enabled: false });
  await until("the window is gone", async () => (await seen()) === null);
  await set({ enabled: true });
  await until("it comes back", async () => (await seen())?.visible);
  const back = await seen();
  assert.ok(near({ x: back.bounds.x + DOCK_PAD, y: back.bounds.y + DOCK_PAD }, put, 3), JSON.stringify({ back: back.bounds, put }));
  assert.deepEqual(errors, []);
  console.log("dock smoke passed");
} finally {
  await app?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
