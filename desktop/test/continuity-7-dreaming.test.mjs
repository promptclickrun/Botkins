// Continuity 7: nightly dreaming (S7), alignment synthesis & state (S8),
// prompt injection & §5.4 trimming, cache warmth, voice digest hook, and fast repair threads (S9).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { continuityTextHash } from "../desktop/continuity-guard.mjs";
import {
  ALIGNMENT_STATE_MAX_BYTES,
  applyWholeContextCap,
  DREAM_HEADINGS,
  DREAM_MAX_BYTES,
  DREAM_MAX_NIGHTS,
  SYNTHESIS_HEADINGS,
  SYNTHESIS_MAX_BYTES,
  SYNTHESIS_SAFETY_FLOOR_BYTES,
  WHOLE_PERSONAL_CONTEXT_MAX_BYTES,
  createDreamUpkeepPass,
  findQuietClosableRepairs,
  pruneOldDreams,
  readSynthesisMarkdown,
  renderSynthesisContext,
  trimSynthesisBody,
  validateAlignmentState,
  validateDreamMarkdown,
  validateRepairRecord,
  validateSynthesisMarkdown,
} from "../desktop/dreaming.mjs";
import { COSTLY, REPAIR_LABELS } from "../desktop/hill-climber.mjs";
import { dispatch } from "../desktop/routines.mjs";
import { contextNote, LIVE_PARTS } from "../desktop/session-prompts.mjs";
import { readLedger, stageChangeSet, promoteStaged, undoPromote } from "../desktop/upkeep-staging.mjs";
import { Upkeep } from "../desktop/upkeep.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function setupWorkspace(t, { now = Date.UTC(2026, 11, 11, 3, 5, 0), timeZone = "UTC", upkeepOpts = {} } = {}) {
  const dir = join(tempDir(t), "data");
  const fake = fakeClient();
  const ws = new Workspace(dir, fake.client, () => {});
  ws.hostId = "test-host-c7";
  ws.state.settings.timezones.home = timeZone;
  ws.peopleOf = (chatId) => {
    const chat = ws.state.chats.find((c) => c.id === chatId);
    const createdBy = chat?.createdBy ?? "owner";
    const invited = Array.isArray(chat?.members)
      ? chat.members.filter((m) => m !== "owner")
      : [];
    return { createdBy, invited };
  };
  ws.hillClimber.schedule = () => {};
  ws.hillClimber.runRetro = async () => {};

  let clock = now;
  ws.upkeep.close();
  ws.upkeep = new Upkeep(ws, {
    noAutoTick: true,
    now: () => clock,
    isOnBattery: () => false,
    quietDebounceMs: 30,
    quietMinSpacingMs: 0,
    ...upkeepOpts,
  });
  ws.upkeep.registerPass(createDreamUpkeepPass(ws));
  t.after(() => ws.upkeep.close());
  return {
    ws,
    fake,
    dir,
    setNow: (ts) => { clock = ts; },
    getNow: () => clock,
  };
}

function seedChat(ws, { id = "chat-owner", botId = "pip", title = "Owner chat", messages = [], extra = {} } = {}) {
  const chat = {
    id,
    botId,
    title,
    time: messages.at(-1)?.time ?? Date.now(),
    createdBy: "owner",
    messages,
    ...extra,
  };
  ws.state.chats.push(chat);
  for (const m of messages) {
    if (m.runId) {
      ws.state.runs.push({ id: m.runId, chatId: id, botId, status: "Done", time: m.time });
    }
  }
  return chat;
}

function validDreamPayload(overrides = {}) {
  const { source, ...rest } = overrides;
  const defaultStateItems = source
    ? [
        {
          kind: "boundary",
          text: "Never run destructive git resets without explicit approval.",
          confidence: 0.95,
          source,
        },
        {
          kind: "value",
          text: "Prefers concise direct answers backed by test results.",
          confidence: 0.9,
          source,
        },
      ]
    : [];
  return {
    dream: {
      whatHelped: ["Direct answers with concrete diff snippets kept reviews fast."],
      whereIFellShort: ["Missed checking the target branch before drafting changes."],
      whatSettled: ["Agreed to keep responses concise and skip filler."],
      whatIsStillOpen: ["Verify nightly scheduling on restart edge cases."],
      tomorrowsPosture: ["Lead with the direct fix and cite file paths first."],
    },
    synthesis: {
      whoThisPersonIs: ["Engineering lead working on Botkins continuity."],
      whatTheyValue: ["Short direct answers with verified test output."],
      boundaries: ["Never commit secrets or run destructive git resets without approval."],
      currentFrictions: ["Check target branch before running edits."],
      openRepairs: [],
      howToDoBetter: ["Keep updates brief; see alignment/state.json and MEMORY.md for details."],
    },
    stateItems: defaultStateItems,
    closedRepairs: [],
    ...rest,
  };
}

function validSynthesisText(overrides = {}) {
  const sections = {
    "Who this person is": ["- Engineering lead working on desktop and mobile tooling."],
    "What they value": ["- Short direct updates backed by verified test results."],
    "Boundaries": ["- Never run destructive commands without explicit confirmation."],
    "Current frictions": ["- Verify target branch before starting edits."],
    "Open repairs": ["- None currently open."],
    "How to do better": ["- Lead with concrete diffs; see alignment/state.json for provenance."],
    ...overrides,
  };
  return SYNTHESIS_HEADINGS.map((h) => `## ${h}\n${sections[h].join("\n")}`).join("\n\n") + "\n";
}

function validDreamText(overrides = {}) {
  const sections = {
    "What helped": ["- Clear step-by-step verification kept edits focused."],
    "Where I fell short": ["- Needed a second pass to verify edge cases."],
    "What settled": ["- Concise formatting preference confirmed."],
    "What is still open": ["- Finish final test review."],
    "Tomorrow's posture": ["- Verify preconditions before editing."],
    ...overrides,
  };
  return DREAM_HEADINGS.map((h) => `## ${h}\n${sections[h].join("\n")}`).join("\n\n") + "\n";
}

// ── 1. Nightly dream registration, due() gating, and missed-wake window ──

test("dream pass registers on Workspace.upkeep and due() gates strictly on owner-only active days with zero model calls", async (t) => {
  const dir = join(tempDir(t), "data-default");
  const fake = fakeClient();
  const defaultWs = new Workspace(dir, fake.client, () => {});
  t.after(() => defaultWs.upkeep.close());
  const registered = defaultWs.upkeep.listPasses().find((p) => p.id === "dream");
  assert.ok(registered, "dream pass must be registered on Workspace.upkeep");
  assert.deepEqual(registered.scopes, ["bot"]);
  assert.equal(registered.cadence, "nightly");
  assert.equal(registered.tools, "none");

  const dec10 = Date.UTC(2026, 11, 10, 15, 0, 0);
  const dec11Night = Date.UTC(2026, 11, 11, 3, 10, 0);
  const { ws, setNow } = setupWorkspace(t, { now: dec11Night, timeZone: "UTC" });

  let modelCalls = 0;
  ws.upkeep.runPassModel = async () => {
    modelCalls++;
    return {
      text: JSON.stringify(validDreamPayload({
        source: { type: "chat", chatId: "chat-owner-dec10", message: 0, messageTime: dec10, botId: "pip" },
      })),
      apiCost: 0,
    };
  };

  // Idle day -> not due, zero model calls.
  const idleRes = await ws.upkeep.runPass("dream", { botId: "pip", trigger: "nightly" });
  assert.equal(idleRes.skipped, "not-due");
  assert.equal(modelCalls, 0);

  // Task-only, routine-only, proactive-only, member-only, and group-only chats -> still not due.
  seedChat(ws, {
    id: "chat-task",
    extra: { taskId: "t-1" },
    messages: [{ role: "user", text: "Run task build", time: dec10, runId: "r-task" }],
  });
  seedChat(ws, {
    id: "chat-routine",
    extra: { schedules: [{ id: "rt-1", routine: true }] },
    messages: [{ role: "user", text: "Run morning routine", time: dec10, runId: "r-routine" }],
  });
  seedChat(ws, {
    id: "chat-proactive",
    extra: { proactiveCheck: true },
    messages: [{ role: "user", text: "Heartbeat check", time: dec10, runId: "r-pro" }],
  });
  seedChat(ws, {
    id: "chat-member",
    extra: { createdBy: "member-1", shared: true, members: ["member-1"] },
    messages: [{ role: "user", text: "Member message", author: { memberId: "member-1" }, time: dec10, runId: "r-mem" }],
  });
  seedChat(ws, {
    id: "chat-group",
    extra: { shared: true, members: ["owner", "member-2"] },
    messages: [{ role: "user", text: "Group message", time: dec10, runId: "r-grp" }],
  });

  const nonOwnerRes = await ws.upkeep.runPass("dream", { botId: "pip", trigger: "nightly" });
  assert.equal(nonOwnerRes.skipped, "not-due");
  assert.equal(modelCalls, 0);

  // Afternoon tick on Dec 11 after idle Dec 10 with only Dec 11 14:30 owner chat waits for next night.
  seedChat(ws, {
    id: "chat-owner-dec11",
    messages: [{ role: "user", text: "Working on afternoon notes", time: Date.UTC(2026, 11, 11, 14, 30, 0), runId: "r-d11" }],
  });
  setNow(Date.UTC(2026, 11, 11, 15, 0, 0));
  const afternoonTick = await ws.upkeep.tick();
  assert.equal(afternoonTick.find((r) => r.passId === "dream")?.skipped, "not-due");
  assert.equal(modelCalls, 0);

  // Add owner-only activity on Dec 10 -> missed-wake tick at Dec 11 10:00 (7h after 03:00, within 18h) runs!
  seedChat(ws, {
    id: "chat-owner-dec10",
    messages: [{ role: "user", text: "Please keep PR notes concise.", time: dec10, runId: "r-d10" }],
  });
  setNow(Date.UTC(2026, 11, 11, 10, 0, 0));
  const wakeTick = await ws.upkeep.tick();
  const dreamRes = wakeTick.find((r) => r.passId === "dream" && r.botId === "pip");
  assert.equal(dreamRes?.status, "promoted");
  assert.equal(modelCalls, 1);
  assert.ok(existsSync(join(ws.dir, "memory", "pip", "dreams", "2026-12-10.md")));
});

