import { mod, record, recordAsync, save } from "../lib.mjs";
import { createHash } from "node:crypto";

const NOW = Date.UTC(2026, 11, 21, 18, 0);
const digest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 20);
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const RESULT = {
  events: [
    { id: "e1", title: "Dentist visit", start: "2026-12-22T09:00:00+01:00", end: "2026-12-22T09:45:00+01:00", tags: ["health", "teeth"] },
    { id: "e2", title: "Team sync", start: "2026-12-22T14:00:00+01:00", end: "2026-12-22T14:30:00+01:00", tags: [] },
  ],
  total: 2,
  owner: { name: "Sam Doe" },
};
const META = { serverId: "calendar-main", serverType: "mcp", operation: "list_events", annotations: { readOnlyHint: true }, ownerRecordTypes: ["event"] };
const FACTS = () => [
  { id: "live-aaaaaaaaaaaaaaaaaaaa", kind: "live", at: NOW - 60_000, tool: "list_events", text: "" },
  { id: "signal-bbbbbbbbbbbbbbbbbbbb", kind: "signal", at: NOW - 600_000, occurredAt: new Date(NOW - 3_600_000).toISOString(), key: "sig-1", text: { entity: "run", status: "failed", detail: "Build step timed out" } },
  { id: "memory-cccccccccccccccccccc", kind: "memory", at: NOW - 86_400_000, text: "Prefers short messages" },
];
const LIVE = "live-aaaaaaaaaaaaaaaaaaaa";
const SETS = {};
const SIG = "signal-bbbbbbbbbbbbbbbbbbbb";
const MEM = "memory-cccccccccccccccccccc";

const candidate = (id, refs, fields) => ({ id, method: "calendar check", steps: [], refs, fields });
const FIELDS = { title: "Dentist visit tomorrow at 9", why: "It starts at 09:00 local time.", next: "Leave by 8:30." };
const baseVerdict = (id = "c1") => ({
  id,
  sources: [{ id: LIVE, record: ["events", 0] }],
  claims: [
    { field: "title", text: "Dentist visit tomorrow at 9", verdict: "supported", evidenceId: LIVE, quote: "Dentist visit" },
    { field: "why", text: "$field", verdict: "supported", evidenceId: LIVE, quote: ["2026-12-22T09:00:00+01:00"] },
    { field: "next", text: "Leave by 8:30.", verdict: "suggestion", evidenceId: "", quote: "" },
  ],
});

