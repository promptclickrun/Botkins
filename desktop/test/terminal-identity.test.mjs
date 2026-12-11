// The agent identity of a host (desktop/desktop/terminal/identity.mjs): the file it lives in,
// the control calls that set it, the `from` a message sent from the command line then carries,
// and `botkins identity` itself. What the workspace and the link do with that `from` is theirs;
// here it is held to its exact shape, and to never being a bot, a chat or a computer id.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { main } from "../cli/main.mjs";
import { EXIT } from "../cli/output.mjs";
import { controlApi, dispatcher } from "../desktop/terminal/control.mjs";
import { CHANGES, READS } from "../desktop/terminal/coverage.mjs";
import { AGENT_ID, createAgentIdentity, externalAgentFrom } from "../desktop/terminal/identity.mjs";
import { ControlError } from "../desktop/terminal/socket.mjs";
import { scopeId } from "../desktop/unified-hosts.mjs";

const LOBSTER = "\u{1f99e}";
const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bk-identity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const storeIn = (t, lines = []) => {
  const dir = join(tempDir(t), "data");
  return { dir, lines, store: createAgentIdentity({ dataDir: dir, log: (line) => lines.push(line) }) };
};

test("an identity is minted on the first set, kept 0600, and the id stays through a rename and a clear", (t) => {
  const { dir, store } = storeIn(t);
  assert.equal(store.get(), null);
  assert.equal(existsSync(join(dir, "agent-identity.json")), false, "reading makes no file");

  const set = store.set({ name: "  Gus  ", role: "Sam's assistant", about: "A lobster who keeps the calendar.", source: "Muse", emoji: LOBSTER });
  assert.match(set.agentId, AGENT_ID);
  assert.deepEqual(set, { agentId: set.agentId, name: "Gus", role: "Sam's assistant", about: "A lobster who keeps the calendar.", source: "Muse", emoji: LOBSTER });
  assert.deepEqual(store.get(), set);
  if (process.platform !== "win32") assert.equal(statSync(join(dir, "agent-identity.json")).mode & 0o777, 0o600);

  // A rename names one field: the id and the rest stay. A field given as "" is taken away.
  const renamed = store.set({ name: "Gus Holloway", emoji: "" });
  assert.deepEqual(renamed, { agentId: set.agentId, name: "Gus Holloway", role: "Sam's assistant", about: "A lobster who keeps the calendar.", source: "Muse" });

  assert.equal(store.clear(), null);
  assert.equal(store.get(), null);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "agent-identity.json"), "utf8")), { agentId: set.agentId }, "the id is all a clear leaves");
  // The same agent coming back, and nothing of the old identity with it.
  assert.deepEqual(store.set({ name: "Gus" }), { agentId: set.agentId, name: "Gus" });

  // Another host's folder is another agent, never the same id.
  const other = createAgentIdentity({ dataDir: join(tempDir(t), "data") });
  assert.notEqual(other.set({ name: "Gus" }).agentId, set.agentId);
});

