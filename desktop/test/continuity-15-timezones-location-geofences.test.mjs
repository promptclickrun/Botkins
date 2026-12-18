// Continuity 15: home/work/client time zones, location resolution order, Spec §6.2 precise-location privacy,
// and opt-in geofence transition routing (routines, workflows, owner-only proactive signals, Link security).
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { stubVerifier } from "./fixtures/proactive-verdicts.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import {
  extractHomeAddressFromUserMd,
  formatTurnTimeZoneMetadata,
  LOCATION_GUIDANCE,
  normalizeTimeZone,
  resolveLocation,
  resolveOwnerHostTimeZone,
  resolveTimeZone,
  timezonesField,
} from "../desktop/time-location.mjs";
import { GeofenceRouter, validateGeofencePayload } from "../desktop/geofences.mjs";
import { BUILTIN_ROLES, filterParts, MEMBER_PREFERENCE_FIELDS } from "../desktop/link/team.mjs";
import { PREFERENCES, prefsApi } from "../desktop/terminal/control-prefs.mjs";
import { continuityGuard, isPreciseLocationText, stripPreciseLocationLines } from "../desktop/continuity-guard.mjs";
import { buildPersonalContext } from "../desktop/continuity-context.mjs";
import { readProfile, writeProfile } from "../desktop/bot-profile-files.mjs";
import { filterSensitiveSource } from "../desktop/voice-context.mjs";
import { personalEvidence } from "../desktop/proactive-context.mjs";
import { appendGoalProgress, writeGoalMd, writeGoalNote } from "../desktop/goal-workspaces.mjs";
import { exportAgent } from "../desktop/bot-export.mjs";
import { localZone } from "../desktop/routines.mjs";
import { canUsePhoneLocation } from "../desktop/phonetools.mjs";
import { policyFor } from "../desktop/tool-policy.mjs";
import { readOwnerProactiveContext } from "../desktop/continuity-context.mjs";
import { liveContextFor } from "../desktop/live-context.mjs";
import { liveInstructions } from "../desktop/link/voice.mjs";
import { chatPart, stepDetail as linkStepDetail } from "../desktop/link/parts.mjs";
import { authorize } from "../desktop/link/team.mjs";
import { recordActivity } from "../desktop/activity.mjs";
import { WORKFLOW_EXTERNAL_TRIGGER_KINDS } from "../desktop/workflow-fields.mjs";
import { linkCapabilities } from "../desktop/runtime.mjs";
import { profileContext } from "../desktop/bot-profile-files.mjs";
import { workspaceActions } from "../desktop/headless/workspace.mjs";
import { headlessBackend } from "../desktop/headless/backend.mjs";

function makeWorkspace(t, fake = fakeClient()) {
  const dir = join(tempDir(t), "data");
  const ws = new Workspace(dir, fake.client, () => {});
  ws.hillClimber.schedule = () => {};
  ws.hillClimber.runRetro = async () => {};
  t.after(() => ws.close());
  return { ws, dir, fake };
}

function saveProfile(ws, botId, file, text) {
  writeProfile(ws, botId, { file, previous: readProfile(ws, botId, file), text });
}

test("settings.timezones validates IANA strings, persists across restart, is owner-only, and has CLI coverage", async (t) => {
  const { ws, dir, fake } = makeWorkspace(t);

  assert.equal(MEMBER_PREFERENCE_FIELDS.includes("timezones"), false);

  ws.setPreferences({ timezones: { home: "America/Chicago", work: "America/New_York" } });
  assert.deepEqual(ws.state.settings.timezones, { home: "America/Chicago", work: "America/New_York" });

  // Partial update keeps untouched field
  ws.setPreferences({ timezones: { work: null } });
  assert.deepEqual(ws.state.settings.timezones, { home: "America/Chicago", work: null });

  // Persists across restart
  const ws2 = new Workspace(dir, fake.client, () => {});
  ws2.hillClimber.schedule = () => {};
  ws2.hillClimber.runRetro = async () => {};
  t.after(() => ws2.close());
  assert.deepEqual(ws2.state.settings.timezones, { home: "America/Chicago", work: null });

  // Rejects invalid, too-long, control-character, and unknown-field values
  assert.throws(() => ws.setPreferences({ timezones: { home: "Mars/Olympus" } }));
  assert.throws(() => ws.setPreferences({ timezones: { home: "America/Chicago\u0000" } }));
  assert.throws(() => ws.setPreferences({ timezones: { home: "A".repeat(65) } }));
  assert.throws(() => ws.setPreferences({ timezones: { home: "UTC", extra: "UTC" } }));
  assert.throws(() => ws.setPreferences({ timezones: "UTC" }));

  // CLI control-prefs coverage for timezones.home and timezones.work via real prefsApi
  assert.equal(PREFERENCES["timezones.home"].type, "timezone");
  assert.equal(PREFERENCES["timezones.work"].type, "timezone");
  const cliPrefs = prefsApi({ workspace: ws, handlers: { setPreferences: (p) => ws.setPreferences(p) } });
  assert.deepEqual(cliPrefs["preferences.get"](["timezones.home"]), { "timezones.home": "America/Chicago" });
  await cliPrefs["preferences.set"](["timezones.home", "Europe/London"]);
  assert.equal(ws.state.settings.timezones.home, "Europe/London");
  await cliPrefs["preferences.set"](["timezones.work", "America/New_York"]);
  assert.equal(ws.state.settings.timezones.work, "America/New_York");
  await cliPrefs["preferences.set"](["timezones.work", "clear"]);
  assert.equal(ws.state.settings.timezones.work, null);
  await assert.rejects(() => cliPrefs["preferences.set"](["timezones.home", "Not/A_Zone"]));

  // Member filterParts strips owner settings.timezones
  const memberParts = filterParts(
    { settings: ws.state.settings },
    { kind: "member", memberId: "m1" },
    { members: [{ id: "m1", name: "Alex", role: "r_collab" }], roles: [] },
  );
  assert.equal("timezones" in memberParts.settings, false);
});