// Each mutation changes a good verdict a little, in a way a model could.
const MUTATIONS = {
  none: (v) => v,
  noSources: (v) => { v.sources = []; },
  noClaims: (v) => { v.claims = []; v.sources = []; },
  claimsMissing: (v) => { delete v.claims; },
  sourcesString: (v) => { v.sources = "x"; },
  unsupported: (v) => { v.claims[0].verdict = "unsupported"; },
  badNotify: (v) => { v.notify = "no"; },
  goodNotify: (v) => { v.notify = true; },
  wrongPath: (v) => { v.sources[0].record = ["events", 5]; },
  rowTwo: (v) => { v.sources[0].record = ["events", 1]; },
  rootPath: (v) => { v.sources[0].record = []; },
  listPath: (v) => { v.sources[0].record = ["events"]; },
  stringPath: (v) => { v.sources[0].record = "events.0"; },
  badPart: (v) => { v.sources[0].record = ["events", 0.5]; },
  nullPart: (v) => { v.sources[0].record = ["events", null]; },
  floatInt: (v) => { v.sources[0].record = ["events", 0.0]; },
  keyForIndex: (v) => { v.sources[0].record = ["events", "0"]; },
  prefixed: (v) => { v.sources[0].record = ["result", "events", 0]; },
  extraSource: (v) => { v.sources.push({ id: MEM, record: [] }); },
  dupSource: (v) => { v.sources.push({ id: LIVE, record: ["events", 0] }); },
  otherId: (v) => { v.sources[0].id = "live-zzzzzzzzzzzzzzzzzzzz"; },
  quoteMismatch: (v) => { v.claims[0].quote = "Dentist appointment"; },
  quoteOtherRow: (v) => { v.claims[0].quote = "Team sync"; },
  quoteKey: (v) => { v.claims[0].quote = "title"; },
  quoteEmpty: (v) => { v.claims[0].quote = " "; },
  quoteNumber: (v) => { v.claims[0].quote = 5; },
  quoteMissing: (v) => { delete v.claims[0].quote; },
  quoteEmptyList: (v) => { v.claims[0].quote = []; },
  quoteListBad: (v) => { v.claims[0].quote = ["Dentist", 3]; },
  quoteTwo: (v) => { v.claims[0].quote = ["Dentist visit", "health"]; },
  quoteUnderList: (v) => { v.claims[0].quote = "teeth"; },
  quoteFromList: (v) => { v.sources[0].record = []; v.claims[0].quote = "Team sync"; },
  rootQuote: (v) => { v.sources[0].record = []; v.claims[0].quote = "Sam Doe"; },
  textShort: (v) => { v.claims[0].text = "Dentist visit"; },
  textTrimmed: (v) => { v.claims[0].text = "Dentist visit tomorrow at 9 "; },
  textOther: (v) => { v.claims[0].text = "Dentist tomorrow"; },
  textEmpty: (v) => { v.claims[0].text = ""; },
  textNumber: (v) => { v.claims[0].text = 4; },
  splitTitle: (v) => { v.claims.splice(0, 1, { field: "title", text: "Dentist visit", verdict: "supported", evidenceId: LIVE, quote: "Dentist visit" }, { field: "title", text: " tomorrow at 9", verdict: "derived", evidenceId: LIVE, quote: "2026-12-22T09:00:00+01:00" }); },
  splitNoSpace: (v) => { v.claims.splice(0, 1, { field: "title", text: "Dentist visit", verdict: "supported", evidenceId: LIVE, quote: "Dentist visit" }, { field: "title", text: "tomorrow at 9", verdict: "derived", evidenceId: LIVE, quote: "2026-12-22T09:00:00+01:00" }); },
  repeatClaim: (v) => { v.claims.splice(1, 0, clone(v.claims[0])); },
  repeatTail: (v) => { v.claims.splice(1, 0, { field: "title", text: " at 9", verdict: "supported", evidenceId: LIVE, quote: "Dentist visit at 9 or so" }); },
  fieldWhole: (v) => { v.claims[1].text = "It starts at 09:00 local time."; },
  fieldPartial: (v) => { v.claims[1].text = "$field"; v.claims[0].text = "$field"; },
  fieldGap: (v) => { v.claims[1].text = "It starts"; },
  unknownField: (v) => { v.claims[0].field = "headline"; },
  badVerdict: (v) => { v.claims[0].verdict = "maybe"; },
  reported: (v) => { v.claims[0].verdict = "reported"; },
  derived: (v) => { v.claims[0].verdict = "derived"; },
  suggestionEvidence: (v) => { v.claims[2].evidenceId = LIVE; },
  suggestionQuote: (v) => { v.claims[2].quote = "x"; },
  suggestionDeadline: (v) => { v.claims[2].field = "deadline"; },
  noEvidenceId: (v) => { v.claims[0].evidenceId = ""; },
  notBound: (v) => { v.claims[0].evidenceId = MEM; },
  claimNull: (v) => { v.claims.push(null); },
  claimMissingField: (v) => { delete v.claims[0].field; },
  extraFields: (v) => { v.extra = { a: 1 }; v.claims[0].note = "x"; v.sources[0].note = "y"; },
  noId: (v) => { delete v.id; },
  unknownId: (v) => { v.id = "nope"; },
  extraNext: (v) => { v.claims[2].text = "Leave by 8:30. Bring your card."; },
  trimmedGap: (v) => { v.claims[2].text = "Leave by 8:30."; v.claims.splice(2, 0, { field: "next", text: "", verdict: "suggestion", evidenceId: "", quote: "" }); },
};

const REPAIRS = ["none", "wrongPath", "rowTwo", "quoteMismatch", "quoteOtherRow", "extraSource", "textShort", "listPath", "quoteUnderList", "badPart"];

function upkeepOf(spec, calls) {
  const replies = [...spec.replies];
  return {
    canAuditDelivery: spec.canAudit === undefined ? undefined : () => spec.canAudit,
    enabledFor: () => spec.enabled !== false,
    resolveModel: async () => (spec.model === false ? null : { id: "model-1" }),
    runPassModel: async (_call, request) => {
      calls.push({ prompt: request.prompt, instructions: request.instructions.slice(0, 40), schema: !!request.outputSchema, max: request.maxOutputTokens });
      const reply = replies.shift();
      if (!reply) throw Object.assign(new Error("no reply"), { code: "NO_REPLY" });
      if (reply.throws) throw Object.assign(new Error(reply.throws.message ?? "failed"), reply.throws.code ? { code: reply.throws.code } : {}, reply.throws.name ? { name: reply.throws.name } : {});
      if (reply.throws2 && !reply.schemaThrown) { reply.schemaThrown = true; }
      return { text: reply.text, stopReason: reply.stopReason };
    },
  };
}

