// Measured learned skills (Continuity 12, docs/personal-continuity-spec.md §4, §7.4, §9):
// bot.learnedSkills[i].measure schema & validation, evidence capture, near-duplicate consolidation,
// proxy metric evaluation reusing Hill Climber's judge(), and the daily `skills-review` upkeep pass.
import { isDeepStrictEqual } from "node:util";
import {
  BOT_ID_RE,
  ENTRY_ID_RE,
  VALID_IMPORT_PROVIDERS,
  VALID_LEGACY_FILES,
  continuityGuard,
  isOwnerOnlyChat,
  resolveChatSource,
  scrubText,
  validateSource,
} from "./continuity-guard.mjs";

const DAY = 86_400_000;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const MAX_ACTIVE_LEARNED_SKILLS = 20;
export const DEFAULT_REVIEW_WINDOW_DAYS = 21;
export const KEPT_RECHECK_WINDOW_DAYS = 90;
export const MIN_REVIEW_TURNS = 30;
export const MAX_EVIDENCE_ITEMS = 12;

export const SKILL_MEASURE_STATUSES = new Set(["trial", "kept", "retired"]);
const SKILL_MEASURE_KEYS = new Set(["evidence", "proxy", "successCriterion", "windowDays", "reviewAfter", "status", "rationale"]);
const SOURCE_TYPES = new Set(["chat", "tool", "import", "legacy", "derived"]);
const CHAT_SOURCE_KEYS = new Set(["type", "chatId", "message", "messageTime", "botId", "runId"]);
const TOOL_SOURCE_KEYS = new Set(["type", "tool", "evidenceId", "at"]);
const IMPORT_SOURCE_KEYS = new Set(["type", "importId", "provider", "file", "line"]);
const LEGACY_SOURCE_KEYS = new Set(["type", "file", "line", "botId"]);
const DERIVED_SOURCE_KEYS = new Set(["type", "from"]);

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "before",
  "by",
  "can",
  "check",
  "do",
  "does",
  "for",
  "from",
  "get",
  "has",
  "have",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "make",
  "need",
  "of",
  "on",
  "or",
  "out",
  "run",
  "set",
  "should",
  "step",
  "steps",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "to",
  "up",
  "use",
  "using",
  "when",
  "with",
  "you",
  "your",
]);

function isPlainObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenKeys(obj) {
  if (!obj || typeof obj !== "object") return false;
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k)) return true;
  }
  return false;
}

function isValidIsoTimestamp(v) {
  if (typeof v !== "string") return false;
  const trimmed = v.trim();
  if (!trimmed || trimmed.length > 64) return false;
  return Number.isFinite(Date.parse(trimmed));
}

/** True when a learned skill has been retired (moved aside, kept on bot record, excluded from disk/sessions). */
export function isRetiredLearnedSkill(skill) {
  return skill?.measure?.status === "retired";
}

/** True when a learned skill is active (trial, kept, or legacy without measure). */
export function isActiveLearnedSkill(skill) {
  return Boolean(skill) && !isRetiredLearnedSkill(skill);
}

/** Returns only active learned skills from a bot object or learnedSkills array. */
export function activeLearnedSkills(botOrList) {
  const list = Array.isArray(botOrList) ? botOrList : (botOrList?.learnedSkills ?? []);
  return list.filter(isActiveLearnedSkill);
}

/** Concurrency token for workspaceOps keyed by skill.name (§7.4): `skill.updatedAt ?? skill.at`. */
export function skillConcurrencyToken(skill) {
  if (!skill || typeof skill !== "object") return "";
  if (typeof skill.updatedAt === "string" && skill.updatedAt) return skill.updatedAt;
  if (typeof skill.at === "string" && skill.at) return skill.at;
  return "";
}

/** Computes a fresh ISO `updatedAt` token guaranteed distinct from the previous concurrency token. */
export function nextSkillUpdatedAt(previous, now = Date.now()) {
  const prevToken = skillConcurrencyToken(previous);
  const iso = new Date(now).toISOString();
  if (iso !== prevToken) return iso;
  return new Date(now + 1).toISOString();
}

