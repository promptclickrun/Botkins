// Tightened default output caps for Botkins harness `read` and `bash` tools, with an easy escape
// hatch whenever the model legitimately needs larger output.
//
// Pi's built-in defaults (50 KB / 2,000 lines) let a single `npm test` run or full-file read dump
// ~15k tokens into the context window forever. Here we default to 20 KB / 500 lines:
//   - `read` accepts `offset` and `limit`, and also `maxBytes` (up to 50 KB) or explicit `limit`
//     to read larger slices when needed. Truncation notices give the exact next `offset`.
//   - `bash` keeps the last 20 KB / 500 lines by default, accepts `maxBytes` (up to 50 KB) for a
//     single call that needs more, and always saves the complete output to a temp file whose path
//     is returned in the notice so the model can inspect any slice with `read` or `grep`.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const READ_DEFAULT_MAX_LINES = 500;
export const READ_DEFAULT_MAX_BYTES = 20 * 1024; // 20 KB
export const READ_HARD_MAX_LINES = 2000;
export const READ_HARD_MAX_BYTES = 50 * 1024; // 50 KB

export const BASH_DEFAULT_MAX_LINES = 500;
export const BASH_DEFAULT_MAX_BYTES = 20 * 1024; // 20 KB
export const BASH_HARD_MAX_BYTES = 50 * 1024; // 50 KB

const TRAILING_NOTICE_RE = /\n\n\[(Showing lines \d+-\d+ of \d+[^\]]*|\d+ more lines in file\. Use offset=\d+ to continue\.)\]$/;
const BASH_FULL_OUTPUT_RE = /Full output:\s*([^\]]+)\]/;
const BASH_EXIT_RE = /\n\n(Command exited with code -?\d+)$/;

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function clampBytes(requested, fallback, hardMax) {
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) return fallback;
  return Math.max(1024, Math.min(Math.floor(requested), hardMax));
}

function writeSpillFile(prefix, content) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const file = join(dir, "output.txt");
  writeFileSync(file, content, "utf8");
  return file;
}

/** Head-truncates text at a line boundary within `maxLines` and `maxBytes`. */
export function truncateHeadText(text, { maxLines, maxBytes }) {
  const lines = text.split("\n");
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return { text, truncated: false, outputLines: totalLines, totalLines, totalBytes, truncatedBy: null };
  }
  const firstLineBytes = Buffer.byteLength(lines[0], "utf8");
  if (firstLineBytes > maxBytes) {
    return { text: "", truncated: true, firstLineExceedsLimit: true, firstLineBytes, outputLines: 0, totalLines, totalBytes, truncatedBy: "bytes" };
  }
  const kept = [];
  let bytes = 0;
  let truncatedBy = "lines";
  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const lineBytes = Buffer.byteLength(lines[i], "utf8") + (i > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    kept.push(lines[i]);
    bytes += lineBytes;
  }
  return { text: kept.join("\n"), truncated: true, firstLineExceedsLimit: false, outputLines: kept.length, totalLines, totalBytes, truncatedBy };
}

/** Tail-truncates text at a line boundary within `maxLines` and `maxBytes`. */
export function truncateTailText(text, { maxLines, maxBytes }) {
  const lines = text.split("\n");
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return { text, truncated: false, outputLines: totalLines, totalLines, totalBytes, truncatedBy: null };
  }
  const kept = [];
  let bytes = 0;
  let truncatedBy = "lines";
  for (let i = lines.length - 1; i >= 0 && kept.length < maxLines; i--) {
    const lineBytes = Buffer.byteLength(lines[i], "utf8") + (kept.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      if (kept.length === 0) {
        // Keep the tail of the single oversized line.
        const buf = Buffer.from(lines[i], "utf8");
        let start = Math.max(0, buf.length - maxBytes);
        while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
        kept.push(buf.subarray(start).toString("utf8"));
      }
      break;
    }
    kept.push(lines[i]);
    bytes += lineBytes;
  }
  kept.reverse();
  return { text: kept.join("\n"), truncated: true, outputLines: kept.length, totalLines, totalBytes, truncatedBy };
}

