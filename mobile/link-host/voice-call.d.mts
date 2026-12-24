export const VOICE_CALL: "voice-call-v1";
export type CallTool = { name: string; description: string; parameters: Record<string, unknown> };
export const BOT_STATUS: CallTool;
export const STOP_BOT: CallTool;
export const CALL_TOOLS: CallTool[];
export const SPOKEN_REPLY: number;
export const UPDATE: string;
export function isUpdate(text: unknown): boolean;
export function askWaitMs(provider: unknown): number;
export function speakable(text: unknown): string;
export function sentenceEnd(text: string, max: number): number;
export function cutForSpeech(text: unknown, max?: number): string;
export function isStatusQuestion(text: unknown): boolean;
export function isStopRequest(text: unknown): boolean;

export type CallRun = { id: string; status: string; title?: string; time?: number; detail?: string; childOf?: string; silent?: boolean; noOutput?: boolean; steps?: unknown[]; todos?: unknown[] };
export type CallMessage = { role: string; text: string; from?: unknown; voiceId?: string; clientMessageId?: string; runId?: string; steeredRunId?: string; computerSteer?: boolean; interim?: boolean; author?: { memberId?: string } };
export type CallAsk = { id: string; kind: string; title?: string; owner?: boolean };
export type CallSnapshot = {
  busy: boolean;
  run?: CallRun;
  runs: CallRun[];
  messages: CallMessage[];
  from?: number;
  asks: CallAsk[];
  queued: { id: string; text: string; voiceId?: string; clientMessageId?: string; steerFailed?: boolean }[];
  steerable?: boolean;
  intent?: string;
  todos?: unknown[];
};
export type CallState = { working: boolean; request: string; done: string[]; steps: number; kinds: string[]; now: string; said: string; asks: CallAsk[]; waiting: number };
export function asksOf(requests: unknown, chatId: string, options?: { member?: boolean }): CallAsk[];
export function snapshotOfState(
  state: unknown,
  chat: { id: string; messages?: unknown[]; todos?: unknown[] },
  options?: { member?: boolean; run?: unknown; runs?: unknown[]; messages?: unknown[]; from?: number; todos?: unknown[] },
): CallSnapshot;
export function callState(snapshot: CallSnapshot | null | undefined): CallState;
export function describeCall(snapshot: CallSnapshot | null | undefined, name?: string): string;
export function callInstructions(options: { name: string; snapshot?: CallSnapshot | null; tools?: boolean }): string[];

export type Clock = { now(): number; set(fn: () => void, ms: number): unknown; clear(timer: unknown): void };
export type SendKey = { voiceId?: string; clientMessageId?: string };
export type CallOptions = {
  read(): CallSnapshot | null;
  send(text: string, key: SendKey): Promise<{ done?: Promise<unknown>; delivery?: string } | void> | { done?: Promise<unknown>; delivery?: string } | void;
  stop(): unknown;
  tell?(text: string, about: { runId?: string; wanted(): boolean }): boolean | Promise<boolean>;
  mine?(message: CallMessage): boolean;
  name?: string;
  aloud?: boolean;
  drives?: boolean;
  waitMs?: number;
  takeMs?: number;
  settleMs?: number;
  clock?: Clock;
};
export class VoiceCall {
  constructor(options: CallOptions);
  begin(): void;
  end(): void;
  changed(): void;
  ask(request: unknown, key?: SendKey | (() => SendKey | undefined)): Promise<string>;
  status(): string;
  stopWork(): Promise<string>;
}
export class Floor {
  constructor(options?: { quietMs?: number; answerMs?: number; noiseMs?: number; stuckMs?: number; everyMs?: number; clock?: Clock });
  person(on: boolean): void;
  voice(on: boolean, restMs?: number): void;
  noise(): void;
  say(deliver: () => boolean | Promise<boolean>): Promise<boolean>;
  end(): void;
}