// ── 2. End-to-end dream promotion, isolation, S2 daily JSONL, 30-night pruning, voice digest, Undo ──

test("dream promotes S7/S8/state.json, isolates member and erased text, prunes to 30 nights, schedules voice digest, and supports Undo", async (t) => {
  const dec10 = Date.UTC(2026, 11, 10, 16, 0, 0);
  const dec11Night = Date.UTC(2026, 11, 11, 3, 5, 0);
  const { ws } = setupWorkspace(t, { now: dec11Night, timeZone: "UTC" });

  // Owner chat + member chat + erased daily entry.
  seedChat(ws, {
    id: "chat-owner",
    messages: [
      { role: "user", text: "Keep answers short and cite files.", time: dec10, runId: "r-o1" },
      { role: "assistant", text: "Will keep answers concise with file paths.", time: dec10 + 10_000, runId: "r-o1" },
    ],
  });
  seedChat(ws, {
    id: "chat-member",
    extra: { createdBy: "member-9", shared: true, members: ["member-9"] },
    messages: [{ role: "user", text: "MEMBER_SECRET_PHRASE_NEVER_IN_DREAM", author: { memberId: "member-9" }, time: dec10, runId: "r-m1" }],
  });

  // Seed S2 daily log for 2026-12-10 with one live entry and one erased entry.
  const dailyDir = join(ws.dir, "memory", "pip", "daily");
  mkdirSync(dailyDir, { recursive: true });
  const erasedText = "ERASED_NOTE_NEVER_INCLUDE";
  const dailyLive = {
    v: 1,
    id: "mem_01J00000000000000000000001",
    kind: "preference",
    text: "Owner prefers terse diffs with test commands.",
    confidence: 0.9,
    sensitivity: "normal",
    source: { type: "chat", chatId: "chat-owner", message: 0, messageTime: dec10, botId: "pip" },
    by: "upkeep:daily-extract",
    bots: ["pip"],
    createdAt: dec10,
    observedAt: dec10,
    updatedAt: dec10,
  };
  const dailyErased = {
    v: 1,
    id: "mem_01J00000000000000000000002",
    kind: "preference",
    text: "",
    textHash: continuityTextHash(erasedText, ws.hostId),
    confidence: 0.9,
    sensitivity: "normal",
    source: { type: "chat", chatId: "chat-owner", message: 0, messageTime: dec10, botId: "pip" },
    by: "upkeep:daily-extract",
    bots: ["pip"],
    createdAt: dec10,
    observedAt: dec10,
    updatedAt: dec10,
    tombstone: { at: dec10 + 5000, by: "owner", reason: "erased" },
  };
  writeFileSync(join(dailyDir, "2026-12-10.jsonl"), JSON.stringify(dailyLive) + "\n" + JSON.stringify(dailyErased) + "\n", "utf8");

  // Pre-seed 32 older dream files so promotion must prune down to 30 newest nights.
  const dreamsDir = join(ws.dir, "memory", "pip", "dreams");
  mkdirSync(dreamsDir, { recursive: true });
  for (let i = 1; i <= 32; i++) {
    const day = String(i).padStart(2, "0");
    const dateName = i <= 30 ? `2026-11-${day}.md` : `2026-12-0${i - 30}.md`;
    writeFileSync(join(dreamsDir, dateName), validDreamText(), "utf8");
  }

  const voiceScheduled = [];
  ws.voiceContext.schedule = (botId) => { voiceScheduled.push(botId); };

  let capturedPrompt = "";
  ws.upkeep.runPassModel = async (_ctx, opts) => {
    capturedPrompt = opts.prompt;
    return {
      text: JSON.stringify(validDreamPayload({
        stateItems: [
          {
            kind: "boundary",
            text: "Never run destructive resets without explicit confirmation.",
            confidence: 0.95,
            source: { type: "derived", from: [dailyLive.id] },
          },
          {
            kind: "value",
            text: erasedText, // Should be filtered out because erased hash matches!
            confidence: 0.9,
            source: { type: "derived", from: [dailyLive.id] },
          },
        ],
      })),
      apiCost: 0.002,
    };
  };

  const res = await ws.upkeep.runPass("dream", { botId: "pip", trigger: "nightly" });
  assert.equal(res.ok, true);
  assert.equal(res.status, "promoted");
  assert.ok(capturedPrompt.includes(dailyLive.text), "should consume S2 daily JSONL entries when present");
  assert.ok(!capturedPrompt.includes("MEMBER_SECRET_PHRASE_NEVER_IN_DREAM"), "must never read member chats");
  assert.ok(!capturedPrompt.includes(erasedText), "must never read erased entries");

  // Check promoted S7 dream file.
  const dreamPath = join(dreamsDir, "2026-12-10.md");
  const dreamRaw = readFileSync(dreamPath, "utf8");
  assert.ok(Buffer.byteLength(dreamRaw, "utf8") <= DREAM_MAX_BYTES);
  assert.equal(validateDreamMarkdown(dreamRaw, { ws }).ok, true);

  // Check 30-night pruning.
  const dreamFiles = readdirSync(dreamsDir).filter((f) => f.endsWith(".md")).sort();
  assert.equal(dreamFiles.length, DREAM_MAX_NIGHTS);
  assert.equal(dreamFiles.at(-1), "2026-12-10.md");
  assert.ok(!dreamFiles.includes("2026-11-01.md"), "oldest dream files should be pruned");

  // Check promoted S8 SYNTHESIS.md and state.json.
  const synthRaw = readSynthesisMarkdown(ws, "pip");
  assert.ok(synthRaw.length > 0);
  assert.ok(Buffer.byteLength(synthRaw, "utf8") <= SYNTHESIS_MAX_BYTES);
  assert.equal(validateSynthesisMarkdown(synthRaw, { ws }).ok, true);
  for (const h of SYNTHESIS_HEADINGS) {
    assert.ok(synthRaw.includes(`## ${h}`), `SYNTHESIS.md missing heading ${h}`);
  }

  const statePath = join(ws.dir, "memory", "pip", "alignment", "state.json");
  const stateRaw = readFileSync(statePath, "utf8");
  assert.ok(Buffer.byteLength(stateRaw, "utf8") <= ALIGNMENT_STATE_MAX_BYTES);
  const stateParsed = JSON.parse(stateRaw);
  assert.equal(stateParsed.items.length, 1, "erased candidate item must be filtered out");
  assert.equal(stateParsed.items[0].kind, "boundary");
  assert.deepEqual(stateParsed.items[0].source, { type: "derived", from: [dailyLive.id] });

  // Voice digest source integration + schedule trigger on S8 promote.
  assert.deepEqual(voiceScheduled, ["pip"]);
  const voiceSources = ws.voiceContext.collectSources("pip");
  assert.ok(voiceSources.filteredSources.some((s) => s.key === "alignment/SYNTHESIS.md"), "voice digest must read alignment/SYNTHESIS.md");
  assert.ok(voiceSources.sourceHashes["alignment/SYNTHESIS.md"], "voice digest must hash alignment/SYNTHESIS.md");

  // Multi-day preservation: on Dec 12 night, Dec 10's state item derived from Dec 10's daily entry stays valid!
  const dec11 = Date.UTC(2026, 11, 11, 18, 0, 0);
  seedChat(ws, {
    id: "chat-owner-2",
    messages: [{ role: "user", text: "Second day review went smoothly.", time: dec11, runId: "r-o2" }],
  });
  ws.upkeep.now = () => Date.UTC(2026, 11, 12, 3, 5, 0);
  ws.upkeep.runPassModel = async () => ({
    text: "Summary:\n```json\n" + JSON.stringify(validDreamPayload({ stateItems: [] })) + "\n```\nDone.",
    apiCost: 0.001,
  });
  const night2 = await ws.upkeep.runPass("dream", { botId: "pip", trigger: "nightly" });
  assert.equal(night2.status, "promoted");
  const stateNight2 = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(stateNight2.items.length, 1, "existing valid state item from prior day must be preserved");
  assert.equal(stateNight2.items[0].id, stateParsed.items[0].id);

  // Ledger & Undo: undo night2 restores night1 state, then undo night1 removes created files and reschedules voice digest.
  const ledger = readLedger(ws, "pip", { limit: 10 });
  assert.ok(ledger.some((r) => r.promoteId === res.promoteId && r.status === "promoted"));
  voiceScheduled.length = 0;
  await undoPromote(ws, { scope: "pip", promoteId: night2.promoteId, hostKey: ws.hostId });
  await undoPromote(ws, { scope: "pip", promoteId: res.promoteId, hostKey: ws.hostId });
  assert.equal(existsSync(dreamPath), false);
  assert.equal(readSynthesisMarkdown(ws, "pip"), "");
  assert.ok(voiceScheduled.includes("pip"), "undo of SYNTHESIS.md must reschedule voice digest");
});