async function runCase(list, v, name, input) {
  const facts = FACTS();
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  const check = input.noCheck ? undefined : {};
  for (const read of input.reads ?? [{ id: LIVE, meta: META, result: RESULT }]) v.rememberRead(check, byId.get(read.id), read.meta, read.fill ? { ...read.result, filler: read.fill.ch.repeat(read.fill.n) } : read.result);
  const calls = [];
  const spec = { replies: input.replies, canAudit: input.canAudit, enabled: input.enabled, model: input.model };
  const aborted = input.abortAfter !== undefined ? { aborted: false } : undefined;
  const upkeep = input.noUpkeep ? undefined : upkeepOf(spec, calls);
  const options = {
    check, upkeep, botId: "bot-1", preferences: input.preferences, feedBrief: input.feedBrief, context: input.contextFill ? { recall: ["x".repeat(input.contextFill)], notes: "small note about the dentist" } : input.context, timeZone: input.timeZone ?? "Europe/Berlin", now: NOW,
    signal: input.aborted ? { aborted: true } : undefined, current: input.stale ? () => false : undefined,
  };
  const candidates = typeof input.candidates === "string" ? SETS[input.candidates] : input.candidates;
  let out;
  try {
    const map = await v.verifySuggestions(clone(candidates), byId, options);
    out = { decisions: [...map].map(([id, d]) => [id, JSON.parse(JSON.stringify(d))]).sort((a, b) => (a[0] < b[0] ? -1 : 1)), calls: calls.map((c) => ({ ...c, prompt: input.fullPrompt ? c.prompt : digest(c.prompt) })) };
  } catch (error) {
    out = { thrown: String(error?.message ?? error) };
  }
  list.push({ f: "verify", a: [{ name, ...clone(input) }], r: out });
}

