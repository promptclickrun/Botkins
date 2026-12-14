import { canUseProject } from "@/features/bots/projectAccess";
import type { LinkState, Pairing } from "@/link/client";
import type { Parts } from "@/link/types";
import { hostOfId, parseScopedId, scopeId } from "./unified";

export const sameComputer = (a: string, b: string) => parseScopedId(a)?.hostId === parseScopedId(b)?.hostId;

type Source = {
  pairing: Pick<Pairing, "serverId" | "member"> | null;
  synced: boolean;
  link: LinkState;
  parts: Partial<Pick<Parts, "meta" | "team" | "settings" | "projects" | "bots">>;
};

/** startProjectChat is owner-only, even when a member can view shared projects.
 * Keep the host in the saved ref even when its live routing IDs are unprefixed. */
export function liveProjectParts({ pairing, synced, link, parts }: Source) {
  if (synced && link === "online" && pairing && !pairing.member && parts.meta?.serverId === pairing.serverId) return parts;
}

function ownerProjects(parts: Source["parts"]) {
  const { meta, team, projects } = parts;
  if (!meta || meta.you?.kind === "member" || (team && "me" in team)) return [];
  return projects ?? [];
}

export function threadProjects(source: Source, unified = false) {
  const parts = liveProjectParts(source);
  if (!parts?.meta || !parts.settings) return [];
  const { meta, settings } = parts;
  return ownerProjects(parts).filter(p => hostOfId(p.id, meta.serverId) === meta.serverId).map(project => ({
    ...project, ref: scopeId(meta.serverId, project.id), hostName: unified ? meta.name : undefined, settings,
  }));
}

export function projectForBot(parts: Source["parts"] | undefined, botId: string, ref: string | null | undefined) {
  const saved = parseScopedId(ref);
  if (!saved || !parts?.settings || parts.meta?.serverId !== saved.hostId || hostOfId(botId, saved.hostId) !== saved.hostId) return;
  const bot = parts.bots?.find(b => b.id === botId);
  const project = ownerProjects(parts).find(p => sameComputer(p.id, botId) && scopeId(saved.hostId, p.id) === ref);
  return bot && project && canUseProject(parts.settings, bot, project) ? project.id : undefined;
}
