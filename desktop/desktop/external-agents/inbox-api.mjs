import { z } from "zod";
import { MAX_ATTACHMENT_BYTES } from "../external-inbox/blobs.mjs";
import { batch, commands, id, InboxError, INBOX_VERSION, page, parse, ref } from "../external-inbox/contract.mjs";
import { ExternalAgentError } from "./principals.mjs";

const bot = { botId: ref };
const operations = new Map();
function operation(name, description, input, run) {
  operations.set(name, { description, input, run });
}
operation("bots", "List visible bot IDs and names.", z.strictObject({}), api => api.bots());
operation("read", "Read events in order. Save the returned cursor separately for each bot and thread.", page.extend(bot),
  (api, botId, options) => api.read(botId, options));
operation("available", "List incoming requests available to claim, including expired leases.", batch.extend(bot),
  (api, botId, options) => ({ requests: api.available(botId, options) }));
operation("get", "Get current request status.", z.strictObject({ ...bot, requestId: id }),
  (api, botId, { requestId }) => api.get(botId, requestId));
operation("upload", "Upload base64 bytes. Add name and mediaType to the result before attaching it.",
  z.strictObject({ ...bot, base64: z.string().max(4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3)) }),
  (api, botId, { base64 }) => {
    const bytes = Buffer.from(base64, "base64");
    if (bytes.toString("base64") !== base64) throw new InboxError("INVALID_INPUT", "Use padded base64.");
    return api.upload(botId, bytes);
  });
operation("attachment", "Download an event attachment as base64.", z.strictObject({ ...bot, eventId: id, attachmentId: id }),
  (api, botId, { eventId, attachmentId }) => {
    const { bytes, name, mediaType } = api.attachment(botId, eventId, attachmentId);
    return { name, mediaType, base64: bytes.toString("base64") };
  });

const descriptions = {
  request: "Start work. Omit threadId to create a thread. Only for a decision that needs the owner, add 2 to 6 choices instead of asking the bot to work.", claim: "Pick up an incoming request and get its leaseId.",
  renew: "Extend the current lease.", acknowledge: "Confirm pickup before sending progress or replies.",
  progress: "Report progress without waking the bot.", reply: "Send an intermediate answer and keep working.",
  complete: "Finish work with an optional final answer.", decline: "Decline claimed work before acknowledgement.",
  fail: "End claimed work as failed.", cancel: "Cancel your own open request.",
};
for (const schema of commands.options) {
  for (const type of schema.shape.type.options ?? schema.shape.type.values) {
    operation(type, descriptions[type] + " Reuse the key only for identical retries. Start text with @BotName.",
      schema.omit({ type: true }).extend(bot), (api, botId, fields) => api.mutate(botId, { type, ...fields }));
  }
}

export const tools = Array.from(operations, ([name, { description, input }]) => ({
  name: `inbox_${name}`, description: `Inbox v${INBOX_VERSION}. ${description}`,
  inputSchema: z.toJSONSchema(input, { io: "input" }),
}));

export function invoke(api, name, args) {
  const op = operations.get(name);
  if (!op) throw new InboxError("INVALID_INPUT", "Unknown operation.");
  const { botId, ...fields } = parse(op.input, args);
  return op.run(api, botId, fields);
}

export function registerInbox(register) {
  for (const name of ["bots", "read", "available", "get", "upload", "attachment"]) {
    register("POST", `/v1/inbox/${name}`, ({ api, body }) => invoke(api, name, body));
  }
  register("POST", "/v1/inbox/mutate", ({ api, body }) => {
    const { botId, ...command } = parse(z.looseObject(bot), body);
    return api.mutate(botId, command);
  });
}

export function failure(error) {
  let code;
  if (error instanceof InboxError) code = error.code;
  else if (error instanceof ExternalAgentError) code = error.code === "BAD_REQUEST" ? "INVALID_INPUT" : "FORBIDDEN";
  else if (error?.errcode === 5 || error?.errcode === 6 || error?.code === "EAGAIN") code = "UNAVAILABLE";
  else {
    console.error("External Inbox operation failed:", error?.code ?? "INTERNAL");
    code = "INTERNAL";
  }
  return { error: { code, retryable: code === "CLAIMED" || code === "UNAVAILABLE" } };
}
