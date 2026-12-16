// Script routines (a script with no model, with or without a follow-up action) and a routine's model.
import test from "node:test";
import { CredentialGrants } from "../desktop/credential-grants.mjs";
import { performSecureUse } from "../desktop/secure-input.mjs";
import { tickChatSchedules } from "../desktop/schedules.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { authorize } from "../desktop/link/team.mjs";
import { shellFor } from "../desktop/routine-script.mjs";
import { decide } from "../desktop/notify.mjs";
import { routineStateDir } from "../desktop/routines.mjs";

const T0 = Date.UTC(2026, 10, 17, 12);
const DAILY = { kind: "daily", time: "09:00" };
const unix = process.platform !== "win32";

function setup(t, dir = mkdtempSync(join(tmpdir(), "botkins-routine-scripts-"))) {
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = { prompts: [], reply: "Done with it." };
  const handlers = new Set();
  const session = {
    on: (handler) => (handlers.add(handler), () => handlers.delete(handler)),
    disconnect: async () => {},
    abort: async () => {},
    send: async ({ prompt }) => {
      seen.prompts.push(prompt);
      const id = "message:" + seen.prompts.length;
      for (const handler of handlers) handler({ type: "user.message", id, data: { messageId: id } });
      for (const handler of handlers) handler({ type: "assistant.message", data: { originatingMessageId: id, content: seen.reply } });
      for (const handler of handlers) handler({ type: "session.idle", data: { mode: "interactive" } });
      return id;
    },
  };
  const client = async () => ({ createSession: async () => session, resumeSession: async () => session, deleteSession: async () => {} });
  return { ws: new Workspace(dir, client, () => {}, () => ({ kind: "reject" })), seen, dir };
}

test("a script routine runs its script with no model and its output is the run's reply", { skip: !unix }, async (t) => {
  const { ws, seen } = setup(t);
  const id = ws.panels.routines.create({ botId: "pip", name: "Disk check", script: "echo hello\necho warning >&2", cadence: DAILY }, T0);
  await ws.panels.routines.run(id);
  const run = ws.state.runs[0];
  assert.equal(run.status, "Completed");
  assert.equal(run.script.exitCode, 0);
  assert.equal(seen.prompts.length, 0, "no model turn");
  assert.equal(run.steps[0].name, "Script");
  assert.match(run.steps[0].output, /hello[\s\S]*warning/);
  const reply = ws.chat(id).messages.findLast((message) => message.role === "assistant" && message.runId === run.id);
  assert.match(reply.text, /^hello\nwarning$/);
  assert.equal(ws.panels.routines.view(ws.chat(id), ws.panels.routines.find(id).entry).script, "echo hello\necho warning >&2");
});

test("a script whose last line is {\"wakeAgent\": false} ends the run quietly with no model turn", { skip: !unix }, async (t) => {
  const { ws, seen } = setup(t);
  const target = ws.createChat("pip");
  const id = ws.panels.routines.create({ botId: "pip", name: "Inbox watch", script: "echo checked 0 new\necho '{\"wakeAgent\": false}'", followUp: true, prompt: "Tell me what is new.", cadence: DAILY, deliver: { to: "chat", chatId: target } }, T0);
  await ws.panels.routines.run(id);
  const run = ws.state.runs[0];
  assert.equal(run.status, "Completed");
  assert.equal(run.silent, true);
  assert.equal(seen.prompts.length, 0, "no model turn");
  assert.equal(ws.chat(id).messages.filter((m) => m.role === "assistant").length, 0);
  assert.equal(ws.chat(target).messages.length, 0);
  assert.equal(decide({ type: "turn", bot: ws.bot("pip"), chat: ws.chat(id), run }, { settings: ws.state.settings, focused: false }), null);

  const failing = ws.panels.routines.create({ botId: "pip", name: "Broken watch", script: "echo '{\"wakeAgent\": false}'; exit 2", cadence: DAILY }, T0);
  await ws.panels.routines.run(failing);
  assert.equal(ws.state.runs[0].status, "Needs you", "a failed script is never quiet");
  assert.equal(ws.state.runs[0].silent, undefined);

  const waking = ws.panels.routines.create({ botId: "pip", name: "Busy watch", script: "echo '{\"wakeAgent\": true}'", followUp: true, prompt: "Tell me.", cadence: DAILY }, T0);
  await ws.panels.routines.run(waking);
  assert.equal(seen.prompts.length, 1, "any other last line wakes the bot");
});

