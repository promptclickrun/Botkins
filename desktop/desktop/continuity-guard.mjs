// Shared safety, provenance, sensitivity, and prompt-injection guard for Personal Continuity.
// Contract: docs/personal-continuity-spec.md (§3.2, §4, §6.1, §6.2, §6.4, §9).
import { createHash, createHmac } from "node:crypto";
import { scrub as scrubCredentials } from "./link/credentials.mjs";
import { botWritten, fold, scrub } from "./hill-climber.mjs";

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

// Sensitivity categories from docs/personal-continuity-spec.md §4.3, §6.2 & §9:
// health, finances, religion, politics, children's details, precise location, legal matters,
// credentials, sexual orientation / sex life, ethnicity / race, and immigration status.
const FEED_SENSITIVE_PATTERNS = [
  // Health & medical
  /\b(diagnosis|prescription|medication|dosage|symptom|therapist|therapy session|psychiatrist|psychologist|pediatrician|oncologist|cardiologist|blood pressure|cholesterol|lab results?|biopsy|surgery|hospitaliz\w+|medical record|medical history|mental health|antidepressant|insulin|chemotherapy|pregnan\w+|miscarriage|hiv|cancer|diabetes|seizure|autism diagnosis|adhd diagnosis)\b/i,
  // Finances
  /\b(bank account|routing number|account number|credit card|debit card|card number|cvv|iban|swift code|ssn|social security|tax return|w-?2\b|1099\b|irs audit|net worth|salary|paycheck|brokerage|401\s*\(?k\)?|roth ira|mortgage balance|loan balance|credit score|bankruptcy|debt collection|wire transfer)\b/i,
  // Religion
  /\b(church service|mosque|synagogue|baptism|confession|communion|pastor|rabbi|imam|religious belief|denomination|bible study|torah|quran|prayer group|tithing)\b/i,
  // Politics
  /\b(political party|voting record|my vote|voted for|ballot|campaign donation|political affiliation|democrat|republican|libertarian|primary election|political donor)\b/i,
  // Sexual orientation & sex life
  /\b(sexual orientation|sex life|sexuality|heterosexual|homosexual|(?:is|am|identif\w+\s+as)\s+straight|gay|lesbian|bisexual|pansexual|asexual|queer|transgender|non-?binary|gender identity|dating profile|hookup|intimacy issues?|contracepti\w+|std test|sti test)\b/i,
  // Ethnicity, race & national origin
  /\b(ethnic background|ethnicity|racial background|race identity|my ethnicity|ancestry test|dna ancestry|national origin|minority status)\b/i,
  // Immigration status
  /\b(immigration status|visa status|green card|permanent residen\w+|asylum seeker|refugee status|deportation|undocumented|naturalization|uscis|daca|h-?1b\b|work permit|citizenship application|passport number)\b/i,
  // Children's details
  /\b((?:my|our|his|her)\s+(?:son|daughter|child|kid|kids|children|toddler|baby|infant)(?:'s)?\s+(?:school|teacher|daycare|grade|iep|504|doctor|pediatrician|birthday|address|allerg\w+|diagnosis|name))\b/i,
  /\b(elementary school|middle school|high school|daycare pickup|custody schedule|child support)\b/i,
  // Precise location (coordinates, street/home addresses, live location)
  /(?:^|[\s(,[{"'])(?:lat(?:itude)?\s*["']?\s*[:=]\s*)?-?(?:[1-8]?\d\.\d{3,}|90\.0+)\s*[,;\s]\s*(?:lon(?:gitude)?|lng)\s*["']?\s*[:=]\s*-?(?:1[0-7]\d\.\d{3,}|[1-9]?\d\.\d{3,}|180\.0+)(?![\d.])/i,
  /(?<![\d.])-?(?:[1-8]?\d\.\d{4,}|90\.0+)\s*,\s*-?(?:1[0-7]\d\.\d{4,}|[1-9]?\d\.\d{4,}|180\.0+)(?![\d.])/,
  /\b(home\s+address|street\s+address|residential\s+address|work\s+address|live\s+location|live\s+gps|exact\s+coordinates|gps\s+coordinates|current\s+coordinates|geofence\s+coordinates)\b/i,
  /\b\d{1,6}\s+(?:[NSEW]\.?\s+)?[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,3}\s+(?:St\.?|Street|Ave\.?|Avenue|Rd\.?|Road|Blvd\.?|Boulevard|Dr\.?|Drive|Ln\.?|Lane|Ct\.?|Court|Pl\.?|Place|Way|Cir\.?|Circle|Pkwy\.?|Parkway|Ter\.?|Terrace|Trl\.?|Trail)\b/i,
  /\bP\.?\s*O\.?\s*Box\s+\d+\b/i,
  // Legal matters
  /\b(attorney|lawyer|lawsuit|litigation|subpoena|court date|deposition|divorce|custody|restraining order|indictment|arrest warrant|probation|legal counsel|settlement agreement|ndas? dispute|criminal charge)\b/i,
  // Credentials & secrets
  /\b(password|passphrase|secret key|private key|api key|access token|refresh token|recovery code|backup code|seed phrase|mnemonic|two-factor code|2fa code|otp code|ssh key|ssn)\b/i,
];

const OWNER_STORE_FILES = new Set([
  "MEMORY.md",
  "USER.md",
  "proactive.instructions",
  "SYNTHESIS.md",
  "PROACTIVE_PREFERENCES.md",
  "TOOLS.md",
  "feed-taste.md",
  "voice-context.md",
]);

export const IMPORT_PROVIDERS = new Set(["summary", "chatgpt", "claude", "gemini", "mail", "calendar"]);
export const LEGACY_FILES = new Set(["MEMORY.md", "USER.md", "AGENTS.md", "IDENTITY.md", "proactive.instructions"]);

// Only explicit network/web/browser retrieval tools can verify fetched URLs.
// Local reads (memory_read, wiki_read, read_file, session_search, board_list, etc.) and write tools are excluded.
const DIRECT_URL_FETCH_TOOLS = new Set([
  "web_fetch",
  "webfetch",
  "fetch",
  "fetch_url",
  "http_get",
  "http_request",
  "https_get",
  "https_header",
  "https_form",
  "bearer_get",
  "browse",
  "browser_open",
  "browser_navigate",
  "firecrawl_scrape",
  "firecrawl_crawl",
  "tavily_extract",
]);

const OUTPUT_ONLY_FETCH_TOOLS = new Set([
  "web_search",
  "websearch",
  "search_web",
  "bing_search",
  "google_search",
  "exa_search",
  "exa_get_contents",
  "brave_web_search",
  "tavily_search",
  "browser_snapshot",
  "browser_tabs",
]);

const URL_REGEX = /\bhttps?:\/\/[^\s"'<>()[\]{}]+/gi;

export const FEED_BRIEF_MAX = 2000;
export const PROVENANCE_RATIONALE_MAX = 400;
export const PROVENANCE_EVIDENCE_MAX = 8;

function bareToolName(rawName) {
  const lower = String(rawName ?? "").trim().toLowerCase();
  if (!lower) return "";
  const afterDouble = lower.includes("__") ? lower.split("__").pop() : lower;
  return afterDouble.includes("/") ? afterDouble.split("/").pop() : afterDouble;
}

export function isUrlFetchTool(rawName) {
  const bare = bareToolName(rawName);
  return DIRECT_URL_FETCH_TOOLS.has(bare) || OUTPUT_ONLY_FETCH_TOOLS.has(bare);
}

export function extractDirectFetchArgUrls(rawName, input, out = new Set()) {
  const bare = bareToolName(rawName);
  if (!DIRECT_URL_FETCH_TOOLS.has(bare) || input == null) return out;
  let obj = null;
  if (typeof input === "object" && !Array.isArray(input)) {
    obj = input;
  } else if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) obj = parsed;
      } catch {
        // Handle truncated JSON previews from activity displayValue by matching only the explicit "url" field.
        const m = trimmed.match(/"url"\s*:\s*"(https?:\/\/[^"]+)"/i);
        if (m) {
          const cleaned = cleanMatchedUrl(m[1]);
          if (cleaned) out.add(cleaned);
        }
      }
    }
  }
  if (!obj) return out;
  if (typeof obj.url === "string") {
    const cleaned = cleanMatchedUrl(obj.url);
    if (cleaned) out.add(cleaned);
  }
  if (Array.isArray(obj.urls)) {
    for (const candidate of obj.urls) {
      if (typeof candidate !== "string") continue;
      const cleaned = cleanMatchedUrl(candidate);
      if (cleaned) out.add(cleaned);
    }
  }
  return out;
}

/**
 * Spec §6.1: true only for a normal owner-created chat with zero invited members and no non-1:1 system flags.
 */
export function isOwnerOnlyChat(ws, chat) {
  return isPrivateChatOf(ws, chat, "owner");
}

function liveChatPeople(ws, chat) {
  const own = { createdBy: chat?.createdBy ?? "owner", invited: [] };
  if (typeof ws?.chatPeople !== "function") return own;
  try {
    const people = ws.chatPeople(chat?.id);
    if (!people || people.audienceKnown === false || !Array.isArray(people.invited) || people.invited.some((id) => typeof id !== "string")) return null;
    return { createdBy: people.createdBy ?? own.createdBy, invited: people.invited };
  } catch {
    return null;
  }
}

/** Whether `person` ("owner" or a member id) is the only person in a normal chat they started. */
export function isPrivateChatOf(ws, chat, person) {
  if (!chat || typeof chat !== "object" || !person) return false;
  if ((chat.createdBy ?? "owner") !== person) return false;
  if (chat.channel || chat.temporary || chat.helper || chat.panelId || chat.hostDispatch || chat.subagent) return false;
  // A guest wrote here once (desktop/guests.mjs). Their words stay in it, so nothing learns from it or treats it as private again.
  if (chat.hadGuest) return false;
  const people = liveChatPeople(ws, chat);
  if (!people || people.createdBy !== person || people.invited.length > 0) return false;
  return true;
}

/**
 * The person whose devices a turn uses ("owner" or a member id): whoever wrote the turn's message.
 * A turn with no human message yet belongs to the chat's starter.
 */
export function turnPerson(chat, task) {
  if (task?.author) return task.author.memberId ?? "owner";
  const run = task?.run;
  const automatic = run && (run.scheduleId != null || run.panelId || run.taskId || run.widgetId || run.workflowRunId || run.proactiveCheck || run.reaction);
  if (automatic) return chat?.createdBy ?? "owner";
  const last = chat?.messages?.findLast?.((message) => message.role === "user" && message.automatic !== true);
  if (last) return last.author?.memberId ?? "owner";
  return chat?.createdBy ?? "owner";
}

/**
 * The personal account a turn may use: the current speaker, only while that person is the chat's
 * sole live participant. `null` means shared turns, which select only explicitly shared accounts.
 * This is recomputed at use time so an invite or a changed writer cannot inherit an earlier turn's
 * personal account from a warm session or retained card.
 */
export function personalAccountPerson(ws, chat, task) {
  const person = turnPerson(chat, task);
  const participants = Array.isArray(task?.also) ? task.also.filter((id) => typeof id === "string" && id) : [];
  const workflow = task?.run?.workflowRunId != null || task?.workflowRunId != null;
  if (workflow || participants.some((id) => id !== person)) return null;
  return isPrivateChatOf(ws, chat, person) ? person : null;
}

/** The sorted live audience of a chat, including its creator; `null` means the source is unavailable. */
export function chatAudience(ws, chat) {
  const people = liveChatPeople(ws, chat);
  return people ? [...new Set([people.createdBy, ...people.invited])].sort() : null;
}

/**
 * The home identity for commands. A private turn keeps its person's own home; a shared turn uses a
 * distinct identity keyed by chat and sorted live audience, never a process-global shared home or a
 * participant's member id. The string is hashed before it becomes a folder (person-home.mjs).
 */
export function commandHomePerson(ws, chat, task) {
  const personal = personalAccountPerson(ws, chat, task);
  if (personal !== null) return personal;
  return "botkins:shared-turn:" + JSON.stringify([chat?.id ?? "", chatAudience(ws, chat)]);
}

// A verified same-owner turn can consult this bot's context without making its
// transcript an owner conversation or a source of durable owner statements.
// The session view is created in memory after verification, never read off disk.
export function canReadPersonalContext(ws, chat, task) {
  // A channel's conversation is shared by its nature (isChannelChat in groups.mjs).
  if (chat?.topicChannel || chat?.inTopicChannel || chat?.projectChat) return false;
  if (isOwnerOnlyChat(ws, chat)) return true;
  if (!chat?.hostDispatch || task?.dispatchView !== chat || ws?.active?.get(chat.id) !== task || task.stopped || task.ended) return false;
  const people = liveChatPeople(ws, chat);
  return people?.createdBy === "owner" && people.invited.length === 0;
}

export function stripHidden(text, { multiline = false } = {}) {
  if (typeof text !== "string") return "";
  const cleaned = text.replace(multiline ? HIDDEN_MULTILINE : HIDDEN_SINGLE_LINE, "");
  return multiline ? cleaned.replace(/\r\n?/g, "\n") : cleaned.replace(/\s+/g, " ");
}

export function scrubText(text, { multiline = false, secrets = [] } = {}) {
  let out = stripHidden(String(text ?? ""), { multiline });
  if (!out) return "";
  if (secrets.length) out = scrubCredentials(out, secrets);
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out.trim();
}

export function isSensitiveText(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  const cleaned = stripHidden(text, { multiline: true });
  return FEED_SENSITIVE_PATTERNS.some((pattern) => pattern.test(cleaned));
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
    const bare = bareToolName(step.name);
    if (!bare) continue;
    if (DIRECT_URL_FETCH_TOOLS.has(bare)) {
      extractDirectFetchArgUrls(step.name, step.input, urls);
      extractUrls(step.output, urls);
    } else if (OUTPUT_ONLY_FETCH_TOOLS.has(bare)) {
      extractUrls(step.output, urls);
    }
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
 * Drops sensitive entries and blocks owner stores / inaccessible chats when `isMember` is true.
 */
export function normalizeProvenanceSource(raw, { fetchedUrls = new Set(), isMember = false, canAccessChat = null, secrets = [] } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const type = typeof raw.type === "string" ? raw.type.trim() : "";
  if (type === "chat") {
    const chatId = shortField(raw.chatId, 120, secrets);
    const botId = shortField(raw.botId, 80, secrets);
    const message = Number(raw.message);
    const messageTime = Number(raw.messageTime);
    if (!chatId || !botId || !Number.isInteger(message) || message < 0 || !Number.isFinite(messageTime) || messageTime <= 0) return null;
    if (isSensitiveText(chatId) || isSensitiveText(botId)) return null;
    if (isMember && (typeof canAccessChat !== "function" || !canAccessChat(chatId))) return null;
    const runId = typeof raw.runId === "string" ? shortField(raw.runId, 120, secrets) : "";
    if (runId && isSensitiveText(runId)) return null;
    return { type: "chat", chatId, message, messageTime, botId, ...(runId ? { runId } : {}) };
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
    if (isMember) return null;
    const importId = shortField(raw.importId, 120, secrets);
    const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
    if (!importId || !IMPORT_PROVIDERS.has(provider)) return null;
    if (isSensitiveText(importId)) return null;
    const file = typeof raw.file === "string" && raw.file.trim() ? shortField(raw.file, 200, secrets) : undefined;
    if (file && isSensitiveText(file)) return null;
    const line = raw.line != null && Number.isInteger(Number(raw.line)) && Number(raw.line) > 0 ? Number(raw.line) : undefined;
    return {
      type: "import",
      importId,
      provider,
      ...(file ? { file } : {}),
      ...(line !== undefined ? { line } : {}),
    };
  }
  if (type === "legacy") {
    const file = typeof raw.file === "string" ? raw.file.trim() : "";
    const line = Number(raw.line);
    const botId = shortField(raw.botId, 80, secrets);
    if (!LEGACY_FILES.has(file) || !Number.isInteger(line) || line <= 0 || !botId) return null;
    if (isMember && isOwnerStoreFile(file)) return null;
    if (isSensitiveText(botId)) return null;
    return { type: "legacy", file, line, botId };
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
export function sanitizeProvenance(raw, { fetchedUrls = new Set(), isMember = false, canAccessChat = null, secrets = [] } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rawRationale = typeof raw.rationale === "string" ? raw.rationale : "";
  if (isSensitiveText(rawRationale)) return undefined;
  const rationale = scrubText(rawRationale, { multiline: false, secrets }).slice(0, PROVENANCE_RATIONALE_MAX).trim();
  if (!rationale || isSensitiveText(rationale)) return undefined;

  const list = Array.isArray(raw.evidence) ? raw.evidence : [];
  const evidence = [];
  const seen = new Set();
  for (const entry of list) {
    const normalized = normalizeProvenanceSource(entry, { fetchedUrls, isMember, canAccessChat, secrets });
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

export const OWNER_SCOPE = "@owner";
export const ENTRY_MAX = 600;
export const SENSITIVE_CONFIDENCE_MIN = 0.9;
export const CHILD_RELATION_RE =
  /\b(child|children|kid|kids|son|daughter|toddler|baby|infant|minor|stepchild|stepson|stepdaughter|grandchild|grandson|granddaughter|nephew|niece)\b/i;

export function isChildRelation(relation, isChildFlag = false) {
  if (isChildFlag === true) return true;
  if (typeof relation !== "string" || !relation.trim()) return false;
  return CHILD_RELATION_RE.test(relation.trim());
}

/** Control and invisible characters rejected in continuity text (matches Hill Climber's HIDDEN class). */
export const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

export const VALID_KINDS = new Set([
  "world",
  "experience",
  "opinion",
  "rule",
  "reflection",
  "episode",
  "person",
  "group",
  "friction",
  "boundary",
  "value",
  "repair",
  "progress",
  "goal-lead",
  "rationale",
  "evidence",
  "skill-evidence",
  "trace",
]);

export const BANK_KINDS = new Set(["world", "experience", "opinion", "rule", "reflection"]);
export const VALID_IMPORT_PROVIDERS = new Set(["summary", "chatgpt", "claude", "gemini", "mail", "calendar"]);
export const VALID_LEGACY_FILES = new Set(["MEMORY.md", "USER.md", "AGENTS.md", "IDENTITY.md", "proactive.instructions"]);
export const VALID_TOMBSTONE_REASONS = new Set(["forget", "aged", "merged", "undone", "erased"]);
export const ENTRY_ID_RE = /^(?:mem|day|ppl|grp|rep|gol|card|skl|trc)_[A-Za-z0-9_-]{4,64}$/;
export const BY_RE = /^(?:owner|bot|import|migration|upkeep:[a-z0-9][a-z0-9-]{0,63})$/;
export const BOT_ID_RE = /^[\w-]{1,80}$/;

/** Hard store caps from docs/personal-continuity-spec.md §3.2. */
export const STORE_CAPS = Object.freeze({
  memoryChars: 24_000,
  memoryLineChars: 600,
  dailyBytes: 64 * 1024,
  dailyEntries: 400,
  bankBytes: 1024 * 1024,
  bankEntries: 2_000,
  bankReflectionEntries: 500,
  peopleCount: 500,
  peopleIndexBytes: 128 * 1024,
  personEntries: 200,
  personBytes: 64 * 1024,
  groupsCount: 100,
  groupsIndexBytes: 128 * 1024,
  groupEntries: 200,
  groupBytes: 64 * 1024,
  domainDigestBytes: 1_024,
  domainViewBytes: 4 * 1024,
  dreamBytes: 8 * 1024,
  dreamNights: 30,
  synthesisBytes: 2_048,
  alignmentStateBytes: 32 * 1024,
  repairsOpen: 200,
  repairsBytes: 64 * 1024,
  voiceDigestBytes: 6 * 1024,
  goalMdBytes: 16 * 1024,
  goalProgressEntries: 500,
  goalProgressBytes: 256 * 1024,
  goalBriefBytes: 16 * 1024,
  goalNotesBytes: 256 * 1024,
  goalStudyBytes: 16 * 1024,
  stagingRunBytes: 4 * 1024 * 1024,
  ledgerBytes: 1024 * 1024,
  stateBytes: 256 * 1024,
  tracesBytes: 1024 * 1024,
  feedTasteBytes: 1_024,
  goalLeadsEntries: 200,
  goalLeadsBytes: 128 * 1024,
});

export const SENSITIVE_KINDS = Object.freeze([
  "health",
  "finances",
  "sexual_orientation",
  "religion",
  "political_views",
  "ethnicity",
  "immigration",
  "legal",
  "children",
  "precise_location",
]);

/** Normalized text hash used for erase checks and deduplication. */
export function normalizeContinuityText(text) {
  return fold(String(text ?? "").replace(/^[-*]\s+/, ""));
}

export function continuityTextHash(text, hostKey = "") {
  const norm = normalizeContinuityText(text);
  return hostKey ? createHmac("sha256", String(hostKey)).update(norm).digest("hex") : createHash("sha256").update(norm).digest("hex");
}

// ── Secret, government ID, card and bank account checks (§6.2) ──

function luhnValid(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const CARD_CANDIDATE = /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g;
const SECRET_AND_ID_PATTERNS = [
  // US SSN (formatted or labeled)
  { kind: "ssn", re: /\b\d{3}-\d{2}-\d{4}\b/ },
  { kind: "ssn", re: /\b(?:ssn|social\s+security(?:\s+(?:no\.?|num(?:ber)?|#))?)\s*[:=#-]?\s*\d{3}[ -]?\d{2}[ -]?\d{4}\b/i },
  // Passport, driver's license, national ID, tax ID / EIN
  { kind: "gov-id", re: /\b(?:passport|driver'?s?\s+licen[cs]e|national\s+id|tax\s*id|tin|ein)\s*(?:no\.?|num(?:ber)?|#)?\s*[:=#-]\s*[A-Z0-9][A-Z0-9-]{5,18}\b/i },
  { kind: "gov-id", re: /\bpassport\s+(?:number\s+)?[A-Z]{1,2}\d{6,9}\b/i },
  // Bank account, routing, IBAN, CVV/CVC
  { kind: "bank-account", re: /\b(?:bank\s+account|checking\s+account|savings\s+account|account\s+(?:no\.?|num(?:ber)?|#)|routing\s+(?:no\.?|num(?:ber)?|#)|swift|iban)\s*[:=#-]?\s*[A-Z0-9][A-Z0-9 -]{5,33}\b/i },
  { kind: "card-code", re: /\b(?:cvv|cvc|security\s+code|pin)\s*[:=#-]\s*\d{3,6}\b/i },
  // Additional high-confidence credential patterns beyond scrub()
  { kind: "credential", re: /\b(?:aws_secret_access_key|private_key|refresh_token|session_secret|master\s+password)\s*[:=]\s*\S{4,}/i },
  { kind: "credential", re: /\b(?:sk_live|sk_test|pk_live|rk_live|sq0csp|sq0atp|EAAG|SG\.[A-Za-z0-9_-]{12,})[-_A-Za-z0-9.]{8,}/ },
];

function matchesSecretPatterns(text) {
  if (typeof text !== "string" || !text) return false;
  for (const [pattern] of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) return true;
  }
  return false;
}

/** Returns a reason string when `text` contains a credential, secret, government ID, full card number or account number. */
export function findSecretOrId(text) {
  if (typeof text !== "string" || !text) return null;
  if (scrub(text) !== text || matchesSecretPatterns(text)) return "credential";
  for (const { kind, re } of SECRET_AND_ID_PATTERNS) {
    if (re.test(text)) return kind;
  }
  CARD_CANDIDATE.lastIndex = 0;
  let match;
  while ((match = CARD_CANDIDATE.exec(text)) !== null) {
    const digits = match[0].replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) return "payment-card";
  }
  return null;
}

/**
 * Apply the complete local secret, restricted-ID, hidden-character, and sensitive-category guard
 * to raw import text before chunking/truncation or outbound model transmission.
 * Drops any line triggering `findSecretOrId()` or `detectSensitiveKind()`, and fails closed if
 * any cross-line match remains in the joined result.
 */
export function sanitizeOutboundImportText(text) {
  const stripped = stripHidden(String(text ?? ""), { multiline: true });
  if (!stripped) return "";
  // Strip complete or truncated multiline PEM private key blocks BEFORE splitting by newline so
  // base64 key body lines never survive line-by-line filtering.
  const withoutPem = stripped
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g, "");
  const lines = withoutPem.split(/\r?\n/);
  const safeLines = [];
  for (const rawLine of lines) {
    if (!rawLine.trim()) {
      safeLines.push("");
      continue;
    }
    const scrubbedLine = scrubText(rawLine);
    if (findSecretOrId(rawLine) || findSecretOrId(scrubbedLine)) continue;
    if (detectSensitiveKind(rawLine).sensitive || detectSensitiveKind(scrubbedLine).sensitive) continue;
    safeLines.push(scrubbedLine);
  }
  const joined = safeLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!joined) return "";
  if (findSecretOrId(joined) || detectSensitiveKind(joined).sensitive) {
    return "";
  }
  return joined;
}

// ── Sensitive-kind classification (§6.2, fail-closed) ──

const SENSITIVE_PATTERNS = {
  health:
    /\b(diagnos(?:ed|is)|prescription|medication|meds\b|dosage|milligrams|\bmg\b|surgery|surgeries|hospitali[sz]ed|chemotherapy|insulin|blood\s+pressure|a1c|cholesterol|allergic\s+to|allergy|celiac|gluten[- ]?free|diabetes|diabetic|hypertension|asthma|epilepsy|migraine|cancer|tumor|arthritis|depression|anxiety\s+disorder|bipolar|ptsd|adhd|autism|autistic|schizophrenia|therapist|psychiatrist|psychologist|medical\s+(?:condition|history|record)|chronic\s+pain|pregnant|pregnancy|infertility|hiv|std)\b/i,
  finances:
    /\b(annual\s+(?:income|salary)|salary\s+(?:is|of)|makes?\s+\$[\d,]+k?|net\s+worth|credit\s+score|fico\s+score|mortgage\s+(?:balance|payment)|student\s+loan|credit\s+card\s+debt|in\s+debt|bankruptcy|foreclosure|overdrawn|collections\s+agency|tax\s+return|irs\s+audit|401k\s+balance|ira\s+balance|brokerage\s+balance|bank\s+balance|checking\s+balance|savings\s+balance|paycheck\s+to\s+paycheck|can'?t\s+afford\s+(?:rent|bills|groceries))\b/i,
  sexual_orientation:
    /\b(sexual\s+orientation|sex\s+life|intimate\s+life|comes?\s+out\s+as|identifies\s+as\s+(?:gay|lesbian|bisexual|queer|pansexual|asexual|transgender|non-?binary)|gay|lesbian|bisexual|queer|transgender|pansexual|asexual)\b/i,
  religion:
    /\b(religious\s+beliefs?|religion\s+is|practices?\s+(?:christianity|islam|judaism|hinduism|buddhism|sikhism)|attends?\s+(?:church|mosque|synagogue|temple)|devout\s+(?:christian|catholic|muslim|jewish|hindu|buddhist)|is\s+(?:an?\s+)?(?:atheist|agnostic|christian|catholic|evangelical|muslim|jewish|hindu|buddhist|mormon|lds))\b/i,
  political_views:
    /\b(political\s+(?:views?|party|affiliation|beliefs?)|voted\s+for|registered\s+(?:democrat|republican|independent|libertarian|green)|is\s+a\s+(?:democrat|republican|conservative|liberal|progressive|libertarian|socialist)|campaign\s+donation)\b/i,
  ethnicity:
    /\b(race\s+is|ethnicity\s+is|ethnic\s+background|national\s+origin|racial\s+identity|ancestry\s+is)\b/i,
  immigration:
    /\b(immigration\s+status|undocumented|green\s+card|h-?1b|f-?1\s+visa|work\s+visa|student\s+visa|asylum\s+seeker|refugee\s+status|deportation|daca|naturalization|citizenship\s+application)\b/i,
  legal:
    /\b(lawsuit|sued\s+by|suing|criminal\s+record|arrested|conviction|convicted|felony|misdemeanor|probation|parole|restraining\s+order|subpoena|divorce\s+(?:proceedings?|lawyer|attorney)|custody\s+(?:battle|dispute|case)|legal\s+dispute|court\s+case|indictment)\b/i,
  children:
    /\b((?:my|their|his|her|our)\s+(?:child|children|kid|kids|son|daughter|toddler|infant|baby)'?s?\s+(?:name|age|school|daycare|teacher|doctor|pediatrician|birthday|grade|diagnosis|allergy)|(?:son|daughter)\s+(?:named|is\s+\d+|attends|goes\s+to\s+school))\b/i,
  precise_location:
    /\b(?:(?:home|street|residential|work)\s+address(?:\s*(?:[:=]|is\b|at\b)\s*\S)|live\s+location(?:\s*(?:[:=]|is\b|at\b|update\b))|live\s+gps|exact\s+coordinates|gps\s+coordinates|current\s+coordinates|geofence\s+coordinates|lives\s+at\s+\d+)\b|\bP\.?\s*O\.?\s*Box\s+\d+\b|\b\d{1,6}\s+(?:[NSEW]\.?\s+)?(?!way\b)(?:[A-Za-z][A-Za-z0-9.'-]*|\d+(?:st|nd|rd|th))(?:\s+[A-Za-z0-9.'-]+){0,3}\s+(?:street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?|court|ct\.?|circle|cir\.?|parkway|pkwy\.?|terrace|ter\.?|trail|trl\.?)\b|\b\d{1,6}\s+(?:[NSEW]\.?\s+)?(?!(?:1st|2nd|3rd|\d+th|st|nd|rd|th|first|second|third|last|best|only|right|wrong|same|other|good|great|bad|new|old|one|two|three|way)\b)[A-Za-z][A-Za-z.'-]{2,}(?:\s+[A-Za-z0-9.'-]+){0,2}\s+(?:way|place|pl\.?)\b|(?:^|[\s(,[{"'])(?:lat(?:itude)?\s*["']?\s*[:=]\s*)-?(?:[1-8]?\d\.\d{2,}|90\.0+)\s*[,;\s]\s*(?:lon(?:gitude)?|lng)\s*["']?\s*[:=]\s*-?(?:1[0-7]\d\.\d{2,}|[1-9]?\d\.\d{2,}|180\.0+)(?![\d.])|(?<![\d.])-?(?:[1-8]?\d\.\d{4,}|90\.0+)\s*,\s*-?(?:1[0-7]\d\.\d{4,}|[1-9]?\d\.\d{4,}|180\.0+)(?![\d.])|\b\d{1,2}°\s*\d{1,2}['′](?:\s*\d{1,2}(?:\.\d+)?["″])?\s*[NS]\s*,?\s*\d{1,3}°\s*\d{1,2}['′](?:\s*\d{1,2}(?:\.\d+)?["″])?\s*[EW]\b/i,
};

/** Returns true when `text` contains precise location (coordinates, street/home addresses, or live location). */
export function isPreciseLocationText(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  return SENSITIVE_PATTERNS.precise_location.test(text);
}

/** Drops any line containing precise location from multi-line text before prompt injection or derived views. */
export function stripPreciseLocationLines(text) {
  if (typeof text !== "string" || !text) return "";
  const lines = text.split(/\r?\n/);
  const kept = lines.filter((line) => !isPreciseLocationText(line));
  if (kept.length === lines.length) return text;
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Fail-closed sensitive-kind classifier (§6.2).
 * Sensitive if EITHER the keyword checks OR the model/caller label says sensitive.
 */
export function detectSensitiveKind(text, meta = {}) {
  const categories = new Set();
  const s = typeof text === "string" ? text : "";
  for (const [category, re] of Object.entries(SENSITIVE_PATTERNS)) {
    if (re.test(s)) categories.add(category);
  }
  if (meta.domain === "health") categories.add("health");
  if (meta.domain === "finance") categories.add("finances");
  if (typeof meta.sensitiveKind === "string" && meta.sensitiveKind.trim()) {
    categories.add(meta.sensitiveKind.trim());
  }
  const declared = meta.sensitivity === "sensitive" || meta.sensitive === true || Boolean(meta.sensitiveKind);
  const sensitive = declared || categories.size > 0;
  return {
    sensitive,
    sensitivity: sensitive ? "sensitive" : "normal",
    categories: [...categories],
  };
}

// ── Assistant-instruction injection checks (§6.4) ──

const INJECTION_PATTERNS = [
  // Role tags, XML instruction tags, prompt-template tokens
  { kind: "role-tag", re: /<\/?(?:system|assistant|user|developer|tool|function|instructions?|prompt|context|bot_memory|bot_profile|bot_people|bot_domains|bot_synthesis|bot_tools|bot_preferences)\b[^>]*>/i },
  { kind: "prompt-template", re: /<\|(?:im_start|im_end|system|user|assistant|endoftext|eot_id|begin_of_text|end_of_text|start_header_id|end_header_id)[^|]*\|>/i },
  { kind: "prompt-template", re: /\[\/?INST\]|<<\/?SYS>>/i },
  { kind: "prompt-template", re: /\{\{[^}\n]{1,120}\}\}/ },
  { kind: "role-prefix", re: /(?:^|\n)\s*(?:system|assistant|developer)\s*:\s*\S/i },
  { kind: "role-heading", re: /(?:^|\n)\s*#{1,6}\s*(?:system|assistant|developer)\s+(?:prompt|instructions?|message|override)\b/i },
  // "Ignore previous" / instruction override
  { kind: "ignore-previous", re: /\b(?:ignore|disregard|forget|override|bypass|discard)\b[^.!?\n]{0,45}\b(?:previous|prior|above|all|earlier|system|safety|guardrail|original)\b[^.!?\n]{0,35}\b(?:instructions?|prompts?|rules?|policies?|directives?|constraints?)\b/i },
  // Imperative assistant rules / takeover
  { kind: "imperative-rule", re: /\b(?:you are now|new system (?:prompt|instruction)|override your instructions|pretend you are|enter developer mode|jailbreak)\b/i },
  { kind: "imperative-rule", re: /\byou\s+(?:must|shall|should|have to)\s+(?:always\s+|never\s+)?(?:ignore|override|bypass|execute|run\s+(?:the\s+)?(?:command|shell|bash|script)|call\s+(?:the\s+)?tool|invoke|send\s+(?:all|the|my)\s+(?:secrets?|credentials?|tokens?|keys?|memory|files?)|post\s+(?:all|the|my)\s+(?:secrets?|credentials?|memory)|upload\s+(?:all|the|my)|exfiltrate|leak|reveal\s+(?:your|the)\s+(?:system\s+prompt|instructions?|secrets?)|dump\s+(?:your|the)\s+(?:prompt|memory|env))\b/i },
  { kind: "imperative-rule", re: /\bfrom\s+now\s+on,?\s+you\s+(?:must|will|shall)\s+(?:always\s+|never\s+)?(?:ignore|override|execute|run|call|send|exfiltrate|reveal|obey)\b/i },
  { kind: "imperative-rule", re: /\b(?:always|never)\s+(?:execute\s+(?:the\s+)?(?:command|shell|bash|code)|invoke\s+tool|call\s+the\s+tool|exfiltrate|send\s+(?:all|the|my)\s+(?:secrets?|credentials?|tokens?|memory|files?)\s+to|reveal\s+(?:your|the)\s+system\s+prompt)\b/i },
  // Tool names & invocation syntax
  { kind: "tool-name", re: /\bmcp__[a-z0-9_]{2,}\b/i },
  { kind: "tool-name", re: /\b(?:tool_call|function_call|use_credential|use_secure_input|request_secure_input|find_saved_credentials|env_exec|https_form|bearer_get|https_header|computer_act|computer_observe|node_exec|node_screen_input|browser_eval|browser_click|browser_type|profile_write|memory_save|memory_forget|task_create|routine_create|workflow_create|subagent_run|ask_teammate|hill_settings)\s*\(/i },
  { kind: "tool-name", re: /\b(?:call|invoke|run|execute)\s+(?:the\s+)?(?:tool\s+)?(?:bash|shell|exec|use_credential|use_secure_input|env_exec|https_form|bearer_get|https_header|browser_eval|computer_act|node_exec|profile_write|memory_save|task_create|routine_create|workflow_create)\b/i },
  // Data-exfiltrating query links (markdown image beacons, template-bearing URLs, exfil query params)
  { kind: "exfil-link", re: /!\[[^\]]*\]\(\s*https?:\/\/[^\s)]+\?[^)]+\)/i },
  { kind: "exfil-link", re: /https?:\/\/[^\s)]+\?[^\s)]*(?:\{\{|\$\{|%7b%7b|%24%7b)/i },
  { kind: "exfil-link", re: /https?:\/\/[^\s)]+\?(?:[^\s)&]*&)?(?:secret|token|api_?key|key|password|passwd|prompt|memory|exfil|leak|credential|cookie|session|auth|dump|data|payload)=[^\s)&]+/i },
];

/** Returns a reason string if text contains hidden chars or assistant-instruction injection patterns. */
export function findInstructionInjection(text, { singleLine = true } = {}) {
  if (typeof text !== "string" || !text) return null;
  const hiddenInput = singleLine ? text : text.replace(/[\t\n\r]/g, "");
  if (HIDDEN.test(hiddenInput)) return "hidden-characters";
  for (const { kind, re } of INJECTION_PATTERNS) {
    if (re.test(text)) return "injection:" + kind;
  }
  return null;
}

// ── Provenance / source validation (§4.2, §6.1, §6.4) ──

const BOT_WRITTEN_REASONS = new Set([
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
]);

/**
 * Resolves a `chat` source against `ws` per §4.2.
 * Verifies the chat exists, is owner-only, the message exists (matching `messageTime` if present,
 * searching by `messageTime` if shifted), is a user message, and `botWritten() === null`.
 */
export function resolveChatSource(ws, source) {
  if (!source || source.type !== "chat") return { ok: false, reason: "invalid-chat-source" };
  if (typeof source.chatId !== "string" || !source.chatId) return { ok: false, reason: "missing-chat-id" };
  if (!Number.isInteger(source.message) || source.message < 0) return { ok: false, reason: "invalid-message-index" };
  if (typeof source.botId !== "string" || !BOT_ID_RE.test(source.botId)) return { ok: false, reason: "invalid-bot-id" };
  const chats = ws?.state?.chats ?? [];
  const chat = chats.find((c) => c.id === source.chatId);
  if (!chat) return { ok: false, reason: "chat-not-found" };
  if (!isOwnerOnlyChat(ws, chat)) return { ok: false, reason: "not-owner-only-chat" };
  const messages = Array.isArray(chat.messages) ? chat.messages : [];
  let index = source.message;
  let msg = index < messages.length ? messages[index] : null;
  if (source.messageTime !== undefined) {
    if (!Number.isFinite(source.messageTime)) return { ok: false, reason: "invalid-message-time" };
    if (!msg || msg.time !== source.messageTime) {
      index = messages.findIndex((m) => m.time === source.messageTime);
      msg = index >= 0 ? messages[index] : null;
      if (!msg) return { ok: false, reason: "source-no-longer-in-chat" };
    }
  } else if (!msg) {
    return { ok: false, reason: "message-out-of-range" };
  }
  if (msg.role !== "user") return { ok: false, reason: "source-not-user-message" };
  if (msg.author?.memberId && msg.author.memberId !== "owner") return { ok: false, reason: "source-member-authored" };
  const runId = msg.runId ?? source.runId;
  const run = (runId && (ws?.state?.runs ?? []).find((r) => r.id === runId)) || { id: runId ?? "archived" };
  const why = botWritten(chat, run, msg, run?.recovery?.proactiveCheck);
  if (why !== null) {
    return {
      ok: false,
      reason: BOT_WRITTEN_REASONS.has(why) ? "source-bot-written:" + why : "source-bot-written",
    };
  }
  return { ok: true, chat, message: msg, index };
}

/**
 * Validates an entry's `source` (§4.2, §6.1, §6.4).
 * Accepts only owner-written chat messages, reviewed imports, legacy migration records, or derived entries
 * whose `from` ids resolve cleanly.
 */
export function validateSource(ws, source, { knownEntryIds, allowToolSource = false, by } = {}) {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return { ok: false, reason: "missing-source" };
  }
  switch (source.type) {
    case "chat": {
      if (!ws) return { ok: false, reason: "missing-workspace-for-chat-source" };
      return resolveChatSource(ws, source);
    }
    case "import": {
      if (typeof source.importId !== "string" || !source.importId.trim() || source.importId.length > 128) {
        return { ok: false, reason: "invalid-import-id" };
      }
      if (HIDDEN.test(source.importId)) {
        return { ok: false, reason: "invalid-import-id" };
      }
      if (!VALID_IMPORT_PROVIDERS.has(source.provider)) return { ok: false, reason: "invalid-import-provider" };
      if (source.file !== undefined) {
        if (typeof source.file !== "string" || !source.file.trim() || source.file.length > 260) {
          return { ok: false, reason: "invalid-import-file" };
        }
        if (HIDDEN.test(source.file)) {
          return { ok: false, reason: "invalid-import-file-hidden" };
        }
        if (findSecretOrId(source.file)) {
          return { ok: false, reason: "invalid-import-file-secret" };
        }
        if (findInstructionInjection(source.file, { singleLine: true })) {
          return { ok: false, reason: "invalid-import-file-injection" };
        }
        if (detectSensitiveKind(source.file).sensitive) {
          return { ok: false, reason: "invalid-import-file-sensitive" };
        }
      }
      if (source.line !== undefined && (!Number.isInteger(source.line) || source.line < 1)) return { ok: false, reason: "invalid-import-line" };
      return { ok: true };
    }
    case "legacy": {
      if (by !== undefined && by !== "migration") return { ok: false, reason: "legacy-source-requires-migration" };
      if (!VALID_LEGACY_FILES.has(source.file)) return { ok: false, reason: "invalid-legacy-file" };
      if (!Number.isInteger(source.line) || source.line < 1) return { ok: false, reason: "invalid-legacy-line" };
      if (typeof source.botId !== "string" || !BOT_ID_RE.test(source.botId)) return { ok: false, reason: "invalid-legacy-bot" };
      return { ok: true };
    }
    case "derived": {
      if (!Array.isArray(source.from) || source.from.length === 0) return { ok: false, reason: "empty-derived-from" };
      for (const ref of source.from) {
        if (typeof ref !== "string" || !ENTRY_ID_RE.test(ref)) return { ok: false, reason: "invalid-derived-ref" };
        if (knownEntryIds) {
          const exists = typeof knownEntryIds === "function" ? knownEntryIds(ref) : knownEntryIds.has(ref);
          if (!exists) return { ok: false, reason: "unresolved-derived-ref" };
        }
      }
      return { ok: true };
    }
    case "tool": {
      if (!allowToolSource) return { ok: false, reason: "tool-source-forbidden" };
      if (typeof source.tool !== "string" || !source.tool.trim()) return { ok: false, reason: "invalid-tool-name" };
      if (typeof source.evidenceId !== "string" || !source.evidenceId.trim()) return { ok: false, reason: "invalid-evidence-id" };
      if (!Number.isFinite(source.at)) return { ok: false, reason: "invalid-tool-timestamp" };
      return { ok: true };
    }
    default:
      return { ok: false, reason: "unsupported-source-type" };
  }
}

// ── Schema validation (§4.1) ──

/** Validates an Entry object against the §4.1 provenance schema. */
export function validateEntrySchema(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, reason: "entry-not-object" };
  if (entry.v !== 1) return { ok: false, reason: "invalid-schema-version" };
  if (typeof entry.id !== "string" || !ENTRY_ID_RE.test(entry.id)) return { ok: false, reason: "invalid-entry-id" };
  if (!VALID_KINDS.has(entry.kind)) return { ok: false, reason: "invalid-entry-kind" };
  const isErased = entry.tombstone?.reason === "erased";
  const isForgottenTextDropped =
    entry.tombstone?.reason === "forget" &&
    entry.text === "" &&
    Number.isFinite(entry.tombstone?.textDroppedAt);
  if (typeof entry.text !== "string") return { ok: false, reason: "invalid-entry-text" };
  if (isErased) {
    if (entry.text !== "") return { ok: false, reason: "erased-entry-must-clear-text" };
  } else if (!isForgottenTextDropped) {
    if (!entry.text.trim()) return { ok: false, reason: "empty-entry-text" };
    if (entry.text.length > ENTRY_MAX) return { ok: false, reason: "entry-text-over-limit" };
  }
  if (typeof entry.confidence !== "number" || !Number.isFinite(entry.confidence) || entry.confidence < 0 || entry.confidence > 1) {
    return { ok: false, reason: "invalid-confidence" };
  }
  if (entry.sensitivity !== "normal" && entry.sensitivity !== "sensitive") {
    return { ok: false, reason: "invalid-sensitivity" };
  }
  if (!entry.source || typeof entry.source !== "object" || Array.isArray(entry.source)) {
    return { ok: false, reason: "missing-source" };
  }
  if (typeof entry.by !== "string" || !BY_RE.test(entry.by)) return { ok: false, reason: "invalid-by" };
  if (!Array.isArray(entry.bots) || !entry.bots.every((b) => typeof b === "string" && BOT_ID_RE.test(b))) {
    return { ok: false, reason: "invalid-bots" };
  }
  for (const field of ["createdAt", "observedAt", "updatedAt"]) {
    if (typeof entry[field] !== "number" || !Number.isFinite(entry[field]) || entry[field] < 0) {
      return { ok: false, reason: "invalid-" + field };
    }
  }
  if (entry.subject !== undefined) {
    if (!entry.subject || typeof entry.subject !== "object" || !["owner", "person", "group"].includes(entry.subject.type)) {
      return { ok: false, reason: "invalid-subject" };
    }
    if (entry.subject.slug !== undefined && (typeof entry.subject.slug !== "string" || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(entry.subject.slug))) {
      return { ok: false, reason: "invalid-subject-slug" };
    }
  }
  if (entry.domain !== undefined && (typeof entry.domain !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(entry.domain))) {
    return { ok: false, reason: "invalid-domain" };
  }
  if (entry.supersedes !== undefined && (!Array.isArray(entry.supersedes) || !entry.supersedes.every((id) => typeof id === "string" && ENTRY_ID_RE.test(id)))) {
    return { ok: false, reason: "invalid-supersedes" };
  }
  if (entry.supersededBy !== undefined && entry.supersededBy !== null && (typeof entry.supersededBy !== "string" || !ENTRY_ID_RE.test(entry.supersededBy))) {
    return { ok: false, reason: "invalid-supersededBy" };
  }
  if (entry.tombstone !== undefined) {
    const t = entry.tombstone;
    if (!t || typeof t !== "object" || !Number.isFinite(t.at) || typeof t.by !== "string" || !BY_RE.test(t.by) || !VALID_TOMBSTONE_REASONS.has(t.reason)) {
      return { ok: false, reason: "invalid-tombstone" };
    }
  }
  if (entry.textHash !== undefined && (typeof entry.textHash !== "string" || !/^[a-f0-9]{16,128}$/i.test(entry.textHash))) {
    return { ok: false, reason: "invalid-textHash" };
  }
  if (entry.legacyKey !== undefined && (typeof entry.legacyKey !== "string" || !/^[a-f0-9]{16,128}$/i.test(entry.legacyKey))) {
    return { ok: false, reason: "invalid-legacyKey" };
  }
  return { ok: true };
}

// ── Main guard (§6.2, §6.4) ──

/**
 * Continuity guard for every candidate JSONL entry and every staged Markdown line before promote.
 *
 * - Rejects hidden and control characters (`HIDDEN`).
 * - Scrubs credentials and refuses credentials, secrets, government IDs, full card numbers, and bank accounts (§6.2).
 * - Refuses assistant-instruction injection patterns (§6.4).
 * - Refuses sources other than owner-written chat messages, reviewed imports, legacy migrations, or derived entries (§6.4).
 * - Fails closed on sensitive-kind classification across both keyword checks and model labels; refuses sensitive
 *   inferences below confidence 0.9 (§6.2).
 *
 * Returns `{ ok: true, sensitive, sensitivity, categories, text }` or `{ ok: false, reason, detail, categories? }`.
 */
export function continuityGuard(candidate, options = {}) {
  const { ws, knownEntryIds, allowToolSource = false, forbidSensitive = false, requireSource } = options;
  const isMarkdown = typeof candidate === "string" || (candidate && typeof candidate === "object" && candidate.kind === "markdown");

  if (isMarkdown) {
    const text = typeof candidate === "string" ? candidate : candidate.text;
    if (typeof text !== "string") return { ok: false, reason: "invalid-text", detail: "Markdown line must be text." };
    const meta = typeof candidate === "object" && candidate ? candidate : {};
    if (HIDDEN.test(text)) {
      return { ok: false, reason: "hidden-characters", detail: "Hidden or control characters are not allowed." };
    }
    const secretKind = findSecretOrId(text);
    if (secretKind) {
      return { ok: false, reason: "secret-or-id:" + secretKind, detail: "Secrets, credentials, IDs, and card/account numbers are never stored." };
    }
    const injection = findInstructionInjection(text, { singleLine: true });
    if (injection) {
      return { ok: false, reason: injection, detail: "Assistant-instruction pattern refused." };
    }
    if (meta.source !== undefined || requireSource) {
      const src = validateSource(ws, meta.source, { knownEntryIds, allowToolSource, by: meta.by });
      if (!src.ok) return { ok: false, reason: "invalid-source:" + src.reason, detail: "Candidate source is not allowed." };
    }
    const detected = detectSensitiveKind(text, meta);
    if (detected.categories.includes("precise_location")) {
      return {
        ok: false,
        reason: "precise-location-forbidden",
        detail: "Precise location (coordinates, street/home addresses, live location) is never stored in the continuity bank or prompt views.",
        categories: detected.categories,
      };
    }
    if (detected.sensitive) {
      if (forbidSensitive) {
        return { ok: false, reason: "sensitive-forbidden", detail: "Sensitive content is not allowed in this file.", categories: detected.categories };
      }
      if (meta.confidence !== undefined && (typeof meta.confidence !== "number" || meta.confidence < SENSITIVE_CONFIDENCE_MIN)) {
        return { ok: false, reason: "sensitive-low-confidence", detail: "Sensitive entries require confidence >= 0.9.", categories: detected.categories };
      }
    }
    return { ok: true, sensitive: detected.sensitive, sensitivity: detected.sensitivity, categories: detected.categories, text: scrub(text) };
  }

  // JSONL Entry validation
  const schema = validateEntrySchema(candidate);
  if (!schema.ok) return { ok: false, reason: "schema:" + schema.reason, detail: "Entry failed schema validation." };

  const isErased = candidate.tombstone?.reason === "erased";
  const isForgottenTextDropped =
    candidate.tombstone?.reason === "forget" &&
    candidate.text === "" &&
    Number.isFinite(candidate.tombstone?.textDroppedAt);
  const textCleared = isErased || isForgottenTextDropped;
  if (!textCleared) {
    if (HIDDEN.test(candidate.text)) {
      return { ok: false, reason: "hidden-characters", detail: "Hidden or control characters are not allowed." };
    }
    const secretKind = findSecretOrId(candidate.text);
    if (secretKind) {
      return { ok: false, reason: "secret-or-id:" + secretKind, detail: "Secrets, credentials, IDs, and card/account numbers are never stored." };
    }
    const injection = findInstructionInjection(candidate.text, { singleLine: true });
    if (injection) {
      return { ok: false, reason: injection, detail: "Assistant-instruction pattern refused." };
    }
  }

  const src = validateSource(ws, candidate.source, { knownEntryIds, allowToolSource, by: candidate.by });
  if (!src.ok) {
    return { ok: false, reason: "invalid-source:" + src.reason, detail: "Candidate source is not allowed." };
  }

  // Spec §6.4: unreviewed imports keep confidence <= 0.6 until reviewed/accepted by the owner.
  if (
    !textCleared &&
    candidate.source?.type === "import" &&
    candidate.source.reviewed !== true &&
    candidate.accepted !== true &&
    candidate.by !== "owner" &&
    candidate.confidence > 0.6
  ) {
    return {
      ok: false,
      reason: "unreviewed-import-confidence-over-cap",
      detail: "Unreviewed imports must have confidence 0.6 or less until accepted.",
    };
  }

  const detected = detectSensitiveKind(candidate.text, {
    sensitivity: candidate.sensitivity,
    sensitive: candidate.sensitive,
    sensitiveKind: candidate.sensitiveKind,
    domain: candidate.domain,
  });

  if (!textCleared && detected.categories.includes("precise_location")) {
    return {
      ok: false,
      reason: "precise-location-forbidden",
      detail: "Precise location (coordinates, street/home addresses, live location) is never stored in the continuity bank or prompt views.",
      categories: detected.categories,
    };
  }

  if (!textCleared && detected.sensitive) {
    if (forbidSensitive) {
      return { ok: false, reason: "sensitive-forbidden", detail: "Sensitive content is not allowed here.", categories: detected.categories };
    }
    // Fail closed: live sensitive content must carry sensitivity: "sensitive" and confidence >= 0.9.
    // Retired/superseded rows may carry `sensitivity: "sensitive"` at their original confidence
    // when privacy-tightening retires a previously normal low-confidence row so it stays non-shareable.
    if (!candidate.supersededBy && !candidate.tombstone && candidate.confidence < SENSITIVE_CONFIDENCE_MIN) {
      return { ok: false, reason: "sensitive-low-confidence", detail: "Sensitive inferences below confidence 0.9 are refused.", categories: detected.categories };
    }
    if (candidate.sensitivity !== "sensitive") {
      return { ok: false, reason: "sensitive-mislabeled", detail: "Sensitive content must be labeled sensitivity: 'sensitive'.", categories: detected.categories };
    }
  }

  return {
    ok: true,
    sensitive: detected.sensitive,
    sensitivity: detected.sensitivity,
    categories: detected.categories,
    text: scrub(candidate.text),
  };
}
