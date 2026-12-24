// Scripts of calls that the real JavaScript ran on a real workspace: the handlers, the tools, the matter store, the scheduler and its
// check. The Rust replay runs the same scripts and must answer the same, call by call.
import { createHash } from "node:crypto";
import { DAY, HOUR, MIN, T0, folded, mod, numbered, open, play, save } from "../lib.mjs";

const STATE = {
  bots: [
    { id: "pip", name: "Pip", role: "Everyday helper", instructions: "Help.", face: "idle" },
    { id: "scout", name: "Scout", role: "Research", instructions: "Look.", face: "searching" },
    { id: "patch", name: "Patch", role: "Code", instructions: "Code.", face: "coding" },
    { id: "guest", name: "Guest", role: "Member's", instructions: "Help.", face: "idle", createdBy: "m1" },
  ],
  chats: [
    { id: "c1", botId: "pip", title: "Orders", time: T0, established: true, messages: [
      { role: "user", text: "Where is my refund for order A?", runId: "r1", time: T0 + 1 },
      { role: "assistant", text: "Issued. I'll follow up until it arrives.", runId: "r1", time: T0 + 2 },
      { role: "assistant", text: "Automatic note", automatic: true, time: T0 + 3 },
      { role: "user", text: "   ", runId: "r2", time: T0 + 4 },
    ] },
    { id: "c2", botId: "scout", title: "Research", time: T0, established: true, messages: [
      { role: "user", text: "Find out when the parcel ships", runId: "s1", time: T0 + 11 },
      { role: "assistant", text: "Looking into it.", runId: "s1", time: T0 + 12 },
    ] },
    { id: "c3", botId: "guest", title: "Member chat", createdBy: "m1", time: T0, messages: [{ role: "user", text: "Hello", runId: "g1", time: T0 + 21 }] },
    { id: "c4", botId: "pip", title: "Scratch", temporary: true, time: T0, messages: [{ role: "user", text: "Scratch note", runId: "t1", time: T0 + 31 }] },
  ],
  runs: [],
};

const host_ = "$host";
const cmd = (type, fields = {}, key = "k-" + type, revision = 0) => ({ version: 1, hostId: host_, idempotencyKey: key, expectedRevision: revision, type, ...fields });
const track = (chat, time, key, fields = {}) => cmd("track", { botId: "pip", sourceId: `chat:${chat}:${time}`, title: "Refund for order A", next: "Check the card statement", nextCheckAt: T0 + DAY, ...fields }, key);
const edit = (type, n, key, fields = {}, revision = `$rev:${n}`) => cmd(type, { matterId: `$matter:${n}`, ...fields }, key, revision);
const commit = (title, eventKey, at, extra = {}) => ({ title, next: "Check for it", nextCheckAt: new Date(at).toISOString(), eventKey, ...extra });
const observation = (sourceId, eventKey, rev = "v1", botId = "pip") => ({ botId, sourceId, evidenceKey: "email", eventKey, sourceRevision: rev });
const delivered = (matterId, id, at, extra = {}) => ({ version: 1, hostId: host_, person: "owner", matterId, botId: "pip", at, status: "delivered", deliveryId: id, sourceRevision: "v1", fact: "A refund arrived", action: "Check the statement", reAlertWhen: "If it is late", ...extra });

