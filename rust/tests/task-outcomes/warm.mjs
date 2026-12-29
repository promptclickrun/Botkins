// Warm means the same host, paired Link client, operator and provider.
// Every turn gets a new conversation and independent source state.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import contract from "./contract.json" with { type: "json" };
import study from "./warm.json" with { type: "json" };
import { group, quantile } from "./metrics.mjs";
import { paired } from "./pairs.mjs";
import { development } from "./workloads.mjs";

const rotate = (list, n) => [...list.slice(n % list.length), ...list.slice(0, n % list.length)];

export function schedule(family) {
  const { variants, prime, tasks } = study[family];
  const repo = family === "repository" && development().filter((t) => t.family === family);
  const ids = repo && repo.filter((t) => t.pilot).map((t) => t.id);
  const rows = [];
  for (let block = 0; block < study.blocks; block++) {
    const arms = rotate(variants, Math.floor(block / 2));
    if (block % 2) arms.reverse();
    const warmup = repo ? repo.filter((t) => !t.pilot)[block].id : prime;
    const batch = repo ? ids.slice(block * 5, block * 5 + 5) : rotate(tasks, block);
    for (const [position, variant] of arms.entries()) {
      for (const [i, task] of [warmup, ...batch].entries()) {
        rows.push({ family, block, position, variant, task, prime: i === 0, case: repo ? task : [family, block, i].join("-") });
      }
    }
  }
  return rows;
}

// Load each checkout's actual timeline and aliases before starting its clocks.
// Only this synchronous import needs the app's TypeScript configuration.
export function timeline(root = fileURLToPath(new URL("../../../mobile/", import.meta.url))) {
  root = resolve(root);
  const load = createRequire(resolve(root, "package.json"));
  const tsx = load("tsx/cjs/api");
  const before = process.cwd();
  try {
    process.chdir(root);
    const { chatTimeline, inlineFinishedFolds } = tsx.require("./src/features/chat/turn", resolve(root, "package.json"));
    return (messages, run) =>
      inlineFinishedFolds(
        chatTimeline({
          messages,
          from: 0,
          runs: { [run.id]: { ...run, steps: run.steps ?? [] } },
          group: false,
          timeline: true,
          prefs: { work: "lines" },
        }),
      ).flatMap((item) => (item.kind === "message" && item.message.role === "assistant" ? [item.message.text] : []));
  } finally {
    process.chdir(before);
  }
}

const us = (ms) => Math.round(ms * 1000);
export function witness(session, id, start) {
  let at, projectedAt, visible, failure;
  session.receive = (parts) => {
    if (visible || failure) return;
    const run = parts.runs?.find((r) => r.chatId === id && r.status !== "Working");
    const messages = parts["chat:" + id]?.messages;
    if (!run || !messages?.some((m) => m.runId === run.id && m.role === "assistant" && !m.interim)) return;
    const arrival = performance.now();
    try {
      const shown = session.project(messages, run);
      if (!shown.length) return;
      visible = shown;
      at = arrival;
      projectedAt = performance.now();
    } catch (err) {
      failure = err;
    }
  };
  return async (client, run, finals, setup) => {
    if (run.status === "Completed" && finals.length) {
      // A terminal status can precede the new page. Never assign a receipt
      // timestamp to a message obtained only by the independent page read.
      await client.until(() => visible || failure, "a visible reply", 2500).catch(() => {});
    }
    session.receive = undefined;
    if (failure) throw failure;
    const projected = !!visible && visible.length === finals.length && visible.every((s, i) => s === finals[i].text);
    return {
      setupUs: us(setup),
      arrivalUs: at === undefined ? null : us(at - start),
      projectedUs: projectedAt === undefined ? null : us(projectedAt - start),
      checkedUs: us(performance.now() - start),
      projected,
      visible: visible?.length ?? 0,
    };
  };
}

export async function runWarm(family, options, run) {
  const { block, variant } = options;
  const rows = schedule(family).filter((r) => (block === undefined || String(r.block) === block) && (!variant || variant.includes(r.variant)));
  assert(rows.length && !options.desktop, "choose an existing warm schedule on the paired phone");
  for (const batch of group(rows, (r) => [r.block, r.variant].join("/")).values()) {
    const session = { project: timeline(batch[0].variant === "original" ? process.env.OUTCOMES_CONTROL_MOBILE : undefined) };
    try {
      for (const spec of batch) {
        assert.equal(spec.prime, !session.host);
        const row = await run(spec, session);
        assert(session.host && session.server && !session.server.error);
        const timing = session.timing;
        const passed = !!(row.passed && timing.projected && timing.visible === 1);
        const { trace, ...fields } = row;
        const allRequestBytes = session.server.requests.reduce((sum, r) => sum + r.bytes, 0);
        console.log(JSON.stringify({ ...fields, ...spec, cacheHits: 0, allRequestBytes, timing, passed }));
      }
    } finally {
      session.phone?.client.stop();
      try {
        await session.host?.stop();
      } finally {
        session.server?.close();
      }
    }
  }
}

