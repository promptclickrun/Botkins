// Read one object from a model reply, not from source records or files. Fences and
// commentary can surround it. Never salvage a nested object from a cut-off batch.
export function parseModelJson(text, stopReason) {
  if (typeof text !== "string" || incomplete.has(safeStopReason(stopReason))) return null;
  const start = text.indexOf("{");
  if (start < 0) return null;
  // A closed label such as [1] can precede the answer. Do not unwrap an
  // array, even if an earlier element contains a quoted closing bracket.
  let brackets = 0;
  let quoted = false;
  for (let i = 0; i < start; i++) {
    const ch = text[i];
    if (quoted && ch === "\\") i++;
    else if (brackets && ch === '"') quoted = !quoted;
    else if (!quoted && ch === "[") brackets++;
    else if (!quoted && ch === "]" && brackets) brackets--;
  }
  if (brackets) return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quoted && ch === "\\") i++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "{") depth++;
    else if (!quoted && ch === "}" && --depth === 0) {
      try { return JSON.parse(text.slice(start, i + 1)); }
      catch { return null; }
    }
  }
  return null;
}

// Never log raw provider strings, exception messages or a preview of the reply.
const incomplete = new Set(["length", "max_tokens", "max_output_tokens", "model_context_window_exceeded", "incomplete",
  "content_filter", "refusal", "error", "aborted", "cancelled", "interrupted"]);
const reasons = new Set(["stop", "end_turn", "stop_sequence", "tool_calls", "tool_use", ...incomplete]);

export function safeStopReason(reason) {
  if (reason === "content-filter") return "content_filter";
  return reasons.has(reason) ? reason : "unknown";
}
