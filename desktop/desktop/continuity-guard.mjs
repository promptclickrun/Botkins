// Shared safety, provenance, and sensitivity guard for Personal Continuity (docs/personal-continuity-spec.md §4, §9).
import { scrub } from "./link/credentials.mjs";

const HIDDEN_SINGLE_LINE = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const HIDDEN_MULTILINE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

const REDACT = "[redacted]";
const SECRET_PATTERNS = [
  [/\bbotkins:\/\/[^\s"'<>]+/gi, "botkins://" + REDACT],
  [/\b(authorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?[^\s"',;]+/gi, "$1" + REDACT],
  [/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer " + REDACT],
  [/((?:^|[\s"'{,(?&])["']?[\w.-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|credential|cookie|session[_-]?id)[\w.-]*["']?\s*[:=]\s*["']?)[^\s"',;&})]{4,}/gi, "$1" + REDACT],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACT],
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}/g, REDACT],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACT],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, REDACT],
  [/\bAKIA[A-Z0-9]{16}\b/g, REDACT],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACT],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1" + REDACT + "@"],
  [/\bbk1\.[A-Za-z0-9+/=]{20,}/g, "bk1." + REDACT],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACT],
];

// Sensitivity categories from docs/personal-continuity-spec.md §4.3 & §9:
// health, finances, religion, politics, children's details, precise location, legal matters, credentials.
const SENSITIVE_PATTERNS = [
  // Health & medical
  /\b(diagnosis|prescription|medication|dosage|symptom|therapist|therapy session|psychiatrist|psychologist|pediatrician|oncologist|cardiologist|blood pressure|cholesterol|lab results?|biopsy|surgery|hospitaliz\w+|medical record|medical history|mental health|antidepressant|insulin|chemotherapy|pregnan\w+|miscarriage|hiv|cancer|diabetes|seizure|autism diagnosis|adhd diagnosis)\b/i,
  // Finances
  /\b(bank account|routing number|account number|credit card|debit card|card number|cvv|iban|swift code|ssn|social security|tax return|w-?2\b|1099\b|irs audit|net worth|salary|paycheck|brokerage|401\s*\(?k\)?|roth ira|mortgage balance|loan balance|credit score|bankruptcy|debt collection|wire transfer)\b/i,
  // Religion
  /\b(church service|mosque|synagogue|baptism|confession|communion|pastor|rabbi|imam|religious belief|denomination|bible study|torah|quran|prayer group|tithing)\b/i,
  // Politics
  /\b(political party|voting record|my vote|voted for|ballot|campaign donation|political affiliation|democrat|republican|libertarian|primary election|political donor)\b/i,
  // Children's details
  /\b((?:my|our|his|her)\s+(?:son|daughter|child|kid|kids|children|toddler|baby|infant)(?:'s)?\s+(?:school|teacher|daycare|grade|iep|504|doctor|pediatrician|birthday|address|allerg\w+|diagnosis|name))\b/i,
  /\b(elementary school|middle school|high school|daycare pickup|custody schedule|child support)\b/i,
  // Precise location (coordinates or street addresses)
  /\b-?\d{1,2}\.\d{4,}\s*,\s*-?\d{1,3}\.\d{4,}\b/,
  /\b(home address|street address|live location|exact coordinates|gps coordinates)\b/i,
  /\b\d{2,5}\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}\s+(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Way|Pkwy|Parkway)\b/,
  // Legal matters
  /\b(attorney|lawyer|lawsuit|litigation|subpoena|court date|deposition|divorce|custody|restraining order|indictment|arrest warrant|probation|legal counsel|settlement agreement|ndas? dispute|criminal charge)\b/i,
  // Credentials & secrets
  /\b(password|passphrase|secret key|private key|api key|access token|refresh token|recovery code|backup code|seed phrase|mnemonic|two-factor code|2fa code|otp code|ssh key|ssn)\b/i,
];

const OWNER_STORE_FILES = new Set([
  "MEMORY.md",
  "USER.md",
  "SYNTHESIS.md",
  "PROACTIVE_PREFERENCES.md",
  "TOOLS.md",
  "feed-taste.md",
  "voice-context.md",
]);

const WRITE_OR_META_TOOLS = new Set([
  "board_post",
  "board_update",
  "feed_brief_get",
  "feed_brief_update",
  "memory_save",
  "memory_forget",
  "note_add",
  "note_resolve",
  "task_create",
  "profile_write",
]);

const URL_REGEX = /\bhttps?:\/\/[^\s"'<>()[\]{}]+/gi;

export const FEED_BRIEF_MAX = 2000;
export const PROVENANCE_RATIONALE_MAX = 400;
export const PROVENANCE_EVIDENCE_MAX = 8;

export function stripHidden(text, { multiline = false } = {}) {
  if (typeof text !== "string") return "";
  const cleaned = text.replace(multiline ? HIDDEN_MULTILINE : HIDDEN_SINGLE_LINE, "");
  return multiline ? cleaned.replace(/\r\n?/g, "\n") : cleaned.replace(/\s+/g, " ");
}

export function scrubText(text, { multiline = false, secrets = [] } = {}) {
  let out = stripHidden(String(text ?? ""), { multiline });
  if (!out) return "";
  if (secrets.length) out = scrub(out, secrets);
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out.trim();
}

export function isSensitiveText(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  const cleaned = stripHidden(text, { multiline: true });
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(cleaned));
}

export function sanitizeFeedBriefText(text, secrets = []) {
  const cleaned = scrubText(text, { multiline: true, secrets });
  if (cleaned.length <= FEED_BRIEF_MAX) return cleaned;
  return cleaned.slice(0, FEED_BRIEF_MAX).trimEnd();
}

function cleanMatchedUrl(raw) {
  let url = raw.trim();
  while (url.length > 0 && /[.,;:!?)'"\]]$/.test(url)) {
    url = url.slice(0, -1);
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return url;
  } catch {
    return null;
  }
}

export function extractUrls(value, out = new Set(), depth = 0) {
  if (depth > 6 || value == null) return out;
  if (typeof value === "string") {
    const matches = value.match(URL_REGEX);
    if (matches) {
      for (const match of matches) {
        const cleaned = cleanMatchedUrl(match);
        if (cleaned) out.add(cleaned);
      }
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractUrls(item, out, depth + 1);
    return out;
  }
  if (typeof value === "object") {
    for (const val of Object.values(value)) extractUrls(val, out, depth + 1);
  }
  return out;
}

export function collectRunFetchedUrls(run, extraUrls = []) {
  const urls = new Set();
  for (const raw of extraUrls ?? []) {
    if (typeof raw !== "string") continue;
    const cleaned = cleanMatchedUrl(raw);
    if (cleaned) urls.add(cleaned);
  }
  if (run?.fetchedUrls) {
    for (const raw of run.fetchedUrls) {
      if (typeof raw !== "string") continue;
      const cleaned = cleanMatchedUrl(raw);
      if (cleaned) urls.add(cleaned);
    }
  }
  for (const step of run?.steps ?? []) {
    if (!step || step.status !== "Done") continue;
    const name = String(step.name ?? "").trim().toLowerCase();
    if (!name || WRITE_OR_META_TOOLS.has(name)) continue;
    extractUrls(step.input, urls);
    extractUrls(step.output, urls);
  }
  return urls;
}

function isOwnerStoreFile(file) {
  if (typeof file !== "string") return true;
  const trimmed = file.trim();
  if (!trimmed) return true;
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  if (OWNER_STORE_FILES.has(base)) return true;
  if (/^memory[\\/]/i.test(trimmed) || /[\\/]memory[\\/]/i.test(trimmed)) return true;
  return false;
}

function shortField(value, max, secrets = []) {
  const cleaned = scrubText(value, { multiline: false, secrets });
  if (!cleaned) return "";
  return cleaned.slice(0, max);
}

/**
 * Validate and normalize one §4.2 Source entry.
 * For `tool` sources, `url` is retained ONLY if that exact URL appears in `fetchedUrls`.
 * Drops sensitive entries and blocks owner stores when `isMember` is true.
 */
export function normalizeProvenanceSource(raw, { fetchedUrls = new Set(), isMember = false, secrets = [] } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const type = typeof raw.type === "string" ? raw.type.trim() : "";
  if (type === "chat") {
    const chatId = shortField(raw.chatId, 120, secrets);
    const botId = shortField(raw.botId, 80, secrets);
    const message = Number(raw.message);
    const messageTime = Number(raw.messageTime);
    if (!chatId || !botId || !Number.isInteger(message) || message < 0 || !Number.isFinite(messageTime) || messageTime <= 0) return null;
    return { type: "chat", chatId, message, messageTime, botId };
  }
  if (type === "tool") {
    const tool = shortField(raw.tool, 120, secrets);
    const evidenceId = shortField(raw.evidenceId, 160, secrets);
    const at = Number(raw.at);
    if (!tool || !evidenceId || !Number.isFinite(at) || at <= 0) return null;
    if (isSensitiveText(tool) || isSensitiveText(evidenceId)) return null;
    let url;
    if (typeof raw.url === "string" && raw.url.trim()) {
      const candidate = cleanMatchedUrl(raw.url);
      if (candidate && fetchedUrls.has(candidate) && !isSensitiveText(candidate)) {
        url = candidate;
      }
    }
    return { type: "tool", tool, evidenceId, at, ...(url ? { url } : {}) };
  }
  if (type === "import") {
    const file = shortField(raw.file, 200, secrets);
    const section = raw.section ? shortField(raw.section, 160, secrets) : undefined;
    const at = Number(raw.at);
    if (!file || !Number.isFinite(at) || at <= 0) return null;
    if (isMember && isOwnerStoreFile(file)) return null;
    if (isSensitiveText(file) || (section && isSensitiveText(section))) return null;
    return { type: "import", file, ...(section ? { section } : {}), at };
  }
  if (type === "legacy") {
    const file = shortField(raw.file, 200, secrets);
    if (!file) return null;
    if (isMember && isOwnerStoreFile(file)) return null;
    if (isSensitiveText(file)) return null;
    const line = raw.line != null && Number.isInteger(Number(raw.line)) && Number(raw.line) > 0 ? Number(raw.line) : undefined;
    const botId = raw.botId ? shortField(raw.botId, 80, secrets) : undefined;
    return { type: "legacy", file, ...(line !== undefined ? { line } : {}), ...(botId ? { botId } : {}) };
  }
  if (type === "derived") {
    if (isMember) return null;
    if (!Array.isArray(raw.from)) return null;
    const from = [];
    for (const id of raw.from) {
      const cleaned = shortField(id, 160, secrets);
      if (!cleaned || isSensitiveText(cleaned)) continue;
      if (!from.includes(cleaned)) from.push(cleaned);
      if (from.length >= 8) break;
    }
    if (!from.length) return null;
    return { type: "derived", from };
  }
  return null;
}

/**
 * Sanitize card provenance `{ rationale, evidence: Source[] }` per docs/personal-continuity-spec.md §4.2 & §9.
 * Returns `undefined` if empty or if `rationale` contains sensitive information.
 */
export function sanitizeProvenance(raw, { fetchedUrls = new Set(), isMember = false, secrets = [] } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rawRationale = typeof raw.rationale === "string" ? raw.rationale : "";
  if (isSensitiveText(rawRationale)) return undefined;
  const rationale = scrubText(rawRationale, { multiline: false, secrets }).slice(0, PROVENANCE_RATIONALE_MAX).trim();
  if (!rationale || isSensitiveText(rationale)) return undefined;

  const list = Array.isArray(raw.evidence) ? raw.evidence : [];
  const evidence = [];
  const seen = new Set();
  for (const entry of list) {
    const normalized = normalizeProvenanceSource(entry, { fetchedUrls, isMember, secrets });
    if (!normalized) continue;
    const key = JSON.stringify(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    evidence.push(normalized);
    if (evidence.length >= PROVENANCE_EVIDENCE_MAX) break;
  }
  return { rationale, evidence };
}

export function truncateUtf8Bytes(text, maxBytes) {
  if (typeof text !== "string" || maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = text.length;
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) {
    end = Math.floor(end * 0.9);
    if (end === text.length) end -= 1;
  }
  while (end < text.length && Buffer.byteLength(text.slice(0, end + 1), "utf8") <= maxBytes) {
    end += 1;
  }
  // Avoid cutting inside a UTF-16 surrogate pair.
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end).trimEnd();
}
