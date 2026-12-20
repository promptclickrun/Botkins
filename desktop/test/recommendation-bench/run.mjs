// Offline only. No input files, live providers, connectors or workspace state.
import { fixtures } from "./fixtures.mjs";
import { runSuite } from "./replay.mjs";
import { report } from "./report.mjs";
import { summary } from "./summary.mjs";

const cases = fixtures();
const repeats = 3;
const reference = await runSuite(cases, repeats);
async function compare() {
  const { runHost } = await import("./host.mjs");
  const { parityReport } = await import("./parity.mjs");
  return parityReport(await runHost(cases, repeats), reference, cases, repeats);
}
const result = process.argv.includes("--host") ? await compare() : report(reference, cases, repeats);
console.log(process.argv.includes("--json") ? JSON.stringify(result, null, 2) : summary(result));
