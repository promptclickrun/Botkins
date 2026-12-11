// Shared platform-neutral formatting, confirmation copy, and outcome messaging for ChatGPT
// (Codex) banked resets (rate limit reset credits). Used by both desktop and mobile apps.

export const CHATGPT_BANKED_RESETS_CAP = "chatgpt-banked-resets-v1";

export type ResetCreditType = "codexRateLimits" | "unknown";
export type ResetCreditStatus = "available" | "redeeming" | "redeemed" | "unknown";

export type ProviderResetCredit = {
  id: string;
  resetType: ResetCreditType;
  status: ResetCreditStatus;
  grantedAt?: number;
  expiresAt?: number;
  title?: string;
  description?: string;
};

export type ProviderResetCredits = {
  availableCount: number;
  credits?: ProviderResetCredit[];
};

export type ResetCreditOutcome = "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";

export type ResetCreditFeedbackTone = "success" | "neutral" | "warning";

export type ResetCreditFeedback = {
  outcome: ResetCreditOutcome;
  message: string;
  tone: ResetCreditFeedbackTone;
};

const FEEDBACK: Record<ResetCreditOutcome, { message: string; tone: ResetCreditFeedbackTone }> = {
  reset: { message: "ChatGPT usage limits reset.", tone: "success" },
  nothingToReset: { message: "Nothing to reset right now.", tone: "neutral" },
  noCredit: { message: "No banked resets available.", tone: "warning" },
  alreadyRedeemed: { message: "That banked reset was already used.", tone: "warning" },
};

/** Exact user-facing feedback for each Codex banked reset outcome. */
export function resetCreditFeedback(outcome: ResetCreditOutcome): ResetCreditFeedback {
  const entry = FEEDBACK[outcome] ?? FEEDBACK.noCredit;
  return { outcome, message: entry.message, tone: entry.tone };
}

/** Short label for how many banked resets are available: "Banked resets: 2 available". */
export function bankedResetsLabel(availableCount: number): string {
  const count = Number.isFinite(availableCount) && availableCount > 0 ? Math.floor(availableCount) : 0;
  return `Banked resets: ${count} available`;
}

/**
 * Earliest future expiration timestamp (ms) among available banked reset credits.
 * Ignores redeemed or already-expired credits so the UI never displays a past expiration.
 */
export function nextResetCreditExpiry(resetCredits: ProviderResetCredits | undefined, now = Date.now()): number | undefined {
  if (!resetCredits || resetCredits.availableCount <= 0 || !Array.isArray(resetCredits.credits)) return undefined;
  let soonest: number | undefined;
  for (const credit of resetCredits.credits) {
    if (credit.status !== "available" && credit.status !== "unknown") continue;
    if (typeof credit.expiresAt !== "number" || !Number.isFinite(credit.expiresAt) || credit.expiresAt <= now) continue;
    if (soonest === undefined || credit.expiresAt < soonest) soonest = credit.expiresAt;
  }
  return soonest;
}

export type ExpiryClock = { now?: number; locale?: string; timeZone?: string };

/** "Expires Dec 1", adding the year when the expiration falls in another calendar year. */
export function resetCreditExpiryText(expiresAt: number | undefined, clock: ExpiryClock = {}): string | undefined {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined;
  const now = clock.now ?? Date.now();
  if (expiresAt <= now) return undefined;
  const yearOf = (at: number) => new Intl.DateTimeFormat(clock.locale, { year: "numeric", timeZone: clock.timeZone }).format(at);
  const sameYear = yearOf(expiresAt) === yearOf(now);
  const formatted = new Intl.DateTimeFormat(clock.locale, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone: clock.timeZone,
  }).format(expiresAt);
  return `Expires ${formatted}`;
}

/** Confirmation dialog copy before spending a banked reset credit. */
export function resetCreditConfirmCopy(availableCount: number): { title: string; body: string; confirm: string } {
  const count = Number.isFinite(availableCount) && availableCount > 0 ? Math.floor(availableCount) : 0;
  const remaining = count === 1 ? "You have 1 banked reset left." : `You have ${count} banked resets left.`;
  return {
    title: "Use a banked reset?",
    body: `${remaining} Using one spends 1 credit and resets your active ChatGPT usage limit window.`,
    confirm: "Use banked reset",
  };
}

/** Generates one UUID v4 per confirmed reset attempt for idempotency. */
export function makeResetCreditIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
