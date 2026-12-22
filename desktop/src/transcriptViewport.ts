// Pure state machines and helpers for the desktop chat transcript viewport:
// 1. Two-state follow FSM (immune to streaming content growth).
// 2. Interruptible frame-rate-independent rAF exponential chase.
// 3. Word-boundary secret redaction hold + grapheme/ZWJ-safe burst pacer.
// 4. Staged first-frame paint (newest 20 rows), 150 ms thread-switch hold,
//    and selection-safe DOM windowing (120..240 rows, widening up to 480) that slides toward
//    older rows as the reader scrolls up, so every message can be reached.
// 5. Press-down menu pointer/click helper semantics.

/* ----------------------------------------------------------- 1. Follow FSM */

export const BOTTOM_FOLLOW_THRESHOLD = 4;

export type TranscriptFollow =
  | { mode: "following" }
  | { mode: "released"; atEnd: boolean };

export type FollowEvent =
  | { type: "user-scroll"; atEnd: boolean }
  | { type: "content-growth" }
  | { type: "jump-to-latest" }
  | { type: "reset-to-bottom" };

/**
 * Pure two-state follow FSM.
 * - `content-growth` never transitions `following -> released`.
 * - `user-scroll` with `atEnd === false` releases follow.
 * - `user-scroll` with `atEnd === true` re-locks follow only after leaving the bottom
 *   (`{ mode: "released", atEnd: false } -> { mode: "following" }`), keeping
 *   `{ mode: "released", atEnd: true }` released until the reader moves away and returns.
 * - `jump-to-latest` and `reset-to-bottom` lock back into `following`.
 */
export function transitionFollow(state: TranscriptFollow, event: FollowEvent): TranscriptFollow {
  if (event.type === "content-growth") return state;
  if (event.type === "jump-to-latest" || event.type === "reset-to-bottom") {
    return state.mode === "following" ? state : { mode: "following" };
  }
  if (event.type === "user-scroll") {
    if (!event.atEnd) {
      return state.mode === "released" && !state.atEnd ? state : { mode: "released", atEnd: false };
    }
    if (state.mode === "released" && !state.atEnd) {
      return { mode: "following" };
    }
    return state;
  }
  return state;
}

export function isAtScrollEnd(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  threshold = BOTTOM_FOLLOW_THRESHOLD,
): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

/** The disclosures whose opening holds the view still for a moment instead of chasing the end. */
const DISCLOSURE = "summary, details, [aria-expanded], .canvas-chip";
/** Where the person types: the message box is a combobox with `aria-expanded`, but typing or
 * sending in it opens nothing, and the reply that follows must keep the view at the end. */
const TEXT_ENTRY = "textarea, input, select, [contenteditable], [contenteditable] *, [role=combobox], [role=textbox]";

/** Whether a press or a key on `target` opens or closes a row in the chat (a fold, a card, a chip). */
export function opensDisclosure(target: { closest?: (selector: string) => unknown } | null | undefined): boolean {
  if (!target?.closest || target.closest(TEXT_ENTRY)) return false;
  return !!target.closest(DISCLOSURE);
}

/* ---------------------------------------------------------- 2. rAF Chase */

export const CHASE_RATE = 40;
export const CHASE_DT_MIN_MS = 4;
export const CHASE_DT_MAX_MS = 64;
export const CHASE_SNAP_SHARE = 0.75;
export const CHASE_MAX_FRAMES = 120;
export const CHASE_INTERRUPT_PX = 1;

export type ChaseStepInput = {
  /** Unrounded float cursor of the chase's current scroll position. */
  cursorTop: number;
  /** Target scrollTop (typically scrollHeight - clientHeight). */
  targetTop: number;
  /** Viewport height (el.clientHeight). */
  viewportHeight: number;
  /** Elapsed time since previous frame in milliseconds. */
  dtMs: number;
  /** 1-based frame index for this chase run. */
  frame: number;
  /** Whether prefers-reduced-motion is active. */
  reducedMotion?: boolean;
};

export type ChaseStepResult = {
  nextTop: number;
  done: boolean;
  snapped: boolean;
};

/**
 * Computes one frame of frame-rate-independent exponential chase over an unrounded float cursor.
 * Snaps immediately when `reducedMotion`, delta exceeds 75% of viewport height, or frame >= 120.
 */
