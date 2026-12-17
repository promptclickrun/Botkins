// What background upkeep spent today, worded the same on the computer (src/BotLearning.tsx) and the phone
// (mobile/src/features/bots/BotLearning.tsx). Spending is reported, never capped here.

export function fmtUsd(value: number) {
  const amount = Number.isFinite(value) ? value : 0;
  return "$" + (Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-6 ? amount.toFixed(2) : Number(amount.toFixed(4)));
}

export const UPKEEP_SPEND_TITLE = "Spent today";
export const UPKEEP_SPEND_NOTE = "Background upkeep and alert checks, at API rates.";

/** Today's upkeep spend, or undefined when the computer didn't report it. */
export function upkeepSpendToday(view: { upkeepSpendToday?: unknown }) {
  const spend = view.upkeepSpendToday;
  return typeof spend === "number" && Number.isFinite(spend) && spend >= 0 ? fmtUsd(spend) : undefined;
}
