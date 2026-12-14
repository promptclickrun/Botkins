// Replay a recorded judgment with the opaque IDs of this particular wake.
export function verdictFor(candidate, evidence, {
  domain = "other", role, record = [], quote, quotes = {}, unsupported, priority = 78, notify = true,
} = {}) {
  const sources = candidate.refs.map((id) => {
    const fact = evidence.find((e) => e.id === id);
    return { id, role: role ?? (fact.kind === "signal" || fact.kind === "live" ? "primary" : "neither"), record };
  });
  const evidenceId = candidate.evidenceId ?? candidate.refs[0];
  const result = evidence.find((e) => e.id === evidenceId).result;
  const claims = Object.entries(candidate.fields).map(([field, text]) => ({
    field, text, evidenceId, quote: quotes[field] ?? quote ?? result,
    verdict: unsupported === field ? "unsupported" : field === "next" ? "derived" : "supported",
  }));
  return { id: candidate.id, domain, notify, priority, sources, claims };
}

export function stubVerifier(ws, decide = (candidate) => ({ notify: candidate.recipe !== "retired" })) {
  const calls = [];
  ws.state.settings.upkeepModel = { provider: "copilot", model: "little-owl" };
  ws.upkeep.runPassModel = async (ctx, { prompt, instructions }) => {
    const packet = JSON.parse(prompt);
    calls.push({ ctx, instructions, packet });
    const verdicts = packet.candidates.map((candidate, i) => verdictFor(candidate, packet.evidence, decide(candidate, i, packet)));
    return { text: JSON.stringify({ verdicts }) };
  };
  return calls;
}
