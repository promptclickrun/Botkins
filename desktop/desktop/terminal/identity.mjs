// Who this command line sends as, when it is not the person.
//
// An agent that lives outside Botkins (Muse, say) reaches a bot through `botkins chat`, and
// without this its messages would look like the owner's own. So one identity may be set for this
// host (`botkins identity set …`), and every message the control socket sends then carries it as
// the message's `from`, unless the caller says not to (`--no-identity`):
//
//   { kind: "agent", agentId: "agent_" + 32 lowercase hex, name, role?, about?, source?,
//     emoji?, hostName?, via: "external" }
//
// That is the whole marker. It holds no botId, chatId or hostId: an outside agent is not a bot of
// this workspace, and nothing in it may be read as one. The id is minted here, on the first set,
// and never taken from a caller, so a rename keeps it and a caller cannot borrow another agent's.
//
// The identity lives in <dataDir>/agent-identity.json, this user only (0600, written atomically),
// beside telemetry.json and for the same reason: it is this host's own, not a setting of the
// workspace and not a line of the terminal host's config, so the desktop app's socket has it too.
// Clearing takes the name and the rest away and keeps the id in the file, so setting an identity
// again later is the same agent coming back, not a new one. Only a missing file or that id alone
// means no identity. A broken file must never turn an agent's message into the owner's.
//
// Every field is one line of plain text. Control characters, marks that turn text around and
// characters that take no room are refused (desktop/shown-text.mjs, the wide list), and so are
// [ and ]: brackets are how a message says who sent it, so a name that held them could be made
// to look like somebody else's mark. Refused, never quietly stripped, so the caller hears about
// it and can choose another name. The wide list also turns away an emoji built from a joiner or
// a variation selector (a family, a heart with its selector): one plain emoji is what fits here.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomic } from "../atomic-write.mjs";
import { agentOriginOf } from "../child-work.mjs";
import { hasUnshown } from "../shown-text.mjs";

export const AGENT_IDENTITY_FILE = "agent-identity.json";
// Only the in-process control API can stamp a project launch. A JSON or IPC caller cannot supply this key.
export const PROJECT_SENDER = Symbol("project sender");

/** Check the turn that asked, not the current identity file or a later send queued in this chat. */
export function externalPermission(workspace, request) {
  if (request?.kind !== "permission") return false;
  const task = workspace.interactions.entries?.get(request.id)?.task ?? workspace.active.get(request.chatId);
  return !!agentOriginOf(task);
}

/** An outside agent's id, as this file mints it and as a message's `from` carries it. */
export const AGENT_ID = /^agent_[0-9a-f]{32}$/;
/** The fields an identity holds, and how long each may be (in characters, as JavaScript counts them). */
export const IDENTITY_LIMITS = { name: 60, role: 80, about: 240, source: 40, emoji: 16, hostName: 60 };
/** What a caller may set. `hostName` is this computer's own name at the moment a message is sent, so it is never set or kept. */
export const IDENTITY_FIELDS = ["name", "role", "about", "source", "emoji"];
const LABELS = { name: "The agent's name", role: "The agent's role", about: "The about text", source: "The source", emoji: "The emoji", hostName: "This computer's name" };

/** A refusal in plain words, with a code a script can test. The control socket turns it into its own error. */
export class IdentityError extends Error {
  constructor(message, code = "BAD_ARGUMENT") {
    super(message);
    this.name = "IdentityError";
    this.code = code;
  }
}

/**
 * One field, checked: the text trimmed, or null when there is none (nothing, or nothing but
 * spaces). Anything else that is wrong is refused in plain words, never fixed up quietly.
 */
