// The existing list tells us when a row is shown. Never use a background
// sync, a push, a mounted off-screen cell or an unmeasured layout as paint.
import { localAnswerClock, completedText } from "../../../../desktop/src/shared/answerTiming";
import type { FeedRow } from "./feedModel";

function consent() {
  const { loaded, enabled } = (require("@/state/telemetry") as typeof import("@/state/telemetry")).useTelemetry.getState();
  return loaded && enabled;
}
export const answerClock = process.env.EXPO_PUBLIC_BOTKINS_TIMING === "1" ? localAnswerClock(consent, performance) : undefined;

export function renderedAnswer(rows: readonly FeedRow[], inView: () => readonly string[]) {
  if (!answerClock?.waiting) return;
  const saved = rows.filter((r) => r.kind === "message");
  const done = new Set(saved.filter((r) => completedText(r.run)).map((r) => r.run?.id));
  const ticket = answerClock.receipt(
    saved.map((r) => r.message),
    (id) => done.has(id),
  );
  if (!ticket) return;
  const keys = ticket.rows.map((i) => saved[i].key);
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => {
      // Without a measurement for every part, leave the sample unknown.
      const shown = inView();
      answerClock.painted(
        ticket,
        keys.every((k) => shown.includes(k)),
      );
    });
  });
  return () => cancelAnimationFrame(frame);
}
