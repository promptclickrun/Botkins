import { cancelPhoneAlarm, listPhoneAlarms, schedulePhoneAlarm } from "@/features/alarms/phoneAlarms";
import type { DeviceLevel } from "@/link/types";
import { useDevicePrefs } from "@/state/devicePrefs";
import { ALARM_TITLE_MAX, alarmTime } from "../../link-host/phone-alarms.mjs";
import { checkArgs, DeviceError, reqString } from "./args";
import type { RunContext } from "./run";
import { allows, argsOf } from "./tools";

function guard(deviceId: unknown, level: DeviceLevel, context: RunContext) {
  return () => {
    if (!context.deviceId || deviceId !== context.deviceId || !context.isCurrent?.()) throw new DeviceError("The selected phone is no longer connected to this request.");
    if (!allows(useDevicePrefs.getState().sources, "alarms", level)) throw new DeviceError("This phone no longer allows that alarm action.");
  };
}

export const alarmTools = {
  async phone_alarm_list(raw: unknown, context: RunContext) {
    const args = checkArgs(raw, argsOf("phone_alarm_list"));
    return { alarms: await listPhoneAlarms(guard(args.deviceId, "read", context)) };
  },
  async phone_alarm_create(raw: unknown, context: RunContext) {
    const args = checkArgs(raw, argsOf("phone_alarm_create"));
    const title = reqString(args, "title", ALARM_TITLE_MAX).trim();
    const at = alarmTime(args.at);
    if (!(at > Date.now())) throw new DeviceError("Give a future ISO date and time with Z or an explicit offset.");
    const deviceId = reqString(args, "deviceId");
    return schedulePhoneAlarm(deviceId, title, at, guard(deviceId, "interact", context));
  },
  async phone_alarm_cancel(raw: unknown, context: RunContext) {
    const args = checkArgs(raw, argsOf("phone_alarm_cancel"));
    const id = reqString(args, "id", 36).toLowerCase();
    await cancelPhoneAlarm(id, guard(args.deviceId, "interact", context));
    return { id, cancelled: true };
  },
};
