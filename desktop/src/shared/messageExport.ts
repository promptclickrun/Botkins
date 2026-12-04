export type CopyFormat = "markdown" | "imessage" | "pdf" | "txt";

export const COPY_FORMATS: { id: CopyFormat; label: string; description: string }[] = [
  { id: "markdown", label: "Markdown", description: "Original formatting" },
  { id: "imessage", label: "iMessage", description: "Styled text for Messages" },
  { id: "pdf", label: "PDF", description: "Formatted document" },
  { id: "txt", label: "TXT", description: "Plain text without markup" },
];

const HIDDEN_FENCE_LANGS = new Set([
  "card",
  "botkins-card",
  "bighelp-card",
  "a2ui",
  "references",
  "bighelp-references",
]);

interface InlineRun {
  text: string;
  bold: boolean;
  italic: boolean;
  code: boolean;
  strike: boolean;
  link?: string;
}

type BlockKind =
  | { type: "paragraph" }
  | { type: "heading"; level: number }
  | { type: "code"; lang: string }
  | { type: "unorderedItem"; depth: number }
  | { type: "orderedItem"; depth: number; ordinal: number }
  | { type: "tableRow"; isHeader: boolean }
  | { type: "hr" };

interface Block {
  kind: BlockKind;
  group?: number;
  isQuote: boolean;
  cells: InlineRun[][];
  rawText?: string;
}

function parseFenceLine(trimmed: string): { char: string; len: number; info: string } | null {
  const ch = trimmed[0];
  if (ch !== "`" && ch !== "~") return null;
  let len = 0;
  while (len < trimmed.length && trimmed[len] === ch) len++;
  if (len < 3) return null;
  const rest = trimmed.slice(len).trim();
  const info = rest.split(/\s+/)[0] ?? "";
  return { char: ch, len, info };
}

/**
 * Strip hidden card/reference fences and MEDIA: markers, collapse extra blank lines.
 */
export function shareableMarkdown(source: string): string {
  const normalized = source.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];
  let skipFence: { char: string; len: number } | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (skipFence) {
      const close = parseFenceLine(trimmed);
      if (close && close.char === skipFence.char && close.len >= skipFence.len && !close.info) {
        skipFence = null;
      }
      continue;
    }
    const open = parseFenceLine(trimmed);
    if (open && HIDDEN_FENCE_LANGS.has(open.info.toLowerCase())) {
      skipFence = { char: open.char, len: open.len };
      continue;
    }
    if (trimmed.startsWith("MEDIA:")) continue;
    out.push(line);
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Closes a code fence left open at the end of `markdown` (a reply cut off mid-block), so the
 * fence does not swallow whatever follows it in a joined transcript. The closer uses the opener's
 * character and length. Text with every fence closed comes back unchanged.
 */
export function repairFences(markdown: string): string {
  let open: { char: string; len: number } | null = null;
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const indent = line.length - line.trimStart().length;
    if (indent > 3) continue;
    const fence = parseFenceLine(line.trim());
    if (!fence) continue;
    if (open) {
      if (fence.char === open.char && fence.len >= open.len && !line.trim().slice(fence.len).trim()) open = null;
    } else if (fence.char !== "`" || !line.trim().slice(fence.len).includes("`")) {
      open = { char: fence.char, len: fence.len };
    }
  }
  if (!open) return markdown;
  return markdown.replace(/\n*$/, "") + "\n" + open.char.repeat(open.len);
}

export type TranscriptEntry = {
  /** Who wrote it: "You", a person's name or a bot's name. */
  speaker: string;
  /** A ready label for when it was written, if known. */
  when?: string;
  text: string;
};

/**
 * One chat as a Markdown document: the title, then each message under its speaker, each made
 * shareable (cards and MEDIA lines out) and with any open code fence closed. Empty messages drop.
 */
