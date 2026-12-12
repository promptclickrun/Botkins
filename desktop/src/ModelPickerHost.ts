import { createContext } from "react";
import { memberTeam } from "./teamAccess";
import type { PickerAccess, PickerDefaults } from "./shared/modelPicker";
import type { State } from "./types";

export const ModelPickerState = createContext<State | undefined>(undefined);

export function pickerHost(state?: State, itemHost?: string) {
  const remote = state?.remote;
  const hostId = remote?.unified ? itemHost ?? remote.settingsHost ?? "local" : undefined;
  const other = !!hostId && hostId !== "local";
  const host = other ? remote?.unifiedHosts?.find((row) => row.id === hostId) : remote?.using;
  const context = other ? state?.modelPickerHosts?.[hostId] : undefined;
  const me = !other && state ? memberTeam(state)?.me : undefined;
  const member = !!(host?.member || me || context?.memberId);
  const agents = context?.agents ?? me?.role.perms.agents;
  const today = context?.today ?? me?.role.perms.today;
  const access: PickerAccess = {
    member, memberId: context?.memberId ?? me?.memberId,
    manage: !member || !!agents?.includes("manage"), chat: !member || !!agents?.includes("chat"),
    routine: !member || !!today?.some((action) => action === "create" || action === "manage"),
    capabilities: host ? host.capabilities ?? [] : undefined,
  };
  const settings: PickerDefaults | undefined = other ? context?.defaults : state?.settings;
  const online = other ? !!context && host?.state === "online" : !host || host.state === "online";
  return { hostId, key: hostId ?? host?.id ?? itemHost ?? "local", name: host?.name ?? (hostId ? remote?.localName : undefined), settings, access, online };
}
