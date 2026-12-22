// A subagent's own chat (src/WorkerChat.tsx) in the real window, synthetic snapshots. No provider,
// credentials or network calls. It reads like the parent chat, leads back to it, and takes the
// person's messages ("worker-message-v1"). Set OUT to a folder for pictures.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { build } from "vite";
import { chromium, expect } from "@playwright/test";
import { defaultSettings } from "../desktop/preferences.mjs";

const out = process.env.OUT;
if (out) mkdirSync(out, { recursive: true });
const { output } = await build({ configLoader: "runner", logLevel: "error", build: { write: false } });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" });
try {
  const page = await browser.newPage({ viewport: { width: 1230, height: 820 }, reducedMotion: "reduce", colorScheme: process.env.SCHEME === "dark" ? "dark" : "light" });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://localhost") return route.abort();
    const file = output.find((x) => "/" + x.fileName === url.pathname);
    if (!file) return route.fulfill({ status: 204 });
    return route.fulfill({ contentType: file.code ? "application/javascript" : file.fileName.endsWith(".css") ? "text/css" : "text/html", body: file.code ?? Buffer.from(file.source) });
  });
  await page.addInitScript((settings) => {
    // This fixture works from Main and the side column, where the Inbox start screen opens; Face is the default.
    localStorage.setItem("botkins.startScreen.v1", "inbox");
    const chatId = "relay", runId = "r1", T = Date.now() - 120_000;
    const chat = { id: chatId, botId: "one", title: "Fix relay reconnect", time: T, messages: [
      { role: "user", text: "Fix the relay reconnect loop.", time: T, runId },
      { role: "assistant", text: "A subagent is running the tests.", time: T + 1000, runId },
    ] };
    const worker = { id: "sub-1", kind: "subagent", label: "Test runner", runId, chatId, botId: "one", started: T + 2000, status: "running", steps: 2, stoppable: true, messageable: true, model: "claude/claude-opus-5-5", reasoningEffort: "high", intent: "Running the relay suite" };
    const other = { id: "sub-2", kind: "subagent", label: "Docs check", runId, chatId, botId: "one", started: T + 2000, finished: T + 40_000, status: "done", steps: 1, messageable: true };
    const teammate = { id: "ask-1", kind: "teammate", label: "Scout", runId, chatId, botId: "one", started: T + 2000, finished: T + 30_000, status: "done", steps: 0 };
    const detail = {
      prompt: "Run the relay reconnect tests on this branch and report which fail. Do not edit files.",
      reasoning: [{ id: "t1", text: "Relay suite first.", started: T + 3000, finished: T + 4000 }],
      log: [
        { id: "s1", name: "bash", label: "npm test -- relay", status: "Done", started: T + 5000, finished: T + 50_000 },
        { id: "s2", name: "read", label: "Read held-wake.test.ts", status: "Running", started: T + 70_000 },
      ],
      messages: [{ role: "assistant", text: "I'll run the phone relay suite first, then the desktop Link tests.", time: T + 55_000 }],
    };
    const state = { settings: { ...settings, onboarded: true }, bots: [{ id: "one", name: "Glory", role: "Engineer", instructions: "Build", pinned: true }],
      chats: [chat], requests: [], sections: [], runs: [{ id: runId, chatId, title: "Relay", time: T, finished: T + 1500, status: "Completed", stoppedOpen: true, plan: { open: 2, total: 3 } }], childWork: [worker, other, teammate],
      streams: {}, intents: {}, panels: [], projects: [], tasks: [], skills: [], remote: { using: null, hosts: [], selection: 1 } };
    const subs = new Set();
    const publish = () => { for (const f of subs) f(structuredClone(state)); };
    window.sent = [];
    window.finish = () => {
      Object.assign(worker, { status: "done", finished: Date.now(), stoppable: false });
      detail.log[1] = { ...detail.log[1], status: "Done", finished: Date.now() };
      detail.result = "17 of 18 relay tests pass. **held-wake.test.ts** fails: the heartbeat fires after close.";
      publish();
    };
    window.botkins = new Proxy({ snapshot: async () => structuredClone(state), subscribe(cb) { subs.add(cb); return () => subs.delete(cb); },
      inboxTodos: async () => ({ bots: [], items: [], assignment: "ready", reminders: true }), providers: async () => [{ id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" }],
      models: async () => [], installedFaces: async () => [], importableAgents: async () => [], mainChat: async () => chatId,
      childWorkDetail: async (_chat, id) => structuredClone(id === worker.id ? { ...worker, ...detail } : id === other.id ? { ...other, prompt: "Check the docs.", result: "Docs are current.", log: [] } : { ...teammate, prompt: "Review it.", result: "Looks right.", log: [] }),
      messageWorker: async (chat, id, text) => {
        window.sent.push([chat, id, text]);
        const steered = worker.status === "running";
        if (!steered) {
          detail.messages.push({ role: "assistant", text: detail.result, time: Date.now() - 1 });
          delete detail.result;
          Object.assign(worker, { status: "running", stoppable: true, finished: undefined });
        }
        detail.messages.push({ role: "user", text, time: Date.now(), ...(steered && { steered: true }) });
        publish();
        return { delivery: steered ? "steer" : "follow-up" };
      },
    }, { get: (o, k) => o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined) });
  }, defaultSettings);
  await page.goto("http://localhost/index.html");
  const shot = async (name) => { if (out) await page.screenshot({ path: join(out, name + ".png") }); };

  await page.getByRole("button", { name: "Threads", exact: true }).click();
  await page.locator(".chatrow strong", { hasText: "Fix relay reconnect" }).first().click();
  const parent = page.locator(".chat-main .chat-column").last();
  await expect(parent).toContainText("A subagent is running the tests.");
  await expect(parent).not.toContainText("Stopped with");
  await expect(parent.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
  const chat = page.getByRole("region", { name: "Test runner", exact: true });
  // In the parent chat, a worker's row in the turn's work opens the side pane's Agents view, as before.
  // Its Open chat leads on to the worker's own chat in this pane, and Back returns to the parent.
  await page.locator(".chat-main .work-story-line").first().click();
  await page.locator(".chat-main .work-jobs button", { hasText: "Test runner" }).click();
  await page.locator(".cw-thread.compact").getByRole("button", { name: "Open chat" }).click();
  await expect(chat.locator(".chathead h2")).toHaveText("Test runner");
  await chat.getByRole("button", { name: "Back to Fix relay reconnect" }).click();
  await expect(chat).toHaveCount(0);
  // Threads lists the chat's workers under it; one opens in the chat pane.
  await page.locator(".cw-kid", { hasText: "Test runner" }).click();
  const column = chat.locator(".chat-column");
  // It reads as a chat: the task opens it, finished work is the parent chat's fold, and the live row is the parent's too.
  await expect(column.locator("article.worker-task")).toContainText("Glory asked");
  await expect(column.locator("article.worker-task")).toContainText("Run the relay reconnect tests");
  await expect(column.locator(".work-story-line").first()).toHaveText("Completed · 1 action · 47s");
  await expect(column.locator("article.assistant").nth(1)).toContainText("I'll run the phone relay suite first");
  await expect(column.locator(".live-bubble > button")).toHaveAccessibleName(/Read held-wake\.test\.ts/);
  await expect(column.locator(".live-work .ripple")).toHaveCount(1);
  await shot("1-running");

  // A message steers it while it works: steer only, no Queue.
  const box = chat.getByPlaceholder("Steer Test runner…");
  await box.fill("Skip the **desktop Link** tests. Relay only.");
  await expect(chat.getByRole("button", { name: "Queue message" })).toHaveCount(0);
  await chat.getByRole("button", { name: "Guide reply" }).click();
  await expect(column.locator("article.user")).toContainText("Skip the desktop Link tests. Relay only.");
  await expect(column.locator("article.user strong")).toHaveText("desktop Link");
  await expect(column.locator("article.user .message-agent")).toHaveText("Steered");
  await expect(box).toHaveValue("");
  expect(await page.evaluate(() => window.sent)).toEqual([["relay", "sub-1", "Skip the **desktop Link** tests. Relay only."]]);
  await shot("2-steered");

  // Finished: its answer is its last message, and a message continues it.
  await page.evaluate(() => window.finish());
  await expect(column.locator("article.assistant").last()).toContainText("17 of 18 relay tests pass");
  await expect(column.locator(".live-work")).toHaveCount(0);
  await expect(chat.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await shot("3-finished");
  await chat.getByPlaceholder("Follow up with Test runner…").fill("Which line?");
  await chat.getByRole("button", { name: "Send message" }).click();
  await expect(column.locator("article.user").last()).toContainText("Which line?");
  await expect(column.locator(".live-work .ripple")).toHaveCount(1);

  // The tool calls, and back to the conversation.
  await chat.getByRole("button", { name: /^Tool calls, 2$/ }).click();
  await expect(chat.getByRole("region", { name: "Tool calls" }).getByText("npm test -- relay")).toBeVisible();
  await shot("4-tools");
  await chat.getByRole("button", { name: "Conversation" }).click();

  // A draft survives leaving for a sibling and coming back; a teammate's chat is read-only.
  await chat.getByPlaceholder("Steer Test runner…").fill("Half a thought");
  await chat.getByRole("button", { name: "3 agents" }).click();
  await page.getByRole("menuitemradio", { name: /Scout/ }).click();
  const scout = page.getByRole("region", { name: "Scout", exact: true });
  await expect(scout.getByRole("status").filter({ hasText: "Teammate of Glory · read-only" })).toBeVisible();
  await expect(scout.locator(".composer-glass")).toHaveCount(0);
  await scout.getByRole("button", { name: "3 agents" }).click();
  await page.getByRole("menuitemradio", { name: /Test runner/ }).click();
  await expect(chat.getByPlaceholder("Steer Test runner…")).toHaveValue("Half a thought");

  // Back to the parent: the header's arrow, its breadcrumb, and Escape.
  await chat.getByRole("button", { name: "Back to Fix relay reconnect" }).click();
  await expect(chat).toHaveCount(0);
  await expect(page.locator(".chat-main .chat-column").last()).toContainText("A subagent is running the tests.");
  await page.locator(".cw-kid", { hasText: "Test runner" }).click();
  await chat.locator(".chathead .cw-crumb").click();
  await expect(chat).toHaveCount(0);
  await page.locator(".cw-kid", { hasText: "Test runner" }).click();
  await chat.locator(".chathead h2").click();
  await page.keyboard.press("Escape");
  await expect(chat).toHaveCount(0);

  expect(errors).toEqual([]);
  console.log("worker chat ok");
} finally {
  await browser.close();
}
