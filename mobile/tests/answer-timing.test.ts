import assert from "node:assert/strict";
import test from "node:test";
import { phoneModule } from "./render-phone";
import type { FeedRow } from "../src/features/chat/feedModel";

const name = "botkins.answer.render";
const fixture = () => {
  const runId = crypto.randomUUID(),
    clientMessageId = crypto.randomUUID(),
    answerId = crypto.randomUUID();
  const run = { id: runId, status: "Completed" };
  const rows = [
    { kind: "message", key: "m0", message: { role: "user", clientMessageId, runId, text: "private prompt" }, run },
    { kind: "message", key: "m1", message: { role: "assistant", answerId, runId, segmentId: "first", text: "private answer" }, run },
    { kind: "message", key: "m2", message: { role: "assistant", answerId, runId, segmentId: "last", text: "second", answerPartCount: 2 }, run },
  ] as FeedRow[];
  return { runId, clientMessageId, rows };
};

test("only visible, foreground, complete answers consented on the sending phone emit a local sample", () => {
  const before = process.env.EXPO_PUBLIC_BOTKINS_TIMING;
  const request = globalThis.requestAnimationFrame,
    cancel = globalThis.cancelAnimationFrame;
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  const paint = () => {
    for (const [id, frame] of [...frames]) {
      frames.delete(id);
      frame(performance.now());
    }
  };
  globalThis.requestAnimationFrame = (f) => {
    frames.set(++next, f);
    return next;
  };
  globalThis.cancelAnimationFrame = (id) => {
    frames.delete(id);
  };
  try {
    for (const platform of ["ios", "android"] as const) {
      process.env.EXPO_PUBLIC_BOTKINS_TIMING = "1";
      const choice = { loaded: true, enabled: true };
      const app = phoneModule(
        "../src/features/chat/answerTiming",
        { "@/state/telemetry": { useTelemetry: { getState: () => choice } } },
        platform,
      ) as typeof import("../src/features/chat/answerTiming");
      assert.ok(app.answerClock);
      for (const mode of ["peer", "unmeasured", "blur", "withdraw", "shown"]) {
        performance.clearMeasures(name);
        const { clientMessageId, rows, runId } = fixture();
        choice.enabled = true;
        if (mode !== "peer") app.answerClock.start(clientMessageId);
        const close = app.renderedAnswer(rows, () => (mode === "unmeasured" ? ["m1"] : ["m1", "m2"]));
        paint();
        if (mode === "blur") close?.();
        if (mode === "withdraw") choice.enabled = false;
        paint();
        const entries = performance.getEntriesByName(name) as PerformanceMeasure[];
        assert.equal(entries.length, Number(mode === "shown"), mode);
        if (entries.length) {
          const sample = entries[0].detail;
          assert.equal(sample.run, runId);
          assert.equal(sample.parts, 2);
          assert.ok(sample.renderUs >= sample.receiptUs);
          assert.doesNotMatch(JSON.stringify(sample), /private|prompt|second/);
        }
        assert.equal(frames.size, 0);
        app.answerClock.clear();
      }
      process.env.EXPO_PUBLIC_BOTKINS_TIMING = "0";
      const off = phoneModule("../src/features/chat/answerTiming", {}, platform) as typeof import("../src/features/chat/answerTiming");
      assert.equal(off.answerClock, undefined);
      assert.equal(
        off.renderedAnswer(fixture().rows, () => {
          throw Error("should stay idle");
        }),
        undefined,
      );
    }
  } finally {
    globalThis.requestAnimationFrame = request;
    globalThis.cancelAnimationFrame = cancel;
    performance.clearMeasures(name);
    if (before === undefined) delete process.env.EXPO_PUBLIC_BOTKINS_TIMING;
    else process.env.EXPO_PUBLIC_BOTKINS_TIMING = before;
  }
});
