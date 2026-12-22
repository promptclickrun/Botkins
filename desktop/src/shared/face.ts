// Face (desktop src/face, phone src/features/face): Home is the roster of the person's bots, and
// opening a face goes straight into that bot's Main chat (Botkins Face design kit 1.0,
// source/tokens.json and source/motion.json). Shared by both apps and pure: colors, status words,
// the roster's arrangement and the motion timings, with no React, DOM or native APIs.

/** The kit's band color and dark ink for each of the six supplied characters, in Original colors. */
export const FACE_BANDS: Readonly<Record<string, { fill: string; ink: string }>> = {
  mallow: { fill: "#ff9dbd", ink: "#3a0f22" },
  orbit: { fill: "#7ba6ff", ink: "#0a1738" },
  clover: { fill: "#56cf86", ink: "#0b2c18" },
  wisp: { fill: "#b09aff", ink: "#1b0d42" },
  ripple: { fill: "#3fcac6", ink: "#052f2e" },
  dune: { fill: "#ffc658", ink: "#3b2300" },
};

/** Timings in milliseconds and the default ease, from motion.json. */
export const FACE_MOTION = {
  press: 100,
  bubble: 180,
  panel: 320,
  selection: 260,
  home: 480,
  reverse: 400,
  switch: 300,
  check: 180,
  finish: 260,
  fold: 380,
  reduced: 100,
  ease: "cubic-bezier(.2,.8,.22,1)",
  /** The same curve for the phone. */
  bezier: [0.2, 0.8, 0.22, 1],
  /** Holding a band this long opens the bot's profile instead of its chat. */
  hold: 460,
  /** Moving the pointer further than this cancels a hold. */
  slop: 9,
} as const;

/* ------------------------------------------------------------------ color */

type RGB = [number, number, number];

export function hexToRgb(hex: string): RGB | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
}

export function rgbToHex([r, g, b]: RGB): string {
  return "#" + [r, g, b].map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("");
}

function rgbToHsl([r, g, b]: RGB): [number, number, number] {
  const [R, G, B] = [r / 255, g / 255, b / 255];
  const max = Math.max(R, G, B), min = Math.min(R, G, B);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === R ? (G - B) / d + (G < B ? 6 : 0) : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  return [h * 60, s, l];
}

