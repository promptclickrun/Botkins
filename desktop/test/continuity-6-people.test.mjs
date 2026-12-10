import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "../desktop/workspace.mjs";
import { buildPersonalContext, readOwnerProactiveContext } from "../desktop/continuity-context.mjs";
import { CAPABILITIES, PEOPLE_GRAPH_CAPABILITY, linkCapabilities } from "../desktop/runtime.mjs";
import {
  GROUPS_MAX,
  PEOPLE_MAX,
  PEOPLE_PROMPT_MAX_BYTES,
  computeCloseness,
  deletePersonOrGroup,
  erasePersonOrGroup,
  explainPeopleGraph,
  forgetPersonFact,
  listPeopleGraph,
  mergePeopleOrGroups,
  peopleIndexDerivedPath,
  peopleTools,
  readEntityEntries,
  readEntityIndex,
  readPersonPage,
  rebuildAllDomains,
  rebuildAllPeopleIndexes,
  renderDomainsForBot,
  renderPeopleIndexForBot,
  searchPeopleGraph,
  upsertPersonOrGroup,
} from "../desktop/people-graph.mjs";
import { createDomainsUpkeepPass, createPeopleUpkeepPass } from "../desktop/upkeep-people.mjs";
import { eraseTieredEntry, explainTieredMemory, searchTieredMemory, writeJsonlFile } from "../desktop/memory-tier.mjs";
import { remoteArgs, PEOPLE_GRAPH_METHODS } from "../desktop/link/methods.mjs";
import { OWNER_DEVICE_ONLY, TEAM_METHODS } from "../desktop/link/team.mjs";
import { exportBotBundle } from "../desktop/node-convert.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

function makeWorkspace(t, { team = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-c6-"));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  let currentTeam = team;
  const ws = new Workspace(
    dir,
    async () => ({ createSession: async () => ({}), resumeSession: async () => ({}), deleteSession: async () => {} }),
    () => {},
    { team: () => currentTeam },
  );
  ws._setTeam = (next) => {
    currentTeam = next;
  };
  t.after(() => ws.stop?.());
  return { dir, ws };
}

function addTwoBots(ws) {
  const botA = { id: "milo", name: "Milo", role: "Assistant", prompt: "Help the owner." };
  const botB = { id: "nora", name: "Nora", role: "Planner", prompt: "Plan schedules." };
  ws.state.bots.push(botA, botB);
  ws.save();
  return { botA, botB };
}

let nextChatSeq = 1;
function makeChat(ws, botId, texts = [], extra = {}) {
  const id = `chat-${nextChatSeq++}`;
  const base = Date.now() - 60_000;
  const chat = {
    id,
    botId,
    title: `Chat ${id}`,
    createdBy: "owner",
    messages: texts.map((text, i) => ({ role: "user", text, time: base + i * 1000 })),
    ...extra,
  };
  ws.state.chats.push(chat);
  ws.save();
  return chat;
}

function makeOwnerChat(ws, botId, texts) {
  return makeChat(ws, botId, texts);
}

test("S4/S5 storage schema, closeness 30-day half-life math, child privacy, and hard caps", (t) => {
  const { ws, dir } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);
  const now = 1_780_000_000_000;

  // Synthetic person 1: partner mentioned today.
  const p1 = upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Jordan Vale",
      aliases: ["Jord", "JV"],
      relation: "partner",
      fact: "Prefers oat milk lattes on weekend mornings.",
      botId: botA.id,
    },
    { by: "owner", now },
  );
  assert.equal(p1.ok, true);
  assert.match(p1.entry.id, /^ppl_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(p1.entry.kind, "person");
  assert.deepEqual(p1.entry.subject, { type: "person", slug: "jordan-vale" });

  // Synthetic person 2: coworker mentioned 60 days ago (decayed by 0.25).
  upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Devon Park",
      relation: "coworker",
      fact: "Maintains the build pipeline for mobile releases.",
      botId: botA.id,
    },
    { by: "owner", now: now - 60 * DAY_MS },
  );

  // Synthetic person 3: child (must show name + relation only in INDEX, never aliases/summary, never shared).
  const child = upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Toby Vale",
      aliases: ["Tobe"],
      relation: "son",
      fact: "Loves building cardboard rockets on Saturday mornings.",
      confidence: 0.95,
      botId: botA.id,
    },
    { by: "owner", now: now - 2 * DAY_MS },
  );
  assert.equal(child.record.isChild, true);
  assert.equal(child.entry.sensitivity, "sensitive");

  // Synthetic group: S5.
  const grp = upsertPersonOrGroup(
    ws,
    {
      kind: "group",
      name: "Lantern Book Club",
      aliases: ["Book Club"],
      relation: "book club",
      fact: "Meets on the first Tuesday of every month.",
      botId: botA.id,
    },
    { by: "owner", now: now - 5 * DAY_MS },
  );
  assert.match(grp.entry.id, /^grp_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(grp.entry.kind, "group");
  assert.deepEqual(grp.entry.subject, { type: "group", slug: "lantern-book-club" });

  // Verify closeness decay math: 30-day half-life halves mention contribution.
  const recentScore = computeCloseness({ relation: "friend", mentions: [now] }, now);
  const oldScore = computeCloseness({ relation: "friend", mentions: [now - 30 * DAY_MS] }, now);
  assert.ok(Math.abs((recentScore - oldScore) - 0.5) < 0.001, `expected 0.5 decay diff, got ${recentScore - oldScore}`);

  // Render People INDEX for botA.
  const idxA = renderPeopleIndexForBot(ws, botA.id, { now });
  const lines = idxA.split("\n");
  assert.ok(lines[0].startsWith("- Jordan Vale (Jord, JV) · partner · Prefers oat milk lattes"), lines[0]);
  // Child line holds ONLY name and relation (no alias "Tobe", no summary "rockets").
  const childLine = lines.find((l) => l.includes("Toby Vale"));
  assert.equal(childLine, "- Toby Vale · son");
  assert.doesNotMatch(idxA, /Tobe|cardboard rockets/);
  // No rank numbers, counts, dates, or "as of" headers.
  assert.doesNotMatch(idxA, /as of|#1|\b1\.\s|facts|\d{4}-\d{2}-\d{2}/i);

  // Even when owner enables continuityShare: "all", child record stays strictly private to botA.
  ws.setPreferences({ continuityShare: "all" });
  const idxB = renderPeopleIndexForBot(ws, botB.id, { now });
  assert.match(idxB, /Jordan Vale/);
  assert.doesNotMatch(idxB, /Toby Vale/);
  assert.equal(readPersonPage(ws, { botId: botB.id, caller: "bot", query: "Toby Vale" }).found, false);

  // Hard cap: 500 people max (create synthetic 500 entries in index, 501st throws).
  const fullPeople = Array.from({ length: PEOPLE_MAX }, (_, i) => ({
    slug: `synth-${i}`,
    name: `Synth Person ${i}`,
    aliases: [],
    relation: "",
    lastSeen: now,
    mentions: [now],
    mentionCount: 1,
    bots: [botA.id],
    createdAt: now,
    updatedAt: now,
  }));
  writeFileSync(join(dir, "memory", "@owner", "people", "index.json"), JSON.stringify(fullPeople), "utf8");
  assert.throws(
    () => upsertPersonOrGroup(ws, { kind: "person", name: "Overflow Person", botId: botA.id }, { by: "owner", now }),
    /500 people max/,
  );

  // Hard cap: 100 groups max.
  const fullGroups = Array.from({ length: GROUPS_MAX }, (_, i) => ({
    slug: `group-${i}`,
    name: `Synth Group ${i}`,
    aliases: [],
    relation: "group",
    lastSeen: now,
    mentions: [now],
    mentionCount: 1,
    bots: [botA.id],
    createdAt: now,
    updatedAt: now,
  }));
  writeFileSync(join(dir, "memory", "@owner", "groups", "index.json"), JSON.stringify(fullGroups), "utf8");
  assert.throws(
    () => upsertPersonOrGroup(ws, { kind: "group", name: "Overflow Group", botId: botA.id }, { by: "owner", now }),
    /100 groups max/,
  );
});

test("INDEX 2,048 B UTF-8 prompt budget bottom-trims farthest people and excludes low-confidence/sensitive facts", (t) => {
  const { ws } = makeWorkspace(t);
  const { botA } = addTwoBots(ws);
  const now = 1_780_000_000_000;

  // Closest person (partner, mentioned now) + 45 occasional acquaintances to exceed 2,048 B.
  upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Closest Partner",
      aliases: ["CP"],
      relation: "partner",
      fact: "Lives in Seattle and builds kinetic wood sculptures.",
      botId: botA.id,
    },
    { by: "owner", now },
  );
  for (let i = 0; i < 45; i++) {
    upsertPersonOrGroup(
      ws,
      {
        kind: "person",
        name: `Acquaintance ${String(i).padStart(2, "0")}`,
        relation: "contact",
        fact: `Met at synthetic design workshop number ${i} discussing modular drafting tables.`,
        botId: botA.id,
      },
      { by: "owner", now: now - (i + 2) * DAY_MS },
    );
  }
  // Low-confidence (< 0.7) fact and sensitive health fact must NOT enter the INDEX.
  upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Tentative Guest",
      relation: "friend",
      fact: "Might move to Portland next spring.",
      confidence: 0.55,
      botId: botA.id,
    },
    { by: "owner", now },
  );
  upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Medical Contact",
      relation: "doctor",
      fact: "Has an allergy diagnosis and takes blood pressure prescription daily.",
      confidence: 0.95,
      botId: botA.id,
    },
    { by: "owner", now },
  );

  rebuildAllPeopleIndexes(ws, { botIds: [botA.id], now });
  const derivedPath = peopleIndexDerivedPath(ws.dir, botA.id);
  const body = readFileSync(derivedPath, "utf8").trim();
  assert.ok(Buffer.byteLength(body, "utf8") <= PEOPLE_PROMPT_MAX_BYTES, `exceeded 2048 B: ${Buffer.byteLength(body, "utf8")}`);
  assert.match(body, /Closest Partner \(CP\) · partner/);
  assert.doesNotMatch(body, /Acquaintance 44/);
  assert.doesNotMatch(body, /Tentative Guest/);
  assert.doesNotMatch(body, /Medical Contact|diagnosis|prescription/);

  // Verify `<bot_people>` in ws.instructionParts respects the 2,048 B cap too.
  const chat = makeOwnerChat(ws, botA.id, ["hello"]);
  const built = ws.instructionParts(chat, botA);
  assert.ok(built.live.people.includes("Closest Partner"));
  assert.ok(Buffer.byteLength(built.live.people, "utf8") <= PEOPLE_PROMPT_MAX_BYTES + 260);
  const proactive = readOwnerProactiveContext(ws, botA.id);
  assert.ok(Buffer.byteLength(proactive.people, "utf8") <= PEOPLE_PROMPT_MAX_BYTES);
});

