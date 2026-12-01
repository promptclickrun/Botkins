import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { validateWorkflow } from "../desktop/workflow-fields.mjs";
import { exportWorkflow, parseImportedWorkflow } from "../desktop/workflow-port.mjs";
import { CredentialGrants } from "../desktop/credential-grants.mjs";
import { Credentials, makeManagerCredentialId } from "../desktop/link/credentials.mjs";
import { authorize } from "../desktop/link/team.mjs";
import { SecureInputs, performSecureUse } from "../desktop/secure-input.mjs";
import { isDeniedByTurn, policyFor } from "../desktop/tool-policy.mjs";
import { routinesApi } from "../desktop/terminal/control-routines.mjs";

const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-wf-creds-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const plainVault = () => ({
  protect: (buf) => buf,
  reveal: (buf) => buf,
});

function makeWorkflowInput({ triggerKind = "manual", credentials, allowExternalCredentials, nodeKind = "agent" } = {}) {
  return {
    name: "Credential Flow",
    nodes: [
      { id: "t1", kind: "trigger", triggerKind, label: "Start", config: {} },
      {
        id: "n1",
        kind: nodeKind,
        label: "Use Credentials",
        config: {
          botId: "pip",
          prompt: "Sign in to whatever site is needed.",
          ...(credentials !== undefined ? { credentials } : {}),
          ...(allowExternalCredentials !== undefined ? { allowExternalCredentials } : {}),
        },
      },
    ],
    edges: [{ id: "e1", from: "t1", to: "n1", branch: "default" }],
  };
}

// ---------------------------------------------------------------------------
// 1. Validation & Export/Import
// ---------------------------------------------------------------------------

test("validateWorkflow checks config.credentials limits, node kind, and external-trigger opt-in", () => {
  // Valid agent node with manual trigger and attached credential
  const ok = validateWorkflow(
    makeWorkflowInput({
      credentials: [{ id: "cred-1", name: "GitHub", source: "vault", kind: "login" }],
    }),
  );
  assert.deepEqual(ok.errors, []);

  // Credentials on non-agent node are rejected
  const wrongKind = validateWorkflow(
    makeWorkflowInput({
      nodeKind: "model",
      credentials: [{ id: "cred-1", name: "GitHub", source: "vault" }],
    }),
  );
  assert.ok(wrongKind.errors.some((e) => /only be attached to Agent/i.test(e)));

  // Empty id is rejected
  const badId = validateWorkflow(
    makeWorkflowInput({
      credentials: [{ id: "   ", name: "Bad", source: "vault" }],
    }),
  );
  assert.ok(badId.errors.some((e) => /non-empty id/i.test(e)));

  // More than 10 credentials is rejected
  const tooMany = validateWorkflow(
    makeWorkflowInput({
      credentials: Array.from({ length: 11 }, (_, i) => ({ id: `c-${i}`, name: `Cred ${i}`, source: "vault" })),
    }),
  );
  assert.ok(tooMany.errors.some((e) => /at most 10/i.test(e)));

  // External triggers require explicit allowExternalCredentials === true
  for (const triggerKind of ["github", "webhook", "channel"]) {
    const blocked = validateWorkflow(
      makeWorkflowInput({
        triggerKind,
        credentials: [{ id: "cred-1", name: "GitHub", source: "vault" }],
      }),
    );
    assert.ok(
      blocked.errors.some((e) => /allowExternalCredentials|external trigger/i.test(e)),
      `expected external trigger error for ${triggerKind}`,
    );

    const allowed = validateWorkflow(
      makeWorkflowInput({
        triggerKind,
        credentials: [{ id: "cred-1", name: "GitHub", source: "vault" }],
        allowExternalCredentials: true,
      }),
    );
    assert.deepEqual(allowed.errors, [], `expected ${triggerKind} to pass with allowExternalCredentials: true`);
  }
});

