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
} & ({ outcome: "held"; reason: string; budgetReached?: boolean } | { outcome: Exclude<keyof typeof OUTCOME, "held">; reason: keyof typeof REASON });

export function verificationWarning(line?: ProactiveLog) {
  if (line?.outcome === "held" && line.reason === "verifier_unavailable") {
    if (line.budgetReached) return "Alert held. The daily upkeep budget was reached.";
    return "Couldn't verify the alert. Check the upkeep model in Settings.";
  }
}

export function logWords(line: ProactiveLog) {
  if (line.outcome === "held") return { title: OUTCOME.held, detail: verificationWarning(line) ?? "Couldn't confirm the alert with a primary source." };
  return { title: REASON[line.reason], detail: OUTCOME[line.outcome] + (line.score == null ? "" : " · Score " + line.score + "/100") };
}
