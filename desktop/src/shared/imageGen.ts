// Image generation in a chat, as plain rules shared with the phone (mobile re-exports this file):
// what one generation a bot started looks like on the wire ("image-gen-v1", `Run.images`), which
// state its item shows, its aspect ratio and grid, and its words. No React, DOM or native APIs.
//
// The item sits where the bot called the tool. While the image is made it is a placeholder at the
// image's own aspect ratio with the loading grid in it; when the image is ready it takes the
// grid's place in the same box; when it fails, plain words take the grid's place. A generation
// whose turn is over but which never finished (the app quit, the turn was stopped) reads as
// interrupted or stopped, never as a grid that runs forever.

export const IMAGE_GEN_CAPABILITY = "image-gen-v1";
/** The shapes a person or a bot can ask for. Every adapter maps them to its own sizes. */
export const IMAGE_ASPECTS = ["1:1", "3:2", "2:3", "16:9", "9:16"] as const;
export type ImageAspect = (typeof IMAGE_ASPECTS)[number];
/** The most images one call makes. */
export const MAX_IMAGES = 4;

export type ImageGenFailureKind = "refused" | "setup" | "provider" | "timeout" | "stopped" | "interrupted" | "invalid";
export type ImageGenImage = { path: string; width?: number; height?: number; mime?: string; size?: number };
/** One generation a bot started, kept on its run (`Run.images`), in the order they started. */
export type ImageGen = {
  id: string;
  /** When it started (ms): where the item sits in the turn. */
  at: number;
  prompt: string;
  status: "working" | "done" | "failed";
  /** The asked shape, as two numbers (3 and 2 for 3:2). The item keeps this shape in every state. */
  width: number;
  height: number;
  /** How many images were asked for (1 to MAX_IMAGES). */
  count: number;
  /** The provider's name as shown ("OpenAI", "fal") and the model, when known. */
  provider?: string;
  model?: string;
  /** The provider's own progress, short ("In queue · 2 ahead", "Making the image"), and a share from 0 to 1 when it gives one. */
  progress?: string;
  percent?: number;
  images?: ImageGenImage[];
  failure?: { kind: ImageGenFailureKind | string; detail?: string };
  finished?: number;
  /** It was asked to change pictures the bot gave it, not to start from nothing. */
  edit?: boolean;
  /** "Try again" is making it again after its turn ended: "working" here is not cut off. */
  again?: boolean;
};

export type ImageGenView = {
  state: "working" | "done" | "failed";
  /** Width over height of one tile. */
  aspect: number;
  tiles: number;
  columns: number;
  /** The prompt, shortened, shown with the item. */
  caption: string;
  progress?: string;
  percent?: number;
  images: ImageGenImage[];
  /** A failure's plain words, and the provider's own short message. */
  title?: string;
  detail?: string;
  /** "Try again" is offered. */
  retry: boolean;
  /** The failure is fixed in settings: the item offers to open them. */
  settings?: boolean;
  /** The loading grid moves (never with reduced motion, never when not working). */
  animate: boolean;
  /** What a screen reader hears: the prompt is a finished image's description. */
  label: string;
};

const FAILURE_WORDS: Record<ImageGenFailureKind, string> = {
  refused: "Refused for its content",
  setup: "Image making isn't set up",
  provider: "The image service failed",
  timeout: "Timed out",
  stopped: "Stopped",
  interrupted: "Interrupted",
  invalid: "The service sent something that isn't a picture",
};
/** Trying the same thing again can work after these; a refusal needs another prompt, and set-up needs settings. */
const RETRIES = new Set<string>(["provider", "timeout", "stopped", "interrupted", "invalid"]);

/** Width over height, kept between 1:3 and 3:1; anything unusable is square. */
export function aspectOf(width: number | undefined, height: number | undefined): number {
  const ratio = Number(width) / Number(height);
  if (!Number.isFinite(ratio) || ratio <= 0) return 1;
  return Math.min(3, Math.max(1 / 3, ratio));
}

/** The prompt on one line, cut at a word with an ellipsis when it is longer than `max`. */
export function shortPrompt(prompt: string, max = 140): string {
  const flat = String(prompt ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, "") + "…";
}

/** Columns for `tiles` images: one row up to three, two by two for four. */
const columnsFor = (tiles: number) => (tiles <= 3 ? tiles : 2);

/**
 * What one generation's item shows now. `runWorking` says its turn is still under way: a
 * generation still "working" in a turn that is over was cut off, and reads as interrupted (or
 * stopped, when the turn was stopped).
 */
