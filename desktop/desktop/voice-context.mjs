// Per-bot compiled voice context digest ("bot-voice-context-v1", Continuity 2).
// Compiles a compact brief (~55 lines, hard cap 6 KiB UTF-8) from each bot's profile, memory,
// proactive preferences, and future continuity files into <data>/memory/<botId>/derived/voice-context.md.
// Rebuilds off the chat turn path using cheapModel() only when a registered source's SHA-256 hash
// or format_version changes. Sensitive content is filtered before compilation and validated fail-closed
// after compilation. Team members never receive this digest.
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readProfile } from "./bot-profile-files.mjs";
import { cheapModel, scrub } from "./hill-climber.mjs";
import { isPreciseLocationText } from "./continuity-guard.mjs";

/** Capability advertised over the link when read-only voice digest viewing and rebuilding are available (owner-only). */
export const BOT_VOICE_CONTEXT = "bot-voice-context-v1";

/** Bumped when the frontmatter contract or compiler layout changes incompatibly. */
export const VOICE_CONTEXT_FORMAT_VERSION = 1;

/** Strict hard size cap for the entire voice-context.md file (frontmatter + body) in UTF-8 bytes. */
export const MAX_DIGEST_BYTES = 6 * 1024; // 6,144 UTF-8 bytes

/** Default per-bot debounce window before running an off-path rebuild after source edits (spec §9). */
export const VOICE_CONTEXT_DEBOUNCE_MS = 5 * 60_000;

const SOURCE_MAX_BYTES = 64 * 1024;
const COMPILE_TIMEOUT_MS = 90_000;
const BOT_ID = /^[\w-]{1,80}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const HIDDEN_GLOBAL = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** Profile files whose edits affect the voice digest. */
export const VOICE_CONTEXT_PROFILE_FILES = new Set(["IDENTITY.md", "USER.md", "PROACTIVE_PREFERENCES.md"]);

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const sha256Bytes = (buf) => createHash("sha256").update(buf).digest("hex");

