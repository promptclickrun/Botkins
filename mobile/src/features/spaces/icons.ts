// A space's icon: one for each of the four every person has, and one for a space a person made.
import { AudioLines, ChartColumn, Clock, LayoutGrid, Lightbulb, ListChecks, type LucideIcon, Moon, Rss, Sprout, Sun, Target, TrendingUp } from "lucide-react-native";
import { appCover, type SpaceApp } from "../../../../desktop/src/shared/spaceApps";
import type { SpaceSummary } from "@/link/types";

const BUILTIN: Record<NonNullable<SpaceSummary["builtin"]>, LucideIcon> = { today: Sun, feed: Rss, ideas: Lightbulb, goals: Target };
const covers = { chart: TrendingUp, bars: ChartColumn, moon: Moon, plant: Sprout, sound: AudioLines, clock: Clock, list: ListChecks, app: LayoutGrid };
export const coverIcon = (app: SpaceApp) => covers[appCover(app).icon];

export const spaceIcon = (space: Pick<SpaceSummary, "builtin">): LucideIcon => (space.builtin ? BUILTIN[space.builtin] : LayoutGrid);
