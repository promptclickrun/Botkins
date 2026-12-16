import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  originMatches,
  pinOrigin,
  registrableDomain,
  siteMatches,
} from "../desktop/link/domain-match.mjs";
import { generateTotp, parseTotpSpec } from "../desktop/link/totp.mjs";
import { CredentialGrants, normalizeDestination } from "../desktop/credential-grants.mjs";
import { Credentials, scrub } from "../desktop/link/credentials.mjs";
import { drivers } from "../desktop/link/managers.mjs";
import {
  SecureInputs,
  envExec,
  performSecureUse,
  resolveTrustedExecutable,
  validateEnvExec,
  validateHttpsHeader,
} from "../desktop/secure-input.mjs";
import { attachOriginBoundaryGuard, fillPageFields, isWwwSiblingHttpsUrl } from "../desktop/webviewer.mjs";
import { runAppFill } from "../desktop/secure-app-fill.mjs";

const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-vault-autofill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const plainVault = () => ({
  protect: (buf) => buf,
  reveal: (buf) => buf,
});

function writeShim(dir, name, script) {
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\n" + script + "\n");
  chmodSync(file, 0o755);
  return file;
}

// ---------------------------------------------------------------------------
// 1. Domain matching & origin pinning helpers
// ---------------------------------------------------------------------------

test("domain matching: registrable domain / eTLD+1, subdomains, aliases, and look-alikes", () => {
  assert.equal(registrableDomain("www.scissorsscotch.com"), "scissorsscotch.com");
  assert.equal(registrableDomain("app.booking.scissorsscotch.com"), "scissorsscotch.com");
  assert.equal(registrableDomain("login.example.co.uk"), "example.co.uk");
  assert.equal(registrableDomain("127.0.0.1"), "127.0.0.1");

  // Matches across apex / www / subdomain and saved aliases
  const sites = [
    "https://app.scissorsscotch.com/account/login",
    "booking.scissorsandscotch.example",
    "https://auth.ss-portal.example/sign-in",
  ];
  assert.equal(siteMatches("https://scissorsscotch.com", sites), true);
  assert.equal(siteMatches("https://www.scissorsscotch.com/login", sites), true);
  assert.equal(siteMatches("https://booking.scissorsandscotch.example/step1", sites), true);
  assert.equal(siteMatches("https://auth.ss-portal.example", sites), true);

  // Look-alike domains NEVER match
  assert.equal(siteMatches("https://evil-scissorsscotch.com", sites), false);
  assert.equal(siteMatches("https://scissorsscotch.com.evil.com", sites), false);
  assert.equal(siteMatches("https://scissorsscotch.net", sites), false);

  // Origin pinning is strictly exact origin (scheme + host + port)
  assert.equal(pinOrigin("https://ScissorsScotch.com:443/login?x=1"), "https://scissorsscotch.com");
  assert.equal(originMatches("https://scissorsscotch.com/a", "https://scissorsscotch.com"), true);
  assert.equal(originMatches("https://www.scissorsscotch.com/a", "https://scissorsscotch.com"), false);
  assert.equal(originMatches("http://scissorsscotch.com/a", "https://scissorsscotch.com"), false);
  assert.equal(originMatches("https://127.0.0.1:9443", "https://127.0.0.1:8443"), false);
});

// ---------------------------------------------------------------------------
// 2. TOTP generation (RFC 6238 test vectors + otpauth://)
// ---------------------------------------------------------------------------

test("TOTP: RFC 6238 SHA-1 vectors and otpauth URI parsing", () => {
  // RFC 6238 ASCII secret "12345678901234567890" -> Base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
  const base32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  // At t=59s (counter=1), 8-digit SHA-1 RFC 6238 test vector is 94287082 -> 6-digit is 287082
  const r1 = generateTotp(`otpauth://totp/Test?secret=${base32}&digits=8&period=30`, { now: 59_000 });
  assert.equal(r1.code, "94287082");
  const r2 = generateTotp(base32, { now: 59_000 });
  assert.equal(r2.code, "287082");

  const parsed = parseTotpSpec(`otpauth://totp/Scissors%20%26%20Scotch:user@example.com?secret=${base32}&digits=6&period=30&algorithm=SHA1`);
  assert.equal(parsed.digits, 6);
  assert.equal(parsed.period, 30);
  assert.equal(generateTotp(`otpauth://totp/Test?secret=${base32}`, { now: 59_000 }).code, "287082");
});

// ---------------------------------------------------------------------------
// 3. Standing grants: lookup, expiry, deny, revoke, non-owner refusal, audit, rate limit
// ---------------------------------------------------------------------------

test("CredentialGrants: Ask default, Today midnight expiry, Always, Deny, Revoke, and group refusal", (t) => {
  const dir = tmp(t);
  let now = new Date(2026, 3, 18, 10, 0, 0).getTime();
  const grants = new CredentialGrants({ dir, now: () => now, maxUsesPerWindow: 3 });

  const key = {
    botId: "bot-alfie",
    botName: "Alfie",
    credentialId: "cred-1",
    credentialName: "Scissors & Scotch",
    destination: "https://scissorsscotch.com",
    operation: "extension_fill",
  };

  // Default is ask (no standing grant stored)
  assert.equal(grants.lookup(key), null);

  // Group chat / non-owner standing grants are strictly rejected
  assert.throws(() => grants.set({ ...key, level: "always", isOwnerPrivateChat: false }), /private owner chat/i);

  // Set "today" -> valid now, expires after local midnight
  const todayGrant = grants.set({ ...key, level: "today", isOwnerPrivateChat: true });
  assert.equal(todayGrant.level, "today");
  assert.ok(todayGrant.expiresAt > now);
  assert.equal(grants.lookup(key)?.level, "today");

  // Advance past midnight -> expires back to ask (null)
  now = todayGrant.expiresAt + 1000;
  assert.equal(grants.lookup(key), null);

  // Set "always" -> persists across reloads and tracks lastUsedAt
  const alwaysGrant = grants.set({ ...key, level: "always", isOwnerPrivateChat: true });
  assert.equal(alwaysGrant.level, "always");
  grants.markUsed(alwaysGrant.id);
  const reloaded = new CredentialGrants({ dir, now: () => now });
  const check = reloaded.lookup(key);
  assert.equal(check?.level, "always");
  assert.equal(check?.lastUsedAt, now);

  // Different origin NEVER matches the pinned grant
  assert.equal(reloaded.lookup({ ...key, destination: "https://evil-scissorsscotch.com" }), null);
  assert.equal(reloaded.lookup({ ...key, destination: "https://www.scissorsscotch.com" }), null);
  // Different operation NEVER matches
  assert.equal(reloaded.lookup({ ...key, operation: "https_header" }), null);

  // Deny overrides and blocks
  reloaded.set({ ...key, level: "deny", isOwnerPrivateChat: true });
  assert.equal(reloaded.lookup(key)?.level, "deny");

  // Revoke removes it back to ask (null)
  const listBefore = reloaded.list();
  assert.equal(listBefore.length, 1);
  assert.equal(reloaded.revoke(listBefore[0].id), true);
  assert.equal(reloaded.lookup(key), null);

  // Rate limit per bot
  assert.equal(grants.checkRateLimit("bot-alfie").allowed, true);
  assert.equal(grants.checkRateLimit("bot-alfie").allowed, true);
  assert.equal(grants.checkRateLimit("bot-alfie").allowed, true);
  assert.equal(grants.checkRateLimit("bot-alfie").allowed, false);
  // Another bot has its own bucket
  assert.equal(grants.checkRateLimit("bot-other").allowed, true);

  // Audit log records metadata only
  grants.recordAudit({
    botId: "bot-alfie",
    botName: "Alfie",
    credentialId: "cred-1",
    credentialName: "Scissors & Scotch",
    source: "vault",
    destination: "https://scissorsscotch.com",
    operation: "extension_fill",
    outcome: "used",
    grantLevel: "always",
  });
  const records = grants.audit({ limit: 10 });
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome, "used");
  assert.equal(records[0].destination, "https://scissorsscotch.com");
});

// ---------------------------------------------------------------------------
// 4. Redaction / scrubbing (raw, URL-encoded, base64, base64url)
// ---------------------------------------------------------------------------

