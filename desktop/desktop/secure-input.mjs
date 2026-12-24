// Only descriptions and random handles cross the provider boundary. Values belong to one
// live tool invocation's turn and have no representation in the workspace or its snapshots.
import { randomUUID } from "node:crypto";
import { checkoutHelp } from './browser/checkout-help.mjs';
import { basename } from "node:path";
import { Worker } from "node:worker_threads";
import { defineTool } from "./providers/provider.mjs";
import { scrub } from "./link/credentials.mjs";
import { pinOrigin, parseWebUrl } from "./link/domain-match.mjs";
import { generateTotp } from "./link/totp.mjs";
import { ASK_ONLY_OPERATIONS, normalizeDestination, OPERATION_LABELS } from "./credential-grants.mjs";
import { runAppFill, isAppFillEnabled } from "./secure-app-fill.mjs";
import { BLOCKED_SHELLS, resolveTrustedExecutable } from "./trusted-executable.mjs";
import { turnLive } from "./child-work.mjs";
import { credentialDestinationAllowed } from "./workflow-credential-destinations.mjs";
import { evaluateToolScopeDecision } from "./tool-policy.mjs";

export { BLOCKED_SHELLS, resolveTrustedExecutable };

const ttl = 5 * 60_000;
export const OTP_TTL_MS = 10 * 60_000;
export const OTP_DEFAULT_WINDOW_MS = 10 * 60_000;
const OTP_MAX_WINDOW_MS = 30 * 60_000;
const OTP_MAX_HANDLES = 32;
export const OTP_HANDLE_RE = /^\[credential:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]$/i;

const RESET_OR_MAGIC_LINK_RE =
  /\b(?:reset\s+(?:your\s+)?password|password\s+reset|magic\s+(?:sign[- ]?in\s+)?link|click\s+(?:here|the\s+link|below)\s+to\s+(?:sign\s+in|log\s+in|reset|verify))\b|https?:\/\/\S*(?:reset[-_]?pass|password[-_]?reset|magic[-_]?link|signin[-_]?token|login[-_]?link|auth\/magic)/i;
const OTP_LABELED_AFTER_RE =
  /\b(?:verification|one[- ]?time|security|login|sign[- ]?in|confirmation|2fa|mfa|auth(?:entication)?|otp|checkout|payment)\s*(?:code|pin|passcode|number)?\s*(?:is|:|#|-)?\s*([0-9]{4,8}|[0-9]{3}[- ][0-9]{3})\b/i;
const OTP_LABELED_BEFORE_RE =
  /\b([0-9]{4,8}|[0-9]{3}[- ][0-9]{3})\s+is\s+your\s+(?:[a-z0-9._-]+\s+){0,3}(?:verification|one[- ]?time|security|login|sign[- ]?in|confirmation|2fa|mfa|otp|checkout|payment)?\s*(?:code|pin|passcode)\b/i;
const OTP_GOOGLE_RE = /\bG-([0-9]{6})\b/;

/** Sanitize a sender label so no OTP digits or raw URLs ever leak in metadata. */
const WEBOTP_FINAL_LINE_RE =
  /^@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)\s+#([0-9]{4,8})$/i;
const WEBOTP_SOURCES = new Set(["mac_imessage", "imessage", "sms", "phone_sms"]);
const STRICT_DNS_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const BARE_OTP_EMAIL_RE = /^[a-z0-9.!#$%&'+/=^_`{|}~-]{1,64}@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/i;
const ANGLE_OTP_EMAIL_RE = /<\s*([^<>\s,;]+@[^<>\s,;]+)\s*>/;

/** Sanitize a sender label so no OTP digits or raw URLs ever leak in metadata. */
function safeOtpSender(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\b\d{4,8}\b/g, "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

/** Extract only the email address from a Mail `From` header (never display name text; not authentication by itself). */
function extractSenderEmail(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const angle = ANGLE_OTP_EMAIL_RE.exec(trimmed);
  const candidate = angle ? angle[1].trim() : trimmed;
  const m = BARE_OTP_EMAIL_RE.exec(candidate);
  if (!m) return null;
  return { email: candidate.toLowerCase(), domain: m[1].toLowerCase() };
}

/** Canonicalize a sender for exact configured issuer lookup (lowercase email, E.164 phone, or numeric short code). */
function canonicalOtpSender(raw) {
  if (typeof raw !== "string") return "";
  const email = extractSenderEmail(raw);
  if (email) return email.email;
  const trimmed = raw.trim();
  if (/^\+[\d\s().-]{6,25}$/.test(trimmed)) {
    const compact = "+" + trimmed.slice(1).replace(/[\s().-]/g, "");
    if (/^\+[1-9]\d{6,14}$/.test(compact)) return compact;
  }
  if (/^\d{4,8}$/.test(trimmed)) return trimmed;
  return "";
}

/**
 * Every exact destination origin configured for a sender in `otpIssuers`, normalized and deduplicated.
 * A bare host means only that exact default-port HTTPS host: no suffix heuristics or subdomain widening.
 */
function configuredOtpIssuerOrigins(senderRaw, otpIssuers) {
  if (!otpIssuers) return [];
  const senderKey = canonicalOtpSender(senderRaw);
  if (!senderKey) return [];
  const entries = [];
  if (Array.isArray(otpIssuers)) {
    for (const row of otpIssuers) {
      if (!row || typeof row !== "object") continue;
      const key = canonicalOtpSender(row.sender ?? row.from ?? "");
      if (!key || key !== senderKey) continue;
      const targets = Array.isArray(row.origins)
        ? row.origins
        : Array.isArray(row.domains)
          ? row.domains
          : Array.isArray(row.hosts)
            ? row.hosts
            : row.origin
              ? [row.origin]
              : row.domain
                ? [row.domain]
                : [];
      entries.push(...targets);
    }
  } else if (typeof otpIssuers === "object") {
    for (const [rawKey, rawTargets] of Object.entries(otpIssuers)) {
      if (canonicalOtpSender(rawKey) !== senderKey) continue;
      const targets = Array.isArray(rawTargets) ? rawTargets : typeof rawTargets === "string" ? [rawTargets] : [];
      entries.push(...targets);
    }
  }
  const origins = new Set();
  for (const rawTarget of entries) {
    if (typeof rawTarget !== "string") continue;
    const t = rawTarget.trim();
    if (!t) continue;
    if (/^https?:\/\//i.test(t)) {
      try {
        origins.add(new URL(t).origin);
      } catch {}
    } else {
      const cleanHost = t.toLowerCase().replace(/\.$/, "");
      if (STRICT_DNS_HOST_RE.test(cleanHost)) origins.add(`https://${cleanHost}`);
    }
  }
  return [...origins];
}

/** Extract the exact search host strictly for inbox search queries (never used for issuer authorization). */
function searchQueryTokens(origin) {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host ? [host] : [];
  } catch {
    return [];
  }
}

/** Redact active short or full OTP digit codes (4-8 digits) without blanking unrelated short numbers. */
function scrubActiveOtpCodes(text, codes) {
  if (typeof text !== "string" || !text || !Array.isArray(codes) || !codes.length) return text;
  const clean = [...new Set(codes.filter((c) => typeof c === "string" && /^\d{4,8}$/.test(c)))].sort((a, b) => b.length - a.length);
  if (!clean.length) return text;
  let out = text;
  for (const code of clean) {
    const standalone = new RegExp(`(?<!\\d)${code}(?!\\d)`, "g");
    out = out.replace(standalone, "•••");
    const buf = Buffer.from(code, "utf8");
    try {
      const b64 = buf.toString("base64");
      const b64u = buf.toString("base64url");
      if (b64.length >= 6) out = out.split(b64).join("•••");
      if (b64u.length >= 6) out = out.split(b64u).join("•••");
    } finally {
      buf.fill(0);
    }
  }
  return out;
}

/**
 * Strictly extract a short verification code from a recent message with a trusted issuer-to-destination
 * binding for `origin`:
 *   1. Explicit WebOTP final-line form (`@<exact-host> #<digits>`) on SMS/iMessage, matching `origin`'s exact host (no child/delegated host widening).
 *   2. Configured exact trusted sender-to-origin binding (`otpIssuers`) for cross-host email or verified SMS senders (no suffix heuristics).
 *   3. Connector-verified cryptographic sender authentication (`message.senderAuth.verified === true` with exact `domain === targetHost`), never unauthenticated `From` headers.
 * Always returns the issuer's exact bound `origin` for handle pinning.
 */
export function extractOtpFromMessage(
  message,
  { origin, senderFilter = "", windowMs = OTP_DEFAULT_WINDOW_MS, now = Date.now(), otpIssuers = null } = {},
) {
  if (!message || typeof message !== "object") return null;
  let parsedOrigin = null;
  let targetHost = "";
  let normalizedOrigin = "";
  try {
    parsedOrigin = new URL(origin);
    targetHost = parsedOrigin.hostname.toLowerCase();
    normalizedOrigin = parsedOrigin.origin;
  } catch {
    return null;
  }
  const sourceNorm =
    typeof message.source === "string" && message.source.trim() ? message.source.trim().toLowerCase() : "inbox";
  const bodyOnly = [message.text, message.body].filter((v) => typeof v === "string" && v.trim()).join("\n");
  const textBody = [message.subject, message.text, message.body].filter((v) => typeof v === "string" && v.trim()).join("\n");
  if (!textBody) return null;

  const receivedAt = Number(message.receivedAt ?? message.time ?? message.date);
  if (!Number.isFinite(receivedAt) || receivedAt <= 0) return null;
  if (now - receivedAt > windowMs || receivedAt - now > 2 * 60_000) return null;

  // Refuse password-reset links and magic sign-in links.
  if (RESET_OR_MAGIC_LINK_RE.test(textBody)) return null;

  // Real Mail adapter emits `from` (mactools-mail.mjs); prefer `from` or `sender`.
  const senderRaw =
    typeof message.from === "string" && message.from.trim()
      ? message.from
      : typeof message.sender === "string"
        ? message.sender
        : "";
  if (senderFilter) {
    const filterLow = String(senderFilter).trim().toLowerCase();
    const senderCanon = canonicalOtpSender(senderRaw) || senderRaw.toLowerCase();
    if (!senderCanon.includes(filterLow)) return null;
  }

  // Parse ONLY the supported WebOTP final non-empty line (`@<exact-host> #<digits>`).
  const bodyLines = (bodyOnly || textBody)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const finalLine = bodyLines.length ? bodyLines[bodyLines.length - 1] : "";
  const webOtp = WEBOTP_FINAL_LINE_RE.exec(finalLine);
  let trustedBinding = "";
  let boundOrigin = "";
  let digits = "";
  if (webOtp) {
    const boundHost = webOtp[1].toLowerCase().replace(/\.$/, "");
    const boundCode = webOtp[2];
    const isDefaultHttps = parsedOrigin.protocol === "https:" && !parsedOrigin.port;
    // If a final-line WebOTP tag is present, it must come from an SMS/iMessage channel AND match the exact target host.
    if (!WEBOTP_SOURCES.has(sourceNorm) || !isDefaultHttps || boundHost !== targetHost) {
      return null;
    }
    boundOrigin = `https://${boundHost}`;
    if (boundOrigin !== normalizedOrigin) return null;
    trustedBinding = "webotp";
    digits = boundCode;
  } else {
    // 2. Connector-verified sender authentication naming the exact target host is message-level evidence.
    let authOrigin = "";
    if (
      message.senderAuth &&
      typeof message.senderAuth === "object" &&
      message.senderAuth.verified === true &&
      typeof message.senderAuth.domain === "string"
    ) {
      const authDomain = message.senderAuth.domain.trim().toLowerCase().replace(/\.$/, "");
      const isDefaultHttps = parsedOrigin.protocol === "https:" && !parsedOrigin.port;
      if (isDefaultHttps && STRICT_DNS_HOST_RE.test(authDomain) && authDomain === targetHost) {
        authOrigin = `https://${authDomain}`;
      }
    }
    // 3. A sender-only configured mapping counts only when it names exactly one destination; a sender shared
    //    by several origins carries no evidence of which one this code is for.
    const configured = configuredOtpIssuerOrigins(senderRaw, otpIssuers);
    if (authOrigin) {
      trustedBinding = "sender_auth";
      boundOrigin = authOrigin;
    } else if (configured.length === 1 && configured[0] === normalizedOrigin) {
      trustedBinding = "issuer_map";
      boundOrigin = configured[0];
    } else {
      return null;
    }

    const match = OTP_LABELED_AFTER_RE.exec(textBody) || OTP_LABELED_BEFORE_RE.exec(textBody) || OTP_GOOGLE_RE.exec(textBody);
    if (!match) return null;
    digits = String(match[1] ?? "").replace(/[\s-]/g, "");
  }

  if (!/^\d{4,8}$/.test(digits) || !boundOrigin || boundOrigin !== normalizedOrigin) return null;

  return {
    code: digits,
    origin: boundOrigin,
    binding: trustedBinding,
    source: sourceNorm,
    sender: safeOtpSender(senderRaw) || targetHost,
    receivedAt: Math.floor(receivedAt),
  };
}
const operations = {
  https_form: "POST these fields as a form to",
  bearer_get: "Send this value as an Authorization bearer token in a GET request to",
  https_header: "Send this value in an HTTPS request header to",
  page_fill: "Fill the named inputs on the open browser page at",
  page_fill_submit: "Fill and submit the named inputs on the open browser page at",
  extension_fill: "Fill the named inputs on the open browser page at",
  native_fill: "Fill the secure field in the native desktop app",
  git_read: "Check read access to this Git repository using its HTTPS refs endpoint and a bearer token at",
};

const REQUEST_SECURE_SCHEMA_OPS = [
  "page_fill",
  "native_fill",
  "https_form",
  "bearer_get",
  "https_header",
  "git_read",
];

const USE_CREDENTIAL_SCHEMA_OPS = [
  "page_fill",
  "native_fill",
  "https_form",
  "bearer_get",
  "https_header",
  "env_exec",
];

const CREDENTIAL_OPS = [
  "page_fill",
  "page_fill_submit",
  "extension_fill",
  "native_fill",
  "https_form",
  "bearer_get",
  "https_header",
  "env_exec",
  "app_fill",
];

const ALLOWED_STEP_HINTS = new Set([
  "No password input visible; submit/continue then fill password.",
]);

export const FIELD_KEY_RE = /^[A-Za-z_](?:[A-Za-z0-9_-]|\.(?=[A-Za-z0-9_-])){0,127}$/;

const SUBMIT_REFUSED_MESSAGES = {
  cross_site_action: "The form was filled but not submitted: its action posts to a different site than the approved page. Submit it yourself only if you trust that destination.",
  origin_changed: "The form was filled but not submitted: the tab left the approved page before submit.",
  formless: "The fields were filled but not submitted: they are outside a <form>, so the browser cannot verify where submitting would send them without network-layer submit protection. Submit the page yourself if you trust it.",
};

const SAFE_CHILD_ENV_KEYS = [
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TERM",
  "TMPDIR", "TEMP", "TMP",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "SYSTEMROOT",
];

export const BLOCKED_ENV_VARS = new Set([
  "PATH", "IFS", "SHELL", "HOME", "USER", "LOGNAME", "TMPDIR", "TEMP", "TMP",
  "EDITOR", "VISUAL", "PAGER", "ENV", "BASH_ENV", "ZDOTDIR", "CDPATH", "GLOBIGNORE",
  "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "NODE_PATH",
  "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "PYTHONUSERBASE",
  "RUBYOPT", "RUBYLIB", "PERL5OPT", "PERL5LIB", "PERLLIB",
  "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "CLASSPATH",
  "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "GIT_CONFIG_PARAMETERS",
  "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "LD_DEBUG",
  "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH", "DYLD_FALLBACK_LIBRARY_PATH",
]);

const FORBIDDEN_HTTP_HEADERS = new Set([
  "host", "content-length", "transfer-encoding", "connection", "upgrade",
  "cookie", "origin", "referer", "proxy-authorization",
]);

const text = { type: "string" };
export const SECURE_FIELD_KINDS = [
  "password",
  "code",
  "secret",
  "text",
  "card-number",
  "card-expiry",
  "card-cvv",
  "card-holder",
  "id-number",
  "date",
];
export const SECURE_PRESETS = ["payment-card", "id-card"];
export const CREDENTIAL_FIELD_SOURCES = [
  "value",
  "username",
  "totp",
  // Payment card fields
  "number",
  "cvv",
  "pin",
  "cardholderName",
  "expiryMonth",
  "expiryYear",
  "expiryYearShort",
  "expiry",
  "billingZip",
  "billingAddress",
  "brand",
  "cardType",
  "last4",
  // Identification card fields
  "documentNumber",
  "idType",
  "holderName",
  "issuer",
  "state",
  "country",
  "issueDate",
  "expiryDate",
  "dateOfBirth",
  "address",
];
const MAX_SECURE_FIELDS = 12;

const fieldSchema = {
  type: "object",
  additionalProperties: false,
  required: ["key", "label", "kind"],
  properties: {
    key: text,
    label: text,
    kind: { enum: SECURE_FIELD_KINDS, type: "string" },
    hint: text,
    optional: { type: "boolean" },
    credentialField: { type: "string", enum: CREDENTIAL_FIELD_SOURCES },
    name: text,
    id: text,
    ref: text,
    selector: text,
  },
};

const submitSchema = {
  anyOf: [
    { type: "boolean" },
    {
      type: "object",
      additionalProperties: false,
      properties: {
        ref: text,
        selector: text,
        buttonText: text,
        pressEnter: { type: "boolean" },
      },
    },
  ],
};

const targetSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    browser: text,
    tabId: { type: "integer", minimum: 1 },
    pid: { type: "integer", minimum: 1 },
    window_id: text,
    element_token: text,
    app: text,
    window_title: text,
  },
};

