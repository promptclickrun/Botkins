// The phone's side of Settings › Chat › Animate replies. desktop/src/shared/replyPace.ts paces the words and
// knows which are new; src/ui/Reveal.tsx fades them in natively.
import { useContext, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useChatPrefs } from "@/state/chatPrefs";
import { useAppActive } from "@/state/useAppActive";
import { useModalCovered } from "@/ui/cover";
import { useReducedMotion } from "@/ui/reducedMotion";
import { useOnShow } from "@/ui/useOnShow";
import { createReplyPacer, type Release, releaseIn, replyArrivals } from "../../../../desktop/src/shared/replyPace";
import { MediaInView } from "./GifMedia";

/** What a reply's text needs to fade its new words in. `ink` undefined: this text never does. False: not now. */
export type ReplyInk = { ink?: boolean; release?: Release };

/** Whether the chat can be seen: the app in front, its page on show and nothing over it. */
function useSeenChat(enabled = true): boolean {
  const onShow = useOnShow(enabled, true);
  const covered = useModalCovered(enabled);
  return useAppActive(enabled && onShow && !covered);
}

/**
 * Whether a reply's words may animate: the setting is on, Reduce Motion is off, the app is in front, the row
 * is on screen, and no page, sheet or modal covers the chat. The rule of useMotion, with its own setting.
 */
function useReplyMotion(enabled: boolean): boolean {
  const reduced = useReducedMotion();
  const inView = useContext(MediaInView);
  return useSeenChat(enabled && !reduced && inView);
}

const quiet = () => () => {};

/** The part of the live reply to draw now. Off, it is all of it, as it came. */
export function usePacedReply(chatId: string, text: string): ReplyInk & { text: string } {
  const setting = useChatPrefs((prefs) => prefs.animateReplies);
  const moves = useReplyMotion(setting);
  const [pacer] = useState(() => createReplyPacer({
    text, shown: moves ? replyArrivals.liveFrom(chatId, text) : text.length, on: moves,
    onShow: (shown) => replyArrivals.drew(chatId, shown),
  }));
  const paced = useSyncExternalStore(moves ? pacer.subscribe : quiet, pacer.view, pacer.view);
  useLayoutEffect(() => pacer.receive(text, moves), [pacer, text, moves]);
  useLayoutEffect(() => pacer.stop, [pacer]);
  return moves ? { text: paced.text, ink: true, release: paced.release } : { text, ink: setting ? false : undefined };
}

/**
 * A finished message goes on from the last word the person saw of it live. History has no reveal. `run` is
 * undefined for a message the bot wrote before it moved on.
 */
export function useLandedReply(chatId: string, id: string, run: string | undefined, text: string): ReplyInk {
  const setting = useChatPrefs((prefs) => prefs.animateReplies);
  const release = useMemo(() => (setting ? replyArrivals.landed(chatId, id, run, text) : undefined), [setting, chatId, id, run, text]);
  const moves = useReplyMotion(!!release);
  return release ? { ink: moves, release: moves ? release : undefined } : {};
}

/** The new letters of one piece of a message, between its attachments. */
export function partRelease(release: Release | undefined, whole: string, part: string) {
  const start = release ? whole.indexOf(part) : -1;
  return start < 0 ? undefined : releaseIn(release, start, start + part.length);
}

/** Tells what the person sees of a chat, so a reply is new only once. The chat screen calls it. */
export function useReplyArrivals(chatId: string, run: string | undefined) {
  const seen = useSeenChat();
  useLayoutEffect(() => (seen ? replyArrivals.watch(chatId) : undefined), [chatId, seen]);
  useLayoutEffect(() => replyArrivals.turn(chatId, run), [chatId, run, seen]);
}
