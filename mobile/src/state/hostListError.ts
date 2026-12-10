import { activeSettingsHostId } from "./unified";

const DISCONNECTED_ERROR = /not connected|isn't connected|can't be reached|didn't answer|no address for this computer|reply was lost|offline|disconnected|unreachable/i;

export type HostMetaInput = {
  unified: boolean;
  unifiedHosts: readonly { id: string; name: string; state: string; included: boolean }[];
  pairings: readonly { serverId: string; name?: string }[];
  pairing: { serverId: string; name?: string } | null;
  settingsHostId: string | null;
};

/** Resolves a computer's display name and whether unified mode currently marks it offline or excluded. */
export function resolveListHostMeta(
  state: HostMetaInput,
  hostId: string | null | undefined,
  fallbackName?: string,
): { name?: string; disconnected: boolean } {
  const targetId =
    hostId ??
    activeSettingsHostId({
      unified: state.unified,
      settingsHost: state.settingsHostId,
      primaryHostId: state.pairing?.serverId ?? null,
    });
  const unifiedRow = targetId ? state.unifiedHosts.find((h) => h.id === targetId) : undefined;
  const paired = targetId
    ? state.pairing?.serverId === targetId
      ? state.pairing
      : state.pairings.find((p) => p.serverId === targetId)
    : (state.pairing ?? undefined);
  const name = fallbackName?.trim() || unifiedRow?.name?.trim() || paired?.name?.trim() || undefined;
  const disconnected = state.unified ? !!unifiedRow && (!unifiedRow.included || unifiedRow.state !== "online") : false;
  return { name, disconnected };
}

/** Short error title (and optional detail) when a computer's model or provider list fails to load. */
export function hostListErrorMessage(
  error: string,
  computerName?: string,
  disconnected = false,
  kind: "models" | "providers" = "models",
): { title: string; text?: string } {
  const name = computerName?.trim();
  if (disconnected || DISCONNECTED_ERROR.test(error)) {
    return { title: `${name || "That computer"} isn't connected` };
  }
  return {
    title: name ? `Couldn't load ${kind} from ${name}` : `Couldn't load ${kind}`,
    text: error,
  };
}
