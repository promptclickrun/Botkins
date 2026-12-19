import { isSilentMessage } from "../desktop/link/silent-reply.mjs";
import { a2uiPromptKind } from "../desktop/link/a2ui-prompt.mjs";
import type { Message } from "./types";

const KNOWN_RECEIPT_TEXTS = new Set(["Allow once", "Always allow", "Always allow here", "Deny", "Refused", "Approved", "Cancelled", "Answered"]);

/** Another bot's message, or an outside agent's (agentRailModel.ts has the same rule; this file keeps its own copy so it stays plain). */
function isAgentMessage(message: Pick<Message, "role" | "from" | "handoffFrom">): boolean {
  return message.role === "user" && (message.from?.kind === "bot" || message.from?.kind === "agent" || message.handoffFrom?.via === "thread");
}

function isAnswerReceipt(
  message: Pick<Message, "role" | "text" | "from" | "receipt" | "answer">,
  previous?: (Pick<Message, "role"> & { request?: unknown }) | null,
): boolean {
  if (message.role !== "user" || isAgentMessage(message)) return false;
  if (message.receipt === true || !!message.answer) return true;
  return !!previous?.request && KNOWN_RECEIPT_TEXTS.has(message.text);
}

function isVoiceTranscriptInterim(message: Pick<Message, "role" | "voiceId" | "interim">): boolean {
  return message.role === "assistant" && !!message.voiceId && !!message.interim;
}

export type TimelineAnchorKind = "user" | "assistant" | "workflow" | "alert" | "agent" | "command";

export type TimelineAnchor = {
  key: string;
  messageIndex: number;
  label: string;
  time?: number;
  kind: TimelineAnchorKind;
};

export type TimelineTick = {
  anchor: TimelineAnchor;
  anchorIndex: number;
  tickIndex: number;
};

export type TickWaveConfig = {
  baseWidth: number;
  activeWidth: number;
  peakWidth: number;
  sigma: number;
  baseOpacity: number;
  activeOpacity: number;
};

export const DESKTOP_WAVE_CONFIG: TickWaveConfig = {
  baseWidth: 7,
  activeWidth: 13,
  peakWidth: 24,
  sigma: 2.6,
  baseOpacity: 0.36,
  activeOpacity: 1,
};

export const DESKTOP_MIN_PITCH = 6;
export const DESKTOP_MAX_PITCH = 12;
export const TIMELINE_IDLE_HIDE_MS = 2800;

export type TimelineVisibilityTimers = {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
};

export type TimelineVisibilityController = {
  isVisible: () => boolean;
  /** Shows the rail and resets the idle auto-hide timer when no hold is active. */
  poke: () => void;
  /** Keeps the rail visible until `release(reason)` is called. */
  hold: (reason: string) => void;
  /** Ends a hold; starts the idle auto-hide timer once no holds remain. */
  release: (reason: string) => void;
  /** Hides immediately and clears all holds and timers (e.g. on chat switch). */
  hide: () => void;
  /** Cancels any pending hide timer without poisoning the controller across remounts. */
  dispose: () => void;
};

/**
 * Pure auto-show/hide state machine for the chat scroll timeline rail.
 * Hidden by default, revealed by user scroll intent, kept open during active holds
 * (hover, drag, touch, focus), and hidden again after `idleMs` of idle time.
 */