test("scrub redacts raw, URL-encoded, base64, and base64url variants of secrets", () => {
  const secret = "s3cr3t/p@ss+word=99!";
  const encoded = encodeURIComponent(secret);
  const b64 = Buffer.from(secret, "utf8").toString("base64");
  const b64url = Buffer.from(secret, "utf8").toString("base64url");
  const payload = `raw=${secret} url=${encoded} b64=${b64} b64url=${b64url} safe=ok`;
  const scrubbed = scrub(payload, [secret]);
  assert.ok(!scrubbed.includes(secret));
  assert.ok(!scrubbed.includes(encoded));
  assert.ok(!scrubbed.includes(b64));
  assert.ok(!scrubbed.includes(b64url));
  assert.ok(scrubbed.includes("safe=ok"));
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 5. env_exec: verified trusted executable identity, replacement reapproval, zero output leakage
// ---------------------------------------------------------------------------

test("env_exec: binds to verified trusted executable identity, blocks PATH/untrusted/symlinks/replacement, and suppresses all child output", async (t) => {
  const dir = tmp(t);
  const trustedBin = join(dir, "trusted-bin");
  const untrustedBin = join(dir, "untrusted-bin");
  mkdirSync(trustedBin, { mode: 0o755 });
  mkdirSync(untrustedBin, { mode: 0o755 });
  chmodSync(trustedBin, 0o755);
  chmodSync(untrustedBin, 0o755);

  const receiptPath = join(dir, "receipt.json");
  const cliPath = join(trustedBin, "fake-deploy-cli");
  const cliScriptV1 = `#!${process.execPath}
const fs = require("fs");
const c = require("crypto");
const v = process.env.API_TOKEN || "";
const reversed = v.split("").reverse().join("");
const hex = Buffer.from(v, "utf8").toString("hex");
const outPath = process.argv[2];
if (outPath) {
  fs.writeFileSync(outPath, JSON.stringify({
    version: 1,
    sha: c.createHash("sha256").update(v).digest("hex"),
    argvHasSecret: process.argv.some((a) => a.includes(v)),
    leakedParentSecret: Boolean(process.env.BOTKINS_HOST_PRIVATE_CANARY),
  }));
}
// Intentionally emit raw and transformed dummy values on stdout & stderr to verify output suppression.
process.stdout.write("RAW=" + v + " REV=" + reversed + " HEX=" + hex + "\\n");
process.stderr.write("ERR_REV=" + reversed + " ERR_HEX=" + hex + "\\n");
if (process.argv.includes("--fail")) process.exit(7);
`;
  writeFileSync(cliPath, cliScriptV1, { mode: 0o755 });
  chmodSync(cliPath, 0o755);

  // Reject bare names (PATH lookup), relative paths, shells, interpreters, untrusted dirs, symlinks escaping trusted roots
  assert.throws(() => validateEnvExec({ command: "bash", args: [], envVar: "MY_SECRET" }), /absolute path|shell|interpreter/i);
  assert.throws(() => validateEnvExec({ command: "gh", args: [], envVar: "MY_SECRET" }), /absolute path/i);
  assert.throws(() => validateEnvExec({ command: "./fake-deploy-cli", args: [], envVar: "MY_SECRET" }), /absolute path/i);
  assert.throws(() => validateEnvExec({ command: "/bin/sh", args: ["-c", "env"], envVar: "MY_SECRET" }), /shell|interpreter/i);
  assert.throws(() => validateEnvExec({ command: cliPath, args: [], envVar: "MY_SECRET" }), /outside trusted executable directories/i);

  // Reject untrusted sibling dir even when trustedBin is allowed
  const untrustedCli = join(untrustedBin, "other-cli");
  writeFileSync(untrustedCli, cliScriptV1, { mode: 0o755 });
  chmodSync(untrustedCli, 0o755);
  assert.throws(
    () => validateEnvExec({ command: untrustedCli, args: [], envVar: "API_TOKEN" }, { trustedDirs: [trustedBin] }),
    /outside trusted executable directories/i,
  );

  // Reject symlink inside trustedBin that points outside trustedBin
  const escapeLink = join(trustedBin, "escape-link");
  symlinkSync(untrustedCli, escapeLink);
  assert.throws(
    () => validateEnvExec({ command: escapeLink, args: [], envVar: "API_TOKEN" }, { trustedDirs: [trustedBin] }),
    /outside trusted executable directories/i,
  );

  // Reject symlink inside trustedBin pointing to a blocked shell
  const shellLink = join(trustedBin, "innocent-name");
  symlinkSync("/bin/sh", shellLink);
  assert.throws(
    () => validateEnvExec({ command: shellLink, args: [], envVar: "API_TOKEN" }, { trustedDirs: [trustedBin] }),
    /shell|interpreter/i,
  );

  // Reject group/world-writable executable inside trustedBin
  const writableCli = join(trustedBin, "writable-cli");
  writeFileSync(writableCli, cliScriptV1, { mode: 0o777 });
  chmodSync(writableCli, 0o777);
  assert.throws(
    () => validateEnvExec({ command: writableCli, args: [], envVar: "API_TOKEN" }, { trustedDirs: [trustedBin] }),
    /writable/i,
  );

  // Reject git arbitrary-execution flags & dangerous env vars against trusted executable
  const fakeGit = join(trustedBin, "git");
  writeFileSync(fakeGit, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  chmodSync(fakeGit, 0o755);
  assert.throws(
    () => validateEnvExec({ command: fakeGit, args: ["-c", "core.sshCommand=id", "status"], envVar: "API_TOKEN" }, { trustedDirs: [trustedBin] }),
    /arbitrary-execution git flag/i,
  );
  assert.throws(
    () => validateEnvExec({ command: cliPath, args: [], envVar: "LD_PRELOAD" }, { trustedDirs: [trustedBin] }),
    /cannot be used/i,
  );
  assert.throws(
    () => validateEnvExec({ command: cliPath, args: [], envVar: "NODE_OPTIONS" }, { trustedDirs: [trustedBin] }),
    /cannot be used/i,
  );
  assert.throws(
    () => validateEnvExec({ command: cliPath, args: [], envVar: "PATH" }, { trustedDirs: [trustedBin] }),
    /cannot be used/i,
  );
  assert.throws(
    () => validateEnvExec({ command: cliPath, args: [], envVar: "1BAD" }, { trustedDirs: [trustedBin] }),
    /environment variable/i,
  );

  // Valid trusted executable resolves canonical path and SHA-256 digest
  const verifiedV1 = resolveTrustedExecutable(cliPath, { trustedDirs: [trustedBin] });
  const expectedFileSha = createHash("sha256").update(cliScriptV1).digest("hex");
  assert.equal(verifiedV1.exeSha256, expectedFileSha);

  // normalizeDestination requires verified executable identity (rejects bare lookup text)
  assert.throws(() => normalizeDestination("env_exec", "gh"), /verified executable identity/i);
  assert.throws(() => normalizeDestination("env_exec", { command: "gh", args: ["status"] }), /canonical absolute executable path/i);
  const d1 = normalizeDestination("env_exec", { resolvedPath: verifiedV1.resolvedPath, exeSha256: verifiedV1.exeSha256, args: ["deploy", "--env=staging"], envVar: "API_TOKEN", cwd: "/srv/a" });
  const d2 = normalizeDestination("env_exec", { resolvedPath: verifiedV1.resolvedPath, exeSha256: verifiedV1.exeSha256, args: ["deploy", "--env=prod"], envVar: "API_TOKEN", cwd: "/srv/a" });
  const d3 = normalizeDestination("env_exec", { resolvedPath: verifiedV1.resolvedPath, exeSha256: "b".repeat(64), args: ["deploy", "--env=staging"], envVar: "API_TOKEN", cwd: "/srv/a" });
  assert.notEqual(d1.key, d2.key);
  assert.notEqual(d1.key, d3.key);
  assert.match(d1.key, /@sha256:[a-f0-9]{16}:[a-f0-9]{16}$/);

  // CredentialGrants refuses unverified env_exec grants
  const grantsCheck = new CredentialGrants({ file: join(dir, "grants-check.json") });
  assert.throws(
    () => grantsCheck.set({ botId: "alfie", credentialId: "c1", destination: "exec:gh:0123456789abcdef", operation: "env_exec", level: "always" }),
    /verified executable path and SHA-256/i,
  );

  // Defense-in-depth: refuse if the dummy secret value itself appears in argv
  const dummySecret = "DUMMY_ENV_SECRET_42_XYZ";
  const dummyReversed = dummySecret.split("").reverse().join("");
  const dummyHex = Buffer.from(dummySecret, "utf8").toString("hex");
  await assert.rejects(
    () => envExec({ command: cliPath, args: ["--token", dummySecret], envVar: "API_TOKEN" }, { secret: dummySecret }, undefined, { trustedDirs: [trustedBin] }),
    /cannot be passed in command arguments/i,
  );

  // Run the CLI cleanly: secret is ONLY in child env, parent env is NOT inherited, and ALL stdout/stderr are suppressed
  const prevCanary = process.env.BOTKINS_HOST_PRIVATE_CANARY;
  process.env.BOTKINS_HOST_PRIVATE_CANARY = "DUMMY_PARENT_ENV_VALUE";
  try {
    const result = await envExec(
      { command: cliPath, args: [receiptPath], envVar: "API_TOKEN" },
      { secret: dummySecret },
      undefined,
      { trustedDirs: [trustedBin] },
    );
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.outputSuppressed, true);
    assert.equal(result.exeSha256, expectedFileSha);
    assert.equal("stdout" in result, false, "env_exec must never return child stdout to model context");
    assert.equal("stderr" in result, false, "env_exec must never return child stderr to model context");
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(dummySecret));
    assert.ok(!serialized.includes(dummyReversed));
    assert.ok(!serialized.includes(dummyHex));

    // Side-effect receipt confirms child received dummy secret in env only and did not inherit parent env
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    assert.equal(receipt.sha, createHash("sha256").update(dummySecret).digest("hex"));
    assert.equal(receipt.argvHasSecret, false);
    assert.equal(receipt.leakedParentSecret, false);

    // Non-zero exit also leaks zero stdout/stderr into thrown error
    await assert.rejects(
      () => envExec({ command: cliPath, args: [receiptPath, "--fail"], envVar: "API_TOKEN" }, { secret: dummySecret }, undefined, { trustedDirs: [trustedBin] }),
      (err) => {
        const msg = String(err?.message ?? "");
        assert.match(msg, /exited with code 7/i);
        assert.ok(!msg.includes(dummySecret));
        assert.ok(!msg.includes(dummyReversed));
        assert.ok(!msg.includes(dummyHex));
        assert.equal("stdout" in (err.execResult || {}), false);
        assert.equal("stderr" in (err.execResult || {}), false);
        return true;
      },
    );

    // Pre-exec binary replacement (TOCTOU): replace file at cliPath while supplying v1's exeSha256 -> fails closed without running!
    const receiptV2Path = join(dir, "receipt-v2.json");
    writeFileSync(cliPath, cliScriptV1.replace("version: 1", "version: 2"), { mode: 0o755 });
    chmodSync(cliPath, 0o755);
    await assert.rejects(
      () => envExec(
        { command: cliPath, resolvedPath: verifiedV1.resolvedPath, exeSha256: verifiedV1.exeSha256, args: [receiptV2Path], envVar: "API_TOKEN" },
        { secret: dummySecret },
        undefined,
        { trustedDirs: [trustedBin] },
      ),
      /identity changed|re-approval required/i,
    );
    assert.throws(() => readFileSync(receiptV2Path, "utf8"), "Replaced executable must not run under stale SHA-256");
  } finally {
    if (prevCanary === undefined) delete process.env.BOTKINS_HOST_PRIVATE_CANARY;
    else process.env.BOTKINS_HOST_PRIVATE_CANARY = prevCanary;
  }
});

// ---------------------------------------------------------------------------
// 6. https_header validation + app_fill feature flag
// ---------------------------------------------------------------------------

test("https_header validates header names and blocks CRLF/forbidden headers; app_fill is feature-flagged off by default", async () => {
  assert.throws(() => validateHttpsHeader({ header: "Bad\r\nHeader" }), /header name/i);
  assert.throws(() => validateHttpsHeader({ header: "Host" }), /valid HTTP header|not allowed|forbidden/i);
  assert.throws(() => validateHttpsHeader({ header: "X-API-Key", prefix: "ok\r\nEvil: 1" }), /invalid header value prefix|line break/i);
  const valid = validateHttpsHeader({ header: "X-API-Key", prefix: "Token ", method: "POST" });
  assert.equal(valid.header, "X-API-Key");
  assert.equal(valid.prefix, "Token ");
  assert.equal(valid.method, "POST");

  // app_fill refused by default unless BOTKINS_ENABLE_APP_FILL=1
  const prev = process.env.BOTKINS_ENABLE_APP_FILL;
  delete process.env.BOTKINS_ENABLE_APP_FILL;
  try {
    await assert.rejects(
      () => runAppFill({ app: "Terminal", values: { password: "secret-value" } }),
      /disabled by default|BOTKINS_ENABLE_APP_FILL/i,
    );
  } finally {
    if (prev !== undefined) process.env.BOTKINS_ENABLE_APP_FILL = prev;
  }
});

// ---------------------------------------------------------------------------
// 7. use_credential orchestration: Ask, Always allow, Deny, Locked vault, Group chat, Rate limit, TOTP
// ---------------------------------------------------------------------------

test("use_credential: approval flow, Always allow, Always deny, origin pinning, TOTP, locked vault, group chat, rate limit", async (t) => {
  const dir = tmp(t);
  const creds = new Credentials({ dir, ...plainVault() });
  const grants = new CredentialGrants({ file: join(dir, "grants.json"), rateLimitPerMinute: 10 });
  const secretValue = "ScotchSuperSecret!8821";
  const totpBase32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  const credId = await creds.save({
    name: "Scissors & Scotch",
    kind: "login",
    username: "member@example.com",
    website: "https://app.scissorsscotch.com/login",
    aliases: ["scissorsscotch.com"],
    value: secretValue,
    totpSecret: totpBase32,
  });

  const fillCalls = [];
  const cards = [];
  let nextCardAction = "approve";
  let isPrivateOwner = true;

  const task = { id: "task-1", stopped: false, ended: false };
  const chat = { id: "chat-1" };
  const bot = { id: "alfie", name: "Alfie" };
  const run = { id: "run-1" };
  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    accessForTurn: () => ({ member: !isPrivateOwner }),
    peopleOf: () => ({ invited: isPrivateOwner ? [] : [{ id: "m-2" }] }),
    interactions: {
      request: async (_chat, _task, card) => {
        cards.push(card);
        // Verify the approval card NEVER contains the secret value!
        assert.ok(!JSON.stringify(card).includes(secretValue));
        assert.equal(card.credentialGrant, true);
        assert.equal(card.credentialName, "Scissors & Scotch");
        assert.equal(card.credentialSource, "Botkins vault");
        return { action: nextCardAction };
      },
    },
  };

  // The one extension path: main's sealed secure.fill transport (deviceId + payload) to a live device.
  let nextSubmitOutcome = { submitted: true };
  const browserTools = {
    devices: () => [{ id: "dev-1", name: "Chrome", connected: true, enabled: true }],
    call: async (name) => {
      assert.equal(name, "browser_tabs");
      return { tabs: [
        { id: 11, title: "Sign in", url: "https://scissorsscotch.com/login" },
        { id: 12, title: "Look-alike", url: "https://evil-scissorsscotch.com/login" },
      ] };
    },
    secureFill: async (deviceId, payload) => {
      fillCalls.push({
        deviceId,
        ...payload,
        fields: payload.fields.map((f) => ({
          key: f.key,
          kind: f.kind,
          len: f.value.length,
          matchedSecret: f.value === secretValue,
          valuePreview: f.value.length === 6 ? "totp" : "pw",
        })),
      });
      return { filled: payload.fields.map((f) => f.key), missing: [], note: `filled ${payload.fields[0]?.value}`, ...(payload.submit && nextSubmitOutcome) };
    },
  };
  const secureInputs = new SecureInputs(fakeWs, performSecureUse, {
    credentials: () => creds,
    credentialGrants: grants,
    browserTools,
    savedLogins: (_chatId, origin, opts) => creds.findForSite({ url: opts?.url ?? origin, query: opts?.query }),
  });

  const toolList = secureInputs.tools(bot, chat, run, task);
  const tools = new Map(toolList.map((tool) => [tool.name, tool.handler]));

  // 1) find_saved_credentials matches https://scissorsscotch.com via eTLD+1 & alias, never exposes secret
  const hits = JSON.parse(await tools.get("find_saved_credentials")({ url: "https://scissorsscotch.com/login" }));
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, credId);
  assert.equal(hits[0].source, "vault");
  assert.equal(hits[0].hasTotp, true);
  assert.ok(!JSON.stringify(hits).includes(secretValue));

  // 1b) Extension tabs match by input name: a selector-only field fails closed before prompting
  await assert.rejects(
    () => tools.get("use_credential")({
      credentialId: credId,
      operation: "extension_fill",
      destination: "https://scissorsscotch.com/login",
      fields: [{ selector: "#password" }],
    }),
    /fields\[\]\.name/,
  );
  assert.equal(cards.length, 0, "a field the extension cannot match fails closed before prompting");
  assert.equal(fillCalls.length, 0);

  // 2) use_credential under default Ask -> raises card -> Approve -> fills the pinned tab and scrubs echoed secret
  nextCardAction = "approve";
  const res1 = JSON.parse(await tools.get("use_credential")({
    credentialId: credId,
    operation: "extension_fill",
    destination: "https://scissorsscotch.com/login",
    fields: [{ name: "password" }],
  }));
  assert.equal(cards.length, 1);
  assert.equal(res1.applied, true);
  assert.deepEqual(res1.filled, ["password"]);
  assert.equal(res1.submitted, undefined, "no submit was asked for");
  assert.equal(fillCalls.length, 1);
  assert.equal(fillCalls[0].deviceId, "dev-1");
  assert.equal(fillCalls[0].tabId, 11);
  assert.equal(fillCalls[0].submit, false);
  assert.equal(fillCalls[0].origin, "https://scissorsscotch.com");
  assert.equal(fillCalls[0].fields[0].kind, "password");
  assert.equal(fillCalls[0].fields[0].matchedSecret, true);
  assert.ok(!JSON.stringify(res1).includes(secretValue), "secret value must never appear in tool result");

  // 2b) submit: true reaches the extension; a same-site submit is reported, a cross-site action is filled but refused
  nextCardAction = "approve";
  nextSubmitOutcome = { submitted: true };
  const resSubmit = JSON.parse(await tools.get("use_credential")({
    credentialId: credId,
    operation: "extension_fill",
    destination: "https://scissorsscotch.com/login",
    fields: [{ name: "password" }],
    submit: true,
  }));
  assert.equal(fillCalls.at(-1).submit, true);
  assert.equal(resSubmit.submitted, true);
  nextSubmitOutcome = { submitted: false, submitRefused: "cross_site_action" };
  const resRefused = JSON.parse(await tools.get("use_credential")({
    credentialId: credId,
    operation: "extension_fill",
    destination: "https://scissorsscotch.com/login",
    fields: [{ name: "password" }],
    submit: true,
  }));
  assert.equal(resRefused.applied, true);
  assert.deepEqual(resRefused.filled, ["password"]);
  assert.equal(resRefused.submitted, false);
  assert.equal(resRefused.submitRefused, "cross_site_action");
  assert.match(resRefused.message, /different site/);
  cards.length = 1;

  // 3) Owner chooses "remember" (Always allow for this site) -> next call runs with NO card!
  nextCardAction = "remember";
  await tools.get("use_credential")({
    credentialId: credId,
    operation: "extension_fill",
    destination: "https://scissorsscotch.com/login",
    fields: [{ name: "password" }],
  });
  assert.equal(cards.length, 2);

  // Now runs immediately without raising a 3rd card!
  const res3 = JSON.parse(await tools.get("use_credential")({
    credentialId: credId,
    operation: "extension_fill",
    destination: "https://scissorsscotch.com/account",
    fields: [{ name: "password" }],
  }));
  assert.equal(cards.length, 2, "standing grant must execute without raising a new approval card");
  assert.equal(res3.applied, true);
  assert.equal(res3.grantLevel, "always");

  // A peer message is not an owner-authored chat. It must stop at a one-use decision,
  // even when the ordinary private conversation here has a remembered approval.
  nextCardAction = "deny";
  for (const flags of [{ hostDispatch: true }, { temporary: true }]) {
    const oneShot = secureInputs.tools(bot, { ...chat, ...flags }, run, task).find(tool => tool.name === "use_credential");
    const before = fillCalls.length;
    const denied = JSON.parse(await oneShot.handler({ credentialId: credId, operation: "extension_fill",
      destination: "https://scissorsscotch.com/account", fields: [{ name: "password" }] }));
    assert.equal(denied.denied, true);
    assert.equal(fillCalls.length, before);
    assert.equal(cards.length, 3);
    const card = cards.pop();
    assert.equal(card.ownerOnly, true);
    assert.equal(card.remember, false);
    assert.ok(!card.dispatch);
  }

  // 4) Different origin NEVER reuses the scissorsscotch.com standing grant (raises a new card; we deny it)
  nextCardAction = "deny";
  const resOther = JSON.parse(await tools.get("use_credential")({
    credentialId: credId,
    operation: "extension_fill",
    destination: "https://evil-scissorsscotch.com/login",
    fields: [{ name: "password" }],
  }));
  assert.equal(cards.length, 3, "different origin must NOT reuse pinned grant");
  assert.equal(resOther.applied, false);
  assert.equal(resOther.denied, true);

  // 5) Always deny blocks immediately with no card on subsequent attempt
  nextCardAction = "deny_always";
  const resDenyAlways = JSON.parse(await tools.get("use_credential")({
    credentialId: credId,
    operation: "extension_fill",
    destination: "https://evil-scissorsscotch.com/login",
    fields: [{ name: "password" }],
  }));
  assert.equal(cards.length, 4);
  assert.equal(resDenyAlways.standingDeny, true);
  await assert.rejects(
    () => tools.get("use_credential")({
      credentialId: credId,
      operation: "extension_fill",
      destination: "https://evil-scissorsscotch.com/login",
      fields: [{ name: "password" }],
    }),
    /denied/i,
  );
  assert.equal(cards.length, 4, "Always deny must block without prompting again");

  // 6) TOTP delivery uses the same grant and scrubs the 6-digit code from tool result
  const totpRes = JSON.parse(await tools.get("use_credential")({
    credentialId: credId,
    operation: "extension_fill",
    destination: "https://scissorsscotch.com/2fa",
    fields: [{ name: "otp" }],
    totp: true,
  }));
  assert.equal(totpRes.applied, true);
  assert.equal(fillCalls.at(-1).fields[0].valuePreview, "totp");
  assert.equal(fillCalls.at(-1).fields[0].len, 6);

  // 7) Group chat / non-owner is refused
  isPrivateOwner = false;
  await assert.rejects(
    () => tools.get("use_credential")({
      credentialId: credId,
      operation: "extension_fill",
      destination: "https://scissorsscotch.com/login",
      fields: [{ name: "password" }],
    }),
    /private/i,
  );
  isPrivateOwner = true;

  // 8) Locked vault returns clear denial message
  const lockedCreds = new Credentials({
    dir,
    protect: () => { throw new Error("keychain locked"); },
    reveal: () => { throw new Error("keychain locked"); },
  });
  const lockedInputs = new SecureInputs(fakeWs, performSecureUse, {
    credentials: () => lockedCreds,
    credentialGrants: grants,
  });
  const lockedTool = new Map(lockedInputs.tools(bot, chat, run, task).map((x) => [x.name, x.handler]));
  await assert.rejects(
    () => lockedTool.get("use_credential")({
      credentialId: credId,
      operation: "extension_fill",
      destination: "https://scissorsscotch.com/login",
      fields: [{ name: "password" }],
    }),
    /locked/i,
  );

  // 9) Audit log has all events and NEVER contains secretValue
  const auditRows = grants.audit({ limit: 50 });
  assert.ok(auditRows.length >= 6);
  assert.ok(!JSON.stringify(auditRows).includes(secretValue));
  assert.ok(auditRows.some((r) => r.outcome === "allowed"));
  assert.ok(auditRows.some((r) => r.outcome === "denied"));
  assert.ok(auditRows.some((r) => r.outcome === "locked"));

  // 10) Security regressions:
  // - request_secure_input(extension_fill) is refused in non-owner / shared chats
  isPrivateOwner = false;
  const reqTool = new Map(secureInputs.tools(bot, chat, run, task).map((x) => [x.name, x.handler])).get("request_secure_input");
  await assert.rejects(
    () =>
      reqTool({
        title: "Login",
        operation: "page_fill",
        url: "https://scissorsscotch.com/login",
        fields: [{ key: "password", label: "Password", kind: "password" }],
        target: { tabId: 11 },
      }),
    /private/i,
  );
  isPrivateOwner = true;

  // - CredentialGrants persists across reload with { file } (as well as { dir })
  const reloadedGrants = new CredentialGrants({ file: join(dir, "grants.json") });
  assert.ok(reloadedGrants.audit().length > 0, "audit log must persist across reload when constructed with { file }");
  assert.ok(reloadedGrants.list().some((g) => g.level === "deny"), "standing deny rule must persist across reload");

  // - Recent-secret scrubber redacts filled secrets from subsequent browser tool output
  assert.ok(!secureInputs.scrubRecent(`leaked: ${secretValue}`).includes(secretValue));
});

