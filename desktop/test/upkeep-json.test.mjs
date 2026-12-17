import test from "node:test";
import assert from "node:assert/strict";
import { parseModelJson } from "../desktop/goal-study.mjs";
import { proposalsFrom, evaluateSuggestions } from "../desktop/proactive-learning.mjs";
import { verdictFor } from "./fixtures/proactive-verdicts.mjs";

test("parse the first whole object, not prose, nested fragments, arrays or a later example", () => {
  const value = { studies: [{ title: 'She said "} {". ```json and \\ are literal here.' }], leads: [] };
  const json = JSON.stringify(value);
  for (const label of ["[result]", "[1]", "[2026-12-13]", "See [2] and [3]."]) {
    assert.deepEqual(parseModelJson(`${label} ${json}`), value);
    assert.deepEqual(proposalsFrom(`${label} {"candidates":[]}`).candidates, []);
  }
  for (const prefix of ['["]",', '["a\\\"]",', '[1,', '[[],', '[[1],', '[1] [', '[2026-12-13] ["unclosed: ']) {
    assert.equal(parseModelJson(prefix + json), null, prefix);
  }
  for (const reason of ["length", "max_tokens", "max_output_tokens", "refusal", "content_filter", "aborted", "content-filter", "incomplete", "model_context_window_exceeded", "interrupted"]) {
    assert.equal(parseModelJson(json, reason), null);
  }
  for (const answer of [json, `Summary:\n${json}\nExample: {}`, `\uFEFFBefore\n\`\`\`JSON\n${json}\n\`\`\`\nAfter`]) {
    assert.deepEqual(parseModelJson(answer), value);
  }
  for (const answer of [null, "", "No reply", `[${json}]`, `Here: [${json}]`, `[[],${json}]`, `{"outer":${json}`, `{"outer":${json},}`, json.slice(0, -1)]) {
    assert.equal(parseModelJson(answer), null);
  }
  assert.deepEqual(proposalsFrom('Here are the results: {"candidates":[]} End.').candidates, []);
  assert.throws(() => proposalsFrom('Here: {"candidates":[{"title":"a"}]'), /list of proactive suggestions/);
  for (const reply of ['"notify": false, "prompt": "private"', '{"notify":"false","title":"skip"}',
    '{"candidates":[{"notify":0,"title":"skip"}]}', '{"candidates":["{\\"prompt\\":\\"private\\"}"]}']) {
    assert.throws(() => proposalsFrom(reply), { code: "INVALID_PROACTIVE_PACKET" });
  }
});

test("a declined row cannot hide a malformed suggestion or supply its fallback", async () => {
  const candidates = [{ notify: false, title: "old" }, { notify: true, title: null }];
  const packet = { notify: true, text: "Workshop replied\nFriday", candidates };
  const result = await evaluateSuggestions(proposalsFrom(JSON.stringify(packet)).candidates, []);
  assert.equal(result.winner?.text, "Workshop replied\n\nFriday");
  assert.deepEqual(result.candidates.map(c => c.filter ?? c.status), ["declined", "invalid", "selected"]);
  for (const text of [undefined, '{"prompt":"private"', 'Workshop replied\n"action":"private"']) {
    assert.throws(() => proposalsFrom(JSON.stringify({ ...packet, text })), { code: "INVALID_PROACTIVE_PACKET" });
  }
});

test("mixed packet recovery respects silence and keeps usable candidates in order", () => {
  const declined = { notify: false, title: "old" };
  const parse = candidates => proposalsFrom(JSON.stringify({ notify: true, text: "fallback", candidates })).candidates;
  for (const list of [[declined, "[SILENT]"], [declined, null, "first", "second"]]) {
    assert.deepEqual(parse(list), list);
  }
  assert.throws(() => proposalsFrom('{"candidates":["[SILENT]",null]}'), { code: "INVALID_PROACTIVE_PACKET" });
});

