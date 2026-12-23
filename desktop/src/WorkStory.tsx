// Shared live and finished history. The finished disclosure sits before the answer;
// only the person's choice for that disclosure survives the turn.
import { useMemo, useState, useSyncExternalStore } from "react";
import { ChevronDown, ChevronRight, CircleX, CornerDownRight, Lightbulb, MessageSquareText, TriangleAlert } from "lucide-react";
import { classifyStep, isLookupStep, parseStepInput, stepHeadline, summarizeSteps, toolKind } from "./activityModel";
import { storySteps } from "./activityStory";
import { KindIcon, StepDetailBody } from "./ChatActivity";
import { updateWords, errorExcerpt, type StoryEntry, type StoryLine, storyLines, type StoryWorkStep, stuckSteps, type WorkEnding, workDuration, workEvents, workLine } from "./shared/workStory";
import type { Run, Step } from "./types";
import { runningJobs, WorkJobs, type WorkJob } from "./WorkJobs";

/** Something said in the turn, with its time: an update the bot wrote, or where the person steered or answered. */
export type StoryNote = { key: string; at: number; text: string };

/* ------------------------------------------------------------------ which lines are open */

const opened = new Map<string, boolean>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export function setLineOpen(key: string, open: boolean) {
  opened.set(key, open);
  for (const listener of listeners) listener();
}
/** A turn's log, opened or closed by hand. The live log and the finished line share it, so an open log stays open. */
export function useLineOpen(key: string, byDefault: boolean): [boolean, () => void] {
  const read = () => opened.get(key);
  const chosen = useSyncExternalStore(subscribe, read, read);
  const open = chosen ?? byDefault;
  return [open, () => setLineOpen(key, !open)];
}

/* ------------------------------------------------------------------ the story */

/** A step as the story reads it, in this app's words. */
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

/** The calls a turn's folder lists: the bot's own, without quiet tool lookups, as on the phone. */
export const lineSteps = (run: Run) => storySteps(run.steps, run).filter((step) => !isLookupStep(step) || step.status === "Failed");

/**
 * A finished turn's story lines: its thoughts, its updates, where the person steered or answered,
 * and its own steps by time. `exclude` leaves out the calls under way.
 * `visibility` filters thoughts and tool steps independently for Settings › Chat switches.
 */
export function turnStory(
  run: Run,
  updates: readonly StoryNote[],
  persons: readonly StoryNote[],
  exclude?: (step: Step) => boolean,
  visibility: { thinking?: boolean; tools?: boolean } = {},
): { lines: StoryLine[]; steps: Step[] } {
  const showThinking = visibility.thinking !== false;
  const showTools = visibility.tools !== false;
  const steps = showTools ? lineSteps(run).filter((step) => !exclude?.(step)) : [];
  const timed: { at: number; order: number; entry: StoryEntry }[] = [];
  if (showThinking) {
    for (const thought of run.reasoning ?? []) if (/\S/.test(thought.text)) timed.push({ at: thought.started, order: 0, entry: { kind: "thought", key: "r:" + thought.id, text: thought.text.trim() } });
  }
  for (const update of updates) {
    // Its attachments are in the chat on their own (interimCanvasPayload): the line keeps the words.
    const words = updateWords(update.text);
    if (words) timed.push({ at: update.at, order: 1, entry: { kind: "said", key: "u:" + update.key, text: words } });
  }
  steps.forEach((step) => timed.push({ at: step.started, order: 2, entry: { kind: "step", key: "s:" + step.id, step: storyStep(step) } }));
  if (timed.length) {
    for (const person of persons) timed.push({ at: person.at, order: 1, entry: { kind: "person", key: "p:" + person.key, text: person.text } });
  }
  timed.sort((a, b) => a.at - b.at || a.order - b.order);
  const byId = new Map(steps.map((step) => [step.id, step]));
  const lines = storyLines(timed.map((item) => item.entry), (group) => summarizeSteps(group.map((step) => byId.get(step.id)).filter((step): step is Step => !!step)) || "Used a tool");
  return { lines, steps };
}

/** How a run ended when it didn't finish, from what the computer says (`ending`, or its status for an older one). */
export function runEnding(run: Pick<Run, "status" | "ending">): WorkEnding | undefined {
  if (run.ending) return run.ending;
  if (run.status === "Stopped") return "stopped";
  if (run.status === "Interrupted") return "interrupted";
  if (run.status === "Needs you" || run.status === "Failed") return "failed";
  return undefined;
}

/* ------------------------------------------------------------------ drawing */

function NoteRow({ line }: { line: Extract<StoryLine, { kind: "thought" | "said" | "person" }> }) {
  const [whole, setWhole] = useState(false);
  const Icon = line.kind === "thought" ? Lightbulb : line.kind === "said" ? MessageSquareText : CornerDownRight;
  const text = line.kind === "person" ? "You: " + line.text : line.text;
  const long = text.length > 110 || text.includes("\n");
  return (
    <li className={"work-story-row note " + line.kind}>
      <Icon size={13} className="work-story-icon" aria-hidden="true" />
      <span className={"work-story-text" + (whole ? " whole" : "")}>{text}</span>
      {long && (
        <button type="button" className="work-story-more" aria-expanded={whole} onClick={() => setWhole(!whole)}>
          {whole ? "less" : "more"}
        </button>
      )}
    </li>
  );
}

type DetailTarget = { run: Run; open: (key?: string) => void };

