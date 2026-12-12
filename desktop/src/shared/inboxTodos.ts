/** Returned only to the requesting device. All IDs are local to the pinned computer. */
export type InboxTodo = {
  id: string;
  revision: number;
  title: string;
  done: boolean;
  sharedWith: string[];
  remindAt: number | null;
  taskId?: string;
  assignedTo?: string;
};

export type InboxTodoRequest =
  | { op: "list" }
  | { op: "save"; id: string; revision: number; title: string; sharedWith: string[]; remindAt: number | null; assignTo?: string }
  | { op: "complete"; id: string; revision: number; done: boolean };

export type InboxTodoView = {
  items: InboxTodo[];
  bots: { id: string; name: string }[];
  assignment: "ready" | "none";
  reminders: boolean;
};
