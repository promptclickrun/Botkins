// How smooth the open chat is in a long conversation. Hand-run, not part of `npm test`; build the
// window first (`npx vite build`). One chat of 2,000 messages (long Markdown replies with headings,
// lists, tables and fenced code of 30 to 300 lines, turns with many tool steps) sits among 200
// other chats and one more long chat; no model runs. It measures:
//   - opening the long chat: first frame with its messages, and when its rows stop changing;
//   - DOM elements in the transcript;
//   - scrolling up by script for 5 s and back down: rAF frame intervals and long tasks;
//   - whether the oldest message can be reached by scrolling up;
//   - switching to the other long chat and back;
//   - an update elsewhere in the app (another chat's title) while the long chat is open: main-thread ms;
//   - a 6,000-character reply with a 200-line code block streaming in at one hot delta per 35 ms:
//     script and layout time per frame (CDP Performance.getMetrics), React commits, dropped frames.
//   node test/chat-perf-bench.mjs [--messages 2000] [--json] [--out file.json] [--trace file.json] [--no-mask]
// --trace writes a Chrome trace of the updates elsewhere (open it in DevTools' Performance panel) and
// prints where their time went; --no-mask draws the transcript without its faded top edge, to compare.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { atHome, home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";
import { benchStart } from "./perf-updates.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf("--" + name);
  return at >= 0 ? args[at + 1] : fallback;
};
const MESSAGES = Number(flag("messages", 2000));
const OTHER = Number(flag("other", 200));
const OUT = flag("out", "");
const JSON_ONLY = args.includes("--json");
const TRACE = flag("trace", "");
const NO_MASK = args.includes("--no-mask");
// --quick measures opening the chat, the updates elsewhere and the stream only.
const QUICK = args.includes("--quick");
const long = { timeout: 180000 };

/* ------------------------------------------------------------------ seed */

// A small deterministic generator, so every run seeds the same chat.
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const WORDS = "garden fence spring shade fern hosta ginger mulch soil water morning row stake frost club plan north path compost seed bed light root leaf moss bark stone gravel border hedge".split(" ");
const sentence = (r, n = 10 + Math.floor(r() * 14)) => {
  const words = Array.from({ length: n }, () => WORDS[Math.floor(r() * WORDS.length)]);
  return words[0][0].toUpperCase() + words[0].slice(1) + " " + words.slice(1).join(" ") + ".";
};
const LANGS = ["ts", "python", "bash", "json", "go"];
function codeBlock(r, lines) {
  const lang = LANGS[Math.floor(r() * LANGS.length)];
  const body = Array.from({ length: lines }, (_, i) => {
    const indent = "  ".repeat(Math.floor(r() * 3));
    if (lang === "python") return `${indent}value_${i} = compute("${WORDS[i % WORDS.length]}", ${i}) # step ${i}`;
    if (lang === "bash") return `${indent}echo "row ${i}: ${WORDS[i % WORDS.length]}" | grep -n ${WORDS[(i + 3) % WORDS.length]}`;
    if (lang === "json") return `${indent}"${WORDS[i % WORDS.length]}_${i}": { "count": ${i}, "ok": ${i % 2 === 0} },`;
    if (lang === "go") return `${indent}if v${i} := plan.Row(${i}); v${i} != nil { rows = append(rows, v${i}) }`;
    return `${indent}const row${i}: Row = { name: "${WORDS[i % WORDS.length]}", index: ${i}, done: ${i % 3 === 0} };`;
  });
  return "```" + lang + "\n" + body.join("\n") + "\n```";
}
function reply(r, n) {
  const parts = [`## Answer ${n}: ${sentence(r, 4).slice(0, -1)}`, sentence(r) + " " + sentence(r) + " " + sentence(r)];
  parts.push(Array.from({ length: 3 + Math.floor(r() * 4) }, () => "- " + sentence(r, 6)).join("\n"));
  if (n % 3 === 0) {
    parts.push("| Plant | Light | Water | Spacing |\n| --- | --- | --- | --- |\n" + Array.from({ length: 6 }, (_, i) => `| ${WORDS[i]} | ${WORDS[i + 6]} | ${i + 1} per week | ${20 + i * 10} cm |`).join("\n"));
  }
  if (n % 2 === 0) parts.push(sentence(r), codeBlock(r, 30 + Math.floor(r() * 271)));
  parts.push("### Next\n\n" + Array.from({ length: 3 }, (_, i) => `${i + 1}. ${sentence(r, 8)}`).join("\n"), sentence(r) + " `" + WORDS[n % WORDS.length] + "` " + sentence(r));
  return parts.join("\n\n");
}
function longChat(id, botId, title, count, seed, now) {
  const r = rng(seed);
  const messages = [];
  const runs = [];
  const turns = Math.floor(count / 2);
  for (let t = 0; t < turns; t++) {
    const runId = `${id}-run-${t}`;
    const time = now - (turns - t) * 120_000;
    messages.push({ role: "user", text: `Question ${t + 1}: ${sentence(r)}`, runId, time });
    messages.push({ role: "assistant", text: reply(r, t + 1), runId, time: time + 60_000 });
    const stepCount = t % 4 === 0 ? 15 : 3;
    const steps = Array.from({ length: stepCount }, (_, s) => ({
      id: `${runId}-s${s}`,
      name: s % 3 === 0 ? "read" : "bash",
      label: s % 3 === 0 ? `Read notes/${WORDS[s % WORDS.length]}.md` : `Ran ls -la /garden/${WORDS[s % WORDS.length]}`,
      status: "Done",
      started: time + 1000 + s * 2000,
      finished: time + 2000 + s * 2000,
      input: JSON.stringify(s % 3 === 0 ? { path: `notes/${WORDS[s % WORDS.length]}.md` } : { command: `ls -la /garden/${WORDS[s % WORDS.length]}`, description: "List the beds" }),
    }));
    runs.push({ id: runId, chatId: id, title: `Question ${t + 1}`, time, finished: time + 60_000, status: "Completed", detail: "", steps });
  }
  return { chat: { id, botId, title, time: now, established: true, messages }, runs };
}

