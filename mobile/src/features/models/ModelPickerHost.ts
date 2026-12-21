import { useApp } from "@/state/store";
import { hostView, pooledEntries } from "@/state/link";
import { can } from "@/state/team";
import type { PickerAccess } from "../../../../desktop/src/shared/modelPicker";

/** Read the item's computer, including when Settings points to a different team. */
export function usePickerHost(itemHost?: string) {
  const unified = useApp((s) => s.unified);
  const id = useApp((s) => (s.unified && (itemHost || s.settingsHostId)) || s.pairing?.serverId);
  const meta = useApp((s) => unified ? hostView(id ?? "").parts.meta : s.parts.meta);
  const settings = useApp((s) => unified ? hostView(id ?? "").parts.settings : s.parts.settings);
  const team = useApp((s) => unified ? hostView(id ?? "").parts.team : s.parts.team);
  const live = useApp((s) => unified ? pooledEntries().some((h) => h.pairing.serverId === id && h.synced && h.link === "online") : s.synced && s.link === "online");
  const access: PickerAccess = {
    member: meta?.you?.kind === "member", memberId: meta?.you?.kind === "member" ? meta.you.memberId : undefined,
    manage: can({ meta, team }, "agents", "manage"), chat: can({ meta, team }, "agents", "chat"),
    routine: can({ meta, team }, "today", "create") || can({ meta, team }, "today", "manage"),
    capabilities: meta?.capabilities ?? [],
  };
  return { id, settings, access, voice: can({ meta, team }, "chats", "voice"), live: !!id && !!meta && live, unified };
}
