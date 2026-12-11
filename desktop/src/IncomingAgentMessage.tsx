// A message nobody typed into this chat: another bot's (a teammate's ask, a task handed to this
// chat's bot, a remote dispatch), or an agent outside Botkins writing from a terminal under the
// identity it set. The chat shows a divider naming who it was ("Alfie called Glory", "🦞 Gus
// (Muse) wrote to Gordie"; the same ChatDivider as a model handoff), then the message as plain
// text, so nothing it said leaves the history. The rail card that used to hold it is gone: a
// call's run is in the Workers notch of the chat that called.
import { ChatDivider } from "./TurnRoute";
import { RichText } from "./RichText";
import type { ChatFiles } from "./ChatFileLink";
import { readableAgentBody } from "./agentRailModel";
import { incomingCallLine } from "./shared/agentCalls";
import type { Bot, Message } from "./types";

export function IncomingAgentMessage({ message, bots, calledBotId, files, id }: { message: Message; bots: Bot[]; calledBotId?: string; files?: ChatFiles; id?: string }) {
  if (!message.from) return null;
  const { title, body } = readableAgentBody(message.text, message.from.via);
  return (
    <div id={id} className="incoming-call">
      <ChatDivider text={incomingCallLine(message.from, calledBotId, bots)} />
      <article className="incoming-call-body">
        {title && title !== body && <b className="incoming-call-title">{title}</b>}
        <RichText text={body} files={files} />
      </article>
    </div>
  );
}
