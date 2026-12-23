// The chat's list (turn.ts), built so that a change costs what changed and not the length of the
// chat. The chat is cut into stretches at the messages that start a turn. A stretch is built by
// `chatTimeline` on its own and kept until one of its messages or runs is another object (the store
// keeps what didn't change as the same object, `mergeChat`), so a new step rebuilds only the last
// stretch and a new message only the stretches it touches. Every row that didn't change is the same
// object as before, and so is the list when nothing did. No React Native imports:
// tests/feed-timeline.test.ts runs it and checks it against `chatTimeline` over the whole chat.
//
// The idea of keeping unchanged rows by identity is T3 Code's `createThreadFeedGrouping`
// (apps/mobile/src/features/threads/pending-thread-feed.ts, MIT; see THIRD-PARTY-NOTICES.txt).
import { isSilentMessage } from "../../../link-host/silent-reply.mjs";
import { isTucked } from "../../../../desktop/src/shared/chatUpdates";
import { supersededTaskCards } from "../../../../desktop/src/shared/taskChatCard";

export function visibleTaskRows<T extends { kind: string; index?: number }>(items: readonly T[], messages: readonly Message[], from: number) {
  const hidden = supersededTaskCards(messages);
  return hidden.size ? items.filter(item => item.kind !== "message" || item.index === undefined || !hidden.has(item.index - from)) : items;
}
/**
 * The rows without the updates the pill under the face holds (chatUpdates.ts). The one a search or a
 * link goes to stays (`keep`), and so does one carrying its turn's work or cards.
 */
export function withoutUpdates(items: readonly Item[], keep: number | undefined): readonly Item[] {
  const shown = items.filter((item) => item.kind !== "message" || item.index === keep || !!item.fold ||
    (item.end && !!(item.run?.a2uiSurfaces?.length || item.run?.connects?.length)) || !isTucked(item.message, item.index));
  return shown.length === items.length ? items : shown;
}
import type { Message, Run } from "@/link/types";
import { chatTimeline, indexMessageOwnership, inlineFinishedFolds, isA2uiProtocolPrompt, isVoiceTranscriptInterim, type Item, lastAskedRun, type MessageOwnership, reuseItems, type RunMarks, startsRun, type TimelineInput, underWay } from "./turn";

type Stretch = {
  /** The first message's place in the whole chat: the stretch's name from one build to the next. */
  abs: number;
  messages: Message[];
  before: Message | undefined;
  /** Every run a row of this stretch can hold, and the run as it was when the rows were made. */
  ids: string[];
  runs: (Run | undefined)[];
  marks: (RunMarks | undefined)[];
  tail: boolean;
  items: Item[];
};

type Plan = { starts: number[]; whole: boolean };

export type FeedTimelineStats = {
  /** How many stretches the chat is in, and how many of them the last build made again. */
  stretches: number;
  built: number;
  /** The last build looked at every stretch (a new page or message), or only at the last one (a step, a thought). */
  scanned: boolean;
  /** The chat was built in one piece: it has a screen card, or an update whose turn the phone doesn't hold. */
  whole: boolean;
};

const sameLedger = (a: ReadonlySet<string> | undefined, b: ReadonlySet<string> | undefined) => {
  if (a === b) return true;
  if ((a?.size ?? 0) !== (b?.size ?? 0)) return false;
  for (const id of a ?? []) if (!b?.has(id)) return false;
  return true;
};

