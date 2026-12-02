// Pure scroll timeline model for mobile chats (no React Native imports, tested by tests/scroll-timeline.test.ts).
// Mirrors desktop/src/scrollTimelineModel.ts while handling the inverted FlatList ordering.
import { isSilentMessage } from "../../../link-host/silent-reply.mjs";
import type { Message } from "@/link/types";
import { isAgentMessage, isAnswerReceipt } from "./agentRailModel";
import { isA2uiProtocolPrompt, isVoiceTranscriptInterim, type Item } from "./turn";

export type TimelineAnchorKind = "user" | "assistant" | "workflow" | "alert" | "agent" | "command";

export type MobileTimelineAnchor = {
  /** Exact FlatList item key for scrolling and highlight pulse. */
  itemKey: string;
  /** Index inside the inverted FlatList `data` array (0 = newest at bottom). */
  listIndex: number;
  /** Index of the message in the whole chat. */
  messageIndex: number;
  /** Single-line cleaned preview text for the floating tooltip. */
  label: string;
  time?: number;
  kind: TimelineAnchorKind;
};

export type MobileTimelineTick = {
  anchor: MobileTimelineAnchor;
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

export const MOBILE_WAVE_CONFIG: TickWaveConfig = {
  baseWidth: 6,
  activeWidth: 12,
  peakWidth: 22,
  sigma: 2.6,
  baseOpacity: 0.36,
  activeOpacity: 1,
};

export const MOBILE_MIN_PITCH = 6;
export const MOBILE_MAX_PITCH = 12;
export const MOBILE_MAX_RAIL_HEIGHT = 440;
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
 * Pure auto-show/hide state machine for the mobile chat scroll timeline rail.
 * Hidden by default, revealed by user scroll gestures, kept open while dragging
 * or scrubbing, and hidden again after `idleMs` of idle time.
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

const MAX_LABEL_CHARS = 86;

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

function truncateLabel(text: string): string {
  if (text.length <= MAX_LABEL_CHARS) return text;
  return text.slice(0, MAX_LABEL_CHARS - 1).trimEnd() + "…";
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
  if (message.from?.name) return truncateLabel(`Message from ${message.from.name}`);
  if (message.a2uiSurfaces?.length) return "Interactive card";
  if (message.role === "command") return "Command output";
  return message.role === "user" ? "Message" : "Reply";
}

/**
 * Extracts chronological (oldest-first) navigation anchors from the inverted FlatList `data`.
 * Each anchor keeps its `itemKey` and inverted `listIndex` so tapping or scrubbing jumps directly.
 */
export function extractMobileTimelineAnchors(invertedData: readonly Item[]): MobileTimelineAnchor[] {
  const anchors: MobileTimelineAnchor[] = [];
  const anchoredRuns = new Set<string>();
  let expectingReply = false;
  let previousMessage: Message | undefined;

  for (let listIndex = invertedData.length - 1; listIndex >= 0; listIndex--) {
    const item = invertedData[listIndex];
    if (item.kind !== "message") continue;
    const m = item.message;
    const prev = previousMessage;
    previousMessage = m;

    if (isSilentMessage(m)) continue;
    if (m.interim && !isVoiceTranscriptInterim(m)) continue;
    if (isA2uiProtocolPrompt(m)) continue;
    if (item.receipt || isAnswerReceipt(m, prev)) continue;

    if (isAgentMessage(m)) {
      anchors.push({
        itemKey: item.key,
        listIndex,
        messageIndex: item.index,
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
        itemKey: item.key,
        listIndex,
        messageIndex: item.index,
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
        itemKey: item.key,
        listIndex,
        messageIndex: item.index,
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
          itemKey: item.key,
          listIndex,
          messageIndex: item.index,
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
          itemKey: item.key,
          listIndex,
          messageIndex: item.index,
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
          itemKey: item.key,
          listIndex,
          messageIndex: item.index,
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

export function sampleTimelineTicks(anchors: readonly MobileTimelineAnchor[], maxTicks: number): MobileTimelineTick[] {
  const count = anchors.length;
  if (count === 0) return [];
  const cap = Math.max(2, Math.floor(maxTicks));
  if (count <= cap) {
    return anchors.map((anchor, idx) => ({ anchor, anchorIndex: idx, tickIndex: idx }));
  }

  const ticks: MobileTimelineTick[] = [];
  for (let i = 0; i < cap; i++) {
    const anchorIndex = Math.round((i * (count - 1)) / (cap - 1));
    ticks.push({ anchor: anchors[anchorIndex], anchorIndex, tickIndex: i });
  }
  return ticks;
}

export function computeRailLayout(
  anchorCount: number,
  availableHeight: number,
  minPitch = MOBILE_MIN_PITCH,
  maxPitch = MOBILE_MAX_PITCH,
  maxRailHeight = MOBILE_MAX_RAIL_HEIGHT,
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

export function anchorIndexToTickIndex(anchorIndex: number, ticks: readonly MobileTimelineTick[]): number {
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

export function pointerYToTickPosition(relY: number, pitch: number, tickCount: number): number {
  if (tickCount <= 1 || pitch <= 0) return 0;
  const raw = relY / pitch;
  return Math.max(0, Math.min(tickCount - 1, raw));
}

export function computeTickMetrics(
  tickIndex: number,
  activeTickIndex: number,
  focusPos: number | null,
  config: TickWaveConfig = MOBILE_WAVE_CONFIG,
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
 * Resolves which chronological anchor corresponds to the rows currently visible in the inverted FlatList.
 * In inverted `data`, index 0 is newest (bottom) and higher indices are older (top).
 */
export function resolveMobileActiveAnchorIndex(
  anchors: readonly MobileTimelineAnchor[],
  invertedData: readonly { key: string }[],
  visibleKeys: ReadonlySet<string>,
  atLatest: boolean,
): number {
  if (anchors.length <= 1) return 0;
  if (atLatest) return anchors.length - 1;
  if (visibleKeys.size === 0) return anchors.length - 1;

  const visibleIndices: number[] = [];
  for (let i = 0; i < invertedData.length; i++) {
    if (visibleKeys.has(invertedData[i].key)) visibleIndices.push(i);
  }
  if (visibleIndices.length === 0) return anchors.length - 1;

  // Bias toward the upper third of visible rows (higher index in an inverted FlatList).
  const repListIndex = visibleIndices[Math.floor((visibleIndices.length - 1) * 0.7)];

  // Anchors are ordered oldest-first, so their listIndex decreases monotonically.
  // Pick the latest anchor chronologically whose listIndex >= repListIndex (owning turn).
  let owning = -1;
  for (let i = 0; i < anchors.length; i++) {
    if (anchors[i].listIndex >= repListIndex) {
      owning = i;
    } else {
      break;
    }
  }
  return owning >= 0 ? owning : 0;
}