export function createTimelineVisibilityController(options: {
  idleMs?: number;
  onChange?: (visible: boolean) => void;
  timers?: TimelineVisibilityTimers;
} = {}): TimelineVisibilityController {
  const idleMs = Math.max(0, options.idleMs ?? TIMELINE_IDLE_HIDE_MS);
  const timers: TimelineVisibilityTimers = options.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
  const holds = new Set<string>();
  let visible = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      timers.clearTimeout(timer);
      timer = undefined;
    }
  };

  const setVisible = (next: boolean) => {
    if (visible === next) return;
    visible = next;
    options.onChange?.(next);
  };

  const scheduleHide = () => {
    clearTimer();
    const id = timers.setTimeout(() => {
      timer = undefined;
      if (holds.size === 0) setVisible(false);
    }, idleMs);
    (id as { unref?: () => void } | null)?.unref?.();
    timer = id;
  };

  return {
    isVisible: () => visible,
    poke() {
      setVisible(true);
      if (holds.size === 0) scheduleHide();
    },
    hold(reason: string) {
      holds.add(reason);
      clearTimer();
      setVisible(true);
    },
    release(reason: string) {
      if (!holds.delete(reason)) return;
      if (visible && holds.size === 0) scheduleHide();
    },
    hide() {
      holds.clear();
      clearTimer();
      setVisible(false);
    },
    dispose() {
      clearTimer();
    },
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LABEL_CHARS = 92;

/** The desktop stores A2UI follow-up prompts as framed user messages for provider context. */
export function isA2uiProtocolPrompt(message: Pick<Message, "role" | "text">): boolean {
  if (message.role !== "user") return false;
  const text = message.text.trim();
  if (a2uiPromptKind(text)) return true;
  // Older hosts wrote a one-line header without the fenced payload.
  if (!text.startsWith("[A2UI action ") && !text.startsWith("[A2UI callAgentFunction ")) return false;
  return text.includes("surface=") && text.includes("component=");
}

/** Strips light markdown syntax and collapses whitespace for a clean single-line preview. */
export function cleanTimelineText(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatAnchorLabel(message: Message): string {
  const cardTitle = message.actionCard?.title?.trim();
  if (cardTitle) return truncateLabel(cardTitle);

  const raw = message.voiceCaption ?? message.text ?? "";
  const cleaned = cleanTimelineText(raw);
  if (cleaned) return truncateLabel(cleaned);

  if (message.fromWorkflow?.workflowName) {
    return truncateLabel(`Workflow "${message.fromWorkflow.workflowName}"`);
  }
  if (message.attachments?.length) {
    if (message.attachments.length === 1) {
      return truncateLabel(message.attachments[0].name || "Attachment");
    }
    return `${message.attachments.length} attachments`;
  }
  if (message.alert?.offer) return truncateLabel(message.alert.offer);
  const sender = message.from ?? message.handoffFrom;
  if (sender?.name) return truncateLabel(`Message from ${sender.name}`);
  if (message.a2uiSurfaces?.length) return "Interactive card";
  if (message.role === "command") return "Command output";
  return message.role === "user" ? "Message" : "Reply";
}

function truncateLabel(text: string): string {
  if (text.length <= MAX_LABEL_CHARS) return text;
  return text.slice(0, MAX_LABEL_CHARS - 1).trimEnd() + "…";
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Matches Botkins' local message timestamp formatting ("6:10 PM", "Yesterday, 6:10 PM", "Nov 25, 6:10 PM"). */
export function formatTimelineTimestamp(time: number | undefined, now = Date.now(), locale?: string): string {
  if (typeof time !== "number" || !Number.isFinite(time)) return "";
  const sent = new Date(time);
  const day = startOfLocalDay(time);
  if (!Number.isFinite(day)) return "";

  const today = startOfLocalDay(now);
  const yesterday = today - DAY_MS;
  const currentYear = new Date(today).getFullYear();

  const timeOfDay = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    hourCycle: "h12",
  });
  const at = timeOfDay.format(sent);

  if (day === today) return at;
  if (day === yesterday) return `Yesterday, ${at}`;
  const dateFmt = new Intl.DateTimeFormat(
    locale,
    sent.getFullYear() === currentYear
      ? { month: "short", day: "numeric" }
      : { month: "short", day: "numeric", year: "numeric" },
  );
  return `${dateFmt.format(sent)}, ${at}`;
}

/**
 * Extracts chronological navigation anchors from a chat's loaded messages.
 * Anchors capture every visible user turn plus standalone events (routines, alerts, workflows,
 * incoming teammate messages, and standalone command outputs) without double-counting normal replies.
 */
export function extractTimelineAnchors(messages: readonly Message[], loadedFrom = 0): TimelineAnchor[] {
  const anchors: TimelineAnchor[] = [];
  const anchoredRuns = new Set<string>();
  let expectingReply = false;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (isSilentMessage(m)) continue;
    if (m.interim && !isVoiceTranscriptInterim(m)) continue;
    if (isA2uiProtocolPrompt(m)) continue;
    if (isAnswerReceipt(m, messages[i - 1])) continue;

    const messageIndex = loadedFrom + i;
    const key = `anchor-${messageIndex}`;

    if (isAgentMessage(m)) {
      anchors.push({
        key,
        messageIndex,
        label: formatAnchorLabel(m),
        time: m.time,
        kind: "agent",
      });
      if (m.runId) anchoredRuns.add(m.runId);
      expectingReply = true;
      continue;
    }

    if (m.role === "user") {
      anchors.push({
        key,
        messageIndex,
        label: formatAnchorLabel(m),
        time: m.time,
        kind: "user",
      });
      if (m.runId) anchoredRuns.add(m.runId);
      expectingReply = true;
      continue;
    }

    if (m.role === "command") {
      if (m.runId && anchoredRuns.has(m.runId)) continue;
      anchors.push({
        key,
        messageIndex,
        label: formatAnchorLabel(m),
        time: m.time,
        kind: "command",
      });
      if (m.runId) anchoredRuns.add(m.runId);
      expectingReply = false;
      continue;
    }

    if (m.role === "assistant") {
      if (m.fromWorkflow) {
        anchors.push({
          key,
          messageIndex,
          label: formatAnchorLabel(m),
          time: m.time,
          kind: "workflow",
        });
        if (m.runId) anchoredRuns.add(m.runId);
        expectingReply = false;
        continue;
      }

      if (m.alert || m.proactiveRunId) {
        anchors.push({
          key,
          messageIndex,
          label: formatAnchorLabel(m),
          time: m.time,
          kind: "alert",
        });
        if (m.runId) anchoredRuns.add(m.runId);
        expectingReply = false;
        continue;
      }

      const alreadyAnchored = m.runId ? anchoredRuns.has(m.runId) : expectingReply;
      if (!alreadyAnchored) {
        anchors.push({
          key,
          messageIndex,
          label: formatAnchorLabel(m),
          time: m.time,
          kind: "assistant",
        });
        if (m.runId) anchoredRuns.add(m.runId);
        expectingReply = true;
      } else {
        expectingReply = false;
      }
    }
  }

  return anchors;
}

