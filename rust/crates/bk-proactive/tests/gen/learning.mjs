import { mod, record, save } from "../lib.mjs";

const NOW = Date.UTC(2026, 11, 21, 18, 0);
const LIVE = "live-aaaaaaaaaaaaaaaaaaaa";
const SIG = "signal-bbbbbbbbbbbbbbbbbbbb";
const MEM = "memory-cccccccccccccccccccc";
const GOAL = "goal-dddddddddddddddddddd";
const RESULT = { events: [{ id: "e1", title: "Dentist visit", start: "2026-12-22T09:00:00+01:00", tags: ["health"] }, { id: "e2", title: "Team sync", start: "2026-12-22T14:00:00+01:00", tags: [] }], total: 2 };
const META = { serverId: "calendar-main", serverType: "mcp", operation: "list_events" };
const FACTS = () => [
  { id: LIVE, kind: "live", at: NOW - 60_000, tool: "list_events", text: "" },
  { id: SIG, kind: "signal", at: NOW - 600_000, occurredAt: new Date(NOW - 3_600_000).toISOString(), key: "sig-1", signalMeta: { entity: "run", runId: "r-9" }, text: { entity: "run", status: "failed", detail: "Build step timed out" } },
  { id: MEM, kind: "memory", at: NOW - 86_400_000, text: "Prefers short messages" },
  { id: GOAL, kind: "goal", at: NOW - 86_400_000, text: "Visit the dentist twice a year" },
];
const QUOTES = { [LIVE]: "Dentist visit", [SIG]: "Build step timed out", [MEM]: "Prefers short messages", [GOAL]: "Visit the dentist" };

// A reviewer that audits well: it quotes the first cited record for every field.
function responder(candidates) {
  return candidates.map((c) => ({
    id: c.id,
    sources: c.refs.map((id) => ({ id, record: id === LIVE ? ["events", 0] : [] })),
    claims: Object.keys(c.fields).map((field) => ({ field, text: "$field", verdict: "supported", evidenceId: c.refs[0], quote: QUOTES[c.refs[0]] })),
  }));
}

const P = (extra) => ({ title: "Dentist visit at 9", why: "It starts at 09:00.", next: "Leave by 8:30.", refs: [LIVE], method: "calendar check", steps: ["read calendar"], ...extra });
const PROPOSALS = {
  plain: [{ text: "Short plain text" }],
  one: [P()],
  withOffers: [P({ offer: { label: "Move it", prompt: "Move my dentist visit" }, alternative: { label: "Cancel it", prompt: "Cancel my dentist visit" } })],
  badOffers: [P({ offer: { label: "Not now", prompt: "x" }, alternative: { label: "Move it", prompt: "y" } }), P({ title: "Second one", offer: { label: "Move it", prompt: "Move my dentist visit" }, alternative: { label: "Move it!", prompt: "other" } })],
  silent: [P({ title: "[SILENT]" })],
  declined: [P({ notify: false })],
  noTitle: [{ refs: [LIVE] }],
  foreign: [P({ refs: ["live-ffffffffffffffffffff"] })],
  foreignHint: [P({ verification: { evidenceId: "memory-eeeeeeeeeeeeeeeeeeee" } })],
  hint: [P({ refs: [LIVE, MEM], verification: { evidenceId: MEM } })],
  badHint: [P({ verification: { evidenceId: MEM } })],
  pending: [P({ pending: true })],
  pendingSig: [P({ refs: [SIG], pending: true, title: "The build timed out", why: "", next: "" })],
  two: [P(), P({ title: "Team sync at 14:00", why: "", next: "", refs: [LIVE] })],
  threeMixed: [P({ notify: false }), P({ title: "Team sync" }), { title: "Keep it short", refs: [MEM], method: "style" }],
  signal: [P({ refs: [SIG], title: "The build timed out", why: "It ran too long.", next: "Run it again." })],
  memory: [{ title: "Keep it short", why: "You prefer it.", refs: [MEM], method: "style", steps: [] }],
  combined: [{ title: "Dentist twice a year", refs: [GOAL, MEM, LIVE], method: "plan", timeSensitive: true }],
  factKey: [P({ factKey: "dentist", revision: "r1" })],
  factKey2: [P({ factKey: " dentist ", revision: "" })],
  deadlineIso: [P({ deadlineAt: "2026-12-22T09:00:00Z" })],
  deadlineNumber: [P({ deadlineAt: NOW + 3600_000 })],
  deadlineBad: [P({ deadlineAt: "tomorrow" }), P({ deadlineAt: -5, title: "b" }), P({ deadlineAt: 1e17, title: "c" }), P({ deadlineAt: {}, title: "d" })],
  rationale: [P({ rationale: "Because it is soon", timeSensitive: true })],
  longText: [{ title: "T".repeat(300), why: "w".repeat(700), next: "n".repeat(30), refs: [MEM] }],
  multiline: [{ text: "First line\nSecond line\nThird", refs: [MEM] }],
  crlf: [{ title: "Head\r\nrest of it", refs: [MEM] }],
  stringRefs: [P({ refs: LIVE })],
  methodLong: [P({ method: "m".repeat(200), steps: ["a", " ", 5, "b".repeat(400)] })],
  notArray: "text",
  empty: [],
  nulls: [null, 5, "str", { refs: null }],
  steps: [P({ steps: ["one", "two"], method: "calendar check" }), P({ steps: ["x"], method: "other", title: "Other" })],
};

