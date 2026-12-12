// Moving a turn to a backup model when its own model can't answer, and remembering which models
// can't (desktop/workspace.mjs retryHeld and heldRoute use these; this file only decides and keeps
// the ledger).
//
// - Two kinds of trouble count. A quota or rate limit ("quota") holds that model for up to 6 hours by default. A
//   sign-in that expired, was revoked or is gone ("signed_out") holds the whole provider for 24
//   hours, and for 30 days when it happens again with no good turn or sign-in in between. A rate
//   limit is never read as a sign-out, so a busy provider never earns the long hold.
// - The ledger is a small JSON file written atomically, read again on start, so a restart doesn't
//   send the next turn straight back into a provider that just ran out.
// - A backup is used only when one is set (the bot's own, else Settings' Backup model), when it
//   isn't held itself, and when it can do what this turn actually uses: its files, its MCP
//   servers, browser and computer control, and pictures when the turn has some. Tools the turn
//   doesn't use don't count. A backup that can't is refused with a sentence that says what is missing.
// - The backup gets only the thinking level and fast mode its own catalog entry offers; a level the
//   first model had and the backup doesn't is left out, so the engine's default applies.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeAtomic } from "../atomic-write.mjs";
import { isContentFilterError } from "./content-filter.mjs";

export const MODEL_FAILOVER = "model-failover-v1";
const HOUR = 60 * 60 * 1000;
export const QUOTA_HOLD_MS = 6 * HOUR;
// A Claude rejection can apply to a single request. Without a reported reset give
// the endpoint a short rest, not a six-hour outage across all of the person's chats.
const CLAUDE_BACKOFF_MS = 60_000;
export const SIGNED_OUT_HOLD_MS = 24 * HOUR;
export const SIGNED_OUT_STRETCH_MS = 30 * 24 * HOUR;
/** A sign-out entry is remembered this long after it ends, to tell a repeat from a first one. */
const FORGET_AFTER_MS = SIGNED_OUT_STRETCH_MS;
const MAX_ENTRIES = 200;

// ── What went wrong ─────────────────────────────────────────────────────────────────────────────

const QUOTA_WORDS = new RegExp(
  [
    String.raw`\b429\b`,
    String.raw`rate[-_ ]?limit(?:ed|s)?\b`,
    String.raw`too many requests`,
    String.raw`insufficient[-_ ]quota`,
    String.raw`quota (?:exceeded|exhausted|reached)`,
    String.raw`exceeded (?:your|the) (?:current )?(?:quota|usage|limit|rate)`,
    String.raw`usage limit`,
    String.raw`(?:you(?:'ve| have)|has) (?:hit|reached) (?:your|the|its) (?:usage |rate |weekly |monthly |daily |session )?limit`,
    String.raw`out of (?:credits|premium requests)`,
    String.raw`premium (?:request|model) (?:quota|limit|allowance)`,
    String.raw`resource[-_ ]exhausted`,
  ].join("|"),
  "i",
);
const QUOTA_CODES = /^(?:rate_limit(?:_error|_exceeded)?|insufficient_quota|quota_exceeded|resource_exhausted|too_many_requests|usage_limit(?:_reached)?)$/i;

const SIGNED_OUT_WORDS = new RegExp(
  [
    String.raw`\b401\b`,
    String.raw`unauthori[sz]ed`,
    String.raw`authentication[_ ](?:error|failed|required)`,
    String.raw`not (?:signed|logged) in`,
    String.raw`isn't signed in`,
    String.raw`sign(?:ed)? (?:in|out) (?:again|first)`,
    String.raw`please run /login`,
    String.raw`invalid (?:api[-_ ]?key|x-api-key|token|credentials|bearer)`,
    String.raw`(?:token|session|credentials?|sign[- ]in|oauth token|refresh token) (?:has |have )?(?:expired|been revoked|was revoked|is revoked|is no longer valid)`,
    String.raw`revoked`,
    String.raw`signed out`,
  ].join("|"),
  "i",
);
const SIGNED_OUT_CODES = /^(?:authentication_error|unauthorized|invalid_api_key|token_expired|auth_expired|not_authenticated|signed_out|needs-auth)$/i;

