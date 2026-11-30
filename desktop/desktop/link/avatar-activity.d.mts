export type AvatarExpression =
  | "idle"
  | "listening"
  | "talking"
  | "thinking"
  | "planning"
  | "browsing"
  | "coding"
  | "working"
  | "retrying"
  | "needs-input"
  | "waiting"
  | "pending"
  | "sleeping"
  | "completed"
  | "happy"
  | "error"
  | "like"
  | "love"
  | "laugh"
  | "sad"
  | "wave";

export interface LiveAvatarEmote {
  state: string;
  botId?: string;
  at: number;
  seq?: number;
  ttlMs?: number;
}

export const AVATAR_EXPRESSIONS: readonly AvatarExpression[];
export const AVATAR_EXPRESSION_SET: ReadonlySet<string>;
export const ONE_SHOT_EXPRESSIONS: ReadonlySet<string>;
export const IDLE_SLEEP_MS: number;
export const EMOTE_ONE_SHOT_TTL_MS: number;
export const EMOTE_MOOD_TTL_MS: number;

export function normalizeAvatarState(raw: unknown): AvatarExpression | null;
export function resolveA2uiAvatarState(input?: {
  expression?: unknown;
  state?: unknown;
  status?: unknown;
}): AvatarExpression;
export function emoteFromEmoji(emoji: unknown): AvatarExpression | null;
export function isGreetingText(text: unknown): boolean;
export function busyStateFromIntent(intent: unknown): AvatarExpression;
export function intentFromToolStep(toolName: unknown, label?: unknown): string;
export function requestAvatarState(requests: readonly { kind?: string }[] | undefined): "needs-input" | "waiting" | null;
export function activeEmoteState(emote: LiveAvatarEmote | undefined | null, now?: number): AvatarExpression | null;
