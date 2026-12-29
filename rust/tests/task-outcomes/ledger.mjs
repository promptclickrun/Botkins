// A charge belongs to one provider attempt, one explicit fee or one actual
// warming operation. Worker-inclusive billing summaries are reconciliation
// inputs only. IDs here are opaque, unique within one arm.
import assert from "node:assert/strict";

const classes = ["fresh", "read", "write", "output"];
const known = (n) => Number.isFinite(n) && n >= 0;
export function intervalUnion(spans) {
  let end = 0,
    total = 0;
  for (const [a, b] of [...spans].sort(([a], [b]) => a - b)) {
    assert(known(a) && known(b) && a <= b, "invalid monotonic interval");
    total += Math.max(0, b - Math.max(a, end));
    end = Math.max(end, b);
  }
  return total;
}

export function charges(ids, entries) {
  assert(
    ids.every((id) => typeof id === "string" && id.trim()),
    "invalid objective",
  );
  const totals = new Map(
    ids.map((id) => [
      id,
      {
        attempts: 0,
        accepted: 0,
        workers: 0,
        afterEvidence: 0,
        afterUsd: 0,
        knownUsd: 0,
        unknownPrices: 0,
        unknownUsage: 0,
        fees: 0,
        warming: 0,
        tokens: Object.fromEntries(classes.map((key) => [key, 0])),
        purposes: {},
      },
    ]),
  );
  assert.equal(totals.size, ids.length, "duplicate objective");
  const seen = new Map(),
    accounting = new Map();
  for (const entry of entries) {
    const { id, type, objective, beneficiaries, tokens, accepted, purpose, equivalentUsd: price } = entry;
    assert(id && typeof id === "string");
    if (seen.has(id)) {
      assert.deepEqual(entry, seen.get(id), "conflicting charge");
      continue;
    }
    seen.set(id, entry);
    if (type === "native" || type === "attempt") {
      const previous = accounting.get(objective);
      assert(!previous || previous === type, "mixed attempt and native accounting");
      accounting.set(objective, type);
      if (type === "native") {
        const total = totals.get(objective);
        assert(total, "charge outside frozen workload");
        includeNative(total, entry);
        continue;
      }
    }
    assert(["attempt", "fee", "warm"].includes(type), "unsupported charge type");
    const recipients = type === "warm" ? beneficiaries : [objective];
    assert(recipients?.length && new Set(recipients).size === recipients.length, "need actual beneficiaries");
    const n = recipients.length;
    assert(price == null || known(price));
    for (const recipient of recipients) {
      const total = totals.get(recipient);
      assert(total, "charge outside frozen workload");
      const priced = known(price) && (type === "fee" || (entry.priceVersion != null && entry.tier));
      if (priced) total.knownUsd += price / n;
      else total.unknownPrices++;
      if (type === "fee") {
        total.fees += price ?? 0;
        continue;
      }
      if (type === "warm") total.warming += (price ?? 0) / n;
      if (tokens != null && classes.every((k) => Number.isSafeInteger(tokens[k]) && tokens[k] >= 0)) {
        for (const k of classes) total.tokens[k] += tokens[k] / n;
      } else total.unknownUsage++;
      if (type === "warm") continue;
      assert(purposes.includes(purpose));
      total.attempts++;
      total.purposes[purpose] = (total.purposes[purpose] ?? 0) + 1;
      if (accepted === true) total.accepted++;
      if (entry.child) total.workers++;
      if (entry.afterEvidence) {
        total.afterEvidence++;
        if (priced) total.afterUsd += price;
      }
    }
  }
  return totals;
}

// Import one native measurement once. Provider attempts, the host's
// worker-inclusive usage ledger and its diagnostic rows overlap. Only the
// first contributes cost. The others are independent consistency checks.
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const sameUsd = (a, b) => known(a) && known(b) && Math.abs(a - b) <= 0.000001;
const purposes = ["decision", "discovery", "verification", "synthesis", "repair", "repetition", "compaction"];
const addKnown = (a, b) => (known(a) && known(b) ? a + b : null);

export function fromHost(measured, fees) {
  const { attempts, accepted, unknownPrice, unknownUsage, knownUsd, tokens } = measured;
  assert([attempts, accepted, unknownPrice].every(count) && accepted <= attempts && unknownPrice <= attempts);
  assert(unknownUsage == null || (count(unknownUsage) && unknownUsage <= attempts));
  assert(known(knownUsd) && (fees == null || known(fees)));
  assert(classes.every((k) => count(tokens[k])));
  return {
    attempts,
    accepted,
    unknownUsage: unknownUsage ?? null,
    knownUsd: knownUsd + (fees ?? 0),
    unknownPrices: unknownPrice + Number(!known(fees)),
    tokens: Object.fromEntries(classes.map((k) => [k, tokens[k]])),
    fees: fees ?? null,
  };
}

