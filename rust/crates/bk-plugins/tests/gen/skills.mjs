// Skill headers, template bundles and the bot switches of an install.
import { expandDeep, mod, random, run, shrink, write } from "./lib.mjs";

const format = await mod("link/skill-format.mjs");
const bundle = await mod("link/template-bundle.mjs");
const install = await mod("link/install-bots.mjs");
const rows = await mod("link/bot-skills.mjs");

// ---- skill-format.mjs
const sources = [
  "no header at all",
  "",
  "---\nname: Plain\ndescription: A plain one\n---\nDo the thing.\n",
  "---\r\nname: Windows\r\ndescription: With CRLF\r\n---\r\nBody\r\nmore\r\n",
  "---\nname: \"Quoted: yes\"\ndescription: 'single'\n---\nBody",
  "---\nname: Folded\ndescription: >\n  one\n  two\n\n  three\n---\nBody",
  "---\nname: Literal\ndescription: |\n  one\n  two\n---\nBody",
  "---\nName: Upper\nDESCRIPTION: Shouting\n---\nx",
  "---\nname: No end\ndescription: Missing the closing line\nBody continues",
  "---\nname: Hint\nargument-hint: \"<now|at|in> [message]\"\n---\nx",
  "---\nname: Hint\nargument-hint: \"a\u202eb\tc\u0007d   e\"\n---\nx",
  "---\nname: Flow\noptions: [now, at, in]\n---\nx",
  "---\nname: FlowJson\noptions: [\"now\", {\"name\":\"at\",\"description\":\"When\",\"hint\":\"<time>\"}]\n---\nx",
  "---\nname: Block\noptions:\n  - now\n  - at\n  - in\n---\nx",
  "---\nname: Nested\noptions:\n  - name: add\n    description: Add one\n    hint: <name>\n    options:\n      - name: fast\n        description: Quick\n      - slow\n  - name: remove\n    description: Remove one\n---\nx",
  "---\nname: Deep\noptions:\n  - name: a\n    options:\n      - name: b\n        options:\n          - name: c\n            options:\n              - name: d\n---\nx",
  "---\nname: Bad\noptions:\n  - name: has space\n  - name: ok\n  - name: OK\n  - name: -dash\n  - name: a.b:c@d+e-f\n  - 7\n  - name: folded\n    description: >\n      many\n      lines\n---\nx",
  "---\nname: Quotes\noptions:\n  - 'it''s'\n  - \"say \\\"hi\\\"\"\n  - plain # comment\n---\nx",
  "---\nname: Empty\noptions:\n---\nx",
  "---\nname: Mixed\noptions:\n- a\n- b\nother: 1\n---\nx",
  "---\nname: Tabs\noptions:\n\t- name: tabbed\n\t  description: with tabs\n---\nx",
  "---\nname: Dup\noptions:\n  - name: same\n    name: other\n    description: first\n---\nx",
  "---\nname: Long\ndescription: " + "word ".repeat(100) + "\noptions:\n  - name: " + "n".repeat(50) + "\n  - name: " + "m".repeat(40) + "\n---\nx",
  "---\nname: Many\noptions:\n" + Array.from({ length: 70 }, (_, i) => `  - name: opt${i}`).join("\n") + "\n---\nx",
  "---\nname: Unicode\u00e9\ndescription: \u00fcber \ud83d\ude00\n---\n\u00a0 body \u2028 with spaces\n\n",
  "---\nname:\ndescription:\n---\n",
  "---\n---\nonly",
  "---\nname: A\n---\n---\nname: B\n---\nafter",
  "\ufeff---\nname: Bom\n---\nx",
  "---\nname: Value with # hash\ndescription: it's \"fine\"\n---\nx",
  "---\nname: \"mismatched'\ndescription: 'odd\"\n---\nx",
  "---\nname: Keys\nkey-with-dash: 1\n9bad: 2\nx.y: 3\n---\nx",
];
const fallbacks = [undefined, "fallback", "  padded  "];
write("skill-format", {
  parse: sources.flatMap((source) => fallbacks.map((fallback) => ({ source, fallback: fallback ?? null, out: format.parseSkill(source, fallback) }))),
  hint: ["<a|b>", "  x\n y ", 7, null, "a\u202eb", "x".repeat(300), "\u0000\u001f\u007f\u009f\u061c\u200b\u200f\u2066\ufeff"].map((input) => ({ input, out: format.cleanHint(input) })),
  clean: [
    null, "nope", [], ["a", "b", "a", "A"], [{ name: "x", description: "d\n\te", hint: "h", options: [{ name: "y", options: [{ name: "z", options: [{ name: "w" }] }] }] }],
    [{ name: "x", "argument-hint": "dash" }, { name: " padded ", description: 5 }, null, [], { name: "bad name" }, { name: "" }],
    Array.from({ length: 40 }, (_, i) => ({ name: "n" + i })),
  ].flatMap((input) => [1, 2, 3, 4].map((depth) => ({ input, depth, out: format.cleanCommandOptions(input, depth) }))),
  lines: [
    [], null, [{ name: "a", description: "", hint: "" }, { name: "b", description: "desc", hint: "" }, { name: "c", description: "", hint: "<h>" }, { name: "d", description: "d", hint: "h" }],
  ].map((options) => ({ options, out: format.optionsToLines(options) })),
  fromLines: [
    ["a | first | <x>\nb\n | no name\nc | d | h | more\r\nA | dup", [{ name: "a", options: [{ name: "kept" }] }]],
    ["", []], [null, null], ["x y | bad\nok | fine", undefined], ["n | d |  | ", [{ name: "N", options: [{ name: "up" }] }]],
    [Array.from({ length: 40 }, (_, i) => "l" + i).join("\n"), []],
  ].map(([text, before]) => ({ text, before: before ?? null, out: format.optionsFromLines(text, before), bad: format.badOptionLines(text) })),
  slug: ["Hello World", "  --a--b--  ", "ÅÄÖ", "x".repeat(100), "", null, undefined, 12, "a_b-c.d", "\u00e9clair au chocolat", "MIXED Case 123"].map((input) => ({ input: input ?? null, undef: input === undefined, out: format.slug(input) })),
}, "skills");

