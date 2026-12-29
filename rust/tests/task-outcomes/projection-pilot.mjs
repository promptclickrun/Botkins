// Use one priming sequence and one follow-up per fresh test. Compare bytes
// including re-expansion and priming. No tokenizer or billing estimates.
import assert from "node:assert/strict";
import { pilot, settings } from "./native-pilot.mjs";
const { blocks, release } = settings(2);
for (let block = 0; block < blocks; block++) {
  for (const enabled of block % 2 ? [true, false] : [false, true]) {
    const rows = pilot("projection::projection_pilot", /PROJECTION_PILOT (\{.*\})/g, 4, [enabled && "projection"], release);
    assert.equal(new Set(rows.map((r) => JSON.stringify([r.detail, r.code]))).size, 4);
    for (const row of rows) {
      assert.equal(row.enabled, enabled);
      assert.equal(row.warmRequests, 1 + Number(enabled && row.detail));
      assert.equal(row.primeRequests, 12);
      assert(row.firstBytes > 0 && row.warmBytes >= row.firstBytes && row.allBytes > row.warmBytes);
      console.log(JSON.stringify({ block, ...row }));
    }
  }
}
