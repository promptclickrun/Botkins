import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Workspace } from "./starter.mjs";
import { applyBotA2uiMessages } from "../desktop/a2ui-host.mjs";
import { chatPart } from "../desktop/link/parts.mjs";
import { pendingA2uiDecisions } from "../desktop/link/a2ui.mjs";
import { remoteArgs } from "../desktop/link/methods.mjs";

const document = "# Offline drafts\n\n## Local copy\nKeep a draft.\n\n```md\n## Example\n```\n\n## Reconnect\nKeep both versions.";
const summary = "Save drafts locally. Let the writer choose when devices disagree.";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "botkins-plan-"));
  const sent = [];
  const provider = {
    id: "botkins", engineFor: () => "botkins", capabilities: {}, name: "Botkins",
    async openSession(spec) {
      let emit, mode;
      return {
        providerId: provider.id, supportsNativePlan: true,
        on(fn) { emit = fn; return () => {}; },
        async setMode(value) { mode = value; return true; },
        async resolvePrompt(prompt) { return { kind: "agent-prompt", prompt }; },
        async send({ prompt }) {
          sent.push({ spec, mode, prompt });
          const text = mode === "plan" ? `${summary}\n\n${document}` : "Implemented.";
          emit({ type: "assistant.message_delta", data: { deltaContent: text } });
          emit({ type: "assistant.message", data: { content: text } });
          return { text };
        },
        async close() {}, async abort() {}, async currentModel() { return { model: "fixture" }; },
      };
    },
  };
  const open = () => {
    const ws = new Workspace(root, async () => ({}), () => {});
    ws.runnerFor = async () => ({ provider });
    ws.providers.byId.set(provider.id, { ...provider, async deleteSession() {} });
    return ws;
  };
  let ws = open();
  const chat = ws.chat(ws.createChat("pip"));
  t.after(async () => { await ws.close(); rmSync(root, { recursive: true, force: true }); });
  return { ws, chat, sent, root, provider, async restart() { await ws.close(); ws = open(); return ws; } };
}

function action(ws, chat, surface, id, value, actor) {
  return ws.chatA2uiAction(chat.id, {
    surfaceId: surface.surfaceId, sourceComponentId: id, name: `plan_${id}`,
    context: { revision: surface.hostPlan.revision, ...(id === "change" && { feedback: value }) },
    ...(id === "save" && { dataModel: { markdown: value } }),
  }, actor);
}

function result(ws, chat) {
  assert.equal(ws.state.runs[0].status, "Completed", ws.state.runs[0].detail);
  return chat.messages.at(-1).a2uiSurfaces[0];
}

