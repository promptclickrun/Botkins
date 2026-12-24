// Golden cases for task-roles.mjs, task-factory.mjs and settings-sync.mjs.
import * as R from "../../../../../mobile/link-host/task-roles.mjs";
import * as F from "../../../../../mobile/link-host/task-factory.mjs";
import * as S from "../../../../../mobile/link-host/settings-sync.mjs";
import { isFaceId } from "../../../../../mobile/link-host/face-market.mjs";
import { recorder, clone, share, resetRefs } from "./lib.mjs";
import * as W from "../world.mjs";

const opts = (o = {}) => ({ ...(o.epic && { epic: o.epic }), ...(o.project && { project: o.project }), ...(o.bots && { isBot: (id) => o.bots.includes(id) }) });
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

export const registry = {
  normalizeActor: (value, options) => R.normalizeActor(value, options),
  actorKey: R.actorKey,
  sameActor: R.sameActor,
  normalizeActorList: (list, options) => R.normalizeActorList(list, options),
  defaultPersonId: (task, o) => R.defaultPersonId(task, o),
  taskAssignee: R.taskAssignee,
  taskOrchestrator: R.taskOrchestrator,
  taskReviewers: (task, o) => R.taskReviewers(task, opts(o)),
  taskReviewRule: R.taskReviewRule,
  evaluateReviewState: (task, o) => R.evaluateReviewState(task, opts(o)),
  isAssignedToPerson: R.isAssignedToPerson,
  isReviewerPerson: (task, person, o) => R.isReviewerPerson(task, person, opts(o)),
  isOrchestratorPerson: R.isOrchestratorPerson,
  memberCanAccessTask: (task, member, o) => R.memberCanAccessTask(task, member, opts(o)),
  memberCanInterjectTask: (task, member, o) => R.memberCanInterjectTask(task, member, opts(o)),
  taskNeedsSpecificPerson: (task, person, o) => R.taskNeedsSpecificPerson(task, person, opts(o)),
  taskShortKey: R.taskShortKey,
  // What each person is to a task, one character each: assigned, orchestrator, reviewer, may access, may interject, needs them, and the wait's reason.
  personFlags: (task, o) => ["owner", "m_avery", "m_blake", "m_casey", "m_drew", "m_eli", "person", "", undefined].map((person) => {
    const flag = (value) => (value ? "1" : "0");
    const reason = F.waitReason(task, person, opts(o));
    return flag(R.isAssignedToPerson(task, person)) + flag(R.isOrchestratorPerson(task, person)) + flag(R.isReviewerPerson(task, person, opts(o))) + flag(R.memberCanAccessTask(task, person, opts(o)))
      + flag(R.memberCanInterjectTask(task, person, opts(o))) + flag(R.taskNeedsSpecificPerson(task, person, opts(o))) + ({ review: "r", approval: "a", bring_in: "b", assigned: "s", blocked: "k" }[reason] ?? "-");
  }).join(" "),
  builtinTaskFilters: () => F.BUILTIN_TASK_FILTERS,
  doneAt: F.doneAt,
  currentVisit: F.currentVisit,
  stuckOf: (task, o) => F.stuckOf(task, o),
  factoryStats: (tasks, o) => F.factoryStats(tasks, o),
  cleanTaskFilter: F.cleanTaskFilter,
  cleanSavedFilters: F.cleanSavedFilters,
  taskFiltersField: F.taskFiltersField,
  matchesTaskFilter: (task, filter, o) => F.matchesTaskFilter(task, filter, { ...o, ...(o?.reviewers && { reviewersOf: () => o.reviewers }) }),
  waitReason: (task, person, o) => F.waitReason(task, person, opts(o)),
  inboxWaits: (tasks, people, o) => F.inboxWaits(tasks, people, o?.bots ? { optsFor: () => opts(o) } : {}),
  waitTitle: F.waitTitle,
  requiresAvatarCapability: S.requiresAvatarCapability,
  requiresComputerUseModelCapability: S.requiresComputerUseModelCapability,
  isComputerUseSettingsCall: S.isComputerUseSettingsCall,
  defaultChatDisplay: () => S.DEFAULT_CHAT_DISPLAY,
  chatDisplayField: (value, current) => S.chatDisplayField(value, current),
  cleanChatDisplay: S.cleanChatDisplay,
  carouselOrderField: S.carouselOrderField,
  cleanCarouselOrder: S.cleanCarouselOrder,
  usageViewsField: S.usageViewsField,
  chatChipOrderField: S.chatChipOrderField,
  cleanChatChipOrder: S.cleanChatChipOrder,
  canonicalBotRef: S.canonicalBotRef,
  applyCanonicalCarouselOrder: (items, saved, keepFirst) => S.applyCanonicalCarouselOrder(items, saved, (item) => [item.id, ...(item.ref ? [item.ref] : [])], keepFirst),
  sidebarToMobileMenu: (sidebar, current) => S.sidebarToMobileMenu(sidebar, current),
  mobileMenuToSidebar: (mobile, current) => S.mobileMenuToSidebar(mobile, current),
  desktopTextSizeToMobile: S.desktopTextSizeToMobile,
  mobileTextSizeToDesktop: S.mobileTextSizeToDesktop,
  hostAppearanceToMobilePrefs: S.hostAppearanceToMobilePrefs,
  mobilePrefsToHostAppearance: (patch, current) => S.mobilePrefsToHostAppearance(patch, current),
  isFaceId,
  missingDownloadedFaceIds: (bots, installed) => S.missingDownloadedFaceIds(bots, installed),
};