/** Reads raw bytes of `<data>/memory/<botId>/derived/voice-context.md` safely (no symlinks/hardlinks), or null if absent. */
function readDigestBytesSafe(ws, botId) {
  const dir = ensureSafeDirectoryChain(ws.dir, ["memory", botId, "derived"], { create: false });
  if (!dir) return null;
  const target = join(dir, "voice-context.md");
  let stat;
  try {
    stat = lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Refused unsafe file: voice-context.md");
  if (stat.nlink !== 1) throw new Error("Refused hardlinked file: voice-context.md");
  if (stat.size > SOURCE_MAX_BYTES) throw new Error("File exceeds size cap: voice-context.md");
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(target, flags);
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) throw new Error("Refused non-regular file: voice-context.md");
    if (fdStat.nlink !== 1) throw new Error("Refused hardlinked file: voice-context.md");
    if (fdStat.size > SOURCE_MAX_BYTES) throw new Error("File exceeds size cap: voice-context.md");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function assertBotId(botId) {
  if (typeof botId !== "string" || !BOT_ID.test(botId)) throw new Error("Unknown bot");
}

function safeRealpath(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * Verifies every existing directory segment from `rootDir` down to `targetDir` is a real directory
 * (never a symlink) and resolves inside `rootDir`. When `create` is true, creates missing segments
 * with `0o700`.
 */
function ensureSafeDirectoryChain(rootDir, segments, { create = false } = {}) {
  const rootReal = safeRealpath(rootDir);
  if (!rootReal) return null;
  let current = rootReal;
  for (const seg of segments) {
    const next = join(current, seg);
    let stat = null;
    try {
      stat = lstatSync(next);
    } catch (error) {
      if (error?.code !== "ENOENT") return null;
    }
    if (!stat) {
      if (!create) return null;
      mkdirSync(next, { mode: 0o700 });
      try {
        chmodSync(next, 0o700);
      } catch {}
      stat = lstatSync(next);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const real = safeRealpath(next);
    if (!real || real !== resolve(next)) return null;
    current = real;
  }
  return current;
}

/**
 * Safely reads a regular UTF-8 file under `rootDir` with O_NOFOLLOW, nlink === 1, and size cap.
 * Returns null if the file does not exist; throws if it is a symlink, hardlink, directory, or too large.
 */
function readRegularFileBounded(rootDir, dirSegments, fileName, maxBytes) {
  const dir = ensureSafeDirectoryChain(rootDir, dirSegments, { create: false });
  if (!dir) return null;
  const target = join(dir, fileName);
  let stat;
  try {
    stat = lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Refused unsafe file: " + fileName);
  if (stat.nlink !== 1) throw new Error("Refused hardlinked file: " + fileName);
  if (stat.size > maxBytes) throw new Error("File exceeds size cap: " + fileName);
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(target, flags);
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) throw new Error("Refused non-regular file: " + fileName);
    if (fdStat.nlink !== 1) throw new Error("Refused hardlinked file: " + fileName);
    if (fdStat.size > maxBytes) throw new Error("File exceeds size cap: " + fileName);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Returns the expected on-disk path `<data>/memory/<botId>/derived/voice-context.md`. */
export function voiceDigestPath(ws, botId) {
  assertBotId(botId);
  return join(ws.dir, "memory", botId, "derived", "voice-context.md");
}

/**
 * Safely unlinks `<data>/memory/<botId>/derived/voice-context.md`, verifying the directory chain
 * and target file (regular file, non-symlink, nlink === 1) and ignoring ENOENT.
 */
function removeDigestSafe(ws, botId) {
  if (!ws?.dir || typeof botId !== "string" || !BOT_ID.test(botId)) return false;
  const dir = ensureSafeDirectoryChain(ws.dir, ["memory", botId, "derived"], { create: false });
  if (!dir) return false;
  const target = join(dir, "voice-context.md");
  let stat;
  try {
    stat = lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    return false;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return false;
  try {
    unlinkSync(target);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Atomically writes `voice-context.md` with 0o700 directories, 0o600 file permissions,
 * symlink/hardlink checks, and strict 6 KiB UTF-8 enforcement.
 */
function writeDigestAtomic(ws, botId, fullText) {
  assertBotId(botId);
  if (typeof fullText !== "string" || !fullText) throw new Error("Voice digest is empty.");
  if (Buffer.byteLength(fullText, "utf8") > MAX_DIGEST_BYTES) {
    throw new Error("Voice digest exceeds the " + MAX_DIGEST_BYTES + "-byte size cap.");
  }
  const dir = ensureSafeDirectoryChain(ws.dir, ["memory", botId, "derived"], { create: true });
  if (!dir) throw new Error("Refused unsafe directory for voice digest.");
  const target = join(dir, "voice-context.md");
  try {
    const existing = lstatSync(target);
    if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1) {
      throw new Error("Refused unsafe existing voice digest file.");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const tmp = join(dir, ".voice-context." + randomUUID() + ".tmp");
  try {
    writeFileSync(tmp, fullText, { flag: "wx", mode: 0o600, encoding: "utf8" });
    try {
      chmodSync(tmp, 0o600);
    } catch {}
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// ── Text hygiene & sensitive content filtering (spec §6.2) ──

/** Strips invisible and control characters while keeping normal newlines. */
export function stripHiddenChars(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(HIDDEN_GLOBAL, (ch) => (ch === "\n" ? "\n" : ""));
}

/** Extracts raw YAML frontmatter if present, returning { frontmatter, body }. */
function splitFrontmatter(raw) {
  const normalized = String(raw ?? "").replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---\n")) return { frontmatter: null, body: normalized };
  const close = normalized.indexOf("\n---\n", 4);
  if (close !== -1) {
    return { frontmatter: normalized.slice(4, close), body: normalized.slice(close + 5) };
  }
  if (normalized.endsWith("\n---")) {
    return { frontmatter: normalized.slice(4, -4), body: "" };
  }
  return { frontmatter: null, body: normalized };
}

/** True when YAML frontmatter marks a whole source file as sensitive. */
function isFrontmatterSensitive(frontmatter) {
  if (!frontmatter) return false;
  if (/^\s*sensitive\s*:\s*(?:true|yes|1)\s*$/im.test(frontmatter)) return true;
  if (/^\s*(?:sensitivity|classification|privacy|kind|category)\s*:\s*["']?sensitive["']?\s*$/im.test(frontmatter)) return true;
  if (/^\s*tags\s*:\s*\[[^\]]*\bsensitive\b[^\]]*\]/im.test(frontmatter)) return true;
  return false;
}

const SENSITIVE_MARKER_RE = /(?:\[sensitive\]|\(sensitive\)|#sensitive\b|<!--\s*sensitive\b|<sensitive\b|\bsensitive\s*:\s*(?:true|yes)\b|\bsensitivity\s*:\s*["']?sensitive["']?\b)/i;

const SENSITIVE_HEADING_RE = /\b(sensitive|credentials?|passwords?|secrets?|api\s*keys?|medical|health|diagnos(?:is|es)|medications?|allergies|personal\s+finances?|financial\s+accounts?|bank(?:ing)?\s+details?|legal\s+matters?|litigation|immigration|religion|political\s+views?|sexual\s+orientation|home\s+address)\b/i;

/** Hard secret patterns that should never appear in voice digests (fail closed). */
const HARD_SECRET_PATTERNS = [
  { category: "credentials", re: /\bsk[-_][A-Za-z0-9_.-]{12,}/ },
  { category: "credentials", re: /\b(?:pk|rk)[-_](?:live|test)[-_][A-Za-z0-9_.-]{12,}/ },
  { category: "credentials", re: /\b(?:gh[pousr]|github_pat|npm|hf|shpat|whsec)_[A-Za-z0-9_.-]{12,}/ },
  { category: "credentials", re: /\b(?:glpat|xox[abprs])-[A-Za-z0-9_.-]{12,}/ },
  { category: "credentials", re: /\bya29\.[A-Za-z0-9_.-]{12,}/ },
  { category: "credentials", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { category: "credentials", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { category: "credentials", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { category: "credentials", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { category: "credentials", re: /\bhttps?:\/\/[^\s/:@]+:[^\s/@]+@/i },
  { category: "credentials", re: /\b(?:password|passwd|pwd|api[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token|bearer[_-]?token|refresh[_-]?token|recovery\s+code|backup\s+code|door\s+code|alarm\s+code|gate\s+code|garage\s+code|pin\s+code|passcode|seed\s+phrase|totp\s+secret)\s*[:=]\s*\S+/i },
  { category: "credentials", re: /\b(?:pin|passcode|door\s+code|alarm\s+code|gate\s+code|garage\s+code)\s+(?:is\s+)?#?\d{4,8}\b/i },
  { category: "credentials", re: /\b\d{3}-\d{2}-\d{4}\b/ }, // SSN
  { category: "credentials", re: /\b(?:4\d{3}|5[1-5]\d{2}|3[47]\d{2}|6(?:011|5\d{2}))[- ]?\d{4}[- ]?\d{4}[- ]?\d{3,4}\b/ }, // Payment card numbers
  { category: "credentials", re: /\b(?:ssn|social\s+security(?:\s+number)?|passport\s+(?:number|no\.?|#)|driver'?s?\s+license(?:\s+number|\s+#)?|routing\s+number|iban|swift\s+code|cvv|cvc|tax\s+id|ein)\b/i },
];

/** Spec §6.2 sensitive categories (checked line by line before and after compilation). */
const SENSITIVE_CATEGORY_PATTERNS = [
  {
    category: "health",
    re: /\b(?:diagnos(?:ed|is|es)|medication|prescription|prescribed|dosage|\d+\s?mg\b|blood\s+pressure|cholesterol|a1c|allerg(?:y|ic|ies)|celiac|gluten[- ]free|asthma|diabetes|diabetic|insulin|migraine|epilepsy|seizure|hypertension|depression|anxiety\s+disorder|bipolar|adhd|autism|autistic|ptsd|cancer|tumor|chemo(?:therapy)?|biopsy|surgery|hospitaliz(?:ed|ation)|therapist|psychiatrist|psychologist|medical\s+(?:history|record|condition|visit)|health\s+condition|doctor'?s?\s+appointment|oncologist|cardiologist|dermatologist|pediatrician|lab\s+results?|mri\s+scan|ct\s+scan|x-ray|patient\s+id|health\s+insurance)\b/i,
  },
  {
    category: "finance",
    re: /\b(?:salary|annual\s+income|household\s+income|net\s+worth|paycheck|compensation\s+package|bank\s+account|checking\s+account|savings\s+account|brokerage\s+account|investment\s+account|retirement\s+account|account\s+number|account\s+balance|routing\s+number|wire\s+transfer|401\s*\(?k\)?|roth\s+ira|traditional\s+ira|credit\s+score|fico\s+score|credit\s+limit|credit\s+card\s+(?:number|balance|debt)|mortgage\s+(?:rate|balance|payment)|student\s+loan|loan\s+balance|personal\s+debt|tax\s+return|irs\s+audit|w-?2\s+income)\b/i,
  },
  {
    category: "finance",
    re: /(?:\$|€|£)\s*\d[\d,]*(?:\.\d{1,2})?\s*(?:k|m|million|thousand)?\s*(?:\/(?:yr|year|mo|month|hr|hour)|a\s+(?:year|month)|per\s+(?:year|month)|salary|income|bonus|balance|debt|mortgage|rent|owe|owed|net\s+worth|savings|in\s+(?:checking|savings|brokerage|debt|the\s+bank))\b/i,
  },
  {
    category: "finance",
    re: /\b(?:salary|income|bonus|balance|debt|mortgage|rent|net\s+worth|savings|owed?)\s*(?:is|of|:|=)\s*(?:\$|€|£)\s*\d[\d,]*/i,
  },
  {
    category: "identity_protected",
    re: /\b(?:sexual\s+orientation|gay|lesbian|bisexual|queer|transgender|non-?binary|heterosexual|lgbtq\+?|religion|religious|christian(?:ity)?|catholic|protestant|evangelical|muslim|islam(?:ic)?|jewish|judaism|hindu(?:ism)?|buddhis[mt]|sikh(?:ism)?|atheist|agnostic|attends?\s+(?:church|mosque|synagogue|temple)|political\s+(?:party|views?|affiliation|beliefs?)|democrat(?:ic)?\s+party|republican\s+party|libertarian|votes?\s+(?:straight\s+)?(?:democrat|republican|conservative|liberal|green|libertarian|for\b)|voted\s+for|campaign\s+donation|ethnicity|ethnic\s+background|racial\s+background|immigration\s+status|visa\s+status|green\s+card|h-?1b|daca|asylum\s+seeker|undocumented|naturalization)\b/i,
  },
  {
    category: "legal",
    re: /\b(?:lawsuit|litigation|sued|suing|plaintiff|defendant|subpoena|deposition|divorce\s+(?:attorney|proceedings?|settlement|decree)|child\s+custody|custody\s+(?:battle|dispute|agreement)|restraining\s+order|court\s+(?:date|hearing|order|case)|criminal\s+(?:record|charge|case)|arrest(?:ed)?|conviction|indictment|probation|parole|bankruptcy|legal\s+(?:dispute|matter|counsel|claim|settlement)|settlement\s+agreement|retainer\s+with\s+(?:lawyer|attorney)|my\s+(?:lawyer|attorney))\b/i,
  },
  {
    category: "location_precise",
    re: /\b\d{1,6}\s+(?:[NSEW]\.?\s+)?[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,2}\s+(?:St\.?|Street|Ave\.?|Avenue|Rd\.?|Road|Blvd\.?|Boulevard|Dr\.?|Drive|Ln\.?|Lane|Ct\.?|Court|Pl\.?|Place|Way|Cir\.?|Circle|Pkwy\.?|Parkway|Ter\.?|Terrace|Trl\.?|Trail)\b(?:\s*(?:,|\b(?:Apt|Unit|Suite|Ste|#)\b)|\s*$)/i,
  },
  {
    category: "location_precise",
    re: /\b(?:home\s+address|street\s+address|residential\s+address|lives\s+at\s+\d+)\b/i,
  },
  {
    category: "location_precise",
    re: /(?:^|[\s(,])(?:lat(?:itude)?\s*[:=]\s*)?-?\d{1,2}\.\d{3,}\s*,\s*(?:lon(?:gitude)?\s*[:=]\s*)?-?\d{1,3}\.\d{3,}\b/i,
  },
];

const CHILD_REF_RE = /\b(?:child|children|kid|kids|son|daughter|toddler|infant|baby|stepchild|stepson|stepdaughter|grandchild|grandson|granddaughter|minor)\b/i;
const CHILD_DETAIL_RE = /\b(?:school|elementary|middle\s+school|high\s+school|preschool|daycare|kindergarten|grade\b|\d+(?:st|nd|rd|th)\s+grade|teacher|classroom|bus\s+(?:stop|route|#)|pickup|drop-?off|carpool|soccer\s+practice|piano\s+lesson|birthday|born\s+(?:in|on)|age\s+\d+|\d+\s*(?:years?|yrs?|months?)\s+old|turned\s+\d+|pediatrician|allerg(?:y|ic)|iep|504\s+plan)\b/i;

/**
 * Checks a single line for explicit sensitive markers, secrets, or §6.2 sensitive categories.
 * Returns the matched category name or null when clean.
 */
export function findSensitiveMatch(line) {
  if (typeof line !== "string" || !line.trim()) return null;
  if (SENSITIVE_MARKER_RE.test(line)) return "sensitive_marker";
  for (const { category, re } of HARD_SECRET_PATTERNS) {
    if (re.test(line)) return category;
  }
  for (const { category, re } of SENSITIVE_CATEGORY_PATTERNS) {
    if (re.test(line)) return category;
  }
  if (isPreciseLocationText(line)) return "location_precise";
  if (CHILD_REF_RE.test(line) && CHILD_DETAIL_RE.test(line)) return "children_details";
  return null;
}

/**
 * Filters sensitive frontmatter, sections, lines, and secrets from a source document BEFORE
 * sending it to the digest compiler.
 */
export function filterSensitiveSource(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return "";
  const cleaned = stripHiddenChars(rawText);
  const { frontmatter, body } = splitFrontmatter(cleaned);
  if (isFrontmatterSensitive(frontmatter)) return "";
  const lines = body.split("\n");
  const kept = [];
  let skipHeadingLevel = 0;
  for (const line of lines) {
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      if (skipHeadingLevel > 0 && level <= skipHeadingLevel) skipHeadingLevel = 0;
      if (skipHeadingLevel === 0 && (SENSITIVE_MARKER_RE.test(line) || SENSITIVE_HEADING_RE.test(headingMatch[2]))) {
        skipHeadingLevel = level;
        continue;
      }
    }
    if (skipHeadingLevel > 0) continue;
    if (findSensitiveMatch(line)) continue;
    kept.push(scrub(line));
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Validates and sanitizes raw model output after compilation (fail closed).
 * Returns cleaned body text, or throws when empty, malformed, or containing sensitive content / secrets.
 */
export function sanitizeAndValidateDigestBody(rawOutput) {
  if (typeof rawOutput !== "string") throw new Error("Voice digest compiler returned no text.");
  let text = stripHiddenChars(rawOutput).trim();
  // Unwrap a single outer markdown/text fence if the model included one.
  const fenced = /^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$/i.exec(text);
  if (fenced) text = fenced[1].trim();
  if (!text) throw new Error("Voice digest compiler returned an empty digest.");
  // Reject output that unexpectedly embeds YAML frontmatter (prevents header injection / malformed file).
  if (/^---\s*(?:\n|$)/.test(text)) {
    throw new Error("Voice digest output must not include frontmatter.");
  }
  // Check every line fail-closed against sensitive markers, hard secrets, and §6.2 categories.
  const lines = text.split("\n");
  for (const line of lines) {
    const match = findSensitiveMatch(line);
    if (match) {
      throw new Error("Voice digest output rejected: contained sensitive content (" + match + ").");
    }
  }
  const scrubbed = scrub(text).replace(/\n{3,}/g, "\n\n").trim();
  if (!scrubbed) throw new Error("Voice digest output was empty after sanitization.");
  // Re-verify post-scrub output has no hidden/control chars and no sensitive matches.
  for (const line of scrubbed.split("\n")) {
    const match = findSensitiveMatch(line);
    if (match) {
      throw new Error("Voice digest output rejected after scrubbing (" + match + ").");
    }
  }
  return scrubbed;
}

// ── Frontmatter formatting, parsing, and strict UTF-8 truncation ──

/** Cleanly truncates UTF-8 text to fit within `maxBytes` without splitting lines unnecessarily or breaking code points. */
export function truncateUtf8Body(body, maxBytes) {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(body, "utf8") <= maxBytes) return body;
  const lines = body.split("\n");
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const addBytes = (kept.length > 0 ? 1 : 0) + Buffer.byteLength(line, "utf8");
    if (used + addBytes > maxBytes) break;
    kept.push(line);
    used += addBytes;
  }
  const byLines = kept.join("\n").trimEnd();
  if (byLines) return byLines;
  // Single line longer than maxBytes: slice safely on Unicode code points.
  let out = "";
  let bytes = 0;
  for (const ch of body) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out.trimEnd();
}

function formatYamlKey(key) {
  return /^[A-Za-z0-9._/-]+$/.test(key) ? key : JSON.stringify(key);
}

/** Builds the complete voice-context.md document, enforcing MAX_DIGEST_BYTES without breaking frontmatter or UTF-8. */
export function formatVoiceDigest({ formatVersion = VOICE_CONTEXT_FORMAT_VERSION, generatedAt, sourceHashes, body }) {
  const keys = Object.keys(sourceHashes ?? {}).sort();
  const headerLines = [
    "---",
    "format_version: " + formatVersion,
    "generated_at: " + JSON.stringify(generatedAt),
    "source_hashes:",
    ...keys.map((key) => "  " + formatYamlKey(key) + ": " + JSON.stringify(sourceHashes[key])),
    "---",
    "",
  ];
  const frontmatter = headerLines.join("\n");
  const fmBytes = Buffer.byteLength(frontmatter, "utf8");
  const bodyBudget = MAX_DIGEST_BYTES - fmBytes - 1; // reserve trailing newline
  if (bodyBudget <= 0) throw new Error("Voice digest frontmatter exceeds size budget.");
  const fittedBody = truncateUtf8Body(String(body ?? "").trim(), bodyBudget);
  if (!fittedBody) throw new Error("Voice digest body did not fit within size budget.");
  const full = frontmatter + fittedBody + "\n";
  if (Buffer.byteLength(full, "utf8") > MAX_DIGEST_BYTES) {
    throw new Error("Formatted voice digest exceeded hard byte cap.");
  }
  return { full, body: fittedBody, bytes: Buffer.byteLength(full, "utf8") };
}

function unquoteYaml(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/** Parses and validates a voice-context.md file. Returns null if malformed, oversized, or failing safety checks. */
export function parseVoiceDigest(raw) {
  if (typeof raw !== "string" || !raw) return null;
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes > MAX_DIGEST_BYTES) return null;
  const normalized = raw.replace(/\r\n?/g, "\n");
  const { frontmatter, body } = splitFrontmatter(normalized);
  if (frontmatter === null) return null;
  let formatVersion = null;
  let generatedAt = null;
  let sourceHashes = null;
  let inHashes = false;
  for (const line of frontmatter.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (inHashes) {
      const entry = /^ {2,}([^:]+):\s*(.+)$/.exec(line);
      if (entry) {
        const key = unquoteYaml(entry[1]);
        const val = unquoteYaml(entry[2]);
        if (!key || typeof val !== "string" || !SHA256_HEX.test(val)) return null;
        sourceHashes[key] = val;
        continue;
      }
      inHashes = false;
    }
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (!kv) return null;
    const [, key, rest] = kv;
    if (key === "format_version") {
      if (!/^\d+$/.test(rest.trim())) return null;
      formatVersion = Number.parseInt(rest.trim(), 10);
    } else if (key === "generated_at") {
      const val = unquoteYaml(rest);
      if (typeof val !== "string" || Number.isNaN(Date.parse(val))) return null;
      generatedAt = val;
    } else if (key === "source_hashes") {
      if (rest.trim() === "{}") {
        sourceHashes = {};
      } else if (rest.trim() === "") {
        sourceHashes = {};
        inHashes = true;
      } else {
        return null;
      }
    } else {
      return null;
    }
  }
  if (!Number.isInteger(formatVersion) || formatVersion < 1 || !generatedAt || !sourceHashes) return null;
  const trimmedBody = stripHiddenChars(body).trim();
  if (!trimmedBody) return null;
  // Fail closed on read as well in case the file on disk was tampered with.
  for (const line of trimmedBody.split("\n")) {
    if (findSensitiveMatch(line)) return null;
  }
  const cleanBody = scrub(trimmedBody);
  return {
    formatVersion,
    generatedAt,
    sourceHashes,
    body: cleanBody,
    bytes,
  };
}

/** Reads and validates `<data>/memory/<botId>/derived/voice-context.md`, returning null when missing or invalid. */
export function readVoiceDigest(ws, botId) {
  if (!ws?.dir || typeof botId !== "string" || !BOT_ID.test(botId)) return null;
  try {
    const raw = readRegularFileBounded(ws.dir, ["memory", botId, "derived"], "voice-context.md", MAX_DIGEST_BYTES);
    if (raw === null) return null;
    return parseVoiceDigest(raw);
  } catch {
    return null;
  }
}

// ── Extensible source registry ──

function safeReadProfileSource(ws, botId, file) {
  try {
    const text = readProfile(ws, botId, file);
    return text && text.trim() ? text : null;
  } catch {
    return null;
  }
}

function safeReadMemorySource(ws, dirSegments, fileName) {
  try {
    const text = readRegularFileBounded(ws.dir, dirSegments, fileName, SOURCE_MAX_BYTES);
    return text && text.trim() ? text : null;
  } catch {
    return null;
  }
}

/**
 * Default data-driven source registry for voice digest compilation.
 * Built-in sources: IDENTITY.md, USER.md, MEMORY.md, PROACTIVE_PREFERENCES.md.
 * Future continuity files (alignment SYNTHESIS.md and people INDEX.md) plug in automatically
 * as soon as they exist on disk without modifying the compiler or hash logic.
 */
export const DEFAULT_VOICE_CONTEXT_SOURCES = [
  {
    key: "IDENTITY.md",
    label: "Bot identity (IDENTITY.md)",
    read: (ws, botId) => safeReadProfileSource(ws, botId, "IDENTITY.md"),
  },
  {
    key: "USER.md",
    label: "About the person (USER.md)",
    read: (ws, botId) => safeReadProfileSource(ws, botId, "USER.md"),
  },
  {
    key: "MEMORY.md",
    label: "Bot memory (MEMORY.md)",
    read: (ws, botId) => safeReadMemorySource(ws, ["memory", botId], "MEMORY.md"),
  },
  {
    key: "PROACTIVE_PREFERENCES.md",
    label: "Proactive preferences and hard silences (PROACTIVE_PREFERENCES.md)",
    read: (ws, botId) => safeReadProfileSource(ws, botId, "PROACTIVE_PREFERENCES.md"),
  },
  {
    key: "alignment/SYNTHESIS.md",
    label: "Alignment synthesis (alignment/SYNTHESIS.md)",
    read: (ws, botId) => safeReadMemorySource(ws, ["memory", botId, "alignment"], "SYNTHESIS.md"),
  },
  {
    key: "people/INDEX.md",
    label: "People index (people/INDEX.md)",
    read: (ws, botId) =>
      safeReadMemorySource(ws, ["memory", "@owner", "people"], "INDEX.md") ??
      safeReadMemorySource(ws, ["memory", botId, "people"], "INDEX.md"),
  },
];

/** Compares two source_hashes maps for exact key and hash equality. */
export function hashesEqual(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    if (aKeys[i] !== bKeys[i] || a[aKeys[i]] !== b[bKeys[i]]) return false;
  }
  return true;
}

// ── Compiler prompt & cheap-model no-tools session ──

function buildCompilerPrompt(bot, filteredSources) {
  const botName = String(bot?.name ?? "the bot").slice(0, 80);
  const botRole = String(bot?.role ?? "").trim().slice(0, 200);
  const sections = filteredSources
    .map((src) => "### " + src.label + "\n" + src.filtered)
    .join("\n\n");
  return [
    "Compile a compact spoken-context brief for live voice calls for the bot \"" + botName + "\"" + (botRole ? " (" + botRole + ")" : "") + ".",
    "",
    "Requirements:",
    "- Target about 45 to 55 short lines total (strictly under 4,800 characters).",
    "- Plain markdown only. Start directly with the first heading. Output NO YAML frontmatter, NO code fences, and NO preamble.",
    "- Cover these sections (omit any section that has no facts in the sources):",
    "  ## Who I am",
    "  ## Who the person is",
    "  ## Active projects",
    "  ## Preferences",
    "  ## Standing rules and hard silences",
    "  ## Recurring commitments",
    "- Preserve every explicit standing rule, 'never tell me about' topic, and hard silence from the sources concisely.",
    "- STRICT PRIVACY EXCLUSIONS — omit completely:",
    "  1. Credentials, passwords, API keys, tokens, PINs, door/alarm codes, SSNs, passport/license IDs, payment card numbers.",
    "  2. Health, medical diagnoses, medications, dosages, allergies, therapy, or doctors.",
    "  3. Personal finances: salaries, incomes, net worth, debts, balances, bank/brokerage/retirement account numbers or dollar amounts.",
    "  4. Sexual orientation, religion, political views/parties, ethnicity, or immigration status.",
    "  5. Legal matters, lawsuits, attorneys, divorce, or custody.",
    "  6. Details about children beyond name and relation (omit schools, grades, ages, birthdays, schedules).",
    "  7. Precise street addresses or GPS coordinates (city/region/time zone is fine).",
    "  8. Any entry marked sensitive.",
    "",
    "Sources:",
    sections,
  ].join("\n");
}

/** Runs a one-shot no-tools background session using cheapModel() (matching hill-climber.mjs + workspace.mjs compaction). */
async function compileWithCheapModel(ws, bot, prompt) {
  const chosen = bot?.model ?? ws.state?.settings?.model;
  const choice = chosen?.provider === "botkins-router" ? (ws.router?.resolve?.(chosen) ?? chosen) : chosen;
  let model = choice;
  try {
    const models = typeof ws.models === "function" ? await ws.models() : [];
    model = cheapModel(choice, models);
  } catch {}
  if (!model?.provider || typeof ws.runnerFor !== "function") {
    throw new Error("No model provider is configured to build the voice digest.");
  }
  const { provider, hosted } = await ws.runnerFor(model);
  const scratchDir = join(ws.dir, "scratch", "voice-digest-" + randomUUID());
  mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
  let session;
  let timer;
  try {
    session = await provider.openSession({
      sessionId: "voice-digest-" + randomUUID(),
      established: false,
      hasReplies: false,
      temporary: true,
      sourcesOnly: true,
      unattended: true,
      folder: scratchDir,
      coding: false,
      model: hosted?.model ?? model,
      ...(hosted && { inference: hosted.inference }),
      approval: "ask",
      instructions:
        "You compile concise, privacy-safe voice context briefs from provided workspace notes. Follow every privacy exclusion strictly. Output only the markdown brief body with no frontmatter and no code fences.",
      context: "",
      tools: [],
      skills: { directories: [], disabled: [] },
      mcpServers: {},
      plugins: [],
      history: () => [],
      handlers: {
        permission: () => ({ allow: false }),
        question: () => {
          throw new Error("Voice digest build cannot ask questions.");
        },
        planExit: () => ({ approved: false }),
        autoSwitch: () => "no",
        form: () => ({ action: "cancel" }),
      },
    });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Voice digest build timed out.")), COMPILE_TIMEOUT_MS);
      timer.unref?.();
    });
    const result = await Promise.race([session.send({ prompt }, COMPILE_TIMEOUT_MS), timeout]);
    const text = typeof result === "string" ? result : result?.text;
    if (typeof text !== "string" || !text.trim()) throw new Error("Model returned an empty voice digest.");
    return text;
  } finally {
    clearTimeout(timer);
    if (session) await session.close({ discard: true }).catch(() => {});
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

// ── Per-workspace VoiceContext manager ──

export class VoiceContext {
  /**
   * @param ws Workspace instance
   * @param options.sources Optional custom source registry entries (defaults to DEFAULT_VOICE_CONTEXT_SOURCES)
   * @param options.debounceMs Debounce delay before off-path rebuilds (default 5 minutes)
   * @param options.compile Optional custom async compiler `({ bot, prompt, sources, ws }) => string` (for tests)
   * @param options.now Optional clock `() => Date` (for tests)
   */
  constructor(ws, options = {}) {
    this.ws = ws;
    this.sources = [...(options.sources ?? DEFAULT_VOICE_CONTEXT_SOURCES)];
    this.debounceMs = typeof options.debounceMs === "number" && options.debounceMs >= 0 ? options.debounceMs : VOICE_CONTEXT_DEBOUNCE_MS;
    this.compileFn = options.compile ?? null;
    this.now = options.now ?? (() => new Date());
    this.jobs = new Map();
    this.closed = false;
  }

  /** Registers an additional source entry (data-driven extensibility for future continuity layers). */
  registerSource(source) {
    if (!source || typeof source.key !== "string" || !source.key || typeof source.read !== "function") {
      throw new Error("A voice context source requires a key and a read(ws, botId) function.");
    }
    const existing = this.sources.findIndex((s) => s.key === source.key);
    if (existing >= 0) this.sources[existing] = source;
    else this.sources.push(source);
  }

  /** Collects present registered sources, their SHA-256 hashes, and sensitive-filtered prompt text. */
  collectSources(botId) {
    assertBotId(botId);
    const sourceHashes = {};
    const filteredSources = [];
    for (const source of this.sources) {
      let raw = null;
      try {
        raw = source.read(this.ws, botId);
      } catch {
        raw = null;
      }
      if (typeof raw !== "string" || !raw.trim()) continue;
      sourceHashes[source.key] = sha256(raw);
      const filtered = filterSensitiveSource(raw);
      if (filtered) {
        filteredSources.push({ key: source.key, label: source.label ?? source.key, filtered });
      }
    }
    return { sourceHashes, filteredSources };
  }

  /** Reads the current valid digest on disk (or null if missing/corrupt/oversized). */
  read(botId) {
    return readVoiceDigest(this.ws, botId);
  }

  /** True when the digest on disk is missing, invalid, wrong format_version, has drifted source hashes, or should be cleared because sources are empty or all sensitive. */
  isStale(botId, existing = undefined) {
    const digest = existing === undefined ? this.read(botId) : existing;
    const { sourceHashes, filteredSources } = this.collectSources(botId);
    if (Object.keys(sourceHashes).length === 0 || filteredSources.length === 0) return Boolean(digest);
    if (!digest) return true;
    if (digest.formatVersion !== VOICE_CONTEXT_FORMAT_VERSION) return true;
    return !hashesEqual(digest.sourceHashes, sourceHashes);
  }

  /**
   * Checks a bot for external-edit hash drift or missing digest and schedules a debounced off-path rebuild.
   * Safe to call on read (`liveContextFor`) or startup; never blocks on model calls.
   */
  checkDriftAndSchedule(botId, existing = undefined) {
    if (this.ws?.learningPolicy?.enabled && !this.ws.upkeep?.enabledFor(botId, 'voice-digest')) return false;
    if (this.closed || typeof botId !== "string" || !BOT_ID.test(botId)) return false;
    if (!this.ws?.state?.bots?.some((b) => b.id === botId)) return false;
    if (!this.isStale(botId, existing)) return false;
    this.schedule(botId);
    return true;
  }

  /** Startup sweep: checks every bot for missing or drifted voice digests and queues debounced rebuilds. */
  checkAllDrift() {
    if (this.closed) return;
    for (const bot of this.ws?.state?.bots ?? []) {
      try {
        this.checkDriftAndSchedule(bot.id);
      } catch {}
    }
  }

  /** Schedules a per-bot debounced rebuild, coalescing rapid edits and overlapping in-flight runs. */
  schedule(botId, { delayMs = this.debounceMs } = {}) {
    if (this.ws?.learningPolicy?.enabled && !this.ws.upkeep?.enabledFor(botId, 'voice-digest')) return;
    if (this.closed || typeof botId !== "string" || !BOT_ID.test(botId)) return;
    if (!this.ws?.state?.bots?.some((b) => b.id === botId)) return;
    // Route automatic background rebuilds through the Upkeep runner when registered so global/bot switches,
    // battery guard, locks, staging, and undo all govern automatic voice-digest runs.
    if (this.ws?.upkeep?.passes?.has("voice-digest")) {
      const { sourceHashes } = this.collectSources(botId);
      const hashSig = sha256(
        JSON.stringify(Object.entries(sourceHashes).sort(([a], [b]) => a.localeCompare(b))),
      ).slice(0, 16);
      const existing = this.read(botId);
      const window = `voice:${hashSig}:${existing?.generatedAt ?? "none"}`;
      this.ws.upkeep.scheduleDebounced("voice-digest", { botId, delayMs, window });
      return;
    }
    let entry = this.jobs.get(botId);
    if (!entry) {
      entry = { timer: null, running: null, dirty: false, lastError: "" };
      this.jobs.set(botId, entry);
    }
    if (entry.running) {
      entry.dirty = true;
      return;
    }
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void this.runPass(botId).catch(() => {});
    }, delayMs);
    entry.timer.unref?.();
  }

  /**
   * Clean per-bot upkeep pass entry point (also used by Continuity 4 `voice-digest` pass).
   * Skips with zero model calls when `format_version` and all `source_hashes` match unless `force: true`.
   */
  async runPass(botId, { force = false } = {}) {
    if (this.closed) return { status: "skipped", reason: "closed" };
    assertBotId(botId);
    const bot = this.ws?.state?.bots?.find((b) => b.id === botId);
    if (!bot) return { status: "failed", error: "Unknown bot" };
    let entry = this.jobs.get(botId);
    if (!entry) {
      entry = { timer: null, running: null, dirty: false, lastError: "" };
      this.jobs.set(botId, entry);
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    while (entry.running) {
      if (!force) {
        entry.dirty = true;
        return await entry.running;
      }
      await entry.running.catch(() => {});
      if (this.closed) return { status: "skipped", reason: "closed" };
    }
    const task = this._compile(bot, entry, { force });
    entry.running = task;
    try {
      return await task;
    } finally {
      if (entry.running === task) entry.running = null;
      if (entry.dirty && !this.closed) {
        entry.dirty = false;
        if (this.isStale(botId)) this.schedule(botId);
      }
    }
  }

  async _compile(bot, entry, { force }) {
    const botId = bot.id;
    const existing = this.read(botId);
    const { sourceHashes, filteredSources } = this.collectSources(botId);
    if (Object.keys(sourceHashes).length === 0) {
      removeDigestSafe(this.ws, botId);
      entry.lastError = "";
      return { status: "empty", bytes: 0 };
    }
    if (filteredSources.length === 0) {
      removeDigestSafe(this.ws, botId);
      entry.lastError = "No non-sensitive context is available to compile for voice.";
      return { status: "failed", error: entry.lastError };
    }
    if (!force && existing && existing.formatVersion === VOICE_CONTEXT_FORMAT_VERSION && hashesEqual(existing.sourceHashes, sourceHashes)) {
      entry.lastError = "";
      return { status: "skipped", reason: "unchanged", digest: existing };
    }
    const prompt = buildCompilerPrompt(bot, filteredSources);
    try {
      const preBytes = readDigestBytesSafe(this.ws, botId);
      const preCreated = preBytes === null;
      const preBaseHash = preBytes ? sha256Bytes(preBytes) : null;
      const rawOutput = this.compileFn
        ? await this.compileFn({ bot, prompt, sources: filteredSources, ws: this.ws })
        : await compileWithCheapModel(this.ws, bot, prompt);
      if (!force) {
        const latestSources = this.collectSources(botId);
        const latestBytes = readDigestBytesSafe(this.ws, botId);
        const latestHash = latestBytes ? sha256Bytes(latestBytes) : null;
        if (!hashesEqual(latestSources.sourceHashes, sourceHashes)) {
          entry.dirty = true;
          return { status: "skipped", reason: "superseded" };
        }
        if (preCreated ? latestBytes !== null : latestHash !== preBaseHash) {
          return { status: "skipped", reason: "superseded" };
        }
      }
      const validBody = sanitizeAndValidateDigestBody(rawOutput);
      const generatedAt = this.now().toISOString();
      const formatted = formatVoiceDigest({
        formatVersion: VOICE_CONTEXT_FORMAT_VERSION,
        generatedAt,
        sourceHashes,
        body: validBody,
      });
      writeDigestAtomic(this.ws, botId, formatted.full);
      entry.lastError = "";
      return {
        status: "built",
        digest: {
          formatVersion: VOICE_CONTEXT_FORMAT_VERSION,
          generatedAt,
          sourceHashes,
          body: formatted.body,
          bytes: formatted.bytes,
        },
      };
    } catch (error) {
      // Preserve any existing valid digest untouched on disk; record a clean error message.
      const msg = scrub(error instanceof Error ? error.message : String(error ?? "Voice digest build failed."));
      entry.lastError = msg || "Voice digest build failed.";
      return { status: "failed", error: entry.lastError };
    }
  }

  /** Owner-facing read-only view for Voice settings ("What your bot knows in voice") and CLI. */
  view(botId) {
    assertBotId(botId);
    this.ws.bot(botId);
    const digest = this.read(botId);
    const { sourceHashes, filteredSources } = this.collectSources(botId);
    const entry = this.jobs.get(botId);
    const sourceKeys = Object.keys(sourceHashes);
    const stale =
      sourceKeys.length === 0 || filteredSources.length === 0
        ? Boolean(digest)
        : !digest || digest.formatVersion !== VOICE_CONTEXT_FORMAT_VERSION || !hashesEqual(digest.sourceHashes, sourceHashes);
    return {
      body: digest?.body ?? "",
      generatedAt: digest?.generatedAt ?? null,
      formatVersion: digest?.formatVersion ?? null,
      bytes: digest?.bytes ?? 0,
      maxBytes: MAX_DIGEST_BYTES,
      stale,
      building: Boolean(entry?.running) || this.ws?.upkeep?.activeRuns?.get(botId)?.passId === "voice-digest",
      sourceKeys,
      lastError: entry?.lastError ? entry.lastError : null,
    };
  }

  /** Owner-triggered immediate rebuild (used by the Rebuild button and CLI `--rebuild`). */
  async rebuild(botId) {
    assertBotId(botId);
    this.ws.bot(botId);
    const result = await this.runPass(botId, { force: true });
    return { ...this.view(botId), rebuilt: result.status === "built" };
  }

  /** Cancels pending work and removes any saved digest for a deleted bot. */
  removeBot(botId) {
    const entry = this.jobs.get(botId);
    if (entry?.timer) clearTimeout(entry.timer);
    this.jobs.delete(botId);
    removeDigestSafe(this.ws, botId);
  }

  /** Clears all pending timers cleanly on shutdown. */
  close() {
    this.closed = true;
    for (const entry of this.jobs.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      entry.dirty = false;
    }
    this.jobs.clear();
  }
}

const VOICE_COMPILER_INSTRUCTIONS =
  "You compile concise, privacy-safe voice context briefs from provided workspace notes. Follow every privacy exclusion strictly. Output only the markdown brief body with no frontmatter and no code fences.";

/**
 * Upkeep runner pass registration for `voice-digest` (spec S10 / §7.2).
 * Uses `ctx.askModel` for cheap-model compilation with pricing/cap enforcement and stages `memory/<botId>/derived/voice-context.md`.
 */
export function createVoiceDigestUpkeepPass(ws, voiceContext) {
  return {
    id: "voice-digest",
    scopes: ["bot"],
    cadence: "debounced",
    usesModel: true,
    tools: "none",
    due({ botId }) {
      if (!botId || !voiceContext || voiceContext.closed) return false;
      return voiceContext.isStale(botId);
    },
    async run(ctx) {
      const { botId } = ctx;
      if (!botId || !voiceContext || voiceContext.closed) return null;
      assertBotId(botId);
      const bot = ws?.state?.bots?.find((b) => b.id === botId);
      if (!bot) return null;
      let entry = voiceContext.jobs.get(botId);
      if (!entry) {
        entry = { timer: null, running: null, dirty: false, lastError: "" };
        voiceContext.jobs.set(botId, entry);
      }
      const existing = voiceContext.read(botId);
      const { sourceHashes, filteredSources } = voiceContext.collectSources(botId);
      if (Object.keys(sourceHashes).length === 0) {
        removeDigestSafe(ws, botId);
        entry.lastError = "";
        return null;
      }
      if (filteredSources.length === 0) {
        removeDigestSafe(ws, botId);
        entry.lastError = "No non-sensitive context is available to compile for voice.";
        return null;
      }
      if (
        existing &&
        existing.formatVersion === VOICE_CONTEXT_FORMAT_VERSION &&
        hashesEqual(existing.sourceHashes, sourceHashes)
      ) {
        entry.lastError = "";
        return null;
      }
      if (ctx.signal?.aborted) return null;
      const prompt = buildCompilerPrompt(bot, filteredSources);
      try {
        const preBytes = readDigestBytesSafe(ws, botId);
        const preCreated = preBytes === null;
        const preBaseHash = preBytes ? sha256Bytes(preBytes) : null;
        let rawOutput;
        if (voiceContext.compileFn) {
          rawOutput = await voiceContext.compileFn({ bot, prompt, sources: filteredSources, ws });
        } else {
          const res = await ctx.askModel({
            instructions: VOICE_COMPILER_INSTRUCTIONS,
            prompt,
            timeoutMs: COMPILE_TIMEOUT_MS,
          });
          rawOutput = res?.text ?? res?.content ?? "";
        }
        if (ctx.signal?.aborted) return null;
        // Re-check both observed source hashes and destination bytes so an older automatic compile
        // never overwrites newer sources or a completed explicit owner rebuild.
        const latestSources = voiceContext.collectSources(botId);
        if (!hashesEqual(latestSources.sourceHashes, sourceHashes)) {
          if (voiceContext.isStale(botId)) voiceContext.schedule(botId);
          return null;
        }
        const latestBytes = readDigestBytesSafe(ws, botId);
        const latestHash = latestBytes ? sha256Bytes(latestBytes) : null;
        if (preCreated ? latestBytes !== null : latestHash !== preBaseHash) {
          return null;
        }
        const validBody = sanitizeAndValidateDigestBody(rawOutput);
        const generatedAt = voiceContext.now().toISOString();
        const formatted = formatVoiceDigest({
          formatVersion: VOICE_CONTEXT_FORMAT_VERSION,
          generatedAt,
          sourceHashes,
          body: validBody,
        });
        entry.lastError = "";
        return {
          summary: `Updated voice context digest (${formatted.bytes} B)`,
          targets: [
            {
              path: `memory/${botId}/derived/voice-context.md`,
              op: "replace",
              created: preCreated,
              baseHash: preBaseHash,
              content: formatted.full,
              summary: `Updated voice-context.md (${formatted.bytes} B)`,
            },
          ],
        };
      } catch (error) {
        if (!ctx.signal?.aborted) {
          const msg = scrub(error instanceof Error ? error.message : String(error ?? "Voice digest build failed."));
          entry.lastError = msg || "Voice digest build failed.";
        }
        throw error;
      }
    },
  };
}