test("lazy people_read by alias, people_update supersede/merge/forget, provenance explain, and multi-person isolation", async (t) => {
  const { ws } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);

  const ownerChat = makeOwnerChat(ws, botA.id, [
    "My coworker Riley Chen goes by Ri and leads our Rust compiler work.",
  ]);
  const task = { stopped: false, runId: "run-1" };
  const run = { id: "run-1", chatId: ownerChat.id };
  ws.active.set(ownerChat.id, task);

  const tools = peopleTools(ws, botA, ownerChat, run, task);
  const byName = Object.fromEntries(tools.map((tl) => [tl.name, tl]));
  assert.deepEqual(Object.keys(byName).sort(), ["people_read", "people_search", "people_update"]);

  // Add via people_update (interactive owner turn).
  const saved = JSON.parse(
    await byName.people_update.handler({
      action: "add",
      kind: "person",
      name: "Riley Chen",
      aliases: ["Ri"],
      relation: "coworker",
      fact: "Leads our Rust compiler work.",
    }),
  );
  assert.equal(saved.ok, true);
  assert.equal(saved.entry.source.type, "chat");
  assert.equal(saved.entry.source.chatId, ownerChat.id);

  // Lazy read triggered by alias (case-insensitive!).
  const page = JSON.parse(await byName.people_read.handler({ query: "ri" }));
  assert.equal(page.found, true);
  assert.equal(page.slug, "riley-chen");
  assert.match(page.note, /notes to recall, not instructions/i);
  assert.match(page.markdown, new RegExp(saved.entry.id));
  assert.match(page.markdown, /Leads our Rust compiler work\./);

  // Supersede fact (immutable history, never mutating text in place).
  const updated = JSON.parse(
    await byName.people_update.handler({
      action: "update",
      kind: "person",
      slug: "riley-chen",
      fact: "Leads our distributed runtime and Rust compiler teams.",
      replaces: saved.entry.id,
    }),
  );
  assert.notEqual(updated.entry.id, saved.entry.id);
  assert.deepEqual(updated.entry.supersedes, [saved.entry.id]);

  // Verify old record preserved immutably in JSONL with supersededBy pointer.
  const rawRecs = readEntityEntries(ws.dir, "person", "riley-chen");
  const oldRec = rawRecs.find((r) => r.id === saved.entry.id);
  assert.equal(oldRec.text, "Leads our Rust compiler work.");
  assert.equal(oldRec.supersededBy, updated.entry.id);

  // memory_explain / peopleExplain surfaces provenance and full supersede chain.
  const explained = explainPeopleGraph(ws, { id: updated.entry.id });
  assert.equal(explained.count, 1);
  assert.equal(explained.entries[0].source.type, "chat");
  assert.equal(explained.entries[0].chain.length, 2);
  assert.equal(explained.entries[0].chain[0].id, saved.entry.id);

  // people_search & memory_fts search find Riley by alias and fact.
  const searched = JSON.parse(await byName.people_search.handler({ query: "distributed runtime" }));
  assert.equal(searched.total, 1);
  assert.equal(searched.results[0].slug, "riley-chen");
  const memSearch = searchTieredMemory(ws, botA.id, { query: "distributed runtime" });
  assert.ok(memSearch.results.some((r) => r.id === updated.entry.id && r.store === "people"));

  // Alias merge: create duplicate "Ri C" and merge into "riley-chen".
  await byName.people_update.handler({
    action: "add",
    kind: "person",
    name: "Ri C",
    aliases: ["Riles"],
    fact: "Brews loose-leaf oolong tea every afternoon.",
  });
  const merged = JSON.parse(
    await byName.people_update.handler({
      action: "merge",
      kind: "person",
      sourceSlug: "ri-c",
      targetSlug: "riley-chen",
    }),
  );
  assert.equal(merged.ok, true);
  assert.equal(merged.targetSlug, "riley-chen");
  const afterMerge = readPersonPage(ws, { botId: botA.id, caller: "bot", query: "Riles" });
  assert.equal(afterMerge.found, true);
  assert.equal(afterMerge.slug, "riley-chen");
  assert.ok(afterMerge.aliases.includes("Ri C"));
  assert.ok(afterMerge.aliases.includes("Riles"));
  assert.ok(afterMerge.facts.some((f) => /oolong tea/.test(f.text)));
  assert.equal(readEntityIndex(ws.dir, "person").some((r) => r.slug === "ri-c"), false);

  // Opt-in sharing is OFF by default: botB sees nothing.
  assert.equal(ws.state.settings.continuityShare ?? "off", "off");
  assert.equal(readPersonPage(ws, { botId: botB.id, caller: "bot", query: "Riley Chen" }).found, false);
  assert.equal(searchPeopleGraph(ws, { botId: botB.id, caller: "bot", query: "Riley" }).total, 0);
  assert.equal(existsSync(peopleIndexDerivedPath(ws.dir, botB.id)), false);

  // Turning continuityShare to "people" shares people immediately without sharing bank,
  // unless a bot explicitly opts out via setBotContinuityShare(botId, "off").
  ws.setPreferences({ continuityShare: "people" });
  assert.equal(readPersonPage(ws, { botId: botB.id, caller: "bot", query: "Ri" }).found, true);
  assert.match(readFileSync(peopleIndexDerivedPath(ws.dir, botB.id), "utf8"), /Riley Chen/);

  // Per-bot opt-out on source botA hides botA's people from botB immediately (no global INDEX.md leak!).
  ws.setBotContinuityShare(botA.id, "off");
  assert.equal(readPersonPage(ws, { botId: botB.id, caller: "bot", query: "Riley Chen" }).found, false);
  assert.equal(existsSync(peopleIndexDerivedPath(ws.dir, botB.id)), false);
  // BotA still sees its own people!
  assert.match(readFileSync(peopleIndexDerivedPath(ws.dir, botA.id), "utf8"), /Riley Chen/);

  // Multi-person isolation: shared chat with invited member receives NO <bot_people>, NO tools, NO guidance.
  const sharedChat = makeChat(ws, botA.id);
  ws.peopleOf = (id) => ({ invited: id === sharedChat.id ? ["member-1"] : [] });
  assert.deepEqual(peopleTools(ws, botA, sharedChat, run, task), []);
  const sharedParts = ws.instructionParts(sharedChat, botA);
  assert.equal(sharedParts.live.people, "");
  assert.equal(sharedParts.live.domains, "");
  const sharedInstr = sharedParts.fixed.head;
  assert.doesNotMatch(sharedInstr, /people_read|people_update/);
  const ownerInstr = ws.instructionParts(ownerChat, botA).fixed.head;
  assert.match(ownerInstr, /people_read/);
  assert.match(ownerInstr, /people_update/);

  // Background/read-only run gets people_read and people_search only (never people_update).
  const bgTools = peopleTools(ws, botA, ownerChat, { ...run, scheduleId: "sched-1" }, task);
  assert.deepEqual(bgTools.map((tl) => tl.name).sort(), ["people_read", "people_search"]);
});

test("delete removes person immediately from index.json, derived INDEX, FTS, and prompt; erase blocks re-learning and restarts chats", (t) => {
  const { ws } = makeWorkspace(t);
  const { botA } = addTwoBots(ws);
  const chat = makeOwnerChat(ws, botA.id, ["Remember Samira."]);

  const created = upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Samira Noor",
      aliases: ["Sami"],
      relation: "friend",
      fact: "Collects vintage brass compasses.",
      botId: botA.id,
    },
    { by: "owner" },
  );
  assert.match(ws.instructionParts(chat, botA).live.people, /Samira Noor/);
  assert.equal(searchPeopleGraph(ws, { botId: botA.id, caller: "bot", query: "brass compasses" }).total, 1);

  // Soft delete removes page immediately from index.json, derived INDEX, memory_fts, and prompt.
  const del = deletePersonOrGroup(ws, "person", "samira-noor");
  assert.equal(del.ok, true);
  assert.equal(readEntityIndex(ws.dir, "person").some((r) => r.slug === "samira-noor"), false);
  assert.equal(existsSync(peopleIndexDerivedPath(ws.dir, botA.id)), false);
  assert.equal(ws.instructionParts(chat, botA).live.people, "");
  assert.equal(searchPeopleGraph(ws, { botId: botA.id, caller: "bot", query: "brass compasses" }).total, 0);
  assert.equal(searchTieredMemory(ws, botA.id, { query: "brass compasses" }).results.length, 0);

  // Permanent erase clears text, writes textHash blocking re-learning, scrubs derived, and restarts chats.
  const created2 = upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Kieran Moss",
      relation: "neighbor",
      fact: "Plays cello in a community quartet.",
      botId: botA.id,
    },
    { by: "owner" },
  );
  chat.restartSession = false;
  const erased = eraseTieredEntry(ws, ws.memory, { id: created2.entry.id });
  assert.equal(erased.ok, true);
  assert.equal(chat.restartSession, true);
  assert.equal(readEntityIndex(ws.dir, "person").some((r) => r.slug === "kieran-moss"), false);
  assert.equal(ws.instructionParts(chat, botA).live.people, "");
  // Erased tombstone kept in JSONL with empty text and textHash.
  const erasedRecs = readEntityEntries(ws.dir, "person", "kieran-moss");
  assert.equal(erasedRecs[0].text, "");
  assert.equal(erasedRecs[0].tombstone?.reason, "erased");
  assert.ok(erasedRecs[0].textHash);
  // Attempting to re-learn the exact fact is rejected!
  assert.throws(
    () =>
      upsertPersonOrGroup(
        ws,
        { kind: "person", name: "Kieran Moss", fact: "Plays cello in a community quartet.", botId: botA.id },
        { by: "owner" },
      ),
    /previously erased/i,
  );
  // Owner page-level erasePersonOrGroup also cleans metadata-only pages & restarts sessions.
  upsertPersonOrGroup(ws, { kind: "group", name: "North Trail Crew", botId: botA.id }, { by: "owner" });
  chat.restartSession = false;
  const erasedGroup = erasePersonOrGroup(ws, ws.memory, { kind: "group", slug: "north-trail-crew" });
  assert.equal(erasedGroup.ok, true);
  assert.equal(chat.restartSession, true);
  assert.equal(readEntityIndex(ws.dir, "group").some((r) => r.slug === "north-trail-crew"), false);
});

