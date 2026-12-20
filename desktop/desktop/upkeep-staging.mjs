// Upkeep staging, validator, rebase, atomic promote, crash recovery, ledger, and undo.
// Contract: docs/personal-continuity-spec.md (§3.2, §4, §6, §7.4, §7.5).
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeAtomic } from "./atomic-write.mjs";
import { validLesson } from './hill-lessons.mjs';
import { privateBoardItem } from './feed-upkeep.mjs';
import {
  BOT_ID_RE,
  continuityGuard,
  continuityTextHash,
  ENTRY_MAX,
  HIDDEN,
  normalizeContinuityText,
  OWNER_SCOPE,
  STORE_CAPS,
  validateEntrySchema,
} from "./continuity-guard.mjs";
import { BUDGET, unattendedWrite } from "./hill-climber.mjs";
import { activeLearnedSkills, isRetiredLearnedSkill, MAX_ACTIVE_LEARNED_SKILLS, validateSkillMeasure } from "./learned-skills.mjs";
import {
  validateAlignmentState,
  validateDreamMarkdown,
  validateRepairRecord,
  validateSynthesisMarkdown,
} from "./dreaming.mjs";
import { PROMPT_PROFILE_FILES } from "./bot-profile-files.mjs";
import { MEMORY_MAX } from "./memory.mjs";
import { readEraseKeyIfPresent } from "./memory-tier.mjs";
import { listGoalNotes, rotateGoalBriefs } from "./goal-workspaces.mjs";

const STAGING_TTL_MS = 24 * 60 * 60 * 1000;
const QUARANTINE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const UNDO_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const UNDO_MAX_PER_SCOPE = 50;
const BANK_FILES = ["world.jsonl", "experience.jsonl", "opinion.jsonl", "rule.jsonl", "reflection.jsonl"];
const WORKSPACE_OP_KINDS = new Set(["board-retire", "board-goal-progress", "skill-measure", "skill-retire-propose"]);
const PASS_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RETIRE_REASONS = new Set(["expired", "task_done", "task_cancelled", "event_passed"]);
const GOAL_STATUSES = new Set(["open", "active", "done", "cleared"]);
const RETIRE_INVERSE_STATUSES = new Set(["open", "retired", "done", "cleared"]);
const NULLABLE_WORKSPACE_FIELDS = new Set([
  "retiredAt",
  "retiredReason",
  "progress",
  "progressNote",
  "progressAt",
  "progressCount",
  "lastProgressAt",
  "lastStudiedAt",
  "measuredAt",
  "uses",
  "helpful",
  "unhelpful",
  "score",
  "measure",
  "retireProposed",
  "retireProposedAt",
  "retireProposedReason",
]);

function isPlainObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenKeys(obj) {
  if (!obj || typeof obj !== "object") return false;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
  }
  return false;
}

export function assertPassId(passId) {
  if (typeof passId !== "string" || !PASS_ID_RE.test(passId)) {
    throw new Error("Invalid upkeep passId.");
  }
  return passId;
}

export function assertSafeId(id, label = "id") {
  if (typeof id !== "string" || !SAFE_ID_RE.test(id) || id.includes("..")) {
    throw new Error(`Invalid upkeep ${label}.`);
  }
  return id;
}

export function assertValidScope(scope) {
  if (scope === OWNER_SCOPE) return scope;
  if (typeof scope === "string" && BOT_ID_RE.test(scope)) return scope;
  throw new Error("Invalid upkeep scope.");
}

/**
 * Ensures `targetPath` stays strictly inside `rootDir` with zero symlinked ancestors or leaf.
 * Resolves any OS-level symlink above `rootDir` (e.g. /tmp -> /private/tmp) while rejecting
 * symlinks at `rootDir` itself or any path component beneath `rootDir`.
 */
export function assertNoSymlinks(rootDir, targetPath) {
  const absRoot = resolve(rootDir);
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

function safeMkdir(ws, dirPath) {
  const safe = assertNoSymlinks(ws.dir, dirPath);
  mkdirSync(safe, { recursive: true });
  return assertNoSymlinks(ws.dir, safe);
}

function safeWriteAtomic(ws, filePath, data) {
  const safe = assertNoSymlinks(ws.dir, filePath);
  safeMkdir(ws, dirname(safe));
  writeAtomic(safe, data);
  return safe;
}

function safeRm(ws, targetPath, opts = { recursive: true, force: true }) {
  const safe = assertNoSymlinks(ws.dir, targetPath);
  if (safe === realpathSync(resolve(ws.dir))) {
    throw new Error("Refusing to delete data root.");
  }
  rmSync(safe, opts);
}

function safeRename(ws, fromPath, toPath) {
  const safeFrom = assertNoSymlinks(ws.dir, fromPath);
  const safeTo = assertNoSymlinks(ws.dir, toPath);
  safeMkdir(ws, dirname(safeTo));
  renameSync(safeFrom, safeTo);
}

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** Deterministic idempotency key: SHA-256(passId + scopes + botId + window) (§7.4). */
export function makeRunId(passId, scopes, botId, window) {
  const normScopes = [...new Set(Array.isArray(scopes) ? scopes : [])].sort().join(",");
  return sha256(`${String(passId ?? "")}|${normScopes}|${String(botId ?? "")}|${String(window ?? "")}`);
}

export function makePromoteId(now = Date.now()) {
  return `prm_${now.toString(36)}_${randomUUID().slice(0, 8)}`;
}

export function stagingRoot(ws) {
  return assertNoSymlinks(ws.dir, join(ws.dir, "upkeep", "staging"));
}

export function quarantineRoot(ws) {
  return assertNoSymlinks(ws.dir, join(ws.dir, "upkeep", "staging", "quarantine"));
}

export function ledgerFile(ws, scope, rotated = false) {
  const safeScope = assertValidScope(scope);
  return assertNoSymlinks(ws.dir, join(ws.dir, "memory", safeScope, rotated ? "upkeep.1.jsonl" : "upkeep.jsonl"));
}

export function undoDir(ws, scope, promoteId) {
  const safeScope = assertValidScope(scope);
  const safeId = assertSafeId(promoteId, "promoteId");
  return assertNoSymlinks(ws.dir, join(ws.dir, "memory", safeScope, ".undo", safeId));
}

/** Validates that a `<data>`-relative path is clean, stays inside `ws.dir`, and traverses zero symlinks. */
export function resolveDataPath(ws, relPath) {
  if (typeof relPath !== "string" || !relPath || relPath.includes("\0") || relPath.includes("\\")) {
    throw new Error("Invalid target path.");
  }
  if (relPath.startsWith("/") || relPath.startsWith("..")) {
    throw new Error("Target path must be relative to the data folder.");
  }
  const clean = normalize(relPath).replace(/\\/g, "/");
  if (clean.startsWith("..") || clean.startsWith("/") || clean.split("/").includes("..")) {
    throw new Error("Target path traversal refused.");
  }
  const root = resolve(ws.dir);
  const full = resolve(root, clean);
  const rel = relative(root, full);
  if (!rel || rel.startsWith("..") || rel.startsWith(sep)) {
    throw new Error("Target path escapes the data folder.");
  }
  const safeFull = assertNoSymlinks(ws.dir, full);
  return { clean, full: safeFull };
}

/**
 * Classifies a `<data>`-relative target path against §3.2 storage table and enforces scope boundaries.
 * Returns metadata including store id, caps, file type, and prompt visibility.
 */
export function classifyTarget(relPath, { scopes = [], botId } = {}) {
  if (typeof relPath !== "string" || !relPath || relPath.includes("..") || relPath.includes("\\") || relPath.includes("\0")) {
    return { ok: false, reason: "invalid-path" };
  }
  const clean = relPath.replace(/^\/+/, "");
  const scopeSet = new Set(scopes);
  const checkBot = (targetBotId) => {
    if (!BOT_ID_RE.test(targetBotId)) return { ok: false, reason: "invalid-bot-id" };
    if (!scopeSet.has("bot")) return { ok: false, reason: "scope-missing-bot" };
    if (botId && targetBotId !== botId) return { ok: false, reason: "wrong-bot-scope" };
    return null;
  };
  const checkOwner = () => {
    if (!scopeSet.has("owner")) return { ok: false, reason: "scope-missing-owner" };
    return null;
  };

  let m;
  // S1: memory/<botId>/MEMORY.md
  if ((m = /^memory\/([\w-]{1,80})\/MEMORY\.md$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S1", scope: "bot", botId: m[1], isMemory: true, isMarkdown: true,
      maxChars: MEMORY_MAX, maxLineChars: STORE_CAPS.memoryLineChars, maxBytes: MEMORY_MAX * 4,
      promptVisible: true, forbidSensitive: true, allowToolSource: false,
    };
  }
  // S2: memory/<botId>/daily/YYYY-MM-DD.jsonl
  if ((m = /^memory\/([\w-]{1,80})\/daily\/(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S2", scope: "bot", botId: m[1], isJsonl: true,
      maxBytes: STORE_CAPS.dailyBytes, maxEntries: STORE_CAPS.dailyEntries,
      promptVisible: false, forbidSensitive: false, allowToolSource: false,
    };
  }
  // S3: memory/@owner/bank/{world,experience,opinion,rule,reflection}.jsonl
  if ((m = /^memory\/@owner\/bank\/(world|experience|opinion|rule|reflection)\.jsonl$/.exec(clean))) {
    const err = checkOwner();
    if (err) return err;
    return {
      ok: true, storeId: "S3", scope: "owner", bankKind: m[1], isJsonl: true,
      maxBytes: STORE_CAPS.bankBytes,
      maxEntries: m[1] === "reflection" ? STORE_CAPS.bankReflectionEntries : STORE_CAPS.bankEntries,
      promptVisible: false, forbidSensitive: false, allowToolSource: false,
    };
  }
  // S4: memory/@owner/people/index.json and people/<slug>.jsonl
  if (clean === "memory/@owner/people/index.json") {
    const err = checkOwner();
    if (err) return err;
    return {
      ok: true, storeId: "S4-index", scope: "owner", isJson: true,
      maxBytes: STORE_CAPS.peopleIndexBytes, maxItems: STORE_CAPS.peopleCount,
      promptVisible: false, forbidSensitive: false, allowToolSource: false,
    };
  }
  if ((m = /^memory\/@owner\/people\/([a-z0-9][a-z0-9-]{0,79})\.jsonl$/.exec(clean))) {
    const err = checkOwner();
    if (err) return err;
    return {
      ok: true, storeId: "S4", scope: "owner", slug: m[1], isJsonl: true,
      maxBytes: STORE_CAPS.personBytes, maxEntries: STORE_CAPS.personEntries,
      promptVisible: false, forbidSensitive: false, allowToolSource: false,
    };
  }
  // S5: memory/@owner/groups/index.json and groups/<slug>.jsonl
  if (clean === "memory/@owner/groups/index.json") {
    const err = checkOwner();
    if (err) return err;
    return {
      ok: true, storeId: "S5-index", scope: "owner", isJson: true,
      maxBytes: STORE_CAPS.groupsIndexBytes, maxItems: STORE_CAPS.groupsCount,
      promptVisible: false, forbidSensitive: false, allowToolSource: false,
    };
  }
  if ((m = /^memory\/@owner\/groups\/([a-z0-9][a-z0-9-]{0,79})\.jsonl$/.exec(clean))) {
    const err = checkOwner();
    if (err) return err;
    return {
      ok: true, storeId: "S5", scope: "owner", slug: m[1], isJsonl: true,
      maxBytes: STORE_CAPS.groupBytes, maxEntries: STORE_CAPS.groupEntries,
      promptVisible: false, forbidSensitive: false, allowToolSource: false,
    };
  }
  // S4-derived-index: memory/<botId>/derived/people-index.md (per-bot nightly-promoted prompt INDEX)
  if ((m = /^memory\/([\w-]{1,80})\/derived\/people-index\.md$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S4-derived-index", scope: "bot", botId: m[1], isMarkdown: true,
      maxBytes: 2048, promptVisible: true, forbidSensitive: true, allowToolSource: false,
    };
  }
  // S6: memory/<botId>/derived/domains.md and derived/domains/<domain>.md
  if ((m = /^memory\/([\w-]{1,80})\/derived\/domains\.md$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S6-digest", scope: "bot", botId: m[1], isMarkdown: true,
      maxBytes: STORE_CAPS.domainDigestBytes, promptVisible: true, forbidSensitive: true, allowToolSource: false,
    };
  }
  if ((m = /^memory\/([\w-]{1,80})\/derived\/domains\/([a-z][a-z0-9-]{0,31})\.md$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    if (m[2] === "health" || m[2] === "finance") {
      return { ok: false, reason: "sensitive-domain-forbidden" };
    }
    return {
      ok: true, storeId: "S6", scope: "bot", botId: m[1], domain: m[2], isMarkdown: true,
      maxBytes: STORE_CAPS.domainViewBytes, promptVisible: true, forbidSensitive: true, allowToolSource: false,
    };
  }
  // S7: memory/<botId>/dreams/YYYY-MM-DD.md
  if ((m = /^memory\/([\w-]{1,80})\/dreams\/(\d{4}-\d{2}-\d{2})\.md$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S7", scope: "bot", botId: m[1], isMarkdown: true,
      maxBytes: STORE_CAPS.dreamBytes, promptVisible: false, forbidSensitive: false, allowToolSource: false,
    };
  }
  // S8: memory/<botId>/alignment/SYNTHESIS.md and state.json
  if ((m = /^memory\/([\w-]{1,80})\/alignment\/SYNTHESIS\.md$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S8", scope: "bot", botId: m[1], isMarkdown: true,
      maxBytes: STORE_CAPS.synthesisBytes, promptVisible: true, forbidSensitive: true, allowToolSource: false,
    };
  }
  if ((m = /^memory\/([\w-]{1,80})\/alignment\/state\.json$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S8-state", scope: "bot", botId: m[1], isJson: true,
      maxBytes: STORE_CAPS.alignmentStateBytes, promptVisible: false, forbidSensitive: false, allowToolSource: false,
    };
  }
  // One typed slot per reversible correction. Never a profile, shared bank,
  // instruction file, or a replacement for the existing alignment state.
  if ((m = /^memory\/([\w-]{1,80})\/alignment\/lessons\/([a-z]+)\.json$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    return { ok: true, storeId: 'S8-lesson', slot: m[2], botId: m[1], scope: 'bot', isJson: true,
      maxBytes: 1024, promptVisible: false, forbidSensitive: true, allowToolSource: false };
  }
  // S9: memory/<botId>/alignment/repairs.jsonl
  if ((m = /^memory\/([\w-]{1,80})\/alignment\/repairs\.jsonl$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S9", scope: "bot", botId: m[1], isJsonl: true,
      maxBytes: STORE_CAPS.repairsBytes, maxOpen: STORE_CAPS.repairsOpen,
      promptVisible: false, forbidSensitive: false, allowToolSource: false,
    };
  }
  // S10: memory/<botId>/derived/voice-context.md
  if ((m = /^memory\/([\w-]{1,80})\/derived\/voice-context\.md$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S10", scope: "bot", botId: m[1], isMarkdown: true,
      maxBytes: STORE_CAPS.voiceDigestBytes, promptVisible: true, forbidSensitive: true, allowToolSource: false,
    };
  }
  // S11: goals/<goalId>/...
  if ((m = /^goals\/([\w-]{1,80})\/(GOAL\.md|progress\.jsonl|study\.json|briefs\/\d{4}-\d{2}-\d{2}\.md)$/.exec(clean))) {
    const sub = m[2];
    if (sub === "GOAL.md") {
      const err = checkOwner();
      if (err) return err;
      return { ok: true, storeId: "S11-goal", scope: "goals", goalId: m[1], isMarkdown: true, maxBytes: STORE_CAPS.goalMdBytes, promptVisible: false, forbidSensitive: false, allowToolSource: false };
    }
    const ownerAllowed = scopeSet.has("owner");
    if (!ownerAllowed) {
      if (!scopeSet.has("bot") || !botId || !BOT_ID_RE.test(botId)) {
        return { ok: false, reason: "scope-missing-bot" };
      }
    }
    const needsGoalOwnershipCheck = !ownerAllowed;
    if (sub === "progress.jsonl") {
      return { ok: true, storeId: "S11-progress", scope: "goals", goalId: m[1], botId: needsGoalOwnershipCheck ? botId : null, needsGoalOwnershipCheck, isJsonl: true, maxBytes: STORE_CAPS.goalProgressBytes, maxEntries: STORE_CAPS.goalProgressEntries, promptVisible: false, forbidSensitive: false, allowToolSource: true };
    }
    if (sub === "study.json") {
      return { ok: true, storeId: "S11-study", scope: "goals", goalId: m[1], botId: needsGoalOwnershipCheck ? botId : null, needsGoalOwnershipCheck, isJson: true, maxBytes: STORE_CAPS.goalStudyBytes, promptVisible: false, forbidSensitive: false, allowToolSource: false };
    }
    return { ok: true, storeId: "S11-brief", scope: "goals", goalId: m[1], botId: needsGoalOwnershipCheck ? botId : null, needsGoalOwnershipCheck, isMarkdown: true, maxBytes: STORE_CAPS.goalBriefBytes, promptVisible: false, forbidSensitive: true, allowToolSource: false };
  }
  // S11-notes: goals/<goalId>/notes/<safe-file>
  if ((m = /^goals\/([\w-]{1,80})\/notes\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,120}(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}){0,3})$/.exec(clean))) {
    const ownerAllowed = scopeSet.has("owner");
    if (!ownerAllowed) {
      if (!scopeSet.has("bot") || !botId || !BOT_ID_RE.test(botId)) {
        return { ok: false, reason: "scope-missing-bot" };
      }
    }
    const needsGoalOwnershipCheck = !ownerAllowed;
    return {
      ok: true,
      storeId: "S11-notes",
      scope: "goals",
      goalId: m[1],
      botId: needsGoalOwnershipCheck ? botId : null,
      needsGoalOwnershipCheck,
      isMarkdown: true,
      maxBytes: STORE_CAPS.goalNotesBytes,
      promptVisible: false,
      forbidSensitive: false,
      allowToolSource: false,
    };
  }
  // S17: an unattended review cannot change the bot's identity or its selected voice.
  if ((m = /^files\/([\w-]{1,80})\/(AGENTS\.md|USER\.md|TOOLS\.md|PROACTIVE_PREFERENCES\.md|IDENTITY\.md|PERSONALITY\.md)$/.exec(clean))) {
    if (m[2] === "IDENTITY.md" || m[2] === "PERSONALITY.md") return { ok: false, reason: "identity-readonly" };
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S17", scope: "bot", botId: m[1], isProfile: true, profileFile: m[2], isMarkdown: true,
      promptVisible: true, forbidSensitive: true, allowToolSource: false,
    };
  }
  // S18: memory/<botId>/traces.jsonl
  if ((m = /^memory\/([\w-]{1,80})\/traces\.jsonl$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S18", scope: "bot", botId: m[1], isJsonl: true,
      maxBytes: STORE_CAPS.tracesBytes, promptVisible: false, forbidSensitive: false, allowToolSource: true,
    };
  }
  // S19: memory/@owner/feed-taste.md or memory/<botId>/feed-taste.md
  if (clean === "memory/@owner/feed-taste.md") {
    const err = checkOwner();
    if (err) return err;
    return {
      ok: true, storeId: "S19", scope: "owner", isMarkdown: true,
      maxBytes: STORE_CAPS.feedTasteBytes, promptVisible: true, forbidSensitive: true, allowToolSource: false,
    };
  }
  if ((m = /^memory\/([\w-]{1,80})\/feed-taste\.md$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S19", scope: "bot", botId: m[1], isMarkdown: true,
      maxBytes: STORE_CAPS.feedTasteBytes, promptVisible: true, forbidSensitive: true, allowToolSource: false,
    };
  }
  // S20: memory/<botId>/goal-leads.jsonl
  if ((m = /^memory\/([\w-]{1,80})\/goal-leads\.jsonl$/.exec(clean))) {
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S20", scope: "bot", botId: m[1], isJsonl: true,
      maxBytes: STORE_CAPS.goalLeadsBytes, maxEntries: STORE_CAPS.goalLeadsEntries,
      promptVisible: false, forbidSensitive: false, allowToolSource: false,
    };
  }
  return { ok: false, reason: "disallowed-target-path" };
}