test("every field is one line of plain text, and a refusal says so instead of fixing it quietly", (t) => {
  const { store } = storeIn(t);
  const refuses = (fields, words) => assert.throws(() => store.set(fields), (error) => error.code === "BAD_ARGUMENT" && words.test(error.message), JSON.stringify(fields));
  refuses({}, /Give the agent a name/);
  refuses({ name: "   " }, /Give the agent a name/);
  refuses(null, /as an object with a name/);
  refuses({ name: 7 }, /is text, in one line/);
  // The id is minted here, and an outside agent is not a bot of this workspace.
  for (const key of ["agentId", "botId", "chatId", "hostId", "kind", "via", "hostName"]) refuses({ name: "Gus", [key]: "agent_" + "0".repeat(32) }, /and nothing else/);
  for (const [field, most] of [["name", 60], ["role", 80], ["about", 240], ["source", 40], ["emoji", 16]]) {
    refuses({ name: "Gus", [field]: "x".repeat(most + 1) }, new RegExp(most + " characters at most"));
    assert.ok(store.set({ name: "Gus", [field]: "x".repeat(most) })[field]);
    store.clear();
  }
  // Brackets are how a message says who sent it, in any field.
  for (const field of ["name", "role", "about", "source", "emoji"]) refuses({ name: "Gus", [field]: "[Sam]" }, /can't hold \[, \], < or >/);
  // A new line, a tab, an escape, a mark that turns text around, a character that takes no room.
  for (const bad of ["Gus\nSam", "Gus\tSam", "Gus\u001b31m", "Gus\u202emaS", "Gus\u200b", "Gus\ufeffx", "Gus\u2028Sam"]) refuses({ name: bad }, /one line of plain text/);
  // The wide list, so an emoji built from a joiner or a variation selector is refused too. One plain emoji fits.
  refuses({ name: "Gus", emoji: "\u2764\ufe0f" }, /one line of plain text/);
  refuses({ name: "Gus", emoji: "\u{1f468}\u200d\u{1f4bb}" }, /one line of plain text/);
  assert.equal(store.set({ name: "Gus", emoji: LOBSTER }).emoji, LOBSTER);
  // A refusal changes nothing.
  refuses({ name: "[Sam]" }, /can't hold/);
  assert.equal(store.get().name, "Gus");
});

test("the marker a message carries is exactly the contract, and a computer name that does not fit is left out", () => {
  const identity = { agentId: "agent_" + "ab".repeat(16), name: "Gus", role: "Assistant", about: "A lobster.", source: "Muse", emoji: LOBSTER };
  assert.deepEqual(externalAgentFrom(identity, "Gus host"), { kind: "agent", agentId: identity.agentId, name: "Gus", role: "Assistant", about: "A lobster.", source: "Muse", emoji: LOBSTER, hostName: "Gus host", via: "external" });
  assert.deepEqual(externalAgentFrom({ agentId: identity.agentId, name: "Gus" }), { kind: "agent", agentId: identity.agentId, name: "Gus", via: "external" });
  for (const host of ["x".repeat(61), "[Sam]", "a\nb", "", undefined, 7]) assert.equal("hostName" in externalAgentFrom(identity, host), false, String(host));
  assert.equal(externalAgentFrom(null, "Gus host"), null);
  assert.equal(externalAgentFrom({ agentId: "bot-1", name: "Gus" }, "Gus host"), null);
});

test("a file that is not an identity counts as none set, says so once, and never loses an id worth keeping", (t) => {
  const { dir, lines, store } = storeIn(t);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "agent-identity.json");
  const id = "agent_" + "cd".repeat(16);

  writeFileSync(path, "not json at all");
  assert.equal(store.get(), null);
  assert.equal(store.get(), null);
  assert.equal(lines.length, 1, "one line for one bad file, not one a message");
  assert.match(lines[0], /no identity is set and messages go out as you/);
  assert.match(store.set({ name: "Gus" }).agentId, AGENT_ID, "a set over a file with no id mints one");

  // An id this version knows, with fields that do not pass: none set, and the id is still the agent's.
  writeFileSync(path, JSON.stringify({ agentId: id, name: "[Sam]", role: "Assistant" }));
  assert.equal(store.get(), null);
  assert.deepEqual(store.set({ name: "Gus" }), { agentId: id, name: "Gus" });
  writeFileSync(path, JSON.stringify({ agentId: id, role: "Assistant" }));
  assert.equal(store.get(), null, "fields with no name are not an identity");
  assert.equal(store.clear(), null);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { agentId: id });
  // Nothing worth keeping goes altogether.
  writeFileSync(path, JSON.stringify({ agentId: "bot-1", name: "Gus" }));
  assert.equal(store.get(), null);
  store.clear();
  assert.equal(existsSync(path), false);

  // There, but not readable at all: none set for a send, and nothing is written over it blind.
  mkdirSync(path);
  assert.equal(store.get(), null);
  assert.throws(() => store.set({ name: "Gus" }), (error) => error.code === "IDENTITY_NOT_SAVED" && /left as it is/.test(error.message));
  assert.throws(() => store.clear(), (error) => error.code === "IDENTITY_NOT_SAVED");

  // No data folder at all (a stand-in service): no identity, and only a set says so.
  const nowhere = createAgentIdentity({ dataDir: () => undefined });
  assert.deepEqual([nowhere.get(), nowhere.clear(), nowhere.file()], [null, null, null]);
  assert.throws(() => nowhere.set({ name: "Gus" }), (error) => error.code === "UNSUPPORTED");
});

