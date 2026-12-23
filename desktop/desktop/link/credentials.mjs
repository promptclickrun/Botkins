// Credentials: secrets a phone can save or point at, and a bot can use, without the phone (or a
// chat) ever seeing the value.
//
// Two kinds of entry share one list:
//   vault   the value is kept here, encrypted, in <dir>/credentials.json
//   linked  the value stays in a password manager (1Password, Bitwarden, Proton Pass) and is read
//           from it each time it is used
// A phone sees the list (names and a "Work / GitHub / token" line) and never a value. To use one it
// puts { "$credential": id } where the value belongs in a call; LinkHost swaps the value in on the
// computer (see resolve()).
//
// The vault file is written whole, atomically, readable only by the person (0600). Each value is
// AES-256-GCM under one random data key. The data key is wrapped with the same optional
// protect/reveal pair the link uses for its own key (the desktop passes its system keychain).
// Without them it sits in the file, which is fine for development only. When a wrapped key can't
// be opened in this run the vault is locked: the list still shows, nothing can be read or changed,
// and the file is left exactly as it is.
import { createCipheriv, createDecipheriv } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { b64u, random, unb64u } from "./crypto.mjs";
import { extractSiteList, siteMatchScore } from "./domain-match.mjs";
import { drivers } from "./managers.mjs";
import { PROTON_CALLS, ProtonSetup } from "./proton-setup.mjs";
import { generateTotp, parseTotpSpec } from "./totp.mjs";
import { Failure, searchDirs } from "./tools.mjs";

const KINDS = ["api-key", "login", "note", "totp", "payment-card", "id-card"];
const STRUCTURED_KINDS = new Set(["payment-card", "id-card"]);
const MANAGER_IDS = new Set(["onepassword", "bitwarden", "protonpass"]);
const READY_MANAGER_STATES = new Set(["ready", "expiring"]);
const DIRECT_ID_PART = /^[A-Za-z0-9_-]{1,300}$/;
const MAX_ENTRIES = 300;
const MAX_VALUE = 16_000;
const MAX_READ = 64 * 1024;
const STATUS_TTL = 10_000;
const LOCKED = "The saved credentials are locked on this computer.";

function validManagerToken(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !value.startsWith("-") && !/[\x00-\x1f\x7f]/.test(value);
}

/** Build a canonical credentialId pointing directly at an item inside a connected password manager vault. */
export function makeManagerCredentialId(manager, vaultId, itemId) {
  if (!MANAGER_IDS.has(manager) || !validManagerToken(vaultId) || !validManagerToken(itemId)) {
    throw new Failure("That password manager item isn't valid.");
  }
  return `mgr:${manager}:${b64u(Buffer.from(vaultId, "utf8"))}:${b64u(Buffer.from(itemId, "utf8"))}`;
}

/** Parse a direct password manager credentialId created by makeManagerCredentialId(). Returns null for vault/linked IDs. */
export function parseManagerCredentialId(id) {
  if (typeof id !== "string" || !id.startsWith("mgr:")) return null;
  const parts = id.split(":");
  if (parts.length !== 4) return null;
  const [, manager, vaultB64, itemB64] = parts;
  if (!MANAGER_IDS.has(manager) || !DIRECT_ID_PART.test(vaultB64) || !DIRECT_ID_PART.test(itemB64)) return null;
  try {
    const vaultId = unb64u(vaultB64).toString("utf8");
    const itemId = unb64u(itemB64).toString("utf8");
    if (!validManagerToken(vaultId) || !validManagerToken(itemId)) return null;
    // Enforce canonical encoding so one item cannot have two distinct standing-grant keys.
    if (b64u(Buffer.from(vaultId, "utf8")) !== vaultB64 || b64u(Buffer.from(itemId, "utf8")) !== itemB64) return null;
    return { manager, vaultId, itemId };
  } catch {
    return null;
  }
}

/**
 * Schema for structured multi-field credential kinds (`payment-card`, `id-card`).
 * `secretFields` are encrypted per-field in `entry.sealedFields` (AES-256-GCM with AAD `${id}:field:${key}`)
 * and never returned in `list()` or `findForSite()`.
 * `metaFields` are non-secret display/discovery attributes kept on `entry.card` / `entry.idCard`
 * (e.g. brand, cardType, last4, expiryMonth, expiryYear, cardholderName, billingZip, idType, issuer, country, expiryDate, holderName).
 */
export const PAYMENT_CARD_TYPES = ["credit", "debit", "prepaid", "other"];
export const ID_CARD_TYPES = ["drivers-license", "state-id", "passport", "national-id", "other"];
export const PAYMENT_CARD_FIELDS = {
  secret: ["number", "cvv", "pin"],
  // Publicly displayable metadata (never PAN, CVV, or PIN).
  meta: ["cardType", "brand", "cardholderName", "expiryMonth", "expiryYear", "billingZip", "billingAddress", "last4"],
  // All logical field sources bots and secure inputs may reference on a payment-card entry.
  all: ["number", "cvv", "pin", "cardholderName", "expiryMonth", "expiryYear", "expiry", "billingZip", "billingAddress", "brand", "cardType", "last4"],
};
export const ID_CARD_FIELDS = {
  secret: ["number", "documentNumber"],
  // Publicly displayable metadata (never full ID/license/passport number).
  meta: ["idType", "holderName", "issuer", "state", "country", "issueDate", "expiryDate", "dateOfBirth", "address", "last4"],
  // All logical field sources bots and secure inputs may reference on an id-card entry.
  all: ["number", "documentNumber", "idType", "holderName", "issuer", "state", "country", "issueDate", "expiryDate", "dateOfBirth", "address", "last4"],
};

const PUBLIC = ["id", "name", "kind", "username", "website", "aliases", "notes", "source", "reference", "copied", "copiedFrom", "hasTotp", "card", "idCard", "fields", "createdAt", "updatedAt"];

class Vault {
  constructor(dir, { protect, reveal } = {}) {
    Object.assign(this, { dir, file: join(dir, "credentials.json"), protect, reveal, entries: [], key: null, locked: null });
    this.load();
  }
  load() {
    let text;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      // No file yet is a new vault. A file that can't be read is left alone.
      if (error.code === "ENOENT") this.key = random(32);
      else this.locked = "The saved credentials can't be read.";
      return;
    }
    let saved;
    try {
      saved = JSON.parse(text);
      if (saved?.version !== 1 || typeof saved.key !== "string" || !Array.isArray(saved.entries)) throw new Error("damaged");
    } catch {
      this.locked = LOCKED;
      return;
    }
    // The list is shown even when the key can't be opened: only reading and changing need it.
    this.entries = saved.entries.filter((entry) => entry && typeof entry.id === "string" && typeof entry.name === "string");
    this.proton = saved.proton;
    try {
      if (saved.wrapped && !this.reveal) throw new Error("locked");
      const key = unb64u(saved.wrapped ? this.reveal(saved.key) : saved.key);
      if (key.length !== 32) throw new Error("damaged");
      this.key = key;
    } catch {
      this.locked = LOCKED;
    }
  }
  /** Writes the vault. Throws when it is locked, so a vault that couldn't be opened is never overwritten. */
  persist() {
    if (this.locked) throw new Failure(LOCKED);
    let key;
    try {
      key = this.protect ? this.protect(b64u(this.key)) : b64u(this.key);
    } catch {
      throw new Failure("The computer's keychain didn't answer, so nothing was saved.");
    }
    const body = { version: 1, key, ...(this.protect && { wrapped: true }), entries: this.entries, proton: this.proton };
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(this.file + ".tmp", JSON.stringify(body, null, 1), { mode: 0o600 });
    renameSync(this.file + ".tmp", this.file);
  }
  /** The value as stored: nonce, ciphertext and tag. The entry's id is bound in, so a value can't be moved to another entry. */
  seal(id, value) {
    const nonce = random(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(Buffer.from(id, "utf8"));
    const sealed = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return b64u(Buffer.concat([nonce, sealed, cipher.getAuthTag()]));
  }
  open(entry, field = "secret", aadSuffix = "") {
    if (!this.key) throw new Failure(LOCKED);
    const cipherText = typeof field === "string" ? entry?.[field] : null;
    return this.openCiphertext(entry?.id, cipherText, aadSuffix);
  }
  openCiphertext(id, cipherText, aadSuffix = "") {
    if (!this.key) throw new Failure(LOCKED);
    if (typeof cipherText !== "string" || !cipherText) throw new Failure("The saved value can't be opened.");
    let bytes;
    let plain;
    try {
      bytes = unb64u(cipherText);
      const decipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12), { authTagLength: 16 });
      decipher.setAAD(Buffer.from(String(id) + aadSuffix, "utf8"));
      decipher.setAuthTag(bytes.subarray(bytes.length - 16));
      plain = Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]);
      return plain.toString("utf8");
    } catch {
      throw new Failure("The saved value can't be opened.");
    } finally {
      if (plain) plain.fill(0);
      if (bytes) bytes.fill(0);
    }
  }
}

