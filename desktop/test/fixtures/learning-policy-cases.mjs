// Shared synthetic cases for "learning-policy-v1" writes. The host (desktop/test/learning-policy.test.mjs)
// and the phone's dev mock (mobile/tests/learning-policy-mock.test.ts) both run them, so the two answer alike.
// An adapter is { view(): view, set(change): result } (either may return a promise) over two owner agents.

const toggles = (from, count) =>
  Array.from({ length: count }, (_, i) => ({ change: { requestId: "t" + i, expectedRevision: from + i, showUpdates: i % 2 === 0 }, expect: { applied: true, revision: from + i + 1 } }));

/** @param {[string, string]} bots two owner agent ids @param {string} member an agent a member made */
export function learningPolicyCases([a, b], member) {
  return [
    {
      name: "a new record starts unanswered at revision 0",
      steps: [{ expect: { revision: 0, consent: "unset", needsAnswer: true, on: false } }],
    },
    {
      name: "short ids and both spellings of skip are one intent",
      steps: [
        { change: { requestId: "k1", expectedRevision: 0, setup: "skipped" }, expect: { applied: true, consent: "skipped", revision: 1, needsAnswer: false } },
        { change: { requestId: "k1", expectedRevision: 0, setup: "skip" }, expect: { applied: false, reason: "retry", revision: 1 } },
      ],
    },
    {
      name: "a write without the revision it was made against is refused",
      steps: [{ change: { requestId: "k1", learn: true }, expect: { throws: /expectedRevision/ } }],
    },
    {
      name: "nested intents: key order is one intent, a different agent or switch is another",
      steps: [
        { change: { requestId: "k1", expectedRevision: 0, agent: { botId: a, on: false } }, expect: { applied: true, agents: { [a]: false, [b]: true } } },
        { change: { requestId: "k1", expectedRevision: 0, agent: { on: false, botId: a } }, expect: { applied: false, reason: "retry" } },
        { change: { requestId: "k1", expectedRevision: 1, agent: { botId: b, on: false } }, expect: { throws: /different change/ } },
        { change: { requestId: "k1", expectedRevision: 1, agent: { botId: a, on: true } }, expect: { throws: /different change/, agents: { [a]: false, [b]: true } } },
      ],
    },
    {
      name: "a stale revision conflicts and changes nothing",
      steps: [
        { change: { requestId: "A", expectedRevision: 0, learn: true }, expect: { applied: true, consent: "yes" } },
        { change: { requestId: "B", expectedRevision: 1, learn: false }, expect: { applied: true, consent: "no" } },
        { change: { requestId: "C", expectedRevision: 1, learn: true }, expect: { applied: false, reason: "conflict", consent: "no", revision: 2 } },
      ],
    },
    {
      name: "setup answered on one device is answered on every device",
      steps: [
        { change: { requestId: "desk-1", expectedRevision: 0, setup: "yes", botId: a }, expect: { applied: true, consent: "yes", on: true } },
        { change: { requestId: "phone-1", expectedRevision: 0, setup: "no" }, expect: { applied: false, reason: "answered", consent: "yes" } },
      ],
    },
    {
      name: "an offline edit applies from an older revision when nothing it changes moved",
      steps: [
        { change: { requestId: "A", expectedRevision: 0, learn: true }, expect: { applied: true, revision: 1 } },
        { change: { requestId: "B", expectedRevision: 0, showUpdates: true }, expect: { applied: true, revision: 2 } },
        { change: { requestId: "C", expectedRevision: 0, agent: { botId: a, on: false } }, expect: { applied: true, revision: 3, consent: "yes", agents: { [a]: false } } },
        { change: { requestId: "D", expectedRevision: 0, learn: false }, expect: { applied: false, reason: "conflict", consent: "yes", revision: 3 } },
      ],
    },
    {
      name: "a stale Yes queued offline never overrides a newer No",
      steps: [
        { change: { requestId: "skip", expectedRevision: 0, setup: "skip" }, expect: { applied: true, revision: 1 } },
        { change: { requestId: "no", expectedRevision: 1, learn: false }, expect: { applied: true, consent: "no", revision: 2 } },
        { change: { requestId: "yes", expectedRevision: 1, learn: true }, expect: { applied: false, reason: "conflict", consent: "no", on: false, revision: 2 } },
      ],
    },
    {
      name: "a member's agent is refused before anything changes",
      member: true,
      steps: [
        { change: { requestId: "m1", expectedRevision: 0, setup: "yes", botId: member }, expect: { throws: /owner's agents/, consent: "unset", revision: 0, on: false } },
        { change: { requestId: "m2", expectedRevision: 0, agent: { botId: member, on: true } }, expect: { throws: /owner's agents/, revision: 0 } },
        { change: { requestId: "m1", expectedRevision: 0, setup: "yes" }, expect: { applied: true, consent: "yes", revision: 1 } },
      ],
    },
    {
      name: "a no-op keeps the revision",
      steps: [{ change: { requestId: "n1", expectedRevision: 0, showUpdates: false }, expect: { applied: true, revision: 0 } }],
    },
    {
      name: "retries of a Yes and an opt-out after 205 later changes never apply again",
      // `restart` marks where a host test restarts the process; an adapter without one carries on.
      steps: [
        { change: { requestId: "A", expectedRevision: 0, learn: true }, expect: { applied: true } },
        { change: { requestId: "O", expectedRevision: 1, agent: { botId: a, on: false } }, expect: { applied: true } },
        { change: { requestId: "O2", expectedRevision: 2, agent: { botId: a, on: true } }, expect: { applied: true } },
        { change: { requestId: "B", expectedRevision: 3, learn: false }, expect: { applied: true, consent: "no" } },
        ...toggles(4, 205),
        { restart: true },
        { change: { requestId: "A", expectedRevision: 0, learn: true }, expect: { applied: false, reason: "conflict", consent: "no", revision: 209 } },
        { change: { requestId: "O", expectedRevision: 1, agent: { botId: a, on: false } }, expect: { applied: false, reason: "conflict", agents: { [a]: true, [b]: true }, revision: 209 } },
      ],
    },
  ];
}

/** Runs one case against an adapter with node:assert. `restart()` is optional. */
export async function runLearningPolicyCase(adapter, kase, assert) {
  for (const [i, step] of kase.steps.entries()) {
    const where = kase.name + " · step " + (i + 1);
    if (step.restart) {
      await adapter.restart?.();
      continue;
    }
    const expect = step.expect ?? {};
    if (step.change) {
      if (expect.throws) await assert.rejects(async () => adapter.set(step.change), expect.throws, where);
      else {
        const result = await adapter.set(step.change);
        if (expect.applied !== undefined) assert.equal(result.applied, expect.applied, where + " applied");
        if (expect.reason !== undefined || expect.applied === true) assert.equal(result.reason, expect.reason, where + " reason");
      }
    }
    const view = await adapter.view();
    if (expect.revision !== undefined) assert.equal(view.revision, expect.revision, where + " revision");
    if (expect.consent !== undefined) assert.equal(view.consent.state, expect.consent, where + " consent");
    if (expect.needsAnswer !== undefined) assert.equal(view.needsAnswer, expect.needsAnswer, where + " needsAnswer");
    if (expect.on !== undefined) assert.equal(view.on, expect.on, where + " on");
    for (const [id, on] of Object.entries(expect.agents ?? {})) assert.equal(view.agents.find((x) => x.id === id)?.on, on, where + " agent " + id);
  }
}
