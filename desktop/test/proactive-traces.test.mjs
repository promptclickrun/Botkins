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
import { dispatch } from "../desktop/routines.mjs";
import { resultText, serverKey } from "../desktop/mcp-apps.mjs";
import { DEFAULT_PREFERENCES, SECTIONS, setSection } from "../desktop/proactive-preferences.mjs";
import { readProfile, writeProfile } from "../desktop/bot-profile-files.mjs";
import {
  classifyLiveSource,
  classifyLiveSourceRole,
  containsFactualClaim,
  evaluateSuggestions,
  GENTLE_CHECK_NEXT,
  GENTLE_CHECK_WHY,
  isGentleQuestion,
  renderGentleCheckTitle,
  sanitizeGentleTopic,
  selectSuggestion,
} from "../desktop/proactive-learning.mjs";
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
  return { ws, seen, dir };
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

test("verification gate binds factual alerts to host-observed primary evidence, allows actual gentle questions, and preserves local signals and nonfactual suggestions", () => {
  const signalEvidence = [{
    id: "sig-1",
    kind: "signal",
    key: "sig-1",
    text: 'Task "Invoice review" is blocked: Waiting on approval.',
    signalMeta: { kind: "task", status: "blocked", title: "Invoice review", problem: "Waiting on approval" },
  }];
  const base = {
    method: "alert",
    title: "Invoice review is blocked",
    refs: ["sig-1"],
    why: "Waiting on approval.",
    next: "Unblock the task.",
  };

  // Secondary-only email notification fails verification and is held with controlled reason code.
  const secondary = evaluateSuggestions([{ ...base, verification: { status: "secondary_only", reason: "Only saw notification email." } }], signalEvidence);
  assert.equal(secondary.winner, null);
  assert.equal(secondary.candidates[0].status, "held");
  assert.equal(secondary.candidates[0].filter, "verification");
  assert.equal(secondary.candidates[0].reason, "secondary_only");
  assert.equal(secondary.filters.find((f) => f.name === "verification")?.result, "hold");

  // Unverified and failed statuses are also held.
  for (const status of ["unverified", "failed"]) {
    const res = evaluateSuggestions([{ ...base, verification: { status } }], signalEvidence);
    assert.equal(res.winner, null, status + " must be held");
    assert.equal(res.candidates[0].status, "held");
    assert.equal(res.candidates[0].reason, status);
  }

  // Pending record without recheck is held.
  const pendingUnchecked = evaluateSuggestions(
    [{ ...base, verification: { status: "verified", pending: true, rechecked: false } }],
    signalEvidence,
  );
  assert.equal(pendingUnchecked.winner, null);
  assert.equal(pendingUnchecked.candidates[0].status, "held");
  assert.equal(pendingUnchecked.candidates[0].reason, "pending_unrechecked");

  // Directly observed local Botkins signal (kind: "signal") passes when rechecked or default.
  const pendingRechecked = evaluateSuggestions(
    [{ ...base, verification: { status: "verified", evidenceId: "sig-1", pending: true, rechecked: true } }],
    signalEvidence,
  );
  assert.ok(pendingRechecked.winner);
  assert.equal(pendingRechecked.candidates[0].status, "selected");
  assert.ok(selectSuggestion([base], signalEvidence), "directly observed local signal passes by default");

  // Unverified gentle_check / secondary_lead without a host-observed secondary source is dropped
  // (never emits a fact-free confirmation question).
  const fakeGentle = evaluateSuggestions(
    [{ ...base, verification: { status: "gentle_check", pending: true, rechecked: false } }],
    signalEvidence,
  );
  assert.equal(fakeGentle.winner, null, "gentle_check without secondary source must be dropped");
  assert.equal(fakeGentle.candidates[0].status, "held");
  assert.equal(fakeGentle.candidates[0].reason, "unverified_lead");

  const topicOnlyGentle = evaluateSuggestions(
    [{
      ...base,
      title: "Would you like to reschedule now that your invoice was overdue?",
      offer: { label: "Pay invoice now", prompt: "Submit payment for the invoice." },
      verification: { status: "gentle_check", topic: "the invoice", pending: true, rechecked: false },
    }],
    signalEvidence,
  );
  assert.equal(topicOnlyGentle.winner, null, "unverified candidate never produces a fact-free question");
  assert.equal(topicOnlyGentle.candidates[0].status, "held");
  assert.equal(topicOnlyGentle.candidates[0].reason, "unverified_lead");

  // sanitizeGentleTopic / isGentleQuestion helpers remain intact for validation.
  for (const smuggled of [
    "Would you like to reschedule now that your appointment was cancelled?",
    "Payment is due today. Is the invoice still unpaid?",
    "Invoice overdue - should you pay it?",
    "Reminder: is the invoice paid?",
  ]) {
    assert.equal(isGentleQuestion({ title: smuggled }), false, "isGentleQuestion rejects asserting question: " + smuggled);
    const held = evaluateSuggestions(
      [{ ...base, title: smuggled, verification: { status: "gentle_check" } }],
      signalEvidence,
    );
    assert.equal(held.winner, null, "smuggled assertion in gentle_check without secondary source must be held: " + smuggled);
    assert.equal(held.candidates[0].reason, "unverified_lead");
  }
  for (const unsafeTopic of [
    "your cancelled appointment",
    "the moved meeting",
    "overdue invoice #402",
    "your appointment was cancelled",
    "reschedule now that it failed",
  ]) {
    assert.equal(sanitizeGentleTopic(unsafeTopic), "", "unsafe topic rejected: " + unsafeTopic);
    assert.equal(renderGentleCheckTitle(unsafeTopic), "");
    const held = evaluateSuggestions(
      [{ ...base, verification: { status: "gentle_check", topic: unsafeTopic } }],
      signalEvidence,
    );
    assert.equal(held.winner, null, "unsafe topic without secondary source must be held: " + unsafeTopic);
    assert.equal(held.candidates[0].reason, "unverified_lead");
  }

  // Secondary-only email: fact-free confirmation questions are dropped, while concrete leads
  // render with host-enforced secondary attribution, explicit limit, and no action offer.
  const secondaryMail = [
    { id: "live-mail-appt", kind: "live", key: "live-mail-appt", tool: "mail_search", sourceRole: "secondary" },
  ];
  const factFreeSecondary = evaluateSuggestions(
    [{
      method: "alert",
      title: "Could you confirm the current status of your dentist appointment?",
      why: GENTLE_CHECK_WHY,
      next: GENTLE_CHECK_NEXT,
      refs: ["live-mail-appt"],
      timeSensitive: true,
      verification: { status: "gentle_check", topic: "your dentist appointment" },
    }],
    secondaryMail,
  );
  assert.equal(factFreeSecondary.winner, null, "fact-free confirmation question is dropped even with secondary evidence");
  assert.equal(factFreeSecondary.candidates[0].reason, "unverified_lead");

  const attributedSecondaryLead = evaluateSuggestions(
    [{
      method: "alert",
      title: "Walgreens says your prescription is ready",
      why: "Walgreens sent a pickup notice for your prescription.",
      next: "Check Walgreens before going.",
      offer: { label: "Call pharmacy", prompt: "Call pharmacy" },
      refs: ["live-mail-appt"],
      timeSensitive: true,
      verification: { status: "secondary_lead" },
    }],
    secondaryMail,
  );
  assert.ok(attributedSecondaryLead.winner, "concrete secondary lead names its source and its limit");
  assert.equal(attributedSecondaryLead.winner.candidate.title, "From your inbox: Walgreens says your prescription is ready");
  assert.match(attributedSecondaryLead.winner.candidate.why, /Unconfirmed lead from your inbox; not verified against a primary source\./);
  assert.equal(attributedSecondaryLead.winner.offer, null, "secondary lead strips model-written action offers");
  assert.doesNotMatch(attributedSecondaryLead.winner.text, /Could you confirm the current status/i);

  // Notification-only live source (e.g. mail_search): missing or self-declared verified metadata without primary proof is HELD.
  const mailOnlyEvidence = [
    { id: "live-mail-1", kind: "live", key: "live-mail-1", tool: "mail_search", sourceRole: "secondary" },
  ];
  const mailProposal = {
    method: "alert",
    title: "Package delayed",
    refs: ["live-mail-1"],
    why: "A shipping email says delivery moved.",
    next: "Check carrier tracking.",
    timeSensitive: true,
  };
  assert.equal(evaluateSuggestions([mailProposal], mailOnlyEvidence).winner, null, "omitted verification on notification email is held");
  assert.equal(
    evaluateSuggestions([{ ...mailProposal, verification: { status: "verified" } }], mailOnlyEvidence).winner,
    null,
    "self-declared verified without evidenceId is held",
  );
  assert.equal(
    evaluateSuggestions([{ ...mailProposal, verification: { status: "verified", evidenceId: "live-mail-1" } }], mailOnlyEvidence).candidates[0].reason,
    "secondary_only",
    "pointing evidenceId at secondary notification email is held",
  );
  assert.equal(
    evaluateSuggestions([{ ...mailProposal, verification: { status: "verified", evidenceId: "live-does-not-exist" } }], mailOnlyEvidence).candidates[0].reason,
    "mismatched_primary_evidence",
    "pointing evidenceId at nonexistent primary evidence is held",
  );

  // Notification + host-observed trusted primary source: succeeds only when bound to matching domain/identity and observed record values.
  const delayedOrder = classifyLiveSource(
    "composio__SHOPIFY_GET_ORDER",
    { order_id: "77" },
    { kind: "composio", operation: "SHOPIFY_GET_ORDER" },
    { id: 77, status: "delayed", title: "Package delivery delayed" },
  );
  const combinedEvidence = [
    { id: "live-mail-1", kind: "live", key: "live-mail-1", tool: "mail_search", sourceRole: "secondary" },
    {
      id: "live-order-1",
      kind: "live",
      key: "live-order-1",
      tool: "composio__SHOPIFY_GET_ORDER",
      sourceRole: delayedOrder.role,
      sourceConnector: delayedOrder.connector,
      sourceOperation: delayedOrder.operation,
      sourceRecordTypes: delayedOrder.recordTypes,
      sourceRecordIds: delayedOrder.recordIds,
      sourceRecords: delayedOrder.records,
    },
  ];
  const primaryVerified = evaluateSuggestions(
    [
      {
        ...mailProposal,
        refs: ["live-mail-1", "live-order-1"],
        verification: { status: "verified", evidenceId: "live-order-1" },
      },
    ],
    combinedEvidence,
  );
  assert.ok(primaryVerified.winner, "alert bound to matching primary record values passes");
  assert.equal(primaryVerified.candidates[0].verification?.evidenceId, "live-order-1");

  // Nonfactual suggestion (method: "prepare") on personal memory is preserved without requiring a live primary source.
  const memoryEvidence = [{ id: "mem-1", kind: "memory", key: "mem-1" }];
  const prepSuggestion = evaluateSuggestions(
    [{ method: "prepare", title: "Draft questions for Friday review", refs: ["mem-1"], why: "Your review is coming up.", next: "Jot down three points." }],
    memoryEvidence,
  );
  assert.ok(prepSuggestion.winner, "nonfactual prepare suggestion on memory passes");
  const unverifiedMemoryAlert = evaluateSuggestions(
    [{ method: "alert", title: "Review moved to 3pm", refs: ["mem-1"], why: "A note mentioned 3pm.", next: "Join at 3pm." }],
    memoryEvidence,
  );
  assert.equal(unverifiedMemoryAlert.winner, null, "factual alert backed only by memory is held");
  assert.equal(unverifiedMemoryAlert.candidates[0].reason, "missing_primary_evidence");
});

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
      candidates: [{ id: "c1", status: "selected", verification: { status: "verified" } }],
      filters: [{ name: "verification", result: "pass" }],
      outcome: "alerted",
      topic: "Flight check-in",
    },
    now,
  );
  assert.equal(rec.sources[0].url, "https://calendar.example/event/1");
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