export function transcriptMarkdown(title: string, entries: TranscriptEntry[]): string {
  const parts = [`# ${title.trim() || "Chat"}`];
  for (const entry of entries) {
    const body = repairFences(shareableMarkdown(entry.text ?? ""));
    if (!body) continue;
    parts.push(`**${entry.speaker}**${entry.when ? ` · ${entry.when}` : ""}\n\n${body}`);
  }
  return parts.join("\n\n---\n\n") + "\n";
}

export function pdfFileSlug(title: string, fallback = "message"): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || fallback;
}

function linkShowsItself(label: string, address: string): boolean {
  const trimmed = label.trim();
  if (!trimmed) return false;
  const candidates = [
    trimmed,
    `mailto:${trimmed}`,
    `tel:${trimmed}`,
    `https://${trimmed}`,
    `http://${trimmed}`,
  ];
  return candidates.some((c) => c === address || `${c}/` === address);
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function findClosingDelimiter(text: string, from: number, delim: string, checkWordBoundary: boolean): number {
  let i = from;
  while (i <= text.length - delim.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const close = text.indexOf("`".repeat(ticks), i + ticks);
      i = close !== -1 ? close + ticks : i + ticks;
      continue;
    }
    if (text.startsWith(delim, i)) {
      const prev = text[i - 1];
      const next = text[i + delim.length];
      if (prev !== " " && prev !== "\t" && prev !== "\n") {
        if (!checkWordBoundary || !isWordChar(next)) {
          return i;
        }
      }
    }
    i++;
  }
  return -1;
}

function findLinkDestination(text: string, openParen: number): { url: string; end: number } | null {
  if (text[openParen] !== "(") return null;
  let i = openParen + 1;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  if (i >= text.length) return null;

  let url = "";
  if (text[i] === "<") {
    const closeAngle = text.indexOf(">", i + 1);
    if (closeAngle === -1) return null;
    url = text.slice(i + 1, closeAngle).trim();
    i = closeAngle + 1;
    const closeParen = text.indexOf(")", i);
    if (closeParen === -1) return null;
    return { url, end: closeParen };
  }

  let depth = 0;
  const start = i;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      if (depth === 0) {
        url = text.slice(start, i).trim();
        // Strip optional title inside link: (url "title")
        const titleSep = url.search(/\s+["'(]/);
        if (titleSep !== -1) url = url.slice(0, titleSep).trim();
        return url ? { url, end: i } : null;
      }
      depth--;
    } else if (ch === "\n") {
      return null;
    }
    i++;
  }
  return null;
}

