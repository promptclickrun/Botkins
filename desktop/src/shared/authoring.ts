// Source offsets throughout, including selection and history. The decorators are
// disposable. No parse/serialize pass stands between a draft and the wire.
export type DraftRange = { text: string; start: number; end: number };
export type Format = "bold" | "italic" | "strike" | "code" | "link" | "heading" | "bullet" | "number" | "quote" | "fence";
export type Action = Format | "source" | "undo" | "redo";
export const actions: [Action, string, string][] = [
  ["bold", "B", "Bold"],
  ["italic", "I", "Italic"],
  ["strike", "S", "Strikethrough"],
  ["code", "<>", "Inline code"],
  ["link", "↗︎", "Link"],
  ["heading", "H", "Heading"],
  ["bullet", "•", "Bullet list"],
  ["number", "1.", "Numbered list"],
  ["quote", "❝", "Quote"],
  ["fence", "```", "Code block"],
  ["undo", "↶", "Undo"],
  ["redo", "↷", "Redo"],
  ["source", "M↓", "Markdown source"],
];
export type Span = { start: number; end: number; kind: Format | "hide" | "bar" | "dot" | "mention" };
const delimiters: Record<string, Format> = { "**": "bold", __: "bold", "*": "italic", _: "italic", "~~": "strike" };
const strong = "***"; // bold inside italic
const prefixes = { heading: "# ", quote: "> ", bullet: "- ", number: "1. " };

export function decorate(text: string, tokens: readonly string[] = []): Span[] {
  const spans: Span[] = [];
  const add = (start: number, end: number, kind: Span["kind"]) => {
    if (end > start) spans.push({ start, end, kind });
  };
  // Avoid lexical changes to picked records (including punctuation in filenames).
  for (const token of tokens) {
    if (!token || !text.includes(token)) continue;
    for (let i = text.indexOf(token); i >= 0; i = text.indexOf(token, i + token.length)) add(i, i + token.length, "mention");
  }
  const records = spans.slice();
  function inline(line: string, base: number) {
    const stack: { mark: string; at: number }[] = [];
    const scan = /\\.|\`+|\$\$?|!?\[((?:\\.|[^\[\]\\\n])+)\]\(([^\s()]+)\)|\*+|_+|~+/g;
    for (let m; (m = scan.exec(line));) {
      const mark = m[0],
        i = m.index,
        at = base + i;
      const record = records.find((s) => s.start <= at && at < s.end);
      if (record) {
        scan.lastIndex = record.end - base;
        continue;
      }
      if (mark.startsWith("\\")) continue;
      if (mark[0] === "`" || mark[0] === "$") {
        const close = line.indexOf(mark, scan.lastIndex);
        if (close < 0) {
          if (mark[0] === "`") break;
          continue;
        }
        if (mark[0] === "`") {
          add(at, base + scan.lastIndex, "hide");
          add(base + scan.lastIndex, base + close, "code");
          add(base + close, base + close + mark.length, "hide");
        }
        scan.lastIndex = close + mark.length;
        continue;
      }
      if (m[1]) {
        if (mark[0] === "[") {
          add(at, at + 1, "hide");
          add(at + 1, at + 1 + m[1].length, "link");
          for (const escape of m[1].matchAll(/\\[\[\]\\]/g)) add(at + 1 + escape.index, at + 2 + escape.index, "hide");
          add(at + 1 + m[1].length, base + scan.lastIndex, "hide");
        }
        continue;
      }
      if (!delimiters[mark] && mark !== strong) continue;
      const before = line[i - 1] ?? "",
        after = line[scan.lastIndex] ?? "";
      const open = stack[stack.length - 1];
      if (open?.mark === mark && /\S/.test(before) && !/[\\/]/.test(after) && !(mark[0] === "_" && /[\p{L}\d]/u.test(after))) {
        stack.pop();
        if (mark === strong) {
          add(open.at, open.at + 1, "hide");
          add(open.at + 1, at + 2, "italic");
          add(open.at + 1, open.at + 3, "hide");
          add(open.at + 3, at, "bold");
          add(at, at + 2, "hide");
          add(at + 2, at + 3, "hide");
          continue;
        }
        add(open.at, open.at + mark.length, "hide");
        add(open.at + mark.length, at, delimiters[mark]);
        add(at, at + mark.length, "hide");
      } else if (/\S/.test(after) && !/[\p{L}\d\\/]/u.test(before) && !/[\\/]/.test(after)) {
        stack.push({ mark, at });
      }
    }
  }
  let fence: { mark: string; start: number; body: number } | undefined;
  let math = false;
  let offset = 0;
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const from = offset,
      end = offset + line.length;
    offset += raw.length + 1;
    if (!fence && /^\s*\$\$\s*$/.test(line)) {
      math = !math;
      continue;
    }
    if (math) continue;
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker.startsWith(fence.mark) && line.trim() === marker) {
        add(fence.start, fence.body - 1, "hide");
        add(fence.body, from - 1, "fence");
        add(from, end, "hide");
        fence = undefined;
      }
      continue;
    }
    if (marker) {
      fence = { mark: marker, start: from, body: offset };
      continue;
    }
    if (/^(?: {4}|\t)/.test(line)) {
      add(from, end, "fence");
      continue;
    }
    const prefix = /^( {0,3})(#{1,6}|[-+*]|>|\d{1,9}[.)])([ \t])/.exec(line);
    if (prefix) {
      const mark = prefix[2],
        at = from + prefix[1].length;
      const body = from + prefix[0].length;
      if (mark.startsWith("#")) {
        if (body < end) add(at, body, "hide");
        add(body, end, "heading");
      } else if (mark === ">") {
        add(at, at + 1, "bar");
        add(body, end, "quote");
      } else add(at, at + mark.length, mark.length === 1 ? "dot" : "number");
      inline(line.slice(prefix[0].length), body);
    } else inline(line, from);
  }
  return spans.sort((a, b) => a.start - b.start || b.end - a.end);
}

