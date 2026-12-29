import type { Bot, Section } from "@/link/types";
import { sidebarGroups } from "../../../../desktop/src/shared/botSidebar";
import { searchBots } from "./botSpace";
import type { RosterChoice } from "./RosterFilter";

type Options = {
  bots: Bot[];
  hiddenBots: Bot[];
  sections: Section[];
  hidden: ReadonlySet<string>;
  primary?: string;
  choice: RosterChoice;
  needle: string;
};

/** Keep pins above sections. Hiding a folder never changes a bot's own Hidden or Pinned flag. */
export function phoneRoster({ bots, hiddenBots, sections, hidden, primary, choice, needle }: Options) {
  const selected = sections.find(section => choice === "section:" + section.id && !hidden.has(section.id));
  const active = (choice.startsWith("section:") && !selected) || (choice === "rest" && !sections.length) ? "all" : choice;
  const title = selected?.name ?? (active === "pinned" ? "Pinned" : active === "hidden" ? "Hidden bots" : active === "rest" ? "No section" : "All bots");
  const known = new Set(sections.map(section => section.id));
  const allowed = active === "hidden" ? hiddenBots : bots.filter(bot => {
    if (selected) return bot.sectionId === selected.id;
    if (active === "rest") return !bot.sectionId || !known.has(bot.sectionId);
    if (bot.pinned || bot.id === primary) return true;
    return active !== "pinned" && (!bot.sectionId || !hidden.has(bot.sectionId));
  });
  const shown = needle ? searchBots(allowed, needle) : allowed;
  const flat = !!needle || active === "hidden";
  const groups = flat ? [] : sidebarGroups(shown, "All bots", () => 0, primary ?? null);
  const pins = groups.find(group => group.name === "Pinned")?.bots ?? [];
  const rows = flat ? shown : groups.find(group => group.name === "Bots")?.bots ?? [];
  const named: { section: Section; bots: Bot[] }[] = [];
  const other: Bot[] = [];
  if (flat || active !== "all" || !sections.length) return { active, title, shown, pins, named, other: rows };
  const members = new Map<string, Bot[]>();
  for (const bot of rows) {
    if (!bot.sectionId || !known.has(bot.sectionId)) other.push(bot);
    else {
      const group = members.get(bot.sectionId);
      if (group) group.push(bot);
      else members.set(bot.sectionId, [bot]);
    }
  }
  for (const section of sections) {
    const entries = members.get(section.id);
    if (entries) named.push({ section, bots: entries });
  }
  return { active, title, shown, pins, named, other };
}