function findClosingBracket(text: string, openBracket: number): number {
  let depth = 1;
  let i = openBracket + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const close = text.indexOf("`".repeat(ticks), i + ticks);
      i = close !== -1 ? close + ticks : i + ticks;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

interface InlineState {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  link?: string;
}

function parseInline(text: string, state: InlineState = { bold: false, italic: false, strike: false }): InlineRun[] {
  const runs: InlineRun[] = [];
  let buf = "";

  const flush = () => {
    if (!buf) return;
    runs.push({
      text: buf,
      bold: state.bold,
      italic: state.italic,
      code: false,
      strike: state.strike,
      link: state.link,
    });
    buf = "";
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    // Backslash escape for ASCII punctuation
    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|<>]/.test(text[i + 1])) {
      buf += text[i + 1];
      i += 2;
      continue;
    }

    // Inline code span
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const opener = "`".repeat(ticks);
      let search = i + ticks;
      let found = -1;
      while (search < text.length) {
        const idx = text.indexOf(opener, search);
        if (idx === -1) break;
        // Must be exact run length of backticks
        const beforeOk = idx === i + ticks || text[idx - 1] !== "`";
        const afterOk = text[idx + ticks] !== "`";
        if (beforeOk && afterOk) {
          found = idx;
          break;
        }
        search = idx + 1;
      }
      if (found !== -1) {
        flush();
        let code = text.slice(i + ticks, found);
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        runs.push({
          text: code,
          bold: state.bold,
          italic: state.italic,
          code: true,
          strike: state.strike,
          link: state.link,
        });
        i = found + ticks;
        continue;
      }
    }

    // Image ![alt](url) -> render alt
    if (ch === "!" && text[i + 1] === "[") {
      const closeBracket = findClosingBracket(text, i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const dest = findLinkDestination(text, closeBracket + 1);
        if (dest) {
          flush();
          const alt = text.slice(i + 2, closeBracket);
          if (alt) runs.push(...parseInline(alt, state));
          i = dest.end + 1;
          continue;
        }
      }
    }

    // Link [label](url)
    if (ch === "[" && !state.link) {
      const closeBracket = findClosingBracket(text, i);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const dest = findLinkDestination(text, closeBracket + 1);
        if (dest) {
          flush();
          const label = text.slice(i + 1, closeBracket);
          const inner = parseInline(label, { ...state, link: dest.url });
          if (inner.length > 0) {
            runs.push(...inner);
          } else {
            runs.push({
              text: dest.url,
              bold: state.bold,
              italic: state.italic,
              code: false,
              strike: state.strike,
              link: dest.url,
            });
          }
          i = dest.end + 1;
          continue;
        }
      }
    }

    // Autolink <https://...> / <mailto:...>
    if (ch === "<" && !state.link) {
      const closeAngle = text.indexOf(">", i + 1);
      if (closeAngle !== -1) {
        const candidate = text.slice(i + 1, closeAngle);
        if (/^(?:https?:\/\/|mailto:|tel:)\S+$/i.test(candidate)) {
          flush();
          runs.push({
            text: candidate,
            bold: state.bold,
            italic: state.italic,
            code: false,
            strike: state.strike,
            link: candidate,
          });
          i = closeAngle + 1;
          continue;
        }
      }
    }

    // Strikethrough ~~...~~
    if (ch === "~" && text[i + 1] === "~" && text[i + 2] !== " " && text[i + 2] !== "\t") {
      const end = findClosingDelimiter(text, i + 2, "~~", false);
      if (end > i + 2) {
        flush();
        runs.push(...parseInline(text.slice(i + 2, end), { ...state, strike: true }));
        i = end + 2;
        continue;
      }
    }

    // Bold+Italic ***...*** or ___...___
    if ((ch === "*" && text.startsWith("***", i)) || (ch === "_" && text.startsWith("___", i) && !isWordChar(text[i - 1]))) {
      const delim = ch.repeat(3);
      if (text[i + 3] !== " " && text[i + 3] !== "\t" && text[i + 3] !== "\n") {
        const end = findClosingDelimiter(text, i + 3, delim, ch === "_");
        if (end > i + 3) {
          flush();
          runs.push(...parseInline(text.slice(i + 3, end), { ...state, bold: true, italic: true }));
          i = end + 3;
          continue;
        }
      }
    }

    // Bold **...** or __...__
    if ((ch === "*" && text.startsWith("**", i)) || (ch === "_" && text.startsWith("__", i) && !isWordChar(text[i - 1]))) {
      const delim = ch.repeat(2);
      if (text[i + 2] !== " " && text[i + 2] !== "\t" && text[i + 2] !== "\n") {
        const end = findClosingDelimiter(text, i + 2, delim, ch === "_");
        if (end > i + 2) {
          flush();
          runs.push(...parseInline(text.slice(i + 2, end), { ...state, bold: true }));
          i = end + 2;
          continue;
        }
      }
    }

    // Italic *...* or _..._
    if ((ch === "*" && text[i + 1] !== "*") || (ch === "_" && text[i + 1] !== "_" && !isWordChar(text[i - 1]))) {
      if (text[i + 1] !== " " && text[i + 1] !== "\t" && text[i + 1] !== "\n") {
        const end = findClosingDelimiter(text, i + 1, ch, ch === "_");
        if (end > i + 1) {
          flush();
          runs.push(...parseInline(text.slice(i + 1, end), { ...state, italic: true }));
          i = end + 1;
          continue;
        }
      }
    }

    buf += ch;
    i++;
  }

  flush();
  return runs;
}