const fieldsOf = (error) => {
  const data = error?.data ?? {};
  return {
    status: Number(error?.status ?? error?.statusCode ?? data.status ?? data.statusCode ?? NaN),
    codes: [error?.code, error?.type, data.code, data.type, data.errorType, data.errorCode, data.providerErrorCode, data.providerErrorType].filter((value) => typeof value === "string"),
    text: [error?.message, data.message, typeof data.error === "string" ? data.error : data.error?.message, typeof error === "string" ? error : ""].filter((value) => typeof value === "string" && value).join(" \n "),
  };
};

/**
 * What kind of hold an error earns: "quota", "signed_out", or null for anything else. A content
 * filter is never either, and a rate limit is always "quota", whatever else its words say.
 */
export function holdKindOf(error, provider) {
  if (!error || isContentFilterError(error)) return null;
  const { status, codes, text } = fieldsOf(error);
  // A charge for extra usage can be refused while the Claude subscription has room.
  // Gateways sometimes forward only the text of that failure, including "usage limit".
  if (provider === "claude" && (status === 402 || codes.some(code => /^(billing_error|credits_required)$/.test(code)) ||
    /billing_error|credits_required|out of (?:extra usage|credits)|credit balance is too low|extra usage (?:limit|is disabled)/i.test(text))) return null;
  if (status === 429 || codes.some((code) => QUOTA_CODES.test(code)) || QUOTA_WORDS.test(text)) return "quota";
  if (status === 401 || codes.some((code) => SIGNED_OUT_CODES.test(code)) || SIGNED_OUT_WORDS.test(text)) return "signed_out";
  return null;
}

// ── The ledger ──────────────────────────────────────────────────────────────────────────────────

/** The ledger key: a quota holds one model of a provider, a sign-out the whole provider. */
export const holdKey = (kind, choice) => (kind === "signed_out" ? "provider:" + (choice?.provider ?? "") : "model:" + (choice?.provider ?? "") + "/" + (choice?.model ?? ""));

const validEntry = (entry) =>
  entry && typeof entry === "object" && (entry.kind === "quota" || entry.kind === "signed_out") &&
  typeof entry.key === "string" && Number.isFinite(entry.since) && Number.isFinite(entry.until) &&
  typeof entry.provider === "string";

/**
 * The holds on this computer, kept in one file. `now` is a clock, for tests. Nothing here throws on
 * a damaged file: it starts empty and writes a good one the next time something changes.
 */
export class ModelHolds {
  constructor(file, { now = Date.now, onChange } = {}) {
    this.file = file;
    this.now = now;
    this.onChange = onChange;
    this.entries = new Map();
    this.load();
  }