/** What every scene can ask of a workspace. */
function ops(rig) {
  const ws = () => rig.ws;
  const chat = (id) => ws().state.chats.find((c) => c.id === id);
  const owner = () => ws().matters.ownerWork();
  const sub = (value) => {
    if (typeof value === "string") {
      if (value === "$host") return ws().matters.hostId;
      const m = /^\$(matter|outcome|job|rev|delivery|observed):(\d+)$/.exec(value);
      if (!m) return value;
      const n = Number(m[2]);
      if (m[1] === "observed") return ws().matters.identities[n]?.matterId;
      if (m[1] === "matter") return ws().matters.matters[n]?.matterId;
      if (m[1] === "outcome") return ws().matters.outcomes[n]?.matterId;
      if (m[1] === "job") return ws().matters.matters[n]?.job.jobId;
      if (m[1] === "delivery") return ws().matters.deliveries[n]?.deliveryId;
      return ws().matters.matters[n]?.revision;
    }
    if (Array.isArray(value)) return value.map(sub);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sub(v)]));
    return value;
  };
  const task = (chatId) => {
    if (!ws().active.has(chatId)) ws().active.set(chatId, {});
    return ws().active.get(chatId);
  };
  const toolsOf = async (chatId, botId, runId) => {
    const { followingTools } = await mod("improvement/following.mjs");
    return followingTools(ws(), { id: botId }, chat(chatId), { id: runId }, task(chatId), () => ws().followingOn);
  };
  const pass = { reply: { text: JSON.stringify({ status: "unchanged", nextCheckAt: new Date(T0 + 3 * DAY).toISOString() }) }, noModel: false, calls: [], effect: null, hold: false };
  const silent = { answer: null, throws: false, rules: "rules-1", changeRules: undefined, asked: [], hold: false };
  // Calls the script holds open, to change things while a check or the silence check is under way.
  const waiting = [];
  const quiet = [];
  const settle = async () => {
    for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const seen = async (act) => {
    pass.calls = [];
    silent.asked = [];
    await act();
    await settle();
    return { passes: pass.calls, asked: silent.asked, held: waiting.length, quiet: quiet.length };
  };
  const install = () => {
    ws().upkeep.resolveModel = async () => (pass.noModel ? null : { id: "fake" });
    ws().upkeep.runPassModel = async (ctx, req) => {
      pass.calls.push({ botId: ctx.botId, pass: ctx.pass, instructions: req.instructions, prompt: req.prompt, maxOutputTokens: req.maxOutputTokens });
      if (pass.effect?.push) chat(pass.effect.push.chatId).messages.push(structuredClone(pass.effect.push.message));
      const reply = pass.hold ? await new Promise((resolve) => waiting.push(resolve)) : pass.reply;
      if (reply?.throws) throw new Error("model down");
      return reply === null ? undefined : { text: reply.text, stopReason: reply.stopReason };
    };
    const make = () => ({
      preferences: () => silent.rules,
      silence: async (botId, candidate) => {
        silent.asked.push({ botId, candidate });
        if (silent.changeRules !== undefined) silent.rules = silent.changeRules;
        if (silent.hold) await new Promise((resolve) => quiet.push(resolve));
        if (silent.throws) throw new Error("silence down");
        return silent.answer;
      },
    });
    ws().proactive = make();
  };
  install();
  return {
    read: async (input) => ws().following.improvementRead(sub(input)),
    mutate: async (input) => ws().following.improvementMutate(sub(input)),
    part: async () => (await mod("improvement/following.mjs")).followingPart(ws(), ws().followingOn) ?? null,
    rows: async () => ws().matters.persisted(),
    chat: async (id) => ({
      time: chat(id).time, unread: chat(id).unread ?? null,
      messages: chat(id).messages.map((m) => Object.fromEntries(["role", "text", "time", "runId", "clientMessageId", "proactiveRunId", "followUp"].filter((k) => m[k] !== undefined).map((k) => [k, m[k]]))),
    }),
    push: async (id, message) => void chat(id).messages.push(message),
    patchChat: async (id, patch) => void Object.assign(chat(id), patch),
    tools: async (chatId, botId, runId) => (await toolsOf(chatId, botId, runId)).map((t) => t.name),
    tool: async (chatId, botId, runId, name, args) => {
      const found = (await toolsOf(chatId, botId, runId)).find((t) => t.name === name);
      return found ? JSON.parse(found.handler(sub(args))) : "not offered";
    },
    stopTurn: async (chatId) => void (task(chatId).stopped = true),
    endTurn: async (chatId) => void ws().active.delete(chatId),
    observe: async (input) => ws().matters.observe(owner(), sub(input)),
    assess: async (bot, matterId, rev) => ws().matters.assess(owner(), bot, sub(matterId), rev),
    track: async (input) => ws().matters.track(owner(), sub(input)),
    delivery: async (input) => ws().matters.recordDelivery(owner(), sub(input)),
    resolve: async (deliveryId, input) => ws().matters.resolve(owner(), sub(deliveryId), sub(input)),
    replyTo: async (chatId, index, input) => ws().matters.resolveReply(owner(), chat(chatId), index, input),
    answerTurn: async (chatId, runId, input) => ws().matters.answerTurn(owner(), chat(chatId), runId, input),
    context: async (bot, limit, matterId) => ws().matters.context(owner(), bot, limit, sub(matterId)),
    finish: async (n, result) => ws().matters.finishCheck(structuredClone(ws().matters.matters[n]), result),
    due: async (now) => ws().matters.due(now),
    agreed: async (n) => ws().matters.agreedReminder({ matterId: ws().matters.matters[n]?.matterId, jobId: ws().matters.matters[n]?.job.jobId }) ?? null,
    events: async (n) => ws().matters.events(sub(`$matter:${n}`)),
    patchBot: async (id, patch) => void Object.assign(ws().state.bots.find((b) => b.id === id), patch),
    // A tick that is not waited for: what it asked for by the time everything has gone quiet.
    tickStart: async (now) => {
      const { tickChatSchedules } = await mod("schedules.mjs");
      return seen(async () => void tickChatSchedules(ws(), now));
    },
    release: async (reply) => seen(async () => waiting.shift()?.(reply)),
    releaseSilence: async () => seen(async () => quiet.shift()?.()),
    pass: async (spec) => (Object.assign(pass, spec), null),
    exclusions: async (spec) => (Object.assign(silent, spec), install(), null),
    restart: async () => {
      await rig.stop();
      rig.boot();
      install();
      return null;
    },
    tick: async (now) => {
      const { tickChatSchedules } = await mod("schedules.mjs");
      pass.calls = [];
      silent.asked = [];
      await tickChatSchedules(ws(), now);
      return { passes: pass.calls, asked: silent.asked };
    },
  };
}

// ── Following up off ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const OFF = [
  ["read", { version: 1, hostId: "h", type: "matter", matterId: "x" }], ["read", null], ["mutate", track("c1", T0 + 1, "k1")], ["mutate", null], ["mutate", { type: "track" }],
  ["part"], ["rows"], ["tools", "c1", "pip", "r1"], ["tools", "c1", "pip", "r1"], ["tick", T0 + 5 * DAY], ["rows"],
];