/** Structural §4.2 Source validator aligned with `continuity-guard.mjs:validateSource`, used for inverse ops, offline checks, and deleted-chat historical preservation. */
function validateSourceStructure(source, { botId = null } = {}) {
  if (!isPlainObject(source) || hasForbiddenKeys(source)) return { ok: false, reason: "invalid-source:missing-source" };
  if (typeof source.type !== "string" || !SOURCE_TYPES.has(source.type)) {
    return { ok: false, reason: "invalid-source:unsupported-source-type" };
  }
  if (source.type === "chat") {
    for (const k of Object.keys(source)) {
      if (!CHAT_SOURCE_KEYS.has(k)) return { ok: false, reason: "workspace-op-disallowed-field" };
    }
    if (typeof source.chatId !== "string" || !source.chatId.trim() || source.chatId.length > 120) {
      return { ok: false, reason: "invalid-source:missing-chat-id" };
    }
    if (!Number.isInteger(source.message) || source.message < 0) {
      return { ok: false, reason: "invalid-source:invalid-message-index" };
    }
    if (typeof source.messageTime !== "number" || !Number.isFinite(source.messageTime) || source.messageTime <= 0) {
      return { ok: false, reason: "invalid-source:invalid-message-time" };
    }
    if (typeof source.botId !== "string" || !BOT_ID_RE.test(source.botId)) {
      return { ok: false, reason: "invalid-source:invalid-bot-id" };
    }
    if (botId && source.botId !== botId) {
      return { ok: false, reason: "invalid-source:invalid-bot-id" };
    }
    if (source.runId !== undefined && (typeof source.runId !== "string" || !source.runId.trim() || source.runId.length > 120)) {
      return { ok: false, reason: "invalid-source:invalid-chat-source" };
    }
    return { ok: true };
  }
  if (source.type === "tool") {
    for (const k of Object.keys(source)) {
      if (!TOOL_SOURCE_KEYS.has(k)) return { ok: false, reason: "workspace-op-disallowed-field" };
    }
    if (typeof source.tool !== "string" || !source.tool.trim()) return { ok: false, reason: "invalid-source:invalid-tool-name" };
    if (typeof source.evidenceId !== "string" || !source.evidenceId.trim()) return { ok: false, reason: "invalid-source:invalid-evidence-id" };
    if (typeof source.at !== "number" || !Number.isFinite(source.at) || source.at <= 0) return { ok: false, reason: "invalid-source:invalid-tool-timestamp" };
    return { ok: true };
  }
  if (source.type === "import") {
    for (const k of Object.keys(source)) {
      if (!IMPORT_SOURCE_KEYS.has(k)) return { ok: false, reason: "workspace-op-disallowed-field" };
    }
    if (typeof source.importId !== "string" || !source.importId.trim()) return { ok: false, reason: "invalid-source:invalid-import-id" };
    if (typeof source.provider !== "string" || !VALID_IMPORT_PROVIDERS.has(source.provider)) return { ok: false, reason: "invalid-source:invalid-import-provider" };
    if (source.file !== undefined && (typeof source.file !== "string" || !source.file.trim())) return { ok: false, reason: "invalid-source:invalid-import-file" };
    if (source.line !== undefined && (!Number.isInteger(source.line) || source.line < 1)) return { ok: false, reason: "invalid-source:invalid-import-line" };
    return { ok: true };
  }
  if (source.type === "legacy") {
    for (const k of Object.keys(source)) {
      if (!LEGACY_SOURCE_KEYS.has(k)) return { ok: false, reason: "workspace-op-disallowed-field" };
    }
    if (typeof source.file !== "string" || !VALID_LEGACY_FILES.has(source.file)) return { ok: false, reason: "invalid-source:invalid-legacy-file" };
    if (!Number.isInteger(source.line) || source.line < 1) return { ok: false, reason: "invalid-source:invalid-legacy-line" };
    if (typeof source.botId !== "string" || !BOT_ID_RE.test(source.botId)) return { ok: false, reason: "invalid-source:invalid-legacy-bot" };
    if (botId && source.botId !== botId) return { ok: false, reason: "invalid-source:invalid-legacy-bot" };
    return { ok: true };
  }
  if (source.type === "derived") {
    for (const k of Object.keys(source)) {
      if (!DERIVED_SOURCE_KEYS.has(k)) return { ok: false, reason: "workspace-op-disallowed-field" };
    }
    if (!Array.isArray(source.from) || source.from.length === 0) return { ok: false, reason: "invalid-source:empty-derived-from" };
    for (const ref of source.from) {
      if (typeof ref !== "string" || !ENTRY_ID_RE.test(ref)) return { ok: false, reason: "invalid-source:invalid-derived-ref" };
    }
    return { ok: true };
  }
  return { ok: false, reason: "invalid-source:unsupported-source-type" };
}

function evidenceKey(ev) {
  if (!ev || typeof ev !== "object") return "";
  if (ev.type === "chat") return `chat:${ev.chatId}:${ev.message}:${ev.messageTime}:${ev.botId}`;
  if (ev.type === "tool") return `tool:${ev.tool}:${ev.evidenceId}:${ev.at}`;
  if (ev.type === "import") return `import:${ev.provider}:${ev.importId}:${ev.file ?? ""}:${ev.line ?? ""}`;
  if (ev.type === "legacy") return `legacy:${ev.botId ?? ""}:${ev.file}:${ev.line}`;
  if (ev.type === "derived") return `derived:${Array.isArray(ev.from) ? ev.from.join(",") : ""}`;
  return JSON.stringify(ev);
}

