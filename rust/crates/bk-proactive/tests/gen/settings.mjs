import { mod, record, save } from "../lib.mjs";

const BOTS = [
  {}, { enabled: true }, { enabled: true, setUp: true, every: 15, sweepHours: 0, maxPerDay: 20 }, { every: "30" }, { every: 45 }, { sweepHours: 4 }, { maxPerDay: 5 },
  { deliver: "email" }, { deliver: "feed" }, { watch: ["runs", "runs", "tasks"] }, { watch: ["files"] }, { watch: "runs" }, { watch: [] },
  { instructions: "  keep it short  " }, { instructions: "x".repeat(2001) }, { instructions: "x".repeat(2000) }, { instructions: 5 }, { instructions: "😀".repeat(1000) },
  { enabled: "yes" }, { setUp: 1 }, { pausedBy: "owner" }, { pausedBy: "member" }, { enabled: false, pausedBy: "owner" }, { enabled: true, pausedBy: "owner" },
  { activeHours: { enabled: true, from: "09:00", to: "17:00" } }, { activeHours: { enabled: true, from: "09:00", to: "09:00" } }, { activeHours: { enabled: "x", from: "09:00", to: "17:00" } },
  { activeHours: { enabled: true, from: "09:00", to: "17:00", days: [1, 1, 3] } }, { activeHours: { enabled: true, from: "09:00", to: "17:00", days: [] } }, { activeHours: 3 },
  { people: { owner: { on: true } } }, { people: { owner: { on: true, notify: false }, m1: { on: false } } }, { people: { owner: null } }, { people: { "": { on: true } } },
  { people: { x: { on: "yes" } } }, { people: { x: { color: "red" } } }, { people: { x: 3 } }, { people: [] }, { people: "owner" },
  { unknown: 1 }, { enabled: true, setUp: true, people: { owner: { on: true, notify: true } }, watch: ["context"] },
];
const CURRENTS = [undefined, { every: 60, people: { owner: { on: true, notify: false }, m1: { on: true } } }, { enabled: true, setUp: true, pausedBy: "owner", people: { a: 5, b: { on: 1 } } }, { enabled: false, pausedBy: "owner" }];
const many = {};
for (let i = 0; i < 62; i++) many["p" + i] = { on: true };

export default async function () {
  const settings = await mod("proactive-settings.mjs");
  const list = [];
  for (const value of [undefined, null, 3, "x", [], {}, { enabled: true }, { enabled: false }, { enabled: "on" }, { bots: {} }, { enabled: null }])
    for (const current of [undefined, { enabled: false, bots: { a: { enabled: true } } }, { enabled: "x", bots: [] }, {}]) {
      record(list, "proactiveField", [value, current ?? null], () => settings.proactiveField(value, current === null ? undefined : current));
    }
  for (const value of BOTS) for (const current of CURRENTS) {
    record(list, "botProactiveField", [value, current ?? null], () => settings.botProactiveField(value, current));
  }
  for (const value of [undefined, null, [], 3, ...BOTS.filter((b) => b.people).map((b) => b.people), many, { a: { on: true, notify: false }, b: null }, { ["x".repeat(201)]: { on: true } }]) {
    for (const current of [undefined, null, {}, { a: { on: true }, b: { on: false, notify: false }, c: 5 }]) {
      record(list, "peopleField", [value ?? null, current ?? null], () => settings.peopleField(value ?? undefined, current ?? undefined));
    }
  }
  const shapes = [
    [undefined, undefined], [null, null], [{}, {}], [{ enabled: false }, {}], [{ enabled: true, bots: { a: { enabled: true, every: 15 } } }, { shape: 4, bots: { a: { people: { owner: { chatId: "c1", seen: { k: 1 } } } } }, reminders: { owner: { sent: { x: 1 } } }, snoozed: { owner: { k: 5 } } }],
    [{ enabled: true, bots: { a: { enabled: false, every: 7, watch: ["bad"], people: { owner: { on: true } } }, b: 4 } }, { shape: 3, bots: { a: { people: { owner: { snoozed: { k1: 100, k2: "x" }, seen: {} }, m1: { snoozed: { k1: 300 } } } }, b: 5 }, newChatPeople: ["owner", "owner", 4, "m1"] }],
    [{ enabled: true, botId: "bot1", every: 60, sweepHours: 6, person: "owner" }, { chatId: "c1", seen: { a: 1 }, log: [] }],
    [{ enabled: false, botId: "bot1", every: 60 }, { chatId: "c1" }], [{ enabled: true, botId: "" }, { chatId: "c1" }],
    [{ enabled: true, bots: { a: { enabled: true, every: 15, person: "m1", sweepHours: 2 }, b: { enabled: false, person: "" }, c: { enabled: true, person: "p".repeat(300) } } }, { bots: { a: { chatId: "c9", seen: {} }, b: { chatId: "c2" }, c: null } }],
    [{ enabled: true, bots: { a: { enabled: true, setUp: true, people: { owner: { on: true } } } } }, { shape: 4, bots: { a: { people: { owner: { x: 1 } }, recommendations: { owner: [1] } } } }],
    [{ bots: { a: { enabled: true, watch: ["runs"], instructions: "  hi " } } }, { shape: 3, bots: { a: { people: { owner: {} } } } }],
  ];
  for (const [saved, state] of shapes) record(list, "migrateProactive", [saved ?? null, state ?? null], () => settings.migrateProactive(saved, state));
  save("settings", list, 30);
}