// ── The handlers, the tools and the store ───────────────────────────────────────────────────────────────────────────────────────────────
const STORE = [
  ["clock", T0 + 10 * MIN],
  ["part"], ["rows"], ["read", { version: 1, hostId: host_, type: "matter", matterId: "nope" }], ["read", { version: 1, hostId: "other", type: "matter", matterId: "nope" }],
  ["read", { version: 1, hostId: host_, type: "history", botId: "pip" }], ["read", { version: 2, hostId: host_, type: "matter", matterId: "x" }], ["read", "x"],
  // Track this on the person's message: a watch on the one store.
  ["mutate", track("c1", T0 + 1, "k-user")], ["mutate", track("c1", T0 + 1, "k-user")], ["mutate", track("c1", T0 + 1, "k-user-2")], ["mutate", track("c1", T0 + 2, "k-bad", { botId: "scout" })],
  ["mutate", track("c9", T0 + 1, "k-nochat")], ["mutate", track("c3", T0 + 21, "k-member", { botId: "guest" })], ["mutate", track("c4", T0 + 31, "k-temp")], ["mutate", track("c1", T0 + 3, "k-auto")],
  ["mutate", track("c1", T0 + 4, "k-blank")], ["mutate", track("c1", "12x", "k-key")], ["mutate", track("c1", T0 + 1, "k-x", { title: "" })], ["mutate", track("c1", T0 + 1, "k-y", { extra: 1 })],
  ["mutate", { ...track("c1", T0 + 1, "k-z"), hostId: "someone-else" }], ["mutate", cmd("setup", { botId: "pip", answer: "yes" }, "k-setup")],
  ["part"], ["rows"], ["events", 0],
  // The agent's own commitments.
  ["tools", "c1", "pip", "r1"], ["tools", "c1", "scout", "r1"], ["tools", "c1", "guest", "r1"], ["tools", "c3", "guest", "g1"], ["tools", "c4", "pip", "t1"], ["tools", "nope", "pip", "r1"],
  ["tool", "c1", "pip", "r1", "follow_up_commit", commit("Refund for order A", "refund:order-a", T0 + HOUR)],
  ["tool", "c1", "pip", "r1", "follow_up_commit", commit("Return label", "return:order-b", T0 + 2 * HOUR)],
  ["tool", "c1", "pip", "r2", "follow_up_commit", commit("Refund A (copy)", "Refund:Order-A", T0 + 1)],
  ["tool", "c1", "pip", "r1", "follow_up_commit", commit("Bad time", "x", 0, { nextCheckAt: "later" })], ["tool", "c1", "pip", "r1", "follow_up_commit", commit("No key", "  ", T0 + HOUR)],
  ["tool", "c1", "pip", "r1", "follow_up_commit", { title: "T".repeat(400), next: "  many   spaces\nhere ", nextCheckAt: "2026-12-30", eventKey: "long" }],
  ["tool", "c1", "pip", "r1", "follow_up_commit", { title: "", next: "x", nextCheckAt: "2026-12-30", eventKey: "empty-title" }],
  ["tool", "c1", "pip", "r1", "follow_up_commit", {}], ["tool", "c1", "pip", "r1", "follow_up_commit", { title: 5, next: 6, nextCheckAt: new Date(T0 + HOUR).toISOString(), eventKey: 7 }],
  ["tool", "c2", "scout", "s1", "follow_up_commit", commit("Parcel", "parcel:1", T0 + 3 * HOUR)], ["tool", "c3", "guest", "g1", "follow_up_commit", commit("Nope", "n", T0 + HOUR)],
  ["stopTurn", "c2"], ["tool", "c2", "scout", "s1", "follow_up_commit", commit("Parcel 2", "parcel:2", T0 + 3 * HOUR)], ["endTurn", "c2"],
  ["part"], ["rows"], ["events", 2],
  // Track this on the reply the agent already committed in: the person sees that row, not a second one.
  ["mutate", track("c1", T0 + 2, "k-reply")],
  // Edits of the owner.
  ["mutate", edit("snooze", 0, "k-snooze", { nextCheckAt: T0 + 5 * HOUR })], ["mutate", edit("snooze", 0, "k-snooze", { nextCheckAt: T0 + 5 * HOUR })], ["mutate", edit("snooze", 0, "k-snooze-2", { nextCheckAt: T0 + 6 * HOUR }, 0)],
  ["mutate", edit("reassign", 1, "k-reassign", { botId: "scout" })], ["mutate", edit("reassign", 1, "k-reassign-2", { botId: "guest" })], ["mutate", edit("reassign", 1, "k-reassign-3", { botId: "nobody" })],
  ["mutate", edit("linkGoal", 1, "k-link", { goalId: "g-none" })], ["mutate", edit("linkGoal", 1, "k-unlink", { goalId: null })], ["mutate", edit("handle", 2, "k-handle")], ["mutate", edit("stop", 2, "k-stop")],
  ["mutate", edit("handle", 3, "k-handle-3")], ["mutate", edit("snooze", 3, "k-snooze-3", { nextCheckAt: T0 + 5 * HOUR })], ["mutate", edit("stop", 9, "k-stop-9")],
  ["mutate", edit("stop", 0, "k-stop-0", { matterId: "unknown" })],
  ["part"], ["rows"], ["events", 0], ["events", 1], ["events", 2],
  ["read", { version: 1, hostId: host_, type: "matter", matterId: "$matter:0" }], ["read", { version: 1, hostId: host_, type: "matter", matterId: "$matter:1" }],
  ["restart"], ["rows"], ["part"], ["mutate", edit("snooze", 0, "k-snooze", { nextCheckAt: T0 + 5 * HOUR })], ["rows"],
];