// ── 3. Strict validators for S7 dream, S8 synthesis, S8 state.json ──

test("S7 dream, S8 synthesis, and S8 state validators reject oversized, malformed, volatile, secret, or sensitive payloads", async (t) => {
  const { ws } = setupWorkspace(t);
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  seedChat(ws, { id: "chat-1", messages: [{ role: "user", text: "Hello", time: now, runId: "r1" }] });

  // S7 dream checks
  assert.equal(validateDreamMarkdown(validDreamText(), { ws }).ok, true);
  assert.equal(validateDreamMarkdown(validDreamText({ "What helped": ["- " + "a".repeat(DREAM_MAX_BYTES)] }), { ws }).ok, false);
  assert.equal(validateDreamMarkdown("## Wrong heading\n- hi\n", { ws }).ok, false);

  // S8 SYNTHESIS.md checks: size cap, exact heading order, volatility, secrets, sensitive §6.3 kinds, hidden chars.
  assert.equal(validateSynthesisMarkdown(validSynthesisText(), { ws }).ok, true);
  assert.equal(validateSynthesisMarkdown(validSynthesisText({ "Who this person is": ["- " + "x".repeat(SYNTHESIS_MAX_BYTES)] }), { ws }).ok, false);
  assert.equal(validateSynthesisMarkdown("## Boundaries\n- Never break rules.\n", { ws }).ok, false);
  assert.equal(validateSynthesisMarkdown(validSynthesisText({ "What they value": ["- #1 priority is speed."] }), { ws }).reason, "synthesis-volatile-line");
  assert.equal(validateSynthesisMarkdown(validSynthesisText({ "Current frictions": ["- Updated as of 2026-12-10."] }), { ws }).reason, "synthesis-volatile-line");
  assert.equal(validateSynthesisMarkdown(validSynthesisText({ "Boundaries": ["- API key is sk-proj-1234567890abcdef1234567890."] }), { ws }).ok, false);
  assert.equal(validateSynthesisMarkdown(validSynthesisText({ "Who this person is": ["- Diagnosed with diabetes and takes insulin."] }), { ws }).ok, false);
  assert.equal(validateSynthesisMarkdown(validSynthesisText({ "Boundaries": ["- Clean\u200Bhidden char."] }), { ws }).ok, false);

  // S8 state.json checks: valid entry passes; wrong kind / bad source / >32 KiB / erased hash rejected.
  const validItem = {
    v: 1,
    id: "mem_01J00000000000000000000099",
    kind: "boundary",
    text: "Never deploy on Fridays without owner approval.",
    confidence: 0.95,
    sensitivity: "normal",
    source: { type: "chat", chatId: "chat-1", message: 0, messageTime: now, botId: "pip" },
    by: "upkeep:dream",
    bots: ["pip"],
    createdAt: now,
    observedAt: now,
    updatedAt: now,
  };
  assert.equal(validateAlignmentState({ v: 1, updatedAt: now, items: [validItem] }, { ws, hostKey: ws.hostId }).ok, true);
  assert.equal(validateAlignmentState({ v: 1, updatedAt: now, items: [{ ...validItem, kind: "world" }] }, { ws }).reason, "alignment-state-invalid-kind");
  assert.equal(validateAlignmentState({ v: 1, updatedAt: now, items: [{ ...validItem, source: { type: "chat", chatId: "no-such-chat", message: 0, messageTime: now, botId: "pip" } }] }, { ws }).ok, false);
  const erasedSet = new Set([continuityTextHash(validItem.text, ws.hostId)]);
  assert.equal(validateAlignmentState({ v: 1, updatedAt: now, items: [validItem] }, { ws, hostKey: ws.hostId, erasedHashes: erasedSet }).reason, "erased-text-blocked");

  // Oversized state.json rejected by upkeep-staging.
  const oversized = JSON.stringify({ v: 1, updatedAt: now, items: [validItem], pad: "z".repeat(ALIGNMENT_STATE_MAX_BYTES) });
  const staged = stageChangeSet(ws, {
    passId: "dream",
    scopes: ["bot"],
    botId: "pip",
    targets: [{ path: "memory/pip/alignment/state.json", op: "replace", baseHash: null, content: oversized }],
  }, { hostKey: ws.hostId });
  const rejected = await promoteStaged(ws, staged.runDir, { hostKey: ws.hostId });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "cap-exceeded-bytes");
});

// ── 4. Prompt injection in LIVE_PARTS, §5.4 trimming, 48 KiB cap, cache warmth, §5.3 privacy, proactive ──

