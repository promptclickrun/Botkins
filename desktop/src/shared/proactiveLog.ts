export const REASON = { review: "Planned follow-up", context: "Personal context changed", signals: "Something changed", sweep: "Look around", check: "Check now", brief: "Feed brief" } as const;
export const OUTCOME = { alerted: "Told you", silent: "Nothing to say", silenced: "Kept quiet: on your never list", held: "Alert held", failed: "Failed" } as const;

// Held entries carry a verification reason instead of the reason the bot woke up.
export type ProactiveLog = {
  at: number;
  score?: number;
  signals: number;
  runId: string;
  said?: string;
  stage?: "term" | "model" | "error";
  matched?: string;
} & ({ outcome: "held"; reason: string; budgetReached?: boolean; detailCode?: string } | { outcome: Exclude<keyof typeof OUTCOME, "held">; reason: keyof typeof REASON });

export function isBudgetHold(line?: ProactiveLog): boolean {
  return line?.outcome === "held" && line.reason === "verifier_unavailable" && (line.budgetReached === true || line.detailCode === "budget_reached");
}

const details: Record<string, string> = {
  upkeep_disabled: "Background upkeep is off for this bot or computer.",
  no_model: "No upkeep model is available. Choose one in Settings.",
  provider_setup: "The upkeep session couldn't start.",
  provider_failed: "The upkeep model call failed.",
  provider_lost: "The upkeep session disconnected.",
  provider_timeout: "The upkeep model timed out.",
  provider_limit: "The provider reached its request limit.",
  provider_access: "The provider denied access to the upkeep model.",
  provider_filtered: "The provider blocked the reply.",
  cancelled: "Verification was cancelled.",
  packet_too_large: "The records exceeded the verification size limit.",
  empty_reply: "The upkeep model returned an empty reply.",
  invalid_json: "The upkeep model returned unreadable data.",
  invalid_verdict: "The upkeep model returned an invalid verdict.",
  claim_coverage: "The verdict didn't cover the full alert.",
  missing_read: "The cited read wasn't available in this check.",
  missing_anchor: "The primary record didn't confirm the headline or explanation.",
  unsupported_claim: "The source didn't support a claim in the alert.",
  record_path: "The verifier couldn't locate the cited record.",
  quote_mismatch: "The quoted text didn't match the cited record.",
  other_record: "The quote was outside the cited record.",
  repair_changed: "The verifier changed its claim or source during the recheck.",
  source_restricted: "This source isn't approved to confirm that type of record.",
  source_role: "The source couldn't confirm this claim.",
  uncited_claim: "The verdict referred to an uncited source.",
  personal_only: "Personal notes can't confirm this claim.",
  primary_available: "A direct source was available, but the alert cited only a lead.",
  no_primary: "No direct source confirmed this claim.",
  pending_unrechecked: "The pending record wasn't checked again.",
  unverified_lead: "No source supported this lead.",
  secondary_only: "Only indirect evidence was available.",
};

function holdDetail(line: Extract<ProactiveLog, { outcome: "held" }>) {
  const key = line.detailCode ?? line.reason;
  return Object.hasOwn(details, key) ? details[key] : undefined;
}

export function verificationWarning(line?: ProactiveLog) {
  if (line?.outcome === "held" && line.reason === "verifier_unavailable") {
    if (isBudgetHold(line)) return "The daily upkeep budget was reached. The owner can raise it in Self-improvement › Daily upkeep limit.";
    return holdDetail(line) ?? "Couldn't verify the alert. Check the upkeep model in Settings.";
  }
}

export function logWords(line: ProactiveLog) {
  if (line.outcome === "held") return { title: OUTCOME.held, detail: verificationWarning(line) ?? holdDetail(line) ?? "Couldn't confirm the alert with a primary source." };
  return { title: REASON[line.reason], detail: OUTCOME[line.outcome] + (line.score == null ? "" : " · Score " + line.score + "/100") };
}
