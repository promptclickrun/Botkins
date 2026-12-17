// Proactive run traces (Spec S18, §3.3, §4, §9): append-only JSONL in memory/<botId>/traces.jsonl,
// capped at 1 MiB and retained for 30 days. Stores wake reason, sources (tool + evidenceId, url only
// when fetched in that run), owner-only candidate previews, filters, controlled reason codes and outcome.
// No raw tool results, action prompts, rules or provider responses. Migration omits previews.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { failureWords } from "./upkeep-failure.mjs";
import { safeStopReason } from "./model-json.mjs";
import { isPreciseLocationText, isSensitiveText, scrubText } from "./continuity-guard.mjs";

export const PROACTIVE_TRACES_CAPABILITY = "proactive-traces-v1";
export const TRACES_FILE = "traces.jsonl";
export const TRACE_MAX_BYTES = 1024 * 1024; // 1 MiB
export const TRACE_RETENTION_DAYS = 30;
const TRACE_RETENTION_MS = TRACE_RETENTION_DAYS * 86_400_000;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const BOT_ID_RE = /^[\w-]{1,80}$/;
const OPAQUE_ID_RE = /^[a-zA-Z0-9:._-]{1,120}$/;
const TOOL_NAME_RE = /^[a-zA-Z0-9:._/-]{1,120}$/;

const TRACE_WAKE_REASONS = new Set(["signal", "signals", "context", "review", "sweep", "check", "brief", "scheduled", "manual", "retry", "geofence"]);
const TRACE_OUTCOMES = new Set(["alerted", "held", "silenced", "silent", "deferred", "failed"]);
const TRACE_CANDIDATE_STATUSES = new Set(["selected", "held", "silenced", "deduped", "outranked", "rejected"]);
const TRACE_VERIFICATION_STATUSES = new Set(["verified", "secondary_lead", "gentle_check", "secondary_only", "unverified", "failed"]);
const TRACE_FILTER_NAMES = new Set([
  "verification",
  "declined",
  "dedupe",
  "hard_silence",
  "rate_limit",
  "quiet_hours",
  "active_hours",
  "busy",
  "closing",
  "inactive",
  "no_changes",
  "private_feed",
  "freshness",
  "permissions",
  "invalid",
  "ranking",
  "run",
]);
const TRACE_FILTER_STAGES = new Set(["term", "model", "error"]);
const REPAIRS = new Set(["record_path", "quote_mismatch"]);
const VERIFICATION_DETAILS = new Set([
  ...Object.keys(failureWords), ...REPAIRS, "invalid_verdict", "repair_changed", "no_primary", "missing_read",
  "source_role", "source_restricted", "unsupported_claim", "uncited_claim", "other_record", "personal_only",
  "missing_anchor", "claim_coverage", "upkeep_disabled", "packet_too_large", "no_model", "empty_reply", "invalid_json", "primary_available",
]);
export const TRACE_REASON_CODES = new Set([
  "unsupported_evidence",
  "secondary_only",
  "unverified",
  "failed",
  "pending_unrechecked",
  "missing_primary_evidence",
  "verifier_unavailable",
  "mismatched_primary_evidence",
  "not_gentle_question",
  "unverified_lead",
  "no_primary_source",
  "rule_match",
  "model_match",
  "silence_check_failed",
  "run_failed",
]);

/** Generates a 26-char Crockford base32 ULID for `trc_<ULID>` (Spec §4). */
export function makeUlid(now = Date.now()) {
  let time = Math.max(0, Math.floor(Number.isFinite(now) ? now : Date.now()));
  let prefix = "";
  for (let i = 0; i < 10; i++) {
    prefix = CROCKFORD[time % 32] + prefix;
    time = Math.floor(time / 32);
  }
  const bytes = randomBytes(10);
  let bits = 0;
  let value = 0;
  let suffix = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && suffix.length < 16) {
      bits -= 5;
      suffix += CROCKFORD[(value >>> bits) & 31];
    }
  }
  while (suffix.length < 16) suffix += CROCKFORD[0];
  return prefix + suffix;
}

