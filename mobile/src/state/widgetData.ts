// What the Home Screen and Lock Screen widgets show (targets/widgets), as plain data. The app writes
// it to its App Group (`widgets.json`, docs/live-cards.md section 8) and asks iOS to draw the
// widgets again; nothing in it leaves the phone. Each paired computer keeps its own part, so a widget
// for a Botkin on another computer still shows it. No React Native imports: tests/widgets.test.ts runs it.
import type { Bot, ChatSummary, ModelInfo, PanelBlock, PanelView, ProviderUsage, RunSummary, SpaceSummary } from "@/link/types";
import { currentRequest } from "../../../desktop/src/shared/inboxDecisions";
import { inboxDay } from "../../../desktop/src/shared/inboxUpdates";
import { activityLabel, type AvatarState, botActivity, chatActivity } from "./sessionActivity";
import type { QuietLive } from "./store";
import type { HomeWidget } from "../../../desktop/src/shared/homeWidgets";
import { widgetArtwork, widgetDrawing, widgetSizes } from "../../../desktop/src/shared/widgetPreview";
import { defaultLook } from "../../link-host/botkin-heads.mjs";

/** A Botkin as a widget draws it. `state` is the avatar's state (sessionActivity.ts); `label` its words, else the role. */
export type WidgetBot = {
  id: string;
  name: string;
  role: string;
  head: string;
  palette: string;
  eyes: string;
  /** Four hex colors [shell, accent, paper, ink] when `palette` is "custom". */
  colors?: [string, string, string, string];
  provider?: string;
  state: AvatarState;
  label: string;
  pinned?: true;
  /** The chat at work or waiting for the person, newest first. */
  chat?: { id: string; title: string; startedAt?: number };
  /** What the Botkin asks the person, when it does. */
  ask?: string;
  /** The live non-node request id to open directly when tapped. */
  requestId?: string;
};
/** One of a Botkin's newest chats. Times are Unix seconds. */
export type WidgetChat = { id: string; title: string; provider?: string; state: "working" | "needs-you" | "done" | "failed" | "idle"; label: string; startedAt?: number; finishedAt?: number };
/**
 * A panel of a space as a widget draws it ("spaces-v1"): its title, the one thing it says (a number
 * and a short line under it), its space and its bot's Botkin. `at` is when it last changed, in Unix
 * seconds. A tap opens the panel in its space.
 */
export type WidgetPanel = {
  id: string;
  spaceId: string;
  space: string;
  title: string;
  value?: string;
  note?: string;
  head: string;
  palette: string;
  eyes: string;
  colors?: [string, string, string, string];
  at: number;
};
export type WidgetComputer = {
  name: string;
  widgets?: HomeWidget[];
  /** When this part was written, in Unix seconds. */
  at: number;
  bots: WidgetBot[];
  chats: Record<string, WidgetChat[]>;
  /** The computer's last answer about plans and limits ("provider-usage-v1"), as the computer sent it. */
  usage?: ProviderUsage[];
  usageAt?: number;
  /** A model's name by its id, so a card or a widget can name a chat's model. */
  models: Record<string, string>;
  /** The panels of the person's spaces, pinned spaces first. A space the phone has not read since it started keeps the panels it had. */
  panels?: WidgetPanel[];
};
export type WidgetSnapshot = { v: 1; at: number; inUse?: string; computers: Record<string, WidgetComputer>; mission?: import("./mission").Mission };

const secs = (ms: number) => Math.floor(ms / 1000);
const WORKING = new Set<AvatarState>(["thinking", "planning", "browsing", "coding", "working", "talking", "listening", "retrying"]);
const HEX = /^#[0-9a-f]{6}$/i;

type LookInput = { head: string; palette: string; eyes?: string; colors?: readonly string[] };
function customColors(face: LookInput): [string, string, string, string] | undefined {
  if (face.palette !== "custom" || !Array.isArray(face.colors) || face.colors.length !== 4) return undefined;
  const normalized = face.colors.map((c) => (typeof c === "string" ? c.toLowerCase() : ""));
  return normalized.every((c) => HEX.test(c)) ? (normalized as [string, string, string, string]) : undefined;
}

