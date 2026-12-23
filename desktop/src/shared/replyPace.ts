// How a reply's words come in, on both apps (Settings › Chat › Animate replies).
//
// The computer sends a reply in batches, about every 125 ms directly and 200 ms through the relay. Drawn as
// they come, a fast reply lands in blocks. `createReplyPacer` spreads each batch over the time until the
// next one. It hands the text on in releases: a batch of about a line goes on whole, and only a longer one
// is cut into steps, so a slow reply draws no more often than it did. Every release says how fast its
// letters start (`pace`). The app fades them in with that: the phone in modules/botkins-reveal, the desktop
// in src/replyInk.tsx. Nothing here runs per frame, and no timer runs while nothing waits.
//
// `createReplyArrivals` remembers what a person has already seen, so the finished message carries on
// where the live text was, and history or a chat opened mid-reply shows at once.
//
// The look follows Hermex's streamed text fade (github.com/uzairansaruzi/hermex, MIT). None of its code is here.

export const REPLY_FADE = {
  /** How long one letter takes to appear, in ms. */
  LETTER_MS: 350,
  /** The most time between one letter starting and the next. */
  STAGGER_MS: 12,
  /** No letter waits longer than this to start. */
  AHEAD_MS: 450,
} as const;

export const REPLY_PACE = {
  /** Time between two releases while a long batch is spread. */
  STEP_MS: 50,
  /** Text up to about a line is released whole. */
  LINE_CHARS: 48,
  /** The fewest characters worth a release of their own. */
  STEP_CHARS: 24,
  /** Everything received has started to appear by then. */
  LAG_MS: 300,
  /** The same once the reply has ended. */
  END_MS: 160,
  /** A reply that lands whole starts all its letters in this time. */
  LANDING_MS: 280,
} as const;

/** A chat has to be in view this long before a reply in it counts as new, not as something to catch up on. */
const SETTLED_MS = 700;
/** A finished message can be drawn a few times as it lands (its links and files resolve). All of them carry on the same reveal. */
const LANDED_MS = 500;
const ENDED_MS = 1500;

