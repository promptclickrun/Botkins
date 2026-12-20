// A bot can write an ordinary Markdown answer that still works in a transcript,
// on older clients, when copied and when previews are disabled. Only standalone
// linked headings and images become layouts. Other Markdown stays with the renderer.
export type Photo = { label: string; url: string };
export type AnswerPart =
  | { kind: "markdown"; text: string }
  | { kind: "gallery"; photos: Photo[] }
  | { kind: "place"; name: string; url: string; compact: boolean; photos: Photo[]; facts: string; text: string };

// Keep remote requests bounded even if a model pastes an entire directory.
const MAX_PLACES = 6;
const MAX_PHOTOS = 8;
const PHOTO = /^!\[([^\]\n]{0,240})\]\((https?:\/\/[^\s<>]{1,4096})\)\s*$/i;
const PLACE = /^(#{3,4}) +\[([^\]\n]{1,160})\]\((https?:\/\/[^\s<>]{1,4096})\)\s*$/i;

export function domain(url: string) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}

/** The computer also verifies actual addresses at connection time, including redirects. */
function web(raw: string) {
  if (!raw || raw.length > 4096 || /[\s<>"`\\]/.test(raw)) return "";
  try {
    const u = new URL(raw.replace(/&amp;/g, "&"));
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || !u.hostname) return "";
    // A local development URL shouldn't take the place of a later recommendation.
    const host = u.hostname;
    if (!host.includes(".") || /\.(?:local|internal|localhost|lan|home\.arpa)\.?$/i.test(host) ||
        /^(?:0|10|127)\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\.|^192\.168\./.test(host)) return "";
    return u.href;
  } catch { return ""; }
}

function visibleLink(line: string, incomplete: boolean) {
  // Skip code spans, images and invisible destinations. Named Markdown links count:
  // the card itself identifies the domain even if the bot only wrote "Menu".
  const clean = line.replace(/`+[^`]*(?:`+|$)|<[^<>]*>/g, match => /^<https?:\/\//i.test(match) ? match : " ");
  const pattern = /(!?)\[([^\]]{0,512})\]\((https?:\/\/(?:[^\s()<>]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)|\bhttps?:\/\/[^\s<>"`]+/gi;
  for (const match of clean.matchAll(pattern)) {
    if (match[1] || (match[3] && !match[2].trim())) continue;
    if (!match[3] && incomplete && (match.index! + match[0].length === clean.length || clean.slice(0, match.index).endsWith("]("))) continue;
    let raw = match[3] || match[0].replace(/[.,;:!?'*\]]+$/, "");
    if (!match[3] && raw.endsWith(")") && !raw.includes("(")) raw = raw.replace(/\)+$/, "");
    const url = web(raw);
    if (url) return url;
  }
  return "";
}

export function replyParts(text: string, streaming = false): { parts: AnswerPart[]; preview?: string } {
  const plain = (value: string): AnswerPart => ({ kind: "markdown", text: value });
  if (!/https?:\/\//i.test(text) && !(streaming && text.includes("!["))) return { parts: [plain(text)] };
  const parts: AnswerPart[] = [];
  const lines = text.split("\n");
  let start = 0, places = 0, photos = 0;
  let fence = "", preview = "";
  const flush = (end: number) => {
    if (start === end) return;
    const value = lines.slice(start, end).join("\n");
    if (value.trim()) parts.push(plain(value));
  };
  // Keep document-wide references and footnotes in one Markdown document.
  const split = !/^ {0,3}\[[^\]\n]+\]:|\[\^/m.test(text);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (delimiter?.startsWith(fence) && delimiter === line.trim()) fence = "";
      continue;
    }
    if (delimiter) { fence = delimiter; continue; }
    if (/^(?: {4}|\t| {0,3}\[[^\]]+\]:)/.test(line)) continue;
    const tail = streaming && i === lines.length - 1;
    const place = split && places < MAX_PLACES ? PLACE.exec(line) : null;
    const url = place && web(place[3]);
    const photo = split && photos < MAX_PHOTOS ? PHOTO.exec(line) : null;
    if ((place && url) || (photo && web(photo[2]))) {
      flush(i);
      const pictures: Photo[] = [];
      let next = place ? i + 1 : i;
      while (next < lines.length && photos < MAX_PHOTOS && pictures.length < 3) {
        const match = PHOTO.exec(lines[next]);
        const src = match && web(match[2]);
        if (!match || !src) break;
        pictures.push({ label: match[1] || "Photo", url: src });
        photos++;
        next++;
      }
      if (place && url) {
        places++;
        const facts = /^(?:★|⭐)\s*\d/.test(lines[next] ?? "") ? lines[next++].trim() : "";
        const from = next;
        while (next < lines.length && lines[next].trim() && !/^(?:#|!\[|`{3}|~{3}|MEDIA:)/.test(lines[next])) next++;
        parts.push({ kind: "place", name: place[2], url, compact: place[1].length === 4, photos: pictures, facts, text: lines.slice(from, next).join("\n") });
      } else parts.push({ kind: "gallery", photos: pictures });
      start = next;
      i = next - 1;
    } else if (tail && /^!\[[^\]]*(?:\]\([^)]*)?$/.test(line)) {
      // Do not flash half an image URL while its destination is still arriving.
      flush(i);
      start = i + 1;
    } else if (!preview) preview = visibleLink(line, tail);
  }
  if (!start) return { parts: [plain(text)], preview: preview || undefined };
  flush(lines.length);
  if (parts.some(part => part.kind === "place" && part.url === preview)) preview = "";
  return { parts, preview: preview || undefined };
}

/** Format the unfinished line for display only. A provider may split bold text
 * or a Markdown destination across packets. Never make an unfinished URL tappable.
 * Leave code, escaping and the underlying conversation untouched. */
export function writingMarkdown(text: string) {
  const start = text.lastIndexOf("\n") + 1;
  let line = text.slice(start);
  if (!/\*\*|\[/.test(line) || /^(?: {4}|\t)|[`\\]/.test(line) || /^ {0,3}(?:`{3}|~{3})/m.test(text)) return text;
  line = line.replace(/(!?)\[([^\[\]]{0,512})(?:\]\([^\s)]*)?$/, (_all, image, label) => image ? "" : label);
  if ((line.match(/\*\*/g)?.length ?? 0) % 2) {
    const at = line.lastIndexOf("**");
    const words = line.slice(at + 2).trimEnd();
    if (!words) line = line.slice(0, at);
    else if (/^\S/.test(words)) line = line.trimEnd() + "**" + line.slice(line.trimEnd().length);
  }
  return text.slice(0, start) + line;
}
