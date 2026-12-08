// A chat in the order things happened: the person's message, then the bot's thinking, steps and
// text, a steer or an answer the person gave while it worked, what the bot did next, and its reply.
// A turn that ended without a reply says how it ended. No React Native imports, so
// tests/turn.test.ts runs it. What the computer sends for this is docs/turn-timeline.md.
//
// A computer with "turn-timeline-v1" sends the text a bot wrote before a step, a steer or a
// request as interim messages, and the person's answers as messages, each with its time. An older
// computer (the desktop app up to 0.15.x) sends one growing string for the reply so far, a time on
// each step and steer but none on the reply. There the phone does the best it can: it places
// steers by their time, and while it watches a turn it notes how long the text was when each step,
// steer or thought first showed (`RunMarks`), so the text can be cut where they came.
//
// Steps and Thinking and updates independently select the live canvas rows. A turn’s rail keeps
// its calls. Fold finished steps determines whether the work collapses once the turn ends.
import { isSilentMessage } from "../../../link-host/silent-reply.mjs";
import { a2uiPromptKind } from "../../../link-host/a2ui-prompt.mjs";
import type { Message, PanePanel, Reasoning, Run, Step, Subagent } from "@/link/types";
import type { RouteStep } from "@/features/models/modelRouter";
import { isBridgeWrapperTool, isLookupStep, isStepCoveredByRail, stepHeadline } from "./activityModel";
import { crewOf, finishedCrewLine } from "./activityStory";
import { isAnswerReceipt } from "./agentRailModel";
import { callDividers, type CallDivider } from "./agentCalls";
import { filterRunForWorkerLedger } from "./childWork";
import { crewFace } from "./crew";
import { type FoldEntry, foldLine, foldParts, liveLine, type StepsChoice, stepCount } from "./fold";
import { collectReplyMediaAndSurfaces, interimCanvasPayload } from "./interimMedia";
import { islandStatus, receiptLine } from "./islandModel";
import { keptLine, openLine } from "./keep";

export const TIMELINE_V1 = "turn-timeline-v1";

export type TurnPrefs = {
  steps: StepsChoice;
  thinking: "show" | "folded" | "hide";
  updates?: boolean;
  foldFinishedSteps: boolean;
  /**
   * The island (islandModel.ts): what Open draws. The chat screen sets it when Steps or Thinking is Open
   * (`islandOn`). Then the turn under way keeps what is Open out of the chat (the island under it
   * holds it), its status line is the island, and a finished turn always folds, with its updates
   * left in the chat where they landed and only steps and thoughts in the fold. Left out, Open
   * draws every step in the chat as it did before.
   */
  island?: boolean;
};

/** How a turn ended without finishing: a short label in the desktop app's words, and its detail. */
export type Ending = { kind: "failed" | "timed-out" | "interrupted" | "stopped"; label: string; detail: string };

/** One row of the chat's list. */
export type Item =
  | {
      kind: "message";
      key: string;
      message: Message;
      /** Its place in the whole chat, for Fork from here. */
      index: number;
      run?: Run;
      /** The run's last reply: its cards go under it. */
      end: boolean;
      /** The newest message in the chat. */
      latest: boolean;
      /** This user message is a quiet answer receipt ("You answered · Allow once"). */
      receipt?: boolean;
      /** Finished folded turn attached inline onto its final assistant reply footer. */
      fold?: Extract<Item, { kind: "fold" }>;
    }
  | { kind: "activity"; key: string; runId: string; /** Optional label when finished helpers/commands fold into it. */ label?: string }
  /** What the bot did between two things it said or the person said: steps, and its thinking while the turn runs. */
  /** `run` is for its id only: a row kept by `reuseItems` can hold the run as it was a moment ago. */
  | { kind: "work"; key: string; run: Run; steps: Step[]; thinking: string; /** The newest thought can still grow after a steer placed it in this row. */ reasoningIds?: string[]; live: boolean; /** A finished part's line ("Ran 2 commands"). */ label: string }
  /** Text the bot wrote before it moved on: an interim message, or a piece this phone noted from an older computer. */
  | { kind: "text"; key: string; text: string; /** The turn ended right after it. */ unfinished?: boolean; /** True only on the newest interim update of a currently running turn. */ active?: boolean }
  /** The bot's thinking in a finished turn, where it began (Every step). */
  | { kind: "thought"; key: string; text: string }
  /** The computer's screen, where a bot showed it (a side pane tab of kind "screen"). */
  | { kind: "screen"; key: string; panel: PanePanel }
  | { kind: "ended"; key: string; run: Run; ending: Ending; /** The newest turn, and nothing under way: Try again is offered. */ retry: boolean }
  /** The computer gave the bot more turns in this run by itself: "↻ Kept going: 3 plan steps were open" (keep.ts). */
  | { kind: "kept"; key: string; run: Run; line: string }
  /** One handoff between models in a turn: a thin divider where it started. */
  | { kind: "handoff"; key: string; step: RouteStep }
  /**
   * The helpers and background commands a turn started (activityStory.ts `crewOf`), as one card. It
   * holds only what its folded row draws, so a helper's next step doesn't draw the row again; the
   * open card reads the run itself. While the turn runs it sits where the first of them started;
   * once it ended, right under the turn's fold or receipt.
   */
  | { kind: "crew"; key: string; runId: string; line: string; marks: string[]; live: boolean; /** When the first of them started. */ at: number }
  /** An agent call as a divider, the same as a model handoff's: "Alfie called Glory", "Glory responded" (agentCalls.ts). */
  | { kind: "call"; key: string; text: string; live: boolean }
  /** A turn that ended with plan steps open and nothing went on: "Stopped with 2 open steps", with Continue on the newest turn. */
  | { kind: "open"; key: string; run: Run; line: string; /** The newest turn, and nothing under way: Continue is offered. */ again: boolean }
  | { kind: "live"; key: "live"; run?: Run; steps: Step[]; thinking: string; text: string; /** IDs of reasoning bodies in this active segment, after its last structural boundary. */ reasoningIds?: string[]; /** The body offset already represented by legacy text rows. */ liveFrom?: number; /** A group/fallback body is raw; a single-turn body starts after its cut and trims its leading separator. */ bodyMode?: "raw" | "segment"; /** Room under the text for the reply's row, so it stays put when it becomes the reply. */ reserve?: true }
  /**
   * A folded turn's work in one line (fold.ts), under its reply. While a turn runs (`live`, in every
   * Steps mode), its status line: the bot's face, its typing dots and `count`. The key stays when it ends.
   */
  | {
      kind: "fold";
      key: string;
      run: Run;
      entries: FoldEntry[];
      live: boolean;
      /** The whole line, as VoiceOver reads it. */
      line: string;
      /** Finished: "Worked for 11s" (or empty). While live the bot's intent or "Working…" is drawn instead. */
      lead?: string;
      /** "7 steps", "1 step failed", or empty: the pill. The same while live and finished. */
      count: string;
      /** Drawn as the island while live and as its receipt once finished (TurnPrefs.island). */
      island?: true;
      /** How the turn ended when it didn't finish (endingOf): the island's receipt says so, never "Finished". */
      ending?: Ending["kind"];
    };

