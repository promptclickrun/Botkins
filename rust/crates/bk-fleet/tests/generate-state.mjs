// The unified snapshot, the routing of calls, the answers given back scoped ids and the
// notifications, from the real unified-hosts.mjs. Imported by generate.mjs.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desk = join(here, "../../../../desktop/desktop");
const U = await import(join(desk, "unified-hosts.mjs"));
const out = join(here, "golden");
const plain = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
const run = (fn) => { try { return { ok: plain(fn()) }; } catch (error) { return { error: String(error.message) }; } };
// A long answer is kept as the SHA-256 of its JSON (key order included); a short one is kept whole.
const pack = (value, limit = 2500) => { const text = JSON.stringify(plain(value)); return text.length > limit ? "sha:" + createHash("sha256").update(text).digest("hex").slice(0, 32) : plain(value); };
const write = (name, value) => writeFileSync(join(out, name + ".json"), JSON.stringify(value));
const src = readFileSync(join(desk, "unified-hosts.mjs"), "utf8");

// ---- fixtures ----
const message = (p, n) => ({
  id: `${p}m${n}`, role: "assistant", text: "hi", botId: `${p}b1`, runId: `${p}r1`, steeredRunId: `${p}r0`,
  agent: { botId: `${p}b2`, name: "A" },
  ...(n % 2 ? { handoffFrom: { via: "thread", botId: `${p}b2`, chatId: `${p}c2` }, from: { kind: "bot", botId: `${p}b3`, chatId: `${p}c3` } } : { handoffFrom: { via: "other", botId: "zz" }, from: { kind: "bot", via: "remote", botId: "far" } }),
  actionCard: { dispatchedChatId: `${p}c2`, dispatchedBotId: `${p}b2`, dispatch: { botId: `${p}b4`, k: 1 }, title: "t" },
  projectCard: { chatId: `${p}c2`, taskId: `${p}t1`, botId: `${p}b1`, name: "pc" },
});
const snapshot = (p, over = {}) => ({
  bots: [
    { id: `${p}b1`, name: "Bo", sectionId: `${p}s1`, access: { projects: [`${p}p1`, `${p}p2`], note: 1 }, primary: true, hostId: "stale" },
    { id: `${p}b2`, name: "Bea", access: { projects: [] } }, { id: `${p}b3`, access: null },
  ],
  sections: [{ id: `${p}s1`, name: "S" }],
  chatSections: [{ id: `${p}cs1`, filters: { botIds: [`${p}b1`, `${p}b2`], q: "x" } }, { id: `${p}cs2` }],
  chats: [
    { id: `${p}c1`, botId: `${p}b1`, botIds: [`${p}b1`, `${p}b2`], projectId: `${p}p1`, sectionId: `${p}s1`, matchedSectionIds: [`${p}s1`], forkedFrom: `${p}c9`,
      schedules: [{ deliver: { chatId: `${p}c2`, x: 1 } }, { deliver: {} }, {}], messages: [message(p, 1), message(p, 2), null, "odd"], updated: 50, created: 10, last: { role: "assistant", text: "yo" }, title: "One" },
    { id: `${p}c2`, botId: `${p}b2`, created: 70 }, { id: `${p}c3`, botId: `${p}b2`, updated: "60" }, { id: `${p}c4`, botId: `${p}b3`, updated: null, created: 5 },
  ],
  runs: [{ id: `${p}r1`, chatId: `${p}c1`, botId: `${p}b1`, time: 100, status: "Done", delivery: { chatId: `${p}c2` }, title: "R" }, { id: `${p}r2`, chatId: `${p}c2`, time: 300, status: "Working" }, { id: `${p}r3`, chatId: `${p}c1`, botId: `${p}b2`, time: 200, status: "Failed" }, { id: `${p}r4`, time: 200, status: "Stopped" }],
  requests: [{ id: `${p}q1`, chatId: `${p}c1`, botId: `${p}b1`, time: 9, kind: "approval" }, { id: `${p}q2`, chatId: `${p}c2`, time: 3 }],
  childWork: [{ id: "keep", chatId: `${p}c1`, runId: `${p}r1`, botId: `${p}b1`, workerBotId: `${p}b2` }],
  streams: { [`${p}c1`]: "streaming" }, thinking: { [`${p}c1`]: "hm" }, intents: { [`${p}c1`]: { a: 1 } },
  speakers: { [`${p}c1`]: `${p}b1`, [`${p}c2`]: 5, [`${p}c3`]: "" },
  emotes: { [`${p}c1`]: { botId: `${p}b1`, e: "x" }, [`${p}c2`]: { e: 1 }, [`${p}c3`]: null },
  compactions: { [`${p}c1`]: 1 }, typing: { [`${p}c1`]: true },
  queued: { [`${p}c1`]: [message(p, 3), message(p, 4)], [`${p}c2`]: "x" }, steerable: { [`${p}c1`]: true },
  tasks: [{ id: `${p}t1`, botId: `${p}b1`, chatId: `${p}c1`, orchestratorBotId: `${p}b2`, reviewerBotId: `${p}b3`, orchestrationChatId: `${p}c2`, reviewChatId: `${p}c3`, projectId: `${p}p1`, parentId: `${p}t0`, dependsOn: [`${p}t0`, 5], pipelineId: `${p}w1`, threadChatId: `${p}c4` },
    { id: `${p}t2`, pipelineId: "builtin:code" }],
  workflows: [{ id: `${p}w1`, projectId: `${p}p1`, nodes: [{ config: { botId: `${p}b1`, chatId: `${p}c1`, routineChatId: `${p}c2`, taskId: `${p}t1`, other: "keep" } }, { config: null }, null, { id: "n" }] }],
  workflowRuns: [{ id: `${p}wr1`, workflowId: `${p}w1`, startedAt: 5 }, { id: `${p}wr2`, workflowId: `${p}w1`, createdAt: 9 }],
  channels: [{ id: `${p}ch1`, botId: `${p}b1`, pendingPairings: [{ connectionId: `${p}ch1`, code: "x" }, null] }, { id: `${p}ch2`, botId: `${p}b1`, botHostId: "other" }],
  projects: [{ id: `${p}p1`, coordinator: { botId: `${p}b1` }, defaultPipelineId: `${p}w1`, brief: { updatedBy: `${p}b1` }, todos: [{ id: `${p}td1` }, { text: "x" }] }, { id: `${p}p2`, coordinator: {}, defaultPipelineId: "builtin:x", brief: { updatedBy: "person" } }],
  panels: [{ id: `${p}pn1`, botId: `${p}b1`, chatId: `${p}c1`, projectId: `${p}p1` }, {}],
  board: [{ id: `${p}g1`, botId: `${p}b1`, chatId: `${p}c1`, parentGoalId: `${p}g0`, linkedRoutineIds: [`${p}rt1`] }],
  spaces: [
    { id: `${p}sp1`, mine: true, builtin: "today", rev: 2, count: 3, changed: 60, updatedAt: 40, pinned: true, pinRank: 2, here: [{ id: "a", panelId: "x" }, { id: "b" }], apps: [{ id: `${p}ap1` }] },
    { id: `${p}sp2`, mine: true, builtin: "feed", rev: 1, count: 1, changed: 50, updatedAt: 10, here: [], apps: [{ id: `${p}ap2` }], projectId: `${p}p1` },
    { id: `${p}sp3`, mine: false, builtin: "today", name: "Other" }, { id: `${p}sp4`, name: "Custom", pinned: true, pinRank: 1 },
    { id: `${p}sp5`, mine: true, builtin: "ideas", pinned: true },
  ],
  templates: [{ id: `${p}tp1`, name: "T" }],
  proactive: { enabled: true, chatMode: "main", bots: { [`${p}b1`]: { chatId: `${p}c1`, at: 1 }, [`${p}b2`]: null, [`${p}b3`]: { n: 1 } } },
  settings: { access: { allBots: false }, notifications: { quiet: 1 }, model: "m1", fastMode: false, backupModel: null },
  team: { me: { memberId: "mem1", role: { perms: { agents: "all", chats: true, today: false, tasks: 1, projects: 2, workflows: 3, other: 9 } } } },
  artifacts: { revision: 3 },
  live: { requests: [{ id: `${p}q1`, chatId: `${p}c1`, botId: `${p}b1` }] },
  improvement: { store: 1 },
  ...over,
});
const local = snapshot("L", { settings: { model: "lm" }, proactive: { enabled: false, chatMode: "side", bots: { Lb1: { chatId: "Lc1" } } }, artifacts: { revision: 4 } });
const hosts = {
  h2: { id: "h2", name: "Mac mini", state: "online", member: false, team: "" },
  h3: { id: "h3", name: "", state: "offline", member: true, team: "Crew" },
  h4: { id: "h4", name: "Studio~", state: "online", member: true, team: "" },
  "h 5": { id: "h 5", name: "Tab", state: "connecting" },
};
const snapB = snapshot("B", { artifacts: { revision: "x" }, proactive: undefined, steerable: undefined, compactions: undefined, chatSections: undefined, childWork: undefined, workflows: undefined, workflowRuns: undefined, channels: undefined, spaces: undefined, templates: undefined, team: { me: { memberId: "m2", role: {} } }, settings: {} });
const snapC = snapshot("C", { settings: { access: { allBots: true }, model: "cm", backupModel: "cb", avatarModel: null }, spaces: [{ id: "Csp1", mine: true, builtin: "today", rev: 5, count: 1, here: [{ id: "a", panelId: "x" }], pinned: false, pinRank: 7 }, { id: "Csp9", mine: true, builtin: "goals" }], team: null });

