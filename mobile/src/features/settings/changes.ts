import { create } from "zustand";
import { type ChatPrefs, setChatPrefs, useChatPrefs } from "@/state/chatPrefs";
import { type Prefs, setPrefs, usePrefs } from "@/state/prefs";
import { type AppState, onComputerChange, showToast, useApp } from "@/state/store";
import { type Change, makeChange, restoreLatest } from "./recent";

export const useChanges = create<{ items: Change[]; saving: number }>(() => ({ items: [], saving: 0 }));
onComputerChange(() => useChanges.setState({ items: [] }));

// A synced preference may reach several computers. Undo must not pick up a different audience.
export function changeScope(state: AppState) {
  const { pairing, parts: { meta }, unified, unifiedHosts, settingsHostId } = state;
  if (!pairing || !meta || meta.serverId !== (unified ? settingsHostId ?? pairing.serverId : pairing.serverId)) return "";
  const audience = unified ? unifiedHosts.map(h => [h.id, h.memberId, h.included, h.state === "online"]) : [];
  return JSON.stringify([pairing.serverId, meta.serverId, meta.you?.kind === "member" ? meta.you.memberId : "owner", state.synced, state.link, unified, audience]);
}

function save(area: Change["area"], patch: Partial<Prefs & ChatPrefs>, undo?: Change) {
  const store = area === "chat" ? useChatPrefs : usePrefs;
  const scope = changeScope(useApp.getState());
  const change = makeChange(area, scope, store.getState(), patch);
  useChanges.setState(({ items, saving }) => ({ items: change && !undo ? [change, ...items].slice(0, 20) : items, saving: saving + 1 }));
  const current = () => !!scope && scope === changeScope(useApp.getState());
  const done = (ok: boolean, before: Prefs | ChatPrefs) => {
    // The previous edit might have failed after this one was already visible.
    const saved = ok && change && !undo ? makeChange(area, scope, before, patch) : undefined;
    useChanges.setState(({ items, saving }) => ({
      items: items.flatMap(entry => {
        if (undo) return ok && entry === undo ? [] : [entry];
        if (entry !== change) return [entry];
        return saved ? [{ ...saved, when: entry.when }] : [];
      }),
      saving: saving - 1,
    }));
    if (!ok) showToast("Couldn't save this preference on this phone.", "error");
  };
  if (area === "chat") setChatPrefs(patch, { current, done });
  else setPrefs(patch, { current, done });
}

export const changeAppearance = (patch: Partial<Prefs>) => save("appearance", patch);
export const changeChat = (patch: Partial<ChatPrefs>) => save("chat", "readAloud" in patch ? { ...patch, readAloudPicked: true } : patch);

export function undoChange(item: Change) {
  const { items, saving } = useChanges.getState();
  const current = item.area === "chat" ? useChatPrefs.getState() : usePrefs.getState();
  const patch = restoreLatest(items, item, changeScope(useApp.getState()), current);
  if (!patch || saving) return showToast("This preference has changed. Check its current value.", "error");
  save(item.area, patch, item);
}