/**
 * Wraps Pi's `read` tool with tighter default caps (500 lines / 20 KB) while keeping explicit
 * `limit` / `maxBytes` (up to 50 KB) and `offset` continuation straightforward.
 */
export function harnessRead(definition) {
  const props = definition.parameters?.properties ?? {};
  const parameters = {
    ...definition.parameters,
    properties: {
      ...props,
      maxBytes: {
        type: "number",
        description: `Optional byte cap for this read (default ${READ_DEFAULT_MAX_BYTES}, max ${READ_HARD_MAX_BYTES}). Increase or pass offset/limit when you need a larger slice.`,
      },
    },
  };
  return {
    ...definition,
    description:
      `Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. ` +
      `For text files, output defaults to ${READ_DEFAULT_MAX_LINES} lines or ${READ_DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). ` +
      `Use offset/limit to paginate, or pass maxBytes (up to ${READ_HARD_MAX_BYTES / 1024}KB) when you genuinely need a larger chunk.`,
    parameters,
    async execute(id, input, signal, onUpdate, ctx) {
      const { maxBytes: requestedBytes, ...rest } = input ?? {};
      const maxBytes = clampBytes(requestedBytes, READ_DEFAULT_MAX_BYTES, READ_HARD_MAX_BYTES);
      const explicitLimit = typeof rest.limit === "number" && Number.isFinite(rest.limit) && rest.limit > 0;
      const maxLines = explicitLimit ? Math.min(Math.floor(rest.limit), READ_HARD_MAX_LINES) : READ_DEFAULT_MAX_LINES;
      // Pass a default line limit only when the caller didn't give one so Pi streams less work too.
      const forwarded = explicitLimit ? rest : { ...rest, limit: maxLines };
      const result = await definition.execute(id, forwarded, signal, onUpdate, ctx);
      if (!Array.isArray(result?.content)) return result;
      // Leave images alone.
      if (result.content.some((part) => part?.type === "image")) return result;
      const textPart = result.content.find((part) => part?.type === "text" && typeof part.text === "string");
      if (!textPart) return result;

      // Strip Pi's own trailing continuation notice before applying our byte cap so we emit one clean notice.
      let body = textPart.text;
      let existingNotice = "";
      const match = TRAILING_NOTICE_RE.exec(body);
      if (match) {
        existingNotice = match[1];
        body = body.slice(0, match.index);
      }

      const startLine = rest.offset && rest.offset > 0 ? Math.floor(rest.offset) : 1;
      const cut = truncateHeadText(body, { maxLines, maxBytes });
      if (!cut.truncated) {
        if (!existingNotice) return result;
        // Reattach Pi's continuation notice, adding a hint about maxBytes if useful.
        return {
          ...result,
          content: [{ type: "text", text: `${body}\n\n[${existingNotice} Pass maxBytes (up to ${READ_HARD_MAX_BYTES}) or a larger limit for bigger chunks.]` }],
        };
      }

      let outText;
      if (cut.firstLineExceedsLimit) {
        outText = `[Line ${startLine} is ${formatSize(cut.firstLineBytes)}, exceeds ${formatSize(maxBytes)} limit. Pass maxBytes=${READ_HARD_MAX_BYTES} or inspect via bash: sed -n '${startLine}p' ${rest.path} | head -c ${maxBytes}]`;
      } else {
        const endLine = startLine + cut.outputLines - 1;
        const nextOffset = endLine + 1;
        outText = `${cut.text}\n\n[Showing lines ${startLine}-${endLine} (${formatSize(maxBytes)} / ${maxLines}-line default cap). Use offset=${nextOffset} to continue, or pass maxBytes (up to ${READ_HARD_MAX_BYTES}) for larger slices.]`;
      }
      return { ...result, content: [{ type: "text", text: outText }] };
    },
  };
}

const BOTKINS_READ_HEADER_RE = /^(Read file .+, lines )(\d+)-(\d+)$/;
const BOTKINS_READ_NOTICE_RE = /\n\[Output truncated\. Continue reading with offset: \d+\]$/;

