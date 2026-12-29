// A new Link session begins with the most recent 60 rows. Compare them
// against the complete transcript before letting the normal phone paging
// decision fetch any missing part. Never submit another turn.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as parts from "../../../desktop/src/shared/answerParts.ts";
import { runHost } from "./botkins.mjs";
import { fixture, model, effort } from "./fixture.mjs";
import { timeline } from "./warm.mjs";

const project = timeline();
const directory = await mkdtemp(join(tmpdir(), "answer-pages-"));
async function trial(count) {
  const expected = Array.from({ length: count }, (_, i) => "Part " + (i + 1) + ".");
  const items = expected.map((text) => ({ text, phase: "final_answer" }));
  if (count > 60) items.splice(5, 0, { text: "Checking.", phase: "commentary" });
  const job = {
    folder: directory,
    prompt: "Give me the complete answer.",
    responses: true,
    prepare: async () => {},
    reply: () => ({ parts: items }),
    checkArtifact: async ({ reconnect }) => {
      const { watched, messages, earlier, runs } = await reconnect();
      const run = runs.at(-1);
      const { activeFork, layout } = watched;
      let rows = watched.messages,
        from = watched.from;
      const visible = project(rows, run).length;
      const initial = rows.length;
      let pages = 0;
      for (;;) {
        const next = parts.earlierAnswer(rows, from);
        if (!next) break;
        assert.equal(next, messages.at(-1).answerId);
        const older = await earlier(from);
        assert(older && older.from < from && older.from + older.messages.length === from);
        assert.equal(older.layout, layout);
        assert.equal(older.activeFork, activeFork);
        rows = [...older.messages, ...rows];
        from = older.from;
        pages++;
      }
      const exact = JSON.stringify(project(rows, run)) === JSON.stringify(expected);
      const same = (r) => r.filter((m) => m.role === "assistant" && !m.interim).map((m) => [m.answerId, m.segmentId, m.text]);
      const stable = JSON.stringify(same(rows)) === JSON.stringify(same(messages));
      const copy = parts.latestReply(rows) === expected.join("\n\n");
      return { visible, initial, pages, exact, stable, copy };
    },
  };
  const server = await fixture(job);
  try {
    const result = await runHost("botkins", job, server);
    const main = server.requests.filter((r) => r.main);
    const aligned =
      !server.error &&
      main.length === 1 &&
      server.requests.length === 1 &&
      main[0].model === model &&
      main[0].effort === effort &&
      main[0].wire === "responses" &&
      !main[0].results &&
      !main[0].action;
    const a = result.artifact;
    const passed =
      aligned &&
      result.finals === count &&
      result.code === 0 &&
      a.exact &&
      a.stable &&
      a.copy &&
      a.initial === 60 &&
      a.pages === Math.ceil(items.length / 60) - 1;
    console.log(JSON.stringify({ arm: "botkins", task: String(count), main: main.length, aligned, finals: result.finals, ...a, passed }));
    if (!passed) process.exitCode = 1;
  } finally {
    server.close();
  }
}
try {
  for (const count of [60, 61, 125]) await trial(count);
} finally {
  await rm(directory, { recursive: true, force: true, maxRetries: 4 });
}