// ── The matter store: evidence, deliveries, answers ─────────────────────────────────────────────────────────────────────────────────────
const alertAt = (n, id) => ({ role: "assistant", text: "A refund arrived\n\nCheck the statement", time: T0 + 31 * MIN + n, runId: id, proactiveRunId: id });
const replyAt = (n, id, extra = {}) => ({ role: "user", text: "That was me", time: T0 + 32 * MIN + n, runId: "u-" + id, clientMessageId: "cm-" + id, ...extra });
const BOOK = [
  ["clock", T0 + 10 * MIN],
  ["observe", observation("mail:1", "order-9")], ["observe", observation("mail:1", "order-9")], ["observe", observation("mail:1", "order-9", "v2")], ["observe", observation("mail:2", "order-9", "v1")],
  ["observe", observation("mail:1", "order-10")], ["observe", observation("mail:3", "order-10", "v1", "guest")], ["observe", { botId: "pip" }], ["observe", observation("mail:4", "order-11", "v1", "nobody")],
  ["assess", "pip", "$observed:0", "v1"], ["assess", "pip", "$observed:0", "v2"], ["assess", "pip", "x", "bad rev"], ["assess", "guest", "x", "v1"], ["assess", "pip", "unknown", "v1"],
  ["mutate", track("c1", T0 + 1, "k-user")],
  ["track", { botId: "pip", sourceId: "mail:1", title: "Mail 1", next: "Look", nextCheckAt: T0 + DAY }], ["track", { botId: "pip", sourceId: "mail:1", title: "Mail 1", next: "Look", nextCheckAt: T0 + DAY }],
  ["track", { botId: "pip", sourceId: "mail:9", title: "Mail 9", next: "Look", nextCheckAt: T0 + DAY }],
  ["assess", "pip", "$matter:0", "v1"], ["rows"], ["due", T0 + DAY], ["due", T0 + 2 * DAY], ["agreed", 0],
  // What the person was told.
  ["delivery", delivered("$matter:0", "d1", T0 + 20 * MIN)], ["delivery", delivered("$matter:0", "d1", T0 + 20 * MIN)], ["delivery", delivered("$matter:0", "d1", T0 + 20 * MIN, { fact: "Changed" })],
  ["delivery", delivered("$matter:0", "d1b", T0 + 20 * MIN)], ["delivery", delivered("$matter:0", "d0", T0 + 5 * MIN, { sourceRevision: "v0" })], ["delivery", delivered("$matter:0", "d2", T0 + 30 * MIN, { sourceRevision: "v2" })],
  ["delivery", delivered("nope", "d3", T0 + 30 * MIN)], ["delivery", delivered("$observed:0", "d4", T0 + 30 * MIN)], ["delivery", { ...delivered("$matter:0", "d5", T0 + 30 * MIN), botId: "guest" }], ["delivery", { bad: 1 }],
  ["delivery", { ...delivered("$matter:0", "d6", T0 + 40 * MIN, { sourceRevision: "v3" }), hostId: "other" }],
  ["assess", "pip", "$matter:0", "v1"], ["assess", "pip", "$matter:0", "v2"], ["context", "pip", 5], ["context", "pip", 1, "$matter:0"], ["context", "pip", 0], ["context", "guest", 5], ["context", "pip", "x"],
  ["rows"],
  // The person's answers, to an alert and to the next one.
  ["clock", T0 + 50 * MIN], ["resolve", "d2", { outcome: "intentional", summary: "It was me" }], ["resolve", "d2", { outcome: "intentional", summary: "It was me", resolutionId: "res-1" }], ["resolve", "d2", { outcome: "intentional", summary: "It was me", resolutionId: "res-1" }],
  ["resolve", "none", { outcome: "handled", summary: "x" }], ["resolve", "d1", { outcome: "handled", summary: "Old" }], ["resolve", "d2", { outcome: "handled", summary: "x", at: T0 }],
  ["resolve", "d2", { outcome: "remind", summary: "later" }], ["resolve", "d2", { outcome: "handled", summary: "later", remindAt: T0 + DAY }], ["resolve", "d2", { outcome: "remind", summary: "later", remindAt: T0 + 11 * MIN }],
  ["resolve", "d2", { outcome: "remind", summary: "later", remindAt: T0 + 400 * DAY }], ["resolve", "d2", { outcome: "bogus", summary: "x" }],
  ["resolve", "d2", { outcome: "remind", summary: "Ask me tomorrow", remindAt: T0 + DAY + HOUR, resolutionId: "res-2" }], ["agreed", 0], ["rows"],
  ["push", "c1", alertAt(0, "d2")], ["push", "c1", replyAt(0, "1")], ["push", "c1", replyAt(1, "2", { clientMessageId: undefined })], ["push", "c1", alertAt(2, "d9")], ["push", "c1", replyAt(3, "3")],
  ["replyTo", "c1", 5, { outcome: "dismissed", summary: "Stop telling me" }], ["replyTo", "c1", 5, { outcome: "dismissed", summary: "Stop telling me" }], ["replyTo", "c1", 4, { outcome: "dismissed", summary: "x" }],
  ["replyTo", "c1", 6, { outcome: "dismissed", summary: "x" }], ["replyTo", "c1", 8, { outcome: "dismissed", summary: "x" }], ["replyTo", "c1", 99, { outcome: "dismissed", summary: "x" }], ["replyTo", "c2", 0, { outcome: "dismissed", summary: "x" }],
  ["answerTurn", "c1", "u-1", { outcome: "corrected", summary: "Another amount" }], ["answerTurn", "c1", "u-nope", { outcome: "corrected", summary: "x" }], ["answerTurn", "nope", "u-1", { outcome: "corrected", summary: "x" }],
  ["assess", "pip", "$matter:0", "v2"], ["context", "pip", 5], ["rows"], ["events", 0],
  // A check's result.
  ["finish", 0, { kind: "verified", sourceRevision: "v9", nextCheckAt: T0 + 3 * DAY }], ["finish", 0, { kind: "partial", nextCheckAt: T0 + 3 * DAY }], ["finish", 0, { kind: "resolved", sourceRevision: "v9", nextCheckAt: null }],
  ["finish", 0, { kind: "bogus" }], ["finish", 0, { kind: "verified", sourceRevision: "v9", nextCheckAt: T0 + 3 * DAY }], ["rows"], ["events", 0], ["due", T0 + 9 * DAY],
  ["restart"], ["rows"], ["context", "pip", 5],
];

