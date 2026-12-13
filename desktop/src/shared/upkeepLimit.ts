// The computer reports the effective limit separately from the per-bot override.
// Never present the built-in default as the computer's configured value.
type Upkeep = {
  upkeepLimit?: number | null;
  upkeepDailyCap?: number;
  upkeepSpendToday?: number;
  upkeepBudgetReached?: boolean;
  upkeepLearningPaused?: boolean;
};

export function fmtUsd(value: number) {
  const amount = Number.isFinite(value) ? value : 0;
  return "$" + (Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-6 ? amount.toFixed(2) : Number(amount.toFixed(4)));
}

export function botUpkeepLimitValue(value?: number | null) {
  return value == null ? "Default" : fmtUsd(value);
}

export function upkeepLimitMenu(view: Upkeep) {
  const custom = view.upkeepLimit;
  const choices = [0, 0.1, 0.25, 0.5, 1, 2, 5];
  if (custom != null && !choices.includes(custom)) choices.push(custom);
  const cap = view.upkeepDailyCap ?? custom;
  const value = custom == null ? "default" : String(custom);
  const options = [{ value: "default", label: "Default" }, ...choices.sort((a, b) => a - b).map((n) => ({ value: String(n), label: fmtUsd(n) }))];
  const spend = fmtUsd(view.upkeepSpendToday ?? 0) + (cap == null ? "" : " / " + fmtUsd(cap)) + " today.";
  const note = cap === 0 ? "A zero limit pauses learning and alert verification." : view.upkeepBudgetReached ? "Paused until midnight."
    : view.upkeepLearningPaused ? "Learning paused. Remaining funds are reserved for alerts." : "Costs use API rates.";
  return { value, options, subtitle: spend + " " + note };
}
