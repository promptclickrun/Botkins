// A finished turn's work as one quiet line under its reply (direction C of the work display, the
// owner's pick 2026-12-09): "Worked 2m 14s · 8 steps" and a small chevron, "· 1 failed" in the
// danger colour, or how a turn that didn't finish ended ("Stopped after 3m 10s · 14 steps"). No
// chip, card or background: what floats is glass, finished work is text. A click opens it in place
// as a short list on a hairline: each thought as one muted line (one line, then "more"), what the
// bot said and where the person steered, and between them one line for each stretch of steps
// ("Read 3 files, searched files") with its time; a failed step is a line of its own, in the danger
// colour, with what failed. A stretch's line opens the side pane's Activity at its steps; "Log"
// opens the whole turn there. Work in chat Full opens the line by default; the person's choice for
// a turn wins and is kept while the window is open. The rule is shared with the phone
// (src/shared/workStory.ts); the words for steps are this app's (activityModel.ts).
import { useMemo, useState, useSyncExternalStore } from "react";
import { ChevronDown, ChevronRight, CircleX, CornerDownRight, Lightbulb, MessageSquareText, TriangleAlert } from "lucide-react";
import { classifyStep, parseStepInput, stepHeadline, summarizeSteps } from "./activityModel";
import { storySteps } from "./activityStory";
import { KindIcon } from "./ChatActivity";
import { errorExcerpt, type StoryEntry, type StoryLine, storyLines, type StoryWorkStep, type WorkEnding, workLine } from "./shared/workStory";
import type { Run, Step } from "./types";

/** Something said in the turn, with its time: an update the bot wrote, or where the person steered or answered. */
export type StoryNote = { key: string; at: number; text: string };

/* ------------------------------------------------------------------ which lines are open */

const opened = new Map<string, boolean>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
function useLineOpen(key: string, byDefault: boolean): [boolean, () => void] {
  const read = () => opened.get(key);
  const chosen = useSyncExternalStore(subscribe, read, read);
  const open = chosen ?? byDefault;
  const flip = () => {
    opened.set(key, !open);
    for (const listener of listeners) listener();
  };
  return [open, flip];
}

/* ------------------------------------------------------------------ the story */

/** A step as the story reads it, in this app's words. */
export function storyStep(step: Step): StoryWorkStep {
  const kind = classifyStep(step) ?? "tool";
  const parsed = kind === "edit" || kind === "write" || step.status === "Failed" ? parseStepInput(step) : undefined;
  const diff = parsed?.diff;
  const error = step.status === "Failed" ? errorExcerpt(step.output) : undefined;
  return {
    id: step.id,
    status: step.status,
    started: step.started,
    ...(typeof step.finished === "number" && { finished: step.finished }),
    kind,
    headline: stepHeadline(step, parsed),
    ...(diff && (kind === "edit" || kind === "write") && { added: diff.added, removed: diff.removed }),
    ...(error && { error }),
  };
}

/**
 * A finished turn's story lines: its thoughts, its updates, where the person steered or answered,
 * and its own steps (not a helper's or a background command's: those are the rail's Agents) by time.
 * `exclude` leaves out steps the chat shows elsewhere (a worker in the rail's Agents).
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
  const steps = showTools ? storySteps(run.steps ?? [], run).filter((step) => !exclude?.(step)) : [];
  const timed: { at: number; order: number; entry: StoryEntry }[] = [];
  if (showThinking) {
    for (const thought of run.reasoning ?? []) if (/\S/.test(thought.text)) timed.push({ at: thought.started, order: 0, entry: { kind: "thought", key: "r:" + thought.id, text: thought.text.trim() } });
  }
  for (const update of updates) {
    // Its attachments are in the chat on their own (interimCanvasPayload): the line keeps the words.
    const words = update.text.split("\n").filter((line) => !/^\s*MEDIA:/.test(line)).join("\n").trim();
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

function WorkRow({ line, steps, open }: { line: Extract<StoryLine, { kind: "stretch" | "failed" }>; steps: Map<string, Step>; open: (key?: string) => void }) {
  const failed = line.kind === "failed";
  const first = failed ? line.stepId : line.stepIds[0];
  const kinds = failed ? [] : line.stepIds.map((id) => steps.get(id)).flatMap((step) => (step ? [classifyStep(step) ?? "tool"] : []));
  const most = kinds.sort((a, b) => kinds.filter((k) => k === b).length - kinds.filter((k) => k === a).length)[0];
  return (
    <li className={"work-story-row work" + (failed ? " failed" : "")}>
      <button type="button" className="work-story-work" aria-label={line.spoken + ". Opens it in Activity"} onClick={() => open("step-" + first)}>
        <span className="work-story-icon" aria-hidden="true">{failed ? <CircleX size={14} /> : most ? <KindIcon kind={most} size={14} /> : null}</span>
        <span className="work-story-text">{line.words}</span>
        {line.time && <span className="work-story-time">{line.time}</span>}
        <ChevronRight size={12} className="work-story-chevron" aria-hidden="true" />
      </button>
      {failed && line.error && <pre className="work-story-error">{line.error}</pre>}
    </li>
  );
}

/**
 * A finished turn's line and, opened, its story. `chatId`+`run` key what is open. `open` opens the
 * side pane's Activity (on a step: "step-<id>"). `extra` is said after the line ("2 helpers finished").
 */
