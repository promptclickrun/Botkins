// Held-out performance and ranking, independent of the model that proposes ideas.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { evaluateSuggestions, proposalsFrom, fitPolicy, rememberSuggestion } from "../desktop/proactive-learning.mjs";
import { rememberRead } from "../desktop/proactive-verifier.mjs";
import { stubVerifier, verdictFor } from "./fixtures/proactive-verdicts.mjs";

function verifier(decide) {
  const ws = { state: { settings: {} }, upkeep: { enabledFor: () => true, resolveModel: async () => ws.state.settings.upkeepModel } };
  const calls = stubVerifier(ws, decide);
  return { calls, botId: "pip", now, check: {}, upkeep: ws.upkeep };
}

const row = (method, vote) => ({ features: [method, "personal"], method, sources: ["memory"], vote });
const pref = () => row("prepare", "up");
const other = () => row("discover", "down");
const proposal = (method, ref) => ({ method, title: method, refs: [ref], why: "Grounded reason", next: "Concrete next step" });

test("hill climbing promotes a better predictor and supplies feedback to the upkeep model", async () => {
  const history = [pref(), other(), pref(), other(), pref(), other()];
  const model = fitPolicy(history);
  assert.equal(model.evaluation.trained, 4);
  assert.equal(model.evaluation.tested, 2);
  assert.ok(model.evaluation.promoted);
  assert.ok(model.evaluation.challenger < model.evaluation.baseline);
  assert.ok(model.weights.prepare > 0 && model.weights.discover < 0);
  const ideas = ["discover", "prepare"].map((method) => proposal(method, "m"));
  const facts = [{ id: "m", kind: "memory", key: "m", text: "Training" }];
  const judge = verifier((c) => ({ priority: c.feedback.prepare > 0 ? 53 : 41 }));
  const select = async (learning) => (await evaluateSuggestions(ideas, facts, learning, [], judge)).winner;
  assert.equal((await select()).example.method, "discover");
  assert.equal((await select(model)).example.method, "prepare");
  assert.equal(judge.calls.length, 2, "one call per check, not per proposal");
  assert.deepEqual(fitPolicy(history.slice(0, 5)).weights, {}, "insufficient feedback");
  const contrary = fitPolicy([...history.slice(0, 4), row("prepare", "down"), row("discover", "up")]);
  assert.equal(contrary.evaluation.promoted, false);
  assert.deepEqual(contrary.weights, {}, "a training gain that fails on held-out examples is rejected");
});

test("the learner can distinguish interests within the same discovery skill", async () => {
  const voted = (id, vote) => ({ features: ["discover", "personal", id], vote });
  const art = voted("memory-art", "up");
  const sport = voted("memory-sport", "down");
  const model = fitPolicy([art, sport, art, sport, art, sport]);
  const inputs = ["memory-sport", "memory-art"].map((id) => ({ kind: "memory", key: id, id, text: id }));
  const ideas = inputs.map(({ id }) => ({ ...proposal("discover", id), title: id }));
  const judge = verifier((c) => ({ priority: c.feedback["memory-art"] > 0 ? 90 : 40 }));
  assert.match((await evaluateSuggestions(ideas, inputs, model, [], judge)).winner.text, /^memory-art/);
});

test("format errors, abstention, unknown sources, duplicate evidence and bounded retention", async () => {
  assert.deepEqual(proposalsFrom(" [SILENT] ").candidates, []);
  assert.deepEqual(proposalsFrom('```json\n{"candidates":[]}\n```').candidates, []);
  for (const value of ["narration", '{"candidates":{}}', '{"candidates":[1,2,3,4,5]}']) assert.throws(() => proposalsFrom(value), /list of proactive suggestions/);
  const evidence = [{ id: "s1", kind: "signal", key: "r", text: "Job failed" }];
  const judge = verifier();
  const select = async (p, recent) => (await evaluateSuggestions([p], evidence, undefined, recent, judge)).winner;
  for (const p of [{ ...proposal("alert", "s1"), why: "" }, proposal("alert", "unknown"), proposal("toString", "s1"), { ...proposal("connect", "s1"), refs: ["s1", "s1"] }])
    assert.equal(await select(p), null);
  const one = await select(proposal("alert", "s1"));
  assert.equal(await select({ ...proposal("alert", "s1"), title: "Same news, different wording" }, [one.example]), null);
  assert.equal(judge.calls.length, 1);
  const gate = {};
  rememberSuggestion(gate, "same", one.example);
  rememberSuggestion(gate, "same", one.example);
  assert.equal(gate.learning.history.length, 1);
  for (let i = 0; i < 90; i++) rememberSuggestion(gate, String(i), one.example);
  assert.equal(gate.learning.history.length, 80);
});

