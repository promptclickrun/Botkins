// Multi-host pooling and unified state composition for the mobile app.
//
// Pure TypeScript with no React Native imports so unit tests run it directly.
// When "Operate all bots in one view" is enabled with more than one included paired computer,
// the primary computer's IDs stay raw while every other included computer's IDs are reversibly
// scoped with `rh~<encodeURIComponent(serverId)>~<rawId>`. Every merged bot, chat, request,
// task, run, project, panel, and space carries `hostId` and `hostName` metadata so the UI can
// badge them cleanly and `api` calls route directly to the right computer without switching hosts.
import type { LinkState, Pairing } from "@/link/client";
import { CHANNEL_WORK_METHODS } from "../../link-host/channel-methods.mjs";
import { AVATAR_MODEL_CAP, COMPUTER_USE_MODEL_CAP, isComputerUseSettingsCall } from "../../link-host/settings-sync.mjs";
import type {
  AgentRequest,
  BoardItem,
  Bot,
  BotTask,
  ChannelAuditEntry,
  ChannelConnection,
  ChatDetail,
  ChatSection,
  ChatSummary,
  ChildWork,
  DeviceAsk,
  Live,
  MergedSpaceSource,
  Panel,
  PanelView,
  Parts,
  ProactivePart,
  Project,
  ReasoningView,
  Run,
  RunSummary,
  Section,
  SpaceContent,
  SpaceSummary,
  Workflow,
  WorkflowActionCard,
  WorkflowRun,
} from "@/link/types";

export const SCOPED_PREFIX = "rh~";
export const MERGED_BUILTIN_PREFIX = "unified~builtin~";
export type MergeableBuiltin = "today" | "feed" | "ideas" | "goals";
const MERGEABLE_BUILTINS = new Set<string>(["today", "feed", "ideas", "goals"]);

export function mergedBuiltinSpaceId(builtin: MergeableBuiltin): string {
  return `${MERGED_BUILTIN_PREFIX}${builtin}`;
}

export function parseMergedBuiltinSpaceId(value: unknown): MergeableBuiltin | null {
  if (typeof value !== "string" || !value.startsWith(MERGED_BUILTIN_PREFIX)) return null;
  const kind = value.slice(MERGED_BUILTIN_PREFIX.length);
  return MERGEABLE_BUILTINS.has(kind) ? (kind as MergeableBuiltin) : null;
}

export const isMergedBuiltinSpaceId = (value: unknown): boolean => parseMergedBuiltinSpaceId(value) !== null;

export function isMergeableBuiltinSpace(space: Pick<SpaceSummary, "builtin" | "mine"> | undefined | null): space is Pick<SpaceSummary, "builtin" | "mine"> & { builtin: MergeableBuiltin; mine: true } {
  return !!space && space.mine === true && typeof space.builtin === "string" && MERGEABLE_BUILTINS.has(space.builtin);
}

/** Quiet note shown in a merged built-in space when one or more included computers are offline. */
export function offlineComputersNote(count: number): string | undefined {
  if (!(count > 0)) return undefined;
  return count === 1 ? "1 computer offline" : `${count} computers offline`;
}

export type UnifiedHostStatus = {
  id: string;
  name: string;
  state: LinkState;
  primary: boolean;
  included: boolean;
  member?: boolean;
  memberId?: string;
  team?: string;
  bots: number;
  /** That computer's providers revision (`revs.providers`): its models are asked again when it goes up. */
  providersRevision?: number;
};

export type PooledHostSnapshot = {
  pairing: Pairing;
  link: LinkState;
  synced: boolean;
  /** `parts` came from the boot cache and this computer hasn't synced live since launch. */
  cached?: boolean;
  parts: Partial<Parts>;
  chats: Record<string, ChatDetail | undefined>;
  running: Record<string, Run | null | undefined>;
  texts: Record<string, { stream: string; thinking: string } | undefined>;
};

/**
 * Shapes a UsageFilter for a single target computer: unscopes a matching scoped botId, maps a
 * foreign host's botId to the valid "__other_host__" sentinel so USAGE_ID never rejects "~", and
 * strips botId/group when the target computer predates usage-cost-v2.
 */
export function usageFilterForHost(
  filter: import("@/link/types").UsageFilter | undefined,
  { targetHostId, primaryId, supportsCostV2 = true }: { targetHostId?: string; primaryId?: string; supportsCostV2?: boolean },
): import("@/link/types").UsageFilter | undefined {
  if (!filter) return undefined;
  if (!supportsCostV2) {
    const out: import("@/link/types").UsageFilter = {};
    if (filter.harness) out.harness = filter.harness;
    if (filter.range) out.range = filter.range;
    return Object.keys(out).length ? out : undefined;
  }
  if (!filter.botId) return filter;
  const parsed = parseScopedId(filter.botId);
  const botHostId = parsed ? parsed.hostId : primaryId;
  const rawBotId = parsed ? parsed.rawId : filter.botId;
  if (parsed && (!targetHostId || botHostId !== targetHostId)) {
    return { ...filter, botId: "__other_host__" };
  }
  if (!parsed && primaryId && targetHostId && botHostId !== targetHostId) {
    return { ...filter, botId: "__other_host__" };
  }
  return { ...filter, botId: rawBotId };
}

/**
 * Resolves the raw botId for a target export host, returning "" when the selected bot belongs to a
 * different computer or no bot filter is active.
 */
export function exportBotIdForHost(
  botId: string | undefined,
  { exportHostId, primaryId }: { exportHostId?: string; primaryId?: string },
): string {
  if (!botId) return "";
  const parsed = parseScopedId(botId);
  const botHostId = parsed ? parsed.hostId : primaryId;
  const target = exportHostId ?? primaryId;
  if (parsed && (!target || botHostId !== target)) return "";
  if (!parsed && target && botHostId && botHostId !== target) return "";
  return parsed ? parsed.rawId : botId;
}

export function scopeId(hostId: string, rawId: string): string {
  if (!rawId || !hostId) return rawId;
  if (rawId.startsWith(SCOPED_PREFIX)) return rawId;
  return `${SCOPED_PREFIX}${encodeURIComponent(hostId).replace(/~/g, "%7E")}~${rawId}`;
}

export function parseScopedId(value: unknown): { hostId: string; rawId: string } | null {
  if (typeof value !== "string" || !value.startsWith(SCOPED_PREFIX)) return null;
  const rest = value.slice(SCOPED_PREFIX.length);
  const sep = rest.indexOf("~");
  if (sep <= 0) return null;
  try {
    const hostId = decodeURIComponent(rest.slice(0, sep));
    const rawId = rest.slice(sep + 1);
    if (!hostId || !rawId) return null;
    return { hostId, rawId };
  } catch {
    return null;
  }
}

export const isScopedId = (value: unknown): boolean => parseScopedId(value) !== null;
export const unscopeId = (value: string): string => parseScopedId(value)?.rawId ?? value;
export const hostOfId = (value: unknown, primaryId: string | null): string | null =>
  parseScopedId(value)?.hostId ?? primaryId;

export function idForHost(hostId: string, rawId: string, primaryId: string | null): string {
  return hostId === primaryId ? rawId : scopeId(hostId, rawId);
}

const optScope = (hostId: string, primaryId: string | null, id: string | null | undefined): string | undefined =>
  typeof id === "string" && id ? idForHost(hostId, id, primaryId) : undefined;

function hostNameOf(pairing: Pairing, parts: Partial<Parts>): string {
  return parts.meta?.name || pairing.name || "Computer";
}

function scopeRun<T extends RunSummary | Run>(run: T, hostId: string, primaryId: string | null): T {
  const s = (id: string) => idForHost(hostId, id, primaryId);
  const next: Record<string, unknown> = {
    ...run,
    id: s(run.id),
    chatId: s(run.chatId),
    ...(run.panelId && { panelId: s(run.panelId) }),
  };
  const full = run as Run;
  // The turn's own bot, which the computer sends on a run: a call with no caller named falls back to it.
  const own = (full as { botId?: string }).botId;
  if (own) next.botId = s(own);
  if (Array.isArray(full.steps)) {
    next.steps = full.steps.map((step) => (step.botId ? { ...step, botId: s(step.botId) } : step));
  }
  if (Array.isArray(full.reasoning)) {
    next.reasoning = full.reasoning.map((item) => (item.botId ? { ...item, botId: s(item.botId) } : item));
  }
  if (Array.isArray(full.speakers)) {
    next.speakers = full.speakers.map((id) => s(id));
  }
  if (Array.isArray(full.failures)) {
    next.failures = full.failures.map((f) => ({ ...f, botId: s(f.botId) }));
  }
  // Every list that names a bot, or the chat can't find the bot and calls it "A bot".
  for (const key of ["teamwork", "calls", "taskHandoffs"] as const) {
    const list: readonly { botId: string; fromBotId?: string; remote?: unknown }[] | undefined = full[key];
    if (!Array.isArray(list)) continue;
    // A tool that ran on a computer ("node:…") is no bot, and one asked on a third computer isn't this one's.
    next[key] = list.map((one) => ({ ...one, botId: one.botId.startsWith("node:") || one.remote ? one.botId : s(one.botId), ...(one.fromBotId && { fromBotId: s(one.fromBotId) }) }));
  }
  // The card of a handoff finds its task, and that one's chat, in the lists of the one view.
  if (Array.isArray(next.taskHandoffs)) {
    next.taskHandoffs = (next.taskHandoffs as NonNullable<Run["taskHandoffs"]>).map((one) => ({ ...one, taskId: s(one.taskId), ...(one.chatId && { chatId: s(one.chatId) }) }));
  }
  return next as T;
}

function scopeActionCard(card: WorkflowActionCard, s: (id: string) => string): WorkflowActionCard {
  return {
    ...card,
    ...(card.dispatchedChatId ? { dispatchedChatId: s(card.dispatchedChatId) } : {}),
    ...(card.dispatchedBotId ? { dispatchedBotId: s(card.dispatchedBotId) } : {}),
    ...(card.dispatch
      ? {
          dispatch: {
            ...card.dispatch,
            ...(card.dispatch.botId ? { botId: s(card.dispatch.botId) } : {}),
          },
        }
      : {}),
  };
}

function scopeChannel(conn: ChannelConnection, s: (id: string) => string, tag?: { hostId: string; hostName: string }): ChannelConnection {
  return {
    ...conn,
    id: s(conn.id),
    ...(conn.botId && !conn.botHostId ? { botId: s(conn.botId) } : {}),
    ...(tag ?? {}),
  };
}

function scopeWorkflow(wf: Workflow, s: (id: string) => string, tag?: { hostId: string; hostName: string }): Workflow {
  return {
    ...wf,
    id: s(wf.id),
    nodes: wf.nodes.map((node) => {
      if (!node.config) return node;
      const cfg = { ...node.config };
      if (typeof cfg.botId === "string" && cfg.botId) cfg.botId = s(cfg.botId);
      if (typeof cfg.chatId === "string" && cfg.chatId) cfg.chatId = s(cfg.chatId);
      if (typeof cfg.routineChatId === "string" && cfg.routineChatId) cfg.routineChatId = s(cfg.routineChatId);
      if (typeof cfg.taskId === "string" && cfg.taskId) cfg.taskId = s(cfg.taskId);
      return { ...node, config: cfg };
    }),
    ...(tag ?? {}),
  };
}

function scopeWorkflowRun(run: WorkflowRun, s: (id: string) => string, tag?: { hostId: string; hostName: string }): WorkflowRun {
  return {
    ...run,
    id: s(run.id),
    workflowId: s(run.workflowId),
    ...(tag ?? {}),
  };
}

