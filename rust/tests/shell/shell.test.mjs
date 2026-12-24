// The host with the desktop app: the start, the keys, a call, a crash, and the end.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HostProcess } from "../../../desktop/desktop/shell/host-process.mjs";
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
