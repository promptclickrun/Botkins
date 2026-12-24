import { internal, mod, record, save, world } from "../lib.mjs";

const T = 1_700_000_000_000;
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();

export const WORLD = {
  chats: [
    { id: "c1", botId: "b1", title: "Metric talk", messages: [
      { role: "user", text: "No, use metric units", time: 1000, runId: "r1" },
      { role: "assistant", text: "Sorry, metric it is.", time: 1500, runId: "r1" },
      { role: "user", text: "Not like that", time: 5000, runId: "r2" },
      { role: "user", text: "from the bot", time: 6000, runId: "r3", from: "b2" },
    ] },
    { id: "c2", botId: "b1", createdBy: "m1", title: "A member's chat", messages: [{ role: "user", text: "wrong again", time: 2000, runId: "r4" }] },
    { id: "c3", botId: "b1", helper: true, messages: [{ role: "user", text: "helper", time: 3000, runId: "r5" }] },
    { id: "c4", botId: "b1", messages: [] },
  ],
  runs: [{ id: "r1", chatId: "c1" }, { id: "r2", chatId: "c1" }, { id: "r3", chatId: "c1" }, { id: "r4", chatId: "c2" }, { id: "r5", chatId: "c3" }],
  bots: [{ id: "b1", name: "Bo" }, { id: "b2", name: "Bea" }],
};
const chat = (extra = {}) => ({ type: "chat", chatId: "c1", message: 0, messageTime: 1000, botId: "b1", runId: "r1", ...extra });
const SOURCES = [
  chat(), chat({ message: 2, messageTime: 5000, runId: "r2" }), chat({ chatId: "c2", message: 0, messageTime: 2000, runId: "r4" }), chat({ chatId: "c3", message: 0, messageTime: 3000, runId: "r5" }),
  chat({ chatId: "gone" }), chat({ message: 9 }), chat({ messageTime: 1 }), chat({ message: 3, messageTime: 6000, runId: "r3" }), chat({ botId: "b2" }), chat({ extra: 1 }), chat({ message: -1 }), chat({ message: 1.5 }),
  { type: "tool", tool: "profile_read", evidenceId: "e1", at: "2024-01-01T00:00:00.000Z" }, { type: "tool", tool: "x" }, { type: "import", importId: "i1", provider: "chatgpt", file: "a.json", line: 3 },
  { type: "import", importId: "i1", provider: "nope" }, { type: "legacy", file: "MEMORY.md", line: 4, botId: "b1" }, { type: "legacy", file: "nope.md", line: 1 }, { type: "derived", from: ["a", "b"] }, { type: "derived", from: [] },
  { type: "other" }, null, "x", {}, { type: "chat" },
];
const measure = (extra = {}) => ({ evidence: [chat()], proxy: "friction:metric", successCriterion: "Lower friction", windowDays: 21, reviewAfter: iso(T + 21 * DAY), status: "trial", rationale: "Made from one signal.", ...extra });
const MEASURES = [
  measure(), measure({ status: "kept" }), measure({ status: "retired" }), measure({ status: "x" }), measure({ windowDays: 0 }), measure({ windowDays: 366 }), measure({ windowDays: 1.5 }), measure({ reviewAfter: "nope" }), measure({ reviewAfter: "" }),
  measure({ proxy: "" }), measure({ proxy: "x".repeat(241) }), measure({ successCriterion: "y".repeat(301) }), measure({ rationale: "z".repeat(601) }), measure({ proxy: "token=abcdef123456" }), measure({ rationale: "call me at 555-123-4567 or me@x.com" }),
  measure({ evidence: [] }), measure({ evidence: Array.from({ length: 13 }, (_, i) => chat({ message: i })) }), measure({ evidence: [chat({ chatId: "c2", message: 0, messageTime: 2000, runId: "r4" })] }), measure({ evidence: [chat({ chatId: "gone" })] }), measure({ evidence: [{ type: "tool", tool: "t", evidenceId: "e", at: "2024-01-01T00:00:00.000Z" }] }),
  measure({ extra: 1 }), { ...measure(), evidence: undefined }, null, [], "x", { ...measure(), __proto__: null, ["constructor"]: 1 }, JSON.parse('{"__proto__":{"a":1},"evidence":[],"proxy":"p","successCriterion":"s","windowDays":1,"reviewAfter":"2024-01-01","status":"trial","rationale":"r"}'),
];
const SKILLS = [
  { name: "metric-units", description: "Use when the person asks about distance or weight.", instructions: "1. Convert to metric.\n2. State the unit.\n3. Check the result.", at: iso(T - 30 * DAY), measure: measure() },
  { name: "metric-length", description: "Use for lengths and distances in the metric system with units.", instructions: "1. Convert to metric.\n2. Round to one decimal.", at: iso(T - 20 * DAY), updatedAt: iso(T - 10 * DAY), measure: measure({ status: "kept" }) },
  { name: "email-triage", description: "Use when triaging the inbox.", instructions: "Read the newest first.\nArchive newsletters.", at: iso(T - 5 * DAY) },
  { name: "old-retired", description: "Use for nothing.", instructions: "x", at: iso(T), measure: measure({ status: "retired" }) },
  { name: "metric-units", description: "Use when metric", instructions: "1. Convert to metric.\n2. State the unit.\n3. Check the result.\n4. Show the maths." },
  { name: "", description: "", instructions: "" }, {},
];