export function WorkCall({ step, run, open }: DetailTarget & { step: Step }) {
  const [shown, setShown] = useState(false);
  return <div className="work-call">
    <button type="button" className="work-story-work" aria-expanded={shown} onClick={() => setShown(!shown)}>
      <KindIcon kind={classifyStep(step) ?? "tool"} size={13} />
      <span className="work-story-text">{stepHeadline(step)}</span>
      {shown ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
    </button>
    {shown && <>
      <StepDetailBody step={step} chatId={run.chatId} runId={run.id} />
      <button type="button" className="work-story-log" onClick={() => open("step-" + step.id)}>Open in Activity ↗</button>
    </>}
  </div>;
}

function WorkRow({ line, steps, open, run }: DetailTarget & { line: Extract<StoryLine, { kind: "stretch" | "failed" }>; steps: Map<string, Step> }) {
  const [expanded, setExpanded] = useState(false);
  const failed = line.kind === "failed";
  const first = failed ? line.stepId : line.stepIds[0];
  const step = steps.get(first);
  return (
    <li className={"work-story-row work" + (failed ? " failed" : "")}>
      <button type="button" className="work-story-work" aria-expanded={failed ? undefined : expanded} aria-label={failed ? line.spoken + ". Opens it in Activity" : line.spoken} onClick={() => failed ? open("step-" + first) : setExpanded(!expanded)}>
        <span className="work-story-icon" aria-hidden="true">{failed ? <CircleX size={14} /> : step ? <KindIcon kind={classifyStep(step) ?? "tool"} size={14} /> : null}</span>
        <span className="work-story-text">{line.words}</span>
        {line.time && <span className="work-story-time">{line.time}</span>}
        {!failed && expanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} className="work-story-chevron" aria-hidden="true" />}
      </button>
      {!failed && expanded && line.stepIds.map(id => {
        const call = steps.get(id);
        return call && <WorkCall key={id} step={call} run={run} open={open} />;
      })}
      {failed && line.error && <pre className="work-story-error">{line.error}</pre>}
    </li>
  );
}

export function WorkHistory({ story, open, run }: DetailTarget & { story: ReturnType<typeof turnStory> }) {
  const steps = useMemo(() => new Map(story.steps.map(step => [step.id, step])), [story.steps]);
  if (!story.lines.length) return null;
  return <ol className="work-story-list">
    {story.lines.map(line => line.kind === "stretch" || line.kind === "failed" ? <WorkRow key={line.key} line={line} steps={steps} open={open} run={run} /> : <NoteRow key={line.key} line={line} />)}
  </ol>;
}

export function WorkStory({
  chatId,
  run,
  updates,
  persons,
  open,
  showThinking = true,
  showTools = true,
  jobs = [],
  openJob,
  onToggle,
  more,
}: {
  chatId: string;
  run: Run;
  updates: readonly StoryNote[];
  persons: readonly StoryNote[];
  open: (key?: string) => void;
  /** Settings › Chat › Thinking switch. */
  showThinking?: boolean;
  /** Settings › Chat › Tool calls switch. */
  showTools?: boolean;
  jobs?: readonly WorkJob[];
  openJob?: (job: WorkJob) => void;
  /** The line opened or closed in place (the chat keeps its place). */
  onToggle?: () => void;
  /** Under the opened list: an older record's summary and tool names, which have no steps. */
  more?: React.ReactNode;
}) {
  const [shown, flip] = useLineOpen(chatId + ":" + run.id, false);
  const own = useMemo(() => showTools ? lineSteps(run) : [], [run, showTools]);
  const running = showTools ? runningJobs(jobs) : 0;
  const extra = running ? `${running} still running` : undefined;
  const ending = runEnding(run);
  const took = workDuration(run, own);
  const held = {
    calls: own.map((step) => step.id),
    updates: updates.map((update) => update.text),
    older: showTools && !run.steps?.length ? run.stepCount ?? run.usedTools?.filter((name) => toolKind(name) !== null).length ?? 0 : 0,
  };
  const said = workLine({
    took, ending, extra,
    events: workEvents(held, showTools ? jobs.map((job) => job.id) : []),
    attention: jobs.some(job => job.status === "waiting"),
  });
  const stuck = useMemo(() => shown ? [] : stuckSteps(storySteps(run.steps, run), ending), [shown, run, ending]);
  const story = useMemo(() => shown ? turnStory(run, updates, persons, undefined, { thinking: showThinking, tools: showTools }) : null, [shown, run, updates, persons, showThinking, showTools]);
  const toggle = () => {
    onToggle?.();
    flip();
  };
  return (
    <section className={"work-story" + (ending ? " ended" : "")} aria-label="Turn activity">
      <div className="work-story-head">
          <button type="button" className="work-story-line" aria-expanded={shown} aria-label={said.spoken} onClick={toggle}>
            {ending && <TriangleAlert size={13} className="work-story-ended" aria-hidden="true" />}
            <span className="work-story-words">
              {said.lead}
              {extra && " · " + extra}
            </span>
            {shown ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
          </button>
          {shown && (
            <button type="button" className="work-story-log" onClick={() => open()} aria-label="Log" aria-description="Opens every step in Activity">
              Log ↗
            </button>
          )}
      </div>
      {stuck.map(step => (
        <div key={step.id} role="status" className="work-notice" data-status="failed">
          <button type="button" className="work-story-work" onClick={() => open("step-" + step.id)}>
            <TriangleAlert size={15} aria-hidden="true" />
            <span>{stepHeadline(step)} failed</span>
            <ChevronRight size={13} aria-hidden="true" />
          </button>
        </div>
      ))}
      {story && <div className="work-story-details">
        <WorkHistory story={story} run={run} open={open} />
        {showTools && openJob && <WorkJobs jobs={jobs} open={openJob} />}
        {more}
      </div>}
    </section>
  );
}