export function scopeChatDetail(detail: ChatDetail, hostId: string, primaryId: string | null): ChatDetail {
  if (hostId === primaryId) return detail;
  const s = (id: string) => idForHost(hostId, id, primaryId);
  return {
    ...detail,
    id: s(detail.id),
    messages: detail.messages.map((m) => ({
      ...m,
      ...(m.runId && { runId: s(m.runId) }),
      ...(m.botId && { botId: s(m.botId) }),
      ...(m.steeredRunId && { steeredRunId: s(m.steeredRunId) }),
      ...(m.proactiveRunId && { proactiveRunId: s(m.proactiveRunId) }),
      ...(m.answer && { answer: { ...m.answer, runId: s(m.answer.runId), requestId: s(m.answer.requestId) } }),
      ...(m.actionCard && { actionCard: scopeActionCard(m.actionCard, s) }),
    })),
    runs: detail.runs.map((r) => scopeRun(r, hostId, primaryId)),
    ...(detail.pane && {
      pane: {
        ...detail.pane,
        active: detail.pane.active ? s(detail.pane.active) : detail.pane.active,
        panels: detail.pane.panels.map((p) => ({
          ...p,
          id: s(p.id),
          botId: s(p.botId),
          ...(p.frame && { frame: s(p.frame) }),
        })),
        ...(detail.pane.ask && {
          ask: {
            ...detail.pane.ask,
            botId: s(detail.pane.ask.botId),
            runId: s(detail.pane.ask.runId),
            ...(detail.pane.ask.panelId && { panelId: s(detail.pane.ask.panelId) }),
          },
        }),
      },
    }),
  };
}

export function scopeReasoningView(view: ReasoningView, hostId: string, primaryId: string | null): ReasoningView {
  if (hostId === primaryId) return view;
  const s = (id: string) => idForHost(hostId, id, primaryId);
  return {
    run: s(view.run),
    items: view.items.map((item) => (item.botId ? { ...item, botId: s(item.botId) } : item)),
  };
}

// Job and thread IDs belong to the chat. Its decisions, like live.requests,
// need the computer's prefix so a sibling on another computer cannot match.
function scopeWorker(row: ChildWork, s: (id: string) => string): ChildWork {
  return {
    ...row,
    chatId: s(row.chatId),
    runId: s(row.runId),
    ...(row.botId && { botId: s(row.botId) }),
    ...(row.workerBotId && { workerBotId: s(row.workerBotId) }),
    ...(row.taskId && { taskId: s(row.taskId) }),
    ...(row.requests && { requests: row.requests.map(s) }),
  };
}

export function scopePartsForHost(
  incoming: Record<string, unknown>,
  hostId: string,
  hostName: string,
  primaryId: string | null,
): Record<string, unknown> {
  const s = (id: string) => idForHost(hostId, id, primaryId);
  const tag = { hostId, hostName };
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(incoming)) {
    // This private store is available only when following a single computer.
    if (name === "improvement") continue;
    if (name === "bots" && Array.isArray(value)) {
      out.bots = (value as Bot[]).map((b) => ({
        ...b,
        id: s(b.id),
        ...(b.sectionId ? { sectionId: s(b.sectionId) } : {}),
        ...(b.access?.projects?.length
          ? { access: { ...b.access, projects: b.access.projects.map((p) => s(p)) } }
          : {}),
        ...tag,
      }));
    } else if (name === "sections" && Array.isArray(value)) {
      out.sections = (value as Section[]).map((sec) => ({ ...sec, id: s(sec.id) }));
    } else if (name === "chatSections" && Array.isArray(value)) {
      out.chatSections = (value as ChatSection[]).map((sec) => ({
        ...sec, id: s(sec.id),
        ...(sec.filters?.botIds && { filters: { ...sec.filters, botIds: sec.filters.botIds.map(s) } }),
      }));
    } else if (name === "chats" && Array.isArray(value)) {
      out.chats = (value as ChatSummary[]).map((c) => ({
        ...c,
        id: s(c.id),
        botId: s(c.botId),
        ...(c.botIds ? { botIds: c.botIds.map((id) => s(id)) } : {}),
        ...(c.sectionId ? { sectionId: s(c.sectionId) } : {}),
        ...(c.matchedSectionIds && { matchedSectionIds: c.matchedSectionIds.map(s) }),
        ...(c.projectId ? { projectId: s(c.projectId) } : {}),
        ...(c.panelId ? { panelId: s(c.panelId) } : {}),
        ...(c.forkedFrom ? { forkedFrom: { ...c.forkedFrom, chatId: s(c.forkedFrom.chatId) } } : {}),
        ...(c.last && { last: {
          ...c.last,
          ...(c.last.botId && { botId: s(c.last.botId) }),
          ...(c.last.runId && { runId: s(c.last.runId) }),
        } }),
        ...(c.schedules
          ? {
              schedules: c.schedules.map((sch) =>
                sch.deliver?.chatId
                  ? { ...sch, deliver: { ...sch.deliver, chatId: s(sch.deliver.chatId) } }
                  : sch,
              ),
            }
          : {}),
        ...tag,
      }));
    } else if (name === "runs" && Array.isArray(value)) {
      out.runs = (value as RunSummary[]).map((r) => ({ ...scopeRun(r, hostId, primaryId), ...tag }));
    } else if (name === "childWork" && Array.isArray(value)) {
      out.childWork = (value as ChildWork[]).map(row => scopeWorker(row, s));
    } else if (name === "live" && value && typeof value === "object") {
      const live = value as Live;
      const scopeMap = <V>(rec: Record<string, V> | undefined): Record<string, V> => {
        if (!rec) return {};
        const res: Record<string, V> = {};
        for (const [k, v] of Object.entries(rec)) res[s(k)] = v;
        return res;
      };
      const nextLive: Live = {
        streams: scopeMap(live.streams),
        intents: scopeMap(live.intents),
        thinking: scopeMap(live.thinking),
        speakers: Object.fromEntries(
          Object.entries(live.speakers ?? {}).map(([cid, bid]) => [s(cid), s(bid)]),
        ),
        ...(live.emotes
          ? {
              emotes: Object.fromEntries(
                Object.entries(live.emotes).map(([cid, e]) => [
                  s(cid),
                  e && typeof e === "object" ? { ...e, ...(e.botId ? { botId: s(e.botId) } : {}) } : e,
                ]),
              ),
            }
          : {}),
        ...(live.typing ? { typing: scopeMap(live.typing) } : {}),
        ...(live.compactions ? { compactions: scopeMap(live.compactions) } : {}),
        queued: scopeMap(live.queued),
        requests: (live.requests ?? []).map((r: AgentRequest) => ({
          ...r,
          id: s(r.id),
          chatId: s(r.chatId),
          botId: s(r.botId),
          ...(r.worker && { worker: { ...r.worker, parentBotId: s(r.worker.parentBotId) } }),
          ...tag,
        })),
        active: (live.active ?? []).map((cid) => s(cid)),
        ...(live.steerable ? { steerable: scopeMap(live.steerable) } : {}),
      };
      out.live = nextLive;
    } else if (name === "tasks" && Array.isArray(value)) {
      out.tasks = (value as BotTask[]).map((t) => ({
        ...t,
        id: s(t.id),
        botId: t.botId ? s(t.botId) : null,
        ...(t.orchestratorBotId ? { orchestratorBotId: s(t.orchestratorBotId) } : {}),
        ...(t.reviewerBotId ? { reviewerBotId: s(t.reviewerBotId) } : {}),
        ...(t.chatId ? { chatId: s(t.chatId) } : {}),
        ...(t.orchestrationChatId ? { orchestrationChatId: s(t.orchestrationChatId) } : {}),
        ...(t.reviewChatId ? { reviewChatId: s(t.reviewChatId) } : {}),
        ...(t.projectId ? { projectId: s(t.projectId) } : {}),
        ...(t.parentId ? { parentId: s(t.parentId) } : {}),
        ...(t.dependsOn?.length ? { dependsOn: t.dependsOn.map((id) => s(id)) } : {}),
        ...(t.runId ? { runId: s(t.runId) } : {}),
        ...tag,
      }));
    } else if (name === "workflows" && Array.isArray(value)) {
      out.workflows = (value as Workflow[]).map((wf) => scopeWorkflow(wf, s, tag));
    } else if (name === "workflowRuns" && Array.isArray(value)) {
      out.workflowRuns = (value as WorkflowRun[]).map((r) => scopeWorkflowRun(r, s, tag));
    } else if (name === "channels" && Array.isArray(value)) {
      out.channels = (value as ChannelConnection[]).map((conn) => scopeChannel(conn, s, tag));
    } else if (name === "projects" && Array.isArray(value)) {
      out.projects = (value as Project[]).map((p) => ({
        ...p,
        id: s(p.id),
        ...(p.artifacts ? { artifacts: p.artifacts.map((a) => s(a)) } : {}),
        ...scopeProjectChannel(p, s),
        ...tag,
      }));
    } else if (name === "panels" && Array.isArray(value)) {
      out.panels = (value as Panel[]).map((p) => ({
        ...p,
        id: s(p.id),
        botId: s(p.botId),
        chatId: s(p.chatId),
        ...(p.projectId ? { projectId: s(p.projectId) } : {}),
        ...(p.refreshChatId ? { refreshChatId: s(p.refreshChatId) } : {}),
        ...(p.spaceId ? { spaceId: s(p.spaceId) } : {}),
        blocks: p.blocks.map((b) => (b.type === "html" && b.frame ? { ...b, frame: s(b.frame) } : b)),
        ...tag,
      }));
    } else if (name === "projectPanels" && Array.isArray(value)) {
      out.projectPanels = (value as PanelView[]).map((p) => ({
        ...p,
        id: s(p.id),
        botId: s(p.botId),
        ...(p.chatId ? { chatId: s(p.chatId) } : {}),
        ...(p.projectId ? { projectId: s(p.projectId) } : {}),
        ...(p.refreshChatId ? { refreshChatId: s(p.refreshChatId) } : {}),
        ...(p.spaceId ? { spaceId: s(p.spaceId) } : {}),
        blocks: p.blocks.map((b) => (b.type === "html" && b.frame ? { ...b, frame: s(b.frame) } : b)),
        ...tag,
      }));
    } else if (name === "board" && Array.isArray(value)) {
      out.board = (value as BoardItem[]).map((item) => ({
        ...item,
        id: s(item.id),
        botId: s(item.botId),
        ...(item.parentGoalId ? { parentGoalId: s(item.parentGoalId) } : {}),
        ...(item.linkedRoutineIds?.length ? { linkedRoutineIds: item.linkedRoutineIds.map((rid) => s(rid)) } : {}),
        ...(item.proactiveRunId ? { proactiveRunId: s(item.proactiveRunId) } : {}),
        ...tag,
      }));
    } else if (name === "spaces" && Array.isArray(value)) {
      out.spaces = (value as SpaceSummary[]).map((sp) => ({
        ...sp,
        id: s(sp.id),
        ...(sp.apps && { apps: sp.apps.map(app => ({ ...app, id: s(app.id) })) }),
        ...(sp.projectId ? { projectId: s(sp.projectId) } : {}),
        ...tag,
      }));
    } else if (name === "proactive" && value && typeof value === "object") {
      const p = value as ProactivePart;
      const bots: ProactivePart["bots"] = {};
      for (const [bid, cfg] of Object.entries(p.bots ?? {})) {
        if (!cfg) continue;
        bots[s(bid)] = {
          ...cfg,
          ...(cfg.chatId ? { chatId: s(cfg.chatId) } : {}),
          ...(cfg.log ? { log: cfg.log.map((l) => ({ ...l, runId: s(l.runId) })) } : {}),
        };
      }
      out.proactive = { ...p, bots };
    } else if (name === "phones" && value && typeof value === "object") {
      const phones = value as NonNullable<Parts["phones"]>;
      const next: NonNullable<Parts["phones"]> = {};
      for (const [did, info] of Object.entries(phones)) {
        if (!info) continue;
        const push = info.push
          ? {
              ...info.push,
              ...(info.push.bots
                ? { bots: { mode: info.push.bots.mode, ids: (info.push.bots.ids ?? []).map((id) => s(id)) } }
                : {}),
              ...(info.push.mutedBots
                ? { mutedBots: info.push.mutedBots.map((id) => s(id)) }
                : {}),
            }
          : undefined;
        next[did] = push ? { ...info, push } : info;
      }
      out.phones = next;
    } else if (name === "asks" && Array.isArray(value)) {
      out.asks = (value as DeviceAsk[]).map((ask) => ({
        ...ask,
        id: s(ask.id),
        ...(ask.botId ? { botId: s(ask.botId) } : {}),
      }));
    } else if (name.startsWith("chat:")) {
      const cid = s(name.slice(5));
      out["chat:" + cid] = value ? scopeChatDetail(value as ChatDetail, hostId, primaryId) : value;
    } else if (name.startsWith("run:")) {
      const cid = s(name.slice(4));
      out["run:" + cid] = value ? scopeRun(value as Run, hostId, primaryId) : value;
    } else if (name.startsWith("reasoning:")) {
      const cid = s(name.slice(10));
      out["reasoning:" + cid] = value ? scopeReasoningView(value as ReasoningView, hostId, primaryId) : value;
    } else if (name.startsWith("context:")) {
      out["context:" + s(name.slice(8))] = value;
    } else if (name.startsWith("text:")) {
      const cid = s(name.slice(5));
      out["text:" + cid] = value;
    } else {
      out[name] = value;
    }
  }
  return out;
}

