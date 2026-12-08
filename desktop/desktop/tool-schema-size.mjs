// How much of a model request is tool schemas the model gets in full ("prompt-size-v1"). Measured
// once per turn, on the first model request that really goes out: by the Botkins harness host from
// the assembled provider payload (providers/botkins/capabilities/timing.capability.mjs), and on the
// Claude gateway from the body it sends after marking tools `defer_loading` (harness/claude-defer.mjs).
// No imports: the harness host process loads it too.

/** Characters per token for the estimate: a JSON schema runs about four characters a token. */
export const SCHEMA_CHARS_PER_TOKEN = 4;

/**
 * The tool schemas a request's `tools` carry in full: every entry but those marked
 * `defer_loading: true` (the model sees only their names until tool_search loads them). Works on
 * any provider's tool shape (Anthropic, OpenAI chat or responses, Google). Returns
 * { tools, chars, tokens } with `tokens` an estimate, or null when the request has no tool list.
 */
export function requestToolSchema(tools) {
  if (!Array.isArray(tools)) return null;
  let count = 0;
  let chars = 0;
  for (const tool of tools) {
    if (!tool || typeof tool !== "object" || tool.defer_loading === true) continue;
    count++;
    chars += JSON.stringify(tool).length;
  }
  return { tools: count, chars, tokens: Math.round(chars / SCHEMA_CHARS_PER_TOKEN) };
}

/** The tools list of a provider payload: `tools`, or Google's `config.tools` / function declarations. */
export function payloadTools(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (Array.isArray(payload.tools)) {
    // Google nests declarations: [{ functionDeclarations: [...] }].
    const nested = payload.tools.flatMap((t) => (Array.isArray(t?.functionDeclarations) ? t.functionDeclarations : []));
    return nested.length ? nested : payload.tools;
  }
  const config = payload.config ?? payload.generationConfig;
  if (Array.isArray(config?.tools)) return payloadTools({ tools: config.tools });
  return null;
}

/** A measure as the workspace keeps it on a run, or null when it isn't one. */
export function toolSchemaField(value) {
  if (!value || typeof value !== "object") return null;
  const { tools, chars, tokens } = value;
  if (![tools, chars, tokens].every((n) => Number.isInteger(n) && n >= 0)) return null;
  return { tools, chars, tokens };
}
