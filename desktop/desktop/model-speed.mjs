// GPT-6.3 Astra retired both Pro reasoning and Ultrafast, even on plans that still list the tier.
export const isAstra63 = (id) => typeof id === "string" && /^(?:openai\/)?gpt-6\.3-astra(?:-\d{4}-\d{2}-\d{2})?$/.test(id);

/** An explicit service-tier rejection before a request starts is safe to retry at standard speed. */
export const tierRejected = (message) =>
  /service[ _-]?tier|priority tier|ultra[ -]?fast mode/i.test(message) &&
  /invalid|unsupported|not supported|unavailable|not available|not allowed|not eligible|not enabled|unknown|not permitted|not included|unrecognized/i.test(message);
