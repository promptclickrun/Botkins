// Build a fresh system field from Botkins' own text. No other fields from an SDK's
// system messages (names, metadata, extra parts or instructions) belong to the bot.
const isSystem = (item) => item?.role === "system" || item?.role === "developer";

/** The leading prompt identifies a compaction request. Never search user or tool data. */
export function leadingSystemText(body, api) {
  const content = api === "messages" ? body.system :
    api === "responses" && typeof body.instructions === "string" ? body.instructions :
    (api === "responses" ? body.input : body.messages)?.find?.(isSystem)?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) && typeof content[0]?.text === "string" ? content[0].text : "";
}

// OpenCode 2.3.2 represents a date change as a synthetic user frame on the two
// protocols without developer updates. Never search or replace inside a real message.
function engineDateFrame(item, next) {
  if (item?.role !== "user" || next?.role !== "user") return false;
  const content = item.content;
  const text = Array.isArray(content) && content.length === 1 && content[0]?.type === "text" ? content[0].text : content;
  return typeof text === "string" && /^<system-update>\nToday's date is now: [A-Z][a-z]{2} [A-Z][a-z]{2} \d{2} \d{4}\n<\/system-update>$/.test(text);
}

/** Replace system content at the final model boundary, preserving the protocol and cache settings. */
export function setRequestPrompt(body, api, prompt, { removeDateFrames = false } = {}) {
  const responses = api === "responses";
  const items = responses ? body.input : body.messages;
  const history = Array.isArray(items)
    ? items.filter((item, i) => !isSystem(item) && !(removeDateFrames && !responses && engineDateFrame(item, items[i + 1])))
    : items;
  const instructions = typeof body.instructions === "string";
  const system = body.system;
  delete body.system;
  delete body.instructions;
  if (responses) {
    delete body.messages;
    delete body.prompt; // A Responses prompt template could supply another set of instructions.
    if (instructions || !Array.isArray(history)) {
      body.instructions = prompt;
      if (history !== undefined) body.input = history;
    } else {
      const role = items.find(isSystem)?.role === "system" ? "system" : "developer";
      body.input = [{ type: "message", role, content: prompt }, ...history];
    }
    return;
  }
  delete body.input;
  if (api === "messages") {
    // Collapse just the SDK's own marks. A request may already use all four
    // Anthropic breakpoints on its tools and history.
    const marks = Array.isArray(system) ? system.filter(part => part?.cache_control?.type === "ephemeral") : [];
    const long = marks.some(part => part.cache_control.ttl === "1h");
    const part = { type: "text", text: prompt };
    if (marks.length) part.cache_control = { type: "ephemeral", ...(long && { ttl: "1h" }) };
    body.system = typeof system === "string" ? prompt : [part];
    if (history !== undefined) body.messages = history;
  } else {
    body.messages = [{ role: "system", content: prompt }, ...history];
  }
}

/** A session can request one structured answer. Select by protocol, never by model name. */
export function setOutputSchema(body, api, schema) {
  if (!schema) return;
  const format = { name: "answer", schema, strict: true };
  if (api === "messages") body.output_config = { ...body.output_config, format: { type: "json_schema", schema } };
  if (api === "responses") body.text = { ...body.text, format: { type: "json_schema", ...format } };
  if (api === "chat") body.response_format = { type: "json_schema", json_schema: format };
}

/** The final request hook shared by the Botkins legacy harness and the standalone Pi extension. */
export function restorePiPrompt({ payload }, ctx, prompt, outputSchema) {
  if (!prompt || !payload || typeof payload !== "object") return;
  const format = ctx?.model?.api;
  const api = format === "openai-completions" ? "chat" : format === "openai-responses" ? "responses" :
    format === "anthropic-messages" ? "messages" : "input" in payload ? "responses" : "system" in payload ? "messages" : "chat";
  if (api === "responses" ? !("input" in payload) : !Array.isArray(payload.messages)) return;
  setRequestPrompt(payload, api, prompt);
  setOutputSchema(payload, api, outputSchema);
  return payload;
}
