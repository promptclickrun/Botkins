import { AppState, Platform } from "react-native";
import { homeView } from "../../link-host/apple-home.mjs";
import { HOME_ACTIONS, homeKit, type HomeAction, type HomeCharacteristic, type HomeControlRequest, type HomeKitNative, type HomeSetRequest, type HomeSnapshot, type HomeSnapshotRequest } from "../../modules/botkins-home";
import type { Access } from "./access";
import { checkArgs, DeviceError, optBool, optNumber, reqString, type Args } from "./args";
import type { RunContext } from "./run";
import { argsOf, type PhoneToolName } from "./tools";

const unavailable: Access = { state: "unavailable", reason: "Apple Home isn't available in this build." };

/** Whether this binary's native module has the v2 methods. Reads no Home data. */
export function homeV2Available(): boolean {
  const native = homeKit as HomeKitNative | null;
  return Platform.OS === "ios" && !!native && typeof native.snapshot === "function" && typeof native.runScene === "function" && typeof native.setValue === "function";
}

export async function homeAccess(request = false): Promise<Access> {
  if (Platform.OS !== "ios" || !homeKit) return unavailable;
  try {
    const state = request && AppState.currentState === "active" ? await homeKit.request() : await homeKit.status();
    return state === "unavailable" ? unavailable : { state };
  } catch { return unavailable; }
}

// Only acknowledge execution after HomeKit readback. Never send the inventory, accessory
// identifiers, characteristic values or native errors back over the Link.
export async function requestHomeControl(raw: unknown, context: RunContext) {
  const args = checkArgs(raw, argsOf("phone_home_control"));
  const id = context.askId;
  const valid = () => AppState.currentState === "active" && !context.signal?.aborted && context.isCurrent?.() === true;
  const native = homeKit;
  if (Platform.OS !== "ios" || !native || !id || !context.attended || !context.deviceId || context.deviceId !== args.deviceId || !valid()) {
    throw new DeviceError("The Apple Home request is no longer active on the selected iPhone.");
  }
  const power = optBool(args, "power");
  const brightness = optNumber(args, "brightness", { min: 0, max: 100 });
  if ((brightness === undefined) === (power === undefined) || (brightness !== undefined && !Number.isInteger(brightness))) {
    throw new DeviceError("Give power on or off, or brightness as a whole percent, not both.");
  }
  const name = (key: string) => {
    const value = reqString(args, key, 100).trim();
    if (!value || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)) throw new DeviceError("Use the exact name from Apple Home.");
    return value;
  };
  const request: HomeControlRequest = {
    id, accessory: name("accessory"),
    ...(args.room !== undefined && { room: name("room") }),
    ...(args.home !== undefined && { home: name("home") }),
    ...(power !== undefined ? { power } : { brightness: brightness! }),
  };
  const revoke = () => native.cancel(id);
  context.signal?.addEventListener("abort", revoke, { once: true });
  try {
    if (valid() && await native.requestControl(request) && valid()) return { status: "applied" };
  } catch { /* Native errors may contain private accessory or room names. */ }
  finally { context.signal?.removeEventListener("abort", revoke); }
  throw new DeviceError("Apple Home couldn't verify that change. Check the accessory and room names before trying again.");
}

// ---- v2: discovery, live readings, scenes and typed controls.
// Ids are HomeKit's own UUIDs, scoped home > accessory > service > characteristic on the phone. Every
// native answer is rebuilt from an allowlist here, so a stray native field, diagnostic or non-scalar
// value never reaches the Link. No cameras, credentials, pairing or setup codes exist in this path.

const HOME_ID = /^[a-zA-Z0-9._:-]{1,128}$/;
const UNITS = new Set(["celsius", "fahrenheit", "percent", "arcdegrees", "seconds", "lux", "ppm", "ugm3"]);
const ERRORS = new Set(["unreachable", "unavailable", "timeout", "failed"]);
const BAD_TEXT = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
const BAD_TEXT_ALL = new RegExp(BAD_TEXT.source, "g");
const MAX_LIMIT = 50;

function homeId(args: Args, key: string, required: boolean): string | undefined {
  const value = args[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || !HOME_ID.test(value)) throw new DeviceError("Use the exact `" + key + "` from phone_home_list. Never a name.");
  return value;
}

