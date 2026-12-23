// Writes tests/golden/*.json: what the JavaScript this crate follows answers for many inputs, with
// made-up secrets only. `cargo test` replays each input in Rust and compares. Run with
//   node tests/generate.mjs
// from this crate's folder (Node 20 or later; it needs nothing installed).
//
// Each file holds lists of cases. A case holds its inputs and what came back: { value } or
// { error } (the words of a refusal). Random ids and time are normalized by the scenario runners.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../../..");
const link = (name) => import(pathToFileURL(join(root, "mobile/link-host", name)).href);
const desk = (name) => import(pathToFileURL(join(root, "desktop/desktop", name)).href);
export const out = join(here, "golden");
mkdirSync(out, { recursive: true });

export const attempt = (fn) => {
  try {
    const value = fn();
    return { value: value === undefined ? null : value };
  } catch (error) {
    return { error: String(error?.message ?? error), failure: error?.constructor?.name };
  }
};
export const attemptAsync = async (fn) => {
  try {
    const value = await fn();
    return { value: value === undefined ? null : value };
  } catch (error) {
    return { error: String(error?.message ?? error), failure: error?.constructor?.name };
  }
};
export const save = (name, body) => {
  const text = JSON.stringify(body);
  writeFileSync(join(out, name + ".json"), text);
  const count = Array.isArray(body) ? body.length : Object.values(body).reduce((sum, part) => sum + (Array.isArray(part) ? part.length : 0), 0);
  console.log(name.padEnd(18), String(count).padStart(4), "cases", String(text.length).padStart(8), "bytes");
};

const totp = await link("totp.mjs");
const domain = await link("domain-match.mjs");
const credentials = await link("credentials.mjs");

// ── totp ──────────────────────────────────────────────────────────────────────────────────────
{
  const secrets = ["JBSWY3DPEHPK3PXP", "jbsw y3dp-ehpk 3pxp==", "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", "MFRGGZDFMZTWQ2LK", "", "   ", "A", "AA", "1", "!!!!", "JBSWY3DPEHPK3PX1", "MZXW6===", "ONSWG4TFOQ======", "AAAAAAAA"];
  const uris = [
    "otpauth://totp/Example:alice@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Example",
    "OTPAUTH://TOTP/x?secret=JBSWY3DPEHPK3PXP&algorithm=sha256&digits=8&period=60",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=SHA-512&digits=7",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=MD5",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=5",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=9",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=6.5",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=9",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=10",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=300",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=301",
    "otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1",
    "otpauth://totp/x?issuer=nobody",
    "otpauth://totp/x?secret=%20%20",
    "otpauth://totp/x?secret=",
    "otpauth://",
    "otpauth://totp",
    "  otpauth://totp/x?secret=jbswy3dpehpk3pxp  ",
    "otpauth://TOTP/x?secret=JBSWY3DPEHPK3PXP&algorithm=sha1&digits=&period=",
  ];
  const parse = [...secrets, ...uris].map((input) => ({ input, ...attempt(() => totp.parseTotpSpec(input)) }));
  const decode = secrets.map((input) => ({ input, ...attempt(() => totp.decodeBase32(input).toString("hex")) }));
  const times = [0, 59_000, 1_111_111_109_000, 1_234_567_890_000, 1_700_000_000_000, 1_700_000_029_999, 1_700_000_030_000, 2_000_000_000_000];
  const generate = [];
  for (const input of [...secrets.slice(0, 4), ...uris.slice(0, 3), "123456", "12345678", "1234567", "12345", "123456789", " 654321 "]) {
    for (const now of times) {
      for (const allowCodePassthrough of [false, true]) {
        if (!allowCodePassthrough && now !== times[2] && now !== times[4]) continue;
        generate.push({ input, now, allowCodePassthrough, ...attempt(() => totp.generateTotp(input, { now, allowCodePassthrough })) });
      }
    }
  }
  // RFC 6238 test vectors (SHA-1 key "12345678901234567890", 8 digits)
  for (const [now, algorithm, key] of [[59, "SHA1", "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"], [59, "SHA256", "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA===="], [1111111109, "SHA512", "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA="]]) {
    const input = `otpauth://totp/rfc?secret=${key}&algorithm=${algorithm}&digits=8`;
    generate.push({ input, now: now * 1000, allowCodePassthrough: false, ...attempt(() => totp.generateTotp(input, { now: now * 1000 })) });
  }
  save("totp", { parse, decode, generate });
}

// ── domain-match ──────────────────────────────────────────────────────────────────────────────
{
  const urls = [
    "https://example.com", "https://example.com/", "https://Example.COM:443/path?q=1#x", "https://example.com:8443", "http://example.com", "http://localhost:3000", "http://127.0.0.1:8080/x",
    "http://[::1]:9/", "https://[2001:db8::1]/", "https://user:pw@example.com", "https://user@example.com", "ftp://example.com", "javascript:alert(1)", "data:text/html,x", "chrome-extension://abc/page.html",
    "example.com", "www.example.com/login", "https://www.example.co.uk/a", "https://a.b.example.co.uk", "https://co.uk", "https://s3.amazonaws.com", "https://my.s3.amazonaws.com", "https://x.my.s3.amazonaws.com",
    "https://münchen.de/straße", "https://xn--mnchen-3ya.de", "https://日本語.jp", "https://EXAMPLE.com.", "https://exa mple.com", "  https://example.com  ", "", "   ", "https://", "https:///x", "localhost", "localhost:3000",
    "192.168.0.1", "https://192.168.0.1:8443/a", "https://10.0.0.1.example.com", "https://github.io", "https://a.github.io", "https://us.auth0.com", "https://tenant.us.auth0.com", "https://example", "https://a.b.c.d.e.example.com",
    "example.com:99999", "https://example.com:0", "https://exam_ple.com", "https://-example.com", "https://example..com", "mailto:a@b.c", "//example.com", "HTTPS://EXAMPLE.COM/PATH", "https://example.com\\evil.com",
  ];
  const flags = [{}, { allowHttp: true }, { allowBareHost: true }, { allowHttp: true, allowBareHost: true }];
  const parse = [];
  for (const [index, input] of urls.entries()) {
    for (const options of index < 25 ? flags : [flags[0], flags[3]]) {
      const result = attempt(() => {
        const parsed = domain.parseWebUrl(input, options);
        return parsed && { href: parsed.href, hostname: parsed.hostname, origin: parsed.origin, protocol: parsed.protocol };
      });
      parse.push({ input, options, ...result });
    }
  }
  const pin = [];
  for (const input of urls) for (const allowLocalHttp of [false, true]) pin.push({ input, allowLocalHttp, ...attempt(() => domain.pinOrigin(input, { allowLocalHttp })) });
  const matches = [];
  const pairs = [["https://example.com/a", "https://example.com"], ["https://EXAMPLE.com:443", "https://example.com"], ["http://localhost:3000/x", "http://localhost:3000"], ["http://localhost:3000", "http://localhost:3001"], ["https://münchen.de", "https://xn--mnchen-3ya.de"], ["https://a.example.com", "https://example.com"], ["", "https://x.com"], ["https://x.com", ""], ["http://127.0.0.1", "http://127.0.0.1"]];
  for (const [actual, pinned] of pairs) for (const allowLocalHttp of [false, true]) matches.push({ actual, pinned, allowLocalHttp, ...attempt(() => domain.originMatches(actual, pinned, { allowLocalHttp })) });
  const registrable = urls.map((input) => ({ input, ...attempt(() => domain.registrableDomain(input)) }));
  const hostname = urls.map((input) => ({ input, ...attempt(() => domain.hostnameOf(input)) }));
  const lists = [
    "a.com", "a.com, b.com;c.com\nd.com\r\ne.com", ["a.com", "A.COM", " b.com ", "", 5, null, "c.com,d.com"], [], "", null, undefined, 0, false, {}, ["https://x.com/a", "https://x.com/a"], "  ,;\n ",
    "a.com,A.com", [["nested.com"], "ok.com"],
  ];
  const sites = lists.map((input) => ({ input: input === undefined ? { undefined: true } : input, ...attempt(() => domain.extractSiteList(input)) }));
  const score = [];
  const targets = ["https://www.example.com/login", "https://example.com", "http://example.com", "https://other.example.co.uk", "https://example.co.uk", "http://localhost:3000", "http://localhost:4000", "http://127.0.0.1:80", "https://192.168.1.1", "example.com", "", "javascript:x", "https://my.s3.amazonaws.com", "https://s3.amazonaws.com"];
  const candidates = [["example.com"], ["https://example.com"], ["http://example.com"], ["www.example.com"], ["https://example.co.uk", "x.com"], ["localhost:3000"], ["http://localhost:3000"], ["127.0.0.1"], ["192.168.1.1"], "a.com, example.com", [], "", ["nope", ""], ["https://other.s3.amazonaws.com"], ["co.uk"]];
  for (const target of targets) for (const candidate of candidates) score.push({ target, candidates: candidate, ...attempt(() => domain.siteMatchScore(target, candidate)) });
  save("domain", { parse, pin, matches, registrable, hostname, sites, score });
}

const recipients = await desk("recipient-grants.mjs");
const grants = await desk("credential-grants.mjs");
const keystore = await desk("host/keystore.mjs");
const protonSetup = await link("proton-setup.mjs");
const protonInstall = await link("proton-install.mjs");
const protonPins = await link("proton-pins.mjs");
const { createHash, createCipheriv, randomBytes } = await import("node:crypto");

// ── scrub ─────────────────────────────────────────────────────────────────────────────────────
{
  const secretSets = [
    ["hunter2-secret"], ["abcdef"], ["abcde"], ["pa ss&word=1", "p@ss/w0rd+x"], ["tok\"en\\path\nline"], ["hunter2-secret", "hunter2-secret-longer"], ["ünïcödé-sécret"], ["a".repeat(40)], ["", "xxxxxx", 5, null],
  ];
  const b64 = (text) => Buffer.from(text).toString("base64");
  const texts = (secrets) => {
    const first = String(secrets.find((s) => typeof s === "string" && s.length >= 6) ?? "none-here");
    const encodings = [first, JSON.stringify(first).slice(1, -1), encodeURIComponent(first), b64(first), Buffer.from(first).toString("base64url")];
    const list = ["", "nothing to hide", ...encodings.map((e) => `before ${e} after`), ...encodings.map((e) => e + e), `x${first.slice(0, 5)}`, first.slice(0, -1), first.slice(0, 3)];
    for (const e of encodings) list.push(e.slice(0, Math.max(1, e.length - 2)), e.slice(0, 1), "ok " + e.slice(0, Math.ceil(e.length / 2)));
    return list;
  };
  const replace = [], streamCut = [];
  for (const [index, secrets] of secretSets.entries()) {
    for (const text of texts(secrets).slice(0, index < 3 ? 40 : 7)) {
      replace.push({ secrets, text, ...attempt(() => credentials.scrubberFor(secrets).replace(text)) });
      streamCut.push({ secrets, text, ...attempt(() => credentials.scrubberFor(secrets).streamCut(text)) });
    }
  }
  const values = [
    "plain", null, 5, true, ["a hunter2-secret b", { k: "hunter2-secret", n: [1, "hunter2-secret"] }], { a: { b: { c: { d: "hunter2-secret" } } } }, { "hunter2-secret": "key stays", v: "hunter2-secret" }, [[[[[[[[[[["deep hunter2-secret"]]]]]]]]]]],
    { list: [null, undefined, 1.5, "x"] },
  ];
  let nested = "hunter2-secret";
  for (let i = 0; i < 14; i++) nested = { n: nested, s: "hunter2-secret" };
  values.push(nested);
  const deep = values.map((value) => ({ value, ...attempt(() => credentials.scrub(value, ["hunter2-secret"])) }));
  save("scrub", { replace, streamCut, deep, text: values.filter((v) => typeof v === "string").map((value) => ({ value, ...attempt(() => credentials.scrub(value, ["hunter2"])) })) });
}

