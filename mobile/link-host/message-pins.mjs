// Private message pins ("message-pins-v1"). A pin belongs to the person who made it,
// not to the workspace chat, so it lives beside that person's other chat marks in team.views.
import { Failure } from "./tools.mjs";
import { inChat, messagePinsOf } from "./team.mjs";

const PREVIEW = 240;
const number = (value) => Number.isSafeInteger(value) && value >= 0;
const forkOf = (value) => value == null ? undefined : typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
const identity = (index, fork) => JSON.stringify([fork ?? null, index]);

function previewOf(message) {
  const text = [message?.text, message?.content].find((value) => typeof value === "string" && value.trim());
  if (text) return text.trim().slice(0, PREVIEW);
  const attachment = Array.isArray(message?.attachments) ? message.attachments.find((file) => typeof file?.name === "string" && file.name.trim())?.name : undefined;
  if (attachment) return attachment.trim().slice(0, PREVIEW);
  const card = [message?.actionCard?.title, message?.card?.title, ...(Array.isArray(message?.cards) ? message.cards.map((item) => item?.title) : [])].find((value) => typeof value === "string" && value.trim());
  return (card || "Message").trim().slice(0, PREVIEW);
}

function sourceOf(chat, fork) {
  if (!chat?.main) return fork === undefined ? chat : null;
  const id = fork ?? chat.activeFork;
  if (!id) return fork === undefined && !chat.activeFork ? chat : null;
  const known = id === chat.activeFork || (Array.isArray(chat.forks) && chat.forks.some((one) => one?.id === id));
  if (!known) return null;
  if (id === chat.activeFork) return chat;
  const saved = chat.savedForks?.[id];
  return saved && typeof saved === "object" ? { ...chat, ...saved } : null;
}

function sourceMessage(chat, index, fork) {
  const source = sourceOf(chat, fork);
  const messages = source?.messages;
  return Array.isArray(messages) && index < messages.length ? messages[index] : null;
}

function knowsFork(chat, fork) {
  if (fork === undefined) return true;
  if (!chat?.main) return false;
  return fork === chat.activeFork || (Array.isArray(chat.forks) && chat.forks.some((one) => one?.id === fork));
}

export class MessagePins {
  constructor({ team, setTeam, chats }) { Object.assign(this, { team, setTeam, chats }); }
  for(person, chatId) { return messagePinsOf(this.team(), person, chatId); }
  save(person, chatId, pins) {
    const team = this.team();
    const views = { ...(team.views ?? {}) };
    const view = { ...(views[person] ?? {}) };
    const messagePins = { ...(view.messagePins ?? {}) };
    if (pins.length) messagePins[chatId] = pins; else delete messagePins[chatId];
    if (Object.keys(messagePins).length) view.messagePins = messagePins; else delete view.messagePins;
    views[person] = view;
    this.setTeam({ ...team, views });
  }
  chat(person, chatId) {
    const chat = typeof chatId === "string" ? (this.chats() ?? []).find((one) => one?.id === chatId) : undefined;
    if (!chat || !inChat(this.team(), chat, person)) throw new Failure("This chat no longer exists.");
    return chat;
  }
  /** Add or remove one message pin. Removal uses only the saved fork/index identity. */
  set(person, chatId, index, pinned, time, fork) {
    const chat = this.chat(person, chatId);
    if (!number(index)) throw new Failure("That message is no longer available.");
    if (typeof pinned !== "boolean") throw new Failure("Choose whether to pin the message.");
    const checkedFork = forkOf(fork);
    if (checkedFork === null) throw new Failure("That fork is no longer available.");
    const actualFork = checkedFork ?? (chat.main && typeof chat.activeFork === "string" && chat.activeFork ? chat.activeFork : undefined);
    const held = this.for(person, chatId);
    const key = identity(index, actualFork);
    const existing = held.find((pin) => identity(pin.index, pin.fork) === key);
    if (!pinned) {
      if (!existing) return null;
      if (time != null && (!Number.isFinite(time) || existing.time !== time)) return null;
      this.save(person, chatId, held.filter((pin) => identity(pin.index, pin.fork) !== key));
      return null;
    }
    if (!knowsFork(chat, actualFork)) throw new Failure("That fork is no longer available.");
    const message = sourceMessage(chat, index, actualFork);
    if (!message) throw new Failure("That message is no longer available.");
    const checkedTime = time == null ? undefined : time;
    if (checkedTime !== undefined && (!Number.isFinite(checkedTime) || (message.time ?? undefined) !== checkedTime)) throw new Failure("The message changed. Choose it again.");
    const pin = { index, preview: previewOf(message), ...(Number.isFinite(message.time) && { time: message.time }), ...(actualFork !== undefined && { fork: actualFork }), pinnedAt: Date.now() };
    if (existing && existing.time === pin.time) return null;
    this.save(person, chatId, [...held.filter((one) => identity(one.index, one.fork) !== key), pin]);
    return null;
  }
}
