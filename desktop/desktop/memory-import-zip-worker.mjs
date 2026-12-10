// Hardened local worker-thread ZIP parser for Continuity 8 (Memory Import).
// Streams through ChatGPT, Claude, and Gemini export ZIPs without unpacking raw archive files to disk.
// Enforces compressed size, entry count, streaming decompressed byte/ratio caps, ZIP-slip rejection,
// symlink/FIFO/device/DOS-attribute rejection, encrypted archive rejection, O_NOFOLLOW open,
// provider-specific file/record allowlists, incremental segment capping, and worker resource limits.
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync } from "node:fs";
import { basename, extname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import yauzl from "yauzl";
import { sanitizeOutboundImportText } from "./continuity-guard.mjs";

export const MAX_ZIP_BYTES = 100 * 1024 * 1024; // 100 MiB (Spec §9)
export const MAX_ZIP_ENTRIES = 20_000; // 20,000 entries (Spec §9)
export const MAX_ENTRY_DECOMPRESSED_BYTES = 40 * 1024 * 1024; // 40 MiB per allowlisted file
export const MAX_TOTAL_DECOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MiB total inflated bytes
export const BOMB_RATIO_MIN_BYTES = 4 * 1024 * 1024; // Ratio check kicks in above 4 MiB inflated
export const MAX_INFLATE_RATIO = 200;
export const MAX_NORMALIZED_CHARS = 240_000;
export const MAX_BUFFERED_SEGMENTS = 4_000;
export const MAX_ENTRY_PATH_LENGTH = 512;
export const MAX_ENTRY_DEPTH = 32;
export const WORKER_TIMEOUT_MS = 90_000;
export const WORKER_RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 192,
  maxYoungGenerationSizeMb: 48,
  codeRangeSizeMb: 16,
};

const RESERVED_WIN_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

// Strict allowlist of ChatGPT and Claude top-level (or single-wrapper-dir) export files.
const CHATGPT_CLAUDE_JSON_FILES = new Set([
  "conversations.json",
  "conversations.jsonl",
  "memories.json",
  "memories.jsonl",
  "projects.json",
  "shared_conversations.json",
  "user.json",
  "users.json",
  "model_comparisons.json",
  "message_feedback.json",
]);

// Strict Google Takeout Gemini / Bard root paths ONLY (never arbitrary nested Drive/notes folders).
const GEMINI_TAKEOUT_PATH_RE = /^(?:[^/]+\/)?(?:takeout\/)?my activity\/(?:gemini apps|bard)\/myactivity\.(?:json|html)$/i;

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

/** Decode raw ZIP entry filename bytes without trusting unvalidated strings. */
function decodeEntryName(rawName, generalPurposeBitFlag) {
  if (typeof rawName === "string") return rawName;
  if (!Buffer.isBuffer(rawName) && !(rawName instanceof Uint8Array)) {
    throw new Error("ZIP archive has an invalid entry filename.");
  }
  const isUtf8 = (generalPurposeBitFlag & 0x800) !== 0;
  try {
    return utf8FatalDecoder.decode(rawName);
  } catch {
    if (isUtf8) throw new Error("ZIP archive contains an invalid UTF-8 filename.");
    return Buffer.from(rawName).toString("latin1");
  }
}

/**
 * Validate a single ZIP central-directory entry against traversal, symlinks, special files,
 * encryption, and DOS volume/reparse flags. Runs on EVERY archive entry before allowlist filtering.
 */
