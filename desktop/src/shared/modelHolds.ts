// The words for a model hold ("model-failover-v1"), the same on the computer's Settings and the
// phone's Models page (the phone re-exports this file). Plain logic, no React.

export type HoldLike = {
  kind: "quota" | "signed_out";
  key: string;
  provider: string;
  model?: string;
  resetAt?: number;
  until: number;
  stretched?: boolean;
};

type ModelLike = { id: string; name: string; provider?: string; providerName?: string };

const HOUR = 60 * 60 * 1000;

/** What is held: the model's name for a quota, the provider's for a sign-out. */
export function holdTitle(hold: HoldLike, models: readonly ModelLike[]): string {
  const providerName = models.find((m) => m.provider === hold.provider)?.providerName ?? hold.provider;
  if (hold.kind === "signed_out") return providerName;
  const model = models.find((m) => m.id === hold.model && m.provider === hold.provider);
  return model?.name ?? hold.model ?? providerName;
}

/** When a hold ends, in words: "in 5 hours", "in 40 minutes", "on Jan 4". */
export function holdEnds(until: number, now: number): string {
  const left = until - now;
  if (left <= 60_000) return "in a minute";
  if (left < HOUR) return "in " + Math.round(left / 60_000) + " minutes";
  const hours = Math.round(left / HOUR);
  if (hours < 48) return "in " + hours + (hours === 1 ? " hour" : " hours");
  return "on " + new Date(until).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

const temporary = (hold: HoldLike) => hold.kind === "quota" && hold.provider === "claude" && !hold.resetAt;

/** The line under a hold: why, and until when. */
export function holdLine(hold: HoldLike, now: number): string {
  const why = temporary(hold) ? "Temporarily rate limited" : hold.kind === "quota" ? "Reached its usage limit" : hold.stretched ? "Signed out again" : "Signed out";
  return why + " · tried again " + holdEnds(hold.until, now);
}

/** A short status for a row that has a model: "On hold until 3 PM" style words, or null. */
export function heldStatus(choice: { model?: string; provider?: string } | null | undefined, holds: readonly HoldLike[] | undefined, now: number): string | null {
  if (!choice?.provider || !holds?.length) return null;
  const hold = holds.find((h) => h.until > now && (h.key === "provider:" + choice.provider || h.key === "model:" + choice.provider + "/" + choice.model));
  return hold ? (temporary(hold) ? "Rate limited" : hold.kind === "quota" ? "Usage limit" : "Signed out") + ", on hold " + holdEnds(hold.until, now).replace(/^in /, "for ") : null;
}