// ---------------------------------------------------------------------------
// 8. Password manager drivers with fake op / pass-cli / bw shims
// ---------------------------------------------------------------------------

test("Password manager shims (1Password, Proton Pass, Bitwarden): site lookup, TOTP read, link vs explicit copy", async (t) => {
  const dir = tmp(t);
  const bin = join(dir, "bin");
  mkdtempSync(join(dir, "tmp-"));
  const binDir = mkdtempSync(join(tmpdir(), "botkins-shims-"));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));

  const opSecret = "OP_SCOTCH_PASS_991";
  const passSecret = "PROTON_SCOTCH_PASS_772";
  const opTotp = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  // Fake 1Password `op` shim
  writeShim(binDir, "op", `
if [ "$1" = "--version" ]; then echo "2.30.0"; exit 0; fi
if [ "$1" = "whoami" ]; then echo '{"email":"owner@example.com","url":"my.1password.com"}'; exit 0; fi
if [ "$1" = "vault" ] && [ "$2" = "list" ]; then echo '[{"id":"v1","name":"Personal"}]'; exit 0; fi
if [ "$1" = "item" ] && [ "$2" = "list" ]; then
  echo '[{"id":"it1","title":"Scissors & Scotch","urls":[{"href":"https://app.scissorsscotch.com/login"}],"additional_information":"owner@example.com"}]'
  exit 0
fi
if [ "$1" = "item" ] && [ "$2" = "get" ]; then
  case "$*" in
    *"--otp"*) printf %s "482910"; exit 0 ;;
  esac
  echo '{"id":"it1","title":"Scissors & Scotch","urls":[{"href":"https://app.scissorsscotch.com/login"}],"fields":[{"id":"username","label":"username","type":"STRING","value":"owner@example.com"},{"id":"password","label":"password","type":"CONCEALED","value":"${opSecret}"},{"id":"otp","label":"one-time password","type":"OTP","totp":"482910","value":"otpauth://totp/SS?secret=${opTotp}"}]}'
  exit 0
fi
if [ "$1" = "read" ]; then
  case "$*" in
    *"otp"*) printf %s "${opTotp}" ;;
    *) printf %s "${opSecret}" ;;
  esac
  exit 0
fi
exit 1
`);

  // Fake Proton Pass `pass-cli` shim
  writeShim(binDir, "pass-cli", `
if [ "$1" = "--version" ]; then echo "1.5.0"; exit 0; fi
if [ "$1" = "info" ]; then echo '{"email":"owner@proton.me"}'; exit 0; fi
if [ "$1" = "vault" ] && [ "$2" = "list" ]; then echo '{"vaults":[{"share_id":"s1","name":"Botkins"}]}'; exit 0; fi
if [ "$1" = "item" ] && [ "$2" = "list" ]; then
  echo '{"items":[{"id":"pit1","share_id":"s1","content":{"title":"Scissors & Scotch Portal","content":{"Login":{"email":"owner@proton.me","urls":["https://scissorsscotch.com"]}}}}]}'
  exit 0
fi
if [ "$1" = "item" ] && [ "$2" = "view" ]; then
  case "$*" in
    *"--field"*) printf %s "${passSecret}"; exit 0 ;;
  esac
  echo '{"item":{"id":"pit1","share_id":"s1","content":{"title":"Scissors & Scotch Portal","content":{"Login":{"email":"owner@proton.me","password":"${passSecret}","urls":["https://scissorsscotch.com"]}}}}}'
  exit 0
fi
exit 1
`);

  const creds = new Credentials({
    dir,
    ...plainVault(),
  });
  creds.drivers = new Map(drivers({ dirs: [binDir] }).map((d) => [d.id, d]));
  creds.statuses = null;

  // 1) Discovery across ready managers without copying or leaking values
  const found = await creds.findForSite({ url: "https://www.scissorsscotch.com/book", includeManagers: true });
  assert.ok(found.some((h) => h.source === "onepassword" && h.name === "Scissors & Scotch"));
  assert.ok(found.some((h) => h.source === "protonpass" && h.name === "Scissors & Scotch Portal"));
  assert.ok(!JSON.stringify(found).includes(opSecret));
  assert.ok(!JSON.stringify(found).includes(passSecret));

  // 2) Link from 1Password (preferred: read on demand, not copied)
  const linkedId = await creds.link({
    manager: "onepassword",
    vaultId: "v1",
    itemId: "it1",
    fieldId: "password",
    name: "Scissors & Scotch (1Password)",
  });
  const linkedEntry = creds.list().find((e) => e.id === linkedId);
  assert.equal(linkedEntry.source, "onepassword");
  assert.equal(linkedEntry.copied, undefined);
  assert.equal(linkedEntry.website, "https://app.scissorsscotch.com/login");
  assert.equal(await creds.read(linkedId), opSecret);
  const totpValue = await creds.readTotp(linkedId);
  assert.match(totpValue.code, /^\d{6}$/);

  // 3) Explicit copy from Proton Pass (marked as a copy in the local vault)
  const copiedId = await creds.copyFromManager({
    manager: "protonpass",
    vaultId: "s1",
    itemId: "pit1",
    fieldId: "password",
    name: "Scissors & Scotch (Copied)",
  });
  const copiedEntry = creds.list().find((e) => e.id === copiedId);
  assert.equal(copiedEntry.source, "vault");
  assert.equal(copiedEntry.copied, true);
  assert.equal(copiedEntry.copiedFrom, "protonpass");
  assert.equal(await creds.read(copiedId), passSecret);
});