/** Deduplicates §4.2 Source entries while preserving insertion order, capped at `limit`. */
export function dedupeEvidence(list, limit = MAX_EVIDENCE_ITEMS) {
  const seen = new Set();
  const out = [];
  for (const item of list ?? []) {
    if (!item || typeof item !== "object") continue;
    const k = evidenceKey(item);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(structuredClone(item));
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Validates a §9 `bot.learnedSkills[i].measure` object.
 * Uses only rejection reason codes accepted by `upkeep-staging.mjs`.
 */
export function validateSkillMeasure(measure, { ws = null, botId = null, existingMeasure = null, mode = "patch" } = {}) {
  if (!isPlainObject(measure) || hasForbiddenKeys(measure)) {
    return { ok: false, reason: "workspace-op-invalid-value" };
  }
  for (const k of Object.keys(measure)) {
    if (!SKILL_MEASURE_KEYS.has(k)) {
      return { ok: false, reason: "workspace-op-disallowed-field" };
    }
  }
  for (const required of SKILL_MEASURE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(measure, required)) {
      return { ok: false, reason: "workspace-op-invalid-value" };
    }
  }

  if (typeof measure.status !== "string" || !SKILL_MEASURE_STATUSES.has(measure.status)) {
    return { ok: false, reason: "workspace-op-invalid-status" };
  }
  if (typeof measure.windowDays !== "number" || !Number.isInteger(measure.windowDays) || measure.windowDays < 1 || measure.windowDays > 365) {
    return { ok: false, reason: "workspace-op-invalid-value" };
  }
  if (!isValidIsoTimestamp(measure.reviewAfter)) {
    return { ok: false, reason: "workspace-op-invalid-value" };
  }

  const textLimits = [
    ["proxy", 240],
    ["successCriterion", 300],
    ["rationale", 600],
  ];
  for (const [field, maxLen] of textLimits) {
    const val = measure[field];
    if (typeof val !== "string" || !val.trim() || val.length > maxLen) {
      return { ok: false, reason: "workspace-op-invalid-value" };
    }
    const guard = continuityGuard(val, { ws, forbidSensitive: true });
    if (!guard.ok) return { ok: false, reason: guard.reason };
  }

  if (!Array.isArray(measure.evidence) || measure.evidence.length > MAX_EVIDENCE_ITEMS) {
    return { ok: false, reason: "workspace-op-invalid-value" };
  }

  const existingEvidence = Array.isArray(existingMeasure?.evidence) ? existingMeasure.evidence : [];
  for (const ev of measure.evidence) {
    const struct = validateSourceStructure(ev, { botId });
    if (!struct.ok) return struct;

    if (ws) {
      if (mode === "inverse") {
        // On Undo, allow previously valid evidence whose chat was deleted later, but reject non-owner chats if still present.
        if (ev.type === "chat") {
          const chat = (ws.state?.chats ?? []).find((c) => c.id === ev.chatId);
          if (chat && !isOwnerOnlyChat(ws, chat)) {
            return { ok: false, reason: "invalid-source:not-owner-only-chat" };
          }
        }
        continue;
      }

      const check = validateSource(ws, ev);
      if (!check.ok) {
        const preservedHistorical =
          (check.reason === "chat-not-found" || check.reason === "source-no-longer-in-chat") &&
          existingEvidence.some((prev) => isDeepStrictEqual(prev, ev));
        if (!preservedHistorical) {
          const code = check.reason.startsWith("invalid-source:") || check.reason.startsWith("source-bot-written:")
            ? check.reason
            : `invalid-source:${check.reason}`;
          return { ok: false, reason: code };
        }
      }
    }
  }

  return { ok: true, value: structuredClone(measure) };
}

/**
 * Resolves triggering friction signals into verified owner-only §4.2 chat `Source[]` entries.
 */
export function collectSignalEvidence(ws, botId, signals, { limit = 6 } = {}) {
  if (!ws || !botId || !Array.isArray(signals) || !signals.length) return [];
  const chats = ws.state?.chats ?? [];
  const sorted = [...signals].sort((a, b) => (Number(b?.t) || 0) - (Number(a?.t) || 0));
  const out = [];
  for (const sig of sorted) {
    if (!sig?.chat) continue;
    const chat = chats.find((c) => c.id === sig.chat);
    if (!chat || !isOwnerOnlyChat(ws, chat)) continue;
    const messages = Array.isArray(chat.messages) ? chat.messages : [];
    let idx = -1;
    if (sig.run) {
      idx = messages.findIndex((m) => m?.role === "user" && m.runId === sig.run);
    }
    if (idx < 0 && Number.isFinite(sig.t)) {
      let bestDist = Infinity;
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (m?.role !== "user" || !Number.isFinite(m.time)) continue;
        const dist = Math.abs(m.time - sig.t);
        if (dist <= 120_000 && dist < bestDist) {
          bestDist = dist;
          idx = i;
        }
      }
    }
    if (idx < 0) continue;
    const msg = messages[idx];
    const messageTime = Number.isFinite(msg?.time) && msg.time > 0 ? msg.time : Number(sig.t);
    if (!Number.isFinite(messageTime) || messageTime <= 0) continue;
    const runId = typeof msg?.runId === "string" && msg.runId ? msg.runId : (typeof sig.run === "string" && sig.run ? sig.run : undefined);
    const candidate = {
      type: "chat",
      chatId: chat.id,
      message: idx,
      messageTime,
      botId,
      ...(runId ? { runId } : {}),
    };
    const resolved = resolveChatSource(ws, candidate);
    if (!resolved.ok) continue;
    out.push({
      type: "chat",
      chatId: chat.id,
      message: resolved.index,
      messageTime: resolved.message?.time ?? messageTime,
      botId,
      ...(runId ? { runId } : {}),
    });
    if (out.length >= limit * 2) break;
  }
  return dedupeEvidence(out, limit);
}

