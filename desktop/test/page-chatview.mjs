// A page a bot sent, in the real window with a stubbed computer: its card in the chat, then the work
// pane's sizes, code, versions and an update in place. OUT=<folder> keeps pictures of each.
import { mkdirSync, readFileSync } from "node:fs";
import { build } from "vite";
import { chromium, expect } from "@playwright/test";
import { framePage } from "../desktop/frames.mjs";
import { defaultSettings } from "../desktop/preferences.mjs";
import { openBot } from "./welcome-helper.mjs";
import { closeWork, openWork } from "./work-pane-helper.mjs";

const out = process.env.OUT;
if (out) mkdirSync(out, { recursive: true });
const { output } = await build({
  configLoader: "runner", logLevel: "error", build: { write: false },
  // Only Electron knows botkins-app://. The frames load from this test instead, in the same sandbox.
  plugins: [{ name: "frames", enforce: "pre", transform: (code, id) => id.endsWith("HtmlFrame.tsx") ? code.replace('"botkins-app://frame-"', '"http://localhost/frame-"') : null }],
});
const art = (a, b) => `<svg viewBox="0 0 160 100" preserveAspectRatio="xMidYMid slice" width="100%" height="100%"><rect width="160" height="100" fill="${a}"/><circle cx="112" cy="36" r="13" fill="#fff3c4"/><path d="M0 74Q40 46 80 68T160 60V100H0Z" fill="${b}"/></svg>`;
const covers = (n) => `<!doctype html><meta name="viewport" content="width=device-width"><style>body{margin:0;background:#fdfaf4;color:#2b2118;font:16px system-ui;padding:16px 16px 90px}h1{margin:0 0 8px;font-size:30px}.hero{aspect-ratio:16/10;border-radius:18px;overflow:hidden}.row{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:14px 0}.row div{aspect-ratio:4/3;border-radius:12px;overflow:hidden}footer{position:fixed;inset:auto 0 0;padding:10px 16px;background:#fdfaf4;border-top:1px solid #eadfcd;text-align:center}footer button{border:0;border-radius:99px;background:#b4521f;color:#fff;font:700 16px system-ui;padding:12px 90px}</style>
<h1>Pick the launch cover</h1><p>Draft ${n}. Tap one to see it large.</p><div class="hero">${art("#ffb27a", "#c86432")}</div><div class="row"><div>${art("#ffb27a", "#c86432")}</div><div>${art("#a8d4ff", "#4b8c64")}</div><div>${art("#4a3c78", "#241f4e")}</div></div><p style="height:900px">More below.</p><footer><button>Use Sunrise</button></footer>`;
const pages = new Map();
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" });
const errors = [];