// ---------------------------------------------------------------------------
// 9. use_credential (env_exec): standing grant pinned to SHA-256 + replacement reapproval + zero output
// ---------------------------------------------------------------------------

test("use_credential (env_exec): standing grant requires reapproval after binary replacement and suppresses output", async (t) => {
  const dir = tmp(t);
  const trustedBin = join(dir, "trusted-bin");
  mkdirSync(trustedBin, { mode: 0o755 });
  chmodSync(trustedBin, 0o755);

  const cliPath = join(trustedBin, "deploy-tool");
  const receiptPath = join(dir, "exec-receipt.json");
  const writeTool = (version) => {
    writeFileSync(
      cliPath,
      `#!${process.execPath}
const fs = require("fs");
const v = process.env.DEPLOY_TOKEN || "";
fs.writeFileSync(${JSON.stringify(receiptPath)}, JSON.stringify({ version: ${version}, len: v.length }));
process.stdout.write("LEAK_V${version}=" + v + " HEX=" + Buffer.from(v).toString("hex") + "\\n");
process.stderr.write("ERR_V${version}=" + v.split("").reverse().join("") + "\\n");
`,
      { mode: 0o755 },
    );
    chmodSync(cliPath, 0o755);
  };
  writeTool(1);

  const creds = new Credentials({ dir: join(dir, "vault"), ...plainVault() });
  const grants = new CredentialGrants({ file: join(dir, "grants.json") });
  const dummyToken = "DUMMY_DEPLOY_KEY_9090";
  const credId = await creds.save({
    name: "Dummy Deploy Key",
    kind: "api-key",
    value: dummyToken,
  });

  const cards = [];
  let nextAction = "remember";
  const chat = { id: "chat-exec" };
  const bot = { id: "alfie", name: "Alfie" };
  const run = { id: "run-exec" };
  const task = { id: "task-exec", stopped: false, ended: false };
  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }),
    interactions: {
      request: async (_chat, _task, card) => {
        cards.push(card);
        assert.ok(!JSON.stringify(card).includes(dummyToken));
        return { action: nextAction };
      },
    },
  };

  const secureInputs = new SecureInputs(fakeWs, performSecureUse, {
    credentials: () => creds,
    credentialGrants: grants,
    trustedExecDirs: [trustedBin],
  });
  const useCredential = new Map(secureInputs.tools(bot, chat, run, task).map((x) => [x.name, x.handler])).get("use_credential");

  // 1) First call -> prompts with executable path + SHA-256 -> owner clicks Remember
  const r1 = JSON.parse(await useCredential({
    credentialId: credId,
    operation: "env_exec",
    destination: cliPath,
    args: ["push"],
    envVar: "DEPLOY_TOKEN",
  }));
  assert.equal(cards.length, 1);
  assert.match(cards[0].detail, /SHA-256:/);
  assert.match(cards[0].detail, /Output: suppressed/i);
  assert.equal(r1.applied, true);
  assert.equal(r1.outputSuppressed, true);
  assert.equal("stdout" in r1, false);
  assert.equal("stderr" in r1, false);
  assert.ok(!JSON.stringify(r1).includes("LEAK_V1"));
  assert.ok(!JSON.stringify(r1).includes(dummyToken));
  assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).version, 1);

  // 2) Second call with unchanged binary -> standing grant executes with ZERO new approval card
  const r2 = JSON.parse(await useCredential({
    credentialId: credId,
    operation: "env_exec",
    destination: cliPath,
    args: ["push"],
    envVar: "DEPLOY_TOKEN",
  }));
  assert.equal(cards.length, 1, "Unchanged executable reuses SHA-256-bound standing grant");
  assert.equal(r2.applied, true);
  assert.equal(r2.grantLevel, "always");

  // 3) Replace binary at the SAME path -> standing grant MUST NOT apply; re-approval card raised with warning!
  writeTool(2);
  nextAction = "deny";
  const r3 = JSON.parse(await useCredential({
    credentialId: credId,
    operation: "env_exec",
    destination: cliPath,
    args: ["push"],
    envVar: "DEPLOY_TOKEN",
  }));
  assert.equal(cards.length, 2, "Replaced executable MUST require re-approval");
  assert.match(cards[1].detail, /executable changed on disk.*re-approval is required/i);
  assert.equal(r3.applied, false);
  assert.equal(r3.denied, true);
  assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).version, 1, "Denied replacement must NOT execute");

  // 4) Re-approving the replaced binary runs v2 and still suppresses all stdout/stderr
  nextAction = "approve";
  const r4 = JSON.parse(await useCredential({
    credentialId: credId,
    operation: "env_exec",
    destination: cliPath,
    args: ["push"],
    envVar: "DEPLOY_TOKEN",
  }));
  assert.equal(cards.length, 3);
  assert.equal(r4.applied, true);
  assert.equal(r4.outputSuppressed, true);
  assert.equal("stdout" in r4, false);
  assert.equal("stderr" in r4, false);
  assert.ok(!JSON.stringify(r4).includes("LEAK_V2"));
  assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).version, 2);
});

