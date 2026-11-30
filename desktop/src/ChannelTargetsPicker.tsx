// Channel Hooks as notification destinations ("channel-notify-v1"): the owner picks which approved
// conversations (a paired or allowlisted DM, or a listed group channel) a routine or a workflow
// Notification step also notifies. Shared by the routine editor and the workflow step inspector.
import { useEffect, useState } from "react";
import type { ChannelNotifyDestination, ChannelNotifyTarget, State } from "./types";

export const CHANNEL_NOTIFY_CAP = "channel-notify-v1";

const api = window.botkins;

/** Whether this view may pick channel destinations: the owner, on a computer that has them. */
export function canPickChannels(state: State): boolean {
  const using = state.remote?.using;
  if (using?.member) return false;
  if (state.team && "me" in state.team) return false;
  if (!using) return true;
  return Array.isArray(using.capabilities) && using.capabilities.includes(CHANNEL_NOTIFY_CAP);
}

export const targetKey = (t: { connectionId: string; conversationId: string; threadId?: string }) =>
  t.connectionId + "\u0000" + t.conversationId + "\u0000" + (t.threadId ?? "");

/** Toggles one destination in a list. */
export function toggleChannelTarget(list: ChannelNotifyTarget[], dest: ChannelNotifyTarget): ChannelNotifyTarget[] {
  const key = targetKey(dest);
  return list.some((t) => targetKey(t) === key)
    ? list.filter((t) => targetKey(t) !== key)
    : [...list, { connectionId: dest.connectionId, conversationId: dest.conversationId, ...(dest.threadId && { threadId: dest.threadId }) }];
}

const KIND_NAMES: Record<string, string> = { telegram: "Telegram", imessage: "iMessage", slack: "Slack", discord: "Discord" };

/** Loads the approved conversations of every connection. `hint` routes the call to a bot's computer in the unified view. */
export function useChannelDestinations(enabled: boolean, hint?: string): { list: ChannelNotifyDestination[]; loaded: boolean } {
  const [list, setList] = useState<ChannelNotifyDestination[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!enabled || typeof api?.channelNotifyDestinations !== "function") {
      setLoaded(true);
      return;
    }
    let live = true;
    api
      .channelNotifyDestinations(null, hint)
      .then((rows) => live && setList(Array.isArray(rows) ? rows : []))
      .catch(() => live && setList([]))
      .finally(() => live && setLoaded(true));
    return () => {
      live = false;
    };
  }, [enabled, hint]);
  return { list, loaded };
}

export function ChannelTargetsPicker({
  destinations,
  loaded,
  value,
  onChange,
  disabled,
}: {
  destinations: ChannelNotifyDestination[];
  loaded: boolean;
  value: ChannelNotifyTarget[];
  onChange: (next: ChannelNotifyTarget[]) => void;
  disabled?: boolean;
}) {
  const chosen = new Set(value.map(targetKey));
  const known = new Set(destinations.map(targetKey));
  const gone = value.filter((t) => !known.has(targetKey(t)));
  if (!loaded) return <p className="routine-target-note">Loading channels…</p>;
  if (!destinations.length && !gone.length)
    return <p className="routine-target-note">No approved channel conversations yet. Pair someone or list a group channel in Settings › Channels.</p>;
  return (
    <div className="routine-target-picker" role="group" aria-label="Channel destinations">
      {destinations.map((d) => (
        <label className="routine-target-row" key={targetKey(d)}>
          <input type="checkbox" disabled={disabled} checked={chosen.has(targetKey(d))} onChange={() => onChange(toggleChannelTarget(value, d))} />
          <span className="routine-target-label">
            <strong>{d.display || d.conversationId}</strong>
            <span className="routine-target-tag">{(KIND_NAMES[d.kind] ?? d.kind) + " · " + d.label}</span>
            {d.type === "group" && <small className="muted">Group</small>}
            {d.paused && <span className="routine-target-pill">Paused</span>}
          </span>
        </label>
      ))}
      {gone.length > 0 && (
        <p className="routine-target-note" role="status">
          {gone.length === 1
            ? "1 destination is no longer approved and is skipped. Untick it to clean it up."
            : `${gone.length} destinations are no longer approved and are skipped. Untick them to clean them up.`}
        </p>
      )}
      {gone.map((t) => (
        <label className="routine-target-row" key={targetKey(t)}>
          <input type="checkbox" disabled={disabled} checked onChange={() => onChange(toggleChannelTarget(value, t))} />
          <span className="routine-target-label">
            <span>{t.conversationId}</span>
            <span className="routine-target-pill">Not approved</span>
          </span>
        </label>
      ))}
    </div>
  );
}
