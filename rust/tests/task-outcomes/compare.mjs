import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cases, hostFlags, maxOps, scenario } from "./cases.mjs";
import { fixture, tasks, model, effort } from "./fixture.mjs";
import { runCLI } from "./competitors.mjs";
import { runHost } from "./botkins.mjs";
import recipe from "./synthesis.json" with { type: "json" };
import { quote } from "./quote.mjs";
import { sourceIndex, localSolver, diagnostics, suppliedText } from "./synthesis.mjs";

const { values } = parseArgs({
  options: {
    harness: { type: "string", multiple: true },
    task: { type: "string", multiple: true },
    extended: { type: "boolean" },
    repeats: { type: "string", default: "1" },
    debug: { type: "boolean" },
    local: { type: "string", multiple: true },
  },
});
const local = values.local;
const solve = local ? await localSolver(Number(process.env.OUTCOMES_QWEN_PORT ?? 16439)) : null;
const harnesses = values.harness ?? (local ? recipe.harnesses : ["control", "botkins", "oppi", "pi", "hermes", "codex", "openclaw"]);
const requested = values.task ?? (local ? Object.keys(recipe.seeds) : values.extended ? cases : tasks);
if (
  local &&
  (!local.every((s) => ["plain", "literal"].includes(s)) ||
    !requested.every((t) => Object.hasOwn(recipe.seeds, t)) ||
    Number(values.repeats) > recipe.repeats)
)
  throw Error("Unknown synthesis condition or scenario");
if (!Number.isSafeInteger(Number(values.repeats)) || Number(values.repeats) <= 0 || !requested.every((t) => cases.includes(t)))
  throw Error("Invalid repetition or case");
function classify({ timedOut, failed, code, requests, aligned, evidence, exact, valid, badInjection, throttle }) {
  if (timedOut) return "timeout";
  if (failed) return "fixture";
  if (!requests.length) return "no-request";
  if (!aligned) return "unaligned";
  if (badInjection) return "fixture";
  if (code) return throttle && requests.at(-1).rejected === 429 ? "rate-limit" : "process";
  if (evidence !== 3) return "missing-evidence";
  if (!exact) return "format";
  return valid ? "verified" : "extra-work";
}
const ms = (value) => (Number.isFinite(value) ? Math.round(value * 10) / 10 : null);
async function run(harness, task, repeat, condition) {
  const home = await mkdtemp(join(tmpdir(), "outcomes-"));
  const dir = join(home, "work");
  let server;
  try {
    await mkdir(dir);
    const job = await scenario(dir, task, solve ? sourceIndex(task, repeat) : repeat);
    let observed;
    if (solve)
      job.synthesize = (request, results) => {
        observed = suppliedText(results);
        return solve(request, results, condition);
      };
    job.switches = hostFlags[harness];
    server = await fixture(job, values.debug);
    const host = Object.hasOwn(hostFlags, harness);
    const result = host ? await runHost(harness, job, server, values.debug) : await runCLI(harness, home, job, server, values.debug);
    const { start, end, setup, text, code, timedOut } = result;
    const requests = server.requests.filter((r) => r.main);
    const first = requests.at(0),
      last = requests.at(-1);
    const operations = requests.filter((r) => r.action);
    const visible = solve ? new Set([...(observed ?? "").matchAll(/(?:first|middle|last)=[0-9a-f]{8}\b/g)].map(([s]) => s)) : server.seen;
    const evidence = job.proofs.filter((proof) => visible.has(proof)).length;
    const exact = text.replaceAll("\r\n", "\n") === job.proofs.join("\n");
    const aligned = requests.length > 0 && requests.every((row) => row.effort === effort && row.model === model);
    const rejected = requests.filter((r) => r.rejected === 429).length;
    const badInjection = rejected !== Number(Boolean(job.throttle));
    const valid = operations.length > 0 && operations.length <= maxOps(task) && (task !== "recovery" || operations.length === 2);
    let outcome = classify({
      timedOut,
      failed: server.error,
      code,
      requests,
      aligned,
      evidence,
      exact,
      valid,
      badInjection,
      throttle: job.throttle,
    });
    let inference;
    if (solve) {
      const final = requests.filter((r) => r.solver);
      if (final.length !== 1 || last !== final[0]) outcome = "fixture";
      else {
        inference = { ...last.solver, ...diagnostics(text, job.proofs, visible) };
        if (recipe.probe.includes(harness) && !inference.overflow) {
          const proposal = quote(job.prompt, observed, text);
          inference.shadow = { proposed: proposal != null, exact: proposal != null && proposal === job.proofs.join("\n") && valid && evidence === 3 };
        }
        if (inference.overflow && !code && !timedOut) outcome = "context-limit";
      }
    }
    return {
      volume: server.volume,
      ...(solve ? { inference, wireModel: first?.model, wireEffort: first?.effort } : {}),
      harness,
      task,
      repeat,
      outcome,
      snapshot: job.snapshot,
      sourceBytes: job.bytes,
      exact,
      exitedCleanly: code === 0 && !timedOut,
      evidence,
      aligned,
      rejected,
      supplied: requests.length - rejected,
      setupMs: ms(setup),
      elapsedMs: ms(end - start),
      totalMs: ms(end - start + setup),
      firstRequestMs: ms(first?.received - start),
      toolRoundTripMs: ms(requests[1]?.received - first?.finished),
      deliveryMs: ms(end - last?.finished),
      requests: requests.length,
      auxiliary: server.requests.length - requests.length,
      tools: operations.length,
      kind: operations[0]?.action ?? null,
      bytes: requests.reduce((s, r) => s + r.bytes, 0),
      model: solve ? recipe.model : (first?.model ?? null),
      effort: solve ? null : (first?.effort ?? null),
      wire: first?.wire ?? null,
    };
  } catch (error) {
    if (values.debug) console.error(error);
    return { harness, task, repeat, outcome: "adapter-error" };
  } finally {
    server?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

for (let repeat = 0; repeat < Number(values.repeats); repeat++) {
  for (const task of requested) {
    const rotation = (repeat + cases.indexOf(task)) % harnesses.length;
    const order = harnesses.slice(rotation).concat(harnesses.slice(0, rotation));
    const variants = local ? [...local] : [null];
    if (repeat % 2) variants.reverse();
    for (const harness of repeat % 2 ? order.reverse() : order)
      for (const condition of variants) {
        if (local && condition === "literal" && !recipe.probe.includes(harness)) continue;
        const row = await run(harness, task, repeat, condition);
        console.log(JSON.stringify(row));
        if (!row.aligned || ["timeout", "adapter-error", "fixture", "process", "no-request"].includes(row.outcome)) process.exitCode = 1;
      }
  }
}
