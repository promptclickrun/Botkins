import test from "node:test";
import assert from "node:assert/strict";
import { evaluateSuggestions } from "../desktop/proactive-learning.mjs";
import { rememberRead, verifySuggestions } from "../desktop/proactive-verifier.mjs";
import { verdictFor } from "./fixtures/proactive-verdicts.mjs";

const idea = { title: "Reply to Jo", why: "Jo asks for a reply.", next: "Draft a response.", factKey: "thread:jo", revision: "reply-requested" };
const check = {};
const mail = { kind: "live", id: "mail" };
const body = "Please reply. I heard the train was cancelled.";
rememberRead(check, mail, { connector: "inbox", operation: "open" }, { body });

function evaluate(proposals, decide, facts = [mail], recent = []) {
  const upkeep = {
    enabledFor: () => true, resolveModel: () => ({}),
    runPassModel: async (_, { prompt }) => {
      const { candidates, evidence } = JSON.parse(prompt);
      return { text: JSON.stringify({ verdicts: decide(candidates, evidence) }) };
    },
  };
  return evaluateSuggestions(proposals, facts, null, recent, { now: Date.now(), check, upkeep });
}

test("an optional audit cannot veto advice or confer verification when incomplete", async () => {
  const fields = { title: "Try a sketch", why: "It might help.", next: "Draw a few options." };
  const title = { field: "title", text: "$field", verdict: "suggestion", evidenceId: "", quote: "" };
  const verdicts = [
    { id: "empty", notify: true, sources: [], claims: [] },
    { id: "partial", notify: true, sources: [], claims: [title] },
    { id: "malformed", notify: true, sources: null, claims: {} },
    { id: "declined", notify: false, claims: null },
    { id: "unsupported", notify: true, claims: [null, { verdict: "unsupported" }] },
  ];
  const upkeep = { enabledFor: () => true, resolveModel: () => ({}), runPassModel: () => ({ text: JSON.stringify({ verdicts }) }) };
  const results = await verifySuggestions(verdicts.map(({ id }) => ({ id, fields })), new Map(), { now: Date.now(), upkeep });
  assert.equal(results.get("empty").detailCode, "uncited_claim");
  for (const id of ["partial", "malformed", "declined"]) assert.deepEqual(results.get(id), { bindings: [], auditDropped: true });
  assert.equal(results.get("unsupported").detailCode, "unsupported_claim");
});

test("a citation repair has no vote and a failed repair leaves the original decision unverified", async () => {
  const candidate = { id: "reply", refs: [mail.id], fields: { title: idea.title } };
  for (const retry of ["broken JSON", '{"verdicts":[]}', '{"verdicts":[{"id":"reply","notify":false}]}']) {
    let calls = 0;
    const schemas = [];
    const upkeep = { enabledFor: () => true, resolveModel: () => ({}), runPassModel: (_, { prompt, outputSchema }) => {
      schemas.push(outputSchema.properties.verdicts.items.required);
      const { evidence } = JSON.parse(prompt);
      return { text: ++calls === 1 ? JSON.stringify({ verdicts: [verdictFor(candidate, evidence, { quote: "bad quote" })] }) : retry };
    } };
    const result = await verifySuggestions([candidate], new Map([[mail.id, mail]]), { check, now: Date.now(), upkeep });
    assert.equal(calls, 2);
    assert.deepEqual(schemas.map(keys => keys.includes("notify")), [false, false]);
    assert.deepEqual(result.get(candidate.id), { bindings: [], auditDropped: true });
  }
});

test("one email supports a direct request and an attributed report, not confirmation of the reported event", async () => {
  const request = { ...idea, refs: [mail.id] };
  for (const confirmed of [false, true]) {
    const why = confirmed ? "The train was cancelled." : "Jo heard the train was cancelled.";
    const result = await evaluate([{ ...request, why }], ([candidate], evidence) => {
      const v = verdictFor(candidate, evidence, { quote: "Please reply" });
      Object.assign(v.claims[1], { quote: "I heard the train was cancelled", verdict: confirmed ? "unsupported" : "reported" });
      return [v];
    });
    if (confirmed) assert.equal(result.candidates[0].detailCode, "unsupported_claim");
    assert.equal(result.winner.text, [idea.title, why, idea.next].join("\n\n"));
  }
});

test("a decision without row citations distinguishes neighboring events in one result", async () => {
  const list = { kind: "live", id: "list" };
  rememberRead(check, list, { connector: "ledger", operation: "open" }, [{ id: "19" }, { id: "20" }]);
  const decide = ([{ id }]) => [{ id, notify: true, sources: [], claims: [] }];
  const pick = (why, recent) => evaluate([{ title: "Invoice due", why, next: "Review it", refs: [list.id] }], decide, [list], recent);
  const first = (await pick("Invoice 19")).winner.example;
  assert.ok((await pick("Invoice 20", [first])).winner);
  assert.equal((await pick("Invoice 19", [first])).winner, null);
});

