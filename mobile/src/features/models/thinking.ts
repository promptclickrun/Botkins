import type { FastMode } from "@/link/types";
import { sliderIndex, stopX } from "../../../../desktop/src/shared/thinkingStops";
export * from "../../../../desktop/src/shared/thinkingStops";

/** Stagger only when neighboring captions or their touch targets would overlap. */
export function stopLabels(width: number, sizes: readonly { width: number; height: number }[]) {
  const count = sizes.length;
  const step = count > 1 ? stopX(1, count, width) - stopX(0, count, width) : width;
  const height = Math.max(44, ...sizes.map(size => size.height + 12));
  let rows = 1;
  while (rows < count && sizes.some(({ width }, i) => {
    if (i < rows) return false;
    const separation = (width + sizes[i - rows].width) / 2;
    return step * rows < Math.max(44, separation + 2);
  })) rows++;
  const labels = sizes.map((_, i) => {
    const x = stopX(i, count, width);
    const room = Math.min(x, width - x) * 2;
    const target = Math.max(44, Math.min(room, step * rows));
    return { left: x - target / 2, top: (i % rows) * height, width: target, height };
  });
  return { labels, height: rows * height };
}

/** What the thinking slider shows when a scope picks a model directly or inherits one. */
export type SliderTarget = {
  model: { id: string; provider?: string; source?: string; efforts: string[]; defaultEffort?: string };
  levels: string[];
  level: string;
  inherited: boolean;
};

/**
 * Resolves which model and thinking level the thinking slider acts on:
 * - When the scope has an explicit model (`choice`), uses `chosen` and its effort.
 * - When the scope is on "Use default" (`choice === null`), still shows the inherited model's
 *   slider at the inherited thinking level so a person can drag thinking right away (which
 *   creates an override on that model at the dragged level).
 */
export function sliderTarget<M extends { id: string; provider?: string; source?: string; efforts: string[]; defaultEffort?: string }>(
  choice: { reasoningEffort?: string } | null,
  chosen: M | undefined,
  inheritedChoice: { reasoningEffort?: string } | undefined,
  inheritedModel: M | undefined,
): (SliderTarget & { model: M }) | null {
  const model = choice ? chosen : inheritedModel;
  if (!model || !model.efforts.length) return null;
  const activeChoice = choice ?? inheritedChoice;
  const level = model.efforts[sliderIndex(model.efforts, activeChoice?.reasoningEffort ?? "", model.defaultEffort)];
  if (!level) return null;
  return { model, levels: model.efforts, level, inherited: !choice };
}

/** The fast modes a model has, as the computer lists them. */
type Speeds = Partial<Record<"fast" | "ultrafast", string>> | undefined;

/** Whether the Fast switch can be changed: a model with a fast mode, or fast mode on (it can always be turned off). */
export const fastCanChange = (speeds: Speeds, effective: FastMode) => effective !== "off" || !!speeds?.fast || !!speeds?.ultrafast;

/**
 * What flipping the Fast switch saves. On is the model's fast mode (its ultrafast one when that is
 * all it has), off is off. Flipping back to how it was saved is no change at all (undefined), so a
 * chat that follows its bot, or a bot that follows the global setting, goes on following it.
 */
export function fastFlip(on: boolean, speeds: Speeds, savedEffective: FastMode): FastMode | undefined {
  if ((savedEffective !== "off") === on) return undefined;
  if (!on) return "off";
  return speeds?.fast || !speeds?.ultrafast ? "fast" : "ultrafast";
}
