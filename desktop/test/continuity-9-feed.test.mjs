// Continuity 9: steerable Feed Brief, "Why this appeared" provenance,
// 3-day usefulness and deadline ranking, Idea 14-day expiry and early auto-retire,
// daily feed-taste.md upkeep, and backwards compatibility with older clients.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace, readPersistedWorkspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { deviceCall } from "../desktop/device-call.mjs";
import { CAPABILITIES, linkCapabilities } from "../desktop/runtime.mjs";
import { dispatch } from "../desktop/routines.mjs";
import { remoteArgs, REMOTE_METHODS } from "../desktop/link/methods.mjs";
import { baseParts } from "../desktop/link/parts.mjs";
import { authorize, defaultTeam, filterParts, TEAM_METHODS } from "../desktop/link/team.mjs";
import {
  sanitizeProvenance,
  sanitizeFeedBriefText,
  collectRunFetchedUrls,
  truncateUtf8Bytes,
} from "../desktop/continuity-guard.mjs";
import {
  FEED_TASTE_MAX_BYTES,
  applyWorkspaceOps,
  buildFeedTasteSummary,
  feedTastePass,
  ideasRetirePass,
  readFeedTaste,
  readUpkeepLedger,
  writeFeedTaste,
} from "../desktop/feed-upkeep.mjs";
import { exportBotBundle, receiveMigration } from "../desktop/node-convert.mjs";
import { LIVE_PARTS } from "../desktop/session-prompts.mjs";
import {
  THREE_DAYS_MS,
  formatDeadlineLabel,
  rankBoardItems,
} from "../src/shared/feedRanking.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const FOURTEEN_DAYS = 14 * DAY;

function makeProactiveWorkspace(t, { team, dir = mkdtempSync(join(tmpdir(), "botkins-c9-")) } = {}) {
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
  const ws = new Workspace(dir, client, () => {}, { team: () => team ?? null });
  t.after(() => {
    ws.feedUpkeep?.stop();
    ws.nodeHost?.close();
    ws.hostDispatch?.close();
  });
  return { ws, seen, dir };
}

function makeTeamWithAlice() {
  const team = defaultTeam("owner");
  const roleId = "role-member";
  const groupId = "group-member";
  team.roles.push({
    id: roleId,
    name: "Member",
    perms: {
      today: ["view", "use"],
      agents: ["view", "chat"],
    },
    bots: ["pip"],
  });
  team.groups.push({ id: groupId, name: "Members", roleId });
  team.members.push({ id: "member-alice", name: "Alice", groupId, roleId });
  return { team, alice: { kind: "member", memberId: "member-alice", name: "Alice", groupId, roleId } };
}