test("a failing script ends its run as failed and says how", { skip: !unix }, async (t) => {
  const { ws } = setup(t);
  const id = ws.panels.routines.create({ botId: "pip", name: "Broken", script: "echo nope; exit 3", cadence: DAILY, deliver: { to: "feed" } }, T0);
  await ws.panels.routines.run(id);
  const run = ws.state.runs[0];
  assert.equal(run.status, "Needs you");
  assert.equal(run.detail, "The script failed (exit code 3).");
  assert.equal(ws.board.items.length, 0, "a failed run delivers nothing");
});

test("a follow-up action takes the same run's turn with the script's output", { skip: !unix }, async (t) => {
  const { ws, seen } = setup(t);
  const id = ws.panels.routines.create({ botId: "pip", name: "Count", script: "echo 42", followUp: true, prompt: "Tell me the number.", cadence: DAILY, deliver: { to: "feed" } }, T0);
  await ws.panels.routines.run(id);
  const runs = ws.state.runs.filter((run) => run.chatId === id);
  assert.equal(runs.length, 1, "one run for the script and its follow-up");
  assert.equal(runs[0].status, "Completed");
  assert.equal(runs[0].steps[0].status, "Done");
  assert.equal(seen.prompts.length, 1);
  assert.match(seen.prompts[0], /Tell me the number\./);
  assert.match(seen.prompts[0], /exit code 0[\s\S]*42/);
  assert.equal(ws.board.items[0]?.title, "Done with it.", "the follow-up's reply goes where the result goes");
});

test("a follow-up needs instructions, and a script-only routine keeps them for later", () => {
  const { ws } = setup({ after() {} });
  const routines = ws.panels.routines;
  assert.throws(() => routines.create({ botId: "pip", name: "X", script: "true", followUp: true, cadence: DAILY }, T0), /follow-up instructions/);
  const id = routines.create({ botId: "pip", name: "X", script: "true", followUp: false, prompt: "Keep me.", cadence: DAILY }, T0);
  assert.equal(routines.find(id).entry.prompt, "Keep me.");
  routines.update(id, { script: null }, T0);
  assert.equal(routines.find(id).entry.script, undefined, "null takes the script away");
  assert.throws(() => routines.update(id, { script: "x".repeat(20001) }, T0), /up to 20,000/);
});

