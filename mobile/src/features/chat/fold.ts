// Settings › Chat › Work in chat, read from what an older phone saved, and a folded turn's story
// lines with this phone's words for its steps (the rule itself is shared with the desktop app:
// desktop/src/shared/workStory.ts).
import type { Run, Step } from "@/link/types";
import { classifyStep, isBridgeWrapperTool, isLookupStep, parseStepInput, stepHeadline, summarizeSteps, toolKind } from "./activityModel";
import { updateWords, errorExcerpt, isWorkInChat, type StoryEntry, type StoryLine, storyLines, type StoryWorkStep, workFromPair, type WorkInChat, workTime } from "../../../../desktop/src/shared/workStory";

export { WORK_IN_CHAT, type WorkInChat } from "../../../../desktop/src/shared/workStory";

/** The old Settings › Chat › Steps, still read from what an older phone saved: folded (the default), show (Open), failed (failed steps only). */
export type StepsChoice = "folded" | "show" | "failed";
const CHOICES: readonly StepsChoice[] = ["folded", "show", "failed"];

/** The old Settings › Chat › Thinking, still read from what an older phone saved: show (Open), folded, hide. */
export type ThinkingChoice = "show" | "folded" | "hide";

/*
 * Which choice a saved record means. Folded, one quiet line per turn with the full activity one tap
 * deeper, is the default for Steps and for Thinking (quiet turns, 2026-12-05); Open, the island, is
 * a choice a person makes in Settings › Chat:
 * - Steps: a choice counts once `stepsPicked` is set (setChatPrefs sets it). Without it, whatever is
 *   saved was a default, so it becomes Folded. A picked value that is no longer a choice (the old
 *   "summary" or "hide") reads as Folded, which is what it looked like.
 * - Thinking: a choice counts once `thinkingPicked` is set. Without it, a saved "hide" stays (it was
 *   never a default); anything else was a default and becomes Folded.
 * A computer that already keeps a chat display sends its own choice, and that wins (settingsSync.ts).
 */
export function settleSteps(saved: { steps?: unknown; stepsPicked?: unknown }): StepsChoice {
  if (saved.stepsPicked !== true) return "folded";
  return CHOICES.includes(saved.steps as StepsChoice) ? (saved.steps as StepsChoice) : "folded";
}

export function settleThinking(saved: { thinking?: unknown; thinkingPicked?: unknown }): ThinkingChoice {
  const value = saved.thinking;
  if (saved.thinkingPicked === true) return value === "folded" || value === "hide" || value === "show" ? value : "show";
  return value === "hide" ? "hide" : "folded";
}

/**
 * Work in chat from a saved record: its own `work` once a phone saved one, else the old pair as it
 * was read (settleSteps, settleThinking): Open steps or Open thinking is Full, anything else Lines.
 */
export function settleWork(saved: { work?: unknown; steps?: unknown; stepsPicked?: unknown; thinking?: unknown; thinkingPicked?: unknown }): WorkInChat {
  if (isWorkInChat(saved.work)) return saved.work;
  return workFromPair(settleSteps(saved), settleThinking(saved));
}

/** One thing in a fold, in the order it happened. */
export type FoldEntry =
  /** Text the bot wrote before it moved on (an interim message, or a piece the phone noted). */
  | { kind: "text"; key: string; text: string }
  | { kind: "thought"; key: string; text: string }
  | { kind: "step"; key: string; step: Step }
  /** Where the person steered or answered; their message itself stays in the chat. */
  | { kind: "person"; key: string; text: string };

/** "52s", "1m 15s", "1h 1m". */
export const spentTime = workTime;

/** The face beside a thought. This geometry is shared without importing the work renderer. */
export const WORK_FACE = 22;

/** A finished turn's line above its reply, and each row of its opened list: 44 points, a whole touch target. */
export const WORK_LINE = 44;

export const stepCount = (steps: number): string => steps ? steps + (steps === 1 ? " step" : " steps") : "";

/** A step as the story reads it: its kind and headline in this phone's words, an edit's lines, and what failed. */
export function storyStep(step: Step): StoryWorkStep {
  const kind = classifyStep(step) ?? "tool";
  const parsed = kind === "read" || kind === "edit" || kind === "write" || step.status === "Failed" ? parseStepInput(step) : undefined;
  const diff = parsed?.diff;
  const error = step.status === "Failed" ? errorExcerpt(step.output) : undefined;
  return {
    id: step.id,
    status: step.status,
    started: step.started,
    ...(typeof step.finished === "number" && { finished: step.finished }),
    kind,
    headline: stepHeadline(step, parsed),
    ...(kind === "read" && parsed?.filePath && { readPath: parsed.filePath }),
    ...(diff && (kind === "edit" || kind === "write") && { added: diff.added, removed: diff.removed }),
    ...(error && { error }),
  };
}

/**
 * A folded turn as story lines (workStory.ts): its thoughts, what the bot said and where the person
 * steered, and one line for each stretch of steps between them, in this phone's words for steps.
 * A phone that asks for light steps has no step input or output until a step is opened, so an
 * edit's lines and a failure's excerpt show only where the computer sent them.
 */
export function foldStory(entries: readonly FoldEntry[]): StoryLine[] {
  const byId = new Map<string, Step>();
  const story: StoryEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === "step") {
      byId.set(entry.step.id, entry.step);
      story.push({ kind: "step", key: entry.key, step: storyStep(entry.step) });
    } else if (entry.kind === "text") {
      // Its attachments are a row of their own in the chat (turn.ts): the line keeps the words.
      const words = updateWords(entry.text);
      if (words) story.push({ kind: "said", key: entry.key, text: words });
    } else story.push({ kind: entry.kind, key: entry.key, text: entry.text });
  }
  return storyLines(story, (steps) => summarizeSteps(steps.map((step) => byId.get(step.id)).filter((step): step is Step => !!step)) || "Used a tool");
}

export const liveLine = (steps: number) => [statusLead(), stepCount(steps)].filter(Boolean).join(" · ");

/** The words beside the bot's face and its typing dots: what it says it is doing, else "Working…". The count is a pill of its own. */
export function statusLead(intent?: string): string {
  return intent?.trim() || "Working…";
}

/** Summary for the always-on "Turn activity" entry in a held reply's menu; undefined when the run has no activity. */
export function runActivityMenuSummary(run: Run | undefined): { detail?: string; failed: boolean } | undefined {
  if (!run) return undefined;
  const steps = (run.steps ?? []).filter((step) => !isBridgeWrapperTool(step.name) && !(isLookupStep(step) && step.status !== "Failed"));
  const usedTools = (run.usedTools ?? []).filter((name) => toolKind(name) !== null);
  const thoughts = (run.reasoning ?? []).filter((entry) => entry.text.trim().length > 0);
  const hasActivity = steps.length > 0
    || thoughts.length > 0
    || !!run.agents?.length
    || !!run.todos?.length
    || !!run.teamwork?.length
    || !!run.taskHandoffs?.length
    || !!run.summary
    || usedTools.length > 0;
  if (!hasActivity) return undefined;
  const totalSteps = steps.length || usedTools.length;
  if (run.status === "Working") {
    return { detail: liveLine(totalSteps), failed: false };
  }
  const took = run.finished ? run.finished - run.time : run.usage?.durationMs;
  const timeText = took && took > 0 ? spentTime(took) : "";
  const parts = [timeText, stepCount(totalSteps)].filter(Boolean);
  return { detail: parts.join(" · ") || undefined, failed: false };
}
