// Runs a scenario (a list of steps, see scenarios.mjs) on a real JavaScript Workspace in a temporary folder with a fake model
// client, and records what every step answered and what it changed, with ids and times normalised. The Rust replay in
// src/replay.rs makes the same steps on the Rust board and compares every record.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../../desktop");
// The workspace must never read the person's own folders: its home is an empty temporary one.
process.env.HOME = mkdtempSync(join(tmpdir(), "botkins-scenario-home-"));
const { Workspace } = await import(pathToFileURL(join(root, "test/starter.mjs")).href);
const { defaultTeam } = await import(pathToFileURL(join(root, "../mobile/link-host/team.mjs")).href);

export const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const CLOCK = /\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AP]M)?\b/g;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A tool's answer is text; when that text is JSON, it is compared as JSON (its times are told apart from its values like the rest).
const jsonText = (answer) => {
  if (typeof answer === "string" && /^[{[]/.test(answer)) {
    try {
      return JSON.parse(answer);
    } catch {}
  }
  return answer;
};
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/** Names ids by what they stand for (`t1`) or by the order they are first seen (`#1`), and times by `T`. */
const CUT_ID = /[0-9a-f]{8}-[0-9a-f-]*$/;

export class Names {
  constructor() {
    this.names = new Map();
    this.count = 0;
    this.dir = "";
  }
  name(id, as) {
    if (as) this.names.set(id, as);
  }
  text(value) {
    // A folder inside the data folder is named with `/` on every system.
    const held = this.dir ? value.split(this.dir).join("<data>").replace(/<data>(\\[\w-]+)+/g, (path) => path.replaceAll("\\", "/")) : value;
    return held.replace(UUID, (id) => {
      if (!this.names.has(id)) this.names.set(id, "#" + ++this.count);
      return this.names.get(id);
    }).replace(CUT_ID, (cut) => {
      // A title cut at 80 characters can end in the first part of an id.
      const id = [...this.names.keys()].find((known) => known.startsWith(cut));
      return id ? this.names.get(id) : cut;
    }).replace(CLOCK, "<clock>");
  }
  norm(value) {
    if (typeof value === "string") return this.text(value);
    if (typeof value === "number") return value > 1e12 && value < 1e14 ? "T" : value;
    if (Array.isArray(value)) return value.map((item) => this.norm(item));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.text(key), this.norm(item)]));
    return value;
  }
}

/** What a scenario's jobs answer: a value, or a list whose last item stays; `{ throw }` makes the call fail. */
export class JobsScript {
  constructor() {
    this.set = { setup: { repo: false }, target: null, merged: { merged: false }, pr: { url: "https://github.com/o/r/pull/1" }, checks: { state: "passed" }, merge: { ok: true, mergeCommit: "m1" }, bringIn: { ok: true, commit: "c1" }, busy: false, maxWait: 7200000, poll: 15000 };
    this.log = [];
    this.threads = 0;
  }
  update(values) {
    Object.assign(this.set, clone(values));
  }
  pick(key) {
    const value = this.set[key];
    if (!Array.isArray(value)) return value;
    return value.length > 1 ? value.shift() : value[0];
  }
  answer(key) {
    const value = this.pick(key);
    if (value && typeof value === "object" && "throw" in value) throw new Error(value.throw);
    return clone(value);
  }
}