test("time zone precedence resolves client message.tz -> settings.timezones.home -> host localZone, keeping work distinct", () => {
  const settings = { timezones: { home: "America/Chicago", work: "America/New_York" } };

  const clientWins = resolveTimeZone({ messageTz: "Asia/Tokyo", settings, hostZone: "UTC" });
  assert.deepEqual(clientWins, { zone: "Asia/Tokyo", source: "client", home: "America/Chicago", work: "America/New_York" });

  const homeFallback = resolveTimeZone({ messageTz: "Bad/Zone", settings, hostZone: "UTC" });
  assert.deepEqual(homeFallback, { zone: "America/Chicago", source: "home", home: "America/Chicago", work: "America/New_York" });

  const hostFallback = resolveTimeZone({ messageTz: null, settings: { timezones: { home: null, work: "America/New_York" } }, hostZone: "Europe/Paris" });
  assert.deepEqual(hostFallback, { zone: "Europe/Paris", source: "host", home: null, work: "America/New_York" });

  const hostOwner = resolveOwnerHostTimeZone(settings, "UTC");
  assert.deepEqual(hostOwner, { zone: "America/Chicago", source: "home", home: "America/Chicago", work: "America/New_York" });

  const meta = formatTurnTimeZoneMetadata({ messageTz: "America/Los_Angeles", settings, hostZone: "UTC", now: Date.UTC(2026, 11, 10, 18, 0, 0) });
  assert.match(meta, /Time zone: America\/Los_Angeles \(source: client/);
  assert.match(meta, /home: America\/Chicago/);
  assert.match(meta, /work: America\/New_York/);

  // Home/work omitted when identical to active zone
  const sameMeta = formatTurnTimeZoneMetadata({ messageTz: "America/Chicago", settings: { timezones: { home: "America/Chicago", work: "America/Chicago" } }, hostZone: "UTC" });
  assert.match(sameMeta, /Time zone: America\/Chicago \(source: client/);
  assert.equal(sameMeta.includes("home:"), false);
  assert.equal(sameMeta.includes("work:"), false);
});

test("Botkins supplies a per-turn clock without client settings and keeps owner zones private", async (t) => {
  const { ws } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const member = ws.chat(ws.createChat(bot.id, "Shared", undefined, "m1"));
  const sent = [];
  const session = { providerId: "botkins", send: async ({prompt}) => { sent.push(prompt); return { text: "ok" }; } };
  const send = (c, message = {}) => ws.sendTurn(session, { id: "run", chatId: c.id, steps: [] }, { message, providerId: "botkins" }, bot, { prompt: "Hello" });
  await send(chat);
  assert.match(sent[0], /source: host.*local time: .*\d{4}/);
  ws.setPreferences({ timezones: { home: "America/Chicago", work: "Asia/Tokyo" } });
  await send(chat, { tz: "Europe/London" });
  assert.match(sent[1], /Europe\/London .*source: client/);
  assert.equal(sent[1].match(/local time:/g).length, 1);
  await send(member);
  assert.doesNotMatch(sent[2], /America\/Chicago|Asia\/Tokyo|Europe\/London/);
  assert.match(sent[2], /UTC.*\d{4}-\d{2}-\d{2}T/);
  assert.equal(chat.messages.length, 0);
});

test("owner turns stamp message.tz, inject per-turn metadata outside cached system prompt, expose resolve_location, and isolate non-owner chats", async (t) => {
  const sentPrompts = [];
  const fake = fakeClient(async (_sid, options) => {
    sentPrompts.push(options.prompt);
    return { data: { content: "ok" } };
  });

  const { ws } = makeWorkspace(t, fake);
  ws.setPreferences({ timezones: { home: "America/Chicago", work: "America/New_York" } });
  const bot = ws.state.bots[0];
  saveProfile(ws, bot.id, "USER.md", "# About me\n- Home address: 742 Evergreen Terrace\n");
  const chat = ws.chat(ws.createChat(bot.id));

  // Turn 1 from Los Angeles
  await ws.submit(chat.id, "What time is my flight?", { tz: "America/Los_Angeles" });
  const firstUser = chat.messages.find((m) => m.role === "user");
  assert.equal(firstUser.tz, "America/Los_Angeles");
  assert.equal(ws.ownerClientTz, "America/Los_Angeles");
  assert.equal(sentPrompts.length, 1);
  assert.match(sentPrompts[0], /\[Time zone: America\/Los_Angeles \(source: client\);.*home: America\/Chicago; work: America\/New_York\]/);

  // Cached system prompt contains static LOCATION_GUIDANCE, NOT dynamic client/home/work tz strings or home address
  const ownerSessionId = [...fake.log.configs.keys()][0];
  const ownerSystem = fake.log.configs.get(ownerSessionId)?.systemMessage?.content ?? "";
  assert.equal(ownerSystem.includes("resolve_location"), true);
  assert.equal(ownerSystem.includes("America/Los_Angeles"), false);
  assert.equal(ownerSystem.includes("America/Chicago"), false);
  assert.equal(ownerSystem.includes("742 Evergreen Terrace"), false);

  // Live resolve_location tool is registered on owner session and reads USER.md home_address on demand
  const ownerSession = fake.log.sessions.get(ownerSessionId);
  const locOut = JSON.parse(await ownerSession.tool("resolve_location", {}));
  assert.equal(locOut.found, true);
  assert.equal(locOut.source, "home_address");
  assert.equal(locOut.location.address, "742 Evergreen Terrace");

  // Turn 2 from London: per-turn metadata changes without altering the cached system prompt prefix
  const stubRun = { id: "stub-run", chatId: chat.id, botId: bot.id };
  const promptPrefixBefore = ws.sessionPrompt(chat, bot, stubRun).instructions;
  await ws.submit(chat.id, "Now I landed in London", { tz: "Europe/London" });
  const promptPrefixAfter = ws.sessionPrompt(chat, bot, stubRun).instructions;
  assert.equal(promptPrefixBefore, promptPrefixAfter);
  assert.match(sentPrompts[1], /\[Time zone: Europe\/London \(source: client\);.*home: America\/Chicago; work: America\/New_York\]/);

  // Automatic messages do NOT stamp message.tz or overwrite ownerClientTz
  const autoTurn = ws.ownerMessageTz(chat, { tz: "Pacific/Auckland", scheduleId: 1 });
  assert.equal(autoTurn, undefined);
  assert.equal(ws.ownerClientTz, "Europe/London");

  // Non-owner-only chat (member chat) gets NO message.tz, NO owner time zones, NO LOCATION_GUIDANCE, NO resolve_location
  const memberChat = ws.chat(ws.createChat(bot.id, "Member chat", undefined, "m1"));
  await ws.submit(memberChat.id, "Hello from member", { tz: "Pacific/Honolulu", author: { memberId: "m1", name: "Alex" } });
  const memberMsg = memberChat.messages.find((m) => m.role === "user");
  assert.equal(memberMsg.tz, undefined);
  assert.equal(ws.ownerClientTz, "Europe/London");
  assert.equal(sentPrompts[2].includes("America/Chicago"), false);
  assert.equal(sentPrompts[2].includes("Europe/London"), false);
  assert.equal(sentPrompts[2].includes("[Time zone:"), false);
  // A member's own private chat resolves the member's location, never the owner's home or places.
  assert.equal(ws.sessionPrompt(memberChat, bot, { id: "stub-m", chatId: memberChat.id, botId: bot.id }).instructions.includes("resolve_location"), true);
  const memberSessionId = [...fake.log.configs.keys()][1];
  const memberSession = fake.log.sessions.get(memberSessionId);
  const memberLoc = JSON.parse(await memberSession.tool("resolve_location", { stated_in_chat: "Denver" }));
  assert.equal(memberLoc.source, "stated_in_chat");
  const memberFallback = JSON.parse(await memberSession.tool("resolve_location", {}));
  assert.equal(memberFallback.found, false);
  assert.equal(JSON.stringify(memberFallback).includes("742 Evergreen Terrace"), false);

  // Shared chat with invited member: filterParts strips message.tz for member view
  const filtered = filterParts(
    { bots: ws.state.bots, chats: [chat], ["chat:" + chat.id]: { ...chat, messages: [...chat.messages] } },
    { kind: "member", memberId: "m1" },
    { members: [{ id: "m1", name: "Alex", groupId: "g1" }], groups: [{ id: "g1", name: "Team", roleId: "r_collab" }], roles: BUILTIN_ROLES, chats: { [chat.id]: ["m1"] } },
  );
  assert.ok(filtered["chat:" + chat.id].messages.length > 0);
  for (const m of filtered["chat:" + chat.id].messages) {
    assert.equal("tz" in m, false);
  }
});

test("message.tz is preserved across queue, steer, join, and turn recovery", (t) => {
  const { ws } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));

  // Join preserves newest valid tz across merged batch and recovery
  const run = { id: "run-join-1", chatId: chat.id, botId: bot.id, status: "Working", recovery: {} };
  const first = { role: "user", text: "First part", runId: run.id, tz: "America/Chicago" };
  chat.messages.push(first);
  const merged = ws.joinMessages(chat, run, first, { list: [], context: "" }, [
    { item: { text: "Second part", tz: "America/Denver" }, attachments: [], refs: { list: [], context: "" } },
  ]);
  assert.equal(merged.tz, "America/Denver");
  const joinedBubble = chat.messages.find((m) => m.joined && m.steeredRunId === run.id);
  assert.equal(joinedBubble.tz, "America/Denver");

  // Rejoined recovery preserves tz from saved joined bubbles
  const recovered = ws.rejoined(chat, run, first);
  assert.equal(recovered.tz, "America/Denver");
});