// ── The scheduler and its check ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const said = (status, extra = {}) => ({ text: JSON.stringify({ status, nextCheckAt: new Date(T0 + 5 * DAY).toISOString(), ...extra }) });
const CHANGED = { fact: "The refund arrived", action: "Check the statement", reAlertWhen: "If it vanishes" };
const at = (days, extra = 0) => T0 + days * DAY + extra;
const RUNNER = [
  ["clock", T0 + 10 * MIN],
  ["mutate", track("c1", T0 + 1, "k-user")], ["mutate", track("c2", T0 + 12, "k-scout", { botId: "scout", nextCheckAt: at(36) })],
  ["tick", T0 + MIN], ["rows"],
  // Nothing new: the watch moves on.
  ["clock", at(1, HOUR)], ["pass", { reply: said("unchanged") }], ["tick", at(1, HOUR)], ["rows"], ["chat", "c1"],
  // New evidence the person has not been told of: an alert in their chat.
  ["clock", at(5, HOUR)], ["push", "c1", { role: "user", text: "Any news on the refund?", time: at(5), runId: "r6" }], ["pass", { reply: said("changed", CHANGED) }], ["tick", at(5, HOUR)], ["rows"], ["chat", "c1"], ["events", 0],
  // The rules the person wrote hold an alert back.
  ["clock", at(11, HOUR)], ["push", "c1", { role: "user", text: "Still nothing", time: at(11), runId: "r7" }], ["exclusions", { answer: { stage: "term" } }], ["pass", { reply: said("changed", CHANGED) }], ["tick", at(11, HOUR)], ["rows"], ["chat", "c1"],
  ["clock", at(17, HOUR)], ["push", "c1", { role: "user", text: "Why so long", time: at(17), runId: "r8" }], ["exclusions", { answer: { stage: "model" } }], ["tick", at(17, HOUR)], ["rows"],
  ["clock", at(23, HOUR)], ["push", "c1", { role: "user", text: "Hello?", time: at(23), runId: "r9" }], ["exclusions", { answer: { stage: "other" } }], ["tick", at(23, HOUR)], ["rows"],
  ["clock", at(24, HOUR)], ["exclusions", { answer: null, throws: true }], ["tick", at(24, HOUR)], ["rows"],
  ["clock", at(24, 2 * HOUR)], ["exclusions", { throws: false, changeRules: "rules-2" }], ["tick", at(24, 2 * HOUR)], ["rows"], ["exclusions", { changeRules: undefined }],
  // A model that cannot answer, or answers badly: the check stays pending and is tried again.
  ["clock", at(25, HOUR)], ["pass", { noModel: true }], ["tick", at(25, HOUR)], ["rows"],
  ["clock", at(26, HOUR)], ["pass", { noModel: false, reply: { text: "nope" } }], ["tick", at(26, HOUR)], ["rows"],
  ["clock", at(26, 2 * HOUR)], ["pass", { reply: null }], ["tick", at(26, 2 * HOUR)],
  ["clock", at(26, 3 * HOUR)], ["pass", { reply: { throws: true } }], ["tick", at(26, 3 * HOUR)],
  ["clock", at(26, 4 * HOUR)], ["pass", { reply: said("changed") }], ["tick", at(26, 4 * HOUR)],
  ["clock", at(26, 5 * HOUR)], ["pass", { reply: said("sideways") }], ["tick", at(26, 5 * HOUR)],
  ["clock", at(26, 6 * HOUR)], ["pass", { reply: { text: "```json\n" + said("unchanged").text + "\n```" } }], ["tick", at(26, 6 * HOUR)], ["rows"],
  ["clock", at(26, 7 * HOUR)], ["pass", { reply: { text: said("unchanged").text, stopReason: "max_tokens" } }], ["tick", at(26, 7 * HOUR)],
  // The conversation moved while the model worked: its answer is stale.
  ["clock", at(30, HOUR)], ["push", "c1", { role: "user", text: "One more thing", time: at(30), runId: "r10" }],
  ["pass", { reply: said("changed", CHANGED), effect: { push: { chatId: "c1", message: { role: "user", text: "Meanwhile", time: at(30, 5), runId: "r11" } } } }], ["tick", at(30, HOUR)], ["rows"],
  ["pass", { effect: null }],
  // The reply the person gave to an alert: asked again at the time they said.
  ["clock", at(31, HOUR)], ["pass", { reply: said("changed", CHANGED) }], ["tick", at(31, HOUR)], ["chat", "c1"],
  ["rows"],
  // Resolved.
  ["mutate", edit("handle", 1, "k-handle-pip")],
  ["clock", at(40, HOUR)], ["push", "c2", { role: "user", text: "It shipped", time: at(40), runId: "s2" }], ["pass", { reply: said("resolved", CHANGED) }], ["tick", at(40, HOUR)], ["rows"], ["chat", "c2"], ["events", 0], ["events", 1],
  ["restart"], ["rows"], ["tick", at(80, HOUR)],
];

