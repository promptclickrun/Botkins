// A space's icon: one for each of the four every person has, and one for a space a person made.
import { AppWindow, AudioLines, ChartColumn, Clock, FileText, LayoutGrid, Lightbulb, ListChecks, type LucideIcon, Moon, Rss, Sprout, Sun, Table, Target, TrendingUp } from "lucide-react-native";
import { appCover, type SpaceApp } from "../../../../desktop/src/shared/spaceApps";
import type { PanelStart, SpaceSummary } from "@/link/types";

const BUILTIN: Record<NonNullable<SpaceSummary["builtin"]>, LucideIcon> = { today: Sun, feed: Rss, ideas: Lightbulb, goals: Target };
const covers = { chart: TrendingUp, bars: ChartColumn, moon: Moon, plant: Sprout, sound: AudioLines, clock: Clock, list: ListChecks, app: LayoutGrid };
export const coverIcon = (app: SpaceApp) => covers[appCover(app).icon];

export const spaceIcon = (space: Pick<SpaceSummary, "builtin">): LucideIcon => (space.builtin ? BUILTIN[space.builtin] : LayoutGrid);

export const START_ICONS: Record<PanelStart, LucideIcon> = { checklist: ListChecks, tracker: TrendingUp, chart: ChartColumn, table: Table, notes: FileText, app: AppWindow };