/** What the phone noted about a turn it watched: the text's length when each thing first showed, and the last text it saw. */
export type RunMarks = { marks: Record<string, number>; text: string };

export type TimelineInput = {
  /** The chat's messages as loaded, oldest first; `from` is the first one's place in the whole chat. */
  messages: Message[];
  from: number;
  /** Finished runs, by id (they come with the chat's messages). */
  runs: Record<string, Run>;
  /** The chat's run part: the turn under way, or its newest turn when that ended without a reply. */
  running?: Run | null;
  /** `stream` is the reply so far; missing when no turn is under way. `thinking` is the live thinking text. */
  live?: { stream?: string; thinking?: string };
  marks?: Record<string, RunMarks>;
  /** The computer has "turn-timeline-v1". */
  timeline: boolean;
  group: boolean;
  /** The side pane's tabs of kind "screen". */
  screens?: PanePanel[];
  prefs: TurnPrefs;
  /** Message ownership built by the structural timeline. Reusing it avoids one full scan per run. */
  ownership?: MessageOwnership;
  /** Keeps an active leaf row in the structural list while its body is still empty. */
  livePlaceholder?: boolean;
  /** Worker ids already shown in the chat's Workers notch, so inline CrewCard omits them. */
  ledgerWorkerIds?: ReadonlySet<string>;
  /** The bots, by id and name, for the agent-call dividers' words. */
  bots?: ReadonlyArray<{ id: string; name: string }>;
};

export type MessageOwnership = {
  owners: (string | undefined)[];
  byRun: Map<string, number[]>;
};

/** Assistant voice lines were previously saved as run-owned interims; keep them as normal chat messages. */
export const isVoiceTranscriptInterim = (message: Pick<Message, "role" | "voiceId" | "interim">) =>
  message.role === "assistant" && !!message.voiceId && !!message.interim;

/**
 * A card's call to its bot (`callAgentFunction`), stored as a framed user message for provider context.
 * Nobody typed it, so it stays out of the transcript. A card click or form submit is an answer receipt instead.
 */
export function isA2uiProtocolPrompt(message: Pick<Message, "role" | "text">): boolean {
  return message.role === "user" && a2uiPromptKind(message.text) === "function";
}

/** Index the loaded messages once: a run's block can then take its messages without rescanning. */
export function indexMessageOwnership(messages: Message[]): MessageOwnership {
  const owners: (string | undefined)[] = [];
  const byRun = new Map<string, number[]>();
  messages.forEach((message, index) => {
    const owner = isVoiceTranscriptInterim(message) ? undefined : (personOf(message) ?? message.runId);
    owners.push(owner);
    if (!owner || isSilentMessage(message)) return;
    const indices = byRun.get(owner);
    if (indices) indices.push(index);
    else byRun.set(owner, [index]);
  });
  return { owners, byRun };
}

export type LiveBody = { stream: string; thinking: string } | undefined;

type MaybeRun = Run | null | undefined;

function sameWorkingStructure(before: Run, next: Run): boolean {
  if (before.status !== "Working" || next.status !== "Working") return false;
  const keys = Object.keys(next) as (keyof Run)[];
  if (keys.length !== Object.keys(before).length || keys.some((key) => key !== "reasoning" && before[key] !== next[key])) return false;
  if (before.reasoning === next.reasoning) return true;
  const old = before.reasoning ?? [];
  const thoughts = next.reasoning ?? [];
  return old.length === thoughts.length && thoughts.every((thought, i) => {
    const prior = old[i];
    if (prior === thought) return true;
    if (prior.id !== thought.id || prior.started !== thought.started || prior.finished !== thought.finished || prior.botId !== thought.botId) return false;
    if (prior.text === thought.text) return true;
    return i === thoughts.length - 1 && /\S/.test(prior.text) === /\S/.test(thought.text);
  });
}

/** Keep one mounted chat's list stable while its newest reasoning item grows. */
export function createTimelineRunSelector() {
  let input: MaybeRun;
  let selected: MaybeRun;
  return (next: MaybeRun): MaybeRun => {
    if (input === next) return selected;
    if (!input || !next || !sameWorkingStructure(input, next)) selected = next;
    input = next;
    return selected;
  };
}

/** The thought IDs belong to a particular side of a steer, interim message or screen. */
export function segmentThinking(ids: string[], run: Run): string {
  const thoughts = run.reasoning ?? [];
  if (!ids.length) return "";
  const last = thoughts.at(-1);
  if (ids.length === 1 && last?.id === ids[0]) return last.text.trim();
  const byId = new Map(thoughts.map((thought) => [thought.id, thought.text]));
  return ids.map((id) => byId.get(id)?.trim()).filter(Boolean).join("\n\n");
}

/** Resolves only the active leaf's body; structural rows never call this. */
export function resolveLiveBody(item: Extract<Item, { kind: "live" }>, body: LiveBody, latestRun?: Run | null): Pick<Extract<Item, { kind: "live" }>, "text" | "thinking"> {
  const from = item.liveFrom ?? 0;
  const text = body ? (item.bodyMode === "raw" ? body.stream : body.stream.slice(from).replace(/^\s+/, "")) : item.text;
  if (item.reasoningIds && item.run?.id && latestRun?.id === item.run.id) {
    return { text, thinking: segmentThinking(item.reasoningIds, latestRun) };
  }
  return { text, thinking: body?.thinking ?? item.thinking };
}

/** A reserved leaf has no separator or height until it can draw a step, thought or reply. */
export function liveRowVisible(item: Extract<Item, { kind: "live" }>, body: LiveBody, run: MaybeRun, prefs: TurnPrefs): boolean {
  if (!item.run) return true;
  const shownSteps = prefs.steps === "show" ? (prefs.island ? [] : item.steps) : prefs.steps === "failed" ? item.steps.filter((step) => step.status === "Failed") : [];
  if (shownSteps.length) return true;
  if (body && (item.bodyMode === "raw" ? !!body.stream : /\S/.test(body.stream.slice(item.liveFrom ?? 0)))) return true;
  if (prefs.thinking === "hide") return false;
  // Folded thinking belongs to the activity rail, not an extra canvas row. Open is the only mode
  // that keeps the live reasoning lead mounted here, and with the island it is in the island.
  if (prefs.thinking !== "show" || prefs.island) return false;
  if (item.reasoningIds && run?.id === item.run.id) {
    const ids = item.reasoningIds;
    const last = run.reasoning?.at(-1);
    if (!ids.length) return false;
    if (last && ids.at(-1) === last.id && /\S/.test(last.text)) return true;
    const inSegment = new Set(ids);
    return !!run.reasoning?.some((thought) => inSegment.has(thought.id) && /\S/.test(thought.text));
  }
  return !!(body?.thinking ?? item.thinking);
}

