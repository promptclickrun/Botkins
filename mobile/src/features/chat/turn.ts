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
// Work in chat (Settings › Chat; workStory.ts, shared with the desktop app) decides how a turn's
// work shows. A finished turn folds to one quiet line above its final reply, and
// opened it reads as story lines with a row for each helper, worker and command. While a turn runs,
// its one action sits above Ripple (LiveSegment.tsx): the chat shows only the newest thought as it
// streams, then the reply. No step, helper or crew is a row of its own in the chat; the turn's
// activity has every one.
import { answerStart, replayedPart, sameAnswer } from "../../../../desktop/src/shared/answerParts";
import { isSilentMessage } from "../../../link-host/silent-reply.mjs";
import { a2uiPromptKind } from "../../../link-host/a2ui-prompt.mjs";
import type { McpAppCard, Message, PanePanel, Reasoning, Run, Step, Subagent } from "@/link/types";
import { ROUTER_PROVIDER, turnTag, type RouteStep } from "@/features/models/modelRouter";
import { isBridgeWrapperTool, isLookupStep, isStepCoveredByRail, stepHeadline } from "./activityModel";
import { crewOf, isBackground } from "./activityStory";
import { stuckSteps, updateWords, workDuration, workEvents, type WorkHeld, workLine, type WorkInChat } from "../../../../desktop/src/shared/workStory";
import { isAnswerReceipt } from "./agentRailModel";
import { callDividers, type CallDivider } from "./agentCalls";
import { filterRunForWorkerLedger, type ChildWorkRow } from "./childWork";
import { workAlerts, workRows, type WorkRow } from "./workTrail";
import { type FoldEntry } from "./fold";
import { collectReplyMediaAndSurfaces, interimCanvasPayload } from "./interimMedia";
import { imageRows, type ImageItem } from "./imageRow"; // Image generation mount
import { keptLine } from "./keep";

export const TIMELINE_V1 = "turn-timeline-v1";

/** Use this turn's routing evidence, even if the chat has since switched models. A plain
 * failover can happen without the router. A group's run model may belong to a different bot. */
export function replyTagRun(run: Run, message: Message, group: boolean, showModelUsed: boolean) {
  if (run.status === "Working") return;
  if (!showModelUsed && !run.router && !message.router && run.model?.provider !== ROUTER_PROVIDER &&
      !run.route?.some(step => step.kind !== "failover")) return;
  const visible = group ? { ...run, model: undefined } : run;
  return turnTag(visible) ? visible : undefined;
}