  load() {
    this.entries.clear();
    if (!this.file || !existsSync(this.file)) return;
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8"));
      for (const entry of Array.isArray(saved?.holds) ? saved.holds : []) {
        if (!validEntry(entry)) continue;
        // Older versions persisted six hours for every Claude 429, including billing errors.
        if (entry.provider === "claude" && entry.kind === "quota" && !entry.resetAt) {
          entry.until = Math.min(entry.until, entry.since + CLAUDE_BACKOFF_MS);
        }
        this.entries.set(entry.key, entry);
      }
    } catch {
      // A damaged ledger is the same as an empty one.
    }
    this.prune();
  }

  save() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeAtomic(this.file, JSON.stringify({ version: 1, holds: [...this.entries.values()] }, null, 2) + "\n");
    this.onChange?.();
  }

  prune() {
    const now = this.now();
    let changed = false;
    for (const [key, entry] of this.entries) {
      // A quota hold is over when it ends; a sign-out's is remembered a while longer, to see a repeat.
      const keep = entry.kind === "quota" ? entry.until > now : entry.until + FORGET_AFTER_MS > now;
      if (!keep) {
        this.entries.delete(key);
        changed = true;
      }
    }
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = [...this.entries.values()].sort((a, b) => a.since - b.since)[0];
      this.entries.delete(oldest.key);
      changed = true;
    }
    return changed;
  }

  /**
   * Records that `choice` failed with a hold of `kind`. A sign-out
   * holds 24 hours, or 30 days when the provider was signed out before and nothing worked since.
   * Returns the entry.
   */
  record(kind, choice, { reason, resetAt } = {}) {
    if ((kind !== "quota" && kind !== "signed_out") || !choice?.provider) return null;
    this.prune();
    const now = this.now();
    const key = holdKey(kind, choice);
    const before = this.entries.get(key);
    let entry;
    if (kind === "quota") {
      entry = { kind, key, provider: choice.provider, model: choice.model, since: now, until: now + QUOTA_HOLD_MS, strikes: (before?.strikes ?? 0) + 1 };
      if (choice.provider === "claude") {
        if (Number.isFinite(resetAt) && resetAt > now) entry.until = entry.resetAt = resetAt;
        else entry.until = now + CLAUDE_BACKOFF_MS;
      }
    } else {
      const repeat = !!before;
      entry = { kind, key, provider: choice.provider, since: now, until: now + (repeat ? SIGNED_OUT_STRETCH_MS : SIGNED_OUT_HOLD_MS), strikes: (before?.strikes ?? 0) + 1, ...(repeat && { stretched: true }) };
    }
    if (reason) entry.reason = String(reason).slice(0, 300);
    this.entries.set(key, entry);
    this.save();
    return entry;
  }

  /** The active hold on `choice`, its provider's sign-out first, or null. */
  heldFor(choice) {
    if (!choice?.provider) return null;
    const now = this.now();
    for (const key of [holdKey("signed_out", choice), holdKey("quota", choice)]) {
      const entry = this.entries.get(key);
      if (entry && entry.until > now) return entry;
    }
    return null;
  }

  /** Every active hold, soonest to end first. */
  list() {
    if (this.prune()) this.save();
    const now = this.now();
    return [...this.entries.values()].filter((entry) => entry.until > now).sort((a, b) => a.until - b.until).map((entry) => ({ ...entry }));
  }

  /** A turn on `choice` went well: its model's quota hold and its provider's sign-out are over. */
  succeeded(choice) {
    if (!choice?.provider) return false;
    let changed = false;
    for (const key of [holdKey("signed_out", choice), holdKey("quota", choice)]) changed = this.entries.delete(key) || changed;
    if (changed) this.save();
    return changed;
  }

  /** The person signed in to `provider` again: its sign-out hold, and the memory of it, are gone. */
  signedIn(provider) {
    return this.entries.delete("provider:" + provider) ? (this.save(), true) : false;
  }

  /**
   * Clears active quota holds for `provider` (for example after redeeming a banked reset),
   * leaving sign-out holds and other providers' holds intact.
   */
  clearProviderQuota(provider) {
    if (!provider) return false;
    let changed = false;
    for (const [key, entry] of [...this.entries]) {
      if (entry.kind === "quota" && entry.provider === provider) {
        this.entries.delete(key);
        changed = true;
      }
    }
    if (changed) this.save();
    return changed;
  }

  /** Clears one hold by its key (Settings, the phone, `botkins models holds --clear`). */
  clear(key) {
    if (!this.entries.has(key)) throw new Error("There is no hold " + key + ".");
    this.entries.delete(key);
    this.save();
    return this.list();
  }
}

// ── Recent health ───────────────────────────────────────────────────────────────────────────────

/** How many recent outcomes a model keeps, and for how long, to tell its error rate. */
export const HEALTH_WINDOW = 20;
export const HEALTH_MAX_AGE_MS = 30 * 60 * 1000;
/** A model is unhealthy at this error rate or more, over at least HEALTH_MIN_SAMPLES recent outcomes. */
export const HEALTH_ERROR_RATE = 0.5;
export const HEALTH_MIN_SAMPLES = 3;

