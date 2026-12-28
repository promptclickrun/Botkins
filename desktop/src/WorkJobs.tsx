import { ChevronRight, Terminal, TriangleAlert, Users } from "lucide-react";
import { parseStepInput } from "./activityModel";
import { isBackground } from "./activityStory";
import { statusWords, workerCoverage, stateOf, workerTitle, type ChildWorkRow, type ChildWorkState } from "./shared/childWork";
import type { Run } from "./types";

export type WorkJob = {
  id: string;
  label: string;
  status: ChildWorkState;
  started: number;
  worker?: ChildWorkRow;
  command?: boolean;
};

function jobStatus(status: string, finished?: number): ChildWorkState {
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
    // Its call's own step is over once it let the command go. Only this row says how the command does.
    if (worker.kind === "command") {
      jobs.set(id, { id, label, command: true, started, status });
      continue;
    }
    jobs.set(id, { id, label: workerTitle(worker), started, worker, status: status === "running" && finished != null ? "done" : stateOf(worker) });
  }
  const covered = workerCoverage(run.agents, new Set(jobs.keys()));
  for (const helper of run.agents ?? []) {
    if (covered.has(helper.id)) continue;
    jobs.set(helper.id, { id: helper.id, label: helper.name, started: helper.started, status: jobStatus(helper.status, helper.finished) });
  }
  for (const step of run.steps ?? []) {
    if (!isBackground(step) || jobs.has(step.id) || (step.agentId && covered.has(step.agentId))) continue;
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

// Only what waits on the person leaves the activity: a failed helper or command is a row inside it
// (WorkJobs), as on the phone. The request panel already presents linked approvals. A parent can mirror a child's
// pending request, so show a single notice even when the panel isn't available.
export function WorkNotices({ jobs, open, requests = [] }: JobsProps & { requests?: readonly { id: string }[] }) {
  const seen = new Set(requests.map(r => r.id));
  return <>{jobs.map(job => {
    if (job.status !== "waiting") return null;
    const ids = job.worker?.requests ?? [];
    if (ids.length && ids.every(id => seen.has(id))) return null;
    ids.forEach(id => seen.add(id));
    return <div key={job.id} role="status" className="work-notice" data-status={job.status}>
      <button type="button" className="work-story-work" onClick={() => open(job)}>
        <TriangleAlert size={15} aria-hidden="true" />
        <span>{job.label} needs you</span>
        <ChevronRight size={13} aria-hidden="true" />
      </button>
    </div>;
  })}</>;
}
