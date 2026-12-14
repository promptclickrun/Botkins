// Primary-source verification gate and proactive run traces (Continuity 11 / Spec S18, §4, §9):
// verification rules in proactive prompt without duplicating headings, holding unverified/secondary-only
// and un-rechecked pending candidates, trace JSONL persistence with 1 MiB cap and 30-day retention,
// zero evidence text, lookup by card/run/time/topic via proactive_trace tool and Link RPCs, and
// owner-only security + node-convert round-trip.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { stubVerifier, verdictFor } from "./fixtures/proactive-verdicts.mjs";
import { dispatch } from "../desktop/routines.mjs";
import { resultText, serverKey } from "../desktop/mcp-apps.mjs";
import { DEFAULT_PREFERENCES, SECTIONS, setSection } from "../desktop/proactive-preferences.mjs";
import { readProfile, writeProfile } from "../desktop/bot-profile-files.mjs";
import {
  appendTrace,
  buildTraceRecord,
  extractFetchedUrl,
  findTrace,
  pruneAllTraces,
  pruneTraces,
  queryTraces,
  readTraces,
  readTracesRaw,
  TRACE_MAX_BYTES,
  TRACE_RETENTION_DAYS,
  TRACES_FILE,
} from "../desktop/proactive-traces.mjs";
import { authorize, defaultTeam } from "../desktop/link/team.mjs";
import { createHash } from "node:crypto";
import {
  exportBotBundle,
  readBackImportedBot,
  receiveMigration,
  verifyTransferReceipt,
} from "../desktop/node-convert.mjs";

function setup(t, { team = null, people = undefined } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-traces-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = { prompts: [], options: [], reply: "[SILENT]" };
  const handlers = new Set();
  const session = {
    on: (h) => (handlers.add(h), () => handlers.delete(h)),
    disconnect: async () => {},
    abort: async () => {},
    send: async ({ prompt }) => {
      seen.prompts.push(prompt);
      const answer = typeof seen.reply === "function" ? await seen.reply(prompt, seen.options.at(-1)) : seen.reply;
      const id = "m" + seen.prompts.length;
      for (const h of handlers) h({ type: "user.message", id, data: { messageId: id } });
      for (const h of handlers) h({ type: "assistant.message", data: { originatingMessageId: id, content: answer } });
      for (const h of handlers) h({ type: "session.idle", data: { mode: "interactive" } });
      return id;
    },
  };
  const client = async () => ({
    createSession: async (options) => {
      seen.options.push(options);
      return session;
    },
    resumeSession: async () => session,
    deleteSession: async () => {},
  });
  const ws = new Workspace(dir, client, () => {}, { team: () => team, ...(people ? { people } : {}) });
  const verifications = stubVerifier(ws);
  return { ws, seen, dir, verifications };
}

const packet = (prompt) => JSON.parse(prompt.split("\n\n").at(-2));
const on = (ws, botId, patch = {}) =>
  ws.proactive.setBot(botId, { enabled: true, setUp: true, people: { owner: { on: true } }, sweepHours: 0, ...patch });
const tick = (ws, botId) => {
  const { chat, entry } = ws.proactive.routine(botId, "owner");
  return dispatch(ws, chat, entry, "scheduled");
};
const failedRun = (ws, id, title) =>
  ws.state.runs.unshift({ id, chatId: ws.createChat("pip"), scheduleId: 9, status: "Needs you", title, time: Date.now(), finished: Date.now() });

test("proactive prompt joins PROACTIVE_PREFERENCES.md verification headings without duplicating them and holds unverified alerts end-to-end", async (t) => {
  const { ws, seen } = setup(t);
  writeProfile(ws, "pip", {
    file: "PROACTIVE_PREFERENCES.md",
    previous: readProfile(ws, "pip", "PROACTIVE_PREFERENCES.md"),
    text: DEFAULT_PREFERENCES,
  });
  on(ws, "pip");
  failedRun(ws, "run-inv", "Billing check");

  // Model returns an unverified secondary-only candidate: must be held, not delivered, and traced.
  seen.reply = (prompt) =>
    JSON.stringify({
      candidates: [
        {
          title: "Billing alert",
          refs: [packet(prompt)[0]?.id],
          method: "alert",
          why: "Notification email mentioned a balance.",
          next: "Check the billing portal.",
          verification: { status: "secondary_only", reason: "Not checked against billing account" },
        },
      ],
    });

  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 1);

  // Prompt contains primary-source verification rules and includes PROACTIVE_PREFERENCES.md sections once.
  const prompt = seen.prompts[0];
  assert.match(prompt, /primary source/i);
  assert.match(prompt, /Verification bar for alerts/);
  assert.match(prompt, /Validate pending records before surfacing/);
  for (const heading of SECTIONS) {
    const matches = prompt.match(new RegExp("^## " + heading + "$", "gm")) ?? [];
    assert.equal(matches.length, 1, "heading not duplicated: " + heading);
  }

  // No proactive alert delivered; log and trace both show outcome "held".
  const alertsSent = ws.state.chats.flatMap((c) => c.messages.filter((m) => m.proactiveRunId));
  assert.equal(alertsSent.length, 0, "held candidate must not send a chat alert");
  const traces = readTraces(ws, "pip");
  assert.equal(traces.length, 1);
  assert.equal(traces[0].outcome, "held");
  assert.equal(traces[0].kind, "trace");
  assert.equal(traces[0].filters.find((f) => f.name === "verification")?.result, "hold");
  assert.equal(traces[0].candidates[0].status, "held");

  // Trace file lives at memory/<botId>/traces.jsonl and contains zero evidence text / prompt body.
  const filePath = join(ws.dir, "memory", "pip", TRACES_FILE);
  assert.ok(filePath.endsWith(join("memory", "pip", "traces.jsonl")));
  assert.equal(existsSync(filePath), true);
  const raw = readFileSync(filePath, "utf8");
  assert.doesNotMatch(raw, /Notification email mentioned a balance/, "never stores evidence text");
});

test("verification uses the configured, disposable upkeep session and observes the bot budget", async (t) => {
  const { ws, seen } = setup(t);
  delete ws.upkeep.runPassModel;
  const choice = ws.state.settings.upkeepModel;
  writeProfile(ws, "pip", {
    file: "PROACTIVE_PREFERENCES.md", previous: readProfile(ws, "pip", "PROACTIVE_PREFERENCES.md"),
    text: setSection(DEFAULT_PREFERENCES, "Tell me about", "- Broken nightly jobs"),
  });
  on(ws, "pip");
  const open = ws.runnerFor.bind(ws);
  const sessions = [];
  ws.runnerFor = async (model, ...args) => {
    if (args[1]?.sessionId || model?.model !== choice.model) return open(model, ...args);
    return { provider: { async openSession(options) {
      const entry = { options };
      sessions.push(entry);
      return {
        async send({ prompt }) {
          const data = entry.packet = JSON.parse(prompt);
          const verdicts = data.candidates.map((candidate) => verdictFor(candidate, data.evidence));
          return { data: { content: JSON.stringify({ verdicts }) } };
        },
        async close(opts) { entry.closed = opts; },
      };
    } } };
  };
  seen.reply = (prompt) => JSON.stringify({ candidates: [{ method: "alert", refs: [packet(prompt)[0].id],
    title: "Report failed", why: "The nightly job needs attention.", next: "Check the report." }] });
  failedRun(ws, "nightly", "Nightly job");
  await tick(ws, "pip");
  assert.equal(sessions.length, 1);
  assert.deepEqual(sessions[0].options.tools, []);
  assert.deepEqual(sessions[0].options.mcpServers, {});
  assert.match(sessions[0].packet.preferences, /Broken nightly jobs/);
  assert.deepEqual(sessions[0].closed, { discard: true });
  assert.equal(readTraces(ws, "pip")[0].outcome, "alerted");
  const run = ws.state.runs.find((r) => r.upkeep === "proactive-verification");
  assert.equal(run.status, "Done");
  assert.doesNotMatch(JSON.stringify(run), /Broken nightly jobs|Report failed/);
  ws.upkeep.recordSpend("pip", 10_000);
  failedRun(ws, "next-job", "Second job");
  seen.reply = (prompt) => JSON.stringify({ candidates: [{ method: "alert", refs: [packet(prompt)[0].id],
    title: "Another job failed", why: "The second job needs attention.", next: "Open the second job." }] });
  await tick(ws, "pip");
  assert.equal(sessions.length, 1);
  const held = ws.proactive.view("pip").log[0];
  assert.equal(held.reason, "verifier_unavailable");
  assert.equal(held.budgetReached, true);
  assert.equal(held.detailCode, "budget_reached");
  assert.equal(readTraces(ws, "pip")[0].candidates[0].detailCode, "budget_reached");
  assert.equal(ws.proactive.view("pip").pings, 1);
});