export function computeChaseStep({
  cursorTop,
  targetTop,
  viewportHeight,
  dtMs,
  frame,
  reducedMotion = false,
}: ChaseStepInput): ChaseStepResult {
  const diff = targetTop - cursorTop;
  if (Math.abs(diff) <= 0.5) {
    return { nextTop: targetTop, done: true, snapped: true };
  }
  const snapDistance = viewportHeight > 0 ? viewportHeight * CHASE_SNAP_SHARE : Number.POSITIVE_INFINITY;
  if (reducedMotion || Math.abs(diff) > snapDistance || frame >= CHASE_MAX_FRAMES) {
    return { nextTop: targetTop, done: true, snapped: true };
  }
  const clampedDt = Math.min(CHASE_DT_MAX_MS, Math.max(CHASE_DT_MIN_MS, dtMs));
  const dtSec = clampedDt / 1000;
  const factor = 1 - Math.exp(-CHASE_RATE * dtSec);
  const nextTop = cursorTop + diff * factor;
  if (Math.abs(targetTop - nextTop) <= 0.5) {
    return { nextTop: targetTop, done: true, snapped: false };
  }
  return { nextTop, done: false, snapped: false };
}

/**
 * Returns true if the DOM scrollTop diverged from the last written chase top by > 1 px,
 * indicating the user grabbed the scrollbar or scrolled during the animation.
 */
export function chaseInterrupted(actualScrollTop: number, lastWrittenTop: number): boolean {
  return Math.abs(actualScrollTop - lastWrittenTop) > CHASE_INTERRUPT_PX;
}

export type ChaseScrollElement = {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
};

export type ChaseScheduler = {
  requestFrame: (cb: (now: number) => void) => number;
  cancelFrame: (id: number) => void;
  now: () => number;
  reducedMotion: () => boolean;
};

export type ScrollChaser = {
  /** Start or continue chasing to the bottom of `el`. */
  chase: (el: ChaseScrollElement) => void;
  /** Record the browser clamping the last write to a shorter document. */
  observeClamp: (el: ChaseScrollElement) => void;
  /** Snap immediately to the bottom and cancel any active chase. */
  snap: (el: ChaseScrollElement) => void;
  /** Cancel any in-flight chase without mutating scrollTop. */
  cancel: () => void;
  /** True while a rAF chase loop is active. */
  isActive: () => boolean;
  /** True while this chaser is writing scrollTop synchronously (so onScroll can ignore it). */
  isWriting: () => boolean;
  /**
   * True when an observed `scroll` event matches our own recent programmatic write
   * (browsers fire `scroll` asynchronously after `el.scrollTop = ...`), so streaming growth
   * or snap writes never falsely release follow.
   */
  isProgrammaticScroll: (actualScrollTop: number) => boolean;
};

