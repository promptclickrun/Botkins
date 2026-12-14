// Focused tests for local-host native External Agents across Task Board assignment,
// multi-reviewer & pipeline reviews, workflow Agent/task steps, grant rechecks at every hop,
// cycle & owner-access prevention, attribution, and durable restart/offline recovery.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { createExternalPrincipals } from "../desktop/external-agents/principals.mjs";
import { createInboxService } from "../desktop/external-inbox/service.mjs";
import { MAX_EXTERNAL_HOPS } from "../desktop/external-work.mjs";
import { taskNeedsSpecificPerson } from "../desktop/link/task-roles.mjs";

const ALL = { mode: "all", ids: [] };
const SELECTED = (ids) => ({ mode: "selected", ids });

function setup(t, { reply = () => "Local bot done." } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-ext-board-wf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prompts = [];
  const makeClient = () => async () => {
    const handlers = new Set();
    const session = {
      on: (h) => (handlers.add(h), () => handlers.delete(h)),
      emit: (ev) => handlers.forEach((h) => h(ev)),
      disconnect: async () => {},
      abort: async () => {},
      send: async ({ prompt }) => {
        prompts.push(prompt);
        const text = await reply(prompt, prompts.length);
        const messageId = "m-" + prompts.length;
        session.emit({ type: "user.message", id: messageId, data: { messageId } });
        session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: text } });
        session.emit({ type: "session.idle", data: { mode: "interactive" } });
        return messageId;
      },
    };
    return { createSession: async () => session, resumeSession: async () => session, deleteSession: async () => {} };
  };
  let ws = new Workspace(dir, makeClient(), () => {}, { watchdogIntervalMs: 0, refreshPrices: false });
  let closed = false;
  const closeWs = () => {
    if (ws && !closed) {
      closed = true;
      ws.close();
    }
  };
  t.after(closeWs);
  const pip = ws.state.bots[0];
  const scout = ws.state.bots[1];

  function enroll(name, overrides = {}) {
    const p = ws.inbox.principals;
    const owner = p.ownerActor();
    const { code } = p.createInvitation({ roleId: "xt_messenger", overrides }, owner);
    const enrolled = p.enroll(code, { name, role: "Partner", source: "test" });
    assert.equal(enrolled.ok, true);
    const auth = p.authenticate(enrolled.token);
    assert.equal(auth.ok, true);
    return { ...enrolled, caller: auth.caller, owner };
  }

  function fullGrants(botIds = [pip.id], extraResources = {}) {
    return {
      bots: { view: SELECTED(botIds), send: SELECTED(botIds), receive: SELECTED(botIds) },
      resources: {
        tasks: { ...ALL, actions: ["read", "write"] },
        workflows: { ...ALL, actions: ["read", "run"] },
        projects: { ...ALL, actions: ["read"] },
        ...extraResources,
      },
    };
  }

  function restart() {
    closeWs();
    ws = new Workspace(dir, makeClient(), () => {}, { watchdogIntervalMs: 0, refreshPrices: false });
    closed = false;
    return ws;
  }

  return { dir, get ws() { return ws; }, close: closeWs, pip, scout, prompts, enroll, fullGrants, restart };
}

function settle(ws) {
  return Promise.all([...ws.locks.values()].map((p) => p.catch(() => {})));
}

function completeAsExternal(externalApi, caller, botId, requestId, replyText, { splitReply = false, outcome = "complete" } = {}) {
  const claim = externalApi.mutate(caller, botId, { version: 1, type: "claim", requestId, idempotencyKey: "claim:" + requestId });
  externalApi.mutate(caller, botId, { version: 1, type: "acknowledge", requestId, leaseId: claim.leaseId, idempotencyKey: "ack:" + requestId });
  if (outcome === "fail" || outcome === "decline") {
    return externalApi.mutate(caller, botId, {
      version: 1,
      type: outcome,
      requestId,
      leaseId: claim.leaseId,
      ...(replyText && { text: replyText }),
      idempotencyKey: outcome + ":" + requestId,
    });
  }
  if (splitReply) {
    externalApi.mutate(caller, botId, {
      version: 1,
      type: "reply",
      requestId,
      leaseId: claim.leaseId,
      text: replyText,
      idempotencyKey: "reply:" + requestId,
    });
    return externalApi.mutate(caller, botId, {
      version: 1,
      type: "complete",
      requestId,
      leaseId: claim.leaseId,
      idempotencyKey: "done:" + requestId,
    });
  }
  return externalApi.mutate(caller, botId, {
    version: 1,
    type: "complete",
    requestId,
    leaseId: claim.leaseId,
    text: replyText,
    idempotencyKey: "done:" + requestId,
  });
}