/**
 * Whether a pooled computer's parts go into the merged view: it synced live since launch, or it
 * shows its boot cache and wasn't revoked. A computer still connecting (or offline for now) keeps
 * its cached bots and chats in place, so a faster computer syncing first never takes them away and
 * the Home bot never jumps. A revoked one drops out: its data is no longer the phone's to show.
 */
export function isUsableHost(h: Pick<PooledHostSnapshot, "synced" | "cached" | "link">): boolean {
  return h.synced || (!!h.cached && h.link !== "revoked");
}

/**
 * Merges scoped `Parts` from every included pooled host into one unified `Partial<Parts>`.
 * Host-specific settings/meta/mcp/skills/credentials/team come from `settingsHostId` (falling back to primary).
 */
export function mergeUnifiedParts(
  hosts: PooledHostSnapshot[],
  primaryId: string | null,
  settingsHostId: string | null,
): Partial<Parts> {
  if (!hosts.length) return {};
  const target =
    hosts.find((h) => h.pairing.serverId === settingsHostId && h.synced) ??
    hosts.find((h) => h.pairing.serverId === primaryId && h.synced) ??
    hosts.find((h) => h.synced) ??
    hosts.find((h) => h.pairing.serverId === settingsHostId && isUsableHost(h)) ??
    hosts.find((h) => h.pairing.serverId === primaryId && isUsableHost(h)) ??
    hosts.find(isUsableHost) ??
    hosts[0]!;

  const merged: Partial<Parts> = { ...target.parts };
  // The Settings computer's private store is not a projection of the pooled board.
  delete merged.improvement;
  if (settingsHostId && settingsHostId !== target.pairing.serverId) {
    // A fallback host can supply general display settings, but not another computer's computer-use or avatar model controls.
    if (merged.settings) {
      const { computerUseModel: _model, realtimeComputerUse: _live, avatarModel: _avatar, ...settings } = merged.settings;
      merged.settings = settings;
    }
    if (merged.meta?.capabilities) merged.meta = { ...merged.meta, capabilities: merged.meta.capabilities.filter(name => name !== COMPUTER_USE_MODEL_CAP && name !== AVATAR_MODEL_CAP) };
  }
  const bots: Bot[] = [];
  const sections: Section[] = [];
  const chatSections: ChatSection[] = [];
  const chats: ChatSummary[] = [];
  const runs: RunSummary[] = [];
  const childWork: ChildWork[] = [];
  const tasks: BotTask[] = [];
  const workflows: Workflow[] = [];
  const workflowRuns: WorkflowRun[] = [];
  const channels: ChannelConnection[] = [];
  const projects: Project[] = [];
  const panels: Panel[] = [];
  const projectPanels: PanelView[] = [];
  const board: BoardItem[] = [];
  const spaces: SpaceSummary[] = [];
  const asks: DeviceAsk[] = [];
  const live: Live = {
    streams: {},
    intents: {},
    thinking: {},
    speakers: {},
    emotes: {},
    typing: {},
    compactions: {},
    queued: {},
    requests: [],
    active: [],
    steerable: {},
  };
  let anyProactiveEnabled = false;
  const proactiveBots: ProactivePart["bots"] = {};
  let proactiveChatMode: ProactivePart["chatMode"];
  const phones: NonNullable<Parts["phones"]> = {};
  let artifactsRev = 0;
  let hasArtifactsRev = false;
  let feedBriefRev = 0;
  let hasFeedBriefRev = false;

  for (const h of hosts) {
    if (!isUsableHost(h)) continue;
    const p = h.parts;
    if (p.phones) Object.assign(phones, p.phones);
    if (p.bots) bots.push(...p.bots);
    if (p.sections) sections.push(...p.sections);
    if (p.chatSections) chatSections.push(...p.chatSections);
    if (p.chats) chats.push(...p.chats);
    if (p.runs) runs.push(...p.runs);
    if (p.childWork) childWork.push(...p.childWork);
    if (p.tasks) tasks.push(...p.tasks);
    if (p.workflows) workflows.push(...p.workflows);
    if (p.workflowRuns) workflowRuns.push(...p.workflowRuns);
    if (p.channels) channels.push(...p.channels);
    if (p.projects) projects.push(...p.projects);
    if (p.panels) panels.push(...p.panels);
    if (p.projectPanels) projectPanels.push(...p.projectPanels);
    if (p.board) board.push(...p.board);
    if (p.spaces) spaces.push(...p.spaces);
    if (p.asks) asks.push(...p.asks);
    if (p.proactive) {
      if (p.proactive.enabled) anyProactiveEnabled = true;
      if (!proactiveChatMode && p.proactive.chatMode) proactiveChatMode = p.proactive.chatMode;
      Object.assign(proactiveBots, p.proactive.bots);
    }
    if (p.live) {
      Object.assign(live.streams, p.live.streams);
      Object.assign(live.intents, p.live.intents);
      Object.assign(live.thinking, p.live.thinking);
      Object.assign(live.speakers, p.live.speakers);
      if (p.live.emotes) Object.assign(live.emotes!, p.live.emotes);
      if (p.live.typing) Object.assign(live.typing!, p.live.typing);
      if (p.live.compactions) Object.assign(live.compactions!, p.live.compactions);
      Object.assign(live.queued, p.live.queued);
      if (p.live.steerable) Object.assign(live.steerable!, p.live.steerable);
      live.requests.push(...(p.live.requests ?? []));
      live.active.push(...(p.live.active ?? []));
    }
    if (typeof p.revs?.artifacts === "number" && Number.isFinite(p.revs.artifacts)) {
      artifactsRev += p.revs.artifacts;
      hasArtifactsRev = true;
    }
    if (typeof p.revs?.feedBrief === "number" && Number.isFinite(p.revs.feedBrief)) {
      feedBriefRev += p.revs.feedBrief;
      hasFeedBriefRev = true;
    }
  }

  chats.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  runs.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  workflowRuns.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  live.requests.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
  board.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

  // Merge built-in spaces (today/feed/ideas/goals with mine: true) across online hosts into
  // one virtual space per builtin. Never merge by name; custom spaces and other people's built-ins
  // stay separate per host. Offline hosts drop out of the merge and are reflected via offlineCount.
  const offlineHostCount = hosts.filter((h) => h.link !== "online").length;
  const mergedSpaces = mergeUnifiedSpaces(hosts, primaryId, offlineHostCount);

  merged.bots = bots;
  merged.sections = sections;
  merged.chatSections = chatSections;
  merged.chats = chats;
  merged.runs = runs;
  merged.childWork = childWork;
  merged.tasks = tasks;
  merged.workflows = workflows;
  merged.workflowRuns = workflowRuns;
  merged.channels = channels;
  merged.projects = projects;
  merged.panels = panels;
  merged.projectPanels = projectPanels;
  merged.board = board;
  merged.spaces = mergedSpaces;
  merged.asks = asks;
  merged.live = live;
  if (Object.keys(phones).length) {
    merged.phones = phones;
  }
  if (Object.keys(proactiveBots).length || anyProactiveEnabled) {
    merged.proactive = { enabled: anyProactiveEnabled, ...(proactiveChatMode && { chatMode: proactiveChatMode }), bots: proactiveBots };
  }
  if (hasArtifactsRev || hasFeedBriefRev) {
    merged.revs = {
      ...(merged.revs ?? { wiki: 0, providers: 0 }),
      ...(hasArtifactsRev ? { artifacts: artifactsRev } : {}),
      ...(hasFeedBriefRev ? { feedBrief: feedBriefRev } : {}),
    };
  }
  return merged;
}

/**
 * Deduplicates `builtin` (today/feed/ideas/goals) + `mine: true` spaces across hosts into one
 * virtual space per builtin (`unified~builtin~<kind>`). Custom spaces and other people's built-ins
 * stay per host. Offline hosts drop out of the merge; their count is tracked on `merged.offlineCount`.
 */
