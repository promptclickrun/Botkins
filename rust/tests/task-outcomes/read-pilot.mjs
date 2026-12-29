// Both arms use one compiled native harness. The timer is inside the
// admitted connector, so launching Cargo makes no contribution to it.
import assert from "node:assert/strict";
import { pilot, settings } from "./native-pilot.mjs";

const { blocks, release } = settings(6);
for (let block = 0; block < blocks; block++) {
  for (const parallel of block % 2 ? [true, false] : [false, true]) {
    const rows = pilot("parallel::read_pilot", /READ_PILOT (\{.*\})/g, 45, [parallel && "parallel-reads"], release);
    for (const row of rows) {
      assert.equal(row.parallel, parallel);
      assert(row.peak <= 4 && row.peak <= row.count);
      console.log(JSON.stringify({ block, ...row }));
    }
  }
}