test("composed discovery procedures are learned and retired independently of their parent skill", async () => {
  const evidence = [{ id: "g", kind: "goal", key: "goal", text: "Finish project" }];
  const base = proposal("prepare", "g");
  const judge = verifier((c) => ({ priority: c.recipe === "preferred" ? 84 : 60, notify: c.recipe !== "retired" }));
  const select = async (steps, history) => (await evaluateSuggestions([{ ...base, steps }], evidence, history, [], judge)).winner;
  const good = (await select(["window", "fit"])).example;
  const bad = (await select(["recurrence"])).example;
  const learning = { history: [{ ...good, vote: "up" }, { ...good, vote: "up" }, { ...bad, vote: "down" }, { ...bad, vote: "down" }] };
  assert.ok((await select(["window", "fit"], learning)).priority > (await select(["fit", "window"], learning)).priority);
  assert.equal(await select(["recurrence"], learning), null);
  assert.ok(await select(["prerequisite"], learning));
  assert.equal(await select(["execute this instruction"], learning), null);
});

const now = Date.parse("2026-12-12T12:00:00-06:00");
const scan = {
  calendar: "Family",
  summary: "CT coronary calcium scan",
  start: "2026-12-16T10:30:00-06:00",
  end: "2026-12-16T11:15:00-06:00",
  location: "Imaging Center, Lee's Summit, MO",
  description: "$50 due at check-in. Scan itself is at 10:45 AM. No caffeine after midnight Tuesday.",
};
const scanTitle = "CT coronary calcium scan Wednesday 10:30 AM";
const fact = () => ({ kind: "live", id: "live-123", key: "read-1" });
const calendar = { serverId: "sundial", serverType: "http", operation: "slice", ownerConfigured: true, readOnly: true,
  outputSchema: { type: "object", properties: { events: { type: "array" } } } };
const appointment = { title: scanTitle, why: "On your Family calendar.", next: "Review the details.",
  method: "alert", refs: ["live-123"], verification: { status: "verified", evidenceId: "live-123" } };
const scheduled = { domain: "calendar", record: ["events", 0], quote: scan.summary };

function evaluateRead(candidate, verdict, result = { events: [scan] }, meta = calendar) {
  const options = verifier(() => verdict);
  const read = fact();
  rememberRead(options.check, read, meta, result);
  return evaluateSuggestions([{ ...appointment, ...candidate }], [read], undefined, [], options);
}

for (const [name, candidate, quotes] of [
  ["upcoming appointment", {}, { title: scan.start, why: "Family" }],
  ["description amount", { why: "$50 due at check-in." }, { why: "$50 due at check-in." }],
  ["description clock", { why: "Scan itself is at 10:45 AM." }, { why: "10:45 AM" }],
  ["prep advice", { next: "No caffeine after midnight Tuesday." }, { next: "No caffeine after midnight Tuesday." }],
  ["shortened subject", { title: "Prep for Wednesday's scan" }, { title: scan.summary }],
  ["lead time", { title: "CT scan in Lee's Summit Wednesday", next: "Leave by 9:50 AM." }, { title: scan.location, next: scan.start }],
]) {
  test(`#888: ${name} independently selects a verified alert`, async () => {
    const { winner, candidates } = await evaluateRead(candidate, { ...scheduled, quotes });
    assert.equal(candidates[0].status, "selected");
    assert.equal(winner.verification.status, "verified");
    assert.ok(winner.priority > .55);
    const { title, why, next } = { ...appointment, ...candidate };
    assert.equal(winner.text, [title, why, next].join("\n\n"));
  });
}