/** The run part is the turn under way only while it is working; otherwise it is a turn that ended without a reply. */
export const underWay = (run: Run | null | undefined): Run | undefined => (run?.status === "Working" ? run : undefined);

const ENDED = new Set(["Needs you", "Interrupted", "Stopped"]);
const TIMED_OUT = /stall|timed? ?out|didn't finish in time|did not finish in time|took too long|no (event|answer|response) for/i;

/** How a run ended, when it didn't finish. The label is the desktop app's status word, or "Timed out". */
export function endingOf(run: Run): Ending | null {
  if (!ENDED.has(run.status) && !run.ending) return null;
  if (run.status === "Completed" || run.status === "Working") return null;
  const detail = run.detail?.trim() || "Reply stopped.";
  const kind: Ending["kind"] = run.ending ?? (run.status === "Stopped" ? "stopped" : run.status === "Interrupted" ? "interrupted" : TIMED_OUT.test(run.detail ?? "") ? "timed-out" : "failed");
  const label = kind === "timed-out" ? "Timed out" : kind === "stopped" ? "Stopped" : kind === "interrupted" ? "Interrupted" : "Needs you";
  return { kind, label, detail };
}

// ── The desktop app's words for work (desktop/canvas.mjs, workSummary) ───────────────────────────

const KINDS: [RegExp, string][] = [
  [/^(bash|powershell|shell|terminal|run_command|exec|write_bash|write_powershell|read_bash|read_powershell)$/, "command"],
  [/^(view|read|read_file|cat|open_file)$/, "read"],
  [/^(create|write|write_file|create_file)$/, "write"],
  [/^(edit|str_replace|str_replace_editor|apply_patch|patch|multi_edit|multiedit|notebookedit|notebook_edit|insert)$/, "edit"],
  [/^(grep|glob|search|search_files|find|rg|ls|list_dir|list_directory)$/, "search-files"],
  [/^(web_search|websearch|search_web|bing_search|google_search)$/, "web"],
  [/^(web_fetch|webfetch|fetch|fetch_url|browse|browser_navigate)$/, "web-page"],
  [/^(ask_user|ask_person|ask)$/, "ask"],
  [/^(task|subagent|run_subagent|delegate)$/, "helper"],
  [/^(sql|update_todo|todo|todo_write|todowrite|manage_todo_list|update_plan)$/, "plan"],
  [/^(skill|read_skill|use_skill)$/, "skill"],
  [/^render_card$/, "card"],
  [/^today_/, "panel"],
];
const WORDS: Record<string, [string, string]> = {
  command: ["Ran a command", "Ran %d commands"],
  read: ["Read a file", "Read %d files"],
  write: ["Wrote a file", "Wrote %d files"],
  edit: ["Edited a file", "Edited %d files"],
  "search-files": ["Searched files", "Searched files %d times"],
  web: ["Searched the web", "Searched the web %d times"],
  "web-page": ["Read a web page", "Read %d web pages"],
  ask: ["Asked you a question", "Asked you %d questions"],
  helper: ["Started a helper", "Started %d helpers"],
  plan: ["Updated the plan", "Updated the plan"],
  skill: ["Used a skill", "Used %d skills"],
  card: ["Made a card", "Made %d cards"],
  panel: ["Updated a panel", "Updated panels %d times"],
  tool: ["Used a tool", "Used %d tools"],
};
const QUIET = /^(report_intent|think|thinking|task_complete|read_agent|list_agents|tool_search|tool_get|toolsearch|tool_call)$/;

function toolKind(name: string): string | null {
  const n = name.toLowerCase();
  if (QUIET.test(n)) return null;
  return KINDS.find(([pattern]) => pattern.test(n))?.[1] ?? "tool";
}

/** What kind of work a step is, for its icon: a tool of a server is "tool", and a quiet one (report_intent) too. */
export const stepKind = (step: Pick<Step, "name" | "source">): string => (step.source ? "tool" : (toolKind(step.name || "") ?? "tool"));

