// The helpers a turn started (the desktop app's "In the background"): the line above the composer,
// and one helper's activity. No React Native imports, so tests/turn.test.ts runs it.
import type { Message, Run, Step, Subagent } from "@/link/types";
import { helperActivity } from "./activityStory";
import { inputField } from "./turn";

/** "In the background · 2 running", or "… · 3 finished" (the desktop app's words). Running background commands count as running. */
export function railLabel(agents: Subagent[], commands = 0): string {
  const running = agents.filter((agent) => agent.status === "Running").length + commands;
  return "In the background · " + (running ? running + " running" : agents.length + " finished");
}

/** The turn's background commands still running: chips on the rail, beside its helpers. */
export const runningCommands = (steps: Step[] | undefined): Step[] => (steps ?? []).filter((step) => step.background && step.status === "Running");

/**
 * The chat's newest turn, whose helpers the rail shows: the chat's run part when there is one (the
 * turn under way, or the newest turn when it ended without a reply), else the run of the newest
 * message that has one.
 */
export function latestTurn(running: Run | null | undefined, messages: Message[], runs: Record<string, Run>): Run | undefined {
  if (running) return running;
  for (let i = messages.length - 1; i >= 0; i--) {
    const id = messages[i].runId;
    if (id && runs[id]) return runs[id];
  }
  return undefined;
}

export type HelperDetail = {
  helper: Subagent;
  /** What it was asked to do. */
  asked?: string;
  /** What it came back with, once it finished. */
  answer?: string;
  /** Its own steps, or null when the computer doesn't say which steps were a helper's. */
  steps: Step[] | null;
  /** How long it ran, or has run so far (from `now`). */
  took: number;
};

/**
 * One helper of a run. The step that started it has the helper's id: its input holds what it was
 * asked and its output what it said, on any computer. A computer with "turn-timeline-v1" also marks
 * the helper's own steps and says the rest on the helper itself.
 */
export function helperDetail(run: Run, helperId: string, timeline: boolean, now = Date.now()): HelperDetail | null {
  const helper = run.agents?.find((agent) => agent.id === helperId);
  if (!helper) return null;
  const all = run.steps ?? [];
  const start = all.find((step) => step.id === helper.id);
  const finished = helper.status !== "Running";
  const asked = helper.prompt?.trim() || inputField(start?.input, "prompt", "task", "message", "description") || helper.description?.trim() || undefined;
  const answer = finished ? helper.result?.trim() || start?.output?.trim() || (helper.status === "Failed" ? helper.detail : undefined) || undefined : undefined;
  const { steps, reasoning, intent } = helperActivity(run, helper);
  const known = timeline || steps.length > 0 || all.some((step) => !!step.agentId);
  return { helper: { ...helper, reasoning, intent }, asked, answer, steps: known ? [...steps].reverse().sort((a, b) => b.started - a.started) : null, took: Math.max(0, (helper.finished ?? now) - helper.started) };
}