export function visibleText(text: string, spans = decorate(text)) {
  let last = 0,
    out = "";
  for (const s of spans) {
    if (s.kind !== "hide" && s.kind !== "dot" && s.kind !== "bar") continue;
    out += text.slice(last, s.start) + (s.kind === "dot" ? "•" : s.kind === "bar" ? "┃" : "");
    last = s.end;
  }
  return out + text.slice(last);
}

// The markers of an empty pair around a caret: "**|**" has bold on, "***|***" bold and italic.
function emptyPair(text: string, at: number, action: Format): number {
  const char = { bold: "*", italic: "*", strike: "~", code: "`" }[action as string];
  if (!char) return 0;
  let left = 0,
    right = 0;
  while (text[at - left - 1] === char) left++;
  while (text[at + right] === char) right++;
  if (left !== right) return 0;
  const on = { bold: left === 2 || left === 3, italic: left === 1 || left === 3, strike: left === 2, code: left === 1 }[action as string];
  return on ? (action === "bold" || action === "strike" ? 2 : 1) : 0;
}

const inlineRun = (s: Span) => s.kind === "bold" || s.kind === "italic" || s.kind === "strike";
const toggles = (action: Format) => action === "bold" || action === "italic" || action === "strike" || action === "code";

export function format(d: DraftRange, action: Format, tokens: readonly string[] = []): DraftRange {
  const { text } = d;
  let { start, end } = d;
  if (start < 0 || end > text.length || start > end) return d;
  if (["bold", "italic", "strike", "link"].includes(action) && end > start) {
    while (start < end && /\s/.test(text[start])) start++;
    while (end > start && /\s/.test(text[end - 1])) end--;
    if (start === end) return d;
  }
  const spans = decorate(text, tokens);
  // Never split an atomic picker result with formatting syntax.
  for (const span of spans) {
    if (span.kind !== "mention") continue;
    if (start === end && span.start < start && start < span.end) return d;
    if (span.start < end && start < span.end) {
      start = Math.min(start, span.start);
      end = Math.max(end, span.end);
    }
  }
  const hit = spans.find((s) => s.kind === action && s.start <= start && s.end >= end);
  if (spans.some((s) => (s.kind === "code" || s.kind === "fence") && s.start <= start && s.end >= end && s !== hit)) return d;
  if (action === "heading" || action === "bullet" || action === "number" || action === "quote") {
    const first = text.slice(0, start).lastIndexOf("\n") + 1;
    const next = text.indexOf("\n", Math.max(start, end - 1));
    const last = next < 0 ? text.length : next;
    const lines = text.slice(first, last).split("\n");
    const re = { heading: /^#{1,6} /, bullet: /^[-*+] /, number: /^\d+[.)] /, quote: /^> / }[action];
    const remove = lines.every((line) => re.test(line));
    const body = lines
      .map((line, i) => (remove ? line.replace(re, "") : (action === "number" ? i + 1 + ". " : prefixes[action]) + line))
      .join("\n");
    const delta = body.length - (last - first);
    return {
      text: text.slice(0, first) + body + text.slice(last),
      start: Math.max(first, start - lines[0].length + body.split("\n")[0].length),
      end: Math.max(first, end + delta),
    };
  }
  if (start === end && toggles(action)) {
    const empty = emptyPair(text, start, action);
    if (empty) return { text: text.slice(0, start - empty) + text.slice(end + empty), start: start - empty, end: start - empty };
    // At the end of a run the command is about what is typed next, not about the run: it steps out of
    // the run, or back into it.
    const over = (s: Span, from: number) => spans.find((h) => h.kind === "hide" && h.start === s.end && h.start >= from);
    if (hit?.end === start) {
      const close = over(hit, start);
      if (close) return { text, start: close.end, end: close.end };
    }
    const left = spans.find((s) => s.kind === action && s.end < start && over(s, s.end)?.end === start);
    if (left) return { text, start: left.end, end: left.end };
  }
  if (hit) {
    const left = spans.find((s) => s.kind === "hide" && s.end === hit.start - (action === "fence" ? 1 : 0));
    const right = spans.find((s) => s.kind === "hide" && s.start === hit.end + (action === "fence" ? 1 : 0));
    if (left && right) {
      const shift = hit.start - left.start;
      return {
        text: text.slice(0, left.start) + text.slice(hit.start, hit.end) + text.slice(right.end),
        start: start - shift,
        end: end - shift,
      };
    }
  }
  const body = text.slice(start, end);
  const ticks = Math.max(0, ...Array.from(body.matchAll(/`+/g), (m) => m[0].length));
  const fence = "`".repeat(Math.max(3, ticks + 1));
  const mark = { bold: "**", italic: "*", strike: "~~", code: "`".repeat(ticks + 1), link: "[", fence: fence + "\n" }[action];
  const pad = action === "code" && /^`|`$/.test(body) ? " " : "";
  const left = action === "fence" && start && text[start - 1] !== "\n" ? "\n" + mark : mark + pad;
  const right =
    action === "link" ? "](https://)" : action === "fence" ? "\n" + fence + (text[end] && text[end] !== "\n" ? "\n" : "") : pad + mark;
  const result = text.slice(0, start) + left + body + right + text.slice(end);
  if (action === "link" && body) return { text: result, start: end + 3, end: end + 11 };
  return { text: result, start: start + left.length, end: end + left.length };
}

/** A format that goes on after a space: `marks` closed at `close`, and typing at `at` takes them along. */
export type Carry = { text: string; close: number; marks: string; at: number };

// Markdown does not close a pair after a space, so "**word **" is no bold text. While a person types at the
// end of a run its trailing space stands outside the pair, and the next word brings the closing marks along.
export function carryFormat(prior: DraftRange, next: DraftRange, carry?: Carry, tokens: readonly string[] = []): { next: DraftRange; carry?: Carry } {
  const { text } = prior;
  let at = prior.end;
  let head: string, marks: string, tail: string;
  let floor = 0;
  if (carry && carry.text === text && carry.at === at && prior.start === at) {
    ({ marks } = carry);
    tail = text.slice(at);
    const after = carry.close + marks.length;
    if (next.start < after || next.text.slice(next.start) !== tail) return { next };
    head = next.text.slice(0, carry.close) + next.text.slice(after, next.start);
  } else {
    const spans = decorate(text, tokens);
    const closes = (s: Span) => s.kind === "hide" && spans.some((run) => inlineRun(run) && run.end === s.start);
    if (next.text.length < text.length)
      for (let s; (s = spans.find((s) => s.end === at && closes(s)));) at = s.start;
    let to = at;
    for (let s; (s = spans.find((s) => s.start === to && closes(s)));) to = s.end;
    if (to === at) return { next };
    marks = text.slice(at, to);
    tail = text.slice(to);
    if (next.text.slice(next.start) !== marks + tail) return { next };
    head = next.text.slice(0, next.start);
    floor = Math.max(...spans.filter((s) => inlineRun(s) && s.end >= at && s.end < to).map((s) => s.start));
  }
  const body = head.trimEnd();
  if (body.length <= floor) return { next };
  const space = head.slice(body.length);
  const caret = body.length + (space ? marks.length + space.length : 0);
  const moved = { text: body + marks + space + tail, start: caret, end: caret };
  return { next: moved, ...(space && !/[\r\n]/.test(space) && { carry: { text: moved.text, close: body.length, marks, at: caret } }) };
}

/** Which inline formats the next typed character gets, or the whole selection has. */
export function activeFormats(d: DraftRange, carry?: Carry, tokens: readonly string[] = []): Format[] {
  const kinds: Format[] = ["bold", "italic", "strike", "code"];
  if (carry && carry.text === d.text && carry.at === d.start && d.start === d.end) {
    const stars = carry.marks.split("*").length - 1;
    return kinds.filter((k) => (k === "bold" ? stars >= 2 || carry.marks.includes("__") : k === "italic" ? stars % 2 === 1 || /(^|[^_])_([^_]|$)/.test(carry.marks) : k === "strike" && carry.marks.includes("~~")));
  }
  const spans = decorate(d.text, tokens);
  return kinds.filter((k) => spans.some((s) => s.kind === k && s.start <= d.start && s.end >= d.end) || (d.start === d.end && emptyPair(d.text, d.start, k) > 0));
}

// Expand destructive edits over picked mentions only.
export function atomicEdit(d: DraftRange, next: string, tokens: readonly string[]): DraftRange | undefined {
  if (!tokens.length || (d.text.length <= next.length && d.start === d.end)) return;
  let a = 0,
    b = d.text.length,
    c = next.length;
  // Prefer the longest unchanged prefix for replacements (including paste
  // over Select All). A suffix shared with a filename is otherwise ambiguous.
  while (a < b && a < c && d.text[a] === next[a]) a++;
  while (b > a && c > a && d.text[b - 1] === next[c - 1]) {
    b--;
    c--;
  }
  let left = a,
    right = b;
  for (const token of tokens) {
    if (!token) continue;
    for (let i = d.text.indexOf(token); i >= 0; i = d.text.indexOf(token, i + token.length)) {
      if (a < i + token.length && b > i) {
        left = Math.min(left, i);
        right = Math.max(right, i + token.length);
      }
    }
  }
  if (left === a && right === b) return;
  const at = left + c - a;
  return { text: d.text.slice(0, left) + next.slice(a, c) + d.text.slice(right), start: at, end: at };
}

export class History {
  private past: DraftRange[] = [];
  private future: DraftRange[] = [];
  record(before: DraftRange) {
    this.future = [];
    this.past.push(before);
    if (this.past.length > 100) this.past.shift();
  }
  undo(now: DraftRange) {
    const prev = this.past.pop();
    if (prev) this.future.push(now);
    return prev;
  }
  redo(now: DraftRange) {
    const next = this.future.pop();
    if (next) this.past.push(now);
    return next;
  }
}

// A textarea only exposes one string. Map each visible UTF-16 unit to its
// original position. The two sides of a collapsed delimiter have different
// affinities: selection ends stay inside and typing after a close goes outside.
export function project(source: string, raw = false, tokens: string[] = []) {
  const spans = raw ? [] : decorate(source, tokens);
  const positions: number[] = [];
  const offsets: number[] = [];
  const parts: { text: string; style: string }[] = [];
  const active = new Set<Span>();
  let text = source;
  if (spans.length || source.includes("\r")) {
    text = "";
    let index = 0;
    for (let at = 0; at < source.length;) {
      for (const span of active) if (span.end === at) active.delete(span);
      while (spans[index]?.start === at) active.add(spans[index++]);
      let end = spans[index]?.start ?? source.length;
      for (const span of active) end = Math.min(end, span.end);
      const styles = Array.from(active, (s) => s.kind);
      const hidden = styles.includes("hide");
      let chunk = "";
      for (let i = at; i < end; i++) {
        offsets.push(text.length + chunk.length);
        if (hidden || (source[i] === "\r" && source[i + 1] === "\n")) continue;
        positions.push(i);
        chunk += source[i];
      }
      if (!hidden && chunk) {
        if (styles.includes("dot")) chunk = "•";
        if (styles.includes("bar")) chunk = "┃";
        parts.push({ text: chunk, style: styles.map((k) => "author-" + k).join(" ") });
        text += chunk;
      }
      at = end;
    }
    offsets.push(text.length);
  }
  function toSource(i: number, end = false) {
    if (!offsets.length) return i;
    if (end && i > 0) return positions[i - 1] + 1;
    return positions[i] ?? source.length;
  }
  function toView(i: number) {
    return offsets[i] ?? Math.min(text.length, i);
  }
  function edit(next: string, caret: number, insertion?: number): DraftRange {
    let left = 0,
      right = text.length,
      tail = next.length;
    while (left < caret && left < right && text[left] === next[left]) left++;
    while (tail > left && right > left && next[tail - 1] === text[right - 1]) {
      right--;
      tail--;
    }
    let start = toSource(left),
      end = left === right ? start : toSource(right, true);
    // The same visible position can mean inside or outside a closing pair.
    // Retain the original affinity when typing through a palette command.
    if (left === right && insertion !== undefined && toView(insertion) === left) start = end = insertion;
    let prefix = "",
      suffix = "";
    if (left !== right) {
      if (!left && right === text.length) {
        start = 0;
        end = source.length;
      } else {
        // When a selection crosses only one edge of a pair, restore that
        // edge on the surviving text. A replacement inside both markers
        // inherits the style. Deleting a whole run removes its markers.
        const opens = new Map<number, Span>(),
          closes = new Map<number, Span>();
        for (const s of spans)
          if (s.kind === "hide") {
            opens.set(s.end, s);
            closes.set(s.start, s);
          }
        for (const run of spans) {
          if (run.kind === "hide" || run.start >= end || run.end <= start) continue;
          const open = opens.get(run.start),
            close = closes.get(run.end);
          if (start <= run.start && end >= run.end && (start < run.start || end > run.end || tail === left)) {
            if (open) start = Math.min(start, open.start);
            if (close) end = Math.max(end, close.end);
          } else if (open && start < run.start && end < run.end) suffix += source.slice(open.start, open.end);
          else if (close && end > run.end && start > run.start) prefix = source.slice(close.start, close.end) + prefix;
        }
      }
    }
    const insert = next.slice(left, tail);
    const point = start + prefix.length + insert.length;
    return { text: source.slice(0, start) + prefix + insert + suffix + source.slice(end), start: point, end: point };
  }
  return { text, parts, toSource, toView, edit, spans };
}

// A native backspace immediately after hidden syntax would otherwise delete
// only the last delimiter (or one character of a URL). Apply it to the last
// visible grapheme instead. Never touch inserts, marked text or source mode.
export function repairDeletion(source: string, next: string, caret: number): DraftRange | undefined {
  const size = source.length - next.length;
  if (size <= 0 || !/[*_`~\])]/.test(source[caret - 1] ?? "")) return;
  if (source.slice(0, caret - size) + source.slice(caret) !== next) return;
  if (!decorate(source).some((s) => s.kind === "hide" && s.end === caret && s.start <= caret - size)) return;
  const view = project(source);
  const end = view.toView(caret);
  if (!end) return;
  const left = view.text.slice(0, end);
  const start =
    typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(left).containing(end - 1)?.index
      : end - (Array.from(left).pop()?.length ?? 1);
  if (start == null) return;
  const edit = view.edit(left.slice(0, start) + view.text.slice(end), start);
  const at = project(edit.text).toSource(start);
  return { text: edit.text, start: at, end: at };
}

// A picker inserts one separating space so the next word can be typed.
// A second space is intentional (a Markdown hard break).
export function messageBody(text: string, records: string[]): string {
  if (!text.trim()) return "";
  if (/^\s*\/(?:new|clear|ask|btw|pair)?(?:\s|$)/i.test(text)) return text.trim();
  return records.some((token) => text.endsWith(token + " ")) ? text.slice(0, -1) : text;
}

export function promptPreview(text: string): string | null {
  if (text.length <= 1500 && text.split("\n", 16).length < 16) return null;
  const preview = text.split("\n", 12).join("\n").slice(0, 1000);
  return preview.replace(/[\uD800-\uDBFF]$/, "");
}