const dir = mkdtempSync(join(tmpdir(), "botkins-chat-perf-"));
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
seedApp(dir);
process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
ws.settings.onboarded = true;
ws.settings.aiSharing = "allow";
const bot = ws.bots[0];
const now = Date.now();
const A = longChat("perf-long-a", bot.id, "Perf long chat A", MESSAGES, 7, now);
const B = longChat("perf-long-b", bot.id, "Perf long chat B", Math.round(MESSAGES * 0.4), 11, now - 1000);
const small = Array.from({ length: OTHER }, (_, i) => {
  const r = rng(100 + i);
  const t = now - (i + 2) * 3_600_000;
  return {
    id: `perf-small-${i}`,
    botId: bot.id,
    title: `Other chat ${i + 1}`,
    time: t,
    established: true,
    messages: [
      { role: "user", text: sentence(r), time: t - 60_000 },
      { role: "assistant", text: sentence(r) + " " + sentence(r), time: t },
    ],
  };
});
ws.chats = [A.chat, B.chat, ...small, ...ws.chats];
ws.runs = [...A.runs.slice().reverse(), ...B.runs.slice().reverse(), ...(ws.runs ?? [])];
writeFileSync(file, JSON.stringify(ws));

/* ------------------------------------------------------------- measuring */

// Installed before React loads: counts React commits through the devtools hook React calls in production builds.
const COMMIT_HOOK = `(() => {
  if (window.__REACT_DEVTOOLS_GLOBAL_HOOK__) return;
  let id = 0;
  window.__perfCommits = 0;
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    inject(renderer) { this.renderers.set(++id, renderer); return id; },
    onCommitFiberRoot() { window.__perfCommits++; },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    checkDCE() {},
    isDisabled: false,
  };
})();`;

// The in-page probe: frame intervals and long tasks while recording.
const PROBE = () => {
  if (window.__perf) return;
  const perf = (window.__perf = { recording: false, frames: [], longTasks: [], loafs: [] });
  let last = 0;
  const loop = (t) => {
    if (perf.recording && last) perf.frames.push(t - last);
    last = t;
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  try {
    new PerformanceObserver((list) => {
      if (perf.recording) for (const e of list.getEntries()) perf.longTasks.push(e.duration);
    }).observe({ type: "longtask" });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      if (perf.recording) for (const e of list.getEntries()) perf.loafs.push(e.duration);
    }).observe({ type: "long-animation-frame" });
  } catch {}
  perf.start = () => {
    perf.frames = [];
    perf.longTasks = [];
    perf.loafs = [];
    last = 0;
    perf.recording = true;
  };
  perf.stop = () => {
    perf.recording = false;
    return { frames: perf.frames.slice(), longTasks: perf.longTasks.slice(), loafs: perf.loafs.slice() };
  };
};