test("split audit packets preserve the agent's order with no ranking call", async () => {
  const facts = ["A", "B"].map(id => ({ kind: "signal", id, key: id, text: id.repeat(45000) }));
  const candidates = facts.map(({ id }) => ({ ...idea, factKey: id, refs: [id] }));
  let calls = 0;
  const upkeep = { enabledFor: () => true, resolveModel: () => ({}), runPassModel: async (_, { prompt }) => {
    calls++;
    const { candidates, evidence } = JSON.parse(prompt);
    const { id, claims, sources } = verdictFor(candidates[0], evidence);
    return { text: JSON.stringify({ verdicts: [{ id, claims, sources }] }) };
  } };
  const { winner } = await evaluateSuggestions(candidates, facts, null, [], { now: Date.now(), upkeep });
  assert.equal(winner.factKey, "A");
  assert.equal(winner.verification.evidenceId, "A");
  assert.equal(calls, 2);
});

test("agent order wins without scores; omitted refs allow advice but never uncited citations", async () => {
  const tip = { title: "Try a sketch", why: "A sketch might help.", next: "Draw a few options." };
  const decide = (candidates, evidence) => candidates.map((c) => verdictFor(c, evidence, c.refs.length ? { quote: "Please reply" } : {})).reverse();
  const result = await evaluate([tip, { ...idea, refs: [mail.id] }], decide);
  assert.deepEqual(result.ordered.map((x) => x.candidate.title), [tip.title, idea.title]);
  assert.equal(result.ordered[1].factKey, idea.factKey);
  assert.equal(result.ordered[1].revision, idea.revision);
  assert.doesNotMatch(JSON.stringify([result.candidates, result.winner.example]), /thread:jo|reply-requested/);
  const missing = await evaluate([idea], ([c], evidence) => {
    const v = verdictFor(c, evidence);
    v.claims[0].verdict = "supported";
    return [v];
  });
  assert.equal(missing.winner.text, [idea.title, idea.why, idea.next].join("\n\n"));
  assert.equal(missing.winner.verification, undefined);
});

test("a changed revision survives identical wording, and a paraphrase of the same revision does not", async () => {
  const pick = (patch, recent) => evaluate([{ ...idea, refs: [mail.id], ...patch }],
    ([c], evidence) => [verdictFor(c, evidence, { quote: "Please reply" })], [mail], recent);
  const recent = [(await pick({})).winner.example];
  assert.equal((await pick({ title: "Answer Jo" }, recent)).winner, null);
  const { key, wording } = recent[0];
  const replay = await evaluateSuggestions([{ text: [idea.title, idea.why, idea.next].join("\n\n") }], [], null, [{ key, wording }]);
  assert.equal(replay.winner, null, "a pre-upgrade receipt still suppresses a text-only replay");
  const changed = (await pick({ revision: "reply-overdue" }, recent)).winner;
  assert.notEqual(changed.example.wording, recent[0].wording, "the delivery race check compares wording too");
});

test("free procedures and all cited sources reach the verifier intact", async () => {
  const facts = Array.from({ length: 7 }, (_, i) => ({ id: `g${i}`, kind: "goal", text: "Finish layout" }));
  const proposal = { ...idea, method: "Explore alternatives", steps: ["Map", "Sketch", "Compare", "Sketch"], refs: facts.map((f) => f.id) };
  const result = await evaluate([proposal], ([c], evidence) => [verdictFor(c, evidence)], facts);
  assert.deepEqual(result.winner.refs, proposal.refs);
  assert.deepEqual(result.winner.example.steps, proposal.steps);
});

test("a long citation still checks every literal and cannot borrow from another candidate", async () => {
  const quotes = Array.from({ length: 10 }, (_, i) => `part-${i}`);
  const facts = [{ id: "a", kind: "signal", text: quotes.join(" ") }, { id: "b", kind: "signal", text: "unrelated" }];
  const proposals = facts.map(({ id }) => ({ ...idea, factKey: id, refs: [id] }));
  for (const extra of [[], ["unrelated"]]) {
    const result = await evaluate(proposals, ([a, b], evidence) => [
      verdictFor(a, evidence, { quote: [...quotes, ...extra] }), verdictFor(b, evidence),
    ], facts);
    assert.equal(result.winner.factKey, "a");
    assert.equal(result.winner.verification?.evidenceId, extra.length ? undefined : "a");
  }
});