function isTableDelimiter(line: string): boolean {
  if (!line.includes("|")) return false;
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  if (!trimmed) return false;
  const parts = trimmed.split("|");
  return parts.length >= 1 && parts.every((part) => /^\s*:?-{1,}:?\s*$/.test(part));
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

const UL_RE = /^([ \t]*)([-*+])[ \t]+(.*)$/;
const OL_RE = /^([ \t]*)(\d+)[.)][ \t]+(.*)$/;
const HR_RE = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEADING_RE = /^[ \t]*(#{1,6})[ \t]+(.*)$/;

function indentWidth(ws: string): number {
  let w = 0;
  for (const ch of ws) w += ch === "\t" ? 4 : 1;
  return w;
}

function parseBlocks(source: string, isQuote = false, groupCounter = { next: 1 }): Block[] {
  if (!source) return [];
  const lines = source.split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = parseFenceLine(trimmed);
    if (fence) {
      i++;
      const codeLines: string[] = [];
      while (i < lines.length) {
        const close = parseFenceLine(lines[i].trim());
        if (close && close.char === fence.char && close.len >= fence.len && !close.info) {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      const raw = codeLines.join("\n");
      blocks.push({
        kind: { type: "code", lang: fence.info },
        isQuote,
        cells: [[{ text: raw, bold: false, italic: false, code: true, strike: false }]],
        rawText: raw,
      });
      continue;
    }

    // ATX Heading
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = headingMatch[2].replace(/[ \t]+#+[ \t]*$/, "");
      blocks.push({
        kind: { type: "heading", level },
        isQuote,
        cells: [parseInline(content)],
      });
      i++;
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push({ kind: { type: "hr" }, isQuote, cells: [] });
      i++;
      continue;
    }

    // Blockquote
    if (/^[ \t]*>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^[ \t]*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^[ \t]*>[ ]?/, ""));
        i++;
      }
      blocks.push(...parseBlocks(quoteLines.join("\n"), true, groupCounter));
      continue;
    }

    // GFM Table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableDelimiter(lines[i + 1])) {
      const groupId = groupCounter.next++;
      const headerCells = splitTableCells(line).map((c) => parseInline(c));
      blocks.push({
        kind: { type: "tableRow", isHeader: true },
        group: groupId,
        isQuote,
        cells: headerCells,
      });
      i += 2;
      while (i < lines.length && lines[i].trim().includes("|") && lines[i].trim().length > 0) {
        const rowCells = splitTableCells(lines[i]).map((c) => parseInline(c));
        blocks.push({
          kind: { type: "tableRow", isHeader: false },
          group: groupId,
          isQuote,
          cells: rowCells,
        });
        i++;
      }
      continue;
    }

    // List (unordered or ordered, including nested items)
    if (UL_RE.test(line) || OL_RE.test(line)) {
      const groupId = groupCounter.next++;
      const indentStack: number[] = [];

      while (i < lines.length) {
        const cur = lines[i];
        const ul = UL_RE.exec(cur);
        const ol = OL_RE.exec(cur);
        if (!ul && !ol) break;

        const ws = ul ? ul[1] : ol![1];
        const indent = indentWidth(ws);
        while (indentStack.length > 0 && indent < indentStack[indentStack.length - 1]) {
          indentStack.pop();
        }
        if (indentStack.length === 0 || indent > indentStack[indentStack.length - 1]) {
          indentStack.push(indent);
        }
        const depth = indentStack.length;
        const itemLines = [ul ? ul[3] : ol![3]];
        i++;

        // Collect wrapped continuation lines belonging to this list item
        while (i < lines.length) {
          const next = lines[i];
          const nextTrimmed = next.trim();
          if (!nextTrimmed) break;
          if (UL_RE.test(next) || OL_RE.test(next) || HEADING_RE.test(next) || HR_RE.test(next) || parseFenceLine(nextTrimmed)) {
            break;
          }
          if (/^[ \t]*>/.test(next)) break;
          const nextIndent = indentWidth(next.match(/^[ \t]*/)?.[0] ?? "");
          if (nextIndent > indent) {
            itemLines.push(nextTrimmed);
            i++;
          } else {
            break;
          }
        }

        const kind: BlockKind = ul
          ? { type: "unorderedItem", depth }
          : { type: "orderedItem", depth, ordinal: parseInt(ol![2], 10) };

        blocks.push({
          kind,
          group: groupId,
          isQuote,
          cells: [parseInline(itemLines.join("\n"))],
        });

        // Allow a single blank line inside a loose list if followed by another list item
        if (i < lines.length && !lines[i].trim() && i + 1 < lines.length && (UL_RE.test(lines[i + 1]) || OL_RE.test(lines[i + 1]))) {
          i++;
        }
      }
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      const ct = cur.trim();
      if (!ct) break;
      if (parseFenceLine(ct) || HEADING_RE.test(cur) || HR_RE.test(cur) || /^[ \t]*>/.test(cur)) break;
      if (UL_RE.test(cur) || OL_RE.test(cur)) break;
      if (ct.includes("|") && i + 1 < lines.length && isTableDelimiter(lines[i + 1])) break;
      paraLines.push(cur);
      i++;
    }
    blocks.push({
      kind: { type: "paragraph" },
      isQuote,
      cells: [parseInline(paraLines.join("\n"))],
    });
  }

  return blocks;
}