const cases = {};
const fixtures = { A: snapshot("A"), B: snapB, C: snapC, L: local, L2: snapshot("L2", { spaces: undefined, proactive: undefined, improvement: undefined, artifacts: undefined, steerable: undefined, chatSections: undefined }),
  empty: {}, nothing: null, text: "str", oddTag: { bots: [null, 1, { id: "x" }], chats: "no", chatSections: [], spaces: [] },
  odd: { bots: [{ id: "x" }], chats: "no", chatSections: [], spaces: [], speakers: [], streams: [1], proactive: { enabled: true } }, tiny: { bots: [{ id: "x" }], proactive: { enabled: true }, spaces: [{ id: "sp", mine: true, builtin: "feed" }] } };
// What the Link and the window hand over is JSON: a key that was undefined is not there.
for (const key of Object.keys(fixtures)) fixtures[key] = plain(fixtures[key]);
const fx = (name) => fixtures[name];
cases.tag = ["L", "B", "nothing", "text", "empty", "odd", "oddTag"].map((name) => ({ snap: name, out: pack(U.tagLocalSnapshot(fx(name), { hostName: "Here" })), named: name === "L" ? pack(U.tagLocalSnapshot(fx(name), { hostName: "N", hostId: "x" })) : null }));
const metas = { m2: { hostId: "h2", hostName: "Mac mini" }, m3: { hostId: "h3", hostName: "", member: true, team: "Crew" }, m5: { hostId: "h 5", hostName: "Tab", member: true }, loc: { hostId: "local", hostName: "x" }, none: { hostName: "x" }, blank: { hostId: "", hostName: "x" } };
cases.scope = [];
for (const [meta, fixturesFor] of [["m2", ["A", "B", "C", "empty", "nothing", "text", "odd", "tiny"]], ["m3", ["A", "C", "odd"]], ["m5", ["B"]], ["loc", ["A"]], ["none", ["A"]], ["blank", ["A"]]]) for (const name of fixturesFor) cases.scope.push({ snap: name, meta, out: pack(U.scopeRemoteSnapshot(fx(name), metas[meta])) });
const entry = (hostKey, name) => ({ host: hosts[hostKey], snapshot: fx(name) });
const composeSets = [[], [["h2", "A"]], [["h2", "A"], ["h3", "B"], ["h4", "C"]], [["h 5", "C"], ["h2", "empty"], ["h3", "nothing"]], [["h3", "C"], ["h2", "tiny"]]];
cases.compose = [];
for (const set of composeSets) for (const base of ["L", "L2", "empty"]) {
  if (set.length > 2 && base === "empty") continue;
  cases.compose.push({ local: base, remotes: set, out: pack(U.composeUnifiedDesktopState(fx(base), { localName: "Here", remotes: set.map(([h, n]) => entry(h, n)) })) });
}
cases.compose.push({ local: "L", remotes: [], defaults: true, out: pack(U.composeUnifiedDesktopState(fx("L"))) });

