// The terminal host as a running service (desktop/terminal): its control socket, and what the
// command line asks over it, against a whole workspace on the headless host. A stand-in agent
// (test/fixtures/standin-agent.mjs) is the model provider, and a stand-in phone
// (test/fixtures/phone.mjs) pairs and chats, each a real process.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readPersistedWorkspace, readPersistedWorkspaceText } from "./starter.mjs";
import { promisify } from "node:util";
import { terminalPaths } from "../desktop/terminal/paths.mjs";
import { alarmId } from "../desktop/link/phone-alarms.mjs";
import { startService } from "../desktop/terminal/serve.mjs";
import { API, controlClient, ControlError, listenControl } from "../desktop/terminal/socket.mjs";

const run = promisify(execFile);
const skip = process.platform === "win32" && "The terminal host uses Unix sockets.";
const agent = fileURLToPath(new URL("./fixtures/standin-agent.mjs", import.meta.url));
const phone = fileURLToPath(new URL("./fixtures/phone.mjs", import.meta.url));
// A socket's path must be short, and a test's own: the system's temporary folder can be long.
const tempDir = (t) => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "bk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

test("the control socket is the owner's only, answers calls, and says plainly when nothing is there", { skip }, async (t) => {
  const dir = tempDir(t);
  const socket = join(dir, "run", "botkins.sock");
  const client = controlClient(socket, { timeout: 5000 });
  await assert.rejects(client.call("status"), { code: "NOT_RUNNING", message: /Botkins isn't running here/ });
  assert.equal(await client.running(), false);
  const calls = [];
  const close = await listenControl(
    socket,
    async (method, args, { signal }) => {
      calls.push([method, args]);
      if (method === "echo") return { said: args };
      if (method === "nothing") return undefined;
      if (method === "wait") return new Promise((resolve) => signal.addEventListener("abort", () => resolve(calls.push(["abandoned"]))));
      throw new ControlError("No such call.", "UNKNOWN_METHOD");
    },
    () => ({ version: "1.2.3", pid: 42 }),
  );
  t.after(close);
  assert.equal(statSync(socket).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "run")).mode & 0o777, 0o700);
  assert.deepEqual(await client.hello(), { app: "botkins", api: API, version: "1.2.3", pid: 42 });
  assert.equal(await client.running(), true);
  assert.deepEqual(await client.call("echo", 1, "two", { three: [3] }), { said: [1, "two", { three: [3] }] });
  assert.equal(await client.call("nothing"), null);
  await assert.rejects(client.call("missing"), { name: "ControlError", code: "UNKNOWN_METHOD", message: "No such call." });
  // A second service on the same folder is refused; the first keeps its socket.
  await assert.rejects(listenControl(socket, () => {}), { code: "ALREADY_RUNNING" });
  assert.equal(await client.running(), true);
  // A caller that goes away ends its call's wait.
  await assert.rejects(controlClient(socket, { timeout: 150 }).call("wait"), { code: "TIMEOUT" });
  for (let tries = 0; tries < 50 && !calls.some(([name]) => name === "abandoned"); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(calls.some(([name]) => name === "abandoned"));
  await close();
  assert.equal(existsSync(socket), false);
  // A socket left by a service that was killed is replaced; a file in its place is not.
  const left = createServer().listen(socket);
  await new Promise((resolve) => left.once("listening", resolve));
  left.unref();
  await new Promise((resolve) => left.close(resolve));
  const again = await listenControl(socket, () => "ok");
  assert.equal(await client.call("anything"), "ok");
  await again();
  writeFileSync(socket, "not a socket");
  await assert.rejects(listenControl(socket, () => {}), { code: "SOCKET_PATH" });
  await assert.rejects(listenControl(join(dir, "x".repeat(120), "botkins.sock"), () => {}), { code: "SOCKET_PATH", message: /too long/ });
});

/** A service on a folder of its own, with the stand-in agent as its only provider. */
// The pause between the pieces of the stand-in's reply. The link sends a phone a reply's text at most
// every 200 ms (link/server.mjs, TEXT_PUMP_MS), so the reply has to last several of those for a phone
// to see it grow: about a dozen pieces, 90 ms apart.
const PIECE_MS = "90";

async function service(t, { signedIn = true, config = {} } = {}) {
  const dir = tempDir(t);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // The provider "grok" finds its tool on the PATH: the stand-in takes that name.
  writeFileSync(join(bin, "grok"), "#!/bin/sh\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(agent) + ' "$@"\n');
  chmodSync(join(bin, "grok"), 0o755);
  const env = { ...process.env, PATH: bin + delimiter + process.env.PATH, STANDIN_AGENT_HOME: join(dir, "agent"), STANDIN_AGENT_PIECE_MS: PIECE_MS };
  const before = { PATH: process.env.PATH, STANDIN_AGENT_HOME: process.env.STANDIN_AGENT_HOME, STANDIN_AGENT_PIECE_MS: process.env.STANDIN_AGENT_PIECE_MS, BOTKINS_PROVIDERS: process.env.BOTKINS_PROVIDERS };
  // The tools the service starts inherit its environment.
  Object.assign(process.env, { PATH: env.PATH, STANDIN_AGENT_HOME: env.STANDIN_AGENT_HOME, STANDIN_AGENT_PIECE_MS: PIECE_MS });
  t.after(() => {
    for (const [name, value] of Object.entries(before)) value === undefined ? delete process.env[name] : (process.env[name] = value);
  });
  if (signedIn) {
    mkdirSync(env.STANDIN_AGENT_HOME, { recursive: true });
    writeFileSync(join(env.STANDIN_AGENT_HOME, "auth"), "signed in\n");
  }
  const paths = terminalPaths({ root: join(dir, "r"), env: {} });
  const port = await freePort();
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.config, JSON.stringify({ providers: { only: ["grok"] }, link: { port, announce: false }, ...config }));
  const running = await startService({ paths, version: "9.9.9", trial: true });
  t.after(() => running.stop("the test ended"));
  const client = controlClient(paths.socket, { timeout: 40_000 });
  await client.call("providers.enable", "grok", true);
  return { dir, paths, port, running, client, env };
}

test("the service starts on its settings, keeps its folder to itself and answers the command line", { skip }, async (t) => {
  const { paths, port, client, running } = await service(t, { config: { name: "Studio server" } });
  for (const [path, mode] of [[paths.root, 0o700], [paths.runDir, 0o700], [paths.socket, 0o600], [paths.config, 0o600], [paths.logFile, 0o600], [join(paths.dataDir, "workspace.db"), 0o600], [join(paths.dataDir, "link", "link.json"), 0o600]])
    assert.equal(statSync(path).mode & 0o777, mode, path);
  const status = await client.call("status");
  assert.equal(status.running, true);
  assert.equal(status.version, "9.9.9");
  assert.equal(status.pid, process.pid);
  assert.deepEqual([status.link.enabled, status.link.listening, status.link.port, status.link.name], [true, true, port, "Studio server"]);
  assert.deepEqual(status.relay, { enabled: false, connected: false, url: "https://relay.botkins.app" });
  assert.deepEqual(status.workspace, { bots: 0, chats: 0, routines: 0, working: 0, waiting: 0 });
  assert.ok(status.memory.rssMb > 10);
  assert.equal(status.dataDir, paths.root);
  // The log says the service is up, and names no secret.
  const log = await client.call("logs.read", { tail: 20 });
  assert.ok(log.entries.some((entry) => /Ready\. Control socket/.test(entry.text)));
  // Settings: read, changed while it runs, checked whole.
  assert.equal(await client.call("config.get", "name"), "Studio server");
  assert.deepEqual(await client.call("config.set", "name", "Workshop"), { changed: ["name"], restart: [] });
  assert.equal((await client.call("status")).link.name, "Workshop");
  assert.equal(JSON.parse(readFileSync(paths.config, "utf8")).name, "Workshop");
  assert.deepEqual(await client.call("config.set", "link.announce", "true"), { changed: ["link.announce"], restart: ["link.announce"] });
  await assert.rejects(client.call("config.set", "link.port", "abc"), { code: "INVALID_CONFIG", message: /link\.port must be a whole number/ });
  await assert.rejects(client.call("config.replace", { nope: true }), { code: "INVALID_CONFIG" });
  assert.equal((await client.call("config.describe")).find((entry) => entry.key === "link.port").restart, true);
  // Phone access off and on again, from the settings.
  await client.call("config.set", "link.enabled", "false");
  assert.deepEqual([(await client.call("status")).link.enabled, (await client.call("status")).link.listening], [false, false]);
  await assert.rejects(client.call("pair.start"), { code: "LINK_OFF" });
  await assert.rejects(client.call("relay.set", true), { code: "LINK_OFF" });
  await client.call("config.set", "link.enabled", "true");
  assert.equal((await client.call("status")).link.listening, true);
  // The relay is the person's choice, saved in the settings. (A trial run keeps the connection itself off the network: nothing here leaves the computer.)
  running.runtime.link.relayOptions = null;
  await client.call("relay.set", true);
  assert.equal(JSON.parse(readFileSync(paths.config, "utf8")).relay.enabled, true);
  await client.call("relay.set", false);
  assert.equal((await client.call("relay.status")).enabled, false);
  // A paired owner's change must survive unrelated config writes and the next start.
  running.runtime.link.setRelay({ enabled: true });
  assert.equal(await client.call("config.get", "relay.enabled"), true);
  running.runtime.link.setRelay({ enabled: false });
  assert.equal(JSON.parse(readFileSync(paths.config, "utf8")).relay.enabled, false);
  // What isn't a call is said so. There is no `call` that reaches the app's own calls by name: each has a named call or a command.
  await assert.rejects(client.call("nope"), { code: "UNKNOWN_METHOD" });
  await assert.rejects(client.call("call", "cacheInfo", []), { code: "UNKNOWN_METHOD" });
  assert.deepEqual(await client.call("cache.info"), { bytes: 0, catalogs: 0 });
  assert.ok((await client.call("methods")).control.includes("bots.add"));
  await assert.rejects(client.call("update.check"), { code: "UNSUPPORTED" });
  // Asked to stop, it stops, and leaves no socket behind.
  await client.call("stop");
  await running.stop();
  assert.equal(existsSync(paths.socket), false);
  await assert.rejects(client.call("status"), { code: "NOT_RUNNING" });
});

test("bots are added, changed and removed by name, and a bot answers in a chat as its reply is written", { skip }, async (t) => {
  const { client } = await service(t);
  const providers = await client.call("providers.list", true);
  assert.deepEqual(providers.map((entry) => [entry.id, entry.enabled, entry.installed, entry.connected]), [["grok", true, true, true]]);
  assert.deepEqual((await client.call("models")).map((model) => model.ref), ["grok/standin-1"]);
  const nova = await client.call("bots.add", { name: "Nova", role: "Editor", instructions: "Be brief.", model: "grok/standin-1" });
  assert.deepEqual([nova.name, nova.role, nova.model.model, nova.chats], ["Nova", "Editor", "standin-1", 1]);
  const plain = await client.call("bots.add", { name: "Pip" });
  assert.deepEqual([plain.role, plain.instructions], ["Assistant", "Help with what you are asked, clearly and briefly."]);
  await assert.rejects(client.call("bots.add", {}), { code: "BAD_ARGUMENT" });
  await assert.rejects(client.call("bots.add", { name: "Half", model: "grok/nope" }), { code: "NOT_FOUND" });
  assert.deepEqual((await client.call("bots.list")).map((bot) => bot.name), ["Nova", "Pip"], "a bot that couldn't be given its model is not left behind");
  assert.equal((await client.call("bots.edit", "nova", { role: "Copy editor" })).role, "Copy editor");
  assert.equal((await client.call("bots.edit", nova.id, { name: "Nova II", model: "" })).model, undefined);
  // A voice of its own: what is named changes and the rest stays, "" goes back to Settings, null clears it.
  const voiced = await client.call("bots.edit", nova.id, { voice: { tts: { provider: "openai", voice: "nova", speed: 1.25 }, live: { provider: "gemini" } } });
  assert.deepEqual(voiced.voice, { tts: { provider: "openai", voice: "nova", speed: 1.25 }, live: { provider: "gemini" } });
  assert.deepEqual((await client.call("bots.edit", nova.id, { voice: { tts: { voice: "sage" }, live: { provider: "" } } })).voice, { tts: { provider: "openai", voice: "sage", speed: 1.25 } });
  assert.deepEqual((await client.call("bots.edit", nova.id, { voice: { tts: { provider: "gemini" } } })).voice, { tts: { provider: "gemini", speed: 1.25 } }, "another provider drops the old voice");
  await assert.rejects(client.call("bots.edit", nova.id, { voice: { tts: { provider: "nope" } } }), /isn't supported/);
  assert.equal((await client.call("bots.edit", nova.id, { voice: null })).voice, undefined);
  await assert.rejects(client.call("bots.get", "Nobody"), { code: "NOT_FOUND" });
  await client.call("bots.add", { name: "pip" });
  await assert.rejects(client.call("bots.get", "PIP"), { code: "AMBIGUOUS" });
  assert.deepEqual(await client.call("bots.remove", plain.id), { removed: plain.id, name: "Pip" });
  await client.call("models.default", "grok/standin-1");
  // A chat: the reply is read while it grows, then whole.
  const { chatId } = await client.call("chat.open", "Nova II");
  assert.deepEqual(await client.call("models.speed", "global", null, "fast"), { scope: "global", id: null, speed: "fast" });
  await client.call("models.speed", "bot", nova.id, "off");
  await client.call("models.speed", "chat", chatId, "ultrafast");
  await assert.rejects(client.call("models.speed", "bot", nova.id, "typo"), { code: "BAD_ARGUMENT" });
  const sent = await client.call("chat.send", chatId, "What is the capital of France?");
  const lengths = new Set();
  let view;
  for (let seen; ; ) {
    view = await client.call("chat.read", chatId, { after: sent.after + 1, wait: seen !== undefined, seen });
    seen = view.seen;
    if (view.working && view.stream) lengths.add(view.stream.length);
    if (!view.working && view.messages.some((message) => message.role === "assistant")) break;
  }
  assert.ok(lengths.size > 1, "the reply was seen growing (" + lengths.size + " lengths)");
  assert.equal(view.messages.at(-1).text, "Stand-in reply to: What is the capital of France? — this answer arrives in pieces, a few words at a time, the way a model's does.");
  assert.equal(view.run.status, "Completed");
  // Auto-summarize (on, as for anyone) named the chat from its first message: the stand-in model answered that too.
  let listed;
  for (const end = Date.now() + 10000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) {
    listed = (await client.call("chat.list", "Nova II")).map((chat) => [chat.title, chat.messages]);
    if (listed[0]?.[0] !== "What is the capital of France?") break;
  }
  assert.deepEqual(listed, [["Stand-in reply to: Reply with the title. — this answer arrives in pieces, a…", 2], ["Main chat", 0]]);
  assert.equal((await client.call("status")).workspace.chats, 3);
  // A second turn: the run a chat shows is its latest, and the list of runs has the newest first.
  const again = await client.call("chat.send", chatId, "And of Italy?");
  for (let seen; ; ) {
    view = await client.call("chat.read", chatId, { after: again.after + 1, wait: seen !== undefined, seen });
    seen = view.seen;
    if (!view.working && view.messages.some((message) => message.role === "assistant")) break;
  }
  assert.equal(view.run.title, "And of Italy?");
  assert.deepEqual((await client.call("runs.list", 5)).map((run) => [run.title, run.status, run.bot]), [["And of Italy?", "Completed", "Nova II"], ["What is the capital of France?", "Completed", "Nova II"]]);
});

test("a provider signs in from the terminal: its own sign-in is followed, and a pasted token is kept sealed", { skip }, async (t) => {
  const { client, running, paths } = await service(t, { signedIn: false });
  assert.equal((await client.call("providers.list", true))[0].connected, false);
  await assert.rejects(client.call("bots.add", { name: "Early", model: "grok/standin-1" }), { code: "NOT_FOUND" });
  // The tool's own sign-in runs in the service; what it prints comes here, and what is typed goes back.
  const { session } = await client.call("providers.login", "grok", {});
  await assert.rejects(client.call("providers.login", "grok", {}), /already in progress/);
  const events = [];
  let view;
  let typed = false;
  for (let after = 0; ; ) {
    view = await client.call("providers.login.read", session, after);
    after = view.next;
    events.push(...view.events);
    if (!typed && view.events.some((event) => event.type === "prompt")) {
      typed = true;
      await client.call("providers.login.input", session, "confirm-123");
    }
    if (view.done) break;
  }
  assert.deepEqual(events.filter((event) => event.type === "open").map((event) => event.url), ["https://example.com/device"]);
  assert.ok(events.some((event) => event.type === "output" && /enter the code STAND-1234/.test(event.text)));
  assert.deepEqual(view.result, { connected: true, account: null, plan: null });
  assert.equal(view.error, undefined);
  assert.equal((await client.call("providers.list"))[0].connected, true);
  // Nothing of a sign-in is in the log: not the page, not the code, not what was typed.
  const log = readFileSync(paths.logFile, "utf8");
  for (const secret of ["example.com/device", "STAND-1234", "confirm-123"]) assert.ok(!log.includes(secret), secret + " is in the log");
  await assert.rejects(client.call("providers.login.read", "no-such-session", 0), /That sign-in is over/);
  // A sign-in nobody finishes is cancelled, and says so.
  await run(process.execPath, [agent, "logout"], { env: { ...process.env } });
  const second = await client.call("providers.login", "grok", {});
  await client.call("providers.login.cancel", second.session);
  for (;;) {
    view = await client.call("providers.login.read", second.session, 0);
    if (view.done) break;
  }
  assert.match(view.error, /cancelled/i);
  // A token pasted for Claude Code is sealed in the vault and handed to the tool in its environment; none is ever in the config or the log.
  const signIns = running.service.signIns;
  const env = signIns.env;
  const kept = { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN };
  t.after(() => {
    for (const [name, value] of Object.entries(kept)) value === undefined ? delete env[name] : (env[name] = value);
  });
  delete env.ANTHROPIC_API_KEY;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  const vault = running.runtime.workspace.vault;
  assert.equal(signIns.hasToken("claude"), false);
  vault.put("sk-ant-oat01-fixture-token-000000000000", { label: "Claude", kind: "provider-token", owner: "terminal:provider:claude" }, "terminal-provider-claude");
  signIns.restore();
  assert.equal(signIns.hasToken("claude"), true);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "sk-ant-oat01-fixture-token-000000000000");
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  vault.put("sk-ant-api03-fixture-key-0000000000000000", {}, "terminal-provider-claude");
  signIns.restore();
  assert.deepEqual([env.ANTHROPIC_API_KEY, env.CLAUDE_CODE_OAUTH_TOKEN], ["sk-ant-api03-fixture-key-0000000000000000", undefined]);
  assert.equal(signIns.copilotGitHub(), undefined);
  vault.put("gho_fixturetoken0000000000000000000000", {}, "terminal-provider-copilot");
  assert.deepEqual(signIns.copilotGitHub(), { token: "gho_fixturetoken0000000000000000000000" });
  for (const file of [join(paths.dataDir, "vault.json"), paths.config, paths.logFile]) assert.doesNotMatch(readFileSync(file, "utf8"), /fixture-token|fixture-key|fixturetoken/, file);
  assert.doesNotMatch(readPersistedWorkspaceText(paths.dataDir), /fixture-token|fixture-key|fixturetoken/, "workspace");
  // A new token for a provider that has one kept, and a sign-out, lose the old token: the socket's own call refuses with no mark, and the token stays. With the mark, the call goes on to the provider (this stand-in has no sign-out).
  await assert.rejects(client.call("providers.login", "claude", { token: "sk-ant-oat01-another-token-00000000000" }), { code: "NEEDS_YES" });
  await assert.rejects(client.call("providers.logout", "claude"), { code: "NEEDS_YES" });
  assert.equal(signIns.token("claude"), "sk-ant-api03-fixture-key-0000000000000000");
  await assert.rejects(client.call("providers.logout", "grok", { agreed: true }), /doesn't support signing out from Botkins/);
  assert.equal(signIns.forget("claude"), true);
  assert.deepEqual([env.ANTHROPIC_API_KEY, env.CLAUDE_CODE_OAUTH_TOKEN], [undefined, undefined]);
  // What can't be a token is refused before it goes anywhere.
  await assert.rejects(client.call("providers.login", "grok", { token: "two words" }), /one word with no spaces/);
  await assert.rejects(client.call("providers.login", "grok", { token: "abc" }), /doesn't take a pasted token/);
  await assert.rejects(client.call("providers.login", "nope", {}), /Unknown model provider/);
});

test("a paired phone has its spaces on the terminal host: the built-in four, one it makes, names, reads and deletes", { skip }, async (t) => {
  const { client, dir, env } = await service(t);
  await client.call("bots.add", { name: "Nova", model: "grok/standin-1" });
  const pairing = await client.call("pair.start");
  const link = new URL(pairing.url);
  link.searchParams.set("h", "127.0.0.1:" + (await client.call("status")).link.port);
  const { stdout } = await run(process.execPath, [phone, "--link", link.href, "--via", "lan", "--save", join(dir, "pairing.json"), "--space", "Launch"], { env, timeout: 60_000 });
  const { spaces } = JSON.parse(stdout);
  assert.deepEqual(spaces, {
    capability: true,
    builtin: ["Today", "Feed", "Ideas", "Goals"],
    others: [],
    made: { sameId: true, can: "own", access: "private", pinned: true },
    read: { sameId: true, panels: 0, cards: 0, seenAt: "number" },
    refused: "Today can't be renamed.",
    left: 0,
  });
});

test("a team member has their own spaces on the terminal host, and not the owner's private one", { skip }, async (t) => {
  const { client, dir, env, paths } = await service(t);
  await client.call("bots.add", { name: "Nova", model: "grok/standin-1" });
  const address = "127.0.0.1:" + (await client.call("status")).link.port;
  const phoneDoes = async (args) => JSON.parse((await run(process.execPath, [phone, "--via", "lan", ...args], { env, timeout: 60_000 })).stdout);
  // The owner's phone pairs, makes a private space, lets the team's role use spaces, and makes an invite.
  const pairing = await client.call("pair.start");
  const link = new URL(pairing.url);
  link.searchParams.set("h", address);
  const owners = join(dir, "owner.json");
  const first = await phoneDoes(["--link", link.href, "--save", owners, "--call", JSON.stringify([["spaces.create", { name: "Owner's plan" }], ["link.team.get"]])]);
  const [plan, team] = first.calls;
  assert.match(plan, /^s_/);
  const role = team.roles.find((item) => item.id === team.groups.find((group) => group.id === "g_everyone").roleId);
  const allowed = { ...role, bots: "all", perms: { ...role.perms, today: ["view", "use", "create", "manage", "delete"] } };
  const [, invite] = (await phoneDoes(["--pairing", owners, "--call", JSON.stringify([["link.team.saveRole", allowed], ["link.team.createInvite", { groupId: "g_everyone", days: 1, maxUses: 1 }]])])).calls;
  assert.match(invite.link, /join/);
  // The member's phone asks to join; the owner's phone approves; the member then does what the owner did, as themselves.
  const members = join(dir, "member.json");
  const joining = phoneDoes(["--join", invite.link, "--host", address, "--server=" + first.device.server, "--save", members, "--name", "Avery's phone", "--space", "Launch", "--call", JSON.stringify([["spaces.read", plan], ["spaces.rename", plan, "Mine now"]])]);
  let request;
  for (let tries = 0; tries < 100 && !request; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    request = (await phoneDoes(["--pairing", owners, "--call", JSON.stringify([["link.team.get"]])])).calls[0].requests?.[0];
  }
  assert.ok(request, "the request to join reached the owner");
  await phoneDoes(["--pairing", owners, "--call", JSON.stringify([["link.team.approve", request.id]])]);
  const member = await joining;
  assert.equal(member.you.kind, "member");
  assert.deepEqual(member.spaces, {
    capability: true,
    builtin: ["Today", "Feed", "Ideas", "Goals"],
    others: [],
    made: { sameId: true, can: "own", access: "private", pinned: true },
    read: { sameId: true, panels: 0, cards: 0, seenAt: "number" },
    refused: "Today can't be renamed.",
    left: 0,
  });
  // The owner's private space is not there for the member: not in the list, not to read, not to change.
  assert.deepEqual(member.calls, [{ error: "This space no longer exists." }, { error: "This space no longer exists." }]);
  // The member's four built-in spaces are theirs, not the owner's: the app keeps one set for each person.
  const after = await phoneDoes(["--pairing", owners, "--call", JSON.stringify([["link.team.get"]])]);
  const memberId = after.calls[0].members[0].id;
  const state = readPersistedWorkspace(paths.dataDir);
  assert.deepEqual(state.spaces.filter((space) => space.builtin).map((space) => space.createdBy ?? "owner").sort(), ["owner", "owner", "owner", "owner", memberId, memberId, memberId, memberId].sort());
});

test("a phone pairs from the terminal's code, chats with a bot and is listed, renamed and removed", { skip }, async (t) => {
  const { client, dir, env } = await service(t);
  await client.call("bots.add", { name: "Nova", model: "grok/standin-1" });
  assert.deepEqual(await client.call("devices.list"), []);
  // A code that is handed on (a deployment's pairing link) stays open as long as it is asked to, within a day.
  const handed = await client.call("pair.start", { minutes: 60 });
  const left = new Date(handed.expiresAt) - Date.now();
  assert.ok(left > 59 * 60_000 && left <= 60 * 60_000, "open for an hour");
  for (const minutes of [0, 1441, 1.5, "60"]) await assert.rejects(client.call("pair.start", { minutes }), { code: "BAD_ARGUMENT" });
  assert.equal((await client.call("pair.status")).pairing.code, handed.code, "a refused request leaves the open code alone");
  const pairing = await client.call("pair.start");
  assert.ok(new Date(pairing.expiresAt) - Date.now() <= 5 * 60_000, "the link's own five minutes");
  assert.match(pairing.url, /^botkins:\/\/pair\?/);
  assert.match(pairing.code, /^[0-9A-Z]{8,}$/);
  assert.ok(pairing.qr.split("\n").length > 10, "a QR code a terminal can draw");
  assert.ok(new Date(pairing.expiresAt) > new Date());
  assert.equal((await client.call("pair.status")).pairing.code, pairing.code);
  assert.equal((await client.call("status")).link.pairing, true);
  // The phone: a process of its own, with the phone app's link client, on this computer's own address.
  const link = new URL(pairing.url);
  link.searchParams.set("h", "127.0.0.1:" + (await client.call("status")).link.port);
  const saved = join(dir, "pairing.json");
  const { stdout } = await run(process.execPath, [phone, "--link", link.href, "--via", "lan", "--save", saved, "--bot", "Nova", "--message", "Hello from the phone", "--name", "Sam's iPhone"], { env, timeout: 60_000 });
  const result = JSON.parse(stdout);
  assert.deepEqual([result.bots, result.host, result.route], [["Nova"], "terminal", "direct"]);
  assert.ok(result.chat.pieces > 1, "the phone saw the reply grow (" + result.chat.pieces + " pieces)");
  assert.equal(result.chat.reply, "Stand-in reply to: Hello from the phone — this answer arrives in pieces, a few words at a time, the way a model's does.");
  assert.equal(result.chat.status, "Completed");
  // The code worked once.
  assert.equal((await client.call("pair.status")).pairing, null);
  const [device] = await client.call("devices.list");
  assert.deepEqual([device.id, device.name, device.kind, device.platform], [result.device.id, "Sam's iPhone", "phone", "ios"]);
  const status = await client.call("status");
  assert.equal(status.link.devices, 1);
  assert.ok(status.link.traffic.calls.direct > 0);
  assert.equal(status.link.traffic.calls.relay, 0);
  assert.equal(status.link.peer.active, 0);
  assert.equal(status.workspace.chats, 2);
  assert.equal((await client.call("devices.rename", "sam's iphone", "Kitchen phone")).name, "Kitchen phone");
  await assert.rejects(client.call("devices.rename", "Nobody's", "x"), { code: "NOT_FOUND" });
  // The person behind a device is the link's own to keep: with a link that has it, it is set; without, it is said so.
  await client.call("devices.setPerson", device.id, "Sam").then(
    (named) => assert.equal(named.person, "Sam"),
    (error) => assert.equal(error.code, "UNSUPPORTED"),
  );
  // The paired phone comes back with what it kept, then is removed and can't.
  const [nova] = await client.call("bots.list");
  const main = (await client.call("chat.main", nova.id)).chatId;
  assert.notEqual(result.chat.id, main);
  const calls = [["mainChat", nova.id], ["changeMainFork", main, "reset"], ["setProactiveChatMode", "new"]];
  const again = JSON.parse((await run(process.execPath, [phone, "--pairing", saved, "--via", "lan", "--call", JSON.stringify(calls)], { env, timeout: 60_000 })).stdout);
  assert.deepEqual(again.bots, ["Nova"]);
  assert.deepEqual(again.calls, [main, main, null]);
  assert.deepEqual(await client.call("preferences.get", "proactive.chatMode"), { "proactive.chatMode": "new" });
  assert.deepEqual(await client.call("devices.remove", "Kitchen phone"), { removed: device.id, name: "Kitchen phone" });
  await assert.rejects(run(process.execPath, [phone, "--pairing", saved, "--via", "lan", "--timeout", "4"], { env, timeout: 30_000 }));
  assert.deepEqual(await client.call("devices.list"), []);
});

test("alarm control resolves one phone, enforces its switch and never logs the alarm title", { skip }, async (t) => {
  const { client, running } = await service(t);
  const host = running.runtime.link;
  const phone = host.store.addDevice({ name: "Bedroom", platform: "ios", publicKey: Buffer.alloc(32) });
  host.liveDevices = () => new Set([phone.id]);
  host.device.setSources(phone.id, { alarms: "read" });
  const title = "Private alarm title";
  const at = "2099-05-01T09:00:00+01:00";
  await assert.rejects(client.call("alarms.create", phone.id, title, at), /allow/);
  host.device.setSources(phone.id, { alarms: "interact" });
  const id = alarmId(phone.id, title, Date.parse(at), (text) => createHash("sha256").update(text).digest());
  const alarm = { id, title, at: Date.parse(at) };
  for (const [method, args, result] of [["create", [title, at], alarm], ["list", [], { alarms: [alarm] }], ["cancel", [alarm.id], { id: alarm.id, cancelled: true }]]) {
    const answer = client.call("alarms." + method, "Bedroom", ...args);
    await t.waitFor(() => assert.equal(host.device.asks().length, 1));
    const [ask] = host.device.asks();
    assert.equal(ask.tool, "phone_alarm_" + method);
    assert.equal(ask.deviceId, phone.id);
    host.device.answer(phone.id, ask.id, { ok: true, result });
    assert.deepEqual(await answer, { ...result, deviceId: phone.id });
  }
  const logs = (await client.call("logs.read", { tail: 200 })).entries.map((entry) => entry.text).join("\n");
  assert.match(logs, /Changed from the command line: alarms.create/);
  assert.ok(!logs.includes(title));
});

test("the installed CLI continues Main chat on an ACP model, compacts it and can request a separate thread", { skip }, async t => {
  const { client, paths, env } = await service(t);
  await client.call("bots.add", { name: "Nova", model: "grok/standin-1" });
  const cli = fileURLToPath(new URL("../cli/botkins.mjs", import.meta.url));
  const command = async (...words) => JSON.parse((await run(process.execPath, [cli, ...words, "--json"], { env: { ...env, BOTKINS_SOCKET: paths.socket } })).stdout);
  const { chatId } = await command("chat", "Nova", "-m", "Remember our March departure.");
  assert.equal((await command("chats", "show", chatId)).main, true);
  const result = await command("chat", "Nova", "-m", "/compact");
  assert.equal(result.chatId, chatId);
  assert.equal(result.status, "Completed");
  const fork = await command("chats", "fork", chatId, "--at", "1");
  assert.notEqual(fork.id, chatId, "a fork is a new chat");
  assert.ok(!fork.main);
  const model = await command("models", "--chat", chatId, "--model", "grok/standin-1");
  assert.equal(model.model, "standin-1");
  assert.equal((await command("chat", "Nova", "-m", "Continue our plan.")).chatId, chatId);
  const other = await command("chat", "Nova", "--new", "-m", "Another topic.");
  assert.notEqual(other.chatId, chatId);
  assert.ok(!(await command("chats", "show", other.chatId)).main);
});
