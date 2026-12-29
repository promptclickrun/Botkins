// Apple Home v2 on the phone: discovery, live readings, scenes and typed controls through the real
// tool runner and HomeKit adapter. Only the native module, OS and saved prefs are stand-ins, and every
// home, room and accessory below is synthetic.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { create } from "zustand";

const load = createRequire(__filename);
function fake(path: string, exports: unknown) {
  const id = load.resolve(path);
  const mod = new Module(id);
  mod.exports = exports;
  mod.loaded = true;
  load.cache[id] = mod;
}

const app = { currentState: "active" };
const platform = { OS: "ios" };
const calls: { method: string; input: unknown }[] = [];
const cancelled: string[] = [];
let access = "granted";
let reply: unknown = null;
let during: (() => void) | undefined;
let statusCalls = 0;
const native: Record<string, unknown> = {
  status: async () => { statusCalls++; const now = access; if (access === "undetermined") access = "granted"; return now; },
  request: async () => assert.fail("a tool never requests system access"),
  requestControl: async (input: unknown) => { calls.push({ method: "requestControl", input }); return true; },
  snapshot: async (input: unknown) => { calls.push({ method: "snapshot", input }); during?.(); return reply; },
  runScene: async (input: unknown) => { calls.push({ method: "runScene", input }); during?.(); return reply; },
  setValue: async (input: unknown) => { calls.push({ method: "setValue", input }); during?.(); return reply; },
  cancel: (id: string) => { cancelled.push(id); },
};
fake("react-native", { AppState: app, Platform: platform });
fake("expo-modules-core", { requireOptionalNativeModule: (name: string) => name === "BotkinsHome" ? native : null });
fake("../src/state/keep", { readKept: async () => JSON.stringify({ v: 2, app: "allow" }), keep: async () => {} });
for (const source of ["alarms", "calendar", "contacts", "health", "location", "mail", "music", "photos"]) fake("../src/device/" + source, { [source + "Tools"]: {} });
const prefs = create<{ loaded: boolean; sources: Record<string, string>; limits: unknown[]; homekitV2?: boolean }>(() => ({ loaded: true, sources: { homekit: "interact" }, limits: [], homekitV2: true }));
fake("../src/state/devicePrefs", { useDevicePrefs: prefs, loadDevicePrefs: async () => {}, recordActivity() {} });

const { runDeviceTool } = load("../src/device/run") as typeof import("../src/device/run");
const { homeV2Available } = load("../src/device/home") as typeof import("../src/device/home");
const { HOME_V2, APPLE_ACCESS, PHONE_TOOLS, levelsOf } = load("../src/device/tools") as typeof import("../src/device/tools");

let seq = 0;
function context() {
  const id = "ask-" + ++seq;
  return { askId: id, deviceId: "iphone", host: "primary", agent: "bot", at: Date.now(), attended: true, isCurrent: () => true, signal: new AbortController().signal };
}
const run = (tool: string, args: Record<string, unknown>, ctx = context()) => runDeviceTool(tool, { deviceId: "iphone", ...args }, ctx);
const reset = (value: unknown) => { calls.length = 0; statusCalls = 0; reply = value; during = undefined; access = "granted"; app.currentState = "active"; prefs.setState({ homekitV2: true, sources: { homekit: "interact" } }); };

// Two synthetic homes, duplicate accessory names, a sensor, an unreachable lock and native junk.
const H1 = "11111111-1111-4111-8111-111111111111";
const LAMP = "22222222-2222-4222-8222-222222222222";
const SVC = "33333333-3333-4333-8333-333333333333";
const CHR = "44444444-4444-4444-8444-444444444444";
const synthetic = {
  homes: [{
    id: H1, name: "Lake House", debug: "native detail",
    rooms: [{ id: "room-a", name: "Den", serial: "x" }], scenes: [{ id: "scene-1", name: "Good Night", actions: 9 }],
    accessories: [
      { id: LAMP, name: "Lamp", roomId: "room-a", reachable: true, manufacturer: "Acme", services: [{ id: SVC, name: "Lamp", type: "lightbulb", characteristics: [
        { id: CHR, type: "power", readable: true, writable: true, action: "power", value: true },
        { id: "c-bright", type: "brightness", readable: true, writable: true, action: "brightness", value: 42, unit: "percent", min: 0, max: 100, step: 1 },
        { id: "c-secret", type: "pairing", readable: true, writable: true, action: "pair", value: { code: "123-45-678" } },
      ] }] },
      { id: "lamp-2", name: "Lamp", roomId: "room-b", reachable: true, services: [] },
      { id: "sensor", name: "Hall sensor", reachable: true, services: [{ id: "s-temp", name: "Temperature", type: "temperatureSensor", characteristics: [
        { id: "c-temp", type: "currentTemperature", readable: true, writable: false, value: 21.5, unit: "celsius", error: null },
      ] }] },
      { id: "lock", name: "Front door", reachable: false, services: [{ id: "s-lock", name: "Lock", type: "lockMechanism", characteristics: [
        { id: "c-lock", type: "targetLockState", readable: true, writable: true, action: "lock", error: "HMErrorDomain 4: Front door not reachable at 192.168.1.4" },
      ] }] },
    ],
  }],
  nextOffset: 4,
  token: "native-only",
};