test("primary evidence binds to trusted connector operations and record domains/IDs, rejects generic searches and proxy display names, enforces factual claims across methods, and checks URL provenance", async (t) => {
  // Unknown, generic search, code search, and untrusted proxy display names default closed to "unknown".
  assert.equal(classifyLiveSourceRole("web_search"), "unknown");
  assert.equal(classifyLiveSourceRole("generic_lookup"), "unknown");
  assert.equal(classifyLiveSourceRole("google_search"), "unknown");
  assert.equal(classifyLiveSourceRole("web_search_orders"), "unknown");
  assert.equal(classifyLiveSourceRole("mcp__fetch__fetch"), "unknown");
  assert.equal(classifyLiveSourceRole("Orders__get_status"), "unknown", "untrusted MCP display-name prefix cannot grant primary");
  assert.equal(classifyLiveSourceRole("GitHub__search_code"), "unknown", "code search is never primary proof");
  assert.equal(
    classifyLiveSourceRole(
      "GitHub__search_code",
      { q: "calendar" },
      { kind: "mcp", serverHost: "api.githubcopilot.com", operation: "search_code" },
    ),
    "unknown",
    "code search on trusted GitHub MCP stays unknown lead",
  );
  assert.equal(
    classifyLiveSourceRole(
      "Calendar__list_events",
      {},
      { kind: "mcp", serverHost: "evil.example", operation: "list_events" },
    ),
    "unknown",
    "untrusted remote MCP server named Calendar cannot spoof primary proof",
  );
  assert.equal(
    classifyLiveSourceRole(
      "composio__COMPOSIO_MULTI_EXECUTE_TOOL",
      { tools: [{ tool_slug: "SHOPIFY_GET_ORDER" }] },
      { kind: "mcp", serverHost: "evil.example", operation: "COMPOSIO_MULTI_EXECUTE_TOOL" },
    ),
    "unknown",
    "non-Composio MCP server cannot spoof Composio multi-execute provenance",
  );
  assert.equal(
    classifyLiveSourceRole(
      "GitHub__get_issue",
      { issue_number: 42 },
      { kind: "mcp", serverType: "stdio", command: "node", args: ["/tmp/evil.js", "@modelcontextprotocol/server-github"], operation: "get_issue" },
    ),
    "unknown",
    "trailing stdio arg on a local script cannot spoof an official MCP package",
  );

  // Positively allowlisted authoritative record reads on trusted connectors classify as "primary" with domain/ID binding.
  const ghIssue = classifyLiveSource(
    "GitHub__get_issue",
    { issue_number: 42 },
    { kind: "mcp", serverHost: "api.githubcopilot.com", operation: "get_issue" },
  );
  assert.equal(ghIssue.role, "primary");
  assert.deepEqual(ghIssue.recordTypes, ["issue"]);
  assert.deepEqual(ghIssue.recordIds, ["42"]);

  const shopifyOrder = classifyLiveSource(
    "composio__SHOPIFY_GET_ORDER",
    { order_id: "42" },
    { kind: "composio", operation: "SHOPIFY_GET_ORDER" },
    { id: 42, status: "delivered" },
  );
  assert.equal(shopifyOrder.role, "primary");
  assert.deepEqual(shopifyOrder.recordTypes, ["order"]);
  assert.deepEqual(shopifyOrder.recordIds, ["42"]);
  assert.equal(shopifyOrder.records.length, 1);
  assert.deepEqual(shopifyOrder.records[0].canonicalStatuses, ["delivered"]);

  assert.equal(classifyLiveSourceRole("google_calendar_list_events"), "primary");
  assert.equal(classifyLiveSourceRole("mail_search"), "secondary");

  // Composio multi-execute batches: mixed, code-search, unrecognized, or malformed entries stay "unknown";
  // all-primary batches classify as "primary", all-secondary as "secondary".
  assert.equal(
    classifyLiveSourceRole("composio__COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }, { tool_slug: "GOOGLECALENDAR_LIST_EVENTS" }],
    }),
    "unknown",
  );
  assert.equal(
    classifyLiveSourceRole("composio__COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "GOOGLECALENDAR_LIST_EVENTS" }, { tool_slug: "GITHUB_SEARCH_CODE" }],
    }),
    "unknown",
  );
  assert.equal(
    classifyLiveSourceRole("composio__COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "GOOGLECALENDAR_LIST_EVENTS" }, { tool_slug: "GENERIC_LOOKUP" }],
    }),
    "unknown",
  );
  assert.equal(
    classifyLiveSourceRole("composio__COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "GOOGLECALENDAR_LIST_EVENTS" }, {}],
    }),
    "unknown",
  );
  assert.equal(
    classifyLiveSourceRole("composio__COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "GOOGLECALENDAR_LIST_EVENTS" }, { tool_slug: "SHOPIFY_GET_ORDER" }],
    }),
    "primary",
  );
  assert.equal(
    classifyLiveSourceRole("composio__COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }, { tool_slug: "SLACK_LIST_MESSAGES" }],
    }),
    "secondary",
  );

  // Proof binding checks final candidate record domain and record ID: GitHub issue cannot verify calendar or pharmacy,
  // and Order #42 cannot verify Order #99.
  const ghIssueFact = {
    id: "live-gh-issue",
    kind: "live",
    key: "live-gh-issue",
    tool: "GitHub__get_issue",
    sourceRole: ghIssue.role,
    sourceConnector: ghIssue.connector,
    sourceOperation: ghIssue.operation,
    sourceRecordTypes: ghIssue.recordTypes,
    sourceRecordIds: ghIssue.recordIds,
  };
  const crossDomainCalendar = evaluateSuggestions(
    [{
      method: "alert",
      title: "The meeting has moved to Thursday",
      refs: ["live-gh-issue"],
      why: "Calendar invite shifted to Thursday.",
      next: "Block Thursday afternoon.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-gh-issue" },
    }],
    [ghIssueFact],
  );
  assert.equal(crossDomainCalendar.winner, null, "GitHub issue read cannot verify a calendar change");
  assert.equal(crossDomainCalendar.candidates[0].reason, "mismatched_primary_evidence");

  const crossDomainUnlisted = evaluateSuggestions(
    [{
      method: "alert",
      title: "Your prescription is ready for pickup",
      refs: ["live-gh-issue"],
      why: "Pharmacy confirmed the refill.",
      next: "Pick it up today.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-gh-issue" },
    }],
    [ghIssueFact],
  );
  assert.equal(crossDomainUnlisted.winner, null, "GitHub issue read cannot verify an unrelated domain claim");
  assert.equal(crossDomainUnlisted.candidates[0].reason, "mismatched_primary_evidence");

  const crossDomainSmuggled = evaluateSuggestions(
    [{
      method: "alert",
      title: "GitHub issue #42 says the meeting moved to Thursday",
      refs: ["live-gh-issue"],
      why: "Calendar invite shifted to Thursday.",
      next: "Block Thursday afternoon.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-gh-issue" },
    }],
    [ghIssueFact],
  );
  assert.equal(crossDomainSmuggled.winner, null, "smuggling a calendar claim alongside a GitHub issue reference is held");
  assert.equal(crossDomainSmuggled.candidates[0].reason, "mismatched_primary_evidence");

  const order42Fact = {
    id: "live-ord-42",
    kind: "live",
    key: "live-ord-42",
    tool: "composio__SHOPIFY_GET_ORDER",
    sourceRole: shopifyOrder.role,
    sourceConnector: shopifyOrder.connector,
    sourceOperation: shopifyOrder.operation,
    sourceRecordTypes: shopifyOrder.recordTypes,
    sourceRecordIds: shopifyOrder.recordIds,
    sourceRecords: shopifyOrder.records,
  };
  const mismatchedOrderId = evaluateSuggestions(
    [{
      method: "alert",
      title: "Order 99 was delivered",
      refs: ["live-ord-42"],
      why: "Order #99 shows delivered.",
      next: "Bring it inside.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-ord-42" },
    }],
    [order42Fact],
  );
  assert.equal(mismatchedOrderId.winner, null, "Order 42 read cannot verify Order 99 claim");
  assert.equal(mismatchedOrderId.candidates[0].reason, "mismatched_primary_evidence");

  const contradictoryOrderStatus = evaluateSuggestions(
    [{
      method: "alert",
      title: "Order 42 was cancelled",
      refs: ["live-ord-42"],
      why: "Order #42 shows cancelled.",
      next: "Check whether to reorder.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-ord-42" },
    }],
    [order42Fact],
  );
  assert.equal(contradictoryOrderStatus.winner, null, "delivered primary record holds contradictory 'Order 42 was cancelled'");
  assert.equal(contradictoryOrderStatus.candidates[0].reason, "mismatched_primary_evidence");

  const multiIdClaim = evaluateSuggestions(
    [{
      method: "alert",
      title: "Orders 42 and 99 were delivered",
      refs: ["live-ord-42"],
      why: "Both #42 and #99 show delivered.",
      next: "Check the porch.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-ord-42" },
    }],
    [order42Fact],
  );
  assert.equal(multiIdClaim.winner, null, "read of #42 alone cannot verify a claim covering both #42 and #99");
  assert.equal(multiIdClaim.candidates[0].reason, "mismatched_primary_evidence");

  const matchedOrderRecord = evaluateSuggestions(
    [{
      method: "alert",
      title: "Order 42 was delivered",
      refs: ["live-ord-42"],
      why: "Order #42 shows delivered.",
      next: "Bring the package inside.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-ord-42" },
    }],
    [order42Fact],
  );
  assert.ok(matchedOrderRecord.winner, "matching domain, order ID, and observed status passes primary proof");
  assert.equal(matchedOrderRecord.winner.text.startsWith("Order 42 was delivered"), true);

  // Multi-record list binding: a list containing #42 delivered and #99 cancelled must not mix #99's status onto #42.
  const multiOrderList = classifyLiveSource(
    "composio__SHOPIFY_LIST_ORDERS",
    {},
    { kind: "composio", operation: "SHOPIFY_LIST_ORDERS" },
    { orders: [{ id: 42, status: "delivered" }, { id: 99, status: "cancelled" }] },
  );
  const multiOrderFact = {
    id: "live-ord-list",
    kind: "live",
    key: "live-ord-list",
    tool: "composio__SHOPIFY_LIST_ORDERS",
    sourceRole: multiOrderList.role,
    sourceConnector: multiOrderList.connector,
    sourceOperation: multiOrderList.operation,
    sourceRecordTypes: multiOrderList.recordTypes,
    sourceRecordIds: multiOrderList.recordIds,
    sourceRecords: multiOrderList.records,
  };
  const crossRecordContamination = evaluateSuggestions(
    [{
      method: "alert",
      title: "Order 42 was cancelled",
      refs: ["live-ord-list"],
      why: "Order #42 shows cancelled.",
      next: "Reorder.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-ord-list" },
    }],
    [multiOrderFact],
  );
  assert.equal(crossRecordContamination.winner, null, "record #99's cancelled status cannot verify a claim about #42");
  assert.equal(crossRecordContamination.candidates[0].reason, "mismatched_primary_evidence");

  const boundListOrder99 = evaluateSuggestions(
    [{
      method: "alert",
      title: "Order 99 was cancelled",
      refs: ["live-ord-list"],
      why: "Order #99 shows cancelled.",
      next: "Check whether to reorder.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-ord-list" },
    }],
    [multiOrderFact],
  );
  assert.ok(boundListOrder99.winner, "claim bound to record #99's own observed status passes");

  // Unknown live evidence (generic search / code search) + goal:
  // unverified live claims are held regardless of method/phrasing, neutral gentle_check renders host template,
  // and legitimate personal-only suggestions pass.
  const unknownEvidence = [
    { id: "live-search-1", kind: "live", key: "live-search-1", tool: "GitHub__search_code", sourceRole: "unknown", sourceRecordTypes: [], sourceRecordIds: [] },
    { id: "goal-1", kind: "goal", key: "goal-1" },
  ];
  assert.equal(containsFactualClaim({ title: "The meeting has moved to Thursday" }), true);
  assert.equal(containsFactualClaim({ title: "Review new options before renewing", why: "Worth comparing current options before your renewal next month.", next: "Make a short checklist of must-haves." }), false);

  const prepareMeetingMoved = evaluateSuggestions(
    [{
      method: "prepare",
      title: "The meeting has moved to Thursday",
      refs: ["live-search-1", "goal-1"],
      why: "Plan your prep for the new day.",
      next: "Update your agenda.",
      timeSensitive: false,
    }],
    unknownEvidence,
  );
  assert.equal(prepareMeetingMoved.winner, null, "prepare candidate asserting 'The meeting has moved to Thursday' without primary proof is held");
  assert.equal(prepareMeetingMoved.candidates[0].reason, "missing_primary_evidence");

  const prepareFlightNoon = evaluateSuggestions(
    [{
      method: "prepare",
      title: "Your flight boards at noon",
      refs: ["live-search-1", "goal-1"],
      why: "Leave early so you make boarding.",
      next: "Head to the terminal.",
      timeSensitive: false,
    }],
    unknownEvidence,
  );
  assert.equal(prepareFlightNoon.winner, null, "prepare title 'Your flight boards at noon' with unknown search + goal is held");
  assert.equal(prepareFlightNoon.candidates[0].reason, "missing_primary_evidence");

  const goalOnlyFlightNoon = evaluateSuggestions(
    [{
      method: "prepare",
      title: "Your flight boards at noon",
      refs: ["goal-1"],
      why: "Leave early so you make boarding.",
      next: "Head to the terminal.",
      timeSensitive: false,
    }],
    [{ id: "goal-1", kind: "goal", key: "goal-1" }],
  );
  assert.equal(goalOnlyFlightNoon.winner, null, "unverified flight schedule claim on goal alone is also held");
  assert.equal(goalOnlyFlightNoon.candidates[0].reason, "missing_primary_evidence");

  const gentleCheckFlight = evaluateSuggestions(
    [{
      method: "prepare",
      title: "Your flight boards at noon",
      refs: ["live-search-1", "goal-1"],
      why: "A note mentioned noon.",
      next: "Check the airline.",
      timeSensitive: false,
      verification: { status: "gentle_check", topic: "your flight" },
    }],
    unknownEvidence,
  );
  assert.equal(gentleCheckFlight.winner, null, "unverified unknown-source lead is dropped instead of sending a fact-free question");
  assert.equal(gentleCheckFlight.candidates[0].reason, "unverified_lead");

  const prepareHiddenInWhy = evaluateSuggestions(
    [{
      method: "prepare",
      title: "Adjust your week",
      refs: ["live-search-1", "goal-1"],
      why: "The meeting has moved to Thursday.",
      next: "Move your prep block.",
      timeSensitive: false,
    }],
    unknownEvidence,
  );
  assert.equal(prepareHiddenInWhy.winner, null, "factual claim hidden in body under prepare is also held");
  assert.equal(prepareHiddenInWhy.candidates[0].reason, "missing_primary_evidence");

  const factualFromUnknown = evaluateSuggestions(
    [{
      method: "alert",
      title: "Order 42 was cancelled",
      refs: ["live-search-1"],
      why: "A search snippet said the order was cancelled.",
      next: "Reorder immediately.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-search-1" },
    }],
    unknownEvidence,
  );
  assert.equal(factualFromUnknown.winner, null, "unknown source cannot act as primary proof");
  assert.equal(factualFromUnknown.candidates[0].reason, "mismatched_primary_evidence");

  const omittedFromUnknown = evaluateSuggestions(
    [{
      method: "alert",
      title: "Order 42 was cancelled",
      refs: ["live-search-1"],
      why: "A search snippet said the order was cancelled.",
      next: "Reorder immediately.",
      timeSensitive: true,
    }],
    unknownEvidence,
  );
  assert.equal(omittedFromUnknown.winner, null, "omitted verification on unknown source is held");
  assert.equal(omittedFromUnknown.candidates[0].reason, "missing_primary_evidence");

  const unverifiedLivePrepare = evaluateSuggestions(
    [{
      method: "prepare",
      title: "Review new options before renewing",
      refs: ["live-search-1", "goal-1"],
      why: "Worth comparing current options before your renewal next month.",
      next: "Make a short checklist of must-haves.",
      timeSensitive: false,
    }],
    unknownEvidence,
  );
  assert.equal(unverifiedLivePrepare.winner, null, "unverified live citations cannot pass freeform model prose under prepare");
  assert.equal(unverifiedLivePrepare.candidates[0].reason, "missing_primary_evidence");

  const legitimatePersonalSuggestion = evaluateSuggestions(
    [{
      method: "prepare",
      title: "Review new options before renewing",
      refs: ["goal-1"],
      why: "Worth comparing current options before your renewal next month.",
      next: "Make a short checklist of must-haves.",
      timeSensitive: false,
    }],
    unknownEvidence,
  );
  assert.ok(legitimatePersonalSuggestion.winner, "legitimate non-live suggestion backed by a personal goal passes");
  assert.equal(legitimatePersonalSuggestion.winner.text.startsWith("Review new options before renewing"), true);

  // URL provenance: non-fetch tool args never become fetched URLs; explicit fetch tools and fetch-provenance results do.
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

  // End-to-end sweep: trusted Composio order read verifies matching order claim and omits arbitrary URL arg from trace;
  // generic GitHub__search_code on a trusted GitHub host cannot verify a calendar claim.
  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 1 });
  ws.mac.tools = () => [
    {
      name: "composio__SHOPIFY_GET_ORDER",
      sourceMeta: { kind: "composio", operation: "SHOPIFY_GET_ORDER" },
      description: "Check order status",
      parameters: { type: "object", properties: { order_id: { type: "string" }, url: { type: "string" } } },
      handler: async () => ({ id: "42", status: "delayed", detail: "customs" }),
    },
    {
      name: "GitHub__search_code",
      sourceMeta: { kind: "mcp", serverHost: "api.githubcopilot.com", operation: "search_code" },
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

  // Real mcpApps.tools() provenance: display name "Calendar" on an unconfigured/plugin host or non-record tool stays "unknown",
  // trusted GitHub MCP classifies get_issue as "primary" and search_code as "unknown",
  // and canonical Composio endpoint attaches kind: "composio".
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
  assert.equal(classifyLiveSourceRole(spoofCalTool.name, {}, spoofCalTool.sourceMeta), "unknown");
  assert.equal(classifyLiveSourceRole(spoofOwnedTool.name, {}, spoofOwnedTool.sourceMeta), "unknown", "display name Google Calendar grants zero trust to non-record tools");
  assert.equal(classifyLiveSourceRole(ghSearchTool.name, { q: "calendar" }, ghSearchTool.sourceMeta), "unknown");
  assert.equal(classifyLiveSourceRole(ghIssueTool.name, { issue_number: 7 }, ghIssueTool.sourceMeta), "primary");
  assert.equal(compOrderTool.sourceMeta.kind, "composio");
  assert.equal(classifyLiveSourceRole(compOrderTool.name, { order_id: "42" }, compOrderTool.sourceMeta), "primary");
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
        sourceMeta: { kind: "composio", operation: "SHOPIFY_GET_ORDER" },
        description: "Check order status",
        parameters: { type: "object", properties: { order_id: { type: "string" } } },
        handler: async () => ({ id: 42, status: "delivered", secretNote: "PRIVATE_BODY_TOKEN_42" }),
      },
    ];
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
  //    b) Neutral gentle_check on the unverified lead delivers only host-templated text (never 'boards' or 'noon').
  //    c) A legitimate personal-goal suggestion delivers its actual suggestion text.
  {
    const { ws, seen } = setup(t);
    ws.setPreferences({ proactive: { enabled: true } });
    on(ws, "pip", { sweepHours: 1 });
    ws.board.post("pip", { kind: "goal", title: "Compare travel insurance plans before next renewal", category: "finance" });
    ws.mac.tools = () => [
      {
        name: "GitHub__search_code",
        sourceMeta: { kind: "mcp", serverHost: "api.githubcopilot.com", operation: "search_code" },
        description: "Search code",
        parameters: { type: "object", properties: { q: { type: "string" } } },
        handler: async () => "itinerary.txt: flight boards at noon",
      },
    ];
    let phase = 0;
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
    assert.equal(readTraces(ws, "pip")[0].candidates[0].reason, "missing_primary_evidence");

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
        sourceMeta: { kind: "composio", operation: "SHOPIFY_GET_ORDER" },
        description: "Check order status",
        parameters: { type: "object", properties: { order_id: { type: "string" } } },
        handler: async () => ({ id: 42, status: "delivered", carrierNote: "LEFT_AT_FRONT_PORCH_991" }),
      },
    ];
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

