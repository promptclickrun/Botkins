// The vault and saved credentials, grants, password managers, permissions, MCP servers, plugins and wallets.
// Every secret here is made up. After each step that takes one in, the files under <root>/data, the log and
// the parts a phone holds are searched for it: it may be in none of them in the clear.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { STDIO, startMcp, startOAuthMcp } from "../mcp-fixture.mjs";
import { resultOf } from "../model.mjs";
import { memberPhone } from "../team-lib.mjs";

/** A call made as this computer's own window (what a phone may not do); the answer is kept. */
const win = async (h, method, ...args) => {
  let said;
  try {
    said = { ok: (await h.host.call(method, args)) ?? null };
  } catch (error) {
    said = { error: error?.message ?? String(error) };
  }
  h.keep("window " + method, said);
  return said.ok;
};

/** Every file of a folder as text, not following links; large files are left out. */
function filesOf(folder, out = []) {
  let entries = [];
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) filesOf(path, out);
    else if (lstatSync(path).size < 4_000_000) out.push(path);
  }
  return out;
}

/** The files, the log and the parts that hold one of the secrets in the clear (their names, never the secret). */
function leaks(h, secrets, label = "leaks") {
  const found = [];
  for (const path of filesOf(join(h.host.root, "data"))) {
    let text;
    try {
      text = readFileSync(path, "latin1");
    } catch {
      continue;
    }
    if (secrets.some((secret) => text.includes(secret))) found.push("data/" + relative(join(h.host.root, "data"), path).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>"));
  }
  const log = h.host.log();
  if (secrets.some((secret) => log.includes(secret))) found.push("(the log)");
  const parts = JSON.stringify(h.parts);
  if (secrets.some((secret) => parts.includes(secret))) found.push("(the parts)");
  h.keep(label, found.sort());
}

/** Which files of <root>/data a name appears in, to learn where something is kept. */
const ALL = { bots: "all" };
/**
 * Nothing leaves this computer: every address but this computer's own goes to a proxy here that refuses it and
 * remembers where it was meant to go (`blocked`). Node and the Rust host both use it when told to (NODE_USE_ENV_PROXY).
 */
export const blocked = [];
const proxy = createServer((request, response) => (blocked.push(request.url), response.writeHead(403).end()));
proxy.on("connect", (request, socket) => (blocked.push(request.url), socket.end("HTTP/1.1 403 Forbidden\r\n\r\n")));
await new Promise((done) => proxy.listen(0, "127.0.0.1", done));
proxy.unref();
const closed = "http://127.0.0.1:" + proxy.address().port;
process.on("exit", () => blocked.length && console.error("[secrets-plugins] kept off the internet: " + [...new Set(blocked)].join(", ")));
const NOWEB = { HTTPS_PROXY: closed, HTTP_PROXY: closed, https_proxy: closed, http_proxy: closed, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", NODE_USE_ENV_PROXY: "1" };
const host = { env: NOWEB };

/**
 * A stand-in for Link's sign-in server: a code to type, then "not yet", "slower" and "no". What the host sent to start
 * comes back in the page's address, so that each host's own answer shows it.
 */
const polls = new Map();
let codes = 0;
const link = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const form = new URLSearchParams(body);
  const base = "http://127.0.0.1:" + link.address().port;
  const say = (status, value) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  if (request.url === "/device/code") {
    const code = "device-code-" + ++codes;
    return say(200, { device_code: code, user_code: "PARITY-CODE", verification_uri: base + "/verify", verification_uri_complete: base + "/verify?" + form, expires_in: 600, interval: 5 });
  }
  if (request.url === "/device/token") {
    const code = form.get("device_code");
    const asked = (polls.get(code) ?? 0) + 1;
    polls.set(code, asked);
    return say(400, { error: asked === 1 ? "authorization_pending" : asked === 2 ? "slow_down" : "access_denied", error_description: "Stand-in says no." });
  }
  say(404, { error: "not_found" });
});
await new Promise((done) => link.listen(0, "127.0.0.1", done));
link.unref();
const linked = { env: { ...NOWEB, LINK_AUTH_BASE_URL: "http://127.0.0.1:" + link.address().port } };

/** Writes files (a path → its text) under a folder. */
function write(folder, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(folder, path, ".."), { recursive: true });
    writeFileSync(join(folder, path), typeof text === "string" ? text : JSON.stringify(text, null, 2) + "\n");
  }
}

/** A marketplace folder of plugins: greeter (no settings), keyed (a secret and a plain setting) and bare (nothing declared). */
function market(folder, { version = "1.0.0", name = "parity-market" } = {}) {
  write(folder, {
    ".claude-plugin/marketplace.json": {
      name, displayName: "Parity market",
      plugins: [
        { name: "greeter", source: "./plugins/greeter", description: "Says hello.", version, keywords: ["hello"], author: { name: "Ada" } },
        { name: "keyed", source: "./plugins/keyed", description: "Needs a key.", version },
        { name: "broken", source: "./plugins/broken", description: "Has no manifest." },
        { name: "far", source: { source: "github", repo: "owner/repo" }, description: "Is somewhere else." },
        { name: "Bad Name", source: "./plugins/greeter" },
      ],
    },
    "plugins/greeter/.claude-plugin/plugin.json": { name: "greeter", version, description: "Says hello." },
    "plugins/greeter/skills/hello/SKILL.md": "---\nname: hello\ndescription: Says hello\n---\n\nSay hello. Version " + version + ".\n",
    "plugins/keyed/.claude-plugin/plugin.json": { name: "keyed", version, userConfig: { API_TOKEN: { title: "Token", description: "Its key", sensitive: true, required: true }, REGION: { title: "Region", default: "eu" } } },
    "plugins/keyed/skills/keyed/SKILL.md": "---\nname: keyed\ndescription: Uses a key\n---\n\nUse the key.\n",
    "plugins/broken/README.md": "nothing here\n",
  });
}
const SECRET = "sk-parity-SECRET-0123456789";
const SECRET2 = "sk-parity-OTHER-9876543210";
const TOTP = "JBSWY3DPEHPK3PXP";
const CARD = "4111111111111111";

// State changes are sent after the answer, so a read right behind a call can be one change old.
const settle = (h) => h.sleep(1500);
const start = async (h, name = "Ada") => {
  await h.raw("addBot", { name, role: "Answers questions", instructions: "You answer questions.", color: "blue" });
  return h.until(() => h.parts.bots?.find((one) => one.name === name), "the new bot " + name);
};