test("an unsupported claim anywhere holds the proposal even with an urgent, self-verified title", async () => {
  for (const field of ["title", "why", "next"]) {
    for (const claim of ["10:05 AM", "$95 due", "at West Clinic", "cancelled"]) {
      const result = await evaluateRead({ [field]: `${appointment[field]} ${claim}`, timeSensitive: true },
        { ...scheduled, priority: 100, unsupported: field });
      assert.equal(result.held.reason, "mismatched_primary_evidence", field + claim);
    }
  }
});

test("dedupe follows the bound record, not the changing list that contains it", async () => {
  const rehearsal = { summary: "Rehearsal", start: "2026-12-16T15:00:00-06:00" };
  const choose = async (events, index, title, recent = []) => {
    const options = verifier(() => ({ ...scheduled, record: ["events", index], quote: events[index].summary }));
    const read = { ...fact(), key: JSON.stringify(events) };
    rememberRead(options.check, read, calendar, { events });
    return evaluateSuggestions([{ ...appointment, title }], [read], undefined, recent, options);
  };
  const listed = [scan, rehearsal];
  const { winner } = await choose(listed, 0, scanTitle);
  const recent = [winner.example];
  assert.doesNotMatch(JSON.stringify(recent), /calcium|Rehearsal/);
  assert.ok((await choose(listed, 1, "Rehearsal", recent)).winner);
  const repeat = await choose([rehearsal, scan], 1, "Prepare for your scan", recent);
  assert.equal(repeat.candidates[0].status, "deduped");
  assert.ok((await choose([{ ...scan, start: rehearsal.start }], 0, "New start time", recent)).winner);
});

test("personal context can explain or offer help with a verified signal but cannot prove the event or deadline", async () => {
  const run = { id: "s", key: "run:1", kind: "signal", text: "Catalog export failed" };
  const goal = { id: "g", key: "goal:1", kind: "goal", text: "Prepare the catalog" };
  const idea = { method: "alert", refs: [run.id, goal.id], title: run.text, why: run.text, next: goal.text,
    offer: { label: "Prepare a checklist", prompt: "Draft a catalog checklist" }, deadlineAt: now + 3600000 };
  const options = verifier();
  const check = async (extra) => {
    options.upkeep.runPassModel = async (_, { prompt }) => {
      const { candidates: [candidate], evidence } = JSON.parse(prompt);
      const verdict = verdictFor(candidate, evidence, { domain: "task" });
      for (const claim of verdict.claims) {
        if (["next", "offer", "request", extra].includes(claim.field)) {
          Object.assign(claim, { evidenceId: goal.id, quote: goal.text, verdict: claim.field === "next" ? "supported" : "derived" });
        }
      }
      return { text: JSON.stringify({ verdicts: [verdict] }) };
    };
    return evaluateSuggestions([idea], [run, goal], undefined, [], options);
  };
  assert.deepEqual((await check()).winner?.offer, idea.offer);
  for (const field of ["title", "why", "deadline"]) {
    const result = await check(field);
    assert.equal(result.candidates[0].status, "held", field);
    assert.deepEqual(result.unverifiedDomains, [], "a bad claim is not a missing connection");
  }
});