export function identityField(field, value) {
  if (value === undefined || value === null) return null;
  const label = LABELS[field] ?? "That";
  if (typeof value !== "string") throw new IdentityError(label + " is text, in one line.");
  const text = value.trim();
  if (!text) return null;
  if (text.length > IDENTITY_LIMITS[field]) throw new IdentityError(label + " is too long: " + IDENTITY_LIMITS[field] + " characters at most.");
  if (/[[\]<>]/.test(text)) throw new IdentityError(label + " can't hold [, ], < or >. Brackets are how a message says who sent it and where a quoted conversation ends, so a name with them could look like somebody else or close the quote early.");
  if (hasUnshown(text)) throw new IdentityError(label + " can't hold control characters, marks that turn text around, or characters that take no room. It is one line of plain text.");
  return text;
}

/** The same check, answering null instead of refusing: for a field nobody chose here, like this computer's name. */
const fieldOrNone = (field, value) => {
  try {
    return identityField(field, value);
  } catch {
    return null;
  }
};

/**
 * The marker a message carries as its `from`, or null when no identity is set. `hostName` is the
 * name of the computer the message was sent from; one that does not fit the rule above (too long,
 * brackets in it) is left out rather than cut down, and never stops the message.
 */
export function externalAgentFrom(identity, hostName) {
  if (typeof identity?.agentId !== "string" || !AGENT_ID.test(identity.agentId) || !identity.name) return null;
  const host = fieldOrNone("hostName", hostName);
  return {
    kind: "agent",
    agentId: identity.agentId,
    name: identity.name,
    ...(identity.role && { role: identity.role }),
    ...(identity.about && { about: identity.about }),
    ...(identity.source && { source: identity.source }),
    ...(identity.emoji && { emoji: identity.emoji }),
    ...(host && { hostName: host }),
    via: "external",
  };
}

/**
 * This host's agent identity, read from the file each time it is asked for (so a set from one
 * command line is seen by the next message, with nothing kept in memory to go stale).
 *
 * @param options.dataDir  Where agent-identity.json lives, or a function that answers it. Read
 *   lazily, on each call, and it may be missing: a service built without paths (a stand-in in a
 *   test) simply has no identity, and only a set says so out loud.
 * @param options.log      (line) → one line in the service's log, for a file that can't be read.
 * @returns { file(), get(), set(fields), clear() }  `get` and `clear` answer the identity as
 *   { agentId, name, role?, about?, source?, emoji? }, or null when none is set.
 */