// ---- template-bundle.mjs
const skill = (extra = {}) => ({ name: "daily-note", description: "Writes a daily note", instructions: "Write it.\n\tIndented line.", ...extra });
const routine = (extra = {}) => ({ name: "Morning", instructions: "Check the news", cadence: { kind: "daily", time: "08:30" }, ...extra });
const bundles = [
  undefined, null, [], "x", 5, {}, { other: 1 }, { skills: [skill()] }, { routines: [routine()] }, { skills: [skill()], routines: [routine()] },
  { skills: [] }, { skills: "x" }, { skills: Array.from({ length: 9 }, (_, i) => skill({ name: "s" + i })) }, { skills: Array.from({ length: 8 }, (_, i) => skill({ name: "s" + i })) },
  { skills: [skill({ name: "Upper" })] }, { skills: [skill({ name: "-lead" })] }, { skills: [skill({ name: "x".repeat(65) })] }, { skills: [skill({ name: "constructor" })] },
  { skills: [skill({ name: "tostring" })] }, { skills: [skill({ name: "__proto__" })] }, { skills: [skill({ name: "prototype" })] }, { skills: [skill({ name: "con" })] }, { skills: [skill({ name: "com1" })] }, { skills: [skill({ name: "com0" })] }, { skills: [skill({ name: "console" })] },
  { skills: [skill({ name: 5 })] }, { skills: [skill({ extra: 1 })] }, { skills: [skill({ description: "" })] }, { skills: [skill({ description: "   " })] }, { skills: [skill({ description: "@@repeat:x:601" })] },
  { skills: [skill({ description: "@@repeat:x:600" })] }, { skills: [skill({ description: "bad\u200bchar" })] }, { skills: [skill({ description: "bad\nline" })] }, { skills: [skill({ instructions: "ok\r\nnot ok" })] },
  { skills: [skill({ instructions: "@@repeat:x:12001" })] }, { skills: [skill({ instructions: "  padded  " })] }, { skills: [skill({ instructions: "tab\tand\nnewline\u2028" })] }, { skills: [skill({ instructions: "a\ufeffb" })] }, { skills: [skill({ instructions: "a\u00adb" })] }, { skills: [skill({ instructions: "a\u2060b" })] }, { skills: [skill({ instructions: "a\u3164b" })] },
  { skills: [skill(), skill()] }, { skills: ["x"] }, { skills: [null] }, { skills: [[]] },
  { routines: [routine({ name: "A/B" })] }, { routines: [routine({ name: ".." })] }, { routines: [routine({ name: "." })] }, { routines: [routine({ name: "ToString" })] }, { routines: [routine({ name: "Back\\slash" })] },
  { routines: [routine({ instructions: "/command" })] }, { routines: [routine({ instructions: "  /command" })] }, { routines: [routine({ instructions: "@@repeat:x:4001" })] },
  { routines: [routine({ active: true })] }, { routines: [routine({ active: "yes" })] }, { routines: [routine({ active: false })] },
  { routines: [routine({ cadence: { kind: "monthly", time: "08:30" } })] }, { routines: [routine({ cadence: { kind: "daily", time: "8:30" } })] }, { routines: [routine({ cadence: { kind: "daily", time: "24:00" } })] }, { routines: [routine({ cadence: { kind: "daily", time: "23:59" } })] },
  { routines: [routine({ cadence: { kind: "weekdays", time: "07:00" } })] }, { routines: [routine({ cadence: { kind: "weekly", time: "07:00", days: [3, 1, 2] } })] }, { routines: [routine({ cadence: { kind: "weekly", time: "07:00", days: [] } })] },
  { routines: [routine({ cadence: { kind: "weekly", time: "07:00", days: [1, 1] } })] }, { routines: [routine({ cadence: { kind: "weekly", time: "07:00", days: [7] } })] }, { routines: [routine({ cadence: { kind: "weekly", time: "07:00", days: [1.5] } })] },
  { routines: [routine({ cadence: { kind: "weekly", time: "07:00" } })] }, { routines: [routine({ cadence: { kind: "daily", time: "07:00", days: [1] } })] }, { routines: [routine({ cadence: null })] }, { routines: [routine({ cadence: "daily" })] },
  { routines: [routine({ name: "Ａ" }), routine({ name: "a" })] }, { routines: [routine({ name: "Same" }), routine({ name: "same" })] }, { routines: [routine({ name: "ﬁle" }), routine({ name: "FILE" })] },
  { skills: Array.from({ length: 8 }, (_, i) => skill({ name: "s" + i, instructions: "@@repeat:x:12000" })) },
  { routines: Array.from({ length: 8 }, (_, i) => routine({ name: "r" + i, instructions: "@@repeat:é:4000" })) },
  { skills: Array.from({ length: 5 }, (_, i) => skill({ name: "s" + i, instructions: "@@repeat:é:12000" })) },
];
const actives = [false, true];
const outcome = (fn) => {
  const result = run(fn);
  return result.ok === undefined && !result.error ? {} : result.ok === undefined ? result : { ok: shrink(result.ok) };
};
write("template-bundle", {
  bundle: bundles.flatMap((input) => actives.map((active) => ({ input: input === undefined ? null : input, undef: input === undefined, active, out: outcome(() => bundle.templateBundle(expandDeep(input), { active })) }))),
  requires: [
    null, [], {}, { skills: [] }, { skills: ["a@1.2.3"] }, { skills: ["a@^1.2.3", "b@~0.0.1"], packs: ["p@1.0.0"], plugins: ["x@2.0.0"] }, { skills: ["a@1.2"] }, { skills: ["A@1.2.3"] }, { skills: ["a@01.2.3"] },
    { skills: ["a@1.2.3", "a@2.0.0"] }, { skills: "a@1.2.3" }, { skills: [5] }, { other: [] }, { packs: Array.from({ length: 33 }, (_, i) => `p${i}@1.0.0`) }, { packs: Array.from({ length: 32 }, (_, i) => `p${i}@1.0.0`) },
    { skills: ["a@1.2.3\n"] }, { plugins: ["x".repeat(64) + "@1.0.0"] }, { plugins: ["x".repeat(65) + "@1.0.0"] }, { plugins: ["a@>=1.0.0"] },
  ].map((input) => ({ input, out: outcome(() => bundle.templateRequires(input)) })),
  fileBundle: [
    ...[0, 1, 2, 3, 4, "2"].flatMap((version) => [undefined, { skills: [skill()] }].flatMap((b) => [[1, 2, 3], [1, 2]].map((versions) => ({ data: { version, name: "x", ...(b && { bundle: b }) }, versions })))),
    { data: { version: 3, name: "x", requires: { skills: ["a@1.0.0"] } }, versions: [1, 2, 3] },
    { data: { version: 3, name: "x" }, versions: [1, 2, 3] },
    { data: { version: 3, name: "x", extra: 1, requires: { skills: ["a@1.0.0"] } }, versions: [1, 2, 3] },
    { data: { version: 3, bundle: { routines: [routine({ active: true })] } }, versions: [1, 2, 3] },
    { data: { version: 2, bundle: { routines: [routine({ active: true })] } }, versions: [1, 2, 3] },
    { data: { version: 2, bundle: { skills: [skill()] }, format: "f", look: 1, role: "r", summary: "s", instructions: "i" }, versions: [1, 2] },
    { data: { version: 2, bundle: { skills: [skill()] }, other: 1 }, versions: [1, 2] },
    { data: { version: 1, name: "n" }, versions: [1, 2] },
    { data: { version: 1, name: "n", bundle: {} }, versions: [1, 2] },
  ].map(({ data, versions }) => ({ data, versions, out: outcome(() => bundle.templateFileBundle(data, versions)) })),
  stored: [undefined, null, { skills: [skill()] }, { routines: [routine({ active: true }), routine({ name: "B" })] }, { skills: [skill()], routines: [routine({ active: true })] }].map((input) => ({ input: input === undefined ? null : input, undef: input === undefined, out: outcome(() => bundle.storedBundle(input)) })),
  reader: [[{ bundle: {} }, 2], [{ bundle: {} }, 3], [{ bundle: {} }, undefined], [{}, 3], [{ name: "x" }, undefined]].map(([template, version]) => ({ template, version: version ?? null, out: outcome(() => bundle.templateForReader(template, version) === template ? "same" : "other") })),
  current: (() => {
    const bot = (extra = {}) => ({ id: "b1", bundle: { skills: [skill()] }, ...extra });
    const schedule = (extra = {}) => ({ fromTemplate: true, routine: true, name: "Morning", prompt: "Do it", cadence: { kind: "daily", time: "09:00" }, ...extra });
    const cases = [
      [bot(), [], "owner"], [{ id: "b1" }, [], "owner"], [null, [], "owner"], [bot({ bundle: {} }), [], "owner"], [bot({ bundle: {} }), [{ botId: "b1", schedules: [schedule()] }], "owner"],
      [bot(), [{ botId: "b1", schedules: [schedule(), schedule({ name: "Evening", cadence: { kind: "weekly", time: "18:00", days: [5, 1] } })] }], "owner"],
      [bot(), [{ botId: "b2", schedules: [schedule()] }], "owner"], [bot(), [{ botId: "b1", schedules: [schedule({ fromTemplate: false }), schedule({ routine: false }), schedule({ script: "x" })] }], "owner"],
      [bot(), [{ botId: "b1", createdBy: "ann", schedules: [schedule(), schedule({ createdBy: "bob", name: "Bobs" })] }], "ann"], [bot(), [{ botId: "b1", createdBy: "ann", schedules: [schedule()] }], "owner"],
      [bot(), [{ botId: "b1", schedules: [schedule({ cadence: { kind: "once", date: "2030-01-01" } }), schedule({ name: "Fine" })] }], "owner"], [bot({ bundle: {} }), [{ botId: "b1", schedules: [schedule({ name: "x/y" })] }], "owner"],
      [bot(), [{ botId: "b1" }], "owner"], [bot(), [{ botId: "b1", schedules: [schedule({ name: "Dup" }), schedule({ name: "dup" })] }], "owner"],
    ];
    return cases.map(([b, chats, person]) => ({ bot: b, chats, person, out: outcome(() => bundle.currentBotBundle(b, chats, person)) }));
  })(),
}, "skills");

