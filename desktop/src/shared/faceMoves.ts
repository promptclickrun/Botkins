// What a face does on Face Home, on both apps (Face spec page 38). A face is still, blinks now and
// then, and makes one small movement that says what its bot is doing, with a rest after each. A
// waiting bot looks at you, and a sleeping one doesn't move at all. The larger choreography in
// avatarEngine.ts stays for a bot's own page and for reactions.
//
// Each movement is one short animation started by a timer (avatarRest.ts schedulePasses), so between
// them there is no frame loop, and a face that can't be seen has no timer.
import type { FaceActivity } from "./face.ts";

/** A point of a movement: how far through it is, then the offsets in the avatar's 256-unit drawing. */
export type EyePoint = readonly [at: number, x: number, y: number, open: number];
export type HeadPoint = readonly [at: number, y: number, degrees: number];
export type FaceMove = {
  /** From the start of one movement to the start of the next, in milliseconds. */
  every: number;
  duration: number;
  eyes: readonly EyePoint[];
  head: readonly HeadPoint[];
};

/** Reading: the eyes follow a line, then the next. */
const READ: FaceMove = {
  every: 5600, duration: 2400,
  eyes: [[0, 0, 0, 1], [0.15, -6, 3, 1], [0.45, 6, 3, 1], [0.55, -6, 5, 1], [0.85, 6, 5, 1], [1, 0, 0, 1]],
  head: [[0, 0, 0], [0.5, 1, 0.6], [1, 0, 0]],
};
/** Thinking: a glance up and away. */
const THINK: FaceMove = {
  every: 5200, duration: 2200,
  eyes: [[0, 0, 0, 1], [0.2, 6, -9, 1], [0.75, 7, -9, 1], [1, 0, 0, 1]],
  head: [[0, 0, 0], [0.25, -1.5, 1.6], [0.75, -1.5, 1.6], [1, 0, 0]],
};
/** Working: the eyes narrow on the task. */
const FOCUS: FaceMove = {
  every: 4600, duration: 1600,
  eyes: [[0, 0, 0, 1], [0.25, 0, 5, 0.78], [0.75, 0, 5, 0.78], [1, 0, 0, 1]],
  head: [[0, 0, 0], [0.3, 2.5, 0], [0.7, 2.5, 0], [1, 0, 0]],
};
/** Writing: a small nod along with the words. */
const WRITE: FaceMove = {
  every: 3800, duration: 1300,
  eyes: [[0, 0, 0, 1], [0.3, -4, 4, 1], [0.8, 5, 4, 1], [1, 0, 0, 1]],
  head: [[0, 0, 0], [0.25, 2, -0.8], [0.6, 0.5, 0.8], [1, 0, 0]],
};

const MOVES: Partial<Record<FaceActivity, FaceMove>> = {
  browsing: READ, listening: READ,
  thinking: THINK, planning: THINK,
  working: FOCUS, coding: FOCUS, retrying: FOCUS,
  talking: WRITE,
};

/** The movement for what a bot is doing. None: it only blinks, or with `faceBlinks` false, nothing. */
export const faceMove = (state: FaceActivity): FaceMove | undefined => MOVES[state];
export const faceBlinks = (state: FaceActivity) => state !== "sleeping";
/** Whether finishing this deserves the brief smile. */
export const faceBusy = (state: FaceActivity) => state in MOVES && state !== "listening";
/** How long a face smiles when its bot finishes while you watch. */
export const SMILE_MS = 1600;
/** When a face's first movement comes: soon, and not all together. */
export const firstMove = (move: FaceMove, seed: number) => 500 + (seed % 1000) * (move.every - 1500) / 1000;