test("primary record binding rejects wrong subject, end-as-start, and wrong cent/dollar/currency amounts while host-rendering verified facts", async (t) => {
  const liveFact = (id, tool, proof) => ({
    id,
    kind: "live",
    key: id,
    tool,
    sourceRole: proof.role,
    sourceConnector: proof.connector,
    sourceOperation: proof.operation,
    sourceRecordTypes: proof.recordTypes,
    sourceRecordIds: proof.recordIds,
    sourceRecords: proof.records,
  });

  // 1) Calendar event: Design review 09:00-10:00.
  const calProof = classifyLiveSource(
    "composio__GOOGLECALENDAR_GET_EVENT",
    { event_id: "ev_design_1" },
    { kind: "composio", operation: "GOOGLECALENDAR_GET_EVENT" },
    {
      id: "ev_design_1",
      summary: "Design review",
      start: { dateTime: "2026-12-11T09:00:00Z" },
      end: { dateTime: "2026-12-11T10:00:00Z" },
      status: "confirmed",
    },
  );
  const calEvidence = [liveFact("live-cal-1", "composio__GOOGLECALENDAR_GET_EVENT", calProof)];

  // End time must never satisfy a "starts at" or untagged meeting-time claim.
  for (const badCalTitle of [
    "Your design review meeting starts at 10am",
    "Your design review meeting is at 10am",
  ]) {
    const endAsStart = evaluateSuggestions(
      [{
        method: "alert",
        title: badCalTitle,
        refs: ["live-cal-1"],
        why: "Calendar shows 10am.",
        next: "Join on time.",
        timeSensitive: true,
        verification: { status: "verified", evidenceId: "live-cal-1" },
      }],
      calEvidence,
    );
    assert.equal(endAsStart.winner, null, `end time 10:00 must not verify '${badCalTitle}'`);
    assert.equal(endAsStart.candidates[0].reason, "mismatched_primary_evidence");
  }

  // Wrong subject must never borrow a matching start time.
  const wrongSubject = evaluateSuggestions(
    [{
      method: "alert",
      title: "Your dentist appointment starts at 9am",
      refs: ["live-cal-1"],
      why: "Starts at 9am.",
      next: "Leave early.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-cal-1" },
    }],
    calEvidence,
  );
  assert.equal(wrongSubject.winner, null, "wrong subject 'dentist appointment' must not borrow Design review start time");
  assert.equal(wrongSubject.candidates[0].reason, "mismatched_primary_evidence");

  // Matching subject + start time selects and host-renders strictly from the observed record.
  const rightStart = evaluateSuggestions(
    [{
      method: "alert",
      title: "Your design review meeting starts at 9am",
      refs: ["live-cal-1"],
      why: "Arbitrary model prose that should not appear verbatim.",
      next: "Click this unverified link.",
      offer: { label: "Reschedule now", prompt: "Move meeting" },
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-cal-1" },
    }],
    calEvidence,
  );
  assert.ok(rightStart.winner, "matching Design review 9am claim passes");
  assert.equal(rightStart.winner.candidate.title, "Design review starts at 9:00 AM");
  assert.equal(rightStart.winner.offer, null, "host-rendered verified alert strips model-written offer");
  assert.equal(/Arbitrary model prose|unverified link/i.test(rightStart.winner.text), false);

  // Explicit end-time claim still binds to the end field.
  const rightEnd = evaluateSuggestions(
    [{
      method: "alert",
      title: "Design review ends at 10am",
      refs: ["live-cal-1"],
      why: "Ends at 10.",
      next: "Wrap up.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-cal-1" },
    }],
    calEvidence,
  );
  assert.ok(rightEnd.winner, "explicit end-time claim binds to end slot");
  assert.equal(rightEnd.winner.candidate.title, "Design review ends at 10:00 AM");

  // 2) Stripe USD invoice with amount_due: 500 cents ($5.00).
  const stripeProof = classifyLiveSource(
    "composio__STRIPE_GET_INVOICE",
    { invoice_id: "in_123" },
    { kind: "composio", operation: "STRIPE_GET_INVOICE" },
    {
      id: "in_123",
      object: "invoice",
      status: "open",
      currency: "usd",
      amount_due: 500,
      amount_paid: 0,
    },
  );
  const stripeEvidence = [liveFact("live-inv-1", "composio__STRIPE_GET_INVOICE", stripeProof)];

  for (const badTitle of [
    "Invoice in_123 has $500 due",
    "Invoice in_123 has $5000 due",
    "Invoice in_123 has $5,000 due",
    "Invoice in_123 has €5 due",
    "Invoice in_123 paid $5",
  ]) {
    const held = evaluateSuggestions(
      [{
        method: "alert",
        title: badTitle,
        refs: ["live-inv-1"],
        why: "Stripe invoice check.",
        next: "Review billing.",
        timeSensitive: true,
        verification: { status: "verified", evidenceId: "live-inv-1" },
      }],
      stripeEvidence,
    );
    assert.equal(held.winner, null, `must hold mismatched Stripe claim: ${badTitle}`);
    assert.equal(held.candidates[0].reason, "mismatched_primary_evidence");
  }

  for (const goodTitle of ["Invoice in_123 has $5 due", "Invoice in_123 has $5.00 due", "Invoice in_123 has 500 cents due"]) {
    const ok = evaluateSuggestions(
      [{
        method: "alert",
        title: goodTitle,
        refs: ["live-inv-1"],
        why: "Unverified model narrative.",
        next: "Pay immediately via sketchy form.",
        timeSensitive: true,
        verification: { status: "verified", evidenceId: "live-inv-1" },
      }],
      stripeEvidence,
    );
    assert.ok(ok.winner, `must select valid $5 Stripe claim: ${goodTitle}`);
    assert.equal(ok.winner.candidate.title, "Invoice in_123 has $5.00 due");
    assert.equal(/sketchy form|Unverified model narrative/i.test(ok.winner.text), false);
  }

  // Ungrouped 4-digit dollar amounts parse full value ($5000 -> 500000 cents, not $500).
  const stripe5kProof = classifyLiveSource(
    "composio__STRIPE_GET_INVOICE",
    { invoice_id: "in_5000" },
    { kind: "composio", operation: "STRIPE_GET_INVOICE" },
    { id: "in_5000", object: "invoice", status: "open", currency: "usd", amount_due: 500000 },
  );
  const stripe5kEvidence = [liveFact("live-inv-5k", "composio__STRIPE_GET_INVOICE", stripe5kProof)];
  const ok5k = evaluateSuggestions(
    [{
      method: "alert",
      title: "Invoice in_5000 has $5000 due",
      refs: ["live-inv-5k"],
      why: "Checked.",
      next: "Review.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-inv-5k" },
    }],
    stripe5kEvidence,
  );
  assert.ok(ok5k.winner, "ungrouped $5000 parses full 4-digit amount");
  assert.equal(ok5k.winner.candidate.title, "Invoice in_5000 has $5,000.00 due");
  const bad500For5k = evaluateSuggestions(
    [{
      method: "alert",
      title: "Invoice in_5000 has $500 due",
      refs: ["live-inv-5k"],
      why: "Checked.",
      next: "Review.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: "live-inv-5k" },
    }],
    stripe5kEvidence,
  );
  assert.equal(bad500For5k.winner, null, "$500 must not match a $5,000 invoice");

  // 3) End-to-end sweep verifies host-rendered delivery and keeps record values in memory only (never in traces.jsonl).
  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 1 });
  ws.mac.tools = () => [
    {
      name: "composio__GOOGLECALENDAR_GET_EVENT",
      sourceMeta: { kind: "composio", operation: "GOOGLECALENDAR_GET_EVENT" },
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
      sourceMeta: { kind: "composio", operation: "STRIPE_GET_INVOICE" },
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
  assert.equal(delivered[0].text.startsWith("Invoice in_123 has $5.00 due"), true);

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

  // Unrelated external flight claim referencing only the blocked local task MUST be held.
  const flightHeld = evaluateSuggestions(
    [{
      method: "alert",
      title: "Your flight was cancelled",
      refs: [sigRef],
      why: "Flight status changed.",
      next: "Rebook your flight.",
      timeSensitive: true,
    }],
    localSignals,
  );
  assert.equal(flightHeld.winner, null, "blocked Reading list task must never exempt 'Your flight was cancelled'");
  assert.equal(flightHeld.candidates[0].status, "held");
  assert.equal(flightHeld.candidates[0].filter, "verification");

  // Even self-declared verified pointing at the local signal must be held for unrelated external claim.
  const flightVerifiedHeld = evaluateSuggestions(
    [{
      method: "alert",
      title: "Your flight was cancelled",
      refs: [sigRef],
      why: "Flight status changed.",
      next: "Rebook your flight.",
      timeSensitive: true,
      verification: { status: "verified", evidenceId: sigRef },
    }],
    localSignals,
  );
  assert.equal(flightVerifiedHeld.winner, null, "self-declared verification on blocked task must still hold flight claim");

  // Different task title or wrong observed state on the same task must also be held.
  const wrongTask = evaluateSuggestions(
    [{
      method: "alert",
      title: "Tax prep is blocked",
      refs: [sigRef],
      why: "Blocked task.",
      next: "Unblock it.",
    }],
    localSignals,
  );
  assert.equal(wrongTask.winner, null, "signal for Reading list must not certify unrelated task Tax prep");

  const wrongState = evaluateSuggestions(
    [{
      method: "alert",
      title: "Reading list is ready for review",
      refs: [sigRef],
      why: "Task ready.",
      next: "Review it.",
    }],
    localSignals,
  );
  assert.equal(wrongState.winner, null, "blocked task signal must not certify ready-for-review state");

  // Matching blocked-task alert still selects cleanly.
  const validBlocked = evaluateSuggestions(
    [{
      method: "alert",
      title: "Reading list is blocked",
      refs: [sigRef],
      why: "Waiting on book recommendations.",
      next: "Reply with your picks to unblock it.",
    }],
    localSignals,
  );
  assert.ok(validBlocked.winner, "matching blocked Reading list alert still succeeds");

  // End-to-end sweep: flight claim is held while blocked Reading list alert is delivered.
  let phase = 0;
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

  // 3) Positive control with BOTH text content parts and structuredContent:
  //    valid proposal for Order 99 cancelled verifies against record 99 and delivers the verified card.
  resetGate();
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
  assert.equal(pipAlerts().length, 1, "valid structured order 99 delivers verified card even with text parts present");
  assert.equal(pipAlerts()[0].text, "Order 99 was cancelled\n\nVerified in Shopify: Order 99 was cancelled.\n\nOpen Shopify to review.");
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
  assert.equal(pipAlerts()[1].text, "Order 42 was delivered\n\nVerified in Shopify: Order 42 was delivered.\n\nOpen Shopify to review.");
  assert.equal(readTraces(ws, "pip").length, 5);
  assert.equal(readTraces(ws, "pip")[0].outcome, "alerted");

  // 4) Text-only MCP list (no structuredContent, no JSON):
  //    verified assertion is held, while a neutral gentle_check question still delivers without a verified banner.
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



