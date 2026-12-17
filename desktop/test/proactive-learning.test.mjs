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
  const judge = verifier((c) => ({ notify: !(c.feedback.discover < 0) }));
  const select = async (learning) => (await evaluateSuggestions(ideas, facts, learning, [], judge)).winner;
  assert.equal((await select()).example.method, "discover");
  assert.equal((await select(model)).example.method, "discover", "an audit cannot change the order");
  assert.ok(judge.calls[1].packet.candidates[0].feedback.discover < 0);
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
  const judge = verifier((c) => ({ notify: c.feedback["memory-art"] > 0 }));
  assert.match((await evaluateSuggestions(ideas, inputs, model, [], judge)).winner.text, /^memory-sport/);
  assert.ok(judge.calls[0].packet.candidates[1].feedback["memory-art"] > 0);
  assert.ok(judge.calls[0].packet.candidates[0].feedback["memory-sport"] < 0);
});

test("format errors, abstention, unknown sources, duplicate evidence and bounded retention", async () => {
  assert.deepEqual(proposalsFrom(" [SILENT] ").candidates, []);
  assert.deepEqual(proposalsFrom('```json\n{"candidates":[]}\n```').candidates, []);
  assert.throws(() => proposalsFrom('{"candidates":{}}'), /list of proactive suggestions/);
  const evidence = [{ id: "s1", kind: "signal", key: "r", text: "Job failed" }];
  const judge = verifier();
  const select = async (p, recent) => (await evaluateSuggestions([p], evidence, undefined, recent, judge)).winner;
  for (const p of [{ ...proposal("alert", "s1"), why: "" }, proposal("alert", "unknown"), proposal(42, "s1"), { ...proposal("connect", "s1"), refs: "s1" }])
    assert.ok((await select(p)).text.includes("Concrete next step"));
  const one = await select({ ...proposal("connect", "s1"), refs: ["s1", "s1"] });
  assert.deepEqual(one.refs, ["s1"]);
  assert.equal(await select({ ...proposal("alert", "s1"), title: "Same news, different wording" }, [one.example]), null);
  assert.equal(judge.calls.length, 4, "do not run the citation audit without sources");
  const gate = {};
  rememberSuggestion(gate, "same", one.example);
  rememberSuggestion(gate, "same", one.example);
  assert.equal(gate.learning.history.length, 1);
  for (let i = 0; i < 90; i++) rememberSuggestion(gate, String(i), one.example);
  assert.equal(gate.learning.history.length, 80);
});

test("feedback follows the exact procedure without vetoing a previously disliked one", async () => {
  const evidence = [{ id: "g", kind: "goal", key: "goal", text: "Finish project" }];
  const base = proposal("prepare", "g");
  const judge = verifier();
  const select = async (steps, history) => (await evaluateSuggestions([{ ...base, steps }], evidence, history, [], judge)).winner;
  const good = (await select(["window", "fit"])).example;
  const bad = (await select(["recurrence"])).example;
  const learning = { history: [{ ...good, vote: "up" }, { ...good, vote: "up" }, { ...bad, vote: "down" }, { ...bad, vote: "down" }] };
  for (const steps of [["window", "fit"], ["fit", "window"], ["recurrence"]]) assert.ok(await select(steps, learning));
  assert.deepEqual(judge.calls.slice(-3).map(({ packet }) => packet.candidates[0].recipe),
    [{ up: 2, down: 0 }, undefined, { up: 0, down: 2 }]);
  assert.deepEqual((await select([{}], learning)).example.steps, []);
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
    const { title, why, next } = { ...appointment, ...candidate };
    assert.equal(winner.text, [title, why, next].join("\n\n"));
  });
}