/**
 * Whether a failed turn or leg says something about its model's health. A stop, a content filter, a request too large
 * to send and a turn that was superseded say nothing about the model, so they never count.
 */
export function healthFailure(error) {
  if (!error || isContentFilterError(error) || isRequestTooLarge(error)) return false;
  const { codes, text } = fieldsOf(error);
  if (codes.some((code) => /^(?:abort(?:ed)?|stopped|cancell?ed)$/i.test(code))) return false;
  return !/\b(?:aborted|was stopped|cancell?ed by the user)\b/i.test(text);
}

/**
 * Whether an error says the request was too large to send (HTTP 413, a request_too_large code, or the words). The
 * same test the Workspace uses to shrink and retry a turn (workspace.mjs isPayloadTooLargeError).
 */
export function isRequestTooLarge(error) {
  if (!error) return false;
  const status = error?.status ?? error?.statusCode ?? error?.data?.status ?? error?.data?.statusCode;
  if (status === 413 || String(status) === "413") return true;
  const code = String(error?.code ?? error?.type ?? error?.data?.code ?? error?.data?.errorType ?? "");
  if (/request_too_large|payload_too_large|entity_too_large/i.test(code)) return true;
  const text = [error?.message, error?.data?.message, error?.data?.error].filter((v) => typeof v === "string").join(" ");
  if (!text) return false;
  return /\b413\b/.test(text) || /request entity too large|payload too large|content too large|request_too_large|the request is too large/i.test(text);
}

/**
 * Recent outcomes per model (`provider/model`), in memory only: a sliding window of the last HEALTH_WINDOW turns and
 * router legs that ran on it, none older than HEALTH_MAX_AGE_MS. It sits beside ModelHolds: a hold says a model
 * can't answer at all (quota, sign-out); health says it has been failing lately (errors, timeouts, broken replies).
 * Botkins Router reads `unhealthy()` before it issues a plan. `now` is a clock, for tests.
 */
export class ModelHealth {
  constructor({ now = Date.now, window = HEALTH_WINDOW, maxAgeMs = HEALTH_MAX_AGE_MS, errorRate = HEALTH_ERROR_RATE, minSamples = HEALTH_MIN_SAMPLES } = {}) {
    Object.assign(this, { now, window, maxAgeMs, errorRate, minSamples });
    this.outcomes = new Map();
  }
  key(choice) {
    return choice?.provider && choice?.model ? choice.provider + "/" + choice.model : null;
  }
  /** Records one outcome of a turn or leg on `choice`: `ok` true for a good answer, false for a failure. */
  record(choice, ok) {
    const key = this.key(choice);
    if (!key) return;
    const list = this.outcomes.get(key) ?? [];
    list.push({ at: this.now(), ok: !!ok });
    if (list.length > this.window) list.splice(0, list.length - this.window);
    this.outcomes.set(key, list);
    if (this.outcomes.size > MAX_ENTRIES) this.outcomes.delete(this.outcomes.keys().next().value);
  }
  /** `{ samples, failures, rate }` over the recent window (rate 0 with no samples). */
  stats(choice) {
    const key = this.key(choice);
    const since = this.now() - this.maxAgeMs;
    const list = (key && this.outcomes.get(key)?.filter((o) => o.at >= since)) || [];
    const failures = list.filter((o) => !o.ok).length;
    return { samples: list.length, failures, rate: list.length ? failures / list.length : 0 };
  }
  /** Why `choice` is unhealthy (`{ reason: "error-rate", rate, samples }`), or null when it is fine or too new to say. */
  unhealthy(choice) {
    const s = this.stats(choice);
    return s.samples >= this.minSamples && s.rate >= this.errorRate ? { reason: "error-rate", rate: Math.round(s.rate * 100) / 100, samples: s.samples } : null;
  }
}

// ── The backup ──────────────────────────────────────────────────────────────────────────────────

/** Same model on the same provider. */
export const sameChoice = (a, b) => !!a && !!b && a.model === b.model && (a.provider ?? "") === (b.provider ?? "");