const sp = (id, builtin, extra = {}) => ({ id, mine: true, builtin, ...extra });
const mergeSets = [
  [{ hostId: "local", hostName: "Here", online: true, spaces: [sp("a", "today", { count: 2, rev: 1, here: [{ id: 1, panelId: null }], pinned: true, pinRank: 3 }), { id: "x", name: "own" }] }, { hostId: "h2", hostName: "M", online: true, spaces: [sp("rh~h2~a", "today", { count: 4, changed: 70, updatedAt: 5, here: [{ id: 1 }, { panelId: "z" }], pinRank: 1 }), sp("rh~h2~f", "feed"), { id: "rh~h2~x", name: "own" }] }],
  [{ hostId: "h2", hostName: "M", online: false, spaces: [sp("rh~h2~a", "today")] }, { hostId: "h3", hostName: "N", online: true, spaces: [sp("rh~h3~a", "today", { apps: [{ id: 1 }] }), sp("rh~h3~g", "goals", { apps: "x" })] }],
  [{ hostId: "local", hostName: "Here", online: true, spaces: [sp("a", "goals", { pinned: false, pinRank: 4, hostId: "local", hostName: "Here" })] }, { hostId: "h2", hostName: "M", online: true, spaces: [sp("rh~h2~a", "goals", { pinned: true, pinRank: 9 }), sp("rh~h2~b", "ideas", { pinned: true }), sp("rh~h2~c", "feed", { pinned: true, pinRank: 0 })] }],
  [{ hostId: "h2", hostName: "M", online: true, spaces: "none" }, { hostId: "h3", hostName: "N", online: true, spaces: [{ builtin: "today", mine: true }] }],
  [],
];
cases.merge = [];
for (const hostSpaces of mergeSets) for (const opts of [{}, { primaryHostId: "h2" }, { primaryHostId: "h3", offlineCount: 0 }, { offlineCount: 7 }]) cases.merge.push({ hostSpaces: plain(hostSpaces), opts, out: pack(U.mergeUnifiedDesktopSpaces(hostSpaces, opts)) });
write("snapshots", { fixtures: plain(fixtures), hosts, metas, ...cases });