const actors = [undefined, null, "", "x", 5, [], {}, { kind: "bot" }, { kind: "bot", id: "" }, { kind: "bot", id: "  b1  " }, { kind: "person", id: "me" }, { kind: "person", id: "person" }, { kind: "person", id: "m_avery" }, { kind: "external", id: "gh" }, { kind: "alien", id: "z" },
  { kind: "bot", id: "x".repeat(201) }, { kind: "bot", id: "x".repeat(200) }, { kind: "bot", id: "a\u0001b" }, { kind: "bot", id: "a\u007fb" }, { kind: "bot", id: 7 }, { kind: "person", id: "owner", extra: 1 }];
const tasksList = [
  ...W.tasks,
  { id: "k1", status: "review", review: "auto", projectId: "p" }, { id: "k2", status: "review", review: "bot", orchestratorBotId: "b_ink" }, { id: "k3", status: "review", review: "bot" }, { id: "k4", status: "review", review: "creator", createdBy: "b_pip" },
  { id: "k5", status: "review", review: "creator", createdBy: "person" }, { id: "k6", status: "review", review: "person", createdByPerson: "m_blake" }, { id: "k7", status: "review", reviewerBotId: "b_ink", review: "person" },
  { id: "k8", status: "review", reviewers: [{ kind: "person", id: "m_eli" }, { kind: "bot", id: "b_pip" }, { kind: "person", id: "m_eli" }, "junk"], reviewRule: "any", reviewDecisions: { "person:m_eli": { decision: "approved" } } },
  { id: "k9", status: "review", reviewers: [{ kind: "person", id: "m_eli" }, { kind: "person", id: "m_avery" }], reviewDecisions: { "person:m_eli": { decision: "approved" }, "person:m_avery": { decision: "changes_requested" } } },
  { id: "k10", status: "review", reviewers: [], gate: { waitingOn: [{ kind: "person", id: "m_casey" }], kind: "reviewers_all" }, reviewDecisions: { "person:m_casey": { decision: "approved" } } },
  { id: "k11", status: "review", gate: { waitingOn: [{ kind: "person", id: "m_casey" }], kind: "person_approval", reason: "setup" } }, { id: "k12", status: "review", gate: { waitingOn: [{ kind: "person", id: "owner" }], kind: "x", reason: "bring_in" } },
  { id: "k13", status: "review", gate: { waitingOn: [{ kind: "person", id: "owner" }], kind: "x", reason: "work" } }, { id: "k14", status: "blocked", assignee: { kind: "person", id: "m_drew" } }, { id: "k15", status: "ready", assignee: { kind: "person", id: "m_drew" } },
  { id: "k16", status: "working", assignee: { kind: "person", id: "m_drew" } }, { id: "k17", status: "ready", assignee: { kind: "bot", id: "b_pip" } }, { id: "k18", status: "ready", botId: "b_pip" }, { id: "k19", status: "done", assignee: { kind: "person", id: "m_drew" } },
  { id: "k20", status: "archived" }, { id: "k21", status: "review", createdBy: "m_blake", teamProposal: true, reviewers: [{ kind: "person", id: "owner" }] }, { id: "ab-1_c?9z", kind: "epic" }, { id: "", status: "review" }, {}, { id: 55 },
];
const peopleIds = ["owner", "m_avery", "m_blake", "m_casey", "m_drew", "m_eli", "person", "", undefined];
const epic = { id: "e", kind: "epic", createdBy: "m_blake", orchestrator: { kind: "person", id: "m_drew" } };
const project = { id: "p", createdBy: "m_casey" };
const ctxs = [undefined, { epic, project, bots: ["b_pip", "b_ink"] }, { bots: [] }, { epic: { id: "e2", orchestratorBotId: "b_ink" } }];