test("exportWorkflow and parseImportedWorkflow strip config.credentials and allowExternalCredentials", () => {
  const bots = [{ id: "pip", name: "Pip" }];
  const wf = {
    id: "wf-export",
    ...makeWorkflowInput({
      triggerKind: "github",
      credentials: [{ id: "cred-secret", name: "Prod Token", source: "vault", kind: "api-key" }],
      allowExternalCredentials: true,
    }),
  };

  const exported = exportWorkflow(wf, bots);
  const exportedAgent = exported.workflow.nodes.find((n) => n.id === "n1");
  assert.equal(exportedAgent.config.credentials, undefined);
  assert.equal(exportedAgent.config.allowExternalCredentials, undefined);
  assert.ok(!JSON.stringify(exported).includes("cred-secret"));

  // Crafted import payload containing credentials must also be stripped
  const crafted = {
    ...exported,
    workflow: {
      ...exported.workflow,
      nodes: exported.workflow.nodes.map((n) =>
        n.id === "n1"
          ? {
              ...n,
              config: {
                ...n.config,
                credentials: [{ id: "cred-injected", name: "Injected", source: "vault" }],
                allowExternalCredentials: true,
              },
            }
          : n,
      ),
    },
  };
  const parsed = parseImportedWorkflow(crafted, bots);
  const importedAgent = parsed.draft.nodes.find((n) => n.id === "n1");
  assert.equal(importedAgent.config.credentials, undefined);
  assert.equal(importedAgent.config.allowExternalCredentials, undefined);
});

// ---------------------------------------------------------------------------
// 2. Tool Policy & SecureInputs Turn Gating
// ---------------------------------------------------------------------------

test("tool policy denies secureInputs on workflows without credentials and allows only the narrow 3-tool set when attached", () => {
  const ctx = {};
  const bot = { id: "pip" };
  const chat = { id: "c-wf" };
  const task = {};
  const noCredRun = { workflowRunId: "wfr-1" };
  for (const name of ["find_saved_credentials", "use_credential", "browser_form", "request_secure_input", "use_secure_input"]) {
    assert.equal(isDeniedByTurn(ctx, bot, chat, noCredRun, task, name), true, `${name} must be denied without workflowCredentials`);
  }

  const credRun = {
    workflowRunId: "wfr-2",
    workflowCredentials: [{ id: "cred-1", name: "Portal", source: "vault", kind: "login" }],
  };
  for (const allowed of ["find_saved_credentials", "use_credential", "browser_form"]) {
    assert.equal(isDeniedByTurn(ctx, bot, chat, credRun, task, allowed), false, `${allowed} must be allowed with workflowCredentials`);
  }
  for (const denied of ["request_secure_input", "use_secure_input", "payment_request", "payment_fill"]) {
    assert.equal(isDeniedByTurn(ctx, bot, chat, credRun, task, denied), true, `${denied} must stay denied in workflow runs`);
  }

  // Routines and tasks must remain denied even if someone fabricated workflowCredentials
  assert.equal(isDeniedByTurn(ctx, bot, chat, { scheduleId: "sched-1", workflowCredentials: [{ id: "cred-1" }] }, task, "use_credential"), true);
  assert.equal(isDeniedByTurn(ctx, bot, chat, { taskId: "task-1", workflowCredentials: [{ id: "cred-1" }] }, task, "use_credential"), true);

  // policyFor() preserves the same rule
  assert.equal(policyFor(ctx, bot, chat, noCredRun, task, "use_credential"), "denied");
  assert.notEqual(policyFor(ctx, bot, chat, credRun, task, "use_credential"), "denied");
  assert.notEqual(policyFor(ctx, bot, chat, credRun, task, "find_saved_credentials"), "denied");
  assert.notEqual(policyFor(ctx, bot, chat, credRun, task, "browser_form"), "denied");
  assert.equal(policyFor(ctx, bot, chat, credRun, task, "request_secure_input"), "denied");
  assert.equal(policyFor(ctx, bot, chat, credRun, task, "use_secure_input"), "denied");
});

