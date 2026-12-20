// Stuck Working chats: Pi deferred release while busy, configurable tool-call timeout,
// turn watchdog for vanished sessions/orphans, and Stop that always finishes the run.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiProvider } from "../desktop/providers/pi/index.mjs";
import { ToolBridge } from "../desktop/providers/toolbridge.mjs";
import { Providers } from "../desktop/providers/index.mjs";
import { ModelProvider, ProviderSession } from "../desktop/providers/provider.mjs";
import { Workspace } from "../desktop/workspace.mjs";

const skip = process.platform === "win32" && "The stand-in Pi binary is a POSIX shell script.";

class FakeClaude extends ModelProvider {
  id = "claude";
  name = "Claude";
  async status() {
    return { installed: true, connected: true };
  }
  async models() {
    return [{ id: "opus", name: "Opus" }];
  }
}

function makeFakePi(dir, scriptBody) {
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const fixture = join(binDir, "fake-pi.mjs");
  writeFileSync(fixture, `if (process.argv.includes("--help")) { console.log("--mode rpc"); process.exit(0); }
if (process.argv.includes("--version")) { console.log("1.6.0"); process.exit(0); }
${scriptBody}`);
  const bin = join(binDir, "pi");
  writeFileSync(bin, "#!/bin/sh\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(fixture) + ' "$@"\n');
  chmodSync(bin, 0o755);
  return bin;
}

test("Pi session calling profile_write (releaseBotSessions busy) finishes its turn normally and releases after", { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-pi-profile-write-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const bin = makeFakePi(
    dir,
    `
import { readFileSync } from "node:fs";
const described = JSON.parse(readFileSync(process.env.BOTKINS_PI_SESSION, "utf8"));
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const cmd = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (cmd.type === "get_state") {
      send({ type: "response", id: cmd.id, command: "get_state", success: true, data: { model: { provider: "botkins-claude", id: "opus" }, thinkingLevel: "high" } });
    } else if (cmd.type === "prompt") {
      send({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
      (async () => {
        send({ type: "agent_start" });
        send({ type: "tool_execution_start", toolCallId: "call-pw", toolName: "mcp__botkins__profile_write", args: { file: "AGENTS.md", previous: "", text: "# Rules\\n" } });
        const bridge = described.servers.botkins;
        const res = await fetch(bridge.url, {
          method: "POST",
          headers: { "content-type": "application/json", ...bridge.headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "profile_write", arguments: { file: "AGENTS.md", previous: "", text: "# Rules\\n" } } }),
        });
        const body = await res.text();
        // Simulate follow-up model latency after tool returns (before release used to kill Pi mid-turn).
        await new Promise((r) => setTimeout(r, 80));
        send({ type: "tool_execution_end", toolCallId: "call-pw", toolName: "mcp__botkins__profile_write", isError: false, result: { content: [{ type: "text", text: body }] } });
        send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Profile saved." }], stopReason: "stop" } });
        send({ type: "agent_end", messages: [] });
        send({ type: "agent_settled", aborted: false });
      })();
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
  );

  const bridge = new ToolBridge();
  const pi = new PiProvider({ dataDir: join(dir, "pi-data"), binary: bin, bridge });
  let chatSpawns = 0;
  const origProcess = pi.process.bind(pi);
  pi.process = (...args) => {
    if (!String(args[0]?.spec?.sessionId ?? "").startsWith("summary-")) chatSpawns++;
    return origProcess(...args);
  };
  const providers = new Providers([new FakeClaude(), pi]);
  const ws = new Workspace(dir, providers, () => {}, { watchdogIntervalMs: 0 });
  t.after(async () => {
    ws.close();
    await pi.stop();
    await bridge.stop();
  });
  ws.state.settings.harness = "pi";
  ws.runnerFor = async () => ({
    provider: pi,
    via: "pi",
    hosted: {
      model: { model: "opus", source: "botkins-claude", reasoningEffort: "high" },
      inference: {
        providers: [
          {
            name: "botkins-claude",
            config: {
              name: "Claude",
              baseUrl: "http://127.0.0.1:1/claude",
              api: "anthropic-messages",
              apiKey: "s",
              models: [{ id: "opus", name: "Opus", contextWindow: 1000, maxTokens: 100 }],
            },
          },
        ],
      },
    },
  });

  const botId = ws.addBot({ name: "Alfie", role: "Chief", instructions: "Test", model: { model: "opus", provider: "claude" } });
  ws.setBotToolPolicy(botId, "profile", "always", { scope: "family" });
  const chatId = ws.createChat(botId);

  await ws.send(chatId, "update profile");
  const run = ws.state.runs[0];
  assert.equal(run.status, "Completed");
  assert.equal(chatSpawns, 1, "Pi process was not killed and respawned mid-turn");
  assert.equal(run.steps?.length, 1);
  assert.equal(run.steps[0].name, "profile_write");
  assert.equal(run.steps[0].status, "Done", "profile_write step completed cleanly instead of Stopped");
  assert.equal(ws.chat(chatId).messages.at(-1).text, "Profile saved.");
  assert.equal(readFileSync(join(dir, "files", botId, "AGENTS.md"), "utf8"), "# Rules\n");
  // Because releaseBotSessions({ busy: true }) marked the session stale, it is released once the turn ends.
  assert.equal(pi.live.has(chatId), false, "stale Pi process is released after turn ends");
});

test("Pi releaseSessions({ busy: true }) marks busy sessions stale and only releases idle ones", { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-pi-release-all-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = makeFakePi(
    dir,
    `
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const cmd = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (cmd.type === "get_state") send({ type: "response", id: cmd.id, command: "get_state", success: true, data: { model: { provider: "botkins-claude", id: "opus" }, thinkingLevel: "high" } });
    else if (cmd.type === "prompt") {
      send({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
      const delay = cmd.message.includes("slow") ? 120 : 10;
      setTimeout(() => {
        send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok:" + cmd.message }], stopReason: "stop" } });
        send({ type: "agent_end", messages: [] });
        send({ type: "agent_settled", aborted: false });
      }, delay);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
  );
  const pi = new PiProvider({ dataDir: join(dir, "pi"), binary: bin });
  t.after(() => pi.stop());
  const makeSpec = (sessionId) => ({
    sessionId,
    established: false,
    hasReplies: false,
    folder: dir,
    model: { model: "opus", source: "botkins-claude", reasoningEffort: "high" },
    inference: { providers: [{ name: "botkins-claude", config: { name: "Claude", baseUrl: "http://127.0.0.1:1", api: "anthropic-messages", apiKey: "s", models: [{ id: "opus", name: "Opus", contextWindow: 1000, maxTokens: 100 }] } }] },
    instructions: "Test",
    context: "",
    tools: [],
    skills: { directories: [], disabled: [] },
    mcpServers: {},
    history: () => [],
    handlers: { permission: async () => ({ allow: true }) },
  });
  const idle = await pi.openSession(makeSpec("idle-chat"));
  await idle.send({ prompt: "fast" });
  await idle.close();
  const busy = await pi.openSession(makeSpec("busy-chat"));
  const pending = busy.send({ prompt: "slow" });
  await new Promise((r) => setTimeout(r, 40));
  await pi.releaseSessions({ busy: true });
  assert.equal(pi.live.has("idle-chat"), false, "idle session released immediately");
  assert.equal(pi.live.has("busy-chat"), true, "busy session stays alive until turn finishes");
  assert.equal(pi.live.get("busy-chat").stale, true, "busy session marked stale");
  const reply = await pending;
  assert.equal(reply.text, "ok:slow");
  assert.equal(pi.live.has("busy-chat"), false, "stale session released when turn finishes");
});

/** Helper provider whose session can be controlled directly for watchdog / timeout / Stop tests. */
function makeControllableWorkspace(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-watchdog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let currentSession = null;
  class FakeSession extends ProviderSession {
    constructor(spec) {
      super();
      this.spec = spec;
      this.handlers = new Set();
      this.aborted = false;
      this.alive = true;
      this.ignoreAbort = false;
      this.closed = false;
      this.sendHook = null;
      currentSession = this;
    }
    on(fn) {
      this.handlers.add(fn);
      return () => this.handlers.delete(fn);
    }
    emit(type, data) {
      for (const fn of this.handlers) fn({ type, data });
    }
    isAlive() {
      return this.alive && !this.closed;
    }
    async send(msg) {
      if (this.sendHook) return this.sendHook(msg, this);
      return new Promise((resolve) => {
        this._resolve = resolve;
      });
    }
    async abort() {
      this.aborted = true;
      if (!this.ignoreAbort) this._resolve?.({ text: "" });
    }
    async close() {
      this.closed = true;
    }
  }
  class FakeProvider extends ModelProvider {
    id = "fake";
    name = "Fake";
    async status() {
      return { installed: true, connected: true };
    }
    async models() {
      return [{ id: "m1", name: "M1", available: true, efforts: [] }];
    }
    async openSession(spec) {
      return new FakeSession(spec);
    }
  }
  const providers = new Providers([new FakeProvider()]);
  const ws = new Workspace(dir, providers, () => {}, {
    watchdogIntervalMs: 0,
    ...options,
  });
  t.after(() => ws.close());
  ws.state.settings.harness = "provider";
  const botId = ws.addBot({ name: "TestBot", role: "Helper", instructions: "Help", model: { model: "m1", provider: "fake" } });
  const chatId = ws.createChat(botId);
  return { dir, ws, botId, chatId, getSession: () => currentSession };
}

test("tool-call timeout ends the run when the harness can't end one call, while progressing steps and pending approvals are not timed out", async (t) => {
  const { ws, chatId, getSession } = makeControllableWorkspace(t);
  ws.setPreferences({ toolCallTimeoutMinutes: 2 });
  assert.equal(ws.state.settings.toolCallTimeoutMinutes, 2);

  // Start a turn that enters a tool step and never finishes.
  const turnPromise = ws.send(chatId, "run tool");
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 20));
  const session = getSession();
  assert.ok(session, "session opened");
  session.ignoreAbort = true;
  session.emit("tool.execution_start", { toolCallId: "t-1", toolName: "slow_tool", arguments: {} });
  const run = ws.state.runs[0];
  assert.equal(run.status, "Working");
  const step = run.steps[0];
  assert.equal(step.status, "Running");

  const start = step.started;
  // 1. Before limit (1 min elapsed): still Running.
  ws.checkWatchdog(start + 60_000);
  assert.equal(run.status, "Working");
  assert.equal(step.status, "Running");

  // 2. If progress arrives (e.g. shell output), activity clock resets so 90s later it is still alive.
  step.lastActivity = start + 90_000;
  ws.checkWatchdog(start + 150_000);
  assert.equal(run.status, "Working", "tool that reported progress is not timed out");

  // 3. While waiting on an open approval for this chat, never time out even well past the limit.
  const pendingApproval = ws.interactions.request(ws.chat(chatId), ws.active.get(chatId), {
    kind: "permission",
    title: "Allow tool?",
    label: "slow_tool",
  });
  ws.checkWatchdog(start + 60 * 60_000);
  assert.equal(run.status, "Working", "step waiting on approval is not timed out");
  assert.equal(step.status, "Running");
  // Resolve the approval.
  const reqId = ws.interactions.snapshot()[0].id;
  ws.interactions.respond(reqId, { action: "approve" });
  await pendingApproval;

  // 4. Now past the 2-minute limit with no activity and no open approval: this harness can't end
  // one call (no cancelTool), so the watchdog fails the step and ends the run.
  ws.checkWatchdog(step.lastActivity + 2 * 60_000 + 1);
  await new Promise((r) => setImmediate(r));
  assert.equal(step.status, "Failed");
  assert.match(step.output, /Took longer than 2 minutes/);
  assert.equal(run.status, "Needs you");
  assert.equal(run.ending, "timed-out");
  assert.match(run.detail, /slow_tool took longer than 2 minutes/);
  assert.equal(session.aborted, true, "session was aborted");
  assert.equal(ws.active.has(chatId), false, "chat is no longer active/working");

  // Unblock the underlying promise cleanly so no dangling handle remains.
  session._resolve?.({ text: "" });
  await turnPromise;
});

test("tool-call timeout ends only the stuck call when the harness can, and the turn keeps working", async (t) => {
  const { ws, chatId, getSession } = makeControllableWorkspace(t);
  ws.setPreferences({ toolCallTimeoutMinutes: 2 });
  const turnPromise = ws.send(chatId, "run tool");
  await new Promise((r) => setTimeout(r, 20));
  const session = getSession();
  const cancelled = [];
  session.cancelTool = async (id, reason) => { cancelled.push({ id, reason }); return true; };
  session.emit("tool.execution_start", { toolCallId: "t-1", toolName: "bash", arguments: {} });
  const run = ws.state.runs[0];
  const step = run.steps[0];
  ws.checkWatchdog(step.started + 2 * 60_000 + 1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(cancelled.map((c) => c.id), ["t-1"]);
  assert.match(cancelled[0].reason, /ran for 2 minutes without any output or progress/);
  assert.equal(step.status, "Failed");
  assert.match(step.output, /Took longer than 2 minutes/);
  assert.equal(run.status, "Working", "the turn goes on");
  assert.equal(session.aborted, false);
  assert.equal(ws.active.has(chatId), true);
  // The harness then reports the call's end, and the model answers.
  session.emit("tool.execution_complete", { toolCallId: "t-1", success: false, error: { message: cancelled[0].reason } });
  assert.equal(step.status, "Failed");
  session._resolve({ text: "Moved on" });
  await turnPromise;
  assert.equal(run.status, "Completed");
});

test("turn watchdog ends a Working run whose session vanished or has no active task", async (t) => {
  const { ws, chatId, getSession } = makeControllableWorkspace(t, { orphanGraceMs: 60_000 });

  // Case A: Working run with no active task at all (e.g. orphaned in state).
  const orphanRun = { id: "orphan-1", chatId, title: "Stuck", time: Date.now() - 120_000, status: "Working", detail: "", steps: [{ id: "s1", name: "profile_write", label: "profile_write", status: "Running", started: Date.now() - 120_000 }] };
  ws.state.runs.unshift(orphanRun);
  const t0 = Date.now();
  ws.checkWatchdog(t0);
  assert.equal(orphanRun.status, "Working", "waits for orphan grace period");
  ws.checkWatchdog(t0 + 60_001);
  assert.equal(orphanRun.status, "Interrupted");
  assert.equal(orphanRun.ending, "interrupted");
  assert.equal(orphanRun.steps[0].status, "Interrupted");

  // Case B: Working run whose provider session died (isAlive() === false).
  const turnPromise = ws.send(chatId, "vanish");
  await new Promise((r) => setTimeout(r, 20));
  const session = getSession();
  session.ignoreAbort = true;
  const run2 = ws.state.runs[0];
  assert.equal(run2.status, "Working");
  session.alive = false;
  const t1 = Date.now();
  ws.checkWatchdog(t1);
  assert.equal(run2.status, "Working");
  ws.checkWatchdog(t1 + 60_001);
  assert.equal(run2.status, "Interrupted");
  assert.equal(run2.ending, "interrupted");
  assert.equal(ws.active.has(chatId), false);
  session._resolve?.({ text: "" });
  await turnPromise;
});

test("Stop always ends a Working run: with no live session, when session is dead, or when provider ignores abort", async (t) => {
  const { ws, chatId, getSession } = makeControllableWorkspace(t, { stopGraceMs: 40 });

  // Case 1: Orphaned Working run with no active task in memory.
  const orphan = {
    id: "orphan-stop",
    chatId,
    title: "Orphan",
    time: Date.now(),
    status: "Working",
    detail: "",
    steps: [{ id: "st-1", name: "profile_write", label: "profile_write", status: "Running", started: Date.now() }],
  };
  ws.state.runs.unshift(orphan);
  await ws.stop(chatId);
  assert.equal(orphan.status, "Stopped");
  assert.equal(orphan.ending, "stopped");
  assert.equal(orphan.steps[0].status, "Interrupted");
  assert.equal(ws.active.has(chatId), false);

  // Case 2: Active task whose provider ignores abort() completely — Stop finishes within stopGraceMs and drains queue.
  const turnPromise = ws.send(chatId, "hang forever");
  await new Promise((r) => setTimeout(r, 20));
  const firstSession = getSession();
  firstSession.ignoreAbort = true;
  const hungRun = ws.state.runs[0];
  firstSession.emit("tool.execution_start", { toolCallId: "hung-step", toolName: "bash", arguments: { command: "sleep 9999" } });
  assert.equal(hungRun.status, "Working");

  // Queue a follow-up message while hung.
  ws.submit(chatId, "next message");
  assert.equal(ws.queues.get(chatId)?.length, 1);

  await ws.stop(chatId);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(hungRun.status, "Stopped");
  assert.equal(hungRun.ending, "stopped");
  assert.equal(hungRun.steps[0].status, "Interrupted");
  // The queued message should have started a new turn cleanly (lock was cleared).
  const latestRun = ws.state.runs[0];
  assert.notEqual(latestRun.id, hungRun.id, "queued message started after Stop");
  // Clean up both sessions.
  const secondSession = getSession();
  secondSession._resolve?.({ text: "done" });
  firstSession._resolve?.({ text: "" });
  await Promise.allSettled([turnPromise, ws.active.get(chatId)?.done]);
});

test("toolCallTimeoutMinutes setting validates, defaults to 15, allows 0 (off), and persists across restarts", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-timeout-pref-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Workspace(dir, async () => ({}), () => {}, { watchdogIntervalMs: 0 });
  t.after(() => ws.close());
  assert.equal(ws.state.settings.toolCallTimeoutMinutes, 15);
  for (const bad of [-1, 241, 1.5, "15", null, true]) {
    assert.throws(() => ws.setPreferences({ toolCallTimeoutMinutes: bad }), /Choose off, or 1 to 240 minutes/);
  }
  ws.setPreferences({ toolCallTimeoutMinutes: 0 });
  assert.equal(ws.state.settings.toolCallTimeoutMinutes, 0);
  ws.setPreferences({ toolCallTimeoutMinutes: 30 });
  assert.equal(ws.state.settings.toolCallTimeoutMinutes, 30);
  ws.close();
  const reopened = new Workspace(dir, async () => ({}), () => {}, { watchdogIntervalMs: 0 });
  t.after(() => reopened.close());
  assert.equal(reopened.state.settings.toolCallTimeoutMinutes, 30);
});
