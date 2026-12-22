// Real ChatView, synthetic snapshots. No provider, credentials or network calls.
import { build } from "vite";
import { chromium, expect } from "@playwright/test";
import { defaultSettings } from "../desktop/preferences.mjs";

const { output } = await build({ configLoader: "runner", logLevel: "error", build: { write: false } });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" });
try {
  const page = await browser.newPage({ viewport: { width: 1230, height: 820 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://localhost") return route.abort();
    const file = output.find(x => "/" + x.fileName === url.pathname);
    if (!file) return route.fulfill({ status: 204 });
    return route.fulfill({ contentType: file.code ? "application/javascript" : file.fileName.endsWith(".css") ? "text/css" : "text/html", body: file.code ?? Buffer.from(file.source) });
  });
  await page.addInitScript(settings => {
    // This fixture works from Main and the side column, where the Inbox start screen opens; Face is the default.
    localStorage.setItem("botkins.startScreen.v1", "inbox");
    const intervals = new Set();
    const start = window.setInterval, clear = window.clearInterval;
    window.setInterval = (...args) => {
      const id = start(...args);
      if (args[1] === 2000) intervals.add(id);
      return id;
    };
    window.clearInterval = id => { intervals.delete(id); clear(id); };
    window.pollers = () => intervals.size;
    const chatId = "own-main", runId = "r1";
    const messages = [{ role: "user", text: "Test rotation", time: 1, runId }, { role: "assistant", text: "Checking now", interim: true, time: 2, runId }];
    messages.splice(1, 0, { role: "assistant", text: "Looking for the layout", interim: true, time: 1.5, runId });
    const chat = { id: chatId, botId: "one", main: true, title: "Main chat", time: 1, messages };
    const worker = { id: "a", kind: "subagent", label: "Glory", runId, chatId, started: 2, status: "running", steps: 0, stoppable: true };
    const run = { id: runId, chatId, title: "Rotation", time: 1, status: "Working", agents: [{id: "a", name: "Glory", status: "Running", started: 2}],
      steps: [{ id: "cmd", name: "bash", label: "Mobile build", started: 3, background: true, status: "Running", stoppable: true },
        { id: "file", name: "read", label: "Reading layout", started: 4, status: "Running" }] };
    const state = { settings: { ...settings, onboarded: true }, bots: [{ id: "one", name: "Scout", role: "Planner", instructions: "Plan", pinned: true }],
      chats: [chat], requests: [], sections: [], runs: [run], childWork: [worker], streams: { [chatId]: "" }, intents: {}, panels: [], projects: [], tasks: [], skills: [], remote: { using: null, hosts: [], selection: 1 } };
    const subs = new Set();
    window.publish = phase => {
      if (phase === "thought") {
        run.reasoning = [{ id: "t", text: "**Checking the layout**\n\nThe two panes should fit.", started: 5 }];
      } else if (phase === "tool") {
        run.steps[1].started = 6;
      } else if (phase === 'intent') {
        state.intents[chatId] = 'Checking   rotation…';
      } else if (phase === 'long-intent') {
        state.intents[chatId] = 'Inspecting ' + 'x'.repeat(320);
      } else if (phase === "answer") {
        Object.assign(run.steps[1], { status: "Done", finished: 36001 });
        state.streams = { [chatId]: "Rotation pass" };
      } else if (phase === "resume") {
        Object.assign(run.steps[1], { status: "Running", finished: undefined });
        state.streams = { [chatId]: "" };
      } else if (phase === "done") {
        state.streams = {};
        Object.assign(run, { status: "Completed", finished: 42001 });
        run.steps[1].status = "Done";
        messages.push({ role: "assistant", text: "Rotation passed", runId, time: 42001 });
      } else if (phase === "next") {
        messages.push({ role: "user", text: "Another request", runId: "r2", time: 45000 });
        state.runs.unshift({ id: "r2", chatId, time: 45000, title: "Next", status: "Working" });
        state.streams = { [chatId]: "" };
      } else if (phase === "stopped") {
        Object.assign(state.runs[0], {status: "Stopped", finished: 48000, steps: [{ id: "s", name: "read", label: "Read layout", started: 45001, status: "Done" }]});
        state.streams = {};
      } else if (phase === "worker-request") {
        worker.status = "waiting";
        worker.requests = ["review"];
        state.requests = [{id:"review", kind:"question", title:"Check the build?", choices:["Yes","No"], botId:"one", chatId}];
      } else {
        state.requests = [];
        delete worker.requests;
        worker.status = phase;
      }
      for (const f of subs) f(structuredClone(state));
    };
    window.botkins = new Proxy({ snapshot: async () => structuredClone(state), subscribe(cb) { subs.add(cb); return () => subs.delete(cb); },
      inboxTodos: async () => ({ bots: [], items: [], assignment: "ready", reminders: true }), providers: async () => [{ id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" }],
      models: async () => [], installedFaces: async () => [], importableAgents: async () => [], mainChat: async () => chatId, childWorkDetail: async () => ({...worker, tools: []}),
    }, { get: (o, k) => o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined) });
  }, defaultSettings);
  await page.goto("http://localhost/index.html");
  await page.getByRole("button", { name: "Scout, Main chat", exact: true }).click();
  const publish = phase => page.evaluate(value => window.publish(value), phase);
  const column = page.locator('.chat-main .chat-column').last();
  const live = column.locator('.live-work');
  await expect(live).toContainText('Reading layout');
  await expect(live).toContainText('2 in background');
  const mode = work => page.evaluate(work => {
    localStorage.setItem('botkins.chatDisplay', JSON.stringify({ work, tools:true, showThinking:true }));
    window.dispatchEvent(new Event('botkins.chatDisplay'));
  }, work);
  const toggle = live.locator('.work-story-line');
  const originalDots = await live.locator('.ripple').elementHandle();
  await expect(toggle.locator('.lucide-chevron-right, .lucide-chevron-down')).toHaveCount(0);
  expect((await toggle.boundingBox()).y).toBeLessThan((await originalDots.boundingBox()).y);
  await expect(column).not.toContainText('Looking for the layout');
  await publish('thought');
  await expect(toggle).toContainText('Checking the layout');
  await publish('tool');
  await expect(toggle).toContainText('Reading layout');
  await mode('off');
  await expect(toggle).toHaveCount(0);
  await expect(column).not.toContainText('Checking now');
  await mode('full');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(live).toContainText('The two panes should fit.');
  await mode('lines');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(await originalDots.evaluate(node => node.isConnected)).toBe(true);
  await toggle.click();
  await expect(live).toContainText('Looking for the layout');
  await expect(live.locator('.work-jobs button')).toHaveCount(2);
  await expect(column.getByText('Checking now')).toHaveCount(1);
  const dots = await live.locator('.ripple').elementHandle();
  await publish('answer');
  await expect(column.locator('.work-story + article.assistant.live')).toContainText('Rotation pass');
  await expect(column.locator('.work-story-line')).toHaveText('Worked for 36s · 2 still running');
  await expect(column.getByText('Checking now')).toHaveCount(0);
  await expect(live.locator('.work-story-line')).toHaveCount(0);
  await expect(column.locator('.ripple')).toHaveCount(1);
  await publish('resume');
  await expect(column.locator('.work-story')).toHaveCount(0);
  await expect(live).toContainText('Reading layout');
  await publish('answer');
  expect(await dots.evaluate(node => node.isConnected)).toBe(true);
  await mode('full');
  await publish('done');
  await expect(live).toHaveCount(0);
  const fold = column.locator('.work-story-line');
  await expect(fold).toContainText('Worked for 42s · 2 still running');
  await expect(column.locator('.work-story + article.assistant')).toContainText('Rotation passed');
  await expect(column.locator('.msg-footer .work-story-line')).toHaveCount(0);
  for (const work of ['full', 'off', 'lines']) {
    await mode(work);
    await expect(fold).toHaveAttribute('aria-expanded', 'false');
    await fold.click();
    await expect(column.locator('.work-story')).toContainText('Looking for the layout');
    await fold.click();
  }
  await fold.click();
  const pollers = () => page.evaluate(() => window.pollers());
  const baseline = await pollers();
  await column.locator('.work-jobs button').filter({hasText:'Glory'}).click();
  await expect(page.getByRole('button', {name:'Stop worker', exact:true})).toBeVisible();
  await expect.poll(pollers).toBe(baseline + 1);
  const thread = page.locator('.cw-thread.compact');
  await thread.evaluate(el => el.style.display = 'none');
  await expect.poll(pollers).toBe(baseline);
  await thread.evaluate(el => el.style.display = '');
  await expect.poll(pollers).toBe(baseline + 1);
  await page.getByRole('button', {name:'Close Studio'}).click();
  await expect.poll(pollers).toBe(baseline);
  await column.locator('.work-jobs button').filter({hasText:'Mobile build'}).click();
  await expect(page.getByRole('button', {name:'Stop process', exact:true})).toBeVisible();
  await page.getByRole('button', {name:'Close Studio'}).click();
  await fold.click();
  await publish('next');
  await expect(live).toContainText('Thinking');
  await publish('intent');
  await expect(live).toHaveText('Checking rotation');
  await publish('long-intent');
  await expect(live.locator('.live-work-label')).toHaveAttribute('title', 'Inspecting ' + 'x'.repeat(320));
  expect(await live.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await publish('intent');
  await publish('worker-request');
  await expect(page.locator('[data-response-id="request:review"]')).toContainText('Check the build?');
  await expect(page.locator('dialog:modal')).toHaveCount(0);
  await expect(live.locator('.ripple')).toHaveCount(1);
  await expect(column.locator('.work-notice')).toHaveCount(0);
  await publish('waiting');
  await expect(fold).toContainText('1 still running');
  await expect(column.locator('.work-notice')).toHaveText('Glory needs you');
  const notice = column.locator('.work-notice button');
  await expect(notice).toBeVisible();
  await expect(notice.locator('svg').first()).toBeVisible();
  expect(await notice.evaluate(el => {
    const swatch = document.createElement('span');
    swatch.style.color = 'var(--warning)'; el.append(swatch);
    const matches = getComputedStyle(el).color === getComputedStyle(swatch).color;
    swatch.remove(); return matches && el.clientHeight >= 44;
  })).toBe(true);
  await publish('failed');
  await expect(column.locator('.work-notice')).toHaveText('Glory failed');
  await expect(live).not.toContainText('Glory');
  await publish('stopped');
  await expect(column.locator('.work-story-line').last()).toContainText('Stopped after 3s');
  await expect(column.locator('.ripple')).toHaveCount(0);
  await page.evaluate(() => {
    localStorage.setItem('botkins.chatDisplay', JSON.stringify({work:'off', tools:false, showThinking:false}));
    window.dispatchEvent(new Event('botkins.chatDisplay'));
  });
  // The independently enabled Updates switch still contributes to the first turn.
  await expect(column.locator('.work-story-line')).toHaveCount(1);
  await page.getByRole('button', {name:'Chat options'}).click();
  await expect(page.getByRole('menuitem', {name:'Agents', exact:true})).toBeVisible();
  await page.getByRole('menuitem', {name:'Background work', exact:true}).click();
  await expect(page.getByRole('button', {name:'Stop process', exact:true})).toBeVisible();
  await page.getByRole('button', {name:'Close Studio'}).click();
  await page.getByRole('button', {name:'Chat options'}).click();
  await page.getByRole('menuitem', {name:'Activity', exact:true}).click();
  await expect(page.locator('.activity-inspector')).toContainText('Read layout');
  expect(errors).toEqual([]);
  console.log('ChatView: live action, fold placement and late background updates passed');
} finally { await browser.close(); }
