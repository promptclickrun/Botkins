// A reply that is still arriving, cut into its top-level Markdown blocks. A finished block never
// changes while later text arrives, so it can render once and be kept; only the open last block is
// parsed again on each tick (the way T3 Code and the phone app do it). The splitter keeps where it
// stopped, so each tick looks only at the text that arrived (createBlockSplitter).

// Reference definitions, footnotes, raw HTML, container directives and display math can tie blocks
// together (a late "[x]: url" changes a link in an earlier paragraph; footnotes are numbered across
// the whole text), so text that has any of them is rendered whole. The line-start part is checked
// line by line; a footnote mark anywhere.
const WIDE_LINE = /^ {0,3}(?:\[[^\]\n]+\]:|<[A-Za-z!?/]|:::|\$\$)/;
const WIDE_LINE_HEAD = /^ {0,3}[[<:$]/;
const FOOTNOTE = "[^";
// A backtick fence's info string cannot contain a backtick, so "```a``` is inline" is a code span.
const FENCE_PATTERN = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/;
const FENCE_HEAD = /^ {0,3}(?:```|~~~)/;
// After a blank line these still continue the previous block: indented content or a list item.
const CONTINUATION_PATTERN = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/;
// The most of a line the patterns above need to see, unless the line may be a fence.
const HEAD = 12;
const NON_SPACE = /\S/g;

/** Where the scan stands after some lines. Copied to look at a line that may still grow. */
type Scan = {
  /** Where each finished block ends, in order. */
  cuts: number[];
  blockStart: number;
  fence: string | null;
  fenceIndent: number;
  /** The open fence's first line opened its block (a top-level code block), and where its code starts. */
  fenceOpensBlock: boolean;
  fenceInfo: string;
  codeStart: number;
  afterBlankLine: boolean;
  /** A line left of an indented fence: the rest stays in this block (list items are not tracked here). */
  stopped: boolean;
};

const freshScan = (): Scan => ({
  cuts: [],
  blockStart: 0,
  fence: null,
  fenceIndent: 0,
  fenceOpensBlock: false,
  fenceInfo: "",
  codeStart: 0,
  afterBlankLine: false,
  stopped: false,
});

/** Whether the line from `start` to `end` holds only white space; looks only as far as its first other character. */
function blankLine(text: string, start: number, end: number) {
  NON_SPACE.lastIndex = start;
  const found = NON_SPACE.exec(text);
  return !found || found.index >= end;
}

/**
 * One line, from `start` to `end` (its "\n" not included), moves the scan on. Only the line's first
 * few characters are read, unless it may be a fence. Returns how many characters it read.
 */
function scanLine(scan: Scan, text: string, start: number, end: number): number {
  if (scan.stopped) return 0;
  const head = text.slice(start, Math.min(end, start + HEAD));
  const fenceLike = FENCE_HEAD.test(head);
  const line = fenceLike ? text.slice(start, end) : head;
  const opener = fenceLike ? FENCE_PATTERN.exec(line)?.[1] : undefined;
  if (scan.fence !== null) {
    if (/\S/.test(head.slice(0, scan.fenceIndent))) {
      scan.stopped = true;
      return line.length;
    }
    if (opener && opener[0] === scan.fence[0] && opener.length >= scan.fence.length && line.trim() === opener) {
      scan.fence = null;
      // A top-level code block can't be continued: what follows starts a block of its own.
      if (scan.fenceOpensBlock) scan.afterBlankLine = true;
    }
  } else if (blankLine(text, start, end)) {
    scan.afterBlankLine = true;
  } else {
    if (scan.afterBlankLine && start > scan.blockStart && !CONTINUATION_PATTERN.test(head)) {
      scan.cuts.push(start);
      scan.blockStart = start;
    }
    scan.afterBlankLine = false;
    scan.fence = opener ?? null;
    if (opener) {
      scan.fenceIndent = line.indexOf(opener);
      scan.fenceOpensBlock = start === scan.blockStart && scan.fenceIndent === 0;
      scan.fenceInfo = line.slice(scan.fenceIndent + opener.length).trim();
      scan.codeStart = end + 1;
    }
  }
  return line.length;
}

/** Whether the line from `start` to `end` ties blocks together (see WIDE_LINE). */
function wideLine(text: string, start: number, end: number) {
  return WIDE_LINE_HEAD.test(text.slice(start, Math.min(end, start + 4))) && WIDE_LINE.test(text.slice(start, end));
}

const copyScan = (scan: Scan): Scan => ({ ...scan, cuts: scan.cuts.slice() });

export type SplitBlocks = {
  /** The text's blocks, in order; joined they give the text back. */
  blocks: string[];
  /** Set when the last block is a code fence at the top level that is still open: its language and its code so far. */
  openFence?: { language: string; code: string };
  /** True when no fence is open and the text ends in a blank line. */
  endsBlank: boolean;
};

/**
 * Cuts a growing text into its blocks, looking only at what arrived since the last call. Text that
 * changed before its end (a secret redacted in the middle) is split again from the start.
 */
export function createBlockSplitter() {
  let text = "";
  let wide = false;
  // The scan through the last complete line ("\n"), where the next line starts, and how far the
  // text was already searched for a line break and for a footnote mark.
  let scan = freshScan();
  let lineStart = 0;
  let searched = 0;
  const splitter = {
    /** Characters read so far: about the text's length while it only grows. */
    scanned: 0,
    split(next: string): SplitBlocks | null {
      if (!next.startsWith(text)) {
        wide = false;
        scan = freshScan();
        lineStart = 0;
        searched = 0;
      }
      text = next;
      // remark-parse strips a leading BOM; a carriage return or another line separator changes where lines end.
      if (!wide && searched === 0 && next.startsWith("\uFEFF")) wide = true;
      if (!wide) {
        const from = Math.max(0, searched - 1);
        wide = next.indexOf(FOOTNOTE, from) >= 0 || /[\r\u2028\u2029]/.test(next.slice(searched));
      }
      let end = next.indexOf("\n", Math.max(lineStart, searched));
      searched = next.length;
      for (; end >= 0 && !wide; end = next.indexOf("\n", lineStart)) {
        if (wideLine(next, lineStart, end)) wide = true;
        splitter.scanned += scanLine(scan, next, lineStart, end);
        lineStart = end + 1;
      }
      if (wide || wideLine(next, lineStart, next.length)) {
        wide = true;
        return null;
      }
      // The last line may still grow: it moves a copy of the scan.
      const last = copyScan(scan);
      splitter.scanned += scanLine(last, next, lineStart, next.length);
      const blocks: string[] = [];
      let from = 0;
      for (const cut of last.cuts) {
        blocks.push(next.slice(from, cut));
        from = cut;
      }
      blocks.push(next.slice(from));
      const open = !last.stopped && last.fence !== null && last.fenceOpensBlock;
      return {
        blocks,
        openFence: open ? { language: last.fenceInfo.split(/\s/)[0] ?? "", code: next.slice(Math.min(next.length, last.codeStart)) } : undefined,
        endsBlank: !last.stopped && last.fence === null && last.afterBlankLine,
      };
    },
  };
  return splitter;
}

export type BlockSplitter = ReturnType<typeof createBlockSplitter>;

/**
 * Cuts Markdown at blank lines that close every open block, so each piece renders exactly as it
 * would inside the whole text, and the pieces joined give the text back. Returns null when the text
 * uses syntax that spans blocks; render it whole then.
 */
export function splitMarkdownBlocks(text: string): string[] | null {
  return createBlockSplitter().split(text)?.blocks ?? null;
}

const TRAILING_BLANK = /\n[ \t\n]*$/;

/**
 * What to render for a streaming reply: the blocks, each as its own source, or the whole text as
 * one block. A block before the last is finished: its trailing line breaks are cut, so that it
 * reads the same whether or not a blank line follows it. The last block is the open one; blank
 * lines at its end are cut too while no code fence is open (blank lines inside one are code).
 * Pass the reply's own splitter so each tick looks only at what arrived.
 */
export function streamBlocks(text: string, splitter: BlockSplitter = createBlockSplitter()): string[] {
  return streamParts(text, splitter).blocks;
}

/** streamBlocks, with the open code fence the last block is, if it is one. */
export function streamParts(text: string, splitter: BlockSplitter = createBlockSplitter()): { blocks: string[]; openFence?: SplitBlocks["openFence"] } {
  const split = splitter.split(text);
  if (!split) return { blocks: [text] };
  const { blocks, openFence, endsBlank } = split;
  return {
    blocks: blocks.map((block, index) => (index < blocks.length - 1 || endsBlank ? block.replace(TRAILING_BLANK, "") : block)),
    openFence,
  };
}
