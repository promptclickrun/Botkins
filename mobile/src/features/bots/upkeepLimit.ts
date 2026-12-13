import { parseScopedId } from "@/state/unified";
export { botUpkeepLimitValue, fmtUsd, upkeepLimitMenu } from "../../../../desktop/src/shared/upkeepLimit";

export const SELF_IMPROVEMENT = "self-improvement-v1";
export const UPKEEP = "upkeep-v1";
export const upkeepLimitHref = (id: string) => ({ pathname: "/bot/[id]/learning", params: { id, show: "limit" } } as const);

/** Use the bot's computer even when Settings is displaying a different one. */
export function learningHost(bot: { id: string; hostId?: string } | undefined, primary: string | null) {
  return parseScopedId(bot?.id)?.hostId ?? bot?.hostId ?? primary;
}
