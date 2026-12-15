// End-to-end regression test for a terminal host with zero local bots and zero signed-in local
// model providers operating an online paired remote terminal host in unified and focused views.
// Covers issue #807: chat -m reply capture (new + follow-up + paginated + failure + disconnect),
// remote chat listing/show/messages, focused view bot/chat counts and commands, and doctor parity.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { main } from "../cli/main.mjs";
import { examine } from "../cli/commands/service.mjs";
import { EXIT } from "../cli/output.mjs";
import { render } from "../cli/tui/view.mjs";
import { terminalPaths } from "../desktop/terminal/paths.mjs";
import { startService } from "../desktop/terminal/serve.mjs";
import { controlClient } from "../desktop/terminal/socket.mjs";
import { createRemoteControl, isNoRunSlashCommand } from "../desktop/terminal/control-remote.mjs";
import { ControlError } from "../desktop/terminal/socket.mjs";
import { scopeId } from "../desktop/unified-hosts.mjs";

const skip = process.platform === "win32" && "The terminal host runs on Linux and macOS.";
const agent = fileURLToPath(new URL("./fixtures/standin-agent.mjs", import.meta.url));

const tempDir = (t) => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "bk-rmt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const freePort = () =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const until = async (label, fn, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error("Timed out waiting for: " + label + (lastError ? " (" + lastError.message + ")" : ""));
};

const cliFor = (client, env = {}) => async (argv, { input = "", tty = false } = {}) => {
  let out = "";
  let err = "";
  const stdin = Readable.from(input ? [input] : []);
  stdin.isTTY = tty;
  const sink = (take) => new Writable({ write: (chunk, _enc, done) => (take(String(chunk)), done()) });
  const exit = await main(argv, {
    stdout: sink((text) => void (out += text)),
    stderr: sink((text) => void (err += text)),
    stdin,
    env,
    client,
  });
  return { exit, out, err, json: () => JSON.parse(out) };
};

/**
 * Starts two real terminal host services:
 *  - `cloud`: runs the stand-in model provider (`grok`) with two bots (Orbit, Nova).
 *  - `clientHost`: runs with ZERO local bots and ZERO signed-in local providers, paired to `cloud`.
 */
async function startPairedHosts(t, { pieceMs = "40", cloudSignedIn = true } = {}) {
  const dir = tempDir(t);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "grok"), "#!/bin/sh\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(agent) + ' "$@"\n');
  chmodSync(join(bin, "grok"), 0o755);

  const cloudAgentHome = join(dir, "cloud-agent");
  if (cloudSignedIn) {
    mkdirSync(cloudAgentHome, { recursive: true });
    writeFileSync(join(cloudAgentHome, "auth"), "signed in\n");
  }

  const before = {
    PATH: process.env.PATH,
    STANDIN_AGENT_HOME: process.env.STANDIN_AGENT_HOME,
    STANDIN_AGENT_PIECE_MS: process.env.STANDIN_AGENT_PIECE_MS,
  };
  Object.assign(process.env, {
    PATH: bin + delimiter + process.env.PATH,
    STANDIN_AGENT_HOME: cloudAgentHome,
    STANDIN_AGENT_PIECE_MS: pieceMs,
  });
  t.after(() => {
    for (const [k, v] of Object.entries(before)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  });

  // 1. Remote "Cloud Host" with stand-in provider and two bots.
  const cloudPaths = terminalPaths({ root: join(dir, "c"), env: {} });
  mkdirSync(cloudPaths.root, { recursive: true });
  const cloudPort = await freePort();
  writeFileSync(
    cloudPaths.config,
    JSON.stringify({ name: "Cloud Host", providers: { only: ["grok"] }, link: { port: cloudPort, announce: false, addresses: ["127.0.0.1"] } }),
  );
  const cloudService = await startService({ paths: cloudPaths, version: "9.9.9", trial: true, reach: false });
  t.after(() => cloudService.stop("test ended"));
  const cloudControl = controlClient(cloudPaths.socket, { timeout: 40_000 });
  await cloudControl.call("providers.enable", "grok", true);
  const orbit = await cloudControl.call("bots.add", { name: "Orbit", role: "Helper" });
  const nova = await cloudControl.call("bots.add", { name: "Nova", role: "Coder" });

  // 2. Local "Client Host" with NO local bots and NO signed-in providers (providers: only: []).
  const localPaths = terminalPaths({ root: join(dir, "l"), env: {} });
  mkdirSync(localPaths.root, { recursive: true });
  const localPort = await freePort();
  writeFileSync(
    localPaths.config,
    JSON.stringify({ name: "Client Host", providers: { only: [] }, link: { port: localPort, announce: false } }),
  );
  const localService = await startService({ paths: localPaths, version: "9.9.9", trial: true, reach: false });
  t.after(() => localService.stop("test ended"));
  const localControl = controlClient(localPaths.socket, { timeout: 40_000 });

  // Pair Client Host to Cloud Host over the real encrypted Link protocol.
  const pairing = await cloudControl.call("pair.start");
  const paired = await localService.service.remote.pair({ link: pairing.url, name: "Client Host" });
  const cloudHostId = paired.id;

  const botkins = cliFor(localControl, { BOTKINS_DATA_DIR: localPaths.root });
  return {
    dir,
    cloudAgentHome,
    cloudPaths,
    localPaths,
    cloudService,
    localService,
    cloudControl,
    localControl,
    cloudHostId,
    orbit,
    nova,
    botkins,
  };
}