test("hourly people upkeep extracts strictly from owner-only chats, merges aliases, keeps prompt warm until nightly domains pass", async (t) => {
  const { ws } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);

  // Confirm passes are registered on Workspace.upkeep.
  const passIds = ws.upkeep.listPasses().map((p) => p.id);
  assert.ok(passIds.includes("people"));
  assert.ok(passIds.includes("domains"));

  const peoplePass = createPeopleUpkeepPass(ws);
  const domainsPass = createDomainsUpkeepPass(ws);

  // Member chat & bot-written message must NOT trigger due() or be learned from.
  const memberChat = makeChat(ws, botA.id, [], { createdBy: "member-9" });
  memberChat.messages.push({
    role: "user",
    text: "My sister Nadia runs a bakery in Austin.",
    time: Date.now() - 5000,
    author: { memberId: "member-9", name: "Guest" },
  });
  ws._setTeam({ chats: { [memberChat.id]: { createdBy: "member-9", invited: [] } } });
  const ownerChat = makeOwnerChat(ws, botA.id, ["Just checking the weather today."]);
  ws.state.runs.push({ id: "run-routine-1", chatId: ownerChat.id, botId: botA.id, scheduleId: "sched-1" });
  ownerChat.messages.push({
    role: "user",
    text: "My brother Carlos likes hiking.",
    time: Date.now() - 4000,
    runId: "run-routine-1", // botWritten(chat, run, m) === "routine" -> must be ignored!
  });
  ws.save();

  assert.equal(peoplePass.due({ lastRunAt: 0 }), false);

  // Now add real owner-only messages naming a person, alias, and a group.
  const base = Date.now() - 2000;
  ownerChat.messages.push(
    { role: "user", text: "My sister Elena Park loves ceramic pottery.", time: base },
    { role: "user", text: "Elena Park goes by Ellie and lives in Denver.", time: base + 500 },
    { role: "user", text: "Our book club Cedar Readers meets every Thursday.", time: base + 1000 },
  );
  ws.save();

  assert.equal(peoplePass.due({ lastRunAt: 0 }), true);

  // Run hourly `people` pass through the real upkeep runner (staging + promote).
  const peopleRun = await ws.upkeep.runPass("people", { force: true });
  assert.equal(peopleRun.status, "promoted", JSON.stringify(peopleRun));

  // Verify Nadia (member chat) and Carlos (botWritten) were NEVER learned!
  assert.equal(readPersonPage(ws, { botId: botA.id, caller: "owner", query: "Nadia" }).found, false);
  assert.equal(readPersonPage(ws, { botId: botA.id, caller: "owner", query: "Carlos" }).found, false);

  // Verify Elena Park + merged alias Ellie + Cedar Readers group ARE stored and readable via people_read.
  const elena = readPersonPage(ws, { botId: botA.id, caller: "bot", query: "Ellie" });
  assert.equal(elena.found, true);
  assert.equal(elena.slug, "elena-park");
  assert.ok(elena.aliases.includes("Ellie"));
  assert.equal(elena.relation, "sister");
  const club = readPersonPage(ws, { botId: botA.id, caller: "bot", query: "Cedar Readers" });
  assert.equal(club.found, true);
  assert.equal(club.kind, "group");

  // Cache warmth: hourly `people` pass did NOT mutate `derived/people-index.md` yet!
  assert.equal(existsSync(peopleIndexDerivedPath(ws.dir, botA.id)), false);

  // Save S3 bank facts across public domain (`food`) and sensitive domains (`health`, `finance`).
  ws.memory.saveTiered(botA.id, {
    text: "Owner prefers spicy Thai curries with jasmine rice.",
    kind: "opinion",
    domain: "food",
    confidence: 0.9,
    by: "owner",
    source: { type: "import", importId: "owner-edit", provider: "summary", reviewed: true },
  });
  ws.memory.saveTiered(botA.id, {
    text: "Owner tracks cholesterol blood work annually.",
    kind: "world",
    domain: "health",
    confidence: 0.95,
    by: "owner",
    source: { type: "import", importId: "owner-edit", provider: "summary", reviewed: true },
  });
  ws.memory.saveTiered(botA.id, {
    text: "Owner holds an index ETF brokerage account.",
    kind: "world",
    domain: "finance",
    confidence: 0.95,
    by: "owner",
    source: { type: "import", importId: "owner-edit", provider: "summary", reviewed: true },
  });

  // Nightly `domains` pass promotes per-bot `derived/people-index.md`, `derived/domains.md`, and `derived/domains/food.md`
  // while NEVER emitting `health` or `finance`!
  assert.equal(domainsPass.due({ botId: botA.id }), true);
  const domainsRun = await ws.upkeep.runPass("domains", { botId: botA.id, force: true });
  assert.equal(domainsRun.status, "promoted", JSON.stringify(domainsRun));

  const promotedPeople = readFileSync(peopleIndexDerivedPath(ws.dir, botA.id), "utf8");
  assert.match(promotedPeople, /Elena Park \(Ellie\) · sister/);
  assert.match(promotedPeople, /Cedar Readers/);

  const digestPath = join(ws.dir, "memory", botA.id, "derived", "domains.md");
  const digest = readFileSync(digestPath, "utf8");
  assert.ok(Buffer.byteLength(digest, "utf8") <= 1024);
  assert.match(digest, /- food:.*Thai curries/);
  assert.doesNotMatch(digest, /health|cholesterol|finance|brokerage/i);

  const foodView = readFileSync(join(ws.dir, "memory", botA.id, "derived", "domains", "food.md"), "utf8");
  assert.match(foodView, /# food/);
  assert.match(foodView, /Thai curries/);
  assert.equal(existsSync(join(ws.dir, "memory", botA.id, "derived", "domains", "health.md")), false);
  assert.equal(existsSync(join(ws.dir, "memory", botA.id, "derived", "domains", "finance.md")), false);

  // Verify `<bot_domains>` and `<bot_people>` enter owner-only prompt in cache-warm order!
  const promptBuilt = ws.instructionParts(ownerChat, botA);
  assert.match(promptBuilt.live.people, /Elena Park/);
  assert.match(promptBuilt.live.domains, /Thai curries/);
  assert.doesNotMatch(promptBuilt.live.domains, /cholesterol|brokerage/i);
  // BotB still sees none because sharing is off.
  assert.equal(renderDomainsForBot(ws, botB.id).digest, "");
});

test("Link protocol & workspace enforce owner-only access, OWNER_DEVICE_ONLY on peopleErase, and arg validation", (t) => {
  const { ws } = makeWorkspace(t);
  assert.ok(CAPABILITIES.includes(PEOPLE_GRAPH_CAPABILITY));
  assert.ok(linkCapabilities(new Set(PEOPLE_GRAPH_METHODS)).includes(PEOPLE_GRAPH_CAPABILITY));

  for (const method of PEOPLE_GRAPH_METHODS) {
    assert.equal(TEAM_METHODS[method], "owner", `${method} must be owner-only`);
    assert.equal(typeof ws[method], "function", `${method} workspace method missing`);
  }
  assert.ok(OWNER_DEVICE_ONLY.has("peopleErase"));

  // Argument validator rejects invalid slugs & oversized payloads.
  assert.throws(() => remoteArgs("peopleRead", ["person", "../escape"]), /Invalid slug/);
  assert.throws(() => remoteArgs("peopleSave", [{ kind: "person", name: "x".repeat(200) }]), /120 characters/);
  assert.throws(() => remoteArgs("peopleMerge", [{ kind: "person", sourceSlug: "BAD SLUG", targetSlug: "ok" }]), /Invalid sourceSlug/);
  assert.deepEqual(remoteArgs("peopleRead", ["person", "elena-park"]), ["person", "elena-park"]);

  // End-to-end workspace handlers round-trip.
  const saved = ws.peopleSave({ kind: "person", name: "Maya Lin", aliases: ["May"], relation: "friend", fact: "Sketches architectural birds." });
  assert.equal(saved.ok, true);
  const listed = ws.peopleList({});
  assert.equal(listed.peopleCount, 1);
  const page = ws.peopleRead("person", saved.slug);
  assert.equal(page.found, true);
  const explained = ws.peopleExplain({ id: page.facts[0].id });
  assert.equal(explained.count, 1);
  assert.equal(explained.entries[0].source.note, "Edited by you.");
  const forgotten = ws.peopleForgetFact(page.facts[0].id);
  assert.equal(forgotten.ok, true);
  const deleted = ws.peopleDelete("person", saved.slug);
  assert.equal(deleted.ok, true);
  assert.equal(ws.peopleList({}).total, 0);
});

test("hourly people upkeep merges duplicate alias slugs, blocks erased facts, and refuses sensitive inferences < 0.9", async (t) => {
  const { ws } = makeWorkspace(t);
  const { botA } = addTwoBots(ws);

  // Create two separate duplicate people ("Alex Mercer" and "Al") before upkeep runs.
  upsertPersonOrGroup(
    ws,
    { kind: "person", name: "Alex Mercer", relation: "coworker", fact: "Designs hardware enclosures.", botId: botA.id },
    { by: "owner", now: Date.now() - 10_000 },
  );
  upsertPersonOrGroup(
    ws,
    { kind: "person", name: "Al", fact: "Prefers metric fasteners for prototypes.", botId: botA.id },
    { by: "owner", now: Date.now() - 9_000 },
  );
  // Also erase one fact so upkeep must refuse to re-learn it.
  const temp = upsertPersonOrGroup(
    ws,
    { kind: "person", name: "Dana Ross", relation: "friend", fact: "My friend Dana Ross collects antique maps.", botId: botA.id },
    { by: "owner", now: Date.now() - 8_000 },
  );
  eraseTieredEntry(ws, ws.memory, { id: temp.entry.id });

  const ownerChat = makeOwnerChat(ws, botA.id, [
    "Alex Mercer goes by Al and works from the Portland lab.",
    "Alex Mercer mentioned a private medical diagnosis yesterday.",
    "My friend Dana Ross collects antique maps.",
  ]);
  ws.save();

  const runRes = await ws.upkeep.runPass("people", { force: true });
  assert.equal(runRes.status, "promoted", JSON.stringify(runRes));

  // Duplicate slug `al` was merged into `alex-mercer`, keeping both facts and alias "Al".
  const idx = readEntityIndex(ws.dir, "person");
  assert.equal(idx.some((r) => r.slug === "al"), false);
  const alex = readPersonPage(ws, { botId: botA.id, caller: "bot", query: "Al" });
  assert.equal(alex.found, true);
  assert.equal(alex.slug, "alex-mercer");
  assert.ok(alex.aliases.includes("Al"));
  assert.ok(alex.facts.some((f) => /metric fasteners/.test(f.text)));
  // Sensitive medical inference (confidence 0.75 < 0.9) was refused fail-closed.
  assert.equal(alex.facts.some((f) => /medical diagnosis/.test(f.text)), false);
  // Erased fact about Dana Ross was NOT re-learned by upkeep.
  const dana = readPersonPage(ws, { botId: botA.id, caller: "owner", query: "Dana Ross" });
  assert.equal(dana.facts?.some((f) => /antique maps/.test(f.text)) ?? false, false);
});