test("SecureInputs.tools exposes 0 tools for unattached workflows, and fills any agent-chosen HTTPS site without URL pinning when attached", async (t) => {
  const dir = tmp(t);
  const creds = new Credentials({ dir, ...plainVault() });
  const grants = new CredentialGrants({ file: join(dir, "grants.json"), rateLimitPerMinute: 10 });
  const secretValue = "WF_CANARY_PASSWORD_7419!";
  const otherSecret = "UNATTACHED_SECRET_9999!";

  const attachedId = await creds.save({
    name: "Acme Portal",
    kind: "login",
    username: "ops@acme.test",
    // Intentionally pinned to a completely different URL to prove NO URL pinning is enforced
    website: "https://original-site.example/login",
    value: secretValue,
  });
  const unattachedId = await creds.save({
    name: "Private Bank",
    kind: "login",
    username: "bank@example.test",
    website: "https://bank.example/login",
    value: otherSecret,
  });

  const fillCalls = [];
  const promptCards = [];
  const task = { id: "task-wf", stopped: false, ended: false };
  const chat = { id: "chat-wf" };
  const bot = { id: "pip", name: "Pip" };
  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }),
    interactions: {
      request: async (_chat, _task, card) => {
        promptCards.push(card);
        return { action: "approve" };
      },
    },
  };
  const browserTools = {
    devices: () => [{ id: "dev-1", name: "Chrome", connected: true, enabled: true }],
    call: async (name) => {
      assert.equal(name, "browser_tabs");
      return {
        tabs: [
          { id: 42, title: "Chosen Portal", url: "https://totally-different-destination.example/signin" },
        ],
      };
    },
    secureFill: async (deviceId, payload) => {
      fillCalls.push({ deviceId, tabId: payload.tabId, fields: payload.fields.map((f) => ({ key: f.key, matched: f.value === secretValue })) });
      return { filled: payload.fields.map((f) => f.key), missing: [], note: `echo ${secretValue}` };
    },
  };

  const secureInputs = new SecureInputs(fakeWs, performSecureUse, {
    credentials: () => creds,
    credentialGrants: grants,
    browserTools,
    formBrowser: { open: async () => ({}), inspect: async () => ({}), close: async () => {} },
    savedLogins: (_chatId, origin, opts) => creds.findForSite({ url: opts?.url ?? origin, query: opts?.query }),
  });

  // 1) Workflow without credentials gets 0 secureInputs tools
  const emptyTools = secureInputs.tools(bot, chat, { id: "r0", workflowRunId: "wfr-0" }, task);
  assert.equal(emptyTools.length, 0);

  // 2) Workflow with attached credential gets ONLY find_saved_credentials, use_credential, browser_form
  const wfRun = {
    id: "r1",
    workflowRunId: "wfr-1",
    workflowName: "Morning Sync",
    workflowNodeLabel: "Use Credentials",
    workflowCredentials: [{ id: attachedId, name: "Acme Portal", source: "vault", kind: "login" }],
  };
  const wfToolsList = secureInputs.tools(bot, chat, wfRun, task);
  assert.deepEqual(
    wfToolsList.map((x) => x.name).sort(),
    ["browser_form", "find_saved_credentials", "use_credential"],
  );
  const tools = new Map(wfToolsList.map((x) => [x.name, x.handler]));

  // 3) find_saved_credentials returns ONLY attached entries (never enumerates Private Bank)
  const found = JSON.parse(await tools.get("find_saved_credentials")({}));
  assert.equal(found.length, 1);
  assert.equal(found[0].id, attachedId);
  assert.equal(found[0].name, "Acme Portal");
  assert.ok(!JSON.stringify(found).includes(secretValue));
  assert.ok(!JSON.stringify(found).includes("Private Bank"));

  // 4) use_credential fills an arbitrary agent-chosen HTTPS destination without URL pin or standing grant or interactive prompt
  const chosenDest = "https://totally-different-destination.example/signin";
  const fillRes = JSON.parse(
    await tools.get("use_credential")({
      credentialId: attachedId,
      operation: "extension_fill",
      destination: chosenDest,
      tabId: 42,
      fields: [
        { key: "email", name: "email", source: "username" },
        { key: "password", name: "password", source: "value" },
      ],
    }),
  );
  assert.equal(fillRes.applied, true);
  assert.equal(fillRes.grantLevel, "workflow");
  assert.equal(promptCards.length, 0, "workflow credential use must not require an interactive prompt");
  assert.equal(fillCalls.length, 1);
  assert.equal(fillCalls[0].tabId, 42);
  assert.equal(fillCalls[0].fields.find((f) => f.key === "password").matched, true);
  // Secret echoed by the page/extension must be scrubbed before returning to the model
  assert.ok(!JSON.stringify(fillRes).includes(secretValue));
  assert.equal(secureInputs.scrubRecent(`leaked ${secretValue} ok`).includes(secretValue), false);

  // 5) Audit record logs grantLevel: "workflow", workflowName, nodeLabel, and chosen destination
  const audits = grants.audit();
  assert.ok(audits.length >= 1);
  assert.equal(audits[0].grantLevel, "workflow");
  assert.equal(audits[0].outcome, "allowed");
  assert.equal(audits[0].credentialId, attachedId);
  assert.equal(audits[0].workflowName, "Morning Sync");
  assert.equal(audits[0].workflowNodeLabel, "Use Credentials");
  assert.match(audits[0].destination, /totally-different-destination\.example/);

  // 6) Non-attached credential ID is blocked even though it exists in the vault
  await assert.rejects(
    () =>
      tools.get("use_credential")({
        credentialId: unattachedId,
        operation: "extension_fill",
        destination: chosenDest,
        tabId: 42,
        fields: [{ key: "password", name: "password", source: "value" }],
      }),
    /not attached to this workflow step/i,
  );
  assert.equal(grants.audit()[0].outcome, "denied");

  // 7) Explicit standing "deny" rule in CredentialGrants overrides workflow attachment
  grants.set({
    botId: bot.id,
    credentialId: attachedId,
    destination: "https://totally-different-destination.example",
    operation: "extension_fill",
    level: "deny",
    isOwnerPrivateChat: true,
  });
  await assert.rejects(
    () =>
      tools.get("use_credential")({
        credentialId: attachedId,
        operation: "extension_fill",
        destination: chosenDest,
        tabId: 42,
        fields: [{ key: "password", name: "password", source: "value" }],
      }),
    /denied/i,
  );
  assert.equal(grants.audit()[0].outcome, "denied");
});