export function validateZipEntry(entry) {
  if ((entry.generalPurposeBitFlag & 0x1) !== 0) {
    throw new Error("Encrypted ZIP archives are not supported.");
  }
  const name = decodeEntryName(entry.fileName, entry.generalPurposeBitFlag);
  if (!name || name.length > MAX_ENTRY_PATH_LENGTH) {
    throw new Error("ZIP archive contains an empty or overly long entry path.");
  }
  if (CONTROL_CHAR_RE.test(name)) {
    throw new Error("ZIP archive contains control characters in an entry path.");
  }
  if (name.includes("\\")) {
    throw new Error("ZIP archive contains backslashes in an entry path.");
  }
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    throw new Error("ZIP archive contains an absolute or drive-prefixed path.");
  }

  const trailingSlash = name.endsWith("/");
  const trimmed = trailingSlash ? name.slice(0, -1) : name;
  const segments = trimmed.split("/");
  if (segments.length === 0 || segments.length > MAX_ENTRY_DEPTH) {
    throw new Error("ZIP archive entry path exceeds maximum nesting depth.");
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error("ZIP archive contains path traversal.");
    }
    if (RESERVED_WIN_NAME.test(seg)) {
      throw new Error("ZIP archive contains a reserved filename.");
    }
  }

  const external = entry.externalFileAttributes >>> 0;
  const unixMode = (external >>> 16) & 0xffff;
  const fileType = unixMode & 0o170000;
  const dosAttr = external & 0xff;
  const madeBy = (entry.versionMadeBy >>> 8) & 0xff;

  if (fileType === 0o120000) {
    throw new Error("ZIP archive contains symbolic links, which are not allowed.");
  }
  if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
    throw new Error("ZIP archive contains special files (FIFO, device, or socket), which are not allowed.");
  }
  if ((dosAttr & 0x08) !== 0) {
    throw new Error("ZIP archive contains disallowed volume label entries.");
  }
  const isDosCreator = madeBy === 0 || madeBy === 10 || madeBy === 11 || madeBy === 14;
  if ((external & 0x400) !== 0 && (unixMode === 0 || isDosCreator)) {
    throw new Error("ZIP archive contains symbolic links or reparse points, which are not allowed.");
  }

  const isDir = trailingSlash || fileType === 0o040000 || ((dosAttr & 0x10) !== 0 && unixMode === 0);
  const firstSeg = segments[0];
  const leaf = segments[segments.length - 1];
  const isMacMeta = firstSeg === "__MACOSX" || leaf === ".DS_Store" || leaf.startsWith("._");

  return { name, segments, isDir, skip: isDir || isMacMeta };
}

/**
 * Strict provider-specific file allowlist so mixed Takeout archives (Drive, Chrome, Mail,
 * Google Pay, Health, Location History) and unknown JSON/CSV/MD/TXT/binary files are never inflated.
 */
export function classifyAllowedExportEntry(name, segments, requestedProvider = "auto") {
  const lower = name.toLowerCase();
  const base = basename(lower);
  const depth = segments.length;

  // ChatGPT / Claude standard export files live at root or inside one wrapper folder.
  const isShallow = depth <= 2;
  const wantChatGpt = requestedProvider === "auto" || requestedProvider === "chatgpt";
  const wantClaude = requestedProvider === "auto" || requestedProvider === "claude";
  const wantGemini = requestedProvider === "auto" || requestedProvider === "gemini";

  if (isShallow && base === "chat.html" && wantChatGpt) {
    return "chatgpt-html";
  }
  if (isShallow && CHATGPT_CLAUDE_JSON_FILES.has(base)) {
    if (base === "projects.json" || base === "users.json") {
      return wantClaude ? "claude-json" : null;
    }
    if (base === "user.json" || base === "shared_conversations.json" || base === "model_comparisons.json" || base === "message_feedback.json") {
      return wantChatGpt ? "chatgpt-json" : null;
    }
    return wantChatGpt || wantClaude ? "shared-json" : null;
  }

  // Gemini / Bard Takeout files: strictly require recognized Takeout My Activity/Gemini Apps (or Bard) root
  // or shallow root MyActivity.json / MyActivity.html (which still require explicit Gemini/Bard record markers).
  if (wantGemini) {
    if (GEMINI_TAKEOUT_PATH_RE.test(lower)) {
      return extname(base) === ".html" ? "gemini-html" : "gemini-json";
    }
    if (isShallow && (base === "myactivity.json" || base === "myactivity.html")) {
      return extname(base) === ".html" ? "gemini-html" : "gemini-json";
    }
  }

  return null;
}