/** Where the chat can be cut: at a message that starts a turn the phone holds, when nothing before it reaches past it. */
function planOf(messages: Message[], ownership: MessageOwnership, known: (id: string) => boolean, runningId: string | undefined): Plan {
  const { owners } = ownership;
  const last = new Map<string, number>();
  for (let i = 0; i < owners.length; i++) {
    const owner = owners[i];
    if (owner) last.set(owner, i);
  }
  const starts = [0];
  let reach = -1;
  let whole = false;
  let firstRunning = -1;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const owner = owners[i];
    const held = !!owner && known(owner);
    if (i > 0 && i > reach && held && startsRun(message)) starts.push(i);
    if (owner) reach = Math.max(reach, last.get(owner) ?? i);
    if (runningId && firstRunning < 0 && (owner === runningId || message.runId === runningId)) firstRunning = i;
    // An update outside any turn the phone holds is checked against every reply in the chat (turn.ts, seenStandalone).
    if (!held && message.interim && !isVoiceTranscriptInterim(message) && !isSilentMessage(message) && !isA2uiProtocolPrompt(message)) whole = true;
  }
  // The turn under way is built with everything of its own: its stretch runs from its first message to the end.
  if (firstRunning >= 0) while (starts.length > 1 && starts[starts.length - 1] > firstRunning) starts.pop();
  return { starts, whole };
}

