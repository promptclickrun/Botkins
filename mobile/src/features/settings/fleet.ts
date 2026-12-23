// Settings › Computers, the fleet: every computer the phone reaches, each with its state, role, bots,
// version and update, a summary over them, and which of them "Update all" updates. Plain logic with
// no React Native imports: tests/fleet.test.ts runs it.
import type { AppUpdate } from "@/link/types";
import { afterRestart, lastLine, type PendingRestart, restartPending, updateBusy } from "./updates";

/** "away": paired on this phone but not the one in use (unified view off), so it isn't reached. */
export type FleetState = "online" | "connecting" | "offline" | "revoked" | "away";
export type FleetRole = "Main" | "Host" | "Node host" | "Team";

export type FleetHost = {
  id: string;
  name: string;
  state: FleetState;
  /** The primary computer, or the one in use with unified view off. */
  primary?: boolean;
  /** This phone joined it as a team member: its updates are the owner's. */
  member?: boolean;
  /** Botkins that only lends its files, shell and screen to another computer's bots. */
  node?: boolean;
  bots: number;
  /** What the computer said it runs, when the phone holds its `meta`. */
  version?: string;
};

/** How an install this phone started on one computer is going. */
export type FleetResult =
  | { kind: "installing" }
  | { kind: "restarting"; pending: PendingRestart }
  | { kind: "failed"; message: string }
  | { kind: "done"; message: string };

export type FleetBadge = { label: string; tone: "warning" | "success" };

export type UnifiedStatus = { id: string; name: string; state: "online" | "connecting" | "offline" | "revoked"; primary: boolean; included: boolean; member?: boolean; bots: number };

/**
 * The computers the fleet lists. Unified view: the ones included in it. Otherwise every paired one,
 * in the person's order, with only the one in use reached.
 */
export function fleetHosts(input: {
  unified: boolean;
  unifiedHosts: readonly UnifiedStatus[];
  pairings: readonly { serverId: string; name: string; member?: true }[];
  current?: string;
  link: "online" | "connecting" | "offline" | "revoked";
  /** The `meta` the phone holds: the computer in use, or with unified view on, the one Settings is for. */
  meta?: { serverId?: string; version?: string; you?: { kind: string } };
  /** With unified view on: each joined computer's own `meta`, by id. */
  metas?: Readonly<Record<string, { version?: string } | undefined>>;
  bots: number;
  order?: readonly string[];
}): FleetHost[] {
  const versionOf = (id: string) => input.metas?.[id]?.version ?? (input.meta?.serverId === id || (!input.meta?.serverId && id === input.current) ? input.meta?.version : undefined);
  if (input.unified)
    return input.unifiedHosts
      .filter((host) => host.included)
      .map((host) => ({ id: host.id, name: host.name, state: host.state, primary: host.primary, ...(host.member && { member: true }), bots: host.bots, ...(versionOf(host.id) && { version: versionOf(host.id) }) }));
  const rank = (id: string) => {
    const at = input.order?.indexOf(id) ?? -1;
    return at < 0 ? Number.MAX_SAFE_INTEGER : at;
  };
  return [...input.pairings]
    .sort((a, b) => rank(a.serverId) - rank(b.serverId))
    .map((pairing) => {
      const current = pairing.serverId === input.current;
      const member = !!pairing.member || (current && input.meta?.you?.kind === "member");
      const version = current ? input.meta?.version : undefined;
      return {
        id: pairing.serverId,
        name: pairing.name || (member ? "Team" : "Computer"),
        state: current ? input.link : "away",
        ...(current && { primary: true }),
        ...(member && { member: true }),
        bots: current ? input.bots : 0,
        ...(version && { version }),
      };
    });
}

export function roleOf(host: FleetHost): FleetRole {
  if (host.member) return "Team";
  if (host.node) return "Node host";
  return host.primary ? "Main" : "Host";
}