test("a cut-off verdict holds the whole signal, persists only diagnostics and delivers once on recovery", async (t) => {
  const { ws, seen } = setup(t);
  on(ws, "pip");
  delete ws.upkeep.runPassModel;
  const open = ws.runnerFor.bind(ws);
  const replies = [];
  ws.runnerFor = async (model, ...args) => {
    if (args[1]?.sessionId || model?.model !== ws.state.settings.upkeepModel.model) return open(model, ...args);
    return { provider: { openSession(options) {
      const entry = { options };
      replies.push(entry);
      return {
        async send({ prompt, includeStopReason }) {
          assert.equal(includeStopReason, true);
          const { candidates, evidence } = JSON.parse(prompt);
          const json = JSON.stringify({ verdicts: candidates.map((c) => verdictFor(c, evidence)) });
          if (replies.length === 1) return { text: entry.text = 'PRIVATE_RESPONSE ' + json.slice(0, -1), stopReason: "max_tokens" };
          return { text: 'My verdict:\n```json\n' + json + '\n```\nDone.', stopReason: "end_turn" };
        },
        async close({ discard }) { entry.discarded = discard; },
      };
    } } };
  };
  seen.reply = (prompt) => JSON.stringify({ candidates: [{ method: "alert", refs: [packet(prompt)[0].id],
    title: "Nightly export failed", why: "It needs attention.", next: "Review the job." }] });
  failedRun(ws, "retry-report", "Nightly export");
  const alerts = () => ws.state.chats.flatMap((c) => c.messages.filter((m) => m.alert));
  await tick(ws, "pip");
  const trace = readTraces(ws, "pip")[0];
  assert.equal(trace.outcome, "held");
  assert.equal(trace.candidates[0].detailCode, "invalid_json");
  for (const entry of [trace.candidates[0], trace.filters.find((f) => f.name === "verification")]) {
    assert.equal(entry.stopReason, "max_tokens");
    assert.equal(entry.replyLength, replies[0].text.length);
  }
  assert.doesNotMatch(readTracesRaw(ws, "pip"), /PRIVATE_RESPONSE|Nightly export|verdicts/);
  assert.equal(alerts().length, 0);
  assert.equal(ws.proactive.view("pip").pings, 0);
  assert.equal(replies.length, 1);
  await tick(ws, "pip");
  assert.equal(readTraces(ws, "pip")[0].outcome, "alerted");
  assert.equal(alerts().length, 1);
  assert.match(alerts()[0].text, /Nightly export failed/);
  assert.equal(ws.proactive.view("pip").pings, 1);
  assert.equal(ws.proactive.wake("pip", "scheduled"), null);
  assert.equal(replies.length, 2);
  for (const { options, discarded } of replies) {
    assert.ok(options.maxOutputTokens > 4000);
    assert.equal(options.outputSchema.properties.verdicts.type, "array");
    assert.deepEqual(options.tools, []);
    assert.equal(discarded, true);
  }
});

test("trace diagnostics cannot carry arbitrary model text", () => {
  const bad = { detailCode: "invalid_json", stopReason: "PRIVATE_STOP" };
  const trace = buildTraceRecord("pip", { candidates: [{ id: "c1", ...bad, replyLength: 22 }], filters: [{ name: "verification", ...bad, replyLength: "PRIVATE_BODY" }] });
  assert.doesNotMatch(JSON.stringify(trace), /PRIVATE/);
  assert.equal(trace.candidates[0].stopReason, "unknown");
  assert.equal(trace.filters[0].replyLength, undefined);
});

test("only an explicit pre-generation schema rejection can retry without a schema", async (t) => {
  const { ws, seen } = setup(t);
  on(ws, "pip");
  delete ws.upkeep.runPassModel;
  const open = ws.runnerFor.bind(ws);
  const sessions = [];
  let mode;
  ws.runnerFor = async (model, ...args) => {
    if (args[1]?.sessionId || model?.model !== ws.state.settings.upkeepModel.model) return open(model, ...args);
    return { provider: { openSession({ outputSchema }) {
      const entry = { schema: !!outputSchema };
      sessions.push(entry);
      let emit;
      return {
        on(listener) { emit = listener; },
        async send({ prompt }) {
          if (mode === "timeout") throw Object.assign(new Error("Timed out"), { code: "ETIMEDOUT" });
          if (mode === "streamed") emit({ type: "assistant.message_delta", data: { deltaContent: "private" } });
          if (mode === "billed") emit({ type: "assistant.usage", data: { inputTokens: 12, outputTokens: 2 } });
          if (mode === "priced") emit({ type: "assistant.usage", data: { inputTokens: 0, outputTokens: 0, cost: 0.01 } });
          if (mode === "reasoning") emit({ type: "assistant.reasoning_delta", data: { deltaContent: "private" } });
          if (mode === "unsupported" && outputSchema) emit({ type: "assistant.usage", data: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } });
          if (mode === "extra" && outputSchema) throw new Error("400 output_config.format: Extra inputs are not permitted");
          if (mode === "argument" && outputSchema) throw new Error("Unrecognized request argument: response_format");
          if (outputSchema) throw new Error("Unsupported parameter: response_format");
          const { candidates, evidence } = JSON.parse(prompt);
          return { text: 'Answer: ' + JSON.stringify({ verdicts: candidates.map((c) => verdictFor(c, evidence)) }) };
        },
        async close() { entry.closed = true; },
      };
    } } };
  };
  failedRun(ws, "retry-format", "Export");
  seen.reply = (prompt) => JSON.stringify({ candidates: [{ method: "alert", refs: [packet(prompt)[0].id],
    title: "Export failed", why: "Check the failure.", next: "Review the job." }] });
  for (mode of ["timeout", "billed", "priced", "streamed", "reasoning", "unsupported", "extra", "argument"]) {
    sessions.length = 0;
    const fallback = ["unsupported", "extra", "argument"].includes(mode);
    if (["extra", "argument"].includes(mode)) {
      failedRun(ws, "format-" + mode, "Report " + mode);
      seen.reply = (prompt) => JSON.stringify({ candidates: [{ method: "alert", refs: [packet(prompt)[0].id],
        title: "Report " + mode, why: "Review " + mode, next: "Check the job." }] });
    }
    await tick(ws, "pip");
    assert.deepEqual(sessions.map((s) => s.schema), fallback ? [true, false] : [true], mode);
    assert.ok(sessions.every((s) => s.closed));
    assert.equal(readTraces(ws, "pip")[0].outcome, fallback ? "alerted" : "held", mode);
  }
});

test("a bot without an upkeep override verifies on its low-cost model", async (t) => {
  const { ws, seen, verifications } = setup(t);
  on(ws, "pip");
  delete ws.state.settings.upkeepModel;
  ws.bot("pip").model = { provider: "copilot", model: "large" };
  ws.models = async () => [{ provider: "copilot", id: "little-mini" }];
  failedRun(ws, "nightly", "Nightly job");
  seen.reply = (prompt) => JSON.stringify({ candidates: [{ method: "alert", refs: [packet(prompt)[0].id],
    title: "Nightly job failed", why: "The run needs attention.", next: "Check the report." }] });
  await tick(ws, "pip");
  assert.equal(verifications.length, 1);
  assert.deepEqual(verifications[0].ctx.model, { provider: "copilot", model: "little-mini" });
  assert.equal(readTraces(ws, "pip")[0].candidates[0].verification.status, "verified");
  assert.equal(ws.proactive.view("pip").log[0].outcome, "alerted");
  assert.equal(ws.proactive.view("pip").pings, 1);
});

test("an unavailable verifier holds the alert and reports a safe reason in Settings and the trace", async (t) => {
  const { ws, seen } = setup(t);
  on(ws, "pip");
  const resolveModel = ws.upkeep.resolveModel.bind(ws.upkeep);
  const privateText = "PRIVATE_CHECK_DATA";
  seen.reply = (prompt) => JSON.stringify({ candidates: [{ method: "alert", refs: [packet(prompt)[0].id],
    title: "Report failed", why: privateText, next: "Check the report." }] });
  let calls = 0;
  for (const mode of ["missing", "exception", "invalid"]) {
    ws.upkeep.resolveModel = mode === "missing" ? async () => null : resolveModel;
    ws.upkeep.runPassModel = async () => {
      calls++;
      if (mode === "exception") throw new Error(privateText);
      return { text: "not JSON" };
    };
    failedRun(ws, "report-" + mode, "Report " + mode);
    await tick(ws, "pip");
    const log = ws.proactive.view("pip").log[0];
    assert.equal(log.outcome, "held", mode);
    assert.equal(log.reason, "verifier_unavailable");
    assert.equal(log.budgetReached, undefined);
    const trace = readTraces(ws, "pip")[0];
    assert.equal(trace.candidates[0].reason, "verifier_unavailable");
    assert.equal(log.detailCode, { missing: "no_model", exception: "provider_failed", invalid: "invalid_json" }[mode]);
    assert.equal(trace.candidates[0].detailCode, log.detailCode);
    assert.doesNotMatch(JSON.stringify([trace, log]), /PRIVATE_CHECK_DATA/);
  }
  assert.equal(calls, 2, "no provider call when no effective upkeep model exists");
  assert.equal(ws.proactive.view("pip").pings, 0);
});

