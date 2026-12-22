// Writes tests/golden/*.json from the real JavaScript modules, for tests/golden.rs to replay.
// Run from the repository root:  /opt/homebrew/opt/node@24/bin/node rust/crates/bk-fleet/tests/generate.mjs
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desk = join(here, "../../../../desktop/desktop");
const U = await import(join(desk, "unified-hosts.mjs"));
const O = await import(join(desk, "owner-calls.mjs"));
const out = join(here, "golden");
mkdirSync(out, { recursive: true });

const plain = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
const run = (fn) => { try { return { ok: plain(fn()) }; } catch (error) { return { error: String(error.message) }; } };
const write = (name, value) => writeFileSync(join(out, name + ".json"), JSON.stringify(value));
const src = readFileSync(join(desk, "unified-hosts.mjs"), "utf8");

// ---- the name tables, read out of the source itself ----
function setNames(name) {
  const i = src.indexOf("const " + name + " = new Set([");
  const body = src.slice(i, src.indexOf("]);", i)).replace(/\/\/[^\n]*/g, "");
  return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}
const rescopeText = src.slice(src.indexOf("export function rescopeResult"), src.indexOf("// Host-level calls that don't carry"));
const rescopeNames = [...new Set([...rescopeText.matchAll(/"([A-Za-z.]+)"/g)].map((m) => m[1]))];
const returnsScoped = setNames("RETURNS_SCOPED_ID");
const people = setNames("PEOPLE_GRAPH_CALLS");
const hostScoped = setNames("HOST_SCOPED_CALLS");
const firstOnly = setNames("FIRST_ID_ONLY_ROUTED_METHODS");
let settingsOnly = src.slice(src.indexOf("const SETTINGS_ONLY = new Set(["));
settingsOnly = settingsOnly.slice(0, settingsOnly.indexOf("]);")).replace(/\/\/[^\n]*/g, "").replace(/\.\.\.OWNER_CALLS\.filter[\s\S]*?\}\),/, "");
const settingsOnlyNames = [...settingsOnly.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

const tables = {
  returnsScoped, people, hostScoped, firstOnly, settingsOnly: settingsOnlyNames,
  ownerCalls: O.OWNER_CALLS, sharedCalls: O.SHARED_CALLS,
  routes: [...O.OWNER_CALLS, ...O.SHARED_CALLS, "nope", "toString", "constructor"].map((name) => [name, plain(O.ownerRoute(name))]),
  dialogCalls: O.DIALOG_CALLS, liveCalls: O.LIVE_CALLS, localOnly: O.LOCAL_ONLY, ownerOnly: O.OWNER_ONLY, updateHost: ["Mac mini", "", "Ünï"].map((n) => [n, O.updateHost(n)]),
  prefixes: [U.LOCAL_HOST_ID, U.SCOPED_PREFIX, U.MERGED_BUILTIN_PREFIX, U.LEARNING_POLICY_METHODS],
};
write("tables", tables);

// ---- ids ----
const ids = ["", "x", "rh~", "rh~a~b", "rh~a~", "rh~~b", "rh~a%7Eb~c", "rh~a%ZZ~c", "rh~mac%20mini~chat~1", "rh~h2~rh~h3~x", "rh~é~x", "rh~a~é", "rh~%C3%A9~z", "rh~%FF~z", "local", "rh~a~b~c", "rh~a b~c", "unified~builtin~today", "unified~builtin~x", "unified~builtin~"];
const hostsFor = ["local", "", "h2", "mac mini", "a~b", "é", "a/b?c&d", "rh~x"];
const rawsFor = ["", "c1", "rh~z~c1", "a~b", "ünï", "x y"];
const idCases = {
  ids: ids.map((id) => ({ id, parsed: plain(U.parseScopedId(id)), unscoped: U.unscopeId(id), host: U.hostOfId(id), scoped: U.isScopedId(id), merged: U.parseMergedBuiltinSpaceId(id), isMerged: U.isMergedBuiltinSpaceId(id) })),
  scope: hostsFor.flatMap((host) => rawsFor.map((raw) => ({ host, raw, out: U.scopeId(host, raw), back: plain(U.parseScopedId(U.scopeId(host, raw))) }))),
  merged: ["today", "feed", "x", ""].map((b) => [b, U.mergedBuiltinSpaceId(b)]),
  mergeable: [{ mine: true, builtin: "today" }, { mine: true, builtin: "feed" }, { mine: false, builtin: "today" }, { mine: true, builtin: "custom" }, { builtin: "ideas" }, { mine: true, builtin: "goals", id: "x" }, null, {}, { mine: "true", builtin: "today" }].map((space) => ({ space, out: U.isMergeableBuiltinSpace(space) })),
};
const remotesRows = [{ host: { id: "h2" }, snapshot: { settings: { s: 1 }, team: { t: 1 }, adminMode: true, mcpServers: [1], plugins: [], skills: [], providers: [{ p: 1 }], remotePhones: [], macTools: { m: 1 }, hooks: { h: 1 }, proactive: { enabled: true, chatMode: "main", bots: { x: 1 } }, extra: 5 } },
  { host: { id: "h3" }, snapshot: { settings: null, proactive: { enabled: false }, hooks: 0 } }, { host: { id: "h4" }, snapshot: {} }, { host: {}, snapshot: {} }];
idCases.active = ["h2", "h3", "local", "", "zzz", null, undefined, 5].map((chosen) => ({ chosen: plain(chosen), out: U.activeSettingsHostId(chosen, remotesRows) }));
idCases.view = ["h2", "h3", "h4", "zz"].map((chosen) => ({ chosen, out: plain(U.settingsViewFor(chosen, remotesRows)) }));
const settingsObj = { notifications: { quietHours: { on: true } }, theme: { dark: false }, model: "m", x: { y: 1 } };
const guards = [
  [{ host: "h2" }, "h2", settingsObj, false], [{ host: "h2" }, "h3", settingsObj, false],
  [{ host: "h2", area: "quietHours", key: "on", after: true }, "h2", settingsObj, false], [{ host: "h2", area: "quietHours", key: "on", after: false }, "h2", settingsObj, false],
  [{ host: "h2", area: "quietHours", key: "on", after: true }, "h2", settingsObj, true],
  [{ host: "h2", area: "general", key: "model", after: "m" }, "h2", settingsObj, false], [{ host: "h2", area: "general", key: "model", after: "q" }, "h2", settingsObj, false],
  [{ host: "h2", area: "theme", key: "dark", after: false }, "h2", settingsObj, false], [{ host: "h2", area: "theme", key: "nope", after: undefined }, "h2", settingsObj, false],
  [{ host: "h2", area: "nothing", key: "k", after: 1 }, "h2", settingsObj, false], [{ host: "h2", area: "x", key: "y", after: { z: 1 } }, "h2", settingsObj, false],
  [{ host: "h2", area: "general", key: "model" }, "h2", settingsObj, false], [{ host: "h2", area: "quietHours", key: "on", after: true }, "h2", null, false],
];
idCases.settingsTarget = guards.map(([guard, host, settings, member]) => ({ guard: plain(guard), host, settings: plain(settings), member, out: run(() => U.checkSettingsTarget(guard, host, settings, member)) }));
const learn = [
  [[{ x: 1 }, "h2"], "h2", false], [[{ x: 1 }, "local"], "h2", false], [[{ x: 1 }], "h2", false], [[{ x: 1 }, "h2", 3], "h2", false],
  [[{ agent: { botId: "rh~h3~b" }, enabled: true }, "h3"], "h2", true], [[{ agent: { botId: "rh~h3~b" }, enabled: true }, "h2"], "h2", true],
  [[{ agent: { botId: "rh~h3~b" }, learn: true }, "h3"], "h2", true], [[{ agent: { botId: "rh~h3~b" }, showUpdates: null }, "h3"], "h2", true],
  [[{ agent: { botId: "b" }, enabled: true }, "local"], "h2", true], [[{ agent: { botId: "rh~h3~b" } }, "h3"], "h2", false], [[{ agent: {} }, "local"], "h2", true],
];
idCases.learning = learn.map(([args, target, unified]) => { const copy = structuredClone(args); const res = run(() => U.checkLearningTarget(copy, target, unified)); return { args: plain(args), target, unified, out: res, left: copy }; });
write("ids", idCases);

// ---- owner calls ----
const bytes = new Uint8Array([1, 2, 3, 250]);
const argCases = [
  ["unlockPasswordManager", ["pm", "secret"]], ["unlockPasswordManager", ["pm", 5]], ["unlockPasswordManager", []], ["passwordManagers", [true]], ["passwordManagers", ["yes"]], ["passwordManagers", []],
  ["nodeSetup", [{ a: 1 }]], ["nodeSetup", ["Box"]], ["nodeSetup", [""]], ["nodeSetup", []], ["nodeSetup", [null]], ["nodeSetup", [[1]]], ["nodeSetup", [5]],
  ["removePhone", ["p1"]], ["removePhone", []], ["removePhone", [null]], ["removePhone", [12]], ["renamePhone", ["p", "n"]], ["renamePhone", ["p"]], ["setPhonePerson", [1, null]], ["setPhonePerson", [{}, true]],
  ["consumeProviderResetCredit", [{ hostId: "h2", refresh: true }]], ["consumeProviderResetCredit", [[1]]], ["consumeProviderResetCredit", []], ["consumeProviderResetCredit", [null]],
  ["team", [1, 2]], ["setVoice", [{ a: 1 }]], ["somethingElse", [1, "a", null]],
];
const ownerCases = { args: argCases.map(([name, args]) => ({ name, args, out: run(() => O.ownerArgs(name, args)) })) };
ownerCases.transcribe = [[bytes, "wav", "en"], [bytes, "wav", ""], [bytes, null, "fr"], [bytes], [bytes, null, 5], [new Uint8Array(), "wav"], [null, "wav"], [[1, 2], "wav"]].map((args) => ({ args: args.map((a) => (a instanceof Uint8Array ? [...a] : a)), bytes: args[0] instanceof Uint8Array ? [...args[0]] : null, out: run(() => O.ownerArgs("transcribe", args)) }));
const answers = [];
for (const name of ["startPhonePairing", "configureGadget", "gadgetWifi", "restartGadget", "renamePhoneLinkComputer", "cancelPhonePairing", "removePhone", "renamePhone", "setPhonePerson", "setVoice", "setVoiceKey", "team", "other"]) {
  const calls = [];
  const result = await O.ownerAnswer(name, { answer: 1 }, async (n, a) => { calls.push([n, a]); return { again: n }; });
  answers.push({ name, calls, out: plain(result) });
}
for (const answer of [{ audio: Buffer.from([9, 8, 7, 6, 5]).toString("base64"), format: "mp3", source: "s" }, { audio: "AQID", format: undefined }, {}, null, { audio: 12, source: null }, { audio: "a-_b+/c=zz" }, { audio: "!!AQ ID!!" }]) {
  const r = await O.ownerAnswer("previewLocalVoiceModel", answer, async () => null);
  answers.push({ name: "previewLocalVoiceModel", answer: plain(answer), out: { audio: [...r.audio], format: plain(r.format), source: plain(r.source) } });
}
ownerCases.answers = answers;
write("owner", ownerCases);
console.log("tables, ids, owner written");
await import("./generate-state.mjs");
await import("./generate-view.mjs");
await import("./generate-live.mjs");
