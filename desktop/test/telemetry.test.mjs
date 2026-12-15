// Usage and diagnostics on the computer (desktop/telemetry.mjs), `botkins telemetry` / `botkins ids`, and feedback's
// diagnostics checkbox through the CLI. Every event the computer can build is checked against the Worker's own validator.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { BATCH_SIZE, errorCode, harnessName, lockedOff, MAX_QUEUE, Telemetry } from "../desktop/telemetry.mjs";
import { validateBatch } from "../../telemetry/src/validate.ts";
import { main } from "../cli/main.mjs";
import { SETTINGS, validate } from "../desktop/terminal/config.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bk-tel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
function make(t, change = {}) {
  const sent = [];
  const telemetry = new Telemetry({
    dataDir: change.dataDir ?? tempDir(t),
    source: "desktop",
    version: "0.17.50",
    env: change.env ?? {},
    config: change.config,
    trial: change.trial ?? false,
    fetch: async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return { status: change.status ?? 202, ok: (change.status ?? 202) < 300, body: null };
    },
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
  });
  return { telemetry, sent };
}

test("ids are random v4 UUIDs, kept across starts, readable by this user only", (t) => {
  const dir = tempDir(t);
  const { telemetry } = make(t, { dataDir: dir });
  const ids = telemetry.ids();
  assert.match(ids.objectId, UUID);
  assert.match(ids.deviceId, UUID);
  assert.notEqual(ids.objectId, ids.deviceId);
  assert.deepEqual(make(t, { dataDir: dir }).telemetry.ids(), ids);
  if (process.platform !== "win32") assert.equal(statSync(join(dir, "telemetry.json")).mode & 0o077, 0);
  assert.notDeepEqual(make(t).telemetry.ids(), ids);
});

test("a damaged file gets fresh ids and stays on", (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "telemetry.json"), "{ not json");
  const { telemetry } = make(t, { dataDir: dir });
  assert.match(telemetry.ids().objectId, UUID);
  assert.equal(telemetry.status().enabled, true);
});

test("on by default; every event it builds passes the Worker's contract", async (t) => {
  const { telemetry, sent } = make(t);
  telemetry.record("app.opened", { coldStart: true });
  telemetry.feature("chat_sent");
  telemetry.error(Object.assign(new Error("Disk full at /Users/alice/file.txt"), { code: "ENOSPC" }), "save");
  telemetry.turn({ sessionProvider: "claude" }, { time: 1_000, finished: 4_000, firstTokenMs: 900, status: "Completed", steps: [{ name: "bash", status: "Done" }, { name: "read", status: "Failed" }, { name: "Botkins", status: "Done" }], model: { harness: "claude" } });
  telemetry.turn({}, { time: 1_000, finished: 2_000, status: "Needs you", model: { harness: "my-private-harness" } });
  telemetry.record("hang", { kind: "event_loop", durationMs: 2500 });
  await telemetry.flush();
  assert.equal(sent.length, 1);
  const body = sent[0].body;
  assert.equal(body.source, "desktop");
  assert.equal(body.object, telemetry.ids().objectId);
  assert.equal(body.device, telemetry.ids().deviceId);
  const checked = validateBatch(body, Date.now());
  assert.ok(checked.ok);
  assert.equal(checked.batch.dropped, 0, JSON.stringify(body.events));
  assert.equal(checked.batch.events.length, 6);
  const text = JSON.stringify(body);
  assert.ok(!text.includes("/Users") && !text.includes("Disk full") && !text.includes("my-private-harness"));
  const turn = body.events.find((event) => event.name === "turn.completed");
  assert.deepEqual(turn.p, { durationMs: 3000, firstTokenMs: 900, toolCalls: 2, toolFailures: 1, outcome: "ok", harness: "claude", kind: "chat" });
});

test("turn telemetry accepts both canonical engine names and normalizes historical ones", async (t) => {
  const { telemetry, sent } = make(t);
  for (const harness of ["next", "standard", "botkins", "legacy", "pi"]) {
    telemetry.turn({}, { time: 1000, finished: 2000, status: "Completed", model: { harness } });
  }
  await telemetry.flush();
  const checked = validateBatch(sent[0].body, Date.now());
  assert.ok(checked.ok);
  assert.equal(checked.batch.dropped, 0);
  assert.deepEqual(sent[0].body.events.map(e => e.p.harness), ["botkins", "legacy", "botkins", "legacy", "pi"]);
});