test("chats stop reaches an external request on its paired host without a streaming run", { skip }, async t => {
  const { cloudService, cloudHostId, botkins } = await startPairedHosts(t);
  const ws = cloudService.runtime.workspace;
  const principals = ws.inbox.principals;
  const all = { mode: "all", ids: [] };
  const { code } = principals.createInvitation({ roleId: "xt_messenger", overrides: {
    bots: { view: all, send: all, receive: all }, resources: { tasks: { ...all, actions: ["read", "write"] } },
  } }, principals.ownerActor());
  const { principalId } = principals.enroll(code, { name: "Partner", role: "Partner", source: "test" });
  const task = ws.tasks.get(ws.tasks.save({ title: "Remote draft", assignee: { kind: "external", id: principalId }, status: "ready" }));
  ws.tasks.tick();
  const chatId = scopeId(cloudHostId, task.chatId);
  await botkins(["hosts", "unified", "on"]);
  await until("external chat synced", async () => (await botkins(["chats", "list", "--json"])).json().some(c => c.id === chatId));
  const result = await botkins(["chats", "stop", chatId, "--json"]);
  assert.equal(result.exit, 0, result.err);
  assert.equal(result.json().stopped, true);
  assert.equal(task.status, "blocked");
  const { botId, requestId } = task.externalDispatch;
  assert.equal(ws.inbox.service.host.wait(principalId, botId, requestId).state, "cancelled");
});

