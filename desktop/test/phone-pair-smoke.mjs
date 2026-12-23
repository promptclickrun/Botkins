// The pairing panel, in a browser with the built window (npm run build first) and a made-up computer:
// the first run's Pair my phone, and Settings › Devices › Phone. Every part stays inside its card, and
// the code, its picture, the buttons and the steps share one center line, at narrow and wide windows,
// at every text size, in light and dark. Run from desktop with CHROMIUM_PATH and, optionally, PAIR_SHOTS.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { defaultSettings } from "../desktop/preferences.mjs";
import { atHome, openPlace } from "./welcome-helper.mjs";
import { starterBots } from "./starter.mjs";

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const shots = process.env.PAIR_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const types = { ".js": "application/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml", ".png": "image/png" };

// A pattern, not a code anyone can scan. The name, the addresses (kept for documentation) and the code are made up.
const cells = Array.from({ length: 33 * 33 }, (_, i) => [i % 33, Math.floor(i / 33)]).filter(([x, y]) => (x * 7 + y * 11 + x * y) % 3 === 0);
const phone = {
  enabled: true, listening: true, port: 8787, name: "Sample computer with quite a long name", devices: [], nearby: "off",
  addresses: [{ address: "192.0.2.10", kind: "lan", interface: "en0" }, { address: "198.51.100.200", kind: "tailnet", interface: "ts0" }, { address: "2001:db8:0:1234:5678:9abc:def0:1234", kind: "lan", interface: "en1" }],
  pairing: { code: "SAMPLECODE00", expiresAt: Date.now() + 3_600_000, url: "https://example.com/sample", qr: { size: 33, d: cells.map(([x, y]) => `M${x} ${y}h1v1h-1z`).join("") } },
  relay: { enabled: true, connected: true },
  screen: { mode: "off", viewers: [], permissions: { system: false, screenRecording: false, accessibility: false } },
};

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const errors = [];
async function open(first) {
  const page = await browser.newPage({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = join(dist, url.pathname === "/" ? "index.html" : url.pathname);
    if (url.origin !== "http://localhost" || !file.startsWith(dist) || !existsSync(file)) return route.abort();
    return route.fulfill({ contentType: types[extname(file)] ?? "application/octet-stream", body: readFileSync(file) });
  });
  await page.addInitScript(({ state, phone }) => {
    const subscribers = new Set();
    window.setLook = (appearance) => {
      Object.assign(state.settings.appearance, appearance);
      for (const tell of subscribers) tell(structuredClone(state));
    };
    const known = {
      snapshot: async () => structuredClone(state),
      subscribe: (tell) => (subscribers.add(tell), () => subscribers.delete(tell)),
      phoneLink: async () => structuredClone(phone),
      providers: async () => [{ id: "copilot", name: "GitHub Copilot", description: "", enabled: true, default: true, installed: true, connected: !!state.bots.length, signIn: "browser" }],
      models: async () => [], installedFaces: async () => [], importableAgents: async () => [],
      profileStatus: async () => ({ connected: false }),
      externalAgentsOverview: async () => ({ principals: [] }),
    };
    window.botkins = new Proxy(known, { get: (all, name) => all[name] ?? (typeof name === "string" && /^(on|subscribe)/.test(name) ? () => () => {} : async () => undefined) });
  }, {
    phone,
    state: {
      settings: { ...defaultSettings, onboarded: !first, aiSharing: "allow", appearance: { ...defaultSettings.appearance, theme: "light" } },
      bots: first ? [] : starterBots, chats: [], requests: [], sections: [], runs: [], streams: {}, intents: {}, panels: [], projects: [], tasks: [], skills: [],
      workflows: [], workflowRuns: [], mcpServers: [], plugins: [], phones: { revision: 1 }, remote: { using: null, hosts: [], selection: 1, localName: "Sample computer" },
    },
  });
  await page.goto("http://localhost/");
  return page;
}