function safeGuardedText(ws, raw, fallback, maxLen, { strict = false, label = "text" } = {}) {
  const cleaned = scrubText(String(raw ?? ""), { multiline: false }).slice(0, maxLen).trim();
  if (cleaned) {
    const check = continuityGuard(cleaned, { ws, forbidSensitive: true });
    if (check.ok) return cleaned;
    if (strict) throw new Error(`Invalid learned skill ${label} (${check.reason}).`);
  } else if (strict && raw !== undefined) {
    throw new Error(`Give a non-empty ${label}.`);
  }
  const fb = scrubText(String(fallback ?? ""), { multiline: false }).slice(0, maxLen).trim();
  return fb || "Learned skill review criterion";
}

/**
 * Builds the initial §9 `measure` record when Hill Climber creates a learned skill.
 */
export function buildInitialSkillMeasure({
  ws = null,
  botId = null,
  skill,
  signals = [],
  pattern = "",
  watch = "",
  proxy,
  successCriterion,
  windowDays = DEFAULT_REVIEW_WINDOW_DAYS,
  rationale,
  evidence,
  now = Date.now(),
} = {}) {
  const days = Number.isInteger(Number(windowDays)) ? Number(windowDays) : DEFAULT_REVIEW_WINDOW_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new Error("windowDays must be a whole number from 1 to 365.");
  }

  let validatedExplicit = [];
  if (evidence !== undefined) {
    if (!Array.isArray(evidence)) throw new Error("evidence must be a list of sources.");
    for (const ev of evidence) {
      const struct = validateSourceStructure(ev, { botId });
      if (!struct.ok) throw new Error(`Invalid skill evidence (${struct.reason}).`);
      if (ws) {
        const check = validateSource(ws, ev);
        if (!check.ok) throw new Error(`Invalid skill evidence (${check.reason}).`);
      }
      validatedExplicit.push(ev);
    }
  }

  const fromSignals = collectSignalEvidence(ws, botId, signals, { limit: 6 });
  const mergedEvidence = dedupeEvidence([...validatedExplicit, ...fromSignals], MAX_EVIDENCE_ITEMS);

  const skillName = String(skill?.name ?? "skill");
  const defaultProxy = watch
    ? `watch:${String(watch).trim()}`
    : pattern
      ? `friction:${String(pattern).trim()}`
      : `friction-rate:${skillName}`;

  const resolvedProxy = safeGuardedText(
    ws,
    proxy !== undefined ? proxy : defaultProxy,
    `friction-rate:${skillName}`,
    240,
    { strict: proxy !== undefined, label: "proxy" },
  );

  const defaultCriterion = `Lower matching friction rate over ${days} days (at least ${MIN_REVIEW_TURNS} turns)`;
  const resolvedCriterion = safeGuardedText(
    ws,
    successCriterion !== undefined ? successCriterion : defaultCriterion,
    defaultCriterion,
    300,
    { strict: successCriterion !== undefined, label: "successCriterion" },
  );

  const defaultRationale =
    mergedEvidence.length > 0
      ? `Created from ${mergedEvidence.length} owner friction signal${mergedEvidence.length === 1 ? "" : "s"} during self-improvement review.`
      : `Created during self-improvement review to address recurring friction for ${skillName}.`;
  const resolvedRationale = safeGuardedText(
    ws,
    rationale !== undefined ? rationale : defaultRationale,
    "Created during self-improvement review.",
    600,
    { strict: rationale !== undefined, label: "rationale" },
  );

  const measure = {
    evidence: mergedEvidence,
    proxy: resolvedProxy,
    successCriterion: resolvedCriterion,
    windowDays: days,
    reviewAfter: new Date(now + days * DAY).toISOString(),
    status: "trial",
    rationale: resolvedRationale,
  };

  const valid = validateSkillMeasure(measure, { ws, botId });
  if (!valid.ok) throw new Error(`Invalid learned skill measure (${valid.reason}).`);
  return valid.value;
}