/**
 * The Botkins harness's `read` result cut to the Botkins legacy harness's read caps. The engine keeps up to
 * 2,000 lines or 50 KB of a file per read, and its `tool_output` limits don't reach its read, so its
 * result is cut here, on its way to the model. The default is 500 lines or 20 KB;
 * a read that names its own `limit` gets up to that many lines (at most 2,000) within 50 KB, the
 * engine's read having no maxBytes. Anything that isn't a file's lines (a folder, an image, an
 * error) is left as it is.
 */
export function capBotkinsRead(text, input = {}) {
  if (typeof text !== "string") return text;
  const notice = BOTKINS_READ_NOTICE_RE.exec(text);
  const full = notice ? text.slice(0, notice.index) : text;
  const newline = full.indexOf("\n");
  const header = BOTKINS_READ_HEADER_RE.exec(newline === -1 ? full : full.slice(0, newline));
  if (!header || newline === -1) return text;
  const start = Number(header[2]);
  const body = full.slice(newline + 1);
  // Only a file's numbered lines are cut: anything else that starts the same way is left alone.
  if (!body.startsWith(`${start}: `)) return text;
  const explicit = typeof input?.limit === "number" && Number.isFinite(input.limit) && input.limit > 0;
  const maxLines = explicit ? Math.min(Math.floor(input.limit), READ_HARD_MAX_LINES) : READ_DEFAULT_MAX_LINES;
  const maxBytes = explicit ? READ_HARD_MAX_BYTES : READ_DEFAULT_MAX_BYTES;
  const cut = truncateHeadText(body, { maxLines, maxBytes });
  if (!cut.truncated) return text;
  if (cut.firstLineExceedsLimit) {
    const larger = !explicit && cut.firstLineBytes <= READ_HARD_MAX_BYTES ? ` Pass limit: 1 with offset: ${start} to read it whole (up to ${formatSize(READ_HARD_MAX_BYTES)}), or` : "";
    return `${header[1].replace(/, lines $/, "")}\n[Line ${start} is ${formatSize(cut.firstLineBytes)}, over the ${formatSize(maxBytes)} limit.${larger} Read part of it with shell: sed -n '${start}p' <file> | head -c ${maxBytes}]`;
  }
  const last = Number(/^(\d+): /.exec(cut.text.slice(cut.text.lastIndexOf("\n") + 1))?.[1] ?? start + cut.outputLines - 1);
  // A larger limit only helps when the default cut it, or when lines (not bytes) did under the hard cap.
  const larger = !explicit || (cut.truncatedBy === "lines" && maxLines < READ_HARD_MAX_LINES) ? ` Pass a larger limit (up to ${READ_HARD_MAX_LINES} lines) for a bigger slice.` : "";
  return `${header[1]}${start}-${last}\n${cut.text}\n[Output truncated. Continue reading with offset: ${last + 1}.${larger}]`;
}

// What the engine's shell puts after its output, last first: an exit code or a timeout line (the
// Chat Completions form), a note that its output file stopped early, and its own truncation notice
// in one of three forms. The cut keeps all of them, and the engine's saved file.
const BOTKINS_SHELL_EXIT_RE = /\n(?:Exit code: [^\n]*|Command timed out[^\n]*)$/;
const BOTKINS_SHELL_STOPPED_RE = /\n\[output file [^\n]* stopped early: [^\n]*\]$/;
const BOTKINS_SHELL_NOTICE_RE = /\n\n?\[showing (?:lines \d+-(\d+) of (\d+)|the last \d+ lines|the last [^\n]*? of (?:the last line|line \d+) \([^\n]*\))(?:; full output saved to ([^\n\]]+))?\]$/;

/**
 * The Botkins harness's `shell` result cut to the Botkins legacy harness's bash cap (the last 500 lines or
 * 20 KB). The engine keeps the last 2,000 lines or 50 KB; its `tool_output` setting would cut every
 * tool, MCP results too, which Botkins legacy leaves whole, so only shell is cut, here. The engine's own
 * notes after the output (exit code, timeout, its saved file) stay as they were.
 */
