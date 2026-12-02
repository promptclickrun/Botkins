// A2UI v1.0 host tests:
// - schema validation (good & bad payloads, v1.0 theme rejection, size caps, unknown components)
// - data binding, JSON Pointer updates, Basic Catalog functions & @checks
// - bot tool (`render_ui`) creation + live updateDataModel / updateComponents + ownership
// - workflow Output step (`a2ui`) templating + validation
// - action routing: (a) owning bot turn, (b) built-in dispatch/dismiss + owner ACL, (c) workflow resume/trigger
// - idempotency per (surfaceId, actionId)
// - desktop/link/a2ui.mjs <-> mobile/link-host/a2ui.mjs byte-for-byte parity
// - Desktop React SSR render test (Basic Catalog components, rich-cards-off fallback, unsafe URL blocking)
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_BOTKINS_CATALOG_ID,
  A2UI_HERO_TONES,
  A2UI_HERO_VARIANTS,
  A2UI_SUPPORTED_CATALOG_IDS,
  A2UI_VERSION,
  applyA2uiMessages,
  buildCallAgentFunctionEnvelope,
  buildRendererActionEnvelope,
  buildRendererFunctionResponseEnvelope,
  evaluateChecks,
  executeRendererFunctionCall,
  findNextPendingCardDeckIndex,
  getA2uiRendererCapabilities,
  getDailyBriefNowMinutes,
  hasUnsupportedA2uiComponent,
  interpolateA2uiTemplate,
  isCardDeckStepResolved,
  isDestructiveA2uiAction,
  isSafeA2uiMediaUrl,
  isSafeA2uiUrl,
  lookupCatalogFunction,
  normalizeA2uiTable,
  parseSpaceDeepLink,
  resolveAccessibleSpace,
  resolveActionConfirmConfig,
  resolveDailyBrief,
  stackA2uiTable,
  resolveDynamicString,
  summarizeA2uiSurface,
  validateA2uiActionPayload,
  validateA2uiMessage,
  validateA2uiMessages,
  validateA2uiPatchDataPayload,
  validateCatalogDefinition,
  validateRendererToAgentMessage,
} from "../desktop/link/a2ui.mjs";
import {
  a2uiTools,
  applyBotA2uiMessages,
  attachRunA2uiSurfaces,
  handleChatA2uiAction,
  handleChatA2uiFunction,
  handleChatA2uiPatchData,
  hasPendingRunA2uiSurfaces,
  settleAgentFunctionResponse,
  waitForRendererFunctionResponse,
} from "../desktop/a2ui-host.mjs";
import { finishReply } from "../desktop/transcript.mjs";
import { SILENT } from "../desktop/link/silent-reply.mjs";
import { Workflows } from "../desktop/workflows.mjs";
import { validateWorkflow } from "../desktop/workflow-fields.mjs";
import { remoteArgs } from "../desktop/link/methods.mjs";
import { authorize } from "../desktop/link/team.mjs";

// ── Parity between desktop/link and mobile/link-host ───────────────────────

test("mirror drift: desktop/desktop/link and mobile/link-host A2UI & catalog files are byte-identical", () => {
  for (const file of ["a2ui.mjs", "a2ui.d.mts", "a2ui-botkins-catalog.json", "avatar-activity.mjs", "avatar-activity.d.mts", "methods.mjs", "team.mjs", "server.mjs"]) {
    const d = readFileSync(new URL("../desktop/link/" + file, import.meta.url));
    const m = readFileSync(new URL("../../mobile/link-host/" + file, import.meta.url));
    assert.equal(Buffer.compare(d, m), 0, `${file} drifted between desktop/desktop/link and mobile/link-host`);
  }
});

// ── Schema validation (good & bad payloads) ────────────────────────────────

test("validates single-message A2UI v1.0 createSurface with Basic Catalog components and dataModel", () => {
  const msg = {
    version: "1.0",
    createSurface: {
      surfaceId: "deploy-confirm",
      catalogId: A2UI_BASIC_CATALOG_ID,
      sendDataModel: true,
      components: [
        { id: "root", component: "Column", children: ["title", "env", "confirm_chk", "actions"] },
        { id: "title", component: "Text", text: { "@call": "formatString", args: { value: "Deploy ${/service}" } }, variant: "body" },
        {
          id: "env",
          component: "ChoicePicker",
          label: "Target environment",
          variant: "mutuallyExclusive",
          displayStyle: "chips",
          options: [
            { label: "Staging", value: "staging" },
            { label: "Production", value: "prod" },
          ],
          value: { "@path": "/env" },
        },
        { id: "confirm_chk", component: "CheckBox", label: "Run smoke tests", value: { "@path": "/smoke" } },
        { id: "actions", component: "Row", children: ["go_btn", "cancel_btn"] },
        {
          id: "go_btn",
          component: "Button",
          child: "go_lbl",
          variant: "primary",
          action: {
            event: {
              name: "deploy",
              userMessage: "Deploy now",
              context: { service: { "@path": "/service" }, env: { "@path": "/env" } },
            },
          },
        },
        { id: "go_lbl", component: "Text", text: "Deploy" },
        {
          id: "cancel_btn",
          component: "Button",
          child: "cancel_lbl",
          variant: "borderless",
          action: { event: { name: "dismiss" } },
        },
        { id: "cancel_lbl", component: "Text", text: "Dismiss" },
      ],
      dataModel: { service: "relay", env: ["staging"], smoke: true },
    },
  };

  const validated = validateA2uiMessages([msg]);
  assert.equal(validated.length, 1);
  const applied = applyA2uiMessages([], [msg], { botId: "bot-1" });
  assert.deepEqual(applied.createdIds, ["deploy-confirm"]);
  const surface = applied.surfaces.get("deploy-confirm");
  assert.equal(surface.version, A2UI_VERSION);
  assert.equal(resolveDynamicString(surface.components[1].text, surface.dataModel), "Deploy relay");
  const summary = summarizeA2uiSurface(surface);
  assert.ok(summary.lines.includes("Deploy relay"));
  assert.equal(summary.actions.length, 2);
  assert.equal(summary.actions[0].label, "Deploy");
});

test("rejects invalid A2UI payloads (wrong version, v0.9 theme, unknown component, missing root, cycles, prototype pollution)", () => {
  // Wrong version
  assert.throws(() => validateA2uiMessage({ version: "0.9", createSurface: { surfaceId: "s1" } }), /Unsupported A2UI version/);
  // v1.0 forbids createSurface.theme
  assert.throws(
    () =>
      validateA2uiMessage({
        version: "1.0",
        createSurface: {
          surfaceId: "s1",
          theme: { primaryColor: "#ff0000" },
          components: [{ id: "root", component: "Text", text: "hi" }],
        },
      }),
    /must not include "theme"/,
  );
  // Unknown component rejected by default
  assert.throws(
    () =>
      validateA2uiMessage({
        version: "1.0",
        createSurface: {
          surfaceId: "s1",
          components: [{ id: "root", component: "ScriptTag", code: "alert(1)" }],
        },
      }),
    /unsupported component "ScriptTag"/,
  );
  // Missing root
  assert.throws(
    () =>
      applyA2uiMessages([], [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s-no-root",
            components: [{ id: "not-root", component: "Text", text: "orphan" }],
          },
        },
      ]),
    /id "root"/,
  );
  // Missing referenced child
  assert.throws(
    () =>
      applyA2uiMessages([], [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s-missing-child",
            components: [{ id: "root", component: "Card", child: "does-not-exist" }],
          },
        },
      ]),
    /missing child "does-not-exist"/,
  );
  // Cycle detection
  assert.throws(
    () =>
      applyA2uiMessages([], [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s-cycle",
            components: [
              { id: "root", component: "Card", child: "c1" },
              { id: "c1", component: "Card", child: "root" },
            ],
          },
        },
      ]),
    /cycle/,
  );
  // Duplicate createSurface without deleteSurface
  const first = applyA2uiMessages([], [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "dup",
        components: [{ id: "root", component: "Text", text: "first" }],
      },
    },
  ]);
  assert.throws(
    () =>
      applyA2uiMessages([...first.surfaces.values()], [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "dup",
            components: [{ id: "root", component: "Text", text: "second" }],
          },
        },
      ]),
    /INTEGRITY_ERROR/,
  );
  // Prototype pollution rejected
  assert.throws(
    () =>
      validateA2uiMessage({
        version: "1.0",
        createSurface: {
          surfaceId: "s-proto",
          components: [{ id: "root", component: "Text", text: "hi" }],
          dataModel: JSON.parse('{"__proto__":{"polluted":true}}'),
        },
      }),
    /Forbidden property name/,
  );
  // Unsafe URL schemes rejected
  assert.equal(isSafeA2uiUrl("javascript:alert(1)"), false);
  assert.equal(isSafeA2uiUrl("file:///etc/passwd"), false);
  assert.equal(isSafeA2uiUrl("data:text/html,<script>alert(1)</script>"), false);
  assert.equal(isSafeA2uiUrl("https://botkins.app"), true);
});

test("evaluates Basic Catalog validation functions and @checks", () => {
  const emailComp = {
    id: "email",
    component: "TextField",
    label: "Email",
    value: { "@path": "/email" },
    "@checks": [
      { condition: { "@call": "required", args: { value: { "@path": "/email" } } }, message: "Required" },
      { condition: { "@call": "email", args: { value: { "@path": "/email" } } }, message: "Must be email" },
    ],
  };
  assert.deepEqual(evaluateChecks(emailComp, { email: "" }), ["Required", "Must be email"]);
  assert.deepEqual(evaluateChecks(emailComp, { email: "nope" }), ["Must be email"]);
  assert.deepEqual(evaluateChecks(emailComp, { email: "colt@example.com" }), []);
});

// ── Host bot tool + surface lifecycle + action routing + idempotency ───────

function makeFakeWorkspace() {
  const saved = { count: 0 };
  const submitted = [];
  const ws = {
    closing: false,
    active: new Map(),
    state: {
      bots: [
        { id: "bot-alfie", name: "Alfie" },
        { id: "bot-glory", name: "Glory" },
      ],
      chats: [
        {
          id: "chat-main",
          botId: "bot-alfie",
          main: true,
          title: "Alfie",
          messages: [],
          time: Date.now(),
        },
      ],
      runs: [],
      workflows: [],
      workflowRuns: [],
    },
    events: {
      emitted: [],
      emit(name, data) {
        this.emitted.push({ name, data });
      },
      on() {},
    },
    chat(id) {
      const c = this.state.chats.find((x) => x.id === id);
      if (!c) throw new Error("Chat not found: " + id);
      return c;
    },
    createChat(botId, title) {
      const id = "chat-" + (this.state.chats.length + 1);
      this.state.chats.push({ id, botId, title, messages: [], time: Date.now() });
      return id;
    },
    submit(chatId, prompt, opts) {
      submitted.push({ chatId, prompt, opts });
      return Promise.resolve();
    },
    save() {
      saved.count++;
    },
    memberAuthor(id) {
      return { memberId: id, name: "Member " + id };
    },
    teamOf() {
      return {
        roles: [
          { id: "r_guest", name: "Guest", perms: { agents: ["view", "chat"], today: ["view"] }, bots: "all" },
          { id: "r_collab", name: "Collaborator", perms: { agents: ["view", "chat"], today: ["view", "use"] }, bots: "all" },
        ],
        groups: [
          { id: "g_guest", name: "Guests", roleId: "r_guest" },
          { id: "g_collab", name: "Collabs", roleId: "r_collab" },
        ],
        members: [
          { id: "m_guest", name: "Guest Member", groupId: "g_guest" },
          { id: "m_collab", name: "Collab Member", groupId: "g_collab" },
        ],
      };
    },
  };
  ws.workflows = new Workflows(ws, { githubAuth: { status: async () => ({ installed: false }) } });
  return { ws, saved, submitted };
}

test("render_ui creates, attaches to message, updates live by same bot, and blocks other bots", async () => {
  const { ws } = makeFakeWorkspace();
  const chat = ws.chat("chat-main");
  const bot = ws.state.bots[0];
  const run = { id: "run-1", chatId: chat.id, status: "Working" };
  const task = { stopped: false, run };
  ws.state.runs.push(run);
  ws.active.set(chat.id, task);

  const tools = a2uiTools(ws, bot, chat, run, task);
  assert.equal(tools.length, 2);
  assert.equal(tools[0].name, "render_ui");
  assert.equal(tools[1].name, "a2ui_respond");

  const resRaw = await tools[0].handler({
    messages: [
      {
        version: "1.0",
        createSurface: {
          surfaceId: "live-status",
          sendDataModel: true,
          components: [
            { id: "root", component: "Column", children: ["txt", "btn"] },
            { id: "txt", component: "Text", text: { "@path": "/status" } },
            { id: "btn", component: "Button", child: "btn_t", action: { event: { name: "refresh" } } },
            { id: "btn_t", component: "Text", text: "Refresh" },
          ],
          dataModel: { status: "Building..." },
        },
      },
    ],
  });
  const res = JSON.parse(resRaw);
  assert.deepEqual(res.created, ["live-status"]);
  assert.equal(run.a2uiSurfaces.length, 1);

  // Attach to committed assistant message when turn finishes
  attachRunA2uiSurfaces(chat, run, bot.id);
  assert.equal(run.a2uiSurfaces, undefined);
  assert.equal(chat.messages.length, 1);
  assert.equal(chat.messages[0].a2uiSurfaces.length, 1);
  assert.equal(chat.messages[0].text, "Building...");
  // The text only repeats the card, so the chat shows just the card (notifications still use the text).
  assert.equal(chat.messages[0].textFromCards, true);

  // Same bot can updateDataModel in a later turn
  const run2 = { id: "run-2", chatId: chat.id, status: "Working" };
  applyBotA2uiMessages(ws, bot, chat, run2, [
    { version: "1.0", updateDataModel: { surfaceId: "live-status", path: "/status", value: "Passed!" } },
  ]);
  assert.equal(chat.messages[0].a2uiSurfaces[0].dataModel.status, "Passed!");

  // Different bot cannot overwrite another bot's surface
  assert.throws(
    () =>
      applyBotA2uiMessages(ws, ws.state.bots[1], chat, run2, [
        { version: "1.0", updateDataModel: { surfaceId: "live-status", path: "/status", value: "Hijacked" } },
      ]),
    /belongs to another bot/,
  );
});

test("action routing: bot turn + dataModel + idempotency per (surfaceId, actionId)", () => {
  const { ws, submitted } = makeFakeWorkspace();
  const chat = ws.chat("chat-main");
  const applied = applyA2uiMessages([], [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "form-1",
        sendDataModel: true,
        components: [
          { id: "root", component: "Column", children: ["f", "b"] },
          { id: "f", component: "TextField", label: "Note", value: { "@path": "/note" } },
          { id: "b", component: "Button", child: "bt", action: { event: { name: "save_note", context: { note: { "@path": "/note" } } } } },
          { id: "bt", component: "Text", text: "Save" },
        ],
        dataModel: { note: "" },
      },
    },
  ], { botId: "bot-alfie" });

  chat.messages.push({ role: "assistant", text: "Form", time: Date.now(), a2uiSurfaces: [applied.surfaces.get("form-1")] });

  const first = handleChatA2uiAction(ws, chat.id, {
    surfaceId: "form-1",
    sourceComponentId: "b",
    name: "save_note",
    actionId: "act-1",
    context: { note: "Ship v1" },
    dataModel: { note: "Ship v1" },
  });
  assert.equal(first.ok, true);
  assert.equal(first.idempotent, false);
  assert.equal(first.route, "bot");
  assert.equal(submitted.length, 1);
  assert.match(submitted[0].prompt, /"save_note"/);
  assert.match(submitted[0].prompt, /"dataModel"/);
  assert.match(submitted[0].prompt, /Ship v1/);

  // Re-sending same actionId is idempotent — does NOT trigger a second turn
  const second = handleChatA2uiAction(ws, chat.id, {
    surfaceId: "form-1",
    sourceComponentId: "b",
    name: "save_note",
    actionId: "act-1",
    context: { note: "Ship v1" },
  });
  assert.equal(second.ok, true);
  assert.equal(second.idempotent, true);
  assert.equal(submitted.length, 1);
});

