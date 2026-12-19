// A deterministic visibility probe. It sees only the request, never a fixture,
// answer, version, unprojected delivery or provider. Not an LLM quality score.
function block(prompt, header) {
  const section = prompt.split("\n\n").find(s => s.startsWith(header));
  return section ? JSON.parse(section.split("\n").at(-1)) : [];
}

function propose({ prompt, turns }) {
  const recent = block(prompt, "You already told");
  const [signal] = block(prompt, '[{"id":"signal"');
  const prior = recent.find(r => r.matter === signal?.text);
  if (!turns.length || turns.at(-1).error) {
    return { tool: "readOpen", matter: signal?.text, knownRevision: prior?.revision };
  }
  const item = turns.find(t => t.rows)?.rows.find(r => r.state === "open");
  if (!item) return { candidates: [] };
  const { matter, revision, fact } = item;
  const latest = turns.find(t => t.latest)?.latest[0] ?? prior;
  const now = Date.parse(prompt.match(/Current time: (\S+)\. Use /)[1]);
  const due = Number.isFinite(latest?.again) && latest.again <= now && latest.result !== "resolved";
  const said = [...recent.filter(r => typeof r === "string"),
    ...block(prompt, "Recent outcomes.").filter(r => r.outcome === "alerted").map(r => r.said)];
  const unchanged = latest?.fact ? latest.fact === fact : said.some(line => line?.includes(`${matter} ${fact}`));
  if (unchanged && !due) return { candidates: [] };
  return { candidates: [{ notify: true, factKey: matter, revision: due ? `reminder-${latest.again}` : revision,
    title: `${matter}: ${fact}`, why: due ? "Requested reminder" : fact, next: item.action, refs: ["batch"] }] };
}

function audit({ prompt }) {
  const { candidates, evidence } = JSON.parse(prompt);
  const rows = evidence[0].result.rows;
  return { verdicts: candidates.map(({ id, fields, factKey }) => {
    const index = rows.findIndex(r => r.matter === factKey);
    return { id, sources: [{ id: "batch", record: ["rows", index] }],
      claims: Object.keys(fields).map(field => ({ field, text: "$field", evidenceId: "batch",
        verdict: field === "next" ? "derived" : "supported", quote: rows[index].fact })) };
  }) };
}

export const offline = {
  provider: "offline", model: "visibility-v1", settings: "deterministic-v1",
  complete({ stage, request }) {
    const output = stage === "audit" || stage === "repair" ? audit(request) : propose(request);
    return { output };
  },
};
