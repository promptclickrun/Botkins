import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { ModelProvider, ProviderSession, Providers } from "../desktop/providers/index.mjs";
import { buildInventory, resolvePrompt } from "../desktop/providers/commands.mjs";
import { baseParts } from "../desktop/link/parts.mjs";
import { authorize, defaultTeam, filterParts, ownerParts } from "../desktop/link/team.mjs";
import { HOT_FIELDS, createWindowPush } from "../desktop/window-push.mjs";
import { snapshotOf } from "../desktop/remotehosts.mjs";
import { composeUnifiedDesktopState } from "../desktop/unified-hosts.mjs";
import { ownerWindowView } from "../desktop/admin-view.mjs";
import { isNoRunSlashCommand, isRemoteChatWorking, remoteWorkingIds } from "../desktop/terminal/control-remote.mjs";

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-compact-pill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeProvider({
  id = "copilot",
  nativeCompact = true,
  onCompact,
  onSend,
  supportsCompact = true,
} = {}) {
  const calls = { compact: 0, send: [], closed: [] };
  const provider = new (class extends ModelProvider {
    id = id;
    name = id;
    nativeCompact = nativeCompact;
    async status() {
      return { connected: true };
    }
    async models() {
      return [{ id: "model", name: "Model", available: true }];
    }
    async openSession(spec) {
      const listeners = new Set();
      const session = new (class extends ProviderSession {
        providerId = id;
        sessionId = spec.sessionId;
        promptKey = `${id}:${spec.sessionId}`;
        on(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        }
        emit(type, data) {
          for (const fn of listeners) fn({ type, data });
        }
        async inventory() {
          return buildInventory({ name: id });
        }
        resolvePrompt(...args) {
          return resolvePrompt(this, ...args);
        }
        async send({ prompt }) {
          calls.send.push(prompt);
          if (onSend) return onSend(prompt, this, spec);
          this.emit("session.usage_info", { currentTokens: 12000, tokenLimit: 100000 });
          return { text: "reply: " + prompt };
        }
        async close(opts) {
          calls.closed.push(opts);
        }
      })();
      if (supportsCompact && nativeCompact) {
        session.compact = async () => {
          calls.compact += 1;
          if (onCompact) return onCompact(session, spec);
          session.emit("session.usage_info", { currentTokens: 2000, tokenLimit: 100000 });
        };
      }
      return session;
    }
  })();
  return { provider, calls };
}

test("compacting leaves zero /compact bubbles, deduplicates concurrent calls, refreshes context, and auto-clears", async (t) => {
  const dir = folder(t);
  const gate = deferred();
  const { provider, calls } = makeProvider({
    onCompact: async (session) => {
      await gate.promise;
      session.emit("session.compaction_complete", {});
      session.emit("session.usage_info", { currentTokens: 1800, tokenLimit: 100000 });
    },
  });
  const ws = new Workspace(dir, new Providers([provider]), () => {});
  t.after(() => ws.close());
  ws.compactionDoneTtlMs = 40;

  const chatId = ws.createChat("pip");
  await ws.send(chatId, "hello world");
  const msgsBefore = ws.chat(chatId).messages.length;
  const runsBefore = ws.state.runs.length;
  assert.equal(ws.chat(chatId).context?.current, 12000);

  // Trigger compaction and also fire a duplicate concurrent /compact while in-flight.
  const first = ws.compact(chatId);
  const dup = ws.submit(chatId, "/compact");
  assert.equal(dup, first, "concurrent compaction returns the same in-flight promise");

  const mid = ws.snapshot();
  assert.equal(mid.compactions[chatId]?.status, "compacting");
  assert.equal(ws.active.has(chatId), false, "compaction does not put chat into active thinking/turn map");
  assert.equal(mid.streams[chatId], undefined, "compaction produces no assistant stream");
  assert.equal(ws.chat(chatId).messages.length, msgsBefore, "zero /compact message appended while running");
  assert.equal(ws.state.runs.length, runsBefore, "zero visible runs appended while running");

  gate.resolve();
  const outcome = await first;
  assert.equal(outcome.ok, true);
  assert.equal(calls.compact, 1, "provider compact() ran exactly once despite duplicate trigger");
  assert.equal(ws.chat(chatId).messages.length, msgsBefore, "zero /compact or command bubbles after completion");
  assert.equal(ws.state.runs.length, runsBefore, "zero visible runs after completion");
  assert.equal(ws.chat(chatId).context?.current, 1800, "context meter refreshed from session.usage_info");
  assert.equal(ws.snapshot().compactions[chatId]?.status, "compacted");
  assert.ok(ws.snapshot().compactions[chatId]?.finishedAt >= ws.snapshot().compactions[chatId]?.startedAt);

  // Auto-clears after TTL.
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(ws.snapshot().compactions[chatId], undefined, "compacted pill auto-clears cleanly");
});