test("action routing: built-in dispatch/dismiss enforces owner ACL and is idempotent", () => {
  const { ws, submitted } = makeFakeWorkspace();
  const chat = ws.chat("chat-main");
  const applied = applyA2uiMessages([], [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "triage-1",
        components: [
          { id: "root", component: "Row", children: ["d_btn", "x_btn"] },
          { id: "d_btn", component: "Button", child: "d_lbl", variant: "primary", action: { event: { name: "dispatch" } } },
          { id: "d_lbl", component: "Text", text: "Dispatch to Glory" },
          { id: "x_btn", component: "Button", child: "x_lbl", action: { event: { name: "dismiss" } } },
          { id: "x_lbl", component: "Text", text: "Dismiss" },
        ],
        dataModel: {},
      },
    },
  ], {
    botId: "bot-alfie",
    dispatch: { botName: "Glory", chatTitle: "Fix #400", prompt: "Fix issue #400" },
  });
  chat.messages.push({ role: "assistant", text: "Triage", time: Date.now(), a2uiSurfaces: [applied.surfaces.get("triage-1")] });

  // Non-owner member cannot run built-in dispatch
  assert.throws(
    () => handleChatA2uiAction(ws, chat.id, { surfaceId: "triage-1", sourceComponentId: "d_btn", name: "dispatch", actionId: "d1" }, "member:m1"),
    /Only the host owner/,
  );

  // Owner dispatches -> creates chat with Glory & submits prompt
  const dispatched = handleChatA2uiAction(ws, chat.id, { surfaceId: "triage-1", sourceComponentId: "d_btn", name: "dispatch", actionId: "d1" }, "owner");
  assert.equal(dispatched.route, "builtin");
  assert.equal(dispatched.state, "dispatched");
  assert.equal(dispatched.botName, "Glory");
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].prompt, "Fix issue #400");

  // Second dispatch with different actionId still returns alreadyDispatched without creating a second chat
  const again = handleChatA2uiAction(ws, chat.id, { surfaceId: "triage-1", sourceComponentId: "d_btn", name: "dispatch", actionId: "d2" }, "owner");
  assert.equal(again.alreadyDispatched, true);
  assert.equal(again.chatId, dispatched.chatId);
  assert.equal(submitted.length, 1);
});

test("workflow Output step renders templated A2UI v1.0 surface and routes workflow actions (trigger & resume)", async () => {
  const { ws } = makeFakeWorkspace();
  const wf = ws.workflows.create({
    name: "Release Gate",
    enabled: true,
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "manual", config: { inputs: [{ name: "release_tag" }] } },
      {
        id: "o1",
        kind: "output",
        config: {
          destination: "chat",
          botName: "Alfie",
          a2ui: {
            onAction: "trigger",
            messages: [
              {
                version: "1.0",
                createSurface: {
                  surfaceId: "release-card",
                  sendDataModel: true,
                  components: [
                    { id: "root", component: "Column", children: ["hdr", "go"] },
                    { id: "hdr", component: "Text", text: "Release {{release_tag}} ready" },
                    {
                      id: "go",
                      component: "Button",
                      child: "go_t",
                      variant: "primary",
                      action: { event: { name: "approve_release", context: { tag: "{{release_tag}}" } } },
                    },
                    { id: "go_t", component: "Text", text: "Ship {{release_tag}}" },
                  ],
                  dataModel: { tag: "{{release_tag}}" },
                },
              },
            ],
          },
        },
      },
    ],
    edges: [{ from: "t1", to: "o1", branch: "default" }],
  });

  const check = validateWorkflow(wf, { strictFields: true });
  assert.equal(check.valid, true, check.errors.join("; "));

  const run = ws.workflows.runManual(wf.id, { inputs: { release_tag: "v0.18.0" }, triggeredBy: "owner" });
  await ws.workflows.waitForRun(run.id);
  assert.equal(run.status, "completed");

  const chat = ws.chat("chat-main");
  const msg = chat.messages.at(-1);
  assert.equal(msg.a2uiSurfaces.length, 1);
  const surface = msg.a2uiSurfaces[0];
  // No template text: the message text is the card's summary, flagged so apps show only the card.
  assert.equal(msg.textFromCards, true);
  assert.ok(msg.text.includes("Release v0.18.0 ready"));
  assert.equal(surface.components[1].text, "Release v0.18.0 ready");
  assert.equal(surface.dataModel.tag, "v0.18.0");
  assert.equal(surface.workflow.onAction, "trigger");

  // Clicking the surface action triggers the workflow with the action payload as input
  const triggered = handleChatA2uiAction(ws, chat.id, {
    surfaceId: surface.surfaceId,
    sourceComponentId: "go",
    name: "approve_release",
    actionId: "wf-act-1",
    context: { tag: "v0.18.0" },
  });
  assert.equal(triggered.route, "workflow");
  assert.equal(triggered.mode, "trigger");
  assert.ok(triggered.workflowRunId);
  await ws.workflows.waitForRun(triggered.workflowRunId);
  const secondRun = ws.workflows.getRun(triggered.workflowRunId);
  assert.equal(secondRun.context.action_name, "approve_release");
  assert.equal(secondRun.context.tag, "v0.18.0");
});

test("workflow ACL, explicit approval decisions, and fixed input precedence (a2uiAction & a2uiFunction)", async () => {
  const { ws } = makeFakeWorkspace();
  const chat = ws.chat("chat-main");

  // 1) Approval workflow (Output resume surface -> Approval gate -> Output)
  const approvalWf = ws.workflows.create({
    name: "Deploy Approval",
    enabled: true,
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "manual", config: { inputs: [{ name: "env" }] } },
      { id: "ap1", kind: "approval", config: { message: "Approve deploy to {{env}}?" } },
      { id: "o_ok", kind: "output", config: { destination: "chat", botName: "Alfie", template: "Approved {{env}}" } },
      { id: "o_no", kind: "output", config: { destination: "chat", botName: "Alfie", template: "Rejected {{env}}" } },
    ],
    edges: [
      { from: "t1", to: "ap1", branch: "default" },
      { from: "ap1", to: "o_ok", branch: "approved" },
      { from: "ap1", to: "o_no", branch: "rejected" },
    ],
  });
  const waitingRun = ws.workflows.runManual(approvalWf.id, { inputs: { env: "prod" }, triggeredBy: "owner" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ws.workflows.getRun(waitingRun.id).status, "waiting_approval");

  const wfFnCatalog = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://example.com/a2ui/wf-gate.json",
    protocolVersion: "1.0",
    catalogId: "https://example.com/a2ui/wf-gate.json",
    functions: {
      approve: { type: "object", properties: { "@call": { const: "approve" } }, required: ["@call"], returnType: "object", allowedCallers: "rendererOrAgent" },
      reject: { type: "object", properties: { "@call": { const: "reject" } }, required: ["@call"], returnType: "object", allowedCallers: "rendererOrAgent" },
      cancel: { type: "object", properties: { "@call": { const: "cancel" } }, required: ["@call"], returnType: "object", allowedCallers: "rendererOrAgent" },
      ship: {
        type: "object",
        properties: {
          "@call": { const: "ship" },
          args: { type: "object", properties: { function_name: { type: "string" }, surface_id: { type: "string" }, env: { type: "string" } } },
        },
        required: ["@call"],
        returnType: "object",
        allowedCallers: "rendererOrAgent",
      },
    },
  };

  // Attach default (owner-only) resume surface to chat
  chat.messages.push({
    role: "assistant",
    text: "Approval gate",
    time: Date.now(),
    a2uiSurfaces: [
      {
        surfaceId: "gate-owner-only",
        version: "1.0",
        catalogId: A2UI_BASIC_CATALOG_ID,
        inlineCatalogs: [wfFnCatalog],
        sendDataModel: true,
        components: [{ id: "root", component: "Text", text: "Deploy gate" }],
        dataModel: {},
        workflow: { workflowId: approvalWf.id, workflowName: approvalWf.name, runId: waitingRun.id, onAction: "resume" },
      },
    ],
  });

  // 1a) Member pressing approve on a workflow resume surface is rejected and run stays waiting_approval
  assert.throws(
    () =>
      handleChatA2uiAction(
        ws,
        chat.id,
        { surfaceId: "gate-owner-only", sourceComponentId: "root", name: "approve", actionId: "m-ap-1" },
        "member:m_collab",
      ),
    /Only the host owner/,
  );
  assert.equal(ws.workflows.getRun(waitingRun.id).status, "waiting_approval");

  // Same for a2uiFunction path
  assert.throws(
    () =>
      handleChatA2uiFunction(
        ws,
        chat.id,
        {
          kind: "callAgentFunction",
          surfaceId: "gate-owner-only",
          functionCallId: "m-fn-ap-1",
          callFunction: { "@call": "approve", catalogId: wfFnCatalog.catalogId },
        },
        "member:m_collab",
      ),
    /Only the host owner/,
  );
  assert.equal(ws.workflows.getRun(waitingRun.id).status, "waiting_approval");

  // 1b) Even with allowMembers: true, a Guest without today/use is rejected on both action & function paths
  const gateSurface = chat.messages.at(-1).a2uiSurfaces[0];
  gateSurface.allowMembers = true;
  assert.throws(
    () =>
      handleChatA2uiAction(
        ws,
        chat.id,
        { surfaceId: "gate-owner-only", sourceComponentId: "root", name: "approve", actionId: "g-ap-1" },
        "member:m_guest",
      ),
    /team role doesn't allow/,
  );
  assert.equal(ws.workflows.getRun(waitingRun.id).status, "waiting_approval");
  assert.throws(
    () =>
      handleChatA2uiFunction(
        ws,
        chat.id,
        {
          kind: "callAgentFunction",
          surfaceId: "gate-owner-only",
          functionCallId: "g-fn-ap-1",
          callFunction: { "@call": "approve", catalogId: wfFnCatalog.catalogId },
        },
        "member:m_guest",
      ),
    /team role doesn't allow/,
  );
  assert.equal(ws.workflows.getRun(waitingRun.id).status, "waiting_approval");

  // 1c) A "cancel" action / function on a resume surface throws and does NOT approve the gate
  assert.throws(
    () =>
      handleChatA2uiAction(
        ws,
        chat.id,
        { surfaceId: "gate-owner-only", sourceComponentId: "root", name: "cancel", actionId: "o-cancel-1" },
        "owner",
      ),
    /not a valid workflow approval decision/,
  );
  assert.equal(ws.workflows.getRun(waitingRun.id).status, "waiting_approval");
  assert.throws(
    () =>
      handleChatA2uiFunction(
        ws,
        chat.id,
        {
          kind: "callAgentFunction",
          surfaceId: "gate-owner-only",
          functionCallId: "o-fn-cancel-1",
          callFunction: { "@call": "cancel", catalogId: wfFnCatalog.catalogId },
        },
        "owner",
      ),
    /not a valid workflow approval decision/,
  );
  assert.equal(ws.workflows.getRun(waitingRun.id).status, "waiting_approval");

  // 1d) Member WITH allowMembers: true AND today/use CAN explicitly approve via a2uiFunction
  const fnApproved = handleChatA2uiFunction(
    ws,
    chat.id,
    {
      kind: "callAgentFunction",
      surfaceId: "gate-owner-only",
      functionCallId: "c-fn-ap-1",
      callFunction: { "@call": "approve", catalogId: wfFnCatalog.catalogId },
    },
    "member:m_collab",
  );
  assert.equal(fnApproved.route, "workflow");
  assert.equal(fnApproved.mode, "resume");
  assert.equal(fnApproved.decision, "approved");
  await ws.workflows.waitForRun(waitingRun.id);
  assert.equal(ws.workflows.getRun(waitingRun.id).status, "completed");

  // 1e) Second waiting run: declared decision map in workflow meta works, and explicit reject works on a2uiAction
  const waitingRun2 = ws.workflows.runManual(approvalWf.id, { inputs: { env: "staging" }, triggeredBy: "owner" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ws.workflows.getRun(waitingRun2.id).status, "waiting_approval");
  const latestGateMsg = chat.messages.find((m) => m.a2uiSurfaces?.some((s) => s.surfaceId === "gate-owner-only"));
  latestGateMsg.a2uiSurfaces[0].workflow = {
    workflowId: approvalWf.id,
    workflowName: approvalWf.name,
    runId: waitingRun2.id,
    onAction: "resume",
    decisions: { ship_now: "approved" },
  };
  const declaredOk = handleChatA2uiAction(
    ws,
    chat.id,
    { surfaceId: "gate-owner-only", sourceComponentId: "root", name: "ship_now", actionId: "o-ship-now" },
    "owner",
  );
  assert.equal(declaredOk.decision, "approved");
  await ws.workflows.waitForRun(waitingRun2.id);
  assert.equal(ws.workflows.getRun(waitingRun2.id).status, "completed");

  // 2) Trigger workflow ACL + fixed input key precedence (a2uiAction & a2uiFunction)
  const triggerWf = ws.workflows.create({
    name: "Trigger Target",
    enabled: true,
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "manual", config: { inputs: [{ name: "env" }] } },
      { id: "o1", kind: "output", config: { destination: "chat", botName: "Alfie", template: "Triggered {{env}}" } },
    ],
    edges: [{ from: "t1", to: "o1", branch: "default" }],
  });
  chat.messages.push({
    role: "assistant",
    text: "Trigger card",
    time: Date.now(),
    a2uiSurfaces: [
      {
        surfaceId: "trig-owner-only",
        version: "1.0",
        catalogId: A2UI_BASIC_CATALOG_ID,
        inlineCatalogs: [wfFnCatalog],
        sendDataModel: true,
        components: [{ id: "root", component: "Text", text: "Trigger" }],
        dataModel: {},
        workflow: { workflowId: triggerWf.id, workflowName: triggerWf.name, onAction: "trigger" },
      },
    ],
  });

  const runsBefore = ws.workflows.runs.filter((r) => r.workflowId === triggerWf.id).length;

  // 2a) Member on default trigger surface is rejected and NO run gets created (action + function)
  assert.throws(
    () =>
      handleChatA2uiAction(
        ws,
        chat.id,
        { surfaceId: "trig-owner-only", sourceComponentId: "root", name: "ship", actionId: "m-tr-1" },
        "member:m_collab",
      ),
    /Only the host owner/,
  );
  assert.throws(
    () =>
      handleChatA2uiFunction(
        ws,
        chat.id,
        {
          kind: "callAgentFunction",
          surfaceId: "trig-owner-only",
          functionCallId: "m-fn-tr-1",
          callFunction: { "@call": "ship", catalogId: wfFnCatalog.catalogId, args: { env: "prod" } },
        },
        "member:m_collab",
      ),
    /Only the host owner/,
  );
  assert.equal(ws.workflows.runs.filter((r) => r.workflowId === triggerWf.id).length, runsBefore);

  // 2b) Context / args trying to override fixed keys (`action_name`, `surface_id`, `function_name`, `function_call_id`) cannot override them
  const trigAct = handleChatA2uiAction(
    ws,
    chat.id,
    {
      surfaceId: "trig-owner-only",
      sourceComponentId: "root",
      name: "real_action",
      actionId: "o-tr-override",
      context: {
        action_name: "spoofed_action",
        surface_id: "spoofed-surface",
        component_id: "spoofed-comp",
        action_context: "spoofed-ctx",
        env: "staging",
      },
    },
    "owner",
  );
  await ws.workflows.waitForRun(trigAct.workflowRunId);
  const actRun = ws.workflows.getRun(trigAct.workflowRunId);
  assert.equal(actRun.context.action_name, "real_action");
  assert.equal(actRun.context.surface_id, "trig-owner-only");
  assert.equal(actRun.context.component_id, "root");
  assert.notEqual(actRun.context.action_context, "spoofed-ctx");
  assert.equal(actRun.context.env, "staging");

  const trigFn = handleChatA2uiFunction(
    ws,
    chat.id,
    {
      kind: "callAgentFunction",
      surfaceId: "trig-owner-only",
      functionCallId: "o-fn-override",
      callFunction: {
        "@call": "ship",
        catalogId: wfFnCatalog.catalogId,
        args: {
          function_name: "spoofed_fn",
          function_call_id: "spoofed-call",
          surface_id: "spoofed-surface",
          function_args: "spoofed-args",
          env: "canary",
        },
      },
    },
    "owner",
  );
  await ws.workflows.waitForRun(trigFn.workflowRunId);
  const fnRun = ws.workflows.getRun(trigFn.workflowRunId);
  assert.equal(fnRun.context.function_name, "ship");
  assert.equal(fnRun.context.function_call_id, "o-fn-override");
  assert.equal(fnRun.context.surface_id, "trig-owner-only");
  assert.notEqual(fnRun.context.function_args, "spoofed-args");
  assert.equal(fnRun.context.env, "canary");
});

