// macOS. node window.mjs <botkins-host|js> <pinned Next> <desktop folder> <small|medium|full>
// [--profile|--switch|--ten-switches|--desktop-check|--desktop-bench]
// --profile stops at chat open on both hosts and saves footprint and vmmap for just this app.
// --switch measures natural reclamation without a reload, model call or forced garbage collection.
// No account or live model. All files and the only model endpoint are test-owned.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadavg } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { ENGINE } from "../../../desktop/desktop/providers/botkins/default/install.mjs";
import { SqliteWorkspaceStore } from "../../../desktop/desktop/workspace-sqlite.mjs";
import { signedInAs, skipWelcome } from "../../../desktop/test/welcome-helper.mjs";
import { buildMacTools, isolatedEnv } from "./bench/macos.mjs";
import { readSample } from "./bench/metrics.mjs";
import { checkSwitches, desktopSampler, idleMs, quiet, summarizeDesktop } from "./bench/window-metrics.mjs";
import { isReleaseHost } from "./bench/release.mjs";
import { startModel, MODEL } from "../parity/model.mjs";

const desktop = fileURLToPath(new URL("../../../desktop/", import.meta.url));
const { _electron, expect } = createRequire(join(desktop, "package.json"))("@playwright/test");
const [bin, engine, project = desktop, mode = "full"] = process.argv.slice(2);
assert.ok(bin && engine && process.env.ELECTRON_OVERRIDE_DIST_PATH, "Pass host, pinned engine and ELECTRON_OVERRIDE_DIST_PATH");
const js = bin === "js";
const profiles = process.argv.includes("--profile") ? mkdtempSync("/private/tmp/bkw-profiles-") : null;
const switches = process.argv.includes("--ten-switches") ? 10 : process.argv.includes("--switch") ? 1 : 0;
const switching = switches > 0;
if (switches > 1) assert.equal(mode, "full");
const rehearsal = process.argv.includes("--desktop-check");
const bench = rehearsal || process.argv.includes("--desktop-bench");
assert.ok([switching, profiles, bench].filter(Boolean).length <= 1);
const program = js ? undefined : realpathSync(bin), pinned = realpathSync(engine);
if (bench && !rehearsal) {
  assert.equal(mode, "full");
  assert.ok(js || isReleaseHost(program), "Only release/botkins-host can be compared");
  assert.ok(quiet(loadavg()[0]), "Load must be below 10");
}
const root = mkdtempSync("/private/tmp/bkw-");
const user = join(root, "user"), data = join(user, "data");
const home = isolatedEnv(root);
const { sample } = buildMacTools(root, home);
const chat = "large-0", prompt = "Test this window with a short streamed reply.";
const now = bench ? 1700000000000 : Date.now();
const summary = "The gardener mulched the rose beds.";
// Only the visible reply needs spaced deltas. Don't spend the host's
// eight-second resume deadline pacing its internal history summary.
const model = await startModel(last => last.includes(prompt)
  ? { text: "Garden stream reached the window.", pace: 360 }
  : { text: summary, pace: 5 });