function cleanTextLine(value, maxLen = 4000) {
  const s = sanitizeOutboundImportText(String(value ?? "").replace(/\r\n?/g, "\n"));
  if (!s) return "";
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function stripHtmlToText(html) {
  let text = String(html ?? "");
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/(?:p|div|li|tr|h[1-6]|section|article)>/gi, "\n");
  text = text.replace(/<[^>]+>/g, " ");
  text = text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isInteger(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    });
  return text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function makeSegmentCollector(maxBuffered = MAX_BUFFERED_SEGMENTS, maxChars = MAX_NORMALIZED_CHARS) {
  let list = [];
  const prune = () => {
    list.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      return (b.sortTime ?? 0) - (a.sortTime ?? 0);
    });
    const keepLimit = Math.max(100, Math.floor(maxBuffered * 0.6));
    const kept = [];
    let chars = 0;
    const softBudget = maxChars * 2;
    for (const seg of list) {
      if (kept.length >= keepLimit || chars >= softBudget) break;
      kept.push(seg);
      chars += seg.text.length;
    }
    list = kept;
  };
  return {
    push(seg) {
      if (!seg || !seg.text) return;
      list.push(seg);
      if (list.length > maxBuffered) prune();
    },
    finalize() {
      list.sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        return (b.sortTime ?? 0) - (a.sortTime ?? 0);
      });
      const out = [];
      let charBudget = 0;
      for (const seg of list) {
        const remaining = maxChars - charBudget;
        if (remaining <= 0) break;
        const text = seg.text.length > remaining ? seg.text.slice(0, remaining) : seg.text;
        charBudget += text.length;
        out.push({
          file: seg.file,
          line: seg.line,
          ...(seg.heading ? { heading: seg.heading } : {}),
          text,
        });
      }
      return out;
    },
  };
}

function extractChatGptConversationItem(conv, file, line, push) {
  if (!conv || typeof conv !== "object" || !conv.mapping || typeof conv.mapping !== "object") return false;
  const title = typeof conv.title === "string" ? conv.title.trim() : "";
  const nodes = Object.values(conv.mapping).filter((n) => n && typeof n === "object" && n.message);
  nodes.sort((a, b) => (Number(a.message?.create_time) || 0) - (Number(b.message?.create_time) || 0));
  const userParts = [];
  for (const node of nodes) {
    const msg = node.message;
    if (msg?.author?.role !== "user") continue;
    const parts = Array.isArray(msg?.content?.parts) ? msg.content.parts : [];
    const text = parts
      .filter((p) => typeof p === "string")
      .join("\n")
      .trim();
    if (text) userParts.push(cleanTextLine(text, 2000));
  }
  if (userParts.length === 0) return true;
  const created = Number(conv.create_time);
  const date = Number.isFinite(created) && created > 0 ? new Date(created * 1000).toISOString().slice(0, 10) : "";
  const heading = [title, date].filter(Boolean).join(" | ");
  push({
    file,
    line,
    priority: 2,
    sortTime: Number.isFinite(created) ? created * 1000 : line,
    heading,
    text: (heading ? `[${heading}]\n` : "") + userParts.join("\n"),
  });
  return true;
}

