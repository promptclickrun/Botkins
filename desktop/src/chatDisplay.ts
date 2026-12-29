// Chat display is a preference of the viewer, including when it connects to another host.
import { type CompletionPosition, completionPositionOf } from "./shared/completionPosition.ts";
import { isWorkInChat, settleWorkSwitches, workFromPair, type WorkInChat } from "./shared/workStory.ts";

export type ChatDisplay = {
  /**
   * Work in chat controls the live view. Finished work always starts collapsed.
   * The old pair is still sent to older computers.
   */
  work: WorkInChat;
  /** Settings › Chat › Thinking: show chain of thought / reasoning in the chat. */
  showThinking: boolean;
  /** Settings › Chat › Tool calls: show tool calls and code steps in the chat. */
  tools: boolean;
  completionPosition: CompletionPosition;
  /** The position was chosen: only then does "latest" stand against the default. */
  completionPicked?: boolean;
  /** How a turn's steps show in the chat. Open is the live island (ActivityIsland.tsx); the activity rail always keeps all of them. */
  steps: "folded" | "open" | "failed";
  /** How a turn's reasoning shows in the chat. Open puts its newest lines in the island. Updates are their own switch (`showUpdates`). */
  thinking: "open" | "folded" | "hidden";
  /** Collapse a finished turn to one expandable elapsed-time/count line. */
  foldFinishedSteps: boolean;
  /** What selecting a bot does on this device. Main chat is the default. */
  botTap: "main" | "latest" | "new";
  defaultProjectRef?: string;
  /** Initial size for all Inbox chats. Keep the original key for existing devices. */
  inboxPinView: "half" | "full";
  /** What sending a message while a reply is running does by default. Steer is the default. */
  busyDelivery: "steer" | "queue" | "interrupt";
  /** Settings › Chat › Animate replies: a reply's words fade in as it is written. On this device only. */
  animateReplies: boolean;
  showNameAndRole: boolean;
  showRecentThreads: boolean;
};
type Saved = Omit<Partial<ChatDisplay>, "steps" | "thinking" | "work" | "showThinking" | "tools"> & {
  work?: unknown;
  showThinking?: unknown;
  tools?: unknown;
  steps?: unknown;
  thinking?: unknown;
  stepsPicked?: boolean;
  thinkingPicked?: boolean;
  foldTools?: boolean;
};
const key = "botkins.chatDisplay";
/**
 * Folded (one quiet line per turn, the full activity a click deeper) is the default for Steps and
 * for Thinking, unless the person chose (quiet turns, 2026-12-05). Open, the live island, is a choice.
 *
 * - Steps: a value saved with `stepsPicked` is the person's choice. Without it, only a value that
 *   was never a default counts: old Hidden becomes Folded and Failed only stays. Anything else
 *   unpicked was a default and becomes Folded.
 * - Thinking: a value saved with `thinkingPicked` is the person's choice. Without it, the
 *   workspace's `showThinking: false` and a saved Hidden still mean Hidden; anything else becomes Folded.
 * - The workspace's older `foldTools` and `foldThinking` are not a choice here: their defaults
 *   (both on) were never picked by anyone.
 */
export function settleChatDisplay(saved: Saved, showThinking = true): ChatDisplay {
  const oldSteps = saved?.steps;
  const oldThinking = saved?.thinking;
  const steps: ChatDisplay["steps"] = saved?.stepsPicked === true
    ? oldSteps === "hidden" ? "folded" : oldSteps === "folded" || oldSteps === "failed" ? oldSteps : "open"
    : oldSteps === "failed" ? "failed" : "folded";
  const thinking: ChatDisplay["thinking"] = saved?.thinkingPicked === true
    ? oldThinking === "folded" || oldThinking === "hidden" ? oldThinking : "open"
    : showThinking === false ? "hidden" : oldThinking === "hidden" ? "hidden" : "folded";
  const oldOpen = (oldSteps === "every" && saved.stepsPicked === true) || oldSteps === "open";
  // Work in chat: the one saved since it came, else the old pair as settled here (Open steps or thinking is Full).
  const savedWork = isWorkInChat(saved?.work) ? saved.work : undefined;
  const work: WorkInChat = savedWork ?? workFromPair(steps, thinking);
  const switches = settleWorkSwitches(
    { work: savedWork, showThinking: saved?.showThinking, tools: saved?.tools, thinking },
    showThinking,
  );
  return {
    work,
    showThinking: switches.showThinking,
    tools: switches.tools,
    completionPosition: completionPositionOf(saved?.completionPosition, saved?.completionPicked),
    steps,
    thinking,
    // An old Every/Open choice was the explicit "keep finished work open" choice. Do not let a
    // missing new toggle turn that choice into a fold; all other old choices keep the new default.
    foldFinishedSteps: typeof saved?.foldFinishedSteps === "boolean" ? saved.foldFinishedSteps : !oldOpen,
    // Choosing a bot always opens its Main chat, and the Inbox is gone. Older choices stay saved and unread.
    botTap: "main",
    defaultProjectRef: typeof saved?.defaultProjectRef === "string" ? saved.defaultProjectRef : undefined,
    inboxPinView: "half",
    busyDelivery: saved?.busyDelivery === "queue" || saved?.busyDelivery === "interrupt" ? saved.busyDelivery : "steer",
    animateReplies: saved?.animateReplies !== false,
    showNameAndRole: saved?.showNameAndRole !== false,
    showRecentThreads: saved?.showRecentThreads === true,
  };
}
export function readChatDisplay(): Saved {
  try { return JSON.parse(localStorage.getItem(key) || "{}") || {}; } catch { return {}; }
}
export function saveChatDisplay(patch: Saved) {
  localStorage.setItem(key, JSON.stringify({ ...readChatDisplay(), ...patch }));
  window.dispatchEvent(new Event(key));
}
export const chatDisplayEvent = key;
