// Continuity 10 acceptance tests:
// - Legacy flat goal migration (no disk folder required until written)
// - 1-level subgoals (depth limit, self-ref, cross-space rejection, cascading delete)
// - S11 goal backing folders (<data>/goals/<id>/), caps, brief rotation, symlink checks
// - Progress logging round-trip (§4 provenance Entry, gol_<ULID>, secret scrubbing, continuityGuard)
// - Nightly goal-study upkeep pass, weekly letter cap, forbidSensitive, S20 path alignment, atomic undo
// - Goal Briefing Letter A2UI card, zero-LLM persisted read state, opt-in notifications (desktop + push)
// - S20 inferred goal leads (caps, 90-day retention, context gating, offer-once, convert/dismiss, owner-only isolation)
// - node-convert bundle v2 goal migration with chunked binary blob streaming (SHA-256) and snapshot/undo
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { continuityTextHash } from "../desktop/continuity-guard.mjs";
import { remoteArgs } from "../desktop/link/methods.mjs";
import { findHostInValue, rescopeResult, scopeId } from "../desktop/unified-hosts.mjs";
import {
  assertGoalFilesWithinCap,
  BRIEF_MAX_BYTES,
  BRIEF_MAX_LIVE,
  FILES_MAX_BYTES,
  GOAL_MD_MAX_BYTES,
  LEADS_MAX_BYTES,
  LEADS_MAX_ENTRIES,
  LEADS_RESOLVED_RETENTION_MS,
  NOTES_MAX_BYTES,
  PROGRESS_MAX_BYTES,
  PROGRESS_MAX_ENTRIES,
  STUDY_MAX_BYTES,
  WEEKLY_BRIEF_CAP_MS,
  appendGoalProgress,
  canWriteWeeklyBrief,
  goalBriefsArchiveDir,
  goalBriefsDir,
  goalDirPath,
  goalFilesDir,
  goalFolderExists,
  goalLeadsPath,
  goalMdPath,
  goalNotesDir,
  goalProgressPath,
  goalStudyPath,
  isGoalLetterRead,
  listGoalBriefs,
  markGoalLeadOffered,
  pruneGoalLeads,
  readGoalLeads,
  readGoalMd,
  readGoalProgress,
  readGoalStudy,
  readGoalWorkspace,
  resolveGoalLead,
  upsertGoalLead,
  writeGoalBrief,
  writeGoalLeads,
  writeGoalMd,
  writeGoalNote,
  writeGoalStudy,
} from "../desktop/goal-workspaces.mjs";
import { buildGoalStudyReadTools, createGoalStudyPass } from "../desktop/goal-study.mjs";
import { Upkeep } from "../desktop/upkeep.mjs";
import { promoteStaged, stageChangeSet, undoPromote } from "../desktop/upkeep-staging.mjs";
import { findChatSurface, handleChatA2uiAction } from "../desktop/a2ui-host.mjs";
import { decide as decideNotification } from "../desktop/notify.mjs";
import { Push, DEFAULT_PREFS as DEFAULT_PUSH_PREFS } from "../desktop/link/push.mjs";
import {
  CHUNK_BYTES,
  CONVERT_SCHEMA_VERSION,
  exportBotBundle,
  runConversion,
  undoConversion,
} from "../desktop/node-convert.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function makeWorkspace(t, { nowFn } = {}) {
  const dir = join(tempDir(t), "data");
  const ws = new Workspace(dir, fakeClient().client, () => {});
  ws.hillClimber.schedule = () => {};
  ws.hillClimber.runRetro = async () => {};
  ws.upkeep.close();
  ws.upkeep = new Upkeep(ws, {
    noAutoTick: true,
    isOnBattery: () => false,
    quietDebounceMs: 20,
    quietMinSpacingMs: 0,
    ...(nowFn ? { now: nowFn } : {}),
  });
  ws.upkeep.registerPass(createGoalStudyPass(ws));
  t.after(() => {
    ws.upkeep.close();
    ws.nodeHost.close();
    ws.hostDispatch.close();
  });
  return { ws, dir };
}

function addOwnerChatActivity(ws, botId, text = "Making good headway on my running plan this week.", time = Date.now()) {
  let chat = ws.state.chats.find((c) => c.botId === botId && !c.memberId && !c.members?.length);
  if (!chat) {
    chat = {
      id: `chat-owner-${botId}`,
      botId,
      title: "Owner chat",
      time,
      createdBy: "owner",
      messages: [],
    };
    ws.state.chats.push(chat);
  }
  chat.messages.push(
    { role: "user", text, time },
    { role: "assistant", text: "Logged and ready for next steps.", time: time + 1000 },
  );
  chat.time = time + 1000;
  return chat;
}

function ownerGoalSpaceId(ws) {
  return ws.spaces.forCards("owner", "goal").id;
}

function addMemberAndSpace(ws, { id = "mem-alex", name = "Alex" } = {}) {
  const members = ws._testMembers ?? (ws._testMembers = []);
  const invites = ws._testInvites ?? (ws._testInvites = new Map());
  members.push({ id, name, role: "member", devices: [] });
  ws.teamOf = () => ({ members: [...members] });
  ws.peopleOf = (chatId) => ({ invited: invites.get(chatId) ?? [] });
  const space = ws.spaces.forCards(id, "goal");
  return { memberId: id, spaceId: space.id, inviteToChat: (chatId) => invites.set(chatId, [id]) };
}