test("routines, proactive, and upkeep default time zones follow client -> home -> host precedence", (t) => {
  const { ws } = makeWorkspace(t);
  ws.setPreferences({ timezones: { home: "America/Chicago", work: "America/New_York" } });
  const bot = ws.state.bots[0];

  // Proactive and upkeep fall back to settings.timezones.home before host localZone
  assert.equal(ws.proactive.zone, "America/Chicago");
  assert.equal(ws.upkeep.timeZone(), "America/Chicago");
  ws.state.settings.proactive.timezone = "Asia/Tokyo"; // obsolete key must not split the two daily counters
  assert.equal(ws.upkeep.timeZone(), ws.proactive.zone);
  delete ws.state.settings.proactive.timezone;

  // Routine without explicit timezone uses messageTz when given, else home, else host
  const idFromClient = ws.panels.routines.create(
    { botId: bot.id, name: "Client tz routine", prompt: "Ping", cadence: { kind: "daily", time: "08:00" } },
    Date.now(),
    undefined,
    { messageTz: "Asia/Tokyo" },
  );
  assert.equal(ws.state.chats.find((c) => c.id === idFromClient).schedules[0].timezone, "Asia/Tokyo");

  const idFromHome = ws.panels.routines.create(
    { botId: bot.id, name: "Home tz routine", prompt: "Ping", cadence: { kind: "daily", time: "08:00" } },
    Date.now(),
  );
  assert.equal(ws.state.chats.find((c) => c.id === idFromHome).schedules[0].timezone, "America/Chicago");

  // Member routine never receives owner's home timezone
  const idMember = ws.panels.routines.create(
    { botId: bot.id, name: "Member routine", prompt: "Ping", cadence: { kind: "daily", time: "08:00" } },
    Date.now(),
    "member-1",
  );
  assert.equal(ws.state.chats.find((c) => c.id === idMember).schedules[0].timezone, localZone());
});

test("location resolution order follows stated -> message -> phone_read (interactive only) -> last_seen -> home_address -> none", async () => {
  let phoneCalls = 0;
  const readPhoneLocation = async () => {
    phoneCalls++;
    return { city: "Seattle", region: "WA" };
  };

  // Non-owner chat fails closed and never invokes phone_read
  const nonOwner = await resolveLocation({
    privateChat: false,
    interactive: true,
    statedInChat: "Austin",
    readPhoneLocation,
    lastSeen: { label: "Home", event: "enter", at: 1000 },
    homeAddress: "742 Evergreen Terrace",
  });
  assert.equal(nonOwner.found, false);
  assert.equal(nonOwner.source, "none");
  assert.equal(phoneCalls, 0);

  // 1. stated_in_chat wins over everything else
  const s1 = await resolveLocation({
    privateChat: true,
    interactive: true,
    statedInChat: "Denver Airport",
    messageLocation: { city: "Chicago" },
    readPhoneLocation,
    lastSeen: { label: "Home", event: "enter", at: 1000 },
    homeAddress: "742 Evergreen Terrace",
  });
  assert.equal(s1.source, "stated_in_chat");
  assert.equal(s1.location.label, "Denver Airport");
  assert.equal(phoneCalls, 0);

  // 2. message_location wins when not stated in chat
  const s2 = await resolveLocation({
    privateChat: true,
    interactive: true,
    messageLocation: { city: "Chicago", region: "IL" },
    readPhoneLocation,
    lastSeen: { label: "Home", event: "enter", at: 1000 },
    homeAddress: "742 Evergreen Terrace",
  });
  assert.equal(s2.source, "message_location");
  assert.equal(s2.location.city, "Chicago");
  assert.equal(phoneCalls, 0);

  // 3. phone_read runs on interactive owner turns
  const s3 = await resolveLocation({
    privateChat: true,
    interactive: true,
    readPhoneLocation,
    lastSeen: { label: "Home", event: "enter", at: 1000 },
    homeAddress: "742 Evergreen Terrace",
  });
  assert.equal(s3.source, "phone_read");
  assert.equal(s3.location.city, "Seattle");
  assert.equal(phoneCalls, 1);

  // 3b. Unattended/routine/proactive run NEVER invokes phone_read; falls through to step 4 (last_seen)
  const s4Unattended = await resolveLocation({
    privateChat: true,
    interactive: false,
    readPhoneLocation,
    lastSeen: { label: "Work", event: "enter", at: 2000 },
    homeAddress: "742 Evergreen Terrace",
  });
  assert.equal(s4Unattended.source, "last_seen");
  assert.equal(s4Unattended.location.label, "Work");
  assert.equal(s4Unattended.phoneReadSkipped, "unattended");
  assert.equal(phoneCalls, 1);

  // 4. phone_read failure falls through cleanly to last_seen
  const s4Fallback = await resolveLocation({
    privateChat: true,
    interactive: true,
    readPhoneLocation: async () => { throw new Error("phone offline"); },
    lastSeen: { label: "Gym", event: "enter", at: 3000 },
    homeAddress: "742 Evergreen Terrace",
  });
  assert.equal(s4Fallback.source, "last_seen");
  assert.equal(s4Fallback.location.label, "Gym");

  // 5. home_address when earlier sources are absent
  const s5 = await resolveLocation({
    privateChat: true,
    interactive: false,
    homeAddress: "742 Evergreen Terrace, Springfield",
  });
  assert.equal(s5.source, "home_address");
  assert.equal(s5.location.address, "742 Evergreen Terrace, Springfield");
  assert.equal(s5.sensitive, true);

  // 6. none when nothing is available
  const s6 = await resolveLocation({ privateChat: true, interactive: false });
  assert.equal(s6.found, false);
  assert.equal(s6.source, "none");

  // USER.md extraction helper
  assert.equal(
    extractHomeAddressFromUserMd("# About me\n- Time zone: America/Chicago\n- Home address: 742 Evergreen Terrace\n"),
    "742 Evergreen Terrace",
  );
});

