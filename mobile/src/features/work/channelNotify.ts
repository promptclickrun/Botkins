// Channel Hooks as notification destinations ("channel-notify-v1"): the plain logic the routine editor
// and the workflow step sheet share, with no React Native imports so the tests run it. The same rules
// as desktop/src/ChannelTargetsPicker.tsx: only the owner picks, only from the conversations a
// connection already serves, and a saved destination that is no longer served is shown so it can go.
import type { ChannelNotifyDestination, ChannelNotifyTarget } from "@/link/types";

export const CHANNEL_NOTIFY = "channel-notify-v1";

/** The owner of a computer that takes channel destinations. A member never sees or sets them. */
export function canPickChannels(capabilities: string[] | undefined, member: boolean): boolean {
  return !member && !!capabilities?.includes(CHANNEL_NOTIFY);
}

export const targetKey = (t: ChannelNotifyTarget) => t.connectionId + "\u0000" + t.conversationId + "\u0000" + (t.threadId ?? "");

/** Ticks or unticks one destination. */
export function toggleChannelTarget(list: ChannelNotifyTarget[], dest: ChannelNotifyTarget): ChannelNotifyTarget[] {
  const key = targetKey(dest);
  return list.some((t) => targetKey(t) === key)
    ? list.filter((t) => targetKey(t) !== key)
    : [...list, { connectionId: dest.connectionId, conversationId: dest.conversationId, ...(dest.threadId ? { threadId: dest.threadId } : {}) }];
}

/** The saved destinations a connection no longer serves: they are skipped at send time. */
export function goneTargets(value: ChannelNotifyTarget[], destinations: ChannelNotifyDestination[]): ChannelNotifyTarget[] {
  const known = new Set(destinations.map(targetKey));
  return value.filter((t) => !known.has(targetKey(t)));
}

const KIND_NAMES: Record<string, string> = { telegram: "Telegram", imessage: "iMessage", slack: "Slack", discord: "Discord" };
export const kindName = (kind: string) => KIND_NAMES[kind] ?? kind;

/** What a routine saves: nothing when unchanged on an edit, null to clear, else the list. */
export function channelsToSave(value: ChannelNotifyTarget[], saved: ChannelNotifyTarget[] | undefined, isNew: boolean): { notifyChannels?: ChannelNotifyTarget[] | null } {
  if (isNew) return value.length ? { notifyChannels: value } : {};
  const before = new Set((saved ?? []).map(targetKey));
  const after = new Set(value.map(targetKey));
  const same = before.size === after.size && [...before].every((k) => after.has(k));
  if (same) return {};
  return { notifyChannels: value.length ? value : null };
}

/** One line for a routine's row: "Telegram · Alice, grp-1". */
export function channelsLine(value: ChannelNotifyTarget[], destinations: ChannelNotifyDestination[]): string {
  if (!value.length) return "None";
  const names = value.map((t) => destinations.find((d) => targetKey(d) === targetKey(t))?.display ?? t.conversationId);
  return names.length <= 2 ? names.join(", ") : `${names[0]}, ${names[1]} +${names.length - 2}`;
}