// ── manager ids and cards ─────────────────────────────────────────────────────────────────────
{
  const tokens = ["vault1", "item-2", "a", "", "-flag", "x".repeat(200), "x".repeat(201), "tab\there", "del\x7f", "ünï", "😀", "a:b", " ", 5, null, undefined];
  const managers = ["onepassword", "bitwarden", "protonpass", "other", "", null];
  const make = [];
  for (const manager of managers) for (const vaultId of tokens.slice(0, 9)) for (const itemId of ["item", "-x"]) make.push({ manager, vaultId, itemId, ...attempt(() => credentials.makeManagerCredentialId(manager, vaultId, itemId)) });
  for (const vaultId of tokens) for (const itemId of tokens.slice(0, 3)) make.push({ manager: "bitwarden", vaultId: vaultId === undefined ? { undefined: true } : vaultId, itemId, ...attempt(() => credentials.makeManagerCredentialId("bitwarden", vaultId, itemId)) });
  const ids = make.filter((c) => c.value).map((c) => c.value);
  const bad = ["", "mgr:", "mgr:bitwarden:a:b", "mgr:bitwarden:dmF1bHQ:aXRlbQ", "mgr:bitwarden:dmF1bHQ=:aXRlbQ", "mgr:bitwarden:dmF1bHQ:aXRlbQ:extra", "mgr:other:dmF1bHQ:aXRlbQ", "mgr:bitwarden::aXRlbQ", "mgr:bitwarden:LWZsYWc:aXRlbQ", "mgr:bitwarden:dmF1bHR:aXRlbQ", "mgr:bitwarden:dmF1bHQ:aXRlbQ=", "cred-abc", "vault:x", "MGR:bitwarden:dmF1bHQ:aXRlbQ", "mgr:bitwarden:/+/+:aXRlbQ", "mgr:bitwarden:AAE:aXRlbQ"];
  const parse = [...ids, ...bad, 5, null, undefined].map((id) => ({ id: id === undefined ? { undefined: true } : id, ...attempt(() => credentials.parseManagerCredentialId(id)) }));
  const digits = ["4111111111111111", "5500000000000004", "340000000000009", "6011000000000004", "3530111333300000", "30569309025904", "6200000000000005", "", "4", "41", "4111 1111", "9999999999999999", "2221000000000009", "2720990000000007", "5100", "51", "55", "22", "27", "34", "37", "6011", "65", "644", "3528", "3589", "300", "305", "36", "38", "62", "81", "5019", "4026", "abcd", "4111-1111-1111-1111", null, 4111, undefined];
  const brand = digits.map((input) => ({ input: input === undefined ? { undefined: true } : input, ...attempt(() => credentials.detectCardBrand(input)) }));
  const entries = [{ kind: "login", sealed: "x" }, { kind: "api-key" }, { kind: "totp", source: "vault" }, { kind: "payment-card", sealedFields: { number: "x", cvv: "y", other: "z" }, card: { brand: "visa" } }, { kind: "payment-card", sealedFields: {} }, { kind: "id-card", sealedFields: { documentNumber: "n", number: "q" }, idCard: {} }, { kind: "id-card" }, { kind: "login", totp: { sealed: "t" }, sealed: "x" }, { kind: "login", totpSealed: "x", sealed: "y" }, { kind: "note" }, {}, null, "x", { kind: "payment-card", sealedFields: null }, { kind: "payment-card", sealedFields: { number: "" } }];
  for (const e of [...entries]) if (e && typeof e === "object") entries.push({ ...e, source: "vault", totp: { sealed: "t" } }, { ...e, source: "manager" });
  const fields = entries.map((entry) => ({ entry, ...attempt(() => credentials.availableFieldsOf(entry)) }));
  save("cards", { make, parse, brand, fields });
}

// ── recipients ────────────────────────────────────────────────────────────────────────────────
{
  const raws = ["Alice@Example.com", " alice@example.com ", "a@b", "a@b.co", "alice+tag@example.com", "Alice <alice@example.com>", "<alice@example.com>", "alice@example.com, bob@example.com", "bob@example.com;carol@x.org", "*@example.com", "alice@*", "@example.com", "alice@", "al ice@example.com", "alice@exa mple.com", "a@b@c.com", "alice@example..com", "alice@-example.com", "alice@example-.com", ".alice@example.com", "alice.@example.com", "al..ice@example.com", "ALICE@EXAMPLE.COM", "alice@münchen.de", "ålice@example.com", "a".repeat(64) + "@example.com", "a".repeat(65) + "@example.com", "a@" + "b".repeat(63) + ".com", "a@" + "b".repeat(64) + ".com", "a@" + ("b".repeat(60) + ".").repeat(5) + "com", "", "   ", "x".repeat(300) + "@a.com", "alice@[127.0.0.1]", "\"quoted\"@example.com", "alice@example.c", "alice@example.123", "alice@localhost", "mailto:alice@example.com", "alice@example.com\n", 5, null, undefined, {}, [], true];
  const emailOpts = [false, true];
  const email = [];
  for (const raw of raws) for (const allowAngleBracket of emailOpts) email.push({ raw: raw === undefined ? { undefined: true } : raw, allowAngleBracket, ...attempt(() => recipients.canonicalizeEmailRecipient(raw, { allowAngleBracket })) });
  const phones = ["+1 (555) 123-4567", "555-123-4567", "15551234567", "+15551234567", "+44 20 7946 0958", "12345", "123456", "+", "++1555", "tel:+15551234567", "alice@example.com", "Alice@Example.com", " +1 555 123 4567 ", "+1555123456789012345", "+1555123456789012345678", "(555)", "abc", "", "iMessage;-;+15551234567", "any;-;+15551234567", "+1-555-123-4567 ext 5", 5, null, undefined, 15551234567];
  const imessage = phones.map((raw) => ({ raw: raw === undefined ? { undefined: true } : raw, ...attempt(() => recipients.canonicalizeImessageRecipient(raw)) }));
  const generic = [];
  for (const channel of ["email", "imessage", "sms", "", null, "EMAIL"]) for (const raw of ["Alice@Example.com", "+1 555 123 4567", "x"]) generic.push({ channel, raw, ...attempt(() => recipients.canonicalizeRecipient(channel, raw)) });
  const connectors = ["gmail", " Gmail ", "GMAIL", "outlook", "mail", "", "a".repeat(100), null, undefined, 5, "gm ail", "gmail!"];
  const connector = connectors.map((value) => ({ value: value === undefined ? { undefined: true } : value, ...attempt(() => recipients.normalizeRecipientConnector(value)) }));
  const accounts = ["Alice@Example.com", " bob ", "", null, undefined, 5, "x".repeat(300), "A B C", "UPPER"];
  const account = accounts.map((value) => ({ value: value === undefined ? { undefined: true } : value, ...attempt(() => recipients.normalizeRecipientAccount(value)) }));
  const tools = ["GMAIL_SEND_EMAIL", "gmail_send_email", "OUTLOOK_SEND_EMAIL", "COMPOSIO_MULTI_EXECUTE_TOOL", "mail_send", "GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_SEND_DRAFT", "OUTLOOK_OUTLOOK_SEND_EMAIL", "", null, 5, "GMAIL_FETCH_EMAILS", "mcp__composio__GMAIL_SEND_EMAIL", "SLACK_SEND_MESSAGE", "gmail-send-email"];
  const composio = tools.map((tool) => ({ tool, ...attempt(() => recipients.isComposioEmailSendTool(tool)) }));
  const argsList = [
    { to: "a@b.co", subject: "hi" }, { to: ["a@b.co", "B@c.org"], cc: "d@e.fr; f@g.io", bcc: [{ email: "h@i.jp" }, { address: "j@k.uk" }, { emailAddress: { address: "l@m.de" } }] },
    { to: "a@b.co", recipient_email: "x@y.zz" }, { to: "a@b.co", extra_recipients: ["x@y.zz"] }, { to: "a@b.co", cc_list: [] }, { to: "a@b.co", cc_list: "" }, { to: "a@b.co", forward_to: null },
    {}, { subject: "only" }, { to: "" }, { to: [] }, { to: 5 }, { to: [5] }, { to: [null] }, { to: ["*@x.com"] }, { to: "a@b.co, a@b.co, A@B.CO" }, { to: "a@b.co", account: "Me@X.com" }, { to: "a@b.co", from: "F@x.com" }, { to: "a@b.co", mailbox: "M" }, { to: "a@b.co", user_id: "me" },
    { to: ["Alice <a@b.co>"] }, { to: [{ email: 5 }] }, { to: [{}] }, { to: [{ emailAddress: {} }] }, { recipient: "a@b.co" }, { recipients: ["a@b.co"] }, { to_email: "a@b.co" }, { body: "text a@b.co", subject: "s", html: "<b>x</b>", attachments: [] }, { to: "a@b.co", mail_to: "evil@x.com" }, { to: "a@b.co", reply_to: "evil@x.com" },
    { to: "a@b.co", message: { to: "evil@x.com" } }, { to: "a@b.co", address_book: "everyone" }, null, "string", 5, [], undefined,
  ];
  const emailTargets = [];
  for (const [index, args] of argsList.entries()) for (const allowAngleBracket of index < 20 ? emailOpts : [false]) emailTargets.push({ args: args === undefined ? { undefined: true } : args, allowAngleBracket, ...attempt(() => recipients.extractEmailSendTargets(args, { allowAngleBracket })) });
  const chats = [null, { is_group: true }, { isGroup: true }, { participants: ["+15551234567"] }, { participants: ["+15551234567", "+15557654321"] }, { participants: [] }, { participants: [{ handle: "+15551234567" }] }, { participants: [{ id: "+15551234567" }] }, { participants: [{ address: "a@b.co" }] }, { participants: [5] }, { handle: "+15551234567" }, { identifier: "+15551234567" }, { chat_identifier: "+15551234567" }, { chat_identifier: "chat123456" }, { chat_identifier: "iMessage;+;chat1" }, { to: "+15551234567" }, {}, { participants: ["not a number"] }, { participants: "+15551234567" }, { participants: ["+15551234567"], is_group: false }, { participants: ["+15551234567"], isGroup: true }];
  const imArgs = [{ to: "+1 555 123 4567" }, { to: "a@b.co" }, { to: "" }, { to: 5 }, { to: "  " }, { chat_id: "c1" }, { chat_id: "c1", to: "+15551234567" }, { to: "+15551234567", chat_id: "" }, { to: "garbage" }, { to: null, chat_id: null }, {}, null, "x", 5, { chat_id: 5 }, { to: "+15551234567", text: "hi" }];
  const imessageTargets = [];
  for (const args of imArgs) for (const resolvedChat of args?.chat_id ? chats : chats.slice(0, 2)) imessageTargets.push({ args, resolvedChat, ...attempt(() => recipients.extractImessageSendTargets(args, { resolvedChat })) });
  const keys = [["mail_send", { to: "a@b.co", subject: "s" }], ["mail_send", { subject: "s", to: "a@b.co" }], ["GMAIL_SEND_EMAIL", { z: 1, a: { y: [3, { b: 2, a: 1 }], x: undefined }, m: null }], [null, null], [undefined, undefined], [5, "str"], ["t", []], ["t", [{ b: 1, a: 2 }]], ["t", { "é": 1, "z": 2, "10": 3, "9": 4, "a b": 5 }], ["t", { n: 1.5, big: 1e21, neg: -0, s: "quote\"\\\n\u2028" }]];
  const approvalKey = keys.map(([tool, args]) => ({ tool: tool === undefined ? { undefined: true } : tool, args: args === undefined ? { undefined: true } : args, ...attempt(() => recipients.canonicalRecipientApprovalKey(tool, args)) }));
  save("recipients", { email, imessage, generic, connector, account, composio, emailTargets, imessageTargets, approvalKey });
}

