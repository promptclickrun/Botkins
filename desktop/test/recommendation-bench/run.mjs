// Offline only. No input files, live providers, connectors or workspace state.
import { fixtures } from "./fixtures.mjs";
import { runSuite } from "./replay.mjs";
import { report } from "./report.mjs";
import { summary } from "./summary.mjs";

const cases = fixtures();
const repeats = 3;
const result = report(await runSuite(cases, repeats), cases, repeats);
console.log(process.argv.includes("--json") ? JSON.stringify(result, null, 2) : summary(result));