function validateRows(t) {
  const { rows, attempts } = t;
  assert(Array.isArray(rows) && rows.length === Math.min(1000, attempts), "invalid detail coverage");
  const classified = {};
  const tokens = { fresh: 0, read: 0, write: 0, output: 0 };
  let usd = 0,
    accepted = 0,
    unknownUsage = 0,
    unknownPrice = 0;
  for (const r of rows) {
    assert(count(r.startUs) && count(r.endUs) && r.endUs >= r.startUs && count(r.revision));
    assert(typeof r.accepted === "boolean" && typeof r.priority === "boolean" && purposes.includes(r.purpose));
    classified[r.purpose] = (classified[r.purpose] ?? 0) + 1;
    if (r.accepted) accepted++;
    if (r.tokens == null) unknownUsage++;
    else
      for (const k of classes) {
        assert(count(r.tokens[k]));
        tokens[k] += r.tokens[k];
      }
    if (r.equivalentUsd == null) unknownPrice++;
    else {
      assert(known(r.equivalentUsd) && count(r.priceVersion), "missing price or version");
      usd += r.equivalentUsd;
    }
  }
  // A truncated prefix is still useful for checking lower bounds. It
  // cannot supply the category breakdown for missing attempts.
  const remaining = attempts - rows.length;
  for (const [obs, all] of [
    [accepted, t.accepted],
    [unknownUsage, t.unknownUsage],
    [unknownPrice, t.unknownPrice],
  ]) {
    assert(obs <= all && all - obs <= remaining, "attempt detail conflict");
  }
  assert(remaining ? t.knownUsd + 1e-6 >= usd : sameUsd(usd, t.knownUsd), "attempt cost conflict");
  for (const k of classes) assert(remaining ? tokens[k] <= t.tokens[k] : tokens[k] === t.tokens[k], "attempt token conflict");
  return remaining ? null : classified;
}

function validateSends(outcome) {
  const { sends, transport: t, helpers, afterEvidence: tail } = outcome;
  assert(Array.isArray(sends) && sends.length <= 1000 && count(helpers));
  let attempts = 0,
    detail = 0,
    workers = 0;
  for (const s of sends) {
    assert(count(s.count) && count(s.worker) && s.worker <= helpers && s.first === detail);
    assert(s.rows === Math.min(s.count, 1000 - detail), "missing or overlapping rows");
    if (s.worker) workers += s.count;
    detail += s.rows;
    attempts += s.count;
  }
  assert(attempts <= t.attempts && (sends.length === 1000 || attempts === t.attempts), "send count conflict");
  if (attempts !== t.attempts) workers = null;
  if (!tail) return { workers, afterEvidence: null, afterUsd: null };
  assert(helpers === 0 && t.rows.length === t.attempts && count(outcome.verifiedUs));
  const checkpoints = sends.filter((s) => s.checkedAfter != null);
  assert.equal(checkpoints.length, 1, "ambiguous evidence boundary");
  const [s] = checkpoints;
  assert(count(s.checkedAfter) && s.checkedAfter > 0 && s.checkedAfter <= s.count);
  const rows = t.rows.slice(s.first + s.checkedAfter);
  assert.equal(rows.length, tail.attempts, "inconsistent evidence boundary");
  assert.equal(rows.filter((r) => r.accepted).length, tail.accepted);
  const expected = rows.reduce((sum, r) => addKnown(sum, r.equivalentUsd), 0);
  if (expected == null) assert.equal(tail.equivalentUsd, null);
  else assert(sameUsd(expected, tail.equivalentUsd), "inconsistent post-evidence spend");
  return { workers, afterEvidence: tail.attempts, afterUsd: tail.equivalentUsd };
}

function includeNative(total, entry) {
  const { objective, outcome } = entry;
  assert(outcome.version === 1 && outcome.objective === objective, "wrong schema or objective");
  const { transport: t, ledgerRequests, ledgerEquivalentUsd } = outcome;
  const host = fromHost(t, 0);
  assert(count(host.unknownUsage));
  const classified = validateRows(t);
  const details = validateSends(outcome);
  // Unpriced or interrupted attempts need not appear as billable rows.
  // If all usage is known, require an exact request count and spend.
  if (ledgerRequests == null) {
    if (host.attempts) {
      host.unknownUsage ||= 1;
      host.unknownPrices ||= 1;
    }
  } else
    assert(count(ledgerRequests) && ledgerRequests <= t.attempts && ledgerRequests >= t.attempts - t.unknownUsage, "usage ledger request conflict");
  if (ledgerEquivalentUsd == null) {
    if (host.attempts) host.unknownPrices ||= 1;
  } else if (!t.unknownPrice) assert(sameUsd(ledgerEquivalentUsd, host.knownUsd), "usage ledger price conflict");
  else assert(known(ledgerEquivalentUsd) && ledgerEquivalentUsd + 1e-6 >= host.knownUsd, "usage ledger omits known charges");
  for (const k of ["attempts", "accepted", "knownUsd", "unknownUsage", "unknownPrices"]) total[k] += host[k];
  for (const k of classes) total.tokens[k] += host.tokens[k];
  for (const k of ["workers", "afterEvidence", "afterUsd"]) total[k] = addKnown(total[k], details[k]);
  if (classified && total.purposes) for (const [k, n] of Object.entries(classified)) total.purposes[k] = (total.purposes[k] ?? 0) + n;
  else total.purposes = null;
}

// Confirm independent counts before treating the transport log as the
// cost of a task. Templates can explicitly attest that no model was used.
export function reconcile(test, run, charged) {
  const ok =
    (run.attempts > 0 || run.noInference === true) &&
    run.attempts === charged.attempts &&
    run.gatewayAttempts === run.attempts &&
    run.feesComplete === true &&
    (test.cache !== "warm" || run.primingComplete === true);
  return ok ? charged : null;
}