const displayValues = (key) => ({
  steps: ["open", "folded", "failed", "show", "x", 1, null, undefined],
  thinking: ["open", "folded", "hidden", "show", "hide", "x", 2],
  completionPosition: ["latest", "beginning", "middle"], botTap: ["main", "latest", "new", "old"], busyDelivery: ["steer", "queue", "interrupt", "stop"], usageLineShows: ["tokens", "cost", "all"],
  work: ["off", "lines", "full", "most"],
}[key] ?? [true, false, "yes", 0, null]);

export function generate() {
  resetRefs();
  tasksList.forEach((task, i) => share("k" + i, task));
  const r = recorder(registry);
  for (const actor of actors) {
    r.add("normalizeActor", [actor], [actor, { strict: true }], [actor, { strict: true, label: "reviewer" }], [actor, { strict: false }]);
    r.add("actorKey", [actor]);
    for (const other of actors.slice(0, 14)) r.add("sameActor", [actor, other]);
  }
  for (const list of [undefined, null, "x", 5, [], actors, actors.slice(9, 14), [actors[9], actors[9], actors[12], actors[12]], Array.from({ length: 30 }, (_, i) => ({ kind: "person", id: "m" + i })), [{ kind: "bot", id: "a" }, "bad"]]) {
    r.add("normalizeActorList", [list], [list, { strict: true }], [list, { max: 3 }], [list, { max: 2, strict: true, label: "approvers" }]);
  }
  const defaultOpts = [undefined, { epic: { createdByPerson: "m_eli" } }, { project: { createdBy: "m_casey" } }, { epic, project }];
  for (const task of tasksList) {
    for (const o of defaultOpts) r.add("defaultPersonId", [task, o]);
    r.add("taskAssignee", [task]); r.add("taskOrchestrator", [task]); r.add("taskReviewRule", [task]); r.add("taskShortKey", [task]);
    for (const c of ctxs) { r.add("taskReviewers", [task, c]); r.add("evaluateReviewState", [task, c]); }
    for (const c of ctxs.slice(0, 2)) r.add("personFlags", [task, c]);
  }
  r.add("defaultPersonId", [undefined, undefined], [null, undefined], [{ createdBy: "person" }, undefined], [{ createdBy: " " }, undefined], [{ createdByPerson: "owner" }, undefined], [{ createdBy: "m_" }, undefined]);
  r.add("taskShortKey", [undefined], [null]);
  for (const task of [undefined, null]) { r.add("taskAssignee", [task]); r.add("evaluateReviewState", [task]); r.add("memberCanAccessTask", [task, "m_a"]); }
  r.add("taskNeedsSpecificPerson", [tasksList[0], undefined]);

  // ── factory ───────────────────────────────────────────────────────────────────────────────
  r.add("builtinTaskFilters", []);
  const visit = (name, id, entered, exited) => ({ name, stageId: id, enteredAt: entered, ...(exited !== undefined && { exitedAt: exited }) });
  const stuckTasks = [
    { id: "s1", status: "blocked", updatedAt: NOW - 5 * HOUR }, { id: "s2", status: "blocked", updatedAt: NOW + HOUR }, { id: "s3", status: "blocked" }, { id: "s4", status: "review", gate: { since: NOW - 30 * HOUR }, updatedAt: NOW },
    { id: "s5", status: "review", gate: { since: NOW - HOUR }, updatedAt: NOW - 40 * HOUR }, { id: "s6", status: "ready", updatedAt: NOW - 90 * HOUR }, { id: "s7", status: "working", updatedAt: NOW - 25 * HOUR },
    { id: "s8", status: "working", updatedAt: NOW - HOUR, stageHistory: [visit("Build", "st1", NOW - 26 * HOUR)] }, { id: "s9", status: "ready", updatedAt: NOW, stageHistory: [visit("Plan", "st0", NOW - 50 * HOUR, NOW - 40 * HOUR), visit("Build", "st1", NOW - 30 * HOUR)] },
    { id: "d1", status: "done", updatedAt: NOW - 2 * HOUR, stageHistory: [visit("Build", "st1", NOW - 10 * HOUR, NOW - 3 * HOUR), visit("Review", "st2", NOW - 3 * HOUR, NOW - 2 * HOUR)] }, { id: "d2", status: "done", updatedAt: NOW - 9 * 86_400_000 },
    { id: "d3", status: "done", updatedAt: NOW - 20 * 86_400_000, stageHistory: [visit("Build", "st1", NOW - 21 * 86_400_000, NOW - 20 * 86_400_000), { name: "Bad", stageId: "x", enteredAt: 10, exitedAt: 5 }] }, { id: "d4", status: "done", updatedAt: NOW - 50 * 86_400_000, stageHistory: [visit("Build", "st1", NOW - 51 * 86_400_000, NOW - 50 * 86_400_000)] },
    { id: "a1", status: "archived" }, { id: "l1", status: "later", updatedAt: 0 }, { id: "e1", kind: "epic", status: "working" }, null, { id: "n1", status: "working", updatedAt: "x" }, { id: "n2", status: "blocked", updatedAt: "x" },
  ];
  stuckTasks.forEach((task, i) => task && share("s" + i, task));
  for (const task of stuckTasks) {
    r.add("doneAt", [task]); r.add("currentVisit", [task]);
    for (const o of [{ now: NOW }, { now: NOW, stuckMs: HOUR }, { now: NOW, stuckMs: 0 }]) r.add("stuckOf", [task, o]);
  }
  r.add("stuckOf", [undefined, { now: NOW }]);
  const stages = [{ id: "st0", name: "Plan" }, { id: "st1", name: "Build" }, { id: "st2", name: "Review" }, { id: "st9", name: "Never" }];
  for (const o of [{ now: NOW }, { now: NOW, stageOrder: stages }, { now: NOW, stuckMs: HOUR, cycleWindowMs: 5 * 86_400_000, throughputWindowMs: 86_400_000, stageOrder: stages }]) r.add("factoryStats", [stuckTasks, o], [[], o], [undefined, o]);
  const rawFilters = [undefined, null, 5, "x", {}, { project: "p" }, { project: "" }, { project: "x".repeat(161) }, { project: "x".repeat(160) }, { epic: "e", assignee: "me", reviewer: "none" }, { assignee: "bot:b_pip" }, { assignee: "person:m_a" }, { assignee: "person:" }, { assignee: "bot:a b" }, { assignee: "x" }, { reviewer: "person:" + "z".repeat(120) },
    { stages: ["review", "review", "", 5, "st1"] }, { stages: Array.from({ length: 20 }, (_, i) => "s" + i) }, { stages: [] }, { stages: "x" }, { priorities: ["high", "bad", "high", "low"] }, { priorities: [] }, { stuck: true, blocked: true }, { stuck: 1, blocked: "yes" }, { project: "p", extra: 1 }];
  for (const f of rawFilters) r.add("cleanTaskFilter", [f]);
  const saved = (n) => Array.from({ length: n }, (_, i) => ({ id: "f" + i, name: " Filter  " + i + " ", filter: { stuck: true } }));
  for (const list of [undefined, null, "x", [], saved(3), saved(30), [null, 5, { id: "builtin:x", name: "n" }, { id: "a", name: "A" }, { id: "a", name: "dup" }, { id: "", name: "x" }, { id: "b", name: "  " }, { id: "c", name: 5 }, { id: "d", name: "x".repeat(60), filter: { project: "p" } }, { id: "e", name: "multi\n\tline  name" }, { id: "f", name: "ü".repeat(41) }]]) {
    r.add("cleanSavedFilters", [list]); r.add("taskFiltersField", [list]);
  }
  r.add("taskFiltersField", [saved(48)], [saved(49)], [[{ id: "a", name: "x".repeat(70000) }]], [{}], [5], [true]);
  const filterTasks = [...stuckTasks, ...tasksList].filter((x) => x !== null);
  const filters = [{}, { project: "p" }, { project: "__none" }, { epic: "e_1" }, { epic: "__none" }, { assignee: "me" }, { assignee: "none" }, { assignee: "bot:b_pip" }, { reviewer: "me" }, { reviewer: "none" }, { reviewer: "person:m_blake" }, { stages: ["review"] }, { stages: ["st1", "ready"] }, { priorities: ["high"] }, { priorities: ["normal"] }, { blocked: true }, { stuck: true }, { assignee: "me", stuck: true, priorities: ["normal", "high"] }];
  for (const filter of filters) for (const task of filterTasks.filter((_, i) => i % 5 === 0)) for (const o of [{ now: NOW }, { me: "m_avery", now: NOW, stuckMs: HOUR }]) r.add("matchesTaskFilter", [task, filter, o]);
  for (const filter of filters.slice(8, 11)) for (const task of tasksList.filter((_, i) => i % 2 === 0)) r.add("matchesTaskFilter", [task, filter, { me: "m_casey", now: NOW, reviewers: [{ kind: "person", id: "m_casey" }] }], [task, filter, { me: "owner", now: NOW, reviewers: [] }]);
  r.add("matchesTaskFilter", [undefined, {}, { now: NOW }], [{ id: "x" }, { project: "p" }, undefined].slice(0, 2).concat([{ now: NOW }]).slice(0, 3));
  r.add("inboxWaits", [filterTasks, ["owner", "m_avery", "m_blake", "m_casey", "m_drew", "m_eli"]], [filterTasks, ["owner", "m_casey"], { bots: ["b_pip"] }], [[], ["owner"]], [undefined, ["owner"]]);
  for (const reason of ["review", "approval", "bring_in", "assigned", "blocked", "other", undefined, "", null]) r.add("waitTitle", [reason]);

  // ── settings-sync ─────────────────────────────────────────────────────────────────────────
  for (const [method, args] of [["setModel", ["avatar"]], ["setModel", ["computerUse", "x"]], ["setModel", ["chat"]], ["avatars.generate", [{ refine: 1 }]], ["avatars.generate", [{}]], ["avatars.generate", [null]], ["avatars.generate", []], ["models", [{ computerUse: true }]], ["models", [{ computerUse: 1 }]], ["models", []],
    ["setPreferences", [{ realtimeComputerUse: false }]], ["setPreferences", [{ computerUse: {} }]], ["setPreferences", [{ other: 1 }]], ["setPreferences", [null]], ["setPreferences", [[]]], ["setPreferences", ["x"]], ["setPreferences", []], ["send", []]]) {
    r.add("requiresAvatarCapability", [method, args]); r.add("requiresComputerUseModelCapability", [method, args]); r.add("isComputerUseSettingsCall", [method, args]);
  }
  r.add("defaultChatDisplay", []);
  const keys = ["steps", "thinking", "completionPosition", "botTap", "busyDelivery", "usageLineShows", "work", "updates", "showThinking", "tools", "foldFinishedSteps", "richCards", "markdown", "highlight", "wrapCode", "timestamps", "realtimeReactions", "usageLine"];
  for (const key of keys) for (const value of displayValues(key)) { r.add("chatDisplayField", [{ [key]: value }], [{ [key]: value }, { steps: "open", thinking: "open", work: "full" }]); r.add("cleanChatDisplay", [{ [key]: value }]); }
  r.add("chatDisplayField", [undefined], [null], ["x"], [[]], [5], [{ unknownKey: 1 }], [{ steps: undefined }], [{}, null], [{}, []], [{}, { steps: "failed", extra: 1 }], [{ work: "off" }, { thinking: "open" }], [{ work: "lines", showThinking: true }], [{ work: "full", showThinking: true }], [{ showThinking: true }, { thinking: "hidden" }], [{ showThinking: true }, { thinking: "open", work: "off" }], [{ showThinking: false }, { thinking: "open" }],
    [{ tools: false }, { steps: "open", work: "full" }], [{ tools: true }, { steps: "folded", work: "full" }], [{ tools: true }, { steps: "folded" }], [{ steps: "open" }, { work: "off", steps: "folded", thinking: "hidden", showThinking: false }], [{ thinking: "open" }, { work: "full", showThinking: true }], [{ thinking: "hidden" }, { work: "lines", showThinking: true }], [{ steps: "folded", thinking: "hidden" }, { work: "off" }], [{ steps: "failed" }, { work: "bogus" }], [{ work: "bogus" }], [{ work: "off", tools: true }],
    [{ steps: "open", thinking: "open" }, { work: "full" }], [{ thinking: "folded" }, { showThinking: true, thinking: "hidden" }], [{ updates: false, markdown: false }], [{ usageLine: true, usageLineShows: "tokens" }]);
  r.add("cleanChatDisplay", [undefined], [null], ["x"], [[]], [{}], [{ steps: "show", thinking: "hide", work: "lines", extra: 1 }], [{ steps: "nope" }], [{ completionPosition: "latest", botTap: "new", busyDelivery: "queue", usageLineShows: "tokens", updates: false, showThinking: true, tools: false, foldFinishedSteps: false, richCards: false, markdown: false, highlight: false, wrapCode: true, timestamps: true, usageLine: true, realtimeReactions: false }]);
  const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  for (const list of [undefined, null, [], ["a", "b", "a"], many(400, (i) => "b" + i), many(401, (i) => "b" + i), ["x".repeat(350)], ["x".repeat(351)], [""], [5], ["a\u0001"], ["a\u007f"], "x", {}, ["srv::b1", "b2"]]) { r.add("carouselOrderField", [list]); r.add("cleanCarouselOrder", [list]); }
  for (const list of [undefined, null, [], ["all", "unread", "all"], many(120, (i) => "section:" + i), many(121, (i) => "section:" + i), ["x".repeat(400)], ["x".repeat(401)], [""], [5], ["a\n"], "x"]) { r.add("chatChipOrderField", [list]); r.add("cleanChatChipOrder", [list]); }
  const view = (patch) => ({ id: "v1", name: "View", tab: "models", harness: "pi", range: { days: 7 }, ...patch });
  for (const list of [undefined, null, [], [view()], [view(), view({ id: "v2" })], [view(), view()], [view({ id: "" })], [view({ id: "a b" })], [view({ id: "x".repeat(65) })], [view({ name: "" })], [view({ name: "  \u0001  " })], [view({ name: "n".repeat(70) })], [view({ tab: "zzz" })], [view({ harness: "Bad Harness" })], [view({ harness: "ok-1" })], [view({ harness: 5 })],
    [view({ range: { days: 1 } })], [view({ range: { days: 2 } })], [view({ range: { last: 299999 } })], [view({ range: { last: 300000 } })], [view({ range: { last: 90 * 86400000 } })], [view({ range: { last: 90 * 86400000 + 1 } })], [view({ range: { last: 1234567.6 } })], [view({ range: { from: 1000.7, to: 5000.2 } })], [view({ range: { from: 5000, to: 5000 } })], [view({ range: { from: 0, to: 90 * 86400000 + 3600000 } })], [view({ range: { from: 0, to: 90 * 86400000 + 3600001 } })], [view({ range: null })], [view({ range: undefined })], [null], [5], [[]], "x", many(30, (i) => view({ id: "v" + i })), many(31, (i) => view({ id: "v" + i }))]) r.add("usageViewsField", [list]);
  for (const [server, bot] of [["srv", "b1"], [undefined, "b1"], ["", "b1"], ["srv", ""], ["srv", undefined], [null, null]]) r.add("canonicalBotRef", [server, bot]);
  const items = [{ id: "a", ref: "s::a" }, { id: "b" }, { id: "c", ref: "s::c" }, { id: "d" }];
  for (const saved of [undefined, null, [], ["c", "a"], ["s::c", "b", "a", "a"], ["zzz"], "x"]) for (const keepFirst of [false, true]) r.add("applyCanonicalCarouselOrder", [items, saved, keepFirst], [items.slice(0, 1), saved, keepFirst], [[], saved, keepFirst]);
  const sidebars = [undefined, null, {}, { order: "x" }, { order: [] }, { order: ["Chats", "Work", "Spaces", "Market", "Projects", "Bogus", "Chats"], hidden: ["Work"] }, { order: ["Home", "Today", "Chats", "Work", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Market", "Activity", "Usage"], hidden: ["Today", "Projects"] }, { order: ["Market", "Spaces", "Work", "Chats"], hidden: "x" }];
  for (const s of sidebars) for (const current of [undefined, {}, { allOrder: ["models", "chats", "tools", "work", "settings"] }, { allOrder: "x" }]) r.add("sidebarToMobileMenu", [s, current]);
  const mobiles = [undefined, null, {}, { bar: ["chats", "work"], allOrder: ["chats", "work", "models", "spaces"] }, { bar: ["chats", "bogus", "market", "spaces"], allOrder: ["tasks", "chats"] }, { bar: "x", allOrder: 5 }, { bar: [], allOrder: [] }, { bar: ["spaces"], allOrder: ["usage", "wiki", "tools"] }];
  for (const m of mobiles) for (const current of [undefined, {}, { order: ["Home", "Chats", "Work"], hidden: ["Work"] }, { order: "x", hidden: "y" }, { order: ["Today", "Chats", "Gadgets"], hidden: ["Gadgets", "Spaces"] }, null]) r.add("mobileMenuToSidebar", [m, current]);
  for (const size of ["small", "default", "large", "larger", "huge", undefined, null, 5]) r.add("desktopTextSizeToMobile", [size]);
  for (const size of [10, 15, 15.5, 16, 17, 17.5, 18, 18.1, 30, "x", undefined, null, NaN]) r.add("mobileTextSizeToDesktop", [size]);
  const appearances = [undefined, null, 5, "x", {}, { theme: "dark" }, { theme: "bogus" }, { colorTheme: "ocean" }, { colorTheme: "botkins" }, { colorTheme: "botkins", themePicked: true }, { colorTheme: "ocean", darkColorTheme: "night" }, { colorTheme: "ocean", darkColorTheme: "" }, { backdrop: "mesh" }, { backdrop: "wall" }, { thinkingStyle: "orbit" }, { thinkingStyle: "zzz" }, { thinkingStyle: null }, { font: "mono" }, { font: "botkins" }, { font: "botkins", fontPicked: true }, { textSize: "large" }, { textSize: "default" }, { textSize: "toString" }, { textSize: "__proto__" }, { textSize: "valueOf" }, { agentMessages: "canvas" }, { agentMessages: "x" }, { agentBubble: "theme" }, { agentBubble: "#AABBCC" }, { agentBubble: "#abc" }, { agentBubble: 5 }, { theme: "light", colorTheme: "sun", darkColorTheme: "moon", backdrop: "grid", thinkingStyle: "current", font: "serif", textSize: "larger", agentMessages: "bubbles", agentBubble: "#00FF00" }];
  for (const a of appearances) r.add("hostAppearanceToMobilePrefs", [a]);
  for (const a of appearances) r.add("mobilePrefsToHostAppearance", [a, {}]);
  for (const [patch, current] of [[{ mode: "dark" }, undefined], [{ lightTheme: "a" }, { darkTheme: "b" }], [{ lightTheme: "a" }, { darkTheme: "a" }], [{ darkTheme: "b" }, { lightTheme: "a" }], [{ darkTheme: "b" }, {}], [{ lightTheme: "a", darkTheme: "a" }, {}], [{ lightTheme: "", darkTheme: "b" }, {}], [{ lightTheme: 5, darkTheme: "b" }, {}], [{ backdrop: "x" }, null], [{ thinkingStyle: "orbit" }, {}], [{ thinkingStyle: "bad" }, {}], [{ font: "f", textSize: 16, agentMessages: "canvas", agentBubbleColor: "theme" }, {}], [{ textSize: "x" }, {}], [{ unknown: 1 }, {}]]) r.add("mobilePrefsToHostAppearance", [patch, current]);
  const face = "face-" + "a".repeat(64);
  for (const value of [face, "face-" + "A".repeat(64), "face-" + "a".repeat(63), "face-" + "g".repeat(64), "x", undefined, null, 5, face + "x"]) r.add("isFaceId", [value]);
  const bots = (heads) => heads.map((head, i) => ({ id: "b" + i, look: { head } }));
  const face2 = "face-" + "b".repeat(64);
  for (const [b, installed] of [[bots([face, face2, face, "plain"]), []], [bots([face, face2]), [face]], [bots([face, face2]), [face, face2]], [[], []], [undefined, []], [bots([face]), undefined], [bots([face]), "x"], [[null, {}, { look: null }, { look: { head: face } }], []]]) r.add("missingDownloadedFaceIds", [b, installed]);
  return r.cases;
}
