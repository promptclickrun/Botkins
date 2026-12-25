// Plain logic for the settings that belong to the app on the computer: its side menu, its fonts and
// text sizes, quiet hours, who can use which project, storage and usage figures. No React Native
// imports, so tests/settings.test.ts runs it. The words and lists are the desktop app's own
// (desktop app: src/themes.ts, desktop/themes.json, src/access.ts, src/Usage.tsx).
import type { Appearance, Bot, Preferences, Project, UsageReport, UsageTotals } from "@/link/types";
import { type Colors, themeById } from "@/ui/themes";

// ---- Fonts and text sizes on the computer (desktop desktop/themes.json, src/themes.ts) ----

/** The fonts the computer's app offers, in its menu order, with the name and whether each system has the face. */
const DESKTOP_FONTS: { id: string; name: string; windowsName?: string; linuxName?: string; windows: boolean; linux: boolean }[] = [
  { id: "system", name: "San Francisco", windowsName: "Segoe UI", linuxName: "System", windows: true, linux: true },
  { id: "botkins", name: "Botkins", windows: true, linux: true },
  { id: "rounded", name: "SF Rounded", windows: false, linux: false },
  { id: "avenir", name: "Avenir Next", windows: false, linux: false },
  { id: "georgia", name: "Georgia", windows: true, linux: false },
  { id: "lora", name: "Lora", windows: true, linux: true },
  { id: "mono", name: "SF Mono", windowsName: "Cascadia Mono", linuxName: "Monospace", windows: true, linux: true },
];
export const DESKTOP_DEFAULT_FONT = "system";

const onWindows = (platform: string | undefined) => platform === "win32" || /windows/i.test(platform ?? "");
const onLinux = (platform: string | undefined) => platform === "linux" || /linux/i.test(platform ?? "");

/** The fonts the computer can show, with the names its own menu uses. */
export function desktopFonts(platform: string | undefined): { id: string; name: string }[] {
  const windows = onWindows(platform);
  const linux = !windows && onLinux(platform);
  return DESKTOP_FONTS.filter((font) => (windows ? font.windows : linux ? font.linux : true)).map((font) => ({ id: font.id, name: (windows && font.windowsName) || (linux && font.linuxName) || font.name }));
}

/** The font the computer draws for a choice: the choice, or its system face when it lacks that one. */
export function desktopFontShown(id: string | undefined, platform: string | undefined): string {
  return desktopFonts(platform).some((font) => font.id === id) ? id! : DESKTOP_DEFAULT_FONT;
}

export const DESKTOP_TEXT_SIZES: { value: NonNullable<Appearance["textSize"]>; label: string }[] = [
  { value: "small", label: "Small" },
  { value: "default", label: "Default" },
  { value: "large", label: "Large" },
  { value: "larger", label: "Larger" },
];

export const isHexColor = (value: string | undefined): value is string => /^#[0-9a-f]{6}$/i.test(value ?? "");

/** The theme colors the computer shows. "System" follows the computer, shown here as this phone's. */
export function computerColors(look: Appearance, phoneDark: boolean): Colors {
  const dark = look.theme === "dark" || (look.theme === "system" && phoneDark);
  return themeById((dark && look.darkColorTheme) || look.colorTheme)[dark ? "dark" : "light"];
}

// ---- Quiet hours ("HH:MM", the computer's own clock) ----

/** "22:00" as today's date at that time, for a time picker. A broken value reads as midnight. */
export function clockToDate(clock: string, today = new Date()): Date {
  const match = /^(\d{1,2}):(\d{2})$/.exec(clock);
  const date = new Date(today);
  date.setHours(match ? Math.min(23, Number(match[1])) : 0, match ? Math.min(59, Number(match[2])) : 0, 0, 0);
  return date;
}

/** A picked time as the computer saves it: "07:05". */
export const dateToClock = (date: Date) => String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");

// ---- Access (desktop src/access.ts) ----

/** Every bot can use every project unless the computer says otherwise. */
export const everyBotAllowed = (settings: Pick<Preferences, "access"> | undefined) => settings?.access?.allBots !== false;

/** A short summary of a bot's grant, in the desktop's words. */
export function grantSummary(allBots: boolean, bot: Pick<Bot, "access">, projects: Pick<Project, "id">[]): string {
  if (allBots) return "Every project";
  if (bot.access?.all === true) return "All projects";
  const count = (bot.access?.projects ?? []).filter((id) => projects.some((project) => project.id === id)).length;
  return count ? count + (count === 1 ? " project" : " projects") : "No projects";
}

// ---- About and storage ----

const PLATFORMS: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };
export const platformName = (platform: string) => PLATFORMS[platform] ?? platform;

