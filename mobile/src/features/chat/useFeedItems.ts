// The open chat's rows for its list (ChatFeed.tsx): the chat in the order things happened
// (turn.ts), built a stretch at a time (feedTimeline.ts) so a new step or message costs what
// changed, and each row that didn't change is the same object, which is what keeps the list from
// drawing it again. The words of a reply being written never pass through here: only the live row
// reads them (LiveTurn.tsx).
import { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Message, Run } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { useBots, useCapability } from "@/state/hooks";
import { type ChatView, useApp } from "@/state/store";
import { useTurnMarks } from "@/state/turnMarks";
import { createFeedTimeline, visibleTaskRows } from "./feedTimeline";
import { type FeedRow, feedRows } from "./feedModel";
import { indexMessageOwnership, type Item, liveRowVisible, TIMELINE_V1, type TurnPrefs, underWay } from "./turn";
import { useChatWorkers } from "./workers";
import { foregroundStep } from "../../../../desktop/src/shared/contextRail";

export type FeedItems = {
  /** The chat's rows, oldest first. */
  items: readonly Item[];
  /** The same, and then the messages sent from this phone that the computer hasn't listed yet. */
  rows: readonly FeedRow[];
  prefs: TurnPrefs;
  /** A live turn's row is in the list. */
  live: boolean;
  /** While the dots are visible, the footer owns the current thought until reply text arrives. */
  status?: Extract<Item, { kind: "live" }>;
  writing: boolean;
};

export function useFeedItems({ chatId, view, runPart, streaming, group, pending, statusInFooter }: { chatId: string; view: ChatView; /** The chat's run part: the turn under way, or its newest turn when that ended without a reply. */ runPart?: Run | null; streaming: boolean; statusInFooter?: boolean; group: boolean; pending: readonly (Message & { clientMessageId: string })[] }): FeedItems {
  const timeline = useCapability(TIMELINE_V1);
  const panesOn = useCapability("side-pane-v1");
  const markPositions = useTurnMarks(useShallow((all) => Object.fromEntries(
    Object.entries(all).filter(([id]) => id === runPart?.id || Object.hasOwn(view.runs, id)).map(([id, held]) => [id, held.marks]),
  )));
  // One read of the chat's display choices for the whole list.
  const { work, updates, showThinking, tools } = useChatPrefs(
    useShallow((all) => ({ work: all.work, updates: all.updates, showThinking: all.showThinking, tools: all.tools })),
  );
  const streamOpen = useApp((state) => streaming && typeof state.texts[chatId]?.stream === "string");
  // Subscribe to the boundary, never to the body. A tool resuming moves the trail back
  // to the footer. Legacy streams include text already cut into earlier rows.
  const cut = useMemo(() => timeline || group || !runPart ? 0 : Math.max(0, ...Object.values(markPositions[runPart.id] ?? {})), [timeline, group, runPart, markPositions]);
  const hasAnswer = useApp(state => streamOpen && updates !== false && /\S/.test(state.texts[chatId]?.stream.slice(cut) ?? ""));
  const writing = useMemo(() => hasAnswer && !foregroundStep(runPart?.steps), [hasAnswer, runPart]);
  const ownership = useMemo(() => indexMessageOwnership(view.messages), [view.messages]);
  const prefs = useMemo<TurnPrefs>(() => ({ work, updates, showThinking, tools }), [work, updates, showThinking, tools]);
  const chatWorkers = useChatWorkers(chatId);
  const ledgerWorkerIds = useMemo(() => new Set(chatWorkers.map((worker) => worker.id)), [chatWorkers]);
  const workerRuns = useMemo(() => new Set(chatWorkers.filter(worker => worker.kind !== "agent").map(worker => worker.runId)), [chatWorkers]);
  // The names in the agent-call dividers ("Alfie called Glory").
  const bots = useBots();
  const [feed] = useState(createFeedTimeline);
  const { messages, from, runs } = view;
  const panels = view.pane?.panels;
  // A new step, steer or page seals the current text into history using the latest snapshot.
  // Body-only changes reach the live row directly and leave this list untouched.
  const hideHistory = tools === false || work === "off";
  const requests = useApp(state => hideHistory ? state.parts.live?.requests : undefined);
  const visibleRequests = useMemo(() => requests && new Set(requests.filter(r => r.chatId === chatId).map(r => r.id)), [requests, chatId]);
  const structural = useMemo(() => {
    const state = useApp.getState();
    const body = state.texts[chatId];
    const marks = Object.fromEntries(Object.entries(markPositions).map(([id, positions]) => [id, { marks: positions, text: useTurnMarks.getState()[id]?.text ?? "" }]));
    const items = feed.build({
      messages, from, runs,
      running: state.running[chatId] ?? runPart,
      live: { stream: streamOpen ? body?.stream : undefined, thinking: body?.thinking },
      marks, timeline, group, prefs, ownership,
      screens: panesOn ? panels?.filter((panel) => panel.kind === "screen") : undefined,
      // Whole-reply mode can receive reasoning before it receives any reply text.
      livePlaceholder: streamOpen || (!!underWay(runPart) && prefs.work !== "off" && prefs.showThinking !== false),
      ledgerWorkerIds, workerRuns, writing,
      alertWorkers: hideHistory ? chatWorkers : undefined, visibleRequests,
      bots,
    });
    return visibleTaskRows(items, messages, from);
  }, [feed, chatId, messages, from, runs, panels, runPart, markPositions, timeline, group, panesOn, prefs, ownership, streamOpen, ledgerWorkerIds, workerRuns, writing, bots, hideHistory, chatWorkers, visibleRequests]);
  // The live row is near the end: found from there, not by reading the chat.
  const liveItem = useMemo(() => {
    for (let index = structural.length - 1; index >= 0 && index >= structural.length - 6; index--) {
      const item = structural[index];
      if (item.kind === "live") return item;
    }
    return undefined;
  }, [structural]);
  // Pass the segment, not its growing body. A paused turn without dots keeps its inline thought.
  // A foreground tool can resume before the previous stream clears. Its history
  // remains available above the dots during that overlap.
  const status = statusInFooter && !writing ? liveItem : undefined;
  const showLive = useApp((state) => !liveItem || ((!status || (hasAnswer && work !== "off")) && liveRowVisible(liveItem, state.texts[chatId], state.running[chatId], prefs)));
  const items = useMemo(() => (showLive || !liveItem ? structural : structural.filter((item) => item !== liveItem)), [structural, liveItem, showLive]);
  const rows = useMemo(() => feedRows(items, pending), [items, pending]);
  return { items, rows, prefs, live: !!liveItem && showLive, status, writing };
}