const cleanStr = (value, max) => {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
};

const cleanOpaqueId = (value) => {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return OPAQUE_ID_RE.test(trimmed) ? trimmed : "";
};

const cleanToolName = (value) => {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return TOOL_NAME_RE.test(trimmed) ? trimmed : "";
};

const cleanReasonCode = (value) => {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().toLowerCase();
  return TRACE_REASON_CODES.has(trimmed) ? trimmed : "";
};

/** Validates a fetched URL (http/https only, stripped of credentials, query string, and hash, capped at 500 chars). */
export function safeFetchedUrl(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    const out = parsed.toString();
    return out.length <= 500 ? out : "";
  } catch {
    return "";
  }
}

const FETCH_TOOL_NAMES = new Set([
  "web_fetch",
  "fetch_url",
  "fetch_page",
  "http_get",
  "http_fetch",
  "get_url",
  "read_url",
  "open_url",
  "fetch",
]);
const FETCH_TOOL_SUFFIX_RE = /(?:^|__|_)(?:web_fetch|fetch_url|fetch_page|http_get|http_fetch|get_url|read_url)$/;

function isExplicitFetchTool(toolName) {
  if (typeof toolName !== "string" || !toolName.trim()) return false;
  const lower = toolName.trim().toLowerCase();
  const sep = lower.indexOf("__");
  const base = sep >= 0 ? lower.slice(sep + 2) : lower;
  return FETCH_TOOL_NAMES.has(base) || FETCH_TOOL_SUFFIX_RE.test(lower);
}

/**
 * Extracts a fetched URL only when fetch provenance is established:
 * either the non-error tool result explicitly reports a fetched URL, or a
 * positively identified URL-fetch tool succeeded with a URL argument.
 * Arbitrary URL-valued arguments on non-fetch tools are omitted.
 */
export function extractFetchedUrl(toolName, args, result) {
  if (result && typeof result === "object" && (result.isError === true || result.ok === false || (typeof result.error === "string" && result.error))) {
    return "";
  }
  if (result && typeof result === "object") {
    const direct = safeFetchedUrl(result.fetchedUrl);
    if (direct) return direct;
    if (result.fetched === true || typeof result.status === "number") {
      for (const key of ["finalUrl", "responseUrl", "url"]) {
        const clean = safeFetchedUrl(result[key]);
        if (clean) return clean;
      }
    }
  }
  if (!isExplicitFetchTool(toolName)) return "";
  if (!args || typeof args !== "object") return "";
  for (const key of ["url", "uri"]) {
    const clean = safeFetchedUrl(args[key]);
    if (clean) return clean;
  }
  return "";
}

function tracesPath(ws, botId, create = false) {
  if (ws?.bot) ws.bot(botId);
  if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) throw new Error("Unknown bot");
  const base = join(realpathSync(ws.dir), "memory");
  const folder = join(base, botId);
  for (const dir of [base, folder]) {
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (realpathSync(dir) !== dir) throw new Error("The bot memory folder must be inside its own workspace.");
  }
  return join(folder, TRACES_FILE);
}