test("Link remoteArgs & team ACL permit owner and chat-member chat.a2uiAction", () => {
  const checked = remoteArgs("chat.a2uiAction", [
    "chat-1",
    { surfaceId: "s1", sourceComponentId: "b1", name: "go", context: { ok: true } },
  ]);
  assert.equal(checked[0], "chat-1");
  assert.equal(checked[1].surfaceId, "s1");

  const team = {
    roles: [{ id: "r1", name: "Member", perms: { agents: ["view", "chat"] }, bots: "all" }],
    groups: [{ id: "g1", name: "Members", roleId: "r1" }],
    members: [{ id: "m1", name: "Sam", groupId: "g1" }],
    chats: { "chat-1": ["m1"] },
  };
  const chat = { id: "chat-1", botId: "b1", createdBy: "owner" };
  const member = { kind: "member", memberId: "m1", name: "Sam", groupId: "g1" };
  const refusal = authorize(member, team, "chat.a2uiAction", ["chat-1", { surfaceId: "s1", sourceComponentId: "b1", name: "go" }], {
    chat: () => chat,
    bot: () => ({ id: "b1", name: "Alfie" }),
  });
  assert.equal(refusal, "");
  // A member NOT invited to the chat is refused
  const outsider = { kind: "member", memberId: "m2", name: "Alex", groupId: "g1" };
  const outsiderTeam = { ...team, members: [...team.members, { id: "m2", name: "Alex", groupId: "g1" }] };
  const refused = authorize(outsider, outsiderTeam, "chat.a2uiAction", ["chat-1", { surfaceId: "s1", sourceComponentId: "b1", name: "go" }], {
    chat: () => chat,
    bot: () => ({ id: "b1", name: "Alfie" }),
  });
  assert.ok(refused, "Outsider member must be refused chat.a2uiAction");

  // chat.a2uiPatchData uses the exact same Link remoteArgs validation and team ACL
  const checkedPatch = remoteArgs("chat.a2uiPatchData", [
    "chat-1",
    { surfaceId: "s1", path: "/tasks/0/done", value: true },
  ]);
  assert.equal(checkedPatch[0], "chat-1");
  assert.equal(checkedPatch[1].path, "/tasks/0/done");
  assert.equal(checkedPatch[1].value, true);
  assert.equal(
    authorize(member, team, "chat.a2uiPatchData", ["chat-1", { surfaceId: "s1", path: "/done", value: true }], {
      chat: () => chat,
      bot: () => ({ id: "b1", name: "Alfie" }),
    }),
    "",
  );
  assert.ok(
    authorize(outsider, outsiderTeam, "chat.a2uiPatchData", ["chat-1", { surfaceId: "s1", path: "/done", value: true }], {
      chat: () => chat,
      bot: () => ({ id: "b1", name: "Alfie" }),
    }),
    "Outsider member must be refused chat.a2uiPatchData",
  );
});

test("handleChatA2uiPatchData persists dataModel mutations without triggering an LLM turn and enforces owner/member ACL", () => {
  const { ws, saved, submitted } = makeFakeWorkspace();
  const chat = ws.chat("chat-main");
  chat.messages.push({
    role: "assistant",
    text: "Checklist",
    time: Date.now(),
    a2uiSurfaces: [
      {
        surfaceId: "living-checklist",
        version: "1.0",
        catalogId: A2UI_BASIC_CATALOG_ID,
        sendDataModel: true,
        components: [
          { id: "root", component: "Column", children: ["chk1"] },
          { id: "chk1", component: "CheckBox", label: "Review PR", value: { "@path": "/done" } },
        ],
        dataModel: { done: false, tags: ["alpha"] },
      },
    ],
  });

  // Validation rejects invalid JSON Pointer or prototype-polluting segments
  assert.throws(() => validateA2uiPatchDataPayload({ surfaceId: "living-checklist", path: "done", value: true }), /JSON Pointer/);
  assert.throws(
    () => validateA2uiPatchDataPayload({ surfaceId: "living-checklist", path: "/__proto__/polluted", value: true }),
    /Forbidden path segment/,
  );

  // Owner patch updates surface.dataModel, saves workspace state, and triggers ZERO LLM turns
  const savesBefore = saved.count;
  const res = handleChatA2uiPatchData(
    ws,
    chat.id,
    { surfaceId: "living-checklist", path: "/done", value: true },
    "owner",
  );
  assert.equal(res.ok, true);
  assert.equal(res.surfaceId, "living-checklist");
  assert.equal(res.surface.dataModel.done, true);
  assert.equal(chat.messages[0].a2uiSurfaces[0].dataModel.done, true);
  assert.equal(saved.count, savesBefore + 1);
  assert.equal(submitted.length, 0, "Zero-LLM patch must never enqueue an agent turn");

  // Non-owner member is rejected when allowMembers is not true
  assert.throws(
    () => handleChatA2uiPatchData(ws, chat.id, { surfaceId: "living-checklist", path: "/done", value: false }, "member:m1"),
    /Only the host owner/,
  );
  assert.equal(chat.messages[0].a2uiSurfaces[0].dataModel.done, true);

  // When allowMembers is true, member patch succeeds without starting an LLM turn
  chat.messages[0].a2uiSurfaces[0].allowMembers = true;
  const memberRes = handleChatA2uiPatchData(
    ws,
    chat.id,
    { surfaceId: "living-checklist", path: "/tags", value: ["alpha", "beta"] },
    "member:m1",
  );
  assert.deepEqual(memberRes.surface.dataModel.tags, ["alpha", "beta"]);
  assert.equal(submitted.length, 0);

  // Removing a key (value === null) deletes the pointer cleanly
  const removeRes = handleChatA2uiPatchData(
    ws,
    chat.id,
    { surfaceId: "living-checklist", path: "/tags", value: null },
    "owner",
  );
  assert.equal("tags" in removeRes.surface.dataModel, false);
  assert.equal(submitted.length, 0);
});

test("updating an existing A2UI surface promotes it onto the new non-interim reply and never traps it in an interim", () => {
  const { ws } = makeFakeWorkspace();
  const chat = ws.chat("chat-main");
  const bot = ws.state.bots[0];

  // Turn 1: bot creates a card-only surface (textFromCards: true)
  const run1 = { id: "run-1", chatId: chat.id, status: "Working" };
  applyBotA2uiMessages(ws, bot, chat, run1, [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "disk-status",
        components: [
          { id: "root", component: "Column", children: ["txt"] },
          { id: "txt", component: "Text", text: { "@path": "/status" } },
        ],
        dataModel: { status: "100% full" },
      },
    },
  ]);
  attachRunA2uiSurfaces(chat, run1, bot.id);
  assert.equal(chat.messages.length, 1);
  assert.equal(chat.messages[0].textFromCards, true);
  assert.equal(chat.messages[0].a2uiSurfaces.length, 1);

  // User clicks a button -> Turn 2 emits an interim progress message, updates the card, then commits a final reply
  chat.messages.push({ role: "user", text: "Clean disk", runId: "run-2", time: Date.now() });
  chat.messages.push({ role: "assistant", botId: bot.id, text: "Pruning disk now...", interim: true, runId: "run-2", time: Date.now() });
  const run2 = { id: "run-2", chatId: chat.id, status: "Working" };
  applyBotA2uiMessages(ws, bot, chat, run2, [
    { version: "1.0", updateDataModel: { surfaceId: "disk-status", path: "/status", value: "38% used" } },
  ]);
  assert.equal(hasPendingRunA2uiSurfaces(run2), true);
  assert.deepEqual(run2.a2uiUpdatedIds, ["disk-status"]);

  const task2 = { speaker: bot.id, stream: "", replyFrom: 1 };
  finishReply(chat, run2, task2, "Reclaimed 95.7 GiB.");
  attachRunA2uiSurfaces(chat, run2, bot.id, task2.replyFrom);

  // Message indices stay stable: msg[0] was card-only so it becomes [SILENT] with no surfaces; msg[2] stays interim with no surfaces; msg[3] is the non-interim final reply with the updated card
  assert.equal(chat.messages.length, 4);
  assert.equal(chat.messages[0].text, SILENT);
  assert.equal(chat.messages[0].textFromCards, undefined);
  assert.equal(chat.messages[0].a2uiSurfaces, undefined);
  assert.equal(chat.messages[2].interim, true);
  assert.equal(chat.messages[2].a2uiSurfaces, undefined);
  assert.equal(chat.messages[3].interim, undefined);
  assert.equal(chat.messages[3].text, "Reclaimed 95.7 GiB.");
  assert.equal(chat.messages[3].a2uiSurfaces?.length, 1);
  assert.equal(chat.messages[3].a2uiSurfaces[0].surfaceId, "disk-status");
  assert.equal(chat.messages[3].a2uiSurfaces[0].dataModel.status, "38% used");
  assert.equal(run2.a2uiUpdatedIds, undefined);

  // Turn 3: bot updates the card again from msg[3] (which has real prose, NOT textFromCards),
  // has only an interim progress update and stops/errors before emitting a final reply:
  // attachRunA2uiSurfaces must create a fresh non-interim card-only message instead of attaching onto the interim,
  // and msg[3] keeps its prose while losing only the promoted surface.
  chat.messages.push({ role: "user", text: "Recheck", runId: "run-3", time: Date.now() });
  chat.messages.push({ role: "assistant", botId: bot.id, text: "Checking...", interim: true, runId: "run-3", time: Date.now() });
  const run3 = { id: "run-3", chatId: chat.id, status: "Needs you" };
  applyBotA2uiMessages(ws, bot, chat, run3, [
    { version: "1.0", updateDataModel: { surfaceId: "disk-status", path: "/status", value: "37% used" } },
  ]);
  attachRunA2uiSurfaces(chat, run3, bot.id, 4);

  assert.equal(chat.messages.length, 7);
  assert.equal(chat.messages[3].text, "Reclaimed 95.7 GiB.", "prior message with real prose keeps its prose");
  assert.equal(chat.messages[3].a2uiSurfaces, undefined);
  assert.equal(chat.messages[5].interim, true);
  assert.equal(chat.messages[5].a2uiSurfaces, undefined, "promoted card must never attach to an interim message");
  assert.equal(chat.messages[6].interim, undefined);
  assert.equal(chat.messages[6].textFromCards, true);
  assert.equal(chat.messages[6].a2uiSurfaces?.length, 1);
  assert.equal(chat.messages[6].a2uiSurfaces[0].dataModel.status, "37% used");

  // Turn 4: continuation turn (fromIndex skips earlier non-interim message of the same run) lands at the bottom
  chat.messages.push({ role: "assistant", botId: bot.id, text: "Follow-up summary", runId: "run-3", time: Date.now() });
  applyBotA2uiMessages(ws, bot, chat, run3, [
    { version: "1.0", updateDataModel: { surfaceId: "disk-status", path: "/status", value: "36% used" } },
  ]);
  attachRunA2uiSurfaces(chat, run3, bot.id, 7);
  assert.equal(chat.messages[6].text, SILENT);
  assert.equal(chat.messages[6].a2uiSurfaces, undefined);
  assert.equal(chat.messages[7].text, "Follow-up summary");
  assert.equal(chat.messages[7].a2uiSurfaces?.[0]?.dataModel?.status, "36% used");

  // Turn 5: explicit [SILENT] turn (attachRunA2uiSurfaces not called) keeps surface in place with no new message
  const lenBeforeSilent = chat.messages.length;
  const run5 = { id: "run-5", chatId: chat.id, status: "Completed", noOutput: true, silent: true };
  applyBotA2uiMessages(ws, bot, chat, run5, [
    { version: "1.0", updateDataModel: { surfaceId: "disk-status", path: "/status", value: "35% used" } },
  ]);
  assert.equal(chat.messages.length, lenBeforeSilent);
  assert.equal(chat.messages[7].a2uiSurfaces?.[0]?.dataModel?.status, "35% used");
});

test("workflow chat output promotes updated A2UI surfaces onto the new workflow message and hides vacated card-only shells", async () => {
  const { ws } = makeFakeWorkspace();
  const chat = ws.chat("chat-main");

  const createWf = ws.workflows.create({
    name: "Post Status Card",
    enabled: true,
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "manual", config: {} },
      {
        id: "o1",
        kind: "output",
        config: {
          destination: "chat",
          botName: "Alfie",
          template: "",
          a2ui: [
            {
              version: "1.0",
              createSurface: {
                surfaceId: "wf-deploy",
                components: [
                  { id: "root", component: "Column", children: ["txt"] },
                  { id: "txt", component: "Text", text: { "@path": "/stage" } },
                ],
                dataModel: { stage: "Building" },
              },
            },
          ],
        },
      },
    ],
    edges: [{ from: "t1", to: "o1", branch: "default" }],
  });

  const updateWf = ws.workflows.create({
    name: "Update Status Card",
    enabled: true,
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "manual", config: {} },
      {
        id: "o1",
        kind: "output",
        config: {
          destination: "chat",
          botName: "Alfie",
          template: "Deploy finished.",
          a2ui: [
            {
              version: "1.0",
              updateDataModel: { surfaceId: "wf-deploy", path: "/stage", value: "Live" },
            },
          ],
        },
      },
    ],
    edges: [{ from: "t1", to: "o1", branch: "default" }],
  });

  const r1 = ws.workflows.runManual(createWf.id, { triggeredBy: "owner" });
  await ws.workflows.waitForRun(r1.id);
  assert.equal(chat.messages.length, 1);
  assert.equal(chat.messages[0].textFromCards, true);
  assert.equal(chat.messages[0].a2uiSurfaces?.[0]?.dataModel?.stage, "Building");

  // User sends a chat message between workflow posts
  chat.messages.push({ role: "user", text: "Any update?", time: Date.now() });

  const r2 = ws.workflows.runManual(updateWf.id, { triggeredBy: "owner" });
  await ws.workflows.waitForRun(r2.id);

  assert.equal(chat.messages.length, 3);
  assert.equal(chat.messages[0].text, SILENT);
  assert.equal(chat.messages[0].textFromCards, undefined);
  assert.equal(chat.messages[0].a2uiSurfaces, undefined);
  assert.equal(chat.messages[2].text, "Deploy finished.");
  assert.equal(chat.messages[2].a2uiSurfaces?.length, 1);
  assert.equal(chat.messages[2].a2uiSurfaces[0].surfaceId, "wf-deploy");
  assert.equal(chat.messages[2].a2uiSurfaces[0].dataModel.stage, "Live");
});

// ── Desktop React renderer SSR test ────────────────────────────────────────

