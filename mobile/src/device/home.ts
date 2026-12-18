import { AppState, Platform } from "react-native";
import { homeKit, type HomeControlRequest } from "../../modules/botkins-home";
import type { Access } from "./access";
import { checkArgs, DeviceError, optBool, optNumber, reqString } from "./args";
import type { RunContext } from "./run";
import { argsOf } from "./tools";

const unavailable: Access = { state: "unavailable", reason: "Apple Home isn't available in this build." };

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
  const valid = () => !context.signal?.aborted && context.isCurrent?.() === true;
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