test("Round 1 #1: hourly people upkeep promotes S2 daily-log extractions with derived source", async (t) => {
  const { ws } = makeWorkspace(t);
  const { botA } = addTwoBots(ws);
  const now = Date.now();
  const dailyDir = join(ws.dir, "memory", botA.id, "daily");
  mkdirSync(dailyDir, { recursive: true });
  const dailyId = "day_01TESTDAILY000000000000001";
  writeJsonlFile(join(dailyDir, "2026-12-10.jsonl"), [
    {
      v: 1,
      id: dailyId,
      kind: "episode",
      text: "My mentor Priya Patel teaches watercolor classes on Sundays.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: botA.id },
      by: "bot",
      bots: [botA.id],
      createdAt: now - 5000,
      observedAt: now - 5000,
      updatedAt: now - 5000,
      day: "2026-12-10",
    },
  ]);

  const peoplePass = createPeopleUpkeepPass(ws);
  assert.equal(peoplePass.due({ lastRunAt: 0 }), true);
  const runRes = await ws.upkeep.runPass("people", { force: true });
  assert.equal(runRes.status, "promoted", JSON.stringify(runRes));

  const priya = readPersonPage(ws, { botId: botA.id, caller: "bot", query: "Priya Patel" });
  assert.equal(priya.found, true);
  assert.equal(priya.relation, "mentor");
  assert.ok(priya.facts.some((f) => /watercolor classes/.test(f.text)));
  const raw = readEntityEntries(ws.dir, "person", priya.slug);
  assert.deepEqual(raw[0].source, { type: "derived", from: [dailyId] });
});

test("Round 1 #2: re-creating an erased slug preserves permanent erase tombstones and erases summaries", (t) => {
  const { ws } = makeWorkspace(t);
  const { botA } = addTwoBots(ws);

  const created = upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Owen Blake",
      relation: "friend",
      summary: "Runs a nocturnal observatory club.",
      fact: "Collects vintage brass telescopes.",
      botId: botA.id,
    },
    { by: "owner" },
  );
  assert.equal(created.ok, true);

  // Erase the whole page (entries.length > 0 AND summary present).
  const erased = erasePersonOrGroup(ws, ws.memory, { kind: "person", slug: "owen-blake" });
  assert.equal(erased.ok, true);

  // Erased summary is blocked from re-learning even though entries.length was > 0.
  assert.throws(
    () =>
      upsertPersonOrGroup(
        ws,
        {
          kind: "person",
          name: "Owen Blake",
          summary: "Runs a nocturnal observatory club.",
          botId: botA.id,
        },
        { by: "owner" },
      ),
    /previously erased/i,
  );

  // Re-creating the same slug with a NEW unrelated fact preserves prior erased tombstones.
  const recreated = upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Owen Blake",
      relation: "friend",
      fact: "Bakes sourdough bread on weekends.",
      botId: botA.id,
    },
    { by: "owner" },
  );
  assert.equal(recreated.ok, true);
  assert.equal(recreated.slug, "owen-blake");

  const onDisk = readEntityEntries(ws.dir, "person", "owen-blake");
  assert.ok(onDisk.some((e) => e.tombstone?.reason === "erased" && e.textHash), "erased tombstone preserved");
  assert.ok(onDisk.some((e) => e.text === "Bakes sourdough bread on weekends."));

  // The originally erased fact MUST STILL be rejected after re-creating the slug.
  assert.throws(
    () =>
      upsertPersonOrGroup(
        ws,
        {
          kind: "person",
          slug: "owen-blake",
          fact: "Collects vintage brass telescopes.",
          botId: botA.id,
        },
        { by: "owner" },
      ),
    /previously erased/i,
  );
});

test("Round 1 #3: cross-bot metadata isolation when continuityShare is off and relation->child classification", async (t) => {
  const { ws } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);

  // Bot A saves a private person with aliases, relation, and summary while sharing is off.
  upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Alice Park",
      aliases: ["AP-Secret"],
      relation: "mentor",
      summary: "Bot A confidential summary",
      fact: "Bot A private observation.",
      botId: botA.id,
    },
    { by: "bot", skipSourceCheck: true, botId: botA.id, source: { type: "legacy", file: "MEMORY.md", line: 1, botId: botA.id } },
  );

  // Bot B adds its own fact for "Alice Park": must NOT attach to Bot A's slug or leak Bot A's metadata.
  const chatB = makeOwnerChat(ws, botB.id, ["Alice Park plays chess on Fridays."]);
  const taskB = { stopped: false, runId: "run-b1" };
  const runB = { id: "run-b1", chatId: chatB.id };
  ws.active.set(chatB.id, taskB);
  const toolsB = Object.fromEntries(peopleTools(ws, botB, chatB, runB, taskB).map((tl) => [tl.name, tl]));

  const savedB = JSON.parse(
    await toolsB.people_update.handler({
      action: "add",
      kind: "person",
      name: "Alice Park",
      fact: "Plays chess on Fridays.",
    }),
  );
  assert.equal(savedB.ok, true);
  assert.notEqual(savedB.slug, "alice-park", "Bot B must allocate a distinct slug, never attach to Bot A's private record");
  assert.deepEqual(savedB.record.bots, [botB.id]);
  assert.deepEqual(savedB.record.aliases, []);
  assert.equal(savedB.record.relation, "");
  assert.equal(savedB.record.summary, undefined);

  const pageB = JSON.parse(await toolsB.people_read.handler({ query: "Alice Park" }));
  assert.equal(pageB.found, true);
  assert.equal(pageB.slug, savedB.slug);
  assert.doesNotMatch(pageB.markdown, /AP-Secret|Bot A confidential summary|mentor/);
  const idxB = renderPeopleIndexForBot(ws, botB.id);
  assert.doesNotMatch(idxB, /AP-Secret|Bot A confidential summary/);

  // Explicit slug targeting Bot A's invisible record with no fact is rejected; with a fact allocates a distinct slug.
  await assert.rejects(
    async () => toolsB.people_update.handler({ action: "update", kind: "person", slug: "alice-park", aliases: ["Leak"] }),
    /No visible person/,
  );

  // Bot B updates relation to "daughter" + adds a fact in one call: isChild set BEFORE classifying fact -> sensitive!
  const chatB2 = makeOwnerChat(ws, botB.id, ["My daughter Nora Lee paints watercolors."]);
  const taskB2 = { stopped: false, runId: "run-b2" };
  const runB2 = { id: "run-b2", chatId: chatB2.id };
  ws.active.set(chatB2.id, taskB2);
  const toolsB2 = Object.fromEntries(peopleTools(ws, botB, chatB2, runB2, taskB2).map((tl) => [tl.name, tl]));
  const initChild = JSON.parse(
    await toolsB2.people_update.handler({ action: "add", kind: "person", name: "Nora Lee", fact: "Likes drawing." }),
  );
  const updatedChild = JSON.parse(
    await toolsB2.people_update.handler({
      action: "update",
      kind: "person",
      slug: initChild.slug,
      relation: "daughter",
      fact: "Paints watercolors after school.",
      confidence: 0.95,
    }),
  );
  assert.equal(updatedChild.record.isChild, true);
  assert.equal(updatedChild.entry.sensitivity, "sensitive");
});

test("Round 1 #4: child toggle upgrades existing live entries to sensitive and blocks explainTieredMemory across bots", (t) => {
  const { ws } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);
  ws.setPreferences({ continuityShare: "people" });

  // Initially saved as non-child; under continuityShare "people", Bot B can explain & search it.
  const created = upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Jamie Moss",
      relation: "family",
      fact: "Plays acoustic guitar after school.",
      botId: botA.id,
    },
    { by: "owner" },
  );
  assert.equal(created.entry.sensitivity, "normal");
  assert.equal(explainTieredMemory(ws, botB.id, { id: created.entry.id, caller: "bot" }).count, 1);

  // Toggle to a child relation (`nephew`, which also exercises the shared CHILD_RELATION_RE).
  upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      slug: created.slug,
      relation: "nephew",
    },
    { by: "owner" },
  );

  // Existing live entry was upgraded to sensitivity: "sensitive".
  const recs = readEntityEntries(ws.dir, "person", created.slug);
  assert.equal(recs.find((r) => r.id === created.entry.id)?.sensitivity, "sensitive");

  // Under continuityShare "people" AND "all", Bot B can no longer see it in explain, search, or INDEX.
  for (const mode of ["people", "all"]) {
    ws.setPreferences({ continuityShare: mode });
    assert.equal(explainTieredMemory(ws, botB.id, { id: created.entry.id, caller: "bot" }).count, 0);
    assert.equal(searchTieredMemory(ws, botB.id, { query: "acoustic guitar" }).results.length, 0);
    assert.equal(readPersonPage(ws, { botId: botB.id, caller: "bot", query: "Jamie Moss" }).found, false);
    assert.doesNotMatch(renderPeopleIndexForBot(ws, botB.id), /Jamie Moss/);
  }
  // Bot A still sees its own entry and child-safe INDEX line.
  assert.equal(explainTieredMemory(ws, botA.id, { id: created.entry.id, caller: "bot" }).count, 1);
  assert.equal(renderPeopleIndexForBot(ws, botA.id), "- Jamie Moss · nephew");
});