function actionValue(action: unknown, value: unknown): { action: HomeAction; value: boolean | number } {
  if (!(HOME_ACTIONS as readonly unknown[]).includes(action)) throw new DeviceError("Use an action phone_home_list shows for that characteristic.");
  const act = action as HomeAction;
  if (act === "power") {
    if (typeof value !== "boolean") throw new DeviceError("Power takes true or false.");
    return { action: act, value };
  }
  if (typeof value !== "number" || !Number.isFinite(value)) throw new DeviceError("That action takes a number.");
  if ((act === "brightness" || act === "position") && !Number.isInteger(value)) throw new DeviceError("Use a whole percent.");
  if (act !== "targetTemperature" && (value < 0 || value > (act === "hue" ? 360 : 100))) throw new DeviceError("That value is out of range.");
  return { action: act, value };
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new DeviceError("Apple Home returned an unreadable answer.");
  const clean = value.replace(BAD_TEXT_ALL, "").trim().slice(0, 256);
  if (!clean) throw new DeviceError("Apple Home returned an unreadable answer.");
  return clean;
}
const ref = (value: unknown) => {
  if (typeof value !== "string" || !HOME_ID.test(value)) throw new DeviceError("Apple Home returned an unreadable answer.");
  return value;
};
const list = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new DeviceError("Apple Home returned an unreadable answer.");
  return value;
};
const named = (item: any) => ({ id: ref(item?.id), name: text(item?.name) });

function characteristic(raw: any, live: boolean): HomeCharacteristic {
  if (typeof raw?.readable !== "boolean" || typeof raw?.writable !== "boolean") throw new DeviceError("Apple Home returned an unreadable answer.");
  const out: HomeCharacteristic = { id: ref(raw.id), type: text(raw.type), readable: raw.readable, writable: raw.writable };
  if (raw.writable && (HOME_ACTIONS as readonly unknown[]).includes(raw.action)) out.action = raw.action;
  if (UNITS.has(raw.unit)) out.unit = raw.unit;
  for (const key of ["min", "max", "step"] as const) if (typeof raw[key] === "number" && Number.isFinite(raw[key])) out[key] = raw[key];
  if (!live) return out;
  if (raw.error != null) out.error = ERRORS.has(raw.error) ? raw.error : "unavailable";
  else if (raw.readable && (typeof raw.value === "boolean" || (typeof raw.value === "number" && Number.isFinite(raw.value)))) out.value = raw.value;
  else if (raw.readable && typeof raw.value === "string" && !BAD_TEXT.test(raw.value) && raw.value.length <= 256) out.value = raw.value;
  return out;
}

function snapshotOf(raw: unknown, request: HomeSnapshotRequest): HomeSnapshot {
  const { live, offset, limit } = request;
  const input = raw as { homes?: unknown; nextOffset?: unknown } | null;
  let count = 0;
  const homes = list(input?.homes).map((home: any) => ({
    ...named(home),
    rooms: list(home.rooms).map(named),
    scenes: list(home.scenes).map(named),
    accessories: list(home.accessories).map((accessory: any) => {
      if (++count > limit || typeof accessory?.reachable !== "boolean") throw new DeviceError("Apple Home returned an unreadable answer.");
      return {
        ...named(accessory),
        ...(accessory.roomId != null && { roomId: ref(accessory.roomId) }),
        reachable: accessory.reachable,
        services: list(accessory.services).map((service: any) => ({
          ...named(service), type: text(service.type),
          characteristics: list(service.characteristics).map((c) => characteristic(c, live)),
        })),
      };
    }),
  }));
  const next = input?.nextOffset;
  if (next != null && (!Number.isSafeInteger(next) || (next as number) <= offset)) throw new DeviceError("Apple Home returned an unreadable answer.");
  return { homes: homeView(homes, request, live), ...(next != null && { nextOffset: next as number }) };
}

/**
 * One v2 call. Arguments are checked before anything native runs, including status. Then: the current
 * request, attended, on this iPhone, with the app in front. Before the call iOS access may still be
 * loading on a cold start (the native side restores a previously granted manager without prompting);
 * after it, access must read back as granted and the request must still be current.
 */
