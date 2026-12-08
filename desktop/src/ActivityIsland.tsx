// The activity island: how a one-bot turn shows its work in the chat (every chat but a group).
// It has two looks, and a click switches between them for this turn only:
//   - the chip (collapsed): a spinner and the label of what the bot does now, rolling to the next
//     label as the run moves on; "<Bot> needs you" in amber while it waits on the person; and
//     "Worked 42s · 9 steps" behind a drawn check once the turn ends.
//   - the card (expanded): the bot, its cost and status, the Now row, a progress bar of one segment
//     per step sized by its duration, the newest three finished steps (each opens a floating
//     inspector), and a footer with Cancel, Decline and Allow, or Go to request, and Log.
// It starts as the card when Steps or Thinking is Open, else as the chip. With Steps on "Failed
// only" it opens itself when a step fails. A finished turn's island is `IslandReceipt`.
//
// How it stays cheap: the spinner turns in 8 steps per 0.8 s by transform, the label's sweep is
// Shimmer.tsx (transform only, about 14 fps), and both run only while on screen (visibleAnimation.ts).
// Labels roll by transform and opacity. Only the clock re-renders once a second, and only while
// the bot works. The inspector's step detail mounts only while it is open.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Brain, ChevronsDownUp, Hand, Square, X } from "lucide-react";
import { StepDetailBody, stepIcon, useNow } from "./ChatActivity";
import { Shimmer } from "./Shimmer";
import { classifyStep, isStepCoveredByRail, stepHeadline } from "./activityModel";
import { answersInline } from "./shared/needsYou";
import { observeVisibleAnimation } from "./visibleAnimation";
import {
  type IslandLine,
  clock,
  duration,
  islandLabel,
  islandLines,
  islandStatus,
  progressSegments,
  receiptLabel,
  recentSteps,
  startedOffset,
  stepMs,
  stepShare,
} from "./island";
import type { AgentRequest, Run, Step } from "./types";
import "./island.css";

/** The chat shows a step: a tool's quiet bookkeeping (report_intent, think) stays out, unless it
 * failed. A helper's own steps and a background command are the crew card's (ActivityInspector.tsx). */
const shownFor = (run: Run) => (step: Step) => !step.agentId && !step.background && !!classifyStep(step) && !isStepCoveredByRail(step, run);

/** What a turn's island remembers while it lives and once it ended: the person's chip or card
 * choice for this turn (never saved to settings), and its last live label, so the receipt that
 * replaces it can roll from that label to "Worked …" and draw its check. */
const turns = new Map<string, { expanded?: boolean; label?: string; live?: boolean }>();
function turnMemory(runId: string) {
  let memory = turns.get(runId);
  if (!memory) {
    memory = {};
    turns.set(runId, memory);
    if (turns.size > 64) turns.delete(turns.keys().next().value as string);
  }
  return memory;
}

/** "$0.042", from the run's own usage. Nothing when it has none. */
function costText(run: Run) {
  const cost = run.usage?.cost ?? run.usage?.apiCost;
  if (cost === undefined || !(cost > 0)) return "";
  return "$" + cost.toFixed(cost < 1 ? 3 : 2);
}

/** The thin spinner: 8 rays at stepped opacities, turned in 8 steps (island.css). */
function Spinner() {
  return (
    <svg className="island-rays" viewBox="0 0 16 16" aria-hidden="true">
      {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
        <line key={i} x1="8" y1="1.75" x2="8" y2="4.75" transform={`rotate(${i * 45} 8 8)`} opacity={1 - i * 0.1142857} />
      ))}
    </svg>
  );
}

/** A label that rolls: the old one moves up and fades, the new one rises from below. With
 * `measure`, the box glides to the new label's width. A finished chip at mount does no measuring. */
