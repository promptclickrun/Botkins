import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { MacTools } from "../desktop/mactools.mjs";
import { PhoneTools } from "../desktop/phonetools.mjs";
import { McpApps } from "../desktop/mcp-apps.mjs";
import { SecureInputs, OTP_HANDLE_RE, extractOtpFromMessage } from "../desktop/secure-input.mjs";
import {
  RecipientGrants,
  canonicalizeEmailRecipient,
  canonicalizeImessageRecipient,
  extractEmailSendTargets,
  extractImessageSendTargets,
  evaluateRecipientSendApproval,
} from "../desktop/recipient-grants.mjs";
import {
  evaluateComposioMultiExecuteScopes,
  evaluateToolScopeDecision,
  isToolVerifiedReadOnly,
  policyFor,
  sanitizeScopePolicyMap,
} from "../desktop/tool-policy.mjs";
import { createDeferralBridge } from "../desktop/tool-defer.mjs";
import { readWorkspace } from "../desktop/workspace-file.mjs";
import { authorize, defaultTeam, OWNER_DEVICE_ONLY } from "../desktop/link/team.mjs";
import { describeRequest as describeClaudeRequest } from "../desktop/providers/claude/index.mjs";
import { describeToolCall as describePiToolCall } from "../desktop/providers/pi/permissions.mjs";
import { describeRequest as describeCopilotRequest } from "../desktop/providers/copilot/permissions.mjs";
import { fakeClient } from "./fake-copilot.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-c14-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeWorkspace(t, { sqlite = false, recipientGrants = null, macTools = undefined, secureOpts = {} } = {}) {
  const dir = tempDir(t);
  const grants = recipientGrants ?? new RecipientGrants({ dir });
  const ws = new Workspace(dir, fakeClient().client, () => {}, {
    useSqlite: sqlite,
    recipientGrants: grants,
    ...(macTools !== undefined && { macTools }),
    ...secureOpts,
  });
  t.after(() => ws.close());
  const bot = ws.state.bots[0];
  return { dir, ws, bot, grants };
}