/** A scene whose workspace answers, as the host does, to the remind outcome too. */
const REMIND = [
  ["clock", T0 + 10 * MIN], ["mutate", track("c1", T0 + 1, "k-user")], ["pass", { reply: said("changed", CHANGED) }],
  ["clock", at(1, HOUR)], ["tick", at(1, HOUR)], ["chat", "c1"], ["tools", "c1", "pip", "r20"],
  ["push", "c1", { role: "user", text: "Remind me next week", time: at(1, 2 * HOUR), runId: "r20", clientMessageId: "cm-20" }], ["tools", "c1", "pip", "r20"],
  ["tool", "c1", "pip", "r20", "follow_up_answer", { outcome: "remind", summary: "Next week", remindAt: new Date(at(8)).toISOString() }],
  ["tool", "c1", "pip", "r20", "follow_up_answer", { outcome: "remind", summary: "Next week", remindAt: new Date(at(8)).toISOString() }],
  ["tool", "c1", "pip", "r20", "follow_up_answer", { outcome: "remind", summary: "Next week" }], ["tool", "c1", "pip", "r20", "follow_up_answer", { outcome: "handled", summary: "x", remindAt: new Date(at(8)).toISOString() }],
  ["tool", "c1", "pip", "r20", "follow_up_answer", { outcome: "nonsense", summary: "x" }], ["tool", "c1", "pip", "r20", "follow_up_answer", { outcome: "handled", summary: "  " }],
  ["tool", "c1", "pip", "r20", "follow_up_answer", { outcome: "remind", summary: "far", remindAt: new Date(at(400)).toISOString() }],
  ["rows"], ["agreed", 0],
  // The reminder falls due: an unchanged answer does not skip it.
  ["clock", at(8, HOUR)], ["pass", { reply: said("unchanged") }], ["tick", at(8, HOUR)], ["rows"], ["chat", "c1"],
  ["clock", at(8, 2 * HOUR)], ["tick", at(8, 2 * HOUR)], ["clock", at(8, 3 * HOUR)], ["pass", { reply: said("changed", CHANGED) }], ["tick", at(8, 3 * HOUR)], ["rows"], ["chat", "c1"],
  ["tools", "c1", "pip", "r21"], ["tool", "c1", "pip", "r21", "follow_up_answer", { outcome: "handled", summary: "x" }],
];

