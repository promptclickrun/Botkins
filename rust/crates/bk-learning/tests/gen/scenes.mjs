import { DAY, HOUR, T0, numbered, open, play, save } from "../lib.mjs";

const at = (days, hours = 0) => T0 + days * DAY + hours * HOUR;
const say = (text, runId, time, extra = {}) => ({ role: "user", text, runId, time, ...extra });
const reply = (runId, time, botId = "pip") => ({ role: "assistant", text: "Done.", runId, time: time + 500, botId });
const run = (id, chatId, time, extra = {}) => ({ id, chatId, status: "Completed", time, finished: time + 900, steps: [], ...extra });

export const STATE = {
  bots: [
    { id: "pip", name: "Pip", role: "Everyday helper", instructions: "Help.", face: "idle", learning: { upkeepLimit: 5 } },
    { id: "scout", name: "Scout", role: "Research", instructions: "Look.", face: "searching" },
    { id: "bad id", name: "Odd", role: "x", instructions: "x", face: "idle" },
  ],
  chats: [
    { id: "c1", botId: "pip", title: "Units", messages: [
      say("No, that's wrong. Use metric units from now on.", "r1", at(-10), {}), reply("r1", at(-10)),
      say("Wrong again, use metric!", "r2", at(-9)), reply("r2", at(-9)),
      say("Thanks, how far is a marathon?", "r3", at(-8)), reply("r3", at(-8)),
      say("That's not what I asked for", "r4", at(-3)), reply("r4", at(-3)),
      say("Nope, wrong. Use celsius please", "r5", at(-2)), reply("r5", at(-2)),
      say("I sent it to the wrong person, again", "r6", at(-1)), reply("r6", at(-1)),
      say("Plan my day", "r7", at(0)), reply("r7", at(0)),
    ] },
    { id: "c2", botId: "pip", title: "Temp", temporary: true, messages: [say("No, wrong", "r8", at(-1)), reply("r8", at(-1))] },
    { id: "c3", botId: "scout", title: "Member", createdBy: "m1", messages: [say("No, wrong answer", "r9", at(-1)), reply("r9", at(-1), "scout")] },
    { id: "c4", botId: "pip", title: "Helper", helper: true, messages: [say("No, wrong", "r10", at(-1)), reply("r10", at(-1))] },
    { id: "c5", botId: "scout", title: "Scout talk", messages: [
      say("From now on never use bullets. Always be brief.", "r11", at(-5)), reply("r11", at(-5), "scout"),
      say("Wrong, do not ever do that", "r12", at(-4)), reply("r12", at(-4), "scout"),
      say("Hello there", "r13", at(-3)), reply("r13", at(-3), "scout"),
    ] },
    { id: "c6", botId: "pip", title: "From a bot", messages: [say("No, wrong", "r14", at(-1), { from: "scout" }), reply("r14", at(-1))] },
  ],
  runs: [
    run("r1", "c1", at(-10), { steps: [{ name: "web_search", status: "Failed", output: "HTTP 429 at /v1/search?id=3f2b8c1e-aaaa-bbbb-cccc-123456789abc" }, { name: "read", status: "Completed", output: "ok" }] }),
    run("r2", "c1", at(-9), { steps: [{ name: "web_search", status: "Failed", output: "HTTP 503 at /v1/other token=abcdef123456" }] }),
    run("r3", "c1", at(-8)), run("r4", "c1", at(-3), { status: "Needs you", detail: "The model returned nothing for /x/y/z" }), run("r5", "c1", at(-2)), run("r6", "c1", at(-1)), run("r7", "c1", at(0), { status: "Working" }),
    run("r8", "c2", at(-1)), run("r9", "c3", at(-1)), run("r10", "c4", at(-1)), run("r11", "c5", at(-5)), run("r12", "c5", at(-4)), run("r13", "c5", at(-3)), run("r14", "c6", at(-1)),
  ],
};

const RECORDED = [["r1", "c1"], ["r2", "c1"], ["r3", "c1"], ["r4", "c1"], ["r5", "c1"], ["r6", "c1"], ["r7", "c1"], ["r8", "c2"], ["r9", "c3"], ["r10", "c4"], ["r11", "c5"], ["r12", "c5"], ["r13", "c5"], ["r14", "c6"], ["r1", "zz"], ["zz", "c1"]];