export function createScrollChaser(
  options: {
    onInterrupt?: () => void;
    scheduler?: Partial<ChaseScheduler>;
  } = {},
): ScrollChaser {
  const sched: ChaseScheduler = {
    requestFrame: options.scheduler?.requestFrame ?? ((cb) => globalThis.requestAnimationFrame(cb)),
    cancelFrame: options.scheduler?.cancelFrame ?? ((id) => globalThis.cancelAnimationFrame(id)),
    now: options.scheduler?.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now())),
    reducedMotion:
      options.scheduler?.reducedMotion ??
      (() =>
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches),
  };

  let rafId: number | null = null;
  let activeEl: ChaseScrollElement | null = null;
  let cursorTop = 0;
  let lastWrittenTop: number | null = null;
  let lastProgrammaticTop: number | null = null;
  let lastProgrammaticAt = 0;
  let lastTime = 0;
  let frame = 0;
  let writing = false;

  const writeTop = (el: ChaseScrollElement, value: number) => {
    writing = true;
    try {
      el.scrollTop = value;
      // Record the rounded/clamped value the element actually applied so frame-1 comparison
      // detects external user scrolls rather than sub-pixel DOM scrollTop rounding.
      lastWrittenTop = el.scrollTop;
      lastProgrammaticTop = el.scrollTop;
      lastProgrammaticAt = sched.now();
    } finally {
      writing = false;
    }
  };

  const cancel = () => {
    if (rafId !== null) {
      sched.cancelFrame(rafId);
      rafId = null;
    }
    activeEl = null;
    lastWrittenTop = null;
    lastProgrammaticTop = null;
    frame = 0;
  };

  const step = (now: number) => {
    rafId = null;
    const el = activeEl;
    if (!el) return;
    if (lastWrittenTop !== null && chaseInterrupted(el.scrollTop, lastWrittenTop)) {
      cancel();
      options.onInterrupt?.();
      return;
    }
    const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const dtMs = lastTime > 0 ? now - lastTime : 16;
    lastTime = now;
    frame++;
    const next = computeChaseStep({
      cursorTop,
      targetTop,
      viewportHeight: el.clientHeight,
      dtMs,
      frame,
      reducedMotion: sched.reducedMotion(),
    });
    cursorTop = next.nextTop;
    writeTop(el, next.nextTop);
    if (next.done) {
      activeEl = null;
      lastWrittenTop = null;
      frame = 0;
    } else {
      rafId = sched.requestFrame(step);
    }
  };

  return {
    chase(el) {
      // Already chasing this element: its next frame reads the new height, so nothing is read now
      // (a reply that streams in calls this on every revealed frame).
      if (rafId !== null && activeEl === el) return;
      const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const diff = targetTop - el.scrollTop;
      if (Math.abs(diff) <= 0.5) {
        if (rafId !== null) {
          sched.cancelFrame(rafId);
          rafId = null;
        }
        activeEl = null;
        lastWrittenTop = null;
        frame = 0;
        return;
      }
      if (sched.reducedMotion() || (el.clientHeight > 0 && Math.abs(diff) > el.clientHeight * CHASE_SNAP_SHARE)) {
        cancel();
        writeTop(el, targetTop);
        lastWrittenTop = null;
        return;
      }
      cancel();
      activeEl = el;
      cursorTop = el.scrollTop;
      lastWrittenTop = el.scrollTop;
      lastProgrammaticTop = el.scrollTop;
      lastProgrammaticAt = sched.now();
      lastTime = sched.now();
      frame = 0;
      rafId = sched.requestFrame(step);
    },
    observeClamp(el) {
      // The next chunk can grow the document again before the queued scroll event or
      // animation frame arrives. Only accept a measured clamp at the new bottom. User
      // input cancels the chase and clears lastProgrammaticTop before it can get here.
      if (lastProgrammaticTop === null || (activeEl && activeEl !== el)) return;
      const top = el.scrollTop;
      if (top >= lastProgrammaticTop || Math.abs(el.scrollHeight - el.clientHeight - top) > 1) return;
      lastProgrammaticTop = top;
      lastProgrammaticAt = sched.now();
      if (activeEl === el) cursorTop = lastWrittenTop = top;
    },
    snap(el) {
      cancel();
      const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
      writeTop(el, targetTop);
      lastWrittenTop = null;
    },
    cancel,
    isActive: () => rafId !== null,
    isWriting: () => writing,
    isProgrammaticScroll: (actualScrollTop: number) =>
      writing ||
      (lastProgrammaticTop !== null &&
        Math.abs(actualScrollTop - lastProgrammaticTop) <= CHASE_INTERRUPT_PX &&
        sched.now() - lastProgrammaticAt < 120),
  };
}

/* ------------------- 3. Word-Boundary Secret Hold & Grapheme Burst Pacer */

export const PACE_BURST_CHARS = 96;
export const PACE_CATCHUP_MS = 90;
export const PACE_MIN_CHARS_PER_SEC = 140;
export const PACE_STALE_FRAME_MS = 250;

// Hold possible credentials before their value starts, even inside Markdown. A URL's
// authority can contain credentials; its path can stream once the authority ends.
const SECRET_PREFIX_TAIL =
  /\b(?:sk[-_]|pk[-_]|rk[-_]|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|npm_|hf_|shpat_|whsec_|ya29\.|AKIA|ASIA|AIza|eyJ)|-----BEGIN/;
const URL_AUTHORITY_TAIL = /\bhttps?:\/\/[^\s/@]*$/i;

