import { isSilent } from "./link/silent-reply.mjs";
import { answersReceipt } from "./ask.mjs";

const RAW_TEXT = new WeakMap();

export function rawSegmentText(message) {
  return RAW_TEXT.get(message) ?? message.text;
}

export function setRawSegmentText(message, text) {
  if (message && !RAW_TEXT.has(message) && typeof text === "string") RAW_TEXT.set(message, text);
}

// Each boundary consumes the live tail exactly once. Keep source message IDs separate
// from chat indexes: a steer or an answer can split one provider message into two.
export function commitInterim(chat, run, task) {
  const text = task.stream?.trim();
  if (!run || run.noOutput || !text) return;
  if (!isSilent(text)) {
    const message = { role: "assistant", text, interim: true, runId: run.id,
      time: task.streamTime ?? Date.now(), ...(task.speaker && { botId: task.speaker }) };
    RAW_TEXT.set(message, text);
    chat.messages.push(message);
  }
  task.stream = "";
  delete task.streamTime;
  if (run.recovery) delete run.recovery.draft;
}

export function committedInterims(chat, run, task) {
  if (!chat?.messages || !run) return [];
  const from = task?.replyFrom ?? 0;
  return chat.messages.filter((m, i) => i >= from && !m.voiceId && m.interim && m.runId === run.id && m.botId === task?.speaker);
}

export function hasCommittedInterim(chat, run, task) {
  return committedInterims(chat, run, task).length > 0;
}

// Tools that only show or decorate what the bot said. Text written before them is the reply, not an update.
const PRESENTATION_TOOL = /(?:^|__|\.)(?:render_ui|render_card|side_pane_show|react|emote)$/;

// The last committed updates that were followed by presentation tools only become replies.
function promotePresentationTail(chat, run, segments) {
  const steps = (run.steps ?? []).filter(step => typeof step.started === "number");
  for (let n = segments.length - 1; n >= 0; n--) {
    const segment = segments[n];
    const after = steps.filter(step => step.started >= (segment.time ?? 0));
    if (!after.length || !after.every(step => PRESENTATION_TOOL.test(step.name ?? ""))) return;
    // An answer, a person's message or another bot's line after it means the turn went on past it.
    const later = chat.messages.slice(chat.messages.indexOf(segment) + 1);
    if (!later.every(m => m.role === "assistant" && m.runId === run.id && m.botId === segment.botId && !m.answer)) return;
    delete segment.interim;
  }
}

export function finishReply(chat, run, task, final) {
  if (run.noOutput) return;
  const segments = committedInterims(chat, run, task);
  finishReplyText(chat, run, task, final, segments);
  promotePresentationTail(chat, run, segments.filter(m => m.interim));
}

function finishReplyText(chat, run, task, final, segments) {
  // A continuation of the turn (desktop/keep-moving.mjs) is its own reply: it is not made of the text before it.
  const last = segments.at(-1);
  let text = final?.trim() || "";
  if (isSilent(text)) text = "";
  if (last) {
    const live = task.stream?.trim() || "";
    const liveText = isSilent(live) ? "" : live;
    const prefixes = [...new Set([segments.map(rawSegmentText).join("\n\n"), segments.map(m => m.text).join("\n\n")])];
    const lastTexts = new Set([rawSegmentText(last), last.text]);
    const matchedPrefix = prefixes.find(prefix => text.startsWith(prefix) && text.length > prefix.length);
    if (liveText) text = liveText;
    else if (matchedPrefix) text = text.slice(matchedPrefix.length).trim();
    else if (!text || lastTexts.has(text) || prefixes.includes(text)) {
      delete last.interim;
      task.stream = "";
      return;
    }
  }
  if (text && !isSilent(text)) chat.messages.push({ role:"assistant", text, runId:run.id, time:task.streamTime ?? Date.now(),
    ...(task.speaker && {botId:task.speaker}) });
  task.stream = "";
}

// Some providers emit only a completed message (and some emit it after every delta).
export function wholeMessage(task, data) {
  if (!data?.content || data.messageId == null) return;
  if (task.sourceMessageId === data.messageId) {
    const previous = task.sourceText ?? "";
    if (data.content.startsWith(previous)) {
      const missing = data.content.slice(previous.length);
      if (missing.trim()) task.streamTime ??= Date.now();
      task.stream += missing;
    }
    task.sourceText = data.content;
    return;
  }
  task.sourceMessageId = data.messageId;
  task.sourceText = data.content;
  task.streamMessage = data.messageId;
  task.streamTime ??= Date.now();
  task.stream = task.stream ? task.stream + "\n\n" + data.content : data.content;
}

export function answerReceipt(view, answer) {
  if (answer.action === "cancel") return "Dismissed";
  if (view.kind === "secure") {
    const labels = view.fields.filter(f => Object.hasOwn(answer.content, f.key)).map(f => f.label);
    return view.title + " · " + (labels.length ? "Provided " + labels.join(", ") : "No fields supplied");
  }
  if (view.dispatch)
    return ({ approve: "Allow this time", today: "Allow for today", remember: "Always allow", deny: "Deny", deny_always: "Always deny" })[answer.action];
  if (view.otpGrant) return ({ approve: view.otpSubmit ? "Fill and submit code" : "Fill code", deny: "Deny" })[answer.action] ?? "Denied";
  if (view.recipientGrant) {
    const who = view.recipientLabel || view.recipient || "this recipient";
    return ({ approve: "Allow once", remember: "Always allow for " + who, deny: "Deny" })[answer.action] ?? "Denied";
  }
  if (view.artifactGrant) return ({ approve: "Allow for this chat", remember: "Always allow", deny: "Deny" })[answer.action];
  if (view.kind === "permission") return ({ approve:"Allow once", remember:"Allow for this chat", deny:"Deny" })[answer.action];
  if (view.kind === "question" && view.questions?.length && answer.answers) return answersReceipt(view, answer.answers);
  if (view.kind === "question" && view.freeform === false && view.choices?.includes(answer.value)) return answer.value;
  return "Answered";
}