/** "Ran 3 commands, read 2 files, searched the web": from tool names only, as the desktop app says it. */
export function workSummary(steps: Step[]): string {
  const counts = new Map<string, number>();
  for (const step of steps) {
    const kind = step.source ? "tool" : toolKind(step.name || "");
    if (kind) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const parts = [...counts].map(([kind, n]) => (n === 1 ? WORDS[kind][0] : WORDS[kind][1].replace("%d", String(n))));
  if (!parts.length) return "";
  const text = parts.slice(0, 4).join(", ").toLowerCase();
  return text[0].toUpperCase() + text.slice(1);
}

/** A field of a step's input, which the computer sends as JSON text (it may be cut short). */
export function inputField(input: string | undefined, ...names: string[]): string | undefined {
  if (!input) return undefined;
  try {
    const value = JSON.parse(input) as Record<string, unknown>;
    for (const name of names) {
      const field = value?.[name];
      if (typeof field === "string" && field.trim()) return field.trim();
    }
  } catch {
    // Cut short or not JSON: nothing to read.
  }
  return undefined;
}

/** A step as a line. A question the bot asked reads as one ("Asked you: Which one?"). */
export function stepLabel(step: Step): string {
  if (isLookupStep(step)) return stepHeadline(step);
  if (/^(ask_user|ask_person|ask)$/i.test(step.name)) {
    const question = inputField(step.input, "question", "prompt", "message");
    if (question) return "Asked you: " + question;
  }
  return step.label || step.name;
}

const stepsLine = (n: number) => (n === 1 ? "1 step" : n + " steps");
const failedLine = (n: number) => (n === 1 ? "1 step failed" : n + " steps failed");

// ── What the phone notes while it watches a turn (for a computer without the capability) ────────

const personOf = (message: Message): string | undefined => message.steeredRunId ?? message.answer?.runId;
/**
 * What an answer's bubble says. The request's title is drawn above the bubble, so a receipt that
 * starts with it (a secure input's "Sign in · Provided Username, Password") is shown without it.
 */
export function answerText(message: Pick<Message, "text" | "answer">): string {
  const text = message.text ?? "";
  const title = message.answer?.title;
  return title && text.startsWith(title + " · ") ? text.slice(title.length + 3) : text;
}
export const personKey = (message: Message) => "p:" + (message.time ?? 0) + ":" + message.text.length;
const stepKey = (step: Step) => "s:" + step.id;
const thoughtKey = (thought: Reasoning) => "r:" + thought.id;

/** What in a turn the phone notes the text's length for: its own steps, its thoughts, and the person's messages in it. */
export function markKeys(run: Run, messages: Message[]): string[] {
  return [
    ...(run.steps ?? []).map(stepKey),
    ...(run.reasoning ?? []).map(thoughtKey),
    ...messages.filter((message) => personOf(message) === run.id).map(personKey),
  ];
}

/**
 * Notes what is new. What was there the first time the phone looked counts from the start of the
 * text (it can't know better). The same object comes back when nothing changed.
 */
export function noteMarks(held: RunMarks | undefined, stream: string, keys: string[]): RunMarks {
  if (!held) return { marks: Object.fromEntries(keys.map((key) => [key, 0])), text: stream };
  let marks = held.marks;
  for (const key of keys) {
    if (key in marks) continue;
    if (marks === held.marks) marks = { ...held.marks };
    marks[key] = stream.length;
  }
  const text = stream || held.text;
  if (marks === held.marks && text === held.text) return held;
  return { marks, text };
}

// ── The list ─────────────────────────────────────────────────────────────────────────────────────

type Entry =
  | { at: number; order: 0; kind: "thought"; thought: Reasoning; key: string }
  | { at: number; order: 1; kind: "message"; index: number }
  | { at: number; order: 2; kind: "step"; step: Step; key: string }
  | { at: number; order: 3; kind: "screen"; panel: PanePanel }
  | { at: number; order: 4; kind: "crew"; item: Item }
  | { at: number; order: -1; kind: "handoff"; step: RouteStep }
  | { at: number; order: -1; kind: "call"; divider: CallDivider };

const timeOf = (value: number | undefined) => (typeof value === "number" && Number.isFinite(value) ? value : Number.POSITIVE_INFINITY);
const clean = (text: string) => text.replace(/^\s+|\s+$/g, "");
const covered = (reply: string, text: string) => !!reply && reply.includes(clean(text));
/** A turn's handoffs that are dividers in the chat. A failover already has its own line there. */
const handoffEntries = (run: Run): Entry[] => (run.route ?? []).filter((step) => step.kind !== "failover").map((step) => ({ at: step.started, order: -1, kind: "handoff", step }));
/** The id start of the step a failover leaves beside its line in the chat (desktop/workspace.mjs retryHeld). */
const FAILOVER_NOTE = "botkins-note-failover-";
const handoffItem = (run: Run, step: RouteStep): Item => ({ kind: "handoff", key: "h" + run.id + ":" + step.id, step });
/** A turn's agent calls as dividers in the chat: where each was sent and where it answered. */
const callEntries = (run: Run, bots: TimelineInput["bots"]): Entry[] => callDividers(run, bots ?? []).map((divider) => ({ at: divider.at, order: -1, kind: "call", divider }));
const callItem = (run: Run, divider: CallDivider): Item => ({ kind: "call", key: "cd" + run.id + ":" + divider.id, text: divider.text, live: divider.live });

/** A turn's crew card, or nothing when it started no helper or background command. */
export function crewItem(run: Run, live: boolean): (Item & { kind: "crew" }) | undefined {
  const crew = crewOf(run);
  if (!crew) return undefined;
  return { kind: "crew", key: "c:" + run.id, runId: run.id, ...crewFace(crew), live, at: crew.at };
}

/** The chat's list, oldest first. ChatScreen reverses it for its inverted list. */
export function chatTimeline(input: TimelineInput): Item[] {
  const { messages, from, runs, timeline, group, prefs } = input;
  const streaming = typeof input.live?.stream === "string";
  const current = underWay(input.running);
  const working = streaming || !!current;
  const runOf = (id: string | undefined): Run | undefined => (!id ? undefined : current?.id === id ? current : (runs[id] ?? (input.running?.id === id ? input.running : undefined)));
  // The turn the person can try again: the run of their last message that started one.
  let lastAsked: string | undefined;
  for (let i = messages.length - 1; i >= 0 && !lastAsked; i--) if (messages[i].role === "user" && messages[i].runId) lastAsked = messages[i].runId;

  // Which messages belong to which run: the person's message that started it, what came in during it, its replies.
  const ownership = input.ownership ?? indexMessageOwnership(messages);
  const owners = ownership.owners;
  const screens = [...(input.screens ?? [])];
  const placed = new Set<string>();
  const done = new Set<string>();
  const items: Item[] = [];
  const isProtocol = (index: number) => isA2uiProtocolPrompt(messages[index]);
  const messageItem = (index: number, more: Partial<Extract<Item, { kind: "message" }>> = {}): Item => {
    const raw = messages[index];
    const legacyVoice = isVoiceTranscriptInterim(raw);
    const message = legacyVoice ? { ...raw, interim: undefined, runId: undefined } : raw;
    const receipt = isAnswerReceipt(message, index > 0 ? messages[index - 1] : undefined) || undefined;
    return { kind: "message", key: "m" + (from + index), message, index: from + index, run: legacyVoice ? undefined : runOf(message.runId), end: false, latest: index === messages.length - 1, ...(receipt && { receipt }), ...more };
  };
  const surfacedInterimItem = (
    index: number,
    seenMedia: Set<string>,
    seenSurfaces: Set<string>,
    includeMedia: boolean,
  ): (Item & { kind: "message" }) | null => {
    const raw = messages[index];
    const payload = interimCanvasPayload(raw, seenMedia, seenSurfaces, { includeMedia });
    if (!payload) return null;
    const reuseSurfaces =
      raw.a2uiSurfaces &&
      payload.a2uiSurfaces.length === raw.a2uiSurfaces.length &&
      payload.a2uiSurfaces.every((s, n) => s === raw.a2uiSurfaces![n]);
    const surfaced: Message = {
      ...raw,
      interim: undefined,
      text: payload.mediaText,
      a2uiSurfaces: payload.a2uiSurfaces.length ? (reuseSurfaces ? raw.a2uiSurfaces : payload.a2uiSurfaces) : undefined,
      actionCard: payload.actionCard,
      textFromCards: !payload.mediaText && payload.a2uiSurfaces.length > 0 ? true : undefined,
    };
    return {
      kind: "message",
      key: "im" + (from + index),
      message: surfaced,
      index: from + index,
      run: runOf(raw.runId),
      end: false,
      latest: index === messages.length - 1,
    };
  };
  // With the island, Open's steps and thoughts are in the island, never in the chat, and a finished turn is its receipt.
  const island = !!prefs.island;
  const foldFinished = prefs.foldFinishedSteps || island;
  const openThinking = prefs.thinking === "show" && !island;
  const showThinking = prefs.thinking !== "hide";
  const openUpdates = prefs.updates !== undefined ? prefs.updates : prefs.thinking === "show";
  const showUpdates = prefs.updates ?? showThinking;
  // A failover's note step says what its line in the chat already says: the chat draws the line only. Activity keeps both.
  const canvasSteps = (all: Step[]) => {
    const steps = all.filter((step) => !step.id.startsWith(FAILOVER_NOTE));
    return prefs.steps === "show" ? (island ? [] : steps) : prefs.steps === "failed" ? steps.filter((step) => step.status === "Failed") : [];
  };
  /** The newest part of the turn under way. With a run, nothing to draw means no row: the status line under it is the bot's face. */
  const live = (run: Run | undefined, steps: Step[], thinking: string, text: string, liveFrom = 0, reasoningIds?: string[], bodyMode: "raw" | "segment" = "segment"): Item[] => {
    const visible = canvasSteps(steps);
    if (run && !text && !thinking && !visible.length && !input.livePlaceholder) return [];
    return [{ kind: "live", key: "live", run, steps: visible, thinking, reasoningIds, text, liveFrom, bodyMode, ...(foldFinished && { reserve: true as const }) }];
  };
  /** Under a turn under way, in every mode: its status line, which becomes the fold line where the turn folds. */
  const visibleRunSteps = (run: Run) =>
    (run.steps ?? []).filter(
      (step) =>
        !(step.agentId && input.ledgerWorkerIds?.has(step.agentId)) &&
        !isStepCoveredByRail(step, run) &&
        !isBridgeWrapperTool(step.name) &&
        !(isLookupStep(step) && step.status !== "Failed"),
    );
  const inlineRunOf = (run: Run) => filterRunForWorkerLedger(run, input.ledgerWorkerIds);
  /** Under a turn under way, in every mode: its status line, which becomes the fold line where the turn folds. */
  const statusLine = (run: Run): Item => {
    const count = visibleRunSteps(run).length;
    return { kind: "fold", key: "f:" + run.id, run, entries: [], live: true, line: liveLine(count), count: stepCount(count), ...(island && { island: true as const }) };
  };

  const block = (runId: string) => {
    done.add(runId);
    const run = runOf(runId);
    const mine = ownership.byRun.get(runId) ?? [];
    // A Working run is live even before its first stream chunk. New and legacy transports can
    // publish its steps first, and treating that snapshot as finished creates overlapping rows.
    const isLive = !!run && run.id === current?.id;
    const starts = mine.filter((i) => messages[i].role === "user" && messages[i].runId === runId && personOf(messages[i]) === undefined);
    const start = starts[0];
    const said = mine.filter((i) => i !== start && !isProtocol(i) && personOf(messages[i]) === undefined && !messages[i].interim);
    // A Botkins line (a failover: "… so Claude is answering instead") is drawn where it came, live and after, not held
    // with the reply. Only a finished turn whose sole output is such a line (a script, /compact) keeps it as its reply.
    const allReplies = isLive || said.some((i) => messages[i].role !== "command") ? said.filter((i) => messages[i].role !== "command") : said;
    // A run the computer kept going has a reply for each turn. Those before the last are drawn where they came
    // (all of them while it runs: the live text is the next one), and the last is the run's reply.
    const early = run?.continued && !group ? (isLive ? allReplies : allReplies.slice(0, -1)) : [];
    const replies = allReplies.filter((i) => !early.includes(i));
    const inside = mine.filter((i) => i !== start && !replies.includes(i));
    const ending = run && !isLive && run.id !== current?.id ? endingOf(run) : null;
    const newest = !!run && run.id === lastAsked && !working;
    const note = (): Item[] => [
      ...(run && ending ? [{ kind: "ended" as const, key: "e" + run.id, run, ending, retry: newest }] : []),
      ...(run && !isLive && openLine(run) ? [{ kind: "open" as const, key: "o" + run.id, run, line: openLine(run) as string, again: newest }] : []),
    ];
    const kept = (): Item[] => (run && keptLine(run) ? [{ kind: "kept", key: "k" + run.id, run, line: keptLine(run) as string }] : []);

    // A turn that folds is drawn in order while it runs, and folded once it ended. This is
    // independent from the live Steps filter: Failed only still expands to every completed call.
    if (run && foldFinished && !isLive) return foldTurn(run, replies, inside, early, kept, note);

    if (!run) {
      const seen = collectReplyMediaAndSurfaces(replies.map((i) => messages[i]));
      for (const i of mine) {
        if (i === start) continue;
        const message = messages[i];
        if (isProtocol(i)) continue;
        if (!message.interim) items.push(messageItem(i, { end: i === replies.at(-1) }));
        else {
          const showInline = Boolean(openUpdates && clean(message.text));
          if (showInline) items.push({ kind: "text", key: "i" + (from + i), text: clean(message.text) });
          const surfaced = surfacedInterimItem(i, seen.mediaPaths, seen.surfaceIds, !showInline);
          if (surfaced) items.push(surfaced);
        }
      }
      return;
    }

    const entries: Entry[] = [];
    for (const i of (group ? mine.filter((i) => i !== start) : inside).filter((i) => !isProtocol(i))) entries.push({ at: timeOf(messages[i].time), order: 1, kind: "message", index: i });
    for (const step of visibleRunSteps(run)) entries.push({ at: step.started, order: 2, kind: "step", step, key: stepKey(step) });
    // Thinking shows where it began (Settings › Chat › Thinking says how, or not at all).
    // Folded thoughts stay with the live working rail; once a turn is landed they are only
    // reintroduced by an expanded finished fold. Open puts them directly in the canvas.
    if (openThinking) for (const thought of run.reasoning ?? []) entries.push({ at: thought.started, order: 0, kind: "thought", thought, key: thoughtKey(thought) });
    for (const panel of screens) {
      if (placed.has(panel.id) || panel.createdAt < run.time || panel.createdAt > timeOf(isLive ? undefined : run.finished)) continue;
      placed.add(panel.id);
      entries.push({ at: panel.createdAt, order: 3, kind: "screen", panel });
    }
    // While the turn runs, its crew card sits where the first helper or command started.
    // Workers already listed in the chat's top Workers ledger are omitted here.
    const inlineRun = inlineRunOf(run);
    const crew = crewItem(inlineRun, isLive);
    if (crew && isLive) entries.push({ at: crew.at, order: 4, kind: "crew", item: crew });
    entries.push(...handoffEntries(run), ...callEntries(run, input.bots));
    entries.sort((a, b) => a.at - b.at || a.order - b.order);

    // The text this phone noted for the turn, cut where things came (an older computer only).
    const noted = !timeline && !group ? input.marks?.[run.id] : undefined;
    const text = isLive ? (input.live?.stream ?? "") : (noted?.text ?? "");
    const reply = replies.map((i) => messages[i].text).join("\n\n");
    // Once the turn ended, its updates go with its thinking: in the chat only where the thinking is.
    const inlineUpdates = openUpdates && (isLive || openThinking);
    let offset = 0;

    let steps: Step[] = [];
    let thoughts: Reasoning[] = [];
    let parts = 0;

    const flush = () => {
      if (!steps.length && !thoughts.length) return;
      const thinking = thoughts.map((thought) => thought.text.trim()).filter(Boolean).join("\n\n");

      const growing = run.reasoning?.at(-1);
      const reasoningIds = isLive && growing && thoughts.includes(growing) ? thoughts.map((thought) => thought.id) : undefined;
      pushWork(steps, thinking, "w" + run.id + ":" + (steps[0]?.id ?? thoughts[0]?.id), false, reasoningIds);
      steps = [];
      thoughts = [];
    };
    const pushWork = (list: Step[], thinking: string, key: string, whole = false, reasoningIds?: string[]) => {
      const shown = canvasSteps(list);
      if (!shown.length && !thinking) return;
      const label = isLive ? "" : prefs.steps === "failed" ? failedLine(shown.length) : (whole && run.summary) || workSummary(shown) || stepsLine(shown.length);
      items.push({ kind: "work", key, run, steps: shown, thinking, ...(reasoningIds && { reasoningIds }), live: isLive, label });
    };
    const pushText = (piece: string, unfinished = false) => {
      const said = clean(piece);
      if (!inlineUpdates || !said || covered(reply, said)) return;
      flush();
      parts++;
      items.push({ kind: "text", key: "t" + run.id + ":" + offset, text: said, ...(unfinished && { unfinished: true }) });
    };
    const textUpTo = (key: string) => {
      const mark = noted?.marks[key];
      if (mark === undefined || mark <= offset) return;
      const piece = text.slice(offset, mark);
      pushText(piece);
      offset = mark;
    };

    const blockStart = items.length;
    const seenInterim = collectReplyMediaAndSurfaces(replies.map((i) => messages[i]));
    for (const entry of entries) {
      if (entry.kind === "step" || entry.kind === "thought") {
        textUpTo(entry.key);
        if (entry.kind === "step") steps.push(entry.step);
        else if (isLive) {
          // Thoughts render before the steps in their row. Seal earlier calls first.
          if (steps.length) flush();
          thoughts.push(entry.thought);
        }
        else if (entry.thought.text.trim()) {
          // A finished turn's thinking is a row of its own where it began.
          flush();
          parts++;
          items.push({ kind: "thought", key: entry.key, text: entry.thought.text.trim() });
        }
        continue;
      }
      if (entry.kind === "message") {
        const message = messages[entry.index];
        // An interim text is drawn as the bot's update (Thinking and updates says how), not as a reply.
        if (message.interim) {
          const showInline = Boolean(inlineUpdates && clean(message.text));
          const surfaced = surfacedInterimItem(entry.index, seenInterim.mediaPaths, seenInterim.surfaceIds, !showInline);
          if (!showInline && !surfaced) continue;
          flush();
          parts++;
          if (showInline) items.push({ kind: "text", key: "i" + (from + entry.index), text: clean(message.text) });
          if (surfaced) items.push(surfaced);
          continue;
        }
        textUpTo(personKey(message));
      }
      flush();
      parts++;
      if (entry.kind === "message") items.push(messageItem(entry.index, { end: group && entry.index === replies.at(-1) }));
      else if (entry.kind === "crew") items.push(entry.item);
      else if (entry.kind === "handoff") items.push(handoffItem(run, entry.step));
      else if (entry.kind === "call") items.push(callItem(run, entry.divider));
      else items.push({ kind: "screen", key: "s" + entry.panel.id, panel: entry.panel });
    }

    const rest = text.slice(offset);
    if (isLive) {
      // Mark only the newest interim update of this active turn so the canvas renders it upright
      // with the in-progress indicator while older interim updates settle into italic + subtle dot.
      for (let idx = items.length - 1; idx >= blockStart; idx--) {
        if (items[idx].kind === "text") {
          items[idx] = { ...items[idx] as Extract<Item, { kind: "text" }>, active: true };
          break;
        }
      }
      // The newest part goes with the text being written, at the bottom.
      const thinking = openThinking ? thoughts.map((thought) => thought.text.trim()).filter(Boolean).join("\n\n") || (!run.reasoning?.length ? (input.live?.thinking ?? "") : "") : "";
      items.push(...kept(), ...live(run, steps, thinking, group ? rest : rest.replace(/^\s+/, ""), offset, run.reasoning?.length ? thoughts.map((thought) => thought.id) : undefined, group ? "raw" : "segment"));
      items.push(statusLine(run));
      return;
    }
    // A finished turn: its last part's work line, what it wrote before it ended, its reply, how it ended.
    if (steps.length) pushWork(steps, "", "w" + run.id + ":" + steps[0].id, parts === 0);
    steps = [];
    thoughts = [];
    if (noted && !replies.length) pushText(rest, true);
    // "Kept going" sits just before the reply the computer kept going for, so it reads as what happened next.
    items.push(...kept());
    if (!group) replies.forEach((i, n) => items.push(messageItem(i, { end: n === replies.length - 1 })));
    const crewRaw = crewOf(inlineRun);
    const crewDone = crewRaw && crewRaw.running === 0 ? finishedCrewLine(crewRaw) : "";
    if (visibleRunSteps(run).length || inlineRun.agents?.length || run.todos?.length || run.summary || crewRaw ||
        (showThinking && run.reasoning?.length) || (showUpdates && inside.some((i) => messages[i].interim))) {
      items.push({ kind: "activity", key: "activity:" + run.id, runId: run.id, ...(crewDone && { label: ["Turn activity", crewDone].join(" · ") }) });
    }
    // Keep a crew card in the feed only while a helper or background command is still running.
    if (crew && crewRaw && crewRaw.running > 0) items.push(crew);
    items.push(...note());
  };

  /**
   * A folded turn once it ended (or between its stream ending and its run part saying so): what the
   * person said and the reply stay in the chat, everything else goes into the fold, in the order it
   * happened. A group chat keeps its members' replies in turn.
   */
  const foldTurn = (run: Run, replies: number[], inside: number[], early: number[], kept: () => Item[], note: () => Item[]) => {
    const own = visibleRunSteps(run);
    // The island's receipt says how a turn ended when it didn't finish (stopped, failed…), never "Worked".
    const ending = island && run.id !== current?.id ? endingOf(run) : null;
    const entries: Entry[] = [];
    for (const i of inside.filter((i) => !isProtocol(i))) entries.push({ at: timeOf(messages[i].time), order: 1, kind: "message", index: i });
    for (const step of own) entries.push({ at: step.started, order: 2, kind: "step", step, key: stepKey(step) });
    if (showThinking) for (const thought of run.reasoning ?? []) entries.push({ at: thought.started, order: 0, kind: "thought", thought, key: thoughtKey(thought) });
    if (!group)
      for (const panel of screens) {
        if (placed.has(panel.id) || panel.createdAt < run.time || panel.createdAt > timeOf(run.finished)) continue;
        placed.add(panel.id);
        entries.push({ at: panel.createdAt, order: 3, kind: "screen", panel });
      }
    entries.push(...handoffEntries(run), ...callEntries(run, input.bots));
    entries.sort((a, b) => a.at - b.at || a.order - b.order);

    // The text this phone noted for the turn (an older computer only), cut where things came.
    const noted = !timeline && !group ? input.marks?.[run.id] : undefined;
    const text = noted?.text ?? "";
    const reply = replies.map((i) => messages[i].text).join("\n\n");
    const fold: FoldEntry[] = [];
    const shown: Item[] = [];
    const groupSurfaced = new Map<number, Item>();
    const groupCalls: { at: number; item: Item }[] = [];
    const seenFold = collectReplyMediaAndSurfaces(replies.map((i) => messages[i]));
    let offset = 0;
    // The bot's updates fold with its thinking, in the order they came: into the fold, or the island's receipt.
    const update = (entry: Extract<FoldEntry, { kind: "text" }>) => fold.push(entry);
    const textUpTo = (key: string) => {
      const mark = noted?.marks[key];
      if (mark === undefined || mark <= offset) return;
      const said = clean(text.slice(offset, mark));
      if (showUpdates && said && !covered(reply, said)) update({ kind: "text", key: "t" + run.id + ":" + offset, text: said });
      offset = mark;
    };
    for (const entry of entries) {
      if (entry.kind === "step") {
        textUpTo(entry.key);
        fold.push({ kind: "step", key: entry.key, step: entry.step });
      } else if (entry.kind === "thought") {
        textUpTo(entry.key);
        const said = entry.thought.text.trim();
        if (said) fold.push({ kind: "thought", key: entry.key, text: said });
      } else if (entry.kind === "screen") shown.push({ kind: "screen", key: "s" + entry.panel.id, panel: entry.panel });
      // A handoff stays in the chat when the work folds: it is part of how the reply came to be.
      else if (entry.kind === "handoff") {
        if (!group) shown.push(handoffItem(run, entry.step));
      }
      // An agent call stays in the chat when the work folds, in a group chat too: it says who answered.
      else if (entry.kind === "call") {
        if (group) groupCalls.push({ at: entry.at, item: callItem(run, entry.divider) });
        else shown.push(callItem(run, entry.divider));
      }
      else if (entry.kind === "message") {
        const message = messages[entry.index];
        if (message.interim) {
          const said = clean(message.text);
          if (showUpdates && said) update({ kind: "text", key: "i" + (from + entry.index), text: said });
          const surfaced = surfacedInterimItem(entry.index, seenFold.mediaPaths, seenFold.surfaceIds, true);
          if (surfaced) {
            if (group) groupSurfaced.set(entry.index, surfaced);
            else shown.push(surfaced);
          }
          continue;
        }
        textUpTo(personKey(message));
        if (!group) shown.push(messageItem(entry.index));
        // A Botkins line stays in the chat and is no person's line in the fold.
        if (message.role === "command") continue;
        // An earlier turn's reply is drawn where it came, and is no person's line in the fold.
        // The island's list holds steps and thoughts only: the person's own words are in the chat.
        if (early.includes(entry.index) || island) continue;
        const title = message.answer?.title;
        fold.push({ kind: "person", key: "p" + (from + entry.index), text: (title ? title + ": " : "") + answerText(message) });
      }
    }
    const rest = text.slice(offset).replace(/^\s+/, "");
    if (showUpdates && noted && !replies.length && clean(rest)) update({ kind: "text", key: "t" + run.id + ":" + offset, text: clean(rest) });
    if (group) {
      const said = [...inside, ...replies].filter((i) => !isProtocol(i) && (!messages[i].interim || groupSurfaced.has(i))).sort((a, b) => a - b);
      // Each member's reply goes after the divider that called it and before the one that says it answered.
      let call = 0;
      for (const i of said) {
        while (call < groupCalls.length && groupCalls[call].at <= timeOf(messages[i].time)) items.push(groupCalls[call++].item);
        const surfaced = groupSurfaced.get(i);
        if (surfaced) items.push(surfaced);
        else items.push(messageItem(i, { end: i === replies.at(-1) }));
      }
      while (call < groupCalls.length) items.push(groupCalls[call++].item);
    } else {
      items.push(...shown, ...kept());
      replies.forEach((i, n) => items.push(messageItem(i, { end: n === replies.length - 1 })));
    }
    if (group) items.push(...kept());
    const inlineRun = inlineRunOf(run);
    const crewRaw = crewOf(inlineRun);
    const crewDone = crewRaw && crewRaw.running === 0 ? finishedCrewLine(crewRaw) : "";
    const crew = crewRaw && crewRaw.running > 0 ? crewItem(inlineRun, false) : undefined;
    const extraDone = crewDone;
    const counted = own.length;
    if (fold.some((entry) => entry.kind !== "person") || inlineRun.agents?.length || run.todos?.length || run.summary || crewRaw) {
      const took = run.finished ? run.finished - run.time : run.usage?.durationMs;
      const onlyThinking = fold.length > 0 && fold.every((entry) => entry.kind === "thought") && !extraDone;
      const facts = { took, steps: counted, onlyThinking };
      const parts = foldParts(facts);
      const outcome = island && ending ? islandStatus({ live: false, waiting: false, ending: ending.kind }).label : undefined;
      const baseLine = island ? receiptLine({ ...facts, outcome }) : foldLine(facts);
      const line = [baseLine === "Show work" && extraDone ? "" : baseLine, extraDone].filter(Boolean).join(" · ") || baseLine;
      const lead = parts.lead === "Show work" && extraDone ? "" : parts.lead;
      const count = [parts.count, extraDone].filter(Boolean).join(" · ");
      items.push({ kind: "fold", key: "f:" + run.id, run: inlineRun, entries: fold, live: false, line, lead, count, ...(island && { island: true as const }), ...(island && ending && { ending: ending.kind }) });
    }
    if (crew) items.push(crew);
    items.push(...note());
  };

  const startByRun = new Map<string, number>();
  const lastIndexByRun = new Map<string, number>();
  const lastNoRunReplyByRun = new Map<string, number>();
  const seenRuns: string[] = [];
  const seenRunIds = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const owner = owners[i];
    if (!owner) continue;
    lastIndexByRun.set(owner, i);
    if (!seenRunIds.has(owner)) {
      seenRunIds.add(owner);
      seenRuns.push(owner);
    }
    const message = messages[i];
    if (!startByRun.has(owner) && message.role === "user" && message.runId === owner && personOf(message) === undefined) {
      startByRun.set(owner, i);
    } else if (!runOf(owner) && !isProtocol(i) && !isSilentMessage(message) && personOf(message) === undefined && !message.interim) {
      lastNoRunReplyByRun.set(owner, i);
    }
  }
  const anchorsAt = new Map<number, string[]>();
  for (const runId of seenRuns) {
    const run = runOf(runId);
    if (!run || run.id === current?.id) continue;
    const mine = ownership.byRun.get(runId) ?? [];
    const start = startByRun.get(runId);
    const hasReply = mine.some((i) => i !== start && personOf(messages[i]) === undefined && !messages[i].interim);
    let anchor = lastIndexByRun.get(runId)!;
    if (!hasReply && typeof run.finished === "number") {
      while (anchor + 1 < messages.length) {
        const nextOwner = owners[anchor + 1];
        if (nextOwner && runOf(nextOwner)) break;
        const nextTime = messages[anchor + 1].time;
        if (typeof nextTime !== "number" || nextTime > run.finished) break;
        anchor++;
      }
    }
    const list = anchorsAt.get(anchor);
    if (list) list.push(runId);
    else anchorsAt.set(anchor, [runId]);
  }

  const seenStandalone = collectReplyMediaAndSurfaces(messages);
  for (let i = 0; i < messages.length; i++) {
    const owner = owners[i];
    const run = runOf(owner);
    if (!owner || !run) {
      if (!isA2uiProtocolPrompt(messages[i]) && !isSilentMessage(messages[i])) {
        if (messages[i].interim && !isVoiceTranscriptInterim(messages[i])) {
          const showInline = Boolean(openUpdates && clean(messages[i].text));
          if (showInline) items.push({ kind: "text", key: "i" + (from + i), text: clean(messages[i].text) });
          const surfaced = surfacedInterimItem(i, seenStandalone.mediaPaths, seenStandalone.surfaceIds, !showInline);
          if (surfaced) items.push(surfaced);
        } else {
          const end = !!owner && i === lastNoRunReplyByRun.get(owner);
          items.push(messageItem(i, end ? { end: true } : {}));
        }
      }
    } else if (startByRun.get(owner) === i) {
      if (!isA2uiProtocolPrompt(messages[i])) items.push(messageItem(i));
    }
    const anchored = anchorsAt.get(i);
    if (anchored) {
      for (const runId of anchored) {
        if (!done.has(runId)) block(runId);
      }
    }
  }
  // The turn under way: always after any standalone messages (such as live voice) that happened while it ran.
  if (current && !done.has(current.id)) block(current.id);
  else if (streaming && !current) items.push(...live(undefined, [], openThinking ? (input.live?.thinking ?? "") : "", input.live?.stream ?? "", 0, undefined, "raw"));

  // A screen shown outside any turn sits by its time.
  for (const panel of screens) {
    if (placed.has(panel.id)) continue;
    const before = items.findIndex((item) => itemTime(item) > panel.createdAt);
    items.splice(before < 0 ? items.length : before, 0, { kind: "screen", key: "s" + panel.id, panel });
  }
  return items;
}

