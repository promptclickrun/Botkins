// The rail over the message box, on the desktop app and the phone: one glass capsule with a
// segment for each thing attached to the chat right now (its side pane, its agents, and more as
// features add them), and nothing when there is none. The owner's rule (2026-12-10): a segment
// shows only while its thing is happening or active, or when it happened in the chat's latest
// turn. Nothing from an earlier turn stays in the rail, and nothing that is always available
// (the file explorer, settings) belongs in it. Adapted from T3 Code's floating working
// control (apps/mobile/src/features/threads/floating-working-control.tsx, MIT; see
// THIRD-PARTY-NOTICES.txt). Pure logic only: both apps import it, so it has no React, DOM or
// native imports, and none from beside it (Node runs the desktop's tests on this file as it is).
// Each app draws the segments and runs their taps.

/** What the Agents segment reads of a worker row (`ChildWorkRow` in childWork.ts). */
type RailWorker = { runId: string; status: "running" | "waiting" | "done" | "failed" | "stopped" };
const isWorking = (row: RailWorker) => row.status === "running" || row.status === "waiting";

/** Where each segment sits, left to right. A new segment picks a number between or after these. The turn under way leads. */
export const RAIL_ORDER = { live: 0, pane: 10, agents: 20, pulls: 30 } as const;

/** How a segment's words are coloured: live work, something waiting on the person, or at rest. */
export type RailTone = "active" | "attention" | "muted";

/** What a segment says. Each app adds its icon from `icon` and what a tap does. */
export type RailSegmentWords = {
  key: string;
  /** Left to right, low first (RAIL_ORDER). */
  order: number;
  /** A name the app turns into its icon: "agents", "screen", "panel", or one a feature adds. */
  icon: string;
  /** A short count or word beside the icon ("1/2", "3"), or none. */
  text?: string;
  /** What a screen reader says: what it is, and its state. */
  spoken: string;
  /** What a tap does, in words. */
  hint: string;
  tone?: RailTone;
  /** What it opens is showing now (the side pane open beside the chat). */
  selected?: boolean;
  /** Work runs under it: the icon may pulse while on screen. */
  busy?: boolean;
  /** The live segment's clock ("0:42"), drawn after its words in a quieter colour. */
  clock?: string;
};

/** "0:00", "0:42", "12:05", "1:02:09": how long the turn under way has run. */
export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? hours + ":" + String(minutes).padStart(2, "0") + ":" + seconds : minutes + ":" + seconds;
}

const spokenSpan = (ms: number) => {
  const seconds = Math.max(1, Math.round(ms / 1000));
  const part = (n: number, one: string) => (n ? n + " " + one + (n === 1 ? "" : "s") : "");
  if (seconds < 60) return part(seconds, "second");
  if (seconds < 3600) return [part(Math.floor(seconds / 60), "minute"), part(seconds % 60, "second")].filter(Boolean).join(" ");
  return [part(Math.floor(seconds / 3600), "hour"), part(Math.floor((seconds % 3600) / 60), "minute")].filter(Boolean).join(" ");
};

/** Keep a useful word fragment, not just an ellipsis. Measure the slot and the other
 * buttons independently of the live label, so switching to the brain can never latch it shut. */
export function railFit(width: number, controls: number, clockWidth: number, em: number) {
  if (width <= 0) return { brain: false, wrap: false }; // not measured yet
  const room = width - controls;
  // 10 on each edge, a 7-point dot, two 5-point gaps, and a short readable label.
  return { brain: room < 37 + clockWidth + 3.5 * em, wrap: room < 44 };
}

/** The turn under way as the live segment reads it. */
export type RailTurn = {
  /** When it started. */
  since: number;
  /** Its own steps so far. */
  steps: number;
  /** What it is doing now, in the app's words ("Running tests", a thought's heading); none says Working. */
  doing?: string;
  /** It waits on the person (a question, an approval). */
  waiting?: boolean;
  /** The bot's name, for a screen reader. */
  who?: string;
};

/**
 * The live segment: while a turn runs, its current step and clock sit first in the rail, where
 * they move, instead of in the conversation ("● Running tests 0:42"). A tap opens the turn's
 * activity. Gone once the turn ended.
 */
