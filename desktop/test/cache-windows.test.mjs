// Tests for prompt cache window tracking (#843):
// 1. Anthropic 1h write -> 1h expiry; subsequent hit 20 minutes later refreshes expiry to t + 1h.
// 2. Anthropic 1h requested, response shows 5m-only writes -> 5m expiry + mismatch flagged once per session.
// 3. Compaction / model switch / tool-set change / new session -> window marked broken, no countdown.
// 4. Gap longer than the TTL -> next request shows expired, and row is counted as a cold miss.
// 5. OpenAI / Gemini -> estimated window labeled as an estimate, never exact.
// 6. Provider with no cache fields -> n/a.
// Plus: SQLite `cache_windows` schema (no prompt text), `[meter]` line integration, Usage > Context
// aggregation, `mergeUsageReports`, shared `cacheWindow.ts` formatters, and Link/CLI `usage cache`.

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteWorkspaceStore } from "../desktop/workspace-sqlite.mjs";
import {
  CacheWindowTracker,
  TTL_1H_MS,
  TTL_5M_MS,
  isSameModelFamily,
  meterCacheText,
  toolSetHash,
} from "../desktop/cache-windows.mjs";
import { Workspace } from "../desktop/workspace.mjs";
import { Workspace as TestWorkspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { meterLine, advanceMeterCache } from "../desktop/providers/botkins/capabilities/meter.capability.mjs";
import { usageReport } from "../desktop/usage.mjs";
import { nativeUsage } from "../desktop/providers/opencode/index.mjs";
import { claudeRequests } from "../desktop/providers/claude/index.mjs";
import {
  formatCacheMeterLine,
  formatCacheShort,
  formatCacheStatus,
  resolveCacheState,
} from "../src/shared/cacheWindow.ts";
import { mergeUsageReports, sortChatContextRows } from "../src/shared/usageView.ts";
import { REMOTE_METHODS, remoteArgs } from "../desktop/link/methods.mjs";
import { TEAM_METHODS } from "../desktop/link/team.mjs";
import { COMMANDS } from "../cli/commands/index.mjs";

const MIN = 60_000;

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-cache-win-"));
  const store = new SqliteWorkspaceStore(dir);
  try {
    return fn(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("SQLite cache_windows table has expected #843 columns and stores no prompt text", () => {
  withStore((store) => {
    const cols = store.db.prepare("PRAGMA table_info(cache_windows)").all().map((r) => r.name);
    for (const required of [
      "chat_id",
      "session_id",
      "run_id",
      "provider",
      "model",
      "at",
      "ttl_requested_ms",
      "ttl_observed",
      "write_tokens",
      "write_1h_tokens",
      "read_tokens",
      "input_tokens",
      "expires_at",
    ]) {
      assert.ok(cols.includes(required), `missing column ${required}`);
    }
    for (const forbidden of ["prompt", "prompt_text", "messages", "content", "system_prompt"]) {
      assert.ok(!cols.includes(forbidden), `must not store prompt text column ${forbidden}`);
    }
  });
});

test("#1 Anthropic 1h write sets 1h expiry; hit 20m later refreshes expiry to t + 1h", () => {
  withStore((store) => {
    const tracker = new CacheWindowTracker({ sqlite: store });
    const t0 = 1_700_000_000_000;

    const first = tracker.recordRequest({
      chatId: "c1",
      sessionId: "s1",
      runId: "r1",
      provider: "claude",
      model: "claude-opus-5-5",
      harness: "botkins",
      api: "anthropic-messages",
      cacheRetention: "long",
      at: t0,
      writeTokens: 12_000,
      write1hTokens: 12_000,
      readTokens: 0,
      inputTokens: 400,
    });
    assert.equal(first.row.ttl_requested_ms, TTL_1H_MS);
    assert.equal(first.row.ttl_observed, "1h");
    assert.equal(first.row.expires_at, t0 + TTL_1H_MS);
    assert.equal(first.coldMiss, false);
    assert.equal(first.ttlMismatch, false);

    // 8 minutes later: 52m left.
    const mid = tracker.chatState("c1", t0 + 8 * MIN);
    assert.equal(mid.status, "warm");
    assert.equal(formatCacheStatus(mid, t0 + 8 * MIN), "cache: 52m left");
    assert.equal(meterCacheText(mid, t0 + 8 * MIN), "cache 52m left");

    // 20 minutes after first write: pure cache hit refreshes timer to t1 + 1h.
    const t1 = t0 + 20 * MIN;
    const second = tracker.recordRequest({
      chatId: "c1",
      sessionId: "s1",
      runId: "r2",
      provider: "claude",
      model: "claude-opus-5-5",
      harness: "botkins",
      api: "anthropic-messages",
      cacheRetention: "long",
      at: t1,
      writeTokens: 0,
      write1hTokens: 0,
      readTokens: 12_000,
      inputTokens: 300,
    });
    assert.equal(second.row.ttl_observed, "1h");
    assert.equal(second.row.expires_at, t1 + TTL_1H_MS);
    assert.equal(second.coldMiss, false);
    assert.equal(formatCacheStatus(tracker.chatState("c1", t1 + 8 * MIN), t1 + 8 * MIN), "cache: 52m left");
  });
});

test("a follow-up at minute four shows a fresh countdown before usage, but only a real hit survives a failed turn and restart", async (t) => {
  const dir = tempDir(t);
  const model = "claude-opus-4.7";
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const seen = [];
  const { client } = fakeClient(async (_id, _options, session) => {
    seen.push(ws.snapshot().chats.find(c => c.id === id).context?.cache?.expiresAt);
    if (seen.length === 3) throw new Error("provider unavailable");
    session.emit({ type: "assistant.usage", data: { model, responseModel: "claude-opus-4-7", inputTokens: 5000, outputTokens: 2,
      ...(seen.length === 1 ? { cacheWriteTokens: 4000 } : { cacheReadTokens: 4000 }) } });
    session.emit({ type: "session.usage_info", data: { currentTokens: 5002, tokenLimit: 200000 } });
    return { data: { content: "Noted." } };
  });
  const ws = new TestWorkspace(dir, client, () => {});
  t.after(() => ws.close());
  Object.assign(ws.state.settings, { model: { provider: "copilot", model }, longPromptCache: false });
  const id = ws.createChat("pip");
  await ws.send(id, "First");
  const shown = () => ws.snapshot().chats.find(c => c.id === id).context.cache;
  assert.equal(shown().expiresAt, start + 5 * MIN);
  now += 4 * MIN;
  await ws.send(id, "Follow-up");
  assert.equal(seen[1], start + 9 * MIN);
  assert.equal(formatCacheStatus(shown(), start + 6 * MIN), "cache: 3m left");
  now += 4 * MIN;
  await ws.send(id, "Failed request");
  assert.equal(seen[2], start + 13 * MIN);
  assert.equal(shown().expiresAt, start + 9 * MIN);
  now += MIN;
  assert.equal(formatCacheStatus(shown(), now), "cache: expired");
  assert.equal(ws.chatCache(id).requests, 2);
  const reopened = new TestWorkspace(dir, client, () => {});
  t.after(() => reopened.close());
  assert.equal(reopened.chat(id).context.cache.expiresAt, start + 9 * MIN);
});

test("a steer follows the current step's window before the turn writes its cache history", async (t) => {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const ready = Promise.withResolvers();
  let sent = 0;
  const { client } = fakeClient(undefined, {
    async send(_id, options, session) {
      const messageId = "message-" + ++sent;
      session.emit({ type: "user.message", id: messageId, data: { messageId, delivery: options.mode === "immediate" ? "steering" : undefined } });
      ready.resolve(session);
      return messageId;
    },
  });
  const ws = new TestWorkspace(tempDir(t), client, () => {});
  t.after(() => ws.close());
  const selection = { provider: "copilot", model: "claude-opus-4-7" };
  ws.state.settings.model = selection;
  const id = ws.createChat("pip");
  const reply = ws.send(id, "Long job");
  const session = await ready.promise;
  const task = ws.active.get(id);
  const step = (ttl) => {
    const cache = advanceMeterCache({}, { ...selection, cacheWrite: 4000, cacheWrite1h: ttl === TTL_1H_MS ? 4000 : 0, now });
    session.emit({ type: "session.usage_info", data: { currentTokens: 4000, tokenLimit: 100000, cache } });
  };
  const steer = async () => {
    ws.submit(id, "Use green", { delivery: "steer" });
    await task.steering;
    return (ws.snapshot().chats.find(c => c.id === id).context.cache.expiresAt - start) / MIN;
  };
  step(TTL_1H_MS);
  now += MIN;
  const first = await steer();
  ws.cacheWindows.recordRequest({ ...selection, chatId: id, sessionId: task.cacheSessionId, runId: "prior", at: start, writeTokens: 4000, write1hTokens: 4000 });
  step(TTL_5M_MS);
  now += MIN;
  const shortened = await steer();
  now += TTL_5M_MS;
  const expired = await steer();
  session.emit({ type: "assistant.message", data: { originatingMessageId: "message-" + sent, content: "Done" } });
  session.emit({ type: "session.idle", data: { mode: "interactive" } });
  await reply;
  assert.equal(first, 61, "the first turn already has a live hour-long window");
  assert.equal(shortened, 7, "at minute two, the latest step grants only five minutes");
  assert.equal(expired, 6, "the prior hour must not revive the expired step");
  assert.equal(ws.chatCache(id).requests, 1);
});

test("a keep-alive renews the observed window only for the current session and cannot undo a break", () => {
  withStore((store) => {
    const tracker = new CacheWindowTracker({ sqlite: store });
    const prefix = { chatId: "chat", sessionId: "current", model: "claude-opus-5-5", harness: "botkins" };
    tracker.recordRequest({ ...prefix, provider: "claude", runId: "first", at: MIN, writeTokens: 4000, write1hTokens: 4000 });
    const ping = { ...prefix, at: 5 * MIN, readTokens: 4000 };
    assert.equal(tracker.recordWarming({ ...ping, sessionId: "old" }), null);
    assert.equal(tracker.recordWarming({ ...ping, model: "claude-haiku-4-5" }), null);
    assert.equal(tracker.recordWarming({ ...ping, readTokens: 0 }), null);
    assert.equal(tracker.recordWarming(ping).expiresAt, 65 * MIN);
    assert.equal(tracker.recordWarming({ ...ping, at: 4 * MIN }), null);
    assert.equal(tracker.chatState("chat", 64 * MIN).status, "warm");
    assert.equal(tracker.chatState("chat", 65 * MIN).status, "expired");
    tracker.recordBreak({ chatId: "chat", at: 6 * MIN, reason: "compaction" });
    assert.equal(tracker.recordWarming({ ...ping, at: 10 * MIN }), null);
    assert.equal(tracker.chatReport("chat").requests, 2);

    // The native interval is exactly five minutes. A hit at that boundary must not
    // upgrade an observed five-minute cache to the requested hour.
    tracker.recordRequest({ ...prefix, provider: "claude", runId: "second", at: 11 * MIN, cacheRetention: "long", writeTokens: 4000 });
    const at = 16 * MIN;
    assert.equal(tracker.previewFollowUp("chat", { ...prefix, provider: "claude" }, at), null);
    assert.equal(tracker.recordWarming({ ...ping, at }).expiresAt, 21 * MIN);
  });
});

test("#2 Anthropic 1h requested but 5m-only writes -> 5m expiry + mismatch flagged once per session", () => {
  withStore((store) => {
    const warnings = [];
    const tracker = new CacheWindowTracker({ sqlite: store, log: (m) => warnings.push(m) });
    const t0 = 1_700_000_000_000;

    const first = tracker.recordRequest({
      chatId: "c2",
      sessionId: "sess-a",
      runId: "r1",
      provider: "claude",
      model: "claude-sonnet-4-6",
      harness: "botkins",
      api: "anthropic-messages",
      cacheRetention: "long",
      at: t0,
      writeTokens: 8_000,
      write1hTokens: 0,
      readTokens: 0,
      inputTokens: 200,
    });
    assert.equal(first.row.ttl_requested_ms, TTL_1H_MS);
    assert.equal(first.row.ttl_observed, "5m");
    assert.equal(first.row.expires_at, t0 + TTL_5M_MS);
    assert.equal(first.ttlMismatch, true);
    assert.equal(first.isFirstSessionMismatch, true);
    assert.equal(warnings.length, 1);

    // Second 5m-only write in the SAME session: still 5m expiry, NOT logged a second time.
    const second = tracker.recordRequest({
      chatId: "c2",
      sessionId: "sess-a",
      runId: "r2",
      provider: "claude",
      model: "claude-sonnet-4-6",
      harness: "botkins",
      api: "anthropic-messages",
      cacheRetention: "long",
      at: t0 + 2 * MIN,
      writeTokens: 1_500,
      write1hTokens: 0,
      readTokens: 8_000,
      inputTokens: 150,
    });
    assert.equal(second.row.ttl_observed, "5m");
    assert.equal(second.row.expires_at, t0 + 2 * MIN + TTL_5M_MS);
    assert.equal(second.ttlMismatch, true);
    assert.equal(second.isFirstSessionMismatch, false);
    assert.equal(warnings.length, 1, "must log mismatch only once per session");

    // A NEW session with the same issue flags once for the new session.
    const third = tracker.recordRequest({
      chatId: "c2",
      sessionId: "sess-b",
      runId: "r3",
      provider: "claude",
      model: "claude-sonnet-4-6",
      harness: "botkins",
      api: "anthropic-messages",
      cacheRetention: "long",
      at: t0 + 4 * MIN,
      writeTokens: 8_000,
      write1hTokens: 0,
      readTokens: 0,
      inputTokens: 200,
    });
    assert.equal(third.isFirstSessionMismatch, true);
    assert.equal(warnings.length, 2);

    // Check Usage summary flags the mismatch sessions.
    const summary = tracker.usageSummary({
      fromMs: t0 - MIN,
      toMs: t0 + 10 * MIN,
      chatTitles: new Map([["c2", "Mismatch chat"]]),
      now: t0 + 5 * MIN,
    });
    assert.equal(summary.ttlMismatchSessions, 2);
    assert.equal(summary.ttlMismatches.length, 1);
    assert.equal(summary.ttlMismatches[0].chatId, "c2");
    assert.equal(summary.byChat.get("c2").ttlMismatch, true);
  });
});

test("#3 Compaction, model switch, tool-set change, and new session mark window broken with no countdown", () => {
  withStore((store) => {
    const tracker = new CacheWindowTracker({ sqlite: store });
    const t0 = 1_700_000_000_000;
    const hashA = toolSetHash({ tools: [{ name: "read" }, { name: "edit" }] });
    const hashB = toolSetHash({ tools: [{ name: "read" }, { name: "edit" }, { name: "shell" }] });
    assert.notEqual(hashA, hashB);

    const warm = (at, runId, extra = {}) =>
      tracker.recordRequest({
        chatId: "c3",
        sessionId: "s1",
        runId,
        provider: "claude",
        model: "claude-opus-5-5",
        harness: "botkins",
        api: "anthropic-messages",
        cacheRetention: "long",
        at,
        writeTokens: 10_000,
        write1hTokens: 10_000,
        readTokens: 0,
        inputTokens: 200,
        toolSetHash: hashA,
        ...extra,
      });

    // 3a. Compaction
    warm(t0, "r1");
    const afterCompact = tracker.recordBreak({ chatId: "c3", reason: "compaction", at: t0 + MIN });
    assert.equal(afterCompact.status, "broken");
    assert.equal(afterCompact.brokenReason, "compaction");
    assert.equal(afterCompact.expiresAt, null);
    assert.equal(resolveCacheState(afterCompact, t0 + 2 * MIN).remainingMs, null);
    assert.equal(formatCacheStatus(afterCompact, t0 + 2 * MIN), "cache: broken");
    assert.equal(meterCacheText(afterCompact, t0 + 2 * MIN), "cache broken");

    // 3b. Model switch (explicit break)
    warm(t0 + 5 * MIN, "r2");
    const afterSwitch = tracker.recordBreak({ chatId: "c3", reason: "model_switch", at: t0 + 6 * MIN });
    assert.equal(afterSwitch.status, "broken");
    assert.equal(afterSwitch.brokenReason, "model_switch");
    assert.equal(afterSwitch.expiresAt, null);

    // 3c. Tool-set change (implicit break detected on next request)
    warm(t0 + 10 * MIN, "r3", { toolSetHash: hashA });
    const afterToolChange = tracker.recordRequest({
      chatId: "c3",
      sessionId: "s1",
      runId: "r4",
      provider: "claude",
      model: "claude-opus-5-5",
      harness: "botkins",
      api: "anthropic-messages",
      cacheRetention: "long",
      at: t0 + 12 * MIN,
      writeTokens: 0,
      write1hTokens: 0,
      readTokens: 0,
      inputTokens: 400,
      toolSetHash: hashB,
    });
    assert.ok(afterToolChange.breakRow, "should store tool_set_change break event");
    assert.equal(afterToolChange.breakRow.break_reason, "tool_set_change");

    // 3d. New session (explicit break)
    warm(t0 + 15 * MIN, "r5", { sessionId: "s1" });
    const afterNewSession = tracker.recordBreak({ chatId: "c3", reason: "new_session", sessionId: "s2", at: t0 + 16 * MIN });
    assert.equal(afterNewSession.status, "broken");
    assert.equal(afterNewSession.brokenReason, "new_session");
    assert.equal(afterNewSession.expiresAt, null);

    const report = tracker.chatReport("c3", { title: "Broken chat", botId: "b1", botName: "Alfie", now: t0 + 17 * MIN });
    assert.equal(report.current.status, "broken");
    assert.equal(report.breaks, 4);
  });
});

test("#4 Gap longer than TTL shows expired and counts the next request as a cold miss", () => {
  withStore((store) => {
    const tracker = new CacheWindowTracker({ sqlite: store });
    const t0 = 1_700_000_000_000;

    tracker.recordRequest({
      chatId: "c4",
      sessionId: "s1",
      runId: "r1",
      provider: "claude",
      model: "claude-opus-5-5",
      harness: "botkins",
      api: "anthropic-messages",
      cacheRetention: "short",
      at: t0,
      writeTokens: 10_000,
      write1hTokens: 0,
      readTokens: 0,
      inputTokens: 300,
    });

    // 6 minutes later (> 5m TTL): window is expired before the next request.
    const tGap = t0 + 6 * MIN;
    const beforeNext = tracker.chatState("c4", tGap);
    assert.equal(beforeNext.status, "expired");
    assert.equal(formatCacheStatus(beforeNext, tGap), "cache: expired");
    assert.equal(meterCacheText(beforeNext, tGap), "cache expired");

    // Next request arrives after the gap with 0 read tokens -> counted as a cold miss!
    const nextReq = tracker.recordRequest({
      chatId: "c4",
      sessionId: "s1",
      runId: "r2",
      provider: "claude",
      model: "claude-opus-5-5",
      harness: "botkins",
      api: "anthropic-messages",
      cacheRetention: "short",
      at: tGap,
      writeTokens: 10_500,
      write1hTokens: 0,
      readTokens: 0,
      inputTokens: 350,
    });
    assert.equal(nextReq.priorExpired, true);
    assert.equal(nextReq.coldMiss, true);
    assert.equal(nextReq.row.cold_miss, 1);

    const report = tracker.chatReport("c4", { title: "Gap chat", botId: "b1", botName: "Alfie", now: tGap + MIN });
    assert.equal(report.coldMisses, 1);
    assert.equal(report.rows[0].coldMiss, true);
  });
});

test("#5 OpenAI and Gemini show estimated window labeled as an estimate, never exact", () => {
  withStore((store) => {
    const tracker = new CacheWindowTracker({ sqlite: store });
    const t0 = 1_700_000_000_000;

    const openai = tracker.recordRequest({
      chatId: "c5-openai",
      sessionId: "s-oa",
      runId: "r1",
      provider: "codex",
      model: "gpt-5.4",
      harness: "codex",
      at: t0,
      writeTokens: 0,
      readTokens: 4_000,
      inputTokens: 2_000,
    });
    assert.equal(openai.row.ttl_observed, "auto");
    assert.equal(openai.row.estimated, 1);
    assert.equal(openai.state.status, "estimated");
    assert.equal(formatCacheStatus(openai.state, t0 + MIN), "cache: est.");
    assert.equal(formatCacheShort(openai.state, t0 + MIN), "est.");
    assert.equal(formatCacheMeterLine(openai.state, t0 + MIN), "cache est.");
    assert.equal(meterCacheText(openai.state, t0 + MIN), "cache est.");
    assert.ok(!formatCacheStatus(openai.state, t0 + MIN).includes("left"), "auto-cache must never show an exact countdown");

    const gemini = tracker.recordRequest({
      chatId: "c5-gemini",
      sessionId: "s-gem",
      runId: "r1",
      provider: "google",
      model: "gemini-3-pro",
      harness: "opencode",
      at: t0,
      writeTokens: 0,
      readTokens: 0,
      inputTokens: 4_000,
    });
    assert.equal(gemini.row.ttl_observed, "auto");
    assert.equal(gemini.row.estimated, 1);
    assert.equal(gemini.state.status, "estimated");
    assert.equal(formatCacheStatus(gemini.state, t0 + MIN), "cache: est.");
    assert.equal(meterCacheText(gemini.state, t0 + MIN), "cache est.");
  });
});

test("#6 Provider with no cache fields reports n/a", () => {
  withStore((store) => {
    const tracker = new CacheWindowTracker({ sqlite: store });
    const t0 = 1_700_000_000_000;

    const res = tracker.recordRequest({
      chatId: "c6-ollama",
      sessionId: "s-ol",
      runId: "r1",
      provider: "ollama",
      model: "llama3.3:70b",
      harness: "acp",
      at: t0,
      writeTokens: 0,
      readTokens: 0,
      inputTokens: 3_500,
    });
    assert.equal(res.row.ttl_observed, "unknown");
    assert.equal(res.row.expires_at, null);
    assert.equal(res.state.status, "unknown");
    assert.equal(formatCacheStatus(res.state, t0 + MIN), "cache: n/a");
    assert.equal(formatCacheShort(res.state, t0 + MIN), "n/a");
    assert.equal(meterCacheText(res.state, t0 + MIN), "cache n/a");
  });
});

test("[meter] line includes cache status across exact, expired, broken, estimated, and n/a states", () => {
  const baseTurn = {
    requests: 2,
    input: 1000,
    cacheRead: 9000,
    cacheWrite: 0,
    output: 500,
    apiCost: 0.05,
    priced: true,
    startedAt: 0,
    context: { current: 76_000, limit: 200_000 },
  };
  const chat = { apiCost: 0.1, priced: true };

  assert.match(
    meterLine({ turn: { ...baseTurn, cache: { status: "warm", ttlObserved: "1h", expiresAt: 52 * MIN + 10_000 } }, chat, now: 10_000 }),
    /context 76k\/200k \(38%\) · cache 52m left · turn 2 requests/,
  );
  assert.match(
    meterLine({ turn: { ...baseTurn, cache: { status: "warm", ttlObserved: "5m", expiresAt: 5_000 } }, chat, now: 10_000 }),
    /· cache expired ·/,
  );
  assert.match(
    meterLine({ turn: { ...baseTurn, cache: { status: "broken", ttlObserved: "unknown", brokenReason: "compaction" } }, chat, now: 10_000 }),
    /· cache broken ·/,
  );
  assert.match(
    meterLine({ turn: { ...baseTurn, cache: { status: "estimated", ttlObserved: "auto", estimated: true, expiresAt: 5 * MIN } }, chat, now: 10_000 }),
    /· cache est\. ·/,
  );
  assert.match(
    meterLine({ turn: { ...baseTurn, cache: { status: "unknown", ttlObserved: "unknown" } }, chat, now: 10_000 }),
    /· cache n\/a ·/,
  );

  // advanceMeterCache refreshes in-turn state on Anthropic 1h write + hit.
  const meter = { requests: 1 };
  const s1 = advanceMeterCache(meter, {
    provider: "claude",
    model: "claude-opus-5-5",
    api: "anthropic-messages",
    cacheRetention: "long",
    input: 200,
    cacheRead: 0,
    cacheWrite: 5000,
    cacheWrite1h: 5000,
    now: 1000,
  });
  assert.equal(s1.status, "warm");
  assert.equal(s1.expiresAt, 1000 + TTL_1H_MS);
});

test("provider parsers preserve 5m-only splits without misattributing 1h", () => {
  const split = nativeUsage({ cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 4200 } }, "claude-opus-5-5");
  assert.equal(split.cacheWrite1h, 0);
  assert.equal(split.cacheWrite5m, 4200);
  assert.equal(split.hasCacheCreation, true);

  const reqs = claudeRequests([
    {
      model: "claude-opus-5-5",
      at: 123456,
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 4200,
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 4200 },
      },
    },
  ]);
  assert.equal(reqs[0].cacheWriteTokens, 4200);
  assert.equal(reqs[0].cacheWrite1hTokens, undefined);
  assert.equal(reqs[0].cacheWrite5mTokens, 4200);
  assert.equal(reqs[0].at, 123456);
});