// ── credential grants: destinations and keys ──────────────────────────────────────────────────
{
  const operations = ["http_request", "exec", "constructor", "", null, 5, "PAGE_FILL"];
  const names = [...grants.CREDENTIAL_OPERATIONS];
  const sha = "A".repeat(64), sha2 = "0123456789abcdef".repeat(4);
  const destinations = [
    "https://api.example.com/v1/x?q=1", "http://api.example.com", "http://localhost:3000/x", "http://127.0.0.1:8080", "https://EXAMPLE.com:443/", "https://example.com:8443", "example.com", "", null, undefined, 5, {}, { url: "https://example.com/a" }, { url: "http://localhost:3000" }, { url: 5 }, { url: "https://user:pw@host.com/" }, ["https://a.b"], "javascript:alert(1)", "https://münchen.de/",
    "  Safari  ", "Mail", "x".repeat(200), "line\nbreak\tTab", { app: "Notes" }, { app: " Notes " }, { app: 5 }, { app: "" }, { pid: 123 }, { app: "", pid: 7 }, { app: "Ünï 😀", pid: 1 }, { app: "A".repeat(130) },
    { resolvedPath: "/usr/bin/git", exeSha256: sha }, { resolvedPath: "/usr/bin/git", exeSha256: sha2, args: ["push", "origin", 5], envVar: " TOKEN ", cwd: " /tmp " }, { resolvedPath: "relative/git", exeSha256: sha2 }, { resolvedPath: "/usr/bin/git", exeSha256: "abc" }, { resolvedPath: "/usr/bin/git", exeSha256: "g".repeat(64) }, { resolvedPath: "", exeSha256: sha2 }, { resolvedPath: "/usr/bin/git", exeSha256: sha2, args: [] }, { resolvedPath: "/x/" + "y".repeat(200), exeSha256: sha2, args: ["a b"] }, { resolvedPath: "/usr/bin/git", exeSha256: sha2, args: "not-array" }, { resolvedPath: "/bin/é", exeSha256: sha2, envVar: "A" },
  ];
  const normalize = [];
  const full = new Set(["https_form", "native_fill", "env_exec", "app_fill"]);
  for (const operation of [...names, ...operations]) for (const destination of full.has(operation) ? destinations : destinations.slice(0, 3)) for (const allowLocalHttp of [false, true]) {
    if (allowLocalHttp && !(destination && typeof destination === "object" ? String(destination.url ?? "") : String(destination)).startsWith("http://")) continue;
    normalize.push({ operation: operation === undefined ? { undefined: true } : operation, destination: destination === undefined ? { undefined: true } : destination, allowLocalHttp, ...attempt(() => grants.normalizeDestination(operation, destination, { allowLocalHttp })) });
  }
  const tuples = [{ botId: "b", credentialId: "c", destination: { key: "k" }, operation: "http_request" }, { botId: "b", credentialId: "c", destination: { key: "k:2" }, operation: "exec" }, { botId: "", credentialId: "c", destination: { key: "k" }, operation: "x" }, { botId: "b", credentialId: "c", destination: null, operation: "x" }, { botId: "b", credentialId: "c", destination: {}, operation: "x" }, { botId: 5, credentialId: null, destination: { key: 1 }, operation: undefined }, { botId: "a|b", credentialId: "c:d", destination: { key: "e|f" }, operation: "g" }];
  const tupleKey = tuples.map((tuple) => ({ tuple, ...attempt(() => grants.grantTupleKey(tuple)) }));
  const labels = [...names, "nope", "", null, 5].map((operation) => ({ operation, ...attempt(() => grants.OPERATION_LABELS[operation] ?? null) }));
  save("grants", { normalize, tupleKey, labels, operations: names });
}

// ── proton: pins, pages, vaults, archives, platforms ──────────────────────────────────────────
{
  const pins = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64", "win32-arm64", "linux-ia32", "", "constructor", "darwin"].map((key) => ({ key, ...attempt(() => protonPins.PINS[key] ?? null) }));
  const platforms = [];
  for (const platform of ["darwin", "linux", "win32", "freebsd"]) for (const arch of ["x64", "arm64", "ia32", "arm"]) for (const glibc of [true, false]) platforms.push({ platform, arch, glibc, ...attempt(() => protonInstall.unsupportedProton(platform, arch, glibc)) });
  const outputs = ["", "Open https://account.proton.me/authorize?x=1 in your browser", "go to https://proton.me/auth/x and wait", "http://account.proton.me/x", "https://evil.com/account.proton.me", "https://account.proton.me.evil.com/x", "https://account.proton.me/x\nhttps://proton.me/y", "https://proton.me/a b", "https://sub.proton.me/path?x=1&y=2#frag", "https://proton.me", "https://PROTON.ME/x", "see (https://proton.me/x) now", "https://proton.me/x).", "https://proton.me/x,", "https://user@proton.me/x", "https://proton.me:8443/x", "https://protonmail.com/x", "https://account.protonmail.com/x", "ftp://proton.me/x", "https://proton.me/" + "a".repeat(3000)];
  const page = outputs.map((output) => ({ output: output === undefined ? { undefined: true } : output, ...attempt(() => protonSetup.protonPage(output)) }));
  const shapes = [
    { vaults: [{ name: "Personal", vault_id: "v1", share_id: "s1", role: "owner", members: 1 }] }, { vaults: [{ name: "A", vault_id: "v1" }, { name: "B", share_id: "s2" }, { name: "", vault_id: "v3" }, { vault_id: "v4" }, { name: "C" }, {}, null, 5, "x"] }, { vaults: [] }, { vaults: {} }, { vaults: null }, {}, [], null, "x", 5,
    { vaults: [{ name: "x".repeat(300), vault_id: "v" }] }, { vaults: [{ name: "N", vault_id: "-bad" }, { name: "M", vault_id: "ok\u0001" }, { name: "O", vault_id: 5 }] }, { vaults: [{ name: "N", id: "v9" }, { title: "T", vault_id: "v8" }] },
    { vaults: [{ name: "Dup", vault_id: "v" }, { name: "Dup", vault_id: "v" }] }, { vaults: [{ name: "P", vault_id: "p", owner: true }], username: "me", email: "me@x.com" }, { vaults: [{ name: "P", vault_id: "p" }], user: { email: "me@x.com" } }, { username: "me" }, { vaults: [{ name: "P", vault_id: "p" }], identity: "x" },
  ];
  const vaults = [];
  for (const result of shapes) for (const verifyIdentity of [false, true]) vaults.push({ result, verifyIdentity, ...attempt(() => protonSetup.protonVaults(result, { verifyIdentity })) });
  // Archives, built as desktop/test/proton-pass-install.test.mjs builds them.
  const zip = (entries) => {
    const blocks = [], directory = [];
    let offset = 0;
    for (const [name, bytes] of entries) {
      const path = Buffer.from(name), data = Buffer.from(bytes, "latin1");
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(path.length, 26);
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(path.length, 28); central.writeUInt32LE(offset, 42);
      blocks.push(local, path, data); directory.push(central, path); offset += local.length + path.length + data.length;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50); end.writeUInt16LE(directory.length / 2, 8); end.writeUInt16LE(directory.length / 2, 10); end.writeUInt32LE(Buffer.concat(directory).length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...blocks, ...directory, end]);
  };
  const sha = (text) => createHash("sha256").update(Buffer.from(text, "latin1")).digest("hex");
  const files = [["pass-cli.exe", "binary-bytes"], ["libcrypto-3-x64.dll", "dll"]];
  const hashes = Object.fromEntries(files.map(([name, bytes]) => [name, sha(bytes)]));
  const variants = {
    ok: files, reversed: [...files].reverse(), extra: [...files, ["extra.txt", "x"]], traversal: [...files, ["../pass-cli.exe", "binary-bytes"]], backslash: [...files, ["other\\pass-cli.exe", "binary-bytes"]], onlyTraversal: [["../pass-cli.exe", "binary-bytes"], files[1]],
    badContent: [["pass-cli.exe", "bad"], files[1]], missing: [files[0]], none: [], dupes: [...files, files[0]], empty: [["pass-cli.exe", ""], files[1]], dirName: [["pass-cli.exe/", "binary-bytes"], files[1]],
  };
  const archives = [];
  for (const [name, entries] of Object.entries(variants)) {
    const bytes = zip(entries);
    for (const [mutation, data] of [["none", bytes], ["truncated", bytes.subarray(0, bytes.length - 5)], ["half", bytes.subarray(0, bytes.length >> 1)], ["garbage", Buffer.from("not a zip at all")], ["empty", Buffer.alloc(0)], ["flipped", Buffer.from(bytes.map((b, i) => (i === 40 ? b ^ 1 : b)))]]) {
      if (mutation !== "none" && name !== "ok") continue;
      for (const withHashes of [true, false]) {
        const result = attempt(() => Object.fromEntries([...protonInstall.unzipPassCli(data, withHashes ? hashes : undefined)].map(([n, b]) => [n, Buffer.from(b).toString("latin1")])));
        archives.push({ name, mutation, zip: data.toString("base64"), hashes: withHashes ? hashes : null, ...result });
      }
    }
  }
  save("proton", { pins, platforms, page, vaults, archives });
}

