import { workSlots } from "@/ui/duoLayout";

export type WorkKey = "todos" | "panes" | "agents" | "pr" | "activity" | "queue" | "more";
export type WorkAction = { key: WorkKey; label: string; symbol: string; value: string };

export type WorkOverflow = { todos: boolean; agents: boolean };
export type TodoSize = "icon" | "count" | "full";

/** A rail inset is not proof that UIKit accepted the actions. A covered sheet or a
 * bridge without the native control must not take shortcuts away from the chat. */
export function workPlacement(input: {
  duo: boolean; tablet: boolean; active: boolean; sheet: boolean; rail: boolean; ready: boolean;
}) {
  const bar = input.duo && input.active && !input.sheet;
  const native = bar && input.rail && input.ready;
  return { bar, native, header: input.active && !native, agents: input.active && !native && (input.duo || input.tablet) };
}

export function todoWidth(size: TodoSize, fraction: string) {
  if (size === "icon") return 44;
  return (size === "full" ? 112 : 64) + Math.max(0, fraction.length - 3) * 9;
}

/** Reserve the title and permanent controls first. Fit both touch targets before
 * spending any spare room on the checklist count or label. */
export function fitHeaderWork(width: number, fixed: number, fraction: string | undefined, hasAgents: boolean) {
  const room = Math.max(0, width - fixed);
  const todos = !!fraction && room >= 44;
  const agents = hasAgents && room >= (todos ? 88 : 44);
  const space = room - (agents ? 44 : 0);
  const todo: TodoSize | undefined = !todos ? undefined
    : width >= 540 && space >= todoWidth("full", fraction) ? "full"
    : space >= todoWidth("count", fraction) ? "count" : "icon";
  const used = (todo && fraction ? todoWidth(todo, fraction) : 0) + (agents ? 44 : 0);
  return { todo, agents, used, overflow: { todos: !!fraction && !todos, agents: hasAgents && !agents } };
}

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

/** Native More lists only the bar's overflow. Without a bar, the header and its
 * direct menu rows own Todos and Agents; the menu already has a Side pane entry. */
export function workChoices(items: WorkAction[], native: boolean, height: number) {
  if (native) return items.slice(workSlots(height, items.length).direct);
  return items.filter(item => item.key !== "todos" && item.key !== "agents" && item.key !== "panes");
}
