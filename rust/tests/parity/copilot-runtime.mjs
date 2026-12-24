// A whole host has one Copilot runtime: its account calls and the requests it lends come from one process, which is
// there while Copilot is wanted, comes back when it ends, and is not there when Copilot isn't wanted. The runtime is a
// stand-in (copilot-standin.cjs) named with BOTKINS_COPILOT_BINARY, and so is the one that ships with Botkins: GitHub's own
// is never started here. The model is a scripted one on this computer, and the host's home is empty. Unix only: the
// stand-ins are scripts, and processes are counted with ps.
//
//   node --test --test-concurrency=1 copilot-runtime.mjs        (--bin-ready: the host is built already)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { buildRust, hostFor, phone, startRust } from "./lib.mjs";
import { startModel } from "./model.mjs";

if (!process.argv.includes("--bin-ready") && !process.env.BOTKINS_BIN_READY) buildRust();

const STANDIN = fileURLToPath(new URL("copilot-standin.cjs", import.meta.url));
const COPILOT = { provider: "copilot", model: "gemini-made-up" };
/** The request a new chat's name is asked with. */
const title = (text) => text.startsWith("<conversation>") && text.endsWith("Reply with the title.");
/** What the stand-in lends for an account: it must reach the model and no file. */
const lentFor = (login) => "Bearer " + ["secret", "lent", login].join("-");

