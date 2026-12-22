// A channel's guest links, for both apps ("channel-guests-v1"; the host's side is desktop/desktop/guests.mjs).
//
// A guest link lets someone without Botkins into one channel from a browser. The host decides everything: these are the
// shapes it answers with and the words both apps say about them.

export const GUESTS = "channel-guests-v1";
export const GUEST_DAY = 24 * 60 * 60_000;
export const GUEST_NAME_MAX = 40;

export type GuestAccess = "read" | "write";
export type GuestLink = {
  id: string; name: string; access: GuestAccess; state: "on" | "expired" | "off";
  createdAt: number; expiresAt: number; offAt?: number; lastVisitAt?: number;
  /** A bot made it for the owner. It has no address yet: `renewGuestLink` gives one, to the owner alone. */
  waiting?: boolean;
  /** The computer's address changed since: this link opens nothing until it gets a new one. */
  moved?: boolean;
  guests: { id: string; name: string; lastVisitAt: number }[];
};
/** `ready`: the relay is on, so a link can be made. */
export type GuestLinks = { links: GuestLink[]; ready: boolean };
export type GuestPatch = { name?: string; access?: GuestAccess; expiresAt?: number };
/** The whole address is only in this answer, once: the computer keeps no copy of its secret. */
export type MadeGuestLink = { link: GuestLink; url: string };
type By = { kind: "person" | "guest" | "bot"; name: string };
type PreviewFile = { id: string; name: string; size: number };
/** What a guest would read, exactly as their browser gets it. */
export type GuestPreview = {
  channel: { title: string; purpose: string };
  bots: { name: string }[];
  messages: { id: string; by: By; text: string; at: number; files?: PreviewFile[] }[];
  files: PreviewFile[];
  wiki: { id: string; title: string; summary: string }[];
  notes: { id: string; kind: string; text: string; by: string }[];
};
/** `channel` is a channel's id: a project's, or a topic channel's chat. */
export type GuestCalls = {
  guestLinks(channel: string): GuestLinks;
  createGuestLink(channel: string, input?: GuestPatch): MadeGuestLink;
  updateGuestLink(channel: string, id: string, patch: GuestPatch): GuestLink;
  /** A new address for the same guests. The old one, and everyone who has it open, stops at once. */
  renewGuestLink(channel: string, id: string): MadeGuestLink;
  /** Ends it for everyone who has it open, at once. */
  turnOffGuestLink(channel: string, id: string): GuestLink;
  previewGuests(channel: string): GuestPreview;
};

export const GUEST_ACCESS: readonly { value: GuestAccess; label: string; detail: string }[] = [
  { value: "write", label: "Read and write", detail: "Read, write, comment, attach files and ask the channel's bots." },
  { value: "read", label: "Read only", detail: "Read the chat, wiki, notes and files." },
];
export const GUEST_EXPIRY: readonly { days: number; label: string }[] = [
  { days: 1, label: "1 day" }, { days: 7, label: "7 days" }, { days: 30, label: "30 days" }, { days: 90, label: "90 days" },
];
export const GUEST_DAYS = 7;

const date = (at: number, now: number) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric", ...(new Date(at).getFullYear() !== new Date(now).getFullYear() && { year: "numeric" }) });
/** How long ago, or until, in a few words. */
export function guestTime(at: number, now: number): string {
  const minutes = Math.round((now - at) / 60_000);
  if (minutes < 0) {
    const hours = Math.round(-minutes / 60);
    return hours < 1 ? "within the hour" : hours < 24 ? "in " + hours + (hours === 1 ? " hour" : " hours") : "on " + date(at, now);
  }
  if (minutes < 2) return "just now";
  if (minutes < 60) return minutes + " minutes ago";
  const hours = Math.round(minutes / 60);
  return hours < 24 ? hours + (hours === 1 ? " hour ago" : " hours ago") : "on " + date(at, now);
}
export const guestLinkName = (link: Pick<GuestLink, "name" | "guests">) => link.guests.map((g) => g.name).join(", ") || link.name || "Guest link";
/** Before a working link gets a new address: what that ends, and what it keeps. */
export const GUEST_RENEW = "The old address stops working at once, and pages open with it close. Send the new one to everyone who still needs to get in. They keep their names.";
/** What a link allows and until when, then when someone last came. */
export function guestLinkDetail(link: GuestLink, now: number): string {
  const can = link.access === "write" ? "Reads and writes" : "Reads only";
  const until = link.state === "off" ? "turned off " + guestTime(link.offAt ?? link.expiresAt, now) : link.state === "expired" ? "expired " + guestTime(link.expiresAt, now) : "ends " + guestTime(link.expiresAt, now);
  return can + " · " + until + " · " + (link.waiting ? "ready to send" : link.lastVisitAt ? "last visit " + guestTime(link.lastVisitAt, now) : "not opened yet");
}
/** Who is in through a link that still works, for a channel's members (shared/channel.ts ChannelGuest). */
export const guestMembers = (links: readonly GuestLink[]) =>
  links.filter((l) => l.state === "on").flatMap((l) => l.guests.map((g) => ({ id: g.id, name: g.name, access: l.access, expiresAt: l.expiresAt })));

/** What a guest finds in the channel, said in one line. */
export function previewCounts(view: Pick<GuestPreview, "messages" | "wiki" | "notes" | "files">): string {
  const some = (n: number, one: string, many: string) => (n ? [n + " " + (n === 1 ? one : many)] : []);
  const all = [...some(view.messages.length, "message", "messages"), ...some(view.wiki.length, "wiki page", "wiki pages"), ...some(view.notes.length, "note", "notes"), ...some(view.files.length, "file", "files")];
  return all.length ? all.join(", ") : "Nothing here yet";
}