/**
 * Downsamples anchors evenly when there are more anchors than fit comfortably in the rail height,
 * always preserving the first (oldest) and last (newest) anchors.
 */
export function sampleTimelineTicks(anchors: readonly TimelineAnchor[], maxTicks: number): TimelineTick[] {
  const count = anchors.length;
  if (count === 0) return [];
  const cap = Math.max(2, Math.floor(maxTicks));
  if (count <= cap) {
    return anchors.map((anchor, idx) => ({ anchor, anchorIndex: idx, tickIndex: idx }));
  }

  const ticks: TimelineTick[] = [];
  for (let i = 0; i < cap; i++) {
    const anchorIndex = Math.round((i * (count - 1)) / (cap - 1));
    ticks.push({ anchor: anchors[anchorIndex], anchorIndex, tickIndex: i });
  }
  return ticks;
}

/** Computes the vertical pitch between tick centers and how many ticks fit in `availableHeight`. */
export function computeRailLayout(
  anchorCount: number,
  availableHeight: number,
  minPitch = DESKTOP_MIN_PITCH,
  maxPitch = DESKTOP_MAX_PITCH,
  maxRailHeight = 560,
): { maxTicks: number; tickCount: number; pitch: number; railHeight: number } {
  const safeHeight = Math.max(60, Math.min(availableHeight, maxRailHeight));
  const maxTicks = Math.max(2, Math.floor(safeHeight / minPitch) + 1);
  const tickCount = Math.min(anchorCount, maxTicks);
  if (tickCount <= 1) {
    return { maxTicks, tickCount, pitch: maxPitch, railHeight: maxPitch };
  }
  const pitch = Math.max(minPitch, Math.min(maxPitch, safeHeight / (tickCount - 1)));
  return { maxTicks, tickCount, pitch, railHeight: (tickCount - 1) * pitch };
}

