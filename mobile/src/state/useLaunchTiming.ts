// Timers for the launch cover, the first tab's wait for its bot and the link banner's grace period.
// Each returns the time passed as the last mark reached, so a render reads a stable number and the
// screen is drawn again only at a mark, never on every frame.
import { useEffect, useState } from "react";
import { HOME_BOT_WAIT_MS, waitingForHomeBot } from "@/features/home/homeBot";
import { usePrefs } from "./prefs";
import { fixedStart, homeSelection, useHomeId } from "./homeTarget";
import { useApp } from "./store";

const WAIT_MARKS = [HOME_BOT_WAIT_MS];

/**
 * Whether the first tab still waits for its saved bot (waitingForHomeBot): unified view, the bot
 * isn't among `shown` yet and a computer is still connecting. HOME_BOT_WAIT_MS at most.
 */
export function useHomeBotWait(shown: readonly { id: string }[], enabled = true): boolean {
  const fixed = usePrefs(fixedStart);
  const saved = useHomeId(usePrefs(homeSelection), usePrefs(prefs => prefs.homeBot));
  const targetHost = useApp(state => state.browsingHome ? undefined : fixed?.host);
  const unified = useApp((state) => state.unified);
  const unifiedHosts = useApp((state) => state.unifiedHosts);
  const facts = { saved, shown, unified, unifiedHosts, targetHost };
  const could = enabled && waitingForHomeBot({ ...facts, elapsedMs: 0 });
  const elapsedMs = useElapsedMarks(could, WAIT_MARKS);
  return could && waitingForHomeBot({ ...facts, elapsedMs });
}

/**
 * The time since `running` became true, rounded down to the last of `marks` (milliseconds) it passed.
 * 0 while not running, and again each time it starts over.
 */
export function useElapsedMarks(running: boolean, marks: readonly number[]): number {
  const [passed, setPassed] = useState(0);
  const key = marks.join(",");
  useEffect(() => {
    setPassed(0);
    if (!running) return;
    const timers = key.split(",").map(Number).map((mark) => setTimeout(() => setPassed((now) => Math.max(now, mark)), mark));
    return () => timers.forEach(clearTimeout);
  }, [running, key]);
  return running ? passed : 0;
}

// When the link last started connecting, shared by every banner so a page opened mid-connect
// doesn't start its own grace period over.
let connectingSince = useApp.getState().link === "connecting" ? Date.now() : 0;
useApp.subscribe((state, before) => {
  if (state.link === before.link) return;
  connectingSince = state.link === "connecting" ? Date.now() : 0;
});

/** How long the link has been connecting, as 0 or `grace` once that has passed. 0 when it isn't connecting. */
export function useConnectingFor(grace: number): number {
  const connecting = useApp((state) => state.link === "connecting" && !state.synced);
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    if (!connecting) {
      setStalled(false);
      return;
    }
    const left = grace - (Date.now() - (connectingSince || Date.now()));
    if (left <= 0) {
      setStalled(true);
      return;
    }
    setStalled(false);
    const timer = setTimeout(() => setStalled(true), left);
    return () => clearTimeout(timer);
  }, [connecting, grace]);
  return connecting && stalled ? grace : 0;
}