test("/plan sends only the summary and outline, pins decisions to the file, and dispatches once", async t => {
  const { ws, chat, sent, root } = setup(t);
  await ws.send(chat.id, "/plan Keep drafts offline");
  const first = result(ws, chat);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].spec.nativePlan, true);
  assert.equal(sent[0].spec.planReview, true);
  assert.deepEqual(sent[0].spec.tools, []);
  assert.equal(sent[0].mode, "plan");
  assert.equal(chat.messages.at(-1).text, summary);
  assert.equal(chat.messages.length, 2);
  assert.deepEqual(first.hostPlan.sections, ["Local copy", "Reconnect"]);
  assert.deepEqual(first.components.find(c => c.id === "actions").children, ["read", "accept", "change"]);
  assert(!JSON.stringify(chatPart(ws.state, chat.id)).includes("Keep both versions"));
  assert(!JSON.stringify(chatPart(ws.state, chat.id, undefined, { member: true })).includes("Offline drafts"));
  assert.throws(() => action(ws, chat, first, "read", null, "member"), /own chat/);
  assert.throws(() => applyBotA2uiMessages(ws, ws.bot("pip"), chat, {}, [{ version: "1.0", updateDataModel: { surfaceId: first.surfaceId, value: {} } }]), /Only the host/);
  assert.equal(action(ws, chat, first, "read").planDocument.markdown, document);
  const edit = document + "\n\n## Testing\n" + "a".repeat(25_000) + "\nExact final step";
  const saved = ws.chatA2uiAction(...remoteArgs("chat.a2uiAction", [chat.id, {
    surfaceId: first.surfaceId, sourceComponentId: "save", name: "plan_save", context: { revision: 1 }, dataModel: { markdown: edit },
  }])).surface;
  assert.equal(saved.hostPlan.revision, 2);
  assert.equal(saved.createdAt, first.createdAt, "the paired client can apply this response to the original card");
  assert(saved.updatedAt > first.updatedAt);
  assert.throws(() => action(ws, chat, first, "accept"), /changed/);
  assert.throws(() => action(ws, chat, first, "save", document), /changed/);
  assert.equal(sent.length, 1);
  const accepted = action(ws, chat, saved, "accept");
  assert.equal(chat.acceptedPlan.status, "active");
  assert.equal(action(ws, chat, saved, "read").planDocument.editable, false);
  assert.throws(() => action(ws, chat, saved, "save", document), /finish/);
  assert.equal(chat.planning, undefined);
  assert.equal(action(ws, chat, saved, "accept").idempotent, true);
  await accepted.turn;
  assert.equal(sent.length, 2);
  assert.equal(sent[1].mode, "interactive");
  assert(sent[1].spec.tools.length);
  assert(sent[1].prompt.includes(edit));
  assert.equal(chat.acceptedPlan.status, "done");
  assert.deepEqual(pendingA2uiDecisions(action(ws, chat, saved, "read").surface), []);
  assert.equal(action(ws, chat, saved, "read").planDocument.accepted, true);
  const draft = action(ws, chat, saved, "save", document).surface;
  assert.notEqual(draft.surfaceId, saved.surfaceId);
  assert.equal(chat.messages.at(-1).a2uiSurfaces[0].surfaceId, draft.surfaceId);
  assert.equal(action(ws, chat, saved, "read").planDocument.editable, false);
  assert.equal(action(ws, chat, saved, "read").surface.hostPlan.status, "done");
  assert.throws(() => action(ws, chat, saved, "save", document), /changed/);
  assert.equal(action(ws, chat, draft, "read").planDocument.accepted, false);
  assert.equal(action(ws, chat, saved, "read").planDocument.markdown, edit);
  assert.equal(action(ws, chat, saved, "read").surface.hostPlan.sections.at(-1), "Testing");
  await ws.send(chat.id, "/plan off");
  assert.equal(action(ws, chat, draft, "read").planDocument.editable, false);
  assert.equal(action(ws, chat, saved, "read").planDocument.editable, true);
  const again = action(ws, chat, saved, "save", document + "\nRetry.").surface;
  assert.notEqual(again.surfaceId, draft.surfaceId);
  assert.ok(again.hostPlan.revision > draft.hostPlan.revision);
  assert.throws(() => action(ws, chat, draft, "accept"), /changed/);
  assert.equal(action(ws, chat, again, "save", document).planDocument.markdown, document);
  assert.equal(action(ws, chat, saved, "read").planDocument.markdown, edit);
  assert.equal(sent.length, 2);
  await ws.agents.deleteChat(chat.id);
  assert.deepEqual(readdirSync(join(root, "chat-plans")), []);
});

test("the outline counts Setext headings and ignores fenced samples without losing later sections", async t => {
  const { ws, chat } = setup(t);
  await ws.send(chat.id, "/plan Markdown headings");
  const text = "# Format\n\nFirst\n----\n\n```inline```\n\n## Second\n\n```md\n## Example\n```\n\n## Last";
  assert.deepEqual(action(ws, chat, result(ws, chat), "save", text).surface.hostPlan.sections, ["First", "Second", "Last"]);
});

test("bare /plan arms the next message; Change includes saved edits, remains read-only and retires the old card", async t => {
  const { ws, chat, sent } = setup(t);
  await ws.send(chat.id, "/plan");
  assert.equal(sent.length, 0);
  await ws.send(chat.id, "Build offline drafts");
  const first = result(ws, chat);
  const edit = document + "\nTest restarts.";
  const saved = action(ws, chat, first, "save", edit).surface;
  assert.throws(() => action(ws, chat, saved, "change", "   "), /Describe/);
  const pending = action(ws, chat, saved, "change", "Cover two devices");
  assert.throws(() => action(ws, chat, saved, "accept"), /changed/);
  await pending.turn;
  const next = result(ws, chat);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].mode, "plan");
  assert(sent[1].prompt.includes(edit));
  assert.match(sent[1].prompt, /Cover two devices/);
  assert.notEqual(next.surfaceId, first.surfaceId);
  assert.equal(next.hostPlan.revision, 3);
  assert.equal(chat.messages[2].a2uiSurfaces[0].hostPlan.status, "superseded");
  await ws.send(chat.id, "/plan off");
  assert.throws(() => action(ws, chat, next, "accept"), /changed/);
  await ws.send(chat.id, "Just chat");
  assert.equal(sent.at(-1).mode, "interactive");
  assert.equal(chat.acceptedPlan, undefined);
});

