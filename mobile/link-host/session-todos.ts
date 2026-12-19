type TaskStatus = { status: string };

export const TRANSFER_TODOS = "Transfer the current chat checklist into this session’s todo tool, preserving each step and its status, then continue the open steps.";

export function closed(todo: TaskStatus) {
  return todo.status === "done" || todo.status === "cancelled" || todo.status === "failed";
}

/** A turn keeps its last list, including an explicit clear. Only unfinished lists carry forward. */
export function sessionTodos<T extends TaskStatus>(current: T[] | undefined, previous: T[] | undefined) {
  return current ?? (previous?.some((todo) => !closed(todo)) ? previous : undefined);
}

/** Only the shortcut retires. Failed and cancelled steps are closed for handoff, not completed. */
export function showTodoPill(todos: TaskStatus[] | undefined, turnStatus: string | undefined) {
  return !!todos?.length && (turnStatus === "Working" || todos.some(todo => todo.status !== "done"));
}

export function todoProgress(todos: readonly TaskStatus[]) {
  let done = 0, failed = 0, blocked = 0, cancelled = 0;
  for (const { status } of todos) {
    if (status === "done") done++;
    else if (status === "failed") failed++;
    else if (status === "blocked") blocked++;
    else if (status === "cancelled") cancelled++;
  }
  const spoken = `Todos, ${done} of ${todos.length} completed` + (failed ? `, ${failed} failed` : "")
    + (blocked ? `, ${blocked} blocked` : "") + (cancelled ? `, ${cancelled} cancelled` : "");
  return { fraction: `${done}/${todos.length}`, failed, blocked, spoken };
}

export function todoLabel(todos: readonly TaskStatus[]) {
  return "Todos " + todoProgress(todos).fraction;
}