function ops(rig) {
  const hc = rig.ws.hillClimber;
  const find = (chatId, runId) => ({ chat: rig.ws.state.chats.find((c) => c.id === chatId), run: rig.ws.state.runs.find((r) => r.id === runId) });
  const drop = (view) => {
    for (const key of ["upkeepRunning", "upkeepActivePass", "upkeepOnBattery", "upkeepSpendToday", "upkeepRuns", "upkeepPasses"]) delete view[key];
    return view;
  };
  const last = (n) => (n === null ? Infinity : n);
  return {
    record: (chatId, runId, now) => hc.record(find(chatId, runId), now),
    state: (bot) => hc.state(bot),
    signals: (bot) => hc.signals(bot),
    repairs: (bot) => hc.repairs(bot),
    openRepairs: (bot) => hc.openRepairs(bot),
    note: (bot, chatId) => hc.openRepairsNote(bot, chatId),
    log: (bot, entry, now, extra) => hc.log(bot, entry, now, extra),
    decide: (bot, id, verdict, note, now, extra) => hc.decide(bot, id, verdict, note, now, extra),
    ledger: (bot, n) => hc.ledger(bot, last(n)),
    score: (bot, options) => hc.score(bot, options),
    pending: (bot, now) => hc.pending(bot, now),
    markReviewed: (bot, through) => hc.markReviewed(bot, through),
    gate: (bot, now) => hc.gate(bot, now),
    trim: (bot, now) => (hc.trim(bot, now), hc.signals(bot).length),
    view: (bot) => drop(hc.view(bot)),
    set: (bot, patch) => drop(hc.set(bot, patch)),
    digest: (bot, chatId, max) => hc.digest(bot, chatId, max),
    settings: (bot) => hc.settingsOf(bot),
    removeBot: (bot) => hc.removeBot(bot),
    bot: (bot) => ({ learning: rig.ws.state.bots.find((b) => b.id === bot)?.learning ?? null, settings: rig.ws.state.settings.selfImprovement ?? null }),
    setPreferences: (patch) => (rig.ws.state.settings.selfImprovement = patch.selfImprovement, rig.ws.state.settings.selfImprovement),
  };
}

const entry = (extra = {}) => ({ target: "AGENTS.md", change: "- Use metric units", why: "The owner corrected units twice.", evidence: "two corrections", watch: "metric|units", undo: "Remove the metric line", ...extra });

export const LEGACY = [
  ...RECORDED.map(([run, chat], i) => ["record", chat, run, at(-10 + i * 0.7)]),
  ["state", "pip"], ["signals", "pip"], ["signals", "scout"], ["state", "scout"], ["repairs", "pip"], ["openRepairs", "pip"], ["note", "pip", "c1"], ["note", "pip", null], ["note", "pip", "other"],
  ["clock", at(0)],
  ["gate", "pip", at(0)], ["gate", "scout", at(0)], ["pending", "pip", at(0)], ["pending", "scout", at(0, 1)],
  ["log", "pip", entry(), at(-6), {}], ["log", "pip", entry({ target: "memory", change: "- Likes tea" }), at(-6, 1), { verifiedProfileCopies: 1 }],
  ["log", "pip", entry({ target: "AGENTS.md", change: "- Other" }), at(-6, 2), {}], ["log", "pip", { target: "x" }, at(-6), {}], ["log", "pip", entry({ watch: "(" , target: "USER.md" }), at(-6), {}],
  ["log", "pip", entry({ target: "skill:metric-units", change: "metric-units skill", scope: "own" }), at(-6, 3), { skillHash: "h" }], ["log", "pip", entry({ target: "wiki page", change: "- w" }), at(-6, 4), { verifiedMemoryLine: "- w", verifiedMemoryCopies: 1 }],
  ["ledger", "pip", null], ["ledger", "pip", 2], ["score", "pip", { now: at(0) }], ["score", "pip", { now: at(2), windowDays: 7, minTurns: 1 }], ["score", "scout", { now: at(0) }],
  ["decide", "pip", "nope", "x", at(0), {}], ["markReviewed", "pip", at(-4)], ["pending", "pip", at(0)], ["gate", "pip", at(1)],
  ["view", "pip"], ["view", "scout"], ["view", "nobody"],
  ["set", "pip", { on: false }], ["set", "pip", { report: false, maxChanges: 5 }], ["set", "pip", { maxChanges: 11 }], ["set", "pip", { maxChanges: null, upkeep: false }], ["set", "pip", { passes: { people: false, other: true } }], ["set", "pip", { passes: { "bad id": true } }],
  ["set", "pip", { nope: 1 }], ["set", "pip", { on: "yes" }], ["set", "pip", { forgetSkill: "" }], ["set", "pip", { undo: "x", on: true }], ["set", "pip", { undo: "x" }], ["set", "pip", 5], ["set", "nobody", {}], ["set", "pip", { on: true }],
  ["bot", "pip"], ["settings", "pip"], ["settings", "scout"], ["settings", "nobody"],
  ["digest", "pip", "c1", 6000], ["digest", "pip", "c1", 1000], ["digest", "pip", "c2", 6000], ["digest", "pip", "zz", 6000], ["digest", "scout", "c1", 6000], ["digest", "scout", "c3", 6000],
  ["trim", "pip", at(200)], ["trim", "scout", at(0)],
  ["tree", "hill-climber/", "memory/"],
  ["set", "scout", { reset: true }], ["removeBot", "pip"], ["tree", "hill-climber/", "memory/"],
];

export default async function () {
  const rig = await open(STATE);
  const out = [];
  try {
    const steps = play(rig, ops(rig), LEGACY);
    out.push({ scene: "legacy", state: STATE, steps: numbered(steps) });
  } finally {
    await rig.done();
  }
  save("scenes", out);
}