test("Desktop A2uiSurface renders Basic Catalog components, rich-cards-off fallback, and blocks unsafe URLs", async () => {
  const outFile = join(new URL(".", import.meta.url).pathname, `.a2ui-desktop-bundle-${process.pid}.mjs`);
  const srcDir = new URL("../src/", import.meta.url).pathname;
  await build({
    stdin: {
      contents: `export { default as A2uiSurface } from "./A2uiSurface";`,
      resolveDir: srcDir,
      loader: "ts",
    },
    outfile: outFile,
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
    plugins: [
      {
        name: "css-and-avatar-stub",
        setup(b) {
          b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
          b.onResolve({ filter: /^\.\/Avatar$/ }, () => ({ path: "avatar-stub", namespace: "stub" }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `import React from "react";
export function BotAvatar({ bot, state, size, animated }) {
  return React.createElement("span", {
    className: "bot-avatar-stub",
    "data-bot-id": bot?.id || "",
    "data-state": state || "idle",
    "data-size": String(size || 44),
    "data-animated": String(!!animated),
  });
}`,
            loader: "js",
          }));
        },
      },
    ],
  });
  let mod;
  try {
    mod = await import(pathToFileURL(outFile).href);
  } finally {
    try { unlinkSync(outFile); } catch {}
  }

  const surface = {
    surfaceId: "desk-1",
    version: "1.0",
    sendDataModel: true,
    components: [
      { id: "root", component: "Column", children: ["heading", "bad_img", "input", "chk", "picker", "slider", "dt", "div", "tabs", "btn"] },
      { id: "heading", component: "Text", text: { "@path": "/title" }, variant: "h2" },
      { id: "bad_img", component: "Image", url: "javascript:alert(1)", description: "Blocked image" },
      { id: "input", component: "TextField", label: "Summary", value: { "@path": "/summary" } },
      { id: "chk", component: "CheckBox", label: "Notify team", value: { "@path": "/notify" } },
      {
        id: "picker",
        component: "ChoicePicker",
        label: "Channel",
        displayStyle: "chips",
        options: [{ label: "Alpha", value: "alpha" }, { label: "Beta", value: "beta" }],
        value: { "@path": "/channels" },
      },
      { id: "slider", component: "Slider", label: "Rollout %", min: 0, max: 100, value: { "@path": "/pct" } },
      { id: "dt", component: "DateTimeInput", label: "Schedule", enableDate: true, value: { "@path": "/when" } },
      { id: "div", component: "Divider" },
      { id: "tabs", component: "Tabs", tabs: [{ title: "Overview", child: "tab_body" }] },
      { id: "tab_body", component: "Text", text: "Inside tab" },
      { id: "btn", component: "Button", child: "btn_t", variant: "primary", action: { event: { name: "submit" } } },
      { id: "btn_t", component: "Text", text: "Submit Release" },
    ],
    dataModel: { title: "Ship 0.18", summary: "Ready", notify: true, channels: ["alpha"], pct: 50, when: "2026-12-01" },
  };

  const richHtml = renderToStaticMarkup(React.createElement(mod.A2uiSurface, { chatId: "chat-1", surface, rich: true }));
  assert.match(richHtml, /Ship 0\.18/);
  assert.match(richHtml, /Blocked image/);
  assert.doesNotMatch(richHtml, /javascript:/i);
  assert.match(richHtml, /Notify team/);
  assert.match(richHtml, /Alpha/);
  assert.match(richHtml, /Inside tab/);
  assert.match(richHtml, /Submit Release/);

  // Rich-cards-off fallback renders plain text + interactive action button
  const plainHtml = renderToStaticMarkup(React.createElement(mod.A2uiSurface, { chatId: "chat-1", surface, rich: false }));
  assert.match(plainHtml, /a2ui-fallback/);
  assert.match(plainHtml, /Ship 0\.18/);
  assert.match(plainHtml, /Submit Release/);

  // Botkins Catalog surface: BotAvatar, Badge, StatusBadge, Metric, Progress, Chart (bar + line), Table, TaskCard, ApprovalCard
  const botkinsSurface = {
    surfaceId: "botkins-ops-1",
    version: "1.0",
    catalogId: A2UI_BOTKINS_CATALOG_ID,
    components: [
      { id: "root", component: "Column", children: ["av", "badges", "metrics", "prog", "bar", "line", "tbl", "task", "appr"] },
      { id: "av", component: "BotAvatar", name: "Glory", role: "Coding partner", status: "working" },
      { id: "badges", component: "Row", children: ["b1", "b2"] },
      { id: "b1", component: "Badge", label: "PR #346", tone: "accent" },
      { id: "b2", component: "StatusBadge", label: "CI Green", tone: "positive", pulse: true },
      { id: "metrics", component: "Row", children: ["m1", "m2"] },
      { id: "m1", component: "Metric", label: "Tests", value: "1,245", delta: "+31", tone: "positive" },
      { id: "m2", component: "Metric", label: "Latency", value: "142ms", note: "p95" },
      { id: "prog", component: "Progress", label: "Rollout", value: 75, max: 100, tone: "positive" },
      {
        id: "bar",
        component: "Chart",
        kind: "bar",
        title: "Requests by region",
        items: [{ label: "US-East", value: 420 }, { label: "EU-West", value: 280 }],
        unit: "rps",
      },
      {
        id: "line",
        component: "Chart",
        kind: "line",
        title: "Success rate",
        labels: ["Mon", "Tue", "Wed"],
        series: [{ name: "API", values: [99.1, 99.6, 99.9] }],
      },
      {
        id: "tbl",
        component: "Table",
        title: "Deploy targets",
        columns: ["Env", "Version", "Status"],
        rows: [["Staging", "0.18.0", "Healthy"], ["Prod", "0.17.23", "Pending"]],
      },
      {
        id: "task",
        component: "TaskCard",
        title: "Cut release tag",
        summary: "Tag v0.18.0 after approval",
        priority: "high",
        status: "Ready",
        botName: "Alfie",
        actionLabel: "Start",
        action: { event: { name: "start_tag" } },
      },
      {
        id: "appr",
        component: "ApprovalCard",
        title: "Approve production deploy",
        summary: "Ships relay + desktop + mobile A2UI v1.0",
        risk: "medium",
        status: "pending",
        approveAction: { event: { name: "approve" } },
        rejectAction: { event: { name: "reject" } },
      },
    ],
    dataModel: {},
  };
  const botkinsHtml = renderToStaticMarkup(React.createElement(mod.A2uiSurface, { chatId: "chat-1", surface: botkinsSurface, rich: true }));
  assert.match(botkinsHtml, /Glory/);
  assert.match(botkinsHtml, /CI Green/);
  assert.match(botkinsHtml, /1,245/);
  assert.match(botkinsHtml, /Requests by region/);
  assert.match(botkinsHtml, /<svg/);
  assert.match(botkinsHtml, /<table/);
  assert.match(botkinsHtml, /Cut release tag/);
  assert.match(botkinsHtml, /Approve production deploy/);

  // Table accepts {key, label} columns + object rows and applies compact-first class for narrow key + wide detail tables
  const kvTableSurface = {
    surfaceId: "botkins-kv-table-1",
    version: "1.0",
    catalogId: A2UI_BOTKINS_CATALOG_ID,
    components: [
      { id: "root", component: "Column", children: ["tbl"] },
      {
        id: "tbl",
        component: "Table",
        columns: [
          { key: "area", label: "Area" },
          { key: "detail", label: "Detail" },
        ],
        rows: [
          { area: "Changed", detail: "Updated steering timeout and desktop/mobile Interrupt & send fallback across turns." },
          { area: "Remaining", detail: "Waiting for next release cut on main." },
        ],
      },
    ],
    dataModel: {},
  };
  const kvHtml = renderToStaticMarkup(React.createElement(mod.A2uiSurface, { chatId: "chat-1", surface: kvTableSurface, rich: true }));
  assert.match(kvHtml, /class="a2ui-table compact-first"/);
  assert.match(kvHtml, /<th>Area<\/th><th>Detail<\/th>/);
  assert.match(kvHtml, /<td>Changed<\/td>/);
  assert.match(kvHtml, /<td>Remaining<\/td>/);
  assert.doesNotMatch(kvHtml, /\[object Object\]/);
  const kvSummary = summarizeA2uiSurface(kvTableSurface);
  assert.match(kvSummary.text, /Area \| Detail \(2 rows\)/);
  assert.doesNotMatch(kvSummary.text, /\[object Object\]/);

  // Inline Video & Audio players (https allowed with controls & no autoplay; data:video blocked to fallback)
  const mediaSurface = {
    surfaceId: "media-1",
    version: "1.0",
    components: [
      { id: "root", component: "Column", children: ["vid", "aud", "bad_vid"] },
      { id: "vid", component: "Video", url: "https://media.botkins.app/demo.mp4", posterUrl: "https://media.botkins.app/poster.png" },
      { id: "aud", component: "AudioPlayer", url: "https://media.botkins.app/briefing.mp3", description: "Morning brief" },
      { id: "bad_vid", component: "Video", url: "data:video/mp4;base64,AAAA" },
    ],
    dataModel: {},
  };
  const mediaHtml = renderToStaticMarkup(React.createElement(mod.A2uiSurface, { chatId: "chat-1", surface: mediaSurface, rich: true }));
  assert.match(mediaHtml, /<video[^>]*controls/);
  assert.doesNotMatch(mediaHtml, /<video[^>]*autoplay/i);
  assert.match(mediaHtml, /<audio[^>]*controls/);
  assert.match(mediaHtml, /Morning brief/);
  assert.match(mediaHtml, /Unsupported media URL/);
  assert.doesNotMatch(mediaHtml, /data:video\/mp4/);

  // Unknown catalog / component gracefully falls back to plain-text + action buttons without crashing
  const unknownSurface = {
    surfaceId: "unknown-1",
    version: "1.0",
    catalogId: "https://example.com/unknown/catalog.json",
    components: [
      { id: "root", component: "Column", "@catalogId": A2UI_BASIC_CATALOG_ID, children: ["w1", "btn"] },
      { id: "w1", component: "HologramWidget", title: "3D Telemetry" },
      { id: "btn", component: "Button", "@catalogId": A2UI_BASIC_CATALOG_ID, child: "btn_t", action: { event: { name: "ack" } } },
      { id: "btn_t", component: "Text", "@catalogId": A2UI_BASIC_CATALOG_ID, text: "Acknowledge" },
    ],
    dataModel: {},
  };
  assert.equal(hasUnsupportedA2uiComponent(unknownSurface), true);
  const unknownHtml = renderToStaticMarkup(React.createElement(mod.A2uiSurface, { chatId: "chat-1", surface: unknownSurface, rich: true }));
  assert.match(unknownHtml, /a2ui-fallback/);
  assert.match(unknownHtml, /3D Telemetry/);
  assert.match(unknownHtml, /Acknowledge/);
});

// ── Round 2: Two-way Function Calls ────────────────────────────────────────

function makeMockWorkspace() {
  const { ws, submitted } = makeFakeWorkspace();
  const bot = ws.state.bots[0];
  const chat = ws.chat("chat-main");
  const run = { id: "run-r2-1", chatId: chat.id, status: "Working" };
  ws.state.runs.push(run);
  ws.submissions = submitted;
  return { ws, bot, chat, run };
}

test("two-way function calls: callAgentFunction round trip, timeout, unknown function, invalid response, and replay idempotency", async () => {
  const { ws, bot, chat, run } = makeMockWorkspace();
  const customCatalog = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://example.com/a2ui/calc.json",
    protocolVersion: "1.0",
    catalogId: "https://example.com/a2ui/calc.json",
    components: {
      CalcBox: {
        type: "object",
        properties: {
          component: { const: "CalcBox" },
          child: { $ref: "common_types.json#/$defs/Child" },
        },
        required: ["component"],
      },
    },
    functions: {
      estimateCost: {
        type: "object",
        properties: {
          "@call": { const: "estimateCost" },
          args: { type: "object", properties: { units: { type: "number" } } },
        },
        required: ["@call"],
        returnType: "number",
        allowedCallers: "rendererOrAgent",
      },
      localOnlyFn: {
        type: "object",
        properties: { "@call": { const: "localOnlyFn" } },
        required: ["@call"],
        returnType: "string",
        allowedCallers: "rendererOnly",
      },
    },
  };

  applyBotA2uiMessages(
    ws,
    bot,
    chat,
    run,
    [
      {
        version: "1.0",
        createSurface: {
          surfaceId: "calc-1",
          catalogId: A2UI_BOTKINS_CATALOG_ID,
          sendDataModel: true,
          components: [
            { id: "root", component: "Column", children: ["t"] },
            { id: "t", component: "Text", text: "Calculator" },
          ],
          dataModel: { units: 4 },
        },
      },
    ],
    { inlineCatalogs: [customCatalog] },
  );
  attachRunA2uiSurfaces(chat, run, bot.id);

  // 1) Round trip: callAgentFunction -> bot turn with untrusted framing -> a2ui_respond -> settled envelope
  const call1 = handleChatA2uiFunction(ws, chat.id, {
    kind: "callAgentFunction",
    surfaceId: "calc-1",
    functionCallId: "fn-rt-1",
    callFunction: { "@call": "estimateCost", catalogId: "https://example.com/a2ui/calc.json", args: { units: 4 } },
    timeoutMs: 5000,
  });
  assert.equal(call1.ok, true);
  assert.equal(call1.status, "pending");
  assert.equal(ws.submissions.length, 1);
  assert.match(ws.submissions[0].prompt, /untrusted user input data/i);
  assert.match(ws.submissions[0].prompt, /fn-rt-1/);

  // 2) Invalid response type rejected (string instead of declared returnType: "number")
  assert.throws(
    () => settleAgentFunctionResponse(ws, chat.id, { functionCallId: "fn-rt-1", value: "not-a-number" }),
    /INVALID_RESPONSE/,
  );

  // Valid response settles & matches spec
  const settled = settleAgentFunctionResponse(ws, chat.id, { functionCallId: "fn-rt-1", value: 42.5 });
  assert.equal(settled.ok, true);
  assert.equal(settled.idempotent, false);
  const waited = await call1.wait();
  assert.deepEqual(waited, {
    version: "1.0",
    agentFunctionResponse: { functionCallId: "fn-rt-1", value: 42.5 },
  });

  // 3) Replayed functionCallId is idempotent (no second bot turn)
  const replay = handleChatA2uiFunction(ws, chat.id, {
    kind: "callAgentFunction",
    surfaceId: "calc-1",
    functionCallId: "fn-rt-1",
    callFunction: { "@call": "estimateCost", catalogId: "https://example.com/a2ui/calc.json", args: { units: 4 } },
  });
  assert.equal(replay.idempotent, true);
  assert.equal(replay.envelope.agentFunctionResponse.value, 42.5);
  assert.equal(ws.submissions.length, 1);

  // 4) Unknown function returns structured UNKNOWN_FUNCTION error without starting a bot turn
  const unknownRes = handleChatA2uiFunction(ws, chat.id, {
    kind: "callAgentFunction",
    surfaceId: "calc-1",
    functionCallId: "fn-unk-1",
    callFunction: { "@call": "doesNotExist", catalogId: A2UI_BASIC_CATALOG_ID },
  });
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.envelope.agentFunctionResponse.error.code, "UNKNOWN_FUNCTION");
  assert.equal(ws.submissions.length, 1);

  // 5) rendererOnly function refused on agent
  const authRes = handleChatA2uiFunction(ws, chat.id, {
    kind: "callAgentFunction",
    surfaceId: "calc-1",
    functionCallId: "fn-auth-1",
    callFunction: { "@call": "localOnlyFn", catalogId: "https://example.com/a2ui/calc.json" },
  });
  assert.equal(authRes.ok, false);
  assert.equal(authRes.envelope.agentFunctionResponse.error.code, "UNAUTHORIZED_CALLER");

  // 6) Timeout settles with TIMEOUT error
  const timedCall = handleChatA2uiFunction(ws, chat.id, {
    kind: "callAgentFunction",
    surfaceId: "calc-1",
    functionCallId: "fn-to-1",
    callFunction: { "@call": "estimateCost", catalogId: "https://example.com/a2ui/calc.json", args: { units: 9 } },
    timeoutMs: 60,
  });
  const timeoutEnv = await timedCall.wait();
  assert.equal(timeoutEnv.agentFunctionResponse.error.code, "TIMEOUT");
});