/** A folder for one host with a stand-in runtime and a model, ended with the test. */
async function world(t, settings = {}, answer = () => "Hello from the plan.") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bk-copilot-")));
  const dir = join(root, "stand-in");
  mkdirSync(dir);
  const model = await startModel((text, body) => answer(text, body));
  const put = (name, value) => writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
  const configure = (more) => put("settings.json", { modelUrl: model.baseUrl.replace(/\/v1$/, ""), ...more });
  configure(settings);
  const standIn = (file) => {
    writeFileSync(file, "#!" + process.execPath + "\nrequire(" + JSON.stringify(STANDIN) + ")(" + JSON.stringify(dir) + ");\n");
    chmodSync(file, 0o755);
    return file;
  };
  const program = standIn(join(dir, "copilot"));
  // What ships with Botkins is looked for here first, and found in the checkout when it isn't here.
  const resources = join(root, "shipped");
  const modules = join(resources, "node_modules", "@microsoft");
  const target = process.platform + "-" + process.arch;
  const prebuilds = join(modules, "copilot-sdk-" + target, "prebuilds", target);
  for (const folder of [join(modules, "copilot-sdk", "dist"), prebuilds]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(modules, "copilot-sdk", "package.json"), JSON.stringify({ name: "@microsoft/copilot-sdk", version: "1.0.0" }));
  writeFileSync(join(modules, "copilot-sdk", "dist", "cliVersion.js"), 'export const COPILOT_CLI_VERSION = "1.0.998";\n');
  const shipped = standIn(join(prebuilds, "copilot-runtime"));
  const env = {
    BOTKINS_PROVIDERS: "copilot,openai-api,botkins",
    BOTKINS_COPILOT_BINARY: program,
    BOTKINS_RESOURCES: resources,
    BOTKINS_LOG: "debug",
    COPILOT_CLI_PATH: "",
    COPILOT_GITHUB_TOKEN: "",
  };
  const runtimes = (of = [program, shipped]) =>
    spawnSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" })
      .stdout.split("\n")
      .filter((line) => of.some((one) => line.includes(one)) && line.includes("--headless"))
      .map((line) => Number(line.trim().split(/\s+/)[0]));
  const lines = (name) => {
    try {
      return readFileSync(join(dir, name), "utf8").trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  const hosts = [];
  const clients = [];
  const world = {
    root, dir, model, put, configure, runtimes, program, shipped,
    starts: () => lines("starts"),
    events: () => lines("events"),
    async start() {
      const host = await startRust({ env, folder: root });
      hosts.push(host);
      return host;
    },
    /** Waits until `count` runtimes are running, and fails with how many there are. */
    /** A phone on `host`, let go of with the test. */
    async connect(host) {
      const h = await hostFor(host, model);
      clients.push(h.client);
      return h;
    },
    async phone(host) {
      const connected = await phone(host);
      clients.push(connected.client);
      return connected;
    },
    async running(count, what, ms = 10000) {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (runtimes().length === count) return runtimes();
      assert.equal(runtimes().length, count, what + "\nstand-in: " + lines("events").join(" | "));
    },
  };
  t.after(async () => {
    for (const client of clients) client.stop();
    for (const host of hosts) {
      await host.stop().catch(() => {});
      await host.kill().catch(() => {});
    }
    for (const pid of runtimes()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await model.close();
    if (!process.env.KEEP) rmSync(root, { recursive: true, force: true });
  });
  return world;
}

/** GitHub's device sign-in as a phone makes it, approved for `login`. */
async function signIn(h, w, login) {
  const { session } = await h.raw("providerSignInStart", "copilot");
  let read;
  const coded = async () => {
    read = await h.raw("providerSignInRead", session, 0);
    return read.done || JSON.stringify(read).includes("MADE-UP1");
  };
  await h.until(coded, "the one-time code", 20000).catch(() => {});
  const said = () => "\nstand-in: " + w.events().join(" | ") + "\nhost: " + h.host.log().slice(-6000);
  assert.ok(JSON.stringify(read ?? {}).includes("MADE-UP1"), "no one-time code: " + JSON.stringify(read) + said());
  w.put("approve", login);
  const over = await h.until(async () => {
    const read = await h.raw("providerSignInRead", session, 0);
    return read.done && read;
  }, "the sign-in to finish", 30000);
  assert.equal(over.error, undefined, "the sign-in as " + login);
}

const copilotOf = async (h, refresh = true) => (await h.raw("providers", refresh)).find((one) => one.id === "copilot");

async function newChat(h) {
  let bot = h.parts.bots?.find((one) => one.name === "Robin");
  if (!bot) {
    await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer the person directly.", color: "blue" });
    bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
  }
  const made = await h.raw("createChat", bot.id);
  const id = made.id ?? made;
  await h.until(() => h.chat(id), "the new chat");
  return id;
}

/** Sends to a chat and answers what the model was asked to sign with, and what the chat then says. */
async function send(h, w, id, text = "Hi") {
  const before = w.model.asked.length;
  const messages = await h.turn(id, text);
  // The message itself, not the request that names the chat: that one goes to the default model.
  const asked = w.model.asked.slice(before).filter((one) => one.last.includes(text) && !title(one.last));
  return { signed: asked.map((one) => one.headers.authorization), messages };
}

/** Sends to a chat, waits until that turn is over, however it ended, and answers its run. */
async function turnEnds(h, chat, text) {
  const runs = () => h.parts.runs?.filter((run) => run.chatId === chat) ?? [];
  const had = new Set(runs().map((run) => run.id));
  await h.raw("send", chat, text);
  try {
    return await h.until(() => runs().find((run) => !had.has(run.id) && run.status !== "Working"), "the turn to end", 60000);
  } catch (error) {
    const said = [(await h.raw("link.messages", chat, 1e6, 200)).messages, runs(), h.parts.live, h.host.log().slice(-4000)];
    throw new Error(error.message + "\n" + said.map((one) => JSON.stringify(one)).join("\n"));
  }
}

/** The files under `folder` that hold `words`, the stand-in's own left out. */
function holding(folder, words, skip) {
  const found = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (path === skip || entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) found.push(...holding(path, words, skip));
    else if (entry.isFile() && readFileSync(path).includes(words)) found.push(path);
  }
  return found;
}

test("nobody signed in: no runtime stays, and a later start runs none", { timeout: 120000 }, async (t) => {
  const w = await world(t);
  const first = await w.start();
  const h = await w.connect(first);
  const told = await copilotOf(h);
  assert.equal(told.installed, true);
  assert.equal(told.connected, false);
  await h.raw("models", { refresh: true });
  await h.raw("providerUsage", { refresh: true });
  await w.running(0, "a runtime that says nobody is signed in is stopped");
  await first.stop();
  const before = w.starts().length;
  await w.start();
  await sleep(2000);
  assert.deepEqual(w.runtimes(), [], "none at the next start");
  assert.equal(w.starts().length, before, "and none was started to find that out");
});

test("a sign-in GitHub knows of and Botkins never saw stays connected, and its runtime is kept", { timeout: 120000 }, async (t) => {
  const w = await world(t);
  // As with GitHub's own command line: nothing of it is in Botkins' folder.
  w.put("account.json", { login: "octo-cli" });
  const host = await w.start();
  await w.running(1, "asked at the first start, and kept");
  const h = await w.connect(host);
  assert.equal((await copilotOf(h)).connected, true);
  await h.raw("setModel", "global", null, COPILOT);
  assert.equal((await send(h, w, await newChat(h))).signed[0], lentFor("octo-cli"));
  await w.running(1, "still one");
});

test("status, the model list and a message use one runtime, and no file holds what it lends", { timeout: 180000 }, async (t) => {
  const w = await world(t);
  const h = await w.connect(await w.start());
  await signIn(h, w, "octo-one");
  await w.running(1, "one runtime once signed in");
  const started = w.starts().length;
  assert.equal((await copilotOf(h)).connected, true);
  const models = await h.raw("models", { refresh: true });
  assert.ok(models.some((model) => model.provider === "copilot" && model.id === COPILOT.model), "the plan's model is listed");
  await h.raw("setModel", "global", null, COPILOT);
  const { signed, messages } = await send(h, w, await newChat(h));
  assert.equal(signed[0], lentFor("octo-one"), "the model was asked with the lent header");
  assert.ok(JSON.stringify(messages).includes("Hello from the plan."));
  await w.running(1, "one runtime for the whole host");
  assert.equal(w.starts().length, started, "nothing started another: " + w.events().join(" | "));
  assert.deepEqual(holding(w.root, ["secret", "lent"].join("-"), w.dir), [], "no file holds the lent header");
  assert.ok(!h.host.log().includes(["secret", "lent"].join("-")), "nor the host's log");
});

test("two chats that send at once are both answered through the one runtime", { timeout: 180000 }, async (t) => {
  const w = await world(t, { lendMs: 300 });
  const h = await w.connect(await w.start());
  await signIn(h, w, "octo-one");
  await h.raw("setModel", "global", null, COPILOT);
  const [first, second] = [await newChat(h), await newChat(h)];
  const both = await Promise.all([send(h, w, first, "One"), send(h, w, second, "Two")]);
  for (const one of both) assert.equal(one.signed[0], lentFor("octo-one"));
  await w.running(1, "one runtime for both");
});

test("a runtime that is killed comes back with no message sent", { timeout: 180000 }, async (t) => {
  const w = await world(t);
  const h = await w.connect(await w.start());
  await signIn(h, w, "octo-one");
  const [first] = await w.running(1, "one runtime once signed in");
  process.kill(first, "SIGKILL");
  for (const end = Date.now() + 10000; Date.now() < end && !w.runtimes().some((pid) => pid !== first); ) await sleep(50);
  const [second] = await w.running(1, "it comes back by itself");
  assert.notEqual(second, first);
  // The host has it once it answers who is signed in. Killed before that, another program takes its place: the next test.
  assert.equal((await copilotOf(h)).connected, true);
  await h.until(() => w.events().includes(second + " auth.getStatus"), "the second runtime's answer");
  // Killed again at once, it still comes back: the pause grows, but from a second.
  process.kill(second, "SIGKILL");
  for (const end = Date.now() + 10000; Date.now() < end && !w.runtimes().some((pid) => pid !== second); ) await sleep(50);
  await w.running(1, "and again");
  assert.equal(w.runtimes([w.program]).length, 1, "the same program each time");
});

test("one that is killed while it starts is followed by the one that ships with Botkins", { timeout: 180000 }, async (t) => {
  const w = await world(t);
  const h = await w.connect(await w.start());
  await signIn(h, w, "octo-one");
  await h.raw("setModel", "global", null, COPILOT);
  const [first] = await w.running(1, "one runtime once signed in");
  // Long enough to be killed before it has said hello.
  w.configure({ startMs: 2000 });
  process.kill(first, "SIGKILL");
  const second = await h.until(() => w.runtimes([w.program]).find((pid) => pid !== first), "another start of the same program");
  process.kill(second, "SIGKILL");
  await h.until(() => w.runtimes([w.shipped]).length === 1, "the one that ships with Botkins");
  assert.equal((await send(h, w, await newChat(h))).signed[0], lentFor("octo-one"), "it lends for the same account");
  await w.running(1, "one runtime, whichever it is");
  assert.ok(!w.events().some((event) => event.startsWith(second + " status.get")), "the second had not started: " + w.events().join(" | "));
});

test("it comes with the host, and while it starts the account stays connected and the default stays", { timeout: 240000 }, async (t) => {
  const w = await world(t);
  const first = await w.start();
  const h = await w.connect(first);
  await signIn(h, w, "octo-one");
  await h.raw("setModel", "global", null, COPILOT);
  await first.stop();
  await w.running(0, "it ends with the host");
  // Longer than a plan screen waits for a status (8 s), and within what a start may take (15 s).
  w.configure({ startMs: 11000 });
  const again = await w.start();
  await w.running(1, "it starts with the host, with nothing asking for it", 5000);
  const client = await w.phone(again);
  const came = { ...h, ...client, host: again, raw: (method, ...args) => client.client.call(method, ...args), chat: (id) => client.parts.chats?.find((chat) => chat.id === id) };
  came.turn = async (id, text) => {
    const messages = async () => (await client.client.call("link.messages", id, 1e6, 200)).messages;
    await client.client.call("send", id, text);
    try {
      await client.until(async () => JSON.stringify(await messages()).includes("Hello from the plan."), "the reply", 60000);
    } catch (error) {
      const said = [await messages(), client.parts.runs, client.parts.live, w.model.asked.map((one) => one.last.slice(0, 80)), w.events(), again.log().slice(-4000)];
      throw new Error(error.message + "\n" + said.map((one) => JSON.stringify(one)).join("\n"));
    }
    return messages();
  };
  const told = await copilotOf(came);
  assert.equal(told.connected, true, "a connected account never looks not connected while its runtime starts: " + JSON.stringify(told));
  const { signed } = await send(came, w, await newChat(came), "Still there?");
  assert.equal(signed[0], lentFor("octo-one"), "a new chat still starts on the plan");
  await w.running(1, "still one");
});

test("the default model and the plan's models stay while the runtime comes and goes, and a sign-out moves the default", { timeout: 240000 }, async (t) => {
  const w = await world(t);
  const first = await w.start();
  const h = await w.connect(first);
  await signIn(h, w, "octo-one");
  await h.raw("setModel", "global", null, COPILOT);
  const others = (await h.raw("providers")).filter((one) => one.id !== "copilot" && one.enabled && one.connected);
  assert.ok(others.length, "another provider is connected, so there is one to move to");
  await h.until(() => h.parts.settings?.model?.provider === "copilot", "the default model");
  // Long enough for the screens to wait for its answer just when the runtime comes up.
  w.configure({ startMs: 700 });
  /** What two screens do at once, until `over`: the plans are read anew, and the models are listed. */
  const watched = async (h, what, over) => {
    let ended = false;
    let [looks, lists] = [0, 0];
    const plans = async () => {
      for (; !ended; looks++) {
        const told = await copilotOf(h);
        assert.equal(told.connected, true, what + ": " + JSON.stringify(told));
      }
    };
    const models = async () => {
      for (; !ended; lists++) {
        const list = await h.raw("models");
        assert.ok(list.some((model) => model.provider === "copilot"), what + ": the plan's models are gone from " + JSON.stringify(list.map((model) => model.id)));
      }
    };
    const end = over().finally(() => (ended = true));
    await Promise.all([plans(), models(), end]);
    assert.ok(looks && lists, what + ": both looked");
    assert.equal(h.parts.settings.model.provider, "copilot", what + ": the default model");
  };
  for (let round = 1; round <= 4; round++) {
    const [pid] = await w.running(1, "one runtime");
    await watched(h, "killed, " + round, async () => {
      process.kill(pid, "SIGKILL");
      const next = await h.until(() => w.runtimes().find((one) => one !== pid), "another runtime", 20000);
      await h.until(() => w.events().includes(next + " auth.getStatus"), "its answer", 20000);
      await sleep(300);
    });
  }
  await first.stop();
  await w.running(0, "it ends with the host");
  const again = await w.start();
  const client = await w.phone(again);
  const later = { ...client, raw: (method, ...args) => client.client.call(method, ...args) };
  await later.until(() => later.parts.settings?.model, "the settings");
  await watched(later, "a new start", async () => {
    const [pid] = await w.running(1, "its runtime");
    await later.until(() => w.events().includes(pid + " auth.getStatus"), "its answer", 20000);
    await sleep(300);
  });
  await later.raw("signOut", "copilot");
  await later.until(() => others.some((one) => one.id === later.parts.settings.model.provider), "a default model that can answer");
});

test("a sign-in while a borrow runs ends with the approved account", { timeout: 180000 }, async (t) => {
  const w = await world(t);
  const h = await w.connect(await w.start());
  await signIn(h, w, "octo-one");
  await h.raw("setModel", "global", null, COPILOT);
  const chat = await newChat(h);
  w.put("hold", "");
  const sent = send(h, w, chat, "While you sign in");
  await h.until(() => w.events().some((line) => line.endsWith(" send")), "the borrow to begin", 30000);
  await signIn(h, w, "octo-two");
  rmSync(join(w.dir, "hold"));
  const { signed } = await sent;
  assert.equal(signed.at(-1), lentFor("octo-two"), "the message held during the sign-in");
  const later = await send(h, w, await newChat(h), "And after");
  assert.equal(later.signed[0], lentFor("octo-two"), "and the next one");
  await w.running(1, "one runtime after the sign-in");
});

test("signing out leaves no runtime, and none comes back", { timeout: 180000 }, async (t) => {
  const w = await world(t);
  const first = await w.start();
  const h = await w.connect(first);
  await signIn(h, w, "octo-one");
  await w.running(1, "one runtime");
  await h.raw("signOut", "copilot");
  await w.running(0, "nothing runs for an account that is signed out");
  assert.equal((await copilotOf(h)).connected, false);
  await h.raw("models", { refresh: true });
  await first.stop();
  const before = w.starts().length;
  await w.start();
  await sleep(2000);
  assert.deepEqual(w.runtimes(), [], "nor after a restart");
  assert.equal(w.starts().length, before, "and none was started to find that out");
});

test("switched off, the runtime ends at once and nothing starts it; switched on, it is back", { timeout: 180000 }, async (t) => {
  const w = await world(t);
  const h = await w.connect(await w.start());
  await signIn(h, w, "octo-one");
  const chat = await newChat(h);
  await h.raw("setModel", "chat", chat, COPILOT);
  assert.equal((await send(h, w, chat, "Before")).signed[0], lentFor("octo-one"));
  await h.raw("setProviderEnabled", "copilot", false);
  await w.running(0, "it ends with the switch", 3000);
  const [before, asked] = [w.starts().length, w.model.asked.length];
  await copilotOf(h);
  await h.raw("models", { refresh: true });
  await h.raw("providerUsage", { refresh: true });
  await turnEnds(h, chat, "While it is off");
  assert.deepEqual(w.runtimes(), []);
  assert.equal(w.starts().length, before, "no screen and no chat started it while it was off: " + w.events().join(" | "));
  assert.deepEqual(w.model.asked.slice(asked).filter((one) => one.headers.authorization === lentFor("octo-one")), []);
  await h.raw("setProviderEnabled", "copilot", true);
  await w.running(1, "and it is back");
});

test("another account takes effect with the very next message", { timeout: 180000 }, async (t) => {
  const w = await world(t);
  const h = await w.connect(await w.start());
  await signIn(h, w, "octo-one");
  await h.raw("setModel", "global", null, COPILOT);
  const chat = await newChat(h);
  assert.equal((await send(h, w, chat, "Before")).signed[0], lentFor("octo-one"));
  await signIn(h, w, "octo-two");
  assert.equal((await send(h, w, chat, "After")).signed[0], lentFor("octo-two"), "not the headers that were still kept");
});

test("signed out, no chat goes on with the account", { timeout: 180000 }, async (t) => {
  const w = await world(t);
  const h = await w.connect(await w.start());
  await signIn(h, w, "octo-one");
  const chat = await newChat(h);
  await h.raw("setModel", "chat", chat, COPILOT);
  assert.equal((await send(h, w, chat, "Before")).signed[0], lentFor("octo-one"));
  await h.raw("signOut", "copilot");
  const before = w.model.asked.length;
  // The turn ends and says why, and nothing is asked with the old account.
  const run = await turnEnds(h, chat, "After signing out");
  assert.deepEqual(w.model.asked.slice(before).filter((one) => one.headers.authorization === lentFor("octo-one")).map((one) => one.last), []);
  assert.notEqual(run.status, "Completed");
  assert.match(run.detail ?? "", /isn't signed in/, JSON.stringify(run));
});

test("the runtime killed while a turn uses a tool: the turn goes on and nothing is sent twice", { timeout: 180000 }, async (t) => {
  const tooled = [];
  const answer = (text, body) => {
    if (title(text) || !text.includes("Use a tool")) return "Hello from the plan.";
    const done = body.messages.filter((message) => message.role === "tool").length;
    if (done) return "The tool is done.";
    tooled.push(text);
    for (const pid of w.runtimes()) process.kill(pid, "SIGKILL");
    const emote = body.tools.map((tool) => tool.function.name).find((name) => name.endsWith("emote"));
    return { tools: [{ name: emote, arguments: { expression: "wave" } }] };
  };
  const w = await world(t, {}, answer);
  const h = await w.connect(await w.start());
  await signIn(h, w, "octo-one");
  await h.raw("setModel", "global", null, COPILOT);
  const [first] = await w.running(1, "one runtime");
  const chat = await newChat(h);
  const { messages } = await send(h, w, chat, "Use a tool");
  assert.ok(JSON.stringify(messages).includes("The tool is done."), JSON.stringify(messages));
  assert.equal(tooled.length, 1, "the message was asked of the model once before its tool");
  const [second] = await w.running(1, "and another runtime came");
  assert.notEqual(second, first);
});

test("the first start after the update takes the sign-in the version before left", { timeout: 180000 }, async (t) => {
  const w = await world(t);
  // What 0.18.3 leaves: the runtime's own note of who signed in, in Botkins' Copilot folder, and no marker.
  mkdirSync(join(w.root, "data", "copilot"), { recursive: true });
  writeFileSync(join(w.root, "data", "copilot", "config.json"), '// By the runtime.\n{"lastLoggedInUser":{"host":"https://github.com","login":"octo-one"},"loggedInUsers":[{"host":"https://github.com","login":"octo-one"}]}');
  w.put("account.json", { login: "octo-one" });
  // And the folder of the second runtime it lent from, beside a folder of the person's own.
  const relay = join(w.root, "data", "copilot-relay");
  const own = join(w.root, "home", ".copilot", "config.json");
  for (const folder of [relay, join(w.root, "home", ".copilot")]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(relay, "config.json"), "{}");
  writeFileSync(own, "{}");
  const host = await w.start();
  await w.running(1, "the sign-in is taken with nothing asking for it");
  assert.ok(!existsSync(relay), "the second runtime's folder is removed");
  assert.equal(readFileSync(own, "utf8"), "{}", "the person's own Copilot folder is left alone");
  const h = await w.connect(host);
  assert.equal((await copilotOf(h)).connected, true);
  await w.running(1, "one runtime");
});

test("a host killed the hard way leaves no runtime, and a killed workspace gets one again", { timeout: 180000 }, async (t) => {
  const w = await world(t);
  // It stays when its input closes, so that only Botkins ends it.
  w.put("stubborn", "");
  const host = await w.start();
  const h = await w.connect(host);
  await signIn(h, w, "octo-one");
  const [first] = await w.running(1, "one runtime");
  const workspace = host.pid("workspace");
  process.kill(workspace, "SIGKILL");
  await host.until("a new workspace", async () => host.pid("workspace") && host.pid("workspace") !== workspace);
  for (const end = Date.now() + 20000; Date.now() < end && (w.runtimes().includes(first) || !w.runtimes().length); ) await sleep(100);
  const [second] = await w.running(1, "the new workspace has one, and the old one is gone", 20000);
  assert.notEqual(second, first);
  const supervisor = Number(spawnSync("/bin/ps", ["-o", "ppid=", "-p", String(host.pid("workspace"))], { encoding: "utf8" }).stdout.trim());
  process.kill(supervisor, "SIGKILL");
  await w.running(0, "nothing is left of it", 20000);
});
