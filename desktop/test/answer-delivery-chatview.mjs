// Real ChatView and collapsed work, isolated from any provider or account.
// CHROMIUM_PATH=/usr/bin/chromium node test/answer-delivery-chatview.mjs
import { chromium, expect } from "@playwright/test";
import { build } from "vite";
import { defaultSettings } from "../desktop/preferences.mjs";
import { deliveries } from "../../contracts/answer-delivery.mjs";
import { openBot } from "./welcome-helper.mjs";

const { output } = await build({ configLoader: "runner", logLevel: "error", build: { write: false } });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" });
const errors = [];
const ready = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
const now = Date.now() - 60000;
const delivery = deliveries("r1", now)[0];
const ids = ".chat-main .messages article.assistant";
const card = {
  surfaceId: "status",
  version: "1.0",
  catalogId: "https://botkins.app/a2ui/catalog/v1.json",
  dataModel: {},
  components: [
    { id: "root", component: "Card", child: "summary" },
    { id: "summary", component: "Column", children: ["title", "ack"] },
    { id: "title", component: "Text", variant: "h3", text: "Budget breakdown" },
    { id: "ack", component: "Button", labelTemplate: "Got it", action: { event: { name: "dismiss" } } },
  ],
};
delivery.messages[3].attachments = [{ name: "proposal.pdf", path: "/fixture/proposal.pdf", kind: "file" }];
delivery.messages[3].a2uiSurfaces = [card];

try {
  for (const width of [1100, 420]) {
    const page = await browser.newPage({ viewport: { width, height: 760 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(8000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://localhost") return route.abort();
      const file = output.find((x) => "/" + x.fileName === url.pathname);
      if (!file) return route.fulfill({ status: 204 });
      return route.fulfill({
        contentType: file.code ? "application/javascript" : file.fileName.endsWith(".css") ? "text/css" : "text/html",
        body: file.code ?? file.source,
      });
    });
    await page.addInitScript(
      ({ settings, now, messages }) => {
        const chatId = "own-main";
        const bot = { id: "one", name: "Scout", role: "Planner", instructions: "Plan", pinned: true };
        const chat = { id: chatId, botId: bot.id, main: true, title: "Main chat", time: now, messages };
        const run = {
          id: "r1",
          chatId,
          status: "Completed",
          time: now,
          finished: now + 150,
          steps: [{ id: "read", name: "read", label: "Read the file", status: "Done", started: now + 4, finished: now + 80, input: "{}" }],
        };
        const state = {
          settings: { ...settings, onboarded: true, aiSharing: "allow", linkPreviews: false },
          bots: [bot],
          chats: [chat],
          requests: [],
          sections: [],
          runs: [run],
          childWork: [],
          streams: {},
          intents: {},
          panels: [],
          projects: [],
          tasks: [],
          skills: [],
          remote: { using: null, hosts: [], selection: 1 },
        };
        const subs = new Set();
        window.update = (rows) => {
          chat.messages = rows;
          window.sentAt = performance.now();
          for (const f of subs) f(structuredClone(state));
        };
        window.botkins = new Proxy(
          {
            snapshot: async () => structuredClone(state),
            subscribe(cb) {
              subs.add(cb);
              return () => subs.delete(cb);
            },
            providers: async () => [{ id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" }],
            models: async () => [],
            installedFaces: async () => [],
            importableAgents: async () => [],
          },
          { get: (o, k) => o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined) },
        );
      },
      { settings: defaultSettings, now, messages: delivery.messages },
    );
    await page.goto("http://localhost/index.html");
    await openBot(page, "Scout");
    const rows = page.locator(ids);
    const work = page.locator(".chat-main .work-story");
    const composer = page.locator(".chat-main .composer textarea").first();
    const scroller = page.locator(".chat-main .messages");
    const assertDelivered = async () => {
      await expect(rows).toHaveCount(2);
      await expect(work).toHaveCount(1);
      await expect(work.locator(".work-story-line")).toHaveAttribute("aria-expanded", "false");
      await expect(scroller).not.toContainText("I’ll check the two options.");
      await expect(rows.first()).toContainText(delivery.expected[0].trim());
      await expect(rows.last()).toContainText(delivery.expected[1].trim());
      await expect(rows.first().getByText("Budget breakdown", { exact: true })).toHaveCount(1);
      await expect(rows.first().getByRole("button", { name: "Got it" })).toHaveCount(1);
      await expect(rows.first().getByText("proposal.pdf", { exact: true })).toHaveCount(1);
      await expect(rows.last()).not.toContainText("Budget breakdown");
      await expect(page.getByRole("alert")).toHaveCount(0);
      expect(
        await work.evaluate(
          (el) => !!(el.compareDocumentPosition(document.querySelector(".messages article.assistant")) & Node.DOCUMENT_POSITION_FOLLOWING),
        ),
      ).toBe(true);
      expect(await scroller.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    };
    await assertDelivered();
    await composer.fill("Keep my draft");
    await scroller.evaluate((el) => {
      el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
    });
    await ready(page);
    const offset = await scroller.evaluate((el) => el.scrollTop);
    expect(offset).toBeGreaterThan(20);
    // Simulate a page overlapping a previously received final snapshot.
    await page.evaluate((messages) => window.update([...messages, ...messages.slice(3)]), delivery.messages);
    await ready(page);
    await assertDelivered();
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("Keep my draft");
    const drift = (await scroller.evaluate((el) => el.scrollTop)) - offset;
    expect(Math.abs(drift)).toBeLessThanOrEqual(1);
    await page.evaluate((rows) => window.update(rows), delivery.messages);
    await ready(page);
    await assertDelivered();
    await expect(composer).toBeFocused();
    await page.reload();
    await openBot(page, "Scout");
    await assertDelivered();
    // Exercise the actual speaker button, including a locked settings store.
    const row = rows.last();
    await row.hover();
    const read = row.getByRole("button", { name: "Read aloud" });
    await page.evaluate(() => {
      window.reads = [];
      speechSynthesis.speak = utterance => { window.reads.push("system"); utterance.onend?.(); };
      window.botkins.voiceSettings = async () => ({ ready: true, tts: { provider: "openai", model: "test-model", voice: "test-voice" } });
      window.botkins.speak = async (_, { botId }) => { window.reads.push(botId); return { parts: [] }; };
      window.neu = async ({ op, voice }) => {
        if (op === "speak") window.reads.push(voice);
        if (op === "next") return new Promise(resolve => { window.finishVoice = resolve; });
        if (op === "stop") { window.reads.push("stop"); window.finishVoice?.(null); }
      };
      localStorage.setItem("botkins.device.neutts.v1.one", "preset:arthur");
    });
    await read.click();
    await page.waitForFunction(() => !!window.finishVoice);
    await row.getByRole("button", { name: "Stop reading" }).click();
    await page.evaluate(() => localStorage.removeItem("botkins.device.neutts.v1.one"));
    await read.click();
    await page.waitForFunction(() => window.reads.includes("one"));
    await page.evaluate(() => {
      window.botkins.voiceSettings = async () => ({ ready: false, problem: "Locked", tts: { provider: "openai" } });
    });
    await read.click();
    await ready(page);
    await expect(read).toBeVisible();
    expect(await page.evaluate(() => window.reads)).toEqual(["preset:arthur", "stop", "one"]);
    console.log(
      JSON.stringify({ width, replies: await rows.count(), cards: 1, files: 1, scrollDeltaPx: drift, alerts: 0, focusKept: true, extraTaps: 0 }),
    );
    await page.close();
  }
  expect(errors).toEqual([]);
} finally {
  await browser.close();
}