test("Feed Brief persists across restart, stays isolated per person, and blocks spoofed Link args", async (t) => {
  const { team, alice } = makeTeamWithAlice();
  const { ws, dir } = makeProactiveWorkspace(t, { team });

  assert.equal(ws.board.getFeedBrief("owner").text, "");
  assert.equal(ws.board.getFeedBrief("member-alice").text, "");

  const ownerSave = ws.board.setFeedBrief("More local builds, less hype news", "owner");
  assert.equal(ownerSave.changed, true);
  assert.equal(ownerSave.text, "More local builds, less hype news");

  // Save Alice's brief through deviceCall with member principal.
  const callDevice = deviceCall({
    workspace: ws,
    handlers: {
      feedBrief: (person) => ws.board.getFeedBrief(person),
      setFeedBrief: (text, person) => ws.board.setFeedBrief(text, person),
    },
    folders: null,
  });
  const aliceSave = await callDevice("setFeedBrief", ["Focus on release checklists"], { principal: alice });
  assert.equal(aliceSave.changed, true);
  assert.equal(aliceSave.text, "Focus on release checklists");

  // Owner and Alice each see only their own brief.
  const ownerRead = await callDevice("feedBrief", [], { principal: { kind: "owner" } });
  const aliceRead = await callDevice("feedBrief", [], { principal: alice });
  assert.equal(ownerRead.text, "More local builds, less hype news");
  assert.equal(aliceRead.text, "Focus on release checklists");

  // Shared snapshot and Link parts never expose brief text.
  const snap = ws.snapshot();
  assert.equal("feedBriefs" in snap, false);
  const allParts = baseParts(snap, {});
  assert.equal(typeof allParts.revs.feedBrief, "number");
  assert.equal(JSON.stringify(allParts).includes("More local builds"), false);
  assert.equal(JSON.stringify(allParts).includes("Focus on release checklists"), false);

  const memberParts = filterParts(allParts, alice, team);
  assert.equal(memberParts.revs.feedBrief, allParts.revs.feedBrief);

  // Link allowlist and strict argument validation prevent person-ID spoofing.
  assert.equal(REMOTE_METHODS.has("feedBrief"), true);
  assert.equal(REMOTE_METHODS.has("setFeedBrief"), true);
  assert.deepEqual(TEAM_METHODS.feedBrief, ["today", "view"]);
  assert.deepEqual(TEAM_METHODS.setFeedBrief, ["today", "use"]);
  assert.deepEqual(remoteArgs("feedBrief", []), []);
  assert.throws(() => remoteArgs("feedBrief", ["member-alice"]), /arguments/i);
  assert.throws(() => remoteArgs("setFeedBrief", ["hi", "member-alice"]), /Feed Brief/i);
  assert.deepEqual(remoteArgs("setFeedBrief", ["Trim weekly digests"]), ["Trim weekly digests"]);

  // Persists across workspace restart via workspace-file allowlist.
  const persisted = readPersistedWorkspace(dir);
  assert.equal(persisted.feedBriefs.owner.text, "More local builds, less hype news");
  assert.equal(persisted.feedBriefs["member-alice"].text, "Focus on release checklists");

  const reloaded = new Workspace(dir, fakeClient().client, () => {});
  t.after(() => {
    reloaded.feedUpkeep?.stop();
    reloaded.nodeHost?.close();
    reloaded.hostDispatch?.close();
  });
  assert.equal(reloaded.board.getFeedBrief("owner").text, "More local builds, less hype news");
  assert.equal(reloaded.board.getFeedBrief("member-alice").text, "Focus on release checklists");
});

test("feed_brief_get and feed_brief_update bot tools scope strictly to the active person", async (t) => {
  const { team } = makeTeamWithAlice();
  const { ws } = makeProactiveWorkspace(t, { team });
  const bot = ws.state.bots.find((b) => b.id === "pip");

  // Owner private chat.
  const ownerChat = ws.chat(ws.mainChat("pip", "owner"));
  const ownerTask = { stopped: false };
  ws.active.set(ownerChat.id, ownerTask);
  const ownerTools = Object.fromEntries(ws.board.tools(bot, ownerChat, { id: "r1", steps: [] }, ownerTask).map((entry) => [entry.name, entry]));
  assert.ok(ownerTools.feed_brief_get);
  assert.ok(ownerTools.feed_brief_update);

  const updatedOwner = JSON.parse(await ownerTools.feed_brief_update.handler({ text: "More design notes, fewer stock alerts" }));
  assert.equal(updatedOwner.changed, true);
  assert.equal(JSON.parse(await ownerTools.feed_brief_get.handler({})).text, "More design notes, fewer stock alerts");

  // Member private chat.
  const aliceChat = ws.chat(ws.mainChat("pip", "member-alice"));
  const aliceTask = { stopped: false };
  ws.active.set(aliceChat.id, aliceTask);
  const aliceTools = Object.fromEntries(ws.board.tools(bot, aliceChat, { id: "r2", steps: [] }, aliceTask).map((entry) => [entry.name, entry]));
  await aliceTools.feed_brief_update.handler({ text: "Surface test failures first" });
  assert.equal(JSON.parse(await aliceTools.feed_brief_get.handler({})).text, "Surface test failures first");
  assert.equal(ws.board.getFeedBrief("owner").text, "More design notes, fewer stock alerts");

  // Multi-person shared chat rejects Feed Brief reads and writes.
  const sharedChat = ws.chat(ws.createChat("pip", "owner"));
  const sharedTask = { stopped: false, also: ["member-alice"] };
  ws.active.set(sharedChat.id, sharedTask);
  const sharedTools = Object.fromEntries(ws.board.tools(bot, sharedChat, { id: "r3", steps: [] }, sharedTask).map((entry) => [entry.name, entry]));
  await assert.rejects(async () => sharedTools.feed_brief_get.handler({}), /private/i);
  await assert.rejects(async () => sharedTools.feed_brief_update.handler({ text: "Nope" }), /private/i);
});

