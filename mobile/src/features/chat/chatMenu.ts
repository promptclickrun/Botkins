// Plain logic for the in-chat ⋯ menu's manage/archive actions and transitions (no React Native imports).
import type { ChatSummary } from "@/link/types";
import { myPlace, OWNER } from "./people";

/** Keep a new thread inside the project the person is looking at, including in Unified. */
export function threadDestination(chat: ChatSummary, projectVisible: boolean) {
  if (chat.hostDispatch || chat.topicChannel) return;
  if (chat.projectId) {
    if (projectVisible) return { project: chat.projectId } as const;
    return;
  }
  if (chat.botId && !chat.botIds && !chat.projectChat) return { bot: chat.botId } as const;
}

export type InChatMenuAction = {
  id: string;
  title: string;
  image?: string;
  attributes?: { destructive?: boolean; disabled?: boolean; hidden?: boolean };
};

export type InChatArchiveTarget =
  | { kind: "home" }
  | { kind: "pane"; open: (id: string) => void }
  | { kind: "route"; replace: (id: string) => void };

/**
 * Archive or Restore action for the in-chat ⋯ menu.
 * Offered for the person's own Main chat or a regular chat they manage, never Delete.
 */
export function chatArchiveMenuAction(
  chat: Pick<ChatSummary, "main" | "archived" | "createdBy" | "invited">,
  person: string,
  canChat = true,
): InChatMenuAction | null {
  if (!canChat) return null;
  const ownMain = !!chat.main && (chat.createdBy ?? OWNER) === person;
  const mine = myPlace(chat, person) === "manages";
  if (!ownMain && !(mine && !chat.main)) return null;
  return chat.archived
    ? { id: "restore", title: "Restore", image: "tray.and.arrow.up" }
    : { id: "archive", title: "Archive", image: "archivebox" };
}

/** Tail management actions in the in-chat ⋯ menu (Pin, Rename, Regenerate, Compact, Reset context, Archive/Restore; never Delete). */
export function inChatManageActions({
  chat,
  person,
  canChat = true,
  canRegenerate = false,
  started = false,
  regenerateAction,
  working = false,
  compacting = false,
}: {
  chat: Pick<ChatSummary, "main" | "archived" | "pinned" | "createdBy" | "invited" | "canvasClear" | "topicChannel" | "projectChat">;
  started?: boolean;
  person: string;
  canChat?: boolean;
  canRegenerate?: boolean;
  regenerateAction?: InChatMenuAction;
  working?: boolean;
  compacting?: boolean;
}): InChatMenuAction[] {
  const ownMain = !!chat.main && (chat.createdBy ?? OWNER) === person;
  const mine = myPlace(chat, person) === "manages";
  const archiveAction = chatArchiveMenuAction(chat, person, canChat);
  return [
    { id: "pin", title: chat.pinned ? "Unpin" : "Pin", image: chat.pinned ? "pin.slash" : "pin" },
    ...(mine && !chat.main && !chat.topicChannel && !chat.projectChat ? [{ id: "rename", title: "Rename", image: "pencil" }] : []),
    ...(canRegenerate && !chat.main && !chat.topicChannel && !chat.projectChat && regenerateAction ? [regenerateAction] : []),
    ...(ownMain && started && chat.canvasClear !== undefined ? [{ id: "clearCanvas", title: "Clear chat" }] : []),
    ...(mine
      ? [{
          id: "compact",
          title: compacting ? "Compacting…" : "Compact context",
          image: "arrow.down.right.and.arrow.up.left",
          ...(working || compacting ? { attributes: { disabled: true } } : {}),
        }]
      : []),
    ...(ownMain ? [{ id: "reset", title: "Reset context", image: "arrow.counterclockwise" }] : []),
    ...(archiveAction ? [archiveAction] : []),
  ];
}

function errorMessage(error: unknown, fallback = "That didn't work."): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Archives the open chat from the in-chat ⋯ menu.
 * For a Main chat, retires it and transitions in place to the bot's fresh Main chat.
 * For a regular chat, archives it and leaves cleanly. Errors keep the person on the chat.
 */
export async function archiveChatFromMenu(
  chat: Pick<ChatSummary, "id" | "botId" | "main">,
  deps: {
    setChatFlags: (id: string, flags: { archived: boolean }) => Promise<void>;
    mainChat: (botId: string) => Promise<string>;
    primeChat?: (id: string) => void;
    notify: (message: string, tone: "success" | "error") => void;
    leave: () => void;
    target: InChatArchiveTarget;
  },
): Promise<boolean> {
  try {
    await deps.setChatFlags(chat.id, { archived: true });
  } catch (error) {
    deps.notify(errorMessage(error), "error");
    return false;
  }
  deps.notify("Archived", "success");
  if (chat.main) {
    try {
      const nextId = await deps.mainChat(chat.botId);
      if (nextId) {
        deps.primeChat?.(nextId);
        if (deps.target.kind === "pane") deps.target.open(nextId);
        else if (deps.target.kind === "route") deps.target.replace(nextId);
      }
    } catch (error) {
      deps.notify(errorMessage(error), "error");
    }
    return true;
  }
  deps.leave();
  return true;
}

/** Restores an archived chat from the in-chat ⋯ menu without leaving it. */
export async function restoreChatFromMenu(
  chat: Pick<ChatSummary, "id">,
  deps: {
    setChatFlags: (id: string, flags: { archived: boolean }) => Promise<void>;
    notify: (message: string, tone: "success" | "error") => void;
  },
): Promise<boolean> {
  try {
    await deps.setChatFlags(chat.id, { archived: false });
  } catch (error) {
    deps.notify(errorMessage(error), "error");
    return false;
  }
  deps.notify("Restored", "success");
  return true;
}