async function homeCall<R, T>(tool: PhoneToolName, raw: unknown, context: RunContext, build: (args: Args, id: string) => R, call: (native: Required<HomeKitNative>, request: R) => Promise<T>): Promise<T> {
  const args = checkArgs(raw, argsOf(tool));
  const id = context.askId;
  const native = homeKit as Required<HomeKitNative> | null;
  const current = () => !context.signal?.aborted && context.isCurrent?.() === true && AppState.currentState === "active";
  if (!homeV2Available() || !native || !id || !context.attended || !context.deviceId || context.deviceId !== args.deviceId || !current()) {
    throw new DeviceError("The Apple Home request is no longer active on the selected iPhone. Keep Botkins open there.");
  }
  const request = build(args, id);
  const state = () => native.status().catch(() => "unavailable" as const);
  const before = await state();
  if ((before !== "granted" && before !== "undetermined") || !current()) throw new DeviceError("Apple Home access isn't available on the selected iPhone right now.");
  const revoke = () => native.cancel(id);
  context.signal?.addEventListener("abort", revoke, { once: true });
  try {
    const result = await call(native, request);
    if (current() && await state() === "granted" && current()) return result;
  } catch { /* Native errors may carry private names. */ }
  finally { context.signal?.removeEventListener("abort", revoke); }
  throw new DeviceError(tool === "phone_home_list" || tool === "phone_home_status"
    ? "Apple Home couldn't read that. Keep Botkins open on the selected iPhone and try again."
    : "Apple Home couldn't verify that change. Check phone_home_status before trying again.");
}

function readHome(tool: "phone_home_list" | "phone_home_status") {
  const live = tool === "phone_home_status";
  return (raw: unknown, context: RunContext) => homeCall(tool, raw, context, (args, id) => {
    const scope = { homeId: homeId(args, "homeId", false), roomId: homeId(args, "roomId", false), accessoryId: homeId(args, "accessoryId", false) };
    const offset = optNumber(args, "offset", { min: 0 }) ?? 0;
    const limit = optNumber(args, "limit", { min: 1, max: MAX_LIMIT }) ?? MAX_LIMIT;
    if (!Number.isSafeInteger(offset) || !Number.isInteger(limit)) throw new DeviceError("`offset` and `limit` are whole numbers.");
    return { id, ...Object.fromEntries(Object.entries(scope).filter(([, v]) => v !== undefined)), offset, limit, live };
  }, async (native, request) => snapshotOf(await native.snapshot(request), request));
}

// The native confirmation stays on this phone. Bound the lifetime to one
// attended Link ask and fail closed on overflow. An old outcome cannot be
// presented to another bot, another phone, or under a changed grant.
type Applied = { status: "applied" };
type HomeAttempt = {
  target: string;
  expires: number;
  grant: RunContext["grant"];
  submitted: boolean;
  conflict?: true;
  inspected: boolean;
  result: Promise<Applied>;
};
const attempts = new Map<string, HomeAttempt>();

function currentHome(context: RunContext): boolean {
  return context.attended === true && !context.signal?.aborted && context.isCurrent?.() === true &&
    AppState.currentState === "active" && (!context.at || Date.now() < context.at + 150_000);
}

function exactReading(snapshot: HomeSnapshot, request: HomeSetRequest) {
  function only<T extends { id: string }>(rows: T[] | undefined, id: string) {
    const found = rows?.filter(r => r.id === id);
    return found?.length === 1 ? found[0] : undefined;
  }
  const home = only(snapshot.homes, request.homeId);
  const device = only(home?.accessories, request.accessoryId);
  const service = only(device?.services, request.serviceId);
  const field = only(service?.characteristics, request.characteristicId);
  return !snapshot.nextOffset && device?.reachable && field?.readable && field.writable && !field.error &&
    field.action === request.action && field.value === request.value;
}

async function changeOnce(native: Required<HomeKitNative>, request: HomeSetRequest, context: RunContext, attempt: HomeAttempt): Promise<Applied> {
  try {
    if (typeof native.setVerified === "function") {
      const receipt = await native.setVerified(request);
      if (receipt && receipt.verified === true && receipt.id === request.id && receipt.homeId === request.homeId &&
        receipt.accessoryId === request.accessoryId && receipt.serviceId === request.serviceId &&
        receipt.characteristicId === request.characteristicId && receipt.action === request.action &&
        receipt.value === request.value) return { status: "applied" };
      // false can be the result of cancelling a check during a disconnect.
      // A conflicting acknowledgment stays unresolved even across reconnect.
      if (receipt !== false) attempt.conflict = true;
    } else if (await native.setValue(request) === true) {
      // Earlier v2 binaries already guarantee fresh HomeKit readback.
      return { status: "applied" };
    }
  } catch {
    return inspectSetting(native, request, context);
  }
  throw new Error("unverified");
}