// ── Near-duplicate consolidation check (merge instead of add) ──

function stemToken(word) {
  let w = word;
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith("es")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  return w;
}

function tokenize(text) {
  const tokens = new Set();
  const raw = String(text ?? "")
    .toLowerCase()
    .replace(/timezones?\b/g, "time zone")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!raw) return tokens;
  for (const part of raw.split(/\s+/)) {
    if (part.length < 2 || STOP_WORDS.has(part)) continue;
    const stemmed = stemToken(part);
    if (stemmed.length >= 2 && !STOP_WORDS.has(stemmed)) tokens.add(stemmed);
  }
  return tokens;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const tok of a) if (b.has(tok)) shared++;
  const union = a.size + b.size - shared;
  return union > 0 ? shared / union : 0;
}

function overlapCoeff(a, b) {
  const minSize = Math.min(a.size, b.size);
  if (!minSize) return 0;
  let shared = 0;
  for (const tok of a) if (b.has(tok)) shared++;
  return shared / minSize;
}

/** Computes similarity metrics between two learned skills for near-duplicate detection. */
export function skillSimilarity(a, b) {
  const nameA = tokenize(a?.name);
  const nameB = tokenize(b?.name);
  const descA = tokenize(a?.description);
  const descB = tokenize(b?.description);
  const bodyA = tokenize(a?.instructions);
  const bodyB = tokenize(b?.instructions);
  const allA = new Set([...nameA, ...descA, ...bodyA]);
  const allB = new Set([...nameB, ...descB, ...bodyB]);

  const nameScore = jaccard(nameA, nameB);
  const descScore = jaccard(descA, descB);
  const bodyScore = jaccard(bodyA, bodyB);
  const allScore = jaccard(allA, allB);
  const bodyOverlap = overlapCoeff(bodyA, bodyB);
  const descOverlap = overlapCoeff(descA, descB);
  const combined = 0.25 * nameScore + 0.35 * descScore + 0.4 * bodyScore;

  const isNearDuplicate =
    combined >= 0.42 ||
    allScore >= 0.45 ||
    (descScore >= 0.5 && bodyOverlap >= 0.45) ||
    (descOverlap >= 0.65 && bodyScore >= 0.35) ||
    (bodyOverlap >= 0.7 && Math.min(bodyA.size, bodyB.size) >= 6);

  return { combined, allScore, nameScore, descScore, bodyScore, bodyOverlap, isNearDuplicate };
}

/** Finds the closest active near-duplicate skill with a different name, or null. */
export function findNearDuplicateSkill(candidate, skills) {
  if (!candidate) return null;
  let best = null;
  for (const existing of activeLearnedSkills(skills)) {
    if (!existing?.name || existing.name === candidate.name) continue;
    const sim = skillSimilarity(candidate, existing);
    if (!sim.isNearDuplicate) continue;
    const rank = Math.max(sim.combined, sim.allScore);
    if (!best || rank > best.score) {
      best = { skill: existing, score: rank, similarity: sim };
    }
  }
  return best;
}

