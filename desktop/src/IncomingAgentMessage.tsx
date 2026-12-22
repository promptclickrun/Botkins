import A2uiSurface from "./A2uiSurface";
import { HandoffBody } from "./HandoffBody";
import { incomingSurface } from "./shared/messageSurfaces";
import { ChatAttachments } from "./ChatMedia";
import type { ChatFiles } from "./ChatFileLink";
import { readableAgentBody } from "./agentRailModel";
import { handoffHeader } from "./shared/agentCalls";
import type { Bot, Message } from "./types";

export function IncomingAgentMessage({ message, bots, calledBotId, files, id, onToggle }: { message: Message; bots: Bot[]; calledBotId?: string; files?: ChatFiles; id?: string; onToggle?: () => void }) {
  const from = message.from ?? message.handoffFrom;
  if (!from || from.kind === "guest") return null;
  const outside = from.kind === "agent";
  const stamp = message.time ? new Date(message.time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : undefined;
  const { title, label, caption } = handoffHeader(from, calledBotId, bots, stamp, message.steeredRunId);
  const task = !message.steeredRunId && from.via === "task" ? readableAgentBody(message.text, from.via) : undefined;
  const text = task?.title ? task.body : message.text;
  const surface = incomingSurface(id ?? String(message.time), title, label, [task?.title !== text && task?.title, caption].filter(Boolean).join(" · "), text);
  return (
    <article id={id} className={`handoff-card ${outside ? "external-message" : "incoming-call"}`}>
      <A2uiSurface chatId="" readOnly surface={surface} localContent={{ id: "handoffBody", children:
        <HandoffBody text={text} files={files} plain={outside} onToggle={onToggle} /> }} />
      {!!message.attachments?.length && <ChatAttachments list={message.attachments} files={files} />}
    </article>
  );
}