// ---- combine ----
const read = (hostId, content, failed = false) => ({ hostId, hostName: "N-" + hostId, content, failed });
const contents = [
  { seenAt: 5, seenItems: { a: 3, b: 1 }, panels: [{ id: "p1" }, { id: "p2", hostId: "pre", hostName: "Pre" }], cards: [{ id: "c1", createdAt: 5, updatedAt: 1 }, { id: "c2", createdAt: 9 }, { id: "c3", createdAt: 5, updatedAt: 3 }] },
  { seenAt: 8, seenItems: { a: 9, c: "4" }, panels: [], cards: [{ id: "d1", createdAt: "7" }, { id: "d2" }, { id: "d3", hostId: null, updatedAt: 2 }] },
  { panels: "x", cards: null }, {}, null, 0,
];
cases.combine = [];
const combos = [[0, 1], [1, 0], [2, 3], [0, 4, 1], [4, 5], [], [2], [0, 1, 0]];
for (const set of combos) for (const base of [0, 2]) {
  const responses = set.map((i, n) => read("h" + n, contents[i], n === 1 && set.length === 3));
  cases.combine.push({ responses: plain(responses), base, out: pack(U.combineMergedDesktopSpaceContent("unified~builtin~today", 4, responses, base)) });
}
write("combine", cases.combine);

