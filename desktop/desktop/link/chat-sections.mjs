// Sections on the Chats screen ("chat-sections-v1"; docs/link-contract.md). A section is a person's
// own way to group their chats: nobody else sees it, and it changes nothing about a chat. So it is
// kept where each person's other marks on chats are, in the team (`team.views[person].chatSections`),
// for the owner as for a member, and never reaches the app.
//
// Every method takes the person first: "owner", or a member's id. The link's calls (`link.chats.*`)
// pass the caller; the app on the host passes "owner" for its own window.
import { b64u, random } from "./crypto.mjs";
import { chatSectionsOf, CHAT_SECTION_LIMITS, inChat } from "./team.mjs";
import { Failure } from "./tools.mjs";
import { isSilentMessage } from "./silent-reply.mjs";

function filterValues(values, label, maxCount, maxLength, ignoreCase) {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.length > maxCount) throw new Failure("Choose up to " + maxCount + " " + label + ".");
  const unique = new Map();
  for (const value of values) {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text || text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) throw new Failure("Invalid section " + label + ".");
    const key = ignoreCase ? text.toLowerCase() : text;
    if (!unique.has(key)) unique.set(key, text);
  }
  return [...unique.values()];
}

function cleanFilters(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Failure("Invalid section filters.");
  const keywords = filterValues(input.keywords, "keywords", 40, 160, true);
  const botIds = filterValues(input.botIds, "agents", 200, 256, false);
  return keywords.length || botIds.length ? { ...(keywords.length && { keywords }), ...(botIds.length && { botIds }) } : undefined;
}

// The workspace edits messages in place. Compare their searchable text before reusing a hit.
const histories = new WeakMap();
function visibleText(message) {
  if (message.role === "user" || (message.role === "assistant" && !isSilentMessage(message))) return message.text ?? "";
  return "";
}
function historyFor(messages) {
  let held = histories.get(messages);
  if (!held || held.texts.length !== messages.length || !messages.every((m, i) => visibleText(m) === held.texts[i])) {
    held = { texts: messages.map(visibleText), hits: new WeakMap() };
    histories.set(messages, held);
  }
  return held;
}

function historyMatches(history, keywords, terms) {
  if (!history.hits.has(keywords)) {
    const hit = history.texts.some(text => {
      const lower = text.toLowerCase();
      return terms.some(term => lower.includes(term));
    });
    history.hits.set(keywords, hit);
  }
  return history.hits.get(keywords);
}

const GONE = "This section no longer exists.";

export class ChatSections {
  /**
   * @param team    () => the team as stored
   * @param setTeam (team) => saves it and tells every device
   * @param chats   () => the app's chats
   */
  constructor({ team, setTeam, chats }) {
    Object.assign(this, { team, setTeam, chats });
  }
  /** A person's sections in their order, and which of their chats is in which: `{ list, of }`. */
  for(person) {
    return chatSectionsOf(this.team(), person);
  }
  save(person, held) {
    const team = this.team();
    this.setTeam({ ...team, views: { ...(team.views ?? {}), [person]: { ...(team.views?.[person] ?? {}), chatSections: held } } });
  }
  /** A name as it is kept, or a failure that says what a name may be. Another section of the person may not have it already. */
  name(held, value, except) {
    const name = typeof value === "string" ? value.trim() : "";
    if (!name || name.length > CHAT_SECTION_LIMITS.name || /[\u0000-\u001f\u007f]/.test(name)) throw new Failure("Give the section a name of up to " + CHAT_SECTION_LIMITS.name + " characters.");
    if (held.list.some((section) => section.id !== except && section.name.toLowerCase() === name.toLowerCase())) throw new Failure("You already have a section with that name.");
    return name;
  }
  /** A new section at the end of the person's list. Answers its id. */
  add(person, value, filters, chatId) {
    const held = this.for(person);
    if (held.list.length >= CHAT_SECTION_LIMITS.sections) throw new Failure("You have " + CHAT_SECTION_LIMITS.sections + " sections. Delete one first.");
    const section = { id: "cs_" + b64u(random(8)), name: this.name(held, value), filters: cleanFilters(filters) };
    if (chatId != null) this.checkChat(person, chatId);
    this.save(person, { list: [...held.list, section], of: chatId == null ? held.of : { ...held.of, [chatId]: section.id } });
    return section.id;
  }
  rename(person, id, value, filters) {
    const held = this.for(person);
    if (!held.list.some((section) => section.id === id)) throw new Failure(GONE);
    const name = this.name(held, value, id);
    this.save(person, { ...held, list: held.list.map((section) => (section.id === id ? { ...section, name, ...(filters !== undefined && { filters: cleanFilters(filters) }) } : section)) });
    return null;
  }
  /** Automatic matches for each person's rules. Only the matching IDs are sent to a phone. */
  matches(chats) {
    const team = this.team();
    const rules = [];
    for (const [person, view] of Object.entries(team?.views ?? {})) {
      const list = view?.chatSections?.list;
      if (!Array.isArray(list)) continue;
      for (const section of list) {
        const filters = section?.filters;
        if (filters?.keywords?.length || filters?.botIds?.length) {
          rules.push({ person, id: section.id, filters, terms: filters.keywords?.map(word => word.toLowerCase()) });
        }
      }
    }
    const people = Object.create(null);
    if (!rules.length) return people;
    for (const chat of chats) {
      const title = (chat.title ?? "").toLowerCase();
      let history;
      for (const { person, id, filters, terms } of rules) {
        if (person !== "owner" && !inChat(team, chat, person)) continue;
        if (filters.botIds?.length && !filters.botIds.some(bot => bot === chat.botId || chat.botIds?.includes(bot))) continue;
        if (terms?.length && !terms.some(term => title.includes(term))) {
          if (!chat.messages?.length) continue;
          history ??= historyFor(chat.messages);
          if (!historyMatches(history, filters.keywords, terms)) continue;
        }
        const matches = people[person] ??= Object.create(null);
        (matches[chat.id] ??= []).push(id);
      }
    }
    return people;
  }
  /** The section goes. Its chats stay in the person's list, in no section. */
  remove(person, id) {
    const held = this.for(person);
    if (!held.list.some((section) => section.id === id)) return null;
    this.save(person, { list: held.list.filter((section) => section.id !== id), of: Object.fromEntries(Object.entries(held.of).filter(([, section]) => section !== id)) });
    return null;
  }
  /** The person's order. Ids they do not have are dropped, and sections not named keep their place after the named ones. */
  order(person, ids) {
    const held = this.for(person);
    const named = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === "string"))].flatMap((id) => held.list.find((section) => section.id === id) ?? []);
    this.save(person, { ...held, list: [...named, ...held.list.filter((section) => !named.includes(section))] });
    return null;
  }
  checkChat(person, chatId) {
    const chat = typeof chatId === "string" ? (this.chats() ?? []).find((one) => one?.id === chatId) : undefined;
    if (!chat || !inChat(this.team(), chat, person)) throw new Failure("This chat no longer exists.");
  }
  /** Puts one of the person's chats in a section, or in none (`null`). */
  set(person, chatId, sectionId) {
    const held = this.for(person);
    this.checkChat(person, chatId);
    const { [chatId]: _was, ...of } = held.of;
    if (sectionId != null) {
      if (!held.list.some((section) => section.id === sectionId)) throw new Failure(GONE);
      of[chatId] = sectionId;
    }
    this.save(person, { ...held, of });
    return null;
  }
}