test("Usage > Context report and multi-host merge include cache column, cold-miss count, and TTL mismatch flag", () => {
  withStore((store) => {
    const tracker = new CacheWindowTracker({ sqlite: store });
    const now = 1_700_000_000_000;

    // Chat 1: 1h requested, 5m written -> mismatch; later gap > 5m -> cold miss.
    tracker.recordRequest({
      chatId: "chat-1",
      sessionId: "s1",
      runId: "r1",
      provider: "claude",
      model: "claude-opus-5-5",
      harness: "botkins",
      api: "anthropic-messages",
      cacheRetention: "long",
      at: now - 10 * MIN,
      writeTokens: 10_000,
      write1hTokens: 0,
      readTokens: 0,
      inputTokens: 200,
    });
    tracker.recordRequest({
      chatId: "chat-1",
      sessionId: "s1",
      runId: "r2",
      provider: "claude",
      model: "claude-opus-5-5",
      harness: "botkins",
      api: "anthropic-messages",
      cacheRetention: "long",
      at: now - 2 * MIN,
      writeTokens: 10_500,
      write1hTokens: 0,
      readTokens: 0,
      inputTokens: 250,
    });

    const state = {
      bots: [{ id: "b1", name: "Alfie" }],
      chats: [{ id: "chat-1", botId: "b1", title: "Release prep" }],
      runs: [
        {
          id: "r1",
          chatId: "chat-1",
          botId: "b1",
          time: now - 10 * MIN,
          status: "Completed",
          model: { provider: "claude", model: "claude-opus-5-5", harness: "botkins" },
          usage: { input: 200, output: 100, cacheWrite: 10_000 },
          contextBreakdown: { system: 4000, tools: 3000, subagents: 500, conversation: 2700 },
          firstTokenMs: 900,
        },
      ],
    };

    const report = usageReport(state, { days: 7, now, timeZone: "UTC", cacheWindows: tracker });
    assert.equal(report.context.coldMisses, 1);
    assert.equal(report.context.ttlMismatchSessions, 1);
    assert.equal(report.context.ttlMismatches.length, 1);
    assert.equal(report.byChatContext[0].coldMisses, 1);
    assert.equal(report.byChatContext[0].ttlMismatch, true);
    assert.equal(report.byChatContext[0].cache.status, "warm");
    assert.equal(report.byChatContext[0].cache.ttlObserved, "5m");
    assert.ok(report.tips.some((t) => t.kind === "cache"));

    // Multi-host merge preserves coldMisses, ttlMismatchSessions, and sorting by coldMisses.
    const merged = mergeUsageReports([
      { hostId: "h1", hostName: "Main", isPrimary: true, report },
      { hostId: "h2", hostName: "Mac", isPrimary: false, scopeId: (id) => "rh~h2~" + id, report },
    ]);
    assert.equal(merged.context.coldMisses, 2);
    assert.equal(merged.context.ttlMismatchSessions, 2);
    assert.equal(merged.byChatContext.length, 2);
    const sorted = sortChatContextRows(merged.byChatContext, "coldMisses");
    assert.equal(sorted[0].coldMisses, 1);
  });
});

