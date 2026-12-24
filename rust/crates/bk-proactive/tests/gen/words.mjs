import { mod, record, save } from "../lib.mjs";

const TEAM = {
  people: [{ id: "owner", name: "Casey" }],
  members: [{ id: "m1", name: "Pat", groupId: "g1" }, { id: "m2", name: "Lee", groupId: "g2" }, { id: "m3", name: "No Role", groupId: "g9" }],
  groups: [{ id: "g1", roleId: "r1" }, { id: "g2", roleId: "r2" }],
  roles: [{ id: "r1", bots: "all", perms: { agents: ["view", "manage", "chat"], today: ["view"] } }, { id: "r2", bots: ["b2"], perms: { agents: ["view"] } }],
};
const ENTRIES = [undefined, null, {}, { setUp: true, enabled: true, people: { owner: { on: true, notify: false }, m1: { on: false } }, watch: ["runs", "tasks"], instructions: "rules", sweepHours: 6, every: 60, maxPerDay: 10 },
  { setUp: true, enabled: false, pausedBy: "owner", people: { m2: { on: true } }, sweepHours: "x", every: NaN }, { setUp: false, enabled: true }, { setUp: true, enabled: true, people: [], watch: "all" }];
const VIEWERS = [{ id: "owner", manages: true }, { id: "m1", name: "Pat", manages: true }, { id: "m2", manages: false }, { id: "m3" }];

export default async function () {
  const words = await mod("link/proactive-words.mjs");
  const list = [];
  for (const step of [...words.WIZARD_STEPS, "other"]) {
    record(list, "WIZARD.title", [step, "Robo"], () => words.WIZARD.title[step]?.("Robo") ?? null);
    record(list, "WIZARD.note", [step], () => words.WIZARD.note[step] ?? null);
  }
  for (const key of ["signals", "sweep", "check", "context", "review", "none"]) record(list, "TRACE_REASON", [key], () => words.TRACE_REASON[key] ?? null);
  for (const key of ["alerted", "silent", "silenced", "held", "deferred", "failed", "none"]) record(list, "TRACE_OUTCOME", [key], () => words.TRACE_OUTCOME[key] ?? null);
  for (const key of Object.keys(words.TRACE_FILTER_REASON).concat(["none"])) record(list, "TRACE_FILTER_REASON", [key], () => words.TRACE_FILTER_REASON[key] ?? null);
  record(list, "constants", [], () => ({ WIZARD: { ...words.WIZARD, title: undefined, note: undefined }, ALERT: words.ALERT, PREFERENCES_TITLE: words.PREFERENCES_TITLE, PREFERENCES_HELP: words.PREFERENCES_HELP }));
  for (const viewer of VIEWERS) for (const bot of ["b1", "b2"]) for (const ownerName of ["", "Casey Owner"]) {
    record(list, "wizardPeople", [TEAM, bot, viewer, ownerName], () => words.wizardPeople(TEAM, bot, viewer, ownerName));
    record(list, "wizardPeople", [null, bot, viewer, ownerName], () => words.wizardPeople(undefined, bot, viewer, ownerName));
  }
  for (const entry of ENTRIES) for (const viewer of VIEWERS) {
    const people = words.wizardPeople(TEAM, "b1", viewer, "");
    record(list, "wizardStart", [entry ?? null, viewer, people], () => words.wizardStart(entry, viewer, people));
    const draft = words.wizardStart(entry, viewer, people);
    record(list, "wizardReady", [draft], () => words.wizardReady(draft));
    for (const edit of [{}, { instructions: "  more  " }, { people: { owner: { on: false }, m1: { on: true, notify: false } } }]) {
      const changed = { ...draft, ...edit };
      record(list, "wizardPatch", [changed, entry ?? null, viewer], () => words.wizardPatch(changed, entry, viewer));
    }
  }
  for (const part of [undefined, { enabled: true }, { enabled: false }]) for (const entry of ENTRIES) for (const id of ["owner", "m1", "zz"]) {
    record(list, "proactiveStanding", [part ?? null, entry ?? null, id], () => words.proactiveStanding(part, entry, id));
  }
  for (const person of [{ on: false }, { on: true }, { on: true, notify: false }, { on: true, notify: true }, {}]) record(list, "personLine", [person], () => words.personLine(person));
  save("words", list, 30);
}