function RollingLabel({ text, shimmer, measure }: { text: string; shimmer: boolean; measure: boolean }) {
  const [items, setItems] = useState([{ id: 0, text, out: false, in: false }]);
  const next = useRef(1);
  const box = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState<number>();
  useLayoutEffect(() => {
    setItems((current) => {
      const shown = current.find((item) => !item.out);
      if (shown?.text === text) return current;
      return [...current.filter((item) => !item.out).map((item) => ({ ...item, out: true })), { id: next.current++, text, out: false, in: true }];
    });
  }, [text]);
  useLayoutEffect(() => {
    if (!measure) return;
    const el = box.current?.querySelector<HTMLElement>(".island-lbl:not(.out)");
    if (el) setWidth(el.offsetWidth + 1);
  }, [items, measure]);
  if (!measure) return <span className="island-chip-txt still"><span className="island-lbl">{text}</span></span>;
  return (
    <span ref={box} className="island-chip-txt" style={width === undefined ? undefined : { width }}>
      {items.map((item) => (
        <span
          key={item.id}
          className={"island-lbl" + (item.out ? " out" : item.in ? " in" : "")}
          aria-hidden={item.out || undefined}
          onAnimationEnd={item.out ? () => setItems((current) => current.filter((other) => other.id !== item.id)) : undefined}
        >
          {shimmer && !item.out ? <Shimmer on>{item.text}</Shimmer> : item.text}
        </span>
      ))}
    </span>
  );
}

/** "0:23" from the run's own start, ticking once a second while the bot works (`useNow` only re-renders this). */
function Clock({ since, ticking }: { since: number; ticking: boolean }) {
  const now = useNow(ticking);
  return <>{clock(now - since)}</>;
}

type ChipState = "run" | "wait" | "done" | "failed";

function Chip({ state, label, since, measure, onClick }: { state: ChipState; label: string; since: number; measure: boolean; onClick: () => void }) {
  const running = state === "run";
  return (
    <button type="button" className="island-chip" data-state={state} aria-expanded={false} aria-label={label + ". Show the steps"} onClick={onClick}>
      <span className="island-chip-ic" ref={running ? observeVisibleAnimation : undefined} aria-hidden="true">
        <Spinner />
        <svg className="island-check" viewBox="0 0 16 16">
          {state === "failed" ? <path d="M5 5l6 6M11 5l-6 6" pathLength={1} /> : <path d="M3.5 8.4 6.6 11.3 12.5 4.9" pathLength={1} />}
        </svg>
        <span className="island-dot" />
      </span>
      <RollingLabel text={label} shimmer={running} measure={measure} />
      {(running || state === "wait") && (
        <span className="island-chip-meta">
          <Clock since={since} ticking={running} />
        </span>
      )}
    </button>
  );
}

/** A finished step in the card's list. */
function StepRow({ step, fresh, selected, onSelect }: { step: Step; fresh: boolean; selected: boolean; onSelect: (el: HTMLElement) => void }) {
  const Icon = stepIcon(step);
  const failed = step.status === "Failed";
  return (
    <li className={fresh ? "new" : undefined}>
      <button type="button" className={"island-step" + (selected ? " sel" : "") + (failed ? " failed" : "")} aria-expanded={selected} onClick={(e) => onSelect(e.currentTarget)}>
        <span className="island-si" aria-hidden="true"><Icon size={14} /></span>
        <span className="island-step-text">{stepHeadline(step)}</span>
        {failed && <X size={12} className="island-failed" aria-label="Failed" />}
        <span className="island-step-secs">{duration(stepMs(step, step.finished ?? step.started))}</span>
      </button>
    </li>
  );
}

/** The floating inspector for one step, over the list under its row. */
function Inspector({ step, top, turnStart, turnMs, now, chatId, runId, close }: { step: Step; top: number; turnStart: number; turnMs: number; now: number; chatId?: string; runId?: string; close: () => void }) {
  const Icon = stepIcon(step);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [close]);
  return (
    <div ref={box} className="island-insp" style={{ top }} role="dialog" aria-label={stepHeadline(step)}>
      <div className="island-insp-h">
        <span className="island-face small" aria-hidden="true"><Icon size={14} /></span>
        <span className="island-insp-t">
          <b>{stepHeadline(step)}</b>
          <small>{step.source || step.name}</small>
        </span>
        <button type="button" className="island-close" aria-label="Close" onClick={close}><X size={14} /></button>
      </div>
      <div className="island-grid">
        <div><small>Started</small>{startedOffset(step, turnStart)}</div>
        <div><small>Took</small>{duration(stepMs(step, now))}</div>
        <div><small>Share</small>{stepShare(step, turnMs, now)}%</div>
        <div><small>State</small>{step.status === "Done" ? "Done" : step.status}</div>
      </div>
      <div className="island-insp-body">
        <StepDetailBody step={step} chatId={chatId} runId={runId} />
      </div>
    </div>
  );
}

