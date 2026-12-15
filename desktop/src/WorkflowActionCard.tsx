import { useState } from "react";
import A2uiSurface from "./A2uiSurface";
import { FrostSheet } from "./FrostSheet";
import HtmlFrame from "./HtmlFrame";
import type { LegacyFrame } from "./shared/legacyCard";
import { workflowSurface } from "./shared/messageSurfaces";
import type { WorkflowActionCard as ActionCardData } from "./types";

export default function WorkflowActionCard({ chatId, card, readOnly = false, openChat }: {
  chatId: string;
  card: ActionCardData;
  readOnly?: boolean;
  openChat?: (chatId: string) => void;
}) {
  const [frame, setFrame] = useState<LegacyFrame>();
  const view = workflowSurface(card, {
    chatId, readOnly, openFrame: setFrame,
    act: action => window.botkins["chat.cardAction"](chatId, card.id, action),
  });
  return <>
    <A2uiSurface chatId={chatId} openChat={openChat} {...view} />
    {frame && <FrostSheet title={card.title} close={() => setFrame(undefined)}>
      <HtmlFrame frame={frame.frame} height={frame.height} title={card.title} />
    </FrostSheet>}
  </>;
}
