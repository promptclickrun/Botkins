import { mod, record, save } from "../lib.mjs";

const BOTS = [{ id: "b1" }, { id: "b2", createdBy: "m1" }, { id: "b3", createdBy: "owner" }];
const rec = (extra = {}) => ({ v: 1, revision: 5, epoch: 2, consent: { state: "unset" }, showUpdates: false, optedOut: [], fields: {}, floor: 0, requests: [], receipts: [], ...extra });
const RECORDS = [
  rec(), rec({ consent: { state: "yes", source: "setup" }, fields: { consent: 3 } }), rec({ consent: { state: "no" }, optedOut: ["b1"], fields: { consent: 2, "agent:b1": 4 } }),
  rec({ consent: { state: "legacy", legacyOn: true } }), rec({ consent: { state: "legacy", legacyOn: false } }), rec({ showUpdates: true, fields: { showUpdates: 5 }, floor: 1 }),
  rec({ requests: [{ id: "req-1", hash: '{"learn":true}', revision: 4 }] }), rec({ consent: { state: "skipped" } }), rec({ optedOut: ["b3"], fields: { "agent:b3": 2 } }),
];
const CHANGES = [
  { requestId: "r1", expectedRevision: 5, learn: true }, { requestId: "r1", expectedRevision: 5, learn: false }, { requestId: "r2", expectedRevision: 5, setup: "yes", botId: "b1" }, { requestId: "r2", expectedRevision: 5, setup: "skipped" },
  { requestId: "r2", expectedRevision: 5, setup: "skip" }, { requestId: "r3", expectedRevision: 1, showUpdates: true }, { requestId: "r3", expectedRevision: 5, showUpdates: false }, { requestId: "r4", expectedRevision: 5, agent: { botId: "b1", on: false } },
  { requestId: "r4", expectedRevision: 5, agent: { botId: "b3", on: true } }, { requestId: "r4", expectedRevision: 5, agent: { botId: "b2", on: false } }, { requestId: "r4", expectedRevision: 5, agent: { botId: "zz", on: false } },
  { requestId: "req-1", expectedRevision: 5, learn: true }, { requestId: "req-1", expectedRevision: 5, learn: false }, { requestId: "r5", expectedRevision: 9, learn: true }, { requestId: "r5", expectedRevision: 0, learn: true },
  { requestId: "r6", expectedRevision: 5, setup: "yes", botId: "b2" }, { requestId: "r6", expectedRevision: 5, setup: "maybe" }, { requestId: "r6", expectedRevision: 5 }, { requestId: "r6", expectedRevision: 5, learn: true, showUpdates: true },
  { requestId: "r6", expectedRevision: 5, setup: "no", learn: true }, { requestId: "r7", expectedRevision: -1, learn: true }, { requestId: "r7", expectedRevision: 1.5, learn: true }, { requestId: "has space", expectedRevision: 5, learn: true },
  { requestId: "", expectedRevision: 5, learn: true }, { requestId: "x".repeat(201), expectedRevision: 5, learn: true }, { requestId: "ok", expectedRevision: 5, learn: "yes" }, { requestId: "ok", expectedRevision: 5, agent: { botId: "b1" } },
  { requestId: "ok", expectedRevision: 5, agent: { botId: "b1", on: true, extra: 1 } }, { requestId: "ok", expectedRevision: 5, botId: "b1", learn: true }, { requestId: "ok", expectedRevision: 5, unknown: 1 }, null, [], "x", {},
  { requestId: "ok", expectedRevision: 5, setup: "yes", botId: "bad id" }, { requestId: "ünï", expectedRevision: 5, learn: true }, { requestId: "tab\there", expectedRevision: 5, learn: true },
];
const RAW = [
  rec(), null, [], "x", { v: 2 }, { v: 1 }, rec({ consent: { state: "legacy" } }), rec({ consent: { state: "bogus" } }), rec({ revision: -1 }), rec({ epoch: 1.5 }), rec({ showUpdates: "no" }), rec({ optedOut: ["b2", "b1", "b1"] }),
  rec({ optedOut: ["bad id"] }), rec({ requests: [{ id: "a", hash: "h", revision: 1 }, { id: 1 }] }), rec({ receipts: [{ id: "a" }, 5] }), { ...rec(), fields: undefined, floor: undefined }, rec({ fields: { consent: 1, "agent:b1": 2 } }), rec({ fields: { nope: 1 } }),
  rec({ fields: { consent: -1 } }), rec({ fields: [] }), rec({ floor: 9 }), rec({ floor: -1 }), rec({ createdAt: "2024-01-01T00:00:00.000Z" }), rec({ createdAt: 5 }), rec({ requests: Array.from({ length: 205 }, (_, i) => ({ id: "r" + i, hash: "h", revision: 1 })) }),
  rec({ receipts: Array.from({ length: 505 }, (_, i) => ({ id: "x" + i })) }), { ...rec(), v: 99 }, { ...rec(), v: "1" },
];
const RECEIPTS = [
  { id: "a", at: "t", kind: "learn", from: "no", to: "yes" }, { id: "a", at: "t", kind: "agent", on: false, botId: "b1", revision: 3 }, { id: "a", at: "t", kind: "quiet-update", update: "idea", count: 0, changeIds: ["c1"], source: "x" },
  { id: "a", at: "t", kind: "x", changeIds: [], count: 2, internal: 1 }, { id: "a", kind: "learn", botId: "", revision: 0 }, {},
];

export default async function () {
  const rules = await mod("link/learning-rules.mjs");
  const policy = await mod("learning-policy.mjs");
  const list = [];
  for (const r of [...RECORDS, ...RAW, null, {}]) {
    record(list, "hostAllows", [r], () => rules.hostAllows(r));
    for (const field of ["consent", "showUpdates", "agent:b1", "other"]) record(list, "lastChange", [r ?? {}, field], () => rules.lastChange(r ?? {}, field));
  }
  for (const bot of [...BOTS, null, {}, { createdBy: null }, { createdBy: "owner" }]) record(list, "ownerBot", [bot], () => rules.ownerBot(bot));
  for (const value of [null, 1, "x", [1, { b: 1, a: [2, { z: 0, y: undefined }] }], { b: 1, a: { d: 1, c: 2 } }, { "é": 1, "a": 2, "😀": 3 }, true, [], {}]) record(list, "canonical", [value], () => rules.canonical(value));
  for (const change of CHANGES) record(list, "validateChange", [change], () => { rules.validateChange(change); return true; });
  for (const raw of [undefined, null, [], "x", {}, { consent: 1 }, { "agent:b1": 2 }, { "agent:bad id": 2 }, { consent: -1 }, { showUpdates: 1.5 }, { other: 1 }]) {
    record(list, "normalizeFields", [raw === undefined ? "__absent" : raw], () => rules.normalizeFields(raw));
  }
  for (const r of RECORDS) for (const change of CHANGES) {
    record(list, "decide", [r, change], () => rules.decide(r, change, BOTS));
  }
  for (const raw of RAW) {
    record(list, "normalizeRecord", [raw], () => policy.normalizeRecord(raw));
    record(list, "recoveryReason", [raw], () => policy.recoveryReason(raw));
  }
  for (const receipt of RECEIPTS) record(list, "publicReceipt", [receipt], () => policy.publicReceipt(receipt));
  for (const reason of ["unsupported", "unreadable", "malformed", "x"]) record(list, "recoveryMessage", [reason], () => policy.recoveryMessage(reason));
  save("rules", list, { decide: 60, normalizeRecord: 28, recoveryReason: 10, hostAllows: 14, lastChange: 14 });
}