export const stateLabel = (state: FleetState) =>
  state === "online" ? "Online" : state === "connecting" ? "Connecting…" : state === "revoked" ? "Removed" : state === "away" ? "Not in use" : "Offline";

export const stateTone = (state: FleetState) => (state === "online" ? "success" : state === "connecting" ? "info" : state === "revoked" ? "danger" : state === "away" ? "neutral" : "warning") as "success" | "info" | "danger" | "neutral" | "warning";

/** Its update, as one short word: only for a computer that is reached and whose updates are this phone's. */
export function updateBadge(host: FleetHost, update: AppUpdate | undefined): FleetBadge | null {
  if (host.state !== "online" || host.member || !update) return null;
  if (update.status === "available") return { label: "Update", tone: "warning" };
  if (update.status === "current") return { label: "Current", tone: "success" };
  return null;
}

/** The computers "Update all" installs on: reached, the owner's, with an update this copy can install, and nothing under way. */
export function updateAllTargets(hosts: readonly FleetHost[], updates: Readonly<Record<string, AppUpdate | undefined>>, results: Readonly<Record<string, FleetResult | undefined>> = {}): string[] {
  return hosts
    .filter((host) => {
      const update = updates[host.id];
      const result = results[host.id]?.kind;
      return host.state === "online" && !host.member && update?.status === "available" && update.canInstall && result !== "installing" && result !== "restarting";
    })
    .map((host) => host.id);
}

/** "3 of 4 online · 2 updates ready". */
export function fleetSummary(hosts: readonly FleetHost[], updates: Readonly<Record<string, AppUpdate | undefined>>): { online: number; total: number; ready: number; line: string } {
  const online = hosts.filter((host) => host.state === "online").length;
  const ready = hosts.filter((host) => updateBadge(host, updates[host.id])?.label === "Update").length;
  const parts = [online + " of " + hosts.length + " online"];
  if (ready) parts.push(ready + (ready === 1 ? " update ready" : " updates ready"));
  return { online, total: hosts.length, ready, line: parts.join(" · ") };
}

/** A row's line under its name: what it is when that says something, its bots, and its version. */
export function hostLine(host: FleetHost, update: AppUpdate | undefined): string {
  const version = update?.current ?? host.version;
  const role = roleOf(host);
  return [role === "Host" ? undefined : role, host.state === "away" ? undefined : host.bots + (host.bots === 1 ? " bot" : " bots"), version && "Botkins " + version].filter(Boolean).join(" · ");
}

/** What an install this phone started says, inline on the computer's row. */
export function resultLine(result: FleetResult | undefined): string | undefined {
  if (!result) return undefined;
  if (result.kind === "installing") return "Installing…";
  if (result.kind === "restarting") return "Restarting to install " + (result.pending.to ?? "the update") + "…";
  return result.message;
}

/** After an install call: it began (restarting), or the computer said why not. */
export function startedResult(id: string, before: AppUpdate | undefined, after: AppUpdate | undefined, now: number, error?: string): FleetResult {
  if (error && (!after || !updateBusy(after))) return { kind: "failed", message: after?.message || error };
  const from = before?.current ?? after?.current ?? "";
  const to = after?.latest ?? before?.latest;
  return { kind: "restarting", pending: { serverId: id, since: now, from, ...(to && { to }), ...(before?.last?.at && { before: before.last.at }) } };
}

/** A restarting computer answered: how its install ended, or still restarting. Gives up as the page does. */
export function settleResult(result: FleetResult | undefined, update: AppUpdate | undefined, now: number): FleetResult | undefined {
  if (!result || result.kind !== "restarting") return result;
  if (!restartPending(result.pending, result.pending.serverId, now)) return { kind: "failed", message: "The update hasn't finished yet." };
  if (!update) return result;
  const next = afterRestart(result.pending, update);
  if (!next.done) return result;
  return next.ok ? { kind: "done", message: next.text ?? "Updated." } : { kind: "failed", message: next.text ?? lastLine(update.last) ?? "The update didn't finish." };
}