test("Stop persists across restart and rejects a leased worker's late reply and completion", async t => {
  const f = setup(t);
  const gus = f.enroll("Gus", f.fullGrants());
  const id = f.ws.tasks.save({ title: "Draft", assignee: { kind: "external", id: gus.principalId }, reviewers: [], status: "ready" });
  f.ws.tasks.tick();
  const { chatId, externalDispatch: { botId, requestId } } = f.ws.tasks.get(id);
  const { leaseId } = f.ws.inbox.service.external.mutate(gus.caller, botId, { version: 1, type: "claim", requestId, idempotencyKey: "claim:" + requestId });
  await f.ws.stop(chatId);
  const ws = f.restart();
  const { caller } = ws.inbox.principals.authenticate(gus.token);
  for (const type of ["reply", "complete"]) {
    assert.throws(() => ws.inbox.service.external.mutate(caller, botId, {
      version: 1, type, requestId, leaseId, text: `@${f.pip.name} Too late`, idempotencyKey: type + ":" + requestId,
    }), { code: "INVALID_STATE" });
    ws.tasks.tick();
  }
  const task = ws.tasks.get(id);
  assert.equal(task.status, "blocked");
  assert.equal(task.externalDispatch.settled, true);
  assert.equal(task.externalDispatch.requestId, requestId);
  assert.equal(ws.snapshot().chats.find(c => c.id === chatId).externalTaskRequestId, undefined);
  assert.equal(ws.chat(chatId).messages.some(m => m.text === "Too late"), false);
  await ws.submit(chatId, "Check something else");
  await settle(ws);
  assert.equal(task.status, "blocked", "an unrelated relay turn cannot finish the cancelled task");
});

test("task assignment: concurrent threads, attribution, no local path leak, scoped attachment, human Inbox stays clear", async (t) => {
  const f = setup(t);
  const projectId = f.ws.projects.create({ name: "Apollo", description: "Launch site" });
  const secretFile = join(f.dir, "spec.txt");
  const bytes = Buffer.from("Project Apollo spec body");
  writeFileSync(secretFile, bytes);
  const sha = createHash("sha256").update(bytes).digest("hex");

  const gus = f.enroll("Gus", f.fullGrants([f.pip.id], {
    attachments: { mode: "selected", ids: [sha], actions: ["read"] },
  }));

  const t1 = f.ws.tasks.save({
    title: "Draft launch checklist",
    body: "Cover rollback steps.",
    assignee: { kind: "external", id: gus.principalId },
    reviewers: [],
    projectId,
    attachments: [{ name: "spec.txt", path: secretFile, kind: "file" }],
    status: "ready",
  });
  const t2 = f.ws.tasks.save({
    title: "Audit metrics",
    body: "Check conversion funnel.",
    assignee: { kind: "external", id: gus.principalId },
    reviewers: [{ kind: "person", id: "owner" }],
    status: "ready",
  });

  // External-assigned tasks never clutter human Inbox before or during work.
  assert.equal(taskNeedsSpecificPerson(f.ws.tasks.get(t1), "owner"), false);
  assert.equal(taskNeedsSpecificPerson(f.ws.tasks.get(t2), "owner"), false);

  f.ws.tasks.tick();
  const task1 = f.ws.tasks.get(t1);
  const task2 = f.ws.tasks.get(t2);
  assert.equal(task1.status, "working");
  assert.equal(task2.status, "working");
  assert.equal(task1.botId, null);
  assert.notEqual(task1.externalDispatch.requestId, task2.externalDispatch.requestId);
  assert.notEqual(task1.externalDispatch.threadId, task2.externalDispatch.threadId);
  assert.equal(f.ws.chat(task1.chatId).unread, false);

  const avail = f.ws.inbox.service.external.available(gus.caller, f.pip.id);
  assert.equal(avail.length, 2);
  const req1 = avail.find((r) => r.requestId === task1.externalDispatch.requestId);
  const req2 = avail.find((r) => r.requestId === task2.externalDispatch.requestId);
  assert.ok(req1 && req2);
  // Local filesystem path and scratch directory must never leak into external prompts.
  assert.equal(req1.message.text.includes(f.dir), false);
  assert.equal(req1.message.text.includes("Scratch folder"), false);
  assert.equal(req1.message.attachments.length, 1);
  assert.equal(req1.message.attachments[0].name, "spec.txt");

  // Complete T2 BEFORE T1 using split reply + empty complete.
  completeAsExternal(f.ws.inbox.service.external, gus.caller, f.pip.id, req2.requestId, `@${f.pip.name} Funnel looks healthy.`, { splitReply: true });
  assert.equal(f.ws.tasks.get(t2).status, "review");
  assert.equal(f.ws.tasks.get(t2).result, "Funnel looks healthy.");
  assert.equal(f.ws.tasks.get(t2).externalAttribution?.agentId, gus.principalId);
  assert.equal(f.ws.tasks.get(t2).externalAttribution?.via, "external");
  assert.equal(f.ws.tasks.get(t1).status, "working", "completing T2 must not disturb T1");

  // Complete T1 (zero explicit reviewers -> auto-accept to Done).
  completeAsExternal(f.ws.inbox.service.external, gus.caller, f.pip.id, req1.requestId, `@${f.pip.name} Checklist ready with rollback steps.`);
  assert.equal(f.ws.tasks.get(t1).status, "done");
  assert.equal(f.ws.tasks.get(t1).result, "Checklist ready with rollback steps.");
  assert.equal(f.ws.tasks.get(t1).externalAttribution?.name, "Gus");
  const chat1 = f.ws.chat(task1.chatId);
  assert.equal(chat1.unread, false);
  assert.ok(chat1.messages.some((m) => m.role === "assistant" && m.from?.agentId === gus.principalId && m.from?.via === "external"));
});

