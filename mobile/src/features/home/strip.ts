// The first tab's row of bots, as numbers: every bot has a slot of one narrow width, the row
// scrolls sideways and snaps slot by slot, and the bot whose slot is in the middle is the one on
// show, drawn large. The small faces stand close together; the ones beside the large face are
// pushed out of its way, so the row shows as many bots as it can. The functions are worklets:
// BotRail.tsx runs them on the UI thread as the row scrolls. No React Native imports, so
// tests/home-bot.test.ts runs them too.

export const STRIP = {
  /** One bot's slot: a small face and the space to the next. The row snaps by this much. */
  slot: 46,
  /** How far the bots on either side of the large face stand aside for it. */
  push: 12,
  face: 64,
  small: 32,
  /** Faces this many slots from the middle, or nearer, show whole; a face further off is on its way out of the row. */
  whole: 3,
  idleMs: 5000,
  travelMs: 320,
  slop: 8,
  pull: 24,
} as const;

export function headerMinimum(leading: boolean, expand: boolean, switcher: boolean, compact = false) {
  // Two 4pt insets and the glass border. A compact title keeps 56pt beside the 42pt face.
  return 10 + (compact ? 98 : 108) + 44 * (1 + Number(leading) + Number(expand) + Number(switcher));
}

/** Reserve independent hit targets before fitting optional controls into the measured pane. */
export function headerSlots(width: number, leading: boolean, expand: boolean, switcher: boolean, goal: boolean, context: boolean) {
  const room = Math.floor((width - headerMinimum(leading, expand, switcher)) / 44);
  const meter = context && room > 0;
  const target = goal && room > Number(meter);
  const views = room > Number(meter) + Number(target);
  return { meter, target, views };
}

export function finishPull(open: boolean, dy: number, canceled: boolean) {
  "worklet";
  return canceled ? open : open ? dy > -STRIP.pull : dy >= STRIP.pull;
}

/** The scroll offset that puts the bot at `index` in the middle of the row. */
export const offsetOf = (index: number) => {
  "worklet";
  return Math.max(0, index) * STRIP.slot;
};

/** The bot in the middle of the row at a scroll offset. */
export const indexAt = (offset: number, count: number) => {
  "worklet";
  return count <= 0 ? 0 : Math.max(0, Math.min(count - 1, Math.round(offset / STRIP.slot)));
};

/**
 * The room at each end of the row's content, so that the first and the last bot can reach the
 * middle too. With it, `offsetOf` is right whatever the row's width.
 */
export const edgeRoom = (width: number) => {
  "worklet";
  return Math.max(0, (width - STRIP.slot) / 2);
};

/** How many slots a bot is from the middle of the row at a scroll offset: 0 for the bot on show, negative before it. */
export const slotsAway = (index: number, offset: number) => {
  "worklet";
  return (index * STRIP.slot - offset) / STRIP.slot;
};

/** How far a bot stands aside for the large face: nothing in the middle, all of `push` from one slot away on. */
export const pushOf = (away: number) => {
  "worklet";
  return Math.max(-1, Math.min(1, away)) * STRIP.push;
};

/** Where a bot's middle is in the row's own frame, at a scroll offset. */
export const middleOf = (index: number, offset: number, width: number) => {
  "worklet";
  return edgeRoom(width) + index * STRIP.slot + STRIP.slot / 2 - offset + pushOf(slotsAway(index, offset));
};

/** How large a face is drawn, as a share of the large one: 1 in the middle, the small size from one slot away on. */
export const faceScale = (away: number, size: number = STRIP.face) => {
  "worklet";
  const near = 1 - Math.min(1, Math.abs(away));
  return STRIP.small / size + (1 - STRIP.small / size) * near;
};

/**
 * How much of a face shows. The row has nothing behind it but the chat, so a face is never seen
 * through: every face in view is whole, and size alone says which bot is on show. Only a face
 * leaving at the row's end fades, over its last slot, so it does not pop out at the edge.
 */
export const faceShown = (away: number) => {
  "worklet";
  const off = Math.abs(away);
  if (off <= STRIP.whole) return 1;
  return Math.max(0, 1 - (off - STRIP.whole));
};

/**
 * The gap between the safe area's top and the row, kept as small as is safe (Guardrail 3, more chat
 * on screen). The safe area already clears the Dynamic Island (59 pt) and the notch (47 to 50 pt);
 * a status bar with nothing in it (Android, 24 to 48 pt; an iPhone on its side, 0) needs 2 pt so a
 * face's ring never touches the clock. A window with no top inset at all (a page in a sheet, iPad
 * Split View) keeps 4 pt so the row is not flush with the edge.
 */
export function rowTopGap(top: number): number {
  return top <= 0 ? 4 : 2;
}

/** Where the row begins: the safe area's top, and the gap. */
export const rowTop = (top: number) => top + rowTopGap(top);

export type FrostSpan = {
  /** Strong blur reaches from the screen's edge to this many points in. */
  whole: number;
  /** Progressive blur fades out completely by this many points in from the screen's edge. */
  end: number;
};

/**
 * The frost under the floating bottom chrome (composer + optional quiet status line), `chrome`
 * points tall: strong blur behind the chrome and a tight feather that finishes just past its top
 * edge so scroll-to-latest and readable chat lines above remain sharp.
 */
export function frostUnder(chrome: number): FrostSpan {
  if (chrome <= 0) return { whole: 0, end: 0 };
  return { whole: Math.max(0, chrome - 22), end: chrome + 4 };
}