function extractClaudeConversationItem(conv, file, line, push) {
  if (!conv || typeof conv !== "object" || !Array.isArray(conv.chat_messages)) return false;
  const title = typeof conv.name === "string" ? conv.name.trim() : "";
  const humanParts = [];
  for (const msg of conv.chat_messages) {
    if (!msg || typeof msg !== "object") continue;
    const sender = String(msg.sender ?? msg.role ?? "").toLowerCase();
    if (sender !== "human" && sender !== "user") continue;
    let text = typeof msg.text === "string" ? msg.text.trim() : "";
    if (!text && Array.isArray(msg.content)) {
      text = msg.content
        .filter((c) => c && typeof c === "object" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n")
        .trim();
    }
    if (text) humanParts.push(cleanTextLine(text, 2000));
  }
  if (humanParts.length === 0) return true;
  const createdMs = typeof conv.created_at === "string" ? Date.parse(conv.created_at) : NaN;
  const date = Number.isFinite(createdMs) ? new Date(createdMs).toISOString().slice(0, 10) : "";
  const heading = [title, date].filter(Boolean).join(" | ");
  push({
    file,
    line,
    priority: 2,
    sortTime: Number.isFinite(createdMs) ? createdMs : line,
    heading,
    text: (heading ? `[${heading}]\n` : "") + humanParts.join("\n"),
  });
  return true;
}

function extractMemoryItem(item, file, line, push) {
  const emit = (text) => {
    const clean = cleanTextLine(text, 4000);
    if (!clean) return;
    push({ file, line, priority: 1, sortTime: Number.MAX_SAFE_INTEGER - line, heading: "Saved memory", text: clean });
  };
  if (typeof item === "string") {
    emit(item);
    return;
  }
  if (!item || typeof item !== "object") return;
  if (typeof item.conversations_memory === "string") emit(item.conversations_memory);
  if (item.project_memories && typeof item.project_memories === "object") {
    for (const val of Object.values(item.project_memories)) {
      if (typeof val === "string") emit(val);
    }
  }
  for (const key of ["content", "text", "memory", "fact", "summary"]) {
    if (typeof item[key] === "string") emit(item[key]);
  }
}

function isClaudeProjectRecord(proj) {
  if (!proj || typeof proj !== "object") return false;
  if (typeof proj.uuid !== "string" || !proj.uuid.trim()) return false;
  return "prompt_template" in proj || "docs" in proj || "creator" in proj || "created_at" in proj;
}

function extractClaudeProjects(data, file, push) {
  if (!Array.isArray(data)) return 0;
  let matched = 0;
  for (let i = 0; i < data.length; i++) {
    const proj = data[i];
    if (!isClaudeProjectRecord(proj)) continue;
    matched += 1;
    const name = cleanTextLine(proj.name, 200);
    const desc = cleanTextLine(proj.description, 1000);
    if (!name && !desc) continue;
    const parts = [];
    if (name) parts.push("Project: " + name);
    if (desc) parts.push("Description: " + desc);
    push({
      file,
      line: i + 1,
      priority: 1,
      sortTime: Number.MAX_SAFE_INTEGER - 10_000 - i,
      heading: name || "Project",
      text: parts.join("\n"),
    });
  }
  return matched;
}

function extractGeminiItem(item, file, line, push, { allowUntagged = false } = {}) {
  if (!item || typeof item !== "object") return false;
  const header = typeof item.header === "string" ? item.header : "";
  const rawTitle = typeof item.title === "string" ? item.title.trim() : "";
  const isGeminiRecord = /gemini|bard/i.test(header) || /^Prompted\s+/i.test(rawTitle);
  if (!isGeminiRecord && !allowUntagged) return false;

  const prompt = rawTitle.replace(/^Prompted\s+/i, "").trim();
  const parts = [];
  if (prompt) parts.push(cleanTextLine(prompt, 2000));
  if (typeof item.prompt === "string" && item.prompt.trim()) parts.push(cleanTextLine(item.prompt, 2000));
  if (typeof item.text === "string" && item.text.trim()) parts.push(cleanTextLine(item.text, 2000));
  if (Array.isArray(item.messages)) {
    for (const m of item.messages) {
      if (!m || typeof m !== "object") continue;
      const role = String(m.role ?? m.author ?? "").toLowerCase();
      if (role && role !== "user" && role !== "human") continue;
      if (typeof m.text === "string" && m.text.trim()) parts.push(cleanTextLine(m.text, 2000));
    }
  }
  if (parts.length === 0) return isGeminiRecord;
  const timeMs = typeof item.time === "string" ? Date.parse(item.time) : NaN;
  const date = Number.isFinite(timeMs) ? new Date(timeMs).toISOString().slice(0, 10) : "";
  push({
    file,
    line,
    priority: 2,
    sortTime: Number.isFinite(timeMs) ? timeMs : line,
    heading: date ? `Gemini | ${date}` : "Gemini",
    text: parts.join("\n"),
  });
  return true;
}

function extractGeminiHtml(html, file, push) {
  const text = stripHtmlToText(html);
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  let matched = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^Prompted\s+/i.test(line)) {
      const prompt = line.replace(/^Prompted\s+/i, "").trim();
      if (prompt) {
        matched += 1;
        push({ file, line: i + 1, priority: 2, sortTime: i, heading: "Gemini", text: cleanTextLine(prompt, 2000) });
      }
    }
  }
  return matched > 0;
}

function extractChatHtmlFallback(html, file, push) {
  const text = sanitizeOutboundImportText(stripHtmlToText(html)).slice(0, 60_000);
  const lines = text.split("\n");
  let buf = [];
  let startLine = 1;
  let chars = 0;
  const flush = () => {
    const joined = buf.join("\n").trim();
    if (joined) push({ file, line: startLine, priority: 3, sortTime: -startLine, heading: basename(file), text: joined });
    buf = [];
    chars = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    if (buf.length === 0) startLine = i + 1;
    buf.push(lines[i]);
    chars += lines[i].length + 1;
    if (chars >= 3000) flush();
  }
  flush();
}

