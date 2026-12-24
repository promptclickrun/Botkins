// The wallet profile: the owner's checkout contact and address book, kept on this computer only.
//
// It is one sealed entry in the host credential vault (desktop/vault.mjs), so it is encrypted at
// rest under the vault key and never lands in the workspace file:
//
//   vault entry "wallet-profile"  { version, revision, contact, addresses, defaultAddressId }
//
// walletProfile and walletSaveProfile are owner handlers: they return and take the full profile.
// Bots get walletProfileSummary only, which says what is on file without any contact or location
// value. Saving is checked against the revision the caller last read, so two windows can't quietly
// overwrite each other. Error messages never repeat what was entered.
import { randomUUID } from "node:crypto";

const ENTRY_ID = "wallet-profile";
const ENTRY_META = { label: "Wallet profile", kind: "wallet-profile", owner: "wallet-profile" };
const VERSION = 1;
const MAX_ADDRESSES = 25;

const CONTACT_LIMITS = { name: 100, email: 254, phone: 32 };
const ADDRESS_LIMITS = { label: 40, name: 100, line1: 120, line2: 120, city: 80, region: 80, postalCode: 16, country: 2 };
const ADDRESS_REQUIRED = new Set(["name", "line1", "city", "country"]);
const ADDRESS_NAMES = { name: "a recipient name", line1: "a street address", city: "a city", country: "a country" };

// ISO 3166-1 alpha-2 assigned codes, the same set the app's form accepts (src/shared/walletProfile.ts).
const COUNTRIES = new Set(
  ("AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
    "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
    "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
    "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT " +
    "MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
    "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ " +
    "UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW").split(" "),
);

// Control characters, line and paragraph separators and bidi overrides: none belongs in a form field.
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const EMAIL = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const PHONE = /^\+?[\d\s().-]+$/;
const POSTAL = /^[A-Za-z0-9](?:[A-Za-z0-9 -]*[A-Za-z0-9])?$/;

/** A refused read or save. `code` is vault_unavailable, vault_locked, profile_unreadable, revision_conflict or invalid_profile. */
export class WalletProfileError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = "WalletProfileError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const invalid = (message) => {
  throw new WalletProfileError(message, "invalid_profile");
};

const isPlain = (value) => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const empty = () => ({ revision: 0, contact: { name: "", email: "", phone: "" }, addresses: [], defaultAddressId: null });

/** The open vault on `ws`, or a refusal that says why there isn't one. */
function openVault(ws) {
  const vault = ws?.vault;
  if (!vault || typeof vault.get !== "function" || typeof vault.put !== "function")
    throw new WalletProfileError("The credential vault isn't available, so the wallet profile can't be opened.", "vault_unavailable");
  if (vault.locked)
    throw new WalletProfileError(
      "Botkins can't open its credential vault on this computer, so the wallet profile is unavailable. Reset the vault in Settings › Credential Vault to start again.",
      "vault_locked",
    );
  return vault;
}

const storedText = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");

/**
 * The saved profile, read tolerantly: unknown fields are dropped and a default that no longer
 * matches falls back to the first address. Only an entry that can't be decrypted or parsed is refused,
 * so a save never overwrites data that is there but unreadable.
 */