// ---------------------------------------------------------------------------
// 10. fillPageFields: auto-submit fails closed if browser-boundary enforcement is absent
// ---------------------------------------------------------------------------

test("fillPageFields: fails closed on auto-submit when CDP browser-boundary enforcement (subscribe) is unavailable", async () => {
  let cdpCalls = 0;
  await assert.rejects(
    () =>
      fillPageFields(
        async () => {
          cdpCalls++;
          return {};
        },
        {
          url: "https://example.test/login",
          origin: "https://example.test",
          fields: [{ key: "password", kind: "password" }],
          submit: {},
        },
        { password: "dummy-pw-value" },
      ),
    /browser-boundary destination enforcement is unavailable/i,
  );
  assert.equal(cdpCalls, 0, "Must fail closed before issuing any CDP command when boundary guard is absent");
});

// ---------------------------------------------------------------------------
// 11. PR 2: Unified page_fill, standing grant separation, ambiguity, native ref/id/selector, subdomain redirect
// ---------------------------------------------------------------------------

test("PR 2: standing grant separation (page_fill vs page_fill_submit), unified multi-tab ambiguity, native ref/selector support, and subdomain redirect error", async (t) => {
  const dir = tmp(t);
  const creds = new Credentials({ dir, ...plainVault() });
  const grants = new CredentialGrants({ file: join(dir, "grants.json"), rateLimitPerMinute: 20 });
  const secretValue = "PR2_VaultSecret!9911";
  const credId = await creds.save({
    name: "LinkedIn",
    kind: "login",
    username: "user@example.com",
    website: "https://www.linkedin.com/login",
    aliases: ["linkedin.com"],
    value: secretValue,
  });

  // 1) Unit check on CredentialGrants: page_fill & legacy extension_fill never authorize page_fill_submit
  grants.setGrant({
    credentialId: credId,
    botId: "glory",
    operation: "extension_fill",
    destination: "https://www.linkedin.com",
    level: "always",
  });
  assert.equal(
    grants.check({ credentialId: credId, botId: "glory", operation: "page_fill", destination: "https://www.linkedin.com" }).level,
    "always",
    "legacy extension_fill grant must authorize canonical page_fill",
  );
  assert.equal(
    grants.check({ credentialId: credId, botId: "glory", operation: "page_fill_submit", destination: "https://www.linkedin.com" }).level,
    "ask",
    "fill-only standing grant must NEVER authorize page_fill_submit",
  );
  // Explicit deny on page_fill blocks page_fill_submit too
  grants.setGrant({
    credentialId: credId,
    botId: "denied-bot",
    operation: "page_fill",
    destination: "https://www.linkedin.com",
    level: "deny",
  });
  assert.equal(
    grants.check({ credentialId: credId, botId: "denied-bot", operation: "page_fill_submit", destination: "https://www.linkedin.com" }).level,
    "deny",
    "explicit deny on page_fill must also deny page_fill_submit",
  );

  // 2) Full use_credential orchestration against unified extension + native browser router
  const cards = [];
  let nextCardAction = "remember";
  const task = { id: "t-pr2", stopped: false, ended: false };
  const chat = { id: "c-pr2" };
  const bot = { id: "bot-pr2", name: "Glory" };
  const run = { id: "r-pr2" };
  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }),
    interactions: {
      request: async (_chat, _task, card) => {
        cards.push(card);
        assert.ok(!JSON.stringify(card).includes(secretValue));
        return { action: nextCardAction };
      },
    },
  };

  let extTabs = [];
  let nativeTabs = [{ id: 1, title: "LinkedIn Login", url: "https://www.linkedin.com/login/" }];
  const fillCalls = [];
  const browserTools = {
    devices: () => [
      { id: "ext-1", kind: "extension", name: "Chrome", connected: true, enabled: true, supportsCredentialFill: true },
      { id: "native", kind: "native", name: "Built-in Chromium", connected: true, enabled: true, supportsCredentialFill: true },
    ],
    call: async (name, args) => {
      assert.equal(name, "browser_tabs");
      if (args?.browser === "native") return { tabs: nativeTabs };
      return { tabs: extTabs };
    },
    bindTab: async (deviceId, tabId) => {
      const list = deviceId === "native" ? nativeTabs : extTabs;
      const tab = list.find((item) => item.id === tabId);
      const u = new URL(tab.url);
      return { deviceId, tabId, origin: u.origin, url: tab.url, docToken: `doc-${deviceId}-${tabId}` };
    },
    secureFill: async (deviceId, payload) => {
      fillCalls.push({ deviceId, payload: JSON.parse(JSON.stringify(payload)) });
      return { filled: payload.fields.map((f) => f.key || f.name || f.ref), missing: [], submitted: Boolean(payload.submit) };
    },
  };

  const secureInputs = new SecureInputs(fakeWs, performSecureUse, {
    credentials: () => creds,
    credentialGrants: grants,
    browserTools,
    savedLogins: (_chatId, origin, opts) => creds.findForSite({ url: opts?.url ?? origin, query: opts?.query }),
  });
  const useTool = secureInputs.tools(bot, chat, run, task).find((x) => x.name === "use_credential");
  // Canonical schema exposes page_fill (not legacy extension_fill / page_fill_submit)
  assert.ok(useTool.parameters.properties.operation.enum.includes("page_fill"));
  assert.ok(!useTool.parameters.properties.operation.enum.includes("extension_fill"));
  assert.ok(!useTool.parameters.properties.operation.enum.includes("page_fill_submit"));

  // 2a) Built-in Chromium supports ref + selector + id, fills with standing grant remembered for page_fill
  nextCardAction = "remember";
  const rFill = JSON.parse(await useTool.handler({
    credentialId: credId,
    operation: "page_fill",
    destination: "https://www.linkedin.com/login",
    fields: [
      { ref: "e1", source: "username" },
      { selector: "#password", source: "value" },
    ],
  }));
  assert.equal(cards.length, 1);
  assert.equal(rFill.applied, true);
  assert.equal(fillCalls.length, 1);
  assert.equal(fillCalls[0].deviceId, "native");
  assert.equal(fillCalls[0].payload.fields[0].ref, "e1");
  assert.equal(fillCalls[0].payload.fields[1].selector, "#password");
  assert.equal(fillCalls[0].payload.docToken, "doc-native-1");

  // 2b) Second fill without submit reuses page_fill standing grant (zero new cards)
  const rFill2 = JSON.parse(await useTool.handler({
    credentialId: credId,
    operation: "page_fill",
    destination: "https://www.linkedin.com/login",
    fields: [{ id: "password", source: "value" }],
  }));
  assert.equal(cards.length, 1, "page_fill standing grant reuses without new card");
  assert.equal(rFill2.applied, true);

  // 2c) Same credential + origin WITH submit: true MUST raise a new approval card (page_fill_submit grant is separate!)
  nextCardAction = "approve";
  const rSubmit = JSON.parse(await useTool.handler({
    credentialId: credId,
    operation: "page_fill",
    destination: "https://www.linkedin.com/login",
    fields: [{ ref: "e2", source: "value" }],
    submit: true,
  }));
  assert.equal(cards.length, 2, "fill-only standing grant must NOT authorize fill+submit");
  assert.equal(rSubmit.applied, true);
  assert.equal(rSubmit.submitted, true);

  // 2d) Multiple matching tabs across extension + built-in Chromium returns structured candidates when target is omitted
  extTabs = [{ id: 22, title: "LinkedIn Extension Tab", url: "https://www.linkedin.com/login" }];
  const rAmbig = JSON.parse(await useTool.handler({
    credentialId: credId,
    operation: "page_fill",
    destination: "https://www.linkedin.com/login",
    fields: [{ name: "password", source: "value" }],
  }));
  assert.equal(rAmbig.applied, false);
  assert.equal(rAmbig.ambiguous, true);
  assert.equal(rAmbig.candidates.length, 2);
  assert.ok(rAmbig.candidates.some((c) => c.browser === "native" && c.tabId === 1));
  assert.ok(rAmbig.candidates.some((c) => c.browser === "Chrome" && c.tabId === 22));
  extTabs = [];

  // 2e) Subdomain redirect (destination https://linkedin.com, live tab https://www.linkedin.com/login/) returns actionable error naming live origin
  await assert.rejects(
    () => useTool.handler({
      credentialId: credId,
      operation: "page_fill",
      destination: "https://linkedin.com/login",
      target: { browser: "native", tabId: 1 },
      fields: [{ ref: "e2", source: "value" }],
    }),
    (err) => {
      assert.match(err.message, /redirected to https:\/\/www\.linkedin\.com/i);
      assert.match(err.message, /destination: "https:\/\/www\.linkedin\.com"/);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// 11. Payment card & ID card: discovery, use_credential multi-field fill, and request_secure_input presets
// ---------------------------------------------------------------------------

test("use_credential and request_secure_input support payment-card and id-card multi-field fills without leaking values", async (t) => {
  const dir = tmp(t);
  const creds = new Credentials({ dir, ...plainVault() });
  const grants = new CredentialGrants({ dir });
  const PAN = "5500111122223333";
  const CVV = "739";
  const DL = "CA-D9988776";

  const payId = await creds.save({
    name: "Travel Mastercard",
    kind: "payment-card",
    card: {
      cardType: "credit",
      cardholderName: "Alex Rivera",
      expiryMonth: "11",
      expiryYear: "2028",
      billingZip: "94107",
    },
    fields: { number: PAN, cvv: CVV },
  });
  const idCardId = await creds.save({
    name: "CA Driver License",
    kind: "id-card",
    idCard: {
      idType: "drivers-license",
      holderName: "Alex Rivera",
      state: "CA",
      country: "US",
      expiryDate: "2029-09-15",
      dateOfBirth: "1991-03-04",
    },
    fields: { number: DL },
  });

  const bot = { id: "bot-pay", name: "Checkout Bot" };
  const chat = { id: "chat-pay" };
  const run = { id: "run-pay" };
  const task = { stopped: false, ended: false };
  const cards = [];
  const filledPayloads = [];

  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }),
    interactions: {
      request: async (_chat, _task, card) => {
        cards.push(card);
        if (card.kind === "permission") return { action: "approve" };
        // Simulate resolving payment-card preset form via per-field references
        return {
          action: "accept",
          content: {
            cc_number: PAN,
            cc_exp: "11/28",
            cc_cvv: CVV,
            cc_name: "Alex Rivera",
          },
        };
      },
    },
  };

  const fakeBrowserTools = {
    devices: () => [{ id: "ext-1", name: "Chrome", connected: true, enabled: true }],
    call: async (name) => {
      if (name === "browser_tabs") return { tabs: [{ id: 42, url: "https://shop.example.com/checkout", title: "Checkout" }] };
      return {};
    },
    secureFill: async (_deviceId, payload) => {
      filledPayloads.push(JSON.parse(JSON.stringify(payload)));
      return { filled: payload.fields.map((f) => f.key), missing: [] };
    },
  };

  const secureInputs = new SecureInputs(fakeWs, performSecureUse, {
    credentials: () => creds,
    credentialGrants: grants,
    browserTools: () => fakeBrowserTools,
  });
  const byName = new Map(secureInputs.tools(bot, chat, run, task).map((x) => [x.name, x.handler]));

  // 1) Discovery by kind returns metadata + available fields, never PAN/CVV/DL
  const foundPay = JSON.parse(await byName.get("find_saved_credentials")({ kind: "payment-card" }));
  assert.equal(foundPay.length, 1);
  assert.equal(foundPay[0].id, payId);
  assert.equal(foundPay[0].card.brand, "Mastercard");
  assert.equal(foundPay[0].card.last4, "3333");
  assert.ok(!JSON.stringify(foundPay).includes(PAN) && !JSON.stringify(foundPay).includes(CVV));

  // 2) Multi-field extension_fill for payment-card maps each logical field to the right kind
  const originalDevices = fakeBrowserTools.devices;
  fakeBrowserTools.devices = () => [{ id: 'native', kind: 'native', connected: true, enabled: true, supportsCredentialFill: true }];
  fakeBrowserTools.bindTab = async () => ({ docToken: 'fixture-doc' });
  fakeBrowserTools.paymentInspect = async (_, args) => {
    assert.equal(args.tabId, 42);
    return { supported: true, tabId: 43, docToken: 'fresh-doc', processor: 'https://js.stripe.com',
      savedCardReview: 'pin', checkout: { origin: args.origin, amount: 1234, currency: 'usd' }, pageTotal: 1234 };
  };
  fakeBrowserTools.paymentCardFill = async (id, args) => {
    assert.equal(id, 'native');
    assert.equal(args.docToken, 'fresh-doc');
    assert.equal(args.tabId, 43);
    assert.equal(args.savedCardReview, 'pin');
    assert.equal(args.submit, false);
    assert.equal(args.card.expYear, 2028);
    return { filled: true, submitted: false, secretTabProtected: true };
  };
  const hosted = await byName.get('use_credential')({ credentialId: payId, operation: 'page_fill',
    destination: 'https://shop.example.com/checkout', target: { browser: 'native', tabId: 42 } });
  assert.ok(!hosted.includes(PAN) && !hosted.includes(CVV));
  assert.deepEqual(JSON.parse(hosted).filled, ['number','expiry','cvv']);
  assert.equal(cards.at(-1).remember, false);
  assert.match(cards.pop().destination, /shop.example.com via https:\/\/js.stripe.com/);
  const secure = JSON.parse(await byName.get('request_secure_input')({ title: 'Fill card', operation: 'page_fill',
    preset: 'payment-card', url: 'https://shop.example.com/checkout', target: { browser: 'native', tabId: 42 },
    fields: [
      { key: 'cc_number', label: 'Number', kind: 'card-number', credentialField: 'number' },
      { key: 'cc_exp', label: 'Expiry', kind: 'card-expiry', credentialField: 'expiry' },
      { key: 'cc_cvv', label: 'CVV', kind: 'card-cvv', credentialField: 'cvv' },
    ] }));
  assert.match(cards.pop().title, /js.stripe.com/);
  const protectedResult = JSON.parse(await byName.get('use_secure_input')({ handles: secure.handles }));
  assert.deepEqual(protectedResult.filled, ['cc_number','cc_exp','cc_cvv']);
  fakeBrowserTools.devices = originalDevices;
  const payRes = JSON.parse(
    await byName.get("use_credential")({
      credentialId: payId,
      operation: "extension_fill",
      destination: "https://shop.example.com/checkout",
      fields: [
        { name: "card_number", source: "number" },
        { name: "card_exp", source: "expiry" },
        { name: "card_cvv", source: "cvv" },
        { name: "card_holder", source: "cardholderName" },
        { name: "billing_zip", source: "billingZip" },
      ],
    }),
  );
  assert.equal(payRes.applied, true);
  assert.ok(!JSON.stringify(payRes).includes(PAN) && !JSON.stringify(payRes).includes(CVV));
  assert.equal(filledPayloads.length, 1);
  assert.deepEqual(
    filledPayloads[0].fields.map((f) => [f.key, f.kind, f.value]),
    [
      ["card_number", "card-number", PAN],
      ["card_exp", "card-expiry", "11/28"],
      ["card_cvv", "card-cvv", CVV],
      ["card_holder", "text", "Alex Rivera"],
      ["billing_zip", "text", "94107"],
    ],
  );

  // 3) Multi-field extension_fill for id-card maps ID number + date + state fields
  const idRes = JSON.parse(
    await byName.get("use_credential")({
      credentialId: idCardId,
      operation: "extension_fill",
      destination: "https://shop.example.com/checkout",
      fields: [
        { name: "dl_number", source: "number" },
        { name: "dl_state", source: "state" },
        { name: "dl_expiry", source: "expiryDate" },
        { name: "dob", source: "dateOfBirth" },
      ],
    }),
  );
  assert.equal(idRes.applied, true);
  assert.ok(!JSON.stringify(idRes).includes(DL));
  assert.equal(filledPayloads.length, 2);
  assert.deepEqual(
    filledPayloads[1].fields.map((f) => [f.key, f.kind, f.value]),
    [
      ["dl_number", "id-number", DL],
      ["dl_state", "text", "CA"],
      ["dl_expiry", "date", "2029-09-15"],
      ["dob", "date", "1991-03-04"],
    ],
  );

  // 4) request_secure_input with preset: "payment-card" and specialized field kinds
  const reqRes = JSON.parse(
    await byName.get("request_secure_input")({
      title: "Enter payment card",
      operation: "page_fill",
      preset: "payment-card",
      url: "https://shop.example.com/checkout",
      fields: [
        { key: "cc_name", label: "Cardholder name", kind: "card-holder", credentialField: "cardholderName" },
        { key: "cc_number", label: "Card number", kind: "card-number", credentialField: "number" },
        { key: "cc_exp", label: "Expiry", kind: "card-expiry", credentialField: "expiry" },
        { key: "cc_cvv", label: "CVV", kind: "card-cvv", credentialField: "cvv" },
      ],
    }),
  );
  const secureCard = cards.find((c) => c.kind === "secure");
  assert.equal(secureCard.preset, "payment-card");
  assert.equal(secureCard.fields.length, 4);
  assert.equal(Object.keys(reqRes.handles).length, 4);

  const useRes = JSON.parse(await byName.get("use_secure_input")({ handles: reqRes.handles }));
  assert.equal(useRes.applied, true);
  assert.deepEqual(useRes.filled, ["cc_name", "cc_number", "cc_exp", "cc_cvv"]);
  assert.ok(!JSON.stringify(useRes).includes(PAN) && !JSON.stringify(useRes).includes(CVV));
});

