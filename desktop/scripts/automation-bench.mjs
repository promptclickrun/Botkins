/**
 * Run from desktop: node scripts/automation-bench.mjs [iterations] (default 3).
 * Set BOTKINS_CHROMIUM_PATH to select an installed Chromium. Runs offline on
 * about:blank with an ephemeral profile. Exit status 1 means an invariant failed.
 * JSON reports per-trial driver calls, CDP requests, JSON payload bytes and wall
 * time through independent DOM proof. Setup and Chromium launch are excluded.
 * No provider runs, so token usage and dollar cost are not estimated.
 */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { AutomationMetrics } from "../desktop/automation-metrics.mjs";
import { NativeBrowserEngine } from "../desktop/browser/native-engine.mjs";

const context = { botId: "fixture", chatId: "fixture" };
const values = {
  "given-name": "Example", "family-name": "Fixture", "address-line1": "1 Example St",
  "address-line2": "Suite 2", "address-level2": "Sample", "postal-code": "00000", country: "ZZ",
};
const controls = Object.keys(values).map(field => field === "country"
  ? '<select autocomplete="country"><option></option><option value="ZZ">Example</option></select>'
  : `<input autocomplete="${field}">`);
const proof = `Object.entries(${JSON.stringify(values)}).every(([field, expected]) =>
  document.querySelector('[autocomplete="' + field + '"]')?.value === expected)`;

function fill({ action, field, ref }) {
  return action === "type" ? { action, ref, text: values[field], clear: true } : { action, ref, value: values[field] };
}

export async function benchmark(iterations = 3) {
  assert(Number.isInteger(iterations) && iterations >= 1 && iterations <= 100, "Expected 1 to 100 iterations");
  const engine = new NativeBrowserEngine({ persist: false, headless: true });
  const metrics = new AutomationMetrics();
  const trials = [];
  const evaluate = async expression => (await engine.call("browser_eval", { expression })).value;
  const setup = html => evaluate(`document.body.innerHTML = ${JSON.stringify(html)}; true`);
  try {
    await engine.call("browser_tabs");
    let requests = 0;
    const send = engine.cdp.send.bind(engine.cdp);
    engine.cdp.send = (...args) => { requests++; return send(...args); };

    async function trial(scenario, run) {
      let calls = 0, bytes = 0;
      const start = performance.now(), before = requests;
      const call = async (name, args = {}) => {
        calls++;
        const result = await metrics.wrap("browser", name, args, () => engine.call(name, args), context);
        bytes += Buffer.byteLength(JSON.stringify({ name, args })) + Buffer.byteLength(JSON.stringify(result));
        return result;
      };
      const { goalMet, claimed } = await run(call);
      const ms = Math.round(performance.now() - start);
      metrics.recordGoal({ met: goalMet, claimed, elapsedMs: ms }, context);
      assert.equal(goalMet, scenario !== "ignoredEdit", `${scenario} goal mismatch`);
      trials.push({ scenario, goalMet, claimed, ms, toolCalls: calls, cdpRequests: requests - before, jsonBytes: bytes });
    }

    for (let i = 0; i < iterations; i++) {
      for (const scenario of ["serial", "batch", "changedForm", "ignoredEdit"]) {
        const changed = scenario === "changedForm";
        await setup(changed ? `<input>${controls.toReversed().join("")}` : controls.join(""));
        if (scenario === "ignoredEdit") {
          await evaluate(`document.querySelector('input').oninput = function() { this.value = '' }; true`);
        }
        await trial(scenario, async call => {
          let snapshot;
          const read = async () => snapshot = await call("browser_snapshot");
          const bindings = changed ? await metrics.resolveForm(read, context)
            : (await read()).elements.filter(el => Object.hasOwn(values, el.autocomplete)).map(el => ({
              action: el.role === "textbox" ? "type" : "select", field: el.autocomplete, ref: el.ref,
            }));
          assert.equal(bindings?.length, 7);
          const steps = bindings.map(fill);
          let batch;
          if (scenario === "serial") {
            for (const { action, ...args } of steps) await call(`browser_${action}`, args);
          } else {
            batch = await call("browser_batch", { steps });
            if (scenario !== "ignoredEdit" || batch.ok) {
              assert.equal(batch.ok, true);
              assert.equal(batch.completedSteps, 7);
            } else assert.equal(batch.failedStep, 1);
          }
          const verified = (await call("browser_eval", { expression: proof })).value;
          if (scenario === "batch") {
            assert(metrics.rememberForm(steps, snapshot.elements, { ...batch, verified }, context));
          }
          return { goalMet: verified, claimed: batch ? batch.ok : true };
        });
      }
      await setup('<button type="button">Add</button><output>0</output>');
      await evaluate(`document.querySelector('button').onclick = () => setTimeout(() => {
        const count = document.querySelector('output');
        count.value = String(Number(count.value) + 1);
        count.dataset.ready = 'true';
      }, 180); true`);
      await trial("delayedAdd", async call => {
        const batch = await call("browser_batch", { steps: [
          { action: "click", selector: "button" },
          { action: "wait", selector: 'output[data-ready="true"]', timeoutMs: 3000 },
        ], verify: [{ selector: "output", textEquals: "1", timeoutMs: 3000 }] });
        assert.equal(batch.ok, true);
        assert.equal(batch.results[1].result.matched, true);
        const goalMet = (await call("browser_eval", { expression: `document.querySelector('output').value === '1'` })).value;
        return { goalMet, claimed: batch.ok };
      });
    }
    const summary = {};
    for (const name of new Set(trials.map(t => t.scenario))) {
      const rows = trials.filter(t => t.scenario === name);
      const sorted = rows.map(t => t.ms).sort((a, b) => a - b);
      summary[name] = { medianMs: sorted[Math.ceil(sorted.length / 2) - 1],
        goalsMet: rows.filter(t => t.goalMet).length, trials: rows.length };
    }
    return { summary, trials, driver: metrics.snapshot(), modelCost: null };
  } finally {
    await engine.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await benchmark(Number(process.argv[2] ?? 3)), null, 2));
}