// ── While a check is under way ──────────────────────────────────────────────────────────────────────────────────────────────────────────
const digest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 32);
const release = (status, extra = CHANGED) => ["release", said(status, extra)];
const HELD = [
  ["clock", T0 + 10 * MIN],
  ["mutate", track("c1", T0 + 1, "k-user")],
  ["pass", { hold: true }],
  // One watch is checked once at a time, and a snooze made while it runs wins over its late answer.
  ["clock", at(1, HOUR)], ["tickStart", at(1, HOUR)], ["tickStart", at(1, HOUR)],
  ["mutate", edit("snooze", 0, "k-snooze", { nextCheckAt: at(3) })],
  release("resolved"), ["rows"], ["chat", "c1"],
  // Stop from the phone ends the job, whatever the check then says.
  ["clock", at(3, HOUR)], ["tickStart", at(3, HOUR)], ["mutate", edit("stop", 0, "k-stop")], release("changed"), ["rows"], ["chat", "c1"],
  ["tickStart", at(4)],
  // A new message during the check makes an old answer stale: still pending, then a fresh check.
  ["mutate", track("c2", T0 + 11, "k-scout", { botId: "scout", nextCheckAt: at(5) })],
  ["clock", at(5, HOUR)], ["tickStart", at(5, HOUR)], ["push", "c2", { role: "user", text: "Another thing", time: at(5, MIN), runId: "s2" }], release("resolved"), ["rows"], ["chat", "c2"],
  ["clock", at(5, 2 * HOUR)], ["tickStart", at(5, 2 * HOUR)], release("changed"), ["rows"], ["chat", "c2"],
  // Reassigning a stalled check frees the slot for the new bot, and fences the old answer.
  ["clock", at(12)], ["tickStart", at(12)], ["mutate", edit("reassign", 0, "k-reassign", { botId: "pip" })], ["tickStart", at(12, MIN)],
  release("resolved"), ["rows"], release("changed"), ["rows"], ["chat", "c1"], ["chat", "c2"], ["events", 0],
  ["mutate", edit("handle", 0, "k-handle")],
  // Evidence observed anew lets a stalled check go; unchanged reads stay one at a time.
  ["mutate", track("c1", T0 + 2, "k-reply", { nextCheckAt: at(20) })], ["clock", at(20, HOUR)], ["tickStart", at(20, HOUR)], ["tickStart", at(20, HOUR)],
  ["observe", { botId: "pip", sourceId: `chat:c1:${T0 + 2}`, evidenceKey: "chat-message", eventKey: digest(`c1:${T0 + 2}`), sourceRevision: "newer" }],
  ["tickStart", at(20, HOUR + MIN)], release("resolved"), ["rows"], release("changed"), ["rows"], ["chat", "c1"],
  // A chat that stops being private, or a bot that stops being the owner's, while the model reads: nothing is told.
  ["clock", at(30)], ["tickStart", at(30)], ["patchChat", "c1", { createdBy: "m1" }], release("resolved"), ["rows"], ["chat", "c1"], ["patchChat", "c1", { createdBy: "owner" }],
  ["clock", at(30, HOUR)], ["tickStart", at(30, HOUR)], ["patchBot", "pip", { createdBy: "m1" }], release("resolved"), ["rows"], ["tickStart", at(30, 2 * HOUR)], ["patchBot", "pip", { createdBy: null }],
  ["clock", at(31)], ["tickStart", at(31)], release("unchanged"), ["rows"],
  // While the person's rules are asked, the watch is snoozed, or the rules change: nothing goes out.
  ["pass", { hold: false, reply: said("changed", { ...CHANGED, fact: "A second refund" }) }], ["exclusions", { hold: true }],
  ["clock", at(40)], ["push", "c1", { role: "user", text: "And now?", time: at(39), runId: "r30" }], ["tickStart", at(40)], ["mutate", edit("snooze", 0, "k-snooze-2", { nextCheckAt: at(41) })], ["releaseSilence"], ["rows"], ["chat", "c1"],
  ["clock", at(41, HOUR)], ["tickStart", at(41, HOUR)], ["releaseSilence"], ["rows"], ["chat", "c1"],
];

// ── What a saved store may hold ─────────────────────────────────────────────────────────────────────────────────────────────────────────
/** A store as the host saved it, made by the host itself: two watches, an alert, an answer with a reminder, a command and its history. */
async function saved() {
  const rig = await open(STATE);
  try {
    const played = await play(rig, ops(rig), [
      ["clock", T0 + 10 * MIN], ["mutate", track("c1", T0 + 1, "k-user")], ["mutate", track("c2", T0 + 11, "k-scout", { botId: "scout" })],
      ["delivery", delivered("$matter:1", "d1", T0 + 20 * MIN)], ["clock", T0 + 30 * MIN], ["resolve", "d1", { outcome: "remind", summary: "later", remindAt: T0 + 2 * DAY, resolutionId: "res-1" }],
      ["observe", observation("mail:1", "order-9")], ["rows"],
    ]);
    return structuredClone(played.at(-1).r.improvementMatters);
  } finally {
    await rig.done();
  }
}

/** The same store with rows no host of ours would have written, among the good ones. */
function damaged(store) {
  const [first, second] = store.matters;
  const delivery = store.deliveries[0];
  return {
    ...store,
    matters: [
      { ...first, hostId: "another-host" }, { ...first, person: "member" }, { ...first, extra: 1 }, { ...first, matterId: "bad id!" }, null, 7,
      first, { ...first, title: "A twin by id" }, { ...first, matterId: "twin-event", job: { ...first.job, jobId: "job-twin" } },
      { ...second, matterId: "twin-job", eventKey: "other", job: first.job }, second,
    ],
    outcomes: [{ version: 1, hostId: store.hostId, person: "owner", botId: "pip", matterId: first.matterId, revision: 0, lastDeliveryId: null, resolution: null }, { nope: 1 }],
    identities: [...store.identities, store.identities[0], { matterId: "x" }],
    sources: [...store.sources, store.sources[0], { sourceId: "s" }],
    deliveries: [{ ...delivery, deliveryId: "older", at: delivery.at - MIN, sourceRevision: "v0" }, delivery, { ...delivery, fact: "A twin by id" }, { ...delivery, deliveryId: "z", hostId: "another-host" }, { ...delivery, person: "x" }],
    sent: undefined,
    receipts: [...store.receipts, store.receipts[0], { ...store.receipts[0], hostId: "another-host", receipt: { ...store.receipts[0].receipt, idempotencyKey: "k-other" } }, {}],
    lifecycle: [...store.lifecycle, { at: -1, kind: "tracked", matterId: first.matterId }, { kind: "bogus" }],
    reminders: [...(store.reminders ?? []), { matterId: "nobody", jobId: "j", reminderId: "r", resolutionId: "s", at: T0 }],
  };
}

