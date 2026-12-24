// Keep Ripple mounted across tool changes, interim text and disclosure toggles. The bubble is the
// turn's one live indicator and its control: it shows the marks of the calls under way beside its
// dots, and opens the log above it. A screen reader hears the call's words in its name. No clock: the
// only periodic work here is Ripple's own visibility-gated motion.
import { type ReactNode, useId, useLayoutEffect, useMemo, useRef } from "react";
import { Globe, Images, MapPin } from "lucide-react";
import { classifyStep, isLookupStep, parseStepInput, type StepKind, stepHeadline, summarizeSteps } from "./activityModel";
import { isBackground, storySteps } from "./activityStory";
import { APP_ICONS } from "./appIcons.generated";
import { BotAvatar } from "./Avatar";
import { BrandIcon } from "./BrandIcon";
import { brandId, toolLine } from "./shared/chatActivity";
import { KindIcon } from "./ChatActivity";
import { isComposioCall } from "./shared/composioMark";
import { activeCalls, groupMarks, type LiveMark, liveMarks, markWords } from "./shared/liveMark";
import { AppLogo } from "./AppLogo";
import { useComposioKits } from "./composioKits";
import type { Bot, Run, Step } from "./types";
import type { WorkInChat } from "./shared/workStory";
import { type StoryNote, turnStory, useLineOpen, WorkCall, WorkHistory } from "./WorkStory";
import { runningJobs, WorkJobs, type WorkJob } from "./WorkJobs";
import { RippleMarks } from "./Ripple";
import "./live-tool.css";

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

/** An icon this app has for a site or service. */
const iconOf = (name: string) => {
  const id = brandId(name);
  return Object.hasOwn(APP_ICONS, id) ? id : undefined;
};

function MarkIcon({ mark, bots }: { mark: LiveMark; bots: readonly Bot[] }) {
  if (mark.kind === "bot") return <BotAvatar bot={bots.find(bot => bot.id === mark.botId)} size={20} />;
  if (mark.kind === "app" && mark.logo !== undefined) return <AppLogo app={{ name: mark.name, logo: mark.logo }} size={20} />;
  if (mark.kind === "app") return <BrandIcon id={mark.id} name={mark.name} size={20} />;
  const Icon = mark.tool === "images" ? Images : mark.tool === "places" ? MapPin : mark.tool === "web" ? Globe : undefined;
  return Icon ? <Icon size={18} /> : <KindIcon kind={mark.tool as StepKind} size={18} />;
}

const NO_NOTES: readonly StoryNote[] = [];

export function LiveSegment({ lineKey, work, thinking, run, bots, jobs, openJob, open, showThinking, showTools, intent, children }: {
  /** The finished turn's line has the same key (WorkStory: its chat and run), so a log opened by hand stays open. */
  lineKey: string;
  work: WorkInChat;
  thinking?: string;
  intent?: string;
  run?: Run;
  bots: readonly Bot[];
  jobs: readonly WorkJob[];
  openJob: (job: WorkJob) => void;
  open: (key?: string) => void;
  showThinking: boolean;
  showTools: boolean;
  /** Ripple. */
  children: ReactNode;
}) {
  const [chosen, flip] = useLineOpen(lineKey, work === "full");
  const historyId = useId();
  const visible = work !== "off";
  const steps = useMemo(() => visible && run && showTools ? storySteps(run.steps, run) : [], [visible, run, showTools]);
  // An ask to another bot counts here, though the log leaves it to its divider.
  const active = useMemo(() => visible && run && showTools
    ? activeCalls(run.steps).filter(step => !isBackground(step) && (classifyStep(step) || isLookupStep(step)))
    : [], [visible, run, showTools]);
  const running = showTools ? runningJobs(jobs) : 0;
  const expandable = visible && !!run && (steps.length > 0 || active.length > 0 || (showTools && jobs.length > 0) ||
    (showThinking && (!!thinking?.trim() || !!run.reasoning?.some(thought => thought.text.trim()))));
  const expanded = expandable && chosen;
  const history = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const story = useMemo(() => {
    if (!expanded || !run) return null;
    const source = !run.reasoning?.length && thinking?.trim() ? { ...run, reasoning: [{ id: "live", text: thinking, started: run.time }] } : run;
    // The bot's updates are in the chat as replies: the log doesn't repeat them.
    return turnStory(source, NO_NOTES, NO_NOTES, step => active.includes(step), { thinking: showThinking, tools: showTools });
  }, [expanded, run, thinking, active, showThinking, showTools]);
  useLayoutEffect(() => {
    if (expanded && follow.current && history.current) history.current.scrollTop = history.current.scrollHeight;
  }, [expanded, story, jobs]);

  const lines = active.map(step => ({ step, line: toolLine(step, actionWords(step)) }));
  const kits = useComposioKits(active.some(isComposioCall));
  const each = lines.map(({ step, line }) => liveMarks(step, { run, bots, line, iconOf, tool: classifyStep(step) ?? "search-files", kits }));
  const marks = each.flat();
  const { shown, more } = groupMarks(marks);
  const now = each.at(-1);
  const said = intent?.replace(/\s+/g, " ").trim().replace(/(…|\.\.\.)$/, "");
  const words = !visible ? "Working" : now ? markWords(now) ?? lines.at(-1)!.line.label : said || "Working";
  const name = [words, active.length > 1 && active.length + " calls under way", running > 0 && running + " in background"].filter(Boolean).join(", ");
  return <div className={"live-work" + (expanded ? " expanded" : "")}>
    {story && run && <div className="live-work-history" id={historyId} ref={history} onScroll={({ currentTarget: el }) => {
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
    }}>
      <WorkHistory story={story} run={run} open={open} />
      {(active.length > 0 || said) && <div className="live-work-now">
        {active.length ? active.map(step => <WorkCall key={step.id} step={step} run={run} open={open} />) : <p>{said}</p>}
      </div>}
      {showTools && <WorkJobs jobs={jobs} open={openJob} />}
      <button type="button" className="work-story-log" onClick={() => open()}>Log ↗</button>
    </div>}
    <div className="live-bubble">
      <RippleMarks value={{ key: shown.map(mark => mark.key).join(" ") + "+" + more, icons: shown.map(mark => ({ key: mark.key, icon: <MarkIcon mark={mark} bots={bots} /> })), more }}>{children}</RippleMarks>
      {expandable
        ? <button type="button" aria-label={name} aria-expanded={expanded} aria-controls={expanded ? historyId : undefined}
          title={expanded ? "Hide activity" : "Show activity"} onClick={flip} />
        : <span className="visually-hidden">{name}</span>}
    </div>
  </div>;
}

/** The bubble's place while the computer that runs the turn can't be reached. */
export const Reconnecting = () => <p className="live-reconnecting" role="status">Reconnecting…</p>;