test("Spec §6.2 fail-closed privacy: precise location is blocked from bank, prompts, voice digest, proactive evidence, board, goals, and bot export", (t) => {
  const { ws, dir } = makeWorkspace(t);
  const bot = ws.state.bots[0];

  // Detector catches coordinates, street/home addresses, and live location, without false-positiving on time zones or cities
  assert.equal(isPreciseLocationText("37.7749, -122.4194"), true);
  assert.equal(isPreciseLocationText("lat: 37.7749, lng: -122.4194"), true);
  assert.equal(isPreciseLocationText("Home address: 742 Evergreen Terrace"), true);
  assert.equal(isPreciseLocationText("Lives at 123 Main Street"), true);
  assert.equal(isPreciseLocationText("Live location update"), true);
  assert.equal(isPreciseLocationText("Home time zone is America/Chicago"), false);
  assert.equal(isPreciseLocationText("Prefers Austin coffee shops"), false);
  assert.equal(isPreciseLocationText("Never store my home address"), false);
  assert.equal(isPreciseLocationText("2 way street merge"), false);
  assert.equal(isPreciseLocationText("Won 1st place in 2026"), false);
  assert.equal(isPreciseLocationText("100 Market Place"), true);
  assert.equal(isPreciseLocationText("42 Oak Way"), true);

  // 1. continuityGuard rejects precise_location fail-closed even when sensitivity="sensitive" and confidence=0.99
  const chat = ws.chat(ws.createChat(bot.id));
  chat.messages.push({ role: "user", text: "test", time: 1_700_000_000_000, runId: "r1" });
  ws.state.runs.push({ id: "r1", chatId: chat.id, botId: bot.id, status: "Done" });
  const bankCheck = continuityGuard(
    {
      v: 1,
      id: "mem_loc_1",
      kind: "world",
      text: "Home address: 742 Evergreen Terrace",
      confidence: 0.99,
      sensitivity: "sensitive",
      source: { type: "chat", chatId: chat.id, message: 0, messageTime: 1_700_000_000_000, botId: bot.id },
      by: "upkeep:consolidate",
      bots: [bot.id],
      createdAt: 1_700_000_100_000,
      observedAt: 1_700_000_100_000,
      updatedAt: 1_700_000_100_000,
    },
    { ws },
  );
  assert.equal(bankCheck.ok, false);
  assert.equal(bankCheck.reason, "precise-location-forbidden");

  // 2. memory.save rejects coordinates and street addresses
  assert.throws(() => ws.memory.save(bot.id, "Current coordinates 37.7749, -122.4194"));
  assert.throws(() => ws.memory.save(bot.id, "Home address: 742 Evergreen Terrace"));

  // 3. Prompt context strips precise location lines from USER.md while resolve_location can still read it on demand
  saveProfile(ws, bot.id, "USER.md", "# User\n- Prefers concise answers.\n- Home address: 742 Evergreen Terrace\n- Coordinates: 37.7749, -122.4194\n");
  const promptCtx = buildPersonalContext(ws, bot);
  const renderedPrompt = [promptCtx.profile, ...Object.values(promptCtx.parts ?? {})].join("\n");
  assert.equal(renderedPrompt.includes("Prefers concise answers."), true);
  assert.equal(renderedPrompt.includes("742 Evergreen Terrace"), false);
  assert.equal(renderedPrompt.includes("37.7749"), false);

  // 4. Voice digest sensitive filter strips precise location
  const voiceFiltered = filterSensitiveSource("Prefers morning briefs.\nHome address: 742 Evergreen Terrace\nGPS 37.7749, -122.4194\n");
  assert.equal(voiceFiltered.includes("Prefers morning briefs."), true);
  assert.equal(voiceFiltered.includes("742 Evergreen Terrace"), false);
  assert.equal(voiceFiltered.includes("37.7749"), false);

  // 5. Proactive personalEvidence filters out precise location lines
  const evidence = personalEvidence(ws, bot.id, "owner");
  assert.equal(evidence.some((e) => e.text.includes("742 Evergreen Terrace") || e.text.includes("37.7749")), false);

  // 6. Board Feed / Idea / Goal cards reject precise location
  assert.throws(() => ws.board.post({ botId: bot.id, kind: "feed", title: "Home", body: "At 37.7749, -122.4194" }));
  assert.throws(() => ws.board.post({ botId: bot.id, kind: "idea", title: "Visit 123 Main Street", body: "Notes" }));

  // 7. Goal workspaces reject precise location in GOAL.md, notes, and progress log
  assert.throws(() => writeGoalMd(dir, "goal-1", "Deliver to 742 Evergreen Terrace"));
  assert.throws(() => writeGoalNote(dir, "goal-1", "notes/loc.md", "lat: 37.7749, lng: -122.4194"));
  assert.throws(() =>
    appendGoalProgress(dir, "goal-1", {
      text: "Arrived at 37.7749, -122.4194",
      source: { type: "chat", chatId: chat.id, message: 0, messageTime: 1_700_000_000_000, botId: bot.id },
    }, { ws }),
  );

  // 8. Bot export scrubs precise location from exported bot instructions
  bot.instructions = "Be helpful.\nHome address: 742 Evergreen Terrace\n";
  const exported = exportAgent(ws, bot.id, {});
  assert.equal(exported.text.includes("742 Evergreen Terrace"), false);
  assert.equal(exported.warnings.some((w) => /precise location/i.test(w)), true);
  assert.equal(stripPreciseLocationLines("Keep me.\n742 Evergreen Terrace\nKeep me too."), "Keep me.\nKeep me too.");
});