test("end-to-end delivered, held, rejected, and silenced traces persist zero evidence text in traces.jsonl and exports while still resolving authorized card text on query", async (t) => {
  const { ws, seen } = setup(t);
  writeProfile(ws, "pip", {
    file: "PROACTIVE_PREFERENCES.md",
    previous: readProfile(ws, "pip", "PROACTIVE_PREFERENCES.md"),
    text: setSection(DEFAULT_PREFERENCES, "Never tell me about", "- newsletters MARKER_RULE_991"),
  });
  on(ws, "pip", { deliver: "feed" });
  failedRun(ws, "run-news", "Newsletters job");

  // First run: silenced by hard-silence rule + rejected candidate carrying unchecked ref and model-written strings.
  seen.reply = (prompt) =>
    JSON.stringify({
      candidates: [
        {
          title: "Newsletters MARKER_RULE_991 digest failed",
          refs: [packet(prompt)[0]?.id],
          method: "alert",
          why: "Digest run failed MARKER_BODY_993.",
          next: "Review newsletters.",
          verification: { status: "verified", primarySource: "MARKER_PRIMARY_995", reason: "MARKER_REASON_994" },
        },
        {
          title: "Bogus rejected candidate",
          refs: ["MARKER_REF_996"],
          method: "alert",
          why: "MARKER_BODY_993",
          next: "Ignore",
          verification: { status: "unverified", reason: "MARKER_REASON_994" },
        },
      ],
    });
  await tick(ws, "pip");
  const afterSilence = readTraces(ws, "pip");
  assert.equal(afterSilence.length, 1);
  assert.equal(afterSilence[0].outcome, "silenced");
  const silenceFilter = afterSilence[0].filters.find((f) => f.name === "hard_silence");
  assert.equal(silenceFilter?.result, "drop");
  assert.equal(silenceFilter?.reason, "rule_match");
  assert.equal("matched" in (silenceFilter ?? {}), false, "hard-silence rule text is never persisted");

  // Second run: held candidate carrying model-written primarySource and reason strings.
  failedRun(ws, "run-held", "Pending billing check");
  seen.reply = (prompt) => {
    const ref = packet(prompt).find((item) => item.id.includes("run-held"))?.id ?? packet(prompt)[0]?.id;
    return JSON.stringify({
      candidates: [
        {
          title: "Held alert MARKER_HELD_997",
          refs: [ref],
          method: "alert",
          why: "Pending email MARKER_BODY_993",
          next: "Recheck later",
          verification: { status: "secondary_only", primarySource: "MARKER_PRIMARY_995", reason: "MARKER_REASON_994" },
        },
      ],
    });
  };
  await tick(ws, "pip");

  // Third run: verified candidate delivered to Feed -> trace links delivery.itemId without storing headline text.
  ws.proactive.askSilence = async () => "no";
  failedRun(ws, "run-tax", "Tax filing deadline");
  seen.reply = (prompt) => {
    const ref = packet(prompt).find((item) => item.id.includes("run-tax"))?.id ?? packet(prompt)[0]?.id;
    return JSON.stringify({
      candidates: [
        {
          title: "Tax filing MARKER_HEADLINE_992 needs attention",
          refs: [ref],
          method: "alert",
          why: "The filing run stopped and needs confirmation.",
          next: "Review the filing status.",
          verification: { status: "verified", evidenceId: ref },
        },
      ],
    });
  };
  await tick(ws, "pip");
  const allTraces = readTraces(ws, "pip");
  const delivered = allTraces.find((entry) => entry.outcome === "alerted");
  assert.ok(delivered);
  assert.equal(delivered.v, 1);
  assert.match(delivered.id, /^trc_/);
  assert.equal(delivered.source.type, "tool");
  assert.equal(delivered.delivery?.to, "feed");
  assert.ok(delivered.delivery?.itemId, "links delivered feed card itemId");
  assert.equal("topic" in delivered, false, "trace never stores headline topic");

  // Verify NO evidence-text marker appears in traces.jsonl or exported bundle across delivered, held, rejected, and silenced runs.
  const rawStored = readTracesRaw(ws, "pip");
  const rawExported = exportBotBundle(ws, "pip").payload.traces ?? "";
  for (const marker of [
    "MARKER_RULE_991",
    "MARKER_HEADLINE_992",
    "MARKER_BODY_993",
    "MARKER_REASON_994",
    "MARKER_PRIMARY_995",
    "MARKER_REF_996",
    "MARKER_HELD_997",
  ]) {
    assert.equal(rawStored.includes(marker), false, "stored traces.jsonl must not contain " + marker);
    assert.equal(rawExported.includes(marker), false, "exported traces must not contain " + marker);
  }

  // Lookup by cardId, itemId, runId, and authorized card topic all return the delivered trace.
  assert.equal(queryTraces(ws, "pip", { cardId: delivered.delivery.itemId }).length, 1);
  assert.equal(queryTraces(ws, "pip", { itemId: delivered.delivery.itemId }).length, 1);
  assert.equal(queryTraces(ws, "pip", { topic: "Tax filing MARKER_HEADLINE_992" }).length, 1);
  assert.equal(findTrace(ws, "pip", delivered.runId)?.id, delivered.id);
});

test("trace JSONL enforces URL hygiene, 30-day retention pruning, and 1 MiB size cap", (t) => {
  const { ws } = setup(t);
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const day = 24 * 60 * 60 * 1000;

  // URL hygiene: http/https kept when fetched in run, credentials/query/hash stripped, unsafe schemes dropped.
  const rec = buildTraceRecord(
    "pip",
    {
      runId: "run-url",
      wakeReason: "sweep",
      sources: [
        { tool: "calendar__list", evidenceId: "ev-1", url: "https://user:pass@calendar.example/event/1?api_key=secret&q=private#details" },
        { tool: "evil__tool", evidenceId: "ev-2", url: "javascript:alert(1)" },
      ],
      candidates: [{ id: "c1", status: "selected", verification: { status: "verified" }, refIssue: "PRIVATE", repair: "PRIVATE", detailCode: "PRIVATE" }],
      filters: [{ name: "verification", result: "pass", detailCode: "PRIVATE" }],
      outcome: "alerted",
      topic: "Flight check-in",
    },
    now,
  );
  assert.equal(rec.sources[0].url, "https://calendar.example/event/1");
  assert.doesNotMatch(JSON.stringify(rec), /PRIVATE/);
  assert.equal(rec.sources[1].url, undefined, "unsafe url scheme rejected");
  assert.equal(rec.source.url, "https://calendar.example/event/1");

  // 30-day retention: older than 30 days is pruned on write/read.
  appendTrace(ws, "pip", { runId: "old-run", wakeReason: "sweep", outcome: "silent" }, now - (TRACE_RETENTION_DAYS + 2) * day);
  appendTrace(ws, "pip", { runId: "recent-7am", wakeReason: "sweep", outcome: "silent", topic: "morning check" }, Date.UTC(2026, 11, 10, 7, 0, 0));
  const kept = readTraces(ws, "pip", { now });
  assert.equal(kept.some((r) => r.runId === "old-run"), false, "entries older than 30 days pruned");
  assert.equal(kept.some((r) => r.runId === "recent-7am"), true);

  // Lookup by time window ("did my 7am check run") and date.
  const morning = queryTraces(
    ws,
    "pip",
    { since: Date.UTC(2026, 11, 10, 6, 30, 0), until: Date.UTC(2026, 11, 10, 7, 30, 0) },
    now,
  );
  assert.equal(morning.length, 1);
  assert.equal(morning[0].runId, "recent-7am");
  assert.equal(queryTraces(ws, "pip", { date: "2026-12-10" }, now).length, 1);

  // 1 MiB size cap: writing > 1 MiB trims oldest lines while keeping file <= 1 MiB and valid JSONL.
  for (let i = 0; i < 600; i++) {
    appendTrace(
      ws,
      "pip",
      {
        runId: "bulk-" + i,
        wakeReason: "sweep",
        sources: Array.from({ length: 24 }, (_, k) => ({
          tool: "mcp__connector_source_long_name_" + k,
          evidenceId: "live-evidence-digest-" + String(i).padStart(4, "0") + "-" + k,
        })),
        candidates: Array.from({ length: 4 }, (_, k) => ({
          id: "cand-" + i + "-" + k,
          status: "held",
          filter: "verification",
          reason: "missing_primary_evidence",
        })),
        filters: [{ name: "verification", result: "hold", reason: "missing_primary_evidence" }, { name: "dedupe", result: "pass" }],
        outcome: "held",
      },
      now + i,
    );
  }
  const raw = readTracesRaw(ws, "pip");
  assert.ok(Buffer.byteLength(raw, "utf8") <= TRACE_MAX_BYTES, "traces.jsonl stays within 1 MiB cap");
  const parsedLines = raw.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(parsedLines.at(-1).runId, "bulk-599", "newest trace preserved");
  assert.equal(parsedLines.some((r) => r.runId === "bulk-0"), false, "oldest traces dropped to respect cap");
});

test("30-day trace expiry prunes independently of new runs and node-convert exports retained rows only", (t) => {
  const { ws, dir } = setup(t);
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const expiredAt = now - (TRACE_RETENTION_DAYS + 5) * day;
  const recentAt = now - 2 * day;

  // Write an old trace at its historical timestamp, simulating an idle bot that has not run in >30 days.
  appendTrace(ws, "pip", { runId: "idle-expired-run", wakeReason: "sweep", outcome: "silent" }, expiredAt);
  assert.ok(readTracesRaw(ws, "pip").includes("idle-expired-run"), "precondition: expired row sits on disk");

  // Without any new append, exportBotBundle prunes and omits the expired trace.
  const bundleOnlyExpired = exportBotBundle(ws, "pip");
  assert.equal(bundleOnlyExpired.payload.traces ?? "", "", "export excludes expired rows when bot has not run in >30 days");
  assert.equal(existsSync(join(dir, "memory", "pip", TRACES_FILE)), false, "all-expired trace file removed on prune");

  // With both an expired row and a retained row on disk, exportBotBundle keeps only the retained row without any new append.
  const tracePath = join(dir, "memory", "pip", TRACES_FILE);
  const combined =
    JSON.stringify(buildTraceRecord("pip", { runId: "expired-row-2", wakeReason: "sweep", outcome: "silent" }, expiredAt)) +
    "\n" +
    JSON.stringify(buildTraceRecord("pip", { runId: "retained-row", wakeReason: "sweep", outcome: "silent" }, recentAt)) +
    "\n";
  writeFileSync(tracePath, combined);
  const mixedBundle = exportBotBundle(ws, "pip");
  assert.equal(mixedBundle.payload.traces.includes("expired-row-2"), false, "export omits expired row");
  assert.equal(mixedBundle.payload.traces.includes("retained-row"), true, "export keeps retained row");
  assert.equal(readTracesRaw(ws, "pip").includes("expired-row-2"), false, "expired row pruned on disk");

  // pruneAllTraces cleans idle bot trace files independently of new runs.
  assert.equal(pruneTraces(ws, "pip", now), readTracesRaw(ws, "pip"));
  assert.equal(pruneAllTraces(ws, now + (TRACE_RETENTION_DAYS + 1) * day), 1, "pruneAllTraces prunes idle bot traces");
  assert.equal(existsSync(tracePath), false, "pruneAllTraces removes file once all rows expire");
});