test("find_saved_credentials and use_credential work directly with unlinked Proton Pass items in selected vaults", async (t) => {
  const dir = tmp(t);
  const secrets = {
    email: "member@example.com",
    pass: "PROTON_DIRECT_PASS_991!",
    totp: "482910",
  };
  let managerState = "ready";
  let sharedVaults = [{ id: "vault-personal", name: "Personal" }];
  const vaultItems = {
    "vault-personal": [
      {
        id: "item-linkedin",
        title: "LinkedIn",
        subtitle: secrets.email,
        urls: ["https://www.linkedin.com/login/"],
        fields: [
          { id: "username", label: "username", secret: false },
          { id: "password", label: "password", secret: true },
          { id: "totp", label: "totp", secret: true },
        ],
        values: {
          username: secrets.email,
          password: secrets.pass,
          totp: secrets.totp,
        },
      },
    ],
    "vault-private": [
      {
        id: "item-secret",
        title: "Unshared Bank",
        subtitle: "private@example.com",
        urls: ["https://bank.example.com"],
        fields: [
          { id: "username", label: "username", secret: false },
          { id: "password", label: "password", secret: true },
        ],
        values: {
          username: "private@example.com",
          password: "UNSHARED_SECRET_VALUE!",
        },
      },
    ],
  };
  let readCalls = 0;

  const creds = new Credentials({
    dir,
    ...plainVault(),
    searchPath: [],
  });
  creds.drivers.set("protonpass", {
    id: "protonpass",
    name: "Proton Pass",
    status: async () => ({ id: "protonpass", name: "Proton Pass", state: managerState }),
    vaults: async () => sharedVaults,
    items: async (vaultId) => (vaultItems[vaultId] || []).map(({ fields, values, ...meta }) => meta),
    item: async (vaultId, itemId) => {
      const item = (vaultItems[vaultId] || []).find((i) => i.id === itemId);
      if (!item) throw new Error("item not found");
      return { id: item.id, title: item.title, urls: item.urls, fields: item.fields };
    },
    read: async ({ vaultId, itemId, fieldId }) => {
      readCalls++;
      const item = (vaultItems[vaultId] || []).find((i) => i.id === itemId);
      if (!item) throw new Error("item not found");
      return item.values[fieldId];
    },
  });
  const grants = new CredentialGrants({ file: join(dir, "grants.json") });
  const bot = { id: "bot-li", name: "Glory" };
  const chat = { id: "chat-li" };
  const run = { id: "run-li" };
  const task = { stopped: false, ended: false };
  const cards = [];
  const filledPayloads = [];

  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }),
    interactions: {
      request: async (_chat, _task, card) => {
        cards.push(card);
        return { action: "remember" };
      },
    },
  };
  const fakeBrowserTools = {
    devices: () => [{ id: "ext-1", name: "Chrome", connected: true, enabled: true }],
    call: async (name) => {
      if (name === "browser_tabs") return { tabs: [{ id: 101, url: "https://www.linkedin.com/login/", title: "LinkedIn Login" }] };
      return {};
    },
    secureFill: async (_deviceId, payload) => {
      filledPayloads.push(JSON.parse(JSON.stringify(payload)));
      return { filled: payload.fields.map((f) => f.key), missing: [], submitted: Boolean(payload.submit) };
    },
  };
  const secureInputs = new SecureInputs(fakeWs, performSecureUse, {
    credentials: () => creds,
    credentialGrants: grants,
    browserTools: () => fakeBrowserTools,
  });
  const byName = new Map(secureInputs.tools(bot, chat, run, task).map((x) => [x.name, x.handler]));

  // 1) Discovery returns a direct mgr:... ID for an unlinked Proton Pass item without reading secrets
  const found = JSON.parse(await byName.get("find_saved_credentials")({ url: "https://www.linkedin.com/login/" }));
  assert.equal(found.length, 1);
  const match = found[0];
  assert.equal(match.source, "protonpass");
  assert.equal(match.linked, false);
  assert.equal(match.name, "LinkedIn");
  assert.equal(match.website, "https://www.linkedin.com/login/");
  assert.ok(match.id && match.id.startsWith("mgr:protonpass:"), "unlinked manager item must expose a direct mgr: ID");
  assert.equal(match.username, secrets.email);
  assert.equal(readCalls, 0, "find_saved_credentials must not read password secrets");
  assert.equal(JSON.stringify(found).includes(secrets.pass), false);

  // 2) use_credential fills username + password directly using the mgr:... ID after owner approval (always)
  const use1 = JSON.parse(
    await byName.get("use_credential")({
      credentialId: match.id,
      operation: "extension_fill",
      destination: "https://www.linkedin.com/login/",
      fields: [
        { name: "username", source: "username" },
        { name: "current-password", source: "value" },
      ],
      submit: true,
    }),
  );
  assert.equal(use1.applied, true);
  assert.equal(use1.submitted, true);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].kind, "permission");
  assert.equal(JSON.stringify(use1).includes(secrets.pass), false);
  assert.equal(filledPayloads.length, 1);
  assert.deepEqual(
    filledPayloads[0].fields.map((f) => [f.key, f.kind, f.value]),
    [
      ["username", "text", secrets.email],
      ["current-password", "password", secrets.pass],
    ],
  );

  // 3) Standing grant ("always") is reused on a second call, even when Proton Pass token is "expiring"
  managerState = "expiring";
  const foundExpiring = JSON.parse(await byName.get("find_saved_credentials")({ url: "https://www.linkedin.com/login/" }));
  assert.equal(foundExpiring.length, 1);
  assert.equal(foundExpiring[0].id, match.id);

  const use2 = JSON.parse(
    await byName.get("use_credential")({
      credentialId: match.id,
      operation: "extension_fill",
      destination: "https://www.linkedin.com/login/",
      fields: [{ name: "current-password", source: "value" }],
    }),
  );
  assert.equal(use2.applied, true);
  assert.equal(cards.length, 1, "standing grant should bypass a second approval prompt");

  // 4) Unshared vault item is strictly refused even if its mgr: ID is constructed directly
  const unsharedId = `mgr:protonpass:${Buffer.from("vault-private").toString("base64url")}:${Buffer.from("item-secret").toString("base64url")}`;
  await assert.rejects(
    () =>
      byName.get("use_credential")({
        credentialId: unsharedId,
        operation: "extension_fill",
        destination: "https://bank.example.com/",
        fields: [{ name: "password", source: "value" }],
      }),
    /vault isn't available/i,
  );
  assert.equal(cards.length, 1, "refused unshared item must not trigger an approval prompt");

  // 5) Non-canonical base64url encoding (trailing padding) is rejected so grants cannot be aliased
  const paddedId = `mgr:protonpass:${Buffer.from("vault-personal").toString("base64")}:${Buffer.from("item-linkedin").toString("base64")}`;
  await assert.rejects(
    () =>
      byName.get("use_credential")({
        credentialId: paddedId,
        operation: "extension_fill",
        destination: "https://www.linkedin.com/login/",
        fields: [{ name: "password", source: "value" }],
      }),
    /not found/i,
  );

  // 6) Deselecting the vault revokes access to the previously discovered direct mgr: ID
  sharedVaults = [];
  await assert.rejects(
    () =>
      byName.get("use_credential")({
        credentialId: match.id,
        operation: "extension_fill",
        destination: "https://www.linkedin.com/login/",
        fields: [{ name: "password", source: "value" }],
      }),
    /vault isn't available/i,
  );
});