test("geofence payload validation rejects coordinates/radius/unknown fields, debounces repeats, and triggers routines, workflows, and quiet-hours-aware proactive signals", async (t) => {
  const { ws } = makeWorkspace(t);
  ws.setPreferences({ timezones: { home: "UTC" } });
  const bot = ws.state.bots[0];

  // Strict payload validation
  assert.deepEqual(validateGeofencePayload({ label: " Home ", event: "enter", at: 1_700_000_000_000 }), {
    label: "Home",
    event: "enter",
    at: 1_700_000_000_000,
  });
  assert.throws(() => validateGeofencePayload({ label: "Home", event: "enter", at: 1_700_000_000_000, latitude: 37.7749 }));
  assert.throws(() => validateGeofencePayload({ label: "Home", event: "enter", at: 1_700_000_000_000, radius: 150 }));
  assert.throws(() => validateGeofencePayload({ label: "37.7749, -122.4194", event: "enter", at: 1_700_000_000_000 }));
  assert.throws(() => validateGeofencePayload({ label: "742 Evergreen Terrace", event: "enter", at: 1_700_000_000_000 }));
  assert.throws(() => validateGeofencePayload({ label: "Home", event: "dwell", at: 1_700_000_000_000 }));

  // Create owner geofence routines (one for Home enter, one for Home exit, one for Work enter)
  const enterRoutineId = ws.panels.routines.create({
    botId: bot.id,
    name: "Arrived home",
    prompt: "Welcome home checklist",
    cadence: { kind: "geofence", label: "Home", event: "enter" },
  });
  const exitRoutineId = ws.panels.routines.create({
    botId: bot.id,
    name: "Left home",
    prompt: "Leaving home check",
    cadence: { kind: "geofence", label: "Home", event: "exit" },
  });
  const workRoutineId = ws.panels.routines.create({
    botId: bot.id,
    name: "Arrived work",
    prompt: "Work brief",
    cadence: { kind: "geofence", label: "Work", event: "enter" },
  });
  // Member cannot create geofence routine
  assert.throws(() =>
    ws.panels.routines.create(
      { botId: bot.id, name: "Member geo", prompt: "Nope", cadence: { kind: "geofence", label: "Home", event: "enter" } },
      Date.now(),
      "member-1",
    ),
  );

  // Create workflow with geofence trigger
  const wf = ws.workflows.create({
    name: "Home arrival workflow",
    enabled: true,
    nodes: [
      { id: "trig1", kind: "trigger", triggerKind: "geofence", label: "Home enter", position: { x: 0, y: 0 }, config: { label: "Home", event: "enter" } },
      { id: "out1", kind: "output", label: "Notify", position: { x: 200, y: 0 }, config: { target: "notification", message: "Entered {{label}}" } },
    ],
    edges: [{ id: "e1", from: "trig1", to: "out1" }],
  });

  // Track dispatches cleanly without waiting on fake turns
  const dispatched = [];
  const origSend = ws.send.bind(ws);
  ws.send = async (chatId, text, ctx) => {
    dispatched.push({ chatId, text, ctx });
    return null;
  };
  t.after(() => { ws.send = origSend; });

  const router = new GeofenceRouter(ws, { debounceMs: 60_000 });
  const t0 = Date.UTC(2026, 11, 10, 14, 0, 0);

  // Rejects member and gadget callers
  await assert.rejects(() => router.receive({ label: "Home", event: "enter", at: t0 }, { memberId: "m1" }));
  await assert.rejects(() => router.receive({ label: "Home", event: "enter", at: t0 }, { kind: "gadget" }));

  // Simulated enter "Home": triggers enterRoutineId and workflow wf, NOT exitRoutineId or workRoutineId
  const resEnter = await router.receive({ label: "Home", event: "enter", at: t0 }, { kind: "phone", now: t0 });
  assert.equal(resEnter.ok, true);
  assert.equal(resEnter.deduped, false);
  assert.deepEqual(resEnter.routines, [enterRoutineId]);
  assert.equal(resEnter.workflows.length, 1);
  assert.equal(resEnter.workflows[0].workflowId, wf.id);
  assert.deepEqual(router.lastSeen(), { label: "Home", event: "enter", at: t0 });
  assert.equal(dispatched.some((d) => d.chatId === enterRoutineId && d.text.includes('entered "Home"')), true);
  assert.equal(dispatched.some((d) => d.chatId === exitRoutineId || d.chatId === workRoutineId), false);

  // Repeated enter within debounce window is deduplicated
  const resDup = await router.receive({ label: "Home", event: "enter", at: t0 + 10_000 }, { kind: "phone", now: t0 + 10_000 });
  assert.equal(resDup.deduped, true);
  assert.deepEqual(resDup.routines, []);
  assert.deepEqual(resDup.workflows, []);

  // Simulated exit "Home": triggers exitRoutineId only
  const resExit = await router.receive({ label: "Home", event: "exit", at: t0 + 20_000 }, { kind: "phone", now: t0 + 20_000 });
  assert.equal(resExit.deduped, false);
  assert.deepEqual(resExit.routines, [exitRoutineId]);
  assert.equal(resExit.workflows.length, 0);
  assert.deepEqual(router.lastSeen(), { label: "Home", event: "exit", at: t0 + 20_000 });

  // Proactive geofence signal honors quiet hours (evaluated in settings.timezones.home) & PROACTIVE_PREFERENCES.md "Never tell me about"
  ws.setPreferences({
    timezones: { home: "UTC" },
    proactive: { enabled: true },
    notifications: { quietHours: { enabled: true, start: "22:00", end: "07:00" } },
  });
  ws.proactive.setBot(bot.id, { enabled: true, setUp: true, watch: ["context"], maxPerDay: 6, people: { owner: { on: true } } });

  // During quiet hours (23:00 UTC host receipt time) -> suppressed
  const quietResult = await ws.proactive.onGeofence({
    label: "Gym",
    event: "enter",
    at: Date.UTC(2026, 11, 10, 23, 0, 0),
    receivedAt: Date.UTC(2026, 11, 10, 23, 0, 0),
  });
  assert.equal(quietResult.delivered, false);
  assert.equal(quietResult.reason, "quiet-hours");

  // Outside quiet hours (15:00 UTC host receipt time) with hard-silence rule for Gym -> skipped by never-rule
  saveProfile(ws, bot.id, "PROACTIVE_PREFERENCES.md", "# Proactive preferences\n\n## Never tell me about\n- Gym\n");
  const neverResult = await ws.proactive.onGeofence({
    label: "Gym",
    event: "enter",
    at: Date.UTC(2026, 11, 10, 15, 0, 0),
    receivedAt: Date.UTC(2026, 11, 10, 15, 0, 0),
  });
  assert.equal(neverResult.delivered, false);
  assert.equal(neverResult.reason, "never-rule");

  // Outside quiet hours for allowed place ("Office") -> delivered to active owner proactive bot
  t.mock.method(Date, "now", () => Date.UTC(2026, 11, 10, 15, 30, 0));
  const okProactive = await ws.proactive.onGeofence({ label: "Office", event: "enter", at: Date.UTC(2026, 11, 10, 15, 30, 0), receivedAt: Date.UTC(2026, 11, 10, 15, 30, 0) });
  assert.equal(okProactive.delivered, true);
  assert.deepEqual(okProactive.bots, [bot.id]);
});