describe("Continuity 14 — Pillar 1: Per-Routine & Per-Space Connector Scopes", () => {
  it("persists routine and Space scopes in SQLite and JSON across restarts, strips extra fields, and cleans up on delete", async (t) => {
    // 1. SQLite persistence + cleanup
    const dir = tempDir(t);
    let ws = new Workspace(dir, fakeClient().client, () => {}, { useSqlite: true });
    const bot = ws.state.bots[0];
    const routineId = ws.panels.routines.create({ botId: bot.id, name: "Morning digest", prompt: "Check mail", cadence: { kind: "daily", time: "09:00" } });
    const spaceId = ws.spaces.create({ name: "Operations" });

    ws.setRoutineToolScope(routineId, "mac_mail", "read");
    ws.setRoutineToolScope(routineId, "browser", "off");
    ws.setSpaceToolScope(spaceId, "composio:gmail", "read");
    ws.setSpaceToolScope(spaceId, "mac_imessage", "off");

    assert.equal(ws.getRoutineToolScope(routineId).mac_mail.scope, "read");
    assert.equal(ws.getRoutineToolScope(routineId).browser.scope, "off");
    assert.equal(ws.getSpaceToolScope(spaceId)["composio:gmail"].scope, "read");

    ws.close();

    // Reopen SQLite workspace: scopes survive restart.
    ws = new Workspace(dir, fakeClient().client, () => {}, { useSqlite: true });
    t.after(() => ws.close());
    assert.equal(ws.getRoutineToolScope(routineId).mac_mail.scope, "read");
    assert.equal(ws.getRoutineToolScope(routineId).browser.scope, "off");
    assert.equal(ws.getSpaceToolScope(spaceId)["composio:gmail"].scope, "read");
    assert.equal(ws.getSpaceToolScope(spaceId).mac_imessage.scope, "off");

    // Verify SQLite scope_tool_policy holds only IDs, level, and timestamp (no personal text).
    const rows = ws.sqlite.db.prepare("SELECT * FROM scope_tool_policy").all();
    assert.equal(rows.length, 4);
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), ["level", "scope_id", "scope_kind", "target", "updated_at"]);
    }

    // Deleting routine and Space cleans up their scope rows.
    await ws.panels.routines.remove(routineId);
    assert.deepEqual(ws.getRoutineToolScope(routineId), {});
    ws.spaces.remove(spaceId);
    assert.deepEqual(ws.getSpaceToolScope(spaceId), {});
    assert.equal(ws.sqlite.db.prepare("SELECT COUNT(*) AS n FROM scope_tool_policy").get().n, 0);

    // 2. JSON persistence allowlist + sanitization (Spec §6.5, §9: no continuity text in scope records)
    const jsonDir = tempDir(t);
    const jsonFile = join(jsonDir, "workspace.json");
    const dirty = {
      version: 1,
      bots: [],
      chats: [],
      toolPolicies: {
        routines: {
          "r-1": {
            mac_mail: { scope: "read", updatedAt: 1700000000000, personalNote: "secret continuity text" },
            bogus_invalid_level: { scope: "admin", updatedAt: 1 },
          },
        },
        spaces: {
          "s-1": {
            browser: { scope: "off", updatedAt: 1700000000001, memorySnippet: "must not survive" },
          },
        },
      },
    };
    writeFileSync(jsonFile, JSON.stringify(dirty), "utf8");
    const loaded = readWorkspace(jsonFile);
    assert.deepEqual(loaded.toolPolicies.routines, {
      "r-1": { mac_mail: { scope: "read", updatedAt: 1700000000000 } },
    });
    assert.deepEqual(loaded.toolPolicies.spaces, {
      "s-1": { browser: { scope: "off", updatedAt: 1700000000001 } },
    });
    assert.equal(JSON.stringify(loaded).includes("secret continuity text"), false);
    assert.equal(JSON.stringify(loaded).includes("must not survive"), false);
    assert.deepEqual(sanitizeScopePolicyMap({ r: { mac_mail: { scope: "write", updatedAt: 5, extra: "drop" } } }), {
      r: { mac_mail: { scope: "write", updatedAt: 5 } },
    });
  });

  it("enforces strict narrowing only: routine or Space scope can never widen bot off, host off, backgroundSync deny, turnAccess, or turn-kind denials", (t) => {
    const { ws, bot } = makeWorkspace(t);
    const routineId = ws.panels.routines.create({ botId: bot.id, name: "Nightly check", prompt: "Scan", cadence: { kind: "daily", time: "09:00" } });
    const routineChat = ws.chat(routineId);
    const run = { id: "run-1", scheduleId: routineChat.schedules[0].id };
    const task = { stopped: false, run };

    // 1. Bot policy is off for browser -> routine setting browser = "write" MUST NOT widen.
    ws.setBotToolPolicy(bot.id, "browser", "off", { scope: "family" });
    ws.setRoutineToolScope(routineId, "browser", "write");
    assert.equal(policyFor(ws, bot, routineChat, run, task, "browser_snapshot"), "off");

    // 2. Host policy is off for wiki -> routine setting wiki = "write" MUST NOT widen.
    ws.setHostToolPolicy("wiki", "off");
    ws.setRoutineToolScope(routineId, "wiki", "write");
    assert.equal(policyFor(ws, bot, routineChat, run, task, "wiki_read"), "off");

    // 3. backgroundSync: "deny" for mac.mail -> routine setting mac_mail = "read" MUST NOT widen.
    ws.state.settings.backgroundSync = { mac: { mail: "deny", imessage: "allow" } };
    ws.setRoutineToolScope(routineId, "mac_mail", "read");
    assert.equal(
      policyFor(ws, bot, routineChat, run, task, "mail_read", {
        tool: { name: "mail_read", family: "mac", readOnly: true, sourceMeta: { connector: "mac_mail", readOnly: true } },
      }),
      "denied",
    );

    // 4. Turn-kind denials in routines (phone, payments, secureInputs) -> routine setting "write" MUST NOT widen.
    ws.setRoutineToolScope(routineId, "phone", "write");
    assert.equal(policyFor(ws, bot, routineChat, run, task, "phone_calendar_list"), "denied");
    assert.equal(policyFor(ws, bot, routineChat, run, task, "find_verification_code"), "denied");
    assert.equal(policyFor(ws, bot, routineChat, run, task, "payment_request"), "denied");

    // 5. Member role restriction (`turnAccess`) on a Space -> Space setting mcp = "write" MUST NOT widen.
    const spaceId = ws.spaces.create({ name: "Shared Space" });
    const memberChat = ws.chat(ws.createChat(bot.id, "Member chat"));
    memberChat.spaceId = spaceId;
    ws.setSpaceToolScope(spaceId, "mcp", "write");
    const origAccessForTurn = ws.accessForTurn?.bind(ws);
    ws.accessForTurn = () => ({ member: true, skills: false, mcp: false, plugins: false });
    assert.equal(policyFor(ws, bot, memberChat, { id: "r2" }, { stopped: false, author: { memberId: "m1" } }, "github__list_issues"), "denied");
    ws.accessForTurn = origAccessForTurn;
  });

  it("classifies read vs write fail-closed and checks every COMPOSIO_MULTI_EXECUTE_TOOL inner slug individually", (t) => {
    const { ws, bot } = makeWorkspace(t);
    const spaceId = ws.spaces.create({ name: "Read-Only Space" });
    const chat = ws.chat(ws.createChat(bot.id, "Space chat"));
    chat.spaceId = spaceId;
    const run = { id: "r1" };
    const task = { stopped: false, run };

    // Unknown / unannotated tools default to write (fail-closed).
    assert.equal(isToolVerifiedReadOnly("mystery_custom_tool"), false);
    assert.equal(isToolVerifiedReadOnly("github__list_issues", { name: "github__list_issues", family: "mcp:github" }), false);
    assert.equal(
      isToolVerifiedReadOnly("github__list_issues", {
        name: "github__list_issues",
        family: "mcp:github",
        annotations: { readOnlyHint: true },
      }),
      true,
    );
    assert.equal(
      isToolVerifiedReadOnly("github__delete_repo", {
        name: "github__delete_repo",
        family: "mcp:github",
        annotations: { readOnlyHint: true, destructiveHint: true },
      }),
      false,
    );

    // Space narrows mac_mail to "read": mail_read allowed, mail_send blocked!
    ws.setSpaceToolScope(spaceId, "mac_mail", "read");
    assert.equal(
      evaluateToolScopeDecision(ws, bot, chat, run, task, "mail_read", {
        tool: { name: "mail_read", family: "mac", readOnly: true, sourceMeta: { connector: "mac_mail", readOnly: true } },
      }).allowed,
      true,
    );
    assert.equal(
      evaluateToolScopeDecision(ws, bot, chat, run, task, "mail_send", {
        tool: { name: "mail_send", family: "mac", readOnly: false, sourceMeta: { connector: "mac_mail", readOnly: false } },
      }).allowed,
      false,
    );

    // Space narrows composio:gmail to "read": COMPOSIO_MULTI_EXECUTE_TOOL checks every inner slug individually.
    ws.setSpaceToolScope(spaceId, "composio:gmail", "read");
    const lookup = (slug) =>
      slug === "GMAIL_LIST_MESSAGES" ? { name: slug, annotations: { readOnlyHint: true } } : { name: slug };

    const readOnlyBatch = evaluateComposioMultiExecuteScopes(
      ws,
      bot,
      chat,
      run,
      task,
      { tools: [{ tool_slug: "GMAIL_LIST_MESSAGES", arguments: {} }] },
      { innerToolLookup: lookup },
    );
    assert.equal(readOnlyBatch.allowed, true);

    const mixedBatch = evaluateComposioMultiExecuteScopes(
      ws,
      bot,
      chat,
      run,
      task,
      {
        tools: [
          { tool_slug: "GMAIL_LIST_MESSAGES", arguments: {} },
          { tool_slug: "GMAIL_SEND_EMAIL", arguments: { to: "a@example.com" } },
        ],
      },
      { innerToolLookup: lookup },
    );
    assert.equal(mixedBatch.allowed, false);
    assert.equal(mixedBatch.blocked.length, 1);
    assert.equal(mixedBatch.blocked[0].slug, "GMAIL_SEND_EMAIL");

    // Unannotated inner slug fails closed under read!
    const unknownBatch = evaluateComposioMultiExecuteScopes(
      ws,
      bot,
      chat,
      run,
      task,
      { tools: [{ tool_slug: "GMAIL_MYSTERY_OP", arguments: {} }] },
      { innerToolLookup: () => null },
    );
    assert.equal(unknownBatch.allowed, false);
  });

  it("enforces scopes at dispatch time across direct handlers, tool_call, mactools, phonetools, and panel-linked Space runs", async (t) => {
    let execCalls = 0;
    const { ws, bot } = makeWorkspace(t, {
      macTools: {
        platform: "darwin",
        exec: async () => {
          execCalls++;
          return { stdout: JSON.stringify({ ok: true }), stderr: "" };
        },
        which: () => "/usr/local/bin/imsg",
      },
    });
    ws.state.settings.macTools = { imessage: "interact", mail: "interact" };

    const spaceId = ws.spaces.create({ name: "Briefings" });
    const panel = { id: "panel-brief", spaceId, title: "Morning Brief" };
    ws.state.panels = [panel];
    const chat = ws.chat(ws.createChat(bot.id, "Panel chat"));
    chat.aboutPanelId = panel.id;
    const run = { id: "run-panel", status: "Working" };
    const task = { stopped: false, run };
    ws.active.set(chat.id, task);

    // Initially Space has no scope -> build tools while allowed.
    const macToolsList = ws.mac.tools(bot, chat, run, task);
    const mailSendTool = macToolsList.find((x) => x.name === "mail_send");
    const mailReadTool = macToolsList.find((x) => x.name === "mail_read");
    assert.ok(mailSendTool);
    assert.equal(mailSendTool.readOnly, false);
    assert.equal(mailSendTool.sourceMeta.readOnly, false);
    assert.equal(mailReadTool.readOnly, true);

    // Narrow Space mac_mail to "read" AFTER tools were assembled -> invoking mail_send MUST fail at dispatch!
    ws.setSpaceToolScope(spaceId, "mac_mail", "read");
    await assert.rejects(
      () => mailSendTool.handler({ to: "alex@example.com", subject: "Hi", body: "Hello" }),
      /Read only|not allowed/i,
    );
    assert.equal(execCalls, 0);

    // Deferred tool_call dispatch ALSO enforces Space scope!
    const deferTools = createDeferralBridge({
      ws,
      bot,
      chat,
      run,
      task,
      deferredTools: [mailSendTool],
      activeTools: [],
    });
    const toolCall = deferTools.find((x) => x.name === "tool_call");
    await assert.rejects(
      () => toolCall.handler({ name: "mail_send", args: { to: "alex@example.com", subject: "Hi", body: "Hello" } }),
      /not allowed in this turn \(off\)/i,
    );
    assert.equal(execCalls, 0);

    // PhoneTools dispatch enforcement under Space `phone_calendar: "read"`
    let phoneCalls = 0;
    const phone = new PhoneTools(ws, () => ({
      tools: () => [
        { name: "phone_calendar_list", source: "calendar", description: "List events", parameters: { type: "object", properties: {} }, readOnly: true },
        { name: "phone_calendar_create", source: "calendar", description: "Create event", parameters: { type: "object", properties: {} }, readOnly: false },
      ],
      call: async () => {
        phoneCalls++;
        return { ok: true };
      },
    }));
    const pTools = phone.tools(bot, chat, run, task);
    const calCreate = pTools.find((x) => x.name === "phone_calendar_create");
    const calList = pTools.find((x) => x.name === "phone_calendar_list");
    ws.setSpaceToolScope(spaceId, "phone_calendar", "read");
    await assert.rejects(() => calCreate.handler({}), /Read only|not allowed/i);
    assert.equal(phoneCalls, 0);
    await calList.handler({});
    assert.equal(phoneCalls, 1);
  });
});