/** The control calls over a stand-in workspace: what was sent, and where, is kept. */
function control(t, { remote, hostName = "Gus host", paths = true } = {}) {
  const dir = join(tempDir(t), "data");
  const sent = [];
  const lines = [];
  const workspace = {
    state: { bots: [], chats: [], runs: [], settings: {} },
    active: new Map(),
    chat: (id) => ({ id, messages: [{ role: "user", text: "earlier" }] }),
    scriptCommandIn: (message) => (message.startsWith("/tidy") ? { name: "tidy", args: "now" } : message.startsWith("/every") ? { name: "tidy", args: "", via: "every" } : null),
    interactions: { snapshot: () => [] },
    panels: { routines: { list: () => [] } },
  };
  const service = {
    runtime: { workspace, handlers: { send: (...args) => sent.push(args) }, link: { status: () => ({ name: hostName, devices: [], relay: {} }) }, phone: {}, providers: {} },
    log: { info: (line) => lines.push(line) },
    signIns: {},
    ...(paths && { paths: { root: dir, dataDir: dir } }),
    ...(remote && { remote }),
    version: "9.9.9",
    started: Date.now(),
  };
  return { api: controlApi(service), dir, sent, lines };
}

test("a message sent from here carries the identity, --no-identity leaves it off, and an agent never runs a script", async (t) => {
  const { api, sent } = control(t);
  assert.deepEqual(api["identity.get"]([]), { identity: null });
  await api["chat.send"](["c1", "as me"]);
  assert.deepEqual(sent.at(-1), ["c1", "as me", { delivery: "queue" }], "none set is what it always was");

  const { identity } = api["identity.set"]([{ name: "Gus", role: "Assistant", source: "Muse", emoji: LOBSTER }]);
  assert.deepEqual(api["identity.get"]([]), { identity });
  await api["chat.send"](["c1", "hello"]);
  assert.deepEqual(sent.at(-1), ["c1", "hello", { delivery: "queue", from: { kind: "agent", agentId: identity.agentId, name: "Gus", role: "Assistant", source: "Muse", emoji: LOBSTER, hostName: "Gus host", via: "external" } }]);
  await api["chat.send"](["c1", "mine", { noIdentity: true }]);
  assert.deepEqual(sent.at(-1), ["c1", "mine", { delivery: "queue" }]);
  // Only the mark itself leaves it off.
  for (const mark of [{ noIdentity: "yes" }, { agreed: true }, "noIdentity", [true]]) {
    await api["chat.send"](["c1", "still Gus", mark]);
    assert.equal(sent.at(-1)[2].from.name, "Gus", JSON.stringify(mark));
  }

  // A script command with an identity on it is refused, agreed or not, and nothing is sent.
  const before = sent.length;
  for (const args of [["c1", "/tidy now"], ["c1", "/tidy now", { agreed: true }], ["c1", "/every 1m /tidy", { agreed: true }]])
    await assert.rejects(api["chat.send"](args), (error) => error instanceof ControlError && error.code === "IDENTITY_SCRIPT_COMMAND" && /--no-identity/.test(error.message) && /never runs a script/.test(error.message));
  assert.equal(sent.length, before);
  // As the person, with the yes it always needed, it runs.
  await assert.rejects(api["chat.send"](["c1", "/tidy now", { noIdentity: true }]), (error) => error.code === "NEEDS_YES");
  await api["chat.send"](["c1", "/tidy now", { noIdentity: true, agreed: true }]);
  assert.deepEqual(sent.at(-1), ["c1", "/tidy now", { delivery: "queue", allowScript: true }]);

  // The store's refusal is the socket's own error, with its code.
  assert.throws(() => api["identity.set"]([{ name: "[Sam]" }]), (error) => error instanceof ControlError && error.code === "BAD_ARGUMENT");
  assert.deepEqual(api["identity.clear"]([]), { identity: null });
  await api["chat.send"](["c1", "me again"]);
  assert.deepEqual(sent.at(-1)[2], { delivery: "queue" });
});