type CardProps = {
  run: Run;
  who: string;
  subtitle?: string;
  avatar: ReactNode;
  live: boolean;
  waiting: boolean;
  request?: AgentRequest;
  failed: boolean;
  label: string;
  lines: IslandLine[];
  steps: Step[];
  summary: string;
  collapse: () => void;
  onOpen?: (key?: string) => void;
  onStop?: () => void;
};

function Card({ run, who, subtitle, avatar, live, waiting, request, failed, label, lines, steps, summary, collapse, onOpen, onStop }: CardProps) {
  const now = useNow(live && !waiting);
  const end = run.finished ?? (live ? now : run.time + (run.usage?.durationMs ?? 0));
  const turnMs = Math.max(0, end - run.time);
  const status = islandStatus({ live, waiting, failed, ending: run.ending });
  const running = [...steps].reverse().find((step) => step.status === "Running");
  const last = lines.at(-1);
  const recent = useMemo(() => recentSteps(steps), [steps]);
  const done = steps.filter((step) => step.status !== "Running").length;
  const segments = progressSegments(steps, { now: end, waiting, finished: !live });
  const [selected, setSelected] = useState<{ id: string; top: number }>();
  const seen = useRef(new Set(recent.map((step) => step.id)));
  useEffect(() => {
    for (const step of recent) seen.current.add(step.id);
  }, [recent]);
  const shownStep = selected && steps.find((step) => step.id === selected.id);
  const cost = costText(run);
  const [answering, setAnswering] = useState(false);
  const inline = !!request && answersInline(request);
  const respond = async (action: "approve" | "deny") => {
    if (!request || answering) return;
    setAnswering(true);
    try {
      await window.botkins.respond(request.id, { action });
    } finally {
      setAnswering(false);
    }
  };
  const goToRequest = () => {
    const panel = document.querySelector<HTMLElement>(".request-panel");
    panel?.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    panel?.querySelector<HTMLElement>("button, input, textarea")?.focus({ preventScroll: true });
  };
  const NowIcon = waiting ? Hand : running ? stepIcon(running) : last?.kind === "thought" ? Brain : null;
  return (
    <section className="island-card" data-s={status.key} aria-label="Turn activity">
      <div className="island-hd">
        <span className="island-face" aria-hidden="true">{avatar}</span>
        <span className="island-who">
          <span className="island-name">{who}</span>
          {subtitle && <span className="island-sub">{subtitle}</span>}
        </span>
        {cost && <span className="island-cost" title="Cost so far">{cost}</span>}
        <span className="island-badge" data-s={status.key}><i />{status.label}</span>
        <button type="button" className="island-fold" aria-label="Collapse" aria-expanded onClick={collapse}><ChevronsDownUp size={13} /></button>
      </div>
      {live ? (
        <div className="island-now" data-s={waiting ? "wait" : undefined}>
          {NowIcon && <span className="island-si" aria-hidden="true"><NowIcon size={14} /></span>}
          <span className="island-now-t" role="status">
            {waiting ? (
              <>
                <b>{request?.title || "Waiting for you"}</b>
                {request?.preview && <span className="island-code">{request.preview}</span>}
              </>
            ) : (
              <Shimmer on>{label}</Shimmer>
            )}
          </span>
          <span className="island-clock"><Clock since={run.time} ticking={!waiting} /></span>
        </div>
      ) : (
        <div className="island-now">
          <span className="island-now-t fin">
            <b>{status.key === "done" ? "Finished in " + duration(turnMs) : status.label + " after " + duration(turnMs)}</b>
            {summary && <span>{summary}</span>}
          </span>
        </div>
      )}
      <div className={"island-prog" + (live ? "" : " fin")} aria-hidden="true">
        {segments.map((segment) => <span key={segment.key} className={segment.tone} style={{ flexGrow: segment.grow }} />)}
      </div>
      {recent.length > 0 && (
        <ul className="island-steps" aria-label="Newest steps">
          {recent.map((step) => (
            <StepRow
              key={step.id}
              step={step}
              fresh={!seen.current.has(step.id)}
              selected={selected?.id === step.id}
              onSelect={(el) => setSelected(selected?.id === step.id ? undefined : { id: step.id, top: el.offsetTop + el.offsetHeight + 4 })}
            />
          ))}
        </ul>
      )}
      <div className="island-ft">
        {live && waiting && request && inline && (
          <>
            <button type="button" className="island-gb" disabled={answering} onClick={() => void respond("deny")}>Decline</button>
            <button type="button" className="island-gb allow" disabled={answering} onClick={() => void respond("approve")}>Allow</button>
          </>
        )}
        {live && waiting && !inline && <button type="button" className="island-gb" onClick={goToRequest}>Go to request</button>}
        {live && !waiting && onStop && (
          <button type="button" className="island-gb" onClick={onStop}><Square size={11} aria-hidden="true" />Cancel</button>
        )}
        <span className="island-sp" />
        <span className="island-cnt">{done}/{steps.length}</span>
        {onOpen && (
          <button type="button" className="island-gb" onClick={() => onOpen()}>Log<ArrowUpRight size={12} aria-hidden="true" /></button>
        )}
      </div>
      {shownStep && selected && (
        <Inspector step={shownStep} top={selected.top} turnStart={run.time} turnMs={turnMs} now={end} chatId={run.chatId} runId={run.id} close={() => setSelected(undefined)} />
      )}
    </section>
  );
}