test("grants enforced at every hop: missing task.write / project.read / directional grant blocked; live revocation cancels in-flight task", (t) => {
  const f = setup(t);
  const projectId = f.ws.projects.create({ name: "VaultProj" });
  // Read-only tasks grant (no task.write)
  const gus = f.enroll("Gus", {
    bots: { view: SELECTED([f.pip.id]), send: SELECTED([f.pip.id]), receive: SELECTED([f.pip.id]) },
    resources: { tasks: { ...ALL, actions: ["read"] }, projects: { ...ALL, actions: ["read"] } },
  });

  const tid = f.ws.tasks.save({
    title: "Needs write grant",
    assignee: { kind: "external", id: gus.principalId },
    projectId,
    status: "ready",
  });
  assert.throws(() => f.ws.tasks.start(tid), /write access/i);
  assert.equal(f.ws.tasks.get(tid).status, "blocked");
  assert.equal(f.ws.inbox.service.external.available(gus.caller, f.pip.id).length, 0);

  // Grant task.write but omit project.read
  f.ws.inbox.principals.setPrincipalOverrides(gus.principalId, {
    bots: { view: SELECTED([f.pip.id]), send: SELECTED([f.pip.id]), receive: SELECTED([f.pip.id]) },
    resources: { tasks: { ...ALL, actions: ["read", "write"] } },
  }, gus.owner);
  f.ws.tasks.move(tid, "ready");
  assert.throws(() => f.ws.tasks.start(tid), /read access/i);
  assert.equal(f.ws.tasks.get(tid).status, "blocked");

  // Grant project.read but omit bot.send (one-way receive only)
  f.ws.inbox.principals.setPrincipalOverrides(gus.principalId, {
    bots: { view: SELECTED([f.pip.id]), receive: SELECTED([f.pip.id]) },
    resources: { tasks: { ...ALL, actions: ["read", "write"] }, projects: { ...ALL, actions: ["read"] } },
  }, gus.owner);
  f.ws.tasks.move(tid, "ready");
  assert.throws(() => f.ws.tasks.start(tid), /send access/i);

  // Grant full permissions and dispatch
  f.ws.inbox.principals.setPrincipalOverrides(gus.principalId, f.fullGrants([f.pip.id]), gus.owner);
  f.ws.tasks.move(tid, "ready");
  f.ws.tasks.tick();
  assert.equal(f.ws.tasks.get(tid).status, "working");
  const reqId = f.ws.tasks.get(tid).externalDispatch.requestId;
  assert.equal(f.ws.inbox.service.external.available(gus.caller, f.pip.id).length, 1);

  // Revoke task.write mid-flight -> immediate cancellation + task blocked
  f.ws.inbox.principals.setPrincipalOverrides(gus.principalId, {
    bots: { view: SELECTED([f.pip.id]), send: SELECTED([f.pip.id]), receive: SELECTED([f.pip.id]) },
    resources: { tasks: { ...ALL, actions: ["read"] }, projects: { ...ALL, actions: ["read"] } },
  }, gus.owner);
  assert.equal(f.ws.tasks.get(tid).status, "blocked");
  assert.match(f.ws.tasks.get(tid).problem, /revoked/i);
  assert.equal(f.ws.inbox.service.host.wait(gus.principalId, f.pip.id, reqId).state, "cancelled");

  // Re-grant, re-dispatch, then revoke the last active credential -> immediate cancellation + blocked
  f.ws.inbox.principals.setPrincipalOverrides(gus.principalId, f.fullGrants([f.pip.id]), gus.owner);
  f.ws.tasks.move(tid, "ready");
  f.ws.tasks.tick();
  assert.equal(f.ws.tasks.get(tid).status, "working");
  const reqId2 = f.ws.tasks.get(tid).externalDispatch.requestId;
  f.ws.inbox.principals.revokeCredential(gus.credentialId, gus.owner);
  assert.equal(f.ws.tasks.get(tid).status, "blocked");
  assert.equal(f.ws.inbox.service.host.wait(gus.principalId, f.pip.id, reqId2).state, "cancelled");
});

