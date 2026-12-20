// Inline reference identities kept with a draft. Records travel separately as validated mentions.
import { messageBody } from "./authoring.ts";
import { promptSegments } from "./promptTags.ts";

/** A person or bot the message addresses, "@everyone" in a group chat, or a pull request it refers to. */
export type RailRef =
  | { kind: "person" | "bot"; id: string; name: string }
  | { kind: "everyone" }
  | { kind: "pr"; number: number; title: string; url: string };

export const MAX_RAIL_REFS = 12;

export const refKey = (ref: RailRef) =>
  ref.kind === "pr" ? "pr:" + ref.url : ref.kind === "everyone" ? "everyone" : ref.kind + ":" + ref.id;

/** How a ref reads in the field and in the sent text. */
export const refLabel = (ref: RailRef) =>
  ref.kind === "pr" ? "#" + ref.number + " " + ref.title : "@" + (ref.kind === "everyone" ? "everyone" : ref.name);

/** A pull request as a Markdown link, so the sent bubble links it and every harness gets the URL. */
export function pullLink(pull: { number: number; title: string; url: string }) {
  const label = ("#" + pull.number + " " + pull.title.trim()).replace(/[[\]\\]/g, (char) => "\\" + char);
  return "[" + label + "](" + pull.url + ")";
}

/** Keep one identity per reference, even when a label occurs more than once. */
export function addRef(list: readonly RailRef[], ref: RailRef): RailRef[] | null {
  if (list.some((item) => refKey(item) === refKey(ref))) return [...list];
  if (list.length >= MAX_RAIL_REFS) return null;
  return [...list, ref];
}

/** Keep addresses where the person typed them. Only a picked pull needs Markdown on the wire. */
export function withRail(text: string, refs: readonly RailRef[] = []): string {
  return withRailSource(text.trim(), refs);
}

export function withRailSource(text: string, refs: readonly RailRef[] = [], tags: string[] = []): string {
  text = messageBody(text, tags);
  const pulls = refs.filter(ref => ref.kind === "pr");
  if (!pulls.length) return text;
  const links = new Map(pulls.map(pull => [refLabel(pull), pullLink(pull)]));
  return promptSegments(text, [], [...links.keys()])
    .map(part => part.kind === "reference" ? links.get(part.text) ?? part.text : part.text)
    .join("");
}

/** The words sent when only records are on the rail: the computer wants some text with a message. */
export const RECORDS_ONLY_TEXT = "See the mentioned records.";