test("off stops at once, drops what waits, and stays off across a restart", async (t) => {
  const dir = tempDir(t);
  const { telemetry, sent } = make(t, { dataDir: dir });
  telemetry.record("app.opened", { coldStart: true });
  telemetry.setEnabled(false);
  telemetry.record("app.opened", { coldStart: false });
  await telemetry.flush();
  assert.equal(sent.length, 0);
  assert.equal(telemetry.queue.length, 0);
  const again = make(t, { dataDir: dir });
  assert.equal(again.telemetry.status().enabled, false);
  again.telemetry.record("app.opened", {});
  await again.telemetry.flush();
  assert.equal(again.sent.length, 0);
});

test("DO_NOT_TRACK, BOTKINS_TELEMETRY=0 and the config lock it off; a phone can't turn it back on", (t) => {
  assert.equal(lockedOff({ DO_NOT_TRACK: "1" }), "DO_NOT_TRACK");
  assert.equal(lockedOff({ BOTKINS_TELEMETRY: "0" }), "BOTKINS_TELEMETRY");
  assert.equal(lockedOff({ BOTKINS_TELEMETRY: "off" }), "BOTKINS_TELEMETRY");
  assert.equal(lockedOff({}, { telemetry: { enabled: false } }), "config");
  assert.equal(lockedOff({ DO_NOT_TRACK: "0" }), null);
  const locked = make(t, { env: { DO_NOT_TRACK: "1" } }).telemetry;
  assert.equal(locked.setEnabled(true).enabled, false);
  assert.equal(locked.status().locked, "DO_NOT_TRACK");
  const config = make(t, { config: () => ({ telemetry: { enabled: false } }) }).telemetry;
  assert.equal(config.status().enabled, false);
  config.record("app.opened", {});
  assert.equal(config.queue.length, 0);
  // Turned off here: a phone may not turn it back on. Turned off by a phone: a phone may.
  const here = make(t).telemetry;
  here.setEnabled(false);
  assert.equal(here.setEnabled(true, { by: "phone" }).enabled, false);
  assert.equal(here.setEnabled(true).enabled, true);
  here.setEnabled(false, { by: "phone" });
  assert.equal(here.setEnabled(true, { by: "phone" }).enabled, true);
  // Phone off -> explicit local off -> phone on must stay off.
  here.setEnabled(false, { by: "phone" });
  here.setEnabled(false);
  assert.equal(here.setEnabled(true, { by: "phone" }).enabled, false);
  assert.equal(SETTINGS["telemetry.enabled"].default, true);
  assert.deepEqual(validate({ telemetry: { enabled: false } }).problems, []);
});

test("a trial run never sends", async (t) => {
  const { telemetry, sent } = make(t, { trial: true });
  telemetry.record("app.opened", {});
  await telemetry.flush();
  assert.equal(sent.length, 0);
  assert.equal(telemetry.status().trial, true);
});

test("the queue is bounded, failures back off and keep events, malformed answers drop them", async (t) => {
  const { telemetry } = make(t);
  for (let i = 0; i < MAX_QUEUE + 40; i++) telemetry.queue.push({ name: "app.opened", t: Date.now(), p: {} });
  telemetry.record("app.opened", {});
  assert.ok(telemetry.queue.length <= MAX_QUEUE);
  const failing = make(t, { status: 503 });
  failing.telemetry.record("app.opened", {});
  await failing.telemetry.flush();
  assert.equal(failing.telemetry.queue.length, 1);
  assert.ok(failing.telemetry.backoff > 0);
  const refused = make(t, { status: 400 });
  refused.telemetry.record("app.opened", {});
  await refused.telemetry.flush();
  assert.equal(refused.telemetry.queue.length, 0);
  const offline = new Telemetry({ dataDir: tempDir(t), source: "host", env: {}, fetch: async () => { throw new Error("offline"); }, timers: { setTimeout: () => ({}), clearTimeout() {} } });
  offline.record("app.opened", {});
  await offline.flush();
  assert.equal(offline.queue.length, 1);
  assert.ok(BATCH_SIZE <= 50);
});