/**
 * The backup's selection: its model, provider and source, with only the thinking level and fast mode
 * that its own catalog entry offers. The first model's own levels are never carried over unchecked.
 */
export function normalizeBackup(backup, offered, { reasoningEffort, fastMode } = {}) {
  const wantEffort = backup.reasoningEffort ?? reasoningEffort;
  const wantFast = backup.fastMode ?? fastMode;
  return {
    model: backup.model,
    ...((offered?.provider ?? backup.provider) && { provider: offered?.provider ?? backup.provider }),
    ...((offered?.source ?? backup.source) && { source: offered?.source ?? backup.source }),
    ...(wantEffort && Array.isArray(offered?.efforts) && offered.efforts.includes(wantEffort) && { reasoningEffort: wantEffort }),
    ...(wantFast && wantFast !== "off" && offered?.fastModes?.[wantFast] && { fastMode: wantFast }),
  };
}

const IMAGE = /\.(?:png|jpe?g|gif|webp|bmp|heic|heif|tiff?)$/i;
/** Whether a turn's attachments hold a picture. */
export const hasImages = (attachments) =>
  Array.isArray(attachments) && attachments.some((a) => a && a.kind !== "directory" && (String(a.mime ?? a.type ?? "").startsWith("image/") || IMAGE.test(String(a.path ?? a.name ?? ""))));

/**
 * What the turn really uses, from what it is offered: `tools` (the turn's own tool names),
 * `mcpServers` (names of the servers it has), `files` (a folder to work in), `images`.
 */
export function turnNeeds({ tools = [], mcpServers = [], files = true, images = false } = {}) {
  const names = tools.map((tool) => (typeof tool === "string" ? tool : tool?.name)).filter(Boolean);
  return {
    tools: names.length > 0 || mcpServers.length > 0,
    browser: names.some((name) => /^browser_/.test(name)),
    computer: names.some((name) => /^computer_/.test(name)),
    mcpServers: [...new Set(mcpServers)],
    files: !!files,
    images: !!images,
  };
}

/**
 * Whether `offered` (the backup's catalog entry) on `runner` (the provider that runs it) can do what
 * `needs` says the turn uses. Only what the turn uses is compared: tools it isn't given don't count.
 * Capability a provider doesn't state is taken as there; one it states as missing refuses.
 * Returns { ok: true } or { ok: false, missing: [words], message }.
 */
export function capabilityParity(needs, offered, runner = {}) {
  const missing = [];
  const caps = runner.capabilities ?? {};
  const name = offered?.name ?? offered?.id ?? "The backup model";
  if (!offered?.available) missing.push("it isn't available in your account");
  if (needs.tools && offered?.tools === false) missing.push("tool calls");
  if (needs.files && caps.files === false) missing.push("this chat's files");
  if (needs.mcpServers?.length && (caps.mcp === false || offered?.tools === false)) missing.push("the MCP servers " + needs.mcpServers.join(", "));
  if (needs.browser && (caps.tools === false || offered?.tools === false)) missing.push("browser control");
  if (needs.computer && (caps.tools === false || offered?.tools === false)) missing.push("computer control");
  if (needs.images && offered?.vision === false) missing.push("pictures");
  if (!missing.length) return { ok: true, missing };
  return { ok: false, missing, message: name + " can't stand in: this turn needs " + joinWords(missing) + "." };
}

function joinWords(words) {
  return words.length < 2 ? words.join("") : words.slice(0, -1).join(", ") + " and " + words.at(-1);
}

/** When a hold ends, in words for a chat line ("in 6 hours", "on Dec 12"). */
export function holdEnds(until, now = Date.now()) {
  const left = until - now;
  if (left <= 0) return "now";
  if (left <= CLAUDE_BACKOFF_MS) return "within a minute";
  const hours = Math.round(left / HOUR);
  if (hours < 1) return "within the hour";
  if (hours < 48) return "in " + hours + (hours === 1 ? " hour" : " hours");
  return "on " + new Date(until).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