describe("Continuity 14 — Pillar 2: Per-Recipient Standing Approvals", () => {
  it("stores grants in 0600 recipient-grants.json, fails closed on corrupt JSON, and never logs message content in audit", (t) => {
    const dir = tempDir(t);
    const store = new RecipientGrants({ dir });

    // Canonicalization & rejection of wildcards, domains, display names, non-E.164
    assert.equal(canonicalizeEmailRecipient("Alice@Example.COM"), "alice@example.com");
    assert.equal(canonicalizeEmailRecipient("*@example.com"), null);
    assert.equal(canonicalizeEmailRecipient("@example.com"), null);
    assert.equal(canonicalizeEmailRecipient("Alice Smith"), null);
    assert.equal(canonicalizeImessageRecipient("+1 (555) 010-0199"), "+15550100199");
    assert.equal(canonicalizeImessageRecipient("Alice@iCloud.com"), "alice@icloud.com");
    assert.equal(canonicalizeImessageRecipient("555-010-0199"), null);
    assert.equal(canonicalizeImessageRecipient("Mom"), null);
    assert.equal(canonicalizeImessageRecipient("*"), null);

    assert.throws(() => store.set({ botId: "b1", channel: "email", connector: "mac_mail", recipient: "*@example.com" }));
    assert.throws(() => store.set({ botId: "b1", channel: "imessage", connector: "mac_imessage", recipient: "Mom" }));

    const saved = store.set({
      botId: "b1",
      botName: "Pip",
      channel: "email",
      connector: "mac_mail",
      recipient: "Alice@Example.COM",
    });
    assert.equal(saved.recipient, "alice@example.com");

    if (process.platform !== "win32") {
      const mode = statSync(store.file).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Channel/connector/bot isolation
    assert.ok(store.find({ botId: "b1", channel: "email", connector: "mac_mail", recipient: "alice@example.com" }));
    assert.equal(store.find({ botId: "b1", channel: "imessage", connector: "mac_imessage", recipient: "alice@example.com" }), null);
    assert.equal(store.find({ botId: "b1", channel: "email", connector: "composio:gmail", recipient: "alice@example.com" }), null);
    assert.equal(store.find({ botId: "b2", channel: "email", connector: "mac_mail", recipient: "alice@example.com" }), null);

    // Reload survives restart
    const reloaded = new RecipientGrants({ dir });
    assert.equal(reloaded.list().length, 1);
    assert.equal(reloaded.audit()[0].outcome, "granted");
    assert.equal("body" in reloaded.audit()[0], false);
    assert.equal("subject" in reloaded.audit()[0], false);

    // Fail-closed on corrupt JSON
    writeFileSync(store.file, "{not valid json", "utf8");
    const corrupt = new RecipientGrants({ dir });
    assert.equal(corrupt.isCorrupt(), true);
    assert.deepEqual(corrupt.list(), []);
    assert.equal(corrupt.checkAll({ botId: "b1", channel: "email", connector: "mac_mail", recipients: ["alice@example.com"] }).allowed, false);
  });

  it("enforces exact single/multi-recipient email matching, 1:1 vs group iMessage rules, owner-private chats, and immediate revocation", async (t) => {
    const { ws, bot, grants } = makeWorkspace(t);
    const chat = ws.chat(ws.createChat(bot.id, "Owner DM"));
    const run = { id: "run-rcpt", status: "Working" };
    const task = { stopped: false, run };
    ws.active.set(chat.id, task);

    // Track approval prompts raised by evaluateRecipientSendApproval
    const prompts = [];
    let nextAction = "remember";
    ws.interactions.request = async (_c, _t, payload) => {
      prompts.push(payload);
      return { action: nextAction };
    };

    // 1. Unknown single email recipient prompts with recipientGrant: true; clicking "remember" saves grant!
    const first = await evaluateRecipientSendApproval({
      ws,
      bot,
      chat,
      run,
      task,
      channel: "email",
      connector: "mac_mail",
      args: { to: "Taylor@Example.com", subject: "Private subject", body: "Confidential body text" },
      title: "Send email?",
      label: "Mail / mail_send",
    });
    assert.equal(first.allow, true);
    assert.equal(first.granted, true);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].recipientGrant, true);
    assert.equal(prompts[0].recipient, "taylor@example.com");

    // 2. Subsequent email to same exact recipient auto-approves without prompting!
    const second = await evaluateRecipientSendApproval({
      ws,
      bot,
      chat,
      run,
      task,
      channel: "email",
      connector: "mac_mail",
      args: { to: "taylor@example.com", subject: "Follow-up", body: "More body text" },
      title: "Send email?",
      label: "Mail / mail_send",
    });
    assert.equal(second.allow, true);
    assert.equal(second.standing, true);
    assert.equal(prompts.length, 1);

    // 3. Adding an unknown CC or BCC recipient MUST prompt (and does NOT offer recipientGrant)!
    nextAction = "deny";
    const withUnknownCc = await evaluateRecipientSendApproval({
      ws,
      bot,
      chat,
      run,
      task,
      channel: "email",
      connector: "mac_mail",
      args: { to: "taylor@example.com", cc: "stranger@example.com", subject: "Hi", body: "Body" },
      title: "Send email?",
      label: "Mail / mail_send",
    });
    assert.equal(withUnknownCc.allow, false);
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].recipientGrant, undefined);

    // 4. Shared chat with an invited member MUST NOT use standing recipient grant!
    ws.peopleOf = () => ({ owner: "owner-1", invited: ["member-2"] });
    const sharedTry = await evaluateRecipientSendApproval({
      ws,
      bot,
      chat,
      run,
      task,
      channel: "email",
      connector: "mac_mail",
      args: { to: "taylor@example.com", subject: "Hi", body: "Body" },
      title: "Send email?",
      label: "Mail / mail_send",
    });
    assert.equal(sharedTry.allow, false);
    assert.equal(prompts.length, 3);
    assert.equal(prompts[2].recipientGrant, undefined);
    ws.peopleOf = undefined;

    // 5. Revoking the standing grant takes immediate effect!
    const grantId = grants.list()[0].id;
    assert.equal(grants.revoke(grantId), true);
    const afterRevoke = await evaluateRecipientSendApproval({
      ws,
      bot,
      chat,
      run,
      task,
      channel: "email",
      connector: "mac_mail",
      args: { to: "taylor@example.com", subject: "Hi", body: "Body" },
      title: "Send email?",
      label: "Mail / mail_send",
    });
    assert.equal(afterRevoke.allow, false);
    assert.equal(prompts.length, 4);

    // 6. iMessage group chat and unresolved chat_id ALWAYS ask and never offer standing grant!
    assert.equal(extractImessageSendTargets({ chat_id: 42 }).valid, false);
    assert.equal(
      extractImessageSendTargets({ chat_id: 42 }, { resolvedChat: { id: 42, is_group: true, participants: ["+15550100111", "+15550100222"] } }).valid,
      false,
    );
    assert.deepEqual(
      extractImessageSendTargets({ chat_id: 42 }, { resolvedChat: { id: 42, is_group: false, participants: ["+1 (555) 010-0111"] } }).recipients,
      ["+15550100111"],
    );

    // Audit file contains ZERO message bodies or subjects!
    const diskText = readFileSync(grants.file, "utf8");
    assert.equal(diskText.includes("Confidential body text"), false);
    assert.equal(diskText.includes("Private subject"), false);
  });

  it("extractEmailSendTargets handles Composio Gmail/Outlook fields and fails closed on invalid entries", () => {
    const ok = extractEmailSendTargets(
      { recipient_email: "Alex <Alex@Example.com>", cc: ["sam@example.com"], bcc: "pat@example.com" },
      { allowAngleBracket: true },
    );
    assert.equal(ok.valid, true);
    assert.deepEqual(ok.recipients, ["alex@example.com", "sam@example.com", "pat@example.com"]);

    const bad = extractEmailSendTargets(
      { to: "alex@example.com", bcc: "*@example.com" },
      { allowAngleBracket: true },
    );
    assert.equal(bad.valid, false);

    // Round 1 Fix 4: extended email recipient keys + fail closed on unknown recipient-like keys
    const extended = extractEmailSendTargets(
      {
        to_email: "one@example.com",
        to_emails: ["two@example.com"],
        cc_email: "three@example.com",
        cc_emails: ["four@example.com"],
        bcc_email: "five@example.com",
        bcc_emails: ["six@example.com"],
        toRecipients: [{ emailAddress: { address: "seven@example.com" } }],
        ccRecipients: ["eight@example.com"],
        bccRecipients: ["nine@example.com"],
        additional_recipients: ["ten@example.com"],
      },
      { allowAngleBracket: true },
    );
    assert.equal(extended.valid, true);
    assert.equal(extended.recipients.length, 10);

    const unknownKey = extractEmailSendTargets(
      { to: "one@example.com", hidden_bcc_list: ["spy@example.com"] },
      { allowAngleBracket: true },
    );
    assert.equal(unknownKey.valid, false);
  });

  it("Round 1 regressions: nested/empty COMPOSIO_MULTI_EXECUTE_TOOL, MCP mustRouteServer, provider toolArgs + no double prompt, scope-before-approval, and OTP resolvedTarget", async (t) => {
    // 1. Fix 4: Nested COMPOSIO_MULTI_EXECUTE_TOOL and missing/empty tools array fail closed under narrowing scope.
    const { ws, bot, grants } = makeWorkspace(t, {
      macTools: {
        platform: "darwin",
        osascript: async () => ({ code: 0, stdout: JSON.stringify({ sent: true }), stderr: "" }),
        which: () => "/usr/local/bin/imsg",
      },
    });
    ws.state.settings.macTools = { imessage: "interact", mail: "interact" };
    const spaceId = ws.spaces.create({ name: "Regression Space" });
    const chat = ws.chat(ws.createChat(bot.id, "Regression chat"));
    chat.spaceId = spaceId;
    const run = { id: "run-reg", status: "Working" };
    const task = { stopped: false, run };
    ws.active.set(chat.id, task);

    ws.setSpaceToolScope(spaceId, "composio", "read");
    const nested = evaluateComposioMultiExecuteScopes(ws, bot, chat, run, task, {
      tools: [{ tool_slug: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [] } }],
    });
    assert.equal(nested.allowed, false);
    assert.match(nested.blocked[0].reason, /Nested COMPOSIO_MULTI_EXECUTE_TOOL/i);

    assert.equal(evaluateComposioMultiExecuteScopes(ws, bot, chat, run, task, {}).allowed, false);
    assert.equal(evaluateComposioMultiExecuteScopes(ws, bot, chat, run, task, { tools: [] }).allowed, false);
    assert.equal(evaluateComposioMultiExecuteScopes(ws, bot, chat, run, task, { tools: "not-an-array" }).allowed, false);

    // 2. Fix 3: Claude, Pi, and Copilot permission descriptors propagate toolArgs.
    const mailInput = { to: "sam@example.com", subject: "Hi", body: "Hello" };
    assert.deepEqual(describeClaudeRequest("mcp__botkins__mail_send", mailInput).toolArgs, mailInput);
    assert.deepEqual(describePiToolCall({ input: mailInput }, { name: "mail_send" }).toolArgs, mailInput);
    assert.deepEqual(describeCopilotRequest({ kind: "custom-tool", toolName: "mail_send", toolArgs: mailInput }).toolArgs, mailInput);

    // 3. Fix 3: interactions.permission checks readOnlyWorker and connector scopes BEFORE prompting or logging audit.
    let promptCount = 0;
    ws.interactions.request = async () => {
      promptCount++;
      return { action: "approve" };
    };
    const auditBefore = grants.audit().length;
    // Space narrows mac_mail to read -> interactions.permission MUST deny without prompting or auditing.
    ws.setSpaceToolScope(spaceId, "mac_mail", "read");
    const scopeDenied = await ws.interactions.permission(chat, task, {
      kind: "custom-tool",
      toolName: "mail_send",
      toolArgs: mailInput,
      readOnly: false,
    });
    assert.equal(scopeDenied.allow, false);
    assert.equal(promptCount, 0);
    assert.equal(grants.audit().length, auditBefore);

    // readOnlyWorker chat denies before recipient approval even when scope is inherit!
    ws.setSpaceToolScope(spaceId, "mac_mail", "inherit");
    chat.readOnlyWorker = true;
    const roDenied = await ws.interactions.permission(chat, task, {
      kind: "custom-tool",
      toolName: "mail_send",
      toolArgs: mailInput,
      readOnly: false,
    });
    assert.equal(roDenied.allow, false);
    assert.equal(promptCount, 0);
    chat.readOnlyWorker = false;

    // 4. Fix 3: interactions.permission + mactools handler with differently ordered object keys does NOT double-prompt.
    const approved = await ws.interactions.permission(chat, task, {
      kind: "custom-tool",
      toolName: "mail_send",
      toolArgs: { body: "Hello", to: "sam@example.com", subject: "Hi" },
      readOnly: false,
    });
    assert.equal(approved.allow, true);
    assert.equal(promptCount, 1);
    const macToolsList = ws.mac.tools(bot, chat, run, task);
    const mailSendTool = macToolsList.find((x) => x.name === "mail_send");
    await mailSendTool.handler({ to: "sam@example.com", subject: "Hi", body: "Hello" });
    assert.equal(promptCount, 1, "mactools handler must not prompt a second time after harness permission");

    // 5. Fix 2: mcpApps.prepare honors mustRouteServer even when routeAll is false and wanted() is false.
    ws.integrations.saveServer({ name: "github", type: "http", url: "https://mcp.example/gh", enabled: true });
    const fakeServer = ws.integrations.servers.find((s) => s.name === "github");
    assert.ok(fakeServer);
    const apps = new McpApps(ws);
    apps.catalog.replace(apps.identity(fakeServer), [
      { name: "list_issues", description: "Read issues", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } },
      { name: "create_issue", description: "Create issue", inputSchema: { type: "object", properties: {} } },
    ]);
    const routed = await apps.prepare(bot, { routeAll: false, mustRouteServer: (s) => s.name === "github" });
    assert.equal(routed.has("github"), true, "scoped server must route through mcpApps even when routeAll is false");
    // Passing `{ tool }` to policyFor preserves read-only MCP tool under `read` scope and hides write tool.
    ws.setSpaceToolScope(spaceId, "mcp:github", "read");
    const mcpTools = apps.tools(bot, chat, run, task, routed).filter((tool) => {
      const dec = ws.policyFor(bot, chat, run, task, tool.name, { tool, family: tool.family });
      return dec === "always" || dec === "deferred";
    });
    assert.deepEqual(mcpTools.map((x) => x.name), ["github__list_issues"]);

    // 6. Fix 1: OTP fill preserves resolved extension target and works on headless hosts with pageUnavailable set.
    const filledPlans = [];
    const now = Date.now();
    const headlessOtp = new SecureInputs(
      ws,
      async (plan, values) => {
        filledPlans.push({ plan, values: { ...values } });
        return { filled: 1 };
      },
      {
        pageUnavailable: "No built-in browser on headless host.",
        otpSources: async () => [
          { source: "mac_mail", sender: "security@acme.example", text: "Your Acme verification code is 615243.", receivedAt: now - 5000 },
        ],
        browserTools: {
          devices: () => [{ id: "ext-9", name: "Chrome Extension", kind: "extension", connected: true, enabled: true }],
          call: async (name) => {
            if (name === "browser_tabs") {
              return { tabs: [{ id: 42, url: "https://checkout.acme.example/otp", active: true }] };
            }
            return {};
          },
        },
      },
    );
    const otpTools = headlessOtp.tools(bot, chat, run, task);
    const fOtp = otpTools.find((x) => x.name === "find_verification_code");
    const uOtp = otpTools.find((x) => x.name === "use_verification_code");
    const foundOtp = JSON.parse(await fOtp.handler({ url: "https://checkout.acme.example/otp" }));
    assert.equal(foundOtp.found, true);
    await uOtp.handler({ handle: foundOtp.handle, url: "https://checkout.acme.example/otp" });
    assert.equal(filledPlans.length, 1);
    assert.equal(filledPlans[0].plan.extension?.deviceId, "ext-9");
    assert.equal(filledPlans[0].plan.extension?.tabId, 42);
    assert.equal(filledPlans[0].values.code, "615243");

    // Without any connected browser on a headless host, pageUnavailable is thrown cleanly.
    const noBrowserOtp = new SecureInputs(
      ws,
      async () => ({ filled: 1 }),
      {
        pageUnavailable: "No built-in browser on headless host.",
        otpSources: async () => [
          { source: "mac_mail", sender: "security@acme.example", text: "Your Acme verification code is 615243.", receivedAt: now - 5000 },
        ],
        browserTools: { devices: () => [], call: async () => ({ tabs: [] }) },
      },
    );
    const nbTools = noBrowserOtp.tools(bot, chat, run, task);
    const nbFound = JSON.parse(await nbTools.find((x) => x.name === "find_verification_code").handler({ url: "https://checkout.acme.example/otp" }));
    await assert.rejects(
      () => nbTools.find((x) => x.name === "use_verification_code").handler({ handle: nbFound.handle }),
      /No built-in browser on headless host/i,
    );
  });
});