test("a filtered read drops unrelated metadata before the phone answers Link", async () => {
  const target = synthetic.homes[0];
  const limited = { ...target, rooms: [...target.rooms, { id: "room-b", name: "Not requested" }], accessories: [target.accessories[0]] };
  const empty = { ...target, id: "other", name: "Not requested", accessories: [] };
  for (const tool of ["phone_home_status", "phone_home_list"]) {
    reset({ homes: [limited, empty] });
    const response = await run(tool, { accessoryId: LAMP });
    assert.equal(response.ok, true);
    const { homes } = (response as { result: any }).result;
    assert.equal(homes.length, 1);
    assert.deepEqual(homes[0].rooms, [{ id: "room-a", name: "Den" }]);
    assert.deepEqual(homes[0].scenes, []);
    assert.equal(homes[0].accessories[0].id, LAMP);
  }
});

test("v2 is offered only on a binary whose native module has the new methods", () => {
  assert.equal(HOME_V2, "device-homekit-v2");
  assert.equal(APPLE_ACCESS.homekit, "device-homekit-v1", "v1 stays the control capability");
  assert.equal(homeV2Available(), true);
  const saved = native.snapshot;
  delete native.snapshot;
  assert.equal(homeV2Available(), false, "a v1-only binary never offers v2");
  native.snapshot = saved;
  platform.OS = "android";
  assert.equal(homeV2Available(), false);
  platform.OS = "ios";
  assert.deepEqual(PHONE_TOOLS.phone_home_control.args, ["deviceId", "accessory", "room", "home", "power", "brightness"], "v1 control is unchanged");
  assert.deepEqual(levelsOf("homekit"), ["off", "read", "interact"]);
});

test("list returns allowlisted structure; status returns live typed readings with sanitized errors", async () => {
  reset(synthetic);
  const listContext = context();
  const listed = await run("phone_home_list", { offset: 0, limit: 4 }, listContext);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual(calls[0], { method: "snapshot", input: { id: listContext.askId, offset: 0, limit: 4, live: false } });
  const home = (listed as { result: any }).result.homes[0];
  assert.deepEqual(Object.keys((listed as { result: any }).result).sort(), ["homes", "nextOffset"]);
  assert.deepEqual(home.rooms, [{ id: "room-a", name: "Den" }]);
  assert.deepEqual(home.scenes, [{ id: "scene-1", name: "Good Night" }]);
  assert.deepEqual(home.accessories.map((a: any) => [a.id, a.name, a.roomId]), [[LAMP, "Lamp", "room-a"], ["lamp-2", "Lamp", "room-b"], ["sensor", "Hall sensor", undefined], ["lock", "Front door", undefined]],
    "duplicate names stay separate by id");
  assert.equal(JSON.stringify(listed).includes("Acme"), false);
  assert.equal(JSON.stringify(listed).includes("123-45-678"), false, "no pairing codes or structured values");
  const lamp = home.accessories[0].services[0].characteristics;
  assert.equal(lamp.some((c: any) => "value" in c), false, "list carries structure, not readings");
  assert.equal(lamp.find((c: any) => c.id === "c-secret").action, undefined, "unknown actions are dropped");
  assert.deepEqual(lamp[1], { id: "c-bright", type: "brightness", readable: true, writable: true, action: "brightness", unit: "percent", min: 0, max: 100, step: 1 });

  reset(synthetic);
  const statusContext = context();
  const status = await run("phone_home_status", { homeId: H1 }, statusContext);
  assert.equal(status.ok, true);
  assert.deepEqual(calls[0].input, { id: statusContext.askId, homeId: H1, offset: 0, limit: 50, live: true });
  const live = (status as { result: any }).result.homes[0].accessories;
  assert.equal(live[0].services[0].characteristics[0].value, true);
  assert.deepEqual(live[2].services[0].characteristics[0], { id: "c-temp", type: "currentTemperature", readable: true, writable: false, value: 21.5, unit: "celsius" });
  assert.deepEqual(live[3].services[0].characteristics[0], { id: "c-lock", type: "targetLockState", readable: true, writable: true, error: "unavailable" },
    "a native error becomes a fixed word, never its text; an unknown reading has no value; locks are never controllable");
  assert.equal(JSON.stringify(status).includes("192.168"), false);
});