function normalizeLine(line) {
  return String(line ?? "")
    .toLowerCase()
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Merges a near-duplicate candidate skill into an existing active skill, keeping `existing.name`
 * and `existing.at`, merging instructions within SKILL_LIMITS, deduplicating `measure.evidence`,
 * and stamping a new `updatedAt`.
 */
export function mergeLearnedSkill(existing, candidate, { incomingMeasure = null, limits = { description: 600, lines: 80, bytes: 8192 }, now = Date.now(), ws = null } = {}) {
  const description =
    candidate.description && candidate.description.length > (existing.description ?? "").length
      ? candidate.description.slice(0, limits.description)
      : existing.description || candidate.description;

  const existingLines = String(existing.instructions ?? "").replace(/\r\n/g, "\n").trim().split("\n");
  const candidateLines = String(candidate.instructions ?? "").replace(/\r\n/g, "\n").trim().split("\n");
  const seen = new Set(existingLines.map(normalizeLine).filter(Boolean));
  const extraLines = [];
  for (const line of candidateLines) {
    const norm = normalizeLine(line);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    extraLines.push(line);
  }

  let instructions = existingLines.join("\n").trim();
  if (extraLines.length > 0) {
    const combined = [instructions, ...extraLines].filter(Boolean).join("\n");
    const combinedLines = combined.split("\n");
    if (combinedLines.length <= limits.lines && Buffer.byteLength(combined) <= limits.bytes) {
      instructions = combined;
    } else if (candidateLines.length <= limits.lines && Buffer.byteLength(candidate.instructions) <= limits.bytes) {
      instructions = String(candidate.instructions).replace(/\r\n/g, "\n").trim();
    }
  }

  let nextMeasure = existing.measure ? structuredClone(existing.measure) : null;
  if (incomingMeasure) {
    if (!nextMeasure) {
      nextMeasure = structuredClone(incomingMeasure);
    } else {
      nextMeasure.evidence = dedupeEvidence([...(nextMeasure.evidence ?? []), ...(incomingMeasure.evidence ?? [])], MAX_EVIDENCE_ITEMS);
      if (!nextMeasure.proxy && incomingMeasure.proxy) nextMeasure.proxy = incomingMeasure.proxy;
      if (!nextMeasure.successCriterion && incomingMeasure.successCriterion) nextMeasure.successCriterion = incomingMeasure.successCriterion;
      if (!nextMeasure.windowDays) nextMeasure.windowDays = incomingMeasure.windowDays ?? DEFAULT_REVIEW_WINDOW_DAYS;
      if (!nextMeasure.reviewAfter) nextMeasure.reviewAfter = incomingMeasure.reviewAfter;
      if (!nextMeasure.status || nextMeasure.status === "retired") nextMeasure.status = "trial";
      const mergeNote = `Merged related skill "${candidate.name}" into "${existing.name}".`;
      nextMeasure.rationale = safeGuardedText(ws, mergeNote, "Merged near-duplicate skill during review.", 600);
    }
  }

  return {
    name: existing.name,
    description,
    instructions,
    at: existing.at ?? new Date(now).toISOString(),
    updatedAt: nextSkillUpdatedAt(existing, now),
    ...(nextMeasure ? { measure: nextMeasure } : {}),
  };
}

// ── Proxy metrics evaluation (reuses Hill Climber windowStats & judge) ──

function safeCompileRegex(pattern) {
  if (typeof pattern !== "string") return null;
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > 200) return null;
  try {
    return new RegExp(trimmed, "i");
  } catch {
    return null;
  }
}