/** A size in megabytes with one decimal, as the desktop shows the browser cache. */
export const megabytes = (bytes: number) => (bytes / 1024 / 1024).toFixed(1) + " MB";

// ---- Usage (desktop src/Usage.tsx) ----

/** 1234 → "1.2K", as the desktop writes token counts. */
export function tokens(count: number): string {
  if (count >= 1e6) return (count / 1e6).toFixed(count >= 1e7 ? 0 : 1) + "M";
  if (count >= 1e3) return (count / 1e3).toFixed(count >= 1e4 ? 0 : 1) + "K";
  return String(Math.round(count));
}

const usd = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 2 });

/** A USD cost, showing "<$0.01" for positive sub-cent totals. */
export const formatMoney = (amount: number): string => (amount > 0 && amount < 0.01 ? "<$0.01" : usd.format(amount));

/** A Copilot AI-credit count: "2.5", "142", "<0.01". */
export const formatCredits = (count: number): string =>
  count > 0 && count < 0.01 ? "<0.01" : count >= 100 ? Math.round(count).toLocaleString() : count.toLocaleString(undefined, { maximumFractionDigits: count >= 1 ? 1 : 2 });

/** Secondary note under the Cost metric: AI credits and/or partial priced-turn count. */
export function costNote(totals: UsageTotals): string | undefined {
  const parts: string[] = [];
  if ((totals.aiCredits ?? 0) > 0) {
    const value = formatCredits(totals.aiCredits!);
    parts.push(value + (value === "1" ? " AI credit" : " AI credits"));
  }
  if (totals.priced > 0 && totals.priced < totals.turns) parts.push("From " + totals.priced + " priced turns");
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** A cache hit rate as a whole percent ("<1%" under one), or "" when the computer didn't count one. */
export const cachePercent = (rate: number | null | undefined) => (typeof rate !== "number" ? "" : rate > 0 && rate < 0.01 ? "<1%" : Math.round(rate * 100) + "%");

/** One line for a model's or a bot's share: "12 turns · 1.2M in · 80K out · 64% cached". */
export const shareLine = (totals: UsageTotals) =>
  totals.turns + (totals.turns === 1 ? " turn" : " turns") + " · " + tokens(totals.input) + " in · " + tokens(totals.output) + " out" + (cachePercent(totals.cacheHitRate) ? " · " + cachePercent(totals.cacheHitRate) + " cached" : "");

/**
 * The chips of Usage's harness picker: "All harnesses" first, then each harness of the report, and
 * the one picked when this range has none of its turns. None when the computer can't filter, or when
 * there is only one harness and nothing picked.
 */
export function harnessChips(report: Pick<UsageReport, "harnesses" | "byHarness"> | undefined, picked: string): { id: string; label: string }[] {
  if (!report?.harnesses) return [];
  const list = [...report.harnesses];
  if (picked && !list.some((item) => item.id === picked)) list.push({ id: picked, label: report.byHarness?.find((item) => item.harness === picked)?.label ?? picked });
  if (list.length < 2 && !picked) return [];
  return [{ id: "", label: "All harnesses" }, ...list];
}

/**
 * The chips of Usage's bot picker: "All bots" first, then each bot of the report, and the one
 * picked when this range has none of its turns. None when the computer doesn't report bots.
 */
export function botChips(report: Pick<UsageReport, "bots" | "byBot"> | undefined, picked: string): { id: string; label: string }[] {
  if (!report?.bots) return [];
  const list = report.bots.map((item) => ({ id: item.id, label: item.name }));
  if (picked && !list.some((item) => item.id === picked)) list.push({ id: picked, label: report.byBot?.find((item) => item.botId === picked)?.name ?? picked });
  if (!list.length) return [];
  return [{ id: "", label: "All bots" }, ...list];
}

const DAY = 86_400_000;
const keyOf = (time: number) => new Date(time).toISOString().slice(0, 10);
const timeOf = (key: string) => Date.parse(key + "T00:00:00Z");

export type UsageDay = { time: number; turns: number; input: number; output: number };

/** Every day of the range, oldest first, ending today (`today` is a UTC midnight); a day without turns counts as zero. */
export function usageDays(report: UsageReport, days: number, today: number): UsageDay[] {
  const byDate = new Map(report.byDay.map((day) => [day.date, day]));
  const latest = report.byDay.reduce((max, day) => Math.max(max, timeOf(day.date) || 0), 0);
  const end = Math.max(today, latest);
  return Array.from({ length: days }, (_, index) => {
    const time = end - (days - 1 - index) * DAY;
    const day = byDate.get(keyOf(time));
    return { time, turns: day?.turns ?? 0, input: day?.input ?? 0, output: day?.output ?? 0 };
  });
}