test("read arguments are exact ids and bounded pages", async () => {
  for (const args of [{ limit: 0 }, { limit: 51 }, { limit: 2.5 }, { offset: -1 }, { homeId: "Lake House" }, { roomId: "" }, { accessoryId: "x".repeat(129) }, { name: "Lamp" }]) {
    reset(synthetic);
    const answer = await run("phone_home_list", args);
    assert.equal(answer.ok, false, JSON.stringify(args));
    assert.equal(calls.length, 0, "invalid reads never reach HomeKit");
    assert.equal(statusCalls, 0, "not even status");
  }
  reset({ homes: "nope" });
  assert.equal((await run("phone_home_status", {})).ok, false, "a malformed native answer fails closed");
});

test("scene runs and typed sets return only applied after native readback", async () => {
  reset(true);
  assert.deepEqual(await run("phone_home_run_scene", { homeId: H1, sceneId: "scene-1" }), { ok: true, result: { status: "applied" } });
  assert.deepEqual(calls[0], { method: "runScene", input: { id: "ask-" + seq, homeId: H1, sceneId: "scene-1" } });
  const target = { homeId: H1, accessoryId: LAMP, serviceId: SVC, characteristicId: CHR };
  const ok: [string, unknown][] = [["power", false], ["brightness", 0], ["position", 100], ["speed", 35.5], ["hue", 359.5], ["saturation", 10], ["targetTemperature", 21.5]];
  for (const [action, value] of ok) {
    reset(true);
    assert.deepEqual(await run("phone_home_set", { ...target, action, value }), { ok: true, result: { status: "applied" } }, action);
    assert.deepEqual(calls[0], { method: "setValue", input: { id: "ask-" + seq, ...target, action, value } });
  }
  const bad: [string, unknown][] = [["lock", true], ["lock", false], ["power", 1], ["lock", "locked"], ["brightness", 50.5], ["brightness", 101], ["position", -1], ["hue", 361], ["speed", Number.NaN], ["targetTemperature", "21"], ["mode", 1], ["pairingCode", "123"]];
  for (const [action, value] of bad) {
    reset(true);
    assert.equal((await run("phone_home_set", { ...target, action, value })).ok, false, action + " " + String(value));
    assert.equal(calls.length + statusCalls, 0, "rejected before any native call, including status");
  }
  reset(true);
  assert.equal((await run("phone_home_set", { ...target, characteristicId: undefined, action: "power", value: true })).ok, false, "every id is required");
  reset(false);
  const unverified = await run("phone_home_set", { ...target, action: "power", value: true });
  assert.equal(unverified.ok, false, "no readback, no success");
  reset(false);
  assert.equal((await run("phone_home_run_scene", { homeId: H1, sceneId: "scene-1" })).ok, false);
});

