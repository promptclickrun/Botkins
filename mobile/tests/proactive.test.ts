// A bot's Proactive agent ("proactive-agent-v2", "proactive-team-v1"): how the phone reads what the computer sends
// (tolerantly), the setup steps and what they save, and, through the link against the demo computer, who may change
// what: the owner anything, a member only their own entry, and each person is sent only their own.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { proactivePatch } from "../link-host/proactive-rules.mjs";
import { type FetchLike, LinkClient, checkJoin, pair, startJoin } from "../src/link/client";
import { ALERT, isPaused, logWords, peopleOf, personLine, proactiveBots, proactiveOf, proactiveRules, proactiveStanding, proactiveSummary, recentLog, verificationWarning, WIZARD, WIZARD_STEPS, wizardPatch, wizardPeople, wizardReady, wizardStart } from "../src/features/bots/proactive";
import type { ProactiveBot, ProactivePart } from "../src/link/types";
import { ACTIVE_HOURS_DEFAULT, activeHoursOf, activeHoursPatch, activeHoursWords, ALERT_CAP_NOTE, alertsTodayWords, CHECK_NOW_OUTSIDE, checkNowState, checkStatusOf, checkStatusWords, daysWords, inActiveHours, toggleDay } from "../src/features/bots/proactive";

const OWNER = { id: "owner", manages: true };

test("an agent is read with the usual settings for what the computer left out or sent in a shape this phone doesn't know", () => {
  assert.deepEqual(proactiveOf(undefined), { enabled: false, setUp: false, every: 30, sweepHours: 3, maxPerDay: 6, deliver: "chat", watch: ["runs", "tasks", "requests", "context"], instructions: "", people: {} });
  const odd = { enabled: true, setUp: "yes", every: "soon", sweepHours: -1, maxPerDay: 20, deliver: "carrier pigeon", watch: ["runs", "gossip", 5], instructions: 7, people: { owner: { on: true }, bad: 3, m_a: { on: "x", notify: false } }, extra: "kept" } as unknown as ProactiveBot;
  const read = proactiveOf(odd);
  assert.deepEqual([read.enabled, read.setUp, read.every, read.sweepHours, read.maxPerDay, read.deliver, read.watch, read.instructions], [true, false, 30, 3, 20, "chat", ["runs"], ""]);
  assert.deepEqual(read.people, { owner: { on: true, notify: true }, m_a: { on: false, notify: false } });
  assert.equal((read as { extra?: string }).extra, "kept", "what a newer computer adds is not thrown away");
  // A value this phone has no choice for is shown, not changed: the computer may offer more later.
  assert.equal(proactiveOf({ enabled: true, every: 5 }).every, 5);
  assert.deepEqual(peopleOf({ enabled: true, people: "nope" } as unknown as ProactiveBot), {});
});

test("what a person may change: the owner everything, a managing member the shared settings, anyone else only their own alerts", () => {
  const entry: ProactiveBot = { enabled: true, setUp: true, people: { owner: { on: true, notify: true }, m_b: { on: true, notify: false } } };
  const owner = proactiveRules(entry, OWNER);
  assert.deepEqual([owner.shared, owner.all, owner.lookAround, owner.any], [true, true, true, true]);
  assert.deepEqual(owner.watches.map((watch) => watch.id), ["context", "runs", "tasks", "requests"]);
  const manager = proactiveRules(entry, { id: "m_a", manages: true });
  assert.deepEqual([manager.shared, manager.all, manager.lookAround, manager.mine, manager.any], [true, false, false, undefined, true]);
  assert.deepEqual(manager.watches.map((watch) => watch.id), ["context", "runs", "requests"], "tasks are the owner's");
  const listed = proactiveRules(entry, { id: "m_b", manages: false });
  assert.deepEqual([listed.shared, listed.all, listed.any], [false, false, true]);
  assert.deepEqual(listed.mine, { on: true, notify: false });
  assert.equal(proactiveRules(entry, { id: "m_c", manages: false }).any, false, "someone the bot doesn't look out for, whose role doesn't manage it, has nothing to change");
  assert.deepEqual(proactiveRules(undefined, OWNER, false).watches.map((watch) => watch.id), ["runs", "tasks", "requests"], "an older host never gets a context watch");
});

test("where a bot's agent stands for the person looking", () => {
  const part = { enabled: true };
  assert.equal(proactiveStanding(part, undefined, "owner"), "setup");
  assert.equal(proactiveStanding(part, { enabled: true, setUp: false, people: { owner: { on: true, notify: true } } }, "owner"), "setup", "on, but its setup steps are not finished: nothing runs");
  const entry = { enabled: true, setUp: true, people: { owner: { on: true, notify: true }, m_a: { on: false, notify: true } } };
  assert.equal(proactiveStanding(part, entry, "owner"), "on");
  assert.equal(proactiveStanding({ enabled: false }, entry, "owner"), "paused");
  assert.equal(proactiveStanding(part, { ...entry, enabled: false }, "owner"), "off");
  assert.equal(proactiveStanding(part, entry, "m_a"), "mine-off");
  assert.equal(proactiveStanding(part, entry, "m_b"), "out");
  assert.deepEqual([personLine({ on: true, notify: true }), personLine({ on: true, notify: false }), personLine({ on: false, notify: true })], ["On · notified", "On · not notified", "Off"]);
});

