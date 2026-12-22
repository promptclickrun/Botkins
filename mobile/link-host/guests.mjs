// The door for guests ("channel-guests-v1"): sealed requests from a browser that opened a guest link.
//
// A guest has no pairing, no device and no part of the team. Nothing here reaches `rpc`, a method of the link or the
// workspace's state: a request becomes `backend.guests("enter" | "call", …)` (desktop/guests.mjs) or nothing at all,
// and that side checks the link, its time, its secret and the channel again on every one of them.
//
// On the wire a guest's request is a `profile` request with `guest: 1`, so a relay from before guests carries it.
//   open  { guest: 1, l: link id, e: the browser's public key, box }   box: { s: secret, name?, visitor? }
//         → { guest: 1, e: this computer's one-time key, box }         box: { ok } or { refused, message? }
//   call  { guest: 1, s: session, n: number, box }                     box: { op, args }
//         → { guest: 1, box }                                          the same, under the same number
//   { guest: 1, lost: true } asks the browser to open the link again; { guest: 1, slow: true } to wait.
// The opening is sealed to this computer's key, which the link carries, so the relay sees neither the secret nor a
// refusal. Everything after it is sealed with keys made from both one-time keys too: a link that gets out later opens
// no conversation the relay kept.
import { createHash } from "node:crypto";
import { agree, b64u, box, hkdf, newKeyPair, open, random, seal, seqNonce, unb64u, unbox } from "./crypto.mjs";

export const GUESTS = "channel-guests-v1";
export const GUEST_METHODS = ["guestLinks", "createGuestLink", "updateGuestLink", "renewGuestLink", "turnOffGuestLink", "previewGuests"];
export const GUEST_INFO = { open: "botkins/guest/open/v1", answer: "botkins/guest/answer/v1", toHost: "botkins/guest/c2s/v1", toGuest: "botkins/guest/s2c/v1" };

const IDLE = 30 * 60_000;
const MAX_SESSIONS = 300;
const PER_GUEST = 6;
const OPENS = { each: 20, all: 200, window: 60_000 };
const ENDED = new Set(["off", "expired", "archived", "gone"]);
const ID = /^[A-Za-z0-9_-]{16}$/;
const SESSION = /^[A-Za-z0-9_-]{22}$/;
const json = (value) => Buffer.from(JSON.stringify(value), "utf8");