test("no-local-bots terminal host operates paired remote host end-to-end in unified and focused views", { skip }, async (t) => {
  const { cloudHostId, orbit, nova, botkins, localControl, localPaths, cloudService } = await startPairedHosts(t);

  // Sanity: local host truly has 0 local bots.
  assert.deepEqual((await botkins(["bots", "list", "--json"])).json(), []);

  // ── 1. Unified view ──
  const unifiedOn = await botkins(["hosts", "unified", "on", "--json"]);
  assert.equal(unifiedOn.exit, EXIT.ok, unifiedOn.err);
  assert.equal(unifiedOn.json().unified, true);

  await until("Cloud Host online with 2 bots in unified view", async () => {
    const status = await localControl.call("hosts.status");
    const host = status.hosts.find((h) => h.id === cloudHostId);
    return host?.state === "online" && host.bots === 2;
  });

  // bots list shows remote bots with HOST column and scoped IDs.
  const botsText = await botkins(["bots", "list"]);
  assert.equal(botsText.exit, EXIT.ok, botsText.err);
  assert.match(botsText.out, /HOST/);
  assert.match(botsText.out, /Orbit/);
  assert.match(botsText.out, /Cloud Host/);

  const scopedOrbitId = scopeId(cloudHostId, orbit.id);
  const botsJson = (await botkins(["bots", "list", "--json"])).json();
  assert.equal(botsJson.length, 2);
  assert.ok(botsJson.some((b) => b.id === scopedOrbitId && b.hostId === cloudHostId && b.hostName === "Cloud Host"));

  // chat -m (--new, --json) waits for the remote streaming turn and captures the full reply.
  const firstTurn = await botkins(["chat", scopedOrbitId, "--new", "--json", "-m", "Ping from terminal"]);
  assert.equal(firstTurn.exit, EXIT.ok, firstTurn.err);
  const firstPayload = firstTurn.json();
  assert.equal(firstPayload.status, "Completed");
  assert.ok(firstPayload.chatId.startsWith("rh~"), "scoped chat id returned: " + firstPayload.chatId);
  assert.match(firstPayload.reply, /Ping from terminal/, "reply must capture the remote bot's actual text, never empty");

  // Follow-up in the same remote chat (--chat, text mode) prints the follow-up reply.
  const followUp = await botkins(["chat", scopedOrbitId, "--chat", firstPayload.chatId, "-m", "Second message"]);
  assert.equal(followUp.exit, EXIT.ok, followUp.err);
  assert.match(followUp.out, /Second message/);

  // chats list in unified view lists remote chats with HOST column and accurate message count.
  const chatsText = await botkins(["chats", "list"]);
  assert.equal(chatsText.exit, EXIT.ok, chatsText.err);
  assert.match(chatsText.out, /HOST/);
  assert.match(chatsText.out, /Cloud Host/);
  assert.match(chatsText.out, new RegExp(firstPayload.chatId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  const chatsJson = (await botkins(["chats", "list", "--json"])).json();
  const listedRemoteChat = chatsJson.find((c) => c.id === firstPayload.chatId);
  assert.ok(listedRemoteChat, "remote chat must appear in `chats list`");
  assert.equal(listedRemoteChat.hostId, cloudHostId);
  assert.equal(listedRemoteChat.hostName, "Cloud Host");
  assert.equal(listedRemoteChat.messages, 4);

  // chats show resolves the scoped remote chat ID and shows Host + latestTurn.
  const shownText = await botkins(["chats", "show", firstPayload.chatId]);
  assert.equal(shownText.exit, EXIT.ok, shownText.err);
  assert.match(shownText.out, /Host: Cloud Host/);
  const shownJson = (await botkins(["chats", "show", firstPayload.chatId, "--json"])).json();
  assert.equal(shownJson.id, firstPayload.chatId);
  assert.equal(shownJson.hostName, "Cloud Host");
  assert.equal(shownJson.latestTurn?.status, "Completed");

  // chats messages resolves the scoped remote chat ID and returns all messages via link.messages
  // (even when the chat is NOT watched by the link client!).
  const unwatched = await botkins(["chat", scopeId(cloudHostId, nova.id), "--new", "--json", "-m", "Unwatched check"]);
  assert.equal(unwatched.exit, EXIT.ok, unwatched.err);
  const msgsRes = await botkins(["chats", "messages", firstPayload.chatId, "--json"]);
  assert.equal(msgsRes.exit, EXIT.ok, msgsRes.err);
  const msgs = msgsRes.json();
  assert.equal(msgs.chatId, firstPayload.chatId);
  assert.equal(msgs.hostName, "Cloud Host");
  assert.equal(msgs.count, 4);
  assert.equal(msgs.messages.length, 4);
  assert.deepEqual(msgs.messages.map((m) => [m.index, m.role]), [[0, "user"], [1, "assistant"], [2, "user"], [3, "assistant"]]);
  assert.match(msgs.messages[1].text, /Ping from terminal/);
  assert.match(msgs.messages[3].text, /Second message/);

  // chats rename and chats flags work on remote chats too.
  const renamed = await botkins(["chats", "rename", firstPayload.chatId, "Remote Alpha"]);
  assert.equal(renamed.exit, EXIT.ok, renamed.err);
  const flagged = await botkins(["chats", "flags", firstPayload.chatId, "--pin", "--json"]);
  assert.equal(flagged.exit, EXIT.ok, flagged.err);
  assert.equal(flagged.json().pinned, true);

  // ── 2. Long remote chat (>60 messages, paginated) still captures new reply with real indices ──
  const rawChatId = firstPayload.chatId.split("~").slice(2).join("~");
  const remoteChatObj = cloudService.runtime.workspace.chat(rawChatId);
  for (let i = 0; i < 70; i++) {
    remoteChatObj.messages.push({ role: i % 2 === 0 ? "user" : "assistant", text: "filler " + i, time: Date.now() });
  }
  cloudService.runtime.workspace.save();
  await until("synced updated count > 70", async () => {
    const c = (await botkins(["chats", "show", firstPayload.chatId, "--json"])).json();
    return c.messages >= 74;
  });
  const pagedTurn = await botkins(["chat", scopedOrbitId, "--chat", firstPayload.chatId, "--json", "-m", "Paginated follow up"]);
  assert.equal(pagedTurn.exit, EXIT.ok, pagedTurn.err);
  assert.equal(pagedTurn.json().status, "Completed");
  assert.match(pagedTurn.json().reply, /Paginated follow up/);

  // ── 3. Focused view (`botkins hosts focus "Cloud Host"`) ──
  const focused = await botkins(["hosts", "focus", "Cloud Host", "--json"]);
  assert.equal(focused.exit, EXIT.ok, focused.err);
  assert.equal(focused.json().unified, false);
  assert.equal(focused.json().using?.id, cloudHostId);

  await until("focused Cloud Host online with 2 bots in hosts list", async () => {
    const status = (await botkins(["hosts", "list", "--json"])).json();
    const host = status.hosts.find((h) => h.id === cloudHostId);
    return host?.current === true && host?.state === "online" && host?.bots === 2;
  });

  const hostsFocusedText = await botkins(["hosts", "list"]);
  assert.equal(hostsFocusedText.exit, EXIT.ok, hostsFocusedText.err);
  assert.match(hostsFocusedText.out, /View: Focused on Cloud Host/);
  assert.match(hostsFocusedText.out, /Cloud Host \(focused\).*online.*2/);

  // bots list in focused view shows Cloud Host's 2 bots (raw IDs, hostName set).
  const focusedBots = await botkins(["bots", "list", "--json"]);
  assert.equal(focusedBots.exit, EXIT.ok, focusedBots.err);
  assert.equal(focusedBots.json().length, 2);
  assert.ok(focusedBots.json().some((b) => b.id === orbit.id && b.name === "Orbit" && b.hostName === "Cloud Host"));

  // chats list, show, and messages work in focused view with raw IDs.
  const focusedChats = (await botkins(["chats", "list", "--json"])).json();
  assert.ok(focusedChats.some((c) => c.id === rawChatId && c.hostName === "Cloud Host"));
  const focusedMsgs = (await botkins(["chats", "messages", rawChatId, "--last", "2", "--json"])).json();
  assert.equal(focusedMsgs.chatId, rawChatId);
  assert.equal(focusedMsgs.messages.length, 2);
  assert.match(focusedMsgs.messages[1].text, /Paginated follow up/);

  // chat -m works directly by bot name in focused view.
  const focusedTurn = await botkins(["chat", "Orbit", "--new", "--json", "-m", "Hello in focused mode"]);
  assert.equal(focusedTurn.exit, EXIT.ok, focusedTurn.err);
  assert.equal(focusedTurn.json().status, "Completed");
  assert.equal(focusedTurn.json().chatId.startsWith("rh~"), false);
  assert.match(focusedTurn.json().reply, /Hello in focused mode/);

  // status in focused view reflects Cloud Host's counts and `using`.
  const focusedStatus = (await botkins(["status", "--json"])).json();
  assert.equal(focusedStatus.using?.id, cloudHostId);
  assert.equal(focusedStatus.workspace.bots, 2);

  // ── 4. Doctor alignment on no-local-provider terminal host with paired remote host ──
  const doctorReport = await examine({
    paths: localPaths,
    client: localControl,
    env: {},
    fetcher: async () => ({ status: 200 }),
    freePort: async () => true,
    node: "24.1.0",
  });
  assert.equal(
    doctorReport.desktopOnly.some((item) => /another computer/i.test(item)),
    false,
    "doctor must not claim using another computer is unavailable on a terminal host",
  );
  const providerCheck = doctorReport.checks.find((entry) => entry.name === "Model providers");
  assert.equal(providerCheck?.ok, null, "no local provider with paired remote host is a note, not a failure");
  assert.match(providerCheck?.detail ?? "", /paired computer/);

  // ── 5. Returning to local focus refuses stale scoped IDs clearly ──
  const backLocal = await botkins(["hosts", "focus", "local", "--json"]);
  assert.equal(backLocal.exit, EXIT.ok, backLocal.err);
  assert.equal(backLocal.json().using, null);
  const staleRead = await botkins(["chats", "show", firstPayload.chatId]);
  assert.equal(staleRead.exit, EXIT.failed);
  assert.match(staleRead.err, /Unified view is off/);
});

test("remote chat -m reports truthful failure when remote turn fails or remote host goes offline", { skip }, async (t) => {
  // 1. Remote provider is signed out: turn fails on Cloud Host -> CLI returns non-Completed status and exit 1.
  const failed = await startPairedHosts(t, { cloudSignedIn: false });
  await failed.botkins(["hosts", "unified", "on"]);
  await until("Cloud Host online", async () => {
    const status = await failed.localControl.call("hosts.status");
    return status.hosts.find((h) => h.id === failed.cloudHostId)?.state === "online";
  });
  const scopedOrbit = scopeId(failed.cloudHostId, failed.orbit.id);
  const failedTurn = await failed.botkins(["chat", scopedOrbit, "--new", "--json", "-m", "Should fail"]);
  assert.equal(failedTurn.exit, EXIT.failed, "failed remote turn must exit non-zero");
  const failedBody = failedTurn.json();
  assert.notEqual(failedBody.status, "Completed", "failed remote turn must never report Completed");
  assert.ok(failedBody.detail || failedBody.error, "failure should include detail or error");

  // 2. Remote host goes offline mid-turn (slow streaming turn): CLI fails truthfully with OFFLINE error, never empty Completed.
  const slow = await startPairedHosts(t, { pieceMs: "300", cloudSignedIn: true });
  await slow.botkins(["hosts", "unified", "on"]);
  await until("slow Cloud Host online", async () => {
    const status = await slow.localControl.call("hosts.status");
    return status.hosts.find((h) => h.id === slow.cloudHostId)?.state === "online";
  });
  const slowOrbit = scopeId(slow.cloudHostId, slow.orbit.id);
  const pendingChat = slow.botkins(["chat", slowOrbit, "--new", "--json", "-m", "Mid turn drop"]);
  // The turn is active before the stand-in starts. Disconnect only once it is streaming.
  await until("remote reply streaming", () => Object.values(slow.cloudService.runtime.workspace.snapshot().streams).some(Boolean));
  await slow.cloudService.stop("simulated disconnect");
  const dropped = await pendingChat;
  assert.equal(dropped.exit, EXIT.failed, "dropped remote host must fail with non-zero exit");
  assert.match(dropped.err + dropped.out, /offline|disconnected|not connected|can't be reached/i);
});

test("remote chats support queued sends, >4 concurrent turns, react, export, read --bot, TUI read, slash commands, and safe bots.edit refusal", { skip }, async (t) => {
  const { dir, cloudHostId, orbit, nova, botkins, localControl, localService, cloudService } = await startPairedHosts(t, { pieceMs: "30" });
  await botkins(["hosts", "unified", "on"]);
  await until("Cloud Host online", async () => {
    const status = await localControl.call("hosts.status");
    return status.hosts.find((h) => h.id === cloudHostId)?.state === "online";
  });
  const scopedOrbit = scopeId(cloudHostId, orbit.id);
  const scopedNova = scopeId(cloudHostId, nova.id);

  // 1. Queued send while remote chat is busy: second turn returns ONLY its own reply.
  const opened = await localControl.call("chat.open", scopedOrbit);
  const firstBusy = botkins(["chat", scopedOrbit, "--chat", opened.chatId, "--json", "-m", "Busy first turn"]);
  await until("first turn active on Cloud Host", () => cloudService.runtime.workspace.active.size > 0);
  const secondQueued = botkins(["chat", scopedOrbit, "--chat", opened.chatId, "--json", "-m", "Queued second turn"]);
  const [res1, res2] = await Promise.all([firstBusy, secondQueued]);
  assert.equal(res1.exit, EXIT.ok, res1.err);
  assert.equal(res2.exit, EXIT.ok, res2.err);
  assert.match(res1.json().reply, /Busy first turn/);
  assert.match(res2.json().reply, /Queued second turn/);
  assert.doesNotMatch(res2.json().reply, /Busy first turn/);

  // 2. TUI-style `chat.read` without `clientMessageId` preserves user + assistant history.
  const tuiView = await localControl.call("chat.read", opened.chatId, { after: 0 });
  assert.ok(tuiView.messages.some((m) => m.role === "user"), "TUI read must keep user messages");
  assert.ok(tuiView.messages.some((m) => m.role === "assistant"), "TUI read must keep assistant messages");

  // 3. >4 concurrent remote chats (exceeds WATCHED = 4): every turn completes with its real reply.
  const five = await Promise.all(
    [1, 2, 3, 4, 5].map((n) => botkins(["chat", n % 2 ? scopedOrbit : scopedNova, "--new", "--json", "-m", "Concurrent turn #" + n])),
  );
  for (let i = 0; i < five.length; i++) {
    assert.equal(five[i].exit, EXIT.ok, five[i].err);
    assert.equal(five[i].json().status, "Completed");
    assert.match(five[i].json().reply, new RegExp("Concurrent turn #" + (i + 1)));
  }

  // 4. Remote `chats react` resolves real message timestamp instead of failing with time = null.
  const reactRes = await botkins(["chats", "react", opened.chatId, "1", "👍", "--json"]);
  assert.equal(reactRes.exit, EXIT.ok, reactRes.err);
  assert.equal(reactRes.json().emoji, "👍");

  // 5. Remote `chats export --json` and `--output` work cleanly with `transcript` metadata.
  const exportJson = await botkins(["chats", "export", opened.chatId, "--json"]);
  assert.equal(exportJson.exit, EXIT.ok, exportJson.err);
  assert.equal(exportJson.json().id, opened.chatId);
  assert.ok(exportJson.json().count >= 4);
  assert.match(exportJson.json().text, /Queued second turn/);
  const exportPath = join(dir, "remote-export.md");
  const exportFile = await botkins(["chats", "export", opened.chatId, "--output", exportPath]);
  assert.equal(exportFile.exit, EXIT.ok, exportFile.err);
  assert.match(exportFile.out, /Saved \d+ messages of/);
  assert.match(readFileSync(exportPath, "utf8"), /Queued second turn/);

  // 6. `chats read --bot Orbit` resolves bare remote bot name in unified mode.
  await botkins(["chats", "flags", opened.chatId, "--unread"]);
  await until("unread synced", async () => (await botkins(["chats", "show", opened.chatId, "--json"])).json().unread === true);
  const markedRead = await botkins(["chats", "read", "--bot", "Orbit", "--json"]);
  assert.equal(markedRead.exit, EXIT.ok, markedRead.err);
  assert.ok(markedRead.json().ids.includes(opened.chatId));

  // 7. Slash command precision: `/new` in a non-main remote chat starts a real turn and returns its reply.
  assert.equal(isNoRunSlashCommand("/new", false), false);
  assert.equal(isNoRunSlashCommand("/new", true), true);
  assert.equal(isNoRunSlashCommand("/new extra", true), false);
  assert.equal(isNoRunSlashCommand("/reload-tools extra", false), false);
  assert.equal(isNoRunSlashCommand("/reload-tools", false), true);
  assert.equal(isNoRunSlashCommand("/cost", false), true);
  assert.equal(isNoRunSlashCommand("/cost a b", false), false);
  const slashTurn = await botkins(["chat", scopedOrbit, "--new", "--json", "-m", "/new"]);
  assert.equal(slashTurn.exit, EXIT.ok, slashTurn.err);
  assert.match(slashTurn.json().reply, /\/new/);

  // 8. `bots.edit` and `bots.remove` refuse remote bots clearly instead of hitting a local bot or crashing.
  const editRemote = await botkins(["bots", "edit", scopedOrbit, "--role", "Changed"]);
  assert.equal(editRemote.exit, EXIT.failed);
  assert.match(editRemote.err, /isn't supported from this terminal yet/);
  const editByName = await botkins(["bots", "edit", "Orbit", "--role", "Changed"]);
  assert.equal(editByName.exit, EXIT.failed);
  assert.match(editByName.err, /isn't supported from this terminal yet/);

  // 9. `ensureFocusedReady` throws a clean ControlError (never TypeError) when focus leaves mid-connect.
  let usingHost = { id: "h1", name: "Cloud", state: "connecting" };
  let rev = 0;
  const control = createRemoteControl({
    service: {
      remote: {
        isUnified: () => false,
        inUse: () => usingHost,
        parts: {},
        snapshot: () => ({}),
        list: () => [],
      },
      revision: () => rev,
      waitForChange: async () => {
        usingHost = null;
        rev++;
        return { revision: rev };
      },
    },
    workspace: { state: { settings: {} } },
    link: { status: () => ({ name: "Local" }) },
  });
  await assert.rejects(control.ensureFocusedReady(), (err) => err instanceof ControlError && err.code === "UNAVAILABLE");

  // 10. `doctor` keeps `Model providers` as FAIL when all paired hosts are revoked.
  const revokedDoc = await examine({
    paths: localService.paths,
    client: {
      running: async () => true,
      call: async () => ({
        version: "9.9.9",
        node: "24.1.0",
        link: { enabled: true, listening: true, port: 47610, locked: false },
        relay: { enabled: false, connected: false, url: "https://relay.botkins.app" },
        vault: { locked: false },
        secrets: { source: "file", where: "file" },
        providers: [],
        hosts: [{ id: cloudHostId, name: "Cloud Host", state: "revoked", current: false, included: true }],
        unified: true,
        desktopOnly: [],
      }),
    },
    env: {},
    fetcher: async () => ({ status: 200 }),
    freePort: async () => true,
    node: "24.1.0",
  });
  assert.equal(revokedDoc.checks.find((c) => c.name === "Model providers")?.ok, false);
});

test("an external agent identity set on the client host crosses the real link, queue and all", { skip }, async (t) => {
  // A slower stand-in reply, so the second message really waits in the remote chat's queue
  // while the first turn runs, instead of arriving after it.
  const { cloudHostId, orbit, botkins, localControl, cloudService } = await startPairedHosts(t, { pieceMs: "150" });
  await botkins(["hosts", "unified", "on"]);
  await until("Cloud Host online", async () => {
    const status = await localControl.call("hosts.status");
    return status.hosts.find((h) => h.id === cloudHostId)?.state === "online";
  });

  // The identity is set on the client host only, through its own command line. The id is
  // minted there; nothing about Gus is told to Cloud Host before the message itself.
  const set = await botkins([
    "identity", "set", "Gus",
    "--role", "Sam's personal assistant",
    "--about", "An agent in Muse, asking from outside Botkins.",
    "--source", "Muse",
    "--emoji", "🦞",
    "--json",
  ]);
  assert.equal(set.exit, EXIT.ok, set.err);
  const { identity } = set.json();
  assert.match(identity.agentId, /^agent_[0-9a-f]{32}$/);
  // The whole marker a message may carry: no botId, chatId or hostId, so nothing in it can
  // be read as a bot of Cloud Host's workspace or as the owner.
  const expectedFrom = {
    kind: "agent",
    agentId: identity.agentId,
    name: "Gus",
    role: "Sam's personal assistant",
    about: "An agent in Muse, asking from outside Botkins.",
    source: "Muse",
    emoji: "🦞",
    hostName: "Client Host",
    via: "external",
  };

  // Two `chat -m` sends to the scoped remote bot: the first runs, the second is sent while
  // Cloud Host is busy and waits its turn there.
  const scopedOrbit = scopeId(cloudHostId, orbit.id);
  const opened = await localControl.call("chat.open", scopedOrbit);
  assert.ok(opened.chatId.startsWith("rh~"), "scoped chat id opened: " + opened.chatId);
  const rawChatId = opened.chatId.split("~").slice(2).join("~");
  const firstTurn = botkins(["chat", scopedOrbit, "--chat", opened.chatId, "--json", "-m", "Identity crosses the link"]);
  await until("first turn active on Cloud Host", () => cloudService.runtime.workspace.active.size > 0);
  const queuedTurn = botkins(["chat", scopedOrbit, "--chat", opened.chatId, "--json", "-m", "Queued identity follow-up"]);
  // Seen waiting on Cloud Host, marker and all, not merely sent second and hoped about.
  const waiting = await until("second message queued on Cloud Host", () =>
    cloudService.runtime.workspace.queues.get(rawChatId)?.find((item) => item.text === "Queued identity follow-up"),
  );
  assert.deepEqual(waiting.from, expectedFrom);
  const [first, queued] = await Promise.all([firstTurn, queuedTurn]);

  // Each send captures its own reply, and the stand-in echoes the speaker line it was given,
  // so the bot was told Gus wrote it rather than reading the bare words as the owner's.
  assert.equal(first.exit, EXIT.ok, first.err);
  assert.equal(first.json().status, "Completed");
  assert.match(first.json().reply, /\[Gus\] Identity crosses the link/);
  assert.equal(queued.exit, EXIT.ok, queued.err);
  assert.equal(queued.json().status, "Completed");
  assert.match(queued.json().reply, /\[Gus\] Queued identity follow-up/);
  assert.doesNotMatch(queued.json().reply, /Identity crosses the link/);

  // What Cloud Host itself stored, read on Cloud Host: both messages kept the marker whole
  // (the queued one through the queue), neither gained an author, and both replies are there.
  const stored = cloudService.runtime.workspace.chat(rawChatId).messages;
  const storedSent = stored.filter((m) => m.role === "user");
  assert.deepEqual(storedSent.map((m) => m.text), ["Identity crosses the link", "Queued identity follow-up"]);
  for (const message of storedSent) {
    assert.deepEqual(message.from, expectedFrom);
    assert.equal(message.author, undefined, "an outside agent's message is nobody's but the agent's");
  }
  const storedReplies = stored.filter((m) => m.role === "assistant" && !m.interim);
  assert.equal(storedReplies.length, 2);
  assert.match(storedReplies[0].text, /Identity crosses the link/);
  assert.match(storedReplies[1].text, /Queued identity follow-up/);

  // And the marker comes back over the link: `chats messages --json` on the client host
  // shows who sent each message, not just its words.
  const msgsRes = await botkins(["chats", "messages", opened.chatId, "--json"]);
  assert.equal(msgsRes.exit, EXIT.ok, msgsRes.err);
  const msgs = msgsRes.json();
  assert.equal(msgs.chatId, opened.chatId);
  assert.equal(msgs.hostName, "Cloud Host");
  assert.deepEqual(msgs.messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.deepEqual(msgs.messages[0].from, expectedFrom);
  assert.deepEqual(msgs.messages[2].from, expectedFrom);
  assert.match(msgs.messages[1].text, /Identity crosses the link/);
  assert.match(msgs.messages[3].text, /Queued identity follow-up/);

  const reading = await localControl.call("chat.read", opened.chatId, { after: 0 });
  assert.deepEqual(reading.messages.filter((m) => m.role === "user").map((m) => m.from), [expectedFrom, expectedFrom]);
  const screen = render({ tab: "Chats", reading: { ...reading, title: "Remote", bot: "Orbit" } }, { width: 100, height: 32 }, { colors: false }).join("\n");
  assert.match(screen, /Gus \(external agent\)\s+Queued identity follow-up/);
  assert.doesNotMatch(screen, /you\s+Queued identity follow-up/);

  // A later caller can be reading this chat with no identity. The permission belongs to the task that asked.
  await localControl.call("identity.clear");
  const ws = cloudService.runtime.workspace;
  const decision = ws.interactions.request(ws.chat(rawChatId), { agentOrigin: expectedFrom }, { kind: "permission", title: "Run a command" });
  const pending = await until("remote approval", async () => (await localControl.call("interactions.list")).find((entry) => entry.chatId === opened.chatId));
  assert.equal(pending.external, true);
  assert.equal((await localControl.call("chat.read", opened.chatId)).request.external, true);
  const unattended = await botkins(["chats", "approve", pending.id, "--json"]);
  assert.equal(unattended.exit, EXIT.failed);
  assert.equal(ws.interactions.snapshot().length, 1);
  const reviewed = await botkins(["chats", "approve", pending.id], { tty: true, input: "n\n" });
  assert.equal(reviewed.exit, EXIT.ok, reviewed.err);
  assert.equal((await decision).action, "deny");
});
