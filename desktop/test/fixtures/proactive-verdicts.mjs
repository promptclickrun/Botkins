// Replay a recorded judgment with the opaque IDs of this particular wake.
export function verdictFor(candidate, evidence, {
  record = [], quote, quotes = {}, unsupported, notify = true,
} = {}) {
  const sources = candidate.refs.map((id) => ({ id, record }));
  const evidenceId = candidate.evidenceId ?? candidate.refs[0] ?? "";
  const result = evidence.find((e) => e.id === evidenceId)?.result ?? "";
  const claims = Object.entries(candidate.fields).map(([field, text]) => ({
    field, text, evidenceId, quote: quotes[field] ?? quote ?? result,
    verdict: unsupported === field ? "unsupported" : !evidenceId ? "suggestion" : field === "next" ? "derived" : "supported",
  }));
  return { id: candidate.id, notify, sources, claims };
}

export function stubVerifier(ws, decide = () => ({})) {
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
