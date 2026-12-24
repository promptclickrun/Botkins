// Writes tests/golden/*.json: what the JavaScript this crate follows answers for many inputs, with
// made-up secrets only. `cargo test` replays each input in Rust and compares. Run with
//   node tests/generate.mjs
// from this crate's folder (Node 20 or later; it needs nothing installed). It reads the JavaScript
// and never changes it: the private functions of secure-input.mjs are reached through a copy of the
// module whose imports point at the real files and that adds one `export`.
//
// Each file holds lists of cases. A case holds its inputs and what came back: { value } or { error }
// (the words of a refusal). Folders a case needs are made fresh and written as @dir.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../../..");
const desk = join(root, "desktop/desktop");
const out = join(here, "golden");
mkdirSync(out, { recursive: true });

const attempt = (fn) => {
  try {
    const value = fn();
    return { value: value === undefined ? null : value };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
const attemptAsync = async (fn) => {
  try {
    const value = await fn();
    return { value: value === undefined ? null : value };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
// A long run of one character is written as "@long:<count>:<character>", which the Rust tests expand.
const squeeze = (_, value) => (typeof value === "string" && value.length > 2000 && /^(.)\1*$/su.test(value) ? `@long:${value.length}:${value[0]}` : value);
const save = (name, body) => {
  const text = JSON.stringify(body, squeeze);
  writeFileSync(join(out, name + ".json"), text);
  const count = Object.values(body).reduce((sum, part) => sum + (Array.isArray(part) ? part.length : 0), 0);
  console.log(name.padEnd(14), String(count).padStart(4), "cases", String(text.length).padStart(8), "bytes");
};

// The private functions of secure-input.mjs, through a copy that imports the real modules.
const scratch = mkdtempSync(join(tmpdir(), "bk-secure-golden-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
const source = readFileSync(join(desk, "secure-input.mjs"), "utf8")
  .replace(/from\s+(["'])\.\//g, (_, quote) => `from ${quote}${pathToFileURL(desk).href}/`)
  .concat("\nexport { safeOtpSender, extractSenderEmail, canonicalOtpSender, configuredOtpIssuerOrigins, searchQueryTokens, scrubActiveOtpCodes, label, cleanSubmit, cleanLine, urlOrigin, parseTarget, describe, extensionOutcome, secureRefusal, safeOtpFillError, extensionFieldKindFor, isSecretFieldSource, sanitizeCredentialHit, browserLabel, pickBrowser };\n");
writeFileSync(join(scratch, "secure-input-copy.mjs"), source);
const SI = await import(pathToFileURL(join(scratch, "secure-input-copy.mjs")).href);
const trusted = await import(pathToFileURL(join(desk, "trusted-executable.mjs")).href);
const home = await import(pathToFileURL(join(desk, "person-home.mjs")).href);
const himalaya = await import(pathToFileURL(join(desk, "himalaya.mjs")).href);
const { Interactions } = await import(pathToFileURL(join(desk, "interactions.mjs")).href);

const NOW = 1_700_000_000_000;
const long = (n, c = "a") => c.repeat(n);

// ── one-time codes ──────────────────────────────────────────────────────────────────────────────
{
  const senders = ["Acme <no-reply@acme.example>", "no-reply@acme.example", "  NO-REPLY@ACME.EXAMPLE ", "Bank 123456 https://evil.example/x", "<a@b.example>", "a@b", "+1 (555) 010-0100", "+15550100100", "+0555", "12345", "123", "AB12", "short code 87654", "x\u0000y\u001fz", "", "   ", "Name <>", "Name <not an email>", "a@b.co <c@d.example>", 'Acme "Support" <help@mail.acme.example>', long(100), "é@acme.example", "A@B.EXAMPLE.", "user+tag@example.com", 5, null];
  const issuers = [
    null, [], {},
    [{ sender: "no-reply@acme.example", origins: ["https://acme.example"] }],
    [{ sender: "no-reply@acme.example", origin: "https://acme.example/login" }],
    [{ from: "no-reply@acme.example", targets: ["acme.example", "https://login.acme.example:8443", "http://plain.example", "Acme.Example.", "not a host", "https://acme.example"] }],
    [{ sender: "+15550100100", origins: ["https://sms.example"] }, { sender: "12345", origins: ["sms2.example"] }],
    { "no-reply@acme.example": ["https://acme.example"], "+15550100100": "https://sms.example", "12345": { origins: ["https://short.example"] } },
    { "no-reply@acme.example": { origin: "https://acme.example" } },
    [{ sender: "NO-REPLY@ACME.EXAMPLE", origins: ["https://one.example", "https://two.example", "https://one.example"] }],
    [null, 5, "x", { sender: 5 }, { sender: "no-reply@acme.example" }],
    "text", 7, true,
  ];
  const senderCases = senders.flatMap((raw) => [
    { fn: "safeOtpSender", input: raw, ...attempt(() => SI.safeOtpSender(raw)) },
    { fn: "extractSenderEmail", input: raw, ...attempt(() => SI.extractSenderEmail(raw)) },
    { fn: "canonicalOtpSender", input: raw, ...attempt(() => SI.canonicalOtpSender(raw)) },
  ]);
  const issuerCases = [];
  for (const raw of ["no-reply@acme.example", "Acme <No-Reply@Acme.Example>", "+15550100100", "+1 555 010 0100", "12345", "other@x.example", "", null])
    for (const map of issuers) issuerCases.push({ sender: raw, issuers: map, ...attempt(() => SI.configuredOtpIssuerOrigins(raw, map)) });
  const origins = ["https://acme.example", "https://login.acme.example:8443/x", "http://localhost:3000", "not a url", "", "https://[::1]:99/", "https://Ünï.example/"];
  const tokenCases = origins.map((origin) => ({ origin, ...attempt(() => SI.searchQueryTokens(origin)) }));
  const scrubs = [
    ["Your code is 123456.", ["123456"]],
    ["123456 and 1234567 and 12345678 and a123456b", ["123456", "1234567", "12345678"]],
    ["code 123-456 or 123 456", ["123456"]],
    ["MTIzNDU2", ["123456"]],
    ["see MTIzNDU2 and MTIzNDU2Cg== and MTIzNDU2Cg", ["123456"]],
    ["nothing", ["123456"]],
    ["", ["123456"]],
    ["12 34 56 78", ["12345678"]],
    ["x123456", ["123456"]],
    ["123456x", ["123456"]],
    ["١٢٣٤٥٦ 123456", ["123456"]],
    ["both 111111 and 222222 and 111111", ["111111", "222222"]],
    ["short 12 3", ["123"]],
    ["9999 8888", ["9999", "8888"]],
    ["12 and 123456789 and abc and 123456", ["12", "123456789", "abc", "123456", "123456"]],
    ["MTIzNDU2 MTIzNDU2 and MTIzNDU2Cg", ["123456", "123456"]],
  ];
  const scrubCases = scrubs.map(([text, codes]) => ({ text, codes, ...attempt(() => SI.scrubActiveOtpCodes(text, codes)) }));
  const base = { from: "Acme <no-reply@acme.example>", subject: "Your code", text: "Your Acme verification code is 482913. It expires soon.", receivedAt: NOW - 60_000, source: "mail" };
  const messages = [
    base,
    { ...base, text: "Your verification code: 4829" },
    { ...base, text: "Security code 48291357 for you" },
    { ...base, text: "Your login code is 482 913" },
    { ...base, text: "Your login code is 482-913" },
    { ...base, text: "482913 is your Acme one-time code" },
    { ...base, text: "4829 is your code" },
    { ...base, text: "G-482913 is your Google code" },
    { ...base, text: "OTP: 123456789" },
    { ...base, subject: "Your verification code is 135790", text: "hello" },
    { ...base, text: "Click here to verify. Your verification code is 482913" },
    { ...base, text: "no digits here" },
    { ...base, text: "ref 123456789012 and 55" },
    { ...base, text: "Reset your password: 482913" },
    { ...base, subject: "Magic link", text: "482913" },
    { ...base, text: "482913 and 135790" },
    { ...base, receivedAt: NOW - 11 * 60_000 },
    { ...base, receivedAt: NOW + 60_000 },
    { ...base, receivedAt: NOW + 300_000 },
    { ...base, receivedAt: undefined, time: NOW - 1000 },
    { ...base, receivedAt: undefined, date: NOW - 1000 },
    { ...base, receivedAt: "1700000000000" },
    { ...base, receivedAt: 0 },
    { ...base, receivedAt: null },
    { ...base, from: "other@evil.example" },
    { ...base, from: undefined, sender: "no-reply@acme.example" },
    { ...base, senderAuth: { verified: true, domain: "acme.example" }, from: "x@acme.example" },
    { ...base, senderAuth: { verified: true, domain: "evil.example" }, from: "x@evil.example" },
    { ...base, senderAuth: { verified: false, domain: "acme.example" }, from: "x@acme.example" },
    { ...base, from: "+15550100100", source: "imessage", text: "@acme.example #482913" },
    { ...base, from: "+15550100100", source: "mac_imessage", text: "Code\n@ACME.example. #482913" },
    { ...base, from: "+15550100100", source: "phone_sms", text: "@acme.example #482913\n\n" },
    { ...base, from: "+15550100100", source: "mail", text: "@acme.example #482913" },
    { ...base, from: "+15550100100", source: "sms", text: "Your verification code is 111111\n@acme.example #482913" },
    { ...base, from: "+15550100100", source: "sms", text: "Your code is 482913\n\n@acme.example #482913" },
    { ...base, from: "+15550100100", source: "sms", text: "Hello\n@acme.example #482913" },
    { ...base, from: "+15550100100", source: "sms", text: "x\n@evil.example #482913" },
    { ...base, from: "+15550100100", source: "sms", text: "x\n@login.acme.example #482913" },
    { ...base, from: "+15550100100", source: "sms", text: "x\n@acme.example   #4829" },
    { ...base, from: "+15550100100", source: "sms", text: "x\n@acme.example #123" },
    { ...base, from: "12345", source: "sms", text: "Code 482913" },
    { ...base, text: undefined, body: "Your code 482913" },
    { ...base, text: "Your", body: "code 482913" },
    { ...base, subject: undefined, text: undefined, body: undefined },
    { ...base, source: "  MAIL " },
    { ...base, source: undefined },
    "a string", 5, null, [], { },
  ];
  const queries = [
    { origin: "https://acme.example", windowMs: 600_000 },
    { origin: "https://acme.example", windowMs: 600_000, senderFilter: "no-reply@acme.example" },
    { origin: "https://acme.example", windowMs: 600_000, senderFilter: "nobody" },
    { origin: "https://example.org", windowMs: 600_000, otpIssuers: [{ sender: "no-reply@acme.example", origins: ["https://example.org"] }] },
    { origin: "https://example.org", windowMs: 600_000, otpIssuers: [{ sender: "no-reply@acme.example", origins: ["https://other.example"] }] },
    { origin: "https://example.org", windowMs: 600_000, otpIssuers: { "+15550100100": ["https://example.org"], "12345": "https://example.org" } },
    { origin: "not a url", windowMs: 600_000 },
  ];
  const extractCases = [];
  for (const message of messages)
    for (const query of queries) extractCases.push({ message, query, now: NOW, ...attempt(() => SI.extractOtpFromMessage(message, { ...query, now: NOW })) });
  save("otp", { senders: senderCases, issuers: issuerCases, tokens: tokenCases, scrubs: scrubCases, extracts: extractCases });
}

// ── plans ───────────────────────────────────────────────────────────────────────────────────────
{
  const fields = (...f) => f;
  const text = { key: "username", label: "Username", kind: "text" };
  const pass = { key: "password", label: "Password", kind: "password" };
  const secret = { key: "token", label: "Token", kind: "secret" };
  const code = { key: "code", label: "One-time code", kind: "code", optional: true };
  const url = "https://example.org/sign-in";
  const describes = [
    { operation: "https_form", url, title: "Sign in", fields: [text, pass, code] },
    { operation: "bearer_get", url, title: "Fetch", fields: [secret] },
    { operation: "bearer_get", url: "http://example.org", title: "Fetch", fields: [secret] },
    { operation: "bearer_get", url: "http://localhost:8080/x", title: "Fetch", fields: [secret], allow: true },
    { operation: "bearer_get", url: "http://localhost:8080/x", title: "Fetch", fields: [secret] },
    { operation: "bearer_get", url: "https://user:pw@example.org", title: "Fetch", fields: [secret] },
    { operation: "bearer_get", url: "file:///etc/passwd", title: "Fetch", fields: [secret] },
    { operation: "bearer_get", url, title: "Fetch", fields: [secret, secret] },
    { operation: "bearer_get", url, title: "Fetch", fields: [pass] },
    { operation: "bearer_get", url, title: "", fields: [secret] },
    { operation: "bearer_get", url, title: long(81), fields: [secret] },
    { operation: "bearer_get", url, title: "Fetch\nnow", fields: [secret] },
    { operation: "bearer_get", url, title: "Fetch", fields: [] },
    { operation: "bearer_get", url, title: "Fetch", fields: "no" },
    { operation: "bearer_get", url, title: "Fetch", fields: [{ ...secret, key: "1bad" }] },
    { operation: "bearer_get", url, title: "Fetch", fields: [{ ...secret, label: "" }] },
    { operation: "bearer_get", url, title: "Fetch", fields: [{ ...secret, kind: "nope" }] },
    { operation: "bearer_get", url, title: "Fetch", fields: [{ ...secret, optional: true }] },
    { operation: "nope", url, title: "Fetch", fields: [secret] },
    { operation: undefined, url, title: "Fetch", fields: [secret] },
    { operation: "https_header", url, title: "Header", fields: [secret], header: "X-Api-Key", prefix: "Token ", method: "POST", body: { a: 1 } },
    { operation: "https_header", url, title: "Header", fields: [secret], header: "Authorization" },
    { operation: "https_header", url, title: "Header", fields: [secret], header: "Host" },
    { operation: "https_header", url, title: "Header", fields: [secret], method: "TRACE" },
    { operation: "git_read", url: "https://github.com/acme/repo.git", title: "Clone", fields: [secret] },
    { operation: "git_read", url: "https://example.org/repo", title: "Clone", fields: [secret] },
    { operation: "env_exec", title: "Run", fields: [secret], command: "/bin/echo", envVar: "API_TOKEN" },
    { operation: "page_fill", title: "Fill", fields: [text, pass], url },
    { operation: "page_fill", title: "Fill", fields: [text, pass], url, target: { browser: "native", tabId: 3 } },
    { operation: "page_fill", title: "Fill", fields: [text, pass], url, target: { tabId: 3 }, submit: { mode: "enter" } },
    { operation: "page_fill_submit", title: "Fill", fields: [text, pass], url, submit: { mode: "click", selector: "button.go" } },
    { operation: "page_fill", title: "Fill", fields: [text, pass], url, submit: { mode: "bogus" } },
    { operation: "page_fill", title: "Fill", fields: [text], url, preset: "payment-card" },
    { operation: "page_fill", title: "Card", fields: [{ key: "number", label: "Number", kind: "card-number", credentialField: "number" }, { key: "cvv", label: "CVV", kind: "card-cvv", credentialField: "cvv" }], url, preset: "payment-card" },
    { operation: "page_fill", title: "Card", fields: [{ key: "number", label: "Number", kind: "card-number" }], url, preset: "other" },
    { operation: "native_fill", title: "Native", fields: [secret], target: { pid: 12, element_token: "tok", window_id: 3, app: "Mail", window_title: "Sign in" } },
    { operation: "native_fill", title: "Native", fields: [secret], target: { pid: "x", element_token: "tok" } },
    { operation: "native_fill", title: "Native", fields: [secret], target: { pid: 12 } },
    { operation: "native_fill", title: "Native", fields: [secret], target: { pid: 12, element_token: "tok" }, url },
    { operation: "extension_fill", title: "Ext", fields: [secret], url, target: { deviceId: "d1", tabId: 4 } },
  ];
  const describeCases = describes.map((args) => {
    const { allow, ...rest } = args;
    return { args: rest, allowLocalHttp: allow === true, ...attempt(() => SI.describe(rest, { allowLocalHttp: allow === true })) };
  });
  const targets = [
    [undefined, "page_fill"], [null, "page_fill"], [{}, "page_fill"], [{ browser: "native" }, "page_fill"], [{ browser: "native", tabId: 5 }, "page_fill"],
    [{ browser: "Native", tabId: "5" }, "page_fill"], [{ tabId: 5 }, "page_fill"], [{ tabId: -1 }, "page_fill"], [{ tabId: 1.5 }, "page_fill"], [{ tabId: 5, deviceId: "d1" }, "page_fill"],
    [{ browser: "Work Chrome" }, "page_fill"], [{ browser: long(200) }, "page_fill"], [{ pid: 3, element_token: "t" }, "native_fill"], [{ pid: 3, element_token: "t", window_id: 9 }, "native_fill"],
    [{ pid: 3, element_token: "t", app: "A\nB", window_title: long(300) }, "native_fill"], [{ pid: 0, element_token: "t" }, "native_fill"], [{ pid: 3 }, "native_fill"], [{}, "native_fill"], ["x", "native_fill"], [[], "page_fill"],
  ];
  const targetCases = targets.map(([target, operation]) => ({ target, operation, ...attempt(() => SI.parseTarget(target, operation)) }));
  const submits = [undefined, null, {}, { mode: "enter" }, { mode: "click" }, { mode: "click", selector: "form button[type=submit]" }, { mode: "click", selector: long(300) }, { mode: "click", selector: "a\nb" }, { mode: "other" }, "enter", 5, [], { selector: "x" }, { mode: "enter", selector: "x" }, { mode: "ENTER" }];
  const submitCases = submits.map((submit) => ({ submit, ...attempt(() => SI.cleanSubmit(submit)) }));
  const answerViews = [
    { fields: [{ key: "a" }, { key: "b", optional: true }] },
    { fields: [{ key: "a" }] },
    { fields: [{ key: "a", optional: true }] },
  ];
  const answers = [
    { action: "cancel" }, { action: "accept", content: { a: "x", b: "y" } }, { action: "accept", content: { a: "x" } }, { action: "accept", content: { a: "x", b: "" } },
    { action: "accept", content: { a: "", b: "y" } }, { action: "accept", content: { b: "y" } }, { action: "accept", content: {} }, { action: "accept", content: { a: "x", c: "z" } },
    { action: "accept", content: { a: 5 } }, { action: "accept", content: { a: ["x"] } }, { action: "accept", content: { a: null } }, { action: "accept", content: [] }, { action: "accept", content: "x" },
    { action: "accept" }, { action: "decline" }, null, undefined, { action: "accept", content: { a: long(70_000) } }, { action: "accept", content: { a: "x\u0000y" } }, { action: "accept", content: { a: " padded " } },
  ];
  const answerCases = [];
  for (const view of answerViews) for (const answer of answers) answerCases.push({ view, answer, ...attempt(() => SI.secureAnswer(view, answer)) });
  const execs = [
    { command: "@dir/tool", args: ["a", "b"], envVar: "API_TOKEN" },
    { command: "@dir/tool", envVar: "API_TOKEN" },
    { command: "@dir/tool", args: [], envVar: " API_TOKEN ", cwd: " /work ", timeoutMs: 5000 },
    { command: "@dir/tool", args: [], envVar: "X", timeoutMs: 1 },
    { command: "@dir/tool", args: [], envVar: "X", timeoutMs: 999999 },
    { command: "@dir/tool", args: [], envVar: "X", timeoutMs: "abc" },
    { command: "@dir/tool", args: [], envVar: "X", timeoutMs: null },
    { command: "@dir/tool", args: [], envVar: "X", cwd: "a\nb" },
    { command: "@dir/tool", args: [], envVar: "X", cwd: long(1025) },
    { command: "@dir/tool", args: [], envVar: "X", cwd: "   " },
    { command: "@dir/tool", args: "no", envVar: "X" },
    { command: "@dir/tool", args: Array(65).fill("a"), envVar: "X" },
    { command: "@dir/tool", args: [5], envVar: "X" },
    { command: "@dir/tool", args: ["a\u0000b"], envVar: "X" },
    { command: "@dir/tool", args: [long(4097)], envVar: "X" },
    { command: "@dir/git", args: ["-c", "x=y"], envVar: "X" },
    { command: "@dir/git", args: ["--config-env=a=B"], envVar: "X" },
    { command: "@dir/git", args: ["--upload-pack=x"], envVar: "X" },
    { command: "@dir/git", args: ["--exec-path"], envVar: "X" },
    { command: "@dir/git", args: ["status"], envVar: "X" },
    { command: "@dir/tool", args: [], envVar: "" },
    { command: "@dir/tool", args: [], envVar: "1X" },
    { command: "@dir/tool", args: [], envVar: "A-B" },
    { command: "@dir/tool", args: [], envVar: long(65, "A") },
    { command: "@dir/tool", args: [], envVar: "PATH" },
    { command: "@dir/tool", args: [], envVar: "path" },
    { command: "@dir/tool", args: [], envVar: "LD_PRELOAD" },
    { command: "@dir/tool", args: [], envVar: "DYLD_INSERT_LIBRARIES" },
    { command: "@dir/tool", args: [], envVar: "NODE_OPTIONS" },
    { command: "@dir/tool", args: [], envVar: "HOME" },
    { command: "@dir/tool", args: [], envVar: 5 },
    { command: "", envVar: "X" },
    { command: "@dir/tool x", envVar: "X" },
    { command: "tool", envVar: "X" },
    { command: "./tool", envVar: "X" },
    { command: long(513), envVar: "X" },
    { command: 5, envVar: "X" },
    { command: "@dir/sh", envVar: "X" },
    { command: "@dir/bash", envVar: "X" },
    { command: "@dir/missing", envVar: "X" },
    { command: "@dir/plain", envVar: "X" },
    { command: "@dir/link", envVar: "X" },
    { command: "@dir/tool", envVar: "X", resolvedPath: "@real/tool" },
    { command: "@dir/tool", envVar: "X", resolvedPath: "@real/other" },
    { command: "@dir/tool", envVar: "X", exeSha256: "@sha:tool" },
    { command: "@dir/tool", envVar: "X", exeSha256: "@SHA:tool" },
    { command: "@dir/tool", envVar: "X", exeSha256: "0000" },
    { command: "@elsewhere/tool", envVar: "X" },
  ];
  const makeTree = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bk-secure-exec-")));
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "bk-secure-else-")));
    const script = (name, body, mode = 0o755, at = dir) => {
      writeFileSync(join(at, name), body);
      chmodSync(join(at, name), mode);
    };
    script("tool", "#!/bin/sh\necho tool\n");
    script("git", "#!/bin/sh\necho git\n");
    script("sh", "#!/bin/sh\necho sh\n");
    script("bash", "#!/bin/sh\necho bash\n");
    script("plain", "not executable\n", 0o644);
    script("other", "#!/bin/sh\necho other\n");
    symlinkSync(join(dir, "tool"), join(dir, "link"));
    script("tool", "#!/bin/sh\necho elsewhere\n", 0o755, elsewhere);
    return { dir, elsewhere };
  };
  const tree = makeTree();
  const shaOf = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const fill = (text) =>
    typeof text !== "string" ? text : text.replace("@real", tree.dir).replace("@dir", tree.dir).replace("@elsewhere", tree.elsewhere).replace(/@(SHA|sha):tool/, (_, which) => (which === "SHA" ? shaOf(join(tree.dir, "tool")).toUpperCase() : shaOf(join(tree.dir, "tool"))));
  const unfill = (value) => JSON.parse(JSON.stringify(value ?? null).split(tree.dir).join("@dir").split(tree.elsewhere).join("@elsewhere").replace(new RegExp(shaOf(join(tree.dir, "tool")), "g"), "@sha:tool").replace(new RegExp(shaOf(join(tree.elsewhere, "tool")), "g"), "@sha:elsewhere"));
  const execCases = execs.map((input) => {
    const real = { ...input, command: fill(input.command), resolvedPath: fill(input.resolvedPath), exeSha256: fill(input.exeSha256) };
    const done = attempt(() => SI.validateEnvExec(real, { trustedDirs: [tree.dir] }));
    return { input, trustedDirs: ["@dir"], ...unfill(done) };
  });
  const headers = [
    {}, { header: "X-Api-Key" }, { header: "authorization", prefix: "Bearer " }, { header: "" }, { header: "Bad Header" }, { header: long(65) }, { header: 5 },
    { header: "Host" }, { header: "Content-Length" }, { header: "Cookie" }, { header: "Transfer-Encoding" }, { header: "Connection" },
    { prefix: long(65) }, { prefix: "a\nb" }, { prefix: "a\u0085b" }, { prefix: 5 }, { prefix: long(64) },
    { method: "post" }, { method: " put " }, { method: "TRACE" }, { method: "" }, { method: null }, { method: 5 },
    { body: "x" }, { method: "POST", body: "x" }, { method: "POST", body: { a: [1, 2], b: "é" } }, { method: "POST", body: [1] }, { method: "POST", body: 5 }, { method: "POST", body: null },
    { method: "POST", body: long(65_536) }, { method: "POST", body: long(65_537) }, { method: "POST", body: { a: long(65_536) } },
    { extraHeaders: { "X-A": "1", "X-B": "2" } }, { extraHeaders: { "Bad Name": "1" } }, { extraHeaders: { Host: "x", "X-A": "1" } }, { extraHeaders: { authorization: "x" } },
    { extraHeaders: { "X-A": 5 } }, { extraHeaders: { "X-A": "a\nb" } }, { extraHeaders: { "X-A": long(1025) } }, { extraHeaders: { "X-A": long(1024) } }, { extraHeaders: [1] }, { extraHeaders: "x" },
    { method: "POST", body: { a: 1 }, extraHeaders: { "content-type": "text/plain" } }, { method: "POST", body: { a: 1 }, extraHeaders: { "X-A": "1" } },
    { method: "POST", body: "x", extraHeaders: { "Content-Type": "text/plain" } }, { header: "X-A", extraHeaders: { "x-a": "dup", "X-B": "ok" } },
  ];
  const headerCases = headers.map((input) => ({ input, ...attempt(() => SI.validateHttpsHeader(input)) }));
  save("plan", { describes: describeCases, targets: targetCases, submits: submitCases, answers: answerCases, execs: execCases, headers: headerCases });
  rmSync(tree.dir, { recursive: true, force: true });
  rmSync(tree.elsewhere, { recursive: true, force: true });
}

// ── what comes back from a fill, and the words for each refusal ───────────────────────────────
{
  const outcomes = [
    undefined, null, {}, { filled: ["a", "b"], missing: ["c"] }, { filled: ["a", "x", 5], missing: ["y", "b"] }, { filled: "a" },
    { filled: ["a"], backgroundRequestBlocked: true }, { filled: ["a"], backgroundRequestBlocked: "yes" },
    { filled: ["a"], stepHint: "next" }, { filled: ["a"], stepHint: "otp" }, { filled: ["a"], stepHint: "code" }, { filled: ["a"], stepHint: "password" }, { filled: ["a"], stepHint: "nope" }, { stepHint: 5 },
    { filled: ["a"], submitted: true }, { filled: ["a"], submitted: "true" }, { filled: ["a"], submitRefused: "formless" }, { filled: ["a"], submitRefused: "cross_origin" },
    { filled: ["a"], submitRefused: "nope" }, { filled: ["a"], submitRefused: "constructor" }, { filled: ["a"], submitRefused: "toString" },
  ];
  const reasons = ["formless", "cross_origin", "cross_site_action", "cross_site", "no_form", "ambiguous", "not_found", "disabled", "blocked", "nope", "", "constructor"];
  const extensionCases = [];
  for (const outcome of outcomes) for (const submit of [false, true]) extensionCases.push({ outcome, keys: ["a", "b", "c"], submit, ...attempt(() => SI.extensionOutcome(outcome, ["a", "b", "c"], submit)) });
  for (const reason of reasons) extensionCases.push({ outcome: { filled: ["a"], submitRefused: reason }, keys: ["a"], submit: true, ...attempt(() => SI.extensionOutcome({ filled: ["a"], submitRefused: reason }, ["a"], true)) });
  const codes = ["origin_mismatch", "https_required", "cross_site_action", "cross_site_submit", "password_type_mismatch", "type_mismatch", "native_target_mismatch", "ambiguous_field", "no_matching_field", "disallowed_payment_iframe", "frame_changed", "payment_lock_failed", "other", "", undefined];
  const failures = [];
  for (const code of codes) failures.push({ secureCode: code });
  failures.push({ name: "AbortError" }, { name: "AbortError", secureCode: "frame_changed" }, { name: "Error" }, null, undefined, { message: "leaks 123456" });
  const refusalCases = failures.map((error) => ({ error, refusal: attempt(() => SI.secureRefusal(error)).value, otp: attempt(() => SI.safeOtpFillError(error)).value }));
  const kinds = ["login", "password", "payment-card", "id-card", "note", "other", undefined];
  const sources = ["username", "cardholderName", "holderName", "billingZip", "billingAddress", "brand", "cardType", "idType", "issuer", "state", "country", "address", "last4", "totp", "expiry", "expiryMonth", "expiryYear", "expiryYearShort", "cvv", "pin", "issueDate", "expiryDate", "dateOfBirth", "number", "value", "documentNumber", "password", "other", "", undefined];
  const kindCases = [];
  for (const kind of kinds) for (const source of sources) kindCases.push({ kind, source, fieldKind: SI.extensionFieldKindFor(kind, source), secret: SI.isSecretFieldSource(kind, source) });
  const hits = [
    null, undefined, 5, "x", [], {}, { id: "c1", name: "Mail", kind: "login", source: "vault", website: "https://example.org", username: "ann", aliases: ["a"], hasTotp: true, card: { last4: "4242" }, idCard: null, fields: ["a"], copied: false, linked: true, manager: "1p", vaultId: "v", itemId: "i", fieldId: "f", password: "leak", secret: "leak", value: "leak", extra: 1 },
    { id: "c1", password: "leak" }, { id: undefined, name: null, username: "" }, { fields: [{ id: "f", value: "leak" }] },
  ];
  const hitCases = hits.map((entry) => ({ entry, ...attempt(() => SI.sanitizeCredentialHit(entry)) }));
  const devices = [{}, { name: "Work\nChrome" }, { name: "  " , browser: "Chrome", profile: "Work" }, { browser: "Chrome" }, { profile: "Work" }, { id: "dev-1" }, { id: long(60) }, { name: long(100) }, { browser: long(50), profile: long(70) }, { name: "A\u0007B" }, null, undefined];
  const labelCases = devices.map((device) => ({ device, ...attempt(() => SI.browserLabel(device)) }));
  const list = [
    { id: "native", kind: "native", name: "Built-in" }, { id: "d1", name: "Work Chrome", profile: "Work" }, { id: "d2", name: "Home Chrome", profile: "Home" },
    { id: "d3", name: "Firefox", profile: "work" }, { id: "d4", name: "Edge" },
  ];
  const selectors = ["native", "Built-In", "built-in chromium", "builtin", "d2", "D2", "work chrome", "Work", "work", "home", "chrome", "edge", "EDGE", "e", "zzz", "", "   ", undefined, null, 5, "a\nb", long(130)];
  const pickCases = [];
  for (const browsers of [list, list.slice(1), [], [{ id: "native" }]]) for (const selector of selectors) pickCases.push({ browsers, selector, ...attempt(() => SI.pickBrowser(browsers, selector)) });
  const labels = [["Name", 20], ["  Name  ", 20], ["", 20], ["   ", 20], ["a\nb", 20], ["a\u200bb", 20], [long(21), 20], [long(20), 20], [5, 20], [null, 20], ["é😀", 3], ["é😀x", 3], ["😀😀", 4], ["x", 0]];
  const labelsCases = labels.map(([text, limit]) => ({ text, limit, ...attempt(() => SI.label(text, limit)) }));
  const lines = [["a\nb\tc", 140], ["  x  ", 140], [undefined, 140], [null, 140], [5, 140], [long(200), 140], ["a\u0000b\u200bc", 10], ["😀😀😀", 4], ["😀😀😀", 6]];
  const lineCases = lines.map(([text, limit]) => ({ text, limit, ...attempt(() => SI.cleanLine(text, limit)) }));
  save("outcome", { extensions: extensionCases, refusals: refusalCases, kinds: kindCases, hits: hitCases, labels: labelCases, picks: pickCases, texts: labelsCases, lines: lineCases });
}

// ── trusted programs and person homes ────────────────────────────────────────────────────────────
{
  const tree = realpathSync(mkdtempSync(join(tmpdir(), "bk-secure-trust-")));
  const dir = join(tree, "bin");
  mkdirSync(dir);
  const script = (name, body, mode = 0o755) => {
    writeFileSync(join(dir, name), body);
    chmodSync(join(dir, name), mode);
  };
  script("tool", "#!/bin/sh\necho tool\n");
  script("tool2", "#!/bin/sh\necho tool2\n");
  script("zsh", "#!/bin/sh\n");
  script("python3", "#!/bin/sh\n");
  script("node", "#!/bin/sh\n");
  script("env", "#!/bin/sh\n");
  script("Tool.sh", "#!/bin/sh\n");
  script("plain", "x\n", 0o644);
  script("writable", "#!/bin/sh\n", 0o777);
  script("empty", "", 0o755);
  mkdirSync(join(dir, "folder"));
  symlinkSync(join(dir, "tool"), join(dir, "toollink"));
  symlinkSync(join(dir, "zsh"), join(dir, "shlink"));
  symlinkSync(join(dir, "missing"), join(dir, "dangling"));
  const sha = (name) => createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
  const unfill = (value) => JSON.parse(JSON.stringify(value ?? null).split(dir).join("@dir").split(tree).join("@tree"));
  const commands = [
    "@dir/tool", "@dir/tool2", "@dir/toollink", "@dir/shlink", "@dir/zsh", "@dir/python3", "@dir/node", "@dir/env", "@dir/Tool.sh", "@dir/plain", "@dir/writable", "@dir/empty", "@dir/folder", "@dir/dangling", "@dir/missing",
    "@dir/../bin/tool", "@dir//tool", "tool", "./tool", "", "  ", "/", "/bin/sh", "/bin/bash", "/usr/bin/env", "@dir/tool\u0000x", long(600), "@dir/TOOL", "~/tool",
  ];
  const trustedCases = [];
  for (const command of commands)
    for (const dirs of [["@dir"], ["@dir/other"], [], null]) {
      const real = command.replace("@dir", dir);
      const options = dirs === null ? undefined : { trustedDirs: dirs.map((d) => d.replace("@dir", dir)) };
      trustedCases.push({ command, trustedDirs: dirs, ...unfill(attempt(() => trusted.resolveTrustedExecutable(real, options))) });
    }
  const shas = Object.fromEntries(["tool", "tool2", "zsh", "empty"].map((name) => [name, sha(name)]));
  const homeCases = [];
  const data = join(tree, "data");
  mkdirSync(data);
  for (const person of ["owner", "", undefined, null, "ann", "member-2", "Ann", "é", "a/b", "../x", 5]) {
    const done = attempt(() => trusted && home.personHome(data, person));
    homeCases.push({ person, ...unfill(done) });
  }
  const chats = [{ createdBy: "ann" }, { createdBy: "" }, {}, null, undefined, { createdBy: 5 }, { createdBy: "owner" }];
  const chatCases = chats.map((chat) => ({ chat, person: home.personOfChat(chat) }));
  const commandHomes = ["owner", "ann"].map((person) => ({ person, ...unfill(attempt(() => home.commandHome(data, person))) }));
  save("trusted", { resolves: trustedCases, shas, homes: homeCases, chats: chatCases, commandHomes });
  rmSync(tree, { recursive: true, force: true });
}

// ── Himalaya Mail ───────────────────────────────────────────────────────────────────────────────
{
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "bk-secure-mail-")));
  // A Windows path is written with each backslash doubled inside the JSON text.
  const unfill = (value) => JSON.parse(JSON.stringify(value ?? null).split(JSON.stringify(dataDir).slice(1, -1)).join("@data"));
  const inputs = [
    { provider: "gmail", email: "ann@gmail.com" }, { provider: "gmail", email: " ann@gmail.com ", username: " ann " }, { provider: "icloud", email: "ann@icloud.com" },
    { provider: "fastmail", email: "ann@fastmail.com" }, { provider: "yahoo", email: "ann@yahoo.com" }, { provider: "posteo", email: "ann@posteo.de" }, { provider: "proton", email: "ann@proton.me" },
    { provider: "other", email: "ann@corp.example", imap: "mail.corp.example:993", smtp: "smtp.corp.example:465" },
    { provider: "other", email: "ann@corp.example", imap: "mail.corp.example", smtp: "smtp.corp.example" },
    { provider: "other", email: "ann@corp.example", imap: "mail.corp.example", smtp: "smtp.corp.example:587" },
    { provider: "other", email: "ann@corp.example", imap: "mail.corp.example", smtp: "smtp.corp.example:2525", starttls: true },
    { provider: "other", email: "ann@corp.example", imap: "mail.corp.example", smtp: "smtp.corp.example:2525", starttls: "yes" },
    { provider: "other", email: "ann@corp.example", imap: "mail.corp.example:0", smtp: "x.example" }, { provider: "other", email: "ann@corp.example", imap: "mail.corp.example:65536", smtp: "x.example" },
    { provider: "other", email: "ann@corp.example", imap: "mail.corp.example:65535", smtp: "x.example:1" }, { provider: "other", email: "ann@corp.example", imap: "mail corp:1", smtp: "x.example" },
    { provider: "other", email: "ann@corp.example", imap: "a:1:2", smtp: "x.example" }, { provider: "other", email: "ann@corp.example", imap: "a:", smtp: "x.example" }, { provider: "other", email: "ann@corp.example", imap: ":5", smtp: "x.example" },
    { provider: "other", email: "ann@corp.example", imap: "", smtp: "x.example" }, { provider: "other", email: "ann@corp.example", smtp: "x.example" }, { provider: "other", email: "ann@corp.example", imap: 5, smtp: "x.example" },
    { provider: "other", email: "ann@corp.example", imap: " a.example : 9 ", smtp: "x.example" }, { provider: "other", email: "ann@corp.example", imap: "a.example:09", smtp: "x.example:00465" },
    { provider: "gmail", email: "ann@gmail.com", imap: "evil.example:1", smtp: "evil.example:2" }, { provider: "gmail", email: "ann@gmail.com", username: "a\nb" }, { provider: "gmail", email: "ann@gmail.com", username: 'a"b' },
    { provider: "gmail", email: "ann@gmail.com", username: long(255) }, { provider: "gmail", email: "ann@gmail.com", username: long(254) }, { provider: "gmail", email: "ann@gmail.com", username: "a\u0000b" },
    { provider: "gmail", email: "ann" }, { provider: "gmail", email: "" }, { provider: "gmail", email: "a b@gmail.com" }, { provider: "gmail", email: 'a"b@gmail.com' }, { provider: "gmail", email: "a\\b@gmail.com" },
    { provider: "gmail", email: long(65) + "@gmail.com" }, { provider: "gmail", email: long(64) + "@gmail.com" }, { provider: "gmail", email: "a@" + long(254, "b") }, { provider: "gmail", email: "a@b@c.example" },
    { provider: "gmail", email: 5 }, { provider: "gmail" }, { provider: "gmail", email: null }, { provider: "nope", email: "ann@gmail.com" }, { provider: "", email: "ann@gmail.com" }, { provider: undefined, email: "ann@gmail.com" },
    { provider: 5, email: "ann@gmail.com" }, null, undefined, {},
  ];
  const settingsCases = inputs.map((input) => ({ input, ...attempt(() => himalaya.mailSettings(input)) }));
  const tomls = [];
  for (const [index, c] of settingsCases.entries()) {
    if (!c.value) continue;
    for (const platform of index < 8 ? ["darwin", "win32"] : ["darwin"]) tomls.push({ settings: c.value, platform, toml: himalaya.accountToml(c.value, himalaya.passwordCommand(platform)) });
  }
  const path = join(dataDir, "account.toml");
  const readCases = [];
  const texts = [
    ...tomls.filter((t) => t.platform === "darwin").map((t) => t.toml),
    "", "email = \"x@y.example\"\n", "imap.server = \"imaps://imap.gmail.com:993\"\nsmtp.server = \"smtps://smtp.gmail.com:465\"\n",
    "imap.server = \"imaps://imap.gmail.com:993\"\nsmtp.server = \"smtps://smtp.gmail.com:587\"\n", "imap.server = \"imap.gmail.com:993\"\r\nsmtp.server = \"smtp.gmail.com:465\"\r\nsmtp.starttls = true\r\n",
    "  email = \"x@y\"\nemail = \"a@b\"\nxemail = \"c@d\"\n", "email = \"unterminated\n", "email = \"a\nb\"\n", "smtp.starttls = true", "smtp.starttls = true \n", "smtp.starttls = false\nsmtp.starttls = true\n",
    "a\u2028email = \"x@y.example\"", "imap.server = \"IMAPS://x\"\n", "imap.server = \"s3://bucket:9\"\n", "imap.server = \"://x\"\n",
  ];
  for (const text of texts) {
    writeFileSync(path, text);
    readCases.push({ text, ...unfill(attempt(() => himalaya.readAccount(path))) });
  }
  const missing = { text: null, ...attempt(() => himalaya.readAccount(join(dataDir, "none.toml"))) };
  readCases.push(missing);
  const argCases = [];
  for (const allows of [{}, { organize: true }, { send: true }, { organize: true, send: true }, undefined]) argCases.push({ allows, args: himalaya.serverArgs("/c.toml", allows), back: himalaya.allowsOf(himalaya.serverArgs("/c.toml", allows)) });
  const paths = [];
  for (const person of ["owner", "", undefined, null, "ann", "é"]) for (const id of ["id1", "00000000-0000-4000-8000-000000000001"]) paths.push({ person, id, path: himalaya.configPath(dataDir, person, id).replace(dataDir, "@data") });
  const keys = [];
  for (const platform of ["darwin", "linux", "win32", "freebsd"]) for (const arch of ["arm64", "x64", "ia32", "arm"]) keys.push({ platform, arch, key: himalaya.platformKey(platform, arch), path: himalaya.himalayaPath("/data", platform) });
  const kinds = [];
  const toolsList = [{ name: "message_send" }, { name: "vacation_set" }, { name: "message_compose" }, { name: "message_reply" }, { name: "message_forward" }, { name: "message_add" }, { name: "envelope_list", annotations: { openWorldHint: true } }, { name: "envelope_list", annotations: { openWorldHint: false } }, { name: "envelope_list" }, { name: "message_compose", annotations: { openWorldHint: true } }, { name: "other", annotations: { openWorldHint: "true" } }];
  const argsList = [undefined, null, {}, { send: true }, { send: false }, { send: null }, { send: 0 }, { "no-save": true }, { "no-save": false }, { "no-save": "x" }, { other: 1 }, [], "send"];
  for (const tool of toolsList) for (const args of argsList) kinds.push({ tool, args, kind: himalaya.himalayaSendKind(tool, args) });
  const rawFrom = "From: Ann <ann@example.com>";
  const mk = (head, body = "Hi") => head.join("\\n") + "\\n\\n" + body;
  const reviews = [
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com", "Subject: Hi"]) } },
    { args: { "message-raw": [mk([rawFrom, "To: bob@example.com"])] } },
    { args: { "message-raw": [mk([rawFrom, "To: bob@example.com"].slice(0, 1) ), "To: bob@example.com\\n\\nx"] } },
    { args: { "message-raw": mk([rawFrom, "To: Bob <bob@example.com>, carol@example.com", "Cc: dave@example.com", "Bcc: erin@example.com"]) } },
    { args: { "message-raw": mk(["From: ann@example.com", "To: bob@example.com"]) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"]), save: "Sent" }, organize: true },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"]), save: "Sent" }, organize: false },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"]), save: "" }, organize: true },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"]), save: "a\tb" }, organize: true },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"]), save: long(255) }, organize: true },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"]), save: 5 }, organize: true },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"]), save: null }, organize: true },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"]), "no-save": true } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"]), "no-save": false } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"]), "no-save": "yes" } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"]), "no-save": null } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"]), extra: 1 } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"]), save: "Sent", "no-save": true }, organize: true },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com", "Subject: folded", " line two"]) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com", "Subject: folded", "  "]) } },
    { args: { "message-raw": mk([" To: bob@example.com", rawFrom]) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com", "Resent-To: eve@example.com"]) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com", "To: eve@example.com"]) } },
    { args: { "message-raw": mk([rawFrom, "From: eve@example.com", "To: bob@example.com"]) } },
    { args: { "message-raw": mk([rawFrom, "Subject: a", "Subject: b", "To: bob@example.com"]) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com, "]) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com,carol@example.com"]) } },
    { args: { "message-raw": mk(["From: ann@example.com, zed@example.com", "To: bob@example.com"]) } },
    { args: { "message-raw": mk([rawFrom]) } },
    { args: { "message-raw": mk([rawFrom, "To: "]) } },
    { args: { "message-raw": mk(["To: bob@example.com"]) } },
    { args: { "message-raw": mk([rawFrom, "To: undisclosed:;"]) } },
    { args: { "message-raw": mk([rawFrom, 'To: "Bob, B" <bob@example.com>']) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com (Bob)"]) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@@example.com"]) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example"]) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@-example.com"]) } },
    { args: { "message-raw": mk([rawFrom, "To: " + long(65) + "@example.com"]) } },
    { args: { "message-raw": mk([rawFrom, "To: a.b+c@example.com"]) } },
    { args: { "message-raw": mk([rawFrom, "To: .a@example.com"]) } },
    { args: { "message-raw": mk([rawFrom, "To: a..b@example.com"]) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com", "Bad Name: x"]) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com", "X-Thing: a\\rb"]) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com", "No colon here"]) } },
    { args: { "message-raw": rawFrom + "\\nTo: bob@example.com" } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"], "line1\\nline2\\r\\nline3") } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"], "bell\u0007") } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"], "rtl\u202eoverride") } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"], "tab\there") } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"], long(32_000)) } },
    { args: { "message-raw": mk([rawFrom, "To: bob@example.com"], long(40_000)) } },
    { args: { "message-raw": "From: a@example.com\nTo: b@example.com\n\nreal newline" } },
    { args: { "message-raw": "From: a@example.com\r\nTo: b@example.com\r\n\r\nreal crlf" } },
    { args: { "message-raw": [] } }, { args: { "message-raw": [5] } }, { args: { "message-raw": 5 } }, { args: { "message-raw": "" } }, { args: {} }, { args: null }, { args: undefined }, { args: [] },
    { args: { "message-raw": ["From: a@example.com", "To: b@example.com\\n\\nx"] } },
  ];
  const reviewCases = reviews.map(({ args, organize }) => ({ args, organize: organize === true, ...attempt(() => himalaya.himalayaMessageReview(args, organize === true)) }));
  // An account as the host would have written it, and every way of making it differ.
  const accountCases = [];
  const programPath = himalaya.himalayaPath(dataDir);
  const id = "00000000-0000-4000-8000-0000000000aa";
  const settings = himalaya.mailSettings({ provider: "gmail", email: "ann@gmail.com" });
  const files = new Map();
  const writeConfig = (person, serverId, text) => {
    files.set(`${person}|${serverId}`, { person, id: serverId, text });
    const file = himalaya.configPath(dataDir, person, serverId);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const goodToml = himalaya.accountToml(settings, himalaya.passwordCommand());
  const serverFor = (person, over = {}) => {
    const file = himalaya.configPath(dataDir, person, id);
    return { id, app: "himalaya", type: "stdio", command: programPath, person, args: himalaya.serverArgs(file, {}), ...over };
  };
  const send = (server) => ({ server: unfill(server), files: [...files.values()], ...unfill(attempt(() => himalaya.himalayaSendAccount(dataDir, server))) });
  writeConfig("ann", id, goodToml);
  accountCases.push(send(serverFor("ann")), send(serverFor("ann", { args: himalaya.serverArgs(himalaya.configPath(dataDir, "ann", id), { organize: true, send: true }) })));
  accountCases.push(send(serverFor("bob")), send(serverFor("ann", { app: "other" })), send(serverFor("ann", { type: "http" })), send(serverFor("ann", { command: "/usr/bin/himalaya" })), send(serverFor("ann", { id: "short" })));
  accountCases.push(send(serverFor("ann", { args: ["-c", "/x.toml", "mcp"] })), send(serverFor("ann", { args: [...himalaya.serverArgs(himalaya.configPath(dataDir, "ann", id), {}), "--extra"] })), send(serverFor("ann", { args: undefined })));
  writeConfig("ann", id, goodToml.replace("default = true\n", "default = false\n"));
  accountCases.push(send(serverFor("ann")));
  writeConfig("ann", id, goodToml.replace("ann@gmail.com", "a b@gmail.com"));
  accountCases.push(send(serverFor("ann")));
  writeConfig("ann", id, goodToml.replace("smtp.gmail.com:465", "smtp.gmail.com"));
  accountCases.push(send(serverFor("ann")));
  writeConfig("shared", id, goodToml);
  accountCases.push(send(serverFor(undefined)), send(serverFor(null)), send(serverFor("shared")));
  writeConfig("owner", id, goodToml);
  accountCases.push(send(serverFor("")));
  const builds = Object.entries(himalaya.HIMALAYA_BUILDS).map(([key, build]) => ({ key, ...build }));
  const providers = Object.entries(himalaya.MAIL_PROVIDERS).map(([key, provider]) => ({ key, ...provider }));
  save("himalaya", {
    settings: settingsCases, tomls, reads: readCases, args: argCases, paths, keys, kinds, reviews: reviewCases, accounts: accountCases, builds: [{ version: himalaya.HIMALAYA_VERSION, app: himalaya.HIMALAYA_APP, env: himalaya.PASSWORD_ENV, builds, providers, passwordCommands: { darwin: himalaya.passwordCommand("darwin"), win32: himalaya.passwordCommand("win32") } }],
  });
  rmSync(dataDir, { recursive: true, force: true });
}

// ── the tools bots are given ─────────────────────────────────────────────────────────────────────
{
  const ws = { active: new Map(), notify() {}, save() {}, closing: false };
  ws.interactions = new Interactions(ws);
  const manager = new SI.SecureInputs(ws, async () => {});
  const tools = manager.tools({ id: "pip" }, { id: "chat", botId: "pip", messages: [] }, { id: "r" }, {}, { catalog: true });
  const list = tools.map((tool) => ({ name: tool.name, family: tool.family ?? null, description: tool.description, parameters: tool.parameters, readOnly: tool.readOnly ?? tool.isReadOnly ?? null }));
  save("tools", { tools: list, constants: [{ otpTtlMs: SI.OTP_TTL_MS, otpDefaultWindowMs: SI.OTP_DEFAULT_WINDOW_MS, blockedShells: [...SI.BLOCKED_SHELLS].sort(), blockedEnvVars: [...SI.BLOCKED_ENV_VARS].sort(), fieldKinds: SI.SECURE_FIELD_KINDS, presets: SI.SECURE_PRESETS, fieldSources: SI.CREDENTIAL_FIELD_SOURCES }] });
  manager.cancel?.();
}