test("a project plan survives restart and the picked speaker gets the exact saved revision", async t => {
  const { ws, sent, restart } = setup(t);
  const id = ws.projects.projectChat(ws.projects.create({ name: "Studio" }), "pip");
  const chat = ws.chat(id);
  await ws.send(id, "/plan offline drafts", { agent: { botId: "scout" } });
  const first = result(ws, chat);
  assert.equal(first.ownerBotId, "scout");
  const edited = document + "\nInclude mobile.";
  const saved = action(ws, chat, first, "save", edited).surface;
  const reopened = await restart();
  const restored = reopened.chat(id);
  assert.equal(action(reopened, restored, saved, "read").planDocument.markdown, edited);
  await action(reopened, restored, saved, "accept").turn;
  assert.equal(sent.length, 2);
  assert(sent[1].prompt.includes(edited));
  assert.equal(restored.messages.at(-1).botId, "scout");
  assert.equal(restored.acceptedPlan.status, "done");
  const again = await restart();
  assert.equal(action(again, again.chat(id), saved, "accept").idempotent, true);
  assert.equal(sent.length, 2);
});

test("a retry of a failed plan stays read-only and cannot replay a retired revision or a finished implementation", async t => {
  const { ws, chat, sent, provider } = setup(t);
  const failNext = () => t.mock.method(provider, "openSession", async () => { throw new Error("Fixture unavailable"); }, { times: 1 });
  await ws.send(chat.id, "/plan");
  failNext();
  await ws.send(chat.id, "Add offline drafts");
  const failed = ws.state.runs[0];
  assert.equal(failed.status, "Needs you");
  await ws.retry(failed.id);
  assert.equal(sent.at(-1).mode, "plan");
  const draft = result(ws, chat);
  failNext();
  await action(ws, chat, draft, "change", "Cover desktop").turn;
  const change = ws.state.runs[0];
  assert.equal(change.status, "Needs you");
  const saved = action(ws, chat, draft, "save", document + "\nAdd a backup.").surface;
  assert.throws(() => ws.retry(change.id), /latest plan/);
  failNext();
  await action(ws, chat, saved, "accept").turn;
  const paused = ws.state.runs[0];
  assert.equal(chat.acceptedPlan.status, "paused");
  await ws.retry(paused.id);
  assert.equal(chat.acceptedPlan.status, "done");
  assert.throws(() => ws.retry(paused.id), /latest plan/);
  assert.deepEqual(sent.map(s => s.mode), ["plan", "interactive"]);
});

test("a queued bare /plan drains its request and Main reset retires the pending review", async t => {
  const { ws, sent } = setup(t);
  const chat = ws.chat(ws.mainChat("pip"));
  ws.queues.set(chat.id, ["/plan", "Keep offline drafts"].map((text, i) => ({ id: `q${i}`, text, attachments: [] })));
  ws.drain(chat.id);
  await new Promise(resolve => setImmediate(resolve));
  await ws.active.get(chat.id)?.done;
  assert.deepEqual(sent.map(s => s.mode), ["plan"]);
  const review = result(ws, chat);
  assert.equal(pendingA2uiDecisions(review).length, 1);
  await ws.changeMainFork(chat.id, "reset");
  assert.deepEqual(pendingA2uiDecisions(action(ws, chat, review, "read").surface), []);
  assert.throws(() => action(ws, chat, review, "accept"), /changed/);
});

test("the native project mode uses the same draft and exits when the person leaves Plan", async t => {
  const { ws, chat, sent, root } = setup(t);
  const repo = join(root, "repo");
  mkdirSync(repo);
  const project = ws.projects.add(repo);
  ws.projects.setChatProject(chat.id, project, "plan");
  await ws.send(chat.id, "Keep drafts offline");
  const draft = result(ws, chat);
  assert.equal(sent[0].mode, "plan");
  ws.projects.setChatProject(chat.id, project, "default");
  assert.throws(() => action(ws, chat, draft, "accept"), /changed/);
  await ws.send(chat.id, "Now answer a question");
  assert.equal(sent.at(-1).mode, "interactive");
});

test("an active goal cannot become a plan turn, and a pending plan cannot resume a goal", async t => {
  const { ws, chat, sent } = setup(t);
  const goal = { status: "active", title: "Existing work", revision: "v1", description: "", links: [] };
  chat.chatGoal = goal;
  assert.throws(() => ws.send(chat.id, "/plan new work"), /Pause the goal/);
  goal.status = "paused";
  await ws.send(chat.id, "/plan new work");
  const draft = result(ws, chat);
  ws.goalsAvailable = () => true;
  await assert.rejects(ws.changeChatGoal(chat.id, { action: "resume", expected: goal.revision }), /Leave Plan mode/);
  assert.equal(chat.chatGoal.status, "paused");
  assert.equal(action(ws, chat, draft, "read").planDocument.markdown, document);
  assert.equal(sent.length, 1);
});
