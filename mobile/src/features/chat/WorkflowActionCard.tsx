import { useState } from "react";
import type { WorkflowActionCard as ActionCardData } from "@/link/types";
import { usePart } from "@/state/hooks";
import { chatCardAction } from "@/state/link";
import { useApp } from "@/state/store";
import { DecisionModal } from "@/ui";
import { HtmlFrame } from "@/ui/HtmlFrame";
import type { LegacyFrame } from "../../../../desktop/src/shared/legacyCard";
import { workflowSurface } from "../../../../desktop/src/shared/messageSurfaces";
import { A2uiSurface } from "./A2uiSurface";
import { myself, OWNER } from "./people";

type Props = {
  chatId: string;
  card: ActionCardData;
  rich: boolean;
  onOpenChat?: (chatId: string) => void;
};

export function WorkflowActionCard({ chatId, card, onOpenChat }: Props) {
  const meta = usePart("meta");
  const synced = useApp(state => state.synced);
  const [frame, setFrame] = useState<LegacyFrame>();
  const view = workflowSurface(card, {
    chatId, readOnly: myself(meta) !== OWNER, openFrame: setFrame,
    act: async action => {
      if (!synced) throw new Error("Reconnect to the computer to respond.");
      return chatCardAction(chatId, card.id, action);
    },
  });
  return <>
    <A2uiSurface rich chatId={chatId} onOpenChat={onOpenChat} {...view} />
    {frame && <DecisionModal title={card.title} close={() => setFrame(undefined)}>
      <HtmlFrame frame={frame.frame} height={frame.height} title={card.title} />
    </DecisionModal>}
  </>;
}
