import type { Message } from "@/link/types";
import { clockTime } from "@/state/time";
import { taskSurface } from "../../../../desktop/src/shared/messageSurfaces";
import type { TaskChatCard } from "../../../../desktop/src/shared/taskChatCard";
import { A2uiSurface } from "./A2uiSurface";
import { type FoldHold } from "./FoldRow";
import { HandoffBody, type HandoffLinks, withHandoffSlot } from "./HandoffBody";

export function TaskMessageCard({ id, card, recipient, time, links, hold, chatId, attachments, security }: { id: string; card: TaskChatCard; recipient?: string; time?: number; links: HandoffLinks; hold?: FoldHold; chatId?: string; attachments?: Message["attachments"]; security?: string[] }) {
  const body = !!card.body || card.sections.length > 0 || !!links?.media?.length || !!attachments?.length;
  const surface = taskSurface(id, card, recipient, time ? clockTime(time) : undefined);
  return <A2uiSurface rich chatId="" surface={body ? withHandoffSlot(surface) : surface}
    localContent={body ? { id: "handoffBody", children: <HandoffBody id={id} text={card.body} sections={card.sections} links={links} chatId={chatId} attachments={attachments} security={security} hold={hold} external={card.external} /> } : undefined} />;
}
