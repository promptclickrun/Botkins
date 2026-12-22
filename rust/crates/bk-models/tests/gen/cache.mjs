// Prompt cache windows: the pure transitions and the tracker over its in-memory store.
import {
  CacheWindowTracker, classifyProviderCache, computeCacheWindowRow, formatCacheRow, isSameModelFamily, meterCacheText, stateFromRow, toolSetHash,
} from "../../../../../desktop/desktop/cache-windows.mjs";
import { play } from "./run.mjs";

const M = 60_000;
const T0 = Date.UTC(2026, 11, 5, 12);
// What the clock says while the steps play: after every row, so a default `now` is the same on both sides.
const NOW = T0 + 50_000 * M;
const call = (name, ...args) => ({ call: name, args });
const req = (over = {}) => ({ chatId: "c1", sessionId: "s1", runId: "r1", provider: "claude", model: "claude-opus-5-5", harness: "botkins", at: T0, inputTokens: 100, readTokens: 0, writeTokens: 0, ...over });
const row = (over = {}) => ({
  chat_id: "c1", session_id: "s1", run_id: "r0", provider: "claude", model: "claude-opus-5-5", harness: "botkins", at: T0 - M, ttl_requested_ms: 3_600_000, ttl_observed: "1h", write_tokens: 0, write_1h_tokens: 0, read_tokens: 10, input_tokens: 5,
  expires_at: T0 + 30 * M, event_kind: "request", break_reason: null, cold_miss: 0, ttl_mismatch: 0, estimated: 0, tool_set_hash: null, scope: "main", ...over,
});

// A row as its values in order: the keys are checked once, by `format` and the first `record`.
const values = (row) => (row ? Object.values(row) : null);
const compact = (done) => (done ? { ...done, breakRow: values(done.breakRow), row: values(done.row) } : done);
const compactReport = (report) => ({ ...report, rows: report.rows.map(values) });

const table = {
  tracker: function () {
    const logs = [];
    return { tracker: new CacheWindowTracker({ log: (line) => logs.push(line) }), logs };
  },
  family: (pairs) => pairs.map(([a, b]) => isSameModelFamily(a, b)),
  classify: (list) => list.map((each) => classifyProviderCache(each)),
  hash: (list) => list.map((each) => toolSetHash(each)),
  compute: (input, prev, options) => compact(computeCacheWindowRow(req(input), prev ? row(prev) : null, options)),
  format: (list) => list.map((each) => formatCacheRow(row(each))),
  state: (cases) => cases.map(([each, options]) => stateFromRow(each && row(each), options)),
  meter: (cases) => cases.map(([each, now]) => meterCacheText(each, now)),
  record(ref, input, options) {
    return compact(ref.tracker.recordRequest(input, options));
  },
  // The first request, whole: every key of a row, in order.
  recordWhole(ref, input) {
    return ref.tracker.recordRequest(input);
  },
  batch: (ref, list) => ref.tracker.recordBatch(list),
  // A long chat is described by its length: request i is a write every third, a haiku side-call every seventh.
  bulk: (ref, count) => { ref.tracker.recordBatch(Array.from({ length: count }, (_, i) => req({ chatId: "L", at: T0 + i * 10 * M, runId: "q" + i, readTokens: 0, writeTokens: i % 3 === 0 ? 5 : 0, scope: i % 7 === 0 ? "aux" : "main", model: i % 7 === 0 ? "claude-haiku-4-5" : "claude-opus-5-5" }))); return count; },
  break: (ref, input) => ref.tracker.recordBreak(input),
  chatState: (ref, id, now) => ref.tracker.chatState(id, now),
  report: (ref, id, options) => compactReport(ref.tracker.chatReport(id, options)),
  reportWhole: (ref, id, options) => ref.tracker.chatReport(id, options),
  summary: (ref, options) => {
    const { chatTitles, chatIds, ...rest } = options;
    const got = ref.tracker.usageSummary({ ...rest, ...(chatTitles && { chatTitles: new Map(chatTitles) }), ...(chatIds && { chatIds: new Set(chatIds) }) });
    // The map of chats is a list of pairs in the golden, in the order the JavaScript made it.
    return { ...got, byChat: [...got.byChat] };
  },
  preview: (ref, id, options, now) => ref.tracker.previewFollowUp(id, options, now),
  warming: (ref, input) => ref.tracker.recordWarming(input),
  prune: (ref, cutoff, limit) => ref.tracker.pruneBefore(cutoff, limit),
  logs: (ref) => ref.logs,
};

