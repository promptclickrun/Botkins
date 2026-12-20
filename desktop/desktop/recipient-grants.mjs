// Per-recipient standing approvals for outbound email and iMessage sends (Spec §6.5, §9).
//
// Stored in `<dataDir>/recipient-grants.json` beside `credential-grants.json` (atomic 0600 writes,
// bounded grant/audit caps, fail-closed on corrupt JSON). Strictly owner-device-only.
//
// Approve all is a separate decision, not a grant. Below it, grants are keyed strictly by
// `(botId, connector, canonicalRecipient, account)`:
//   - Email: lowercase bare address (`alice@example.com`), never wildcards/domains/display names.
//   - iMessage: lowercase email Apple ID or strict E.164 phone number (`+15551234567`).
//   - Multi-recipient emails auto-approve ONLY when every address across `to`, `cc`, and `bcc`
//     is valid and covered by an active standing grant for that bot, connector, and account.
//   - iMessage auto-approves ONLY for a single resolved 1:1 recipient; group chats and unresolved
//     `chat_id` targets always prompt.
//   - Applies ONLY in interactive, private owner chats (`isOwnerOnlyChat` with zero invited members)
//     and NEVER bypasses `UNATTENDED_DENIED_TOOLS`, disabled connectors, or routine/Space `off`/`read` scopes.
//   - Audit records store bot, channel/connector, canonical recipient, timestamp, and outcome only:
//     never message bodies, subjects, attachments, or continuity store text.

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./atomic-write.mjs";
import { isOwnerOnlyChat } from "./continuity-guard.mjs";
import { agentOriginOf } from "./child-work.mjs";
import { isBackgroundTurn } from "./background-sync.mjs";
import { isRoutineChat } from "./link/routine-chat.mjs";

export const RECIPIENT_GRANTS_FILE = "recipient-grants.json";
export const RECIPIENT_CHANNELS = ["email", "imessage"];
export const MAX_RECIPIENT_GRANTS = 500;
export const MAX_RECIPIENT_AUDIT = 1000;