function label(s, limit) {
  if (typeof s !== "string" || !s.trim() || s.length > limit || /[\p{Cc}\p{Cf}]/u.test(s))
    throw new Error("Use a short, single-line label.");
  return s.trim();
}

function cleanSubmit(submit) {
  if (submit === undefined || submit === null || submit === false) return null;
  if (submit === true) return {};
  if (typeof submit !== "object" || Array.isArray(submit)) throw new Error("Invalid submit configuration.");
  const out = {};
  if (submit.ref !== undefined) out.ref = label(submit.ref, 64);
  if (submit.selector !== undefined) out.selector = label(submit.selector, 200);
  if (submit.buttonText !== undefined) out.buttonText = label(submit.buttonText, 100);
  if (submit.pressEnter === true) out.pressEnter = true;
  return out;
}

function cleanLine(s, limit = 140) {
  if (typeof s !== "string") return "";
  return s.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, limit);
}
function urlOrigin(url) {
  if (typeof url !== "string" || !url) return "";
  try { return new URL(url).origin; } catch { return ""; }
}
const TWO_LABEL_TLDS = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk",
  "com.au", "net.au", "org.au", "edu.au",
  "co.jp", "ne.jp", "or.jp",
  "co.nz", "co.in", "com.br", "com.mx", "com.sg", "com.hk", "com.tw",
]);
function registrableDomain(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || /^\d+(?:\.\d+){3}$/.test(host) || host.includes(":")) return "";
  const parts = host.split(".").filter(Boolean);
  if (parts.length < 2) return "";
  const lastTwo = parts.slice(-2).join(".");
  if (parts.length >= 3 && TWO_LABEL_TLDS.has(lastTwo)) return parts.slice(-3).join(".");
  return lastTwo;
}
function isSameSiteDifferentSubdomain(expectedOrigin, candidateOrigin) {
  if (!expectedOrigin || !candidateOrigin || expectedOrigin === candidateOrigin) return false;
  try {
    const a = new URL(expectedOrigin);
    const b = new URL(candidateOrigin);
    if (a.protocol !== b.protocol || a.port !== b.port) return false;
    if (a.hostname === b.hostname) return false;
    const regA = registrableDomain(a.hostname);
    const regB = registrableDomain(b.hostname);
    return Boolean(regA && regA === regB);
  } catch {
    return false;
  }
}
function browserLabel(device) {
  const name = cleanLine(device?.name, 80);
  if (name) return name;
  const parts = [cleanLine(device?.browser, 40), cleanLine(device?.profile, 60)].filter(Boolean);
  return parts.join(" ") || cleanLine(device?.id, 40) || "Connected browser";
}
function pickBrowser(browsers, selector) {
  const query = cleanLine(selector, 120);
  if (!query) return null;
  const byId = browsers.find((d) => d.id === query);
  if (byId) return byId;
  const lower = query.toLowerCase();
  if (lower === "native" || lower === "built-in" || lower === "built-in chromium" || lower === "builtin") {
    const native = browsers.find((d) => d.kind === "native" || d.id === "native");
    if (native) return native;
  }
  const exact = browsers.filter((d) => (d.name || "").toLowerCase() === lower || (d.profile || "").toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  const partial = browsers.filter((d) => (d.name || "").toLowerCase().includes(lower) || (d.profile || "").toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  return null;
}
function parseTarget(target, operation) {
  if (operation === "native_fill") {
    if (!target || typeof target !== "object" || Array.isArray(target)) {
      throw new Error("native_fill requires target: { pid, element_token, window_id?, app?, window_title? }.");
    }
    if (!Number.isInteger(target.pid) || target.pid < 1) {
      throw new Error("target.pid must be a positive integer for native_fill.");
    }
    const elementToken = label(target.element_token, 120);
    const out = { pid: target.pid, element_token: elementToken };
    if (target.window_id !== undefined) out.window_id = label(String(target.window_id), 120);
    if (target.app !== undefined) out.app = label(target.app, 120);
    if (target.window_title !== undefined) out.window_title = label(target.window_title, 160);
    return out;
  }
  if (target === undefined || target === null) return null;
  if (!["page_fill", "page_fill_submit", "extension_fill"].includes(operation)) {
    throw new Error("target is only supported for page_fill and native_fill.");
  }
  if (typeof target !== "object" || Array.isArray(target)) throw new Error("target must be an object with browser and/or tabId.");
  const out = {};
  if (target.browser !== undefined) {
    const b = label(target.browser, 120);
    out.browser = b;
  }
  if (target.tabId !== undefined) {
    if (!Number.isInteger(target.tabId) || target.tabId < 1) throw new Error("target.tabId must be a positive integer.");
    out.tabId = target.tabId;
  }
  return Object.keys(out).length ? out : null;
}

export function validateEnvExec({ command, args = [], envVar, cwd, timeoutMs, resolvedPath, exeSha256 } = {}, { trustedDirs } = {}) {
  const cmd = typeof command === "string" ? command.trim() : "";
  if (!cmd || cmd.length > 512 || /[\s\0\p{Cc}]/u.test(cmd)) {
    throw new Error("Provide a single absolute path to a trusted executable without spaces or shell operators.");
  }
  const resolved = resolveTrustedExecutable(cmd, { trustedDirs });
  if (resolvedPath && resolvedPath !== resolved.resolvedPath) {
    throw new Error("Executable canonical path does not match the approved executable.");
  }
  if (exeSha256 && String(exeSha256).toLowerCase() !== resolved.exeSha256.toLowerCase()) {
    throw new Error("Executable identity changed since approval; re-approval required.");
  }
  const reqBase = basename(cmd).toLowerCase().replace(/\.exe$/i, "");
  const realBase = basename(resolved.resolvedPath).toLowerCase().replace(/\.exe$/i, "");
  if (!Array.isArray(args) || args.length > 64) {
    throw new Error("env_exec args must be an array of up to 64 strings.");
  }
  const cleanArgs = args.map((arg) => {
    if (typeof arg !== "string" || arg.length > 4096 || arg.includes("\0")) {
      throw new Error("Each env_exec argument must be a string without null bytes.");
    }
    return arg;
  });
  if (reqBase === "git" || realBase === "git") {
    for (const arg of cleanArgs) {
      if (
        arg === "-c" ||
        arg === "--config-env" ||
        arg.startsWith("--config-env=") ||
        arg.startsWith("--upload-pack") ||
        arg.startsWith("--receive-pack") ||
        arg.startsWith("--exec-path")
      ) {
        throw new Error(`Refused to pass arbitrary-execution git flag "${arg}" in env_exec.`);
      }
    }
  }
  const envName = typeof envVar === "string" ? envVar.trim() : "";
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(envName)) {
    throw new Error("Provide a valid environment variable name (letters, digits, underscores).");
  }
  const upper = envName.toUpperCase();
  if (BLOCKED_ENV_VARS.has(upper) || upper.startsWith("LD_") || upper.startsWith("DYLD_")) {
    throw new Error(`Environment variable "${envName}" cannot be used for secret injection.`);
  }
  const cleanCwd = typeof cwd === "string" && cwd.trim() ? cwd.trim() : undefined;
  if (cleanCwd && (/[\0\r\n]/.test(cleanCwd) || cleanCwd.length > 1024)) {
    throw new Error("Invalid working directory.");
  }
  const cleanTimeout = timeoutMs === undefined ? 30_000 : Math.min(Math.max(Number(timeoutMs) || 30_000, 1000), 120_000);
  return {
    command: resolved.resolvedPath,
    resolvedPath: resolved.resolvedPath,
    exeSha256: resolved.exeSha256,
    args: cleanArgs,
    envVar: envName,
    cwd: cleanCwd,
    timeoutMs: cleanTimeout,
  };
}

export function validateHttpsHeader({ header = "Authorization", prefix = "", method = "GET", body, extraHeaders } = {}) {
  const hdr = typeof header === "string" ? header.trim() : "";
  if (!/^[A-Za-z0-9-]{1,64}$/.test(hdr) || FORBIDDEN_HTTP_HEADERS.has(hdr.toLowerCase())) {
    throw new Error("Choose a valid HTTP header name for secret injection.");
  }
  const pre = typeof prefix === "string" ? prefix : "";
  if (pre.length > 64 || /[\r\n\0\p{Cc}]/u.test(pre)) {
    throw new Error("Invalid header value prefix.");
  }
  const upperMethod = String(method || "GET").trim().toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(upperMethod)) {
    throw new Error("HTTP method must be GET, POST, PUT, PATCH, or DELETE.");
  }
  let cleanBody;
  let contentType;
  if (body !== undefined && body !== null) {
    if (upperMethod === "GET") throw new Error("GET requests cannot include a request body.");
    if (typeof body === "string") {
      if (body.length > 65_536) throw new Error("Request body is too large.");
      cleanBody = body;
    } else if (typeof body === "object" && !Array.isArray(body)) {
      const json = JSON.stringify(body);
      if (json.length > 65_536) throw new Error("Request body is too large.");
      cleanBody = json;
      contentType = "application/json";
    } else {
      throw new Error("Request body must be a string or JSON object.");
    }
  }
  const cleanExtra = {};
  if (extraHeaders && typeof extraHeaders === "object" && !Array.isArray(extraHeaders)) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(k)) throw new Error("Invalid extra header name.");
      const low = k.toLowerCase();
      if (FORBIDDEN_HTTP_HEADERS.has(low) || low === hdr.toLowerCase()) continue;
      if (typeof v !== "string" || v.length > 1024 || /[\r\n\0\p{Cc}]/u.test(v)) {
        throw new Error("Invalid extra header value.");
      }
      cleanExtra[k] = v;
    }
  }
  if (contentType && !Object.keys(cleanExtra).some((k) => k.toLowerCase() === "content-type")) {
    cleanExtra["Content-Type"] = contentType;
  }
  return { header: hdr, prefix: pre, method: upperMethod, body: cleanBody, extraHeaders: cleanExtra };
}

function describe({ operation, url, title, fields, preset, submit, header, prefix, method, body, extraHeaders }, { allowLocalHttp = false } = {}) {
  if (!Object.hasOwn(operations, operation)) throw new Error("Choose a supported secure operation.");
  if (preset !== undefined && !SECURE_PRESETS.includes(preset)) throw new Error("Choose a supported secure input preset (payment-card or id-card).");
  let address = null;
  const checkAddress = () => {
    const localHttpOk = allowLocalHttp && address.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(address.hostname);
    if ((address.protocol !== "https:" && !localHttpOk) || address.username || address.password || address.search || address.hash || address.href.length > 2048)
      throw new Error("Use an HTTPS address without credentials, a query or a fragment.");
  };
  if (operation === "native_fill") {
    if (url !== undefined && url !== "") {
      try { address = new URL(url); } catch { throw new Error("Provide a valid HTTPS destination or omit url for native_fill."); }
      checkAddress();
    }
  } else {
    try {
      address = new URL(url);
    } catch {
      throw new Error("Provide the full HTTPS destination.");
    }
    checkAddress();
  }
  if (
    !Array.isArray(fields) ||
    !fields.length ||
    fields.length > MAX_SECURE_FIELDS ||
    (["bearer_get", "git_read", "https_header", "native_fill"].includes(operation) && fields.length !== 1)
  )
    throw new Error("Request one token or field for this operation, or one to twelve fields for a form.");
  const keys = new Set();
  const clean = fields.map((f) => {
    if (
      !f ||
      typeof f.key !== "string" ||
      !FIELD_KEY_RE.test(f.key) ||
      f.key === "__proto__" ||
      f.key === "constructor" ||
      f.key === "prototype" ||
      f.key in Object.prototype ||
      keys.has(f.key) ||
      !fieldSchema.properties.kind.enum.includes(f.kind)
    )
      throw new Error("Use distinct field keys and supported field types.");
    if (f.credentialField !== undefined && !CREDENTIAL_FIELD_SOURCES.includes(f.credentialField)) {
      throw new Error("Use a supported credentialField name.");
    }
    keys.add(f.key);
    return {
      key: f.key,
      label: label(f.label, 100),
      kind: f.kind,
      ...(f.hint && { hint: label(f.hint, 200) }),
      ...(f.optional === true && { optional: true }),
      ...(f.credentialField && { credentialField: f.credentialField }),
      ...(typeof f.name === "string" && f.name.trim() && { name: label(f.name, 128) }),
      ...(typeof f.id === "string" && f.id.trim() && { id: label(f.id, 128) }),
      ...(typeof f.ref === "string" && f.ref.trim() && { ref: label(f.ref, 64) }),
      ...(typeof f.selector === "string" && f.selector.trim() && { selector: label(f.selector, 200) }),
    };
  });
  const plan = {
    title: label(title, 150),
    operation,
    ...(preset && { preset }),
    ...(address ? { url: address.href, origin: address.origin } : {}),
    fields: clean,
  };
  if (address?.protocol === "http:") plan.allowLocalHttp = true;
  if (operation === "page_fill_submit") {
    plan.submit = cleanSubmit(submit ?? true);
  } else if (operation === "page_fill" || operation === "extension_fill") {
    const cleaned = cleanSubmit(submit);
    if (cleaned) plan.submit = cleaned;
  } else if (operation === "https_header") {
    plan.http = validateHttpsHeader({ header, prefix, method, body, extraHeaders });
  }
  return plan;
}

export function secureAnswer(view, answer) {
  if (answer?.action === "cancel") return { action: "cancel" };
  const values = answer?.content;
  if (
    answer?.action !== "accept" ||
    !values ||
    typeof values !== "object" ||
    Array.isArray(values) ||
    Object.keys(values).some((key) => !view.fields.some((f) => f.key === key))
  )
    throw new Error("Check the secure fields and try again.");
  const entries = [];
  for (const { key, optional } of view.fields) {
    const v = Object.hasOwn(values, key) ? values[key] : undefined;
    if (optional && (v === undefined || v === "")) continue;
    if (typeof v !== "string" || !v.length || v.length > 32000 || v.includes("\0"))
      throw new Error("Fill in the required secure fields.");
    entries.push([key, v]);
  }
  return { action: "accept", content: Object.fromEntries(entries) };
}

// Run a bundled command with its own private copy of process.env. The parent process and
// OS process list never acquire the token. Only a success bit comes back from the command.
async function gitRead(url, token, signal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./secure-git-read.mjs", import.meta.url), {
    workerData: url,
    env: { BOTKINS_GIT_BEARER: token },
    execArgv: [],
    stdout: true,
    stderr: true,
  });
  const stop = () => {
    void worker.terminate();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const ok = await new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => resolve(false));
    });
    if (ok !== true || signal.aborted) throw new Error("Repository access failed.");
  } finally {
    signal.removeEventListener("abort", stop);
    await worker.terminate();
  }
}

/**
 * Run a verified trusted executable in a worker thread with the secret placed ONLY in the
 * child's environment (never argv, never shell). Re-verifies canonical path + SHA-256 identity
 * right before spawn, and discards child stdout/stderr (`stdio: "ignore"`) so credential-bearing
 * output never enters model context.
 */
