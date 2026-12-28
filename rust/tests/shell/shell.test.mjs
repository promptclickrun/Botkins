// The host with the desktop app: the start, the keys, a call, a crash, and the end.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { HostProcess } from "../../../desktop/desktop/shell/host-process.mjs";
import { MODEL, startModel } from "../parity/model.mjs";
import { HOST, desk, homeOf, startShell } from "./shell.mjs";

const folder = (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bk-shell-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const status = (root) => JSON.parse(spawnSync(HOST, ["--root", root, "status"], { encoding: "utf8" }).stdout);
/** The process the host last started for a role, by what it wrote of it. */
const pid = (log, role) => Number([...log.replace(/\x1b\[[0-9;]*m/g, "").matchAll(new RegExp("started role=" + role + " pid=(\\d+)", "g"))].at(-1)?.[1]) || undefined;

test("the app's keys guard the data, and the same data opens again with them", { timeout: 120000 }, async (t) => {
  const root = folder(t);
  const sides = desk();
  const host = await startShell({ root, sides });
  t.after(() => host.child.kill("SIGKILL"));
  const { peer } = await host.attach();
  const info = await host.call(peer, "appInfo");
  assert.equal(info.electron, "42");
  const wraps = sides.asked.filter(([method]) => method === "shell.wrap").length;
  assert.ok(wraps > 0, "the keys were wrapped by the app");
  const link = readFileSync(join(root, "data/link/link.json"), "utf8");
  assert.ok(link.includes("wrapped:"), "the link's key is wrapped by the app");
  await peer.request("shell.quit");
  assert.deepEqual(await host.ended, { code: 0, signal: null });

  const again = await startShell({ root, sides: desk() });
  t.after(() => again.child.kill("SIGKILL"));
  const second = await again.attach();
  const phone = await again.call(second.peer, "phoneLink");
  assert.notEqual(phone.locked, true, "the link's key was opened");
  again.child.stdin.end();
  assert.equal((await again.ended).code, 0, "the host ends with the app");
});

test("the window sees thinking and reply text grow, then reopens the completed reply", { timeout: 120000 }, async (t) => {
  const root = folder(t);
  const words = (word) => Array.from({ length: 48 }, (_, i) => word + i).join(" ");
  const thinking = words("thinking"), text = words("answer");
  const model = await startModel((prompt) => /Reply with the title/.test(prompt) ? "A title" : { thinking, text, pace: 40 });
  t.after(() => model.close());
  const open = async () => {
    const host = await startShell({ root, env: {
      BOTKINS_PROVIDERS: "openai-api,botkins", BOTKINS_SIGNED_OUT: "1", BOTKINS_FOLDERS_HOME: homeOf(root).HOME,
      HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost",
    } });
    t.after(() => host.child.kill("SIGKILL"));
    const { peer } = await host.attach();
    return {
      call: (...args) => host.call(peer, ...args),
      quit: async () => {
        await peer.request("shell.quit");
        assert.deepEqual(await host.ended, { code: 0, signal: null });
      },
    };
  };
  const app = await open();
  await app.call("setPreferences", { aiSharing: "allow", onboarded: true });
  await app.call("providerConfigure", "openai-api", { baseUrl: model.baseUrl, api: "completions", models: [{ id: MODEL, contextWindow: 200000, maxOutput: 8192 }] });
  await app.call("setModel", "global", null, { provider: "openai-api", model: MODEL });
  await app.call("addBot", { name: "Ada", role: "Helper", instructions: "Be brief.", color: "blue" });
  const { bots, chats } = await app.call("snapshot");
  const bot = bots.find((one) => one.name === "Ada").id;
  const made = chats.find((one) => one.botId === bot) ?? await app.call("createChat", bot);
  const chat = made?.id ?? made;
  await app.call("viewing", chat);
  await app.call("send", chat, "Are you still there?");
  const seen = { thinking: new Set(), streams: new Set() };
  const run = (state) => state.runs.find((one) => one.chatId === chat && one.title === "Are you still there?");
  const answer = (state) => state.chats.find((one) => one.id === chat).messages.filter((m) => m.role === "assistant" && !m.interim).map((m) => m.text);
  for (const end = Date.now() + 45000; ; await sleep(50)) {
    const state = await app.call("snapshot");
    const current = run(state);
    if (current && current.status !== "Working") {
      assert.equal(current.status, "Completed", current.detail);
      assert.deepEqual(answer(state), [text]);
      break;
    }
    assert.ok(Date.now() < end, "the reply never ended");
    for (const [kind, full] of [["thinking", thinking], ["streams", text]]) {
      const part = state[kind]?.[chat];
      if (part && part !== full) {
        assert.equal(typeof part, "string");
        assert.ok(full.startsWith(part), kind + " is a prefix of the model's text");
        seen[kind].add(part);
      }
    }
  }
  for (const [kind, parts] of Object.entries(seen)) assert.ok(parts.size >= 4, kind + " had " + parts.size + " distinct partial values");
  await app.quit();
  const again = await open();
  await again.call("viewing", chat);
  const restored = await again.call("snapshot");
  assert.equal(run(restored).status, "Completed");
  assert.deepEqual(answer(restored), [text]);
  await again.quit();
});

test("a workspace that crashed comes back for the same app", { timeout: 120000 }, async (t) => {
  const root = folder(t);
  const host = await startShell({ root });
  t.after(() => host.child.kill("SIGKILL"));
  const { peer } = await host.attach();
  await host.call(peer, "addBot", { name: "Ada", role: "Answers", instructions: "Answer.", color: "blue" });
  await new Promise((done) => setTimeout(done, 800));
  const before = pid(host.log(), "workspace");
  process.kill(before, "SIGKILL");
  await peer.ended;
  const { peer: next } = await host.attach();
  assert.notEqual(pid(host.log(), "workspace"), before);
  assert.equal(status(root).bots, 1);
  await next.request("shell.quit");
  await host.ended;
});

test("the window is answered again after the app's key store took its time over a new key", { timeout: 120000 }, async (t) => {
  const root = folder(t);
  const first = await startShell({ root });
  t.after(() => first.child.kill("SIGKILL"));
  await (await first.attach()).peer.request("shell.quit");
  await first.ended;
  // As 0.18.2 leaves it when phones don't use the relay: the first start of this host makes the relay's key.
  const file = join(root, "data/link/link.json");
  const { relay, ...rest } = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(relay, "the relay's key is in the file");
  writeFileSync(file, JSON.stringify(rest));

  const sides = desk();
  const { request } = sides;
  let wrapped = 0;
  sides.request = async (method, params) => {
    if (method === "shell.wrap") {
      wrapped++;
      await new Promise((done) => setTimeout(done, 400));
    }
    return request(method, params);
  };
  // One thread for the workspace's work: whoever waits for what the asker holds takes it. With four it takes four who wait.
  const host = await startShell({ root, sides, env: { BOTKINS_THREADS: "1" } });
  // One that is stuck doesn't notice that its host ended either.
  t.after(() => [host.child.pid, pid(host.log(), "workspace")].forEach((one) => { try { process.kill(one, "SIGKILL"); } catch { /* It ended. */ } }));
  const { peer } = await host.attach();
  const until = Date.now() + 2500;
  const using = ["installedFaces", "providers", "snapshot", "models"].map(async (name) => {
    while (Date.now() < until) await host.call(peer, name);
  });
  const answered = await Promise.race([Promise.all(using).then(() => true), new Promise((done) => setTimeout(done, 20000, false))]);
  assert.ok(wrapped > 0, "a key was wrapped while the window was used");
  assert.ok(answered, "the workspace never answered the window again");
  await peer.request("shell.quit");
  await host.ended;
});

test("an app without a key store has its keys in files, as in development", { timeout: 60000 }, async (t) => {
  const root = folder(t);
  const sides = desk({ guarded: false });
  const host = await startShell({ root, sides });
  t.after(() => host.child.kill("SIGKILL"));
  const { peer } = await host.attach();
  await host.call(peer, "phoneLink");
  assert.equal(sides.asked.filter(([method]) => /wrap/.test(method)).length, 0);
  await peer.request("shell.quit");
  await host.ended;
});

test("the app's own start of the host attaches, comes back after a crash and quits", { timeout: 120000 }, async (t) => {
  const root = folder(t);
  const logDir = join(root, "logs-of-the-app");
  const sides = desk();
  const problems = [];
  let attached = 0;
  let detached = 0;
  const host = new HostProcess({
    program: HOST,
    root,
    trial: true,
    version: "0.0.1",
    logDir,
    handlers: { request: sides.request, event: sides.event },
    attach: () => sides.attach,
    onAttached: () => attached++,
    onDetached: () => detached++,
    onProblem: (problem) => problems.push(problem),
    env: { ...process.env, ...homeOf(root), BOTKINS_LINK_BIND: "127.0.0.1", BOTKINS_LOG: "info" },
  });
  t.after(() => host.child?.kill("SIGKILL"));
  const call = (name, ...args) => host.peer.request("window.call", { from: "main", name, args });
  assert.ok(await host.start(), "it attached");
  await call("addBot", { name: "Ada", role: "Answers", instructions: "Answer.", color: "blue" });
  assert.equal((await call("appInfo")).electron, "42");
  await new Promise((done) => setTimeout(done, 800));
  const log = () => readFileSync(join(logDir, "host.log"), "utf8");
  const before = pid(log(), "workspace");
  const first = host.peer;
  process.kill(before, "SIGKILL");
  await first.closed;
  for (const end = Date.now() + 30000; !(attached === 2 && host.attached); await new Promise((done) => setTimeout(done, 50))) assert.ok(Date.now() < end, "it didn't come back: " + log().slice(-2000));
  assert.notEqual(pid(log(), "workspace"), before);
  assert.equal(detached, 1);
  assert.equal(status(root).bots, 1);
  await host.stop();
  assert.deepEqual(await host.exited, { code: 0, signal: null });
  assert.deepEqual(problems, []);
});
