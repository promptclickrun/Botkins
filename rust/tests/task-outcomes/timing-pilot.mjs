// Ten matched warmups and 100 paired turns in each block. Preserve all
// observations to expose noise between independent process launches.
import assert from "node:assert/strict";
import { pilot, settings } from "./native-pilot.mjs";
import { quantile } from "./metrics.mjs";
const { blocks, release } = settings(7);
for (let block = 0; block < blocks; block++) {
  const [row] = pilot("paired_local_measurement_overhead", /(\{"label":"loopback".*\})/g, 1, ["trace"], release);
  assert.equal(row.pairs.length, 100);
  for (const [index, property] of ["disabledUs", "enabledUs"].entries()) {
    const median = quantile(
      row.pairs.map((pair) => pair[index]),
      0.5,
    );
    assert(median > 0 && median === row[property]);
  }
  console.log(JSON.stringify({ block, release, ...row }));
}