const result = { mode, host: js ? "js" : "rust", profiles, load: loadavg(), samples: [] };
if (profiles) console.log("Memory reports", profiles);
let app, monitor;
try {
  mkdirSync(data, { recursive: true });
  const store = new SqliteWorkspaceStore(data);
  try {
    store.save({ bots: [{ id: "pip", name: "Pip", instructions: "Help with the garden.", role: "Helper" }],
      settings: { onboarded: true, autoSummarize: 0, selfImprovement: false }, chats: [], runs: [] });
  } finally { store.close(); }
  const db = new DatabaseSync(join(data, "workspace.db"));
  const sql = readFileSync(new URL("./window-seed.sql", import.meta.url), "utf8").replaceAll("1700000000000", String(now)).replaceAll("1700000000001", String(now+1));
  const sizes = { small: [2, 600, 20], medium: [12, 5000, 4000], full: [60, 5000, 20000] };
  const [chats, messages, runs] = sizes[mode];
  db.exec(sql.replace("n<59)", `n<${chats - 1})`).replace("n<4999)", `n<${messages - 1})`)
    .replace("n<19999)", `n<${runs - 1})`).replaceAll("n%60", `n%${chats}`));
  result.seed = db.prepare("SELECT count(*) AS messages, sum(length(data)) AS bytes FROM messages").get();
  assert.equal(db.prepare("SELECT count(*) AS n FROM runs").get().n, runs);
  db.close();
  assert.equal(result.seed.messages, chats * messages);
  if (mode === "full") assert.ok(result.seed.bytes > 128*1024*1024);
  console.log("seed", result.seed);
  const next = join(data, "botkins-harness/default/bin", ENGINE.version);
  mkdirSync(next, { recursive: true });
  symlinkSync(pinned, join(next, "opencode"));
  mkdirSync(join(data, "pricing"), { recursive: true });
  writeFileSync(join(data, "pricing/meta.json"), JSON.stringify({ fetchedAt: Date.now() }));
  const env = { ...home, BOTKINS_HOST: js ? "js" : "rust", ...(!js && { BOTKINS_HOST_BIN: program }), BOTKINS_DATA_DIR: user,
    BOTKINS_PROVIDERS: "openai-api,botkins", BOTKINS_SIGNED_OUT: "1", BOTKINS_RESOURCES: desktop,
    ELECTRON_OVERRIDE_DIST_PATH: process.env.ELECTRON_OVERRIDE_DIST_PATH,
    NODE_OPTIONS: '--require "' + join(desktop, "test/fixtures/quiet-windows.cjs") + '"',
    HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost" };
  if (bench) {
    result.rehearsal = rehearsal;
    result.desktop = {};
    result.loads = [loadavg()[0]];
    monitor = setInterval(() => result.loads.push(loadavg()[0]), 5000);
  }
  const started = performance.now();
  app = await _electron.launch({ args: [project], cwd: project, env, timeout: 120000 });
  const page = await app.firstWindow({ timeout: 90000 });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message.slice(0, 140)));
  const pid = app.process().pid;
  const rendererPid = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getOSProcessId());
  let renderer;
  function measure(phase, report = false) {
    const { complete, processes } = readSample(execFileSync(sample, [String(pid)], { encoding: "utf8" }));
    assert.ok(complete && processes[0]?.pid === pid, "Incomplete application sample at " + phase);
    const metrics = Object.fromEntries(processes.flatMap(({ pid: id, birth, rssBytes: rss, cpuUserNs, cpuSystemNs, footprintBytes: footprint }) => {
      let role = id === renderer ? "page" : id === pid ? (js ? "workspace" : "shell") : "";
      if (!role) {
        let cmd;
        try { cmd = execFileSync("/bin/ps", ["-p", String(id), "-o", "command="], { encoding: "utf8" }); }
        catch { return []; }
        if (cmd.includes(user) && program && cmd.startsWith(program + " ")) {
          role = cmd.match(/ role (workspace|link|harness)\b/)?.[1] ?? (cmd.includes(" run --shell") ? "supervisor" : "");
        }
        if (js && cmd.includes("botkins-harness")) role = "harness";
      }
      return role ? [[role, { pid: id, birth, rss, footprint, cpuNs: cpuUserNs + cpuSystemNs }]] : [];
    }));
    result.samples.push({ phase, ...metrics });
    console.log(phase, JSON.stringify(metrics));
    if (profiles && report) {
      for (const [role, { pid: id }] of Object.entries(metrics)) {
        const report = spawnSync(sample, [String(id), "--regions"], { encoding: "utf8", timeout: 5_000, env: home });
        writeFileSync(join(profiles, role + "-regions.txt"), report.status === 0 ? report.stdout : "unavailable\n");
      }
      for (const [role, { pid: id }] of Object.entries(metrics)) {
        for (const [tool, arg] of [["footprint", "-p"], ["vmmap", "-summary"]]) {
          const proc = spawnSync("/usr/bin/" + tool, [arg, String(id)], {
            encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 5_000, env: home,
          });
          writeFileSync(join(profiles, role + "-" + tool + ".txt"), [proc.stdout, proc.stderr, proc.error].filter(Boolean).join("\n"));
          if (proc.status !== 0) console.warn(tool, role, "unavailable", proc.status);
        }
      }
    }
  }
  const long = { timeout: 120000 };
  await page.waitForFunction(() => !!window.botkins, undefined, long);
  if (!bench) {
    renderer = await rendererPid();
    measure("attach");
  }
  // Only simulate the welcome screen sign-in. Model selection and the turn use the real host.
  await signedInAs(app);
  await skipWelcome(page);
  await page.reload();
  await page.locator(".chathead").waitFor(long);
  if (bench) result.firstScreenMs = performance.now() - started;
  renderer = await rendererPid();
  const capture = desktopSampler(sample, pinned, { pid, renderer, program, user }, started);
  function mark(phase) {
    if (bench) {
      const point = result.desktop[phase] = capture(phase);
      console.log(phase, Math.round(point.atMs), point.processes.map(p => p.role).join(", "));
    }
  }
  mark("screen");
  if (!bench) measure("first screen", true);
  // A second complete snapshot is itself a large allocation on the JS host.
  if (!bench && !switching) {
    const info = await page.evaluate(async () => {
      const api = window.botkins;
      const state = await api.snapshot();
      return { chats: state.chats.length, runs: state.runs.length, max: Math.max(...state.chats.map(c => c.messages.length)) };
    });
    console.log("first screen", result.window = info);
    assert.ok(info.chats >= chats);
    assert.ok(info.runs >= runs);
    if (mode === "full") assert.ok(js ? info.max === messages : info.max <= 60);
  }
  const open = id => app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), id);
  await open(chat);
  const row = (i, id = chat) => page.locator("#message-" + id + "-" + i);
  await expect(row(messages - 1)).toBeAttached(long);
  if (!bench) measure("chat");
  if ((mode === "medium" && !switching && !bench) || profiles) {
    if (profiles && !js) {
      for (const role of ["supervisor", "workspace", "link", "harness"]) assert.ok(result.samples.at(-1)[role], role);
    }
  } else {
    async function readToBeginning(id) {
      await expect.poll(async () => {
        await page.locator(".messages").evaluate(el => { el.scrollTop = 0; });
        return row(0, id).count();
      }, { timeout: 150000, intervals: [160] }).toBe(1);
      await expect(row(0, id)).toContainText("Garden row 0000");
      assert.ok(await page.locator(".messages [data-mid]").count() <= 480);
    }
    if (!bench) {
      await readToBeginning(chat);
      measure("first row");
    }
    if (switching) {
      // Use distinct chats, so a cache that grows with every visited transcript
      // cannot hide behind repeatedly opening the same two pages.
      for (let index = 1; index <= switches; index++) {
        const id = "large-" + index;
        await open(id);
        await expect(row(messages - 1, id)).toBeAttached(long);
        await expect(row(0, "large-" + (index - 1))).toHaveCount(0, long);
        if (index < switches) {
          measure("open " + index);
          await readToBeginning(id);
          measure("first row " + index);
        }
      }
      const switched = performance.now();
      for (const seconds of [0, 10, 30]) {
        await wait(Math.max(0, seconds * 1000 - (performance.now() - switched)));
        measure("switched " + seconds + "s");
      }
      checkSwitches(result.samples, switches);
      assert.deepEqual(errors, []);
    } else {
      if (!bench) await page.getByRole("button", { name: "Scroll to latest message", exact: true }).click(long);
      await page.evaluate(async ({ chat, model, baseUrl }) => {
        const api = window.botkins, provider = "openai-api";
        await api.providerConfigure(provider, { api: "completions", baseUrl,
          models: [{ id: model, contextWindow: 200000, maxOutput: 8192, efforts: ["low", "medium", "high"] }] });
        const list = await api.models();
        if (!list.some(row => row.id === model && row.provider === provider && row.available)) {
          throw Error("Missing model after configuration " + JSON.stringify(list.map(({ provider, id, available }) => ({ provider, id, available }))));
        }
        await api.setModel("global", null, { provider, model });
        globalThis.windowTestStream = [];
        api.subscribeHot(msg => {
          for (const append of msg.appends ?? []) {
            if (append.chat !== chat || append.name !== "streams" || !append.add) continue;
            if (!globalThis.windowTestStream.length) globalThis.firstTextMs = performance.now() - globalThis.windowSentAt;
            globalThis.windowTestStream.push(append.add);
          }
        });
      }, { chat, model: MODEL, baseUrl: model.baseUrl });
      mark("before");
      await page.evaluate(({ chat, prompt }) => {
        globalThis.windowSentAt = performance.now();
        return window.botkins.send(chat, prompt);
      }, { chat, prompt });
      await page.waitForFunction(() => globalThis.windowTestStream.length > 0, undefined, long);
      if (bench) mark("stream");
      else measure("stream");
      await expect(row(messages)).toContainText(prompt, long);
      await expect(row(messages + 1)).toContainText("Garden stream reached the window.", long);
      assert.ok(model.asked.some(call => call.last.includes(prompt)));
      [result.suffixes, result.firstTextMs] = await page.evaluate(() => [globalThis.windowTestStream.length, globalThis.firstTextMs]);
      assert.ok(result.suffixes > 1, "expected multiple incremental stream updates");
      const saved = new DatabaseSync(join(data, "workspace.db"), { readOnly: true });
      try {
        const done = saved.prepare("SELECT count(*) AS n FROM runs WHERE chat_id = ? AND id NOT LIKE 'done-%' AND status = 'Completed'");
        await expect.poll(() => done.get(chat).n, long).toBe(1);
      } finally { saved.close(); }
      assert.deepEqual(errors, []);
      if (bench) {
        mark("after");
        result.requests = model.asked.length;
        // A pre-existing chat has no session. Next may need to summarize its
        // earlier history before the single visible reply. Record both requests.
        result.inputs = model.asked.map(({ last }) => ({
          prompt: last.includes(prompt), history: last.includes("Mulch the roses."), summary: last.includes(summary),
        }));
        console.log("input coverage", JSON.stringify(result.inputs));
        // Allow pending saves or animations to finish. No IPC calls, page reads or sampling
        // of the application in the interval between these two passive kernel reads.
        await wait(rehearsal ? 500 : 10_000);
        mark("idle");
        await wait(rehearsal ? 1000 : idleMs);
        mark("end");
        assert.equal(model.asked.length, result.requests);
        assert.deepEqual(errors, []);
        result.summary = summarizeDesktop(result);
      } else measure("done");
    }
    assert.ok(result.samples.slice(1).every(item => item.page && item.workspace));
  }
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(String(error).slice(0, 500), { requests: model.asked.length });
  throw error;
} finally {
  clearInterval(monitor);
  await app?.close().catch(() => {});
  await model.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