test("compaction failure, timeout, empty summary, and nothing-to-compact transition to failed without mutating chat.compacted", async (t) => {
  const dir = folder(t);
  let mode = "ok";
  const { provider } = makeProvider({
    onCompact: async () => {
      if (mode === "error") throw new Error("provider refused compaction");
      if (mode === "timeout") await new Promise(() => {});
      if (mode === "false") return { success: false, error: "not ready" };
    },
  });
  const ws = new Workspace(dir, new Providers([provider]), () => {});
  t.after(() => ws.close());
  ws.compactionTimeoutMs = 40;
  ws.compactionFailedTtlMs = 50;

  // 1) Empty chat -> nothing to compact -> failed without touching messages.
  const emptyId = ws.createChat("pip");
  const emptyRes = await ws.compact(emptyId);
  assert.equal(emptyRes.ok, false);
  assert.equal(ws.chat(emptyId).messages.length, 0);
  assert.equal(ws.snapshot().compactions[emptyId]?.status, "failed");

  // 2) Provider error -> failed, chat.compacted & chat.context preserved unchanged.
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "keep this context");
  ws.chat(chatId).compacted = { text: "prior summary", through: 1 };
  const prevContext = { ...ws.chat(chatId).context };
  mode = "error";
  const errRes = await ws.compact(chatId);
  assert.equal(errRes.ok, false);
  assert.equal(ws.snapshot().compactions[chatId]?.status, "failed");
  assert.deepEqual(ws.chat(chatId).compacted, { text: "prior summary", through: 1 });
  assert.equal(ws.chat(chatId).restartSession, undefined);
  assert.deepEqual(ws.chat(chatId).context, prevContext);
  assert.equal(ws.active.has(chatId), false);

  // 3) Provider timeout -> failed, does not mutate chat.compacted or stick active.
  mode = "timeout";
  const timeoutRes = await ws.compact(chatId);
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error, /timed out/i);
  assert.equal(ws.snapshot().compactions[chatId]?.status, "failed");
  assert.deepEqual(ws.chat(chatId).compacted, { text: "prior summary", through: 1 });
  assert.equal(ws.active.has(chatId), false);

  // 4) Auto-clears after failed TTL.
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(ws.snapshot().compactions[chatId], undefined);
});

test("ACP disposable summarize compaction updates chat.compacted, cleans temp folder, and fails safely on empty summary", async (t) => {
  const dir = folder(t);
  let emptySummary = false;
  const { provider } = makeProvider({
    id: "acp",
    nativeCompact: false,
    onSend: async (prompt, _session, spec) => {
      if (spec.temporary) return { text: emptySummary ? "   " : "Concise ACP summary" };
      return { text: "normal reply: " + prompt };
    },
  });
  const ws = new Workspace(dir, new Providers([provider]), () => {});
  t.after(() => ws.close());

  const chatId = ws.createChat("pip");
  await ws.send(chatId, "important architecture decision");
  ws.chat(chatId).context = { current: 80000, limit: 100000, updatedAt: Date.now() };
  const msgsBefore = ws.chat(chatId).messages.length;

  // Empty summary fails without mutating chat.compacted or chat.restartSession.
  emptySummary = true;
  const failed = await ws.compact(chatId);
  assert.equal(failed.ok, false);
  assert.equal(ws.snapshot().compactions[chatId]?.status, "failed");
  assert.equal(ws.chat(chatId).compacted, undefined);
  assert.equal(ws.chat(chatId).restartSession, undefined);
  assert.equal(ws.chat(chatId).context?.current, 80000);
  assert.equal(ws.chat(chatId).messages.length, msgsBefore);

  // Successful ACP summary updates chat.compacted, sets restartSession, clears stale context, and leaves zero temp folders.
  emptySummary = false;
  const ok = await ws.compact(chatId);
  assert.equal(ok.ok, true);
  assert.equal(ws.snapshot().compactions[chatId]?.status, "compacted");
  assert.equal(ws.chat(chatId).compacted?.text, "Concise ACP summary");
  assert.equal(ws.chat(chatId).compacted?.through, msgsBefore);
  assert.equal(ws.chat(chatId).restartSession, true);
  assert.equal(ws.chat(chatId).context, undefined, "stale context cleared after ACP compaction");
  assert.equal(ws.chat(chatId).messages.length, msgsBefore, "zero /compact or command bubbles");
  const checksDir = join(dir, "scratch", "checks");
  assert.equal(existsSync(checksDir) ? readdirSync(checksDir).length : 0, 0, "temporary compaction folder removed");
});