test("codes, never messages; harnesses, never custom names", () => {
  assert.equal(errorCode(Object.assign(new Error("secret text"), { code: "ECONNRESET" })), "econnreset");
  assert.equal(errorCode(Object.assign(new Error("leak"), { code: "CUSTOM_PRIVATE_ID_123" })), "unknown");
  assert.equal(errorCode(new TypeError("at /home/alice")), "typeerror");
  assert.equal(errorCode("a string"), "unknown");
  assert.equal(harnessName("copilot"), "copilot");
  assert.equal(harnessName("acp-gemini"), "acp");
  assert.equal(harnessName("custom-thing"), "custom");
  assert.equal(harnessName(undefined), undefined);
});

/** Runs the command line with a service that isn't running, on this data folder. */
async function cli(argv, root, env = {}) {
  let out = "";
  let err = "";
  const stream = (write) => new Writable({ write(chunk, _e, done) { write(String(chunk)); done(); } });
  const exit = await main([...argv, "--data-dir", root], {
    stdout: stream((s) => (out += s)),
    stderr: stream((s) => (err += s)),
    env: { ...env, HOME: root },
    client: { running: async () => false, call: async () => { throw new Error("not running"); } },
  });
  return { exit, out, err };
}

test("`botkins ids --json` and `botkins telemetry off|on|status` work with no service running", async (t) => {
  const root = tempDir(t);
  const ids = await cli(["ids", "--json"], root);
  assert.equal(ids.exit, 0, ids.err);
  const value = JSON.parse(ids.out);
  assert.match(value.objectId, UUID);
  assert.match(value.devices[0].deviceId, UUID);
  assert.equal(value.devices[0].current, true);
  const human = await cli(["ids"], root);
  assert.match(human.out, new RegExp("Object ID: " + value.objectId));
  const off = await cli(["telemetry", "off", "--json"], root);
  assert.equal(JSON.parse(off.out).enabled, false);
  const saved = JSON.parse(readFileSync(join(root, "data", "telemetry.json"), "utf8"));
  assert.equal(saved.enabled, false);
  assert.equal(saved.objectId, value.objectId);
  const on = await cli(["telemetry", "on", "--json"], root);
  assert.equal(JSON.parse(on.out).enabled, true);
  const dnt = await cli(["telemetry", "on"], root, { DO_NOT_TRACK: "1" });
  assert.match(dnt.out, /stays off: DO_NOT_TRACK/);
  const status = await cli(["telemetry", "status"], root);
  assert.match(status.out, /Usage and diagnostics: on/);
});

test("`botkins feedback` sends diagnostics by default and --no-diagnostics leaves them out", async (t) => {
  const root = tempDir(t);
  const calls = [];
  const run = async (argv) => {
    let out = "";
    const exit = await main([...argv, "--data-dir", root], {
      stdout: new Writable({ write(c, _e, done) { out += c; done(); } }),
      stderr: new Writable({ write(_c, _e, done) { done(); } }),
      env: { HOME: root },
      client: { running: async () => true, call: async (method, ...args) => (calls.push([method, ...args]), { number: 7, url: "https://github.com/x/y/issues/7" }) },
    });
    return { exit, out };
  };
  assert.equal((await run(["feedback", "Chat jumps", "--text", "It jumps to the top."])).exit, 0);
  assert.equal(calls[0][1].diagnostics, true);
  assert.equal((await run(["feedback", "Chat jumps", "--text", "It jumps to the top.", "--no-diagnostics"])).exit, 0);
  assert.equal(calls[1][1].diagnostics, false);
});

test("a Link call can't re-enable a computer turned off here, with or without by: here", async (t) => {
  const { remoteArgs } = await import("../desktop/link/methods.mjs");
  const { telemetry } = make(t);
  telemetry.setEnabled(false);
  for (const args of [[true], [true, { by: "here" }], [true, {}]]) {
    const [on, options] = remoteArgs("setTelemetry", args);
    assert.equal(telemetry.setEnabled(on, options).enabled, false, JSON.stringify(args));
  }
  // A phone's own off can still be undone by a phone.
  const phone = make(t).telemetry;
  phone.setEnabled(...remoteArgs("setTelemetry", [false]));
  assert.equal(phone.setEnabled(...remoteArgs("setTelemetry", [true])).enabled, true);
});

test("the desktop's About reads and sets this install's own switch, whichever computer is on view", async () => {
  const { HERE } = await import("../desktop/remotehosts.mjs");
  assert.ok(HERE.has("telemetryStatus") && HERE.has("setTelemetry") && HERE.has("appInfo"));
});

