// Count the visible request in a second, untimed experiment. Nothing is
// sent to a tokenizer service. Only counts are returned to a report.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import spec from "./reference.json" with { type: "json" };

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const count = (x) => Number.isSafeInteger(x) && x >= 0;
export function rateCard(pinned = false) {
  const bytes = readFileSync(new URL("../../../desktop/desktop/pricing/prices.json", import.meta.url));
  if (pinned) assert.equal(hash(bytes), spec.pricingSHA256, "review the rate card before repeating this experiment");
  const prices = JSON.parse(bytes)[spec.model];
  const million = (x) => Number((x * 1e6).toFixed(9));
  const card = {
    fresh: million(prices.input_cost_per_token),
    cached: million(prices.cache_read_input_token_cost),
    output: million(prices.output_cost_per_token),
  };
  assert.deepEqual(card, spec.pricesPerMillion);
  return card;
}

export function referenceEncoder(directory) {
  rateCard(true);
  const require = createRequire(resolve(directory, "package.json"));
  const table = "js-tiktoken/ranks/" + spec.encoding;
  assert.equal(hash(readFileSync(require.resolve(table))), spec.ranksSHA256, "unexpected token ranks");
  const { name, version } = JSON.parse(readFileSync(join(dirname(require.resolve("js-tiktoken")), "../package.json")));
  assert.equal(name + "@" + version, spec.tokenizer);
  const { Tiktoken } = require("js-tiktoken/lite");
  const codec = new Tiktoken(require(table));
  return (text) => codec.encode(text, [], []);
}

function reusable(longest) {
  return longest < spec.cacheMinimum ? 0 : Math.floor(longest / spec.cacheIncrement) * spec.cacheIncrement;
}
function prefix(a, b) {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

export function createMeter(encode) {
  const lanes = [[], []],
    rows = [];
  return {
    request(body, main, answer) {
      const input = body.input ?? body.messages;
      assert(typeof main === "boolean" && Array.isArray(input) && input.length > 0);
      const sent = encode(JSON.stringify([body.instructions ?? "", body.tools ?? [], input]));
      assert(sent.length > 0 && sent.length <= spec.maxInput, "outside the frozen pricing bracket");
      const lane = lanes[Number(main)];
      if (answer === null) {
        rows.push({ main, rejected: true, sent: sent.length, cached: 0, output: 0 });
        return;
      }
      const { action, text, parts } = answer;
      assert(!parts && (action ? typeof action.name === "string" && action.args && typeof action.args === "object" : typeof text === "string"));
      const output = encode(action ? JSON.stringify([action.name, action.args]) : text).length;
      const longest = lane.reduce((n, earlier) => Math.max(n, prefix(earlier, sent)), 0);
      rows.push({ main, rejected: false, sent: sent.length, cached: reusable(longest), output });
      lane.push(sent);
    },
    record() {
      return rows.map((r) => ({ ...r }));
    },
  };
}

// Unit costs below are in millionths of a dollar. The exact-prefix
// scenario and all-fresh scenario share the same accepted requests.
export function validateVolume({ volume, requests, generations, auxiliary, rejected = 0 }) {
  assert(Array.isArray(volume) && volume.length && count(requests ?? generations) && count(auxiliary) && count(rejected));
  assert.equal(volume.length, (requests ?? generations) + auxiliary);
  assert.equal(volume.filter((r) => !r.main).length, auxiliary);
  assert.equal(volume.filter((r) => r.rejected).length, rejected);
  const lanes = [0, 0];
  let sent = 0,
    input = 0,
    output = 0,
    cached = 0;
  for (const r of volume) {
    assert.deepEqual(Object.keys(r).sort(), ["cached", "main", "output", "rejected", "sent"]);
    assert(typeof r.main === "boolean" && typeof r.rejected === "boolean");
    assert([r.sent, r.cached, r.output].every(count) && r.sent > 0 && r.sent <= spec.maxInput);
    sent += r.sent;
    if (r.rejected) {
      assert(r.output === 0 && r.cached === 0);
      continue;
    }
    const lane = Number(r.main);
    assert(r.cached === reusable(r.cached) && r.cached <= Math.min(r.sent, lanes[lane]));
    lanes[lane] = Math.max(r.sent, lanes[lane]);
    input += r.sent;
    output += r.output;
    cached += r.cached;
  }
  const p = spec.pricesPerMillion;
  const full = input * p.fresh + output * p.output;
  const discounted = (input - cached) * p.fresh + cached * p.cached + output * p.output;
  return { attempts: volume.length, accepted: volume.length - rejected, sent, input, output, cached, full, prefix: discounted };
}