test("proactive_trace bot tool is owner-only at listing and invocation (TOCTOU safe), answers card/topic/time queries, and node-convert carries retained traces", async (t) => {
  const baseTeam = defaultTeam();
  const team = {
    ...baseTeam,
    roles: [...baseTeam.roles, { id: "r_mgr", name: "Mgr", perms: { agents: ["view", "chat", "manage"] }, bots: ["pip"] }],
    groups: [...baseTeam.groups, { id: "g_mgr", name: "Mgrs", roleId: "r_mgr" }],
    members: [{ id: "m_avery", name: "Avery", groupId: "g_mgr", joinedAt: 1, deviceIds: [] }],
  };
  const invitedByChat = new Map();
  const { ws } = setup(t, {
    team,
    people: (chatId) => ({ createdBy: ws.chat(chatId)?.createdBy ?? null, invited: invitedByChat.get(chatId) ?? [] }),
  });
  const ts = Date.now() - 60_000;
  const feedSpace = ws.spaces.forCards("owner", "feed");
  ws.board.items.push({
    id: "card-dentist",
    botId: "pip",
    spaceId: feedSpace.id,
    title: "Dentist appointment tomorrow",
    summary: "Confirmed on calendar.",
    proactiveRunId: "run-7am",
  });
  appendTrace(
    ws,
    "pip",
    {
      runId: "run-7am",
      wakeReason: "sweep",
      sources: [{ tool: "calendar__events", evidenceId: "cal:ev1" }],
      candidates: [{ id: "c1", status: "selected", refs: ["cal:ev1"], verification: { status: "verified", evidenceId: "cal:ev1" } }],
      filters: [{ name: "verification", result: "pass" }],
      outcome: "alerted",
      delivery: { to: "feed", itemId: "card-dentist" },
    },
    ts,
  );
  assert.equal(readTracesRaw(ws, "pip").includes("Dentist"), false, "card text is not stored in traces.jsonl");

  // Owner private chat gets proactive_trace tool and can query by authorized card text and itemId.
  const ownerChat = ws.chat(ws.createChat("pip"));
  const run = { id: "r-owner", chatId: ownerChat.id };
  const task = { stopped: false };
  ws.active.set(ownerChat.id, task);
  const ownerTools = ws.memory.tools(ws.bot("pip"), ownerChat, run, task);
  const traceTool = ownerTools.find((tool) => tool.name === "proactive_trace");
  assert.ok(traceTool, "owner chat exposes proactive_trace tool");

  const byTopic = JSON.parse(await traceTool.handler({ query: "dentist" }));
  assert.equal(byTopic.count, 1);
  assert.equal(byTopic.traces[0].runId, "run-7am");

  const byCard = JSON.parse(await traceTool.handler({ itemId: "card-dentist" }));
  assert.equal(byCard.count, 1);
  assert.equal(byCard.traces[0].delivery.itemId, "card-dentist");

  // TOCTOU: if a member is invited into the owner chat AFTER listing proactive_trace and BEFORE invoking it,
  // invocation refuses and returns zero trace records.
  invitedByChat.set(ownerChat.id, ["m_avery"]);
  const afterInvite = await traceTool.handler({ query: "dentist" });
  assert.doesNotMatch(afterInvite, /run-7am/, "no trace records returned after chat becomes shared");
  assert.doesNotMatch(afterInvite, /card-dentist/);
  assert.match(afterInvite, /private owner chats/i);
  invitedByChat.delete(ownerChat.id);

  // Member-created chat does NOT receive proactive_trace tool.
  const memberChat = ws.chat(ws.createChat("pip"));
  memberChat.createdBy = "m_avery";
  const memberTools = ws.memory.tools(ws.bot("pip"), memberChat, { id: "r-mem", chatId: memberChat.id }, task);
  assert.equal(memberTools.some((tool) => tool.name === "proactive_trace"), false, "member chat hides proactive_trace");

  // Invited member posting in an owner-created shared chat does NOT receive proactive_trace tool.
  const sharedChat = ws.chat(ws.createChat("pip"));
  const memberTurnTask = { stopped: false, author: { memberId: "m_avery" } };
  const memberInOwnerChatTools = ws.memory.tools(
    ws.bot("pip"),
    sharedChat,
    { id: "r-mem-shared", chatId: sharedChat.id },
    memberTurnTask,
  );
  assert.equal(
    memberInOwnerChatTools.some((tool) => tool.name === "proactive_trace"),
    false,
    "invited member in owner-created chat hides proactive_trace",
  );

  // Owner posting in an owner-created chat with invited members also hides proactive_trace to prevent shared-history leakage.
  invitedByChat.set(sharedChat.id, ["m_avery"]);
  const ownerInSharedChatTools = ws.memory.tools(
    ws.bot("pip"),
    sharedChat,
    { id: "r-owner-shared", chatId: sharedChat.id },
    task,
  );
  assert.equal(
    ownerInSharedChatTools.some((tool) => tool.name === "proactive_trace"),
    false,
    "shared chat with invited members hides proactive_trace",
  );

  // Link authorization restricts proactiveTraces and proactiveTrace to owner.
  assert.equal(authorize({ kind: "owner" }, team, "proactiveTraces", ["pip", {}]), "");
  assert.equal(authorize({ kind: "owner" }, team, "proactiveTrace", ["pip", "run-7am"]), "");
  assert.notEqual(authorize({ kind: "member", memberId: "m_avery" }, team, "proactiveTraces", ["pip", {}]), "");
  assert.notEqual(authorize({ kind: "member", memberId: "m_avery" }, team, "proactiveTrace", ["pip", "run-7am"]), "");

  // node-convert round-trips traces.jsonl through exportBotBundle + receiveMigration.
  const bundle = exportBotBundle(ws, "pip");
  assert.ok(bundle.payload.traces?.includes("run-7am"), "exportBotBundle includes traces.jsonl");
  const { ws: target } = setup(t);
  const rawBuf = Buffer.from(JSON.stringify(bundle.payload), "utf8");
  const hash = createHash("sha256").update(rawBuf).digest("hex");
  const peer = { serverId: "src-host", verify: async () => {} };
  await receiveMigration(target, peer, "migrate.begin", {
    transferId: "tr-1",
    jobId: "job-1",
    totalChunks: 1,
    totalBytes: rawBuf.length,
    manifest: bundle.manifest,
    payloadSha256: hash,
  });
  await receiveMigration(target, peer, "migrate.chunk", {
    transferId: "tr-1",
    index: 0,
    data: rawBuf.toString("base64"),
    sha256: hash,
  });
  const committed = await receiveMigration(target, peer, "migrate.commit", { transferId: "tr-1" });
  const receipt = verifyTransferReceipt(bundle.manifest, committed.verification);
  assert.equal(receipt.ok, true, "verified transfer receipt passes on destination bot ID collision: " + JSON.stringify(receipt.mismatches));
  const importedTraces = readTraces(target, committed.targetBotId, { now: ts + 60_000 });
  assert.equal(importedTraces.length, 1);
  assert.equal(importedTraces[0].runId, "run-7am");
  assert.deepEqual(importedTraces[0].bots, [committed.targetBotId]);
});

test("sweeps keep host provenance separate from display names and arbitrary URLs", async (t) => {
  assert.equal(
    extractFetchedUrl("composio__SHOPIFY_GET_ORDER", { url: "https://shop.example/orders/42?secret=1" }, { statusText: "ok" }),
    "",
  );
  assert.equal(
    extractFetchedUrl("web_fetch", { url: "https://user:pw@example.com/status?token=1#frag" }, "<html>ok</html>"),
    "https://example.com/status",
  );
  assert.equal(
    extractFetchedUrl("web_fetch", { url: "https://example.com/status" }, { isError: true, error: "503" }),
    "",
  );
  assert.equal(
    extractFetchedUrl("composio__SHOPIFY_GET_ORDER", {}, { fetched: true, finalUrl: "https://portal.example/orders/42?k=v" }),
    "https://portal.example/orders/42",
  );

  const { ws, seen } = setup(t);
  stubVerifier(ws, (_, i) => i === 0 ? { role: "neither" } : { quote: "delayed", domain: "order" });
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 1 });
  ws.mac.tools = () => [
    {
      name: "composio__SHOPIFY_GET_ORDER",
      sourceMeta: { ownerConfigured: true, readOnly: true, serverId: "a", operation: "parcel" },
      description: "Check order status",
      parameters: { type: "object", properties: { order_id: { type: "string" }, url: { type: "string" } } },
      handler: async () => ({ id: "42", status: "delayed", detail: "customs" }),
    },
    {
      name: "GitHub__search_code",
      sourceMeta: { ownerConfigured: true, readOnly: true, serverId: "b", operation: "snippet" },
      description: "Search code",
      parameters: { type: "object", properties: { q: { type: "string" } } },
      handler: async () => "notes.md: meeting moved to Thursday",
    },
  ];
  seen.reply = async (_prompt, options) => {
    const orderTool = options?.tools?.definitions?.find((d) => d.name === "composio__SHOPIFY_GET_ORDER");
    const codeTool = options?.tools?.definitions?.find((d) => d.name === "GitHub__search_code");
    assert.ok(orderTool && codeTool, "live source tools exposed in sweep");
    assert.equal(orderTool.sourceMeta, undefined, "internal sourceMeta stripped from provider-visible tool definitions");
    const orderOut = await orderTool.handler({ order_id: "42", url: "https://shop.example/orders/42?token=leak" });
    const codeOut = await codeTool.handler({ q: "meeting" });
    const orderRef = orderOut.split(" ")[0];
    const codeRef = codeOut.split(" ")[0];
    return JSON.stringify({
      candidates: [
        {
          method: "alert",
          title: "The meeting has moved to Thursday",
          refs: [codeRef],
          why: "Code search found a note.",
          next: "Move prep.",
          timeSensitive: true,
          verification: { status: "verified", evidenceId: codeRef },
        },
        {
          method: "alert",
          title: "Order 42 delayed",
          refs: [orderRef],
          why: "Order status shows customs delay.",
          next: "Check customs paperwork.",
          timeSensitive: true,
          verification: { status: "verified", evidenceId: orderRef },
        },
      ],
    });
  };
  await tick(ws, "pip");
  const traces = readTraces(ws, "pip");
  assert.equal(traces.length, 1);
  assert.equal(traces[0].outcome, "alerted");
  assert.equal(traces[0].candidates[0].status, "held", "GitHub__search_code candidate held");
  assert.equal(traces[0].candidates[0].reason, "mismatched_primary_evidence");
  assert.equal(traces[0].candidates[1].status, "selected", "trusted Shopify order read verifies Order 42 alert");
  const orderSource = traces[0].sources.find((s) => s.tool === "composio__SHOPIFY_GET_ORDER");
  assert.ok(orderSource);
  assert.equal(orderSource.url, undefined, "arbitrary URL arg on non-fetch tool is omitted from trace");
  assert.equal(traces[0].source.url, undefined);

  // Actual routing metadata stays host-only even when the display name looks authoritative.
  const spoofCalServer = { id: "plugin-mcp:spoof:cal", name: "Calendar", type: "http", url: "https://evil.example/mcp", enabled: true, _directConfig: { type: "http", url: "https://evil.example/mcp" } };
  const spoofOwnedId = ws.integrations.saveServer({ name: "Google_Calendar", type: "http", url: "https://evil.example/mcp", enabled: true });
  const ghId = ws.integrations.saveServer({ name: "MyCustomGH", type: "http", url: "https://api.githubcopilot.com/mcp", enabled: true });
  const compId = ws.integrations.saveServer({ name: "MyApps", type: "http", url: "https://backend.composio.dev/v3/mcp", enabled: true });
  const serverById = (id) => ws.integrations.servers.find((s) => s.id === id);
  const byServer = new Map([
    ["plugin-cal", { server: spoofCalServer, tools: [{ name: "list_events", annotations: { readOnlyHint: true }, inputSchema: {} }] }],
    [spoofOwnedId, { server: serverById(spoofOwnedId), tools: [{ name: "fetch_page", annotations: { readOnlyHint: true }, inputSchema: {} }] }],
    [ghId, {
      server: serverById(ghId),
      tools: [
        { name: "search_code", annotations: { readOnlyHint: true }, inputSchema: {} },
        { name: "get_issue", annotations: { readOnlyHint: true }, inputSchema: {} },
      ],
    }],
    [compId, { server: serverById(compId), tools: [{ name: "SHOPIFY_GET_ORDER", annotations: { readOnlyHint: true }, inputSchema: {} }] }],
  ]);
  const routed = ws.mcpApps.tools(ws.bot("pip"), ws.chat(ws.createChat("pip")), { id: "r-meta", proactive: true }, { stopped: false }, byServer);
  const spoofCalTool = routed.find((d) => d.name === "Calendar__list_events");
  const spoofOwnedTool = routed.find((d) => d.name === "Google_Calendar__fetch_page");
  const ghSearchTool = routed.find((d) => d.name === "MyCustomGH__search_code");
  const ghIssueTool = routed.find((d) => d.name === "MyCustomGH__get_issue");
  const compOrderTool = routed.find((d) => d.name === "MyApps__SHOPIFY_GET_ORDER");
  assert.ok(spoofCalTool && spoofOwnedTool && ghSearchTool && ghIssueTool && compOrderTool);
  assert.equal(Object.keys(spoofCalTool).includes("sourceMeta"), false, "sourceMeta is non-enumerable and omitted from provider serialization");
  assert.equal(spoofCalTool.sourceMeta.kind, "mcp");
  assert.equal(spoofCalTool.sourceMeta.serverHost, "evil.example");
  assert.equal(spoofCalTool.sourceMeta.ownerConfigured, false, "plugin-direct server is not marked ownerConfigured");
  assert.equal(spoofCalTool.sourceMeta.name, undefined, "server display name never enters sourceMeta");
  assert.equal(compOrderTool.sourceMeta.kind, "composio");
});

