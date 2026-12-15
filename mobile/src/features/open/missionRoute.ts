import type { LinkState } from "@/link/client";
import type { AgentRequest } from "@/link/types";
import type { PhoneParts } from "@/state/store";
import { isNodeJobRequest } from "@/state/pushRouting";
import { hostOfId, idForHost, isScopedId, parseScopedId, SCOPED_PREFIX } from "@/state/unified";

export const MISSION_SYNC_TIMEOUT_MS = 8_000;

const MISSION_KINDS = new Set(["chat", "task", "workflow", "request"]);

export type MissionParams = { host?: string; kind?: string; id?: string; at?: string };

export type MissionTarget =
  | { readonly kind: "chat"; readonly id: string; readonly at: string | undefined }
  | { readonly kind: "task"; readonly id: string }
  | { readonly kind: "shared-task"; readonly id: string; readonly projectId?: string }
  | { readonly kind: "workflow"; readonly id: string; readonly runId: string }
  | { readonly kind: "node"; readonly id: string }
  | { readonly kind: "request"; readonly id: string; readonly chatId: string };

export type MissionParts = Partial<Pick<PhoneParts, "meta" | "chats" | "tasks" | "workflowRuns">> & {
  live?: { requests?: readonly AgentRequest[] };
};

export type MissionPoolEntry = {
  pairing: { serverId: string };
  link: LinkState;
  synced: boolean;
  parts: MissionParts;
};

export type MissionAppState = {
  booted?: boolean;
  pairing: { serverId: string } | null;
  pairings?: ReadonlyArray<{ serverId: string }>;
  unified: boolean;
  link?: LinkState;
  synced: boolean;
  parts: MissionParts;
};

export type MissionStep =
  | { readonly status: "wait" }
  | { readonly status: "fallback" }
  | { readonly status: "route"; readonly target: MissionTarget };

export type MissionSources = {
  getState: () => MissionAppState;
  subscribe: (listener: () => void) => () => void;
  getPooled: () => readonly MissionPoolEntry[];
};

export function validMissionParams(
  params: MissionParams,
): params is { host: string; kind: "chat" | "task" | "workflow" | "request"; id: string; at?: string } {
  const { host, kind, id } = params;
  return (
    typeof host === "string" &&
    host.length > 0 &&
    typeof id === "string" &&
    id.length > 0 &&
    !isScopedId(id) &&
    !id.startsWith(SCOPED_PREFIX) &&
    typeof kind === "string" &&
    MISSION_KINDS.has(kind)
  );
}

/** Switching computers disables unified view; only switch in single-host mode for a paired target. */
export function shouldSwitchMissionHost(
  host: string,
  state: Pick<MissionAppState, "pairing" | "pairings" | "unified">,
  unifiedPref: boolean,
): boolean {
  if (state.unified || unifiedPref) return false;
  if (!host || host === state.pairing?.serverId) return false;
  return Boolean(state.pairings?.some((item) => item.serverId === host));
}

function sameMissionTarget(a: MissionTarget | undefined, b: MissionTarget | undefined): boolean {
  if (!a || !b || a.kind !== b.kind || a.id !== b.id) return false;
  if (a.kind === "chat" && b.kind === "chat") return a.at === b.at;
  if (a.kind === "shared-task" && b.kind === "shared-task") return a.projectId === b.projectId;
  if (a.kind === "workflow" && b.kind === "workflow") return a.runId === b.runId;
  if (a.kind === "request" && b.kind === "request") return a.chatId === b.chatId;
  return true;
}