export type IslandProps = {
  run: Run;
  /** The bot's name, for "Pip is working". */
  who: string;
  /** Under the name in the card: the bot's role. */
  subtitle?: string;
  /** The bot's still face. */
  avatar: ReactNode;
  /** A step waits for the person (an approval or a question in the chat). */
  waiting: boolean;
  /** What it waits for: the turn's own pending request. Decline and Allow answer an ordinary approval right here. */
  request?: AgentRequest;
  /** Starts as the card: Steps or Thinking is Open. */
  expanded: boolean;
  /** Steps is "Failed only": the chip opens itself when a step fails. */
  failedOnly?: boolean;
  /** Thinking is not Hidden: the label may be a thought's heading. */
  thoughts: boolean;
  onToggle?: () => void;
  /** Opens the side pane's Activity on this turn, at a line's key ("step-…", "thought-…", "update-…"). */
  onOpen?: (key?: string) => void;
  /** Stops the turn, as the composer's Stop does. Without it the card has no Cancel. */
  onStop?: () => void;
  /** Reports whether the live island is visible inside the chat scroller. */
  onVisibility?: (visible: boolean) => void;
};

/** The person's chip or card choice for this turn, kept in `turns` so the receipt keeps it. */
function useExpanded(runId: string, initial: boolean, onToggle?: () => void) {
  const memory = turnMemory(runId);
  const [expanded, setExpanded] = useState(memory.expanded ?? initial);
  const set = (value: boolean) => {
    memory.expanded = value;
    onToggle?.();
    setExpanded(value);
  };
  return [expanded, set] as const;
}

/** Opening the card brings all of it into view, above the message box (`scroll-margin` in island.css). */
function reveal(el: HTMLElement | null) {
  requestAnimationFrame(() => el?.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }));
}

/** The live island under a running turn. */
export const ActivityIsland = memo(function ActivityIsland({ run, who, subtitle, avatar, waiting, request, expanded: initial, failedOnly, thoughts, onToggle, onOpen, onStop, onVisibility }: IslandProps) {
  const [expanded, setExpanded] = useExpanded(run.id, initial, onToggle);
  const all = useMemo(() => islandLines(run, { thoughts, keep: shownFor(run) }), [run.steps, run.reasoning, thoughts]);
  const steps = useMemo(() => all.flatMap((line) => (line.kind === "step" ? [line.step] : [])), [all]);
  const label = islandLabel({ who, waiting, lines: all, headline: stepHeadline });
  const memory = turnMemory(run.id);
  memory.live = true;
  if (!waiting) memory.label = label;
  // Steps on "Failed only": a failed step opens the card, unless the person chose the chip since.
  const failures = steps.filter((step) => step.status === "Failed").length;
  useEffect(() => {
    if (failedOnly && failures > 0 && memory.expanded === undefined) setExpanded(true);
  }, [failedOnly, failures]);
  const slot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!onVisibility) return;
    const el = slot.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      onVisibility(true);
      return () => onVisibility(false);
    }
    const observer = new IntersectionObserver((entries) => onVisibility(entries.some((entry) => entry.isIntersecting)), { root: el.closest(".messages"), threshold: 0.1 });
    observer.observe(el);
    return () => {
      observer.disconnect();
      onVisibility(false);
    };
  }, [onVisibility]);
  return (
    <div ref={slot} className="island-slot">
      {expanded ? (
        <Card
          run={run}
          who={who}
          subtitle={subtitle}
          avatar={avatar}
          live
          waiting={waiting}
          request={request}
          failed={false}
          label={label}
          lines={all}
          steps={steps}
          summary=""
          collapse={() => setExpanded(false)}
          onOpen={onOpen}
          onStop={onStop}
        />
      ) : (
        <Chip
          state={waiting ? "wait" : "run"}
          label={label}
          since={run.time}
          measure
          onClick={() => {
            setExpanded(true);
            reveal(slot.current);
          }}
        />
      )}
    </div>
  );
});