/** Detect common card network from digits only (for display metadata; never stores PAN). */
export function detectCardBrand(digits) {
  if (/^4\d{12}(\d{3})?(\d{3})?$/.test(digits)) return "Visa";
  if (/^(5[1-5]\d{14}|2(2[2-9]\d|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)\d{12})$/.test(digits)) return "Mastercard";
  if (/^3[47]\d{13}$/.test(digits)) return "American Express";
  if (/^(6011\d{12}|65\d{14}|64[4-9]\d{13})$/.test(digits)) return "Discover";
  if (/^35(2[89]|[3-8]\d)\d{12}$/.test(digits)) return "JCB";
  if (/^3(0[0-5]|[68]\d)\d{11}$/.test(digits)) return "Diners Club";
  return undefined;
}

/** Last 4 visible characters for display (digits for cards, alphanumeric tail for IDs). */
function tailLast4(raw, digitsOnly = false) {
  const s = digitsOnly ? String(raw ?? "").replace(/\D+/g, "") : String(raw ?? "").replace(/[^A-Za-z0-9]+/g, "");
  return s.length >= 4 ? s.slice(-4) : undefined;
}

function cleanMetaText(value, limit, label) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.trim().length > limit) throw new Failure("Use up to " + limit + " characters for the " + label + ".");
  return value.trim();
}

function cleanMonth(value) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const s = String(value).trim();
  const n = Number(s);
  if (!/^\d{1,2}$/.test(s) || !Number.isInteger(n) || n < 1 || n > 12) throw new Failure("Enter an expiry month between 01 and 12.");
  return String(n).padStart(2, "0");
}

function cleanYear(value) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const s = String(value).trim();
  if (/^\d{2}$/.test(s)) return "20" + s;
  if (/^\d{4}$/.test(s)) return s;
  throw new Failure("Enter a 2- or 4-digit expiry year.");
}

function cleanIsoDate(value, label) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const s = String(value).trim();
  if (s.length > 32) throw new Failure("Use up to 32 characters for the " + label + ".");
  return s;
}

/** Which logical field names are available on a vault entry (safe metadata for bots & UI). */
export function availableFieldsOf(entry) {
  if (!entry) return [];
  const out = [];
  if (entry.kind === "payment-card") {
    const sealed = entry.sealedFields ?? {};
    const meta = entry.card ?? {};
    if (sealed.number || entry.secret) out.push("number");
    if (sealed.cvv) out.push("cvv");
    if (sealed.pin) out.push("pin");
    if (meta.cardholderName) out.push("cardholderName");
    if (meta.expiryMonth) out.push("expiryMonth");
    if (meta.expiryYear) out.push("expiryYear");
    if (meta.expiryMonth && meta.expiryYear) out.push("expiry");
    if (meta.billingZip) out.push("billingZip");
    if (meta.billingAddress) out.push("billingAddress");
    if (meta.brand) out.push("brand");
    if (meta.cardType) out.push("cardType");
    if (meta.last4) out.push("last4");
    return out;
  }
  if (entry.kind === "id-card") {
    const sealed = entry.sealedFields ?? {};
    const meta = entry.idCard ?? {};
    if (sealed.number || entry.secret) out.push("number");
    if (sealed.documentNumber) out.push("documentNumber");
    if (meta.idType) out.push("idType");
    if (meta.holderName) out.push("holderName");
    if (meta.issuer) out.push("issuer");
    if (meta.state) out.push("state");
    if (meta.country) out.push("country");
    if (meta.issueDate) out.push("issueDate");
    if (meta.expiryDate) out.push("expiryDate");
    if (meta.dateOfBirth) out.push("dateOfBirth");
    if (meta.address) out.push("address");
    if (meta.last4) out.push("last4");
    return out;
  }
  return out;
}

/** An optional text field: absent keeps what there is, empty clears it. */
function optional(input, key, before, limit, label) {
  const value = input[key];
  if (value === undefined) return before;
  if (value === null || value === "") return undefined;
  if (typeof value !== "string" || value.trim().length > limit) throw new Failure("Use up to " + limit + " characters for the " + label + ".");
  return value.trim();
}

// A reference is { "$credential": id }, optionally with `field` (for multi-field payment-card /
// id-card entries, e.g. "number", "cvv", "expiry", "cardholderName") and/or `prefix` (a scheme
// word and a space put in front of the value, as an Authorization header needs ("Bearer ")).
const PREFIX = /^[A-Za-z][A-Za-z0-9-]{0,19} $/;
const REF_FIELD_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
/** Anything that claims to be a reference, whether or not it is shaped right. */
const claimsRef = (value) => isPlain(value) && Object.hasOwn(value, "$credential");
const isRef = (value) => {
  if (!claimsRef(value) || typeof value.$credential !== "string") return false;
  const keys = Object.keys(value);
  if (keys.some((k) => k !== "$credential" && k !== "prefix" && k !== "field")) return false;
  if (Object.hasOwn(value, "prefix") && (typeof value.prefix !== "string" || !PREFIX.test(value.prefix))) return false;
  if (Object.hasOwn(value, "field") && (typeof value.field !== "string" || !REF_FIELD_RE.test(value.field))) return false;
  return true;
};
/** The value as the call gets it. A prefix isn't repeated when the saved value already starts with that scheme. */
const filled = (ref, value) => (ref.prefix && !value.toLowerCase().startsWith(ref.prefix.toLowerCase()) ? ref.prefix + value : value);
const MAX_DEPTH = 64;
const MIN_SCRUB = 6; // shorter values are not searched for in answers
const NOT_THERE = "A credential can't be used there.";

/**
 * Where a call may carry a reference, as [path into the arguments, whether a prefix is honored].
 * These are the only places, and each takes a value one level down at most:
 *   respond                 the answer's `value`, and the values directly in its `content`
 *   saveMcpServer           the values directly in `env` and `headers` (a prefix too), and `oauth.clientSecret`
 *   connectProviderService  the `key` (a prefix too)
 *   providerUseToken        the token itself (the second argument)
 *   link.voice.key          the key itself (the second argument)
 */
function places(method, args) {
  const found = [];
  const each = (path, object, prefix) => {
    if (isPlain(object)) for (const key of Object.keys(object)) if (key !== "__proto__") found.push([[...path, key], prefix]);
  };
  if (method === "respond" && isPlain(args[1])) {
    found.push([[1, "value"], false]);
    each([1, "content"], args[1].content, false);
  } else if (method === "saveMcpServer" && isPlain(args[0])) {
    each([0, "env"], args[0].env, false);
    each([0, "headers"], args[0].headers, true);
    if (isPlain(args[0].oauth)) found.push([[0, "oauth", "clientSecret"], false]);
  } else if (method === "connectProviderService" && isPlain(args[2])) found.push([[2, "key"], true]);
  else if (method === "link.voice.key" || method === "providerUseToken") found.push([[1], false]);
  // A plugin's settings (docs/plugins.md): each value of "plugins.configure", and of "plugins.install"'s `config`.
  else if (method === "plugins.configure") each([1], args[1], false);
  else if (method === "plugins.install" && isPlain(args[1])) each([1, "config"], args[1].config, false);
  return found;
}
const at = (root, path) => path.reduce((value, key) => (value !== null && typeof value === "object" && Object.hasOwn(value, key) ? value[key] : undefined), root);

