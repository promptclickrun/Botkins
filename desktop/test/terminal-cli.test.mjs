// The `botkins` command line (desktop/cli): how it reads its arguments, what it prints with and
// without --json, and how it ends, against a stand-in for the running service.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { COMMANDS, main, version } from "../cli/main.mjs";
import { find, help } from "../cli/commands/index.mjs";
import { examine } from "../cli/commands/service.mjs";
import { ago, duration, EXIT, table } from "../cli/output.mjs";
import { LEGACY_NAME } from "../desktop/home.mjs";
import { ControlError } from "../desktop/terminal/socket.mjs";

const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bk-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
/** A service that answers each call from `answers` (a value, or a function of the arguments) and keeps what it was asked. */
function fakeService(answers = {}) {
  const calls = [];
  return {
    calls,
    client: {
      running: async () => answers.running !== false,
      hello: async () => ({ app: "botkins", api: 1, version: "9.9.9", pid: 1 }),
      async call(method, ...args) {
        calls.push([method, ...args]);
        if (answers.running === false) throw new ControlError("Botkins isn't running here.", "NOT_RUNNING");
        if (!Object.hasOwn(answers, method)) throw new ControlError("The service has no call named " + method + ".", "UNKNOWN_METHOD");
        const answer = answers[method];
        return typeof answer === "function" ? answer(...args) : answer;
      },
    },
  };
}
/** Runs the command line. Returns { exit, out, err, json() }. */
async function botkins(argv, { service = fakeService(), input = "", env = {}, tty = false } = {}) {
  let out = "";
  let err = "";
  const stdin = Readable.from(input ? [input] : []);
  stdin.isTTY = tty;
  const exit = await main(argv, {
    stdout: { write: (text) => void (out += text), isTTY: false },
    // A question at a terminal reads from stdin and writes to stderr through readline, which needs a stream.
    stderr: tty ? new Writable({ write: (chunk, _encoding, done) => (err += String(chunk), done()) }) : { write: (text) => void (err += text), isTTY: false },
    stdin,
    env: { BOTKINS_DATA_DIR: "/nowhere/botkins", ...env },
    client: service.client,
  });
  return { exit, out, err, calls: service.calls, json: () => JSON.parse(out) };
}
test("skills from an earlier service have the current origin in text and JSON", async () => {
  const skill = { name: "notes", enabled: true, description: "Take notes", origin: LEGACY_NAME.toLowerCase() };
  const service = fakeService({ "skills.list": { skills: [skill] }, "skills.get": skill });
  assert.match((await botkins(["skills", "list"], { service })).out, /Botkins/);
  assert.equal((await botkins(["skills", "list", "--json"], { service })).json().skills[0].origin, "botkins");
  assert.equal((await botkins(["skills", "show", "notes", "--json"], { service })).json().origin, "botkins");
});

const STATUS = { running: true, version: "9.9.9", pid: 77, uptimeSeconds: 3725, node: "24.0.0", platform: "linux/arm64", dataDir: "/var/lib/botkins", socket: "/var/lib/botkins/run/botkins.sock", memory: { rssMb: 91.5, heapUsedMb: 20 }, link: { enabled: true, listening: true, port: 47610, name: "Studio", addresses: ["10.0.0.5:47610"], pairing: false, devices: 2, connected: 1 }, relay: { enabled: true, connected: true, url: "https://relay.botkins.app" }, workspace: { bots: 3, chats: 4, routines: 1, working: 1, waiting: 0 }, secrets: { source: "systemd", where: "systemd credential" }, vault: { locked: false, entries: 2 }, update: { status: "idle" } };
const DEVICES = [{ id: "d1", name: "Sam's iPhone", person: "Sam", kind: "phone", platform: "ios", connected: true, pairedAt: "2026-01-01T00:00:00.000Z", lastSeenAt: "2026-01-02T00:00:00.000Z" }];

test("phone alarm commands preserve the selected device and offset and require confirmation for changes", async () => {
  const at = "2099-08-11T08:00:00-05:00";
  const alarm = { id: "a2019ee3-6904-8476-a516-6ad06376327d", at: Date.parse(at), title: "Wake up" };
  const service = fakeService({ "alarms.create": { ...alarm, deviceId: "d1" }, "alarms.list": { deviceId: "d1", alarms: [alarm] }, "alarms.cancel": { id: alarm.id, deviceId: "d1", cancelled: true } });
  const create = ["alarms", "create", "d1", "--at", at, "--title", alarm.title];
  const cancel = ["alarms", "cancel", "d1", alarm.id];
  for (const args of [create, cancel]) assert.match((await botkins(args, { service })).err, /--yes/);
  assert.deepEqual(service.calls, []);
  assert.deepEqual((await botkins([...create, "--yes", "--json"], { service })).json(), { ...alarm, deviceId: "d1" });
  assert.match((await botkins(["alarms", "list", "d1"], { service })).out, /Wake up/);
  assert.equal((await botkins([...cancel, "--yes"], { service })).exit, 0);
  assert.deepEqual(service.calls, [["alarms.create", "d1", alarm.title, at], ["alarms.list", "d1"], ["alarms.cancel", "d1", alarm.id]]);
});

test("every command explains itself, and a word that names none is a usage error", async () => {
  const top = await botkins([]);
  assert.equal(top.exit, EXIT.ok);
  for (const name of ["serve", "status", "logs", "doctor", "pair", "devices", "bots", "providers", "models", "chat", "routines", "plugins", "config", "relay", "update"]) {
    assert.match(top.out, new RegExp("^  " + name + "\\s", "m"), name + " is in the help");
    assert.ok(COMMANDS[name], name);
  }
  assert.equal((await botkins(["help"])).out, top.out);
  assert.equal((await botkins(["--help"])).out, top.out);
  // Every command and group has a summary, and every command that runs says how it is used.
  const walk = (commands, path) => {
    for (const [name, command] of Object.entries(commands)) {
      assert.ok(command.summary, [...path, name].join(" ") + " has a summary");
      if (command.commands) walk(command.commands, [...path, name]);
      else {
        assert.equal(typeof command.run, "function", [...path, name].join(" "));
        assert.match(command.usage, new RegExp("^botkins " + [...path, name].join(" ")), [...path, name].join(" "));
        assert.match(help(find([...path, name])), /Usage: botkins /);
      }
    }
  };
  walk(COMMANDS, []);
  for (const subcommands of [["devices", ["list", "rename", "set-person", "remove"]], ["bots", ["list", "add", "edit", "remove"]], ["providers", ["list", "login", "logout"]], ["routines", ["list", "run", "pause", "resume"]], ["config", ["get", "set", "edit"]], ["relay", ["on", "off", "status"]]])
    for (const name of subcommands[1]) assert.ok(COMMANDS[subcommands[0]].commands[name], subcommands[0] + " " + name);
  assert.match((await botkins(["help", "devices", "rename"])).out, /Usage: botkins devices rename <device> <name>/);
  assert.match((await botkins(["bots", "add", "--help"])).out, /--instructions-file <path>/);
  const group = await botkins(["devices"]);
  assert.deepEqual([group.exit, /set-person/.test(group.out)], [EXIT.usage, true]);
  for (const argv of [["bogus"], ["devices", "bogus"], ["help", "bogus"], ["status", "--bogus"], ["devices", "rename", "only-one"], ["bots", "add"], ["config", "set", "name"]]) {
    const result = await botkins(argv, { service: fakeService({ status: STATUS }) });
    assert.equal(result.exit, EXIT.usage, argv.join(" "));
    assert.match(result.err, /^botkins: /, argv.join(" "));
    assert.equal(result.out, "", argv.join(" ") + " prints nothing on standard output");
  }
  assert.equal((await botkins(["--version"])).out.trim(), version());
  assert.deepEqual((await botkins(["--version", "--json"])).json(), { version: version() });
});

