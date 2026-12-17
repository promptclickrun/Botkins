import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./atomic-write.mjs";
import { PROFILE_CONFLICT, readProfile, writeProfile } from "./bot-profile-files.mjs";

const file = "PERSONALITY.md";
const storePath = ws => join(ws.dir, "personalities.json");
const currentText = (ws, botId) => botId === null ? "" : readProfile(ws, botId, file);

// Never include the owner's library in workspace snapshots, bot exports or model context.
function load(ws) {
  const path = storePath(ws);
  let fd;
  try {
    if (!lstatSync(path).isFile()) throw new Error("Use a regular file for the personality library.");
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Use a regular file for the personality library.");
    const data = JSON.parse(readFileSync(fd, "utf8"));
    if (!Array.isArray(data?.items) || !data.items.every(item => item &&
        [item.id, item.revision, item.name, item.text].every(value => typeof value === "string")) ||
        !data.assigned || typeof data.assigned !== "object" || Array.isArray(data.assigned)) {
      throw new Error("The personality library is damaged. Restore it from a backup before editing.");
    }
    return data;
  } catch (error) {
    if (error.code === "ENOENT") return { items: [], assigned: {} };
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function view({ items, assigned }, botId, current) {
  // Edits through the file editor, the CLI or the bot itself turn an assignment into a custom copy.
  const active = botId && items.find(item => item.id === assigned[botId] && item.text === current);
  return { items, current, ...(active && { activeId: active.id }) };
}

export function personalities(ws, botId) {
  return view(load(ws), botId, currentText(ws, botId));
}

function uniqueName(items, name) {
  const taken = new Set(items.map(item => item.name.toLowerCase()));
  let next = name;
  for (let i = 2; taken.has(next.toLowerCase()); i++) next = `${name} (${i})`;
  return next;
}

function savedItem(items, action) {
  const found = items.find(item => item.id === action.id);
  if (!found || found.revision !== action.revision) throw new Error("This personality changed. Reload the library and try again.");
  return found;
}

export function setPersonality(ws, market, botId, action) {
  const current = currentText(ws, botId);
  const state = load(ws);
  const { items, assigned } = state;
  let newInstall;
  let target;
  let next = current;
  switch (action?.op) {
    case "save": {
      const original = action.id === undefined ? null : savedItem(items, action);
      const name = typeof action.name === "string" && action.name.trim();
      if (!name || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) throw new Error("Give this personality a name on one line.");
      if (typeof action.text !== "string" || !action.text.trim()) throw new Error("Enter the personality's voice and style.");
      if (items.some(item => item !== original && item.name.toLowerCase() === name.toLowerCase())) throw new Error("Choose a different name. That personality already exists.");
      const item = { id: original?.id ?? randomUUID(), name, text: action.text, revision: randomUUID() };
      if (original) items[items.indexOf(original)] = item;
      else items.push(item);
      break;
    }
    case "remove": {
      const item = savedItem(items, action);
      items.splice(items.indexOf(item), 1);
      for (const id of Object.keys(assigned)) if (assigned[id] === item.id) delete assigned[id];
      break;
    }
    case "install": {
      const review = market.recall(action.token);
      if (review.kind !== "personality" || review.botId !== botId) throw new Error("Review this personality again for the selected bot.");
      const { source, text } = review;
      let copy = items.find(item => item.source?.id === source.id && item.source.version === source.version && item.text === text);
      if (!copy) {
        copy = { id: randomUUID(), name: uniqueName(items, source.name), text, source, revision: randomUUID() };
        newInstall = copy;
      }
      if (action.previous !== undefined) {
        if (review.current !== current) throw new Error(PROFILE_CONFLICT);
        target = copy;
      }
      break;
    }
    case "assign":
      target = savedItem(items, action);
      break;
    case "clear":
      target = null;
      break;
    default:
      throw new Error("Choose a personality action.");
  }
  if (target !== undefined) {
    if (!botId) throw new Error("Choose a bot first.");
    if (current !== action.previous) throw new Error(PROFILE_CONFLICT);
    next = target?.text ?? "";
    if (target && current !== next && current.trim() && !items.some(item => item.text === current)) {
      // Only the backup may outlive a failed swap. Keep the old assignment until the file is safe.
      const name = uniqueName(newInstall ? [...items, newInstall] : items, `${ws.bot(botId).name} custom`);
      items.push({ id: randomUUID(), name, text: current, revision: randomUUID() });
      writeAtomic(storePath(ws), JSON.stringify(state));
    }
    if (next !== current) writeProfile(ws, botId, { file, text: next, expectedText: current });
    if (target) assigned[botId] = target.id;
    else delete assigned[botId];
  }
  if (newInstall) items.push(newInstall);
  try {
    writeAtomic(storePath(ws), JSON.stringify(state));
  } catch (error) {
    if (next === current) throw error;
    try {
      writeProfile(ws, botId, { file, text: current, expectedText: next });
    } catch (rollback) {
      throw new AggregateError([error, rollback], "Could not save the library or restore the previous personality. Check PERSONALITY.md before retrying.", { cause: error });
    }
    throw error;
  }
  if (action.op === "install") market.reviews.delete(action.token);
  return view(state, botId, next);
}