export type PaceClock = { now: () => number; later: (run: () => void, ms: number) => () => void };
const realClock: PaceClock = {
  // Wall clock: the phone's native views and the desktop's CSS both read the same time.
  now: () => Date.now(),
  later(run, ms) {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

/** The letters from `from` to `to` are new. One starts every `pace` ms, from `at`. */
export type Release = { from: number; to: number; pace: number; at: number };

/* ------------------------------------------------------------------ where text may be cut */

const COMBINING = /\p{M}/u;
const regional = (code: number | undefined) => code !== undefined && code >= 0x1f1e6 && code <= 0x1f1ff;

/** Whether a cut at `index` falls between two whole characters as a person sees them. */
export function cleanCut(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  const code = text.charCodeAt(index);
  if (code >= 0xdc00 && code <= 0xdfff) return false;
  if (code === 0x200d || text.charCodeAt(index - 1) === 0x200d) return false;
  if (code === 0x0a && text.charCodeAt(index - 1) === 0x0d) return false;
  const point = text.codePointAt(index)!;
  // Variation selectors, skin tones and the letters of a subdivision flag belong to what is before them.
  if ((point >= 0xfe00 && point <= 0xfe0f) || (point >= 0x1f3fb && point <= 0x1f3ff) || (point >= 0xe0020 && point <= 0xe007f)) return false;
  if (COMBINING.test(String.fromCodePoint(point))) return false;
  // Hangul written as single letters joins into one syllable.
  if (point >= 0x1160 && point <= 0x11ff) return false;
  if (regional(point)) {
    let before = 0;
    for (let at = index - 2; at >= 0 && regional(text.codePointAt(at)); at -= 2) before++;
    return before % 2 === 0;
  }
  return true;
}

const lineStart = (text: string, at: number) => text.lastIndexOf("\n", at - 1) + 1;
const lineEnd = (text: string, at: number) => {
  const end = text.indexOf("\n", at);
  return end < 0 ? text.length : end + 1;
};
const FENCE = /^ {0,3}(?:>[ \t]?)*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?[ \t]*(`{3,}|~{3,})/;
const TABLE = /^[ \t]*(?:>[ \t]?)*\|/;

/** Follows code fences through a growing text, reading each line once. */
function createFences() {
  let read = 0;
  let open = "";
  /** `open` after the last whole line before `at`. */
  return function fenceAt(text: string, at: number): string {
    if (read > at) {
      read = 0;
      open = "";
    }
    for (let end = lineEnd(text, read); end <= at && end > read && text[end - 1] === "\n"; end = lineEnd(text, read)) {
      const mark = FENCE.exec(text.slice(read, Math.min(end, read + 80)))?.[1];
      if (mark && !open) open = mark;
      else if (mark && mark[0] === open[0] && mark.length >= open.length) open = "";
      read = end;
    }
    return open;
  };
}

/** The end of the code block or table that `at` is inside, or `at`. These come in whole, as far as they have arrived. */
function wholeBlock(text: string, at: number, fenceAt: (text: string, at: number) => string): number {
  const start = lineStart(text, at);
  const open = fenceAt(text, start) || (at > start ? FENCE.exec(text.slice(start, at))?.[1] : "") || "";
  if (open) {
    for (let line = lineEnd(text, at); line < text.length; line = lineEnd(text, line)) {
      const mark = FENCE.exec(text.slice(line, line + 80))?.[1];
      if (mark && mark[0] === open[0] && mark.length >= open.length) return lineEnd(text, line);
    }
    return text.length;
  }
  if (!TABLE.test(text.slice(start, start + 24))) return at;
  let end = lineEnd(text, at);
  while (end < text.length && TABLE.test(text.slice(end, end + 24))) end = lineEnd(text, end);
  return end;
}

/** The place nearest `want` where the text can be cut: after a space, or between characters where a script has none. */
function cutNear(text: string, from: number, want: number): number {
  if (want >= text.length) return text.length;
  for (let at = want; at > from; at--) if (/\s/.test(text[at - 1]!) && cleanCut(text, at)) return at;
  // One long word: a link or a path goes on whole. Text without spaces is cut between characters.
  const rest = /^\S*\s?/.exec(text.slice(want, want + 400))![0].length;
  if (rest <= 24 || /https?:|\]\(/i.test(text.slice(from, want))) return want + rest >= text.length ? text.length : want + rest;
  let at = want;
  while (at < text.length && !cleanCut(text, at)) at++;
  return at;
}

/** How much of the text can show: half an emoji at its end waits for the other half. */
function wholeLength(text: string): number {
  let end = text.length;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  if (text.charCodeAt(end - 1) === 0x200d) {
    end--;
    while (end > 0 && !cleanCut(text, end)) end--;
  } else if (end > 1 && regional(text.codePointAt(end - 2)) && !cleanCut(text + "\u{1f1e6}", end)) end -= 2;
  return end;
}

/* ------------------------------------------------------------------ the pacer */

export type PaceView = {
  /** The part of the reply to draw. */
  text: string;
  /** The newest letters in it, or undefined when everything shows at once. */
  release?: Release;
};

export type ReplyPacer = {
  view: () => PaceView;
  subscribe: (listener: () => void) => () => void;
  /** The reply so far. `on` false shows all of it now. `ended` finishes quickly. */
  receive: (text: string, on: boolean, ended?: boolean) => void;
  /** Stops the clock. The next `receive` carries on. */
  stop: () => void;
};

/**
 * One reply on its way. `shown` is how much of `text` the person has already seen. `onShow` hears what is
 * drawn, for `createReplyArrivals`.
 */
export function createReplyPacer({ text: first, shown: seen, on: started, clock = realClock, onShow }: { text: string; shown: number; on: boolean; clock?: PaceClock; onShow?: (text: string) => void }): ReplyPacer {
  let text = first;
  let shown = Math.min(seen, first.length);
  let on = started;
  let ended = false;
  let due = 0;
  /** The usual time between two batches. */
  let gap: number = 140;
  let last: number | undefined;
  /** What arrived when, for as long as it waits: nothing waits past LAG_MS. */
  let waiting: { to: number; by: number }[] = [];
  let cancel: (() => void) | undefined;
  let fences = createFences();
  /** The first text after coming back, or after opening a chat mid-reply, is what was missed. */
  let catchUp = shown > 0 && shown === text.length;
  const listeners = new Set<() => void>();
  let view: PaceView = { text: text.slice(0, shown) };

  function show(to: number, release?: Release) {
    shown = to;
    const next = to === text.length ? text : text.slice(0, to);
    waiting = waiting.filter((batch) => batch.to > to);
    if (next === view.text && !release) return;
    view = { text: next, release };
    onShow?.(next);
    for (const listener of [...listeners]) listener();
  }
  function rest() {
    cancel?.();
    cancel = undefined;
  }
  function step() {
    rest();
    const now = clock.now();
    const ready = ended ? text.length : wholeLength(text);
    const left = ready - shown;
    if (left <= 0) return;
    const from = shown;
    const time = Math.max(0, due - now);
    if (left <= REPLY_PACE.LINE_CHARS || time <= REPLY_PACE.STEP_MS) {
      show(ready, { from, to: ready, at: now, pace: Math.min(REPLY_FADE.STAGGER_MS, time / left) });
      return;
    }
    let want = from + Math.max(REPLY_PACE.STEP_CHARS, Math.ceil((left * REPLY_PACE.STEP_MS) / time));
    for (const batch of waiting) if (batch.by <= now + 2 * REPLY_PACE.STEP_MS) want = Math.max(want, batch.to);
    let to = Math.min(ready, cutNear(text, from, Math.min(ready, want)));
    to = Math.min(ready, wholeBlock(text, to, fences));
    show(to, { from, to, at: now, pace: Math.min(REPLY_FADE.STAGGER_MS, REPLY_PACE.STEP_MS / (to - from)) });
    if (shown < ready) cancel = clock.later(step, REPLY_PACE.STEP_MS);
  }

  return {
    view: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    receive(next, nextOn, nextEnded = false) {
      const now = clock.now();
      if (nextOn && !on) catchUp = true;
      const grew = next !== text;
      const same = !grew || next.startsWith(text.slice(0, shown));
      const endedNow = nextEnded && !ended;
      text = next;
      on = nextOn;
      ended = nextEnded;
      if (!same) fences = createFences();
      if (!on || !same || (catchUp && grew)) {
        if (grew) catchUp = false;
        rest();
        last = now;
        waiting = [];
        show(text.length);
        return;
      }
      if (grew || last === undefined) {
        if (last !== undefined) gap = Math.min(240, Math.max(60, gap + (Math.min(400, now - last) - gap) * 0.4));
        last = now;
        due = now + Math.min(REPLY_PACE.LAG_MS - 20, gap * 1.1);
        waiting.push({ to: text.length, by: now + REPLY_PACE.LAG_MS });
      }
      if (ended) due = Math.min(due, now + REPLY_PACE.END_MS);
      // A step already on its way takes the new text with it. Starting over would hold it back.
      if (!cancel || endedNow) step();
    },
    stop: rest,
  };
}

/** The reveal of a finished message whose first `from` characters were already seen. */
export function landingRelease(from: number, to: number, at: number): Release {
  const letters = Math.max(1, to - from);
  const time = letters <= REPLY_PACE.LINE_CHARS ? REPLY_PACE.END_MS : REPLY_PACE.LANDING_MS;
  return { from, to, at, pace: Math.min(REPLY_FADE.STAGGER_MS, time / letters) };
}

/**
 * The part of a release that falls in one piece of the text, `start` to `end`, counted from the piece's own
 * start; undefined when the piece was all there before. `from` also says how much of the piece was seen.
 */
export function releaseIn(release: Release | undefined, start: number, end: number): Release | undefined {
  if (!release || end <= release.from) return;
  const from = Math.max(release.from, start);
  return { from: from - start, to: end - start, pace: release.pace, at: release.at + (from - release.from) * release.pace };
}

/* ------------------------------------------------------------------ what was already seen */

type Seen = {
  since: number;
  run?: string;
  /** When that run stopped, while its reply may still land. */
  endedAt?: number;
  /** The live text as it was last drawn. */
  live?: { text: string; at: number };
  landed: Map<string, { at: number; live?: string }>;
};

export function createReplyArrivals(clock: PaceClock = realClock) {
  const chats = new Map<string, Seen>();
  return {
    /** The person can see this chat from now on. Returns what ends it. */
    watch(chat: string): () => void {
      const seen: Seen = { since: clock.now(), landed: new Map() };
      chats.set(chat, seen);
      return () => {
        if (chats.get(chat) === seen) chats.delete(chat);
      };
    },
    /** The turn under way in a watched chat, or undefined once it has ended. */
    turn(chat: string, run: string | undefined) {
      const seen = chats.get(chat);
      if (!seen) return;
      if (!run) {
        if (seen.run) seen.endedAt ??= clock.now();
        return;
      }
      if (run !== seen.run) {
        seen.live = undefined;
        seen.landed.clear();
      }
      seen.run = run;
      seen.endedAt = undefined;
    },
    /** The live text that is drawn now. */
    drew(chat: string, text: string) {
      const seen = chats.get(chat);
      if (seen) seen.live = { text, at: clock.now() };
    },
    /** How much of the live text the person has seen as its row is first drawn. */
    liveFrom(chat: string, text: string): number {
      const seen = chats.get(chat);
      if (!seen) return text.length;
      if (seen.live?.text && text.startsWith(seen.live.text)) return clock.now() - seen.live.at < LANDED_MS ? seen.live.text.length : text.length;
      return clock.now() - seen.since > SETTLED_MS ? 0 : text.length;
    },
    /**
     * The reveal of a finished message as it is first drawn, or undefined to show it at once. `id` is the
     * message. Without `run` (a message written on the way) it only carries on live text. Drawn again while
     * it lands, it gets the same reveal with the same start.
     */
    landed(chat: string, id: string, run: string | undefined, text: string): Release | undefined {
      const seen = chats.get(chat);
      const now = clock.now();
      if (!seen || !text || (run !== undefined && run !== seen.run)) return;
      let landed = seen.landed.get(id);
      if (!landed) seen.landed.set(id, (landed = { at: now, live: seen.live?.text }));
      if (now - landed.at > LANDED_MS || (seen.endedAt !== undefined && now - seen.endedAt > ENDED_MS)) return;
      const live = landed.live?.trim();
      if (live ? !text.startsWith(live) || live.length === text.length : run === undefined || landed.at - seen.since <= SETTLED_MS) return;
      return landingRelease(live?.length ?? 0, text.length, landed.at);
    },
  };
}

export type ReplyArrivals = ReturnType<typeof createReplyArrivals>;

/** The one the app uses. */
export const replyArrivals = createReplyArrivals();
