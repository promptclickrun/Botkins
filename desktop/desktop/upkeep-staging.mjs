// Upkeep staging, validator, rebase, atomic promote, crash recovery, ledger, and undo.
// Contract: docs/personal-continuity-spec.md (§3.2, §4, §6, §7.4, §7.5).
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeAtomic } from "./atomic-write.mjs";
import {
  BOT_ID_RE,
  continuityGuard,
  continuityTextHash,
  ENTRY_MAX,
  normalizeContinuityText,
  OWNER_SCOPE,
  STORE_CAPS,
  validateEntrySchema,
} from "./continuity-guard.mjs";
import { BUDGET, unattendedWrite } from "./hill-climber.mjs";
import { MEMORY_MAX } from "./memory.mjs";

const STAGING_TTL_MS = 24 * 60 * 60 * 1000;
const QUARANTINE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const UNDO_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const UNDO_MAX_PER_SCOPE = 50;
const BANK_FILES = ["world.jsonl", "experience.jsonl", "opinion.jsonl", "rule.jsonl", "reflection.jsonl"];
const WORKSPACE_OP_KINDS = new Set(["board-retire", "board-goal-progress", "skill-measure", "skill-retire-propose"]);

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
  return join(ws.dir, "upkeep", "staging");
}

export function quarantineRoot(ws) {
  return join(ws.dir, "upkeep", "staging", "quarantine");
}

export function ledgerFile(ws, scope, rotated = false) {
  const safeScope = scope === OWNER_SCOPE ? OWNER_SCOPE : scope;
  return join(ws.dir, "memory", safeScope, rotated ? "upkeep.1.jsonl" : "upkeep.jsonl");
}

export function undoDir(ws, scope, promoteId) {
  return join(ws.dir, "memory", scope, ".undo", promoteId);
}

/** Validates that a `<data>`-relative path is clean and stays inside `ws.dir`. */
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
  return { clean, full };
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
    const err = checkOwner();
    if (err) return err;
    const sub = m[2];
    if (sub === "GOAL.md") {
      return { ok: true, storeId: "S11-goal", scope: "goals", goalId: m[1], isMarkdown: true, maxBytes: STORE_CAPS.goalMdBytes, promptVisible: false, forbidSensitive: false, allowToolSource: false };
    }
    if (sub === "progress.jsonl") {
      return { ok: true, storeId: "S11-progress", scope: "goals", goalId: m[1], isJsonl: true, maxBytes: STORE_CAPS.goalProgressBytes, maxEntries: STORE_CAPS.goalProgressEntries, promptVisible: false, forbidSensitive: false, allowToolSource: true };
    }
    if (sub === "study.json") {
      return { ok: true, storeId: "S11-study", scope: "goals", goalId: m[1], isJson: true, maxBytes: STORE_CAPS.goalStudyBytes, promptVisible: false, forbidSensitive: false, allowToolSource: false };
    }
    return { ok: true, storeId: "S11-brief", scope: "goals", goalId: m[1], isMarkdown: true, maxBytes: STORE_CAPS.goalBriefBytes, promptVisible: false, forbidSensitive: false, allowToolSource: false };
  }
  // S17: files/<botId>/(AGENTS|USER|TOOLS|PROACTIVE_PREFERENCES).md (never IDENTITY.md)
  if ((m = /^files\/([\w-]{1,80})\/(AGENTS\.md|USER\.md|TOOLS\.md|PROACTIVE_PREFERENCES\.md|IDENTITY\.md)$/.exec(clean))) {
    if (m[2] === "IDENTITY.md") return { ok: false, reason: "identity-readonly" };
    const err = checkBot(m[1]);
    if (err) return err;
    return {
      ok: true, storeId: "S17", scope: "bot", botId: m[1], isProfile: true, profileFile: m[2], isMarkdown: true,
      maxBytes: STORE_CAPS.profileBytes, promptVisible: true, forbidSensitive: true, allowToolSource: false,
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
  // S19: memory/@owner/feed-taste.md
  if (clean === "memory/@owner/feed-taste.md") {
    const err = checkOwner();
    if (err) return err;
    return {
      ok: true, storeId: "S19", scope: "owner", isMarkdown: true,
      maxBytes: STORE_CAPS.feedTasteBytes, promptVisible: true, forbidSensitive: true, allowToolSource: false,
    };
  }
  // S20: memory/@owner/goal-leads.jsonl
  if (clean === "memory/@owner/goal-leads.jsonl") {
    const err = checkOwner();
    if (err) return err;
    return {
      ok: true, storeId: "S20", scope: "owner", isJsonl: true,
      maxBytes: STORE_CAPS.goalLeadsBytes, maxEntries: STORE_CAPS.goalLeadsEntries,
      promptVisible: false, forbidSensitive: false, allowToolSource: false,
    };
  }
  return { ok: false, reason: "disallowed-target-path" };
}

function readBytesOrNull(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    if (!lstatSync(filePath).isFile()) return null;
    return readFileSync(filePath);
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
    const p = join(dir, entry.name);
    if (entry.isDirectory()) total += dirByteSize(p);
    else if (entry.isFile()) total += statSync(p).size;
  }
  return total;
}