function clearTracesFile(ws, botId) {
  let path;
  try {
    path = tracesPath(ws, botId, false);
    const st = lstatSync(path);
    if (!st.isFile() || st.nlink !== 1) return;
    rmSync(path, { force: true });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

/** Reads the raw JSONL text safely (regular file, nlink === 1, O_NOFOLLOW, up to TRACE_MAX_BYTES). */
export function readTracesRaw(ws, botId) {
  let fd;
  try {
    const path = tracesPath(ws, botId, false);
    if (!lstatSync(path).isFile()) throw new Error("Use a regular trace file.");
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > TRACE_MAX_BYTES * 2) {
      throw new Error("Trace file is invalid or exceeds the size limit.");
    }
    const bytes = Buffer.alloc(stat.size);
    let count = 0;
    while (count < bytes.length) {
      const n = readSync(fd, bytes, count, bytes.length - count, null);
      if (!n) break;
      count += n;
    }
    return bytes.toString("utf8", 0, count);
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Writes the raw JSONL text safely and atomically (`wx`, `0o600`, rename). Used by append, prune, and node-convert. */
export function writeTracesRaw(ws, botId, text) {
  if (typeof text !== "string") throw new Error("Traces must be text.");
  if (Buffer.byteLength(text, "utf8") > TRACE_MAX_BYTES) throw new Error("Trace file exceeds 1 MiB.");
  if (!text) {
    clearTracesFile(ws, botId);
    return;
  }
  const path = tracesPath(ws, botId, true);
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.nlink !== 1) throw new Error("Use a regular trace file.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function sanitizeSource(entry) {
  if (!entry || typeof entry !== "object") return null;
  const tool = cleanToolName(entry.tool);
  const evidenceId = cleanOpaqueId(entry.evidenceId);
  if (!tool || !evidenceId) return null;
  const url = safeFetchedUrl(entry.url);
  return { tool, evidenceId, ...(url && { url }) };
}

function verificationDetails({ detailCode, stopReason, replyLength }) {
  if (!VERIFICATION_DETAILS.has(detailCode)) return {};
  if (["invalid_json", "empty_reply", "invalid_verdict"].includes(detailCode) && Number.isSafeInteger(replyLength) && replyLength >= 0) {
    return { detailCode, replyLength, stopReason: safeStopReason(stopReason) };
  }
  return { detailCode };
}

export function tracePreview(value, max = 4000) {
  if (typeof value !== "string" || !value) return "";
  const text = scrubText(value.replace(/\s+/g, " ")).replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[link]");
  if (isSensitiveText(text) || isPreciseLocationText(text)) return "";
  return text.slice(0, max).trimEnd();
}

function sanitizeCandidate(entry, validSourceIds, includePreview) {
  if (!entry || typeof entry !== "object") return null;
  const id = cleanOpaqueId(entry.id);
  if (!id) return null;
  const status = TRACE_CANDIDATE_STATUSES.has(entry.status) ? entry.status : "rejected";
  const filter = TRACE_FILTER_NAMES.has(entry.filter) ? entry.filter : "";
  const reason = cleanReasonCode(entry.reason);
  const title = includePreview && tracePreview(entry.title, 120);
  const body = includePreview && tracePreview(entry.body, 240);
  const refs = Array.isArray(entry.refs)
    ? [...new Set(entry.refs.map(cleanOpaqueId).filter((ref) => ref && validSourceIds.has(ref)))].slice(0, 8)
    : [];
  let verification;
  if (entry.verification && typeof entry.verification === "object") {
    const vStatus = TRACE_VERIFICATION_STATUSES.has(entry.verification.status) ? entry.verification.status : "";
    const rawEvId = cleanOpaqueId(entry.verification.evidenceId);
    const evidenceId = rawEvId && validSourceIds.has(rawEvId) ? rawEvId : "";
    verification = {
      ...(vStatus && { status: vStatus }),
      ...(evidenceId && { evidenceId }),
      ...(typeof entry.verification.pending === "boolean" && { pending: entry.verification.pending }),
      ...(typeof entry.verification.rechecked === "boolean" && { rechecked: entry.verification.rechecked }),
    };
    if (!Object.keys(verification).length) verification = undefined;
  }
  return {
    id,
    status,
    ...(title && { title }),
    ...(body && { body }),
    ...(refs.length && { refs }),
    ...(verification && { verification }),
    ...(entry.refIssue === "uncited_evidence_id" && { refIssue: entry.refIssue }),
    ...(entry.auditDropped === true && { auditDropped: true }),
    ...(REPAIRS.has(entry.repair) && { repair: entry.repair }),
    ...verificationDetails(entry),
    ...(filter && { filter }),
    ...(reason && { reason }),
  };
}

const FILTER_RESULT_MAP = {
  pass: "pass",
  hold: "hold",
  held: "hold",
  drop: "drop",
  filtered: "drop",
  silenced: "drop",
  defer: "defer",
  deferred: "defer",
};

function sanitizeFilter(entry) {
  if (!entry || typeof entry !== "object") return null;
  const name = TRACE_FILTER_NAMES.has(entry.name) ? entry.name : "";
  if (!name) return null;
  const result = FILTER_RESULT_MAP[entry.result] ?? "pass";
  const count = Number.isInteger(entry.count) && entry.count >= 0 ? entry.count : undefined;
  const stage = TRACE_FILTER_STAGES.has(entry.stage) ? entry.stage : "";
  const reason = cleanReasonCode(entry.reason);
  return {
    name,
    result,
    ...(count !== undefined && { count }),
    ...(stage && { stage }),
    ...verificationDetails(entry),
    ...(reason && { reason }),
  };
}

function buildTraceSummary({ wakeReason, outcome, sources, candidates, filters }) {
  const parts = ["Proactive check (" + wakeReason + "): " + outcome];
  if (sources.length) parts.push(sources.length + (sources.length === 1 ? " source read" : " sources read"));
  if (candidates.length) parts.push(candidates.length + (candidates.length === 1 ? " candidate" : " candidates"));
  const tripped = filters.filter((f) => f.result !== "pass");
  if (tripped.length) parts.push("filtered by " + tripped.map((f) => f.name).join(", "));
  return cleanStr(parts.join("; "), 600);
}

/** Builds an owner trace from display fields and host-recorded metadata. */
export function buildTraceRecord(botId, input, now = Date.now()) {
  const at = Number.isFinite(input?.at) ? input.at : now;
  const iso = new Date(at).toISOString();
  const wakeReason = TRACE_WAKE_REASONS.has(input?.wakeReason) ? input.wakeReason : "check";
  const outcome = TRACE_OUTCOMES.has(input?.outcome) ? input.outcome : "silent";
  const runId = cleanOpaqueId(input?.runId);
  const person = input?.person === "owner" || !input?.person ? "owner" : cleanOpaqueId(input.person) || "owner";
  const sources = (Array.isArray(input?.sources) ? input.sources : [])
    .map(sanitizeSource)
    .filter(Boolean)
    .slice(0, 64);
  const validSourceIds = new Set(sources.map((s) => s.evidenceId));
  const candidates = (Array.isArray(input?.candidates) ? input.candidates : [])
    .map((entry) => sanitizeCandidate(entry, validSourceIds, person === "owner"))
    .filter(Boolean)
    .slice(0, 12);
  const filters = (Array.isArray(input?.filters) ? input.filters : [])
    .map(sanitizeFilter)
    .filter(Boolean)
    .slice(0, 24);
  const fetchedUrl = safeFetchedUrl(input?.fetchedUrl) || sources.find((s) => s.url)?.url || "";
  let delivery;
  if (input?.delivery && typeof input.delivery === "object") {
    const to = input.delivery.to === "feed" ? "feed" : input.delivery.to === "chat" ? "chat" : "";
    const chatId = cleanOpaqueId(input.delivery.chatId);
    const itemId = cleanOpaqueId(input.delivery.itemId);
    if (to || chatId || itemId) {
      delivery = { ...(to && { to }), ...(chatId && { chatId }), ...(itemId && { itemId }) };
    }
  }
  const id = cleanOpaqueId(input?.id) || "trc_" + makeUlid(at);
  const text = buildTraceSummary({ wakeReason, outcome, sources, candidates, filters });
  return {
    v: 1,
    id,
    kind: "trace",
    text,
    confidence: 1,
    sensitivity: "normal",
    source: { type: "tool", ...(fetchedUrl && { url: fetchedUrl }) },
    by: "bot",
    bots: [botId],
    createdAt: iso,
    observedAt: iso,
    updatedAt: iso,
    runId,
    person,
    wakeReason,
    ...(typeof input?.sweep === "boolean" && { sweep: input.sweep }),
    sources,
    candidates,
    filters,
    outcome,
    ...(delivery && { delivery }),
  };
}

function sanitizeStoredRecord(entry, botId) {
  if (!entry || typeof entry !== "object" || entry.kind !== "trace" || typeof entry.id !== "string") return null;
  const at = entryTime(entry);
  if (!at) return null;
  const targetBot = BOT_ID_RE.test(String(botId || ""))
    ? botId
    : Array.isArray(entry.bots) && BOT_ID_RE.test(String(entry.bots[0] || ""))
      ? entry.bots[0]
      : "";
  if (!targetBot) return null;
  return buildTraceRecord(
    targetBot,
    {
      id: entry.id,
      at,
      runId: entry.runId,
      person: entry.person,
      wakeReason: entry.wakeReason,
      sweep: entry.sweep,
      sources: entry.sources,
      candidates: entry.candidates,
      filters: entry.filters,
      outcome: entry.outcome,
      fetchedUrl: entry.source?.url,
      delivery: entry.delivery,
    },
    at,
  );
}

function parseJsonl(raw) {
  if (!raw) return [];
  const entries = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && parsed.kind === "trace" && typeof parsed.id === "string") {
        entries.push(parsed);
      }
    } catch {
      // Ignore malformed trailing or corrupt lines.
    }
  }
  return entries;
}