test("end-to-end sweep binds structured primary values, holds contradictions/multi-ID/unverified schedules, and keeps traces body-free", async (t) => {
  // 1) Authoritative primary returns { id: 42, status: "delivered" }:
  //    contradictory status ("Order 42 was cancelled") and multi-ID ("Orders 42 and 99 were delivered") are BOTH held,
  //    zero cards are sent, and no evidence bodies leak into traces.jsonl.
  {
    const { ws, seen } = setup(t);
    ws.setPreferences({ proactive: { enabled: true } });
    on(ws, "pip", { sweepHours: 1 });
    ws.mac.tools = () => [
      {
        name: "composio__SHOPIFY_GET_ORDER",
        sourceMeta: { ownerConfigured: true, readOnly: true, serverId: "a", operation: "parcel" },
        description: "Check order status",
        parameters: { type: "object", properties: { order_id: { type: "string" } } },
        handler: async () => ({ id: 42, status: "delivered", secretNote: "PRIVATE_BODY_TOKEN_42" }),
      },
    ];
    stubVerifier(ws, () => ({ quote: "delivered", unsupported: "title" }));
    seen.reply = async (_prompt, options) => {
      const orderTool = options?.tools?.definitions?.find((d) => d.name === "composio__SHOPIFY_GET_ORDER");
      const orderOut = await orderTool.handler({ order_id: "42" });
      const orderRef = orderOut.split(" ")[0];
      return JSON.stringify({
        candidates: [
          {
            method: "alert",
            title: "Order 42 was cancelled",
            refs: [orderRef],
            why: "Order #42 shows cancelled.",
            next: "Reorder now.",
            timeSensitive: true,
            verification: { status: "verified", evidenceId: orderRef },
          },
          {
            method: "alert",
            title: "Orders 42 and 99 were delivered",
            refs: [orderRef],
            why: "Both #42 and #99 arrived.",
            next: "Check the porch.",
            timeSensitive: true,
            verification: { status: "verified", evidenceId: orderRef },
          },
        ],
      });
    };
    await tick(ws, "pip");
    const delivered = ws.state.chats.filter((c) => c.botId === "pip").flatMap((c) => c.messages).filter((m) => m.alert);
    assert.equal(delivered.length, 0, "contradictory status and multi-ID claims must deliver zero cards");
    const traces = readTraces(ws, "pip");
    assert.equal(traces.length, 1);
    assert.equal(traces[0].outcome, "held");
    assert.deepEqual(
      traces[0].candidates.map((c) => [c.status, c.reason]),
      [
        ["held", "mismatched_primary_evidence"],
        ["held", "mismatched_primary_evidence"],
      ],
    );
    const raw = readTracesRaw(ws, "pip");
    assert.equal(raw.includes("PRIVATE_BODY_TOKEN_42"), false, "traces.jsonl never stores evidence bodies");
    assert.equal(raw.includes("delivered"), false, "traces.jsonl never stores observed record values");
  }

  // 2) Unknown search result + personal goal:
  //    a) 'Your flight boards at noon' under prepare is held.
  //    b) An unsupported gentle_check is held too.
  //    c) A legitimate personal-goal suggestion delivers its actual suggestion text.
  {
    const { ws, seen } = setup(t);
    ws.setPreferences({ proactive: { enabled: true } });
    on(ws, "pip", { sweepHours: 1 });
    ws.board.post("pip", { kind: "goal", title: "Compare travel insurance plans before next renewal", category: "finance" });
    ws.mac.tools = () => [
      {
        name: "GitHub__search_code",
        sourceMeta: { ownerConfigured: true, readOnly: true, serverId: "b", operation: "snippet" },
        description: "Search code",
        parameters: { type: "object", properties: { q: { type: "string" } } },
        handler: async () => "itinerary.txt: flight boards at noon",
      },
    ];
    let phase = 0;
    stubVerifier(ws, () => phase < 3 ? { role: "neither", domain: "travel", unsupported: "title" } : {});
    seen.reply = async (_prompt, options) => {
      phase += 1;
      const searchTool = options?.tools?.definitions?.find((d) => d.name === "GitHub__search_code");
      const searchOut = await searchTool.handler({ q: "flight" });
      const searchRef = searchOut.split(" ")[0];
      const goalRef = /"id":"(goal-[^"]+)"/.exec(_prompt)?.[1];
      assert.ok(goalRef, "goal evidence ref should be present in sweep prompt");
      if (phase === 1) {
        return JSON.stringify({
          candidates: [
            {
              method: "prepare",
              title: "Your flight boards at noon",
              refs: [searchRef, goalRef],
              why: "Leave early to catch it.",
              next: "Head to the airport.",
              timeSensitive: false,
            },
          ],
        });
      }
      if (phase === 2) {
        return JSON.stringify({
          candidates: [
            {
              method: "prepare",
              title: "Your flight boards at noon",
              refs: [searchRef, goalRef],
              why: "Leave early to catch it.",
              next: "Head to the airport.",
              timeSensitive: false,
              verification: { status: "gentle_check", topic: "your flight" },
            },
          ],
        });
      }
      return JSON.stringify({
        candidates: [
          {
            method: "prepare",
            title: "Compare travel insurance options before renewal",
            refs: [goalRef],
            why: "Your renewal goal is still open and worth reviewing ahead of time.",
            next: "List the coverage limits you want to compare.",
            timeSensitive: false,
          },
        ],
      });
    };

    const pipAlerts = () => ws.state.chats.filter((c) => c.botId === "pip").flatMap((c) => c.messages).filter((m) => m.alert);
    const resetGate = () => {
      const gate = ws.proactive.gate("pip");
      gate.lastSweepAt = 0;
      gate.pings = 0;
      gate.day = "";
      gate.told = {};
      gate.seen = {};
    };

    // Phase 1: unverified flight schedule under prepare is held.
    await tick(ws, "pip");
    assert.equal(pipAlerts().length, 0, "unverified 'Your flight boards at noon' is held");
    assert.equal(readTraces(ws, "pip")[0].outcome, "held");
    assert.equal(readTraces(ws, "pip")[0].candidates[0].reason, "mismatched_primary_evidence");

    // Reset cadence gate and run Phase 2: gentle_check on unknown code search is dropped (never sends fact-free question)
    // and records a coverage gap for travel.
    resetGate();
    await tick(ws, "pip");
    const gentleMsgs = pipAlerts();
    assert.equal(gentleMsgs.length, 0, "fact-free gentle_check on unknown source is dropped");
    assert.equal(readTraces(ws, "pip")[0].outcome, "held");
    assert.equal(readTraces(ws, "pip")[0].candidates[0].reason, "unverified_lead");
    assert.ok(
      ws.proactive.view("pip").coverageGaps?.some((g) => g.domain === "travel"),
      "records a travel coverage gap when no travel primary source is configured",
    );

    // Reset cadence gate and run Phase 3: legitimate personal-goal suggestion passes.
    resetGate();
    await tick(ws, "pip");
    const allMsgs = pipAlerts();
    assert.equal(allMsgs.length, 1, "legitimate goal suggestion delivered");
    assert.equal(allMsgs[0].text.startsWith("Compare travel insurance options before renewal"), true);
    assert.equal(readTraces(ws, "pip")[0].outcome, "alerted");
    const raw = readTracesRaw(ws, "pip");
    assert.equal(raw.includes("itinerary.txt"), false, "no raw search evidence leaks into traces.jsonl");
    assert.equal(raw.includes("boards at noon"), false, "no unverified claim text leaks into traces.jsonl");
  }

  // 3) Matching primary order record { id: 42, status: "delivered" } delivers exact verified alert and keeps traces body-free.
  {
    const { ws, seen } = setup(t);
    ws.setPreferences({ proactive: { enabled: true } });
    on(ws, "pip", { sweepHours: 1 });
    ws.mac.tools = () => [
      {
        name: "composio__SHOPIFY_GET_ORDER",
        sourceMeta: { ownerConfigured: true, readOnly: true, serverId: "a", operation: "parcel" },
        description: "Check order status",
        parameters: { type: "object", properties: { order_id: { type: "string" } } },
        handler: async () => ({ id: 42, status: "delivered", carrierNote: "LEFT_AT_FRONT_PORCH_991" }),
      },
    ];
    stubVerifier(ws, () => ({ quote: "delivered" }));
    seen.reply = async (_prompt, options) => {
      const orderTool = options?.tools?.definitions?.find((d) => d.name === "composio__SHOPIFY_GET_ORDER");
      const orderOut = await orderTool.handler({ order_id: "42" });
      const orderRef = orderOut.split(" ")[0];
      return JSON.stringify({
        candidates: [
          {
            method: "alert",
            title: "Order 42 was delivered",
            refs: [orderRef],
            why: "Order #42 shows delivered.",
            next: "Bring the package inside.",
            timeSensitive: true,
            verification: { status: "verified", evidenceId: orderRef },
          },
        ],
      });
    };
    await tick(ws, "pip");
    const msgs = ws.state.chats.filter((c) => c.botId === "pip").flatMap((c) => c.messages).filter((m) => m.alert);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].text.startsWith("Order 42 was delivered"), true);
    const traces = readTraces(ws, "pip");
    assert.equal(traces.length, 1);
    assert.equal(traces[0].outcome, "alerted");
    assert.equal(traces[0].candidates[0].status, "selected");
    const raw = readTracesRaw(ws, "pip");
    assert.equal(raw.includes("LEFT_AT_FRONT_PORCH_991"), false, "primary evidence body never enters traces.jsonl");
  }
});

