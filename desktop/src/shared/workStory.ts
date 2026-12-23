// A turn's work in the conversation, on the desktop app and the phone: "Work in chat" (the
// owner's pick, 2026-12-09, direction C of the work-display mockups). A finished turn is one quiet
// line above its reply ("Completed · 22 events · 3m 12s"); opened, it is a short list on a hairline: each
// thought as one muted line, and between two thoughts one line for the whole stretch of work
// ("Read 3 files, searched files"), with the stretch's time. A failed step is never folded into a
// stretch's words: it is a line of its own, with what failed. So a 40-step turn with three thoughts
// opens to six lines. The live disclosure above the typing dots uses the same groups.
//
// Pure logic only: both apps import it, so it has no React, DOM or native imports, and none from
// beside it (Node runs the desktop's tests on this file as it is). Each app classifies a step and
// says a run of steps of one kind in its own words (activityModel's), and draws the lines.

export const WORK_IN_CHAT_CAP = "work-in-chat-v1" as const;
export const CHAT_DISPLAY_SWITCHES_CAP = "chat-display-switches-v1" as const;

/** What the story reads of a step. The app fills in `kind` and `headline` with its own words. */
export type StoryWorkStep = {
  id: string;
  /** "Running", "Done", "Failed", … */
  status: string;
  started: number;
  finished?: number;
  /** Its kind of work ("read", "edit", "command", …), to count the stretch's steps by kind. */
  kind: string;
  /** The step as one line ("npm test checkout"): a failed step's line says it. */
  headline: string;
  /** Full path when supplied. A basename alone cannot identify a file. */
  readPath?: string;
  /** Lines an edit added and removed. */
  added?: number;
  removed?: number;
  /** What failed, at most two lines (`errorExcerpt`). */
  error?: string;
};

/** One thing in a turn, in the order it happened. */
export type StoryEntry =
  | { kind: "step"; key: string; step: StoryWorkStep }
  /** A thought, something the bot said before it moved on, or where the person steered or answered. */
  | { kind: "thought" | "said" | "person"; key: string; text: string };

export type StoryLine =
  | { kind: "thought" | "said" | "person"; key: string; text: string }
  | {
      kind: "stretch";
      key: string;
      /** "Edited 2 files +15 −13, ran 2 commands". */
      words: string;
      /** From its first step's start to its last step's end; none while a step still runs. */
      ms?: number;
      time: string;
      stepIds: string[];
      running: boolean;
      spoken: string;
    }
  | { kind: "failed"; key: string; words: string; error?: string; ms?: number; time: string; stepId: string; spoken: string };

/** The app's words for a run of steps of one kind: "Read 3 files", "Ran a command". */
export type StepWords = (steps: StoryWorkStep[]) => string;

const MINUS = "−";
const lower = (text: string) => (text ? text[0].toLowerCase() + text.slice(1) : text);

/**
 * A thought or something said, as the plain words a story line shows. They are written in Markdown
 * (a thought often starts with a bold title), and a muted line of text draws none of it: the marks
 * go, the words and the line breaks stay, and a title keeps its own line.
 */
