// One live card per task or thread in a project chat ("project-coordinator-v1"). A new event for a card that is
// already in the chat takes the old message out and adds the updated card at the end, so the chat holds one copy and
// it reads as the latest news. Shared by the computer's coordinator (desktop/coordinator.mjs) and the demo host.
//
// A card is keyed `task:<taskId>` (tasks and epics) or `thread:<chatId>` (threads). A task whose chat already has a
// thread card folds into that card, and the card keeps the key it was first given. Cards saved before keys existed
// have none and are never matched or moved.

/** How many events a card's trail keeps. */
export const CARD_HISTORY = 12;
/** What makes an event new: the same values again are the same event, and nothing is posted. */
const EVENT_FIELDS = ["kind", "state", "stage", "needsYou", "summary"];

/** A card's key, or null when it names neither its task nor its thread. */
export function projectCardKey(card) {
  if (card?.kind === "thread") return card.chatId ? "thread:" + card.chatId : null;
  return card?.taskId ? "task:" + card.taskId : null;
}

/** The index of the keyed card in `messages` that `card` updates, or -1. */
export function findProjectCard(messages, card) {
  const key = projectCardKey(card);
  if (!key) return -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const held = messages[i]?.projectCard;
    if (!held?.key) continue;
    if (held.key === key) return i;
    // Two different tasks are never one card, even when they share a chat.
    if (held.taskId && card.taskId && held.taskId !== card.taskId) continue;
    if (card.taskId && held.taskId === card.taskId) return i;
    if (card.chatId && held.chatId === card.chatId) return i;
  }
  return -1;
}

/**
 * A message at `index` was taken out: every place a chat remembers "read up to here" by message index moves back one
 * when it was past it, so the messages after it are neither read again nor skipped.
 */
export function shiftChatCursors(chat, index) {
  const shift = (holder, field) => {
    if (holder && Number.isFinite(holder[field]) && holder[field] > index) holder[field] -= 1;
  };
  for (const member of Object.values(chat.members ?? {})) {
    shift(member, "seen");
    for (const session of Object.values(member?.sessions ?? {})) shift(session, "through");
  }
  for (const session of Object.values(chat.sessions ?? {})) shift(session, "through");
  shift(chat.compacted, "through");
  shift(chat.canvasClear, "before");
}

/**
 * Posts `card` in `chat`: a new message at the end, replacing the card's earlier copy if there is one. The card gets
 * its key, a per-chat event number (`seq`, which only goes up) and a trail of its last CARD_HISTORY events; its state,
 * stage, summary and needsYou are the newest event's. `text(card)` writes the message's plain text, `id()` a new
 * message id. Returns { message, removed } (`removed` is the old copy's index, or -1), or null when the event is the
 * same as the card already shows.
 */
export function placeProjectCard(chat, card, { now = Date.now(), id, text }) {
  const index = findProjectCard(chat.messages, card);
  const old = index >= 0 ? chat.messages[index] : null;
  const prev = old?.projectCard;
  if (prev && EVENT_FIELDS.every((field) => (prev[field] ?? null) === (card[field] ?? null))) return null;
  const key = prev?.key ?? projectCardKey(card);
  const entry = { state: card.state, ...(card.stage && { stage: card.stage }), at: now };
  const earlier = prev ? prev.history ?? [{ state: prev.state, ...(prev.stage && { stage: prev.stage }), at: prev.at ?? old.time ?? now }] : [];
  // What the old event said (its summary, stage, needsYou, a wake verdict) is not carried over; who and where are.
  const { summary: _summary, stage: _stage, needsYou: _needsYou, wake: _wake, history: _history, seq: _seq, ...kept } = prev ?? {};
  const seq = (Number.isFinite(chat.cardSeq) ? chat.cardSeq : 0) + 1;
  chat.cardSeq = seq;
  const next = { ...kept, ...card, ...(key && { key }), at: now, seq, history: [...earlier, entry].slice(-CARD_HISTORY) };
  if (index >= 0) {
    chat.messages.splice(index, 1);
    shiftChatCursors(chat, index);
    // Messages after it moved up one: a client holding earlier pages by index reads the chat again (parts.mjs chatPart).
    chat.layout = (Number.isFinite(chat.layout) ? chat.layout : 0) + 1;
  }
  const message = { ...(old?.id ? { id: old.id } : id ? { id: id() } : {}), role: "assistant", text: text(next), time: now, projectCard: next };
  chat.messages.push(message);
  return { message, removed: index };
}