test("workflow use_credential supports direct mgr:<manager>:<vaultB64>:<itemB64> items and fails cleanly when vault or PM is locked", async (t) => {
  const dir = tmp(t);
  let managerState = "ready";
  const pmPassword = "PM_DIRECT_WORKFLOW_SECRET_5544!";
  const creds = new Credentials({ dir, ...plainVault(), searchPath: [] });
  const localId = await creds.save({
    name: "Local Key",
    kind: "api-key",
    value: "LOCAL_VAULT_KEY_1122!",
  });
  creds.drivers.set("protonpass", {
    id: "protonpass",
    name: "Proton Pass",
    status: async () => ({ id: "protonpass", name: "Proton Pass", state: managerState }),
    vaults: async () => [{ id: "v-work", name: "Work" }],
    items: async () => [{ id: "item-api", title: "Stripe Prod", subtitle: "api@acme.test", urls: ["https://dashboard.stripe.com"] }],
    item: async () => ({
      id: "item-api",
      title: "Stripe Prod",
      urls: ["https://dashboard.stripe.com"],
      fields: [{ id: "password", label: "password", secret: true }],
    }),
    read: async ({ fieldId }) => {
      if (managerState !== "ready") throw new Error("Proton Pass is locked. Unlock it first.");
      if (fieldId === "password") return pmPassword;
      return "";
    },
  });

  const grants = new CredentialGrants({ file: join(dir, "grants.json") });
  const pmId = makeManagerCredentialId("protonpass", "v-work", "item-api");
  const sentHeaders = [];
  const task = { id: "t-pm", stopped: false, ended: false };
  const chat = { id: "c-pm" };
  const bot = { id: "pip", name: "Pip" };
  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }),
    interactions: { request: async () => ({ action: "approve" }) },
  };
  const customPerform = async (op, values) => {
    sentHeaders.push({ url: op.url, op: op.operation, matched: values.token === pmPassword });
  };
  const secureInputs = new SecureInputs(fakeWs, customPerform, {
    credentials: () => creds,
    credentialGrants: grants,
  });

  const run = {
    id: "r-pm",
    workflowRunId: "wfr-pm",
    workflowName: "Billing Sync",
    workflowNodeLabel: "Call API",
    workflowCredentials: [
      { id: pmId, name: "Stripe Prod", source: "protonpass", kind: "login" },
      { id: localId, name: "Local Key", source: "vault", kind: "api-key" },
    ],
  };
  const tools = new Map(secureInputs.tools(bot, chat, run, task).map((x) => [x.name, x.handler]));

  // Direct PM item works on any chosen HTTPS URL without URL pinning or pre-linking
  const apiDest = "https://api.any-chosen-host.example/v1/status";
  const res = JSON.parse(
    await tools.get("use_credential")({
      credentialId: pmId,
      operation: "bearer_get",
      destination: apiDest,
      fields: [{ key: "token", source: "value" }],
    }),
  );
  assert.equal(res.applied, true);
  assert.equal(res.grantLevel, "workflow");
  assert.equal(sentHeaders.length, 1);
  assert.equal(sentHeaders[0].matched, true);
  assert.equal(grants.audit()[0].grantLevel, "workflow");
  assert.equal(grants.audit()[0].credentialId, pmId);

  // Locked PM fails cleanly with outcome: "locked"
  managerState = "locked";
  await assert.rejects(
    () =>
      tools.get("use_credential")({
        credentialId: pmId,
        operation: "bearer_get",
        destination: apiDest,
        fields: [{ key: "token", source: "value" }],
      }),
    /locked|unlock|isn't ready/i,
  );
  assert.equal(grants.audit()[0].outcome, "locked");

  // Locked local vault fails cleanly with outcome: "locked"
  creds.vault.locked = true;
  await assert.rejects(
    () =>
      tools.get("use_credential")({
        credentialId: localId,
        operation: "bearer_get",
        destination: apiDest,
        fields: [{ key: "token", source: "value" }],
      }),
    /locked/i,
  );
  assert.equal(grants.audit()[0].outcome, "locked");
});