function hslToRgb(h: number, s: number, l: number): RGB {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

function luminance([r, g, b]: RGB): number {
  const c = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
}

/** WCAG contrast ratio between two hex colors (1 to 21). */
export function contrast(a: string, b: string): number {
  const x = hexToRgb(a), y = hexToRgb(b);
  if (!x || !y) return 1;
  const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
}

/** `a` mixed with `b`; `amount` is b's share from 0 to 1. */
export function mix(a: string, b: string, amount: number): string {
  const x = hexToRgb(a) ?? [0, 0, 0], y = hexToRgb(b) ?? [0, 0, 0];
  return rgbToHex(x.map((v, i) => v + (y[i] - v) * amount) as RGB);
}

export type FaceColors = {
  /** The band behind the face on Home, and the accent that follows the bot into its chat. */
  fill: string;
  /** Text and marks on the band: at least 4.5:1 against it. */
  ink: string;
  /** The chat's ambient wash in light mode: about 11% of the accent in white. */
  wash: string;
  /** The same in dark mode: about 6% of the accent in #100f16. */
  washDark: string;
  /** A selection or a quiet filled control: about half the accent. */
  soft: string;
};

/** A dark ink in the band's own hue, darkened until it reads at 4.5:1 or better. */
function inkFor(fill: string): string {
  const rgb = hexToRgb(fill) ?? [128, 128, 128];
  const [h, s] = rgbToHsl(rgb);
  const sat = s < 0.08 ? 0 : Math.min(0.75, Math.max(0.35, s));
  for (let l = 0.16; l >= 0.04; l -= 0.02) {
    const ink = rgbToHex(hslToRgb(h, sat, l));
    if (contrast(ink, fill) >= 4.5) return ink;
  }
  return "#111111";
}

/**
 * The band for a bot. The six supplied characters in their Original colors keep the kit's pairs.
 * Any other look takes its own primary color (its shell) and lifts it into the same bright,
 * friendly range, so a custom bot still reads as part of the same family.
 */
export function faceColors(look: { head: string; palette: string }, shell: string): FaceColors {
  const kit = look.palette === "original" ? FACE_BANDS[look.head] : undefined;
  let fill = kit?.fill;
  if (!fill) {
    const rgb = hexToRgb(shell) ?? [180, 84, 50];
    const [h, s] = rgbToHsl(rgb);
    // A gray look stays gray rather than taking an invented hue.
    fill = s < 0.08 ? rgbToHex(hslToRgb(h, 0.04, 0.78)) : rgbToHex(hslToRgb(h, Math.min(0.92, Math.max(0.62, s + 0.25)), 0.72));
  }
  const ink = kit?.ink ?? inkFor(fill);
  return { fill, ink, wash: mix("#ffffff", fill, 0.11), washDark: mix("#100f16", fill, 0.06), soft: mix("#ffffff", fill, 0.5) };
}

/* ------------------------------------------------------------------ status */

export type FaceActivity =
  | "idle" | "listening" | "thinking" | "planning" | "browsing" | "coding" | "working" | "needs-input" | "retrying"
  | "completed" | "error" | "like" | "love" | "laugh" | "sad" | "waiting" | "pending" | "talking" | "happy" | "sleeping" | "wave";

const BUSY_WORDS: Partial<Record<FaceActivity, string>> = {
  talking: "Writing",
  listening: "Listening",
  thinking: "Thinking",
  planning: "Planning",
  browsing: "Looking things up",
  coding: "Coding",
  working: "Working",
  retrying: "Trying again",
  pending: "Waiting on something",
};

/** Asleep after this long without a message in any of the bot's chats. */
export const ASLEEP_AFTER_MS = 12 * 60 * 60 * 1000;

export type FaceStatus = { label: string; tone: "needs" | "busy" | "answer" | "free" | "asleep" };

/**
 * One short state under a bot's name. A decision outranks work, work outranks an unread answer,
 * and a bot with nothing going on is Free, or Asleep once it has been quiet for half a day since
 * its last chat.
 */
export function faceStatus(activity: FaceActivity, unread: number, lastActive: number | undefined, now: number): FaceStatus {
  if (activity === "waiting" || activity === "needs-input") return { label: "Needs you", tone: "needs" };
  const busy = BUSY_WORDS[activity];
  if (busy) return { label: busy, tone: "busy" };
  if (unread > 0) return { label: unread === 1 ? "Has an answer" : unread + " new answers", tone: "answer" };
  if (activity === "error") return { label: "Something went wrong", tone: "needs" };
  // A bot nobody has talked to yet is new, not asleep: it greets the person at the end of setup.
  if (lastActive !== undefined && now - lastActive >= ASLEEP_AFTER_MS) return { label: "Asleep", tone: "asleep" };
  return { label: "Free", tone: "free" };
}

/** The pose a still face holds on Home: an asleep bot dozes; everyone else holds their state. */
export function homePose(activity: FaceActivity, status: FaceStatus): FaceActivity {
  return status.tone === "asleep" && activity === "idle" ? "sleeping" : activity;
}

/* ------------------------------------------------------------------ roster */

/**
 * How Home arranges the roster. `rows` stacks groups top to bottom, each a row of cells side by side;
 * `columns` places groups left to right, each a column of cells. `grow` is a group's share of the
 * stacking axis. The order of ids is always the person's roster order, so focus, reading and the
 * screen reader traverse one stable list whatever the arrangement.
 */
export type RosterPlan = {
  kind: "solo" | "stack" | "portrait" | "field" | "wide" | "many";
  axis: "rows" | "columns";
  groups: { ids: string[]; grow: number }[];
  /** True when the roster is taller or wider than the window and scrolls. */
  scrolls: boolean;
};

/** Relative weights for a phone-like stack of four to six bands (spec page 26). */
const STACK_WEIGHTS = [276, 152, 128, 108, 94, 86];
/** No band is shorter than this; a longer roster scrolls instead of shrinking. */
export const BAND_MIN = 80;

/** Splits `n` cells into `columns` columns, earlier columns taking fewer when it doesn't divide. */
function spread(ids: string[], columns: number): string[][] {
  const out: string[][] = [];
  let at = 0;
  for (let c = 0; c < columns; c++) {
    const take = Math.floor((ids.length - at) / (columns - c));
    out.push(ids.slice(at, at + take));
    at += take;
  }
  return out;
}

export function rosterPlan(ids: string[], width: number, height: number): RosterPlan {
  const n = ids.length;
  if (n <= 1) return { kind: "solo", axis: "rows", groups: n ? [{ ids, grow: 1 }] : [], scrolls: false };
  const aspect = width / Math.max(1, height);
  const [hero, ...rest] = ids;
  // A phone-width window: one band per bot, the primary largest.
  if (width < 480) {
    const groups = ids.map((id, i) => ({ ids: [id], grow: STACK_WEIGHTS[Math.min(i, STACK_WEIGHTS.length - 1)] }));
    return { kind: "stack", axis: "rows", groups, scrolls: n * BAND_MIN > height || n > 6 };
  }
  // A short, wide window (a folded landscape or a squat desktop window): a field of compact faces.
  if (height < 520 && aspect > 1.45) {
    const perRow = Math.max(3, Math.ceil(n / 2));
    const groups: RosterPlan["groups"] = [];
    for (let i = 0; i < n; i += perRow) groups.push({ ids: ids.slice(i, i + perRow), grow: 1 });
    return { kind: "field", axis: "rows", groups, scrolls: groups.length * BAND_MIN * 1.6 > height };
  }
  // A big roster: the primary, then a scrolling field of everyone else in their order.
  if (rest.length > 8) {
    const perRow = Math.max(2, Math.min(5, Math.floor(width / 240)));
    const groups: RosterPlan["groups"] = [{ ids: [hero], grow: 2 }];
    for (let i = 0; i < rest.length; i += perRow) groups.push({ ids: rest.slice(i, i + perRow), grow: 1 });
    return { kind: "many", axis: "rows", groups, scrolls: true };
  }
  // Portrait or compact: a generous primary, supporting faces in pairs, an odd one full width.
  if (aspect < 1.12) {
    const groups: RosterPlan["groups"] = [{ ids: [hero], grow: rest.length > 2 ? 1.75 : 1.4 }];
    for (let i = 0; i < rest.length; i += 2) groups.push({ ids: rest.slice(i, i + 2), grow: 1 });
    return { kind: "portrait", axis: "rows", groups, scrolls: false };
  }
  // Landscape and desktop: a hero column and unequal supporting columns, never an empty cell.
  const columns = rest.length <= 2 ? 1 : Math.min(3, Math.ceil(rest.length / 3));
  const groups = [{ ids: [hero], grow: rest.length <= 2 ? 1.15 : 1.3 }, ...spread(rest, columns).map((g) => ({ ids: g, grow: 1 }))];
  return { kind: "wide", axis: "columns", groups, scrolls: false };
}

/** The display size of a bot's name on its band, from the band's short side (spec: 34 to 86). */
export function nameSize(shortSide: number, primary: boolean): number {
  const size = primary ? shortSide * 0.16 : shortSide * 0.19;
  return Math.round(Math.min(primary ? 112 : 64, Math.max(primary ? 40 : 22, size)));
}

/** The widths of a wide character and of an ordinary one in Face's display type, in ems. */
const WIDE_CHAR = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uff60]|\p{Extended_Pictographic}/u;
const CHAR_EMS = 0.6;

