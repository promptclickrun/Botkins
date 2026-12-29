// Measure actual native discovery, first request, and whole turn separately.
// Every block opens a private session and five follow-ups. Include the cost
// of starting fresh Node stdio servers. Do not charge the Cargo launch.
import assert from "node:assert/strict";
import { pilot, settings } from "./native-pilot.mjs";

const { blocks, release } = settings(6);
for (let block = 0; block < blocks; block++) {
  // Reverse and rotate the four arms across independent sessions.
  const order = [
    [false, false],
    [true, false],
    [true, true],
    [false, true],
  ];
  if (block % 2) order.reverse();
  const start = Math.floor(block / 2) % order.length;
  for (const [enabled, literal] of [...order.slice(start), ...order.slice(0, start)]) {
    const rows = pilot(
      "mcp::discovery_pilot",
      /DISCOVERY_PILOT (\{.*\})/g,
      24,
      ["trace", enabled && "capabilities", literal && "literal-rules"],
      release,
    );
    for (const row of rows) {
      assert.equal(row.enabled, enabled);
      assert.equal(row.literal, literal);
      assert.equal(row.hits, row.warm && enabled ? row.servers : 0);
      assert.equal(row.lists, enabled ? row.servers + row.round * Number(row.used) : row.servers * (1 + row.round));
      assert(
        Number.isSafeInteger(row.discoveryUs) && row.discoveryUs >= 0 && row.discoveryUs <= row.firstRequestUs && row.firstRequestUs <= row.turnUs,
      );
      console.log(JSON.stringify({ block, ...row }));
    }
  }
}