export async function envExec(plan, values, signal = AbortSignal.timeout(30_000), { trustedDirs } = {}) {
  signal.throwIfAborted();
  const rawExec = plan.exec ?? plan;
  const effectiveTrustedDirs = trustedDirs ?? plan.trustedExecDirs ?? null;
  const { resolvedPath, exeSha256, args, envVar, cwd, timeoutMs } = validateEnvExec(rawExec, {
    trustedDirs: effectiveTrustedDirs,
  });
  const secretEntries = Object.entries(values ?? {}).filter(([, v]) => typeof v === "string" && v.length > 0);
  if (!secretEntries.length) throw new Error("No secret value provided for env_exec.");
  const secretValues = secretEntries.map(([, v]) => v);
  // Defense-in-depth: never allow a secret value to appear in argv.
  for (const arg of args) {
    for (const secret of secretValues) {
      if (secret.length >= 4 && arg.includes(secret)) {
        throw new Error("Secret values cannot be passed in command arguments.");
      }
    }
  }
  const childEnv = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    if (typeof process.env[key] === "string") childEnv[key] = process.env[key];
  }
  const secretKeys = [];
  if (secretEntries.length === 1 && envVar) {
    childEnv[envVar] = secretEntries[0][1];
    secretKeys.push(envVar);
  } else {
    for (const [k, v] of secretEntries) {
      const targetVar = k === "value" || k === "secret" || k === "token" ? envVar : k;
      validateEnvExec({ command: resolvedPath, args: [], envVar: targetVar }, { trustedDirs: effectiveTrustedDirs });
      childEnv[targetVar] = v;
      secretKeys.push(targetVar);
    }
  }

  const worker = new Worker(new URL("./secure-env-exec.mjs", import.meta.url), {
    workerData: {
      resolvedPath,
      expectedSha256: exeSha256,
      args,
      cwd,
      timeoutMs,
      secretKeys,
      trustedDirs: effectiveTrustedDirs,
    },
    env: childEnv,
    execArgv: [],
    stdout: true,
    stderr: true,
  });
  // Wipe secret references from local copy immediately.
  for (const key of secretKeys) delete childEnv[key];

  const stop = () => {
    try {
      worker.postMessage("abort");
    } catch {}
    setTimeout(() => {
      void worker.terminate();
    }, 150).unref();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const res = await new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) =>
        resolve({ ok: false, exitCode: code || 1, timedOut: false, outputSuppressed: true, error: "Worker exited unexpectedly." }),
      );
    });
    if (signal.aborted) throw new Error("Command cancelled.");
    const summary = {
      ok: Boolean(res?.ok),
      exitCode: Number(res?.exitCode ?? (res?.ok ? 0 : 1)),
      timedOut: Boolean(res?.timedOut),
      outputSuppressed: true,
      exeSha256,
    };
    if (!summary.ok) {
      const errMsg = String(res?.error || `Command exited with code ${summary.exitCode}.`);
      const err = new Error(errMsg);
      err.execResult = summary;
      throw err;
    }
    return summary;
  } finally {
    signal.removeEventListener("abort", stop);
    await worker.terminate();
  }
}

function wipeValues(values) {
  if (!values || typeof values !== "object") return;
  for (const key of Object.keys(values)) {
    const v = values[key];
    if (Buffer.isBuffer(v)) v.fill(0);
    values[key] = "";
    delete values[key];
  }
}

