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
import { DEFAULT_PREFERENCES, SECTIONS, setSection } from "../desktop/proactive-preferences.mjs";
import { readProfile, writeProfile } from "../desktop/bot-profile-files.mjs";
import {
  classifyLiveSourceRole,
  evaluateSuggestions,
  GENTLE_CHECK_NEXT,
  GENTLE_CHECK_WHY,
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
  const signalEvidence = [{ id: "sig-1", kind: "signal", key: "sig-1" }];
  const base = { method: "alert", title: "Invoice overdue", refs: ["sig-1"], why: "Payment is due today.", next: "Confirm invoice status." };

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

  // Gentle check MUST render an actual non-asserting question; a declarative alert headline is held.
  const fakeGentle = evaluateSuggestions(
    [{ ...base, verification: { status: "gentle_check", pending: true, rechecked: false } }],
    signalEvidence,
  );
  assert.equal(fakeGentle.winner, null, "declarative headline cannot bypass gate by claiming gentle_check");
  assert.equal(fakeGentle.candidates[0].status, "held");
  assert.equal(fakeGentle.candidates[0].reason, "not_gentle_question");

  const realGentle = evaluateSuggestions(
    [{
      ...base,
      title: "Is the invoice still unpaid?",
      offer: { label: "Pay invoice now", prompt: "Submit payment for the invoice." },
      verification: { status: "gentle_check", pending: true, rechecked: false },
    }],
    signalEvidence,
  );
  assert.ok(realGentle.winner, "actual non-asserting question passes as gentle_check");
  assert.equal(realGentle.candidates[0].status, "selected");
  assert.equal(realGentle.winner.offer, null, "gentle_check strips model-written action offers");
  assert.equal(realGentle.winner.text, ["Is the invoice still unpaid?", GENTLE_CHECK_WHY, GENTLE_CHECK_NEXT].join("\n\n"));
  assert.doesNotMatch(realGentle.winner.text, /Payment is due today/);
  assert.doesNotMatch(realGentle.winner.text, /Confirm invoice status/);

  // Smuggled multi-sentence assertion before "?" is held even when claiming gentle_check.
  for (const smuggled of [
    "Payment is due today. Is the invoice still unpaid?",
    "Invoice overdue - should you pay it?",
    "Reminder: is the invoice paid?",
  ]) {
    const held = evaluateSuggestions(
      [{ ...base, title: smuggled, verification: { status: "gentle_check" } }],
      signalEvidence,
    );
    assert.equal(held.winner, null, "smuggled assertion in gentle_check title must be held: " + smuggled);
    assert.equal(held.candidates[0].reason, "not_gentle_question");
  }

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

  // Notification + host-observed primary source (e.g. Calendar/Orders): succeeds only when bound to primary evidence ID.
  const combinedEvidence = [
    { id: "live-mail-1", kind: "live", key: "live-mail-1", tool: "mail_search", sourceRole: "secondary" },
    { id: "live-order-1", kind: "live", key: "live-order-1", tool: "Orders__get_status", sourceRole: "primary" },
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
  assert.ok(primaryVerified.winner, "alert bound to host-observed primary evidence ID passes");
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

test("primary evidence defaults closed for unknown and mixed Composio sources, and URLs require fetch provenance", async (t) => {
  // Unknown / generic web-search tools default closed to "unknown" (never primary proof).
  assert.equal(classifyLiveSourceRole("web_search"), "unknown");
  assert.equal(classifyLiveSourceRole("generic_lookup"), "unknown");
  assert.equal(classifyLiveSourceRole("google_search"), "unknown");
  assert.equal(classifyLiveSourceRole("web_search_orders"), "unknown");
  assert.equal(classifyLiveSourceRole("mcp__fetch__fetch"), "unknown");

  // Positively identified authoritative system-of-record tools are "primary"; secondary tools stay "secondary".
  assert.equal(classifyLiveSourceRole("Orders__get_status"), "primary");
  assert.equal(classifyLiveSourceRole("google_calendar_list_events"), "primary");
  assert.equal(classifyLiveSourceRole("mail_search"), "secondary");

  // Composio multi-execute batches: mixed or containing unrecognized/malformed entries stay "unknown";
  // all-primary batches classify as "primary", all-secondary as "secondary".
  assert.equal(
    classifyLiveSourceRole("composio__COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }, { tool_slug: "GOOGLECALENDAR_LIST_EVENTS" }],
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

  // Unknown live evidence (generic search or mixed batch) cannot substantiate factual alerts,
  // but remains usable as a lead for nonfactual prepare suggestions.
  const unknownEvidence = [
    { id: "live-search-1", kind: "live", key: "live-search-1", tool: "web_search", sourceRole: "unknown" },
    { id: "mem-1", kind: "memory", key: "mem-1" },
  ];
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

  const leadPrepare = evaluateSuggestions(
    [{
      method: "prepare",
      title: "Review new options before renewing",
      refs: ["live-search-1", "mem-1"],
      why: "Worth comparing current options before your renewal next month.",
      next: "Make a short checklist of must-haves.",
    }],
    unknownEvidence,
  );
  assert.ok(leadPrepare.winner, "unknown source remains readable as a nonfactual lead");

  // URL provenance: non-fetch tool args never become fetched URLs; explicit fetch tools and fetch-provenance results do.
  assert.equal(
    extractFetchedUrl("Orders__get_status", { url: "https://shop.example/orders/42?secret=1" }, { statusText: "ok" }),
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
    extractFetchedUrl("Orders__get_status", {}, { fetched: true, finalUrl: "https://portal.example/orders/42?k=v" }),
    "https://portal.example/orders/42",
  );

  // End-to-end sweep: non-fetch tool invoked with a URL-valued arg must NOT persist that URL into traces.jsonl.
  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 1 });
  ws.mac.tools = () => [{
    name: "Orders__get_status",
    description: "Check order status",
    parameters: { type: "object", properties: { url: { type: "string" } } },
    handler: async () => "Order 42 is delayed at customs.",
  }];
  seen.reply = async (_prompt, options) => {
    const tool = options?.tools?.definitions?.find((d) => d.name === "Orders__get_status");
    assert.ok(tool, "Orders__get_status live source tool exposed in sweep");
    const out = await tool.handler({ url: "https://shop.example/orders/42?token=leak" });
    const ref = out.split(" ")[0];
    return JSON.stringify({
      candidates: [{
        method: "alert",
        title: "Order 42 delayed",
        refs: [ref],
        why: "Order status shows customs delay.",
        next: "Check customs paperwork.",
        timeSensitive: true,
        verification: { status: "verified", evidenceId: ref },
      }],
    });
  };
  await tick(ws, "pip");
  const traces = readTraces(ws, "pip");
  assert.equal(traces.length, 1);
  assert.equal(traces[0].outcome, "alerted");
  assert.equal(traces[0].sources[0].tool, "Orders__get_status");
  assert.equal(traces[0].sources[0].url, undefined, "arbitrary URL arg on non-fetch tool is omitted from trace");
  assert.equal(traces[0].source.url, undefined);
});

test("verified bot migration rebinds colliding bot, chat, and run IDs in traces and catches unremapped tampering", async (t) => {
  const { ws: src } = setup(t);
  const ts = Date.now() - 30_000;
  const srcChatId = src.createChat("pip");
  const srcChat = src.chat(srcChatId);
  const srcRunId = "run-collide-1";
  src.state.runs.push({
    id: srcRunId,
    chatId: srcChatId,
    botId: "pip",
    status: "Done",
    proactive: true,
    time: ts,
    delivery: { to: "chat", chatId: srcChatId },
  });
  srcChat.messages.push({
    id: "m-alert-1",
    role: "assistant",
    text: "Dentist appointment tomorrow",
    time: ts,
    proactiveRunId: srcRunId,
  });
  appendTrace(
    src,
    "pip",
    {
      runId: srcRunId,
      wakeReason: "sweep",
      sources: [{ tool: "calendar__events", evidenceId: "cal:ev2" }],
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
  assert.equal(receipt.ok, true, "receipt passes with colliding bot, chat, and run IDs: " + JSON.stringify(receipt.mismatches));

  const importedTraces = readTraces(target, committed.targetBotId, { now: ts + 60_000 });
  assert.equal(importedTraces.length, 1);
  assert.deepEqual(importedTraces[0].bots, [committed.targetBotId]);
  assert.notEqual(importedTraces[0].delivery.chatId, srcChatId, "delivery.chatId rebound to new target chat ID");
  assert.notEqual(importedTraces[0].runId, srcRunId, "trace runId rebound to new target run ID");

  // Rebound chat and run allow trace lookup by authorized card text and rebound chatId on target.
  const byTopic = queryTraces(target, committed.targetBotId, { query: "dentist" }, ts + 60_000);
  assert.equal(byTopic.length, 1);
  assert.equal(byTopic[0].delivery.chatId, importedTraces[0].delivery.chatId);
  const byChat = queryTraces(target, committed.targetBotId, { chatId: importedTraces[0].delivery.chatId }, ts + 60_000);
  assert.equal(byChat.length, 1);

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