export default async function () {
  const v = await mod("proactive-verifier.mjs");
  const list = [];
  const reply = (verdicts, stopReason) => ({ text: JSON.stringify({ verdicts }), stopReason });
  const one = "one";
  SETS.one = [candidate("c1", [LIVE], FIELDS)];

  // Every mutation, alone and with a repair that follows.
  for (const [name, mutate] of Object.entries(MUTATIONS)) {
    const make = () => { const verdict = baseVerdict(); return mutate(verdict) ?? verdict; };
    await runCase(list, v, `m:${name}`, { candidates: one, replies: [reply([make()])], fullPrompt: name === "none" });
    if (Object.keys(MUTATIONS).indexOf(name) % 2) continue;
    for (const fix of [["none", "wrongPath", "rowTwo", "quoteMismatch", "textShort", "extraSource"][Object.keys(MUTATIONS).indexOf(name) % 6]]) {
      const second = () => { const verdict = baseVerdict(); return MUTATIONS[fix](verdict) ?? verdict; };
      await runCase(list, v, `m:${name}+${fix}`, { candidates: one, replies: [reply([make()]), reply([second()])], fullPrompt: name === "wrongPath" && fix === "none" });
    }
  }
  // Odd replies.
  const odd = [
    { text: "", stopReason: "stop" }, { text: "   ", stopReason: "stop" }, { text: "not json", stopReason: "stop" }, { text: undefined, stopReason: "stop" },
    { text: JSON.stringify({ verdicts: [baseVerdict()] }), stopReason: "length" }, { text: JSON.stringify({ verdicts: [] }), stopReason: "stop" },
    { text: JSON.stringify({ verdicts: [baseVerdict(), baseVerdict()] }), stopReason: "stop" }, { text: JSON.stringify({ verdicts: "x" }) },
    { text: "```json\n" + JSON.stringify({ verdicts: [baseVerdict()] }) + "\n```", stopReason: "end_turn" }, { text: JSON.stringify({ verdicts: [null] }), stopReason: "weird" },
    { throws: { code: "BOTKINS_TURN_TIMEOUT" } }, { throws: { code: "UPKEEP_SETUP_FAILED" } }, { throws: {} }, { throws: { name: "AbortError" } }, { throws: { code: "UPKEEP_SCHEMA_UNSUPPORTED" } },
  ];
  for (const [i, first] of odd.entries()) {
    await runCase(list, v, `odd:${i}`, { candidates: one, replies: [first, reply([baseVerdict()])] });
  }
  await runCase(list, v, "schema-then-ok", { candidates: one, replies: [{ throws: { code: "UPKEEP_SCHEMA_UNSUPPORTED" } }, reply([baseVerdict()])] });
  await runCase(list, v, "schema-then-bad", { candidates: one, replies: [{ throws: { code: "UPKEEP_SCHEMA_UNSUPPORTED" } }, { throws: { code: "UPKEEP_SCHEMA_UNSUPPORTED" } }] });
  // Gates before any call.
  await runCase(list, v, "no-check", { candidates: one, noCheck: true, replies: [reply([baseVerdict()])] });
  await runCase(list, v, "no-upkeep", { candidates: one, noUpkeep: true, replies: [] });
  await runCase(list, v, "disabled", { candidates: one, enabled: false, replies: [] });
  await runCase(list, v, "can-audit-no", { candidates: one, canAudit: false, replies: [] });
  await runCase(list, v, "can-audit-yes", { candidates: one, canAudit: true, enabled: false, replies: [reply([baseVerdict()])] });
  await runCase(list, v, "no-model", { candidates: one, model: false, replies: [] });
  await runCase(list, v, "aborted", { candidates: one, aborted: true, replies: [] });
  await runCase(list, v, "stale", { candidates: one, stale: true, replies: [] });
  await runCase(list, v, "uncited-ref", { candidates: [candidate("c1", ["live-zzzzzzzzzzzzzzzzzzzz"], FIELDS)], replies: [] });
  await runCase(list, v, "no-refs", { candidates: [candidate("c1", [], FIELDS)], replies: [] });
  await runCase(list, v, "missing-read", { candidates: one, reads: [], replies: [] });
  await runCase(list, v, "failed-read", { candidates: one, reads: [{ id: LIVE, meta: META, result: { isError: true, content: [] } }], replies: [] });
  await runCase(list, v, "ineligible-read", { candidates: one, reads: [{ id: LIVE, meta: { serverId: "x" }, result: RESULT }], replies: [] });
  await runCase(list, v, "wrapped-read", { candidates: one, reads: [{ id: LIVE, meta: { ...META, serverId: "", connector: "cal" }, result: { content: [{ type: "text", text: JSON.stringify(RESULT) }] } }], replies: [reply([baseVerdict()])], fullPrompt: true });
  await runCase(list, v, "structured-read", { candidates: one, reads: [{ id: LIVE, meta: META, result: { structuredContent: RESULT, content: [] } }], replies: [reply([baseVerdict()])] });
  await runCase(list, v, "text-read", { candidates: one, reads: [{ id: LIVE, meta: META, result: { content: [{ type: "text", text: "plain words" }] } }], replies: [reply([baseVerdict()])] });
  // Local evidence.
  const local = (fields, claims, refs = [SIG]) => ({ candidates: [candidate("c1", refs, fields)], reads: [], replies: [reply([{ id: "c1", sources: refs.map((id) => ({ id, record: [] })), claims }])], fullPrompt: true });
  await runCase(list, v, "signal-ok", local({ title: "The build timed out" }, [{ field: "title", text: "The build timed out", verdict: "reported", evidenceId: SIG, quote: "Build step timed out" }]));
  await runCase(list, v, "signal-time", local({ title: "The build timed out" }, [{ field: "title", text: "The build timed out", verdict: "reported", evidenceId: SIG, quote: [new Date(NOW - 3_600_000).toISOString(), "Build step timed out"] }]));
  await runCase(list, v, "signal-time-only", local({ title: "The build timed out" }, [{ field: "title", text: "The build timed out", verdict: "reported", evidenceId: SIG, quote: new Date(NOW - 3_600_000).toISOString() }]));
  await runCase(list, v, "memory-ok", local({ title: "Keep it short" }, [{ field: "title", text: "Keep it short", verdict: "derived", evidenceId: MEM, quote: "Prefers short messages" }], [MEM]));
  await runCase(list, v, "memory-two", { candidates: [candidate("c1", [MEM, SIG], { title: "Keep it short" })], reads: [], replies: [reply([{ id: "c1", sources: [{ id: SIG, record: [] }, { id: MEM, record: [] }], claims: [{ field: "title", text: "Keep it short", verdict: "derived", evidenceId: MEM, quote: "short" }] }])] });
  // Several candidates, a split of a large packet, context notes.
  const many = "many";
  SETS.many = [candidate("c1", [LIVE], FIELDS), candidate("c2", [MEM], { title: "Keep it short" }), candidate("c3", [LIVE], { title: "Team sync at 14:00" })];
  const vs = [baseVerdict("c1"), { id: "c2", sources: [{ id: MEM, record: [] }], claims: [{ field: "title", text: "$field", verdict: "derived", evidenceId: MEM, quote: "short messages" }] },
    { id: "c3", sources: [{ id: LIVE, record: ["events", 1] }], claims: [{ field: "title", text: "$field", verdict: "supported", evidenceId: LIVE, quote: "Team sync" }] }];
  await runCase(list, v, "three", { candidates: many, replies: [reply(vs)], fullPrompt: true });
  await runCase(list, v, "three-reordered", { candidates: many, replies: [reply([vs[2], vs[0], vs[1]])] });
  await runCase(list, v, "three-dup-id", { candidates: many, replies: [reply([vs[0], vs[0], vs[1]])] });
  await runCase(list, v, "three-repair", { candidates: many, replies: [reply([{ ...vs[0], sources: [{ id: LIVE, record: ["events", 3] }] }, vs[1], vs[2]]), reply([vs[0]])] });
  const context = { recall: ["Dentist is at 9 on Tuesday", "Sam likes tea", "Team sync is weekly"], notes: "Leave early for the dentist\nBring the card", goals: [{ text: "Visit the dentist twice a year" }], empty: "", fine: { said: "short messages please" } };
  await runCase(list, v, "context", { candidates: one, context, replies: [reply([baseVerdict()])], fullPrompt: true, preferences: { tell: ["short"] }, feedBrief: { items: [] } });
  await runCase(list, v, "context-tight", { candidates: one, contextFill: 20000, replies: [reply([baseVerdict()])] });
  // A request too large to send, alone and in a group (the group is split in two).
  await runCase(list, v, "too-large", { candidates: one, reads: [{ id: LIVE, meta: META, result: RESULT, fill: { ch: "x", n: 90_000 } }], replies: [] });
  await runCase(list, v, "too-large-group", { candidates: many, reads: [{ id: LIVE, meta: META, result: RESULT, fill: { ch: "y", n: 45_000 } }], replies: [reply([vs[0]]), reply([vs[2]]), reply([vs[1]])] });

  // The helpers that stand alone.
  const data = [
    null, undefined, { isError: true }, { content: [{ type: "text", text: "{\"a\":1}" }] }, { content: [{ type: "text", text: "[1,2]" }] }, { content: [{ type: "text", text: "5" }] }, { content: [{ type: "text", text: "{bad" }] },
    { content: [{ type: "text", text: "" }] }, { content: [{ type: "text", text: "{\"ok\":false}" }] }, { content: [{ type: "text", text: "{\"error\":\"x\"}" }] }, { content: [{ type: "text", text: "{\"successful\":false}" }] },
    { content: [{ type: "image" }] }, { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }, { structuredContent: { rows: [1] } }, { structuredContent: null, content: [] }, { structuredContent: 0 }, { a: 1 },
    { ok: true, rows: [] }, { error: "" }, { isError: false, v: 1 }, "text", 5, [], {},
  ];
  for (const result of data) record(list, "successfulReadData", [result ?? null], () => v.successfulReadData(result) ?? null);
  const metas = [{ serverId: "a", operation: "b" }, { connector: "a", operation: "b" }, { serverId: " ", connector: "a", operation: "b" }, { serverId: "a" }, { operation: "b" }, {}, null, { serverId: 1, operation: "b" }, { serverId: "a", operation: " " }];
  for (const meta of metas) record(list, "eligibleRead", [meta], () => v.eligibleRead(meta));
  const intents = ["see the dentist visit", "Dentist Visit", "dentist", "2026-12-22T09:00:00+01:00 please", "sam doe and others", "teeth", "short", "health teeth", "TEAM SYNC"];
  for (const intent of intents) {
    for (const [at, factIndex, useRead] of [[0, 0, true], [1, 0, false], [2, 1, false], [3, 2, false]]) {
      const facts = FACTS();
      const check = {};
      if (useRead) v.rememberRead(check, facts[0], META, RESULT);
      record(list, "copiesRecord", [intent, factIndex, useRead], () => v.copiesRecord(intent, facts[factIndex]));
    }
  }
  list.unshift({ f: "sets", a: [SETS], r: null });
  save("verifier", list, 40);
}