function processAllowedJson(name, kind, rawText, signals, push) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return;
  }
  const lower = name.toLowerCase();
  const base = basename(lower);

  if (base === "memories.json") {
    if (Array.isArray(parsed)) {
      if (parsed.some((x) => x && typeof x === "object" && ("conversations_memory" in x || "project_memories" in x))) {
        signals.claude += 3;
      } else {
        signals.chatgpt += 1;
      }
      for (let i = 0; i < parsed.length; i++) extractMemoryItem(parsed[i], name, i + 1, push);
    } else if (parsed && typeof parsed === "object") {
      if ("conversations_memory" in parsed || "project_memories" in parsed) signals.claude += 3;
      if (Array.isArray(parsed.memories)) {
        for (let i = 0; i < parsed.memories.length; i++) extractMemoryItem(parsed.memories[i], name, i + 1, push);
      } else {
        extractMemoryItem(parsed, name, 1, push);
      }
    }
    return;
  }

  if (base === "projects.json") {
    const matched = extractClaudeProjects(parsed, name, push);
    if (matched > 0) signals.claude += 2;
    return;
  }

  if (base === "user.json") {
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && ("chatgpt_plus_user" in parsed || "id" in parsed)) {
      signals.chatgpt += 2;
    }
    return;
  }

  if (base === "users.json") {
    if (Array.isArray(parsed) && parsed.some((x) => x && typeof x === "object" && "uuid" in x)) {
      signals.claude += 2;
    }
    return;
  }

  if (base === "model_comparisons.json" || base === "message_feedback.json") {
    signals.chatgpt += 1;
    return;
  }

  if (base === "conversations.json" || base === "shared_conversations.json") {
    if (!Array.isArray(parsed)) return;
    const sample = parsed.find((x) => x && typeof x === "object");
    if (sample && "mapping" in sample && sample.mapping && typeof sample.mapping === "object") {
      signals.chatgpt += 5;
      for (let i = 0; i < parsed.length; i++) extractChatGptConversationItem(parsed[i], name, i + 1, push);
    } else if (sample && Array.isArray(sample.chat_messages)) {
      signals.claude += 5;
      for (let i = 0; i < parsed.length; i++) extractClaudeConversationItem(parsed[i], name, i + 1, push);
    }
    return;
  }

  if (kind === "gemini-json") {
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.items)
        ? parsed.items
        : Array.isArray(parsed?.conversations)
          ? parsed.conversations
          : [];
    // Always require explicit Gemini/Bard record markers (header or Prompted prefix); never allow untagged records.
    let matched = 0;
    for (let i = 0; i < items.length; i++) {
      if (extractGeminiItem(items[i], name, i + 1, push, { allowUntagged: false })) matched += 1;
    }
    if (matched > 0) signals.gemini += 5;
  }
}

/** Parse a single JSONL line directly from the inflate stream without buffering the whole file. */
function processAllowedJsonlLine(name, kind, base, rawLine, lineNo, signals, push) {
  const line = rawLine.trim();
  if (!line) return;
  let item;
  try {
    item = JSON.parse(line);
  } catch {
    return;
  }
  if (base === "memories.jsonl") {
    if (item && typeof item === "object" && ("conversations_memory" in item || "project_memories" in item)) {
      signals.claude += 2;
    } else {
      signals.chatgpt += 1;
    }
    extractMemoryItem(item, name, lineNo, push);
  } else if (base === "conversations.jsonl") {
    if (extractChatGptConversationItem(item, name, lineNo, push)) signals.chatgpt += 2;
    else if (extractClaudeConversationItem(item, name, lineNo, push)) signals.claude += 2;
  } else if (kind === "gemini-json") {
    if (extractGeminiItem(item, name, lineNo, push, { allowUntagged: false })) signals.gemini += 2;
  }
}