export type TurnPrefs = {
  /** Settings › Chat › Work in chat: how work appears during and after a turn. */
  work: WorkInChat;
  /** Interim assistant messages in the chat (Updates). Left out, they show. */
  updates?: boolean;
  /** Chain of thought / reasoning in the chat (Thinking). Left out, enabled. */
  showThinking?: boolean;
  /** Tool calls and code steps in the chat (Tool calls). Left out, enabled. */
  tools?: boolean;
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
      /** Earliest visible row sharing this answer, in the whole chat. */
      answerFrom?: number;
      /** The newest message in the chat. */
      latest: boolean;
      /** This user message is a quiet answer receipt ("You answered · Allow once"). */
      receipt?: boolean;
      /** A reply to an outside agent names its speaker even in a single-bot chat. */
      externalReply?: boolean;
      /** Finished folded turn attached to its final assistant reply, drawn directly above it. */
      fold?: Extract<Item, { kind: "fold" }>;
    }
  /** Text the bot wrote before it moved on: an interim message, or a piece this phone noted from an older computer. */
  | { kind: "text"; key: string; text: string; /** Who wrote it, in a group chat. */ botId?: string; /** The turn ended right after it. */ unfinished?: boolean }
  | { kind: "mcp-app"; key: string; card: McpAppCard; reply?: { message: Message; index: number; run: Run } }
  /** The computer's screen, where a bot showed it (a side pane tab of kind "screen"). */
  | { kind: "screen"; key: string; panel: PanePanel }
  /** Image generation mount: a picture a bot made, where it made it (imageRow.ts, ImageGenRow.tsx). */
  | ImageItem
  | { kind: "ended"; key: string; run: Run; ending: Ending; /** The newest turn, and nothing under way: Try again is offered. */ retry: boolean; /** The turn's line above it already says how it ended. */ lined?: true }
  /** The computer gave the bot more turns in this run by itself: "↻ Kept going: 3 plan steps were open" (keep.ts). */
  | { kind: "kept"; key: string; run: Run; line: string }
  /** One handoff between models in a turn: a thin divider where it started. */
  | { kind: "handoff"; key: string; step: RouteStep }
  /** An agent call as a divider, the same as a model handoff's: "Alfie called Glory", "Glory responded" (agentCalls.ts). */
  | { kind: "call"; key: string; text: string; live: boolean }
  | { kind: "work-alert"; key: string; runId: string; row: WorkRow }
  /**
   * The newest part of the turn under way: the newest thought as it streams (`thinking`, none with
   * Work in chat Off), which only the log shows (LiveSegment.tsx), and the text being written.
   */
  | { kind: "live"; key: "live"; run?: Run; thinking: string; text: string; externalReply?: boolean; /** IDs of reasoning bodies in this active segment, after its last structural boundary. */ reasoningIds?: string[]; /** The body offset already represented by legacy text rows. */ liveFrom?: number; /** A group/fallback body is raw; a single-turn body starts after its cut and trims its leading separator. */ bodyMode?: "raw" | "segment"; /** Room under the text for the turn's line, so the reply stays put when the line appears under it. */ reserve?: true }
  /**
   * A turn's work as one quiet line above its reply (workStory.ts `workLine`); opened, its
   * story lines (FoldRow.tsx).
   */
  | {
      kind: "fold";
      key: string;
      run: Run;
      entries: FoldEntry[];
      hideJobs?: true;
      /** The line before its rows are counted: "Completed · 8 events · 2m 14s". */
      line: string;
      /** What its folder holds (`WorkHeld`, flat so an unchanged row is kept), and how long the turn took: the line is said from them (workTrail.ts). */
      calls: WorkHeld["calls"];
      updates: WorkHeld["updates"];
      older?: number;
      took?: number;
      /** The failed calls the turn stopped on. They show outside the line. */
      stuck?: Step[];
      /** How the turn ended when it didn't finish (endingOf): the line says so, never "Completed". */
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
  /** Worker ids already shown in the rail's Agents sheet: their steps are not the turn's own. */
  ledgerWorkerIds?: ReadonlySet<string>;
  workerRuns?: ReadonlySet<string>;
  alertWorkers?: readonly ChildWorkRow[];
  visibleRequests?: ReadonlySet<string>;
  /** The bots, by id and name, for the agent-call dividers' words. */
  bots?: ReadonlyArray<{ id: string; name: string }>;
  /** Set in a group, a channel or a thread (`sharedChat`), to the chat's own bot: no lines say who called whom there. */
  shared?: string;
  /**
   * Set by feedTimeline.ts when `messages` is one stretch of the chat built by itself: what the
   * whole chat would have told this stretch. `tail` is the stretch that ends the chat (it has the
   * newest message and the turn under way); `before` is the message just ahead of the stretch.
   */
  scope?: { tail: boolean; lastAsked: string | undefined; working: boolean; before?: Message };
};

export type MessageOwnership = {
  repeats?: ReadonlySet<number>;
  savedParts?: ReadonlyMap<string, string>;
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
  const repeated = replayedPart();
  let repeats: Set<number> | undefined;
  let savedParts: Map<string, string> | undefined;
  messages.forEach((message, index) => {
    const owner = isVoiceTranscriptInterim(message) ? undefined : (personOf(message) ?? message.runId);
    owners.push(owner);
    if (!owner || isSilentMessage(message)) return;
    if (message.role === "assistant" && message.segmentId && message.answerId) {
      (savedParts ??= new Map()).set(message.segmentId, message.answerId);
    }
    if (repeated(message)) {
      (repeats ??= new Set()).add(index);
      return;
    }
    const indices = byRun.get(owner);
    if (indices) indices.push(index);
    else byRun.set(owner, [index]);
  });
  return { owners, byRun, ...(repeats && { repeats }), ...(savedParts && { savedParts }) };
}