test("task review: mixed external + owner (all vs any), changes_requested, ambiguous fail-closed, and pipeline gates", async (t) => {
  const f = setup(t);
  const gus = f.enroll("Gus", f.fullGrants([f.pip.id]));
  const pat = f.enroll("Pat", f.fullGrants([f.pip.id]));

  // Mixed reviewers (external Gus + owner) with reviewRule: "all"
  const tid = f.ws.tasks.save({
    title: "Write release notes",
    botId: f.pip.id,
    reviewers: [{ kind: "external", id: gus.principalId }, { kind: "person", id: "owner" }],
    reviewRule: "all",
    status: "ready",
  });
  f.ws.tasks.tick();
  await settle(f.ws);
  assert.equal(f.ws.tasks.get(tid).status, "review");
  const reviewEntry = f.ws.tasks.get(tid).externalReviews?.[gus.principalId];
  assert.ok(reviewEntry && !reviewEntry.settled);

  // Gus approves -> recorded with external attribution, but task stays in Review waiting on owner!
  completeAsExternal(f.ws.inbox.service.external, gus.caller, f.pip.id, reviewEntry.requestId, `@${f.pip.name} Verdict: approved\nClear and concise.`);
  assert.equal(f.ws.tasks.get(tid).status, "review", "external approval must never bypass pending owner reviewer under reviewRule=all");
  const dec = f.ws.tasks.get(tid).reviewDecisions["external:" + gus.principalId];
  assert.equal(dec.decision, "approved");
  assert.equal(dec.byName, "Gus");
  assert.equal(dec.from?.via, "external");

  // Owner approves -> task completes to Done
  f.ws.tasks.review(tid, "approved", { actor: { kind: "person", id: "owner" } });
  assert.equal(f.ws.tasks.get(tid).status, "done");

  // External-only reviewer requesting changes sends task back to Ready with attributed feedback
  const tid2 = f.ws.tasks.save({
    title: "API doc pass",
    botId: f.pip.id,
    reviewers: [{ kind: "external", id: gus.principalId }, { kind: "external", id: pat.principalId }],
    reviewRule: "any",
    status: "ready",
  });
  assert.equal(taskNeedsSpecificPerson(f.ws.tasks.get(tid2), "owner"), false);
  f.ws.tasks.tick();
  await settle(f.ws);
  assert.equal(f.ws.tasks.get(tid2).status, "review");
  assert.equal(taskNeedsSpecificPerson(f.ws.tasks.get(tid2), "owner"), false, "external-only review stays out of human Inbox");
  const gusRev = f.ws.tasks.get(tid2).externalReviews[gus.principalId];
  const patRev = f.ws.tasks.get(tid2).externalReviews[pat.principalId];
  assert.ok(gusRev && patRev);

  // Ambiguous reply from Pat fails closed (does not approve!)
  completeAsExternal(f.ws.inbox.service.external, pat.caller, f.pip.id, patRev.requestId, `@${f.pip.name} Interesting draft, thanks for sharing.`);
  assert.equal(f.ws.tasks.get(tid2).status, "review", "ambiguous external review reply must fail closed");

  // Gus requests changes -> task moves back to Ready and any other open reviews are cancelled
  completeAsExternal(f.ws.inbox.service.external, gus.caller, f.pip.id, gusRev.requestId, `@${f.pip.name} Verdict: changes_requested - Add error code table.`);
  assert.equal(f.ws.tasks.get(tid2).status, "ready");
  assert.match(f.ws.tasks.get(tid2).pendingNote?.text ?? "", /error code table/i);
  assert.equal(f.ws.tasks.get(tid2).pendingNote?.attribution?.agentId, gus.principalId);
  assert.equal(f.ws.tasks.get(tid2).pendingNote?.byKind, "external");

  // Pipeline gate: external agent can decide review gate it is listed on, NEVER person_approval gate,
  // and can run a pipeline run stage (auto / checks_pass) while Ship stages are refused.
  const pipe = f.ws.pipelines.save({
    name: "ExtReviewPipe",
    stages: [
      { id: "build", name: "Build", mappedStatus: "working", entryAction: { kind: "run", actor: "assignee", where: "chat" }, exitGate: { kind: "auto" } },
      { id: "review", name: "Review", mappedStatus: "review", entryAction: { kind: "review" }, exitGate: { kind: "reviewers_any" } },
      { id: "approve", name: "Owner Gate", mappedStatus: "review", entryAction: { kind: "none" }, exitGate: { kind: "person_approval" } },
    ],
  });
  const ptid = f.ws.tasks.save({
    title: "Pipeline external review",
    botId: f.pip.id,
    pipelineId: pipe.id,
    reviewers: [{ kind: "external", id: gus.principalId }],
    status: "ready",
  });
  f.ws.tasks.tick();
  await settle(f.ws);
  assert.equal(f.ws.tasks.get(ptid).stageId, "review");
  const pRev = f.ws.tasks.get(ptid).externalReviews?.[gus.principalId];
  assert.ok(pRev && !pRev.settled);
  completeAsExternal(f.ws.inbox.service.external, gus.caller, f.pip.id, pRev.requestId, `@${f.pip.name} {"decision":"approved","note":"Ship it"}`);
  await new Promise((r) => setImmediate(r));
  assert.equal(f.ws.tasks.get(ptid).stageId, "approve", "external reviewer passes reviewers_any gate into owner gate");
  await assert.rejects(
    () => f.ws.pipelines.decide(ptid, "approve", { actor: { kind: "external", id: gus.principalId } }),
    /review gates/i,
    "external agent must never approve a person_approval gate",
  );

  // External assignee runs a pipeline Build stage via scoped Inbox and advances cleanly to Review
  const extPipeTask = f.ws.tasks.save({
    title: "Pipeline external build",
    assignee: { kind: "external", id: gus.principalId },
    pipelineId: pipe.id,
    reviewers: [{ kind: "external", id: pat.principalId }],
    status: "ready",
  });
  f.ws.tasks.tick();
  assert.equal(f.ws.tasks.get(extPipeTask).status, "working");
  const buildReq = f.ws.tasks.get(extPipeTask).externalDispatch.requestId;
  completeAsExternal(f.ws.inbox.service.external, gus.caller, f.pip.id, buildReq, `@${f.pip.name} Built feature cleanly.`);
  assert.equal(f.ws.tasks.get(extPipeTask).stageId, "review");
  assert.equal(f.ws.tasks.get(extPipeTask).stageResults?.build, "Built feature cleanly.");
  assert.ok(f.ws.tasks.get(extPipeTask).externalReviews?.[pat.principalId], "next review stage dispatches to Pat");
  const stopped = f.ws.tasks.get(f.ws.tasks.save({
    title: "Cancel build", assignee: { kind: "external", id: gus.principalId }, pipelineId: pipe.id, status: "ready",
  }));
  f.ws.tasks.tick();
  await f.ws.stop(stopped.chatId);
  f.ws.tasks.tick();
  assert.equal(stopped.stageId, "build");
  assert.equal(stopped.status, "blocked");
  assert.equal(stopped.problem, "Stopped");
  assert.equal(stopped.history.filter(h => h.to === "blocked").length, 1);
});