/** Re-scope local IDs after sync. Never fall through to an identically named item on another computer. */
export function missionRoute(
  params: MissionParams,
  primary: string | undefined,
  unified: boolean,
  parts: MissionParts,
): MissionTarget | undefined {
  if (!primary || typeof primary !== "string" || !validMissionParams(params)) return;
  const { host, kind, id, at } = params;
  if (!unified && (host !== primary || (parts.meta?.serverId && parts.meta.serverId !== host))) return;
  const key = idForHost(host, id, primary);
  if (hostOfId(key, primary) !== host) return;
  const sameHost = (item: { id: string; hostId?: string }) => !item.hostId || item.hostId === host;
  const sameScopedHost = (ref?: string) => {
    const parsed = parseScopedId(ref);
    return !parsed || parsed.hostId === host;
  };
  if (kind === "chat") {
    const chat = parts.chats?.find((c) => c.id === key && sameHost(c));
    const actionAt = typeof at === "string" && at.length > 0 ? at : undefined;
    if (chat) {
      return {
        kind,
        id: key,
        at: actionAt !== undefined && chat.inboxActions?.some((action) => action.at !== undefined && String(action.at) === actionAt) ? actionAt : undefined,
      } as const;
    }
  }
  if (kind === "task") {
    const task = parts.tasks?.find((t) => t.id === key && sameHost(t));
    if (!task) return;
    if (task.sharedReview) {
      if (task.projectId && hostOfId(task.projectId, primary) !== host) return;
      return task.projectId
        ? ({ kind: "shared-task", id: key, projectId: task.projectId } as const)
        : ({ kind: "shared-task", id: key } as const);
    }
    return { kind, id: key } as const;
  }
  if (kind === "workflow") {
    const run = parts.workflowRuns?.find((r) => r.id === key && sameHost(r));
    if (run && run.workflowId && sameScopedHost(run.workflowId)) return { kind, id: run.workflowId, runId: key } as const;
  }
  if (kind === "request") {
    const request = parts.live?.requests?.find((r) => r.id === key && sameHost(r));
    if (!request) return;
    if (isNodeJobRequest(request)) return { kind: "node", id: key } as const;
    if (request.chatId && hostOfId(request.chatId, primary) === host) return { kind, id: key, chatId: request.chatId } as const;
  }
}

/**
 * Evaluates whether a Mission Control tap can route now, must keep waiting for its own computer's
 * live sync, or should fall back to Home immediately. In unified view a peer syncing first never
 * satisfies another computer's tap, and boot-cached parts never substitute for live sync.
 */
export function resolveMissionStep(
  params: MissionParams,
  state: MissionAppState,
  pooled: readonly MissionPoolEntry[] = [],
): MissionStep {
  if (!validMissionParams(params)) return { status: "fallback" };
  const { host } = params;
  const primary = state.pairing?.serverId;
  if (!primary) return state.booted ? { status: "fallback" } : { status: "wait" };

  if (state.unified) {
    const entry = pooled.find((item) => item.pairing.serverId === host);
    if (!entry || entry.link === "revoked") return { status: "fallback" };
    if (!entry.synced) return { status: "wait" };
    if (entry.parts.meta?.serverId && entry.parts.meta.serverId !== host) return { status: "fallback" };
    const hostTarget = missionRoute(params, primary, true, entry.parts);
    if (!hostTarget) return { status: "fallback" };
    if (!state.synced) return { status: "wait" };
    const storeTarget = missionRoute(params, primary, true, state.parts);
    if (!sameMissionTarget(hostTarget, storeTarget)) return { status: "wait" };
    return { status: "route", target: hostTarget };
  }

  if (host !== primary || state.link === "revoked") return { status: "fallback" };
  if (!state.synced) return { status: "wait" };
  const target = missionRoute(params, primary, false, state.parts);
  return target ? { status: "route", target } : { status: "fallback" };
}

/** Waits (up to `ms`) for the target computer's live sync and resolves its route, or `undefined` on miss/timeout/abort. */
export function waitForMissionTarget(
  params: MissionParams,
  sources: MissionSources,
  ms = MISSION_SYNC_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<MissionTarget | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  const check = () => resolveMissionStep(params, sources.getState(), sources.getPooled());
  const first = check();
  if (first.status === "route") return Promise.resolve(first.target);
  if (first.status === "fallback" || ms <= 0) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (target: MissionTarget | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop();
      signal?.removeEventListener("abort", onAbort);
      resolve(target);
    };
    const onAbort = () => finish(undefined);
    const timer = setTimeout(() => finish(undefined), ms);
    const stop = sources.subscribe(() => {
      const next = check();
      if (next.status === "route") finish(next.target);
      else if (next.status === "fallback") finish(undefined);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    const again = check();
    if (again.status === "route") finish(again.target);
    else if (again.status === "fallback") finish(undefined);
  });
}
