export type WorkKey = "todos" | "panes" | "agents" | "pr" | "activity" | "queue" | "more";
export type WorkAction = { key: WorkKey; label: string; symbol: string; value: string };
/** The chat's own buttons in the native bar. */
export type ChatKey = "call" | "model" | "menu";
/** The buttons of an HTML file at full size (artifacts/PageView.tsx). */
export type PageKey = "page-close" | "page-code" | "page-versions" | "page-share" | "page-split";
/** A button of the native bar, which takes strings only. */
export type BarButton<K extends string = WorkKey | ChatKey> = {
  key: K; label: string; symbol: string; value: string;
  /** At the end of the bar, where UIKit never overflows it. */
  pinned?: "yes";
  /** A call is on: the button is red. */
  live?: "yes";
  image?: string;
  /** The image takes the bar's ink, as a symbol does. */
  template?: "yes";
  hint?: string;
  /** Encoded native menu choices. The anchor reports the chosen leaf's key. */
  menu?: string;
};

export const callLabel = (active: boolean) => (active ? "End voice call" : "Start voice call");
export const modelLabel = (model: { name: string; effort?: string }) => "Model, " + model.name + (model.effort ? ", " + model.effort : "");

/** The call, the model, then Menu, under the work. Menu is always last, so it stays put as the others come and go. */
export function chatButtons({ call, model }: { call?: { active: boolean }; model?: { name: string; effort?: string } }) {
  const items: BarButton[] = [];
  const add = (key: ChatKey, label: string, symbol: string, extra?: Partial<BarButton>) => items.push({ key, label, symbol, value: "", pinned: "yes", ...extra });
  if (call) add("call", callLabel(call.active), call.active ? "phone.down.fill" : "phone", call.active ? { live: "yes" } : undefined);
  if (model) add("model", modelLabel(model), "sparkles", { hint: "Changes the model and thinking" });
  add("menu", "Menu", "line.3.horizontal");
  return items;
}

/** What an HTML file shows in the bar. Where they don't all fit, Versions moves into Share's menu. */
export function pageButtons({ code, versions, split, slots }: { code: boolean; versions: boolean; split?: boolean; slots: number }) {
  const items: (BarButton<PageKey> & { on?: "yes" })[] = [{ key: "page-close", label: "Close", symbol: "xmark", value: "" }];
  items.push({ key: "page-code", label: "Code", symbol: "chevron.left.forwardslash.chevron.right", value: "", ...(code && { on: "yes" as const }) });
  const wanted = 3 + (split !== undefined ? 1 : 0);
  if (versions && slots > wanted) items.push({ key: "page-versions", label: "Versions", symbol: "clock.arrow.circlepath", value: "" });
  items.push({ key: "page-share", label: "Share", symbol: "square.and.arrow.up", value: "" });
  if (split !== undefined) items.push({ key: "page-split", label: "Chat beside the page", symbol: "rectangle.split.2x1", value: "", ...(split && { on: "yes" as const }) });
  return items;
}

export type WorkOverflow = { todos: boolean; agents: boolean };
export type TodoSize = "icon" | "count" | "full";

/** A rail inset is not proof that UIKit accepted the actions. A covered sheet or a
 * bridge without the native control must not take shortcuts away from the chat. */
export function workPlacement(input: {
  duo: boolean; tablet: boolean; active: boolean; docked?: boolean; sheet: boolean; rail: boolean; ready: boolean;
}) {
  const bar = input.duo && input.active && !input.sheet;
  const native = bar && input.rail && input.ready;
  // A docked call puts the work away, but not the bar: its own buttons stay where they are.
  const work = input.active && !input.docked;
  return { bar, native, header: work && !native, agents: work && !native && (input.duo || input.tablet) };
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
  if (state.activity !== undefined) add("activity", `Activity ${state.activity}`.trim(), "waveform.path.ecg", state.activity);
  if (state.todos) add("todos", `Todos ${state.todos}`, "checklist", state.todos);
  if (state.panes) add("panes", `Side panes, ${state.panes}`, "rectangle.righthalf.inset.filled", String(state.panes));
  if (state.agents) add("agents", `Agents, ${state.agents}`, "person.2", state.agents);
  if (state.pulls) add("pr", `Pull requests, ${state.pulls}`, "arrow.triangle.pull", String(state.pulls));
  if (state.queued) add("queue", `Queued messages, ${state.queued}`, "text.line.last.and.arrowtriangle.forward", String(state.queued));
  return items;
}

/** Budget the ellipsis as a full button. Until UIKit accepts the group, the
 * header still owns Todos, Agents and Side panes and offers the rest in Chat work. */
export function workMenu(items: WorkAction[], slots: number, native: boolean, pinned = 0) {
  // The chat's own buttons come out of the same room. Work keeps one place, for More.
  const room = slots && Math.max(1, slots - pinned);
  const direct = items.length <= room ? items.length : Math.max(0, room - 1);
  const overflow = items.slice(direct);
  const buttons = !room ? [] : !overflow.length ? items : [
    ...items.slice(0, direct),
    { key: "more" as const, label: "More chat work", symbol: "ellipsis", value: String(overflow.length) },
  ];
  const choices = native ? overflow
    : items.filter(item => item.key !== "todos" && item.key !== "agents" && item.key !== "panes");
  return { buttons, choices };
}
