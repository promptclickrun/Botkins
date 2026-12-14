// Outside agents get their own inset. Bot-to-bot calls keep their divider.
import { ChatDivider } from "./TurnRoute";
import { RichText } from "./RichText";
import type { ChatFiles } from "./ChatFileLink";
import { readableAgentBody } from "./agentRailModel";
import { externalAgentIdentity, incomingCallLine } from "./shared/agentCalls";
import type { Bot, Message } from "./types";

export function IncomingAgentMessage({ message, bots, calledBotId, files, id }: { message: Message; bots: Bot[]; calledBotId?: string; files?: ChatFiles; id?: string }) {
  if (!message.from) return null;
  const { title, body } = message.steeredRunId ? { body: message.text } : readableAgentBody(message.text, message.from.via);
  if (message.from.kind === "agent") {
    const { name, detail } = externalAgentIdentity(message.from);
    return (
      <article id={id} className="external-message">
        <div className="external-sender">
          <span><b>{name}</b>{detail && <small> {detail}</small>}</span>
          <span className="external-badge">External</span>
        </div>
        <RichText text={body} files={files} />
      </article>
    );
  }
  return (
    <div id={id} className="incoming-call">
      <ChatDivider text={incomingCallLine(message.from, calledBotId, bots, message.steeredRunId)} />
      <article className="incoming-call-body">
        {title && title !== body && <b className="incoming-call-title">{title}</b>}
        <RichText text={body} files={files} />
      </article>
    </div>
  );
}