function entryTime(entry) {
  const ts = Date.parse(entry?.observedAt || entry?.createdAt || "");
  return Number.isFinite(ts) ? ts : 0;
}

function serializeCapped(entries, now = Date.now()) {
  const cutoff = now - TRACE_RETENTION_MS;
  const fresh = entries.filter((entry) => entryTime(entry) >= cutoff);
  const lines = fresh.map((entry) => JSON.stringify(entry));
  let totalBytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0);
  let start = 0;
  while (start < lines.length && totalBytes > TRACE_MAX_BYTES) {
    totalBytes -= Buffer.byteLength(lines[start], "utf8") + 1;
    start++;
  }
  const kept = lines.slice(start);
  return kept.length ? kept.join("\n") + "\n" : "";
}

/**
 * Pure retention, sanitization, and optional identity-rebind helper for raw JSONL
 * (used on migration import/export and maintenance).
 */
export function sanitizeTracesRaw(botId, raw, now = Date.now(), { chatIdMap, runIdMap, local = false } = {}) {
  if (!raw) return "";
  const cutoff = now - TRACE_RETENTION_MS;
  const retained = [];
  for (const entry of parseJsonl(raw)) {
    if (entryTime(entry) < cutoff) continue;
    if ((entry.person ?? "owner") !== "owner") continue;
    let candidate = entry;
    const remappedChatId =
      candidate.delivery?.chatId && chatIdMap?.has?.(candidate.delivery.chatId)
        ? chatIdMap.get(candidate.delivery.chatId)
        : null;
    const remappedRunId =
      candidate.runId && runIdMap?.has?.(candidate.runId)
        ? runIdMap.get(candidate.runId)
        : null;
    if (remappedChatId || remappedRunId) {
      candidate = {
        ...candidate,
        ...(remappedRunId && { runId: remappedRunId }),
        ...(remappedChatId && { delivery: { ...candidate.delivery, chatId: remappedChatId } }),
      };
    }
    const clean = sanitizeStoredRecord(candidate, botId);
    if (clean && !local) for (const c of clean.candidates) {
      delete c.title;
      delete c.body;
    }
    if (clean) retained.push(clean);
  }
  return serializeCapped(retained, now);
}