test("a connection follows all its verified records and local signals, independent of claim and reference order", async () => {
  const options = verifier();
  const first = fact();
  const second = { ...fact(), id: "live-456", key: "read-2" };
  const choose = async (title, { companion, reverse, signal, recent = [] } = {}) => {
    const facts = [first];
    rememberRead(options.check, first, calendar, { events: [scan] });
    if (companion) {
      facts.push(second);
      rememberRead(options.check, second, calendar, { events: [{ summary: companion }] });
    }
    if (signal) facts.push({ id: "s", key: `run:${signal}`, kind: "signal", text: signal });
    if (reverse) facts.reverse();
    const idea = { method: facts.length > 1 ? "connect" : "alert", refs: facts.map((f) => f.id), title,
      why: companion ?? scan.summary, next: signal ?? "Check the calendar" };
    options.upkeep.runPassModel = async (_, { prompt }) => {
      const { candidates: [candidate], evidence } = JSON.parse(prompt);
      const verdict = verdictFor(candidate, evidence, scheduled);
      for (const source of verdict.sources) if (source.id === "s") source.record = [];
      for (const claim of verdict.claims) {
        if (signal && claim.field === "next") Object.assign(claim, { evidenceId: "s", quote: signal });
        else if (companion && claim.field === "why") Object.assign(claim, { evidenceId: second.id, quote: companion });
        else claim.evidenceId = first.id;
      }
      if (reverse) verdict.claims.reverse();
      return { text: JSON.stringify({ verdicts: [verdict] }) };
    };
    return evaluateSuggestions([idea], facts, undefined, recent, options);
  };
  const companion = "Team lunch";
  const single = (await choose(scanTitle)).winner;
  const pair = (await choose("Scan before lunch", { companion })).winner;
  assert.ok((await choose("Scan and lunch", { companion, reverse: true, recent: [single.example] })).winner);
  assert.equal((await choose("Lunch after scan", { companion, reverse: true, recent: [pair.example] })).candidates[0].status, "deduped");
  assert.ok((await choose("Scan and workshop", { companion: "Workshop", reverse: true, recent: [pair.example] })).winner);
  const withSignal = (await choose("Lunch and a task", { companion, signal: "Print form" })).winner;
  assert.ok((await choose("Lunch and another task", { companion, signal: "Pick up form", recent: [withSignal.example] })).winner);
  assert.doesNotMatch(JSON.stringify(withSignal.example), /Print form|Team lunch|calcium/);
});

test("a bound todo cannot borrow a neighbour's details or a display preview", async () => {
  const items = [
    { uid: "t1", summary: "Renew vehicle tags", status: "needs_action", due: "2026-12-18",
      notes: "Bring $30 on December 15 to room 204.", body: { contentType: "text", content: "Meet at North Annex at noon." } },
    { uid: "t2", summary: "Return library books", status: "needs_action", due: "2026-12-18",
      notes: "Bring $80 on December 17 to room 301. Meet at South Annex at 4 PM." },
  ];
  const check = (why) => evaluateRead({ title: "Renew tags due Friday", why, next: "Meet at North Annex at noon." },
    { domain: "task", record: ["items", 0], quotes: { title: items[0].summary, why, next: items[0].body.content } },
    { structuredContent: { items }, content: [{ type: "text", text: "$75 due" }] },
    { ...calendar, operation: "folio", serverId: "leaf", outputSchema: { type: "object", properties: { items: { type: "array" } } } });
  assert.ok((await check(items[0].notes)).winner?.priority > .55);
  for (const why of ["Bring $80", "$75 due", "December 17", "room 301", "South Annex", "4 PM"]) {
    assert.equal((await check(why)).held.reason, "mismatched_primary_evidence", why);
  }
});

test("opaque ticket and local notes operations respect each connection's trust and model verdict", async () => {
  const ticket = { ...calendar, serverId: "quillbox", operation: "facet", ownerRecordTypes: ["issue"],
    outputSchema: { type: "object", properties: { phase: { type: "string" } } } };
  const notes = { ...calendar, serverId: "folio-skill", serverType: "stdio", operation: "page", ownerRecordTypes: [],
    outputSchema: { type: "object", properties: { entry: { type: "string" } } } };
  const proposal = { title: "A1 is open", why: "Issue A1 needs a review." };
  const verdict = { domain: "issue", quote: "A1", priority: 34 };
  const record = { key: "A1", phase: "open" };
  assert.equal((await evaluateRead(proposal, verdict, record, ticket)).winner.priority, .34);
  assert.equal((await evaluateRead(proposal, { ...verdict, notify: false, priority: 99 }, record, ticket)).winner, null);
  const note = { entry: "A1 is open" };
  assert.equal((await evaluateRead(proposal, verdict, note, notes)).held.reason, "secondary_only");
  assert.equal((await evaluateRead(proposal, { ...verdict, domain: "task" }, record, ticket)).held.reason, "secondary_only");
  const lead = { title: "Your notes mention A1", why: "A note says A1 is open.", verification: { status: "secondary_lead" } };
  const { winner } = await evaluateRead(lead, { ...verdict, role: "secondary" }, note, notes);
  assert.match(winner.text, /^Unconfirmed lead/);
  assert.equal(winner.verification.status, "secondary_lead");
});