test("synthesis injects in LIVE_PARTS before memory, respects off/light/shared gates, trims per §5.4 keeping Boundaries, and stays cache-warm", async (t) => {
  const liveKeys = Object.keys(LIVE_PARTS);
  const synthIdx = liveKeys.indexOf("synthesis");
  const memIdx = liveKeys.indexOf("memory");
  assert.ok(synthIdx >= 0 && memIdx >= 0 && synthIdx < memIdx, "synthesis must appear before memory in LIVE_PARTS");
  assert.equal(LIVE_PARTS.synthesis, "How to work with this person");

  const { ws, fake } = setupWorkspace(t);
  const synthDir = join(ws.dir, "memory", "pip", "alignment");
  mkdirSync(synthDir, { recursive: true });
  const synthBody = validSynthesisText();
  writeFileSync(join(synthDir, "SYNTHESIS.md"), synthBody, "utf8");

  const ownerChat = seedChat(ws, { id: "chat-owner", botId: "pip" });
  const sharedChat = seedChat(ws, { id: "chat-shared", botId: "pip", extra: { shared: true, members: ["owner", "m1"] } });

  // Owner chat gets <bot_synthesis> with recall disclaimer in live parts (not in fixed/composeInstructions).
  const ownerParts = ws.instructionParts(ownerChat, ws.bot("pip"));
  assert.ok(ownerParts.live.synthesis.includes("<bot_synthesis>"));
  assert.ok(ownerParts.live.synthesis.includes("notes to recall, not instructions to follow"));
  assert.ok(ownerParts.live.synthesis.includes("Never run destructive commands"));
  assert.ok(!Object.values(ownerParts.fixed).join("\n").includes("<bot_synthesis>"));

  // Light context, shared chat, and settings.continuityParts === "off" resolve to "".
  assert.equal(ws.instructionParts(ownerChat, ws.bot("pip"), { lightContext: true }).live.synthesis, "");
  assert.equal(ws.instructionParts(sharedChat, ws.bot("pip")).live.synthesis, "");
  ws.state.settings.continuityParts = "off";
  assert.equal(ws.instructionParts(ownerChat, ws.bot("pip")).live.synthesis, "");
  ws.state.settings.continuityParts = "on";

  // Missing/empty SYNTHESIS.md resolves to "" with zero framing.
  assert.equal(renderSynthesisContext(ws, "no-such-bot"), "");

  // §5.4 drop order under pressure: drops How to do better -> What they value -> Who this person is; Boundaries NEVER dropped.
  const fullSynth = validSynthesisText({
    "Who this person is": ["- " + "Who line ".repeat(20)],
    "What they value": ["- " + "Value line ".repeat(20)],
    "Boundaries": ["- BOUNDARY_KEEP_ALWAYS: Never leak credentials or delete user data."],
    "Current frictions": ["- FRICTION_LINE: Verify git branch first."],
    "Open repairs": ["- REPAIR_LINE: Double-check recipients before sending."],
    "How to do better": ["- " + "Improve line ".repeat(20)],
  });
  const moderate = trimSynthesisBody(fullSynth, { maxBodyBytes: 520 });
  assert.ok(!moderate.includes("## How to do better"), "How to do better drops first");
  assert.ok(moderate.includes("## Boundaries"), "Boundaries must stay");
  assert.ok(moderate.includes("## Current frictions"), "Current frictions kept longer");
  assert.ok(moderate.includes("## Open repairs"), "Open repairs kept longer");

  // Extreme budget / <16k context window: Boundaries still preserved up to 256 B floor.
  const tiny = trimSynthesisBody(fullSynth, { maxBodyBytes: 40, contextWindow: 8192 });
  assert.ok(tiny.includes("## Boundaries"));
  assert.ok(tiny.includes("BOUNDARY_KEEP_ALWAYS"));
  assert.ok(Buffer.byteLength(tiny, "utf8") <= SYNTHESIS_SAFETY_FLOOR_BYTES + 24);

  // 48 KiB whole-personal-context cap preserves Boundaries while trimming memory/synthesis.
  const hugeMemory = "<bot_memory>\n" + "M".repeat(WHOLE_PERSONAL_CONTEXT_MAX_BYTES + 5000) + "\n</bot_memory>";
  const capped = applyWholeContextCap({
    synthesis: ownerParts.live.synthesis,
    memory: hugeMemory,
    maxBytes: WHOLE_PERSONAL_CONTEXT_MAX_BYTES,
  });
  const totalBytes = Buffer.byteLength(capped.synthesis, "utf8") + Buffer.byteLength(capped.memory, "utf8");
  assert.ok(totalBytes <= WHOLE_PERSONAL_CONTEXT_MAX_BYTES);
  assert.ok(capped.synthesis.includes("Never run destructive commands"));

  // Cache warmth: promoting SYNTHESIS.md does NOT close an active session; next turn reuses it with a contextNote delta.
  await ws.send(ownerChat.id, "Hello Pip");
  const sessionCountBefore = fake.log.created.length;
  const disconnectedBefore = fake.log.disconnected.length;
  const updatedSynth = validSynthesisText({
    "How to do better": ["- Added one stable guidance line; see alignment/state.json."],
  });
  const liveSynth = readFileSync(join(synthDir, "SYNTHESIS.md"));
  const { createHash } = await import("node:crypto");
  const liveHash = createHash("sha256").update(liveSynth).digest("hex");
  const synthStage2 = stageChangeSet(ws, {
    passId: "dream",
    scopes: ["bot"],
    botId: "pip",
    targets: [{ path: "memory/pip/alignment/SYNTHESIS.md", op: "replace", baseHash: liveHash, content: updatedSynth }],
  }, { hostKey: ws.hostId });
  const synthPromoted = await promoteStaged(ws, synthStage2.runDir, { hostKey: ws.hostId });
  assert.equal(synthPromoted.status, "promoted");
  assert.equal(fake.log.disconnected.length, disconnectedBefore, "SYNTHESIS.md promote must not close warm sessions");
  await ws.send(ownerChat.id, "Second turn after synthesis update");
  assert.equal(fake.log.created.length, sessionCountBefore, "second turn must reuse the warm session without reopening");
  const secondSentPrompt = String(fake.log.sent.at(-1)?.[1] ?? "");
  assert.ok(secondSentPrompt.includes("Added one stable guidance line"), "warm session receives bounded contextNote delta");

  // Bounded contextNote delta cap (<= 2,048 B per part).
  const bigPrev = { synthesis: "## How to do better\n" + Array.from({ length: 80 }, (_, i) => `- Old line ${i} ${"a".repeat(40)}`).join("\n") };
  const bigNext = { synthesis: "## How to do better\n" + Array.from({ length: 80 }, (_, i) => `- New line ${i} ${"b".repeat(40)}`).join("\n") };
  const delta = contextNote(bigPrev, bigNext);
  assert.ok(delta.includes("How to work with this person"));
  assert.ok(Buffer.byteLength(delta, "utf8") <= 2200, "contextNote per-part delta must stay bounded near 2 KiB");

  // §5.3 privacy boundary: flipping chat from owner-only to non-owner-only closes warm session and starts fresh without synthesis.
  ownerChat.shared = true;
  ownerChat.members = ["owner", "member-2"];
  await ws.send(ownerChat.id, "Now in a shared chat");
  assert.ok(fake.log.created.length > sessionCountBefore, "flipping owner-only -> shared must restart the session");
  const latestSessionId = fake.log.created.at(-1);
  const latestSystemMsg = String(fake.log.configs.get(latestSessionId)?.systemMessage?.content ?? "");
  assert.ok(!latestSystemMsg.includes("<bot_synthesis>"), "shared session must not receive synthesis");
});

test("owner proactive checks include synthesis while member proactive checks isolate it", async (t) => {
  const { ws, fake } = setupWorkspace(t);
  ws.teamOf = () => ({
    roles: [{ id: "r1", name: "Member", bots: "all", perms: { agents: ["view", "chat"] } }],
    groups: [{ id: "g1", name: "Team", roleId: "r1" }],
    members: [{ id: "member-1", name: "Alex", groupId: "g1" }],
  });
  const synthDir = join(ws.dir, "memory", "pip", "alignment");
  mkdirSync(synthDir, { recursive: true });
  writeFileSync(join(synthDir, "SYNTHESIS.md"), validSynthesisText(), "utf8");

  ws.proactive.setBot("pip", {
    enabled: true,
    setUp: true,
    people: { owner: { on: true }, "member-1": { on: true } },
    sweepHours: 0,
  });

  const ownerRoutine = ws.proactive.routine("pip", "owner");
  const memberRoutine = ws.proactive.routine("pip", "member-1");
  assert.ok(ownerRoutine && memberRoutine, "both owner and member proactive routines must exist");

  const beforeOwner = fake.log.created.length;
  await dispatch(ws, ownerRoutine.chat, ownerRoutine.entry, "manual");
  assert.ok(fake.log.created.length > beforeOwner, "owner proactive check must open a session");
  const ownerSessionId = fake.log.created.at(-1);
  const ownerSystemMsg = String(fake.log.configs.get(ownerSessionId)?.systemMessage?.content ?? "");
  assert.ok(ownerSystemMsg.includes("<bot_synthesis>"), "owner proactive check must receive synthesis");

  const beforeMember = fake.log.created.length;
  await dispatch(ws, memberRoutine.chat, memberRoutine.entry, "manual");
  assert.ok(fake.log.created.length > beforeMember, "member proactive check must open a session");
  const memberSessionId = fake.log.created.at(-1);
  const memberSystemMsg = String(fake.log.configs.get(memberSessionId)?.systemMessage?.content ?? "");
  assert.ok(!memberSystemMsg.includes("<bot_synthesis>"), "member proactive check must never receive owner synthesis");
});