export function plainNote(text: string): string {
  return text
    .replace(/```[^\n]*\n?/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]{0,3}(#{1,6}|>)[ \t]+/gm, "")
    .replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/(^|[^\w*_])([*_])(?=\S)([^*_\n]*?\S)\2(?![\w*_])/g, "$1$3")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** An attachment stays on the canvas. Only the accompanying prose is progress. */
export function updateWords(text: string): string {
  return text.replace(/^[ \t]*MEDIA:.*$/gm, "").trim();
}

/** Before the parent finishes, use its last recorded work boundary. No wall clock or
 * worker timestamp: streaming tokens and a late command must not tick this label. */
export function workDuration(run: { status: string; time: number; finished?: number; usage?: { durationMs?: number }; reasoning?: readonly { finished?: number }[] }, own: readonly { finished?: number }[]) {
  if (run.finished != null) return run.finished - run.time;
  if (run.usage?.durationMs != null) return run.usage.durationMs;
  if (run.status !== "Working") return undefined;
  let last = run.time;
  for (const step of own) if (step.finished != null) last = Math.max(last, step.finished);
  for (const thought of run.reasoning ?? []) if (thought.finished != null) last = Math.max(last, thought.finished);
  return last > run.time ? last - run.time : undefined;
}

/** "52s", "1m 15s", "1h 1m": a time as shown. */
export function workTime(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m " + (seconds % 60) + "s";
  return Math.floor(seconds / 3600) + "h " + Math.floor((seconds % 3600) / 60) + "m";
}

const unit = (n: number, one: string) => n + " " + one + (n === 1 ? "" : "s");
/** "42 seconds", "2 minutes 14 seconds", "1 hour 2 minutes": a time as a screen reader says it. */
export function spokenTime(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return unit(seconds, "second");
  if (seconds < 3600) return [unit(Math.floor(seconds / 60), "minute"), seconds % 60 ? unit(seconds % 60, "second") : ""].filter(Boolean).join(" ");
  const minutes = Math.floor((seconds % 3600) / 60);
  return [unit(Math.floor(seconds / 3600), "hour"), minutes ? unit(minutes, "minute") : ""].filter(Boolean).join(" ");
}

const ERROR_WORDS = /error|fail|✕|×|✗|expected|exception|cannot|can't|not found|denied|refused|timed? ?out/i;

/** What failed, from a step's output: the first two lines that say so, else its last two; each at most 120 characters. */
export function errorExcerpt(output: string | undefined): string | undefined {
  const lines = (output ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return undefined;
  const first = lines.findIndex((line) => ERROR_WORDS.test(line) && !/^tests?:/i.test(line));
  const picked = first >= 0 ? lines.slice(first, first + 2) : lines.slice(-2);
  return picked.map((line) => (line.length > 120 ? line.slice(0, 119) + "…" : line)).join("\n");
}

function span(steps: StoryWorkStep[]): number | undefined {
  if (steps.some((step) => typeof step.finished !== "number")) return undefined;
  const start = Math.min(...steps.map((step) => step.started));
  const end = Math.max(...steps.map((step) => step.finished as number));
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : undefined;
}

/** A stretch's words: each kind of work once, in the order it first came, at most two, with an edit's lines. */
function stretchWords(steps: StoryWorkStep[], words: StepWords): { shown: string; spoken: string } {
  const kinds = new Map<string, StoryWorkStep[]>();
  const reads = new Set<string>();
  for (const step of steps) {
    if (step.readPath) {
      if (reads.has(step.readPath)) continue;
      reads.add(step.readPath);
    }
    const list = kinds.get(step.kind);
    if (list) list.push(step);
    else kinds.set(step.kind, [step]);
  }
  const shown: string[] = [];
  const spoken: string[] = [];
  for (const group of [...kinds.values()].slice(0, 2)) {
    const said = words(group);
    const added = group.reduce((sum, step) => sum + (step.added ?? 0), 0);
    const removed = group.reduce((sum, step) => sum + (step.removed ?? 0), 0);
    const lines = added || removed;
    const index = shown.length;
    const base = index ? lower(said) : said;
    shown.push(lines ? base + " +" + added + " " + MINUS + removed : base);
    spoken.push(lines ? base + ", " + unit(added, "line") + " added, " + removed + " removed" : base);
  }
  if (kinds.size > 2) {
    shown.push("+" + (kinds.size - 2) + " more");
    spoken.push(unit(kinds.size - 2, "other activity type"));
  }
  return { shown: shown.join(", "), spoken: spoken.join(", ") };
}

/**
 * The turn as story lines. Thoughts, what the bot said and where the person steered stay as they
 * are; the steps between two of them are one line, except a failed step, which is a line of its own
 * where it came (so a stretch can be cut in two by it).
 */
export function storyLines(entries: readonly StoryEntry[], words: StepWords): StoryLine[] {
  const lines: StoryLine[] = [];
  let run: StoryWorkStep[] = [];
  const seal = () => {
    if (!run.length) return;
    const ms = span(run);
    const running = run.some((step) => step.status === "Running");
    const said = stretchWords(run, words);
    const time = ms === undefined ? "" : workTime(ms);
    lines.push({
      kind: "stretch",
      key: "stretch:" + run[0].id,
      words: said.shown,
      ...(ms !== undefined && { ms }),
      time,
      stepIds: run.map((step) => step.id),
      running,
      spoken: said.spoken + ", " + (ms === undefined ? "running" : spokenTime(ms)),
    });
    run = [];
  };
  for (const entry of entries) {
    if (entry.kind !== "step") {
      seal();
      lines.push({ kind: entry.kind, key: entry.key, text: plainNote(entry.text) });
      continue;
    }
    const step = entry.step;
    if (step.status !== "Failed") {
      run.push(step);
      continue;
    }
    seal();
    const ms = typeof step.finished === "number" ? Math.max(0, step.finished - step.started) : undefined;
    const time = ms === undefined ? "" : workTime(ms);
    lines.push({
      kind: "failed",
      key: "failed:" + step.id,
      words: step.headline,
      ...(step.error && { error: step.error }),
      ...(ms !== undefined && { ms }),
      time,
      stepId: step.id,
      spoken: "Failed: " + step.headline + (ms === undefined ? "" : ", " + spokenTime(ms)) + (step.error ? ". " + step.error.split("\n").join(". ") : ""),
    });
  }
  seal();
  return lines;
}

/** How a turn ended when it didn't finish. */
export type WorkEnding = "failed" | "timed-out" | "interrupted" | "stopped";

/** What a finished turn's opened folder holds, for its one count. */
export type WorkHeld = {
  /** The ids of its calls and other actions, failed ones too. */
  calls: readonly string[];
  /** What the bot wrote along the way. */
  updates: readonly string[];
  /** A turn saved before its steps were kept has only how many there were. */
  older?: number;
};

/**
 * The events in a finished turn's folder: each call and action, each written update, and each helper
 * or background command with a row of its own (`rows`, their ids). A helper shares its id with the
 * call that started it, so it counts once. Thoughts and what the person said are not events.
 */
export function workEvents({ calls, updates, older = 0 }: WorkHeld, rows: readonly string[] = []): number {
  return new Set([...calls, ...rows]).size + updates.filter((text) => updateWords(text)).length + older;
}

/**
 * The folded line above a reply: "Completed · 22 events · 3m 12s". A turn that failed or was stopped
 * says that in place of "Completed". Failed calls are not counted apart: they show inside. `extra`
 * ("2 still running") is said last. The time is left out when nobody knows it.
 */
export function workLine(facts: { took?: number; events: number; ending?: WorkEnding; attention?: boolean; extra?: string }): {
  lead: string;
  text: string;
  spoken: string;
} {
  const { took, events, ending, attention, extra = "" } = facts;
  const timed = typeof took === "number" && took > 0;
  const state = ending === "stopped" ? "Stopped" : ending ? "Failed" : attention ? "Needs attention" : "Completed";
  const said = [state, events ? unit(events, "event") : ""];
  const lead = [...said, timed ? workTime(took) : ""].filter(Boolean).join(" · ");
  return {
    lead,
    text: [lead, extra].filter(Boolean).join(" · "),
    spoken: [...said, timed ? spokenTime(took) : "", extra].filter(Boolean).join(", "),
  };
}

/**
 * The failed calls a turn that didn't complete stopped on: nothing succeeded after them. They stay
 * outside the fold. A turn that completed went on past its failures, which show inside.
 */
export function stuckSteps<S extends { status: string }>(steps: readonly S[], ending: WorkEnding | undefined): S[] {
  if (!ending || ending === "stopped") return [];
  const done = steps.map(step => step.status).lastIndexOf("Done");
  return steps.slice(done + 1).filter(step => step.status === "Failed");
}

// ── Settings › Chat › Work in chat ───────────────────────────────────────────────────────────────

/**
 * Live work only. Off keeps the dots, Lines keeps the log closed until it is
 * asked for, Full opens it. Every completed turn starts collapsed.
 */
export type WorkInChat = "off" | "lines" | "full";
export const WORK_IN_CHAT: readonly WorkInChat[] = ["off", "lines", "full"];
export const isWorkInChat = (value: unknown): value is WorkInChat => value === "off" || value === "lines" || value === "full";

/**
 * The one choice from the two it replaces, Steps and Thinking, in the phone's words (show, hide) or
 * the synced ones (open, hidden): Open steps or Open thinking was a person asking to see the work,
 * which is Full; everything else (Folded, Failed only, Hidden thinking) is Lines. Off had no pair.
 */
export function workFromPair(steps: unknown, thinking: unknown): WorkInChat {
  const open = (value: unknown) => value === "open" || value === "show";
  return open(steps) || open(thinking) ? "full" : "lines";
}

/** The pair an older computer or phone reads (the synced words): Off is folded steps and hidden thinking. */
export function pairOfWork(work: WorkInChat): { steps: "open" | "folded"; thinking: "open" | "folded" | "hidden" } {
  if (work === "full") return { steps: "open", thinking: "open" };
  return { steps: "folded", thinking: work === "off" ? "hidden" : "folded" };
}

/**
 * The three independent Chat visibility switches (Updates, Thinking, Tool calls), settled from a
 * saved record. Work controls live presentation only. A saved Off without explicit
 * switches still gets the same completed history as Lines.
 */
export function settleWorkSwitches(
  saved: { work?: unknown; showThinking?: unknown; tools?: unknown; thinking?: unknown; updates?: unknown } | null | undefined,
  legacyShowThinking?: boolean,
): { updates: boolean; showThinking: boolean; tools: boolean } {
  const work = isWorkInChat(saved?.work) ? saved.work : undefined;
  const updates = typeof saved?.updates === "boolean" ? saved.updates : true;
  const showThinking = typeof saved?.showThinking === "boolean"
    ? saved.showThinking
    : work !== undefined || !(saved?.thinking === "hidden" || saved?.thinking === "hide" || legacyShowThinking === false);
  const tools = typeof saved?.tools === "boolean" ? saved.tools : true;
  return { updates, showThinking, tools };
}

/**
 * Reconciles incoming synced `chatDisplay` switches against this device's current choices.
 * Explicit `showThinking` / `tools` booleans from a newer host always apply; an older host's
 * `thinking` choice applies unless it is merely echoing this device's own `work: "off"` pair.
 */
export function syncedSwitches(
  received: { work?: unknown; showThinking?: unknown; tools?: unknown; thinking?: unknown; updates?: unknown },
  current: { work: WorkInChat; showThinking: boolean; tools: boolean; updates: boolean },
): Partial<{ updates: boolean; showThinking: boolean; tools: boolean }> {
  const patch: Partial<{ updates: boolean; showThinking: boolean; tools: boolean }> = {};
  if (typeof received.updates === "boolean" && received.updates !== current.updates) {
    patch.updates = received.updates;
  }
  if (typeof received.showThinking === "boolean") {
    if (received.showThinking !== current.showThinking) patch.showThinking = received.showThinking;
  } else if (received.thinking !== undefined) {
    const norm = received.thinking === "hide" ? "hidden" : received.thinking;
    const incoming = norm !== "hidden";
    const echoedOwnOff = received.work === undefined && current.work === "off" && norm === "hidden";
    if (!echoedOwnOff && incoming !== current.showThinking) patch.showThinking = incoming;
  }
  if (typeof received.tools === "boolean" && received.tools !== current.tools) {
    patch.tools = received.tools;
  }
  return patch;
}

/**
 * What a device keeps when a synced record arrives (undefined: no change). A record that says
 * `work` is followed. One without it came from an older device: its pair is read, except when it is
 * the pair of this device's own choice, which an older computer sends back (Off, which has no pair
 * of its own, would otherwise come back as Lines).
 */
export function syncedWork(received: { work?: unknown; steps?: unknown; thinking?: unknown }, current: WorkInChat): WorkInChat | undefined {
  if (received.work !== undefined) return isWorkInChat(received.work) && received.work !== current ? received.work : undefined;
  if (received.steps === undefined && received.thinking === undefined) return undefined;
  const mine = pairOfWork(current);
  const norm = (value: unknown) => (value === "show" ? "open" : value === "hide" ? "hidden" : value);
  const steps = received.steps === undefined ? mine.steps : norm(received.steps);
  const thinking = received.thinking === undefined ? mine.thinking : norm(received.thinking);
  if (steps === mine.steps && thinking === mine.thinking) return undefined;
  const next = workFromPair(steps, thinking);
  return next === current ? undefined : next;
}