function invokeBoardTool(ws, bot, chat, toolName, args) {
  const run = { id: `run-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, chatId: chat.id, botId: bot.id, status: "Working" };
  ws.state.runs.push(run);
  const task = { stopped: false, run };
  ws.active.set(chat.id, task);
  try {
    const tools = ws.board.tools(bot, chat, run, task);
    const found = tools.find((t) => t.name === toolName);
    if (!found) throw new Error(`Tool ${toolName} not available`);
    const raw = found.handler(args);
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  } finally {
    ws.active.delete(chat.id);
  }
}

function makeDirectPeers(targetWs, { intercept } = {}) {
  const peerInfo = {
    profileId: "owner-profile",
    serverId: "host-source",
    serverKey: "source-key",
    targetId: "host-target",
    targetKey: "target-key",
    name: "Source Host",
    targetName: "Target Host",
    verify: async () => {},
  };
  return {
    available: () => true,
    hosts: async () => [{ serverId: "host-target", name: "Target Host", pin: "pin-target" }],
    call: async (hostId, operation, payload, pin) => {
      if (intercept) {
        const custom = await intercept(hostId, operation, payload, pin);
        if (custom !== undefined) return custom;
      }
      if (operation === "capabilities") return targetWs.nodeHost.capabilities();
      return targetWs.nodeHost.receive(peerInfo, operation, payload);
    },
  };
}

// 1. Legacy flat goal migration
test("legacy flat board goals load unchanged without creating disk folders until written", (t) => {
  const { ws, dir } = makeWorkspace(t);
  const botId = ws.state.bots[0].id;
  const spaceId = ownerGoalSpaceId(ws);

  // Simulate a pre-Continuity-10 flat board item persisted directly in state.board.
  ws.state.board.push({
    id: "goal-legacy-1",
    kind: "goal",
    botId,
    spaceId,
    title: "Learn conversational Spanish",
    body: "Practice 15 minutes every morning.",
    links: [{ title: "Workbook", url: "https://example.test/spanish" }],
    category: "interests",
    status: "open",
    notToday: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  });
  ws.save();

  // Reload workspace from disk to prove migration is lossless.
  const reloaded = new Workspace(dir, fakeClient().client, () => {});
  t.after(() => {
    reloaded.upkeep.close();
    reloaded.nodeHost.close();
    reloaded.hostDispatch.close();
  });

  const goals = reloaded.board.list(botId, "goal", new Set([spaceId]));
  const legacy = goals.find((g) => g.id === "goal-legacy-1");
  assert.ok(legacy, "legacy flat goal should load");
  assert.equal(legacy.title, "Learn conversational Spanish");
  assert.equal(legacy.category, "interests");
  assert.equal(legacy.status, "open");
  assert.equal(legacy.parentGoalId, undefined);
  assert.equal(legacy.progress, undefined, "progress logs must not be stored inline on board items");
  const rawLegacy = reloaded.state.board.find((g) => g.id === "goal-legacy-1");
  assert.equal(rawLegacy.notToday, false);

  // Reading a legacy goal must not materialize a folder on disk.
  const detail = reloaded.board.readGoal("goal-legacy-1", "owner");
  assert.equal(detail.goal.id, "goal-legacy-1");
  assert.equal(detail.exists, false);
  assert.equal(goalFolderExists(dir, "goal-legacy-1"), false);
  assert.equal(existsSync(goalDirPath(dir, "goal-legacy-1")), false);

  // Writing GOAL.md creates the folder on demand.
  reloaded.board.updateGoalDoc("goal-legacy-1", "# Spanish Plan\nDaily speaking drills.", "owner");
  assert.equal(goalFolderExists(dir, "goal-legacy-1"), true);
  assert.equal(readGoalMd(dir, "goal-legacy-1").trim(), "# Spanish Plan\nDaily speaking drills.");
});

// 2. Subgoal 1-level depth limit, cross-space rejection, and cascading delete
test("subgoals enforce 1-level depth, same-space parent, and cascade delete folders and letter read state", (t) => {
  const { ws, dir } = makeWorkspace(t);
  const botId = ws.state.bots[0].id;
  const ownerSpace = ownerGoalSpaceId(ws);
  const { memberId, spaceId: memberSpace } = addMemberAndSpace(ws);

  const parent = ws.board.post(botId, {
    kind: "goal",
    title: "Run a half marathon",
    category: "health",
    linkedRoutineIds: ["routine-run-1"],
  }, ownerSpace, { person: "owner" });
  assert.deepEqual(parent.linkedRoutineIds, ["routine-run-1"]);

  // Level-1 subgoal succeeds.
  const sub = ws.board.post(botId, {
    kind: "goal",
    title: "Build weekly base to 20 miles",
    parentGoalId: parent.id,
  }, ownerSpace, { person: "owner" });
  assert.equal(sub.parentGoalId, parent.id);

  // Level-2 subgoal (under a subgoal) must fail clearly.
  assert.throws(
    () => ws.board.post(botId, {
      kind: "goal",
      title: "Buy new running socks",
      parentGoalId: sub.id,
    }, ownerSpace, { person: "owner" }),
    /one level|subgoal|nested/i,
  );

  // Self-reference on update must fail clearly.
  assert.throws(
    () => ws.board.update(botId, parent.id, { parentGoalId: parent.id }, { person: "owner" }),
    /itself|own parent|parent|subgoal/i,
  );

  // Missing parent must fail.
  assert.throws(
    () => ws.board.post(botId, {
      kind: "goal",
      title: "Orphan subgoal",
      parentGoalId: "goal-does-not-exist",
    }, ownerSpace, { person: "owner" }),
    /not found|parent/i,
  );

  // Cross-space parent must fail.
  assert.throws(
    () => ws.board.post(botId, {
      kind: "goal",
      title: "Cross-space subgoal",
      parentGoalId: parent.id,
    }, memberSpace, { person: memberId, isMember: true }),
    /same space|space|parent/i,
  );

  // Populate folders & letter read metadata on both parent and subgoal, then delete parent.
  writeGoalMd(dir, parent.id, "# Half Marathon");
  writeGoalBrief(dir, parent.id, { date: "2026-12-01", content: "# Briefing\n\nKeep steady mileage.\n\nNext step: Easy 4-mile run.", bypassWeeklyCap: true });
  ws.board.markGoalLetterRead(parent.id, "2026-12-01", true, "owner");

  writeGoalMd(dir, sub.id, "# Base Mileage");
  writeGoalBrief(dir, sub.id, { date: "2026-12-02", content: "# Sub Briefing\n\nGood cadence.\n\nNext step: Stride drills.", bypassWeeklyCap: true });
  ws.board.markGoalLetterRead(sub.id, "2026-12-02", true, "owner");

  assert.equal(existsSync(goalDirPath(dir, parent.id)), true);
  assert.equal(existsSync(goalDirPath(dir, sub.id)), true);
  assert.equal(isGoalLetterRead(dir, parent.id, "2026-12-01"), true);
  assert.equal(isGoalLetterRead(dir, sub.id, "2026-12-02"), true);

  // Deleting parent cascades to subgoal board item, both disk folders, and both read states.
  ws.board.act(parent.id, "delete", undefined, "owner");
  assert.equal(ws.state.board.find((i) => i.id === parent.id), undefined);
  assert.equal(ws.state.board.find((i) => i.id === sub.id), undefined);
  assert.equal(existsSync(goalDirPath(dir, parent.id)), false);
  assert.equal(existsSync(goalDirPath(dir, sub.id)), false);
  assert.equal(isGoalLetterRead(dir, parent.id, "2026-12-01"), false);
  assert.equal(isGoalLetterRead(dir, sub.id, "2026-12-02"), false);
});

// 3. S11 folder caps, brief rotation, and symlink refusal
test("S11 backing folder enforces byte/entry caps, 20-brief rotation to archive, and rejects symlinks", (t) => {
  const { ws, dir } = makeWorkspace(t);
  const botId = ws.state.bots[0].id;
  const ownerSpace = ownerGoalSpaceId(ws);
  const goal = ws.board.post(botId, { kind: "goal", title: "Ship home workshop" }, ownerSpace, { person: "owner" });

  // GOAL.md 16 KiB cap
  writeGoalMd(dir, goal.id, "a".repeat(GOAL_MD_MAX_BYTES));
  assert.throws(() => writeGoalMd(dir, goal.id, "a".repeat(GOAL_MD_MAX_BYTES + 1)), /exceeds|16384|16 KiB|size|cap|limit/i);

  // study.json 16 KiB cap
  assert.throws(
    () => writeGoalStudy(dir, goal.id, { standing: "x".repeat(STUDY_MAX_BYTES + 50) }),
    /exceeds|16384|16 KiB|size|cap|limit/i,
  );

  // notes/ 256 KiB cap
  writeGoalNote(dir, goal.id, "plan.md", "n".repeat(200_000));
  assert.throws(
    () => writeGoalNote(dir, goal.id, "overflow.md", "n".repeat(NOTES_MAX_BYTES - 190_000)),
    /exceeds|262144|256 KiB|notes|cap|limit/i,
  );

  // files/ 50 MiB cap check
  mkdirSync(goalFilesDir(dir, goal.id), { recursive: true });
  writeFileSync(join(goalFilesDir(dir, goal.id), "small.bin"), Buffer.alloc(1024, 1));
  assert.doesNotThrow(() => assertGoalFilesWithinCap(dir, goal.id, 1024));
  assert.throws(() => assertGoalFilesWithinCap(dir, goal.id, FILES_MAX_BYTES), /exceeds|50 MiB|files|cap|limit/i);

  // briefs/ 16 KiB cap and 20-live rotation into briefs/archive/
  assert.throws(
    () => writeGoalBrief(dir, goal.id, { date: "2026-01-01", content: "b".repeat(BRIEF_MAX_BYTES + 1), bypassWeeklyCap: true }),
    /exceeds|16384|16 KiB|size|cap|limit/i,
  );
  for (let i = 1; i <= BRIEF_MAX_LIVE + 3; i++) {
    const month = i <= 12 ? "01" : "02";
    const day = String(((i - 1) % 28) + 1).padStart(2, "0");
    const date = `2026-${month}-${day}`;
    writeGoalBrief(dir, goal.id, { date, content: `# Brief ${i}\n\nSteady progress.\n\nNext step: Step ${i}.`, bypassWeeklyCap: true });
  }
  const briefListing = listGoalBriefs(dir, goal.id, { includeContent: false });
  assert.equal(briefListing.liveCount, BRIEF_MAX_LIVE);
  assert.equal(briefListing.archivedCount, 3);
  const archiveFiles = readdirSync(goalBriefsArchiveDir(dir, goal.id)).filter((f) => f.endsWith(".md"));
  assert.equal(archiveFiles.length, 3);

  // progress.jsonl 500-entry cap (and 256 KiB cap)
  const capGoal = ws.board.post(botId, { kind: "goal", title: "Progress cap test" }, ownerSpace, { person: "owner" });
  const baseTime = 1_700_000_000_000;
  const capChat = addOwnerChatActivity(ws, botId, "Logging progress cap entries.", baseTime);
  const validSource = { type: "chat", chatId: capChat.id, message: 0, messageTime: baseTime, botId };
  for (let i = 0; i < PROGRESS_MAX_ENTRIES; i++) {
    appendGoalProgress(dir, capGoal.id, {
      text: `Step ${i}`,
      by: "bot",
      botId,
      source: validSource,
      now: baseTime + i,
      ws,
    });
  }
  assert.equal(readGoalProgress(dir, capGoal.id).total, PROGRESS_MAX_ENTRIES);
  assert.throws(
    () => appendGoalProgress(dir, capGoal.id, {
      text: "Entry 501 exceeds cap",
      by: "bot",
      botId,
      source: validSource,
      now: baseTime + 501,
      ws,
    }),
    /500|cap|limit|exceeds/i,
  );

  // progress.jsonl 256 KiB byte cap (independent of entry count)
  const byteGoal = ws.board.post(botId, { kind: "goal", title: "Byte cap test" }, ownerSpace, { person: "owner" });
  // Pre-seed progress.jsonl right below 256 KiB so the next entry overflows bytes well before 500 entries.
  mkdirSync(goalDirPath(dir, byteGoal.id), { recursive: true });
  const bigLine = JSON.stringify({
    v: 1,
    id: "gol_01TESTENTRY000000000000000",
    kind: "progress",
    text: "p".repeat(1200),
    confidence: 0.9,
    sensitivity: "normal",
    source: validSource,
    by: "bot",
    bots: [botId],
    createdAt: baseTime,
    observedAt: baseTime,
    updatedAt: baseTime,
  });
  const countToNearLimit = Math.floor((PROGRESS_MAX_BYTES - 100) / (Buffer.byteLength(bigLine) + 1));
  writeFileSync(goalProgressPath(dir, byteGoal.id), `${Array(countToNearLimit).fill(bigLine).join("\n")}\n`);
  assert.throws(
    () => appendGoalProgress(dir, byteGoal.id, {
      text: "x".repeat(1500),
      by: "bot",
      botId,
      source: validSource,
      now: baseTime + 1,
      ws,
    }),
    /256 KiB|byte|cap|limit|exceeds/i,
  );

  // Symlink escape inside goal workspace must be refused
  const escapeTarget = join(dir, "outside-secret.txt");
  writeFileSync(escapeTarget, "do-not-read");
  const symGoal = ws.board.post(botId, { kind: "goal", title: "Symlink test" }, ownerSpace, { person: "owner" });
  mkdirSync(goalNotesDir(dir, symGoal.id), { recursive: true });
  symlinkSync(escapeTarget, join(goalNotesDir(dir, symGoal.id), "escape.md"));
  assert.throws(() => writeGoalNote(dir, symGoal.id, "escape.md", "overwrite"), /symbolic link|symlink/i);
  symlinkSync(escapeTarget, goalMdPath(dir, symGoal.id));
  assert.throws(() => readGoalMd(dir, symGoal.id), /symbolic link|symlink/i);
});