test("the setup steps: four of them, the person running them ticked, and what finishing saves", () => {
  assert.deepEqual(WIZARD_STEPS, ["people", "notify", "matters", "often"]);
  assert.equal(WIZARD.title.people("Mira"), "Who should Mira look out for?");
  assert.equal(WIZARD.title.notify("Mira"), "Who gets notified?");
  assert.equal(WIZARD.title.matters("Mira"), "What matters most?");
  assert.equal(WIZARD.title.often("Mira"), "How often");
  assert.match(WIZARD.note.often, /more of the bot's model plan/);
  for (const words of [...Object.values(WIZARD.note), ...WIZARD_STEPS.map((step) => WIZARD.title[step]("Mira")), ...Object.values(ALERT)]) assert.doesNotMatch(words, /Proactive agent/);

  const team = {
    people: [{ id: "owner", name: "Alex" }],
    roles: [{ id: "r_see", perms: { agents: ["view", "chat"] }, bots: ["bot-mira"] }, { id: "r_none", perms: { agents: ["view"] }, bots: [] as string[] }],
    groups: [{ id: "g_see", roleId: "r_see" }, { id: "g_none", roleId: "r_none" }],
    members: [{ id: "m_sam", name: "Sam", groupId: "g_see" }, { id: "m_pat", name: "Pat", groupId: "g_none" }],
  };
  // The owner is shown everyone whose role sees the bot; they are ticked, nobody else is.
  const people = wizardPeople(team, "bot-mira", OWNER);
  assert.deepEqual(people, [{ id: "owner", name: "Alex", you: true }, { id: "m_sam", name: "Sam", you: false }]);
  const draft = wizardStart(undefined, OWNER, people);
  assert.deepEqual(draft, { people: { owner: { on: true, notify: true }, m_sam: { on: false, notify: true } }, watch: ["runs", "tasks", "requests", "context"], instructions: "", sweepHours: 3, every: 30, maxPerDay: 6 });
  assert.equal(wizardReady(draft), true);
  assert.equal(wizardReady({ ...draft, people: { owner: { on: false, notify: true } } }), false);

  // Finishing: set up and on, each ticked person on with their notify choice, the free line saved as the rules.
  const chosen = { ...draft, people: { owner: { on: true, notify: true }, m_sam: { on: true, notify: false } }, watch: ["runs", "requests"], instructions: "  Tell me about my manager the same day. ", sweepHours: 0, every: 60, maxPerDay: 3 };
  assert.deepEqual(wizardPatch(chosen, undefined, OWNER), {
    setUp: true,
    enabled: true,
    people: { owner: { on: true, notify: true }, m_sam: { on: true, notify: false } },
    watch: ["runs", "requests"],
    instructions: "Tell me about my manager the same day.",
    every: 60,
    maxPerDay: 3,
    sweepHours: 0,
  });
  // Run again later: what was set is shown, and unticking a person takes them out.
  const before = { enabled: true, setUp: true, every: 60, maxPerDay: 3, sweepHours: 0, watch: ["runs"], instructions: "Mine.", people: { owner: { on: true, notify: false }, m_sam: { on: true, notify: true } } };
  const again = wizardStart(before, OWNER, people);
  assert.deepEqual([again.people, again.every, again.instructions], [{ owner: { on: true, notify: false }, m_sam: { on: true, notify: true } }, 60, "Mine."]);
  assert.deepEqual(wizardPatch({ ...again, people: { ...again.people, m_sam: { on: false, notify: true } } }, before, OWNER).people, { owner: { on: true, notify: false }, m_sam: null });

  // A member is shown only themselves, never look-around or tasks, and their change names nobody else.
  const sam = { id: "m_sam", name: "Sam", manages: true };
  const samPeople = wizardPeople(team, "bot-mira", sam);
  assert.deepEqual(samPeople, [{ id: "m_sam", name: "Sam", you: true }]);
  const samDraft = wizardStart(undefined, sam, samPeople);
  assert.deepEqual([samDraft.people, samDraft.watch, samDraft.sweepHours], [{ m_sam: { on: true, notify: true } }, ["runs", "requests", "context"], 0]);
  const samPatch = wizardPatch(samDraft, undefined, sam);
  assert.deepEqual(samPatch.people, { m_sam: { on: true, notify: true } });
  assert.equal("sweepHours" in samPatch, false);
  // What the steps save passes the computer's own rule, for the owner and for a managing member.
  const full = { ...team, roles: [...team.roles, { id: "r_mgr", perms: { agents: ["view", "chat", "manage"] }, bots: ["bot-mira"] }], groups: [...team.groups, { id: "g_mgr", roleId: "r_mgr" }], members: [{ id: "m_sam", name: "Sam", groupId: "g_mgr" }, team.members[1]] };
  assert.ok(proactivePatch({ patch: wizardPatch(chosen, undefined, OWNER), start: { people: {}, sweepHours: 3, watch: [] }, by: "owner", team: full, botId: "bot-mira" }));
  assert.ok(proactivePatch({ patch: samPatch, start: { people: {}, sweepHours: 0, watch: [] }, by: "m_sam", team: full, botId: "bot-mira" }));
  assert.throws(() => proactivePatch({ patch: { people: { m_pat: { on: true } } }, start: { people: {} }, by: "owner", team: full, botId: "bot-mira" }), /Pat's team role can't see this bot/);
});

test("the list of bots with an agent follows the computer's switch and the bots' order", () => {
  const part: ProactivePart = { enabled: false, bots: { b: { enabled: true, every: 60, sweepHours: 0, pings: 2, maxPerDay: 6 }, a: { enabled: false }, c: { enabled: true } } };
  const listed = proactiveBots(part, [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }]);
  assert.deepEqual(listed.map((item) => item.bot.id), ["b", "c"]);
  assert.equal(proactiveSummary(listed[0].p), "Every 1 hour · 2 of 6 alerts today");
  assert.equal(proactiveSummary({ ...listed[0].p, alertPolicy: "agent", pings: 7 }), "Every 1 hour · 7 alerts today");
  assert.equal(isPaused(part, part.bots.b), true, "on, but the computer's switch is off");
  assert.equal(isPaused({ ...part, enabled: true }, part.bots.b), false);
  assert.equal(isPaused(part, part.bots.a), false, "an agent that is off is not paused");
  assert.deepEqual(proactiveBots(undefined, [{ id: "a" }]), []);
});