test("a mixed packet cannot shed foreign source IDs when falling back to top-level text", async () => {
  const other = "signal-" + "a".repeat(20);
  for (const ref of [{ refs: [other] }, { verification: { evidenceId: other } }]) {
    const packet = { notify: true, text: "Private reply", candidates: [{ notify: false }, { notify: true, ...ref }] };
    const result = await evaluateSuggestions(proposalsFrom(JSON.stringify(packet)).candidates, []);
    assert.equal(result.winner, null);
    assert.equal(result.candidates.at(-1).filter, "permissions");
  }
});

test("an oversized or malformed suggestion retains bounded display text and deduplicates on replay", async () => {
  for (const packet of [
    { notify: true, text: "Workshop replied\n" + "z".repeat(9000) },
    { candidates: [{ title: "Workshop replied", body: "z".repeat(9000), refs: 9, method: {}, steps: [null] }] },
    { candidates: { title: "Workshop replied", why: "z".repeat(9000) } },
  ]) {
    const { candidates } = proposalsFrom(JSON.stringify(packet));
    const { winner } = await evaluateSuggestions(candidates, []);
    assert.equal(winner.text, "Workshop replied\n\n" + "z".repeat(600));
    assert.equal(winner.verification, undefined);
    assert.equal((await evaluateSuggestions(candidates, [], null, [winner.example])).winner, null);
  }
});

test("two quotes for the same title still need exact evidence and complete coverage", async () => {
  const fact = { kind: "signal", id: "s1", key: "job", text: "Evergreen export: failed", occurredAt: "2026-12-13T12:00:00Z" };
  const idea = { method: "alert", refs: [fact.id], title: "Evergreen export failed", why: fact.text, next: "Check the run." };
  for (const mode of ["valid", "invented", "missing", "partial", "unsupported", "wrong-time", "only-time"]) {
    const upkeep = {
      enabledFor: () => true, resolveModel: () => ({}),
      runPassModel: async (_ctx, { prompt }) => {
        const { candidates, evidence } = JSON.parse(prompt);
        assert.equal(evidence[0].occurredAt, fact.occurredAt);
        const v = verdictFor(candidates[0], evidence);
        v.claims[0].quote = "Evergreen export";
        v.claims[1].quote = mode === "only-time" ? fact.occurredAt : ["failed", mode === "wrong-time" ? "2026-12-13T13:00:00Z" : fact.occurredAt];
        if (mode === "partial") v.claims[0].text = "Evergreen export";
        v.claims.splice(1, 0, { ...v.claims[0], quote: mode === "invented" ? "complete" : "failed",
          verdict: mode === "unsupported" ? "unsupported" : "supported" });
        if (mode === "missing") v.claims.pop();
        return { text: JSON.stringify({ verdicts: [v] }) };
      },
    };
    const result = await evaluateSuggestions([idea], [fact], null, [], { upkeep, now: Date.now() });
    assert.equal(result.candidates[0].status, "selected", mode);
    assert.equal(result.winner?.verification?.evidenceId, mode === "valid" ? fact.id : undefined, mode);
  }
});

test("a second literal citation of a complete title's suffix cannot replace a missing or false claim", async () => {
  const fact = { kind: "signal", id: "s", key: "job", text: "Evergreen data export: Export failed. Manual retry required before the dispatch window closes in 30 minutes." };
  const idea = { method: "alert", refs: ["s"], title: "Evergreen data export failed",
    why: "The run reports that the export failed and needs a manual retry before the dispatch window closes in 30 minutes.", next: "Retry the export." };
  for (const mode of ["duplicate suffix", "wrong quote", "wrong text", "other source", "missing", "unsupported", "changed verdict", "extra word"]) {
    const upkeep = {
      enabledFor: () => true, resolveModel: () => ({}),
      runPassModel: async (_ctx, { prompt }) => {
        const { candidates, evidence } = JSON.parse(prompt);
        const verdict = verdictFor(candidates[0], evidence);
        const claim = (field, text, quote) => ({ field, text, verdict: "supported", evidenceId: "s", quote });
        verdict.claims = [
          claim("title", idea.title, "Evergreen data export"),
          claim("title", " failed", "Export failed."),
          claim("why", "The run reports that the export failed", "Export failed."),
          claim("why", " and needs a manual retry", "Manual retry required"),
          claim("why", " before the dispatch window closes in 30 minutes.", "before the dispatch window closes in 30 minutes."),
          claim("next", idea.next, ["Export failed.", "Manual retry required"]),
        ];
        const duplicate = verdict.claims[1];
        if (mode === "wrong quote") duplicate.quote = "Manual retry required";
        if (mode === "wrong text") duplicate.text = " completed";
        if (mode === "other source") duplicate.evidenceId = "other";
        if (mode === "missing") verdict.claims.pop();
        if (mode === "unsupported") duplicate.verdict = "unsupported";
        if (mode === "changed verdict") duplicate.verdict = "derived";
        if (mode === "extra word") duplicate.text = " not failed";
        return { text: JSON.stringify({ verdicts: [verdict] }) };
      },
    };
    const result = await evaluateSuggestions([idea], [fact], null, [], { upkeep, now: Date.now() });
    assert.equal(result.candidates[0].status, "selected", mode);
    assert.equal(result.winner?.verification?.evidenceId, mode === "duplicate suffix" ? fact.id : undefined, mode);
  }
});