// 4. Progress round-trip via goal_progress_add and goal_read
test("goal_progress_add and goal_read round-trip §4 provenance entries with secret scrubbing and board counters", (t) => {
  const { ws, dir } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const ownerSpace = ownerGoalSpaceId(ws);
  const chat = addOwnerChatActivity(ws, bot.id, "Finished the woodworking bench frame today.");
  const goal = ws.board.post(bot.id, { kind: "goal", title: "Build garage workbench" }, ownerSpace, { person: "owner" });

  const toolNames = new Set(ws.board.tools(bot, chat, { id: "run-1" }, { stopped: false }).map((x) => x.name));
  assert.ok(toolNames.has("goal_read"));
  assert.ok(toolNames.has("goal_progress_add"));
  assert.ok(toolNames.has("goal_subgoal_create"));
  assert.ok(toolNames.has("goal_letter_card"));
  assert.ok(toolNames.has("goal_lead_respond"));

  // Create a level-1 subgoal via the bot tool.
  const subRes = invokeBoardTool(ws, bot, chat, "goal_subgoal_create", {
    parentGoalId: goal.id,
    title: "Plane the oak benchtop",
  });
  assert.equal(subRes.parentGoalId, goal.id);

  // Log progress containing a fake API secret; verify secret is scrubbed cleanly and entry uses §4 provenance shape.
  const addRes = invokeBoardTool(ws, bot, chat, "goal_progress_add", {
    goalId: goal.id,
    text: "Glued frame legs; accidentally pasted sk-proj-0123456789abcdefghijklmnopqrstuvwxyz123456 here",
    confidence: 0.92,
    tags: ["frame"],
  });
  assert.equal(addRes.progressCount, 1);
  assert.ok(Number.isFinite(addRes.lastProgressAt));
  assert.match(addRes.entry.id, /^gol_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(addRes.entry.v, 1);
  assert.equal(addRes.entry.kind, "progress");
  assert.equal(addRes.entry.source.type, "chat");
  assert.equal(addRes.entry.source.chatId, chat.id);
  assert.equal(addRes.entry.text.includes("sk-proj-"), false, "secret token must be scrubbed");

  // Board record has only summary counters, never inline progress[].
  const boardItem = ws.state.board.find((i) => i.id === goal.id);
  assert.equal(boardItem.progressCount, 1);
  assert.equal(boardItem.lastProgressAt, addRes.lastProgressAt);
  assert.equal(boardItem.progress, undefined);

  // Add GOAL.md, note, and file so goal_read returns the complete workspace snapshot.
  writeGoalMd(dir, goal.id, "# Garage Workbench\n6ft oak top.");
  writeGoalNote(dir, goal.id, "lumber.md", "8/4 white oak boards");
  mkdirSync(goalFilesDir(dir, goal.id), { recursive: true });
  writeFileSync(join(goalFilesDir(dir, goal.id), "cutlist.bin"), Buffer.from("cutlist-data"));

  const readRes = invokeBoardTool(ws, bot, chat, "goal_read", { goalId: goal.id, includeBriefText: true });
  assert.equal(readRes.goal.id, goal.id);
  assert.equal(readRes.subgoals.length, 1);
  assert.equal(readRes.subgoals[0].id, subRes.id);
  assert.equal(readRes.goalMd.trim(), "# Garage Workbench\n6ft oak top.");
  assert.equal(readRes.progress.total, 1);
  assert.equal(readRes.progress.entries[0].id, addRes.entry.id);
  assert.equal(readRes.notes.files.some((n) => n.path === "lumber.md"), true);
  assert.equal(readRes.files.files.some((f) => f.path === "cutlist.bin"), true);
});

// 5. Nightly goal-study upkeep pass, weekly letter cap, forbidSensitive, and atomic undo
test("goal-study nightly pass updates study.json, enforces rolling 7-day letter cap, rejects sensitive letters, and supports atomic undo", async (t) => {
  let fakeNow = Date.UTC(2026, 11, 1, 9, 0, 0); // 2026-12-01 09:00 UTC
  const { ws, dir } = makeWorkspace(t, { nowFn: () => fakeNow });
  const bot = ws.state.bots[0];
  const ownerSpace = ownerGoalSpaceId(ws);

  const goal = ws.board.post(bot.id, {
    kind: "goal",
    title: "Finish vegetable garden raised beds",
    category: "interests",
  }, ownerSpace, { person: "owner" });

  // Verify pass registration metadata.
  const pass = ws.upkeep.listPasses().find((p) => p.id === "goal-study");
  assert.ok(pass, "goal-study pass must be registered on Upkeep");
  assert.deepEqual(pass.scopes, ["bot"]);
  assert.equal(pass.cadence, "nightly");
  assert.equal(pass.tools, "routine");

  // Without owner chat activity since lastRunAt, due() must return false.
  assert.equal(pass.due({ ws, botId: bot.id, lastRunAt: fakeNow }), false);

  // Add owner chat activity so pass is due.
  const chat = addOwnerChatActivity(ws, bot.id, "I want to learn woodworking joinery for our spring garden shed too.", fakeNow - 10_000);
  assert.equal(pass.due({ ws, botId: bot.id, lastRunAt: fakeNow - 60_000 }), true);

  // Track goal.letter events emitted on promote.
  const emittedLetters = [];
  ws.events.on("goal.letter", (ev) => emittedLetters.push(ev));

  // Stub runPassModel to return deterministic JSON with study state, briefing letter, and an inferred goal lead.
  let modelPayload = () => ({
    studies: [
      {
        goalId: goal.id,
        standing: "Cedar planks are ordered and site is leveled.",
        category: "interests",
        mastery: "building",
        mode: "active",
        nextStep: "Assemble the first two cedar corners this Saturday.",
        nextReviewDays: 5,
        rationale: "Getting beds built before winter freeze keeps spring planting easy.",
        letter: {
          headline: "Raised beds are ready for assembly",
          body: "You cleared the toughest prep work already by leveling the yard and getting cedar on the way.",
          nextStep: "Assemble the first two cedar corners this Saturday morning.",
        },
      },
    ],
    leads: [
      {
        title: "Build a cedar garden shed with hand-cut joinery",
        category: "interests",
        rationale: "Owner mentioned wanting to learn joinery for a spring garden shed.",
        evidenceRefs: [`chat:${chat.id}:0`],
        confidence: 0.86,
        whatWouldConfirm: 'Mentions "garden shed" or woodworking joinery plans.',
        whatWouldReject: 'Decides to "buy a prefab shed".',
        gentleNextMoment: "Next time backyard storage or spring woodworking comes up.",
      },
    ],
  });

  ws.upkeep.runPassModel = async () => ({
    text: "Study:\n" + JSON.stringify(modelPayload()) + "\nEnd of study.",
    apiCost: 0.002,
  });

  // First nightly run on 2026-12-01: should update study.json, write brief, emit goal.letter, and store S20 lead.
  const run1 = await ws.upkeep.runPass("goal-study", { botId: bot.id, window: "nightly:2026-12-01", force: true });
  assert.equal(run1.ok, true);
  assert.equal(run1.status, "promoted");

  const study1 = readGoalStudy(dir, goal.id);
  assert.equal(study1.standing, "Cedar planks are ordered and site is leveled.");
  assert.equal(study1.nextStep, "Assemble the first two cedar corners this Saturday.");

  const briefs1 = listGoalBriefs(dir, goal.id, { includeContent: true });
  assert.equal(briefs1.liveCount, 1);
  assert.equal(emittedLetters.length, 1);
  assert.equal(emittedLetters[0].goalId, goal.id);
  assert.equal(emittedLetters[0].title, goal.title);

  // S20 path check: leads must live at memory/<botId>/goal-leads.jsonl.
  assert.equal(existsSync(goalLeadsPath(dir, bot.id)), true);
  assert.equal(goalLeadsPath(dir, bot.id).endsWith(join("memory", bot.id, "goal-leads.jsonl")), true);
  const leads1 = readGoalLeads(dir, bot.id, { includeResolved: false, now: fakeNow });
  assert.equal(leads1.length, 1);
  assert.equal(leads1[0].kind, "goal-lead");
  assert.match(leads1[0].id, /^gol_/);

  // Rolling 7-day weekly cap check: 3 days later (2026-12-04), study.json updates, but NO second letter is written.
  fakeNow += 3 * DAY_MS;
  addOwnerChatActivity(ws, bot.id, "Bought screws for the raised beds.", fakeNow - 5_000);
  const capMidWeek = canWriteWeeklyBrief(dir, goal.id, fakeNow);
  assert.equal(capMidWeek.allowed, false);

  modelPayload = () => ({
    studies: [
      {
        goalId: goal.id,
        standing: "Hardware arrived and corners are cut.",
        nextStep: "Bolt the north bed together.",
        nextReviewDays: 4,
        letter: {
          headline: "Too soon for another weekly letter",
          body: "Should be suppressed by the 7-day cap.",
          nextStep: "Bolt the north bed together.",
        },
      },
    ],
    leads: [],
  });
  const run2 = await ws.upkeep.runPass("goal-study", { botId: bot.id, window: "nightly:2026-12-04", force: true });
  assert.equal(run2.ok, true);
  assert.equal(run2.status, "promoted");
  assert.equal(readGoalStudy(dir, goal.id).standing, "Hardware arrived and corners are cut.");
  assert.equal(listGoalBriefs(dir, goal.id, { includeContent: false }).liveCount, 1, "weekly cap must prevent a second letter within 7 days");
  assert.equal(emittedLetters.length, 1);

  // 8 days after the first letter (5 more days -> 2026-12-09): weekly cap allows a new letter!
  fakeNow += 5 * DAY_MS;
  addOwnerChatActivity(ws, bot.id, "First bed is built!", fakeNow - 5_000);
  assert.equal(canWriteWeeklyBrief(dir, goal.id, fakeNow).allowed, true);
  modelPayload = () => ({
    studies: [
      {
        goalId: goal.id,
        standing: "First raised bed is built and filled.",
        nextStep: "Build the second bed and lay weed cloth.",
        nextReviewDays: 7,
        letter: {
          headline: "First raised bed is standing",
          body: "Getting the first bed built makes the rest of the layout concrete and fast.",
          nextStep: "Cut planks for the second bed this weekend.",
        },
      },
    ],
    leads: [],
  });
  const run3 = await ws.upkeep.runPass("goal-study", { botId: bot.id, window: "nightly:2026-12-09", force: true });
  assert.equal(run3.ok, true);
  assert.equal(listGoalBriefs(dir, goal.id, { includeContent: false }).liveCount, 2);
  assert.equal(emittedLetters.length, 2);

  // S11-brief staging must enforce forbidSensitive: true (medical/legal/financial sensitive content rejected).
  const sensitiveStage = stageChangeSet(
    ws,
    {
      passId: "goal-study",
      scopes: ["bot"],
      botId: bot.id,
      window: "nightly:sensitive-test",
      summary: "Attempt sensitive letter",
      targets: [
        {
          scope: "goals",
          path: `goals/${goal.id}/briefs/2026-12-20.md`,
          op: "replace",
          created: true,
          baseHash: null,
          content: "# Briefing\n\nFollow up on your prescription dosage and bipolar diagnosis with the clinic.\n\nNext step: Call pharmacy.\n",
        },
      ],
    },
  );
  const sensitivePromote = await promoteStaged(ws, sensitiveStage.runDir, { now: fakeNow + 10 * DAY_MS });
  assert.equal(sensitivePromote.ok, false, "S11-brief must reject sensitive content via forbidSensitive");

  // Atomic workspaceOps board-goal-progress + undoPromote exact inverse restore.
  const prevBoard = ws.state.board.find((i) => i.id === goal.id);
  const prevCount = prevBoard.progressCount;
  const prevLast = prevBoard.lastProgressAt;
  const opStage = stageChangeSet(
    ws,
    {
      passId: "goal-study",
      scopes: ["bot"],
      botId: bot.id,
      window: "nightly:op-undo-test",
      summary: "Update study + board progress counters",
      targets: [
        {
          scope: "goals",
          path: `goals/${goal.id}/study.json`,
          op: "replace",
          created: false,
          baseHash: sha256Hex(readFileSync(goalStudyPath(dir, goal.id))),
          content: JSON.stringify({ ...readGoalStudy(dir, goal.id), standing: "Before undo state" }, null, 2) + "\n",
        },
      ],
      workspaceOps: [
        {
          kind: "board-goal-progress",
          id: goal.id,
          expectedUpdatedAt: prevBoard.updatedAt ?? prevBoard.createdAt ?? 0,
          patch: {
            progressCount: 7,
            lastProgressAt: fakeNow + 5000,
          },
        },
      ],
    },
  );
  const opPromote = await promoteStaged(ws, opStage.runDir, { now: fakeNow + 5000 });
  assert.equal(opPromote.ok, true);
  assert.equal(ws.state.board.find((i) => i.id === goal.id).progressCount, 7);
  assert.equal(ws.state.board.find((i) => i.id === goal.id).lastProgressAt, fakeNow + 5000);
  assert.equal(readGoalStudy(dir, goal.id).standing, "Before undo state");

  // Undo restores BOTH study.json AND exact prior board progressCount/lastProgressAt.
  const undoRes = await undoPromote(ws, { scope: bot.id, promoteId: opPromote.promoteId, now: fakeNow + 6000 });
  assert.equal(undoRes.ok, true);
  assert.equal(ws.state.board.find((i) => i.id === goal.id).progressCount, prevCount);
  assert.equal(ws.state.board.find((i) => i.id === goal.id).lastProgressAt, prevLast);
  assert.equal(readGoalStudy(dir, goal.id).standing, "Hardware arrived and corners are cut.");
});

// 6. Goal Briefing Letter A2UI card, persisted read state, and opt-in notifications
test("Goal Briefing Letter renders as A2UI card with zero-LLM persisted read state and opt-in desktop/push notifications", (t) => {
  const { ws, dir } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const ownerSpace = ownerGoalSpaceId(ws);
  const chat = addOwnerChatActivity(ws, bot.id, "Show me my latest goal letter.");
  const goal = ws.board.post(bot.id, { kind: "goal", title: "Publish indie puzzle game" }, ownerSpace, { person: "owner" });
  writeGoalBrief(dir, goal.id, {
    date: "2026-12-08",
    content: "# Level editor milestone\n\nYour level export pipeline is clean and tested.\n\nNext step: Playtest levels 1 through 5 with a friend.",
    bypassWeeklyCap: true,
  });

  const cardRes = invokeBoardTool(ws, bot, chat, "goal_letter_card", { goalId: goal.id });
  assert.equal(cardRes.rendered, true);
  assert.equal(cardRes.read, false);
  assert.ok(cardRes.surfaceId);

  // Trigger zero-LLM A2UI action to mark the letter read.
  const runsBefore = ws.state.runs.length;
  const actionRes = handleChatA2uiAction(
    ws,
    chat.id,
    {
      surfaceId: cardRes.surfaceId,
      sourceComponentId: "btn-read",
      name: "goal_letter_mark_read",
      context: { goalId: goal.id, date: "2026-12-08", read: true },
    },
    "owner",
  );
  assert.equal(actionRes.route, "goal_letter");
  assert.equal(actionRes.read, true);
  assert.equal(ws.state.runs.length, runsBefore, "marking a letter read must not start an LLM turn");
  assert.equal(isGoalLetterRead(dir, goal.id, "2026-12-08"), true);

  // Persisted across workspace reload.
  const reloaded = new Workspace(dir, fakeClient().client, () => {});
  t.after(() => {
    reloaded.upkeep.close();
    reloaded.nodeHost.close();
    reloaded.hostDispatch.close();
  });
  assert.equal(reloaded.board.readGoalBrief(goal.id, "2026-12-08", "owner").read, true);

  // Desktop notification gating: off by default, fires only when settings.notifications.goalLetters === true.
  const event = {
    type: "goal.letter",
    goalId: goal.id,
    title: goal.title,
    date: "2026-12-08",
    headline: "Level editor milestone",
    preview: "Playtest levels 1 through 5 with a friend.",
    nextStep: "Playtest levels 1 through 5 with a friend.",
    botId: bot.id,
    bot,
  };
  assert.equal(
    decideNotification(event, { settings: { notifications: { enabled: true } }, focused: false }),
    null,
    "desktop goal letter notifications must be off by default",
  );
  const allowedDesktop = decideNotification(event, {
    settings: { notifications: { enabled: true, goalLetters: true } },
    focused: false,
  });
  assert.ok(allowedDesktop, "desktop notification should fire when goalLetters is explicitly enabled");
  assert.match(allowedDesktop.title, /Publish indie puzzle game/);

  // Mobile push notification gating: DEFAULT_PUSH_PREFS.goalLetters is false, fires only for opted-in owner devices.
  assert.equal(DEFAULT_PUSH_PREFS.goalLetters, false);
  const sentAlerts = [];
  const devices = [
    { id: "dev-owner-default", memberId: null },
    { id: "dev-owner-optin", memberId: null },
    { id: "dev-member-optin", memberId: "mem-1" },
  ];
  const pushRecords = {
    "dev-owner-default": { token: "tok-1", prefs: { ...DEFAULT_PUSH_PREFS } },
    "dev-owner-optin": { token: "tok-2", prefs: { ...DEFAULT_PUSH_PREFS, goalLetters: true } },
    "dev-member-optin": { token: "tok-3", prefs: { ...DEFAULT_PUSH_PREFS, goalLetters: true } },
  };
  const fakeStore = {
    name: "Owner Mac",
    data: { devices },
    push: (id) => pushRecords[id],
    setPush: () => {},
  };
  const push = new Push({
    store: fakeStore,
    deviceKey: () => null,
    relayUrl: () => "https://relay.invalid",
    snapshot: () => ws.state,
  });
  push.alert = (deviceId, _rec, content) => ({ deviceId, content });
  push.send = async (items) => {
    sentAlerts.push(...items);
    return items.map(() => ({ status: 200 }));
  };

  const delivered = push.goalLetter({
    goalId: goal.id,
    title: goal.title,
    date: "2026-12-08",
    preview: "Your level export pipeline is clean.",
    nextStep: "Playtest levels 1 through 5.",
    botId: bot.id,
  });
  assert.equal(delivered, 1, "only the opted-in owner device should receive a push notification");
  assert.equal(sentAlerts.length, 1);
  assert.equal(sentAlerts[0].deviceId, "dev-owner-optin");
  assert.equal(sentAlerts[0].content.t, "Publish indie puzzle game");
  assert.equal(sentAlerts[0].content.m, "Playtest levels 1 through 5.");
  assert.equal(sentAlerts[0].content.k, "goal-letter");
});

// 7. Inferred goal leads: context gating, offer-once, convert/dismiss, caps, 90-day retention, and owner-only isolation
test("inferred goal leads gate on confirming context, offer once, enforce caps/retention, and stay strictly owner-only", (t) => {
  const { ws, dir } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const ownerSpace = ownerGoalSpaceId(ws);
  const now = 1_700_000_000_000;
  const ownerChat = addOwnerChatActivity(ws, bot.id, "General check-in.", now);
  const { memberId, spaceId: memberSpace, inviteToChat } = addMemberAndSpace(ws, { id: "mem-sam", name: "Sam" });

  // Seed an owner goal and an inferred goal lead.
  const ownerGoal = ws.board.post(bot.id, { kind: "goal", title: "Owner private finance audit", category: "finance" }, ownerSpace, { person: "owner" });
  const upsert1 = upsertGoalLead(
    dir,
    bot.id,
    {
      title: "Restore vintage espresso machine",
      category: "interests",
      rationale: "Owner asked twice about descaling boilers and gasket kits.",
      evidence: [{ type: "chat", chatId: ownerChat.id, message: 0, messageTime: now, botId: bot.id }],
      confidence: 0.88,
      whatWouldConfirm: 'Mentions "espresso machine", "boiler gasket", or portafilter restoration.',
      whatWouldReject: 'Mentions "selling the machine" or giving it away.',
      gentleNextMoment: "Next time coffee equipment maintenance comes up.",
      source: { type: "chat", chatId: ownerChat.id, message: 0, messageTime: now, botId: bot.id },
    },
    { now, ws },
  );
  assert.equal(upsert1.ok, true);
  const lead = upsert1.entry;
  assert.match(lead.id, /^gol_/);
  assert.equal(lead.kind, "goal-lead");

  // Context gating: unrelated message MUST NOT surface the lead.
  assert.equal(ws.goalLeadsContextForTurn(ownerChat, bot.id, "What is the weather forecast tomorrow?"), "");

  // Rejecting context MUST NOT surface the lead.
  assert.equal(ws.goalLeadsContextForTurn(ownerChat, bot.id, "I am selling the machine and espresso machine parts."), "");

  // Confirming context in an owner-only chat surfaces the lead ONCE.
  const offeredText = ws.goalLeadsContextForTurn(ownerChat, bot.id, "Ordered a fresh boiler gasket for the espresso machine!");
  assert.match(offeredText, /Restore vintage espresso machine/);
  assert.match(offeredText, new RegExp(lead.id));

  // Repeating confirming context MUST NOT offer the same lead a second time.
  assert.equal(
    ws.goalLeadsContextForTurn(ownerChat, bot.id, "The espresso machine boiler gasket just arrived!"),
    "",
    "a lead must be offered at most once",
  );

  // Convert lead to a real goal via goal_lead_respond tool.
  const convertRes = invokeBoardTool(ws, bot, ownerChat, "goal_lead_respond", {
    leadId: lead.id,
    decision: "convert",
    category: "interests",
  });
  assert.equal(convertRes.lead.leadState, "converted");
  assert.ok(convertRes.goal?.id);
  assert.equal(convertRes.lead.convertedGoalId, convertRes.goal.id);
  assert.equal(ws.state.board.some((i) => i.id === convertRes.goal.id && i.title === "Restore vintage espresso machine"), true);

  // Owner-only isolation (§6.1): multi-person chat and member chat get ZERO owner goal tools and ZERO owner leads.
  const upsert2 = upsertGoalLead(
    dir,
    bot.id,
    {
      title: "Plan solo kayak trip",
      rationale: "Mentioned kayak routes.",
      evidence: [{ type: "chat", chatId: ownerChat.id, message: 0, messageTime: now, botId: bot.id }],
      confidence: 0.85,
      whatWouldConfirm: 'Mentions "kayak" or river paddle routes.',
      whatWouldReject: "",
      gentleNextMoment: "Next time paddling comes up.",
      source: { type: "chat", chatId: ownerChat.id, message: 0, messageTime: now, botId: bot.id },
    },
    { now: now + 1000, ws },
  );
  assert.equal(upsert2.ok, true);
  const lead2 = upsert2.entry;
  const sharedChat = {
    id: "chat-shared-1",
    botId: bot.id,
    title: "Family chat",
    createdBy: "owner",
    messages: [],
  };
  ws.state.chats.push(sharedChat);
  inviteToChat(sharedChat.id);

  const memberChat = {
    id: "chat-member-1",
    botId: bot.id,
    title: "Sam chat",
    createdBy: memberId,
    messages: [],
  };
  ws.state.chats.push(memberChat);

  // Multi-person chat gets no owner goal tools and no owner leads even on matching text.
  const sharedToolNames = new Set(
    ws.board.tools(bot, sharedChat, { id: "run-s" }, { stopped: false }).map((x) => x.name),
  );
  for (const name of ["goal_read", "goal_progress_add", "goal_subgoal_create", "goal_letter_card", "goal_lead_respond"]) {
    assert.equal(sharedToolNames.has(name), false, `${name} must not be exposed in multi-person chats`);
  }
  assert.equal(ws.goalLeadsContextForTurn(sharedChat, bot.id, "Let's plan a kayak paddle soon!"), "");

  // Non-owner member chat gets no owner goal tools and no owner leads.
  const memberToolNames = new Set(
    ws.board.tools(bot, memberChat, { id: "run-m" }, { stopped: false }).map((x) => x.name),
  );
  assert.equal(memberToolNames.has("goal_read"), false);
  assert.equal(ws.goalLeadsContextForTurn(memberChat, bot.id, "Let's plan a kayak paddle soon!"), "");

  // Member cannot list/respond to owner leads or read owner goals.
  assert.throws(() => ws.board.listGoalLeads(bot.id, memberId), /owner/i);
  assert.throws(() => ws.board.respondGoalLead(bot.id, lead2.id, "dismiss", {}, memberId), /owner/i);
  assert.throws(() => ws.board.readGoal(ownerGoal.id, memberId), /space|access|owner|not found|open/i);

  // Member's own space goal stays isolated from owner's Today goals.
  const memberGoal = ws.board.post(bot.id, { kind: "goal", title: "Sam's guitar practice" }, memberSpace, {
    person: memberId,
    isMember: true,
  });
  assert.equal(memberGoal.spaceId, memberSpace);
  assert.equal(ws.board.list(bot.id, "goal", new Set([ownerSpace])).some((g) => g.id === memberGoal.id), false);

  // S20 retention (90 days after dismiss/convert) and live cap (200 entries / 128 KiB).
  ws.board.respondGoalLead(bot.id, lead2.id, "dismiss", {}, "owner");
  // Within 90 days: resolved leads are kept (resolvedAt uses Date.now(), so compute relative to actual resolvedAt).
  const allAfterDismiss = readGoalLeads(dir, bot.id, { includeResolved: true });
  const latestResolvedAt = Math.max(...allAfterDismiss.map((e) => e.resolvedAt || now));
  const midPrune = pruneGoalLeads(dir, bot.id, latestResolvedAt + LEADS_RESOLVED_RETENTION_MS - DAY_MS);
  assert.equal(midPrune.pruned, 0);
  // Past 90 days: resolved leads are pruned.
  const latePrune = pruneGoalLeads(dir, bot.id, latestResolvedAt + LEADS_RESOLVED_RETENTION_MS + DAY_MS);
  assert.ok(latePrune.pruned >= 2);
  assert.equal(readGoalLeads(dir, bot.id, { includeResolved: true, now: latestResolvedAt + LEADS_RESOLVED_RETENTION_MS + DAY_MS }).length, 0);

  // 200 live entry cap check on a dedicated bot so byte cap isn't hit first.
  const capBotId = ws.addBot({ name: "LeadCapBot", role: "Helper", instructions: "Help track goals." });
  const capChat = addOwnerChatActivity(ws, capBotId, "Cap check.", now);
  const capSource = { type: "chat", chatId: capChat.id, message: 0, messageTime: now, botId: capBotId };
  const lines = [];
  for (let i = 0; i < LEADS_MAX_ENTRIES; i++) {
    lines.push(JSON.stringify({
      v: 1,
      id: `gol_01LEADCAP${String(i).padStart(17, "0")}`,
      kind: "goal-lead",
      title: `Goal ${i}`,
      text: `Goal ${i}`,
      rationale: "r",
      evidence: [],
      confidence: 0.8,
      sensitivity: "normal",
      whatWouldConfirm: `k${i}`,
      whatWouldReject: "",
      gentleNextMoment: "later",
      leadState: "pending",
      source: capSource,
      by: "upkeep:goal-study",
      bots: [capBotId],
      createdAt: now,
      observedAt: now,
      updatedAt: now,
    }));
  }
  mkdirSync(join(dir, "memory", capBotId), { recursive: true });
  writeFileSync(goalLeadsPath(dir, capBotId), `${lines.join("\n")}\n`);
  assert.ok(Buffer.byteLength(readFileSync(goalLeadsPath(dir, capBotId))) < LEADS_MAX_BYTES);
  assert.throws(
    () => upsertGoalLead(
      dir,
      capBotId,
      {
        title: "Lead 201",
        rationale: "Overflow",
        evidence: [],
        confidence: 0.8,
        whatWouldConfirm: "overflow",
        source: capSource,
      },
      { now, ws },
    ),
    /200|cap|limit|exceeds/i,
  );
});

// 8. node-convert bundle v2 goal migration with chunked binary blob streaming + SHA-256 + snapshot/undo
test("node-convert bundle v2 migrates goals, subgoals, text files, multi-chunk binary blobs (SHA-256), leads, and restores via undo", async (t) => {
  const src = makeWorkspace(t);
  const dst = makeWorkspace(t);

  const moverId = src.ws.addBot({ name: "GoalMover", role: "Coach", instructions: "Help track goals." });
  const ownerSpace = ownerGoalSpaceId(src.ws);
  const chat = addOwnerChatActivity(src.ws, moverId, "Tracking marathon and blueprint files.", 1_700_000_000_000);

  // Seed top-level goal, level-1 subgoal, all S11 text artifacts, a multi-chunk binary file (> CHUNK_BYTES), and an S20 lead.
  const goal = src.ws.board.post(moverId, {
    kind: "goal",
    title: "Build backyard sauna",
    body: "Cedar barrel sauna on gravel pad.",
    category: "interests",
    linkedRoutineIds: ["routine-sauna-1"],
  }, ownerSpace, { person: "owner" });
  const sub = src.ws.board.post(moverId, {
    kind: "goal",
    title: "Pour gravel pad",
    parentGoalId: goal.id,
  }, ownerSpace, { person: "owner" });

  writeGoalMd(src.dir, goal.id, "# Backyard Sauna\nSpecs and electrical layout.");
  writeGoalStudy(src.dir, goal.id, {
    standing: "Site marked and permit checked.",
    nextStep: "Order crushed gravel.",
    nextReviewAt: 1_700_500_000_000,
    updatedAt: 1_700_000_000_000,
  });
  src.ws.board.addGoalProgress(goal.id, {
    text: "Measured 10x10 clearance from fence.",
    by: "bot",
    bots: [moverId],
    source: { type: "chat", chatId: chat.id, message: 0, messageTime: 1_700_000_000_000, botId: moverId },
  }, "owner");
  writeGoalBrief(src.dir, goal.id, { date: "2026-12-07", content: "# Sauna check-in\n\nPermit clearance confirmed.\n\nNext step: Order gravel.", bypassWeeklyCap: true });
  writeGoalNote(src.dir, goal.id, "electrical.md", "240V 40A GFCI subpanel.");

  // Multi-chunk binary blob (~120 KiB > 2 * CHUNK_BYTES).
  const binarySize = CHUNK_BYTES * 2 + 12_345;
  const binaryContent = Buffer.alloc(binarySize);
  for (let i = 0; i < binarySize; i++) binaryContent[i] = (i * 31 + 17) & 0xff;
  const binarySha = sha256Hex(binaryContent);
  mkdirSync(goalFilesDir(src.dir, goal.id), { recursive: true });
  writeFileSync(join(goalFilesDir(src.dir, goal.id), "blueprint.bin"), binaryContent);

  const leadRes = upsertGoalLead(
    src.dir,
    moverId,
    {
      title: "Add cold plunge tub next to sauna",
      rationale: "Mentioned pairing contrast therapy after sauna.",
      evidence: [{ type: "chat", chatId: chat.id, message: 0, messageTime: 1_700_000_000_000, botId: moverId }],
      confidence: 0.84,
      whatWouldConfirm: 'Mentions "cold plunge" or ice bath.',
      source: { type: "chat", chatId: chat.id, message: 0, messageTime: 1_700_000_000_000, botId: moverId },
    },
    { now: 1_700_000_000_000, ws: src.ws },
  );
  assert.equal(leadRes.ok, true);
  const lead = leadRes.entry;

  // Verify bundle v2 structure before transfer.
  const { payload: bundle } = exportBotBundle(src.ws, moverId);
  assert.equal(bundle.version, CONVERT_SCHEMA_VERSION);
  assert.equal(bundle.version, 2);
  assert.equal(bundle.goals.length, 2);
  const exportedParent = bundle.goals.find((g) => g.item.id === goal.id);
  assert.ok(exportedParent);
  assert.ok(exportedParent.textFiles["GOAL.md"]);
  assert.ok(exportedParent.textFiles["study.json"]);
  assert.ok(exportedParent.textFiles["progress.jsonl"]);
  assert.ok(exportedParent.textFiles["briefs/2026-12-07.md"]);
  assert.ok(exportedParent.textFiles["notes/electrical.md"]);
  assert.equal(exportedParent.attachments.length, 1);
  assert.equal(exportedParent.attachments[0].sha256, binarySha);
  assert.equal(exportedParent.attachments[0].bytes, binarySize);
  assert.match(bundle.continuity.files["goal-leads.jsonl"] ?? "", new RegExp(lead.id));

  // Verify SHA-256 mismatch during chunked blob streaming fails cleanly and leaves source untouched.
  const starterKeepActions = src.ws.state.bots
    .filter((b) => b.id !== moverId)
    .map((b) => ({ botId: b.id, action: "keep" }));
  const planSpec = {
    nodeName: "Converted Node",
    botActions: [...starterKeepActions, { botId: moverId, action: "move", targetHostId: "host-target" }],
  };

  let corruptedOnce = false;
  const corruptPeers = makeDirectPeers(dst.ws, {
    intercept: async (_hostId, op, payload) => {
      if (op === "migrate.blob.chunk" && !corruptedOnce) {
        corruptedOnce = true;
        const tampered = Buffer.from(payload.data, "base64");
        tampered[0] ^= 0xff;
        return dst.ws.nodeHost.receive(
          { profileId: "owner-profile", serverId: "host-source", serverKey: "source-key", targetId: "host-target", targetKey: "target-key", name: "Source", targetName: "Target", verify: async () => {} },
          op,
          { ...payload, data: tampered.toString("base64") },
        );
      }
      return undefined;
    },
  });

  const corruptRes = await runConversion(src.ws, planSpec, { peers: corruptPeers });
  assert.equal(corruptRes.job.status, "failed");
  assert.match(corruptRes.job.error ?? "", /sha-?256|checksum|mismatch|hash/i);
  // Source bot, goal, and binary file remain completely untouched after failed transfer.
  assert.ok(src.ws.state.bots.find((b) => b.id === moverId));
  assert.ok(src.ws.state.board.find((i) => i.id === goal.id));
  assert.equal(sha256Hex(readFileSync(join(goalFilesDir(src.dir, goal.id), "blueprint.bin"))), binarySha);

  // Now run a clean conversion and trace migrate.blob.* operations.
  const blobOps = [];
  const goodPeers = makeDirectPeers(dst.ws, {
    intercept: async (_hostId, op) => {
      if (op.startsWith("migrate.blob.")) blobOps.push(op);
      return undefined;
    },
  });
  const convRes = await runConversion(src.ws, planSpec, { peers: goodPeers });
  assert.equal(convRes.job.status, "completed");
  assert.equal(blobOps[0], "migrate.blob.start");
  assert.ok(blobOps.filter((op) => op === "migrate.blob.chunk").length >= 3, "120 KiB blob should stream across 3 chunks");
  assert.equal(blobOps.at(-1), "migrate.blob.commit");

  // Verify target host received bot, both goals, all text files, exact binary file, and S20 leads.
  const dstGoal = dst.ws.state.board.find((i) => i.id === goal.id);
  const dstSub = dst.ws.state.board.find((i) => i.id === sub.id);
  assert.ok(dstGoal, "top-level goal must exist on target host");
  assert.ok(dstSub, "subgoal must exist on target host");
  assert.equal(dstSub.parentGoalId, goal.id);
  assert.equal(dstGoal.progressCount, 1);
  assert.equal(readGoalMd(dst.dir, goal.id).trim(), "# Backyard Sauna\nSpecs and electrical layout.");
  assert.equal(readGoalStudy(dst.dir, goal.id).standing, "Site marked and permit checked.");
  assert.equal(readGoalProgress(dst.dir, goal.id).total, 1);
  assert.equal(listGoalBriefs(dst.dir, goal.id, { includeContent: false }).liveCount, 1);
  const dstBinaryPath = join(goalFilesDir(dst.dir, goal.id), "blueprint.bin");
  assert.equal(existsSync(dstBinaryPath), true);
  assert.equal(sha256Hex(readFileSync(dstBinaryPath)), binarySha);
  const dstLeads = readGoalLeads(dst.dir, moverId, { includeResolved: true });
  assert.equal(dstLeads.some((l) => l.id === lead.id), true);

  // Source no longer has the moved bot or its goals after verified move.
  assert.equal(src.ws.state.board.find((i) => i.id === goal.id), undefined);
  assert.equal(existsSync(goalDirPath(src.dir, goal.id)), false);

  // Undo conversion restores goals, subgoals, goal workspace folders (including binary file), and leads from snapshot!
  const undoRes = await undoConversion(src.ws, { snapshotId: convRes.job.snapshotId, peers: goodPeers });
  assert.equal(undoRes.undone, true);
  assert.ok(src.ws.state.board.find((i) => i.id === goal.id), "undo must restore top-level goal");
  assert.ok(src.ws.state.board.find((i) => i.id === sub.id), "undo must restore subgoal");
  assert.equal(readGoalMd(src.dir, goal.id).trim(), "# Backyard Sauna\nSpecs and electrical layout.");
  assert.equal(sha256Hex(readFileSync(join(goalFilesDir(src.dir, goal.id), "blueprint.bin"))), binarySha);
  assert.equal(readGoalLeads(src.dir, moverId, { includeResolved: true }).some((l) => l.id === lead.id), true);
});

// 9. Round 1 regressions: board.addGoalProgress default source/botId, Link goalRead/goalLeadRespond/goalCreate alignment
test("Round 1 (1, 2): board.addGoalProgress defaults valid tool source & botId, Link/board APIs align on convert/spaceId/goalRead options", (t) => {
  const { ws, dir } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const customSpaceId = ws.spaces.create({ name: "Projects Space" }, "owner");
  const { memberId } = addMemberAndSpace(ws, { id: "mem-alex", name: "Alex" });

  // Bug 2: board.createGoal honors and authorizes custom spaceId, and rejects cross-space parentGoalId.
  const goal = ws.board.createGoal({ title: "Build cedar desk", spaceId: customSpaceId, botId: bot.id }, "owner");
  assert.equal(goal.spaceId, customSpaceId, "createGoal must place the goal in the requested custom space");
  assert.throws(
    () => ws.board.createGoal({ title: "Ghost space goal", spaceId: "space-missing" }, "owner"),
    /no longer exists|not found/i,
  );
  assert.throws(
    () => ws.board.createGoal({ title: "Unauthorized space goal", spaceId: customSpaceId }, memberId),
    /permission/i,
  );
  assert.throws(
    () => ws.board.createGoal({ title: "Cross-space child", parentGoalId: goal.id, spaceId: ownerGoalSpaceId(ws) }, "owner"),
    /same space/i,
  );

  // Bug 1: board.addGoalProgress with omitted source (UI/Link/CLI path) passes continuityGuard and preserves botId.
  const progDefault = ws.board.addGoalProgress(goal.id, { text: "Cut desktop slabs to length." }, "owner");
  assert.equal(progDefault.progressCount, 1);
  assert.equal(progDefault.entry.source.type, "tool");
  assert.deepEqual(progDefault.entry.bots, [bot.id]);

  const otherBotId = ws.addBot({ name: "WoodBot", role: "Helper", instructions: "Help." });
  const progExplicit = ws.board.addGoalProgress(goal.id, { text: "Sanded to 220 grit.", botId: otherBotId }, "owner");
  assert.equal(progExplicit.progressCount, 2);
  assert.deepEqual(progExplicit.entry.bots, [otherBotId]);

  // Bug 2: Link goalRead forwards includeNoteContent, includeBriefContent, includeArchivedBriefs, briefLimit, notesLimit, filesLimit.
  writeGoalNote(dir, goal.id, "finish.md", "Apply three coats of tung oil.");
  writeGoalBrief(dir, goal.id, {
    date: "2026-12-08",
    content: "# Desk check-in\n\nSlabs look flat.\n\nNext step: Assemble legs.",
    bypassWeeklyCap: true,
  });
  const [forwardedGoalId, forwardedOpts] = remoteArgs("goalRead", [
    goal.id,
    {
      progressLimit: 10,
      briefLimit: 5,
      includeBriefContent: true,
      includeArchivedBriefs: true,
      notesLimit: 15,
      includeNoteContent: true,
      filesLimit: 12,
    },
  ]);
  assert.equal(forwardedGoalId, goal.id);
  assert.deepEqual(forwardedOpts, {
    progressLimit: 10,
    briefLimit: 5,
    includeBriefContent: true,
    includeArchivedBriefs: true,
    notesLimit: 15,
    includeNoteContent: true,
    filesLimit: 12,
  });
  const detail = ws.board.readGoal(forwardedGoalId, "owner", forwardedOpts);
  assert.equal(detail.notes.files.length, 1);
  assert.equal(detail.notes.files[0].content.trim(), "Apply three coats of tung oil.");
  assert.match(detail.briefs[0].content, /Assemble legs/);

  // Bug 2: Link goalLeadRespond accepts "convert"|"dismiss" (rejects "accept") and board honors opts.parentGoalId.
  const chat = addOwnerChatActivity(ws, bot.id, "Need to build desk drawers too.");
  const leadMsgTime = chat.messages[0].time;
  const leadRes = upsertGoalLead(
    dir,
    bot.id,
    {
      title: "Build matching desk drawers",
      rationale: "Owner mentioned under-desk storage.",
      evidence: [{ type: "chat", chatId: chat.id, message: 0, messageTime: leadMsgTime, botId: bot.id }],
      confidence: 0.85,
      whatWouldConfirm: "drawers",
      source: { type: "chat", chatId: chat.id, message: 0, messageTime: leadMsgTime, botId: bot.id },
    },
    { ws },
  );
  assert.equal(leadRes.ok, true);
  assert.throws(() => remoteArgs("goalLeadRespond", [bot.id, leadRes.entry.id, "accept"]), /convert or dismiss/i);
  const leadArgs = remoteArgs("goalLeadRespond", [bot.id, leadRes.entry.id, "convert", { parentGoalId: goal.id }]);
  assert.equal(leadArgs[2], "convert");
  assert.equal(leadArgs[3].parentGoalId, goal.id);

  const converted = ws.board.respondGoalLead(leadArgs[0], leadArgs[1], leadArgs[2], leadArgs[3], "owner");
  assert.equal(converted.lead.leadState, "converted");
  assert.equal(converted.goal.parentGoalId, goal.id);
  assert.equal(converted.goal.spaceId, customSpaceId);

  // Subgoals returned by readGoal include spaceId and parentGoalId.
  const refreshed = ws.board.readGoal(goal.id, "owner");
  assert.equal(refreshed.subgoals.length, 1);
  assert.equal(refreshed.subgoals[0].parentGoalId, goal.id);
  assert.equal(refreshed.subgoals[0].spaceId, customSpaceId);
});

// 10. Round 1 regressions: A2UI letter read toggle (Bug 4), iOS push NotificationService mapping (Bug 5), unified-host routing/rescoping (Bug 6)
test("Round 1 (4, 5, 6): A2UI letter card toggles read/unread in place, iOS NSE maps goalId/goalDate, and unified hosts route/rescope goal IDs", (t) => {
  const { ws, dir } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = addOwnerChatActivity(ws, bot.id, "Open letter card.");
  const goal = ws.board.post(bot.id, { kind: "goal", title: "Finish studio acoustics" }, ownerGoalSpaceId(ws), { person: "owner" });
  writeGoalBrief(dir, goal.id, {
    date: "2026-12-08",
    content: "# Acoustic check\n\nBass traps are mounted.\n\nNext step: Run room sweep.",
    bypassWeeklyCap: true,
  });

  // Bug 4: A2UI Goal Briefing Letter button context has no hardcoded read boolean and toggles readLabel/readButtonLabel on every click.
  const cardRes = invokeBoardTool(ws, bot, chat, "goal_letter_card", { goalId: goal.id });
  const surfaceBefore = findChatSurface(chat, ws.state.runs, cardRes.surfaceId)?.surface;
  assert.ok(surfaceBefore);
  assert.equal(surfaceBefore.dataModel.readLabel, "New letter");
  assert.equal(surfaceBefore.dataModel.readButtonLabel, "Mark read");
  const readBtn = surfaceBefore.components.find((c) => c.id === "btn-read");
  assert.equal(readBtn.action.event.context.read, undefined, "btn-read must not hardcode a static read boolean");

  // First click: unread -> read.
  const click1 = handleChatA2uiAction(
    ws,
    chat.id,
    { surfaceId: cardRes.surfaceId, sourceComponentId: "btn-read", name: "goal_letter_mark_read", context: { goalId: goal.id, date: "2026-12-08" } },
    "owner",
  );
  assert.equal(click1.read, true);
  assert.equal(isGoalLetterRead(dir, goal.id, "2026-12-08"), true);
  const surfaceAfter1 = findChatSurface(chat, ws.state.runs, cardRes.surfaceId)?.surface;
  assert.equal(surfaceAfter1.dataModel.read, true);
  assert.equal(surfaceAfter1.dataModel.readLabel, "Read");
  assert.equal(surfaceAfter1.dataModel.readButtonLabel, "Mark unread");

  // Second click with identical context: read -> unread.
  const click2 = handleChatA2uiAction(
    ws,
    chat.id,
    { surfaceId: cardRes.surfaceId, sourceComponentId: "btn-read", name: "goal_letter_mark_read", context: { goalId: goal.id, date: "2026-12-08" } },
    "owner",
  );
  assert.equal(click2.read, false);
  assert.equal(isGoalLetterRead(dir, goal.id, "2026-12-08"), false);
  const surfaceAfter2 = findChatSurface(chat, ws.state.runs, cardRes.surfaceId)?.surface;
  assert.equal(surfaceAfter2.dataModel.read, false);
  assert.equal(surfaceAfter2.dataModel.readLabel, "New letter");
  assert.equal(surfaceAfter2.dataModel.readButtonLabel, "Mark read");

  // Bug 5: iOS NotificationService.swift maps sealed g -> goalId and d -> goalDate.
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const swiftSrc = readFileSync(join(repoRoot, "mobile", "targets", "notify", "NotificationService.swift"), "utf8");
  assert.match(swiftSrc, /opened\["g"\]\s+as\?\s+String\s*\{\s*info\["goalId"\]\s*=/);
  assert.match(swiftSrc, /opened\["d"\]\s+as\?\s+String\s*\{\s*info\["goalDate"\]\s*=/);

  // Bug 6: unified-hosts routes goalId/parentGoalId and rescopes subgoal parentGoalId/spaceId + goalLeadRespond lead fields.
  const hostId = "host-studio";
  assert.equal(findHostInValue({ goalId: scopeId(hostId, "g-1") }), hostId);
  assert.equal(findHostInValue({ parentGoalId: scopeId(hostId, "g-1") }), hostId);

  const rescopedRead = rescopeResult("goalRead", hostId, {
    goalId: "g-1",
    goal: { id: "g-1", botId: "b-1", spaceId: "sp-1", linkedRoutineIds: ["r-1"] },
    subgoals: [{ id: "g-2", botId: "b-1", spaceId: "sp-1", parentGoalId: "g-1", title: "Sub" }],
  });
  assert.equal(rescopedRead.subgoals[0].id, scopeId(hostId, "g-2"));
  assert.equal(rescopedRead.subgoals[0].botId, scopeId(hostId, "b-1"));
  assert.equal(rescopedRead.subgoals[0].spaceId, scopeId(hostId, "sp-1"));
  assert.equal(rescopedRead.subgoals[0].parentGoalId, scopeId(hostId, "g-1"));

  const rescopedLead = rescopeResult("goalLeadRespond", hostId, {
    lead: { id: "gol_1", botId: "b-1", convertedGoalId: "g-9" },
    goal: { id: "g-9", botId: "b-1", spaceId: "sp-1", parentGoalId: "g-1" },
  });
  assert.equal(rescopedLead.lead.botId, scopeId(hostId, "b-1"));
  assert.equal(rescopedLead.lead.convertedGoalId, scopeId(hostId, "g-9"));
  assert.equal(rescopedLead.goal.spaceId, scopeId(hostId, "sp-1"));
  assert.equal(rescopedLead.goal.parentGoalId, scopeId(hostId, "g-1"));
});

// 11. Round 1 regressions: permanent erased lead tombstones, goal-study dismissed/erased dedupe, read tool & prompt fixes, and exact 7-day rolling brief cap (Bugs 7 & 9)
test("Round 1 (7, 9): erased lead tombstones survive past 90d, goal-study blocks dismissed/erased leads and reads briefs/progress accurately, and weekly cap never shifts 24h", async (t) => {
  let fakeNow = Date.parse("2026-12-01T18:00:00Z");
  const { ws, dir } = makeWorkspace(t, { nowFn: () => fakeNow });
  const bot = ws.state.bots[0];
  const ownerSpace = ownerGoalSpaceId(ws);
  const chat = addOwnerChatActivity(ws, bot.id, "Thinking about woodworking, pottery, and running.", fakeNow - 10_000);
  const chatSource = { type: "chat", chatId: chat.id, message: 0, messageTime: fakeNow - 10_000, botId: bot.id };
  const goal = ws.board.post(bot.id, { kind: "goal", title: "Restore workbench" }, ownerSpace, { person: "owner" });

  // Bug 9 (weekly cap 24h shift): write brief at 2026-12-01T18:00:00Z, then bump file mtime 2h later.
  writeGoalBrief(dir, goal.id, {
    date: "2026-12-01",
    content: "# Bench check-in\n\nVise jaw is squared.\n\nNext step: Oil the maple top.",
    now: fakeNow,
    bypassWeeklyCap: true,
  });
  writeGoalStudy(dir, goal.id, {
    standing: "Vise installed.",
    nextStep: "Oil maple top.",
    lastBriefDate: "2026-12-01",
    lastBriefAt: fakeNow,
    updatedAt: fakeNow,
  });
  const laterMtime = new Date(fakeNow + 2 * 60 * 60 * 1000);
  utimesSync(join(goalBriefsDir(dir, goal.id), "2026-12-01.md"), laterMtime, laterMtime);

  // At 6 days 18 hours later (2026-12-08T12:00:00Z), >7 days past 2026-12-01T00:00Z UTC midnight,
  // but still 6 hours short of the real 7-day rolling cap from 18:00Z!
  const beforeSevenDays = Date.parse("2026-12-08T12:00:00Z");
  assert.equal(canWriteWeeklyBrief(dir, goal.id, beforeSevenDays).allowed, false, "file mtime must not shift lastBriefAt backward to UTC midnight");
  assert.equal(canWriteWeeklyBrief(dir, goal.id, fakeNow + WEEKLY_BRIEF_CAP_MS).allowed, true, "allowed once full 7 rolling days have elapsed");

  // Bug 9 (buildGoalStudyReadTools): returns brief content and falls back to workspace progress count/lastProgressAt (newest entry).
  appendGoalProgress(dir, goal.id, {
    ws,
    text: "Planed bench top flat.",
    botId: bot.id,
    now: fakeNow + 500,
    allowToolSource: true,
  });
  appendGoalProgress(dir, goal.id, {
    ws,
    text: "Applied first oil coat.",
    botId: bot.id,
    now: fakeNow + 1500,
    allowToolSource: true,
  });
  delete goal.progressCount;
  delete goal.lastProgressAt;
  const readTools = buildGoalStudyReadTools(ws, bot);
  const wsReadTool = readTools.find((tool) => tool.name === "goal_read");
  assert.ok(wsReadTool);
  const wsReadOut = await wsReadTool.handler({ goalId: goal.id });
  assert.equal(wsReadOut.goal.progressCount, 2);
  assert.equal(wsReadOut.goal.lastProgressAt, fakeNow + 1500);
  assert.match(wsReadOut.workspace.briefs[0].content, /Oil the maple top/);

  // Bug 7 (erased tombstone retention past 90 days): erased tombstone survives pruneGoalLeads/readGoalLeads/writeGoalLeads; dismissed lead past 90d is pruned.
  const hostKey = ws.hostId ?? "";
  const oldAt = fakeNow - LEADS_RESOLVED_RETENTION_MS - 30 * DAY_MS;
  const erasedEntry = {
    v: 1,
    id: "gol_01ERASEDLEAD0000000000001",
    kind: "goal-lead",
    text: "",
    textHash: continuityTextHash("Secret erased lead", hostKey),
    source: chatSource,
    by: "upkeep:goal-study",
    bots: [bot.id],
    createdAt: oldAt,
    observedAt: oldAt,
    updatedAt: oldAt,
    tombstone: { at: oldAt, by: "owner", reason: "erased" },
  };
  const oldDismissed = {
    v: 1,
    id: "gol_01OLDDISMISSED00000000001",
    kind: "goal-lead",
    title: "Expired dismissed hobby",
    text: "Expired dismissed hobby",
    rationale: "Old",
    evidence: [],
    confidence: 0.7,
    sensitivity: "normal",
    whatWouldConfirm: "old",
    whatWouldReject: "",
    gentleNextMoment: "",
    leadState: "dismissed",
    resolvedAt: oldAt,
    source: chatSource,
    by: "upkeep:goal-study",
    bots: [bot.id],
    createdAt: oldAt,
    observedAt: oldAt,
    updatedAt: oldAt,
    tombstone: { at: oldAt, by: "owner", reason: "forget" },
  };
  const recentDismissed = {
    ...oldDismissed,
    id: "gol_01RECENTDISMISSED00000001",
    title: "Learn pottery",
    text: "Learn pottery: mentioned wheel classes",
    resolvedAt: fakeNow - 2 * DAY_MS,
    updatedAt: fakeNow - 2 * DAY_MS,
    tombstone: { at: fakeNow - 2 * DAY_MS, by: "owner", reason: "forget" },
  };
  writeGoalLeads(dir, bot.id, [erasedEntry, oldDismissed, recentDismissed], fakeNow);
  const afterWrite = readGoalLeads(dir, bot.id, { includeResolved: true, now: fakeNow });
  assert.equal(afterWrite.some((e) => e.id === erasedEntry.id), true, "erased lead tombstone must survive writeGoalLeads past 90d");
  assert.equal(afterWrite.some((e) => e.id === oldDismissed.id), false, "dismissed lead past 90d is pruned");
  assert.equal(afterWrite.some((e) => e.id === recentDismissed.id), true);

  // Erased tombstone cannot be overwritten by resolveGoalLead or markGoalLeadOffered.
  assert.equal(resolveGoalLead(dir, bot.id, erasedEntry.id, "dismissed", { now: fakeNow }), null);
  assert.equal(markGoalLeadOffered(dir, bot.id, erasedEntry.id, fakeNow), null);

  // Seed a host-wide erased entry in another store (memory/@owner/bank/facts.jsonl) to verify cross-store erased hash check in goal-study.
  const crossStoreErasedTitle = "Train for ultra trail race";
  mkdirSync(join(dir, "memory", "@owner", "bank"), { recursive: true });
  writeFileSync(
    join(dir, "memory", "@owner", "bank", "facts.jsonl"),
    JSON.stringify({
      v: 1,
      id: "mem_01CROSSSTOREERASED0000001",
      kind: "fact",
      text: "",
      textHash: continuityTextHash(crossStoreErasedTitle, hostKey),
      source: chatSource,
      by: "owner",
      bots: [bot.id],
      createdAt: oldAt,
      observedAt: oldAt,
      updatedAt: oldAt,
      tombstone: { at: oldAt, by: "owner", reason: "erased" },
    }) + "\n",
  );

  // Bug 7 & 9 (goal-study): prompt receives latestBriefDate (listGoalBriefs destructuring),
  // dismissed lead title is NOT re-proposed, cross-store erased hash lead is NOT staged, fresh lead IS staged.
  let capturedPrompt = "";
  ws.upkeep.runPassModel = async (_ctx, { prompt }) => {
    capturedPrompt = prompt;
    return {
      text: JSON.stringify({
        studies: [
          {
            goalId: goal.id,
            standing: "Bench top planed flat.",
            nextStep: "Apply tung oil.",
            nextReviewDays: 7,
          },
        ],
        leads: [
          {
            title: "Learn pottery",
            rationale: "Already dismissed previously.",
            evidenceRefs: [`chat:${chat.id}:0`],
            confidence: 0.85,
            whatWouldConfirm: "pottery",
          },
          {
            title: crossStoreErasedTitle,
            rationale: "Matches erased hash from facts store.",
            evidenceRefs: [`chat:${chat.id}:0`],
            confidence: 0.9,
            whatWouldConfirm: "trail race",
          },
          {
            title: "Build cedar greenhouse",
            rationale: "Fresh goal lead from recent chat.",
            evidenceRefs: [`chat:${chat.id}:0`],
            confidence: 0.86,
            whatWouldConfirm: "greenhouse",
            gentleNextMoment: "Next time gardening comes up.",
          },
        ],
      }),
      apiCost: 0.001,
    };
  };
  const studyRun = await ws.upkeep.runPass("goal-study", { botId: bot.id, window: "nightly:2026-12-01", force: true });
  assert.equal(studyRun.ok, true);
  assert.equal(studyRun.status, "promoted");
  assert.match(capturedPrompt, /"latestBriefDate":\s*"2026-12-01"/, "buildGoalStudyPrompt must extract briefs array from listGoalBriefs()");

  const liveLeadsAfter = readGoalLeads(dir, bot.id, { includeResolved: false, now: fakeNow });
  assert.deepEqual(
    liveLeadsAfter.map((l) => l.title),
    ["Build cedar greenhouse"],
    "goal-study must skip dismissed leads and host-wide erased hashes while staging fresh leads",
  );

  // Erased tombstone also survives pruneGoalLeads a full year later while dismissed leads expire.
  pruneGoalLeads(dir, bot.id, fakeNow + 365 * DAY_MS);
  const yearLater = readGoalLeads(dir, bot.id, { includeResolved: true, now: fakeNow + 365 * DAY_MS });
  assert.equal(yearLater.some((e) => e.id === erasedEntry.id), true, "erased tombstone must survive pruneGoalLeads indefinitely");
  assert.equal(yearLater.some((e) => e.id === recentDismissed.id), false, "dismissed lead expires past 90d");
});