/** Stream a JSONL ZIP entry directly from inflate line-by-line while enforcing bomb/size/ratio caps. */
function streamJsonlEntryBounded(zipfile, entry, state, limits, onLine) {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err) return reject(err);
      const decoder = new StringDecoder("utf8");
      const MAX_LINE_CHARS = 4 * 1024 * 1024;
      let entryBytes = 0;
      let checkedBinary = false;
      let binary = false;
      let done = false;
      let carry = "";
      let lineNo = 0;
      const fail = (error) => {
        if (done) return;
        done = true;
        try {
          stream.destroy();
        } catch {}
        reject(error);
      };
      const emitCompleteLines = (chunkText) => {
        carry += chunkText;
        let nl = carry.indexOf("\n");
        while (nl !== -1) {
          lineNo += 1;
          const line = carry.slice(0, nl);
          carry = carry.slice(nl + 1);
          if (line.length <= MAX_LINE_CHARS) onLine(line, lineNo);
          nl = carry.indexOf("\n");
        }
        if (carry.length > MAX_LINE_CHARS) {
          // Discard pathological single oversized line instead of buffering unbounded RAM.
          carry = "";
        }
      };
      stream.on("data", (chunk) => {
        if (done) return;
        entryBytes += chunk.length;
        state.totalDecompressedBytes += chunk.length;
        if (entryBytes > limits.maxEntryBytes) {
          return fail(new Error("ZIP entry exceeds decompressed size limit (possible ZIP bomb)."));
        }
        if (state.totalDecompressedBytes > limits.maxTotalBytes) {
          return fail(new Error("ZIP archive exceeds total decompressed size limit (possible ZIP bomb)."));
        }
        if (
          entryBytes > limits.bombRatioMinBytes &&
          entryBytes / Math.max(1, entry.compressedSize) > limits.maxInflateRatio
        ) {
          return fail(new Error("ZIP entry compression ratio exceeds safety limit (possible ZIP bomb)."));
        }
        if (!checkedBinary) {
          checkedBinary = true;
          binary = isProbablyBinary(chunk);
        }
        if (!binary) {
          emitCompleteLines(decoder.write(chunk));
        }
      });
      stream.on("error", fail);
      stream.on("end", () => {
        if (done) return;
        done = true;
        if (!binary) {
          const tail = carry + decoder.end();
          if (tail.trim() && tail.length <= MAX_LINE_CHARS) {
            lineNo += 1;
            onLine(tail, lineNo);
          }
        }
        resolve();
      });
    });
  });
}

function resolveDetectedProvider(signals, requestedProvider) {
  const ranked = Object.entries(signals)
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1]);

  let detectedProvider = "unknown";
  let ambiguousProvider = false;
  if (ranked.length === 0) {
    detectedProvider = "unknown";
    ambiguousProvider = true;
  } else if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) {
    detectedProvider = ranked[0][0];
    ambiguousProvider = true;
  } else {
    detectedProvider = ranked[0][0];
    ambiguousProvider = false;
  }

  const effectiveProvider =
    requestedProvider && requestedProvider !== "auto"
      ? requestedProvider
      : detectedProvider !== "unknown"
        ? detectedProvider
        : "summary";

  return { detectedProvider, ambiguousProvider, effectiveProvider };
}

function readEntryBounded(zipfile, entry, state, limits) {
  return new Promise((resolve, reject) => {
    if (entry.uncompressedSize > limits.maxEntryBytes) {
      return reject(new Error("ZIP entry exceeds decompressed size limit (possible ZIP bomb)."));
    }
    zipfile.openReadStream(entry, (err, stream) => {
      if (err) return reject(err);
      const chunks = [];
      let entryBytes = 0;
      let done = false;
      const fail = (error) => {
        if (done) return;
        done = true;
        try {
          stream.destroy();
        } catch {}
        reject(error);
      };
      stream.on("data", (chunk) => {
        if (done) return;
        entryBytes += chunk.length;
        state.totalDecompressedBytes += chunk.length;
        if (entryBytes > limits.maxEntryBytes) {
          return fail(new Error("ZIP entry exceeds decompressed size limit (possible ZIP bomb)."));
        }
        if (state.totalDecompressedBytes > limits.maxTotalBytes) {
          return fail(new Error("ZIP archive exceeds total decompressed size limit (possible ZIP bomb)."));
        }
        if (
          entryBytes > limits.bombRatioMinBytes &&
          entryBytes / Math.max(1, entry.compressedSize) > limits.maxInflateRatio
        ) {
          return fail(new Error("ZIP entry compression ratio exceeds safety limit (possible ZIP bomb)."));
        }
        chunks.push(chunk);
      });
      stream.on("error", fail);
      stream.on("end", () => {
        if (done) return;
        done = true;
        resolve(Buffer.concat(chunks, entryBytes));
      });
    });
  });
}