// ---- unscope / find ----
const values = ["rh~h2~x", "rh~h3~x", "plain", 5, null, true, ["rh~h2~a", { k: "rh~h2~b", n: ["rh~h3~c"] }], { a: { b: { c: "rh~h2~z" } } }, { hostId: "h4", id: "rh~h2~x" }, { hostId: "local", chatId: "rh~h3~y" }, { id: ["rh~h5~q"] }, { nodes: [{ id: "rh~h2~n" }] }, { other: "rh~h2~z" }, { botIds: ["a", "rh~h3~b"] }, { a: { a: { a: { a: { a: { a: { chatId: "rh~h2~deep" } } } } } } }, { chatId: { id: { botId: ["rh~h2~k"] } } }, [[[[[[["rh~h2~d"]]]]]]], { hostId: "", chatId: "rh~h3~c" }];
cases.values = values.map((value) => ({ value, h2: plain(U.unscopeValueForHost(value, "h2")), found: U.findHostInValue(value) }));
write("values", cases.values);

// ---- rescope ----
const rescopeText = src.slice(src.indexOf("export function rescopeResult"), src.indexOf("// Host-level calls that don't carry"));
const names = [...new Set([...rescopeText.matchAll(/"([A-Za-z.]+)"/g)].map((m) => m[1]))];
const id = (k) => `${k}1`;
const sink = () => ({
  id: id("id"), chatId: id("chat"), botId: id("bot"), spaceId: id("space"), projectId: id("proj"), goalId: id("goal"), parentGoalId: id("pg"), connectionId: id("conn"), turnId: id("turn"), workflowId: id("wf"),
  taskId: id("task"), epicId: id("epic"), parentId: id("par"), refreshChatId: id("rc"), convertedGoalId: id("cg"), runId: id("run"),
  card: { dispatchedChatId: id("dc"), dispatchedBotId: id("db"), dispatch: { botId: id("xb") } },
  existingPreferences: { botIds: [id("pb"), 4], keep: 1 }, items: [{ id: id("i"), botId: id("ib"), chatId: id("ic") }, null],
  artifact: { id: id("ar"), botId: id("ab"), chatId: id("ac") }, notes: [{ id: "n1", botId: id("nb"), task: { id: id("nt"), x: 1 } }, { task: {} }, 5], related: [{ botId: id("rb") }],
  workflows: [{ id: id("w"), projectId: id("wp"), nodes: [{ config: { botId: id("nb") } }] }], runs: [{ id: id("rn"), chatId: id("rnc"), botId: id("rnb"), workflowId: id("rw") }, null],
  workflow: { id: id("wfl"), nodes: [] }, messages: [{ id: "m", botId: id("mb"), runId: id("mr") }], grants: [{ botId: id("gb"), n: 1 }, { n: 2 }],
  lead: { botId: id("lb"), convertedGoalId: id("lc") }, goal: { id: id("gi"), botId: id("gb"), spaceId: id("gs"), parentGoalId: id("gp") }, subgoals: [{ id: id("sg"), botId: id("sb") }, null],
  options: [{ botId: id("ob") }, { n: 1 }, null], project: { id: id("pi") }, coordinator: { botId: id("cb") }, threads: [{ chatId: id("tc"), botId: id("tb"), taskId: id("tt"), epicId: id("te") }, { chatId: id("tc2") }],
  tasks: [{ id: id("ti"), chatId: id("tci"), parentId: id("tpi") }], projects: [{ id: id("mp") }, { n: 1 }], bots: [{ id: id("mbt") }], seenItems: { [id("si")]: 4, z: 1 },
  panels: [{ id: id("pn"), botId: id("pb"), chatId: id("pc"), projectId: id("pp"), refreshChatId: id("pr"), spaceId: id("ps") }, null], cards: [{ id: id("cd"), botId: id("cb"), spaceId: id("cs"), parentGoalId: id("cp"), linkedRoutineIds: [id("lr"), 7] }],
  pendingPairings: [{ connectionId: id("pp") }], botHostId: undefined, kind: "bot", name: "n",
});
const shapes = {
  string: "abc1", empty: "", object: sink(), list: [{ id: id("l"), botId: id("lb"), connectionId: id("lc"), turnId: id("lt"), convertedGoalId: id("lg"), kind: "bot" }, "x", null, { id: "built", kind: "other" }],
  strings: ["a1", 7, "b1", ""], minimal: { id: "q1" }, pipelines: [{ id: "builtin:x", projectId: "pj1" }, { id: "wf9" }, { id: "" }, null],
  builtinString: "builtin:abc", pipeline: { id: "wf7", projectId: "pj2" },
};
cases.rescope = [];
const same = (a, b) => JSON.stringify(plain(a)) === JSON.stringify(plain(b));
for (const host of ["h2", "local", "", "a~b"]) for (const name of [...names, "nothing", "createChat"]) for (const [shape, result] of Object.entries(shapes)) {
  if (host !== "h2" && !["object", "string"].includes(shape)) continue;
  if (host === "a~b" && !["object"].includes(shape)) continue;
  const answer = U.rescopeResult(name, host, result);
  cases.rescope.push([name, host, shape, same(answer, result) ? 0 : pack(answer, 700)]);
}
write("rescope", { names, shapes: plain(shapes), cases: cases.rescope });