function readBytesOrNull(filePath, ws = null) {
  try {
    const safePath = ws ? assertNoSymlinks(ws.dir, filePath) : filePath;
    if (!existsSync(safePath)) return null;
    if (!lstatSync(safePath).isFile()) return null;
    return readFileSync(safePath);
  } catch {
    return null;
  }
}

function parseJsonlRecords(text) {
  const records = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, reason: `invalid-jsonl-line:${i + 1}` };
    }
    records.push(parsed);
  }
  return { ok: true, records };
}

function serializeJsonl(records) {
  return records.length ? records.map((r) => JSON.stringify(r)).join("\n") + "\n" : "";
}

function dirByteSize(dir) {
  let total = 0;
  if (!existsSync(dir)) return 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      throw new Error("Symbolic link refused inside staging folder.");
    }
    const p = join(dir, entry.name);
    if (entry.isDirectory()) total += dirByteSize(p);
    else if (entry.isFile()) total += lstatSync(p).size;
  }
  return total;
}

/** Validates structured JSONL `ops` strictly; rejects missing, empty, or malformed deltas. */
function validateJsonlOpsStructure(op, ops) {
  if (!isPlainObject(ops) || hasForbiddenKeys(ops)) {
    return { ok: false, reason: "invalid-jsonl-ops" };
  }
  for (const key of Object.keys(ops)) {
    if (key !== "append" && key !== "patch") {
      return { ok: false, reason: "invalid-jsonl-ops-key" };
    }
  }
  if (ops.append !== undefined && !Array.isArray(ops.append)) {
    return { ok: false, reason: "invalid-jsonl-ops-append" };
  }
  if (ops.patch !== undefined && !Array.isArray(ops.patch)) {
    return { ok: false, reason: "invalid-jsonl-ops-patch" };
  }
  const appendList = ops.append ?? [];
  const patchList = ops.patch ?? [];
  if (op === "jsonl-append") {
    if (patchList.length > 0 || appendList.length === 0) {
      return { ok: false, reason: "invalid-jsonl-append-ops" };
    }
  } else if (op === "jsonl-patch") {
    if (patchList.length === 0 && appendList.length === 0) {
      return { ok: false, reason: "empty-jsonl-patch-ops" };
    }
  }
  for (const item of appendList) {
    if (!isPlainObject(item) || hasForbiddenKeys(item)) {
      return { ok: false, reason: "malformed-jsonl-append-item" };
    }
  }
  for (const patch of patchList) {
    if (!isPlainObject(patch) || hasForbiddenKeys(patch)) {
      return { ok: false, reason: "malformed-jsonl-patch-item" };
    }
    if (typeof patch.id !== "string" || !patch.id.trim()) {
      return { ok: false, reason: "malformed-jsonl-patch-id" };
    }
    if (!isPlainObject(patch.set) || hasForbiddenKeys(patch.set)) {
      return { ok: false, reason: "malformed-jsonl-patch-set" };
    }
    const keys = Object.keys(patch.set);
    if (keys.includes("tombstone")) {
      return { ok: false, reason: "patch-cannot-modify-tombstone" };
    }
    const writable = keys.filter((k) => k !== "id" && k !== "v" && k !== "createdAt");
    if (writable.length === 0) {
      return { ok: false, reason: "empty-jsonl-patch-set" };
    }
  }
  return { ok: true };
}

function eraseKeysFor(ws, hostKey = "") {
  const keys = [hostKey ?? ""];
  const fileKey = ws?.dir ? readEraseKeyIfPresent(ws.dir) : "";
  if (fileKey && !keys.includes(fileKey)) keys.push(fileKey);
  return keys;
}

function addTextErasedHashes(erasedHashes, text, hostKeys) {
  if (typeof text !== "string" || !text) return;
  for (const key of hostKeys) erasedHashes.add(continuityTextHash(text, key));
}

function textMatchesErased(text, erasedHashes, hostKeys) {
  if (!erasedHashes || erasedHashes.size === 0 || typeof text !== "string" || !text) return false;
  for (const key of hostKeys) {
    if (erasedHashes.has(continuityTextHash(text, key))) return true;
  }
  return false;
}

/** Applies structured jsonl `ops` ({ append, patch }) onto live JSONL records, returning replayed records + undo metadata. */
function applyJsonlOps(liveRecords, ops, { hostKey = "", hostKeys = null, erasedHashes: extraErased = null, rebase = false } = {}) {
  const keys = hostKeys ?? [hostKey ?? ""];
  const next = liveRecords.map((r) => structuredClone(r));
  const byId = new Map();
  const legacyKeys = new Set();
  const erasedHashes = new Set(extraErased ?? []);

  for (let i = 0; i < next.length; i++) {
    const r = next[i];
    if (r?.id) byId.set(r.id, i);
    if (r?.legacyKey) legacyKeys.add(r.legacyKey);
    if (r?.tombstone?.reason === "erased") {
      if (r.textHash) erasedHashes.add(r.textHash);
      addTextErasedHashes(erasedHashes, r.text, keys);
    }
  }

  const addedIds = [];
  const patchedUndo = [];
  const touchedIndices = new Set();

  for (const patch of ops?.patch ?? []) {
    if (!isPlainObject(patch) || typeof patch.id !== "string" || !patch.id.trim() || !isPlainObject(patch.set)) {
      return { ok: false, reason: "malformed-jsonl-patch-item" };
    }
    const idx = byId.get(patch.id);
    if (idx === undefined) {
      if (rebase) continue;
      return { ok: false, reason: "patch-target-missing" };
    }
    const existing = next[idx];
    if (existing?.tombstone) {
      if (rebase) continue;
      return { ok: false, reason: "patch-target-tombstoned" };
    }
    if (existing?.supersededBy && rebase) {
      continue;
    }
    const prevFields = {};
    const appliedFields = {};
    for (const [k, v] of Object.entries(patch.set)) {
      if (k === "id" || k === "v" || k === "createdAt" || k === "tombstone" || FORBIDDEN_KEYS.has(k)) continue;
      if (Object.prototype.hasOwnProperty.call(existing, k) && existing[k] !== undefined) {
        prevFields[k] = structuredClone(existing[k]);
      }
      if (v === undefined) delete existing[k];
      else existing[k] = structuredClone(v);
      appliedFields[k] = structuredClone(v);
    }
    if (Object.keys(appliedFields).length === 0) {
      return { ok: false, reason: "empty-jsonl-patch-set" };
    }
    patchedUndo.push({ id: patch.id, prevFields, appliedFields });
    touchedIndices.add(idx);
  }

  for (const rawEntry of ops?.append ?? []) {
    if (!isPlainObject(rawEntry) || hasForbiddenKeys(rawEntry)) {
      return { ok: false, reason: "malformed-jsonl-append-item" };
    }
    const entry = structuredClone(rawEntry);
    if (entry.id && byId.has(entry.id)) {
      if (rebase) continue;
      return { ok: false, reason: "duplicate-entry-id" };
    }
    if (entry.legacyKey && legacyKeys.has(entry.legacyKey)) {
      if (rebase) continue;
      return { ok: false, reason: "duplicate-legacy-key" };
    }
    const declaredHash = typeof entry.textHash === "string" && entry.textHash ? entry.textHash : null;
    if ((declaredHash && erasedHashes.has(declaredHash)) || textMatchesErased(entry.text, erasedHashes, keys)) {
      if (rebase) continue;
      return { ok: false, reason: "erased-text-blocked" };
    }
    const idx = next.length;
    next.push(entry);
    if (entry.id) {
      byId.set(entry.id, idx);
      addedIds.push(entry.id);
    }
    if (entry.legacyKey) legacyKeys.add(entry.legacyKey);
    touchedIndices.add(idx);
  }

  return { ok: true, records: next, addedIds, patchedUndo, touchedIndices };
}