export async function steps() {
  const list = [];
  const o = (id) => ({ $obj: id });

  list.push(call("family", [["claude-opus-5-5", "opus"], ["claude-opus-5-5-20251101", "claude-opus-5-5"], ["anthropic/claude-opus-5-5", "claude-opus-5-5"], ["claude-sonnet-5-5", "claude-opus-5-5"], ["", "x"], ["x", ""], ["x", "auto"], ["x", "default"], ["Claude-Opus-5.5", "claude-opus-5-5"], ["gpt-6.2", "gpt-6"], ["gpt-6", "gpt-6.2"], ["gpt-6x", "gpt-6"], ["claude-haiku-4-5", "haiku"], ["haiku-4", "haiku"], ["x-haiku", "haiku"], ["x-haiku-y", "haiku"], ["xhaiku", "haiku"], ["claude-sonnet-5", "sonnet"], ["claude-opus-5", "sonnet"], ["a:b", "a"], ["a@b", "a"], ["a_b", "a"], ["  OPUS  ", "claude-opus-5-5"], ["a/b/gpt-6", "gpt-6"], [null, "x"], [undefined, undefined], ["opus", "claude-opus-5-5"], ["claude/opus", "claude-opus-5-5"]]));
  list.push(call("classify", [
    {}, { provider: "claude" }, { provider: "anthropic", cacheRetention: "long" }, { provider: "claude", harness: "botkins", cacheRetention: "long" }, { provider: "claude", harness: "next", cacheRetention: "short" }, { provider: "claude", harness: "pi", cacheRetention: "long" },
    { provider: "claude", harness: "codex", cacheRetention: "long" }, { provider: "claude", harness: "botkins", cacheRetention: "long", ttlRequestedMs: null }, { provider: "claude", harness: "botkins", cacheRetention: "long", ttlRequestedMs: 300000 }, { provider: "claude", ttlRequestedMs: 0 }, { provider: "claude", ttlRequestedMs: -5 }, { provider: "claude", ttlRequestedMs: 1234.7 },
    { api: "anthropic-messages" }, { api: "anthropic-messages", cacheRetention: "long" }, { model: "x-claude-y", cacheRetention: "long" }, { provider: "openrouter", model: "anthropic/claude-opus-5-5", harness: "legacy", cacheRetention: "short" },
    { provider: "codex" }, { provider: "chatgpt", cacheRetention: "long" }, { provider: "copilot", model: "gpt-6", cacheRetention: "long" }, { provider: "copilot", model: "gemini-3", cacheRetention: "short" }, { provider: "copilot", model: "claude-sonnet", cacheRetention: "long" }, { provider: "openrouter", model: "openai/gpt-6" },
    { provider: "openrouter", model: "o3-mini" }, { provider: "openrouter", model: "o4" }, { provider: "openrouter", model: "o1-preview" }, { provider: "openrouter", model: "o2" }, { provider: "openrouter", model: "gemini-3" }, { provider: "openrouter", model: "kimi-k3" }, { provider: "openrouter", model: "qwen3-coder" }, { provider: "openrouter", model: "chatgpt-4o" }, { provider: "openrouter", model: "llama" },
    { provider: "ollama", model: "gpt-oss", api: "openai-completions" }, { provider: "ollama", model: "gpt-oss" }, { provider: "lmstudio", model: "qwen", api: "openai-responses" }, { provider: "local", api: "google-generative-ai", model: "gemini-x" }, { provider: "x", api: "openai-responses", model: "mine" },
    { provider: "xai", ttlRequestedMs: 3600000 }, { provider: "grok", ttlRequestedMs: null }, { provider: "codex", cacheRetention: "long", ttlRequestedMs: 86400000 }, { provider: "GOOGLE" }, { provider: "Claude" }, { provider: "ANTHROPIC", harness: "BOTKINS", cacheRetention: "LONG" },
  ]));
  list.push(call("hash", [
    {}, { tools: [] }, { tools: ["b", "a", "a"] }, { tools: [{ name: "x" }, { function: { name: "y" } }, { name: "" }, null, 5, { name: 7 }, {}] }, { mcpServers: { zed: 1, alpha: 2 } }, { mcpServers: ["b", 1, null, "a"] }, { mcpServers: "x" }, { skills: ["s", { name: "t" }, { name: "" }, 3] },
    { tools: ["é", "z", "A", "😀", "\uffff"] }, { tools: ["b"], mcpServers: {}, skills: [] }, { tools: 0, mcpServers: "", skills: null }, { tools: "x" }, { mcpServers: { "1": 1, "a": 2, "0": 3 } }, { tools: ["a\"b", "c\\d", "e\nf", "\u2028"] }, { tools: ["Read", "Write", "Bash"], mcpServers: { github: {} }, skills: ["review"] }, undefined,
  ]));

  // The transition of one request.
  // A request and a row are written as what differs from `req()` and `row()`.
  const over = (o) => o;
  const prevOf = (o = {}) => o;
  const cases = [
    [over(), null], [over({ writeTokens: 500 }), null], [over({ writeTokens: 500, write1hTokens: 500 }), null], [over({ writeTokens: 500, write1hTokens: 900 }), null], [over({ readTokens: 800 }), null], [over({ readTokens: 800 }), prevOf({ ttl_observed: "5m", expires_at: T0 + 2 * M })], [over({ readTokens: 800 }), prevOf({ ttl_observed: "1h" })],
    [over({ readTokens: 800 }), prevOf({ ttl_observed: "unknown", expires_at: T0 + 2 * M })], [over({ readTokens: 800, ttlRequestedMs: 3_600_000 }), prevOf({ ttl_observed: "weird" })], [over({ readTokens: 800, cacheRetention: "long" }), null],
    [over({ writeTokens: 400, ttlRequestedMs: 3_600_000 }), null], [over({ writeTokens: 400, cacheRetention: "long" }), null], [over({ writeTokens: 400, cacheRetention: "long", scope: "aux" }), null], [over({ writeTokens: 400, cacheRetention: "short" }), null],
    [over(), prevOf({ expires_at: T0 - 1 })], [over(), prevOf({ expires_at: T0 })], [over(), prevOf({ expires_at: T0 - 1, ttl_observed: "5m" })], [over({ readTokens: 3 }), prevOf({ expires_at: T0 - 1 })], [over({ scope: "aux" }), prevOf({ expires_at: T0 - 1 })], [over(), prevOf({ expires_at: null })],
    [over({ sessionId: "s2", writeTokens: 100 }), prevOf()], [over({ sessionId: "s2", writeTokens: 100 }), prevOf({ expires_at: T0 - 1 })], [over({ sessionId: null }), prevOf()], [over({ sessionId: "s2", scope: "aux" }), prevOf()], [over({ sessionId: "s2" }), prevOf({ session_id: null })], [over({ sessionId: "s2" }), prevOf({ event_kind: "break" })],
    [over({ toolSetHash: "bbb" }), prevOf({ tool_set_hash: "aaa" })], [over({ toolSetHash: "aaa" }), prevOf({ tool_set_hash: "aaa" })], [over({ toolSetHash: "bbb" }), prevOf({ tool_set_hash: null })], [over({ toolSetHash: "bbb", sessionId: "s2" }), prevOf({ tool_set_hash: "aaa" })], [over({ toolSetHash: "bbb", runId: "" }), prevOf({ tool_set_hash: "aaa", harness: null })],
    [over({ provider: "codex", model: "gpt-6", inputTokens: 2000 }), null], [over({ provider: "codex", model: "gpt-6", inputTokens: 100 }), null], [over({ provider: "codex", model: "gpt-6", inputTokens: 600, writeTokens: 500 }), null], [over({ provider: "codex", model: "gpt-6", readTokens: 5 }), null], [over({ provider: "copilot", model: "gpt-6", readTokens: 5, cacheRetention: "long" }), null],
    [over({ provider: "x", model: "mine", readTokens: 5 }), null], [over({ provider: "x", model: "mine", writeTokens: 5 }), null], [over({ provider: "x", model: "mine", write1hTokens: 5 }), null], [over({ provider: "x", model: "mine", inputTokens: 9000 }), null], [over({ provider: "x", model: "mine" }), prevOf({ expires_at: T0 - 1 })],
    [over({ chatId: null, provider: null, model: null, runId: null, sessionId: null }), null], [over({ harness: "next" }), null], [over({ harness: "standard", writeTokens: 5 }), null], [over({ harness: "weird" }), null], [over({ harness: "" }), null], [over({ at: 1234.9 }), null], [over({ at: "x", writeTokens: 1 }).at === "x" ? over({ at: T0 }) : over(), null],
    [over({ writeTokens: -5, readTokens: "7", inputTokens: 5.9 }), null], [over({ writeTokens: 7.9, write1hTokens: 3.2 }), null], [over({ writeTokens: 7, write1hTokens: 70 }), null], [over({ chatId: 42, runId: 7, sessionId: 9 }), null], [over({ ttlRequestedMs: 300000, writeTokens: 5 }), null], [over({ ttlRequestedMs: 3600000, writeTokens: 5, scope: "aux" }), null],
    [over({ model: "claude-haiku-4-5", scope: "aux", readTokens: 5 }), prevOf()],
  ];
  for (const [input, prev] of cases) list.push(call("compute", input, prev, undefined));
  list.push(call("compute", req({ writeTokens: 100, ttlRequestedMs: 3600000 }), null, { hasSessionMismatch: true }));
  list.push(call("compute", req({ writeTokens: 100, ttlRequestedMs: 3600000 }), null, { hasSessionMismatch: false }));
  list.push(call("compute", req({ writeTokens: 100, ttlRequestedMs: 3600000, scope: "aux" }), null, {}));

  list.push(call("format", [{}, ({ harness: "next" }), ({ harness: null }), ({ harness: "" }), ({ event_kind: "break", break_reason: "compaction", scope: "aux", cold_miss: 1, ttl_mismatch: 1, estimated: 1 }), ({ session_id: null, ttl_requested_ms: null, ttl_observed: null, expires_at: null, run_id: null }), ({ scope: "weird", event_kind: "weird" })]));
  const asks = (now) => ({ now });
  list.push(call("state", [
    [null, asks(T0)], [null, { now: T0, coldMisses: 3 }], [{}, asks(T0)], [{}, asks(T0 + 31 * M)], [({ ttl_mismatch: 1 }), asks(T0)], [{}, { now: T0, sessionMismatch: true, coldMisses: 2 }], [({ expires_at: T0 }), asks(T0)], [({ expires_at: null }), asks(T0)], [({ ttl_observed: "unknown", expires_at: null }), asks(T0)], [({ ttl_observed: "", expires_at: null }), asks(T0)],
    [({ ttl_observed: "auto", estimated: 1, expires_at: T0 + 5 * M }), asks(T0)], [({ ttl_observed: "auto", estimated: 0, expires_at: T0 + 5 * M }), asks(T0 + 6 * M)], [({ estimated: 1, expires_at: null, ttl_observed: "unknown" }), asks(T0)], [({ event_kind: "break", break_reason: "model_switch" }), asks(T0)], [({ event_kind: "break", ttl_mismatch: 1 }), { now: T0, coldMisses: 1 }], [({ event_kind: "break", break_reason: null }), { now: T0, sessionMismatch: true }],
  ]));
  const states = [null, { status: "warm", ttlObserved: "1h", expiresAt: T0 + 52 * M }, { status: "warm", ttlObserved: "5m", expiresAt: T0 + 30_000 }, { status: "warm", ttlObserved: "5m", expiresAt: T0 + 59_999 }, { status: "warm", ttlObserved: "5m", expiresAt: T0 + 90_000 }, { status: "warm", ttlObserved: "5m", expiresAt: T0 }, { status: "expired", ttlObserved: "5m", expiresAt: T0 + 5 * M }, { status: "broken" }, { status: "unknown" },
    { status: "estimated", ttlObserved: "auto", expiresAt: T0 + M }, { status: "estimated", ttlObserved: "auto", expiresAt: T0 - 1 }, { ttlObserved: "auto", expiresAt: null }, { estimated: true, expiresAt: T0 + 1 }, { ttlObserved: "unknown", expiresAt: null }, { ttlObserved: "1h" }, { expiresAt: T0 + 5 * M }, {}, "x", 5, { status: "warm", ttlObserved: "1h", expiresAt: "9999999999999" }, { status: "warm", ttlObserved: "1h", expiresAt: T0 + 89 * 60_000 + 29_999 }];
  list.push(call("meter", states.map((each) => [each, T0])));

  // A tracker's life.
  list.push(call("tracker"));
  list[list.length - 1].id = "t1";
  const t = o("t1");
  list.push(call("chatState", t, "c1", T0));
  list.push(call("recordWhole", t, req({ writeTokens: 900, cacheRetention: "long", ttlRequestedMs: 3_600_000 }), undefined));
  list.push(call("record", t, req({ at: T0 + M, runId: "r2", readTokens: 900 }), undefined));
  list.push(call("record", t, req({ at: T0 + 2 * M, runId: "r3", readTokens: 5, model: "claude-haiku-4-5", scope: "aux" }), undefined));
  list.push(call("record", t, req({ at: T0 + 2 * M, runId: "r3b", readTokens: 5, model: "claude-haiku-4-5", primaryModel: "claude-opus-5-5" }), { includeState: false }));
  list.push(call("record", t, req({ at: T0 + 3 * M, runId: "r4", readTokens: 5, agentId: "worker" }), undefined));
  list.push(call("record", t, req({ at: T0 + 4 * M, runId: "r5", readTokens: 5, scope: "main", primaryModel: "x" }), undefined));
  list.push(call("record", t, req({ at: T0 + 10 * M, runId: "r6", writeTokens: 300, ttlRequestedMs: 3_600_000, sessionId: "s2" }), undefined));
  list.push(call("record", t, req({ at: T0 + 11 * M, runId: "r7", writeTokens: 300, ttlRequestedMs: 3_600_000, sessionId: "s2" }), undefined));
  list.push(call("record", t, req({ at: T0 + 12 * M, runId: "r8", writeTokens: 300, ttlRequestedMs: 3_600_000, sessionId: "s3" }), undefined));
  list.push(call("record", t, req({ chatId: "" }), undefined));
  list.push(call("record", t, undefined, undefined));
  list.push(call("record", t, req({ at: T0 + 80 * M, runId: "r9", inputTokens: 40 }), undefined));
  list.push(call("record", t, req({ at: T0 + 81 * M, runId: "r9", inputTokens: 41 }), undefined));
  list.push(call("record", t, req({ at: T0 + 90 * M, runId: "r10", sessionId: "s4", writeTokens: 10, toolSetHash: "aaa" }), undefined));
  list.push(call("record", t, req({ at: T0 + 91 * M, runId: "r11", sessionId: "s4", readTokens: 10, toolSetHash: "bbb" }), undefined));
  list.push(call("logs", t));
  list.push(call("chatState", t, "c1", T0 + 92 * M));
  list.push(call("chatState", t, "nobody", T0));
  list.push(call("break", t, { chatId: "c1", reason: "compaction", at: T0 + 100 * M }));
  list.push(call("break", t, { chatId: "c1", reason: "compaction", at: T0 + 101 * M }));
  list.push(call("break", t, { chatId: "c1", reason: "new_session", at: T0 + 102 * M, sessionId: "s5" }));
  list.push(call("break", t, { chatId: "c1", reason: "model_switch", at: T0 + 103 * M, runId: "r12", provider: "codex", model: "gpt-6", harness: "legacy", toolSetHash: "ccc", sessionId: "s5" }));
  list.push(call("break", t, { chatId: "c1", reason: "nonsense" }));
  list.push(call("break", t, { reason: "compaction" }));
  list.push(call("break", t, { chatId: "c2", reason: "tool_set_change", at: T0 + 5.9 }));
  list.push(call("chatState", t, "c1", T0 + 104 * M));
  list.push(call("batch", t, [
    req({ chatId: "c3", at: T0, runId: "b1", model: "claude-haiku-4-5", scope: "aux", writeTokens: 10 }), req({ chatId: "c3", at: T0 + 1, runId: "b2", scope: "main", writeTokens: 300 }), req({ chatId: "c3", at: T0 + 2, runId: "b3", scope: "main", readTokens: 300 }), req({ chatId: "c3", at: T0 + 3, runId: "b4", scope: "aux", model: "claude-haiku-4-5", readTokens: 5 }),
  ]));
  list.push(call("batch", t, [req({ chatId: "c4", at: T0, runId: "one", readTokens: 1 })]));
  list.push(call("batch", t, [req({ chatId: "c4", at: T0 + 1, runId: "x1", model: "claude-haiku-4-5", scope: "aux" })]));
  list.push(call("batch", t, []));
  list.push(call("preview", t, "c3", { sessionId: "s1", toolSetHash: null, provider: "claude", model: "claude-opus-5-5" }, T0 + 10));
  list.push(call("preview", t, "c3", { sessionId: "s1", toolSetHash: null, provider: "claude", model: "claude-opus-5-5", live: { lastAt: T0 + 1, expiresAt: T0 + 5 * M, provider: "claude", model: "claude-opus-5-5" } }, T0 + 100));
  list.push(call("preview", t, "c3", { sessionId: "s1", toolSetHash: null, provider: "claude", model: "claude-opus-5-5", live: { lastAt: T0 + 1000, expiresAt: T0 + 5 * M, provider: "claude", model: "claude-opus-5-5" } }, T0 + 2000));
  list.push(call("preview", t, "c3", { sessionId: "s1", toolSetHash: null, provider: "codex", model: "claude-opus-5-5" }, T0 + 10));
  list.push(call("preview", t, "c3", { sessionId: "other", toolSetHash: null, provider: "claude", model: "claude-opus-5-5" }, T0 + 10));
  list.push(call("preview", t, "c3", { sessionId: "s1", toolSetHash: null, provider: "claude", model: "opus" }, T0 + 20 * M));
  list.push(call("preview", t, "c3", { sessionId: "s1", toolSetHash: null, provider: "claude", model: "claude-sonnet-5-5" }, T0 + 10));
  list.push(call("preview", t, "nobody", { sessionId: "s1", provider: "claude", model: "m" }, T0));
  list.push(call("preview", t, "c1", { sessionId: "s5", toolSetHash: "zzz", provider: "codex", model: "gpt-6" }, T0 + 105 * M));
  list.push(call("warming", t, { chatId: "c3", sessionId: "s1", model: "claude-opus-5-5", at: T0 + 3 * M, readTokens: 200, writeTokens: 0, write1hTokens: 0, inputTokens: 10 }));
  list.push(call("warming", t, { chatId: "c3", sessionId: "s1", model: "claude-opus-5-5", at: T0 + 4 * M, readTokens: 0, writeTokens: 0 }));
  list.push(call("warming", t, { chatId: "c3", sessionId: "s1", model: "claude-opus-5-5", at: T0, readTokens: 5 }));
  list.push(call("warming", t, { chatId: "c3", sessionId: "other", model: "claude-opus-5-5", at: T0 + 9 * M, readTokens: 5 }));
  list.push(call("warming", t, { chatId: "c3", sessionId: "s1", model: "gpt-6", at: T0 + 9 * M, readTokens: 5 }));
  list.push(call("warming", t, { chatId: "c3", sessionId: "s1", model: "", at: T0 + 9 * M, readTokens: 5 }));
  list.push(call("warming", t, { chatId: "nobody", sessionId: "s1", model: "m", at: T0 + 9 * M, readTokens: 5 }));
  list.push(call("reportWhole", t, "c1", { title: "One", botId: "b", botName: "Pip", limit: 2, now: T0 + 120 * M }));
  list.push(call("report", t, "c1", { title: "One", botId: "b", botName: "Pip", limit: 4, now: T0 + 120 * M }));
  list.push(call("report", t, "c3", { now: T0 + 3 }));
  list.push(call("report", t, "c4", { limit: 0, now: T0 + 3 }));
  list.push(call("report", t, "c1", { limit: 2.9, now: T0 + 120 * M }));
  list.push(call("report", t, "nobody", { now: T0 }));
  list.push(call("summary", t, { fromMs: T0 - 1, toMs: T0 + 200 * M, now: T0 + 130 * M, chatTitles: [["c1", "One"]] }));
  list.push(call("summary", t, { fromMs: T0, toMs: T0 + 5, now: T0 + 130 * M, chatIds: ["c3"] }));
  list.push(call("summary", t, { fromMs: 0, toMs: T0 + 200 * M, now: T0 + 130 * M, chatIds: [], harness: "botkins" }));
  list.push(call("summary", t, { fromMs: 0, toMs: T0 + 200 * M, now: T0 + 130 * M, harness: "botkins" }));
  list.push(call("summary", t, { fromMs: 0, toMs: T0 + 200 * M, now: T0 + 130 * M, harness: "codex" }));
  list.push(call("summary", t, { fromMs: T0 + 1000 * M, toMs: T0 + 2000 * M, now: T0 }));
  list.push(call("prune", t, T0 + 1, undefined));
  list.push(call("prune", t, NaN, undefined));
  list.push(call("prune", t, T0 - 1, undefined));
  list.push(call("chatState", t, "c4", T0 + 100));
  list.push(call("summary", t, { fromMs: 0, toMs: T0 + 200 * M, now: T0 + 130 * M }));
  // A long chat past the 2000 rows kept, and its cold misses past the 500 counted.
  list.push({ call: "tracker", args: [], id: "long" });
  list.push(call("bulk", o("long"), 2005));
  list.push(call("report", o("long"), "L", { limit: 3, now: T0 + 30_000 * M }));
  const clock = Date.now;
  Date.now = () => NOW;
  try {
    return await play(list, table);
  } finally {
    Date.now = clock;
  }
}