test("a live config change to telemetry.enabled false drops what waits and stops the timer", (t) => {
  let config = {};
  const timers = [];
  const cleared = [];
  const telemetry = new Telemetry({ dataDir: tempDir(t), source: "host", env: {}, config: () => config, fetch: async () => ({ status: 202 }), timers: { setTimeout: (fn) => { const id = { unref() {} }; timers.push(id); return id; }, clearTimeout: (id) => cleared.push(id) } });
  telemetry.record("app.opened", {});
  assert.equal(telemetry.queue.length, 1);
  assert.equal(timers.length, 1);
  config = { telemetry: { enabled: false } };
  telemetry.recheck();
  assert.equal(telemetry.queue.length, 0);
  assert.deepEqual(cleared, [timers[0]]);
  assert.equal(telemetry.timer, null);
});

test("close sends session.ended with a clamped duration and never waits past its cap", async (t) => {
  let now = 10_000;
  const sent = [];
  const quick = new Telemetry({ dataDir: tempDir(t), source: "host", env: {}, now: () => now, fetch: async (_u, init) => (sent.push(JSON.parse(init.body)), { status: 202 }), timers: { setTimeout: () => ({}), clearTimeout() {} } });
  now = 5_000; // the clock stepped back
  await quick.close();
  const ended = sent[0].events.find((event) => event.name === "session.ended");
  assert.equal(ended.p.durationMs, 0);
  const hung = new Telemetry({ dataDir: tempDir(t), source: "host", env: {}, fetch: () => new Promise(() => {}), timers: { setTimeout: () => ({}), clearTimeout() {} } });
  const started = Date.now();
  await hung.close(100);
  assert.ok(Date.now() - started < 1000);
});

test("a gadget can't read the computer's ids or flip its switch; an owner phone or computer can", async () => {
  const { authorize } = await import("../desktop/link/team.mjs");
  const team = { roles: [], groups: [], members: [] };
  for (const name of ["telemetryStatus", "setTelemetry"]) {
    assert.match(authorize({ kind: "owner" }, team, name, [], { gadget: true }), /phone or computer/, name);
    assert.equal(authorize({ kind: "owner" }, team, name, []), "", name);
  }
});

/** A Telemetry whose requests the test answers by hand. */
function held(t, config = () => undefined) {
  const requests = [];
  const telemetry = new Telemetry({
    dataDir: tempDir(t),
    source: "host",
    env: {},
    config,
    fetch: (_url, init) => new Promise((resolve, reject) => requests.push({ events: JSON.parse(init.body).events, answer: (status) => resolve({ status, ok: status < 300, body: null }), fail: () => reject(new Error("offline")) })),
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
  });
  return { telemetry, requests };
}

test("a batch that fails after off-then-on never comes back, and new events still send", async (t) => {
  for (const failure of ["status", "throw"]) {
    const { telemetry, requests } = held(t);
    telemetry.record("app.opened", { coldStart: true });
    const inFlight = telemetry.flush();
    assert.equal(requests.length, 1);
    telemetry.setEnabled(false);
    telemetry.setEnabled(true); // queues telemetry.toggled
    telemetry.record("host.started");
    failure === "status" ? requests[0].answer(503) : requests[0].fail();
    await inFlight;
    assert.deepEqual(telemetry.queue.map((e) => e.name), ["telemetry.toggled", "host.started"]);
    const next = telemetry.flush();
    requests[1].answer(202);
    await next;
    assert.deepEqual(requests[1].events.map((e) => e.name), ["telemetry.toggled", "host.started"]);
    assert.ok(!requests[1].events.some((e) => e.name === "app.opened"));
  }
});

test("a config disable while a batch is in flight voids its retry, even after the config turns it back on", async (t) => {
  let config = {};
  const { telemetry, requests } = held(t, () => config);
  telemetry.record("app.opened", {});
  const inFlight = telemetry.flush();
  config = { telemetry: { enabled: false } };
  telemetry.recheck();
  config = {};
  telemetry.record("host.started");
  requests[0].answer(500);
  await inFlight;
  assert.deepEqual(telemetry.queue.map((e) => e.name), ["host.started"]);
});

test("a failure with sharing on the whole time is still retried", async (t) => {
  const { telemetry, requests } = held(t);
  telemetry.record("app.opened", {});
  const inFlight = telemetry.flush();
  requests[0].answer(503);
  await inFlight;
  assert.deepEqual(telemetry.queue.map((e) => e.name), ["app.opened"]);
});
