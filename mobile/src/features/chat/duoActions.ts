import { workSlots } from "@/ui/duoLayout";

export type WorkKey = "todos" | "panes" | "agents" | "pr" | "activity" | "queue" | "more";
export type WorkAction = { key: WorkKey; label: string; symbol: string; value: string };

export function workActions(state: {
  todos?: string; panes: number; agents?: string; pulls: number; activity?: string; queued: number;
}) {
  const items: WorkAction[] = [];
  const add = (key: WorkKey, label: string, symbol: string, value: string) => items.push({ key, label, symbol, value });
  if (state.todos) add("todos", `Todos ${state.todos}`, "checklist", state.todos);
  if (state.panes) add("panes", `Side panes, ${state.panes}`, "rectangle.righthalf.inset.filled", String(state.panes));
  if (state.agents) add("agents", `Agents, ${state.agents}`, "person.2", state.agents);
  if (state.activity !== undefined) add("activity", `Activity ${state.activity}`.trim(), "waveform.path.ecg", state.activity);
  if (state.pulls) add("pr", `Pull requests, ${state.pulls}`, "arrow.triangle.pull", String(state.pulls));
  if (state.queued) add("queue", `Queued messages, ${state.queued}`, "text.line.last.and.arrowtriangle.forward", String(state.queued));
  return items;
}

export function visibleWork(items: WorkAction[], height: number) {
  const { direct, overflow } = workSlots(height, items.length);
  if (!overflow) return items;
  return [...items.slice(0, direct), { key: "more" as const, label: "More chat work", symbol: "square.stack", value: String(items.length - direct) }];
}
