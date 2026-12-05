// Sections on the Chats page ("chat-sections-v1"): a person's own way to group their chats. The
// link keeps them, not the workspace. The window's calls have the link's own names, so the same
// names reach another computer's link when one is in use (remotehosts.mjs passes "link." on as it
// is). On this computer the window is the owner.

const OPENING = "Phone access is still opening. Try again.";
const OLDER = "Sections need a newer phone link than this copy of Botkins has.";

/** The arguments up to the last one given, so `undefined` tails are left off. */
function trailing(...args) {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end--;
  return args.slice(0, end);
}

/** The window's calls for chat sections, each made on the link as the owner. */
export function chatSectionHandlers(link) {
  const call = (method, ...args) => {
    const host = link();
    if (!host) throw new Error(OPENING);
    if (typeof host[method] !== "function") throw new Error(OLDER);
    return host[method]("owner", ...args);
  };
  return {
    // `filters` ({ keywords?, botIds? }, "chat-section-filters-v1") and `chatId` are optional, as on the link.
    // Only what was given goes on, so a link from before filters gets the call it knows.
    "link.chats.addSection": (name, filters, chatId) => call("addChatSection", name, ...trailing(filters, chatId)),
    "link.chats.renameSection": (id, name, filters) => call("renameChatSection", id, name, ...trailing(filters)),
    "link.chats.deleteSection": (id) => call("deleteChatSection", id),
    "link.chats.orderSections": (ids) => call("orderChatSections", ids),
    "link.chats.setSection": (chatId, sectionId) => call("setChatSection", chatId, sectionId ?? null),
  };
}

/**
 * The window's snapshot with the owner's chat sections: the list in their order, and each chat
 * with the section it is in (left out for a chat in none). A link without sections adds nothing,
 * which is how the window knows this computer has none.
 */
export function withOwnerChatSections(state, host) {
  if (typeof host?.chatSectionsFor !== "function") return state;
  let held;
  try {
    held = host.chatSectionsFor("owner");
  } catch (error) {
    console.error("Chat sections:", error.message);
    return state;
  }
  const list = Array.isArray(held?.list) ? held.list.map((section) => ({ id: section.id, name: section.name, ...(section.filters && { filters: section.filters }) })) : [];
  const of = held?.of && typeof held.of === "object" ? held.of : {};
  // The sections whose rules match each chat ("chat-section-filters-v1"), as a phone gets them.
  let matched = {};
  if (typeof host.chatSectionMatchesFor === "function") {
    try {
      matched = host.chatSectionMatchesFor("owner", state.chats ?? []) ?? {};
    } catch (error) {
      console.error("Chat section rules:", error.message);
    }
  }
  const chats = (state.chats ?? []).map((chat) => {
    const filed = Object.hasOwn(of, chat.id);
    const matches = Array.isArray(matched[chat.id]) && matched[chat.id].length ? matched[chat.id] : undefined;
    // A chat in no section goes on as it is, the same object: nothing about it is changed here.
    if (!Object.hasOwn(chat, "sectionId") && !Object.hasOwn(chat, "matchedSectionIds") && !filed && !matches) return chat;
    const { sectionId: _old, matchedSectionIds: _oldMatches, ...rest } = chat;
    return { ...rest, ...(filed && { sectionId: of[chat.id] }), ...(matches && { matchedSectionIds: [...matches] }) };
  });
  return { ...state, chatSections: list, chats };
}
