// How the Threads list holds up with many chats, in the real window. Hand-run, not part of `npm test`.
// Build the window first (`npx vite build`), then:
//   node test/threads-perf-bench.mjs [--chats 1200] [--messages 20] [--publishes 100] [--json out.json]
//
// It seeds a workspace with N chats (a few pinned, three sections, some unread, three bots and a few
// group chats, M messages each) and measures, on the Threads page and again with a chat open beside
// the list column:
//   - elements and chat rows in the DOM;
//   - time from the click to the list's first row painted, and to its last row mounted;
//   - while a script scrolls the list for five seconds: the frame intervals (median, p95, worst,
//     share over 20 ms) and the long tasks;
//   - for P simulated publishes of each kind (a message added to another chat; a thinking delta in
//     another chat; a step added to another chat's turn): the renderer's main-thread time each takes
//     (Chrome's TaskDuration, less the same wait with nothing sent) and how many list rows rendered.
// The publishes are sent the way the main process sends them (desktop/window-push.mjs): "changed"
// with a whole state, "changed-hot" with only the live parts (a thinking delta: the thinking text and
// the run's thinking block, each as an append; until 2026-12-09 the run's fields went whole). Their `seq` is far above the main
// process's own, so the window ignores the real pushes while the bench runs.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron } from "@playwright/test";
import { atHome, home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf("--" + name);
  return at >= 0 ? args[at + 1] : fallback;
};
const CHATS = Number(flag("chats", 1200));
const MESSAGES = Number(flag("messages", 20));
const PUBLISHES = Number(flag("publishes", 100));
const OUT = flag("json", "");

const dir = mkdtempSync(join(tmpdir(), "botkins-threads-bench-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
seedApp(dir);
const launch = () => _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env, timeout: 300000 });

// ---- The workspace: N chats over the last few weeks.
const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
ws.settings.onboarded = true;
const now = Date.now();
const bots = ["pip", "scout", "patch"];
const words = "The garden club met on Tuesday and talked about what to plant along the north fence, how to water it, and who brings the mulch. ";
for (let i = 0; i < CHATS; i++) {
  const time = now - i * 23 * 60_000;
  const botId = bots[i % 3];
  const messages = [];
  for (let m = 0; m < MESSAGES; m++) {
    const t = time - (MESSAGES - m) * 30_000;
    messages.push(m % 2 ? { role: "assistant", text: `Answer ${m} for chat ${i}. ` + words.repeat(1 + (m % 3)), time: t, botId } : { role: "user", text: `Question ${m} about thing ${i}: ` + words.slice(0, 60), time: t });
  }
  ws.chats.push({
    id: "bench-" + String(i).padStart(4, "0"),
    botId,
    title: `Bench chat ${i}: ${["garden", "taxes", "trip", "recipes", "books"][i % 5]} plans`,
    time,
    established: false,
    messages,
    ...(i % 150 === 7 && { pinned: true }),
    ...(i % 13 === 0 && { unread: true }),
    ...(i % 97 === 5 && { botIds: ["pip", "scout"] }),
  });
}
writeFileSync(file, JSON.stringify(ws));

const app = await launch();
const page = await home(app);
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1400, 900));
await atHome(page);
// Three sections with ten chats each.
await page.evaluate(async () => {
  const api = window.botkins;
  for (const [n, name] of ["Garden", "Money", "Travel"].entries()) {
    const id = await api["link.chats.addSection"](name);
    for (let k = 0; k < 10; k++) await api["link.chats.setSection"]("bench-" + String(20 + n * 40 + k * 3).padStart(4, "0"), id);
  }
});
await page.waitForTimeout(1500);
const cdp = await page.context().newCDPSession(page);
await cdp.send("Performance.enable");
const taskMs = async () => {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const get = (name) => metrics.find((m) => m.name === name)?.value ?? 0;
  return { task: get("TaskDuration") * 1000, script: get("ScriptDuration") * 1000, layout: get("LayoutDuration") * 1000, style: get("RecalcStyleDuration") * 1000 };
};
const round = (n) => Math.round(n * 10) / 10;