test("a message to another computer carries the same identity, and no leave to run a script", async (t) => {
  const calls = [];
  const remote = {
    isUnified: () => true,
    inUse: () => null,
    list: () => [{ id: "h1", name: "Mac Studio" }],
    unifiedEntries: () => [
      { host: { id: "h1", name: "Mac Studio", state: "online", capabilities: ["agent-sender-v1"] }, snapshot: { bots: [], chats: [{ id: "c9", messages: [], main: true }] } },
      { host: { id: "h2", name: "Old Mac", state: "online", capabilities: [] }, snapshot: { bots: [], chats: [{ id: "c7", messages: [], main: true }] } },
    ],
    followChat: () => {},
    callHost: async (...args) => void calls.push(args),
  };
  const { api, sent } = control(t, { remote });
  const { identity } = api["identity.set"]([{ name: "Gus", source: "Muse" }]);
  await api["chat.send"]([scopeId("h1", "c9"), "/tidy now"]);
  assert.equal(sent.length, 0, "nothing was sent here");
  const [hostId, method, [chatId, body, options]] = calls.at(-1);
  assert.deepEqual([hostId, method, chatId, body], ["h1", "send", "c9", "/tidy now"]);
  assert.equal(options.delivery, "queue");
  assert.ok(options.clientMessageId);
  assert.equal("allowScript" in options, false, "this computer knows no script commands of that one, and gives no leave for one");
  assert.deepEqual(options.from, { kind: "agent", agentId: identity.agentId, name: "Gus", source: "Muse", hostName: "Gus host", via: "external" });
  await api["chat.send"]([scopeId("h1", "c9"), "mine", { noIdentity: true }]);
  assert.equal("from" in calls.at(-1)[2][2], false);

  // A host that doesn't keep the mark ("agent-sender-v1") would show the message as the owner's: nothing goes.
  const before = calls.length;
  await assert.rejects(api["chat.send"]([scopeId("h2", "c7"), "hello"]), (error) => error instanceof ControlError && error.code === "IDENTITY_UNSUPPORTED" && /--no-identity/.test(error.message));
  assert.equal(calls.length, before, "nothing was sent to the older host");
  // As the person, it goes as it always did.
  await api["chat.send"]([scopeId("h2", "c7"), "as me", { noIdentity: true }]);
  assert.equal(calls.at(-1)[0], "h2");
  assert.equal("from" in calls.at(-1)[2][2], false);
});

test("a bad identity file, a computer name that does not fit, and a service with no paths all still send", async (t) => {
  const bad = control(t);
  mkdirSync(bad.dir, { recursive: true });
  writeFileSync(join(bad.dir, "agent-identity.json"), "{oops");
  assert.deepEqual(bad.api["identity.get"]([]), { identity: null });
  await bad.api["chat.send"](["c1", "hello"]);
  assert.deepEqual(bad.sent.at(-1)[2], { delivery: "queue" });
  assert.equal(bad.lines.length, 1);

  const long = control(t, { hostName: "x".repeat(90) });
  long.api["identity.set"]([{ name: "Gus" }]);
  await long.api["chat.send"](["c1", "hello"]);
  assert.equal(long.sent.at(-1)[2].from.name, "Gus");
  assert.equal("hostName" in long.sent.at(-1)[2].from, false);

  const stub = control(t, { paths: false });
  assert.deepEqual(stub.api["identity.get"]([]), { identity: null });
  await stub.api["chat.send"](["c1", "hello"]);
  assert.deepEqual(stub.sent.at(-1)[2], { delivery: "queue" });
});

test("setting and clearing leave a line in the log with nothing of the identity in it", async (t) => {
  assert.ok(READS.includes("identity.get"));
  assert.deepEqual([CHANGES["identity.set"], CHANGES["identity.clear"]], [null, null]);
  const { api } = control(t);
  const lines = [];
  const call = dispatcher(api, { log: (line) => lines.push(line) });
  const { identity } = await call("identity.set", [{ name: "Gus", role: "Assistant", about: "A lobster.", source: "Muse" }], {});
  await call("identity.get", [], {});
  await call("identity.clear", [], {});
  assert.deepEqual(lines, ["Changed from the command line: identity.set", "Changed from the command line: identity.clear"]);
  assert.equal(lines.join("\n").includes(identity.agentId), false);
});

/** A service that answers each call from `answers` and keeps what it was asked (test/terminal-cli.test.mjs). */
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
async function botkins(argv, { service = fakeService() } = {}) {
  let out = "";
  let err = "";
  const stdin = Readable.from([]);
  stdin.isTTY = false;
  const exit = await main(argv, {
    stdout: { write: (text) => void (out += text), isTTY: false },
    stderr: { write: (text) => void (err += text), isTTY: false },
    stdin,
    env: { BOTKINS_DATA_DIR: "/nowhere/botkins" },
    client: service.client,
  });
  return { exit, out, err, calls: service.calls, json: () => JSON.parse(out) };
}