const CHANNEL_SET = new Set(RECIPIENT_CHANNELS);
const CONNECTOR_RE = /^[a-z0-9][a-z0-9:_-]{1,79}$/;
const BARE_EMAIL_RE =
  /^[a-z0-9.!#$%&'+/=^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const E164_CLEAN_RE = /^\+[1-9]\d{6,14}$/;
const DISPLAY_ANGLE_EMAIL_RE = /^[^<>@,;*\?]{0,120}<\s*([^<>\s,;*\?]+)\s*>$/;

const COMPOSIO_EMAIL_SEND_EXACT = new Set([
  "GMAIL_SEND_EMAIL",
  "GMAIL_REPLY_TO_THREAD",
  "GMAIL_SEND_DRAFT",
  "OUTLOOK_SEND_EMAIL",
  "OUTLOOK_SEND_MAIL",
  "OUTLOOK_REPLY_EMAIL",
  "OUTLOOK_SEND_DRAFT",
]);
const COMPOSIO_EMAIL_SEND_RE =
  /^(?:GMAIL|OUTLOOK|MICROSOFT_OUTLOOK|FASTMAIL|PROTONMAIL|YAHOO_MAIL|MAILGUN|SENDGRID|POSTMARK|SMTP)_(?:SEND|REPLY)(?:_[A-Z0-9]+)*$/;

const cleanText = (value, max = 160) => {
  if (typeof value !== "string") return "";
  return value.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
};

/** Normalize a connector ID (`mac_mail`, `mac_imessage`, `composio:gmail`, etc.), or null if invalid. */
export function normalizeRecipientConnector(value) {
  if (typeof value !== "string") return null;
  const low = value.trim().toLowerCase();
  return CONNECTOR_RE.test(low) ? low : null;
}

/** Normalize an optional account identifier (empty string when unset or default `"me"`). */
export function normalizeRecipientAccount(value) {
  if (typeof value !== "string") return "";
  const clean = value.trim().toLowerCase().slice(0, 160);
  if (!clean || clean === "me" || clean === "default") return "";
  if (/[\x00-\x1f\x7f*?]/.test(clean)) return "";
  return clean;
}

/**
 * Canonicalize a single email address to lowercase bare form (`alice@example.com`).
 * Rejects wildcards, domain patterns (`@example.com`), multiple addresses, and display-name-only values.
 * When `allowAngleBracket` is true (for Composio email payloads), extracts a single `"Name <a@b.com>"`.
 */
export function canonicalizeEmailRecipient(raw, { allowAngleBracket = false } = {}) {
  if (typeof raw !== "string") return null;
  let text = raw.trim();
  if (!text || text.length > 254) return null;
  if (/[*?\r\n\0,;]/.test(text)) return null;
  if (allowAngleBracket && text.includes("<") && text.includes(">")) {
    const m = DISPLAY_ANGLE_EMAIL_RE.exec(text);
    if (!m) return null;
    text = m[1].trim();
  }
  if (!text || text.startsWith("-") || text.startsWith("@") || /[<>()[\]\\"\s*?,;]/.test(text)) return null;
  if (!BARE_EMAIL_RE.test(text)) return null;
  return text.toLowerCase();
}

/**
 * Canonicalize a single iMessage recipient to either a lowercase email address or strict E.164 (`+15551234567`).
 * Rejects wildcards, domain patterns, display-name-only values, non-E.164 local numbers, and group IDs.
 */
export function canonicalizeImessageRecipient(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || text.length > 254) return null;
  if (/[*?\r\n\0,;]/.test(text)) return null;
  if (text.includes("@")) {
    return canonicalizeEmailRecipient(text, { allowAngleBracket: false });
  }
  // Reject group chat GUIDs or bare names.
  if (!text.startsWith("+")) return null;
  // Strip common phone punctuation only after validating allowed phone characters.
  if (!/^\+[\d\s().-]{6,25}$/.test(text)) return null;
  const compact = "+" + text.slice(1).replace(/[\s().-]/g, "");
  return E164_CLEAN_RE.test(compact) ? compact : null;
}

/** Canonicalize a single recipient for `"email"` or `"imessage"`. Returns null when invalid. */
export function canonicalizeRecipient(channel, raw, opts = {}) {
  if (channel === "email") return canonicalizeEmailRecipient(raw, opts);
  if (channel === "imessage") return canonicalizeImessageRecipient(raw);
  return null;
}

/** Whether a Composio tool slug is an outbound email send/reply action. */
export function isComposioEmailSendTool(toolName) {
  if (typeof toolName !== "string") return false;
  const bare = toolName.trim().replace(/^composio__/i, "").toUpperCase();
  if (!bare) return false;
  return COMPOSIO_EMAIL_SEND_EXACT.has(bare) || COMPOSIO_EMAIL_SEND_RE.test(bare);
}

const KNOWN_EMAIL_RECIPIENT_KEYS = new Set([
  "to",
  "to_email",
  "to_emails",
  "to_recipients",
  "toRecipients",
  "recipient",
  "recipients",
  "recipient_email",
  "recipient_emails",
  "cc",
  "cc_email",
  "cc_emails",
  "cc_recipients",
  "ccRecipients",
  "bcc",
  "bcc_email",
  "bcc_emails",
  "bcc_recipients",
  "bccRecipients",
  "extra_recipients",
  "additional_recipients",
]);

const SAFE_NON_RECIPIENT_KEYS = new Set([
  "reply_to",
  "replyTo",
  "reply_to_email",
  "replyToEmail",
  "reply_to_message_id",
  "in_reply_to",
  "inReplyTo",
  "in_reply_to_message_id",
  "auto_reply",
  "autoReply",
  "subject",
  "body",
  "text",
  "html",
  "is_html",
  "isHtml",
  "content",
  "message",
  "attachments",
  "attachment",
  "from",
  "from_email",
  "fromEmail",
  "sender",
  "account",
  "mailbox",
  "user_id",
  "userId",
  "thread_id",
  "threadId",
  "draft_id",
  "draftId",
  "message_id",
  "messageId",
  "importance",
  "save_to_sent_items",
  "saveToSentItems",
]);

const RECIPIENT_LIKE_KEY_RE =
  /(?:^|_)(?:to|cc|bcc|recipient|recipients|addressee|addressees|email_to|mail_to|send_to)(?:$|_)|(?:To|Cc|Bcc|Recipient|Recipients|Addressee|Addressees)$/;

/**
 * Deterministic canonical key for deduplicating recipient approval checks across harness permission
 * callbacks (`interactions.mjs`) and tool handlers (`mactools.mjs`).
 */
export function canonicalRecipientApprovalKey(toolName, args) {
  const sortDeep = (val) => {
    if (Array.isArray(val)) return val.map(sortDeep);
    if (val && typeof val === "object") {
      const sorted = {};
      for (const k of Object.keys(val).sort()) {
        if (val[k] !== undefined) sorted[k] = sortDeep(val[k]);
      }
      return sorted;
    }
    return val;
  };
  return JSON.stringify([String(toolName ?? ""), sortDeep(args && typeof args === "object" ? args : {})]);
}

/**
 * Extract all email recipients across `to`, `cc`, and `bcc` from a `mail_send` or Composio email send payload.
 * Fail-closed: if any entry is invalid, wildcarded, missing, or an unknown recipient-like key is populated, `valid` is `false`.
 */
export function extractEmailSendTargets(args, { allowAngleBracket = false } = {}) {
  if (!args || typeof args !== "object") {
    return { valid: false, recipients: [], account: "", reason: "Missing email arguments." };
  }
  const account = normalizeRecipientAccount(args.account ?? args.from ?? args.mailbox ?? args.user_id ?? "");
  // Fail closed if any unknown recipient-like key carries a populated value.
  for (const [key, value] of Object.entries(args)) {
    if (KNOWN_EMAIL_RECIPIENT_KEYS.has(key) || SAFE_NON_RECIPIENT_KEYS.has(key)) continue;
    if (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) continue;
    if (RECIPIENT_LIKE_KEY_RE.test(key)) {
      return { valid: false, recipients: [], account, reason: `Unknown email recipient field "${key}" requires interactive approval.` };
    }
  }
  const rawItems = [];
  for (const key of KNOWN_EMAIL_RECIPIENT_KEYS) {
    const field = args[key];
    if (field === undefined || field === null || field === "") continue;
    if (Array.isArray(field)) {
      for (const entry of field) {
        if (typeof entry === "string") {
          for (const part of entry.split(/[,;]/)) {
            if (part.trim()) rawItems.push(part.trim());
          }
        } else if (entry && typeof entry === "object") {
          const email = entry.email ?? entry.address ?? entry.emailAddress?.address ?? "";
          rawItems.push(typeof email === "string" ? email : "__invalid__");
        } else {
          rawItems.push("__invalid__");
        }
      }
    } else if (typeof field === "string") {
      for (const part of field.split(/[,;]/)) {
        if (part.trim()) rawItems.push(part.trim());
      }
    } else {
      rawItems.push("__invalid__");
    }
  }
  if (!rawItems.length) {
    return { valid: false, recipients: [], account, reason: "No explicit email recipients found." };
  }
  const canonical = [];
  const seen = new Set();
  for (const item of rawItems) {
    const addr = canonicalizeEmailRecipient(item, { allowAngleBracket });
    if (!addr) {
      return { valid: false, recipients: [], account, reason: "Contains an invalid or non-canonical email recipient." };
    }
    if (!seen.has(addr)) {
      seen.add(addr);
      canonical.push(addr);
    }
  }
  return { valid: true, recipients: canonical, account, reason: null };
}

/**
 * Extract a single resolved 1:1 iMessage target from `imessage_send` / IMCore send arguments.
 * Group chats and unresolved `chat_id` targets return `{ valid: false, isGroupOrUnresolved: true }`.
 */
export function extractImessageSendTargets(args, { resolvedChat = null } = {}) {
  if (!args || typeof args !== "object") {
    return { valid: false, isGroupOrUnresolved: true, recipients: [], account: "" };
  }
  const hasTo = args.to !== undefined && args.to !== null && String(args.to).trim() !== "";
  const hasChatId = args.chat_id !== undefined && args.chat_id !== null && String(args.chat_id).trim() !== "";
  if (hasTo && !hasChatId) {
    const addr = canonicalizeImessageRecipient(String(args.to));
    if (!addr) {
      return { valid: false, isGroupOrUnresolved: false, recipients: [], account: "" };
    }
    return { valid: true, isGroupOrUnresolved: false, recipients: [addr], account: "" };
  }
  if (hasChatId && resolvedChat && typeof resolvedChat === "object") {
    if (resolvedChat.is_group === true || resolvedChat.isGroup === true) {
      return { valid: false, isGroupOrUnresolved: true, recipients: [], account: "" };
    }
    const participants = Array.isArray(resolvedChat.participants) ? resolvedChat.participants : null;
    if (participants && participants.length !== 1) {
      return { valid: false, isGroupOrUnresolved: true, recipients: [], account: "" };
    }
    const rawCandidate =
      participants?.length === 1
        ? (typeof participants[0] === "string" ? participants[0] : participants[0]?.handle ?? participants[0]?.address ?? participants[0]?.identifier)
        : resolvedChat.identifier;
    const addr = canonicalizeImessageRecipient(typeof rawCandidate === "string" ? rawCandidate : "");
    if (!addr) {
      return { valid: false, isGroupOrUnresolved: true, recipients: [], account: "" };
    }
    return { valid: true, isGroupOrUnresolved: false, recipients: [addr], account: "" };
  }
  return { valid: false, isGroupOrUnresolved: true, recipients: [], account: "" };
}

/** Whether standing recipient grants may apply to an interactive card callback (private owner chat + owner caller only). */
export function canUseRecipientGrantsForCard(ws, chat, run, caller = "owner") {
  if (!ws || !chat) return false;
  if (caller !== "owner" || agentOriginOf(run)) return false;
  if (isBackgroundTurn(chat, run) || isRoutineChat(chat)) return false;
  if (run?.taskId || run?.workflowRunId || run?.reaction || run?.recovery?.proactiveCheck) return false;
  if (chat.helper || chat.subagent || chat.channel || chat.temporary || chat.hostDispatch) return false;
  if (typeof ws.accessForTurn === "function" && ws.accessForTurn(chat)?.member) return false;
  if (!isOwnerOnlyChat(ws, chat)) return false;
  return membershipKnownPrivate(ws, chat);
}

/**
 * Whether the authoritative membership source says the chat has no invited people. An unknown answer
 * (a missing or expired team snapshot, or an error) is not proof of privacy, so a standing grant can't use it.
 */
function membershipKnownPrivate(ws, chat) {
  if (typeof ws.peopleOf !== "function") return true;
  try {
    const told = ws.peopleOf(chat.id);
    return Array.isArray(told?.invited) && told.invited.length === 0;
  } catch {
    return false;
  }
}

/** Whether standing recipient grants may apply in this turn (interactive, private owner chat only). */
export function canUseRecipientGrants(ws, chat, run, task) {
  if (!ws || !chat || !task) return false;
  if (agentOriginOf(task) || task.unattended || task.stopped || task.ended) return false;
  if (typeof ws.accessForTurn === "function" && ws.accessForTurn(chat, task)?.member) return false;
  return canUseRecipientGrantsForCard(ws, chat, run, "owner");
}

function makeGrantKey(botId, connector, recipient, account = "") {
  return `${botId}\0${connector}\0${recipient}\0${account || ""}`;
}

function setPrivateMode(filePath) {
  if (process.platform === "win32") return;
  try {
    if (existsSync(filePath)) chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on filesystems without POSIX permissions.
  }
}

export class RecipientGrants {
  #grants = new Map(); // id -> grant
  #byKey = new Map(); // composite key -> id
  #audit = [];
  #corrupt = false;

  constructor({ dir, onChange } = {}) {
    this.dir = dir;
    this.file = dir ? join(dir, RECIPIENT_GRANTS_FILE) : null;
    this.onChange = typeof onChange === "function" ? onChange : () => {};
    this.load();
  }

  /** Whether the persisted store failed to parse on load (fail-closed state). */
  isCorrupt() {
    return this.#corrupt;
  }

  load() {
    this.#grants.clear();
    this.#byKey.clear();
    this.#audit = [];
    this.#corrupt = false;
    if (!this.file || !existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        this.#corrupt = true;
        return;
      }
      if (raw.grants !== undefined && !Array.isArray(raw.grants)) {
        this.#corrupt = true;
        return;
      }
      if (raw.audit !== undefined && !Array.isArray(raw.audit)) {
        this.#corrupt = true;
        return;
      }
      for (const entry of (raw.grants ?? []).slice(0, MAX_RECIPIENT_GRANTS)) {
        const clean = this.#normalizeGrant(entry);
        if (!clean) continue;
        const key = makeGrantKey(clean.botId, clean.connector, clean.recipient, clean.account);
        if (this.#byKey.has(key)) continue;
        this.#grants.set(clean.id, clean);
        this.#byKey.set(key, clean.id);
      }
      for (const entry of (raw.audit ?? []).slice(-MAX_RECIPIENT_AUDIT)) {
        const clean = this.#normalizeAudit(entry);
        if (clean) this.#audit.push(clean);
      }
    } catch {
      // Fail-closed: corrupt JSON grants nothing.
      this.#grants.clear();
      this.#byKey.clear();
      this.#audit = [];
      this.#corrupt = true;
    }
  }

  #normalizeGrant(raw) {
    if (!raw || typeof raw !== "object") return null;
    const id = cleanText(raw.id, 80);
    const botId = cleanText(raw.botId, 120);
    const channel = CHANNEL_SET.has(raw.channel) ? raw.channel : null;
    const connector = normalizeRecipientConnector(raw.connector);
    if (!id || !botId || !channel || !connector) return null;
    const recipient = canonicalizeRecipient(channel, raw.recipient, { allowAngleBracket: false });
    if (!recipient) return null;
    const account = normalizeRecipientAccount(raw.account ?? "");
    const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0 ? Math.floor(Number(raw.createdAt)) : Date.now();
    const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Math.floor(Number(raw.updatedAt)) : createdAt;
    const lastUsedAt = Number.isFinite(Number(raw.lastUsedAt)) && Number(raw.lastUsedAt) > 0 ? Math.floor(Number(raw.lastUsedAt)) : null;
    const useCount = Math.max(0, Math.floor(Number(raw.useCount) || 0));
    const botName = cleanText(raw.botName, 120) || botId;
    return {
      id,
      botId,
      botName,
      channel,
      connector,
      recipient,
      ...(account && { account }),
      createdAt,
      updatedAt,
      lastUsedAt,
      useCount,
    };
  }

  #normalizeAudit(raw) {
    if (!raw || typeof raw !== "object") return null;
    const id = cleanText(raw.id, 80) || randomUUID();
    const at = Number.isFinite(Number(raw.at)) && Number(raw.at) > 0 ? Math.floor(Number(raw.at)) : Date.now();
    const botId = cleanText(raw.botId, 120);
    const channel = CHANNEL_SET.has(raw.channel) ? raw.channel : "";
    const connector = normalizeRecipientConnector(raw.connector) ?? "";
    const recipient = channel ? (canonicalizeRecipient(channel, raw.recipient, { allowAngleBracket: false }) ?? cleanText(raw.recipient, 160)) : cleanText(raw.recipient, 160);
    const outcome = cleanText(raw.outcome, 40) || "denied";
    const account = normalizeRecipientAccount(raw.account ?? "");
    const grantId = cleanText(raw.grantId, 80);
    const reason = cleanText(raw.reason, 180);
    return {
      id,
      at,
      botId,
      botName: cleanText(raw.botName, 120) || botId,
      channel,
      connector,
      recipient,
      ...(account && { account }),
      outcome,
      ...(grantId && { grantId }),
      ...(reason && { reason }),
    };
  }

  #persist() {
    if (!this.file) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const payload = {
      version: 1,
      grants: [...this.#grants.values()],
      audit: this.#audit.slice(-MAX_RECIPIENT_AUDIT),
    };
    writeAtomic(this.file, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
    setPrivateMode(this.file);
  }

  /** List active standing recipient grants, optionally filtered by botId, channel, or connector. */
  list({ botId, channel, connector } = {}) {
    const list = [...this.#grants.values()].filter((g) => {
      if (botId && g.botId !== botId) return false;
      if (channel && g.channel !== channel) return false;
      if (connector && g.connector !== String(connector).trim().toLowerCase()) return false;
      return true;
    });
    return list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.recipient.localeCompare(b.recipient));
  }

  /** List recent recipient approval audit entries, newest first (never contains message content). */
  audit({ botId, channel, connector, limit = 100 } = {}) {
    const cap = Math.max(1, Math.min(MAX_RECIPIENT_AUDIT, Math.floor(Number(limit)) || 100));
    const filtered = this.#audit.filter((entry) => {
      if (botId && entry.botId !== botId) return false;
      if (channel && entry.channel !== channel) return false;
      if (connector && entry.connector !== String(connector).trim().toLowerCase()) return false;
      return true;
    });
    return filtered.slice(-cap).reverse();
  }

  /** Find an exact active standing grant for `(botId, channel, connector, canonicalRecipient, account)`. */
  find({ botId, channel, connector, recipient, account = "" }) {
    if (this.#corrupt) return null;
    if (!botId || !CHANNEL_SET.has(channel)) return null;
    const normConn = normalizeRecipientConnector(connector);
    if (!normConn) return null;
    const canon = canonicalizeRecipient(channel, recipient, { allowAngleBracket: false });
    if (!canon) return null;
    const normAcct = normalizeRecipientAccount(account);
    const id = this.#byKey.get(makeGrantKey(String(botId).trim(), normConn, canon, normAcct));
    if (!id) return null;
    const grant = this.#grants.get(id) ?? null;
    if (!grant || grant.channel !== channel || grant.connector !== normConn || grant.recipient !== canon) return null;
    if ((grant.account ?? "") !== normAcct) return null;
    return grant;
  }

  /**
   * Verify that EVERY recipient in `recipients` has an exact active standing allow grant for
   * `(botId, channel, connector, account)`. Returns `{ allowed, grants }`.
   */
  checkAll({ botId, channel, connector, recipients, account = "" }) {
    if (this.#corrupt || !Array.isArray(recipients) || !recipients.length) {
      return { allowed: false, grants: [] };
    }
    const matched = [];
    for (const recipient of recipients) {
      const grant = this.find({ botId, channel, connector, recipient, account });
      if (!grant) return { allowed: false, grants: [] };
      matched.push(grant);
    }
    return { allowed: true, grants: matched };
  }

  /** Create or update a standing grant for one exact canonical recipient. */
  set({ botId, botName, channel, connector, recipient, account = "" }) {
    const cleanBotId = cleanText(botId, 120);
    if (!cleanBotId) throw new Error("Choose a bot.");
    if (!CHANNEL_SET.has(channel)) throw new Error("Choose email or imessage.");
    const normConn = normalizeRecipientConnector(connector);
    if (!normConn) throw new Error("Give a valid connector.");
    const canon = canonicalizeRecipient(channel, recipient, { allowAngleBracket: false });
    if (!canon) {
      throw new Error(
        channel === "email"
          ? "Give a single valid email address (no wildcards, domains, or display names)."
          : "Give a single E.164 phone number (+15551234567) or email address (no wildcards or display names).",
      );
    }
    const normAcct = normalizeRecipientAccount(account);
    const key = makeGrantKey(cleanBotId, normConn, canon, normAcct);
    const now = Date.now();
    this.#corrupt = false;
    const existingId = this.#byKey.get(key);
    let record;
    if (existingId && this.#grants.has(existingId)) {
      const prev = this.#grants.get(existingId);
      record = {
        ...prev,
        botName: cleanText(botName, 120) || prev.botName,
        updatedAt: now,
      };
      this.#grants.set(existingId, record);
    } else {
      if (this.#grants.size >= MAX_RECIPIENT_GRANTS) {
        // Evict oldest unused grant to enforce bounded cap.
        const oldest = [...this.#grants.values()].sort((a, b) => (a.lastUsedAt ?? a.updatedAt) - (b.lastUsedAt ?? b.updatedAt))[0];
        if (oldest) {
          this.#grants.delete(oldest.id);
          this.#byKey.delete(makeGrantKey(oldest.botId, oldest.connector, oldest.recipient, oldest.account));
        }
      }
      record = {
        id: randomUUID(),
        botId: cleanBotId,
        botName: cleanText(botName, 120) || cleanBotId,
        channel,
        connector: normConn,
        recipient: canon,
        ...(normAcct && { account: normAcct }),
        createdAt: now,
        updatedAt: now,
        lastUsedAt: null,
        useCount: 0,
      };
      this.#grants.set(record.id, record);
      this.#byKey.set(key, record.id);
    }
    this.#appendAudit({
      botId: record.botId,
      botName: record.botName,
      channel: record.channel,
      connector: record.connector,
      recipient: record.recipient,
      account: record.account ?? "",
      outcome: "granted",
      grantId: record.id,
    });
    this.#persist();
    this.onChange();
    return { ...record };
  }

  /** Record a use of a matched standing grant (updates `lastUsedAt` and `useCount`). */
  markUsed(grantId, { botId, botName, channel, connector, recipient, account = "" } = {}) {
    const grant = this.#grants.get(grantId);
    if (grant) {
      grant.lastUsedAt = Date.now();
      grant.useCount = (grant.useCount || 0) + 1;
    }
    this.#appendAudit({
      botId: grant?.botId ?? botId,
      botName: grant?.botName ?? botName,
      channel: grant?.channel ?? channel,
      connector: grant?.connector ?? connector,
      recipient: grant?.recipient ?? recipient,
      account: grant?.account ?? account,
      outcome: "allowed",
      grantId: grant?.id ?? grantId,
    });
    this.#persist();
    this.onChange();
  }

  /** Record a non-standing audit event (`allowed_by_mode`, `allowed_once`, `denied`, `blocked`). Never stores message content. */
  recordAudit({ botId, botName, channel, connector, recipient, account = "", outcome, grantId = "", reason = "" }) {
    this.#appendAudit({ botId, botName, channel, connector, recipient, account, outcome, grantId, reason });
    if (!this.#corrupt) this.#persist();
    this.onChange();
  }

  #appendAudit(entry) {
    const clean = this.#normalizeAudit({ id: randomUUID(), at: Date.now(), ...entry });
    if (!clean) return;
    this.#audit.push(clean);
    if (this.#audit.length > MAX_RECIPIENT_AUDIT) {
      this.#audit.splice(0, this.#audit.length - MAX_RECIPIENT_AUDIT);
    }
  }

  /** Immediately revoke one standing recipient grant by ID. Returns true if removed. */
  revoke(id) {
    const keyId = typeof id === "string" ? id.trim() : "";
    const grant = keyId ? this.#grants.get(keyId) : null;
    if (!grant) return false;
    this.#grants.delete(keyId);
    this.#byKey.delete(makeGrantKey(grant.botId, grant.connector, grant.recipient, grant.account));
    this.#appendAudit({
      botId: grant.botId,
      botName: grant.botName,
      channel: grant.channel,
      connector: grant.connector,
      recipient: grant.recipient,
      account: grant.account ?? "",
      outcome: "revoked",
      grantId: grant.id,
    });
    this.#persist();
    this.onChange();
    return true;
  }

  /** Remove all standing recipient grants belonging to a deleted bot. */
  revokeForBot(botId) {
    const target = typeof botId === "string" ? botId.trim() : "";
    if (!target) return 0;
    let removed = 0;
    for (const grant of [...this.#grants.values()]) {
      if (grant.botId !== target) continue;
      this.#grants.delete(grant.id);
      this.#byKey.delete(makeGrantKey(grant.botId, grant.connector, grant.recipient, grant.account));
      removed++;
    }
    if (removed > 0) {
      this.#persist();
      this.onChange();
    }
    return removed;
  }
}