/** A window on a computer that keeps versions, or an older one that doesn't. */
async function open(older) {
  const page = await browser.newPage({ viewport: { width: 1230, height: 820 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.exposeFunction("keepPage", (id, html) => void pages.set(id, html));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://localhost") return route.abort();
    const frame = /^\/frame-([^/]+)\//.exec(url.pathname);
    if (frame) return route.fulfill({ contentType: "text/html", body: framePage(pages.get(frame[1]), null) });
    const file = output.find((x) => "/" + x.fileName === url.pathname);
    if (!file) return route.fulfill({ status: 204 });
    const body = file.code ?? Buffer.from(file.source);
    if (file.fileName.endsWith(".html")) return route.fulfill({ contentType: "text/html", body: String(body).replace(/<meta[^>]*Content-Security-Policy[^>]*>/i, "") });
    return route.fulfill({ contentType: file.code ? "application/javascript" : file.fileName.endsWith(".css") ? "text/css" : "application/octet-stream", body });
  });
  await page.addInitScript(({ settings, older, drafts }) => {
    const chatId = "own-main", path = "/work/launch-covers.html";
    const now = Date.now();
    const saved = older ? [drafts[0]] : drafts.slice(0, 3);
    const artifact = () => ({ id: "art-1", botId: "one", chatId, messageIndex: 1, path, name: "Launch covers.html", kind: "file", mime: "text/html", size: saved.at(-1).length, version: "f" + saved.length, time: now, source: "media", ...(!older && { pageVersions: saved.length }) });
    const chat = { id: chatId, botId: "one", main: true, title: "Main chat", time: now, messages: [
      { role: "user", text: "Show me the cover drafts", time: now - 9000, runId: "r1" },
      { role: "assistant", text: "Here are the three drafts on one page.\n\nMEDIA:" + path, time: now, runId: "r1" }] };
    const host = { id: "mac", name: "Studio", state: "online", route: "direct", version: "0.18.0", capabilities: ["artifacts-v1"] };
    const state = { settings: { ...settings, onboarded: true, aiSharing: "allow" }, bots: [{ id: "one", name: "Gordie", role: "Designer", instructions: "Draw", pinned: true }], artifacts: { revision: 1 },
      chats: [chat], requests: [], sections: [], runs: [], childWork: [], streams: {}, intents: {}, panels: [], projects: [], tasks: [], skills: [], remote: { using: older ? host : null, hosts: older ? [host] : [], selection: 1 } };
    const subs = new Set();
    window.calls = [];
    window.update = () => { saved.push(drafts[saved.length]); state.artifacts = { revision: state.artifacts.revision + 1 }; for (const f of subs) f(structuredClone(state)); };
    let frames = 0;
    window.openFrames = new Set();
    window.botkins = new Proxy({
      snapshot: async () => structuredClone(state), subscribe(cb) { subs.add(cb); return () => subs.delete(cb); },
      providers: async () => [{ id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" }],
      models: async () => [], installedFaces: async () => [], importableAgents: async () => [],
      inspectChatPaths: async (paths) => paths.map((p) => p === path ? artifact() : null),
      "artifacts.resolve": async ({ paths }) => ({ items: paths.map((p) => p === path ? artifact() : null) }),
      "artifacts.list": async () => ({ items: [artifact()], nextCursor: null }),
      "files.places": async () => ({ start: "/work", places: [{ path: "/work", name: "work", kind: "working" }] }),
      "files.list": async () => ({ path: "/work", name: "work", parent: null, repo: false, omitted: 0, entries: [{ name: "Launch covers.html", path, kind: "file" }] }),
      "artifacts.thumbnail": async () => null,
      "artifacts.read": async (id, options = {}) => {
        window.calls.push(options);
        if (options.versions) return { versions: saved.map((html, i) => ({ version: i + 1, time: now - (saved.length - i) * 1500000, size: html.length })) };
        await window.reading;
        const html = options.at ? saved[options.at - 1] : saved.at(-1);
        return { artifact: artifact(), data: btoa(html.slice(options.offset, options.offset + options.length)), encoding: "base64", offset: options.offset, nextOffset: options.offset + options.length < html.length ? options.offset + options.length : null };
      },
      openFilePage: async (html) => { const id = "p" + older + ++frames; await window.keepPage(id, html); window.openFrames.add(id); return id; },
      closeFilePage: async (id) => { window.openFrames.delete(id); },
    }, { get: (o, k) => o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined) });
  }, { settings: defaultSettings, older, drafts: [1, 2, 3, 4].map(covers) });
  await page.goto("http://localhost/index.html");
  await openBot(page, "Gordie");
  return page;
}

try {
  const page = await open(false);
  const shot = async (name) => { if (out) { await page.waitForTimeout(400); await page.screenshot({ path: out + "/desktop-" + name + ".png" }); } };
  const card = page.locator(".page-card");
  const pane = page.locator(".work-pane");
  const button = (name) => pane.getByRole("button", { name, exact: true });
  const frame = pane.locator(".page-sheet iframe");
  const inside = page.frameLocator(".work-pane .page-sheet iframe");

  // ---- The card: with no picture from the computer it draws the page, out of reach, only while it shows.
  await expect(card).toHaveCount(1);
  await expect(card).toContainText("Launch coversPage · version 3");
  await expect(page.frameLocator(".page-card iframe").locator("h1")).toHaveText("Pick the launch cover");
  expect(await card.locator(".page-card-picture").evaluate((el) => el.inert)).toBe(true);
  await shot("card");
  await card.evaluate((el) => (el.style.marginTop = "3000px"));
  await page.locator(".chat-main .messages").hover();
  await page.mouse.wheel(0, -9000);
  await expect(card.locator("iframe")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.openFrames.size)).toBe(0);
  await card.evaluate((el) => (el.style.marginTop = ""));
  await expect(card.locator("iframe")).toHaveCount(1);
  await page.keyboard.press("Tab");
  await card.getByRole("button", { name: /Launch covers/ }).press("Enter");

  // ---- The pane: the page to its edges, and nothing else under the header.
  await expect(pane.locator(".work-name")).toHaveText("Launch covers");
  await expect(inside.locator("p").first()).toContainText("Draft 3");
  await expect(pane.locator(".work-by")).toHaveCount(0);
  const edges = () => page.evaluate(() => {
    const [f, w, h] = [".page-sheet iframe", ".work-pane", ".work-head"].map((at) => document.querySelector(at).getBoundingClientRect());
    return [f.left - w.left, w.right - f.right, w.bottom - f.bottom, f.top - h.bottom].every((gap) => Math.abs(gap) <= 1);
  });
  expect(await edges()).toBe(true);
  const read = await page.evaluate(() => window.calls.find((c) => c.screen));
  const drawn = await frame.boundingBox();
  expect(read.screen).toEqual({ label: "Computer", width: Math.round(drawn.width), height: Math.round(drawn.height), top: 0 });
  await shot("full");

  // ---- Sizes, code and the pane's width keep the same loaded page, scrolled where it was.
  await inside.locator("html").evaluate((el) => { el.dataset.kept = "yes"; el.scrollTop = 200; });
  const kept = async () => {
    await expect(inside.locator("html")).toHaveAttribute("data-kept", "yes");
    expect(await inside.locator("html").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  };
  await button("Phone").click();
  await expect(button("Phone")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => inside.locator("html").evaluate(() => innerWidth)).toBe(393);
  await kept();
  await shot("phone");
  await button("Tablet").click();
  await expect.poll(() => inside.locator("html").evaluate(() => innerWidth)).toBe(834);
  await kept();
  await shot("tablet");
  await button("Code").click();
  await expect(pane.locator(".code-view")).toContainText("Pick the launch cover");
  await expect(frame).toBeHidden();
  await shot("code");
  await button("Code").click();
  await button("Full").click();
  await kept();
  const divider = await page.locator(".work-divider").boundingBox();
  const width = (await pane.boundingBox()).width;
  await page.mouse.move(divider.x + 6, 300);
  await page.mouse.down();
  await page.mouse.move(divider.x - 80, 300, { steps: 4 });
  await page.mouse.up();
  expect((await pane.boundingBox()).width).toBeGreaterThan(width + 60);
  await kept();
  // A drag inside the page is the page's own.
  const before = await pane.boundingBox();
  await page.mouse.move(before.x + 60, 500);
  await page.mouse.down();
  await page.mouse.move(before.x + 400, 760, { steps: 5 });
  await page.mouse.up();
  expect(await pane.boundingBox()).toEqual(before);

  // ---- Versions, by keyboard. An older one says so and goes back.
  await button("Versions").press("Enter");
  const versions = page.getByRole("menu", { name: "Versions" });
  await expect(versions.getByRole("menuitemradio")).toHaveText([/^Version 3 · newest/, /^Version 2/, /^Version 1/]);
  await shot("versions");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(inside.locator("p").first()).toContainText("Draft 1");
  await shot("older");
  // Share saves the version on screen, not the newest file.
  await button("Share").click();
  await expect(page.getByRole("menuitem")).toHaveText(["Save a copy of version 1…"]);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem").click()]);
  expect(download.suggestedFilename()).toBe("Launch covers version 1.html");
  expect(readFileSync(await download.path(), "utf8")).toContain("Draft 1.");
  await pane.getByRole("button", { name: "Version 1 · Back to newest" }).click();
  await expect(inside.locator("p").first()).toContainText("Draft 3");
  await expect(pane.locator(".page-note")).toHaveText("");

  // ---- A new version takes the page's place once it is read, not before.
  await page.evaluate(() => { window.reading = new Promise((done) => (window.finish = done)); window.update(); });
  await page.waitForTimeout(300);
  await expect(inside.locator("p").first()).toContainText("Draft 3");
  await page.evaluate(() => window.finish());
  await expect(inside.locator("p").first()).toContainText("Draft 4");
  await expect(pane.locator(".page-note")).toHaveText("Updated to version 4");
  await shot("updated");
  await expect(card).toContainText("Page · version 4");
  await expect(pane.locator(".page-note")).toHaveText("");

  // ---- What can be done with the file.
  await button("Share").click();
  await expect(page.getByRole("menuitem")).toHaveText(["Open in browser", "Save a copy…", /^Show in/]);
  await shot("share");
  await page.keyboard.press("Escape");
  await button("Options for Launch covers.html").click();
  await expect(page.getByRole("menuitem").filter({ hasText: "Go to message" })).toHaveCount(1);
  await page.keyboard.press("Escape");

  // ---- Artifacts shows it over the list the same way, and Files under its tree with the controls beside it.
  await openWork(page, "Artifacts");
  await pane.locator(".artifact-row").click();
  await expect(inside.locator("p").first()).toContainText("Draft 4");
  await expect(button("Phone")).toBeVisible();
  await openWork(page, "Files");
  await pane.getByText("Launch covers.html").first().click();
  await expect(inside.locator("p").first()).toContainText("Draft 4");
  await expect(pane.locator(".page-bar").getByRole("button", { name: "Code" })).toBeVisible();
  await shot("files");
  await closeWork(page);
  await page.locator(".page-card-open").click();
  await expect(inside.locator("p").first()).toContainText("Draft 4");

  // ---- Narrow: one size button, with the title and Close still there. Narrower: over the chat, the same page.
  await inside.locator("html").evaluate((el) => { el.dataset.kept = "yes"; el.scrollTop = 200; });
  for (const [at, name] of [[900, "narrow"], [390, "small-window"]]) {
    await page.setViewportSize({ width: at, height: 820 });
    await expect(pane.locator(".page-sizes")).toBeHidden();
    const [title, close, box] = await Promise.all([".work-name > span", ".work-close", ".work-head"].map((where) => pane.locator(where).boundingBox()));
    expect(title.width).toBeGreaterThan(40);
    expect(close.x + close.width).toBeLessThanOrEqual(box.x + box.width);
    await kept();
    await shot(name);
  }
  await button("Page size: Full").click();
  await page.getByRole("menuitemradio", { name: "Phone" }).click();
  await expect.poll(() => inside.locator("html").evaluate(() => innerWidth)).toBe(393);
  await button("Close work").click();
  await expect(pane).toHaveCount(0);
  await expect(card.locator("iframe")).toHaveCount(1);
  await shot("card-small-window");
  await expect.poll(() => page.evaluate(() => window.openFrames.size)).toBe(1);
  await page.close();

  // ---- An older computer: the page shows, it is asked nothing new, and there are no versions.
  const old = await open(true);
  await expect(old.locator(".page-card small")).toHaveText("Page");
  await old.locator(".page-card-open").click();
  await expect(old.frameLocator(".work-pane .page-sheet iframe").locator("p").first()).toContainText("Draft 1");
  await expect(old.locator(".work-pane").getByRole("button", { name: "Versions" })).toHaveCount(0);
  expect(await old.evaluate(() => window.calls.filter((c) => "screen" in c || "at" in c || "versions" in c))).toEqual([]);
  expect(errors).toEqual([]);
  console.log("ChatView: a page's card, sizes, code, versions and update passed");
} finally { await browser.close(); }
