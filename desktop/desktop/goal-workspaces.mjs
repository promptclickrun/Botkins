// Continuity 10: S11 Goal Workspaces, S20 Inferred Goal Leads, Letter Read State, and A2UI Goal Briefing Letter cards.
// Spec: docs/personal-continuity-spec.md (S11, S20, §3.2, §4, §6.1, §6.2, §7.4, §9).
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import {
  BOT_ID_RE,
  continuityGuard,
  detectSensitiveKind,
  isPreciseLocationText,
  ENTRY_MAX,
  scrubText,
  truncateUtf8Bytes,
} from "./continuity-guard.mjs";
import { fold } from "./hill-climber.mjs";

// Spec §3.2 / continuity-guard.mjs STORE_CAPS values kept literal here so
// module evaluation never hits a TDZ cycle through hill-climber -> upkeep-staging.
export const GOAL_MD_MAX_BYTES = 16 * 1024;
export const PROGRESS_MAX_BYTES = 256 * 1024;
export const PROGRESS_MAX_ENTRIES = 500;
export const BRIEF_MAX_BYTES = 16 * 1024;
export const BRIEF_MAX_LIVE = 20;
export const NOTES_MAX_BYTES = 256 * 1024;
export const FILES_MAX_BYTES = 50 * 1024 * 1024;
export const STUDY_MAX_BYTES = 16 * 1024;
export const LEADS_MAX_BYTES = 128 * 1024;
export const LEADS_MAX_ENTRIES = 200;
export const LEADS_RESOLVED_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const WEEKLY_BRIEF_CAP_MS = 7 * 24 * 60 * 60 * 1000;

export const SAFE_GOAL_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
export const BRIEF_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LETTER_STATE_FILE = "goal-letter-state.json";
const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "but", "by", "can", "could",
  "did", "do", "does", "for", "from", "get", "got", "had", "has", "have", "he", "her", "here",
  "hers", "him", "his", "how", "i", "if", "in", "into", "is", "it", "its", "just", "like",
  "me", "might", "more", "my", "need", "no", "not", "now", "of", "on", "one", "or", "our",
  "out", "over", "she", "should", "so", "some", "still", "talk", "that", "the", "their",
  "them", "then", "there", "these", "they", "this", "to", "too", "up", "us", "very", "want",
  "was", "we", "were", "what", "when", "where", "which", "who", "why", "will", "with", "would",
  "you", "your", "about", "after", "again", "also", "back", "before", "come", "comes", "going",
  "mention", "mentions", "mentioned", "owner", "person", "user", "asks", "asking", "asked",
  "starts", "starting", "started", "bringing", "brings", "brought", "discusses", "discussing",
  "goal", "goals", "lead", "confirm", "confirming", "context", "says", "saying", "said",
]);

/** Generates a spec §4.1 ID with prefix `gol_` and a 26-char Crockford Base32 ULID. */
export function generateGolId(now = Date.now()) {
  let time = Math.max(0, Math.floor(Number.isFinite(now) ? now : Date.now()));
  let timeChars = "";
  for (let i = 0; i < 10; i++) {
    timeChars = CROCKFORD[time % 32] + timeChars;
    time = Math.floor(time / 32);
  }
  const bytes = randomBytes(16);
  let randChars = "";
  for (let i = 0; i < 16; i++) {
    randChars += CROCKFORD[bytes[i] & 31];
  }
  return `gol_${timeChars}${randChars}`;
}

export function assertSafeGoalId(goalId) {
  if (typeof goalId !== "string" || !SAFE_GOAL_ID_RE.test(goalId) || goalId === "." || goalId === ".." || goalId.includes("..")) {
    throw new Error("Invalid goal id.");
  }
  return goalId;
}

export function assertSafeBotId(botId) {
  if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) {
    throw new Error("Invalid bot id.");
  }
  return botId;
}

export function assertSafeNoteRelPath(relPath) {
  if (typeof relPath !== "string" || !relPath.trim() || relPath.includes("\0") || relPath.includes("\\")) {
    throw new Error("Invalid note path.");
  }
  const clean = normalize(relPath.trim()).replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean || clean === "." || clean === ".." || clean.startsWith("../") || clean.split("/").includes("..")) {
    throw new Error("Note path traversal refused.");
  }
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(clean)) {
    throw new Error("Note path contains unsupported characters.");
  }
  return clean;
}

/** Verifies targetPath stays inside dataDir and traverses zero symlinks on any existing segment. */
export function assertNoSymlinksInData(dataDir, targetPath) {
  const absRoot = resolve(dataDir);
  if (existsSync(absRoot)) {
    const rootStat = lstatSync(absRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error("Data root cannot be a symbolic link.");
    }
  }
  const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;
  const absTarget = resolve(absRoot, targetPath);
  let rel = relative(absRoot, absTarget);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    rel = relative(realRoot, absTarget);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error("Path escapes the data folder.");
    }
  }
  const segments = rel ? rel.split(sep).filter(Boolean) : [];
  let cur = realRoot;
  let deepestExisting = realRoot;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === "." || seg === ".." || seg.includes("\0")) {
      throw new Error("Invalid path segment.");
    }
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code === "ENOENT") break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error("Symbolic link refused inside data folder.");
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new Error("Non-directory ancestor refused inside data folder.");
    }
    deepestExisting = cur;
  }
  if (existsSync(deepestExisting)) {
    const realExisting = realpathSync(deepestExisting);
    if (realExisting !== realRoot && !realExisting.startsWith(realRoot + sep)) {
      throw new Error("Resolved path escapes the data folder.");
    }
  }
  return segments.length ? join(realRoot, ...segments) : realRoot;
}