function load(vault) {
  const ref = vault.ref(ENTRY_ID);
  if (!vault.has(ref)) return empty();
  let saved = null;
  try {
    saved = JSON.parse(vault.get(ref));
  } catch {}
  if (!isPlain(saved) || !Number.isSafeInteger(saved.revision) || saved.revision < 1)
    throw new WalletProfileError(
      "The saved wallet profile can't be read. Remove it in Settings › Credential Vault to start again.",
      "profile_unreadable",
    );
  const contact = isPlain(saved.contact) ? saved.contact : {};
  const seen = new Set();
  const addresses = [];
  for (const row of Array.isArray(saved.addresses) ? saved.addresses : []) {
    if (!isPlain(row) || typeof row.id !== "string" || !row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    const address = { id: row.id };
    for (const [key, max] of Object.entries(ADDRESS_LIMITS)) address[key] = storedText(row[key], max);
    addresses.push(address);
  }
  return {
    revision: saved.revision,
    contact: Object.fromEntries(Object.entries(CONTACT_LIMITS).map(([key, max]) => [key, storedText(contact[key], max)])),
    addresses,
    defaultAddressId: seen.has(saved.defaultAddressId) ? saved.defaultAddressId : (addresses[0]?.id ?? null),
  };
}

function onlyKeys(value, allowed, what) {
  if (!isPlain(value)) invalid(`${what} is missing or malformed.`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) invalid(`${what} has an unknown field ${JSON.stringify(key.slice(0, 40))}.`);
}

/** A trimmed text field. A missing one is empty; anything that isn't text is refused. */
function text(value, max, what) {
  if (value === undefined) return "";
  if (typeof value !== "string") invalid(`${what} must be text.`);
  const out = value.trim();
  if (out.length > max) invalid(`${what} is longer than ${max} characters.`);
  if (UNSAFE_TEXT.test(out)) invalid(`${what} has characters that can't be saved.`);
  return out;
}

function parseContact(input) {
  onlyKeys(input, Object.keys(CONTACT_LIMITS), "The contact");
  const name = text(input.name, CONTACT_LIMITS.name, "The contact name");
  const email = text(input.email, CONTACT_LIMITS.email, "The contact email");
  const phone = text(input.phone, CONTACT_LIMITS.phone, "The contact phone");
  if (email && !EMAIL.test(email)) invalid("The contact email isn't a valid email address.");
  if (phone) {
    const digits = phone.replace(/\D/g, "").length;
    if (!PHONE.test(phone) || digits < 4 || digits > 20) invalid("The contact phone isn't a valid phone number.");
  }
  return { name, email, phone };
}

/** The address book as submitted, with server ids for new rows. Existing ids must already be saved. */
function parseAddresses(input, saved) {
  if (!Array.isArray(input)) invalid("The address book is missing or malformed.");
  if (input.length > MAX_ADDRESSES) invalid(`The address book holds up to ${MAX_ADDRESSES} addresses.`);
  const known = new Set(saved.addresses.map((a) => a.id));
  const used = new Set();
  const created = [];
  const addresses = input.map((row, index) => {
    const where = `Address ${index + 1}`;
    onlyKeys(row, ["id", ...Object.keys(ADDRESS_LIMITS)], where);
    if (typeof row.id !== "string") invalid(`${where} has a malformed id.`);
    let id = row.id;
    if (!id) {
      id = randomUUID();
      created.push(id);
    } else if (!known.has(id)) invalid(`${where} isn't in the saved address book. Reload and try again.`);
    else if (used.has(id)) invalid(`${where} appears twice.`);
    used.add(id);
    const address = { id };
    for (const [key, max] of Object.entries(ADDRESS_LIMITS)) {
      address[key] = text(row[key], max, `${where} ${key}`);
      if (!address[key] && ADDRESS_REQUIRED.has(key)) invalid(`${where} needs ${ADDRESS_NAMES[key]}.`);
    }
    address.country = address.country.toUpperCase();
    if (!COUNTRIES.has(address.country)) invalid(`${where} needs a two-letter ISO country code, such as US or GB.`);
    if (address.postalCode && !POSTAL.test(address.postalCode)) invalid(`${where} has a malformed postal code.`);
    return address;
  });
  return { addresses, created };
}

/**
 * Which address is the default: the id the caller names, which must be in the book. "" names the
 * first address added in this save (new addresses have no id until the server gives one). With
 * none named, the first address is, so a sole address always is the default.
 */
function resolveDefault(input, addresses, created) {
  if (input !== undefined && input !== null && typeof input !== "string") invalid("The default address is malformed.");
  if (!addresses.length) {
    if (input) invalid("There's no address to make the default.");
    return null;
  }
  if (!input) return input === "" && created.length ? created[0] : addresses[0].id;
  if (!addresses.some((a) => a.id === input)) invalid("The default address isn't in the address book.");
  return input;
}

/** Owner handler: the full wallet profile on this computer (revision 0 and empty when none is saved). */
export function walletProfile(ws) {
  return load(openVault(ws));
}

/**
 * Owner handler: replaces the wallet profile and returns it as saved. `profile.revision` must be the
 * revision last read; a stale one is refused with code "revision_conflict" and `details.revision`.
 * Saving an empty contact and an empty address book clears the profile.
 */
export function walletSaveProfile(ws, profile) {
  const vault = openVault(ws);
  const saved = load(vault);
  onlyKeys(profile, ["revision", "contact", "addresses", "defaultAddressId"], "The wallet profile");
  if (!Number.isSafeInteger(profile.revision) || profile.revision < 0) invalid("The wallet profile revision is malformed.");
  if (profile.revision !== saved.revision)
    throw new WalletProfileError("The wallet profile changed somewhere else. Reload it and try again.", "revision_conflict", {
      revision: saved.revision,
    });
  const contact = parseContact(profile.contact);
  const { addresses, created } = parseAddresses(profile.addresses, saved);
  const next = {
    revision: saved.revision + 1,
    contact,
    addresses,
    defaultAddressId: resolveDefault(profile.defaultAddressId, addresses, created),
  };
  vault.put(JSON.stringify({ version: VERSION, ...next }), ENTRY_META, ENTRY_ID);
  return next;
}

/**
 * For the checkout tool: what is on file, without any contact or location value. Labels are the
 * owner's own names for addresses ("Home", "Office"), so a bot can name the one it means.
 */
export function walletProfileSummary(ws) {
  const { contact, addresses, defaultAddressId } = load(openVault(ws));
  return {
    contact: { hasName: !!contact.name, hasEmail: !!contact.email, hasPhone: !!contact.phone },
    addressCount: addresses.length,
    addresses: addresses.map(({ id, label }) => ({ id, label })),
    defaultAddressId,
  };
}