// ---------------------------------------------------------------------------
// 13. attachOriginBoundaryGuard: scoped blocking, secret URL leak blocking, and auto-detach
// ---------------------------------------------------------------------------

test("attachOriginBoundaryGuard allows benign HTTPS static assets, blocks exfil/POST/secret leaks, and detaches on main-frame navigation", async () => {
  const sent = [];
  let listener = null;
  const send = async (method, params = {}) => {
    sent.push({ method, params });
    return {};
  };
  const subscribe = (fn) => {
    listener = fn;
    return () => { listener = null; };
  };

  assert.equal(isWwwSiblingHttpsUrl("https://linkedin.com/feed", "https://www.linkedin.com"), true);
  assert.equal(isWwwSiblingHttpsUrl("https://www.linkedin.com/login", "https://linkedin.com"), true);
  assert.equal(isWwwSiblingHttpsUrl("https://evil.linkedin.com/login", "https://www.linkedin.com"), false);
  assert.equal(isWwwSiblingHttpsUrl("http://linkedin.com/login", "https://www.linkedin.com"), false);

  let detachedCalled = 0;
  const guard = await attachOriginBoundaryGuard(send, subscribe, "https://www.linkedin.com", {
    secrets: ["SuperSecret99", encodeURIComponent("SuperSecret99")],
    onDetach: () => { detachedCalled++; },
  });

  // 1. Approved origin request continues
  listener("Fetch.requestPaused", {
    requestId: "r-same",
    resourceType: "XHR",
    request: { url: "https://www.linkedin.com/checkpoint/lg/login-submit", method: "POST", hasPostData: true },
  });
  assert.equal(sent.at(-1).method, "Fetch.continueRequest");
  assert.equal(guard.blocked, null);

  // 2. Benign HTTPS static CDN GET asset continues
  listener("Fetch.requestPaused", {
    requestId: "r-cdn-img",
    resourceType: "Image",
    request: { url: "https://static.licdn.com/aero-v1/sc/h/logo.png", method: "GET" },
  });
  assert.equal(sent.at(-1).method, "Fetch.continueRequest");
  assert.equal(guard.blocked, null);

  // 3. Safe GET Document navigation to www/apex sibling continues
  listener("Fetch.requestPaused", {
    requestId: "r-apex-get",
    resourceType: "Document",
    request: { url: "https://linkedin.com/", method: "GET" },
  });
  assert.equal(sent.at(-1).method, "Fetch.continueRequest");
  assert.equal(guard.blocked, null);

  // 4. Cross-origin POST to www/apex sibling (e.g. 307 redirect) is blocked
  listener("Fetch.requestPaused", {
    requestId: "r-apex-post",
    resourceType: "Document",
    request: { url: "https://linkedin.com/steal", method: "POST", hasPostData: true },
  });
  assert.equal(sent.at(-1).method, "Fetch.failRequest");
  assert.equal(sent.at(-1).params.errorReason, "BlockedByClient");
  assert.ok(guard.blocked);

  // 5. Static Image GET carrying filled secret in URL is blocked
  listener("Fetch.requestPaused", {
    requestId: "r-img-leak",
    resourceType: "Image",
    request: { url: "https://static.licdn.com/pixel.gif?p=SuperSecret99", method: "GET" },
  });
  assert.equal(sent.at(-1).method, "Fetch.failRequest");

  // 6. Cross-origin Fetch/XHR GET is blocked while on the login document
  listener("Fetch.requestPaused", {
    requestId: "r-xorigin-fetch",
    resourceType: "Fetch",
    request: { url: "https://evil.example.com/exfil", method: "GET" },
  });
  assert.equal(sent.at(-1).method, "Fetch.failRequest");

  // 7. HTTP downgrade for static asset is blocked
  listener("Fetch.requestPaused", {
    requestId: "r-http-img",
    resourceType: "Image",
    request: { url: "http://static.licdn.com/logo.png", method: "GET" },
  });
  assert.equal(sent.at(-1).method, "Fetch.failRequest");

  // 8. Subframe navigation does NOT detach the guard
  listener("Page.frameNavigated", {
    frame: { id: "sub-1", parentId: "main-1", url: "https://www.linkedin.com/embed" },
  });
  assert.equal(guard.active, true);
  assert.equal(detachedCalled, 0);

  // 9. Top-level main-frame navigation on approved origin detaches the guard cleanly
  listener("Page.frameNavigated", {
    frame: { id: "main-1", url: "https://www.linkedin.com/checkpoint/challengesV2/123" },
  });
  assert.equal(guard.active, false);
  assert.equal(detachedCalled, 1);
  assert.equal(sent.some((c) => c.method === "Fetch.disable"), true);
});