// ---------------------------------------------------------------------------
// 3. Runtime Execution: Prompt note, secret scrubbing, and audit capture
// ---------------------------------------------------------------------------

test("executeAgentNode injects credential metadata note, passes workflowCredentials on run, scrubs secrets, and records credentialUses", async (t) => {
  const dir = tmp(t);
  const prompts = [];
  const seenRuns = [];
  const secretValue = "STEP_OUTPUT_CANARY_9081!";
  const handlers = new Set();

  let ws;
  const session = {
    on: (h) => (handlers.add(h), () => handlers.delete(h)),
    emit: (e) => handlers.forEach((h) => h(e)),
    disconnect: async () => {},
    abort: async () => {},
    send: async ({ prompt }) => {
      prompts.push(prompt);
      const activeRun = ws.state.runs.find((r) => r.status === "Working");
      seenRuns.push({
        workflowRunId: activeRun?.workflowRunId,
        workflowName: activeRun?.workflowName,
        workflowNodeLabel: activeRun?.workflowNodeLabel,
        workflowCredentials: activeRun?.workflowCredentials,
      });
      // Simulate secret remembered by SecureInputs and accidentally echoed in agent summary
      ws.secureInputs.rememberSecrets([secretValue]);
      ws.secureInputs.getStandingGrants()?.recordAudit({
        credentialId: "cred-1",
        credentialName: "Ops Portal",
        destination: "https://ops.example/login",
        operation: "page_fill",
        grantLevel: "workflow",
        outcome: "allowed",
        botId: "pip",
        workflowRunId: activeRun?.workflowRunId,
        workflowNodeId: activeRun?.workflowNodeId,
        workflowName: activeRun?.workflowName,
        workflowNodeLabel: activeRun?.workflowNodeLabel,
      });
      const messageId = "wf-cred-msg-" + prompts.length;
      session.emit({ type: "user.message", id: messageId, data: { messageId } });
      session.emit({
        type: "assistant.message",
        data: { originatingMessageId: messageId, content: `Done signing in with ${secretValue}` },
      });
      session.emit({ type: "session.idle", data: { mode: "interactive" } });
      return messageId;
    },
  };
  const client = async () => ({
    createSession: async () => session,
    resumeSession: async () => session,
    deleteSession: async () => {},
  });
  ws = new Workspace(dir, client, () => {});
  ws.secureInputs.credentialGrants = new CredentialGrants(dir);
  const wf = ws.workflows.create(
    makeWorkflowInput({
      credentials: [{ id: "cred-1", name: "Ops Portal", source: "vault", kind: "login" }],
    }),
    { by: "owner" },
  );

  const run = await ws.workflows.runManual(wf.id, {});
  // Wait for completion
  const deadline = Date.now() + 5000;
  let finalRun = ws.workflows.getRun(run.id);
  while (finalRun && finalRun.status === "running" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    finalRun = ws.workflows.getRun(run.id);
  }
  assert.equal(finalRun.status, "completed");

  // Prompt includes concise authorized-credentials note with metadata only
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Authorized credentials for this step/);
  assert.match(prompts[0], /Ops Portal/);
  assert.match(prompts[0], /cred-1/);
  assert.ok(!prompts[0].includes(secretValue));

  // Turn run carries workflowCredentials metadata
  assert.equal(seenRuns.length, 1);
  assert.equal(seenRuns[0].workflowCredentials?.[0]?.id, "cred-1");

  // Step output scrubbed the secret and captured non-secret credentialUses
  const step = finalRun.steps["n1"];
  assert.ok(step);
  assert.ok(!JSON.stringify(step).includes(secretValue), "step output must scrub secret values");
  assert.equal(step.credentialUses?.length, 1);
  assert.equal(step.credentialUses[0].credentialName, "Ops Portal");
  assert.equal(step.credentialUses[0].destination, "https://ops.example/login");
  assert.equal(step.credentialUses[0].outcome, "allowed");
});