const quantile = (list, q) => {
  if (!list.length) return 0;
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};
const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
function frameStats({ frames, longTasks, loafs }, period) {
  const dropped = frames.reduce((sum, f) => sum + Math.max(0, Math.round(f / period) - 1), 0);
  return {
    frames: frames.length,
    medianMs: round(quantile(frames, 0.5)),
    p95Ms: round(quantile(frames, 0.95)),
    worstMs: round(frames.length ? Math.max(...frames) : 0),
    over20msShare: round(frames.length ? frames.filter((f) => f > 20).length / frames.length : 0, 3),
    dropped,
    longTasks: longTasks.length,
    longTaskMs: round(longTasks.reduce((a, b) => a + b, 0)),
    longAnimationFrames: loafs.length,
  };
}

const app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env, timeout: 300000 });
const results = { messages: MESSAGES, otherChats: OTHER + 1 };
try {
  await app.context().addInitScript(COMMIT_HOOK);
  let page = await home(app);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 860));
  // Reload so the commit counter is in place before React starts.
  await page.reload();
  await atHome(page);
  await page.evaluate(PROBE);
  if (NO_MASK) await page.addStyleTag({ content: ".messages { -webkit-mask-image: none !important; mask-image: none !important; }" });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable", { timeDomain: "threadTicks" });
  const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));

  // The display's frame period, from an idle second.
  await page.evaluate(() => window.__perf.start());
  await page.waitForTimeout(1000);
  const idle = await page.evaluate(() => window.__perf.stop());
  const period = Math.max(4, quantile(idle.frames, 0.5));
  results.framePeriodMs = round(period, 2);

  const openIpc = (id) => app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), id);
  // Opens a chat with the open-chat call a notification uses, and times the first frame with its rows
  // and the frame its rows stopped changing.
  async function openTimed(id) {
    await page.evaluate((id) => {
      const rows = () => document.querySelectorAll(`.messages [data-mid^="${id}-"]`).length;
      window.__open = { t0: performance.now(), first: 0, settled: 0, rows: 0, done: false };
      const state = window.__open;
      let lastCount = -1;
      let stable = 0;
      const poll = (t) => {
        const count = rows();
        if (count && !state.first) state.first = t - state.t0;
        if (count !== lastCount) {
          lastCount = count;
          stable = 0;
          if (count) state.settled = t - state.t0;
        } else if (count) stable++;
        state.rows = count;
        if (stable >= 45) state.done = true;
        else requestAnimationFrame(poll);
      };
      requestAnimationFrame(poll);
    }, id);
    await page.evaluate(() => (window.__open.t0 = performance.now()));
    await openIpc(id);
    await page.waitForFunction(() => window.__open.done, null, long);
    return page.evaluate(() => ({ ...window.__open }));
  }
  const domCount = () => page.evaluate(() => ({
    elements: document.querySelector(".messages")?.querySelectorAll("*").length ?? 0,
    rows: document.querySelectorAll(".messages [data-mid]").length,
    scrollHeight: document.querySelector(".messages")?.scrollHeight ?? 0,
  }));

  // A small chat first.
  await openIpc(small[0].id);
  await expect(page.locator(".chathead-title h2")).toContainText("Other chat 1", long);
  await page.waitForTimeout(1500);

  // ---- Opening the long chat.
  const open = await openTimed(A.chat.id);
  results.open = { firstPaintMs: round(open.first), settledMs: round(open.settled), rows: open.rows };
  await page.waitForTimeout(500);
  results.dom = await domCount();

  // ---- Scrolling up for 5 s and back down for 5 s, by script, at 8,000 px/s (a quick flick).
  const scrollRun = (direction) => page.evaluate(async (direction) => {
    const el = document.querySelector(".messages");
    window.__perf.start();
    const start = performance.now();
    let last = start;
    await new Promise((resolve) => {
      const step = (t) => {
        const dt = t - last;
        last = t;
        el.scrollTop += direction * 8 * dt;
        if (t - start < 5000) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });
    return window.__perf.stop();
  }, direction);
  if (!QUICK) {
  const up = await scrollRun(-1);
  const down = await scrollRun(1);
  results.scroll = { up: frameStats(up, period), down: frameStats(down, period) };

  // ---- The oldest message: jump to the top again and again for up to 30 s.
  await page.evaluate(() => window.__perf.start());
  const oldest = await page.evaluate(async (id) => {
    const el = document.querySelector(".messages");
    const start = performance.now();
    const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
    let jumps = 0;
    while (performance.now() - start < 30000) {
      if (document.getElementById(`message-${id}-0`)) return { reached: true, ms: performance.now() - start, jumps };
      el.scrollTop = 0;
      jumps++;
      await frame();
      await frame();
      await new Promise((r) => setTimeout(r, 120));
    }
    return { reached: false, ms: performance.now() - start, jumps };
  }, A.chat.id);
  const loading = frameStats(await page.evaluate(() => window.__perf.stop()), period);
  results.oldest = { reached: oldest.reached, ms: round(oldest.ms), jumps: oldest.jumps, dom: await domCount(), worstMs: loading.worstMs, p95Ms: loading.p95Ms, longTasks: loading.longTasks, longTaskMs: loading.longTaskMs };
  await page.evaluate(() => {
    const el = document.querySelector(".messages");
    el.scrollTop = el.scrollHeight;
  });
  await page.waitForTimeout(800);

  // ---- Switching to the other long chat and back.
  const toB = await openTimed(B.chat.id);
  await page.waitForTimeout(500);
  const backA = await openTimed(A.chat.id);
  results.switch = {
    toOther: { firstPaintMs: round(toB.first), settledMs: round(toB.settled) },
    back: { firstPaintMs: round(backA.first), settledMs: round(backA.settled) },
  };
  await page.waitForTimeout(800);
  }

  // ---- A reply streams in: one hot delta every 35 ms from the main process, as the host sends them.
  const snapshot = await page.evaluate(() => window.botkins.snapshot());
  snapshot.seq = benchStart(snapshot);
  await app.evaluate(({ BrowserWindow }, snapshot) => {
    globalThis.perfFixture = snapshot;
    BrowserWindow.getAllWindows()[0].webContents.send("changed", snapshot);
  }, snapshot);
  await page.waitForTimeout(800);
  // ---- Ten updates elsewhere: another chat's title changes; the long chat and its turns stay the same objects.
  const traceEvents = [];
  if (TRACE) {
    cdp.on("Tracing.dataCollected", ({ value }) => traceEvents.push(...value));
    await cdp.send("Tracing.start", {
      transferMode: "ReportEvents",
      traceConfig: { includedCategories: ["devtools.timeline", "disabled-by-default-devtools.timeline", "disabled-by-default-devtools.timeline.invalidationTracking", "blink.user_timing"] },
    });
  }
  const quiet0 = await metrics();
  const quietCommits0 = await page.evaluate(() => window.__perfCommits ?? 0);
  await app.evaluate(async ({ BrowserWindow }, otherId) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    for (let i = 0; i < 10; i++) {
      const f = globalThis.perfFixture;
      f.chats = f.chats.map((c) => (c.id === otherId ? { ...c, title: "Other chat renamed " + i } : c));
      f.seq += 1;
      contents.send("changed", f);
      await new Promise((r) => setTimeout(r, 150));
    }
  }, small[5].id);
  await page.waitForTimeout(400);
  const quiet1 = await metrics();
  if (TRACE) {
    const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
    await cdp.send("Tracing.end");
    await done;
    writeFileSync(TRACE, JSON.stringify({ traceEvents }));
    const by = new Map();
    for (const e of traceEvents) {
      if (e.ph !== "X" || !e.dur) continue;
      const row = by.get(e.name) ?? { ms: 0, count: 0, elements: 0 };
      row.ms += e.dur / 1000;
      row.count++;
      row.elements += e.args?.elementCount ?? e.args?.data?.elementCount ?? 0;
      by.set(e.name, row);
    }
    const reasons = new Map();
    for (const e of traceEvents) {
      const data = e.args?.data;
      if (!data || !/Invalidat|StyleRecalcInvalidation|ScheduleStyleRecalculation/.test(e.name)) continue;
      const key = e.name + ": " + (data.reason ?? "") + " " + (data.nodeName ?? "") + " " + (data.selectors?.map?.((x) => x.selector ?? x).join(",") ?? data.changedAttribute ?? data.changedClass ?? data.changedId ?? data.changedPseudo ?? "");
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
    results.trace = {
      top: [...by].sort((a, b) => b[1].ms - a[1].ms).slice(0, 14).map(([name, r]) => [name, Math.round(r.ms), r.count, r.elements]),
      invalidations: [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 25),
    };
  }
  results.unrelatedUpdate = {
    updates: 10,
    taskMsEach: round(((quiet1.TaskDuration - quiet0.TaskDuration) * 1000) / 10, 2),
    scriptMsEach: round(((quiet1.ScriptDuration - quiet0.ScriptDuration) * 1000) / 10, 2),
    reactCommits: (await page.evaluate(() => window.__perfCommits ?? 0)) - quietCommits0,
  };
  snapshot.seq = await app.evaluate(() => globalThis.perfFixture.seq);
  snapshot.chats = await app.evaluate(() => globalThis.perfFixture.chats);
  const runId = "perf-stream-run";
  const streamRun = { id: runId, chatId: A.chat.id, title: "Stream", time: Date.now(), status: "Working", detail: "", steps: [] };
  const chat = snapshot.chats.find((c) => c.id === A.chat.id);
  chat.messages = [...chat.messages];
  const prompt = "Write the planting script for the north fence.";
  chat.messages.push({ role: "user", text: prompt, runId, time: Date.now() });
  snapshot.runs = [streamRun, ...snapshot.runs];
  snapshot.streams = { ...snapshot.streams, [A.chat.id]: "" };
  snapshot.seq += 1;
  const r = rng(99);
  const prose = (n) => Array.from({ length: n }, () => sentence(r)).join(" ");
  const shortCode = "```ts\n" + Array.from({ length: 200 }, (_, i) => `${"  ".repeat(i % 3)}plant(${i}, "${WORDS[i % WORDS.length]}");`).join("\n") + "\n```";
  let streamText = "## The planting script\n\n" + prose(4) + "\n\n- " + sentence(r, 8) + "\n- " + sentence(r, 8) + "\n\n" + shortCode + "\n\n" + prose(2);
  if (streamText.length < 6000) streamText += "\n\n" + prose(Math.ceil((6000 - streamText.length) / 90));
  const chunks = [];
  for (let at = 0; at < streamText.length; ) {
    const size = 22 + Math.floor(r() * 20);
    chunks.push(streamText.slice(at, at + size));
    at += size;
  }
  results.stream = { chars: streamText.length, deltas: chunks.length, codeLines: 200 };
  await app.evaluate(({ BrowserWindow }, snapshot) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    globalThis.perfFixture = snapshot;
    globalThis.perfSeq = snapshot.seq;
    // The host's own refreshes would carry the real workspace; they are older and the window drops them.
    contents.send("changed", snapshot);
  }, snapshot);
  // The window can defer mounting an empty live reply. Confirm that it
  // accepted the full snapshot before measuring that reply's deltas.
  await expect(page.locator(".messages")).toContainText(prompt, long);
  await page.waitForTimeout(600);
  const before = await metrics();
  const commits0 = await page.evaluate(() => window.__perfCommits ?? 0);
  await page.evaluate(() => window.__perf.start());
  await app.evaluate(({ BrowserWindow }, { chunks, chatId }) => new Promise((resolve) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const base = globalThis.perfFixture.seq;
    let i = 0;
    let from = 0;
    const timer = setInterval(() => {
      if (i >= chunks.length) {
        clearInterval(timer);
        resolve();
        return;
      }
      const add = chunks[i++];
      contents.send("changed-hot", { base, seq: ++globalThis.perfSeq, appends: [{ name: "streams", chat: chatId, from, add }] });
      from += add.length;
    }, 35);
  }), { chunks, chatId: A.chat.id });
  // Let the pacer catch up with the last delta.
  await page.waitForTimeout(400);
  const streamed = await page.evaluate(() => window.__perf.stop());
  const after = await metrics();
  const commits = (await page.evaluate(() => window.__perfCommits ?? 0)) - commits0;
  const frames = streamed.frames.length || 1;
  const ms = (name) => ((after[name] ?? 0) - (before[name] ?? 0)) * 1000;
  const reply = page.locator(".messages .assistant.live");
  const shown = await reply.allTextContents();
  const gap = await page.evaluate(() => {
    const el = document.querySelector(".messages");
    return el.scrollHeight - el.scrollTop - el.clientHeight;
  });
  Object.assign(results.stream, {
    ...frameStats(streamed, period),
    scriptMsPerFrame: round(ms("ScriptDuration") / frames, 2),
    layoutMsPerFrame: round(ms("LayoutDuration") / frames, 2),
    styleMsPerFrame: round(ms("RecalcStyleDuration") / frames, 2),
    taskMsPerFrame: round(ms("TaskDuration") / frames, 2),
    layouts: (after.LayoutCount ?? 0) - (before.LayoutCount ?? 0),
    reactCommits: commits,
    shownChars: shown.join("").length,
    tailAtSample: shown.length === 1 && shown[0].includes(streamText.slice(-32)),
    endGapPx: round(gap),
  });
  // Markdown changes character counts. Check both ends outside the
  // timed interval and keep the actual 400 ms sample above.
  await expect(reply).toHaveCount(1);
  await expect(reply).toBeVisible();
  await expect(reply).toContainText("The planting script");
  await expect(reply).toContainText(streamText.slice(-32));
  results.stream.verified = true;
  results.errors = errors;
} finally {
  await app.close().catch(() => {});
}

