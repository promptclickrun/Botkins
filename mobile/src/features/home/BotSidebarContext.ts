import { createContext, useContext } from "react";

/** Only Home and /main provide this. Standalone conversations keep the regular places menu. */
export const BotSidebarContext = createContext<{
  shown: boolean;
  beside: boolean;
  toggle: () => void;
  select: (id: string) => void;
} | null>(null);

export const useBotSidebar = () => useContext(BotSidebarContext);