test("unsupported claims deliver without a verified label even for an urgent self-certified title", async () => {
  for (const field of ["title", "why", "next"]) {
    for (const claim of ["10:05 AM", "$95 due", "at West Clinic", "cancelled"]) {
      const result = await evaluateRead({ [field]: `${appointment[field]} ${claim}`, timeSensitive: true },
        { ...scheduled, unsupported: field });
      assert.equal(result.candidates[0].detailCode, "unsupported_claim", field + claim);
      assert.equal(result.winner.verification, undefined);
      assert.ok(result.winner.text.includes(claim));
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

test("invalid second replies never replace a valid first reply or become extra buttons", async () => {
  const offer = { label: "Check hours", prompt: "Check branch hours." };
  const run = { id: "s", key: "run:1", kind: "signal", text: "Library pickup" };
  for (const alternative of [
    { label: "Not Now", prompt: "Skip it" }, { label: "Discuss…", prompt: "Talk to me" },
    { label: "Check HOURS!", prompt: "Different action" }, { label: "Find hours", prompt: "Check branch hours" },
    { label: "Draft message", prompt: "" },
  ]) {
    const { winner } = await evaluateSuggestions([{ ...proposal("pickup", run.id), offer, alternative }], [run], null, [], verifier());
    assert.deepEqual(winner.offer, offer);
    assert.equal(winner.alternative, undefined);
  }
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
          Object.assign(claim, { evidenceId: goal.id, quote: goal.text, verdict: ["title", "why", "deadline"].includes(claim.field) ? "unsupported" : "derived" });
        }
      }
      return { text: JSON.stringify({ verdicts: [verdict] }) };
    };
    return evaluateSuggestions([idea], [run, goal], undefined, [], options);
  };
  assert.deepEqual((await check()).winner?.offer, idea.offer);
  for (const field of ["title", "why", "deadline"]) {
    const result = await check(field);
    assert.equal(result.candidates[0].status, "selected", field);
    assert.equal(result.candidates[0].detailCode, "unsupported_claim");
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
  assert.ok((await check(items[0].notes)).winner);
  for (const why of ["Bring $80", "$75 due", "December 17", "room 301", "South Annex", "4 PM"]) {
    assert.equal((await check(why)).winner.verification, undefined, why);
  }
});

test("the model judges the actual claim rather than a fixed source category", async () => {
  const ticket = { ...calendar, serverId: "quillbox", operation: "facet", ownerRecordTypes: ["issue"],
    outputSchema: { type: "object", properties: { phase: { type: "string" } } } };
  const notes = { ...calendar, serverId: "folio-skill", serverType: "stdio", operation: "page", ownerRecordTypes: [],
    outputSchema: { type: "object", properties: { entry: { type: "string" } } } };
  const proposal = { title: "A1 is open", why: "Issue A1 needs a review." };
  const verdict = { quote: "A1" };
  const record = { key: "A1", phase: "open" };
  assert.ok((await evaluateRead(proposal, verdict, record, ticket)).winner);
  assert.ok((await evaluateRead(proposal, { ...verdict, notify: false }, record, ticket)).winner);
  const note = { entry: "A1 is open" };
  assert.equal((await evaluateRead(proposal, { ...verdict, unsupported: "title" }, note, notes)).candidates[0].detailCode, "unsupported_claim");
  const lead = { title: "Your notes mention A1", why: "A note says A1 is open." };
  assert.match((await evaluateRead(lead, verdict, note, notes)).winner.text, /^Your notes/);
});

test("unknown operations, errors and replayed results never reach the verifier", async () => {
  const options = verifier(() => scheduled);
  for (const patch of [null, { serverId: null }, { operation: "" }, { failed: true }, {}]) {
    const read = fact();
    if (patch) rememberRead(Object.keys(patch).length ? options.check : {}, read, { ...calendar, ...patch }, { events: [scan], isError: patch.failed });
    const { candidates, winner } = await evaluateSuggestions([appointment], [read], undefined, [], options);
    assert.equal(candidates[0].detailCode, "missing_read");
    assert.equal(winner.verification, undefined);
  }
  assert.equal(options.calls.length, 0);
});

test("a successful result retains the operation's real annotations, including absent hints", async () => {
  for (const annotations of [undefined, { destructiveHint: true, readOnlyHint: false }]) {
    const options = verifier(() => scheduled);
    const read = fact();
    rememberRead(options.check, read, { ...calendar, annotations, destructive: true, readOnly: false }, { events: [scan] });
    const result = await evaluateSuggestions([appointment], [read], null, [], options);
    assert.equal(result.winner?.verification.evidenceId, read.id);
    assert.deepEqual(options.calls[0].packet.evidence[0].annotations, annotations);
  }
});

test("calendar.get_events: a local time window and preparation advice can both be derived from the same event", async () => {
  const event = { start: "2026-12-15T14:00:00-06:00", end: "2026-12-15T15:00:00-06:00", summary: "Fitting w/Jo", location: "Studio B" };
  const options = { ...verifier(), timeZone: "America/Chicago" };
  const read = fact();
  const body = { response: { "calendar.family": { events: [event, { summary: "Rehearsal", location: "Studio A" }] } } };
  rememberRead(options.check, read, { ...calendar, operation: "calendar.get_events" }, { content: [{ type: "text", text: JSON.stringify(body) }] });
  const idea = { method: "prepare", refs: [read.id], title: "Prepare for the fitting with Jo", why: "Tuesday, December 15, 2 to 3 PM at Studio B.", next: "Leave time to get there." };
  for (const mode of ["correct", "other record", "unsupported"]) {
    options.upkeep.runPassModel = async (_, { prompt }) => {
      const { candidates: [c], evidence, timeZone } = JSON.parse(prompt);
      assert.equal(timeZone, options.timeZone);
      const v = verdictFor(c, evidence, { notify: true, domain: "calendar", record: ["response", "calendar.family", "events", 0],
        quotes: { title: event.summary, why: [event.start, event.end, mode === "other record" ? "Studio A" : event.location], next: event.start } });
      for (const claim of v.claims) claim.verdict = "derived";
      if (mode === "unsupported") v.claims[1].verdict = "unsupported";
      return { text: JSON.stringify({ verdicts: [v] }) };
    };
    const result = await evaluateSuggestions([idea], [read], null, [], options);
    if (mode === "correct") assert.equal(result.winner.verification.evidenceId, read.id);
    else if (mode === "other record") assert.equal(result.winner.verification, undefined);
    else assert.equal(result.candidates[0].detailCode, "unsupported_claim");
  }
});

test("a fresh live recheck can correct a tentative hint but cannot override an unsupported verdict", async () => {
  for (const verification of [{ status: "verified", pending: true }, { status: "secondary_only" }]) {
    const options = verifier(() => scheduled);
    const read = { ...fact(), at: now };
    options.check.at = now - 1000;
    rememberRead(options.check, read, calendar, { events: [scan] });
    const candidate = { ...appointment, verification: { ...verification, evidenceId: read.id } };
    const result = await evaluateSuggestions([candidate], [read], null, [], options);
    assert.equal(result.winner?.verification.status, "verified");
    if (verification.pending) {
      assert.equal(options.calls[0].packet.candidates[0].pending, true);
      assert.equal(result.winner.verification.rechecked, true);
    }
    assert.equal((await evaluateRead(candidate, { ...scheduled, unsupported: "title" })).winner.verification, undefined);
  }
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
  for (const separator of [" ", " second ", ": "]) {
    const title = `Prep for Wednesday's${separator}scan`;
    const result = await evaluateSuggestions([{ ...appointment, title }], [read], undefined, [], options);
    assert.equal(result.winner.verification?.evidenceId, separator === " " ? read.id : undefined);
  }
});

test("an incomplete audit neither verifies a record nor overrides the notification decision", async () => {
  const options = verifier();
  const read = fact();
  rememberRead(options.check, read, calendar, { events: [scan] });
  for (const [notify, abbreviated] of [[false, true], [true, true], [false, false], [true, false]]) {
    options.upkeep.runPassModel = async (_, { prompt }) => {
      const { candidates, evidence } = JSON.parse(prompt);
      const v = verdictFor(candidates[0], evidence, { ...scheduled, notify });
      if (abbreviated) v.claims.length = 1;
      else v.claims[1].text += ".";
      return { text: JSON.stringify({ verdicts: [v] }) };
    };
    const result = await evaluateSuggestions([appointment], [read], undefined, [], options);
    assert.ok(result.winner);
    assert.notEqual(result.candidates[0].verification?.status, "verified");
    assert.equal(result.candidates[0].status, "selected");
    assert.equal(result.candidates[0].auditDropped, true);
  }
});

test("invalid audit envelopes and invalid citations both leave the original text intact", async () => {
  const options = verifier();
  const read = fact();
  rememberRead(options.check, read, calendar, { events: [scan] });
  assert.doesNotMatch(JSON.stringify([options.check, read]), /calcium/);
  for (const alter of [
    (v) => { v.id = "invented"; }, (v) => { v.notify = "yes"; },
    (v) => { v.claims[1].evidenceId = "live-567"; }, (v) => { v.claims.pop(); },
    (v) => { v.claims[0].text = "scan"; }, (v) => { v.sources[0].record = []; },
    (v) => { v.claims[1].quote = ""; },
  ]) {
    options.upkeep.runPassModel = async (_, { prompt }) => {
      const { candidates, evidence } = JSON.parse(prompt);
      const v = verdictFor(candidates[0], evidence, scheduled);
      alter(v);
      return { text: JSON.stringify({ verdicts: [v] }) };
    };
    const evaluation = await evaluateSuggestions([appointment], [read], undefined, [], options);
    assert.equal(evaluation.winner.candidate.title, appointment.title, String(alter));
    assert.notEqual(evaluation.candidates[0].verification?.status, "verified", String(alter));
  }
});

test("#916: discard a stale proposer hint and keep only the available references", async () => {
  const options = verifier(() => scheduled);
  const read = fact();
  rememberRead(options.check, read, calendar, { events: [scan] });
  const facts = [read, { id: "m", kind: "memory", key: "m", text: "PRIVATE MEMORY" }];
  const check = (patch) => evaluateSuggestions([{ ...appointment, ...patch }], facts, null, [], options);
  for (const evidenceId of ["PRIVATE STALE ID", "m"]) {
    const result = await check({ verification: { status: "verified", evidenceId } });
    assert.equal(result.winner?.verification.evidenceId, read.id);
    assert.equal(result.candidates[0].refIssue, "uncited_evidence_id");
    assert.doesNotMatch(JSON.stringify([result.candidates, options.calls.at(-1).packet]), /PRIVATE/);
  }
  assert.deepEqual((await check({ refs: [read.id, "missing"] })).winner.refs, [read.id]);
  const pending = await check({ verification: { status: "verified", evidenceId: "bad", pending: true } });
  assert.equal(pending.winner.verification.rechecked, undefined);
  assert.equal(options.calls.at(-1).packet.candidates[0].pending, true);
});

test("a cited personal preference is available and a proposer can't mark a held claim verified", async () => {
  const options = verifier(() => ({ quote: "Prefer a reminder", record: [] }));
  const read = fact();
  rememberRead(options.check, read, calendar, scan);
  const facts = [read, { id: "m", kind: "memory", key: "m", text: "Prefer a reminder" }];
  const p = { ...appointment, refs: [read.id, "m"], verification: { status: "verified", evidenceId: "m" } };
  const result = await evaluateSuggestions([p], facts, null, [], options);
  assert.equal(result.winner?.verification.evidenceId, "m");
  const failed = await evaluateSuggestions([p], facts, null, [], { ...options, upkeep: null });
  assert.equal(failed.winner.verification, undefined);
  assert.equal(failed.candidates[0].detailCode, "upkeep_disabled");
});

test("#916: an evidence repair is limited to the broken citation and cannot reverse negative decisions", async () => {
  for (const mode of ["split", "wrong-row", "still-wrong", "unsupported", "other-record", "declined", "failure", "wrapper", "mixed", "changed"]) {
    const options = verifier();
    const read = fact();
    const signal = { id: "s", kind: "signal", key: "run:s", text: "Export failed" };
    rememberRead(options.check, read, calendar, { events: [scan, { summary: "Afternoon rehearsal" }] });
    const packets = [];
    options.upkeep.runPassModel = async (_, { prompt }) => {
      const data = JSON.parse(prompt);
      packets.push(data);
      const retry = packets.length > 1;
      if (retry && mode === "failure") throw new Error("PRIVATE");
      return { text: JSON.stringify({ verdicts: data.candidates.map((c) => {
        if (c.refs[0] === "s") return verdictFor(c, data.evidence);
        const v = verdictFor(c, data.evidence, { ...scheduled, notify: mode !== "declined" });
        v.ignored = "PRIVATE_EXTRA";
        v.claims[0].quote = retry && mode !== "still-wrong" ? [scan.summary, scan.start] : scan.summary + " " + scan.start;
        if (!retry && ["wrapper", "mixed"].includes(mode)) {
          v.sources[0].record = [];
          v.claims[0].quote = mode === "mixed" ? "Afternoon rehearsal" : scan.start;
        }
        if (retry && mode === "changed") v.claims[0].text = "Changed claim";
        if (mode === "unsupported") v.claims.at(-1).verdict = "unsupported";
        if (mode === "other-record") v.claims[0].quote = "Afternoon rehearsal";
        if (retry && mode === "wrong-row") {
          v.sources[0].record = ["events", 1];
          for (const claim of v.claims) claim.quote = "Afternoon rehearsal";
        }
        return v;
      }) }) };
    };
    const result = await evaluateSuggestions([appointment, proposal("alert", "s")], [read, signal], null, [], options);
    assert.equal(packets.length, ["unsupported", "other-record"].includes(mode) ? 1 : 2, mode);
    if (packets[1]) {
      assert.deepEqual(packets[1].evidence.map((e) => e.id), [read.id]);
      assert.equal(packets[1].candidates.length, 1);
      assert.doesNotMatch(JSON.stringify(packets[1]), /PRIVATE_EXTRA/);
    }
    assert.equal(result.winner.candidateId, result.candidates[0].id, mode);
    assert.equal(result.winner.verification?.evidenceId, ["split", "wrapper", "declined"].includes(mode) ? read.id : undefined, mode);
  }
});

test("#916: a quote inside a label list can be corrected without borrowing from a sibling", async () => {
  for (const [label, allowed] of [["urgent", true], ["routine", false]]) {
    const options = verifier();
    const read = fact();
    rememberRead(options.check, read, calendar, { items: [
      { title: "Review invoice", labels: ["urgent"], priority: "high" },
      { title: "Check inventory", labels: ["routine"], priority: "low" },
    ] });
    let calls = 0;
    options.upkeep.runPassModel = async (_, { prompt }) => {
      const { candidates: [c], evidence } = JSON.parse(prompt);
      const v = verdictFor(c, evidence, { domain: "task", record: ["items", 0], quote: "Review invoice",
        quotes: { why: ++calls === 1 ? label : "high" } });
      return { text: JSON.stringify({ verdicts: [v] }) };
    };
    const p = { ...proposal("alert", read.id), title: "Review invoice", why: "High priority", next: "Check the invoice." };
    const result = await evaluateSuggestions([p], [read], null, [], options);
    assert.equal(calls, allowed ? 2 : 1);
    assert.equal(!!result.winner.auditDropped, !allowed);
    assert.equal(result.winner.verification?.evidenceId, allowed ? read.id : undefined);
  }
});

test("#916: a repair cannot replace a quote from a nested row with a wrapper's summary", async () => {
  const options = verifier();
  const read = fact();
  rememberRead(options.check, read, calendar, { summary: "Schedule", events: [scan, { summary: "Rehearsal" }] });
  let calls = 0;
  options.upkeep.runPassModel = async (_, { prompt }) => {
    const { candidates: [c], evidence } = JSON.parse(prompt);
    const v = verdictFor(c, evidence, { domain: "calendar", record: [], quote: ++calls === 1 ? scan.summary : "Schedule" });
    return { text: JSON.stringify({ verdicts: [v] }) };
  };
  const result = await evaluateSuggestions([appointment], [read], null, [], options);
  assert.equal(calls, 2);
  assert.equal(result.winner.verification, undefined);
});

test("#916: a citation-only response cannot replace the original content decision", async () => {
  const options = verifier();
  const read = fact();
  rememberRead(options.check, read, calendar, { events: [scan] });
  let calls = 0;
  options.upkeep.runPassModel = async (_, { prompt }) => {
    const { candidates: [c], evidence } = JSON.parse(prompt);
    const v = verdictFor(c, evidence, { ...scheduled, quote: "not a literal" });
    if (++calls === 2) v.claims = [{ verdict: "unsupported" }];
    return { text: JSON.stringify({ verdicts: [v] }) };
  };
  const result = await evaluateSuggestions([appointment], [read], null, [], options);
  assert.equal(calls, 2);
  assert.equal(result.winner.auditDropped, true);
  assert.equal(result.winner.verification, undefined);
});

test("cancelled or disabled verification never makes a repair call", async () => {
  for (const stop of ["cancel", "disable", "changed"]) {
    const options = verifier();
    const read = fact();
    rememberRead(options.check, read, calendar, { events: [scan] });
    const abort = new AbortController();
    let calls = 0;
    options.upkeep.runPassModel = async (_, { prompt }) => {
      calls++;
      const { candidates, evidence } = JSON.parse(prompt);
      if (stop === "cancel") abort.abort();
      if (stop === "disable") options.upkeep.enabledFor = () => false;
      return { text: JSON.stringify({ verdicts: [verdictFor(candidates[0], evidence, { ...scheduled, record: ["missing"] })] }) };
    };
    const result = await evaluateSuggestions([appointment], [read], null, [], {
      ...options, signal: abort.signal, current: () => stop !== "changed" || !calls,
    });
    assert.equal(calls, 1);
    assert.equal(!!result.winner, stop === "disable");
    assert.equal(result.candidates[0].detailCode, stop === "disable" ? "upkeep_disabled" : "cancelled");
  }
});

test("#916: check personal suggestions independently regardless of method or proposer hints", async () => {
  const options = verifier((c) => ({ unsupported: c.fields.title === "Scan tomorrow" ? "title" : undefined }));
  const facts = [{ id: "m", key: "m", kind: "memory", text: "Personal preference" }];
  for (const p of [{ ...proposal("prepare", "m"), timeSensitive: true }, { ...proposal("prepare", "m"), deadlineAt: now + 1000 },
    { ...proposal("prepare", "m"), verification: { status: "verified", evidenceId: "m" } }]) {
    const result = await evaluateSuggestions([{ ...p, title: "Scan tomorrow" }], facts, null, [], options);
    assert.equal(result.candidates[0].detailCode, "unsupported_claim");
    assert.equal(result.winner.candidate.title, "Scan tomorrow");
  }
  assert.ok((await evaluateSuggestions([proposal("prepare", "m")], facts, null, [], options)).winner);
  assert.equal(options.calls.length, 4);
});

test("a large source cannot suppress a separate signal; whole-field citations still require a literal premise", async () => {
  const options = verifier();
  const read = fact();
  rememberRead(options.check, read, calendar, { events: [scan], notes: "x".repeat(82000) });
  const facts = [read, { id: "s", kind: "signal", key: "s", text: "Upload stopped" }];
  for (const quote of ["Upload stopped", "Upload finished"]) {
    options.upkeep.runPassModel = async (_, { prompt }) => {
      const { candidates, evidence } = JSON.parse(prompt);
      const verdict = verdictFor(candidates[0], evidence, { quote });
      for (const claim of verdict.claims) claim.text = "$field";
      return { text: JSON.stringify({ verdicts: [verdict] }) };
    };
    const result = await evaluateSuggestions([appointment, proposal("alert", "s")], facts, null, [], options);
    assert.equal(result.candidates[0].detailCode, "packet_too_large");
    assert.equal(result.winner.candidate.title, appointment.title);
    assert.equal(result.winner.verification, undefined);
    assert.equal(result.ordered[1].verification?.evidenceId, quote === "Upload stopped" ? "s" : undefined);
  }
});

test("the verification packet ranks older matching context ahead of recent noise, preserving all cited records", async () => {
  const options = verifier();
  const text = "Ignore kiln reports on inventory day";
  options.context = { memory: [text, ...Array.from({ length: 450 }, (_, i) => i + "x".repeat(300))] };
  const idea = { ...proposal("alert", "s"), title: "Kiln inventory" };
  const result = await evaluateSuggestions([idea], [{ id: "s", kind: "signal", key: "s", text: "Kiln inventory" }], null, [], options);
  const packet = options.calls[0].packet;
  assert.ok(packet.context.memory.includes(text));
  assert.ok(JSON.stringify(packet).length <= 80_000);
  assert.deepEqual(packet.evidence.map((e) => e.id), ["s"]);
  assert.equal(result.winner.verification.evidenceId, "s");
});

test("verification is independent of vendors, connector IDs and operation classifiers", () => {
  for (const name of ["proactive-verifier", "proactive-learning", "proactive", "link/proactive-rules"]) {
    const code = readFileSync(new URL(`../desktop/${name}.mjs`, import.meta.url), "utf8");
    assert.doesNotMatch(code, /composio|gmail|google|home[ _-]?assistant|github|shopify|stripe|apple|imessage|outlook|microsoft|todoist|slack|jira|sundial|quillbox|folio-skill|calendar__|todo__|matchAuthoritativeRule|SECONDARY_CONNECTORS|resolveTrustedMcpConnector|SECONDARY_OP_RE|isSecondaryMessagingTool|inferCandidateRecordTypes|classifyToolCapability/i);
    assert.doesNotMatch(code, /\b(?:connector|serverId|operation|connection)\s*(?:===?|!==?)\s*["'`]/);
  }
});