test("submitting /compact during an active turn queues cleanly without aborting or merging into ordinary prompts", async (t) => {
  const dir = folder(t);
  const firstTurnGate = deferred();
  let turnCount = 0;
  const { provider, calls } = makeProvider({
    onSend: async (prompt) => {
      turnCount += 1;
      if (turnCount === 1) await firstTurnGate.promise;
      return { text: "done: " + prompt };
    },
  });
  const ws = new Workspace(dir, new Providers([provider]), () => {});
  t.after(() => ws.close());

  const chatId = ws.createChat("pip");
  const runningTurn = ws.submit(chatId, "first prompt");
  assert.equal(ws.active.has(chatId), true);

  // Queue /compact and an ordinary follow-up prompt behind the active turn.
  const queuedCompact = ws.submit(chatId, "/compact", { delivery: "interrupt" });
  assert.equal(queuedCompact, null, "/compact queued while turn is active");
  assert.equal(ws.active.has(chatId), true, "/compact did not abort the active turn");
  ws.submit(chatId, "follow-up prompt", { delivery: "queue" });

  // Finish the active turn and let the queue drain (/compact then follow-up prompt).
  firstTurnGate.resolve();
  await runningTurn;
  for (let i = 0; i < 40 && (ws.queues.has(chatId) || ws.active.has(chatId) || ws.isCompacting(chatId)); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await Promise.all([...ws.locks.values()].map((p) => p.catch(() => {})));

  assert.equal(calls.compact, 1, "queued /compact ran after the active turn");
  assert.ok(calls.send.some((p) => p.includes("follow-up prompt")), "follow-up prompt ran separately");
  assert.equal(calls.send.some((p) => /\/compact/.test(p)), false, "/compact never merged into an ordinary prompt");
  assert.equal(ws.chat(chatId).messages.some((m) => /\/compact/.test(m.text)), false, "zero /compact bubbles in transcript");
});

test("compaction state flows through IPC hot push, Link parts, team byChat filtering, remote/unified mode, and clears on restart/delete", async (t) => {
  const dir = folder(t);
  const { provider } = makeProvider();
  const ws = new Workspace(dir, new Providers([provider]), () => {});
  const chatId = ws.createChat("pip");
  const otherId = ws.createChat("pip");
  await ws.send(chatId, "hello");
  await ws.compact(chatId);

  // 1) HOT_FIELDS + window-push emits compactions as a hot incremental update when streaming.
  assert.ok(HOT_FIELDS.includes("compactions"));
  const snap = ws.snapshot();
  assert.equal(snap.compactions[chatId]?.status, "compacted");
  let currentSnap = { ...snap, streams: { [otherId]: "working..." }, compactions: {} };
  const sentFull = [];
  const sentHot = [];
  const pusher = createWindowPush({
    snapshot: () => currentSnap,
    send: (s) => sentFull.push(s),
    sendHot: (u) => sentHot.push(u),
    delay: 0,
    every: 10_000,
    later: (fn) => { fn(); return 0; },
    cancel: () => {},
  });
  pusher.whole();
  currentSnap = { ...snap, streams: { [otherId]: "working..." } };
  pusher.flush();
  assert.equal(sentHot.at(-1)?.fields?.compactions?.[chatId]?.status, "compacted");

  // 2) Link parts + team byChat filtering + invited member authorization.
  const team = {
    ...defaultTeam(),
    roles: [{ id: "r", name: "R", perms: { agents: ["view", "chat"], today: [], skills: [], mcp: [], plugins: [], settings: [] }, bots: "all" }],
    groups: [{ id: "g", name: "G", roleId: "r" }],
    members: [
      { id: "m_alice", name: "Alice", groupId: "g" },
      { id: "m_bob", name: "Bob", groupId: "g" },
    ],
    chats: { [chatId]: ["m_alice"] },
    views: {},
  };
  const alice = { kind: "member", memberId: "m_alice", name: "Alice", groupId: "g" };
  const bob = { kind: "member", memberId: "m_bob", name: "Bob", groupId: "g" };
  const parts = baseParts(snap, { name: "Mac", version: "1.0.0", capabilities: [] });
  assert.equal(parts.live.compactions?.[chatId]?.status, "compacted");

  const aliceParts = filterParts(parts, alice, team);
  const bobParts = filterParts(parts, bob, team);
  assert.equal(aliceParts.live.compactions?.[chatId]?.status, "compacted", "invited member sees compaction in their chat");
  assert.equal(bobParts.live.compactions?.[chatId], undefined, "uninvited member cannot see another chat's compaction");

  // Admin view hides member-only chat compactions from non-admin owner view.
  const memberChatId = ws.createChat("pip");
  ws.chat(memberChatId).createdBy = "m_bob";
  await ws.send(memberChatId, "bob secret", { author: { memberId: "m_bob", name: "Bob" } });
  await ws.compact(memberChatId, { author: { memberId: "m_bob", name: "Bob" } });
  const ownerCut = ownerParts(baseParts(ws.snapshot(), { name: "Mac", version: "1.0.0", capabilities: [] }), team);
  assert.equal(ownerCut.live.compactions?.[memberChatId], undefined);
  const adminSnap = ownerWindowView(ws.snapshot(), { ownerParts: (raw) => ownerParts(raw, team), spacesFor: () => [] }, false);
  assert.equal(adminSnap.compactions?.[memberChatId], undefined);

  // Invited member refused for both compact RPC and /compact via send (in Link authorize and Workspace).
  const lookups = {
    chat: ws.state.chats,
    bot: ws.state.bots,
  };
  assert.match(authorize(alice, team, "compact", [chatId], lookups), /started this chat/i);
  assert.match(authorize(alice, team, "send", [chatId, "/compact"], lookups), /started this chat/i);
  assert.match(authorize(alice, team, "send", [chatId, "/compact @Pip"], lookups), /started this chat/i);
  assert.throws(() => ws.compact(chatId, { author: { memberId: "m_alice", name: "Alice" } }), /started this chat/i);
  assert.throws(() => ws.submit(chatId, "/compact", { author: { memberId: "m_alice", name: "Alice" } }), /started this chat/i);

  // 3) Remote snapshot & Unified desktop mode scope compactions cleanly.
  const remoteSnap = snapshotOf(parts, { appearance: { theme: "ink" } });
  assert.equal(remoteSnap.compactions?.[chatId]?.status, "compacted");
  const unified = composeUnifiedDesktopState(
    { ...ws.snapshot(), compactions: { [otherId]: { status: "compacting", startedAt: 10 } } },
    { remotes: [{ host: { id: "host-a", name: "Studio" }, snapshot: remoteSnap }] },
  );
  assert.equal(unified.compactions[otherId]?.status, "compacting");
  const scopedRemoteKey = Object.keys(unified.compactions).find((k) => k.includes(chatId) && k !== chatId);
  assert.ok(scopedRemoteKey, "remote compaction key is host-scoped in unified state");
  assert.equal(unified.compactions[scopedRemoteKey].status, "compacted");

  // 4) Deleting a chat clears its compaction entry and timer; restarting Workspace never restores stale compaction state.
  await ws.agents.deleteChat(chatId);
  assert.equal(ws.snapshot().compactions[chatId], undefined);
  ws.close();

  const reloaded = new Workspace(dir, new Providers([provider]), () => {});
  t.after(() => reloaded.close());
  assert.deepEqual(reloaded.snapshot().compactions, {}, "compaction state is transient and empty after restart");
});

test("remote CLI treats /compact as a no-run slash command, tracks remote compacting state, and send() enforces compact() guards", async (t) => {
  assert.equal(isNoRunSlashCommand("/compact"), true);
  assert.equal(isNoRunSlashCommand("  /compact @Bot "), true);
  assert.equal(isNoRunSlashCommand("/COMPACT @Scout"), true);
  assert.equal(isNoRunSlashCommand("/compaction"), false);
  assert.equal(isNoRunSlashCommand("please /compact"), false);

  const compactingSnap = {
    streams: {},
    intents: {},
    runs: [],
    compactions: {
      c1: { status: "compacting", startedAt: 1000 },
      c2: { status: "compacted", startedAt: 1000, finishedAt: 2000 },
      c3: { status: "failed", startedAt: 1000, finishedAt: 2000, error: "err" },
    },
  };
  assert.equal(isRemoteChatWorking(compactingSnap, "c1"), true);
  assert.equal(isRemoteChatWorking(compactingSnap, "c2"), false);
  assert.equal(isRemoteChatWorking(compactingSnap, "c3"), false);
  assert.deepEqual([...remoteWorkingIds(compactingSnap)], ["c1"]);

  // send() /compact enforces the same jobs-busy guard as compact().
  const dir = folder(t);
  const { provider } = makeProvider();
  const ws = new Workspace(dir, new Providers([provider]), () => {});
  t.after(() => ws.close());
  const chatId = ws.createChat("pip");
  ws.jobs.busy.add(chatId);
  assert.throws(() => ws.compact(chatId), /worktree/i);
  assert.throws(() => ws.send(chatId, "/compact"), /worktree/i);
  ws.jobs.busy.delete(chatId);
});