const KEYWORD_ASSIGNMENT_TAIL =
  /\b(?:(?:authorization\s*[:=]\s*(?:bearer|basic|token)\s+)|(?:bearer|token|password|passwd|pwd|secret|api[_-]?key|access[_-]?key|client[_-]?secret|authorization)\s*[:=]\s*)\S*$/i;

export function wordBoundary(text: string, done: boolean): string {
  if (done || !text) return text;
  const idx = Math.max(
    text.lastIndexOf(" "),
    text.lastIndexOf("\n"),
    text.lastIndexOf("\t"),
    text.lastIndexOf("\r"),
  );
  const tail = idx < 0 ? text : text.slice(idx + 1);
  if (!tail) return text;
  if (SECRET_PREFIX_TAIL.test(tail) || URL_AUTHORITY_TAIL.test(tail) || KEYWORD_ASSIGNMENT_TAIL.test(text)) {
    return text.slice(0, idx + 1);
  }
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

/**
 * Redacts obvious credentials/tokens in streamed text so secret-like values do not
 * flash in the viewport mid-stream. Requires real vendor separators/shapes and explicit
 * `[:=]` assignment separators (plus `Authorization: Bearer|Basic|Token <value>`) so
 * ordinary prose is never mangled and matches the final rendered message.
 */
const VENDOR_SECRET_PATTERN =
  /\b(?:(?:sk[-_]|pk[-_]|rk[-_]|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|npm_|hf_|shpat_|whsec_|ya29\.)[-_A-Za-z0-9.]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}\b|AIza[0-9A-Za-z_-]{35}\b)/g;