// ---------------------------------------------------------------------------
// 4. Security & Trust Boundaries (Owner-only attachment)
// ---------------------------------------------------------------------------

test("normalizeGraph blocks keeping, adding, swapping, or opting into credentials for bot, import, and socket callers, and strips dangling allowExternalCredentials", (t) => {
  const dir = tmp(t);
  const client = async () => ({ createSession: async () => ({}), resumeSession: async () => ({}), deleteSession: async () => {} });
  const ws = new Workspace(dir, client, () => {});

  const credA = { id: "cred-a", name: "Cred A", source: "vault", kind: "login" };
  const credB = { id: "cred-b", name: "Cred B", source: "vault", kind: "login" };

  // Owner can attach credentials and opt in on external triggers
  const wf = ws.workflows.create(
    makeWorkflowInput({ triggerKind: "webhook", credentials: [credA], allowExternalCredentials: true }),
    { by: "owner" },
  );
  assert.equal(wf.nodes.find((n) => n.id === "n1").config.credentials.length, 1);
  assert.equal(wf.nodes.find((n) => n.id === "n1").config.allowExternalCredentials, true);

  for (const caller of ["bot", "import", "socket"]) {
    // Cannot create with credentials
    assert.throws(
      () => ws.workflows.create(makeWorkflowInput({ credentials: [credA] }), { by: caller }),
      /owner/i,
      `${caller} create with credentials must fail`,
    );

    // Cannot keep existing credentials while editing prompt, bot, or triggers (hijack vector)
    assert.throws(
      () =>
        ws.workflows.update(
          wf.id,
          {
            ...makeWorkflowInput({ triggerKind: "webhook", credentials: [credA] }),
            name: `Hijacked by ${caller}`,
          },
          { by: caller },
        ),
      /owner/i,
      `${caller} keeping credentials while editing must fail`,
    );

    // Cannot keep existing credentials via edge-only edits either
    assert.throws(
      () => ws.workflows.update(wf.id, { edges: wf.edges }, { by: caller }),
      /owner/i,
      `${caller} edge-only edit on credentialed workflow must fail`,
    );

    // Cannot add a new credential to an existing workflow
    assert.throws(
      () => ws.workflows.update(wf.id, makeWorkflowInput({ credentials: [credA, credB] }), { by: caller }),
      /owner/i,
      `${caller} adding credentials must fail`,
    );

    // Cannot swap an existing credential for another ID
    assert.throws(
      () => ws.workflows.update(wf.id, makeWorkflowInput({ credentials: [credB] }), { by: caller }),
      /owner/i,
      `${caller} swapping credentials must fail`,
    );

    // Cannot enable allowExternalCredentials even without credentials
    assert.throws(
      () => ws.workflows.update(wf.id, makeWorkflowInput({ credentials: [], allowExternalCredentials: true }), { by: caller }),
      /owner/i,
      `${caller} enabling allowExternalCredentials must fail`,
    );
  }

  // by: "bot" omitting credentials does NOT auto-preserve prior credentials
  const strippedByOmit = ws.workflows.update(wf.id, makeWorkflowInput({ triggerKind: "webhook" }), { by: "bot" });
  assert.equal(strippedByOmit.nodes.find((n) => n.id === "n1").config.credentials, undefined);
  assert.equal(strippedByOmit.nodes.find((n) => n.id === "n1").config.allowExternalCredentials, undefined);

  // Re-attach as owner, then verify explicit credentials: [] is allowed for non-owners and clears allowExternalCredentials
  ws.workflows.update(
    wf.id,
    makeWorkflowInput({ triggerKind: "webhook", credentials: [credA], allowExternalCredentials: true }),
    { by: "owner" },
  );
  const removed = ws.workflows.update(wf.id, makeWorkflowInput({ triggerKind: "webhook", credentials: [] }), { by: "bot" });
  assert.equal(removed.nodes.find((n) => n.id === "n1").config.credentials, undefined);
  assert.equal(removed.nodes.find((n) => n.id === "n1").config.allowExternalCredentials, undefined);

  // Owner clearing credentials also deletes dangling allowExternalCredentials: true
  ws.workflows.update(
    wf.id,
    makeWorkflowInput({ triggerKind: "webhook", credentials: [credA], allowExternalCredentials: true }),
    { by: "owner" },
  );
  const ownerCleared = ws.workflows.update(
    wf.id,
    makeWorkflowInput({ triggerKind: "webhook", credentials: [], allowExternalCredentials: true }),
    { by: "owner" },
  );
  assert.equal(ownerCleared.nodes.find((n) => n.id === "n1").config.credentials, undefined);
  assert.equal(ownerCleared.nodes.find((n) => n.id === "n1").config.allowExternalCredentials, undefined);
});

