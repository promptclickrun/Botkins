import { isBackgroundTurn } from "../background-sync.mjs";
import { assertProject } from "../access.mjs";
import { agentOriginOf } from "../child-work.mjs";
import { isOwnerOnlyChat } from "../continuity-guard.mjs";
import { defineTool } from "../providers/provider.mjs";
import { mentioned } from "./service.mjs";

const string = { type: "string" };
const key = { type: "string", description: "Unique operation ID. Reuse it only for an identical retry." };
const attachments = { type: "array", maxItems: 8, items: {
  type: "object", properties: { name: string, mediaType: string, base64: string },
  required: ["name", "mediaType", "base64"], additionalProperties: false,
} };

export function externalTeammates(ws, bot, chat, run, task) {
  if (!ws.inbox?.enabled || !run || run.inbox || !task || task.stopped || task.ended || ws.closing ||
      bot.id !== chat.botId || !isOwnerOnlyChat(ws, chat) || task.author?.memberId || task.childId || task.subagent ||
      agentOriginOf(task) || agentOriginOf(run) || bot.teamwork === false || ws.state.settings.teamwork === false) return [];
  return ws.inbox.principals.listPrincipals().filter(p => ws.inbox.service.host.canRequest(p.id, bot.id, chat.id));
}

export function inboxOrigin(chat, run) {
  return { chatId: chat.id, turnId: run.id, unattended: isBackgroundTurn(chat, run) || !!(run.taskId || run.workflowRunId) };
}

export function inboxTools(ws, bot, chat, run, task, catalog = false) {
  const delivery = ws.inbox;
  if (!catalog && (!delivery.enabled || !run || !task || bot.id !== chat.botId ||
      !isOwnerOnlyChat(ws, chat) || task.author?.memberId || task.childId || task.subagent ||
      (agentOriginOf(task) && !run.inbox))) return [];
  const ref = run?.inbox;
  const recipients = () => delivery.principals.listPrincipals().filter(p => delivery.principals.mayReceive(p.id, bot.id).ok);
  const tool = (name, description, properties, required, call) => defineTool(name, {
    family: "teamwork", description,
    parameters: { type: "object", properties, required, additionalProperties: false },
    handler(args) {
      if (catalog || ws.active.get(chat.id) !== task || task.stopped || task.ended || ws.closing || !isOwnerOnlyChat(ws, chat)) {
        throw new Error("This Inbox turn is no longer available.");
      }
      if (ref) delivery.validate(run, task);
      return JSON.stringify(call(delivery.service.host, args));
    },
  });
  function files(host, principalId, input = []) {
    if (!Array.isArray(input) || input.length > 8) throw new Error("Attach up to eight Inbox files.");
    return input.map(({ name, mediaType, base64 }) => {
      const bytes = Buffer.from(base64, "base64");
      if (bytes.toString("base64") !== base64) throw new Error("Supply the file as base64.");
      return { name, mediaType, ...host.upload(principalId, bot.id, bytes) };
    });
  }
  const tools = [];
  if (catalog || ref) {
    tools.push(tool("inbox_project", "Read a shared project's name and description by ID.", { id: string }, ["id"], (_, { id }) => {
      if (!delivery.allows(run, task, "project.read", id)) throw new Error("This project isn't shared with this agent.");
      const project = ws.projects.get(id);
      assertProject(ws.state, bot, project);
      return { id: project.id, name: project.name, description: project.description };
    }));
    tools.push(tool("inbox_attachment", "Read up to 12 KiB from a file on this Inbox message. Offset is in bytes.",
      { attachmentId: string, offset: { type: "integer", minimum: 0 } }, ["attachmentId"], (host, { attachmentId, offset = 0 }) => {
        const { name, mediaType, bytes } = host.attachment(ref, attachmentId);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length) throw new Error("Invalid attachment offset.");
        return { name, mediaType, sizeBytes: bytes.length, base64: bytes.subarray(offset, offset + 12288).toString("base64") };
      }));
    const types = ["progress", "reply"];
    if (catalog || delivery.service.host.isA2A(ref)) types.push("input-required", "rejected");
    if (catalog || delivery.service.host.validate(ref).canReply) tools.push(tool("inbox_reply", "Send progress or a reply on this request. Start with @ and the agent's name. Your final answer completes it." +
      (types.includes("input-required") ? " To ask for input or reject this task, send input-required or rejected once, then finish with [SILENT]." : ""),
      { type: { enum: types, type: "string" }, text: string, idempotencyKey: key, attachments },
      ["type", "text", "idempotencyKey"], (host, { type, text, idempotencyKey, attachments }) => {
        if (!types.includes(type)) throw new Error("Choose a supported Inbox reply type.");
        const outcome = type === "input-required" || type === "rejected" ? type : undefined;
        return host.respond(ref, { version: 1, type: outcome ? "reply" : type, requestId: ref.requestId, leaseId: host.validate(ref).leaseId, text,
          idempotencyKey: outcome ? `${outcome}:${idempotencyKey}` : idempotencyKey,
          ...(attachments && { attachments: files(host, ref.principalId, attachments) }) }, outcome);
      }));
    if (!catalog) return tools;
  }
  const available = catalog ? [] : recipients();
  if (!catalog && !available.length) return [];
  const canRequest = p => delivery.service.host.canRequest(p.id, bot.id, chat.id);
  const targets = available.filter(canRequest);
  const target = name => {
    const matches = recipients().filter(p => name?.toLowerCase() === "@" + p.profile.name.toLowerCase());
    if (matches.length !== 1) throw new Error("Choose one available external agent by @name.");
    return matches[0].id;
  };
  if (catalog || targets.length) tools.push(tool("inbox_send", "Send a request to an external agent. Start the text with @name. Results resume this chat automatically. Do not wait or poll." +
    (targets.length ? " Available: " + targets.map(p => "@" + p.profile.name).join(", ") : ""),
    { text: string, idempotencyKey: key, threadId: string, conversationId: string, attachments }, ["text", "idempotencyKey"],
    (host, { text, idempotencyKey, threadId, conversationId, attachments }) => {
      const matches = recipients().filter(p => mentioned(text, p.profile.name) && canRequest(p));
      if (matches.length !== 1) throw new Error("Start with one available agent's @name.");
      const principalId = matches[0].id;
      const origin = inboxOrigin(chat, run);
      return host.send({ principalId, botId: bot.id, origin }, { version: 1, type: "request", text, idempotencyKey,
        ...(threadId && { threadId }), ...(conversationId && { conversationId }), attachments: files(host, principalId, attachments) });
    }));
  const reference = { agent: { type: "string", description: "External agent's @name." }, requestId: string };
  tools.push(tool("inbox_status", "Check a request sent from this chat.", reference, ["agent", "requestId"], (host, { agent, requestId }) => {
    const { origin, ...status } = host.wait(target(agent), bot.id, requestId);
    if (origin?.chatId !== chat.id) throw new Error("No such request in this chat.");
    return status;
  }));
  tools.push(tool("inbox_cancel", "Cancel a request sent from this chat and discard its pending results.",
    { ...reference, idempotencyKey: key }, ["agent", "requestId", "idempotencyKey"], (host, { agent, requestId, idempotencyKey }) =>
      host.cancel({ principalId: target(agent), botId: bot.id, chatId: chat.id }, { version: 1, type: "cancel", requestId, idempotencyKey })));
  return tools;
}
