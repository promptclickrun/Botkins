// One real desktop input, a streamed host reply and a fresh connection.
// The same current renderer is used even for the original host. Compare
// each presentation with the oracle, never with its own completion flag.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { latestReply } from "../../../desktop/src/shared/answerParts.ts";
import { startRenderer } from "../../../desktop/test/outcome-surface.mjs";
import contract from "../../../contracts/answer-delivery.json" with { type: "json" };
import { runHost } from "./botkins.mjs";
import { answers } from "./answer-cases.mjs";
import { delivery } from "./display.mjs";
import { fixture, model, effort } from "./fixture.mjs";

const { values } = parseArgs({
  options: {
    width: { type: "string", multiple: true },
    task: { type: "string", multiple: true },
    arm: { type: "string", multiple: true },
    debug: { type: "boolean" },
  },
});
const tasks = answers.filter(([name]) => !values.task || values.task.includes(name));
const widths = (values.width ?? [420, 1100]).map(Number);
assert(
  tasks.length && (!values.task || tasks.length === values.task.length) && widths.every((w) => Number.isSafeInteger(w) && w >= 320 && w <= 3840),
);
const ui = await startRenderer();
const ids = (rows) => rows.map((m) => [m.runId, m.botId, m.answerId, m.segmentId, m.answerPartCount, m.text]);
async function exercise(arm, width, [task, parts, expected]) {
  assert(["control", "botkins"].includes(arm));
  const original = arm === "control";
  const folder = await mkdtemp(join(tmpdir(), "complete-reply-"));
  let server;
  try {
    const job = {
      folder,
      switches: "trace",
      responses: true,
      prompt: contract.request,
      prepare: async () => {},
      reply: () => ({ parts }),
      display: ui.display({ width, diagnostics: true, debug: values.debug }),
      checkArtifact: async ({ finals, surface, reconnect }) => {
        const next = await reconnect();
        const stable = JSON.stringify(ids(next.finals)) === JSON.stringify(ids(finals));
        const exact = finals.length === expected.length && finals.every((m, i) => m.text === expected[i]);
        const copy = latestReply(next.messages) === expected.join("\n\n");
        const group = finals.at(-1)?.answerId;
        const identified =
          finals.at(-1)?.answerPartCount === expected.length &&
          (expected.length === 1 ||
            (!!group &&
              finals.every((m) => m.answerId === group && m.segmentId) &&
              new Set(finals.map((m) => m.segmentId)).size === expected.length));
        return { exact, identified, stable, copy, ...(await surface.testReply(next)) };
      },
    };
    server = await fixture(job, values.debug);
    const result = await runHost(arm, job, server, values.debug);
    const { exact, stable, copy, identified, reload, pagesRead, stableFocus, beginning, firstTop, scrollDelta, scrollRange } = result.artifact;
    const main = server.requests.filter((r) => r.main);
    const aligned =
      !server.error &&
      main.length === 1 &&
      main[0].wire === "responses" &&
      main[0].model === model &&
      main[0].effort === effort &&
      !main[0].results &&
      !main[0].action;
    const display = delivery(result, !original);
    const positioned = original || (beginning && pagesRead === Number(expected.length > 1));
    const ready = aligned && result.code === 0 && positioned && stable && reload && stableFocus && Math.abs(scrollDelta) <= 1 && display.passed;
    const passed = ready && exact && copy && (original || identified);
    console.log(
      JSON.stringify({
        arm,
        width,
        task,
        aligned,
        main: main.length,
        auxiliary: server.requests.length - main.length,
        expected: expected.length,
        finals: result.finals,
        interim: result.interim,
        exact,
        stable,
        copy,
        identified,
        reload,
        pagesRead,
        beginning,
        firstTop,
        stableFocus,
        scrollDelta,
        scrollRange,
        client: result.client,
        ready,
        passed,
      }),
    );
    if (!aligned || (!original && !passed)) process.exitCode = 1;
  } finally {
    server?.close();
    await rm(folder, { recursive: true, force: true, maxRetries: 4 });
  }
}
try {
  for (const [i, width] of widths.entries())
    for (const [j, row] of tasks.entries()) {
      const order = (i + j) % 2 ? ["botkins", "control"] : ["control", "botkins"];
      for (const arm of values.arm ?? order) await exercise(arm, width, row);
    }
} finally {
  await ui.stop();
}