test("only the owner adds or changes a routine's script", () => {
  const { ws } = setup({ after() {} });
  assert.throws(() => ws.panels.routines.create({ botId: "pip", name: "X", script: "true", cadence: DAILY }, T0, "m_avery"), /Only the computer's owner/);
  const team = { members: [{ id: "m_avery", groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", bots: "all", perms: { today: ["use", "create", "manage"] } }] };
  const member = { kind: "member", memberId: "m_avery" };
  const lookups = { bot: (id) => (id === "pip" ? { id } : null) };
  const refusal = authorize(member, team, "createRoutine", [{ botId: "pip", name: "X", script: "rm -rf ~" }], lookups);
  assert.match(refusal, /Only the owner/);
  assert.match(authorize(member, team, "updateRoutine", ["chat", { script: "true" }], lookups), /Only the owner/);
});

test("a routine's chat uses its own model, then the routines default, then the bot's and the default", () => {
  const { ws } = setup({ after() {} });
  const id = ws.panels.routines.create({ botId: "pip", name: "X", prompt: "Do it.", cadence: DAILY }, T0);
  const plain = ws.createChat("pip");
  ws.state.settings.model = { model: "global" };
  ws.bot("pip").model = { model: "bots" };
  assert.equal(ws.effectiveModel(ws.chat(id)).model, "bots");
  ws.state.settings.routineModel = { model: "routines" };
  assert.equal(ws.effectiveModel(ws.chat(id)).model, "routines");
  assert.equal(ws.effectiveModel(ws.chat(plain)).model, "bots", "other chats keep the bot's model");
  ws.chat(id).model = { model: "own" };
  assert.equal(ws.effectiveModel(ws.chat(id)).model, "own");
  assert.equal(ws.panels.routines.view(ws.chat(id), ws.panels.routines.find(id).entry).model.model, "own");
});

test("Stop ends a running script, and a restart ends one that Botkins closed during", { skip: !unix }, async (t) => {
  const { ws, dir } = setup(t);
  const id = ws.panels.routines.create({ botId: "pip", name: "Slow", script: "sleep 30", cadence: DAILY }, T0);
  const done = ws.panels.routines.run(id);
  assert.ok(ws.active.has(id), "the chat is busy while the script runs");
  assert.throws(() => ws.panels.routines.run(id), /already running/);
  // A copy opened from the saved file now sees a script that was running when it closed.
  const reopened = setup({ after() {} }, dir).ws;
  const interrupted = reopened.state.runs.find((run) => run.chatId === id);
  assert.equal(interrupted.status, "Interrupted");
  assert.equal(interrupted.detail, "Botkins closed while the script ran.");
  await ws.stop(id);
  await done;
  assert.equal(ws.state.runs[0].status, "Stopped");
});

/** A bot's routine tools in a person's turn, with the approval card answered as `answer` says. */
function routineTools(ws, { answer = { action: "approve" }, member } = {}) {
  const views = [];
  ws.interactions.request = async (_chat, _task, view) => (views.push(view), answer);
  const chatId = ws.createChat("pip");
  if (member) ws.chat(chatId).createdBy = member;
  const run = { id: "run-" + chatId };
  const task = { run };
  ws.active.set(chatId, task);
  const tools = new Map(ws.panels.routines.tools(ws.bot("pip"), ws.chat(chatId), run, task).map((tool) => [tool.name, tool]));
  return { tools, views, done: () => ws.active.delete(chatId) };
}

const WATCH = { name: "Task watch", script: "echo '{\"wakeAgent\": false}'", followUp: true, instructions: "Tell me which task changed.", cadence: "custom", cron: "*/15 * * * *" };

const input = { credentialId: "cred-saved", url: "https://service.example/v1/status" };
const key = "fictional-api-value";
const bound = { ...WATCH, scriptInput: input, script: `node -e 'const {status}=JSON.parse(require("node:fs").readFileSync(0,"utf8")); console.log(status==="ready"?status:JSON.stringify({wakeAgent:false}))'` };

function savedApi(ws, getBody = () => '{"status":"pending"}') {
  const reads = [], requests = [];
  const store = {
    list: () => [{ id: input.credentialId, name: "Service status", source: "vault", kind: "api-key" }],
    read: async id => { reads.push(id); return key; },
  };
  ws.secureInputs.credentials = store;
  const grants = ws.secureInputs.credentialGrants = new CredentialGrants({ dir: ws.dir });
  ws.secureInputs.use = (plan, values, adapters) => performSecureUse(plan, values, { ...adapters, fetch: async (url, init) => {
    requests.push({ url, ...init });
    return new Response(await getBody(init));
  } });
  return { store, reads, requests, grants };
}

test("a reviewed script input uses an exact, revocable GET and receives just its response on stdin", { skip: process.platform === "win32" }, async t => {
  const { ws, seen: { prompts }, dir } = setup(t);
  let status = "pending";
  const { reads, requests, grants } = savedApi(ws, () => JSON.stringify({ status }));
  const { tools, views, done } = routineTools(ws);
  const made = JSON.parse(await tools.get("routine_create").handler(bound));
  assert.equal(reads.length, 0, "metadata only at approval");
  assert.match(views[0].detail, /Service status/);
  assert.ok(views[0].detail.includes(input.url));
  assert.ok(views[0].detail.includes(bound.script));
  assert.equal(views[0].review, true);
  assert.equal(made.scriptInput.credentialId, input.credentialId);
  const [grant] = grants.list();
  assert.notEqual(grant.destination, new URL(input.url).origin, "not a site-wide grant");
  const r = ws.panels.routines;
  await r.run(made.id);
  assert.deepEqual(reads, [input.credentialId]);
  assert.equal(requests[0].url, input.url);
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].headers.Authorization, "Bearer " + key);
  assert.equal(requests[0].redirect, "error");
  assert.equal(requests[0].credentials, "omit");
  assert.equal(ws.state.runs[0].silent, true);
  assert.equal(prompts.length, 0);
  status = "ready";
  await r.run(made.id);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /ready/);
  assert.equal(grants.audit()[0].outcome, "allowed");
  assert.equal(new CredentialGrants({ dir }).list()[0].useCount, 2);
  assert.equal(JSON.stringify([made, views, ws.state, grants.list(), grants.audit(), prompts]).includes(key), false);
  grants.revoke(grant.id);
  await r.run(made.id);
  assert.equal(ws.state.runs[0].status, "Needs you");
  assert.equal(prompts.length, 1);
  assert.equal(reads.length, 2, "no read on revoked permission");
  done();
});

test("the documented scriptInput example reports an API transition once, not on every poll", { skip: process.platform === "win32" }, async t => {
  const { ws, seen } = setup(t);
  let status = "queued";
  const { requests, grants } = savedApi(ws, () => JSON.stringify({ status }));
  const { tools, done } = routineTools(ws);
  const create = tools.get("routine_create");
  const example = create.inputExamples.find(example => example.scriptInput);
  const { id } = JSON.parse(await create.handler({ ...example, scriptInput: input }));
  const r = ws.panels.routines;
  await r.run(id);
  const snapshot = JSON.stringify(r.find(id).entry);
  ws.chat(id).schedules[0] = JSON.parse(snapshot);
  ws.secureInputs.credentialGrants = new CredentialGrants({ dir: ws.dir });
  await r.run(id);
  assert.equal(seen.prompts.length, 0);
  status = "completed";
  await r.run(id);
  await r.run(id);
  assert.equal(requests.length, 4);
  assert.equal(seen.prompts.length, 1);
  assert.match(seen.prompts[0], /external API data.*\n[\s\S]*completed/);
  assert.equal(grants.list().length, 1);
  await r.remove(id);
  assert.equal(ws.secureInputs.credentialGrants.list().length, 0);
  done();
});

test("a key revoked while the vault is reading it never reaches the transport or the script", async t => {
  const { ws, seen } = setup(t);
  const { requests, store, grants } = savedApi(ws);
  const { tools, done } = routineTools(ws);
  const { id } = JSON.parse(await tools.get("routine_create").handler(bound));
  store.read = async () => { grants.revoke(grants.list()[0].id); return key; };
  await ws.panels.routines.run(id);
  assert.equal(requests.length, 0);
  assert.equal(seen.prompts.length, 0);
  assert.equal(ws.state.runs[0].status, "Needs you");
  done();
});

test("a scheduled read honors a later routine scope, explicit denial and member invitation before reading", async t => {
  const { ws } = setup(t);
  const { reads, grants } = savedApi(ws);
  const { tools, done } = routineTools(ws);
  const { id } = JSON.parse(await tools.get("routine_create").handler(bound));
  const r = ws.panels.routines;
  ws.setRoutineToolScope(id, "secureInputs", "off");
  await r.run(id);
  assert.equal(reads.length, 0, "a routine scope can turn off saved key use");
  ws.setRoutineToolScope(id, "secureInputs", "inherit");
  ws.peopleOf = chatId => ({ invited: chatId === id ? ["guest"] : [] });
  await r.run(id);
  assert.equal(reads.length, 0, "no API access after sharing");
  ws.peopleOf = () => ({ invited: [] });
  const deny = grants.setGrant({ botId: "pip", credentialId: input.credentialId, destination: new URL(input.url).origin, operation: "bearer_get", level: "deny" });
  await r.run(id);
  assert.equal(reads.length, 0, "site-level denial wins");
  grants.revoke(deny.id);
  await r.run(id);
  assert.equal(reads.length, 1);
  done();
});

test("a scheduled tick during input approval is not a configuration change", { skip: !unix }, async t => {
  const { ws } = setup(t);
  savedApi(ws);
  const { tools, done } = routineTools(ws);
  const { id } = JSON.parse(await tools.get("routine_create").handler(bound));
  const { entry } = ws.panels.routines.find(id);
  entry.nextAt = Date.now() - 1;
  ws.interactions.request = async () => {
    tickChatSchedules(ws);
    await ws.active.get(id).done;
    assert.ok(entry.nextAt > Date.now());
    return { action: "approve" };
  };
  const result = JSON.parse(await tools.get("routine_update").handler({ id, name: "Renamed" }));
  assert.equal(result.name, "Renamed");
  assert.equal(ws.state.runs[0].silent, true);
  done();
});

for (const deletion of ["deleteChat", "deleteBot"]) {
  test(`${deletion} revokes the routine's grant without touching other grants`, async t => {
    const { ws } = setup(t);
    const { grants } = savedApi(ws);
    const { tools, done } = routineTools(ws);
    const { id } = JSON.parse(await tools.get("routine_create").handler(bound));
    done();
    const unrelated = grants.setGrant({ botId: "scout", credentialId: input.credentialId, destination: new URL(input.url).origin, operation: "bearer_get", level: "always" });
    assert.equal(grants.list().length, 2);
    await ws.agents[deletion](deletion === "deleteBot" ? "pip" : id);
    assert.deepEqual(grants.list().map(g => g.id), [unrelated.id]);
    assert.deepEqual(new CredentialGrants({ dir: ws.dir }).list().map(g => g.id), [unrelated.id]);
  });
}

test("Stop during a routine input read cancels the request without a failure or follow-up", { timeout: 5000 }, async t => {
  const { ws, seen } = setup(t);
  const started = Promise.withResolvers();
  const { grants } = savedApi(ws, ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    started.resolve();
  }));
  const failure = t.mock.method(grants, "recordRateFailure");
  const { tools, done } = routineTools(ws);
  const { id } = JSON.parse(await tools.get("routine_create").handler(bound));
  const running = ws.panels.routines.run(id);
  await started.promise;
  await ws.stop(id);
  await running;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ws.state.runs[0].status, "Stopped");
  assert.equal(ws.state.runs[0].steps[0].label, "The script was stopped.");
  assert.equal(failure.mock.callCount(), 0);
  assert.equal(grants.audit()[0].outcome, "cancelled");
  assert.equal(seen.prompts.length, 0);
  done();
});