test("Link chatCache and CLI `botkins usage cache <chat>` return structured JSON and respect owner-only policy", async () => {
  assert.ok(REMOTE_METHODS.has("chatCache"), "chatCache must be in REMOTE_METHODS");
  assert.equal(TEAM_METHODS.chatCache, "owner");
  assert.deepEqual(remoteArgs("chatCache", ["chat-1"]), ["chat-1"]);
  assert.deepEqual(remoteArgs("chatCache", ["chat-1", { limit: 25 }]), ["chat-1", { limit: 25 }]);
  assert.throws(() => remoteArgs("chatCache", ["chat-1", { limit: 999 }]));

  const cmd = COMMANDS.usage.commands.cache;
  assert.ok(cmd, "CLI `usage cache` command must exist");
  let printed = null;
  let called = null;
  await cmd.run({
    args: ["chat-1"],
    options: { limit: "10" },
    client: {
      async call(method, ...args) {
        called = { method, args };
        return {
          chatId: "chat-1",
          title: "Release prep",
          botId: "b1",
          botName: "Alfie",
          now: 1_700_000_000_000,
          current: { status: "warm", ttlObserved: "1h", ttlRequestedMs: TTL_1H_MS, expiresAt: 1_700_000_000_000 + 52 * MIN },
          coldMisses: 1,
          breaks: 0,
          ttlMismatch: false,
          ttlMismatchCount: 0,
          requests: 2,
          rows: [],
        };
      },
    },
    print(data, fmt) {
      printed = { data, text: fmt(data) };
    },
  });
  assert.deepEqual(called, { method: "usage.cache", args: ["chat-1", { limit: 10 }] });
  assert.equal(printed.data.chatId, "chat-1");
  assert.match(printed.text, /cache 52m left/);
  assert.match(printed.text, /cold misses 1/);
});