test("options may stand anywhere, and an option's value is never taken for the command", async () => {
  const service = fakeService({ "devices.rename": (ref, name) => ({ ...DEVICES[0], name }), status: STATUS });
  const first = await botkins(["--json", "--data-dir", "/srv/status", "devices", "rename", "d1", "Kitchen phone"], { service });
  assert.equal(first.exit, EXIT.ok);
  assert.equal(first.json().name, "Kitchen phone");
  assert.deepEqual(service.calls.at(-1), ["devices.rename", "d1", "Kitchen phone"]);
  const second = await botkins(["devices", "--json", "rename", "d1", "--socket=/run/x.sock", "status"], { service });
  assert.deepEqual(service.calls.at(-1), ["devices.rename", "d1", "status"]);
  assert.equal(second.json().name, "status");
  // After "--" everything is the command's own words.
  await botkins(["devices", "rename", "--", "d1", "--odd name"], { service });
  assert.deepEqual(service.calls.at(-1), ["devices.rename", "d1", "--odd name"]);
});

test("with --json a command prints exactly one JSON document, the service's own value", async () => {
  const bots = [{ id: "b1", name: "Nova", role: "Editor", instructions: "Be brief.", model: { provider: "claude", model: "sonnet" }, chats: 2, working: false }];
  const service = fakeService({
    status: STATUS,
    "devices.list": DEVICES,
    "bots.list": bots,
    "bots.add": (data) => ({ ...bots[0], ...data, id: "b2" }),
    "providers.list": [{ id: "claude", name: "Claude", enabled: true, installed: true, connected: true, account: "sam@example.com", plan: "Claude Max" }],
    models: [
      { ref: "claude/sonnet", name: "Sonnet", provider: "claude", providerName: "Claude", available: true, efforts: [] },
      ...["opus", "sonnet"].map(family => ({ ref: `claude/claude-${family}-5-6`, name: family, provider: "claude", providerName: "Claude", available: true, supplemental: true, access: "unverified", efforts: [] })),
    ],
    "routines.list": [],
    "plugins.list": [],
    "relay.status": STATUS.relay,
    "relay.set": (on) => ({ ...STATUS.relay, enabled: on }),
    "config.get": { name: "Studio" },
    "pair.start": { code: "ABCDEFGH12", url: "botkins://pair?c=ABCDEFGH12", expiresAt: "2026-01-01T00:05:00.000Z", qr: "██\n██" },
  });
  for (const [argv, value] of [
    [["status"], STATUS],
    [["devices", "list"], DEVICES],
    [["bots", "list"], bots],
    [["providers", "list"], service.client.call("providers.list")],
    [["models"], service.client.call("models")],
    [["routines", "list"], []],
    [["plugins", "list"], []],
    [["relay", "status"], STATUS.relay],
    [["relay", "off"], { ...STATUS.relay, enabled: false }],
    [["pair"], service.client.call("pair.start")],
  ]) {
    const result = await botkins([...argv, "--json"], { service });
    assert.equal(result.exit, EXIT.ok, argv.join(" "));
    assert.equal(result.out.trim().split("\n").length, 1, argv.join(" ") + " prints one line");
    assert.deepEqual(result.json(), await value, argv.join(" "));
  }
  // Without it, the same value is laid out for a person.
  const status = await botkins(["status"], { service });
  assert.match(status.out, /Botkins 9\.9\.9  running for 1h 2m/);
  assert.match(status.out, /Devices\s+2 paired, 1 connected/);
  assert.match(status.out, /Relay\s+connected/);
  assert.match(status.out, /Memory\s+91\.5 MB/);
  const devices = await botkins(["devices", "list"], { service });
  assert.match(devices.out, /^NAME\s+PERSON\s+KIND\s+PLATFORM\s+STATE\s+ID$/m);
  assert.match(devices.out, /^Sam's iPhone\s+Sam\s+phone\s+ios\s+connected\s+d1$/m);
  // What a command is given goes to the service as it stands.
  const added = await botkins(["bots", "add", "Scout", "--role", "Research partner", "--model", "claude/sonnet", "--json"], { service });
  assert.deepEqual(service.calls.at(-1), ["bots.add", { name: "Scout", role: "Research partner", model: "claude/sonnet" }]);
  assert.equal(added.json().id, "b2");
  const listing = await botkins(["models"], { service });
  for (const model of ["claude/claude-opus-5-6", "claude/claude-sonnet-5-6"]) {
    assert.match(listing.out, new RegExp(model + ".*access unverified"));
    const result = await botkins(["bots", "add", "Scout", "--model", model, "--json"], { service });
    assert.equal(result.exit, EXIT.ok);
    assert.equal(service.calls.at(-1)[1].model, model);
  }
  const pairing = await botkins(["pair", "--no-wait", "--no-qr"], { service });
  assert.match(pairing.out, /Code\s+ABCDEFGH12/);
  assert.doesNotMatch(pairing.out, /██/);
  // Without --ttl the service opens the code for its own few minutes; with it, for that many.
  assert.deepEqual(service.calls.at(-2), ["pair.start"]);
  const handed = await botkins(["pair", "--ttl", "60", "--no-wait", "--json"], { service });
  assert.deepEqual(service.calls.find(([method, options]) => method === "pair.start" && options), ["pair.start", { minutes: 60 }]);
  assert.equal(handed.json().code, "ABCDEFGH12");
  for (const bad of ["0", "1441", "1.5", "soon"]) {
    const refused = await botkins(["pair", "--ttl", bad, "--no-wait"], { service });
    assert.deepEqual([refused.exit, /--ttl takes a whole number of minutes/.test(refused.err)], [EXIT.usage, true], bad);
  }
});

test("a failure is one sentence on standard error, an error document with --json, and an exit code a script can test", async () => {
  const stopped = fakeService({ running: false });
  const status = await botkins(["status"], { service: stopped });
  assert.deepEqual([status.exit, /Botkins is not running/.test(status.out)], [EXIT.notRunning, true]);
  const asJson = await botkins(["status", "--json"], { service: stopped });
  assert.equal(asJson.exit, EXIT.notRunning);
  assert.deepEqual(asJson.json(), { running: false, dataDir: "/nowhere/botkins", socket: "/nowhere/botkins/run/botkins.sock" });
  const list = await botkins(["bots", "list", "--json"], { service: stopped });
  assert.equal(list.exit, EXIT.notRunning);
  assert.deepEqual(list.json(), { error: { message: "Botkins isn't running here.", code: "NOT_RUNNING" } });
  assert.match(list.err, /^botkins: Botkins isn't running here\.\n$/);
  const denied = fakeService({ "bots.list": () => { throw new ControlError("This user may not talk to the Botkins service.", "DENIED"); } });
  assert.equal((await botkins(["bots", "list"], { service: denied })).exit, EXIT.denied);
  const failing = fakeService({ "bots.remove": () => { throw new ControlError("There is no bot called Nobody.", "NOT_FOUND"); } });
  const removed = await botkins(["bots", "remove", "Nobody", "--yes", "--json"], { service: failing });
  assert.deepEqual([removed.exit, removed.json().error.code], [EXIT.failed, "NOT_FOUND"]);
  // What changes or removes something asks first, and a script has to say yes.
  const unasked = await botkins(["bots", "remove", "Nova"], { service: failing });
  assert.deepEqual([unasked.exit, /--yes/.test(unasked.err), failing.calls.length], [EXIT.usage, true, 1]);
});

test("a token is typed or piped, never an argument", async () => {
  const service = fakeService({ "providers.list": [{ id: "claude", name: "Claude Code" }], "providers.login": () => ({ connected: true, account: "sam@example.com", plan: "Claude Max" }) });
  const piped = await botkins(["providers", "login", "claude", "--token", "--json"], { service, input: "sk-ant-oat01-fixture\n" });
  assert.equal(piped.exit, EXIT.ok);
  assert.deepEqual(service.calls.at(-1), ["providers.login", "claude", { token: "sk-ant-oat01-fixture", service: undefined }]);
  assert.doesNotMatch(piped.out + piped.err, /sk-ant-oat01-fixture/, "the token is never printed back");
  assert.equal(piped.json().account, "sam@example.com");
  // A token given as a word is refused as a mistake in the command, before anything is sent.
  const before = service.calls.length;
  const wrong = await botkins(["providers", "login", "claude", "--token", "sk-ant-oat01-fixture"], { service });
  assert.deepEqual([wrong.exit, service.calls.length], [EXIT.usage, before]);
  const empty = await botkins(["providers", "login", "claude", "--token"], { service, input: "\n" });
  assert.deepEqual([empty.exit, /Nothing was entered/.test(empty.err)], [EXIT.usage, true]);
});

test("profile setup prints only the HTTPS attempt and its short code", async () => {
  const service = fakeService({ "profile.start": { id: "attempt", url: "https://profile.botkins.app/#attempt", code: "123456", label: "Mac", verifier: "must-not-print", token: "must-not-print" } });
  const result = await botkins(["profile", "start", "--json"], { service });
  assert.deepEqual(result.json(), { id: "attempt", url: "https://profile.botkins.app/#attempt", code: "123456", label: "Mac" });
  assert.doesNotMatch(result.out + result.err, /must-not-print/);
});

test("a command that destroys a saved secret shows what is lost, needs a yes, and gives the mark", async () => {
  const service = fakeService({
    "providers.list": [{ id: "claude", name: "Claude Code", token: "kept by Botkins" }],
    "providers.login": { connected: true, account: null, plan: null },
    "providers.logout": { connected: false },
    "tools.get": (ref) => ({ id: ref, name: ref, kind: "web", enabled: true, env: [], headers: ["Authorization"], auth: { type: "oauth", signedIn: true } }),
    "tools.remove": (ref) => ({ removed: ref, name: ref }),
    "tools.signOut": (ref) => ({ id: ref, name: ref }),
    "plugins.get": (ref) => ({ id: ref, name: ref }),
    "plugins.uninstall": undefined,
  });
  const worth = [["providers", "login", "claude", "--token"], ["providers", "logout", "claude"], ["tools", "remove", "docs"], ["tools", "sign-out", "docs"], ["plugins", "uninstall", "docs"]];
  for (const argv of worth) {
    const before = service.calls.length;
    const unasked = await botkins(argv, { service, input: "tok-1\n" });
    assert.deepEqual([unasked.exit, /--yes/.test(unasked.err)], [EXIT.usage, true], argv.join(" "));
    assert.deepEqual(service.calls.slice(before).map(([name]) => name).filter((name) => /login$|logout$|remove$|signOut$|uninstall$/.test(name)), [], argv.join(" ") + " sent nothing that destroys");
    assert.match(unasked.err, /be got back/, argv.join(" ") + " says what is lost");
    const given = await botkins([...argv, "--yes"], { service, input: "tok-1\n" });
    assert.equal(given.exit, EXIT.ok, argv.join(" ") + ": " + given.err);
    assert.deepEqual(service.calls.at(-1).at(-1), { agreed: true }, argv.join(" ") + " gives the mark");
  }
});

test("a sign-in the service runs is followed line by line, and a piped line answers its question", async () => {
  const views = [
    { events: [{ n: 1, type: "output", text: "Open https://example.com/device" }, { n: 2, type: "open", url: "https://example.com/device" }, { n: 3, type: "code", url: "https://github.com/login/device", code: "ABCD-1234" }], next: 3, done: false },
    { events: [{ n: 4, type: "prompt", text: "Paste the code" }], next: 4, done: false },
    { events: [], next: 4, done: true, result: { connected: true, account: "sam", plan: null } },
  ];
  // As the real service does, the last view (the sign-in is over) is given only after the line was typed: a read waits for what happens.
  let answered = false;
  const read = async () => {
    while (views.length === 1 && !answered) await new Promise((resolve) => setTimeout(resolve, 5));
    return views.shift();
  };
  const service = fakeService({ "providers.login": { session: "s1" }, "providers.login.read": read, "providers.login.input": () => void (answered = true), "providers.login.cancel": true });
  const result = await botkins(["providers", "login", "copilot"], { service, input: "the-code\n" });
  assert.equal(result.exit, EXIT.ok);
  assert.match(result.out, /https:\/\/github\.com\/login\/device/);
  assert.match(result.out, /ABCD-1234/);
  assert.match(result.out, /Signed in as sam\./);
  assert.deepEqual(service.calls.find(([name]) => name === "providers.login.input"), ["providers.login.input", "s1", "the-code"]);
  // With nothing to answer with, the sign-in is cancelled and the command says how to do it instead.
  const stuck = fakeService({ "providers.login": { session: "s2" }, "providers.login.read": { events: [{ n: 1, type: "prompt", text: "" }], next: 1, done: false }, "providers.login.cancel": true });
  const failed = await botkins(["providers", "login", "claude"], { service: stuck });
  assert.deepEqual([failed.exit, /Run it at a terminal, or sign in with --token/.test(failed.err)], [EXIT.failed, true]);
  assert.ok(stuck.calls.some(([name]) => name === "providers.login.cancel"));
});

test("one message is sent and its reply printed, and a script gets the reply as JSON", async () => {
  const reads = [
    { working: true, stream: "Hello", messages: [], count: 1, seen: "a", run: null },
    { working: true, stream: "Hello there", messages: [], count: 1, seen: "b", run: null },
    { working: false, stream: "", messages: [{ index: 1, role: "assistant", text: "Hello there, Sam." }], count: 2, seen: "c", run: { status: "Completed" } },
  ];
  const answers = { "chat.main": { chatId: "c1", bot: { id: "b1", name: "Nova" } }, "chat.scriptCommand": null, "chat.send": { chatId: "c1", after: 0 }, "chat.read": () => reads.shift() };
  const live = await botkins(["chat", "Nova", "-m", "Hi"], { service: fakeService(answers) });
  assert.deepEqual([live.exit, live.out], [EXIT.ok, "Hello there\nHello there, Sam.\n"]);
  reads.push({ working: false, stream: "", messages: [{ index: 1, role: "assistant", text: "Done." }], count: 2, seen: "c", run: { status: "Completed" } });
  const service = fakeService(answers);
  const scripted = await botkins(["chat", "Nova", "--message", "-", "--json"], { service, input: "From a pipe" });
  assert.deepEqual(scripted.json(), { chatId: "c1", reply: "Done.", status: "Completed" });
  assert.deepEqual(service.calls.find(([name]) => name === "chat.send"), ["chat.send", "c1", "From a pipe"]);
  // A bot that asks for approval with nobody at a terminal is refused, never approved by default.
  reads.push({ working: true, stream: "", messages: [], count: 1, seen: "a", run: null, request: { id: "r1", kind: "permission", title: "Run rm -rf build" } }, { working: false, stream: "", messages: [{ index: 1, role: "assistant", text: "Not done." }], count: 2, seen: "b", run: { status: "Completed" } });
  const asked = fakeService({ ...answers, "chat.respond": null });
  await botkins(["chat", "Nova", "-m", "Clean up", "--json"], { service: asked });
  assert.deepEqual(asked.calls.find(([name]) => name === "chat.respond"), ["chat.respond", "r1", { action: "deny" }]);
  // The refusal says what the bot asked, and where a person approves it. No flag approves.
  const waiting = () => reads.push({ working: true, stream: "", messages: [], count: 1, seen: "a", run: null, request: { id: "r1", kind: "permission", title: "Run rm -rf build" } }, { working: false, stream: "", messages: [{ index: 1, role: "assistant", text: "Done." }], count: 2, seen: "b", run: { status: "Completed" } });
  waiting();
  const refused = await botkins(["chat", "Nova", "-m", "Clean up"], { service: fakeService({ ...answers, "chat.respond": null }) });
  assert.match(refused.err, /Run rm -rf build/);
  assert.match(refused.err, /asks for your approval to:\n {2}Run rm -rf build\n/);
  assert.match(refused.err, /Refused: there is no terminal to ask at\. Approve a request at a terminal, in the app's window or on a phone\./);
  // (An unknown flag fails before anything is sent.)
  assert.notEqual((await botkins(["chat", "Nova", "-m", "Clean up", "--yes"], { service: fakeService({ ...answers, "chat.respond": null }) })).exit, 0);
  // At a terminal, the person's y gives it, and an n does not approve.
  for (const [typed, expected] of [["y\n", ["chat.respond", "r1", { action: "approve" }, { agreed: true }]], ["n\n", ["chat.respond", "r1", { action: "deny" }]]]) {
    waiting();
    const person = fakeService({ ...answers, "chat.respond": null });
    await botkins(["chat", "Nova", "-m", "Clean up"], { service: person, input: typed, tty: true });
    assert.deepEqual(person.calls.find(([name]) => name === "chat.respond"), expected);
  }
  const dispatch = { id: "r2", kind: "permission", title: "Pip on Laptop to Scout on Desktop", dispatch: true, detail: "  first line\nsecond line  " };
  for (const [typed, action] of [["1", "approve"], ["2", "today"], ["3", "remember"], ["4", "deny"], ["y", "deny"]]) {
    const service = fakeService({ "chat.read": () => ({ request: dispatch }), "chat.respond": null });
    const result = await botkins(["chats", "approve", "c1"], { service, input: typed + "\n", tty: true });
    assert.match(result.err, /  first line\nsecond line  /);
    assert.deepEqual(service.calls.at(-1), ["chat.respond", "r2", { action }, ...(action === "deny" ? [] : [{ agreed: true }])]);
  }
  // A turn that failed ends the command with a failure.
  reads.push({ working: false, stream: "", messages: [], count: 1, seen: "a", run: { status: "Failed", detail: "The model is unavailable." } });
  const failed = await botkins(["chat", "Nova", "-m", "Hi", "--json"], { service: fakeService(answers) });
  assert.deepEqual([failed.exit, failed.json().status, failed.json().detail], [EXIT.failed, "Failed", "The model is unavailable."]);
  const noTerminal = await botkins(["chat", "Nova"], { service: fakeService(answers) });
  assert.deepEqual([noTerminal.exit, /use -m/.test(noTerminal.err)], [EXIT.usage, true]);
});

test("the log is read through the service, and from its file only when no service holds it", async (t) => {
  const entries = [{ n: 1, time: "2026-01-01T00:00:00.000Z", level: "info", text: "Ready." }, { n: 2, time: "2026-01-01T00:00:01.000Z", level: "error", text: "Phone link: bind failed" }];
  const service = fakeService({ "logs.read": (options) => ({ entries: entries.slice(-(options.tail ?? 2)), next: 2 }) });
  const shown = await botkins(["logs", "-n", "1"], { service });
  assert.equal(shown.out, "2026-01-01T00:00:01.000Z error Phone link: bind failed\n");
  assert.deepEqual(service.calls[0], ["logs.read", { tail: 1 }]);
  assert.deepEqual((await botkins(["logs", "--json"], { service })).json(), entries);
  assert.equal((await botkins(["logs", "-n", "many"], { service })).exit, EXIT.usage);
  const dir = tempDir(t);
  const root = join(dir, "root");
  const stopped = fakeService({ running: false });
  const none = await botkins(["logs", "--json"], { service: stopped, env: { BOTKINS_DATA_DIR: root } });
  assert.deepEqual(none.json(), []);
  mkdirSync(join(root, "logs"), { recursive: true });
  writeFileSync(join(root, "logs", "botkins.log"), "2026-01-01T00:00:00.000Z info  Ready.\n2026-01-01T00:00:09.000Z info  Stopped.\n");
  const fromFile = await botkins(["logs", "-n", "1", "--json"], { service: stopped, env: { BOTKINS_DATA_DIR: root } });
  assert.deepEqual(fromFile.json().map((entry) => entry.text), ["Stopped."]);
  const follow = await botkins(["logs", "-f"], { service: stopped, env: { BOTKINS_DATA_DIR: root } });
  assert.equal(follow.exit, EXIT.notRunning);
});

test("settings are changed through the service while it runs, and in the file only when it doesn't", async (t) => {
  const root = join(tempDir(t), "root");
  const live = fakeService({ "config.get": { name: "Studio", link: { enabled: true, port: 47610, announce: true, addresses: [] }, relay: { enabled: false, url: "https://relay.botkins.app" }, providers: { only: [] }, secrets: { source: "auto", keyFile: null }, updates: { check: true }, logs: { level: "info", lines: 5000 } }, "config.replace": (next) => ({ changed: ["link.port"], restart: ["link.port"], next }) });
  const set = await botkins(["config", "set", "link.port", "47611"], { service: live, env: { BOTKINS_DATA_DIR: root } });
  assert.equal(set.exit, EXIT.ok);
  assert.match(set.out, /Saved: link\.port\.\nlink\.port takes effect when the service restarts/);
  assert.equal(live.calls.at(-1)[1].link.port, 47611);
  assert.throws(() => statSync(join(root, "config.json")), "the command line wrote no file of the running service's");
  assert.equal((await botkins(["config", "get", "name"], { service: live })).out, "Studio\n");
  assert.equal((await botkins(["config", "get", "link.port", "--json"], { service: live })).out, "47610\n");
  assert.equal((await botkins(["config", "set", "link.port", "abc"], { service: live })).exit, EXIT.failed);
  assert.equal((await botkins(["config", "get", "nope"], { service: live })).exit, EXIT.failed);
  // No service: the file is nobody's to hold, and is written whole and checked.
  const stopped = fakeService({ running: false });
  const offline = await botkins(["config", "set", "name", "Workshop", "--json"], { service: stopped, env: { BOTKINS_DATA_DIR: root } });
  assert.deepEqual(offline.json(), { changed: ["name"], restart: [], value: "Workshop" });
  assert.equal(JSON.parse(readFileSync(join(root, "config.json"), "utf8")).name, "Workshop");
  assert.equal(statSync(join(root, "config.json")).mode & 0o777, 0o600);
  assert.equal((await botkins(["config", "get", "name"], { service: stopped, env: { BOTKINS_DATA_DIR: root } })).out, "Workshop\n");
  assert.deepEqual((await botkins(["config", "path", "--json"], { service: stopped, env: { BOTKINS_DATA_DIR: root } })).json(), { path: join(root, "config.json"), exists: true });
  assert.equal((await botkins(["config", "edit"], { service: stopped })).exit, EXIT.usage, "an editor needs a terminal");
});

test("doctor checks the computer with the service stopped, and more with it running", async (t) => {
  const root = join(tempDir(t), "root");
  const paths = { root, config: join(root, "config.json"), socket: join(root, "run", "botkins.sock") };
  const reachable = async () => ({ status: 200 });
  const stopped = await examine({ paths, client: fakeService({ running: false }).client, env: {}, fetcher: reachable, freePort: async () => true, node: "24.1.0" });
  const names = (report) => Object.fromEntries(report.checks.map((entry) => [entry.name, entry.ok]));
  assert.deepEqual(names(stopped), { "Node.js": true, "Data folder": null, Config: true, Service: null, "Phone link port": true, Relay: true });
  assert.equal(stopped.ok, true);
  // A port another program holds is worth knowing, with the way round it, and is no failure of this computer.
  const asked = [];
  const taken = await examine({ paths, client: fakeService({ running: false }).client, env: {}, fetcher: reachable, freePort: async (port) => (asked.push(port), false), node: "24.1.0" });
  assert.deepEqual([asked, names(taken)["Phone link port"], taken.ok], [[47610], null, true]);
  assert.match(taken.checks.find((entry) => entry.name === "Phone link port").detail, /^Port 47610 is in use by another program\.$/);
  assert.match(taken.checks.find((entry) => entry.name === "Phone link port").fix, /botkins config set link\.port/);
  assert.equal((await examine({ paths, client: fakeService({ running: false }).client, env: {}, fetcher: reachable, freePort: async () => true, node: "20.11.0" })).ok, false, "a Node.js too old is a failure");
  assert.equal(names(await examine({ paths, client: fakeService({ running: false }).client, env: {}, fetcher: reachable, freePort: async () => true, node: "22.14.0" }))["Node.js"], null);
  mkdirSync(join(root, "data"), { recursive: true, mode: 0o755 });
  writeFileSync(join(root, "data", "vault.json"), "{}", { mode: 0o644 });
  writeFileSync(paths.config, '{ "relay": { "enabled": true }, "nope": 1 }', { mode: 0o600 });
  chmodSync(root, 0o755);
  const loose = await examine({ paths, client: fakeService({ running: false }).client, env: {}, fetcher: reachable, freePort: async () => true, node: "24.1.0" });
  assert.deepEqual([names(loose)["Data folder"], names(loose)["Private files"], names(loose).Config, loose.ok], [false, false, false, false]);
  assert.match(loose.checks.find((entry) => entry.name === "Private files").detail, /data\/vault\.json \(644\)/);
  assert.match(loose.checks.find((entry) => entry.name === "Data folder").fix, /chmod 700/);
  chmodSync(root, 0o700);
  chmodSync(join(root, "data", "vault.json"), 0o600);
  writeFileSync(paths.config, '{ "relay": { "enabled": true } }', { mode: 0o600 });
  const seen = { version: "9.9.9", node: "24.1.0", link: { enabled: true, listening: true, port: 47610, locked: false }, relay: { enabled: true, connected: false, url: "https://relay.botkins.app" }, vault: { locked: false }, secrets: { source: "systemd", where: "systemd credential" }, providers: [{ id: "claude", name: "Claude", enabled: true, installed: true, connected: true, account: "sam@example.com" }, { id: "codex", name: "Codex", enabled: true, installed: false, connected: false, message: "Install the Codex CLI." }, { id: "grok", name: "Grok", enabled: false, installed: true, connected: false }], desktopOnly: ["Viewing and controlling the screen"] };
  const down = async () => { throw Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }); };
  const running = await examine({ paths, client: fakeService({ doctor: seen }).client, env: {}, fetcher: down, freePort: async () => true, node: "24.1.0" });
  assert.deepEqual(names(running), { "Node.js": true, "Data folder": true, "Private files": true, Config: true, Service: true, "Control socket": true, "Secrets at rest": true, "Phone link": true, "Provider: Claude": true, "Provider: Codex": null, Relay: false });
  assert.match(running.checks.find((entry) => entry.name === "Relay").detail, /can't be reached from this computer \(ENOTFOUND\)/);
  assert.deepEqual(running.desktopOnly, ["Viewing and controlling the screen"]);
  // How many replies run and wait, the person's limit if any, and what holds new ones back (desktop/agent-work.mjs).
  const work = { pressured: true, signal: "memory", limit: null, running: 30, waiting: 5 };
  const held = await examine({ paths, client: fakeService({ doctor: { ...seen, health: { agentWork: work } } }).client, env: {}, fetcher: down, freePort: async () => true, node: "24.1.0" });
  const replies = held.checks.find((entry) => entry.name === "Replies at once");
  assert.deepEqual([replies.ok, replies.detail], [null, "30 running, 5 waiting. No configured limit; new replies held back because memory is low."]);
  assert.match(replies.fix, /repliesMax/);
  const easy = await examine({ paths, client: fakeService({ doctor: { ...seen, health: { agentWork: { ...work, pressured: false, signal: "cpu", limit: 9, running: 3, waiting: 0 } } } }).client, env: {}, fetcher: down, freePort: async () => true, node: "24.1.0" });
  assert.equal(easy.checks.find((entry) => entry.name === "Replies at once").detail, "3 running, 0 waiting. Up to 9 (your limit).");
  // The command ends with a failure when something needs fixing, and prints what.
  const report = await botkins(["doctor"], { service: fakeService({ doctor: { ...seen, providers: [] } }), env: { BOTKINS_DATA_DIR: root } });
  assert.equal(report.exit, EXIT.failed);
  assert.match(report.out, /FAIL  Model providers: No provider is signed in/);
  assert.match(report.out, /Not available on a terminal host/);
});

test("tables, times and durations read well", () => {
  assert.equal(table(["NAME", "N"], [["a", 1], ["longer", ""]]), "NAME    N\na       1\nlonger  -");
  assert.equal(ago("2026-01-01T00:00:00Z", Date.parse("2026-01-01T00:03:00Z")), "3 minutes ago");
  assert.equal(ago("2026-01-01T02:00:00Z", Date.parse("2026-01-01T00:00:00Z")), "in 2 hours");
  assert.equal(ago(null), "never");
  assert.deepEqual([duration(42), duration(125), duration(3725), duration(90000)], ["42s", "2m 5s", "1h 2m", "1d 1h"]);
});

test("an id or a value that starts with a dash is given after -- or with =, and a refusal says so", async () => {
  // Some ids are random text: a device's can start with a dash. So can a name a person chose.
  const id = "-Ab3_x9Zq-Kp";
  const service = fakeService({
    "devices.rename": (ref, name) => ({ id: ref, name }),
    "devices.setPerson": (ref, person) => ({ id: ref, name: "Phone", person }),
    "devices.remove": (ref) => ({ removed: ref, name: "Phone" }),
    "bots.get": (ref) => ({ id: ref, name: ref, role: "", instructions: "" }),
    "bots.edit": (ref, fields) => ({ id: ref, name: fields.name ?? ref, role: "" }),
    "bots.remove": (ref) => ({ id: ref, name: ref }),
    "bots.tools": (ref) => ({ id: ref, name: ref, tools: [], skills: [] }),
    "bots.tools.set": (ref, patch) => ({ id: ref, name: ref, tools: [], skills: [], patch }),
    "routines.run": (ref) => ({ id: ref, name: ref }),
    "routines.pause": (ref) => ({ id: ref, name: ref, enabled: false }),
    "plugins.setEnabled": () => undefined,
    "plugins.get": (ref) => ({ id: ref, name: ref }),
    "plugins.uninstall": () => undefined,
    "tools.get": (ref) => ({ id: ref, name: ref, kind: "web", url: "https://x.example", enabled: true, env: [], headers: [] }),
    "tools.remove": (ref) => ({ removed: ref, name: ref }),
    "skills.enable": (ref) => ({ name: ref, enabled: true }),
    "routines.list": () => [],
  });
  const last = () => service.calls.at(-1);
  // A word that is not an option goes after "--". Botkins' own options come before it.
  for (const [argv, call] of [
    [["devices", "rename", "--", id, "Kitchen phone"], ["devices.rename", id, "Kitchen phone"]],
    [["devices", "set-person", "--", id, "Sam"], ["devices.setPerson", id, "Sam"]],
    [["devices", "remove", "--yes", "--", id], ["devices.remove", id]],
    [["bots", "edit", "--name", "Nova", "--", id], ["bots.edit", id, { name: "Nova" }]],
    [["bots", "edit", "--reading-voice", "nova", "--reading-speed", "1.25", "--live-provider", "", "--", id], ["bots.edit", id, { voice: { tts: { voice: "nova", speed: 1.25 }, live: { provider: "" } } }]],
    [["bots", "edit", "--same-voice", "--", id], ["bots.edit", id, { voice: null }]],
    [["bots", "remove", "--yes", "--", id], ["bots.remove", id]],
    [["bots", "tools", "--", id], ["bots.tools", id]],
    [["routines", "run", "--", id], ["routines.run", id]],
    [["routines", "pause", "--", id], ["routines.pause", id]],
    [["plugins", "disable", "--", id], ["plugins.setEnabled", id, false]],
    [["plugins", "uninstall", "--yes", "--", id], ["plugins.uninstall", id, { agreed: true }]],
    [["tools", "show", "--", id], ["tools.get", id]],
    [["tools", "remove", "--yes", "--", id], ["tools.remove", id, { agreed: true }]],
    [["skills", "enable", "--", id], ["skills.enable", id, true]],
  ]) {
    const run = await botkins(argv, { service });
    assert.equal(run.exit, EXIT.ok, argv.join(" ") + ": " + run.err);
    assert.deepEqual(last(), call, argv.join(" "));
  }
  // An option's value is given with "=".
  for (const [argv, call] of [
    [["routines", "list", "--bot=" + id], ["routines.list", id]],
    [["bots", "tools", "Nova", "--off=" + id, "--on=" + id], ["bots.tools.set", "Nova", { toolsOn: [id], toolsOff: [id] }]],
    [["bots", "edit", "Nova", "--name=" + id], ["bots.edit", "Nova", { name: id }]],
  ]) {
    const run = await botkins(argv, { service });
    assert.equal(run.exit, EXIT.ok, argv.join(" ") + ": " + run.err);
    assert.deepEqual(last(), call, argv.join(" "));
  }
  // Given as a plain word, or as a value after a space, it is refused, and the refusal says the rule. Nothing reaches the service.
  const before = service.calls.length;
  for (const argv of [["devices", "remove", "--yes", id], ["devices", "rename", id, "Kitchen"], ["routines", "list", "--bot", id], ["bots", "tools", "Nova", "--off", id], ["tools", "show", id]]) {
    const run = await botkins(argv, { service });
    assert.equal(run.exit, EXIT.usage, argv.join(" "));
    assert.match(run.err, /If that word is an id or a value that starts with a dash: give an option's value as --option=value, and put a word that is not an option after `--` \(botkins devices remove --yes -- <id>\)\./, argv.join(" "));
  }
  assert.equal(service.calls.length, before);
  // A real mistake still reads as one, with the same help.
  assert.match((await botkins(["devices", "list", "--nope"], { service })).err, /Unknown option '--nope'\./);
});

test("an error line keeps a name as it was given, and a plugin's text is written with every hidden character as a number", async () => {
  const family = "Team \u{1f469}‍\u{1f469}‍\u{1f467} ❤️";
  // A bots command quotes the caller's own word: the emoji stays, and a mark that turns text around is a number.
  const bots = fakeService({ "bots.remove": (ref) => { throw new ControlError("There is no bot called " + ref + ". See `botkins bots list`.", "NOT_FOUND"); } });
  const known = await botkins(["bots", "remove", "--yes", "--", family], { service: bots });
  assert.equal(known.exit, EXIT.failed);
  assert.equal(known.err, "botkins: There is no bot called " + family + ". See `botkins bots list`.\n");
  const turned = await botkins(["bots", "remove", "--yes", "--", "Nova‮\u001b"], { service: bots });
  assert.equal(turned.err, "botkins: There is no bot called Nova\\u{202e}\\u{1b}. See `botkins bots list`.\n");
  // A plugins command can quote a plugin's text: the wide list, so a zero-width space is a number too.
  const plugins = fakeService({ "plugins.list": () => { throw new ControlError("The plugin a​b‍ failed.", "FAILED"); } });
  const quoted = await botkins(["plugins", "list"], { service: plugins });
  assert.equal(quoted.exit, EXIT.failed);
  assert.equal(quoted.err, "botkins: The plugin a\\u{200b}b\\u{200d} failed.\n");
  // The --json document keeps the message as it is.
  assert.equal((await botkins(["plugins", "list", "--json"], { service: plugins })).json().error.message, "The plugin a​b‍ failed.");
});

test("channels CLI passes flat positional arguments to control-socket methods (no extra array wrapper)", async () => {
  const created = { id: "ch_1", kind: "imessage", label: "imsg", botId: "b1", status: { state: "connected" } };
  const service = fakeService({
    "channels.add": (payload) => {
      assert.equal(Array.isArray(payload), false);
      assert.equal(payload.kind, "imessage");
      assert.equal(payload.label, "imsg");
      assert.equal(payload.bot, "Gordie");
      assert.deepEqual(payload.policy, { dm: "open" });
      return created;
    },
    "channels.bind": (ref, botRef) => ({ ...created, id: ref, botId: botRef }),
    "channels.policy": (ref, patch) => ({ ...created, id: ref, policy: { dm: patch.dm ?? "open", groups: { enabled: false, mode: "mention" }, toolProfile: "restricted", limits: { dailyTurnCap: 200 } } }),
    "channels.pause": (ref) => ({ ...created, id: ref }),
    "channels.resume": (ref) => ({ ...created, id: ref }),
    "channels.test": () => ({ ok: true, detail: "imsg ready" }),
    "channels.logs": () => [],
    "channels.pair.list": () => [],
    "channels.pair.approve": (code, ref) => ({ senderId: "u1", connectionId: ref ?? "ch_1", code }),
    "channels.pair.deny": (code, ref) => ({ senderId: "u1", connectionId: ref ?? "ch_1", code }),
    "channels.remove": (ref) => ({ id: ref }),
  });

  const runs = [
    [["channels", "add", "imessage", "--label", "imsg", "--bot", "Gordie", "--dm", "open"], ["channels.add", { kind: "imessage", label: "imsg", bot: "Gordie", enabled: true, policy: { dm: "open" }, secrets: {} }]],
    [["channels", "bind", "ch_1", "Gordie"], ["channels.bind", "ch_1", "Gordie"]],
    [["channels", "policy", "ch_1", "--dm", "allowlist"], ["channels.policy", "ch_1", { dm: "allowlist" }]],
    [["channels", "pause", "ch_1"], ["channels.pause", "ch_1"]],
    [["channels", "resume", "ch_1"], ["channels.resume", "ch_1"]],
    [["channels", "test", "ch_1"], ["channels.test", "ch_1"]],
    [["channels", "logs", "ch_1", "--limit", "5"], ["channels.logs", "ch_1", { limit: 5 }]],
    [["channels", "pair", "list", "ch_1"], ["channels.pair.list", "ch_1"]],
    [["channels", "pair", "approve", "ABC123", "ch_1"], ["channels.pair.approve", "ABC123", "ch_1"]],
    [["channels", "pair", "deny", "ABC123", "ch_1"], ["channels.pair.deny", "ABC123", "ch_1"]],
    [["channels", "remove", "ch_1"], ["channels.remove", "ch_1"]],
  ];
  for (const [argv, expectedCall] of runs) {
    const res = await botkins(argv, { service });
    assert.equal(res.exit, EXIT.ok, `${argv.join(" ")} failed: ${res.err}`);
    assert.deepEqual(service.calls.at(-1), expectedCall, argv.join(" "));
  }
});

test("payments CLI passes flat positional arguments to control-socket methods (no extra array wrapper)", async () => {
  const service = fakeService({
    "payments.connectStart": () => ({
      id: "conn_1",
      userCode: "ABCD-1234",
      verificationUrl: "https://login.link.com/device",
      verificationUrlComplete: "https://login.link.com/device?user_code=ABCD-1234",
      intervalSec: 0.01,
    }),
    "payments.connectPoll": (id) => {
      assert.equal(Array.isArray(id), false);
      return { status: "connected", wallet: { connected: true, email: "colt@example.com" } };
    },
    "payments.status": (opts) => {
      assert.equal(Array.isArray(opts), false);
      return { connected: true, email: "colt@example.com", defaultCurrency: "usd" };
    },
    "payments.list": (opts) => {
      assert.equal(Array.isArray(opts), false);
      return [];
    },
    "payments.audit": (opts) => {
      assert.equal(Array.isArray(opts), false);
      return [];
    },
    "payments.cancel": (id) => {
      assert.equal(Array.isArray(id), false);
      return { id, status: "canceled" };
    },
  });

  const runs = [
    [["payments", "connect"], ["payments.connectPoll", "conn_1"]],
    [["payments", "status", "--refresh"], ["payments.status", { refresh: true }]],
    [["payments", "list"], ["payments.list", { includeHistory: true }]],
    [["payments", "list", "--audit", "--limit", "10"], ["payments.audit", { limit: 10 }]],
    [["payments", "cancel", "lsrq_123", "--yes"], ["payments.cancel", "lsrq_123"]],
  ];
  for (const [argv, expectedCall] of runs) {
    const res = await botkins(argv, { service });
    assert.equal(res.exit, EXIT.ok, `${argv.join(" ")} failed: ${res.err}`);
    assert.deepEqual(service.calls.at(-1), expectedCall, argv.join(" "));
  }
});

test("github CLI reads positional args from context.args and passes flat arguments to control-socket methods", async () => {
  const service = fakeService({
    "github.setRepo": (repo, patch) => {
      assert.equal(typeof repo, "string");
      assert.equal(Array.isArray(repo), false);
      assert.equal(typeof patch, "object");
      return { repo, ...patch };
    },
    "github.setSettings": (patch) => {
      assert.equal(Array.isArray(patch), false);
      return patch;
    },
    "github.unbind": (id) => {
      assert.equal(typeof id, "number");
      return { ok: true, id };
    },
  });

  const runs = [
    [
      ["github", "repo", "acme/app", "--mentions", "off", "--bot", "Big Bob", "--allowlist", "alice, bob"],
      ["github.setRepo", "acme/app", { answerMentions: false, defaultBotId: "Big Bob", allowlist: ["alice", "bob"] }],
    ],
    [["github", "relay-token", "off"], ["github.setSettings", { relayUserTokenFallback: false }]],
    [["github", "unbind", "12345"], ["github.unbind", 12345]],
  ];
  for (const [argv, expectedCall] of runs) {
    const res = await botkins(argv, { service });
    assert.equal(res.exit, EXIT.ok, `${argv.join(" ")} failed: ${res.err}`);
    assert.deepEqual(service.calls.at(-1), expectedCall, argv.join(" "));
  }
});

test("botkins stop and service stop/restart/uninstall reject positional args and refuse to run from a bot shell", async () => {
  const service = fakeService({ stop: { stopped: true }, "chats.stop": (ref) => ({ id: ref, title: "Demo", stopped: true }) });

  // Passing a chat ID to `botkins stop <chatId>` must NOT stop the service; it fails with usage pointing to `botkins chats stop`.
  const stray = await botkins(["stop", "640adaa0-7ac0-4f59-be9e-0a25be9542cb"], { service });
  assert.equal(stray.exit, EXIT.usage);
  assert.match(stray.err, /botkins chats stop/);
  assert.equal(service.calls.length, 0, "daemon stop RPC must never fire when extra args are passed");

  // Running `botkins stop` from inside a bot shell (BOTKINS_BOT_SHELL=1) is refused even with no args or --yes.
  const fromBot = await botkins(["stop"], { service, env: { BOTKINS_BOT_SHELL: "1" } });
  assert.equal(fromBot.exit, EXIT.failed);
  assert.match(fromBot.err, /A bot cannot stop the Botkins service/);
  assert.equal(service.calls.length, 0, "daemon stop RPC must never fire from a bot shell");

  const fromBotYes = await botkins(["stop", "--yes"], { service, env: { BOTKINS_BOT_SHELL: "1" } });
  assert.equal(fromBotYes.exit, EXIT.failed);
  assert.equal(service.calls.length, 0);

  // `botkins service stop|restart|uninstall` also refuse from a bot shell and reject stray args.
  for (const sub of ["stop", "restart", "uninstall"]) {
    const botRes = await botkins(["service", sub, "--yes"], { service, env: { BOTKINS_BOT_SHELL: "1" } });
    assert.equal(botRes.exit, EXIT.failed, `service ${sub} from bot shell`);
    assert.match(botRes.err, /A bot cannot/);
    const argRes = await botkins(["service", sub, "some-chat-id"], { service });
    assert.equal(argRes.exit, EXIT.usage, `service ${sub} with stray arg`);
  }

  // Non-interactive `botkins stop` without --yes refuses instead of silently killing the daemon (even outside a bot shell).
  const noYes = await botkins(["stop"], { service });
  assert.equal(noYes.exit, EXIT.usage);
  assert.match(noYes.err, /--yes/);
  assert.equal(service.calls.length, 0);

  // Real non-bot `botkins stop --yes` with no args works for scripts/operators.
  const okStop = await botkins(["stop", "--yes"], { service });
  assert.equal(okStop.exit, EXIT.ok);
  assert.deepEqual(service.calls, [["stop"]]);

  // And `botkins chats stop <chat>` stops only the chat turn.
  const chatStop = await botkins(["chats", "stop", "c-123"], { service });
  assert.equal(chatStop.exit, EXIT.ok);
  assert.match(chatStop.out, /Stopped Demo\./);
  assert.deepEqual(service.calls.at(-1), ["chats.stop", "c-123"]);
});

test("orchestration rules: the terminal lists and previews, but cannot grant itself owner changes", async () => {
  const rule = { id: "or_1", role: "subagent", provider: "p1", family: "model-a", defaultEffort: "medium", allowedEfforts: ["low", "medium"], by: { kind: "bot", id: "b1", name: "Pip" } };
  const service = fakeService({
    "orchestration.list": [rule],
    "orchestration.preview": () => ({ provider: "p1", model: "model-a-mini", effort: "medium", matched: ["or_1"], fallback: "max isn't allowed here" }),
  });
  const list = await botkins(["orchestration", "list"], { service });
  assert.equal(list.exit, 0);
  assert.match(list.out, /subagent p1 model-a\*/);
  assert.match(list.out, /Pip/);

  const set = await botkins(["orchestration", "set", "--role", "subagent", "--provider", "p1", "--family", "model-a", "--default", "medium", "--allow", "low", "--allow", "medium"], { service });
  assert.notEqual(set.exit, 0);

  const preview = await botkins(["orchestration", "preview", "--role", "subagent", "--provider", "p1", "--model", "model-a-mini", "--effort", "max"], { service });
  assert.match(preview.out, /Runs on p1\/model-a-mini · medium · rules or_1 · max isn't allowed here\./);
  assert.deepEqual(service.calls.at(-1), ["orchestration.preview", { role: "subagent", provider: "p1", model: "model-a-mini", effort: "max" }]);

  const calls = service.calls.length;
  assert.notEqual((await botkins(["orchestration", "remove", "or_1", "--yes"], { service })).exit, 0);
  assert.equal(service.calls.length, calls);

  // From a bot's shell, writes are refused before the service is called; reading and previewing still work.
  const before = service.calls.length;
  for (const argv of [["orchestration", "set", "--default", "low"], ["orchestration", "remove", "or_1", "--yes"]]) {
    const fromBot = await botkins(argv, { service, env: { BOTKINS_BOT_SHELL: "1" } });
    assert.notEqual(fromBot.exit, 0);
  }
  assert.equal(service.calls.length, before);
  assert.equal((await botkins(["orchestration", "list"], { service, env: { BOTKINS_BOT_SHELL: "1" } })).exit, 0);
  assert.ok(calls > 0);
});
