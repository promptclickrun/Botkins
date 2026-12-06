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