test("the tool can detach a saved input from a finished one-time run without scheduling it again", async t => {
  const { ws } = setup(t);
  const { grants } = savedApi(ws);
  const { tools, done } = routineTools(ws);
  const { id } = JSON.parse(await tools.get("routine_create").handler({ ...bound, cadence: "once", date: "2098-11-23", time: "12:00", timezone: "UTC" }));
  const { entry } = ws.panels.routines.find(id);
  const finishedAt = entry.nextAt;
  entry.nextAt = null;
  entry.finishedAt = finishedAt;
  t.mock.method(Date, "now", () => finishedAt + 1);
  await tools.get("routine_update").handler({ id, scriptInput: null });
  assert.equal(entry.nextAt, null);
  assert.equal(entry.finishedAt, finishedAt);
  assert.equal(entry.script, bound.script);
  assert.equal(entry.scriptInput, undefined);
  assert.equal(grants.list().length, 0);
  done();
});

test("the actual tool validator preserves explicit script removal, including a bound input", async t => {
  const { validateToolArguments } = await import("@earendil-works/pi-ai");
  const { ws } = setup(t);
  const { grants } = savedApi(ws);
  const { tools, done } = routineTools(ws);
  const { id } = JSON.parse(await tools.get("routine_create").handler(bound));
  const update = tools.get("routine_update");
  for (const parameters of [update.parameters, update.fullParameters]) {
    const patch = validateToolArguments({ ...update, parameters }, { name: update.name, arguments: { id, script: null, scriptInput: null } });
    assert.equal(patch.script, null);
    assert.equal(patch.scriptInput, null);
  }
  const args = validateToolArguments(update, { name: update.name, arguments: { id, script: null, instructions: "Write a brief", cadence: "daily", time: "09:00" } });
  await update.handler(args);
  const { entry } = ws.panels.routines.find(id);
  assert.equal(entry.script, undefined);
  assert.equal(entry.scriptInput, undefined);
  assert.equal(grants.list().length, 0);
  done();
});