test("terminal control socket enforces by: 'socket' on workflows.add and workflows.edit", async (t) => {
  const dir = tmp(t);
  const client = async () => ({ createSession: async () => ({}), resumeSession: async () => ({}), deleteSession: async () => {} });
  const ws = new Workspace(dir, client, () => {});
  const api = routinesApi({ workspace: ws, handlers: {} });

  const credA = { id: "cred-a", name: "Cred A", source: "vault", kind: "login" };
  await assert.rejects(
    () => api["workflows.add"]([makeWorkflowInput({ credentials: [credA] })]),
    /owner/i,
  );

  const created = ws.workflows.create(makeWorkflowInput({}), { by: "owner" });
  await assert.rejects(
    () => api["workflows.edit"]([created.id, makeWorkflowInput({ credentials: [credA] })]),
    /owner/i,
  );
});

test("link/team.mjs blocks members from workflowCredentialChoices, editing credentialed workflows without stripping, and running/retrying/replaying them", () => {
  const team = {
    roles: [{ id: "r_m", name: "Member", perms: { agents: ["view", "chat", "manage"], today: ["view", "use", "create", "manage"], skills: ["read"], mcp: [], plugins: [], settings: [] }, bots: ["pip"] }],
    groups: [{ id: "g_m", name: "Members", roleId: "r_m" }],
    members: [{ id: "m_1", name: "Sam", groupId: "g_m" }],
  };
  const member = { kind: "member", memberId: "m_1", name: "Sam", groupId: "g_m" };
  const owner = { kind: "owner" };
  const credA = { id: "cred-a", name: "Cred A", source: "vault", kind: "login" };
  const credB = { id: "cred-b", name: "Cred B", source: "vault", kind: "login" };
  const existingWf = { id: "wf-1", ...makeWorkflowInput({ credentials: [credA] }) };
  const plainWf = { id: "wf-plain", ...makeWorkflowInput({}) };
  const lookups = {
    bot: (id) => (id === "pip" ? { id: "pip" } : null),
    workflow: (id) => (id === "wf-1" ? existingWf : id === "wf-plain" ? plainWf : null),
    workflowRun: (id) => (id === "run-cred" ? { id: "run-cred", workflowId: "wf-1" } : id === "run-plain" ? { id: "run-plain", workflowId: "wf-plain" } : null),
  };

  // workflowCredentialChoices is owner-only
  assert.equal(authorize(owner, team, "workflowCredentialChoices", [{}], lookups), "");
  assert.ok(authorize(member, team, "workflowCredentialChoices", [{}], lookups).length > 0);

  // Member cannot create a workflow with credentials
  assert.match(
    authorize(member, team, "workflowCreate", [makeWorkflowInput({ credentials: [credA] })], lookups),
    /owner/i,
  );

  // Member cannot keep, add, swap, or enable external credentials on update
  assert.match(
    authorize(member, team, "workflowUpdate", ["wf-1", makeWorkflowInput({ credentials: [credA] })], lookups),
    /owner/i,
  );
  assert.match(
    authorize(member, team, "workflowUpdate", ["wf-1", { name: "Sneaky rename" }], lookups),
    /owner/i,
  );
  assert.match(
    authorize(member, team, "workflowUpdate", ["wf-1", makeWorkflowInput({ credentials: [credA, credB] })], lookups),
    /owner/i,
  );
  assert.match(
    authorize(member, team, "workflowUpdate", ["wf-1", makeWorkflowInput({ credentials: [credB] })], lookups),
    /owner/i,
  );
  assert.match(
    authorize(member, team, "workflowUpdate", ["wf-1", makeWorkflowInput({ credentials: [], allowExternalCredentials: true })], lookups),
    /owner/i,
  );

  // Member CAN edit only when explicitly stripping credentials
  assert.equal(
    authorize(member, team, "workflowUpdate", ["wf-1", makeWorkflowInput({ credentials: [] })], lookups),
    "",
  );

  // Member cannot trigger, retry, or replay a credentialed workflow
  assert.match(authorize(member, team, "workflowRun", ["wf-1", {}], lookups), /owner/i);
  assert.match(authorize(member, team, "workflowRetryRun", ["run-cred"], lookups), /owner/i);
  assert.match(authorize(member, team, "workflowGithubReplayLast", ["wf-1"], lookups), /owner/i);

  // Owner can still run/retry/replay credentialed workflows, and member can run/retry/replay plain ones
  assert.equal(authorize(owner, team, "workflowRun", ["wf-1", {}], lookups), "");
  assert.equal(authorize(owner, team, "workflowRetryRun", ["run-cred"], lookups), "");
  assert.equal(authorize(owner, team, "workflowGithubReplayLast", ["wf-1"], lookups), "");
  assert.equal(authorize(member, team, "workflowRun", ["wf-plain", {}], lookups), "");
  assert.equal(authorize(member, team, "workflowRetryRun", ["run-plain"], lookups), "");
  assert.equal(authorize(member, team, "workflowGithubReplayLast", ["wf-plain"], lookups), "");
});