test("deadline judgments apply to both delivery surfaces without a one-minute cutoff", async () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  const deadlineAt = now + 2 * 3600000;
  const idea = { method: "alert", refs: ["s"], title: "Release check failed", why: "Review needed.", next: "Inspect the step.", deadlineAt };
  for (const [mode, elapsed] of [["fresh", 1000], ["chat", 1000], ["stale", 60000], ["future", -1000], ["unsupported", 0], ["derived", 0], ["conflict", 0], ["partial", 0]]) {
    const fact = { kind: "signal", id: "s", key: "job", text: "Release check failed.", occurredAt: new Date(now - elapsed).toISOString() };
    if (mode === "conflict") fact.text += " Review by 2026-12-13T12:30:00Z.";
    const upkeep = {
      enabledFor: () => true, resolveModel: () => ({}),
      runPassModel: async (_ctx, { prompt }) => {
        const { candidates, evidence } = JSON.parse(prompt);
        const verdict = verdictFor(candidates[0], evidence);
        const deadline = verdict.claims.find((c) => c.field === "deadline");
        if (mode === "derived" || mode === "unsupported") deadline.verdict = mode;
        if (mode === "partial") deadline.quote = "Release";
        return { text: "Here is the result:\n```json\n" + JSON.stringify({ verdicts: [verdict] }) + "\n```" };
      },
    };
    const result = await evaluateSuggestions([idea], [fact], null, [], { upkeep, now, destination: mode === "chat" ? "chat" : "feed" });
    assert.equal(result.winner.deadlineAt, deadlineAt);
    if (mode === "unsupported") assert.equal(result.candidates[0].detailCode, "unsupported_claim", mode);
  }
});

test("the audit flags an old run's relative retry window without claiming to verify a new deadline", async () => {
  const occurredAt = "2026-12-13T15:00:00.000Z";
  const now = Date.parse(occurredAt) + 4 * 3600000;
  const deadlineAt = new Date(now + 30 * 60000).toISOString();
  const idea = { method: "alert", refs: ["s"], title: "Export failed", why: "The retry window is open.", next: "Retry now.", deadlineAt };
  const fact = { kind: "signal", id: "s", key: "job", text: "Export failed. Retry window closes in 30 minutes.", occurredAt };
  const upkeep = {
    enabledFor: () => true, resolveModel: () => ({}),
    runPassModel: async (_ctx, { prompt }) => {
      const data = JSON.parse(prompt);
      assert.equal(data.evidence[0].ageMinutes, 240);
      assert.equal(data.evidence[0].at, undefined);
      const stamp = data.evidence[0].result.split("until ")[1];
      const unsupported = !stamp || !/(Z|[+-]\d\d:\d\d)$/.test(stamp) || Date.parse(stamp) !== Date.parse(deadlineAt);
      return { text: JSON.stringify({ verdicts: [verdictFor(data.candidates[0], data.evidence, { unsupported: unsupported ? "deadline" : null, quotes: { deadline: stamp } })] }) };
    },
  };
  const expired = await evaluateSuggestions([idea], [fact], null, [], { upkeep, now });
  assert.equal(expired.candidates[0].detailCode, "unsupported_claim");
  assert.equal(expired.winner.verification, undefined);
  for (const literal of [deadlineAt, "2026-12-13T19:30:00Z", "2026-12-13T13:30:00-06:00", "2026-12-13T19:30:00", "2026-12-13T19:31:00Z"]) {
    const explicit = { ...fact, text: `Export failed. Retry until ${literal}` };
    const result = await evaluateSuggestions([idea], [explicit], null, [], { upkeep, now });
    const supported = [deadlineAt, "2026-12-13T19:30:00Z", "2026-12-13T13:30:00-06:00"].includes(literal);
    assert.equal(result.winner.deadlineAt, Date.parse(deadlineAt));
    assert.equal(!!result.winner.verification, supported, literal);
  }
});