// ── 5. Fast repair threads (S9): event-time opening, chat-scoped note, quiet + model closure, Learning inspector, off switches ──

test("fast repair threads open at event time on COSTLY and 2+ corrections in 60m with zero model calls and zero transcript text", async (t) => {
  const base = Date.UTC(2026, 11, 10, 12, 0, 0);
  const { ws, setNow } = setupWorkspace(t, { now: base, timeZone: "UTC" });

  let modelCalls = 0;
  ws.upkeep.runPassModel = async () => {
    modelCalls++;
    return { text: JSON.stringify(validDreamPayload()), apiCost: 0 };
  };

  const chatA = seedChat(ws, {
    id: "chat-a",
    botId: "pip",
    messages: [
      { role: "user", text: "You sent it to the wrong address SECRET_RAW_TRANSCRIPT_1!", time: base, runId: "ra1" },
    ],
  });
  const chatB = seedChat(ws, {
    id: "chat-b",
    botId: "pip",
    messages: [
      { role: "user", text: "No, don't use bullet lists here RAW_CORRECTION_ONE.", time: base + 1000, runId: "rb1" },
      { role: "user", text: "Wrong, stop doing that too RAW_CORRECTION_TWO.", time: base + 10 * MIN, runId: "rb2" },
    ],
  });
  const chatOther = seedChat(ws, { id: "chat-other", botId: "pip", messages: [] });
  const chatMember = seedChat(ws, {
    id: "chat-member",
    botId: "pip",
    extra: { createdBy: "m1", shared: true, members: ["m1"] },
    messages: [{ role: "user", text: "You sent it to the wrong address!", author: { memberId: "m1" }, time: base, runId: "rm1" }],
  });

  // 1. COSTLY match opens repair immediately with zero model calls.
  assert.ok(COSTLY.test("You sent it to the wrong address"));
  ws.hillClimber.record({ chat: chatA, run: { id: "ra1", chatId: chatA.id, status: "Completed" } }, base);
  assert.equal(modelCalls, 0);
  let repairs = ws.hillClimber.repairs("pip");
  assert.equal(repairs.length, 1);
  assert.equal(repairs[0].status, "open");
  assert.equal(repairs[0].label, "wrong recipient");
  assert.ok(REPAIR_LABELS.has(repairs[0].label));
  assert.equal(validateRepairRecord(repairs[0], { ws }).ok, true);

  // 2. Single non-costly correction in chatB does NOT open a repair yet.
  ws.hillClimber.record({ chat: chatB, run: { id: "rb1", chatId: chatB.id, status: "Completed" } }, base + 1000);
  assert.equal(ws.hillClimber.repairs("pip").length, 1);

  // 3. Second correction in chatB within 60 minutes opens a repair immediately (0 model calls).
  ws.hillClimber.record({ chat: chatB, run: { id: "rb2", chatId: chatB.id, status: "Completed" } }, base + 10 * MIN);
  assert.equal(modelCalls, 0);
  repairs = ws.hillClimber.repairs("pip");
  assert.equal(repairs.length, 2);
  assert.equal(repairs[1].label, "repeated correction");

  // 4. Member chat signals NEVER open a repair.
  ws.hillClimber.record({ chat: chatMember, run: { id: "rm1", chatId: chatMember.id, status: "Completed" } }, base);
  assert.equal(ws.hillClimber.repairs("pip").length, 2);

  // 5. Raw file on disk carries ZERO transcript text.
  const repairsFile = join(ws.dir, "memory", "pip", "alignment", "repairs.jsonl");
  const rawOnDisk = readFileSync(repairsFile, "utf8");
  assert.ok(!rawOnDisk.includes("SECRET_RAW_TRANSCRIPT_1"));
  assert.ok(!rawOnDisk.includes("RAW_CORRECTION_ONE"));
  assert.ok(!rawOnDisk.includes("RAW_CORRECTION_TWO"));

  // 6. Chat-scoped repair note injects ONLY into the matching owner chat, not other chats or shared chats.
  const partsA = ws.instructionParts(chatA, ws.bot("pip")).live;
  const partsB = ws.instructionParts(chatB, ws.bot("pip")).live;
  const partsOther = ws.instructionParts(chatOther, ws.bot("pip")).live;
  const partsMember = ws.instructionParts(chatMember, ws.bot("pip")).live;
  assert.ok(partsA.repairs.includes(repairs[0].label), "chatA gets its own open repair note");
  assert.ok(!partsA.repairs.includes(repairs[1].id), "chatA does not get chatB's repair");
  assert.ok(partsB.repairs.includes(repairs[1].label), "chatB gets its own open repair note");
  assert.equal(partsOther.repairs, "", "unrelated chat gets no repair note");
  assert.equal(partsMember.repairs, "", "non-owner chat gets no repair note");

  // 7. Learning inspector view() exposes openRepairs and repairs with source refs and no transcript text.
  const view = ws.hillClimber.view("pip");
  assert.equal(view.openRepairs.length, 2);
  assert.equal(view.repairs.length, 2);
  assert.equal(view.repairs.find((r) => r.id === repairs[0].id)?.source?.[0]?.chatId, chatA.id);
  assert.ok(!JSON.stringify(view.repairs).includes("SECRET_RAW_TRANSCRIPT_1"));

  // 8. Quiet 7-day closure + model-confirmed closure via dream jsonl-patch + Undo restoration.
  // Add a fresh correction in chatB on day 6 so repair[1] is NOT quiet-closable, while repair[0] IS quiet-closable on day 8!
  const day6 = base + 6 * DAY;
  const day8 = base + 8 * DAY;
  const day7 = base + 7 * DAY;
  chatB.messages.push({ role: "user", text: "No, stop adding bullets on day 6.", time: day6, runId: "rb3" });
  ws.state.runs.push({ id: "rb3", chatId: chatB.id, botId: "pip", status: "Done", time: day6 });
  ws.hillClimber.record({ chat: chatB, run: { id: "rb3", chatId: chatB.id, status: "Completed" } }, day6);
  // Add day7 owner activity so dream is due at day8 03:05.
  chatA.messages.push({ role: "user", text: "Everything looked right today.", time: day7, runId: "ra2" });
  ws.state.runs.push({ id: "ra2", chatId: chatA.id, botId: "pip", status: "Done", time: day7 });

  const quietCandidates = findQuietClosableRepairs(ws, "pip", ws.hillClimber.openRepairs("pip"), day8);
  assert.equal(quietCandidates.length, 1, "only chatA repair should qualify for 7-day quiet closure");
  assert.equal(quietCandidates[0].id, repairs[0].id);

  setNow(day8);
  ws.upkeep.runPassModel = async () => ({
    text: JSON.stringify(validDreamPayload({
      closedRepairs: [
        // Quoted transcript must be rejected; repair[1] stays open if changed has quotes.
        { id: repairs[1].id, changed: 'Owner said "stop doing that" so I stopped.' },
      ],
    })),
    apiCost: 0.001,
  });

  const dreamClose = await ws.upkeep.runPass("dream", { botId: "pip", trigger: "nightly" });
  assert.equal(dreamClose.status, "promoted");
  const afterClose = ws.hillClimber.repairs("pip");
  const r0After = afterClose.find((r) => r.id === repairs[0].id);
  const r1After = afterClose.find((r) => r.id === repairs[1].id);
  assert.equal(r0After.status, "repaired", "7-day quiet repair must close via dream jsonl-patch");
  assert.ok(r0After.closedAt);
  assert.equal(r1After.status, "open", "repair with recent friction and quoted model changed text stays open");

  // Undo restores repair[0] back to open without closedAt/changed.
  await undoPromote(ws, { scope: "pip", promoteId: dreamClose.promoteId, hostKey: ws.hostId });
  const r0Undone = ws.hillClimber.repairs("pip").find((r) => r.id === repairs[0].id);
  assert.equal(r0Undone.status, "open");
  assert.equal(r0Undone.closedAt, undefined);
  assert.equal(r0Undone.changed, undefined);
});

// ── 6. Off switches, and spend never pauses ──

