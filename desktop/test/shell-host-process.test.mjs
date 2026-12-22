// Starting, attaching, reconnecting and ending the host (desktop/shell/host-process.mjs), with a fake host
// in Node (test/fixtures/fake-host.mjs) that speaks the contract of rust/crates/bk-proto/src/shell.rs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HostProcess, hostArgs, hostBinary, openLog } from "../desktop/shell/host-process.mjs";
import { ShellState } from "../desktop/shell/state.mjs";

const FAKE = fileURLToPath(new URL("./fixtures/fake-host.mjs", import.meta.url));
const later = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, what, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await later(20);
  }
  assert.fail("Timed out: " + what);
};

// A shell with the fakes the host asks for. Returns what a test looks at.
function shell(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bk-shell-"));
  const state = new ShellState();
  const log = { attached: [], detached: 0, problems: [], events: [], requests: [], wrapped: [] };
  const handlers = {
    async request(method, params) {
      log.requests.push(method);
      if (method === "shell.wrap") return { data: Buffer.from(params.text).toString("base64") };
      if (method === "shell.unwrap") return { text: Buffer.from(params.data, "base64").toString() };
      if (method === "shell.state") return state.apply(params) && true;
      throw new Error("not handled: " + method);
    },
    async event(method, params) {
      log.events.push([method, params]);
    },
  };
  const host = new HostProcess({
    program: process.execPath,
    prefix: [FAKE],
    root: join(dir, "root"),
    trial: true,
    version: "1.2.3",
    logDir: join(dir, "logs"),
    handlers,
    attach: () => ({ version: "1.2.3", visible: true }),
    onAttached: (info) => log.attached.push(info),
    onDetached: () => (log.detached += 1),
    onProblem: (problem) => log.problems.push(problem),
    patienceMs: 30_000,
    quitMs: 2000,
    inputMs: 1500,
    signalMs: 1000,
    ...options,
  });
  return { dir, host, state, log, root: join(dir, "root"), notes: () => (existsSync(join(dir, "root", "fake-host-notes.jsonl")) ? readFileSync(join(dir, "root", "fake-host-notes.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []), done: async () => {
      await host.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const callHost = (peer, name, ...args) => peer.request("window.call", { from: "main", name, args });

test("the command line is the root, run, the shell flag and --trial or --live", () => {
  assert.deepEqual(hostArgs({ root: "/r", trial: true }), ["--root", "/r", "run", "--shell", "--trial"]);
  assert.deepEqual(hostArgs({ root: "/r", trial: false }), ["--root", "/r", "run", "--shell", "--live"]);
});

test("the host program is looked for in the order: named, packaged, release, debug", () => {
  const present = (...paths) => (path) => paths.includes(path);
  const repo = "/repo/";
  const base = { repo, resourcesPath: "/app/resources", env: {} };
  const exe = process.platform === "win32" ? ".exe" : "";
  assert.equal(hostBinary({ ...base, env: { BOTKINS_HOST_BIN: "/mine" }, exists: present("/mine", "/app/resources/host/botkins-host" + exe) }), "/mine");
  assert.equal(hostBinary({ ...base, env: { BOTKINS_HOST_BIN: "/gone" }, exists: present("/app/resources/host/botkins-host" + exe) }), null);
  assert.equal(hostBinary({ ...base, exists: present(join("/app/resources", "host", "botkins-host" + exe), join(repo, "rust/target/release/botkins-host" + exe)) }), join("/app/resources", "host", "botkins-host" + exe));
  assert.equal(hostBinary({ ...base, exists: present(join(repo, "rust/target/debug/botkins-host" + exe)) }), join(repo, "rust/target/debug/botkins-host" + exe));
  assert.equal(hostBinary({ ...base, exists: present() }), null);
});

test("a whole start: the line, hello, attach, the host's state, a call, and a quit", async (t) => {
  const s = shell();
  t.after(s.done);
  const first = await s.host.start();
  assert.ok(first, "attached");
  assert.equal(first.hello.protocol, 1);
  assert.equal(first.hello.version, "0.0.0-fake");
  assert.equal(first.facts.version, "0.0.0-fake");
  assert.equal(s.host.attached, true);
  assert.equal(s.log.attached.length, 1);
  // The workspace asked the key store while it attached.
  assert.deepEqual(s.log.requests.slice(0, 2), ["shell.wrap", "shell.unwrap"]);
  const attach = s.notes().find((note) => note.attach).attach;
  assert.equal(attach.version, "1.2.3");
  // The command line the host got.
  const started = s.notes().find((note) => note.started).started;
  assert.deepEqual(started.args.slice(0, 4), ["--root", s.root, "run", "--shell"]);
  assert.equal(started.args[4], "--trial");

  // A page's call goes on, and comes back.
  assert.deepEqual(await callHost(first.peer, "send", "hello"), { from: "main", name: "send", args: ["hello"] });
  await assert.rejects(callHost(first.peer, "refuse"), (error) => error.code === "REFUSED" && error.message === "Not on this computer.");

  // The host's state arrives as patches, in order with its events.
  await callHost(first.peer, "fake.state", { seq: 1, base: 0, set: { a: 1 } });
  await callHost(first.peer, "fake.state", { seq: 2, base: 1, set: { a: 2 } });
  assert.equal(s.state.seq, 2);
  await assert.rejects(callHost(first.peer, "fake.state", { seq: 9, base: 5, set: {} }), (error) => error.code === "BASE");
  assert.equal(s.state.seq, 2);
  await callHost(first.peer, "fake.hot", { n: 1 });
  await callHost(first.peer, "window.whole");
  await until(() => s.log.events.length > 0, "the hot event");
  assert.deepEqual(s.log.events[0], ["shell.hot", { n: 1 }]);

  // Bytes from the host.
  const part = await first.peer.request("window.filePart", { offset: 2, length: 4 }, { withBytes: true });
  assert.equal(Buffer.from(part.bytes).toString(), "2345");

  await s.host.stop();
  const notes = s.notes();
  assert.ok(notes.some((note) => note.quit), "told to quit");
  assert.ok(notes.some((note) => note.inputClosed && note.saved), "its input closed after it saved");
  assert.equal(s.host.attached, false);
});

test("the log has the host's own lines and no secret", async (t) => {
  const s = shell();
  t.after(s.done);
  await s.host.start();
  await s.host.stop();
  const text = readFileSync(join(s.dir, "logs", "host.log"), "utf8");
  assert.match(text, /started the host/);
  assert.doesNotMatch(text, /0123456789abcdef/);
});

test("when the connection is dropped and the host stays, the shell connects and attaches again", async (t) => {
  const s = shell();
  t.after(s.done);
  const first = await s.host.start();
  const pending = callHost(first.peer, "slow");
  await later(30);
  void callHost(first.peer, "fake.drop").catch(() => {});
  await assert.rejects(pending, (error) => error.code === "DISCONNECTED" && /restarted while this was under way/.test(error.message));
  await until(() => s.log.attached.length === 2, "the second attach");
  assert.equal(s.log.detached, 1);
  assert.notEqual(s.log.attached[1].peer, first.peer);
  assert.equal(s.host.attached, true);
  assert.deepEqual(await callHost(s.log.attached[1].peer, "send"), { from: "main", name: "send", args: [] });
  // It is the same process: it was started once.
  assert.equal(s.notes().filter((note) => note.started).length, 1);
  await s.host.stop();
});

test("a call that waits long has the host look at the workspace", { skip: process.platform === "win32" && "it has no such signal" }, async (t) => {
  const s = shell({ slowMs: 300 });
  t.after(s.done);
  const first = await s.host.start();
  const looks = () => s.notes().filter((note) => note.look).length;
  assert.deepEqual(await callHost(first.peer, "send"), { from: "main", name: "send", args: [] });
  await later(500);
  assert.equal(looks(), 0, "nobody waits");
  const pending = callHost(first.peer, "slow");
  await until(() => looks() === 1, "a look");
  await later(500);
  assert.equal(looks(), 1, "once for one call");
  // The host found the workspace stuck and started it again.
  void callHost(first.peer, "fake.drop").catch(() => {});
  await assert.rejects(pending, (error) => error.code === "DISCONNECTED");
  await until(() => s.log.attached.length === 2, "the second attach");
  void callHost(s.host.peer, "slow").catch(() => {});
  await until(() => looks() === 2, "a look at the new one too");
  await s.host.stop();
});

test("a call while the connection is down is refused at once, not queued", async (t) => {
  const s = shell();
  t.after(s.done);
  const first = await s.host.start();
  first.peer.close();
  await assert.rejects(callHost(first.peer, "send"), (error) => error.message === "Botkins is starting up. Try again in a moment.");
  await s.host.stop();
});

test("a page's call waits for a workspace that is started again, and not for ever", async (t) => {
  const s = shell();
  t.after(s.done);
  const first = await s.host.start();
  assert.equal(await s.host.attachedWithin(0), true, "nothing to wait for");
  void callHost(first.peer, "fake.drop").catch(() => {});
  await until(() => !s.host.attached, "the drop");
  assert.equal(await s.host.attachedWithin(5000), true, "it is there again");
  assert.deepEqual(await callHost(s.host.peer, "send"), { from: "main", name: "send", args: [] });

  s.host.peer.close();
  assert.equal(await s.host.attachedWithin(0), false, "no longer than it is asked to");
  const waits = s.host.attachedWithin(60_000);
  await s.host.stop();
  assert.equal(await waits, false, "the end of the app ends the wait");
  assert.equal(await s.host.attachedWithin(60_000), false, "and nobody waits after it");
});

test("a host that crashes is started again", async (t) => {
  const s = shell();
  t.after(s.done);
  const first = await s.host.start();
  void callHost(first.peer, "fake.crash").catch(() => {});
  await until(() => s.log.attached.length === 2, "the host started again and attached", 15000);
  assert.equal(s.notes().filter((note) => note.started).length, 2);
  assert.equal(s.log.problems.length, 0, "no word for one crash");
  await s.host.stop();
});

test("a host that keeps ending is given up on, in words a person can use", async (t) => {
  const s = shell({ program: process.execPath, prefix: ["-e", "process.exit(1)"], failureWindowMs: 60_000, startMs: 5000 });
  t.after(s.done);
  assert.equal(await s.host.start(), null);
  await until(() => s.log.problems.length > 0, "a problem");
  const [problem] = s.log.problems;
  assert.equal(problem.kind, "failing");
  assert.equal(problem.fatal, true);
  assert.match(problem.text, /keeps stopping/);
  assert.ok(problem.log.endsWith("host.log"));
});

test("a missing program is said so", async (t) => {
  const s = shell({ program: null });
  t.after(s.done);
  assert.equal(await s.host.start(), null);
  assert.equal(s.log.problems[0].kind, "missing");
  assert.equal(s.log.problems[0].fatal, true);
  assert.match(s.log.problems[0].text, /missing/);
});

test("a program that cannot be run is said so", async (t) => {
  const s = shell({ program: join(tmpdir(), "no-such-botkins-host") });
  t.after(s.done);
  assert.equal(await s.host.start(), null);
  assert.equal(s.log.problems[0].kind, "missing");
});

test("a host that speaks another protocol is refused and ended", async (t) => {
  const s = shell({ env: { ...process.env, FAKE_HOST_PROTOCOL: "2" } });
  t.after(s.done);
  assert.equal(await s.host.start(), null);
  assert.equal(s.log.problems[0].kind, "mismatch");
  assert.equal(s.log.problems[0].fatal, true);
  assert.equal(s.log.attached.length, 0);
  await s.host.stop();
});

test("a host that ignores its input closing is ended by a signal, and one that ignores that too by a kill", async (t) => {
  const s = shell({ env: { ...process.env, FAKE_HOST_STUBBORN: "1" }, inputMs: 200, signalMs: 300 });
  t.after(s.done);
  await s.host.start();
  const child = s.host.child;
  await s.host.stop();
  assert.equal(s.host.hasEnded, true);
  assert.ok(child.signalCode === "SIGTERM" || child.signalCode === "SIGKILL", String(child.signalCode));
  assert.ok(s.notes().some((note) => note.signal === "SIGTERM"));
});

test("stop before the host is up ends it too", async (t) => {
  const s = shell();
  t.after(s.done);
  const starting = s.host.start();
  await s.host.stop();
  await starting;
  assert.equal(s.host.hasEnded ?? true, true);
  assert.equal(s.host.attached, false);
});

test("the host's own environment does not carry ELECTRON_RUN_AS_NODE", async (t) => {
  let seen;
  const s = shell({
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    spawn: (program, args, options) => {
      seen = options.env;
      return spawn(program, args, options);
    },
  });
  t.after(s.done);
  await s.host.start();
  assert.equal("ELECTRON_RUN_AS_NODE" in seen, false);
  await s.host.stop();
});

test("a log that grew large is moved aside", () => {
  const dir = mkdtempSync(join(tmpdir(), "bk-log-"));
  try {
    const first = openLog(dir, "x.log", { limit: 10 });
    first.write("0123456789ABCDEF\n");
    first.end();
    return new Promise((resolve) =>
      setTimeout(() => {
        const second = openLog(dir, "x.log", { limit: 10 });
        second.write("new\n");
        second.end();
        setTimeout(() => {
          assert.equal(readFileSync(join(dir, "x.log.1"), "utf8"), "0123456789ABCDEF\n");
          assert.equal(readFileSync(join(dir, "x.log"), "utf8"), "new\n");
          rmSync(dir, { recursive: true, force: true });
          resolve();
        }, 50);
      }, 50),
    );
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
});