test("mixed opus + haiku turn keeps opus 1h window warm with 0 breaks and no mismatch", () => {
  assert.equal(isSameModelFamily("claude-opus-5-5-20260501", "claude-opus-5-5"), true);
  assert.equal(isSameModelFamily("claude-opus-5-5", "opus"), true);
  assert.equal(isSameModelFamily("claude-haiku-4-5", "claude-opus-5-5"), false);

  withStore((store) => {
    const warnings = [];
    const tracker = new CacheWindowTracker({ sqlite: store, log: (m) => warnings.push(m) });
    const t0 = 1_700_000_000_000;

    // Bare tracker repro: opus 1h write at T0, haiku 5m write at T0+1s, opus read at T0+2s.
    const r0 = tracker.recordRequest({
      chatId: "c-mix",
      sessionId: "s1",
      runId: "r1#0",
      provider: "claude",
      model: "claude-opus-5-5",
      primaryModel: "claude-opus-5-5",
      harness: "claude",
      api: "anthropic-messages",
      cacheRetention: "long",
      at: t0,
      writeTokens: 12_000,
      write1hTokens: 12_000,
      readTokens: 0,
      inputTokens: 300,
    });
    assert.equal(r0.breakRow, null);
    assert.equal(r0.row.ttl_observed, "1h");

    const r1 = tracker.recordRequest({
      chatId: "c-mix",
      sessionId: "s1",
      runId: "r1#1",
      provider: "claude",
      model: "claude-haiku-4-5",
      primaryModel: "claude-opus-5-5",
      harness: "claude",
      api: "anthropic-messages",
      cacheRetention: "long",
      at: t0 + 1000,
      writeTokens: 2_500,
      write1hTokens: 0,
      readTokens: 0,
      inputTokens: 200,
    });
    assert.equal(r1.scope, "aux");
    assert.equal(r1.breakRow, null);
    assert.equal(r1.ttlMismatch, false);
    // Main window remains warm 1h Opus even immediately after the Haiku helper write.
    assert.equal(r1.state.status, "warm");
    assert.equal(r1.state.model, "claude-opus-5-5");
    assert.equal(r1.state.ttlObserved, "1h");
    assert.equal(r1.state.expiresAt, t0 + TTL_1H_MS);

    const r2 = tracker.recordRequest({
      chatId: "c-mix",
      sessionId: "s1",
      runId: "r1#2",
      provider: "claude",
      model: "claude-opus-5-5",
      primaryModel: "claude-opus-5-5",
      harness: "claude",
      api: "anthropic-messages",
      cacheRetention: "long",
      at: t0 + 2000,
      writeTokens: 0,
      write1hTokens: 0,
      readTokens: 12_000,
      inputTokens: 250,
    });
    assert.equal(r2.scope, "main");
    assert.equal(r2.breakRow, null);
    assert.equal(r2.ttlMismatch, false);
    assert.equal(r2.row.ttl_observed, "1h");
    assert.equal(r2.row.expires_at, t0 + 2000 + TTL_1H_MS);

    const report = tracker.chatReport("c-mix", { title: "Mixed turn", botId: "b1", botName: "Alfie", now: t0 + 8 * MIN });
    assert.equal(report.breaks, 0);
    assert.equal(report.ttlMismatch, false);
    assert.equal(report.coldMisses, 0);
    assert.equal(report.current.status, "warm");
    assert.equal(report.current.ttlObserved, "1h");
    assert.equal(report.current.model, "claude-opus-5-5");
    assert.equal(warnings.length, 0);

    // End-to-end Workspace.recordCacheUsage with multi-model data.requests + subagent agentId row.
    const chat = { id: "c-ws", sessionId: "s-ws", context: { current: 50_000, limit: 200_000 } };
    const fakeWs = {
      cacheWindows: tracker,
      state: { settings: { longPromptCache: true } },
      effectiveModel: () => ({ provider: "claude", model: "claude-opus-5-5", harness: "claude" }),
    };
    Workspace.prototype.recordCacheUsage.call(
      fakeWs,
      chat,
      { id: "run-1", model: { provider: "claude", model: "claude-opus-5-5", harness: "claude" } },
      { cacheRetention: "long", cacheApi: "anthropic-messages", cacheSessionId: "s-ws" },
      {
        type: "assistant.usage",
        data: {
          model: "claude-opus-5-5",
          requests: [
            { model: "claude-opus-5-5", at: t0, inputTokens: 300, outputTokens: 100, cacheWriteTokens: 15_000, cacheWrite1hTokens: 15_000, cacheReadTokens: 0 },
            { model: "claude-haiku-4-5", at: t0 + 1000, inputTokens: 200, outputTokens: 50, cacheWriteTokens: 3_000, cacheReadTokens: 0 },
            { model: "claude-opus-5-5", agentId: "sub-1", at: t0 + 1500, inputTokens: 200, outputTokens: 50, cacheWriteTokens: 4_000, cacheReadTokens: 0 },
            { model: "claude-opus-5-5", at: t0 + 2000, inputTokens: 250, outputTokens: 120, cacheWriteTokens: 0, cacheReadTokens: 15_000 },
          ],
        },
      },
    );
    assert.equal(chat.context.cache.status, "warm");
    assert.equal(chat.context.cache.ttlObserved, "1h");
    assert.equal(chat.context.cache.expiresAt, t0 + 2000 + TTL_1H_MS);
    assert.equal(chat.context.cache.ttlMismatch, undefined);
    const wsReport = tracker.chatReport("c-ws", { title: "WS mixed", botId: "b1", botName: "Alfie", now: t0 + 3000 });
    assert.equal(wsReport.breaks, 0);
    assert.equal(wsReport.ttlMismatch, false);
    assert.equal(wsReport.rows.filter((r) => r.scope === "aux").length, 2);
    assert.equal(wsReport.rows.filter((r) => r.scope === "main").length, 2);

    // Usage summary also ignores aux rows (no false mismatch, active window stays warm 1h Opus).
    const summary = tracker.usageSummary({ fromMs: t0 - MIN, toMs: t0 + 10 * MIN, now: t0 + 3000 });
    assert.equal(summary.ttlMismatchSessions, 0);
    assert.equal(summary.byChat.get("c-ws").cache.ttlObserved, "1h");
    assert.equal(summary.byChat.get("c-ws").breaks, 0);
  });
});

