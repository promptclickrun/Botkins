// Writes tests/golden/*.json: what the JavaScript this crate follows answers for many inputs.
// `cargo test` replays each input in Rust and compares. Run with
//   node tests/generate.mjs
// from this crate's folder (Node 20 or later; it needs nothing installed). It only reads the
// JavaScript. Nothing here runs a real AppleScript, opens Mail, Messages or Contacts, or asks the
// network: the programs a tool would start are stand-ins that record what they were asked.
//
// Each file holds lists of cases. A case holds its inputs and what came back: { value } or { error }
// (the words of a refusal).
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desk = join(here, "../../../../desktop/desktop");
const out = join(here, "golden");
mkdirSync(out, { recursive: true });
const load = (file) => import(pathToFileURL(join(desk, file)).href);

const attempt = (fn) => {
  try {
    const value = fn();
    return { value: value === undefined ? null : value };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
const attemptAsync = async (fn) => {
  try {
    const value = await fn();
    return { value: value === undefined ? null : value };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
const squeeze = (_, value) => (typeof value === "string" && value.length > 64 && /^(.)\1*$/su.test(value) ? `@long:${[...value].length}:${[...value][0]}` : value);
// What repeats in the cases (the same answer, the same words of a refusal) is kept once, in "@refs", and each place says "@ref:<n>".
const dedupe = (body) => {
  const count = new Map();
  const fields = ["runs", "error", "value", "calls", "seen", "opened", "after", "names", "full", "levels"];
  for (const c of body.cases ?? []) for (const f of fields) if (c[f] !== undefined) { const k = JSON.stringify(c[f], squeeze); count.set(k, (count.get(k) ?? 0) + 1); }
  const refs = [];
  const at = new Map();
  const cases = (body.cases ?? []).map((c) => {
    const out = { ...c };
    for (const f of fields) {
      if (c[f] === undefined) continue;
      const k = JSON.stringify(c[f], squeeze);
      if (k.length < 50 || count.get(k) < 2) continue;
      if (!at.has(k)) { at.set(k, refs.length); refs.push(c[f]); }
      out[f] = "@ref:" + at.get(k);
    }
    return out;
  });
  return { ...body, cases, "@refs": refs };
};
const save = (name, body0) => {
  const body = body0.cases ? dedupe(body0) : body0;
  const text = JSON.stringify(body, squeeze);
  writeFileSync(join(out, name + ".json"), text);
  const count = Object.values(body).reduce((sum, part) => sum + (Array.isArray(part) ? part.length : 0), 0);
  console.log(name.padEnd(14), String(count).padStart(4), "cases", String(text.length).padStart(8), "bytes");
};
const sha256 = (text) => createHash("sha256").update(text).digest();
// An answer too long to keep is kept as the hash and the length of its JSON text, which the Rust test works out the same way.
const digest = (value, limit = 5000) => {
  const text = JSON.stringify(value);
  return text.length > limit ? { "@digest": createHash("sha256").update(text).digest("hex"), length: text.length, head: text.slice(0, 80) } : value;
};

// ---------------------------------------------------------------- imsg-capabilities.mjs
{
  const m = await load("imsg-capabilities.mjs");
  const selectors = (on, off = []) => Object.fromEntries([...on.map((n) => [n, true]), ...off.map((n) => [n, false])]);
  const ALL = Object.keys(m.ADVANCED_COMMANDS).flatMap((command) => [...(m.ADVANCED_COMMANDS[command].all ?? []), ...(m.ADVANCED_COMMANDS[command].any ?? [])]);
  const every = [...new Set(ALL)];
  const json = (o) => JSON.stringify(o);
  const text = (sel, { sip = "disabled", basic = "Available", bridge = "Available - IMCore bridge connected", version = "0.21.1", mark = ["✓", "✗"] } = {}) =>
    [
      "imsg Status Report", "==================", "", "Version:", "  " + version, "", "Basic features (send, receive, history):", "  " + basic, "",
      "System Integrity Protection (SIP):", "  " + sip, "", "Advanced features (typing, read receipts):", "  " + bridge,
      "  bridge version: v2 (v2 inbox active)", "  helper dylib version: 0.21.1", "  selectors:",
      ...Object.entries(sel).map(([name, on]) => "    " + name + ": " + (on ? mark[0] : mark[1])), "", "Available bridge commands:", "  Send: imsg send-rich",
    ].join("\n");
  const outputs = [
    "", "   ", null, 5, "garbage", "{not json", "[1,2]", "null", "42", '"x"', "{}",
    json({ sip: "enabled", basic_features: true, advanced_features: true, selectors: selectors(every.slice(0, 3)) }),
    json({ sip: "disabled", basic_features: true, advanced_features: false }),
    json({ sip: "disabled", advanced_features: true }),
    json({ sip: "DISABLED", advanced_features: true, selectors: selectors(every.slice(0, 3)) }),
    json({ sip: "Enabled" }),
    json({ sip: 4, advanced_features: true }),
    json({ sip: "disabled", advanced_features: true, basic_features: false, version: "1.0", message: "hello" }),
    json({ sip: "disabled", advanced_features: "yes", selectors: selectors(every.slice(0, 3)) }),
    json({ sip: "disabled", advanced_features: true, selectors: selectors(every), bridge_version: 2, helper_version: "0.21.1", version: "0.21.1" }),
    json({ sip: "disabled", advanced_features: true, selectors: {}, bridge_version: "3" }),
    json({ sip: "disabled", advanced_features: true, selectors: {}, bridge_version: 0 }),
    json({ sip: "disabled", advanced_features: true, selectors: {}, bridge_version: null }),
    json({ sip: "disabled", advanced_features: true, selectors: {}, bridge_version: "x" }),
    json({ sip: "disabled", advanced_features: true, selectors: {}, bridge_version: 2.5, helper_version: "" }),
    json({ sip: "disabled", advanced_features: true, selectors: { sendReaction: true, odd: "yes", n: 1, off: false } }),
    json({ sip: "disabled", advanced_features: true, selectors: [true] }),
    json({ sip: "disabled", advanced_features: true, selectors: {} }),
    json({ sip: "disabled", advanced_features: true, selectors: selectors(["sendReaction", "emojiTapbackMessage", "typing", "read", "sendMessage"], ["editMessage"]) }),
    json({ sip: "disabled", advanced_features: true, selectors: selectors(["editMessageItemTranslation", "retractMessagePart", "deleteChatRecoverable", "stickerSend"], ["stickerReplyTo", "leaveChat"]) }),
    json({ sip: "disabled", advanced_features: true, selectors: selectors(["pollPayloadMessage"], ["pollVoteMessage"]) }),
    "starting up...\n" + json({ sip: "disabled", advanced_features: true, selectors: selectors(every.slice(0, 3)) }),
    "  " + json({ sip: "disabled", advanced_features: false }) + "\ntrailing",
    "warning\n{not json\n" + json({ sip: "enabled" }),
    text(selectors(every)),
    text(selectors(every.slice(0, 6)), { mark: ["yes", "no"] }),
    text(selectors(every.slice(0, 6)), { mark: ["true", "false"] }),
    text(selectors(every.slice(0, 4)), { sip: "enabled" }),
    text(selectors(every.slice(0, 4)), { sip: "Disabled (custom)" }),
    text(selectors(every.slice(0, 2)), { sip: "unknown state" }),
    text(selectors(every.slice(0, 2)), { basic: "Not available" }),
    text(selectors(every.slice(0, 2)), { basic: "Unavailable" }),
    text(selectors(every.slice(0, 4)), { bridge: "Not connected" }),
    text(selectors(["sendReaction", "typing"], []), {}),
    text({}, {}),
    text(selectors(every.slice(0, 5)), { version: "" }).replace(/\n/g, "\r\n"),
    text(selectors(["read"], ["typing"])).replace("  selectors:", "  selectors:\n    1bad: ✓\n    ok_name: ✓\n    bad name: ✓"),
    "Version:\n  9.9\nSystem Integrity Protection:\n  disabled\n",
    "VERSION:\n  2.0\nsystem integrity protection (sip):\n  ENABLED\nbasic features:\n  available\n",
    "Advanced features:\n  bridge connected\n  bridge version: 4\n  helper dylib version: x.y\n",
    "Basic features:\n  Available\nAdvanced features (typing):\n  Not connected\n  bridge version: v2\n",
    "Advanced features:\n  bridge connected\n  bridge version: v0\n",
  ];
  // What works is a string of 1 and 0 over the commands (the basic ones, the bridge ones, then a few others), and
  // describe().commands is checked to list exactly those, in that order.
  const extra = ["nope", "", "whois", "send --x", "tapback --emoji", "whois --local"];
  const listed = [...m.BASIC_COMMANDS, ...Object.keys(m.ADVANCED_COMMANDS)];
  const status = outputs.map((output) => {
    const parsed = m.parseImsgStatus(output);
    const { commands, ...described } = m.describeCapabilities(parsed);
    const works = [...listed, ...extra].map((c) => (m.supports(parsed, c) ? "1" : "0")).join("");
    if (JSON.stringify(commands) !== JSON.stringify(listed.filter((c, i) => works[i] === "1"))) throw new Error("describe lists other commands than supports allows");
    return { output, status: parsed, works, describe: described, hint: m.setupHint(parsed) };
  });
  const unknowns = ["unknown", "not_checked", "imsg_missing", "no_answer", "status_failed"].map((reason) => ({ reason, status: m.unknownStatus(reason), hint: m.setupHint(m.unknownStatus(reason)) }));
  // The selectors are written by kind (the lists below name the selectors each command needs).
  const selectorCases = [];
  for (const [command, need] of Object.entries(m.ADVANCED_COMMANDS)) {
    const kinds = {
      none: null, empty: {}, every: selectors(every), all: selectors(need.all ?? []), any: selectors(need.any ?? []), "any-first": selectors((need.any ?? []).slice(0, 1)), "all-off-any": selectors(need.all ?? [], need.any ?? []),
    };
    for (const [kind, sel] of Object.entries(kinds)) selectorCases.push({ command, kind, allow: m.selectorsAllow(need, sel) });
  }
  selectorCases.push({ command: null, kind: "none", allow: m.selectorsAllow(undefined, null) });
  save("imsg", {
    status, unknowns, selectors: selectorCases,
    lists: { basic: m.BASIC_COMMANDS, advanced: Object.entries(m.ADVANCED_COMMANDS).map(([name, need]) => ({ name, all: need.all ?? [], any: need.any ?? [] })), tapbacks: m.STANDARD_TAPBACKS, effects: m.SEND_EFFECTS },
  });
}

// ---------------------------------------------------------------- link/phone-alarms.mjs
{
  const a = await load("link/phone-alarms.mjs");
  const devices = ["phone-1", "", "phone/é☃", null, 5];
  const titles = ["Wake up", "", "line\nbreak \"q\"", "😀 emoji", null];
  const ats = ["2026-11-01T07:30:00-05:00", 1793000000000, null];
  const ids = [];
  for (const d of devices) for (const t of titles) for (const at of ats) ids.push({ device: d ?? null, title: t, at, id: a.alarmId(d, t, at, sha256), missing: d === undefined });
  const times = [
    "2026-11-01T07:30:00-05:00", "2026-11-01T07:30Z", "2026-11-01T07:30:15.5Z", "2026-11-01T07:30:15.123456Z", "2026-11-01T07:30:15.12+14:00", "2026-11-01T07:30:15+14:01",
    "2026-11-01T24:00:00Z", "2026-11-01T23:59:59Z", "2026-11-01T23:60:00Z", "2026-02-30T10:00:00Z", "2028-02-29T10:00:00Z", "2027-02-29T10:00:00Z", "2026-13-01T10:00:00Z",
    "2026-00-10T10:00:00Z", "2026-04-31T10:00:00Z", "2026-12-31T23:59:59.999Z", "0001-01-01T00:00:00Z", "9999-12-31T23:59:59Z", "1969-12-31T23:59:59Z", "2026-11-01 07:30:00Z",
    "2026-11-01T07:30:00", "2026-11-01", "", "x", null, 5, {}, [], "2026-11-01T07:30:00-13:59", "2026-11-01T07:30:00-14:00", "2026-11-01T07:30:00+14:00", "2026-11-01T07:30:00+13:60",
    "2026-11-01T07:30:00+1330", " 2026-11-01T07:30:00Z", "2026-11-01T07:30:00Z ", "2026-11-01T07:30:00z", "2026-11-01t07:30:00Z", "١٢٣٤-11-01T07:30:00Z", "2026-11-01T07:30:00.Z", "2026-11-01T07:30:00.1234Z",
    "2026-11-01T07:30:00-00:00", "2026-11-01T7:30:00Z", "2000-02-29T00:00:00Z", "1900-02-29T00:00:00Z", "2100-02-29T00:00:00Z",
  ].map((v) => ({ input: v, value: Number.isFinite(a.alarmTime(v)) ? a.alarmTime(v) : null }));
  const probes = ["8f3e2b1c-0a4d-8e21-9c3b-5d6e7f8a9b0c", "8F3E2B1C-0A4D-8E21-9C3B-5D6E7F8A9B0C", "8f3e2b1c0a4d8e219c3b5d6e7f8a9b0c", "8f3e2b1c-0a4d-8e21-9c3b-5d6e7f8a9b0", "8f3e2b1c-0a4d-8e21-9c3b-5d6e7f8a9b0cc", "g f3e2b1c-0a4d-8e21-9c3b-5d6e7f8a9b0c", "", null, 5, {}, "8f3e2b1c-0a4d-8e21-9c3b-5d6e7f8a9b0c\n"]
    .map((v) => ({ input: v, value: a.isAlarmId(v) }));
  const good = "8f3e2b1c-0a4d-8e21-9c3b-5d6e7f8a9b0c";
  const alarms = [
    { id: good, title: "Wake", at: 1793000000000 }, { id: good, title: " ", at: 1793000000000 }, { id: good, title: "", at: 1793000000000 }, { id: good, title: "x".repeat(121), at: 1793000000000 },
    { id: good, title: "x".repeat(120), at: 1 }, { id: good, title: "Wake", at: 0 }, { id: good, title: "Wake", at: -5 }, { id: good, title: "Wake", at: 1.5 }, { id: good, title: "Wake", at: 8.64e15 },
    { id: good, title: "Wake", at: 8.64e15 + 2 }, { id: good, title: "Wake", at: "1793000000000" }, { id: "bad", title: "Wake", at: 5 }, { title: "Wake", at: 5 }, null, undefined, 5, "x", [], { id: good, title: 5, at: 5 },
    { id: good, title: "😀".repeat(60), at: 5 }, { id: good, title: "😀".repeat(61), at: 5 }, { id: good, title: "\u00a0", at: 5 }, { id: good, title: "\ufeff", at: 5 }, { id: good, title: "a", at: 9007199254740991 },
  ].map((v) => ({ input: v === undefined ? null : v, value: a.isPhoneAlarm(v) }));
  save("alarms", { ids, times, probes, alarms, constants: { capability: a.ALARM_CAPABILITY, max: a.ALARM_TITLE_MAX } });
}

// ---------------------------------------------------------------- link/apple-home.mjs
{
  const h = await load("link/apple-home.mjs");
  const { DEVICE_TOOLS } = await load("link/device.mjs");
  const tools = DEVICE_TOOLS.filter((t) => h.isHomeTool(t.name));
  const names = ["phone_home_list", "phone_home_status", "phone_home_control", "phone_home_set", "phone_home_run_scene", "x_phone_home_list", "mac-phone_home_set", "PHONE_HOME_LIST", " phone_home_control ", "phone_home_listx", "phone_home", "", null, 5, undefined, "a.phone_home_set", "-phone_home_run_scene", "_phone_home_status"];
  const isHome = names.map((n) => ({ input: n ?? null, undefinedInput: n === undefined, value: h.isHomeTool(n) }));
  const argSets = [
    {}, { limit: 1 }, { limit: 50 }, { limit: 51 }, { limit: 0 }, { limit: 1.5 }, { limit: "5" }, { offset: 0 }, { offset: 3 }, { offset: -1 }, { offset: 1.5 }, { offset: 9007199254740992 }, { offset: 9007199254740991 },
    { limit: 5, offset: 0 }, { homeId: "home-1" }, { homeId: "bad id" }, { homeId: "" }, { homeId: 5 }, { roomId: "r.1:x_y-z" }, { roomId: "x".repeat(128) }, { roomId: "x".repeat(129) }, { accessoryId: "a1" }, { accessoryId: null },
    { sceneId: "s1" }, { sceneId: "é" }, { deviceId: "any thing" }, { deviceId: 5 }, { sceneId: "s1", homeId: "h" },
    { accessory: "Lamp", power: true }, { accessory: "Lamp", power: false }, { accessory: "Lamp", power: "on" }, { accessory: "Lamp", power: 1 }, { accessory: "Lamp", brightness: 50 }, { accessory: "Lamp", brightness: 101 },
    { accessory: "Lamp", brightness: -1 }, { accessory: "Lamp", brightness: 50.5 }, { accessory: "Lamp", brightness: 0 }, { accessory: "Lamp", brightness: 100 }, { accessory: "Lamp", power: true, brightness: 5 }, { accessory: "Lamp" }, { power: true },
    { accessory: "", power: true }, { accessory: "  ", power: true }, { accessory: "x".repeat(100), power: true }, { accessory: "x".repeat(101), power: true }, { accessory: "Lamp", room: "Den", home: "Mine", power: true },
    { accessory: "Lamp", room: "", power: true }, { accessory: "Lamp", room: "x".repeat(101), power: true }, { accessory: "Lamp", home: "x".repeat(100), power: true }, { accessory: "Lamp\u0007", power: true }, { accessory: "Lamp\u202e", power: true },
    { accessory: "Lamp\u2066", power: true }, { accessory: "Lamp\u007f", power: true }, { accessory: "La\u00a0mp", power: true }, { accessory: "Lamp", room: null, power: true }, { accessory: 5, power: true }, { accessory: "😀".repeat(50), power: true }, { accessory: "😀".repeat(51), power: true },
    { action: "power", value: true }, { action: "power", value: false }, { action: "power", value: 1 }, { action: "power", value: "on" }, { action: "brightness", value: 50 }, { action: "brightness", value: 50.5 }, { action: "brightness", value: 101 }, { action: "brightness", value: -1 },
    { action: "position", value: 0 }, { action: "position", value: 100 }, { action: "position", value: 100.1 }, { action: "position", value: 7.5 }, { action: "speed", value: 55.5 }, { action: "speed", value: 100 }, { action: "speed", value: 101 }, { action: "hue", value: 360 }, { action: "hue", value: 360.5 },
    { action: "hue", value: 361 }, { action: "hue", value: -0.1 }, { action: "saturation", value: 100 }, { action: "saturation", value: 100.5 }, { action: "saturation", value: "5" }, { action: "targetTemperature", value: 21.5 }, { action: "targetTemperature", value: -40 },
    { action: "targetTemperature", value: 1e9 }, { action: "targetTemperature", value: null }, { action: "targetTemperature", value: "21" }, { action: "targetTemperature", value: true }, { action: "targetTemperature" }, { action: "nope", value: 1 }, { action: "power" }, { value: 1 }, { action: 5, value: 1 },
    { action: "hue", value: 360, sceneId: "bad id" }, { action: "hue", value: 3, homeId: "h1", roomId: "r1" },
  ];
  const valid = [];
  const pick = (tool) => (tool.name === "phone_home_control" ? [...argSets.slice(0, 28), ...argSets.slice(28, 60)] : tool.name === "phone_home_set" ? [...argSets.slice(0, 28), ...argSets.slice(60)] : argSets.slice(0, 30));
  for (const tool of tools) for (const args of pick(tool)) valid.push({ tool: tool.name, level: tool.level, required: tool.parameters.required ?? [], args, value: h.validHomeRequest(tool, args) });
  // A tool that is not one of the three: a bare read or write tool with the same arguments.
  const stranger = { name: "phone_home_other", level: "interact", parameters: { required: [] } };
  for (const args of argSets.slice(0, 12)) valid.push({ tool: stranger.name, level: stranger.level, required: [], args, value: h.validHomeRequest(stranger, args) });
  const receipts = [
    { name: "phone_home_control", input: { a: 1 }, output: "x", progress: 1, more: true, status: "done", id: "s1", extra: [1] }, { name: "x" }, { name: "n", input: 1 }, { name: "n", label: "old", seq: 3 },
    { id: 1, input: 1, output: 2 }, { name: null, a: { b: 1 } },
  ].map((step) => ({ step, value: h.homeReceipt(step) }));

  const char = (over = {}) => ({ id: "c1", type: "power", readable: true, writable: true, action: "power", value: true, ...over });
  const service = (cs, over = {}) => ({ id: "sv1", name: "Light", type: "lightbulb", characteristics: cs, ...over });
  const accessory = (services, over = {}) => ({ id: "a1", name: "Lamp", reachable: true, roomId: "r1", services, ...over });
  const home = (accessories, over = {}) => ({ id: "h1", name: "Home", rooms: [{ id: "r1", name: "Den" }, { id: "r2", name: "Hall", junk: 1 }], scenes: [{ id: "sc1", name: "Movie", secret: "x" }], accessories, ...over });
  const ask = (tool, args = {}, deviceId = "phone-1") => ({ tool, deviceId, args });
  const inputs = [];
  let shortList = false;
  let added = 0;
  const add = (name, askv, input) => { if (!shortList || added++ < 8) inputs.push({ name, ask: askv, input }); };
  for (const tool of ["phone_home_status", "phone_home_list"]) {
    shortList = tool === "phone_home_list";
    added = 0;
    add(tool + " plain", ask(tool), { homes: [home([accessory([service([char()])])])] });
    add(tool + " empty", ask(tool), { homes: [] });
    add(tool + " next", ask(tool, { offset: 5 }), { homes: [home([accessory([service([char()])])])], nextOffset: 10 });
    add(tool + " next not after offset", ask(tool, { offset: 5 }), { homes: [], nextOffset: 5 });
    add(tool + " next float", ask(tool), { homes: [], nextOffset: 1.5 });
    add(tool + " next zero", ask(tool), { homes: [], nextOffset: 0 });
    add(tool + " next string", ask(tool), { homes: [], nextOffset: "5" });
    add(tool + " next null", ask(tool), { homes: [], nextOffset: null });
    add(tool + " homes not array", ask(tool), { homes: {} });
    add(tool + " no homes", ask(tool), {});
    add(tool + " null input", ask(tool), null);
    add(tool + " limit", ask(tool, { limit: 1 }), { homes: [home([accessory([]), accessory([], { id: "a2" })])] });
    add(tool + " limit 2 homes", ask(tool, { limit: 2 }), { homes: [home([accessory([])]), home([accessory([]), accessory([])], { id: "h2" })] });
    add(tool + " scoped room", ask(tool, { roomId: "r1" }), { homes: [home([accessory([service([char()])])])] });
    add(tool + " scoped room other", ask(tool, { roomId: "r2" }), { homes: [home([accessory([service([char()])])])] });
    add(tool + " scoped accessory", ask(tool, { accessoryId: "a1" }), { homes: [home([accessory([service([char()])])])] });
    add(tool + " scoped accessory miss", ask(tool, { accessoryId: "zz" }), { homes: [home([accessory([service([char()])])])] });
    add(tool + " scoped no accessories", ask(tool, { roomId: "r1" }), { homes: [home([])] });
    add(tool + " home id", ask(tool, { homeId: "h1" }), { homes: [home([accessory([])])] });
    add(tool + " home id miss", ask(tool, { homeId: "h9" }), { homes: [home([accessory([])])] });
    add(tool + " two accessories", ask(tool, { roomId: "r1" }), { homes: [home([accessory([]), accessory([], { id: "a2", roomId: "r2" })])] });
    add(tool + " no room", ask(tool), { homes: [home([accessory([], { roomId: undefined })])] });
    add(tool + " room bad", ask(tool), { homes: [home([accessory([], { roomId: "bad id" })])] });
    add(tool + " room null", ask(tool), { homes: [home([accessory([], { roomId: null })])] });
    add(tool + " unreachable", ask(tool), { homes: [home([accessory([service([char()])], { reachable: false })])] });
    add(tool + " reachable string", ask(tool), { homes: [home([accessory([], { reachable: "yes" })])] });
    add(tool + " bad home id", ask(tool), { homes: [home([], { id: "bad id" })] });
    add(tool + " bad name", ask(tool), { homes: [home([], { name: "" })] });
    add(tool + " name control", ask(tool), { homes: [home([], { name: "a\u0001b" })] });
    add(tool + " name long", ask(tool), { homes: [home([], { name: "x".repeat(257) })] });
    add(tool + " name bidi", ask(tool), { homes: [home([], { name: "x\u202ey" })] });
    add(tool + " service type bad", ask(tool), { homes: [home([accessory([service([], { type: "" })])])] });
    add(tool + " service name bad", ask(tool), { homes: [home([accessory([service([], { name: null })])])] });
    add(tool + " char types", ask(tool), { homes: [home([accessory([service([
      char(), char({ id: "c2", type: "brightness", action: "brightness", value: 50, min: 0, max: 100, step: 1, unit: "%" }), char({ id: "c3", writable: false, action: "power" }), char({ id: "c4", action: "nope" }),
      char({ id: "c5", unit: "\u0001" }), char({ id: "c6", unit: "" }), char({ id: "c7", min: "0", max: null, step: NaN }), char({ id: "c8", error: "timeout" }), char({ id: "c9", error: "weird" }), char({ id: "c10", error: null, value: "text" }),
      char({ id: "c11", value: 21.5 }), char({ id: "c12", value: null }), char({ id: "c13", readable: false, value: 5 }), char({ id: "c14", value: { a: 1 } }), char({ id: "c15", value: "x".repeat(300) }), char({ id: "c16", value: false }), char({ id: "c17", error: "unreachable", value: 3 }),
      char({ id: "c18", error: "unavailable" }), char({ id: "c19", error: "failed" }), char({ id: "c20", error: 5 }), char({ id: "c21", value: 0 }), char({ id: "c22", min: 0, max: 100, step: 0.5, action: "hue", value: 12 }), char({ id: "c23", extra: "no" }),
    ])])])] });
    add(tool + " char id bad", ask(tool), { homes: [home([accessory([service([char({ id: "bad id" })])])])] });
    add(tool + " char type bad", ask(tool), { homes: [home([accessory([service([char({ type: 5 })])])])] });
    add(tool + " char readable bad", ask(tool), { homes: [home([accessory([service([char({ readable: "y" })])])])] });
    add(tool + " char writable bad", ask(tool), { homes: [home([accessory([service([char({ writable: 1 })])])])] });
    add(tool + " char value bad", ask(tool), { homes: [home([accessory([service([char({ value: [] })])])])] });
    add(tool + " no rooms", ask(tool), { homes: [{ id: "h1", name: "Home", scenes: [], accessories: [] }] });
    add(tool + " no scenes", ask(tool), { homes: [{ id: "h1", name: "Home", rooms: [], accessories: [] }] });
    add(tool + " no accessories", ask(tool), { homes: [{ id: "h1", name: "Home", rooms: [], scenes: [] }] });
    add(tool + " no services", ask(tool), { homes: [home([{ id: "a1", name: "Lamp", reachable: true }])] });
    add(tool + " device", ask(tool, {}, "é☃"), { homes: [] });
    add(tool + " limit string", ask(tool, { limit: "1" }), { homes: [home([accessory([]), accessory([], { id: "a2" })])] });
    add(tool + " offset only", ask(tool, { offset: 2 }), { homes: [home([accessory([])])], nextOffset: 3 });
    add(tool + " not object home", ask(tool), { homes: [5] });
    add(tool + " null home", ask(tool), { homes: [null] });
  }
  add("other tool", ask("phone_home_control"), { homes: [home([accessory([service([char()])])])] });
  const reading = inputs.map(({ name, ask: askv, input }) => ({ name, ask: askv, input, ...attempt(() => h.homeReading(askv, input)) }));
  const views = [];
  const homes = (n) => [home([accessory([])])].slice(0, n);
  for (const request of [{}, { homeId: "x" }, { roomId: "r1" }, { roomId: "r2" }, { accessoryId: "a1" }, { roomId: "r1", accessoryId: "a1" }])
    for (const live of [false, true]) views.push({ request, live, homes: homes(1), ...attempt(() => h.homeView(homes(1), request, live)) });
  save("home", { isHome, valid, receipts, reading, views, actions: h.HOME_ACTIONS });
}

// ---------------------------------------------------------------- phonefiles.mjs
{
  const f = await load("phonefiles.mjs");
  const sizes = [0, 1, 100, 3_999_999, 4_000_000, 4_000_001, 4_100_000, 4_999_999, 5_000_000, 12_345_678, 1_500_001];
  const answers = [];
  for (const name of ["a.txt", "ü ☃.csv", ""]) {
    for (const text of ["", "hello", "héllo ☃ 😀", "line\nbreak\r\n", "\u0000\u001f"]) answers.push({ name, kind: "text", data: text, ...attempt(() => f.fileAnswer(name, text)) });
    for (const bytes of [[], [0], [1, 2, 3, 255, 254], [72, 105]]) answers.push({ name, kind: "bytes", data: bytes, ...attempt(() => f.fileAnswer(name, Buffer.from(bytes))) });
  }
  for (const size of sizes) {
    answers.push({ name: "big.bin", kind: "size-bytes", data: size, ...attempt(() => { const r = f.fileAnswer("big.bin", Buffer.alloc(size, 7)); return { name: r.name, base64Length: r.base64.length, head: r.base64.slice(0, 8) }; }) });
    answers.push({ name: "big.txt", kind: "size-text", data: size, ...attempt(() => { const r = f.fileAnswer("big.txt", "a".repeat(size)); return { name: r.name, textLength: r.text.length }; }) });
  }
  answers.push({ name: "wide.txt", kind: "size-wide", data: 1_400_000, ...attempt(() => { const r = f.fileAnswer("wide.txt", "é".repeat(1_400_000)); return { name: r.name, textLength: r.text.length }; }) });
  answers.push({ name: "wide.txt", kind: "size-wide", data: 2_000_001, ...attempt(() => { const r = f.fileAnswer("wide.txt", "é".repeat(2_000_001)); return { name: r.name, textLength: r.text.length }; }) });
  const days = [1, 7, 30, 90, 0, 2, 14, 365, -1, "7", "30", null, 7.5, 7.0000001, NaN, true, [7], {}, 1e9, 90.0];
  const usage = days.map((d) => ({ days: Number.isNaN(d) ? "NaN" : d, ...attempt(() => f.usageFile(d, (n) => "rows for " + n + " days\n")) }));
  const titles = ["Wiki", null, "", "  ", "My: Notes?", "a/b\\c", "x".repeat(100), "  spaced   out  ", "tab\tnew\nline", "😀".repeat(50), "é".repeat(78) + "😀x", "\u0000a\u001fb", 5, "<>|*\"", "..", "name\u00a0nbsp", "\u2003wide space\u2003"];
  const names = titles.map((t) => ({ title: t, value: f.wikiExportName(t) }));
  const wiki = {
    exportFiles: (o) => { seen.push(["files", o]); return (Array.isArray(o.paths) ? o.paths : []).map((p, i) => ({ path: String(p), text: "t" + i })); },
    exportPages: (paths) => { seen.push(["pages", paths ?? null]); return Array.isArray(paths) ? paths.map((p) => ({ path: p })) : []; },
  };
  let seen = [];
  const tools = {
    wiki, zip: (files) => Buffer.from(JSON.stringify(files)), pdf: async (html) => Buffer.from("PDF:" + html),
    layout: async () => ({ exportDocument: (o) => "<doc " + o.title + ">" + JSON.stringify(o.pages) }),
  };
  const wikis = [];
  for (const opts of [
    { format: "zip", paths: ["a.md", "b/c.md"], title: "Notes" }, { format: "zip", paths: [], title: "" }, { format: "zip", paths: ["x"], everything: true }, { format: "zip", paths: ["x"], everything: "yes" }, { format: "zip", paths: null, title: null },
    { format: "html", paths: ["a"], title: "T" }, { format: "html", paths: ["a"], title: "  " }, { format: "html", paths: ["a", "b"] }, { format: "html", title: 5 }, { format: "pdf", paths: ["a"], title: " Spaced " }, { format: "pdf", paths: [] },
    { format: "doc" }, { format: "" }, { format: null }, {}, { format: "ZIP" }, { format: "zip", paths: [1, 2], title: "Nums" }, { format: "zip", paths: ["a"], title: "a/b:c" },
  ]) {
    seen = [];
    const result = await attemptAsync(() => f.wikiFile(opts, tools));
    wikis.push({ options: opts, calls: seen, ...result });
  }
  const special = async (extra, options, stand) => {
    seen = [];
    const result = await attemptAsync(() => f.wikiFile(options, stand));
    wikis.push({ options, calls: seen, ...extra, ...result });
  };
  await special({ big: "zip" }, { format: "zip", paths: ["a"], title: "Huge" }, { ...tools, zip: () => Buffer.alloc(4_500_000, 1) });
  await special({ big: "html" }, { format: "html", paths: ["a"], title: "Huge" }, { ...tools, layout: async () => ({ exportDocument: () => "x".repeat(4_000_001) }) });
  await special({ failing: "layout" }, { format: "html", paths: ["a"], title: "T" }, { ...tools, layout: async () => { throw new Error("no layout"); } });
  await special({ failing: "pdf" }, { format: "pdf", paths: ["a"], title: "T" }, { ...tools, pdf: async () => { throw new Error("no pdf"); } });
  save("files", { answers, usage, names, wikis, constants: { files: f.FILES, max: f.MAX_FILE } });
}

// ---------------------------------------------------------------- phonetools.mjs
{
  const p = await load("phonetools.mjs");
  const tool = (name, over = {}) => ({ name, description: "Does " + name, parameters: { type: "object", properties: {} }, ...over });
  const lists = [
    [], null, undefined, "x", {}, [tool("phone_alarm_set"), tool("phone_health_read"), tool("phone_alarm_set", { description: "dup" })],
    [tool("phone_"), tool("phone_a"), tool("phone_" + "a".repeat(44)), tool("phone_" + "a".repeat(45)), tool("Phone_a"), tool("phone_a1"), tool("phone-a"), tool("phone_a_b_c"), tool("xphone_a"), tool("phone_é"), tool("phone_A")],
    [tool("phone_a", { description: "" }), tool("phone_b", { description: "  " }), tool("phone_c", { description: 5 }), tool("phone_d", { description: " ok " }), tool("phone_e", { description: undefined })],
    [tool("phone_a", { parameters: null }), tool("phone_b", { parameters: [] }), tool("phone_c", { parameters: { type: "array" } }), tool("phone_d", { parameters: {} }), tool("phone_e", { parameters: "x" }), tool("phone_f", { parameters: { type: "object" } })],
    [null, 5, "phone_a", [], tool(5), { description: "d", parameters: { type: "object" } }, tool("phone_ok", { extra: 1, readOnly: true })],
    [tool("phone_a"), tool("phone_b"), tool("phone_a"), tool("phone_b"), tool("phone_c")],
  ];
  save("phonetools", { listed: lists.map((list) => ({ list: list === undefined ? "@undefined" : list, value: p.listedPhoneTools(list) })) });
}

// ---------------------------------------------------------------- mactools.mjs, mactools-mail.mjs
// Every program a tool starts is a stand-in that records what it was asked and answers from a list
// made for the case. The AppleScript texts are named by the export they equal; the person's values
// are in the one JSON argument beside the script, as the JavaScript passes them.
const mt = await load("mactools.mjs");
const mailScripts = await load("mactools-mail.mjs");
const caps = await load("imsg-capabilities.mjs");
const FIXED_NOW = 1_800_000_000_000;
const realNow = Date.now;
Date.now = () => FIXED_NOW;
const scriptName = new Map(Object.entries(mailScripts).filter(([, v]) => typeof v === "string").map(([k, v]) => [v, k]));
const LEVELS = { imessage: "interact", mail: "interact" };

const SELECTORS = {
  addParticipant: true, checkIMessageAvailability: true, createChat: true, deleteChat: false, deleteChatRecoverable: true, deleteMessage: true, editMessage: false, editMessageItem: false,
  editMessageItemTranslation: true, emojiTapbackMessage: true, leaveChat: false, markChatUnread: true, pollPayloadMessage: true, pollVoteMessage: true, read: true, removeChat: true,
  retractMessagePart: true, sendAttachment: true, sendMessage: true, sendMultipart: true, sendReaction: true, setDisplayName: true, stickerAttach: true, stickerReplyTo: false, stickerSend: true,
  typing: true, urlPreviewMessage: true,
};
const BRIDGE = JSON.stringify({ version: "0.21.1", sip: "disabled", basic_features: true, advanced_features: true, bridge_version: 2, helper_version: "0.21.1", selectors: SELECTORS });
const NO_URL = JSON.stringify({ version: "0.21.1", sip: "disabled", basic_features: true, advanced_features: true, selectors: { ...SELECTORS, urlPreviewMessage: false, emojiTapbackMessage: false, pollVoteMessage: false } });
const SIP_ON = JSON.stringify({ version: "0.21.1", sip: "enabled", basic_features: true, advanced_features: false });
const SIP_OFF = JSON.stringify({ sip: "disabled", basic_features: true, advanced_features: false });
const statuses = { bridge: BRIDGE, "no-url": NO_URL, "sip-on": SIP_ON, "sip-off": SIP_OFF };

const stdoutOf = (r) => (r.stdoutJson !== undefined ? JSON.stringify(r.stdoutJson) : r.stdout ?? "");
/** The mac tools on a stand-in computer. */
function rig({ levels = LEVELS, platform = "darwin", status = "sip-on", find = true, runs = [], detect, settings = {} } = {}) {
  const calls = [];
  const opened = [];
  let at = 0;
  let released = 0;
  const launch = async (file, args, opts = {}) => {
    // A call is { osascript | imsg, payload?, timeout? }: the usual flags, the program and its usual time are not repeated.
    if (file === "/usr/bin/osascript") {
      // The one JSON argument is kept parsed (and checked to be the compact text JSON.stringify makes).
      if (args.slice(0, 3).join(" ") !== "-l JavaScript -e") throw new Error("osascript is not run as -l JavaScript -e");
      const payload = JSON.parse(args[4]);
      if (JSON.stringify(payload) !== args[4]) throw new Error("the argument is not compact JSON");
      calls.push({ osascript: scriptName.get(args[3]) ?? "?", payload, ...(opts.timeout !== 60000 && { timeout: opts.timeout }) });
    } else {
      if (file !== "/fake/imsg") throw new Error("an unexpected program: " + file);
      calls.push({ imsg: args, ...(opts.timeout !== 30000 && { timeout: opts.timeout }) });
    }
    const r = runs[at++] ?? { code: 0, stdout: "", stderr: "" };
    if (r.throws) throw new Error(r.throws);
    return { code: r.code ?? 0, stdout: stdoutOf(r), stderr: r.stderr ?? "", ...(r.missing && { missing: true }), ...(r.timedOut && { timedOut: true }), ...(r.tooBig && { tooBig: true }) };
  };
  const ws = { state: { settings: { macTools: levels, ...settings } }, save() {}, releaseServerSessions() { released++; }, closing: false, openExternal: async (url) => opened.push(url) };
  const imsgStatus = status === null ? undefined : caps.fixedImsgStatus(caps.parseImsgStatus(statuses[status] ?? status));
  const seen = [];
  const stand = detect && {
    fullDisk: () => { seen.push(["fullDisk"]); return detect.fullDisk; },
    automation: async (app, run) => { seen.push(["automation", app, run.launch === true]); const v = detect.automation?.[app]; if (v === "throw") throw new Error("denied"); return v; },
  };
  const mac = new mt.MacTools(ws, { platform, launch, findImsg: () => (find ? "/fake/imsg" : null), imsgStatus, openExternal: async (url) => opened.push(url), detect: stand ?? { fullDisk: () => false } });
  return { mac, ws, calls, opened, seen, released: () => released };
}
const run = async (method, args, options = {}, extra = {}) => {
  const r = rig(options);
  const result = await attemptAsync(() => r.mac[method](args));
  const c = { method, args };
  for (const key of ["levels", "platform", "status", "find", "runs"]) if (options[key] !== undefined && options[key] !== (key === "levels" ? LEVELS : undefined)) c[key] = options[key];
  // A run nobody asked for is not kept.
  if (c.runs) { c.runs = c.runs.slice(0, r.calls.length); if (!c.runs.length) delete c.runs; }
  return { ...c, ...extra, calls: r.calls, ...(result.value !== undefined ? { value: digest(result.value) } : result) };
};

// ---- the small functions
const fieldInputs = [undefined, null, 5, "x", [], {}, { imessage: "read" }, { imessage: "interact", mail: "read" }, { imessage: "bogus", mail: "off" }, { mail: "interact", extra: 1 }, { imessage: "READ" }, { imessage: null, mail: 5 }, [{ imessage: "read" }]];
const field = fieldInputs.map((input) => ({ input: input === undefined ? "@undefined" : input, value: mt.macToolsField(input) }));
const optionCases = ["--text", "--query", "--chat"].flatMap((name) => ["hello", "-5", "-", "--x", "", " lead", "é☃", "a-b", "-hello world"].map((value) => ({ name, value, result: mt.option(name, value) })));
optionCases.push({ name: "--n", value: 5, result: mt.option("--n", 5) }, { name: "--n", value: -5, result: mt.option("--n", -5) }, { name: "--n", value: null, result: mt.option("--n", null) });
const words = { missing: mt.IMSG_MISSING, noDisk: mt.NO_DISK_ACCESS, mail: mt.noAutomation("Mail"), messages: mt.noAutomation("Messages"), other: mt.noAutomation("Calendar"), install: mt.IMSG_INSTALL, chatsMax: mt.MAC_CHATS_MAX, tools: mt.MAC_TOOLS, levels: mt.MAC_LEVELS };

// ---- imsg answers
const row = (i, extra = {}) => ({ id: i, name: "C" + i, text: "hi", ...extra });
const rows = (n, extra) => Array.from({ length: n }, (_, i) => row(i + 1, extra));
const big = { id: 99, text: "x".repeat(2500), nested: { a: { b: { c: { d: { e: 1 } } } } }, list: Array.from({ length: 25 }, (_, i) => i), many: Object.fromEntries(Array.from({ length: 45 }, (_, i) => ["k" + i, i])), nul: null, flag: true, num: 1.5, deep: [[[[[1]]]]], objs: [{ a: { b: { c: { d: 1 } } } }], é: "☃", mixed: [1, "a", null, { z: 1 }] };
const ok = (value) => ({ stdoutJson: value });
const lines = (list) => ({ stdout: list.map((v) => JSON.stringify(v)).join("\n") + "\n" });
const FAILS = {
  automation1743: { code: 1, stderr: "execution error: Not authorized to send Apple events to Messages. (-1743)" }, appleEvents: { code: 1, stdout: "apple events denied" }, automationWord: { code: 1, stderr: "Automation permission needed" },
  fullDisk: { code: 1, stderr: "imsg: Full Disk Access is required" }, notPermitted: { code: 1, stderr: "operation not permitted" }, permissionDenied: { code: 1, stderr: "Permission denied: chat.db" }, authDenied: { code: 1, stderr: "authorization denied" },
  cantOpen: { code: 1, stderr: "unable to open database file" }, cannotOpen: { code: 1, stderr: "Cannot open database" }, eperm: { code: 1, stderr: "failed with EPERM" }, eacces: { code: 1, stdout: "EACCES" },
  chatNotFound: { code: 1, stderr: "Error: chat 99 not found" }, noSuchChat: { code: 1, stderr: "no such chat" }, unknownConv: { code: 1, stderr: "unknown conversation" }, couldntFind: { code: 1, stderr: "couldn't find chat" }, chatDoesnt: { code: 1, stderr: "the chat doesn't exist" },
  odd: { code: 1, stderr: "  \n  Something odd happened\nsecond line" }, empty: { code: 3 }, long: { code: 1, stderr: "e".repeat(300) }, spaced: { code: 1, stderr: "a   b\t\tc   d" }, stdoutOnly: { code: 2, stdout: "only stdout words" },
  missing: { missing: true }, timedOut: { timedOut: true }, tooBig: { tooBig: true }, both: { timedOut: true, tooBig: true },
};
const cases = [];
const add = async (...a) => cases.push(await run(...a));

// chats
for (const args of [{}, { limit: 1 }, { limit: 50 }, { limit: 51 }, { limit: 0 }, { limit: "7" }, { limit: 2.5 }, { limit: "x" }, { limit: null, unread_only: true }, { unread_only: true }, { unread_only: "true" }, { limit: 3, unread_only: false }])
  await add("chats", args, { runs: [ok(rows(2))] });
for (const [name, r] of Object.entries(FAILS)) await add("chats", {}, { runs: [r] }, { scenario: name });
await add("chats", {}, { runs: [ok(rows(2))], levels: { imessage: "read", mail: "off" } });
await add("chats", {}, { runs: [ok(rows(2))], levels: { imessage: "off", mail: "interact" } });
await add("chats", {}, { runs: [ok(rows(2))], platform: "linux" });
await add("chats", {}, { runs: [ok(rows(2))], find: false });
await add("chats", { limit: 2 }, { runs: [ok(rows(2))] });
await add("chats", {}, { runs: [lines(rows(2))] });
await add("chats", {}, { runs: [{ stdout: "" }] });
await add("chats", {}, { runs: [{ stdout: "   \n " }] });
await add("chats", {}, { runs: [{ stdout: "not json" }] });
await add("chats", {}, { runs: [{ stdout: '{"id":1}\nnot json' }] });
await add("chats", {}, { runs: [ok({ id: 1 })] });
await add("chats", {}, { runs: [ok([big])] });
await add("chats", {}, { runs: [ok([null, 5, "text", [1, [2]], true])] });
await add("chats", { limit: 50 }, { runs: [ok(rows(24, { text: "z".repeat(1900) }))] });
await add("chats", {}, { runs: [ok([{ text: "é".repeat(2001) }, { text: "😀".repeat(1500) }])] });
await add("chats", {}, { runs: [ok(Array.from({ length: 30 }, (_, i) => ({ id: i, xs: Array.from({ length: 21 }, (_, j) => j) })))] });

// history
for (const args of [{ chat_id: 5 }, { chat_id: "5" }, { chat_id: " 12 " }, { chat_id: 0 }, { chat_id: "007" }, { chat_id: "123456789012" }, { chat_id: "1234567890123" }, { chat_id: -1 }, { chat_id: 1.5 }, { chat_id: "abc" }, { chat_id: "" }, { chat_id: null }, {}, { chat_id: "1 2" }, { chat_id: "١٢" },
  { chat_id: 5, limit: 100 }, { chat_id: 5, limit: 101 }, { chat_id: 5, limit: 1 }, { chat_id: 5, limit: "x" },
  { chat_id: 5, since: "2026-11-01" }, { chat_id: 5, since: "2026-11-01T09:00:00Z" }, { chat_id: 5, since: "2026-11-01T09:00:00.123Z" }, { chat_id: 5, since: "2026-11-01T09:00:00+05:30" }, { chat_id: 5, since: "2026-11-01T09:00" }, { chat_id: 5, since: "Nov 1, 2026" },
  { chat_id: 5, since: "1 November 2026" }, { chat_id: 5, since: "11/1/2026" }, { chat_id: 5, since: "2026/11/01" }, { chat_id: 5, since: "garbage" }, { chat_id: 5, since: "" }, { chat_id: 5, since: 5 }, { chat_id: 5, since: "2026-02-30" }, { chat_id: 5, since: "2026-13-01" },
  { chat_id: 5, since: "2026-11-01", before: "2026-11-30" }, { chat_id: 5, before: "2026-11-30T23:59:59Z" }, { chat_id: 5, before: "nope" }, { chat_id: 5, since: null, before: null }, { chat_id: 5, since: "0001-01-01" }, { chat_id: 5, since: "1969-12-31T23:59:59Z" }])
  await add("history", args, { runs: [ok(rows(2))] });
for (const name of ["fullDisk", "chatNotFound", "tooBig"]) await add("history", { chat_id: 5 }, { runs: [FAILS[name]] }, { scenario: name });
await add("history", { chat_id: 5, limit: 2 }, { runs: [ok(rows(3))] });
await add("history", { chat_id: 5 }, { runs: [ok(rows(24, { text: "h".repeat(1900) }))] });
await add("history", { chat_id: 5 }, { runs: [{ stdout: "oops" }] });

// search
for (const args of [{ query: "hello" }, { query: "  padded  " }, { query: "-dash" }, { query: "--flag" }, { query: "" }, { query: "   " }, { query: 5 }, {}, { query: "q".repeat(200) }, { query: "q".repeat(201) }, { query: "😀".repeat(100) }, { query: "😀".repeat(101) },
  { query: "x", match: "exact" }, { query: "x", match: "contains" }, { query: "x", match: "fuzzy" }, { query: "x", match: null }, { query: "x", match: 5 }, { query: "x", limit: 50 }, { query: "x", limit: 51 }, { query: "x", limit: 1 }, { query: "x", limit: "3" }, { query: "x\ny" }, { query: "é☃" }])
  await add("search", args, { runs: [ok(rows(2))] });
for (const name of ["automation1743", "missing"]) await add("search", { query: "x" }, { runs: [FAILS[name]] }, { scenario: name });
await add("search", { query: "x", limit: 2 }, { runs: [ok(rows(2))] });
await add("search", { query: "x" }, { runs: [ok([big])] });
await add("search", { query: "x" }, { runs: [ok(rows(24, { text: "s".repeat(1900) }))] });

// send
const SEND_OK = ok({ id: 77, guid: "abc", status: "sent", text: "hi" });
for (const args of [{ chat_id: 5, text: "hello" }, { to: "+15551234567", text: "hello" }, { to: "name@example.com", text: "hello" }, { chat_id: 5, to: "+15551234567", text: "hi" }, { text: "hi" }, { chat_id: 5 }, { chat_id: 5, text: "" }, { chat_id: 5, text: "   " }, { chat_id: 5, text: 5 },
  { chat_id: 5, text: "x".repeat(4000) }, { chat_id: 5, text: "x".repeat(4001) }, { chat_id: 5, text: "a\u0000b" }, { chat_id: 5, text: "-dash text" }, { chat_id: 5, text: "multi\nline \"quoted\" & 'single' $(x) `y`" }, { chat_id: 5, text: "😀".repeat(2000) }, { chat_id: 5, text: "😀".repeat(2001) },
  { chat_id: "abc", text: "hi" }, { chat_id: 0, text: "hi" }, { chat_id: null, to: "+1 (555) 123-4567", text: "hi" }, { to: "555-1234", text: "hi" }, { to: "1234", text: "hi" }, { to: "12345", text: "hi" }, { to: "+1234567890123456789012345", text: "hi" }, { to: "+12345678901234567890123456", text: "hi" },
  { to: "a@b.co", text: "hi" }, { to: " a@b.co ", text: "hi" }, { to: "-a@b.co", text: "hi" }, { to: "a b@c.com", text: "hi" }, { to: "a@b", text: "hi" }, { to: "a@b.", text: "hi" }, { to: "<a@b.co>", text: "hi" }, { to: "a@b.co,c@d.co", text: "hi" }, { to: "", text: "hi" }, { to: 5, text: "hi" }, { to: "x", text: "hi" }, { to: "()-.  ", text: "hi" },
  { to: "+1 555 123 4567", text: "hi" }, { to: "(555) 123-4567", text: "hi" }, { to: "55.51.23", text: "hi" }, { to: "++15551234567", text: "hi" }])
  await add("send", args, { runs: [SEND_OK] });
for (const name of ["automation1743", "chatNotFound", "timedOut", "both"]) await add("send", { chat_id: 5, text: "hi" }, { runs: [FAILS[name]] }, { scenario: name });
for (const said of [{ stdout: "" }, { stdout: "not json" }, ok([]), ok([{ id: 1, text: "x".repeat(3000) }]), ok(null), ok("text"), ok(5), ok([5]), ok({ a: 1 }), lines([{ id: 1 }, { id: 2 }]), { stdout: "[1,2" }])
  await add("send", { chat_id: 5, text: "hi" }, { runs: [said] });
await add("send", { chat_id: 5, text: "hi" }, { runs: [SEND_OK], levels: { imessage: "read", mail: "interact" } });
await add("send", { chat_id: 5, text: "hi" }, { runs: [SEND_OK], levels: { imessage: "off", mail: "off" } });
await add("send", { to: "+15551234567", text: "hi" }, { runs: [ok({ id: 1 })], platform: "win32" });

// capabilities
for (const status of ["bridge", "no-url", "sip-on", "sip-off", "{}", "garbage", ""]) await add("capabilities", {}, { status });
await add("capabilities", {}, { status: "bridge", find: false });
await add("capabilities", {}, { status: "bridge", levels: { imessage: "off", mail: "off" } });
await add("capabilities", {}, { status: "bridge", platform: "linux" });

// bridge tools
const GUID = { stdoutJson: [{ guid: "iMessage;+;chat123", id: 5 }] };
const DONE = ok([{ ok: true, detail: "d" }]);
const MG = "p:0/ABCD-1234";
const bridge = (runs2) => [GUID, ...runs2];
for (const args of [{ chat_id: 5, message: MG, kind: "love" }, { chat_id: 5, message: MG, kind: "like", remove: true }, { chat_id: 5, message: MG, kind: "emphasize", remove: false }, { chat_id: 5, message: MG, kind: "😀" }, { chat_id: 5, message: MG, kind: "👍🏽" }, { chat_id: 5, message: MG, kind: "👨‍👩‍👧" },
  { chat_id: 5, message: MG, kind: "🇺🇸" }, { chat_id: 5, message: MG, kind: "a" }, { chat_id: 5, message: MG, kind: "" }, { chat_id: 5, message: MG, kind: "😀a" }, { chat_id: 5, message: MG, kind: "😀😀" }, { chat_id: 5, message: MG, kind: "❤️" }, { chat_id: 5, message: MG, kind: "\u200d" }, { chat_id: 5, message: MG, kind: "\ufe0f" },
  { chat_id: 5, message: MG, kind: "love", remove: "yes" }, { chat_id: 5, message: MG, kind: "love", remove: 1 }, { chat_id: 5, message: MG, kind: "love", remove: null }, { chat_id: 5, message: "bad guid", kind: "love" }, { chat_id: 5, message: "-x", kind: "love" }, { chat_id: 5, message: "ab", kind: "love" }, { chat_id: 5, message: "abcd", kind: "love" },
  { chat_id: 5, message: "a".repeat(121), kind: "love" }, { chat_id: 5, message: "a".repeat(122), kind: "love" }, { chat_id: 5, message: null, kind: "love" }, { chat_id: 5, kind: "love" }, { chat_id: 5, message: MG }, { chat_id: 5, message: MG, kind: 5 }, { chat_id: "x", message: MG, kind: "love" }, { message: MG, kind: "love" }, { chat_id: 5, message: " " + MG + " ", kind: " love " }])
  await add("tapback", args, { status: "bridge", runs: bridge([DONE]) });
for (const status of ["no-url", "sip-on", "sip-off", "garbage"]) await add("tapback", { chat_id: 5, message: MG, kind: "😀" }, { status, runs: bridge([DONE]) });
await add("tapback", { chat_id: 5, message: MG, kind: "love" }, { status: "sip-on", runs: bridge([DONE]) });
for (const r of [{ stdoutJson: [] }, { stdoutJson: [{}] }, { stdoutJson: [{ chat_guid: "g2" }] }, { stdoutJson: [{ guid: "" }] }, { stdoutJson: [{ guid: 5 }] }, { stdout: "" }, { stdout: "junk" }, FAILS.chatNotFound, FAILS.automation1743, FAILS.timedOut, FAILS.missing, { stdoutJson: [{ guid: "-weird" }] }, { stdoutJson: [{ guid: "has space & stuff" }] }])
  await add("tapback", { chat_id: 5, message: MG, kind: "love" }, { status: "bridge", runs: [r, DONE] });
for (const r of [{ stdout: "" }, { stdout: "junk" }, ok([]), ok([5]), ok("x"), FAILS.automation1743, FAILS.odd, FAILS.timedOut, FAILS.tooBig, ok([big])]) await add("tapback", { chat_id: 5, message: MG, kind: "love" }, { status: "bridge", runs: [GUID, r] });

const RICH = { chat_id: 5, text: "Happy birthday!" };
for (const args of [RICH, { ...RICH, effect: "confetti" }, { ...RICH, effect: "nope" }, { ...RICH, effect: "" }, { ...RICH, reply_to: MG }, { ...RICH, reply_to: "bad guid" }, { ...RICH, subject: "Subject" }, { ...RICH, subject: " " }, { ...RICH, subject: "two\nlines" }, { ...RICH, subject: "x".repeat(300) }, { ...RICH, subject: "x".repeat(301) }, { ...RICH, subject: 5 },
  { ...RICH, subject: "a\u0000b" }, { ...RICH, subject: "-dash" }, { chat_id: 5 }, { chat_id: 5, url: "https://example.com/a?b=c#d" }, { ...RICH, url: "https://example.com" }, { ...RICH, url: "http://example.com" }, { ...RICH, url: "ftp://x" }, { ...RICH, url: "not a url" }, { ...RICH, url: "" }, { ...RICH, url: 5 }, { ...RICH, url: "https://Example.COM:443/Path" },
  { ...RICH, url: "https://exa mple.com" }, { ...RICH, url: "https://münchen.de/ü" }, { ...RICH, url: "HTTPS://EXAMPLE.COM" }, { ...RICH, url: "https://example.com/-x" }, { ...RICH, format: [{ start: 0, length: 5, styles: ["bold"] }] }, { ...RICH, format: [{ start: 0, length: 15, styles: ["bold", "italic", "bold"] }] }, { ...RICH, format: [{ start: 0, length: 16, styles: ["bold"] }] },
  { ...RICH, format: [{ start: -1, length: 2, styles: ["bold"] }] }, { ...RICH, format: [{ start: 0, length: 0, styles: ["bold"] }] }, { ...RICH, format: [{ start: 0, length: 2, styles: [] }] }, { ...RICH, format: [{ start: 0, length: 2, styles: ["glow"] }] }, { ...RICH, format: [{ start: 0, length: 2 }] }, { ...RICH, format: [] }, { ...RICH, format: "bold" },
  { ...RICH, format: [null] }, { ...RICH, format: [{ start: "1", length: "2", styles: ["underline"] }] }, { ...RICH, format: [{ start: 1.5, length: 2, styles: ["bold"] }] }, { ...RICH, format: Array.from({ length: 51 }, () => ({ start: 0, length: 1, styles: ["bold"] })) }, { ...RICH, format: Array.from({ length: 50 }, () => ({ start: 0, length: 1, styles: ["bold"] })) },
  { chat_id: 5, url: "https://example.com", format: [{ start: 0, length: 1, styles: ["bold"] }] }, { ...RICH, text: "😀 text", format: [{ start: 0, length: 2, styles: ["bold"] }] }, { ...RICH, text: "x".repeat(4001) }, { ...RICH, text: "" }, { chat_id: 5, text: null, subject: "S" }, { ...RICH, effect: "confetti", reply_to: MG, subject: "S", url: "https://example.com/x", format: [{ start: 0, length: 5, styles: ["bold", "italic"] }] },
  { chat_id: "bad", text: "t" }, {}])
  await add("sendRich", args, { status: "bridge", runs: bridge([DONE]) });
await add("sendRich", { ...RICH, url: "https://example.com" }, { status: "no-url", runs: bridge([DONE]) });
await add("sendRich", RICH, { status: "sip-on", runs: bridge([DONE]) });
await add("sendRich", RICH, { status: "bridge", runs: bridge([FAILS.timedOut]) });

for (const args of [{ action: "send", chat_id: 5, question: "Lunch?", options: ["Pizza", "Sushi"] }, { action: "send", chat_id: 5, question: "Lunch?", options: [" Pizza ", "Sushi", "-Dash"] }, { action: "send", chat_id: 5, question: "Lunch?", options: ["Only"] }, { action: "send", chat_id: 5, question: "Lunch?", options: Array.from({ length: 12 }, (_, i) => "o" + i) },
  { action: "send", chat_id: 5, question: "Lunch?", options: Array.from({ length: 13 }, (_, i) => "o" + i) }, { action: "send", chat_id: 5, question: "Lunch?", options: ["a", ""] }, { action: "send", chat_id: 5, question: "Lunch?", options: ["a", 5] }, { action: "send", chat_id: 5, question: "Lunch?", options: ["a", "b\nc"] }, { action: "send", chat_id: 5, question: "Lunch?", options: ["a", "b".repeat(100)] },
  { action: "send", chat_id: 5, question: "Lunch?", options: ["a", "b".repeat(101)] }, { action: "send", chat_id: 5, question: "Lunch?", options: "a,b" }, { action: "send", chat_id: 5, question: "Lunch?" }, { action: "send", chat_id: 5, options: ["a", "b"] }, { action: "send", chat_id: 5, question: "q".repeat(300), options: ["a", "b"] }, { action: "send", chat_id: 5, question: "q".repeat(301), options: ["a", "b"] },
  { action: "send", chat_id: 5, question: "-dash?", options: ["a", "b"] }, { action: "send", chat_id: 5, question: "a\u0000b", options: ["a", "b"] }, { action: "send", chat_id: 5, question: "Q", options: ["a", "b\u0000"] }, { action: "vote", chat_id: 5, poll: MG, option_index: 2 }, { action: "unvote", chat_id: 5, poll: MG, option_index: 1 }, { action: "vote", chat_id: 5, poll: MG, option_index: 12 },
  { action: "vote", chat_id: 5, poll: MG, option_index: 13 }, { action: "vote", chat_id: 5, poll: MG, option_index: 0 }, { action: "vote", chat_id: 5, poll: MG, option_index: "3" }, { action: "vote", chat_id: 5, poll: MG, option_index: 1.5 }, { action: "vote", chat_id: 5, poll: MG, option_index: "x" }, { action: "vote", chat_id: 5, poll: MG }, { action: "vote", chat_id: 5, poll: MG, option_index: null },
  { action: "vote", chat_id: 5, poll: "bad guid", option_index: 1 }, { action: "vote", chat_id: 5, option_index: 1 }, { action: "peek", chat_id: 5 }, { chat_id: 5 }, { action: "SEND", chat_id: 5 }, { action: "vote", chat_id: "x", poll: MG, option_index: 1 }, {}])
  await add("poll", args, { status: "bridge", runs: bridge([DONE]) });
await add("poll", { action: "vote", chat_id: 5, poll: MG, option_index: 2 }, { status: "no-url", runs: bridge([DONE]) });
await add("poll", { action: "send", chat_id: 5, question: "Q", options: ["a", "b"] }, { status: "sip-on", runs: bridge([DONE]) });
await add("poll", { action: "send", chat_id: 5, question: "Q", options: ["a", "b"] }, { status: "bridge", runs: bridge([{ stdoutJson: [] }]) });
await add("poll", { action: "send", chat_id: 5, question: "Q", options: ["a", "b"] }, { status: "bridge", runs: bridge([FAILS.automation1743]) });

for (const args of [{ chat_id: 5, message: MG, text: "New text" }, { chat_id: 5, message: MG, text: "" }, { chat_id: 5, message: MG, text: "x".repeat(4001) }, { chat_id: 5, message: MG, text: "-dash" }, { chat_id: 5, message: "bad", text: "t" }, { chat_id: 5, text: "t" }, { message: MG, text: "t" }, { chat_id: 5, message: MG, text: "a\u0000" }, { chat_id: 5, message: MG, text: 5 }, {}])
  await add("edit", args, { status: "bridge", runs: bridge([DONE]) });
await add("edit", { chat_id: 5, message: MG, text: "t" }, { status: "sip-on", runs: bridge([DONE]) });
await add("edit", { chat_id: 5, message: MG, text: "t" }, { status: JSON.stringify({ sip: "disabled", advanced_features: true, selectors: { editMessage: false, editMessageItem: false, editMessageItemTranslation: false } }), runs: bridge([DONE]) });
for (const args of [{ chat_id: 5, message: MG }, { chat_id: 5, message: "bad" }, { chat_id: 5 }, { message: MG }, {}, { chat_id: "9", message: " " + MG }]) await add("unsend", args, { status: "bridge", runs: bridge([DONE]) });
await add("unsend", { chat_id: 5, message: MG }, { status: "sip-off", runs: bridge([DONE]) });
for (const args of [{ chat_id: 5 }, { chat_id: "5" }, { chat_id: 0 }, { chat_id: "x" }, {}, { chat_id: " 7 " }]) await add("markRead", args, { status: "bridge", runs: [DONE] });
await add("markRead", { chat_id: 5 }, { status: "sip-on", runs: [DONE] });
await add("markRead", { chat_id: 5 }, { status: "bridge", runs: [{ stdout: "x" }] });
await add("markRead", { chat_id: 5 }, { status: "bridge", runs: [FAILS.chatNotFound] });
await add("markRead", { chat_id: 5 }, { status: "bridge", runs: [{ stdout: "" }], levels: { imessage: "read", mail: "off" } });

const scriptHashes = Object.fromEntries([...scriptName].map(([text, name]) => [name, { sha256: createHash("sha256").update(text).digest("hex"), length: text.length }]));
save("mac_imsg", { field, options: optionCases, words, statuses, scripts: scriptHashes, cases });

// ---- Mail
const MB = { name: "INBOX", account: "iCloud", unread: 3 };
const mailbox = (i) => ({ name: "Box" + i, account: "iCloud", unread: i });
const message = (i, extra = {}) => ({ id: 100 + i, subject: "Subject " + i, from: "a" + i + "@example.com", date: "2026-11-01T09:00:00Z", read: false, mailbox: "INBOX", account: "iCloud", ...extra });
const mails = [];
const addMail = async (...a) => mails.push(await run(...a));
const MAILOK = (value) => ({ stdoutJson: value });
const MFAILS = {
  automation1743: { code: 1, stderr: "execution error: Not authorized to send Apple events to Mail. (-1743)" }, notAuthorized: { code: 1, stderr: "not authorised to send apple events" }, notRunning: { code: 1, stderr: "Mail isn't running (-600)" }, minus600: { code: 1, stderr: "error -600" },
  other: { code: 1, stderr: "\n  Weird failure here\nmore" }, long: { code: 1, stderr: "w".repeat(300) }, empty: { code: 2 }, missing: { missing: true }, timedOut: { timedOut: true }, both: { timedOut: true, tooBig: true },
  badJson: { stdout: "not json" }, empty0: { stdout: "" }, mailboxErr: { stdoutJson: { error: "mailbox" } }, messageErr: { stdoutJson: { error: "message" } }, otherErr: { stdoutJson: { error: "weird" } }, array: { stdoutJson: [] }, num: { stdoutJson: 5 }, str: { stdoutJson: "x" },
};

// mailboxes
await addMail("mailboxes", {}, { runs: [MAILOK({ mailboxes: [mailbox(1), mailbox(2)], more: false })] });
await addMail("mailboxes", {}, { runs: [MAILOK({ mailboxes: [mailbox(1)], more: true })] });
await addMail("mailboxes", {}, { runs: [MAILOK({})] });
await addMail("mailboxes", {}, { runs: [MAILOK({ mailboxes: Array.from({ length: 30 }, (_, i) => ({ name: "Box" + i, account: "A", unread: i })), more: true })] });
await addMail("mailboxes", {}, { runs: [MAILOK({ mailboxes: [{ name: "x".repeat(2500), deep: { a: { b: { c: { d: 1 } } } } }] })] });
for (const [name, r] of Object.entries(MFAILS)) await addMail("mailboxes", {}, { runs: [r] }, { scenario: name });
await addMail("mailboxes", {}, { runs: [MAILOK({ mailboxes: [] })], levels: { imessage: "interact", mail: "read" } });
await addMail("mailboxes", {}, { runs: [MAILOK({ mailboxes: [] })], levels: { imessage: "interact", mail: "off" } });
await addMail("mailboxes", {}, { runs: [MAILOK({ mailboxes: [] })], platform: "linux" });

// mailSearch
const found = MAILOK({ messages: [message(1), message(2, { snippet: "s".repeat(2500) })], total: 2 });
for (const args of [{}, { sender: "bob" }, { sender: "  bob  " }, { subject: "invoice" }, { mailbox: "Sent" }, { account: "iCloud" }, { account: "iCloud", mailbox: "Archive" }, { account: " iCloud ", mailbox: " " }, { sender: "" }, { sender: "   " }, { sender: 5 }, { subject: ["x"] }, { mailbox: "x".repeat(200) }, { mailbox: "x".repeat(201) }, { account: "" }, { sender: "é☃" },
  { limit: 1 }, { limit: 50 }, { limit: 51 }, { limit: 0 }, { limit: "5" }, { limit: 1.5 }, { since: "2026-11-01" }, { since: "2026-11-01T09:00:00Z" }, { since: "2026-11-01T09:00:00.456Z" }, { since: "nope" }, { since: 5 }, { since: "" }, { since: null }, { before: "2026-11-30" }, { before: "2026-11-30T12:00:00Z" }, { before: "bad" }, { before: null }, { before: 5 },
  { since: "2026-10-01", before: "2026-11-01" }, { since: "Nov 1, 2026" }, { since: "2026-11-01T09:00:00+02:00" }, { since: "2026-11-01T09:00:00-0500" }, { since: "2026-11-01", before: "2026-11-01" }, { sender: "a", subject: "b", mailbox: "c", account: "d", since: "2026-01-01", before: "2027-01-01", limit: 7 }])
  await addMail("mailSearch", args, { runs: [found] });
for (const r of [MAILOK({}), MAILOK({ messages: [], total: 0 }), MAILOK({ messages: [message(1)], total: 5 }), MAILOK({ messages: [message(1), message(2), message(3)], total: 3 }), MAILOK({ messages: [message(1), message(2), message(3)], total: "9" }), MAILOK({ messages: [message(1)], total: null }), MAILOK({ messages: [message(1)], total: "x" }),
  MAILOK({ messages: Array.from({ length: 20 }, (_, i) => message(i)), total: 30 }), MAILOK({ messages: Array.from({ length: 52 }, (_, i) => ({ id: i, snippet: "p".repeat(900) })), total: 52 }), MAILOK({ messages: [{ big }], total: 1 }) ])
  await addMail("mailSearch", { limit: 5 }, { runs: [r] });
for (const [name, r] of Object.entries(MFAILS).filter(([name]) => ["automation1743", "other", "timedOut", "mailboxErr", "messageErr"].includes(name))) await addMail("mailSearch", { sender: "x" }, { runs: [r] }, { scenario: name });
await addMail("mailSearch", {}, { runs: [found], levels: { imessage: "off", mail: "read" } });
await addMail("mailSearch", {}, { runs: [found], levels: { imessage: "off", mail: "off" } });

// mailRead
const body = (n, extra = {}) => MAILOK({ id: 5, subject: "S", from: "a@b.co", to: ["x@y.co"], date: "2026-11-01T09:00:00Z", body: "b".repeat(n), bodyLength: n, ...extra });
for (const args of [{ id: 5, mailbox: "INBOX" }, { id: "5", mailbox: "INBOX" }, { id: 0, mailbox: "INBOX" }, { id: null, mailbox: "INBOX" }, { id: "", mailbox: "INBOX" }, { id: " ", mailbox: "INBOX" }, { id: true, mailbox: "INBOX" }, { id: [], mailbox: "INBOX" }, { id: [7], mailbox: "INBOX" }, { id: "x", mailbox: "INBOX" }, { id: -1, mailbox: "INBOX" }, { id: 1.5, mailbox: "INBOX" }, { id: "0x10", mailbox: "INBOX" }, { id: "1e3", mailbox: "INBOX" },
  { mailbox: "INBOX" }, { id: 5 }, { id: 5, mailbox: "" }, { id: 5, mailbox: "  " }, { id: 5, mailbox: " Sent " }, { id: 5, mailbox: 5 }, { id: 5, mailbox: "x".repeat(200) }, { id: 5, mailbox: "x".repeat(201) }, { id: 5, mailbox: "INBOX", account: "iCloud" }, { id: 5, mailbox: "INBOX", account: " iCloud " }, { id: 5, mailbox: "INBOX", account: "" },
  { id: 5, mailbox: "INBOX", account: 5 }, { id: 5, mailbox: "INBOX", account: null }, { id: 5, mailbox: "INBOX", account: "x".repeat(201) }, { id: 5, mailbox: "INBOX", max_chars: 1 }, { id: 5, mailbox: "INBOX", max_chars: 20000 }, { id: 5, mailbox: "INBOX", max_chars: 20001 }, { id: 5, mailbox: "INBOX", max_chars: 0 }, { id: 5, mailbox: "INBOX", max_chars: "100" }, { id: 5, mailbox: "INBOX", max_chars: 1.5 },
  { id: 123456789012, mailbox: "INBOX" }, { id: 1e21, mailbox: "INBOX" }])
  await addMail("mailRead", args, { runs: [body(40)] });
for (const r of [body(40), body(6000, { bodyLength: 9000 }), body(100, { bodyLength: 100 }), body(10, { bodyLength: 5 }), MAILOK({ id: 5, body: 5, bodyLength: 3 }), MAILOK({ id: 5 }), MAILOK({ id: 5, body: "x", bodyLength: "50" }), MAILOK({ id: 5, body: "x", bodyLength: null }), body(3000, { extra: { deep: { a: { b: { c: { d: 1 } } } } } }), body(2500), body(20, { attachments: Array.from({ length: 25 }, (_, i) => ({ name: "f" + i })) }), body(5, { body2: undefined, nul: null }), MAILOK({ body: "x".repeat(20000), bodyLength: 30000 })])
  await addMail("mailRead", { id: 5, mailbox: "INBOX" }, { runs: [r] });
// (An answer that is a bare text would be spread letter by letter by the JavaScript; not kept.)
for (const [name, r] of Object.entries(MFAILS).filter(([name]) => ["automation1743", "other", "missing", "messageErr"].includes(name))) await addMail("mailRead", { id: 5, mailbox: "INBOX" }, { runs: [r] }, { scenario: name });

// mailSend
const SENT = MAILOK({ ok: true });
for (const args of [{ to: ["a@b.co"], subject: "Hi", body: "Hello" }, { to: "a@b.co", subject: "Hi", body: "Hello" }, { to: "a@b.co, c@d.co", subject: "Hi", body: "Hello" }, { to: "a@b.co; c@d.co,e@f.co", subject: "Hi", body: "Hello" }, { to: ["a@b.co"], cc: ["c@d.co"], subject: "Hi", body: "Hello" }, { to: ["a@b.co"], cc: "c@d.co;e@f.co", subject: "Hi", body: "Hello" },
  { to: ["a@b.co"], cc: [], subject: "Hi", body: "Hello" }, { to: ["a@b.co"], cc: null, subject: "Hi", body: "Hello" }, { to: [" a@b.co ", ""], subject: "Hi", body: "Hello" }, { to: ["a@b.co", 5], subject: "Hi", body: "Hello" }, { to: ["a@b.co", null], subject: "Hi", body: "Hello" }, { to: [], subject: "Hi", body: "Hello" }, { to: "", subject: "Hi", body: "Hello" }, { subject: "Hi", body: "Hello" },
  { to: null, subject: "Hi", body: "Hello" }, { to: 5, subject: "Hi", body: "Hello" }, { to: {}, subject: "Hi", body: "Hello" }, { to: ["not an address"], subject: "Hi", body: "Hello" }, { to: ["a@b"], subject: "Hi", body: "Hello" }, { to: ["-a@b.co"], subject: "Hi", body: "Hello" }, { to: ["a@b.co"], cc: ["bad"], subject: "Hi", body: "Hello" },
  { to: Array.from({ length: 20 }, (_, i) => "u" + i + "@b.co"), subject: "Hi", body: "Hello" }, { to: Array.from({ length: 21 }, (_, i) => "u" + i + "@b.co"), subject: "Hi", body: "Hello" }, { to: Array.from({ length: 15 }, (_, i) => "u" + i + "@b.co"), cc: Array.from({ length: 6 }, (_, i) => "c" + i + "@b.co"), subject: "Hi", body: "Hello" },
  { to: ["a@b.co"], subject: "", body: "Hello" }, { to: ["a@b.co"], subject: "   ", body: "Hello" }, { to: ["a@b.co"], subject: 5, body: "Hello" }, { to: ["a@b.co"], body: "Hello" }, { to: ["a@b.co"], subject: "two\nlines", body: "Hello" }, { to: ["a@b.co"], subject: "cr\rlines", body: "Hello" }, { to: ["a@b.co"], subject: "x".repeat(300), body: "Hello" }, { to: ["a@b.co"], subject: "x".repeat(301), body: "Hello" },
  { to: ["a@b.co"], subject: "Hi" }, { to: ["a@b.co"], subject: "Hi", body: "" }, { to: ["a@b.co"], subject: "Hi", body: "  \n " }, { to: ["a@b.co"], subject: "Hi", body: 5 }, { to: ["a@b.co"], subject: "Hi", body: "x".repeat(50000) }, { to: ["a@b.co"], subject: "Hi", body: "x".repeat(50001) }, { to: ["a@b.co"], subject: "Hi", body: "multi\nline \"q\" & 'x' $(y) `z` \\ é☃😀" },
  { to: ["a@b.co"], subject: "  padded  ", body: "  body  " }, { to: ["A@B.CO", "a@b.co"], subject: "Hi", body: "Hello" }, { to: ["a@b.co", "c@d.co"], cc: ["a@b.co"], subject: "Hi", body: "Hello" }])
  await addMail("mailSend", args, { runs: [SENT] });
for (const [name, r] of Object.entries(MFAILS).filter(([name]) => ["automation1743", "other", "timedOut", "missing"].includes(name))) await addMail("mailSend", { to: ["a@b.co"], subject: "Hi", body: "Hello" }, { runs: [r] }, { scenario: name });
await addMail("mailSend", { to: ["a@b.co"], subject: "Hi", body: "Hello" }, { runs: [SENT], levels: { imessage: "interact", mail: "read" } });
await addMail("mailSend", { to: ["a@b.co"], subject: "Hi", body: "Hello" }, { runs: [SENT], levels: { imessage: "interact", mail: "off" } });

// mailMarkRead
for (const args of [{ id: 5, mailbox: "INBOX" }, { id: 5, mailbox: "INBOX", read: false }, { id: 5, mailbox: "INBOX", read: true }, { id: 5, mailbox: "INBOX", read: "no" }, { id: 5, mailbox: "INBOX", read: 0 }, { id: 5, mailbox: "INBOX", read: null }, { id: "7", mailbox: " INBOX ", account: " iCloud " }, { id: "x", mailbox: "INBOX" }, { id: 5 }, { id: 5, mailbox: "" }, { id: 5, mailbox: "INBOX", account: 5 }, { mailbox: "INBOX" }, { id: null, mailbox: "INBOX" }])
  await addMail("mailMarkRead", args, { runs: [MAILOK({ id: 5, read: true, other: 1 })] });
for (const r of [MAILOK({}), MAILOK({ id: 5, read: false }), MFAILS.messageErr, MFAILS.mailboxErr, MFAILS.automation1743, MFAILS.timedOut, MFAILS.missing, MFAILS.other, MFAILS.badJson]) await addMail("mailMarkRead", { id: 5, mailbox: "INBOX" }, { runs: [r] });
await addMail("mailMarkRead", { id: 5, mailbox: "INBOX" }, { runs: [MAILOK({ id: 5, read: true })], levels: { imessage: "off", mail: "read" } });

save("mac_mail", { cases: mails });

// ---- what the page asks: status, grant, set, probe, allow, summary
{
  const control = [];
  const entry = (kind, input, options, extra) => control.push({ kind, ...input, ...extra });
  const runControl = async (kind, input, options, call) => {
    const r = rig(options);
    const result = await attemptAsync(() => call(r.mac));
    const c = { kind, ...input };
    for (const key of ["levels", "platform", "status", "find", "runs", "detect"]) if (options[key] !== undefined) c[key] = options[key];
    if (c.runs) { c.runs = c.runs.slice(0, r.calls.length); if (!c.runs.length) delete c.runs; }
    const after = r.ws.state.settings.macTools;
    control.push({ ...c, calls: r.calls, seen: r.seen, opened: r.opened, released: r.released(), after, ...(result.value !== undefined ? { value: digest(result.value, 900) } : result) });
  };
  const levelsList = [LEVELS, { imessage: "off", mail: "off" }, { imessage: "read", mail: "off" }, { imessage: "off", mail: "read" }, { imessage: "read", mail: "interact" }, { imessage: "interact", mail: "off" }, { imessage: "interact", mail: "read" }];
  const permits = [{ fullDisk: true, automation: { Messages: true, Mail: true } }, { fullDisk: false, automation: { Messages: false, Mail: true } }, { fullDisk: true, automation: { Messages: "throw", Mail: false } }];
  for (const levels of levelsList)
    for (const detect of permits) await runControl("status", {}, { levels, detect, status: "bridge" }, (mac) => mac.status());
  for (const status of ["sip-on", "sip-off", "garbage"]) await runControl("status", {}, { levels: LEVELS, detect: permits[0], status }, (mac) => mac.status());
  await runControl("status", {}, { levels: LEVELS, detect: permits[0], find: false }, (mac) => mac.status());
  await runControl("status", {}, { levels: { imessage: "read", mail: "off" }, detect: permits[1], find: false }, (mac) => mac.status());
  for (const platform of ["linux", "win32"]) await runControl("status", {}, { levels: LEVELS, platform, detect: permits[0] }, (mac) => mac.status());
  await runControl("status", {}, { levels: { imessage: "bogus", mail: 5 }, detect: permits[0] }, (mac) => mac.status());
  for (const permission of ["fullDisk", "messagesAutomation", "mailAutomation", "bogus", "", null, 5, "__proto__", "toString", "FULLDISK"])
    for (const detect of permits.slice(0, 2)) await runControl("grant", { permission: permission === undefined ? null : permission }, { levels: LEVELS, detect, status: "sip-on" }, (mac) => mac.grant(permission));
  await runControl("grant", { permission: "fullDisk" }, { levels: LEVELS, platform: "linux", detect: permits[0] }, (mac) => mac.grant("fullDisk"));
  await runControl("grant", { permission: "mailAutomation" }, { levels: { imessage: "off", mail: "off" }, detect: permits[0] }, (mac) => mac.grant("mailAutomation"));
  for (const [tool, level] of [["imessage", "off"], ["imessage", "read"], ["imessage", "interact"], ["mail", "off"], ["mail", "read"], ["mail", "interact"], ["bogus", "read"], ["", "read"], [null, "read"], [5, "read"], ["toString", "read"], ["mail", "READ"], ["mail", ""], ["mail", null], ["mail", 5], ["imessage", "bogus"]]) await runControl("set", { tool, level }, { levels: { imessage: "read", mail: "off" }, detect: permits[1] }, (mac) => mac.set(tool, level));
  await runControl("set", { tool: "mail", level: "interact" }, { levels: LEVELS, platform: "linux", detect: permits[1] }, (mac) => mac.set("mail", "interact"));
  await runControl("set", { tool: "mail", level: "off" }, { levels: LEVELS, platform: "linux", detect: permits[1] }, (mac) => mac.set("mail", "off"));
  await runControl("set", { tool: "imessage", level: "interact" }, { levels: undefined ?? { imessage: "off", mail: "off" }, detect: permits[0], status: "bridge" }, (mac) => mac.set("imessage", "interact"));
  // The automation probe, with the default check: one fixed script, its arguments in the JSON.
  for (const app of ["Messages", "Mail", "Calendar", ""])
    for (const launchFlag of [false, true, undefined])
      for (const r of [{ stdout: "ok\n" }, { stdout: " ok " }, { stdout: "OK" }, { stdout: "" }, { code: 1, stderr: "-1743" }, { timedOut: true }, { missing: true }]) {
        const rg = rig({ runs: [r] });
        const value = await rg.mac.probe(app, launchFlag === undefined ? {} : { launch: launchFlag });
        control.push({ kind: "probe", app, launch: launchFlag ?? null, runs: [r], calls: rg.calls, value });
      }
  // Whether a tool's level allows what a call needs.
  for (const levels of [...levelsList, { imessage: "bogus", mail: 5 }])
    for (const platform of ["darwin", "linux"])
      for (const tool of ["imessage", "mail"])
        for (const needed of ["read", "interact"]) {
          const rg = rig({ levels, platform });
          control.push({ kind: "allow", tool, needed, levels, platform, ...(await attemptAsync(() => rg.mac.allow(tool, needed))) });
        }
  for (const platform of ["darwin", "linux", "win32", "headless"]) {
    const rg = rig({ platform });
    control.push({ kind: "summary", platform, value: rg.mac.summary(), levels: rg.mac.levels(), level: [rg.mac.level("imessage"), rg.mac.level("mail")] });
  }
  save("mac_control", { cases: control });
}

// ---- the tool list (mactools.mjs MacTools.tools), by what decides it
{
  const out = [];
  const hashed = (value) => { const text = JSON.stringify(value); return { "@digest": createHash("sha256").update(text).digest("hex"), length: text.length }; };
  const shown = (tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters, skipPermission: tool.skipPermission, family: tool.family, readOnly: tool.readOnly, sourceMeta: tool.sourceMeta });
  const turns = [
    { chat: {}, run: {} }, { chat: { helper: true }, run: {} }, { chat: {}, run: { scheduleId: 1 } }, { chat: {}, run: { scheduleId: 0 } }, { chat: {}, run: { panelId: "p" } }, { chat: {}, run: { taskId: "t" } }, { chat: {}, run: { workflowRunId: "w" } }, { chat: {}, run: { proactive: true } },
    { chat: {}, run: { upkeep: true } }, { chat: {}, run: { inbox: { unattended: true } } }, { chat: {}, run: { scheduleId: null } }, { chat: { helper: true }, run: { scheduleId: 2 } }, { chat: {}, run: undefined },
  ];
  const settingsList = [{}, { backgroundSync: { mac: { imessage: "deny" } } }, { backgroundSync: { mac: { mail: "deny" } } }, { backgroundSync: { mac: { imessage: "deny", mail: "deny" } } }, { sourceRecordTypes: { mac: { imessage: ["chat"], mail: ["message", "mailbox"] } } }];
  const levelsList = [LEVELS, { imessage: "off", mail: "off" }, { imessage: "read", mail: "off" }, { imessage: "off", mail: "read" }, { imessage: "read", mail: "interact" }, { imessage: "interact", mail: "read" }, { imessage: "interact", mail: "off" }];
  const list = (levels, status, turn, settings, platform = "darwin") => {
    const r = rig({ levels, status, settings, platform });
    return r.mac.tools({ id: "pip" }, turn.chat, turn.run, { stopped: false }, {}).map(shown);
  };
  for (const levels of levelsList) for (const status of ["bridge", "no-url", "sip-on", "sip-off", "garbage"]) {
    const value = list(levels, status, turns[0], settingsList[0]);
    out.push({ levels, status, turn: 0, settings: 0, names: value.map((t) => t.name), full: hashed(value) });
  }
  turns.forEach((turn, t) => settingsList.forEach((settings, s) => {
    if (t === 0 && s === 0) return;
    const value = list(LEVELS, "bridge", turn, settings);
    out.push({ levels: LEVELS, status: "bridge", turn: t, settings: s, names: value.map((x) => x.name), full: hashed(value) });
  }));
  out.push({ platform: "linux", levels: LEVELS, status: "bridge", turn: 0, settings: 0, names: [], full: hashed(list(LEVELS, "bridge", turns[0], settingsList[0], "linux")) });
  // The catalog of every tool lists the bridge tools only where this Mac's levels let imsg be asked.
  const catalog = (levels, status) => {
    const r = rig({ levels, status });
    return r.mac.tools({ id: "pip" }, {}, {}, {}, { catalog: true }).map(shown);
  };
  for (const levels of [{ imessage: "off", mail: "off" }, { imessage: "read", mail: "off" }, { imessage: "interact", mail: "interact" }])
    for (const status of ["bridge", "no-url", "sip-on"]) {
      const value = catalog(levels, status);
      out.push({ catalog: true, levels, status, names: value.map((t) => t.name), full: hashed(value) });
    }
  save("mac_tools", { turns, settings: settingsList, cases: out });
}

// ---- link/device.mjs: the table and the small functions
{
  const d = await load("link/device.mjs");
  const text = JSON.stringify(d.DEVICE_TOOLS);
  const sources = [undefined, null, 5, "x", [], {}, { alarms: "read" }, { alarms: "interact", calendar: "read", reminders: "interact", homekit: "read", contacts: "read", health: "interact", location: "interact", photos: "read", music: "interact", mail: "read", messages: "read" },
    { location: "interact", mail: "interact", messages: "interact" }, { mail: "read", messages: "read" }, { alarms: "bogus", calendar: null, health: "READ" }, { alarms: "off", calendar: "off" }, { alarms: "read", unknown: "interact" }, { location: "read" }, { toString: "read" }]
    .map((input) => ({ input: input === undefined ? "@undefined" : input, value: d.cleanSources(input) }));
  const names = [...d.DEVICE_TOOLS.map((t) => t.name), "nope", "", null, undefined, 5, "phone_alarm_create "].map((name) => ({ name: name === undefined ? "@undefined" : name, alarm: d.isAlarmTool(name), apple: d.isAppleDeviceTool(name) }));
  save("device", { tools: { sha256: createHash("sha256").update(text).digest("hex"), length: text.length, count: d.DEVICE_TOOLS.length }, sources, names, constants: { sources: d.DEVICE_SOURCES, levels: d.DEVICE_LEVELS } });
}
Date.now = realNow;