/** One per open chat. `build` gives the chat's rows, oldest first, with finished folds already on their replies. */
export function createFeedTimeline() {
  let held = new Map<string, Item>();
  let stretches = new Map<number, Stretch>();
  let order: Stretch[] = [];
  let items: Item[] = [];
  let prefix: Item[] = [];
  let last: TimelineInput | undefined;
  let lastOwnership: MessageOwnership | undefined;
  let plan: (Plan & { ownership: MessageOwnership; runs: TimelineInput["runs"]; runningId: string | undefined }) | undefined;
  let planned: typeof plan;
  const stats: FeedTimelineStats = { stretches: 0, built: 0, scanned: false, whole: false };

  const sameEnv = (a: TimelineInput, b: TimelineInput) =>
    a.timeline === b.timeline && a.group === b.group && a.prefs === b.prefs && a.bots === b.bots && a.shared === b.shared && sameLedger(a.ledgerWorkerIds, b.ledgerWorkerIds) && sameLedger(a.workerRuns, b.workerRuns) &&
    a.alertWorkers === b.alertWorkers && sameLedger(a.visibleRequests, b.visibleRequests) &&
    (a.screens?.length ?? 0) === 0 && (b.screens?.length ?? 0) === 0;

  const whole = (input: TimelineInput): Item[] => {
    const kept = reuseItems(held, inlineFinishedFolds(chatTimeline(input)));
    held = kept.byKey;
    stretches = new Map();
    order = [];
    prefix = [];
    plan = undefined;
    planned = undefined;
    stats.stretches = 1;
    stats.built = 1;
    stats.scanned = true;
    stats.whole = true;
    const same = kept.items.length === items.length && kept.items.every((item, i) => item === items[i]);
    if (!same) items = kept.items;
    return items;
  };

  return {
    stats,
    build(input: TimelineInput): Item[] {
      const { messages, runs, running } = input;
      const before = last;
      last = input;
      if (input.screens?.length) return whole(input);
      const ownership = input.ownership ?? (before?.messages === messages && lastOwnership ? lastOwnership : indexMessageOwnership(messages));
      lastOwnership = ownership;
      const runOf = (id: string): Run | undefined => runs[id] ?? (running?.id === id ? running : undefined);
      if (!plan || plan.ownership !== ownership || plan.runs !== runs || plan.runningId !== running?.id) {
        plan = { ...planOf(messages, ownership, (id) => !!runOf(id), running?.id), ownership, runs, runningId: running?.id };
      }
      if (plan.whole) return whole(input);
      stats.whole = false;
      const samePlan = planned === plan;
      planned = plan;
      // After a build in one piece nothing is held by stretch: the rows are kept by key alone.
      const fresh = order.length === 0;

      const legacy = !input.timeline && !input.group;
      const envKept = !!before && sameEnv(before, input);
      // Only the turn under way moved: every stretch before the last is as it was.
      const quick = envKept && samePlan && !fresh && before!.messages === messages && before!.runs === runs && before!.from === input.from && (!legacy || before!.marks === input.marks);
      const working = typeof input.live?.stream === "string" || !!underWay(running);
      const lastAsked = lastAskedRun(messages);
      const { starts } = plan;
      const next: Stretch[] = [];
      const made: Stretch[] = [];
      const dropped: Stretch[] = [];
      stats.scanned = !quick;

      for (let n = quick ? starts.length - 1 : 0; n < starts.length; n++) {
        const start = starts[n];
        const end = n + 1 < starts.length ? starts[n + 1] : messages.length;
        const tail = n === starts.length - 1;
        const abs = input.from + start;
        const was = stretches.get(abs);
        const ahead = start > 0 ? messages[start - 1] : undefined;
        let same = !!was && envKept && was.tail === tail && was.before === ahead && was.messages.length === end - start;
        if (same) for (let k = 0; k < was!.messages.length; k++) if (was!.messages[k] !== messages[start + k]) { same = false; break; }
        if (same) for (let k = 0; k < was!.ids.length; k++) if (was!.runs[k] !== runOf(was!.ids[k]) || (legacy && was!.marks[k] !== input.marks?.[was!.ids[k]])) { same = false; break; }
        // The last stretch also holds the turn under way and what the person can try again.
        if (same && tail) same = before!.running === running && before!.live?.stream === input.live?.stream && before!.live?.thinking === input.live?.thinking && !!before!.livePlaceholder === !!input.livePlaceholder;
        if (same) {
          next.push(was!);
          continue;
        }
        const part = messages.slice(start, end);
        const ids: string[] = [];
        for (let k = start; k < end; k++) {
          const owner = ownership.owners[k];
          if (owner && !ids.includes(owner)) ids.push(owner);
          const runId = messages[k].runId;
          if (runId && !ids.includes(runId)) ids.push(runId);
        }
        const built = inlineFinishedFolds(chatTimeline({
          ...input,
          messages: part,
          from: abs,
          ownership: undefined,
          screens: undefined,
          running: tail ? running : undefined,
          live: tail ? input.live : undefined,
          livePlaceholder: tail ? input.livePlaceholder : undefined,
          scope: { tail, lastAsked, working, before: ahead },
        }));
        const stretch: Stretch = { abs, messages: part, before: ahead, ids, runs: ids.map(runOf), marks: legacy ? ids.map((id) => input.marks?.[id]) : [], tail, items: reuseItems(held, built).items };
        if (was) dropped.push(was);
        made.push(stretch);
        next.push(stretch);
      }

      if (quick) {
        const tail = next[0];
        const lead = order.slice(0, -1);
        stats.stretches = order.length;
        stats.built = made.length;
        if (!made.length) return items;
        order = [...lead, tail];
      } else {
        const kept = new Set(next);
        for (const stretch of order) if (!kept.has(stretch) && !dropped.includes(stretch)) dropped.push(stretch);
        order = next;
      }
      if (fresh) held = new Map();
      for (const stretch of dropped) for (const item of stretch.items) if (held.get(item.key) === item) held.delete(item.key);
      for (const stretch of made) for (const item of stretch.items) held.set(item.key, item);
      for (const stretch of dropped) if (stretches.get(stretch.abs) === stretch) stretches.delete(stretch.abs);
      for (const stretch of made) stretches.set(stretch.abs, stretch);
      stats.stretches = order.length;
      stats.built = made.length;

      if (!quick) {
        prefix = [];
        for (let n = 0; n < order.length - 1; n++) for (const item of order[n].items) prefix.push(item);
      }
      const tailItems = order[order.length - 1]?.items ?? [];
      const flat = prefix.concat(tailItems);
      const same = flat.length === items.length && (quick ? tailItems.every((item, i) => item === items[prefix.length + i]) : flat.every((item, i) => item === items[i]));
      if (!same) items = flat;
      return items;
    },
  };
}

export type FeedTimeline = ReturnType<typeof createFeedTimeline>;