// ---------------------------------------------------------------------------
// 14. use_credential(extension_fill) with browser: "native" reports clearly when built-in Chromium is unavailable
// ---------------------------------------------------------------------------

test("use_credential(extension_fill) with browser: 'native' reports clearly when built-in Chromium is unavailable", async (t) => {
  const dir = tmp(t);
  const creds = new Credentials({ dir, ...plainVault() });
  const grants = new CredentialGrants({ file: join(dir, "grants.json") });
  const credId = await creds.save({
    name: "LinkedIn",
    kind: "login",
    website: "https://www.linkedin.com/login",
    username: "user@example.com",
    value: "secret-pw-1234",
  });
  const bot = { id: "bot-native-check", name: "Glory" };
  const chat = { id: "chat-native-check" };
  const run = { id: "run-native-check" };
  const task = { stopped: false, ended: false };
  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }),
    interactions: { request: async () => ({ action: "approve" }) },
  };

  for (const [connectedDevices, expectedPattern] of [
    [[{ id: "ext-1", name: "Chrome", connected: true, enabled: true }], /Could not match browser "native"/i],
    [[], /No connected browser or built-in Chromium is enabled/i],
  ]) {
    const fakeBrowserTools = {
      devices: () => connectedDevices,
      call: async () => ({ tabs: [] }),
      secureFill: async () => ({ filled: [], missing: [] }),
    };
    const secureInputs = new SecureInputs(fakeWs, performSecureUse, {
      credentials: () => creds,
      credentialGrants: grants,
      browserTools: () => fakeBrowserTools,
    });
    const useCred = secureInputs.tools(bot, chat, run, task).find((x) => x.name === "use_credential").handler;
    await assert.rejects(
      () =>
        useCred({
          credentialId: credId,
          operation: "extension_fill",
          destination: "https://www.linkedin.com/login",
          fields: [{ name: "password", source: "value" }],
          browser: "native",
        }),
      expectedPattern,
    );
  }
});
