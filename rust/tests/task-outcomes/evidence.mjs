// The loopback model omits usage. A failed or unpriced attempt must never
// look free. The gateway count and the fixture's separate effect oracle
// determine expectations, not the host's proposed answer.
import assert from "node:assert/strict";

export function checkEvidence({ switches, requests, trace, eligible }) {
  const flags = switches.split(",");
  if (!flags.includes("trace")) return;
  assert.ok(trace, "missing host diagnostics");
  assert.ok(trace.hostCommitUs > 0 && trace.hostEndUs >= trace.hostCommitUs);
  assert.ok(trace.busyUs > 0 && trace.busyUs <= trace.hostEndUs);
  assert.equal(trace.unfinished, 0);
  // These workflows ask for one direct reply. Any additional progress,
  // duplicated part or unresolved candidate is a regression in the fixture.
  assert.equal(trace.segments.length, 1);
  const [part] = trace.segments;
  assert(["answer", "unmarked"].includes(part.purpose));
  assert.deepEqual(part, { segment: 0, speaker: 0, revision: 0, purpose: part.purpose, boundary: "end", reason: "terminal", final: true });
  assert.equal(trace.reopened, 0);
  for (const key of ["attempts", "accepted", "unknownUsage", "unknownPrice"]) assert.equal(trace[key], requests.length, key);
  assert.deepEqual(trace.accounting, {
    attempts: requests.length,
    accepted: requests.length,
    workers: 0,
    unknownPrices: requests.length,
    unknownUsage: requests.length,
    tokens: null,
    equivalentUsd: null,
  });
  assert.equal(trace.purposes.length, requests.length);
  assert.equal(trace.setup.length, 1);
  for (const key of ["queueUs", "routeUs", "promptUs", "historyUs", "restoreUs"]) {
    assert.ok(Number.isSafeInteger(trace.setup[0]?.[key]) && trace.setup[0][key] >= 0, key);
  }
  if (!eligible) {
    assert.equal(trace.proposal, null);
    assert.equal(trace.verifiedUs, null);
    assert.equal(trace.afterEvidence, null);
    return;
  }
  const active = flags.includes("templates");
  const remaining = Number(!active);
  assert.ok(trace.verifiedUs > 0 && trace.verifiedUs <= trace.hostCommitUs);
  assert.deepEqual(trace.proposal, { atUs: trace.verifiedUs, laterGenerations: remaining, laterTools: 0, delivered: active });
  assert.deepEqual(trace.afterEvidence, {
    hostUs: trace.hostEndUs - trace.verifiedUs,
    attempts: remaining,
    accepted: remaining,
    equivalentUsd: remaining ? null : 0,
  });
  assert.equal(!!requests.at(-1).action, active);
}

// Inspect the first actual user message delivered to the loopback provider.
// A tool name in a system prompt or later search hit is not a first-turn hint.
export function readGuide(items) {
  for (const item of items) {
    if (item.role !== "user") continue;
    const content = Array.isArray(item.content) ? item.content : [item.content];
    for (const part of content) {
      const str = typeof part === "string" ? part : part?.text;
      if (typeof str !== "string") continue;
      const lines = str.split(/\r?\n/);
      const mark = lines.findIndex((line) => line.startsWith("[Available read via "));
      if (mark < 0) continue;
      const guide = JSON.parse(lines[mark + 1]);
      assert.equal(guide.definition?.version, 1);
      assert.equal(guide.definition?.effect, "read");
      assert(/^[a-f0-9]{16}$/.test(guide.definition?.schema));
      return guide;
    }
  }
  return null;
}