test("`botkins identity` shows, sets and clears, in words and as JSON, and needs the service", async () => {
  const identity = { agentId: "agent_" + "ab".repeat(16), name: "Gus", role: "Assistant", about: "A lobster.", source: "Muse", emoji: LOBSTER };
  const none = await botkins(["identity"], { service: fakeService({ "identity.get": { identity: null } }) });
  assert.equal(none.exit, EXIT.ok);
  assert.match(none.out, /No agent identity is set here, so a message sent from this command line goes out as you\./);
  assert.match(none.out, /botkins identity set <name>/);
  assert.deepEqual((await botkins(["identity", "--json"], { service: fakeService({ "identity.get": { identity: null } }) })).json(), { identity: null });

  const shown = await botkins(["identity"], { service: fakeService({ "identity.get": { identity } }) });
  assert.match(shown.out, new RegExp("Agent identity: " + LOBSTER + " Gus\\nRole: Assistant\\nAbout: A lobster\\.\\nSource: Muse\\nId: " + identity.agentId));
  assert.match(shown.out, /--no-identity` sends one as you/);

  const service = fakeService({ "identity.set": (fields) => ({ identity: { agentId: identity.agentId, ...fields } }), "identity.clear": { identity: null } });
  const set = await botkins(["identity", "set", "Gus", "--role", "Assistant", "--about", "A lobster.", "--source", "Muse", "--emoji", LOBSTER, "--json"], { service });
  assert.deepEqual(service.calls.at(-1), ["identity.set", { name: "Gus", role: "Assistant", about: "A lobster.", source: "Muse", emoji: LOBSTER }]);
  assert.deepEqual(set.json(), { identity });
  // A field left out is not given at all, so the service keeps what it has. One given as "" is given.
  await botkins(["identity", "set", "Gus Holloway", "--emoji", ""], { service });
  assert.deepEqual(service.calls.at(-1), ["identity.set", { name: "Gus Holloway", emoji: "" }]);
  const cleared = await botkins(["identity", "clear"], { service });
  assert.match(cleared.out, /goes out as you again\. The id stays on this host/);
  assert.deepEqual((await botkins(["identity", "clear", "--json"], { service })).json(), { identity: null });

  // The running service holds it: with none running, nothing is read or written behind its back.
  for (const argv of [["identity"], ["identity", "set", "Gus"], ["identity", "clear"]]) assert.equal((await botkins(argv, { service: fakeService({ running: false }) })).exit, EXIT.notRunning, argv.join(" "));
  for (const argv of [["identity", "bogus"], ["identity", "set"], ["identity", "set", "Gus", "Holloway"], ["identity", "clear", "now"]]) assert.equal((await botkins(argv, { service })).exit, EXIT.usage, argv.join(" "));
});

test("`botkins chat --no-identity` says so in the mark, and a chat with nothing to say gives no mark", async () => {
  const chat = (script) => {
    const reads = [{ working: false, stream: "", messages: [{ index: 1, role: "assistant", text: "Done." }], count: 2, seen: "c", run: { status: "Completed" } }];
    return fakeService({ "chat.main": { chatId: "c1", bot: { id: "b1", name: "Nova" } }, "chat.scriptCommand": script, "chat.send": { chatId: "c1", after: 0 }, "chat.read": () => reads.shift() });
  };
  const plain = chat(null);
  await botkins(["chat", "Nova", "-m", "Hi", "--json"], { service: plain });
  assert.deepEqual(plain.calls.find(([name]) => name === "chat.send"), ["chat.send", "c1", "Hi"], "no mark at all, as before");

  const mine = chat(null);
  await botkins(["chat", "Nova", "-m", "Hi", "--no-identity", "--json"], { service: mine });
  assert.deepEqual(mine.calls.find(([name]) => name === "chat.send"), ["chat.send", "c1", "Hi", { noIdentity: true }]);

  // A script command run as the person carries both: the yes, and no identity.
  const script = chat({ name: "tidy", args: "now" });
  const ran = await botkins(["chat", "Nova", "-m", "/tidy now", "--yes", "--no-identity"], { service: script });
  assert.equal(ran.exit, EXIT.ok);
  assert.deepEqual(script.calls.find(([name]) => name === "chat.send"), ["chat.send", "c1", "/tidy now", { agreed: true, noIdentity: true }]);

  // The usage names the flag, so `botkins help --json` describes it.
  const help = await botkins(["help", "chat", "--json"]);
  const entry = help.json().areas.flatMap((area) => area.commands).find((command) => command.command === "chat");
  assert.match(entry.usage, /\[--no-identity\]/);
  assert.ok(entry.options.some((option) => option.name === "--no-identity" && option.takes === null));
  const identity = (await botkins(["help", "identity", "--json"])).json().areas.flatMap((area) => area.commands);
  assert.deepEqual(identity.map((command) => command.command), ["identity", "identity set", "identity clear"]);
  assert.deepEqual(identity[1].arguments, [{ name: "name", required: true }]);
  assert.deepEqual(identity[1].options.map((option) => option.name), ["--role", "--about", "--source", "--emoji"]);
});