export class GuestDoor {
  /**
   * @param keys   () => { publicKey, privateKey }: this computer's link keys
   * @param ask    (action, ...args) => { ok } or { refused, message? }: the workspace's own half
   */
  constructor({ keys, ask, now = Date.now }) {
    Object.assign(this, { keys, ask, now });
    this.sessions = new Map();
    this.opens = new Map(); // where from → times
    this.used = new Set(); // one-time keys already answered, so a copy of an opening does nothing
  }
  async receive(message, from = "") {
    if (typeof message.box !== "string") return { guest: 1, lost: true };
    return message.l === undefined ? this.call(message) : this.open(message, from);
  }
  /** Whether this source, or everyone together, has opened too many links lately. */
  crowded(from) {
    const now = this.now();
    let all = 0;
    for (const [source, times] of this.opens) {
      const recent = times.filter((t) => now - t < OPENS.window);
      if (recent.length) this.opens.set(source, recent);
      else this.opens.delete(source);
      all += recent.length;
    }
    const mine = this.opens.get(from) ?? [];
    if (mine.length >= OPENS.each || all >= OPENS.all) return true;
    this.opens.set(from, [...mine, now]);
    return false;
  }
  async open({ l: linkId, e, box: sealed }, from) {
    if (this.crowded(from)) return { guest: 1, slow: true };
    let theirs, first, asked;
    try {
      theirs = unb64u(e);
      if (!ID.test(linkId) || theirs.length !== 32 || this.used.has(e)) throw new Error();
      first = agree(this.keys(), theirs);
      asked = unbox(hkdf(first, theirs, GUEST_INFO.open), sealed, "guest-open:" + linkId);
      if (typeof asked?.s !== "string" || asked.s.length > 100) throw new Error();
    } catch {
      return { guest: 1, lost: true };
    }
    this.used.add(e);
    if (this.used.size > 2000) this.used.delete(this.used.values().next().value);

    const pair = newKeyPair();
    const both = Buffer.concat([first, agree(pair, theirs)]);
    const salt = Buffer.concat([theirs, pair.publicKey]);
    const answer = (value) => ({ guest: 1, e: b64u(pair.publicKey), box: box(hkdf(both, salt, GUEST_INFO.answer), value, "guest-open:" + linkId) });
    // Only what the secret hashes to goes on (desktop/guests.mjs secretHash), so it is in no message, log or crash report past here.
    const hash = createHash("sha256").update("botkins-guest-v1\0" + asked.s).digest("base64url");
    const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : undefined);
    const entered = await this.ask("enter", { linkId, hash, name: text(asked.name, 200), visitor: text(asked.visitor, 100) });
    if (!entered?.ok?.who) return answer(entered);
    const { who, visitor } = entered.ok;
    this.sweep(who.guestId);
    const id = b64u(random(16));
    this.sessions.set(id, { who, n: -1, at: this.now(), toHost: hkdf(both, salt, GUEST_INFO.toHost), toGuest: hkdf(both, salt, GUEST_INFO.toGuest) });
    return answer({ ok: { session: id, ...(visitor && { visitor }) } });
  }
  sweep(guestId) {
    const now = this.now();
    for (const [id, session] of this.sessions) if (now - session.at > IDLE) this.sessions.delete(id);
    const mine = [...this.sessions].filter(([, session]) => session.who.guestId === guestId);
    for (const [id] of mine.slice(0, Math.max(0, mine.length - PER_GUEST + 1))) this.sessions.delete(id);
    while (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
  }
  async call({ s: id, n, box: sealed }) {
    const session = typeof id === "string" && SESSION.test(id) ? this.sessions.get(id) : undefined;
    if (!session || this.now() - session.at > IDLE) return { guest: 1, lost: true };
    let asked;
    try {
      // Each number is used once, in order: a copied request is refused before it is read.
      if (!Number.isSafeInteger(n) || n <= session.n) throw new Error();
      asked = JSON.parse(open(session.toHost, seqNonce(n), unb64u(sealed), "guest:" + id).toString("utf8"));
    } catch {
      return { guest: 1, lost: true };
    }
    session.n = n;
    session.at = this.now();
    this.sessions.delete(id);
    this.sessions.set(id, session);
    const answer = (await this.ask("call", session.who, String(asked?.op), asked?.args)) ?? { refused: "busy" };
    if (ENDED.has(answer.refused)) this.sessions.delete(id);
    return { guest: 1, box: b64u(seal(session.toGuest, seqNonce(n), json(answer), "guest:" + id)) };
  }
}

const refuse = (message) => { throw new Error(message); };
/** The owner's calls about guests, cut to their shape: a channel first (a project or a topic channel), then a link and what to change. */
export function guestArgs(method, args) {
  if (!GUEST_METHODS.includes(method)) return null;
  const [channel, second, third] = args;
  if (typeof channel !== "string" || !channel || channel.length > 200) refuse("Unknown channel");
  if (method === "guestLinks" || method === "previewGuests") return [channel];
  const patch = method === "createGuestLink" ? second : third;
  if (method !== "createGuestLink" && (typeof second !== "string" || !ID.test(second))) refuse("Unknown guest link");
  if (method === "renewGuestLink" || method === "turnOffGuestLink") return [channel, second];
  const out = {};
  if (patch !== undefined && patch !== null) {
    if (typeof patch !== "object" || Array.isArray(patch)) refuse("Choose what the guest can do.");
    if (patch.name !== undefined) out.name = typeof patch.name === "string" && patch.name.length <= 200 ? patch.name : refuse("Use a shorter name.");
    if (patch.access !== undefined) out.access = ["read", "write"].includes(patch.access) ? patch.access : refuse("Choose what the guest can do: read, or read and write.");
    if (patch.expiresAt !== undefined) out.expiresAt = Number.isFinite(patch.expiresAt) ? patch.expiresAt : refuse("Choose when the link expires.");
  }
  return method === "createGuestLink" ? [channel, out] : [channel, second, out];
}