test("Round 1 P0-1 & P1-6: phone_location reads the turn person's phone only in their private chat, and tool policy applies at dispatch", async (t) => {
  const { ws } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const ownerChat = ws.chat(ws.createChat(bot.id));
  const memberChat = ws.chat(ws.createChat(bot.id, "Member chat", undefined, "m1"));
  const sharedChat = ws.chat(ws.createChat(bot.id));
  ws.peopleOf = (chatId) => (chatId === sharedChat.id ? { invited: ["m1"] } : { invited: [] });

  let phoneCalled = 0;
  const asked = [];
  ws.phone.source = () => ({
    tools: (_botId, person) => (asked.push(person), [{ name: "phone_location", readOnly: true, description: "loc", parameters: { type: "object", properties: {} } }]),
    call: async () => {
      phoneCalled++;
      return JSON.stringify({ detail: "city", city: "Austin", region: "TX" });
    },
  });

  const liveRun = { id: "r-live", chatId: ownerChat.id, botId: bot.id, status: "Working" };
  const routineRun = { id: "r-routine", chatId: ownerChat.id, botId: bot.id, status: "Working", scheduleId: 1 };

  // A member's own private chat reads the member's phone; shared and routine turns fail closed.
  assert.equal(canUsePhoneLocation(ws, ownerChat, liveRun), true);
  assert.equal(canUsePhoneLocation(ws, memberChat, liveRun), true);
  assert.equal(canUsePhoneLocation(ws, sharedChat, liveRun), false);
  assert.equal(canUsePhoneLocation(ws, ownerChat, routineRun), false);
  // The member writing in the owner's chat is not that chat's only person.
  assert.equal(canUsePhoneLocation(ws, ownerChat, liveRun, { author: { memberId: "m1" } }), false);

  assert.notEqual(policyFor(ws, bot, memberChat, liveRun, null, "phone_location"), "denied");
  assert.equal(policyFor(ws, bot, sharedChat, liveRun, null, "phone_location"), "denied");
  assert.equal(policyFor(ws, bot, ownerChat, routineRun, null, "phone_location"), "denied");
  assert.notEqual(policyFor(ws, bot, memberChat, liveRun, null, "resolve_location"), "denied");
  assert.equal(policyFor(ws, bot, sharedChat, liveRun, null, "resolve_location"), "denied");

  // PhoneTools.tools asks the link for the turn person's own phones.
  asked.length = 0;
  assert.equal(ws.phone.tools(bot, memberChat, liveRun, {}).some((tool) => tool.name === "phone_location"), true);
  assert.equal(ws.phone.tools(bot, sharedChat, liveRun, {}).some((tool) => tool.name === "phone_location"), false);
  assert.equal(ws.phone.tools(bot, ownerChat, liveRun, {}).some((tool) => tool.name === "phone_location"), true);
  assert.deepEqual(asked, ["m1", "owner", "owner"]);

  // readLocation respects bot/host tool policy (P1-6): when phone_location is off, step 3 is skipped
  ws.setBotToolPolicy(bot.id, "phone_location", "off", { scope: "tool" });
  const deniedRead = await ws.phone.readLocation({ detail: "city", botId: bot.id, chatId: ownerChat.id, run: liveRun, task: {} });
  assert.equal(deniedRead, null);
  assert.equal(phoneCalled, 0);
});

test("Round 1 P0-2, P1-5 & P2-16: geofence workflows/runs and geofence routine chats are hidden from members and blocked on member calls", async (t) => {
  const { ws } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const team = {
    members: [{ id: "m1", name: "Alex", groupId: "g1" }],
    groups: [{ id: "g1", name: "Team", roleId: "r_collab" }],
    roles: BUILTIN_ROLES,
    chats: {},
  };
  const member = { kind: "member", memberId: "m1" };

  const geoWf = ws.workflows.create({
    name: "Owner Home Geo",
    enabled: true,
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "geofence", label: "Home", position: { x: 0, y: 0 }, config: { label: "Home", event: "enter" } },
      { id: "o1", kind: "output", label: "Notify", position: { x: 200, y: 0 }, config: { target: "notification", message: "Hi" } },
    ],
    edges: [{ id: "e1", from: "t1", to: "o1" }],
  });
  const regularWf = ws.workflows.create({
    name: "Regular Manual",
    enabled: true,
    nodes: [
      { id: "t2", kind: "trigger", triggerKind: "manual", label: "Manual", position: { x: 0, y: 0 }, config: {} },
      { id: "o2", kind: "output", label: "Notify", position: { x: 200, y: 0 }, config: { target: "notification", message: "Hi" } },
    ],
    edges: [{ id: "e2", from: "t2", to: "o2" }],
  });

  // Member filterParts drops geofence workflow and its runs
  const filtered = filterParts(
    {
      bots: ws.state.bots,
      workflows: [geoWf, regularWf],
      workflowRuns: [
        { id: "wr1", workflowId: geoWf.id, triggerKind: "geofence", status: "completed" },
        { id: "wr2", workflowId: regularWf.id, triggerKind: "manual", status: "completed" },
      ],
    },
    member,
    team,
  );
  assert.deepEqual(filtered.workflows.map((w) => w.id), [regularWf.id]);
  assert.deepEqual(filtered.workflowRuns.map((r) => r.id), ["wr2"]);

  // Member authorize blocks geofence workflow & routine creation/edit/run
  const lookups = { bot: (id) => ws.state.bots.find((b) => b.id === id), workflow: (id) => (id === geoWf.id ? geoWf : regularWf), chat: () => null };
  assert.ok(authorize(member, team, "workflowCreate", [{ nodes: [{ kind: "trigger", triggerKind: "geofence" }] }], lookups));
  assert.ok(authorize(member, team, "workflowUpdate", [geoWf.id, { name: "Renamed" }], lookups));
  assert.ok(authorize(member, team, "workflowRun", [geoWf.id], lookups));
  assert.ok(authorize(member, team, "createRoutine", [{ botId: bot.id, cadence: { kind: "geofence", label: "Home", event: "enter" } }], lookups));

  // Shared geofence routine chat refuses geofence dispatch (P0-2)
  const geoRoutineId = ws.panels.routines.create({
    botId: bot.id,
    name: "Geo Routine",
    prompt: "Check home",
    cadence: { kind: "geofence", label: "Home", event: "enter" },
  });
  ws.peopleOf = (chatId) => (chatId === geoRoutineId ? { invited: ["m1"] } : { invited: [] });
  const triggered = await ws.panels.routines.onGeofence({ label: "Home", event: "enter", at: Date.now() });
  assert.deepEqual(triggered, []);

  // P2-16: link.messages pagination (chatPart with member:true) strips message.tz, location, and geofence trigger prompts
  const shared = ws.chat(ws.createChat(bot.id));
  shared.messages.push(
    { role: "user", text: "Hi", tz: "America/Chicago", location: { city: "Chicago" }, time: 1000 },
    { role: "user", text: '[Geofence trigger: entered "Home" at 2026-12-10T12:00:00.000Z]\n\nCheck', time: 2000 },
  );
  const memberPage = chatPart({ chats: [shared], runs: [] }, shared.id, [], { member: true });
  assert.equal("tz" in memberPage.messages[0], false);
  assert.equal("location" in memberPage.messages[0], false);
  assert.equal(memberPage.messages[1].text.includes("Home"), false);
});

