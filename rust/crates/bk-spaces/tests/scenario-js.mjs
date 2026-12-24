// Runs a scenario (a list of steps, see scenarios.mjs) on a real JavaScript Workspace in a temporary folder with no model, and records
// what every step answered, and at each `look` what the workspace holds, with ids and times normalised. tests/scenarios.rs makes the same
// steps on the Rust spaces and compares every record.
import { mkdirSync, mkdtempSync, rmSync, readdirSync, readFileSync, statSync, existsSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../../desktop");
// The workspace must never read the person's own folders: its home is an empty temporary one.
process.env.HOME = mkdtempSync(join(tmpdir(), "botkins-scenario-home-"));
const { Workspace } = await import(pathToFileURL(join(root, "test/starter.mjs")).href);

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const SPACE_ID = /\b([sn])_[a-z2-7]{10}\b/g;
const GOAL_ID = /\bgol_[0-9A-Z]{26}\b/g;
const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;
const STAMP = /\d{4}-\d\d-\d\d \d\d:\d\d UTC|snapshot-\d{4}-\d\d-\d\d/g;
const MILLIS = /\b[0-9]{13}\b/g;
const CUT_ID = /[0-9a-f]{8}-[0-9a-f-]*$/;

/** Names ids by what they stand for (`p1`) or by the order they are first seen (`#1`), and times by `T`. */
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
    const named = (id) => {
      if (!this.names.has(id)) this.names.set(id, "#" + ++this.count);
      return this.names.get(id);
    };
    const swept = (this.dir ? value.split(this.dir).join("<data>") : value).replace(UUID, named).replace(SPACE_ID, named).replace(GOAL_ID, named).replace(ISO, "<iso>").replace(MILLIS, "T").replace(STAMP, "<stamp>");
    return swept.replace(CUT_ID, (cut) => {
      const id = [...this.names.keys()].find((known) => known.startsWith(cut));
      return id ? this.names.get(id) : cut;
    });
  }
  norm(value) {
    if (typeof value === "string") return this.text(value);
    if (typeof value === "number") return value > 1e12 && value < 1e14 ? "T" : value;
    if (Array.isArray(value)) return value.map((item) => this.norm(item));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.text(key), this.norm(item)]));
    return value;
  }
}

const tree = (dir) => {
  const found = {};
  if (!existsSync(dir)) return found;
  const walk = (path, rel) => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name);
      const item = rel ? rel + "/" + name : name;
      if (statSync(full).isDirectory()) walk(full, item);
      else found[item] = readFileSync(full, "utf8");
    }
  };
  walk(dir, "");
  return found;
};

/** How many arguments each call takes before the person (desktop/device-call.mjs FOR_A_PERSON). */
const ARITY = {
  "spaces.read": 1, "spaces.create": 1, "spaces.rename": 2, "spaces.remove": 1, "spaces.setProject": 2, "spaces.setPanelProject": 2,
  "spaces.newPanel": 1, "spaces.ask": 1, "spaces.movePanel": 2, "spaces.patchState": 3, "spaces.note": 2, "spaces.removeNote": 2,
  "spaces.dbQuery": 3, "spaces.dbExec": 3, "spaces.versions": 1, "spaces.rollback": 2, "spaces.exportSnapshot": 1,
  boardAct: 3, feedBrief: 0, setFeedBrief: 1,
  goalCreate: 1, goalRead: 2, goalProgressAdd: 2, goalDocSave: 2, goalNoteSave: 3, goalLetterRead: 3, goalLeads: 2, goalLeadRespond: 4,
};

/** The names of the files under a folder (not what they hold, and not the log files of a database that is open), sorted by folder. */
const fileNames = (dir) => {
  const found = [];
  const walk = (path, rel) => {
    if (!existsSync(path)) return;
    for (const name of readdirSync(path).sort()) {
      const item = rel ? rel + "/" + name : name;
      if (statSync(join(path, name)).isDirectory()) walk(join(path, name), item);
      else if (!/-(wal|shm)$/.test(name)) found.push(item);
    }
  };
  walk(dir, "");
  return found;
};

