// One frame in flight, including the native image's draw acknowledgement. A preview samples
// once per visible visit. The pane samples on its own clock; the full viewer long-polls.
import type { ScreenFrame } from "@/link/types";

export type FeedState = "starting" | "live" | "retrying" | "failed";

function wait(ms: number, signal: AbortSignal) {
  if (ms <= 0 || signal.aborted) return;
  return new Promise<void>(resolve => {
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** Adaptive breathing gap (ms) after a frame under transport pressure or high RTT. */
export function screenFeedDelayMs({
  hasImage,
  gapMs,
  rttMs,
  elapsedMs,
  pressure = 0,
}: {
  hasImage: boolean;
  gapMs: number;
  rttMs: number;
  elapsedMs: number;
  pressure?: number;
}): number {
  const load = Number.isFinite(pressure) ? Math.max(0, Math.min(1, pressure)) : 0;
  if (hasImage) {
    const baseWait = Math.max(0, gapMs - elapsedMs);
    if (load < 0.25 && rttMs < 350) return baseWait;
    const fromPressure = load >= 0.25 ? Math.round(((load - 0.25) / 0.75) * 600) : 0;
    const fromRtt = rttMs >= 350 ? Math.min(800, Math.round((rttMs - 250) * 0.6)) : 0;
    return Math.max(baseWait, Math.min(1200, Math.max(fromPressure, fromRtt)));
  }
  const base = gapMs ? Math.max(1500, gapMs) : 250;
  const stretched = load >= 0.25 ? Math.min(3000, Math.round(base * (1 + load))) : base;
  return Math.max(0, stretched - elapsedMs);
}

export async function runScreenFeed({ signal, once, gapMs, read, draw, report, onActivity, pressure }: {
  signal: AbortSignal;
  once: boolean;
  gapMs: number;
  read: (after?: number) => Promise<ScreenFrame>;
  draw: (frame: ScreenFrame) => Promise<boolean>;
  report: (state: FeedState, error?: string) => void;
  onActivity?: (activity: ScreenFrame["activity"] | null) => void;
  pressure?: () => number;
}) {
  let after: number | undefined;
  let failures = 0;
  while (!signal.aborted) {
    const start = Date.now();
    try {
      const frame = await read(after);
      const rttMs = Math.max(0, Date.now() - start);
      if (signal.aborted) return;
      if (onActivity) onActivity(frame.activity ?? null);
      if (frame.jpeg) {
        if (!await draw(frame)) throw new Error("Couldn't display the picture.");
      } else if (after === undefined || after !== frame.seq) {
        throw new Error("Couldn't get the picture.");
      }
      if (signal.aborted) return;
      if (after === undefined) report("live");
      after = frame.seq;
      failures = 0;
      if (once) return;
      const delay = screenFeedDelayMs({
        hasImage: Boolean(frame.jpeg),
        gapMs,
        rttMs,
        elapsedMs: Math.max(0, Date.now() - start),
        pressure: pressure?.() ?? 0,
      });
      await wait(delay, signal);
    } catch (error) {
      if (signal.aborted) return;
      after = undefined; // A failed decode must request the bytes again.
      if (once || ++failures > 5) {
        report("failed", error instanceof Error ? error.message : "Couldn't get the picture.");
        return;
      }
      if (failures === 1) report("retrying");
      await wait(1000, signal);
    }
  }
}
