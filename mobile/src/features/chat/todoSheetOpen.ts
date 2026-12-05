// The chat whose todos sheet is open (route `/chat/todos`), and how that chat sends a message.
// The sheet is a screen of its own, so the chat hands it its send here instead of as a prop:
// "Transfer and continue todos" then goes through the chat's own send (the bubble shows at once).
import { router } from "expo-router";
import { create } from "zustand";

type TodoSheetTarget = { chatId: string; send: (text: string) => void };

export const useTodoSheet = create<{ target: TodoSheetTarget | null }>(() => ({ target: null }));

/** Opens the todos sheet over a chat. */
export function openTodoSheet(target: TodoSheetTarget) {
  useTodoSheet.setState({ target });
  router.push({ pathname: "/chat/todos", params: { id: target.chatId } });
}