if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 2));
if (JSON_ONLY) console.log(JSON.stringify(results));
else {
  const row = (name, value) => console.log(name.padEnd(42) + value);
  console.log(`Chat perf bench: ${results.messages} messages, ${results.otherChats} other chats, frame period ${results.framePeriodMs} ms`);
  row("open: first frame / settled (ms)", `${results.open.firstPaintMs} / ${results.open.settledMs}`);
  row("transcript DOM elements / rows", `${results.dom.elements} / ${results.dom.rows}`);
  if (!QUICK) for (const dir of ["up", "down"]) {
    const s = results.scroll[dir];
    row(`scroll ${dir}: median/p95/worst (ms)`, `${s.medianMs} / ${s.p95Ms} / ${s.worstMs}`);
    row(`scroll ${dir}: >20 ms share, dropped, long tasks`, `${s.over20msShare} , ${s.dropped} , ${s.longTasks} (${s.longTaskMs} ms)`);
  }
  if (!QUICK) row("loading older: p95 / worst frame, long tasks", `${results.oldest.p95Ms} / ${results.oldest.worstMs} , ${results.oldest.longTasks} (${results.oldest.longTaskMs} ms)`);
  if (!QUICK) row("oldest message reached", `${results.oldest.reached} in ${results.oldest.ms} ms (${results.oldest.jumps} jumps), DOM ${results.oldest.dom.elements} / ${results.oldest.dom.rows} rows`);
  if (!QUICK) row("switch to other: first / settled (ms)", `${results.switch.toOther.firstPaintMs} / ${results.switch.toOther.settledMs}`);
  if (!QUICK) row("switch back: first / settled (ms)", `${results.switch.back.firstPaintMs} / ${results.switch.back.settledMs}`);
  const s = results.stream;
  row("unrelated update: task / script ms each", `${results.unrelatedUpdate.taskMsEach} / ${results.unrelatedUpdate.scriptMsEach} (${results.unrelatedUpdate.reactCommits} commits)`);
  row("stream: script / layout / style ms per frame", `${s.scriptMsPerFrame} / ${s.layoutMsPerFrame} / ${s.styleMsPerFrame}`);
  row("stream: frames, dropped, >20 ms share", `${s.frames} , ${s.dropped} , ${s.over20msShare}`);
  row("stream: median/p95/worst (ms)", `${s.medianMs} / ${s.p95Ms} / ${s.worstMs}`);
  row("stream: React commits, layouts, long tasks", `${s.reactCommits} , ${s.layouts} , ${s.longTasks} (${s.longTaskMs} ms)`);
  row("stream: chars shown / sent, end gap px", `${s.shownChars} / ${s.chars} , ${s.endGapPx}`);
  if (results.trace) console.log(JSON.stringify(results.trace, null, 1));
  if (results.errors?.length) console.log("page errors:", results.errors);
}