export function mergeUnifiedSpaces(
  hosts: PooledHostSnapshot[],
  primaryId: string | null,
  offlineHostCount?: number,
): SpaceSummary[] {
  const offlineCount = offlineHostCount ?? hosts.filter((h) => h.link !== "online").length;
  const builtinGroups = new Map<MergeableBuiltin, { entry: SpaceSummary; source: MergedSpaceSource }[]>();
  const firstSlot = new Map<MergeableBuiltin, number>();
  const out: Array<SpaceSummary | { kind: "slot"; builtin: MergeableBuiltin }> = [];

  for (const h of hosts) {
    if (!isUsableHost(h)) continue;
    const hostId = h.pairing.serverId;
    const hostName = hostNameOf(h.pairing, h.parts);
    const online = h.link === "online";
    const list = h.parts.spaces ?? [];
    for (const sp of list) {
      if (isMergeableBuiltinSpace(sp)) {
        // Offline host drops out of the merge (never blanks the space). A computer still connecting
        // with its boot cache stays in, so Today and Feed don't vanish for the first second.
        if (!online && !(h.cached && h.link === "connecting")) continue;
        const builtin = sp.builtin;
        if (!firstSlot.has(builtin)) {
          firstSlot.set(builtin, out.length);
          out.push({ kind: "slot", builtin });
        }
        const rawSpaceId = unscopeId(sp.id);
        const source: MergedSpaceSource = {
          hostId,
          hostName,
          spaceId: sp.id,
          rawSpaceId,
          rev: sp.rev ?? 0,
          online,
        };
        const listForKind = builtinGroups.get(builtin) ?? [];
        listForKind.push({ entry: sp, source });
        builtinGroups.set(builtin, listForKind);
      } else {
        out.push(sp);
      }
    }
  }

  const result: SpaceSummary[] = [];
  for (const item of out) {
    if ("kind" in item) {
      const group = builtinGroups.get(item.builtin);
      if (!group?.length) continue;
      // Prefer primary host's entry as the base metadata, otherwise first online contributor.
      const base = group.find((g) => g.source.hostId === primaryId)?.entry ?? group[0]!.entry;
      const seenHere = new Set<string>();
      const here: SpaceSummary["here"] = [];
      for (const g of group) {
        for (const p of g.entry.here ?? []) {
          const key = `${p.id}:${p.panelId ?? ""}`;
          if (!seenHere.has(key)) {
            seenHere.add(key);
            here.push(p);
          }
        }
      }
      const totalCount = group.reduce((sum, g) => sum + (g.entry.count ?? 0), 0);
      const totalChanged = Math.min(99, group.reduce((sum, g) => sum + (g.entry.changed ?? 0), 0));
      const totalRev = group.reduce((sum, g) => sum + (g.entry.rev ?? 0), 0);
      const updatedAt = Math.max(0, ...group.map((g) => g.entry.updatedAt ?? 0));
      const primaryGroup = group.find((g) => g.source.hostId === primaryId);
      const pinned = primaryGroup ? Boolean(primaryGroup.entry.pinned) : group.some((g) => g.entry.pinned);
      const ranks = group.map((g) => g.entry.pinRank).filter((r): r is number => typeof r === "number");
      const pinRank = typeof primaryGroup?.entry?.pinRank === "number" ? primaryGroup.entry.pinRank : ranks.length ? Math.min(...ranks) : undefined;
      const mergedSummary: SpaceSummary = {
        ...base,
        id: mergedBuiltinSpaceId(item.builtin),
        apps: group.every(g => g.entry.apps) ? group.flatMap(g => g.entry.apps ?? []) : undefined,
        builtin: item.builtin,
        mine: true,
        count: totalCount,
        changed: totalChanged,
        pinned,
        ...(pinned && pinRank !== undefined ? { pinRank } : { pinRank: undefined }),
        here,
        rev: totalRev,
        updatedAt,
        hostId: undefined,
        hostName: undefined,
        merged: {
          sources: group.map((g) => g.source),
          offlineCount,
        },
      };
      result.push(mergedSummary);
    } else {
      result.push(item);
    }
  }
  return result
    .map((space, index) => ({ space, index }))
    .sort((a, b) => {
      const pinDiff = Number(Boolean(b.space.pinned)) - Number(Boolean(a.space.pinned));
      if (pinDiff !== 0) return pinDiff;
      if (a.space.pinned && b.space.pinned) {
        const ra = typeof a.space.pinRank === "number" ? a.space.pinRank : Infinity;
        const rb = typeof b.space.pinRank === "number" ? b.space.pinRank : Infinity;
        if (ra !== rb) return ra - rb;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.space);
}

/**
 * Combines `spaces.read` responses from multiple hosts for a merged built-in space.
 * - Panels from all contributing hosts are kept in order and tagged with `hostId`/`hostName`.
 * - Cards (Feed/Ideas/Goals) are interleaved newest first (`createdAt` desc, tie-break `updatedAt` desc),
 *   each tagged with `hostId`/`hostName`.
 * - Failed/offline hosts are dropped quietly and counted in `offlineCount` so the space never blanks.
 */
export function combineMergedSpaceContent(
  mergedId: string,
  rev: number,
  responses: Array<{
    hostId: string;
    hostName: string;
    content?: SpaceContent;
    failed?: boolean;
  }>,
  baseOfflineCount = 0,
): SpaceContent {
  const panels: PanelView[] = [];
  const cards: BoardItem[] = [];
  const seenItems: Record<string, number> = {};
  let hasSeenItems = false;
  let seenAt = 0;
  let failedReads = 0;
  const contributing = new Set<string>();

  for (const res of responses) {
    if (res.failed || !res.content) {
      failedReads += 1;
      continue;
    }
    const c = res.content;
    if (c.seenAt > seenAt) seenAt = c.seenAt;
    if (c.seenItems) {
      hasSeenItems = true;
      for (const [itemId, at] of Object.entries(c.seenItems)) {
        seenItems[itemId] = Math.max(seenItems[itemId] ?? 0, at);
      }
    }
    const hostPanels = (c.panels ?? []).map((p) => ({
      ...p,
      hostId: p.hostId ?? res.hostId,
      hostName: p.hostName ?? res.hostName,
    }));
    const hostCards = (c.cards ?? []).map((card) => ({
      ...card,
      hostId: card.hostId ?? res.hostId,
      hostName: card.hostName ?? res.hostName,
    }));
    if (hostPanels.length > 0 || hostCards.length > 0) contributing.add(res.hostId);
    panels.push(...hostPanels);
    cards.push(...hostCards);
  }

  cards.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

  return {
    id: mergedId,
    rev,
    seenAt,
    ...(hasSeenItems && { seenItems }),
    panels,
    cards,
    offlineCount: baseOfflineCount + failedReads,
    contributingHosts: contributing.size,
  };
}

/**
 * Resolves the concrete scoped spaceId on a target host for a merged built-in space (for panel
 * creation, asking, or moving). Falls back to the host's own source spaceId if present, else
 * the first online source.
 */
export function resolveMergedSpaceTarget(
  space: SpaceSummary,
  targetHostId: string | null | undefined,
): { hostId: string; spaceId: string; rawSpaceId: string } | null {
  const sources = space.merged?.sources ?? [];
  if (!sources.length) return null;
  const picked = (targetHostId ? sources.find((s) => s.hostId === targetHostId) : undefined) ?? sources[0]!;
  return { hostId: picked.hostId, spaceId: picked.spaceId, rawSpaceId: picked.rawSpaceId };
}

/** Recursively locates the first scoped ID's hostId inside call arguments. */
export function findHostInValue(value: unknown, depth = 0): string | null {
  if (depth > 8 || value == null) return null;
  if (typeof value === "string") return parseScopedId(value)?.hostId ?? null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findHostInValue(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      const found = findHostInValue(v, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** Recursively strips the scoped prefix for a specific target host before sending over Link. */
export function unscopeValueForHost<T>(value: T, targetHostId: string, depth = 0): T {
  if (depth > 8 || value == null) return value;
  if (typeof value === "string") {
    const parsed = parseScopedId(value);
    return (parsed && parsed.hostId === targetHostId ? parsed.rawId : value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => unscopeValueForHost(item, targetHostId, depth + 1)) as unknown as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const parsedKey = parseScopedId(k);
      const nextKey = parsedKey && parsedKey.hostId === targetHostId ? parsedKey.rawId : k;
      out[nextKey] = unscopeValueForHost(v, targetHostId, depth + 1);
    }
    return out as T;
  }
  return value;
}

/** Methods that belong to the selected settings computer when no scoped ID is present. */
const PEOPLE_GRAPH_HOST_METHODS = new Set([
  "peopleList",
  "peopleRead",
  "peopleSearch",
  "peopleSave",
  "peopleMerge",
  "peopleForgetFact",
  "peopleDelete",
  "peopleErase",
  "peopleExplain",
]);

const RECIPE_DRAFT_METHODS = new Set(["market.recipeDraftPreview", "market.recipeDraftInstall", "market.recipeDraftExport"]);
const PLUGIN_METHODS = new Set([
  "plugins.marketplaces", "plugins.addMarketplace", "plugins.removeMarketplace", "plugins.refresh", "plugins.browse", "plugins.preview",
  "plugins.install", "plugins.addFolder", "plugins.configure", "plugins.setBots", "plugins.setEnabled", "plugins.update", "plugins.uninstall",
  // Shown among that computer's plugins, so they are read and changed there too.
  "piPackages.list", "piPackages.setEnabled", "piPackages.remove",
]);
export const INSTALL_METHODS = new Set([
  "saveSkill", "skills.upload", "addSkillFolderAt", "market.skillInstall", "market.packInstall",
  "saveMcpServer", "importMcpServers", "mcpCatalog.add", "mcpCatalog.addMail",
]);
/** Standalone hooks ("hooks-v1") and Market hooks ("hooks-market-v1"): the owner's, on the computer Settings is for. A command's text is never a route. */
export const HOOK_METHODS = new Set(["hooks.list", "hooks.create", "hooks.update", "hooks.setEnabled", "hooks.remove", "hooks.test", "hooks.runs"]);
export const HOOK_MARKET_METHODS = new Set(["market.catalog", "market.hookPreview", "market.hookInstall"]);
export const WALLET_PROFILE_METHODS = new Set(["walletProfile", "walletSaveProfile"]);
export const SHOP_WALLET_METHODS = new Set(["shopWalletStatus", "shopWalletAction"]);
/** Image generation's provider, key, model, address and test picture ("image-gen-v1") are the Settings computer's own. "Try again" follows its chat. */
export const IMAGE_SETTINGS_METHODS = new Set(["images.settings", "images.set", "images.setKey", "images.test"]);
/** Settings › Voice ("voice-v1"): the choices, the keys, what a provider offers and the speech models are those of the computer Settings shows. A missing computer is unavailable, never the primary: a key must not land on another computer. */
export const VOICE_SETTINGS_METHODS = new Set(["link.voice.set", "link.voice.key", "link.voice.options", "link.voice.models.list", "link.voice.models.status", "link.voice.models.plan", "link.voice.models.install", "link.voice.models.cancel", "link.voice.models.remove"]);
/** Learn as you go ("learning-policy-v1") is the selected Settings computer's own; a missing computer is unavailable, never the primary. */
export const LEARNING_POLICY_METHODS = new Set(["learningPolicy", "setLearningPolicy"]);
export const SETTINGS_HOST_METHODS = new Set([
  "link.team.setDeviceEnrollment",
  "link.device.enrollment",
  ...INSTALL_METHODS,
  ...PLUGIN_METHODS,
  "readSkill", "removeSkill", "setSkillEnabled", "listFolders", "removeSkillFolder",
  "mcpCatalog.list", "mcpCatalog.removeAccount", "setMcpServerEnabled", "removeMcpServer", "testMcpServer", "signInMcpServer", "cancelMcpSignIn", "link.adoptMcpSignIn",
  ...RECIPE_DRAFT_METHODS,
  ...HOOK_METHODS,
  ...HOOK_MARKET_METHODS,
  ...WALLET_PROFILE_METHODS,
  ...SHOP_WALLET_METHODS,
  ...IMAGE_SETTINGS_METHODS,
  ...VOICE_SETTINGS_METHODS,
  ...LEARNING_POLICY_METHODS,
  // The computer's own app: what it runs and its updates. Settings shows the chosen computer's
  // name and version (its `meta`), so "Update" must update that computer and no other.
  "appInfo",
  "appUpdateStatus",
  "checkAppUpdate",
  "installAppUpdate",
  "setAppUpdateAuto",
  "setAppUpdatePreview",
  "goBackAppUpdate",
  "dismissAppUpdateCopy",
  "hostResources",
  "telemetryStatus",
  "setTelemetry",
  "setPreferences",
  "peopleList",
  "peopleRead",
  "peopleSearch",
  "peopleSave",
  "peopleMerge",
  "peopleForgetFact",
  "peopleDelete",
  "peopleErase",
  "peopleExplain",
  "setAppearance",
  "setApproval",
  "addBot",
  "importAgent",
  "importAgents",
  "importableAgents",
  "addSection",
  "saveSection",
  "deleteSection",
  "link.chats.addSection",
  "link.chats.setMessagePin",
  "saveChatSection",
  "deleteChatSection",
  "addProject",
  "addProjectFolder",
  "deleteMcpServer",
  "toggleMcpServer",
  "setBackgroundSync",
  "setSourceRecordTypes",
  "deleteSkill",
  "toggleSkill",
  "saveCredential",
  "deleteCredential",
  "models",
  "decisionModels",
  "routerStatus",
  "setRouter",
  "providers",
  "providerConfigure",
  "updateProviderCli",
  "providerCliSetup",
  "skills",
  "harnesses",
  "providerUsage",
  "consumeProviderResetCredit",
  "usage",
  "usageTurns",
  "usagePrices",
  "exportUsageText",
  "exportUsageFile",
  "link.push.setPrefs",
  "link.push.sealTest",
  "link.devices.list",
  "link.devices.rename",
  "link.devices.remove",
  "channelsList",
  "channelRemoteBots",
  "channelAdd",
  "channelPairList",
  "channelPairApprove",
  "channelPairDeny",
  "channelLogs",
  "workflowsList",
  "workflowCreate",
  "workflowImportText",
  "workflowGithubStatus",
  "simulators.status",
  "simulators.install",
  "simulators.hosts",
  "simulators.list",
  "workflowGithubSignInStart",
  "workflowGithubSignInCancel",
  "workflowGithubCatalog",
  "workflowCredentialChoices",
  "githubAgentStatus",
  "githubAgentInstallUrl",
  "githubAgentRefresh",
  "githubAgentSetRepo",
  "githubAgentSetSettings",
  "githubAgentUnbind",
  "claudeArtifacts.status",
  "claudeArtifacts.setModel",
  "market.catalog",
  "market.skillImage",
  "market.skillPreview",
  "market.packPreview",
  "market.templatePreview",
  "market.templateInstall",
  "market.recipeList",
  "market.recipePreview",
  "market.recipeDraftPreview",
  "market.recipeDraftInstall",
  "market.recipeDraftExport",
  "market.recipeInstall",
  "market.recipeUninstall",
  "link.credentials.grants",
  "link.credentials.setGrant",
  "link.credentials.revokeGrant",
  "link.credentials.audit",
  "link.recipients.grants",
  "link.recipients.setGrant",
  "link.recipients.revokeGrant",
  "link.recipients.audit",
  "link.otp.list",
  "link.otp.revoke",
  "permissionsOverview",
  "routineToolScopes",
  "setRoutineToolScope",
  "spaceToolScopes",
  "setSpaceToolScope",
  // External agents ("external-agents-v1")
  "externalAgentsOverview",
  "externalAgentDetail",
  "externalAgentCreateInvitation",
  "externalAgentRevokeInvitation",
  "externalAgentSetRole",
  "externalAgentSetOverrides",
  "externalAgentSetSetup",
  "externalAgentRevoke",
  "externalAgentSaveRole",
  "externalAgentDeleteRole",
  "externalAgentIssueCredential",
  "externalAgentRotateCredential",
  "externalAgentRevokeCredential",
  "externalAgentAudit",
  "link.credentials.copy",
]);

const STRING_ID_METHODS = new Set([
  "addBot",
  "duplicateBot",
  "mainChat",
  "changeMainFork",
  "createChat",
  "createGroupChat",
  "createTopicChannel",
  "updateTopicChannel",
  "forkChat",
  "startProjectChat",
  "createRoutine",
  "duplicateRoutine",
  "saveTask",
  "addSection",
  "link.chats.addSection",
  "addProjectFolder",
  "spaces.create",
]);

const STRING_ARRAY_ID_METHODS = new Set([
  "importAgents",
  "addProjectArtifact",
  "removeProjectArtifact",
  "startProjectJob",
]);

/** Methods that should fan out across hosts when passed mixed IDs (e.g. markChatsRead, reorderBots). */
export type MobileRouteResult =
  | { kind: "single"; hostId: string; args: unknown[] }
  | { kind: "fanout"; calls: { hostId: string; args: unknown[] }[] }
  | { kind: "unavailable"; hostId: string; error: string };

export const PERSONALITY_CALLS = new Set(["personalities", "setPersonality", "market.personalityList", "market.personalityPreview"]);
/**
 * The bots and chats in a channel's own fields ("channel-work-v1"), each id through `s`. Goals, people and guests keep
 * theirs: they are named with their channel.
 */
// The wire’s values are read by shape here, as in the rest of this file’s scoping.
/* eslint-disable @typescript-eslint/no-explicit-any */
const channelAuthor = (author: any, s: (id: string) => string) => (author?.kind === "bot" && author.id ? { ...author, id: s(author.id) } : author);
export function channelBots(part: any, s: (id: string) => string): any {
  if (!part || typeof part !== "object") return part;
  return { ...part, ...(Array.isArray(part.botIds) && { botIds: part.botIds.map(s) }), ...(part.leadId && { leadId: s(part.leadId) }) };
}
export function scopeRepo(repo: any, s: (id: string) => string) {
  if (!repo || typeof repo !== "object" || !Array.isArray(repo.branches)) return repo;
  return { ...repo, branches: repo.branches.map((b: any) => (b && typeof b === "object" ? { ...b, chatId: s(b.chatId), ...(b.botId && { botId: s(b.botId) }) } : b)) };
}
const scopeGoal = (goal: any, s: (id: string) => string) => ({ ...goal, author: channelAuthor(goal.author, s), ...(goal.updatedBy && { updatedBy: channelAuthor(goal.updatedBy, s) }) });
export function scopeProjectChannel(p: any, s: (id: string) => string) {
  return {
    ...(p.channel && { channel: { ...p.channel, ...(p.channel.chatId && { chatId: s(p.channel.chatId) }), ...(p.channel.botIds && { botIds: p.channel.botIds.map(s) }) } }),
    ...(p.goals && { goals: p.goals.map((g: any) => scopeGoal(g, s)) }),
    ...(p.repo && { repo: scopeRepo(p.repo, s) }),
  };
}
/** What a channel call answers, with its computer's bots and chats scoped. */
export function scopeChannelAnswer(method: string, result: any, s: (id: string) => string): any {
  // The names of repositories are no ids of that computer.
  if (method === "channelWork.repositories") return result;
  if (typeof result === "string") return s(result);
  if (Array.isArray(result)) return result.map((e: any) => typeof e === "string" ? e : ({ ...e, author: channelAuthor(e.author, s), ...(e.what === "details" && { before: channelBots(e.before, s), after: channelBots(e.after, s) }) }));
  if (!result || typeof result !== "object") return result;
  if (result.conflict) return { conflict: { current: scopeChannelAnswer(method, result.conflict.current, s) } };
  if (method === "channelWork.update") return channelBots(result, s);
  if (method === "channelWork.saveGoal" || method === "channelWork.removeGoal") return scopeGoal(result, s);
  return scopeRepo(result, s);
}

const FIRST_ID_ONLY_ROUTED_METHODS = new Set([
  // The chat selects the computer. Job IDs and user messages are opaque.
  "childWorkDetail", "messageWorker", "stopHelper",
  "botProfile", "setBotProfile", ...PERSONALITY_CALLS,
  "changeChatGoal",
  "chat.saveWidget",
  "chat.confirmRecipeWorkflow",
  // The card belongs to its chat. Resource names and tool arguments are opaque page data.
  "mcpApps.view", "mcpApps.callTool", "mcpApps.readResource",
  "respond", "chat.cardAction", "chat.a2uiAction", "chat.a2uiPatchData", "composio.cardOpen", "composio.cardCheck", "composio.cardDismiss",
  "workflowRespondApproval", "reviewTask", "taskStageGate", "moveTask",
  "spaces.dbQuery",
  "spaces.dbExec",
  "spaces.versions",
  "spaces.rollback",
  "spaces.exportSnapshot",
  "spaces.patchState",
  "spaces.note",
  "spaces.removeNote",
  // A project's notebook ("project-notebook-v1"): the project picks the computer, never a note's words.
  "projectNotebook", "saveProjectNote", "resolveProjectNote",
  // A channel's shared work ("channel-work-v1"): the channel picks the computer, never its words.
  ...CHANNEL_WORK_METHODS,
  // A channel's guest links ("channel-guests-v1"): the channel picks the computer.
  "guestLinks", "createGuestLink", "updateGuestLink", "renewGuestLink", "turnOffGuestLink", "previewGuests",
]);

const SYNCED_PREFERENCE_KEYS = new Set(["appearance", "sidebar", "chatDisplay", "carouselOrder", "chatChipOrder", "taskFilters", "usageViews"]);

/**
 * Pure policy decision for starring a primary computer in Unified mode:
 * - Refuses excluded unified hosts before persisting anything.
 * - Uses `settingsHost === null` to mean "follow primary" and preserves every explicitly pinned `settingsHost`
 *   (including when the user explicitly selected the old primary computer).
 */
export function resolvePrimaryHostChange(input: {
  nextPrimary: string | null;
  knownIds: string[];
  prevPrimary: string | null;
  unifiedHosts: boolean;
  excludedUnifiedHosts: string[];
  settingsHost: string | null;
}): {
  accept: boolean;
  primaryHost: string | null;
  nextSettingsHost: string | null | undefined;
} {
  if (!input.nextPrimary) {
    return { accept: true, primaryHost: null, nextSettingsHost: undefined };
  }
  if (!input.knownIds.includes(input.nextPrimary)) {
    return { accept: false, primaryHost: input.prevPrimary, nextSettingsHost: undefined };
  }
  if (input.unifiedHosts && input.excludedUnifiedHosts.includes(input.nextPrimary)) {
    return { accept: false, primaryHost: input.prevPrimary, nextSettingsHost: undefined };
  }
  // Never overwrite an explicit settingsHost pin (even if it equals prevPrimary).
  // Leaving settingsHost as null naturally follows the new primary everywhere.
  return {
    accept: true,
    primaryHost: input.nextPrimary,
    nextSettingsHost: undefined,
  };
}

/** Pure host-bound cache guard: discards out-of-order responses that arrive after the active settings host changed. */
export function shouldCommitHostList(input: {
  requestHostId: string | null;
  currentHostId: string | null;
  requestSeq: number;
  latestSeq: number;
}): boolean {
  return input.requestSeq === input.latestSeq && input.requestHostId === input.currentHostId;
}

/**
 * The computer whose models a picker for a bot, chat, routine or task lists, when it is not the one
 * Settings applies to: in the unified view a bot's turn runs on its own computer, with that computer's
 * providers. Null means the Settings computer's list (`useModels()`) is the right one.
 */
export function itemListHost(
  input: { unified: boolean; settingsHost: string | null; primaryHostId: string | null },
  hostId: string | null | undefined,
): string | null {
  if (!input.unified || !hostId) return null;
  return hostId === activeSettingsHostId(input) ? null : hostId;
}

/** Resolves the effective settings host ID for a host-scoped list (`models` / `providers` / `skills`). */
export function activeSettingsHostId(input: {
  unified: boolean;
  settingsHost: string | null;
  primaryHostId: string | null;
}): string | null {
  return input.unified ? (input.settingsHost ?? input.primaryHostId) : input.primaryHostId;
}

export function installHost(state: { unified: boolean; settingsHostId: string | null; pairing?: { serverId: string } | null }) {
  return activeSettingsHostId({ unified: state.unified, settingsHost: state.settingsHostId, primaryHostId: state.pairing?.serverId ?? null }) ?? undefined;
}

/** Host-scoped capability resolution (never leaks primary capabilities onto a secondary unified host). */
export function resolveHostCapability(input: {
  name: string;
  hostId?: string | null;
  unified: boolean;
  primaryHostId: string | null;
  settingsHost: string | null;
  activeCaps?: string[];
  capsForHost: (id: string) => string[] | undefined;
}): boolean {
  const { name, hostId, unified, primaryHostId, settingsHost, activeCaps, capsForHost } = input;
  if (!unified) return activeCaps?.includes(name) ?? false;
  const targetHostId =
    hostId !== undefined && hostId !== null
      ? hostId
      : activeSettingsHostId({ unified, settingsHost, primaryHostId });
  if (!targetHostId) return false;
  const hostCaps = capsForHost(targetHostId);
  if (targetHostId === primaryHostId) {
    return hostCaps ? hostCaps.includes(name) : (activeCaps?.includes(name) ?? false);
  }
  return hostCaps?.includes(name) ?? false;
}

/** Host-scoped member role resolution (never leaks primary owner role onto a secondary unified host). */
export function resolveHostMember(input: {
  hostId?: string | null;
  unified: boolean;
  primaryHostId: string | null;
  settingsHost: string | null;
  activeMember: boolean;
  metaForHost: (id: string) => { you?: { kind?: string } } | undefined;
}): boolean {
  const { hostId, unified, primaryHostId, settingsHost, activeMember, metaForHost } = input;
  if (!unified) return activeMember;
  const targetHostId =
    hostId !== undefined && hostId !== null
      ? hostId
      : activeSettingsHostId({ unified, settingsHost, primaryHostId });
  if (!targetHostId) return activeMember;
  const viewMeta = metaForHost(targetHostId);
  if (viewMeta) return viewMeta.you?.kind === "member";
  return targetHostId === primaryHostId ? activeMember : true;
}

const MEMORY_IMPORT_METHODS = new Set([
  "botMemoryImportConnectors",
  "botMemoryImportUploadChunk",
  "botMemoryImportParse",
  "botMemoryImportStatus",
  "botMemoryImportConfirm",
  "botMemoryImportCancel",
]);

export function routeMobileCall(
  method: string,
  args: unknown[],
  ctx: { primaryId: string; settingsHostId: string | null; poolIds: string[] },
): MobileRouteResult {
  // A confirmation belongs to one Settings host. Never fall back to the primary or rewrite a pairing ID.
  if (method === "link.device.enrollment" || method === "link.team.setDeviceEnrollment") {
    const hostId = ctx.settingsHostId ?? ctx.primaryId;
    const expected = args[method === "link.device.enrollment" ? 1 : 2];
    if (expected !== hostId || !ctx.poolIds.includes(hostId)) return { kind: "unavailable", hostId, error: "Reconnect to the selected computer." };
    return { kind: "single", hostId, args };
  }
  // Only callHost with the original computer may carry personal titles.
  if (method === "inboxTodos") return { kind: "unavailable", hostId: ctx.settingsHostId ?? ctx.primaryId, error: "Reopen My to-dos on that computer." };
  if (method === "improvementRead" || method === "improvementMutate") {
    return { kind: "unavailable", hostId: ctx.settingsHostId ?? ctx.primaryId, error: "Open one computer to use Following up." };
  }
  // Route by the channel (the Lead on creation). Names and descriptions are private text, even when they look like IDs.
  if (method === "createTopicChannel" || method === "updateTopicChannel") {
    const edit = method === "updateTopicChannel";
    const bots = args[edit ? 1 : 0];
    const target = edit ? args[0] : Array.isArray(bots) ? bots[0] : undefined;
    const hostId = hostOfId(target, ctx.primaryId) ?? ctx.primaryId;
    if (!ctx.poolIds.includes(hostId)) return { kind: "unavailable", hostId, error: "That computer is not connected." };
    if (typeof target !== "string" || !target || !Array.isArray(bots) || !bots.length ||
        bots.some((id) => typeof id !== "string" || !id || hostOfId(id, ctx.primaryId) !== hostId)) {
      return { kind: "unavailable", hostId, error: "Choose agents on the same computer as the channel." };
    }
    const next = edit ? [unscopeId(target), bots.map(unscopeId), ...args.slice(2)] : [bots.map(unscopeId), ...args.slice(1)];
    return { kind: "single", hostId, args: next };
  }
  // Private forms stay on the selected computer. Form text is never a route.
  const libraryOnly = PERSONALITY_CALLS.has(method) && args[0] === null;
  if (libraryOnly || VOICE_SETTINGS_METHODS.has(method) || method === "mcpCatalog.list" || method === "mcpCatalog.removeAccount" || INSTALL_METHODS.has(method) || PLUGIN_METHODS.has(method) || RECIPE_DRAFT_METHODS.has(method) || HOOK_METHODS.has(method) || HOOK_MARKET_METHODS.has(method) || WALLET_PROFILE_METHODS.has(method) || SHOP_WALLET_METHODS.has(method) || IMAGE_SETTINGS_METHODS.has(method) || LEARNING_POLICY_METHODS.has(method) || isComputerUseSettingsCall(method, args) || (method === "setModel" && args[0] === "avatar")) {
    const hostId = ctx.settingsHostId ?? ctx.primaryId;
    if (!ctx.poolIds.includes(hostId)) return { kind: "unavailable", hostId, error: "That computer is not connected." };
    const options = args[1] as { botIds?: string[] } | undefined;
    if (method === "market.recipeDraftInstall" && Array.isArray(options?.botIds)) {
      const bots = options.botIds.map(parseScopedId);
      if (bots.some((bot) => bot && bot.hostId !== hostId)) return { kind: "unavailable", hostId, error: "Choose bots on this computer." };
      args = [args[0], { ...options, botIds: options.botIds.map(unscopeId) }];
    }
    return { kind: "single", hostId, args };
  }
  // Memory import calls: route strictly by args[0] (botId) ONLY.
  // Never scan or rewrite summary text, filenames, upload chunks, or candidate lists for host prefixes.
  if (MEMORY_IMPORT_METHODS.has(method)) {
    const rawBot = typeof args[0] === "string" ? args[0] : "";
    const parsed = parseScopedId(rawBot);
    const targetHost = parsed ? parsed.hostId : ctx.primaryId;
    const nextBotId = parsed ? parsed.rawId : rawBot;
    return { kind: "single", hostId: targetHost, args: [nextBotId, ...args.slice(1)] };
  }

  // Synced cross-device preferences fan out to all pooled hosts so every computer stays aligned.
  if (method === "setPreferences" && args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) && ctx.poolIds.length > 1) {
    const patch = args[0] as Record<string, unknown>;
    const synced: Record<string, unknown> = {};
    const hostSpecific: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (SYNCED_PREFERENCE_KEYS.has(k)) synced[k] = v;
      else hostSpecific[k] = v;
    }
    if (Object.keys(synced).length > 0) {
      const targetHost = ctx.settingsHostId && ctx.poolIds.includes(ctx.settingsHostId) ? ctx.settingsHostId : ctx.primaryId;
      const calls: { hostId: string; args: unknown[] }[] = [];
      for (const hostId of ctx.poolIds) {
        const hostPatch = hostId === targetHost ? { ...synced, ...hostSpecific } : synced;
        if (Object.keys(hostPatch).length > 0) calls.push({ hostId, args: [hostPatch] });
      }
      return { kind: "fanout", calls };
    }
  }
  // Channel security & host-affinity checks: secrets never cross hosts; only iMessage supports remote-host bots.
  if (method === "channelRemoteBots") {
    const firstArg = args[0];
    let candidate = ctx.settingsHostId ?? ctx.primaryId;
    if (firstArg && typeof firstArg === "object" && !Array.isArray(firstArg) && typeof (firstArg as { hostId?: unknown }).hostId === "string" && (firstArg as { hostId: string }).hostId) {
      candidate = (firstArg as { hostId: string }).hostId;
    } else if (typeof firstArg === "string" && firstArg) {
      const parsed = parseScopedId(firstArg);
      candidate = parsed ? parsed.hostId : ctx.primaryId;
    }
    const target = ctx.poolIds.includes(candidate) ? candidate : ctx.primaryId;
    return { kind: "single", hostId: target, args: [] };
  }
  if (method === "channelBind" && args.length >= 2 && typeof args[0] === "string") {
    const connHost = hostOfId(args[0], ctx.primaryId) ?? ctx.primaryId;
    const rawOpts = args[2];
    const remoteBotHost =
      typeof rawOpts === "string"
        ? rawOpts.trim()
        : rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) && typeof (rawOpts as { botHostId?: unknown }).botHostId === "string"
          ? (rawOpts as { botHostId: string }).botHostId.trim()
          : "";
    if (remoteBotHost) {
      const rawConnId = unscopeId(args[0]);
      const rawBotId = typeof args[1] === "string" ? unscopeId(args[1]) : "";
      const nextArgs: unknown[] =
        remoteBotHost === connHost
          ? [rawConnId, rawBotId]
          : [
              rawConnId,
              rawBotId,
              typeof rawOpts === "string"
                ? { botHostId: remoteBotHost }
                : { ...(rawOpts as Record<string, unknown>), botHostId: remoteBotHost },
            ];
      return { kind: "single", hostId: connHost, args: nextArgs };
    }
    if (typeof args[1] === "string" && args[1]) {
      const botHost = hostOfId(args[1], ctx.primaryId);
      if (connHost && botHost && connHost !== botHost) {
        throw new Error("A channel can only be bound to a bot on the same computer.");
      }
    }
  }
  if (method === "channelUpdate" && typeof args[0] === "string" && args[1] && typeof args[1] === "object" && !Array.isArray(args[1])) {
    const connHost = hostOfId(args[0], ctx.primaryId) ?? ctx.primaryId;
    const patch = args[1] as Record<string, unknown>;
    if (typeof patch.botHostId === "string" && patch.botHostId.trim()) {
      const remoteBotHost = patch.botHostId.trim();
      const nextPatch: Record<string, unknown> = {
        ...patch,
        ...(typeof patch.botId === "string" && patch.botId ? { botId: unscopeId(patch.botId) } : {}),
      };
      if (remoteBotHost === connHost) {
        delete nextPatch.botHostId;
        delete nextPatch.botName;
        delete nextPatch.botHostName;
      }
      return { kind: "single", hostId: connHost, args: [unscopeId(args[0]), nextPatch, ...args.slice(2)] };
    }
    if (typeof patch.botId === "string" && patch.botId) {
      const botHost = hostOfId(patch.botId, ctx.primaryId);
      if (connHost && botHost && connHost !== botHost) {
        throw new Error("A channel can only be bound to a bot on the same computer.");
      }
    }
  }
  if (method === "channelAdd" && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) {
    const input = args[0] as Record<string, unknown>;
    const explicitHost = typeof input.hostId === "string" && input.hostId ? input.hostId : null;
    const isRemoteImessage = String(input.kind ?? "").toLowerCase() === "imessage" && typeof input.botHostId === "string" && input.botHostId.trim().length > 0;
    if (isRemoteImessage) {
      const candidate = explicitHost ?? ctx.settingsHostId ?? ctx.primaryId;
      const target = ctx.poolIds.includes(candidate) ? candidate : ctx.primaryId;
      const { hostId: _strip, ...restObj } = input;
      const nextInput: Record<string, unknown> = {
        ...restObj,
        ...(typeof restObj.botId === "string" && restObj.botId ? { botId: unscopeId(restObj.botId) } : {}),
      };
      if (String(nextInput.botHostId).trim() === target) {
        delete nextInput.botHostId;
        delete nextInput.botName;
        delete nextInput.botHostName;
      }
      return { kind: "single", hostId: target, args: [nextInput, ...args.slice(1)] };
    }
    const botHost = typeof input.botId === "string" && input.botId ? hostOfId(input.botId, ctx.primaryId) : null;
    if (explicitHost && botHost && explicitHost !== botHost) {
      throw new Error("A channel can only be bound to a bot on the same computer.");
    }
    const candidate = explicitHost ?? botHost ?? ctx.settingsHostId ?? ctx.primaryId;
    const target = ctx.poolIds.includes(candidate) ? candidate : ctx.primaryId;
    const { hostId: _strip, ...restObj } = input;
    const cleaned = [restObj, ...args.slice(1)];
    return {
      kind: "single",
      hostId: target,
      args: target === ctx.primaryId ? cleaned : unscopeValueForHost(cleaned, target),
    };
  }

  // Device simulator calls: `args[0].hostId` is the simulator execution host ON the target Botkins server
  // ("local", "all", or a paired Node Host ID), NOT the Link server receiving this RPC.
  // Route by `args[0].chatId` when present (else `settingsHostId` / `primaryId`) and keep `args[0].hostId` intact.
  if (method.startsWith("simulators.")) {
    const first =
      args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? (args[0] as Record<string, unknown>) : null;
    const chatId = first && typeof first.chatId === "string" && first.chatId ? first.chatId : null;
    const chatHost = chatId ? hostOfId(chatId, ctx.primaryId) : null;
    const candidate = chatHost ?? (SETTINGS_HOST_METHODS.has(method) ? ctx.settingsHostId : null) ?? ctx.primaryId;
    const target = candidate && ctx.poolIds.includes(candidate) ? candidate : ctx.primaryId;
    let nextArgs: unknown[];
    if (method === "simulators.open" && first) {
      const nextChatId = target === ctx.primaryId || !chatId ? chatId : unscopeId(chatId);
      nextArgs = [{ ...first, ...(chatId ? { chatId: nextChatId } : {}) }, ...args.slice(1)];
    } else if (method === "simulators.hosts" || method === "simulators.install") {
      nextArgs = [];
    } else if (first && chatId) {
      const { chatId: _stripChat, ...rest } = first;
      nextArgs = [rest, ...args.slice(1)];
    } else {
      nextArgs = args;
    }
    return { kind: "single", hostId: target, args: nextArgs };
  }

  // Owner relationships graph methods are pinned strictly to `settingsHostId` BEFORE any
  // argument host-id inspection/scanning or unscoping, and NEVER fall back to `primaryId`
  // when a pinned host is absent from `poolIds` (so `peopleErase` fails offline instead of
  // erasing a same-slug record on primary, and host-shaped free text in `peopleSave` never diverts).
  if (PEOPLE_GRAPH_HOST_METHODS.has(method)) {
    const target = ctx.settingsHostId ?? ctx.primaryId;
    return { kind: "single", hostId: target, args };
  }

  // Explicit hostId on first object argument (e.g. addBot({ ..., hostId }))
  if (args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) && typeof (args[0] as { hostId?: unknown }).hostId === "string") {
    const explicit = (args[0] as { hostId: string }).hostId;
    const { hostId: _strip, ...restObj } = args[0] as Record<string, unknown>;
    const target = ctx.poolIds.includes(explicit) ? explicit : ctx.primaryId;
    const cleaned = [restObj, ...args.slice(1)];
    return { kind: "single", hostId: target, args: target === ctx.primaryId ? cleaned : unscopeValueForHost(cleaned, target) };
  }

  // Fan-out methods with arrays of scoped/unscoped IDs
  if ((method === "markChatsRead" || method === "reorderBots" || method === "link.chats.orderSections") && Array.isArray(args[0])) {
    const groups = new Map<string, string[]>();
    for (const id of args[0] as unknown[]) {
      if (typeof id !== "string") continue;
      const parsed = parseScopedId(id);
      const hid = parsed ? parsed.hostId : ctx.primaryId;
      const raw = parsed ? parsed.rawId : id;
      const list = groups.get(hid) ?? [];
      list.push(raw);
      groups.set(hid, list);
    }
    const calls = [...groups.entries()]
      .filter(([hid]) => ctx.poolIds.includes(hid))
      .map(([hostId, list]) => ({ hostId, args: [list, ...args.slice(1)] }));
    if (calls.length > 1) return { kind: "fanout", calls };
    if (calls.length === 1) return { kind: "single", hostId: calls[0]!.hostId, args: calls[0]!.args };
  }

  // `link.device.geofence` carries free-form place `label` — never scan `label` for scoped host IDs.
  // Route strictly to the pinned host (or explicit callHost) without inspecting payload strings.
  if (method === "link.device.geofence") {
    const target = ctx.settingsHostId ?? ctx.primaryId;
    return { kind: "single", hostId: target, args };
  }

  // Host-level Settings calls that carry provider endpoints or select host-wide model/router/timezone defaults:
  // route directly to the pinned `settingsHostId` BEFORE inspecting args, and NEVER fall back to `primaryId`
  // when a pinned host is absent from `poolIds` (so `link.ts` rejects offline instead of writing host B's
  // endpoint/selection onto host A). Use `primaryId` ONLY when `settingsHostId` is unset (null).
  if (
    method === "decisionModels" ||
    method === "routerStatus" ||
    method === "setRouter" ||
    method === "providerConfigure" ||
    (method === "setPreferences" && args[0] && typeof args[0] === "object" && "timezones" in (args[0] as Record<string, unknown>)) ||
    (method === "setModel" && args[0] !== "chat" && args[0] !== "bot" && args[0] !== "botBackup")
  ) {
    const target = ctx.settingsHostId ?? ctx.primaryId;
    return { kind: "single", hostId: target, args };
  }

  // Only the panel or decision target determines the computer. Don't inspect or rewrite
  // answers, notes, SQL or form data. A missing computer must not fall back to the primary.
  if (FIRST_ID_ONLY_ROUTED_METHODS.has(method)) {
    const parsed = typeof args[0] === "string" ? parseScopedId(args[0]) : null;
    if (parsed) {
      if (!ctx.poolIds.includes(parsed.hostId)) {
        return { kind: "unavailable", hostId: parsed.hostId, error: "Computer is not connected." };
      }
      const change = args[1];
      if (method === "changeChatGoal" && change && typeof change === "object" && "agent" in change) {
        args = [args[0], { ...change, agent: unscopeValueForHost(change.agent, parsed.hostId) }];
      }
      // A notebook's task filter is a task of the same computer.
      if (method === "channelWork.update") args = [args[0], ...args.slice(1).map((part) => channelBots(part, unscopeId))];
      if (method === "channelWork.resolveConflict" && typeof args[1] === "string") args = [args[0], unscopeId(args[1])];
      const task = method === "projectNotebook" && change && typeof change === "object" ? (change as { task?: unknown }).task : undefined;
      if (typeof task === "string" && parseScopedId(task)?.hostId === parsed.hostId) {
        args = [args[0], { ...(change as object), task: unscopeId(task) }];
      }
      return {
        kind: "single",
        hostId: parsed.hostId,
        args: [parsed.rawId, ...args.slice(1)],
      };
    }
    if (!ctx.primaryId || !ctx.poolIds.includes(ctx.primaryId)) {
      return { kind: "unavailable", hostId: ctx.primaryId ?? "", error: "Computer is not connected." };
    }
    return { kind: "single", hostId: ctx.primaryId, args };
  }

  // `testProjectRouting(projectId, message, model?)` -> route solely by projectId, never inspecting free-text `message`.
  // If projectId is scoped to a host not in the pool, fail before any RPC rather than falling back to primaryId.
  if (method === "testProjectRouting") {
    const [projectId, message, model] = args;
    const parsed = typeof projectId === "string" ? parseScopedId(projectId) : null;
    if (parsed) {
      return {
        kind: "single",
        hostId: parsed.hostId,
        args: [parsed.rawId, message, ...(model !== undefined ? [model] : [])],
      };
    }
    return {
      kind: "single",
      hostId: ctx.primaryId,
      args: [projectId, message, ...(model !== undefined ? [model] : [])],
    };
  }

  const scopedHost = findHostInValue(args);
  if (scopedHost && ctx.poolIds.includes(scopedHost)) {
    return {
      kind: "single",
      hostId: scopedHost,
      args: scopedHost === ctx.primaryId ? args : unscopeValueForHost(args, scopedHost),
    };
  }

  const fallback =
    SETTINGS_HOST_METHODS.has(method) && ctx.settingsHostId && ctx.poolIds.includes(ctx.settingsHostId)
      ? ctx.settingsHostId
      : ctx.primaryId;
  return { kind: "single", hostId: fallback, args };
}