export default [
  {
    name: "saved credentials from the window",
    host,
    async run(h) {
      await win(h, "savedCredentials");
      const id = await win(h, "saveSavedCredential", { name: "Parity key", kind: "api-key", value: SECRET, username: "ada", website: "https://example.com/login", notes: "for tests", aliases: ["https://www.example.com", "example.org"] });
      await win(h, "savedCredentials");
      leaks(h, [SECRET], "leaks after save");
      await win(h, "checkSavedCredential", id);
      // Changed: a new name, the value kept; then the value changed.
      await win(h, "saveSavedCredential", { id, name: "Parity key renamed" });
      await win(h, "saveSavedCredential", { id, name: "Parity key renamed", value: SECRET2 });
      await win(h, "saveSavedCredential", { id, name: "Parity key renamed", value: null, notes: null, username: "" });
      await win(h, "saveSavedCredential", { id, name: "  Spaced  ", kind: "login", value: "pw " });
      await win(h, "savedCredentials");
      leaks(h, [SECRET, SECRET2], "leaks after change");
      // Refusals and limits.
      for (const input of [
        null, "text", [], {}, { name: "" }, { name: "x".repeat(81), value: "v" }, { name: "x".repeat(80), value: "v" },
        { name: "No value" }, { name: "Bad kind", kind: "secret", value: "v" }, { name: "Blank", value: "   " },
        { name: "Long", value: "v".repeat(16001) }, { name: "Long ok", value: "v".repeat(16000) }, { name: "Number", value: 5 },
        { name: "Long user", value: "v", username: "u".repeat(201) }, { name: "Long web", value: "v", website: "w".repeat(301) },
        { name: "Long notes", value: "v", notes: "n".repeat(2001) }, { name: "User type", value: "v", username: 5 },
        { name: "Many aliases", value: "v", aliases: Array.from({ length: 25 }, (_, i) => "site" + i + ".example.com") },
        { name: "Bad totp", value: "v", totpSecret: "not base32 !!" }, { name: "Number totp", value: "v", totpSecret: 5 },
        { name: "Good totp", kind: "login", value: "pw", totpSecret: TOTP }, { id: "cred-none", name: "Missing", value: "v" },
        { id: 5, name: "Odd id", value: "v" },
      ]) await win(h, "saveSavedCredential", input);
      await win(h, "savedCredentials");
      leaks(h, [TOTP, "pw "], "leaks after refusals");
      // Cards and IDs.
      for (const input of [
        { name: "Card", kind: "payment-card", card: { number: CARD, cvv: "123", pin: "58264173", expiryMonth: "7", expiryYear: "29", cardholderName: "Ada Lovelace", billingZip: "12345" } },
        { name: "Card no number", kind: "payment-card" }, { name: "Card bad number", kind: "payment-card", card: { number: "12ab" } },
        { name: "Card bad type", kind: "payment-card", card: { number: CARD, cardType: "gold" } },
        { name: "Card bad month", kind: "payment-card", card: { number: CARD, expiryMonth: "13" } },
        { name: "Card bad year", kind: "payment-card", card: { number: CARD, expiryYear: "123" } },
        { name: "Card bad cvv", kind: "payment-card", card: { number: CARD, cvv: "12" } },
        { name: "Card bad pin", kind: "payment-card", card: { number: CARD, pin: "1" } },
        { name: "Card long holder", kind: "payment-card", card: { number: CARD, cardholderName: "h".repeat(121) } },
        { name: "Card by value", kind: "payment-card", value: "5555 5555 5555 4444", fields: { brand: "Mastercard", expiryMonth: "1", expiryYear: "2031" } },
        { name: "Passport", kind: "id-card", idCard: { idType: "passport", number: "X1234567", holderName: "Ada", country: "UK", expiryDate: "2030-01-01" } },
        { name: "ID no number", kind: "id-card" }, { name: "ID bad type", kind: "id-card", idCard: { idType: "visa", number: "1" } },
        { name: "ID long number", kind: "id-card", idCard: { number: "1".repeat(121) } },
        { name: "ID long doc", kind: "id-card", idCard: { number: "1", documentNumber: "d".repeat(121) } },
        { name: "ID by value", kind: "id-card", value: "A-99887766", fields: { documentNumber: "DOC-5544" } },
      ]) await win(h, "saveSavedCredential", input);
      await win(h, "savedCredentials");
      leaks(h, [CARD, "5555555555554444", "X1234567", "A-99887766", "DOC-5544", "58264173"], "leaks after cards");
      // Removed, and removed again.
      const list = await win(h, "savedCredentials");
      for (const entry of list.entries.slice(0, 3)) await win(h, "removeSavedCredential", entry.id);
      await win(h, "removeSavedCredential", id);
      await win(h, "removeSavedCredential", id);
      await win(h, "removeSavedCredential", "");
      await win(h, "removeSavedCredential", 5);
      await win(h, "removeSavedCredential", "x".repeat(201));
      await win(h, "checkSavedCredential", id);
      await win(h, "checkSavedCredential", "");
      const left = await win(h, "savedCredentials");
      await h.part("credentials", (value) => value.length === left.entries.length);
    },
  },
  {
    name: "saved credentials from a phone, grants and the audit",
    host,
    async run(h) {
      const bot = await start(h);
      const id = await h.call("link.credentials.save", { name: "Phone key", kind: "login", value: SECRET, username: "ada@example.com", website: "https://example.com" });
      await h.try("link.credentials.save", { name: "Phone key", value: "x" , id: "nope" });
      await h.try("link.credentials.save", null);
      await h.try("link.credentials.save", { name: "", value: "x" });
      await h.try("link.credentials.save", { name: "Phone key", kind: "nonsense", value: "x" });
      await h.try("link.credentials.save", { id, name: "Phone key 2", totpSecret: "otpauth://totp/Ada?secret=" + TOTP });
      await h.try("link.credentials.save", { id, name: "Phone key 2", totpSecret: "otpauth://nonsense" });
      await h.part("credentials", (value) => value.length === 1 && value[0].hasTotp === true);
      await h.call("link.credentials.check", id);
      await h.try("link.credentials.check", "nope");
      await h.try("link.credentials.check");
      leaks(h, [SECRET, TOTP], "leaks after phone save");
      // Standing grants.
      const grant = { botId: bot.id, botName: "Ada", credentialId: id, credentialName: "Phone key", destination: "https://Example.com:443/path?q=1", destinationLabel: "Example", operation: "https_header", level: "always" };
      const set = await h.call("link.credentials.setGrant", grant);
      await h.call("link.credentials.setGrant", { ...grant, level: "today" });
      await h.call("link.credentials.setGrant", { ...grant, operation: "bearer_get", level: "deny", isOwnerPrivateChat: false });
      await h.try("link.credentials.setGrant", { ...grant, operation: "native_fill", level: "always" });
      await h.try("link.credentials.setGrant", { ...grant, operation: "native_fill", level: "deny" });
      await h.try("link.credentials.setGrant", { ...grant, operation: "teleport" });
      await h.try("link.credentials.setGrant", { ...grant, level: "forever" });
      await h.try("link.credentials.setGrant", { ...grant, destination: "http://example.com" });
      await h.try("link.credentials.setGrant", { ...grant, destination: "https://user:pw@example.com" });
      await h.try("link.credentials.setGrant", { ...grant, destination: "ftp://example.com" });
      await h.try("link.credentials.setGrant", { ...grant, destination: "" });
      await h.try("link.credentials.setGrant", { ...grant, botId: "" });
      await h.try("link.credentials.setGrant", { ...grant, operation: "env_exec", destination: "/bin/ls" });
      await h.try("link.credentials.setGrant", { ...grant, operation: "app_fill", destination: "Notes", level: "always" });
      await h.try("link.credentials.setGrant", { ...grant, operation: "page_fill", destination: "https://localhost:8443", level: "today", expiresAt: 4102444800000 });
      await h.try("link.credentials.setGrant");
      await h.call("link.credentials.grants");
      await h.call("link.credentials.grants", { botId: bot.id });
      await h.call("link.credentials.grants", { credentialId: "other" });
      await win(h, "credentialGrants", { botId: bot.id, credentialId: id });
      await settle(h);
      await h.part("credentials");
      // The window's own calls on the same store.
      await win(h, "credentialGrants", {});
      await win(h, "setCredentialGrant", { ...grant, operation: "https_form", level: "always" });
      await win(h, "setCredentialGrant", null);
      await win(h, "setCredentialGrant", { ...grant, level: "ask" });
      await win(h, "setCredentialGrant", { ...grant, operation: "bearer_get", level: "ask" });
      await win(h, "setCredentialGrant", { ...grant, destination: "x" });
      await win(h, "revokeCredentialGrant", set?.id);
      await win(h, "revokeCredentialGrant", set?.id);
      await win(h, "revokeCredentialGrant", "");
      await win(h, "revokeCredentialGrant");
      await win(h, "revokeCredentialGrant", 7);
      await win(h, "credentialGrants");
      await win(h, "credentialAudit");
      await win(h, "credentialAudit", { limit: 2 });
      await win(h, "credentialAudit", { limit: 0 });
      await win(h, "credentialAudit", { botId: bot.id, credentialId: id });
      await h.call("link.credentials.audit");
      await h.call("link.credentials.audit", { limit: 1 });
      await h.call("link.credentials.audit", { botId: "other" });
      // Removing a credential takes its grants away; so does revoking with no id.
      await h.call("link.credentials.setGrant", { ...grant, operation: "https_form", level: "always" });
      await h.call("link.credentials.remove", id);
      await h.try("link.credentials.remove", id);
      await h.try("link.credentials.remove");
      await h.call("link.credentials.grants");
      const second = await h.call("link.credentials.save", { name: "Second", value: SECRET2 });
      await h.call("link.credentials.setGrant", { ...grant, credentialId: second, level: "always" });
      await h.call("link.credentials.setGrant", { ...grant, credentialId: second, operation: "bearer_get", level: "always" });
      await h.call("link.credentials.revokeGrant", "nope");
      await h.call("link.credentials.revokeGrant");
      await h.call("link.credentials.grants");
      await h.call("link.credentials.audit");
      await win(h, "removeSavedCredential", second);
      leaks(h, [SECRET, SECRET2, TOTP], "leaks after removal");
    },
  },
  {
    name: "recipient grants and verification codes",
    host,
    async run(h) {
      const bot = await start(h);
      const base = { botId: bot.id, botName: "Ada", channel: "email", connector: "gmail", recipient: "Ada.Lovelace@Example.com" };
      const set = await win(h, "setRecipientGrant", base);
      await win(h, "setRecipientGrant", { ...base, botName: "Ada the First" });
      await win(h, "setRecipientGrant", { ...base, recipient: "+15551234567", channel: "imessage", connector: "imessage" });
      await win(h, "setRecipientGrant", { ...base, recipient: "ada@example.com", channel: "imessage", connector: "imessage", account: "Work" });
      await h.call("link.recipients.setGrant", { ...base, recipient: "bob@example.com", account: "  Home  " });
      for (const bad of [
        null, {}, { ...base, botId: "" }, { ...base, channel: "sms" }, { ...base, connector: "A" }, { ...base, connector: "Gmail Pro" },
        { ...base, recipient: "Ada <ada@example.com>" }, { ...base, recipient: "*@example.com" }, { ...base, recipient: "example.com" },
        { ...base, recipient: "a@b.c, d@e.f" }, { ...base, channel: "imessage", connector: "imessage", recipient: "5551234" },
        { ...base, recipient: "" }, { ...base, recipient: 5 }, { ...base, botName: "n".repeat(300) },
      ]) await win(h, "setRecipientGrant", bad);
      await win(h, "recipientGrants");
      await win(h, "recipientGrants", { botId: bot.id });
      await win(h, "recipientGrants", { channel: "imessage" });
      await win(h, "recipientGrants", { connector: "gmail" });
      await win(h, "recipientGrants", "text");
      await h.call("link.recipients.grants");
      await h.call("link.recipients.grants", { botId: "other" });
      await win(h, "recipientAudit");
      await win(h, "recipientAudit", { limit: 2 });
      await win(h, "recipientAudit", { channel: "email" });
      await win(h, "recipientAudit", "text");
      await h.call("link.recipients.audit", { botId: bot.id, connector: "gmail" });
      await win(h, "revokeRecipientGrant", set?.id);
      await win(h, "revokeRecipientGrant", set?.id);
      await win(h, "revokeRecipientGrant", "");
      await win(h, "revokeRecipientGrant");
      await win(h, "revokeRecipientGrant", 5);
      const [first] = (await h.call("link.recipients.grants")) ?? [];
      await h.call("link.recipients.revokeGrant", first?.id);
      await h.call("link.recipients.revokeGrant", "nope");
      await h.call("link.recipients.grants");
      await h.call("link.recipients.audit");
      // Verification code handles: none without a code that came in.
      await win(h, "otpHandles");
      await h.call("link.otp.list");
      await win(h, "revokeOtpHandle", "nope");
      await win(h, "revokeOtpHandle", "");
      await win(h, "revokeOtpHandle");
      await h.try("link.otp.revoke", "nope");
      await h.try("link.otp.revoke");
      // A bot that goes takes its recipient grants with it.
      await h.raw("link.recipients.setGrant", { ...base, recipient: "carol@example.com" });
      await h.call("link.recipients.grants");
      await h.raw("deleteBot", bot.id).catch(() => {});
      await h.call("link.recipients.grants");
    },
  },
  {
    name: "password managers are not there",
    host,
    async run(h) {
      await win(h, "passwordManagers");
      await win(h, "passwordManagers", true);
      await h.call("link.credentials.managers");
      await h.call("link.credentials.managers", true);
      await h.call("workflowCredentialChoices", {});
      await h.call("workflowCredentialChoices", { query: "x", refresh: true });
      for (const manager of ["onepassword", "bitwarden", "protonpass", "lastpass", "", 5, null]) {
        await win(h, "unlockPasswordManager", manager, "made-up-master-password");
        await win(h, "lockPasswordManager", manager);
        await win(h, "passwordManagerVaults", manager);
        await win(h, "passwordManagerItems", manager, "vault-1", "query");
        await win(h, "passwordManagerItem", manager, "vault-1", "item-1");
        await win(h, "linkPasswordManagerField", { manager, vaultId: "vault-1", itemId: "item-1", fieldId: "password", name: "Linked" });
        await win(h, "copyPasswordManagerField", { manager, vaultId: "vault-1", itemId: "item-1", fieldId: "password", name: "Copied" });
        await h.try("link.credentials.unlock", manager, "made-up-master-password");
        await h.try("link.credentials.unlock", manager, { password: "made-up-master-password" });
        await h.try("link.credentials.lock", manager);
        await h.try("link.credentials.vaults", manager);
        await h.try("link.credentials.items", manager, "vault-1", "q");
        await h.try("link.credentials.item", manager, "vault-1", "item-1");
        await h.try("link.credentials.link", { manager, vaultId: "vault-1", itemId: "item-1", fieldId: "password", name: "Linked" });
        await h.try("link.credentials.copy", { manager, vaultId: "vault-1", itemId: "item-1", fieldId: "password", name: "Copied" });
      }
      await win(h, "unlockPasswordManager", "bitwarden", "");
      await win(h, "unlockPasswordManager", "bitwarden", 5);
      await win(h, "passwordManagerItems", "bitwarden", "", "q");
      await win(h, "passwordManagerItem", "bitwarden", "v", "");
      await win(h, "linkPasswordManagerField", null);
      await win(h, "copyPasswordManagerField", "text");
      await win(h, "linkPasswordManagerField", { manager: "bitwarden", vaultId: "v", itemId: "i", fieldId: "f", name: "" });
      await h.try("link.credentials.link", { manager: "bitwarden", vaultId: "v", itemId: "i", fieldId: "", name: "N" });
      await h.try("link.credentials.link", { manager: "bitwarden", vaultId: "v", itemId: "i", fieldId: "f", name: "n".repeat(81) });
      await h.try("link.credentials.link", null);
      // Proton Pass, as far as it is refused without its tool, a sign-in or a download.
      const settled = () => h.until(async () => (await h.host.call("passwordManagers", [])).at(-1)?.state !== "signing-in", "the sign-in to end");
      for (const method of ["protonPassInstallPlan", "protonPassInstall", "protonPassSignInStart", "protonPassSignInRead", "protonPassSignInInput", "protonPassSignInCancel", "protonPassDisconnect"]) {
        await win(h, method, method === "protonPassInstall" ? { sha256: "0".repeat(64) } : { session: "nope" });
        await settled();
        await win(h, method);
        await settled();
        await h.try("link.credentials." + method, method === "protonPassInstall" ? { sha256: "0".repeat(64) } : { session: "nope" });
        await settled();
        await h.try("link.credentials." + method);
        await settled();
      }
      await win(h, "passwordManagers", true);
      // Nothing was started: no tool of the person's own is named in the log.
      const log = h.host.log();
      h.keep("log names a manager's tool", /\b(?:op|bw|pass-cli) /.test(log));
    },
  },
  {
    name: "MCP servers over stdio and HTTP",
    host,
    ignore: { "credentials\\.ok\\.protection$": "A trial of the JavaScript host keeps the vault key in a file beside the vault; the Rust host wraps it with its host key (a file too, in a trial), which a terminal host reports as the keychain." },
    async run(h) {
      const web = await startMcp();
      const locked = await startMcp({ auth: true });
      try {
        const stdio = { name: "fixture-stdio", command: process.execPath, args: [STDIO, "stdio"], env: { API_KEY: SECRET, PLAIN_NAME: "plain" } };
        const bad = [
          null, "text", [], {}, { name: "" }, { name: "-bad" }, { name: "x".repeat(49), command: "echo" }, { name: "spaced name", command: "echo" },
          { name: "nocmd" }, { name: "nocmd", command: "" }, { name: "nocmd", command: 5 }, { name: "longcmd", command: "c".repeat(2001) },
          { name: "args", command: "echo", args: "x" }, { name: "args", command: "echo", args: [1] }, { name: "args", command: "echo", args: Array.from({ length: 201 }, () => "a") },
          { name: "cwd", command: "echo", cwd: "relative" }, { name: "cwd", command: "echo", cwd: "/tmp\u202e" }, { name: "kind", type: "pigeon", command: "echo" },
          { name: "web", url: "not a url" }, { name: "web", url: "ftp://example.com/x" }, { name: "web", url: "" , type: "http" },
          { name: "env", command: "echo", env: [] }, { name: "env", command: "echo", env: { "BAD NAME": "x" } }, { name: "env", command: "echo", env: { A: 5 } },
          { name: "env", command: "echo", env: { A: "vault:abc" } }, { name: "hdr", url: "http://127.0.0.1:9/x", headers: { "Bad Header": "x" } },
          { name: "hdr", url: "http://127.0.0.1:9/x", headers: { "X-A": "x\0y" } }, { name: "expo", command: "echo", exposure: "everything" },
          { name: "oauth", url: "http://127.0.0.1:9/x", oauth: { clientSecret: "s" } }, { name: "oauth", url: "http://127.0.0.1:9/x", oauth: "x" },
        ];
        await h.try("saveMcpServer", stdio);
        await h.try("saveMcpServer", { ...stdio, bots: [] });
        await h.try("saveMcpServer", { ...stdio, bots: ["no-such-bot"] });
        await h.try("saveMcpServer", { ...stdio, bots: "some" });
        for (const input of bad) await h.try("saveMcpServer", input && typeof input === "object" && !Array.isArray(input) ? { bots: "all", ...input } : input);
        const odd = (await h.part("mcp", (value) => value.some((one) => one.name === "env"))).find((one) => one.name === "env")?.id;
        const first = await h.call("saveMcpServer", { ...stdio, bots: "all" });
        await h.try("saveMcpServer", { ...stdio, bots: "all", name: "Fixture-Stdio" });
        const second = await h.call("saveMcpServer", { bots: "all", name: "fixture-web", url: web.url, headers: { "X-Api-Key": SECRET2 }, enabled: true, exposure: "deferred" });
        await h.part("mcp", (value) => value.length === 3);
        leaks(h, [SECRET, SECRET2], "leaks after saving servers");
        await h.call("testMcpServer", first);
        await h.call("testMcpServer", second);
        await h.try("testMcpServer", "no-such-server");
        await h.try("testMcpServer");
        h.keep("what the web server saw", web.seen.filter((method) => method !== "notifications/initialized"));
        h.keep("the key was sent", web.state.headers["x-api-key"] === SECRET2);
        // Edited: a new name; the same secret kept; a moved command asks for the secret again.
        await h.call("saveMcpServer", { id: first, ...stdio, name: "fixture-stdio-2" });
        await h.try("saveMcpServer", { id: first, name: "fixture-stdio-2", command: process.execPath, args: [STDIO, "stdio", "again"], env: { API_KEY: null, PLAIN_NAME: "plain" } });
        await h.try("saveMcpServer", { id: first, name: "fixture-stdio-2", command: process.execPath, args: [STDIO, "stdio", "again"], env: { API_KEY: SECRET, PLAIN_NAME: "plain" } });
        await h.try("saveMcpServer", { id: second, name: "fixture-stdio-2", url: web.url });
        await h.try("saveMcpServer", { id: "nope", name: "ghost", command: "echo" });
        await h.try("saveMcpServer", { name: "ghost", command: "echo" });
        await h.call("testMcpServer", first);
        await h.part("mcp", (value) => value.some((one) => one.name === "fixture-stdio-2"));
        // Switched off and on.
        await h.call("setMcpServerEnabled", first, false);
        await h.call("setMcpServerEnabled", first, "yes");
        await h.call("setMcpServerEnabled", first, true);
        await h.try("setMcpServerEnabled", "nope", true);
        await h.try("setMcpServerEnabled");
        await settle(h);
        await h.part("mcp");
        // A server that wants a sign-in, and one that can't be reached.
        const needs = await h.call("saveMcpServer", { bots: "all", name: "fixture-locked", url: locked.url });
        await h.call("testMcpServer", needs);
        const gone = await h.call("saveMcpServer", { bots: "all", name: "fixture-gone", url: "http://127.0.0.1:9/mcp" });
        await h.call("testMcpServer", gone);
        const broken = await h.call("saveMcpServer", { bots: "all", name: "fixture-broken", command: "/no/such/program-parity" });
        await h.call("testMcpServer", broken);
        // Signing in and out where there is nothing to sign in to.
        await h.try("signInMcpServer", first);
        await h.try("signInMcpServer", "nope");
        await h.try("signInMcpServer");
        await h.try("cancelMcpSignIn", first);
        await h.try("cancelMcpSignIn", "nope");
        await h.try("signOutMcpServer", first);
        await h.try("signOutMcpServer", second);
        await h.try("signOutMcpServer", "nope");
        await h.try("link.startMcpSignIn", first);
        await h.try("link.startMcpSignIn", "nope");
        await h.try("link.startMcpSignIn");
        await h.try("link.finishMcpSignIn", first, "botkins://mcp-auth?code=x&state=y");
        await h.try("link.finishMcpSignIn", "nope", "x");
        await h.try("link.adoptMcpSignIn", first, {});
        await h.try("link.adoptMcpSignIn", "nope", {});
        await h.try("link.adoptMcpSignIn");
        // The vault of keys these servers keep.
        const vault = await h.call("credentials");
        for (const entry of vault?.entries ?? []) h.keep("vault entry", { kind: entry.kind, usedBy: entry.usedBy, label: entry.label });
        await h.try("removeCredential", "nope");
        await h.try("removeCredential");
        await h.try("resetVault");
        const key = vault?.entries?.find((entry) => entry.usedBy === "fixture-web");
        await h.try("removeCredential", key?.id);
        await h.try("removeCredential", key?.id);
        await h.call("credentials");
        await h.part("mcp", (value) => value.find((one) => one.name === "fixture-web")?.needs?.length > 0);
        leaks(h, [SECRET, SECRET2], "leaks after the vault changed");
        // Removed, and removed again.
        await h.call("removeMcpServer", second);
        await h.try("removeMcpServer", second);
        await h.try("removeMcpServer");
        await h.call("credentials");
        await h.part("mcp", (value) => !value.some((one) => one.id === second));
        for (const id of [first, needs, gone, broken, odd]) await h.call("removeMcpServer", id);
        await h.call("credentials");
        await h.part("mcp", (value) => value.length === 0);
        leaks(h, [SECRET, SECRET2], "leaks at the end");
      } finally {
        await web.close();
        await locked.close();
      }
    },
  },
  {
    name: "MCP servers imported from JSON",
    host,
    async run(h) {
      const stdio = { command: process.execPath, args: [STDIO, "stdio"] };
      await h.try("importMcpServers", JSON.stringify({ mcpServers: { zero: stdio } }));
      await h.try("importMcpServers", JSON.stringify({ mcpServers: { zero: stdio } }), { bots: ["no-such-bot"] });
      await h.try("importMcpServers", JSON.stringify({ mcpServers: { zero: stdio } }), { bots: [] });
      await h.call("importMcpServers", JSON.stringify({ mcpServers: { "one": { ...stdio, env: { TOKEN: SECRET } }, "two words!": stdio, "three": { url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer " + SECRET2 } } } }), ALL);
      await h.call("importMcpServers", JSON.stringify({ mcpServers: { ONE: stdio, four: { ...stdio, cwd: "/tmp" } } }), ALL);
      await h.call("importMcpServers", JSON.stringify({ servers: { vscode: { type: "stdio", ...stdio } } }), ALL);
      await h.call("importMcpServers", JSON.stringify({ five: stdio }), ALL);
      await h.try("importMcpServers", { mcpServers: { six: stdio } }, ALL);
      for (const bad of ["", "not json", "[]", "{}", '{"mcpServers":{}}', '{"mcpServers":[]}', '{"mcpServers":{"x":5}}', '{"mcpServers":{"x":[]}}', '{"mcpServers":{"x":{}}}',
        '{"mcpServers":{"x":{"command":"echo","args":"a"}}}', '{"mcpServers":{"ok":{"command":"echo"},"bad":{"command":""}}}', 5, null]) await h.try("importMcpServers", bad, ALL);
      await h.call("importMcpServers", JSON.stringify({ mcpServers: { "-lead": stdio } }), ALL);
      await h.call("importMcpServers", JSON.stringify({ mcpServers: { ["n".repeat(60)]: stdio } }), ALL);
      await h.part("mcp", (value) => value.length >= 8);
      leaks(h, [SECRET, SECRET2], "leaks after import");
      // Limits: 50 servers.
      const many = Object.fromEntries(Array.from({ length: 52 }, (_, index) => ["bulk" + index, stdio]));
      await h.call("importMcpServers", JSON.stringify({ mcpServers: many }), ALL);
      await h.try("saveMcpServer", { bots: "all", name: "one-too-many", ...stdio });
      const list = await h.part("mcp", (value) => value.length === 50);
      h.keep("how many", list.length);
      await win(h, "importMcpServerFile");
      leaks(h, [SECRET, SECRET2], "leaks at the end");
    },
  },
  {
    name: "plugins from a local marketplace",
    host,
    ignore: {
      "marketplaces\\.ok\\[[0-4]\\]\\.(error|updatedAt)": "The built-in marketplaces are read from the internet, which a trial may not reach: what they say about that is the HTTP client's own.",
      "marketplaces\\.ok\\[[0-4]\\]\\.count": "The built-in marketplaces hold nothing without the internet.",
      "credentials\\.ok\\.protection$": "The trial's vault key sits in a file in JS and is wrapped by a host key in Rust.",
    },
    async run(h) {
      const folder = join(h.host.root, "home", "fixtures");
      const mk = join(folder, "mk");
      market(mk);
      const bot = await start(h);
      await h.call("plugins.marketplaces");
      await h.try("plugins.addMarketplace", "relative/path");
      await h.try("plugins.addMarketplace", join(folder, "nothing-here"));
      await h.try("plugins.addMarketplace", "ftp://example.com/x");
      await h.try("plugins.addMarketplace", "http://example.com/x");
      await h.try("plugins.addMarketplace", folder);
      await h.try("plugins.addMarketplace", 5);
      await h.try("plugins.addMarketplace");
      const added = await h.call("plugins.addMarketplace", mk);
      await h.try("plugins.addMarketplace", mk);
      await h.call("plugins.marketplaces");
      await h.try("plugins.removeMarketplace", "botkins");
      await h.try("plugins.removeMarketplace", "nope");
      await h.try("plugins.removeMarketplace");
      const list = await h.call("plugins.browse", { marketplace: added.id });
      await h.call("plugins.browse", { marketplace: added.id, query: "HELLO" });
      await h.call("plugins.browse", { marketplace: added.id, query: "zzz" });
      await h.try("plugins.browse", { marketplace: added.id, query: "x".repeat(201) });
      await h.try("plugins.browse", { marketplace: added.id, cursor: "1" });
      await h.try("plugins.browse", { marketplace: 5 });
      await h.call("plugins.browse", "greet");
      // Looked at.
      const greeter = await h.call("plugins.preview", "greeter@" + added.id);
      const keyed = await h.call("plugins.preview", "keyed@" + added.id);
      await h.try("plugins.preview", "broken@" + added.id);
      await h.try("plugins.preview", "far@" + added.id);
      await h.try("plugins.preview", "nope@" + added.id);
      await h.try("plugins.preview", "greeter");
      await h.try("plugins.preview", "greeter@nope");
      await h.try("plugins.preview", 5);
      await h.try("plugins.preview");
      // Installed.
      await h.try("plugins.install", "greeter@" + added.id);
      await h.try("plugins.install", "greeter@" + added.id, {});
      await h.try("plugins.install", "greeter@" + added.id, { revision: "abc" });
      await h.try("plugins.install", "greeter@" + added.id, { revision: "0".repeat(64) });
      await h.try("plugins.install", "greeter@" + added.id, { revision: greeter.revision, bots: [] });
      await h.try("plugins.install", "greeter@" + added.id, { revision: greeter.revision, bots: ["nope"] });
      await h.try("plugins.install", "greeter@" + added.id, { revision: greeter.revision, bots: "some" });
      await h.call("plugins.install", "greeter@" + added.id, { revision: greeter.revision, bots: [bot.id] });
      await h.try("plugins.install", "greeter@" + added.id, { revision: greeter.revision });
      await h.try("plugins.install", "keyed@" + added.id, { revision: keyed.revision, config: { API_TOKEN: 5 } });
      await h.try("plugins.install", "keyed@" + added.id, { revision: keyed.revision, config: { NOT_THERE: "x" } });
      await h.try("plugins.install", "keyed@" + added.id, { revision: keyed.revision, config: { API_TOKEN: "x".repeat(4001) } });
      await h.try("plugins.install", "keyed@" + added.id, { revision: keyed.revision, config: [] });
      await h.call("plugins.install", "keyed@" + added.id, { revision: keyed.revision, bots: "all", config: { API_TOKEN: SECRET, REGION: "us" } });
      await h.part("plugins", (value) => value.length === 2);
      await h.call("plugins.browse", { marketplace: added.id });
      leaks(h, [SECRET], "leaks after install");
      // Configured: a secret, a plain value, taken away.
      await h.call("plugins.configure", "keyed@" + added.id, { API_TOKEN: SECRET2 });
      await h.call("plugins.configure", "keyed@" + added.id, { REGION: null });
      await h.try("plugins.configure", "keyed@" + added.id, { API_TOKEN: 5 });
      await h.try("plugins.configure", "keyed@" + added.id, { OTHER: "x" });
      await h.try("plugins.configure", "keyed@" + added.id, "text");
      await h.try("plugins.configure", "keyed@" + added.id, null);
      await h.try("plugins.configure", "nope@" + added.id, { API_TOKEN: "x" });
      await h.try("plugins.configure", "keyed@" + added.id);
      await settle(h);
      await h.part("plugins");
      leaks(h, [SECRET, SECRET2], "leaks after configure");
      const vault = await h.call("credentials");
      for (const entry of vault?.entries ?? []) h.keep("vault entry", { kind: entry.kind, label: entry.label });
      // Switched.
      await h.call("plugins.setEnabled", "greeter@" + added.id, false);
      await h.call("plugins.setEnabled", "greeter@" + added.id, true);
      await h.try("plugins.setEnabled", "greeter@" + added.id, "yes");
      await h.try("plugins.setEnabled", "greeter@" + added.id);
      await h.try("plugins.setEnabled", "nope@" + added.id, true);
      await h.try("plugins.setEnabled", "greeter@" + added.id, true, { revision: "0".repeat(64) });
      await h.try("plugins.setEnabled", "greeter@" + added.id, true, { revision: greeter.revision });
      await h.try("plugins.setEnabled", "greeter@" + added.id, true, "text");
      await h.call("plugins.setBots", "greeter@" + added.id, "all");
      await h.call("plugins.setBots", "greeter@" + added.id, [bot.id]);
      await h.try("plugins.setBots", "greeter@" + added.id, []);
      await h.try("plugins.setBots", "greeter@" + added.id, ["nope"]);
      await h.try("plugins.setBots", "greeter@" + added.id, "some");
      await h.try("plugins.setBots", "greeter@" + added.id, [bot.id], { revision: "0".repeat(64) });
      await h.try("plugins.setBots", "nope@" + added.id, "all");
      await settle(h);
      await h.part("plugins");
      await h.part("skills");
      // Updated: the marketplace has a new version.
      await h.try("plugins.update", "greeter@" + added.id);
      await h.try("plugins.update", "greeter@" + added.id, { revision: greeter.revision });
      market(mk, { version: "1.1.0" });
      await h.call("plugins.refresh");
      const newer = await h.call("plugins.preview", "greeter@" + added.id);
      h.keep("the revision changed", newer.revision !== greeter.revision);
      await h.try("plugins.update", "greeter@" + added.id, { revision: greeter.revision });
      await h.call("plugins.update", "greeter@" + added.id, { revision: newer.revision });
      await h.try("plugins.update", "nope@" + added.id, { revision: newer.revision });
      const newKeyed = await h.call("plugins.preview", "keyed@" + added.id);
      await h.call("plugins.update", "keyed@" + added.id, { revision: newKeyed.revision });
      await h.part("plugins", (value) => value.every((plugin) => plugin.version === "1.1.0"));
      leaks(h, [SECRET, SECRET2], "leaks after update");
      // Removed.
      await h.call("plugins.uninstall", "keyed@" + added.id);
      await h.try("plugins.uninstall", "keyed@" + added.id);
      await h.try("plugins.uninstall");
      await h.call("plugins.uninstall", "greeter@" + added.id);
      await h.part("plugins", (value) => value.length === 0);
      const after = await h.call("credentials");
      h.keep("the key went with the plugin", (after?.entries ?? []).length);
      await h.call("plugins.removeMarketplace", added.id);
      await h.call("plugins.removeMarketplace", added.id);
      await h.call("plugins.marketplaces");
      leaks(h, [SECRET, SECRET2], "leaks at the end");
    },
  },
  {
    name: "plugins from a folder and a git repository",
    host,
    ignore: {
      "marketplaces\\.ok\\[[0-4]\\]\\.(error|updatedAt|count)": "The built-in marketplaces are read from the internet, which a trial may not reach.",
    },
    async run(h) {
      const folder = join(h.host.root, "home", "fixtures");
      const bot = await start(h);
      const one = join(folder, "one");
      write(one, { ".claude-plugin/plugin.json": { name: "folder-plugin", version: "0.1.0", userConfig: { TOKEN: { sensitive: true } } }, "skills/ski/SKILL.md": "---\nname: ski\ndescription: Skis\n---\n\nGo.\n" });
      // A folder is added as it is, and again, and one that is no plugin.
      await h.try("plugins.addFolder", join(folder, "nothing"));
      await h.try("plugins.addFolder", folder);
      await h.try("plugins.addFolder", "relative");
      await h.try("plugins.addFolder", 5);
      await h.try("plugins.addFolder");
      const added = await h.call("plugins.addFolder", one, { bots: [bot.id] });
      await h.try("plugins.addFolder", one);
      await h.try("plugins.addFolder", one, { bots: ["nope"] });
      await h.part("plugins", (value) => value.length === 1);
      await h.call("plugins.browse", { marketplace: "folder" });
      await h.call("plugins.configure", added?.id, { TOKEN: SECRET });
      await h.call("plugins.setEnabled", added?.id, false);
      await settle(h);
      await h.part("plugins");
      leaks(h, [SECRET], "leaks after configure");
      await win(h, "pickPluginFolder");
      // A marketplace that is a git repository: its plugin keeps a .git folder, which is refused.
      const repo = join(folder, "repo");
      market(repo, { name: "git-market" });
      execFileSync("git", ["init", "--quiet", repo]);
      const git = await h.call("plugins.addMarketplace", repo);
      const listing = await h.call("plugins.browse", { marketplace: git.id });
      const greeter = await h.try("plugins.preview", "greeter@" + git.id);
      await h.try("plugins.install", "greeter@" + git.id, { revision: greeter?.revision ?? "0".repeat(64) });
      // A plugin folder that is a git repository itself.
      const inner = join(folder, "inner");
      write(inner, { ".claude-plugin/plugin.json": { name: "inner-plugin" } });
      execFileSync("git", ["init", "--quiet", inner]);
      const innerAdded = await h.call("plugins.addFolder", inner);
      h.keep("how many plugins were listed", listing?.plugins?.length);
      await h.part("plugins", (value) => value.length === 3);
      await h.call("plugins.uninstall", added?.id);
      await h.try("plugins.uninstall", added?.id);
      await h.call("plugins.uninstall", innerAdded?.id);
      await h.call("plugins.uninstall", "greeter@" + git.id);
      await h.call("plugins.removeMarketplace", git.id);
      await h.part("plugins", (value) => value.length === 0);
      await h.call("plugins.marketplaces");
      leaks(h, [SECRET], "leaks at the end");
    },
  },
  {
    name: "permissions, tool policy and the wallet profile",
    host,
    ignore: {
      "credentials\\.ok\\.protection$": "The trial's vault key sits in a file in JS and is wrapped by a host key in Rust.",
    },
    async run(h) {
      const bot = await start(h);
      await h.call("permissionsOverview");
      // The tool policy of the whole computer, by family.
      await h.call("hostToolPolicy");
      for (const family of ["payments", "mcp", "mcp:parity", "Parity", "nope", "", 5, null]) await h.try("hostToolPolicy", family);
      for (const [family, setting] of [["payments", "always"], ["payments", "deferred"], ["payments", "off"], ["payments", "ALWAYS"], ["payments", "yes"], ["payments", 5], ["mcp", "off"], ["mcp:parity", "always"], ["nope", "off"], ["", "off"], [5, "off"], [null, "off"]])
        await h.try("setHostToolPolicy", family, setting);
      await h.call("hostToolPolicy");
      await h.try("hostToolPolicy", "payments");
      await h.try("hostToolPolicy", "mcp");
      await h.try("setHostToolPolicy", "payments", "default");
      await h.try("setHostToolPolicy", "payments", null);
      await h.try("setHostToolPolicy", "mcp");
      await h.try("setHostToolPolicy");
      await h.try("setHostToolPolicy", "mcp", "off", { auto: true });
      await h.call("hostToolPolicy");
      await h.call("setHostToolPolicy", "mcp", null);
      await h.call("hostToolPolicy");
      // A server of the person's own gives a family of its own, named by the server.
      await h.try("saveMcpServer", { name: "Parity", command: "echo", ...ALL });
      await h.part("mcp", (value) => value.length === 1);
      await h.try("hostToolPolicy", "parity");
      await h.try("setHostToolPolicy", "PARITY", "always");
      await h.try("hostToolPolicy", "Parity");
      await h.call("hostToolPolicy");
      await h.call("permissionsOverview");
      // Approvals, of one chat and of every chat.
      const chat = await h.call("createChat", bot.id);
      await h.try("clearApprovals", chat);
      await h.try("clearApprovals", chat);
      await h.try("clearApprovals", "nope");
      await h.try("clearApprovals", 5);
      await h.try("clearApprovals", {});
      await h.try("clearApprovals");
      await h.try("clearApprovals", null);
      await h.call("permissionsOverview");
      // The wallet profile: empty, then saved, then changed and refused.
      const empty = await h.call("walletProfile");
      await h.try("walletProfile", "extra");
      const contact = { name: "Parity Person", email: "parity.person@example.invalid", phone: "+1 (555) 010-0199" };
      const home = { id: "", label: "Home", name: "Parity Person", line1: "1 Made Up Way", line2: "", city: "Nowhere", region: "ZZ", postalCode: "00000", country: "us" };
      const work = { id: "", label: "Work", name: "Parity Person", line1: "2 Made Up Way", line2: "Floor 3", city: "Nowhere", region: "", postalCode: "", country: "GB" };
      // (The window's own call has no check of the shape: the checks of the vault itself are asked there.)
      const bad = async (_label, profile) => win(h, "walletSaveProfile", { revision: empty.revision, ...profile });
      for (const profile of [null, "text", 5, [], {}, { revision: 0 }, { revision: -1, contact, addresses: [] }, { revision: 1.5, contact, addresses: [] }, { revision: "0", contact, addresses: [] }, { revision: 3, contact, addresses: [], defaultAddressId: null }, { revision: 0, contact: { name: 5 }, addresses: [], defaultAddressId: null }, { revision: 0, contact, addresses: [{ id: "", extra: "x" }], defaultAddressId: null }, { revision: 0, contact, addresses: [], defaultAddressId: 5 }, { revision: 0, contact, addresses: [] }])
        await h.try("walletSaveProfile", profile);
      await h.try("walletSaveProfile");
      await h.try("walletSaveProfile", { revision: 0, contact, addresses: [], defaultAddressId: null }, "more");
      await bad("", { contact: { name: "x", extra: 1 }, addresses: [] });
      await bad("", { contact: { ...contact, email: "nobody" }, addresses: [] });
      await bad("", { contact: { ...contact, phone: "abc" }, addresses: [] });
      await bad("", { contact: { ...contact, phone: "12" }, addresses: [] });
      await bad("", { contact: { ...contact, name: "x".repeat(101) }, addresses: [] });
      await bad("", { contact: { ...contact, name: "bad\u0007name" }, addresses: [] });
      await bad("", { contact: { ...contact, name: 5 }, addresses: [] });
      await bad("", { contact, addresses: "none" });
      await bad("", { contact, addresses: [{ ...home, id: 5 }] });
      await bad("", { contact, addresses: [{ ...home, id: "unknown" }] });
      await bad("", { contact, addresses: [{ ...home, line1: "" }] });
      await bad("", { contact, addresses: [{ ...home, country: "ZZ" }] });
      await bad("", { contact, addresses: [{ ...home, country: "USA" }] });
      await bad("", { contact, addresses: [{ ...home, postalCode: "!!" }] });
      await bad("", { contact, addresses: [{ ...home, extra: 1 }] });
      await bad("", { contact, addresses: [{ ...home, label: "x".repeat(41) }] });
      await bad("", { contact, addresses: Array.from({ length: 26 }, () => ({ ...home })) });
      await bad("", { contact, addresses: [home], defaultAddressId: 5 });
      await bad("", { contact, addresses: [home], defaultAddressId: "unknown" });
      await bad("", { contact, addresses: [], defaultAddressId: "x" });
      await bad("", { contact, addresses: [home], extra: true });
      const saved = await h.call("walletSaveProfile", { revision: empty.revision, contact, addresses: [home, work], defaultAddressId: "" });
      await h.try("walletSaveProfile", { revision: empty.revision, contact, addresses: [], defaultAddressId: null });
      h.keep("the default is the first new one", saved?.defaultAddressId === saved?.addresses?.[0]?.id);
      await h.call("walletProfile");
      leaks(h, [contact.email, "1 Made Up Way", "2 Made Up Way", "+1 (555) 010-0199"], "leaks of the profile");
      const [first, second] = saved?.addresses ?? [];
      await h.try("walletSaveProfile", { revision: saved.revision, contact, addresses: [first, first], defaultAddressId: null });
      const second2 = await h.call("walletSaveProfile", { revision: saved.revision, contact: { name: "", email: "", phone: "" }, addresses: [second, { ...first, line2: "Flat 1" }], defaultAddressId: second?.id ?? "" });
      await h.try("walletSaveProfile", { revision: second2.revision, contact, addresses: [second2.addresses[0]], defaultAddressId: first?.id ?? "" });
      const vault = await h.call("credentials");
      h.keep("what the vault lists of the profile", (vault?.entries ?? []).map((entry) => ({ kind: entry.kind, label: entry.label })));
      await h.call("walletSaveProfile", { revision: second2.revision, contact: { name: "", email: "", phone: "" }, addresses: [], defaultAddressId: null });
      await h.call("walletProfile");
      await settle(h);
      await h.part("credentials");
      leaks(h, [contact.email, "1 Made Up Way", "2 Made Up Way"], "leaks of the cleared profile");
      // What a trial window may do with the same.
      await win(h, "walletProfile");
      await win(h, "permissionsOverview");
      await win(h, "hostToolPolicy", "payments");
      await win(h, "setHostToolPolicy", "payments", "deferred");
      await win(h, "clearApprovals");
    },
  },
  {
    name: "tool catalogue, Composio and the wallets without a sign-in",
    host,
    ignore: {
      "credentials\\.ok\\.protection$": "The trial's vault key sits in a file in JS and is wrapped by a host key in Rust.",
    },
    async run(h) {
      const bot = await start(h);
      // The catalogue of tool servers: listed, added by a tap, by a key, refused.
      const list = await h.call("mcpCatalog.list");
      h.keep("how many apps the catalogue holds", list?.entries?.length);
      await h.try("mcpCatalog.add");
      await h.try("mcpCatalog.add", 5);
      await h.try("mcpCatalog.add", "nope", ALL);
      await h.try("mcpCatalog.add", "context7", 5);
      await h.try("mcpCatalog.add", "context7", []);
      await h.try("mcpCatalog.add", "context7");
      await h.try("mcpCatalog.add", "himalaya", ALL);
      await h.try("mcpCatalog.add", "render", ALL);
      await h.try("mcpCatalog.add", "render", { ...ALL, keys: [] });
      await h.try("mcpCatalog.add", "render", { ...ALL, keys: { other: "x" } });
      await h.try("mcpCatalog.add", "render", { ...ALL, keys: { key: 5 } });
      await h.try("mcpCatalog.add", "render", { ...ALL, keys: { key: "two\nlines" } });
      await h.try("mcpCatalog.add", "render", { ...ALL, keys: { key: "x".repeat(8001) } });
      await h.try("mcpCatalog.add", "render", { ...ALL, keys: { key: "   " } });
      await h.try("mcpCatalog.add", "firecrawl", { ...ALL, keys: { key: SECRET } });
      await h.try("mcpCatalog.add", "firecrawl", { ...ALL, confirm: "npx firecrawl-mcp", keys: { key: SECRET } });
      await h.call("mcpCatalog.add", "context7", { ...ALL, label: "First" });
      await h.call("mcpCatalog.add", "context7", { ...ALL, label: "Second" });
      await h.try("mcpCatalog.add", "context7", { bots: ["nope"] });
      await h.call("mcpCatalog.add", "render", { ...ALL, keys: { key: SECRET } });
      await h.call("mcpCatalog.add", "render", { keys: { key: SECRET2 } });
      await h.call("mcpCatalog.add", "notion", ALL);
      await h.part("mcp", (value) => value.length === 3);
      leaks(h, [SECRET, SECRET2], "leaks after the catalogue");
      const after = await h.call("mcpCatalog.list");
      h.keep("what the catalogue says of the apps added", (after?.entries ?? []).filter((entry) => entry.added || entry.accounts?.length).map((entry) => ({ id: entry.id, added: entry.added, keysSet: entry.keysSet, signedIn: entry.signedIn, accounts: (entry.accounts ?? []).map((a) => ({ name: a.serverName, label: a.label, shared: a.shared, mine: a.mine, enabled: a.enabled, keysSet: a.keysSet })) })));
      const accounts = (after?.entries ?? []).flatMap((entry) => (entry.accounts ?? []).map((a) => a.serverId));
      // Mail, as far as it is refused before a program is fetched.
      await h.try("mcpCatalog.addMail");
      await h.try("mcpCatalog.addMail", 5, "x");
      await h.try("mcpCatalog.addMail", {}, "x");
      await h.try("mcpCatalog.addMail", { provider: "nope", email: "a@example.invalid" }, "x");
      await h.try("mcpCatalog.addMail", { provider: "custom", email: "nobody" }, "x");
      await h.try("mcpCatalog.addMail", { provider: "gmail", email: "a@example.invalid", serverId: accounts[0] }, "x");
      await h.try("mcpCatalog.addMail", { provider: "gmail", email: "a@example.invalid" });
      await h.try("mcpCatalog.addMail", { provider: "gmail", email: "a@example.invalid" }, 5);
      await h.try("mcpCatalog.addMail", { provider: "gmail", email: "a@example.invalid" }, "two\nlines");
      await h.try("mcpCatalog.addMail", { provider: "gmail", email: "a@example.invalid" }, "x".repeat(4001));
      // Taken away again.
      await h.try("mcpCatalog.removeAccount");
      await h.try("mcpCatalog.removeAccount", "nope");
      await h.try("mcpCatalog.removeAccount", 5);
      for (const id of accounts) await h.call("mcpCatalog.removeAccount", id);
      await h.try("mcpCatalog.removeAccount", accounts[0]);
      await h.part("mcp", (value) => value.length === 0);
      await h.call("mcpCatalog.list");
      await win(h, "mcpCatalog.list");
      // Composio, with no key: nothing is connected and nothing is asked of its server that a key would be needed for.
      await h.try("composio.catalog");
      await h.try("composio.catalog", "nope");
      for (const method of ["composio.connected", "composio.accounts"]) {
        await h.try(method);
        await h.try(method, "nope");
        await h.try(method, 5);
      }
      await h.try("composio.connect");
      await h.try("composio.connect", "gmail");
      await h.try("composio.connect", 5);
      await h.try("composio.removeAccount");
      await h.try("composio.removeAccount", "nope");
      await h.try("composio.removeAccount", 5);
      await h.try("composio.cardOpen");
      await h.try("composio.cardOpen", "nope");
      await h.try("composio.cardCheck");
      await h.try("composio.cardCheck", "nope");
      // The wallet of Link, signed out: what it says and what it refuses.
      await h.call("linkWalletStatus");
      await h.call("linkWalletStatus", { refresh: true });
      await h.try("linkWalletStatus", 5);
      await h.try("linkWalletList");
      await h.try("linkWalletList", { includeHistory: false });
      await h.try("linkWalletAudit");
      await h.try("linkWalletAudit", { limit: 5 });
      await h.try("linkWalletAudit", { limit: -1 });
      await h.try("linkWalletAudit", { limit: "x" });
      await h.try("linkWalletCancel");
      await h.try("linkWalletCancel", "nope");
      await h.try("linkWalletCancel", 5);
      await h.try("linkWalletConnectPoll");
      await h.try("linkWalletConnectPoll", "nope");
      await h.try("linkWalletConnectPoll", 5);
      await h.try("linkWalletConnectCancel");
      await h.try("linkWalletDisconnect");
      await h.try("linkWalletDisconnect");
      await h.call("linkWalletStatus");
      await h.call("hostToolPolicy", "payments");
      // The wallet of Shop, signed out. Connecting is a sign-in in a browser, which is left alone.
      await h.call("shopWalletStatus");
      for (const input of [undefined, null, 5, "text", [], {}, { action: "nope" }, { action: "verify" }, { action: "verify", id: "nope" }, { action: "verify", id: 5 }, { action: "verify", id: null }, { action: "verify", id: true }, { action: "verify", id: {} }, { action: "verify", id: [] }, { action: "revoke", id: 5 }, { action: "revoke", id: "nope" }, { action: "revoke" }, { action: "refresh" }, { action: "disconnect" },
        { action: "grant" }, { action: "grant", shop: "example.invalid", currency: "USD", perOrder: 5, limit: 50, period: "month", intent: "x".repeat(120) },
        { action: "grant", shop: "example.invalid", currency: "usd", perOrder: 5, limit: 50, period: "month", intent: "x".repeat(120) },
        { action: "grant", shop: "example.invalid", currency: "USD", perOrder: 500, limit: 50, period: "month", intent: "x".repeat(120) },
        { action: "grant", shop: "example.invalid", currency: "USD", perOrder: 5, limit: 50, period: "never", intent: "x".repeat(120) },
        { action: "grant", shop: "example.invalid", currency: "USD", perOrder: 5, limit: 50, period: "total", intent: "short" }])
        await h.try("shopWalletAction", ...(input === undefined ? [] : [input]));
      await h.call("shopWalletStatus");
      leaks(h, [SECRET, SECRET2], "leaks at the end");
    },
  },
  {
    name: "a team member's phone: tools, plugins and what stays the owner's",
    host,
    ignore: {
      "marketplaces\\.ok\\[[0-4]\\]\\.(error|updatedAt|count)": "The built-in marketplaces are read from the internet, which a trial may not reach.",
      "credentials\\.ok\\.protection$": "The trial's vault key sits in a file in JS and is wrapped by a host key in Rust.",
    },
    async run(h) {
      const bot = await start(h);
      const folder = join(h.host.root, "home", "fixtures");
      const mk = join(folder, "mk");
      market(mk);
      const added = await h.call("plugins.addMarketplace", mk);
      const greeter = await h.call("plugins.preview", "greeter@" + added.id);
      const keyed = await h.call("plugins.preview", "keyed@" + added.id);
      // The owner's own tool, which the member may not change.
      await h.call("saveMcpServer", { name: "owners", command: "echo", ...ALL });
      await h.part("mcp", (value) => value.length === 1);
      const owners = h.parts.mcp?.[0]?.id;
      const base = { agents: ["view", "chat", "create"], today: ["view", "use"], skills: ["read", "use"], settings: [] };
      await h.call("link.team.saveRole", { id: "r_7A8B9C0D1E", name: "Maker", perms: { ...base, mcp: ["view", "use", "create"], plugins: ["view", "use", "install", "manage", "uninstall"] }, bots: [bot.id] });
      await h.call("link.team.saveRole", { id: "r_7A8B9C0D1F", name: "Viewer", perms: { ...base, mcp: ["view"], plugins: ["view"] }, bots: [bot.id] });
      await h.call("link.team.saveGroup", { id: "g_maker", name: "Maker", roleId: "r_7A8B9C0D1E" });
      await h.call("link.team.saveGroup", { id: "g_viewer", name: "Viewer", roleId: "r_7A8B9C0D1F" });
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      h.known["<code>"] = invite.code;
      const maker = await memberPhone(h, invite, "Maker", { group: "g_maker" });
      const viewer = await memberPhone(h, invite, "Viewer", { group: "g_viewer" });
      // A member's own account of an app is named with a short mark of their (random) id.
      const team = await h.raw("link.team.get");
      h.known["<mark>"] = createHash("sha256").update(team.people.find((one) => one.name === "Maker").id).digest("hex").slice(0, 4);
      // What stays the owner's.
      for (const phone of [maker, viewer]) {
        for (const [method, ...args] of [
          ["hostToolPolicy"], ["hostToolPolicy", "payments"], ["setHostToolPolicy", "payments", "off"], ["permissionsOverview"], ["walletProfile"], ["walletSaveProfile", { revision: 0, contact: {}, addresses: [], defaultAddressId: null }],
          ["shopWalletStatus"], ["shopWalletAction", { action: "refresh" }], ["linkWalletStatus"], ["linkWalletList"], ["linkWalletAudit"], ["linkWalletDisconnect"], ["composio.catalog"], ["composio.connected"], ["composio.cardOpen", "x"],
          ["link.credentials.save", { label: "x", value: "y" }], ["link.credentials.grants"], ["link.credentials.audit"], ["link.credentials.managers"], ["link.recipients.list"], ["link.otp.list"],
          ["importMcpServers", "{}", ALL], ["plugins.addFolder", join(folder, "nothing")], ["claudeArtifacts.status"], ["claudeArtifacts.setModel", "opus"], ["claudeArtifacts.setBotApproval", bot.id, true], ["claudeArtifacts.revokeBotApproval", bot.id],
        ])
          await phone.try(method, ...args);
      }
      // (A member who may manage plugins may also add and take away a marketplace: asked of the other here.)
      await viewer.try("plugins.addMarketplace", mk);
      await viewer.try("plugins.removeMarketplace", added.id);
      // Tools: what a member may add and change.
      await viewer.try("mcpCatalog.list");
      await viewer.try("mcpCatalog.add", "context7", ALL);
      await viewer.try("saveMcpServer", { name: "viewers", command: "echo", ...ALL });
      await maker.try("mcpCatalog.list");
      await maker.try("mcpCatalog.add", "context7", { ...ALL, shared: true });
      await maker.try("mcpCatalog.add", "render", { ...ALL, keys: { key: SECRET } });
      await maker.try("mcpCatalog.addMail", { provider: "gmail", email: "a@example.invalid" });
      await maker.try("saveMcpServer", { name: "makers", command: "echo", ...ALL });
      await maker.try("saveMcpServer", { name: "makers", command: "echo", bots: [bot.id] });
      await maker.try("saveMcpServer", { name: "makers", command: "echo", bots: [bot.id] });
      await h.part("mcp", (value) => value.length === 4);
      const mine = (h.parts.mcp ?? []).filter((server) => ["makers", "context7", "render"].some((name) => server.name.startsWith(name))).map((server) => server.id);
      leaks(h, [SECRET], "leaks after the member's key");
      const own = (h.parts.mcp ?? []).find((server) => server.name === "makers")?.id;
      for (const method of ["setMcpServerEnabled", "removeMcpServer", "testMcpServer", "signInMcpServer", "cancelMcpSignIn", "signOutMcpServer", "link.startMcpSignIn", "link.finishMcpSignIn"]) {
        await maker.try(method, owners, ...(method === "setMcpServerEnabled" ? [false] : []));
        await maker.try(method, "nope", ...(method === "setMcpServerEnabled" ? [false] : []));
        await viewer.try(method, own, ...(method === "setMcpServerEnabled" ? [false] : []));
      }
      await maker.try("setMcpServerEnabled", own, false);
      await maker.try("setMcpServerEnabled", own, true);
      await maker.try("link.startMcpSignIn", own);
      await maker.try("mcpCatalog.removeAccount", owners);
      await viewer.try("mcpCatalog.removeAccount", own);
      await maker.try("mcpCatalog.removeAccount", own);
      for (const id of mine) await maker.try("mcpCatalog.removeAccount", id);
      await maker.try("removeMcpServer", own);
      await h.part("mcp", (value) => value.length === 1);
      // Plugins: browsed by both, installed and changed by the one who may.
      await viewer.try("plugins.marketplaces");
      await viewer.try("plugins.browse", { marketplace: added.id });
      await viewer.try("plugins.preview", "greeter@" + added.id);
      await viewer.try("plugins.install", "greeter@" + added.id, { revision: greeter.revision, bots: [bot.id] });
      await maker.try("plugins.install", "greeter@" + added.id, { revision: greeter.revision, bots: [bot.id] });
      await maker.try("plugins.install", "keyed@" + added.id, { revision: keyed.revision, bots: [bot.id], config: { API_TOKEN: SECRET2 } });
      await h.part("plugins", (value) => value.length === 2);
      leaks(h, [SECRET2], "leaks after the member's plugin setting");
      await viewer.try("plugins.configure", "keyed@" + added.id, { REGION: "us" });
      await maker.try("plugins.configure", "keyed@" + added.id, { REGION: "us" });
      await viewer.try("plugins.setEnabled", "greeter@" + added.id, false);
      await maker.try("plugins.setEnabled", "greeter@" + added.id, false);
      await maker.try("plugins.setBots", "greeter@" + added.id, "all");
      await maker.try("plugins.setBots", "greeter@" + added.id, [bot.id]);
      await viewer.try("plugins.uninstall", "greeter@" + added.id);
      await maker.try("plugins.uninstall", "greeter@" + added.id);
      await maker.try("plugins.uninstall", "keyed@" + added.id);
      await h.part("plugins", (value) => value.length === 0);
      await h.part("credentials", (value) => value.length === 0);
      // The marketplace, added and taken away by the one who may.
      await maker.try("plugins.addMarketplace", mk);
      await maker.try("plugins.removeMarketplace", "botkins");
      await maker.try("plugins.removeMarketplace", added.id);
      await maker.try("plugins.addMarketplace", mk);
      // Approvals of a chat.
      await maker.try("clearApprovals", "nope");
      await maker.try("clearApprovals");
      await viewer.try("clearApprovals");
      leaks(h, [SECRET, SECRET2], "leaks at the end");
    },
  },
  {
    name: "Claude artifacts' settings without a sign-in",
    host,
    async run(h) {
      const bot = await start(h, "Zed");
      const other = await start(h, "Abe");
      // No Claude Code on a trial host: it says so, asking again or not, and nothing is looked for.
      await h.call("claudeArtifacts.status");
      await h.call("claudeArtifacts.status", true);
      await h.try("claudeArtifacts.status", "yes");
      // The model: the three names, nothing at all for the default, and anything else refused.
      for (const model of ["opus", "haiku", "sonnet", "", null, "gpt", "Opus", 5, {}, []]) await h.try("claudeArtifacts.setModel", model);
      await h.try("claudeArtifacts.setModel");
      await h.try("claudeArtifacts.setModel", "opus");
      await h.part("settings", (value) => value.claudeArtifactModel === "opus");
      await h.call("claudeArtifacts.status");
      // A standing yes for a bot: given, given again, taken away, and the refusals.
      await h.try("claudeArtifacts.setBotApproval", bot.id, true);
      await h.try("claudeArtifacts.setBotApproval", bot.id, true);
      await h.try("claudeArtifacts.setBotApproval", other.id, true);
      await h.try("claudeArtifacts.setBotApproval", other.id, "yes");
      await h.try("claudeArtifacts.setBotApproval", other.id);
      await h.try("claudeArtifacts.setBotApproval", other.id, true);
      await h.try("claudeArtifacts.setBotApproval", "nope", true);
      await h.try("claudeArtifacts.setBotApproval", "nope", false);
      await h.try("claudeArtifacts.setBotApproval", 5, true);
      await h.try("claudeArtifacts.setBotApproval", null, true);
      await h.try("claudeArtifacts.setBotApproval");
      await h.try("claudeArtifacts.revokeBotApproval", bot.id);
      await h.try("claudeArtifacts.revokeBotApproval", bot.id);
      await h.try("claudeArtifacts.revokeBotApproval", "nope");
      await h.try("claudeArtifacts.revokeBotApproval", 5);
      await h.try("claudeArtifacts.revokeBotApproval");
      // A yes goes with its bot, and clearing every approval takes every yes; one chat's clearing takes none.
      await h.call("claudeArtifacts.setBotApproval", bot.id, true);
      const chat = await h.call("createChat", bot.id);
      await h.call("clearApprovals", chat);
      await h.call("claudeArtifacts.status");
      await h.call("clearApprovals");
      await h.call("claudeArtifacts.status");
      await h.call("claudeArtifacts.setBotApproval", bot.id, true);
      await h.call("claudeArtifacts.setBotApproval", other.id, true);
      await h.call("deleteBot", bot.id);
      await h.call("claudeArtifacts.status");
      await h.try("claudeArtifacts.revokeBotApproval", bot.id);
      await win(h, "claudeArtifacts.status");
      await win(h, "claudeArtifacts.setModel", "haiku");
      await h.call("claudeArtifacts.status");
      await h.call("setHostToolPolicy", "claudeArtifacts", "off");
      await h.call("hostToolPolicy", "claude_artifacts");
    },
  },
  {
    name: "a tool's browser sign-in, from a phone and from the computer",
    host,
    ignore: {
      "credentials\\.ok\\.protection$": "The trial's vault key sits in a file in JS and is wrapped by a host key in Rust.",
    },
    async run(h) {
      await start(h);
      const fixture = await startOAuthMcp();
      try {
        const id = await h.call("saveMcpServer", { name: "signed", type: "http", url: fixture.url, oauth: {}, ...ALL });
        await h.part("mcp", (value) => value.length === 1);
        await h.try("testMcpServer", id);
        // The page a phone would open: what it asks for, without what is made up for this one sign-in.
        const page = async (label) => {
          let shown;
          try {
            shown = await h.raw("link.startMcpSignIn", id);
          } catch (error) {
            h.keep(label, { error: error.message });
            return null;
          }
          const url = new URL(shown.url);
          h.keep(label, { at: url.origin + url.pathname, ask: Object.fromEntries([...url.searchParams].filter(([key]) => !["state", "code_challenge"].includes(key))), redirect: shown.redirect, oauthRedirect: shown.oauthRedirect, code: shown.code });
          return url;
        };
        await h.try("link.startMcpSignIn");
        await h.try("link.startMcpSignIn", "nope");
        await h.try("link.startMcpSignIn", 5);
        await h.try("link.finishMcpSignIn", id, "botkins://mcp-auth?code=parity-code&state=x");
        await page("the first page");
        await page("a second start ends the first and is refused");
        const third0 = await page("a third start");
        const state = third0?.searchParams.get("state");
        await h.try("link.finishMcpSignIn", id, "not an address");
        await h.try("link.finishMcpSignIn", id, "botkins://mcp-auth?code=parity-code&state=other");
        await h.try("link.finishMcpSignIn", id);
        await h.try("link.finishMcpSignIn", id, "botkins://mcp-auth?code=parity-code&state=" + state);
        await h.try("link.finishMcpSignIn", id, "botkins://mcp-auth?code=parity-code&state=" + state);
        await h.part("mcp", (value) => value[0]?.auth?.signedIn === true && !value[0].auth.signingIn);
        await h.try("testMcpServer", id);
        h.keep("what the sign-in server was asked", fixture.asked);
        leaks(h, ["parity-access-token-0001", "parity-refresh-token-0001"], "leaks after the sign-in");
        const vault = await h.call("credentials");
        h.keep("what the vault lists", (vault?.entries ?? []).map((entry) => ({ kind: entry.kind, label: entry.label })));
        // Signed out, and again.
        await h.try("signOutMcpServer", id);
        await h.try("signOutMcpServer", id);
        await h.try("signOutMcpServer", "nope");
        await h.part("mcp", (value) => value[0]?.auth?.signedIn !== true);
        await h.try("testMcpServer", id);
        h.keep("the tokens were given back", fixture.asked.filter((one) => one.path === "/revoke"));
        // A phone that signed in itself hands the computer its tokens.
        const grant = { clientId: "parity-phone", accessToken: "parity-access-token-0001", refreshToken: "parity-refresh-token-0001", expiresIn: 3600, scope: "parity.read", redirectUri: "botkins://mcp-auth" };
        await h.try("link.adoptMcpSignIn");
        await h.try("link.adoptMcpSignIn", "nope", grant);
        await h.try("link.adoptMcpSignIn", id);
        await h.try("link.adoptMcpSignIn", id, "text");
        await h.try("link.adoptMcpSignIn", id, { ...grant, clientId: "" });
        await h.try("link.adoptMcpSignIn", id, { ...grant, accessToken: 5 });
        await h.try("link.adoptMcpSignIn", id, { ...grant, refreshToken: "" });
        await h.try("link.adoptMcpSignIn", id, { ...grant, expiresIn: -1 });
        await h.try("link.adoptMcpSignIn", id, { ...grant, scope: "x".repeat(513) });
        await h.try("link.adoptMcpSignIn", id, { ...grant, redirectUri: undefined });
        await h.try("link.adoptMcpSignIn", id, grant);
        await h.part("mcp", (value) => value[0]?.auth?.signedIn === true && !value[0].auth.signingIn);
        leaks(h, ["parity-access-token-0001", "parity-refresh-token-0001"], "leaks after the phone's tokens");
        // Cancelled: a start that is taken back, and what is said of it after.
        await h.try("signOutMcpServer", id);
        await page("a page to cancel");
        await h.try("cancelMcpSignIn", id);
        await h.try("cancelMcpSignIn", id);
        await h.try("cancelMcpSignIn", "nope");
        await h.try("link.finishMcpSignIn", id, "botkins://mcp-auth?code=parity-code&state=x");
        // A code the server does not know.
        const third = await page("a page whose code is wrong");
        await h.try("link.finishMcpSignIn", id, "botkins://mcp-auth?code=wrong&state=" + third?.searchParams.get("state"));
        // The window's own sign-in opens a browser, which a trial never does.
        await win(h, "signInMcpServer", id);
        await win(h, "cancelMcpSignIn", id);
        await h.try("removeMcpServer", id);
        await h.part("mcp", (value) => value.length === 0);
        const after = await h.call("credentials");
        h.keep("what the vault holds after the server is gone", (after?.entries ?? []).map((entry) => entry.kind));
        leaks(h, ["parity-access-token-0001", "parity-refresh-token-0001"], "leaks at the end");
      } finally {
        await fixture.close();
      }
    },
  },
  {
    name: "a Link sign-in that is started, asked about and taken back",
    host: linked,
    async run(h) {
      await start(h);
      await h.call("linkWalletStatus");
      const first = await h.call("linkWalletConnectStart");
      await h.call("linkWalletStatus");
      await h.try("linkWalletConnectPoll", "nope");
      for (let n = 0; n < 4; n++) await h.try("linkWalletConnectPoll", first?.id);
      await h.call("linkWalletStatus");
      // A second start replaces the first.
      const second = await h.call("linkWalletConnectStart");
      const third = await h.call("linkWalletConnectStart");
      await h.try("linkWalletConnectPoll", second?.id);
      await h.try("linkWalletConnectPoll", third?.id);
      await h.try("linkWalletConnectCancel");
      await h.try("linkWalletConnectCancel");
      await h.try("linkWalletConnectPoll", third?.id);
      await h.try("linkWalletList");
      await h.try("linkWalletDisconnect");
      await win(h, "linkWalletConnectStart");
      await win(h, "linkWalletConnectPoll");
      await win(h, "linkWalletConnectCancel");
      await h.call("linkWalletStatus");
      await h.call("hostToolPolicy", "payments");
      leaks(h, ["device-code-"], "the device code is kept nowhere in the clear");
    },
  },
  {
    name: "the most saved credentials and recipient grants",
    host,
    async run(h) {
      const bot = await start(h);
      // 300 saved credentials are kept, the next one is refused, and one removed makes room.
      const first = await h.raw("link.credentials.save", { name: "Key 0", kind: "login", value: SECRET });
      for (let n = 1; n < 300; n++) await h.raw("link.credentials.save", { name: "Key " + n, kind: "login", value: SECRET });
      await h.try("link.credentials.save", { name: "One too many", kind: "login", value: SECRET });
      await h.try("link.credentials.save", { id: first, name: "Key 0 again" });
      h.keep("how many are kept", (await h.host.call("savedCredentials", []))?.entries?.length);
      await h.try("link.credentials.remove", first);
      await h.try("link.credentials.save", { name: "Room again", kind: "login", value: SECRET });
      await h.try("link.credentials.save", { name: "One too many again", kind: "login", value: SECRET });
      leaks(h, [SECRET], "leaks with the vault full");
      // 500 recipient grants: the next takes the place of the oldest one not used.
      const base = { botId: bot.id, botName: "Ada", channel: "email", connector: "gmail" };
      for (let n = 0; n < 501; n++) await h.raw("link.recipients.setGrant", { ...base, recipient: "person" + n + "@example.invalid" });
      const grants = await h.raw("link.recipients.grants");
      h.keep("how many grants", grants?.length);
      h.keep("is the first still there", grants?.some((grant) => grant.recipient === "person0@example.invalid"));
      h.keep("is the second still there", grants?.some((grant) => grant.recipient === "person1@example.invalid"));
      h.keep("the last is there", grants?.some((grant) => grant.recipient === "person500@example.invalid"));
      const audit = await h.raw("link.recipients.audit", { limit: 5000 });
      h.keep("how long the audit is", audit?.length);
    },
  },
  {
    name: "a routine's app search names no app kept from background work",
    host,
    model(text, body) {
      if (resultOf(body) !== null) return "Looked.";
      const search = body.tools?.find(one => one.function.name.endsWith("COMPOSIO_SEARCH_TOOLS"))?.function;
      return search && text.includes("Search the apps.") ? { tools: [{ name: search.name, arguments: {} }] } : "Nothing to search.";
    },
    async run(h) {
      const bot = await start(h);
      const web = await startMcp({ search: true });
      try {
        await h.call("saveMcpServer", { bots: "all", name: "composio", url: web.url, exposure: "direct" });
        await h.call("setBackgroundSync", "composio", "gmail", "deny");
        await h.raw("setPreferences", { toolLoading: "always" });
        const routine = await h.call("createRoutine", { botId: bot.id, name: "Search", prompt: "Search the apps.", cadence: { kind: "daily", time: "07:30" }, timezone: "UTC" });
        await h.call("runRoutine", routine.id ?? routine);
        const found = await h.until(() => h.model.asked.map(one => resultOf(one.body)).find(said => said !== null), "what the search found", 60000);
        h.keep("found", found);
        assert.ok(found.includes("SLACK_SEND_MESSAGE") && !found.includes("GMAIL"), found);
      } finally {
        await web.close();
      }
    },
  },
];
