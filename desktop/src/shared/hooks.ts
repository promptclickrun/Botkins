// Standalone hooks ("hooks-v1", desktop/desktop/hooks.mjs) as both apps show them: the event
// names and their plain words, what each event can do, and how a run reads. Shared with the
// phone; nothing here imports outside src/shared.

export const HOOKS_CAPABILITY = "hooks-v1";
export const HOOKS_MARKET_CAPABILITY = "hooks-market-v1";

export type HookEvent =
  | "sessionStart"
  | "userPromptSubmitted"
  | "preToolUse"
  | "postToolUse"
  | "postToolUseFailure"
  | "agentStop"
  | "subagentStart"
  | "subagentStop"
  | "sessionEnd"
  | "errorOccurred";

export type HookConditions = { tools?: string[]; files?: string[] };

export type HookRunOutcome = "ok" | "failed" | "timedOut" | "error" | "skipped";

export type HookRun = {
  id: string;
  hookId: string;
  revision?: string;
  event: HookEvent;
  trigger: "event" | "test";
  started: number;
  ms: number;
  outcome: HookRunOutcome;
  chatId?: string;
  botId?: string;
  toolName?: string;
  code?: number;
  /** The end of what the command wrote to its error output, with secrets replaced by [redacted]. */
  error?: string;
  note?: string;
  /** What the hook's answer did, in plain words ("added context", "denied the call"). */
  result?: string;
};

export type Hook = {
  id: string;
  name: string;
  description?: string;
  event: HookEvent;
  command: string;
  conditions?: HookConditions;
  bots: "all" | string[];
  timeoutSec: number;
  enabled: boolean;
  revision: string;
  created: number;
  updated: number;
  by?: string;
  source?: { listing: string; version: string; commit: string };
  runCount: number;
  lastRun?: HookRun;
};

/** What a person, a bot or the command line sends to make or change a hook. */
export type HookInput = {
  name: string;
  description?: string | null;
  event: HookEvent;
  command: string;
  conditions?: HookConditions | null;
  bots?: "all" | string[];
  timeoutSec?: number;
  enabled?: boolean;
};

export type HookTestResult = { outcome: HookRunOutcome; ms: number; result?: Record<string, unknown>; error?: string; note?: string; code?: number };

export type MarketHookListing = {
  id: string;
  kind: "hook";
  name: string;
  version: string;
  summary: string;
  category?: string;
  categoryName?: string;
  keywords?: string[];
  author?: string;
  license?: string;
  marketplace: string;
  marketplaceName: string;
  commit: string;
  installed?: { id: string; version: string; enabled: boolean; bots?: "all" | string[] }[];
  update?: boolean;
};

export type MarketHookPreview = MarketHookListing & {
  hook: { name: string; description?: string; event: HookEvent; command: string; conditions?: HookConditions; timeoutSec: number };
  token: string;
};

/** The events in the order a turn meets them, each with its label and what a hook there can do. */
export const HOOK_EVENT_INFO: { id: HookEvent; label: string; about: string; tool?: true }[] = [
  { id: "sessionStart", label: "Session starts", about: "Once when a chat's session opens. Can add context before the first message." },
  { id: "userPromptSubmitted", label: "Message sent", about: "Each message to the bot. Can add context, rewrite or block the message." },
  { id: "preToolUse", label: "Before a tool runs", about: "Each tool call. Can change its arguments, ask you or deny it. Can't allow a call on its own.", tool: true },
  { id: "postToolUse", label: "After a tool runs", about: "Each tool call that worked. Can add guidance or replace the result. Good for formatters and linters.", tool: true },
  { id: "postToolUseFailure", label: "After a tool fails", about: "Each tool call that failed. Can add guidance.", tool: true },
  { id: "agentStop", label: "Bot finishes", about: "When the bot ends its turn. Can send it back to work, at most 3 times in a row.", },
  { id: "subagentStart", label: "Subagent starts", about: "When the bot starts a subagent. Can add context to its task." },
  { id: "subagentStop", label: "Subagent finishes", about: "When a subagent answers. Can rewrite its reply." },
  { id: "sessionEnd", label: "Session ends", about: "When the chat's session closes." },
  { id: "errorOccurred", label: "Model error", about: "When a model request fails. Its answer doesn't change what happens." },
];

export const isToolEvent = (event: HookEvent) => event === "preToolUse" || event === "postToolUse" || event === "postToolUseFailure";

export function hookEventLabel(event: HookEvent | string): string {
  return HOOK_EVENT_INFO.find((info) => info.id === event)?.label ?? event;
}

/** One line for a hook's conditions, or "" when it runs every time. */
export function hookConditionsLine(conditions?: HookConditions): string {
  const parts: string[] = [];
  if (conditions?.tools?.length) parts.push("tools " + conditions.tools.join(", "));
  if (conditions?.files?.length) parts.push("files " + conditions.files.join(", "));
  return parts.join(" · ");
}

/** "All bots", or the bots' names (a bot that is gone is left out). */
export function hookBotsLine(bots: "all" | string[], names: (id: string) => string | undefined): string {
  if (bots === "all") return "All bots";
  const shown = bots.map(names).filter((name): name is string => !!name);
  return shown.length ? shown.join(", ") : "No bots";
}

export const HOOK_OUTCOME_LABEL: Record<HookRunOutcome, string> = {
  ok: "Ran",
  failed: "Failed",
  timedOut: "Timed out",
  error: "Couldn't start",
  skipped: "Skipped",
};

export type HookTone = "positive" | "negative" | "warning" | "neutral";
export const hookOutcomeTone = (outcome: HookRunOutcome): HookTone =>
  outcome === "ok" ? "positive" : outcome === "skipped" ? "neutral" : outcome === "timedOut" ? "warning" : "negative";

/** Splits a comma or newline separated field into patterns, dropping blanks and repeats. */
export function patternList(text: string): string[] {
  return [...new Set(text.split(/[,\n]/).map((part) => part.trim()).filter(Boolean))];
}

/** What is wrong with a draft, as one sentence, or null when it can be saved. Mirrors the host's checks. */
export function hookDraftProblem(draft: { name: string; command: string; event: HookEvent; tools: string; files: string; bots: "all" | string[]; timeoutSec: number }): string | null {
  if (!draft.name.trim()) return "Give the hook a name.";
  if (draft.name.trim().length > 80) return "Keep the name to 80 characters.";
  if (!draft.command.trim()) return "Give the hook a command.";
  if (draft.command.length > 4000) return "Keep the command to 4,000 characters.";
  if (!isToolEvent(draft.event) && (patternList(draft.tools).length || patternList(draft.files).length)) return "Tool and file conditions only apply to tool events.";
  if (draft.bots !== "all" && !draft.bots.length) return "Choose at least one bot, or all bots.";
  if (!(draft.timeoutSec >= 0.25 && draft.timeoutSec <= 30)) return "The time limit is 0.25 to 30 seconds.";
  return null;
}

/** "120 ms" or "2.4 s". */
export function hookDuration(ms: number): string {
  return ms < 1000 ? Math.max(0, Math.round(ms)) + " ms" : (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + " s";
}