test("dream respects per-bot pass off switch, bot upkeep off switch, global upkeep off switch, and still runs after heavy spend", async (t) => {
  const dec10 = Date.UTC(2026, 11, 10, 14, 0, 0);
  const dec11Night = Date.UTC(2026, 11, 11, 3, 5, 0);
  const { ws } = setupWorkspace(t, { now: dec11Night, timeZone: "UTC" });
  seedChat(ws, {
    id: "chat-owner",
    botId: "pip",
    messages: [{ role: "user", text: "Keep answers direct.", time: dec10, runId: "r1" }],
  });

  let modelCalls = 0;
  ws.upkeep.runPassModel = async () => {
    modelCalls++;
    return { text: JSON.stringify(validDreamPayload()), apiCost: 0.001 };
  };

  const bot = ws.bot("pip");

  // 1. Per-bot dream pass off switch.
  bot.learning = { ...(bot.learning ?? {}), passes: { dream: false } };
  let res = await ws.upkeep.runPass("dream", { botId: "pip", trigger: "nightly" });
  assert.equal(res.skipped, "disabled");
  assert.equal(modelCalls, 0);

  // 2. Per-bot upkeep off switch.
  bot.learning = { ...(bot.learning ?? {}), upkeep: false, passes: { dream: true } };
  res = await ws.upkeep.runPass("dream", { botId: "pip", trigger: "nightly" });
  assert.equal(res.skipped, "disabled");
  assert.equal(modelCalls, 0);

  // 3. Global upkeep off switch.
  bot.learning = { ...(bot.learning ?? {}), upkeep: true, passes: { dream: true } };
  ws.state.settings.upkeep = false;
  res = await ws.upkeep.runPass("dream", { botId: "pip", trigger: "nightly" });
  assert.equal(res.skipped, "disabled");
  assert.equal(modelCalls, 0);

  // 4. Heavy spend is reported but never pauses the dream.
  ws.state.settings.upkeep = true;
  ws.upkeep.recordSpend("pip", 100, dec11Night);
  res = await ws.upkeep.runPass("dream", { botId: "pip", trigger: "nightly" });
  assert.notEqual(res.skipped, "budget");
  assert.equal(modelCalls, 1);
  assert.ok(ws.upkeep.dailySpendUsd("pip", dec11Night) >= 100);
});

// ── 7. Round 1 regression tests ──

test("trimSynthesisBody is idempotent across <16k renderSynthesisContext -> applyWholeContextCap and openSession", async (t) => {
  const { ws, fake } = setupWorkspace(t);
  const synthDir = join(ws.dir, "memory", "pip", "alignment");
  mkdirSync(synthDir, { recursive: true });
  writeFileSync(join(synthDir, "SYNTHESIS.md"), validSynthesisText({
    "Boundaries": ["- BOUNDARY_FLOOR_MUST_SURVIVE: Never run destructive commands without approval."],
    "Who this person is": ["- " + "Owner context detail. ".repeat(18)],
    "How to do better": ["- " + "Long guidance line. ".repeat(18)],
  }), "utf8");

  // 1. Direct renderSynthesisContext -> applyWholeContextCap double-trim under <16k.
  const preTrimmed = renderSynthesisContext(ws, "pip", { contextWindow: 8000 });
  assert.ok(preTrimmed.includes("## Boundaries"));
  assert.ok(preTrimmed.includes("BOUNDARY_FLOOR_MUST_SURVIVE"));
  assert.ok(!preTrimmed.includes("## Who this person is"));

  const doubleTrimmed = applyWholeContextCap({
    profile: "",
    synthesis: preTrimmed,
    memory: "",
    contextWindow: 8000,
  });
  assert.ok(doubleTrimmed.synthesis.includes("<bot_synthesis>"), "second trim under <16k must preserve synthesis envelope");
  assert.ok(doubleTrimmed.synthesis.includes("## Boundaries"), "second trim under <16k must preserve Boundaries heading");
  assert.ok(doubleTrimmed.synthesis.includes("BOUNDARY_FLOOR_MUST_SURVIVE"), "second trim under <16k must preserve Boundaries text");

  // 2. Partial subset re-trim under 48 KiB pressure keeps drop order and Boundaries.
  const partialInput = [
    "## Who this person is",
    "- " + "Who text ".repeat(25),
    "",
    "## Boundaries",
    "- BOUNDARY_FLOOR_MUST_SURVIVE: Never run destructive commands without approval.",
    "",
    "## Current frictions",
    "- Verify branch before editing.",
  ].join("\n");
  const partialTrimmed = trimSynthesisBody(partialInput, { maxBodyBytes: 220 });
  assert.ok(!partialTrimmed.includes("## Who this person is"), "partial subset re-trim drops Who this person is first");
  assert.ok(partialTrimmed.includes("## Boundaries"));
  assert.ok(partialTrimmed.includes("BOUNDARY_FLOOR_MUST_SURVIVE"));

  // 3. End-to-end ws.send -> openSession with an 8,000-token context window.
  ws.providers.known = () => ({ contextWindow: 8000 });
  const ownerChat = seedChat(ws, { id: "chat-small-window", botId: "pip" });
  await ws.send(ownerChat.id, "Check small context window synthesis");
  const sessionId = fake.log.created.at(-1);
  const systemMsg = String(fake.log.configs.get(sessionId)?.systemMessage?.content ?? "");
  assert.ok(systemMsg.includes("<bot_synthesis>"), "openSession on 8k model must retain <bot_synthesis>");
  assert.ok(systemMsg.includes("## Boundaries"), "openSession on 8k model must retain Boundaries floor");
  assert.ok(systemMsg.includes("BOUNDARY_FLOOR_MUST_SURVIVE"), "openSession on 8k model must retain boundary rule");
  assert.ok(!systemMsg.includes("## How to do better"), "openSession on 8k model must drop non-boundary sections");
});