/** Extracts the watch RegExp for a learned skill from its Hill Climber ledger entry or measure.proxy. */
export function extractWatchForSkill(skill, ledger = []) {
  const target = "skill:" + skill?.name;
  for (let i = ledger.length - 1; i >= 0; i--) {
    const c = ledger[i];
    if (c?.target === target && typeof c.watch === "string" && c.watch.trim()) {
      const re = safeCompileRegex(c.watch);
      if (re) return { regex: re, pattern: c.watch.trim() };
    }
  }
  const proxy = typeof skill?.measure?.proxy === "string" ? skill.measure.proxy.trim() : "";
  if (proxy) {
    const watchPrefix = proxy.match(/^watch:(.+)$/i);
    if (watchPrefix) {
      const re = safeCompileRegex(watchPrefix[1]);
      if (re) return { regex: re, pattern: watchPrefix[1].trim() };
    }
    const slashRe = proxy.match(/\/([^/\n]{1,180})\//);
    if (slashRe) {
      const re = safeCompileRegex(slashRe[1]);
      if (re) return { regex: re, pattern: slashRe[1] };
    }
    const frictionPrefix = proxy.match(/^(?:friction|correction|tool_failure|error):(.+)$/i);
    if (frictionPrefix) {
      const raw = frictionPrefix[1].trim();
      const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = safeCompileRegex(escaped);
      if (re) return { regex: re, pattern: raw };
    }
  }
  return { regex: null, pattern: null };
}

function formatRate(rate) {
  if (rate === null || rate === undefined) return "n/a";
  return `${Number(rate).toFixed(1)}/100`;
}

/**
 * Evaluates a learned skill's proxy metric from Hill Climber's friction ledger,
 * reusing Hill Climber's `windowStats` and `judge` functions directly.
 */
export function evaluateLearnedSkill(
  skill,
  { signals = [], turns = {}, ledger = [], now = Date.now(), minTurns = MIN_REVIEW_TURNS, windowStats, judge } = {},
) {
  if (typeof windowStats !== "function" || typeof judge !== "function") {
    throw new Error("evaluateLearnedSkill requires windowStats and judge from hill-climber.");
  }
  const windowDays = Number.isInteger(skill?.measure?.windowDays) ? skill.measure.windowDays : DEFAULT_REVIEW_WINDOW_DAYS;
  const windowMs = windowDays * DAY;
  const watch = extractWatchForSkill(skill, ledger);

  const reviewMs = skill?.measure?.reviewAfter ? Date.parse(skill.measure.reviewAfter) : NaN;
  const atMs = skill?.at ? Date.parse(skill.at) : NaN;

  // For active trial skills, anchor at reviewAfter - windowDays so restored skills measure from restore time.
  let anchorMs;
  if (skill?.measure?.status === "trial" && Number.isFinite(reviewMs)) {
    anchorMs = reviewMs - windowMs;
  } else if (Number.isFinite(atMs)) {
    anchorMs = atMs;
  } else if (Number.isFinite(reviewMs)) {
    anchorMs = reviewMs - windowMs;
  } else {
    anchorMs = now - windowMs;
  }
  if (anchorMs > now) anchorMs = Number.isFinite(atMs) && atMs <= now ? atMs : now;

  const span = Math.max(windowMs, now - anchorMs);
  const before = windowStats(signals, turns, anchorMs - span, anchorMs, watch.regex);
  const after = windowStats(signals, turns, anchorMs, now, watch.regex);
  const [verdict, reason] = judge(before, after, watch.regex, minTurns);

  const metric = watch.regex ? "watched" : "friction";
  const beforeRate = watch.regex ? before.watchedRate : before.rate;
  const afterRate = watch.regex ? after.watchedRate : after.rate;
  const beforeCount = watch.regex ? (before.watched ?? 0) : before.friction;
  const afterCount = watch.regex ? (after.watched ?? 0) : after.friction;

  let summary;
  if (verdict === "wait") {
    summary = `${after.turns}/${minTurns} turns since start`;
  } else if (before.turns === 0) {
    summary = `${afterCount} matching signal${afterCount === 1 ? "" : "s"} in ${after.turns} turns`;
  } else {
    summary = `${formatRate(beforeRate)} -> ${formatRate(afterRate)} (${after.turns} turns)`;
  }

  return {
    verdict,
    reason,
    metric,
    windowDays,
    anchorAt: new Date(anchorMs).toISOString(),
    before,
    after,
    trend: {
      verdict,
      reason,
      metric,
      beforeRate,
      afterRate,
      beforeCount,
      afterCount,
      beforeTurns: before.turns,
      afterTurns: after.turns,
      minTurns,
      summary,
    },
  };
}

/** Resolves `measure.evidence` entries into inspector-ready link metadata. */
export function resolveEvidenceLinks(ws, evidence) {
  const chats = ws?.state?.chats ?? [];
  const out = [];
  for (const ev of evidence ?? []) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "chat") {
      const res = resolveChatSource(ws, ev);
      if (res.ok) {
        out.push({
          type: "chat",
          chatId: ev.chatId,
          chatTitle: res.chat?.title || "Chat",
          message: res.index,
          messageTime: res.message?.time ?? ev.messageTime,
          botId: ev.botId,
          ...(ev.runId ? { runId: ev.runId } : {}),
          available: true,
        });
      } else {
        const existing = chats.find((c) => c.id === ev.chatId);
        const chatTitle = existing && isOwnerOnlyChat(ws, existing) ? (existing.title || "Chat") : undefined;
        out.push({
          type: "chat",
          chatId: ev.chatId,
          ...(chatTitle ? { chatTitle } : {}),
          message: ev.message,
          messageTime: ev.messageTime,
          botId: ev.botId,
          ...(ev.runId ? { runId: ev.runId } : {}),
          available: false,
          status: "no longer in the chat",
        });
      }
    } else if (ev.type === "tool") {
      out.push({
        type: "tool",
        label: `${ev.tool} (${ev.evidenceId})`,
        available: false,
      });
    } else if (ev.type === "import") {
      out.push({
        type: "import",
        label: `Import: ${ev.provider}${ev.file ? " / " + ev.file : ""}${Number.isInteger(ev.line) ? ":" + ev.line : ""}`,
        available: false,
      });
    } else if (ev.type === "legacy") {
      out.push({
        type: "legacy",
        label: `${ev.file}:${ev.line}`,
        available: false,
      });
    } else if (ev.type === "derived") {
      const refs = Array.isArray(ev.from) ? ev.from.filter((r) => typeof r === "string" && r) : [];
      const label = refs.length <= 2
        ? `Derived from ${refs.join(", ") || "entries"}`
        : `Derived from ${refs.slice(0, 2).join(", ")} (+${refs.length - 2})`;
      out.push({
        type: "derived",
        label,
        available: false,
      });
    }
  }
  return out;
}

// ── Daily `skills-review` Upkeep pass (Continuity 4 runner) ──