/** Re-scopes IDs returned from a remote (non-primary) host call so mobile navigation & state match. */
export function rescopeMobileResult<T>(method: string, result: T, hostId: string, primaryId: string | null): T {
  if (!result || hostId === primaryId) return result;
  const s = (id: string) => idForHost(hostId, id, primaryId);
  if (method === "childWorkDetail") return scopeWorker(result as unknown as ChildWork, s) as T;
  if (CHANNEL_WORK_METHODS.includes(method)) return scopeChannelAnswer(method, result, s) as T;
  if (typeof result === "string") {
    return (STRING_ID_METHODS.has(method) ? s(result) : result) as unknown as T;
  }
  if (Array.isArray(result)) {
    if (STRING_ARRAY_ID_METHODS.has(method)) {
      return result.map((item) => (typeof item === "string" ? s(item) : item)) as unknown as T;
    }
    if (method === "channelsList") {
      return (result as unknown as ChannelConnection[]).map((conn) => scopeChannel(conn, s)) as unknown as T;
    }
    if (method === "channelPairList") {
      return (result as unknown as Array<Record<string, unknown>>).map((p) =>
        p && typeof p === "object"
          ? { ...p, ...(typeof p.connectionId === "string" && p.connectionId ? { connectionId: s(p.connectionId) } : {}) }
          : p,
      ) as unknown as T;
    }
    if (method === "channelNotifyDestinations") {
      return (result as unknown as Array<Record<string, unknown>>).map((d) =>
        d && typeof d === "object" ? { ...d, ...(typeof d.connectionId === "string" && d.connectionId ? { connectionId: s(d.connectionId) } : {}) } : d,
      ) as unknown as T;
    }
    if (method === "channelLogs") {
      return (result as unknown as ChannelAuditEntry[]).map((entry) => ({
        ...entry,
        ...(entry.connectionId ? { connectionId: s(entry.connectionId) } : {}),
        ...(entry.turnId ? { turnId: s(entry.turnId) } : {}),
      })) as unknown as T;
    }
    if (method === "goalLeads") {
      return (result as unknown as Array<Record<string, unknown>>).map((lead) =>
        lead && typeof lead === "object"
          ? {
              ...lead,
              ...(typeof lead.botId === "string" && lead.botId ? { botId: s(lead.botId) } : {}),
              ...(typeof lead.convertedGoalId === "string" && lead.convertedGoalId ? { convertedGoalId: s(lead.convertedGoalId) } : {}),
            }
          : lead,
      ) as unknown as T;
    }
    return result;
  }
  if (typeof result !== "object") return result;
  const scopeArtifact = (item: unknown) =>
    item && typeof item === "object"
      ? {
          ...(item as Record<string, unknown>),
          ...(typeof (item as Record<string, unknown>).id === "string" && (item as Record<string, unknown>).id
            ? { id: s((item as Record<string, unknown>).id as string) }
            : {}),
          ...(typeof (item as Record<string, unknown>).botId === "string" && (item as Record<string, unknown>).botId
            ? { botId: s((item as Record<string, unknown>).botId as string) }
            : {}),
          ...(typeof (item as Record<string, unknown>).chatId === "string" && (item as Record<string, unknown>).chatId
            ? { chatId: s((item as Record<string, unknown>).chatId as string) }
            : {}),
        }
      : item;
  // A notebook's notes keep their own ids (a note is named with its project); their bot and task are scoped.
  const scopeNote = (note: unknown) => {
    if (!note || typeof note !== "object") return note;
    const n = note as { botId?: unknown; task?: { id?: unknown } };
    return {
      ...(note as Record<string, unknown>),
      ...(typeof n.botId === "string" && n.botId ? { botId: s(n.botId) } : {}),
      ...(n.task && typeof n.task === "object" && typeof n.task.id === "string" && n.task.id ? { task: { ...n.task, id: s(n.task.id) } } : {}),
    };
  };
  if (method === "projectNotebook") {
    const res = result as Record<string, unknown>;
    if (Array.isArray(res.notes)) return Object.assign({}, result, { notes: res.notes.map(scopeNote) },
      Array.isArray(res.related) ? { related: res.related.map(scopeNote) } : {});
  }
  if (method === "saveProjectNote" || method === "resolveProjectNote") return scopeNote(result) as T;
  if (method === "artifacts.list" || method === "artifacts.resolve" || method === "projectArtifacts") {
    const res = result as Record<string, unknown>;
    if (Array.isArray(res.items)) {
      return { ...res, items: res.items.map(scopeArtifact) } as unknown as T;
    }
  }
  if (method === "artifacts.read") {
    const res = result as Record<string, unknown>;
    if (res.artifact && typeof res.artifact === "object") {
      return { ...res, artifact: scopeArtifact(res.artifact) } as unknown as T;
    }
  }
  if (method === "link.messages") {
    return scopeChatDetail(result as unknown as ChatDetail, hostId, primaryId) as unknown as T;
  }
  if (method === "chat.cardAction") {
    const res = result as unknown as {
      state: "dispatched" | "dismissed";
      chatId?: string;
      botId?: string;
      botName?: string;
      card: WorkflowActionCard;
    };
    return {
      ...res,
      ...(res.chatId ? { chatId: s(res.chatId) } : {}),
      ...(res.botId ? { botId: s(res.botId) } : {}),
      ...(res.card ? { card: scopeActionCard(res.card, s) } : {}),
    } as unknown as T;
  }
  if (method === "channelAdd" || method === "channelUpdate" || method === "channelBind" || method === "channelSetPolicy" || method === "channelPause" || method === "channelResume") {
    return scopeChannel(result as unknown as ChannelConnection, s) as unknown as T;
  }
  if (method === "channelRemove") {
    const res = result as unknown as { removed: boolean; id: string };
    return { ...res, ...(res.id ? { id: s(res.id) } : {}) } as unknown as T;
  }
  if (method === "channelPairApprove" || method === "channelPairDeny") {
    const res = result as unknown as Record<string, unknown>;
    return {
      ...res,
      ...(typeof res.connectionId === "string" && res.connectionId ? { connectionId: s(res.connectionId) } : {}),
    } as unknown as T;
  }
  if (method === "workflowsList") {
    const res = result as unknown as { workflows: Workflow[]; runs: WorkflowRun[] };
    return {
      ...res,
      workflows: (res.workflows ?? []).map((wf) => scopeWorkflow(wf, s)),
      runs: (res.runs ?? []).map((r) => scopeWorkflowRun(r, s)),
    } as unknown as T;
  }
  if (method === "workflowCreate" || method === "workflowUpdate" || method === "workflowPause" || method === "workflowResume") {
    return scopeWorkflow(result as unknown as Workflow, s) as unknown as T;
  }
  if (method === "workflowRun" || method === "workflowRetryRun" || method === "workflowRespondApproval" || method === "workflowCancelRun") {
    return scopeWorkflowRun(result as unknown as WorkflowRun, s) as unknown as T;
  }
  if (method === "workflowImportText") {
    const res = result as unknown as { workflow?: Workflow } & Record<string, unknown>;
    return { ...res, ...(res.workflow ? { workflow: scopeWorkflow(res.workflow, s) } : {}) } as unknown as T;
  }
  if (method === "claudeArtifacts.status" || method === "claudeArtifacts.setModel" || method === "claudeArtifacts.setBotApproval" || method === "claudeArtifacts.revokeBotApproval") {
    const res = result as unknown as { grants?: Array<{ botId: string; botName: string; grantedAt: number }> } & Record<string, unknown>;
    return {
      ...res,
      ...(Array.isArray(res.grants) ? { grants: res.grants.map((g) => ({ ...g, botId: s(g.botId) })) } : {}),
    } as unknown as T;
  }
  if (method === "spaces.read") {
    const content = result as unknown as { id: string; seenItems?: Record<string, number>; panels?: PanelView[]; cards?: BoardItem[] };
    const seenItems = content.seenItems
      ? Object.fromEntries(Object.entries(content.seenItems).map(([k, v]) => [s(k), v]))
      : undefined;
    return {
      ...content,
      id: s(content.id),
      ...(seenItems && { seenItems }),
      ...(content.panels && {
        panels: content.panels.map((p) => ({
          ...p,
          id: s(p.id),
          botId: s(p.botId),
          ...(p.chatId && { chatId: s(p.chatId) }),
          ...(p.spaceId && { spaceId: s(p.spaceId) }),
          ...(p.refreshChatId && { refreshChatId: s(p.refreshChatId) }),
          blocks: p.blocks.map((b) => (b.type === "html" && b.frame ? { ...b, frame: s(b.frame) } : b)),
          hostId,
        })),
      }),
      ...(content.cards && {
        cards: content.cards.map((c) => ({
          ...c,
          id: s(c.id),
          botId: s(c.botId),
          ...(c.parentGoalId ? { parentGoalId: s(c.parentGoalId) } : {}),
          ...(c.linkedRoutineIds?.length ? { linkedRoutineIds: c.linkedRoutineIds.map((rid) => s(rid)) } : {}),
          hostId,
        })),
      }),
    } as unknown as T;
  }
  if (method === "goalCreate" && result && typeof result === "object") {
    const g = result as unknown as BoardItem;
    return {
      ...g,
      ...(g.id ? { id: s(g.id) } : {}),
      ...(g.botId ? { botId: s(g.botId) } : {}),
      ...(g.spaceId ? { spaceId: s(g.spaceId) } : {}),
      ...(g.parentGoalId ? { parentGoalId: s(g.parentGoalId) } : {}),
      ...(g.linkedRoutineIds?.length ? { linkedRoutineIds: g.linkedRoutineIds.map((rid) => s(rid)) } : {}),
    } as unknown as T;
  }
  if (method === "goalRead" && result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    const goal = r.goal && typeof r.goal === "object" ? (r.goal as BoardItem) : null;
    const subgoals = Array.isArray(r.subgoals)
      ? (r.subgoals as Array<Record<string, unknown>>).map((sg) =>
          sg && typeof sg === "object"
            ? {
                ...sg,
                ...(typeof sg.id === "string" && sg.id ? { id: s(sg.id) } : {}),
                ...(typeof sg.botId === "string" && sg.botId ? { botId: s(sg.botId) } : {}),
                ...(typeof sg.spaceId === "string" && sg.spaceId ? { spaceId: s(sg.spaceId) } : {}),
                ...(typeof sg.parentGoalId === "string" && sg.parentGoalId ? { parentGoalId: s(sg.parentGoalId) } : {}),
              }
            : sg,
        )
      : r.subgoals;
    const study = r.study && typeof r.study === "object" ? (r.study as Record<string, unknown>) : null;
    return {
      ...r,
      ...(typeof r.goalId === "string" && r.goalId ? { goalId: s(r.goalId) } : {}),
      ...(goal
        ? {
            goal: {
              ...goal,
              ...(goal.id ? { id: s(goal.id) } : {}),
              ...(goal.botId ? { botId: s(goal.botId) } : {}),
              ...(goal.spaceId ? { spaceId: s(goal.spaceId) } : {}),
              ...(goal.parentGoalId ? { parentGoalId: s(goal.parentGoalId) } : {}),
              ...(goal.linkedRoutineIds?.length ? { linkedRoutineIds: goal.linkedRoutineIds.map((rid) => s(rid)) } : {}),
            },
          }
        : {}),
      ...(subgoals !== undefined ? { subgoals } : {}),
      ...(study
        ? {
            study: {
              ...study,
              ...(typeof study.goalId === "string" && study.goalId ? { goalId: s(study.goalId) } : {}),
              ...(typeof study.botId === "string" && study.botId ? { botId: s(study.botId) } : {}),
            },
          }
        : {}),
    } as unknown as T;
  }
  if ((method === "goalProgressAdd" || method === "goalDocSave" || method === "goalNoteSave" || method === "goalLetterRead") && result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    return {
      ...r,
      ...(typeof r.goalId === "string" && r.goalId ? { goalId: s(r.goalId) } : {}),
    } as unknown as T;
  }
  if (method === "goalLeadRespond" && result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    const g = r.goal && typeof r.goal === "object" ? (r.goal as BoardItem) : null;
    const lead = r.lead && typeof r.lead === "object" ? (r.lead as Record<string, unknown>) : null;
    return {
      ...r,
      ...(lead
        ? {
            lead: {
              ...lead,
              ...(typeof lead.botId === "string" && lead.botId ? { botId: s(lead.botId) } : {}),
              ...(typeof lead.convertedGoalId === "string" && lead.convertedGoalId ? { convertedGoalId: s(lead.convertedGoalId) } : {}),
            },
          }
        : {}),
      ...(g
        ? {
            goal: {
              ...g,
              ...(g.id ? { id: s(g.id) } : {}),
              ...(g.botId ? { botId: s(g.botId) } : {}),
              ...(g.spaceId ? { spaceId: s(g.spaceId) } : {}),
              ...(g.parentGoalId ? { parentGoalId: s(g.parentGoalId) } : {}),
            },
          }
        : {}),
    } as unknown as T;
  }
  if (method === "mentionables" && result && typeof result === "object") {
    const m = result as Record<string, unknown>;
    return {
      ...m,
      ...(Array.isArray(m.projects) && {
        projects: m.projects.map((p) => (p && typeof p === "object" && typeof (p as { id?: unknown }).id === "string" ? { ...(p as Record<string, unknown>), id: s((p as { id: string }).id) } : p)),
      }),
      ...(Array.isArray(m.tasks) && {
        tasks: m.tasks.map((t) =>
          t && typeof t === "object" && typeof (t as { id?: unknown }).id === "string"
            ? {
                ...(t as Record<string, unknown>),
                id: s((t as { id: string }).id),
                ...(typeof (t as { projectId?: unknown }).projectId === "string" ? { projectId: s((t as { projectId: string }).projectId) } : {}),
              }
            : t,
        ),
      }),
      ...(Array.isArray(m.bots) && {
        bots: m.bots.map((b) => (b && typeof b === "object" && typeof (b as { id?: unknown }).id === "string" ? { ...(b as Record<string, unknown>), id: s((b as { id: string }).id) } : b)),
      }),
    } as unknown as T;
  }
  const obj = result as Record<string, unknown>;
  const out: Record<string, unknown> = { ...obj };
  if (method === "spaces.movePanel" && typeof obj.id === "string") out.id = s(obj.id);
  if (typeof obj.id === "string" && (method === "addBot" || method === "newChat" || method === "forkChat" || method === "addProject" || method === "saveTask" || method === "interjectTask" || method === "spaces.create" || method === "saveSection" || method === "saveChatSection")) {
    out.id = s(obj.id);
  }
  if (typeof obj.chatId === "string") out.chatId = s(obj.chatId);
  if (typeof obj.botId === "string") out.botId = s(obj.botId);
  if (typeof obj.runId === "string") out.runId = s(obj.runId);
  if (typeof obj.spaceId === "string") out.spaceId = s(obj.spaceId);
  if (typeof obj.panelId === "string") out.panelId = s(obj.panelId);
  return out as T;
}