export async function runScenario(scenario) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-scenario-"));
  const names = new Names();
  names.dir = join(dir, "data");
  const aliases = new Map();
  const sent = [];
  const baseline = new Set();
  const turns = new Map();
  let team = null;
  const ws = new Workspace(join(dir, "data"), async () => ({}), () => {}, { team: () => team });
  // A message that a call sends is recorded; no model answers it.
  ws.send = (chatId, text, options) => {
    sent.push({ chat: chatId, text, options: options ?? {} });
    return Promise.resolve({});
  };
  ws.teamOf = () => team;
  const space = (person, builtin) => ws.spaces.ensure(person)[builtin].id;
  const alias = (name, id) => {
    aliases.set(name, id);
    names.name(id, name);
  };
  for (const chat of ws.state.chats) baseline.add(chat.id);
  for (const builtin of ["today", "feed", "ideas", "goals"]) alias(builtin, space("owner", builtin));
  const sub = (value) => {
    if (typeof value === "string") return value.replace(/\{([A-Za-z][A-Za-z0-9_.]*)\}/g, (all, name) => aliases.get(name) ?? all);
    if (Array.isArray(value)) return value.map(sub);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sub(item)]));
    return value;
  };
  /** `{ $repeat: [text, times] }` is a long text and `{ $join: [a, b] }` one text after another (the scenario file keeps them short). */
  const expand = (value) => {
    if (Array.isArray(value)) return value.map(expand);
    if (value && typeof value === "object") {
      if (Array.isArray(value.$repeat)) return value.$repeat[0].repeat(value.$repeat[1]);
      if (Array.isArray(value.$join)) return value.$join.map(expand).join("");
      if (typeof value.$now === "number") return Date.now() + value.$now;
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]));
    }
    return value;
  };
  const arg = (value) => sub(expand(clone(value)));

  const handlers = () => ({
    boardAct: (id, action, value, person = "owner") => {
      ws.spaces.need(ws.spaces.of(ws.board.item(id)), person, "change");
      return ws.board.act(id, action, value, person);
    },
    feedBrief: (person = "owner") => ws.board.getFeedBrief(person),
    setFeedBrief: (text, person = "owner") => ws.board.setFeedBrief(text, person),
    goalCreate: (data, person = "owner") => ws.board.createGoal(data, person),
    goalRead: (goalId, opts, person = "owner") => ws.board.readGoal(goalId, person, opts),
    goalProgressAdd: (goalId, input, person = "owner") => ws.board.addGoalProgress(goalId, input, person),
    goalDocSave: (goalId, text, person = "owner") => ws.board.updateGoalDoc(goalId, text, person),
    goalNoteSave: (goalId, relPath, text, person = "owner") => ws.board.saveGoalNote(goalId, relPath, text, person),
    goalLetterRead: (goalId, date, read = true, person = "owner") => ws.board.markGoalLetterRead(goalId, date, read, person),
    goalLeads: (botId, includeResolved = false, person = "owner") => ws.board.listGoalLeads(botId, person, { includeResolved: Boolean(includeResolved) }),
    goalLeadRespond: (botId, leadId, decision, opts, person = "owner") => ws.board.respondGoalLead(botId, leadId, decision, opts, person),
    "spaces.read": (id, person) => ws.spaces.read(id, person),
    "spaces.create": (data, person) => ws.spaces.create(data, person),
    "spaces.rename": (id, name, person) => ws.spaces.rename(id, name, person),
    "spaces.remove": async (id, person) => {
      await ws.spaces.remove(id, person);
    },
    "spaces.setProject": (id, projectId, person) => ws.spaces.setProject(id, projectId, person),
    "spaces.setPanelProject": (panelId, projectId, person) => ws.spaces.setPanelProject(panelId, projectId, person),
    "spaces.newPanel": (data, person) => ws.spaces.newPanel(data, person),
    "spaces.ask": (data, person) => ws.spaces.ask(data, person),
    "spaces.movePanel": (panelId, where, person) => ws.spaces.movePanel(panelId, where, person),
    "spaces.patchState": (panelId, patch, label, person = "owner") => ws.spaces.patchState(panelId, patch, label, person),
    "spaces.note": (panelId, text, person = "owner") => ws.spaces.note(panelId, text, person),
    "spaces.removeNote": (panelId, noteId, person = "owner") => ws.spaces.removeNote(panelId, noteId, person),
    "spaces.dbQuery": (panelId, sql, params, person = "owner") => ws.spaces.dbQuery(panelId, sql, params, person),
    "spaces.dbExec": (panelId, sql, params, person = "owner") => ws.spaces.dbExec(panelId, sql, params, person),
    "spaces.versions": (panelId, person = "owner") => ws.spaces.versions(panelId, person),
    "spaces.rollback": (panelId, versionId, person = "owner") => ws.spaces.rollback(panelId, versionId, person),
    "spaces.exportSnapshot": (panelId, person = "owner") => ws.spaces.exportSnapshot(panelId, person),
    // The link's own half, as the app gives it (runtime.mjs `spaces`).
    "link.ensure": (person) => Object.fromEntries(Object.entries(ws.spaces.ensure(person)).map(([builtin, record]) => [builtin, record.id])),
    "link.snapshot": (id, options) => (ws.spaces.all.some((record) => record.id === id) ? ws.spaces.snapshot(id, options ?? undefined) : null),
    "link.release": (member) => ws.spaces.memberRemoved(member),
    "link.part": () => ws.spaces.part(),
    "board.post": (botId, card, spaceId, opts) => ws.board.post(botId, card, spaceId, opts).id,
    "board.update": (botId, id, patch, opts) => ws.board.update(botId, id, patch, opts),
    "board.list": (botId, kind, spaceIds) => ws.board.list(botId, kind, spaceIds ? new Set(spaceIds) : undefined),
    "board.removeBot": (botId) => ws.board.removeBot(botId),
    "spaces.context": (chatId) => ws.spaces.context(ws.chat(chatId)),
  });
  const table = handlers();

  /** One look at everything a step can change, in the order the apps read it. */
  const look = () => {
    const state = ws.state;
    const chat = (c) => ({
      botId: c.botId,
      title: c.title,
      ...(c.createdBy && { createdBy: c.createdBy }),
      ...(c.spaceId && { spaceId: c.spaceId }),
      ...(c.aboutPanelId && { aboutPanelId: c.aboutPanelId }),
      ...(c.panelRoutine && { panelRoutine: c.panelRoutine }),
      ...(c.panelProject && { panelProject: c.panelProject }),
      messages: c.messages.length,
    });
    return {
      spaces: clone(state.spaces),
      panels: clone(state.panels ?? []),
      board: clone(state.board ?? []),
      feedBriefs: clone(state.feedBriefs ?? {}),
      chats: Object.fromEntries(state.chats.filter((c) => !baseline.has(c.id)).map((c) => [c.id, chat(c)])),
      sent: clone(sent),
      frames: clone(state.frames ?? []),
      // (Named by the order the frames were made in, not by their random ids, so that the list has the same order on both sides.)
      frameFiles: fileNames(join(dir, "data", "frames"))
        .map((name) => (state.frames ?? []).reduce((named, frame, index) => named.split(frame.id).join("f" + index), name))
        .sort(),
      goals: Object.fromEntries(Object.entries(tree(join(dir, "data", "goals"))).map(([path, text]) => [path, text])),
      revision: ws.board.feedBriefRevision,
    };
  };

  const perform = async (op) => {
    switch (op.op) {
      case "call": {
        const fn = table[op.name];
        if (!fn) throw new Error("no call " + op.name);
        const args = arg(op.args ?? []);
        // A paired device's call has the person after the arguments the call takes (desktop/device-call.mjs); the window names no one.
        if (op.person !== undefined) {
          while (args.length < ARITY[op.name]) args.push(undefined);
          args[ARITY[op.name]] = op.person;
        }
        return await fn(...args);
      }
      case "seed": {
        const state = ws.state;
        for (const record of arg(op.spaces ?? [])) state.spaces.push(record);
        for (const record of arg(op.panels ?? [])) state.panels.push(record);
        for (const record of arg(op.board ?? [])) state.board.push(record);
        for (const record of arg(op.chats ?? [])) state.chats.push({ messages: [], ...record });
        for (const [key, value] of Object.entries(arg(op.set ?? {}))) state[key] = value;
        return undefined;
      }
      case "team":
        team = arg(op.team);
        return undefined;
      case "ensure": {
        const made = ws.spaces.ensure(op.person);
        for (const [builtin, record] of Object.entries(made)) alias(op.person + "." + builtin, record.id);
        return undefined;
      }
      case "chat": {
        const id = ws.createChat(op.bot, op.title ?? "New chat", undefined, op.createdBy);
        return id;
      }
      case "panel": {
        // A panel as `Panels.write` leaves it (panels.mjs), without the checks of what a bot sends: the spaces are what is tested here.
        const a = arg(op.args);
        const spaceId = a.space ?? aliases.get("today");
        const space = ws.spaces.get(spaceId);
        const id = randomUUID();
        const blocks = (a.blocks ?? []).map((block) =>
          block.type === "html"
            ? {
                type: "html",
                height: 320,
                ...(block.sqlite === true ? { sqlite: true } : {}),
                frame: ws.frames.create("panel:" + id, op.bot, { html: block.html, json: block.data === undefined ? "null" : JSON.stringify(block.data) }, { versioned: true, sqlite: block.sqlite === true || a.sqlite === true, title: a.title, revision: 1 }),
              }
            : block,
        );
        const now = Date.now();
        ws.state.panels.push({
          id,
          key: a.key,
          botId: op.bot,
          chatId: aliases.get(op.chat),
          spaceId,
          ...(op.createdBy && { createdBy: op.createdBy }),
          size: "wide",
          hidden: false,
          revision: 1,
          routine: null,
          title: a.title,
          blocks,
          ...(blocks.some((block) => block.type === "html") && { frameRev: 1 }),
          updatedAt: now,
          ...(a.state !== undefined && { state: a.state, stateRev: 1 }),
          ...(a.asks?.length && { asks: a.asks }),
        });
        ws.spaces.touch(spaceId, now);
        if (op.as) alias(op.as, id);
        return { key: a.key, revision: 1, title: a.title, space: space.name };
      }
      case "panelUpdate": {
        // A new build of a panel's page (panels.mjs `storeFrames`): the same frame, a new version.
        const panel = ws.state.panels.find((item) => item.id === aliases.get(op.panel));
        const block = panel.blocks.find((item) => item.type === "html");
        ws.frames.update(block.frame, { html: arg(op.html), json: JSON.stringify(arg(op.data)) }, { sqlite: op.sqlite === true, title: op.title, revision: panel.revision + 1, previousTitle: panel.title, previousRevision: panel.revision });
        Object.assign(panel, { title: op.title, revision: panel.revision + 1, frameRev: (panel.frameRev ?? 0) + 1, updatedAt: Date.now() });
        ws.spaces.touch(panel.spaceId);
        return undefined;
      }
      case "file": {
        // A file in the data folder, as another part of the host leaves it (a goal lead of the upkeep, for one).
        const path = join(dir, "data", arg(op.path));
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, arg(op.text));
        return undefined;
      }
      case "message": {
        const chat = ws.chat(aliases.get(op.chat));
        chat.messages.push({ role: op.role ?? "user", text: op.text, time: Date.now(), ...(op.author && { author: op.author }) });
        return undefined;
      }
      case "migrate":
        (await import(pathToFileURL(join(root, "desktop/spaces.mjs")).href)).migrateSpaces(ws.state);
        return undefined;
      case "turn": {
        const chatId = aliases.get(op.chat);
        const active = { stopped: false, ...(op.active ? arg(op.active) : {}) };
        ws.active.set(chatId, active);
        // The run is in the workspace's runs, as a turn's is: the cards it shows are kept with it.
        const run = { id: "r-" + op.as, chatId, botId: op.bot, time: Date.now(), status: "Working", ...(op.run ? arg(op.run) : {}) };
        ws.state.runs.push(run);
        turns.set(op.as, { active, tools: Object.fromEntries(ws.board.tools(ws.bot(op.bot), ws.chat(chatId), run, active).map((tool) => [tool.name, tool])), chatId });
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
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      }
      case "look":
        return undefined;
      default:
        throw new Error("no op " + op.op);
    }
  };

  const steps = [];
  for (const op of scenario.steps) {
    const step = { s: op.op + (op.name ? " " + op.name : "") + (op.note ? " (" + op.note + ")" : "") };
    let answer;
    try {
      answer = await perform(op);
      // The next note is a newer one on every system: notes are listed by their files' times, and Linux keeps those in ticks.
      if (op.name === "goalNoteSave") await new Promise((done) => setTimeout(done, 20));
    } catch (error) {
      step.error = names.text(String(error?.message ?? error));
    }
    if (answer !== undefined && answer !== null && !step.error) {
      if (op.as && typeof answer === "string") alias(op.as, answer);
      else if (op.as && answer && typeof answer === "object" && typeof answer.id === "string") alias(op.as, answer.id);
      else if (op.as && answer && typeof answer === "object" && typeof answer.chatId === "string") alias(op.as, answer.chatId);
      step.answer = names.norm(clone(answer));
    }
    if (op.op === "look" || op.look) step.look = names.norm(look());
    steps.push(step);
  }
  const final = names.norm(look());
  try {
    await ws.close?.();
  } catch {}
  rmSync(dir, { recursive: true, force: true });
  return { name: scenario.name, steps, final };
}
