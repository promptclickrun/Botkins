// An incoming bot handoff is one card; it never becomes a person's bubble or a trusted external command.
import type { Bot, Message, QueuedMessage } from "@/link/types";
import { clockTime } from "@/state/time";
import { handoffHeader } from "./agentCalls";
import { readableAgentBody } from "./agentRailModel";
import { incomingSurface } from "../../../../desktop/src/shared/messageSurfaces";
import { A2uiSurface } from "./A2uiSurface";
import { type FoldHold } from "./FoldRow";
import { HandoffBody, type HandoffLinks, withHandoffSlot } from "./HandoffBody";

export function QueuedHandoff({ item, chatId, bots, calledBotId }: { item: QueuedMessage; chatId: string; bots: Map<string, Bot>; calledBotId?: string }) {
  return <IncomingAgentMessage id={`${chatId}:queued:${item.id}`} chatId={chatId} message={{ ...item, role: "user" }} bots={bots} calledBotId={calledBotId} />;
}

export function IncomingAgentMessage({ message, bots, calledBotId, id, links, hold, chatId }: { message: Message; bots: Map<string, Bot>; calledBotId?: string; id?: string; links?: HandoffLinks; hold?: FoldHold; chatId?: string }) {
  const from = message.from ?? message.handoffFrom;
  if (!from || from.kind === "guest") return null;
  const key = id ?? message.steeredRunId ?? message.runId ?? String(message.time ?? "message");
  const readable = !message.steeredRunId && from.via === "task" ? readableAgentBody(message.text, from.via) : undefined;
  const body = readable?.title ? readable.body === readable.title ? "" : readable.body : message.text;
  const external = from.kind === "agent";
  const { title, label, caption } = handoffHeader(from, calledBotId, [...bots.values()], message.time ? clockTime(message.time) : undefined, message.steeredRunId);
  const content = !!(body || links?.media?.length || message.attachments?.length);
  const surface = incomingSurface(key, title, label, [readable?.title !== body && readable?.title, caption].filter(Boolean).join(" · "), body);
  return <A2uiSurface rich chatId="" surface={content ? withHandoffSlot(surface) : surface}
    localContent={content ? { id: "handoffBody", children: <HandoffBody id={key} text={body} links={external ? undefined : links} hold={hold} chatId={chatId} attachments={message.attachments} external={external} /> } : undefined} />;
}