test("script reviews show the validated destination and reject bad delivery before asking", async t => {
  const { ws } = setup(t);
  savedApi(ws);
  const { tools, views, done } = routineTools(ws);
  const { id } = JSON.parse(await tools.get("routine_create").handler({ ...bound, deliver: { to: "feed" }, notify: false }));
  const edit = args => tools.get("routine_update").handler({ id, ...args });
  await assert.rejects(edit({ deliver: { to: "chat", chatId: "unknown" } }));
  await assert.rejects(edit({ notify: false, notifyTargets: { devices: ["missing"] } }));
  assert.equal(views.length, 1);
  await edit({ deliver: { to: "routine" }, notify: true });
  assert.match(views[0].detail, /Delivery: .*"to":"feed".*"notify":false/);
  assert.match(views[1].detail, /Delivery: .*"to":"routine".*"notify":true/);
  for (const view of views) assert.doesNotMatch(view.detail, /"to":\{"to":/);
  done();
});

test("an edit racing the review cannot silently inherit the reviewed API input", async t => {
  const { ws } = setup(t);
  const { grants } = savedApi(ws);
  const { tools, done } = routineTools(ws);
  const { id } = JSON.parse(await tools.get("routine_create").handler(WATCH));
  const r = ws.panels.routines;
  ws.interactions.request = async () => {
    r.update(id, { script: "echo different" });
    return { action: "approve" };
  };
  await assert.rejects(tools.get("routine_update").handler({ id, scriptInput: input }), /routine changed/);
  assert.equal(grants.list().length, 0);
  assert.equal(r.find(id).entry.scriptInput, undefined);
  done();
});

test("routine API inputs require private owner review and cannot be attached by data alone", async t => {
  const { ws } = setup(t);
  const r = ws.panels.routines;
  const { store, grants, reads } = savedApi(ws);
  const declined = routineTools(ws, { answer: { action: "deny" } });
  assert.equal(await declined.tools.get("routine_create").handler(bound), "The person declined.");
  assert.equal(grants.list().length, 0);
  declined.done();
  const { tools, views, done } = routineTools(ws);
  const create = args => tools.get("routine_create").handler(args);
  for (const scriptInput of [{ ...input, url: "http://example.com" }, { ...input, url: "https://someone@example.com" }, { ...input, header: "Host" }, { ...input, method: "POST" }, { ...input, credentialId: "missing" }]) {
    await assert.rejects(create({ ...bound, scriptInput }));
  }
  await assert.rejects(create({ ...bound, script: undefined, followUp: false }), /script/i);
  ws.peopleOf = () => ({ invited: ["guest"] });
  await assert.rejects(create(bound), /owner|private/);
  ws.peopleOf = () => ({ invited: [] });
  store.list = () => [{ id: input.credentialId, kind: "login" }];
  await assert.rejects(create(bound), /API key/);
  assert.equal(views.length, 0);
  assert.equal(reads.length, 0);
  assert.throws(() => r.create({ ...bound, botId: "pip", cadence: { kind: "daily", time: "10:00" }, prompt: "Check.", approved: true }), /review|approv/i);
  assert.equal(r.list("pip").length, 0);
  done();
});

test("credentialed edits need a fresh review including the unchanged script; removing the input revokes access", async t => {
  const { ws } = setup(t);
  const r = ws.panels.routines;
  const { grants, reads } = savedApi(ws);
  const { tools, views, done } = routineTools(ws);
  const { id } = JSON.parse(await tools.get("routine_create").handler(bound));
  const edit = args => tools.get("routine_update").handler({ id, ...args });
  assert.throws(() => r.update(id, { script: "echo changed" }), /review|approv/i);
  assert.throws(() => r.update(id, { deliver: { to: "feed" } }), /review|approv/i);
  assert.throws(() => r.duplicate(id, "scout"), /credential|API/i);
  const changed = JSON.parse(await edit({ scriptInput: { ...input, header: "X-Api-Key" } }));
  assert.equal(views.length, 2);
  assert.match(views[1].detail, /X-Api-Key/);
  assert.ok(views[1].detail.includes(bound.script));
  assert.equal(changed.scriptInput.header, "X-Api-Key");
  assert.equal(grants.list().length, 1);
  const { entry } = r.find(id);
  entry.scriptInput.url = "https://unexpected.example";
  await r.run(id);
  assert.equal(reads.length, 0, "modified request cannot reuse approval");
  entry.scriptInput.url = input.url;
  await edit({ scriptInput: null });
  assert.equal(entry.scriptInput, undefined);
  assert.equal(grants.list().length, 0);
  done();
});

test("a failed API read never starts a shell, persists a provider error or wakes a follow-up", async t => {
  const { ws, seen: { prompts } } = setup(t);
  const bodies = [() => { throw new Error(key); }, () => key, () => Buffer.from(key).toString("base64"), () => "x".repeat(1024 * 1024 + 1)];
  const { store, requests, grants } = savedApi(ws, () => bodies.shift()());
  const { tools, done } = routineTools(ws);
  const { id } = JSON.parse(await tools.get("routine_create").handler({ ...bound, script: "echo started", scriptInput: { ...input, header: "X-Access" } }));
  for (let i = 0; i < 5; i++) {
    if (i === 4) store.locked = true;
    await ws.panels.routines.run(id);
    assert.equal(ws.state.runs[0].status, "Needs you");
    assert.equal(ws.state.runs[0].steps[0].output, "(no output)");
  }
  assert.equal(requests.length, 4);
  assert.equal(requests[0].headers["X-Access"], key);
  assert.equal(prompts.length, 0);
  assert.equal(JSON.stringify([ws.state, grants.audit()]).includes(key), false);
  done();
});

test("routine_create with a script shows the whole script in a card and saves it only on a yes", async (t) => {
  const { ws } = setup(t);
  const declined = routineTools(ws, { answer: { action: "deny" } });
  assert.equal(await declined.tools.get("routine_create").handler(WATCH), "The person declined.");
  assert.equal(ws.panels.routines.list("pip").length, 0, "nothing saved on a no");
  const [card] = declined.views;
  assert.equal(card.kind, "permission");
  assert.equal(card.review, true, "read in the app, never answered from a notification");
  assert.equal(card.title, "Add the routine Task watch with a script?");
  for (const text of ["Routine: Task watch", "When: Custom · */15 * * * *", "Follow-up: on", "Tell me which task changed.", "$BOTKINS_ROUTINE_STATE", "Script:\necho '{\"wakeAgent\": false}'"]) assert.ok(card.detail.includes(text), text);
  declined.done();

  const yes = routineTools(ws);
  const made = JSON.parse(await yes.tools.get("routine_create").handler(WATCH));
  assert.equal(yes.views.length, 1);
  assert.equal(made.script, WATCH.script);
  assert.equal(made.followUp, true);
  assert.equal(made.instructions, "Tell me which task changed.");
  const listed = JSON.parse(await yes.tools.get("routine_list").handler({}));
  assert.equal(listed[0].script, WATCH.script, "routine_list returns the script");
  assert.equal(listed[0].followUp, true);
  // A script-only routine needs no instructions; instructions alone still do; followUp needs a script.
  const only = JSON.parse(await yes.tools.get("routine_create").handler({ name: "Disk", script: "df -h", cadence: "daily", time: "08:00" }));
  assert.equal(only.followUp, false);
  await assert.rejects(async () => yes.tools.get("routine_create").handler({ name: "Empty", cadence: "daily", time: "08:00" }), /instructions, or a script/);
  await assert.rejects(async () => yes.tools.get("routine_create").handler({ name: "Odd", instructions: "Hi.", followUp: true, cadence: "daily", time: "08:00" }), /followUp needs a script/);
  // Every-minute and every-5-minute custom crons are allowed; malformed crons are still rejected.
  const everyFive = JSON.parse(await yes.tools.get("routine_create").handler({ ...WATCH, name: "Fast", cron: "*/5 * * * *" }));
  assert.equal(everyFive.cadence, "Custom · */5 * * * *");
  const everyMin = JSON.parse(await yes.tools.get("routine_create").handler({ ...WATCH, name: "Every minute", cron: "* * * * *" }));
  assert.equal(everyMin.cadence, "Custom · * * * * *");
  await assert.rejects(async () => yes.tools.get("routine_create").handler({ ...WATCH, name: "SubMinute", cron: "* * * * * *" }), /more often than every minute/);
  yes.done();

  // routine_update: adding or changing a script asks; a change of deliver alone does not.
  const plain = ws.panels.routines.create({ botId: "pip", name: "Poller", prompt: "Check my tasks.", cadence: DAILY }, T0);
  const change = routineTools(ws, { answer: { action: "deny" } });
  assert.equal(await change.tools.get("routine_update").handler({ id: plain, script: "echo hi", followUp: true }), "The person declined.");
  assert.equal(ws.panels.routines.find(plain).entry.script, undefined);
  assert.equal(change.views[0].title, "Add a script to the routine Poller?");
  change.done();
  const approve = routineTools(ws);
  const updated = JSON.parse(await approve.tools.get("routine_update").handler({ id: plain, script: "echo hi", followUp: true }));
  assert.equal(updated.script, "echo hi");
  assert.equal(updated.instructions, "Check my tasks.", "the instructions become the follow-up's");
  await approve.tools.get("routine_update").handler({ id: plain, deliver: { to: "feed" } });
  assert.equal(approve.views.length, 1, "a destination change alone asks nothing");
  JSON.parse(await approve.tools.get("routine_update").handler({ id: plain, script: null }));
  assert.equal(ws.panels.routines.find(plain).entry.script, undefined, "null removes the script");
  approve.done();
});

test("a team member's turn can't propose a routine script", async (t) => {
  const { ws } = setup(t);
  ws.teamOf = () => ({ members: [{ id: "m_avery", groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", bots: "all", perms: { today: ["view", "use", "create", "manage"] } }] });
  const member = routineTools(ws, { member: "m_avery" });
  await assert.rejects(async () => member.tools.get("routine_create").handler(WATCH), /Only the computer's owner/);
  assert.equal(member.views.length, 0, "no card is raised");
  assert.equal(ws.panels.routines.list("pip").length, 0);
  member.done();
});

test("a routine's script gets its id and a state folder of its own that lasts between runs", { skip: !unix }, async (t) => {
  const { ws } = setup(t);
  const id = ws.panels.routines.create({ botId: "pip", name: "Counter", script: 'n=$(cat "$BOTKINS_ROUTINE_STATE/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$BOTKINS_ROUTINE_STATE/n"; echo "run $n of $BOTKINS_ROUTINE_ID $BOTKINS_ROUTINE_NAME $BOTKINS_BOT_ID $BOTKINS_ROUTINE"', cadence: DAILY }, T0);
  await ws.panels.routines.run(id);
  await ws.panels.routines.run(id);
  const reply = ws.chat(id).messages.findLast((message) => message.role === "assistant").text;
  assert.equal(reply, "run 2 of " + id + " Counter pip 1");
  const folder = routineStateDir(ws, id);
  assert.ok(existsSync(folder));
  await ws.panels.routines.remove(id);
  assert.equal(existsSync(folder), false, "removed with the routine");
});

test("a script runs with the person's shell, or PowerShell on Windows", () => {
  assert.deepEqual(shellFor("ls", "darwin", { SHELL: "/bin/zsh" }), { file: "/bin/zsh", args: ["-l", "-c", "ls"] });
  assert.deepEqual(shellFor("ls", "linux", {}), { file: "/bin/sh", args: ["-l", "-c", "ls"] });
  assert.equal(shellFor("dir", "win32", {}).file, "powershell.exe");
});
