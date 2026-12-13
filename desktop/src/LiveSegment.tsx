// The turn under way, as the first segment of the rail over the message box (direction C of the
// work display, the owner's pick 2026-12-09): the current step, reported progress and elapsed time.
// Anything that moves or floats is glass; the
// conversation shows only the bot's newest thought and its reply. A click opens the side pane's
// Activity on the turn. It replaced the status line over the message box and the activity island.
// Its words are shared with the phone (`liveRailSegment` in src/shared/contextRail.ts). The clock
// ticks only while a turn runs and the window shows; with less motion nothing moves (childwork.css).
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { stepHeadline } from "./activityModel";
import { storySteps } from "./activityStory";
import { useNow } from "./ChatActivity";
import { registerRailSegment, type RailChat } from "./ContextRail";
import { thoughtParts } from "./island";
import { foregroundStep, liveRailSegment, railProgress } from "./shared/contextRail";
import type { Run, State } from "./types";

/** Whether the window shows: a hidden window's clock doesn't tick. */
const onVisibility = (listener: () => void) => {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};
const windowShows = () => document.visibilityState !== "hidden";

/** What opens a turn's Activity, by chat: the chat's view says (ChatView.tsx). */
const openers = new Map<string, (runId: string) => void>();

/** The chat's view hands the rail what a click on its live segment opens. */
export function useLiveActivityOpener(chatId: string, open: (runId: string) => void) {
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => {
    const call = (runId: string) => latest.current(runId);
    openers.set(chatId, call);
    return () => {
      if (openers.get(chatId) === call) openers.delete(chatId);
    };
  }, [chatId]);
}

/** The chat's turn under way, if any (the fork in view, for a Main chat). */
export function liveRunOf(state: State, chat: RailChat["chat"]): Run | undefined {
  return state.runs.find((run) => run.chatId === chat.id && run.status === "Working" && (!chat.main || run.forkId === chat.activeFork));
}

/** What the bot is doing now: its own running step, else (with Work in chat on) its newest thought's heading, else what the computer says. */
export function liveDoing(run: Run | undefined, said: string, thoughts: boolean): string | undefined {
  const running = foregroundStep(run?.steps);
  if (running) return stepHeadline(running);
  const thought = thoughts ? [...(run?.reasoning ?? [])].reverse().find((entry) => /\S/.test(entry.text)) : undefined;
  const lastStep = run?.steps?.at(-1);
  if (thought && !(lastStep && lastStep.started > thought.started)) return thoughtParts(thought.text).heading || said || undefined;
  return said || undefined;
}

registerRailSegment("live", (chat) => {
  const state = chat?.state;
  const run = state && chat ? liveRunOf(state, chat.chat) : undefined;
  const progress = useMemo(() => railProgress(run), [run]);
  const live = !!chat && !!state && (!!run || state.streams[chat.chatId] !== undefined);
  // Called on every render, in the same order: it ticks only while a turn runs and the window shows.
  const shows = useSyncExternalStore(onVisibility, windowShows, windowShows);
  const now = useNow(live && shows);
  if (!live || !chat || !state) return null;
  const waiting = state.requests.some((request) => request.chatId === chat.chatId && !request.detached);
  const speakerId = state.speakers?.[chat.chatId] ?? chat.chat.botId;
  // What the computer says the bot is doing ("Reading the logs"), else Replying while words come.
  const said = (state.intents[chat.chatId] ?? "").trim() || (state.streams[chat.chatId] ? "Replying" : "");
  const connection = state.remote?.unified ? state.remote.unifiedHosts?.find(h => h.id === chat.chat.hostId)?.state : state.remote?.using?.state;
  const words = liveRailSegment(
    {
      since: run?.time ?? now,
      progress,
      disconnected: connection === "offline" || connection === "connecting",
      steps: run ? storySteps(run.steps ?? [], run).length : 0,
      doing: liveDoing(run, said, state.settings.showThinking !== false),
      waiting,
      who: state.bots.find((bot) => bot.id === speakerId)?.name,
    },
    now,
  );
  if (!words) return null;
  return {
    ...words,
    // An empty target lets Activity open while the stream's first run snapshot is in flight.
    onPress: () => openers.get(chat.chatId)?.(run?.id ?? ""),
  };
});