/** Applies structured jsonl `ops` ({ append, patch }) onto live JSONL records, returning replayed records + undo metadata. */
function applyJsonlOps(liveRecords, ops, { hostKey = "", rebase = false } = {}) {
  const next = liveRecords.map((r) => structuredClone(r));
  const byId = new Map();
  const legacyKeys = new Set();
  const erasedHashes = new Set();

  for (let i = 0; i < next.length; i++) {
    const r = next[i];
    if (r?.id) byId.set(r.id, i);
    if (r?.legacyKey) legacyKeys.add(r.legacyKey);
    if (r?.tombstone?.reason === "erased") {
      if (r.textHash) erasedHashes.add(r.textHash);
      if (typeof r.text === "string" && r.text) erasedHashes.add(continuityTextHash(r.text, hostKey));
    }
  }

  const addedIds = [];
  const patchedUndo = [];
  const touchedIndices = new Set();

  for (const patch of ops?.patch ?? []) {
    if (!patch || typeof patch.id !== "string" || !patch.set || typeof patch.set !== "object") continue;
    const idx = byId.get(patch.id);
    if (idx === undefined) {
      if (rebase) continue;
      return { ok: false, reason: `patch-target-missing:${patch.id}` };
    }
    const existing = next[idx];
    if (existing?.tombstone) {
      if (rebase) continue;
      return { ok: false, reason: `patch-target-tombstoned:${patch.id}` };
    }
    if (existing?.supersededBy && rebase) {
      continue;
    }
    const prevFields = {};
    const appliedFields = {};
    for (const [k, v] of Object.entries(patch.set)) {
      if (k === "id" || k === "v" || k === "createdAt") continue;
      if (Object.prototype.hasOwnProperty.call(existing, k) && existing[k] !== undefined) {
        prevFields[k] = structuredClone(existing[k]);
      }
      if (v === undefined) delete existing[k];
      else existing[k] = structuredClone(v);
      appliedFields[k] = structuredClone(v);
    }
    patchedUndo.push({ id: patch.id, prevFields, appliedFields });
    touchedIndices.add(idx);
  }

  for (const rawEntry of ops?.append ?? []) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const entry = structuredClone(rawEntry);
    if (entry.id && byId.has(entry.id)) {
      if (rebase) continue;
      return { ok: false, reason: `duplicate-entry-id:${entry.id}` };
    }
    if (entry.legacyKey && legacyKeys.has(entry.legacyKey)) {
      if (rebase) continue;
      return { ok: false, reason: `duplicate-legacy-key:${entry.legacyKey}` };
    }
    const declaredHash = typeof entry.textHash === "string" && entry.textHash ? entry.textHash : null;
    const computedHash = typeof entry.text === "string" && entry.text ? continuityTextHash(entry.text, hostKey) : null;
    if ((declaredHash && erasedHashes.has(declaredHash)) || (computedHash && erasedHashes.has(computedHash))) {
      if (rebase) continue;
      return { ok: false, reason: `erased-text-blocked:${entry.id ?? ""}` };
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

/** Reads all existing live JSONL entry ids across memory stores so `derived` sources can be verified. */
function collectLiveEntryIds(ws, botId) {
  const ids = new Set();
  const scanFile = (filePath) => {
    const buf = readBytesOrNull(filePath);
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
    if (!existsSync(dirPath)) return;
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) scanFile(join(dirPath, entry.name));
    }
  };
  scanDir(join(ws.dir, "memory", OWNER_SCOPE, "bank"));
  scanDir(join(ws.dir, "memory", OWNER_SCOPE, "people"));
  scanDir(join(ws.dir, "memory", OWNER_SCOPE, "groups"));
  scanFile(join(ws.dir, "memory", OWNER_SCOPE, "goal-leads.jsonl"));
  if (botId) {
    scanDir(join(ws.dir, "memory", botId, "daily"));
    scanFile(join(ws.dir, "memory", botId, "alignment", "repairs.jsonl"));
    scanFile(join(ws.dir, "memory", botId, "traces.jsonl"));
  }
  const goalsDir = join(ws.dir, "goals");
  if (existsSync(goalsDir)) {
    for (const g of readdirSync(goalsDir, { withFileTypes: true })) {
      if (g.isDirectory()) scanFile(join(goalsDir, g.name, "progress.jsonl"));
    }
  }
  return ids;
}