/**
 * Map ASCII letters and digits to Unicode Mathematical Alphanumeric Symbols
 * (and combining strikethrough), matching Bighelp ChatMessageExport.swift.
 */
export function styleUnicode(
  text: string,
  opts: { bold?: boolean; italic?: boolean; monospace?: boolean; strike?: boolean },
): string {
  const { bold = false, italic = false, monospace = false, strike = false } = opts;
  let upperBase: number | null = null;
  let lowerBase: number | null = null;
  let digitBase: number | null = null;

  if (monospace) {
    upperBase = 0x1d670;
    lowerBase = 0x1d68a;
    digitBase = 0x1d7f6;
  } else if (bold && italic) {
    upperBase = 0x1d63c;
    lowerBase = 0x1d656;
    digitBase = 0x1d7ec;
  } else if (bold) {
    upperBase = 0x1d5d4;
    lowerBase = 0x1d5ee;
    digitBase = 0x1d7ec;
  } else if (italic) {
    upperBase = 0x1d608;
    lowerBase = 0x1d622;
    digitBase = null;
  }

  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    let mapped = ch;
    if (upperBase !== null && code >= 0x41 && code <= 0x5a) {
      mapped = String.fromCodePoint(upperBase + (code - 0x41));
    } else if (lowerBase !== null && code >= 0x61 && code <= 0x7a) {
      mapped = String.fromCodePoint(lowerBase + (code - 0x61));
    } else if (digitBase !== null && code >= 0x30 && code <= 0x39) {
      mapped = String.fromCodePoint(digitBase + (code - 0x30));
    }
    out += mapped;
    if (strike && ch !== "\n" && ch !== "\r") {
      out += "\u0336";
    }
  }
  return out;
}

function renderRuns(runs: InlineRun[], styled: boolean, forceBold: boolean): string {
  let out = "";
  let i = 0;
  while (i < runs.length) {
    const run = runs[i];
    if (run.link) {
      const link = run.link;
      const group: InlineRun[] = [run];
      while (i + 1 < runs.length && runs[i + 1].link === link) {
        i++;
        group.push(runs[i]);
      }
      let label = "";
      for (const r of group) {
        label += r.text;
        out += styled
          ? styleUnicode(r.text, {
              bold: forceBold || r.bold,
              italic: r.italic,
              monospace: r.code,
              strike: r.strike,
            })
          : r.text;
      }
      if (!linkShowsItself(label, link)) {
        out += ` (${link})`;
      }
    } else {
      out += styled
        ? styleUnicode(run.text, {
            bold: forceBold || run.bold,
            italic: run.italic,
            monospace: run.code,
            strike: run.strike,
          })
        : run.text;
    }
    i++;
  }
  return out;
}