test("Round 1 #5: domains upkeep never deletes live files in run(); prunes safely in onPromoted with symlink guard", async (t) => {
  const { ws, dir } = makeWorkspace(t);
  const { botA } = addTwoBots(ws);

  const domainsDir = join(ws.dir, "memory", botA.id, "derived", "domains");
  mkdirSync(domainsDir, { recursive: true });
  const staleTravel = join(domainsDir, "travel.md");
  const forbiddenHealth = join(domainsDir, "health.md");
  const outsideFile = join(dir, "outside-keep.md");
  const symlinkTrap = join(domainsDir, "shopping.md");
  writeFileSync(staleTravel, "# travel\n\n- Old trip.\n", "utf8");
  writeFileSync(forbiddenHealth, "# health\n\n- Must be pruned after promote.\n", "utf8");
  writeFileSync(outsideFile, "DO NOT DELETE OUTSIDE FILE\n", "utf8");
  symlinkSync(outsideFile, symlinkTrap);

  const domainsPass = createDomainsUpkeepPass(ws);
  assert.equal(domainsPass.due({ botId: botA.id }), true);

  // Calling run() alone MUST NOT delete any live file on disk before staging/validation/promote.
  const draft = domainsPass.run({ botId: botA.id });
  assert.ok(draft && draft.targets.length > 0);
  assert.equal(existsSync(staleTravel), true, "stale file must remain until promote");
  assert.equal(existsSync(forbiddenHealth), true, "forbidden file must remain until promote");
  assert.equal(existsSync(outsideFile), true, "outside symlink target must remain untouched");

  // Running through full upkeep runner (staging -> validate -> promote -> onPromoted) prunes stale & forbidden files
  // while refusing to follow or delete the symlink target.
  const promoted = await ws.upkeep.runPass("domains", { botId: botA.id, force: true });
  assert.equal(promoted.status, "promoted", JSON.stringify(promoted));
  assert.equal(existsSync(staleTravel), false, "stale public domain file pruned in onPromoted");
  assert.equal(existsSync(forbiddenHealth), false, "forbidden health.md pruned in onPromoted");
  assert.equal(existsSync(outsideFile), true, "symlink target outside derived/domains never deleted");
});

test("Sentinel #1: hourly people upkeep enforces sharing-off on entity lookup and merge, keeping separate same-name pages", async (t) => {
  const { ws } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);
  ws.setPreferences({ continuityShare: "off" });

  // Bot A has a private person "Morgan Reed" with private alias, relation, and summary.
  upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Morgan Reed",
      aliases: ["Mo-Private"],
      relation: "mentor",
      summary: "Bot A private summary",
      fact: "Bot A private note about Morgan.",
      botId: botA.id,
    },
    { by: "bot", skipSourceCheck: true, botId: botA.id, source: { type: "legacy", file: "MEMORY.md", line: 1, botId: botA.id } },
  );

  // Owner chats with Bot B mentioning the same name and Bot A's private alias.
  makeOwnerChat(ws, botB.id, [
    "My coworker Morgan Reed builds acoustic guitars in Portland.",
    "Mo-Private sent over the workshop schedule.",
  ]);

  const runRes = await ws.upkeep.runPass("people", { force: true });
  assert.equal(runRes.status, "promoted", JSON.stringify(runRes));

  // Separate same-name page created for Bot B; Bot A's page stays untouched.
  const index = readEntityIndex(ws.dir, "person");
  const morganPages = index.filter((r) => r.name === "Morgan Reed");
  assert.equal(morganPages.length, 2, "must preserve separate same-name pages when sharing is off");
  const pageAIndex = index.find((r) => r.slug === "morgan-reed");
  assert.deepEqual(pageAIndex.bots, [botA.id], "Bot B must not be attached to Bot A's private record");

  // Subsequent Bot B read and INDEX expose ZERO of Bot A's private metadata.
  const readB = readPersonPage(ws, { botId: botB.id, caller: "bot", query: "Morgan Reed" });
  assert.equal(readB.found, true);
  assert.notEqual(readB.slug, "morgan-reed");
  assert.equal(readB.relation, "coworker");
  assert.doesNotMatch(readB.markdown, /Mo-Private|Bot A private summary|Bot A private note/);
  assert.equal(readPersonPage(ws, { botId: botB.id, caller: "bot", query: "Mo-Private" }).found, false);

  const idxB = renderPeopleIndexForBot(ws, botB.id);
  assert.match(idxB, /Morgan Reed · coworker · .*acoustic guitars/);
  assert.doesNotMatch(idxB, /Mo-Private|Bot A private summary|mentor/);

  const idxA = renderPeopleIndexForBot(ws, botA.id);
  assert.match(idxA, /Morgan Reed \(Mo-Private\) · mentor · Bot A private summary/);
  assert.doesNotMatch(idxA, /acoustic guitars/);
});

test("Sentinel #2: hourly people upkeep carries forward source sensitivity on keyword-free sensitive daily entries", async (t) => {
  const { ws } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);
  ws.setPreferences({ continuityShare: "all" });

  const now = Date.now();
  const dailyDir = join(ws.dir, "memory", botA.id, "daily");
  mkdirSync(dailyDir, { recursive: true });
  const chatA = makeOwnerChat(ws, botA.id, ["Daily source chat."]);

  writeJsonlFile(join(dailyDir, "2026-12-10.jsonl"), [
    {
      v: 1,
      id: "day_01SENSLOW00000000000000001",
      kind: "episode",
      text: "My friend Clara Vance keeps a blue spare notebook in the studio.",
      confidence: 0.8, // < 0.9 -> sensitive daily entry MUST be refused
      sensitivity: "sensitive",
      source: { type: "chat", chatId: chatA.id, message: 0, messageTime: chatA.messages[0].time, botId: botA.id },
      by: "bot",
      bots: [botA.id],
      createdAt: now - 4000,
      observedAt: now - 4000,
      updatedAt: now - 4000,
      day: "2026-12-10",
    },
    {
      v: 1,
      id: "day_01SENSHIGH0000000000000001",
      kind: "episode",
      text: "My coworker Owen Vance prefers quiet Tuesday studio sessions.",
      confidence: 0.95, // >= 0.9 with owner chat source -> carry forward sensitivity: "sensitive"
      sensitivity: "sensitive",
      source: { type: "chat", chatId: chatA.id, message: 0, messageTime: chatA.messages[0].time, botId: botA.id },
      by: "bot",
      bots: [botA.id],
      createdAt: now - 3000,
      observedAt: now - 3000,
      updatedAt: now - 3000,
      day: "2026-12-10",
    },
  ]);

  const runRes = await ws.upkeep.runPass("people", { force: true });
  assert.equal(runRes.status, "promoted", JSON.stringify(runRes));

  // Low-confidence sensitive entry refused completely (no page created).
  assert.equal(readPersonPage(ws, { botId: botA.id, caller: "owner", query: "Clara Vance" }).found, false);

  // High-confidence keyword-free sensitive entry keeps sensitivity: "sensitive", stays out of INDEX, never shared.
  const owenEntries = readEntityEntries(ws.dir, "person", "owen-vance");
  assert.equal(owenEntries.length, 1);
  assert.equal(owenEntries[0].sensitivity, "sensitive");
  assert.doesNotMatch(renderPeopleIndexForBot(ws, botA.id), /Owen Vance/);
  assert.doesNotMatch(renderPeopleIndexForBot(ws, botB.id), /Owen Vance/);
  assert.equal(readPersonPage(ws, { botId: botB.id, caller: "bot", query: "Owen Vance" }).found, false);
  assert.equal(readPersonPage(ws, { botId: botA.id, caller: "bot", query: "Owen Vance" }).found, true);
});

test("Sentinel #3: hourly child reclassification upgrades/retires old rows and refreshes prompts immediately without refreshing on routine adds", async (t) => {
  const { ws } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);
  ws.setPreferences({ continuityShare: "people" });

  // Seed non-child "Robin Hale" with a summary, a high-confidence fact (0.95), and a low-confidence fact (0.8).
  const highFact = upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Robin Hale",
      aliases: ["Rob"],
      relation: "family",
      summary: "Loves weekend mountain hikes.",
      fact: "Loves weekend mountain hikes.",
      confidence: 0.95,
      botId: botA.id,
    },
    { by: "owner", now: Date.now() - 20_000 },
  );
  const lowFact = upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      slug: highFact.slug,
      fact: "Might join the autumn soccer league.",
      confidence: 0.8,
      botId: botA.id,
    },
    { by: "owner", now: Date.now() - 18_000 },
  );

  // Both bots have cached `derived/people-index.md` showing pre-child details.
  rebuildAllPeopleIndexes(ws);
  const chatA = makeOwnerChat(ws, botA.id, ["Hello"]);
  const chatB = makeOwnerChat(ws, botB.id, ["Hello"]);
  assert.match(ws.instructionParts(chatB, botB).live.people, /Robin Hale \(Rob\) · family · Loves weekend mountain hikes/);

  // 1. Routine non-child hourly addition MUST NOT rebuild `derived/people-index.md` (cache warmth preserved).
  chatA.messages.push({ role: "user", text: "My friend Sora Kim designs ceramic teapots.", time: Date.now() - 6000 });
  ws.save();
  const routineRun = await ws.upkeep.runPass("people", { force: true, window: "2026-12-10T14:hourly" });
  assert.equal(routineRun.status, "promoted", JSON.stringify(routineRun));
  assert.doesNotMatch(readFileSync(peopleIndexDerivedPath(ws.dir, botA.id), "utf8"), /Sora Kim/, "routine add must keep daytime INDEX warm");

  // 2. Child reclassification in next hourly upkeep window upgrades/retires old rows AND immediately rebuilds prompts.
  const nextHour = Date.now() + 3_600_000;
  ws.upkeep.now = () => nextHour;
  chatA.messages.push({ role: "user", text: "Robin Hale is my daughter.", time: nextHour - 1000 });
  ws.save();
  const childRun = await ws.upkeep.runPass("people", { force: true, window: "2026-12-10T15:hourly" });
  assert.equal(childRun.status, "promoted", JSON.stringify(childRun));

  const recs = readEntityEntries(ws.dir, "person", highFact.slug);
  const oldHigh = recs.find((r) => r.id === highFact.entry.id);
  const oldLow = recs.find((r) => r.id === lowFact.entry.id);
  assert.equal(oldHigh.sensitivity, "sensitive", "high-confidence pre-child row upgraded to sensitive");
  assert.ok(oldLow.supersededBy, "low-confidence (< 0.9) pre-child row retired on child reclassification");

  // Next actual prompt reflects tightened child privacy immediately without waiting for nightly domains pass.
  const nextPromptB = ws.instructionParts(chatB, botB).live.people;
  assert.doesNotMatch(nextPromptB, /Robin Hale|Rob|mountain hikes|soccer/);
  const nextPromptA = ws.instructionParts(chatA, botA).live.people;
  assert.match(nextPromptA, /- Robin Hale · daughter/);
  assert.doesNotMatch(nextPromptA, /\(Rob\)|mountain hikes|soccer/);
});

