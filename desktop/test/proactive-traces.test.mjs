// Primary-source verification gate and proactive run traces (Continuity 11 / Spec S18, §4, §9):
// verification rules in proactive prompt without duplicating headings, holding unverified/secondary-only
// and un-rechecked pending candidates, trace JSONL persistence with 1 MiB cap and 30-day retention,
// zero evidence text, lookup by card/run/time/topic via proactive_trace tool and Link RPCs, and
// owner-only security + node-convert round-trip.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { dispatch } from "../desktop/routines.mjs";
import { DEFAULT_PREFERENCES, SECTIONS, setSection } from "../desktop/proactive-preferences.mjs";
import { readProfile, writeProfile } from "../desktop/bot-profile-files.mjs";
import { evaluateSuggestions, selectSuggestion } from "../desktop/proactive-learning.mjs";
import {
  appendTrace,
  buildTraceRecord,
  findTrace,
  queryTraces,
  readTraces,
  readTracesRaw,
  TRACE_MAX_BYTES,
  TRACE_RETENTION_DAYS,
  TRACES_FILE,
} from "../desktop/proactive-traces.mjs";
import { authorize, defaultTeam } from "../desktop/link/team.mjs";
import { createHash } from "node:crypto";
import { exportBotBundle, receiveMigration } from "../desktop/node-convert.mjs";

