// Keep Ripple mounted across tool changes, interim text and disclosure toggles. No clock:
// the only periodic work here is Ripple's own visibility-gated motion.
import { useMemo, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Globe, Images, MapPin } from "lucide-react";
import { classifyStep, isLookupStep, parseStepInput, stepHeadline, summarizeSteps } from "./activityModel";
import { storySteps } from "./activityStory";
import { BrandIcon } from "./BrandIcon";
import { brandId, toolLine } from "./shared/chatActivity";
import { KindIcon } from "./ChatActivity";
import { foregroundStep } from "./shared/contextRail";
import type { Run, Step } from "./types";
import { turnStory, WorkHistory } from "./WorkStory";
import { runningJobs, WorkJobs, type WorkJob } from "./WorkJobs";

function actionWords(step: Step) {
  const kind = classifyStep(step);
  if (isLookupStep(step)) return "Looking up a tool";
  if (kind === "command") return parseStepInput(step).description || "Running a command";
  if (!step.label || step.label === step.name) {
    if (kind === "tool") return "Using a tool";
    if (!["read", "write", "edit", "web-page", "web", "search-files"].includes(kind ?? "")) return summarizeSteps([step], { running: true }) || "Working";
  }
  return stepHeadline(step) || summarizeSteps([step], { running: true }) || "Working";
}

export function LiveSegment({ run, jobs, openJob, open, showThinking, showTools, writing, intent, children }: {
  intent?: string;
  run?: Run;
  jobs: readonly WorkJob[];
  openJob: (job: WorkJob) => void;
  open: (key?: string) => void;
  showThinking: boolean;
  showTools: boolean;
  writing: boolean;
  children: ReactNode;
}) {
  const [expandedRun, setExpandedRun] = useState<string>();
  const steps = useMemo(() => run && showTools ? storySteps(run.steps, run) : [], [run, showTools]);
  const active = foregroundStep(steps.filter(step => step.finished == null));
  const running = showTools ? runningJobs(jobs) : 0;
  const expandable = !writing && !!run && showTools && !!(steps.length || jobs.length);
  const expanded = expandable && expandedRun === run?.id;
  // Updates and the current thought are already in the transcript. The current step
  // stays on the toggle, below the grouped history and above Ripple when expanded.
  const story = useMemo(() => expanded && run ? turnStory(run, [], [], step => step.id === active?.id, { thinking: false }) : null, [expanded, run, active?.id]);
  const update = intent?.replace(/\s+/g, " ").trim().replace(/(…|\.\.\.)$/, "").trimEnd();
  const action = active && toolLine(active, actionWords(active));
  const Icon = action?.icon === "images" ? Images : action?.icon === "places" ? MapPin : action?.icon === "web" ? Globe : undefined;
  const label = writing ? "" : action ? action.label : update || (showThinking ? "Thinking" : expandable ? "Working" : "");
  return <div className={"live-work" + (expanded ? " expanded" : "")}>
    {story && run && <div className="live-work-history">
      <WorkHistory story={story} run={run} open={open} />
      <WorkJobs jobs={jobs} open={openJob} />
      <button type="button" className="work-story-log" onClick={() => open()}>Log ↗</button>
    </div>}
    {expandable ? <button type="button" className="work-story-line" aria-expanded={expanded} onClick={() => setExpandedRun(expanded ? undefined : run?.id)}>
      {action?.marks.length ? (
        <span className="live-sources" title={action.marks.join(", ")}>
          {action.marks.map(mark => <BrandIcon key={mark} name={mark} id={brandId(mark)} size={17} />)}
        </span>
      ) : Icon ? <Icon size={15} aria-hidden="true" /> : active && <KindIcon kind={classifyStep(active) ?? "tool"} size={14} />}
      <span className="work-story-words">{label}</span>
      {running > 0 && <span className="work-story-time">{running} in background</span>}
      {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
    </button> : label && <span className="live-work-label work-story-words" role="status" title={label}>{label}</span>}
    {children}
  </div>;
}