/** Clicks `locator`'s element and times the rows under `rows` appearing. */
async function mountTimes(locator, rows) {
  const target = await locator.elementHandle();
  return page.evaluate(
    ([target, rows]) =>
      new Promise((resolve) => {
        const t0 = performance.now();
        target.click();
        let first, lastChange, count = 0, still = 0;
        const tick = () => {
          const n = document.querySelectorAll(rows).length;
          const t = performance.now();
          if (n && first === undefined) first = t - t0;
          if (n !== count) {
            count = n;
            lastChange = t - t0;
            still = 0;
          } else if (n) still++;
          if (still > 60 || t - t0 > 20000) resolve({ firstRowMs: first, lastRowMs: lastChange, rows: count });
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    [target, rows],
  );
}

const domCounts = (rows) => page.evaluate((rows) => ({ elements: document.querySelectorAll("*").length, chatRows: document.querySelectorAll(rows).length }), rows);

/** Scrolls the list's scroller by script for `ms`, down and back up, and reports the frames. */
function scrollFrames(listSelector, ms = 5000) {
  return page.evaluate(
    ({ listSelector, ms }) =>
      new Promise((resolve) => {
        let el = document.querySelector(listSelector);
        while (el && !(el.scrollHeight > el.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
        if (!el) return resolve({ error: "no scroller" });
        el.scrollTop = 0;
        const long = [];
        const observer = new PerformanceObserver((list) => long.push(...list.getEntries().map((e) => e.duration)));
        observer.observe({ type: "longtask" });
        const gaps = [];
        let dir = 1, last = performance.now();
        const t0 = last;
        const step = (t) => {
          gaps.push(t - last);
          last = t;
          el.scrollTop += dir * 90;
          if (el.scrollTop + el.clientHeight >= el.scrollHeight - 2) dir = -1;
          else if (el.scrollTop <= 0) dir = 1;
          if (t - t0 < ms) requestAnimationFrame(step);
          else {
            observer.disconnect();
            const sorted = gaps.slice(1).sort((a, b) => a - b);
            const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
            resolve({
              frames: sorted.length,
              medianMs: Math.round(pct(0.5) * 10) / 10,
              p95Ms: Math.round(pct(0.95) * 10) / 10,
              worstMs: Math.round(sorted.at(-1) * 10) / 10,
              over20: Math.round((sorted.filter((g) => g > 20).length / sorted.length) * 1000) / 10 + "%",
              longTasks: long.length,
              longTaskMs: Math.round(long.reduce((a, b) => a + b, 0)),
              scrollHeight: el.scrollHeight,
            });
          }
        };
        requestAnimationFrame((t) => {
          last = t;
          requestAnimationFrame(step);
        });
      }),
    { listSelector, ms },
  );
}

/** Waits two frames in the window, so a sent message has been handled and drawn. */
const settle = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0)))));

// The bench's base state lives in the main process, so a publish does not cross from Node each time.
let seq = 2e9;
async function base(otherChatId) {
  const snap = await page.evaluate(() => window.botkins.snapshot());
  await app.evaluate((_, { snap, otherChatId }) => {
    globalThis.__bench = { snap, otherChatId };
  }, { snap, otherChatId });
}
const sendWhole = (mutate) =>
  app.evaluate(({ BrowserWindow }, { seq, mutate }) => {
    const b = globalThis.__bench;
    // eslint-disable-next-line no-new-func
    if (mutate) new Function("b", mutate)(b);
    BrowserWindow.getAllWindows()[0].webContents.send("changed", { ...b.snap, seq });
  }, { seq: ++seq, mutate });
const sendHot = (hot) => app.evaluate(({ BrowserWindow }, hot) => BrowserWindow.getAllWindows()[0].webContents.send("changed-hot", hot), hot);

async function idleCost(n) {
  const before = await taskMs();
  for (let i = 0; i < n; i++) await settle();
  const after = await taskMs();
  return (after.task - before.task) / n;
}