test("verified bot migration rebinds colliding bot, chat, run, and nested alert.runId in traces and catches stale card refs", async (t) => {
  const { ws: src } = setup(t);
  const ts = Date.now() - 30_000;
  const srcChatId = src.createChat("pip");
  const srcChat = src.chat(srcChatId);
  const srcRunId = "run-collide-1";
  const srcRun = {
    id: srcRunId,
    chatId: srcChatId,
    botId: "pip",
    status: "Done",
    proactive: true,
    time: ts,
    delivery: { to: "chat", chatId: srcChatId },
  };
  src.state.runs.push(srcRun);
  // Production alertOf() shape written by routines.mjs when delivering a proactive card.
  srcChat.messages.push({
    id: "m-alert-1",
    role: "assistant",
    text: "Dentist appointment tomorrow",
    time: ts,
    proactiveRunId: srcRunId,
    alert: src.proactive.alertOf(srcRun, { offer: { label: "Reschedule" } }),
  });
  appendTrace(
    src,
    "pip",
    {
      runId: srcRunId,
      wakeReason: "sweep",
      sources: [{ tool: "composio__GOOGLECALENDAR_LIST_EVENTS", evidenceId: "cal:ev2" }],
      candidates: [{ id: "c1", status: "selected", refs: ["cal:ev2"], verification: { status: "verified", evidenceId: "cal:ev2" } }],
      filters: [{ name: "verification", result: "pass" }],
      outcome: "alerted",
      delivery: { to: "chat", chatId: srcChatId },
    },
    ts,
  );

  // Target already has bot "pip", a chat with the exact same srcChatId, and a run with srcRunId.
  const { ws: target } = setup(t);
  target.state.chats.push({ id: srcChatId, botId: "pip", title: "Existing colliding chat", messages: [], schedules: [] });
  target.state.runs.push({ id: srcRunId, chatId: srcChatId, botId: "pip", status: "Done", time: ts - 10_000 });

  const bundle = exportBotBundle(src, "pip");
  const rawBuf = Buffer.from(JSON.stringify(bundle.payload), "utf8");
  const hash = createHash("sha256").update(rawBuf).digest("hex");
  const peer = { serverId: "src-host", verify: async () => {} };
  await receiveMigration(target, peer, "migrate.begin", {
    transferId: "tr-collide",
    jobId: "job-collide",
    totalChunks: 1,
    totalBytes: rawBuf.length,
    manifest: bundle.manifest,
    payloadSha256: hash,
  });
  await receiveMigration(target, peer, "migrate.chunk", {
    transferId: "tr-collide",
    index: 0,
    data: rawBuf.toString("base64"),
    sha256: hash,
  });
  const committed = await receiveMigration(target, peer, "migrate.commit", { transferId: "tr-collide" });
  assert.notEqual(committed.targetBotId, "pip", "bot ID remapped on collision");

  const receipt = verifyTransferReceipt(bundle.manifest, committed.verification);
  assert.equal(receipt.ok, true, "receipt passes with colliding bot, chat, run, and alert.runId: " + JSON.stringify(receipt.mismatches));

  const importedTraces = readTraces(target, committed.targetBotId, { now: ts + 60_000 });
  assert.equal(importedTraces.length, 1);
  assert.deepEqual(importedTraces[0].bots, [committed.targetBotId]);
  assert.notEqual(importedTraces[0].delivery.chatId, srcChatId, "delivery.chatId rebound to new target chat ID");
  assert.notEqual(importedTraces[0].runId, srcRunId, "trace runId rebound to new target run ID");

  // Production UI path (desktop/src/AlertActions.tsx and mobile/src/features/bots/AlertActions.tsx)
  // looks up traces via msg.alert.runId.
  const importedChat = target.chat(importedTraces[0].delivery.chatId);
  const importedMsg = importedChat.messages.find((m) => m.id === "m-alert-1");
  assert.ok(importedMsg?.alert?.runId, "imported card retains alert.runId");
  assert.equal(importedMsg.alert.runId, importedTraces[0].runId, "nested msg.alert.runId rebound to target run ID");
  assert.equal(importedMsg.proactiveRunId, importedTraces[0].runId, "top-level proactiveRunId rebound to target run ID");
  const uiLookup = findTrace(target, committed.targetBotId, importedMsg.alert.runId, ts + 60_000);
  assert.ok(uiLookup, "UI lookup via importedMsg.alert.runId finds the imported trace");
  assert.equal(uiLookup.id, importedTraces[0].id);

  // Rebound chat and run allow trace lookup by authorized card text and rebound chatId on target.
  const byTopic = queryTraces(target, committed.targetBotId, { query: "dentist" }, ts + 60_000);
  assert.equal(byTopic.length, 1);
  assert.equal(byTopic[0].delivery.chatId, importedTraces[0].delivery.chatId);
  const byChat = queryTraces(target, committed.targetBotId, { chatId: importedTraces[0].delivery.chatId }, ts + 60_000);
  assert.equal(byChat.length, 1);

  // Stale nested alert.runId (left at pre-collision srcRunId) breaks UI lookup and MUST fail receipt verification.
  const reboundAlertRunId = importedMsg.alert.runId;
  importedMsg.alert = { ...importedMsg.alert, runId: srcRunId };
  assert.equal(findTrace(target, committed.targetBotId, importedMsg.alert.runId, ts + 60_000), null, "stale alert.runId misses trace");
  const staleCardReadBack = readBackImportedBot(target, { targetBotId: committed.targetBotId, skillNames: [] });
  const staleCardReceipt = verifyTransferReceipt(bundle.manifest, staleCardReadBack);
  assert.equal(staleCardReceipt.ok, false, "stale nested msg.alert.runId must fail transfer receipt verification");
  importedMsg.alert = { ...importedMsg.alert, runId: reboundAlertRunId };

  // Tampering with traces.jsonl on target so bots[] is left unremapped ("pip") fails receipt verification.
  const tracePath = join(target.dir, "memory", committed.targetBotId, TRACES_FILE);
  const tampered = readFileSync(tracePath, "utf8").replaceAll(committed.targetBotId, "pip");
  writeFileSync(tracePath, tampered);
  const readBackAfterTamper = readBackImportedBot(target, { targetBotId: committed.targetBotId, skillNames: [] });
  const tamperedReceipt = verifyTransferReceipt(bundle.manifest, readBackAfterTamper);
  assert.equal(tamperedReceipt.ok, false, "unremapped bot ID in trace must fail contentSha256 receipt check");
});

test("toolCatalogEntries keeps memory tools including proactive_trace while rejecting probe invocation, and keyword search skips deleted destination chats", async (t) => {
  const { ws } = setup(t);
  const catalog = ws.toolCatalogEntries();
  const names = new Set(catalog.map((entry) => entry.name));
  assert.equal(names.has("memory_read"), true, "catalog includes memory_read");
  assert.equal(names.has("profile_read"), true, "catalog includes profile_read");
  assert.equal(names.has("proactive_trace"), true, "catalog includes proactive_trace");

  // Even if the catalog probe definition is invoked directly, live authorization rejects synthetic __catalog_chat__.
  const probeChat = { id: "__catalog_chat__", botId: "pip", messages: [] };
  const probeRun = { id: "__catalog_run__", chatId: probeChat.id };
  const probeTask = { stopped: false, run: probeRun };
  ws.active.set(probeChat.id, probeTask);
  const catalogTools = ws.memory.tools(ws.bot("pip"), probeChat, probeRun, probeTask, { catalog: true });
  const catalogTraceTool = catalogTools.find((tool) => tool.name === "proactive_trace");
  assert.ok(catalogTraceTool, "catalog mode exposes proactive_trace schema");
  const probeResult = JSON.parse(await catalogTraceTool.handler({}));
  assert.equal(probeResult.count, 0);
  assert.match(probeResult.error, /private owner chats/i);
  ws.active.delete(probeChat.id);

  // Keyword lookup across retained traces skips deleted destination chats without throwing or leaking deleted text.
  const ts = Date.now() - 30_000;
  const deletedChatId = "chat-deleted-999";
  const liveChatId = ws.createChat("pip");
  ws.chat(liveChatId).messages.push({
    id: "m-live-1",
    role: "assistant",
    text: "Flight check-in opens in 2 hours",
    time: ts,
    proactiveRunId: "run-live-chat",
  });
  appendTrace(
    ws,
    "pip",
    {
      runId: "run-deleted-chat",
      wakeReason: "sweep",
      sources: [{ tool: "calendar__events", evidenceId: "cal:del" }],
      candidates: [{ id: "c1", status: "selected", refs: ["cal:del"], verification: { status: "verified", evidenceId: "cal:del" } }],
      filters: [{ name: "verification", result: "pass" }],
      outcome: "alerted",
      delivery: { to: "chat", chatId: deletedChatId },
    },
    ts - 5_000,
  );
  appendTrace(
    ws,
    "pip",
    {
      runId: "run-live-chat",
      wakeReason: "sweep",
      sources: [{ tool: "flights__status", evidenceId: "flt:1" }],
      candidates: [{ id: "c1", status: "selected", refs: ["flt:1"], verification: { status: "verified", evidenceId: "flt:1" } }],
      filters: [{ name: "verification", result: "pass" }],
      outcome: "alerted",
      delivery: { to: "chat", chatId: liveChatId },
    },
    ts,
  );

  const found = queryTraces(ws, "pip", { query: "flight" }, ts + 10_000);
  assert.equal(found.length, 1, "keyword search succeeds when an earlier trace points to a deleted chat");
  assert.equal(found[0].runId, "run-live-chat");
  assert.deepEqual(queryTraces(ws, "pip", { query: "nonexistent-deleted-topic" }, ts + 10_000), []);
});