const SCRUB_CACHE_MAX = 16;
const SCRUB_REGEX_MAX_CHARS = 200_000;
const REGEX_META = /[.*+?^${}()|[\]\\]/g;
const escapeRegex = (s) => s.replace(REGEX_META, "\\$&");
const IDENTITY_SCRUBBER = { id: 0, replace: (text) => text, streamCut: (text) => text.length };
let nextScrubberId = 1;
// Small MRU cache keyed by the exact sequence of secret strings (handles both reused arrays and fresh copies).
const scrubberCache = [];

/** How a secret may be written when it is echoed: as it is, inside JSON, URL-encoded, and base64-encoded. Longest first. */
function forms(secrets) {
  const out = new Set();
  for (const secret of secrets) {
    // A very short value would blank out unrelated text (ids, words), and hides nothing worth hiding.
    if (typeof secret !== "string" || secret.length < MIN_SCRUB) continue;
    out.add(secret);
    out.add(JSON.stringify(secret).slice(1, -1));
    out.add(encodeURIComponent(secret));
    const buf = Buffer.from(secret, "utf8");
    try {
      out.add(buf.toString("base64"));
      out.add(buf.toString("base64url"));
    } finally {
      buf.fill(0);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Compiles one matcher for all encoded forms of `secrets`: a single regex pass per string in the common case. */
function buildReplacer(list) {
  if (!list.length) return null;
  const minLen = list[list.length - 1].length;
  const patterns = [];
  let chunk = [];
  let chunkLen = 0;
  for (const form of list) {
    const escaped = escapeRegex(form);
    if (chunk.length && chunkLen + escaped.length + 1 > SCRUB_REGEX_MAX_CHARS) {
      patterns.push(chunk.join("|"));
      chunk = [];
      chunkLen = 0;
    }
    chunk.push(escaped);
    chunkLen += escaped.length + 1;
  }
  if (chunk.length) patterns.push(chunk.join("|"));
  try {
    const regexes = patterns.map((p) => new RegExp(p, "g"));
    if (regexes.length === 1) {
      const re = regexes[0];
      return (text) => (text.length < minLen ? text : text.replace(re, "•••"));
    }
    return (text) => {
      if (text.length < minLen) return text;
      let out = text;
      for (const re of regexes) out = out.replace(re, "•••");
      return out;
    };
  } catch {
    return (text) => (text.length < minLen ? text : list.reduce((acc, form) => acc.split(form).join("•••"), text));
  }
}

function sameItems(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * First character that could still start a secret completed by the next chunk.
 * Check only proper prefixes, using the exact same encoded forms as replace().
 */
function streamCut(text, encoded) {
  let cut = text.length;
  for (const form of encoded) {
    const from = Math.max(0, text.length - form.length + 1);
    if (from >= cut) break; // longest forms first
    for (let i = text.indexOf(form[0], from); i >= 0 && i < cut; i = text.indexOf(form[0], i + 1)) {
      if (form.startsWith(text.slice(i))) {
        cut = i;
        break;
      }
    }
  }
  return cut;
}

/** Memoized `{ id, replace, streamCut }` matcher for a secret list. `id` changes whenever the secret set changes. */
export function scrubberFor(secrets) {
  const list = Array.isArray(secrets) ? secrets : secrets ? [...secrets] : [];
  if (!list.length) return IDENTITY_SCRUBBER;
  for (let i = 0; i < scrubberCache.length; i++) {
    const entry = scrubberCache[i];
    if (sameItems(entry.raw, list)) {
      if (i > 0) {
        scrubberCache.splice(i, 1);
        scrubberCache.unshift(entry);
      }
      return entry.scrubber;
    }
  }
  const encoded = forms(list);
  const replace = buildReplacer(encoded);
  const scrubber = replace ? { id: nextScrubberId++, replace, streamCut: (text) => streamCut(text, encoded) } : IDENTITY_SCRUBBER;
  scrubberCache.unshift({ raw: list.slice(), scrubber });
  if (scrubberCache.length > SCRUB_CACHE_MAX) scrubberCache.pop();
  return scrubber;
}

function scrubWith(value, replace, depth) {
  if (typeof value === "string") return replace(value);
  if (depth > MAX_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((inner) => scrubWith(inner, replace, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, scrubWith(inner, replace, depth + 1)]));
}

/** `value` with every secret in any of its strings replaced by "•••" (an answer or an error on its way to a phone). */
export function scrub(value, secrets, depth = 0) {
  if (typeof value === "string") return scrubberFor(secrets).replace(value);
  if (depth > MAX_DEPTH || value === null || typeof value !== "object") return value;
  const { replace } = scrubberFor(secrets);
  return scrubWith(value, replace, depth);
}

/** A saved record's own secret fields, when its value is JSON (a sign-in, a service account). */
const SECRET_FIELDS = ["accessToken", "refreshToken", "access_token", "refresh_token", "id_token", "idToken", "clientSecret", "client_secret", "private_key", "privateKey", "apiKey", "api_key", "token", "password", "secret"];
/** A saved value and the parts of it that are secret by themselves: a Bearer token without its scheme, a JSON record's fields. */
export function secretParts(value) {
  if (typeof value !== "string") return [];
  const out = [value];
  const bearer = /^Bearer\s+(\S+)$/i.exec(value.trim())?.[1];
  if (bearer) out.push(bearer);
  if (value.startsWith("{")) {
    try {
      const parsed = JSON.parse(value);
      out.push(...SECRET_FIELDS.map((field) => parsed?.[field]), parsed?.registration?.clientSecret, parsed?.registration?.client_secret);
    } catch {}
  }
  return out.filter((part) => typeof part === "string");
}
/** A card number as it is printed: its digits alone, and in groups with spaces or dashes. */
export function cardNumberForms(digits) {
  const groups = [digits.match(/.{1,4}/g) ?? []];
  if (digits.length === 15) groups.push([digits.slice(0, 4), digits.slice(4, 10), digits.slice(10)]);
  return [...new Set([digits, ...groups.flatMap((group) => [group.join(" "), group.join("-")])])];
}
// What a saved login may be that ordinary text holds too: one plain word of up to 15 letters, up to
// 7 digits, or one character repeated. Hiding it would blank out that text. Under MIN_SCRUB nothing is hidden.
const ORDINARY = /^(?:[A-Za-z]?[a-z]{0,14}|[A-Z]{0,15}|\d{0,7}|(.)\1*)$/s;
const MAX_USED = 200;
const ONE_TIME_CODE = /^\s*\d{6,10}\s*$/; // a manager gave the code, not its seed: it is gone in seconds

export class Credentials {
  /**
   * @param options.dir         Folder for credentials.json.
   * @param options.protect / options.reveal  Wrap the data key (a keychain).
   * @param options.searchPath  Folders to find the password managers' tools in (a test passes its own).
   * @param options.platform    Pretend to be another system (a test of the Windows .cmd message uses it).
   * @param options.onChange    Called after anything a phone shows has changed.
   */
  constructor({ dir, protect, reveal, searchPath, now = Date.now, platform, onChange = () => {}, onProtonFinished, protonOptions, protonDemo }) {
    this.vault = new Vault(dir, { protect, reveal });
    this.now = now;
    this.onChange = onChange;
    this.drivers = new Map(drivers({ dirs: searchDirs(searchPath), now, platform, proton: (ctx) => {
      this.proton = new ProtonSetup({
        dir: join(dir, "proton-pass"), ctx,
        record: (secret) => secret ? JSON.parse(this.vault.open({ id: "proton-pass-agent", secret: this.vault.proton.secret })) : this.vault.proton,
        update: (record, data) => {
          const before = this.vault.proton;
          this.vault.proton = { ...record, ...(data && { secret: this.vault.seal("proton-pass-agent", JSON.stringify(data)) }) };
          try {
            this.vault.persist();
          } catch (error) {
            this.vault.proton = before;
            throw error;
          }
        },
        writable: () => this.writable(),
        linked: () => this.vault.entries.filter((entry) => entry.source === "protonpass").map((entry) => entry.ref?.vaultId),
        changed: () => this.onChange(),
        finished: onProtonFinished,
        ...protonOptions,
      });
      return protonDemo ?? this.proton;
    } }).map((driver) => [driver.id, driver]));
    this.statuses = null;
    this.used = new Set(); // values read from a password manager since Botkins opened: in memory only
    this.hidden = null;
  }

  protonPass(method, input) {
    const index = PROTON_CALLS.indexOf(method);
    if (index < 0) throw new Failure("That Proton Pass action isn't supported.");
    const action = ["plan", "install", "start", "read", "input", "cancel", "disconnect"][index];
    return this.guard(this.drivers.get("protonpass"), () => this.proton[action](input));
  }

  get locked() {
    return !!this.vault.locked;
  }
  /** What every phone sees: no values, and no ids inside a password manager. */
  list() {
    return this.vault.entries.map((entry) => {
      const out = Object.fromEntries(PUBLIC.filter((key) => entry[key] !== undefined).map((key) => [key, entry[key]]));
      if (entry.totpSecret || entry.kind === "totp" || entry.ref?.totp || entry.ref?.fieldId === "totp") out.hasTotp = true;
      if (STRUCTURED_KINDS.has(entry.kind)) out.fields = availableFieldsOf(entry);
      return out;
    });
  }
  find(id) {
    const entry = this.vault.entries.find((e) => e.id === id);
    if (!entry) throw new Failure("That credential no longer exists.");
    return entry;
  }
  writable() {
    // Read on a phone and in the app's own window alike, so it names the app, not "your computer".
    if (this.vault.locked) throw new Failure(LOCKED + " Open Botkins on it to unlock them.");
  }
  /** Replaces the entries and writes them. A write that fails leaves the list as it was. */
  commit(entries) {
    const before = this.vault.entries;
    this.vault.entries = entries;
    try {
      this.vault.persist();
    } catch (error) {
      this.vault.entries = before;
      throw error;
    }
    this.onChange();
  }

  // ── Saving ────────────────────────────────────────────────────────────────────────────────

  /** Creates or changes a vault entry. `value: null` or no value keeps the saved one. Returns the id. */
  async save(input) {
    this.writable();
    if (!input || typeof input !== "object") throw new Failure("That credential can't be saved.");
    const before = input.id == null ? null : this.find(input.id);
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 80) throw new Failure("Give the credential a name of up to 80 characters.");
    const kind = input.kind ?? before?.kind ?? "api-key";
    if (!KINDS.includes(kind)) throw new Failure("That kind of credential isn't supported.");
    const { value } = input;
    const entry = {
      ...before,
      id: before?.id ?? "cred-" + b64u(random(9)),
      name,
      kind,
      source: before?.source ?? "vault",
      createdAt: before?.createdAt ?? this.now(),
      updatedAt: this.now(),
    };
    for (const [key, limit, label] of [["username", 200, "username"], ["website", 300, "website"], ["notes", 2000, "notes"]]) {
      const next = optional(input, key, before?.[key], limit, label);
      if (next === undefined) delete entry[key];
      else entry[key] = next;
    }
    if (input.aliases !== undefined) {
      const cleaned = extractSiteList(input.aliases).slice(0, 20).map((s) => s.slice(0, 300));
      if (cleaned.length) entry.aliases = cleaned;
      else delete entry.aliases;
    }
    if (input.totpSecret !== undefined) {
      if (before && before.source !== "vault") throw new Failure("A linked credential is read from its password manager. Change it there.");
      if (input.totpSecret === null || input.totpSecret === "") {
        delete entry.totpSecret;
      } else if (typeof input.totpSecret === "string") {
        try {
          parseTotpSpec(input.totpSecret);
        } catch (error) {
          throw new Failure(error.message || "Invalid TOTP secret.");
        }
        entry.totpSecret = this.vault.seal(entry.id + ":totp", input.totpSecret.trim());
      } else {
        throw new Failure("That TOTP secret can't be saved.");
      }
    }
    if (before && before.source !== "vault") {
      if (value != null || input.card !== undefined || input.idCard !== undefined || input.fields !== undefined) {
        throw new Failure("A linked credential is read from its password manager. Change it there.");
      }
    } else if (kind === "payment-card") {
      const prevMeta = before?.kind === "payment-card" ? (before.card ?? {}) : {};
      const prevSealed = before?.kind === "payment-card" ? { ...(before.sealedFields ?? {}) } : {};
      const cardIn = isPlain(input.card) ? input.card : {};
      const fieldsIn = isPlain(input.fields) ? input.fields : {};

      const cardTypeRaw = cardIn.cardType ?? fieldsIn.cardType;
      const cardType = cardTypeRaw === undefined ? (prevMeta.cardType ?? "credit") : (cardTypeRaw === null || cardTypeRaw === "" ? "credit" : String(cardTypeRaw).trim().toLowerCase());
      if (!PAYMENT_CARD_TYPES.includes(cardType)) throw new Failure("Card type must be credit, debit, prepaid, or other.");

      const nextMeta = { ...prevMeta, cardType };
      const applyMeta = (key, cleaned) => {
        if (cleaned === undefined) return;
        if (cleaned === null) delete nextMeta[key];
        else nextMeta[key] = cleaned;
      };
      applyMeta("brand", cleanMetaText(cardIn.brand ?? fieldsIn.brand, 40, "card brand"));
      applyMeta("cardholderName", cleanMetaText(cardIn.cardholderName ?? fieldsIn.cardholderName, 120, "cardholder name"));
      applyMeta("expiryMonth", cleanMonth(cardIn.expiryMonth ?? fieldsIn.expiryMonth));
      applyMeta("expiryYear", cleanYear(cardIn.expiryYear ?? fieldsIn.expiryYear));
      applyMeta("billingZip", cleanMetaText(cardIn.billingZip ?? fieldsIn.billingZip, 32, "billing ZIP / postal code"));
      applyMeta("billingAddress", cleanMetaText(cardIn.billingAddress ?? fieldsIn.billingAddress, 300, "billing address"));

      const rawNumber = fieldsIn.number ?? cardIn.number ?? (typeof value === "string" ? value : undefined);
      const rawCvv = fieldsIn.cvv ?? cardIn.cvv;
      const rawPin = fieldsIn.pin ?? cardIn.pin;

      if (typeof rawNumber === "string" && rawNumber.trim()) {
        const digits = rawNumber.replace(/[\s-]+/g, "");
        if (!/^\d{12,19}$/.test(digits)) throw new Failure("Enter a valid payment card number (12 to 19 digits).");
        prevSealed.number = this.vault.seal(entry.id + ":field:number", digits);
        entry.secret = this.vault.seal(entry.id, digits);
        nextMeta.last4 = digits.slice(-4);
        if (!nextMeta.brand) {
          const detected = detectCardBrand(digits);
          if (detected) nextMeta.brand = detected;
        }
      } else if (rawNumber != null && rawNumber !== "") {
        throw new Failure("That card number can't be saved.");
      } else if (!prevSealed.number && !before?.secret) {
        throw new Failure("Enter the card number to save.");
      }

      if (rawCvv === "" || rawCvv === null) {
        delete prevSealed.cvv;
      } else if (typeof rawCvv === "string" && rawCvv.trim()) {
        const cvvClean = rawCvv.trim();
        if (!/^\d{3,4}$/.test(cvvClean)) throw new Failure("Enter a 3- or 4-digit security code (CVV/CVC).");
        prevSealed.cvv = this.vault.seal(entry.id + ":field:cvv", cvvClean);
      } else if (rawCvv !== undefined) {
        throw new Failure("That security code can't be saved.");
      }

      if (rawPin === "" || rawPin === null) {
        delete prevSealed.pin;
      } else if (typeof rawPin === "string" && rawPin.trim()) {
        const pinClean = rawPin.trim();
        if (!/^\d{4,12}$/.test(pinClean)) throw new Failure("Enter a 4- to 12-digit card PIN.");
        prevSealed.pin = this.vault.seal(entry.id + ":field:pin", pinClean);
      } else if (rawPin !== undefined) {
        throw new Failure("That card PIN can't be saved.");
      }

      entry.card = nextMeta;
      entry.sealedFields = prevSealed;
      delete entry.idCard;
    } else if (kind === "id-card") {
      const prevMeta = before?.kind === "id-card" ? (before.idCard ?? {}) : {};
      const prevSealed = before?.kind === "id-card" ? { ...(before.sealedFields ?? {}) } : {};
      const idIn = isPlain(input.idCard) ? input.idCard : {};
      const fieldsIn = isPlain(input.fields) ? input.fields : {};

      const idTypeRaw = idIn.idType ?? fieldsIn.idType;
      const idType = idTypeRaw === undefined ? (prevMeta.idType ?? "drivers-license") : (idTypeRaw === null || idTypeRaw === "" ? "drivers-license" : String(idTypeRaw).trim().toLowerCase());
      if (!ID_CARD_TYPES.includes(idType)) throw new Failure("ID type must be drivers-license, state-id, passport, national-id, or other.");

      const nextMeta = { ...prevMeta, idType };
      const applyMeta = (key, cleaned) => {
        if (cleaned === undefined) return;
        if (cleaned === null) delete nextMeta[key];
        else nextMeta[key] = cleaned;
      };
      applyMeta("holderName", cleanMetaText(idIn.holderName ?? fieldsIn.holderName, 120, "full name"));
      applyMeta("issuer", cleanMetaText(idIn.issuer ?? fieldsIn.issuer, 120, "issuing authority"));
      applyMeta("state", cleanMetaText(idIn.state ?? fieldsIn.state, 64, "state or province"));
      applyMeta("country", cleanMetaText(idIn.country ?? fieldsIn.country, 64, "country"));
      applyMeta("issueDate", cleanIsoDate(idIn.issueDate ?? fieldsIn.issueDate, "issue date"));
      applyMeta("expiryDate", cleanIsoDate(idIn.expiryDate ?? fieldsIn.expiryDate, "expiry date"));
      applyMeta("dateOfBirth", cleanIsoDate(idIn.dateOfBirth ?? fieldsIn.dateOfBirth, "date of birth"));
      applyMeta("address", cleanMetaText(idIn.address ?? fieldsIn.address, 300, "address"));

      const rawNumber = fieldsIn.number ?? idIn.number ?? (typeof value === "string" ? value : undefined);
      const rawDocNum = fieldsIn.documentNumber ?? idIn.documentNumber;

      if (typeof rawNumber === "string" && rawNumber.trim()) {
        const cleanNum = rawNumber.trim();
        if (cleanNum.length > 120) throw new Failure("Use up to 120 characters for the ID number.");
        prevSealed.number = this.vault.seal(entry.id + ":field:number", cleanNum);
        entry.secret = this.vault.seal(entry.id, cleanNum);
        const last4 = tailLast4(cleanNum, false);
        if (last4) nextMeta.last4 = last4;
        else delete nextMeta.last4;
      } else if (rawNumber != null && rawNumber !== "") {
        throw new Failure("That ID number can't be saved.");
      } else if (!prevSealed.number && !before?.secret) {
        throw new Failure("Enter the ID number to save.");
      }

      if (rawDocNum === "" || rawDocNum === null) {
        delete prevSealed.documentNumber;
      } else if (typeof rawDocNum === "string" && rawDocNum.trim()) {
        const cleanDoc = rawDocNum.trim();
        if (cleanDoc.length > 120) throw new Failure("Use up to 120 characters for the document number.");
        prevSealed.documentNumber = this.vault.seal(entry.id + ":field:documentNumber", cleanDoc);
      } else if (rawDocNum !== undefined) {
        throw new Failure("That document number can't be saved.");
      }

      entry.idCard = nextMeta;
      entry.sealedFields = prevSealed;
      delete entry.card;
    } else if (typeof value === "string") {
      if (!value.trim() || value.length > MAX_VALUE) throw new Failure("A value is up to " + MAX_VALUE.toLocaleString("en-US") + " characters.");
      entry.secret = this.vault.seal(entry.id, value);
      delete entry.card;
      delete entry.idCard;
      delete entry.sealedFields;
    } else if (value == null) {
      if (!before) throw new Failure("Enter the value to save.");
    } else throw new Failure("That value can't be saved.");
    if (!before && this.vault.entries.length >= MAX_ENTRIES) throw new Failure("Too many saved credentials. Remove one first.");
    this.commit(before ? this.vault.entries.map((e) => (e.id === before.id ? entry : e)) : [...this.vault.entries, entry]);
    return entry.id;
  }
  remove(id) {
    this.writable();
    const entry = this.find(id);
    this.commit(this.vault.entries.filter((e) => e !== entry));
  }

  /** Resolve metadata for a direct password manager credentialId without reading any secret value. */
  async resolveManagerItem(id) {
    const ref = parseManagerCredentialId(id);
    if (!ref) return null;
    if (this.vault.locked) throw new Failure(LOCKED);
    const driver = this.driver(ref.manager);
    const statuses = await this.managers(false);
    const status = statuses.find((s) => s?.id === ref.manager);
    if (!status || !READY_MANAGER_STATES.has(status.state)) {
      throw new Failure(status?.message || `${driver.name} isn't ready right now.`);
    }
    const vaults = await this.vaults(ref.manager);
    const vault = vaults.find((v) => v.id === ref.vaultId);
    if (!vault) throw new Failure("That vault isn't available to Botkins.");
    const detail = await this.item(ref.manager, ref.vaultId, ref.itemId);
    const fields = Array.isArray(detail?.fields) ? detail.fields : [];
    const passwordField =
      fields.find((f) => f.id === "password") ??
      fields.find((f) => f.secret && !f.totp && f.id !== "totp") ??
      null;
    const usernameField =
      fields.find((f) => f.id === "username") ??
      fields.find((f) => f.id === "email") ??
      fields.find((f) => !f.secret && /^(username|email|login)$/i.test(String(f.label ?? "").trim())) ??
      null;
    const totpField = fields.find((f) => f.totp || f.id === "totp") ?? null;
    return { ref, vault, detail, passwordField, usernameField, totpField };
  }
  /** Look up public metadata for either a local/linked credential or a direct password manager item. Never returns secret values. */
  async resolveEntry(id) {
    const local = this.list().find((item) => item.id === id);
    if (local) return local;
    if (!parseManagerCredentialId(id)) return null;
    const resolved = await this.resolveManagerItem(id);
    if (!resolved) return null;
    const urls = Array.isArray(resolved.detail?.urls) ? resolved.detail.urls : [];
    const title = resolved.detail?.title || "Untitled";
    return {
      id,
      name: title,
      kind: "login",
      source: resolved.ref.manager,
      linked: false,
      reference: [resolved.vault.name, title].join(" / ").slice(0, 300),
      ...(urls[0] && { website: urls[0] }),
      ...(urls.length > 1 && { aliases: urls.slice(1) }),
      ...(resolved.usernameField && { hasUsername: true }),
      ...(resolved.totpField && { hasTotp: true }),
    };
  }

  /**
   * The saved values to hide in what a tool prints: { values, unread }. For the scrub in this
   * process only: never sent, written or logged. `unread` is true when the store, or a value in it,
   * can't be opened. Never throws, and gives the same object until something changes.
   *
   * A password manager is not asked: its values are here only once one was read to be used.
   */
  secretsToHide() {
    const { entries, proton, locked } = this.vault;
    const known = this.hidden;
    if (known && known.entries === entries && known.proton === proton) return known.result;
    const values = new Set();
    let unread = !!locked;
    const add = (value) => {
      for (const part of secretParts(value)) {
        for (const text of [part, part.trim()]) if (text.length >= MIN_SCRUB && !ORDINARY.test(text)) values.add(text);
      }
    };
    const open = (id, sealed, use) => {
      if (locked || !sealed) return;
      try {
        use(this.vault.openCiphertext(id, sealed));
      } catch {
        unread = true;
      }
    };
    const seed = (value) => {
      add(value);
      try {
        const { secret } = parseTotpSpec(value);
        add(secret);
        add(secret.toUpperCase().replace(/[\s=-]+/g, ""));
      } catch {}
    };
    const card = (value) => cardNumberForms(value).forEach(add);
    for (const entry of entries) {
      open(entry.id, entry.secret, entry.kind === "totp" ? seed : entry.kind === "payment-card" ? card : add);
      open(entry.id + ":totp", entry.totpSecret, seed);
      // A card's number is the entry's own value too (save() writes both).
      for (const [field, sealed] of Object.entries(entry.sealedFields ?? {})) if (field !== "number") open(entry.id + ":field:" + field, sealed, add);
    }
    open("proton-pass-agent", proton?.secret, (value) => {
      add(value);
      add(JSON.parse(value).key);
    });
    for (const value of this.used) (/^otpauth:/i.test(value) ? seed : add)(value);
    this.hidden = { entries, proton, result: { values: [...values], unread } };
    return this.hidden.result;
  }
  /** Keeps a value read from a password manager, so that a tool that prints it later has it hidden. */
  keepHidden(value) {
    if (typeof value !== "string" || !value || this.used.has(value)) return;
    this.used.add(value);
    if (this.used.size > MAX_USED) this.used.delete(this.used.values().next().value);
    this.hidden = null;
  }

  // ── Reading (on the computer only) ─────────────────────────────────────────────────────────

  /** The value of a credential, read now. Only LinkHost's own code calls this; no answer to a phone holds it. */
  async read(id) {
    if (parseManagerCredentialId(id)) {
      const resolved = await this.resolveManagerItem(id);
      if (!resolved?.passwordField) throw new Failure("That credential does not have a secret field.");
      const value = await this.guard(this.driver(resolved.ref.manager), (d) =>
        d.read({ vaultId: resolved.ref.vaultId, itemId: resolved.ref.itemId, fieldId: resolved.passwordField.id }),
      );
      if (typeof value !== "string" || !value) throw new Failure("The value is empty.");
      if (value.length > MAX_READ) throw new Failure("The value is too long to use.");
      this.keepHidden(value);
      return value;
    }
    const entry = this.find(id);
    const value = entry.source === "vault"
      ? (entry.sealedFields?.number ? this.vault.openCiphertext(entry.id, entry.sealedFields.number, ":field:number") : this.vault.open(entry))
      : await this.driver(entry.source).read(entry.ref ?? {});
    if (typeof value !== "string" || !value) throw new Failure("The value is empty.");
    if (value.length > MAX_READ) throw new Failure("The value is too long to use.");
    if (entry.source !== "vault" && !entry.ref?.totp) this.keepHidden(value);
    return value;
  }
  /**
   * Read one logical field of a credential on the computer (supports payment-card and id-card
   * multi-field entries, plus username/value/totp on standard credentials). Never sent to phones.
   */
  async readField(id, field) {
    const key = String(field ?? "value").trim();
    if (!key || key === "value") return this.read(id);
    if (key === "totp") {
      const totp = await this.readTotp(id);
      return typeof totp === "string" ? totp : totp.code;
    }
    if (parseManagerCredentialId(id)) {
      if (key === "username") {
        const resolved = await this.resolveManagerItem(id);
        if (!resolved?.usernameField) throw new Failure("That credential does not have a username saved.");
        const value = await this.guard(this.driver(resolved.ref.manager), (d) =>
          d.read({ vaultId: resolved.ref.vaultId, itemId: resolved.ref.itemId, fieldId: resolved.usernameField.id }),
        );
        if (typeof value !== "string" || !value) throw new Failure("The value is empty.");
        if (value.length > MAX_READ) throw new Failure("The value is too long to use.");
        return value;
      }
      throw new Failure(`Field "${key}" is not available on this credential.`);
    }
    const entry = this.find(id);
    if (key === "username") {
      if (!entry.username) throw new Failure("That credential does not have a username saved.");
      return entry.username;
    }
    if (entry.kind === "payment-card") {
      if (key === "number") {
        if (entry.sealedFields?.number) return this.vault.openCiphertext(entry.id, entry.sealedFields.number, ":field:number");
        return this.read(id);
      }
      if (key === "cvv" || key === "pin") {
        const cipher = entry.sealedFields?.[key];
        if (!cipher) throw new Failure(`That payment card does not have a ${key.toUpperCase()} saved.`);
        return this.vault.openCiphertext(entry.id, cipher, ":field:" + key);
      }
      const meta = entry.card ?? {};
      if (key === "expiry") {
        if (!meta.expiryMonth || !meta.expiryYear) throw new Failure("That payment card does not have an expiry date saved.");
        return `${meta.expiryMonth}/${meta.expiryYear.slice(-2)}`;
      }
      if (key === "expiryYearShort") {
        if (!meta.expiryYear) throw new Failure("That payment card does not have an expiry year saved.");
        return meta.expiryYear.slice(-2);
      }
      if (PAYMENT_CARD_FIELDS.meta.includes(key)) {
        const val = meta[key];
        if (typeof val !== "string" || !val) throw new Failure(`That payment card does not have "${key}" saved.`);
        return val;
      }
      throw new Failure(`Unknown payment card field "${key}".`);
    }
    if (entry.kind === "id-card") {
      if (key === "number") {
        if (entry.sealedFields?.number) return this.vault.openCiphertext(entry.id, entry.sealedFields.number, ":field:number");
        return this.read(id);
      }
      if (key === "documentNumber") {
        const cipher = entry.sealedFields?.documentNumber;
        if (!cipher) throw new Failure("That ID card does not have a document number saved.");
        return this.vault.openCiphertext(entry.id, cipher, ":field:documentNumber");
      }
      const meta = entry.idCard ?? {};
      if (ID_CARD_FIELDS.meta.includes(key)) {
        const val = meta[key];
        if (typeof val !== "string" || !val) throw new Failure(`That ID card does not have "${key}" saved.`);
        return val;
      }
      throw new Failure(`Unknown ID card field "${key}".`);
    }
    throw new Failure(`Field "${key}" is not available on this credential.`);
  }
  /** Generate or fetch a live TOTP code for a vault, linked, or direct manager credential. Value is never logged. */
  async readTotp(id, { now = this.now() } = {}) {
    if (parseManagerCredentialId(id)) {
      const resolved = await this.resolveManagerItem(id);
      if (!resolved?.totpField) throw new Failure("That credential does not have a TOTP secret.");
      const raw = await this.guard(this.driver(resolved.ref.manager), (d) =>
        d.read({ vaultId: resolved.ref.vaultId, itemId: resolved.ref.itemId, fieldId: resolved.totpField.id, totp: true }),
      );
      if (!ONE_TIME_CODE.test(raw)) this.keepHidden(raw);
      return generateTotp(raw, { now, allowCodePassthrough: true });
    }
    const entry = this.find(id);
    if (entry.source === "vault") {
      const secret = entry.totpSecret ? this.vault.open(entry, "totpSecret", ":totp") : entry.kind === "totp" ? this.vault.open(entry) : null;
      if (!secret) throw new Failure("That credential does not have a TOTP secret.");
      return generateTotp(secret, { now });
    }
    const ref = entry.ref ?? {};
    const raw = await this.driver(entry.source).read({ ...ref, totp: true });
    if (!ONE_TIME_CODE.test(raw)) this.keepHidden(raw);
    return generateTotp(raw, { now, allowCodePassthrough: true });
  }
  /**
   * Unified resolver across the Botkins vault, linked manager entries, and optionally ready
   * password managers. Matches by registrable domain (eTLD+1), saved URL aliases, and query text.
   * Returns metadata only — never secret values.
   */
  async findForSite({ url = "", query = "", kind = "", includeManagers = false } = {}) {
    const cleanUrl = String(url ?? "").trim();
    const cleanQuery = String(query ?? "").trim().toLowerCase();
    const cleanKind = String(kind ?? "").trim().toLowerCase();
    const results = [];

    for (const entry of this.vault.entries) {
      if (cleanKind && entry.kind !== cleanKind) continue;
      const sites = [entry.website, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].filter(Boolean);
      const siteScore = cleanUrl ? siteMatchScore(cleanUrl, sites) : 0;
      const metaParts = [
        entry.name,
        entry.kind,
        entry.username,
        entry.website,
        ...(entry.aliases ?? []),
        entry.reference,
        entry.notes,
        entry.card?.brand,
        entry.card?.cardType,
        entry.card?.cardholderName,
        entry.card?.last4,
        entry.idCard?.idType,
        entry.idCard?.holderName,
        entry.idCard?.issuer,
        entry.idCard?.state,
        entry.idCard?.country,
        entry.idCard?.last4,
      ];
      const hay = metaParts
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      const queryHit = cleanQuery ? hay.includes(cleanQuery) : false;

      if (cleanUrl && cleanQuery) {
        if (!siteScore && !queryHit) continue;
      } else if (cleanUrl) {
        if (!siteScore) continue;
      } else if (cleanQuery) {
        if (!queryHit) continue;
      }

      results.push({
        id: entry.id,
        name: entry.name,
        kind: entry.kind,
        source: entry.source,
        linked: entry.source !== "vault",
        ...(entry.copied && { copied: true, copiedFrom: entry.copiedFrom }),
        ...(entry.username && { username: entry.username }),
        ...(entry.website && { website: entry.website }),
        ...(entry.aliases?.length && { aliases: [...entry.aliases] }),
        ...(entry.reference && { reference: entry.reference }),
        ...((entry.totpSecret || entry.kind === "totp" || entry.ref?.totp || entry.ref?.fieldId === "totp") && { hasTotp: true }),
        ...(entry.card && { card: { ...entry.card } }),
        ...(entry.idCard && { idCard: { ...entry.idCard } }),
        ...(STRUCTURED_KINDS.has(entry.kind) && { fields: availableFieldsOf(entry) }),
        _score: siteScore * 10 + (queryHit ? 3 : 0),
      });
    }

    if (includeManagers && !STRUCTURED_KINDS.has(cleanKind) && (cleanUrl || cleanQuery)) {
      const linkedKeys = new Set(
        this.vault.entries
          .filter((e) => e.ref?.manager && e.ref?.vaultId && e.ref?.itemId)
          .map((e) => `${e.ref.manager}:${e.ref.vaultId}:${e.ref.itemId}`),
      );
      const statuses = await this.managers(false).catch(() => []);
      for (const status of statuses) {
        if (!status || !READY_MANAGER_STATES.has(status.state)) continue;
        const driver = this.drivers.get(status.id);
        if (!driver) continue;
        let vaults = [];
        try {
          vaults = await this.guard(driver, (d) => d.vaults());
        } catch {
          continue;
        }
        for (const vault of vaults.slice(0, 10)) {
          let items = [];
          try {
            items = await this.guard(driver, (d) => d.items(vault.id, ""));
          } catch {
            continue;
          }
          for (const item of items) {
            const siteScore = cleanUrl ? siteMatchScore(cleanUrl, item.urls ?? []) : 0;
            const hay = [item.title, item.subtitle, ...(item.urls ?? [])].filter(Boolean).join(" ").toLowerCase();
            const queryHit = cleanQuery ? hay.includes(cleanQuery) : false;
            if (cleanUrl && !siteScore && !queryHit) continue;
            if (!cleanUrl && cleanQuery && !queryHit) continue;
            const key = `${status.id}:${vault.id}:${item.id}`;
            if (linkedKeys.has(key)) continue;
            let directId = null;
            try {
              directId = makeManagerCredentialId(status.id, vault.id, item.id);
            } catch {
              continue;
            }
            results.push({
              id: directId,
              name: item.title,
              kind: "login",
              source: status.id,
              linked: false,
              ...(item.subtitle && { username: item.subtitle }),
              ...(item.urls?.[0] && { website: item.urls[0] }),
              ...(item.urls?.length > 1 && { aliases: item.urls.slice(1) }),
              reference: [vault.name, item.title].join(" / ").slice(0, 300),
              managerRef: { manager: status.id, vaultId: vault.id, itemId: item.id },
              _score: siteScore * 10 + (queryHit ? 2 : 0) - 1,
            });
          }
        }
      }
    }

    return results
      .sort((a, b) => b._score - a._score || a.name.localeCompare(b.name))
      .map(({ _score, ...rest }) => rest);
  }
  /**
   * Unified searchable list for the Workflow "Use Credentials" picker: all Botkins Vault entries
   * (including linked entries, TOTP, API keys, payment/ID cards) plus live items from every
   * configured & ready password manager using direct `mgr:<manager>:<vaultB64>:<itemB64>` IDs,
   * alongside manager statuses so locked managers can be unlocked inline. Never returns secrets.
   */
  async workflowChoices({ query = "", refresh = false } = {}) {
    const cleanQuery = String(query ?? "").trim().toLowerCase();
    const items = [];
    const linkedKeys = new Set();

    for (const entry of this.vault.entries) {
      if (entry.ref?.manager && entry.ref?.vaultId && entry.ref?.itemId) {
        linkedKeys.add(`${entry.ref.manager}:${entry.ref.vaultId}:${entry.ref.itemId}`);
      }
      if (cleanQuery) {
        const hay = [
          entry.name,
          entry.kind,
          entry.source,
          entry.username,
          entry.website,
          ...(entry.aliases ?? []),
          entry.reference,
          entry.notes,
          entry.card?.brand,
          entry.card?.last4,
          entry.idCard?.idType,
          entry.idCard?.last4,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!hay.includes(cleanQuery)) continue;
      }
      items.push({
        id: entry.id,
        name: entry.name,
        kind: entry.kind,
        source: entry.source,
        linked: entry.source !== "vault",
        ...(entry.username && { username: entry.username }),
        ...(entry.website && { website: entry.website }),
        ...(entry.reference && { reference: entry.reference }),
        ...((entry.totpSecret || entry.kind === "totp" || entry.ref?.totp || entry.ref?.fieldId === "totp") && { hasTotp: true }),
      });
    }

    const statuses = await this.managers(refresh === true).catch(() => []);
    for (const status of statuses) {
      if (!status || !READY_MANAGER_STATES.has(status.state)) continue;
      const driver = this.drivers.get(status.id);
      if (!driver) continue;
      let vaults = [];
      try {
        vaults = await this.guard(driver, (d) => d.vaults());
      } catch {
        continue;
      }
      for (const vault of vaults.slice(0, 10)) {
        let pmItems = [];
        try {
          pmItems = await this.guard(driver, (d) => d.items(vault.id, cleanQuery));
        } catch {
          continue;
        }
        for (const item of pmItems) {
          const key = `${status.id}:${vault.id}:${item.id}`;
          if (linkedKeys.has(key)) continue;
          if (cleanQuery) {
            const hay = [item.title, item.subtitle, vault.name, status.name, ...(item.urls ?? [])]
              .filter(Boolean)
              .join(" ")
              .toLowerCase();
            if (!hay.includes(cleanQuery)) continue;
          }
          let directId = null;
          try {
            directId = makeManagerCredentialId(status.id, vault.id, item.id);
          } catch {
            continue;
          }
          items.push({
            id: directId,
            name: item.title,
            kind: "login",
            source: status.id,
            linked: false,
            ...(item.subtitle && { username: item.subtitle }),
            ...(item.urls?.[0] && { website: item.urls[0] }),
            reference: [vault.name, item.title].join(" / ").slice(0, 300),
          });
        }
      }
    }

    items.sort((a, b) => {
      if ((a.source === "vault") !== (b.source === "vault")) return a.source === "vault" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return {
      locked: !!this.vault.locked,
      items,
      managers: statuses,
    };
  }
  /** Whether a credential can be read right now. The value is dropped. */
  async check(id) {
    try {
      await this.read(id);
      return { ok: true };
    } catch (error) {
      return { ok: false, message: reason(error) };
    }
  }
  /**
   * Fills in the references of a call. Only the places listed in places() may hold one; a reference
   * anywhere else, in this call or any other, stops the call with "A credential can't be used there."
   * and is never passed on. A value that can't be read stops it too. Returns { args, secrets }: the
   * arguments with the values in (a copy), and every value put in, to be kept out of the answer.
   */
  async resolve(method, args) {
    const slots = [];
    const allowed = new Set();
    for (const [path, prefix] of places(method, args)) {
      const ref = at(args, path);
      if (!claimsRef(ref)) continue;
      if (!isRef(ref)) throw new Failure(NOT_THERE);
      allowed.add(ref);
      slots.push({ path, ref, prefix });
    }
    const walk = (value, depth) => {
      if (depth > MAX_DEPTH) throw new Failure("That call is nested too deeply.");
      if (claimsRef(value) && !allowed.has(value)) throw new Failure(NOT_THERE);
      if (value !== null && typeof value === "object") for (const inner of Object.values(value)) walk(inner, depth + 1);
    };
    walk(args, 0);
    if (!slots.length) return { args, secrets: [] };
    const values = new Map();
    for (const { ref } of slots) {
      const cacheKey = ref.$credential + "\0" + (ref.field ?? "");
      if (values.has(cacheKey)) continue;
      try {
        values.set(cacheKey, ref.field ? await this.readField(ref.$credential, ref.field) : await this.read(ref.$credential));
      } catch (error) {
        throw new Failure("That credential can't be read right now: " + reason(error));
      }
    }
    const next = structuredClone(args);
    const secrets = new Set();
    for (const { path, ref, prefix } of slots) {
      const raw = values.get(ref.$credential + "\0" + (ref.field ?? ""));
      const value = filled(prefix ? ref : {}, raw);
      at(next, path.slice(0, -1))[path.at(-1)] = value;
      secrets.add(raw).add(value);
    }
    return { args: next, secrets: [...secrets] };
  }

  // ── Password managers ──────────────────────────────────────────────────────────────────────

  driver(id) {
    const driver = typeof id === "string" ? this.drivers.get(id) : null;
    if (!driver) throw new Failure("That password manager isn't supported.");
    return driver;
  }
  /** Runs a driver call. Anything that isn't a short, safe Failure becomes a plain sentence. */
  async guard(driver, call) {
    try {
      return await call(driver);
    } catch (error) {
      if (error instanceof Failure) throw error;
      throw new Failure("Couldn't read " + driver.name + ".");
    }
  }
  async managers(refresh = false) {
    const status = (driver) => this.guard(driver, (d) => d.status()).catch((error) => ({ id: driver.id, name: driver.name, state: "error", message: error.message }));
    const proton = status(this.drivers.get("protonpass"));
    if (!refresh && this.statuses && this.now() - this.statuses.at < STATUS_TTL) return [...this.statuses.list, await proton];
    const list = await Promise.all([...this.drivers.values()].filter((driver) => driver.id !== "protonpass").map(status));
    this.statuses = { at: this.now(), list };
    return [...list, await proton];
  }
  async unlock(manager, secret) {
    const driver = this.driver(manager);
    if (!driver.unlock) throw new Failure("Unlock " + driver.name + " on your computer.");
    const password = secret?.password;
    if (typeof password !== "string" || !password || password.length > 1024) throw new Failure("Enter the master password.");
    await this.guard(driver, (d) => d.unlock(password));
    this.statuses = null;
    return this.guard(driver, (d) => d.status());
  }
  async lock(manager) {
    const driver = this.driver(manager);
    if (!driver.lock) throw new Failure("Lock " + driver.name + " on your computer.");
    await this.guard(driver, (d) => d.lock());
    this.statuses = null;
    return this.guard(driver, (d) => d.status());
  }
  vaults(manager) {
    return this.guard(this.driver(manager), (d) => d.vaults());
  }
  items(manager, vaultId, query) {
    return this.guard(this.driver(manager), (d) => d.items(vaultId, query));
  }
  item(manager, vaultId, itemId) {
    return this.guard(this.driver(manager), (d) => d.item(vaultId, itemId));
  }
  /** Saves a field of a password manager item as a credential. Only its place is kept, never its value. */
  async link(input) {
    this.writable();
    // What was sent is checked before anything of it is read.
    if (!input || typeof input !== "object") throw new Failure("That field isn't valid.");
    const driver = this.driver(input.manager);
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 80) throw new Failure("Give the credential a name of up to 80 characters.");
    if (this.vault.entries.length >= MAX_ENTRIES) throw new Failure("Too many saved credentials. Remove one first.");
    const { vaultId, itemId, fieldId } = input;
    if (typeof fieldId !== "string" || !fieldId || fieldId.length > 200) throw new Failure("That field isn't valid.");
    const kind = input.kind && KINDS.includes(input.kind) ? input.kind : "api-key";
    // Asking the manager proves the place exists and gives the text the phone shows.
    const vault = (await this.guard(driver, (d) => d.vaults())).find((v) => v.id === vaultId);
    if (!vault) throw new Failure("That vault isn't there.");
    const item = await this.guard(driver, (d) => d.item(vaultId, itemId));
    const field = item.fields.find((f) => f.id === fieldId);
    if (!field) throw new Failure("That field isn't on the item.");
    const isTotp = Boolean(field.totp || fieldId === "totp");
    const website = optional(input, "website", item.urls?.[0], 300, "website");
    const username = optional(input, "username", undefined, 200, "username");
    const aliases = input.aliases !== undefined
      ? extractSiteList(input.aliases).slice(0, 20).map((s) => s.slice(0, 300))
      : (item.urls?.length > 1 ? item.urls.slice(1) : []);
    const entry = {
      id: "cred-" + b64u(random(9)),
      name,
      kind: isTotp ? "totp" : kind,
      source: driver.id,
      ...(username && { username }),
      ...(website && { website }),
      ...(aliases.length > 0 && { aliases }),
      reference: [vault.name, item.title, field.label].join(" / ").slice(0, 300),
      ref: { manager: driver.id, vaultId, itemId, fieldId, ...(isTotp && { totp: true }) },
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    this.commit([...this.vault.entries, entry]);
    return entry.id;
  }

  /**
   * Explicitly copy a field from a password manager into the Botkins encrypted vault.
   * Linking (`link()`) is preferred so values stay in the source manager; copies are always
   * explicitly marked with `copied: true` and `copiedFrom`.
   */
  async copyFromManager(input) {
    this.writable();
    if (!input || typeof input !== "object") throw new Failure("That field isn't valid.");
    const driver = this.driver(input.manager);
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 80) throw new Failure("Give the credential a name of up to 80 characters.");
    if (this.vault.entries.length >= MAX_ENTRIES) throw new Failure("Too many saved credentials. Remove one first.");
    const { vaultId, itemId, fieldId } = input;
    if (typeof fieldId !== "string" || !fieldId || fieldId.length > 200) throw new Failure("That field isn't valid.");
    const vault = (await this.guard(driver, (d) => d.vaults())).find((v) => v.id === vaultId);
    if (!vault) throw new Failure("That vault isn't there.");
    const item = await this.guard(driver, (d) => d.item(vaultId, itemId));
    const field = item.fields.find((f) => f.id === fieldId);
    if (!field) throw new Failure("That field isn't on the item.");
    const rawValue = await this.guard(driver, (d) => d.read({ vaultId, itemId, fieldId }));
    if (typeof rawValue !== "string" || !rawValue || rawValue.length > MAX_VALUE) {
      throw new Failure("That value can't be copied.");
    }
    const kind = input.kind && KINDS.includes(input.kind) ? input.kind : (field.totp ? "totp" : "login");
    const website = optional(input, "website", item.urls?.[0], 300, "website");
    const username = optional(input, "username", undefined, 200, "username");
    const aliases = input.aliases !== undefined
      ? extractSiteList(input.aliases).slice(0, 20).map((s) => s.slice(0, 300))
      : (item.urls?.length > 1 ? item.urls.slice(1) : []);
    const id = "cred-" + b64u(random(9));
    const entry = {
      id,
      name,
      kind,
      source: "vault",
      copied: true,
      copiedFrom: driver.id,
      ...(username && { username }),
      ...(website && { website }),
      ...(aliases.length > 0 && { aliases }),
      reference: [vault.name, item.title, field.label].join(" / ").slice(0, 300),
      secret: this.vault.seal(id, rawValue),
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    this.commit([...this.vault.entries, entry]);
    return entry.id;
  }
}

/** Why a read failed, as a sentence. Only a Failure's own words are used. */
function reason(error) {
  return error instanceof Failure ? error.message : "Something went wrong.";
}