/** P publishes of one kind: what each costs the renderer, and how many list rows rendered. */
async function publishes(kind) {
  // A clean base each time: the snapshot as the window has it.
  await sendWhole(null);
  await settle();
  let hotBase = seq;
  let reasoning = "";
  let stepCount = 0;
  const runId = "bench-run";
  if (kind !== "message") {
    // Another chat starts a turn: its stream is open, it thinks, and its run is working.
    await sendWhole(`
      const id = b.otherChatId;
      b.snap.streams = { ...b.snap.streams, [id]: "" };
      b.snap.thinking = { ...(b.snap.thinking ?? {}), [id]: "Let me look." };
      b.snap.intents = { ...(b.snap.intents ?? {}), [id]: "Thinking" };
      b.snap.runs = [{ id: "bench-run", chatId: id, status: "Working", title: "Bench turn", time: Date.now(), detail: "", steps: [], reasoning: [{ id: "r1", text: "Let me look.", started: Date.now() }] }, ...b.snap.runs];
    `);
    hotBase = seq;
    reasoning = "Let me look.";
    await settle();
  }
  const otherChat = await app.evaluate(() => globalThis.__bench.otherChatId);
  const idle = await idleCost(20);
  await page.evaluate(() => (window.__botkinsBench = {}));
  const before = await taskMs();
  for (let i = 0; i < PUBLISHES; i++) {
    if (kind === "message")
      await sendWhole(`
        const chat = b.snap.chats.find((c) => c.id === b.otherChatId);
        chat.messages = [...chat.messages, { role: "assistant", text: "Another line " + Math.random(), time: Date.now(), botId: chat.botId }];
      `);
    else if (kind === "thinking") {
      const add = " and then a few more words " + i;
      const from = reasoning.length;
      reasoning += add;
      // As the main process sends it (desktop/window-push.mjs): the thinking text and the run's
      // thinking block, each as an append.
      await sendHot({
        base: hotBase,
        seq: ++seq,
        appends: [{ name: "thinking", chat: otherChat, from, add }],
        runs: [{ id: runId, reasoning: [{ at: 0, from, add }] }],
      });
    } else {
      stepCount++;
      const steps = Array.from({ length: stepCount }, (_, k) => ({ id: "s" + k, name: "shell", label: "Run " + k, input: "ls", status: k === stepCount - 1 ? "Running" : "Done", started: k }));
      await sendHot({ base: hotBase, seq: ++seq, runs: [{ id: runId, order: steps.map((s) => s.id), steps: steps.slice(-2) }] });
    }
    await settle();
  }
  const after = await taskMs();
  const rows = await page.evaluate(() => {
    const n = window.__botkinsBench?.chatRow ?? 0;
    window.__botkinsBench = undefined;
    return n;
  });
  // Back to the plain state for the next kind.
  await base(await app.evaluate(() => globalThis.__bench.otherChatId));
  return {
    kind,
    msPerPublish: round((after.task - before.task) / PUBLISHES - idle),
    scriptMsPerPublish: round((after.script - before.script) / PUBLISHES),
    layoutStyleMsPerPublish: round((after.layout + after.style - before.layout - before.style) / PUBLISHES),
    rowRendersPerPublish: round(rows / PUBLISHES),
  };
}

const results = {};
const nav = page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Threads", exact: true });
if (process.env.BENCH_SHOTS) await page.screenshot({ path: join(process.env.BENCH_SHOTS, "start.png") });
try {
  // ---- The Threads page.
  const threads = await mountTimes(nav, ".chats-page .chatrow");
  await page.waitForTimeout(800);
  results.threads = {
    ...(await domCounts(".chatrow")),
    ...threads,
    scroll: await scrollFrames(".chats-page .chatrow"),
  };
  await base("bench-0450");
  results.threads.publishes = [];
  for (const kind of ["message", "thinking", "step"]) results.threads.publishes.push(await publishes(kind));
  await sendWhole(null);
  await settle();

  // ---- A chat open beside the list column: one near the top, scrolled back into view.
  await page.evaluate(() => {
    let el = document.querySelector(".chats-page .chatrow");
    while (el && !/auto|scroll/.test(getComputedStyle(el).overflowY)) el = el.parentElement;
    if (el) el.scrollTop = 0;
  });
  await settle();
  if (process.env.BENCH_SHOTS) await page.screenshot({ path: join(process.env.BENCH_SHOTS, "threads.png") });
  const opened = await mountTimes(page.locator(".chats-page .chatrow", { hasText: "Bench chat 7: trip plans" }), ".chatlist-column .chatrow");
  await page.waitForTimeout(800);
  if (process.env.BENCH_SHOTS) await page.screenshot({ path: join(process.env.BENCH_SHOTS, "column.png") });
  results.column = {
    ...(await domCounts(".chatrow")),
    ...opened,
    scroll: await scrollFrames(".chatlist-column .chatrow"),
  };
  await base("bench-0450");
  results.column.publishes = [];
  for (const kind of ["message", "thinking", "step"]) results.column.publishes.push(await publishes(kind));
} finally {
  await app.close();
}
results.errors = errors;
results.setup = { chats: CHATS, messages: MESSAGES, publishes: PUBLISHES };
for (const where of ["threads", "column"]) {
  const r = results[where];
  if (!r) continue;
  console.log(`\n== ${where === "threads" ? "Threads page" : "Chat open beside the list"} (${CHATS} chats x ${MESSAGES} messages)`);
  console.table({ elements: r.elements, chatRowsInDom: r.chatRows, firstRowMs: round(r.firstRowMs ?? NaN), lastRowMs: round(r.lastRowMs ?? NaN) });
  console.table({ scroll: r.scroll });
  console.table(r.publishes);
}
if (errors.length) console.log("Page errors:", errors);
if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 2));