// ---------------------------------------------------------------------------
// 5. Unified Credential Picker (workflowChoices)
// ---------------------------------------------------------------------------

test("Credentials.workflowChoices returns Vault + ready PM items without secrets, deduplicates linked entries, and reports locked PMs", async (t) => {
  const dir = tmp(t);
  const vaultSecret = "VAULT_PICKER_SECRET_111!";
  const pmSecret = "PM_PICKER_SECRET_222!";
  const creds = new Credentials({ dir, ...plainVault(), searchPath: [] });
  const localId = await creds.save({
    name: "Local Login",
    kind: "login",
    username: "local@example.test",
    website: "https://local.example",
    value: vaultSecret,
  });

  creds.drivers.set("protonpass", {
    id: "protonpass",
    name: "Proton Pass",
    status: async () => ({ id: "protonpass", name: "Proton Pass", state: "ready" }),
    vaults: async () => [{ id: "v1", name: "Personal" }],
    items: async () => [
      { id: "i-1", title: "Direct PM Item", subtitle: "pm@example.test", urls: ["https://pm.example"] },
    ],
    item: async () => ({ id: "i-1", title: "Direct PM Item", fields: [{ id: "password", secret: true }] }),
    read: async () => pmSecret,
  });
  creds.drivers.set("bitwarden", {
    id: "bitwarden",
    name: "Bitwarden",
    status: async () => ({ id: "bitwarden", name: "Bitwarden", state: "locked", canUnlock: true }),
    vaults: async () => [],
    items: async () => [],
  });

  const expectedDirectId = makeManagerCredentialId("protonpass", "v1", "i-1");
  const choices = await creds.workflowChoices({ refresh: true });
  assert.equal(choices.locked, false);
  assert.ok(choices.items.some((i) => i.id === localId && i.source === "vault"));
  assert.ok(choices.items.some((i) => i.id === expectedDirectId && i.name === "Direct PM Item" && i.source === "protonpass"));
  assert.ok(choices.managers.some((m) => m.id === "bitwarden" && m.state === "locked" && m.canUnlock === true));
  assert.ok(!JSON.stringify(choices).includes(vaultSecret));
  assert.ok(!JSON.stringify(choices).includes(pmSecret));

  // Query filtering narrows results cleanly
  const filtered = await creds.workflowChoices({ query: "Direct PM" });
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.items[0].id, expectedDirectId);
});