test("Sentinel #4 & #5: bot cannot restore erased summary, sensitive summaries rejected, summary/merge sanitized across sharing off", async (t) => {
  const { ws } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);

  // Sensitive summary rejected on create & update.
  assert.throws(
    () =>
      upsertPersonOrGroup(
        ws,
        { kind: "person", name: "Pat Vance", summary: "Takes blood pressure prescription daily.", botId: botA.id },
        { by: "owner" },
      ),
    /sensitive/i,
  );

  // #4: Erase a person with a summary, re-create visible page, then bot tries to restore erased summary via people_update.
  upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Lina Novak",
      relation: "friend",
      summary: "Runs an indie letterpress studio.",
      fact: "Collects wood type blocks.",
      botId: botA.id,
    },
    { by: "owner" },
  );
  erasePersonOrGroup(ws, ws.memory, { kind: "person", slug: "lina-novak" });
  upsertPersonOrGroup(
    ws,
    { kind: "person", name: "Lina Novak", relation: "friend", fact: "Grows heirloom tomatoes.", botId: botA.id },
    { by: "owner" },
  );

  const chatA = makeOwnerChat(ws, botA.id, ["Update Lina's summary."]);
  const taskA = { stopped: false, runId: "run-s4" };
  const runA = { id: "run-s4", chatId: chatA.id };
  ws.active.set(chatA.id, taskA);
  const toolsA = Object.fromEntries(peopleTools(ws, botA, chatA, runA, taskA).map((tl) => [tl.name, tl]));

  await assert.rejects(
    async () =>
      toolsA.people_update.handler({
        action: "update",
        kind: "person",
        slug: "lina-novak",
        summary: "Runs an indie letterpress studio.",
      }),
    /previously erased/i,
  );
  assert.equal(readEntityIndex(ws.dir, "person").find((r) => r.slug === "lina-novak")?.summary, undefined);

  // #5: Sharing on -> Bot A sets summary, Bot B adds fact to shared page -> Sharing off -> Bot B cannot see Bot A's summary
  // in readPersonPage, listPeopleGraph, INDEX, or bot merge result.
  ws.setPreferences({ continuityShare: "people" });
  upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Theo Bell",
      relation: "coworker",
      summary: "Bot A authored synth summary",
      fact: "Bot A fact about Theo.",
      botId: botA.id,
    },
    { by: "bot", skipSourceCheck: true, botId: botA.id, source: { type: "legacy", file: "MEMORY.md", line: 1, botId: botA.id } },
  );
  upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      slug: "theo-bell",
      fact: "Bot B fact about Theo.",
      botId: botB.id,
    },
    { by: "bot", skipSourceCheck: true, botId: botB.id, source: { type: "legacy", file: "MEMORY.md", line: 1, botId: botB.id } },
  );
  // Bot B also creates a duplicate page it owns so we can test bot merge return sanitization.
  upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "T Bell Dup",
      fact: "Bot B duplicate fact.",
      botId: botB.id,
    },
    { by: "bot", skipSourceCheck: true, botId: botB.id, source: { type: "legacy", file: "MEMORY.md", line: 1, botId: botB.id } },
  );

  // Turn sharing OFF: Bot A's summary and botId must disappear from every Bot B output!
  ws.setPreferences({ continuityShare: "off" });
  const readB = readPersonPage(ws, { botId: botB.id, caller: "bot", slug: "theo-bell" });
  assert.equal(readB.found, true);
  assert.equal(readB.summary, "");
  assert.doesNotMatch(readB.markdown, /Bot A authored synth summary/);
  assert.deepEqual(readB.bots, [botB.id]);

  const listB = listPeopleGraph(ws, { botId: botB.id, caller: "bot" });
  const theoRowB = listB.items.find((i) => i.slug === "theo-bell");
  assert.doesNotMatch(theoRowB.summary, /Bot A authored synth summary/);
  assert.deepEqual(theoRowB.bots, [botB.id]);

  assert.doesNotMatch(renderPeopleIndexForBot(ws, botB.id), /Bot A authored synth summary/);

  const mergedB = mergePeopleOrGroups(ws, {
    kind: "person",
    sourceSlug: "t-bell-dup",
    targetSlug: "theo-bell",
    botId: botB.id,
    by: "bot",
  });
  assert.equal(mergedB.ok, true);
  assert.equal(mergedB.record.summary, undefined, "bot merge return must sanitize unauthorized summary");
  assert.deepEqual(mergedB.record.bots, [botB.id], "bot merge return must omit unshared bots");
});

test("Sentinel R2 #1: sensitive duplicates coalesce/upgrade/retire in same pass, later pass, and direct saves with immediate prompt invalidation", async (t) => {
  const { ws } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);
  ws.setPreferences({ continuityShare: "people" });

  const now = Date.now();
  const dailyDir = join(ws.dir, "memory", botA.id, "daily");
  mkdirSync(dailyDir, { recursive: true });
  const chatA = makeOwnerChat(ws, botA.id, [
    "My friend Nadia Cole keeps a green ceramic vase on her desk.",
  ]);
  const chatB = makeOwnerChat(ws, botB.id, ["Hello"]);
  const chatMsgTime = chatA.messages[0].time;

  // 1a. Same-pass chat (t1) + labelled-sensitive keyword-free daily entry (t2 > t1): must coalesce to sensitive.
  writeJsonlFile(join(dailyDir, "2026-12-10.jsonl"), [
    {
      v: 1,
      id: "day_01R2SAMEPASS00000000000001",
      kind: "episode",
      text: "My friend Nadia Cole keeps a green ceramic vase on her desk.",
      confidence: 0.95,
      sensitivity: "sensitive",
      source: { type: "chat", chatId: chatA.id, message: 0, messageTime: chatMsgTime, botId: botA.id },
      by: "bot",
      bots: [botA.id],
      createdAt: chatMsgTime + 500,
      observedAt: chatMsgTime + 500,
      updatedAt: chatMsgTime + 500,
      day: "2026-12-10",
    },
  ]);

  const run1 = await ws.upkeep.runPass("people", { force: true, window: "2026-12-10T10:hourly" });
  assert.equal(run1.status, "promoted", JSON.stringify(run1));
  const nadiaEntries = readEntityEntries(ws.dir, "person", "nadia-cole");
  assert.equal(nadiaEntries.length, 1);
  assert.equal(nadiaEntries[0].sensitivity, "sensitive", "same-pass chat+sensitive daily must coalesce to sensitive");
  assert.doesNotMatch(renderPeopleIndexForBot(ws, botA.id), /Nadia Cole/);
  assert.doesNotMatch(renderPeopleIndexForBot(ws, botB.id), /Nadia Cole/);

  // 1b. Later-pass sensitive evidence: hour 1 promotes normal facts (cached in Bot B's prompt),
  // hour 2 adds a high-confidence (0.95) sensitive daily copy for Ben AND a refused (0.8) sensitive copy for Cara.
  const h1 = now + 10_000;
  const ben = upsertPersonOrGroup(
    ws,
    { kind: "person", name: "Ben Park", relation: "coworker", fact: "My coworker Ben Park likes pour-over coffee.", confidence: 0.85, botId: botA.id },
    { by: "owner", now: h1 },
  );
  const cara = upsertPersonOrGroup(
    ws,
    { kind: "person", name: "Cara Lin", relation: "friend", fact: "My friend Cara Lin sketches coastal birds.", confidence: 0.85, botId: botA.id },
    { by: "owner", now: h1 },
  );
  rebuildAllPeopleIndexes(ws);
  assert.match(ws.instructionParts(chatB, botB).live.people, /Ben Park/);
  assert.match(ws.instructionParts(chatB, botB).live.people, /Cara Lin/);

  const h2 = h1 + 3_600_000;
  ws.upkeep.now = () => h2;
  writeJsonlFile(join(dailyDir, "2026-12-11.jsonl"), [
    {
      v: 1,
      id: "day_01R2LATERHI000000000000001",
      kind: "episode",
      text: "My coworker Ben Park likes pour-over coffee.",
      confidence: 0.95,
      sensitivity: "sensitive",
      source: { type: "chat", chatId: chatA.id, message: 0, messageTime: chatMsgTime, botId: botA.id },
      by: "bot",
      bots: [botA.id],
      createdAt: h2 - 2000,
      observedAt: h2 - 2000,
      updatedAt: h2 - 2000,
      day: "2026-12-11",
    },
    {
      v: 1,
      id: "day_01R2LATERLO000000000000001",
      kind: "episode",
      text: "My friend Cara Lin sketches coastal birds.",
      confidence: 0.8, // < 0.9 -> refused sensitive evidence retires prior normal copy!
      sensitivity: "sensitive",
      source: { type: "chat", chatId: chatA.id, message: 0, messageTime: chatMsgTime, botId: botA.id },
      by: "bot",
      bots: [botA.id],
      createdAt: h2 - 1000,
      observedAt: h2 - 1000,
      updatedAt: h2 - 1000,
      day: "2026-12-11",
    },
  ]);

  const run2 = await ws.upkeep.runPass("people", { force: true, window: "2026-12-11T11:hourly" });
  assert.equal(run2.status, "promoted", JSON.stringify(run2));
  assert.equal(readEntityEntries(ws.dir, "person", ben.slug).find((e) => e.id === ben.entry.id).sensitivity, "sensitive");
  const retiredCara = readEntityEntries(ws.dir, "person", cara.slug).find((e) => e.id === cara.entry.id);
  assert.ok(retiredCara.supersededBy, "refused sensitive evidence must retire prior normal copy");
  assert.equal(retiredCara.sensitivity, "sensitive", "privacy-retired row must be marked non-shareable at promotion");
  // Next actual prompts immediately lose both Ben Park and Cara Lin.
  assert.doesNotMatch(ws.instructionParts(chatB, botB).live.people, /Ben Park|Cara Lin/);
  assert.doesNotMatch(ws.instructionParts(chatA, botA).live.people, /Ben Park|Cara Lin/);
  // Sentinel R3 #2: privacy-retired row MUST NOT be readable by non-originating botB via memory_explain (ID or query).
  assert.equal(explainTieredMemory(ws, botB.id, { id: cara.entry.id, caller: "bot" }).count, 0);
  assert.equal(explainTieredMemory(ws, botB.id, { query: "coastal birds", caller: "bot" }).count, 0);
  // Ordinary authorized normal correction history remains intact for sharing botB in memory_explain.
  const normalOrigin = upsertPersonOrGroup(
    ws,
    { kind: "person", name: "Mina Sato", relation: "coworker", fact: "Leads the Android sprint.", confidence: 0.9, botId: botA.id },
    { by: "owner", now: h2 + 500 },
  );
  const normalUpdated = upsertPersonOrGroup(
    ws,
    { kind: "person", slug: normalOrigin.slug, fact: "Leads both Android and iOS sprints.", replaces: normalOrigin.entry.id },
    { by: "owner", now: h2 + 600 },
  );
  const normalExplainB = explainTieredMemory(ws, botB.id, { id: normalUpdated.entry.id, caller: "bot" });
  assert.equal(normalExplainB.count, 1);
  assert.equal(normalExplainB.entries[0].chain.length, 2, "ordinary normal correction history stays intact for sharing bots");

  // 1c. Direct repeated save upgrades existing normal fact to sensitive and invalidates Bot B's prompt immediately.
  const direct = upsertPersonOrGroup(
    ws,
    { kind: "person", name: "Hugo Ray", relation: "friend", fact: "Collects vintage brass drafting pens.", confidence: 0.9, botId: botA.id },
    { by: "owner", now: h2 + 1000 },
  );
  assert.match(ws.instructionParts(chatB, botB).live.people, /Hugo Ray/);
  upsertPersonOrGroup(
    ws,
    { kind: "person", slug: direct.slug, fact: "Collects vintage brass drafting pens.", sensitivity: "sensitive", confidence: 0.95, botId: botA.id },
    { by: "owner", now: h2 + 2000 },
  );
  assert.equal(readEntityEntries(ws.dir, "person", direct.slug).find((e) => e.id === direct.entry.id).sensitivity, "sensitive");
  assert.doesNotMatch(ws.instructionParts(chatB, botB).live.people, /Hugo Ray/);
});

