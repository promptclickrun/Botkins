import test from "node:test";
import assert from "node:assert/strict";
import { charges, fromHost, reconcile } from "./ledger.mjs";

const tokens = { fresh: 1, read: 2, write: 3, output: 4 };
const price = 0.0135;
function trace(count = 3) {
  const rows = Array.from({ length: Math.min(1000, count) }, (_, i) => ({
    purpose: i === 0 ? "decision" : "synthesis",
    revision: 0,
    startUs: i,
    endUs: i + 1,
    priority: false,
    status: 200,
    accepted: true,
    tokens,
    equivalentUsd: price,
    priceVersion: 1,
  }));
  const transport = {
    attempts: count,
    accepted: count,
    unknownUsage: 0,
    unknownPrice: 0,
    knownUsd: price * count,
    tokens: Object.fromEntries(Object.entries(tokens).map(([k, v]) => [k, v * count])),
    rows,
  };
  const outcome = {
    version: 1,
    objective: "one",
    transport,
    helpers: 0,
    sends: [{ worker: 0, first: 0, rows: rows.length, count, checkedAfter: 1 }],
    verifiedUs: 2,
    afterEvidence: count <= 1000 ? { attempts: count - 1, accepted: count - 1, equivalentUsd: price * (count - 1) } : null,
    ledgerRequests: count,
    ledgerEquivalentUsd: price * count,
  };
  return { type: "native", id: "run1", objective: "one", outcome };
}
const spent = (...entries) => charges(["one"], entries).get("one");
const attempt = {
  id: "flat",
  type: "attempt",
  objective: "one",
  purpose: "decision",
  tokens,
  accepted: true,
  equivalentUsd: price,
  tier: "standard",
  priceVersion: 1,
};

test("native transport reconciles totals and tail, adds fees and priming once, and never copies trace detail", () => {
  const a = trace(),
    fee = { id: "fee", type: "fee", objective: "one", equivalentUsd: 0.1 },
    warm = { ...attempt, id: "warm", type: "warm", beneficiaries: ["one"] };
  a.outcome.transport.rows[0].payload = "private";
  a.outcome.transport.secret = "private";
  const one = spent(a, a, fee, warm);
  assert.deepEqual(
    [one.attempts, one.accepted, one.workers, one.afterEvidence, one.afterUsd, one.fees, one.warming],
    [3, 3, 0, 2, price * 2, 0.1, price],
  );
  assert(Math.abs(one.knownUsd - (price * 4 + 0.1)) < 1e-8);
  assert.deepEqual(one.tokens, { fresh: 4, read: 8, write: 12, output: 16 });
  assert.deepEqual(one.purposes, { decision: 1, synthesis: 2 });
  assert(!JSON.stringify([one, fromHost(a.outcome.transport, 0)]).includes("private"));
  assert.equal(reconcile({ cache: "warm" }, { attempts: 3, gatewayAttempts: 3, feesComplete: true, primingComplete: true }, one), one);
  assert.equal(reconcile({ cache: "warm" }, { attempts: 3, gatewayAttempts: 4, feesComplete: true, primingComplete: true }, one), null);
});

test("distinct sends count worker attempts once and never approximate missing tail or truncated purposes", () => {
  const a = trace(1001);
  const owner = spent(a);
  assert.equal(owner.knownUsd, 1001 * price);
  assert.deepEqual([owner.attempts, owner.tokens.output, owner.purposes, owner.afterEvidence, owner.afterUsd], [1001, 4004, null, null, null]);
  const b = trace();
  Object.assign(b.outcome, {
    helpers: 1,
    sends: [
      { worker: 1, first: 0, rows: 1, count: 1 },
      { worker: 0, first: 1, rows: 2, count: 2 },
    ],
    afterEvidence: null,
  });
  assert.equal(spent(b).workers, 1);
  const more = spent(b, { ...trace(), id: "run2" });
  assert.deepEqual([more.attempts, more.workers, more.afterUsd, more.accepted], [6, 1, null, 6]);
  assert.throws(() => spent(b, attempt), /mixed/);
  assert.throws(() => spent(attempt, b), /mixed/);
});

test("missing usage and prices stay unknown including a rejection without ledger spend", () => {
  const a = trace(),
    t = a.outcome.transport;
  Object.assign(t.rows[0], { accepted: false, tokens: null, equivalentUsd: null, priceVersion: null, status: 429 });
  Object.assign(t, { accepted: 2, unknownUsage: 1, unknownPrice: 1, knownUsd: 2 * price, tokens: { fresh: 2, read: 4, write: 6, output: 8 } });
  Object.assign(a.outcome, { ledgerRequests: 2, ledgerEquivalentUsd: 2 * price });
  const one = spent(a);
  assert.deepEqual([one.attempts, one.accepted, one.unknownPrices, one.unknownUsage, one.knownUsd], [3, 2, 1, 1, 2 * price]);
  const b = trace();
  b.outcome.ledgerEquivalentUsd = null;
  assert(spent(b).unknownPrices > 0);
  b.outcome.ledgerRequests = null;
  assert(spent(b).unknownUsage > 0);
});

test("corrupt, duplicated, inconsistent or cross-objective native accounting cannot qualify", () => {
  for (const mutate of [
    (a) => (a.outcome.objective = "two"),
    (a) => (a.outcome.version = 2),
    (a) => a.outcome.transport.tokens.read++,
    (a) => (a.outcome.transport.rows[0].tokens = { ...tokens, read: 40 }),
    (a) => (a.outcome.transport.accepted = 2),
    (a) => (a.outcome.transport.unknownPrice = 1),
    (a) => (a.outcome.transport.knownUsd = 0),
    (a) => (a.outcome.transport.rows[0].purpose = "private"),
    (a) => (a.outcome.transport.rows[0].priceVersion = null),
    (a) => (a.outcome.transport.rows[0].startUs = -1),
    (a) => (a.outcome.ledgerRequests = 4),
    (a) => (a.outcome.ledgerEquivalentUsd = 0),
    (a) => (a.outcome.sends[0].first = 1),
    (a) => (a.outcome.sends[0].count = -1),
    (a) => (a.outcome.afterEvidence.attempts = 0),
    (a) => (a.outcome.afterEvidence.equivalentUsd = 5),
  ]) {
    const a = trace();
    mutate(a);
    assert.throws(() => spent(a), String(mutate));
  }
});