test("Round 1 P0-3 & P0-4: proactive/live-voice strip USER.md precise location and location steps redact on write & read", (t) => {
  const { ws } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  saveProfile(ws, bot.id, "USER.md", "# About me\n- Name: Pat\n- Home address: 742 Evergreen Terrace\n- Coordinates: 37.7749, -122.4194\n");

  // Disk file stays intact for resolve_location step 5
  assert.equal(extractHomeAddressFromUserMd(readProfile(ws, bot.id, "USER.md")), "742 Evergreen Terrace");

  // All prompt projections strip precise location
  const proj = profileContext(ws, bot.id);
  assert.equal(proj.includes("Name: Pat"), true);
  assert.equal(proj.includes("742 Evergreen Terrace"), false);
  assert.equal(proj.includes("37.7749"), false);

  const voiceChat = ws.chat(ws.createChat(bot.id));
  const voiceNotes = liveContextFor(ws, { chatId: voiceChat.id, botId: bot.id });
  assert.equal(String(voiceNotes.user ?? "").includes("742 Evergreen Terrace"), false);
  assert.equal(String(voiceNotes.user ?? "").includes("37.7749"), false);

  const liveInstr = liveInstructions({ name: bot.name }, { user: "Name: Pat\nHome address: 742 Evergreen Terrace\n37.7749, -122.4194" });
  assert.equal(liveInstr.includes("742 Evergreen Terrace"), false);
  assert.equal(liveInstr.includes("37.7749"), false);

  const proEvidence = personalEvidence(ws, bot.id, "owner");
  assert.equal(proEvidence.some((e) => e.text.includes("742 Evergreen Terrace") || e.text.includes("37.7749")), false);

  const proCtx = readOwnerProactiveContext(ws, bot.id);
  assert.equal(proCtx.preferences.includes("742 Evergreen Terrace"), false);

  // P0-4: activity.mjs redacts resolve_location & phone_location inputs/outputs on write
  const run = { id: "run-loc-1", chatId: "c1", steps: [] };
  recordActivity(run, {
    type: "tool.execution_start",
    data: { toolCallId: "tc1", toolName: "resolve_location", arguments: { stated_in_chat: "742 Evergreen Terrace", detail: "exact" } },
  }, () => {});
  recordActivity(run, {
    type: "tool.execution_complete",
    data: {
      toolCallId: "tc1",
      success: true,
      result: { content: JSON.stringify({ found: true, source: "phone_read", location: { latitude: 37.7749, longitude: -122.4194, address: "742 Evergreen Terrace" } }) },
    },
  }, () => {});
  assert.equal(run.steps[0].input.includes("742 Evergreen Terrace"), false);
  assert.equal(run.steps[0].output.includes("37.7749"), false);
  assert.equal(run.steps[0].output.includes("742 Evergreen Terrace"), false);
  assert.deepEqual(JSON.parse(run.steps[0].output), { found: true, source: "phone_read", granularity: "exact", status: "ok" });

  // Redacts legacy unredacted persisted location steps on read via workspace.stepDetail and link/parts stepDetail
  const chat = ws.chat(ws.createChat(bot.id));
  const legacyRun = {
    id: "run-legacy-loc",
    chatId: chat.id,
    steps: [
      {
        id: "s-old",
        name: "phone_location",
        status: "Done",
        input: '{"detail":"exact"}',
        output: '{"latitude":37.7749,"longitude":-122.4194,"address":"742 Evergreen Terrace"}',
      },
    ],
  };
  ws.state.runs.push(legacyRun);
  chat.messages.push({ role: "user", text: "Where am I?", runId: legacyRun.id, time: Date.now() });
  const wsRead = ws.stepDetail(chat.id, legacyRun.id, "s-old");
  assert.equal(wsRead.output.includes("37.7749"), false);
  assert.equal(wsRead.output.includes("742 Evergreen Terrace"), false);
  const linkRead = linkStepDetail(ws.state, chat.id, legacyRun.id, "s-old");
  assert.equal(linkRead.output.includes("37.7749"), false);
  assert.equal(linkRead.output.includes("742 Evergreen Terrace"), false);
  const page = chatPart(ws.state, chat.id, [legacyRun]);
  assert.equal(page.runs[0].steps[0].output.includes("37.7749"), false);
});

test("Round 1 P1-8, P1-9, P1-10, P1-11, P1-13, P1-14: external trigger, stale/desktop rejection, turn message.location, proactive decide, board links, linkCapabilities", async (t) => {
  // P1-8: geofence is an external trigger kind
  assert.equal(WORKFLOW_EXTERNAL_TRIGGER_KINDS.includes("geofence"), true);

  // P1-14: timezones-v1 gated in linkCapabilities
  assert.equal(linkCapabilities(new Set()).includes("timezones-v1"), false);
  assert.equal(linkCapabilities(new Set(["setPreferences", "send"])).includes("timezones-v1"), true);

  const fake = fakeClient(async () => ({ data: { content: "ok" } }));
  const { ws } = makeWorkspace(t, fake);
  const bot = ws.state.bots[0];

  // P1-13: board card links reject coordinates and street addresses in title or encoded/decoded URL
  assert.throws(() =>
    ws.board.post(bot.id, {
      kind: "feed",
      title: "Map",
      body: "Safe body",
      links: [{ title: "742 Evergreen Terrace", url: "https://example.com" }],
    }),
  );
  assert.throws(() =>
    ws.board.post(bot.id, {
      kind: "feed",
      title: "Map",
      body: "Safe body",
      links: [{ title: "Pin", url: "https://maps.example.com/?q=37.7749%2C-122.4194" }],
    }),
  );
  const safeCard = ws.board.post(bot.id, { kind: "idea", title: "Idea", body: "Safe" });
  assert.throws(() =>
    ws.board.update(safeCard.id, { links: [{ title: "Home", url: "https://example.com/?addr=742+Evergreen+Terrace" }] }),
  );

  // P1-9: reject desktop caller, stale event, future event, out-of-order event, and coalesce open workflow runs
  const router = new GeofenceRouter(ws, { debounceMs: 60_000, maxAgeMs: 600_000, maxFutureMs: 120_000 });
  const now = Date.UTC(2026, 11, 10, 16, 0, 0);
  await assert.rejects(() => router.receive({ label: "Home", event: "enter", at: now }, { kind: "desktop", now }));

  const staleRes = await router.receive({ label: "Home", event: "enter", at: now - 700_000 }, { kind: "phone", now });
  assert.equal(staleRes.stale, true);
  assert.equal(staleRes.reason, "stale");

  const futureRes = await router.receive({ label: "Home", event: "enter", at: now + 300_000 }, { kind: "phone", now });
  assert.equal(futureRes.stale, true);
  assert.equal(futureRes.reason, "future-timestamp");

  // First fresh event accepted; older timestamp for same place rejected as out-of-order
  const freshRes = await router.receive({ label: "Home", event: "enter", at: now - 5_000 }, { kind: "phone", now });
  assert.equal(freshRes.deduped, false);
  const outOfOrder = await router.receive({ label: "Home", event: "exit", at: now - 10_000 }, { kind: "phone", now: now + 70_000 });
  assert.equal(outOfOrder.stale, true);
  assert.equal(outOfOrder.reason, "out-of-order");

  // Coalesce open workflow runs on rapid transitions
  const wf = ws.workflows.create({
    name: "Coalesced geo wf",
    enabled: true,
    nodes: [
      { id: "tg", kind: "trigger", triggerKind: "geofence", label: "Work", position: { x: 0, y: 0 }, config: { label: "Work", event: "both" } },
      { id: "o", kind: "output", label: "Out", position: { x: 200, y: 0 }, config: { target: "notification", message: "{{label}}" } },
    ],
    edges: [{ id: "e", from: "tg", to: "o" }],
  });
  ws.workflows.runs.push({ id: "open-run", workflowId: wf.id, triggerKind: "geofence", status: "running" });
  const coalesced = ws.workflows.onGeofence({ label: "Work", event: "enter", at: now });
  assert.deepEqual(coalesced, []);

  // P1-10: turn-scoped message.location resolves at step 2 live and is cleaned up after turn (never stored on chat.messages)
  const chat = ws.chat(ws.createChat(bot.id));
  let resolvedDuringTurn = null;
  const origStart = ws.startTurn.bind(ws);
  ws.startTurn = async (c, b, m, r, rec) => {
    const tool = ws.resolveLocationTool(b, c, r, {});
    resolvedDuringTurn = JSON.parse(await tool.handler({}));
    return origStart(c, b, m, r, rec);
  };
  await ws.submit(chat.id, "Find coffee nearby", { location: { city: "Denver", region: "CO" } });
  assert.equal(resolvedDuringTurn.found, true);
  assert.equal(resolvedDuringTurn.source, "message_location");
  assert.equal(resolvedDuringTurn.location.city, "Denver");
  assert.equal("location" in chat.messages[0], false);
  assert.equal(ws.turnLocations.size, 0);

  // P1-11: proactive geofence event passes refreshEvidence & decide (does not silently defer)
  ws.setPreferences({ timezones: { home: "UTC" }, proactive: { enabled: true }, notifications: { quietHours: { enabled: false } } });
  ws.proactive.setBot(bot.id, { enabled: true, setUp: true, watch: ["context"], maxPerDay: 6, people: { owner: { on: true } } });
  const liveNow = Date.now();
  const registered = ws.proactive.registerGeofenceEvent({ label: "Office", event: "enter", at: liveNow }, liveNow);
  const check = ws.proactive.wake(bot.id, "geofence", liveNow, "owner", {
    geofence: { label: "Office", event: "enter", at: liveNow, eventId: registered.eventId, receivedAt: liveNow },
  });
  assert.ok(check, "wake should build a proactive check for fresh geofence event");
  assert.equal(check.geofenceEventId, registered.eventId);
  ws.proactive.prompt(bot.id, check);
  assert.equal(ws.proactive.refreshEvidence(bot.id, check), true);
  const evId = check.evidence.find((e) => e.kind === "signal")?.id;
  assert.ok(evId);
  const proRoutine = ws.proactive.routine(bot.id, "owner");
  assert.ok(proRoutine?.chat);
  stubVerifier(ws);
  ws.proactive.prompt(bot.id, check);
  const delivered = await ws.proactive.decide(proRoutine.chat, check, {
    candidates: [
      {
        title: "Arrived at Office",
        method: "alert",
        why: "You arrived at Office.",
        refs: [evId],
        next: "Open your work checklist today.",
      },
    ],
  });
  assert.notEqual(delivered, "[SILENT]");
  assert.equal(String(delivered).includes("Office"), true);

  // Backdated client `at` cannot bypass quiet hours when host receipt time `receivedAt` is inside quiet hours
  ws.setPreferences({ notifications: { quietHours: { enabled: true, start: "22:00", end: "07:00" } } });
  const quietBypassAttempt = await ws.proactive.onGeofence({
    label: "Office",
    event: "enter",
    at: Date.UTC(2026, 11, 10, 14, 0, 0),
    receivedAt: Date.UTC(2026, 11, 10, 23, 30, 0),
  });
  assert.equal(quietBypassAttempt.delivered, false);
  assert.equal(quietBypassAttempt.reason, "quiet-hours");
});