type ReceiptProps = {
  run: Run;
  who: string;
  subtitle?: string;
  avatar: ReactNode;
  thoughts: boolean;
  /** Starts as the finished card: Steps or Thinking is Open. */
  expanded: boolean;
  /** Optional finished helper/command/dispatch summary appended to the receipt line. */
  extra?: string;
  /** True when a folded dispatch failed even if all other steps succeeded. */
  failed?: boolean;
  /** Render compactly inside the reply footer alongside hover actions. */
  inline?: boolean;
  onToggle?: () => void;
  onOpen?: (key?: string) => void;
};

/** A finished turn's island under its answer: the done chip ("Worked 42s · 9 steps") or the finished card. */
export const IslandReceipt = memo(function IslandReceipt({ run, who, subtitle, avatar, thoughts, expanded: initial, extra, failed = false, inline = false, onToggle, onOpen }: ReceiptProps) {
  const [expanded, setExpanded] = useExpanded(run.id, initial, onToggle);
  const all = useMemo(() => islandLines(run, { thoughts, keep: shownFor(run) }), [run.steps, run.reasoning, thoughts]);
  const steps = useMemo(() => all.flatMap((line) => (line.kind === "step" ? [line.step] : [])), [all]);
  // A turn that just ended here rolls from its last live label to the receipt and draws its check.
  // One from history is already done when it mounts, and does no measuring.
  const memory = turnMemory(run.id);
  const [fresh] = useState(() => !!memory.live);
  const [settled, setSettled] = useState(!fresh);
  useEffect(() => {
    if (!fresh) return;
    memory.live = false;
    const frame = requestAnimationFrame(() => setSettled(true));
    return () => cancelAnimationFrame(frame);
  }, [fresh]);
  const slot = useRef<HTMLDivElement>(null);
  if (!all.length && !extra) return null;
  const elapsed = run.finished === undefined ? run.usage?.durationMs : run.finished - run.time;
  const label = [receiptLabel(elapsed, steps.length), extra].filter(Boolean).join(" · ");
  const summary = [steps.length ? steps.length + (steps.length === 1 ? " step" : " steps") : "", extra].filter(Boolean).join(" · ");
  const hasFailure = failed || run.ending === "failed";
  return (
    <div ref={slot} className={"island-slot done" + (inline ? " inline" : "")}>
      {expanded ? (
        <Card
          run={run}
          who={who}
          subtitle={subtitle}
          avatar={avatar}
          live={false}
          waiting={false}
          failed={hasFailure}
          label={label}
          lines={all}
          steps={steps}
          summary={summary}
          collapse={() => setExpanded(false)}
          onOpen={onOpen}
        />
      ) : (
        <Chip
          state={settled ? (hasFailure ? "failed" : "done") : "run"}
          label={settled ? label : memory.label || label}
          since={run.time}
          measure={fresh}
          onClick={() => {
            setExpanded(true);
            reveal(slot.current);
          }}
        />
      )}
    </div>
  );
  // The chat draws a fresh face and toggle on each update: a finished turn draws again only when its own facts change.
}, (a, b) => a.run === b.run && a.who === b.who && a.subtitle === b.subtitle && a.thoughts === b.thoughts && a.expanded === b.expanded && a.extra === b.extra && a.failed === b.failed && a.inline === b.inline && a.onOpen === b.onOpen);