function setup(t, { team = null, people = undefined } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-traces-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = { prompts: [], reply: "[SILENT]" };
  const handlers = new Set();
  const session = {
    on: (h) => (handlers.add(h), () => handlers.delete(h)),
    disconnect: async () => {},
    abort: async () => {},
    send: async ({ prompt }) => {
      seen.prompts.push(prompt);
      const answer = typeof seen.reply === "function" ? await seen.reply(prompt) : seen.reply;
      const id = "m" + seen.prompts.length;
      for (const h of handlers) h({ type: "user.message", id, data: { messageId: id } });
      for (const h of handlers) h({ type: "assistant.message", data: { originatingMessageId: id, content: answer } });
      for (const h of handlers) h({ type: "session.idle", data: { mode: "interactive" } });
      return id;
    },
  };
  const client = async () => ({ createSession: async () => session, resumeSession: async () => session, deleteSession: async () => {} });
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

test("verification gate in evaluateSuggestions holds secondary-only, unverified, failed, and un-rechecked pending candidates", () => {
  const evidence = [{ id: "sig-1", kind: "signal", key: "sig-1" }];
  const base = { method: "alert", title: "Invoice overdue", refs: ["sig-1"], why: "Payment is due today.", next: "Confirm invoice status." };

  // Secondary-only email notification fails verification and is held.
  const secondary = evaluateSuggestions([{ ...base, verification: { status: "secondary_only", reason: "Only saw notification email." } }], evidence);
  assert.equal(secondary.winner, null);
  assert.equal(secondary.candidates[0].status, "held");
  assert.equal(secondary.candidates[0].filter, "verification");
  assert.equal(secondary.filters.find((f) => f.name === "verification")?.result, "hold");

  // Unverified and failed statuses are also held.
  for (const status of ["unverified", "failed"]) {
    const res = evaluateSuggestions([{ ...base, verification: { status } }], evidence);
    assert.equal(res.winner, null, status + " must be held");
    assert.equal(res.candidates[0].status, "held");
  }

  // Pending record without recheck is held.
  const pendingUnchecked = evaluateSuggestions(
    [{ ...base, verification: { status: "verified", pending: true, rechecked: false } }],
    evidence,
  );
  assert.equal(pendingUnchecked.winner, null);
  assert.equal(pendingUnchecked.candidates[0].status, "held");

  // Pending record that was rechecked passes.
  const pendingRechecked = evaluateSuggestions(
    [{ ...base, verification: { status: "verified", primarySource: "billing_account", pending: true, rechecked: true } }],
    evidence,
  );
  assert.ok(pendingRechecked.winner);
  assert.equal(pendingRechecked.candidates[0].status, "selected");

  // Gentle check passes even for pending records (asks gently instead of asserting).
  const gentle = evaluateSuggestions(
    [{ ...base, verification: { status: "gentle_check", pending: true, rechecked: false } }],
    evidence,
  );
  assert.ok(gentle.winner);
  assert.equal(gentle.candidates[0].status, "selected");

  // Default (omitted verification on non-sweep signal) keeps backward compatibility.
  assert.ok(selectSuggestion([base], evidence));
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

test("end-to-end delivered alert and hard-silence trace records follow Spec S18 / §4 schema", async (t) => {
  const { ws, seen } = setup(t);
  writeProfile(ws, "pip", {
    file: "PROACTIVE_PREFERENCES.md",
    previous: readProfile(ws, "pip", "PROACTIVE_PREFERENCES.md"),
    text: setSection(DEFAULT_PREFERENCES, "Never tell me about", "- newsletters"),
  });
  on(ws, "pip", { deliver: "feed" });
  failedRun(ws, "run-news", "Newsletters job");

  // First run: silenced by hard-silence rule -> trace records hard_silence drop and outcome silenced.
  seen.reply = (prompt) =>
    JSON.stringify({
      candidates: [
        {
          title: "Newsletters digest failed",
          refs: [packet(prompt)[0]?.id],
          method: "alert",
          why: "Digest run failed.",
          next: "Review newsletters.",
          verification: { status: "verified", primarySource: "runs" },
        },
      ],
    });
  await tick(ws, "pip");
  const afterSilence = readTraces(ws, "pip");
  assert.equal(afterSilence.length, 1);
  assert.equal(afterSilence[0].outcome, "silenced");
  assert.equal(afterSilence[0].filters.find((f) => f.name === "hard_silence")?.result, "drop");

  // Second run: verified candidate delivered to Feed -> trace links delivery.itemId and topic.
  ws.proactive.askSilence = async () => "no";
  failedRun(ws, "run-tax", "Tax filing deadline");
  seen.reply = (prompt) => {
    const ref = packet(prompt).find((item) => item.id.includes("run-tax"))?.id ?? packet(prompt)[0]?.id;
    return JSON.stringify({
      candidates: [
        {
          title: "Tax filing deadline needs attention",
          refs: [ref],
          method: "alert",
          why: "The filing run stopped and needs confirmation.",
          next: "Review the filing status.",
          verification: { status: "verified", primarySource: "runs" },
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

  // Lookup by cardId, itemId, runId, and topic all return the delivered trace.
  assert.equal(queryTraces(ws, "pip", { cardId: delivered.delivery.itemId }).length, 1);
  assert.equal(queryTraces(ws, "pip", { itemId: delivered.delivery.itemId }).length, 1);
  assert.equal(queryTraces(ws, "pip", { topic: "Tax filing" }).length, 1);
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
  for (let i = 0; i < 420; i++) {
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
          status: "rejected",
          reason: "a".repeat(120),
        })),
        filters: [{ name: "verification", result: "pass" }, { name: "dedupe", result: "pass" }],
        outcome: "silent",
      },
      now + i,
    );
  }
  const raw = readTracesRaw(ws, "pip");
  assert.ok(Buffer.byteLength(raw, "utf8") <= TRACE_MAX_BYTES, "traces.jsonl stays within 1 MiB cap");
  const parsedLines = raw.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(parsedLines.at(-1).runId, "bulk-419", "newest trace preserved");
  assert.equal(parsedLines.some((r) => r.runId === "bulk-0"), false, "oldest traces dropped to respect cap");
});

test("proactive_trace bot tool is owner-only, answers card/topic/time queries, Link auth enforces owner-only, and node-convert carries traces", async (t) => {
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
  const ts = Date.UTC(2026, 11, 10, 7, 5, 0);
  appendTrace(
    ws,
    "pip",
    {
      runId: "run-7am",
      wakeReason: "sweep",
      sources: [{ tool: "calendar__events", evidenceId: "cal:ev1" }],
      candidates: [{ id: "c1", status: "selected", verification: { status: "verified", primarySource: "calendar__events" } }],
      filters: [{ name: "verification", result: "pass" }],
      outcome: "alerted",
      topic: "dentist appointment",
      delivery: { to: "feed", itemId: "card-dentist" },
    },
    ts,
  );

  // Owner private chat gets proactive_trace tool and can query by topic and time.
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
  const importedTraces = readTraces(target, committed.targetBotId, { now: ts + 60_000 });
  assert.equal(importedTraces.length, 1);
  assert.equal(importedTraces[0].runId, "run-7am");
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