/** When a row happened, where that is known (for placing a screen between rows). */
function itemTime(item: Item): number {
  switch (item.kind) {
    case "message":
      return item.message.time ?? Number.NaN;
    case "work":
      return item.steps[0]?.started ?? Number.NaN;
    case "thought":
      return Number.NaN;
    case "screen":
      return item.panel.createdAt;
    case "ended":
      return item.run.finished ?? Number.NaN;
    case "live":
      return Number.POSITIVE_INFINITY;
    case "fold":
      return item.live ? Number.POSITIVE_INFINITY : (item.run.finished ?? Number.NaN);
    default:
      return Number.NaN;
  }
}

/** The turn's helpers that are still running. */
export const runningHelpers = (agents: Subagent[] | undefined) => (agents ?? []).filter((agent) => agent.status === "Running");

const shallow = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key]);
  }
  return false;
};
// A list's members are compared one level down, so a fold's entries made again from the same steps count as the same.
const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, i) => shallow(value, b[i]));
  return shallow(a, b);
};
/**
 * Merge finished fold rows into the final assistant reply immediately preceding them so the
 * completion summary sits inline in the reply footer without adding a separate list item or gap.
 * Live folds and reply-less turns remain standalone rows.
 */
export function inlineFinishedFolds(items: Item[]): Item[] {
  const out: Item[] = [];
  for (const item of items) {
    if (item.kind === "fold" && !item.live) {
      const prev = out.at(-1);
      if (prev && prev.kind === "message" && prev.end && prev.message.role === "assistant" && prev.run?.id === item.run.id) {
        out[out.length - 1] = { ...prev, fold: item };
        continue;
      }
    }
    out.push(item);
  }
  return out;
}