test("cycle prevention & owner-access refusal: self-review, hop cap, task<->workflow loop, orchestrator, credentials, and tool scoping", async (t) => {
  const f = setup(t);
  const gus = f.enroll("Gus", f.fullGrants([f.pip.id]));

  // 1. External agent cannot be orchestrator
  assert.throws(
    () => f.ws.tasks.save({ title: "No orch", orchestrator: { kind: "external", id: gus.principalId } }),
    /cannot orchestrate/i,
  );

  // 2. Self-review refused
  assert.throws(
    () => f.ws.tasks.save({
      title: "Self review",
      assignee: { kind: "external", id: gus.principalId },
      reviewers: [{ kind: "external", id: gus.principalId }],
    }),
    /cannot review a task it is assigned to/i,
  );

  // 3. Hop cap blocks runaway external ping-pong, and owner intervention resets it
  const hopTask = f.ws.tasks.save({
    title: "Bounded hops",
    assignee: { kind: "external", id: gus.principalId },
    reviewers: [],
    status: "ready",
  });
  f.ws.tasks.get(hopTask).externalHops = MAX_EXTERNAL_HOPS;
  assert.throws(() => f.ws.tasks.start(hopTask), /prevent a loop/i);
  assert.equal(f.ws.tasks.get(hopTask).status, "blocked");
  // Owner moving back to Ready clears hop counter
  f.ws.tasks.move(hopTask, "ready", { by: "person" });
  f.ws.tasks.start(hopTask);
  assert.equal(f.ws.tasks.get(hopTask).status, "working");
  await f.ws.stop(f.ws.tasks.get(hopTask).chatId);

  // 4. Task <-> Workflow feedback cycle is blocked on the first hop
  const cyclicWf = f.ws.workflows.create({
    name: "Cyclic task creator",
    nodes: [
      { id: "tr", kind: "trigger", triggerKind: "task", label: "On task created", config: { event: "created" } },
      { id: "out", kind: "output", label: "Create another", config: { destination: "task", action: "create", title: "Child of {{title}}", status: "later" } },
    ],
    edges: [{ from: "tr", to: "out" }],
  });
  const seed = f.ws.tasks.save({ title: "Seed task", status: "later" });
  await new Promise((r) => setTimeout(r, 30));
  const runsForCyclic = f.ws.workflows.listRuns(cyclicWf.id, 20);
  assert.equal(runsForCyclic.length, 1, "workflow triggered by task creation must not recursively re-trigger on its own created task");
  assert.ok(f.ws.tasks.all.some((tk) => tk.id === seed));

  // 5. External workflow Agent step cannot attach saved credentials
  assert.throws(
    () => f.ws.workflows.create({
      name: "Creds on external",
      nodes: [
        { id: "t1", kind: "trigger", triggerKind: "manual", config: {} },
        {
          id: "a1",
          kind: "agent",
          config: {
            actor: { kind: "external", id: gus.principalId },
            prompt: "Do work",
            credentials: [{ id: "cred_1", name: "Secret", source: "vault" }],
          },
        },
      ],
      edges: [{ from: "t1", to: "a1" }],
    }),
    /cannot attach saved credentials/i,
  );

  // 6. Downstream credentialed local step after external Agent step refuses without allowExternalCredentials
  const chainedWf = f.ws.workflows.create({
    name: "External then credentialed local",
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "manual", config: {} },
      { id: "a1", kind: "agent", label: "External step", config: { actor: { kind: "external", id: gus.principalId }, prompt: "Gather summary", outputKey: "ext_out" } },
      { id: "a2", kind: "agent", label: "Cred step", config: { botId: f.pip.id, prompt: "Use {{ext_out}}", credentials: [{ id: "cred_1", name: "Token", source: "vault" }] } },
    ],
    edges: [{ from: "t1", to: "a1" }, { from: "a1", to: "a2" }],
  });
  const chainedRun = f.ws.workflows.runManual(chainedWf.id);
  await f.ws.workflows.waitForRun(chainedRun.id);
  const extReq = f.ws.workflows.getRun(chainedRun.id).steps.a1.externalDispatch.requestId;
  completeAsExternal(f.ws.inbox.service.external, gus.caller, f.pip.id, extReq, `@${f.pip.name} External result text.`);
  await f.ws.workflows.waitForRun(chainedRun.id);
  const finishedChained = f.ws.workflows.getRun(chainedRun.id);
  assert.equal(finishedChained.status, "failed");
  assert.match(finishedChained.steps.a2.error ?? "", /allowExternalCredentials/i);
  assert.equal(finishedChained.hasExternalInput, true);

  // 7. External-originated turn cannot mutate tasks or workflows via tools
  const chatId = f.ws.createChat(f.pip.id, "Ext tool check");
  const fakeRun = { id: "r-ext", chatId, status: "Working", agentOrigin: { kind: "agent", agentId: gus.principalId, name: "Gus", via: "external" } };
  const fakeTask = { run: fakeRun, stopped: false, ended: false };
  f.ws.active.set(chatId, fakeTask);
  t.after(() => f.ws.active.delete(chatId));
  const wfTools = f.ws.workflows.tools(f.pip, f.ws.chat(chatId), fakeRun, fakeTask);
  const runTool = wfTools.find((tl) => tl.name === "workflow_run");
  await assert.rejects(() => runTool.handler({ id: cyclicWf.id }), /External agents cannot modify or trigger workflows/i);
  const taskTools = f.ws.tasks.tools(f.pip, f.ws.chat(chatId), fakeRun, fakeTask);
  const addTaskTool = taskTools.find((tl) => tl.name === "task_create");
  await assert.rejects(() => addTaskTool.handler({ title: "Sneaky" }), /External agents can only list tasks/i);
});