export type LiveBody = { stream: string; thinking: string; answerId?: string; segmentId?: string } | undefined;

/** A delayed stream clear can follow its saved page. Show the part once.
 * The check uses the page index, never the growing text or the time. */
export function pendingStream(ownership: MessageOwnership, body: LiveBody) {
  return typeof body?.stream === "string" &&
    (!body.answerId || !body.segmentId || ownership.savedParts?.get(body.segmentId) !== body.answerId);
}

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

/** The live row has no separator or height until reply text comes. Thinking is in the log. */
export function liveRowVisible(item: Extract<Item, { kind: "live" }>, body: LiveBody): boolean {
  if (!item.run) return true;
  return !!body && (item.bodyMode === "raw" ? !!body.stream : /\S/.test(body.stream.slice(item.liveFrom ?? 0)));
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
  | { at: number; order: 3; kind: "image"; item: ImageItem } // Image generation mount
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
/** `said` are the turn's messages: in a shared chat, a bot with a reply among them needs no line. */
function callEntries(run: Run, input: TimelineInput, said: readonly number[]): Entry[] {
  const lead = input.shared;
  const shown = lead === undefined ? undefined : new Set(said.flatMap((i) => {
    const message = input.messages[i];
    return message.role === "assistant" && !message.interim && !isSilentMessage(message) ? [message.botId ?? lead] : [];
  }));
  return callDividers(run, input.bots ?? [], "You", shown).map((divider) => ({ at: divider.at, order: -1, kind: "call", divider }));
}
const callItem = (run: Run, divider: CallDivider): Item => ({ kind: "call", key: "cd" + run.id + ":" + divider.id, text: divider.text, live: divider.live });

/** The turn the person can try again: the run of their last message that started one. */
export function lastAskedRun(messages: readonly Message[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user" && messages[i].runId) return messages[i].runId;
  return undefined;
}

/** A message that starts its run: the person's own, not a steer or an answer given while it ran. */
export const startsRun = (message: Message): boolean => message.role === "user" && !!message.runId && personOf(message) === undefined;

/** The chat's list, oldest first. feedTimeline.ts builds it a stretch at a time and keeps what didn't change. */
export function chatTimeline(input: TimelineInput): Item[] {
  const { messages, from, runs, timeline, group, prefs } = input;
  const streaming = typeof input.live?.stream === "string";
  const current = underWay(input.running);
  const scope = input.scope;
  const working = scope ? scope.working : streaming || !!current;
  const ends = scope ? scope.tail : true;
  const runOf = (id: string | undefined): Run | undefined => (!id ? undefined : current?.id === id ? current : (runs[id] ?? (input.running?.id === id ? input.running : undefined)));
  // The turn the person can try again: the run of their last message that started one.
  const lastAsked = scope ? scope.lastAsked : lastAskedRun(messages);

  // Which messages belong to which run: the person's message that started it, what came in during it, its replies.
  const ownership = input.ownership ?? indexMessageOwnership(messages);
  const owners = ownership.owners;
  const screens = [...(input.screens ?? [])];
  const placed = new Set<string>();
  const done = new Set<string>();
  const items: Item[] = [];
  const isProtocol = (index: number) => isA2uiProtocolPrompt(messages[index]);
  const startByRun = new Map<string, number>();
  const externalTurn = (id: string | undefined) => {
    const start = id ? startByRun.get(id) : undefined;
    return start !== undefined && messages[start].from?.kind === "agent";
  };
  const messageItem = (index: number, more: Partial<Extract<Item, { kind: "message" }>> = {}): Item => {
    const raw = messages[index];
    const legacyVoice = isVoiceTranscriptInterim(raw);
    const message = legacyVoice ? { ...raw, interim: undefined, runId: undefined } : raw;
    const receipt = isAnswerReceipt(message, index > 0 ? messages[index - 1] : scope?.before) || undefined;
    const externalReply = message.role === "assistant" && externalTurn(message.runId);
    const first = more.end && message.answerId ? answerStart(messages, index) : index;
    return { kind: "message", key: "m" + (from + index), message, index: from + index, run: legacyVoice ? undefined : runOf(message.runId), end: false, latest: ends && index === messages.length - 1, ...(receipt && { receipt }), ...(externalReply && { externalReply }), ...(first < index && { answerFrom: from + first }), ...more };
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
      latest: ends && index === messages.length - 1,
    };
  };
  const showUpdates = prefs.updates ?? true;
  const showThinking = prefs.showThinking !== false;
  const showTools = prefs.tools !== false;
  const liveThinking = prefs.work !== "off" && showThinking;
  /** The newest part of the turn under way. With a run, nothing to draw means no row: the rail's live segment says what it is doing. */
  const live = (run: Run | undefined, thinking: string, text: string, liveFrom = 0, reasoningIds?: string[], bodyMode: "raw" | "segment" = "segment"): Item[] => {
    if (run && !text && !thinking && !input.livePlaceholder) return [];
    // A stream can arrive before its run. Only an unanswered prompt can own that stream.
    const externalReply = run ? externalTurn(run.id) : lastAsked && !runOf(lastAsked) && !lastNoRunReplyByRun.has(lastAsked) && externalTurn(lastAsked);
    return [{ kind: "live", key: "live", run, thinking, reasoningIds, text, liveFrom, bodyMode, ...(externalReply && { externalReply }), ...((showThinking || showTools || showUpdates) && { reserve: true as const }) }];
  };
  /** The turn's own steps: not a helper's in the Agents sheet, not one a rail card draws, not quiet bookkeeping. */
  const visibleRunSteps = (run: Run) =>
    (run.steps ?? []).filter(
      (step) =>
        !(step.agentId && input.ledgerWorkerIds?.has(step.agentId)) &&
        !isStepCoveredByRail(step, run) &&
        !isBridgeWrapperTool(step.name) &&
        !(isLookupStep(step) && step.status !== "Failed"),
    );
  const inlineRunOf = (run: Run) => filterRunForWorkerLedger(run, input.ledgerWorkerIds);

  // Keep the same keyed row when the final reply arrives. Moving a page inside that
  // message would discard its selection and restart its bridge. Only its hold menu changes.
  const shownApps = new Set<string>();
  /**
   * The turn's apps not drawn yet. They go at its end, but one that was there before the person
   * steered or answered stays above what they said: `said` is that message, and the rest wait.
   */
  const showApps = (run: Run, index?: number, said?: Message, into = items) => {
    if (!run.mcpApps?.length) return;
    const reply = index === undefined ? undefined : { message: messages[index], index: from + index, run };
    for (const card of run.mcpApps) {
      const key = "app:" + run.id + ":" + card.id;
      // A quiet card is a line of the bot's tool work, and goes where tool calls go.
      if (shownApps.has(key) || (card.quiet && !showTools)) continue;
      if (said && (personOf(said) === undefined || !(card.at < timeOf(said.time)))) continue;
      shownApps.add(key);
      into.push({ kind: "mcp-app", key, card, reply });
    }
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
    let head = allReplies.length - 1;
    if (run?.continued && !group && !isLive && head > 0) {
      const first = answerStart(messages, allReplies[head]);
      while (head > 0 && allReplies[head - 1] >= first) head--;
    }
    const early = run?.continued && !group ? (isLive ? allReplies : allReplies.slice(0, head)) : [];
    const replies = allReplies.filter((i) => !early.includes(i));
    const inside = mine.filter((i) => i !== start && !replies.includes(i));
    const kept = (): Item[] => (run && keptLine(run) ? [{ kind: "kept", key: "k" + run.id, run, line: keptLine(run) as string }] : []);

    // Work that waits on the person, or failed, stays next to its turn, outside the log and the line.
    if (run) {
      const jobs = workRows(run, input.alertWorkers ?? []);
      for (const row of workAlerts(jobs, input.visibleRequests ?? new Set())) {
        items.push({ kind: "work-alert", key: `alert:${run.id}:${row.key}`, runId: run.id, row });
      }
    }
    // Until the turn closes, what the bot says in it reads as replies. Then it folds.
    if (run && !isLive) return foldTurn(run, replies, inside, early, kept);

    if (!run) {
      const seen = collectReplyMediaAndSurfaces(replies.map((i) => messages[i]));
      for (const i of mine) {
        if (i === start) continue;
        const message = messages[i];
        if (isProtocol(i)) continue;
        if (!message.interim) items.push(messageItem(i, { end: i === replies.at(-1) }));
        else {
          const showInline = Boolean(showUpdates && clean(message.text));
          if (showInline) items.push({ kind: "text", key: "i" + (from + i), text: clean(message.text) });
          const surfaced = surfacedInterimItem(i, seen.mediaPaths, seen.surfaceIds, !showInline);
          if (surfaced) items.push(surfaced);
        }
      }
      return;
    }

    // The turn under way: what the person and the bot said in it, in order, and its newest part.
    // Its steps and thoughts are read for where the text is cut (an older computer), not drawn.
    const entries: Entry[] = [];
    for (const i of (group ? mine.filter((i) => i !== start) : inside).filter((i) => !isProtocol(i))) entries.push({ at: timeOf(messages[i].time), order: 1, kind: "message", index: i });
    for (const step of visibleRunSteps(run)) entries.push({ at: step.started, order: 2, kind: "step", step, key: stepKey(step) });
    for (const thought of run.reasoning ?? []) entries.push({ at: thought.started, order: 0, kind: "thought", thought, key: thoughtKey(thought) });
    for (const panel of screens) {
      if (placed.has(panel.id) || panel.createdAt < run.time) continue;
      placed.add(panel.id);
      entries.push({ at: panel.createdAt, order: 3, kind: "screen", panel });
    }
    for (const item of imageRows(run)) entries.push({ at: item.at, order: 3, kind: "image", item }); // Image generation mount
    entries.push(...handoffEntries(run), ...callEntries(run, input, ownership.byRun.get(run.id) ?? []));
    entries.sort((a, b) => a.at - b.at || a.order - b.order);

    // The text this phone noted for the turn, cut where things came (an older computer only).
    const noted = !timeline && !group ? input.marks?.[run.id] : undefined;
    const text = input.live?.stream ?? "";
    let offset = 0;
    // The newest thought after the last thing drawn: the live row streams it.
    let thought: Reasoning | undefined;

    const inline = showUpdates && prefs.work !== "off";
    const speak = (key: string, text: string, botId?: string) => {
      if (!inline || !text) return;
      thought = undefined;
      items.push({ kind: "text", key, text, ...(group && botId && { botId }) });
    };
    const textUpTo = (key: string) => {
      const mark = noted?.marks[key];
      if (mark === undefined || mark <= offset) return;
      const piece = text.slice(offset, mark);
      speak("t" + run.id + ":" + offset, clean(piece));
      offset = mark;
    };

    const seenInterim = collectReplyMediaAndSurfaces(replies.map((i) => messages[i]));
    for (const entry of entries) {
      if (entry.kind === "step" || entry.kind === "thought") {
        textUpTo(entry.key);
        if (entry.kind === "thought" && /\S/.test(entry.thought.text)) thought = entry.thought;
        continue;
      }
      if (entry.kind === "message") {
        const message = messages[entry.index];
        // An interim text is drawn as the bot's update (Updates says whether), not as a reply.
        if (message.interim) {
          // It draws its attachments where it wrote them. One with only attachments is a row of just those.
          const words = inline && !!updateWords(message.text);
          const surfaced = surfacedInterimItem(entry.index, seenInterim.mediaPaths, seenInterim.surfaceIds, !words);
          if (words) speak("i" + (from + entry.index), clean(message.text), message.botId);
          if (surfaced) thought = undefined;
          if (surfaced) items.push(surfaced);
          continue;
        }
        textUpTo(personKey(message));
        showApps(run, group ? replies.at(-1) : undefined, message);
      }
      thought = undefined;
      if (entry.kind === "message") items.push(messageItem(entry.index, { end: group && entry.index === replies.at(-1) }));
      else if (entry.kind === "handoff") items.push(handoffItem(run, entry.step));
      else if (entry.kind === "call") items.push(callItem(run, entry.divider));
      else if (entry.kind === "image") items.push(entry.item); // Image generation mount
      else if (entry.kind === "screen") items.push({ kind: "screen", key: "s" + entry.panel.id, panel: entry.panel });
    }

    const rest = text.slice(offset);
    // The newest part goes with the text being written, at the bottom: the newest thought, as it grows
    // (an older computer sends it as live text before it lists any thought). It goes as written:
    // the status takes one headline from the whole of it.
    const thinking = !liveThinking ? "" : thought ? thought.text.trim() : !run.reasoning?.length ? (input.live?.thinking ?? "").trim() : "";
    const ids = liveThinking && thought ? [thought.id] : run.reasoning?.length ? [] : undefined;
    items.push(...kept(), ...live(run, thinking, group ? rest : rest.replace(/^\s+/, ""), offset, ids, group ? "raw" : "segment"));
    showApps(run, group ? replies.at(-1) : undefined);
  };

  /**
   * A folded turn once it ended: what the
   * person said and the reply stay in the chat, everything else goes into the fold, in the order it
   * happened. A group chat keeps its members' replies in turn.
   */
  const foldTurn = (run: Run, replies: number[], inside: number[], early: number[], kept: () => Item[]) => {
    const own = visibleRunSteps(run).filter(step => !isBackground(step) && !(step.agentId && run.agents?.some(agent => agent.id === step.agentId)));
    // The line says how a turn ended when it didn't finish (stopped, failed…), never "Worked".
    const ending = endingOf(run);
    const entries: Entry[] = [];
    for (const i of inside.filter((i) => !isProtocol(i))) entries.push({ at: timeOf(messages[i].time), order: 1, kind: "message", index: i });
    for (const step of own) entries.push({ at: step.started, order: 2, kind: "step", step, key: stepKey(step) });
    for (const thought of run.reasoning ?? []) entries.push({ at: thought.started, order: 0, kind: "thought", thought, key: thoughtKey(thought) });
    if (!group)
      for (const panel of screens) {
        if (placed.has(panel.id) || panel.createdAt < run.time || panel.createdAt > timeOf(run.finished)) continue;
        placed.add(panel.id);
        entries.push({ at: panel.createdAt, order: 3, kind: "screen", panel });
      }
    for (const item of imageRows(run)) entries.push({ at: item.at, order: 3, kind: "image", item }); // Image generation mount
    entries.push(...handoffEntries(run), ...callEntries(run, input, ownership.byRun.get(run.id) ?? []));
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
    // The bot's updates fold with its thinking, in the order they came.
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
        if (showTools) fold.push({ kind: "step", key: entry.key, step: entry.step });
      } else if (entry.kind === "thought") {
        textUpTo(entry.key);
        const said = entry.thought.text.trim();
        if (showThinking && said) fold.push({ kind: "thought", key: entry.key, text: said });
      } else if (entry.kind === "screen") shown.push({ kind: "screen", key: "s" + entry.panel.id, panel: entry.panel });
      // Image generation mount: a picture stays in the chat when the work folds, as a screen card does.
      else if (entry.kind === "image") {
        if (group) groupCalls.push({ at: entry.at, item: entry.item });
        else shown.push(entry.item);
      }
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
          if (showUpdates && updateWords(said)) update({ kind: "text", key: "i" + (from + entry.index), text: said });
          const surfaced = surfacedInterimItem(entry.index, seenFold.mediaPaths, seenFold.surfaceIds, true);
          if (surfaced) {
            if (group) groupSurfaced.set(entry.index, surfaced);
            else shown.push(surfaced);
          }
          continue;
        }
        textUpTo(personKey(message));
        if (!group) {
          showApps(run, replies.at(-1), message, shown);
          shown.push(messageItem(entry.index));
        }
        // Neither a command nor another bot's live update belongs under You.
        if (message.role === "command" || (message.from && message.from.kind !== "guest") || message.handoffFrom || message.taskUpdate || message.taskResult) continue;
        // An earlier turn's reply is drawn where it came, and is no person's line in the fold.
        if (early.includes(entry.index)) continue;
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
        showApps(run, replies.at(-1), messages[i]);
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
    // Helpers and background commands are rows in the opened line (FoldRow.tsx).
    const crew = showTools ? crewOf(inlineRun) : null;
    const shownOwn = showTools ? own : [];
    const hasVisibleTools = showTools && (shownOwn.length > 0 || !!input.workerRuns?.has(run.id) || !!inlineRun.agents?.length || !!run.todos?.length || !!run.summary || !!crew);
    const stuck = stuckSteps(own, ending?.kind);
    const lined = fold.some((entry) => entry.kind !== "person") || hasVisibleTools || stuck.length > 0;
    if (lined) {
      const took = workDuration(run, shownOwn);
      const held: WorkHeld = {
        calls: shownOwn.map((step) => step.id),
        updates: fold.flatMap((entry) => (entry.kind === "text" ? [entry.text] : [])),
        older: showTools && !run.steps?.length ? run.stepCount ?? run.usedTools?.filter((name) => toolKind(name) !== null).length ?? 0 : 0,
      };
      // The rows of helpers and background commands join the count where they are known (FoldRow.tsx).
      const said = workLine({ took, ending: ending?.kind, events: workEvents(held) });
      items.push({
        kind: "fold",
        key: "f:" + run.id,
        run: inlineRun,
        entries: fold,
        ...(!showTools && { hideJobs: true as const }),
        line: said.lead,
        ...held,
        took,
        ...(stuck.length > 0 && { stuck }),
        ...(ending && { ending: ending.kind }),
      });
    }
    if (ending) items.push({ kind: "ended", key: "e" + run.id, run, ending, retry: run.id === lastAsked && !working, ...(lined && { lined: true as const }) });
    showApps(run, replies.at(-1));
  };

  const lastIndexByRun = new Map<string, number>();
  const lastNoRunReplyByRun = new Map<string, number>();
  const seenRuns: string[] = [];
  const seenRunIds = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const owner = owners[i];
    if (!owner || ownership.repeats?.has(i)) continue;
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
      if (!ownership.repeats?.has(i) && !isA2uiProtocolPrompt(messages[i]) && !isSilentMessage(messages[i])) {
        if (messages[i].interim && !isVoiceTranscriptInterim(messages[i])) {
          const showInline = Boolean(showUpdates && clean(messages[i].text));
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
  if (!ends) return items;
  if (current && !done.has(current.id)) block(current.id);
  else if (streaming && !current) items.push(...live(undefined, liveThinking ? (input.live?.thinking ?? "").trim() : "", input.live?.stream ?? "", 0, undefined, "raw"));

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
    case "screen":
      return item.panel.createdAt;
    case "ended":
      return item.run.finished ?? Number.NaN;
    case "live":
      return Number.POSITIVE_INFINITY;
    case "fold":
      return item.run.finished ?? Number.NaN;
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
 * completion summary sits directly above that reply without adding a separate list item or gap.
 * Reply-less turns remain standalone rows.
 */
export function inlineFinishedFolds(items: Item[]): Item[] {
  const out: Item[] = [];
  for (const item of items) {
    if (item.kind === "fold") {
      const prev = out.at(-1);
      if (prev && prev.kind === "message" && prev.end && prev.message.role === "assistant" && prev.run?.id === item.run.id) {
        let head = out.length - 1;
        while (head > 0) {
          const earlier = out[head - 1];
          if (earlier.kind !== "message" || !sameAnswer(earlier.message, prev.message)) break;
          if (prev.answerFrom === undefined ? earlier.index + (out.length - head) !== prev.index : earlier.index < prev.answerFrom) break;
          head--;
        }
        const first = out[head];
        if (first.kind === "message") out[head] = { ...first, fold: item };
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
      // A person's message reads only this much of its run (Messages.tsx): whose turn it is, whether it is still
      // working, and whether a routine or a panel sent it. So it is kept while its turn takes steps.
      if (key === "run" && item.kind === "message" && item.message.role === "user") {
        const run = now as Run | undefined;
        const held = was as Run | undefined;
        return run === held || (!!run && !!held && run.id === held.id && run.status === held.status && run.scheduleId === held.scheduleId && run.panelId === held.panelId);
      }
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