const sameFold = (a: Extract<Item, { kind: "fold" }> | undefined, b: Extract<Item, { kind: "fold" }> | undefined): boolean => {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) =>
    sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  );
};

/**
 * The list again, with each row that didn't change kept as the same object, so a row drawn from it
 * isn't drawn again while the reply streams. `held` is the rows of the last list, by key.
 */
export function reuseItems(held: Map<string, Item> | undefined, next: Item[]): { items: Item[]; byKey: Map<string, Item> } {
  const byKey = new Map<string, Item>();
  const items = next.map((item) => {
    const before = held?.get(item.key);
    const keys = Object.keys(item);
    const same = !!before && keys.length === Object.keys(before).length && keys.every((key) => {
      const now = (item as Record<string, unknown>)[key];
      const was = (before as Record<string, unknown>)[key];
      // A work row draws its own steps and reads only its run's id (LiveTurn.tsx). The run under way
      // is a new object with every step, so by the object each of its rows would be drawn again.
      if (key === "run" && item.kind === "work") return (now as Run | undefined)?.id === (was as Run | undefined)?.id;
      if (key === "fold" && item.kind === "message") {
        return sameFold(now as Extract<Item, { kind: "fold" }> | undefined, was as Extract<Item, { kind: "fold" }> | undefined);
      }
      return sameValue(now, was);
    });
    const kept = same ? before : item;
    byKey.set(item.key, kept);
    return kept;
  });
  return { items, byKey };
}
