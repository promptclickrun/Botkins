import { segmentSlashTags, type PromptSegment, type SlashCapability } from "./composerSlash.ts";

type Named = { name: string };
type Titled = { title: string };
type Records = { projects?: Named[]; tasks?: Titled[]; wiki?: Titled[]; files?: Named[] };

/** Ink's accent is the body color. Keep references distinguishable in both modes. */
export function tagInk({ accentText, ink }: { accentText: string; ink: string }) {
  if (accentText !== ink) return accentText;
  if (ink === "#000000") return "#99218F";
  return ink?.toLowerCase() === "#ffffff" ? "#F267E8" : accentText;
}

/** Names are for recognition only. Typing a label never grants access to a record. */
export function referenceLabels(picked: readonly string[], mentions: readonly { label: string }[], people: readonly Named[], records?: Records) {
  return [
    ...picked,
    ...mentions.map(m => "#" + m.label),
    ...people.map(p => "@" + p.name),
    ...(records?.projects ?? []).map(p => "#" + p.name),
    ...(records?.tasks ?? []).map(t => "#" + t.title),
    ...(records?.wiki ?? []).map(w => "#" + w.title),
    ...(records?.files ?? []).map(f => "#" + f.name),
  ];
}

/** Longest match first, including multi-word names. Never split an email, path or longer name. */
export function labelSpans(text: string, labels: readonly string[]) {
  const spans: { start: number; end: number; label: string }[] = [];
  if (!labels.length || !/[/@#]/.test(text)) return spans;
  const sorted = [...new Set(labels)].sort((a, b) => b.length - a.length);
  const starts = /(?:^|[\s([{])[/@#]/g;
  while (starts.exec(text)) {
    const start = starts.lastIndex - 1;
    const label = sorted.find(name => {
      const end = start + name.length;
      if (name[0] !== text[start] || end > text.length) return false;
      if (end !== text.length && !/[\s.,!?;:)\]}]/.test(text[end])) return false;
      if (text[end] === "." && /[\p{L}\p{N}]/u.test(text[end + 1] ?? "")) return false;
      return text.slice(start, end).toLowerCase() === name.toLowerCase();
    });
    if (!label) continue;
    const end = start + label.length;
    spans.push({ start, end, label });
    starts.lastIndex = end;
  }
  return spans;
}

export function promptSegments(text: string, capabilities: readonly SlashCapability[], labels: readonly string[]): PromptSegment[] {
  const tags = segmentSlashTags(text, capabilities).filter(part => part.kind !== "text");
  for (const { start, end } of labelSpans(text, labels)) {
    tags.push({ kind: "reference", start, end, text: text.slice(start, end) });
  }
  const plain = (start: number, end: number): PromptSegment => ({ kind: "text", start, end, text: text.slice(start, end) });
  if (!tags.length) return text ? [plain(0, text.length)] : [];
  const out: PromptSegment[] = [];
  const code = /```[\s\S]*?(?:```|$)|`[^`\n]+`|\[[^\]\n]*\]\([^\n)]*\)/g;
  let kept = code.exec(text);
  let cursor = 0;
  for (const tag of tags.sort((a, b) => a.start - b.start)) {
    while (kept && code.lastIndex <= tag.start) kept = code.exec(text);
    if (tag.start < cursor || (kept && kept.index <= tag.start)) continue;
    if (tag.start > cursor) out.push(plain(cursor, tag.start));
    out.push(tag);
    cursor = tag.end;
  }
  if (cursor < text.length) out.push(plain(cursor, text.length));
  return out;
}

export function tagLabels(parts: readonly PromptSegment[]) {
  return [...new Set(parts.filter(part => part.kind !== "text").map(part => part.text))];
}

/** Explicit selections keep normal editing semantics. A single key inside a tag removes its full span. */
export function tagDeletion(text: string, parts: readonly PromptSegment[], start: number, end: number, key: string) {
  if (start !== end || (key !== "Backspace" && key !== "Delete")) return null;
  const at = key === "Backspace" ? start - 1 : start;
  const hit = parts.find(part => part.kind !== "text" && at >= part.start &&
    (at < part.end || (key === "Backspace" && at === part.end && text[at] === " ")));
  if (!hit) return null;
  const space = text[hit.end] === " " && (at === hit.end || !hit.start || /\s/.test(text[hit.start - 1]));
  return { text: text.slice(0, hit.start) + text.slice(hit.end + (space ? 1 : 0)), caret: hit.start };
}

/** Native keyboards report the changed string, often without a usable key event. */
export function deletedTag(before: string, after: string, parts: readonly PromptSegment[]) {
  if (before.length !== after.length + 1) return null;
  let i = 0;
  while (i < after.length && before[i] === after[i]) i++;
  if (before.slice(i + 1) !== after.slice(i)) return null;
  return tagDeletion(before, parts, i + 1, i + 1, "Backspace");
}

/** A new draft that is about a record. The message box keeps a mention only while its tag is in the text. */
export const draftWith = (mention: { label: string }, text = "") => "#" + mention.label + " " + text;