/** Iterates all continuity JSONL stores on the host safely (skipping symlinks). */
function forEachContinuityJsonlFile(ws, visitor) {
  const visitFile = (filePath) => {
    let safe;
    try {
      safe = assertNoSymlinks(ws.dir, filePath);
    } catch {
      return;
    }
    const buf = readBytesOrNull(safe);
    if (buf) visitor(safe, buf);
  };
  const visitDir = (dirPath) => {
    let safeDir;
    try {
      safeDir = assertNoSymlinks(ws.dir, dirPath);
    } catch {
      return;
    }
    if (!existsSync(safeDir)) return;
    for (const entry of readdirSync(safeDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && entry.name.endsWith(".jsonl")) visitFile(join(safeDir, entry.name));
    }
  };

  visitDir(join(ws.dir, "memory", OWNER_SCOPE, "bank"));
  visitDir(join(ws.dir, "memory", OWNER_SCOPE, "people"));
  visitDir(join(ws.dir, "memory", OWNER_SCOPE, "groups"));
  visitFile(join(ws.dir, "memory", OWNER_SCOPE, "goal-leads.jsonl"));

  const memRoot = join(ws.dir, "memory");
  try {
    const safeMemRoot = assertNoSymlinks(ws.dir, memRoot);
    if (existsSync(safeMemRoot)) {
      for (const entry of readdirSync(safeMemRoot, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (entry.name === OWNER_SCOPE || !BOT_ID_RE.test(entry.name)) continue;
        const botDir = join(safeMemRoot, entry.name);
        visitDir(join(botDir, "daily"));
        visitFile(join(botDir, "alignment", "repairs.jsonl"));
        visitFile(join(botDir, "traces.jsonl"));
        visitFile(join(botDir, "goal-leads.jsonl"));
      }
    }
  } catch { /* ignore */ }

  const goalsDir = join(ws.dir, "goals");
  try {
    const safeGoalsDir = assertNoSymlinks(ws.dir, goalsDir);
    if (existsSync(safeGoalsDir)) {
      for (const g of readdirSync(safeGoalsDir, { withFileTypes: true })) {
        if (g.isSymbolicLink() || !g.isDirectory()) continue;
        visitFile(join(safeGoalsDir, g.name, "progress.jsonl"));
      }
    }
  } catch { /* ignore */ }
}

/** Collects all erased text hashes across every continuity JSONL store on the host (§4.5). */
export function collectAllErasedHashes(ws, hostKey = "") {
  const keys = eraseKeysFor(ws, hostKey);
  const erasedHashes = new Set();
  forEachContinuityJsonlFile(ws, (_filePath, buf) => {
    for (const line of buf.toString("utf8").split("\n")) {
      const raw = line.trim();
      if (!raw) continue;
      try {
        const rec = JSON.parse(raw);
        if (rec?.tombstone?.reason !== "erased") continue;
        if (typeof rec.textHash === "string" && rec.textHash) erasedHashes.add(rec.textHash);
        addTextErasedHashes(erasedHashes, rec.text, keys);
      } catch { /* ignore malformed historical lines outside target */ }
    }
  });
  const memRoot = join(ws.dir, "memory");
  try {
    const safeMemRoot = assertNoSymlinks(ws.dir, memRoot);
    if (existsSync(safeMemRoot)) {
      for (const entry of readdirSync(safeMemRoot, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (entry.name === OWNER_SCOPE || !BOT_ID_RE.test(entry.name)) continue;
        const buf = readBytesOrNull(join(safeMemRoot, entry.name, "alignment", "state.json"), ws);
        if (!buf) continue;
        try {
          const parsed = JSON.parse(buf.toString("utf8"));
          for (const rec of parsed?.items ?? []) {
            if (rec?.tombstone?.reason !== "erased") continue;
            if (typeof rec.textHash === "string" && rec.textHash) erasedHashes.add(rec.textHash);
            addTextErasedHashes(erasedHashes, rec.text, keys);
          }
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  return erasedHashes;
}

/** Reads all existing live JSONL entry ids across memory stores so `derived` sources can be verified. */
function collectLiveEntryIds(ws, botId) {
  const ids = new Set();
  const scanFile = (filePath) => {
    const buf = readBytesOrNull(filePath, ws);
    if (!buf) return;
    for (const line of buf.toString("utf8").split("\n")) {
      const raw = line.trim();
      if (!raw) continue;
      try {
        const rec = JSON.parse(raw);
        if (rec?.id && !rec.tombstone) ids.add(rec.id);
      } catch { /* ignore malformed historical lines outside target */ }
    }
  };
  const scanDir = (dirPath) => {
    let safeDir;
    try {
      safeDir = assertNoSymlinks(ws.dir, dirPath);
    } catch {
      return;
    }
    if (!existsSync(safeDir)) return;
    for (const entry of readdirSync(safeDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && entry.name.endsWith(".jsonl")) scanFile(join(safeDir, entry.name));
    }
  };
  scanDir(join(ws.dir, "memory", OWNER_SCOPE, "bank"));
  scanDir(join(ws.dir, "memory", OWNER_SCOPE, "people"));
  scanDir(join(ws.dir, "memory", OWNER_SCOPE, "groups"));
  scanFile(join(ws.dir, "memory", OWNER_SCOPE, "goal-leads.jsonl"));
  if (botId && BOT_ID_RE.test(botId)) {
    scanDir(join(ws.dir, "memory", botId, "daily"));
    scanFile(join(ws.dir, "memory", botId, "alignment", "repairs.jsonl"));
    scanFile(join(ws.dir, "memory", botId, "traces.jsonl"));
    scanFile(join(ws.dir, "memory", botId, "goal-leads.jsonl"));
    const stateBuf = readBytesOrNull(join(ws.dir, "memory", botId, "alignment", "state.json"), ws);
    if (stateBuf) {
      try {
        const parsed = JSON.parse(stateBuf.toString("utf8"));
        for (const rec of parsed?.items ?? []) {
          if (rec?.id && !rec.tombstone) ids.add(rec.id);
        }
      } catch { /* ignore */ }
    }
  } else {
    // Owner-scoped passes (e.g. hourly `people` upkeep) derive facts from any local bot's S2 daily logs.
    const memRoot = join(ws.dir, "memory");
    try {
      const safeMemRoot = assertNoSymlinks(ws.dir, memRoot);
      if (existsSync(safeMemRoot)) {
        for (const ent of readdirSync(safeMemRoot, { withFileTypes: true })) {
          if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
          if (ent.name === OWNER_SCOPE || !BOT_ID_RE.test(ent.name)) continue;
          scanDir(join(safeMemRoot, ent.name, "daily"));
        }
      }
    } catch { /* ignore */ }
  }
  const goalsDir = join(ws.dir, "goals");
  try {
    const safeGoalsDir = assertNoSymlinks(ws.dir, goalsDir);
    if (existsSync(safeGoalsDir)) {
      for (const g of readdirSync(safeGoalsDir, { withFileTypes: true })) {
        if (g.isSymbolicLink() || !g.isDirectory()) continue;
        scanFile(join(safeGoalsDir, g.name, "progress.jsonl"));
      }
    }
  } catch { /* ignore */ }
  return ids;
}

/** Reads S3 owner bank entries for `bank-curate` MEMORY.md demotion checks (§7.4 rule 4). */
function readOwnerBankEntries(ws) {
  const entries = [];
  const dir = join(ws.dir, "memory", OWNER_SCOPE, "bank");
  let safeDir;
  try {
    safeDir = assertNoSymlinks(ws.dir, dir);
  } catch {
    return entries;
  }
  if (!existsSync(safeDir)) return entries;
  for (const file of BANK_FILES) {
    const buf = readBytesOrNull(join(safeDir, file), ws);
    if (!buf) continue;
    for (const line of buf.toString("utf8").split("\n")) {
      const raw = line.trim();
      if (!raw) continue;
      try {
        entries.push(JSON.parse(raw));
      } catch { /* ignore */ }
    }
  }
  return entries;
}

/**
 * Checks whether `bank-curate` may demote a removed `MEMORY.md` line (§7.4 rule 4):
 * Only when a matching live S3 entry exists in `memory/@owner/bank/` AND
 * (`before.length > 0.8 * MEMORY_MAX` OR the matching S3 entry was superseded).
 */
function canBankCurateDemote(line, liveMemoryLength, bankEntries, hostKey = "", hostKeys = null) {
  const norm = normalizeContinuityText(line);
  if (!norm) return true;
  const stripped = line.replace(/^[-*]\s+/, "").trim();
  const normStripped = stripped ? normalizeContinuityText(stripped) : norm;
  const keys = hostKeys ?? [hostKey ?? ""];
  const hashes = new Set();
  for (const k of keys) {
    hashes.add(continuityTextHash(line, k));
    if (stripped) hashes.add(continuityTextHash(stripped, k));
  }
  const matching = bankEntries.filter((e) => {
    if (!e || e.tombstone) return false;
    if (typeof e.text === "string") {
      const eNorm = normalizeContinuityText(e.text);
      if (eNorm === norm || eNorm === normStripped) return true;
    }
    if (e.textHash && hashes.has(e.textHash)) return true;
    return false;
  });
  if (matching.length === 0) return false;
  const overThreshold = liveMemoryLength > MEMORY_MAX * 0.8;
  return matching.some((e) => Boolean(e.supersededBy) || overThreshold);
}

// ── Workspace ops helpers (§7.4 / §7.5) ──

export function isOwnerBoardSpace(ws, spaceId) {
  if (ws.learningPolicy?.enabled) return privateBoardItem(ws, { spaceId });
  if (!spaceId) return true;
  const spaces = ws?.state?.spaces;
  if (!Array.isArray(spaces) || spaces.length === 0) return true;
  const space = spaces.find((s) => s.id === spaceId);
  if (!space) return true;
  const createdBy = space.createdBy ?? "owner";
  return createdBy === "owner";
}

function isValidIsoOrTimestamp(v) {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 && v < 8.64e15;
  if (typeof v === "string") return v.length > 0 && v.length <= 40 && Number.isFinite(Date.parse(v));
  return false;
}

function validateWorkspaceFields(ws, kind, fields, { mode = "patch", botId = null, existingMeasure = null } = {}) {
  if (!isPlainObject(fields) || hasForbiddenKeys(fields)) {
    return { ok: false, reason: "workspace-op-invalid-fields" };
  }
  const entries = Object.entries(fields);
  if (entries.length === 0) {
    return { ok: false, reason: "workspace-op-empty-fields" };
  }

  if (kind === "board-retire") {
    const allowed = new Set(["status", "retiredAt", "retiredReason"]);
    for (const [k, v] of entries) {
      if (!allowed.has(k)) return { ok: false, reason: "workspace-op-disallowed-field" };
      if (k === "status") {
        if (mode === "patch") {
          if (v !== "retired") return { ok: false, reason: "workspace-op-invalid-status" };
        } else {
          if (typeof v !== "string" || !RETIRE_INVERSE_STATUSES.has(v)) {
            return { ok: false, reason: "workspace-op-invalid-status" };
          }
        }
      } else if (k === "retiredAt") {
        if (v !== null && v !== undefined && !(typeof v === "number" && Number.isFinite(v) && v > 0)) {
          return { ok: false, reason: "workspace-op-invalid-value" };
        }
      } else if (k === "retiredReason") {
        if (v !== null && v !== undefined && (typeof v !== "string" || !RETIRE_REASONS.has(v))) {
          return { ok: false, reason: "workspace-op-invalid-value" };
        }
      }
    }
    if (mode === "patch" && fields.status !== "retired") {
      return { ok: false, reason: "workspace-op-missing-retire-status" };
    }
    return { ok: true };
  }

  if (kind === "board-goal-progress") {
    const allowed = new Set(["progress", "progressNote", "progressAt", "progressCount", "lastProgressAt", "lastStudiedAt", "status"]);
    for (const [k, v] of entries) {
      if (!allowed.has(k)) return { ok: false, reason: "workspace-op-disallowed-field" };
      if (k === "progress") {
        if (v !== null && v !== undefined && !(typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100)) {
          return { ok: false, reason: "workspace-op-invalid-value" };
        }
      } else if (k === "progressCount") {
        if (v !== null && v !== undefined && !(typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100000)) {
          return { ok: false, reason: "workspace-op-invalid-value" };
        }
      } else if (k === "progressNote") {
        if (v !== null && v !== undefined) {
          if (typeof v !== "string" || v.length > 280) return { ok: false, reason: "workspace-op-invalid-value" };
          if (v.trim()) {
            const guard = continuityGuard(v, { ws, forbidSensitive: true });
            if (!guard.ok) return { ok: false, reason: guard.reason };
          }
        }
      } else if (k === "progressAt" || k === "lastProgressAt" || k === "lastStudiedAt") {
        if (v !== null && v !== undefined && !(typeof v === "number" && Number.isFinite(v) && v > 0)) {
          return { ok: false, reason: "workspace-op-invalid-value" };
        }
      } else if (k === "status") {
        if (typeof v !== "string" || !GOAL_STATUSES.has(v)) {
          return { ok: false, reason: "workspace-op-invalid-status" };
        }
      }
    }
    return { ok: true };
  }

  if (kind === "skill-measure") {
    const allowed = new Set(["measuredAt", "uses", "helpful", "unhelpful", "score", "measure"]);
    for (const [k, v] of entries) {
      if (!allowed.has(k)) return { ok: false, reason: "workspace-op-disallowed-field" };
      if (k === "measuredAt") {
        if (v !== null && v !== undefined && !isValidIsoOrTimestamp(v)) {
          return { ok: false, reason: "workspace-op-invalid-value" };
        }
      } else if (k === "uses" || k === "helpful" || k === "unhelpful") {
        if (v !== null && v !== undefined && !(typeof v === "number" && Number.isInteger(v) && v >= 0)) {
          return { ok: false, reason: "workspace-op-invalid-value" };
        }
      } else if (k === "score") {
        if (v !== null && v !== undefined && !(typeof v === "number" && Number.isFinite(v) && v >= -1000 && v <= 1000)) {
          return { ok: false, reason: "workspace-op-invalid-value" };
        }
      } else if (k === "measure") {
        if (v === null || v === undefined) {
          if (mode !== "inverse") return { ok: false, reason: "workspace-op-invalid-value" };
        } else {
          const check = validateSkillMeasure(v, {
            ws,
            botId,
            existingMeasure,
            mode,
          });
          if (!check.ok) return { ok: false, reason: check.reason };
        }
      }
    }
    return { ok: true };
  }

  if (kind === "skill-retire-propose") {
    const allowed = new Set(["retireProposed", "retireProposedAt", "retireProposedReason"]);
    for (const [k, v] of entries) {
      if (!allowed.has(k)) return { ok: false, reason: "workspace-op-disallowed-field" };
      if (k === "retireProposed") {
        if (v !== null && v !== undefined && typeof v !== "boolean") {
          return { ok: false, reason: "workspace-op-invalid-value" };
        }
      } else if (k === "retireProposedAt") {
        if (v !== null && v !== undefined && !isValidIsoOrTimestamp(v)) {
          return { ok: false, reason: "workspace-op-invalid-value" };
        }
      } else if (k === "retireProposedReason") {
        if (v !== null && v !== undefined) {
          if (typeof v !== "string" || v.length > 200) return { ok: false, reason: "workspace-op-invalid-value" };
          if (v.trim()) {
            const guard = continuityGuard(v, { ws, forbidSensitive: true });
            if (!guard.ok) return { ok: false, reason: guard.reason };
          }
        }
      }
    }
    return { ok: true };
  }

  return { ok: false, reason: "invalid-workspace-op" };
}

/** Validates workspaceOp shape, ownership, target kind, and allowlisted fields. */
function validateWorkspaceOp(ws, op, { botId = null, scopes = [], mode = "patch", requireTarget = false } = {}) {
  if (!isPlainObject(op) || hasForbiddenKeys(op) || !WORKSPACE_OP_KINDS.has(op.kind) || typeof op.id !== "string" || !op.id.trim()) {
    return { ok: false, reason: "invalid-workspace-op" };
  }
  if (typeof op.expectedUpdatedAt !== "number" && typeof op.expectedUpdatedAt !== "string") {
    return { ok: false, reason: "missing-expectedUpdatedAt" };
  }
  const scopeSet = new Set(Array.isArray(scopes) ? scopes : []);
  if (op.botId !== undefined) {
    if (typeof op.botId !== "string" || !BOT_ID_RE.test(op.botId)) {
      return { ok: false, reason: "workspace-op-invalid-bot" };
    }
    if (botId && op.botId !== botId) {
      return { ok: false, reason: "workspace-op-wrong-bot" };
    }
  }

  const fields = mode === "inverse" ? op.inverse : op.patch;

  if (op.kind === "skill-measure" || op.kind === "skill-retire-propose") {
    if (!scopeSet.has("bot") || !botId || !BOT_ID_RE.test(botId)) {
      return { ok: false, reason: "workspace-op-requires-bot-scope" };
    }
    const current = readWorkspaceOpToken(ws, op, botId);
    const fieldsCheck = validateWorkspaceFields(ws, op.kind, fields, {
      mode,
      botId,
      existingMeasure: current.exists ? current.skill?.measure ?? null : null,
    });
    if (!fieldsCheck.ok) return fieldsCheck;
    if (!current.exists) {
      return requireTarget ? { ok: false, reason: "workspace-op-target-missing" } : { ok: true, missing: true };
    }
    return { ok: true, current };
  }

  const fieldsCheck = validateWorkspaceFields(ws, op.kind, fields, { mode, botId });
  if (!fieldsCheck.ok) return fieldsCheck;

  // Board ops: bind to owner board space, target kind, and bot ownership.
  if (!scopeSet.has("bot") && !scopeSet.has("owner")) {
    return { ok: false, reason: "workspace-op-invalid-scope" };
  }
  const current = readWorkspaceOpToken(ws, op, botId);
  if (!current.exists) {
    return requireTarget ? { ok: false, reason: "workspace-op-target-missing" } : { ok: true, missing: true };
  }
  const item = current.item;
  if (!isOwnerBoardSpace(ws, item.spaceId)) {
    return { ok: false, reason: "workspace-op-non-owner-space" };
  }
  const expectedKind = op.kind === "board-retire" ? "idea" : "goal";
  if (item.kind !== expectedKind) {
    return { ok: false, reason: "workspace-op-wrong-kind" };
  }
  if (!scopeSet.has("owner")) {
    if (!botId || item.botId !== botId) {
      return { ok: false, reason: "workspace-op-wrong-bot" };
    }
  } else if (botId && item.botId && item.botId !== botId) {
    return { ok: false, reason: "workspace-op-wrong-bot" };
  }
  if (mode === "patch" && op.kind === "board-retire" && requireTarget && item.status !== "open") {
    return { ok: false, reason: "workspace-op-not-open" };
  }
  return { ok: true, current };
}

/** Derives the exact inverse for a validated workspaceOp directly from live state. */
function deriveWorkspaceOpInverse(targetObj, patch) {
  const inverse = {};
  for (const key of Object.keys(patch ?? {})) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(targetObj, key) && targetObj[key] !== undefined) {
      inverse[key] = structuredClone(targetObj[key]);
    } else {
      inverse[key] = null;
    }
  }
  return inverse;
}

function readWorkspaceOpToken(ws, op, botId) {
  if (op.kind === "board-retire" || op.kind === "board-goal-progress") {
    const item = (ws?.state?.board ?? []).find((i) => i.id === op.id);
    if (!item) return { exists: false };
    return { exists: true, token: item.updatedAt ?? item.createdAt, item };
  }
  if (op.kind === "skill-measure" || op.kind === "skill-retire-propose") {
    const targetBotId = botId;
    if (!targetBotId || (op.botId !== undefined && op.botId !== targetBotId)) return { exists: false };
    const bot = (ws?.state?.bots ?? []).find((b) => b.id === targetBotId);
    const skill = (bot?.learnedSkills ?? []).find((s) => s.name === op.id);
    if (!skill) return { exists: false };
    return { exists: true, token: skill.updatedAt ?? skill.at ?? "", skill, bot };
  }
  return { exists: false, invalid: true };
}

function nextOpToken(expectedUpdatedAt, now) {
  if (typeof expectedUpdatedAt === "string") {
    const iso = new Date(now).toISOString();
    return iso === expectedUpdatedAt ? new Date(now + 1).toISOString() : iso;
  }
  const prev = Number(expectedUpdatedAt) || 0;
  return now > prev ? now : prev + 1;
}

function applyWorkspaceOpMutation(ws, op, botId, patch, nextToken) {
  if (op.kind === "board-retire" || op.kind === "board-goal-progress") {
    const item = (ws?.state?.board ?? []).find((i) => i.id === op.id);
    if (!item) return false;
    for (const [k, v] of Object.entries(patch ?? {})) {
      if (k === "id" || k === "createdAt" || FORBIDDEN_KEYS.has(k)) continue;
      if (v === undefined || (v === null && NULLABLE_WORKSPACE_FIELDS.has(k))) delete item[k];
      else item[k] = structuredClone(v);
    }
    item.updatedAt = nextToken;
    ws.spaces?.touch?.(item.spaceId, typeof nextToken === "number" ? nextToken : Date.now());
    return true;
  }
  if (op.kind === "skill-measure" || op.kind === "skill-retire-propose") {
    const targetBotId = botId;
    if (!targetBotId || (op.botId !== undefined && op.botId !== targetBotId)) return false;
    const bot = (ws?.state?.bots ?? []).find((b) => b.id === targetBotId);
    const skill = (bot?.learnedSkills ?? []).find((s) => s.name === op.id);
    if (!skill) return false;
    for (const [k, v] of Object.entries(patch ?? {})) {
      if (k === "name" || FORBIDDEN_KEYS.has(k)) continue;
      if (v === undefined || (v === null && NULLABLE_WORKSPACE_FIELDS.has(k))) delete skill[k];
      else skill[k] = structuredClone(v);
    }
    if (nextToken === "") delete skill.updatedAt;
    else skill.updatedAt = nextToken;
    return true;
  }
  return false;
}

function syncSkillWorkspaceOps(ws, ops, fallbackBotId = null) {
  const botIds = new Set();
  for (const op of ops ?? []) {
    if (op?.kind !== "skill-measure" && op?.kind !== "skill-retire-propose") continue;
    const id = op.botId || fallbackBotId;
    if (id) botIds.add(id);
  }
  if (!botIds.size) return;
  for (const botId of botIds) {
    const bot = (ws?.state?.bots ?? []).find((b) => b.id === botId);
    if (!bot) continue;
    try {
      ws?.integrations?.installLearnedSkills?.(bot);
    } catch {
      // Integrations may be absent in minimal test stubs.
    }
    ws?.releaseBotSessions?.(bot.id, { busy: true });
    ws?.sessionPrompts?.staleWhere?.((r) => r.botId === bot.id);
  }
  ws?.clearCatalogs?.();
}

const VALID_BOT_WRITTEN_CODES = new Set([
  "none",
  "own",
  "temporary",
  "helper",
  "panel",
  "proactive",
  "reaction",
  "routine",
  "task",
  "workflow",
  "channel",
  "bot",
  "member",
  "other",
]);

const VALID_SECRET_CODES = new Set([
  "credential",
  "ssn",
  "gov-id",
  "bank-account",
  "card-code",
  "payment-card",
]);

const VALID_INJECTION_CODES = new Set([
  "role-tag",
  "prompt-template",
  "role-prefix",
  "role-heading",
  "ignore-previous",
  "imperative-rule",
  "tool-name",
  "exfil-link",
]);

const VALID_SOURCE_CODES = new Set([
  "invalid-chat-source",
  "missing-chat-id",
  "invalid-message-index",
  "invalid-bot-id",
  "chat-not-found",
  "not-owner-only-chat",
  "invalid-message-time",
  "source-no-longer-in-chat",
  "message-out-of-range",
  "source-not-user-message",
  "source-member-authored",
  "source-bot-written",
  "missing-source",
  "missing-workspace-for-chat-source",
  "invalid-import-id",
  "invalid-import-provider",
  "invalid-import-file",
  "invalid-import-line",
  "legacy-source-requires-migration",
  "invalid-legacy-file",
  "invalid-legacy-line",
  "invalid-legacy-bot",
  "empty-derived-from",
  "invalid-derived-ref",
  "unresolved-derived-ref",
  "tool-source-forbidden",
  "invalid-tool-name",
  "invalid-evidence-id",
  "invalid-tool-timestamp",
  "unsupported-source-type",
]);

const VALID_SCHEMA_CODES = new Set([
  "entry-not-object",
  "invalid-schema-version",
  "invalid-entry-id",
  "invalid-entry-kind",
  "invalid-entry-text",
  "erased-entry-must-clear-text",
  "empty-entry-text",
  "entry-text-over-limit",
  "invalid-confidence",
  "invalid-sensitivity",
  "missing-source",
  "invalid-by",
  "invalid-bots",
  "invalid-createdAt",
  "invalid-observedAt",
  "invalid-updatedAt",
  "invalid-lastConfirmedAt",
  "invalid-subject",
  "invalid-subject-slug",
  "invalid-domain",
  "invalid-supersedes",
  "invalid-supersededBy",
  "invalid-tombstone",
  "invalid-textHash",
  "invalid-legacyKey",
]);

const VALID_STATIC_REJECTION_CODES = new Set([
  "rejected",
  // Historical ledger rows from the removed daily spend limit.
  "budget",
  "verification-reserve",
  "disabled",
  "on-battery",
  "bot-busy",
  "stopped",
  "already-promoted",
  "undone",
  "invalid-text",
  "hidden-characters",
  "sensitive-forbidden",
  "sensitive-low-confidence",
  "sensitive-mislabeled",
  "unreviewed-import-confidence-over-cap",
  "invalid-path",
  "invalid-bot-id",
  "scope-missing-bot",
  "wrong-bot-scope",
  "scope-missing-owner",
  "identity-readonly",
  "disallowed-target-path",
  "unsafe-staging-path",
  "missing-changeset",
  "staging-run-over-4mib",
  "corrupt-changeset",
  "invalid-manifest-identifiers",
  "invalid-scopes",
  "invalid-scope",
  "invalid-manifest-collections",
  "invalid-target",
  "unsafe-target-path",
  "unsafe-staged-file",
  "missing-staged-file",
  "staged-hash-mismatch",
  "unknown-target-op",
  "stale-target",
  "target-already-exists",
  "base-hash-mismatch",
  "jsonl-op-on-non-jsonl",
  "invalid-jsonl-ops",
  "invalid-jsonl-ops-key",
  "invalid-jsonl-ops-append",
  "invalid-jsonl-ops-patch",
  "invalid-jsonl-append-ops",
  "empty-jsonl-patch-ops",
  "malformed-jsonl-append-item",
  "malformed-jsonl-patch-item",
  "malformed-jsonl-patch-id",
  "malformed-jsonl-patch-set",
  "patch-cannot-modify-tombstone",
  "empty-jsonl-patch-set",
  "patch-target-missing",
  "patch-target-tombstoned",
  "duplicate-entry-id",
  "duplicate-legacy-key",
  "erased-text-blocked",
  "live-jsonl-corrupt",
  "jsonl-noop",
  "erased-tombstone-removed",
  "wrong-bank-kind",
  "wrong-entry-kind",
  "goal-not-found",
  "goal-not-owner-space",
  "goal-wrong-bot",
  "cap-exceeded-bytes",
  "cap-exceeded-goal-notes",
  "memory-over-max",
  "cap-exceeded-entries",
  "cap-exceeded-open-repairs",
  "invalid-json",
  "cap-exceeded-items",
  "invalid-workspace-op",
  "missing-expectedUpdatedAt",
  "workspace-op-invalid-fields",
  "workspace-op-empty-fields",
  "workspace-op-disallowed-field",
  "workspace-op-invalid-status",
  "workspace-op-invalid-value",
  "workspace-op-missing-retire-status",
  "workspace-op-invalid-bot",
  "workspace-op-wrong-bot",
  "workspace-op-requires-bot-scope",
  "workspace-op-target-missing",
  "workspace-op-invalid-scope",
  "workspace-op-non-owner-space",
  "workspace-op-wrong-kind",
  "workspace-op-not-open",
  "stale-workspace-op",
  "dream-invalid-headings",
  "dream-empty",
  "synthesis-invalid-headings",
  "synthesis-volatile-line",
  "alignment-state-invalid-shape",
  "alignment-state-invalid-kind",
  "repair-invalid-record",
  "repair-disallowed-field",
  "repair-invalid-label",
  "repair-invalid-status",
  "repair-invalid-source",
  "repair-invalid-timestamp",
  "repair-invalid-changed",
]);

const VALID_PROFILE_FILES = new Set([
  "AGENTS.md",
  "USER.md",
  "TOOLS.md",
  "PROACTIVE_PREFERENCES.md",
  "IDENTITY.md",
  "PERSONALITY.md",
]);

const VALID_PROFILE_UNATTENDED_CODES = new Set([
  "disallowed-file",
  "budget-exceeded",
  "proactive-rule-wrong-file",
  "cannot-remove-lines",
  "cross-file-duplicate",
  "rejected",
]);

const VALID_STALE_REASONS = new Set([
  "target-already-exists",
  "base-hash-mismatch",
  "jsonl-noop",
  "stale-workspace-op",
]);

const VALID_RECOVERY_CODES = new Set([
  'learning-disabled',
  "invalid-journal",
  "invalid-target",
  "unsafe-target-path",
  "diverged",
  "unsafe-staged-path",
  "missing-staged-copy",
  "invalid-workspace-op",
  "workspace-op-diverged",
]);

function validateLeafRejectionCode(code) {
  if (VALID_STATIC_REJECTION_CODES.has(code) || VALID_SCHEMA_CODES.has(code)) return code;
  if (code.startsWith("secret-or-id:")) {
    return VALID_SECRET_CODES.has(code.slice("secret-or-id:".length)) ? code : null;
  }
  if (code.startsWith("injection:")) {
    return VALID_INJECTION_CODES.has(code.slice("injection:".length)) ? code : null;
  }
  if (code.startsWith("schema:")) {
    return VALID_SCHEMA_CODES.has(code.slice("schema:".length)) ? code : null;
  }
  if (code.startsWith("invalid-source:")) {
    const sub = code.slice("invalid-source:".length);
    if (VALID_SOURCE_CODES.has(sub)) return code;
    if (sub.startsWith("source-bot-written:")) {
      return VALID_BOT_WRITTEN_CODES.has(sub.slice("source-bot-written:".length)) ? code : null;
    }
    return null;
  }
  if (code.startsWith("source-bot-written:")) {
    return VALID_BOT_WRITTEN_CODES.has(code.slice("source-bot-written:".length)) ? code : null;
  }
  return null;
}

/**
 * Keeps rejection/quarantine ledger reasons strictly within enumerated codes and validated
 * numeric counts/line numbers. Free-text or candidate-derived fragments always collapse to "rejected".
 */
export function sanitizeRejectionCode(reason) {
  if (typeof reason !== "string") return "rejected";
  const raw = reason.trim();
  if (!raw) return "rejected";

  const direct = validateLeafRejectionCode(raw);
  if (direct) return direct;

  let m = /^line-([1-9]\d{0,6}):(.+)$/.exec(raw);
  if (m) {
    const nested = validateLeafRejectionCode(m[2]);
    return nested ? `line-${m[1]}:${nested}` : "rejected";
  }

  m = /^item-([1-9]\d{0,6}):(.+)$/.exec(raw);
  if (m) {
    const nested = validateLeafRejectionCode(m[2]);
    return nested ? `item-${m[1]}:${nested}` : "rejected";
  }

  if (/^invalid-jsonl-line:[1-9]\d{0,6}$/.test(raw)) return raw;
  if (/^memory-line-over-600:line-[1-9]\d{0,6}$/.test(raw)) return raw;
  if (/^memory-exceeds-max:\d{1,9}$/.test(raw)) return raw;
  if (/^memory-unattended:cannot-remove-lines:[1-9]\d{0,6}$/.test(raw)) return raw;

  m = /^profile-unattended:([a-z-]+):([A-Z_]+\.md)$/.exec(raw);
  if (m && VALID_PROFILE_UNATTENDED_CODES.has(m[1]) && VALID_PROFILE_FILES.has(m[2])) return raw;

  m = /^profile-budget-exceeded:([A-Z_]+\.md)$/.exec(raw);
  if (m && VALID_PROFILE_FILES.has(m[1])) return raw;

  if (raw === "rebased: skipped") return raw;
  m = /^rebased: skipped \(([a-z-]+)\)$/.exec(raw);
  if (m && VALID_STALE_REASONS.has(m[1])) return raw;

  m = /^recovery: ([a-z-]+)$/.exec(raw);
  if (m && VALID_RECOVERY_CODES.has(m[1])) return raw;

  return "rejected";
}

export function buildControlledStatusSummary(status, code, targetCount, opCount) {
  const prefix = status === "skipped" ? "Skipped" : status === "quarantined" ? "Quarantined" : "Rejected";
  const tCount = Number.isInteger(targetCount) && targetCount >= 0 ? targetCount : 0;
  const oCount = Number.isInteger(opCount) && opCount >= 0 ? opCount : 0;
  return `${prefix} (${sanitizeRejectionCode(code)}): ${tCount} target(s), ${oCount} op(s)`.slice(0, 140);
}

// ── Ledger (§3.2 S13, §7.5) ──

/** Reads upkeep ledger rows from `memory/<scope>/upkeep.jsonl` (newest first). */
export function readLedger(ws, scope, { limit = 50, includeRotated = false } = {}) {
  const files = includeRotated ? [ledgerFile(ws, scope, true), ledgerFile(ws, scope, false)] : [ledgerFile(ws, scope, false)];
  const rows = [];
  for (const f of files) {
    const buf = readBytesOrNull(f, ws);
    if (!buf) continue;
    for (const line of buf.toString("utf8").split("\n")) {
      const raw = line.trim();
      if (!raw) continue;
      try {
        rows.push(JSON.parse(raw));
      } catch { /* skip corrupt line */ }
    }
  }
  rows.reverse();
  return limit > 0 ? rows.slice(0, limit) : rows;
}

export function ledgerHasRunId(ws, scope, runId) {
  if (!runId) return false;
  return readLedger(ws, scope, { limit: 0, includeRotated: true }).some(
    (r) => r.runId === runId && r.status === "promoted",
  );
}

/** Appends a ledger row deduped by `promoteId` (or `runId` when no promoteId), rotating at 1 MiB. */
export function appendLedgerRow(ws, scope, row) {
  const file = ledgerFile(ws, scope, false);
  safeMkdir(ws, dirname(file));
  const existing = readLedger(ws, scope, { limit: 0, includeRotated: false });
  if (row.promoteId && existing.some((r) => r.promoteId === row.promoteId && r.status === row.status)) {
    return false;
  }
  const line = JSON.stringify(row) + "\n";
  const currentBytes = existsSync(file) ? lstatSync(file).size : 0;
  if (currentBytes + Buffer.byteLength(line) > STORE_CAPS.ledgerBytes) {
    const rotated = ledgerFile(ws, scope, true);
    if (existsSync(rotated)) safeRm(ws, rotated, { force: true });
    if (existsSync(file)) safeRename(ws, file, rotated);
    safeWriteAtomic(ws, file, line);
  } else {
    const prev = existsSync(file) ? readFileSync(file, "utf8") : "";
    safeWriteAtomic(ws, file, prev + line);
  }
  return true;
}

function pruneUndoCopies(ws, scope, now = Date.now()) {
  const safeScope = assertValidScope(scope);
  const root = assertNoSymlinks(ws.dir, join(ws.dir, "memory", safeScope, ".undo"));
  if (!existsSync(root)) return;
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((d) => !d.isSymbolicLink() && d.isDirectory() && SAFE_ID_RE.test(d.name) && !d.name.includes(".."))
    .map((d) => {
      const p = assertNoSymlinks(ws.dir, join(root, d.name));
      return { name: d.name, path: p, mtime: lstatSync(p).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  for (let i = 0; i < dirs.length; i++) {
    if (i >= UNDO_MAX_PER_SCOPE || now - dirs[i].mtime > UNDO_TTL_MS) {
      safeRm(ws, dirs[i].path, { recursive: true, force: true });
    }
  }
}

// ── Staging (§7.4) ──

/**
 * Stages a candidate ChangeSet into `<data>/upkeep/staging/<passId>/<runId>/`.
 * Accepts `targets` with `content` (string/Buffer) for `replace`, or structured `ops` (`{ append, patch }`)
 * for `jsonl-append`/`jsonl-patch`.
 */
export function stageChangeSet(ws, changeSet, { hostKey = "" } = {}) {
  if (!changeSet || typeof changeSet !== "object") throw new Error("Missing changeSet.");
  const { passId, botId = null, model = "", startedAt = Date.now(), cost = 0, summary = "", window = "" } = changeSet;
  assertPassId(passId);
  const scopes = [...new Set(Array.isArray(changeSet.scopes) ? changeSet.scopes : botId ? ["bot"] : ["owner"])];
  if (!scopes.length || !scopes.every((s) => s === "bot" || s === "owner")) {
    throw new Error("Upkeep scopes must contain 'bot' and/or 'owner'.");
  }
  if (scopes.includes("bot") && (!botId || !BOT_ID_RE.test(botId))) {
    throw new Error("Bot-scoped upkeep pass requires a valid botId.");
  }
  if (botId !== null && (typeof botId !== "string" || !BOT_ID_RE.test(botId))) {
    throw new Error("Invalid upkeep botId.");
  }
  const primaryScope = assertValidScope(changeSet.primaryScope ?? (botId || OWNER_SCOPE));
  const runId = assertSafeId(changeSet.runId || makeRunId(passId, scopes, botId, window || startedAt), "runId");
  const runDir = assertNoSymlinks(ws.dir, join(stagingRoot(ws), passId, runId));
  if (existsSync(runDir)) safeRm(ws, runDir, { recursive: true, force: true });
  safeMkdir(ws, join(runDir, "files"));

  const stagedTargets = [];
  let totalBytes = 0;

  for (const raw of changeSet.targets ?? []) {
    const { clean, full: livePath } = resolveDataPath(ws, raw.path);
    const liveBuf = readBytesOrNull(livePath, ws);
    const created = raw.created !== undefined ? Boolean(raw.created) : liveBuf === null;
    const baseHash = raw.baseHash !== undefined ? raw.baseHash : liveBuf ? sha256(liveBuf) : null;
    const op = raw.op ?? "replace";
    let stagedBytes;
    let ops = raw.ops;

    if (op === "jsonl-append" || op === "jsonl-patch") {
      if (raw.content !== undefined && !ops) {
        safeRm(ws, runDir, { recursive: true, force: true });
        throw new Error(`Target ${clean} requires structured ops for ${op}.`);
      }
      const opsCheck = validateJsonlOpsStructure(op, ops);
      if (!opsCheck.ok) {
        safeRm(ws, runDir, { recursive: true, force: true });
        throw new Error(`Invalid JSONL ops for ${clean}: ${opsCheck.reason}`);
      }
      const parsed = liveBuf ? parseJsonlRecords(liveBuf.toString("utf8")) : { ok: true, records: [] };
      if (!parsed.ok) {
        safeRm(ws, runDir, { recursive: true, force: true });
        throw new Error("Live JSONL is unreadable: " + parsed.reason);
      }
      const applied = applyJsonlOps(parsed.records, ops, { hostKey, hostKeys: eraseKeysFor(ws, hostKey), rebase: false });
      if (!applied.ok) {
        safeRm(ws, runDir, { recursive: true, force: true });
        throw new Error("Staging JSONL op failed: " + applied.reason);
      }
      stagedBytes = Buffer.from(serializeJsonl(applied.records), "utf8");
    } else if (op === "replace") {
      if (raw.content === undefined) {
        safeRm(ws, runDir, { recursive: true, force: true });
        throw new Error(`Target ${clean} needs content.`);
      }
      stagedBytes = Buffer.isBuffer(raw.content) ? raw.content : Buffer.from(String(raw.content), "utf8");
    } else {
      safeRm(ws, runDir, { recursive: true, force: true });
      throw new Error(`Unknown target op: ${String(op)}`);
    }

    totalBytes += stagedBytes.length;
    if (totalBytes > STORE_CAPS.stagingRunBytes) {
      safeRm(ws, runDir, { recursive: true, force: true });
      throw new Error("Staged change set exceeds the 4 MiB per-run staging cap.");
    }

    const stagedPath = assertNoSymlinks(ws.dir, join(runDir, "files", clean));
    safeWriteAtomic(ws, stagedPath, stagedBytes);

    stagedTargets.push({
      scope: raw.scope ?? (clean.startsWith("memory/@owner/") ? "owner" : clean.startsWith("goals/") ? "goals" : "bot"),
      path: clean,
      op,
      created,
      baseHash: created ? null : baseHash,
      newHash: sha256(stagedBytes),
      ...(ops ? { ops } : {}),
    });
  }

  // Caller-supplied inverse is ignored; validateAndRebase derives inverse strictly from live state.
  const workspaceOps = (changeSet.workspaceOps ?? []).map((op) => ({
    kind: op?.kind,
    id: op?.id,
    ...(op?.botId !== undefined ? { botId: op.botId } : {}),
    expectedUpdatedAt: op?.expectedUpdatedAt,
    patch: isPlainObject(op?.patch) ? structuredClone(op.patch) : op?.patch,
  }));

  const manifest = {
    ...(ws.learningPolicy?.enabled && { learningEpoch: ws.learningPolicy.epoch }),
    runId,
    passId,
    scopes,
    primaryScope,
    botId,
    model,
    startedAt,
    cost: Number.isFinite(cost) ? cost : 0,
    summary: String(summary ?? ""),
    targets: stagedTargets,
    workspaceOps,
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  if (totalBytes + manifestBytes.length > STORE_CAPS.stagingRunBytes) {
    safeRm(ws, runDir, { recursive: true, force: true });
    throw new Error("Staged change set exceeds the 4 MiB per-run staging cap.");
  }
  safeWriteAtomic(ws, join(runDir, "changeset.json"), manifestBytes);
  return { runDir, manifest };
}

function isVoiceDigestFrontmatterLine(line) {
  if (HIDDEN.test(line)) return false;
  return (
    line === "---"
    || /^format_version:\s*\d+$/.test(line)
    || /^generated_at:\s*"?\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?"?$/.test(line)
    || /^source_hashes:(?:\s*\{\})?$/.test(line)
    || /^  (?:[A-Za-z0-9._/-]{1,64}|"[A-Za-z0-9._/ -]{1,64}"):\s*"?[a-f0-9]{64}"?$/.test(line)
  );
}

// ── Validator & Rebase (§7.4) ──

/**
 * Validates and (for JSONL ops on baseHash mismatch) rebases a staged run directory under lock.
 * Enforces §7.4 rules 1-6 in order. Never mutates live files.
 */
export function validateAndRebase(ws, runDir, { addedLinesByBot, hostKey = "", rejectOnStaleTarget = false } = {}) {
  let safeRunDir;
  try {
    safeRunDir = assertNoSymlinks(ws.dir, runDir);
  } catch {
    return { ok: false, status: "rejected", reason: "unsafe-staging-path" };
  }
  const manifestPath = join(safeRunDir, "changeset.json");
  if (!existsSync(manifestPath)) return { ok: false, status: "rejected", reason: "missing-changeset" };
  try {
    assertNoSymlinks(ws.dir, manifestPath);
    if (dirByteSize(safeRunDir) > STORE_CAPS.stagingRunBytes) {
      return { ok: false, status: "rejected", reason: "staging-run-over-4mib" };
    }
  } catch {
    return { ok: false, status: "rejected", reason: "unsafe-staging-path" };
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return { ok: false, status: "rejected", reason: "corrupt-changeset" };
  }

  try {
    assertPassId(manifest.passId);
    assertSafeId(manifest.runId, "runId");
    if (manifest.botId !== null && manifest.botId !== undefined) {
      if (typeof manifest.botId !== "string" || !BOT_ID_RE.test(manifest.botId)) {
        return { ok: false, status: "rejected", reason: "invalid-bot-id" };
      }
    }
    if (manifest.primaryScope !== undefined) assertValidScope(manifest.primaryScope);
  } catch {
    return { ok: false, status: "rejected", reason: "invalid-manifest-identifiers" };
  }

  const { passId, scopes, botId = null, targets = [], workspaceOps = [] } = manifest;
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((s) => s === "bot" || s === "owner")) {
    return { ok: false, status: "rejected", reason: "invalid-scopes" };
  }
  if (!Array.isArray(targets) || !Array.isArray(workspaceOps)) {
    return { ok: false, status: "rejected", reason: "invalid-manifest-collections" };
  }

  const bankEntries = passId === "bank-curate" ? readOwnerBankEntries(ws) : [];
  const knownIds = collectLiveEntryIds(ws, botId);
  const hostKeys = eraseKeysFor(ws, hostKey);
  const globalErasedHashes = collectAllErasedHashes(ws, hostKey);

  // First pass: check target classification, freshness, and rebase JSONL ops on baseHash mismatch.
  const preparedTargets = [];
  const droppedTargets = [];
  let activeTargets = 0;

  for (const rawTarget of targets) {
    if (!isPlainObject(rawTarget) || typeof rawTarget.path !== "string") {
      return { ok: false, status: "rejected", reason: "invalid-target" };
    }
    const target = structuredClone(rawTarget);
    const meta = classifyTarget(target.path, { scopes, botId });
    if (!meta.ok) {
      return { ok: false, status: "rejected", reason: meta.reason };
    }
    if (meta.needsGoalOwnershipCheck) {
      const goal = (ws?.state?.board ?? []).find((i) => i.id === meta.goalId && i.kind === "goal");
      if (!goal) {
        return { ok: false, status: "rejected", reason: "goal-not-found" };
      }
      if (!isOwnerBoardSpace(ws, goal.spaceId)) {
        return { ok: false, status: "rejected", reason: "goal-not-owner-space" };
      }
      if (!botId || goal.botId !== botId) {
        return { ok: false, status: "rejected", reason: "goal-wrong-bot" };
      }
    }
    let livePath;
    try {
      livePath = resolveDataPath(ws, target.path).full;
    } catch {
      return { ok: false, status: "rejected", reason: "unsafe-target-path" };
    }

    let stagedFile;
    try {
      stagedFile = assertNoSymlinks(ws.dir, join(safeRunDir, "files", target.path));
    } catch {
      return { ok: false, status: "rejected", reason: "unsafe-staged-file" };
    }
    const stagedBuf = readBytesOrNull(stagedFile, ws);
    if (!stagedBuf) {
      return { ok: false, status: "rejected", reason: "missing-staged-file" };
    }
    if (sha256(stagedBuf) !== target.newHash) {
      return { ok: false, status: "rejected", reason: "staged-hash-mismatch" };
    }

    const liveBuf = readBytesOrNull(livePath, ws);
    const liveHash = liveBuf ? sha256(liveBuf) : null;
    const isFresh = target.created ? liveBuf === null : liveBuf !== null && liveHash === target.baseHash;

    let finalBuf = stagedBuf;
    let touchedIndices = null;
    let addedIds = [];
    let patchedUndo = [];

    if (target.op === "replace") {
      if (!isFresh) {
        droppedTargets.push({
          path: target.path,
          op: target.op,
          rebased: "skipped",
          reason: target.created ? "target-already-exists" : "base-hash-mismatch",
        });
        continue;
      }
      if (liveBuf && liveHash === target.newHash) {
        continue;
      }
      activeTargets++;
    } else if (target.op === "jsonl-append" || target.op === "jsonl-patch") {
      if (!meta.isJsonl) {
        return { ok: false, status: "rejected", reason: "jsonl-op-on-non-jsonl" };
      }
      const opsCheck = validateJsonlOpsStructure(target.op, target.ops);
      if (!opsCheck.ok) {
        return { ok: false, status: "rejected", reason: opsCheck.reason };
      }
      const liveParsed = liveBuf ? parseJsonlRecords(liveBuf.toString("utf8")) : { ok: true, records: [] };
      if (!liveParsed.ok) {
        return { ok: false, status: "rejected", reason: "live-jsonl-corrupt" };
      }
      const applied = applyJsonlOps(liveParsed.records, target.ops, {
        hostKey,
        hostKeys,
        erasedHashes: globalErasedHashes,
        rebase: !isFresh,
      });
      if (!applied.ok) {
        return { ok: false, status: "rejected", reason: applied.reason };
      }
      addedIds = applied.addedIds;
      patchedUndo = applied.patchedUndo;
      touchedIndices = applied.touchedIndices;
      finalBuf = Buffer.from(serializeJsonl(applied.records), "utf8");
      const nextHash = sha256(finalBuf);
      const isNoop = (liveBuf === null && finalBuf.length === 0)
        || (liveBuf !== null && liveHash === nextHash)
        || (addedIds.length === 0 && patchedUndo.length === 0);
      if (isNoop) {
        droppedTargets.push({
          path: target.path,
          op: target.op,
          rebased: "skipped",
          reason: "jsonl-noop",
        });
        continue;
      }
      target.created = liveBuf === null;
      target.baseHash = liveHash;
      target.newHash = nextHash;
      safeWriteAtomic(ws, stagedFile, finalBuf);
      activeTargets++;
    } else {
      return { ok: false, status: "rejected", reason: "unknown-target-op" };
    }

    // Collect newly appended non-tombstoned entry ids and any staged erased hashes.
    if (meta.isJsonl) {
      const parsed = parseJsonlRecords(finalBuf.toString("utf8"));
      if (!parsed.ok) return { ok: false, status: "rejected", reason: parsed.reason };
      for (const rec of parsed.records) {
        if (rec?.id && !rec.tombstone) knownIds.add(rec.id);
        if (rec?.tombstone?.reason === "erased") {
          if (typeof rec.textHash === "string" && rec.textHash) globalErasedHashes.add(rec.textHash);
          addTextErasedHashes(globalErasedHashes, rec.text, hostKeys);
        }
      }
      if (passId === "bank-curate" && meta.storeId === "S3") {
        for (const rec of parsed.records) bankEntries.push(rec);
      }
    }

    preparedTargets.push({
      target,
      meta,
      livePath,
      liveBuf,
      finalBuf,
      stagedFile,
      touchedIndices,
      addedIds,
      patchedUndo,
    });
  }

  // Rule 6 for workspaceOps: validate ownership/kind/allowlist, check token freshness, derive inverse from live state.
  const preparedOps = [];
  const droppedOps = [];
  for (const op of workspaceOps) {
    const check = validateWorkspaceOp(ws, op, { botId, scopes, mode: "patch", requireTarget: false });
    if (!check.ok) {
      return { ok: false, status: "rejected", reason: check.reason };
    }
    const current = check.current;
    if (check.missing || !current?.exists || current.token !== op.expectedUpdatedAt) {
      droppedOps.push({
        kind: op.kind,
        id: op.id,
        rebased: "skipped",
        reason: "stale-workspace-op",
      });
      continue;
    }
    if (op.kind === "board-retire" && current.item?.status !== "open") {
      return { ok: false, status: "rejected", reason: "workspace-op-not-open" };
    }
    const liveObj = current.item ?? current.skill;
    const derivedInverse = deriveWorkspaceOpInverse(liveObj, op.patch);
    const invCheck = validateWorkspaceFields(ws, op.kind, derivedInverse, {
      mode: "inverse",
      botId,
      existingMeasure: current.skill?.measure ?? null,
    });
    if (!invCheck.ok) {
      return { ok: false, status: "rejected", reason: invCheck.reason };
    }
    preparedOps.push({
      kind: op.kind,
      id: op.id,
      ...(botId ? { botId } : {}),
      expectedUpdatedAt: op.expectedUpdatedAt,
      patch: structuredClone(op.patch),
      inverse: derivedInverse,
    });
  }

  // Enforce the 20 active learned-skill cap across prepared forward skill-measure ops.
  const activeSkillDeltas = new Map();
  for (const op of preparedOps) {
    if (op.kind !== "skill-measure" || !Object.prototype.hasOwnProperty.call(op.patch ?? {}, "measure")) continue;
    const targetBotId = op.botId || botId;
    if (!targetBotId) continue;
    const targetBot = (ws?.state?.bots ?? []).find((b) => b.id === targetBotId);
    const skill = (targetBot?.learnedSkills ?? []).find((s) => s.name === op.id);
    if (!skill) continue;
    const wasActive = !isRetiredLearnedSkill(skill);
    const willBeActive = op.patch.measure?.status !== "retired";
    const delta = (willBeActive ? 1 : 0) - (wasActive ? 1 : 0);
    if (delta !== 0) {
      activeSkillDeltas.set(targetBotId, (activeSkillDeltas.get(targetBotId) ?? 0) + delta);
    }
  }
  for (const [skillBotId, delta] of activeSkillDeltas) {
    if (delta <= 0) continue;
    const targetBot = (ws?.state?.bots ?? []).find((b) => b.id === skillBotId);
    if (targetBot && activeLearnedSkills(targetBot).length + delta > MAX_ACTIVE_LEARNED_SKILLS) {
      return { ok: false, status: "rejected", reason: "workspace-op-invalid-value" };
    }
  }

  // Atomic all-or-nothing staleness check (used by Hill Climber retros so mixed stale/fresh batches never partially promote).
  if (rejectOnStaleTarget && (droppedTargets.length > 0 || droppedOps.length > 0)) {
    return {
      ok: false,
      status: "rejected",
      reason: "stale-target",
      droppedTargets,
      droppedOps,
    };
  }

  if (activeTargets === 0 && preparedOps.length === 0) {
    const staleReasons = [...droppedTargets, ...droppedOps].map((d) => d.reason);
    return {
      ok: false,
      status: "skipped",
      reason: staleReasons.length > 0 ? `rebased: skipped (${staleReasons[0]})` : "rebased: skipped",
      droppedTargets,
      droppedOps,
    };
  }

  // Rules 1-5 on every prepared target
  const stagedNotesByGoal = new Map();
  for (const item of preparedTargets) {
    const { target, meta, liveBuf, finalBuf, touchedIndices } = item;
    const text = finalBuf.toString("utf8");

    // Rule 2: §3.2 byte/char caps
    if (meta.maxBytes && finalBuf.length > meta.maxBytes) {
      return { ok: false, status: "rejected", reason: "cap-exceeded-bytes" };
    }
    if (meta.storeId === "S11-notes" && meta.goalId) {
      let entry = stagedNotesByGoal.get(meta.goalId);
      if (!entry) {
        entry = { totalBytes: listGoalNotes(ws.dir, meta.goalId, { limit: 1000 }).totalBytes };
        stagedNotesByGoal.set(meta.goalId, entry);
      }
      entry.totalBytes = entry.totalBytes - (liveBuf ? liveBuf.length : 0) + finalBuf.length;
      if (entry.totalBytes > STORE_CAPS.goalNotesBytes) {
        return { ok: false, status: "rejected", reason: "cap-exceeded-goal-notes" };
      }
    }
    if (meta.isMemory && text.length > MEMORY_MAX) {
      return { ok: false, status: "rejected", reason: "memory-over-max" };
    }

    // Rule 1 + Rule 2 + Rule 3 for JSONL stores (unconditional erase preservation across all ops and stores).
    if (meta.isJsonl) {
      const parsed = parseJsonlRecords(text);
      if (!parsed.ok) return { ok: false, status: "rejected", reason: parsed.reason };

      const erasedHashes = new Set(globalErasedHashes);
      if (liveBuf) {
        const liveParsed = parseJsonlRecords(liveBuf.toString("utf8"));
        if (!liveParsed.ok) {
          return { ok: false, status: "rejected", reason: "live-jsonl-corrupt" };
        }
        for (const rec of liveParsed.records) {
          if (rec?.tombstone?.reason !== "erased") continue;
          if (!parsed.records.some((nextRec) => isDeepStrictEqual(nextRec, rec))) {
            return { ok: false, status: "rejected", reason: "erased-tombstone-removed" };
          }
          if (rec.textHash) erasedHashes.add(rec.textHash);
          addTextErasedHashes(erasedHashes, rec.text, hostKeys);
        }
      }
      for (const rec of parsed.records) {
        if (rec?.tombstone?.reason !== "erased") continue;
        if (rec.textHash) erasedHashes.add(rec.textHash);
        addTextErasedHashes(erasedHashes, rec.text, hostKeys);
      }

      let liveCount = 0;
      let openRepairs = 0;
      for (let i = 0; i < parsed.records.length; i++) {
        const rec = parsed.records[i];
        if (!rec.tombstone) {
          liveCount++;
          if (erasedHashes.size > 0) {
            const declaredHash = typeof rec.textHash === "string" && rec.textHash ? rec.textHash : null;
            if ((declaredHash && erasedHashes.has(declaredHash)) || textMatchesErased(rec.text, erasedHashes, hostKeys)) {
              return { ok: false, status: "rejected", reason: `line-${i + 1}:erased-text-blocked` };
            }
          }
        }
        if (meta.storeId === "S9" && !rec.tombstone && rec.status === "open") openRepairs++;
        const mustGuard = !touchedIndices || touchedIndices.has(i);
        if (mustGuard) {
          if (meta.storeId === "S9") {
            const repairCheck = validateRepairRecord(rec, { ws, knownEntryIds: knownIds });
            if (!repairCheck.ok) {
              return { ok: false, status: "rejected", reason: `line-${i + 1}:${repairCheck.reason}` };
            }
          } else {
            const schema = validateEntrySchema(rec);
            if (!schema.ok) {
              return { ok: false, status: "rejected", reason: `line-${i + 1}:${schema.reason}` };
            }
            if (meta.bankKind && rec.kind !== meta.bankKind) {
              return { ok: false, status: "rejected", reason: `line-${i + 1}:wrong-bank-kind` };
            }
            if (meta.storeId === "S4" && (rec.kind !== "person" || rec.subject?.type !== "person" || rec.subject?.slug !== meta.slug)) {
              return { ok: false, status: "rejected", reason: `line-${i + 1}:wrong-person-subject` };
            }
            if (meta.storeId === "S5" && (rec.kind !== "group" || rec.subject?.type !== "group" || rec.subject?.slug !== meta.slug)) {
              return { ok: false, status: "rejected", reason: `line-${i + 1}:wrong-group-subject` };
            }
            if (meta.storeId === "S20" && rec.kind !== "goal-lead") {
              return { ok: false, status: "rejected", reason: `line-${i + 1}:wrong-entry-kind` };
            }
            if (meta.storeId === "S11-progress" && rec.kind !== "progress") {
              return { ok: false, status: "rejected", reason: `line-${i + 1}:wrong-entry-kind` };
            }
            const guard = continuityGuard(rec, {
              ws,
              knownEntryIds: knownIds,
              allowToolSource: meta.allowToolSource,
              forbidSensitive: meta.forbidSensitive,
            });
            if (!guard.ok) {
              return { ok: false, status: "rejected", reason: `line-${i + 1}:${guard.reason}` };
            }
          }
        }
      }
      if (meta.maxEntries && liveCount > meta.maxEntries) {
        return { ok: false, status: "rejected", reason: "cap-exceeded-entries" };
      }
      if (meta.maxOpen && openRepairs > meta.maxOpen) {
        return { ok: false, status: "rejected", reason: "cap-exceeded-open-repairs" };
      }
    }

    // Rule 2 for JSON stores
    if (meta.isJson) {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { ok: false, status: "rejected", reason: "invalid-json" };
      }
      if (meta.storeId === 'S8-lesson' && (passId !== 'hill-climber' || !ws.learningPolicy?.enabled || !validLesson(parsed, meta.slot))) {
        return { ok: false, status: 'rejected', reason: 'invalid-json' };
      }
      if (meta.storeId === "S11-study") {
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (!line.trim()) continue;
          const guard = continuityGuard(line, { ws, forbidSensitive: false });
          if (!guard.ok) {
            return { ok: false, status: "rejected", reason: `line-${i + 1}:${guard.reason}` };
          }
        }
      }
      if (meta.maxItems) {
        const count = Array.isArray(parsed)
          ? parsed.length
          : Array.isArray(parsed?.items)
            ? parsed.items.length
            : parsed && typeof parsed === "object"
              ? Object.keys(parsed).length
              : 0;
        if (count > meta.maxItems) {
          return { ok: false, status: "rejected", reason: "cap-exceeded-items" };
        }
      }
      if (meta.storeId === "S4-index" || meta.storeId === "S5-index") {
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
        for (let i = 0; i < list.length; i++) {
          const rec = list[i];
          if (!rec || typeof rec !== "object") continue;
          const texts = [rec.name, rec.relation, rec.summary, ...(Array.isArray(rec.aliases) ? rec.aliases : [])];
          for (const str of texts) {
            if (typeof str !== "string" || !str.trim()) continue;
            const guard = continuityGuard(str, { ws, forbidSensitive: false });
            if (!guard.ok) {
              return { ok: false, status: "rejected", reason: `index-${i + 1}:${guard.reason}` };
            }
            if (globalErasedHashes.size > 0 && textMatchesErased(str, globalErasedHashes, hostKeys)) {
              return { ok: false, status: "rejected", reason: `index-${i + 1}:erased-text-blocked` };
            }
          }
        }
      }
      if (meta.storeId === "S8-state") {
        const stateCheck = validateAlignmentState(parsed, {
          ws,
          knownEntryIds: knownIds,
          hostKey,
          erasedHashes: globalErasedHashes,
        });
        if (!stateCheck.ok) {
          return { ok: false, status: "rejected", reason: stateCheck.reason };
        }
      }
    }

    // Rule 3, 4, 5 for Markdown stores
    if (meta.isMarkdown) {
      const before = liveBuf ? liveBuf.toString("utf8") : "";
      const beforeLines = new Set(before.split("\n").map((l) => l.trim()).filter(Boolean));
      const lines = text.split("\n");
      const isOwnerEditable = Boolean(meta.isMemory || meta.isProfile);

      // For S10 voice-context.md, identify bounded YAML frontmatter block so 64-hex sha256 digests
      // are validated strictly by format instead of false-positiving Luhn card checks.
      let frontmatterEnd = -1;
      if (meta.storeId === "S10" && lines[0] === "---") {
        for (let idx = 1; idx < Math.min(lines.length, 40); idx++) {
          if (lines[idx] === "---") {
            frontmatterEnd = idx;
            break;
          }
        }
      }

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (frontmatterEnd > 0 && i <= frontmatterEnd) {
          if (!isVoiceDigestFrontmatterLine(line)) {
            const guard = continuityGuard(line, { ws, forbidSensitive: meta.forbidSensitive });
            if (!guard.ok) {
              return { ok: false, status: "rejected", reason: `line-${i + 1}:${guard.reason}` };
            }
          }
          continue;
        }
        if (meta.isMemory && /^[-*]\s+/.test(trimmed) && trimmed.length > STORE_CAPS.memoryLineChars + 2) {
          return { ok: false, status: "rejected", reason: `memory-line-over-600:line-${i + 1}` };
        }
        const isAdded = !liveBuf || !beforeLines.has(trimmed);
        // Cross-store erased hash check (§4.5) on every newly added Markdown line.
        if (isAdded && globalErasedHashes.size > 0) {
          const stripped = trimmed.replace(/^[-*]\s+/, "").trim();
          if (textMatchesErased(trimmed, globalErasedHashes, hostKeys) || (stripped && textMatchesErased(stripped, globalErasedHashes, hostKeys))) {
            return { ok: false, status: "rejected", reason: `line-${i + 1}:erased-text-blocked` };
          }
        }
        // Guard every line on derived views (S6/S6-digest/S8/S10/S19), and added/modified lines on owner-editable files (MEMORY.md/profile).
        const shouldGuard = isOwnerEditable ? isAdded : (isAdded || meta.forbidSensitive);
        if (shouldGuard) {
          const guard = continuityGuard(line, { ws, forbidSensitive: meta.forbidSensitive });
          if (!guard.ok) {
            return { ok: false, status: "rejected", reason: `line-${i + 1}:${guard.reason}` };
          }
        }
      }

      if (meta.storeId === "S7") {
        const dreamCheck = validateDreamMarkdown(text);
        if (!dreamCheck.ok) {
          return { ok: false, status: "rejected", reason: dreamCheck.reason };
        }
      }

      if (meta.storeId === "S8") {
        const synthCheck = validateSynthesisMarkdown(text);
        if (!synthCheck.ok) {
          return { ok: false, status: "rejected", reason: synthCheck.reason };
        }
      }

      // Rule 4: MEMORY.md stays under MEMORY_MAX; no line removed unless Hill Climber added it
      // (or bank-curate demotion exception with a matching live S3 entry, §7.4 rule 4).
      if (meta.isMemory) {
        if (text.length > MEMORY_MAX) {
          return { ok: false, status: "rejected", reason: `memory-exceeds-max:${text.length}` };
        }
        const added = addedLinesByBot?.(meta.botId) ?? (ws?.hillClimber?.ledger?.(meta.botId, Infinity)?.map((c) => c.change) ?? []);
        const addedLower = added.map((c) => String(c ?? "").trim().toLowerCase()).filter((c) => c.length >= 4);
        const afterSet = new Set(lines.map((l) => l.trim()).filter(Boolean));
        const removedDisallowed = [];
        for (const prevLine of before.split("\n")) {
          const trimmed = prevLine.trim();
          if (!trimmed || afterSet.has(trimmed)) continue;
          const stripped = trimmed.replace(/^[-*]\s+/, "").trim();
          const strippedLower = stripped.toLowerCase();
          const hillAdded = addedLower.some((c) => c.includes(strippedLower) || (strippedLower && strippedLower.includes(c)));
          if (hillAdded) continue;
          if (passId === "bank-curate" && canBankCurateDemote(trimmed, before.length, bankEntries, hostKey, hostKeys)) {
            continue;
          }
          removedDisallowed.push(trimmed);
        }
        if (removedDisallowed.length > 0) {
          return {
            ok: false,
            status: "rejected",
            reason: `memory-unattended:cannot-remove-lines:${removedDisallowed.length}`,
          };
        }
      }

      // Rule 5: Profile files through unattendedWrite + BUDGET (never IDENTITY.md, already blocked in classifyTarget).
      if (meta.isProfile) {
        // A historical ledger entry is not permission to delete it. Only this retro's confirmed undo qualifies.
        const undoLines = addedLinesByBot?.(meta.botId, meta.profileFile, before) ?? [];
        const err = unattendedWrite(meta.profileFile, before, text, undoLines);
        if (err) {
          const code = /Only .* may change/.test(err)
            ? "disallowed-file"
            : /over its budget/.test(err)
              ? "budget-exceeded"
              : /PROACTIVE_PREFERENCES\.md/.test(err)
                ? "proactive-rule-wrong-file"
                : /remove lines/.test(err)
                  ? "cannot-remove-lines"
                  : /already stored in/.test(err)
                    ? "cross-file-duplicate"
                    : "rejected";
          return { ok: false, status: "rejected", reason: `profile-unattended:${code}:${meta.profileFile}` };
        }
        const nonEmpty = lines.filter((l) => l.trim()).length;
        if (BUDGET[meta.profileFile] && nonEmpty > BUDGET[meta.profileFile]) {
          return { ok: false, status: "rejected", reason: `profile-budget-exceeded:${meta.profileFile}` };
        }
      }
    }
  }

  return { ok: true, status: "valid", manifest, preparedTargets, preparedOps, droppedTargets, droppedOps };
}

function isSynthesisTarget(t) {
  return t?.storeId === "S8" || /^memory\/[^/]+\/alignment\/SYNTHESIS\.md$/.test(String(t?.path ?? ""));
}

function staleSessionsForTargets(ws, targets, { undo = false } = {}) {
  const releaseBots = new Set();
  const staleBots = new Set();
  const voiceDigestBots = new Set();
  let touchesMemoryIndex = false;
  for (const t of targets) {
    if (undo && t.storeId === 'S8-lesson' && t.botId) staleBots.add(t.botId);
    if (
      typeof t.path === "string" &&
      t.path.endsWith(".jsonl") &&
      (t.path.includes("/bank/") || t.path.includes("/daily/") || t.path.includes("/people/") || t.path.includes("/groups/"))
    ) {
      touchesMemoryIndex = true;
    }
    if (isSynthesisTarget(t) && t.botId) {
      // Forward promotes keep warm sessions alive so the next turn emits a bounded contextNote delta (§5.3);
      // undo removes text that reached the prompt and must mark affected sessions stale (§7.5).
      if (undo) staleBots.add(t.botId);
      voiceDigestBots.add(t.botId);
      continue;
    }
    if (!t.promptVisible) continue;
    if (t.isProfile && t.botId && (!t.profileFile || PROMPT_PROFILE_FILES.includes(t.profileFile))) {
      releaseBots.add(t.botId);
    } else if (t.botId) {
      staleBots.add(t.botId);
    } else if (t.scope === "owner") {
      for (const b of ws?.state?.bots ?? []) staleBots.add(b.id);
    }
  }
  for (const botId of releaseBots) ws?.releaseBotSessions?.(botId, { busy: true });
  for (const botId of staleBots) ws?.sessionPrompts?.staleWhere?.((r) => r.botId === botId);
  for (const botId of voiceDigestBots) ws?.voiceContext?.schedule?.(botId);
  if (touchesMemoryIndex) {
    try { ws?.memory?.rebuildIndex?.(); } catch { /* derived index rebuild is best-effort */ }
  }
}

// ── Atomic Promote (§7.5) ──

// Never complete a write under a different grant. An older or rollback build
// cannot vouch for learning work started with the feature enabled, or vice versa.
function mayPromote(ws, job) {
  const policy = ws.learningPolicy;
  if (!policy?.enabled) return job.learningEpoch === undefined;
  if (job.learningEpoch !== policy.epoch) return false;
  if (job.passId === 'hill-climber') return policy.allows(job.botId) === true;
  return ws.upkeep?.enabledFor(job.botId, job.passId) === true;
}

/**
 * Validates and atomically promotes a staged run directory.
 * Lock order: bot lock(s) sorted by botId first, then owner lock when `scopes` includes `"owner"`.
 * Copies existing live files into `.undo/<promoteId>/` BEFORE writing `promote.json`.
 */
export async function promoteStaged(ws, runDir, { withLock, lockAlreadyHeld = false, addedLinesByBot, hostKey = "", rejectOnStaleTarget = false, _faultInject, now = Date.now() } = {}) {
  let safeRunDir;
  let manifestPath;
  try {
    safeRunDir = assertNoSymlinks(ws.dir, runDir);
    manifestPath = assertNoSymlinks(ws.dir, join(safeRunDir, "changeset.json"));
  } catch {
    return { ok: false, status: "rejected", reason: "unsafe-staging-path" };
  }
  if (!existsSync(manifestPath)) {
    return { ok: false, status: "rejected", reason: "missing-changeset" };
  }
  let peek;
  try {
    peek = JSON.parse(readFileSync(manifestPath, "utf8"));
    assertPassId(peek.passId);
    assertSafeId(peek.runId, "runId");
    if (peek.botId !== null && peek.botId !== undefined) {
      if (typeof peek.botId !== "string" || !BOT_ID_RE.test(peek.botId)) {
        throw new Error("Invalid botId.");
      }
    }
    if (!Array.isArray(peek.scopes) || peek.scopes.length === 0 || !peek.scopes.every((s) => s === "bot" || s === "owner")) {
      throw new Error("Invalid scopes.");
    }
  } catch {
    return { ok: false, status: "rejected", reason: "invalid-manifest-identifiers" };
  }

  let primaryScope;
  try {
    primaryScope = assertValidScope(peek.primaryScope ?? (peek.botId || OWNER_SCOPE));
  } catch {
    return { ok: false, status: "rejected", reason: "invalid-scope" };
  }

  const lockKeys = [];
  if (peek.scopes.includes("bot") && peek.botId) lockKeys.push(`bot:${peek.botId}`);
  lockKeys.sort();
  if (peek.scopes.includes("owner")) lockKeys.push("owner");

  const runCritical = async () => {
    if (!mayPromote(ws, peek)) {
      safeRm(ws, safeRunDir, { recursive: true, force: true });
      return { ok: false, status: 'stopped' };
    }
    // Idempotency check under lock
    if (ledgerHasRunId(ws, primaryScope, peek.runId)) {
      safeRm(ws, safeRunDir, { recursive: true, force: true });
      return { ok: true, status: "duplicate", runId: peek.runId };
    }

    const validation = validateAndRebase(ws, safeRunDir, { addedLinesByBot, hostKey, rejectOnStaleTarget });
    if (!validation.ok) {
      const controlledReason = sanitizeRejectionCode(validation.reason);
      const targetCount = Array.isArray(peek.targets) ? peek.targets.length : 0;
      const opCount = Array.isArray(peek.workspaceOps) ? peek.workspaceOps.length : 0;
      const ledgerRow = {
        promoteId: makePromoteId(now),
        runId: peek.runId,
        passId: peek.passId,
        scopes: peek.scopes,
        primaryScope,
        botId: peek.botId ?? null,
        model: peek.model ?? "",
        cost: peek.cost ?? 0,
        at: now,
        status: validation.status,
        reason: controlledReason,
        summary: buildControlledStatusSummary(validation.status, controlledReason, targetCount, opCount),
        changes: [],
        targets: [],
        workspaceOps: [],
      };
      appendLedgerRow(ws, primaryScope, ledgerRow);
      if (peek.scopes.includes("owner") && primaryScope !== OWNER_SCOPE) {
        appendLedgerRow(ws, OWNER_SCOPE, ledgerRow);
      }
      safeRm(ws, safeRunDir, { recursive: true, force: true });
      ws?.notify?.();
      return { ok: false, status: validation.status, reason: controlledReason, ledgerRow };
    }

    const { manifest, preparedTargets, preparedOps, droppedTargets = [], droppedOps = [] } = validation;
    if (!mayPromote(ws, manifest)) return { ok: false, status: 'stopped' };
    const promoteId = makePromoteId(now);
    const undoRoot = undoDir(ws, primaryScope, promoteId);

    // Step 1: Copy existing live files (`created === false`) into `.undo/<promoteId>/` BEFORE writing `promote.json`.
    for (const item of preparedTargets) {
      if (!item.target.created && item.liveBuf) {
        const backupPath = assertNoSymlinks(ws.dir, join(undoRoot, item.target.path));
        safeWriteAtomic(ws, backupPath, item.liveBuf);
      }
    }
    _faultInject?.("after-undo-backup", { promoteId, runDir: safeRunDir });

    // Pre-compute promoted tokens for workspaceOps so journal + undo share exact values.
    const journalOps = preparedOps.map((op) => ({
      ...op,
      promotedUpdatedAt: nextOpToken(op.expectedUpdatedAt, now),
    }));

    const journalTargets = preparedTargets.map((item) => ({
      scope: item.target.scope,
      storeId: item.meta.storeId ?? null,
      path: item.target.path,
      op: item.target.op,
      created: item.target.created,
      baseHash: item.target.created ? null : item.target.baseHash,
      newHash: item.target.newHash,
      addedIds: item.addedIds,
      patchedUndo: item.patchedUndo,
      promptVisible: item.meta.promptVisible,
      isProfile: Boolean(item.meta.isProfile),
      profileFile: item.meta.profileFile ?? null,
      botId: item.meta.botId ?? null,
    }));

    const changes = preparedTargets.map((item) => {
      const beforeLines = item.liveBuf ? item.liveBuf.toString("utf8").split("\n").filter((l) => l.trim()).length : 0;
      const afterLines = item.finalBuf.toString("utf8").split("\n").filter((l) => l.trim()).length;
      return {
        path: item.target.path,
        op: item.target.op,
        created: item.target.created,
        added: Math.max(0, afterLines - beforeLines),
        removed: Math.max(0, beforeLines - afterLines),
        entryIds: item.addedIds,
        summary: `${item.target.created ? "Created" : "Updated"} ${item.target.path.split("/").pop()}`.slice(0, 140),
      };
    });
    for (const d of droppedTargets) {
      changes.push({ path: d.path, op: d.op, created: false, added: 0, removed: 0, entryIds: [], rebased: "skipped", summary: `Skipped stale ${d.path.split("/").pop()}`.slice(0, 140) });
    }

    // Step 2: Write `promote.json` with `state: "promoting"`.
    const journal = {
      ...(manifest.learningEpoch !== undefined && { learningEpoch: manifest.learningEpoch }),
      promoteId,
      runId: manifest.runId,
      passId: manifest.passId,
      scopes: manifest.scopes,
      primaryScope,
      botId: manifest.botId ?? null,
      model: manifest.model ?? "",
      cost: manifest.cost ?? 0,
      startedAt: manifest.startedAt,
      promotedAt: now,
      summary: manifest.summary || "",
      state: "promoting",
      targets: journalTargets,
      workspaceOps: journalOps,
    };
    const journalPath = assertNoSymlinks(ws.dir, join(safeRunDir, "promote.json"));
    safeWriteAtomic(ws, journalPath, JSON.stringify(journal, null, 2) + "\n");
    _faultInject?.("after-promote-journal", { promoteId, runDir: safeRunDir });
    if (!mayPromote(ws, journal)) {
      safeRm(ws, safeRunDir, { recursive: true, force: true });
      return { ok: false, status: 'stopped' };
    }

    // Step 3: Atomically replace/write each staged target file.
    const briefGoalsRotated = new Set();
    for (let i = 0; i < preparedTargets.length; i++) {
      const item = preparedTargets[i];
      safeWriteAtomic(ws, item.livePath, item.finalBuf);
      if (item.meta.storeId === "S11-brief" && item.meta.goalId) {
        briefGoalsRotated.add(item.meta.goalId);
      }
      _faultInject?.("after-target", { promoteId, runDir: safeRunDir, index: i, path: item.target.path });
    }
    for (const goalId of briefGoalsRotated) {
      try {
        rotateGoalBriefs(ws.dir, goalId);
      } catch { /* best-effort archival rotation after atomic write */ }
    }

    // Step 4: Apply workspaceOps and save workspace state.
    if (journalOps.length > 0) {
      for (const op of journalOps) {
        applyWorkspaceOpMutation(ws, op, manifest.botId, op.patch, op.promotedUpdatedAt);
      }
      ws?.save?.();
      syncSkillWorkspaceOps(ws, journalOps, manifest.botId);
      _faultInject?.("after-workspace-ops", { promoteId, runDir: safeRunDir });
    }

    _faultInject?.("before-ledger", { promoteId, runDir: safeRunDir });

    // Step 5: Append deduped ledger row(s).
    const ledgerRow = {
      promoteId,
      runId: manifest.runId,
      passId: manifest.passId,
      scopes: manifest.scopes,
      primaryScope,
      botId: manifest.botId ?? null,
      model: manifest.model ?? "",
      cost: manifest.cost ?? 0,
      at: now,
      status: "promoted",
      summary: (manifest.summary || summarizeChange(journalTargets, journalOps)).slice(0, 140),
      changes,
      targets: journalTargets,
      workspaceOps: journalOps,
      ...(droppedOps.length > 0 ? { droppedOps } : {}),
    };
    appendLedgerRow(ws, primaryScope, ledgerRow);
    if (manifest.scopes.includes("owner") && primaryScope !== OWNER_SCOPE) {
      appendLedgerRow(ws, OWNER_SCOPE, ledgerRow);
    }

    // Step 6: Mark `promote.json` done, remove run folder, prune `.undo/`, stale sessions.
    journal.state = "done";
    safeWriteAtomic(ws, journalPath, JSON.stringify(journal, null, 2) + "\n");
    _faultInject?.("after-ledger", { promoteId, runDir: safeRunDir });
    safeRm(ws, safeRunDir, { recursive: true, force: true });
    pruneUndoCopies(ws, primaryScope, now);
    staleSessionsForTargets(ws, journalTargets);
    ws?.notify?.();

    return { ok: true, status: "promoted", promoteId, runId: manifest.runId, ledgerRow };
  };

  if (lockAlreadyHeld || !withLock) {
    return runCritical();
  }
  return withLock(lockKeys, runCritical);
}

function summarizeChange(targets, workspaceOps) {
  const parts = [];
  for (const t of targets) parts.push(t.path.split("/").pop());
  for (const op of workspaceOps) parts.push(`${op.kind}:${op.id}`);
  return parts.length ? `Updated ${parts.join(", ")}` : "No changes";
}

// ── Crash Recovery (§7.5) ──

/**
 * Recovers interrupted promotes on startup, sweeps stale staging/quarantine folders.
 * If ANY target or workspaceOp in a `state: "promoting"` folder is invalid or matches neither
 * pre-state nor promoted state, quarantines the folder without touching any live file and writes
 * a controlled `rejected` ledger row with no raw content.
 */
export async function recoverStaging(ws, { withLock, now = Date.now() } = {}) {
  const root = stagingRoot(ws);
  const report = { completed: [], quarantined: [], swept: [] };
  if (!existsSync(root)) return report;

  // Sweep quarantine folders older than 14 days
  const qRoot = quarantineRoot(ws);
  if (existsSync(qRoot)) {
    for (const d of readdirSync(qRoot, { withFileTypes: true })) {
      if (d.isSymbolicLink() || !d.isDirectory() || !SAFE_ID_RE.test(d.name)) continue;
      const p = assertNoSymlinks(ws.dir, join(qRoot, d.name));
      if (now - statSync(p).mtimeMs > QUARANTINE_TTL_MS) {
        safeRm(ws, p, { recursive: true, force: true });
        report.swept.push(p);
      }
    }
  }

  for (const passEntry of readdirSync(root, { withFileTypes: true })) {
    if (passEntry.isSymbolicLink() || !passEntry.isDirectory() || passEntry.name === "quarantine") continue;
    if (!PASS_ID_RE.test(passEntry.name)) continue;
    const passDir = assertNoSymlinks(ws.dir, join(root, passEntry.name));
    for (const runEntry of readdirSync(passDir, { withFileTypes: true })) {
      if (runEntry.isSymbolicLink() || !runEntry.isDirectory()) continue;
      if (!SAFE_ID_RE.test(runEntry.name)) continue;
      const runDir = assertNoSymlinks(ws.dir, join(passDir, runEntry.name));
      const journalPath = join(runDir, "promote.json");

      // Leftover staging folders without promote.json are deleted.
      if (!existsSync(journalPath)) {
        safeRm(ws, runDir, { recursive: true, force: true });
        report.swept.push(runDir);
        continue;
      }

      let journal;
      try {
        assertNoSymlinks(ws.dir, journalPath);
        journal = JSON.parse(readFileSync(journalPath, "utf8"));
      } catch {
        safeRm(ws, runDir, { recursive: true, force: true });
        report.swept.push(runDir);
        continue;
      }

      // Validate all journal identifiers before constructing any lock key, backup, ledger, or quarantine path.
      let validJournal = true;
      let primaryScope = OWNER_SCOPE;
      try {
        assertPassId(journal.passId);
        assertSafeId(journal.runId, "runId");
        assertSafeId(journal.promoteId, "promoteId");
        if (!Array.isArray(journal.scopes) || journal.scopes.length === 0 || !journal.scopes.every((s) => s === "bot" || s === "owner")) {
          validJournal = false;
        }
        if (journal.botId !== null && journal.botId !== undefined) {
          if (typeof journal.botId !== "string" || !BOT_ID_RE.test(journal.botId)) validJournal = false;
        }
        if (journal.scopes?.includes("bot") && (!journal.botId || !BOT_ID_RE.test(journal.botId))) {
          validJournal = false;
        }
        primaryScope = assertValidScope(journal.primaryScope ?? (journal.botId || OWNER_SCOPE));
      } catch {
        validJournal = false;
      }

      if (!validJournal) {
        const safeQName = makePromoteId(now);
        safeMkdir(ws, qRoot);
        const dest = assertNoSymlinks(ws.dir, join(qRoot, safeQName));
        if (existsSync(dest)) safeRm(ws, dest, { recursive: true, force: true });
        safeRename(ws, runDir, dest);
        const row = {
          promoteId: safeQName,
          runId: runEntry.name,
          passId: passEntry.name,
          scopes: ["owner"],
          primaryScope: OWNER_SCOPE,
          botId: null,
          model: "",
          cost: 0,
          at: now,
          status: "rejected",
          reason: "recovery: invalid-journal",
          summary: buildControlledStatusSummary("quarantined", "recovery: invalid-journal", 0, 0),
          changes: [],
          targets: [],
          workspaceOps: [],
        };
        appendLedgerRow(ws, OWNER_SCOPE, row);
        report.quarantined.push(safeQName);
        continue;
      }

      const lockKeys = [];
      if (journal.scopes.includes("bot") && journal.botId) lockKeys.push(`bot:${journal.botId}`);
      lockKeys.sort();
      if (journal.scopes.includes("owner")) lockKeys.push("owner");

      const recoverOne = async () => {
        if (journal.state === "done") {
          const ledgerRow = {
            promoteId: journal.promoteId,
            runId: journal.runId,
            passId: journal.passId,
            scopes: journal.scopes,
            primaryScope,
            botId: journal.botId ?? null,
            model: journal.model ?? "",
            cost: journal.cost ?? 0,
            at: journal.promotedAt ?? now,
            status: "promoted",
            summary: (journal.summary || summarizeChange(journal.targets ?? [], journal.workspaceOps ?? [])).slice(0, 140),
            targets: journal.targets ?? [],
            workspaceOps: journal.workspaceOps ?? [],
          };
          appendLedgerRow(ws, primaryScope, ledgerRow);
          if (journal.scopes.includes("owner") && primaryScope !== OWNER_SCOPE) {
            appendLedgerRow(ws, OWNER_SCOPE, ledgerRow);
          }
          safeRm(ws, runDir, { recursive: true, force: true });
          report.completed.push(journal.promoteId);
          return;
        }

        if (journal.state !== "promoting") {
          if (now - statSync(runDir).mtimeMs > STAGING_TTL_MS) {
            safeRm(ws, runDir, { recursive: true, force: true });
            report.swept.push(runDir);
          }
          return;
        }

        const targetCount = Array.isArray(journal.targets) ? journal.targets.length : 0;
        const opCount = Array.isArray(journal.workspaceOps) ? journal.workspaceOps.length : 0;

        const quarantine = (code) => {
          const controlledReason = sanitizeRejectionCode(code);
          safeMkdir(ws, qRoot);
          const destName = SAFE_ID_RE.test(journal.promoteId) ? journal.promoteId : runEntry.name;
          const dest = assertNoSymlinks(ws.dir, join(qRoot, destName));
          if (existsSync(dest)) safeRm(ws, dest, { recursive: true, force: true });
          safeRename(ws, runDir, dest);
          const row = {
            promoteId: journal.promoteId,
            runId: journal.runId,
            passId: journal.passId,
            scopes: journal.scopes,
            primaryScope,
            botId: journal.botId ?? null,
            model: journal.model ?? "",
            cost: journal.cost ?? 0,
            at: now,
            status: "rejected",
            reason: controlledReason,
            summary: buildControlledStatusSummary("quarantined", controlledReason, targetCount, opCount),
            changes: [],
            targets: [],
            workspaceOps: [],
          };
          appendLedgerRow(ws, primaryScope, row);
          if (journal.scopes.includes("owner") && primaryScope !== OWNER_SCOPE) {
            appendLedgerRow(ws, OWNER_SCOPE, row);
          }
          report.quarantined.push(journal.promoteId);
        };

        if (!Array.isArray(journal.targets) || !Array.isArray(journal.workspaceOps)) {
          quarantine("recovery: invalid-journal");
          return;
        }

        // Pre-validate ALL targets, pending staged copies, and workspaceOps BEFORE writing anything.
        const plan = [];
        for (const t of journal.targets) {
          if (!isPlainObject(t) || typeof t.path !== "string") {
            quarantine("recovery: invalid-target");
            return;
          }
          const meta = classifyTarget(t.path, { scopes: journal.scopes, botId: journal.botId });
          if (!meta.ok) {
            quarantine("recovery: invalid-target");
            return;
          }
          let livePath;
          try {
            livePath = resolveDataPath(ws, t.path).full;
          } catch {
            quarantine("recovery: unsafe-target-path");
            return;
          }
          const liveBuf = readBytesOrNull(livePath, ws);
          const liveHash = liveBuf ? sha256(liveBuf) : null;
          const expectedPre = t.created ? null : t.baseHash;
          const expectedPost = t.newHash;

          if (liveHash !== expectedPre && liveHash !== expectedPost) {
            quarantine("recovery: diverged");
            return;
          }
          const needsWrite = liveHash !== expectedPost;
          let stagedBuf = null;
          if (needsWrite) {
            let stagedFile;
            try {
              stagedFile = assertNoSymlinks(ws.dir, join(runDir, "files", t.path));
            } catch {
              quarantine("recovery: unsafe-staged-path");
              return;
            }
            stagedBuf = readBytesOrNull(stagedFile, ws);
            if (!stagedBuf || sha256(stagedBuf) !== t.newHash) {
              quarantine("recovery: missing-staged-copy");
              return;
            }
          }
          plan.push({ t, livePath, liveBuf, stagedBuf, needsWrite });
        }

        const opPlan = [];
        for (const op of journal.workspaceOps) {
          const patchCheck = validateWorkspaceOp(ws, op, {
            botId: journal.botId,
            scopes: journal.scopes,
            mode: "patch",
            requireTarget: false,
          });
          if (!patchCheck.ok) {
            quarantine("recovery: invalid-workspace-op");
            return;
          }
          const invCheck = validateWorkspaceOp(ws, op, {
            botId: journal.botId,
            scopes: journal.scopes,
            mode: "inverse",
            requireTarget: false,
          });
          if (!invCheck.ok) {
            quarantine("recovery: invalid-workspace-op");
            return;
          }
          const cur = patchCheck.current;
          if (patchCheck.missing || !cur?.exists || (cur.token !== op.expectedUpdatedAt && cur.token !== op.promotedUpdatedAt)) {
            quarantine("recovery: workspace-op-diverged");
            return;
          }
          const needsApply = cur.token === op.expectedUpdatedAt;
          if (needsApply && op.kind === "board-retire" && cur.item?.status !== "open") {
            quarantine("recovery: workspace-op-diverged");
            return;
          }
          opPlan.push({ op, needsApply });
        }

        if (!mayPromote(ws, journal) && (plan.some(s => s.needsWrite) || opPlan.some(s => s.needsApply))) {
          quarantine('recovery: learning-disabled');
          return;
        }
        // Backfill missing .undo/<promoteId>/<path> backups for pending pre-existing files before writing (§7.5).
        const undoRoot = undoDir(ws, primaryScope, journal.promoteId);
        for (const step of plan) {
          if (step.needsWrite && !step.t.created && step.liveBuf) {
            const backupPath = assertNoSymlinks(ws.dir, join(undoRoot, step.t.path));
            if (!existsSync(backupPath)) {
              safeWriteAtomic(ws, backupPath, step.liveBuf);
            }
          }
        }

        // Complete any unwritten targets from the pre-validated staged copies.
        for (const step of plan) {
          if (!step.needsWrite) continue;
          safeWriteAtomic(ws, step.livePath, step.stagedBuf);
        }

        // Complete any workspaceOps still matching expectedUpdatedAt.
        let opsChanged = false;
        for (const { op, needsApply } of opPlan) {
          if (!needsApply) continue;
          applyWorkspaceOpMutation(ws, op, journal.botId, op.patch, op.promotedUpdatedAt);
          opsChanged = true;
        }
        if (opsChanged) {
          ws?.save?.();
          syncSkillWorkspaceOps(ws, journal.workspaceOps, journal.botId);
        }

        const ledgerRow = {
          promoteId: journal.promoteId,
          runId: journal.runId,
          passId: journal.passId,
          scopes: journal.scopes,
          primaryScope,
          botId: journal.botId ?? null,
          model: journal.model ?? "",
          cost: journal.cost ?? 0,
          at: journal.promotedAt ?? now,
          status: "promoted",
          recovered: true,
          summary: (journal.summary || summarizeChange(journal.targets, journal.workspaceOps)).slice(0, 140),
          targets: journal.targets,
          workspaceOps: journal.workspaceOps,
        };
        appendLedgerRow(ws, primaryScope, ledgerRow);
        if (journal.scopes.includes("owner") && primaryScope !== OWNER_SCOPE) {
          appendLedgerRow(ws, OWNER_SCOPE, ledgerRow);
        }
        journal.state = "done";
        safeWriteAtomic(ws, journalPath, JSON.stringify(journal, null, 2) + "\n");
        safeRm(ws, runDir, { recursive: true, force: true });
        pruneUndoCopies(ws, primaryScope, now);
        staleSessionsForTargets(ws, journal.targets);
        report.completed.push(journal.promoteId);
      };

      if (withLock) await withLock(lockKeys, recoverOne);
      else await recoverOne();
    }
  }

  return report;
}

// ── Undo (§7.5) ──

/**
 * Undoes a promoted upkeep change by `promoteId`.
 * - JSONL: appends tombstones (`reason: "undone"`) for added entries and clears `supersededBy` links set by that promote,
 *   while preserving every erased tombstone verbatim and refusing to resurrect any erased text across stores.
 * - Markdown/JSON: removes if `created: true`, else restores `.undo/<promoteId>/` copy ONLY when live hash matches `newHash`
 *   and restoring does not re-introduce erased content.
 * - workspaceOps: validates shape/ownership/inverse fields and applies `inverse` ONLY when current token matches `promotedUpdatedAt`.
 */
export async function undoPromote(ws, { scope, promoteId, withLock, hostKey = "", now = Date.now() } = {}) {
  if (!promoteId || typeof promoteId !== "string" || !SAFE_ID_RE.test(promoteId)) {
    throw new Error("Give a valid promoteId to undo.");
  }
  const searchScope = assertValidScope(scope || OWNER_SCOPE);
  const rows = readLedger(ws, searchScope, { limit: 0, includeRotated: true });
  const targetRow = rows.find((r) => r.promoteId === promoteId && r.status === "promoted");
  if (!targetRow) {
    throw new Error("That upkeep run was not found.");
  }
  const primaryScope = assertValidScope(targetRow.primaryScope ?? searchScope);
  const primaryRows = primaryScope === searchScope ? rows : readLedger(ws, primaryScope, { limit: 0, includeRotated: true });
  if (primaryRows.some((r) => r.status === "undone" && r.undonePromoteId === promoteId)) {
    throw new Error("That upkeep run was already undone.");
  }

  const lockKeys = [];
  if (targetRow.scopes?.includes("bot") && targetRow.botId) lockKeys.push(`bot:${targetRow.botId}`);
  lockKeys.sort();
  if (targetRow.scopes?.includes("owner")) lockKeys.push("owner");

  const runUndo = async () => {
    // Re-check under lock
    const freshRows = readLedger(ws, primaryScope, { limit: 0, includeRotated: true });
    if (freshRows.some((r) => r.status === "undone" && r.undonePromoteId === promoteId)) {
      throw new Error("That upkeep run was already undone.");
    }

    const undoRoot = undoDir(ws, primaryScope, promoteId);
    const hostKeys = eraseKeysFor(ws, hostKey);
    const globalErasedHashes = collectAllErasedHashes(ws, hostKey);

    // Pre-flight check on ALL targets and workspaceOps BEFORE mutating anything.
    const preflightTargets = [];
    for (const t of targetRow.targets ?? []) {
      const { full: livePath } = resolveDataPath(ws, t.path);
      const liveBuf = readBytesOrNull(livePath, ws);
      let backupBytes = null;
      if (t.op === "replace") {
        const liveHash = liveBuf ? sha256(liveBuf) : null;
        if (liveHash !== t.newHash) {
          throw new Error("A later change touched this file. Undo that first.");
        }
        if (!t.created) {
          const backupPath = assertNoSymlinks(ws.dir, join(undoRoot, t.path));
          if (!existsSync(backupPath)) {
            throw new Error("Undo copy is no longer available for this file.");
          }
          backupBytes = readFileSync(backupPath);
          // Enforce erase invariant on Markdown and alignment state.json replace undo before mutating any file.
          if (t.path.endsWith(".md") && globalErasedHashes.size > 0) {
            const liveLineSet = new Set(
              (liveBuf ? liveBuf.toString("utf8") : "").split("\n").map((l) => l.trim()).filter(Boolean),
            );
            for (const line of backupBytes.toString("utf8").split("\n")) {
              const trimmed = line.trim();
              if (!trimmed || liveLineSet.has(trimmed)) continue;
              const stripped = trimmed.replace(/^[-*]\s+/, "").trim();
              if (textMatchesErased(trimmed, globalErasedHashes, hostKeys) || (stripped && textMatchesErased(stripped, globalErasedHashes, hostKeys))) {
                throw new Error("Cannot restore erased content.");
              }
            }
          } else if (t.path.endsWith("/alignment/state.json") && globalErasedHashes.size > 0) {
            try {
              const parsed = JSON.parse(backupBytes.toString("utf8"));
              for (const item of parsed?.items ?? []) {
                if (!item || item.tombstone) continue;
                const declaredHash = typeof item.textHash === "string" && item.textHash ? item.textHash : null;
                const computedHash = typeof item.text === "string" && item.text ? continuityTextHash(item.text, hostKey) : null;
                if ((declaredHash && globalErasedHashes.has(declaredHash)) || (computedHash && globalErasedHashes.has(computedHash))) {
                  throw new Error("Cannot restore erased content.");
                }
              }
            } catch (err) {
              if (err?.message === "Cannot restore erased content.") throw err;
            }
          }
        }
      }
      preflightTargets.push({ t, livePath, liveBuf, backupBytes });
    }

    const activeSkillDeltas = new Map();
    for (const op of targetRow.workspaceOps ?? []) {
      const check = validateWorkspaceOp(ws, op, {
        botId: targetRow.botId,
        scopes: targetRow.scopes,
        mode: "inverse",
        requireTarget: true,
      });
      if (!check.ok) {
        throw new Error(`Invalid workspace undo operation (${check.reason}).`);
      }
      if (!check.current?.exists || check.current.token !== op.promotedUpdatedAt) {
        throw new Error("A later change touched this item. Undo that first.");
      }
      if (op.kind === "skill-measure" && Object.prototype.hasOwnProperty.call(op.inverse ?? {}, "measure")) {
        const wasActive = !isRetiredLearnedSkill(check.current.skill);
        const willBeActive = op.inverse.measure?.status !== "retired";
        const delta = (willBeActive ? 1 : 0) - (wasActive ? 1 : 0);
        if (delta !== 0 && check.current.bot?.id) {
          activeSkillDeltas.set(check.current.bot.id, (activeSkillDeltas.get(check.current.bot.id) ?? 0) + delta);
        }
      }
    }
    for (const [skillBotId, delta] of activeSkillDeltas) {
      if (delta <= 0) continue;
      const bot = (ws?.state?.bots ?? []).find((b) => b.id === skillBotId);
      if (bot && activeLearnedSkills(bot).length + delta > MAX_ACTIVE_LEARNED_SKILLS) {
        throw new Error("Restoring these learned skills would exceed the 20 active learned-skill limit.");
      }
    }

    // Apply undo to targets.
    for (const { t, livePath, liveBuf, backupBytes } of preflightTargets) {
      if (t.op === "replace") {
        const isJsonlFile = t.path.endsWith(".jsonl");
        const liveParsed = isJsonlFile && liveBuf ? parseJsonlRecords(liveBuf.toString("utf8")) : null;
        const liveErased = liveParsed?.ok ? liveParsed.records.filter((r) => r?.tombstone?.reason === "erased") : [];

        if (t.created) {
          if (liveErased.length > 0) {
            safeWriteAtomic(ws, livePath, serializeJsonl(liveErased));
          } else {
            safeRm(ws, livePath, { force: true });
          }
        } else if (isJsonlFile) {
          const backupParsed = parseJsonlRecords(backupBytes.toString("utf8"));
          if (backupParsed.ok) {
            // Preserve live erased tombstones verbatim and never resurrect any erased text hash from backup.
            const merged = [];
            for (const r of backupParsed.records) {
              const copy = structuredClone(r);
              if (!copy?.tombstone && globalErasedHashes.size > 0) {
                const declaredHash = typeof copy.textHash === "string" && copy.textHash ? copy.textHash : null;
                if ((declaredHash && globalErasedHashes.has(declaredHash)) || textMatchesErased(copy.text, globalErasedHashes, hostKeys)) {
                  continue;
                }
              }
              merged.push(copy);
            }
            for (const erased of liveErased) {
              if (merged.some((r) => isDeepStrictEqual(r, erased))) continue;
              const byIdIdx = erased.id ? merged.findIndex((r) => r?.id === erased.id) : -1;
              if (byIdIdx >= 0) merged[byIdIdx] = structuredClone(erased);
              else merged.push(structuredClone(erased));
            }
            safeWriteAtomic(ws, livePath, serializeJsonl(merged));
          } else {
            safeWriteAtomic(ws, livePath, backupBytes);
          }
        } else {
          safeWriteAtomic(ws, livePath, backupBytes);
        }
      } else if (t.op === "jsonl-append" || t.op === "jsonl-patch") {
        if (!liveBuf) continue;
        const parsed = parseJsonlRecords(liveBuf.toString("utf8"));
        if (!parsed.ok) continue;
        const addedSet = new Set(t.addedIds ?? []);
        const patchedMap = new Map((t.patchedUndo ?? []).map((p) => [p.id, p]));
        const next = parsed.records.map((rec) => {
          if (rec?.tombstone?.reason === "erased") return rec;
          if (rec?.id && addedSet.has(rec.id)) {
            return {
              ...rec,
              updatedAt: now,
              tombstone: { at: now, by: "owner", reason: "undone" },
            };
          }
          if (rec?.id && patchedMap.has(rec.id)) {
            const p = patchedMap.get(rec.id);
            const copy = structuredClone(rec);
            for (const [k, appliedVal] of Object.entries(p.appliedFields ?? {})) {
              if (JSON.stringify(copy[k]) === JSON.stringify(appliedVal)) {
                if (Object.prototype.hasOwnProperty.call(p.prevFields ?? {}, k)) {
                  copy[k] = structuredClone(p.prevFields[k]);
                } else {
                  delete copy[k];
                }
              }
            }
            // Refuse to restore erased text if reverting a patch would resurrect an erased hash.
            if (!copy.tombstone && globalErasedHashes.size > 0) {
              const declaredHash = typeof copy.textHash === "string" && copy.textHash ? copy.textHash : null;
              if ((declaredHash && globalErasedHashes.has(declaredHash)) || textMatchesErased(copy.text, globalErasedHashes, hostKeys)) {
                return rec;
              }
            }
            copy.updatedAt = now;
            return copy;
          }
          // Also clear supersededBy pointing at any entry added by this promote unless its text was erased.
          if (rec?.supersededBy && addedSet.has(rec.supersededBy)) {
            const declaredHash = typeof rec.textHash === "string" && rec.textHash ? rec.textHash : null;
            if ((declaredHash && globalErasedHashes.has(declaredHash)) || textMatchesErased(rec.text, globalErasedHashes, hostKeys)) {
              return rec;
            }
            const copy = structuredClone(rec);
            delete copy.supersededBy;
            copy.updatedAt = now;
            return copy;
          }
          return rec;
        });

        const hasLive = next.some((r) => !r.tombstone);
        const hasErased = next.some((r) => r?.tombstone?.reason === "erased");
        if (t.created && !hasLive && !hasErased) {
          safeRm(ws, livePath, { force: true });
        } else {
          safeWriteAtomic(ws, livePath, serializeJsonl(next));
        }
      }
    }

    // Apply inverse workspaceOps.
    if ((targetRow.workspaceOps ?? []).length > 0) {
      for (const op of targetRow.workspaceOps) {
        applyWorkspaceOpMutation(ws, op, targetRow.botId, op.inverse, op.expectedUpdatedAt);
      }
      ws?.save?.();
      syncSkillWorkspaceOps(ws, targetRow.workspaceOps, targetRow.botId);
    }

    const undoRow = {
      promoteId: `undo_${promoteId}`,
      undonePromoteId: promoteId,
      runId: targetRow.runId,
      passId: targetRow.passId,
      scopes: targetRow.scopes,
      primaryScope,
      botId: targetRow.botId ?? null,
      at: now,
      status: "undone",
      summary: `Undid ${targetRow.passId}: ${targetRow.summary ?? ""}`.trim(),
      targets: targetRow.targets ?? [],
      workspaceOps: targetRow.workspaceOps ?? [],
    };
    appendLedgerRow(ws, primaryScope, undoRow);
    if (targetRow.scopes?.includes("owner") && primaryScope !== OWNER_SCOPE) {
      appendLedgerRow(ws, OWNER_SCOPE, undoRow);
    }

    staleSessionsForTargets(ws, targetRow.targets ?? [], { undo: true });
    ws?.notify?.();
    return { ok: true, status: "undone", promoteId, undoRow };
  };

  if (withLock) return withLock(lockKeys, runUndo);
  return runUndo();
}