// ---- install-bots.mjs and bot-skills.mjs
const names = ["alpha", "beta", "gamma", "delta"];
const pick = (rand, list) => list[Math.floor(rand() * list.length)];
const makeBot = (rand, id) => {
  const bot = { id };
  if (rand() < 0.5) bot.learnedSkills = names.filter(() => rand() < 0.3).map((name) => ({ name, description: "learned " + name, ...(rand() < 0.3 && { measure: { status: pick(rand, ["retired", "live"]) } }) }));
  if (rand() < 0.4) bot.bundle = { skills: names.filter(() => rand() < 0.3).map((name) => ({ name, description: "bundled " + name })) };
  if (rand() < 0.4) bot.catalogSkills = names.filter(() => rand() < 0.3).map((name) => ({ name, description: "market " + name }));
  if (rand() < 0.5) bot.skillsOff = names.filter(() => rand() < 0.3);
  if (rand() < 0.3) bot.mcpOff = ["m1", "m2"].filter(() => rand() < 0.5);
  return bot;
};
const makeState = (rand) => {
  const state = { bots: ["b1", "b2", "b3"].slice(0, 1 + Math.floor(rand() * 3)).map((id) => makeBot(rand, id)) };
  if (rand() < 0.7) {
    state.newBotOff = {};
    if (rand() < 0.5) state.newBotOff.skillsOff = names.filter(() => rand() < 0.3);
    if (rand() < 0.5) state.newBotOff.allSkills = names.filter(() => rand() < 0.4);
    if (rand() < 0.4) state.newBotOff.allMcp = ["m1"].filter(() => rand() < 0.5);
    if (rand() < 0.4) state.newBotOff.mcpOff = ["m2"];
    if (rand() < 0.4) state.newBotOff.hiddenSkillsOff = state.bots.flatMap((bot) => names.filter(() => rand() < 0.2).map((name) => ({ botId: bot.id, name, source: pick(rand, ["learned", "template", "market", "shared"]) })));
    if (rand() < 0.3) state.newBotOff.folders = { f1: { bots: pick(rand, ["all", ["b1"]]), names: [] } };
  }
  if (rand() < 0.5) state.mcpServers = [{ id: "m1" }, { id: "m2" }];
  return state;
};
const sets = [
  { learnedSkills: [{ name: "alpha" }] }, { learnedSkills: [{ name: "alpha", measure: { status: "retired" } }] }, { learnedSkills: [] }, { catalogSkills: [{ name: "beta" }] },
  { catalogSkills: [] }, { bundle: { skills: [{ name: "gamma" }] } }, { bundle: { skills: [] } }, { learnedSkills: [{ name: "beta" }], catalogSkills: [{ name: "beta" }] },
];
const runOps = (state, ops) =>
  ops.map((op) => {
    const find = (id) => state.bots.find((bot) => bot.id === id);
    const target = (who) => (who === "defaults" ? state.newBotOff : find(who));
    switch (op.op) {
      case "forget": return install.forgetBotSwitches(state, op.bot) ?? null;
      case "change": { const bot = find(op.bot); return install.changePrivateSkill(state, bot, op.name, () => Object.assign(bot, structuredClone(op.set))) ?? null; }
      case "off": return install.sharedSkillOff(state, target(op.who), op.name);
      case "grant": return install.grantSharedSkill(state, find(op.bot), op.name) ?? null;
      case "rename": return install.renameSharedSkill(state, op.from, op.to) ?? null;
      case "assign": return install.assignInstall(state, op.field, op.keys, op.bots, { preserveSelected: op.preserve }) ?? null;
      case "unassign": return install.forgetInstall(state, op.field, op.keys) ?? null;
      case "defaults": return install.applyInstallDefaults(state, op.bots.map(find), op.skills) ?? null;
      case "select": return run(() => install.installBots(state, op.selection));
      case "rows": return rows.botSkillRows(op.shared, find(op.bot), op.disabled);
      default: throw new Error("op " + op.op);
    }
  });
