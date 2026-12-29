// A counterfactual only. This never feeds the provider, edits the visible
// answer or grades correctness. Require a unique copy of every requested
// record in the model's order, including punctuation. Never invent a value.
export function quote(instruction, observed, answer) {
  const request =
    /\b(?:records|fields|lines) (?:named|labelled|labeled) ([\w-]+(?:, [\w-]+)*,? and [\w-]+), one per line, in that order\. Include their labels\. No other text\.$/.exec(
      instruction,
    );
  if (!request || answer.length > 16000 || observed.length > 256000) return null;
  const keys = request[1].split(/,? and |, /);
  const lines = answer.split(/\r?\n/);
  if (lines.length !== keys.length || keys.length > 12 || new Set(keys).size !== keys.length) return null;
  if (/\[Output truncated|\[excerpt\]|"truncated":true/.test(observed)) return null;
  const found = new Map();
  for (const line of observed.split(/\r?\n/)) {
    // Only Botkins' native numbered read and grep output in this probe.
    const row = /^(?:\d+: |[^\s:]+:\d+:)([\w-]+)=([\w.-]+)$/.exec(line);
    if (!row || !keys.includes(row[1])) continue;
    if (found.has(row[1])) return null;
    found.set(row[1], row[1] + "=" + row[2]);
  }
  if (found.size !== keys.length) return null;
  const records = keys.map((key) => found.get(key));
  const numbered = lines.every((line, i) => line.startsWith(i + 1 + ": "));
  for (let i = 0; i < lines.length; i++) {
    const body = numbered ? lines[i].slice(String(i + 1).length + 2) : lines[i];
    if (body !== records[i] && body !== records[i] + "  ") return null;
  }
  const copy = records.join("\n");
  return copy === answer ? null : copy;
}