const RESTORE = [
  ["clock", T0 + 3 * DAY], ["rows"], ["part"], ["due", T0 + 3 * DAY], ["context", "pip", 5], ["agreed", 0], ["agreed", 1], ["events", 0], ["events", 1],
];

/** Small limits: what is still pointed at stays, the rest goes, oldest first. */
const KEEP = { deliveries: 2, sources: 2, identities: 2, receipts: 2, lifecycle: 3, reminders: 1 };
const PRUNE = [
  ["clock", T0 + 10 * MIN], ["mutate", track("c1", T0 + 1, "k-user")], ["delivery", delivered("$matter:0", "d1", T0 + 11 * MIN)],
  ["observe", observation("mail:1", "order-1")], ["observe", observation("mail:2", "order-2")], ["observe", observation("mail:3", "order-3")],
  ["clock", T0 + 20 * MIN], ["delivery", delivered("$matter:0", "d2", T0 + 12 * MIN, { sourceRevision: "v2" })], ["delivery", delivered("$matter:0", "d3", T0 + 13 * MIN, { sourceRevision: "v3" })],
  ["mutate", edit("snooze", 0, "k-1", { nextCheckAt: T0 + 2 * DAY })], ["mutate", edit("snooze", 0, "k-2", { nextCheckAt: T0 + 3 * DAY })], ["mutate", edit("snooze", 0, "k-3", { nextCheckAt: T0 + 4 * DAY })],
  ["mutate", track("c2", T0 + 11, "k-scout", { botId: "scout" })], ["mutate", edit("handle", 0, "k-4")],
  ["delivery", delivered("$matter:1", "d1", T0 + 11 * MIN)], ["rows"], ["events", 0], ["events", 1], ["context", "pip", 5],
  ["restart"], ["rows"],
];

// ── An alert before any watch ───────────────────────────────────────────────────────────────────────────────────────────────────────────
const seen = (n, extra = {}) => delivered("$observed:0", "o" + n, T0 + n * MIN, { sourceRevision: "v" + n, ...extra });
const ADOPT = [
  ["clock", T0 + 10 * MIN],
  ["observe", observation("mail:7", "order-77")],
  ["delivery", seen(1)], ["rows"], ["assess", "pip", "$observed:0", "v1"], ["context", "pip", 5],
  ["resolve", "o1", { outcome: "corrected", summary: "It was two", resolutionId: "res-1" }], ["resolve", "o1", { outcome: "remind", summary: "later", remindAt: T0 + DAY }],
  ["rows"], ["assess", "pip", "$observed:0", "v2"],
  ["delivery", seen(2)], ["assess", "pip", "$observed:0", "v2"], ["resolve", "o1", { outcome: "handled", summary: "old" }], ["context", "pip", 5, "$observed:0"], ["rows"],
  // The same event is tracked: the watch takes over what was already told and answered.
  ["observe", observation("mail:8", "order-77", "v2")], ["track", { botId: "pip", sourceId: "mail:8", title: "Order 77", next: "Watch it", nextCheckAt: T0 + DAY }], ["rows"],
  ["part"], ["read", { version: 1, hostId: host_, type: "matter", matterId: "$matter:0" }],
  ["mutate", edit("reassign", 0, "k-reassign", { botId: "scout" })], ["part"], ["assess", "scout", "$matter:0", "v2"], ["assess", "pip", "$matter:0", "v2"], ["context", "scout", 5], ["rows"],
  ["delivery", delivered("$matter:0", "o3", T0 + 20 * MIN, { botId: "scout", sourceRevision: "v3" })], ["part"], ["read", { version: 1, hostId: host_, type: "matter", matterId: "$matter:0" }], ["events", 0],
  ["restart"], ["rows"], ["part"],
];

const SCENES = [
  ["off", OFF, false], ["store", STORE, true], ["book", BOOK, true], ["runner", RUNNER, true], ["remind", REMIND, true], ["held", HELD, true], ["adopt", ADOPT, true],
];

export default async function () {
  const out = [];
  const run = async (scene, steps, following, state = STATE, keep) => {
    const rig = await open(state, { following, keep });
    try {
      const played = await play(rig, ops(rig), steps);
      // The store that was seeded names ids of its own run, so it is numbered together with the steps.
      const [seed, ...rest] = numbered([state.improvementMatters ?? null, ...played]);
      out.push({ scene, state: seed ? { ...state, improvementMatters: seed } : state, ...folded(rest), following, ...(keep && { keep }) });
    } finally {
      await rig.done();
    }
  };
  for (const [scene, steps, following] of SCENES) await run(scene, steps, following);
  const store = await saved();
  await run("restore", RESTORE, true, { ...STATE, improvementMatters: damaged(store) });
  await run("restore a newer store", RESTORE, true, { ...STATE, improvementMatters: { ...store, version: 2 } });
  await run("restore with no host id", RESTORE, true, { ...STATE, improvementMatters: { ...store, hostId: "not an id!", pinned: false } });
  await run("prune", PRUNE, true, STATE, KEEP);
  save("scenes", out);
}
