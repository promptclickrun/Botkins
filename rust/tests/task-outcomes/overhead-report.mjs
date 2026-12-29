// Never treat a missing clock, receipt or request as a saving. Resample
// matched installations, including all turns from each selected pair.
import assert from "node:assert/strict";
import { quantile } from "./metrics.mjs";
import contract from "./contract.json" with { type: "json" };
import spec from "./overhead.json" with { type: "json" };

const median = (xs) => quantile(xs, 0.5);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const elapsed = (row) => sum(row.cpu);
const ns = (n) => Number.isSafeInteger(n) && n >= 0;
const hash = (s) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);

function comparison(blocks, get, options) {
  function one(batch) {
    const pairs = batch.flat();
    const [off, trace] = [0, 1].map((i) => median(pairs.map((pair) => get(pair[i]))));
    return { n: pairs.length, off, trace, ratio: trace / off };
  }
  let state = options.seed;
  const ratios = [];
  for (let i = 0; i < options.samples; i++) {
    const sample = blocks.map(() => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return blocks[Math.floor((state / 2 ** 32) * blocks.length)];
    });
    ratios.push(one(sample).ratio);
  }
  return { ...one(blocks), bootstrap95: [quantile(ratios, 0.025), quantile(ratios, 0.975)] };
}

function sound(row) {
  return (
    row.aligned === true &&
    row.exact === true &&
    row.checked === (row.arm === "trace" ? true : null) &&
    row.finals === 1 &&
    row.interim === 0 &&
    row.reads === 1 &&
    row.calls === 1 &&
    row.results === 1 &&
    row.requests === 2 &&
    row.auxiliary === 0 &&
    row.timing.projected === true &&
    row.timing.visible === 1
  );
}

export function overhead(rows, options = contract.bootstrap) {
  const program = rows[0]?.program;
  const width = spec.primePairs + spec.pairsPerBlock;
  const blocks = [],
    idle = [],
    primes = [],
    failures = [],
    snapshots = new Set();
  assert.equal(rows.length, spec.blocks * (width + 1) * spec.variant.length, "incomplete process trial");
  let at = 0;
  function read(block, arm) {
    const row = rows[at++];
    assert(row.smoke === false && hash(program) && row.program === program && row.block === block && row.arm === arm, "unexpected host or order");
    assert(Array.isArray(row.cpu) && row.cpu.length === spec.roles.length && row.cpu.every(ns));
    return row;
  }
  for (let block = 0; block < spec.blocks; block++) {
    const pairs = [];
    for (let index = 0; index < width; index++) {
      const prime = index < spec.primePairs;
      const pair = [];
      for (let position = 0; position < 2; position++) {
        const which = (block + index + position) % 2;
        const row = read(block, spec.variant[which]);
        assert(row.index === index && row.position === position && row.prime === prime && row.seed === spec.firstSeed + block * width + index);
        assert(hash(row.snapshot) && elapsed(row) > 0 && ns(row.timing.setupUs) && ns(row.timing.checkedUs));
        if (!sound(row)) failures.push({ block, index, arm: row.arm });
        else
          assert(
            ns(row.timing.arrivalUs) &&
              ns(row.timing.projectedUs) &&
              row.timing.arrivalUs > 0 &&
              row.timing.arrivalUs <= row.timing.projectedUs &&
              row.timing.projectedUs <= row.timing.checkedUs,
          );
        pair[which] = row;
      }
      assert(pair[0].snapshot === pair[1].snapshot && !snapshots.has(pair[0].snapshot), "different or repeated source");
      snapshots.add(pair[0].snapshot);
      (prime ? primes : pairs).push(pair);
    }
    blocks.push(pairs);
    idle.push(
      spec.variant.map((arm) => {
        const row = read(block, arm);
        assert(ns(row.requests) && ns(row.idleUs) && row.idleUs >= spec.idleSeconds * 1e6 * 0.999, "invalid idle window");
        if (row.requests) failures.push({ block, idle: true, arm });
        return row;
      }),
    );
  }
  const cpuNs = failures.length ? null : comparison(blocks, elapsed, options);
  const summary = Object.fromEntries(
    spec.variant.map((arm, i) => {
      const active = blocks.flat().map((pair) => pair[i]);
      const prime = primes.map((pair) => pair[i]);
      const observed = idle.map((pair) => pair[i]);
      return [
        arm,
        {
          pairs: active.length,
          passed: active.filter(sound).length,
          requests: sum(active.map((r) => r.requests + r.auxiliary)),
          calls: sum(active.map((r) => r.calls)),
          roleMedianNs: Object.fromEntries(spec.roles.map((role, j) => [role, median(active.map((r) => r.cpu[j]))])),
          prime: {
            count: prime.length,
            passed: prime.filter(sound).length,
            setupUs: sum(prime.map((r) => r.timing.setupUs)),
            cpuNs: sum(prime.map(elapsed)),
            requests: sum(prime.map((r) => r.requests + r.auxiliary)),
            calls: sum(prime.map((r) => r.calls)),
          },
          idle: {
            windows: observed.length,
            elapsedUs: sum(observed.map((r) => r.idleUs)),
            cpuNs: sum(observed.map(elapsed)),
            medianCpuMsPerSecond: median(observed.map((r) => elapsed(r) / r.idleUs)),
            requests: sum(observed.map((r) => r.requests)),
          },
        },
      ];
    }),
  );
  return {
    program,
    pool: spec.pool,
    blocks: blocks.length,
    summary,
    failures,
    cpuNs,
    projectedUs: failures.length ? null : comparison(blocks, (row) => row.timing.projectedUs, options),
    withinTarget: !!cpuNs && cpuNs.ratio < spec.target,
    upperWithinTarget: !!cpuNs && cpuNs.bootstrap95[1] < spec.target,
  };
}