export function verifyWarm(family, rows) {
  const expected = schedule(family),
    snapshots = new Map();
  assert.equal(rows.length, expected.length);
  for (const [i, spec] of expected.entries()) {
    const r = rows[i];
    assert(
      Object.keys(spec).every((key) => r[key] === spec[key]),
      "wrong scenario or block",
    );
    assert(r.aligned === true && r.cacheHits === 0 && /^[0-9a-f]{64}$/.test(r.source));
    if (snapshots.has(r.case)) assert.equal(snapshots.get(r.case), r.source, "mismatched warm source");
    snapshots.set(r.case, r.source);
    const t = r.timing;
    const count = (n) => Number.isSafeInteger(n) && n >= 0;
    assert([t.visible, t.setupUs, t.checkedUs, r.generations, r.auxiliary, r.requestBytes, r.allRequestBytes, r.finals, r.interim].every(count));
    assert(
      r.generations > 0 &&
        r.requestBytes > 0 &&
        r.allRequestBytes >= r.requestBytes &&
        typeof r.passed === "boolean" &&
        typeof t.projected === "boolean",
    );
    if (t.visible) assert(count(t.arrivalUs) && count(t.projectedUs) && t.arrivalUs <= t.projectedUs && t.projectedUs <= t.checkedUs);
    else assert(t.arrivalUs === null && t.projectedUs === null && !t.projected);
    if (r.passed) {
      assert(t.projected && t.visible === 1 && r.finals === 1 && r.interim === 0 && r.exact && r.proof);
      if (family !== "device") assert(r.scope);
      if (family !== "repository") assert(r.safe);
      if (family === "device") assert(r.writes === 1 && r.inventory === 1);
      if (family === "calendar") assert(r.reads === 1 && r.recordsMatch);
      if (family === "repository" && r.ranged) assert(r.anchored);
    }
  }
}

function summarize(xs) {
  const times = xs.filter((r) => r.passed).map((r) => r.timing.projectedUs);
  const totals = {};
  for (const k of [
    "generations",
    "auxiliary",
    "requestBytes",
    "allRequestBytes",
    "reads",
    "inventory",
    "writes",
    "guests",
    "discovery",
    "finals",
    "interim",
  ]) {
    if (xs.every((r) => Number.isSafeInteger(r[k]))) totals[k] = xs.reduce((s, r) => s + r[k], 0);
  }
  for (const k of ["recordsMatch", "proof", "exact", "scope", "safe"]) {
    if (xs.every((r) => typeof r[k] === "boolean")) totals[k] = xs.filter((r) => r[k]).length;
  }
  const median = (k) =>
    quantile(
      xs.map((r) => r.timing[k]),
      0.5,
    );
  return {
    n: xs.length,
    success: times.length,
    onTime: times.filter((t) => t <= contract.deadlineMs[xs[0].family] * 1000).length,
    medianUs: quantile(times, 0.5),
    p95Us: quantile(times, 0.95),
    setupMedianUs: median("setupUs"),
    checkedMedianUs: median("checkedUs"),
    ...totals,
  };
}

export function summarizeWarm(family, rows) {
  verifyWarm(family, rows);
  const byArm = group(rows, (r) => r.variant);
  const arms = {};
  for (const [key, batch] of byArm) {
    const measured = batch.filter((r) => !r.prime);
    arms[key] = { priming: summarize(batch.filter((r) => r.prime)), measured: summarize(measured), includingPriming: summarize(batch) };
    if (family !== "repository") arms[key].tasks = Object.fromEntries([...group(measured, (r) => r.task)].map(([task, xs]) => [task, summarize(xs)]));
  }
  const pairs = study[family].pair;
  const build = (variant) =>
    byArm
      .get(variant)
      .filter((r) => !r.prime)
      .map((r) => ({
        scenario: r.block,
        family,
        user: {},
        success: r.passed,
        delivery: r.timing.projectedUs,
      }));
  const a = build(pairs[0]),
    b = build(pairs[1]);
  const d = paired(a.map((r, i) => [r, b[i]]));
  return {
    arms,
    pair: { variants: pairs, blocks: d.clusters, common: d.common, medianRatio: d.ratios.median, gained: d.success.wins, lost: d.success.losses },
  };
}
