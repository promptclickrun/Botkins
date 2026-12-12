// The rail over the message box: one glass capsule with a segment for each thing attached to the
// chat now (its side pane, its agents; more as features register them), a hairline between
// segments, and nothing at all when there is none. Adapted from T3 Code's floating working control
// (apps/mobile/src/features/threads/floating-working-control.tsx, MIT; see THIRD-PARTY-NOTICES.txt).
// Which segments show and their words are plain logic in src/shared/contextRail.ts (shared with
// the phone). WorkerLedger (ChildWork.tsx) draws the rail where the Workers notch was.
//
// Adding a segment from another file, without editing the rail:
//
//   registerRailSegment("pulls", (chat) => chat && hasPulls(chat.chat)
//     ? { key: "pulls", order: 30, icon: "pulls", Icon: GitPullRequest, text: "2", spoken: "Pull requests, 2", hint: "Opens the chat's pull requests", onPress: () => chat.openPane() }
//     : null);
//
// Register at module load (an import with side effects): a rail reads the list once when it
// mounts, so its hooks run in the same order on every render.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppWindow, Brain, Monitor, Users, type LucideIcon } from "lucide-react";
import { paneRailSegment, railFit, railSegments, type RailSegmentWords } from "./shared/contextRail";
import { Shimmer } from "./Shimmer";
import { observeVisibleAnimation } from "./visibleAnimation";
import type { Chat, State } from "./types";

/** A segment as the rail draws it: its words, its icon, and what a tap does. */
export type RailSegment = RailSegmentWords & { onPress: () => void; Icon?: LucideIcon };

/** What a segment may read of the chat the rail sits in. Undefined until the chat's view has published it. */
export type RailChat = {
  chatId: string;
  chat: Chat;
  state: State;
  /** The side pane shows now (beside the chat, or as a drawer). */
  paneShown: boolean;
  /** Opens the side pane, on one tab when given. */
  openPane: (panelId?: string) => void;
};

/** A segment's hook: called on every render of the rail, in the same order. */
export type RailSegmentHook = (chat: RailChat | undefined) => RailSegment | null;

const registry: { key: string; use: RailSegmentHook }[] = [];

/** Adds a segment to every rail mounted from now on. A key registers once. */
export function registerRailSegment(key: string, use: RailSegmentHook) {
  if (!registry.some((entry) => entry.key === key)) registry.push({ key, use });
}

/* ------------------------------------------------------------------ what the chat's view publishes */

type Published = Omit<RailChat, "paneShown">;
const published = new Map<string, Published>();
const panesShown = new Map<string, number>();
const listeners = new Set<() => void>();
let lastChat: string | undefined;
const emit = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/**
 * The chat's view publishes its chat, the window's state and how to open the side pane, so the
 * rail and its segments can read them without new props (SidePane.tsx's usePaneAsk calls this).
 */
export function usePublishRailChat(state: State, chat: Chat, openPane: (panelId?: string) => void) {
  const opener = useRef(openPane);
  opener.current = openPane;
  useLayoutEffect(() => {
    const old = published.get(chat.id);
    if (old?.chat === chat && old.state === state) return;
    published.set(chat.id, { chatId: chat.id, chat, state, openPane: (panelId) => opener.current(panelId) });
    lastChat = chat.id;
    emit();
  });
  useEffect(
    () => () => {
      published.delete(chat.id);
      if (lastChat === chat.id) lastChat = undefined;
      emit();
    },
    [chat.id],
  );
}

/** The side pane says while it is mounted that it shows (SidePane.tsx). */
export function useMarkPaneShown(chatId: string) {
  useEffect(() => {
    panesShown.set(chatId, (panesShown.get(chatId) ?? 0) + 1);
    emit();
    return () => {
      const left = (panesShown.get(chatId) ?? 1) - 1;
      if (left > 0) panesShown.set(chatId, left);
      else panesShown.delete(chatId);
      emit();
    };
  }, [chatId]);
}

/** The chat a rail sits in, as published; the last chat published when `chatId` is not known. */
export function useRailChat(chatId: string | undefined): RailChat | undefined {
  const readId = () => chatId ?? lastChat;
  const id = useSyncExternalStore(subscribe, readId, readId);
  const readFacts = () => (id ? published.get(id) : undefined);
  const facts = useSyncExternalStore(subscribe, readFacts, readFacts);
  const readShown = () => (id ? panesShown.has(id) : false);
  const shown = useSyncExternalStore(subscribe, readShown, readShown);
  if (!facts) return undefined;
  return { ...facts, paneShown: shown };
}

/* ------------------------------------------------------------------ the side pane's segment */

const PANE_ICONS: Record<string, LucideIcon> = { screen: Monitor, panel: AppWindow };

function usePaneSegment(chat: RailChat | undefined): RailSegment | null {
  const words = paneRailSegment(chat?.chat.pane?.panels, !!chat?.paneShown);
  if (!chat || !words) return null;
  const newest = chat.chat.pane?.panels.at(-1);
  return { ...words, Icon: PANE_ICONS[words.icon] ?? AppWindow, onPress: () => chat.openPane(newest?.id) };
}