export function liveRailSegment(turn: RailTurn | null | undefined, now: number): RailSegmentWords | null {
  if (!turn) return null;
  const doing = turn.waiting ? "Needs you" : turn.doing?.trim().replace(/(…|\.\.\.)$/, "") || "Working";
  const elapsed = Math.max(0, now - turn.since);
  const lead = turn.who ? turn.who + (turn.waiting ? " needs you" : " is " + doing[0].toLowerCase() + doing.slice(1)) : doing;
  const count = turn.steps ? turn.steps + (turn.steps === 1 ? " step" : " steps") : "";
  return {
    key: "live",
    order: RAIL_ORDER.live,
    icon: "live",
    text: doing,
    clock: clock(elapsed),
    spoken: [lead, spokenSpan(elapsed), count].filter(Boolean).join(", "),
    hint: "Opens this turn's activity",
    tone: turn.waiting ? "attention" : "active",
    busy: !turn.waiting,
  };
}

/**
 * The Agents segment: running of this turn's workers ("1/2"), shown while any worker works, or
 * when the chat's latest turn ran some (`activeRunId` is that turn's run, under way or just
 * finished: "2 done" stays until the next message, because the rail is the way to what they did).
 * The turn's workers are that turn's and those of any turn a worker still runs for, so an earlier
 * turn's finished workers don't count and the segment goes with the next turn.
 */
export function agentsRailSegment(rows: readonly RailWorker[], activeRunId?: string): RailSegmentWords | null {
  if (!rows.some(isWorking) && !(activeRunId && rows.some((row) => row.runId === activeRunId))) return null;
  const runs = new Set(rows.filter(isWorking).map((row) => row.runId));
  if (activeRunId) runs.add(activeRunId);
  const turn = rows.filter((row) => isWorking(row) || runs.has(row.runId));
  const live = turn.filter(isWorking).length;
  const waiting = turn.filter((row) => row.status === "waiting").length;
  const base = { key: "agents", order: RAIL_ORDER.agents, icon: "agents", hint: "Opens this chat's agents" };
  if (!live) return { ...base, text: turn.length + " done", spoken: "Agents, " + turn.length + " finished", tone: "muted", busy: false };
  return {
    ...base,
    text: live + "/" + turn.length,
    spoken: "Agents, " + live + " of " + turn.length + " working" + (waiting ? ", " + waiting + " needs you" : ""),
    tone: waiting ? "attention" : "active",
    busy: true,
  };
}

/** A side pane tab as the rail reads it. */
export type RailPanel = { id: string; kind: string; title?: string };

/**
 * The side pane's segment: shown when the chat's pane holds something. Its icon follows the newest
 * tab (a monitor for the computer's screen, a panel for anything else), with the count past one.
 * Selected while the pane shows beside the chat.
 */
export function paneRailSegment(panels: readonly RailPanel[] | undefined, shown: boolean): RailSegmentWords | null {
  const newest = panels?.at(-1);
  if (!panels || !newest) return null;
  const count = panels.length;
  const name = newest.title?.trim() || (newest.kind === "screen" ? "your computer's screen" : "1 tab");
  return {
    key: "pane",
    order: RAIL_ORDER.pane,
    icon: newest.kind === "screen" ? "screen" : "panel",
    ...(count > 1 ? { text: String(count) } : {}),
    spoken: "Side pane, " + (count > 1 ? count + " tabs" : name),
    hint: shown ? "The side pane is open" : "Opens the side pane",
    tone: "muted",
    selected: shown,
  };
}

/**
 * The pull requests segment: shown when the chat's messages name a pull request (`count` of them,
 * the newest few). One opens at a tap; several show as a short list first. Selected while that
 * list is open.
 */
export function pullsRailSegment(count: number, open = false): RailSegmentWords | null {
  if (!(count > 0)) return null;
  const many = count > 1;
  return {
    key: "pulls",
    order: RAIL_ORDER.pulls,
    icon: "pulls",
    ...(many ? { text: String(count) } : {}),
    spoken: many ? "Pull requests, " + count : "Pull request",
    hint: many ? "Shows this chat's pull requests" : "Opens this chat's pull request",
    tone: "muted",
    selected: open,
  };
}

/** The segments to draw: absent ones left out, the rest by `order` (then key), each key once (the first wins). */
export function railSegments<S extends { key: string; order: number }>(list: readonly (S | null | undefined)[]): S[] {
  const seen = new Set<string>();
  const kept: S[] = [];
  for (const segment of list) {
    if (!segment || seen.has(segment.key)) continue;
    seen.add(segment.key);
    kept.push(segment);
  }
  return kept.sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
}
