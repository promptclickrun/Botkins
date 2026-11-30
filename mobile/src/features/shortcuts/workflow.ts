// A workflow shortcut owns its link for the duration of the call, never touching foreground UI state.
import type { LinkClient } from "@/link/client";
import type { Workflow, WorkflowRun, WorkflowStepRun } from "@/link/types";

type Link = Pick<LinkClient, "call">;
type News = { epoch: string; v: Record<string, number> | null; parts: Record<string, unknown> };

export type ShortcutWorkflowRun = {
  workflow: string;
  inputs?: string;
  wait: boolean;
};

const sync = (link: Link, options = {}) => link.call<News>("link.sync", { steps: "light", appends: {}, ...options });

export function parseWorkflowInputs(raw?: string): Record<string, unknown> | undefined {
  if (raw === undefined || !raw.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Inputs must be a JSON object, like {"topic": "news"}.');
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error('Inputs must be a JSON object, like {"topic": "news"}.');
  }
  return parsed as Record<string, unknown>;
}

/** Workflow list for the iOS Shortcuts picker. */
export async function shortcutWorkflows(link: Link) {
  const response = await link.call<{ workflows?: Workflow[]; runs?: WorkflowRun[] }>("workflowsList");
  const workflows = Array.isArray(response?.workflows) ? response.workflows : [];
  return {
    workflows: workflows.map((workflow) => ({
      id: workflow.id,
      name: workflow.name,
      description: workflow.description ?? "",
      enabled: workflow.enabled !== false,
    })),
  };
}

function formatOutputs(outputs: Record<string, unknown> | undefined): string {
  if (!outputs || typeof outputs !== "object") return "";
  const entries = Object.entries(outputs).filter(([, value]) => value !== undefined && value !== null && (typeof value !== "string" || value.trim().length > 0));
  if (!entries.length) return "";
  if (entries.length === 1) {
    const [, value] = entries[0];
    return typeof value === "string" ? value.trim() : JSON.stringify(value);
  }
  return JSON.stringify(Object.fromEntries(entries));
}

function completedStepsNewestFirst(run: WorkflowRun): WorkflowStepRun[] {
  const indexed = Object.values(run.steps ?? {})
    .filter((step) => step.status === "completed" && step.kind !== "trigger")
    .map((step, index) => ({ step, index }));
  indexed.sort((a, b) => {
    const timeDiff = (b.step.finishedAt ?? b.step.startedAt ?? 0) - (a.step.finishedAt ?? a.step.startedAt ?? 0);
    return timeDiff !== 0 ? timeDiff : b.index - a.index;
  });
  return indexed.map((entry) => entry.step);
}

/** Extracts the most useful human-readable output from a completed workflow run. */
export function extractWorkflowOutput(run: WorkflowRun): string {
  const completed = completedStepsNewestFirst(run);
  const generative = completed.filter((step) => step.kind === "agent" || step.kind === "model");
  for (const step of generative) {
    const text = formatOutputs(step.outputs);
    if (text) return text;
  }
  for (const step of generative) {
    const summary = step.summary?.trim();
    if (summary) return summary;
  }
  const outputs = completed.filter((step) => step.kind === "output");
  for (const step of outputs) {
    const text = formatOutputs(step.outputs) || step.summary?.trim();
    if (text) return text;
  }
  for (const step of completed) {
    const text = formatOutputs(step.outputs) || step.summary?.trim();
    if (text) return text;
  }
  if (run.context && typeof run.context === "object") {
    const triggerKeys = new Set([
      "run_time",
      "triggered_by",
      ...Object.keys((run.triggerNodeId ? run.steps?.[run.triggerNodeId]?.outputs : undefined) ?? {}),
    ]);
    const extra = Object.fromEntries(Object.entries(run.context).filter(([key]) => !triggerKeys.has(key)));
    const text = formatOutputs(extra);
    if (text) return text;
  }
  return "Workflow completed.";
}

export function workflowRunOutcome(run: WorkflowRun): string | undefined {
  if (run.status === "running") return undefined;
  if (run.status === "completed") return extractWorkflowOutput(run);
  if (run.status === "waiting_approval") throw new Error("This workflow is waiting for your approval in Botkins.");
  if (run.status === "cancelled") throw new Error(run.error || "The workflow run was cancelled.");
  throw new Error(run.error || "The workflow run failed.");
}

export async function runWorkflowShortcut(link: Link, input: ShortcutWorkflowRun, signal: AbortSignal): Promise<string> {
  const workflowId = input.workflow.trim();
  if (!workflowId) throw new Error("Choose a workflow to run.");
  const parsedInputs = parseWorkflowInputs(input.inputs);

  let epoch: string | undefined;
  let have: Record<string, number> | null | undefined;
  if (input.wait) {
    signal.throwIfAborted();
    const initial = await sync(link);
    epoch = initial.epoch;
    have = initial.v;
  }

  signal.throwIfAborted();
  const started = await link.call<WorkflowRun>("workflowRun", workflowId, parsedInputs ? { inputs: parsedInputs } : {});
  if (!input.wait) return "Started workflow.";

  const immediate = workflowRunOutcome(started);
  if (immediate !== undefined) return immediate;

  while (!signal.aborted) {
    const news = await sync(link, { ...(epoch ? { epoch } : {}), ...(have ? { have } : {}), wait: 15_000 });
    epoch = news.epoch;
    if (news.v) have = news.v;

    let current: WorkflowRun | undefined;
    const syncedRuns = news.parts.workflowRuns as WorkflowRun[] | undefined;
    if (Array.isArray(syncedRuns)) {
      current = syncedRuns.find((item) => item.id === started.id);
    } else {
      signal.throwIfAborted();
      const listed = await link.call<{ workflows?: Workflow[]; runs?: WorkflowRun[] }>("workflowsList");
      current = listed?.runs?.find((item) => item.id === started.id);
    }
    if (current) {
      const outcome = workflowRunOutcome(current);
      if (outcome !== undefined) return outcome;
    }
  }
  throw new Error("The shortcut stopped waiting. Check the workflow in Botkins.");
}