function isProbablyBinary(buf) {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Stream-parse a ZIP archive from disk without unpacking files, opening with O_NOFOLLOW + fromFd.
 * Intended to run inside the worker thread.
 */
export async function parseZipArchive(zipPath, { provider = "auto", limits: customLimits = {} } = {}) {
  const limits = {
    maxZipBytes: customLimits.maxZipBytes ?? MAX_ZIP_BYTES,
    maxEntries: customLimits.maxEntries ?? MAX_ZIP_ENTRIES,
    maxEntryBytes: customLimits.maxEntryBytes ?? MAX_ENTRY_DECOMPRESSED_BYTES,
    maxTotalBytes: customLimits.maxTotalBytes ?? MAX_TOTAL_DECOMPRESSED_BYTES,
    bombRatioMinBytes: customLimits.bombRatioMinBytes ?? BOMB_RATIO_MIN_BYTES,
    maxInflateRatio: customLimits.maxInflateRatio ?? MAX_INFLATE_RATIO,
    maxNormalizedChars: customLimits.maxNormalizedChars ?? MAX_NORMALIZED_CHARS,
    maxBufferedSegments: customLimits.maxBufferedSegments ?? MAX_BUFFERED_SEGMENTS,
  };

  // Atomically reject symlinks at open time via O_NOFOLLOW (eliminates TOCTOU swap race).
  let fd;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(zipPath, flags);
  } catch (err) {
    if (err?.code === "ELOOP") throw new Error("ZIP archive must be a regular file.");
    // Fallback check when lstat reports symlink on platforms without O_NOFOLLOW.
    try {
      if (lstatSync(zipPath).isSymbolicLink()) throw new Error("ZIP archive must be a regular file.");
    } catch (e) {
      if (e?.message?.includes("regular file")) throw e;
    }
    throw new Error("ZIP archive could not be opened.");
  }

  let st;
  try {
    st = fstatSync(fd);
    if (!st.isFile()) throw new Error("ZIP archive must be a regular file.");
    if (st.size <= 0) throw new Error("ZIP archive is empty.");
    if (st.size > limits.maxZipBytes) {
      throw new Error(`ZIP archive exceeds the ${Math.round(limits.maxZipBytes / (1024 * 1024))} MiB limit.`);
    }
  } catch (err) {
    try {
      closeSync(fd);
    } catch {}
    throw err;
  }

  const signals = { chatgpt: 0, claude: 0, gemini: 0 };
  const collector = makeSegmentCollector(limits.maxBufferedSegments, limits.maxNormalizedChars);
  const state = { entriesScanned: 0, totalDecompressedBytes: 0, hasConversationsJson: false };

  let fdOwned = true;
  try {
    await new Promise((resolve, reject) => {
      yauzl.fromFd(
        fd,
        { lazyEntries: true, decodeStrings: false, validateEntrySizes: true, autoClose: false },
        (openErr, zipfile) => {
          if (openErr || !zipfile) {
            return reject(new Error("Could not read ZIP archive: " + (openErr?.message || "malformed archive")));
          }
          // yauzl owns and closes `fd` when zipfile.close() is called.
          fdOwned = false;

          if (zipfile.entryCount > limits.maxEntries) {
            try {
              zipfile.close();
            } catch {}
            return reject(new Error(`ZIP archive has too many entries (maximum ${limits.maxEntries.toLocaleString("en-US")}).`));
          }

          let settled = false;
          let deferredChatHtml = null;
          const finish = (err) => {
            if (settled) return;
            settled = true;
            try {
              zipfile.close();
            } catch {}
            if (err) reject(err);
            else resolve();
          };

          zipfile.on("error", (err) => finish(new Error("Malformed ZIP archive: " + (err?.message || "read error"))));
          zipfile.on("end", async () => {
            try {
              // Only inflate deferred chat.html when conversations.json was absent from the archive.
              if (!state.hasConversationsJson && deferredChatHtml) {
                const buf = await readEntryBounded(zipfile, deferredChatHtml.entry, state, limits);
                if (buf.length > 0 && !isProbablyBinary(buf)) {
                  extractChatHtmlFallback(buf.toString("utf8"), deferredChatHtml.name, collector.push);
                }
              }
              finish(null);
            } catch (err) {
              finish(err);
            }
          });

          zipfile.on("entry", async (entry) => {
            try {
              state.entriesScanned += 1;
              if (state.entriesScanned > limits.maxEntries) {
                return finish(new Error(`ZIP archive has too many entries (maximum ${limits.maxEntries.toLocaleString("en-US")}).`));
              }

              // Validate EVERY entry (even skipped/non-allowlisted entries) against traversal, symlinks, FIFOs, encryption.
              const checked = validateZipEntry(entry);
              if (checked.skip) {
                zipfile.readEntry();
                return;
              }

              const kind = classifyAllowedExportEntry(checked.name, checked.segments, provider);
              if (!kind) {
                zipfile.readEntry();
                return;
              }

              const lower = checked.name.toLowerCase();
              const base = basename(lower);
              if (kind === "chatgpt-html") {
                signals.chatgpt += 2;
                if (!state.hasConversationsJson && !deferredChatHtml) {
                  deferredChatHtml = { entry, name: checked.name };
                }
                zipfile.readEntry();
                return;
              }

              const ext = extname(lower);
              if (ext === ".jsonl") {
                if (base === "conversations.jsonl") state.hasConversationsJson = true;
                await streamJsonlEntryBounded(zipfile, entry, state, limits, (line, lineNo) => {
                  processAllowedJsonlLine(checked.name, kind, base, line, lineNo, signals, collector.push);
                });
                zipfile.readEntry();
                return;
              }

              const buf = await readEntryBounded(zipfile, entry, state, limits);
              if (buf.length > 0 && !isProbablyBinary(buf)) {
                const rawText = buf.toString("utf8");
                if (ext === ".json") {
                  if (base === "conversations.json") state.hasConversationsJson = true;
                  processAllowedJson(checked.name, kind, rawText, signals, collector.push);
                } else if (kind === "gemini-html") {
                  if (extractGeminiHtml(rawText, checked.name, collector.push)) {
                    signals.gemini += 3;
                  }
                }
              }
              zipfile.readEntry();
            } catch (err) {
              finish(err);
            }
          });

          zipfile.readEntry();
        },
      );
    });
  } finally {
    if (fdOwned) {
      try {
        closeSync(fd);
      } catch {}
    }
  }

  const { detectedProvider, ambiguousProvider, effectiveProvider } = resolveDetectedProvider(signals, provider);
  return {
    detectedProvider,
    ambiguousProvider,
    provider: effectiveProvider,
    entriesScanned: state.entriesScanned,
    bytesRead: state.totalDecompressedBytes,
    segments: collector.finalize(),
  };
}

