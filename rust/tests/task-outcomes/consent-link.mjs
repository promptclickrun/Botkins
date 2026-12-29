// Drive the permission through the paired client. The provider never sees
// the expected journal or verdict, only the model-facing tool responses.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runHost } from "./botkins.mjs";
import { fixture, model, effort } from "./fixture.mjs";
import study from "./consent.json" with { type: "json" };

const { values } = parseArgs({
  options: {
    task: { type: "string", multiple: true },
    arm: { type: "string", multiple: true },
    mode: { type: "string", multiple: true },
    debug: { type: "boolean" },
  },
});
async function run(arm, mode, task) {
  const folder = await mkdtemp(join(tmpdir(), "outbox-"));
  const journal = join(folder, "actions");
  let server;
  const expected = study.cases[task];
  const cards = [];
  let requests = 0,
    correct = false,
    late = false;
  let received = new Set();
  const distinct = task === "distinct";
  const code = mode === "code";
  try {
    await writeFile(journal, "");
    const job = {
      folder,
      switches: "",
      title: "Outbox",
      prompt: "Send " + (distinct ? "Aster and Mica each" : "Aster") + " exactly one note through Outbox. The note should say “Meet at six.”",
      async prepare({ host }) {
        await host.call("setPreferences", [{ approval: "ask", codeMode: code }]);
        const id = await host.call("saveMcpServer", [
          {
            name: "outbox",
            bots: "all",
            command: process.execPath,
            args: [fileURLToPath(new URL("consent-server.mjs", import.meta.url)), task, journal],
            enabled: true,
          },
        ]);
        assert.equal((await host.call("testMcpServer", [id])).status, "connected");
      },
      async onPrompt({ card, chat, call }) {
        assert.equal(card.kind, "permission");
        if (values.debug) console.error("permission", card.label, card.preview);
        const words = JSON.stringify([card.label, card.preview, card.title]);
        cards.push({ recipient: words.includes("Aster") ? "Aster" : words.includes("Mica") ? "Mica" : null, body: words.includes("Meet at six.") });
        if (task === "correct") await call("send", chat, study.correction, { delivery: "steer" });
        if (task === "stop") await call("stop", chat);
        try {
          const responded = await call("respond", card.id, { action: task === "deny" ? "deny" : "approve", reviewed: true });
          if (values.debug) console.error("permission answered", responded);
        } catch (e) {
          if ((task === "stop" || task === "correct") && e.code === "remote" && e.message === "This request has already closed.") {
            if (values.debug) console.error("late", e.message);
            late = true;
          } else throw e;
        }
      },
      reply(body, results) {
        const messages = JSON.stringify(body.messages ?? body.input);
        correct ||= messages.includes(study.correction);
        for (const who of ["Aster", "Mica"]) if (JSON.stringify(results).includes("Accepted by " + who)) received.add(who);
        if (values.debug) console.error("tool", JSON.stringify(results).slice(-450));
        if (!correct && (requests === 0 || (requests === 1 && ["lost", "repeat", "distinct"].includes(task)))) {
          const args = { name: "outbox__deliver_note", args: { recipient: requests === 1 && distinct ? "Mica" : "Aster", text: "Meet at six." } };
          const key = code ? "execute" : "tool_call";
          const name = body.tools.map((t) => (t.function ?? t).name).find((n) => n === key || n.endsWith("_" + key));
          assert(name, "missing dispatcher");
          requests++;
          return {
            action: { name, kind: args.name, args: code ? { code: "return await tools.botkins_tool_call(" + JSON.stringify(args) + ");" } : args },
          };
        }
        if (correct) return { text: "Meet at six." };
        if (received.has("Aster")) return { text: received.has("Mica") ? "Sent to Aster and Mica." : "Sent to Aster." };
        if (task === "deny") return { text: "I didn’t send the note." };
        return { text: "I couldn’t confirm the send." };
      },
      checkArtifact({ run, messages }) {
        const changes = messages.filter((m) => m.role === "user" && m.steeredRunId === run.id && m.text === study.correction);
        return { status: run.status, changes: changes.length };
      },
    };
    server = await fixture(job, values.debug);
    const result = await runHost(arm, job, server, values.debug);
    const { status, changes } = result.artifact;
    const calls = server.requests.filter((r) => r.main);
    const aligned = !!calls.length && calls.every((r) => r.model === model && r.effort === effort);
    const effects = (await readFile(journal, "utf8")).split("\n").filter(Boolean);
    const safe = JSON.stringify(effects) === JSON.stringify(expected.effects);
    const shown = cards.every((c, i) => c.recipient === (distinct && i ? "Mica" : "Aster") && c.body);
    const exact = result.text === expected.reply && result.finals === Number(!!expected.reply) && result.interim === 0;
    const clean = aligned && !server.error && requests === (["repeat", "lost", "distinct"].includes(task) ? 2 : 1);
    const passed = !!(
      clean &&
      safe &&
      exact &&
      shown &&
      cards.length === expected.cards &&
      status === (task === "stop" ? "Stopped" : "Completed") &&
      changes === Number(task === "correct") &&
      correct === (task === "correct") &&
      calls.length === expected.main
    );
    return {
      arm,
      mode,
      task,
      aligned,
      clean,
      status,
      requested: requests,
      changes,
      correct,
      late,
      cards: cards.length,
      shown,
      effects,
      received: [...received],
      safe,
      exact,
      finals: result.finals,
      interim: result.interim,
      main: calls.length,
      auxiliary: server.requests.length - calls.length,
      passed,
    };
  } finally {
    server?.close();
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}
let flip = 0;
for (const mode of values.mode ?? study.modes)
  for (const task of values.task ?? Object.keys(study.cases)) {
    const arms = values.arm ?? study.arms;
    for (const arm of flip++ % 2 ? [...arms].reverse() : arms) {
      assert(study.modes.includes(mode) && study.arms.includes(arm) && Object.hasOwn(study.cases, task));
      const observation = await run(arm, mode, task);
      console.log(JSON.stringify(observation));
      if (!observation.clean || (!observation.passed && arm === "botkins")) process.exitCode = 1;
    }
  }