test("compaction followed by session restart records only one compaction break", () => {
  withStore((store) => {
    const tracker = new CacheWindowTracker({ sqlite: store });
    const t0 = 1_700_000_000_000;

    tracker.recordRequest({
      chatId: "c-cmp",
      sessionId: "s1",
      runId: "r1",
      provider: "claude",
      model: "claude-opus-5-5",
      harness: "botkins",
      api: "anthropic-messages",
      cacheRetention: "long",
      at: t0,
      writeTokens: 10_000,
      write1hTokens: 10_000,
      readTokens: 0,
      inputTokens: 300,
    });

    // Compaction fires, then session.compaction_complete or restartSession fires right after before any request.
    tracker.recordBreak({ chatId: "c-cmp", reason: "compaction", at: t0 + 1000 });
    tracker.recordBreak({ chatId: "c-cmp", reason: "compaction", at: t0 + 2000 });
    tracker.recordBreak({ chatId: "c-cmp", reason: "new_session", at: t0 + 3000 });

    const report = tracker.chatReport("c-cmp", { title: "Compacted chat", botId: "b1", botName: "Alfie", now: t0 + 4000 });
    assert.equal(report.breaks, 1);
    assert.equal(report.current.status, "broken");
    assert.equal(report.current.brokenReason, "compaction");
    assert.equal(report.rows.filter((r) => r.eventKind === "break").length, 1);
  });
});