/**
 * Prunes expired (>30 days), non-owner, or oversized rows in `memory/<botId>/traces.jsonl`
 * independently of new runs, rewrites (or removes when empty) if changed, and returns retained JSONL.
 */
export function pruneTraces(ws, botId, now = Date.now()) {
  const raw = readTracesRaw(ws, botId);
  if (!raw) return "";
  const pruned = sanitizeTracesRaw(botId, raw, now, { local: true });
  if (pruned !== raw) {
    writeTracesRaw(ws, botId, pruned);
  }
  return pruned;
}

/** Prunes expired traces across every bot in the workspace (startup and periodic maintenance). */
export function pruneAllTraces(ws, now = Date.now()) {
  if (!ws?.dir) return 0;
  const botIds = new Set();
  for (const bot of ws.state?.bots ?? []) {
    if (bot?.id && BOT_ID_RE.test(bot.id)) botIds.add(bot.id);
  }
  try {
    const memoryDir = join(realpathSync(ws.dir), "memory");
    for (const entry of readdirSync(memoryDir, { withFileTypes: true })) {
      if (entry.isDirectory() && BOT_ID_RE.test(entry.name)) botIds.add(entry.name);
    }
  } catch {
    // memory/ may not exist yet on a fresh workspace.
  }
  let prunedCount = 0;
  for (const botId of botIds) {
    try {
      const before = readTracesRaw(ws, botId);
      if (!before) continue;
      const after = pruneTraces(ws, botId, now);
      if (after !== before) prunedCount++;
    } catch {
      // Best-effort per-bot maintenance.
    }
  }
  return prunedCount;
}

