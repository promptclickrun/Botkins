// The plain logic of the section form on the Threads page (ChatSectionEditor.tsx): the limits the
// computer keeps (link-host/chat-sections.mjs), which computer takes rules, and the calls a save
// makes. No React, so test/threads-order.test.mjs runs it.
import type { ChatSection, ChatSectionFilters, State } from "./types";

export const SECTION_NAME_MAX = 40;
export const SECTION_KEYWORDS_MAX = 40;
export const SECTION_KEYWORD_LENGTH = 160;
const FILTERS_CAP = "chat-section-filters-v1";

/** The keywords as the computer takes them: one per line, trimmed, blank lines left out. */
export const keywordLines = (text: string) => text.split("\n").map((word) => word.trim()).filter(Boolean);

/** What is wrong with the keywords, or undefined. */
export function keywordProblem(keywords: readonly string[]): string | undefined {
  if (keywords.length > SECTION_KEYWORDS_MAX) return "Use up to " + SECTION_KEYWORDS_MAX + " keywords or phrases.";
  if (keywords.some((word) => word.length > SECTION_KEYWORD_LENGTH)) return "Use up to " + SECTION_KEYWORD_LENGTH + " characters per keyword or phrase.";
  return undefined;
}

/** Whether the computer that keeps this section takes rules: this one always does; another says so by its capability. */
export function sectionRulesOn(state: Pick<State, "remote">, hostId?: string): boolean {
  const remote = state.remote;
  if (remote?.unified) {
    if (!hostId || hostId === "local") return true;
    const row = remote.unifiedHosts?.find((host) => host.id === hostId) as { capabilities?: string[] } | undefined;
    return !!row?.capabilities?.includes(FILTERS_CAP);
  }
  return !remote?.using || remote.using.capabilities.includes(FILTERS_CAP);
}

/** The calls the form makes, in order: what it sends for a new section, an edit, or a computer without rules. */
export function sectionSaveCalls(input: {
  section?: Pick<ChatSection, "id">;
  name: string;
  filters: ChatSectionFilters;
  rules: boolean;
  chatId?: string;
}): { call: "link.chats.addSection" | "link.chats.renameSection" | "link.chats.setSection"; args: unknown[] }[] {
  const name = input.name.trim();
  const filters = input.rules ? [{ keywords: input.filters.keywords ?? [], botIds: input.filters.botIds ?? [] }] : [];
  if (input.section) return [{ call: "link.chats.renameSection", args: [input.section.id, name, ...filters] }];
  if (input.rules) return [{ call: "link.chats.addSection", args: [name, filters[0], ...(input.chatId ? [input.chatId] : [])] }];
  // An older computer makes the section, then files the chat in it: the new id comes from the first call.
  return [{ call: "link.chats.addSection", args: [name] }, ...(input.chatId ? [{ call: "link.chats.setSection" as const, args: [input.chatId, "$created"] }] : [])];
}