test("the explicit v2 grant, foreground, current ask and current iOS access are checked before and after native work", async () => {
  reset(synthetic);
  prefs.setState({ homekitV2: undefined });
  assert.equal((await run("phone_home_list", {})).ok, false, "an old control grant is not a discovery grant");
  assert.equal(calls.length, 0);
  prefs.setState({ homekitV2: true });

  reset(true);
  prefs.setState({ homekitV2: undefined });
  assert.equal((await run("phone_home_set", { homeId: H1, accessoryId: LAMP, serviceId: SVC, characteristicId: CHR, action: "power", value: true })).ok, false);
  assert.equal(calls.length, 0);
  reset(true);
  prefs.setState({ homekitV2: undefined });
  assert.equal((await run("phone_home_control", { accessory: "Lamp", power: true })).ok, true, "v1 control keeps working on the old grant");

  reset(synthetic);
  access = "undetermined";
  assert.equal((await run("phone_home_list", {})).ok, true, "a cold start restores the granted manager without a prompt");
  reset(synthetic);
  access = "denied";
  assert.equal((await run("phone_home_list", {})).ok, false);
  assert.equal(calls.length, 0, "denied never reaches HomeKit");

  reset(synthetic);
  app.currentState = "background";
  assert.equal((await run("phone_home_status", {})).ok, false);
  assert.equal(calls.length, 0, "never touches HomeKit from the background");

  reset(synthetic);
  during = () => { app.currentState = "background"; };
  assert.equal((await run("phone_home_status", {})).ok, false, "backgrounded during the read");

  reset(synthetic);
  during = () => { access = "denied"; };
  assert.equal((await run("phone_home_list", {})).ok, false, "iOS access withdrawn during the read");

  reset(true);
  let current = true;
  during = () => { current = false; };
  const ctx = { ...context(), isCurrent: () => current };
  assert.equal((await run("phone_home_run_scene", { homeId: H1, sceneId: "scene-1" }, ctx)).ok, false, "the ask ended while running");

  reset(true);
  const abort = new AbortController();
  during = () => abort.abort();
  const aborted = { ...context(), signal: abort.signal };
  assert.equal((await run("phone_home_set", { homeId: H1, accessoryId: LAMP, serviceId: SVC, characteristicId: CHR, action: "power", value: true }, aborted)).ok, false);
  assert.ok(cancelled.includes(aborted.askId), "an abort cancels the native command");

  reset(synthetic);
  assert.equal((await runDeviceTool("phone_home_list", { deviceId: "other-phone" }, context())).ok, false, "pinned to the asked iPhone");
  reset(synthetic);
  assert.equal((await runDeviceTool("phone_home_list", { deviceId: "iphone" }, { ...context(), attended: false })).ok, false);
});

test("the native catalog leaves out cameras, credentials and pairing, and guards writes", () => {
  const swift = (name: string) => readFileSync(join(__dirname, "../modules/botkins-home/ios", name), "utf8");
  const inventory = swift("HomeCatalog.swift");
  assert.match(inventory, /HMCharacteristicPropertyRequiresAuthorizationData/);
  assert.match(inventory, /HMServiceTypeCameraRTPStreamManagement/);
  assert.doesNotMatch(inventory + swift("BotkinsHomeModule.swift"), /HMCameraStream|HMAccessorySetupManager|addAndSetupAccessories|setupPayload|startStream/);
});

// These rules use Foundation only. Check the same Swift input validation,
// readback and one-shot dispatch on Linux builders with a Swift toolchain.
const swiftReady = process.platform === "darwin" ||
  (process.platform === "linux" && spawnSync("swiftc", ["--version"], { stdio: "ignore" }).status === 0);