type Looked = Pick<Bot, "id" | "name" | "role" | "model" | "pinned" | "hidden" | "look">;
type Input = {
  name: string;
  bots: Looked[];
  chats: ChatSummary[];
  runs: RunSummary[];
  live: QuietLive | undefined;
  /** The computer's default model, for a chat and a Botkin without one of their own. */
  defaultProvider?: string;
  models: ModelInfo[] | undefined;
  usage?: { items?: ProviderUsage[]; fetchedAt?: number };
  look: (bot: Looked) => LookInput;
  now: number;
  /** The panels a widget can show (`panelParts`). */
  panels?: WidgetPanel[];
  widgets?: HomeWidget[];
};

// ── A panel as a widget shows it ────────────────────────────────────────────────────────────────

export const PANEL_WIDGET = { panels: 24, title: 60, value: 24, note: 90 };
const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text);
/** One line of a bot's text with no Markdown marks. */
const plain = (text: unknown) =>
  String(text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/^#{1,6}\s+/, "")
    .replace(/^[-*]\s+/, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1") ?? "";
/** A number as a person reads it: "1,284", "62.5". */
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? (Math.round(value * 100) / 100).toLocaleString("en-US") : "");

/** What one block says in a number and a line, or nothing. */
function said(block: PanelBlock): { value?: string; note?: string } | undefined {
  switch (block.type) {
    case "metric":
      return { value: plain(block.value), note: plain(block.note ?? block.label) };
    case "progress":
      return { value: number(block.value) + " of " + number(block.max), note: plain(block.note ?? block.label) };
    case "bars": {
      const top = [...block.items].sort((a, b) => b.value - a.value)[0];
      return top ? { value: number(top.value), note: plain(top.label) } : undefined;
    }
    case "line": {
      const last = block.series[0]?.values.at(-1);
      return last === undefined ? undefined : { value: number(last), note: plain(block.label) };
    }
    case "list":
      return block.items.length ? { note: plain(block.items[0]) } : undefined;
    case "table":
      return block.rows.length ? { note: block.rows[0].map(plain).filter(Boolean).join(" · ") } : undefined;
    case "badges":
      return block.items.length ? { note: block.items.map((item) => plain(item.label)).filter(Boolean).join(" · ") } : undefined;
    case "markdown":
      return plain(block.text) ? { note: plain(block.text) } : undefined;
    default:
      return undefined;
  }
}

/**
 * The one thing a panel says, for a widget: its first number (a metric, else a progress), else what
 * its first block says. An app panel says what a person last did in it ("Maya ticked Press kit").
 * Nothing is made up: a panel that says nothing shows its title alone.
 */
export function panelHeadline(panel: Pick<PanelView, "blocks" | "last">): { value?: string; note?: string } {
  const blocks = Array.isArray(panel.blocks) ? panel.blocks : [];
  const first = blocks.find((block) => block.type === "metric") ?? blocks.find((block) => block.type === "progress");
  let found = first ? said(first) : undefined;
  for (const block of blocks) {
    if (found) break;
    found = said(block);
  }
  if (!found && panel.last) {
    const label = panel.last.label?.trim();
    const name = panel.last.name.trim().split(/\s+/)[0] || panel.last.name;
    found = { note: name + " " + (label ? label[0]!.toLowerCase() + label.slice(1) : "changed this") };
  }
  const value = found?.value ? cut(found.value, PANEL_WIDGET.value) : "";
  const note = found?.note ? cut(found.note, PANEL_WIDGET.note) : "";
  return { ...(value && { value }), ...(note && { note }) };
}

/**
 * The panels a widget can show: those of the person's spaces, pinned spaces first, in the person's
 * order. `contents` is each space's panels as the phone read them since it started, by space id; a
 * space it has not read keeps the panels the widgets had (`previous`), and a space that is gone
 * takes its panels with it. Hidden panels are left out.
 */
export function panelParts(
  spaces: Pick<SpaceSummary, "id" | "name" | "builtin" | "mine" | "by" | "pinned">[],
  contents: Record<string, Pick<PanelView, "id" | "title" | "blocks" | "last" | "hidden" | "botId" | "updatedAt">[] | undefined>,
  bots: Looked[],
  look: Input["look"],
  title: (space: Pick<SpaceSummary, "name" | "builtin" | "mine" | "by">) => string,
  previous: WidgetPanel[] = [],
): WidgetPanel[] {
  const out: WidgetPanel[] = [];
  for (const space of [...spaces.filter((one) => one.pinned), ...spaces.filter((one) => !one.pinned)]) {
    const read = contents[space.id];
    const name = cut(title(space), PANEL_WIDGET.title);
    const panels = read
      ? read
          .filter((panel) => !panel.hidden)
          .map((panel): WidgetPanel => {
            const bot = bots.find((one) => one.id === panel.botId);
            const face: LookInput = bot ? look(bot) : defaultLook(panel.botId ?? "");
            const colors = customColors(face);
            return {
              id: panel.id,
              spaceId: space.id,
              space: name,
              title: cut(panel.title, PANEL_WIDGET.title),
              ...panelHeadline(panel),
              head: face.head,
              palette: face.palette,
              eyes: face.eyes ?? "oval",
              ...(colors && { colors }),
              at: secs(panel.updatedAt),
            };
          })
      : previous.filter((panel) => panel.spaceId === space.id).map((panel) => ({ ...panel, space: name }));
    out.push(...panels);
  }
  return out.slice(0, PANEL_WIDGET.panels);
}

/** The newest run of each chat a person started (not a routine's or a panel's). */
function latestRuns(runs: RunSummary[]) {
  const latest = new Map<string, RunSummary>();
  for (const run of runs) {
    if (run.scheduleId != null || run.trigger === "scheduled" || run.panelId) continue;
    const before = latest.get(run.chatId);
    if (!before || run.time > before.time) latest.set(run.chatId, run);
  }
  return latest;
}

/**
 * Each shown bot's own chats (not a group's, a panel's, a routine's or archived ones), newest first,
 * found in one pass over all chats. Chats with the same time keep their order in `chats`.
 */
export function ownChats(chats: ChatSummary[], botIds: string[]): Map<string, ChatSummary[]> {
  // Indexed loops: on Hermes, iterators cost as much as the scans this saves for two bots.
  const own = new Map<string, ChatSummary[]>();
  for (let i = 0; i < botIds.length; i++) own.set(botIds[i], []);
  for (let i = 0; i < chats.length; i++) {
    const chat = chats[i];
    const bucket = own.get(chat.botId);
    if (!bucket || chat.botIds || chat.panelId || chat.archived || chat.schedules?.some((schedule) => schedule.routine)) continue;
    bucket.push(chat);
  }
  for (let i = 0; i < botIds.length; i++) own.get(botIds[i])!.sort((a, b) => b.time - a.time);
  return own;
}

// Snapshots also run for unrelated chat changes. Only compose the paths on a new widget object.
const drawings = new WeakMap<HomeWidget, HomeWidget>();
export function nativeWidget(widget: HomeWidget): HomeWidget {
  if (widget.drawing !== undefined) return drawnWidget(widget);
  if (!widget.icon || !widget.iconPaths?.length) return widget;
  const cached = drawings.get(widget);
  if (cached) return cached;
  const { icon, iconPaths, ...rest } = widget;
  // The launcher can resize an installed widget without synchronizing with the host again.
  // Keep the legacy size at the root. Each additional drawing is composed once per source object.
  const art = widgetArtwork(widget)!;
  for (const { value: size } of widgetSizes) {
    if (size !== widget.size) art[size] = widgetArtwork(widget, { ...widget, size });
  }
  const drawn = { ...rest, art };
  drawings.set(widget, drawn);
  return drawn;
}

// The native widgets paint only a drawing this app checked (widget-drawing.mjs). A newer version
// or a malformed face is dropped, so the extension draws `kind` and `items` and the other widgets
// stay. The checked copy carries only the fields this version knows. The legacy fields keep their
// usual native form for an extension that predates drawings. Stale handling stays native.
function drawnWidget(widget: HomeWidget): HomeWidget {
  const cached = drawings.get(widget);
  if (cached) return cached;
  const { drawing: _raw, ...legacy } = widget;
  const drawing = widgetDrawing(widget);
  const base = nativeWidget(legacy);
  const drawn: HomeWidget = drawing ? { ...base, drawing } : base;
  drawings.set(widget, drawn);
  return drawn;
}

/** One computer's part of the snapshot. */
export function computerPart({ name, bots, chats, runs, live, defaultProvider, models, usage, look, now, panels, widgets }: Input): WidgetComputer {
  const latest = latestRuns(runs);
  const chatParts: Record<string, WidgetChat[]> = {};
  const shown = bots.filter((bot) => !bot.hidden);
  // Pinned first, then the computer's own order (shared with the desktop app).
  const ordered = [...shown.filter((bot) => bot.pinned), ...shown.filter((bot) => !bot.pinned)];
  const own = ownChats(chats, ordered.map((bot) => bot.id));
  const day = inboxDay(now);
  const out: WidgetBot[] = ordered.map((bot) => {
    const state = botActivity(live, chats, bot.id, day);
    // All of the bot's chats: the widget previews three, but the chat at work may be further down.
    const mine = own.get(bot.id)!;
    chatParts[bot.id] = mine.slice(0, 3).map((chat) => {
      const run = latest.get(chat.id);
      const activity = chatActivity(live, chat.id);
      const asked = activity === "waiting" || activity === "needs-input";
      const working = !asked && (WORKING.has(activity) || (!!live?.active.includes(chat.id) && run?.status === "Working"));
      const chatState: WidgetChat["state"] = asked ? "needs-you" : working ? "working" : run && run.status !== "Working" ? (run.status === "Completed" ? "done" : "failed") : "idle";
      const provider = chat.model?.provider ?? bot.model?.provider ?? defaultProvider;
      return {
        id: chat.id,
        title: chat.title || "New chat",
        ...(provider && { provider }),
        state: chatState,
        label: asked ? "Needs you" : working ? activityLabel(activity) || "Working…" : chatState === "done" ? "Done" : chatState === "failed" ? "Stopped" : "",
        ...(run && { startedAt: secs(run.time) }),
        ...(run?.finished && run.status !== "Working" && { finishedAt: secs(run.finished) }),
      };
    });
    const request = live?.requests.find((item) => item.botId === bot.id && currentRequest(item, day));
    const ask = request ? (request.kind === "secure" ? "Open Botkins for secure input." : request.title) : undefined;
    const busy = request ? chats.find((chat) => chat.id === request.chatId) : mine.find((chat) => live?.active.includes(chat.id));
    const busyRun = busy ? latest.get(busy.id) : undefined;
    const lookNow = look(bot);
    const colors = customColors(lookNow);
    const provider = bot.model?.provider ?? defaultProvider;
    return {
      id: bot.id,
      name: bot.name,
      role: bot.role,
      head: lookNow.head,
      palette: lookNow.palette,
      eyes: lookNow.eyes ?? "oval",
      ...(colors && { colors }),
      ...(provider && { provider }),
      state,
      label: activityLabel(state) || bot.role,
      ...(bot.pinned && { pinned: true as const }),
      ...(busy && (request || state !== "idle") && { chat: { id: busy.id, title: busy.title || "New chat", ...(busyRun?.status === "Working" && { startedAt: secs(busyRun.time) }) } }),
      ...(ask && { ask }),
      ...(request && !request.nodeJob && { requestId: request.id }),
    };
  });
  const names: Record<string, string> = {};
  for (const model of models ?? []) if (!names[model.id]) names[model.id] = model.name;
  return {
    name,
    at: secs(now),
    bots: out,
    chats: chatParts,
    ...(usage?.items && { usage: usage.items, ...(usage.fetchedAt && { usageAt: secs(usage.fetchedAt) }) }),
    models: names,
    ...(panels?.length && { panels }),
    ...(widgets?.length && { widgets: widgets.map(nativeWidget) }),
  };
}

/**
 * The snapshot with one computer's part brought up to date. Parts of computers no longer paired
 * are dropped; a computer's last usage and model names are kept when this look has none.
 * `inUse` defaults to `serverId`; unified mode passes the active host so looping over pooled hosts
 * does not overwrite `inUse` with the last synced computer.
 */
export function withComputer(
  previous: WidgetSnapshot | undefined,
  serverId: string,
  part: WidgetComputer,
  paired: string[],
  now: number,
  inUse = serverId,
): WidgetSnapshot {
  const computers: Record<string, WidgetComputer> = {};
  for (const id of paired) if (previous?.computers[id] && id !== serverId) computers[id] = previous.computers[id];
  const before = previous?.computers[serverId];
  computers[serverId] = {
    ...part,
    ...(!part.usage && before?.usage && { usage: before.usage, ...(before.usageAt && { usageAt: before.usageAt }) }),
    models: Object.keys(part.models).length ? part.models : (before?.models ?? {}),
  };
  return { v: 1, at: secs(now), inUse, computers };
}

/** Whether two snapshots show the same thing (the time they were written aside). */
export const sameSnapshot = (a: WidgetSnapshot | undefined, b: WidgetSnapshot) => !!a && changedKinds(widgetPrints(a), widgetPrints(b)).length === 0;

/** The widget kinds the app reloads when what they show changes (targets/widgets). */
export const WIDGET_KINDS = ["BotkinsBot", "BotkinsCrew", "BotkinsUsage", "BotkinsPanel", "BotkinsCustom", "BotkinsMission"] as const;
export type WidgetKind = (typeof WIDGET_KINDS)[number];
/** What each widget kind reads from a snapshot, as one string per kind, without the times it was written. */
export type WidgetPrints = Record<WidgetKind, string>;

/**
 * One print per widget kind. Each part of the snapshot is turned into JSON once, so comparing two
 * snapshots costs about one JSON.stringify of the new one (the old prints are kept).
 */
export function widgetPrints(snapshot: WidgetSnapshot): WidgetPrints {
  const head = (snapshot.inUse ?? "") + "|";
  let bot = head;
  let crew = head;
  let usage = head;
  let panel = head;
  let custom = "";
  for (const id of Object.keys(snapshot.computers).sort()) {
    const c = snapshot.computers[id]!;
    const name = id + ":" + JSON.stringify(c.name);
    const bots = JSON.stringify(c.bots);
    const used = JSON.stringify(c.usage ?? null) + (c.usageAt ?? "");
    // A Botkin's widget names its chats' models and can show its provider's limit.
    bot += name + bots + JSON.stringify(c.chats) + JSON.stringify(c.models) + used + ";";
    crew += name + bots + ";";
    usage += name + used + ";";
    panel += name + JSON.stringify(c.panels ?? null) + ";";
    if (c.widgets?.length) custom += name + JSON.stringify(c.widgets) + ";";
  }
  // Renew unchanged live data at most once per ten-minute window.
  const m = snapshot.mission;
  const mission = m ? JSON.stringify({ ...m, at: Math.floor(m.at / 600) }) : "";
  return { BotkinsBot: bot, BotkinsCrew: crew, BotkinsUsage: usage, BotkinsPanel: panel, BotkinsCustom: custom, BotkinsMission: mission };
}

/** The widget kinds whose data differs between two sets of prints (all of them when there was none before). */
export function changedKinds(before: WidgetPrints | undefined, after: WidgetPrints): WidgetKind[] {
  return WIDGET_KINDS.filter((kind) => !before || before[kind] !== after[kind]);
}

/**
 * What a write does: nothing when no kind changed; reload only the changed kinds that are installed
 * (`installed` null: not known, reload every changed kind). With nothing installed to reload, the
 * file is still written when the app is not in front (the Share sheet and Live Activities read it
 * too), and skipped while it is.
 */
export function widgetWrite(changed: readonly WidgetKind[], installed: readonly string[] | null, front: boolean): { write: false } | { write: true; reload: WidgetKind[] } {
  if (!changed.length) return { write: false };
  const reload = installed ? changed.filter((kind) => installed.includes(kind)) : [...changed];
  if (!reload.length && front) return { write: false };
  return { write: true, reload };
}
