// What the "@" and "#" menus put on the composer's rail besides records (records travel as
// mentions and the computer turns them into context, desktop/mentions.mjs). People, bots and pull
// requests picked there never show in the message box. They join the message text only when it is
// sent, because a group chat routes on "@Name", a person is notified by it, and every harness reads
// a pull request from its link. The phone re-exports this file (mobile/src/features/chat/rail.ts).

/** A person or bot the message addresses, "@everyone" in a group chat, or a pull request it refers to. */
export type RailRef =
  | { kind: "person" | "bot"; id: string; name: string }
  | { kind: "everyone" }
  | { kind: "pr"; number: number; title: string; url: string };

export const MAX_RAIL_REFS = 12;

export const refKey = (ref: RailRef) =>
  ref.kind === "pr" ? "pr:" + ref.url : ref.kind === "everyone" ? "everyone" : ref.kind + ":" + ref.id;

/** How a ref reads on its chip and in the sent text. */
export const refLabel = (ref: RailRef) =>
  ref.kind === "pr" ? "#" + ref.number + " " + ref.title : "@" + (ref.kind === "everyone" ? "everyone" : ref.name);

/** A pull request as a Markdown link, so the sent bubble links it and every harness gets the URL. */
export function pullLink(pull: { number: number; title: string; url: string }) {
  const label = ("#" + pull.number + " " + pull.title.trim()).replace(/[[\]\\]/g, (char) => "\\" + char);
  return "[" + label + "](" + pull.url + ")";
}

/** Adds a ref unless it is already on the rail. Returns null when the rail is full. */
export function addRef(list: readonly RailRef[], ref: RailRef): RailRef[] | null {
  if (list.some((item) => refKey(item) === refKey(ref))) return [...list];
  if (list.length >= MAX_RAIL_REFS) return null;
  return [...list, ref];
}

/**
 * The message text as sent: the addressed people and bots lead it (after a typed "/command", which
 * must stay first), then what was typed, then the pull request links on their own lines.
 */
export function withRail(text: string, refs: readonly RailRef[] = []): string {
  const body = text.trim();
  if (!refs.length) return body;
  const lead = refs.filter((ref) => ref.kind !== "pr").map(refLabel).join(" ");
  const links = refs.flatMap((ref) => (ref.kind === "pr" ? [pullLink(ref)] : [])).join("\n");
  const command = /^\/\S+/.exec(body)?.[0] ?? "";
  const rest = body.slice(command.length).trim();
  const line = [command, lead, rest].filter(Boolean).join(" ");
  return [line, links].filter(Boolean).join("\n\n");
}

/** The words sent when only records are on the rail: the computer wants some text with a message. */
export const RECORDS_ONLY_TEXT = "See the mentioned records.";
