// End-to-end regression test for a terminal host with zero local bots and zero signed-in local
// model providers operating an online paired remote terminal host in unified and focused views.
// Covers issue #807: chat -m reply capture (new + follow-up + paginated + failure + disconnect),
// remote chat listing/show/messages, focused view bot/chat counts and commands, and doctor parity.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { main } from "../cli/main.mjs";
import { examine } from "../cli/commands/service.mjs";
import { EXIT } from "../cli/output.mjs";
import { terminalPaths } from "../desktop/terminal/paths.mjs";
import { startService } from "../desktop/terminal/serve.mjs";
import { controlClient } from "../desktop/terminal/socket.mjs";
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
  // Wait until the turn is actively working on Cloud Host, then stop Cloud Host.
  await until("remote turn started", () => slow.cloudService.runtime.workspace.active.size > 0);
  await slow.cloudService.stop("simulated disconnect");
  const dropped = await pendingChat;
  assert.equal(dropped.exit, EXIT.failed, "dropped remote host must fail with non-zero exit");
  assert.match(dropped.err + dropped.out, /offline|disconnected|not connected|can't be reached/i);
});