// ── keystore pure functions ───────────────────────────────────────────────────────────────────
{
  const key = Buffer.from("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff", "hex");
  const inputs = [key.toString("hex"), key.toString("hex").toUpperCase(), " " + key.toString("hex") + "\n", key.toString("base64"), key.toString("base64").replace(/=$/, ""), key.toString("base64url"), key.toString("base64").replace("+", "-"), "short", "", "z".repeat(64), "x".repeat(32), "é".repeat(16), "é".repeat(32), "a".repeat(43), "a".repeat(44), Buffer.alloc(32, 7).toString("latin1")];
  const keyFrom = inputs.map((input) => ({ input, ...attempt(() => keystore.keyFrom(input)?.toString("hex") ?? null) }));
  const wrap = (text, k = key, iv = randomBytes(12)) => {
    const cipher = createCipheriv("aes-256-gcm", k, iv);
    const data = Buffer.concat([cipher.update(String(text), "utf8"), cipher.final()]);
    return "bk1." + Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
  };
  const texts = ["", "hello", "a made-up secret", "ünï 😀", "x".repeat(1000), key.toString("base64")];
  const goods = texts.map((text) => ({ text, wrapped: wrap(text) }));
  const unwrapped = [];
  const seal = keystore.sealer(key);
  for (const { text, wrapped } of goods) {
    unwrapped.push({ wrapped, ...attempt(() => seal.unwrap(wrapped)), text });
    const jsWrapped = seal.wrap(text);
    unwrapped.push({ wrapped: jsWrapped, ...attempt(() => seal.unwrap(jsWrapped)), text });
    unwrapped.push({ wrapped: wrapped.slice(0, -2), ...attempt(() => seal.unwrap(wrapped.slice(0, -2))) });
    unwrapped.push({ wrapped: wrapped.replace("bk1.", "bk2."), ...attempt(() => seal.unwrap(wrapped.replace("bk1.", "bk2."))) });
  }
  for (const wrapped of ["", "bk1.", "bk1.AAAA", "nope", "bk1." + Buffer.alloc(28).toString("base64"), "bk1." + Buffer.alloc(40, 1).toString("base64"), 5, null]) unwrapped.push({ wrapped, ...attempt(() => seal.unwrap(wrapped)) });
  const otherKey = Buffer.alloc(32, 9);
  unwrapped.push({ wrapped: wrap("sealed under another key", otherKey), ...attempt(() => seal.unwrap(wrap("sealed under another key", otherKey))) });
  const wrapSizes = [0, 1, 5, 100].map((n) => ({ n, ...attempt(() => seal.wrap("y".repeat(n)).length) }));
  const isKey = ["", "short", key.toString("base64"), key.toString("base64").slice(0, 43), Buffer.alloc(31).toString("base64"), Buffer.alloc(33).toString("base64"), "A".repeat(43) + "=", "A".repeat(44), "not base64!!"].map((text) => ({ text, expected: /^[A-Za-z0-9+/_-]{43}=?$/.test(text) && Buffer.from(text, "base64").length === 32 }));
  save("keystore", { key: key.toString("hex"), keyFrom, unwrapped, wrapSizes, isKey });
}

