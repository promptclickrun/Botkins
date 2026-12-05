// A provider's safety or content filter ended a model's reply. Every harness reports it in its own
// words, so they are all recognized here: the workspace retries such a turn once on another model
// (desktop/workspace.mjs retryFiltered), and the Pi and Botkins harnesses fail a turn that a filter
// cut off partway through instead of handing back the cut-off text as a finished reply.

/** The error code a harness gives a turn that a content filter ended. */
export const CONTENT_FILTER = "BOTKINS_CONTENT_FILTER";

const WORDS = new RegExp(
  [
    // OpenAI-style finish_reason (pi-ai openai-completions: Pi, OMP, the Botkins harness; OpenCode).
    String.raw`finish_reason:?\s*content[-_]filter`,
    String.raw`\bcontent[-_]filter(?:ed)?\b`,
    // The Copilot runtime: "The model returned no content because the response was blocked by content filtering."
    String.raw`blocked by (?:the )?content filter(?:ing|s)?\b`,
    String.raw`\bcontent filter(?:ed|ing)?\b`,
    String.raw`contentFilterTriggered`,
    // Azure OpenAI behind Copilot or a key.
    String.raw`content management policy`,
    // pi-ai anthropic-messages refusal and "sensitive" stops, google SAFETY-type stops, bedrock guardrails.
    String.raw`Provider stopped with: (?:sensitive|SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|RECITATION|IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|guardrail_intervened|content_filtered)\b`,
    String.raw`model refused to complete the request`,
    String.raw`Response incomplete: content_filter`,
    // An ACP agent's refusal (desktop/providers/acp/index.mjs).
    String.raw`declined to answer this\.?$`,
  ].join("|"),
  "i",
);

const FIELD = /^(?:content[-_]?filter(?:ed|_triggered)?|refusal|sensitive|safety)$/i;

/**
 * True when `error` (an Error, a provider's error data or a plain message) says a content filter
 * ended the reply. Looks at the message and at the fields the Copilot SDK's session.error carries
 * (errorType, errorCode, providerErrorCode, providerErrorType), which have no finish reason.
 */
export function isContentFilterError(error) {
  if (!error) return false;
  if (typeof error === "string") return WORDS.test(error);
  if (error.code === CONTENT_FILTER) return true;
  const data = error.data ?? {};
  for (const value of [data.finishReason, data.finish_reason, error.finishReason, data.errorType, data.errorCode, data.providerErrorCode, data.providerErrorType])
    if (typeof value === "string" && FIELD.test(value)) return true;
  if (data.contentFilterTriggered === true) return true;
  return [error.message, data.message].some((text) => typeof text === "string" && WORDS.test(text));
}

/** An error for a turn that a content filter ended, with the provider's words. */
export function contentFilterError(message) {
  return Object.assign(new Error(message || "The model's provider blocked this reply with its content filter."), { code: CONTENT_FILTER });
}
