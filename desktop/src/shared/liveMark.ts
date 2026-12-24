// The marks to the left of the typing dots: the apps, bots and kinds of work the turn is on now.
// Both apps use it (LiveSegment.tsx, LiveBubble.tsx on the phone) and draw them with their own icons.
// Pure logic only.
import { composioApps, type ComposioKits } from "./composioMark.ts";

export type LiveMark =
  | { kind: "bot"; key: string; botId: string; name: string }
  /** `logo` is an app's own picture, as the Apps screen shows it. Without one it is the icon of `id`. */
  | { kind: "app"; key: string; id: string; name: string; logo?: string | null }
  /** `tool` is a kind of work ("read", "command"), or "web", "images" or "places" for a search. */
  | { kind: "tool"; key: string; tool: string };

type Call = { id: string; name: string; status: string; input?: string; finished?: number; agentId?: string; background?: boolean };
type MarkContext = {
  run: { teamwork?: readonly { toolCallId?: string; botId: string }[] } | undefined;
  bots: readonly { id: string; name: string }[];
  /** The step's line in the chat (chatActivity.ts `toolLine`). */
  line: { marks: readonly string[]; icon?: string };
  /** The app's id for a site or service name, when this app has its icon. */
  iconOf: (name: string) => string | undefined;
  /** The step's kind of work. */
  tool: string;
  /** The apps of the Apps screen, once they are loaded. */
  kits?: ComposioKits;
};

/** The turn's own calls under way, oldest first. A helper's calls and background commands are not. */
export const activeCalls = <S extends Call>(steps: readonly S[] | undefined): S[] =>
  (steps ?? []).filter(step => step.status === "Running" && step.finished == null && !step.agentId && !step.background);

const tool = (name: string): LiveMark => ({ kind: "tool", key: "tool:" + name, tool: name });

/** The teammate a call names, for a computer that doesn't link the ask to its call. */
function teammateOf(input: string | undefined): string | undefined {
  try {
    const name = (JSON.parse(input ?? "") as { teammate?: unknown } | null)?.teammate;
    return typeof name === "string" ? name.trim().replace(/^@/, "").toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** A bot that was asked shows its face, an app its icon, and anything else an icon for its kind of work. */
export function liveMark(step: Call, { run, bots, line, iconOf, tool: kind }: MarkContext): LiveMark {
  const asked = run?.teamwork?.find(ask => ask.toolCallId === step.id);
  const asks = /(?:^|_)(?:ask_teammate|ask_bot)$/.test(step.name);
  // A node_* call is recorded as an ask too, but it runs a tool on another computer.
  if (asks || (asked && !asked.botId.startsWith("node:"))) {
    const name = asked ? undefined : teammateOf(step.input);
    const bot = bots.find(one => asked ? one.id === asked.botId : one.name.toLowerCase() === name);
    return bot ? { kind: "bot", key: "bot:" + bot.id, botId: bot.id, name: bot.name } : tool("helper");
  }
  if (/(?:^|_)subagent_run$/.test(step.name)) return tool("helper");
  // More than one mark is a search across sites. No single one of them stands for it.
  const name = line.marks.length === 1 ? line.marks[0] : undefined;
  // An app without an icon here gets its lettered tile, so two of them don't look like one source.
  const id = name && (iconOf(name) ?? (line.icon || name.toLowerCase() === "botkins" ? undefined : name.toLowerCase()));
  if (name && id) return { kind: "app", key: "app:" + id, id, name };
  return tool(line.icon ?? (line.marks.length > 1 ? "web" : kind));
}

/** A call's marks: one, or one for each app that a Composio call works in. A logo has a key of its own, so it takes the place of the plain mark once the apps are loaded. */
export function liveMarks(step: Call, context: MarkContext): LiveMark[] {
  const apps = context.kits ? composioApps(step, context.kits) : [];
  return apps.length ? apps.map(({ slug, name, logo }) => ({ kind: "app", key: "logo:" + slug, id: slug, name, logo })) : [liveMark(step, context)];
}

/** What the bubble says of its newest call, when its marks say it better than the call's own words. */
export function markWords(marks: readonly LiveMark[]): string | undefined {
  if (marks[0]?.kind === "bot") return "Asking " + marks[0].name;
  const apps = marks.filter((mark) => mark.kind === "app" && mark.logo !== undefined).map((mark) => (mark as { name: string }).name);
  if (!apps.length) return undefined;
  return "Using " + (apps.length > 1 ? apps.slice(0, -1).join(", ") + " and " + apps.at(-1) : apps[0]);
}

export const MARKS_SHOWN = 3;
/** Calls to the same source share one mark. `more` counts the calls whose mark isn't shown. */
export function groupMarks(marks: readonly LiveMark[]): { shown: LiveMark[]; more: number } {
  const seen = new Map<string, LiveMark>();
  for (const mark of marks) if (!seen.has(mark.key)) seen.set(mark.key, mark);
  const shown = [...seen.values()].slice(0, MARKS_SHOWN);
  return { shown, more: marks.filter(mark => !shown.some(one => one.key === mark.key)).length };
}

/** What the bubble draws. `key` changes only when the picture does. */
export type BubbleMarks<Icon> = { key: string; icons: readonly { key: string; icon: Icon }[]; more: number };
export const NO_MARKS: BubbleMarks<never> = { key: "+0", icons: [], more: 0 };

/** The bubble waits this long before it changes its marks, so a call shorter than that never flashes. */
export const MARK_SETTLE_MS = 120;
export const MARK_SWAP_MS = 180;
const EDGE = 13, MARK = 20, STEP = 24, DOTS = 34, MORE = 26;
/** Where a mark starts, from the bubble's left edge. */
export const markLeft = (index: number) => EDGE + index * STEP;
/** The bubble's width, and where its dots start. */
export function bubbleSize(marks: number, more: number): { width: number; dots: number } {
  if (!marks) return { width: 76, dots: 21 };
  const dots = markLeft(marks - 1) + MARK + (more ? MORE : 0) + 8;
  return { width: dots + DOTS + EDGE, dots };
}