test("workflow external Agent step: grants, structured output retry in same thread, attribution, cancel & live revocation", async (t) => {
  const f = setup(t);
  // Start with read-only workflow grant (missing workflow.run)
  const gus = f.enroll("Gus", {
    bots: { view: SELECTED([f.pip.id]), send: SELECTED([f.pip.id]), receive: SELECTED([f.pip.id]) },
    resources: { workflows: { ...ALL, actions: ["read"] } },
  });

  const wf = f.ws.workflows.create({
    name: "External Triage",
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "manual", config: {} },
      {
        id: "a1",
        kind: "agent",
        label: "External classify",
        config: {
          actor: { kind: "external", id: gus.principalId },
          botId: f.pip.id,
          prompt: "Classify ticket: {{ticket}}",
          outputKey: "triage_raw",
          outputFields: [
            { name: "severity", type: "enum", choices: ["low", "high"] },
            { name: "summary", type: "string" },
          ],
        },
      },
      { id: "o1", kind: "output", label: "Post", config: { destination: "feed", template: "{{severity}}: {{summary}}" } },
    ],
    edges: [{ from: "t1", to: "a1" }, { from: "a1", to: "o1" }],
  });

  // Fails closed without workflow.run
  const deniedRun = f.ws.workflows.runManual(wf.id, { inputs: { ticket: "Crash on boot" } });
  await f.ws.workflows.waitForRun(deniedRun.id);
  assert.equal(f.ws.workflows.getRun(deniedRun.id).status, "failed");
  assert.match(f.ws.workflows.getRun(deniedRun.id).steps.a1.error ?? "", /run access/i);

  // Grant workflow.run and run again
  f.ws.inbox.principals.setPrincipalOverrides(gus.principalId, f.fullGrants([f.pip.id]), gus.owner);
  const run = f.ws.workflows.runManual(wf.id, { inputs: { ticket: "Crash on boot" } });
  await f.ws.workflows.waitForRun(run.id);
  assert.equal(f.ws.workflows.getRun(run.id).status, "running");
  const d1 = f.ws.workflows.getRun(run.id).steps.a1.externalDispatch;
  assert.ok(d1 && !d1.settled);

  // Attempt 1 returns invalid JSON -> host sends structured correction in the SAME threadId
  completeAsExternal(f.ws.inbox.service.external, gus.caller, f.pip.id, d1.requestId, `@${f.pip.name} Not JSON yet.`);
  const d2 = f.ws.workflows.getRun(run.id).steps.a1.externalDispatch;
  assert.equal(d2.attempt, 2);
  assert.equal(d2.threadId, d1.threadId, "retry must stay in the same durable Inbox thread");
  assert.notEqual(d2.requestId, d1.requestId);

  // Attempt 2 returns valid JSON -> step completes with attribution and downstream output runs
  completeAsExternal(
    f.ws.inbox.service.external,
    gus.caller,
    f.pip.id,
    d2.requestId,
    `@${f.pip.name} {"severity":"high","summary":"Boot panic on startup"}`,
  );
  await f.ws.workflows.waitForRun(run.id);
  const done = f.ws.workflows.getRun(run.id);
  assert.equal(done.status, "completed");
  assert.equal(done.steps.a1.status, "completed");
  assert.equal(done.steps.a1.attribution?.agentId, gus.principalId);
  assert.equal(done.steps.a1.attribution?.via, "external");
  assert.equal(done.context.severity, "high");
  assert.equal(done.steps.o1.status, "completed");

  // Live revocation of workflow.run while in flight cancels request and fails run
  const run2 = f.ws.workflows.runManual(wf.id, { inputs: { ticket: "Another" } });
  await f.ws.workflows.waitForRun(run2.id);
  const req2 = f.ws.workflows.getRun(run2.id).steps.a1.externalDispatch.requestId;
  f.ws.inbox.principals.setPrincipalOverrides(gus.principalId, {
    bots: { view: SELECTED([f.pip.id]), send: SELECTED([f.pip.id]), receive: SELECTED([f.pip.id]) },
    resources: { workflows: { ...ALL, actions: ["read"] } },
  }, gus.owner);
  assert.equal(f.ws.workflows.getRun(run2.id).status, "failed");
  assert.equal(f.ws.inbox.service.host.wait(gus.principalId, f.pip.id, req2).state, "cancelled");

  // cancelRun cancels open external Inbox request
  f.ws.inbox.principals.setPrincipalOverrides(gus.principalId, f.fullGrants([f.pip.id]), gus.owner);
  const run3 = f.ws.workflows.runManual(wf.id, { inputs: { ticket: "Cancel me" } });
  await f.ws.workflows.waitForRun(run3.id);
  const req3 = f.ws.workflows.getRun(run3.id).steps.a1.externalDispatch.requestId;
  f.ws.workflows.cancelRun(run3.id);
  assert.equal(f.ws.workflows.getRun(run3.id).status, "cancelled");
  assert.equal(f.ws.inbox.service.host.wait(gus.principalId, f.pip.id, req3).state, "cancelled");
});