function hangingIndent(text: string, prefix: string): string {
  const pad = " ".repeat(prefix.length);
  return prefix + text.replace(/\n/g, `\n${pad}`);
}

function formatBlocks(source: string, styled: boolean): string {
  const cleaned = shareableMarkdown(source);
  if (!cleaned) return "";
  const blocks = parseBlocks(cleaned).filter((b) => b.kind.type !== "hr");
  if (blocks.length === 0) return "";

  let out = "";
  let previousGroup: number | undefined;

  for (const block of blocks) {
    let text = "";
    switch (block.kind.type) {
      case "heading":
        text = renderRuns(block.cells[0] ?? [], styled, true);
        break;
      case "code": {
        const raw = (block.rawText ?? "").replace(/\n$/, "");
        text = styled ? styleUnicode(raw, { monospace: true }) : raw;
        break;
      }
      case "unorderedItem": {
        const prefix = "    ".repeat(Math.max(0, block.kind.depth - 1)) + "• ";
        text = hangingIndent(renderRuns(block.cells[0] ?? [], styled, false), prefix);
        break;
      }
      case "orderedItem": {
        const prefix = "    ".repeat(Math.max(0, block.kind.depth - 1)) + `${block.kind.ordinal}. `;
        text = hangingIndent(renderRuns(block.cells[0] ?? [], styled, false), prefix);
        break;
      }
      case "tableRow": {
        const isHeader = block.kind.isHeader;
        text = block.cells.map((cell) => renderRuns(cell, styled, isHeader)).join("  ·  ");
        break;
      }
      case "paragraph":
        text = renderRuns(block.cells[0] ?? [], styled, false);
        break;
      case "hr":
        break;
    }

    if (!text) continue;
    if (out.length > 0) {
      const sameGroup = block.group !== undefined && block.group === previousGroup;
      out += sameGroup ? "\n" : "\n\n";
    }
    out += text;
    previousGroup = block.group;
  }

  return out;
}

/**
 * Format Markdown as Unicode-styled text ready to paste into Apple Messages.
 */
export function formatForIMessage(source: string): string {
  return formatBlocks(source, true);
}

/**
 * Format Markdown as clean plain text without Unicode styling or Markdown syntax.
 */
