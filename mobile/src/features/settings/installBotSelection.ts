import type { InstallBots, Parts } from "@/link/types";
import { parseScopedId, SCOPED_PREFIX } from "@/state/unified";

export type InstallChoice = { host?: string; item?: string; bots: InstallBots };
export type InstallCapability = "install-bots-v1" | "plugins-v1" | "hooks-v1" | "hooks-market-v1";

// Unified keeps a scoped id for display. Role grants and install calls use this computer's own ids.
export function installBotSelection(host: string | undefined, parts: Partial<Parts>, choice?: InstallChoice, item?: string, capability: InstallCapability = "install-bots-v1") {
  const nativeId = (id: string) => {
    if (!id.startsWith(SCOPED_PREFIX)) return id;
    const scoped = parseScopedId(id);
    return scoped && scoped.hostId === host ? scoped.rawId : undefined;
  };
  const sameHost = !!host && (!parts.meta?.serverId || parts.meta.serverId === host);
  const supported = sameHost && parts.meta?.capabilities.includes(capability);
  const role = parts.team && "me" in parts.team ? parts.team.me.role : undefined;
  const allowAll = sameHost && ((!role && parts.meta?.you?.kind !== "member") || role?.bots === "all");
  const available = (parts.bots ?? []).flatMap(bot => {
    const id = nativeId(bot.id);
    if (!sameHost || !id || (bot.hostId && bot.hostId !== host) || (!allowAll && !role?.bots.includes(id))) return [];
    return [{ bot, id }];
  });
  const selected = choice?.host === host && choice?.item === item ? choice?.bots : undefined;
  const allowed = new Set(available.map(row => row.id));
  const ids = Array.isArray(selected) ? selected.map(nativeId).filter(id => id !== undefined) : [];
  const stale = selected === "all" ? !allowAll : !!selected && (ids.length !== selected.length || ids.some(id => !allowed.has(id)));
  const all = selected === "all" && allowAll;
  const bots: InstallBots | undefined = supported && !stale && selected?.length ? (all ? "all" : ids) : undefined;
  return { supported, available, allowAll, all, stale, bots, ids };
}