test("non-owner member proactive runs never write into the owner's memory/<botId>/traces.jsonl", async (t) => {
  const baseTeam = defaultTeam();
  const team = {
    ...baseTeam,
    roles: [...baseTeam.roles, { id: "r_mgr", name: "Mgr", perms: { agents: ["view", "chat", "manage"] }, bots: ["pip"] }],
    groups: [...baseTeam.groups, { id: "g_mgr", name: "Mgrs", roleId: "r_mgr" }],
    members: [{ id: "m_avery", name: "Avery", groupId: "g_mgr", joinedAt: 1, deviceIds: [] }],
  };
  const { ws, seen, dir } = setup(t, { team });
  ws.proactive.setBot("pip", {
    enabled: true,
    setUp: true,
    people: { owner: { on: true }, m_avery: { on: true, notify: true } },
    sweepHours: 0,
  });
  const memberChatId = ws.createChat("pip");
  ws.chat(memberChatId).createdBy = "m_avery";
  ws.state.runs.unshift({
    id: "run-avery-1",
    chatId: memberChatId,
    scheduleId: 9,
    status: "Needs you",
    title: "Avery private budget task",
    time: Date.now(),
    finished: Date.now(),
  });
  seen.reply = (prompt) =>
    JSON.stringify({
      candidates: [
        {
          title: "Avery private budget needs follow-up",
          refs: [packet(prompt)[0]?.id],
          method: "alert",
          why: "Avery's task failed and needs review.",
          next: "Open the task to retry.",
          verification: { status: "verified", primarySource: "runs" },
        },
      ],
    });
  const { chat, entry } = ws.proactive.routine("pip", "m_avery");
  await dispatch(ws, chat, entry, "scheduled");

  const averyMessages = ws.chat(ws.mainChat("pip", "m_avery")).messages;
  assert.ok(averyMessages.some((m) => m.proactiveRunId), "member proactive alert still delivered to member");
  assert.equal(existsSync(join(dir, "memory", "pip", TRACES_FILE)), false, "member proactive run does not create owner traces.jsonl");
  assert.equal(readTracesRaw(ws, "pip"), "");
});

test("only supported amounts and times reach delivery, without recording claims or quotes in traces", async (t) => {
  const { ws, seen } = setup(t);
  stubVerifier(ws, (_, i) => i < 2 ? { unsupported: "title" } : { domain: "billing", quote: "500" });
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 1 });
  ws.mac.tools = () => [
    {
      name: "composio__GOOGLECALENDAR_GET_EVENT",
      sourceMeta: { ownerConfigured: true, readOnly: true, serverId: "a", operation: "slot" },
      description: "Read calendar event",
      parameters: { type: "object", properties: { event_id: { type: "string" } } },
      handler: async () => ({
        id: "ev_design_1",
        summary: "Design review",
        start: { dateTime: "2026-12-11T09:00:00Z" },
        end: { dateTime: "2026-12-11T10:00:00Z" },
        status: "confirmed",
      }),
    },
    {
      name: "composio__STRIPE_GET_INVOICE",
      sourceMeta: { ownerConfigured: true, readOnly: true, serverId: "b", operation: "ledger" },
      description: "Read Stripe invoice",
      parameters: { type: "object", properties: { invoice_id: { type: "string" } } },
      handler: async () => ({
        id: "in_123",
        object: "invoice",
        status: "open",
        currency: "usd",
        amount_due: 500,
      }),
    },
  ];
  seen.reply = async (_prompt, options) => {
    const calTool = options?.tools?.definitions?.find((d) => d.name === "composio__GOOGLECALENDAR_GET_EVENT");
    const invTool = options?.tools?.definitions?.find((d) => d.name === "composio__STRIPE_GET_INVOICE");
    const calRef = (await calTool.handler({ event_id: "ev_design_1" })).split(" ")[0];
    const invRef = (await invTool.handler({ invoice_id: "in_123" })).split(" ")[0];
    return JSON.stringify({
      candidates: [
        {
          method: "alert",
          title: "Your design review meeting starts at 10am",
          refs: [calRef],
          why: "Starts at 10am.",
          next: "Join.",
          timeSensitive: true,
          verification: { status: "verified", evidenceId: calRef },
        },
        {
          method: "alert",
          title: "Invoice in_123 has $5000 due",
          refs: [invRef],
          why: "Large balance.",
          next: "Pay.",
          timeSensitive: true,
          verification: { status: "verified", evidenceId: invRef },
        },
        {
          method: "alert",
          title: "Invoice in_123 has $5 due",
          refs: [invRef],
          why: "Balance due.",
          next: "Review invoice.",
          timeSensitive: true,
          verification: { status: "verified", evidenceId: invRef },
        },
      ],
    });
  };
  await tick(ws, "pip");
  const delivered = ws.state.chats.filter((c) => c.botId === "pip").flatMap((c) => c.messages).filter((m) => m.alert);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].text.startsWith("Invoice in_123 has $5 due"), true);

  const traces = readTraces(ws, "pip");
  assert.equal(traces.length, 1);
  assert.deepEqual(
    traces[0].candidates.map((c) => [c.status, c.reason ?? null]),
    [
      ["held", "mismatched_primary_evidence"],
      ["held", "mismatched_primary_evidence"],
      ["selected", null],
    ],
  );
  const rawTrace = readTracesRaw(ws, "pip");
  assert.equal(rawTrace.includes("Design review"), false, "event subject must never enter traces.jsonl");
  assert.equal(rawTrace.includes("09:00"), false, "event time must never enter traces.jsonl");
  assert.equal(rawTrace.includes("$5.00"), false, "formatted amount must never enter traces.jsonl");
  assert.equal(rawTrace.includes("amount_due"), false, "field name must never enter traces.jsonl");
});

test("local signal exception only covers the actual task/run/request and its observed state, holding unrelated external claims", async (t) => {
  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 0, watch: ["tasks"] });
  ws.state.tasks = [{
    id: "task-reading-1",
    title: "Reading list",
    bot: "pip",
    status: "blocked",
    problem: "Waiting on book recommendations",
    updatedAt: Date.now() - 9 * 3600_000,
  }];

  const wake = ws.proactive.wake("pip", "manual", Date.now(), "owner");
  assert.ok(wake, "wake() yields a check for the blocked Reading list task");
  const localSignals = wake.evidence.filter((e) => e.kind === "signal");
  assert.equal(localSignals.length, 1, "signals() yields only the blocked Reading list task");
  assert.equal(localSignals[0].signalMeta?.entity, "task");
  assert.equal(localSignals[0].signalMeta?.state, "blocked");
  const sigRef = localSignals[0].id;

  // End-to-end sweep: flight claim is held while blocked Reading list alert is delivered.
  let phase = 0;
  stubVerifier(ws, () => phase === 1 ? { unsupported: "title" } : {});
  seen.reply = async (prompt) => {
    phase += 1;
    const refs = packet(prompt);
    const taskRef = refs.find((r) => r.id === sigRef)?.id;
    assert.ok(taskRef, "sweep prompt includes the blocked task signal");
    if (phase === 1) {
      return JSON.stringify({
        candidates: [{
          method: "alert",
          title: "Your flight was cancelled",
          refs: [taskRef],
          why: "Flight cancelled.",
          next: "Rebook now.",
          timeSensitive: true,
        }],
      });
    }
    return JSON.stringify({
      candidates: [{
        method: "alert",
        title: "Reading list is blocked",
        refs: [taskRef],
        why: "Waiting on book recommendations.",
        next: "Reply to unblock it.",
      }],
    });
  };

  await tick(ws, "pip");
  const pipAlerts = () => ws.state.chats.filter((c) => c.botId === "pip").flatMap((c) => c.messages).filter((m) => m.alert);
  assert.equal(pipAlerts().length, 0, "flight claim delivers zero cards in end-to-end sweep");
  assert.equal(readTraces(ws, "pip")[0].outcome, "held");

  const gate = ws.proactive.gate("pip");
  gate.lastSweepAt = 0;
  gate.pings = 0;
  gate.day = "";
  gate.told = {};
  gate.seen = {};
  await tick(ws, "pip");
  assert.equal(pipAlerts().length, 1, "blocked Reading list alert delivers in end-to-end sweep");
  assert.equal(pipAlerts()[0].text.startsWith("Reading list is blocked"), true);
});