export function formatAsPlainText(source: string): string {
  return formatBlocks(source, false);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHref(url: string): string | null {
  const trimmed = url.trim();
  if (/^(?:https?:\/\/|mailto:|tel:)/i.test(trimmed)) return trimmed;
  return null;
}

function renderRunsHtml(runs: InlineRun[]): string {
  let out = "";
  let i = 0;
  while (i < runs.length) {
    const run = runs[i];
    if (run.link) {
      const link = run.link;
      const group: InlineRun[] = [run];
      while (i + 1 < runs.length && runs[i + 1].link === link) {
        i++;
        group.push(runs[i]);
      }
      let labelPlain = "";
      let innerHtml = "";
      for (const r of group) {
        labelPlain += r.text;
        innerHtml += formatSingleRunHtml(r);
      }
      const href = safeHref(link);
      out += href ? `<a href="${escapeHtml(href)}">${innerHtml}</a>` : innerHtml;
      if (!linkShowsItself(labelPlain, link)) {
        out += `<span class="link-url"> (${escapeHtml(link)})</span>`;
      }
    } else {
      out += formatSingleRunHtml(run);
    }
    i++;
  }
  return out;
}

function formatSingleRunHtml(r: InlineRun): string {
  let html = escapeHtml(r.text).replace(/\n/g, "<br />");
  if (r.code) html = `<code>${html}</code>`;
  if (r.strike) html = `<del>${html}</del>`;
  if (r.italic) html = `<em>${html}</em>`;
  if (r.bold) html = `<strong>${html}</strong>`;
  return html;
}

/**
 * Render Markdown as a self-contained print-ready HTML document for PDF export.
 */
export function formatMessageHtmlForPdf(source: string, title: string): string {
  const cleaned = shareableMarkdown(source);
  const blocks = parseBlocks(cleaned);
  const trimmedTitle = title.trim();

  const bodyParts: string[] = [];
  if (trimmedTitle) {
    bodyParts.push(`<h1 class="doc-title">${escapeHtml(trimmedTitle)}</h1>`);
  }

  let i = 0;
  while (i < blocks.length) {
    const block = blocks[i];

    // Group contiguous blockquotes
    if (block.isQuote) {
      const quoted: Block[] = [];
      while (i < blocks.length && blocks[i].isQuote) {
        quoted.push({ ...blocks[i], isQuote: false });
        i++;
      }
      bodyParts.push(`<blockquote>${renderBlocksHtml(quoted)}</blockquote>`);
      continue;
    }

    // Group contiguous table rows
    if (block.kind.type === "tableRow") {
      const group = block.group;
      const rows: Block[] = [];
      while (i < blocks.length && blocks[i].kind.type === "tableRow" && blocks[i].group === group) {
        rows.push(blocks[i]);
        i++;
      }
      bodyParts.push(renderTableHtml(rows));
      continue;
    }

    // Group contiguous list items
    if (block.kind.type === "unorderedItem" || block.kind.type === "orderedItem") {
      const group = block.group;
      const items: Block[] = [];
      while (
        i < blocks.length &&
        (blocks[i].kind.type === "unorderedItem" || blocks[i].kind.type === "orderedItem") &&
        blocks[i].group === group
      ) {
        items.push(blocks[i]);
        i++;
      }
      bodyParts.push(renderListHtml(items));
      continue;
    }

    bodyParts.push(renderSingleBlockHtml(block));
    i++;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(trimmedTitle || "Message")}</title>
<style>
  @page { margin: 56pt; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    color: #1a1a1a;
    background: #ffffff;
    font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .doc-title {
    margin: 0 0 14pt;
    font-size: 20pt;
    font-weight: 600;
    line-height: 1.25;
  }
  h1, h2, h3, h4, h5, h6 {
    margin: 14pt 0 6pt;
    font-weight: 600;
    line-height: 1.3;
    break-after: avoid;
  }
  h1 { font-size: 16pt; }
  h2 { font-size: 14pt; }
  h3, h4, h5, h6 { font-size: 12.5pt; }
  p { margin: 0 0 9pt; }
  blockquote {
    margin: 0 0 10pt;
    padding: 2pt 0 2pt 12pt;
    border-left: 2.5pt solid #d4d4d4;
    color: #555555;
    break-inside: avoid;
  }
  blockquote p:last-child { margin-bottom: 0; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.92em;
    background: #f0f0f0;
    padding: 1pt 3.5pt;
    border-radius: 3pt;
  }
  pre {
    margin: 0 0 10pt;
    padding: 9pt 11pt;
    background: #f0f0f0;
    border-radius: 5pt;
    overflow-wrap: anywhere;
    white-space: pre-wrap;
    break-inside: avoid;
  }
  pre code {
    background: transparent;
    padding: 0;
    font-size: 11.5pt;
    line-height: 1.45;
  }
  ul, ol {
    margin: 0 0 9pt;
    padding-left: 18pt;
  }
  li { margin: 2pt 0; }
  table {
    width: 100%;
    border-collapse: collapse;
    margin: 0 0 10pt;
    font-size: 12.5pt;
  }
  th, td {
    text-align: left;
    padding: 5pt 8pt;
    border-bottom: 1pt solid #e2e2e2;
    vertical-align: top;
  }
  th {
    font-weight: 600;
    border-bottom: 1.5pt solid #c8c8c8;
  }
  tr { break-inside: avoid; }
  hr {
    border: 0;
    border-top: 1pt solid #e2e2e2;
    margin: 12pt 0;
  }
  a { color: #3340b3; text-decoration: underline; }
  .link-url { color: #666666; font-size: 0.9em; }
</style>
</head>
<body>
${bodyParts.join("\n")}
</body>
</html>`;
}

function renderBlocksHtml(blocks: Block[]): string {
  const parts: string[] = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    if (b.kind.type === "tableRow") {
      const group = b.group;
      const rows: Block[] = [];
      while (i < blocks.length && blocks[i].kind.type === "tableRow" && blocks[i].group === group) {
        rows.push(blocks[i]);
        i++;
      }
      parts.push(renderTableHtml(rows));
    } else if (b.kind.type === "unorderedItem" || b.kind.type === "orderedItem") {
      const group = b.group;
      const items: Block[] = [];
      while (
        i < blocks.length &&
        (blocks[i].kind.type === "unorderedItem" || blocks[i].kind.type === "orderedItem") &&
        blocks[i].group === group
      ) {
        items.push(blocks[i]);
        i++;
      }
      parts.push(renderListHtml(items));
    } else {
      parts.push(renderSingleBlockHtml(b));
      i++;
    }
  }
  return parts.join("\n");
}

function renderSingleBlockHtml(block: Block): string {
  switch (block.kind.type) {
    case "heading": {
      const tag = `h${Math.min(6, Math.max(1, block.kind.level))}`;
      return `<${tag}>${renderRunsHtml(block.cells[0] ?? [])}</${tag}>`;
    }
    case "code":
      return `<pre><code>${escapeHtml((block.rawText ?? "").replace(/\n$/, ""))}</code></pre>`;
    case "hr":
      return "<hr />";
    case "paragraph":
      return `<p>${renderRunsHtml(block.cells[0] ?? [])}</p>`;
    default:
      return "";
  }
}

function renderTableHtml(rows: Block[]): string {
  const headRows = rows.filter((r) => r.kind.type === "tableRow" && r.kind.isHeader);
  const bodyRows = rows.filter((r) => r.kind.type === "tableRow" && !r.kind.isHeader);
  const renderRow = (r: Block, tag: "th" | "td") =>
    `<tr>${r.cells.map((cell) => `<${tag}>${renderRunsHtml(cell)}</${tag}>`).join("")}</tr>`;
  const thead = headRows.length > 0 ? `<thead>${headRows.map((r) => renderRow(r, "th")).join("")}</thead>` : "";
  const tbody = bodyRows.length > 0 ? `<tbody>${bodyRows.map((r) => renderRow(r, "td")).join("")}</tbody>` : "";
  return `<table>${thead}${tbody}</table>`;
}

function renderListHtml(items: Block[]): string {
  const stack: Array<{ tag: "ul" | "ol"; depth: number }> = [];
  const out: string[] = [];

  for (const item of items) {
    if (item.kind.type !== "unorderedItem" && item.kind.type !== "orderedItem") continue;
    const tag: "ul" | "ol" = item.kind.type === "orderedItem" ? "ol" : "ul";
    const depth = item.kind.depth;

    while (stack.length > 0 && stack[stack.length - 1].depth > depth) {
      const closed = stack.pop()!;
      out.push(`</${closed.tag}>`);
    }
    if (stack.length === 0 || stack[stack.length - 1].depth < depth) {
      stack.push({ tag, depth });
      const startAttr =
        item.kind.type === "orderedItem" && item.kind.ordinal !== 1 ? ` start="${item.kind.ordinal}"` : "";
      out.push(`<${tag}${startAttr}>`);
    } else if (stack[stack.length - 1].tag !== tag) {
      const closed = stack.pop()!;
      out.push(`</${closed.tag}>`);
      stack.push({ tag, depth });
      const startAttr =
        item.kind.type === "orderedItem" && item.kind.ordinal !== 1 ? ` start="${item.kind.ordinal}"` : "";
      out.push(`<${tag}${startAttr}>`);
    }
    out.push(`<li>${renderRunsHtml(item.cells[0] ?? [])}</li>`);
  }

  while (stack.length > 0) {
    const closed = stack.pop()!;
    out.push(`</${closed.tag}>`);
  }
  return out.join("");
}