export function WorkStory({
  chatId,
  run,
  updates,
  persons,
  open,
  byDefault = false,
  showThinking = true,
  showTools = true,
  extra,
  exclude,
  onToggle,
  actions,
  aside,
  more,
}: {
  chatId: string;
  run: Run;
  updates: readonly StoryNote[];
  persons: readonly StoryNote[];
  open: (key?: string) => void;
  /** Work in chat Full: open until the person closes it. */
  byDefault?: boolean;
  /** Settings › Chat › Thinking switch. */
  showThinking?: boolean;
  /** Settings › Chat › Tool calls switch. */
  showTools?: boolean;
  extra?: string;
  exclude?: (step: Step) => boolean;
  /** The line opened or closed in place (the chat keeps its place). */
  onToggle?: () => void;
  /** The reply's hover actions, at the right end of the line's row. */
  actions?: React.ReactNode;
  /** Beside the line: the session's to-do chip on the newest turn. */
  aside?: React.ReactNode;
  /** Under the opened list: an older record's summary and tool names, which have no steps. */
  more?: React.ReactNode;
}) {
  const [shown, flip] = useLineOpen(chatId + ":" + run.id, byDefault);
  const story = useMemo(() => turnStory(run, updates, persons, exclude, { thinking: showThinking, tools: showTools }), [run, updates, persons, exclude, showThinking, showTools]);
  const own = story.steps;
  const ending = runEnding(run);
  const took = run.finished !== undefined ? run.finished - run.time : run.usage?.durationMs;
  const onlyThinking = own.length === 0 && !extra && story.lines.length > 0 && story.lines.every((line) => line.kind === "thought");
  const said = workLine({ took, steps: own.length, failed: own.filter((step) => step.status === "Failed").length, ending, onlyThinking, extra });
  const steps = useMemo(() => new Map(own.map((step) => [step.id, step])), [own]);
  const head = [said.lead, said.count].filter(Boolean).join(" · ");
  const toggle = () => {
    onToggle?.();
    flip();
  };
  return (
    <section className={"work-story" + (ending ? " ended" : "")} aria-label="Turn activity">
      <div className="msg-footer work-story-head">
        <div className="msg-footer-main">
          <button type="button" className="work-story-line" aria-expanded={shown} aria-label={said.spoken} onClick={toggle}>
            {ending && <TriangleAlert size={13} className="work-story-ended" aria-hidden="true" />}
            <span className="work-story-words">
              {head || (said.failed || extra ? "" : said.text)}
              {said.failed && <span className="work-story-failed">{(head ? " · " : "") + said.failed}</span>}
              {extra && (head || said.failed ? " · " : "") + extra}
            </span>
            {shown ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
          </button>
          {shown && (
            <button type="button" className="work-story-log" onClick={() => open()} aria-label="Log" aria-description="Opens every step in Activity">
              Log ↗
            </button>
          )}
          {aside}
        </div>
        {actions}
      </div>
      {shown && story.lines.length > 0 && (
        <ol className="work-story-list">
          {story.lines.map((line) => (line.kind === "stretch" || line.kind === "failed" ? <WorkRow key={line.key} line={line} steps={steps} open={open} /> : <NoteRow key={line.key} line={line} />))}
        </ol>
      )}
      {shown && more}
    </section>
  );
}
