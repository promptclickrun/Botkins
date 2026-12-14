// Plain logic for the desktop in-chat ⋯ menu's Archive/Restore option and transitions.
import { OWNER, viewerOf } from "./peopleView";
import { teamCan } from "./teamAccess";
import type { Chat, State } from "./types";
import { archiveExplanation, clearExplanation, resetExplanation } from "./shared/chatCanvas";

export async function confirmChatAction(
  action: "Clear chat" | "Archive" | "Reset context",
  main: boolean,
  ask: (prompt: { title: string; body: string; confirm: string; danger: boolean }) => Promise<string | null>,
  run: () => void,
) {
  const body = action === "Archive" ? archiveExplanation(main) : action === "Clear chat" ? clearExplanation : resetExplanation;
  if (await ask({ title: action + "?", body, confirm: action, danger: action === "Reset context" })) run();
}

export type ChatArchiveOption = {
  kind: "archive" | "restore";
  label: "Archive" | "Restore";
};

/**
 * Returns Archive or Restore for the in-chat ⋯ menu when the viewer has chat permission
 * and can manage this chat (their own Main chat or a regular chat they manage).
 * Never returns Delete.
 */
export function chatArchiveOption(state: State, chat: Chat): ChatArchiveOption | null {
  if (!teamCan(state, "agents", "chat")) return null;
  const viewer = viewerOf(state);
  const creator = chat.createdBy || OWNER;
  const ownMain = !!chat.main && creator === viewer;
  const manages = viewer === OWNER || creator === viewer;
  if (!ownMain && !(manages && !chat.main)) return null;
  return chat.archived
    ? { kind: "restore", label: "Restore" }
    : { kind: "archive", label: "Archive" };
}

/**
 * Archives the open chat from the in-chat ⋯ menu.
 * For a Main chat, retires it, shows "Archived", and opens the bot's fresh Main chat.
 * For a regular chat, archives it and leaves cleanly. Errors stay on the chat.
 */
export async function runChatArchive(
  chat: Pick<Chat, "id" | "botId" | "main">,
  deps: {
    setChatFlags: (id: string, flags: { archived: boolean }) => Promise<void>;
    mainChat: (botId: string) => Promise<string>;
    openFreshMainChat: (id: string) => Promise<void> | void;
    leave: () => void;
    notice: (message: string) => void;
    fail: (error: unknown) => void;
  },
): Promise<boolean> {
  try {
    await deps.setChatFlags(chat.id, { archived: true });
  } catch (error) {
    deps.fail(error);
    return false;
  }
  if (chat.main) {
    deps.notice("Archived");
    try {
      const nextId = await deps.mainChat(chat.botId);
      if (nextId) await deps.openFreshMainChat(nextId);
    } catch (error) {
      deps.fail(error);
    }
    return true;
  }
  deps.leave();
  return true;
}

/** Restores an archived chat from the in-chat ⋯ menu without leaving it. */
export async function runChatRestore(
  chat: Pick<Chat, "id">,
  deps: {
    setChatFlags: (id: string, flags: { archived: boolean }) => Promise<void>;
    notice: (message: string) => void;
    fail: (error: unknown) => void;
  },
): Promise<boolean> {
  try {
    await deps.setChatFlags(chat.id, { archived: false });
  } catch (error) {
    deps.fail(error);
    return false;
  }
  deps.notice("Restored");
  return true;
}