/** Reads retained, sanitized traces JSONL for export (prunes expired rows first). */
export function readRetainedTracesRaw(ws, botId, now = Date.now()) {
  return sanitizeTracesRaw(botId, pruneTraces(ws, botId, now), now);
}

/** Appends one sanitized proactive run trace to `memory/<botId>/traces.jsonl`, enforcing 30-day retention and 1 MiB cap. */
export function appendTrace(ws, botId, input, now = Date.now()) {
  const record = buildTraceRecord(botId, input, now);
  let existing = [];
  try {
    existing = parseJsonl(sanitizeTracesRaw(botId, readTracesRaw(ws, botId), now, { local: true }));
  } catch {
    existing = [];
  }
  if (record.runId && existing.some((entry) => entry.runId === record.runId)) {
    return existing.find((entry) => entry.runId === record.runId);
  }
  // The in-memory transition cache is cold after a restart. Keep a continuous
  // quiet period as one trace even when the host restarted in the middle of it.
  const previous = existing.at(-1);
  if (input?.firstSkip && previous && !previous.runId && previous.outcome === "deferred" &&
      previous.filters[0]?.name === record.filters[0]?.name) return previous;
  existing.push(record);
  const serialized = serializeCapped(existing, now);
  writeTracesRaw(ws, botId, serialized);
  return record;
}

/** Reads all retained owner traces for `botId`, newest first, pruning expired records on read. */
export function readTraces(ws, botId, { now = Date.now(), person = "owner", prune = true } = {}) {
  const cutoff = now - TRACE_RETENTION_MS;
  const raw = prune ? pruneTraces(ws, botId, now) : readTracesRaw(ws, botId);
  const entries = parseJsonl(raw)
    .map((entry) => sanitizeStoredRecord(entry, botId))
    .filter((entry) => {
      if (!entry || entryTime(entry) < cutoff) return false;
      if (person && (entry.person ?? "owner") !== person) return false;
      return true;
    });
  entries.sort((a, b) => entryTime(b) - entryTime(a));
  return entries;
}

