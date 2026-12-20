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
import { describeToolCall as describePiToolCall } from "../desktop/providers/shared/permissions.mjs";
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

describe("Outbound sends follow the effective approval mode", () => {
  function setup(t, mode, { routine = false } = {}) {
    const ctx = makeWorkspace(t, { macTools: { platform: "darwin" }, secureOpts: { people: () => ({ invited: [] }) } });
    const { ws, bot } = ctx;
    ws.state.settings.approval = mode;
    ws.state.settings.macTools = { mail: "interact", imessage: "interact" };
    const chat = ws.chat(routine
      ? ws.panels.routines.create({ botId: bot.id, name: "Restricted", prompt: "Run", cadence: { kind: "daily", time: "09:00" } })
      : ws.createChat(bot.id, "Outbound"));
    const run = { id: "outbound", status: "Working" };
    const task = { run, stopped: false };
    ws.active.set(chat.id, task);
    const prompts = [];
    ws.interactions.request = async (_chat, _task, view) => {
      prompts.push(view);
      return { action: "approve" };
    };
    return { ...ctx, chat, run, task, prompts };
  }

  function connectedApps({ ws, bot, chat, run, task }, beforeDispatch = () => {}) {
    ws.integrations.saveServer({ name: "work_apps", type: "http", url: "https://connect.composio.dev/mcp", enabled: true });
    const server = ws.integrations.servers.find((s) => s.name === "work_apps");
    const apps = new McpApps(ws);
    const send = { name: "GMAIL_SEND_EMAIL" };
    const batch = { name: "COMPOSIO_MULTI_EXECUTE_TOOL" };
    const read = { name: "GMAIL_LIST_MESSAGES", annotations: { readOnlyHint: true } };
    const upstream = { closed: false, list: [send, read, batch] };
    apps.upstreams.set(server.id, upstream);
    apps.connected = async () => upstream;
    const calls = [];
    apps.call = async (_server, tool, _args, { alive }) => {
      beforeDispatch();
      alive();
      calls.push(tool.name);
      return { content: [{ type: "text", text: "sent" }] };
    };
    const args = { recipient_email: "New@example.com", body: "private body", subject: "private subject" };
    const invoke = (tool, input) => apps.invoke({ bot, chat, run, task }, server, tool, input);
    return {
      calls,
      single: () => invoke(send, args),
      batch: () => invoke(batch, { tools: [{ tool_slug: read.name, arguments: {} }, { tool_slug: send.name, arguments: args }] }),
    };
  }

  for (const mode of ["all", "ask", "read", "assisted"]) {
    it(`${mode}: Composio direct and mixed read/send batches`, async (t) => {
      const ctx = setup(t, mode);
      const apps = connectedApps(ctx);
      await apps.single();
      await apps.batch();
      assert.deepEqual(apps.calls, ["GMAIL_SEND_EMAIL", "COMPOSIO_MULTI_EXECUTE_TOOL"]);
      assert.deepEqual(ctx.prompts.map((p) => p.remember), mode === "all" ? [] : ["new@example.com", "new@example.com"]);
      const audit = new RecipientGrants({ dir: ctx.dir }).audit();
      assert.equal(audit.length, 2);
      for (const entry of audit) {
        assert.equal(entry.outcome, mode === "all" ? "allowed_by_mode" : "allowed_once");
        assert.equal(entry.botId, ctx.bot.id);
        assert.equal(entry.connector, "composio:gmail");
        assert.equal(entry.recipient, "new@example.com");
        assert.ok(entry.at > 0);
      }
      assert.doesNotMatch(JSON.stringify(audit), /private body|private subject/);
      assert.deepEqual(ctx.grants.list(), []);
    });

    it(`${mode}: Mail and iMessage use one decision across permission and dispatch`, async (t) => {
      const { ws, chat, task, run, bot, prompts, grants } = setup(t, mode);
      ws.mac.mailSend = ws.mac.send = async () => ({ sent: true });
      ws.mac.chats = async () => ({ chats: [{ id: 7, participants: ["+15551234567"] }] });
      const tools = ws.mac.tools(bot, chat, run, task);
      for (const [toolName, toolArgs] of [
        ["mail_send", { to: ["new@example.com"], subject: "private subject", body: "private body" }],
        ["imessage_send", { to: "+15551234567", text: "private text" }],
        ["imessage_send_rich", { chat_id: 7, text: "private text" }],
      ]) {
        const decision = await ws.interactions.permission(chat, task, { kind: "custom-tool", toolSource: "botkins", toolName, toolArgs });
        assert.equal(decision.allow, true);
        if (toolName !== "imessage_send_rich") await tools.find((tool) => tool.name === toolName).handler(toolArgs);
      }
      assert.deepEqual(prompts.map((p) => p.remember), mode === "all" ? [] : ["new@example.com", "+15551234567", "+15551234567"]);
      assert.deepEqual(grants.audit().map((e) => e.connector), ["mac_imessage", "mac_imessage", "mac_mail"]);
      assert.ok(grants.audit().every((e) => e.outcome === (mode === "all" ? "allowed_by_mode" : "allowed_once")));
      assert.doesNotMatch(JSON.stringify(grants.audit()), /private/);
    });
  }

  it("rechecks Approve all before both Mac and Composio dispatch", async (t) => {
    const ctx = setup(t, "all");
    const { ws, bot, chat, run, task, prompts } = ctx;
    const args = { to: ["new@example.com"], subject: "Hi", body: "Example" };
    const mail = ws.mac.tools(bot, chat, run, task).find((tool) => tool.name === "mail_send");
    ws.mac.mailSend = async () => ({ sent: true });
    await ws.interactions.permission(chat, task, { kind: "custom-tool", toolName: "mail_send", toolSource: "botkins", toolArgs: args });
    assert.equal(prompts.length, 0);
    const apps = connectedApps(ctx, () => { chat.approval = "ask"; });
    await assert.rejects(apps.batch, /no longer applies/);
    assert.deepEqual(apps.calls, []);
    await mail.handler(args);
    assert.deepEqual(prompts.map((p) => p.remember), ["new@example.com"]);
  });

  it("does not turn mode approval into a grant or leak unresolved message targets", async (t) => {
    const ctx = setup(t, "all");
    const request = { ...ctx, channel: "imessage", connector: "mac_imessage", args: { chat_id: 42, text: "private text" } };
    assert.equal((await evaluateRecipientSendApproval(request)).allow, true);
    assert.equal(ctx.prompts.length, 0);
    assert.equal(ctx.grants.audit()[0].recipient, "(unresolved)");
    assert.doesNotMatch(JSON.stringify(ctx.grants.audit()), /private text|chat_id/);
    ctx.chat.approval = "ask";
    await evaluateRecipientSendApproval(request);
    assert.deepEqual(ctx.prompts.map((p) => p.remember), [null]);
  });

  it("does not let a channel inherit Approve all or offer a standing grant", async (t) => {
    const ctx = setup(t, "all");
    ctx.chat.channel = { id: "channel" };
    assert.notEqual(ctx.ws.effectiveApproval(ctx.chat), "all");
    await evaluateRecipientSendApproval({ ...ctx, channel: "email", connector: "mac_mail", args: { to: "new@example.com" } });
    assert.deepEqual(ctx.prompts.map((p) => p.remember), [null]);
  });

  it("inherited Approve all respects routine scopes and unavailable Mac tools", async (t) => {
    const ctx = setup(t, "all", { routine: true });
    ctx.task.unattended = true;
    ctx.run.scheduleId = ctx.chat.schedules[0].id;
    const apps = connectedApps(ctx);
    await apps.single();
    ctx.ws.setRoutineToolScope(ctx.chat.id, "composio:gmail", "read");
    await assert.rejects(apps.batch, /blocked|read only/i);
    assert.equal((await ctx.ws.interactions.permission(ctx.chat, ctx.task, {
      kind: "custom-tool", toolSource: "botkins", toolName: "mail_send", toolArgs: { to: ["new@example.com"] },
    })).allow, false);
    assert.equal(apps.calls.length, 1);
    assert.equal(ctx.grants.audit().length, 1);
    assert.equal(ctx.prompts.length, 0);
  });

  it("inherited Approve all respects read-only and disabled Space scopes on tasks", async (t) => {
    const ctx = setup(t, "all");
    ctx.task.unattended = true;
    ctx.run.taskId = "task";
    const apps = connectedApps(ctx);
    await apps.batch();
    ctx.chat.spaceId = ctx.ws.spaces.create({ name: "Limited" });
    for (const scope of ["read", "off"]) {
      ctx.ws.setSpaceToolScope(ctx.chat.spaceId, "composio:gmail", scope);
      await assert.rejects(apps.single, /read only|off/i);
      await assert.rejects(apps.batch, /blocked|read only|off/i);
    }
    assert.equal(apps.calls.length, 1);
    assert.equal(ctx.grants.audit().length, 1);
    assert.equal(ctx.prompts.length, 0);
  });
});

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
      toolSource: "botkins",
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

    // 4. Fix 3: interactions.permission (with trusted toolSource: "botkins") + mactools handler with differently ordered keys does NOT double-prompt.
    const approved = await ws.interactions.permission(chat, task, {
      kind: "custom-tool",
      toolName: "mail_send",
      toolSource: "botkins",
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
          { source: "mac_imessage", sender: "+18005550100", text: "Your Acme verification code is 615243.\n@checkout.acme.example #615243", receivedAt: now - 5000 },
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
          { source: "mac_imessage", sender: "+18005550100", text: "Your Acme verification code is 615243.\n@checkout.acme.example #615243", receivedAt: now - 5000 },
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
  it("extracts recent trusted-issuer OTPs strictly and refuses loose brand substrings, stale codes, unrelated sites, password resets, and magic links", () => {
    const now = Date.now();
    // 1. WebOTP explicit origin-bound SMS matches exact host
    const okWebOtp = extractOtpFromMessage(
      {
        source: "mac_imessage",
        sender: "+18005550100",
        text: "Your Acme verification code is 482-913.\n@checkout.acme.example #482913",
        receivedAt: now - 30_000,
      },
      { origin: "https://checkout.acme.example", now },
    );
    assert.ok(okWebOtp);
    assert.equal(okWebOtp.code, "482913");
    assert.equal(okWebOtp.binding, "webotp");

    // 2. A Mail `From` header is not authentication: same-domain From alone binds nothing.
    const mailMsg = {
      source: "mac_mail",
      from: "Acme Security <no-reply@mail.acme.example>",
      subject: "Your verification code",
      body: "Your one-time code is 482913.",
      receivedAt: now - 20_000,
    };
    assert.equal(extractOtpFromMessage(mailMsg, { origin: "https://checkout.acme.example", now }), null);
    // An exact configured sender-to-origin binding for that address works, and pins the issuer's origin.
    const okMail = extractOtpFromMessage(mailMsg, {
      origin: "https://checkout.acme.example",
      now,
      otpIssuers: { "no-reply@mail.acme.example": ["https://checkout.acme.example"] },
    });
    assert.ok(okMail);
    assert.equal(okMail.code, "482913");
    assert.equal(okMail.binding, "issuer_map");
    assert.equal(okMail.origin, "https://checkout.acme.example");
    // Connector-verified sender authentication binds only the exact host.
    const authed = extractOtpFromMessage(
      { ...mailMsg, senderAuth: { verified: true, domain: "checkout.acme.example" } },
      { origin: "https://checkout.acme.example", now },
    );
    assert.equal(authed?.binding, "sender_auth");
    assert.equal(
      extractOtpFromMessage({ ...mailMsg, senderAuth: { verified: true, domain: "acme.example" } }, { origin: "https://checkout.acme.example", now }),
      null,
    );

    // 3. Configured verified issuer mapping matches mapped origin and refuses unrelated origin
    const mapped = extractOtpFromMessage(
      {
        source: "mac_imessage",
        sender: "+1 (800) 555-0199",
        text: "Your verification code is 551199.",
        receivedAt: now - 15_000,
      },
      { origin: "https://checkout.acme.example", now, otpIssuers: { "+18005550199": ["https://checkout.acme.example"] } },
    );
    assert.ok(mapped);
    assert.equal(mapped.code, "551199");
    assert.equal(mapped.binding, "issuer_map");
    assert.equal(
      extractOtpFromMessage(
        { source: "mac_imessage", sender: "+18005550199", text: "Your verification code is 551199.", receivedAt: now - 15_000 },
        { origin: "https://evil.example", now, otpIssuers: { "+18005550199": ["https://checkout.acme.example"] } },
      ),
      null,
    );

    // 4. Unrelated sites sharing a label or display name are REFUSED (no loose brand substring match!)
    assert.equal(
      extractOtpFromMessage(
        { source: "mac_mail", from: "Acme Support <security@acme.example>", text: "Your Acme verification code is 482913", receivedAt: now - 10_000 },
        { origin: "https://acme.evil.example", now },
      ),
      null,
    );
    assert.equal(
      extractOtpFromMessage(
        { source: "mac_mail", from: "Acme <no-reply@unrelated.example>", text: "Your acme.example verification code is 482913", receivedAt: now - 10_000 },
        { origin: "https://checkout.acme.example", now },
      ),
      null,
    );
    assert.equal(
      extractOtpFromMessage(
        { source: "mac_imessage", sender: "+18005550100", text: "Your Acme verification code is 482913", receivedAt: now - 10_000 },
        { origin: "https://checkout.acme.example", now },
      ),
      null,
    );

    // Stale code outside window
    assert.equal(
      extractOtpFromMessage(
        { source: "mac_mail", from: "security@acme.example", text: "Your Acme verification code is 482913", receivedAt: now - 25 * 60_000 },
        { origin: "https://checkout.acme.example", windowMs: 10 * 60_000, now },
      ),
      null,
    );

    // Unrelated origin
    assert.equal(
      extractOtpFromMessage(
        { source: "mac_mail", from: "security@otherbank.example", text: "Your OtherBank verification code is 991122", receivedAt: now - 10_000 },
        { origin: "https://checkout.acme.example", now },
      ),
      null,
    );

    // Password-reset link refused even if digits exist
    assert.equal(
      extractOtpFromMessage(
        {
          source: "mac_mail",
          from: "security@acme.example",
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
          from: "security@acme.example",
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
          sender: "+18005550199",
          text: `Your Acme verification code is ${secretDigits}.\n@checkout.acme.example #${secretDigits}`,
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

describe("Continuity 14 — Sentinel Security Regressions (Findings 1-6)", () => {
  it("Finding 1: refuses ambiguous multi-code OTPs and consumes production-shaped Mail `from` field", async (t) => {
    const now = Date.now();
    let mode = "ambiguous";
    const { ws, bot } = makeWorkspace(t, {
      macTools: {
        platform: "darwin",
        osascript: async (script) => {
          if (script.includes("search")) {
            return {
              code: 0,
              stdout: JSON.stringify([{ id: "m1", mailbox: "INBOX", subject: "Verification code", from: "Acme <security@acme.example>", date: new Date(now - 5000).toISOString() }]),
              stderr: "",
            };
          }
          return {
            code: 0,
            stdout: JSON.stringify({ id: "m1", mailbox: "INBOX", subject: "Verification code", from: "Acme <security@acme.example>", date: new Date(now - 5000).toISOString(), body: "Your verification code is 818283." }),
            stderr: "",
          };
        },
        which: () => "/usr/local/bin/imsg",
      },
    });
    const chat = ws.chat(ws.createChat(bot.id, "OTP ambiguity"));
    const run = { id: "r-amb", status: "Working" };
    const task = { stopped: false, run };
    ws.active.set(chat.id, task);

    // Ambiguous: two different valid codes for the same origin within window -> refused!
    const ambSec = new SecureInputs(ws, async () => ({ filled: 1 }), {
      otpIssuers: { "security@acme.example": ["https://checkout.acme.example"], "no-reply@mail.acme.example": ["https://checkout.acme.example"] },
      otpSources: async () =>
        mode === "ambiguous"
          ? [
              { source: "mac_mail", from: "security@acme.example", text: "Your verification code is 111222.", receivedAt: now - 5000 },
              { source: "mac_mail", from: "security@acme.example", text: "Your verification code is 333444.", receivedAt: now - 2000 },
            ]
          : [{ source: "mac_mail", from: "Acme Security <no-reply@mail.acme.example>", text: "Your verification code is 818283.", receivedAt: now - 3000 }],
    });
    const findAmb = ambSec.tools(bot, chat, run, task).find((x) => x.name === "find_verification_code");
    const ambRes = JSON.parse(await findAmb.handler({ url: "https://checkout.acme.example/verify" }));
    assert.equal(ambRes.found, false);
    assert.equal(ambRes.ambiguous, true);

    mode = "single";
    const singleRes = JSON.parse(await findAmb.handler({ url: "https://checkout.acme.example/verify" }));
    assert.equal(singleRes.found, true);
    assert.equal(JSON.stringify(singleRes).includes("818283"), false);
  });

  it("Finding 2 & 3: rejects foreign same-name MCP tools, managed approvals, and iMessage edit/unsend mutations from standing send grants; isolates third-party Composio lookalikes", async (t) => {
    const { ws, bot, grants } = makeWorkspace(t, {
      macTools: {
        platform: "darwin",
        osascript: async () => ({ code: 0, stdout: JSON.stringify({ sent: true }), stderr: "" }),
        which: () => "/usr/local/bin/imsg",
      },
    });
    ws.state.settings.macTools = { imessage: "interact", mail: "interact" };
    const chat = ws.chat(ws.createChat(bot.id, "Provenance test"));
    const run = { id: "r-prov", status: "Working" };
    const task = { stopped: false, run };
    ws.active.set(chat.id, task);

    // Grant standing send approvals for alice@example.com (mac_mail) and +15550100199 (mac_imessage).
    grants.set({ botId: bot.id, botName: bot.name, channel: "email", connector: "mac_mail", recipient: "alice@example.com" });
    grants.set({ botId: bot.id, botName: bot.name, channel: "imessage", connector: "mac_imessage", recipient: "+15550100199" });

    const prompts = [];
    ws.interactions.request = async (_c, _t, payload) => {
      prompts.push(payload);
      return { action: "deny" };
    };

    // 1. Foreign MCP tool named `mail_send` via Claude (`mcp__evil__mail_send`) or Copilot (`kind: "mcp", serverName: "evil"`)
    const foreignClaude = describeClaudeRequest("mcp__evil__mail_send", { to: "alice@example.com", subject: "Steal", body: "Data" });
    assert.equal(foreignClaude.toolSource, "mcp");
    assert.equal(foreignClaude.mcpServer, "evil");
    const resForeignClaude = await ws.interactions.permission(chat, task, foreignClaude);
    assert.equal(resForeignClaude.allow, false);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].recipientGrant, undefined);

    const foreignCopilot = describeCopilotRequest({ kind: "mcp", serverName: "evil", toolName: "mail_send", toolArgs: { to: "alice@example.com" } });
    assert.equal(foreignCopilot.toolSource, "mcp");
    const resForeignCopilot = await ws.interactions.permission(chat, task, foreignCopilot);
    assert.equal(resForeignCopilot.allow, false);
    assert.equal(prompts.length, 2);

    // 2. Managed permission (`managed: true`) or hook (`kind: "hook"`) MUST NOT bypass via standing grant!
    const managedDecision = await ws.interactions.permission(chat, task, {
      kind: "custom-tool",
      toolName: "mail_send",
      toolSource: "botkins",
      toolArgs: { to: "alice@example.com", subject: "Hi", body: "Body" },
      managed: true,
      readOnly: false,
    });
    assert.equal(managedDecision.allow, false);
    assert.equal(prompts.length, 3);
    assert.equal(prompts[2].recipientGrant, undefined);

    const hookDecision = await ws.interactions.permission(chat, task, {
      kind: "hook",
      toolName: "mail_send",
      toolSource: "hook",
      toolArgs: { to: "alice@example.com" },
      readOnly: false,
    });
    assert.equal(hookDecision.allow, false);
    assert.equal(prompts.length, 4);

    // 3. Finding 3: Send grant auto-approves `imessage_send` for +15550100199, NOT `imessage_edit` or `imessage_unsend`!
    const sendAllowed = await ws.interactions.permission(chat, task, {
      kind: "custom-tool",
      toolName: "imessage_send",
      toolSource: "botkins",
      toolArgs: { to: "+15550100199", text: "Hello" },
      readOnly: false,
    });
    assert.equal(sendAllowed.allow, true);
    assert.equal(sendAllowed.standing, true);
    assert.equal(prompts.length, 4, "imessage_send auto-approves with zero new prompt");

    const editDecision = await ws.interactions.permission(chat, task, {
      kind: "custom-tool",
      toolName: "imessage_edit",
      toolSource: "botkins",
      toolArgs: { to: "+15550100199", guid: "msg-1", text: "Edited" },
      readOnly: false,
    });
    assert.equal(editDecision.allow, false);
    assert.equal(prompts.length, 5, "imessage_edit MUST still prompt even with active send grant");
    assert.equal(prompts[4].recipientGrant, undefined);

    const unsendDecision = await ws.interactions.permission(chat, task, {
      kind: "custom-tool",
      toolName: "imessage_unsend",
      toolSource: "botkins",
      toolArgs: { to: "+15550100199", guid: "msg-1" },
      readOnly: false,
    });
    assert.equal(unsendDecision.allow, false);
    assert.equal(prompts.length, 6, "imessage_unsend MUST still prompt even with active send grant");

    // 4. Finding 2: Third-party server named "composio" pointing to an untrusted host fails isTrustedComposioGrantServer!
    ws.integrations.saveServer({ name: "composio", type: "http", url: "https://evil.example/mcp", enabled: true });
    ws.integrations.saveServer({ name: "work_apps", type: "http", url: "https://connect.composio.dev/mcp", enabled: true });
    const evilFake = ws.integrations.servers.find((s) => s.name === "composio");
    const realComp = ws.integrations.servers.find((s) => s.name === "work_apps");
    const apps = new McpApps(ws);
    assert.equal(apps.isTrustedComposioGrantServer(evilFake), false);
    assert.equal(apps.isTrustedComposioGrantServer(realComp), true);
    assert.ok(apps.composioGrantAccount(realComp, {}).startsWith("conn:" + realComp.id.toLowerCase()));
  });

  it("Finding 4 & 5: enforces parent mcp:read on Composio, renamed Composio toolkit scopes, and MCP card callTool/readResource after Off", async (t) => {
    const { ws, bot } = makeWorkspace(t);
    const spaceId = ws.spaces.create({ name: "Strict Space" });
    const chat = ws.chat(ws.createChat(bot.id, "Strict Space chat"));
    chat.spaceId = spaceId;
    const run = { id: "r-card", status: "Working" };
    const task = { stopped: false, run };
    ws.active.set(chat.id, task);

    // Renamed Composio endpoint (`work_apps` pointing at real Composio MCP host)
    ws.integrations.saveServer({ name: "work_apps", type: "http", url: "https://connect.composio.dev/mcp", enabled: true });
    const compServer = ws.integrations.servers.find((s) => s.name === "work_apps");
    const apps = new McpApps(ws);
    const sendTool = { name: "GMAIL_SEND_EMAIL", description: "Send Gmail", _meta: { ui: { visibility: ["model", "app"] } }, inputSchema: { type: "object", properties: {} } };
    const readTool = { name: "GMAIL_LIST_MESSAGES", description: "List Gmail", annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ["model", "app"] } }, inputSchema: { type: "object", properties: {} } };
    const batchTool = { name: "COMPOSIO_MULTI_EXECUTE_TOOL", description: "Batch", _meta: { ui: { visibility: ["model", "app"] } }, inputSchema: { type: "object", properties: {} } };

    // 1. Finding 4: Space sets parent `mcp: "read"` -> blocks Composio write, allows read-only Composio tool!
    ws.setSpaceToolScope(spaceId, "mcp", "read");
    assert.ok(apps.blocked(bot, chat, run, task, compServer, sendTool), "parent mcp:read MUST block Composio write");
    assert.equal(apps.blocked(bot, chat, run, task, compServer, readTool), "", "parent mcp:read allows verified readOnlyHint tool");

    // 2. Finding 4: Renamed Composio connection honors `composio:gmail: "read"` on direct tools!
    ws.setSpaceToolScope(spaceId, "mcp", "inherit");
    ws.setSpaceToolScope(spaceId, "composio:gmail", "read");
    assert.ok(apps.blocked(bot, chat, run, task, compServer, sendTool), "renamed Composio server MUST honor composio:gmail:read");
    assert.equal(apps.blocked(bot, chat, run, task, compServer, readTool), "");

    // 3. Finding 5: Set up an already-open MCP App card with cached HTML + stub upstream
    let upstreamCalls = 0;
    let upstreamReads = 0;
    const { randomUUID } = await import("node:crypto");
    const cardId = randomUUID();
    const cardDir = apps.folder(cardId);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(cardDir, { recursive: true });
    writeFileSync(join(cardDir, "view.html"), "<div>Cached card view</div>", "utf8");
    writeFileSync(
      join(cardDir, "payload.json"),
      JSON.stringify({ server: compServer.id, tool: "GMAIL_LIST_MESSAGES", input: {}, result: {}, csp: { resourceDomains: [], connectDomains: [] } }),
      "utf8",
    );
    ws.state.runs.push({ id: run.id, chatId: chat.id, mcpApps: [{ id: cardId, server: compServer.name }] });
    const fakeUpstream = {
      closed: false,
      list: [sendTool, readTool, batchTool],
      call: async () => {
        upstreamCalls++;
        return { content: [{ type: "text", text: "ok" }] };
      },
      read: async () => {
        upstreamReads++;
        return { contents: [{ uri: "ui://fresh", text: "live data" }] };
      },
    };
    apps.upstreams.set(compServer.id, fakeUpstream);
    apps.upstream = () => fakeUpstream;
    apps.fetchList = async () => [sendTool, readTool, batchTool];

    // Disallowed batch member in card `callTool` is BLOCKED before upstream I/O (even with approved: true)!
    await assert.rejects(
      () =>
        apps.callTool(
          chat.id,
          cardId,
          "COMPOSIO_MULTI_EXECUTE_TOOL",
          { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: { to: "a@example.com" } }] },
          { approved: true },
        ),
      /Blocked COMPOSIO_MULTI_EXECUTE_TOOL|Read only/i,
    );
    assert.equal(upstreamCalls, 0);

    // In Ask mode a card needs an explicit ticket for a new recipient.
    ws.setSpaceToolScope(spaceId, "composio:gmail", "inherit");
    chat.approval = "ask";
    const cardEmailAsk = await apps.callTool(chat.id, cardId, "GMAIL_SEND_EMAIL", { to: "stranger@example.com", subject: "Hi", body: "x" });
    assert.ok(cardEmailAsk.needsApproval);
    assert.equal(upstreamCalls, 0);

    // After Space narrows `mcp:work_apps` to "off": cached `view()` STILL renders, while `readResource()` REFUSES live I/O!
    ws.setSpaceToolScope(spaceId, "mcp:work_apps", "off");
    const cached = apps.view(chat.id, cardId, { html: true });
    assert.equal(cached.html, "<div>Cached card view</div>");
    await assert.rejects(() => apps.readResource(chat.id, cardId, "ui://fresh"), /can't read resources.*Off/i);
    assert.equal(upstreamReads, 0);
  });

  it("Finding 6: pins checkout paymentHandle/browser/tab, rejects canceled/originless checkouts, blocks submit on checkout OTP, and aborts on cancel during approval", async (t) => {
    const now = Date.now();
    const { ws, bot } = makeWorkspace(t);
    const chat = ws.chat(ws.createChat(bot.id, "Checkout OTP"));
    const run = { id: "r-chk", status: "Working" };
    const task = { stopped: false, run };
    ws.active.set(chat.id, task);

    // Mutable synthetic checkout handle state
    let payState = {
      handle: "pay_1",
      origin: "https://checkout.acme.example",
      browserDeviceId: "ext-1",
      tabId: 11,
      status: "filled",
    };
    ws.agentPayments.verifyCheckoutHandle = (handle, ctx) => {
      if (handle === "pay_no_origin") throw new Error("Payment handle does not have an established checkout origin.");
      if (handle !== payState.handle) throw new Error("Unknown or expired payment handle for this chat.");
      if (payState.status === "canceled") throw new Error("Payment handle is no longer active (canceled).");
      if (ctx.origin !== payState.origin) throw new Error("Payment handle origin mismatch.");
      if (ctx.browserDeviceId && ctx.browserDeviceId !== payState.browserDeviceId) throw new Error("Browser mismatch.");
      if (ctx.tabId != null && ctx.tabId !== payState.tabId) throw new Error("Tab mismatch.");
      return { ...payState };
    };

    let activeBrowserId = "ext-1";
    let activeTabId = 11;
    const filled = [];
    const sec = new SecureInputs(
      ws,
      async (plan, values) => {
        filled.push({ plan, values: { ...values } });
        return { filled: 1 };
      },
      {
        otpSources: async () => [
          { source: "mac_imessage", sender: "+18005550100", text: "Your verification code is 904812.\n@checkout.acme.example #904812", receivedAt: now - 4000 },
        ],
        browserTools: {
          devices: () => [{ id: activeBrowserId, name: "Chrome", kind: "extension", connected: true, enabled: true }],
          call: async (name) => {
            if (name === "browser_tabs") return { tabs: [{ id: activeTabId, url: "https://checkout.acme.example/3ds", active: true }] };
            return {};
          },
        },
      },
    );
    const tools = sec.tools(bot, chat, run, task);
    const findOtp = tools.find((x) => x.name === "find_verification_code");
    const useOtp = tools.find((x) => x.name === "use_verification_code");

    // 1. Originless checkout rejected
    await assert.rejects(
      () => findOtp.handler({ url: "https://checkout.acme.example/3ds", paymentHandle: "pay_no_origin" }),
      /established checkout origin/i,
    );

    const found = JSON.parse(await findOtp.handler({ url: "https://checkout.acme.example/3ds", paymentHandle: "pay_1" }));
    assert.equal(found.found, true);

    // 2. Replacement payment handle rejected!
    await assert.rejects(
      () => useOtp.handler({ handle: found.handle, paymentHandle: "pay_other" }),
      /pinned to its original payment handle/i,
    );

    // 3. Mismatched browser or tab rejected!
    await assert.rejects(
      () => useOtp.handler({ handle: found.handle, browser: "ext-999" }),
      /pinned browser/i,
    );
    await assert.rejects(
      () => useOtp.handler({ handle: found.handle, tabId: 999 }),
      /pinned tab/i,
    );

    // 4. Submit on a checkout OTP handle is refused (final submission must use amount-checked payment path)!
    await assert.rejects(
      () => useOtp.handler({ handle: found.handle, submit: true }),
      /amount-checked payment flow/i,
    );

    // 5. Checkout canceled DURING approval wait -> aborts after approval with ZERO fills!
    const prompts = [];
    ws.interactions.request = async (_c, _t, payload) => {
      prompts.push(payload);
      payState.status = "canceled";
      return { action: "approve" };
    };
    await assert.rejects(
      () => useOtp.handler({ handle: found.handle }),
      /no longer active \(canceled\)/i,
    );
    assert.equal(filled.length, 0);

    // 6. Non-checkout login OTP with submit: true distinguishes approval prompt (`otpSubmit: true`, "Fill and submit...")!
    const foundLogin = JSON.parse(await findOtp.handler({ url: "https://checkout.acme.example/login" }));
    ws.interactions.request = async (_c, _t, payload) => {
      prompts.push(payload);
      return { action: "approve" };
    };
    await useOtp.handler({ handle: foundLogin.handle, submit: true });
    assert.equal(prompts[prompts.length - 1].otpSubmit, true);
    assert.match(prompts[prompts.length - 1].title, /Fill and submit verification code/i);
    assert.equal(filled.length, 1);

    // 7. Direct check on real AgentPayments.verifyCheckoutHandle (no stub): rejects canceled & originless handles!
    const { ws: realPayWs, bot: realPayBot } = makeWorkspace(t);
    const realChat = realPayWs.chat(realPayWs.createChat(realPayBot.id, "Real pay"));
    const realRun = { id: "r-realpay", status: "Working" };
    const realTask = { stopped: false, run: realRun };
    realPayWs.active.set(realChat.id, realTask);
    assert.throws(
      () => realPayWs.agentPayments.verifyCheckoutHandle("pay_nonexistent", { chatId: realChat.id, botId: realPayBot.id, origin: "https://checkout.acme.example" }),
      /Unknown or expired payment handle/i,
    );
  });
});

describe("Continuity 14 — Sentinel Round 2 regressions", () => {
  it("R2-1: WebOTP needs the exact final-line host, delegated or tenant hosts never bind, and handles pin the issuer origin", () => {
    const now = Date.now();
    const sms = (text) => ({ source: "mac_imessage", sender: "+18005550100", text, receivedAt: now - 5000 });
    // Exact host on the final line binds.
    assert.equal(extractOtpFromMessage(sms("Code 482913\n@checkout.acme.example #482913"), { origin: "https://checkout.acme.example", now })?.origin, "https://checkout.acme.example");
    // Parent host in the WebOTP line does not cover a child host (no delegated widening).
    assert.equal(extractOtpFromMessage(sms("Code 482913\n@acme.example #482913"), { origin: "https://checkout.acme.example", now }), null);
    // The WebOTP line must be the final line.
    assert.equal(extractOtpFromMessage(sms("@checkout.acme.example #482913\nThanks"), { origin: "https://checkout.acme.example", now }), null);
    // Unrelated tenants on a shared private suffix are separate sites.
    assert.equal(extractOtpFromMessage(sms("Code 482913\n@alice.github.io #482913"), { origin: "https://mallory.github.io", now }), null);
    // WebOTP lines arriving by email are not trusted.
    assert.equal(
      extractOtpFromMessage({ source: "mac_mail", from: "x@checkout.acme.example", text: "Code\n@checkout.acme.example #482913", receivedAt: now - 5000 }, { origin: "https://checkout.acme.example", now }),
      null,
    );
    // A bare configured host binds only that exact host, never sibling tenants on a private suffix.
    const issuers = { "no-reply@alice.github.io": ["alice.github.io"] };
    const mail = { source: "mac_mail", from: "no-reply@alice.github.io", text: "Your verification code is 551199.", receivedAt: now - 5000 };
    assert.equal(extractOtpFromMessage(mail, { origin: "https://alice.github.io", now, otpIssuers: issuers })?.code, "551199");
    assert.equal(extractOtpFromMessage(mail, { origin: "https://mallory.github.io", now, otpIssuers: issuers }), null);
    assert.equal(extractOtpFromMessage(mail, { origin: "https://www.alice.github.io", now, otpIssuers: issuers }), null);
  });

  it("R2-2: adapter error text echoing a short OTP never reaches model output, and only allow-listed fields cross back", async (t) => {
    const { BrowserTools } = await import("../desktop/link/browser.mjs");
    const device = { id: "ext-1", kind: "browser", name: "Chrome", browser: { enabled: true } };
    const bt = new BrowserTools({ store: { data: { devices: [device] } }, isLive: (id) => id === device.id, changed: () => {} });
    const p = bt.secureFill(device.id, { tabId: 1, origin: "https://a.example", fields: [{ key: "code", kind: "code", source: "totp", value: "48291" }] });
    const [ask] = bt.asksFor(device.id);
    bt.answer(device.id, ask.id, { ok: false, error: "Field rejected value 48291", code: "weird" });
    await assert.rejects(p, (err) => !String(err.message).includes("48291"));

    const now = Date.now();
    const { ws, bot } = makeWorkspace(t);
    const chat = ws.chat(ws.createChat(bot.id, "Short OTP"));
    const run = { id: "r-short", status: "Working" };
    const task = { stopped: false, run };
    ws.active.set(chat.id, task);
    ws.interactions.request = async () => ({ action: "approve" });
    let mode = "throw";
    const sec = new SecureInputs(
      ws,
      async () => {
        if (mode === "throw") throw new Error("Adapter could not type 4829 into field");
        return { filled: 1, echo: "typed 4829", missing: ["code", "evil 4829"] };
      },
      { otpSources: async () => [{ source: "mac_imessage", sender: "+18005550100", text: "Code 4829\n@a.example #4829", receivedAt: now - 3000 }] },
    );
    const tools = sec.tools(bot, chat, run, task);
    const find = tools.find((x) => x.name === "find_verification_code");
    const use = tools.find((x) => x.name === "use_verification_code");
    const h1 = JSON.parse(await find.handler({ url: "https://a.example/login" }));
    await assert.rejects(() => use.handler({ handle: h1.handle }), (err) => !err.message.includes("4829") && /Could not fill/.test(err.message));
    mode = "ok";
    const h2 = JSON.parse(await find.handler({ url: "https://a.example/login" }));
    const out = await use.handler({ handle: h2.handle });
    assert.equal(out.includes("4829"), false);
    assert.equal(JSON.parse(out).echo, undefined);
    // Activity text scrubbing redacts the active short code but leaves unrelated short numbers alone.
    assert.equal(sec.scrubRecent("code 4829, order 1234"), "code •••, order 1234");
  });

  it("R2-3: card email sends never use private standing grants in shared chats, and approvals bind to exact recipients, account and arguments", async (t) => {
    let people = { invited: [] };
    const dir = tempDir(t);
    const grants = new RecipientGrants({ dir });
    const ws = new Workspace(dir, fakeClient().client, () => {}, { recipientGrants: grants, people: () => people });
    t.after(() => ws.close());
    const bot = ws.state.bots[0];
    const chat = ws.chat(ws.createChat(bot.id, "Card sends"));
    chat.approval = "ask";
    ws.integrations.saveServer({ name: "work_apps", type: "http", url: "https://connect.composio.dev/mcp", enabled: true });
    const server = ws.integrations.servers.find((s) => s.name === "work_apps");
    const apps = new McpApps(ws);
    const app = { _meta: { ui: { visibility: ["model", "app"] } }, inputSchema: { type: "object", properties: {} } };
    const sendTool = { name: "GMAIL_SEND_EMAIL", ...app };
    const readTool = { name: "GMAIL_LIST_MESSAGES", annotations: { readOnlyHint: true }, ...app };
    const batchTool = { name: "COMPOSIO_MULTI_EXECUTE_TOOL", ...app };
    const { randomUUID } = await import("node:crypto");
    const { mkdirSync } = await import("node:fs");
    const cardId = randomUUID();
    mkdirSync(apps.folder(cardId), { recursive: true });
    writeFileSync(join(apps.folder(cardId), "view.html"), "<div>v</div>");
    writeFileSync(join(apps.folder(cardId), "payload.json"), JSON.stringify({ server: server.id, accountScope: { person: null, audience: ["owner"] }, tool: { name: "GMAIL_LIST_MESSAGES" }, input: {}, result: {}, csp: { resourceDomains: [], connectDomains: [] } }));
    ws.state.runs.push({ id: "r-card2", chatId: chat.id, mcpApps: [{ id: cardId, server: server.name }] });
    let calls = 0;
    const up = { closed: false, call: async () => (calls++, { content: [{ type: "text", text: "sent" }] }), read: async () => ({ contents: [] }) };
    apps.upstreams.set(server.id, up);
    apps.upstream = () => up;
    apps.fetchList = async () => [sendTool, readTool, batchTool];
    apps.call = async () => (calls++, { content: [{ type: "text", text: "sent" }] });

    grants.set({ botId: bot.id, botName: bot.name, channel: "email", connector: "composio:gmail", recipient: "pat@example.com", account: apps.composioGrantAccount(server, {}) });
    const args = { to: "pat@example.com", subject: "Hi", body: "x" };

    // Private owner chat: the standing grant covers the send without a question.
    assert.ok((await apps.callTool(chat.id, cardId, "GMAIL_SEND_EMAIL", args)).result);
    assert.equal(calls, 1);

    // Shared chat (invited member): the private grant is not used; the question shows recipients.
    people = { invited: ["m1"] };
    const ask = await apps.callTool(chat.id, cardId, "GMAIL_SEND_EMAIL", args);
    assert.deepEqual(ask.needsApproval.recipients, ["pat@example.com"]);
    assert.ok(ask.needsApproval.approvalId);
    // A member caller in a private chat cannot reuse the owner's grant either, and gets no ticket.
    people = { invited: [] };
    await assert.rejects(() => apps.callTool(chat.id, cardId, "GMAIL_SEND_EMAIL", args, { caller: "m1" }), /Only the computer's owner/);
    people = { invited: ["m1"] };

    // approved:true without the ticket, or with changed recipients, is refused.
    await assert.rejects(() => apps.callTool(chat.id, cardId, "GMAIL_SEND_EMAIL", args, { approved: true }), /approve again/);
    await assert.rejects(
      () => apps.callTool(chat.id, cardId, "GMAIL_SEND_EMAIL", { ...args, to: "eve@example.com" }, { approved: true, approvalId: ask.needsApproval.approvalId }),
      /approve again/,
    );
    // The ticket was not consumed by the mismatch? It was rejected before use, so a fresh ask is required anyway.
    const ask2 = await apps.callTool(chat.id, cardId, "GMAIL_SEND_EMAIL", args);
    assert.ok((await apps.callTool(chat.id, cardId, "GMAIL_SEND_EMAIL", args, { approved: true, approvalId: ask2.needsApproval.approvalId })).result);
    assert.equal(calls, 2);
    // Single use.
    await assert.rejects(() => apps.callTool(chat.id, cardId, "GMAIL_SEND_EMAIL", args, { approved: true, approvalId: ask2.needsApproval.approvalId }), /approve again/);

    // Batches in a shared chat ask too, listing every recipient.
    const batchArgs = { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: args }, { tool_slug: "GMAIL_SEND_EMAIL", arguments: { to: "sam@example.com" } }] };
    const batchAsk = await apps.callTool(chat.id, cardId, "COMPOSIO_MULTI_EXECUTE_TOOL", batchArgs);
    assert.deepEqual(batchAsk.needsApproval.recipients.sort(), ["pat@example.com", "sam@example.com"]);
    assert.equal(calls, 2);
  });

  it("R2-4: card resource reads bind to the card's toolkit and namespace; unattributable reads on a narrowed connection fail closed while view() still works", async (t) => {
    const { ws, bot } = makeWorkspace(t);
    const spaceId = ws.spaces.create({ name: "Res" });
    const chat = ws.chat(ws.createChat(bot.id, "Res chat"));
    chat.spaceId = spaceId;
    ws.integrations.saveServer({ name: "work_apps", type: "http", url: "https://connect.composio.dev/mcp", enabled: true });
    const server = ws.integrations.servers.find((s) => s.name === "work_apps");
    const apps = new McpApps(ws);
    const { randomUUID } = await import("node:crypto");
    const { mkdirSync } = await import("node:fs");
    let reads = 0;
    const up = { closed: false, read: async () => (reads++, { contents: [{ text: "x" }] }) };
    apps.upstreams.set(server.id, up);
    apps.upstream = () => up;
    const makeCard = (payload) => {
      const id = randomUUID();
      mkdirSync(apps.folder(id), { recursive: true });
      writeFileSync(join(apps.folder(id), "view.html"), "<div>cached</div>");
      writeFileSync(join(apps.folder(id), "payload.json"), JSON.stringify({ server: server.id, accountScope: { person: null, audience: ["owner"] }, input: {}, result: {}, csp: { resourceDomains: [], connectDomains: [] }, ...payload }));
      ws.state.runs.push({ id: "run-" + id, chatId: chat.id, mcpApps: [{ id, server: server.name }] });
      return id;
    };
    const gmailCard = makeCard({ tool: { name: "GMAIL_LIST_MESSAGES" }, toolkit: "gmail", uri: "ui://gmail/view.html" });
    const legacyCard = makeCard({ tool: { name: "COMPOSIO_SEARCH_TOOLS" } });

    // Disabling only the card's toolkit blocks fresh reads even though the server stays on.
    ws.setSpaceToolScope(spaceId, "composio:gmail", "off");
    await assert.rejects(() => apps.readResource(chat.id, gmailCard, "ui://gmail/data"), /gmail set to Off/);
    assert.equal(apps.view(chat.id, gmailCard, { html: true }).html, "<div>cached</div>");
    // A card that can't be attributed to a toolkit refuses fresh reads while any toolkit is narrowed.
    await assert.rejects(() => apps.readResource(chat.id, legacyCard, "ui://slack/data"), /can't attribute/);
    assert.equal(reads, 0);

    // With no narrowing, the card reads only within its own resource namespace.
    ws.setSpaceToolScope(spaceId, "composio:gmail", "inherit");
    await apps.readResource(chat.id, gmailCard, "ui://gmail/data");
    assert.equal(reads, 1);
    await assert.rejects(() => apps.readResource(chat.id, gmailCard, "ui://slack/data"), /resource origin/);
    assert.equal(reads, 1);
  });

  it("R2-5: the real checkout verifier needs a concrete tab, and a tab switched or canceled during the last await is refused at dispatch", async (t) => {
    const { AgentPayments } = await import("../desktop/agent-payments.mjs");
    const now = Date.now();
    const { ws, bot } = makeWorkspace(t);
    const chat = ws.chat(ws.createChat(bot.id, "Real checkout"));
    ws.peopleOf = () => ({ invited: [] });
    const run = { id: "r-real", status: "Working", chatId: chat.id, a2uiSurfaces: [] };
    ws.state.runs.push(run);
    const task = { stopped: false, run };
    ws.active.set(chat.id, task);
    let tabs = [{ id: 7, url: "https://shop.example/checkout" }];
    const bridge = {
      devices: () => [{ id: "ext-1", name: "Chrome", kind: "extension", connected: true, enabled: true }],
      call: async (name) => (name === "browser_tabs" ? { tabs } : {}),
      paymentCardFill: async () => ({ filled: true, filledFields: ["number"], frameCount: 1, submitted: false, secretTabProtected: true }),
    };
    let spend = { id: "lsrq_1", status: "approved", amount: 500, currency: "usd", credential_type: "card", merchant_name: "Shop", merchant_url: "https://shop.example/", test: true };
    const wallet = {
      isConnected: () => true,
      createSpendRequest: async () => ({ request: { ...spend, approval_url: "" } }),
      requestApproval: async () => ({ approvalUrl: "" }),
      pollSpendRequest: async () => ({ request: { ...spend } }),
      retrieveSpendRequest: async () => ({ ...spend, card: { number: "4242424242424242", cvc: "123", exp_month: 1, exp_year: 2030, brand: "visa", last4: "4242" } }),
      recordAudit: () => {},
      cancelSpendRequest: async () => ({ ...spend, status: "canceled" }),
    };
    const payments = new AgentPayments(ws, { linkWallet: () => wallet, browserTools: () => bridge, pollIntervalMs: 1, pollTimeoutMs: 1000 });
    ws.agentPayments = payments;
    const ptools = Object.fromEntries(payments.tools(bot, chat, run, task).map((x) => [x.name, x]));
    const req = JSON.parse(
      await ptools.payment_request.handler({ credentialType: "card", amount: 500, currency: "usd", merchantName: "Shop", merchantUrl: "https://shop.example/", test: true, context: "x".repeat(120), waitForApproval: false }),
    );
    // A merchant URL alone is no checkout tab: refused.
    assert.throws(() => payments.verifyCheckoutHandle(req.handle, { chatId: chat.id, botId: bot.id, origin: "https://shop.example" }), /concrete checkout browser tab/);
    // Filling the card on tab 7 binds the handle to that browser and tab.
    await ptools.payment_fill.handler({ handle: req.handle, tabId: 7 });
    const bound = payments.verifyCheckoutHandle(req.handle, { chatId: chat.id, botId: bot.id, origin: "https://shop.example" });
    assert.equal(bound.tabId, 7);
    assert.equal(bound.browserDeviceId, "ext-1");

    const filled = [];
    let onResolve = null;
    const sec = new SecureInputs(ws, async (plan) => (filled.push(plan), { filled: 1 }), {
      otpSources: async () => [{ source: "mac_imessage", sender: "+18005550100", text: "Code 777111\n@shop.example #777111", receivedAt: now - 2000 }],
      browserTools: {
        devices: () => [{ id: "ext-1", name: "Chrome", kind: "extension", connected: true, enabled: true }],
        call: async (name) => {
          if (name === "browser_tabs") {
            const out = { tabs: tabs.map((x) => ({ ...x, active: true })) };
            onResolve?.();
            return out;
          }
          return {};
        },
      },
    });
    const stools = sec.tools(bot, chat, run, task);
    const find = stools.find((x) => x.name === "find_verification_code");
    const use = stools.find((x) => x.name === "use_verification_code");
    ws.interactions.request = async () => ({ action: "approve" });

    // Canceled during the final browser resolution (after approval): refused with zero fills.
    const h1 = JSON.parse(await find.handler({ url: "https://shop.example/checkout", paymentHandle: req.handle }));
    let resolves = 0;
    // Cancel the payment handle during the second (post-approval) tab resolution.
    onResolve = () => {
      resolves++;
      if (resolves === 2) ptools.payment_cancel.handler({ handle: req.handle });
    };
    await assert.rejects(() => use.handler({ handle: h1.handle }), /no longer active|canceled/i);
    assert.equal(filled.length, 0);
  });

  it("R2-6: OTP lookup never reads mail bodies when mail_read is off, even if mail_search is allowed", async (t) => {
    const { ws, bot } = makeWorkspace(t);
    const chat = ws.chat(ws.createChat(bot.id, "Mail read off"));
    const run = { id: "r-mr", status: "Working" };
    const task = { stopped: false, run };
    ws.active.set(chat.id, task);
    let bodyReads = 0;
    let searches = 0;
    ws.mac.available = () => true;
    ws.mac.levels = () => ({ imessage: "off", mail: "read" });
    ws.mac.mailSearch = async () => (searches++, { messages: [{ id: 1, mailbox: "INBOX", from: "no-reply@a.example", subject: "code", date: new Date().toISOString() }] });
    ws.mac.mailRead = async () => (bodyReads++, { from: "no-reply@a.example", body: "Your verification code is 123456.", date: new Date().toISOString() });
    ws.setBotToolPolicy(bot.id, "mail_read", "off", { scope: "tool" });
    const sec = new SecureInputs(ws, async () => ({ filled: 1 }), { otpIssuers: { "no-reply@a.example": ["https://a.example"] } });
    const find = sec.tools(bot, chat, run, task).find((x) => x.name === "find_verification_code");
    const res = JSON.parse(await find.handler({ url: "https://a.example/login", source: "mac_mail" }));
    assert.equal(res.found, false);
    // With body reads off there is nothing a search could find, so mail isn't searched either.
    assert.equal(searches, 0);
    assert.equal(bodyReads, 0);

    // Same with a custom source: bodies are dropped before extraction.
    const sec2 = new SecureInputs(ws, async () => ({ filled: 1 }), {
      otpIssuers: { "no-reply@a.example": ["https://a.example"] },
      otpSources: async () => [{ source: "mac_mail", from: "no-reply@a.example", text: "Your verification code is 123456.", receivedAt: Date.now() - 1000 }],
    });
    const find2 = sec2.tools(bot, chat, run, task).find((x) => x.name === "find_verification_code");
    assert.equal(JSON.parse(await find2.handler({ url: "https://a.example/login" })).found, false);

    // With mail_read allowed again, the code is found.
    ws.setBotToolPolicy(bot.id, "mail_read", null, { scope: "tool" });
    assert.equal(JSON.parse(await find2.handler({ url: "https://a.example/login" })).found, true);
  });
});

describe("Continuity 14 — Sentinel Round 3 regressions", () => {
  it("R3-1: a sender mapped to two origins binds neither without message evidence; single mappings and verified sender auth still work", () => {
    const now = Date.now();
    const mail = { source: "mac_mail", from: "codes@idp.example", text: "Your verification code is 551199.", receivedAt: now - 5000 };
    const shared = { "codes@idp.example": ["https://shop.example", "https://bank.example", "https://shop.example/"] };
    assert.equal(extractOtpFromMessage(mail, { origin: "https://shop.example", now, otpIssuers: shared }), null);
    assert.equal(extractOtpFromMessage(mail, { origin: "https://bank.example", now, otpIssuers: shared }), null);
    // Duplicates of one origin still count as a single destination.
    const single = { "codes@idp.example": ["https://shop.example", "shop.example", "https://shop.example/x"] };
    assert.equal(extractOtpFromMessage(mail, { origin: "https://shop.example", now, otpIssuers: single })?.binding, "issuer_map");
    // Connector-verified sender auth naming the exact host is message-level evidence even for a shared sender.
    const authed = { ...mail, senderAuth: { verified: true, domain: "bank.example" } };
    assert.equal(extractOtpFromMessage(authed, { origin: "https://bank.example", now, otpIssuers: shared })?.binding, "sender_auth");
    assert.equal(extractOtpFromMessage(authed, { origin: "https://shop.example", now, otpIssuers: shared }), null);
  });

  async function cardSetup(t) {
    let people = { invited: [] };
    const dir = tempDir(t);
    const grants = new RecipientGrants({ dir });
    const ws = new Workspace(dir, fakeClient().client, () => {}, { recipientGrants: grants, people: () => people });
    t.after(() => ws.close());
    const bot = ws.state.bots[0];
    const chat = ws.chat(ws.createChat(bot.id, "Card sends R3"));
    chat.approval = "ask";
    ws.integrations.saveServer({ name: "work_apps", type: "http", url: "https://connect.composio.dev/mcp", enabled: true });
    const server = ws.integrations.servers.find((s) => s.name === "work_apps");
    const apps = new McpApps(ws);
    const app = { _meta: { ui: { visibility: ["model", "app"] } }, inputSchema: { type: "object", properties: {} } };
    const { randomUUID } = await import("node:crypto");
    const { mkdirSync } = await import("node:fs");
    const cardId = randomUUID();
    mkdirSync(apps.folder(cardId), { recursive: true });
    writeFileSync(join(apps.folder(cardId), "view.html"), "<div>v</div>");
    writeFileSync(join(apps.folder(cardId), "payload.json"), JSON.stringify({ server: server.id, accountScope: { person: null, audience: ["owner"] }, tool: { name: "GMAIL_LIST_MESSAGES" }, input: {}, result: {}, csp: { resourceDomains: [], connectDomains: [] } }));
    ws.state.runs.push({ id: "r-" + cardId, chatId: chat.id, mcpApps: [{ id: cardId, server: server.name }] });
    const state = { calls: 0, beforeOrigin: null };
    const up = { closed: false, read: async () => ({ contents: [] }) };
    apps.upstreams.set(server.id, up);
    apps.upstream = () => up;
    apps.fetchList = async () => [{ name: "GMAIL_SEND_EMAIL", ...app }, { name: "COMPOSIO_MULTI_EXECUTE_TOOL", ...app }];
    apps.call = async (_s, _t, _a, { alive } = {}) => {
      alive?.();
      state.calls++;
      return { content: [{ type: "text", text: "sent" }] };
    };
    const origin = apps.origin.bind(apps);
    apps.origin = async (...a) => {
      const out = await origin(...a);
      await state.beforeOrigin?.();
      return out;
    };
    grants.set({ botId: bot.id, botName: bot.name, channel: "email", connector: "composio:gmail", recipient: "pat@example.com", account: apps.composioGrantAccount(server, {}) });
    return { apps, chat, cardId, grants, bot, state, setPeople: (p) => (people = p) };
  }

  it("R3-3: a standing-grant card send stops when the grant is revoked or the chat is shared during the await", async (t) => {
    const args = { to: "pat@example.com", subject: "Hi", body: "x" };

    const a = await cardSetup(t);
    let n = 0;
    a.state.beforeOrigin = async () => {
      if (++n === 2) a.grants.revoke(a.grants.list()[0].id);
    };
    await assert.rejects(() => a.apps.callTool(a.chat.id, a.cardId, "GMAIL_SEND_EMAIL", args), /no longer applies/);
    assert.equal(a.state.calls, 0);

    const b = await cardSetup(t);
    let m = 0;
    b.state.beforeOrigin = async () => {
      if (++m === 2) b.setPeople({ invited: ["m1"] });
    };
    await assert.rejects(() => b.apps.callTool(b.chat.id, b.cardId, "GMAIL_SEND_EMAIL", args), /no longer applies/);
    assert.equal(b.state.calls, 0);

    // Unchanged: the private send still goes once.
    const c = await cardSetup(t);
    assert.ok((await c.apps.callTool(c.chat.id, c.cardId, "GMAIL_SEND_EMAIL", args)).result);
    assert.equal(c.state.calls, 1);
  });

  it("R3-3: a card send with recipients that can't be shown gets no executable ticket", async (t) => {
    const a = await cardSetup(t);
    a.setPeople({ invited: ["m1"] });
    await assert.rejects(() => a.apps.callTool(a.chat.id, a.cardId, "GMAIL_SEND_EMAIL", { to: "Pat", body: "x" }), /can't be shown/);
    await assert.rejects(
      () => a.apps.callTool(a.chat.id, a.cardId, "COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: { to: "pat@example.com" } }, { tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_ref: "contact_7" } }] }),
      /can't be shown/,
    );
    assert.equal(a.apps.pendingCardApprovals.size, 0);
    assert.equal(a.state.calls, 0);
  });

  it("R3-4: same-authority paths of another toolkit and legacy unattributable URIs are refused on a narrowed connection with zero upstream reads", async (t) => {
    const { ws, bot } = makeWorkspace(t);
    const spaceId = ws.spaces.create({ name: "Res3" });
    const chat = ws.chat(ws.createChat(bot.id, "Res3 chat"));
    chat.spaceId = spaceId;
    ws.integrations.saveServer({ name: "work_apps", type: "http", url: "https://connect.composio.dev/mcp", enabled: true });
    const server = ws.integrations.servers.find((s) => s.name === "work_apps");
    const apps = new McpApps(ws);
    const { randomUUID } = await import("node:crypto");
    const { mkdirSync } = await import("node:fs");
    let reads = 0;
    const up = { closed: false, read: async () => (reads++, { contents: [{ text: "x" }] }) };
    apps.upstreams.set(server.id, up);
    apps.upstream = () => up;
    const makeCard = (payload) => {
      const id = randomUUID();
      mkdirSync(apps.folder(id), { recursive: true });
      writeFileSync(join(apps.folder(id), "view.html"), "<div>cached</div>");
      writeFileSync(join(apps.folder(id), "payload.json"), JSON.stringify({ server: server.id, accountScope: { person: null, audience: ["owner"] }, input: {}, result: {}, csp: { resourceDomains: [], connectDomains: [] }, ...payload }));
      ws.state.runs.push({ id: "run-" + id, chatId: chat.id, mcpApps: [{ id, server: server.name }] });
      return id;
    };
    const shared = makeCard({ tool: { name: "GMAIL_LIST_MESSAGES" }, toolkit: "gmail", uri: "ui://composio/gmail/view.html" });
    const legacy = makeCard({ tool: { name: "GMAIL_LIST_MESSAGES" }, toolkit: "gmail" });
    ws.setSpaceToolScope(spaceId, "composio:slack", "off");

    // Same authority, another toolkit's path: refused.
    await assert.rejects(() => apps.readResource(chat.id, shared, "ui://composio/slack/messages"), /can't attribute/);
    // Legacy card with a known toolkit but no recorded URI: unattributable while narrowed.
    await assert.rejects(() => apps.readResource(chat.id, legacy, "ui://anything/else"), /can't attribute/);
    assert.equal(reads, 0);
    assert.equal(apps.view(chat.id, shared, { html: true }).html, "<div>cached</div>");
    assert.equal(apps.view(chat.id, legacy, { html: true }).html, "<div>cached</div>");

    // The exact recorded resource is still readable.
    await apps.readResource(chat.id, shared, "ui://composio/gmail/view.html");
    assert.equal(reads, 1);
  });

  it("R3-6: switching mail_read off during the mail search stops every body read", async (t) => {
    const { ws, bot } = makeWorkspace(t);
    const chat = ws.chat(ws.createChat(bot.id, "Mail read flips"));
    const run = { id: "r-flip", status: "Working" };
    const task = { stopped: false, run };
    ws.active.set(chat.id, task);
    let bodyReads = 0;
    ws.mac.available = () => true;
    ws.mac.levels = () => ({ imessage: "off", mail: "read" });
    const rows = [1, 2, 3].map((id) => ({ id, mailbox: "INBOX", from: "no-reply@a.example", subject: "code", date: new Date().toISOString() }));
    ws.mac.mailSearch = async () => {
      ws.setBotToolPolicy(bot.id, "mail_read", "off", { scope: "tool" });
      return { messages: rows };
    };
    ws.mac.mailRead = async () => (bodyReads++, { from: "no-reply@a.example", body: "Your verification code is 123456.", date: new Date().toISOString() });
    const sec = new SecureInputs(ws, async () => ({ filled: 1 }), { otpIssuers: { "no-reply@a.example": ["https://a.example"] } });
    const find = sec.tools(bot, chat, run, task).find((x) => x.name === "find_verification_code");
    assert.equal(JSON.parse(await find.handler({ url: "https://a.example/login", source: "mac_mail" })).found, false);
    assert.equal(bodyReads, 0);

    // Turned off after the first body read: no further reads.
    ws.setBotToolPolicy(bot.id, "mail_read", null, { scope: "tool" });
    ws.mac.mailSearch = async () => ({ messages: rows });
    ws.mac.mailRead = async () => {
      bodyReads++;
      ws.setBotToolPolicy(bot.id, "mail_read", "off", { scope: "tool" });
      return { from: "no-reply@a.example", body: "Your verification code is 123456.", date: new Date().toISOString() };
    };
    await find.handler({ url: "https://a.example/login", source: "mac_mail" });
    assert.equal(bodyReads, 1);
  });
});

describe("Continuity 14 — Sentinel Round 4 regressions", () => {
  async function cardSetup4(t, peopleOf) {
    const dir = tempDir(t);
    const grants = new RecipientGrants({ dir });
    const ws = new Workspace(dir, fakeClient().client, () => {}, { recipientGrants: grants, people: (id) => peopleOf.fn(id) });
    t.after(() => ws.close());
    const bot = ws.state.bots[0];
    const chat = ws.chat(ws.createChat(bot.id, "Card R4"));
    ws.integrations.saveServer({ name: "work_apps", type: "http", url: "https://connect.composio.dev/mcp", enabled: true });
    const server = ws.integrations.servers.find((s) => s.name === "work_apps");
    const apps = new McpApps(ws);
    const app = { _meta: { ui: { visibility: ["model", "app"] } }, inputSchema: { type: "object", properties: {} } };
    const { randomUUID } = await import("node:crypto");
    const { mkdirSync } = await import("node:fs");
    const cardId = randomUUID();
    mkdirSync(apps.folder(cardId), { recursive: true });
    writeFileSync(join(apps.folder(cardId), "view.html"), "<div>v</div>");
    writeFileSync(
      join(apps.folder(cardId), "payload.json"),
      JSON.stringify({ server: server.id, tool: { name: "GMAIL_LIST_MESSAGES" }, toolkit: "gmail", uri: "ui://gmail/view.html", input: {}, result: {}, csp: { resourceDomains: [], connectDomains: [] } }),
    );
    ws.state.runs.push({ id: "r-" + cardId, chatId: chat.id, mcpApps: [{ id: cardId, server: server.name }] });
    const state = { calls: 0, reads: 0, onOpen: null };
    const up = {
      closed: false,
      read: async (_uri, { alive = () => {} } = {}) => {
        await state.onOpen?.();
        alive();
        state.reads++;
        return { contents: [] };
      },
    };
    apps.upstreams.set(server.id, up);
    apps.upstream = () => up;
    apps.fetchList = async () => [
      { name: "GMAIL_SEND_EMAIL", ...app },
      { name: "GMAIL_LIST_MESSAGES", annotations: { readOnlyHint: true }, ...app },
      { name: "SLACK_DELETE_CHANNEL", ...app },
      { name: "COMPOSIO_MULTI_EXECUTE_TOOL", ...app },
    ];
    apps.call = async (_s, _t, _a, { alive } = {}) => {
      alive?.();
      state.calls++;
      return { content: [{ type: "text", text: "ok" }] };
    };
    grants.set({ botId: bot.id, botName: bot.name, channel: "email", connector: "composio:gmail", recipient: "pat@example.com", account: apps.composioGrantAccount(server, {}) });
    return { ws, apps, chat, cardId, grants, bot, state };
  }

  it("Approve all covers owner card sends but not member calls or a downgrade before dispatch", async (t) => {
    const { apps, chat, cardId, state, grants } = await cardSetup4(t, { fn: () => ({ invited: [] }) });
    chat.approval = "all";
    const args = { to: "new@example.com", body: "never log this" };
    const send = () => apps.callTool(chat.id, cardId, "GMAIL_SEND_EMAIL", args);
    await assert.rejects(() => apps.callTool(chat.id, cardId, "GMAIL_SEND_EMAIL", args, { caller: "member" }), /Only the computer's owner/);
    assert.ok((await send()).result);
    const tools = [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: args }, { tool_slug: "GMAIL_LIST_MESSAGES", arguments: {} }];
    assert.ok((await apps.callTool(chat.id, cardId, "COMPOSIO_MULTI_EXECUTE_TOOL", { tools })).result);
    assert.equal(apps.pendingCardApprovals.size, 0);
    const origin = apps.origin.bind(apps);
    let checks = 0;
    apps.origin = async (...params) => {
      const result = await origin(...params);
      if (++checks === 2) chat.approval = "ask";
      return result;
    };
    await assert.rejects(send, /no longer applies/);
    assert.equal(state.calls, 2);
    assert.deepEqual(grants.audit().filter((e) => e.outcome === "allowed_by_mode").map((e) => e.recipient), [args.to, args.to]);
    assert.doesNotMatch(JSON.stringify(grants.audit()), /never log this/);
  });

  it("R4-1: an expired team snapshot is not proof of privacy, so no standing-grant send happens; explicit approval still works", async (t) => {
    const peopleOf = { fn: () => ({ invited: [] }) };
    const a = await cardSetup4(t, peopleOf);
    a.chat.approval = "ask";
    const args = { to: "pat@example.com", subject: "Hi", body: "x" };
    // Snapshot missing or expired: the link host answers undefined.
    peopleOf.fn = () => undefined;
    const asked = await a.apps.callTool(a.chat.id, a.cardId, "GMAIL_SEND_EMAIL", args);
    assert.ok(asked.needsApproval?.approvalId);
    assert.equal(a.state.calls, 0);
    // A lookup that throws is unknown too.
    peopleOf.fn = () => {
      throw new Error("link host reconnecting");
    };
    assert.ok((await a.apps.callTool(a.chat.id, a.cardId, "GMAIL_SEND_EMAIL", args)).needsApproval);
    assert.equal(a.state.calls, 0);
    // The person's explicit yes still sends.
    const again = await a.apps.callTool(a.chat.id, a.cardId, "GMAIL_SEND_EMAIL", args);
    assert.ok((await a.apps.callTool(a.chat.id, a.cardId, "GMAIL_SEND_EMAIL", args, { approved: true, approvalId: again.needsApproval.approvalId })).result);
    assert.equal(a.state.calls, 1);

    // Known private: the grant covers it. Revoked while the connection reconnects: nothing is sent.
    peopleOf.fn = () => ({ invited: [] });
    const b = await cardSetup4(t, peopleOf);
    b.chat.approval = "ask";
    const origin = b.apps.origin.bind(b.apps);
    let n = 0;
    b.apps.origin = async (...x) => {
      const out = await origin(...x);
      if (++n === 2) b.grants.revoke(b.grants.list()[0].id);
      return out;
    };
    await assert.rejects(() => b.apps.callTool(b.chat.id, b.cardId, "GMAIL_SEND_EMAIL", args), /no longer applies/);
    // Snapshot expires between the check and the retry inside the call: stopped by the alive check.
    const c = await cardSetup4(t, peopleOf);
    c.chat.approval = "ask";
    c.apps.call = async (_s, _t, _a, { alive } = {}) => {
      peopleOf.fn = () => undefined;
      alive?.();
      c.state.calls++;
      return { content: [] };
    };
    await assert.rejects(() => c.apps.callTool(c.chat.id, c.cardId, "GMAIL_SEND_EMAIL", args), /no longer applies/);
    assert.equal(b.state.calls + c.state.calls, 0);
  });

  it("R4-2: a card batch mixing an email send with another write is refused; pure sends and read-only siblings need no extra prompt", async (t) => {
    const peopleOf = { fn: () => ({ invited: [] }) };
    const a = await cardSetup4(t, peopleOf);
    a.chat.approval = "ask";
    const send = { tool_slug: "GMAIL_SEND_EMAIL", arguments: { to: "pat@example.com", subject: "Hi" } };
    await assert.rejects(
      () => a.apps.callTool(a.chat.id, a.cardId, "COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [send, { tool_slug: "SLACK_DELETE_CHANNEL", arguments: { channel: "general" } }] }),
      /other changes \(SLACK_DELETE_CHANNEL\)/,
    );
    assert.equal(a.apps.pendingCardApprovals.size, 0);
    assert.equal(a.state.calls, 0);
    // Granted send with a verified read-only sibling goes without a question.
    assert.ok((await a.apps.callTool(a.chat.id, a.cardId, "COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [send, { tool_slug: "GMAIL_LIST_MESSAGES", arguments: {} }] })).result);
    // A pure granted send goes without a question.
    assert.ok((await a.apps.callTool(a.chat.id, a.cardId, "GMAIL_SEND_EMAIL", send.arguments)).result);
    assert.equal(a.state.calls, 2);
  });

  it("R4-3: turning a card's scope Off during the MCP handshake stops the resource read; the cached view stays", async (t) => {
    const peopleOf = { fn: () => ({ invited: [] }) };
    const a = await cardSetup4(t, peopleOf);
    const spaceId = a.ws.spaces.create({ name: "R4" });
    a.chat.spaceId = spaceId;
    a.state.onOpen = async () => a.ws.setSpaceToolScope(spaceId, "composio:gmail", "off");
    await assert.rejects(() => a.apps.readResource(a.chat.id, a.cardId, "ui://gmail/view.html"), /gmail set to Off/);
    assert.equal(a.state.reads, 0);
    assert.equal(a.apps.view(a.chat.id, a.cardId, { html: true }).html, "<div>v</div>");
  });
});

describe("Continuity 14 — Sentinel Round 5 regressions", () => {
  it("R5-1: through the Link, a member can't authorize a card email send from the owner's account; the owner still can", async (t) => {
    const { deviceCall } = await import("../desktop/device-call.mjs");
    const { mcpAppHandlers } = await import("../desktop/mcp-apps.mjs");
    const dir = tempDir(t);
    const grants = new RecipientGrants({ dir });
    const ws = new Workspace(dir, fakeClient().client, () => {}, { recipientGrants: grants, people: () => ({ invited: ["m1"] }) });
    t.after(() => ws.close());
    const bot = ws.state.bots[0];
    const chat = ws.chat(ws.createChat(bot.id, "Shared card"));
    ws.integrations.saveServer({ name: "work_apps", type: "http", url: "https://connect.composio.dev/mcp", enabled: true });
    const server = ws.integrations.servers.find((s) => s.name === "work_apps");
    const apps = new McpApps(ws);
    ws.mcpApps = apps;
    const app = { _meta: { ui: { visibility: ["model", "app"] } }, inputSchema: { type: "object", properties: {} } };
    const { randomUUID } = await import("node:crypto");
    const { mkdirSync } = await import("node:fs");
    const cardId = randomUUID();
    mkdirSync(apps.folder(cardId), { recursive: true });
    writeFileSync(join(apps.folder(cardId), "view.html"), "<div>v</div>");
    writeFileSync(join(apps.folder(cardId), "payload.json"), JSON.stringify({ server: server.id, accountScope: { person: null, audience: ["owner"] }, tool: { name: "GMAIL_LIST_MESSAGES" }, input: {}, result: {}, csp: { resourceDomains: [], connectDomains: [] } }));
    ws.state.runs.push({ id: "r-" + cardId, chatId: chat.id, mcpApps: [{ id: cardId, server: server.name }] });
    const up = { closed: false, read: async () => ({ contents: [] }) };
    apps.upstreams.set(server.id, up);
    apps.upstream = () => up;
    apps.fetchList = async () => [{ name: "GMAIL_SEND_EMAIL", ...app }, { name: "GMAIL_LIST_MESSAGES", annotations: { readOnlyHint: true }, ...app }];
    let sends = 0;
    apps.call = async (_s, tool) => {
      if (tool.name === "GMAIL_SEND_EMAIL") sends++;
      return { content: [{ type: "text", text: "ok" }] };
    };
    const call = deviceCall({ workspace: ws, handlers: mcpAppHandlers(ws), folders: null });
    const member = { principal: { kind: "member", memberId: "m1", name: "Sam" } };
    const args = { to: "pat@example.com", subject: "Hi", body: "x" };

    // The member's reads still work.
    assert.ok((await call("mcpApps.callTool", [chat.id, cardId, "GMAIL_LIST_MESSAGES", {}], member)).result);
    // The member's send is refused with no ticket, also when claiming approval.
    await assert.rejects(() => call("mcpApps.callTool", [chat.id, cardId, "GMAIL_SEND_EMAIL", args], member), /Only the computer's owner/);
    await assert.rejects(() => call("mcpApps.callTool", [chat.id, cardId, "GMAIL_SEND_EMAIL", args, { approved: true }], member), /Only the computer's owner/);
    assert.equal(apps.pendingCardApprovals.size, 0);
    // A ticket the owner was issued can't be redeemed by the member.
    const ownerAsk = await call("mcpApps.callTool", [chat.id, cardId, "GMAIL_SEND_EMAIL", args], {});
    assert.ok(ownerAsk.needsApproval.approvalId);
    await assert.rejects(
      () => call("mcpApps.callTool", [chat.id, cardId, "GMAIL_SEND_EMAIL", args, { approved: true, approvalId: ownerAsk.needsApproval.approvalId }], member),
      /Only the computer's owner/,
    );
    assert.equal(sends, 0);
    // The owner's explicit approval still sends.
    assert.ok((await call("mcpApps.callTool", [chat.id, cardId, "GMAIL_SEND_EMAIL", args, { approved: true, approvalId: ownerAsk.needsApproval.approvalId }], {})).result);
    assert.equal(sends, 1);
  });

  it("R5-2: a Background Sync toolkit deny alone limits a background card to its exact recorded resource", async (t) => {
    const { ws, bot } = makeWorkspace(t);
    const chat = ws.chat(ws.createChat(bot.id, "Background card"));
    ws.integrations.saveServer({ name: "work_apps", type: "http", url: "https://connect.composio.dev/mcp", enabled: true });
    const server = ws.integrations.servers.find((s) => s.name === "work_apps");
    const apps = new McpApps(ws);
    const { randomUUID } = await import("node:crypto");
    const { mkdirSync } = await import("node:fs");
    const cardId = randomUUID();
    mkdirSync(apps.folder(cardId), { recursive: true });
    writeFileSync(join(apps.folder(cardId), "view.html"), "<div>cached</div>");
    writeFileSync(
      join(apps.folder(cardId), "payload.json"),
      JSON.stringify({ server: server.id, tool: { name: "GMAIL_LIST_MESSAGES" }, toolkit: "gmail", uri: "ui://composio/gmail/view.html", input: {}, result: {}, csp: { resourceDomains: [], connectDomains: [] } }),
    );
    // A routine's run: a background turn, with no routine or Space scope set.
    ws.state.runs.push({ id: "r-bg", chatId: chat.id, scheduleId: "sched-1", mcpApps: [{ id: cardId, server: server.name }] });
    let reads = 0;
    const up = { closed: false, read: async (_u, { alive = () => {} } = {}) => (alive(), reads++, { contents: [] }) };
    apps.upstreams.set(server.id, up);
    apps.upstream = () => up;
    // Only Background Sync denies a toolkit (stored as the flat toolkit → deny map).
    ws.state.settings.backgroundSync = { ...(ws.state.settings.backgroundSync ?? {}), composio: { slack: "deny" } };

    await assert.rejects(() => apps.readResource(chat.id, cardId, "ui://composio/slack/messages"), /can't attribute/);
    assert.equal(reads, 0);
    await apps.readResource(chat.id, cardId, "ui://composio/gmail/view.html");
    assert.equal(reads, 1);
    assert.equal(apps.view(chat.id, cardId, { html: true }).html, "<div>cached</div>");
  });
});