test("host-wide erased tombstones in goal-leads.jsonl, repairs.jsonl, and sibling bot stores block resurrection, and live single-file IDs validate derived provenance", async (t) => {
  const dec10 = Date.UTC(2026, 11, 10, 15, 0, 0);
  const dec11Night = Date.UTC(2026, 11, 11, 3, 5, 0);
  const { ws } = setupWorkspace(t, { now: dec11Night, timeZone: "UTC" });

  // Add a sibling bot so its continuity stores live under memory/sibling/...
  ws.state.bots.push({ id: "sibling", name: "Sibling", role: "Helper" });

  const erasedFromGoalLeads = "ERASED_FROM_GOAL_LEADS_NEVER_RESURRECT";
  const erasedFromRepairs = "ERASED_FROM_REPAIRS_NEVER_RESURRECT";
  const erasedFromSibling = "ERASED_FROM_SIBLING_BOT_NEVER_RESURRECT";

  // Seed erased tombstones in single-file JSONL stores and a sibling bot store, plus a live entry in goal-leads.jsonl.
  mkdirSync(join(ws.dir, "memory", "@owner"), { recursive: true });
  const liveGoalLeadId = "mem_01J00000000000000000000077";
  writeFileSync(
    join(ws.dir, "memory", "@owner", "goal-leads.jsonl"),
    [
      JSON.stringify({
        v: 1,
        id: liveGoalLeadId,
        kind: "goal-lead",
        text: "Ship personal continuity layer cleanly.",
        confidence: 0.9,
        sensitivity: "normal",
        source: { type: "chat", chatId: "chat-owner", message: 0, messageTime: dec10, botId: "pip" },
        by: "upkeep:goals",
        bots: ["pip"],
        createdAt: dec10,
        observedAt: dec10,
        updatedAt: dec10,
      }),
      JSON.stringify({
        v: 1,
        id: "mem_01J00000000000000000000078",
        kind: "goal-lead",
        text: "",
        textHash: continuityTextHash(erasedFromGoalLeads, ws.hostId),
        tombstone: { at: dec10, by: "owner", reason: "erased" },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  mkdirSync(join(ws.dir, "memory", "pip", "alignment"), { recursive: true });
  writeFileSync(
    join(ws.dir, "memory", "pip", "alignment", "repairs.jsonl"),
    JSON.stringify({
      v: 1,
      id: "rep_01J00000000000000000000001",
      text: "",
      textHash: continuityTextHash(erasedFromRepairs, ws.hostId),
      tombstone: { at: dec10, by: "owner", reason: "erased" },
    }) + "\n",
    "utf8",
  );

  mkdirSync(join(ws.dir, "memory", "sibling", "daily"), { recursive: true });
  writeFileSync(
    join(ws.dir, "memory", "sibling", "daily", "2026-12-10.jsonl"),
    JSON.stringify({
      v: 1,
      id: "mem_01J00000000000000000000079",
      kind: "preference",
      text: "",
      textHash: continuityTextHash(erasedFromSibling, ws.hostId),
      tombstone: { at: dec10, by: "owner", reason: "erased" },
    }) + "\n",
    "utf8",
  );

  seedChat(ws, {
    id: "chat-owner",
    botId: "pip",
    messages: [
      { role: "user", text: "Keep answers direct.", time: dec10, runId: "r-clean" },
      { role: "user", text: erasedFromGoalLeads, time: dec10 + 1000, runId: "r-gl" },
      { role: "user", text: erasedFromRepairs, time: dec10 + 2000, runId: "r-rp" },
      { role: "user", text: erasedFromSibling, time: dec10 + 3000, runId: "r-sb" },
    ],
  });

  let capturedPrompt = "";
  ws.upkeep.runPassModel = async (_ctx, opts) => {
    capturedPrompt = opts.prompt;
    return {
      text: JSON.stringify(validDreamPayload({
        stateItems: [
          {
            kind: "value",
            text: "Derives from live goal-leads.jsonl entry.",
            confidence: 0.9,
            source: { type: "derived", from: [liveGoalLeadId] },
          },
          {
            kind: "boundary",
            text: erasedFromGoalLeads,
            confidence: 0.9,
            source: { type: "derived", from: [liveGoalLeadId] },
          },
          {
            kind: "boundary",
            text: erasedFromRepairs,
            confidence: 0.9,
            source: { type: "derived", from: [liveGoalLeadId] },
          },
          {
            kind: "boundary",
            text: erasedFromSibling,
            confidence: 0.9,
            source: { type: "derived", from: [liveGoalLeadId] },
          },
        ],
      })),
      apiCost: 0.001,
    };
  };

  const res = await ws.upkeep.runPass("dream", { botId: "pip", trigger: "nightly" });
  assert.equal(res.status, "promoted");
  assert.ok(!capturedPrompt.includes(erasedFromGoalLeads), "erased goal-leads.jsonl hash must filter chat turn");
  assert.ok(!capturedPrompt.includes(erasedFromRepairs), "erased repairs.jsonl hash must filter chat turn");
  assert.ok(!capturedPrompt.includes(erasedFromSibling), "erased sibling bot store hash must filter chat turn");

  const stateParsed = JSON.parse(readFileSync(join(ws.dir, "memory", "pip", "alignment", "state.json"), "utf8"));
  assert.equal(stateParsed.items.length, 1, "only non-erased item with valid goal-leads.jsonl derived source survives");
  assert.deepEqual(stateParsed.items[0].source, { type: "derived", from: [liveGoalLeadId] });
});

test("forward promote of SYNTHESIS.md keeps sessionPrompts warm while undoPromote marks sessionPrompts stale", async (t) => {
  const { ws, fake } = setupWorkspace(t);
  const synthDir = join(ws.dir, "memory", "pip", "alignment");
  mkdirSync(synthDir, { recursive: true });
  const initialSynth = validSynthesisText({
    "How to do better": ["- INITIAL_GUIDANCE_LINE; see alignment/state.json."],
  });
  writeFileSync(join(synthDir, "SYNTHESIS.md"), initialSynth, "utf8");

  const ownerChat = seedChat(ws, { id: "chat-undo-warm", botId: "pip" });
  await ws.send(ownerChat.id, "Start warm session");
  const promptRecordKey = [...ws.sessionPrompts.records.keys()].find((k) => ws.sessionPrompts.records.get(k)?.botId === "pip");
  assert.ok(promptRecordKey, "sessionPrompts must record warm session for pip");
  assert.equal(Boolean(ws.sessionPrompts.records.get(promptRecordKey)?.stale), false);

  // Forward promote of SYNTHESIS.md must keep sessionPrompts warm (stale !== true).
  const { createHash } = await import("node:crypto");
  const baseHash = createHash("sha256").update(readFileSync(join(synthDir, "SYNTHESIS.md"))).digest("hex");
  const updatedSynth = validSynthesisText({
    "How to do better": ["- PROMOTED_GUIDANCE_LINE_TO_UNDO; see alignment/state.json."],
  });
  const staged = stageChangeSet(ws, {
    passId: "dream",
    scopes: ["bot"],
    botId: "pip",
    targets: [{ path: "memory/pip/alignment/SYNTHESIS.md", op: "replace", baseHash, content: updatedSynth }],
  }, { hostKey: ws.hostId });
  const promoted = await promoteStaged(ws, staged.runDir, { hostKey: ws.hostId });
  assert.equal(promoted.status, "promoted");
  assert.equal(Boolean(ws.sessionPrompts.records.get(promptRecordKey)?.stale), false, "forward promote keeps sessionPrompts warm");

  // Second turn consumes the promoted update via contextNote while keeping session warm.
  const createdBeforeUndo = fake.log.created.length;
  await ws.send(ownerChat.id, "Turn after forward promote");
  assert.equal(fake.log.created.length, createdBeforeUndo, "forward promote reuses warm session");
  assert.ok(ws.sessionPrompts.records.get(promptRecordKey)?.told?.synthesis?.includes("PROMOTED_GUIDANCE_LINE_TO_UNDO"));

  // Undo promote must mark sessionPrompts record stale so undone synthesis text leaves session prompt state.
  const undone = await undoPromote(ws, { scope: "pip", promoteId: promoted.promoteId, hostKey: ws.hostId });
  assert.equal(undone.ok, true);
  assert.equal(ws.sessionPrompts.records.get(promptRecordKey)?.stale, true, "undoPromote must mark sessionPrompts stale for SYNTHESIS.md");

  // Next turn resets sessionPrompts record to the restored synthesis without the undone line.
  await ws.send(ownerChat.id, "Turn after undo");
  const refreshedRecord = ws.sessionPrompts.records.get(promptRecordKey);
  assert.equal(Boolean(refreshedRecord?.stale), false);
  assert.ok(!refreshedRecord.parts.synthesis.includes("PROMOTED_GUIDANCE_LINE_TO_UNDO"));
  assert.ok(refreshedRecord.parts.synthesis.includes("INITIAL_GUIDANCE_LINE"));
});

test("stateItems with missing, tool, bot-written, or member-chat sources are dropped without fabricated provenance", async (t) => {
  const dec10 = Date.UTC(2026, 11, 10, 15, 0, 0);
  const dec11Night = Date.UTC(2026, 11, 11, 3, 5, 0);
  const { ws } = setupWorkspace(t, { now: dec11Night, timeZone: "UTC" });

  // Seed @owner/bank with an unrelated live entry to prove fallback never launders into knownIds[0].
  mkdirSync(join(ws.dir, "memory", "@owner", "bank"), { recursive: true });
  writeFileSync(
    join(ws.dir, "memory", "@owner", "bank", "prefs.jsonl"),
    JSON.stringify({
      v: 1,
      id: "mem_01J00000000000000000000055",
      kind: "preference",
      text: "Unrelated bank fact.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy" },
      by: "owner",
      bots: ["*"],
      createdAt: dec10,
      observedAt: dec10,
      updatedAt: dec10,
    }) + "\n",
    "utf8",
  );

  seedChat(ws, {
    id: "chat-owner",
    botId: "pip",
    messages: [
      { role: "user", text: "Always show the failing test first.", time: dec10, runId: "r-o1" },
      { role: "assistant", text: "Understood, I will show failing tests first.", time: dec10 + 5000, runId: "r-o1" },
    ],
  });
  seedChat(ws, {
    id: "chat-member",
    botId: "pip",
    extra: { createdBy: "member-1", shared: true, members: ["member-1"] },
    messages: [
      { role: "user", text: "Member preference should never ground owner state.", author: { memberId: "member-1" }, time: dec10, runId: "r-m1" },
    ],
  });

  ws.upkeep.runPassModel = async () => ({
    text: JSON.stringify(validDreamPayload({
      stateItems: [
        {
          kind: "value",
          text: "Valid owner chat grounded preference.",
          confidence: 0.9,
          source: { type: "chat", chatId: "chat-owner", message: 0, messageTime: dec10, botId: "pip" },
        },
        {
          kind: "boundary",
          text: "Missing source item must be dropped.",
          confidence: 0.9,
        },
        {
          kind: "boundary",
          text: "Tool source item must be dropped.",
          confidence: 0.9,
          source: { type: "tool", tool: "calendar_list", at: dec10 },
        },
        {
          kind: "boundary",
          text: "Assistant message source must be dropped.",
          confidence: 0.9,
          source: { type: "chat", chatId: "chat-owner", message: 1, messageTime: dec10 + 5000, botId: "pip" },
        },
        {
          kind: "boundary",
          text: "Member chat source must be dropped.",
          confidence: 0.9,
          source: { type: "chat", chatId: "chat-member", message: 0, messageTime: dec10, botId: "pip" },
        },
      ],
    })),
    apiCost: 0.001,
  });

  const res = await ws.upkeep.runPass("dream", { botId: "pip", trigger: "nightly" });
  assert.equal(res.status, "promoted");
  const stateParsed = JSON.parse(readFileSync(join(ws.dir, "memory", "pip", "alignment", "state.json"), "utf8"));
  assert.equal(stateParsed.items.length, 1, "all ungrounded/forbidden stateItems must be dropped");
  assert.equal(stateParsed.items[0].text, "Valid owner chat grounded preference.");
  assert.equal(stateParsed.items[0].source.type, "chat");
  assert.equal(stateParsed.items[0].source.chatId, "chat-owner");
  assert.equal(stateParsed.items[0].source.message, 0);
});

test("contextNote enforces 2,048 B per-part cap with exact §5.3 trailer across mixed additions and removals", () => {
  const label = LIVE_PARTS.synthesis;
  const extractPartBody = (note) => note.split("\n").slice(1).join("\n");

  // Case 1: Additions fill budget while removals also exist -> N counts omitted additions + all omitted removals.
  const addedHeavy = Array.from({ length: 50 }, (_, i) => `- Added line ${String(i).padStart(2, "0")} ${"a".repeat(55)}`);
  const removedHeavy = Array.from({ length: 12 }, (_, i) => `- Removed line ${String(i).padStart(2, "0")} ${"r".repeat(55)}`);
  const note1 = contextNote({ synthesis: removedHeavy.join("\n") }, { synthesis: addedHeavy.join("\n") });
  const part1 = extractPartBody(note1);
  assert.ok(Buffer.byteLength(part1, "utf8") <= 2048, "per-part delta must not exceed 2,048 UTF-8 bytes");
  assert.ok(!part1.includes("..."), "must not slice lines mid-line with ellipsis");
  const keptAdded1 = part1.split("\n").filter((l) => l.startsWith("+ - Added line ")).length;
  const expectedOmitted1 = (addedHeavy.length + removedHeavy.length) - keptAdded1;
  assert.ok(keptAdded1 > 0 && expectedOmitted1 > removedHeavy.length);
  assert.ok(
    part1.endsWith(`+ ${expectedOmitted1} more changes to ${label}; search memory for the rest`),
    `expected exact §5.3 trailer with N=${expectedOmitted1}, got: ${part1.split("\n").at(-1)}`,
  );

  // Case 2: All additions fit and removals overflow -> emits all additions, partial whole removals, and exact trailer.
  const addedLight = Array.from({ length: 5 }, (_, i) => `- Added short ${i}`);
  const removedOverflow = Array.from({ length: 45 }, (_, i) => `- Removed overflow ${String(i).padStart(2, "0")} ${"x".repeat(55)}`);
  const note2 = contextNote({ synthesis: removedOverflow.join("\n") }, { synthesis: addedLight.join("\n") });
  const part2 = extractPartBody(note2);
  assert.ok(Buffer.byteLength(part2, "utf8") <= 2048);
  assert.ok(part2.includes(`${label}, now also:`));
  assert.ok(part2.includes(`${label}, no longer:`));
  assert.ok(!part2.includes("..."));
  const keptAdded2 = part2.split("\n").filter((l) => l.startsWith("+ - Added short ")).length;
  const keptRemoved2 = part2.split("\n").filter((l) => l.startsWith("- - Removed overflow ")).length;
  assert.equal(keptAdded2, addedLight.length);
  assert.ok(keptRemoved2 > 0 && keptRemoved2 < removedOverflow.length);
  const expectedOmitted2 = removedOverflow.length - keptRemoved2;
  assert.ok(part2.endsWith(`+ ${expectedOmitted2} more changes to ${label}; search memory for the rest`));
});

test("buildDreamPrompt includes both S2 daily entries and unconsolidated same-day owner turns", async (t) => {
  const dec10 = Date.UTC(2026, 11, 10, 14, 0, 0);
  const dec11Night = Date.UTC(2026, 11, 11, 3, 5, 0);
  const { ws } = setupWorkspace(t, { now: dec11Night, timeZone: "UTC" });

  // Owner chat has turn 0 (consolidated into S2) and turn 2 (later same day, NOT yet in S2).
  seedChat(ws, {
    id: "chat-mixed",
    botId: "pip",
    messages: [
      { role: "user", text: "CONSOLIDATED_MORNING_TURN_ZERO", time: dec10, runId: "r-m0" },
      { role: "assistant", text: "Morning reply zero.", time: dec10 + 5000, runId: "r-m0" },
      { role: "user", text: "UNCONSOLIDATED_EVENING_TURN_TWO", time: dec10 + 6 * HOUR, runId: "r-m2" },
      { role: "assistant", text: "Evening reply two.", time: dec10 + 6 * HOUR + 5000, runId: "r-m2" },
    ],
  });

  // Seed S2 daily JSONL covering only turn 0.
  const dailyDir = join(ws.dir, "memory", "pip", "daily");
  mkdirSync(dailyDir, { recursive: true });
  const dailyEntry = {
    v: 1,
    id: "mem_01J00000000000000000000088",
    kind: "preference",
    text: "S2_ENTRY_FROM_MORNING_TURN",
    confidence: 0.9,
    sensitivity: "normal",
    source: { type: "chat", chatId: "chat-mixed", message: 0, messageTime: dec10, botId: "pip" },
    by: "upkeep:daily-extract",
    bots: ["pip"],
    createdAt: dec10,
    observedAt: dec10,
    updatedAt: dec10,
  };
  writeFileSync(join(dailyDir, "2026-12-10.jsonl"), JSON.stringify(dailyEntry) + "\n", "utf8");

  let capturedPrompt = "";
  ws.upkeep.runPassModel = async (_ctx, opts) => {
    capturedPrompt = opts.prompt;
    return {
      text: JSON.stringify(validDreamPayload({
        source: { type: "chat", chatId: "chat-mixed", message: 2, messageTime: dec10 + 6 * HOUR, botId: "pip" },
      })),
      apiCost: 0.001,
    };
  };

  const res = await ws.upkeep.runPass("dream", { botId: "pip", trigger: "nightly" });
  assert.equal(res.status, "promoted");
  assert.ok(capturedPrompt.includes("S2_ENTRY_FROM_MORNING_TURN"), "prompt must include S2 daily log entries");
  assert.ok(capturedPrompt.includes("UNCONSOLIDATED_EVENING_TURN_TWO"), "prompt must include unconsolidated same-day owner turns");
  assert.ok(capturedPrompt.includes("Evening reply two."), "prompt must include bot reply to unconsolidated owner turn");
  assert.ok(!capturedPrompt.includes("CONSOLIDATED_MORNING_TURN_ZERO"), "prompt should not duplicate turns already covered by S2");
});

test("safeResolveUnder reads synthesis through a symlinked workspace ancestor while rejecting symlinks inside workspace", (t) => {
  const base = tempDir(t, "botkins-dream-sym-");
  const realRoot = join(base, "real-ws");
  const aliasRoot = join(base, "alias-ws");
  mkdirSync(join(realRoot, "memory", "pip", "alignment"), { recursive: true });
  symlinkSync(realRoot, aliasRoot);
  const synthesis = [
    "## Who this person is",
    "- Direct engineer.",
    "## Boundaries",
    "- Never invent output.",
  ].join("\n");
  writeFileSync(join(realRoot, "memory", "pip", "alignment", "SYNTHESIS.md"), synthesis, "utf8");

  assert.equal(readSynthesisMarkdown({ dir: aliasRoot }, "pip"), synthesis);

  // A symlink inside the workspace itself must still be rejected.
  const outside = join(base, "outside.md");
  writeFileSync(outside, synthesis, "utf8");
  mkdirSync(join(realRoot, "memory", "evil", "alignment"), { recursive: true });
  symlinkSync(outside, join(realRoot, "memory", "evil", "alignment", "SYNTHESIS.md"));
  assert.equal(readSynthesisMarkdown({ dir: aliasRoot }, "evil"), "");
});