/** Maps an anchor index (in the full anchor list) to the closest rendered tick index. */
export function anchorIndexToTickIndex(anchorIndex: number, ticks: readonly TimelineTick[]): number {
  if (ticks.length <= 1) return 0;
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < ticks.length; i++) {
    const dist = Math.abs(ticks[i].anchorIndex - anchorIndex);
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  return best;
}

/** Converts a pointer Y coordinate (relative to the first tick center) into a clamped tick position. */
export function pointerYToTickPosition(relY: number, pitch: number, tickCount: number): number {
  if (tickCount <= 1 || pitch <= 0) return 0;
  const raw = relY / pitch;
  return Math.max(0, Math.min(tickCount - 1, raw));
}

/** Computes Gaussian fisheye width, height, and opacity for a single tick. */
export function computeTickMetrics(
  tickIndex: number,
  activeTickIndex: number,
  focusPos: number | null,
  config: TickWaveConfig = DESKTOP_WAVE_CONFIG,
  reducedMotion = false,
): { width: number; height: number; opacity: number; focused: boolean; active: boolean } {
  const active = tickIndex === activeTickIndex;
  const focused = focusPos !== null && Math.round(focusPos) === tickIndex;

  if (focusPos === null) {
    return {
      width: active ? config.activeWidth : config.baseWidth,
      height: active ? 2 : 1.5,
      opacity: active ? config.activeOpacity : config.baseOpacity,
      focused: false,
      active,
    };
  }

  if (reducedMotion) {
    const emphasized = focused || active;
    return {
      width: focused ? config.peakWidth * 0.8 : active ? config.activeWidth : config.baseWidth,
      height: emphasized ? 2 : 1.5,
      opacity: focused ? 1 : active ? 0.85 : config.baseOpacity,
      focused,
      active,
    };
  }

  const dist = Math.abs(tickIndex - focusPos);
  const wave = Math.exp(-(dist * dist) / (2 * config.sigma * config.sigma));
  const waveWidth = config.baseWidth + (config.peakWidth - config.baseWidth) * wave;
  const width = active ? Math.max(config.activeWidth, waveWidth) : waveWidth;
  const waveOpacity = config.baseOpacity + (1 - config.baseOpacity) * wave;
  const opacity = focused ? 1 : active ? Math.max(0.85, waveOpacity) : waveOpacity;

  return {
    width,
    height: focused || active ? 2 : 1.5,
    opacity,
    focused,
    active,
  };
}

/**
 * Given sorted anchor top offsets (relative to the viewport reading line), returns the index
 * of the active anchor currently being read. Uses O(log N) binary search.
 */
export function resolveActiveAnchorIndex(
  anchorCount: number,
  getRelativeTop: (index: number) => number | null,
  options: { atBottom: boolean; atTop: boolean },
): number {
  if (anchorCount <= 1) return 0;
  if (options.atBottom) return anchorCount - 1;
  if (options.atTop) return 0;

  let lo = 0;
  let hi = anchorCount - 1;
  let best = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rel = getRelativeTop(mid);
    if (rel === null) {
      // Missing DOM element: fall back to a short linear scan around the viewport.
      return linearFallbackActiveAnchor(anchorCount, getRelativeTop);
    }
    if (rel <= 0) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return best >= 0 ? best : 0;
}

function linearFallbackActiveAnchor(
  anchorCount: number,
  getRelativeTop: (index: number) => number | null,
): number {
  let best = 0;
  for (let i = 0; i < anchorCount; i++) {
    const rel = getRelativeTop(i);
    if (rel === null) continue;
    if (rel <= 0) best = i;
    else break;
  }
  return best;
}