export function redactStreamingSecrets(text: string): string {
  if (!text) return text;
  return text
    .replace(VENDOR_SECRET_PATTERN, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/\b(https?:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/\b(authorization\s*[:=]\s*(?:bearer|basic|token)\s+)["']?(?!\[redacted\])[^\s"']{6,}/gi, "$1[redacted]")
    .replace(
      /\b(bearer|token|password|passwd|pwd|secret|api[_-]?key|access[_-]?key|client[_-]?secret|authorization)(\s*[:=]\s*)["']?(?!\[redacted\]|(?:bearer|basic|token)\s+\[redacted\])[^\s"']{6,}/gi,
      "$1$2[redacted]",
    );
}

/** Keep incomplete sensitive values out of the renderer and redact completed ones. */
export function safeStreamingText(text: string, done: boolean): string {
  return redactStreamingSecrets(wordBoundary(text, done));
}

const COMBINING_MARK = /\p{M}/u;

function isUnsafeSplitPoint(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const code = text.charCodeAt(index);
  // Low UTF-16 surrogate (U+DC00..U+DFFF): never split a surrogate pair.
  if (code >= 0xdc00 && code <= 0xdfff) return true;
  // Zero-Width Joiner (ZWJ) either right after or right before the split point.
  if (code === 0x200d || text.charCodeAt(index - 1) === 0x200d) return true;
  // Variation selectors (FE0E/FE0F) and skin-tone modifiers (U+1F3FB..U+1F3FF).
  if (code === 0xfe0e || code === 0xfe0f) return true;
  // Combining marks (\p{M}) belong to the preceding base character.
  if (COMBINING_MARK.test(text[index])) return true;
  // Regional indicator / emoji modifier trailing pair check via codePointAt.
  const cp = text.codePointAt(index);
  if (cp !== undefined && cp >= 0x1f3fb && cp <= 0x1f3ff) return true;
  return false;
}

export type PacerOptions = {
  burstChars?: number;
  catchupMs?: number;
  minRate?: number;
  staleMs?: number;
  reduced?: boolean;
  hidden?: boolean;
};

/**
 * Computes the next visible prefix length when pacing bursts > 96 chars at >= 140 ch/s
 * with a 90 ms catchup horizon. Cuts only at whitespace when available and never splits
 * before combining marks (\p{M}), ZWJ (\u200d), or low UTF-16 surrogates.
 * Flushes immediately when hidden, dt > 250 ms, reduced motion, or delta <= 96 chars.
 */
export function nextPacedLength(
  shown: number,
  target: string,
  dtMs: number,
  options: PacerOptions = {},
): number {
  const {
    burstChars = PACE_BURST_CHARS,
    catchupMs = PACE_CATCHUP_MS,
    minRate = PACE_MIN_CHARS_PER_SEC,
    staleMs = PACE_STALE_FRAME_MS,
    reduced = false,
    hidden = false,
  } = options;
  const safeShown = Math.max(0, Math.min(shown, target.length));
  const remaining = target.length - safeShown;
  if (remaining <= 0) return target.length;
  if (reduced || hidden || dtMs > staleMs || remaining <= burstChars) {
    return target.length;
  }
  const dt = Math.min(CHASE_DT_MAX_MS, Math.max(CHASE_DT_MIN_MS, dtMs));
  const step = Math.max(Math.ceil((remaining * dt) / catchupMs), Math.ceil((minRate * dt) / 1000));
  let cut = Math.min(target.length, safeShown + step);
  if (cut >= target.length) return target.length;

  // Prefer cutting cleanly after whitespace ([ \n]) within the step window.
  const space = Math.max(target.lastIndexOf(" ", cut - 1), target.lastIndexOf("\n", cut - 1));
  if (space >= safeShown) {
    cut = space + 1;
  }
  // Never leave cut pointing before a combining mark, ZWJ, or low surrogate.
  while (cut > safeShown && isUnsafeSplitPoint(target, cut)) {
    cut--;
  }
  // If backing up hit safeShown (e.g., a single giant grapheme cluster or word with no spaces
  // that begins with a cluster larger than `step`), advance forward to the next safe boundary
  // so pacing always makes progress without splitting a grapheme.
  if (cut <= safeShown) {
    cut = Math.min(target.length, safeShown + step);
    while (cut < target.length && isUnsafeSplitPoint(target, cut)) {
      cut++;
    }
  }
  return cut;
}

/* ------- 4. Staged First-Frame Paint, Switch Hold & Selection-Safe Window */

export const FIRST_FRAME_ROWS = 20;
export const SWITCH_HOLD_MS = 150;
export const TRANSCRIPT_WINDOW_MIN = 120;
export const TRANSCRIPT_WINDOW_MAX = 240;
export const TRANSCRIPT_WINDOW_SELECTION_MAX = 480;
/** Rows loaded at a time when the reader nears either end of the window. */
export const TRANSCRIPT_WINDOW_STEP = 60;

export type TranscriptWindowInput = {
  /** Total number of display entries in the transcript. */
  totalRows: number;
  /** True on frame 1 of opening a thread at the bottom (before staged backfill completes). */
  stagedFirstFrame: boolean;
  /** Currently expanded window size (clamped between 120..240, or up to 480 with selection). */
  requestedWindowSize: number;
  /** Where a window that slid toward older rows starts; null or absent while it ends at the newest. */
  requestedStart?: number | null;
  /** True when the user has an active non-collapsed text selection inside the transcript. */
  selectionActive: boolean;
  /** Optional explicit entry index that must stay mounted (e.g. search/timeline jump target). */
  pinnedEntryIndex?: number | null;
  /** Optional range of entry indices touched by the active selection. */
  selectionRange?: { start: number; end: number } | null;
};

export type TranscriptWindow = {
  /** Inclusive start index into the entries array. */
  start: number;
  /** Exclusive end index into the entries array. */
  end: number;
  /** Effective max rows allowed under current selection state. */
  cap: number;
  /** True if older entries above `start` exist and can be expanded into the DOM window. */
  hasOlder: boolean;
  /** True if newer entries below `end` exist: the window slid toward older rows. */
  hasNewer: boolean;
};

/**
 * A jump to a message (a pin, a search match, a timeline tick) holds the window around its row.
 * That hold lasts only until the reader moves the window themselves: scrolling it to older or
 * newer rows, or asking for the latest message. Without this the window could never leave the
 * jump's row, and the newest messages could not be reached again. A jump to another row, or the
 * same row asked for again (`target` is then another object), holds once more.
 */
export type ReleasedPin<T> = { pin: number; target: T } | null;
export function activePin<T>(pin: number | null, target: T, released: ReleasedPin<T>): number | null {
  return pin != null && released && released.pin === pin && released.target === target ? null : pin;
}

/**
 * Computes the active slice of transcript entries to render in the DOM:
 * - Frame 1 on thread open (no pinned earlier target): newest `FIRST_FRAME_ROWS` (20) rows.
 * - Steady state: clamped to `120..240` rows (`TRANSCRIPT_WINDOW_MIN..TRANSCRIPT_WINDOW_MAX`).
 * - Active selection: widens cap up to `480` rows (`TRANSCRIPT_WINDOW_SELECTION_MAX`) and
 *   keeps `selectionRange` mounted so the browser's Selection is never torn down.
 */
export function computeTranscriptWindow(input: TranscriptWindowInput): TranscriptWindow {
  const total = Math.max(0, input.totalRows);
  const cap = input.selectionActive ? TRANSCRIPT_WINDOW_SELECTION_MAX : TRANSCRIPT_WINDOW_MAX;
  if (total === 0) return { start: 0, end: 0, cap, hasOlder: false, hasNewer: false };

  const hasPinnedEarlier =
    input.pinnedEntryIndex != null &&
    input.pinnedEntryIndex >= 0 &&
    input.pinnedEntryIndex < Math.max(0, total - FIRST_FRAME_ROWS);

  if (input.stagedFirstFrame && !hasPinnedEarlier && !input.selectionActive) {
    const start = Math.max(0, total - FIRST_FRAME_ROWS);
    return { start, end: total, cap, hasOlder: start > 0, hasNewer: false };
  }

  const size = Math.min(cap, Math.max(TRANSCRIPT_WINDOW_MIN, Math.round(input.requestedWindowSize)));
  let start = Math.max(0, total - size);
  let end = total;
  // A window that slid toward older rows keeps its first row while newer messages arrive.
  if (input.requestedStart != null && input.requestedStart + size < total) {
    start = Math.max(0, Math.round(input.requestedStart));
    end = start + size;
  }

  // Keep a pinned jump target inside the rendered window.
  if (input.pinnedEntryIndex != null && input.pinnedEntryIndex >= 0 && input.pinnedEntryIndex < total) {
    if (input.pinnedEntryIndex < start) {
      start = Math.max(0, input.pinnedEntryIndex - 10);
      end = Math.min(total, Math.max(end, start + size));
      if (end - start > cap) {
        end = Math.min(total, start + cap);
      }
    } else if (input.pinnedEntryIndex >= end) {
      start = Math.max(0, Math.min(input.pinnedEntryIndex - 10, total - size));
      end = Math.min(total, start + size);
    }
  }

  // Keep the active text selection range mounted, widening up to 480 rows.
  if (input.selectionActive && input.selectionRange) {
    const selStart = Math.max(0, Math.min(total - 1, input.selectionRange.start));
    const selEnd = Math.max(selStart, Math.min(total - 1, input.selectionRange.end));
    if (selStart < start) start = selStart;
    if (selEnd + 1 > end) end = selEnd + 1;
    if (end - start > TRANSCRIPT_WINDOW_SELECTION_MAX) {
      // Anchor around the selection start so the selection stays intact within the 480 cap.
      end = Math.min(total, start + TRANSCRIPT_WINDOW_SELECTION_MAX);
    }
  }

  return { start, end, cap, hasOlder: start > 0, hasNewer: end < total };
}

/**
 * The window one step on, as the reader nears its top ("older") or its bottom ("newer"): it grows
 * up to `cap` rows, then slides, letting go of the rows at its other end. A window that reaches the
 * newest row is pinned there again (`start: null`), so new messages join it.
 */
export function slideTranscriptWindow(
  current: { start: number; end: number },
  direction: "older" | "newer",
  { totalRows, cap, step = TRANSCRIPT_WINDOW_STEP }: { totalRows: number; cap: number; step?: number },
): { size: number; start: number | null } {
  let start = current.start;
  let end = Math.min(totalRows, current.end);
  if (direction === "older") {
    start = Math.max(0, start - step);
    end = Math.min(end, start + cap);
  } else {
    end = Math.min(totalRows, end + step);
    start = Math.max(start, end - cap);
  }
  return { size: Math.max(0, end - start), start: end >= totalRows ? null : start };
}

/**
 * Schedules a callback to run immediately after the next browser paint (rAF + rAF, or
 * fallback timeout when rAF is unavailable). Returns a cancel function.
 */
export function afterPaint(fn: () => void): () => void {
  if (typeof requestAnimationFrame !== "function") {
    const id = setTimeout(fn, 0);
    return () => clearTimeout(id);
  }
  let inner = 0;
  const outer = requestAnimationFrame(() => {
    inner = requestAnimationFrame(fn);
  });
  return () => {
    cancelAnimationFrame(outer);
    if (inner) cancelAnimationFrame(inner);
  };
}

/**
 * Captures the top offset of the first visible `[data-mid]` row inside `scroller` so
 * older rows prepended above it during backfill or window expansion do not shift the viewport.
 */
export type RowAnchor = { mid: string; offsetTop: number };

export function captureRowAnchor(scroller: HTMLElement): RowAnchor | null {
  const scrollerTop = scroller.getBoundingClientRect().top;
  const rows = scroller.querySelectorAll<HTMLElement>("[data-mid]");
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rect = row.getBoundingClientRect();
    if (rect.bottom >= scrollerTop) {
      const mid = row.getAttribute("data-mid");
      if (mid) return { mid, offsetTop: rect.top - scrollerTop };
    }
  }
  return null;
}

/**
 * Every row that could hold the reader's place while a turn folds, best first: the first one in view,
 * those below it, then those above. The fold removes some of them.
 */
export function captureRowAnchors(scroller: HTMLElement): RowAnchor[] {
  const top = scroller.getBoundingClientRect().top;
  const above: RowAnchor[] = [];
  const below: RowAnchor[] = [];
  for (const row of scroller.querySelectorAll<HTMLElement>("[data-mid]")) {
    const rect = row.getBoundingClientRect();
    (rect.bottom > top ? below : above).push({ mid: row.getAttribute("data-mid")!, offsetTop: rect.top - top });
  }
  return [...below, ...above.reverse()];
}

/** Restores the viewport scrollTop so the anchored `[data-mid]` row stays at the same screen offset. */
export function holdRowAnchor(scroller: HTMLElement, anchor: RowAnchor | null): boolean {
  if (!anchor) return false;
  const rows = scroller.querySelectorAll<HTMLElement>("[data-mid]");
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.getAttribute("data-mid") !== anchor.mid) continue;
    const scrollerTop = scroller.getBoundingClientRect().top;
    const delta = row.getBoundingClientRect().top - scrollerTop - anchor.offsetTop;
    if (Math.abs(delta) > 0.5) {
      scroller.scrollTop += delta;
    }
    return true;
  }
  return false;
}

/* ----------------------------------------------------- 5. Switch Hold FSM */

export type SwitchHoldState<T> = {
  /** Thread value currently painted in the viewport. */
  shown: T;
  /** True while holding the previous thread waiting for the target thread (<= SWITCH_HOLD_MS). */
  holding: boolean;
};

/**
 * Decides whether to hold the previous thread while switching to `targetId`.
 * If `target` is already available (`target !== undefined`), switches immediately with no hold.
 * If `target` is not yet loaded and we have a `previous` thread, holds `previous` until
 * `elapsedMs >= SWITCH_HOLD_MS` (150 ms) or `target` arrives.
 */
export function resolveSwitchHold<T extends { id: string }>(
  previous: T | undefined,
  target: T | undefined,
  targetId: string,
  elapsedMs: number,
  holdMs = SWITCH_HOLD_MS,
): SwitchHoldState<T | undefined> {
  if (target && target.id === targetId) {
    return { shown: target, holding: false };
  }
  if (previous && previous.id !== targetId && elapsedMs < holdMs) {
    return { shown: previous, holding: true };
  }
  return { shown: target, holding: false };
}

/* ----------------------------------------------------- 6. Press-Down Menu */

export const PRESS_DOWN_MENU_ENTER_MS = 100;
export const PRESS_DOWN_MENU_EXIT_MS = 0;

/**
 * Distinguishes primary pointerdown triggers (mouse/pen left-button press) from
 * keyboard clicks (`detail === 0`) so pointer menus open immediately on pointerdown
 * without double-toggling on the subsequent click event, while Enter/Space still work.
 */
export function isPrimaryPointerPress(event: { button: number; pointerType?: string; isPrimary?: boolean }): boolean {
  if (event.isPrimary === false) return false;
  if (event.pointerType === "touch") return false;
  return event.button === 0;
}