describe("Continuity 14 — Pillar 3: Protected OTP Handles ([credential:<uuid>])", () => {
  it("extracts recent origin-matched OTPs strictly and refuses stale codes, unrelated sites, password resets, and magic links", () => {
    const now = Date.now();
    const ok = extractOtpFromMessage(
      {
        source: "mac_imessage",
        sender: "Acme Checkout",
        text: "Your Acme verification code is 482-913. Expires in 5 minutes.",
        receivedAt: now - 30_000,
      },
      { origin: "https://checkout.acme.example", now },
    );
    assert.ok(ok);
    assert.equal(ok.code, "482913");

    // Stale code outside window
    assert.equal(
      extractOtpFromMessage(
        { source: "mac_mail", sender: "security@acme.example", text: "Your Acme code is 482913", receivedAt: now - 25 * 60_000 },
        { origin: "https://checkout.acme.example", windowMs: 10 * 60_000, now },
      ),
      null,
    );

    // Unrelated origin
    assert.equal(
      extractOtpFromMessage(
        { source: "mac_mail", sender: "security@otherbank.example", text: "Your OtherBank verification code is 991122", receivedAt: now - 10_000 },
        { origin: "https://checkout.acme.example", now },
      ),
      null,
    );

    // Password-reset link refused even if digits exist
    assert.equal(
      extractOtpFromMessage(
        {
          source: "mac_mail",
          sender: "security@acme.example",
          text: "Reset your password at https://acme.example/reset-password?t=123456. Code: 482913",
          receivedAt: now - 10_000,
        },
        { origin: "https://checkout.acme.example", now },
      ),
      null,
    );

    // Magic sign-in link refused
    assert.equal(
      extractOtpFromMessage(
        {
          source: "mac_mail",
          sender: "security@acme.example",
          text: "Click here to sign in with your magic link: https://acme.example/auth/magic?token=abc",
          receivedAt: now - 10_000,
        },
        { origin: "https://checkout.acme.example", now },
      ),
      null,
    );
  });

  it("keeps OTP digits out of tool outputs/transcripts/disk, pins origin, requires one-tap approval, wipes single-use, and verifies paymentHandle", async (t) => {
    const filledCalls = [];
    const now = Date.now();
    const secretDigits = "739418";

    const dir = tempDir(t);
    const ws = new Workspace(dir, fakeClient().client, () => {}, {
      useSqlite: true,
      secureUse: async (plan, values) => {
        filledCalls.push({ plan, values: { ...values } });
        return { filled: 1 };
      },
      otpSources: async () => [
        {
          source: "mac_imessage",
          sender: "Acme Shop",
          text: `Your Acme verification code is ${secretDigits}. Do not share.`,
          receivedAt: now - 15_000,
        },
      ],
      browserTools: {
        available: () => true,
        list: async () => [{ deviceId: "ext-1", tabs: [{ tabId: 7, url: "https://checkout.acme.example/verify" }] }],
        resolveTarget: async () => ({
          deviceId: "ext-1",
          tabId: 7,
          url: "https://checkout.acme.example/verify",
          origin: "https://checkout.acme.example",
        }),
      },
    });
    t.after(() => ws.close());
    const bot = ws.state.bots[0];
    const chat = ws.chat(ws.createChat(bot.id, "Checkout chat"));
    const run = { id: "run-otp", status: "Working" };
    const task = { stopped: false, run };
    ws.active.set(chat.id, task);

    // Capture approval prompts
    const prompts = [];
    ws.interactions.request = async (_c, _t, payload) => {
      prompts.push(payload);
      return { action: "approve" };
    };

    const tools = ws.secureInputs.tools(bot, chat, run, task);
    const findOtp = tools.find((x) => x.name === "find_verification_code");
    const useOtp = tools.find((x) => x.name === "use_verification_code");
    assert.ok(findOtp && useOtp);

    // 1. Space scope `mac_imessage: "off"` blocks reading iMessage OTP source!
    const spaceId = ws.spaces.create({ name: "Locked Space" });
    chat.spaceId = spaceId;
    ws.setSpaceToolScope(spaceId, "mac_imessage", "off");
    const blockedRes = JSON.parse(await findOtp.handler({ url: "https://checkout.acme.example/verify" }));
    assert.equal(blockedRes.found, false);
    ws.setSpaceToolScope(spaceId, "mac_imessage", "read");

    // 2. Lookup returns opaque [credential:<uuid>] handle and ZERO digits!
    const rawFound = await findOtp.handler({ url: "https://checkout.acme.example/verify" });
    assert.equal(rawFound.includes(secretDigits), false);
    const found = JSON.parse(rawFound);
    assert.equal(found.found, true);
    assert.match(found.handle, OTP_HANDLE_RE);
    assert.equal(found.origin, "https://checkout.acme.example");
    assert.equal(found.source, "mac_imessage");

    // 3. listOtpHandles() shows safe metadata ONLY (zero digits) and workspace.scrubOutput scrubs the digits!
    const listed = ws.secureInputs.listOtpHandles();
    assert.equal(listed.length, 1);
    assert.equal(JSON.stringify(listed).includes(secretDigits), false);
    assert.equal(ws.scrubOutput(`Page echoed ${secretDigits} in DOM`).includes(secretDigits), false);

    // 4. Using handle on a mismatched origin MUST fail before prompting!
    await assert.rejects(
      () => useOtp.handler({ handle: found.handle, url: "https://evil.example/steal" }),
      /pinned to https:\/\/checkout\.acme\.example/i,
    );
    assert.equal(prompts.length, 0);

    // 5. Using handle on the pinned origin prompts one-tap (otpGrant: true, remember: null) and fills once!
    const rawFill = await useOtp.handler({ handle: found.handle, url: "https://checkout.acme.example/verify" });
    assert.equal(rawFill.includes(secretDigits), false);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].otpGrant, true);
    assert.equal(prompts[0].remember, null);
    assert.equal(filledCalls.length, 1);
    assert.equal(filledCalls[0].values.code, secretDigits);

    // 6. Single-use wipe: handle is gone immediately and replay fails!
    assert.equal(ws.secureInputs.listOtpHandles().length, 0);
    await assert.rejects(() => useOtp.handler({ handle: found.handle }), /Unknown or already-used/i);

    // 7. Rejects OTP tools in routines and shared chats!
    const routineId = ws.panels.routines.create({ botId: bot.id, name: "Scheduled", prompt: "Hi", cadence: { kind: "daily", time: "09:00" } });
    const rChat = ws.chat(routineId);
    const rTools = ws.secureInputs.tools(bot, rChat, { id: "r-unattended", scheduleId: rChat.schedules[0].id }, { stopped: false, unattended: true });
    assert.equal(rTools.some((x) => x.name === "find_verification_code" || x.name === "use_verification_code"), false);

    // 8. Verify interoperability with agent-payments verifyCheckoutHandle (rejects mismatched origin/chat)!
    const origVerify = ws.agentPayments.verifyCheckoutHandle.bind(ws.agentPayments);
    ws.agentPayments.verifyCheckoutHandle = (handle, ctx) => {
      if (handle === "pay_mismatch") throw new Error("Payment handle is pinned to https://other.example, not " + ctx.origin);
      if (handle === "pay_ok") return { handle, origin: ctx.origin, tabId: 7, browserDeviceId: "ext-1", status: "filled" };
      return origVerify(handle, ctx);
    };
    await assert.rejects(
      () => findOtp.handler({ url: "https://checkout.acme.example/verify", paymentHandle: "pay_mismatch" }),
      /pinned to https:\/\/other\.example/i,
    );
    const withPay = JSON.parse(await findOtp.handler({ url: "https://checkout.acme.example/verify", paymentHandle: "pay_ok" }));
    assert.equal(withPay.found, true);
    assert.equal(withPay.paymentHandle, "pay_ok");

    // Manual revoke wipes immediately.
    const handleId = ws.secureInputs.listOtpHandles()[0].id;
    assert.equal(ws.secureInputs.revokeOtpHandle(handleId), true);
    assert.equal(ws.secureInputs.listOtpHandles().length, 0);

    // `use_credential` also accepts `[credential:<uuid>]` for page_fill (and refuses non-browser operations).
    const credTools = ws.secureInputs.tools(bot, chat, run, task, { catalog: true });
    const useCred = credTools.find((x) => x.name === "use_credential");
    const secondFound = JSON.parse(await findOtp.handler({ url: "https://checkout.acme.example/verify" }));
    assert.equal(secondFound.found, true);
    await assert.rejects(
      () => useCred.handler({ credentialId: secondFound.handle, operation: "env_exec" }),
      /only be used with browser page_fill/i,
    );
    const viaUseCred = await useCred.handler({
      credentialId: secondFound.handle,
      operation: "page_fill",
      destination: "https://checkout.acme.example/verify",
    });
    assert.equal(viaUseCred.includes(secretDigits), false);
    assert.equal(filledCalls.length, 2);
    assert.equal(ws.secureInputs.listOtpHandles().length, 0);

    // Confirm digits NEVER hit SQLite workspace DB!
    const dbBytes = readFileSync(join(dir, "workspace.db"));
    assert.equal(dbBytes.includes(Buffer.from(secretDigits)), false);
  });
});