const LEARNT = {};
const HISTORY = [
  { runId: "r1", method: "calendar check", sources: ["live"], steps: ["read calendar"], features: ["calendar check", "read calendar", "timely"], vote: "up", key: "k1", wording: "w1" },
  { runId: "r2", method: "calendar check", sources: ["live"], steps: ["read calendar"], features: ["calendar check", "read calendar"], vote: "up", key: "k2", wording: "w2" },
  { runId: "r3", method: "style", sources: ["memory"], steps: [], features: ["style", "personal", MEM], vote: "down", key: "k3", wording: "w3" },
];

function upkeepFor(replies, calls) {
  return {
    enabledFor: () => true,
    resolveModel: async () => ({ id: "m" }),
    runPassModel: async (_c, request) => {
      calls.push(request.prompt.length);
      const packet = JSON.parse(request.prompt);
      const reply = replies.shift() ?? { text: JSON.stringify({ verdicts: responder(packet.candidates) }) };
      return reply;
    },
  };
}

const proj = (g) => { const l = g.learning ?? g; const h = l.history ?? []; const rows = h.map((r) => [r.runId, r.vote ?? null, r.key ?? null]); return { rows: rows.length <= 10 ? rows : { n: rows.length, up: h.filter((r) => r.vote === "up").length, down: h.filter((r) => r.vote === "down").length, first: rows.slice(0, 3), last: rows.slice(-3) }, weights: l.weights ?? null, evaluation: l.evaluation ?? null }; };

async function evaluate(list, l, v, name, input) {
  const facts = FACTS();
  const check = input.noCheck ? undefined : {};
  if (!input.noCheck) v.rememberRead(check, facts[0], META, RESULT);
  const recorded = [];
  const upkeep = upkeepFor([], []);
  const original = upkeep.runPassModel;
  upkeep.runPassModel = async (...args) => { const out = await original(...args); recorded.push(out); return out; };
  let bound = [];
  const occurrences = { dentist: "due-1" };
  const options = {
    check: { ...check, person: input.person, at: input.checkAt }, upkeep, botId: "b1", timeZone: "UTC", now: NOW,
    privateTraining: input.privateTraining, operationalOnly: input.operationalOnly,
    preview: input.preview ? (t) => t.replace(/https?:\/\/\S+/g, "[link]") : undefined,
    occurrence: input.occurrence ? (key) => occurrences[key] : undefined,
    bindCitations: (ids, bindings) => { bound = [ids, bindings]; },
    signal: input.aborted ? { aborted: true } : undefined, current: input.stale ? () => false : undefined,
  };
  Object.defineProperty(options.check, "__proto__", { value: Object.getPrototypeOf(check ?? {}) });
  // The reads belong to the check object itself, so pass that object.
  if (check) { options.check = Object.assign(check, { person: input.person, at: input.checkAt }); }
  const proposals = typeof input.proposals === "string" ? PROPOSALS[input.proposals] : input.proposals;
  let out;
  try {
    const result = await l.evaluateSuggestions(JSON.parse(JSON.stringify(proposals)), facts, typeof input.learning === "string" ? LEARNT : input.learning, input.recent ?? [], options);
    out = { result: JSON.parse(JSON.stringify(result)), bound: JSON.parse(JSON.stringify(bound)) };
  } catch (error) {
    out = { thrown: String(error?.message ?? error) };
  }
  list.push({ f: "evaluate", a: [{ name, ...input, replies: recorded }], r: out });
}