export function imageGenView(job: ImageGen, { runWorking, runEnding, reducedMotion }: { runWorking: boolean; runEnding?: string; reducedMotion: boolean }): ImageGenView {
  const caption = shortPrompt(job.prompt);
  const asked = Math.max(1, Math.min(MAX_IMAGES, Math.floor(Number(job.count) || 1)));
  const aspect = aspectOf(job.width, job.height);
  const images = job.status === "done" ? (job.images ?? []).slice(0, MAX_IMAGES) : [];
  const cutOff = job.status === "working" && !runWorking && !job.again;
  const state: ImageGenView["state"] = cutOff ? "failed" : job.status === "done" && images.length ? "done" : job.status === "working" ? "working" : "failed";
  const tiles = state === "done" ? images.length : asked;
  const base = { aspect, tiles, columns: columnsFor(tiles), caption, images };
  if (state === "working")
    return { ...base, state, retry: false, animate: !reducedMotion, label: "Making an image: " + caption, ...(job.progress && { progress: job.progress }), ...(typeof job.percent === "number" && Number.isFinite(job.percent) && { percent: Math.min(1, Math.max(0, job.percent)) }) };
  if (state === "done") return { ...base, state, retry: false, animate: false, label: caption };
  const kind = cutOff ? (runEnding === "stopped" ? "stopped" : "interrupted") : job.status === "done" ? "invalid" : String(job.failure?.kind ?? "provider");
  const known = Object.hasOwn(FAILURE_WORDS, kind) ? (kind as ImageGenFailureKind) : "provider";
  const title = FAILURE_WORDS[known];
  const detail = !cutOff && job.failure?.detail ? String(job.failure.detail) : undefined;
  return { ...base, images: [], state, title, ...(detail && { detail }), retry: RETRIES.has(known), ...(known === "setup" && { settings: true }), animate: false, label: title + ": " + caption };
}

/**
 * The item's size in a space `room` wide: tiles share the width with `gap` between them and keep
 * their aspect; a grid taller than `maxHeight` is made narrower rather than cut.
 */
export function imageGenLayout(view: Pick<ImageGenView, "tiles" | "columns" | "aspect">, room: number, { gap, maxHeight }: { gap: number; maxHeight: number }) {
  const columns = Math.max(1, view.columns);
  const rows = Math.max(1, Math.ceil(view.tiles / columns));
  if (!(room > 0)) return { width: 0, height: 0, tileWidth: 0, tileHeight: 0, rows, columns };
  let tileWidth = (room - gap * (columns - 1)) / columns;
  let tileHeight = tileWidth / view.aspect;
  let height = tileHeight * rows + gap * (rows - 1);
  if (height > maxHeight) {
    tileHeight = (maxHeight - gap * (rows - 1)) / rows;
    tileWidth = tileHeight * view.aspect;
    height = maxHeight;
  }
  const round = (n: number) => Math.round(n * 100) / 100;
  return { width: round(tileWidth * columns + gap * (columns - 1)), height: round(height), tileWidth: round(tileWidth), tileHeight: round(tileHeight), rows, columns };
}

// ── Settings (Settings › Advanced › Image generation, the same on both apps) ─────────────────────

export type ImageProviderId = "openai" | "chatgpt" | "foundry" | "gemini" | "fal" | "compatible" | "a1111" | "comfyui";
export type ImageProviderStatus = {
  id: ImageProviderId;
  name: string;
  /** "own": a key kept for it here; "optional": a key only if its server needs one; "reuse": another provider's sign-in or key; false: none. */
  key: "own" | "optional" | "reuse" | false;
  /** Whose sign-in or key it uses: "codex" (the ChatGPT subscription) or "foundry" (Azure Foundry's model provider). */
  reuses?: "codex" | "foundry";
  hasKey?: boolean;
  /** Its address as set ("" when it uses where it starts, `serverDefault`). Only providers that have one. */
  server?: string;
  serverDefault?: string;
  model: string;
  models: string[];
  fixedModel: boolean;
  modelRequired: boolean;
  edits: boolean;
  keyUrl?: string;
  ready: boolean;
  needs?: string;
};
export type ImageSettings = {
  provider: ImageProviderId | null;
  aspect: ImageAspect;
  foundryRoute: "auto" | "images" | "mai";
  aspects: ImageAspect[];
  ready: boolean;
  needs?: string;
  providers: ImageProviderStatus[];
};
export type ImageSettingsPatch = {
  provider?: ImageProviderId | null;
  aspect?: ImageAspect;
  models?: Partial<Record<ImageProviderId, string | null>>;
  servers?: Partial<Record<"compatible" | "a1111" | "comfyui", string | null>>;
  foundryRoute?: "auto" | "images" | "mai";
};
export type ImageTestResult =
  | { ok: true; provider: string; model?: string; ms: number; image: { mime: string; width?: number; height?: number; size: number; base64?: string } }
  | { ok: false; failure: { kind: ImageGenFailureKind | string; message: string; detail?: string } };

export const IMAGE_ASPECT_NAMES: Record<ImageAspect, string> = { "1:1": "Square", "3:2": "Landscape", "2:3": "Portrait", "16:9": "Wide", "9:16": "Tall" };

/** A provider's line under its name in settings: what it uses, and what it still needs. */
export function imageProviderLine(p: ImageProviderStatus): string {
  if (!p.ready) return p.needs ?? "Not set up";
  if (p.reuses === "codex") return "Uses your ChatGPT sign-in";
  if (p.reuses === "foundry") return "Uses your Azure Foundry provider";
  if (p.server !== undefined) return p.server || p.serverDefault || "Ready";
  return p.model ? "Ready · " + p.model : "Ready";
}

/** What "Make a test image" says in place, in a line. */
export function imageTestLine(result: ImageTestResult): string {
  if (result.ok) return "Made with " + result.provider + (result.model ? " (" + result.model + ")" : "") + " in " + Math.max(0.1, Math.round(result.ms / 100) / 10) + " s";
  return result.failure.message + (result.failure.detail ? " " + result.failure.detail : "");
}
