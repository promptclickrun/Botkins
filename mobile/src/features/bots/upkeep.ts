import { parseScopedId } from "@/state/unified";
export { fmtUsd, UPKEEP_SPEND_NOTE, UPKEEP_SPEND_TITLE, upkeepSpendToday } from "../../../../desktop/src/shared/upkeepSpend";

export const SELF_IMPROVEMENT = "self-improvement-v1";
export const UPKEEP = "upkeep-v1";

/** Use the bot's computer even when Settings is displaying a different one. */
export function learningHost(bot: { id: string; hostId?: string } | undefined, primary: string | null) {
  return parseScopedId(bot?.id)?.hostId ?? bot?.hostId ?? primary;
}