const R = (ch, n) => `⟦${ch}×${n}⟧`;
// ── credentials: scenarios ────────────────────────────────────────────────────────────────────
{
  const { runCredentials, OP, BW } = await import("./scenario-credentials.mjs");
  const sealer = keystore.sealer(Buffer.alloc(32, 5));
  const run = (name, scenario) => runCredentials(credentials.Credentials, sealer, scenario).then((done) => ({ name, ...done }));
  const KEY = "sk-live-MADEUP-0123456789";
  const A = "@id:0", B = "@id:1", C = "@id:2", D = "@id:3";
  const scenarios = [];
  scenarios.push(await run("vault basics", {
    steps: [
      { op: "list" }, { op: "locked" }, { op: "writable" },
      { op: "save", input: { name: "Deploy key", value: KEY, username: " ci-bot ", website: "https://deploy.example.com/login", notes: "for CI", aliases: ["https://alt.example.org", "a.example.net, b.example.net"] } },
      { op: "save", input: { name: "Mail login", kind: "login", value: "mail-pass-made-up", username: "me@example.com", website: "mail.example.com", totpSecret: "JBSWY3DPEHPK3PXP" } },
      { op: "save", input: { name: "Seed only", kind: "totp", value: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" } },
      { op: "save", input: { name: "A note", kind: "note", value: "private words go here" } },
      { op: "list" }, { op: "find", id: "cred-nothing" },
      { op: "read", id: A }, { op: "read", id: B }, { op: "read", id: "cred-nothing" }, { op: "read", id: "mgr:onepassword:dmF1bHQ:aXRlbQ" },
      { op: "readField", id: A, field: "username" }, { op: "readField", id: A, field: "value" }, { op: "readField", id: A, field: " " }, { op: "readField", id: A, field: undefined }, { op: "readField", id: A, field: "nope" }, { op: "readField", id: B, field: "totp" }, { op: "readField", id: D, field: "username" },
      { op: "readTotp", id: B, now: 1_700_000_000_000 }, { op: "readTotp", id: C, now: 59_000 }, { op: "readTotp", id: A, now: 59_000 }, { op: "readTotp", id: B }, { op: "readTotp", id: "cred-nothing" },
      { op: "check", id: A }, { op: "check", id: "cred-nothing" }, { op: "check", id: D },
      { op: "fileHas", name: "credentials.json", text: KEY }, { op: "fileHas", name: "credentials.json", text: "mail-pass-made-up" }, { op: "fileHas", name: "credentials.json", text: "Deploy key" },
      { op: "save", input: { id: A, name: "Deploy key (CI)" } }, { op: "save", input: { id: A, name: "Deploy key (CI)", value: "sk-new-MADEUP-value", username: "", website: null, aliases: [] } },
      { op: "read", id: A }, { op: "list" },
      { op: "save", input: { id: B, name: "Mail login", totpSecret: null } }, { op: "save", input: { id: B, name: "Mail login", totpSecret: "not base32 !" } }, { op: "save", input: { id: B, name: "Mail login", totpSecret: 5 } }, { op: "readTotp", id: B },
      { op: "save", input: { id: "cred-nothing", name: "x" } },
      { op: "clock", now: 1_700_000_100_000 }, { op: "save", input: { id: C, name: "Seed renamed", value: "MFRGGZDFMZTWQ2LK" } }, { op: "list" }, { op: "clock", now: 1_700_000_000_000 },
      { op: "reopen" }, { op: "list" }, { op: "read", id: A }, { op: "read", id: C },
      { op: "remove", id: D }, { op: "remove", id: D }, { op: "remove", id: "cred-nothing" }, { op: "list" }, { op: "fileHas", name: "credentials.json", text: "private words" },
    ],
  }));
  scenarios.push(await run("save refusals", {
    steps: [
      { op: "save", input: null }, { op: "save", input: "x" }, { op: "save", input: 5 }, { op: "save", input: [] }, { op: "save", input: {} }, { op: "save", input: { name: "" } }, { op: "save", input: { name: "   " } }, { op: "save", input: { name: 5 } },
      { op: "save", input: { name: R("n", 81), value: "x" } }, { op: "save", input: { name: R("n", 80), value: "x" } }, { op: "save", input: { name: "no value" } }, { op: "save", input: { name: "x", kind: "bogus", value: "v" } }, { op: "save", input: { name: "x", kind: 5, value: "v" } },
      { op: "save", input: { name: "blank", value: "   " } }, { op: "save", input: { name: "numeric", value: 5 } }, { op: "save", input: { name: "obj", value: {} } },
      { op: "save", input: { name: "big", value: R("v", 16001) } }, { op: "save", input: { name: "edge", value: R("v", 16000) } },
      { op: "save", input: { name: "user", value: "v", username: R("u", 201) } }, { op: "save", input: { name: "user", value: "v", username: R("u", 200) } }, { op: "save", input: { name: "user", value: "v", username: 5 } },
      { op: "save", input: { name: "web", value: "v", website: R("w", 301) } }, { op: "save", input: { name: "notes", value: "v", notes: R("n", 2001) } }, { op: "save", input: { name: "notes", value: "v", notes: R("n", 2000) } },
      { op: "save", input: { name: "aliases", value: "v", aliases: Array.from({ length: 30 }, (_, i) => `site${i}.example.com`) } },
      { op: "save", input: { name: "aliases", value: "v", aliases: [R("x", 400) + ".com"] } },
      { op: "save", input: { name: "ünï 😀", value: "ünï-secret-😀" } }, { op: "list" }, { op: "read", id: "@id:7" },
      { op: "save", input: { id: 5, name: "x", value: "y" } }, { op: "save", input: { id: null, name: "null id", value: "y" } },
    ],
  }));
  scenarios.push(await run("cards", {
    steps: [
      { op: "save", input: { name: "Visa", kind: "payment-card", fields: { number: "4111 1111-1111 1111", cvv: "123", pin: "4321", cardholderName: "Pat Example", expiryMonth: "3", expiryYear: "2030", billingZip: "12345", brand: "" } } },
      { op: "save", input: { name: "Amex", kind: "payment-card", value: "340000000000009", card: { cardType: " DEBIT ", expiryMonth: 12, expiryYear: 28, billingAddress: "1 Main St" } } },
      { op: "save", input: { name: "bad number", kind: "payment-card", value: "1234" } }, { op: "save", input: { name: "no number", kind: "payment-card" } }, { op: "save", input: { name: "bad type", kind: "payment-card", value: "4111111111111111", card: { cardType: "gold" } } },
      { op: "save", input: { name: "bad cvv", kind: "payment-card", value: "4111111111111111", fields: { cvv: "12" } } }, { op: "save", input: { name: "bad cvv2", kind: "payment-card", value: "4111111111111111", fields: { cvv: 12 } } }, { op: "save", input: { name: "bad pin", kind: "payment-card", value: "4111111111111111", fields: { pin: "12" } } },
      { op: "save", input: { name: "bad month", kind: "payment-card", value: "4111111111111111", fields: { expiryMonth: "13" } } }, { op: "save", input: { name: "bad year", kind: "payment-card", value: "4111111111111111", fields: { expiryYear: "20x" } } }, { op: "save", input: { name: "bad num type", kind: "payment-card", fields: { number: 5 } } },
      { op: "list" }, { op: "read", id: A }, { op: "readField", id: A, field: "number" }, { op: "readField", id: A, field: "cvv" }, { op: "readField", id: A, field: "pin" }, { op: "readField", id: A, field: "expiry" }, { op: "readField", id: A, field: "expiryYearShort" }, { op: "readField", id: A, field: "cardholderName" }, { op: "readField", id: A, field: "billingZip" }, { op: "readField", id: A, field: "billingAddress" }, { op: "readField", id: A, field: "last4" }, { op: "readField", id: A, field: "brand" }, { op: "readField", id: A, field: "bogus" },
      { op: "readField", id: B, field: "cvv" }, { op: "readField", id: B, field: "expiry" }, { op: "readField", id: B, field: "cardType" },
      { op: "save", input: { id: A, name: "Visa", fields: { cvv: "" , pin: null, cardholderName: null } } }, { op: "readField", id: A, field: "cvv" }, { op: "readField", id: A, field: "cardholderName" },
      { op: "save", input: { id: A, name: "Visa", fields: { number: "5500 0000 0000 0004" } } }, { op: "readField", id: A, field: "number" }, { op: "list" },
      { op: "save", input: { name: "Licence", kind: "id-card", fields: { number: "D1234567", documentNumber: "DOC-99", holderName: "Pat Example", issuer: "DMV", state: "CA", country: "US", issueDate: "2020-01-02", expiryDate: "2030-01-02", dateOfBirth: "1990-05-06", idType: "Passport" } } },
      { op: "save", input: { name: "Bad id type", kind: "id-card", value: "X1", idCard: { idType: "library" } } }, { op: "save", input: { name: "Bad date", kind: "id-card", value: "X1", idCard: { expiryDate: "2030-13-45" } } }, { op: "save", input: { name: "Long", kind: "id-card", value: R("X", 121) } }, { op: "save", input: { name: "No id", kind: "id-card" } },
      { op: "save", input: { name: "Bad doc", kind: "id-card", value: "X1", fields: { documentNumber: R("D", 121) } } },
      { op: "list" }, { op: "read", id: C }, { op: "readField", id: C, field: "number" }, { op: "readField", id: C, field: "documentNumber" }, { op: "readField", id: C, field: "holderName" }, { op: "readField", id: C, field: "expiryDate" }, { op: "readField", id: C, field: "bogus" }, { op: "readField", id: C, field: "username" },
      { op: "findForSite", input: { query: "pat" } }, { op: "findForSite", input: { kind: "payment-card" } }, { op: "findForSite", input: { kind: "ID-CARD", query: "dmv" } }, { op: "findForSite", input: { query: "4111" } }, { op: "findForSite", input: { query: "1111" } },
      { op: "save", input: { id: A, name: "Visa", kind: "login", value: "now a plain value" } }, { op: "list" },
      { op: "reopen" }, { op: "readField", id: B, field: "number" }, { op: "readField", id: C, field: "documentNumber" }, { op: "fileHas", name: "credentials.json", text: "4111111111111111" }, { op: "fileHas", name: "credentials.json", text: "D1234567" },
    ],
  }));
  scenarios.push(await run("sites and choices", {
    steps: [
      { op: "save", input: { name: "GitHub", kind: "login", value: "gh-pass-made-up", username: "octo", website: "https://github.com", aliases: ["gist.github.com"] } },
      { op: "save", input: { name: "Shop", kind: "login", value: "shop-pass-made-up", username: "me", website: "https://www.shop.example.co.uk/account" } },
      { op: "save", input: { name: "Local app", kind: "api-key", value: "local-key-made-up", website: "http://localhost:3000" } },
      { op: "save", input: { name: "Cloud key", kind: "api-key", value: "cloud-key-made-up", notes: "billing github" } },
      { op: "save", input: { name: "Zeta", kind: "login", value: "z-made-up", website: "https://github.com/login" } },
      { op: "findForSite", input: { url: "https://github.com/login" } }, { op: "findForSite", input: { url: "https://gist.github.com" } }, { op: "findForSite", input: { url: "https://shop.example.co.uk" } }, { op: "findForSite", input: { url: "http://localhost:3000/x" } }, { op: "findForSite", input: { url: "https://example.org" } },
      { op: "findForSite", input: { query: "GITHUB" } }, { op: "findForSite", input: { url: "https://github.com", query: "billing" } }, { op: "findForSite", input: { query: "billing", kind: "api-key" } }, { op: "findForSite", input: { kind: "login" } }, { op: "findForSite", input: {} }, { op: "findForSite", input: { url: null, query: null, kind: null } },
      { op: "findForSite", input: { includeManagers: true, query: "github" } },
      { op: "workflowChoices", input: {} }, { op: "workflowChoices", input: { query: "git" } }, { op: "workflowChoices", input: { query: "zzz" } }, { op: "workflowChoices", input: { query: null, refresh: true } },
      { op: "resolve", method: "respond", args: ["req", { action: "answer", value: { $credential: A } }] },
      { op: "resolve", method: "respond", args: ["req", { action: "answer", value: "plain" }] },
      { op: "resolve", method: "respond", args: ["req", { content: { token: { $credential: B, prefix: "Bearer " }, other: "x" } }] },
      { op: "resolve", method: "respond", args: ["req", { content: { a: { $credential: A }, b: { $credential: A }, c: { $credential: "@id:3", field: "username" } } }] },
      { op: "resolve", method: "saveMcpServer", args: [{ name: "srv", env: { KEY: { $credential: A } }, headers: { Authorization: { $credential: C, prefix: "Bearer " } }, oauth: { clientSecret: { $credential: D } } }] },
      { op: "resolve", method: "saveMcpServer", args: [{ name: "srv", env: { KEY: { $credential: A, prefix: "Bearer " } } }] },
      { op: "resolve", method: "saveMcpServer", args: [{ name: "srv", env: { KEY: { $credential: "gone" } } }] },
      { op: "resolve", method: "saveMcpServer", args: [{ name: { $credential: A } }] },
      { op: "resolve", method: "connectProviderService", args: ["a", "b", { key: { $credential: A, prefix: "Token " } }] },
      { op: "resolve", method: "providerUseToken", args: ["p", { $credential: A }] }, { op: "resolve", method: "link.voice.key", args: ["p", { $credential: A, field: "bad field!" }] },
      { op: "resolve", method: "plugins.configure", args: ["id", { token: { $credential: A }, n: 5 }] }, { op: "resolve", method: "plugins.install", args: ["id", { config: { token: { $credential: A } } }] },
      { op: "resolve", method: "other", args: [{ $credential: A }] }, { op: "resolve", method: "respond", args: ["req", { value: { $credential: 5 } }] }, { op: "resolve", method: "respond", args: ["req", { value: { $credential: A, extra: 1 } }] },
      { op: "resolve", method: "respond", args: ["req", { value: { $credential: A, prefix: "no-space" } }] }, { op: "resolve", method: "respond", args: ["req", { value: { $credential: A, prefix: "X-" }, deep: { $credential: A } }] },
      { op: "check", id: A }, { op: "reopen" }, { op: "findForSite", input: { url: "https://github.com" } },
    ],
  }));
  scenarios.push(await run("wrapped key", {
    wrap: true,
    steps: [
      { op: "save", input: { name: "Wrapped", value: "wrapped-secret-made-up" } }, { op: "read", id: A }, { op: "reopen" }, { op: "read", id: A }, { op: "list" }, { op: "fileHas", name: "credentials.json", text: "wrapped-secret-made-up" }, { op: "fileHas", name: "credentials.json", text: "bk1." },
    ],
  }));
  scenarios.push(await run("locked", {
    wrap: true,
    steps: [
      { op: "save", input: { name: "Before", value: "before-secret-made-up" } }, { op: "locked" },
      { op: "file", name: "credentials.json", text: JSON.stringify({ version: 1, key: "bk1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", wrapped: true, entries: [{ id: "cred-lockedlocked", name: "Hidden", kind: "api-key", source: "vault", secret: "xx", createdAt: 1, updatedAt: 2 }] }) },
      { op: "reopen" }, { op: "locked" }, { op: "writable" }, { op: "list" }, { op: "save", input: { name: "Nope", value: "x" } }, { op: "remove", id: "cred-lockedlocked" }, { op: "read", id: "cred-lockedlocked" }, { op: "check", id: "cred-lockedlocked" }, { op: "findForSite", input: { query: "hidden" } },
      { op: "file", name: "credentials.json", text: "{ this is not json" }, { op: "reopen" }, { op: "locked" }, { op: "list" },
    ],
  }));
  scenarios.push(await run("password managers", {
    tools: { op: OP, bw: BW },
    steps: [
      { op: "managers", refresh: true }, { op: "managers" },
      { op: "vaults", manager: "onepassword" }, { op: "items", manager: "onepassword", vaultId: "vault-1", query: "" }, { op: "items", manager: "onepassword", vaultId: "vault-1", query: "GIT" }, { op: "items", manager: "onepassword", vaultId: "vault-1", query: "zzz" }, { op: "items", manager: "onepassword", vaultId: "vault-2", query: "" }, { op: "items", manager: "onepassword", vaultId: "-bad", query: "" }, { op: "items", manager: "onepassword", vaultId: R("x", 300), query: "" },
      { op: "item", manager: "onepassword", vaultId: "vault-1", itemId: "item-1" }, { op: "item", manager: "onepassword", vaultId: "vault-1", itemId: "item-2" }, { op: "item", manager: "onepassword", vaultId: "vault-1", itemId: "nope" }, { op: "item", manager: "onepassword", vaultId: "vault-1", itemId: 5 },
      { op: "vaults", manager: "nonesuch" }, { op: "vaults", manager: 5 },
      { op: "vaults", manager: "bitwarden" }, { op: "unlock", manager: "bitwarden", secret: { password: "wrong-pass-made-up" } }, { op: "unlock", manager: "bitwarden", secret: { password: R("p", 1025) } }, { op: "unlock", manager: "bitwarden", secret: { password: "" } }, { op: "unlock", manager: "bitwarden", secret: { password: 5 } }, { op: "unlock", manager: "bitwarden", secret: null }, { op: "unlock", manager: "bitwarden", secret: { password: "right-pass-made-up" } }, { op: "managers", refresh: true }, { op: "vaults", manager: "bitwarden" }, { op: "items", manager: "bitwarden", vaultId: "f1", query: "" }, { op: "items", manager: "bitwarden", vaultId: "none", query: "" }, { op: "item", manager: "bitwarden", vaultId: "f1", itemId: "b1" },
      { op: "unlock", manager: "onepassword", secret: { password: "x" } }, { op: "unlock", manager: "protonpass", secret: { password: "x" } },
      { op: "link", input: { manager: "onepassword", vaultId: "vault-1", itemId: "item-1", fieldId: "tok1", name: "GitHub token" } },
      { op: "link", input: { manager: "onepassword", vaultId: "vault-1", itemId: "item-1", fieldId: "otp1", name: "GitHub OTP", totp: true } },
      { op: "link", input: { manager: "onepassword", vaultId: "vault-1", itemId: "item-1", fieldId: "nope", name: "Missing field" } },
      { op: "link", input: { manager: "bitwarden", vaultId: "f1", itemId: "b1", fieldId: "password", name: "Bank" } },
      { op: "link", input: { manager: "bitwarden", vaultId: "f1", itemId: "b1", fieldId: "field:pin", name: "Bank PIN" } },
      { op: "link", input: { manager: "other", vaultId: "x", itemId: "y", fieldId: "z", name: "Bad" } }, { op: "link", input: null }, { op: "link", input: { manager: "onepassword" } },
      { op: "list" },
      { op: "read", id: "@id:0" }, { op: "read", id: "@id:2" }, { op: "read", id: "@id:3" }, { op: "readTotp", id: "@id:1", now: 59_000 }, { op: "readTotp", id: "@id:3", now: 59_000 }, { op: "readField", id: "@id:0", field: "username" }, { op: "check", id: "@id:0" },
      { op: "save", input: { id: "@id:0", name: "GitHub token", value: "x" } }, { op: "save", input: { id: "@id:0", name: "GitHub token", totpSecret: "JBSWY3DPEHPK3PXP" } }, { op: "save", input: { id: "@id:0", name: "GitHub token (renamed)", username: "octo" } },
      { op: "copyFromManager", input: { manager: "onepassword", vaultId: "vault-1", itemId: "item-1", fieldId: "tok1", name: "Copied token" } }, { op: "copyFromManager", input: { manager: "bitwarden", vaultId: "f1", itemId: "b1", fieldId: "password", name: "Copied bank" } }, { op: "copyFromManager", input: { manager: "onepassword", vaultId: "vault-1", itemId: "item-1", fieldId: "nope", name: "x" } },
      { op: "list" },
      { op: "read", id: "mgr:onepassword:dmF1bHQtMQ:aXRlbS0y" }, { op: "readField", id: "mgr:onepassword:dmF1bHQtMQ:aXRlbS0y", field: "username" }, { op: "readField", id: "mgr:onepassword:dmF1bHQtMQ:aXRlbS0y", field: "other" }, { op: "readTotp", id: "mgr:onepassword:dmF1bHQtMQ:aXRlbS0x", now: 59_000 }, { op: "readTotp", id: "mgr:onepassword:dmF1bHQtMQ:aXRlbS0y", now: 59_000 }, { op: "read", id: "mgr:onepassword:dmF1bHQtMQ:bm9wZQ" }, { op: "read", id: "mgr:bitwarden:ZjE:YjE" }, { op: "readTotp", id: "mgr:bitwarden:ZjE:YjE", now: 59_000 }, { op: "readField", id: "mgr:bitwarden:ZjE:YjE", field: "username" },
      { op: "findForSite", input: { url: "https://github.com/login", includeManagers: true } }, { op: "findForSite", input: { query: "bank", includeManagers: true } }, { op: "workflowChoices", input: { query: "" } }, { op: "workflowChoices", input: { query: "cloud", refresh: true } },
      { op: "lock", manager: "bitwarden" }, { op: "read", id: "@id:3" }, { op: "managers", refresh: true }, { op: "lock", manager: "onepassword" }, { op: "lock", manager: "nonesuch" },
      { op: "removeTool", name: "op" }, { op: "read", id: "@id:0" }, { op: "check", id: "@id:0" }, { op: "managers", refresh: true },
      { op: "tool", name: "op", script: "#!/bin/sh\nsleep 0\necho boom >&2\nexit 3\n" }, { op: "read", id: "@id:0" }, { op: "managers", refresh: true },
      { op: "remove", id: "@id:0" }, { op: "list" },
    ],
  }));
  save("credentials", { scenarios });
}

// ── credential grants and recipient grants: scenarios ─────────────────────────────────────────
{
  const { runGrants, runRecipients, START } = await import("./scenario-grants.mjs");
  const sha = "0123456789abcdef".repeat(4);
  const exec = `exec:/usr/bin/git@sha256:${sha.slice(0, 16)}:${sha.slice(16, 32)}`;
  const execOther = `exec:/usr/bin/git@sha256:${R("f", 16)}:${sha.slice(16, 32)}`;
  const T = (n) => START + n;
  const base = { botId: "bot-1", botName: "Helper", credentialId: "cred-1", credentialName: "Deploy key", destination: "https://api.example.com", destinationLabel: "api.example.com", operation: "bearer_get" };
  const q = (over = {}) => ({ botId: "bot-1", credentialId: "cred-1", destination: "https://api.example.com", operation: "bearer_get", ...over });
  const grantScenarios = [];
  const g = async (name, options, steps) => grantScenarios.push({ name, ...(await runGrants(grants.CredentialGrants, { options, steps })) });
  await g("standing grants", undefined, [
    { op: "list" }, { op: "check", input: q() }, { op: "lookup", input: q() },
    { op: "set", input: { ...base, level: "always" } }, { op: "check", input: q() }, { op: "check", input: q({ isOwnerPrivateChat: false }) }, { op: "check", input: q({ destination: "https://other.example.com" }) }, { op: "check", input: q({ operation: "https_header" }) }, { op: "check", input: q({ botId: "bot-2" }) },
    { op: "set", input: { ...base, level: "deny", operation: "https_form" } }, { op: "check", input: q({ operation: "https_form" }) }, { op: "check", input: q({ operation: "https_form", isOwnerPrivateChat: false }) },
    { op: "clock", now: T(1000) }, { op: "set", input: { ...base, level: "deny" } }, { op: "check", input: q() }, { op: "list" }, { op: "list", filter: { botId: "bot-1" } }, { op: "list", filter: { botId: "nobody" } }, { op: "list", filter: { credentialId: "cred-1" } },
    { op: "set", input: { ...base, level: "ask" } }, { op: "check", input: q() }, { op: "list" }, { op: "set", input: { ...base, level: "ask" } },
    { op: "set", input: { ...base, level: "today", expiresAt: T(5000) } }, { op: "check", input: q() }, { op: "clock", now: T(4999) }, { op: "check", input: q() }, { op: "clock", now: T(5000) }, { op: "check", input: q() }, { op: "list" },
    { op: "set", input: { ...base, level: "today", expiresAt: T(1_000_000) } }, { op: "touch", id: "@id:0" }, { op: "touch", id: "@id:99" }, { op: "touch", id: "nothing" }, { op: "list" }, { op: "clock", now: T(2000) }, { op: "touch", id: "@id:0" }, { op: "list" },
    { op: "dump" }, { op: "reopen" }, { op: "list" }, { op: "check", input: q() },
    { op: "set", input: { ...base, level: "always", credentialId: "cred-2", credentialName: "" } }, { op: "set", input: { ...base, level: "always", botName: "", source: "" , destinationLabel: ""} },
    { op: "revoke", id: "@id:99" }, { op: "revoke", id: "nope" }, { op: "revoke", id: "@id:0" }, { op: "list" }, { op: "revokeFor", id: "cred-2" }, { op: "revokeFor", id: "cred-2" }, { op: "list" }, { op: "revoke" }, { op: "revoke" }, { op: "dump" },
  ]);
  await g("set refusals", undefined, [
    { op: "set", input: { ...base, level: "always", isOwnerPrivateChat: false } }, { op: "set", input: { ...base, level: "sometimes" } }, { op: "set", input: { ...base, level: undefined } }, { op: "set", input: { ...base, botId: "", level: "always" } }, { op: "set", input: { ...base, credentialId: "", level: "always" } }, { op: "set", input: { ...base, destination: "", level: "always" } }, { op: "set", input: { ...base, destination: {}, level: "always" } }, { op: "set", input: { ...base, destination: { key: "https://k.example.com" }, level: "always" } }, { op: "set", input: { ...base, operation: "nope", level: "always" } }, { op: "set", input: { ...base, operation: undefined, level: "always" } },
    { op: "set", input: { ...base, operation: "native_fill", level: "always" } }, { op: "set", input: { ...base, operation: "native_fill", level: "today" } }, { op: "set", input: { ...base, operation: "native_fill", destination: "native:notes", level: "deny" } }, { op: "check", input: q({ operation: "native_fill", destination: "native:notes" }) },
    { op: "set", input: { ...base, operation: "env_exec", destination: "/usr/bin/git", level: "always" } }, { op: "set", input: { ...base, operation: "env_exec", destination: exec, level: "always" } }, { op: "set", input: { ...base, operation: "env_exec", destination: exec.replace("@sha256", "@sha1"), level: "always" } }, { op: "set", input: { ...base, operation: "env_exec", destination: exec.toUpperCase(), level: "always" } },
    { op: "hasPrior", input: { botId: "bot-1", credentialId: "cred-1", resolvedPath: "/usr/bin/git", exeSha256: R("f", 64) } }, { op: "hasPrior", input: { botId: "bot-1", credentialId: "cred-1", resolvedPath: "/usr/bin/git", exeSha256: sha } }, { op: "hasPrior", input: { botId: "bot-1", credentialId: "cred-1", resolvedPath: "/usr/bin/git", exeSha256: sha.toUpperCase() } }, { op: "hasPrior", input: { botId: "bot-2", credentialId: "cred-1", resolvedPath: "/usr/bin/git", exeSha256: R("f", 64) } }, { op: "hasPrior", input: { botId: "bot-1", credentialId: "cred-1", resolvedPath: "", exeSha256: sha } }, { op: "hasPrior", input: { botId: "bot-1", credentialId: "cred-1", resolvedPath: "/usr/bin/git" } }, { op: "hasPrior", input: { botId: null, credentialId: null, resolvedPath: "/usr/bin/git", exeSha256: sha } },
    { op: "check", input: q({ operation: "env_exec", destination: exec }) }, { op: "check", input: q({ operation: "env_exec", destination: execOther }) },
    { op: "set", input: { ...base, botName: R("N", 200), credentialName: "C\n\t  x".repeat(60), source: R("s", 80), destinationLabel: "\u0001L\u007f".repeat(100), level: "always" } }, { op: "list" },
    { op: "set", input: { ...base, botId: 5, credentialId: 7, level: "always" } }, { op: "list" },
  ]);
  await g("page fill families", undefined, [
    { op: "set", input: { ...base, operation: "extension_fill", level: "always" } }, { op: "check", input: q({ operation: "page_fill" }) }, { op: "check", input: q({ operation: "extension_fill" }) }, { op: "check", input: q({ operation: "page_fill_submit" }) },
    { op: "set", input: { ...base, operation: "page_fill_submit", level: "always" } }, { op: "check", input: q({ operation: "page_fill" }) }, { op: "check", input: q({ operation: "page_fill", isOwnerPrivateChat: false }) }, { op: "check", input: q({ operation: "page_fill_submit" }) },
    { op: "set", input: { ...base, operation: "page_fill", level: "deny" } }, { op: "check", input: q({ operation: "page_fill" }) }, { op: "check", input: q({ operation: "extension_fill" }) }, { op: "check", input: q({ operation: "page_fill_submit" }) },
    { op: "set", input: { ...base, operation: "page_fill", level: "ask" } }, { op: "set", input: { ...base, operation: "extension_fill", level: "deny" } }, { op: "check", input: q({ operation: "page_fill" }) }, { op: "check", input: q({ operation: "page_fill_submit" }) }, { op: "check", input: q({ operation: "extension_fill" }) }, { op: "list" },
  ]);
  await g("audit", undefined, [
    { op: "recordAudit", input: { botId: "bot-1", botName: "Helper", credentialId: "cred-1", credentialName: "Deploy key", destination: "api.example.com", operation: "bearer_get", outcome: "allowed", grantLevel: "always", reason: "used it", workflowRunId: "run-1", workflowName: "Deploy", workflowNodeId: "n1", workflowNodeLabel: "Call API" } },
    { op: "clock", now: T(10) }, { op: "recordAudit", input: { botId: "bot-2", operation: "unknown_operation", outcome: "denied" } }, { op: "recordAudit", input: { botId: "bot-1", credentialId: "cred-2", operation: "env_exec", outcome: R("o", 100), reason: R("r", 300), source: "", destination: R("d", 300) } },
    { op: "recordAudit", input: { botId: "b", operation: "https_form", outcome: "denied", reason: "echoed hunter2-secret value" } }, { op: "recordAudit", input: { botId: 5, outcome: 7 } }, { op: "recordAudit", input: { outcome: "allowed" } },
    { op: "audit" }, { op: "audit", options: { limit: 1 } }, { op: "audit", options: { limit: 0 } }, { op: "audit", options: { limit: "2" } }, { op: "audit", options: { limit: -5 } }, { op: "audit", options: { limit: 100000 } }, { op: "audit", options: { botId: "bot-1" } }, { op: "audit", options: { credentialId: "cred-2" } }, { op: "audit", options: { workflowRunId: "run-1" } }, { op: "audit", options: { workflowNodeId: "n1", botId: "bot-1" } }, { op: "audit", options: { workflowNodeId: "nope" } },
    { op: "reopen" }, { op: "audit" }, { op: "dump" },
  ]);
  await g("rate limits", { rateWindowMs: 1000, maxUsesPerWindow: 3, maxFailuresPerWindow: 2 }, [
    { op: "rate", botId: "a" }, { op: "rate", botId: "a" }, { op: "rate", botId: "a" }, { op: "rate", botId: "a" }, { op: "rate", botId: "b" }, { op: "clock", now: T(400) }, { op: "rate", botId: "a" }, { op: "clock", now: T(1000) }, { op: "rate", botId: "a" }, { op: "clock", now: T(1001) }, { op: "rate", botId: "a" }, { op: "rate", botId: "a" },
    { op: "rateFail", botId: "c" }, { op: "rate", botId: "c" }, { op: "rateFail", botId: "c" }, { op: "rate", botId: "c" }, { op: "clock", now: T(1500) }, { op: "rate", botId: "c" }, { op: "clock", now: T(2400) }, { op: "rate", botId: "c" }, { op: "clock", now: T(2600) }, { op: "rate", botId: "c" },
    { op: "rate", botId: "" }, { op: "rate", botId: null }, { op: "rate" }, { op: "rate", botId: 5 }, { op: "rateFail", botId: "" }, { op: "rateFail" }, { op: "rate", botId: "unknown" },
  ]);
  await g("files", undefined, [
    { op: "file", text: "not json" }, { op: "reopen" }, { op: "list" }, { op: "audit" }, { op: "set", input: { ...base, level: "always" } }, { op: "dump" },
    { op: "file", text: JSON.stringify({ version: 1, grants: [
      { id: "cg-aaaaaaaaaaaa", botId: "b", credentialId: "c", destination: "https://a.example.com", operation: "bearer_get", level: "always", createdAt: 1, updatedAt: 2, expiresAt: null, lastUsedAt: null, useCount: 0 },
      { id: "cg-bbbbbbbbbbbb", botId: "b", credentialId: "c", destination: "https://a.example.com", operation: "native_fill", level: "always" },
      { id: "cg-cccccccccccc", botId: "b", credentialId: "c", destination: "native:x", operation: "native_fill", level: "deny" },
      { id: "cg-dddddddddddd", botId: "b", credentialId: "c", destination: "/usr/bin/git", operation: "env_exec", level: "always" },
      { id: "cg-eeeeeeeeeeee", botId: "b", credentialId: "c", destination: exec, operation: "env_exec", level: "always" },
      { id: "cg-ffffffffffff", botId: "b", credentialId: "c", destination: "https://a.example.com", operation: "bearer_get", level: "ask" },
      { id: "cg-000000000001", botId: "b", credentialId: "c", destination: "https://a.example.com", operation: "other", level: "always" },
      { id: "cg-000000000002", botId: "b", credentialId: "c", destination: "https://t.example.com", operation: "bearer_get", level: "today", expiresAt: START + 1000 },
      { id: "cg-000000000003", botId: "b", credentialId: "c", destination: "https://t2.example.com", operation: "bearer_get", level: "today" },
      { id: "cg-000000000004", botId: 5, credentialId: "c", destination: "https://a.example.com", operation: "bearer_get", level: "always" }, null, "x", { id: 5 },
    ], audit: [{ id: "ca-aaaaaaaaaaaa", outcome: "allowed", at: 1 }, { id: "ca-bbbbbbbbbbbb" }, null, { id: 5, outcome: "x" }, { id: "ca-cccccccccccc", outcome: "denied", extra: true }] }) },
    { op: "reopen" }, { op: "list" }, { op: "audit" }, { op: "dump" }, { op: "prune" }, { op: "dump" }, { op: "clock", now: T(2000) }, { op: "prune" }, { op: "list" },
    { op: "file", text: JSON.stringify({ grants: "nope", audit: {} }) }, { op: "reopen" }, { op: "list" }, { op: "file", text: "[]" }, { op: "reopen" }, { op: "list" }, { op: "file", text: "null" }, { op: "reopen" }, { op: "list" },
  ]);
  // Many grants and audit entries: the lists keep their limits.
  await g("limits", undefined, [
    { op: "setMany", count: 505, input: { ...base, level: "always" } }, { op: "list", filter: { credentialId: "cred-7" } }, { op: "list", filter: { credentialId: "cred-504" } }, { op: "revokeFor", id: "cred-0" }, { op: "revokeFor", id: "cred-504" }, { op: "revokeFor", id: "cred-5" },
    { op: "auditMany", count: 502 }, { op: "audit", options: { limit: 3 } },
  ]);
  save("grant_scenarios", { grants: grantScenarios });
}

// ── recipient grants: scenarios ───────────────────────────────────────────────────────────────
{
  const { runRecipients, START } = await import("./scenario-grants.mjs");
  const T = (n) => START + n;
  const list = [];
  const r = async (name, steps) => list.push({ name, ...(await runRecipients(recipients.RecipientGrants, { steps })) });
  const mail = (over = {}) => ({ botId: "bot-1", botName: "Helper", channel: "email", connector: "gmail", recipient: "Alice@Example.com", ...over });
  await r("grants and audit", [
    { op: "isCorrupt" }, { op: "list" }, { op: "audit" }, { op: "find", input: mail() },
    { op: "set", input: mail() }, { op: "set", input: mail() }, { op: "find", input: mail() }, { op: "find", input: mail({ recipient: "alice@example.com" }) }, { op: "find", input: mail({ recipient: "bob@example.com" }) }, { op: "find", input: mail({ account: "me@x.com" }) }, { op: "find", input: mail({ botId: "bot-2" }) }, { op: "find", input: mail({ connector: "outlook" }) }, { op: "find", input: mail({ channel: "imessage" }) },
    { op: "clock", now: T(50) }, { op: "set", input: mail({ botName: "Renamed" }) }, { op: "set", input: mail({ account: "Me@X.com" }) }, { op: "set", input: mail({ recipient: "Bob@Example.com", connector: " GMAIL " }) }, { op: "set", input: { botId: "bot-1", channel: "imessage", connector: "imessage", recipient: "+1 (555) 123-4567" } }, { op: "set", input: { botId: "bot-1", botName: "", channel: "imessage", connector: "messages", recipient: "Pal@Example.com", account: "" } },
    { op: "list" }, { op: "list", filter: { botId: "bot-1", channel: "email" } }, { op: "list", filter: { connector: " GMAIL " } }, { op: "list", filter: { channel: "imessage" } }, { op: "list", filter: { botId: "nobody" } },
    { op: "checkAll", input: { botId: "bot-1", channel: "email", connector: "gmail", recipients: ["alice@example.com", "BOB@example.com"] } }, { op: "checkAll", input: { botId: "bot-1", channel: "email", connector: "gmail", recipients: ["alice@example.com", "eve@example.com"] } }, { op: "checkAll", input: { botId: "bot-1", channel: "email", connector: "gmail", recipients: [] } }, { op: "checkAll", input: { botId: "bot-1", channel: "email", connector: "gmail", recipients: "alice@example.com" } }, { op: "checkAll", input: { botId: "bot-1", channel: "email", connector: "gmail", recipients: ["alice@example.com"], account: "me@x.com" } },
    { op: "clock", now: T(100) }, { op: "markUsed", id: "@id:0", info: {} }, { op: "markUsed", id: "@id:0", info: { botId: "ignored" } }, { op: "markUsed", id: "nope", info: mail({ recipient: "eve@example.com" }) }, { op: "markUsed", id: "nope" }, { op: "list" },
    { op: "recordAudit", input: mail({ outcome: "denied", reason: "Because " + R("x", 300), grantId: "g1" }) }, { op: "recordAudit", input: { botId: "bot-1", channel: "sms", connector: "x", recipient: "weird <r>", outcome: "" } }, { op: "recordAudit", input: { outcome: "allowed_by_mode", botId: "b", channel: "imessage", recipient: "+15551234567", connector: "imessage", account: "A" } }, { op: "recordAudit", input: {} },
    { op: "audit" }, { op: "audit", filter: { limit: 2 } }, { op: "audit", filter: { botId: "bot-1", channel: "email" } }, { op: "audit", filter: { connector: "GMAIL" } }, { op: "audit", filter: { limit: 0 } }, { op: "audit", filter: { limit: "3" } }, { op: "audit", filter: { limit: 99999 } },
    { op: "reopen" }, { op: "list" },
    { op: "revoke", id: "@id:0" }, { op: "revoke", id: "@id:0" }, { op: "revoke", id: "  " }, { op: "revoke", id: 5 }, { op: "revoke", id: "@id:1 " }, { op: "revokeForBot", botId: "nobody" }, { op: "revokeForBot", botId: " bot-1 " }, { op: "revokeForBot", botId: "" }, { op: "revokeForBot", botId: 5 }, { op: "list" }, { op: "audit", filter: { limit: 4 } }, { op: "dump" },
  ]);
  await r("refusals", [
    { op: "set", input: { channel: "email", connector: "gmail", recipient: "a@b.co" } }, { op: "set", input: { botId: "   ", channel: "email", connector: "gmail", recipient: "a@b.co" } }, { op: "set", input: { botId: "b", channel: "sms", connector: "gmail", recipient: "a@b.co" } }, { op: "set", input: { botId: "b", channel: "email", connector: "", recipient: "a@b.co" } }, { op: "set", input: { botId: "b", channel: "email", connector: "g!", recipient: "a@b.co" } },
    { op: "set", input: { botId: "b", channel: "email", connector: "gmail", recipient: "*@b.co" } }, { op: "set", input: { botId: "b", channel: "email", connector: "gmail", recipient: "Alice <a@b.co>" } }, { op: "set", input: { botId: "b", channel: "email", connector: "gmail", recipient: "a@b.co, c@d.co" } }, { op: "set", input: { botId: "b", channel: "imessage", connector: "imessage", recipient: "12" } }, { op: "set", input: { botId: "b", channel: "imessage", connector: "imessage", recipient: "chat123" } }, { op: "set", input: { botId: "b", channel: "imessage", connector: "imessage", recipient: "*" } },
    { op: "set", input: { botId: R("x", 200), botName: R("N", 200), channel: "email", connector: "gmail", recipient: "a@b.co" } }, { op: "list" }, { op: "audit" },
    { op: "find", input: { botId: "", channel: "email", connector: "gmail", recipient: "a@b.co" } }, { op: "find", input: { botId: "b", channel: "sms", connector: "gmail", recipient: "a@b.co" } }, { op: "find", input: { botId: "b", channel: "email", connector: "", recipient: "a@b.co" } }, { op: "find", input: { botId: "b", channel: "email", connector: "gmail", recipient: "*" } },
  ]);
  await r("files", [
    { op: "file", text: "not json" }, { op: "reopen" }, { op: "isCorrupt" }, { op: "find", input: { botId: "b", channel: "email", connector: "gmail", recipient: "a@b.co" } }, { op: "list" }, { op: "audit" },
    { op: "recordAudit", input: { botId: "b", outcome: "denied", channel: "email", connector: "gmail", recipient: "a@b.co" } }, { op: "dump" },
    { op: "set", input: { botId: "b", botName: "B", channel: "email", connector: "gmail", recipient: "a@b.co" } }, { op: "isCorrupt" }, { op: "dump" },
    { op: "file", text: "[]" }, { op: "reopen" }, { op: "isCorrupt" }, { op: "file", text: JSON.stringify({ grants: {} }) }, { op: "reopen" }, { op: "isCorrupt" }, { op: "file", text: JSON.stringify({ audit: "x" }) }, { op: "reopen" }, { op: "isCorrupt" }, { op: "file", text: "null" }, { op: "reopen" }, { op: "isCorrupt" }, { op: "file", text: "{}" }, { op: "reopen" }, { op: "isCorrupt" },
    { op: "file", text: JSON.stringify({ version: 1, grants: [
      { id: "11111111-1111-4111-8111-111111111111", botId: "b", botName: "B", channel: "email", connector: "Gmail", recipient: "A@B.co", createdAt: 5, updatedAt: 9, lastUsedAt: 7, useCount: 3 },
      { id: "11111111-1111-4111-8111-111111111112", botId: "b", channel: "email", connector: "gmail", recipient: "a@b.co" },
      { id: "11111111-1111-4111-8111-111111111113", botId: "b", channel: "email", connector: "outlook", recipient: "a@b.co", account: "Me", createdAt: "6", updatedAt: -1, lastUsedAt: 0, useCount: "2.9" },
      { id: "11111111-1111-4111-8111-111111111114", botId: "b", channel: "sms", connector: "gmail", recipient: "a@b.co" },
      { id: "11111111-1111-4111-8111-111111111115", botId: "b", channel: "imessage", connector: "imessage", recipient: "+1 555 123 4567", createdAt: 1.9 },
      { id: "", botId: "b", channel: "email", connector: "gmail", recipient: "a@b.co" }, { id: "x", botId: "", channel: "email", connector: "gmail", recipient: "a@b.co" }, { id: "y", botId: "b", channel: "email", connector: "gmail", recipient: "*" }, { id: "z", botId: "b", channel: "email", connector: "", recipient: "a@b.co" }, null, "x", 5,
    ], audit: [
      { id: "22222222-2222-4222-8222-222222222221", at: 3, botId: "b", channel: "email", connector: "gmail", recipient: "A@B.co", outcome: "allowed", grantId: "g", reason: "r", account: "Me" },
      { botId: "b", channel: "sms", recipient: "free text that is long ".repeat(10), outcome: "" }, { id: "22222222-2222-4222-8222-222222222223", at: "x", botId: 5 }, null, "x",
    ] }) },
    { op: "reopen" }, { op: "isCorrupt" }, { op: "list" }, { op: "audit" }, { op: "dump" },
  ]);
  await r("limits", [
    { op: "setMany", count: 502 }, { op: "find", input: { botId: "b", channel: "email", connector: "gmail", recipient: "u0@example.com" } }, { op: "find", input: { botId: "b", channel: "email", connector: "gmail", recipient: "u501@example.com" } }, { op: "audit", filter: { limit: 2 } },
    { op: "reopen" }, { op: "list", filter: { botId: "nobody" } },
  ]);
  save("recipient_scenarios", { recipients: list });
}

// ── vault: scenarios ──────────────────────────────────────────────────────────────────────────
{
  const { runVault } = await import("./scenario-vault.mjs");
  const vault = await desk("vault.mjs");
  const list = [];
  const v = async (name, keychain, steps) => list.push({ name, ...(await runVault(vault.Vault, { keychain, steps })) });
  const U0 = "vault:@id:0", U1 = "vault:@id:1";
  await v("a secret goes in and comes out", "none", [
    { op: "state" }, { op: "list" }, { op: "put", secret: "s3cret-value-äö", meta: { label: "tickets · API_KEY", kind: "environment", owner: "mcp:1" } }, { op: "get", ref: U0 }, { op: "has", ref: U0 }, { op: "fileHas", text: "s3cret" }, { op: "mode" }, { op: "keyFile" }, { op: "key" }, { op: "list" },
    { op: "put", secret: "s3cret-value-äö", meta: { label: "b", owner: "mcp:1" } }, { op: "put", secret: "new-value", meta: {}, id: U0 }, { op: "get", ref: U0 }, { op: "list" }, { op: "reopen" }, { op: "get", ref: U0 }, { op: "get", ref: U1 },
    { op: "remove", ref: U0 }, { op: "get", ref: U0 }, { op: "remove", ref: U0 }, { op: "has", ref: U0 },
    { op: "put", secret: "", meta: {} }, { op: "put", secret: 7, meta: {} }, { op: "put", secret: null, meta: {} }, { op: "put", secret: R("x", 64001), meta: {} }, { op: "put", secret: R("x", 64000), meta: { label: R("l", 300), kind: R("k", 60), owner: R("o", 300) } }, { op: "list" },
    { op: "get", ref: "vault:../../etc/passwd" }, { op: "get", ref: "not-a-ref" }, { op: "get", ref: "" }, { op: "get", ref: 5 }, { op: "has", ref: "vault:" }, { op: "has", ref: R("x", 81) }, { op: "remove", ref: "../x" },
    { op: "put", secret: "named", meta: { label: "named" }, id: "my-entry_1" }, { op: "get", ref: "vault:my-entry_1" }, { op: "get", ref: "my-entry_1" }, { op: "put", secret: "again", meta: { kind: "k2" }, id: "vault:my-entry_1" }, { op: "list" }, { op: "put", secret: "x", meta: {}, id: "bad id!" }, { op: "put", secret: "x", meta: {}, id: R("a", 81) }, { op: "put", secret: "x", meta: {}, id: R("a", 80) },
    { op: "put", secret: "meta defaults", meta: { label: null, kind: undefined, owner: 5 } }, { op: "put", secret: "meta none" }, { op: "list" },
  ]);
  await v("tampering", "none", [
    { op: "put", secret: "alpha", meta: { label: "a" } }, { op: "put", secret: "bravo", meta: { label: "b" } },
    { op: "swap", a: "@id:0", b: "@id:1" }, { op: "reopen" }, { op: "get", ref: U0 }, { op: "get", ref: U1 },
    { op: "swap", a: "@id:0", b: "@id:1" }, { op: "flip", id: "@id:0" }, { op: "reopen" }, { op: "get", ref: U0 }, { op: "get", ref: U1 }, { op: "list" },
  ]);
  await v("keychain wrapping", "reverse", [
    { op: "state" }, { op: "put", secret: "token", meta: { label: "x" } }, { op: "key" }, { op: "keyFile" }, { op: "reopen" }, { op: "get", ref: U0 }, { op: "fileText" },
    { op: "reopen", keychain: "dead" }, { op: "state" }, { op: "get", ref: U0 }, { op: "list" }, { op: "put", secret: "x", meta: { label: "y" } }, { op: "remove", ref: U0 }, { op: "prune", owner: "", keep: [] }, { op: "fileText" },
    { op: "reopen", keychain: "none" }, { op: "state" }, { op: "put", secret: "x", meta: {} }, { op: "reopen", keychain: "reverse" }, { op: "get", ref: U0 }, { op: "state" },
    { op: "file", text: "{ not json" }, { op: "reopen" }, { op: "state" }, { op: "get", ref: U0 }, { op: "list" }, { op: "unreadable" }, { op: "reset" }, { op: "unreadable" }, { op: "state" }, { op: "put", secret: "fresh", meta: { label: "f" } }, { op: "get", ref: "vault:@id:1" }, { op: "reset" },
    { op: "reopen", keychain: "failing" }, { op: "state" },
  ]);
  await v("adopting a file vault", "none", [
    { op: "put", secret: "dev", meta: { label: "d" } }, { op: "state" }, { op: "keyFile" }, { op: "reopen", keychain: "reverse" }, { op: "get", ref: U0 }, { op: "key" }, { op: "keyFile" }, { op: "state" },
  ]);
  await v("the earlier keychain entry", "earlier", [
    { op: "put", secret: "kept", meta: { label: "k" } }, { op: "retag" }, { op: "key" }, { op: "reopen" }, { op: "get", ref: U0 }, { op: "key" }, { op: "state" }, { op: "put", secret: "more", meta: {} }, { op: "key" }, { op: "reopen", keychain: "reverse" }, { op: "get", ref: U0 }, { op: "state" },
  ]);
  await v("prune", "none", [
    { op: "put", secret: "one", meta: { label: "keep", owner: "mcp:1" } }, { op: "put", secret: "two", meta: { label: "drop", owner: "mcp:1" } }, { op: "put", secret: "three", meta: { label: "other", owner: "mcp:2" } },
    { op: "prune", owner: "mcp:1", keep: [U0] }, { op: "list" }, { op: "get", ref: "vault:@id:2" }, { op: "prune", owner: "mcp:1", keep: [] }, { op: "prune", owner: "mcp:1", keep: [] }, { op: "prune", owner: "nobody", keep: [] }, { op: "list" },
  ]);
  save("vault_scenarios", { vault: list });
}

// ── files the JavaScript writes, to be opened by Rust ─────────────────────────────────────────
{
  const fx = await import("./fixtures.mjs");
  const { rmSync: rm, mkdirSync: mk, cpSync } = await import("node:fs");
  const dirs = join(out, "files");
  rm(dirs, { recursive: true, force: true });
  mk(dirs, { recursive: true });
  const seal = keystore.sealer(Buffer.alloc(32, fx.KEY));
  const wrapOptions = { protect: seal.wrap, reveal: seal.unwrap };
  const vaultModule = await desk("vault.mjs");
  const expected = {};
  for (const [name, store] of [["vault-plain", undefined], ["vault-wrapped", { wrap: seal.wrap, unwrap: seal.unwrap }]]) {
    const vault = new vaultModule.Vault(join(dirs, name), store);
    const refs = fx.VAULT.map((entry) => vault.put(entry.secret, entry.meta));
    expected[name === "vault-plain" ? "vaultPlain" : "vaultWrapped"] = refs;
  }
  expected.credentialsPlain = []; expected.credentialsWrapped = [];
  const answers = {};
  for (const [name, options] of [["credentials-plain", {}], ["credentials-wrapped", wrapOptions]]) {
    const store = new credentials.Credentials({ dir: join(dirs, name), now: () => fx.NOW, ...options });
    const key = name === "credentials-plain" ? "credentialsPlain" : "credentialsWrapped";
    for (const input of fx.SAVED) expected[key].push(await store.save(input));
    answers[key] = await fx.readCredentials(new credentials.Credentials({ dir: join(dirs, name), now: () => fx.NOW, ...options }), expected[key]);
  }
  const grantStore = new grants.CredentialGrants({ dir: join(dirs, "grants"), now: () => fx.NOW });
  grantStore.setGrant({ ...fx.GRANT, level: "always" });
  grantStore.setGrant({ ...fx.GRANT, operation: "https_form", level: "deny" });
  grantStore.setGrant({ ...fx.GRANT, destination: "https://t.example.com", level: "today", expiresAt: fx.NOW + 86_400_000 });
  grantStore.recordAudit({ botId: "bot-1", botName: "Helper", credentialId: "cred-1", destination: "api.example.com", operation: "bearer_get", outcome: "allowed", grantLevel: "always", reason: "used" });
  answers.grants = fx.readGrants(new grants.CredentialGrants({ dir: join(dirs, "grants"), now: () => fx.NOW }));
  const realNow = Date.now;
  Date.now = () => fx.NOW;
  const recipientStore = new recipients.RecipientGrants({ dir: join(dirs, "recipients") });
  const grant = recipientStore.set(fx.RECIPIENT);
  recipientStore.set({ ...fx.RECIPIENT, recipient: "+1 555 123 4567", channel: "imessage", connector: "imessage", account: "" });
  recipientStore.markUsed(grant.id, {});
  recipientStore.recordAudit({ ...fx.RECIPIENT, outcome: "denied", reason: "no" });
  answers.recipients = fx.readRecipients(new recipients.RecipientGrants({ dir: join(dirs, "recipients") }));
  Date.now = realNow;
  mk(join(dirs, "host"));
  writeFileSync(join(dirs, "host", "host.key"), Buffer.alloc(32, fx.KEY).toString("base64") + "\n", { mode: 0o600 });
  const hostWrapped = ["", "hello", "ünï 😀", "x".repeat(300)].map((text) => seal.wrap(text));
  expected.hostWrapped = hostWrapped;
  answers.hostKey = { key: Buffer.alloc(32, fx.KEY).toString("hex"), opens: hostWrapped.map((text) => seal.unwrap(text)) };
  writeFileSync(join(dirs, "expect.json"), JSON.stringify(expected));
  // What each opens as, read back by the JavaScript itself.
  const vaultAnswers = {};
  for (const [name, key, store] of [["vault-plain", "vaultPlain", undefined], ["vault-wrapped", "vaultWrapped", { wrap: seal.wrap, unwrap: seal.unwrap }]]) vaultAnswers[key] = fx.readVault(new vaultModule.Vault(join(dirs, name), store), expected[key]);
  save("files", { expected, answers: { ...answers, ...vaultAnswers }, fixture: { now: fx.NOW, vault: fx.VAULT, saved: fx.SAVED, reads: fx.READS.map(([index, field]) => [index, field ?? null]), grant: fx.GRANT, recipient: fx.RECIPIENT } });
  void cpSync;
}