test("Round 1 P1-12 & P1-15: headless split bridge forwards geofence events & script routines receive non-coordinate geofence env vars", async (t) => {
  // P1-12: headless workspaceActions + headlessBackend bridge onGeofence and report geofence capability accurately
  const seen = [];
  const wsBackend = {
    subscribe: () => () => {},
    snapshot: () => ({ bots: [], chats: [], runs: [], settings: {} }),
    capabilities: ["timezones-v1"],
    screen: { displays: async () => [], permissions: async () => ({}), capture: async () => ({}) },
    spaces: null,
    extras: {},
    onGeofence: async (payload, meta) => {
      seen.push({ payload, meta });
      return { ok: true, routed: true };
    },
  };
  const actions = workspaceActions(wsBackend, () => {});
  t.after(() => actions.unsubscribe());
  const bridge = headlessBackend((method, args = []) => actions.dispatch(method, args), "0.0.0-test");
  assert.equal(bridge.backend.onGeofence, undefined);
  await bridge.refresh();
  assert.equal(typeof bridge.backend.onGeofence, "function");
  const bridged = await bridge.backend.onGeofence({ label: "Home", event: "enter", at: 1_700_000_000_000 }, { deviceId: "d1", kind: "phone" });
  assert.deepEqual(bridged, { ok: true, routed: true });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].payload, { label: "Home", event: "enter", at: 1_700_000_000_000 });

  // Older workspace without onGeofence -> bridge.backend.onGeofence stays undefined
  const oldActions = workspaceActions({ ...wsBackend, onGeofence: undefined }, () => {});
  t.after(() => oldActions.unsubscribe());
  const oldBridge = headlessBackend((method, args = []) => oldActions.dispatch(method, args), "0.0.0-test");
  await oldBridge.refresh();
  assert.equal(oldBridge.backend.onGeofence, undefined);

  // P1-15: script routine triggered by geofence receives BOTKINS_GEOFENCE_LABEL/EVENT/AT env vars (no coords)
  const { ws } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const routineId = ws.panels.routines.create({
    botId: bot.id,
    name: "Geofence Script",
    script: 'printf "%s|%s|%s" "$BOTKINS_GEOFENCE_LABEL" "$BOTKINS_GEOFENCE_EVENT" "$BOTKINS_GEOFENCE_AT"',
    cadence: { kind: "geofence", label: "Gym", event: "enter" },
  });
  const fired = await ws.panels.routines.onGeofence({ label: "Gym", event: "enter", at: Date.UTC(2026, 11, 10, 18, 0, 0) });
  assert.deepEqual(fired, [routineId]);
  // Wait briefly for the shell script step to finish
  const deadline = Date.now() + 5_000;
  let scriptStep;
  while (Date.now() < deadline) {
    const run = ws.state.runs.find((r) => r.chatId === routineId);
    scriptStep = run?.steps?.[0];
    if (scriptStep && scriptStep.status !== "Running") break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(scriptStep?.status, "Done");
  assert.equal(String(scriptStep?.output ?? "").trim(), "Gym|enter|2026-12-10T18:00:00.000Z");

  // P1-15: UI-created owner routines fall back to ws.ownerClientTz when messageTz is omitted
  ws.ownerClientTz = "Asia/Tokyo";
  const uiRoutineId = ws.panels.routines.create({
    botId: bot.id,
    name: "UI Owner Routine",
    prompt: "Check inbox",
    cadence: { kind: "daily", time: "09:00" },
  });
  const uiRoutine = ws.chat(uiRoutineId)?.schedules?.[0];
  assert.equal(uiRoutine?.timezone, "Asia/Tokyo");
});