/* ------------------------------------------------------------------ drawing */

/** Icons for the rail's own words; a segment may bring its own `Icon`. */
const ICONS: Record<string, LucideIcon> = { agents: Users, ...PANE_ICONS };
const LEAVE_MS = 120;

/** A segment that left stays a moment, fading, so the capsule's width follows it out. */
function useLeaving(segments: RailSegment[]): (RailSegment & { leaving?: boolean })[] {
  const [gone, setGone] = useState<Map<string, RailSegment>>(() => new Map());
  const last = useRef<RailSegment[]>(segments);
  const keys = segments.map((s) => s.key).join("|");
  useEffect(() => {
    const now = new Set(segments.map((s) => s.key));
    const left = last.current.filter((s) => !now.has(s.key));
    last.current = segments;
    if (!left.length || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    setGone((old) => new Map([...old, ...left.map((s) => [s.key, s] as const)]));
    const timer = setTimeout(() => setGone((old) => {
      const next = new Map(old);
      for (const s of left) next.delete(s.key);
      return next;
    }), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [keys]);
  if (!gone.size) return segments;
  const out: (RailSegment & { leaving?: boolean })[] = [...segments];
  for (const s of gone.values()) if (!segments.some((k) => k.key === s.key)) out.push({ ...s, leaving: true });
  return railSegments(out);
}

/** The busy icon pulses only while it is on screen and motion is welcome (visibleAnimation.ts). */
const pulseRef = (element: HTMLSpanElement | null) => observeVisibleAnimation(element);

function Segment({ segment }: { segment: RailSegment & { leaving?: boolean } }) {
  const Icon = segment.Icon ?? ICONS[segment.icon] ?? AppWindow;
  // The turn under way (LiveSegment.tsx): a dot that breathes, its words shimmering while the bot is on it, and its clock.
  const live = segment.icon === "live";
  return (
    <button
      type="button"
      className={"cw-rail-seg tone-" + (segment.tone ?? "muted") + (live ? " live" : "") + (segment.selected ? " selected" : "") + (segment.leaving ? " leaving" : "")}
      data-key={segment.key}
      aria-label={segment.spoken}
      aria-description={segment.hint}
      aria-pressed={segment.selected ? true : undefined}
      title={segment.hint}
      tabIndex={segment.leaving ? -1 : undefined}
      disabled={segment.leaving}
      onClick={segment.onPress}
    >
      {live ? (
        <>
          <Brain className="cw-rail-brain" size={18} aria-hidden="true" />
          <span className={"cw-rail-dot" + (segment.busy ? " busy" : "")} ref={segment.busy ? pulseRef : undefined} aria-hidden="true" />
          <Shimmer on={!!segment.busy} className="cw-rail-text">{segment.text}</Shimmer>
          {segment.clock && <span className="cw-rail-clock">{segment.clock}</span>}
        </>
      ) : (
        <>
          <span className={"cw-rail-icon" + (segment.busy ? " busy" : "")} ref={segment.busy ? pulseRef : undefined} aria-hidden="true">
            <Icon size={15} strokeWidth={2} />
          </span>
          {segment.text && <span className="cw-rail-text">{segment.text}</span>}
        </>
      )}
    </button>
  );
}

/**
 * The rail: its own segments (`own`: the Agents segment), the side pane's, and every registered
 * one, in their order. Nothing is drawn when none shows.
 */
export function ContextRail({ chatId, own }: { chatId?: string; own: readonly (RailSegment | null)[] }) {
  const chat = useRailChat(chatId);
  const [entries] = useState(() => [...registry]);
  const pane = usePaneSegment(chat);
  const extra = entries.map((entry) => entry.use(chat));
  const segments = useLeaving(railSegments([pane, ...own, ...extra]));
  const rail = useRef<HTMLDivElement>(null);
  const keys = segments.map(s => s.key).join(",");
  useLayoutEffect(() => {
    const slot = rail.current;
    if (!slot || typeof ResizeObserver === "undefined") return;
    const controls = Array.from(slot.querySelectorAll<HTMLElement>(".cw-rail-seg:not(.live)"));
    const clock = slot.querySelector<HTMLElement>(".cw-rail-clock");
    const resize = () => {
      const width = slot.clientWidth - 2; // capsule border
      const fixed = controls.reduce((sum, button) => sum + button.getBoundingClientRect().width, 0);
      const fit = railFit(width, fixed, clock?.offsetWidth ?? 0, clock ? parseFloat(getComputedStyle(clock).fontSize) : 12);
      slot.classList.toggle("brain", fit.brain);
      slot.classList.toggle("wrap", clock ? fit.wrap : fixed > width);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(slot);
    if (clock) observer.observe(clock);
    for (const button of controls) observer.observe(button);
    return () => observer.disconnect();
  }, [keys]);
  if (!segments.length) return null;
  return (
    <div ref={rail} className="cw-rail" role="toolbar" aria-label="Attached to this chat">
      <div className="cw-rail-capsule">
        {segments.map((segment) => (
          <Segment key={segment.key} segment={segment} />
        ))}
      </div>
    </div>
  );
}