export function createAgentIdentity({ dataDir, log } = {}) {
  const file = () => {
    const found = typeof dataDir === "function" ? dataDir() : dataDir;
    return typeof found === "string" && found ? join(found, AGENT_IDENTITY_FILE) : null;
  };
  // One line for one bad file, not one for every message sent while it sits there.
  let complained = null;
  const invalid = (path, why, mark, agentId = null) => {
    const said = path + " " + why + " " + mark;
    const problem = "The agent identity in " + path + " " + why + ". Fix the file, set or clear the identity, or use --no-identity to send as yourself.";
    if (complained !== said) {
      complained = said;
      try {
        log?.(problem);
      } catch {
        // The caller still gets the refusal if the log can't be written.
      }
    }
    return { agentId, identity: null, problem };
  };

  /**
   * The file as it stands: { agentId, identity, problem?, unreadable? }. `agentId` is the id worth keeping
   * even when the rest is not an identity (a cleared file, or one somebody edited badly), and
   * `identity` is set only when the whole of it passes the same checks a set does. A file that
   * is there but can't be read at all is `unreadable`: nothing may be written over it blind, or
   * the id in it would be lost without anybody being told.
   */
  const read = () => {
    const path = file();
    if (!path) return { agentId: null, identity: null };
    let bytes;
    try {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry) return { agentId: null, identity: null };
      if (!entry.isFile()) return { ...invalid(path, "is not a regular file", entry.mode), unreadable: true };
      bytes = readFileSync(path);
    } catch (error) {
      return { ...invalid(path, "can't be read (" + (error?.code ?? "an error") + ")", error?.code ?? ""), unreadable: true };
    }
    let saved;
    try {
      saved = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return invalid(path, "is not valid UTF-8 JSON", bytes.length);
    }
    if (typeof saved?.agentId !== "string" || !AGENT_ID.test(saved.agentId)) return invalid(path, "holds no agent id this version knows", bytes.length);
    const agentId = saved.agentId;
    const keys = Object.keys(saved);
    if (keys.length === 1) return { agentId, identity: null };
    if (keys.some((key) => key !== "agentId" && !IDENTITY_FIELDS.includes(key))) return invalid(path, "holds an unknown field", bytes.length, agentId);
    try {
      const identity = { agentId };
      for (const field of IDENTITY_FIELDS) {
        const value = identityField(field, saved[field]);
        if (field === "name" && !value) throw new IdentityError("no name");
        if (value) identity[field] = value;
      }
      complained = null;
      return { agentId, identity };
    } catch {
      return invalid(path, "holds an invalid name or profile field", bytes.length, agentId);
    }
  };

  const write = (state) => {
    const path = file();
    if (!path) throw new IdentityError("This copy of Botkins has no data folder to keep an agent identity in.", "UNSUPPORTED");
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      // writeAtomic makes the file 0600 and puts it in place in one rename (desktop/atomic-write.mjs).
      writeAtomic(path, JSON.stringify(state, null, 2) + "\n");
    } catch (error) {
      throw new IdentityError("The agent identity could not be saved in " + path + ": " + (error?.message ?? error) + ".", "IDENTITY_NOT_SAVED");
    }
    complained = null;
  };
  const readable = () => {
    const state = read();
    if (state.unreadable) throw new IdentityError("The agent identity in " + file() + " can't be read, so it was left as it is rather than written over. Look at that file's permissions, then try again.", "IDENTITY_NOT_SAVED");
    return state;
  };

  return {
    file,
    /** Only a missing or explicitly cleared identity permits an ordinary person send. */
    get() {
      const state = read();
      if (state.problem) throw new IdentityError(state.problem, "IDENTITY_INVALID");
      return state.identity;
    },
    /**
     * Sets the identity and answers it. A name is always needed. A field that is named changes,
     * one given as "" or null is taken away, and one left out stays as it was, so a rename keeps
     * the role and the rest. The id is the one already in the file, or a new one minted here.
     */
    set(fields) {
      if (fields === null || typeof fields !== "object" || Array.isArray(fields)) throw new IdentityError("Give the agent identity as an object with a name, and a role, an about, a source or an emoji if you like.");
      if (Object.keys(fields).some((key) => !IDENTITY_FIELDS.includes(key))) throw new IdentityError("An agent identity holds a name, a role, an about, a source and an emoji, and nothing else. Its id is minted here, and it is not a bot of this workspace.");
      const given = {};
      for (const field of IDENTITY_FIELDS) if (fields[field] !== undefined) given[field] = identityField(field, fields[field]);
      if (!given.name) throw new IdentityError("Give the agent a name. It is the name its messages go out under.");
      const before = readable();
      const identity = { agentId: before.agentId ?? "agent_" + randomBytes(16).toString("hex") };
      for (const field of IDENTITY_FIELDS) {
        const value = field in given ? given[field] : (before.identity?.[field] ?? null);
        if (value) identity[field] = value;
      }
      write(identity);
      return identity;
    },
    /**
     * Takes the identity away, so messages go out as the person again, and keeps the id in the
     * file: setting one later is the same agent. A file with no id worth keeping goes altogether.
     */
    clear() {
      const path = file();
      if (!path) return null;
      const { agentId } = readable();
      if (agentId) write({ agentId });
      else {
        try {
          rmSync(path, { force: true });
        } catch (error) {
          throw new IdentityError("The agent identity in " + path + " could not be taken away: " + (error?.message ?? error) + ".", "IDENTITY_NOT_SAVED");
        }
        complained = null;
      }
      return null;
    },
  };
}
