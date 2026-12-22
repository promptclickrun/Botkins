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
    const state = { settings: { ...settings, onboarded: true }, bots: [{ id: "one", name: "Scout", role: "Planner", instructions: "Plan", pinned: true }, { id: "proof", name: "Proof", role: "Editor", instructions: "Edit" }],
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
      } else if (phase === "many") {
        const call = (id, name, more) => ({ id, name, label: name, started: 7, status: "Running", ...more });
        run.steps.push(call("w1", "web_search", { input: '{"query":"ferry times"}' }), call("w2", "web_search", { input: '{"query":"tides"}' }),
          call("g", "list_issues", { source: "GitHub" }), call("b", "ask_teammate", { input: '{"teammate":"Proof","message":"Shorter headline?"}' }), call("e", "edit", { label: "Editing cover" }));
      } else if (phase === "long") {
        const words = "The panes keep their widths while the hinge moves. ".repeat(12);
        for (let i = 1; i <= 9; i++) messages.push({ role: "assistant", text: "Update " + i + " " + words, interim: true, runId, time: 10 + i });
        messages.push({ role: "user", text: "Also check the hinge", steeredRunId: runId, time: 20 });
        for (let i = 10; i <= 14; i++) messages.push({ role: "assistant", text: "Later " + i + " " + words, interim: true, runId, time: 11 + i });
      } else if (phase === "fewer") {
        for (const step of run.steps.slice(2)) Object.assign(step, { status: "Done", finished: 8 });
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
  const mode = work => page.evaluate(work => {
    localStorage.setItem('botkins.chatDisplay', JSON.stringify({ work, tools:true, showThinking:true }));
    window.dispatchEvent(new Event('botkins.chatDisplay'));
  }, work);
  const bubble = live.locator('.live-bubble > button');
  const marks = live.locator('.ripple-mark');
  const dots = await live.locator('.ripple').elementHandle();
  const beat = await live.locator('.ripple > i').first().elementHandle();
  // One indicator: the call's words are the bubble's name, not a line above it.
  await expect(bubble).toHaveAccessibleName('Reading layout, 2 in background');
  await expect(bubble).toHaveAttribute('aria-expanded', 'false');
  await expect(live).toHaveText('');
  await expect(marks).toHaveCount(1);
  // What the bot says while it works reads as replies, all of it.
  await expect(column.locator('article.assistant').filter({ hasText: 'Looking for the layout' })).toHaveCount(1);
  await expect(column.locator('article.assistant').filter({ hasText: 'Checking now' })).toHaveCount(1);
  expect(await column.evaluate(el => {
    const article = [...el.querySelectorAll('article.assistant')].find(one => one.textContent.includes('Checking now'));
    const text = getComputedStyle(article.querySelector('p') ?? article);
    return text.fontStyle + ' ' + article.querySelectorAll('.interim-gutter').length;
  })).toBe('normal 0');
  // Six calls under way: two searches share a mark, and what doesn't fit is counted by call.
  await publish('many');
  await expect(marks).toHaveCount(3);
  await expect(live.locator('.ripple-more')).toHaveText('+2');
  await expect(bubble).toHaveAccessibleName(/^Editing cover, 6 calls under way/);
  expect(await live.locator('.ripple').evaluate(el => [...el.children].every((one, i, all) => !i || one.getBoundingClientRect().left >= all[i - 1].getBoundingClientRect().right - 0.5))).toBe(true);
  await publish('fewer');
  await expect(marks).toHaveCount(1);
  await expect(live.locator('.ripple-more')).toHaveCount(0);
  expect(await beat.evaluate(node => node.isConnected)).toBe(true);
  await publish('thought');
  await expect(live).toHaveText('');
  await mode('off');
  await expect(bubble).toHaveCount(0);
  await expect(marks).toHaveCount(0);
  await expect(column).not.toContainText('Checking now');
  await mode('full');
  await expect(bubble).toHaveAttribute('aria-expanded', 'true');
  await expect(live).toContainText('The two panes should fit.');
  await mode('lines');
  await expect(bubble).toHaveAttribute('aria-expanded', 'false');
  await bubble.focus();
  await page.keyboard.press('Enter');
  await expect(bubble).toHaveAttribute('aria-expanded', 'true');
  await expect(live).toContainText('Reading layout');
  await expect(live.locator('.work-jobs button')).toHaveCount(2);
  await expect(column.getByText('Checking now')).toHaveCount(1);
  await publish('answer');
  await expect(column.locator('article.assistant.live')).toContainText('Rotation pass');
  await expect(column.locator('.work-story')).toHaveCount(0);
  await expect(column.getByText('Checking now')).toHaveCount(1);
  await publish('resume');
  await expect(marks).toHaveCount(1);
  await publish('answer');
  expect(await dots.evaluate(node => node.isConnected)).toBe(true);
  await bubble.focus();
  await publish('done');
  await expect(live).toHaveCount(0);
  const fold = column.locator('.work-story-line');
  await expect(fold).toHaveText('Completed · 6 actions · 2 updates · 42s · 2 still running');
  await expect(column.locator('.work-story + article.assistant')).toContainText('Rotation passed');
  await expect(column.locator('.msg-footer .work-story-line')).toHaveCount(0);
  // The log was opened by hand, so it is still open, and the keyboard's place moved to its line.
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(fold).toBeFocused();
  await fold.click();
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
  await expect(live).toHaveText('Working');
  await publish('intent');
  await expect(live).toHaveText('Checking rotation');
  await publish('long-intent');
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
  await expect(column.locator('.work-story-line').last()).toHaveText('Stopped · 1 action · 3s');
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

  // Finishing never moves someone who is reading. The updates above their place fold away.
  await page.reload();
  await page.getByRole("button", { name: "Scout, Main chat", exact: true }).click();
  await publish('long');
  const list = page.locator('.chat-main .messages');
  const steer = column.getByText('Also check the hinge');
  await expect(steer).toBeAttached();
  await list.hover();
  for (let i = 0; i < 12 && !(await steer.evaluate(el => el.getBoundingClientRect().top > 150)); i++) { await page.mouse.wheel(0, -160); await page.waitForTimeout(60); }
  const place = await steer.evaluate(el => el.getBoundingClientRect().top);
  expect(place).toBeGreaterThan(0);
  expect(place).toBeLessThan(820);
  // Selected text keeps its turn open until the selection goes.
  await column.getByText('Update 9 ').evaluate(el => getSelection().selectAllChildren(el));
  await publish('done');
  await expect(live).toHaveCount(0);
  await expect(column.getByText('Update 9 ')).toHaveCount(1);
  await expect(column.locator('.work-story-line')).toHaveCount(0);
  const held = await steer.evaluate(el => el.getBoundingClientRect().top);
  await page.evaluate(() => getSelection().removeAllRanges());
  await expect(column.locator('.work-story-line')).toHaveCount(1);
  await expect(column.getByText('Update 9 ')).toHaveCount(0);
  await page.waitForTimeout(300);
  const after = await steer.evaluate(el => el.getBoundingClientRect().top);
  expect(Math.abs(held - place)).toBeLessThan(2);
  expect(Math.abs(after - place)).toBeLessThan(2);
  expect(errors).toEqual([]);
  console.log('ChatView: live action, fold placement and late background updates passed');
} finally { await browser.close(); }