test("two-way function calls: callRendererFunction -> rendererFunctionResponse round trip, side-effect confirm, invalid response, timeout, replay", async () => {
  const { ws, bot, chat, run } = makeMockWorkspace();
  applyBotA2uiMessages(ws, bot, chat, run, [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "rf-1",
        catalogId: A2UI_BOTKINS_CATALOG_ID,
        components: [
          { id: "root", component: "Text", text: "Theme check" },
        ],
        dataModel: {},
      },
    },
    {
      version: "1.0",
      callRendererFunction: {
        surfaceId: "rf-1",
        functionCallId: "rcall-1",
        callFunction: { "@call": "getThemeMode", catalogId: A2UI_BOTKINS_CATALOG_ID },
      },
    },
  ]);
  attachRunA2uiSurfaces(chat, run, bot.id);

  // Renderer executes declared function and produces spec-compliant rendererFunctionResponse
  const execEnv = await executeRendererFunctionCall(
    {
      version: "1.0",
      callRendererFunction: {
        surfaceId: "rf-1",
        functionCallId: "rcall-1",
        callFunction: { "@call": "getThemeMode", catalogId: A2UI_BOTKINS_CATALOG_ID },
      },
    },
    { surfaceCatalogId: A2UI_BOTKINS_CATALOG_ID, themeMode: "dark" },
  );
  assert.deepEqual(execEnv, { version: "1.0", rendererFunctionResponse: { functionCallId: "rcall-1", value: "dark" } });
  // Validate emitted envelope against renderer_to_agent.json rules
  validateRendererToAgentMessage(execEnv);

  // Invalid renderer response type (number when string declared) is rejected
  assert.throws(
    () =>
      handleChatA2uiFunction(ws, chat.id, {
        kind: "rendererFunctionResponse",
        surfaceId: "rf-1",
        response: { functionCallId: "rcall-1", value: 12345 },
      }),
    /INVALID_RESPONSE/,
  );

  // Valid rendererFunctionResponse settles and unblocks waitForRendererFunctionResponse
  const waiter = waitForRendererFunctionResponse(ws, "rcall-1");
  const ack = handleChatA2uiFunction(ws, chat.id, {
    kind: "rendererFunctionResponse",
    surfaceId: "rf-1",
    response: execEnv.rendererFunctionResponse,
  });
  assert.equal(ack.ok, true);
  assert.equal(ack.idempotent, false);
  const resolved = await waiter;
  assert.equal(resolved.rendererFunctionResponse.value, "dark");

  // Replay of same functionCallId is idempotent
  const replay = handleChatA2uiFunction(ws, chat.id, {
    kind: "rendererFunctionResponse",
    surfaceId: "rf-1",
    response: execEnv.rendererFunctionResponse,
  });
  assert.equal(replay.idempotent, true);

  // Side-effecting function (openUrl) requires confirmation and respects user decline
  let confirmed = 0;
  let opened = 0;
  const declinedEnv = await executeRendererFunctionCall(
    {
      version: "1.0",
      callRendererFunction: {
        functionCallId: "rcall-open-1",
        callFunction: { "@call": "openUrl", catalogId: A2UI_BASIC_CATALOG_ID, args: { url: "https://botkins.app" } },
      },
    },
    {
      handlers: {
        confirmSideEffect: () => {
          confirmed++;
          return false;
        },
        openUrl: () => {
          opened++;
        },
      },
    },
  );
  assert.equal(confirmed, 1);
  assert.equal(opened, 0);
  assert.equal(declinedEnv.rendererFunctionResponse.error.code, "USER_DECLINED");

  // Unknown renderer function is rejected on host and renderer
  assert.throws(
    () =>
      applyBotA2uiMessages(ws, bot, chat, run, [
        {
          version: "1.0",
          callRendererFunction: {
            functionCallId: "rcall-bad",
            callFunction: { "@call": "stealSecrets", catalogId: A2UI_BASIC_CATALOG_ID },
          },
        },
      ]),
    /Unknown renderer function/,
  );

  // Renderer call timeout settles with TIMEOUT
  applyBotA2uiMessages(
    ws,
    bot,
    chat,
    run,
    [
      {
        version: "1.0",
        callRendererFunction: {
          surfaceId: "rf-1",
          functionCallId: "rcall-timeout",
          callFunction: { "@call": "getThemeMode", catalogId: A2UI_BOTKINS_CATALOG_ID },
        },
      },
    ],
    { timeoutMs: 60 },
  );
  const timedOut = await waitForRendererFunctionResponse(ws, "rcall-timeout");
  assert.equal(timedOut.rendererFunctionResponse.error.code, "TIMEOUT");
});

// ── Round 2: Bot-turn Trigger ACL (owner-default + allowMembers + rate limit) ──

test("bot-turn trigger ACL: owner-only by default, allowMembers opt-in is rate-limited, dispatch/dismiss stay owner-only", () => {
  const { ws, bot, chat, run } = makeMockWorkspace();
  ws.memberAuthor = (id) => ({ memberId: id, name: "Sam" });

  // Default surface (allowMembers omitted -> false): owner allowed, member blocked
  applyBotA2uiMessages(ws, bot, chat, run, [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "acl-default",
        components: [
          { id: "root", component: "Button", child: "lbl", action: { event: { name: "ping" } } },
          { id: "lbl", component: "Text", text: "Ping" },
        ],
        dataModel: {},
      },
    },
  ]);
  attachRunA2uiSurfaces(chat, run, bot.id);

  assert.throws(
    () => handleChatA2uiAction(ws, chat.id, { surfaceId: "acl-default", sourceComponentId: "root", name: "ping", actionId: "m-1" }, "member:m1"),
    /Only the host owner/,
  );
  const ownerOk = handleChatA2uiAction(ws, chat.id, { surfaceId: "acl-default", sourceComponentId: "root", name: "ping", actionId: "o-1" }, "owner");
  assert.equal(ownerOk.route, "bot");

  // Opt-in surface (allowMembers: true): member allowed up to rate limit; dispatch/dismiss still owner-only
  const run2 = { id: "run-2", chatId: chat.id, status: "Working" };
  ws.state.runs.push(run2);
  applyBotA2uiMessages(
    ws,
    bot,
    chat,
    run2,
    [
      {
        version: "1.0",
        createSurface: {
          surfaceId: "acl-shared",
          components: [
            { id: "root", component: "Button", child: "lbl", action: { event: { name: "vote" } } },
            { id: "lbl", component: "Text", text: "Vote" },
          ],
          dataModel: {},
        },
      },
    ],
    { allowMembers: true },
  );
  attachRunA2uiSurfaces(chat, run2, bot.id);

  // Dispatch/dismiss remain strictly owner-only even when allowMembers is true
  assert.throws(
    () => handleChatA2uiAction(ws, chat.id, { surfaceId: "acl-shared", sourceComponentId: "root", name: "dismiss", actionId: "m-dismiss" }, "member:m1"),
    /Only the host owner/,
  );

  // Member triggers succeed up to the per-window cap (6), then hit rate limit on 7th
  for (let i = 1; i <= 6; i++) {
    const r = handleChatA2uiAction(
      ws,
      chat.id,
      { surfaceId: "acl-shared", sourceComponentId: "root", name: "vote", actionId: `m-vote-${i}` },
      "member:m1",
    );
    assert.equal(r.route, "bot");
  }
  assert.throws(
    () =>
      handleChatA2uiAction(
        ws,
        chat.id,
        { surfaceId: "acl-shared", sourceComponentId: "root", name: "vote", actionId: "m-vote-7" },
        "member:m1",
      ),
    /Rate limit exceeded/,
  );
});

// ── Round 2: Multi-catalog mixing & capabilities ───────────────────────────

test("catalogs beyond Basic: @catalogId mixing, Botkins catalog schema, inline catalogs, and capability advertisement", () => {
  const botkinsCat = JSON.parse(readFileSync(new URL("../desktop/link/a2ui-botkins-catalog.json", import.meta.url), "utf8"));
  const validatedCat = validateCatalogDefinition(botkinsCat);
  assert.equal(validatedCat.catalogId, A2UI_BOTKINS_CATALOG_ID);
  assert.ok(validatedCat.components.Chart);
  assert.ok(validatedCat.components.ApprovalCard);

  // Per-component @catalogId mixing (Basic root + Botkins Metric + Botkins ApprovalCard)
  const mixed = applyA2uiMessages([], [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "mixed-1",
        catalogId: A2UI_BASIC_CATALOG_ID,
        components: [
          { id: "root", component: "Column", children: ["hdr", "kpi", "appr"] },
          { id: "hdr", component: "Text", text: "Release Readiness", variant: "h2" },
          { id: "kpi", "@catalogId": A2UI_BOTKINS_CATALOG_ID, component: "Metric", label: "Pass Rate", value: "100%", tone: "positive" },
          {
            id: "appr",
            "@catalogId": A2UI_BOTKINS_CATALOG_ID,
            component: "ApprovalCard",
            title: "Ship v0.18",
            approveAction: { event: { name: "approve" } },
          },
        ],
        dataModel: {},
      },
    },
  ]);
  assert.equal(mixed.createdIds[0], "mixed-1");

  // Inline catalog ComponentId/ChildList & allowedParents/allowedChildren validation
  const strictCat = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://example.com/a2ui/strict.json",
    protocolVersion: "1.0",
    catalogId: "https://example.com/a2ui/strict.json",
    components: {
      Board: {
        type: "object",
        allowedParents: ["Surface"],
        allowedChildren: ["Tile"],
        properties: {
          component: { const: "Board" },
          tiles: { $ref: "common_types.json#/$defs/ChildList" },
        },
        required: ["component", "tiles"],
      },
      Tile: {
        type: "object",
        allowedParents: ["Board"],
        properties: {
          component: { const: "Tile" },
          label: { type: "string" },
        },
        required: ["component", "label"],
      },
    },
  };
  assert.doesNotThrow(() =>
    applyA2uiMessages(
      [],
      [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "strict-ok",
            catalogId: "https://example.com/a2ui/strict.json",
            components: [
              { id: "root", component: "Board", tiles: ["t1"] },
              { id: "t1", component: "Tile", label: "A" },
            ],
          },
        },
      ],
      { inlineCatalogs: [strictCat] },
    ),
  );
  // Missing referenced child ID in custom ChildList slot fails tree check
  assert.throws(
    () =>
      applyA2uiMessages(
        [],
        [
          {
            version: "1.0",
            createSurface: {
              surfaceId: "strict-missing",
              catalogId: "https://example.com/a2ui/strict.json",
              components: [{ id: "root", component: "Board", tiles: ["missing-tile"] }],
            },
          },
        ],
        { inlineCatalogs: [strictCat] },
      ),
    /missing tiles/,
  );

  // Capabilities advertisement per renderer_capabilities.json and render_ui tool description
  const caps = getA2uiRendererCapabilities();
  assert.deepEqual(caps["1.0"].supportedCatalogIds, [...A2UI_SUPPORTED_CATALOG_IDS]);
  const { ws, bot, chat, run } = makeMockWorkspace();
  const tools = a2uiTools(ws, bot, chat, run, { stopped: false });
  const renderUi = tools.find((t) => t.name === "render_ui");
  const respondTool = tools.find((t) => t.name === "a2ui_respond");
  assert.ok(renderUi && respondTool);
  assert.ok(renderUi.description.includes(A2UI_BASIC_CATALOG_ID));
  assert.ok(renderUi.description.includes(A2UI_BOTKINS_CATALOG_ID));
});

// ── Round 2: Media URL safety & Spec Conformance Fixtures ──────────────────

test("isSafeA2uiMediaUrl allows https and Botkins-served URLs only (rejects data:video, file:, javascript:, arbitrary http)", () => {
  assert.equal(isSafeA2uiMediaUrl("https://cdn.example.com/demo.mp4"), true);
  assert.equal(isSafeA2uiMediaUrl("botkins-media://clip-1.mp4"), true);
  assert.equal(isSafeA2uiMediaUrl("/media/clip-1.mp3"), true);
  assert.equal(isSafeA2uiMediaUrl("http://127.0.0.1:4123/artifacts/demo.mp4"), true);
  assert.equal(isSafeA2uiMediaUrl("data:video/mp4;base64,AAAA"), false);
  assert.equal(isSafeA2uiMediaUrl("data:audio/mpeg;base64,AAAA"), false);
  assert.equal(isSafeA2uiMediaUrl("file:///etc/passwd"), false);
  assert.equal(isSafeA2uiMediaUrl("javascript:alert(1)"), false);
  assert.equal(isSafeA2uiMediaUrl("http://untrusted.example.com/clip.mp4"), false);
});