// Never infer this from the raw setting: channel caps and inheritance live in effectiveApproval.
// Member turns cannot borrow the owner's approval. The agent applies custom ask instructions.
export function modeAllowsRecipientSend(ws, chat, run, task) {
  return ws.effectiveApproval?.(chat) === "all" && !agentOriginOf(run) && !agentOriginOf(task) &&
    !ws.accessForTurn?.(chat, task)?.member;
}

/**
 * Evaluate the effective mode, then standing approval, then ask for one outbound email/iMessage send.
 * Must only be invoked AFTER turn-kind, connector enablement, and routine/Space scope checks pass.
 * Returns `{ allow: boolean, byMode?: boolean, standing?: boolean, interactive?: boolean, granted?: boolean }`.
 */
export async function evaluateRecipientSendApproval({
  ws,
  bot,
  chat,
  run,
  task,
  channel,
  connector,
  args,
  title,
  label,
  preview,
  resolvedChat = null,
  allowAngleBracket = false,
  accountOverride = null,
  // Host-only. Never accept review metadata from provider or model arguments.
  mailReview = null,
}) {
  if (!ws || !chat || !task || task.stopped || task.ended || ws.closing || agentOriginOf(task) || agentOriginOf(run)) return { allow: false };
  const grants = ws.recipientGrants ?? null;
  const botId = typeof bot === "string" ? bot : bot?.id ?? "";
  const botName = (typeof bot === "object" && bot?.name) || botId;
  const targets =
    channel === "email"
      ? extractEmailSendTargets(args, { allowAngleBracket })
      : extractImessageSendTargets(args, { resolvedChat });
  const effectiveAccount =
    typeof accountOverride === "string" && accountOverride.trim()
      ? normalizeRecipientAccount(accountOverride)
      : targets.account;

  if (modeAllowsRecipientSend(ws, chat, run, task)) {
    const recipients = targets.recipients.length ? targets.recipients : [targets.isGroupOrUnresolved ? "(unresolved)" : "(unknown)"];
    for (const recipient of recipients) {
      grants?.recordAudit({ botId, botName, channel, connector, recipient, outcome: "allowed_by_mode" });
    }
    return { allow: true, byMode: true };
  }

  // A standing grant applies only in an interactive, private owner chat with every target covered.
  const privateOwner = canUseRecipientGrants(ws, chat, run, task);
  if (grants && privateOwner && targets.valid && targets.recipients.length > 0) {
    const matched = grants.checkAll({
      botId,
      channel,
      connector,
      recipients: targets.recipients,
      account: effectiveAccount,
    });
    if (matched.allowed) {
      for (const grant of matched.grants) {
        grants.markUsed(grant.id, {
          botId,
          botName,
          channel,
          connector,
          recipient: grant.recipient,
          account: effectiveAccount,
        });
      }
      return { allow: true, standing: true };
    }
  }

  // Otherwise, prompt the person. Offer "Always allow for <recipient>" ONLY for a single
  // resolved canonical recipient in a private owner chat.
  const singleRecipient =
    Boolean(grants) && privateOwner && targets.valid && targets.recipients.length === 1
      ? targets.recipients[0]
      : null;

  const answer = await ws.interactions.request(chat, task, {
    kind: "permission",
    botId,
    botName,
    title: title || (channel === "email" ? "Send email?" : "Send iMessage?"),
    label,
    preview,
    ...(mailReview && { detail: mailReview.detail, review: true, ownerOnly: true, himalayaSend: true }),
    ...(singleRecipient
      ? {
          recipientGrant: true,
          recipient: singleRecipient,
          recipientLabel: singleRecipient,
          channel,
          connector,
          ...(effectiveAccount && { account: effectiveAccount }),
          remember: singleRecipient,
        }
      : { remember: null }),
  });

  if (task.stopped || task.ended || ws.closing) return { allow: false };
  if (answer.action === "approve" || answer.action === "remember") mailReview?.check();
  if (answer.action === "remember" && singleRecipient && grants && canUseRecipientGrants(ws, chat, run, task)) {
    const saved = grants.set({
      botId,
      botName,
      channel,
      connector,
      recipient: singleRecipient,
      account: effectiveAccount,
    });
    grants.markUsed(saved.id, {
      botId,
      botName,
      channel,
      connector,
      recipient: singleRecipient,
      account: effectiveAccount,
    });
    return { allow: true, interactive: true, granted: true };
  }
  if (answer.action === "approve") {
    if (grants && targets.recipients.length) {
      for (const r of targets.recipients) {
        grants.recordAudit({
          botId,
          botName,
          channel,
          connector,
          recipient: r,
          account: effectiveAccount,
          outcome: "allowed_once",
        });
      }
    }
    return { allow: true, interactive: true };
  }
  if (grants) {
    const auditRecipients = targets.recipients.length ? targets.recipients : [targets.isGroupOrUnresolved ? "(unresolved)" : "(unknown)"];
    for (const r of auditRecipients) {
      grants.recordAudit({
        botId,
        botName,
        channel,
        connector,
        recipient: r,
        account: effectiveAccount,
        outcome: "denied",
      });
    }
  }
  return { allow: false };
}
