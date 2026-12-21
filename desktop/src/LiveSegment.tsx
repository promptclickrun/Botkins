// Keep Ripple mounted across tool changes, interim text and disclosure toggles. No clock:
// the only periodic work here is Ripple's own visibility-gated motion.
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Globe, Images, MapPin } from "lucide-react";
import { classifyStep, isLookupStep, parseStepInput, stepHeadline, summarizeSteps } from "./activityModel";
import { activeThoughtHeadline, storySteps } from "./activityStory";
import { BrandIcon } from "./BrandIcon";
import { brandId, toolLine } from "./shared/chatActivity";
import { KindIcon } from "./ChatActivity";
import { foregroundStep } from "./shared/contextRail";
import type { Run, Step } from "./types";
import type { WorkInChat } from "./shared/workStory";
import { type StoryNote, turnStory, WorkHistory } from "./WorkStory";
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

const NO_UPDATES: readonly StoryNote[] = [];

export function LiveSegment({ work, thinking, latestUpdate, updates = NO_UPDATES, run, jobs, openJob, open, showThinking, showTools, writing, intent, children }: {
  work: WorkInChat;
  thinking?: string;
  latestUpdate?: number;
  updates?: readonly StoryNote[];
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
  const [choice, setChoice] = useState<{ key: string; open: boolean }>();
  const visible = !writing && work !== "off";
  const steps = useMemo(() => visible && run && showTools ? storySteps(run.steps, run) : [], [visible, run, showTools]);
  const active = foregroundStep(steps.filter(step => step.finished == null));
  const running = showTools ? runningJobs(jobs) : 0;
  const boundary = latestUpdate == null ? active?.started : Math.max(latestUpdate, active?.started ?? 0);
  const headline = visible && showThinking ? activeThoughtHeadline(run?.reasoning, thinking, boundary) : "";
  const expandable = visible && !!run && !!(steps.length || (showTools && jobs.length) || updates.length ||
    (showThinking && (thinking || run.reasoning?.some(item => item.text.trim()))));
  const key = work + ":" + run?.id;
  const expanded = expandable && (choice?.key === key ? choice.open : work === "full");
  const story = useMemo(() => {
    if (!expanded || !run) return null;
    const source = !run.reasoning?.length && thinking
      ? { ...run, reasoning: [{ id: "live", text: thinking, started: run.time }] } : run;
    return turnStory(source, updates, [], undefined, { thinking: showThinking, tools: showTools });
  }, [expanded, run, thinking, updates, showThinking, showTools]);
  const history = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    if (!story) follow.current = true;
    else if (history.current && follow.current) history.current.scrollTop = history.current.scrollHeight;
  }, [story]);
  const update = intent?.replace(/\s+/g, " ").trim().replace(/(…|\.\.\.)$/, "").trimEnd();
  const action = active && toolLine(active, actionWords(active));
  const Icon = action?.icon === "images" ? Images : action?.icon === "places" ? MapPin : action?.icon === "web" ? Globe : undefined;
  const label = !visible ? "" : headline || action?.label || update || (showThinking ? "Thinking" : expandable ? "Working" : "");
  return <div className={"live-work" + (expanded ? " expanded" : "")}>
    {story && run && <div className="live-work-history" ref={history} onScroll={({ currentTarget: el }) => {
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
    }}>
      <WorkHistory story={story} run={run} open={open} />
      {showTools && <WorkJobs jobs={jobs} open={openJob} />}
      <button type="button" className="work-story-log" onClick={() => open()}>Log ↗</button>
    </div>}
    {expandable ? <button type="button" className="work-story-line" aria-expanded={expanded} aria-live="polite" onClick={() => setChoice({ key, open: !expanded })}>
      {action?.marks.length ? (
        <span className="live-sources" title={action.marks.join(", ")}>
          {action.marks.map(mark => <BrandIcon key={mark} name={mark} id={brandId(mark)} size={17} />)}
        </span>
      ) : Icon ? <Icon size={15} aria-hidden="true" /> : active && <KindIcon kind={classifyStep(active) ?? "tool"} size={14} />}
      <span className="work-story-words" title={label}>{label}</span>
      {!expanded && running > 0 && <span className="work-story-time">· {running} in background</span>}
    </button> : label && <span className="live-work-label work-story-words" role="status" title={label}>{label}</span>}
    {children}
  </div>;
}