describe("Continuity 14 — Pillar 4: Owner-Device-Only ACLs, Gadget Guards & Permissions Overview", () => {
  it("enforces owner-device-only on all new recipient/OTP/permissions RPCs and refuses gadget standing-grant promotion", (t) => {
    const team = defaultTeam();
    const ownerPhone = { kind: "owner" };
    const member = { kind: "member", memberId: "m1" };

    const protectedCalls = [
      "permissionsOverview",
      "routineToolScopes",
      "setRoutineToolScope",
      "spaceToolScopes",
      "setSpaceToolScope",
      "link.recipients.grants",
      "link.recipients.setGrant",
      "link.recipients.revokeGrant",
      "link.recipients.audit",
      "link.otp.list",
      "link.otp.revoke",
    ];

    for (const method of protectedCalls) {
      assert.equal(OWNER_DEVICE_ONLY.has(method), true, `${method} must be OWNER_DEVICE_ONLY`);
      assert.equal(authorize(ownerPhone, team, method, [], {}), "", `owner phone allowed for ${method}`);
      assert.match(authorize(ownerPhone, team, method, [], { gadget: true }), /phone or computer/i, `gadget refused for ${method}`);
      assert.ok(authorize(member, team, method, [], {}), `member refused for ${method}`);
    }

    // Gadget may approve once, never promote recipientGrant or otpGrant to "remember"
    const lookups = {
      gadget: true,
      request: (id) =>
        id === "req-rcpt"
          ? { id, recipientGrant: true }
          : id === "req-otp"
            ? { id, otpGrant: true }
            : null,
    };
    assert.match(authorize(ownerPhone, team, "respond", ["req-rcpt", { action: "remember" }], lookups), /Approve this once/i);
    assert.equal(authorize(ownerPhone, team, "respond", ["req-rcpt", { action: "approve" }], lookups), "");
    assert.match(authorize(ownerPhone, team, "respond", ["req-otp", { action: "remember" }], lookups), /Approve this once/i);

    // Overview counts & narrowing caps
    const { ws, bot, grants } = makeWorkspace(t);
    const routineId = ws.panels.routines.create({ botId: bot.id, name: "Sync", prompt: "Check", cadence: { kind: "daily", time: "09:00" } });
    ws.setBotToolPolicy(bot.id, "browser", "off", { scope: "family" });
    const spaceId = ws.spaces.create({ name: "Focus" });
    ws.setSpaceToolScope(spaceId, "mac_mail", "read");
    grants.set({ botId: bot.id, botName: bot.name, channel: "email", connector: "mac_mail", recipient: "pat@example.com" });

    const overview = ws.permissionsOverview();
    assert.equal(overview.bots.count, ws.state.bots.length);
    assert.equal(overview.routines.count, 1);
    assert.equal(overview.spaces.scopedCount, 1);
    assert.equal(overview.recipients.count, 1);
    assert.equal(overview.codes.count, 0);

    const detail = ws.routineToolScopes(routineId);
    const browserConn = detail.connectors.find((c) => c.id === "browser");
    assert.equal(browserConn.maxLevel, "off");
  });
});