test("a member's setup steps can save their choices without ending the owner's pause", () => {
  const viewer = { id: "m_sam", manages: true };
  const paused = { enabled: false, setUp: true, pausedBy: "owner", people: { m_sam: { on: true, notify: true } } } as const;
  const draft = wizardStart(paused, viewer, [{ id: viewer.id, name: "Sam", you: true }]);
  assert.equal(wizardPatch(draft, paused, viewer).enabled, undefined);
  assert.equal(wizardPatch(draft, paused, OWNER).enabled, true);
});

test("Proactive settings and Recent word a legacy budget hold as unavailable verification", () => {
  const held = { at: 3, reason: "verifier_unavailable", signals: 1, outcome: "held", runId: "r3" } as const;
  const capped = { ...held, budgetReached: true, runId: "r4" };
  const other = { ...held, reason: "missing_primary_evidence", runId: "r2" };
  const log = recentLog({ enabled: true, log: [held, capped, other] });
  assert.deepEqual(log, [held, capped, other]);
  assert.match(logWords(held).detail, /verify.*upkeep model/i);
  assert.equal(verificationWarning(log[0]), logWords(held).detail);
  // An older computer can still send a budget hold: it never points at a limit.
  assert.equal(verificationWarning(log[1]), logWords(held).detail);
  assert.equal(logWords({ ...held, detailCode: "budget_reached" }).detail, logWords(held).detail);
  assert.doesNotMatch(logWords(capped).detail, /limit|budget/i);
  assert.match(verificationWarning({ ...held, detailCode: "provider_timeout" })!, /timed out/);
  assert.match(logWords({ ...other, detailCode: "other_record" }).detail, /outside the cited record/);
  for (const detailCode of ["toString", "PRIVATE"]) assert.equal(logWords({ ...held, detailCode }).detail, logWords(held).detail);
  assert.doesNotMatch(logWords(other).detail, /missing_primary_evidence|daily budget/);
  assert.equal(verificationWarning(log[2]), undefined);
  assert.equal(verificationWarning(undefined), undefined);
});

test("the recent log is newest first, at most what is asked, and skips what it can't read", () => {
  const line = (n: number) => ({ at: n, reason: "sweep", signals: 0, outcome: "silent", runId: "r" + n });
  const entry = { enabled: true, log: [line(3), { at: "x", reason: "sweep", outcome: "silent", runId: "bad" }, { ...line(2), outcome: "exploded" }, line(1)] } as unknown as ProactiveBot;
  assert.deepEqual(recentLog(entry).map((l) => l.runId), ["r3", "r1"]);
  assert.equal(recentLog(entry, 1).length, 1);
  assert.deepEqual(recentLog({ enabled: true, log: "nope" } as unknown as ProactiveBot), []);
  assert.deepEqual(recentLog(undefined), []);
});