async function inspectSetting(native: Required<HomeKitNative>, request: HomeSetRequest, context: RunContext): Promise<Applied> {
  // Delivery was uncertain. Inspect only the desired state with the
  // original consent. The submitted write id is retired by the native gate.
  const read = { id: "verify-" + request.id, homeId: request.homeId, accessoryId: request.accessoryId, live: true, limit: 1, offset: 0 };
  const revoke = () => native.cancel(read.id);
  if (!currentHome(context) || await native.status() !== "granted" || !currentHome(context)) throw new Error("unavailable");
  context.signal?.addEventListener("abort", revoke, { once: true });
  try {
    const state = snapshotOf(await native.snapshot(read), read);
    if (currentHome(context) && exactReading(state, request)) return { status: "applied" };
  } finally {
    context.signal?.removeEventListener("abort", revoke);
  }
  throw new Error("unverified");
}

async function setHome(raw: unknown, context: RunContext): Promise<Applied> {
  const args = checkArgs(raw, argsOf("phone_home_set"));
  const id = context.askId;
  const stale = () => new DeviceError("That change is no longer active on the selected iPhone.");
  if (!id || !context.deviceId || context.deviceId !== args.deviceId || !currentHome(context) || !homeV2Available()) throw stale();
  const request: HomeSetRequest = {
    id, homeId: homeId(args, "homeId", true)!, accessoryId: homeId(args, "accessoryId", true)!,
    serviceId: homeId(args, "serviceId", true)!, characteristicId: homeId(args, "characteristicId", true)!,
    ...actionValue(args.action, args.value),
  };
  const key = JSON.stringify([context.host, id]);
  const target = JSON.stringify([context.deviceId, context.agent, context.chat, context.at, context.homeCheck, request]);
  const now = Date.now();
  for (const [old, entry] of attempts) if (entry.expires <= now) attempts.delete(old);
  const prior = attempts.get(key);
  if (prior) {
    if (prior.target !== target || prior.grant?.sources !== context.grant?.sources || prior.grant?.limits !== context.grant?.limits) throw stale();
    if (context.inspectHome && prior.submitted && !prior.inspected) {
      prior.inspected = true;
      prior.result = prior.result.catch(error => {
        // A fast reconnect can arrive before the first call has settled.
        if (prior.conflict) throw error;
        return homeCall("phone_home_set", raw, context, () => request, native => inspectSetting(native, request, context));
      });
    }
    const result = await prior.result;
    if (!currentHome(context) || await homeKit?.status() !== "granted" || !currentHome(context)) throw stale();
    return result;
  }
  if (context.inspectHome) throw stale();
  if (attempts.size >= 256) throw new DeviceError("Apple Home is busy. Try again later.");
  const result = Promise.resolve().then(async () => {
    if (!currentHome(context)) throw stale();
    if (context.approveHome && !await context.approveHome()) throw new DeviceError("That request wasn't authorized on this phone.");
    return homeCall("phone_home_set", raw, context, () => request, native => {
      attempt.submitted = true;
      return changeOnce(native, request, context, attempt);
    });
  });
  const attempt: HomeAttempt = { target, grant: context.grant, expires: now + 155_000, submitted: false, inspected: false, result };
  attempts.set(key, attempt);
  return result;
}

export const homeTools = {
  phone_home_list: readHome("phone_home_list"),
  phone_home_status: readHome("phone_home_status"),
  phone_home_run_scene: (raw: unknown, context: RunContext) => homeCall("phone_home_run_scene", raw, context,
    (args, id) => ({ id, homeId: homeId(args, "homeId", true)!, sceneId: homeId(args, "sceneId", true)! }),
    async (native, request) => {
      if (await native.runScene(request) !== true) throw new Error("unverified");
      return { status: "applied" as const };
    }),
  phone_home_set: setHome,
};
