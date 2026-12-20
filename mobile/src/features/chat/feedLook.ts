// What every row of an open chat's list needs from the chat's settings and the chat itself, read
// once for the list (ChatScreen.tsx) and handed down. A row then subscribes to no store for them:
// mounting a row that scrolls into view costs no store reads, and a setting that changes draws the
// mounted rows again through this one value.
import { createContext, useContext } from "react";

export type FeedLook = {
  /** Settings › Chat: rich cards, Markdown, times under messages, code colors, wrapped code, usage under replies. */
  rich: boolean;
  markdown: boolean;
  timestamps: boolean;
  highlight: boolean;
  wrapCode: boolean;
  usageLine: boolean;
  showModelUsed: boolean;
  /** Settings › Appearance: replies on the canvas or in bubbles, and the bubbles' color. */
  agentMessages: string;
  agentBubbleColor: string;
  /** This phone's own person, as messages name their author. */
  me: string;
  /** The chat's own bot, and whether it is a project's chat. */
  chatBotId?: string;
  projectChat: boolean;
};

const DEFAULT: FeedLook = { rich: true, markdown: true, timestamps: false, highlight: true, wrapCode: false, usageLine: false, showModelUsed: false, agentMessages: "canvas", agentBubbleColor: "theme", me: "owner", projectChat: false };
export const FeedLookContext = createContext<FeedLook>(DEFAULT);
export const useFeedLook = () => useContext(FeedLookContext);

/** How wide a row's content is in the list (its width less its side padding); 0 until the list is laid out or outside one. */
export const FeedWidth = createContext(0);
export const useFeedWidth = () => useContext(FeedWidth);