test("saving a changed Feed Brief queues one proactive check without mutating existing cards; identical save queues nothing", async (t) => {
  const { ws, seen } = makeProactiveWorkspace(t);
  ws.setPreferences({ proactive: { enabled: true } });
  ws.proactive.setBot("pip", {
    enabled: true,
    setUp: true,
    every: 15,
    sweepHours: 0,
    deliver: "feed",
    people: { owner: { on: true } },
  });

  // Seed a waiting signal and an existing Feed card.
  const main = ws.chat(ws.mainChat("pip", "owner"));
  ws.state.runs.unshift({
    id: "run-brief-1",
    chatId: main.id,
    scheduleId: 9,
    status: "Needs you",
    title: "Release check failed",
    time: Date.now(),
    finished: Date.now(),
  });
  const existingCard = ws.board.post("pip", {
    kind: "feed",
    title: "Existing morning note",
    body: "Original card body stays intact.",
  });

  seen.reply = (prompt) => {
    const evidence = JSON.parse(prompt.split("\n\n").at(-2));
    return JSON.stringify({
      candidates: [
        {
          method: "alert",
          refs: [evidence[0].id],
          title: "Fresh post steered by brief",
          why: "Release check needs review.",
          rationale: "Flagged because the nightly release check failed.",
          next: "Inspect the failed step.",
          deadlineAt: new Date(Date.now() + 2 * HOUR).toISOString(),
        },
      ],
    });
  };

  // Identical empty save queues nothing.
  const noopRes = ws.board.setFeedBrief("", "owner");
  assert.equal(noopRes.changed, false);
  assert.equal(noopRes.queued, false);
  assert.equal(seen.prompts.length, 0);

  // Changed text queues one check.
  const firstRes = ws.board.setFeedBrief("Prioritize release blockers and build breaks", "owner");
  assert.equal(firstRes.changed, true);
  assert.equal(firstRes.queued, true);

  // Wait for the queued micro/macrotask proactive check to settle.
  for (let i = 0; i < 40 && seen.prompts.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  // Allow delivery finish.
  for (let i = 0; i < 40 && ws.state.board.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }

  assert.equal(seen.prompts.length, 1);
  assert.ok(seen.prompts[0].includes("<feed_brief>"));
  assert.ok(seen.prompts[0].includes("Prioritize release blockers and build breaks"));

  // Existing card was untouched; new card carries provenance and deadlineAt.
  const stillExisting = ws.state.board.find((item) => item.id === existingCard.id);
  assert.equal(stillExisting.title, "Existing morning note");
  assert.equal(stillExisting.body, "Original card body stays intact.");

  const fresh = ws.state.board.find((item) => item.id !== existingCard.id);
  assert.ok(fresh, "expected one fresh Feed card");
  assert.equal(fresh.title, "Fresh post steered by brief");
  assert.ok(fresh.provenance, "proactive delivery should persist provenance");
  assert.equal(fresh.provenance.rationale, "Flagged because the nightly release check failed.");
  assert.ok(fresh.provenance.evidence.length >= 1);
  assert.equal(fresh.provenance.evidence[0].type, "tool");
  assert.equal(typeof fresh.deadlineAt, "number");

  // Re-saving identical text queues nothing.
  const sameRes = ws.board.setFeedBrief("Prioritize release blockers and build breaks", "owner");
  assert.equal(sameRes.changed, false);
  assert.equal(sameRes.queued, false);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(seen.prompts.length, 1);
});

test("provenance round-trips across restart, keeps only fetched URLs, scrubs secrets/sensitive info, and isolates members", (t) => {
  const { ws, dir } = makeProactiveWorkspace(t);
  const fetched = collectRunFetchedUrls(
    {
      steps: [
        {
          name: "web_fetch",
          status: "Done",
          input: { url: "https://example.org/changelog?v=2" },
          output: "ok",
        },
      ],
    },
    [],
  );

  const item = ws.board.post(
    "pip",
    {
      kind: "feed",
      title: "Dependency update ready",
      body: "Version 2.1 fixes the timeout bug.",
      provenance: {
        rationale: "Matched release note\u200B with token ghp_abcdefghijklmnopqrstuvwxyz123456.",
        evidence: [
          {
            type: "tool",
            tool: "web_fetch",
            evidenceId: "ev-fetched",
            at: 1700000000000,
            url: "https://example.org/changelog?v=2",
          },
          {
            type: "tool",
            tool: "web_fetch",
            evidenceId: "ev-invented",
            at: 1700000001000,
            url: "https://invented.example.com/fake-link",
          },
          {
            type: "chat",
            chatId: "chat-1",
            messageId: "msg-2",
            at: 1700000002000,
          },
        ],
      },
    },
    null,
    { fetchedUrls: fetched, isMember: false },
  );

  // Secret scrubbed and zero-width char removed.
  assert.equal(item.provenance.rationale.includes("ghp_"), false);
  assert.equal(item.provenance.rationale.includes("\u200B"), false);
  assert.equal(item.provenance.rationale.includes("[redacted]"), true);

  // Fetched URL kept; unfetched URL stripped.
  const evFetched = item.provenance.evidence.find((e) => e.evidenceId === "ev-fetched");
  const evInvented = item.provenance.evidence.find((e) => e.evidenceId === "ev-invented");
  assert.equal(evFetched.url, "https://example.org/changelog?v=2");
  assert.equal("url" in evInvented, false);

  // Round-trip across workspace reload.
  const reloaded = new Workspace(dir, fakeClient().client, () => {});
  t.after(() => {
    reloaded.feedUpkeep?.stop();
    reloaded.nodeHost?.close();
    reloaded.hostDispatch?.close();
  });
  const saved = reloaded.state.board.find((entry) => entry.id === item.id);
  assert.deepEqual(saved.provenance, item.provenance);

  // Sensitive rationale is dropped completely (never stored in rationale).
  const sensitiveProv = sanitizeProvenance(
    {
      rationale: "Your doctor diagnosis and blood test prescription arrived today.",
      evidence: [{ type: "legacy", file: "memory/pip/MEMORY.md" }],
    },
    { fetchedUrls: new Set(), isMember: false },
  );
  assert.equal(sensitiveProv, undefined);

  // Member card provenance strips owner-only stores (MEMORY.md, USER.md, feed-taste.md, derived/).
  const memberProv = sanitizeProvenance(
    {
      rationale: "Upcoming sprint milestone this Friday.",
      evidence: [
        { type: "legacy", file: "memory/pip/MEMORY.md" },
        { type: "legacy", file: "memory/pip/feed-taste.md" },
        { type: "derived", from: ["memory/pip/USER.md"], pass: "voice-digest", at: 1700000000000 },
        { type: "tool", tool: "tasks", evidenceId: "task-7", at: 1700000000000 },
      ],
    },
    { fetchedUrls: new Set(), isMember: true },
  );
  assert.ok(memberProv);
  assert.equal(memberProv.evidence.length, 1);
  assert.equal(memberProv.evidence[0].evidenceId, "task-7");

  // Feed brief sanitizer scrubs secrets and hidden controls.
  const cleanedBrief = sanitizeFeedBriefText("Keep\u202E updates short sk-secretvalue123456789012345");
  assert.equal(cleanedBrief.includes("\u202E"), false);
  assert.equal(cleanedBrief.includes("sk-secretvalue"), false);
});

test("3-day usefulness and deadline ranking is deterministic, visit-pinned, and identical between desktop and mobile", () => {
  // Desktop and mobile copies of feedRanking.ts must remain identical.
  const desktopSrc = readFileSync(new URL("../src/shared/feedRanking.ts", import.meta.url), "utf8");
  const mobileSrc = readFileSync(new URL("../../mobile/src/features/today/feedRanking.ts", import.meta.url), "utf8");
  assert.equal(desktopSrc, mobileSrc);

  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const items = [
    { id: "old-unread", kind: "feed", status: "open", createdAt: now - 5 * DAY, read: false, deadlineAt: now + 2 * HOUR },
    { id: "old-newer", kind: "feed", status: "open", createdAt: now - 4 * DAY, read: true },
    { id: "past-due", kind: "feed", status: "open", createdAt: now - 2 * HOUR, read: false, deadlineAt: now - 3 * HOUR },
    { id: "seen-passive", kind: "feed", status: "open", createdAt: now - 1 * HOUR, read: true },
    { id: "unseen-passive", kind: "feed", status: "open", createdAt: now - 10 * HOUR, read: false },
    {
      id: "unseen-offer",
      kind: "feed",
      status: "open",
      createdAt: now - 12 * HOUR,
      read: false,
      alert: { runId: "r1", offer: "Handle now" },
    },
    {
      id: "unseen-far-deadline",
      kind: "feed",
      status: "open",
      createdAt: now - 14 * HOUR,
      read: false,
      deadlineAt: now + 5 * DAY,
    },
    {
      id: "unseen-near-deadline",
      kind: "feed",
      status: "open",
      createdAt: now - 20 * HOUR,
      read: false,
      deadlineAt: now + 2 * HOUR,
    },
  ];

  const ranked = rankBoardItems(items, { now }).map((i) => i.id);
  assert.deepEqual(ranked, [
    "unseen-near-deadline",
    "unseen-far-deadline",
    "unseen-offer",
    "unseen-passive",
    "seen-passive",
    "past-due",
    "old-newer",
    "old-unread",
  ]);
  assert.equal(THREE_DAYS_MS, 72 * HOUR);

  // Visit-pinned readSnapshot prevents mid-visit jump when marking a card read.
  const readSnapshot = new Map(items.map((i) => [i.id, Boolean(i.read)]));
  const mutated = items.map((i) => (i.id === "unseen-near-deadline" ? { ...i, read: true } : i));
  const pinnedRanked = rankBoardItems(mutated, { now, readSnapshot }).map((i) => i.id);
  assert.deepEqual(pinnedRanked, ranked);

  // Deadline badge formatting.
  assert.deepEqual(formatDeadlineLabel(now - 3 * HOUR, now), { label: "Past due 3h", tone: "overdue" });
  assert.deepEqual(formatDeadlineLabel(now + 30 * 60 * 1000, now), { label: "Due in <1h", tone: "soon" });
  assert.deepEqual(formatDeadlineLabel(now + 2 * DAY, now), { label: "Due in 2d", tone: "soon" });
  assert.equal(formatDeadlineLabel(now + 10 * DAY, now)?.tone, "upcoming");
  assert.equal(formatDeadlineLabel(undefined, now), null);
});

test("Idea 14-day default expiresAt, daily ideas-retire workspaceOps with ledger inverse, optimistic lock, and Undo", (t) => {
  const { ws } = makeProactiveWorkspace(t);
  const baseNow = Date.now();

  // New idea gets default 14-day expiresAt.
  const freshIdea = ws.board.post("pip", { kind: "idea", title: "Draft onboarding tour", body: "Add a 3-step intro." });
  assert.ok(Number.isFinite(freshIdea.expiresAt));
  assert.ok(Math.abs(freshIdea.expiresAt - (freshIdea.createdAt + FOURTEEN_DAYS)) < 1000);

  // Expired idea.
  const expiredIdea = ws.board.post("pip", {
    kind: "idea",
    title: "Old seasonal checklist",
    body: "Check winter filters.",
    expiresAt: baseNow - HOUR,
  });

  // Linked task done idea.
  ws.state.tasks.push({ id: "task-done-1", title: "Ship patch", status: "done" });
  const taskDoneIdea = ws.board.post("pip", {
    kind: "idea",
    title: "Follow up on patch",
    body: "Verify release tag.",
    linkedTaskId: "task-done-1",
  });

  // Linked task cancelled idea.
  ws.state.tasks.push({ id: "task-cancel-1", title: "Canceled spike", status: "cancelled" });
  const taskCancelIdea = ws.board.post("pip", {
    kind: "idea",
    title: "Summarize canceled spike",
    body: "Wrap up notes.",
    linkedTaskId: "task-cancel-1",
  });

  // Linked calendar event already passed.
  const passedEventIdea = ws.board.post("pip", {
    kind: "idea",
    title: "Prep slides for standup",
    body: "Share sprint burn-down.",
    linkedEventAt: baseNow - 2 * HOUR,
  });

  // Legacy idea without expiresAt stays open and does not crash.
  const legacyIdea = {
    id: "idea-legacy-1",
    botId: "pip",
    kind: "idea",
    title: "Legacy idea without expiresAt",
    body: "Still open.",
    status: "open",
    createdAt: baseNow - 30 * DAY,
    updatedAt: baseNow - 30 * DAY,
    spaceId: freshIdea.spaceId,
  };
  ws.state.board.push(legacyIdea);

  const spaceBefore = ws.state.spaces.find((s) => s.id === freshIdea.spaceId);
  const touchedBefore = spaceBefore?.updatedAt;

  // Run daily ideas-retire pass.
  const res = ideasRetirePass.run({ ws, botId: "pip", now: baseNow + 1000 });
  assert.equal(res.applied.length, 4);
  assert.equal(res.skipped.length, 0);

  assert.equal(ws.state.board.find((i) => i.id === freshIdea.id).status, "open");
  assert.equal(ws.state.board.find((i) => i.id === legacyIdea.id).status, "open");
  assert.equal(ws.state.board.find((i) => i.id === expiredIdea.id).retiredReason, "expired");
  assert.equal(ws.state.board.find((i) => i.id === taskDoneIdea.id).retiredReason, "task_done");
  assert.equal(ws.state.board.find((i) => i.id === taskCancelIdea.id).retiredReason, "task_cancelled");
  assert.equal(ws.state.board.find((i) => i.id === passedEventIdea.id).retiredReason, "event_passed");

  // Quiet retirement does not bump space unread timestamps.
  assert.equal(ws.state.spaces.find((s) => s.id === freshIdea.spaceId)?.updatedAt, touchedBefore);

  // Ledger holds §7.4 workspaceOps inverses and promotedUpdatedAt.
  const ledger = readUpkeepLedger(ws, "pip");
  const retireRows = ledger.filter((r) => r.pass === "ideas-retire" && r.kind === "workspace-op" && r.op?.kind === "board-retire");
  assert.equal(retireRows.length, 4);
  for (const row of retireRows) {
    assert.deepEqual(row.inverse, { status: "open", retiredAt: null, retiredReason: null });
    assert.equal(typeof row.promotedUpdatedAt, "number");
  }

  // Optimistic lock skips stale expectedUpdatedAt.
  const staleOp = applyWorkspaceOps(
    ws,
    "pip",
    "ideas-retire",
    [
      {
        kind: "board-retire",
        id: freshIdea.id,
        expectedUpdatedAt: freshIdea.updatedAt - 999,
        patch: { status: "retired", retiredAt: baseNow, retiredReason: "expired" },
        inverse: { status: "open", retiredAt: null, retiredReason: null },
      },
    ],
    baseNow + 2000,
  );
  assert.equal(staleOp.applied.length, 0);
  assert.equal(staleOp.skipped.length, 1);
  assert.equal(ws.state.board.find((i) => i.id === freshIdea.id).status, "open");

  // Undo retired ideas via board.act(id, "reopen") restores open status and resists re-retirement.
  ws.board.act(expiredIdea.id, "reopen", { person: "owner" });
  ws.board.act(taskDoneIdea.id, "reopen", { person: "owner" });
  const restoredExpired = ws.state.board.find((i) => i.id === expiredIdea.id);
  const restoredTaskDone = ws.state.board.find((i) => i.id === taskDoneIdea.id);
  assert.equal(restoredExpired.status, "open");
  assert.equal(restoredExpired.retiredAt, undefined);
  assert.ok(restoredExpired.expiresAt > baseNow + 10 * DAY, "expired idea gets fresh 14d window on Undo");
  assert.equal(restoredTaskDone.status, "open");
  assert.equal(restoredTaskDone.autoRetirePaused, true);

  // Re-running ideas-retire immediately keeps undone ideas open.
  const rerun = ideasRetirePass.run({ ws, botId: "pip", now: baseNow + 5000 });
  assert.equal(rerun.applied.length, 0);
  assert.equal(ws.state.board.find((i) => i.id === expiredIdea.id).status, "open");
  assert.equal(ws.state.board.find((i) => i.id === taskDoneIdea.id).status, "open");
});

test("feed-taste.md stays within 1 KiB, omits transcript text and sensitive entries, injects into proactive owner prompt only, and travels in node-convert", async (t) => {
  const { team } = makeTeamWithAlice();
  const { ws, seen } = makeProactiveWorkspace(t, { team });

  // Rate board items, include sensitive item and a raw chat transcript quote.
  const good1 = ws.board.post("pip", { kind: "feed", title: "Compiler caching benchmark results", body: "2x faster incremental builds.", category: "Engineering" });
  ws.board.act(good1.id, "up");

  const noisy = ws.board.post("pip", { kind: "feed", title: "Daily crypto ticker roundup", body: "Prices moved 1%.", category: "Crypto" });
  ws.board.act(noisy.id, "down", "Too frequent");

  const sensitiveItem = ws.board.post("pip", { kind: "feed", title: "Doctor prescription blood test clinic note", body: "Health update.", category: "Medical" });
  ws.board.act(sensitiveItem.id, "up");

  const mainChat = ws.chat(ws.mainChat("pip", "owner"));
  mainChat.messages.push({
    role: "user",
    text: `RAW_TRANSCRIPT_SECRET_LINE discussing ${good1.id} verbatim`,
    time: Date.now(),
  });

  const passRes = feedTastePass.run({ ws, botId: "pip" });
  assert.equal(passRes.written, true);
  assert.ok(passRes.bytes > 0 && passRes.bytes <= FEED_TASTE_MAX_BYTES);

  const taste = readFeedTaste(ws, "pip");
  assert.ok(Buffer.byteLength(taste, "utf8") <= 1024);
  assert.equal(taste.includes("RAW_TRANSCRIPT_SECRET_LINE"), false, "no raw chat transcript text");
  assert.equal(/doctor|prescription|blood|medical/i.test(taste), false, "no sensitive entries");
  assert.ok(taste.includes("compiler") || taste.includes("benchmark"));
  assert.ok(taste.includes("1 discussed"));
  assert.ok(taste.includes("noisy or repetitive posts"));

  // Multi-byte UTF-8 truncation strictly respects the 1024-byte ceiling.
  const hugeUnicode = "🌟".repeat(400) + " feed taste summary";
  const written = writeFeedTaste(ws, "pip", hugeUnicode);
  assert.ok(Buffer.byteLength(written, "utf8") <= FEED_TASTE_MAX_BYTES);
  assert.ok(Buffer.byteLength(truncateUtf8Bytes(hugeUnicode, 1024), "utf8") <= 1024);

  // Restore realistic taste for prompt and node-convert checks.
  feedTastePass.run({ ws, botId: "pip" });
  const expectedTaste = readFeedTaste(ws, "pip");

  // Chat LIVE_PARTS never include feed-taste.md.
  assert.equal("feedTaste" in LIVE_PARTS, false);
  assert.equal("feed-taste" in LIVE_PARTS, false);

  // Proactive owner prompt includes <feed_taste>; member proactive prompt excludes it.
  ws.setPreferences({ proactive: { enabled: true } });
  ws.proactive.setBot("pip", {
    enabled: true,
    setUp: true,
    every: 15,
    sweepHours: 0,
    people: { owner: { on: true }, "member-alice": { on: true } },
  });
  ws.state.runs.unshift({
    id: "run-taste-owner",
    chatId: mainChat.id,
    scheduleId: 9,
    status: "Needs you",
    title: "Owner build warning",
    time: Date.now(),
    finished: Date.now(),
  });
  const ownerRoutine = ws.proactive.routine("pip", "owner");
  await dispatch(ws, ownerRoutine.chat, ownerRoutine.entry, "scheduled");
  assert.ok(seen.prompts.at(-1).includes("<feed_taste>"));
  assert.ok(seen.prompts.at(-1).includes("compiler") || seen.prompts.at(-1).includes("benchmark"));

  const aliceMain = ws.chat(ws.mainChat("pip", "member-alice"));
  ws.state.runs.unshift({
    id: "run-taste-alice",
    chatId: aliceMain.id,
    scheduleId: 9,
    status: "Needs you",
    title: "Alice build warning",
    time: Date.now(),
    finished: Date.now(),
  });
  const aliceRoutine = ws.proactive.routine("pip", "member-alice");
  await dispatch(ws, aliceRoutine.chat, aliceRoutine.entry, "scheduled");
  assert.equal(seen.prompts.at(-1).includes("<feed_taste>"), false, "member proactive prompt never gets owner feed-taste.md");

  // node-convert bundle exports, checksums, and imports memory/<botId>/feed-taste.md.
  const { payload, manifest } = exportBotBundle(ws, "pip", { serverId: "source-host", name: "Source" });
  assert.equal(payload.feedTaste, expectedTaste);

  const targetDir = tempDir(t);
  const targetWs = new Workspace(targetDir, fakeClient().client, () => {});
  t.after(() => {
    targetWs.feedUpkeep?.stop();
    targetWs.nodeHost?.close();
    targetWs.hostDispatch?.close();
  });
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  const payloadSha256 = createHash("sha256").update(raw).digest("hex");
  const peer = { serverId: "source-host", name: "Source", verify: async () => {} };
  const transferId = "xfer-c9-taste";
  await receiveMigration(targetWs, peer, "migrate.begin", {
    transferId,
    jobId: "job-c9",
    totalChunks: 1,
    totalBytes: raw.length,
    payloadSha256,
    manifest,
  });
  await receiveMigration(targetWs, peer, "migrate.chunk", {
    transferId,
    index: 0,
    data: raw.toString("base64"),
    sha256: payloadSha256,
  });
  const committed = await receiveMigration(targetWs, peer, "migrate.commit", { transferId });
  assert.ok(committed.targetBotId);
  assert.equal(committed.verification.contentSha256, manifest.contentSha256);
  assert.equal(readFeedTaste(targetWs, committed.targetBotId), expectedTaste);
});

test("older clients and legacy board items without new fields load and operate cleanly", (t) => {
  const dir = tempDir(t);
  // Write a pre-Continuity-9 workspace.json with no feedBriefs and no new board item fields.
  writeFileSync(
    join(dir, "workspace.json"),
    JSON.stringify({
      bots: [{ id: "pip", name: "Pip", role: "Helper", instructions: "Help.", face: "idle" }],
      chats: [],
      runs: [],
      board: [
        {
          id: "legacy-feed-1",
          botId: "pip",
          kind: "feed",
          title: "Legacy post",
          body: "No provenance, no deadlineAt.",
          status: "open",
          createdAt: Date.now() - HOUR,
          updatedAt: Date.now() - HOUR,
        },
        {
          id: "legacy-idea-1",
          botId: "pip",
          kind: "idea",
          title: "Legacy idea",
          body: "No expiresAt or linkedTaskId.",
          status: "open",
          createdAt: Date.now() - 20 * DAY,
          updatedAt: Date.now() - 20 * DAY,
        },
      ],
      settings: { autoSummarize: 0 },
    }),
  );

  const ws = new Workspace(dir, fakeClient().client, () => {});
  t.after(() => {
    ws.feedUpkeep?.stop();
    ws.nodeHost?.close();
    ws.hostDispatch?.close();
  });

  // Capability flag advertises feed-brief-v1 for newer clients while older clients ignore unknown fields.
  assert.equal(CAPABILITIES.includes("feed-brief-v1"), true);
  assert.equal(linkCapabilities(REMOTE_METHODS).includes("feed-brief-v1"), true);

  const items = ws.board.list("pip");
  assert.equal(items.length, 2);
  const feed = items.find((i) => i.id === "legacy-feed-1");
  const idea = items.find((i) => i.id === "legacy-idea-1");
  assert.equal(feed.provenance, undefined);
  assert.equal(feed.deadlineAt, undefined);
  assert.equal(idea.expiresAt, undefined);

  // Older actions work cleanly on legacy items.
  ws.board.act("legacy-feed-1", "read");
  ws.board.act("legacy-feed-1", "up");
  ws.board.act("legacy-idea-1", "done");
  assert.equal(ws.state.board.find((i) => i.id === "legacy-feed-1").read, true);
  assert.equal(ws.state.board.find((i) => i.id === "legacy-idea-1").status, "done");

  // Ranking handles legacy items missing deadlineAt and read flags.
  const ranked = rankBoardItems(items);
  assert.equal(ranked.length, 2);

  // Brief defaults to empty without throwing.
  assert.equal(ws.board.getFeedBrief("owner").text, "");
});