export function capBotkinsShell(text) {
  if (typeof text !== "string") return text;
  let body = text;
  const peel = (re) => {
    const found = re.exec(body);
    if (!found) return null;
    body = body.slice(0, found.index);
    return found;
  };
  // A timeout line can come with an exit code after it: every such line is kept, in order.
  let after = "";
  for (let found = peel(BOTKINS_SHELL_EXIT_RE); found; found = peel(BOTKINS_SHELL_EXIT_RE)) after = found[0] + after;
  const stopped = peel(BOTKINS_SHELL_STOPPED_RE);
  const notice = peel(BOTKINS_SHELL_NOTICE_RE);
  // The engine puts a blank line before its notice when the output ended in a newline: kept as it was.
  const gap = notice?.[0].startsWith("\n\n") ? "\n" : "";
  const cut = truncateTailText(body, { maxLines: BASH_DEFAULT_MAX_LINES, maxBytes: BASH_DEFAULT_MAX_BYTES });
  if (!cut.truncated) return text;
  const partial = cut.outputLines === 1 && Buffer.byteLength(cut.text) < Buffer.byteLength(body.slice(body.lastIndexOf("\n") + 1));
  const total = notice?.[2] ? Number(notice[2]) : null;
  const end = notice?.[1] ? Number(notice[1]) : total;
  const shown = partial
    ? `the last ${formatSize(Buffer.byteLength(cut.text))} of the last line (${formatSize(Buffer.byteLength(body.slice(body.lastIndexOf("\n") + 1)))})`
    : end !== null
      ? `lines ${Math.max(1, end - cut.outputLines + 1)}-${end} of ${total}`
      : `the last ${cut.outputLines} lines`;
  const saved = notice?.[3] ? `; full output saved to ${notice[3]}` : "";
  return `${cut.text}\n${gap}[showing ${shown}${saved}]${stopped?.[0] ?? ""}${after}`;
}

/**
 * Applies Botkins' tighter default bash output cap (500 lines / 20 KB) to the result of a bash
 * execution, spilling the full output to a temp file whenever truncation happens so `read` / `grep`
 * can inspect any part of it cleanly.
 */
export function capBashOutput(result, { maxBytes = BASH_DEFAULT_MAX_BYTES, maxLines = BASH_DEFAULT_MAX_LINES } = {}) {
  if (!Array.isArray(result?.content)) return result;
  const textPart = result.content.find((part) => part?.type === "text" && typeof part.text === "string");
  if (!textPart) return result;

  let text = textPart.text;
  let exitSuffix = "";
  const exitMatch = BASH_EXIT_RE.exec(text);
  if (exitMatch) {
    exitSuffix = exitMatch[1];
    text = text.slice(0, exitMatch.index);
  }

  // If Pi already truncated and saved a fullOutputPath, preserve that exact file path.
  const existingFullPath = result?.details?.fullOutputPath || BASH_FULL_OUTPUT_RE.exec(text)?.[1]?.trim() || null;

  const cut = truncateTailText(text, { maxLines, maxBytes });
  if (!cut.truncated) return result;

  const fullOutputPath = existingFullPath || writeSpillFile("botkins-bash-", text);
  const startLine = Math.max(1, cut.totalLines - cut.outputLines + 1);
  const endLine = cut.totalLines;
  let nextText =
    `${cut.text}\n\n[Showing last ${cut.outputLines} lines (${startLine}-${endLine} of ${cut.totalLines}, ${formatSize(maxBytes)} cap). ` +
    `Full output saved to ${fullOutputPath} (use read/grep on it, or re-run bash with maxBytes up to ${BASH_HARD_MAX_BYTES}).]`;
  if (exitSuffix) nextText += `\n\n${exitSuffix}`;

  return {
    ...result,
    content: [{ type: "text", text: nextText }],
    details: { ...(result.details && typeof result.details === "object" ? result.details : {}), fullOutputPath },
  };
}
