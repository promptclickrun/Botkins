// The places search can open, beside Bots, Channels and Settings. The Face menu has five places; a bot
// or a channel owns the rest, and search and links still open each one directly.
export const MOD = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

export type Place = "Routines" | "Market" | "Projects" | "Tasks" | "AllSpaces" | "Space" | "Today" | "Wiki" | "Activity" | "Usage";
/** "Space" is one space's page: it opens by its ID, never from this list. */
export const PLACES: Place[] = ["Routines", "Market", "Projects", "Tasks", "AllSpaces", "Today", "Wiki", "Activity", "Usage"];
export const placeLabel = (place: Place): string => ({ Routines: "Flows", Market: "Marketplace", AllSpaces: "Spaces" } as Partial<Record<Place, string>>)[place] ?? place;

/** What search can start. */
export const SEARCH_ACTIONS = [
  { id: "new-chat", title: "New chat" },
  { id: "new-group", title: "New group chat" },
];
