import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import assert from "node:assert/strict";
import { runHost } from "./botkins.mjs";
import { fixture, repository, effort, model } from "./fixture.mjs";
import { delivery } from "./display.mjs";
import { startRenderer } from "../../../desktop/test/outcome-surface.mjs";

const { values } = parseArgs({
  options: {
    debug: { type: "boolean" },
    width: { type: "string", multiple: true },
    arm: { type: "string", multiple: true },
    task: { type: "string", multiple: true },
    repeats: { type: "string", default: "1" },
  },
});
assert(Number.isSafeInteger(Number(values.repeats)) && Number(values.repeats) > 0);
assert((values.task ?? []).every((t) => ["brief", "off", "recovery"].includes(t)));
const ui = await startRenderer();
try {
  for (let iteration = 0; iteration < Number(values.repeats); iteration++) {
    for (const width of (values.width ?? [1100, 420]).map(Number)) {
      for (const task of values.task ?? ["brief", "recovery", "off"]) {
        const arms = values.arm ?? (task === "off" ? ["botkins"] : iteration % 2 ? ["botkins", "control"] : ["control", "botkins"]);
        for (const arm of arms) {
          assert(["control", "botkins"].includes(arm));
          const folder = await mkdtemp(join(tmpdir(), "origin-ui-"));
          let server;
          try {
            const diagnostics = task !== "off";
            const job = await repository(folder, diagnostics ? task : "brief", iteration);
            job.switches = diagnostics ? "trace" : "";
            job.display = ui.display({ width, diagnostics, debug: values.debug });
            server = await fixture(job, values.debug);
            const result = await runHost(arm, job, server, values.debug);
            const same = server.requests.filter((r) => r.main).every((r) => r.model === model && r.effort === effort);
            const proof = job.proofs.every((fact) => server.seen.has(fact));
            const exact = result.text === job.proofs.join("\n");
            const c = result.client;
            const { origin, measured, passed: shown } = delivery(result, diagnostics && arm === "botkins");
            const passed =
              same &&
              proof &&
              exact &&
              shown &&
              !server.error &&
              result.code === 0 &&
              (arm === "control" || !diagnostics || result.trace?.hostCommitUs > 0);
            console.log(
              JSON.stringify({
                task,
                arm,
                width,
                iteration,
                diagnostics,
                same,
                proof,
                exact,
                origin,
                measured,
                passed,
                client: c,
                calls: server.requests.filter((r) => r.main).length,
                hostUs: result.trace?.hostCommitUs ?? null,
              }),
            );
            assert(passed);
          } finally {
            server?.close();
            await rm(folder, { recursive: true, force: true, maxRetries: 4 });
          }
        }
      }
    }
  }
} finally {
  await ui.stop();
}