export async function performSecureUse(plan, values, adapters = {}) {
  const signal = adapters.signal ?? AbortSignal.timeout(30_000);
  const secrets = Object.values(values ?? {}).filter((v) => typeof v === "string" && v.length > 0);

  if (plan.operation === "native_fill") {
    if (!adapters.fillNative) throw new Error("Native computer use is not enabled on this computer.");
    return adapters.fillNative(plan, values, signal);
  }

  if (plan.operation === "extension_fill") {
    if (!plan.extension || !adapters.fillExtension) throw new Error("No connected browser extension tab is available for this fill.");
    return adapters.fillExtension(plan, values, signal);
  }

  if (plan.operation === "page_fill" || plan.operation === "page_fill_submit") {
    if (plan.extension && adapters.fillExtension) {
      return adapters.fillExtension(plan, values, signal);
    }
    if (plan.extension) throw new Error("The approved browser extension is no longer available.");
    if (!adapters.fillPage) throw new Error("Open the target page in a connected browser extension tab or the desktop chat's side pane first.");
    const pagePlan = plan.operation === "page_fill_submit" ? { ...plan, submit: plan.submit ?? {} } : plan;
    return adapters.fillPage(pagePlan, values);
  }

  if (plan.operation === "env_exec") {
    return envExec(plan, values, signal, { trustedDirs: adapters.trustedExecDirs ?? plan.trustedExecDirs ?? null });
  }

  if (plan.operation === "app_fill") {
    return runAppFill({
      app: plan.app ?? plan.destination,
      values,
      env: adapters.env ?? process.env,
      settings: adapters.settings ?? {},
      platform: adapters.platform ?? process.platform,
      checkPermission: adapters.checkAppFillPermission,
      adapter: adapters.appFill,
    });
  }

  if (plan.operation === "https_header") {
    const http = validateHttpsHeader(plan.http ?? plan);
    const token = Object.values(values)[0];
    if (typeof token !== "string" || !token || /[\r\n\0]/.test(token)) {
      throw new Error("Invalid header secret value.");
    }
    const headers = { ...http.extraHeaders, [http.header]: http.prefix + token };
    const response = await (adapters.fetch ?? fetch)(plan.url, {
      method: http.method,
      headers,
      ...(http.body !== undefined && { body: http.body }),
      signal,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
    });
    if (plan.routineInput) {
      // A check must see the whole response or none of it. A truncated value can look like a change.
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("The routine's API request failed.");
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength;
        if (size > 1024 * 1024) throw new Error("The routine's API response is too large.");
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString("utf8");
      if (body.includes(token) || scrub(body, secrets) !== body) throw new Error("The API echoed the credential.");
      return { status: response.status, ok: true, body };
    }
    const rawText = await response.text().catch(() => "");
    const safeBody = scrub(rawText.slice(0, 16_000), secrets);
    if (!response.ok) {
      const err = new Error(`The destination declined the request (HTTP ${response.status}).`);
      err.status = response.status;
      err.body = safeBody;
      throw err;
    }
    return { status: response.status, ok: true, body: safeBody };
  }

  const token = Object.values(values)[0];
  if (plan.operation !== "https_form" && !/^[\x21-\x7e]+$/.test(token)) throw new Error("Invalid bearer token.");
  if (plan.operation === "git_read") return gitRead(plan.url, token, signal);
  if (!["https_form", "bearer_get"].includes(plan.operation)) throw new Error("Unknown secure operation.");
  const options =
    plan.operation === "https_form"
      ? { method: "POST", body: new URLSearchParams(values) }
      : { method: "GET", headers: { Authorization: "Bearer " + token } };
  const response = await (adapters.fetch ?? fetch)(plan.url, {
    ...options,
    signal,
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error("The destination declined the request.");
}

// Only allowed keys and known outcome codes cross back to the model, never values.
function extensionOutcome(outcome, keys, submitRequested) {
  const allowed = new Set(keys);
  const filled = Array.isArray(outcome?.filled) ? outcome.filled.filter((k) => typeof k === "string" && allowed.has(k)) : [];
  const missing = Array.isArray(outcome?.missing) ? outcome.missing.filter((k) => typeof k === "string" && allowed.has(k)) : [];
  const out = { applied: true, filled, missing };
  if (outcome?.backgroundRequestBlocked === true) out.backgroundRequestBlocked = true;
  if (typeof outcome?.stepHint === "string" && ALLOWED_STEP_HINTS.has(outcome.stepHint)) {
    out.stepHint = outcome.stepHint;
  }
  if (submitRequested) {
    out.submitted = outcome?.submitted === true;
    const reason = Object.hasOwn(SUBMIT_REFUSED_MESSAGES, outcome?.submitRefused) ? outcome.submitRefused : null;
    if (reason) {
      out.submitRefused = reason;
      out.message = SUBMIT_REFUSED_MESSAGES[reason];
    }
  }
  return out;
}

function secureRefusal(err) {
  switch (err?.secureCode) {
    case "origin_mismatch": return "Refused secure fill: the tab navigated to a different origin after approval. Nothing was filled.";
    case "https_required": return "Refused secure fill: the page is not served over HTTPS. Nothing was filled.";
    case "cross_site_action": return "Refused secure fill: the form submits to a different origin than the approved page. Nothing was filled.";
    case "cross_site_submit": return "Blocked cross-origin credential submission at the browser boundary.";
    case "password_type_mismatch": return "Refused secure fill: a password value can only be filled into a password input. Nothing was filled.";
    case "type_mismatch": return "Refused secure fill: the target input type does not match the requested field kind. Nothing was filled.";
    case "native_target_mismatch": return "Refused secure fill: the native target field is no longer a secure/password field in the approved window. Nothing was filled.";
    default: return null;
  }
}

/** Fixed allow-listed refusal/error text for OTP fills (never reflects arbitrary adapter error strings). */
function safeOtpFillError(err) {
  const refusal = secureRefusal(err);
  if (refusal) return refusal;
  switch (err?.secureCode) {
    case "ambiguous_field":
      return "Refused verification code fill: multiple matching code inputs were found on the page.";
    case "no_matching_field":
      return "Refused verification code fill: no matching verification code input was found on the page.";
    case "disallowed_payment_iframe":
      return "Refused verification code fill: target iframe host is not allowed.";
    case "frame_changed":
      return "Refused verification code fill: target frame changed before filling.";
    case "payment_lock_failed":
      return "Refused verification code fill: browser could not persist the tab lock.";
    default:
      break;
  }
  if (err?.name === "AbortError") return "Verification code fill was canceled.";
  return "Could not fill the verification code.";
}

function extensionFieldKindFor(entryKind, source) {
  if (source === "username" || source === "cardholderName" || source === "holderName" || source === "billingZip" || source === "billingAddress" || source === "brand" || source === "cardType" || source === "idType" || source === "issuer" || source === "state" || source === "country" || source === "address" || source === "last4") {
    return "text";
  }
  if (source === "totp") return "code";
  if (source === "expiry" || source === "expiryMonth" || source === "expiryYear" || source === "expiryYearShort") return "card-expiry";
  if (source === "cvv" || source === "pin") return "card-cvv";
  if (source === "issueDate" || source === "expiryDate" || source === "dateOfBirth") return "date";
  if (entryKind === "payment-card") return source === "number" || source === "value" ? "card-number" : "secret";
  if (entryKind === "id-card") return source === "number" || source === "documentNumber" || source === "value" ? "id-number" : "secret";
  if (entryKind === "login" || entryKind === "password") return "password";
  return "secret";
}

function isSecretFieldSource(entryKind, source) {
  if (source === "value" || source === "totp" || source === "number" || source === "cvv" || source === "pin" || source === "documentNumber") return true;
  if (entryKind === "id-card" && source === "dateOfBirth") return true;
  return false;
}

function sanitizeCredentialHit(entry) {
  if (!entry || typeof entry !== "object") return null;
  const out = {};
  for (const key of [
    "id", "name", "kind", "source", "website", "username", "aliases",
    "hasTotp", "card", "idCard", "fields",
    "copied", "linked", "manager", "vaultId", "itemId", "fieldId",
  ]) {
    if (entry[key] !== undefined) out[key] = entry[key];
  }
  return out;
}

export class SecureInputs {
  #grants = new Map();
  #otpHandles = new Map(); // "[credential:<uuid>]" -> { id, handle, code, origin, source, sender, botId, botName, chatId, receivedAt, createdAt, expiresAt, paymentHandle, tabId, browserDeviceId, timer }
  #activeOtpCodes = new Map(); // active 4-8 digit OTP code -> expiresAt (targeted short-OTP redaction without blanking unrelated short numbers)
  #inFlight = new Map();
  #recentSecrets = new Map(); // secret -> expiresAt (TTL 10 min) for host-side browser tool scrubbing
  #recentRev = 0;

  constructor(
    ws,
    use,
    {
      savedLogins,
      pageUnavailable,
      credentials,
      credentialGrants,
      browserTools,
      appFill,
      allowLocalHttp = false,
      trustedExecDirs = null,
      settings,
      otpSources = null,
      otpIssuers = null,
      otpTtlMs = OTP_TTL_MS,
      now = Date.now,
    } = {},
  ) {
    Object.assign(this, {
      savedLogins,
      pageUnavailable,
      credentials,
      credentialGrants,
      browserTools,
      appFill,
      allowLocalHttp,
      trustedExecDirs,
      settings,
      otpSources,
      otpIssuers,
      otpTtlMs: Number.isFinite(Number(otpTtlMs)) && Number(otpTtlMs) > 0 ? Number(otpTtlMs) : OTP_TTL_MS,
      now: typeof now === "function" ? now : Date.now,
    });
    this.ws = ws;
    this.use = use ?? performSecureUse;
  }

  getCredentials() {
    return typeof this.credentials === "function" ? this.credentials() : this.credentials ?? null;
  }

  getStandingGrants() {
    return typeof this.credentialGrants === "function" ? this.credentialGrants() : this.credentialGrants ?? null;
  }

  #browserBridge() {
    return typeof this.browserTools === "function" ? this.browserTools() : this.browserTools ?? null;
  }
  async #liveBrowsers(bridge, { unattended = false, member = false } = {}) {
    if (!bridge) return [];
    let list = [];
    if (typeof bridge.devices === "function") {
      list = bridge.devices({ unattended, member }) || [];
    } else if (typeof bridge.tools === "function" && bridge.tools().length > 0 && typeof bridge.call === "function") {
      try {
        const res = await bridge.call("browser_list", {}, { unattended, member });
        list = res?.browsers || [];
      } catch {
        return [];
      }
    }
    const eligible = list.filter((d) => {
      if (!d || d.connected === false || d.enabled === false) return false;
      if (d.kind === "native" && (unattended || member)) return false;
      return true;
    });
    // Resolution priority: paired extensions first, then built-in Chromium (`native`).
    const extensions = eligible.filter((d) => d.kind !== "native");
    const native = eligible.filter((d) => d.kind === "native");
    return [...extensions, ...native];
  }
  async #resolveBrowserTarget(
    plan,
    target,
    { botId, chatId, unattended = false, member = false, allowAmbiguousReturn = false, forUseCredential = false } = {},
  ) {
    const bridge = this.#browserBridge();
    const live = await this.#liveBrowsers(bridge, { unattended, member });
    if (!live.length) {
      if (target) {
        throw new Error("No connected browser or built-in Chromium is enabled on this host. Connect an extension or enable the built-in browser and try again.");
      }
      return null;
    }
    let browsers = live;
    if (target?.browser) {
      const picked = pickBrowser(live, target.browser);
      if (!picked) {
        const available = live.map((d) => `${browserLabel(d)} (${d.id})`).join(", ");
        throw new Error(`Could not match browser "${target.browser}". Available browsers: ${available}.`);
      }
      browsers = [picked];
    }

    const tabsByBrowser = [];
    for (const b of browsers) {
      // Avoid cold-launching built-in Chromium just to probe for open tabs when no explicit target asked for it.
      if (b.kind === "native" && b.running === false && !target?.browser && target?.tabId == null) {
        continue;
      }
      try {
        const res = await bridge.call("browser_tabs", { browser: b.id }, { botId, chatId, unattended, member });
        const tabs = Array.isArray(res?.tabs) ? res.tabs : [];
        tabsByBrowser.push({ browser: b, tabs });
      } catch {
        if (target?.browser) {
          throw new Error(`Could not list tabs in browser "${browserLabel(b)}". Check that the browser is ready.`);
        }
      }
    }

    const buildResolved = async (browser, tab) => {
      const kind = browser.kind === "native" ? "native" : "extension";
      let docToken = null;
      if (kind === "native" && typeof bridge.bindTab === "function") {
        const bound = await bridge.bindTab(browser.id, tab.id, plan.origin, {
          allowLocalHttp: this.allowLocalHttp,
          unattended,
          member,
        });
        docToken = bound?.docToken ?? null;
      }
      return {
        deviceId: browser.id,
        kind,
        browserLabel: browserLabel(browser),
        tabId: tab.id,
        tabTitle: cleanLine(tab.title, 140),
        origin: plan.origin,
        ...(docToken && { docToken }),
      };
    };

    if (target?.tabId != null) {
      const hits = [];
      for (const { browser, tabs } of tabsByBrowser) {
        for (const tab of tabs) {
          if (tab.id === target.tabId) hits.push({ browser, tab });
        }
      }
      if (hits.length === 0) {
        throw new Error(`Tab ${target.tabId} is not open or not eligible in the connected browser.`);
      }
      if (hits.length > 1) {
        const choices = hits.map(({ browser }) => `${browserLabel(browser)} (${browser.id})`).join(", ");
        throw new Error(`Tab ${target.tabId} matches more than one browser (${choices}). Specify target.browser as well.`);
      }
      const { browser, tab } = hits[0];
      const tabOrigin = urlOrigin(tab.url);
      if (tabOrigin !== plan.origin) {
        if (forUseCredential && tabOrigin) {
          throw new Error(`Tab ${tab.id} redirected to ${tab.url || tabOrigin}. Re-call use_credential with destination: "${tabOrigin}".`);
        }
        throw new Error(`Tab ${tab.id} is on ${tabOrigin || "another page"}, not ${plan.origin}.`);
      }
      return buildResolved(browser, tab);
    }

    const matches = [];
    for (const { browser, tabs } of tabsByBrowser) {
      for (const tab of tabs) {
        if (urlOrigin(tab.url) === plan.origin) matches.push({ browser, tab });
      }
    }
    if (matches.length === 1) {
      return buildResolved(matches[0].browser, matches[0].tab);
    }
    if (matches.length > 1) {
      const candidates = matches.slice(0, 8).map(({ browser, tab }) => ({
        browser: browser.kind === "native" ? "native" : browserLabel(browser),
        tabId: tab.id,
        title: cleanLine(tab.title, 140),
      }));
      if (allowAmbiguousReturn) {
        return { ambiguous: true, candidates };
      }
      const choices = candidates
        .slice(0, 6)
        .map((c) => `browser: "${c.browser}", tabId: ${c.tabId}${c.title ? ` (${cleanLine(c.title, 60)})` : ""}`)
        .join("; ");
      throw new Error(`Multiple open browser tabs match ${plan.origin}. Pass target: { browser, tabId } to choose one: ${choices}.`);
    }

    // Strict origin pinning with actionable error when a tab redirected to another subdomain (e.g. linkedin.com -> www.linkedin.com).
    const subdomainHits = [];
    for (const { browser, tabs } of tabsByBrowser) {
      for (const tab of tabs) {
        const tabOrigin = urlOrigin(tab.url);
        if (isSameSiteDifferentSubdomain(plan.origin, tabOrigin)) {
          subdomainHits.push({ browser, tab, tabOrigin });
        }
      }
    }
    if (subdomainHits.length === 1) {
      const { tab, tabOrigin } = subdomainHits[0];
      if (forUseCredential) {
        throw new Error(`Tab ${tab.id} redirected to ${tab.url || tabOrigin}. Re-call use_credential with destination: "${tabOrigin}".`);
      }
      throw new Error(`Tab ${tab.id} redirected to ${tab.url || tabOrigin}, not ${plan.origin}.`);
    }

    if (target?.browser) {
      throw new Error(`No open tab on ${plan.origin} in ${browserLabel(browsers[0])}.`);
    }
    return null;
  }

  // Unified browser fill path across paired extensions and built-in Chromium (`native`).
  // Values go only to the tab and origin pinned at approval time.
  #extensionFiller({ unattended = false, member = false } = {}) {
    const bridge = this.#browserBridge();
    if (typeof bridge?.secureFill !== "function") return undefined;
    return (p, vals, signal) => {
      const isNative = p.extension?.kind === "native" || p.extension?.deviceId === "native";
      if (p.hostedPlan) {
        if (p.hostedKeys) vals = Object.fromEntries(Object.entries(p.hostedKeys).map(([kind, key]) => [kind, vals[key]]));
        const expiry = /^(\d{2})\/(\d{2}|\d{4})$/.exec(vals.expiry);
        if (!isNative || member || unattended || p.submit || !expiry || !vals.cvv || !vals.number) throw new Error('Invalid hosted card fill.');
        return bridge.paymentCardFill('native', { ...p.hostedPlan, submit: false, card: {
          number: vals.number, cvc: vals.cvv, expMonth: Number(expiry[1]),
          expYear: Number(expiry[2]) + (expiry[2].length === 2 ? 2000 : 0),
        } }, { signal, member, unattended }).then(result => {
          if (!result?.filled || result.submitted !== false || result.submitRefused || !result.secretTabProtected) throw new Error('Hosted card fill was not confirmed.');
          return { filled: ['number', 'expiry', 'cvv'].map(key => p.hostedKeys?.[key] ?? key), missing: [] };
        });
      }
      const fields = p.fields
        .filter((f) => Object.hasOwn(vals, f.key))
        .map((f) =>
          isNative
            ? {
                key: f.key,
                ...(f.name && { name: f.name }),
                ...(f.id && { id: f.id }),
                ...(f.selector && { selector: f.selector }),
                ...(f.ref && { ref: f.ref }),
                kind: f.kind,
                ...(f.source && { source: f.source }),
                ...(f.autoMap === true && { autoMap: true }),
                value: vals[f.key],
              }
            : {
                key: f.name || f.id || f.key,
                kind: f.kind,
                ...(f.source && { source: f.source }),
                ...(f.autoMap === true && { autoMap: true }),
                value: vals[f.key],
              },
        );
      return bridge.secureFill(
        p.extension.deviceId,
        {
          tabId: p.extension.tabId,
          origin: p.extension.origin,
          ...(Array.isArray(p.destinations) && { destinations: p.destinations }),
          ...(isNative && p.extension.docToken && { docToken: p.extension.docToken }),
          ...(p.autoMap === true && { autoMap: true }),
          fields,
          submit: isNative ? (p.submit ?? false) : Boolean(p.submit),
          ...(p.allowLocalHttp === true && { allowLocalHttp: true }),
        },
        { signal, unattended: Boolean(unattended), member: Boolean(member) },
      );
    };
  }

  #nativeFiller(bot) {
    if (typeof this.ws.computerUse?.secureSetValue !== "function") return undefined;
    return (p, vals, signal) => {
      const value = Object.values(vals)[0];
      return this.ws.computerUse.secureSetValue(
        { ...p.native, value },
        { botId: bot.id, botName: bot.name, signal },
      );
    };
  }

  cancel(chatId) {
    for (const grant of this.#grants.values()) if (!chatId || grant.chatId === chatId) this.#forget(grant);
    for (const entry of [...this.#otpHandles.values()]) if (!chatId || entry.chatId === chatId) this.#forgetOtp(entry, { notify: false });
    for (const [controller, id] of this.#inFlight) if (!chatId || chatId === id) controller.abort();
    if (!chatId && this.#recentSecrets.size) {
      this.#recentSecrets.clear();
      this.#recentRev++;
    }
  }

  #forgetOtp(entry, { notify = true } = {}) {
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.code = "";
    this.#otpHandles.delete(entry.handle);
    if (notify) this.ws?.notify?.();
  }

  /** Prune expired OTP handles and return safe metadata ONLY (never digits). */
  listOtpHandles() {
    const now = this.now();
    const list = [];
    for (const entry of [...this.#otpHandles.values()]) {
      if (entry.expiresAt <= now || !entry.code) {
        this.#forgetOtp(entry, { notify: false });
        continue;
      }
      list.push({
        id: entry.id,
        handle: entry.handle,
        origin: entry.origin,
        source: entry.source,
        sender: entry.sender,
        botId: entry.botId,
        botName: entry.botName,
        chatId: entry.chatId,
        receivedAt: entry.receivedAt,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
        ...(entry.paymentHandle && { paymentHandle: entry.paymentHandle }),
      });
    }
    return list.sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Immediately wipe and discard an in-memory protected OTP handle by ID or `[credential:<uuid>]`. */
  revokeOtpHandle(idOrHandle) {
    const raw = typeof idOrHandle === "string" ? idOrHandle.trim() : "";
    if (!raw) return false;
    let entry = this.#otpHandles.get(raw) ?? null;
    if (!entry) {
      for (const candidate of this.#otpHandles.values()) {
        if (candidate.id === raw) {
          entry = candidate;
          break;
        }
      }
    }
    if (!entry) return false;
    this.#forgetOtp(entry, { notify: true });
    return true;
  }

  #otpMacToolAllowed(bot, chat, run, task, toolName, connector) {
    return evaluateToolScopeDecision(this.ws, bot, chat, run, task, toolName, {
      tool: { name: toolName, family: "mac", readOnly: true, sourceMeta: { connector, readOnly: true } },
    }).allowed;
  }

  #otpConnectorAllowed(bot, chat, run, task, source, { bodyRead = false } = {}) {
    const clean = String(source ?? "").trim().toLowerCase();
    if (!clean) return false;
    if (clean === "mac_imessage" || clean === "imessage") {
      return this.#otpMacToolAllowed(bot, chat, run, task, "imessage_search", "mac_imessage");
    }
    if (clean === "mac_mail" || clean === "mail") {
      if (!this.#otpMacToolAllowed(bot, chat, run, task, "mail_search", "mac_mail")) return false;
      if (bodyRead && !this.#otpMacToolAllowed(bot, chat, run, task, "mail_read", "mac_mail")) return false;
      return true;
    }
    if (clean.startsWith("composio:")) {
      const toolkit = clean.slice("composio:".length);
      const fakeProxy = `composio__${toolkit.toUpperCase()}_LIST_MESSAGES`;
      return evaluateToolScopeDecision(this.ws, bot, chat, run, task, fakeProxy, {
        tool: { name: fakeProxy, family: "composio", annotations: { readOnlyHint: true } },
      }).allowed;
    }
    if (clean === "composio") {
      return evaluateToolScopeDecision(this.ws, bot, chat, run, task, "composio__COMPOSIO_SEARCH_TOOLS", {
        tool: { name: "composio__COMPOSIO_SEARCH_TOOLS", family: "composio", annotations: { readOnlyHint: true } },
      }).allowed;
    }
    if (clean.startsWith("phone_")) {
      return evaluateToolScopeDecision(this.ws, bot, chat, run, task, `${clean}_read`, {
        tool: { name: `${clean}_read`, family: "phone", readOnly: true, sourceMeta: { connector: clean, readOnly: true } },
      }).allowed;
    }
    return true;
  }

  async #readOtpCandidates({ bot, chat, run, task, origin, source = "auto", senderFilter = "", windowMs = OTP_DEFAULT_WINDOW_MS }) {
    const wanted = String(source ?? "auto").trim().toLowerCase() || "auto";
    if (typeof this.otpSources === "function") {
      const custom = await this.otpSources({ origin, source: wanted, sender: senderFilter, windowMs, bot, chat, run, task });
      const out = [];
      for (const msg of Array.isArray(custom) ? custom : []) {
        const src = String(msg?.source ?? "").trim().toLowerCase();
        if (wanted !== "auto" && src !== wanted && !src.startsWith(wanted + ":")) continue;
        if (!this.#otpConnectorAllowed(bot, chat, run, task, src)) continue;
        // Enforce mail_read before allowing any email body text to be examined for codes.
        if ((src === "mac_mail" || src === "mail") && !this.#otpMacToolAllowed(bot, chat, run, task, "mail_read", "mac_mail")) {
          out.push({ ...msg, text: "", body: "" });
          continue;
        }
        out.push(msg);
      }
      return out;
    }
    const candidates = [];
    const tokens = searchQueryTokens(origin);
    const primaryQuery = senderFilter || tokens[tokens.length - 1] || "code";
    const sinceIso = new Date(this.now() - windowMs).toISOString();

    if ((wanted === "auto" || wanted === "mac_imessage") && this.ws.mac?.available?.() && this.ws.mac.levels().imessage !== "off") {
      if (this.#otpConnectorAllowed(bot, chat, run, task, "mac_imessage")) {
        try {
          const res = await this.ws.mac.search({ query: primaryQuery, limit: 10 });
          for (const row of res?.results ?? []) {
            const receivedAt = Date.parse(row.date ?? row.created_at ?? row.time ?? "");
            candidates.push({
              source: "mac_imessage",
              sender: row.sender ?? row.handle ?? row.chat_identifier ?? "",
              text: row.text ?? row.body ?? "",
              receivedAt: Number.isFinite(receivedAt) ? receivedAt : 0,
            });
          }
        } catch {
          // Best-effort per connector.
        }
      }
    }

    if ((wanted === "auto" || wanted === "mac_mail") && this.ws.mac?.available?.() && this.ws.mac.levels().mail !== "off") {
      // Mail on, search allowed and body reads allowed, as they are right now (rechecked before each read).
      const canReadBodyNow = () =>
        this.ws.mac?.available?.() === true &&
        this.ws.mac.levels().mail !== "off" &&
        this.#otpMacToolAllowed(bot, chat, run, task, "mail_search", "mac_mail") &&
        this.#otpMacToolAllowed(bot, chat, run, task, "mail_read", "mac_mail");
      if (this.#otpMacToolAllowed(bot, chat, run, task, "mail_search", "mac_mail") && canReadBodyNow()) {
        try {
          const res = await this.ws.mac.mailSearch({ subject: "code", since: sinceIso, limit: 10 });
          for (const row of (res?.messages ?? []).slice(0, 5)) {
            if (row?.id == null || !row?.mailbox) continue;
            // Never call mailRead (body access) unless mail_read is allowed at this moment.
            if (!canReadBodyNow()) break;
            const full = await this.ws.mac.mailRead({ id: row.id, mailbox: row.mailbox, ...(row.account && { account: row.account }), max_chars: 2000 }).catch(() => null);
            if (!full) continue;
            const receivedAt = Date.parse(full.date ?? row.date ?? "");
            // mactools-mail.mjs emits `from` (not `sender`).
            const fromAddr = full.from ?? row.from ?? full.sender ?? row.sender ?? "";
            candidates.push({
              source: "mac_mail",
              from: fromAddr,
              sender: fromAddr,
              subject: full.subject ?? row.subject ?? "",
              text: full.body ?? "",
              receivedAt: Number.isFinite(receivedAt) ? receivedAt : 0,
            });
          }
        } catch {
          // Best-effort per connector.
        }
      }
    }
    return candidates;
  }

  async #useOtpHandle({ bot, chat, run, task, checkPrivate, handle, url, fields, submit, target, browser, tabId, paymentHandle }) {
    checkPrivate();
    const cleanHandle = typeof handle === "string" ? handle.trim() : "";
    if (!OTP_HANDLE_RE.test(cleanHandle)) {
      throw new Error("Give a valid verification code handle (`[credential:<uuid>]`) from find_verification_code.");
    }
    const entry = this.#otpHandles.get(cleanHandle);
    if (!entry || entry.chatId !== chat.id || entry.botId !== bot.id) {
      throw new Error("Unknown or already-used verification code handle.");
    }
    if (entry.expiresAt <= this.now() || !entry.code) {
      this.#forgetOtp(entry, { notify: true });
      throw new Error("Verification code handle has expired.");
    }

    // Strict origin pinning: requested URL (if any) must match the handle's exact pinned origin.
    if (url !== undefined && url !== null && String(url).trim()) {
      const parsed = parseWebUrl(url, { allowLocalHttp: this.allowLocalHttp });
      if (!parsed) throw new Error("Give a valid HTTPS site address.");
      if (parsed.origin !== entry.origin) {
        throw new Error(`Verification code handle is pinned to ${entry.origin} and cannot be used on ${parsed.origin}.`);
      }
    }

    // Pin original checkout paymentHandle, browser, and tab: never allow replacing them at fill time.
    const requestedPayHandle = typeof paymentHandle === "string" ? paymentHandle.trim() : "";
    if (entry.paymentHandle && requestedPayHandle && requestedPayHandle !== entry.paymentHandle) {
      throw new Error("Verification code handle is pinned to its original payment handle and cannot be switched.");
    }
    const payHandle = entry.paymentHandle || requestedPayHandle || "";

    const rawTarget =
      target !== undefined
        ? target
        : browser !== undefined || tabId !== undefined
          ? { ...(browser !== undefined && { browser }), ...(tabId !== undefined && { tabId }) }
          : undefined;
    let explicitTarget = parseTarget(rawTarget, "page_fill");

    let pinnedBrowser = entry.browserDeviceId || null;
    let pinnedTab = entry.tabId ?? null;
    const verifyCheckout = () => {
      if (!payHandle) return null;
      if (!this.ws.agentPayments?.verifyCheckoutHandle) {
        throw new Error("Payment handle verification is unavailable on this host.");
      }
      return this.ws.agentPayments.verifyCheckoutHandle(payHandle, {
        chatId: chat.id,
        botId: bot.id,
        origin: entry.origin,
        browserDeviceId: pinnedBrowser,
        tabId: pinnedTab,
      });
    };
    const verified = verifyCheckout();
    if (verified) {
      if (!pinnedBrowser && verified.browserDeviceId) pinnedBrowser = verified.browserDeviceId;
      if (pinnedTab == null && verified.tabId != null) pinnedTab = verified.tabId;
      if (!pinnedBrowser || pinnedTab == null) {
        throw new Error("Checkout payment handle is not bound to a concrete browser tab.");
      }
    }

    // Keep final checkout submission on the amount-checked payment flow: checkout OTP handles only fill.
    const submitSpec = submit === undefined ? null : cleanSubmit(submit);
    if (payHandle && submitSpec) {
      throw new Error("Checkout verification code handles can only fill the code; final checkout submission must use the amount-checked payment flow.");
    }

    if (pinnedBrowser && explicitTarget?.browser && explicitTarget.browser !== pinnedBrowser) {
      throw new Error("Target browser does not match the active checkout payment handle's pinned browser.");
    }
    if (pinnedTab != null && explicitTarget?.tabId != null && explicitTarget.tabId !== pinnedTab) {
      throw new Error("Target tab does not match the active checkout payment handle's pinned tab.");
    }
    if (pinnedBrowser || pinnedTab != null) {
      explicitTarget = {
        ...(explicitTarget ?? {}),
        ...(pinnedBrowser ? { browser: pinnedBrowser } : {}),
        ...(pinnedTab != null ? { tabId: pinnedTab } : {}),
      };
    }

    const hasFields = Array.isArray(fields) && fields.length > 0;
    const planFields = hasFields
      ? fields.map((f, idx) => ({
          key: f?.key || (idx === 0 ? "code" : `code_${idx}`),
          ...(f?.name && { name: f.name }),
          ...(f?.id && { id: f.id }),
          ...(f?.selector && { selector: f.selector }),
          ...(f?.ref && { ref: f.ref }),
          kind: "code",
          source: "totp",
        }))
      : [{ key: "code", kind: "code", source: "totp" }];
    const operation = submitSpec ? "page_fill_submit" : "page_fill";
    const plan = {
      operation,
      origin: entry.origin,
      url: entry.origin,
      destinations: [entry.origin],
      fields: planFields,
      autoMap: !hasFields,
      ...(submitSpec && { submit: submitSpec }),
      ...(this.allowLocalHttp && { allowLocalHttp: true }),
    };

    const resolvePinnedTarget = async () => {
      const targetMatch = await this.#resolveBrowserTarget(plan, explicitTarget, {
        botId: bot.id,
        chatId: chat.id,
        unattended: false,
        member: false,
        forUseCredential: false,
      });
      if (explicitTarget && !targetMatch) {
        throw new Error(`Could not find the requested browser tab on ${entry.origin}.`);
      }
      if (!targetMatch && this.pageUnavailable) {
        throw new Error(this.pageUnavailable);
      }
      if (targetMatch) {
        if (pinnedBrowser && targetMatch.deviceId !== pinnedBrowser) {
          throw new Error("Resolved browser does not match the pinned checkout browser.");
        }
        if (pinnedTab != null && targetMatch.tabId !== pinnedTab) {
          throw new Error("Resolved browser tab does not match the pinned checkout tab.");
        }
        if (targetMatch.origin && targetMatch.origin !== entry.origin) {
          throw new Error(`Browser tab origin ${targetMatch.origin} does not match pinned origin ${entry.origin}.`);
        }
      }
      return targetMatch;
    };

    const resolvedTarget = await resolvePinnedTarget();

    const host = new URL(entry.origin).host;
    // One-tap owner approval only — never standing grants for OTP handles. Distinguish fill vs fill+submit.
    const answer = await this.ws.interactions.request(chat, task, {
      kind: "permission",
      otpGrant: true,
      ...(submitSpec && { otpSubmit: true }),
      botId: bot.id,
      botName: bot.name || bot.id,
      title: submitSpec ? `Fill and submit verification code on ${host}?` : `Fill verification code on ${host}?`,
      label: host,
      otpOrigin: entry.origin,
      otpSource: entry.source,
      otpSender: entry.sender,
      expiresAt: entry.expiresAt,
      remember: null,
    });
    checkPrivate();
    if (answer.action !== "approve") {
      throw new Error("The person did not allow filling the verification code.");
    }

    // Re-resolve browser target after approval wait, then re-verify live OTP handle, private chat,
    // active checkout status, and pinned target AFTER the final await immediately before dispatch.
    const preCurrent = this.#otpHandles.get(cleanHandle);
    if (!preCurrent || preCurrent !== entry || preCurrent.expiresAt <= this.now() || !preCurrent.code) {
      throw new Error("Verification code handle is no longer valid.");
    }
    const finalTarget = resolvedTarget ? await resolvePinnedTarget() : null;
    checkPrivate();
    const current = this.#otpHandles.get(cleanHandle);
    if (!current || current !== entry || current.expiresAt <= this.now() || !current.code) {
      throw new Error("Verification code handle is no longer valid.");
    }
    const liveCheckout = verifyCheckout();
    if (resolvedTarget && (!finalTarget || finalTarget.deviceId !== resolvedTarget.deviceId || finalTarget.tabId !== resolvedTarget.tabId)) {
      throw new Error("Browser tab changed while waiting for approval; verification code was not filled.");
    }
    if (liveCheckout) {
      if (
        !finalTarget ||
        finalTarget.deviceId !== liveCheckout.browserDeviceId ||
        finalTarget.tabId !== liveCheckout.tabId ||
        (finalTarget.origin && finalTarget.origin !== liveCheckout.origin)
      ) {
        throw new Error("Checkout browser tab no longer matches the active payment handle; verification code was not filled.");
      }
    }

    const code = current.code;
    this.rememberOtpCode(code, this.otpTtlMs);
    this.#forgetOtp(current, { notify: true });

    const values = Object.fromEntries(planFields.map((f) => [f.key, code]));
    const execPlan = finalTarget ? { ...plan, extension: finalTarget } : plan;
    const controller = new AbortController();
    this.#inFlight.set(controller, chat.id);
    try {
      const result = await this.use(execPlan, values, {
        signal: controller.signal,
        fillExtension: this.#extensionFiller({ unattended: false, member: false }),
        settings: typeof this.settings === "function" ? this.settings() : this.ws.state?.settings ?? {},
      });
      // Strictly allow-list output fields so adapter strings or echoed short OTP codes never cross to the model.
      const allowedKeys = new Set(planFields.map((f) => f.key));
      const safeResult = {};
      if (typeof result?.filled === "number" && Number.isFinite(result.filled) && result.filled >= 0) {
        safeResult.filled = Math.floor(result.filled);
      } else if (Array.isArray(result?.filled)) {
        safeResult.filled = result.filled.filter((k) => typeof k === "string" && allowedKeys.has(k));
      }
      if (Array.isArray(result?.missing)) {
        safeResult.missing = result.missing.filter((k) => typeof k === "string" && allowedKeys.has(k));
      }
      if (typeof result?.stepHint === "string" && ALLOWED_STEP_HINTS.has(result.stepHint)) {
        safeResult.stepHint = result.stepHint;
      }
      if (submitSpec) {
        safeResult.submitted = result?.submitted === true;
        const reason = Object.hasOwn(SUBMIT_REFUSED_MESSAGES, result?.submitRefused) ? result.submitRefused : null;
        if (reason) {
          safeResult.submitRefused = reason;
          safeResult.message = SUBMIT_REFUSED_MESSAGES[reason];
        }
      }
      const payload = {
        applied: true,
        operation,
        origin: entry.origin,
        source: entry.source,
        ...(payHandle && { paymentHandle: payHandle }),
        ...safeResult,
      };
      return this.scrubRecent(scrubActiveOtpCodes(scrub(JSON.stringify(payload), [code]), [code]));
    } catch (error) {
      const safeMsg = this.scrubRecent(scrubActiveOtpCodes(scrub(safeOtpFillError(error), [code]), [code]));
      throw new Error(safeMsg);
    } finally {
      wipeValues(values);
      this.#inFlight.delete(controller);
    }
  }

  /** Track a specific active 4-8 digit OTP code for targeted output/activity redaction. */
  rememberOtpCode(code, ttlMs = this.otpTtlMs) {
    if (typeof code !== "string" || !/^\d{4,8}$/.test(code)) return;
    const now = this.now();
    let changed = !this.#activeOtpCodes.has(code);
    for (const [k, exp] of this.#activeOtpCodes) {
      if (exp <= now) {
        this.#activeOtpCodes.delete(k);
        changed = true;
      }
    }
    this.#activeOtpCodes.set(code, now + ttlMs);
    while (this.#activeOtpCodes.size > 32) {
      const oldest = this.#activeOtpCodes.keys().next().value;
      if (oldest === undefined) break;
      this.#activeOtpCodes.delete(oldest);
      changed = true;
    }
    if (changed) this.#recentRev++;
    if (code.length >= 6) this.rememberSecrets([code], ttlMs);
  }

  rememberSecrets(list, ttlMs = 10 * 60_000) {
    const now = Date.now();
    let changed = false;
    for (const [k, exp] of this.#recentSecrets) {
      if (exp <= now) {
        this.#recentSecrets.delete(k);
        changed = true;
      }
    }
    for (const value of list ?? []) {
      if (typeof value !== "string" || value.length < 4) continue;
      if (!this.#recentSecrets.has(value)) changed = true;
      this.#recentSecrets.set(value, now + ttlMs);
    }
    while (this.#recentSecrets.size > 64) {
      const oldest = this.#recentSecrets.keys().next().value;
      if (oldest === undefined) break;
      this.#recentSecrets.delete(oldest);
      changed = true;
    }
    if (changed) this.#recentRev++;
  }

  hasRecentSecrets() {
    return this.#recentSecrets.size > 0 || this.#activeOtpCodes.size > 0;
  }

  /** Monotonic revision of active recent/OTP secrets for snapshot row caching. */
  recentScrubKey() {
    if (this.#recentSecrets.size) {
      const now = Date.now();
      let changed = false;
      for (const [secret, exp] of this.#recentSecrets) {
        if (exp <= now) {
          this.#recentSecrets.delete(secret);
          changed = true;
        }
      }
      if (changed) this.#recentRev++;
    }
    if (this.#activeOtpCodes.size) {
      const now = this.now();
      let changed = false;
      for (const [code, exp] of this.#activeOtpCodes) {
        if (exp <= now) {
          this.#activeOtpCodes.delete(code);
          changed = true;
        }
      }
      if (changed) this.#recentRev++;
    }
    return this.#recentRev;
  }

  scrubRecent(text) {
    if (typeof text !== "string" || !text) return text;
    let out = text;
    if (this.#recentSecrets.size) {
      const now = Date.now();
      const active = [];
      let changed = false;
      for (const [secret, exp] of this.#recentSecrets) {
        if (exp <= now) {
          this.#recentSecrets.delete(secret);
          changed = true;
        } else active.push(secret);
      }
      if (changed) this.#recentRev++;
      if (active.length) out = scrub(out, active);
    }
    if (this.#activeOtpCodes.size) {
      const now = this.now();
      const activeOtps = [];
      let changed = false;
      for (const [code, exp] of this.#activeOtpCodes) {
        if (exp <= now) {
          this.#activeOtpCodes.delete(code);
          changed = true;
        } else activeOtps.push(code);
      }
      if (changed) this.#recentRev++;
      if (activeOtps.length) out = scrubActiveOtpCodes(out, activeOtps);
    }
    return out;
  }

  #forget(grant) {
    clearTimeout(grant.timer);
    wipeValues(grant.values);
    for (const handle of Object.values(grant.handles)) this.#grants.delete(handle);
  }

  tools(bot, chat, run, task, { catalog = false } = {}) {
    const workflowCreds = Array.isArray(run?.workflowCredentials) && run.workflowCredentials.length > 0 ? run.workflowCredentials : null;
    const isWorkflowCredTurn = Boolean(
      !catalog &&
        task &&
        run &&
        run.workflowRunId &&
        workflowCreds &&
        !chat?.helper &&
        !run.panelId &&
        run.scheduleId == null &&
        !run.taskId,
    );
    if (!catalog && (!task || !run || chat.helper || run.panelId || run.scheduleId != null || run.taskId || (run.workflowRunId && !isWorkflowCredTurn))) {
      return [];
    }
    const active = () => {
      if (task.stopped || task.ended || this.ws.closing || !turnLive(this.ws, chat, task)) throw new Error("This turn has ended.");
    };
    const privateChat = () => {
      if (typeof this.ws?.accessForTurn === "function" ? this.ws.accessForTurn(chat, task)?.member : Boolean(task?.author?.memberId)) {
        return false;
      }
      if (!this.ws.peopleOf) return true;
      // The split workspace relies on the link host for invites. An expired team snapshot
      // cannot establish that an owner chat is private.
      try {
        return this.ws.peopleOf(chat.id)?.invited?.length === 0;
      } catch {
        return false;
      }
    };
    if (isWorkflowCredTurn && !privateChat()) return [];
    const allowedWorkflowIds = isWorkflowCredTurn
      ? new Set(workflowCreds.map((c) => String(c?.id ?? "").trim()).filter(Boolean))
      : null;
    const wfAuditMeta = isWorkflowCredTurn
      ? {
          workflowRunId: String(run.workflowRunId || ""),
          workflowName: String(run.workflowName || ""),
          workflowNodeId: String(run.workflowNodeId || ""),
          workflowNodeLabel: String(run.workflowNodeLabel || ""),
        }
      : {};
    const checkPrivate = () => {
      active();
      if (!privateChat()) throw new Error("Use a private owner chat for this operation.");
    };
    const reviewHosted = async target => {
      checkPrivate();
      if (isWorkflowCredTurn || run?.workflowRunId || run?.scheduleId != null || run?.taskId || run?.unattended || task?.unattended ||
          run?.proactive || chat?.subagent || chat?.hostDispatch || !target.docToken || target.deviceId !== 'native') {
        throw new Error('Open checkout in a private owner chat.');
      }
      const bridge = this.#browserBridge();
      const { origin } = target;
      const review = await bridge.paymentInspect('native', {
        tabId: target.tabId, origin, docToken: target.docToken, credentialType: 'card', phase: 'review', savedCardReview: true,
      }, { signal: AbortSignal.timeout(15_000) });
      checkPrivate();
      if (!review?.supported || !review.processor || !review.savedCardReview || !review.checkout ||
          review.checkout.origin !== origin || review.checkout.amount !== review.pageTotal) throw new Error(checkoutHelp(review?.refusalCode));
      target.tabId = review.tabId ?? target.tabId;
      target.docToken = review.docToken ?? target.docToken;
      return { tabId: target.tabId, origin, docToken: target.docToken, processor: review.processor, savedCardReview: review.savedCardReview,
        expectedOrder: review.checkout, currency: review.checkout.currency, expectedAmount: review.pageTotal };
    };

    const request = defineTool("request_secure_input", {
      family: "secureInputs",
      description:
        "Ask the person to pick a saved credential (login, API key, payment card, or ID card) from the Botkins vault or enter private values for this HTTPS destination or native desktop field; returns one-time handles for use_secure_input. For credentials already in the Botkins vault or a ready password manager, prefer find_saved_credentials + use_credential. Set optional `preset: \"payment-card\"` or `\"id-card\"` and field `credentialField` (e.g. `number`, `cvv`, `expiry`, `cardholderName`, `billingZip`, `holderName`, `expiryDate`, `dateOfBirth`) so the person can auto-fill every field on the card with one tap from a saved payment method or ID card. For page_fill, targets an open tab in a connected Botkins browser extension, the built-in Chromium browser (`target: { browser: \"native\", tabId? }`), or the desktop chat's side_pane_web viewer (omit target when one matching tab is open). Pass optional `submit` to submit after filling. For native_fill, pass target: { pid, element_token, window_id?, app?, window_title? } from computer_observe (url optional). Never request secrets, card numbers, CVVs, or ID numbers in chat.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["title", "operation", "fields"],
        properties: {
          title: text,
          operation: { type: "string", enum: REQUEST_SECURE_SCHEMA_OPS },
          preset: { type: "string", enum: SECURE_PRESETS },
          url: text,
          fields: { type: "array", minItems: 1, maxItems: MAX_SECURE_FIELDS, items: fieldSchema },
          target: targetSchema,
          submit: submitSchema,
          header: text,
          prefix: text,
          method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
          body: {},
        },
      },
      handler: async (args) => {
        active();
        const plan = describe(args, { allowLocalHttp: this.allowLocalHttp });
        const target = parseTarget(args.target, plan.operation);
        const isPageOp = plan.operation === "page_fill" || plan.operation === "page_fill_submit" || plan.operation === "extension_fill";
        if (plan.operation === "native_fill") {
          checkPrivate();
          if (typeof this.ws.computerUse?.resolveCachedSecureTarget !== "function") {
            throw new Error("Native secure fill is unavailable on this computer.");
          }
          plan.native = this.ws.computerUse.resolveCachedSecureTarget(target);
        }
        if (isPageOp) {
          if (target) {
            checkPrivate();
            plan.extension = await this.#resolveBrowserTarget(plan, target, { botId: bot.id, chatId: chat.id, unattended: false, member: false });
            checkPrivate();
          } else if (plan.operation === "extension_fill") {
            checkPrivate();
            const extTarget = await this.#resolveBrowserTarget(plan, null, { botId: bot.id, chatId: chat.id, unattended: false, member: false });
            checkPrivate();
            if (!extTarget) throw new Error(`No connected browser tab is open on ${plan.origin}.`);
            plan.extension = extTarget;
          } else {
            const extTarget = privateChat()
              ? await this.#resolveBrowserTarget(plan, null, { botId: bot.id, chatId: chat.id, unattended: false, member: false })
              : null;
            if (extTarget) {
              checkPrivate();
              plan.extension = extTarget;
            } else if (this.pageUnavailable) {
              throw new Error(this.pageUnavailable);
            }
          }
        }
        if (plan.operation === 'page_fill' && plan.extension?.kind === 'native' && plan.preset === 'payment-card' && !plan.submit &&
            plan.fields.length === 3 && plan.fields.every(f => !f.selector && !f.ref && !f.name && !f.id)) {
          const keys = Object.fromEntries(plan.fields.map(f => [f.credentialField ?? f.key, f.key]));
          if (keys.number && keys.expiry && keys.cvv) {
            plan.hostedKeys = keys;
            plan.hostedPlan = await reviewHosted(plan.extension);
            plan.title = `Fill card on ${plan.origin} via ${plan.hostedPlan.processor}?`;
          }
        }
        const detail = plan.native
          ? [
              `${operations.native_fill}${cleanLine(plan.native.app, 120) ? ` (${cleanLine(plan.native.app, 120)})` : ""}`,
              ...(cleanLine(plan.native.window_title, 160) ? [`Window: ${cleanLine(plan.native.window_title, 160)}`] : []),
              `PID: ${plan.native.pid} · Element: ${plan.native.element_token}`,
              ...plan.fields.map(f => `${f.label} → ${f.key}`),
            ].join("\n")
          : plan.extension
          ? [
              `${plan.submit ? operations.page_fill_submit : operations.page_fill} ${plan.origin}`,
              `Browser: ${plan.extension.browserLabel}`,
              ...(plan.hostedPlan ? [`Card processor: ${plan.hostedPlan.processor} (fill only)`] : []),
              ...(plan.extension.tabTitle ? [`Tab: ${plan.extension.tabTitle}`] : []),
              `URL: ${plan.url}`,
              ...plan.fields.map(f => `${f.label} → ${f.key}`),
            ].join("\n")
          : (plan.submit ? operations.page_fill_submit : operations[plan.operation]) + " " + plan.url + "\n" + plan.fields.map((f) => f.label + " → " + f.key).join("\n");
        const answer = await this.ws.interactions.request(
          chat,
          task,
          {
            kind: "secure",
            title: plan.title,
            ...(plan.preset && { preset: plan.preset }),
            fields: plan.fields,
            botId: bot.id,
            detail,
          },
          ttl,
        );
        if (answer.action !== "accept")
          return JSON.stringify({ cancelled: true, message: "Request closed. Use an updated Botkins window or phone to answer a new secure request." });
        active();
        const handles = Object.fromEntries(Object.keys(answer.content).map((key) => [key, randomUUID()]));
        if (!Object.keys(handles).length) {
          return JSON.stringify({ handles });
        }
        const grant = { task, botId: bot.id, chatId: chat.id, plan, handles, values: answer.content, expires: Date.now() + ttl };
        grant.timer = setTimeout(() => this.#forget(grant), ttl).unref();
        for (const handle of Object.values(handles)) this.#grants.set(handle, grant);
        return JSON.stringify({ handles });
      },
    });

    const use = defineTool("use_secure_input", {
      family: "secureInputs",
      description:
        "Pass the handles object from request_secure_input unchanged to apply the operation the person approved. Optional submit: true (for page_fill on a browser extension tab) submits the form after filling; a form whose action posts to a different site than the approved page is filled but not submitted, and the result says why. Consumes the handles once and returns completion only (never values).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["handles"],
        properties: {
          handles: {
            anyOf: [
              { type: "object", additionalProperties: text, minProperties: 1, maxProperties: MAX_SECURE_FIELDS },
              { type: "array", items: text, minItems: 1, maxItems: MAX_SECURE_FIELDS },
            ],
          },
          submit: { type: "boolean" },
        },
      },
      handler: async ({ handles, submit }) => {
        active();
        if (submit !== undefined && typeof submit !== "boolean") throw new Error("submit must be a boolean.");
        const list = Array.isArray(handles);
        const ids = handles && typeof handles === "object" ? Object.values(handles) : [];
        const grant = this.#grants.get(ids[0]);
        if (
          !grant ||
          grant.task !== task ||
          grant.botId !== bot.id ||
          grant.expires <= Date.now() ||
          ids.length !== Object.keys(grant.handles).length ||
          !Object.entries(grant.handles).every(([key, id]) => (list ? ids.includes(id) : Object.hasOwn(handles, key) && handles[key] === id))
        )
          throw new Error("These handles are incomplete, expired or unavailable for this turn.");
        if (grant.plan.document && !privateChat()) throw new Error("Open the screen browser in a private owner chat.");
        if (grant.plan.extension && !privateChat()) throw new Error("Use a private owner chat to fill a connected browser tab.");
        if (grant.plan.native && !privateChat()) throw new Error("Use a private owner chat to fill a native desktop field.");
        const values = { ...grant.values };
        const secrets = Object.values(values).filter((v) => typeof v === "string" && v.length > 0);
        if (grant.plan.operation === "page_fill" || grant.plan.operation === "page_fill_submit") {
          this.rememberSecrets(secrets);
        }
        this.#forget(grant); // Reserve before awaiting. An ambiguous network failure must never replay a submission.
        const controller = new AbortController();
        this.#inFlight.set(controller, chat.id);
        const execPlan = {
          ...grant.plan,
          chatId: chat.id,
          botId: bot.id,
          ...(submit === true && !grant.plan.submit && { submit: true }),
        };
        const submitRequested = Boolean(execPlan.submit);
        const fillExtension = grant.plan.extension
          ? this.#extensionFiller({
              unattended: Boolean(isWorkflowCredTurn || run?.workflowRunId || run?.scheduleId != null || run?.taskId),
              member: !privateChat(),
            })
          : undefined;
        const fillNative = grant.plan.native ? this.#nativeFiller(bot) : undefined;
        try {
          const result = await this.use(execPlan, values, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
            ...(fillExtension && { fillExtension }),
            ...(fillNative && { fillNative }),
            appFill: this.appFill,
            settings: typeof this.settings === "function" ? this.settings() : this.settings,
          });
          if (grant.plan.native) {
            return JSON.stringify({ applied: true, ...(result?.effect !== undefined && { effect: result.effect }) });
          }
          if (grant.plan.extension) {
            const allowedKeys = grant.plan.fields.flatMap((f) => [f.key, f.name, f.id, f.ref, f.selector].filter(Boolean));
            return JSON.stringify(extensionOutcome(result, allowedKeys, submitRequested));
          }
          if (result && typeof result === "object") {
            const safe = JSON.parse(scrub(JSON.stringify(result), secrets));
            return JSON.stringify({ applied: true, ...safe });
          }
          return JSON.stringify({ applied: true });
        } catch (err) {
          const refusal = secureRefusal(err);
          if (refusal) throw new Error(refusal);
          throw new Error("Botkins could not apply the secure input. Check the destination and request fresh input to retry.");
        } finally {
          wipeValues(values);
          this.#inFlight.delete(controller);
        }
      },
    });

    const tools = isWorkflowCredTurn ? [] : [request, use];
    const hasCredentialStore = Boolean(this.getCredentials());
    if (catalog || ((this.savedLogins || hasCredentialStore) && privateChat())) {
      if (catalog || this.savedLogins || hasCredentialStore) {
        tools.push(
          defineTool("find_saved_credentials", {
            family: "secureInputs",
            description:
              "Find saved credential metadata (IDs, names, kinds, sites, card/ID summaries, available field names, and source vault) matching a site (registrable domain/aliases), query, or kind (`login`, `api-key`, `note`, `totp`, `payment-card`, `id-card`) across the Botkins vault and ready password managers (1Password, Bitwarden, Proton Pass). Never returns secret values; pass a returned id to use_credential.",
            parameters: {
              type: "object",
              additionalProperties: false,
              properties: {
                url: text,
                query: text,
                kind: { type: "string", enum: ["api-key", "login", "note", "totp", "payment-card", "id-card"] },
                includeManagers: { type: "boolean" },
              },
            },
            handler: async ({ url, query, kind, includeManagers = true } = {}) => {
              checkPrivate();
              if (isWorkflowCredTurn) {
                const store = this.getCredentials();
                const cleanQuery = String(query ?? "").trim().toLowerCase();
                const cleanKind = String(kind ?? "").trim().toLowerCase();
                const resolvedList = [];
                for (const attached of workflowCreds) {
                  const cid = String(attached?.id ?? "").trim();
                  if (!cid) continue;
                  let entry = null;
                  if (store) {
                    try {
                      entry =
                        typeof store.resolveEntry === "function"
                          ? await store.resolveEntry(cid)
                          : store.list().find((item) => item.id === cid) ?? null;
                    } catch {
                      entry = null;
                    }
                  }
                  const hit = entry ?? {
                    id: cid,
                    name: String(attached?.name || cid),
                    kind: String(attached?.kind || "login"),
                    source: String(attached?.source || "vault"),
                  };
                  if (cleanKind && hit.kind !== cleanKind) continue;
                  if (cleanQuery) {
                    const hay = [hit.id, hit.name, hit.kind, hit.source, hit.username, hit.website, hit.reference]
                      .filter(Boolean)
                      .join(" ")
                      .toLowerCase();
                    if (!hay.includes(cleanQuery)) continue;
                  }
                  const cleanHit = sanitizeCredentialHit(hit);
                  if (cleanHit) resolvedList.push(cleanHit);
                }
                checkPrivate();
                return JSON.stringify(resolvedList);
              }
              let normalizedOrigin = null;
              if (url !== undefined) {
                const parsed = parseWebUrl(url, { allowLocalHttp: this.allowLocalHttp });
                if (!parsed) throw new Error("Give the HTTPS site address.");
                normalizedOrigin = parsed.origin;
              } else if ((!query || !String(query).trim()) && (!kind || !String(kind).trim())) {
                throw new Error("Provide a site url, search query, or credential kind.");
              }

              let entries;
              if (this.savedLogins) {
                entries = await this.savedLogins(chat.id, normalizedOrigin ?? "", {
                  url: url ?? undefined,
                  query: query ?? undefined,
                  kind: kind ?? undefined,
                  includeManagers: includeManagers !== false,
                });
              } else {
                const store = this.getCredentials();
                entries = await store.findForSite({
                  url: url ?? undefined,
                  query: query ?? undefined,
                  kind: kind ?? undefined,
                  includeManagers: includeManagers !== false,
                });
              }
              checkPrivate();
              return JSON.stringify((Array.isArray(entries) ? entries : []).map(sanitizeCredentialHit).filter(Boolean));
            },
          }),
        );
      }

      if (catalog || hasCredentialStore) {
        tools.push(
          defineTool("use_credential", {
            family: "secureInputs",
            description:
              'For hosted payment-card fields in built-in Chromium use page_fill without fields or submit. This always requires one-time approval of the merchant and processor. ' +
              "Use a saved credential (login, API key, payment card, or ID card) by ID from find_saved_credentials (from the Botkins vault or directly from a ready password manager like Proton Pass, 1Password, or Bitwarden without manual linking) for: (1) origin-pinned browser fill (`page_fill` across connected browser extensions, built-in Chromium `target: { browser: \"native\", tabId? }`, or the desktop chat's `side_pane_web` viewer; omit `fields` for fail-closed auto-mapping on standard login or TOTP pages; pass optional `submit: true` or `{ ref, selector, buttonText, pressEnter }` to submit with origin enforcement; standing grants for fill and fill+submit are tracked separately), (2) native desktop password field fill (`native_fill` with `target: { pid, element_token, window_id? }` from `computer_observe`, strictly ask-only with no standing grants), (3) HTTPS requests (`https_form`, `bearer_get`, `https_header`), or (4) verified trusted-executable CLI `env_exec` (absolute path, output suppressed). Never exposes values. Runs immediately under an owner standing grant (except `native_fill`, which always asks); otherwise raises an owner approval card first.",
            parameters: {
              type: "object",
              additionalProperties: false,
              required: ["credentialId", "operation"],
              properties: {
                credentialId: text,
                operation: { type: "string", enum: USE_CREDENTIAL_SCHEMA_OPS },
                destination: text,
                fields: {
                  description: 'For payment cards in built-in Chromium omit fields and submit. Use explicit mappings only for top-page inputs, never hosted card frames.',
                  type: "array",
                  minItems: 1,
                  maxItems: MAX_SECURE_FIELDS,
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      key: text,
                      name: text,
                      id: text,
                      selector: text,
                      ref: text,
                      source: { type: "string", enum: CREDENTIAL_FIELD_SOURCES },
                    },
                  },
                },
                submit: submitSchema,
                target: targetSchema,
                browser: text,
                tabId: { type: "number" },
                header: text,
                prefix: text,
                method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
                body: {},
                extraHeaders: { type: "object", additionalProperties: text },
                args: { type: "array", items: text, maxItems: 64 },
                envVar: text,
                cwd: text,
                timeoutMs: { type: "number" },
                totp: { type: "boolean" },
              },
            },
            handler: async (rawArgs) => {
              checkPrivate();
              if (typeof rawArgs?.credentialId === "string" && OTP_HANDLE_RE.test(rawArgs.credentialId.trim())) {
                if (!["page_fill", "page_fill_submit", "extension_fill"].includes(rawArgs.operation)) {
                  throw new Error("Protected verification code handles can only be used with browser page_fill.");
                }
                return this.#useOtpHandle({
                  bot,
                  chat,
                  run,
                  task,
                  checkPrivate,
                  handle: rawArgs.credentialId,
                  url: rawArgs.destination,
                  fields: rawArgs.fields,
                  submit: rawArgs.submit,
                  target: rawArgs.target,
                  browser: rawArgs.browser,
                  tabId: rawArgs.tabId,
                });
              }
              // A private transcript does not make a teammate's request an owner turn.
              const oneShot = chat.hostDispatch || chat.temporary;
              const isOwnerPrivateChat = !oneShot && privateChat();
              const store = this.getCredentials();
              if (!store) throw new Error("Saved credentials are not ready yet.");
              const grants = this.getStandingGrants();

              const credentialId = String(rawArgs.credentialId ?? "").trim();
              const operation = String(rawArgs.operation ?? "").trim();
              const destination = String(rawArgs.destination ?? "").trim();
              if (!credentialId) throw new Error("Provide a credentialId from find_saved_credentials.");
              if (!CREDENTIAL_OPS.includes(operation)) throw new Error("Choose a supported credential operation.");
              if (operation !== "native_fill" && !destination) throw new Error("Provide the pinned destination.");

              const botName = bot.name || bot.id;

              // 0. In workflow turns, strictly allow ONLY credential IDs attached to this workflow step.
              if (isWorkflowCredTurn && !allowedWorkflowIds.has(credentialId)) {
                grants?.recordRateFailure(bot.id);
                grants?.recordAudit({
                  botId: bot.id,
                  botName,
                  credentialId,
                  destination,
                  operation,
                  outcome: "denied",
                  grantLevel: "workflow",
                  reason: "Credential is not attached to this workflow step.",
                  ...wfAuditMeta,
                });
                throw new Error("Blocked: that credential is not attached to this workflow step.");
              }

              // 0b. An attachment with `destinations` (every one a bot proposed) goes only to a listed HTTPS host or path,
              // by a direct HTTPS request or a page fill. For a page fill the list also rides to the browser, which
              // checks the live page, every field's document and every form target against it before it writes
              // a value (extension/src/dom-driver.mjs, browser/secure-fill-dom.mjs); a browser that can't is refused.
              // This runs before any credential metadata or value is read.
              const attachedForStep = isWorkflowCredTurn ? workflowCreds.find((c) => String(c?.id ?? "").trim() === credentialId) : null;
              const scopedDestinations = Array.isArray(attachedForStep?.destinations) ? attachedForStep.destinations : null;
              if (isWorkflowCredTurn) {
                const attached = attachedForStep;
                const pinned = scopedDestinations;
                if (pinned) {
                  const scopedOp = ["https_form", "bearer_get", "https_header", "page_fill", "page_fill_submit", "extension_fill"].includes(operation);
                  const reason = !scopedOp
                    ? `This step may use the credential only for HTTPS requests and browser page fills, not ${operation}.`
                    : !credentialDestinationAllowed(destination, pinned)
                      ? `Destination is not one of this step's allowed destinations (${pinned.join(", ") || "none"}).`
                      : "";
                  if (reason) {
                    grants?.recordRateFailure(bot.id);
                    grants?.recordAudit({
                      botId: bot.id,
                      botName,
                      credentialId,
                      credentialName: String(attached?.name || credentialId),
                      source: String(attached?.source || "vault"),
                      destination,
                      operation,
                      outcome: "denied",
                      grantLevel: "workflow",
                      reason,
                      ...wfAuditMeta,
                    });
                    throw new Error("Blocked: " + reason);
                  }
                }
              }

              // 1. Refuse immediately when the vault is locked (clear message + audit).
              if (store.locked) {
                grants?.recordRateFailure(bot.id);
                grants?.recordAudit({
                  botId: bot.id,
                  botName,
                  credentialId,
                  destination,
                  operation,
                  outcome: "locked",
                  ...(isWorkflowCredTurn && { grantLevel: "workflow" }),
                  reason: "Vault is locked.",
                  ...wfAuditMeta,
                });
                throw new Error(
                  "The Botkins credential vault is locked. Unlock it in Settings › Credential Vault before using saved credentials.",
                );
              }

              // 2. Per-bot rate limiting.
              if (grants) {
                const limit = grants.checkRateLimit(bot.id);
                if (!limit.allowed) {
                  grants.recordAudit({
                    botId: bot.id,
                    botName,
                    credentialId,
                    destination,
                    operation,
                    outcome: "rate_limited",
                    ...(isWorkflowCredTurn && { grantLevel: "workflow" }),
                    reason: `Rate limit exceeded; retry in ${Math.ceil(limit.retryAfterMs / 1000)}s.`,
                    ...wfAuditMeta,
                  });
                  throw new Error(
                    `Credential use rate limit reached for this bot. Try again in ${Math.ceil(limit.retryAfterMs / 1000)} seconds.`,
                  );
                }
              }

              // 3. Look up metadata (never reading secret value yet).
              let entry;
              try {
                entry =
                  typeof store.resolveEntry === "function"
                    ? await store.resolveEntry(credentialId)
                    : store.list().find((item) => item.id === credentialId);
              } catch (resolveErr) {
                const attachedMeta = isWorkflowCredTurn
                  ? workflowCreds.find((c) => String(c?.id ?? "").trim() === credentialId)
                  : null;
                const msg = resolveErr?.message || "Could not read saved credential metadata.";
                const isLocked = /locked|unlock|sign in|isn't ready/i.test(msg);
                grants?.recordRateFailure(bot.id);
                grants?.recordAudit({
                  botId: bot.id,
                  botName,
                  credentialId,
                  credentialName: attachedMeta?.name || credentialId,
                  source: attachedMeta?.source || "vault",
                  destination,
                  operation,
                  outcome: isLocked ? "locked" : "error",
                  ...(isWorkflowCredTurn && { grantLevel: "workflow" }),
                  reason: msg.slice(0, 200),
                  ...wfAuditMeta,
                });
                throw new Error(msg);
              }
              if (!entry) {
                throw new Error("Saved credential not found. Call find_saved_credentials first to find an available credentialId.");
              }

              // 4. Validate and pin destination + operation-specific parameters before prompting.
              const webOps = ["page_fill", "page_fill_submit", "extension_fill", "https_form", "bearer_get", "https_header"];
              const isPageOp = operation === "page_fill" || operation === "page_fill_submit" || operation === "extension_fill";
              const isNativeOp = operation === "native_fill";
              let pinnedDest = "";
              let pinnedDestLabel = "";
              let targetUrl = "";
              let execSpec = null;
              let httpSpec = null;
              let submitSpec = null;
              let extensionTarget = null;
              let nativeTarget = null;

              if (webOps.includes(operation)) {
                const parsed = parseWebUrl(destination, { allowLocalHttp: this.allowLocalHttp });
                if (!parsed) throw new Error("Provide a full HTTPS destination URL without credentials.");
                pinnedDest = pinOrigin(parsed.href, { allowLocalHttp: this.allowLocalHttp });
                pinnedDestLabel = pinnedDest;
                targetUrl = parsed.href;
                if (isPageOp) {
                  submitSpec =
                    operation === "page_fill_submit"
                      ? cleanSubmit(rawArgs.submit ?? true)
                      : cleanSubmit(rawArgs.submit);

                  const explicitTargetRaw =
                    rawArgs.target !== undefined
                      ? rawArgs.target
                      : rawArgs.browser !== undefined || rawArgs.tabId !== undefined
                        ? {
                            ...(rawArgs.browser !== undefined && { browser: rawArgs.browser }),
                            ...(rawArgs.tabId !== undefined && { tabId: rawArgs.tabId }),
                          }
                        : undefined;
                  const target = parseTarget(explicitTargetRaw, "page_fill");

                  if (target) {
                    const resolved = await this.#resolveBrowserTarget({ origin: pinnedDest }, target, {
                      botId: bot.id,
                      chatId: chat.id,
                      unattended: isWorkflowCredTurn,
                      member: !isOwnerPrivateChat,
                      forUseCredential: true,
                    });
                    checkPrivate();
                    if (!resolved) throw new Error(`No open browser tab matches ${pinnedDest}.`);
                    extensionTarget = resolved;
                  } else if (operation === "extension_fill") {
                    const resolved = await this.#resolveBrowserTarget({ origin: pinnedDest }, null, {
                      botId: bot.id,
                      chatId: chat.id,
                      unattended: isWorkflowCredTurn,
                      member: !isOwnerPrivateChat,
                      allowAmbiguousReturn: true,
                      forUseCredential: true,
                    });
                    checkPrivate();
                    if (resolved?.ambiguous) {
                      return JSON.stringify({
                        applied: false,
                        ambiguous: true,
                        candidates: resolved.candidates,
                        message: `Multiple open browser tabs match ${pinnedDest}. Re-call use_credential with target: { browser, tabId }.`,
                      });
                    }
                    if (!resolved) throw new Error(`No connected browser extension tab is open on ${pinnedDest}.`);
                    extensionTarget = resolved;
                  } else {
                    // Unified page_fill resolution: paired extensions -> built-in Chromium (`native`) -> Electron side_pane_web fallback.
                    const browserResolved = await this.#resolveBrowserTarget({ origin: pinnedDest }, null, {
                      botId: bot.id,
                      chatId: chat.id,
                      unattended: isWorkflowCredTurn,
                      member: !isOwnerPrivateChat,
                      allowAmbiguousReturn: true,
                      forUseCredential: true,
                    });
                    checkPrivate();
                    if (browserResolved?.ambiguous) {
                      return JSON.stringify({
                        applied: false,
                        ambiguous: true,
                        candidates: browserResolved.candidates,
                        message: `Multiple open browser tabs match ${pinnedDest}. Re-call use_credential with target: { browser, tabId }.`,
                      });
                    }
                    if (browserResolved) {
                      extensionTarget = browserResolved;
                    } else if (this.pageUnavailable) {
                      throw new Error(this.pageUnavailable);
                    }
                  }
                  // A scoped credential is filled only through a paired extension, which checks the step's list in
                  // the page itself; never the side pane fallback or another path that only checks the origin.
                  if (scopedDestinations && (!extensionTarget || extensionTarget.kind !== "extension")) {
                    throw new Error("Open the page in a browser with the Botkins extension connected. This step's credential is filled only there.");
                  }
                } else if (operation === "https_header") {
                  httpSpec = validateHttpsHeader({
                    header: rawArgs.header,
                    prefix: rawArgs.prefix,
                    method: rawArgs.method,
                    body: rawArgs.body,
                    extraHeaders: rawArgs.extraHeaders,
                  });
                }
              } else if (isNativeOp) {
                if (!isOwnerPrivateChat || isWorkflowCredTurn) {
                  throw new Error("native_fill is only allowed in an interactive private owner chat.");
                }
                const parsedNative = parseTarget(rawArgs.target, "native_fill");
                if (typeof this.ws.computerUse?.resolveCachedSecureTarget !== "function") {
                  throw new Error("Native secure fill is unavailable on this computer.");
                }
                if (typeof this.ws.computerUse?.enabled === "function" && !this.ws.computerUse.enabled()) {
                  throw new Error("Computer use is off on this computer. Turn it on in Settings › Bot access.");
                }
                nativeTarget = this.ws.computerUse.resolveCachedSecureTarget(parsedNative);
                const destNorm = normalizeDestination("native_fill", { app: nativeTarget.app, pid: nativeTarget.pid });
                pinnedDest = destNorm.key;
                pinnedDestLabel = nativeTarget.app
                  ? nativeTarget.window_title
                    ? `${nativeTarget.app} (${nativeTarget.window_title})`
                    : nativeTarget.app
                  : `PID ${nativeTarget.pid}`;
              } else if (operation === "env_exec") {
                execSpec = validateEnvExec(
                  {
                    command: destination,
                    args: rawArgs.args ?? [],
                    envVar: rawArgs.envVar,
                    cwd: rawArgs.cwd,
                    timeoutMs: rawArgs.timeoutMs,
                  },
                  { trustedDirs: this.trustedExecDirs },
                );
                const destNorm = normalizeDestination("env_exec", execSpec);
                pinnedDest = destNorm.key;
                pinnedDestLabel = destNorm.label;
              } else if (operation === "app_fill") {
                const settingsObj = typeof this.settings === "function" ? this.settings() : this.settings;
                if (!isAppFillEnabled({ settings: settingsObj })) {
                  throw new Error(
                    "Native app credential fill (app_fill) is experimental and disabled by default. Set BOTKINS_ENABLE_APP_FILL=1 (or enable it in Settings) to opt in.",
                  );
                }
                const destNorm = normalizeDestination("app_fill", destination);
                pinnedDest = destNorm.key;
                pinnedDestLabel = destNorm.label;
              }

              // Effective standing-grant operation: keep `page_fill` and `page_fill_submit` grants strictly separate.
              const grantOp = isPageOp ? (submitSpec ? "page_fill_submit" : "page_fill") : operation;
              const hostedCard = operation === 'page_fill' && entry.kind === 'payment-card' &&
                extensionTarget?.kind === 'native' && !rawArgs.fields?.length && !submitSpec;
              const isAskOnlyOp = hostedCard || ASK_ONLY_OPERATIONS.has(grantOp);

              // Normalize field mappings & determine which credential parts are needed.
              const rawFields = Array.isArray(rawArgs.fields) && rawArgs.fields.length ? rawArgs.fields : null;
              const defaultSource = rawArgs.totp || entry.kind === "totp" ? "totp" : "value";
              const isAutoMap =
                isPageOp &&
                !rawFields &&
                entry.kind !== "payment-card" &&
                entry.kind !== "id-card";

              let fieldPlan;
              if (isNativeOp) {
                if (rawFields && rawFields.length > 1) {
                  throw new Error("native_fill fills a single secure element_token at a time.");
                }
                const src = rawFields?.[0]?.source || defaultSource;
                fieldPlan = [{ key: "value", source: src }];
              } else if (hostedCard) {
                fieldPlan = ['number', 'expiry', 'cvv'].map(source => ({ key: source, source }));
              } else if (isAutoMap) {
                if (rawArgs.totp || entry.kind === "totp") {
                  fieldPlan = [{ key: "totp", source: "totp", autoMap: true }];
                } else if (entry.username || entry.hasUsername) {
                  fieldPlan = [
                    { key: "username", source: "username", autoMap: true },
                    { key: "password", source: "value", autoMap: true },
                  ];
                } else {
                  fieldPlan = [{ key: "password", source: "value", autoMap: true }];
                }
              } else if (rawFields) {
                fieldPlan = rawFields.map((f, idx) => {
                  const src = f.source || (rawArgs.totp ? "totp" : "value");
                  const hasExplicitTarget = Boolean(f.key || f.name || f.id || f.selector || f.ref);
                  const autoMapTotp = isPageOp && src === "totp" && !hasExplicitTarget;
                  const key = autoMapTotp
                    ? "totp"
                    : f.key || f.name || f.id || f.selector || f.ref || `field_${idx}`;
                  return {
                    key,
                    ...(f.name && { name: f.name }),
                    ...(f.id && { id: f.id }),
                    ...(f.selector && { selector: f.selector }),
                    ...(f.ref && { ref: f.ref }),
                    ...(autoMapTotp && { autoMap: true }),
                    source: src,
                  };
                });
              } else {
                fieldPlan = [{ key: operation === "env_exec" ? execSpec.envVar : "value", source: defaultSource }];
              }

              if (extensionTarget && extensionTarget.kind !== "native" && !isAutoMap && fieldPlan.some((f) => !f.autoMap && !f.name && !f.id && (f.selector || f.ref))) {
                throw new Error("Browser extension tabs match fields by input name or id; pass fields[].name instead of a selector or ref.");
              }

              const usesTotp = Boolean(rawArgs.totp) || fieldPlan.some((f) => f.source === "totp");
              const needsSecret = fieldPlan.some((f) => f.source === "value");
              const needsUsername = fieldPlan.some((f) => f.source === "username");
              const extraSources = [...new Set(fieldPlan.map((f) => f.source).filter((s) => !["value", "username", "totp"].includes(s)))];
              if (needsUsername && !entry.username && !entry.hasUsername) {
                throw new Error(`Saved credential "${entry.name}" does not have a username saved.`);
              }
              if (extraSources.length) {
                if (entry.kind !== "payment-card" && entry.kind !== "id-card") {
                  throw new Error(`Field source "${extraSources[0]}" is only supported for payment-card and id-card credentials.`);
                }
                const available = new Set([...(entry.fields ?? []), ...(entry.card?.expiryYear ? ["expiryYearShort"] : [])]);
                for (const src of extraSources) {
                  if (!available.has(src)) {
                    throw new Error(`Saved credential "${entry.name}" does not have "${src}" saved.`);
                  }
                }
              }

              // 5. Check standing grant or raise owner approval card.
              const decision = grants
                ? grants.check({
                    botId: bot.id,
                    credentialId: entry.id,
                    destination: pinnedDest,
                    operation: grantOp,
                    isOwnerPrivateChat,
                  })
                : { allowed: false, level: "ask", grant: null };

              let activeGrant = decision.grant;
              let grantLevel = decision.level;

              if (decision.level === "deny") {
                grants?.recordRateFailure(bot.id);
                grants?.recordAudit({
                  botId: bot.id,
                  botName,
                  credentialId: entry.id,
                  credentialName: entry.name,
                  source: entry.source,
                  destination: pinnedDest,
                  operation: grantOp,
                  outcome: "denied",
                  grantLevel: "deny",
                  reason: "Blocked by owner standing deny rule.",
                  ...wfAuditMeta,
                });
                throw new Error(
                  `Blocked: "${botName}" is denied from using "${entry.name}" for ${pinnedDestLabel || pinnedDest} (${grantOp}).`,
                );
              }

              let hostedPlan;
              if (hostedCard) {
                if (extensionTarget.origin !== pinnedDest) throw new Error(checkoutHelp('origin_changed'));
                hostedPlan = await reviewHosted(extensionTarget);
                pinnedDestLabel = `${pinnedDest} via ${hostedPlan.processor} (fill only)`;
                activeGrant = null;
              }
              if (isWorkflowCredTurn) {
                // Workflow attachment acts as an owner grant without URL/origin pinning or prior standing grant.
                grantLevel = "workflow";
                activeGrant = null;
              } else if (hostedCard || !decision.allowed) {
                const opLabel = OPERATION_LABELS[grantOp] || grantOp;
                const sourceLabel =
                  entry.source === "onepassword"
                    ? "1Password"
                    : entry.source === "bitwarden"
                      ? "Bitwarden"
                      : entry.source === "protonpass"
                        ? "Proton Pass"
                        : "Botkins vault";
                const detailLines = [
                  `Bot: ${botName}`,
                  `Credential: ${entry.name} (${sourceLabel})`,
                  `Operation: ${opLabel}${usesTotp ? " + 2FA code" : ""}`,
                  `Destination: ${pinnedDestLabel || pinnedDest}`,
                ];
                if (extensionTarget) {
                  detailLines.push(`Browser: ${extensionTarget.browserLabel}${extensionTarget.tabTitle ? ` (${extensionTarget.tabTitle})` : ""}`);
                }
                if (nativeTarget) {
                  if (nativeTarget.window_title) detailLines.push(`Window: ${cleanLine(nativeTarget.window_title, 160)}`);
                  detailLines.push(`PID: ${nativeTarget.pid} · Element: ${nativeTarget.element_token}`);
                  detailLines.push("Approval: ask every time (standing grants are disabled for native_fill)");
                }
                if (entry.kind === "payment-card" || entry.kind === "id-card") {
                  detailLines.push(`Fields: ${fieldPlan.map((f) => `${f.source} → ${f.name || f.id || f.ref || f.key}`).join(", ")}`);
                }
                if (operation === "env_exec" && execSpec) {
                  detailLines.push(`Executable: ${execSpec.resolvedPath}`);
                  detailLines.push(`SHA-256: ${execSpec.exeSha256}`);
                  detailLines.push(`Arguments: ${execSpec.args.length ? JSON.stringify(execSpec.args) : "(none)"}`);
                  detailLines.push(`Env var: ${execSpec.envVar}`);
                  if (execSpec.cwd) detailLines.push(`Working dir: ${execSpec.cwd}`);
                  detailLines.push("Output: suppressed (child stdout/stderr are not returned to the model)");
                  if (
                    grants?.hasPriorExecGrantWithDifferentHash?.({
                      botId: bot.id,
                      credentialId: entry.id,
                      resolvedPath: execSpec.resolvedPath,
                      exeSha256: execSpec.exeSha256,
                    })
                  ) {
                    detailLines.push("Warning: executable changed on disk since a previous approval — re-approval is required.");
                  }
                }
                const answer = await this.ws.interactions.request(chat, task, {
                  kind: "permission",
                  ...(oneShot ? { ownerOnly: true } : { dispatch: true }),
                  remember: isOwnerPrivateChat && !isAskOnlyOp,
                  ...(operation === "env_exec" && { review: true }),
                  botId: bot.id,
                  sourceBotName: botName,
                  title: `Use "${entry.name}" on ${pinnedDestLabel || pinnedDest}`,
                  detail: detailLines.join("\n"),
                  credentialGrant: true,
                  credentialName: entry.name,
                  credentialSource: sourceLabel,
                  destination: pinnedDestLabel || pinnedDest,
                  operation: opLabel,
                });
                active();

                if (answer.action === "approve") {
                  grantLevel = "once";
                } else if (answer.action === "today") {
                  if (isAskOnlyOp) {
                    throw new Error(`Standing grants ("today") are not permitted for ${grantOp}; approve once instead.`);
                  }
                  activeGrant = grants?.set({
                    botId: bot.id,
                    botName,
                    credentialId: entry.id,
                    credentialName: entry.name,
                    source: entry.source,
                    destination: pinnedDest,
                    destinationLabel: pinnedDestLabel,
                    operation: grantOp,
                    level: "today",
                    isOwnerPrivateChat,
                  });
                  grantLevel = "today";
                } else if (answer.action === "remember") {
                  if (isAskOnlyOp) {
                    throw new Error(`Standing grants ("always") are not permitted for ${grantOp}; approve once instead.`);
                  }
                  activeGrant = grants?.set({
                    botId: bot.id,
                    botName,
                    credentialId: entry.id,
                    credentialName: entry.name,
                    source: entry.source,
                    destination: pinnedDest,
                    destinationLabel: pinnedDestLabel,
                    operation: grantOp,
                    level: "always",
                    isOwnerPrivateChat,
                  });
                  grantLevel = "always";
                } else if (answer.action === "deny_always") {
                  grants?.recordRateFailure(bot.id);
                  grants?.set({
                    botId: bot.id,
                    botName,
                    credentialId: entry.id,
                    credentialName: entry.name,
                    source: entry.source,
                    destination: pinnedDest,
                    destinationLabel: pinnedDestLabel,
                    operation: grantOp,
                    level: "deny",
                    isOwnerPrivateChat,
                  });
                  grants?.recordAudit({
                    botId: bot.id,
                    botName,
                    credentialId: entry.id,
                    credentialName: entry.name,
                    source: entry.source,
                    destination: pinnedDest,
                    operation: grantOp,
                    outcome: "denied",
                    grantLevel: "deny",
                    reason: "Owner chose Deny always.",
                  });
                  return JSON.stringify({ applied: false, denied: true, standingDeny: true });
                } else if (answer.action === "deny") {
                  grants?.recordRateFailure(bot.id);
                  grants?.recordAudit({
                    botId: bot.id,
                    botName,
                    credentialId: entry.id,
                    credentialName: entry.name,
                    source: entry.source,
                    destination: pinnedDest,
                    operation: grantOp,
                    outcome: "denied",
                    grantLevel: "ask",
                    reason: "Owner denied request.",
                  });
                  return JSON.stringify({ applied: false, denied: true });
                } else {
                  grants?.recordRateFailure(bot.id);
                  grants?.recordAudit({
                    botId: bot.id,
                    botName,
                    credentialId: entry.id,
                    credentialName: entry.name,
                    source: entry.source,
                    destination: pinnedDest,
                    operation: grantOp,
                    outcome: "cancelled",
                    grantLevel: "ask",
                  });
                  return JSON.stringify({ applied: false, cancelled: true });
                }
              }

              // 6. Only after approval/grant passes, read secrets on demand.
              const secrets = [];
              const values = {};
              const controller = new AbortController();
              this.#inFlight.set(controller, chat.id);
              try {
                let mainSecret = null;
                let resolvedUsername = entry.username ?? null;
                let totpCode = null;
                const fieldCache = new Map();
                if (needsSecret) {
                  mainSecret = await store.read(entry.id);
                  if (mainSecret) secrets.push(mainSecret);
                }
                if (needsUsername && !resolvedUsername) {
                  resolvedUsername = await store.readField(entry.id, "username");
                }
                if (usesTotp) {
                  const totpResult = await store.readTotp(entry.id);
                  totpCode = typeof totpResult === "string" ? totpResult : totpResult?.code ?? null;
                  if (totpCode) secrets.push(totpCode);
                }
                for (const src of extraSources) {
                  const val = await store.readField(entry.id, src);
                  fieldCache.set(src, val);
                  if (val && isSecretFieldSource(entry.kind, src)) secrets.push(val);
                }
                for (const f of fieldPlan) {
                  if (f.source === "username") values[f.key] = resolvedUsername;
                  else if (f.source === "totp") values[f.key] = totpCode;
                  else if (f.source === "value") values[f.key] = mainSecret;
                  else values[f.key] = fieldCache.get(f.source);
                }
                if (isWorkflowCredTurn || isPageOp || isNativeOp) {
                  this.rememberSecrets(secrets);
                }

                const plan = {
                  operation,
                  credentialKind: entry.kind,
                  ...(hostedPlan && { hostedPlan }),
                  url: targetUrl || undefined,
                  origin: webOps.includes(operation) ? pinnedDest : undefined,
                  destination: pinnedDest,
                  app: operation === "app_fill" ? destination : undefined,
                  fields: fieldPlan,
                  autoMap: isAutoMap,
                  native: nativeTarget ?? undefined,
                  submit: submitSpec ?? undefined,
                  http: httpSpec ?? undefined,
                  exec: execSpec ?? undefined,
                  extension: extensionTarget ?? undefined,
                  ...(scopedDestinations && { destinations: scopedDestinations }),
                  allowLocalHttp: this.allowLocalHttp,
                  chatId: chat.id,
                  botId: bot.id,
                };
                if (isPageOp) {
                  plan.fields = fieldPlan.map((f) => ({
                    key: f.key,
                    ...(f.name && { name: f.name }),
                    ...(f.id && { id: f.id }),
                    ...(f.selector && { selector: f.selector }),
                    ...(f.ref && { ref: f.ref }),
                    ...(f.autoMap === true && { autoMap: true }),
                    source: f.source,
                    kind: extensionFieldKindFor(entry.kind, f.source),
                  }));
                }
                const fillExtension = extensionTarget
                  ? this.#extensionFiller({
                      unattended: Boolean(isWorkflowCredTurn || run?.workflowRunId || run?.scheduleId != null || run?.taskId),
                      member: !privateChat(),
                    })
                  : undefined;
                if (extensionTarget && !fillExtension) throw new Error("The browser bridge is not ready.");
                const fillNative = isNativeOp ? this.#nativeFiller(bot) : undefined;
                if (isNativeOp && !fillNative) throw new Error("Native computer use is not enabled on this computer.");

                let result = await this.use(plan, values, {
                  signal: AbortSignal.any([controller.signal, AbortSignal.timeout(execSpec?.timeoutMs ?? 30_000)]),
                  ...(fillExtension && { fillExtension }),
                  ...(fillNative && { fillNative }),
                  appFill: this.appFill,
                  trustedExecDirs: this.trustedExecDirs,
                  settings: typeof this.settings === "function" ? this.settings() : this.settings,
                });
                if (extensionTarget || (isPageOp && result && typeof result === "object")) {
                  const allowedKeys = plan.fields.flatMap((f) => [f.key, f.name, f.id, f.ref, f.selector].filter(Boolean));
                  const { applied: _applied, ...outcome } = extensionOutcome(result, allowedKeys, Boolean(submitSpec));
                  result = outcome;
                } else if (isNativeOp) {
                  result = {
                    ...(nativeTarget?.app && { app: nativeTarget.app }),
                    ...(result?.deliveryMode && { deliveryMode: result.deliveryMode }),
                    ...(result?.effect !== undefined && { effect: result.effect }),
                    ...(result?.escalation !== undefined && { escalation: result.escalation }),
                  };
                }

                if (activeGrant) grants?.recordUse(activeGrant.id);
                grants?.recordAudit({
                  botId: bot.id,
                  botName,
                  credentialId: entry.id,
                  credentialName: entry.name,
                  source: entry.source,
                  destination: pinnedDest,
                  operation: grantOp,
                  outcome: "allowed",
                  grantLevel,
                  ...wfAuditMeta,
                });

                const responsePayload = {
                  applied: true,
                  operation,
                  destination: pinnedDestLabel || pinnedDest,
                  grantLevel,
                  ...(result && typeof result === "object" ? result : {}),
                };
                return scrub(JSON.stringify(responsePayload), secrets);
              } catch (error) {
                if (error?.secureCode === "ambiguous_field" || error?.secureCode === "no_matching_field") {
                  const fieldKeys = Array.isArray(error.fieldKeys)
                    ? error.fieldKeys.filter((k) => typeof k === "string" && FIELD_KEY_RE.test(k)).slice(0, 64)
                    : [];
                  const safeMsg = scrub(error.message || "Refused auto-mapping.", secrets);
                  grants?.recordAudit({
                    botId: bot.id,
                    botName,
                    credentialId: entry.id,
                    credentialName: entry.name,
                    source: entry.source,
                    destination: pinnedDest,
                    operation: grantOp,
                    outcome: error.secureCode === "ambiguous_field" ? "ambiguous" : "error",
                    grantLevel,
                    reason: safeMsg.slice(0, 200),
                    ...wfAuditMeta,
                  });
                  return JSON.stringify({
                    applied: false,
                    ...(error.secureCode === "ambiguous_field" ? { ambiguous: true } : { noMatch: true }),
                    fieldKeys,
                    message: safeMsg,
                  });
                }
                grants?.recordRateFailure(bot.id);
                const refusal = secureRefusal(error);
                const safeErr = scrub(refusal || error?.message || "Botkins could not use the credential.", secrets);
                const isOriginErr = /origin mismatch|redirected to/i.test(safeErr) || error?.secureCode === "origin_mismatch";
                const isLockedErr = /locked|unlock|sign in/i.test(safeErr);
                grants?.recordAudit({
                  botId: bot.id,
                  botName,
                  credentialId: entry.id,
                  credentialName: entry.name,
                  source: entry.source,
                  destination: pinnedDest,
                  operation: grantOp,
                  outcome: isOriginErr ? "origin_mismatch" : isLockedErr ? "locked" : "error",
                  grantLevel,
                  reason: safeErr.slice(0, 200),
                  ...wfAuditMeta,
                });
                throw new Error(safeErr);
              } finally {
                wipeValues(values);
                secrets.length = 0;
                this.#inFlight.delete(controller);
              }
            },
          }),
        );
      }
    }

    // Protected OTP handles (Spec §9): strictly interactive, private owner chats only
    // (does not require a saved password vault — reads from connected inbox/phone connectors).
    const allowOtpTools =
      catalog ||
      (!isWorkflowCredTurn &&
        !chat.channel &&
        !chat.subagent &&
        !chat.temporary &&
        !run?.proactive &&
        !run?.upkeep &&
        !run?.reaction &&
        !task?.unattended &&
        privateChat());
    if (allowOtpTools) {
      tools.push(
          defineTool("find_verification_code", {
            family: "secureInputs",
            readOnly: true,
            description:
              "Look up a recent one-time verification code (OTP) from connected inbox or phone connectors for a specific HTTPS site or checkout origin. Returns only an opaque handle (`[credential:<uuid>]`) and safe metadata (source, sender, receivedAt, expiresAt); the bot never sees the digits. Pass the handle to use_verification_code (or use_credential page_fill) for one-tap approved browser fill.",
            parameters: {
              type: "object",
              additionalProperties: false,
              required: ["url"],
              properties: {
                url: text,
                source: { type: "string", enum: ["auto", "mac_imessage", "mac_mail", "composio", "phone"] },
                sender: text,
                windowSeconds: { type: "integer", minimum: 30, maximum: 1800 },
                paymentHandle: text,
              },
            },
            handler: async ({ url, source = "auto", sender = "", windowSeconds, paymentHandle } = {}) => {
              checkPrivate();
              const parsed = parseWebUrl(url, { allowLocalHttp: this.allowLocalHttp });
              if (!parsed) throw new Error("Give the HTTPS site address for the verification code.");
              const origin = parsed.origin;
              const cleanPayHandle = typeof paymentHandle === "string" ? paymentHandle.trim() : "";
              let verifiedPay = null;
              if (cleanPayHandle) {
                if (!this.ws.agentPayments?.verifyCheckoutHandle) {
                  throw new Error("Payment handle verification is unavailable on this host.");
                }
                verifiedPay = this.ws.agentPayments.verifyCheckoutHandle(cleanPayHandle, {
                  chatId: chat.id,
                  botId: bot.id,
                  origin,
                });
                if (!verifiedPay?.browserDeviceId || verifiedPay?.tabId == null) {
                  throw new Error("Payment handle is not bound to a concrete checkout browser tab.");
                }
              }
              const windowMs = Number.isFinite(Number(windowSeconds))
                ? Math.max(30_000, Math.min(OTP_MAX_WINDOW_MS, Math.floor(Number(windowSeconds)) * 1000))
                : OTP_DEFAULT_WINDOW_MS;
              const candidates = await this.#readOtpCandidates({
                bot,
                chat,
                run,
                task,
                origin,
                source,
                senderFilter: typeof sender === "string" ? sender.trim() : "",
                windowMs,
              });
              checkPrivate();
              // Re-verify active checkout handle and concrete browser/tab AFTER reading candidates.
              if (cleanPayHandle) {
                verifiedPay = this.ws.agentPayments.verifyCheckoutHandle(cleanPayHandle, {
                  chatId: chat.id,
                  botId: bot.id,
                  origin,
                  browserDeviceId: verifiedPay?.browserDeviceId ?? null,
                  tabId: verifiedPay?.tabId ?? null,
                });
                if (!verifiedPay?.browserDeviceId || verifiedPay?.tabId == null) {
                  throw new Error("Payment handle is not bound to a concrete checkout browser tab.");
                }
              }
              const now = this.now();
              const otpIssuers = this.otpIssuers ?? this.ws?.state?.settings?.otpIssuers ?? null;
              const extracted = candidates
                .map((msg) => extractOtpFromMessage(msg, { origin, senderFilter: sender, windowMs, now, otpIssuers }))
                .filter(Boolean)
                .sort((a, b) => b.receivedAt - a.receivedAt);
              const distinctCodes = new Set(extracted.map((e) => e.code));
              if (distinctCodes.size > 1) {
                return JSON.stringify({
                  found: false,
                  origin,
                  ambiguous: true,
                  message: "Multiple matching verification codes found for this site; refusing ambiguous match.",
                });
              }
              const best = extracted[0] ?? null;
              if (!best || !best.origin || best.origin !== origin) {
                return JSON.stringify({
                  found: false,
                  origin,
                  message: "No recent verification code found for this site.",
                });
              }

              // Evict oldest active OTP handle if cap reached.
              while (this.#otpHandles.size >= OTP_MAX_HANDLES) {
                const oldest = [...this.#otpHandles.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
                if (!oldest) break;
                this.#forgetOtp(oldest, { notify: false });
              }

              const id = randomUUID();
              const handle = `[credential:${id}]`;
              const createdAt = this.now();
              const expiresAt = createdAt + this.otpTtlMs;
              // Pin the issuer's bound origin (never blindly the caller's argument).
              const pinnedOrigin = best.origin;
              const entry = {
                id,
                handle,
                code: best.code,
                origin: pinnedOrigin,
                source: best.source,
                sender: best.sender,
                botId: bot.id,
                botName: bot.name || bot.id,
                chatId: chat.id,
                receivedAt: best.receivedAt,
                createdAt,
                expiresAt,
                paymentHandle: cleanPayHandle || null,
                tabId: verifiedPay?.tabId ?? null,
                browserDeviceId: verifiedPay?.browserDeviceId ?? null,
                timer: null,
              };
              entry.timer = setTimeout(() => this.#forgetOtp(entry, { notify: true }), this.otpTtlMs);
              entry.timer.unref?.();
              this.#otpHandles.set(handle, entry);
              this.rememberOtpCode(best.code, this.otpTtlMs);
              this.ws?.notify?.();

              const safeOut = {
                found: true,
                handle,
                origin: pinnedOrigin,
                source: entry.source,
                sender: entry.sender,
                receivedAt: entry.receivedAt,
                expiresAt: entry.expiresAt,
                ...(cleanPayHandle && { paymentHandle: cleanPayHandle }),
              };
              return this.scrubRecent(scrubActiveOtpCodes(scrub(JSON.stringify(safeOut), [best.code]), [best.code]));
            },
          }),
          defineTool("use_verification_code", {
            family: "secureInputs",
            readOnly: false,
            description:
              "Fill an opaque protected verification code handle (`[credential:<uuid>]` from find_verification_code) into the pinned HTTPS browser or checkout page after one tap of owner approval. Single-use: wiped from memory immediately after fill. Optionally pass `paymentHandle` (`pay_<uuid>` from payment_request) to verify and target the same checkout tab.",
            parameters: {
              type: "object",
              additionalProperties: false,
              required: ["handle"],
              properties: {
                handle: text,
                url: text,
                fields: {
                  type: "array",
                  minItems: 1,
                  maxItems: 4,
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      key: text,
                      name: text,
                      id: text,
                      selector: text,
                      ref: text,
                    },
                  },
                },
                submit: submitSchema,
                target: targetSchema,
                browser: text,
                tabId: { type: "number" },
                paymentHandle: text,
              },
            },
            handler: async (args = {}) =>
              this.#useOtpHandle({
                bot,
                chat,
                run,
                task,
                checkPrivate,
                handle: args.handle,
                url: args.url,
                fields: args.fields,
                submit: args.submit,
                target: args.target,
                browser: args.browser,
                tabId: args.tabId,
                paymentHandle: args.paymentHandle,
              }),
          }),
        );
    }
    return tools;
  }
}