test("spec conformance: official v1.0 schemas, all 43 Basic Catalog examples, contact_form_example.jsonl, invalid cases, and emitted renderer_to_agent envelopes", () => {
  const fixtureRoot = new URL("./fixtures/a2ui-v1_0/", import.meta.url);
  // 1) Vendored official schemas parse cleanly and carry official v1.0 $ids
  for (const schemaFile of ["agent_to_renderer.json", "renderer_to_agent.json", "common_types.json", "catalog_definition.json", "renderer_capabilities.json", "catalogs/basic/catalog.json"]) {
    const schema = JSON.parse(readFileSync(new URL(schemaFile, fixtureRoot), "utf8"));
    assert.ok(schema.$id && schema.$schema, `${schemaFile} must have $id and $schema`);
  }

  // 2) Every official Basic Catalog v1 example must pass validation & surface application
  const examplesDir = new URL("./examples/", fixtureRoot);
  const exampleFiles = readdirSync(examplesDir).filter((f) => f.endsWith(".json")).sort();
  assert.ok(exampleFiles.length >= 40, `Expected official Basic examples, got ${exampleFiles.length}`);
  for (const file of exampleFiles) {
    const raw = JSON.parse(readFileSync(new URL(file, examplesDir), "utf8"));
    const msgs = Array.isArray(raw) ? raw : Array.isArray(raw.messages) ? raw.messages : [raw];
    assert.doesNotThrow(() => applyA2uiMessages([], msgs), `Official example ${file} must pass`);
  }

  // 3) Official contact_form_example.jsonl must pass
  const contactLines = readFileSync(new URL("./cases/contact_form_example.jsonl", fixtureRoot), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.doesNotThrow(() => applyA2uiMessages([], contactLines));

  // 4) Known-invalid v1.0 cases must fail (e.g. v0.9 theme on createSurface, missing catalogId on callRendererFunction)
  assert.throws(
    () =>
      validateA2uiMessage({
        version: "1.0",
        createSurface: { surfaceId: "s1", theme: { primaryColor: "#000" }, components: [{ id: "root", component: "Text", text: "hi" }] },
      }),
    /theme/,
  );
  const callFnCases = JSON.parse(readFileSync(new URL("./cases/call_function_message.json", fixtureRoot), "utf8"));
  for (const tc of callFnCases.tests) {
    if (tc.description.includes("missing catalogId")) {
      assert.throws(() => validateA2uiMessage(tc.data), `Expected invalid case to fail: ${tc.description}`);
    }
  }

  // 5) Official renderer_messages.json & function_response.json positive/negative cases match validateRendererToAgentMessage
  const rendererMsgCases = JSON.parse(readFileSync(new URL("./cases/renderer_messages.json", fixtureRoot), "utf8"));
  for (const tc of rendererMsgCases.tests) {
    if (tc.valid) {
      assert.doesNotThrow(() => validateRendererToAgentMessage(tc.data), `Expected valid renderer msg: ${tc.description}`);
    } else {
      assert.throws(() => validateRendererToAgentMessage(tc.data), `Expected invalid renderer msg: ${tc.description}`);
    }
  }
  const fnRespCases = JSON.parse(readFileSync(new URL("./cases/function_response.json", fixtureRoot), "utf8"));
  for (const tc of fnRespCases.tests) {
    if (tc.valid) {
      assert.doesNotThrow(() => validateRendererToAgentMessage(tc.data), `Expected valid function_response: ${tc.description}`);
    } else {
      assert.throws(() => validateRendererToAgentMessage(tc.data), `Expected invalid function_response: ${tc.description}`);
    }
  }

  // 6) Action and function envelopes we emit conform strictly to renderer_to_agent.json
  const emittedAction = buildRendererActionEnvelope({
    name: "deploy",
    surfaceId: "deploy-confirm",
    sourceComponentId: "go_btn",
    userMessage: "Deploy now",
    context: { service: "relay" },
  });
  assert.doesNotThrow(() => validateRendererToAgentMessage(emittedAction));
  const emittedCall = buildCallAgentFunctionEnvelope({
    surfaceId: "calc-1",
    functionCallId: "call-1",
    callFunction: { "@call": "computeSummary", catalogId: A2UI_BOTKINS_CATALOG_ID, args: { topic: "release" } },
  });
  assert.doesNotThrow(() => validateRendererToAgentMessage(emittedCall));
  const emittedResp = buildRendererFunctionResponseEnvelope({
    functionCallId: "rcall-1",
    value: "dark",
  });
  assert.doesNotThrow(() => validateRendererToAgentMessage(emittedResp));
});

test("normalizeA2uiTable handles canonical arrays, object rows/columns, missing cells, and compact-first detection", () => {
  const canonical = normalizeA2uiTable(
    ["Area", "Detail"],
    [
      ["Changed", "Copilot steering timeout + Interrupt & send fallback across desktop and mobile."],
      ["Verified"],
    ],
  );
  assert.deepEqual(canonical.columns, ["Area", "Detail"]);
  assert.deepEqual(canonical.rows, [
    ["Changed", "Copilot steering timeout + Interrupt & send fallback across desktop and mobile."],
    ["Verified", ""],
  ]);
  assert.equal(canonical.compactFirst, true);

  const objectShaped = normalizeA2uiTable(
    [{ key: "area", label: "Area" }, { key: "detail", label: "Detail" }],
    [
      { area: "Changed", detail: { text: "Fixed table rendering" } },
      { Area: "Status", Detail: "Green" },
    ],
  );
  assert.deepEqual(objectShaped.columns, ["Area", "Detail"]);
  assert.deepEqual(objectShaped.rows, [
    ["Changed", "Fixed table rendering"],
    ["Status", "Green"],
  ]);
  assert.equal(objectShaped.compactFirst, false);

  const derivedCols = normalizeA2uiTable([], [{ env: "prod", status: "ok" }]);
  assert.deepEqual(derivedCols.columns, ["env", "status"]);
  assert.deepEqual(derivedCols.rows, [["prod", "ok"]]);
});

test("stackA2uiTable stacks comparisons by option and other tables by row, and leaves two columns alone", () => {
  const cmp = stackA2uiTable(["Criterion", "Firebase", "Play"], [["Install today", "Yes", "No"], ["Limit", "500", "100"]]);
  assert.deepEqual(cmp, [
    { title: "Firebase", items: [{ label: "Install today", value: "Yes" }, { label: "Limit", value: "500" }] },
    { title: "Play", items: [{ label: "Install today", value: "No" }, { label: "Limit", value: "100" }] },
  ]);
  const byRow = stackA2uiTable(["Env", "Status", "Owner"], [["prod", "ok", "Alfie"]]);
  assert.deepEqual(byRow, [{ title: "prod", items: [{ label: "Status", value: "ok" }, { label: "Owner", value: "Alfie" }] }]);
  assert.equal(stackA2uiTable(["Key", "Value"], [["a", "b"]]), null);
  assert.equal(stackA2uiTable(["A", "B", "C"], []), null);
});

// ── Modal plain-text summary & Botkins openSpace + deep links ──────────────

test("summarizeA2uiSurface includes Modal content alongside the Modal trigger", () => {
  const surface = {
    surfaceId: "brief-modal-summary",
    version: "1.0",
    catalogId: A2UI_BASIC_CATALOG_ID,
    components: [
      { id: "root", component: "Card", child: "col" },
      { id: "col", component: "Column", children: ["modal"] },
      { id: "modal", component: "Modal", trigger: "trig_btn", content: "modal_body" },
      { id: "trig_btn", component: "Button", child: "trig_lbl", action: { event: { name: "open_brief" } } },
      { id: "trig_lbl", component: "Text", text: "Open brief" },
      { id: "modal_body", component: "Text", text: "Weather is 72F and sunny." },
    ],
    dataModel: {},
  };
  const summary = summarizeA2uiSurface(surface);
  assert.ok(summary.lines.includes("Weather is 72F and sunny."), "Modal content must appear in plain-text fallback summary");
  assert.equal(summary.actions.length, 1);
  assert.equal(summary.actions[0].label, "Open brief");
});

test("Botkins catalog openSpace: schema, validation, render_ui docs, deep-link parsing, ACL resolution, and renderer execution", async () => {
  const botkinsCat = JSON.parse(readFileSync(new URL("../desktop/link/a2ui-botkins-catalog.json", import.meta.url), "utf8"));
  const validatedCat = validateCatalogDefinition(botkinsCat);
  assert.ok(validatedCat.functions.openSpace, "openSpace must exist in Botkins catalog");
  assert.equal(validatedCat.functions.openSpace.allowedCallers, "rendererOnly");
  assert.equal(validatedCat.functions.openSpace.requiresUserActivation, true);
  assert.equal(validatedCat.functions.openSpace.sideEffecting, true);
  assert.equal(validatedCat.functions.openSpace.returnType, "void");

  const lookedUp = lookupCatalogFunction("openSpace", A2UI_BOTKINS_CATALOG_ID, {
    surfaceCatalogId: A2UI_BOTKINS_CATALOG_ID,
  });
  assert.ok(lookedUp);
  assert.equal(lookedUp.def.allowedCallers, "rendererOnly");

  // render_ui tool fullDescription names openSpace with an example
  const { ws, bot, chat, run } = makeMockWorkspace();
  const renderUi = a2uiTools(ws, bot, chat, run, { stopped: false }).find((t) => t.name === "render_ui");
  assert.ok(renderUi?.fullDescription.includes("openSpace"), "render_ui fullDescription should document openSpace");
  assert.ok(renderUi?.fullDescription.includes("morning-brief"), "render_ui fullDescription should include an openSpace example");

  // Valid openSpace button on a Botkins-catalog surface passes validation
  assert.doesNotThrow(() =>
    validateA2uiMessages([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "gordie-morning",
          catalogId: A2UI_BOTKINS_CATALOG_ID,
          components: [
            { id: "root", component: "Card", child: "col" },
            { id: "col", component: "Column", children: ["btn"] },
            {
              id: "btn",
              component: "Button",
              variant: "primary",
              child: "btn_lbl",
              action: {
                functionCall: {
                  "@call": "openSpace",
                  args: { space: "s_mf5nguxqz5", panel: "morning-brief" },
                },
              },
            },
            { id: "btn_lbl", component: "Text", text: "Open today's brief" },
          ],
          dataModel: {},
        },
      },
    ]),
  );

  // Validation rejects missing, empty, or non-string `space` and non-string `panel`
  for (const badArgs of [
    {},
    { space: "" },
    { space: "   " },
    { space: 123 },
    { space: null },
    { space: "s_mf5nguxqz5", panel: 42 },
    { space: "s_mf5nguxqz5", unknownKey: "x" },
  ]) {
    assert.throws(
      () =>
        validateA2uiMessages([
          {
            version: "1.0",
            createSurface: {
              surfaceId: "bad-open-space",
              catalogId: A2UI_BOTKINS_CATALOG_ID,
              components: [
                {
                  id: "root",
                  component: "Button",
                  child: "lbl",
                  action: { functionCall: { "@call": "openSpace", args: badArgs } },
                },
                { id: "lbl", component: "Text", text: "Go" },
              ],
              dataModel: {},
            },
          },
        ]),
      /openSpace|required arg|must be a (?:non-empty )?string|unknown arg/,
      `Expected validation rejection for args=${JSON.stringify(badArgs)}`,
    );
  }

  // parseSpaceDeepLink + isSafeA2uiUrl({ allowDeepLink })
  assert.deepEqual(parseSpaceDeepLink("botkins://space/s_mf5nguxqz5?panel=morning-brief"), {
    space: "s_mf5nguxqz5",
    panel: "morning-brief",
  });
  assert.deepEqual(parseSpaceDeepLink("botkins://space/Today"), { space: "Today" });
  assert.equal(parseSpaceDeepLink("botkins://join?token=abc"), null);
  assert.equal(parseSpaceDeepLink("https://botkins.app/space/s1"), null);
  assert.equal(isSafeA2uiUrl("botkins://space/s_mf5nguxqz5?panel=morning-brief"), false);
  assert.equal(isSafeA2uiUrl("botkins://space/s_mf5nguxqz5?panel=morning-brief", { allowDeepLink: true }), true);
  assert.equal(isSafeA2uiUrl("botkins://evil/hack", { allowDeepLink: true }), false);

  // resolveAccessibleSpace enforces access control (only spaces viewer can open; matches id or name)
  const viewerSpaces = [
    { id: "s_mf5nguxqz5", name: "Today", builtin: "today", mine: true, can: "own" },
    { id: "s_team", name: "Launch Ops", mine: false, can: "view" },
    { id: "s_denied", name: "Private Vault", mine: false, can: null },
  ];
  assert.equal(resolveAccessibleSpace(viewerSpaces, "s_mf5nguxqz5")?.id, "s_mf5nguxqz5");
  assert.equal(resolveAccessibleSpace(viewerSpaces, "today")?.id, "s_mf5nguxqz5");
  assert.equal(resolveAccessibleSpace(viewerSpaces, "Launch Ops")?.id, "s_team");
  assert.equal(resolveAccessibleSpace(viewerSpaces, "s_denied"), null, "Space with can:null must be rejected");
  assert.equal(resolveAccessibleSpace(viewerSpaces, "Private Vault"), null, "Forbidden space by name must be rejected");
  assert.equal(resolveAccessibleSpace(viewerSpaces, "s_unknown"), null, "Unknown space id must be rejected");

  // executeRendererFunctionCall invokes openSpace handler only when userActivated + confirmed
  const calls = [];
  const res = await executeRendererFunctionCall(
    {
      version: "1.0",
      callRendererFunction: {
        functionCallId: "rcall-space-1",
        callFunction: {
          "@call": "openSpace",
          catalogId: A2UI_BOTKINS_CATALOG_ID,
          args: { space: "s_mf5nguxqz5", panel: "morning-brief" },
        },
      },
    },
    {
      surfaceCatalogId: A2UI_BOTKINS_CATALOG_ID,
      userActivated: true,
      handlers: {
        confirmSideEffect: () => true,
        openSpace: ({ space, panel }) => calls.push({ space, panel }),
      },
    },
  );
  assert.equal(res.rendererFunctionResponse.error, undefined);
  assert.deepEqual(calls, [{ space: "s_mf5nguxqz5", panel: "morning-brief" }]);
});

test("NutritionFacts validates rows, rejects bad rows, and summarizes as a text label", () => {
  const msg = {
    version: "1.0",
    createSurface: {
      surfaceId: "nf-1",
      catalogId: A2UI_BOTKINS_CATALOG_ID,
      dataModel: { kcal: 222 },
      components: [
        {
          id: "root",
          component: "NutritionFacts",
          subtitle: "Homemade Maple Dijon Dressing",
          servings: "Approximately 4.9 servings per recipe",
          servingSize: "50 g",
          calories: { "@path": "/kcal" },
          nutrients: [
            { name: "Total Fat", amount: "22.4 g", dailyValue: 29 },
            { name: "Saturated Fat", amount: "3.1 g", dailyValue: "16%", indent: 1 },
            { name: "Trans Fat", amount: "0 g", indent: 1 },
          ],
          vitamins: [{ name: "Iron", amount: "0.3 mg", dailyValue: 2 }],
        },
      ],
    },
  };
  assert.equal(validateA2uiMessages([msg]).length, 1);
  const surface = applyA2uiMessages([], [msg], { botId: "bot-1" }).surfaces.get("nf-1");
  const { lines } = summarizeA2uiSurface(surface);
  assert.ok(lines.includes("Nutrition Facts: Homemade Maple Dijon Dressing"));
  assert.ok(lines.includes("Calories: 222"));
  assert.ok(lines.includes("Total Fat 22.4 g (29% DV)"));
  assert.ok(lines.includes("  Saturated Fat 3.1 g (16% DV)"));
  assert.ok(lines.includes("  Trans Fat 0 g"));

  const bad = (nutrients) => () =>
    validateA2uiMessages([{ ...msg, createSurface: { ...msg.createSurface, components: [{ ...msg.createSurface.components[0], nutrients }] } }]);
  assert.throws(bad([{ amount: "1 g" }]), /requires "name"/);
  assert.throws(bad([{ name: "Fat", indent: 3 }]), /indent must be 0, 1 or 2/);
  assert.throws(bad([{ name: "Fat", color: "red" }]), /unknown property "color"/);
  assert.throws(bad("Fat"), /must be an array/);
});

// ── Phase 2: Living-Card Primitive Suite (all 8 archetypes) ────────────────