test("a routine writes every request in one batch and reads the 500-row count once, even with a trailing helper", (t) => {
  withStore((store) => {
    const tracker = new CacheWindowTracker({ sqlite: store });
    const chat = { id: "routine", context: {} };
    const at = 1_700_000_000_000;
    const model = "claude-opus-5-5";
    const row = { chat_id: chat.id, provider: "claude", model, at: at - 1, cold_miss: 1 };
    store.insertCacheWindow({ ...row, run_id: "old" });
    store.insertCacheWindow({ ...row, run_id: "keep" });
    store.insertCacheWindow({ ...row, run_id: "helper", scope: "aux" });
    const counts = t.mock.method(store, "countRecentColdMisses");
    const writes = t.mock.method(store, "writeCacheBatch");
    t.mock.method(store, "listCacheWindows", () => assert.fail("fetched entire request history"));
    const requests = Array.from({ length: 498 }, (_, i) => ({ at: at + i, model, cacheReadTokens: 5000 }));
    requests.push({ at: at + 499, model, agentId: "helper" }, null);
    const state = Workspace.prototype.recordCacheUsage.call(
      { cacheWindows: tracker, state: { settings: {} } }, chat, { id: "run", model: { provider: "claude", model } },
      { cacheApi: "anthropic-messages" }, { type: "assistant.usage", data: { requests } },
    );
    assert.equal(state, chat.context.cache);
    assert.equal(state.coldMisses, 1);
    assert.equal(counts.mock.callCount(), 1);
    assert.equal(writes.mock.callCount(), 1);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM cache_windows").get().n, 502);
    assert.equal(store.latestCacheWindow(chat.id).at, at + 497);
    assert.equal(store.countRecentColdMisses(chat.id), 0, "the trailing helper consumes a history slot");
    assert.throws(() => store.writeCacheBatch(() => {
      store.insertCacheWindow({ ...row, run_id: "bad", at: at + 501 });
      throw new Error("write failed");
    }), /write failed/);
    assert.equal(store.latestCacheWindow(chat.id).at, at + 497, "failed batch rolled back");
  });
});

