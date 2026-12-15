// Offline control-path comparison, not a speed claim. Both paths use the same
// in-memory target and independent postcondition. No OS, provider or relay I/O.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { runSequence } from "../desktop/computer-sequence.mjs";
import { runComputerStream } from "../desktop/computer-stream.mjs";

const expected = Array.from({ length: 8 }, (_, index) => index);
const elapsed = (start) => Math.round((performance.now() - start) * 1000) / 1000;

async function run(mode, ignored) {
  let firstActionMs,
    checks = 0,
    captures = 0,
    changes = 0;
  const clicks = [],
    checked = [];
  const start = performance.now();
  const click = (index) => {
    firstActionMs ??= elapsed(start);
    clicks.push(index);
    if (index !== ignored) checked.push(index);
  };
  let claimed;
  if (mode === "sequence") {
    const outcome = await runSequence(
      {
        pid: 1,
        window_id: "1",
        steps: expected.map((index) => ({
          action: "click",
          element_token: `cell_${index}`,
          expect: "checked",
        })),
      },
      async (step) => {
        const index = Number(step.element_token.slice(5));
        checks++;
        click(index);
        return { outcome: "checked", verified: checked.includes(index) };
      },
    );
    claimed = outcome.ok;
  } else {
    let frame;
    const result = await runComputerStream({
      signal: AbortSignal.timeout(5000),
      goal: "Select cells 1 to 8, in order.",
      display: {
        id: "simulated",
        width: 800,
        height: 100,
        async capture() {
          captures++;
          return { width: 800, height: 100, jpeg: Buffer.from(JSON.stringify(checked)) };
        },
        async send([event]) {
          click(Math.floor(event.x * 8));
        },
        close() {},
      },
      check() {},
      approve: async () => true,
      judge: async () => {
        checks++;
        return true;
      },
      open: async ({ onCommand }) => {
        const propose = (result) => {
          const index = JSON.parse(frame.jpeg.toString()).length;
          const next =
            result?.changed === false
              ? { action: "pause" }
              : index === 8
                ? { action: "done" }
                : { action: "click", x: (index + 0.5) / 8, y: 0.5 };
          void onCommand(frame.id, { ...next, frame: frame.id, reason: "Check the next cell" });
        };
        return {
          frame(value) {
            frame = value;
            changes++;
          },
          steer: () => propose(),
          result: (_, reply) => propose(reply),
          close() {},
        };
      },
    });
    claimed = result.status === "completed";
  }
  const completionMs = elapsed(start);
  const wanted = ignored == null ? expected : expected.slice(0, ignored + 1);
  const unintendedActions = clicks.filter((n, i) => n !== wanted[i]).length;
  const correct = checked.length === expected.length && expected.every((n, i) => checked[i] === n);
  assert.deepEqual(clicks, wanted);
  assert.equal(correct, ignored == null);
  assert.equal(claimed, correct);
  return {
    mode,
    ignored,
    firstActionMs,
    completionMs,
    actions: clicks.length,
    checks,
    captures,
    framesSent: changes,
    correct,
    claimed,
    unintendedActions,
    inferenceUsd: null,
    relayBytes: 0,
  };
}

export async function compareControlPaths() {
  const trials = [];
  for (const ignored of [null, 3]) for (const mode of ["sequence", "live"]) trials.push(await run(mode, ignored));
  return { target: "8 simulated controls; scripted commands; no hardware, model or relay", trials };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await compareControlPaths(), null, 2));
}