test("Phase 2 Botkins catalog validates all 8 living-card primitives, Progress.valueLabel, Button.labelTemplate, and link-host parity", () => {
  // Byte-identical mirror parity across catalog JSON, runtime validator, and TypeScript declarations
  for (const file of ["a2ui-botkins-catalog.json", "a2ui.mjs", "a2ui.d.mts"]) {
    const desk = readFileSync(new URL(`../desktop/link/${file}`, import.meta.url));
    const mob = readFileSync(new URL(`../../mobile/link-host/${file}`, import.meta.url));
    assert.ok(desk.equals(mob), `desktop/desktop/link/${file} must be byte-identical to mobile/link-host/${file}`);
  }

  const botkinsCat = JSON.parse(readFileSync(new URL("../desktop/link/a2ui-botkins-catalog.json", import.meta.url), "utf8"));
  const validatedCat = validateCatalogDefinition(botkinsCat);
  for (const name of [
    "ScheduleStrip",
    "Checklist",
    "ActionRow",
    "PipelineStepper",
    "TriageList",
    "ControlGrid",
    "CompareCards",
    "SlotGrid",
  ]) {
    assert.ok(validatedCat.components[name], `Botkins catalog must define ${name}`);
  }

  // Full surface exercising all 8 primitives + upgraded Progress + upgraded Button.labelTemplate
  const messages = [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "phase2-all-primitives",
        catalogId: A2UI_BOTKINS_CATALOG_ID,
        sendDataModel: true,
        components: [
          {
            id: "root",
            component: "Column",
            children: ["sched", "chk", "arow", "pipe", "triage", "ctrl", "cmp", "slots", "prog", "cta"],
          },
          {
            id: "sched",
            component: "ScheduleStrip",
            title: "Today's schedule",
            activeId: { "@path": "/activeEvent" },
            items: [
              { id: "e1", time: "9:30 AM", title: "Standup", duration: "15m", tag: "Zoom", tone: "lavender" },
              { id: "e2", time: "2:00 PM", title: "Design review", duration: "45m", tone: "sage" },
            ],
          },
          {
            id: "chk",
            component: "Checklist",
            title: "Before lunch",
            items: { "@path": "/tasks" },
          },
          {
            id: "arow",
            component: "ActionRow",
            icon: "lock",
            title: "Merge PR #489",
            subtitle: "All 6 checks passing",
            badge: "Ready",
            status: { "@path": "/mergeStatus" },
            actions: [
              {
                id: "merge",
                label: "Merge",
                variant: "primary",
                tone: "warning",
                confirm: { prompt: "Merge PR #489 to main?", confirmLabel: "Confirm merge", tone: "warning" },
                action: { event: { name: "merge_pr" } },
              },
            ],
          },
          {
            id: "pipe",
            component: "PipelineStepper",
            title: "Release pipeline",
            steps: { "@path": "/pipeline" },
          },
          {
            id: "triage",
            component: "TriageList",
            title: "Inbox triage",
            items: { "@path": "/inbox" },
          },
          {
            id: "ctrl",
            component: "ControlGrid",
            title: "Smart home",
            columns: 2,
            activeScene: { "@path": "/scene" },
            scenes: [{ id: "night", label: "Goodnight" }],
            tiles: { "@path": "/devices" },
          },
          {
            id: "cmp",
            component: "CompareCards",
            title: "Choose plan",
            selected: { "@path": "/selectedPlan" },
            labelPath: "/selectedPlanLabel",
            options: [
              { id: "pro", tag: "Recommended", tagTone: "positive", title: "Pro", price: "$24/mo", specs: ["Unlimited bots"] },
              { id: "team", title: "Team", price: "$49/mo", specs: ["Shared spaces"] },
            ],
          },
          {
            id: "slots",
            component: "SlotGrid",
            title: "Pick a time",
            selected: { "@path": "/selectedSlot" },
            labelPath: "/selectedSlotLabel",
            days: [
              {
                label: "Tomorrow",
                slots: [
                  { id: "s1", label: "10:00 AM", value: "2026-04-19T10:00" },
                  { id: "s2", label: "2:30 PM", value: "2026-04-19T14:30" },
                ],
              },
            ],
          },
          {
            id: "prog",
            component: "Progress",
            label: "Dining budget",
            value: 640,
            max: 800,
            tone: "warning",
            valueLabel: "$640",
          },
          {
            id: "cta",
            component: "Button",
            variant: "primary",
            labelTemplate: "Confirm {{selectedSlotLabel}}",
            action: { event: { name: "confirm_slot" } },
          },
        ],
        dataModel: {
          activeEvent: "e1",
          mergeStatus: "pending",
          scene: "night",
          selectedPlan: "pro",
          selectedPlanLabel: "Pro",
          selectedSlot: "2026-04-19T10:00",
          selectedSlotLabel: "Tomorrow 10:00 AM",
          tasks: [
            { id: "t1", label: "Send invoice", done: true },
            { id: "t2", label: "Review mockups", done: false },
          ],
          pipeline: [
            { id: "p1", label: "Build", status: "done", progress: 100 },
            { id: "p2", label: "Test", status: "running", progress: 65 },
          ],
          inbox: [
            {
              id: "m1",
              title: "Alex Rivera",
              subtitle: "Can we push the demo to Thursday?",
              status: "open",
              actions: [{ id: "arch", label: "Archive", resolveStatus: "archived" }],
              reply: { draft: "Thursday works!" },
            },
          ],
          devices: [
            { id: "lamp", kind: "toggle", label: "Desk lamp", value: true },
            { id: "lock", kind: "confirmToggle", label: "Front door", value: true },
            { id: "therm", kind: "stepper", label: "Thermostat", value: 70, min: 60, max: 80, step: 1, unit: "°F" },
            { id: "water", kind: "counter", label: "Water", value: 24, goal: 64, step: 8, unit: " oz", incrementLabel: "+8 oz" },
          ],
        },
      },
    },
  ];

  const applied = applyA2uiMessages([], messages);
  assert.equal(applied.surfaces.size, 1);
  const surface = applied.surfaces.get("phase2-all-primitives");
  assert.ok(surface);
  assert.equal(hasUnsupportedA2uiComponent(surface), false);

  // Plain-text fallback summary covers all 8 primitives cleanly
  const summary = summarizeA2uiSurface(surface);
  assert.match(summary.text, /9:30 AM Standup/);
  assert.match(summary.text, /\[x\] Send invoice/);
  assert.match(summary.text, /\[ \] Review mockups/);
  assert.match(summary.text, /Merge PR #489/);
  assert.match(summary.text, /Build: done/);
  assert.match(summary.text, /Alex Rivera/);
  assert.match(summary.text, /Thermostat: 70°F/);
  assert.match(summary.text, /\* Pro \(\$24\/mo\)/);
  assert.match(summary.text, /Pick a time/);
  assert.ok(summary.actions.some((a) => a.label === "Confirm Tomorrow 10:00 AM"));

  const progressSummary = summarizeA2uiSurface({
    ...surface,
    components: [
      { id: "root", component: "Progress", label: "Dining budget", value: 640, max: 800, tone: "warning", valueLabel: "$640" },
    ],
  });
  assert.match(progressSummary.text, /Dining budget: \$640/);

  // Reject malformed Phase 2 components
  assert.throws(
    () =>
      validateA2uiMessages([
        {
          version: "1.0",
          createSurface: {
            surfaceId: "bad-slots",
            catalogId: A2UI_BOTKINS_CATALOG_ID,
            components: [{ id: "root", component: "SlotGrid", days: "not-an-array" }],
          },
        },
      ]),
    /days must be/,
  );
  assert.throws(
    () =>
      validateA2uiMessages([
        {
          version: "1.0",
          createSurface: {
            surfaceId: "bad-btn",
            catalogId: A2UI_BASIC_CATALOG_ID,
            components: [{ id: "root", component: "Button", action: { event: { name: "go" } } }],
          },
        },
      ]),
    /labelTemplate/,
  );
});

test("Phase 2 helpers: interpolateA2uiTemplate, destructive two-step confirmation policy, and batched array patches", () => {
  // Template interpolation
  const model = {
    selected: "Thu 2:30 PM",
    plan: { title: "Pro Plan", price: "$24" },
    tags: ["fast", "local"],
  };
  assert.equal(interpolateA2uiTemplate("Confirm {{selected}}", model), "Confirm Thu 2:30 PM");
  assert.equal(interpolateA2uiTemplate("Pick {{/plan/title}} ({{plan.price}})", model), "Pick Pro Plan ($24)");
  assert.equal(interpolateA2uiTemplate("Tags: {{tags}}", model), "Tags: fast, local");
  assert.equal(interpolateA2uiTemplate("Missing: {{none}}", model), "Missing: ");

  // Destructive confirmation policy
  assert.equal(isDestructiveA2uiAction({ label: "Unlock front door", action: { event: { name: "unlock_door" } } }), true);
  assert.equal(isDestructiveA2uiAction({ label: "Delete account", action: { event: { name: "delete_user" } } }), true);
  assert.equal(isDestructiveA2uiAction({ label: "Merge PR #489", action: { event: { name: "merge_pr" } } }), true);
  assert.equal(isDestructiveA2uiAction({ label: "Flag cancel", action: { event: { name: "flag_cancel" } } }), true);
  assert.equal(isDestructiveA2uiAction({ label: "Archive", action: { event: { name: "archive_mail" } } }), false);
  assert.equal(isDestructiveA2uiAction({ label: "Confirm slot", action: { event: { name: "book_slot" } } }), false);

  const implicitUnlock = resolveActionConfirmConfig({
    label: "Unlock",
    title: "Front Door",
    action: { event: { name: "unlock_front_door" } },
  });
  assert.ok(implicitUnlock);
  assert.equal(implicitUnlock.tone, "negative");

  const explicit = resolveActionConfirmConfig({
    confirm: { prompt: "Really merge?", confirmLabel: "Yes, merge", tone: "warning" },
    label: "Merge",
  });
  assert.equal(explicit?.prompt, "Really merge?");
  assert.equal(explicit?.confirmLabel, "Yes, merge");
  assert.equal(explicit?.tone, "warning");

  // Batched chat.a2uiPatchData updates array indices and multiple paths in one zero-LLM call
  const { ws, submitted } = makeFakeWorkspace();
  const chat = ws.chat("chat-main");
  chat.messages.push({
    role: "assistant",
    text: "Living card",
    time: Date.now(),
    a2uiSurfaces: [
      {
        surfaceId: "batch-card",
        version: "1.0",
        catalogId: A2UI_BOTKINS_CATALOG_ID,
        components: [{ id: "root", component: "Text", text: "Hi" }],
        dataModel: {
          tasks: [{ id: "t1", checked: false }],
          selectedSlot: "",
          selectedSlotLabel: "",
        },
      },
    ],
  });
  const res = handleChatA2uiPatchData(
    ws,
    chat.id,
    {
      surfaceId: "batch-card",
      patches: [
        { path: "/tasks/0/checked", value: true },
        { path: "/selectedSlot", value: "2026-04-19T14:30" },
        { path: "/selectedSlotLabel", value: "Tomorrow 2:30 PM" },
      ],
    },
    "owner",
  );
  assert.equal(res.surface.dataModel.tasks[0].checked, true);
  assert.equal(res.surface.dataModel.selectedSlot, "2026-04-19T14:30");
  assert.equal(res.surface.dataModel.selectedSlotLabel, "Tomorrow 2:30 PM");
  assert.equal(submitted.length, 0, "Batched living-state patch must trigger zero LLM turns");

  // summarizeA2uiSurface preserves confirm, tone, and title metadata for fallback confirmation checks
  const summary = summarizeA2uiSurface({
    surfaceId: "fallback-meta",
    catalogId: A2UI_BOTKINS_CATALOG_ID,
    components: [
      { id: "root", component: "Column", children: ["arow", "btn"] },
      {
        id: "arow",
        component: "ActionRow",
        title: "Production deploy",
        actions: [
          {
            id: "go",
            label: "Proceed",
            tone: "negative",
            confirm: { prompt: "Proceed with production deploy?", confirmLabel: "Deploy", tone: "negative" },
            action: { event: { name: "proceed_prod" } },
          },
        ],
      },
      {
        id: "btn",
        component: "Button",
        labelTemplate: "Remove key",
        confirm: { prompt: "Remove API key?", confirmLabel: "Remove", tone: "warning" },
        action: { event: { name: "remove_key" } },
      },
    ],
    dataModel: {},
  });
  assert.equal(summary.actions.length, 2);
  assert.equal(summary.actions[0].title, "Production deploy");
  assert.equal(summary.actions[0].tone, "negative");
  assert.deepEqual(summary.actions[0].confirm, {
    prompt: "Proceed with production deploy?",
    confirmLabel: "Deploy",
    tone: "negative",
  });
  assert.deepEqual(summary.actions[1].confirm, {
    prompt: "Remove API key?",
    confirmLabel: "Remove",
    tone: "warning",
  });
});

// ── Phase 3: CardDeck, HeroArtifact & OptionList ───────────────────────────

test("Phase 3 Botkins catalog validates CardDeck, all 8 HeroArtifact variants + 5 tones, OptionList inline/sheet, tree refs, and link-host parity", () => {
  for (const file of ["a2ui-botkins-catalog.json", "a2ui.mjs", "a2ui.d.mts"]) {
    const desk = readFileSync(new URL(`../desktop/link/${file}`, import.meta.url));
    const mob = readFileSync(new URL(`../../mobile/link-host/${file}`, import.meta.url));
    assert.ok(desk.equals(mob), `desktop/desktop/link/${file} must be byte-identical to mobile/link-host/${file}`);
  }

  const botkinsCat = JSON.parse(readFileSync(new URL("../desktop/link/a2ui-botkins-catalog.json", import.meta.url), "utf8"));
  const validatedCat = validateCatalogDefinition(botkinsCat);
  for (const name of ["CardDeck", "HeroArtifact", "OptionList"]) {
    assert.ok(validatedCat.components[name], `Botkins catalog must define ${name}`);
  }

  assert.equal(isCardDeckStepResolved("done"), true);
  assert.equal(isCardDeckStepResolved("skipped"), true);
  assert.equal(isCardDeckStepResolved("confirmed"), true);
  assert.equal(isCardDeckStepResolved("pending"), false);
  assert.equal(findNextPendingCardDeckIndex(["done", "pending", "pending"], 0), 1);
  assert.equal(findNextPendingCardDeckIndex(["pending", "done", "done"], 2), 0);
  assert.equal(findNextPendingCardDeckIndex(["done", "skipped", "confirmed"], 1), -1);

  assert.ok(A2UI_HERO_VARIANTS.has("calendar"));
  assert.ok(A2UI_HERO_VARIANTS.has("pr-checks"));
  assert.ok(A2UI_HERO_VARIANTS.has("habit-rings"));
  assert.deepEqual([...A2UI_HERO_TONES], ["lavender", "sage", "peach", "blue", "neutral"]);

  const messages = [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "phase3-focus-deck",
        catalogId: A2UI_BOTKINS_CATALOG_ID,
        sendDataModel: true,
        components: [
          {
            id: "root",
            component: "CardDeck",
            title: "Morning triage",
            subtitle: "3 quick decisions",
            activeIndex: { "@path": "/deck/activeIndex" },
            completedPath: "/deck/completed",
            allowSkip: true,
            completeTitle: "All done!",
            completeSubtitle: "Your morning is clear.",
            steps: [
              { id: "cal", label: "Calendar", icon: "calendar", child: "step_cal" },
              { id: "pr", label: "PR #491", icon: "checkCircle", child: "step_pr" },
              { id: "home", label: "Home", icon: "home", child: "step_home" },
            ],
          },
          { id: "step_cal", component: "Column", children: ["hero_cal", "opt_sheet", "cta_cal"] },
          {
            id: "hero_cal",
            component: "HeroArtifact",
            variant: "calendar",
            tone: "lavender",
            eyebrow: "Tue · Apr 21",
            meta: "2 conflicts",
            title: "Design sync overlaps dentist",
            items: [
              { id: "s1", time: "2:00 PM", label: "Design sync", status: "conflict" },
              { id: "s2", time: "4:00 PM", label: "Open window", status: "open" },
            ],
          },
          {
            id: "opt_sheet",
            component: "OptionList",
            presentation: "sheet",
            title: "Reschedule design sync",
            subtitle: "Pick an open slot",
            triggerLabelTemplate: "Move to {{slotLabel}}",
            confirmLabelTemplate: "Confirm {{slotLabel}}",
            selected: { "@path": "/slot" },
            labelPath: "/slotLabel",
            options: [
              { id: "a", value: "thu_10", title: "Thu 10:00 AM", subtitle: "All 4 attendees free", badge: "Best" },
              { id: "b", value: "fri_14", title: "Fri 2:00 PM", subtitle: "After standup", badge: "Open" },
            ],
            action: { event: { name: "reschedule_meeting" } },
          },
          {
            id: "cta_cal",
            component: "Button",
            variant: "primary",
            labelTemplate: "Selected: {{slotLabel}}",
            action: { event: { name: "confirm_cal" } },
          },
          { id: "step_pr", component: "Column", children: ["hero_pr", "opt_inline"] },
          {
            id: "hero_pr",
            component: "HeroArtifact",
            variant: "pr-checks",
            tone: "sage",
            eyebrow: "PR #491",
            title: "A2UI Living Cards",
            additions: 412,
            deletions: 38,
            items: [
              { id: "c1", label: "Desktop", status: "pass" },
              { id: "c2", label: "Mobile", status: "pass" },
            ],
          },
          {
            id: "opt_inline",
            component: "OptionList",
            presentation: "inline",
            title: "Merge mode",
            selected: { "@path": "/mergeMode" },
            options: [
              { id: "squash", value: "squash", title: "Squash and merge", badge: "Default" },
              { id: "rebase", value: "rebase", title: "Rebase and merge" },
            ],
          },
          {
            id: "step_home",
            component: "Column",
            children: ["hero_weather", "hero_bill", "hero_home", "hero_habits", "hero_team", "hero_metric"],
          },
          { id: "hero_weather", component: "HeroArtifact", variant: "weather", tone: "peach", title: "Rain at 5 PM", value: "68°" },
          { id: "hero_bill", component: "HeroArtifact", variant: "receipt", tone: "peach", title: "Austin Energy", value: "$142.80" },
          { id: "hero_home", component: "HeroArtifact", variant: "home-scene", tone: "sage", title: "Evening Scene", items: [{ id: "l1", label: "Porch", status: "on" }] },
          { id: "hero_habits", component: "HeroArtifact", variant: "habit-rings", tone: "sage", title: "Daily rings", items: [{ id: "h1", label: "Move", progress: 82 }] },
          { id: "hero_team", component: "HeroArtifact", variant: "bot-team", tone: "blue", title: "Squad", items: [{ id: "b1", label: "Glory", subtitle: "Code" }] },
          { id: "hero_metric", component: "HeroArtifact", variant: "metric-hero", tone: "neutral", title: "Focus score", value: "94%", delta: "+6%" },
        ],
        dataModel: {
          deck: { activeIndex: 0, completed: {} },
          slot: "thu_10",
          slotLabel: "Thu 10:00 AM",
          mergeMode: "squash",
        },
      },
    },
  ];

  const applied = applyA2uiMessages([], messages);
  const surface = applied.surfaces.get("phase3-focus-deck");
  assert.ok(surface);
  assert.equal(hasUnsupportedA2uiComponent(surface), false);

  const summary = summarizeA2uiSurface(surface);
  assert.match(summary.text, /Morning triage/);
  assert.match(summary.text, /\[ \] Calendar/);
  assert.match(summary.text, /PR #491 A2UI Living Cards/);
  assert.match(summary.text, /\* Thu 10:00 AM/);
  assert.match(summary.text, /Focus score 94%/);

  // Persisting deck progress via chat.a2uiPatchData writes with zero LLM turns
  const { ws, submitted } = makeFakeWorkspace();
  const chat = ws.chat("chat-main");
  chat.messages.push({ role: "assistant", text: "Deck", time: Date.now(), a2uiSurfaces: [surface] });
  const patched = handleChatA2uiPatchData(
    ws,
    chat.id,
    {
      surfaceId: "phase3-focus-deck",
      patches: [
        { path: "/deck/completed", value: { cal: "confirmed" } },
        { path: "/deck/activeIndex", value: 1 },
      ],
    },
    "owner",
  );
  assert.equal(patched.surface.dataModel.deck.activeIndex, 1);
  assert.deepEqual(patched.surface.dataModel.deck.completed, { cal: "confirmed" });
  assert.equal(submitted.length, 0);

  // Reject malformed Phase 3 components and dangling CardDeck step child references
  assert.throws(
    () =>
      applyA2uiMessages([], [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "bad-deck",
            catalogId: A2UI_BOTKINS_CATALOG_ID,
            components: [{ id: "root", component: "CardDeck", steps: [{ id: "s1", label: "One", child: "missing_child" }] }],
          },
        },
      ]),
    /missing_child/,
  );
  assert.throws(
    () =>
      validateA2uiMessages([
        {
          version: "1.0",
          createSurface: {
            surfaceId: "bad-hero",
            catalogId: A2UI_BOTKINS_CATALOG_ID,
            components: [{ id: "root", component: "HeroArtifact", variant: "unknown-variant" }],
          },
        },
      ]),
    /invalid variant/,
  );
  assert.throws(
    () =>
      validateA2uiMessages([
        {
          version: "1.0",
          createSurface: {
            surfaceId: "bad-hero-tone",
            catalogId: A2UI_BOTKINS_CATALOG_ID,
            components: [{ id: "root", component: "HeroArtifact", variant: "calendar", tone: "neon" }],
          },
        },
      ]),
    /tone/,
  );
  assert.throws(
    () =>
      validateA2uiMessages([
        {
          version: "1.0",
          createSurface: {
            surfaceId: "bad-opt",
            catalogId: A2UI_BOTKINS_CATALOG_ID,
            components: [{ id: "root", component: "OptionList", presentation: "drawer", options: [] }],
          },
        },
      ]),
    /presentation/,
  );
});