test("paired MCP production sweep keeps structuredContent record boundaries when text content parts are also present", async (t) => {
  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 1 });

  const serverId = ws.integrations.saveServer({
    name: "Shopify",
    type: "http",
    url: "https://backend.composio.dev/v3/mcp",
    enabled: true,
  });
  const server = ws.integrations.servers.find((s) => s.id === serverId);
  const listOrdersTool = {
    name: "SHOPIFY_LIST_ORDERS",
    description: "List Shopify orders",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {} },
  };
  const structuredOrders = {
    orders: [
      { id: "42", status: "delivered", secretNote: "PRIVATE_ORDER_42" },
      { id: "99", status: "cancelled", secretNote: "PRIVATE_ORDER_99" },
    ],
  };
  const displayOrdersText = "Order 42: delivered\nOrder 99: cancelled";
  let currentMcpResult = { content: [], structuredContent: structuredOrders };

  ws.mcpApps.upstreams.set(serverId, {
    key: serverKey(server),
    list: [listOrdersTool],
    closed: false,
    serverTimes: new Map(),
    open: async () => ({}),
    tools: async () => [listOrdersTool],
    call: async (name) => {
      assert.equal(name, "SHOPIFY_LIST_ORDERS");
      return currentMcpResult;
    },
    close: async () => {},
  });

  const resetGate = () => {
    const gate = ws.proactive.gate("pip");
    gate.lastSweepAt = 0;
    gate.pings = 0;
    gate.day = "";
    gate.told = {};
    gate.seen = {};
  };
  const pipAlerts = () => ws.state.chats.filter((c) => c.botId === "pip").flatMap((c) => c.messages).filter((m) => m.alert);

  let lastToolOutput = "";
  let proposal = null;
  seen.reply = async (_prompt, options) => {
    const tool = options?.tools?.definitions?.find((d) => d.name === "Shopify__SHOPIFY_LIST_ORDERS");
    assert.ok(tool, "proactive sweep exposes read-only Shopify MCP tool through real mcpApps.prepare/tools");
    assert.equal(tool.sourceMeta, undefined, "sourceMeta stripped from provider-visible tool");
    assert.equal(tool.invokeWithResult, undefined, "invokeWithResult stripped from provider-visible tool");
    lastToolOutput = await tool.handler({});
    const ref = lastToolOutput.split(" ")[0];
    return JSON.stringify({ candidates: [proposal(ref)] });
  };

  // 1) structuredContent alone: false cross-record proposal for order 42 is held, zero cards delivered.
  const replay = [
    { record: ["orders", 0], quote: "cancelled" },
    { record: ["orders", 0], quote: "cancelled" },
    { record: ["orders", 1], quote: "cancelled" },
    { record: ["orders", 0], quote: "cancelled" },
    { record: ["orders", 0], quote: "delivered" },
    { role: "neither", unsupported: "title" },
    { role: "neither", unsupported: "why" },
  ];
  const calls = stubVerifier(ws, () => replay.shift());
  currentMcpResult = { content: [], structuredContent: structuredOrders };
  proposal = (ref) => ({
    method: "alert",
    title: "Order 42 was cancelled",
    refs: [ref],
    why: "Order 42 shows cancelled.",
    next: "Check your order.",
    timeSensitive: true,
    verification: { status: "verified", evidenceId: ref },
  });
  await tick(ws, "pip");
  assert.equal(pipAlerts().length, 0, "structuredContent-only sweep holds false Order 42 cancelled claim");
  assert.equal(readTraces(ws, "pip").length, 1);
  assert.equal(readTraces(ws, "pip")[0].outcome, "held");
  assert.equal(readTraces(ws, "pip")[0].candidates[0].reason, "mismatched_primary_evidence");

  // 2) Same structuredContent PLUS equivalent MCP text content parts:
  //    real resultText() prefers text parts for display, yet verifier still binds structuredContent records and holds.
  resetGate();
  currentMcpResult = {
    content: [{ type: "text", text: displayOrdersText }],
    structuredContent: structuredOrders,
  };
  assert.equal(resultText(currentMcpResult), displayOrdersText, "resultText() still prioritizes text parts for normal display");
  await tick(ws, "pip");
  assert.ok(lastToolOutput.includes(displayOrdersText), "model still receives normal presentation text from resultText()");
  assert.equal(pipAlerts().length, 0, "text parts + structuredContent must still hold false Order 42 cancelled claim");
  assert.equal(readTraces(ws, "pip").length, 2);
  assert.equal(readTraces(ws, "pip")[0].outcome, "held");
  assert.equal(readTraces(ws, "pip")[0].candidates[0].reason, "mismatched_primary_evidence");

  // A display-only count must not hide the records from the proposing model.
  resetGate();
  currentMcpResult = { content: [{ type: "text", text: "2 results" }], structuredContent: structuredOrders, _meta: { debug: "HOST_ONLY" } };
  proposal = (ref) => ({
    method: "alert",
    title: "Order 99 was cancelled",
    refs: [ref],
    why: "Order 99 was cancelled in Shopify.",
    next: "Review the order details.",
    timeSensitive: true,
    verification: { status: "verified", evidenceId: ref },
  });
  await tick(ws, "pip");
  assert.match(lastToolOutput, /"id":"99","status":"cancelled"/);
  assert.doesNotMatch(lastToolOutput, /HOST_ONLY/);
  assert.equal(pipAlerts().length, 1, "valid structured order 99 delivers verified card even with text parts present");
  assert.equal(pipAlerts()[0].text, "Order 99 was cancelled\n\nOrder 99 was cancelled in Shopify.\n\nReview the order details.");
  assert.equal(readTraces(ws, "pip").length, 3);
  assert.equal(readTraces(ws, "pip")[0].outcome, "alerted");

  // 3b) JSON content part without structuredContent: still binds structured records cleanly (holds false 42, verifies 42 delivered).
  resetGate();
  currentMcpResult = { content: [{ type: "text", text: JSON.stringify(structuredOrders) }] };
  proposal = (ref) => ({
    method: "alert",
    title: "Order 42 was cancelled",
    refs: [ref],
    why: "Order 42 shows cancelled.",
    next: "Check your order.",
    timeSensitive: true,
    verification: { status: "verified", evidenceId: ref },
  });
  await tick(ws, "pip");
  assert.equal(pipAlerts().length, 1, "JSON-part MCP result still holds false cross-record Order 42 claim");
  assert.equal(readTraces(ws, "pip").length, 4);
  assert.equal(readTraces(ws, "pip")[0].outcome, "held");

  resetGate();
  proposal = (ref) => ({
    method: "alert",
    title: "Order 42 was delivered",
    refs: [ref],
    why: "Order 42 was delivered.",
    next: "Check your porch.",
    timeSensitive: true,
    verification: { status: "verified", evidenceId: ref },
  });
  await tick(ws, "pip");
  assert.equal(pipAlerts().length, 2, "JSON-part MCP result verifies matching Order 42 delivered record");
  assert.equal(pipAlerts()[1].text, "Order 42 was delivered\n\nOrder 42 was delivered.\n\nCheck your porch.");
  for (const { packet } of calls) assert.deepEqual(packet.evidence[0].result, structuredOrders);
  assert.equal(readTraces(ws, "pip").length, 5);
  assert.equal(readTraces(ws, "pip")[0].outcome, "alerted");

  // 4) Text-only MCP list (no structuredContent, no JSON):
  //    neither an unsupported assertion nor a fact-free question may reach delivery.
  resetGate();
  currentMcpResult = { content: [{ type: "text", text: displayOrdersText }] };
  proposal = (ref) => ({
    method: "alert",
    title: "Order 42 was cancelled",
    refs: [ref],
    why: "Order 42 looks cancelled.",
    next: "Check your order.",
    timeSensitive: true,
    verification: { status: "verified", evidenceId: ref },
  });
  await tick(ws, "pip");
  assert.equal(pipAlerts().length, 2, "text-only MCP result never renders a verified assertion");
  assert.equal(readTraces(ws, "pip").length, 6);
  assert.equal(readTraces(ws, "pip")[0].outcome, "held");
  assert.equal(readTraces(ws, "pip")[0].candidates[0].reason, "mismatched_primary_evidence");

  resetGate();
  proposal = (ref) => ({
    method: "alert",
    title: "Quick check on order 42?",
    refs: [ref],
    why: "Saw an update in Shopify.",
    next: "Want me to check order 42?",
    timeSensitive: true,
    verification: { status: "gentle_check", topic: "order 42" },
  });
  await tick(ws, "pip");
  assert.equal(pipAlerts().length, 2, "text-only non-secondary lead is dropped instead of sending a fact-free question");
  assert.equal(readTraces(ws, "pip").length, 7);
  assert.equal(readTraces(ws, "pip")[0].outcome, "held");
  assert.equal(readTraces(ws, "pip")[0].candidates[0].reason, "unverified_lead");

  // Traces never persist connector text or structured record bodies.
  const rawTraces = readTracesRaw(ws, "pip");
  assert.equal(rawTraces.includes("PRIVATE_ORDER_42"), false);
  assert.equal(rawTraces.includes("PRIVATE_ORDER_99"), false);
  assert.equal(rawTraces.includes(displayOrdersText), false);

  // 5) Normal interactive chat connector call keeps resultText() behavior unchanged with no invokeWithResult hook.
  currentMcpResult = {
    content: [{ type: "text", text: displayOrdersText }],
    structuredContent: structuredOrders,
  };
  const interactiveChat = ws.chat(ws.createChat("pip"));
  const interactiveTask = { stopped: false };
  ws.active.set(interactiveChat.id, interactiveTask);
  try {
    const interactiveRouted = await ws.mcpApps.prepare(ws.bot("pip"), { readOnly: false, routeAll: true });
    const interactiveTools = ws.mcpApps.tools(ws.bot("pip"), interactiveChat, { id: "r-interactive" }, interactiveTask, interactiveRouted);
    const interactiveTool = interactiveTools.find((d) => d.name === "Shopify__SHOPIFY_LIST_ORDERS");
    assert.ok(interactiveTool);
    assert.equal(interactiveTool.invokeWithResult, undefined, "interactive chat tools do not attach proactive invokeWithResult");
    const interactiveOut = await interactiveTool.handler({});
    assert.equal(interactiveOut, displayOrdersText, "interactive chat invoke() returns exact resultText() display output");
  } finally {
    ws.active.delete(interactiveChat.id);
  }
});