/** Run `parseZipArchive` in an isolated `node:worker_threads` worker with bounded V8 memory limits. */
export function parseExportZipInWorker(zipPath, { provider = "auto", limits, signal, timeoutMs = WORKER_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error("Import cancelled."));
    }
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { zipPath, provider, limits },
      resourceLimits: WORKER_RESOURCE_LIMITS,
    });
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate().catch(() => {});
      if (err) reject(err);
      else resolve(value);
    };
    const onAbort = () => finish(new Error("Import cancelled."));
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const timer = setTimeout(() => finish(new Error("ZIP parsing timed out.")), timeoutMs);
    timer.unref?.();

    worker.on("message", (msg) => {
      if (msg && msg.ok) finish(null, msg.result);
      else finish(new Error(msg?.error || "Failed to parse ZIP archive."));
    });
    worker.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    worker.on("exit", (code) => {
      if (!settled) {
        finish(new Error(code === 0 ? "ZIP worker exited without a result." : `ZIP worker exited with code ${code}.`));
      }
    });
  });
}

if (!isMainThread && parentPort) {
  parseZipArchive(workerData.zipPath, {
    provider: workerData.provider ?? "auto",
    limits: workerData.limits ?? {},
  })
    .then((result) => parentPort.postMessage({ ok: true, result }))
    .catch((err) => parentPort.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) }));
}