export default async function () {
  const skills = await mod("learned-skills.mjs");
  const hill = await mod("hill-climber.mjs");
  const inner = await internal("learned-skills.mjs", ["validateSourceStructure", "safeGuardedText", "safeCompileRegex", "normalizeLine"]);
  const ws = world(WORLD);
  const list = [];
  for (const skill of SKILLS) {
    record(list, "isRetiredLearnedSkill", [skill], () => skills.isRetiredLearnedSkill(skill));
    record(list, "isActiveLearnedSkill", [skill], () => skills.isActiveLearnedSkill(skill));
    record(list, "skillConcurrencyToken", [skill], () => skills.skillConcurrencyToken(skill));
    for (const now of [T, Date.parse(skill.at ?? "") || T]) record(list, "nextSkillUpdatedAt", [skill, now], () => skills.nextSkillUpdatedAt(skill, now));
    for (const now of [T, T + 30 * DAY, T + 100 * DAY]) record(list, "isSkillDueForReview", [skill, now], () => skills.isSkillDueForReview(skill, now));
    for (const other of SKILLS) {
      record(list, "skillSimilarity", [skill, other], () => skills.skillSimilarity(skill, other));
    }
    record(list, "findNearDuplicateSkill", [skill, SKILLS], () => skills.findNearDuplicateSkill(skill, SKILLS));
  }
  record(list, "activeLearnedSkills", [SKILLS], () => skills.activeLearnedSkills(SKILLS));
  record(list, "skillConcurrencyToken", [null], () => skills.skillConcurrencyToken(null));
  for (const source of SOURCES) {
    for (const botId of ["b1", null]) record(list, "validateSourceStructure", [source, botId], () => { const r = inner.validateSourceStructure(source, { botId }); return r.ok ? { ok: true } : r; });
  }
  record(list, "dedupeEvidence", [SOURCES, 12], () => skills.dedupeEvidence(SOURCES, 12));
  record(list, "dedupeEvidence", [SOURCES, 3], () => skills.dedupeEvidence(SOURCES, 3));
  for (const m of MEASURES) {
    for (const [withWorld, mode] of [[true, "patch"], [true, "inverse"], [false, "patch"]]) {
      const existing = withWorld && m?.evidence ? { evidence: [chat({ chatId: "gone" })] } : null;
      record(list, "validateSkillMeasure", [m, withWorld, "b1", existing, mode], () => {
        const r = skills.validateSkillMeasure(m, { ws: withWorld ? ws : null, botId: "b1", existingMeasure: existing, mode });
        return r.ok ? { ok: true, value: r.value } : r;
      });
    }
  }
  const signals = [
    { kind: "correction", t: 5000, chat: "c1", run: "r2", text: "Not like that" }, { kind: "correction", t: 1000, chat: "c1", text: "No" }, { kind: "tool_failure", t: 2000, chat: "c2", run: "r4" },
    { kind: "error", t: 3050, chat: "c3" }, { kind: "correction", t: 100_000, chat: "c1" }, { kind: "correction", chat: "c1", run: "r1" }, { kind: "correction", t: 1200, chat: "zzz" }, { kind: "preference", t: 1100, chat: "c1" }, {}, null,
  ];
  for (const limit of [6, 1, 12]) record(list, "collectSignalEvidence", ["b1", signals, limit], () => skills.collectSignalEvidence(ws, "b1", signals, { limit }));
  record(list, "collectSignalEvidence", [null, signals, 6], () => skills.collectSignalEvidence(ws, null, signals, { limit: 6 }));
  record(list, "collectSignalEvidence", ["b1", [], 6], () => skills.collectSignalEvidence(ws, "b1", [], { limit: 6 }));
  // Initial measures.
  const base = { skill: { name: "metric-units" }, signals, pattern: "metric", watch: "", now: T };
  const variants = [
    {}, { watch: "metric" }, { pattern: "" }, { proxy: "my proxy" }, { proxy: "" }, { proxy: "token=abcdef123456" }, { successCriterion: "Fewer corrections" }, { rationale: "Because." }, { rationale: "" }, { windowDays: 30 }, { windowDays: 0 }, { windowDays: "7" }, { windowDays: 400 },
    { evidence: [chat()] }, { evidence: [chat({ chatId: "c2", message: 0, messageTime: 2000, runId: "r4" })] }, { evidence: "x" }, { evidence: [] }, { evidence: [{ type: "derived", from: ["a"] }] }, { signals: [] },
  ];
  for (const withWorld of [true, false]) for (const extra of variants) {
    record(list, "buildInitialSkillMeasure", [withWorld, { ...base, ...extra }], () => skills.buildInitialSkillMeasure({ ws: withWorld ? ws : null, botId: "b1", ...base, ...extra }));
  }
  // Merging.
  const limits = { description: 600, lines: 80, bytes: 8192 };
  for (const existing of SKILLS.slice(0, 3)) for (const candidate of SKILLS.slice(0, 5)) {
    for (const incoming of [null, measure({ evidence: [chat({ message: 2, messageTime: 5000, runId: "r2" })] })]) {
      record(list, "mergeLearnedSkill", [existing, candidate, incoming, limits, T], () => skills.mergeLearnedSkill(existing, candidate, { incomingMeasure: incoming, limits, now: T, ws }));
    }
  }
  record(list, "mergeLearnedSkill", [SKILLS[0], { ...SKILLS[1], instructions: Array.from({ length: 90 }, (_, i) => `line number ${i}`).join("\n") }, null, limits, T], () => skills.mergeLearnedSkill(SKILLS[0], { ...SKILLS[1], instructions: Array.from({ length: 90 }, (_, i) => `line number ${i}`).join("\n") }, { limits, now: T, ws }));
  // Watches and evaluation.
  const ledger = [{ target: "skill:metric-units", watch: "metric" }, { target: "skill:metric-units", watch: "  " }, { target: "skill:email-triage", watch: "(" }, { target: "skill:other", watch: "x" }];
  for (const skill of SKILLS.slice(0, 4)) {
    for (const led of [[], ledger]) record(list, "extractWatchForSkill", [skill, led], () => { const w = skills.extractWatchForSkill(skill, led); return { has: !!w.regex, pattern: w.pattern }; });
  }
  for (const proxy of ["watch:metric.*", "/units?/", "friction:a.b", "correction:x+y", "error: (", "tool_failure:", "nothing", "watch:" + "x".repeat(201), "  ", "FRICTION:Some Thing"]) {
    const skill = { name: "z", measure: { proxy } };
    record(list, "extractWatchForSkill", [skill, []], () => { const w = skills.extractWatchForSkill(skill, []); return { has: !!w.regex, pattern: w.pattern }; });
  }
  const turns = { [new Date(T - 40 * DAY).toISOString().slice(0, 10)]: 40, [new Date(T - 10 * DAY).toISOString().slice(0, 10)]: 50, [new Date(T - 2 * DAY).toISOString().slice(0, 10)]: 5 };
  const sig = [
    { kind: "correction", t: T - 45 * DAY, text: "use metric", key: "said:correction:metric" }, { kind: "correction", t: T - 44 * DAY, text: "use metric units", key: "said:correction:metric2" }, { kind: "correction", t: T - 8 * DAY, text: "metric again" },
    { kind: "tool_failure", t: T - 6 * DAY, tool: "x", error: "boom" }, { kind: "error", t: T - 3 * DAY, error: "bang" },
  ];
  const turnSets = [turns, {}, { [new Date(T - 5 * DAY).toISOString().slice(0, 10)]: 80 }];
  for (const skill of [...SKILLS.slice(0, 4), { name: "metric-units", at: "nope", measure: { status: "trial", reviewAfter: iso(T + 5 * DAY), windowDays: 14 } }, { name: "q", at: iso(T + 10 * DAY) }, { name: "q" }]) {
    for (const t of turnSets) for (const min of [30, 100]) {
      record(list, "evaluateLearnedSkill", [skill, sig, t, ledger, T, min], () => skills.evaluateLearnedSkill(skill, { signals: sig, turns: t, ledger, now: T, minTurns: min, windowStats: hill.windowStats, judge: hill.judge }));
    }
  }
  // Evidence links.
  record(list, "resolveEvidenceLinks", [SOURCES], () => skills.resolveEvidenceLinks(ws, SOURCES));
  record(list, "resolveEvidenceLinks", [null], () => skills.resolveEvidenceLinks(ws, null));
  // The daily pass.
  const reviewSkills = [
    { name: "due-keep", at: iso(T - 40 * DAY), updatedAt: iso(T - 30 * DAY), measure: measure({ reviewAfter: iso(T - DAY), proxy: "watch:metric" }) },
    { name: "due-wait", at: iso(T - DAY), measure: measure({ reviewAfter: iso(T - 1000), windowDays: 7 }) },
    { name: "due-kept", at: iso(T - 100 * DAY), measure: measure({ status: "kept", reviewAfter: iso(T - 1000), windowDays: 14 }) },
    { name: "not-due", at: iso(T), measure: measure({ reviewAfter: iso(T + 5 * DAY) }) },
    { name: "retired", at: iso(T), measure: measure({ status: "retired", reviewAfter: iso(T - DAY) }) },
    { name: "no-measure", at: iso(T) },
  ];
  const passTurns = { [new Date(T - 60 * DAY).toISOString().slice(0, 10)]: 60, [new Date(T - 20 * DAY).toISOString().slice(0, 10)]: 60, [new Date(T - 3 * DAY).toISOString().slice(0, 10)]: 60 };
  const passSignals = [{ kind: "correction", t: T - 70 * DAY, text: "metric", key: "k" }, { kind: "correction", t: T - 69 * DAY, text: "metric", key: "k2" }, { kind: "correction", t: T - 68 * DAY, text: "metric", key: "k3" }];
  const stub = { windowStats: hill.windowStats, judge: hill.judge, signals: () => passSignals, state: () => ({ turns: passTurns }), ledger: () => ledger };
  for (const set of [reviewSkills, reviewSkills.slice(0, 1), reviewSkills.slice(3), []]) {
    const wsPass = { ...ws, state: { ...ws.state, bots: [{ id: "b1", learnedSkills: set }] }, hillClimber: stub };
    const pass = skills.createSkillsReviewUpkeepPass(wsPass);
    record(list, "reviewDue", [set, T], () => pass.due({ botId: "b1", now: T }));
    list.push(await (async () => { try { return { f: "reviewRun", a: [set, T, passSignals, passTurns, ledger], r: await pass.run({ botId: "b1", now: T }) }; } catch (error) { return { f: "reviewRun", a: [set, T, passSignals, passTurns, ledger], err: String(error.message) }; } })());
  }
  // Learned skill text (hill-climber).
  const texts = [
    { name: "ok-skill", description: "Use when asked about units.", instructions: "Step 1\nStep 2" }, { name: "Bad", description: "Use x", instructions: "y" }, { name: "a".repeat(65), description: "Use x", instructions: "y" }, { name: "x", description: "", instructions: "y" },
    { name: "x", description: "Check units", instructions: "y" }, { name: "x", description: "Use x", instructions: "" }, { name: "x", description: "Use x", instructions: "---\nname: z\n---" }, { name: "x", description: "Use x" + "y".repeat(600), instructions: "y" },
    { name: "x", description: "Use x\u200b", instructions: "y" }, { name: "x", description: "Use x", instructions: "a\u0000b" }, { name: "x", description: "Use x", instructions: "a\r\nb\rc" }, { name: "x", description: "  Use   when   spaced ", instructions: "  padded  " },
    { name: "x", description: "Use x", instructions: Array.from({ length: 81 }, () => "l").join("\n") }, { name: "x", description: "Use x", instructions: "é".repeat(4200) }, { name: "x", description: "Use x", instructions: "key sk-abcdefghijklmnop12 here" }, { name: 5, description: "Use x", instructions: "y" }, {},
    { name: "x", description: "Use x", instructions: "tab\there\nok" }, { name: "x", description: "Use x", instructions: "a\ufeffb" },
  ];
  for (const t of texts) record(list, "learnedSkillText", [t], () => hill.learnedSkillText(t));
  save("skills", list, { evaluateLearnedSkill: 14, mergeLearnedSkill: 12, buildInitialSkillMeasure: 18, skillSimilarity: 16, validateSkillMeasure: 24, findNearDuplicateSkill: 4 });
}