test("Phase 3 review fixes: fallback completeAction gating, confirm metadata preservation, and literal pending step status", () => {
  const baseDeckSurface = (completed) => ({
    surfaceId: "deck-review-summary",
    catalogId: A2UI_BOTKINS_CATALOG_ID,
    components: [
      {
        id: "root",
        component: "CardDeck",
        title: "Release deck",
        completedPath: "/deck/completed",
        tone: "negative",
        confirm: { prompt: "Delete release branch?", confirmLabel: "Yes, delete", tone: "negative" },
        completeActionLabel: "Delete branch",
        completeAction: { event: { name: "delete_branch" } },
        steps: [
          { id: "s1", label: "Step one", status: "pending", child: "opt_inline" },
          { id: "s2", label: "Step two", status: "pending", child: "txt_two" },
        ],
      },
      {
        id: "opt_inline",
        component: "OptionList",
        presentation: "inline",
        title: "Merge target",
        tone: "warning",
        confirm: { prompt: "Apply merge target?", confirmLabel: "Apply", tone: "warning" },
        options: [{ id: "o1", title: "Production", value: "prod" }],
        action: { event: { name: "apply_target" } },
      },
      { id: "txt_two", component: "Text", text: "Done checking" },
    ],
    dataModel: { deck: { completed } },
  });

  // Validator accepts confirm and tone on CardDeck and OptionList
  assert.equal(
    validateA2uiMessages([{ version: "1.0", createSurface: baseDeckSurface({}) }]).length,
    1,
  );

  // While any step is pending, fallback summary omits completeAction and keeps OptionList confirm metadata
  const partialSummary = summarizeA2uiSurface(baseDeckSurface({ s1: "done" }));
  assert.match(partialSummary.text, /1\. \[x\] Step one/, "completedPath must resolve a step even with literal status: pending");
  assert.match(partialSummary.text, /2\. \[ \] Step two/);
  assert.equal(
    partialSummary.actions.some((a) => a.componentId === "root:complete"),
    false,
    "Fallback CardDeck must not expose completeAction while steps are pending",
  );
  const optAct = partialSummary.actions.find((a) => a.componentId === "opt_inline");
  assert.ok(optAct);
  assert.equal(optAct.tone, "warning");
  assert.equal(optAct.title, "Merge target");
  assert.deepEqual(optAct.confirm, { prompt: "Apply merge target?", confirmLabel: "Apply", tone: "warning" });

  // Once every step is resolved, fallback exposes completeAction with confirm, tone, and title
  const fullSummary = summarizeA2uiSurface(baseDeckSurface({ s1: "done", s2: "skipped" }));
  assert.match(fullSummary.text, /1\. \[x\] Step one/);
  assert.match(fullSummary.text, /2\. \[x\] Step two/);
  const completeAct = fullSummary.actions.find((a) => a.componentId === "root:complete");
  assert.ok(completeAct, "Fallback CardDeck must expose completeAction once all steps are resolved");
  assert.equal(completeAct.tone, "negative");
  assert.equal(completeAct.title, "Release deck");
  assert.deepEqual(completeAct.confirm, { prompt: "Delete release branch?", confirmLabel: "Yes, delete", tone: "negative" });
});

test("DailyBrief: catalog validation, overlap clustering, clash resolution, live-now dimming, and chronological fallback", () => {
  // 1) Validation accepts full payload and rejects invalid tones/kinds/pointers/missing required fields
  const validBrief = {
    id: "root",
    component: "DailyBrief",
    eyebrow: "Daily Brief",
    locationWeather: "Overland Park · 46° Clear",
    title: "Wednesday, Dec 2",
    lead: "Two overlapping calls at noon; one in-person stop at 3.",
    date: "2026-12-02",
    timezone: "America/Chicago",
    weather: { temp: "46°", condition: "Clear", detail: "Calm · 84%", tone: "dawn" },
    allDay: [{ id: "ad-1", title: "Release freeze", tone: "warning" }],
    events: [
      {
        id: "ev-focus",
        start: "2026-12-02T07:30:00",
        end: "2026-12-02T08:30:00",
        title: "Morning deep work",
        kind: "focus",
      },
      {
        id: "ev-1",
        start: "2026-12-02T09:00:00",
        end: "2026-12-02T09:45:00",
        title: "Design critique",
        meta: "Figma · 4 people",
        kind: "event",
        url: "https://example.com/critique",
      },
      {
        id: "ev-clash-a",
        start: "2026-12-02T12:00:00",
        end: "2026-12-02T13:00:00",
        title: "Architecture sync",
        meta: "Zoom · Core",
        kind: "event",
        conflictGroup: "noon",
        url: "javascript:alert(1)",
      },
      {
        id: "ev-clash-b",
        start: "2026-12-02T12:15:00",
        end: "2026-12-02T13:00:00",
        title: "Partner lunch check-in",
        meta: "Meet · External",
        kind: "event",
        conflictGroup: "noon",
        phone: "+1 555-0199",
        notes: "Confirm Q1 rollout dates.",
      },
      {
        id: "ev-auto-a",
        start: "2026-12-02T14:00:00",
        end: "2026-12-02T15:00:00",
        title: "Auto overlap A",
        kind: "event",
      },
      {
        id: "ev-auto-b",
        start: "2026-12-02T14:30:00",
        end: "2026-12-02T15:15:00",
        title: "Auto overlap B",
        kind: "in_person",
        location: "400 Main St",
      },
      {
        id: "ev-break",
        start: "2026-12-02T15:30:00",
        end: "2026-12-02T16:00:00",
        title: "Walk outside",
        kind: "break",
      },
    ],
    hideQuietByDefault: true,
    selectedConflictsPath: "/attending",
    notes: [
      { id: "n-1", label: "Send notes to Alex", meta: "Before 5 PM" },
      { id: "n-2", label: "Confirm flights", done: true },
    ],
    notesStatePath: "/notesDone",
    actions: [
      { id: "act-resched", label: "Reschedule skipped", variant: "primary", action: { event: { name: "reschedule_skipped" } } },
    ],
  };

  const created = applyA2uiMessages([], [
    { version: A2UI_VERSION, createSurface: { surfaceId: "daily-brief-1", catalogId: A2UI_BOTKINS_CATALOG_ID } },
    { version: A2UI_VERSION, updateDataModel: { surfaceId: "daily-brief-1", value: { attending: {}, notesDone: {} } } },
    { version: A2UI_VERSION, updateComponents: { surfaceId: "daily-brief-1", components: [validBrief] } },
  ]);
  assert.equal(created.createdIds.length, 1);
  const surface = created.surfaces.get("daily-brief-1");
  assert.equal(hasUnsupportedA2uiComponent(surface), false);

  // Reject bad DailyBrief shapes
  assert.throws(() =>
    applyA2uiMessages([], [
      { version: A2UI_VERSION, createSurface: { surfaceId: "db-bad-1", catalogId: A2UI_BOTKINS_CATALOG_ID } },
      { version: A2UI_VERSION, updateComponents: { surfaceId: "db-bad-1", components: [{ id: "root", component: "DailyBrief", events: [] }] } },
    ]),
  );
  assert.throws(() =>
    applyA2uiMessages([], [
      { version: A2UI_VERSION, createSurface: { surfaceId: "db-bad-2", catalogId: A2UI_BOTKINS_CATALOG_ID } },
      {
        version: A2UI_VERSION,
        updateComponents: {
          surfaceId: "db-bad-2",
          components: [{ id: "root", component: "DailyBrief", title: "Wed", weather: { temp: "46°", condition: "Clear", tone: "tornado" }, events: [] }],
        },
      },
    ]),
  );
  assert.throws(() =>
    applyA2uiMessages([], [
      { version: A2UI_VERSION, createSurface: { surfaceId: "db-bad-3", catalogId: A2UI_BOTKINS_CATALOG_ID } },
      {
        version: A2UI_VERSION,
        updateComponents: {
          surfaceId: "db-bad-3",
          components: [{ id: "root", component: "DailyBrief", title: "Wed", events: [{ id: "e1", start: "09:00", title: "Bad", kind: "nap" }] }],
        },
      },
    ]),
  );

  // 2) Resolution: overlap clustering (explicit + automatic), auto stats, horizon bar, quiet folding, unsafe URL stripping, live-now/past dimming
  const resolved = resolveDailyBrief(validBrief, surface.dataModel, {}, { nowMinutes: 10 * 60 + 30 });
  assert.equal(resolved.eyebrow, "Daily Brief");
  assert.equal(resolved.openClashes, 2, "must count both explicit conflictGroup and automatic overlapping non-quiet events");
  assert.equal(resolved.totalClashes, 2);
  assert.equal(resolved.quietCount, 2, "focus + break events should be counted as quiet blocks");
  assert.equal(resolved.stats.length, 2, "auto-computed stats should include Scheduled and Clashes");
  assert.equal(resolved.stats[0].value, "5");
  assert.equal(resolved.stats[1].value, "2");
  assert.equal(resolved.stats[1].label, "Clashes");
  assert.ok(resolved.horizon, "horizon banner data should be present");
  assert.equal(resolved.horizon.showBar, true);
  assert.ok(resolved.horizon.segments.some((s) => s.kind === "clash"), "horizon bar must mark open clashes");
  assert.ok(resolved.horizon.ticks.length >= 2, "horizon bar must compute axis ticks");
  assert.ok(resolved.horizon.nowPct !== null && resolved.horizon.nowPct > 0 && resolved.horizon.nowPct < 100);

  const designGroup = resolved.groups.find((g) => g.events.some((e) => e.id === "ev-1"));
  assert.equal(designGroup.events[0].isPast, true, "09:00-09:45 event should be past at 10:30");
  const noonGroup = resolved.groups.find((g) => g.conflictGroup === "noon");
  assert.ok(noonGroup && noonGroup.isClash && !noonGroup.settled);
  assert.equal(noonGroup.events[0].safeUrl, "", "javascript: URL must be stripped");
  assert.equal(noonGroup.events[1].phone, "+1 555-0199");

  // Automatic overlap cluster has deterministic conflictGroup and 2 non-quiet events
  const autoGroup = resolved.groups.find((g) => g.events.some((e) => e.id === "ev-auto-a"));
  assert.ok(autoGroup && autoGroup.isClash && autoGroup.events.length === 2);

  // Resolving one clash via selectedConflictsPath updates openClashes and settled state
  const settledModel = { attending: { noon: "ev-clash-b" }, notesDone: { "n-1": true } };
  const resolvedSettled = resolveDailyBrief(validBrief, settledModel, {}, { nowMinutes: 10 * 60 + 30 });
  assert.equal(resolvedSettled.openClashes, 1);
  const settledNoon = resolvedSettled.groups.find((g) => g.conflictGroup === "noon");
  assert.equal(settledNoon.settled, true);
  assert.equal(settledNoon.selectedEventId, "ev-clash-b");
  assert.equal(resolvedSettled.notes[0].done, true);

  // getDailyBriefNowMinutes returns null for non-matching date and minutes for matching date
  const fixedNow = new Date("2026-12-02T16:30:00Z"); // 10:30 in America/Chicago (UTC-6)
  assert.equal(getDailyBriefNowMinutes("2026-12-02", "America/Chicago", fixedNow), 10 * 60 + 30);
  assert.equal(getDailyBriefNowMinutes("2026-12-03", "America/Chicago", fixedNow), null);

  // 3) Chronological plain-text fallback
  const summary = summarizeA2uiSurface({ ...surface, dataModel: settledModel });
  assert.match(summary.text, /Wednesday, Dec 2/);
  assert.match(summary.text, /46° Clear/);
  assert.match(summary.text, /All day: Release freeze/);
  assert.match(summary.text, /\[Settled\]/);
  assert.match(summary.text, /\[Attending\] Partner lunch check-in/);
  assert.match(summary.text, /\[Skipped\] Architecture sync/);
  assert.match(summary.text, /\[Conflict\]/);
  assert.match(summary.text, /\[x\] Send notes to Alex/);
  assert.equal(summary.actions.length, 1);
  assert.equal(summary.actions[0].label, "Reschedule skipped");
});