/**
 * How wide a name's longest word is, in ems. A name wraps between words, so this is what its size has
 * to fit; characters that can break anywhere, such as Chinese, count four at a time.
 */
export function wordEms(name: string): number {
  return Math.max(1, ...name.split(/\s+/).map((word) => {
    const chars = [...word];
    const wide = chars.filter((c) => WIDE_CHAR.test(c)).length;
    return Math.min(4, wide) + (chars.length - wide) * CHAR_EMS;
  }));
}

/* ------------------------------------------------------------------ model mark */

/** Who makes a model. `mark` is a key of providerMarks; a maker without one gets a generic mark and its name. */
export type ModelMaker = { name: string; mark?: string };
const MAKERS: readonly [RegExp, ModelMaker][] = [
  [/claude|anthropic|(^|[^a-z])(opus|sonnet|haiku|fable)/, { name: "Anthropic", mark: "claude" }],
  // Before OpenAI and Meta: "deepseek-r1-distill-llama" is DeepSeek's.
  [/deepseek/, { name: "DeepSeek" }],
  [/(^|[^a-z])(gpt|o[1-9]|codex|chatgpt|openai)/, { name: "OpenAI", mark: "codex" }],
  [/grok|(^|[^a-z])(xai|x-ai)([^a-z]|$)/, { name: "xAI", mark: "grok" }],
  [/gemini|gemma|(^|[^a-z])google/, { name: "Google" }],
  [/llama|(^|[^a-z])meta/, { name: "Meta" }],
  [/mistral|mixtral|codestral|devstral|magistral/, { name: "Mistral AI" }],
  [/qwen|qwq/, { name: "Alibaba" }],
  [/kimi|moonshot/, { name: "Moonshot AI" }],
  [/(^|[^a-z])(glm|zai|z-ai)/, { name: "Z.ai" }],
  [/minimax/, { name: "MiniMax" }],
  [/nemotron|nvidia/, { name: "NVIDIA" }],
  [/(^|[^a-z])(phi|mai)-|microsoft/, { name: "Microsoft" }],
  [/(^|[^a-z])composer-/, { name: "Cursor", mark: "cursor" }],
];

/**
 * The maker of a model, never the plan or provider paying for it: Gemini through Copilot is Google's.
 * Undefined when the name says nothing of its maker ("auto", a deployment's own name).
 */
export function modelMaker(model: string | undefined, provider?: string): ModelMaker | undefined {
  // Botkins Router is Botkins' own: it has no maker until it picks a model.
  if (provider === "botkins-router") return { name: "Botkins Router", mark: "botkins" };
  const name = (model ?? "").toLowerCase();
  return MAKERS.find(([words]) => words.test(name))?.[1];
}

/** The mark of a model's maker, or undefined when it has none: draw a labeled generic mark then (ModelMark on each app). */
export const modelFamily = (model: string | undefined, provider?: string): string | undefined => modelMaker(model, provider)?.mark;

/* ------------------------------------------------------------------ todos */

type Todo = { status: string };
const closedTodo = (todo: Todo) => todo.status === "done" || todo.status === "cancelled" || todo.status === "failed";

/**
 * The todos a profile shows, by the chat's own rule (desktop/link/session-todos sessionTodos): a turn
 * keeps its last list, and only an unfinished list carries forward. Kept here because the renderer
 * may not import host code (scripts/check-layer-imports.mjs).
 */
export function profileTodos<T extends Todo>(current: T[] | undefined, previous: T[] | undefined): T[] {
  return current ?? (previous?.some((todo) => !closedTodo(todo)) ? previous : undefined) ?? [];
}
