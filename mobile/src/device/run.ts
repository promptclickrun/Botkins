// Runs one phone tool for a bot and turns the outcome into an answer. It never throws.
import type { DeviceAnswer } from "@/link/types";
import { loadDevicePrefs, useDevicePrefs } from "@/state/devicePrefs";
import { DeviceError } from "./args";
import { alarmTools } from "./alarms";
import { approvedAgendaPage } from "./agenda";
import { calendarTools } from "./calendar";
import { contactsTools } from "./contacts";
import { healthTools } from "./health";
import { locationTools } from "./location";
import { mailTools } from "./mail";
import { confirmOnce, grantFor } from "./policy";
import type { DeviceSource } from "@/link/types";
import { musicTools } from "./music";
import { photosTools } from "./photos";
import { allows, HOME_V2_TOOLS, isAppleSource, type PhoneToolName, SOURCE_NAMES, toolOf } from "./tools";

/** The ask's id for file transfers, and the live target for connected-only tools. */
export type RunContext = {
  chat?: string;
  homeCheck?: string;
  inspectHome?: boolean;
  approveHome?: () => Promise<boolean>;
  agenda?: { at: number; scope: string };
  grant?: { sources: object; limits: object };
  askId?: string; deviceId?: string; isCurrent?: () => boolean; host?:string; agent?:string; at?:number; attended?:boolean; signal?: AbortSignal; confirmDelete?: (summary: string) => Promise<boolean> };
type Runner = (args: unknown, context: RunContext) => Promise<unknown>;
const reminder = (name: keyof typeof import("./reminders").reminderTools): Runner =>
  async (args, context) => (await import("./reminders")).reminderTools[name](args, context);

/** Every tool's runner, by name. tests/device.test.ts checks each name in DEVICE_TOOLS has one. */
export const RUNNERS: Record<PhoneToolName, Runner> = { ...alarmTools, ...calendarTools, ...contactsTools, ...healthTools, ...locationTools, ...photosTools, ...musicTools, ...mailTools,
  phone_messages_compose: async (args, context) => (await import("./messages")).composeMessage(args, context),
  phone_home_control: async (args, context) => (await import("./home")).requestHomeControl(args, context),
  phone_home_list: async (args, context) => (await import("./home")).homeTools.phone_home_list(args, context),
  phone_home_status: async (args, context) => (await import("./home")).homeTools.phone_home_status(args, context),
  phone_home_run_scene: async (args, context) => (await import("./home")).homeTools.phone_home_run_scene(args, context),
  phone_home_set: async (args, context) => (await import("./home")).homeTools.phone_home_set(args, context),
  phone_reminder_lists: reminder("phone_reminder_lists"),
  phone_reminders: reminder("phone_reminders"),
  phone_reminder_get: reminder("phone_reminder_get"),
  phone_reminder_create: reminder("phone_reminder_create"),
  phone_reminder_update: reminder("phone_reminder_update"),
  phone_reminder_delete: reminder("phone_reminder_delete"),
};

export async function runDeviceTool(tool: string, args: unknown, context: RunContext = {}): Promise<DeviceAnswer> {
  const spec = toolOf(tool);
  try {
    const run = spec && RUNNERS[tool as PhoneToolName];
    if (!spec || !run) return { ok: false, error: "This phone has no tool named " + String(tool).slice(0, 60) + ". Botkins on the phone may need an update." };
    // The computer's list of tools can be behind: this phone's own switch decides.
    await loadDevicePrefs();
    if (!allows(useDevicePrefs.getState().sources, spec.source, spec.level)) {
      const on = useDevicePrefs.getState().sources[spec.source];
      return { ok: false, error: SOURCE_NAMES[spec.source] + (on ? " is set to read only on this phone." : " is off on this phone.") };
    }
    // Apple Home v2 needs its own explicit grant; an older control-only grant never allows discovery.
    const homeV2 = () => useDevicePrefs.getState().homekitV2 === true;
    if (HOME_V2_TOOLS.includes(tool) && !homeV2()) throw new DeviceError("Apple Home discovery and controls aren't allowed on this phone.");
    const {sources, limits}=useDevicePrefs.getState();
    if (isAppleSource(spec.source) && (!context.host || !context.agent || !context.deviceId || !context.askId || !context.at || !context.isCurrent || !context.signal || context.attended !== true)) {
      throw new DeviceError("This action needs a current iPhone request from an authorized bot.");
    }
    const active = () => !context.signal?.aborted && useDevicePrefs.getState().sources === sources && useDevicePrefs.getState().limits === limits && (!HOME_V2_TOOLS.includes(tool) || homeV2()) && (context.isCurrent?.() ?? true);
    const request = { ...context, isCurrent: active, grant: { sources, limits } };
    const check = async (source: DeviceSource, level: string) => {
      const grant = grantFor(sources,limits,context.host,context.agent,source,level);
      if (!grant.allowed || !active()) return false;
      if (!grant.ask) return true;
      if (tool === "phone_calendar_events" && approvedAgendaPage(args, request)) return true;
      if (!context.attended || !context.host || !context.agent || !context.at || !context.askId || !context.isCurrent) return false;
      const remaining = context.at + (spec.hands ? 150000 : 45000) - Date.now();
      return await confirmOnce(context.agent, tool, source, args, remaining) && active();
    };
    // For a repeated Home ask the confirmation and write form one operation.
    // The setter invokes the check once, before any native call.
    if (tool === "phone_home_set") request.approveHome = () => check(spec.source, spec.level);
    else if (!await check(spec.source, spec.level)) throw new DeviceError("That request wasn't authorized on this phone.");
    if (spec.source === "messages" && (args as { contact?:string })?.contact && !await check("contacts","read")) throw new DeviceError("Contact access is off. Leave the recipient blank for manual entry.");
    if(!active())throw new DeviceError('This phone request ended.');
    const result = await run(args, request);
    if (!active()) throw new DeviceError("This phone request ended.");
    return { ok: true, result: result ?? null, ...(tool === "phone_home_set" && context.homeCheck && { homeCheck: context.homeCheck }) };
  } catch (error) {
    // Only sentences written for a bot go back; anything else could carry what a tool read.
    return { ok: false, error: error instanceof DeviceError ? error.message : (spec ? SOURCE_NAMES[spec.source] + " on the phone" : "The phone") + " couldn't do that just now." };
  }
}