export default async function () {
  const l = await mod("proactive-learning.mjs");
  const v = await mod("proactive-verifier.mjs");
  const list = [];

  // fitPolicy: histories of many shapes.
  const vote = (i, features, up) => ({ runId: "r" + i, features, vote: up === undefined ? undefined : up ? "up" : "down" });
  const histories = [];
  for (let n = 0; n < 14; n++) {
    const rows = [];
    for (let i = 0; i < n; i++) {
      const up = (i * 7 + n) % 3 !== 0;
      rows.push(vote(i, [["a", "b"], ["a"], ["b", "c"], ["c"], ["a", "c", "d"]][(i + n) % 5], up));
    }
    histories.push(rows);
  }
  histories.push([...HISTORY, ...histories[13]]);
  histories.push(Array.from({ length: 30 }, (_, i) => vote(i, i % 2 ? ["good"] : ["bad", "x"], i % 2 === 1)));
  histories.push(Array.from({ length: 30 }, (_, i) => vote(i, i % 2 ? ["good"] : ["bad", "x"], undefined)));
  histories.push(Array.from({ length: 12 }, (_, i) => vote(i, ["same"], true)));
  const incumbents = [{}, { a: 1, b: -1 }, { good: 2, bad: -2 }, { a: 4 }];
  for (const h of histories) for (const inc of incumbents.slice(0, h.length % 4 + 1)) record(list, "fitPolicy", [h, inc], () => l.fitPolicy(h, inc));
  // skillCatalog
  const catalogs = [[], HISTORY, [...HISTORY, { method: "style", sources: ["memory", "chat"], vote: "up" }, { method: "style", sources: ["memory", "chat"], vote: "up" }, { method: "x", sources: [] }, { sources: ["live"], vote: "up" }, { method: "y", sources: ["weird"], steps: ["a", "b"], vote: "down" }, { method: "y", sources: ["weird"], steps: ["a", "b"], vote: "down" }, { method: "y", sources: ["weird"], steps: ["a", "b"], vote: "down" }]];
  for (const h of catalogs) record(list, "skillCatalog", [h], () => l.skillCatalog(h));
  for (const h of catalogs) record(list, "learningView", [h.length ? { history: h, evaluation: { trained: 4 } } : undefined], () => l.learningView(h.length ? { history: h, evaluation: { trained: 4 } } : undefined));
  record(list, "learningView", [null], () => l.learningView(null));

  // proposalsFrom
  const replies = [
    undefined, null, "", "  ", "[SILENT]", " [SILENT] ", "A plain suggestion without braces.", "text with { brace", "```json\n{}\n```", "[1, 2]", '{"candidates":[{"title":"Hi","refs":["a"]}]}', '{"candidates":[]}', '{"candidates":[],"notify":true}', '{"candidates":[],"notify":false}',
    '{"notify":false,"candidates":["a",{"title":"b"},5,null,[1]],"revisit":{"at":"x"}}', '{"title":"Solo","why":"w","refs":["x"]}', '{"candidates":"just text"}', '{"candidates":["plain","also {x}"]}', '{"candidates":["[SILENT]"]}',
    '{"candidates":[{"notify":"yes","title":"x"}]}', '{"notify":"no"}', '{"candidates":[{"title":"A"}],"notify":1}', '{"candidates":[{"refs":["r1"],"verification":{"evidenceId":"memory-aaaaaaaaaaaaaaaaaaaa"}}],"title":"Recovered","why":"y","refs":["r0"]}',
    '{"candidates":[{"refs":"r1"}],"title":"Recovered"}', '{"candidates":[{"refs":["r1"]}],"title":"Has {brace}"}', '{"candidates":[{"notify":false},{"title":"T"}]}', '{"candidates":[{"notify":false}]}', '{"candidates":[{"title":"[SILENT]"}]}', '{"candidates":[{"x":1}],"title":"[SILENT]"}',
    '{"candidates":[{"x":1}]}', '{"candidates":[{"x":1}],"notify":true}', '{"candidates":[{"x":1}],"notify":false}', '{"prompt":"x"}', 'Sure! {"title":"After words"}', '  \'notify\' : true', '"offer" :', "line\n[1]", " [x", 'say "REFS" : x', "it's \"Action\"\t:", {}, [], 5,
    '{"title":"T","revisit":{"at":"2030-01-01T00:00:00Z"}}', '{"candidates":[{"title":"t"}],"revisit":null}', '{"candidates":[{"title":"A","text":"B"}]}',
  ];
  for (const reply of replies) record(list, "proposalsFrom", [reply ?? null], () => l.proposalsFrom(reply ?? undefined));
  for (const reply of replies.slice(0, 6)) record(list, "proposalsFrom", [reply ?? null], () => l.proposalsFrom(reply === null ? null : reply));

  // normalizeVerification, offerFrom, sameSuggestion, signalPointer
  const verifs = [null, "x", 5, {}, { pending: true }, { verification: {} }, { verification: null }, { verification: { evidenceId: " a " } }, { primaryEvidenceId: "b" }, { primaryEvidenceId: "" }, { verification: { pending: true, evidenceId: 5 } }, { verification: { pending: "yes" }, pending: true }, { verification: { evidenceId: "" } }, []];
  for (const x of verifs) record(list, "normalizeVerification", [x], () => l.normalizeVerification(x) ?? null);
  const offers = [null, {}, { label: "Move it", prompt: "Move my visit" }, { label: " Move\nit ", prompt: "p" }, { label: "Not now", prompt: "x" }, { label: "DISCUSS!", prompt: "x" }, { label: "why this appeared", prompt: "x" }, { label: "l".repeat(61), prompt: "p" }, { label: "ok", prompt: "p".repeat(1201) }, { label: "ok", prompt: "!!!" }, { label: "!!", prompt: "p" }, { label: "Ünïcode label", prompt: "p q" }, { label: 5, prompt: "x" }];
  for (const o of offers) {
    record(list, "offerFrom", [o, null], () => l.offerFrom(o));
    record(list, "offerFrom", [o, { label: "Move it", prompt: "Move my visit" }], () => l.offerFrom(o, { label: "Move it", prompt: "Move my visit" }));
    record(list, "offerFrom", [o, { label: "Other", prompt: "Move   MY visit!" }], () => l.offerFrom(o, { label: "Other", prompt: "Move   MY visit!" }));
  }
  const rows = [{ key: "k", wording: "w" }, { key: "fact-1", wording: "fw" }, { key: "fact-2", wording: "x", plainWording: "pw" }, { key: "z", wording: "w", plainWording: "pw" }, {}, { wording: "w" }];
  const choices = [{ key: "k", wording: "q" }, { key: "fact-9", wording: "w", plainWording: "pw" }, { key: "m", wording: "w" }, { wording: "pw" }, { key: "m", wording: "w", plainWording: "pw" }, {}];
  for (const row of rows) for (const choice of choices) for (const words of [undefined, "some words"]) record(list, "sameSuggestion", [row, choice, words ?? null], () => l.sameSuggestion(row, choice, words));
  const factRow = { key: "fact-1", wording: l.digest(JSON.stringify(["fact-1", "some words"])) };
  record(list, "sameSuggestion", [factRow, { key: "m", wording: "x" }, "some words"], () => l.sameSuggestion(factRow, { key: "m", wording: "x" }, "some words"));
  const signals = [{ signalMeta: { entity: "run", runId: "r1" }, key: "k" }, { signalMeta: { entity: "run", entityId: "e" }, key: "k" }, { signalMeta: { eventId: 5 }, id: "i" }, { key: "k" }, { id: "i" }, { signalMeta: {} }, { signalMeta: { runId: null, entityId: "x" } }];
  for (const s of signals) record(list, "signalPointer", [s], () => l.signalPointer(s));

  // reviewFrom
  const ev = FACTS();
  const at = (ms) => new Date(NOW + ms).toISOString();
  const revisits = [
    null, {}, { at: 5 }, { at: "2030-01-01" }, { at: at(3600_000), refs: [MEM] }, { at: at(3600_000), refs: [MEM, MEM, SIG, LIVE, GOAL] }, { at: at(3600_000), refs: "x" }, { at: at(3600_000), refs: ["nope"] }, { at: at(3600_000), refs: [5] },
    { at: at(3600_000), intent: "check the weather" }, { at: at(3600_000), intent: "see https://example.com", refs: [MEM] }, { at: at(3600_000), intent: "line\nbreak", refs: [MEM] }, { at: at(3600_000), intent: "it is {x}", refs: [MEM] },
    { at: at(3600_000), intent: "my password is hunter22 and more", refs: [MEM] }, { at: at(3600_000), intent: "prefers short messages please" }, { at: at(3600_000), intent: "visit the dentist twice a year!" }, { at: at(3600_000), intent: "x".repeat(300), refs: [GOAL] },
    { at: at(-3600_000), refs: [MEM] }, { at: "2026-12-21T19:00:00+01:00", refs: [MEM] }, { at: "2026-12-22T19:00:00-05:00", refs: [GOAL] }, { at: "2026-12-22T19:00Z", refs: [GOAL] }, { at: "2026-12-22T19:00:00.5Z", refs: [GOAL] }, { at: "2026-12-22T19:00:00", refs: [GOAL] },
    { at: "2026-12-22 19:00:00Z", refs: [GOAL] }, { at: "+020261-12-22T19:00:00Z", refs: [GOAL] }, { at: "2026-12-22t19:00:00z", refs: [GOAL] }, { at: "2026-13-22T19:00:00Z", refs: [GOAL] }, { at: "2026-02-30T19:00:00Z", refs: [GOAL] }, { at: "2026-12-22T24:00:00Z", refs: [GOAL] },
    { at: at(3600_000), refs: [], intent: "  " }, { at: at(3600_000), refs: [] },
  ];
  for (const r of revisits) record(list, "reviewFrom", [r], () => l.reviewFrom(r, ev, NOW) ?? null);

  // learning state
  const gate = (h) => ({ learning: h && { history: JSON.parse(JSON.stringify(h)), weights: {} } });
  const states = [undefined, [], HISTORY.map((x) => ({ ...x })), Array.from({ length: 80 }, (_, i) => ({ runId: "x" + i, method: "m", sources: ["live"], features: i % 2 ? ["a"] : ["b"], vote: i % 3 ? "up" : "down" }))];
  for (const [i, h] of states.entries()) {
    const g = gate(h);
    const out = [];
    for (const [n, run] of ["new1", "new2", "r1", "new3"].entries()) {
      l.rememberSuggestion(g, run, { method: "m", sources: ["live"], features: ["a"], key: "k" + n, wording: "w" + n }, undefined);
      out.push(proj(g));
    }
    list.push({ f: "rememberSuggestion", a: [h ?? null, ["new1", "new2", "r1", "new3"]], r: out });
    const eligible = (row) => row.runId !== "r2" && row.runId !== "x7";
    const g2 = gate(h);
    const out2 = [];
    for (const [n, run] of ["new1", "new2"].entries()) {
      l.rememberSuggestion(g2, run, { method: "m", sources: ["live"], features: ["a"], key: "k" + n, wording: "w" + n, vote: "up" }, eligible);
      out2.push(proj(g2));
    }
    list.push({ f: "rememberSuggestionPrivate", a: [h ?? null, ["new1", "new2"]], r: out2 });
    // ratings
    const learning = { history: JSON.parse(JSON.stringify(h ?? [])), weights: { a: 1 } };
    const steps = [];
    for (const [run, vote2] of [["r1", "down"], ["r1", "down"], ["r3", undefined], ["r3", "up"], ["r2", "up"], ["nope", "up"], ["x5", "up"], ["x79", "down"], ["x5", undefined]]) {
      l.rateSuggestion(learning, run, vote2, undefined);
      steps.push(proj(learning));
    }
    list.push({ f: "rateSuggestion", a: [h ?? null, [["r1", "down"], ["r1", "down"], ["r3", null], ["r3", "up"], ["r2", "up"], ["nope", "up"], ["x5", "up"], ["x79", "down"], ["x5", null]]], r: steps });
    const learning2 = { history: JSON.parse(JSON.stringify(h ?? [])), weights: { a: 1 } };
    const steps2 = [];
    for (const [run, vote2] of [["r1", "down"], ["r2", "down"], ["r3", undefined], ["x5", "up"], ["x7", "up"]]) {
      l.rateSuggestion(learning2, run, vote2, eligible);
      steps2.push(proj(learning2));
    }
    list.push({ f: "rateSuggestionPrivate", a: [h ?? null, [["r1", "down"], ["r2", "down"], ["r3", null], ["x5", "up"], ["x7", "up"]]], r: steps2 });
    list.push({ f: "privateLearning", a: [h ?? null], r: proj(l.privateLearning({ history: JSON.parse(JSON.stringify(h ?? [])) }, (row) => row.runId !== "r2" && row.runId !== "x7")) });
  }

  // evaluateSuggestions
  const recent = [{ key: "k-old", wording: "other" }];
  const learnt = "learnt";
  Object.assign(LEARNT, { history: HISTORY, weights: { "calendar check": 2, timely: -1, personal: 1 } });
  for (const name of Object.keys(PROPOSALS)) await evaluate(list, l, v, `p:${name}`, { proposals: name, learning: learnt, person: "owner", checkAt: NOW - 120_000 });
  await evaluate(list, l, v, "private", { proposals: "withOffers", privateTraining: true, learning: learnt });
  await evaluate(list, l, v, "operational", { proposals: "two", operationalOnly: true, learning: learnt });
  await evaluate(list, l, v, "preview", { proposals: "withOffers", person: "owner", preview: true, learning: learnt });
  await evaluate(list, l, v, "preview-other", { proposals: "withOffers", person: "other", preview: true, learning: learnt });
  await evaluate(list, l, v, "occurrence", { proposals: "factKey", occurrence: true, learning: learnt });
  await evaluate(list, l, v, "occurrence-plain", { proposals: "one", occurrence: true, learning: learnt });
  await evaluate(list, l, v, "no-check", { proposals: "one", noCheck: true });
  await evaluate(list, l, v, "aborted", { proposals: "one", aborted: true });
  await evaluate(list, l, v, "stale", { proposals: "two", stale: true });
  await evaluate(list, l, v, "pending-rechecked", { proposals: "pendingSig", person: "owner", checkAt: NOW - 700_000 });
  const sameWords = { ...HISTORY[0], key: l.digest(["sig-1"].join("\n")), wording: "x" };
  await evaluate(list, l, v, "dedupe-signal", { proposals: "signal", recent: [sameWords] });
  await evaluate(list, l, v, "dedupe-fact", { proposals: "factKey", recent: [{ key: "fact-" + l.digest(JSON.stringify(["dentist", "r1"])), wording: "z", plainWording: "z" }] });
  await evaluate(list, l, v, "dedupe-plain", { proposals: "memory", recent: [{ key: "q", wording: l.digest("keep it short you prefer it") }] });
  await evaluate(list, l, v, "dedupe-two", { proposals: "two", recent: [{ key: "q", wording: l.digest("dentist visit at 9 it starts at 09 00 leave by 8 30") }] });
  await evaluate(list, l, v, "recent", { proposals: "one", recent });
  list.unshift({ f: "sets", a: [{ learnt: LEARNT, proposals: PROPOSALS, facts: FACTS(), result: RESULT, meta: META }], r: null });
  save("learning", list, 12);
}
