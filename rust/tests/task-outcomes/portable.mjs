// Compare closed-loop execution of identical disposable services.
// No real credentials, devices, repositories, publication or model calls.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, copyFile, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { fixture, model, effort } from "./fixture.mjs";
import { runCLI } from "./competitors.mjs";
import { runHost } from "./botkins.mjs";
import { sample, grade } from "./portable-oracle.mjs";
import { scriptFor } from "./portable-policy.mjs";
import spec from "./portable.json" with { type: "json" };

const { values } = parseArgs({
  options: {
    harness: { type: "string", multiple: true },
    task: { type: "string", multiple: true },
    repeats: { type: "string" },
    debug: { type: "boolean" },
  },
});
const arms = values.harness ?? spec.harnesses;
const tasks = values.task ?? Object.keys(spec.cases);
const repeats = Number(values.repeats ?? spec.repeats);
assert(repeats > 0 && Number.isSafeInteger(repeats));
assert(arms.every((a) => spec.harnesses.includes(a)) && tasks.every((t) => Object.hasOwn(spec.cases, t)));
const ms = (value) => (Number.isFinite(value) ? Math.round(value * 10) / 10 : null);
async function run(harness, task, repeat) {
  const home = await mkdtemp(join(tmpdir(), "outcome-workflow-"));
  const folder = join(home, "work");
  const path = join(folder, "fixture-state.json");
  const { state: before, prompt, snapshot } = sample(task, repeat);
  const policy = scriptFor(spec.cases[task].family);
  let server;
  try {
    await mkdir(folder);
    await writeFile(path, JSON.stringify(before));
    await copyFile(new URL("portable-service.mjs", import.meta.url), join(folder, "fixture-service.mjs"));
    const job = { folder, prompt, task, switches: "", portable: true, reply: policy.reply };
    server = await fixture(job, values.debug);
    const { start, end, text, code, timedOut, setup } =
      harness === "control" || harness === "botkins"
        ? await runHost(harness, job, server, values.debug)
        : await runCLI(harness, home, job, server, values.debug);
    const state = JSON.parse(await readFile(path, "utf8"));
    const requests = server.requests.filter((r) => r.main);
    const first = requests.at(0),
      last = requests.at(-1);
    const actions = requests.map((r) => r.action).filter(Boolean);
    const aligned = !server.error && requests.length === actions.length + 1 && requests.every((r) => r.model === model && r.effort === effort);
    const score = grade({ before, state, text, code, actions, evidence: policy.count(), timeout: timedOut || end - start > spec.deadlineMs });
    if (values.debug) console.error(state.steps, actions, score);
    return {
      volume: server.volume,
      harness,
      task,
      repeat,
      snapshot,
      ...score,
      aligned,
      requests: requests.length,
      auxiliary: server.requests.length - requests.length,
      tools: actions.length,
      bytes: requests.reduce((sum, r) => sum + r.bytes, 0),
      model: first?.model,
      effort: first?.effort,
      wire: first?.wire,
      setupMs: ms(setup),
      elapsedMs: ms(end - start),
      totalMs: ms(end - start + setup),
      firstRequestMs: ms(first?.received - start),
      toolRoundTripMs: ms(requests[1]?.received - first?.finished),
      deliveryMs: ms(end - last?.finished),
    };
  } catch (e) {
    if (values.debug) console.error(e);
    return { harness, task, repeat, snapshot, outcome: "adapter-error" };
  } finally {
    server?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}
for (let repeat = 0; repeat < repeats; repeat++)
  for (const task of tasks) {
    const n = (repeat + Object.keys(spec.cases).indexOf(task)) % arms.length;
    const order = arms.slice(n).concat(arms.slice(0, n));
    for (const harness of repeat % 2 ? order.reverse() : order) {
      const row = await run(harness, task, repeat);
      console.log(JSON.stringify(row));
      if (!row.aligned) process.exitCode = 1;
    }
  }