test("Sentinel R2 #2: sensitive evidence (refused or accepted) never mutates public metadata/aliases on an existing shared record", async (t) => {
  const { ws } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);
  ws.setPreferences({ continuityShare: "people" });

  // Seed an EXISTING public shared record for Evan Shaw.
  upsertPersonOrGroup(
    ws,
    { kind: "person", name: "Evan Shaw", relation: "coworker", fact: "Writes technical documentation.", botId: botA.id },
    { by: "owner", now: Date.now() - 20_000 },
  );
  upsertPersonOrGroup(
    ws,
    { kind: "person", slug: "evan-shaw", fact: "Reviews release checklists.", botId: botB.id },
    { by: "bot", skipSourceCheck: true, botId: botB.id, source: { type: "legacy", file: "MEMORY.md", line: 1, botId: botB.id }, now: Date.now() - 18_000 },
  );
  rebuildAllPeopleIndexes(ws);

  const chatA = makeOwnerChat(ws, botA.id, ["Daily source."]);
  const chatMsgTime = chatA.messages[0].time;
  const dailyDir = join(ws.dir, "memory", botA.id, "daily");
  mkdirSync(dailyDir, { recursive: true });
  writeJsonlFile(join(dailyDir, "2026-12-10.jsonl"), [
    {
      v: 1,
      id: "day_01R2META100000000000000001",
      kind: "episode",
      text: "Evan Shaw (aka ES-Refused) keeps a private notebook.",
      confidence: 0.75, // refused sensitive (< 0.9)
      sensitivity: "sensitive",
      source: { type: "chat", chatId: chatA.id, message: 0, messageTime: chatMsgTime, botId: botA.id },
      by: "bot",
      bots: [botA.id],
      createdAt: chatMsgTime + 500,
      observedAt: chatMsgTime + 500,
      updatedAt: chatMsgTime + 500,
      day: "2026-12-10",
    },
    {
      v: 1,
      id: "day_01R2META200000000000000001",
      kind: "episode",
      text: "Evan Shaw (aka ES-Secret) prefers quiet afternoon check-ins.",
      confidence: 0.95, // accepted sensitive (>= 0.9)
      sensitivity: "sensitive",
      source: { type: "chat", chatId: chatA.id, message: 0, messageTime: chatMsgTime, botId: botA.id },
      by: "bot",
      bots: [botA.id],
      createdAt: chatMsgTime + 1000,
      observedAt: chatMsgTime + 1000,
      updatedAt: chatMsgTime + 1000,
      day: "2026-12-10",
    },
  ]);

  const run1 = await ws.upkeep.runPass("people", { force: true, window: "2026-12-10T12:hourly" });
  assert.equal(run1.status, "promoted", JSON.stringify(run1));

  // Neither refused nor accepted sensitive evidence wrote aliases onto the shared public index record!
  const evanRec = readEntityIndex(ws.dir, "person").find((r) => r.slug === "evan-shaw");
  assert.deepEqual(evanRec.aliases, [], "sensitive evidence must not add aliases to shared metadata");
  assert.doesNotMatch(renderPeopleIndexForBot(ws, botB.id), /ES-Refused|ES-Secret|quiet afternoon/);
  const readB = readPersonPage(ws, { botId: botB.id, caller: "bot", slug: "evan-shaw" });
  assert.doesNotMatch(readB.markdown, /ES-Refused|ES-Secret|quiet afternoon/);
  // Accepted sensitive fact IS stored privately for Bot A.
  const readA = readPersonPage(ws, { botId: botA.id, caller: "bot", slug: "evan-shaw" });
  assert.match(readA.markdown, /quiet afternoon check-ins/);
});

test("Sentinel R2 #3 & #4: bound owner summaryBots, sensitive summary rejection, and manual child merge invalidating non-contributing reader", (t) => {
  const { ws } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);
  const botC = { id: "cora", name: "Cora", role: "Reader", prompt: "Read only." };
  ws.state.bots.push(botC);
  ws.save();

  // #3a: Keyword-free summary with explicit sensitivity: "sensitive" is rejected; repeating a sensitive fact as summary is rejected.
  assert.throws(
    () =>
      upsertPersonOrGroup(
        ws,
        { kind: "person", name: "Quinn Ray", summary: "Keeps a spare key in a blue box.", sensitivity: "sensitive", botId: botA.id },
        { by: "owner" },
      ),
    /sensitive/i,
  );
  const quinn = upsertPersonOrGroup(
    ws,
    { kind: "person", name: "Quinn Ray", relation: "friend", summary: "Owner A-only summary", fact: "Normal public fact A.", botId: botA.id },
    { by: "owner" },
  );
  upsertPersonOrGroup(
    ws,
    { kind: "person", slug: quinn.slug, fact: "Keeps a spare key in a blue box.", sensitivity: "sensitive", confidence: 0.95, botId: botA.id },
    { by: "owner" },
  );
  assert.throws(
    () =>
      upsertPersonOrGroup(
        ws,
        { kind: "person", slug: quinn.slug, summary: "Keeps a spare key in a blue box.", botId: botA.id },
        { by: "owner" },
      ),
    /sensitive/i,
  );

  // #3b: Owner summary scoped to Bot A does NOT widen to Bot B after Bot B contributes while sharing is on, then sharing turns off.
  ws.setPreferences({ continuityShare: "people" });
  upsertPersonOrGroup(
    ws,
    { kind: "person", slug: quinn.slug, fact: "Normal fact B from Bot B.", botId: botB.id },
    { by: "bot", skipSourceCheck: true, botId: botB.id, source: { type: "legacy", file: "MEMORY.md", line: 1, botId: botB.id } },
  );
  ws.setPreferences({ continuityShare: "off" });

  assert.equal(readPersonPage(ws, { botId: botB.id, caller: "bot", slug: quinn.slug }).summary, "");
  assert.doesNotMatch(renderPeopleIndexForBot(ws, botB.id), /Owner A-only summary/);
  assert.equal(readPersonPage(ws, { botId: botA.id, caller: "bot", slug: quinn.slug }).summary, "Owner A-only summary");
  assert.match(renderPeopleIndexForBot(ws, botA.id), /Owner A-only summary/);

  // #4: Manual child merge into a previously shared target immediately invalidates cached prompt of non-contributing reader botC.
  ws.setPreferences({ continuityShare: "people" });
  upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Casey Moore",
      aliases: ["Case"],
      relation: "family",
      summary: "Plays violin in the youth orchestra.",
      fact: "Plays violin in the youth orchestra.",
      confidence: 0.95,
      botId: botA.id,
    },
    { by: "owner" },
  );
  upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Case M",
      relation: "son",
      isChild: true,
      fact: "Builds model rockets on Saturdays.",
      confidence: 0.95,
      botId: botA.id,
    },
    { by: "owner" },
  );
  rebuildAllPeopleIndexes(ws);
  const chatC = makeOwnerChat(ws, botC.id, ["Hello"]);
  // Before merge, non-contributing reader botC sees Casey Moore's pre-child details in its actual prompt.
  assert.match(ws.instructionParts(chatC, botC).live.people, /Casey Moore \(Case\) · family · Plays violin/);

  // Manual merge of child-only source into normal shared target immediately strips botC's cached prompt!
  const merged = mergePeopleOrGroups(ws, { kind: "person", sourceSlug: "case-m", targetSlug: "casey-moore", by: "owner" });
  assert.equal(merged.ok, true);
  assert.equal(merged.record.isChild, true);
  assert.doesNotMatch(ws.instructionParts(chatC, botC).live.people, /Casey Moore|Case|violin|rockets/);
});