/** Reads S3 owner bank entries for `bank-curate` MEMORY.md demotion checks (§7.4 rule 4). */
function readOwnerBankEntries(ws) {
  const entries = [];
  const dir = join(ws.dir, "memory", OWNER_SCOPE, "bank");
  if (!existsSync(dir)) return entries;
  for (const file of BANK_FILES) {
    const buf = readBytesOrNull(join(dir, file));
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
function canBankCurateDemote(line, liveMemoryLength, bankEntries, hostKey = "") {
  const norm = normalizeContinuityText(line);
  if (!norm) return true;
  const hash = continuityTextHash(line, hostKey);
  const matching = bankEntries.filter((e) => {
    if (!e || e.tombstone) return false;
    if (typeof e.text === "string" && normalizeContinuityText(e.text) === norm) return true;
    if (e.textHash && e.textHash === hash) return true;
    return false;
  });
  if (matching.length === 0) return false;
  const overThreshold = liveMemoryLength > MEMORY_MAX * 0.8;
  return matching.some((e) => Boolean(e.supersededBy) || overThreshold);
}

// ── Workspace ops helpers (§7.4 / §7.5) ──

function readWorkspaceOpToken(ws, op, botId) {
  if (op.kind === "board-retire" || op.kind === "board-goal-progress") {
    const item = (ws?.state?.board ?? []).find((i) => i.id === op.id);
    if (!item) return { exists: false };
    return { exists: true, token: item.updatedAt, item };
  }
  if (op.kind === "skill-measure" || op.kind === "skill-retire-propose") {
    const targetBotId = op.botId ?? botId;
    const bot = (ws?.state?.bots ?? []).find((b) => b.id === targetBotId);
    const skill = (bot?.learnedSkills ?? []).find((s) => s.name === op.id);
    if (!skill) return { exists: false };
    return { exists: true, token: skill.updatedAt ?? skill.at, skill, bot };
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
      if (k === "id" || k === "createdAt") continue;
      if (v === undefined) delete item[k];
      else item[k] = structuredClone(v);
    }
    item.updatedAt = nextToken;
    ws.spaces?.touch?.(item.spaceId, typeof nextToken === "number" ? nextToken : Date.now());
    return true;
  }
  if (op.kind === "skill-measure" || op.kind === "skill-retire-propose") {
    const targetBotId = op.botId ?? botId;
    const bot = (ws?.state?.bots ?? []).find((b) => b.id === targetBotId);
    const skill = (bot?.learnedSkills ?? []).find((s) => s.name === op.id);
    if (!skill) return false;
    for (const [k, v] of Object.entries(patch ?? {})) {
      if (k === "name") continue;
      if (v === undefined) delete skill[k];
      else skill[k] = structuredClone(v);
    }
    skill.updatedAt = nextToken;
    return true;
  }
  return false;
}

// ── Ledger (§3.2 S13, §7.5) ──

/** Reads upkeep ledger rows from `memory/<scope>/upkeep.jsonl` (newest first). */
export function readLedger(ws, scope, { limit = 50, includeRotated = false } = {}) {
  const files = includeRotated ? [ledgerFile(ws, scope, true), ledgerFile(ws, scope, false)] : [ledgerFile(ws, scope, false)];
  const rows = [];
  for (const f of files) {
    const buf = readBytesOrNull(f);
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
  mkdirSync(dirname(file), { recursive: true });
  const existing = readLedger(ws, scope, { limit: 0, includeRotated: false });
  if (row.promoteId && existing.some((r) => r.promoteId === row.promoteId && r.status === row.status)) {
    return false;
  }
  const line = JSON.stringify(row) + "\n";
  const currentBytes = existsSync(file) ? statSync(file).size : 0;
  if (currentBytes + Buffer.byteLength(line) > STORE_CAPS.ledgerBytes) {
    const rotated = ledgerFile(ws, scope, true);
    rmSync(rotated, { force: true });
    if (existsSync(file)) renameSync(file, rotated);
    writeAtomic(file, line);
  } else {
    const prev = existsSync(file) ? readFileSync(file, "utf8") : "";
    writeAtomic(file, prev + line);
  }
  return true;
}

function pruneUndoCopies(ws, scope, now = Date.now()) {
  const root = join(ws.dir, "memory", scope, ".undo");
  if (!existsSync(root)) return;
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const p = join(root, d.name);
      return { name: d.name, path: p, mtime: statSync(p).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  for (let i = 0; i < dirs.length; i++) {
    if (i >= UNDO_MAX_PER_SCOPE || now - dirs[i].mtime > UNDO_TTL_MS) {
      rmSync(dirs[i].path, { recursive: true, force: true });
    }
  }
}

// ── Staging (§7.4) ──

/**
 * Stages a candidate ChangeSet into `<data>/upkeep/staging/<passId>/<runId>/`.
 * Accepts `targets` with either `content` (string/Buffer) for `replace`, or `ops` (`{ append, patch }`)
 * for `jsonl-append`/`jsonl-patch` (optionally also supplying `content`).
 */
export function stageChangeSet(ws, changeSet, { hostKey = "" } = {}) {
  if (!changeSet || typeof changeSet !== "object") throw new Error("Missing changeSet.");
  const { passId, botId = null, model = "", startedAt = Date.now(), cost = 0, summary = "", window = "" } = changeSet;
  if (typeof passId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(passId)) {
    throw new Error("Invalid upkeep passId.");
  }
  const scopes = [...new Set(Array.isArray(changeSet.scopes) ? changeSet.scopes : botId ? ["bot"] : ["owner"])];
  if (!scopes.length || !scopes.every((s) => s === "bot" || s === "owner")) {
    throw new Error("Upkeep scopes must contain 'bot' and/or 'owner'.");
  }
  if (scopes.includes("bot") && (!botId || !BOT_ID_RE.test(botId))) {
    throw new Error("Bot-scoped upkeep pass requires a valid botId.");
  }
  const primaryScope = changeSet.primaryScope ?? (botId || OWNER_SCOPE);
  const runId = changeSet.runId || makeRunId(passId, scopes, botId, window || startedAt);
  const runDir = join(stagingRoot(ws), passId, runId);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(join(runDir, "files"), { recursive: true });

  const stagedTargets = [];
  let totalBytes = 0;

  for (const raw of changeSet.targets ?? []) {
    const { clean, full: livePath } = resolveDataPath(ws, raw.path);
    const liveBuf = readBytesOrNull(livePath);
    const created = raw.created !== undefined ? Boolean(raw.created) : liveBuf === null;
    const baseHash = raw.baseHash !== undefined ? raw.baseHash : liveBuf ? sha256(liveBuf) : null;
    const op = raw.op ?? "replace";
    let stagedBytes;
    let ops = raw.ops;

    if ((op === "jsonl-append" || op === "jsonl-patch") && ops) {
      const parsed = liveBuf ? parseJsonlRecords(liveBuf.toString("utf8")) : { ok: true, records: [] };
      if (!parsed.ok) throw new Error("Live JSONL is unreadable: " + parsed.reason);
      const applied = applyJsonlOps(parsed.records, ops, { hostKey, rebase: false });
      if (!applied.ok) throw new Error("Staging JSONL op failed: " + applied.reason);
      stagedBytes = Buffer.from(serializeJsonl(applied.records), "utf8");
    } else if (raw.content !== undefined) {
      stagedBytes = Buffer.isBuffer(raw.content) ? raw.content : Buffer.from(String(raw.content), "utf8");
    } else {
      throw new Error(`Target ${clean} needs content or ops.`);
    }

    totalBytes += stagedBytes.length;
    if (totalBytes > STORE_CAPS.stagingRunBytes) {
      rmSync(runDir, { recursive: true, force: true });
      throw new Error("Staged change set exceeds the 4 MiB per-run staging cap.");
    }

    const stagedPath = join(runDir, "files", clean);
    mkdirSync(dirname(stagedPath), { recursive: true });
    writeAtomic(stagedPath, stagedBytes);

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

  const workspaceOps = (changeSet.workspaceOps ?? []).map((op) => ({
    kind: op.kind,
    id: op.id,
    ...(op.botId ? { botId: op.botId } : {}),
    expectedUpdatedAt: op.expectedUpdatedAt,
    patch: op.patch ?? {},
    inverse: op.inverse ?? {},
  }));

  const manifest = {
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
    rmSync(runDir, { recursive: true, force: true });
    throw new Error("Staged change set exceeds the 4 MiB per-run staging cap.");
  }
  writeAtomic(join(runDir, "changeset.json"), manifestBytes);
  return { runDir, manifest };
}

// ── Validator & Rebase (§7.4) ──

/**
 * Validates and (for JSONL ops on baseHash mismatch) rebases a staged run directory under lock.
 * Enforces §7.4 rules 1-6 in order. Never mutates live files.
 */
export function validateAndRebase(ws, runDir, { addedLinesByBot, hostKey = "" } = {}) {
  const manifestPath = join(runDir, "changeset.json");
  if (!existsSync(manifestPath)) return { ok: false, status: "rejected", reason: "missing-changeset" };
  if (dirByteSize(runDir) > STORE_CAPS.stagingRunBytes) {
    return { ok: false, status: "rejected", reason: "staging-run-over-4mib" };
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return { ok: false, status: "rejected", reason: "corrupt-changeset" };
  }

  const { passId, scopes, botId, targets = [], workspaceOps = [] } = manifest;
  if (!Array.isArray(scopes) || scopes.length === 0) {
    return { ok: false, status: "rejected", reason: "invalid-scopes" };
  }

  const bankEntries = passId === "bank-curate" ? readOwnerBankEntries(ws) : [];
  const knownIds = collectLiveEntryIds(ws, botId);

  // First pass: check target classification, freshness, and rebase JSONL ops on baseHash mismatch.
  const preparedTargets = [];
  const droppedTargets = [];
  let activeTargets = 0;

  for (const rawTarget of targets) {
    const target = structuredClone(rawTarget);
    const meta = classifyTarget(target.path, { scopes, botId });
    if (!meta.ok) {
      return { ok: false, status: "rejected", reason: `${target.path}:${meta.reason}` };
    }
    let livePath;
    try {
      livePath = resolveDataPath(ws, target.path).full;
    } catch (err) {
      return { ok: false, status: "rejected", reason: err.message };
    }

    const stagedFile = join(runDir, "files", target.path);
    const stagedBuf = readBytesOrNull(stagedFile);
    if (!stagedBuf) {
      return { ok: false, status: "rejected", reason: `missing-staged-file:${target.path}` };
    }
    if (sha256(stagedBuf) !== target.newHash) {
      return { ok: false, status: "rejected", reason: `staged-hash-mismatch:${target.path}` };
    }

    const liveBuf = readBytesOrNull(livePath);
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
          reason: target.created ? `target-already-exists:${target.path}` : `base-hash-mismatch:${target.path}`,
        });
        continue;
      }
      if (liveBuf && liveHash === target.newHash) {
        continue;
      }
      activeTargets++;
    } else if (target.op === "jsonl-append" || target.op === "jsonl-patch") {
      if (!meta.isJsonl) {
        return { ok: false, status: "rejected", reason: `jsonl-op-on-non-jsonl:${target.path}` };
      }
      const liveParsed = liveBuf ? parseJsonlRecords(liveBuf.toString("utf8")) : { ok: true, records: [] };
      if (!liveParsed.ok) {
        return { ok: false, status: "rejected", reason: `live-jsonl-corrupt:${target.path}` };
      }
      if (target.ops) {
        const applied = applyJsonlOps(liveParsed.records, target.ops, { hostKey, rebase: !isFresh });
        if (!applied.ok) {
          return { ok: false, status: "rejected", reason: `${target.path}:${applied.reason}` };
        }
        addedIds = applied.addedIds;
        patchedUndo = applied.patchedUndo;
        touchedIndices = applied.touchedIndices;
        finalBuf = Buffer.from(serializeJsonl(applied.records), "utf8");
        target.created = liveBuf === null;
        target.baseHash = liveHash;
        target.newHash = sha256(finalBuf);
        writeAtomic(stagedFile, finalBuf);
        if (liveHash === target.newHash && (!liveBuf ? finalBuf.length === 0 : true)) {
          continue;
        }
        activeTargets++;
      } else {
        if (!isFresh) {
          droppedTargets.push({
            path: target.path,
            op: target.op,
            rebased: "skipped",
            reason: `jsonl-missing-ops-on-rebase:${target.path}`,
          });
          continue;
        }
        const stagedParsed = parseJsonlRecords(stagedBuf.toString("utf8"));
        if (!stagedParsed.ok) {
          return { ok: false, status: "rejected", reason: `${target.path}:${stagedParsed.reason}` };
        }
        const liveIds = new Set(liveParsed.records.map((r) => r?.id).filter(Boolean));
        touchedIndices = new Set();
        for (let i = 0; i < stagedParsed.records.length; i++) {
          const rec = stagedParsed.records[i];
          if (!liveIds.has(rec?.id) || JSON.stringify(rec) !== JSON.stringify(liveParsed.records[i])) {
            touchedIndices.add(i);
            if (rec?.id && !liveIds.has(rec.id)) addedIds.push(rec.id);
          }
        }
        activeTargets++;
      }
    } else {
      return { ok: false, status: "rejected", reason: `unknown-target-op:${target.op}` };
    }

    // Collect newly appended non-tombstoned entry ids so `derived` sources inside this run resolve.
    if (meta.isJsonl) {
      const parsed = parseJsonlRecords(finalBuf.toString("utf8"));
      if (!parsed.ok) return { ok: false, status: "rejected", reason: `${target.path}:${parsed.reason}` };
      for (const rec of parsed.records) {
        if (rec?.id && !rec.tombstone) knownIds.add(rec.id);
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

  // Rule 6 for workspaceOps: check kind and expectedUpdatedAt token freshness; drop stale ops as `rebased: skipped`.
  const preparedOps = [];
  const droppedOps = [];
  for (const op of workspaceOps) {
    if (!op || !WORKSPACE_OP_KINDS.has(op.kind) || typeof op.id !== "string" || !op.id) {
      return { ok: false, status: "rejected", reason: `invalid-workspace-op:${op?.kind ?? "unknown"}` };
    }
    if (typeof op.expectedUpdatedAt !== "number" && typeof op.expectedUpdatedAt !== "string") {
      return { ok: false, status: "rejected", reason: `missing-expectedUpdatedAt:${op.id}` };
    }
    const current = readWorkspaceOpToken(ws, op, botId);
    if (!current.exists || current.token !== op.expectedUpdatedAt) {
      droppedOps.push({
        kind: op.kind,
        id: op.id,
        rebased: "skipped",
        reason: `stale-workspace-op:${op.kind}:${op.id}`,
      });
      continue;
    }
    preparedOps.push(structuredClone(op));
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
  for (const item of preparedTargets) {
    const { target, meta, liveBuf, finalBuf, touchedIndices } = item;
    const text = finalBuf.toString("utf8");

    // Rule 2: §3.2 byte/char caps
    if (meta.maxBytes && finalBuf.length > meta.maxBytes) {
      return { ok: false, status: "rejected", reason: `cap-exceeded-bytes:${target.path}` };
    }
    if (meta.isMemory && text.length > MEMORY_MAX) {
      return { ok: false, status: "rejected", reason: `memory-over-max:${target.path}` };
    }

    // Rule 1 + Rule 2 + Rule 3 for JSONL stores
    if (meta.isJsonl) {
      const parsed = parseJsonlRecords(text);
      if (!parsed.ok) return { ok: false, status: "rejected", reason: `${target.path}:${parsed.reason}` };

      // Preserve existing "erased" tombstones verbatim on replace and block re-adding erased text.
      const erasedHashes = new Set();
      if (liveBuf) {
        const liveParsed = parseJsonlRecords(liveBuf.toString("utf8"));
        if (liveParsed.ok) {
          for (const rec of liveParsed.records) {
            if (rec?.tombstone?.reason !== "erased") continue;
            if (target.op === "replace" && !parsed.records.some((nextRec) => isDeepStrictEqual(nextRec, rec))) {
              return { ok: false, status: "rejected", reason: `${target.path}:erased-tombstone-removed` };
            }
            if (rec.textHash) erasedHashes.add(rec.textHash);
            if (typeof rec.text === "string" && rec.text) erasedHashes.add(continuityTextHash(rec.text, hostKey));
          }
        }
      }
      for (const rec of parsed.records) {
        if (rec?.tombstone?.reason !== "erased") continue;
        if (rec.textHash) erasedHashes.add(rec.textHash);
        if (typeof rec.text === "string" && rec.text) erasedHashes.add(continuityTextHash(rec.text, hostKey));
      }

      let liveCount = 0;
      let openRepairs = 0;
      for (let i = 0; i < parsed.records.length; i++) {
        const rec = parsed.records[i];
        if (!rec.tombstone) {
          liveCount++;
          if (erasedHashes.size > 0) {
            const declaredHash = typeof rec.textHash === "string" && rec.textHash ? rec.textHash : null;
            const computedHash = typeof rec.text === "string" && rec.text ? continuityTextHash(rec.text, hostKey) : null;
            if ((declaredHash && erasedHashes.has(declaredHash)) || (computedHash && erasedHashes.has(computedHash))) {
              return { ok: false, status: "rejected", reason: `${target.path}:line-${i + 1}:erased-text-blocked` };
            }
          }
        }
        if (meta.storeId === "S9" && !rec.tombstone && rec.status === "open") openRepairs++;
        const mustGuard = !touchedIndices || touchedIndices.has(i);
        if (mustGuard) {
          const schema = validateEntrySchema(rec);
          if (!schema.ok) {
            return { ok: false, status: "rejected", reason: `${target.path}:line-${i + 1}:${schema.reason}` };
          }
          if (meta.bankKind && rec.kind !== meta.bankKind) {
            return { ok: false, status: "rejected", reason: `${target.path}:line-${i + 1}:wrong-bank-kind` };
          }
          const guard = continuityGuard(rec, {
            ws,
            knownEntryIds: knownIds,
            allowToolSource: meta.allowToolSource,
            forbidSensitive: meta.forbidSensitive,
          });
          if (!guard.ok) {
            return { ok: false, status: "rejected", reason: `${target.path}:line-${i + 1}:${guard.reason}` };
          }
        }
      }
      if (meta.maxEntries && liveCount > meta.maxEntries) {
        return { ok: false, status: "rejected", reason: `cap-exceeded-entries:${target.path}` };
      }
      if (meta.maxOpen && openRepairs > meta.maxOpen) {
        return { ok: false, status: "rejected", reason: `cap-exceeded-open-repairs:${target.path}` };
      }
    }

    // Rule 2 for JSON stores
    if (meta.isJson) {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { ok: false, status: "rejected", reason: `invalid-json:${target.path}` };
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
          return { ok: false, status: "rejected", reason: `cap-exceeded-items:${target.path}` };
        }
      }
    }

    // Rule 3, 4, 5 for Markdown stores
    if (meta.isMarkdown) {
      const before = liveBuf ? liveBuf.toString("utf8") : "";
      const beforeLines = new Set(before.split("\n").map((l) => l.trim()).filter(Boolean));
      const lines = text.split("\n");
      const isOwnerEditable = Boolean(meta.isMemory || meta.isProfile);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (meta.isMemory && /^[-*]\s+/.test(trimmed) && trimmed.length > STORE_CAPS.memoryLineChars + 2) {
          return { ok: false, status: "rejected", reason: `memory-line-over-600:${target.path}:line-${i + 1}` };
        }
        // Guard every line on derived views (S6/S6-digest/S8/S10/S19), and added/modified lines on owner-editable files (MEMORY.md/profile).
        const isAdded = !liveBuf || !beforeLines.has(trimmed);
        const shouldGuard = isOwnerEditable ? isAdded : (isAdded || meta.forbidSensitive);
        if (shouldGuard) {
          const guard = continuityGuard(line, { ws, forbidSensitive: meta.forbidSensitive });
          if (!guard.ok) {
            return { ok: false, status: "rejected", reason: `${target.path}:line-${i + 1}:${guard.reason}` };
          }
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
          if (passId === "bank-curate" && canBankCurateDemote(trimmed, before.length, bankEntries, hostKey)) {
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
        const added = addedLinesByBot?.(meta.botId) ?? (ws?.hillClimber?.ledger?.(meta.botId, Infinity)?.map((c) => c.change) ?? []);
        const err = unattendedWrite(meta.profileFile, before, text, added);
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

function staleSessionsForTargets(ws, targets) {
  const releaseBots = new Set();
  const staleBots = new Set();
  for (const t of targets) {
    if (!t.promptVisible) continue;
    if (t.isProfile && t.botId) {
      releaseBots.add(t.botId);
    } else if (t.botId) {
      staleBots.add(t.botId);
    } else if (t.scope === "owner") {
      for (const b of ws?.state?.bots ?? []) staleBots.add(b.id);
    }
  }
  for (const botId of releaseBots) ws?.releaseBotSessions?.(botId, { busy: true });
  for (const botId of staleBots) ws?.sessionPrompts?.staleWhere?.((r) => r.botId === botId);
}

// ── Atomic Promote (§7.5) ──

/**
 * Validates and atomically promotes a staged run directory.
 * Lock order: bot lock(s) sorted by botId first, then owner lock when `scopes` includes `"owner"`.
 * Copies existing live files into `.undo/<promoteId>/` BEFORE writing `promote.json`.
 */
export async function promoteStaged(ws, runDir, { withLock, lockAlreadyHeld = false, addedLinesByBot, hostKey = "", _faultInject, now = Date.now() } = {}) {
  const manifestPath = join(runDir, "changeset.json");
  if (!existsSync(manifestPath)) {
    return { ok: false, status: "rejected", reason: "missing-changeset" };
  }
  const peek = JSON.parse(readFileSync(manifestPath, "utf8"));
  const primaryScope = peek.primaryScope ?? (peek.botId || OWNER_SCOPE);
  const lockKeys = [];
  if (peek.scopes?.includes("bot") && peek.botId) lockKeys.push(`bot:${peek.botId}`);
  lockKeys.sort();
  if (peek.scopes?.includes("owner")) lockKeys.push("owner");

  const runCritical = async () => {
    // Idempotency check under lock
    if (ledgerHasRunId(ws, primaryScope, peek.runId)) {
      rmSync(runDir, { recursive: true, force: true });
      return { ok: true, status: "duplicate", runId: peek.runId };
    }

    const validation = validateAndRebase(ws, runDir, { addedLinesByBot, hostKey });
    if (!validation.ok) {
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
        reason: validation.reason,
        summary: peek.summary || validation.reason,
        targets: [],
        workspaceOps: [],
      };
      appendLedgerRow(ws, primaryScope, ledgerRow);
      if (peek.scopes?.includes("owner") && primaryScope !== OWNER_SCOPE) {
        appendLedgerRow(ws, OWNER_SCOPE, ledgerRow);
      }
      rmSync(runDir, { recursive: true, force: true });
      ws?.notify?.();
      return { ok: false, status: validation.status, reason: validation.reason, ledgerRow };
    }

    const { manifest, preparedTargets, preparedOps, droppedTargets = [], droppedOps = [] } = validation;
    const promoteId = makePromoteId(now);
    const undoRoot = undoDir(ws, primaryScope, promoteId);

    // Step 1: Copy existing live files (`created === false`) into `.undo/<promoteId>/` BEFORE writing `promote.json`.
    for (const item of preparedTargets) {
      if (!item.target.created && item.liveBuf) {
        const backupPath = join(undoRoot, item.target.path);
        mkdirSync(dirname(backupPath), { recursive: true });
        writeAtomic(backupPath, item.liveBuf);
      }
    }
    _faultInject?.("after-undo-backup", { promoteId, runDir });

    // Pre-compute promoted tokens for workspaceOps so journal + undo share exact values.
    const journalOps = preparedOps.map((op) => ({
      ...op,
      promotedUpdatedAt: nextOpToken(op.expectedUpdatedAt, now),
    }));

    const journalTargets = preparedTargets.map((item) => ({
      scope: item.target.scope,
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
    const journalPath = join(runDir, "promote.json");
    writeAtomic(journalPath, JSON.stringify(journal, null, 2) + "\n");
    _faultInject?.("after-promote-journal", { promoteId, runDir });

    // Step 3: Atomically replace/write each staged target file.
    for (let i = 0; i < preparedTargets.length; i++) {
      const item = preparedTargets[i];
      mkdirSync(dirname(item.livePath), { recursive: true });
      writeAtomic(item.livePath, item.finalBuf);
      _faultInject?.("after-target", { promoteId, runDir, index: i, path: item.target.path });
    }

    // Step 4: Apply workspaceOps and save workspace state.
    if (journalOps.length > 0) {
      for (const op of journalOps) {
        applyWorkspaceOpMutation(ws, op, manifest.botId, op.patch, op.promotedUpdatedAt);
      }
      ws?.save?.();
      _faultInject?.("after-workspace-ops", { promoteId, runDir });
    }

    _faultInject?.("before-ledger", { promoteId, runDir });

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
    writeAtomic(journalPath, JSON.stringify(journal, null, 2) + "\n");
    _faultInject?.("after-ledger", { promoteId, runDir });
    rmSync(runDir, { recursive: true, force: true });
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
 * If ANY target in a `state: "promoting"` folder matches neither pre-state nor `newHash`,
 * quarantines the folder without touching any live file and writes a `rejected` ledger row.
 */
export async function recoverStaging(ws, { withLock, now = Date.now() } = {}) {
  const root = stagingRoot(ws);
  const report = { completed: [], quarantined: [], swept: [] };
  if (!existsSync(root)) return report;

  // Sweep quarantine folders older than 14 days
  const qRoot = quarantineRoot(ws);
  if (existsSync(qRoot)) {
    for (const d of readdirSync(qRoot, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const p = join(qRoot, d.name);
      if (now - statSync(p).mtimeMs > QUARANTINE_TTL_MS) {
        rmSync(p, { recursive: true, force: true });
        report.swept.push(p);
      }
    }
  }

  for (const passEntry of readdirSync(root, { withFileTypes: true })) {
    if (!passEntry.isDirectory() || passEntry.name === "quarantine") continue;
    const passDir = join(root, passEntry.name);
    for (const runEntry of readdirSync(passDir, { withFileTypes: true })) {
      if (!runEntry.isDirectory()) continue;
      const runDir = join(passDir, runEntry.name);
      const journalPath = join(runDir, "promote.json");

      // Leftover staging folders without promote.json are deleted.
      if (!existsSync(journalPath)) {
        rmSync(runDir, { recursive: true, force: true });
        report.swept.push(runDir);
        continue;
      }

      let journal;
      try {
        journal = JSON.parse(readFileSync(journalPath, "utf8"));
      } catch {
        rmSync(runDir, { recursive: true, force: true });
        report.swept.push(runDir);
        continue;
      }

      const primaryScope = journal.primaryScope ?? (journal.botId || OWNER_SCOPE);
      const lockKeys = [];
      if (journal.scopes?.includes("bot") && journal.botId) lockKeys.push(`bot:${journal.botId}`);
      lockKeys.sort();
      if (journal.scopes?.includes("owner")) lockKeys.push("owner");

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
            summary: journal.summary || summarizeChange(journal.targets ?? [], journal.workspaceOps ?? []),
            targets: journal.targets ?? [],
            workspaceOps: journal.workspaceOps ?? [],
          };
          appendLedgerRow(ws, primaryScope, ledgerRow);
          if (journal.scopes?.includes("owner") && primaryScope !== OWNER_SCOPE) {
            appendLedgerRow(ws, OWNER_SCOPE, ledgerRow);
          }
          rmSync(runDir, { recursive: true, force: true });
          report.completed.push(journal.promoteId);
          return;
        }

        if (journal.state !== "promoting") {
          if (now - statSync(runDir).mtimeMs > STAGING_TTL_MS) {
            rmSync(runDir, { recursive: true, force: true });
            report.swept.push(runDir);
          }
          return;
        }

        const quarantine = (reason, summary) => {
          mkdirSync(qRoot, { recursive: true });
          const dest = join(qRoot, journal.promoteId || runEntry.name);
          rmSync(dest, { recursive: true, force: true });
          renameSync(runDir, dest);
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
            reason,
            summary,
            targets: journal.targets ?? [],
            workspaceOps: journal.workspaceOps ?? [],
          };
          appendLedgerRow(ws, primaryScope, row);
          if (journal.scopes?.includes("owner") && primaryScope !== OWNER_SCOPE) {
            appendLedgerRow(ws, OWNER_SCOPE, row);
          }
          report.quarantined.push(journal.promoteId);
        };

        // Pre-validate ALL targets, pending staged copies, and workspaceOps BEFORE writing anything.
        const plan = [];
        for (const t of journal.targets ?? []) {
          const { full: livePath } = resolveDataPath(ws, t.path);
          const liveBuf = readBytesOrNull(livePath);
          const liveHash = liveBuf ? sha256(liveBuf) : null;
          const expectedPre = t.created ? null : t.baseHash;
          const expectedPost = t.newHash;

          if (liveHash !== expectedPre && liveHash !== expectedPost) {
            quarantine(`recovery: diverged (${t.path})`, `Recovery quarantined: ${t.path} changed on disk`);
            return;
          }
          const needsWrite = liveHash !== expectedPost;
          let stagedBuf = null;
          if (needsWrite) {
            const stagedFile = join(runDir, "files", t.path);
            stagedBuf = readBytesOrNull(stagedFile);
            if (!stagedBuf || sha256(stagedBuf) !== t.newHash) {
              quarantine(`recovery: missing staged copy (${t.path})`, `Recovery quarantined: staged copy missing`);
              return;
            }
          }
          plan.push({ t, livePath, liveBuf, stagedBuf, needsWrite });
        }

        const opPlan = [];
        for (const op of journal.workspaceOps ?? []) {
          const cur = readWorkspaceOpToken(ws, op, journal.botId);
          if (!cur.exists || (cur.token !== op.expectedUpdatedAt && cur.token !== op.promotedUpdatedAt)) {
            quarantine(
              `recovery: workspace-op diverged (${op.kind}:${op.id})`,
              `Recovery quarantined: ${op.kind} changed`,
            );
            return;
          }
          opPlan.push({ op, needsApply: cur.token === op.expectedUpdatedAt });
        }

        // Backfill missing .undo/<promoteId>/<path> backups for pending pre-existing files before writing (§7.5).
        const undoRoot = undoDir(ws, primaryScope, journal.promoteId);
        for (const step of plan) {
          if (step.needsWrite && !step.t.created && step.liveBuf) {
            const backupPath = join(undoRoot, step.t.path);
            if (!existsSync(backupPath)) {
              mkdirSync(dirname(backupPath), { recursive: true });
              writeAtomic(backupPath, step.liveBuf);
            }
          }
        }

        // Complete any unwritten targets from the pre-validated staged copies.
        for (const step of plan) {
          if (!step.needsWrite) continue;
          mkdirSync(dirname(step.livePath), { recursive: true });
          writeAtomic(step.livePath, step.stagedBuf);
        }

        // Complete any workspaceOps still matching expectedUpdatedAt.
        let opsChanged = false;
        for (const { op, needsApply } of opPlan) {
          if (!needsApply) continue;
          applyWorkspaceOpMutation(ws, op, journal.botId, op.patch, op.promotedUpdatedAt);
          opsChanged = true;
        }
        if (opsChanged) ws?.save?.();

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
          summary: journal.summary || summarizeChange(journal.targets ?? [], journal.workspaceOps ?? []),
          targets: journal.targets ?? [],
          workspaceOps: journal.workspaceOps ?? [],
        };
        appendLedgerRow(ws, primaryScope, ledgerRow);
        if (journal.scopes?.includes("owner") && primaryScope !== OWNER_SCOPE) {
          appendLedgerRow(ws, OWNER_SCOPE, ledgerRow);
        }
        journal.state = "done";
        writeAtomic(journalPath, JSON.stringify(journal, null, 2) + "\n");
        rmSync(runDir, { recursive: true, force: true });
        pruneUndoCopies(ws, primaryScope, now);
        staleSessionsForTargets(ws, journal.targets ?? []);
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
 * - JSONL: appends tombstones (`reason: "undone"`) for added entries and clears `supersededBy` links set by that promote.
 * - Markdown/JSON: removes if `created: true`, else restores `.undo/<promoteId>/` copy ONLY when live hash matches `newHash`.
 * - workspaceOps: applies `inverse` ONLY when current token matches `promotedUpdatedAt`.
 */
export async function undoPromote(ws, { scope, promoteId, withLock, now = Date.now() } = {}) {
  if (!promoteId || typeof promoteId !== "string") {
    throw new Error("Give the promoteId to undo.");
  }
  const searchScope = scope || OWNER_SCOPE;
  const rows = readLedger(ws, searchScope, { limit: 0, includeRotated: true });
  const targetRow = rows.find((r) => r.promoteId === promoteId && r.status === "promoted");
  if (!targetRow) {
    throw new Error("That upkeep run was not found.");
  }
  const primaryScope = targetRow.primaryScope ?? searchScope;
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

    // Pre-flight check on ALL targets and workspaceOps BEFORE mutating anything.
    for (const t of targetRow.targets ?? []) {
      const { full: livePath } = resolveDataPath(ws, t.path);
      const liveBuf = readBytesOrNull(livePath);
      if (t.op === "replace") {
        const liveHash = liveBuf ? sha256(liveBuf) : null;
        if (liveHash !== t.newHash) {
          throw new Error("A later change touched this file. Undo that first.");
        }
        if (!t.created) {
          const backupPath = join(undoRoot, t.path);
          if (!existsSync(backupPath)) {
            throw new Error("Undo copy is no longer available for this file.");
          }
        }
      }
    }
    for (const op of targetRow.workspaceOps ?? []) {
      const cur = readWorkspaceOpToken(ws, op, targetRow.botId);
      if (!cur.exists || cur.token !== op.promotedUpdatedAt) {
        throw new Error("A later change touched this item. Undo that first.");
      }
    }

    // Apply undo to targets.
    for (const t of targetRow.targets ?? []) {
      const { full: livePath } = resolveDataPath(ws, t.path);
      if (t.op === "replace") {
        const isJsonlFile = t.path.endsWith(".jsonl");
        const liveBuf = isJsonlFile ? readBytesOrNull(livePath) : null;
        const liveParsed = liveBuf ? parseJsonlRecords(liveBuf.toString("utf8")) : null;
        const liveErased = liveParsed?.ok ? liveParsed.records.filter((r) => r?.tombstone?.reason === "erased") : [];

        if (t.created) {
          if (liveErased.length > 0) {
            writeAtomic(livePath, serializeJsonl(liveErased));
          } else {
            rmSync(livePath, { force: true });
          }
        } else {
          const backupBytes = readFileSync(join(undoRoot, t.path));
          mkdirSync(dirname(livePath), { recursive: true });
          if (liveErased.length > 0) {
            const backupParsed = parseJsonlRecords(backupBytes.toString("utf8"));
            if (backupParsed.ok) {
              const merged = backupParsed.records.map((r) => structuredClone(r));
              for (const erased of liveErased) {
                if (merged.some((r) => isDeepStrictEqual(r, erased))) continue;
                const byIdIdx = erased.id ? merged.findIndex((r) => r?.id === erased.id) : -1;
                if (byIdIdx >= 0) merged[byIdIdx] = structuredClone(erased);
                else merged.push(structuredClone(erased));
              }
              writeAtomic(livePath, serializeJsonl(merged));
            } else {
              writeAtomic(livePath, backupBytes);
            }
          } else {
            writeAtomic(livePath, backupBytes);
          }
        }
      } else if (t.op === "jsonl-append" || t.op === "jsonl-patch") {
        const liveBuf = readBytesOrNull(livePath);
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
            copy.updatedAt = now;
            return copy;
          }
          // Also clear supersededBy pointing at any entry added by this promote.
          if (rec?.supersededBy && addedSet.has(rec.supersededBy)) {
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
          rmSync(livePath, { force: true });
        } else {
          writeAtomic(livePath, serializeJsonl(next));
        }
      }
    }

    // Apply inverse workspaceOps.
    if ((targetRow.workspaceOps ?? []).length > 0) {
      for (const op of targetRow.workspaceOps) {
        applyWorkspaceOpMutation(ws, op, targetRow.botId, op.inverse, op.expectedUpdatedAt);
      }
      ws?.save?.();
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

    staleSessionsForTargets(ws, targetRow.targets ?? []);
    ws?.notify?.();
    return { ok: true, status: "undone", promoteId, undoRow };
  };

  if (withLock) return withLock(lockKeys, runUndo);
  return runUndo();
}