/** Returns true when a learned skill is active and its `measure.reviewAfter` timestamp has passed. */
export function isSkillDueForReview(skill, now = Date.now()) {
  if (!isActiveLearnedSkill(skill)) return false;
  const reviewAfter = skill?.measure?.reviewAfter;
  if (typeof reviewAfter !== "string" || !reviewAfter.trim()) return false;
  const ms = Date.parse(reviewAfter);
  return Number.isFinite(ms) && ms <= now;
}

/**
 * Registers the daily `skills-review` upkeep pass on Continuity 4's `Upkeep` runner.
 * Zero model calls (`usesModel: false`, `tools: "none"`), while honoring every Continuity 4
 * runner guard including the daily API-priced cost cap (`honorCostCap: true`).
 */
export function createSkillsReviewUpkeepPass(ws) {
  return {
    id: "skills-review",
    scopes: ["bot"],
    cadence: "daily",
    tools: "none",
    usesModel: false,
    honorCostCap: true,
    due({ botId, now = Date.now() }) {
      const bot = (ws?.state?.bots ?? []).find((b) => b.id === botId);
      if (!bot?.learnedSkills?.length) return false;
      return bot.learnedSkills.some((s) => isSkillDueForReview(s, now));
    },
    async run({ botId, now = Date.now() }) {
      const bot = (ws?.state?.bots ?? []).find((b) => b.id === botId);
      if (!bot?.learnedSkills?.length) return { targets: [], workspaceOps: [] };
      const dueSkills = bot.learnedSkills.filter((s) => isSkillDueForReview(s, now));
      if (!dueSkills.length) return { targets: [], workspaceOps: [] };

      const hc = ws?.hillClimber;
      if (!hc || typeof hc.windowStats !== "function" || typeof hc.judge !== "function") {
        return { targets: [], workspaceOps: [] };
      }

      const signals = hc.signals(botId);
      const turns = hc.state(botId)?.turns ?? {};
      const ledger = hc.ledger(botId, Infinity);
      const workspaceOps = [];
      let keptCount = 0;
      let retiredCount = 0;
      let extendedCount = 0;

      for (const skill of dueSkills) {
        const currentMeasure = skill.measure;
        const evalResult = evaluateLearnedSkill(skill, {
          signals,
          turns,
          ledger,
          now,
          windowStats: hc.windowStats,
          judge: hc.judge,
        });
        const windowDays = Number.isInteger(currentMeasure?.windowDays) ? currentMeasure.windowDays : DEFAULT_REVIEW_WINDOW_DAYS;
        const nextMeasure = structuredClone(currentMeasure);

        if (evalResult.verdict === "keep") {
          nextMeasure.status = "kept";
          nextMeasure.reviewAfter = new Date(now + Math.max(windowDays * 3, KEPT_RECHECK_WINDOW_DAYS) * DAY).toISOString();
          nextMeasure.rationale = safeGuardedText(
            ws,
            `Kept after ${windowDays}d review: ${evalResult.reason} (${evalResult.trend.summary}).`,
            "Kept after review window.",
            600,
          );
          keptCount++;
        } else if (evalResult.verdict === "revert") {
          nextMeasure.status = "retired";
          nextMeasure.rationale = safeGuardedText(
            ws,
            `Retired after ${windowDays}d review: ${evalResult.reason} (${evalResult.trend.summary}).`,
            "Retired after missing review criterion.",
            600,
          );
          retiredCount++;
        } else {
          nextMeasure.status = currentMeasure.status === "kept" ? "kept" : "trial";
          nextMeasure.reviewAfter = new Date(now + windowDays * DAY).toISOString();
          nextMeasure.rationale = safeGuardedText(
            ws,
            `Extended review by ${windowDays}d: ${evalResult.reason}.`,
            "Extended review window pending more turns.",
            600,
          );
          extendedCount++;
        }

        const expectedUpdatedAt = skillConcurrencyToken(skill);

        workspaceOps.push({
          kind: "skill-measure",
          botId,
          id: skill.name,
          expectedUpdatedAt,
          patch: { measure: nextMeasure },
          inverse: { measure: structuredClone(currentMeasure) },
        });
      }

      if (!workspaceOps.length) return { targets: [], workspaceOps: [] };

      const parts = [];
      if (keptCount) parts.push(`${keptCount} kept`);
      if (retiredCount) parts.push(`${retiredCount} retired`);
      if (extendedCount) parts.push(`${extendedCount} extended`);
      return {
        targets: [],
        workspaceOps,
        summary: `Reviewed ${workspaceOps.length} learned skill${workspaceOps.length === 1 ? "" : "s"} (${parts.join(", ")}).`.slice(0, 140),
      };
    },
  };
}
