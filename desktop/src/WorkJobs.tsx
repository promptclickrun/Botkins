import { ChevronRight, Terminal, TriangleAlert, Users } from "lucide-react";
import { parseStepInput } from "./activityModel";
import { isBackground } from "./activityStory";
import { statusWords, type ChildWorkRow, type ChildWorkStatus } from "./shared/childWork";
import type { Run } from "./types";

export type WorkJob = {
  id: string;
  label: string;
  status: ChildWorkStatus;
  started: number;
  worker?: ChildWorkRow;
  command?: boolean;
};

function jobStatus(status: string, finished?: number): ChildWorkStatus {
  if (status === "Running" && finished == null) return "running";
  if (status === "Failed") return "failed";
  if (status === "Stopped") return "stopped";
  return "done";
}

// A worker also appears in run.agents. Its live state (including pending requests) wins.
// Group speakers are foreground participants, not jobs. Older hosts only provide Crew.
export function backgroundWork(run: Run, workers: readonly ChildWorkRow[]): WorkJob[] {
  const jobs = new Map<string, WorkJob>();
  for (const worker of workers) {
    if (worker.runId !== run.id || worker.chatId !== run.chatId || worker.kind === "agent") continue;
    const { id, label, started, status, finished } = worker;
    jobs.set(id, { id, label, started, worker, status: status === "running" && finished != null ? "done" : status });
  }
  for (const helper of run.agents ?? []) {
    // The host rolls a nested helper into the parent worker on the same run.
    const parent = (helper as typeof helper & { parentAgentId?: string }).parentAgentId;
    if (jobs.has(helper.id) || (parent && jobs.get(parent)?.worker)) continue;
    jobs.set(helper.id, { id: helper.id, label: helper.name, started: helper.started, status: jobStatus(helper.status, helper.finished) });
  }
  for (const step of run.steps ?? []) {
    if (!isBackground(step) || jobs.has(step.id) || (step.agentId && jobs.get(step.agentId)?.worker)) continue;
    const label = parseStepInput(step).description || (step.label !== step.name && step.label) || "Background command";
    jobs.set(step.id, { id: step.id, label, command: true, started: step.started, status: jobStatus(step.status, step.finished) });
  }
  return [...jobs.values()].sort((a, b) => a.started - b.started);
}

export const runningJobs = (jobs: readonly WorkJob[]) => jobs.filter(job => job.status === "running").length;
type JobsProps = { jobs: readonly WorkJob[]; open: (job: WorkJob) => void };

export function WorkJobs({ jobs, open }: JobsProps) {
  if (!jobs.length) return null;
  return <section className="work-jobs" aria-label="Background work">
    <strong>In the background</strong>
    {jobs.map(job => {
      const Icon = job.status === "waiting" ? TriangleAlert : job.command ? Terminal : Users;
      return <button type="button" key={job.id} className="work-story-work" onClick={() => open(job)}>
        <Icon size={14} aria-hidden="true" />
        <span className="work-story-text">{job.label}</span>
        <span data-status={job.status}>{statusWords[job.status]}</span>
        <ChevronRight size={12} aria-hidden="true" />
      </button>;
    })}
  </section>;
}

// The request panel already presents linked approvals. A parent can mirror a child's
// pending request, so show a single notice even when the panel isn't available.
export function WorkNotices({ jobs, open, requests = [] }: JobsProps & { requests?: readonly { id: string }[] }) {
  const seen = new Set(requests.map(r => r.id));
  return <>{jobs.map(job => {
    const waiting = job.status === "waiting";
    if (!waiting && job.status !== "failed") return null;
    const ids = job.worker?.requests ?? [];
    if (waiting && ids.length && ids.every(id => seen.has(id))) return null;
    if (waiting) ids.forEach(id => seen.add(id));
    return <div key={job.id} role="status" className="work-notice" data-status={job.status}>
      <button type="button" className="work-story-work" onClick={() => open(job)}>
        <TriangleAlert size={15} aria-hidden="true" />
        <span>{job.label} {waiting ? "needs you" : "failed"}</span>
        <ChevronRight size={13} aria-hidden="true" />
      </button>
    </div>;
  })}</>;
}
