// Types for cards.mjs, for the phone's TypeScript (src/state/cards.ts) and the tests.
export const CARD_LINGER_MS: number;
export const CARD_HEARTBEAT_MS: number;
export const CARD_CHATS: number;
export const SEALED_MAX: number;
export const ALL_SEALED_MAX: number;
export const ALL_CARD: "all";
export const CARD_AAD: string;
export const CARD_STATUS_GAP_MS: number;
export const CARD_PAYLOAD_MAX: number;
export const CARD_ENVELOPE: number;
export const ROW_TITLE_MAX: number;
export const ROW_STATUS_MAX: number;
export const BOT_NAME_MAX: number;
export const CHOICE_MAX: number;
export const DANGER: RegExp;

export type CardPhase = "needs-you" | "thinking" | "working" | "done" | "failed";
export type CardAsk = "approve" | "risky" | "question" | "open";
/** A Botkin's look, as a card carries it. */
export type CardLook = { head: string; palette?: string; eyes?: string; colors?: string[] };
/**
 * One chat on a card, as Apple sees it. On the card for all Botkins it also names its Botkin
 * (`bot`, display `name` clipped to BOT_NAME_MAX) and, when the computer has it, the Botkin's look.
 */
export type CardChat = { id: string; phase: CardPhase; steps: number; startedAt: number; finishedAt?: number; provider?: string; ask?: CardAsk; bot?: string; name?: string; head?: string; palette?: string; eyes?: string; colors?: string[] };
/** A card's state as Apple sees it (docs/live-cards.md, section 4). `sealed` is added when it is sent. */
export type CardState = {
  v: 1;
  phase: CardPhase;
  label: string;
  steps: number;
  startedAt: number;
  finishedAt?: number;
  chats: CardChat[];
  more: number;
  /** The chats at work on the whole card, the ones in `more` too. */
  working: number;
  /** The chats that need the person on the whole card. */
  asking: number;
  /** The distinct Botkins of the chats at work. */
  botkins: number;
  stopped?: number;
  previewsOff?: true;
  sealed?: string;
};
/** A request as a card and a notification carry it (sealed). */
export type AskDetail = { id: string; k: string; t: string; p?: string; ch?: string[]; rm?: true; free?: true; x?: true };
export type CardStep = { k: string; l: string; d: 0 | 1 | 2; at?: number };
/** What only the phone sees of one chat (docs/live-cards.md, section 5). */
export type CardDetailChat = { id: string; t: string; l: string; b?: string; m?: string; s?: CardStep[]; th?: string; r?: string; q?: AskDetail };
export type CardDetail = { c: CardDetailChat[] };
export type Card = { state: CardState; detail: CardDetail | null; relevance: number; expires: number | null };

/** The parts of a computer's state a card reads. */
export type CardWorld = {
  bots?: { id: string; name?: string; model?: { provider?: string; model?: string } }[];
  chats?: { id: string; botId: string; botIds?: string[]; temporary?: boolean; panelId?: string; title: string; model?: { provider?: string; model?: string }; last?: CardMessage; messages?: CardMessage[] }[];
  runs?: { id: string; chatId: string; status: string; time: number; finished?: number; detail?: string; ending?: string; scheduleId?: number | null; trigger?: string; panelId?: string; taskId?: string; todos?: { title?: string; status?: string }[]; stepCount?: number; steps?: { name: string; label?: string; status: string; started?: number }[] }[];
  /** The Task Board's tasks: a task's title names a row whose chat has none. */
  tasks?: { id: string; title?: string; chatId?: string; threadChatId?: string }[];
  requests?: { id: string; chatId: string; kind: string; dispatch?: true; title: string; label?: string; preview?: string; choices?: string[]; freeform?: boolean; remember?: string }[];
  streams?: Record<string, unknown>;
  thinking?: Record<string, string | undefined>;
  intents?: Record<string, string | undefined>;
  /** The chats whose turn the computer runs now (the phone's `live.active`). */
  active?: string[];
  settings?: { model?: { provider?: string; model?: string } };
};

type CardMessage = { role: string; text: string; interim?: boolean; runId?: string };
export function firstLine(text: unknown): string;
export function latestThought(text: unknown, max?: number): string;
export function stepKind(name: unknown): string;
export function looksDangerous(request: { preview?: string; label?: string; title?: string } | undefined): boolean;
export function askOf(request: CardWorld["requests"] extends (infer R)[] | undefined ? R | undefined : never): CardAsk | undefined;
export function askDetail(request: NonNullable<CardWorld["requests"]>[number]): AskDetail;
export function endedWord(run: { status: string; detail?: string; ending?: string }): string;
export function lastBeat(run: { time: number; steps?: { started?: number; finished?: number }[] } | undefined): number;
export function graphemes(text: unknown): string[];
export function clipText(text: unknown, max: number): string;
export function rowTitle(chat: { title?: string } | undefined, botName: string | undefined, taskTitle?: string): string;
export function taskTitleOf(state: CardWorld, chat: { id: string } | undefined, run: { taskId?: string } | undefined): string;
export function stepWords(step: { name?: string; label?: string } | undefined): string;
export function defaultLook(botId: string): { head: string; palette: string };
export function sealedLength(detail: unknown): number;
export function cardMarks(state: { chats: { id: string; phase: string }[]; more?: number }, detail?: { c: { id: string; t: string }[] } | null): string;
export function cardRows(state: CardWorld, botId: string | null, options?: { now?: number; linger?: number; heartbeat?: number; visible?: (chat: any) => boolean }): any[];
export function nextExpiry(rows: any[], linger?: number): number | null;
/** A Botkin's card, or the card for all Botkins when `botId` is null. */
export function botCard(
  state: CardWorld,
  botId: string | null,
  options?: { previews?: boolean; now?: number; linger?: number; heartbeat?: number; visible?: (chat: any) => boolean; reply?: (chat: any, run: any) => string | undefined; look?: (botId: string) => CardLook | undefined },
): Card | null;
export function cardOver(state: CardState | null | undefined): boolean;