// ---- diff ----
const prevSnap = { live: { requests: [{ id: "q1" }] }, runs: [{ id: "r1", status: "Working" }, { id: "r2", status: "Done" }, { id: "r5", status: "Working" }] };
const nextSnap = {
  settings: { notifications: { on: 1 } },
  bots: [{ id: "b1", name: "Bo" }], chats: [{ id: "c1", botId: "b1", title: "T", last: { role: "assistant", text: "done" } }, { id: "c2", botId: "b9" }],
  live: { requests: [{ id: "q1", botId: "b1" }, { id: "q2", botId: "b1", chatId: "c1" }, { id: "q3", botId: "zz", chatId: "c9" }, { botId: "b1" }, null] },
  runs: [{ id: "r1", chatId: "c1", botId: "b1", status: "Done", delivery: { chatId: "c2" } }, { id: "r2", chatId: "c1", status: "Done" }, { id: "r3", chatId: "c2", status: "Failed", title: "RT" }, { id: "r4", status: "Working" }, { id: "r5", status: "Stopped" }, { id: "r6", chatId: "c1", status: "Done" }, { id: "r7", chatId: "c9", botId: "b1", status: "Failed", title: "X" }, { id: "r8", status: "Done" }],
};
cases.diff = [];
for (const prev of [null, undefined, {}, prevSnap]) for (const next of [nextSnap, null, {}, { live: {}, runs: "x" }]) for (const meta of [{ hostId: "h2", hostName: "Mac mini" }, { hostId: "h3", hostName: "" }]) cases.diff.push({ prev: plain(prev), next: plain(next), meta, out: pack(U.diffRemoteNotifications(prev, next, meta)) });
write("diff", cases.diff);
console.log("snapshots, combine, values, rescope, diff written");
await import("./generate-route.mjs");
