// Proactive run traces (Spec S18, §3.3, §4, §9): append-only JSONL in memory/<botId>/traces.jsonl,
// capped at 1 MiB and retained for 30 days. Stores wake reason, sources (tool + evidenceId, url only
// when fetched in that run), candidates by opaque id, filters and results, and outcome.
// Never stores evidence text, raw tool output, email/message bodies, or prompt text.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";

export const PROACTIVE_TRACES_CAPABILITY = "proactive-traces-v1";
export const TRACES_FILE = "traces.jsonl";
export const TRACE_MAX_BYTES = 1024 * 1024; // 1 MiB
export const TRACE_RETENTION_DAYS = 30;
const TRACE_RETENTION_MS = TRACE_RETENTION_DAYS * 86_400_000;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const BOT_ID_RE = /^[\w-]{1,80}$/;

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

/** Extracts an explicitly fetched URL from tool arguments when a fetch tool was called. */
export function extractFetchedUrl(args) {
  if (!args || typeof args !== "object") return "";
  for (const key of ["url", "uri", "href", "endpoint"]) {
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

/** Writes the raw JSONL text safely and atomically (`wx`, `0o600`, rename). Used by append and node-convert. */
export function writeTracesRaw(ws, botId, text) {
  if (typeof text !== "string") throw new Error("Traces must be text.");
  if (Buffer.byteLength(text, "utf8") > TRACE_MAX_BYTES) throw new Error("Trace file exceeds 1 MiB.");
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
  const tool = cleanStr(entry.tool, 120);
  const evidenceId = cleanStr(entry.evidenceId, 120);
  if (!tool || !evidenceId) return null;
  const url = safeFetchedUrl(entry.url);
  return { tool, evidenceId, ...(url && { url }) };
}

function sanitizeCandidate(entry) {
  if (!entry || typeof entry !== "object") return null;
  const id = cleanStr(entry.id, 80);
  if (!id) return null;
  const status = ["selected", "held", "silenced", "deduped", "outranked", "rejected"].includes(entry.status) ? entry.status : "rejected";
  const method = cleanStr(entry.method, 40);
  const filter = cleanStr(entry.filter, 60);
  const reason = cleanStr(entry.reason, 160);
  const refs = Array.isArray(entry.refs)
    ? entry.refs.map((r) => cleanStr(r, 120)).filter(Boolean).slice(0, 8)
    : [];
  let verification;
  if (entry.verification && typeof entry.verification === "object") {
    const vStatus = cleanStr(entry.verification.status, 40);
    const primarySource = cleanStr(entry.verification.primarySource, 120);
    const vReason = cleanStr(entry.verification.reason, 160);
    verification = {
      ...(vStatus && { status: vStatus }),
      ...(primarySource && { primarySource }),
      ...(typeof entry.verification.pending === "boolean" && { pending: entry.verification.pending }),
      ...(typeof entry.verification.rechecked === "boolean" && { rechecked: entry.verification.rechecked }),
      ...(vReason && { reason: vReason }),
    };
    if (!Object.keys(verification).length) verification = undefined;
  }
  const score = typeof entry.score === "number" && Number.isFinite(entry.score) ? Math.round(entry.score) : undefined;
  return {
    id,
    status,
    ...(method && { method }),
    ...(refs.length && { refs }),
    ...(score !== undefined && { score }),
    ...(verification && { verification }),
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
  const name = cleanStr(entry.name, 60);
  if (!name) return null;
  const result = FILTER_RESULT_MAP[entry.result] ?? "pass";
  const count = Number.isInteger(entry.count) && entry.count >= 0 ? entry.count : undefined;
  const stage = cleanStr(entry.stage, 40);
  const matched = cleanStr(entry.matched, 120);
  const reason = cleanStr(entry.reason, 160);
  return {
    name,
    result,
    ...(count !== undefined && { count }),
    ...(stage && { stage }),
    ...(matched && { matched }),
    ...(reason && { reason }),
  };
}

function buildTraceSummary({ wakeReason, outcome, sources, candidates, filters, topic }) {
  const parts = ["Proactive check (" + wakeReason + "): " + outcome];
  if (sources.length) parts.push(sources.length + (sources.length === 1 ? " source read" : " sources read"));
  if (candidates.length) parts.push(candidates.length + (candidates.length === 1 ? " candidate" : " candidates"));
  const tripped = filters.filter((f) => f.result !== "pass");
  if (tripped.length) parts.push("filtered by " + tripped.map((f) => f.name).join(", "));
  if (outcome === "alerted" && topic) parts.push("headline: " + topic);
  return cleanStr(parts.join("; "), 600);
}

/** Builds a Spec §4 / S18 `kind: "trace"` record with zero evidence text. */
export function buildTraceRecord(botId, input, now = Date.now()) {
  const at = Number.isFinite(input?.at) ? input.at : now;
  const iso = new Date(at).toISOString();
  const wakeReason = cleanStr(input?.wakeReason, 40) || "check";
  const outcome = ["alerted", "held", "silenced", "silent", "deferred", "failed"].includes(input?.outcome)
    ? input.outcome
    : "silent";
  const runId = cleanStr(input?.runId, 120);
  const person = cleanStr(input?.person, 80) || "owner";
  const sources = (Array.isArray(input?.sources) ? input.sources : [])
    .map(sanitizeSource)
    .filter(Boolean)
    .slice(0, 32);
  const candidates = (Array.isArray(input?.candidates) ? input.candidates : [])
    .map(sanitizeCandidate)
    .filter(Boolean)
    .slice(0, 12);
  const filters = (Array.isArray(input?.filters) ? input.filters : [])
    .map(sanitizeFilter)
    .filter(Boolean)
    .slice(0, 24);
  const fetchedUrl = safeFetchedUrl(input?.fetchedUrl) || sources.find((s) => s.url)?.url || "";
  const topic = outcome === "alerted" ? cleanStr(input?.topic, 120) : "";
  let delivery;
  if (input?.delivery && typeof input.delivery === "object") {
    const to = input.delivery.to === "feed" ? "feed" : input.delivery.to === "chat" ? "chat" : "";
    const chatId = cleanStr(input.delivery.chatId, 120);
    const itemId = cleanStr(input.delivery.itemId, 120);
    if (to || chatId || itemId) {
      delivery = { ...(to && { to }), ...(chatId && { chatId }), ...(itemId && { itemId }) };
    }
  }
  const text = buildTraceSummary({ wakeReason, outcome, sources, candidates, filters, topic });
  return {
    v: 1,
    id: "trc_" + makeUlid(at),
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
    sources,
    candidates,
    filters,
    outcome,
    ...(topic && { topic }),
    ...(delivery && { delivery }),
  };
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

/** Appends one sanitized proactive run trace to `memory/<botId>/traces.jsonl`, enforcing 30-day retention and 1 MiB cap. */
export function appendTrace(ws, botId, input, now = Date.now()) {
  const record = buildTraceRecord(botId, input, now);
  let existing = [];
  try {
    existing = parseJsonl(readTracesRaw(ws, botId));
  } catch {
    existing = [];
  }
  if (record.runId && existing.some((entry) => entry.runId === record.runId)) {
    return existing.find((entry) => entry.runId === record.runId);
  }
  existing.push(record);
  const serialized = serializeCapped(existing, now);
  writeTracesRaw(ws, botId, serialized);
  return record;
}

/** Reads all retained owner traces for `botId`, newest first. */
export function readTraces(ws, botId, { now = Date.now(), person = "owner" } = {}) {
  const cutoff = now - TRACE_RETENTION_MS;
  const raw = readTracesRaw(ws, botId);
  const entries = parseJsonl(raw).filter((entry) => {
    if (entryTime(entry) < cutoff) return false;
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

function matchesQuery(entry, needle) {
  if (!needle) return true;
  const hay = [
    entry.id,
    entry.runId,
    entry.wakeReason,
    entry.outcome,
    entry.topic,
    entry.text,
    entry.delivery?.chatId,
    entry.delivery?.itemId,
    ...(entry.sources ?? []).flatMap((s) => [s.tool, s.evidenceId, s.url]),
    ...(entry.candidates ?? []).flatMap((c) => [c.id, c.method, c.status, c.reason, c.verification?.status, c.verification?.primarySource]),
    ...(entry.filters ?? []).flatMap((f) => [f.name, f.result, f.reason]),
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
    if (needle && !matchesQuery(entry, needle)) return false;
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