function writeAtomic(dataDir, filePath, text) {
  const safe = assertNoSymlinksInData(dataDir, filePath);
  const dir = dirname(safe);
  assertNoSymlinksInData(dataDir, dir);
  mkdirSync(dir, { recursive: true });
  assertNoSymlinksInData(dataDir, dir);
  const tmp = `${safe}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, safe);
  return safe;
}

export function goalDirPath(dataDir, goalId) {
  assertSafeGoalId(goalId);
  return assertNoSymlinksInData(dataDir, join(dataDir, "goals", goalId));
}

export function goalFolderExists(dataDir, goalId) {
  try {
    const dir = goalDirPath(dataDir, goalId);
    return existsSync(dir) && lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function goalMdPath(dataDir, goalId) {
  return assertNoSymlinksInData(dataDir, join(goalDirPath(dataDir, goalId), "GOAL.md"));
}

export function goalProgressPath(dataDir, goalId) {
  return assertNoSymlinksInData(dataDir, join(goalDirPath(dataDir, goalId), "progress.jsonl"));
}

export function goalStudyPath(dataDir, goalId) {
  return assertNoSymlinksInData(dataDir, join(goalDirPath(dataDir, goalId), "study.json"));
}

export function goalBriefsDir(dataDir, goalId) {
  return assertNoSymlinksInData(dataDir, join(goalDirPath(dataDir, goalId), "briefs"));
}

export function goalBriefsArchiveDir(dataDir, goalId) {
  return assertNoSymlinksInData(dataDir, join(goalDirPath(dataDir, goalId), "briefs", "archive"));
}

export function goalNotesDir(dataDir, goalId) {
  return assertNoSymlinksInData(dataDir, join(goalDirPath(dataDir, goalId), "notes"));
}

export function goalFilesDir(dataDir, goalId) {
  return assertNoSymlinksInData(dataDir, join(goalDirPath(dataDir, goalId), "files"));
}

function walkTreeFiles(dataDir, rootDir, { maxFiles = 500 } = {}) {
  const safeRoot = assertNoSymlinksInData(dataDir, rootDir);
  if (!existsSync(safeRoot)) return { totalBytes: 0, files: [] };
  const rootStat = lstatSync(safeRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { totalBytes: 0, files: [] };

  let totalBytes = 0;
  const files = [];
  const stack = [""];
  while (stack.length) {
    const relDir = stack.pop();
    const curDir = relDir ? join(safeRoot, relDir) : safeRoot;
    let entries;
    try {
      entries = readdirSync(curDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const full = assertNoSymlinksInData(dataDir, join(curDir, ent.name));
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) throw new Error("Symbolic link refused inside goal folder.");
      if (st.isDirectory()) {
        stack.push(rel);
      } else if (st.isFile()) {
        totalBytes += st.size;
        if (files.length < maxFiles) {
          files.push({ path: rel, bytes: st.size, updatedAt: Math.round(st.mtimeMs) });
        }
      }
    }
  }
  files.sort((a, b) => b.updatedAt - a.updatedAt || a.path.localeCompare(b.path));
  return { totalBytes, files };
}

// ── GOAL.md ──

export function readGoalMd(dataDir, goalId) {
  const file = goalMdPath(dataDir, goalId);
  if (!existsSync(file)) return "";
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

export function writeGoalMd(dataDir, goalId, rawText, { secrets = [] } = {}) {
  const cleaned = scrubText(String(rawText ?? ""), { multiline: true, secrets });
  if (isPreciseLocationText(cleaned)) {
    throw new Error("Precise location (coordinates, street/home addresses, or live location) is not allowed in GOAL.md.");
  }
  const bytes = Buffer.byteLength(cleaned, "utf8");
  if (bytes > GOAL_MD_MAX_BYTES) {
    throw new Error(`GOAL.md exceeds ${GOAL_MD_MAX_BYTES} bytes (${bytes} bytes).`);
  }
  writeAtomic(dataDir, goalMdPath(dataDir, goalId), cleaned ? cleaned + "\n" : "");
  return { text: cleaned, bytes: Buffer.byteLength(cleaned ? cleaned + "\n" : "", "utf8") };
}

// ── study.json ──

export function normalizeStudyState(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const pickStr = (v, max = 600) => {
    if (typeof v !== "string") return undefined;
    const s = scrubText(v, { multiline: false }).slice(0, max).trim();
    return s || undefined;
  };
  const pickNum = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined);
  const out = {
    v: 1,
    standing: pickStr(raw.standing, 1200) ?? "",
    category: pickStr(raw.category, 80),
    focus: pickStr(raw.focus, 200),
    mode: pickStr(raw.mode, 80),
    mastery: pickStr(raw.mastery, 80),
    nextStep: pickStr(raw.nextStep, 600) ?? "",
    nextReviewAt: pickNum(raw.nextReviewAt),
    rationale: pickStr(raw.rationale, 800),
    valueContext: pickStr(raw.valueContext, 800),
    lastStudiedAt: pickNum(raw.lastStudiedAt) ?? now,
    lastBriefAt: pickNum(raw.lastBriefAt),
    lastBriefDate: typeof raw.lastBriefDate === "string" && BRIEF_DATE_RE.test(raw.lastBriefDate) ? raw.lastBriefDate : undefined,
    updatedAt: pickNum(raw.updatedAt) ?? now,
  };
  for (const [k, v] of Object.entries(out)) {
    if (v === undefined) delete out[k];
  }
  return out;
}

export function readGoalStudy(dataDir, goalId) {
  const file = goalStudyPath(dataDir, goalId);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return normalizeStudyState(parsed);
  } catch {
    return null;
  }
}

export function writeGoalStudy(dataDir, goalId, rawStudy, now = Date.now()) {
  if (!rawStudy || typeof rawStudy !== "object" || Array.isArray(rawStudy)) {
    throw new Error("Invalid goal study state.");
  }
  const rawBytes = Buffer.byteLength(JSON.stringify(rawStudy) + "\n", "utf8");
  if (rawBytes > STUDY_MAX_BYTES) {
    throw new Error(`study.json exceeds ${STUDY_MAX_BYTES} bytes (${rawBytes} bytes).`);
  }
  const normalized = normalizeStudyState(rawStudy, now);
  if (!normalized) throw new Error("Invalid goal study state.");
  const serialized = JSON.stringify(normalized, null, 2) + "\n";
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > STUDY_MAX_BYTES) {
    throw new Error(`study.json exceeds ${STUDY_MAX_BYTES} bytes (${bytes} bytes).`);
  }
  writeAtomic(dataDir, goalStudyPath(dataDir, goalId), serialized);
  return normalized;
}

// ── progress.jsonl ──

function parseJsonlFile(filePath) {
  if (!existsSync(filePath)) return [];
  let raw = "";
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const entries = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) entries.push(parsed);
    } catch {
      // Skip malformed line without corrupting valid entries.
    }
  }
  return entries;
}

export function readGoalProgress(dataDir, goalId, { limit = 50, since = 0, includeTombstoned = false } = {}) {
  const file = goalProgressPath(dataDir, goalId);
  const all = parseJsonlFile(file);
  const live = includeTombstoned ? all : all.filter((e) => !e.tombstone);
  let lastProgressAt = 0;
  for (const e of live) {
    const ts = Math.max(Number(e.updatedAt) || 0, Number(e.observedAt) || 0, Number(e.createdAt) || 0);
    if (ts > lastProgressAt) lastProgressAt = ts;
  }
  const filtered = since > 0 ? live.filter((e) => (Number(e.createdAt) || 0) >= since) : live;
  const max = Math.max(0, Math.min(PROGRESS_MAX_ENTRIES, Number(limit) || 50));
  const entries = max === 0 ? [] : filtered.slice(-max);
  return {
    entries,
    total: live.length,
    lastProgressAt: lastProgressAt || undefined,
  };
}

/**
 * Appends a §4 provenance `progress` entry to `<data>/goals/<goalId>/progress.jsonl`.
 * Scrubs secrets, validates with `continuityGuard`, and enforces the 500-entry and 256 KiB caps.
 */
export function appendGoalProgress(
  dataDir,
  goalId,
  {
    ws,
    text,
    botId,
    source,
    by = "bot",
    confidence,
    sensitivity,
    tags,
    now = Date.now(),
    secrets = [],
    allowToolSource = true,
  } = {},
) {
  assertSafeGoalId(goalId);
  const cleanedText = scrubText(String(text ?? ""), { multiline: false, secrets }).slice(0, ENTRY_MAX).trim();
  if (!cleanedText) throw new Error("Progress entry text is required.");

  const safeBotId = typeof botId === "string" && BOT_ID_RE.test(botId) ? botId : undefined;
  const detected = detectSensitiveKind(cleanedText, { sensitivity });
  const finalSensitivity = detected.sensitive ? "sensitive" : "normal";
  const finalConfidence =
    typeof confidence === "number" && Number.isFinite(confidence)
      ? confidence
      : detected.sensitive
        ? 0.95
        : 0.9;

  const entrySource =
    source && typeof source === "object"
      ? source
      : {
          type: "tool",
          tool: "goal_progress_add",
          evidenceId: `${goalId}:${now}`,
          at: now,
        };

  const entry = {
    v: 1,
    id: generateGolId(now),
    kind: "progress",
    text: cleanedText,
    confidence: finalConfidence,
    sensitivity: finalSensitivity,
    source: entrySource,
    by,
    bots: safeBotId ? [safeBotId] : [],
    createdAt: now,
    observedAt: now,
    updatedAt: now,
    goalId,
  };
  if (Array.isArray(tags) && tags.length) {
    const cleanTags = [...new Set(tags.map((t) => scrubText(String(t ?? ""), { multiline: false, secrets }).slice(0, 40)).filter(Boolean))].slice(0, 8);
    if (cleanTags.length) entry.tags = cleanTags;
  }

  const guard = continuityGuard(entry, {
    ws,
    allowToolSource: allowToolSource || entrySource.type !== "tool",
    forbidSensitive: false,
  });
  if (!guard.ok) {
    throw new Error(`Progress entry rejected by continuity guard (${guard.reason}): ${guard.detail}`);
  }
  entry.text = guard.text;

  const file = goalProgressPath(dataDir, goalId);
  const existingRaw = existsSync(file) ? readFileSync(file, "utf8") : "";
  const existingEntries = parseJsonlFile(file);
  const liveCount = existingEntries.filter((e) => !e.tombstone).length;
  if (liveCount + 1 > PROGRESS_MAX_ENTRIES) {
    throw new Error(`Goal progress log reached the ${PROGRESS_MAX_ENTRIES}-entry cap.`);
  }
  const nextLine = JSON.stringify(entry) + "\n";
  const prefix = existingRaw && !existingRaw.endsWith("\n") ? existingRaw + "\n" : existingRaw;
  const nextContent = prefix + nextLine;
  const nextBytes = Buffer.byteLength(nextContent, "utf8");
  if (nextBytes > PROGRESS_MAX_BYTES) {
    throw new Error(`Goal progress log exceeds the ${PROGRESS_MAX_BYTES}-byte cap (${nextBytes} bytes).`);
  }

  writeAtomic(dataDir, file, nextContent);
  return {
    entry,
    progressCount: liveCount + 1,
    lastProgressAt: now,
  };
}

// ── briefs/<YYYY-MM-DD>.md & briefs/archive/ ──

export function parseBriefMetadata(content, date) {
  const text = String(content ?? "").replace(/\r\n?/g, "\n").trim();
  const lines = text.split("\n").map((l) => l.trim());
  let title = `Goal briefing · ${date}`;
  for (const line of lines) {
    const m = /^#{1,3}\s+(.+)$/.exec(line);
    if (m) {
      title = m[1].trim();
      break;
    }
  }
  let nextStep = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    const labeled = /^(?:\*\*)?(?:next\s+(?:concrete\s+)?step|one\s+next\s+step)(?:\*\*)?\s*:\s*(.+)$/i.exec(line);
    if (labeled) {
      nextStep = labeled[1].replace(/\*\*$/g, "").trim();
      break;
    }
    if (/^#{1,4}\s+next\s+(?:concrete\s+)?step\b/i.test(line)) {
      const after = lines.slice(i + 1).find((l) => l && !l.startsWith("#"));
      if (after) nextStep = after.replace(/^[-*]\s+/, "").trim();
      break;
    }
  }
  if (!nextStep) {
    const lastNonHeading = [...lines].reverse().find((l) => l && !l.startsWith("#"));
    if (lastNonHeading) nextStep = lastNonHeading.replace(/^[-*]\s+/, "").trim();
  }
  const bodyLines = lines.filter((l) => l && !l.startsWith("#"));
  const preview = (bodyLines[0] ?? title).replace(/^\*\*|\*\*$/g, "").slice(0, 180);
  return { title, nextStep: nextStep.slice(0, 300), preview };
}

export function rotateGoalBriefs(dataDir, goalId, maxLive = BRIEF_MAX_LIVE) {
  const dir = goalBriefsDir(dataDir, goalId);
  if (!existsSync(dir)) return { rotated: [] };
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".md") && BRIEF_DATE_RE.test(name.slice(0, -3)))
    .sort((a, b) => b.localeCompare(a));
  if (files.length <= maxLive) return { rotated: [] };
  const archiveDir = goalBriefsArchiveDir(dataDir, goalId);
  mkdirSync(archiveDir, { recursive: true });
  const toArchive = files.slice(maxLive);
  const rotated = [];
  for (const name of toArchive) {
    const src = assertNoSymlinksInData(dataDir, join(dir, name));
    const dst = assertNoSymlinksInData(dataDir, join(archiveDir, name));
    renameSync(src, dst);
    rotated.push(name.slice(0, -3));
  }
  return { rotated };
}

export function listGoalBriefs(
  dataDir,
  goalId,
  { includeArchived = false, includeContent = false, limit = BRIEF_MAX_LIVE, readState } = {},
) {
  const dir = goalBriefsDir(dataDir, goalId);
  const archiveDir = goalBriefsArchiveDir(dataDir, goalId);
  const state = readState ?? readLetterReadState(dataDir);
  const goalRead = state?.read?.[goalId] ?? {};

  const readDirBriefs = (folder, archived) => {
    if (!existsSync(folder)) return [];
    let names;
    try {
      names = readdirSync(folder);
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      if (!name.endsWith(".md")) continue;
      const date = name.slice(0, -3);
      if (!BRIEF_DATE_RE.test(date)) continue;
      const full = assertNoSymlinksInData(dataDir, join(folder, name));
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      let content = "";
      try {
        content = readFileSync(full, "utf8");
      } catch {
        continue;
      }
      const meta = parseBriefMetadata(content, date);
      const readAt = typeof goalRead[date] === "number" ? goalRead[date] : undefined;
      out.push({
        date,
        filename: name,
        title: meta.title,
        nextStep: meta.nextStep,
        preview: meta.preview,
        bytes: st.size,
        updatedAt: Math.round(st.mtimeMs),
        archived,
        read: Boolean(readAt),
        ...(readAt ? { readAt } : {}),
        ...(includeContent ? { content } : {}),
      });
    }
    return out;
  };

  const live = readDirBriefs(dir, false).sort((a, b) => b.date.localeCompare(a.date));
  const archived = readDirBriefs(archiveDir, true).sort((a, b) => b.date.localeCompare(a.date));
  const combined = includeArchived ? [...live, ...archived] : live;
  const max = Math.max(0, Math.min(100, Number(limit) || BRIEF_MAX_LIVE));
  return {
    briefs: combined.slice(0, max),
    liveCount: live.length,
    archivedCount: archived.length,
  };
}

export function readGoalBrief(dataDir, goalId, date, { readState } = {}) {
  assertSafeGoalId(goalId);
  if (typeof date !== "string" || !BRIEF_DATE_RE.test(date)) {
    throw new Error("Invalid brief date (expected YYYY-MM-DD).");
  }
  const state = readState ?? readLetterReadState(dataDir);
  const readAt = state?.read?.[goalId]?.[date];
  for (const archived of [false, true]) {
    const folder = archived ? goalBriefsArchiveDir(dataDir, goalId) : goalBriefsDir(dataDir, goalId);
    const full = assertNoSymlinksInData(dataDir, join(folder, `${date}.md`));
    if (!existsSync(full)) continue;
    const st = lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile()) continue;
    const content = readFileSync(full, "utf8");
    const meta = parseBriefMetadata(content, date);
    return {
      date,
      filename: `${date}.md`,
      title: meta.title,
      nextStep: meta.nextStep,
      preview: meta.preview,
      content,
      bytes: st.size,
      updatedAt: Math.round(st.mtimeMs),
      archived,
      read: Boolean(readAt),
      ...(readAt ? { readAt } : {}),
    };
  }
  return null;
}

/**
 * Checks the rolling 7-day cap per goal for Goal Briefing Letters.
 * Uses both `study.json` (`lastBriefAt` / `lastBriefDate`) and existing `briefs/<YYYY-MM-DD>.md` files.
 */
export function canWriteWeeklyBrief(dataDir, goalId, now = Date.now()) {
  const study = readGoalStudy(dataDir, goalId);
  const { briefs } = listGoalBriefs(dataDir, goalId, { includeArchived: false, includeContent: false, limit: 5 });
  let lastBriefAt = Number(study?.lastBriefAt) || 0;
  let lastBriefDate = study?.lastBriefDate;

  if (briefs.length) {
    const latest = briefs[0];
    const dateMs = Date.parse(`${latest.date}T00:00:00Z`);
    const hasMatchingStudyTs = Boolean(lastBriefAt && study?.lastBriefDate === latest.date);
    if (!lastBriefDate || latest.date > lastBriefDate) lastBriefDate = latest.date;
    // Keep study.lastBriefAt verbatim when it already records the latest brief date so file mtime
    // jitter never shifts the rolling 7-day cap backward to UTC midnight.
    if (!hasMatchingStudyTs) {
      const fileDateTs = Number.isFinite(dateMs) ? dateMs : (latest.updatedAt || 0);
      if (fileDateTs > lastBriefAt) {
        lastBriefAt = fileDateTs;
      }
    }
  }

  if (!lastBriefAt) {
    return { allowed: true, lastBriefAt: null, lastBriefDate: lastBriefDate ?? null, nextAllowedAt: null };
  }
  const elapsed = now - lastBriefAt;
  const allowed = elapsed >= WEEKLY_BRIEF_CAP_MS;
  return {
    allowed,
    lastBriefAt,
    lastBriefDate: lastBriefDate ?? null,
    nextAllowedAt: allowed ? null : lastBriefAt + WEEKLY_BRIEF_CAP_MS,
  };
}

/**
 * Validates and writes a Goal Briefing Letter to `briefs/<YYYY-MM-DD>.md`, enforcing:
 * - secret scrubbing and `forbidSensitive: true` on every line via `continuityGuard`
 * - 16 KiB max size
 * - rolling 7-day cap per goal (unless `bypassWeeklyCap: true`)
 * - 20 live letter cap with older letters rotated into `briefs/archive/`
 */
export function writeGoalBrief(
  dataDir,
  goalId,
  { date, content, now = Date.now(), bypassWeeklyCap = false, secrets = [] } = {},
) {
  assertSafeGoalId(goalId);
  if (typeof date !== "string" || !BRIEF_DATE_RE.test(date)) {
    throw new Error("Brief date must be YYYY-MM-DD.");
  }
  if (!bypassWeeklyCap) {
    const cap = canWriteWeeklyBrief(dataDir, goalId, now);
    if (!cap.allowed) {
      throw new Error(`Goal Briefing Letter weekly cap active until ${new Date(cap.nextAllowedAt).toISOString()}.`);
    }
  }
  const cleaned = scrubText(String(content ?? ""), { multiline: true, secrets });
  if (!cleaned) throw new Error("Goal Briefing Letter content is required.");
  const finalText = cleaned + "\n";
  const bytes = Buffer.byteLength(finalText, "utf8");
  if (bytes > BRIEF_MAX_BYTES) {
    throw new Error(`Goal Briefing Letter exceeds ${BRIEF_MAX_BYTES} bytes (${bytes} bytes).`);
  }
  for (const line of cleaned.split("\n")) {
    if (!line.trim()) continue;
    const guard = continuityGuard(line, { forbidSensitive: true });
    if (!guard.ok) {
      throw new Error(`Goal Briefing Letter rejected by continuity guard (${guard.reason}): ${guard.detail}`);
    }
  }
  const full = assertNoSymlinksInData(dataDir, join(goalBriefsDir(dataDir, goalId), `${date}.md`));
  writeAtomic(dataDir, full, finalText);
  const { rotated } = rotateGoalBriefs(dataDir, goalId, BRIEF_MAX_LIVE);
  const brief = readGoalBrief(dataDir, goalId, date);
  return { date, filename: `${date}.md`, bytes, rotated, brief };
}

// ── notes/ and files/ ──

export function listGoalNotes(dataDir, goalId, { limit = 50, includeContent = false, maxContentBytes = 8192 } = {}) {
  const dir = goalNotesDir(dataDir, goalId);
  const { totalBytes, files } = walkTreeFiles(dataDir, dir, { maxFiles: Math.max(1, Math.min(200, Number(limit) || 50)) });
  const mapped = files.map((f) => {
    if (!includeContent) return f;
    try {
      const full = assertNoSymlinksInData(dataDir, join(dir, f.path));
      const raw = readFileSync(full, "utf8");
      const content = truncateUtf8Bytes(raw, maxContentBytes);
      return { ...f, content, truncated: Buffer.byteLength(raw, "utf8") > maxContentBytes };
    } catch {
      return f;
    }
  });
  return { totalBytes, files: mapped };
}

export function writeGoalNote(dataDir, goalId, relPath, rawText, { secrets = [] } = {}) {
  assertSafeGoalId(goalId);
  const cleanRel = assertSafeNoteRelPath(relPath);
  const dir = goalNotesDir(dataDir, goalId);
  const full = assertNoSymlinksInData(dataDir, join(dir, cleanRel));
  const cleaned = scrubText(String(rawText ?? ""), { multiline: true, secrets });
  if (isPreciseLocationText(cleaned)) {
    throw new Error("Precise location (coordinates, street/home addresses, or live location) is not allowed in goal notes.");
  }
  const finalText = cleaned ? cleaned + "\n" : "";
  const nextBytes = Buffer.byteLength(finalText, "utf8");

  const current = walkTreeFiles(dataDir, dir, { maxFiles: 1000 });
  const existingSize = existsSync(full) && lstatSync(full).isFile() ? statSync(full).size : 0;
  const totalBytes = current.totalBytes - existingSize + nextBytes;
  if (totalBytes > NOTES_MAX_BYTES) {
    throw new Error(`Goal notes exceed ${NOTES_MAX_BYTES} bytes (${totalBytes} bytes).`);
  }
  writeAtomic(dataDir, full, finalText);
  return { path: cleanRel, bytes: nextBytes, totalBytes };
}

export function listGoalFiles(dataDir, goalId, { limit = 50 } = {}) {
  const dir = goalFilesDir(dataDir, goalId);
  return walkTreeFiles(dataDir, dir, { maxFiles: Math.max(1, Math.min(200, Number(limit) || 50)) });
}

export function goalFilesUsageBytes(dataDir, goalId) {
  return walkTreeFiles(dataDir, goalFilesDir(dataDir, goalId), { maxFiles: 2000 }).totalBytes;
}

export function assertGoalFilesWithinCap(dataDir, goalId, extraBytes = 0) {
  const used = goalFilesUsageBytes(dataDir, goalId);
  const total = used + Math.max(0, Number(extraBytes) || 0);
  if (total > FILES_MAX_BYTES) {
    throw new Error(`Goal files exceed ${FILES_MAX_BYTES} bytes (${total} bytes).`);
  }
  return total;
}

// ── Letter Read State ──

function letterStatePath(dataDir) {
  return assertNoSymlinksInData(dataDir, join(dataDir, LETTER_STATE_FILE));
}

export function readLetterReadState(dataDir) {
  const file = letterStatePath(dataDir);
  if (!existsSync(file)) return { version: 1, read: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || !parsed.read || typeof parsed.read !== "object") {
      return { version: 1, read: {} };
    }
    return { version: 1, read: parsed.read };
  } catch {
    return { version: 1, read: {} };
  }
}

export function isGoalLetterRead(dataDir, goalId, date) {
  if (!SAFE_GOAL_ID_RE.test(String(goalId ?? "")) || !BRIEF_DATE_RE.test(String(date ?? ""))) return false;
  const state = readLetterReadState(dataDir);
  return typeof state.read?.[goalId]?.[date] === "number";
}

export function markGoalLetterRead(dataDir, goalId, date, read = true, now = Date.now()) {
  assertSafeGoalId(goalId);
  if (typeof date !== "string" || !BRIEF_DATE_RE.test(date)) {
    throw new Error("Invalid brief date (expected YYYY-MM-DD).");
  }
  const state = readLetterReadState(dataDir);
  if (!state.read[goalId] || typeof state.read[goalId] !== "object") {
    state.read[goalId] = {};
  }
  let readAt;
  if (read) {
    readAt = now;
    state.read[goalId][date] = now;
  } else {
    delete state.read[goalId][date];
    if (Object.keys(state.read[goalId]).length === 0) delete state.read[goalId];
  }
  writeAtomic(dataDir, letterStatePath(dataDir), JSON.stringify(state, null, 2) + "\n");
  return { goalId, date, read: Boolean(read), ...(readAt ? { readAt } : {}) };
}

export function deleteGoalLetterReadState(dataDir, goalId) {
  if (!SAFE_GOAL_ID_RE.test(String(goalId ?? ""))) return false;
  const file = letterStatePath(dataDir);
  if (!existsSync(file)) return false;
  const state = readLetterReadState(dataDir);
  if (!Object.hasOwn(state.read, goalId)) return false;
  delete state.read[goalId];
  writeAtomic(dataDir, file, JSON.stringify(state, null, 2) + "\n");
  return true;
}

export function getGoalLetterSummary(dataDir, goalId, readState) {
  if (!goalFolderExists(dataDir, goalId)) return null;
  const { briefs, liveCount } = listGoalBriefs(dataDir, goalId, {
    includeArchived: false,
    includeContent: false,
    limit: BRIEF_MAX_LIVE,
    readState,
  });
  if (!briefs.length) return null;
  const latest = briefs[0];
  const unreadBriefCount = briefs.filter((b) => !b.read).length;
  return {
    latestBriefDate: latest.date,
    latestBriefTitle: latest.title,
    latestBriefPreview: latest.preview,
    latestBriefNextStep: latest.nextStep,
    latestBriefRead: latest.read,
    unreadBriefCount,
    briefCount: liveCount,
  };
}

// ── Full Goal Workspace Read & Delete ──

export function readGoalWorkspace(
  dataDir,
  goalId,
  {
    progressLimit = 30,
    briefLimit = BRIEF_MAX_LIVE,
    includeBriefContent = true,
    includeArchivedBriefs = false,
    notesLimit = 30,
    includeNoteContent = false,
    filesLimit = 30,
    readState,
  } = {},
) {
  assertSafeGoalId(goalId);
  const exists = goalFolderExists(dataDir, goalId);
  if (!exists) {
    return {
      exists: false,
      goalId,
      goalMd: "",
      study: null,
      progress: { total: 0, entries: [] },
      briefs: [],
      archivedBriefCount: 0,
      unreadBriefCount: 0,
      notes: { totalBytes: 0, files: [] },
      files: { totalBytes: 0, files: [] },
    };
  }
  const state = readState ?? readLetterReadState(dataDir);
  const goalMd = readGoalMd(dataDir, goalId);
  const study = readGoalStudy(dataDir, goalId);
  const progress = readGoalProgress(dataDir, goalId, { limit: progressLimit });
  const { briefs, archivedCount } = listGoalBriefs(dataDir, goalId, {
    includeArchived: includeArchivedBriefs,
    includeContent: includeBriefContent,
    limit: briefLimit,
    readState: state,
  });
  const unreadBriefCount = briefs.filter((b) => !b.archived && !b.read).length;
  const notes = listGoalNotes(dataDir, goalId, { limit: notesLimit, includeContent: includeNoteContent });
  const files = listGoalFiles(dataDir, goalId, { limit: filesLimit });
  return {
    exists: true,
    goalId,
    goalMd,
    study,
    progress,
    briefs,
    archivedBriefCount: archivedCount,
    unreadBriefCount,
    notes,
    files,
  };
}

export function deleteGoalWorkspace(dataDir, goalId) {
  assertSafeGoalId(goalId);
  let removedFolder = false;
  const dir = goalDirPath(dataDir, goalId);
  if (existsSync(dir)) {
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) throw new Error("Refusing to remove symlinked goal directory.");
    rmSync(dir, { recursive: true, force: true });
    removedFolder = true;
  }
  const removedReadState = deleteGoalLetterReadState(dataDir, goalId);
  return { removedFolder, removedReadState };
}

// ── S20: Inferred Goal Leads (memory/<botId>/goal-leads.jsonl) ──

export function goalLeadsPath(dataDir, botId) {
  assertSafeBotId(botId);
  return assertNoSymlinksInData(dataDir, join(dataDir, "memory", botId, "goal-leads.jsonl"));
}

function isLeadResolved(entry) {
  return entry?.leadState === "converted" || entry?.leadState === "dismissed" || Boolean(entry?.tombstone);
}

function isLeadExpired(entry, now = Date.now()) {
  if (!isLeadResolved(entry)) return false;
  // Spec §4.5: erased tombstones keep their textHash permanently so erased leads are never re-added.
  if (entry?.tombstone?.reason === "erased") return false;
  const resolvedAt = Number(entry.resolvedAt) || Number(entry.tombstone?.at) || Number(entry.updatedAt) || 0;
  return resolvedAt > 0 && now - resolvedAt > LEADS_RESOLVED_RETENTION_MS;
}

export function readGoalLeads(dataDir, botId, { includeResolved = false, now = Date.now() } = {}) {
  const file = goalLeadsPath(dataDir, botId);
  const all = parseJsonlFile(file).filter((e) => e.kind === "goal-lead" && !isLeadExpired(e, now));
  if (includeResolved) return all;
  return all.filter((e) => !isLeadResolved(e));
}

export function writeGoalLeads(dataDir, botId, entries, now = Date.now()) {
  assertSafeBotId(botId);
  const kept = entries.filter((e) => e && typeof e === "object" && !isLeadExpired(e, now));
  const liveCount = kept.filter((e) => !isLeadResolved(e)).length;
  if (liveCount > LEADS_MAX_ENTRIES) {
    throw new Error(`Goal leads exceed ${LEADS_MAX_ENTRIES} live entries (${liveCount}).`);
  }
  const content = kept.map((e) => JSON.stringify(e)).join("\n") + (kept.length ? "\n" : "");
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > LEADS_MAX_BYTES) {
    throw new Error(`Goal leads exceed ${LEADS_MAX_BYTES} bytes (${bytes} bytes).`);
  }
  writeAtomic(dataDir, goalLeadsPath(dataDir, botId), content);
  return { count: kept.length, liveCount, bytes };
}

export function buildGoalLeadEntry(botId, rawLead, { now = Date.now(), by = "upkeep:goal-study", secrets = [] } = {}) {
  assertSafeBotId(botId);
  const title = scrubText(String(rawLead?.title ?? rawLead?.text ?? ""), { multiline: false, secrets }).slice(0, 140).trim();
  const rationale = scrubText(String(rawLead?.rationale ?? ""), { multiline: false, secrets }).slice(0, 320).trim();
  const whatWouldConfirm = scrubText(String(rawLead?.whatWouldConfirm ?? rawLead?.confirmWhen ?? ""), { multiline: false, secrets }).slice(0, 260).trim();
  const whatWouldReject = scrubText(String(rawLead?.whatWouldReject ?? rawLead?.rejectWhen ?? ""), { multiline: false, secrets }).slice(0, 260).trim();
  const gentleNextMoment = scrubText(String(rawLead?.gentleNextMoment ?? ""), { multiline: false, secrets }).slice(0, 240).trim();
  const category = typeof rawLead?.category === "string" ? scrubText(rawLead.category, { multiline: false, secrets }).slice(0, 40) : undefined;
  const text = scrubText(String(rawLead?.text ?? `${title}${rationale ? `: ${rationale}` : ""}`), { multiline: false, secrets })
    .slice(0, ENTRY_MAX)
    .trim();
  if (!title || !text) throw new Error("Goal lead title and text are required.");

  const detected = detectSensitiveKind([title, rationale, text, whatWouldConfirm, gentleNextMoment].join(" "), {
    sensitivity: rawLead?.sensitivity,
  });
  const confidence = typeof rawLead?.confidence === "number" && Number.isFinite(rawLead.confidence) ? rawLead.confidence : 0.72;
  const evidence = Array.isArray(rawLead?.evidence)
    ? rawLead.evidence.filter((e) => e && typeof e === "object").slice(0, 8)
    : [];

  const entry = {
    v: 1,
    id: typeof rawLead?.id === "string" && rawLead.id.startsWith("gol_") ? rawLead.id : generateGolId(now),
    kind: "goal-lead",
    text,
    title,
    ...(category ? { category } : {}),
    rationale,
    evidence,
    whatWouldConfirm,
    whatWouldReject,
    gentleNextMoment,
    leadState: rawLead?.leadState && ["pending", "offered", "converted", "dismissed"].includes(rawLead.leadState)
      ? rawLead.leadState
      : "pending",
    confidence,
    sensitivity: detected.sensitive ? "sensitive" : "normal",
    source: rawLead?.source,
    by,
    bots: [botId],
    createdAt: Number(rawLead?.createdAt) || now,
    observedAt: Number(rawLead?.observedAt) || now,
    updatedAt: Number(rawLead?.updatedAt) || now,
  };
  if (rawLead?.offeredAt) entry.offeredAt = Number(rawLead.offeredAt);
  if (rawLead?.resolvedAt) entry.resolvedAt = Number(rawLead.resolvedAt);
  if (rawLead?.convertedGoalId) entry.convertedGoalId = String(rawLead.convertedGoalId);
  return entry;
}

export function upsertGoalLead(dataDir, botId, rawLead, { ws, now = Date.now(), by = "upkeep:goal-study", secrets = [] } = {}) {
  const entry = buildGoalLeadEntry(botId, rawLead, { now, by, secrets });
  const guard = continuityGuard(entry, { ws, allowToolSource: false, forbidSensitive: false });
  if (!guard.ok) {
    return { ok: false, reason: guard.reason, detail: guard.detail };
  }
  entry.text = guard.text;

  const existing = parseJsonlFile(goalLeadsPath(dataDir, botId)).filter((e) => !isLeadExpired(e, now));
  const normTitle = fold(entry.title);
  const dup = existing.find((e) => e.kind === "goal-lead" && fold(e.title ?? e.text) === normTitle);
  if (dup) {
    // Respect prior dismiss/convert/offer: never recreate a dismissed or already offered lead.
    return { ok: true, entry: dup, deduplicated: true };
  }
  const next = [...existing, entry];
  writeGoalLeads(dataDir, botId, next, now);
  return { ok: true, entry, deduplicated: false };
}

function contentTokens(text) {
  const clean = fold(String(text ?? "")).replace(/[^a-z0-9\s-]/g, " ");
  const tokens = new Set();
  for (const raw of clean.split(/\s+/)) {
    const t = raw.replace(/^-+|-+$/g, "");
    if (t.length < 3 || STOPWORDS.has(t)) continue;
    tokens.add(t);
    // Basic singularization so plural/singular pairs align ("marathons" / "marathon", "repairs" / "repair").
    if (t.length > 4 && t.endsWith("s") && !t.endsWith("ss")) tokens.add(t.slice(0, -1));
  }
  return tokens;
}

function extractExplicitPhrases(specText) {
  const phrases = [];
  const raw = String(specText ?? "");
  const quoted = /["'“”]([^"'“”]{3,60})["'“”]/g;
  let m;
  while ((m = quoted.exec(raw)) !== null) {
    const p = fold(m[1]).trim();
    if (p.length >= 3) phrases.push(p);
  }
  return phrases;
}

/**
 * Context gate for S20 inferred goal leads:
 * A lead matches ONLY when:
 * 1. `leadState === "pending"` (never already offered, converted, or dismissed)
 * 2. `contextText` is non-empty and does NOT match rejecting cues in `whatWouldReject`
 * 3. `contextText` explicitly matches a quoted phrase from `whatWouldConfirm`, OR shares strong token overlap
 *    with `whatWouldConfirm` (or `title` when `whatWouldConfirm` is short): at least 2 distinct content tokens,
 *    or 100% of a 1-token confirming topic plus at least 1 title token.
 */
export function doesContextConfirmLead(lead, contextText) {
  if (!lead || lead.leadState !== "pending" || lead.tombstone) return false;
  const ctxNorm = fold(String(contextText ?? ""));
  if (!ctxNorm || ctxNorm.length < 3) return false;
  const ctxTokens = contentTokens(ctxNorm);
  if (ctxTokens.size === 0) return false;

  // Reject check: if an explicit quoted rejection phrase or >=2 reject tokens match, stay silent.
  if (lead.whatWouldReject) {
    const rejectPhrases = extractExplicitPhrases(lead.whatWouldReject);
    if (rejectPhrases.some((p) => ctxNorm.includes(p))) return false;
    const rejectTokens = contentTokens(lead.whatWouldReject);
    let rejectHits = 0;
    for (const tok of rejectTokens) {
      if (ctxTokens.has(tok)) rejectHits++;
    }
    if (rejectTokens.size > 0 && rejectHits >= Math.min(2, rejectTokens.size) && /\b(no|not|never|don't|dont|stop|drop|dropped|skip|cancel|cancelled|canceled|already\s+done|finished|unrelated)\b/i.test(ctxNorm)) {
      return false;
    }
  }

  const confirmText = String(lead.whatWouldConfirm ?? "").trim();
  const confirmPhrases = extractExplicitPhrases(confirmText);
  if (confirmPhrases.some((p) => ctxNorm.includes(p))) return true;

  const confirmTokens = contentTokens(confirmText);
  const titleTokens = contentTokens(lead.title ?? "");

  if (confirmTokens.size >= 2) {
    let hits = 0;
    for (const tok of confirmTokens) {
      if (ctxTokens.has(tok)) hits++;
    }
    if (hits >= 2) return true;
    // Allow 1 confirm token + 1 distinct title token.
    if (hits === 1 && titleTokens.size > 0) {
      for (const tok of titleTokens) {
        if (!confirmTokens.has(tok) && ctxTokens.has(tok)) return true;
      }
    }
    return false;
  }

  if (confirmTokens.size === 1) {
    const [only] = [...confirmTokens];
    if (!ctxTokens.has(only)) return false;
    if (titleTokens.size === 0) return true;
    for (const tok of titleTokens) {
      if (ctxTokens.has(tok)) return true;
    }
    return false;
  }

  // No explicit whatWouldConfirm tokens: require at least 2 distinct title tokens to avoid false positives.
  if (titleTokens.size < 2) return false;
  let titleHits = 0;
  for (const tok of titleTokens) {
    if (ctxTokens.has(tok)) titleHits++;
  }
  return titleHits >= 2;
}

export function findMatchingGoalLeads(dataDir, botId, contextText, { now = Date.now(), max = 2, markOffered = false } = {}) {
  if (!contextText || typeof contextText !== "string" || !contextText.trim()) return [];
  const all = parseJsonlFile(goalLeadsPath(dataDir, botId)).filter((e) => e.kind === "goal-lead" && !isLeadExpired(e, now));
  const matches = [];
  for (const lead of all) {
    if (doesContextConfirmLead(lead, contextText)) {
      matches.push(lead);
      if (matches.length >= max) break;
    }
  }
  if (markOffered && matches.length) {
    const ids = new Set(matches.map((m) => m.id));
    const updated = all.map((e) => (ids.has(e.id) ? { ...e, leadState: "offered", offeredAt: now, updatedAt: now } : e));
    writeGoalLeads(dataDir, botId, updated, now);
    return matches.map((m) => ({ ...m, leadState: "offered", offeredAt: now, updatedAt: now }));
  }
  return matches;
}

export function markGoalLeadOffered(dataDir, botId, leadId, now = Date.now()) {
  const all = parseJsonlFile(goalLeadsPath(dataDir, botId)).filter((e) => !isLeadExpired(e, now));
  let found = null;
  const updated = all.map((e) => {
    if (e.id !== leadId || e.tombstone?.reason === "erased") return e;
    found = { ...e, leadState: "offered", offeredAt: e.offeredAt ?? now, updatedAt: now };
    return found;
  });
  if (!found) return null;
  writeGoalLeads(dataDir, botId, updated, now);
  return found;
}

export function resolveGoalLead(dataDir, botId, leadId, outcome, { goalId, now = Date.now(), by = "owner" } = {}) {
  if (outcome !== "converted" && outcome !== "dismissed") {
    throw new Error("Lead outcome must be 'converted' or 'dismissed'.");
  }
  const all = parseJsonlFile(goalLeadsPath(dataDir, botId)).filter((e) => !isLeadExpired(e, now));
  let found = null;
  const updated = all.map((e) => {
    if (e.id !== leadId || e.tombstone?.reason === "erased") return e;
    found = {
      ...e,
      leadState: outcome,
      resolvedAt: now,
      updatedAt: now,
      ...(goalId ? { convertedGoalId: goalId } : {}),
      tombstone: {
        at: now,
        by,
        reason: outcome === "dismissed" ? "forget" : "merged",
      },
    };
    return found;
  });
  if (!found) return null;
  writeGoalLeads(dataDir, botId, updated, now);
  return found;
}

export function pruneGoalLeads(dataDir, botId, now = Date.now()) {
  const file = goalLeadsPath(dataDir, botId);
  if (!existsSync(file)) return { pruned: 0, kept: 0 };
  const all = parseJsonlFile(file);
  const kept = all.filter((e) => !isLeadExpired(e, now));
  const pruned = all.length - kept.length;
  if (pruned > 0) writeGoalLeads(dataDir, botId, kept, now);
  return { pruned, kept: kept.length };
}

export function formatGoalLeadsPromptSection(leads) {
  if (!Array.isArray(leads) || !leads.length) return "";
  const lines = [
    "Owner-only inferred goal lead(s) matched confirming context in this message. Offer each gently at most once right now; if the owner declines or ignores it, do not bring it up again. Call `goal_lead_respond` if they accept or dismiss it.",
  ];
  for (const lead of leads) {
    const parts = [`- [${lead.id}] "${lead.title}"`];
    if (lead.category) parts.push(`(${lead.category})`);
    if (lead.rationale) parts.push(`Rationale: ${lead.rationale}`);
    if (lead.gentleNextMoment) parts.push(`Gentle cue: ${lead.gentleNextMoment}`);
    lines.push(parts.join(" "));
  }
  return lines.join("\n");
}

// ── A2UI v1.0 Goal Briefing Letter Surface Builder ──

/**
 * Builds A2UI v1.0 envelope messages rendering a Goal Briefing Letter card in chat using Botkins catalog primitives.
 * Uses direct createSurface envelopes rather than adding a built-in recipe file so built-in recipe counts stay intact.
 */
export function buildGoalLetterA2UIMessages({ goal, brief, bot, read = false }) {
  if (!goal?.id || !brief?.date) {
    throw new Error("Goal and brief are required to render a Goal Briefing Letter card.");
  }
  const surfaceId = `goal-letter-${goal.id}-${brief.date}`;
  const isRead = Boolean(read || brief.read);
  const metaParts = [bot?.name, brief.date].filter(Boolean);
  const bodyText = String(brief.content ?? brief.preview ?? "").trim();
  const nextStep = String(brief.nextStep ?? "").trim();

  const headerChildren = ["badge-kind"];
  const components = [
    {
      id: "root",
      component: "Card",
      child: "col",
    },
    {
      id: "col",
      component: "Column",
      children: [
        "header-row",
        "eyebrow",
        "title",
        "body",
        ...(nextStep ? ["div-step", "step-label", "step-text"] : []),
        "div-actions",
        "actions",
      ],
    },
    {
      id: "header-row",
      component: "Row",
      justify: "spaceBetween",
      align: "center",
      children: headerChildren,
    },
    {
      id: "badge-kind",
      component: "Badge",
      label: goal.category ? `Goal Letter · ${goal.category}` : "Goal Briefing Letter",
      tone: "accent",
    },
    {
      id: "status-read",
      component: "StatusBadge",
      label: { "@path": "/readLabel" },
      tone: isRead ? "neutral" : "positive",
      pulse: !isRead,
    },
    {
      id: "eyebrow",
      component: "Text",
      variant: "eyebrow",
      text: metaParts.join(" · "),
    },
    {
      id: "title",
      component: "Text",
      variant: "h3",
      text: goal.title || brief.title,
    },
    {
      id: "body",
      component: "Text",
      variant: "body",
      text: bodyText,
    },
  ];
  headerChildren.push("status-read");

  if (nextStep) {
    components.push(
      { id: "div-step", component: "Divider", axis: "horizontal" },
      { id: "step-label", component: "Text", variant: "caption", text: "One concrete next step" },
      { id: "step-text", component: "Text", variant: "h5", text: nextStep },
    );
  }

  components.push(
    { id: "div-actions", component: "Divider", axis: "horizontal" },
    {
      id: "actions",
      component: "Row",
      justify: "start",
      align: "center",
      children: ["btn-read", "btn-progress"],
    },
    {
      id: "btn-read",
      component: "Button",
      variant: isRead ? "borderless" : "primary",
      child: "btn-read-label",
      action: {
        event: {
          name: "goal_letter_mark_read",
          context: { goalId: goal.id, date: brief.date },
        },
      },
    },
    {
      id: "btn-read-label",
      component: "Text",
      variant: "body",
      text: { "@path": "/readButtonLabel" },
    },
    {
      id: "btn-progress",
      component: "Button",
      variant: "default",
      child: "btn-progress-label",
      action: {
        event: {
          name: "goal_letter_discuss",
          context: { goalId: goal.id, date: brief.date, title: goal.title, nextStep },
        },
      },
    },
    {
      id: "btn-progress-label",
      component: "Text",
      variant: "body",
      text: "Work on next step",
    },
  );

  return [
    {
      version: "1.0",
      createSurface: {
        surfaceId,
        catalogId: "https://botkins.app/a2ui/catalog/v1.json",
        components,
        dataModel: {
          goalId: goal.id,
          date: brief.date,
          read: isRead,
          readLabel: isRead ? "Read" : "New letter",
          readButtonLabel: isRead ? "Mark unread" : "Mark read",
        },
      },
    },
  ];
}

export function buildGoalLetterReadUpdateMessages({ goalId, date, read = true }) {
  const surfaceId = `goal-letter-${goalId}-${date}`;
  const isRead = Boolean(read);
  return [
    {
      version: "1.0",
      updateDataModel: {
        surfaceId,
        value: {
          goalId,
          date,
          read: isRead,
          readLabel: isRead ? "Read" : "New letter",
          readButtonLabel: isRead ? "Mark unread" : "Mark read",
        },
      },
    },
  ];
}