/** What sticks out of its card, and how far each part's middle is from the panel's. */
const measure = (page, card) =>
  page.evaluate((card) => {
    const box = (el) => el.getBoundingClientRect();
    const panel = document.querySelector(".phone-pair");
    const holder = box(panel.closest(card));
    const middle = (el) => box(el).left + box(el).width / 2;
    const ink = (el) => { const range = document.createRange(); range.selectNodeContents(el); return [...range.getClientRects()].filter((line) => line.width); };
    const parts = { "the QR code": ".phone-qr", "the code": ".phone-code", "the buttons": ".fleet-pair-buttons", "the steps": ".phone-ways", "the note": ".phone-note" };
    const all = [...panel.closest(".int-section").querySelectorAll(".set-card, .set-row, .set-control, .set-label, .phone-pair *:not(svg *)")];
    return {
      width: Math.round(holder.width),
      out: [
        ...all.filter((el) => box(el).width && (box(el).right > holder.right + 0.5 || box(el).left < holder.left - 0.5)).map((el) => (el.className || el.tagName) + " by " + Math.round(Math.max(box(el).right - holder.right, holder.left - box(el).left))),
        // A card cuts off what doesn't fit in it, and a control that scrolls sideways hides a choice.
        ...all.filter((el) => { const own = el.closest(".set-card"); return own && box(el).width && box(el).right > box(own).right + 0.5; }).map((el) => (el.className || el.tagName) + " past its own card"),
        ...all.filter((el) => el.matches(".set-control") && [...el.children].some((child) => box(child).right > box(el).right + 1)).map((el) => "a control cut off by " + Math.round(Math.max(...[...el.children].map((child) => box(child).right)) - box(el).right)),
        // Words can run past the box they are in.
        ...[...panel.querySelectorAll("code, li, p, button")].filter((el) => ink(el).some((line) => line.right > box(panel).right + 0.5 || line.left < box(panel).left - 0.5)).map((el) => "words of " + el.textContent.slice(0, 40)),
      ],
      // The QR code keeps clear of the card's edge, and the cards of each other.
      tight: [
        ...(box(panel.querySelector(".phone-qr")).top - box(panel).top < 16 ? ["the QR code to the top of its card"] : []),
        ...[...panel.closest(".int-section").querySelectorAll(".set-card")].filter((card, i, cards) => i && box(card).top - box(cards[i - 1]).bottom < 8).map(() => "two cards"),
      ],
      loose: all.filter((el) => el.matches(".set-label") && box(el).height > [...el.children].reduce((sum, child) => sum + box(child).height + 8, 0)).map((el) => el.textContent + " is " + Math.round(box(el).height) + " tall"),
      off: Object.entries(parts).map(([name, part]) => [name, Math.abs(middle(panel.querySelector(part)) - middle(panel))]).filter(([, px]) => px > 1).map(([name, px]) => name + " by " + Math.round(px)),
      scrolls: document.documentElement.scrollWidth > innerWidth,
    };
  }, card);

const wrong = [];
try {
  for (const place of ["first-run", "settings"]) {
    const page = await open(place === "first-run");
    if (place === "first-run") {
      await page.locator("summary").filter({ hasText: "Advanced setup" }).click();
      await page.getByRole("button", { name: "Pair my phone", exact: true }).click();
      await page.getByRole("heading", { name: "Pair my phone", exact: true }).waitFor();
    } else {
      await atHome(page);
      await openPlace(page, "Settings");
      const settings = page.getByRole("dialog", { name: "Settings" });
      await settings.getByRole("tab", { name: "Devices", exact: true }).click();
      await settings.getByRole("button", { name: /^Phone\b/ }).click();
    }
    await page.getByRole("img", { name: "Pairing QR code" }).waitFor();
    for (const theme of ["light", "dark"])
      for (const textSize of ["default", "larger"]) {
        await page.evaluate((look) => window.setLook(look), { theme, textSize });
        await page.locator(`html[data-mode="${theme}"]`).waitFor();
        // 480 is the narrowest the window goes (desktop/main.mjs).
        for (const width of [1180, 760, 480]) {
          await page.setViewportSize({ width, height: 900 });
          await page.waitForTimeout(150);
          const name = [place, theme, textSize, width].join("-");
          const found = await measure(page, place === "first-run" ? ".welcome-side" : ".set-page");
          if (found.out.length || found.off.length || found.tight.length || found.loose.length || found.scrolls) wrong.push({ name, ...found });
          if (shots) {
            await page.locator(".phone-pair").evaluate((el) => el.scrollIntoView({ block: "center" }));
            await page.screenshot({ path: join(shots, name + ".png") });
          }
        }
      }
    await page.close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(wrong, [], "the pairing panel stays inside its card, on one center line");
  console.log("phone pairing panel: inside its card and centered, in the first run and in Settings.");
} finally {
  await browser.close();
}
