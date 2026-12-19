// A chat's todos as a sheet (route `/chat/todos`), opened from the "Todos n/m" chip above the
// message box. It opens at half height and drags up to the full screen, like a held message's
// drawer, so a long list is never cut off. It reads the chat live, so steps tick while it is open.
import { router, useLocalSearchParams } from "expo-router";
import { ListChecks } from "lucide-react-native";
import { useEffect } from "react";
import { Button, EmptyState, Sheet } from "@/ui";
import { useWatchedChat } from "@/state/hooks";
import { useApp } from "@/state/store";
import { closed, sessionTodos, todoLabel, TRANSFER_TODOS } from "../../../link-host/session-todos";
import { latestTurn } from "./helpers";
import { TodoList } from "./TodoList";
import { useTodoSheet } from "./todoSheetOpen";
import { underWay } from "./turn";

export default function TodoSheet() {
  const { id: chatId = "" } = useLocalSearchParams<{ id: string }>();
  const send = useTodoSheet((state) => (state.target?.chatId === chatId ? state.target.send : undefined));
  useEffect(() => () => useTodoSheet.setState({ target: null }), []);
  return <TodoBody chatId={chatId} send={send} close={() => router.back()} />;
}

export function TodoBody({ chatId, send, close }: { chatId: string; send?: (text: string) => void; close: () => void }) {
  const view = useWatchedChat(chatId);
  const running = useApp((state) => state.running[chatId]);
  const streaming = useApp((state) => Object.hasOwn(state.parts.live?.streams ?? {}, chatId));

  const newest = running ?? (view && latestTurn(undefined, view.messages, view.runs));
  const todos = sessionTodos(newest?.todos, view?.todos);
  const working = streaming || !!underWay(running);

  if (!todos?.length)
    return (
      <Sheet title="Todos">
        <EmptyState icon={ListChecks} title="No todos right now" action="Back" onAction={close} />
      </Sheet>
    );

  const transfer = send && !working && todos.some((todo) => !closed(todo));
  return (
    <Sheet title={todoLabel(todos)}>
      <TodoList todos={todos} showSummary />
      {transfer && (
        <Button
          title="Transfer and continue todos"
          variant="secondary"
          onPress={() => {
            close();
            requestAnimationFrame(() => send(TRANSFER_TODOS));
          }}
        />
      )}
    </Sheet>
  );
}