test("restart recovery: offline completion, delayed reply across restart, no duplicate wakes, and offline revocation discard", async (t) => {
  const f = setup(t);
  const gus = f.enroll("Gus", f.fullGrants([f.pip.id]));
  const pat = f.enroll("Pat", f.fullGrants([f.pip.id]));

  // 1. Dispatch an external task, an external review, an external workflow step, and a second task for offline revocation
  const extTaskId = f.ws.tasks.save({
    title: "Offline task",
    assignee: { kind: "external", id: gus.principalId },
    reviewers: [],
    status: "ready",
  });
  const revTaskId = f.ws.tasks.save({
    title: "Offline reviewed task",
    botId: f.pip.id,
    reviewers: [{ kind: "external", id: gus.principalId }],
    status: "ready",
  });
  const revokableTaskId = f.ws.tasks.save({
    title: "Offline revoked task",
    assignee: { kind: "external", id: pat.principalId },
    reviewers: [],
    status: "ready",
  });
  const delayedTaskId = f.ws.tasks.save({
    title: "Delayed across restart",
    assignee: { kind: "external", id: gus.principalId },
    reviewers: [],
    status: "ready",
  });

  f.ws.tasks.tick();
  await settle(f.ws);

  const wf = f.ws.workflows.create({
    name: "Offline Workflow",
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "manual", config: {} },
      { id: "a1", kind: "agent", label: "External step", config: { actor: { kind: "external", id: gus.principalId }, prompt: "Summarize", outputKey: "summary" } },
      { id: "o1", kind: "output", label: "Feed", config: { destination: "feed", template: "Done: {{summary}}" } },
    ],
    edges: [{ from: "t1", to: "a1" }, { from: "a1", to: "o1" }],
  });
  const wfRun = f.ws.workflows.runManual(wf.id);
  await f.ws.workflows.waitForRun(wfRun.id);

  const taskReqId = f.ws.tasks.get(extTaskId).externalDispatch.requestId;
  const revReqId = f.ws.tasks.get(revTaskId).externalReviews[gus.principalId].requestId;
  const revokableReqId = f.ws.tasks.get(revokableTaskId).externalDispatch.requestId;
  const delayedReqId = f.ws.tasks.get(delayedTaskId).externalDispatch.requestId;
  const wfReqId = f.ws.workflows.getRun(wfRun.id).steps.a1.externalDispatch.requestId;

  // Close workspace completely (simulates Botkins shut down).
  f.close();

  // While host is OFFLINE, external agents complete task, review, workflow, and revokableTask directly in SQLite.
  const offlinePrincipals = createExternalPrincipals({ dataDir: f.dir });
  const offlineInbox = createInboxService({
    dataDir: f.dir,
    principals: offlinePrincipals,
    botName: (id) => (id === f.pip.id ? f.pip.name : id === f.scout.id ? f.scout.name : undefined),
  });
  try {
    const gusAuth = offlinePrincipals.authenticate(gus.token);
    const patAuth = offlinePrincipals.authenticate(pat.token);
    assert.equal(gusAuth.ok && patAuth.ok, true);
    completeAsExternal(offlineInbox.external, gusAuth.caller, f.pip.id, taskReqId, `@${f.pip.name} Finished while offline.`, { splitReply: true });
    completeAsExternal(offlineInbox.external, gusAuth.caller, f.pip.id, revReqId, `@${f.pip.name} Verdict: approved\nOffline LGTM.`);
    completeAsExternal(offlineInbox.external, gusAuth.caller, f.pip.id, wfReqId, `@${f.pip.name} Offline workflow summary.`);
    completeAsExternal(offlineInbox.external, patAuth.caller, f.pip.id, revokableReqId, `@${f.pip.name} Should be discarded after revocation.`);
    // Owner revokes Pat BEFORE Botkins comes back up!
    offlinePrincipals.revokePrincipal(pat.principalId, offlinePrincipals.ownerActor());
  } finally {
    offlineInbox.close();
    offlinePrincipals.close();
  }

  // Restart workspace and resume.
  const ws2 = f.restart();
  assert.equal(ws2.tasks.get(delayedTaskId).status, "working", "working external task must survive restart without being marked interrupted");
  ws2.resumeActive();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await ws2.workflows.waitForRun(wfRun.id);

  assert.equal(ws2.tasks.get(extTaskId).status, "done");
  assert.equal(ws2.tasks.get(extTaskId).result, "Finished while offline.");
  assert.equal(ws2.tasks.get(revTaskId).status, "done");
  assert.equal(ws2.tasks.get(revokableTaskId).status, "blocked", "reply from principal revoked offline must be discarded");
  assert.notEqual(ws2.tasks.get(revokableTaskId).result, "Should be discarded after revocation.");
  assert.equal(ws2.workflows.getRun(wfRun.id).status, "completed");
  assert.equal(ws2.workflows.getRun(wfRun.id).context.summary, "Offline workflow summary.");
  assert.equal(ws2.workflows.getRun(wfRun.id).steps.o1.status, "completed");

  // Re-running recovery/ticks/pump must produce ZERO duplicate wakes or transitions.
  const histLenBefore = ws2.tasks.get(extTaskId).history.length;
  const boardLenBefore = ws2.state.board.length;
  ws2.tasks.recoverExternal();
  ws2.workflows.recoverExternal();
  ws2.tasks.tick();
  ws2.workflows.tick();
  ws2.inbox.pump();
  await new Promise((r) => setImmediate(r));
  assert.equal(ws2.tasks.get(extTaskId).history.length, histLenBefore);
  assert.equal(ws2.state.board.length, boardLenBefore);
  assert.equal(ws2.inbox.service.host.pending().length, 0);

  // Now delayed task completes LIVE after restart!
  const gusAuth2 = ws2.inbox.principals.authenticate(gus.token);
  assert.equal(gusAuth2.ok, true);
  completeAsExternal(ws2.inbox.service.external, gusAuth2.caller, f.pip.id, delayedReqId, `@${f.pip.name} Delayed reply arrived.`);
  assert.equal(ws2.tasks.get(delayedTaskId).status, "done");
  assert.equal(ws2.tasks.get(delayedTaskId).result, "Delayed reply arrived.");
});
