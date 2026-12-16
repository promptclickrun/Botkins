type TaskStatus = { status: string };

export const TRANSFER_TODOS = "Transfer the current chat checklist into this session’s todo tool, preserving each step and its status, then continue the open steps.";

export function closed(todo: TaskStatus) {
  return todo.status === "done" || todo.status === "cancelled" || todo.status === "failed";
}

/** A turn keeps its last list, including an explicit clear. Only unfinished lists carry forward. */
export function sessionTodos<T extends TaskStatus>(current: T[] | undefined, previous: T[] | undefined) {
  return current ?? (previous?.some((todo) => !closed(todo)) ? previous : undefined);
}

/** Only the pill retires. Failed and cancelled steps are closed for handoff, not completed. */
export function showTodoPill(todos: TaskStatus[] | undefined, turnStatus: string | undefined) {
  return !!todos?.length && (turnStatus === "Working" || todos.some(todo => todo.status !== "done"));
}

export function todoLabel(todos: TaskStatus[]) {
  return "Todos " + todos.filter(closed).length + "/" + todos.length;
}