export async function runScenario(scenario) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-scenario-"));
  const names = new Names();
  names.dir = join(dir, "data");
  const aliases = new Map();
  const jobs = new JobsScript();
  jobs.update(scenario.jobs ?? {});
  const rules = clone(scenario.replies ?? []);
  const steered = [];
  const steering = { fail: false };
  const sent = [];
  const events = [];
  const holds = new Map();
  const turns = new Map();
  const trace = [];
  const team = defaultTeam();
  let ws;
  let tickNow;
  let calls = 0;
  const sub = (value) => {
    if (typeof value === "string") return aliases.has(value) ? aliases.get(value) : value.replace(/\{([a-z][a-z0-9_]*)\}/g, (all, name) => aliases.get(name) ?? all);
    if (Array.isArray(value)) return value.map(sub);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sub(item)]));
    return value;
  };

  const reply = (prompt) => rules.find((rule) => (rule.match === undefined || prompt.includes(rule.match)) && !(rule.once && rule.used));
  const make = (id) => {
    const handlers = new Set();
    const session = {
      sessionId: id,
      rpc: { model: { switchTo: async (args) => ({ modelId: args.modelId }) } },
      on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
      emit: (event) => handlers.forEach((fn) => fn(event)),
      abort: async () => {
        holds.get(id)?.(null);
      },
      disconnect: async () => {},
      async send({ prompt, mode, clientTurnId }) {
        const messageId = id + ":" + ++calls;
        if (mode === "immediate") {
          // A steer: the model reads it at its next step. It is told to the scenario's record.
          if (steering.fail) throw new Error("The session did not take the steer.");
          steered.push(prompt);
          session.emit({ type: "user.message", id: messageId, data: { messageId, delivery: "steering", clientTurnId } });
          return messageId;
        }
        const rule = reply(prompt);
        if (rule?.once) rule.used = true;
        session.emit({ type: "user.message", id: messageId, data: { messageId } });
        if (rule?.hold) {
          // The message is admitted at once; the reply comes when the scenario releases it (so the turn can be steered).
          void new Promise((resolve) => holds.set(id, resolve)).then((text) => {
            holds.delete(id);
            if (text instanceof Error) return session.emit({ type: "session.error", data: { message: text.message, originatingMessageId: messageId } });
            if (text !== null) session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: text } });
            session.emit({ type: "session.idle", data: { mode: "interactive", ...(text === null && { aborted: true }) } });
          });
          return messageId;
        }
        if (rule?.fail) throw new Error(rule.fail);
        session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: rule?.text ?? "Done." } });
        session.emit({ type: "session.idle", data: { mode: "interactive" } });
        return messageId;
      },
    };
    return session;
  };
  const client = async () => ({ createSession: async (config) => make(config.sessionId), resumeSession: async (sid) => make(sid), deleteSession: async () => {}, listModels: async () => [{ id: "auto", name: "Auto" }] });

  const open = () => {
    ws = new Workspace(join(dir, "data"), client, () => {}, { team: () => team });
    const send = ws.send.bind(ws);
    ws.send = (chatId, text, options) => {
      sent.push({ chat: chatId, text, options: options ?? {} });
      return send(chatId, text, options);
    };
    for (const name of ["task.created", "task.status", "task.gate", "task.updated", "task.creatorNotified"]) {
      ws.events.on(name, (payload) => events.push({ name, task: payload.task?.id, from: payload.from, to: payload.to, by: payload.by, note: payload.note, stage: payload.stage?.id, chat: payload.chatId, mode: payload.mode, auto: payload.autoAccepted, update: payload.update?.id }));
    }
    // The board looks again when this harness says so. The pipeline's own call to `tick` is a look the Rust board gets by waking its dispatcher.
    const realTick = ws.tasks.tick.bind(ws.tasks);
    tickNow = (now) => realTick(now);
    ws.tasks.tick = () => {};
    const wt = (n) => "/work/tree-" + n;
    const stage = (name, args) => {
      jobs.log.push({ call: name, ...args });
    };
    ws.jobs.setupOf = async (project) => (stage("setupOf", { project }), jobs.answer("setup"));
    ws.jobs.pullRequestTarget = async (thread) => (stage("pullRequestTarget", { thread }), jobs.answer("target"));
    ws.jobs.branchMerged = async (thread, { target, prUrl } = {}) => (stage("branchMerged", { thread, target: target ?? null, prUrl: prUrl ?? null }), jobs.answer("merged"));
    ws.jobs.openPullRequest = async (thread, { title, body, prUrl } = {}) => (stage("openPullRequest", { thread, title, body, prUrl: prUrl ?? null }), jobs.answer("pr"));
    ws.jobs.pullRequestChecks = async (thread, { url, repo } = {}) => (stage("pullRequestChecks", { thread, url, repo }), jobs.answer("checks"));
    ws.jobs.mergePullRequest = async (thread, { url, repo, bypassRules } = {}) => (stage("mergePullRequest", { thread, url, repo, bypassRules }), jobs.answer("merge"));
    ws.jobs.bringIn = async (thread, note) => (stage("bringIn", { thread, note: note ?? null }), jobs.answer("bringIn"));
    ws.jobs.markMerged = async (thread, merged) => stage("markMerged", { thread, url: merged.url ?? null, repo: merged.repo ?? null, mergeCommit: merged.mergeCommit ?? null });
    Object.defineProperty(ws.jobs, "checkMaxWaitMs", { get: () => jobs.pick("maxWait"), configurable: true });
    Object.defineProperty(ws.jobs, "checkPollMs", { get: () => jobs.pick("poll"), configurable: true });
    Object.defineProperty(ws.jobs, "busy", { get: () => ({ has: (chat) => Boolean(jobs.set.busy === true || (Array.isArray(jobs.set.busy) && jobs.set.busy.includes(chat))) }), configurable: true });
    ws.coordinator.startThread = async (project, { botId, prompt, title }, { turn }) => {
      stage("startThread", { project, bot: botId, title });
      const failure = jobs.set.start;
      if (failure?.throw) throw new Error(failure.throw);
      const chatId = ws.createChat(botId, title);
      const chat = ws.chat(chatId);
      chat.projectId = project;
      chat.job = { where: "worktree", state: "open", path: wt(++jobs.threads), branch: "botkins/" + title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), projectId: project };
      if (failure?.setupError) chat.job.setup = "failed";
      ws.send(chatId, prompt, turn);
      return { chatId, where: "worktree", branch: chat.job.branch, ...(failure?.setupError && { setupError: failure.setupError }) };
    };
    ws.projects.startChat = (bots, project) => {
      stage("startChat", { bots, project });
      const chatId = ws.createChat(bots[0]);
      ws.chat(chatId).projectId = project;
      return chatId;
    };
  };
  open();

  const handlers = () => ({
    saveTask: async (data) => {
      const { routerPolicy: _policy, ...rest } = data && typeof data === "object" && !Array.isArray(data) ? data : {};
      return ws.tasks.save(rest);
    },
    moveTask: (id, status, options, person = "owner") => ws.tasks.move(id, status, { ...(options && typeof options === "object" ? options : {}), by: person === "owner" ? (options?.by ?? "person") : person }),
    reviewTask: (id, decision, note = "", person = "owner") => ws.tasks.review(id, decision, { actor: { kind: "person", id: person || "owner" }, note }),
    interjectTask: async (id, text, options = {}, person = "owner") => {
      const res = await ws.tasks.interject(id, text, { by: { kind: "person", id: person || "owner" }, ...(options?.kind && { kind: options.kind }) });
      return { id: res.task.id, update: res.update, delivery: res.delivery, ...(res.deliveryNote && { deliveryNote: res.deliveryNote }) };
    },
    taskNotes: (id) => ws.tasks.notesForTask(id),
    taskPipelines: (projectId) => ws.pipelines.list(projectId ?? null),
    saveTaskPipeline: (data) => ws.pipelines.save(data, { by: "owner" }),
    deleteTaskPipeline: (id) => ws.pipelines.remove(id),
    setProjectPipeline: (projectId, pipelineId) => ws.pipelines.setProject(projectId, pipelineId ?? null),
    setProjectShipBypassRules: (projectId, enabled) => {
      if (typeof enabled !== "boolean") throw new Error("Use true or false for shipBypassRules.");
      ws.projects.update(projectId, { shipBypassRules: enabled });
      return Boolean(ws.projects.get(projectId).shipBypassRules);
    },
    setTaskPipeline: (taskId, pipelineId) => ws.pipelines.setTask(taskId, pipelineId ?? null, "person").id,
    moveTaskStage: (taskId, stageId, note = "", person = "owner") => ws.pipelines.moveTo(taskId, stageId, { by: person === "owner" ? "person" : person, note: note ?? "" }).id,
    taskStageGate: async (taskId, decision, note = "", person = "owner") => (await ws.pipelines.decide(taskId, decision, { actor: { kind: "person", id: person || "owner" }, note: note ?? "" })).id,
    startTask: (id) => ws.tasks.start(id),
    deleteTask: (id) => ws.tasks.remove(id),
  });

  /** One look at everything a step can change, in the order the apps read it. */
  const look = () => {
    const state = ws.state;
    const taskRuns = new Set(state.runs.filter((r) => r.taskId).map((r) => r.id));
    const message = (m) =>
      m.role === "user" && m.runId && taskRuns.has(m.runId)
        ? { role: m.role, runId: m.runId }
        : Object.fromEntries(Object.entries(m).filter(([key]) => ["role", "text", "runId", "from", "interim"].includes(key) || /^task|^pipeline|^project/.test(key)));
    const chat = (c) => ({
      botId: c.botId,
      title: c.title,
      ...(c.projectId && { projectId: c.projectId }),
      ...(c.job && { job: c.job }),
      ...(c.worktreeFrom && { worktreeFrom: c.worktreeFrom }),
      ...(c.worktree && { worktree: c.worktree }),
      messages: c.messages.map(message),
    });
    return {
      tasks: Object.fromEntries((state.tasks ?? []).map((t) => [t.id, clone(t)])),
      order: (state.tasks ?? []).map((t) => t.id),
      chats: Object.fromEntries(state.chats.filter((c) => !(c.title === "Main chat" && !c.messages.length)).map((c) => [c.id, chat(c)])),
      projects: Object.fromEntries((state.projects ?? []).map((p) => [p.id, { name: p.name, ...(p.defaultPipelineId !== undefined && { defaultPipelineId: p.defaultPipelineId }), ...(p.shipBypassRules !== undefined && { shipBypassRules: p.shipBypassRules }) }])),
      pipelines: Object.fromEntries((state.workflows ?? []).filter((w) => w.mode === "pipeline").map((w) => [w.id, { name: w.name, ...(w.description !== undefined && { description: w.description }), projectId: w.projectId, stages: w.stages }])),
    };
  };
  let before = { tasks: {}, order: [], chats: {}, projects: {}, pipelines: {} };
  const fingerprint = () => JSON.stringify([look(), sent.length, jobs.log.length, ws.active.size]);
  const quiet = async (ticks) => {
    let same = 0;
    let last = "";
    for (let i = 0; i < 400 && same < 6; i++) {
      if (ticks) tickNow();
      await sleep(8);
      const now = fingerprint();
      same = now === last ? same + 1 : 0;
      last = now;
    }
  };

  for (const op of scenario.steps) {
    const step = { s: op.op + (op.name ? " " + op.name : "") + (op.note ? " (" + op.note + ")" : "") };
    let answer;
    let failure;
    try {
      answer = await perform(op);
    } catch (error) {
      failure = String(error?.message ?? error);
    }
    if (op.as && answer !== undefined && failure === undefined) {
      const id = typeof answer === "string" ? answer : answer?.id;
      aliases.set(op.as, id);
      names.name(id, op.as);
    }
    if (failure !== undefined) step.error = names.text(failure);
    else if (answer !== undefined && answer !== null) step.ok = names.norm(jsonText(clone(answer)));
    // Names are given in the order the apps read the state, so the same thing is the same number on both sides.
    const after = names.norm(look());
    const delta = {};
    for (const key of ["tasks", "chats", "projects", "pipelines"]) {
      const changed = Object.fromEntries(Object.entries(after[key]).filter(([id, value]) => JSON.stringify(value) !== JSON.stringify(before[key][id])));
      const gone = Object.keys(before[key]).filter((id) => !(id in after[key]));
      if (Object.keys(changed).length) delta[key] = changed;
      if (gone.length) delta[key + "Gone"] = gone;
    }
    if (JSON.stringify(after.order) !== JSON.stringify(before.order)) delta.order = after.order;
    if (Object.keys(delta).length) step.d = delta;
    if (sent.length) step.sent = names.norm(sent.splice(0).map((item) => ({ chat: item.chat, text: item.text, options: item.options })));
    if (jobs.log.length) step.jobs = names.norm(jobs.log.splice(0));
    if (steered.length) step.steered = names.norm(steered.splice(0));
    if (events.length) step.events = names.norm(events.splice(0).map((e) => Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined))));
    before = after;
    trace.push(step);
  }
  try {
    ws.close();
  } catch {}
  rmSync(dir, { recursive: true, force: true });
  return trace;

  async function perform(op) {
    const arg = (value) => sub(clone(value));
    switch (op.op) {
      case "project": {
        const { name, ...rest } = arg(op.fields);
        const id = ws.projects.create({ name });
        if (Object.keys(rest).length) Object.assign(ws.state.projects.find((p) => p.id === id), rest);
        ws.save();
        return id;
      }
      case "set": {
        const task = ws.tasks.get(aliases.get(op.task));
        for (const [key, value] of Object.entries(arg(op.fields))) (value === null && op.drop ? delete task[key] : (task[key] = value));
        ws.save();
        return undefined;
      }
      case "settings":
        Object.assign(ws.state.settings, arg(op.values));
        return undefined;
      case "call": {
        const fn = handlers()[op.name];
        if (!fn) throw new Error("no call " + op.name);
        let answer;
        try {
          // The answer is what the call said then, not what the task becomes while what it set going goes on.
          answer = clone(await fn(...arg(op.args ?? [])));
        } finally {
          // What the call set going on its own (a check of the branch, a turn) is part of its outcome.
          await quiet(false);
        }
        return answer;
      }
      case "together": {
        // Several calls one straight after the other, with no pause for what they set going.
        const out = [];
        for (const item of op.calls) {
          try {
            out.push(clone(await handlers()[item.name](...arg(item.args ?? []))));
          } catch (error) {
            out.push({ error: names.text(String(error?.message ?? error)) });
          }
        }
        await quiet(false);
        return out;
      }
      case "tick":
        tickNow(op.plus === undefined ? undefined : Date.now() + op.plus);
        await quiet(false);
        return undefined;
      case "run":
        await quiet(true);
        return undefined;
      case "settle":
        await quiet(false);
        return undefined;
      case "steering":
        steering.fail = Boolean(op.fail);
        return undefined;
      case "jobs":
        jobs.update(op.set);
        return undefined;
      case "replies":
        rules.splice(0, rules.length, ...clone(op.rules));
        return undefined;
      case "release": {
        const chat = op.chat ? aliases.get(op.chat) : ws.tasks.get(aliases.get(op.task)).chatId;
        const session = [...holds.keys()].find((key) => key.includes(chat));
        holds.get(session)?.(op.fail ? new Error(op.fail) : op.text ?? "Done.");
        await quiet(false);
        return undefined;
      }
      case "stop": {
        const chat = op.chat ? aliases.get(op.chat) : ws.tasks.get(aliases.get(op.task)).chatId;
        await ws.stop(chat);
        await quiet(false);
        return undefined;
      }
      case "chat": {
        const id = ws.createChat(op.bot, op.title ?? "New chat");
        return id;
      }
      case "turn": {
        const chatId = aliases.get(op.chat);
        const active = { stopped: false, ...(op.active ? arg(op.active) : {}) };
        ws.active.set(chatId, active);
        const run = { id: "r", ...(op.run ? arg(op.run) : {}) };
        turns.set(op.as, { active, tools: Object.fromEntries(ws.tasks.tools(ws.bot(op.bot), ws.chat(chatId), run, active).map((tool) => [tool.name, tool])), chatId });
        return undefined;
      }
      case "endTurn": {
        const turn = turns.get(op.turn);
        if (op.stop) turn.active.stopped = true;
        else {
          turn.active.ended = true;
          ws.active.delete(turn.chatId);
        }
        return undefined;
      }
      case "tool": {
        const turn = turns.get(op.turn);
        if (op.names) return Object.keys(turn.tools);
        const text = await turn.tools[op.name].handler(arg(op.args ?? {}), {});
        await quiet(false);
        return text;
      }
      case "deleteChat": {
        const id = aliases.get(op.chat) ?? (op.task && ws.tasks.get(aliases.get(op.task))[op.field ?? "chatId"]);
        await ws.agents.deleteChat(id);
        return undefined;
      }
      case "deleteBot":
        await ws.agents.deleteBot(op.bot);
        return undefined;
      case "decide": {
        const task = await ws.pipelines.decide(aliases.get(op.task), op.decision, { actor: arg(op.actor ?? { kind: "person", id: "owner" }), note: op.note ?? "", ...(op.delegate && { delegate: op.delegate }) });
        await quiet(false);
        return task.id;
      }
      case "broughtIn": {
        const chat = ws.chat(op.chat ? aliases.get(op.chat) : ws.tasks.get(aliases.get(op.task)).chatId);
        if (op.mergedSha) chat.job.mergedSha = op.mergedSha;
        ws.events.emit("job.broughtIn", { chat });
        await quiet(false);
        return undefined;
      }
      case "restart":
        ws.close();
        open();
        await quiet(false);
        return undefined;
      case "emit":
        ws.events.emit(op.name, arg(op.payload));
        await quiet(false);
        return undefined;
      case "unsafe": {
        // Direct changes of a chat, for a state the apps cannot make.
        const chat = ws.chat(aliases.get(op.chat));
        Object.assign(chat, arg(op.fields));
        return undefined;
      }
      default:
        throw new Error("no step " + op.op);
    }
  }
}