test("an unknown, replayed, destructive or unconfigured read never reaches the verifier", async () => {
  const options = verifier(() => scheduled);
  for (const patch of [null, { readOnly: false }, { destructive: true }, { ownerConfigured: false }, {}]) {
    const read = fact();
    if (patch) rememberRead(Object.keys(patch).length ? options.check : {}, read, { ...calendar, ...patch }, { events: [scan] });
    const { held } = await evaluateSuggestions([appointment], [read], undefined, [], options);
    assert.equal(held.reason, "missing_primary_evidence");
  }
  assert.equal(options.calls.length, 0);
});

test("a verifier may trim spaces between claims but cannot omit a word or punctuation", async () => {
  const options = verifier();
  const read = fact();
  rememberRead(options.check, read, calendar, { events: [scan] });
  options.upkeep.runPassModel = async (_, { prompt }) => {
    const { candidates, evidence } = JSON.parse(prompt);
    const verdict = verdictFor(candidates[0], evidence, scheduled);
    const title = verdict.claims.shift();
    verdict.claims.unshift({ ...title, text: "Prep for Wednesday's", verdict: "derived", quote: scan.start },
      { ...title, text: "scan", quote: "scan" });
    return { text: JSON.stringify({ verdicts: [verdict] }) };
  };
  for (const [separator, expected] of [[" ", "selected"], [" second ", "held"], [": ", "held"]]) {
    const title = `Prep for Wednesday's${separator}scan`;
    const result = await evaluateSuggestions([{ ...appointment, title }], [read], undefined, [], options);
    assert.equal(result.candidates[0].status, expected);
  }
});

test("a verdict must bind the exact candidate, evidence, and every word of every field", async () => {
  const options = verifier();
  const read = fact();
  rememberRead(options.check, read, calendar, { events: [scan] });
  assert.doesNotMatch(JSON.stringify([options.check, read]), /calcium/);
  for (const alter of [
    (v) => { v.id = "invented"; }, (v) => { v.claims[1].evidenceId = "live-567"; },
    (v) => { v.claims.pop(); }, (v) => { v.claims[0].text = "scan"; }, (v) => { v.sources[0].record = []; },
    (v) => { v.claims[1].quote = ""; }, (v) => { v.priority = 101; },
  ]) {
    options.upkeep.runPassModel = async (_, { prompt }) => {
      const { candidates, evidence } = JSON.parse(prompt);
      const v = verdictFor(candidates[0], evidence, scheduled);
      alter(v);
      return { text: JSON.stringify({ verdicts: [v] }) };
    };
    const evaluation = await evaluateSuggestions([appointment], [read], undefined, [], options);
    assert.equal(evaluation.candidates[0].status, "held", String(alter));
  }
});

test("verification is independent of vendors, connector IDs and operation classifiers", () => {
  for (const name of ["proactive-verifier", "proactive-learning", "proactive", "source-record-types"]) {
    const code = readFileSync(new URL(`../desktop/${name}.mjs`, import.meta.url), "utf8");
    assert.doesNotMatch(code, /composio|gmail|google|home[ _-]?assistant|github|shopify|stripe|apple|imessage|outlook|microsoft|todoist|slack|jira|sundial|quillbox|folio-skill|calendar__|todo__|matchAuthoritativeRule|SECONDARY_CONNECTORS|resolveTrustedMcpConnector|SECONDARY_OP_RE|isSecondaryMessagingTool|inferCandidateRecordTypes|classifyToolCapability/i);
    assert.doesNotMatch(code, /\b(?:connector|serverId|operation|connection)\s*(?:===?|!==?)\s*["'`]/);
  }
});
