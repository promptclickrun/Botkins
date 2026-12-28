// Run after npm run build with node test/delegated-decisions.mjs. This exercises
// the built chat against local snapshots. No server, API key or model required.
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { chromium, expect } from "@playwright/test";
import { defaultSettings } from "../desktop/preferences.mjs";
import { goHome, search } from "./welcome-helper.mjs";

const dist = resolve("dist");
assert(existsSync(resolve(dist, "index.html")), "Run npm run build from desktop first");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" });
try {
  const page = await browser.newPage({ viewport: { width: 1250, height: 900 }, reducedMotion: "reduce", serviceWorkers: "block" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://localhost" || route.request().method() !== "GET") return route.abort();
    const path = resolve(dist, "." + decodeURIComponent(url.pathname));
    if (!path.startsWith(dist + sep) || !existsSync(path) || !statSync(path).isFile()) return route.fulfill({ status: 404 });
    return route.fulfill({ path });
  });
  await page.addInitScript(settings => {
    const time = Date.now() - 120000;
    const chatId = "chat", botId = "owner", runId = "run", title = "Project review";
    const chat = { id: chatId, botId, title, time, messages: [
      { role: "user", text: "Check two changes.", time, runId },
      { role: "assistant", text: "Rowan is checking the changes.", time: time + 1000, runId },
    ] };
    const state = {
      settings: { ...settings, onboarded: true, aiSharing: "allow" },
      bots: [{ id: botId, name: "Robin", role: "Coordinator", instructions: "Plan", pinned: true },
        { id: "specialist", name: "Rowan", role: "Teammate", instructions: "Review", pinned: true }],
      chats: [chat], requests: [], sections: [], childWork: [],
      runs: [{ id: runId, chatId, title, time, finished: time + 1000, status: "Completed" }],
      streams: {}, intents: {}, panels: [], projects: [], tasks: [], skills: [], remote: { using: null, hosts: [], selection: 1 },
    };
    const subs = new Set();
    const publish = () => { for (const notify of subs) notify(structuredClone(state)); };
    const approval = { id: "permit", chatId, botId, kind: "permission", title: "Check formatting", risk: "low", time,
      worker: { name: "Rowan", jobId: "a", threadId: "thread-a", title: "Sidebar", parentBotId: botId } };
    const group = { id: "group", chatId, botId, kind: "question", title: "Two responses", time,
      worker: { name: "Rowan", jobId: "b", threadId: "thread-b", title: "Project page", parentBotId: botId },
      group: { groupId: "g", revision: 1, draft: {}, items: [
        { id: "permission", kind: "permission", title: "Check links" },
        { id: "choice", kind: "question", title: "Choose a theme", choices: ["Dark", "Light"] },
      ] } };
    window.showDecisions = () => { state.requests = [approval, group]; publish(); };
    window.showRows = () => {
      state.childWork = [approval, group].map(({ worker, id }) => ({
        id: worker.jobId, threadId: worker.threadId, title: worker.title, label: worker.name, delegated: true, kind: "teammate",
        runId, chatId, botId, workerBotId: "specialist", status: "waiting", started: time, steps: 0, requests: [id],
      }));
      publish();
    };
    window.secure = () => {
      state.requests = [{ ...approval, id: "private", kind: "secure", title: "Private prompt", worker: { ...approval.worker, title: "Private brief" } }];
      publish();
    };
    window.resolveElsewhere = () => { state.requests = []; publish(); };
    window.sent = [];
    window.botkins = new Proxy({
      snapshot: async () => structuredClone(state),
      subscribe(cb) { subs.add(cb); return () => subs.delete(cb); },
      providers: async () => [{ id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" }],
      models: async () => [], installedFaces: async () => [], importableAgents: async () => [],
      childWorkDetail: async (chat, id) => {
        const row = state.childWork.find(r => r.chatId === chat && r.id === id);
        return row && structuredClone({ ...row, prompt: row.title, log: [] });
      },
      respond: async (id, answer) => {
        const req = state.requests.find(r => r.id === id);
        if (!req) throw Error("Already answered");
        window.sent.push([id, answer]);
        if (answer.action === "draftGroup") {
          if (answer.revision !== req.group.revision) throw Error("Stale revision");
          req.group.draft[JSON.stringify([answer.requestId, answer.stepId])] = { indices: answer.indices, skipped: answer.skipped };
          req.group.revision++;
        } else {
          // Deliberately let the worker projection lag behind live.requests.
          state.requests = state.requests.filter(r => r.id !== id);
        }
        publish();
      },
    }, { get: (o, k) => o[k] ?? (typeof k === "string" && (k.startsWith("on") || k.startsWith("subscribe")) ? () => () => {} : async () => undefined) });
  }, defaultSettings);
  await page.goto("http://localhost/index.html");
  await goHome(page);
  await search(page, "Project review");
  await page.getByText("Rowan is checking the changes.").last().waitFor();
  const dialog = page.locator("dialog.frost-sheet[open]");
  const trigger = id => page.locator('.frost-trigger[data-response-id="request:' + id + '"]:visible');
  const choose = name => dialog.getByRole("button", { name, exact: true }).click();
  const thread = page.locator(".worker-chat");
  const enter = async title => {
    await page.locator('.cw-rail-seg[data-key="agents"]:visible').click();
    await page.locator(".cw-agent-open").filter({ has: page.locator(".cw-agent-title", { hasText: title }) }).click();
    await expect(thread.locator(".chathead h2")).toHaveText("Rowan · " + title);
  };
  const back = () => thread.getByRole("button", { name: "Back to Project review", exact: true }).click();
  await page.evaluate(() => window.showDecisions());
  await expect(trigger("permit")).toContainText("Rowan · Check formatting · Sidebar");
  await expect(trigger("group")).toContainText("Rowan · Two responses · Project page");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Message", exact: true })).toBeEditable();
  await page.evaluate(() => window.showRows());
  await trigger("permit").click();
  await expect(dialog).toContainText("Rowan · Sidebar");
  await choose("Approve");
  await expect(trigger("permit")).toHaveCount(0);
  await expect(trigger("group")).toHaveCount(1);
  await enter("Sidebar");
  await expect(thread.locator(".worker-request")).toHaveCount(0);
  await back();
  await trigger("group").click();
  await choose("Allow once");
  await expect(dialog).toContainText("1 of 2 answered");
  await choose("Close review");
  await enter("Project page");
  await thread.locator(".worker-request button.frost-trigger").click();
  await expect(dialog).toContainText("1 of 2 answered");
  await choose("Dark");
  await choose("Send");
  await expect(thread.locator(".worker-request")).toHaveCount(0);
  await back();
  await expect(trigger("group")).toHaveCount(0);
  await page.evaluate(() => window.secure());
  await expect(trigger("private")).toContainText("Rowan · Secure input · Thread");
  await expect(trigger("private")).not.toContainText("Private");
  await page.evaluate(() => window.resolveElsewhere());
  await expect(trigger("private")).toHaveCount(0);
  const sent = await page.evaluate(() => window.sent);
  assert.deepEqual(sent.map(([id, answer]) => [id, answer.action]), [
    ["permit", "approve"], ["group", "draftGroup"], ["group", "draftGroup"], ["group", "submitGroup"],
  ]);
  const submission = sent.at(-1)[1];
  assert.equal(submission.groupId, "g");
  assert.equal(submission.revision, 3);
  assert.deepEqual(submission.responses, [
    { requestId: "permission", action: "approve" }, { requestId: "choice", action: "answer", value: "Dark" },
  ]);
  assert.deepEqual(errors, []);
  console.log("PASS delegated primary approval, cross-view grouped response, sibling isolation, private launcher and external clearing");
} finally {
  await browser.close();
}