test("through the link: the owner sets anyone, a member only their own entry, each is sent only their own, and an alert is its recipient's", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-proactive-"));
  const backend = new MockBackend({ speed: 0.01 });
  const link = new LinkHost({ dir, backend, relay: false, port: 0, extraHosts: ["127.0.0.1"] });
  (backend as any).teamOf = () => link.store.data.team;
  const clients: LinkClient[] = [];
  try {
    await link.setEnabled(true);
    const fetcher = fetch as unknown as FetchLike;
    const target = (code: string) => ({ hosts: ["127.0.0.1:" + link.port], code, serverId: link.status().serverId, serverKey: Buffer.from(link.store.data.keys.publicKey).toString("base64url"), name: link.status().name });
    const ownerPairing = await pair(fetcher, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "Owner phone", platform: "ios" });
    const ownerParts: Record<string, any> = {};
    const owner = new LinkClient(ownerPairing, { fetch: fetcher, onParts: (next) => Object.assign(ownerParts, next), onState() {} });
    clients.push(owner);
    owner.start();
    // Managers manage Mira; everyone else (the Guest role) only sees Mira.
    const guest = structuredClone(link.store.data.team.roles.find((role: any) => role.id === "r_guest"));
    guest.bots = ["bot-mira"];
    await owner.call("link.team.saveRole", guest);
    await owner.call("link.team.saveRole", { ...structuredClone(guest), id: "r_0123456789", name: "Manager", perms: { ...guest.perms, agents: ["view", "chat", "manage"] } });
    const managers = { id: "g_managers" };
    await owner.call("link.team.saveGroup", { id: managers.id, name: "Managers", roleId: "r_0123456789" });

    const join = async (name: string, groupId: string) => {
      const invite = await owner.call<any>("link.team.createInvite", { groupId, days: 7, maxUses: 1 });
      const started = await startJoin(fetcher, target(invite.code), { name: name + "'s phone", platform: "ios", kind: "phone" });
      if (started.result.status !== "pending") throw new Error("not pending");
      await owner.call("link.team.approve", started.result.requestId);
      const checked = await checkJoin(fetcher, started.attempt);
      if (checked.status !== "approved") throw new Error("not approved");
      const parts: Record<string, any> = {};
      const client = new LinkClient(checked.pairing, { fetch: fetcher, onParts: (next) => Object.assign(parts, next), onState() {} });
      clients.push(client);
      client.start();
      return { client, parts };
    };
    const until = async (test: () => boolean, label: string) => {
      const end = Date.now() + 6000;
      while (!test()) {
        if (Date.now() > end) throw new Error("Timed out waiting for " + label);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const sam = await join("Sam", managers.id);
    const pat = await join("Pat", "g_everyone");
    const idOf = (name: string) => link.store.data.team.members.find((member: any) => member.name === name + "'s phone" || member.name === name).id as string;
    const samId = idOf("Sam");
    const patId = idOf("Pat");
    await until(() => Array.isArray(sam.parts.bots) && !!sam.parts.proactive && !!pat.parts.proactive, "the members' parts");
    assert.ok(ownerParts.meta.capabilities.includes("proactive-team-v1"));
    assert.ok(ownerParts.meta.capabilities.includes("proactive-active-hours-v1"));
    assert.ok(ownerParts.meta.capabilities.includes("upkeep-v1"));
    const learningView = await owner.call<Record<string, unknown>>("botLearning", "bot-mira");
    assert.equal(typeof learningView.upkeepSpendToday, "number");
    for (const key of ["upkeepLimit", "upkeepLimitFrom", "upkeepDailyCap", "upkeepBudgetReached"]) assert.equal(key in learningView, false, key);
    await assert.rejects(sam.client.call("setBotLearning", "bot-mira", { upkeep: false }));
    assert.deepEqual(sam.parts.proactive, { enabled: true, bots: {}, chatMode: "main" }, "the computer's switch is on from the start; no bot is set up");

    const ownMain = await owner.call<string>("mainChat", "bot-mira");
    const samMain = await sam.client.call<string>("mainChat", "bot-mira");
    assert.notEqual(ownMain, samMain);
    await assert.rejects(sam.client.call("mainChat", "bot-mira", "owner"), /Choose a bot/);
    await assert.rejects(sam.client.call("changeMainFork", ownMain, "reset"), /belongs to/);
    await assert.rejects(sam.client.call("setChatFlags", samMain, { archived: true }), /Main chat/);
    await assert.rejects(sam.client.call("link.team.inviteToChat", samMain, "owner"), /stays private/);
    await sam.client.call("setProactiveChatMode", "new");
    await until(() => sam.parts.proactive?.chatMode === "new", "Sam's preference");
    assert.equal(ownerParts.proactive.chatMode, "main");
    assert.equal(pat.parts.proactive.chatMode, "main");
    assert.equal("newChatPeople" in sam.parts.proactive, false);
    // The computer's switch is the owner's alone.
    await assert.rejects(sam.client.call("setPreferences", { proactive: { enabled: false } }), /display preferences only|can't do that/);
    await assert.rejects(owner.call("setPreferences", { proactive: { botId: "bot-mira" } }), /Unknown Proactive agent setting/);

    // The owner finishes the setup steps for themselves and Pat. Each is sent the shared settings and only their own entry.
    const team = { ...link.store.data.team, people: [{ id: "owner", name: "Alex" }] };
    const people = wizardPeople(team, "bot-mira", OWNER);
    assert.deepEqual(people.map((person) => person.id).sort(), ["owner", patId, samId].sort());
    const draft = wizardStart(undefined, OWNER, people);
    draft.people[patId] = { on: true, notify: false };
    draft.instructions = "Skip newsletters.";
    await owner.call("setBotProactive", "bot-mira", wizardPatch(draft, undefined, OWNER));
    const mira = () => (backend as any).state.proactive.bots["bot-mira"];
    assert.deepEqual([mira().setUp, mira().enabled, mira().instructions], [true, true, "Skip newsletters."]);
    assert.deepEqual(mira().people, { owner: { on: true, notify: true }, [patId]: { on: true, notify: false } });
    await until(() => pat.parts.proactive?.bots?.["bot-mira"]?.people?.[patId]?.on === true, "Pat's entry in Pat's parts");
    assert.deepEqual(pat.parts.proactive.bots["bot-mira"].people, { [patId]: { on: true, notify: false } }, "only their own entry");
    assert.equal(pat.parts.proactive.bots["bot-mira"].instructions, "Skip newsletters.");
    await until(() => !!sam.parts.proactive?.bots?.["bot-mira"], "the bot in Sam's parts");
    assert.deepEqual(sam.parts.proactive.bots["bot-mira"].people, {}, "Sam is not one of its people yet");
    await until(() => Object.keys(ownerParts.proactive?.bots?.["bot-mira"]?.people ?? {}).length === 2, "the owner's parts");

    // Pat (sees the bot, doesn't manage it) changes only their own alerts.
    await pat.client.call("setBotProactive", "bot-mira", { people: { [patId]: { notify: true } } });
    assert.deepEqual(mira().people[patId], { on: true, notify: true });
    await assert.rejects(pat.client.call("setBotProactive", "bot-mira", { people: { owner: { on: false } } }), /only your own/);
    await assert.rejects(pat.client.call("setBotProactive", "bot-mira", { every: 15 }), /can't change this bot's Proactive settings/);
    const activeHours = { enabled: true, from: "22:00", to: "06:00", days: [1, 5] };
    await assert.rejects(pat.client.call("setBotProactive", "bot-mira", { activeHours }), /can't change this bot's Proactive settings/);
    await assert.rejects(owner.call("setBotProactive", "bot-mira", { activeHours: { ...activeHours, days: [] } }), /active hours/);
    await sam.client.call("setBotProactive", "bot-mira", { activeHours });
    await until(() => !!pat.parts.proactive?.bots?.["bot-mira"]?.activeHours?.enabled, "shared hours");
    assert.deepEqual(pat.parts.proactive.bots["bot-mira"].activeHours, activeHours);
    await owner.call("setBotProactive", "bot-mira", { activeHours: { ...activeHours, enabled: false } });
    await assert.rejects(pat.client.call("setBotProactive", "bot-patch", { people: { [patId]: { on: true } } }), /isn't available to your team role/);
    await pat.client.call("setBotProactive", "bot-mira", { people: { [patId]: { on: false } } });
    assert.equal(mira().people[patId].on, false, "they opt out");
    // Taken out by the owner, Pat can't come back alone.
    await owner.call("setBotProactive", "bot-mira", { people: { [patId]: null } });
    await assert.rejects(pat.client.call("setBotProactive", "bot-mira", { people: { [patId]: { on: true } } }), /can't add you/);

    // Sam (manages the bot) adds themselves and changes what the people share, but never look-around or another person.
    await sam.client.call("setBotProactive", "bot-mira", { people: { [samId]: { on: true } }, every: 60 });
    assert.deepEqual([mira().people[samId], mira().every], [{ on: true, notify: true }, 60]);
    await assert.rejects(sam.client.call("setBotProactive", "bot-mira", { sweepHours: 6 }), /Only the owner/);
    await assert.rejects(sam.client.call("setBotProactive", "bot-mira", { people: { owner: null } }), /only your own/);
    await assert.rejects(sam.client.call("setBotProactive", "bot-mira", { enabled: false }), /Only the owner can turn this bot's Proactive agent off/);
    await assert.rejects(sam.client.call("setBotProactive", "bot-mira", { people: { [samId]: { tell: patId } } }), /Unknown setting for a person/, "nobody is told of another person's alerts");

    // The demo sends each person it looks out for one alert with an offer. It is in their own chat, and theirs alone to act on.
    const alertIn = (parts: Record<string, any>) => parts.chats?.find((chat: any) => chat.botId === "bot-mira" && !chat.schedules);
    const alerts = [...(backend as any).proactiveAlerts.entries()] as [string, any][];
    const [samsRun, samsAlert] = alerts.find(([, alert]) => alert.person === samId)!;
    assert.notEqual(samsAlert.chatId, samMain);
    const [ownersRun] = alerts.find(([, alert]) => alert.person === "owner")!;
    await until(() => !!alertIn(sam.parts), "the chat with Sam's alert in Sam's parts");
    const message = (backend as any).state.chats.find((chat: any) => chat.id === samsAlert.chatId).messages.at(-1);
    assert.equal(message.alert.offer, "Draft who takes what");
    assert.equal(message.alert.alternative, samsAlert.alternative.label);
    assert.equal(JSON.stringify(message).includes(samsAlert.alternative.prompt), false);
    assert.equal(JSON.stringify(message).includes(samsAlert.prompt), false, "the offer's request stays on the computer");
    await assert.rejects(owner.call("proactiveAct", "bot-mira", samsRun, "take"), /no longer available/);
    await assert.rejects(owner.call("proactiveAct", "bot-mira", samsRun, "alternative"), /no longer available/);
    await assert.rejects(pat.client.call("proactiveAct", "bot-mira", samsRun, "later"), /no longer available/);
    await assert.rejects(sam.client.call("proactiveAct", "bot-mira", ownersRun, "take"), /no longer available/);
    const samsChat = (backend as any).state.chats.find((chat: any) => chat.id === samsAlert.chatId);
    await t.test("a member cannot share their private alert in the demo", async () => {
      await assert.rejects(sam.client.call("link.team.inviteToChat", samsAlert.chatId, "owner"), /holds one person's alerts and can't be shared/);
      assert.equal(ownerParts.chats.some((chat: { id: string }) => chat.id === samsAlert.chatId), false);
    });
    await t.test("a demo offer starts a new chat with only its request", async () => {
      const taken = await sam.client.call<any>("proactiveAct", "bot-mira", samsRun, "take");
      assert.notEqual(taken.chatId, samsAlert.chatId);
      const work = (backend as any).state.chats.find((chat: any) => chat.id === taken.chatId);
      assert.equal(work.createdBy, samId);
      assert.equal(work.title, message.alert.offer);
      assert.equal(work.schedules, undefined);
      assert.equal(work.messages.some((item: any) => item.alert || item.text === message.text), false);
      assert.equal(samsChat.messages.find((item: any) => item.proactiveRunId === samsRun).alert.chosen, "take");
      assert.ok(work.messages.some((item: any) => item.role === "user" && item.text === samsAlert.prompt && item.author?.memberId === samId), "a normal turn, as Sam's own message");
      await assert.rejects(sam.client.call("proactiveAct", "bot-mira", samsRun, "later"), /already chose/);
    });
    await t.test("an owner phone can watch and page the approval without seeing the alert", async () => {
      const state = (backend as any).state;
      state.requests.push({ id: "approval-alert", kind: "permission", chatId: samsChat.id, title: "Approve report?" });
      samsChat.messages.push({ role: "user", text: "Please run the report.", time: Date.now() });
      owner.watch([samsChat.id]);
      backend.changed();
      try {
        const key = "chat:" + samsChat.id;
        await until(() => !!ownerParts[key], "the approval chat in the owner's parts");
        const page = await owner.call("link.messages", samsChat.id, samsChat.messages.length, 32);
        for (const view of [ownerParts[key], page]) {
          assert.ok(JSON.stringify(view).includes("Please run the report."));
          assert.ok(!JSON.stringify(view).includes(message.text));
          assert.ok(!JSON.stringify(view).includes(samsRun));
        }
      } finally {
        state.requests.pop();
        owner.watch([]);
        backend.changed();
      }
    });
    await t.test("a demo manager cannot resume a bot paused by the owner", async () => {
      await owner.call("setBotProactive", "bot-mira", { enabled: false });
      await assert.rejects(sam.client.call("setBotProactive", "bot-mira", { enabled: true }), /The owner paused this bot's Proactive agent/);
      await until(() => sam.parts.proactive?.bots?.["bot-mira"]?.pausedBy === "owner", "the owner's pause in Sam's parts");
      const viewer = { id: samId, manages: true };
      const paused = sam.parts.proactive.bots["bot-mira"];
      const draft = wizardStart(paused, viewer, wizardPeople(team, "bot-mira", viewer));
      await sam.client.call("setBotProactive", "bot-mira", wizardPatch(draft, paused, viewer));
      assert.equal(mira().enabled, false);
      await owner.call("setBotProactive", "bot-mira", { enabled: true });
      assert.equal(mira().enabled, true);
    });
    const later = await owner.call<any>("proactiveAct", "bot-mira", ownersRun, "later");
    assert.ok(later.until > Date.now());
    await t.test("choosing the alternative sends only the second request and consumes both offers", async () => {
      const source = alerts.find(([, alert]) => alert.person === "owner")![1];
      backend.demoAlert(backend.bot("bot-mira"), "owner");
      const original = backend.chat(source.chatId).messages.at(-1);
      const { runId } = original.alert;
      const request = backend.proactiveAlerts.get(runId).alternative;
      const result = await owner.call<{ chatId: string }>("proactiveAct", "bot-mira", runId, "alternative");
      const work = backend.chat(result.chatId);
      assert.equal(work.title, request.label);
      assert.deepEqual(work.messages.filter((m: { role: string }) => m.role === "user").map((m: { text: string }) => m.text), [request.prompt]);
      assert.equal(original.alert.chosen, "take");
      assert.equal(original.alert.selected, "alternative");
      await assert.rejects(owner.call("proactiveAct", "bot-mira", runId, "take"), /already chose/);
    });

    await t.test("proactive traces and backgroundSync RPCs work for the owner and stay owner-only", async () => {
      assert.equal(typeof ALERT.why, "string");
      const traces = await owner.call<any[]>("proactiveTraces", "bot-mira", { limit: 10 });
      assert.ok(Array.isArray(traces) && traces.length >= 1);
      const trace = await owner.call<any>("proactiveTrace", "bot-mira", ownersRun);
      assert.equal(trace?.kind, "trace");
      assert.equal(trace?.runId, ownersRun);
      assert.ok(Array.isArray(trace?.sources));
      assert.ok(Array.isArray(trace?.candidates));
      assert.ok(Array.isArray(trace?.filters));

      await assert.rejects(sam.client.call("proactiveTraces", "bot-mira", {}), /Only the owner|can't do that/);
      await assert.rejects(sam.client.call("proactiveTrace", "bot-mira", ownersRun), /Only the owner|can't do that/);
      await assert.rejects(sam.client.call("setBackgroundSync", "composio", "gmail", "deny"), /Only the owner|can't do that/);
      await assert.rejects(sam.client.call("setSourceRecordTypes", "composio", "customcal", ["calendar"]), /Only the owner|can't do that/);

      const mcpId = ownerParts.mcp?.[0]?.id;
      if (mcpId) {
        assert.deepEqual(await owner.call("setBackgroundSync", "mcp", mcpId, "deny"), { kind: "mcp", id: mcpId, setting: "deny" });
        await until(() => ownerParts.mcp?.find((s: any) => s.id === mcpId)?.backgroundSync === "deny", "mcp backgroundSync deny");
        assert.deepEqual(await owner.call("setSourceRecordTypes", "mcp", mcpId, ["calendar", "task"]), { kind: "mcp", id: mcpId, recordTypes: ["calendar", "task"] });
        await until(() => JSON.stringify(ownerParts.mcp?.find((s: any) => s.id === mcpId)?.recordTypes) === JSON.stringify(["calendar", "task"]), "mcp recordTypes override");
        assert.deepEqual(await owner.call("setSourceRecordTypes", "mcp", mcpId, null), { kind: "mcp", id: mcpId, recordTypes: null });
        await until(() => ownerParts.mcp?.find((s: any) => s.id === mcpId)?.recordTypes === undefined, "mcp recordTypes auto reset");
      }
      assert.deepEqual(await owner.call("setBackgroundSync", "mac", "imessage", "deny"), { kind: "mac", id: "imessage", setting: "deny" });
      assert.deepEqual(await owner.call("setSourceRecordTypes", "mac", "mail", []), { kind: "mac", id: "mail", recordTypes: [] });
      assert.deepEqual(await owner.call("setBackgroundSync", "composio", "gmail", "deny"), { kind: "composio", id: "gmail", setting: "deny" });
      assert.deepEqual(await owner.call("setSourceRecordTypes", "composio", "customcal", ["calendar"]), { kind: "composio", id: "customcal", slug: "customcal", recordTypes: ["calendar"] });
      assert.deepEqual(await owner.call("setSourceRecordTypes", "composio", "skies", [" Eclipse windows ", "Eclipse windows"]), { kind: "composio", id: "skies", slug: "skies", recordTypes: ["Eclipse windows"] });
      await until(() => ownerParts.settings?.backgroundSync?.composio?.gmail === "deny", "composio backgroundSync deny");
      assert.equal(ownerParts.settings?.backgroundSync?.mac?.imessage, "deny");
      assert.deepEqual(ownerParts.settings?.sourceRecordTypes?.mac?.mail, []);
      assert.equal("backgroundSync" in (sam.parts.settings ?? {}), false, "member parts redact settings.backgroundSync");
      assert.equal("sourceRecordTypes" in (sam.parts.settings ?? {}), false, "member parts redact settings.sourceRecordTypes");
    });

    // A member's null takes only that member out; the owner's forgets everything.
    await sam.client.call("setBotProactive", "bot-mira", null);
    assert.deepEqual(Object.keys(mira().people), ["owner"]);
    await owner.call("setBotProactive", "bot-mira", null);
    assert.equal(mira(), undefined);

    // Reminders are one switch among the computer's notification settings, on from the start.
    assert.equal(ownerParts.settings.notifications.reminders, true);
    await owner.call("setPreferences", { notifications: { ...ownerParts.settings.notifications, reminders: false } });
    await until(() => ownerParts.settings.notifications.reminders === false, "the switch");
  } finally {
    for (const client of clients) client.stop();
    await link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Active hours and the next check ("proactive-active-hours-v1"): desktop/src/shared/proactiveHours.ts, read by both apps.
const at = (iso: string) => Date.parse(iso);

test("active hours are read tolerantly: missing or odd is off from 07:00 to 22:00, every day", () => {
  assert.deepEqual(ACTIVE_HOURS_DEFAULT, { enabled: false, from: "07:00", to: "22:00" });
  assert.deepEqual(activeHoursOf(undefined), ACTIVE_HOURS_DEFAULT, "an older computer sends none");
  assert.deepEqual(activeHoursOf({ enabled: "yes", from: "7:00", to: "25:00", days: "weekdays" }), ACTIVE_HOURS_DEFAULT);
  assert.deepEqual(activeHoursOf({ enabled: true, from: "09:30", to: "17:00", days: [5, 1, 1, 9, 3] }), { enabled: true, from: "09:30", to: "17:00", days: [1, 3, 5] });
  assert.deepEqual(activeHoursOf({ enabled: true, from: "09:30", to: "17:00", days: [0, 1, 2, 3, 4, 5, 6] }), { enabled: true, from: "09:30", to: "17:00" }, "every day is no list");
  assert.deepEqual(activeHoursOf({ enabled: true, from: "09:30", to: "17:00", days: [] }).days, undefined);
  // proactiveOf keeps what it doesn't read itself, so the page sees activeHours and checkStatus.
  const read = proactiveOf({ enabled: true, activeHours: { enabled: true, from: "08:00", to: "18:00" }, checkStatus: { zone: "UTC", nextAt: 1 } });
  assert.deepEqual([read.activeHours, read.checkStatus], [{ enabled: true, from: "08:00", to: "18:00" }, { zone: "UTC", nextAt: 1 }]);
});

test("a change to active hours sends the whole setting, strict and distinct HH:MM, every day without days", () => {
  const off = activeHoursOf(undefined);
  assert.deepEqual(activeHoursPatch(off, { enabled: true }), { activeHours: { enabled: true, from: "07:00", to: "22:00" } });
  assert.deepEqual(activeHoursPatch({ ...off, enabled: true, days: [1, 2] }, { to: "06:00" }), { activeHours: { enabled: true, from: "07:00", to: "06:00", days: [1, 2] } });
  assert.deepEqual(activeHoursPatch({ ...off, days: [1, 2] }, { days: undefined }), { activeHours: { enabled: false, from: "07:00", to: "22:00" } }, "every day drops the list");
  assert.deepEqual(activeHoursPatch(off, { to: "07:00" }), { error: "Choose different start and end times." });
  assert.deepEqual(activeHoursPatch(off, { from: "7:5" }), { error: "Choose a start and an end time." });
  // The day picker: all seven is every day, and the last open day stays.
  assert.deepEqual(toggleDay(undefined, 0), [1, 2, 3, 4, 5, 6]);
  assert.equal(toggleDay([1, 2, 3, 4, 5, 6], 0), undefined);
  assert.deepEqual(toggleDay([3], 3), [3]);
  assert.deepEqual([daysWords(undefined), daysWords([1, 2, 3, 4, 5]), daysWords([0, 6]), daysWords([5]), daysWords([1, 3])], ["Every day", "Weekdays", "Weekends", "Fridays", "Mon, Wed"]);
  assert.equal(activeHoursWords(off), "Off");
  assert.equal(activeHoursWords({ enabled: true, from: "22:00", to: "06:00", days: [5] }), "22:00 to 06:00 next day · Fridays");
});

test("inside active hours: start inclusive, end exclusive, an overnight window belongs to the day it opens", () => {
  const day = { enabled: true, from: "09:00", to: "17:00" };
  assert.equal(inActiveHours(day, at("2024-01-05T09:00:00Z"), "UTC"), true);
  assert.equal(inActiveHours(day, at("2024-01-05T17:00:00Z"), "UTC"), false);
  assert.equal(inActiveHours(day, at("2024-01-05T14:30:00Z"), "America/New_York"), true, "09:30 in New York");
  assert.equal(inActiveHours(day, at("2024-01-05T20:30:00Z"), "America/New_York"), true, "15:30 in New York");
  assert.equal(inActiveHours(day, at("2024-01-05T22:30:00Z"), "America/New_York"), false, "17:30 in New York");
  // Friday 22:00 to 06:00 (2024-01-05 is a Friday) includes early Saturday, but not Saturday night.
  const friday = { enabled: true, from: "22:00", to: "06:00", days: [5] };
  assert.equal(inActiveHours(friday, at("2024-01-05T22:00:00Z"), "UTC"), true);
  assert.equal(inActiveHours(friday, at("2024-01-06T03:00:00Z"), "UTC"), true);
  assert.equal(inActiveHours(friday, at("2024-01-06T06:00:00Z"), "UTC"), false);
  assert.equal(inActiveHours(friday, at("2024-01-06T23:00:00Z"), "UTC"), false);
  assert.equal(inActiveHours(friday, at("2024-01-05T03:00:00Z"), "UTC"), false, "early Friday belongs to Thursday's window");
  // Off, an unknown zone or a missing status never blocks on the client: the host's `paused` decides.
  assert.equal(inActiveHours({ ...day, enabled: false }, at("2024-01-05T03:00:00Z"), "UTC"), true);
  assert.equal(inActiveHours(day, at("2024-01-05T03:00:00Z"), "Mars/Olympus"), true);
  assert.equal(inActiveHours(day, at("2024-01-05T03:00:00Z"), undefined), true);
});

test("the next check in the computer's zone, with the weekday when it is another day, and why it waits", () => {
  const now = at("2024-01-05T14:00:00Z");
  assert.equal(checkStatusOf(undefined), undefined, "an older computer sends no status");
  assert.equal(checkStatusOf({ nextAt: 1 }), undefined, "no zone, no status");
  assert.deepEqual(checkStatusOf({ zone: "UTC", nextAt: "soon", paused: "napping" }), { zone: "UTC" });
  assert.deepEqual(checkStatusWords(checkStatusOf({ zone: "UTC", nextAt: at("2024-01-05T14:30:00Z") }), now), { title: "Next check", time: "14:30", line: "Next check 14:30" });
  assert.equal(checkStatusWords({ zone: "America/New_York", nextAt: at("2024-01-05T14:30:00Z") }, now)?.line, "Next check 09:30");
  assert.deepEqual(checkStatusWords({ zone: "UTC", nextAt: at("2024-01-06T07:00:00Z"), paused: "active_hours" }, now), { title: "Paused until", time: "Sat 07:00", reason: "outside active hours", line: "Paused until Sat 07:00 (outside active hours)" });
  assert.equal(checkStatusWords({ zone: "UTC", nextAt: at("2024-01-05T22:00:00Z"), paused: "quiet_hours" }, now)?.line, "Paused until 22:00 (quiet hours)");
  assert.equal(checkStatusWords({ zone: "UTC", nextAt: at("2024-01-05T14:05:00Z"), paused: "busy" }, now)?.line, "Paused until 14:05 (a check is running)");
  assert.equal(checkStatusWords({ zone: "UTC", paused: "off" }, now)?.line, "Paused (turned off)", "no nextAt when nothing can be scheduled");
  // An older computer's budget pause is unknown here: the next check shows without a limit.
  const budget = checkStatusOf({ zone: "UTC", paused: "upkeep_budget", nextAt: at("2024-01-06T00:00:00Z") });
  assert.deepEqual(budget, { zone: "UTC", nextAt: at("2024-01-06T00:00:00Z") });
  assert.equal(checkStatusWords(budget, now)?.line, "Next check Sat 00:00");
  assert.equal(checkStatusWords({ zone: "UTC" }, now)?.line, "No check scheduled");
  // Viewed from another zone, the time says whose clock it is.
  assert.equal(checkStatusWords({ zone: "UTC", nextAt: at("2024-01-05T14:30:00Z") }, now, "America/New_York")?.line, "Next check 14:30 UTC");
  assert.equal(checkStatusWords({ zone: "UTC", nextAt: at("2024-01-05T14:30:00Z") }, now, "UTC")?.line, "Next check 14:30");
});

test("agent-selected alerts show the actual count without a limit warning", () => {
  assert.deepEqual(alertsTodayWords(7, 6, "agent"), { value: "7", line: "Alerts today: 7", capped: false, note: undefined });
});

test("older hosts still report a limit, and Check now respects active hours", () => {
  assert.deepEqual(alertsTodayWords(2, 6), { value: "2 of 6", line: "Alerts today: 2 of 6", capped: false, note: undefined });
  assert.deepEqual(alertsTodayWords(undefined, 6).value, "0 of 6", "an older computer may leave pings out");
  const capped = alertsTodayWords(6, 6);
  assert.equal(capped.capped, true);
  assert.equal(capped.note, ALERT_CAP_NOTE);
  assert.match(ALERT_CAP_NOTE, /Checks continue/);
  assert.match(ALERT_CAP_NOTE, /without a notification/);
  const hours = { enabled: true, from: "09:00", to: "17:00" };
  const inside = at("2024-01-05T10:00:00Z");
  const outside = at("2024-01-05T20:00:00Z");
  assert.deepEqual(checkNowState("on", hours, { zone: "UTC" }, inside), { enabled: true });
  assert.deepEqual(checkNowState("on", hours, { zone: "UTC" }, outside), { enabled: false, note: CHECK_NOW_OUTSIDE });
  assert.deepEqual(checkNowState("on", undefined, { zone: "UTC", paused: "active_hours" }, inside), { enabled: false, note: CHECK_NOW_OUTSIDE }, "the host's word wins");
  assert.deepEqual(checkNowState("on", hours, { zone: "UTC", paused: "quiet_hours" }, inside), { enabled: true }, "quiet hours hold the alert, not the check");
  assert.deepEqual(checkNowState("on", undefined, undefined, outside), { enabled: true }, "an older computer: as before");
  assert.deepEqual(checkNowState("mine-off", undefined, undefined, inside), { enabled: false });
});