const makeOps = (rand, state) => {
  const ids = state.bots.map((bot) => bot.id);
  const ops = [];
  for (let n = 0; n < 6; n++) {
    const kind = pick(rand, ["forget", "change", "change", "off", "off", "grant", "rename", "assign", "assign", "unassign", "defaults", "select", "rows"]);
    const name = pick(rand, names);
    const bot = pick(rand, ids);
    const field = pick(rand, ["skillsOff", "mcpOff"]);
    const keys = field === "skillsOff" ? names.filter(() => rand() < 0.4) : ["m1", "m2"].filter(() => rand() < 0.6);
    const bots = rand() < 0.4 ? "all" : ids.filter(() => rand() < 0.6);
    if (kind === "forget") ops.push({ op: "forget", bot });
    else if (kind === "change") ops.push({ op: "change", bot, name, set: pick(rand, sets) });
    else if (kind === "off") ops.push({ op: "off", who: state.newBotOff && rand() < 0.3 ? "defaults" : bot, name });
    else if (kind === "grant") ops.push({ op: "grant", bot, name });
    else if (kind === "rename") ops.push({ op: "rename", from: name, to: pick(rand, [...names, "omega"]) });
    else if (kind === "assign") ops.push({ op: "assign", field, keys, bots, preserve: rand() < 0.5 });
    else if (kind === "unassign") ops.push({ op: "unassign", field, keys });
    else if (kind === "defaults") ops.push({ op: "defaults", bots: ids.filter(() => rand() < 0.7), skills: names.filter(() => rand() < 0.7).map((n, i) => ({ name: n, ...(rand() < 0.2 && { command: true }), ...(rand() < 0.2 && { origin: "built-in" }), ...(rand() < 0.3 && { folderId: "f1" }) })) });
    else if (kind === "select") ops.push({ op: "select", selection: pick(rand, ["all", [], ids, [...ids, ...ids], ["zz"], [5], [" "], ids.slice(0, 1), "none", null, Array.from({ length: 201 }, () => "b1")]) });
    else ops.push({ op: "rows", bot, disabled: names.filter(() => rand() < 0.3), shared: names.filter(() => rand() < 0.8).map((n) => ({ name: n, description: "shared " + n, ...(rand() < 0.2 && { command: true }), ...(rand() < 0.3 && { enabled: false }) })) });
  }
  return ops;
};
const sequences = [];
const rand = random(20260101);
for (let i = 0; i < 50; i++) {
  const state = makeState(rand);
  const before = structuredClone(state);
  const ops = makeOps(rand, state);
  const results = runOps(state, ops);
  sequences.push({ state: before, ops, results, after: state });
}
write("install-bots", { sequences }, "skills");