export function buildUnifiedHostsStatus(
  pairings: Pairing[],
  primaryId: string | null,
  excluded: ReadonlyArray<string>,
  pool: ReadonlyMap<string, { link: LinkState; parts: Partial<Parts> }>,
): UnifiedHostStatus[] {
  const excludedSet = new Set(excluded);
  return pairings.map((pairing) => {
    const entry = pool.get(pairing.serverId);
    const primary = pairing.serverId === primaryId;
    const included = primary || !excludedSet.has(pairing.serverId);
    const team = entry?.parts.team && "team" in entry.parts.team ? entry.parts.team.team.name : undefined;
    return {
      id: pairing.serverId,
      name: entry ? hostNameOf(pairing, entry.parts) : pairing.name || "Computer",
      state: entry?.link ?? "offline",
      primary,
      included,
      ...((pairing.member || team || entry?.parts.meta?.you?.kind === "member") && { member: true }),
      ...(team && { team }),
      ...(entry?.parts.meta?.you?.kind === "member" && { memberId: entry.parts.meta.you.memberId }),
      bots: entry?.parts.bots?.length ?? 0,
      providersRevision: entry?.parts.revs?.providers ?? 0,
    };
  });
}

export function optScopedId(hostId: string, rawId: string | undefined, primaryId: string | null): string | undefined {
  return optScope(hostId, primaryId, rawId);
}