function parseInstant(value, endOfDay = false) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsed = Date.parse(trimmed + (endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z"));
    return Number.isFinite(parsed) ? parsed : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Resolves display text for a delivered owner card in memory ONLY (never persisted to traces.jsonl
 * or exported), strictly from an owner-authorized Feed card or private owner chat message.
 */
function resolveAuthorizedCardText(ws, botId, entry) {
  if (!ws || !entry?.delivery || (entry.outcome !== "alerted" && !(entry.outcome === "silent" && entry.delivery.to === "feed"))) return "";
  if (entry.delivery.itemId) {
    const items = ws.board?.items ?? ws.state?.board ?? [];
    const item = items.find((row) => row && row.id === entry.delivery.itemId && row.botId === botId);
    if (!item) return "";
    if (entry.runId && item.proactiveRunId && item.proactiveRunId !== entry.runId) return "";
    if (item.spaceId && ws.spaces?.get) {
      const space = ws.spaces.get(item.spaceId);
      if (space && space.owner && space.owner !== "owner") return "";
    }
    return cleanStr([item.title, item.summary].filter(Boolean).join(" "), 240);
  }
  if (entry.delivery.chatId) {
    let chat = null;
    if (Array.isArray(ws.state?.chats)) {
      chat = ws.state.chats.find((c) => c.id === entry.delivery.chatId) ?? null;
    } else {
      try {
        chat = ws.chat?.(entry.delivery.chatId) ?? null;
      } catch {
        chat = null;
      }
    }
    if (!chat || chat.botId !== botId || chat.channel) return "";
    if (chat.createdBy && chat.createdBy !== "owner") return "";
    let invitedCount = 0;
    try {
      invitedCount = ws.chatPeople?.(chat.id)?.invited?.length ?? 0;
    } catch {
      return "";
    }
    if (invitedCount > 0) return "";
    const msg = (chat.messages ?? []).findLast(
      (m) =>
        m?.role === "assistant" &&
        (m.alert?.runId
          ? m.alert.runId === entry.runId
          : m.proactiveRunId === entry.runId || m.runId === entry.runId),
    );
    if (!msg?.text) return "";
    const first = String(msg.text).split("\n")[0] ?? "";
    return cleanStr(first, 160);
  }
  return "";
}

function matchesQuery(entry, needle, cardText = "") {
  if (!needle) return true;
  const hay = [
    entry.id,
    entry.runId,
    entry.wakeReason,
    entry.outcome,
    entry.text,
    cardText,
    entry.delivery?.chatId,
    entry.delivery?.itemId,
    ...(entry.sources ?? []).flatMap((s) => [s.tool, s.evidenceId, s.url]),
    ...(entry.candidates ?? []).flatMap((c) => [c.id, c.title, c.body, c.status, c.filter, c.reason, c.detailCode, c.verification?.status, c.verification?.evidenceId]),
    ...(entry.filters ?? []).flatMap((f) => [f.name, f.result, f.reason, f.detailCode]),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  const terms = needle.toLowerCase().split(/\s+/).filter(Boolean);
  return terms.every((term) => hay.includes(term));
}

/** Queries a bot's owner run traces by runId, itemId/cardId, chatId, time window, outcome, or topic keywords. */
export function queryTraces(ws, botId, query = {}, now = Date.now()) {
  const entries = readTraces(ws, botId, { now, person: "owner" });
  const runId = cleanStr(query?.runId, 120);
  const itemId = cleanStr(query?.itemId || query?.cardId, 120);
  const chatId = cleanStr(query?.chatId, 120);
  const outcome = cleanStr(query?.outcome, 40);
  const needle = cleanStr(query?.query || query?.topic, 200);
  const date = cleanStr(query?.date, 40);
  const since = date ? parseInstant(date, false) : parseInstant(query?.since, false);
  const until = date ? parseInstant(date, true) : parseInstant(query?.until, true);
  const limit = Math.max(1, Math.min(50, Number.isInteger(query?.limit) ? query.limit : 10));

  const filtered = entries.filter((entry) => {
    if (runId && entry.runId !== runId && entry.id !== runId) return false;
    if (itemId && entry.delivery?.itemId !== itemId) return false;
    if (chatId && entry.delivery?.chatId !== chatId) return false;
    if (outcome && entry.outcome !== outcome) return false;
    const at = entryTime(entry);
    if (since !== null && at < since) return false;
    if (until !== null && at > until) return false;
    if (needle && !matchesQuery(entry, needle, resolveAuthorizedCardText(ws, botId, entry))) return false;
    return true;
  });
  return filtered.slice(0, limit);
}

/** Looks up one owner run trace by `runId` (or trace `id`). */
export function findTrace(ws, botId, runId, now = Date.now()) {
  const clean = cleanStr(runId, 120);
  if (!clean) return null;
  return readTraces(ws, botId, { now, person: "owner" }).find((entry) => entry.runId === clean || entry.id === clean) ?? null;
}