function homeRules(name: string, fixture: string, output: string) {
  test(name, { skip: !swiftReady && "needs swiftc on macOS or Linux" }, () => {
    const folder = mkdtempSync(join(tmpdir(), "botkins-home-"));
    try {
      const binary = join(folder, "home");
      const ios = join(__dirname, "../modules/botkins-home/ios");
      execFileSync("swiftc", [
        join(ios, "HomeControlRules.swift"), join(ios, "HomeCatalogRules.swift"),
        join(__dirname, "fixtures", fixture), "-o", binary,
      ]);
      assert.equal(execFileSync(binary, { encoding: "utf8" }).trim(), output);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
}

homeRules("HomeCatalogRules.swift: actions, values, readback, errors, text and pages", "HomeCatalogTest.swift", "ok");
homeRules("HomeControlRules.swift: only a live request can write, and only once", "HomeControlsTest.swift",
  "Home controls: exact inputs, unique matches, cancellation, expiry, and one-shot execution passed");

const setTarget = { homeId: H1, accessoryId: LAMP, serviceId: SVC, characteristicId: CHR, action: "power", value: true };
test("the exact fresh acknowledgment is enough and concurrent duplicate delivery writes once", async () => {
  reset(synthetic);
  let writes = 0;
  native.setVerified = async (request: Record<string,unknown>) => {
    writes++;
    await Promise.resolve();
    return { ...request, verified: true };
  };
  try {
    const ctx = { ...context(), homeCheck: "only-this-ask" };
    const expected = { ok: true, result: { status: "applied" }, homeCheck: "only-this-ask" };
    const both = await Promise.all([run("phone_home_set", setTarget, ctx), run("phone_home_set", setTarget, ctx)]);
    assert.deepEqual(both, [expected, expected]);
    assert.deepEqual(await run("phone_home_set",setTarget,ctx),expected);
    assert.equal((await run("phone_home_set",{...setTarget, value:false},ctx)).ok,false);
    assert.equal((await run("phone_home_set",setTarget,{ ...ctx, agent:"other" })).ok,false);
    prefs.setState({sources:{homekit:"interact"}});
    assert.equal((await run("phone_home_set",setTarget,ctx)).ok,false,"an old answer is not valid under a different grant");
    assert.equal(writes,1);
    assert.deepEqual(calls,[],"no extra status snapshot");
  } finally { delete native.setVerified; }
});

test("a receipt for another target, value, action or operation cannot verify a change", async () => {
  reset(true);
  try {
    for (const key of ["id","homeId","accessoryId","serviceId","characteristicId","action","value","verified"]) {
      native.setVerified = async (request: object) => ({ ...request, verified:true, [key]:"different" });
      assert.equal((await run("phone_home_set",setTarget)).ok,false,key);
    }
    assert.deepEqual(calls,[]);
  } finally { delete native.setVerified; }
});

test("reconnecting distinguishes an interrupted check from a contradictory Home acknowledgment", async () => {
  const home = synthetic.homes[0];
  try {
    for (const issue of ["id", "homeId", "accessoryId", "serviceId", "characteristicId", "action", "value", "verified", "interrupted"]) {
      reset({ homes: [{ ...home, accessories: [home.accessories[0]] }] });
      let writes = 0;
      const before = new AbortController();
      const same = { ...context(), signal: before.signal, homeCheck: "check" };
      const after = { ...same, signal: new AbortController().signal, inspectHome: true };
      native.setVerified = async (request: object) => {
        writes++;
        before.abort();
        return issue === "interrupted" ? false : { ...request, verified: true, [issue]: "wrong" };
      };
      assert.equal((await run("phone_home_set", setTarget, same)).ok, false);
      const answer = await run("phone_home_set", setTarget, after);
      assert.equal(answer.ok, issue === "interrupted", issue);
      assert.deepEqual(await run("phone_home_set", setTarget, after), answer);
      assert.equal(writes, 1);
      assert.equal(calls.length, issue === "interrupted" ? 1 : 0);
    }
  } finally { delete native.setVerified; }
});

test("a quick reconnect waits for a pending acknowledgment before deciding whether to inspect", async () => {
  const home = synthetic.homes[0];
  reset({ homes: [{ ...home, accessories: [home.accessories[0]] }] });
  const before = new AbortController();
  const same = { ...context(), signal: before.signal, homeCheck: "still-waiting" };
  const after = { ...same, signal: new AbortController().signal, inspectHome: true };
  let writes = 0, joined: ReturnType<typeof run> | undefined;
  native.setVerified = async (request: object) => {
    writes++;
    before.abort();
    joined = run("phone_home_set", setTarget, after);
    await new Promise(resolve => setImmediate(resolve));
    return { ...request, verified: true, id: "another-operation" };
  };
  try {
    assert.equal((await run("phone_home_set", setTarget, same)).ok, false);
    assert.ok(joined);
    assert.equal((await joined).ok, false);
    assert.equal(writes, 1);
    assert.deepEqual(calls, []);
  } finally { delete native.setVerified; }
});

test("loss of the native response inspects exactly one live setting only while authorized", async () => {
  const home = synthetic.homes[0];
  reset({homes:[{...home,accessories:[home.accessories[0]]}]});
  let writes=0;
  native.setVerified = async () => { writes++; throw Error("lost response with a private name"); };
  try {
    const ctx=context();
    const ok=await run("phone_home_set",setTarget,ctx);
    assert.deepEqual(ok,{ok:true,result:{status:"applied"}});
    assert.equal(calls.length,1);
    const read=calls[0].input as Record<string,unknown>;
    assert.notEqual(read.id,ctx.askId,"the write id has a native cancellation tombstone");
    assert.deepEqual({...read,id:""}, {id:"",homeId:H1,accessoryId:LAMP,live:true,limit:1,offset:0});
    assert.deepEqual(await run("phone_home_set",setTarget,ctx),ok);
    assert.equal(writes,1);
    assert.equal(calls.length,1);
    assert.equal((await run("phone_home_set",{...setTarget,value:false})).ok,false,"state differs");
    reset({homes:[]});
    assert.equal((await run("phone_home_set",setTarget)).ok,false);
    const late = new AbortController();
    native.setVerified = async () => {late.abort(); throw Error("lost");};
    reset(synthetic);
    assert.equal((await run("phone_home_set",setTarget,{...context(),signal:late.signal})).ok,false);
    assert.deepEqual(calls,[],"no new work after Stop");
  } finally { delete native.setVerified; }
});