test("large replies never salvage the first complete verdict in a cut-off batch", async () => {
  const evidence = Array.from({ length: 4 }, (_, i) => ({ kind: "signal", id: `s${i}`, key: `k${i}`, text: `Job ${i}: ` + "{job} ".repeat(84) }));
  const ideas = evidence.map(({ id, text }, i) => ({ method: "alert", refs: [id], title: `Job ${i}`, why: text, next: "Review the job.",
    rationale: "Job status.", offer: { label: "Review", prompt: "Review the job." } }));
  for (const mode of ["cut", "stopped", "wrong-count", "duplicate", "complete"]) {
    const upkeep = {
      enabledFor: () => true, resolveModel: () => ({}),
      runPassModel: async (_ctx, { prompt, maxOutputTokens }) => {
        const data = JSON.parse(prompt);
        const verdicts = data.candidates.map((c) => verdictFor(c, data.evidence));
        if (mode === "wrong-count") verdicts.pop();
        if (mode === "duplicate") verdicts[2] = verdicts[1];
        const json = JSON.stringify({ verdicts });
        assert.ok(json.length > 12000 && maxOutputTokens === 16384);
        return { text: mode === "cut" ? json.slice(0, -3) : json, stopReason: mode === "stopped" ? "length" : "stop" };
      },
    };
    const result = await evaluateSuggestions(ideas, evidence, null, [], { upkeep, now: Date.now() });
    assert.equal(result.winner.candidate.title, "Job 0");
    if (mode !== "complete") {
      assert.ok(result.candidates.every((c) => c.replyLength > 12000 && c.auditDropped), mode);
      assert.ok(result.ordered.every(c => !c.verification));
    }
  }
});

test("wrapped audit responses cannot reorder candidates or veto the agent's choice", async () => {
  const evidence = ["Printer queued", "Build failed", "Build finished", "Report overdue"].map((text, i) => ({
    kind: "signal", id: `s${i}`, key: `k${i}`, text,
  }));
  const ideas = evidence.map(({ id, text }) => ({ method: "alert", refs: [id], title: text, why: text, next: "Check the run." }));
  let calls = 0;
  const upkeep = {
    enabledFor: () => true, resolveModel: () => ({}),
    runPassModel: async (_ctx, { prompt, maxOutputTokens, outputSchema }) => {
      calls++;
      assert.ok(maxOutputTokens > 4000);
      assert.equal(outputSchema.properties.verdicts.type, "array");
      const data = JSON.parse(prompt);
      const verdicts = data.candidates.map((candidate, i) => verdictFor(candidate, data.evidence,
        { notify: i !== 2, unsupported: i === 3 ? "why" : null }));
      return { text: '[1] Results:\n```json\n' + JSON.stringify({ verdicts: verdicts.reverse() }) + '\n```\nEnd.' };
    },
  };
  const result = await evaluateSuggestions(ideas, evidence, null, [], { upkeep, now: Date.now() });
  assert.equal(calls, 1);
  assert.equal(result.winner?.candidate.title, "Printer queued");
  assert.deepEqual(result.candidates.map((c) => c.status), ["selected", "outranked", "outranked", "outranked"]);
  assert.equal(result.candidates[3].detailCode, "unsupported_claim");
});