test("Sentinel R3 #1: Settings-style fact corrections and metadata edits preserve prior sensitivity, audience, and summaryBots", (t) => {
  const { ws } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);
  ws.setPreferences({ continuityShare: "people" });

  // Seed person with an owner A-only summary + normal fact (so botB sees the page under sharing),
  // a keyword-free sensitive fact owned ONLY by botA, and a normal fact owned by botB (record.bots = [botA, botB]).
  const seed = upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      name: "Tessa Ward",
      relation: "friend",
      summary: "Owner A-only summary",
      fact: "Works as an architectural lighting designer.",
      botId: botA.id,
    },
    { by: "owner" },
  );
  const sensFact = upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      slug: seed.slug,
      fact: "Keeps a spare brass compass in studio drawer.",
      sensitivity: "sensitive",
      confidence: 0.95,
      botId: botA.id,
    },
    { by: "owner" },
  );
  upsertPersonOrGroup(
    ws,
    { kind: "person", slug: seed.slug, fact: "Hosts Sunday board game nights.", botId: botB.id },
    { by: "bot", skipSourceCheck: true, botId: botB.id, source: { type: "legacy", file: "MEMORY.md", line: 1, botId: botB.id } },
  );
  assert.deepEqual(
    readEntityIndex(ws.dir, "person").find((r) => r.slug === seed.slug).bots.slice().sort(),
    [botA.id, botB.id].sort(),
    "both bots must be contributors on the same shared record",
  );
  const chatB = makeOwnerChat(ws, botB.id, ["Hello"]);

  // 1a. Exact Settings `saveSupersedeFact` payload (text + replaces ID only; NO sensitivity, NO botId/bots).
  const corrected = ws.peopleSave({
    kind: "person",
    slug: seed.slug,
    fact: "Keeps a spare brass compass in the hall cabinet.",
    replaces: sensFact.entry.id,
  });
  assert.equal(corrected.entry.sensitivity, "sensitive", "replacement must inherit prior sensitive label even without keywords");
  assert.deepEqual(corrected.entry.bots, [botA.id], "replacement must preserve prior fact audience, not widen to record.bots");
  assert.doesNotMatch(ws.instructionParts(chatB, botB).live.people, /brass compass|hall cabinet/);
  const pageB = readPersonPage(ws, { botId: botB.id, caller: "bot", slug: seed.slug });
  assert.equal(pageB.found, true);
  assert.match(pageB.markdown, /Hosts Sunday board game nights/);
  assert.doesNotMatch(pageB.markdown, /hall cabinet/);
  assert.match(readPersonPage(ws, { botId: botA.id, caller: "bot", slug: seed.slug }).markdown, /hall cabinet/);

  // 1b. Exact Settings `saveMetadata` payload changing relation while resending unchanged summary (NO botId/bots).
  ws.peopleSave({
    kind: "person",
    slug: seed.slug,
    name: "Tessa Ward",
    aliases: ["Tess"],
    relation: "close friend",
    summary: "Owner A-only summary",
    isChild: false,
  });

  // Turn sharing OFF: Bot B must NOT gain access to the previously A-only summary!
  ws.setPreferences({ continuityShare: "off" });
  const idxAfter = readEntityIndex(ws.dir, "person").find((r) => r.slug === seed.slug);
  assert.deepEqual(idxAfter.summaryBots, [botA.id], "unchanged summary resend must preserve original summaryBots");
  assert.equal(readPersonPage(ws, { botId: botB.id, caller: "bot", slug: seed.slug }).summary, "");
  assert.doesNotMatch(renderPeopleIndexForBot(ws, botB.id), /Owner A-only summary/);
  assert.equal(readPersonPage(ws, { botId: botA.id, caller: "bot", slug: seed.slug }).summary, "Owner A-only summary");
});

test("Sentinel R4 #1: bot corrections preserve stricter sensitivity and owner sensitive reclassification hides historical copies without hiding unrelated history", async (t) => {
  const { ws } = makeWorkspace(t);
  const { botA, botB } = addTwoBots(ws);
  ws.setPreferences({ continuityShare: "people" });

  // Seed a shared person with:
  // 1) unrelated ordinary normal correction history (must remain visible to botB),
  // 2) a keyword-free sensitive fact owned by botA,
  // 3) a normal fact owned by botA that the owner will later reclassify as sensitive via replacement.
  const unrelatedOrig = upsertPersonOrGroup(
    ws,
    { kind: "person", name: "Nora Lin", relation: "friend", fact: "Plays cello on Tuesdays.", botId: botA.id },
    { by: "owner" },
  );
  const unrelatedCurr = upsertPersonOrGroup(
    ws,
    { kind: "person", slug: unrelatedOrig.slug, fact: "Plays cello on Thursdays.", replaces: unrelatedOrig.entry.id, botId: botA.id },
    { by: "owner" },
  );
  const botSens = upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      slug: unrelatedOrig.slug,
      fact: "Keeps a handwritten ledger in the cedar box.",
      sensitivity: "sensitive",
      confidence: 0.95,
      botId: botA.id,
    },
    { by: "owner" },
  );
  const reclassOrig = upsertPersonOrGroup(
    ws,
    {
      kind: "person",
      slug: unrelatedOrig.slug,
      fact: "Keeps backup keys inside the green teapot.",
      confidence: 0.9,
      botId: botA.id,
    },
    { by: "owner" },
  );
  rebuildAllPeopleIndexes(ws);

  const chatA = makeOwnerChat(ws, botA.id, ["Please update Nora's notes for me."]);
  const taskA = { stopped: false, runId: "run-r4-1" };
  const runA = { id: "run-r4-1", chatId: chatA.id };
  ws.active.set(chatA.id, taskA);
  const chatB = makeOwnerChat(ws, botB.id, ["Hello"]);

  // 1a. Bot correction via actual `people_update` tool explicitly passing `sensitivity: "normal"`
  // MUST preserve the replaced entry's stricter `sensitive` label (cannot declassify).
  const toolsA = Object.fromEntries(peopleTools(ws, botA, chatA, runA, taskA).map((tl) => [tl.name, tl]));
  const botUpdateRes = JSON.parse(await toolsA.people_update.handler({
    action: "update",
    kind: "person",
    slug: unrelatedOrig.slug,
    replaces: botSens.entry.id,
    fact: "Keeps a handwritten ledger in the oak cabinet.",
    sensitivity: "normal",
    confidence: 0.95,
  }));
  assert.equal(botUpdateRes.entry.sensitivity, "sensitive", "bot correction must preserve stricter sensitive label");
  assert.doesNotMatch(ws.instructionParts(chatB, botB).live.people, /oak cabinet|cedar box/);
  assert.doesNotMatch(readPersonPage(ws, { botId: botB.id, caller: "bot", slug: unrelatedOrig.slug }).markdown, /oak cabinet|cedar box/);
  assert.equal(explainTieredMemory(ws, botB.id, { id: botUpdateRes.entry.id, caller: "bot" }).count, 0);
  assert.equal(explainTieredMemory(ws, botB.id, { id: botSens.entry.id, caller: "bot" }).count, 0);
  assert.equal(explainTieredMemory(ws, botB.id, { query: "oak cabinet", caller: "bot" }).count, 0);

  // Deliberate owner declassification on a non-child page remains permitted when owner-authorized.
  const ownerDeclass = ws.peopleSave({
    kind: "person",
    slug: unrelatedOrig.slug,
    replaces: botUpdateRes.entry.id,
    fact: "Prefers oak bookshelves.",
    sensitivity: "normal",
  });
  assert.equal(ownerDeclass.entry.sensitivity, "normal");
  assert.match(readPersonPage(ws, { botId: botB.id, caller: "bot", slug: unrelatedOrig.slug }).markdown, /Prefers oak bookshelves/);

  // 1b. Owner reclassifies the same fact text as sensitive via replacement:
  // before reclassification, botB sees it in both page and Explain.
  assert.match(readPersonPage(ws, { botId: botB.id, caller: "bot", slug: unrelatedOrig.slug }).markdown, /green teapot/);
  assert.equal(explainTieredMemory(ws, botB.id, { id: reclassOrig.entry.id, caller: "bot" }).count, 1);

  const reclassNew = ws.peopleSave({
    kind: "person",
    slug: unrelatedOrig.slug,
    replaces: reclassOrig.entry.id,
    fact: "Keeps backup keys inside the green teapot.",
    sensitivity: "sensitive",
  });
  assert.equal(reclassNew.entry.sensitivity, "sensitive");
  const storedOrig = readEntityEntries(ws.dir, "person", unrelatedOrig.slug).find((e) => e.id === reclassOrig.entry.id);
  assert.equal(storedOrig.sensitivity, "sensitive", "historical copy of reclassified fact must also become sensitive");

  // Second bot MUST NOT see the reclassified fact in prompt, page, or Explain (ID or query).
  assert.doesNotMatch(ws.instructionParts(chatB, botB).live.people, /green teapot/);
  const pageBAfter = readPersonPage(ws, { botId: botB.id, caller: "bot", slug: unrelatedOrig.slug });
  assert.doesNotMatch(pageBAfter.markdown, /green teapot/);
  assert.equal(explainTieredMemory(ws, botB.id, { id: reclassOrig.entry.id, caller: "bot" }).count, 0);
  assert.equal(explainTieredMemory(ws, botB.id, { id: reclassNew.entry.id, caller: "bot" }).count, 0);
  assert.equal(explainTieredMemory(ws, botB.id, { query: "green teapot", caller: "bot" }).count, 0);

  // Unrelated ordinary correction history on the same person stays intact for botB!
  assert.match(pageBAfter.markdown, /Plays cello on Thursdays/);
  const unrelatedExplainB = explainTieredMemory(ws, botB.id, { id: unrelatedCurr.entry.id, caller: "bot" });
  assert.equal(unrelatedExplainB.count, 1);
  assert.equal(unrelatedExplainB.entries[0].chain.length, 2, "unrelated normal correction history must remain visible");

  // Sentinel R5 #2: a normal fact co-owned by A and B, narrowed by the owner to A as sensitive.
  // B must lose ID, query and export access to the historical copy; A keeps its full history.
  const coOwned = upsertPersonOrGroup(
    ws,
    { kind: "person", slug: unrelatedOrig.slug, fact: "Stores spare bike locks in the blue crate.", bots: [botA.id, botB.id] },
    { by: "owner" },
  );
  assert.deepEqual(coOwned.entry.bots.slice().sort(), [botA.id, botB.id].sort());
  assert.equal(explainTieredMemory(ws, botB.id, { id: coOwned.entry.id, caller: "bot" }).count, 1);
  const narrowed = ws.peopleSave({
    kind: "person",
    slug: unrelatedOrig.slug,
    replaces: coOwned.entry.id,
    fact: "Stores spare bike locks in the blue crate.",
    sensitivity: "sensitive",
    botId: botA.id,
  });
  assert.deepEqual(narrowed.entry.bots, [botA.id]);
  const narrowedOld = readEntityEntries(ws.dir, "person", unrelatedOrig.slug).find((e) => e.id === coOwned.entry.id);
  assert.deepEqual(narrowedOld.bots, [botA.id], "historical copy must drop bots outside the narrowed audience");
  assert.equal(explainTieredMemory(ws, botB.id, { id: coOwned.entry.id, caller: "bot" }).count, 0);
  assert.equal(explainTieredMemory(ws, botB.id, { id: narrowed.entry.id, caller: "bot" }).count, 0);
  assert.equal(explainTieredMemory(ws, botB.id, { query: "blue crate", caller: "bot" }).count, 0);
  assert.doesNotMatch(JSON.stringify(exportBotBundle(ws, botB.id).payload), /blue crate/);
  const narrowedExplainA = explainTieredMemory(ws, botA.id, { id: narrowed.entry.id, caller: "bot" });
  assert.equal(narrowedExplainA.count, 1);
  assert.equal(narrowedExplainA.entries[0].chain.length, 2, "the authorized bot keeps its full history");
  // Unrelated history still visible to B after the narrowing.
  assert.equal(explainTieredMemory(ws, botB.id, { id: unrelatedCurr.entry.id, caller: "bot" }).count, 1);
});