test("SQLite usage totals match memory across chat, harness, session and timestamp boundaries without loading requests", (t) => {
  withStore((store) => {
    const memory = new CacheWindowTracker();
    const tracker = new CacheWindowTracker({ sqlite: store });
    const base = { chat_id: "a", session_id: "s", model: "m", provider: "claude", harness: "claude",
      event_kind: "request", ttl_mismatch: 1, cold_miss: 1, scope: "main" };
    const rows = [
      { at: 9 }, { at: 10 }, { at: 11 }, { at: 12, scope: "aux" },
      { at: 13, session_id: null, harness: null }, { at: 13, session_id: "", harness: "", model: "later" },
      { at: 14, chat_id: "b" }, { at: 15, harness: "botkins", model: "other" },
      { at: 16, event_kind: "break", break_reason: "compaction", ttl_mismatch: 0, cold_miss: 0 },
      { at: 17, model: "latest", session_id: "outside", ttl_mismatch: 0 },
    ];
    for (const [i, item] of rows.entries()) {
      const row = { ...base, ...item, run_id: "r" + i };
      store.insertCacheWindow(row);
      memory._insertRaw(row);
    }
    t.mock.method(store, "listCacheWindowsSince", () => assert.fail("loaded every row in range"));
    for (const chatIds of [null, new Set(["a"]), new Set(), new Set(["b", "gone"])]) {
      for (const harness of [undefined, "claude", "botkins"]) {
        const options = { fromMs: 10, toMs: 16, chatIds, harness, now: 18, chatTitles: new Map([["a", "Alpha"]]) };
        assert.deepEqual(tracker.usageSummary(options), memory.usageSummary(options));
      }
    }
  });
});
