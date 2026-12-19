// Standalone hooks ("hooks-v1"): a person's own lifecycle hooks, saved on this computer with no
// plugin around them. Each one is a shell command for one event of a chat (the plugin events of
// desktop/plugin-reading.mjs), optionally only for some tools or files, for some bots or all of
// them (bots added later included). They run through the plugins' hook contract: the same input,
// the same reading of the answer (plugin-runtime.mjs parseHookOutput), the same harness entry
// points, and they are combined with a turn's plugin hooks so each hook runs once (combineHooks).
//
// What differs from a plugin's hook: the person wrote the command, so it runs with their PATH and
// home folder in the chat's folder, but never with Botkins' own environment (keys, tokens, the
// socket). Each run is kept in a short history with a redacted reason when it failed. Nothing
// here runs a hook except a chat event or the person's Test.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EVENTS, LIMITS } from "./plugin-reading.mjs";
import { mergeHookOutput, MIN_SECRET_LENGTH, newStops, parseHookOutput, runHookProcess, STOP_BLOCKS, TURN_STOP_BLOCKS } from "./plugin-runtime.mjs";
import { shownText } from "./shown-text.mjs";

/** Says that this computer keeps standalone hooks (the `hooks.*` calls). */
export const HOOKS_CAPABILITY = "hooks-v1";
/** The Link calls, by their wire names. */
export const HOOK_METHODS = ["hooks.list", "hooks.create", "hooks.update", "hooks.setEnabled", "hooks.remove", "hooks.test", "hooks.runs"];
/** Every event a hook can be for, in the order a turn meets them. */
export const HOOK_EVENTS = Object.keys(EVENTS);
/** The events that are about one tool call: only these take tool and file conditions. */
export const TOOL_EVENTS = new Set(["preToolUse", "postToolUse", "postToolUseFailure"]);
/** Other spellings of an event that people paste from Claude Code or Copilot. */
const ALIASES = { userpromptsubmit: "userPromptSubmitted", stop: "agentStop", posttoolusefailure: "postToolUseFailure" };
export const HOOK_LIMITS = { name: 80, description: 300, command: LIMITS.hookCommand, patterns: 20, pattern: 200, bots: 200, hooks: 200 };
/** Runs kept for each hook. */
export const HOOK_RUNS_KEPT = 50;
const ERROR_KEPT = 1_000;
/**
 * The end of an error, redacted before it is cut. Where it is cut (or where the runner cut the
 * hook's error output), the partial first line is dropped: a secret cut in two no longer matches.
 */
const cutEnd = (text, max = ERROR_KEPT, cut = false) => {
  let out = typeof text === "string" ? text : "";
  if (out.length > max) {
    out = out.slice(-max);
    cut = true;
  }
  if (cut) out = out.includes("\n") ? out.slice(out.indexOf("\n") + 1) : "";
  return out;
};
const DEFAULT_TIMEOUT = 10;

const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const plain = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const words = (value, max, what) => {
  if (typeof value !== "string" || /[\0\r\n]/.test(value) || !value.trim() || value.trim().length > max) throw new Error(what);
  return value.trim();
};

/** The event as Botkins names it, from any of its spellings, or null. */
export function hookEvent(value) {
  const key = String(value ?? "").trim().toLowerCase();
  return HOOK_EVENTS.find((event) => event.toLowerCase() === key) ?? ALIASES[key] ?? null;
}

function patterns(list, what) {
  if (list === undefined || list === null) return undefined;
  if (!Array.isArray(list) || list.length > HOOK_LIMITS.patterns) throw new Error("Give up to " + HOOK_LIMITS.patterns + " " + what + ".");
  const out = [...new Set(list.map((item) => words(item, HOOK_LIMITS.pattern, "Each of the " + what + " is one line of up to " + HOOK_LIMITS.pattern + " characters.")))];
  return out.length ? out : undefined;
}

/**
 * A hook as it is saved, from what a person, a bot or the command line gave. Throws a sentence
 * that says what to fix. `before` is the saved hook an edit starts from.
 */
export function normalizeHook(input, before = {}) {
  if (!plain(input)) throw new Error("Check the hook.");
  const given = { ...before, ...input };
  const name = words(given.name, HOOK_LIMITS.name, "Give the hook a name of up to " + HOOK_LIMITS.name + " characters.");
  const event = hookEvent(given.event);
  if (!event) throw new Error("Choose the hook's event: " + HOOK_EVENTS.join(", ") + ".");
  const command = given.command;
  if (typeof command !== "string" || !command.trim() || command.includes("\0") || command.length > HOOK_LIMITS.command) {
    throw new Error("Give the hook a command of up to " + HOOK_LIMITS.command + " characters.");
  }
  // What a person reviews is what runs: no direction overrides, zero-width or other hidden characters.
  if (HIDDEN.test(command.replace(/[\t\n]/g, ""))) throw new Error("The hook's command has hidden characters. Remove them, then save it again.");
  let conditions;
  if (given.conditions !== undefined && given.conditions !== null) {
    if (!plain(given.conditions) || Object.keys(given.conditions).some((key) => key !== "tools" && key !== "files")) throw new Error("Conditions are tools and files.");
    const tools = patterns(given.conditions.tools, "tool names");
    const files = patterns(given.conditions.files, "file patterns");
    if ((tools || files) && !TOOL_EVENTS.has(event)) throw new Error("Tool and file conditions only apply to tool events (preToolUse, postToolUse, postToolUseFailure).");
    if (tools || files) conditions = { ...(tools && { tools }), ...(files && { files }) };
  }
  let bots = given.bots ?? "all";
  if (bots !== "all") {
    if (!Array.isArray(bots) || !bots.length || bots.length > HOOK_LIMITS.bots || !bots.every((id) => typeof id === "string" && id && id.length <= 200)) {
      throw new Error("Choose which bot runs the hook, or all bots.");
    }
    bots = [...new Set(bots)];
  }
  const seconds = Number(given.timeoutSec ?? DEFAULT_TIMEOUT);
  const timeoutSec = Math.max(0.25, Math.min(30, Number.isFinite(seconds) ? seconds : DEFAULT_TIMEOUT));
  const description = given.description == null || given.description === "" ? undefined : words(given.description, HOOK_LIMITS.description, "Keep the description to one line of up to " + HOOK_LIMITS.description + " characters.");
  return { name, ...(description && { description }), event, command, ...(conditions && { conditions }), bots, timeoutSec };
}

/** What a person agreed to run: a rename or a change of bots is not a new revision; a new command, event, condition or time limit is. */
export function hookRevision(hook) {
  return createHash("sha256").update(JSON.stringify([hook.event, hook.command, hook.conditions ?? null, hook.timeoutSec])).digest("hex");
}

const FILE_KEYS = ["path", "filePath", "file_path", "file", "filename", "target_file", "notebook_path"];
/** The files a tool call names: its path arguments and the files of a patch. */
export function filesOf(args) {
  const out = new Set();
  // Some harnesses (the Copilot SDK) hand a tool's arguments over as JSON text.
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return [];
    }
  }
  if (!plain(args)) return [];
  for (const key of FILE_KEYS) if (typeof args[key] === "string" && args[key]) out.add(args[key]);
  for (const key of ["paths", "files"]) if (Array.isArray(args[key])) for (const item of args[key]) if (typeof item === "string" && item) out.add(item);
  for (const key of ["patchText", "patch", "input"]) {
    if (typeof args[key] !== "string") continue;
    for (const match of args[key].matchAll(/^\*\*\* (?:(?:Update|Add|Delete) File|Move to): (.+)$/gm)) out.add(match[1].trim());
  }
  return [...out];
}

/** A glob as a regular expression: `*` stays in one folder, `**` crosses folders, `?` is one character. */
function globRegex(glob, { anywhere }) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        out += "(?:.*/)?";
      } else out += ".*";
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + (anywhere ? "(?:.*/)?" : "") + out + "$", "i");
}
const fileMatch = (pattern, path) => {
  const file = path.replace(/\\/g, "/");
  // A pattern without a folder matches the file's name in any folder, as .gitignore reads it.
  if (!pattern.includes("/")) return globRegex(pattern, { anywhere: false }).test(file.split("/").pop());
  return globRegex(pattern.replace(/^\.\//, ""), { anywhere: true }).test(file);
};
const toolMatch = (pattern, name) => globRegex(pattern, { anywhere: false }).test(String(name ?? ""));

/** Whether a hook's conditions hold for one event's input. A hook with no conditions always runs. */
export function matches(hook, input) {
  const conditions = hook.conditions;
  if (!conditions) return true;
  if (!TOOL_EVENTS.has(hook.event)) return false;
  if (conditions.tools && !conditions.tools.some((pattern) => toolMatch(pattern, input?.toolName))) return false;
  if (conditions.files) {
    const files = filesOf(input?.toolArgs);
    if (!files.some((file) => conditions.files.some((pattern) => fileMatch(pattern, file)))) return false;
  }
  return true;
}

/** The next hook's input: what an earlier hook changed (prompt, arguments, result, reply) passed along. */
function carried(input, out) {
  if (!out) return input;
  let next = input;
  if (typeof out.modifiedPrompt === "string") next = { ...next, prompt: out.modifiedPrompt };
  if (plain(out.modifiedArgs)) next = { ...next, toolArgs: out.modifiedArgs, ...(Object.hasOwn(next, "arguments") && { arguments: out.modifiedArgs }) };
  if (typeof out.modifiedResult === "string") next = { ...next, toolResult: { ...(plain(next.toolResult) ? next.toolResult : {}), textResultForLlm: out.modifiedResult } };
  else if (plain(out.modifiedResult)) next = { ...next, toolResult: { ...(plain(next.toolResult) ? next.toolResult : {}), ...out.modifiedResult } };
  if (typeof out.modifiedResponse === "string") next = { ...next, response: out.modifiedResponse };
  return next;
}

/**
 * One turn's hooks from two sources (a plugin session's and the standalone ones), each run once
 * per event: the plugins' first, then the standalone ones, with what the first changed passed on.
 */
export function combineHooks(first, second) {
  if (!first?.handlers || !Object.keys(first.handlers).length) return second?.handlers ? second : first;
  if (!second?.handlers || !Object.keys(second.handlers).length) return first;
  const handlers = { ...first.handlers };
  for (const [name, handler] of Object.entries(second.handlers)) {
    const earlier = first.handlers[name];
    if (!earlier) {
      handlers[name] = handler;
      continue;
    }
    handlers[name] = async (input = {}, invocation) => {
      const a = (await earlier(input, invocation)) ?? undefined;
      // A denied call is denied: the standalone hooks don't run for a call that won't happen.
      if (a?.permissionDecision === "deny") return a;
      const next = carried(input, a);
      const b = (await handler(next, invocation)) ?? undefined;
      const merged = mergeHookOutput("", mergeHookOutput("", {}, a), b);
      return Object.keys(merged).length ? merged : undefined;
    };
  }
  return { ...first, handlers };
}

/**
 * A plugin session's hooks that stop answering once `authorized()` is false (a plugin switched off,
 * removed, taken from the bot or updated while the turn ran). Applied before combineHooks, so this
 * gates the plugins' handlers and never the person's standalone hooks.
 */
export function authorizedHooks(hooks, authorized) {
  if (!hooks?.handlers || typeof authorized !== "function") return hooks;
  const handlers = {};
  for (const [name, handler] of Object.entries(hooks.handlers)) handlers[name] = (...args) => (authorized() ? handler(...args) : undefined);
  return { ...hooks, handlers };
}

/** What each event's Test sends, shaped as a real event of that kind. */
function sampleInput(event, folder) {
  const base = { sessionId: "hook-test", timestamp: new Date().toISOString(), workingDirectory: folder, chatId: "hook-test", botId: "hook-test", botkinsTest: true };
  const tool = { toolCallId: "test-call", toolName: "edit", toolArgs: { path: "example.ts", oldString: "a", newString: "b" } };
  switch (event) {
    case "sessionStart": return { ...base, source: "new", initialPrompt: "Hello" };
    case "userPromptSubmitted": return { ...base, prompt: "Hello" };
    case "preToolUse": return { ...base, ...tool };
    case "postToolUse": return { ...base, ...tool, toolResult: { textResultForLlm: "Edited example.ts", resultType: "success" } };
    case "postToolUseFailure": return { ...base, ...tool, error: "The file was not found." };
    case "agentStop": return { ...base, stopReason: "end_turn", stopHookActive: false };
    case "subagentStart": return { ...base, agentId: "test-agent", agentType: "botkins-subagent", agentDisplayName: "Test" };
    case "subagentStop": return { ...base, agentId: "test-agent", agentType: "botkins-subagent", stopReason: "end_turn", stopHookActive: false, response: "Done." };
    case "sessionEnd": return { ...base, reason: "complete" };
    default: return { ...base, error: "The model request failed.", errorContext: "model_call", recoverable: true };
  }
}

/** The environment a person's hook gets: what a program needs to find tools and a home, and Botkins' words for the event. Never Botkins' own keys. */
const PASSED = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "SystemRoot", "COMSPEC", "ComSpec", "PATHEXT", "WINDIR"];
// Where Botkins is, so a hook's `botkins chat` reaches this app and not another one, as for a script command
// (script-commands.mjs KEEP_BOTKINS). Not a key: what the command line may do is the socket's own rule.
const WHERE = ["BOTKINS_SOCKET", "BOTKINS_DATA_DIR"];
function environment(values) {
  const env = {};
  for (const name of [...PASSED, ...WHERE]) if (typeof process.env[name] === "string") env[name] = process.env[name];
  return { ...env, PYTHONDONTWRITEBYTECODE: "1", ...values };
}

function summary(event, parsed) {
  if (!parsed) return undefined;
  const said = [];
  if (parsed.permissionDecision === "deny") said.push("denied the call");
  if (parsed.permissionDecision === "ask") said.push("asked the person");
  if (parsed.modifiedArgs) said.push("changed the arguments");
  if (parsed.modifiedPrompt) said.push("changed the message");
  if (parsed.modifiedResult) said.push("changed the result");
  if (parsed.decision === "block") said.push(event === "agentStop" ? "kept the turn going" : "blocked the message");
  if (parsed.additionalContext) said.push("added context");
  if (parsed.modifiedResponse) said.push("changed the reply");
  return said.length ? said.join(", ") : undefined;
}

export class Hooks {
  constructor(ws) {
    this.ws = ws;
    this.file = join(ws.dir, "hooks.json");
    this.runsFile = join(ws.dir, "hook-runs.jsonl");
    this.run = runHookProcess;
    this.generation = 0;
    // Changes with every save and every run, so an open Hooks page reads its list and history again.
    this.revision = 0;
    // While a hook runs: its token (BOTKINS_HOOK_CHAIN in its environment) → the hooks whose work led to it.
    // A message a hook sends with that token starts a turn that carries the chain (Workspace.submit `hookChain`).
    this.chains = new Map();
    this.records = [];
    try {
      const saved = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : [];
      if (Array.isArray(saved)) this.records = saved.filter((row) => plain(row) && typeof row.id === "string" && typeof row.command === "string");
    } catch {
      this.records = [];
    }
    this.history = new Map();
    this.loadRuns();
  }

  loadRuns() {
    if (!existsSync(this.runsFile)) return;
    let lines = 0;
    try {
      for (const line of readFileSync(this.runsFile, "utf8").split("\n")) {
        if (!line) continue;
        lines++;
        try {
          const run = JSON.parse(line);
          if (plain(run) && typeof run.hookId === "string") this.keep(run);
        } catch {}
      }
    } catch {
      return;
    }
    if (lines > HOOK_RUNS_KEPT * Math.max(1, this.history.size) * 2) this.flush();
  }

  keep(run) {
    const list = this.history.get(run.hookId) ?? [];
    list.push(run);
    if (list.length > HOOK_RUNS_KEPT) list.splice(0, list.length - HOOK_RUNS_KEPT);
    this.history.set(run.hookId, list);
  }

  /** Writes the history again with only the kept runs of hooks that still exist. */
  flush() {
    const ids = new Set(this.records.map((row) => row.id));
    const lines = [];
    for (const [id, list] of this.history) {
      if (!ids.has(id)) {
        this.history.delete(id);
        continue;
      }
      for (const run of list) lines.push(JSON.stringify(run));
    }
    this.write(this.runsFile, lines.length ? lines.join("\n") + "\n" : "");
  }

  write(file, text) {
    mkdirSync(this.ws.dir, { recursive: true });
    const temp = file + ".tmp-" + process.pid + "-" + randomUUID().slice(0, 8);
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, file);
  }

  save() {
    this.write(this.file, JSON.stringify(this.records, null, 2) + "\n");
    this.generation++;
    this.revision++;
    this.ws.notify?.();
  }

  find(id) {
    const row = this.records.find((r) => r.id === id);
    if (!row) throw new Error("That hook can't be found.");
    return row;
  }

  view(row) {
    const runs = this.history.get(row.id) ?? [];
    const last = runs.at(-1);
    return { ...row, runCount: runs.length, ...(last && { lastRun: last }) };
  }

  list() {
    return this.records.map((row) => this.view(row));
  }

  get(id) {
    return this.view(this.find(id));
  }

  /** Adds a hook. `source` says where it came from (a Marketplace listing), `by` who made it. */
  create(input, { by, source } = {}) {
    if (this.records.length >= HOOK_LIMITS.hooks) throw new Error("This computer has " + HOOK_LIMITS.hooks + " hooks. Remove one first.");
    const hook = normalizeHook(input);
    const now = Date.now();
    const row = { id: "hook_" + randomUUID().replace(/-/g, "").slice(0, 16), ...hook, enabled: input.enabled !== false, revision: hookRevision(hook), created: now, updated: now, ...(by && { by }), ...(plain(source) && { source }) };
    this.records.push(row);
    this.save();
    return this.view(row);
  }

  update(id, patch) {
    const row = this.find(id);
    const { id: _id, revision: _revision, created: _created, source: _source, by: _by, enabled, ...rest } = plain(patch) ? patch : {};
    const hook = normalizeHook(rest, { name: row.name, description: row.description, event: row.event, command: row.command, conditions: row.conditions, bots: row.bots, timeoutSec: row.timeoutSec });
    if (rest.description === null || rest.description === "") delete row.description;
    if (rest.conditions === null) delete row.conditions;
    Object.assign(row, hook, { revision: hookRevision(hook), updated: Date.now() });
    if (!hook.conditions) delete row.conditions;
    if (!hook.description) delete row.description;
    if (typeof enabled === "boolean") row.enabled = enabled;
    this.save();
    return this.view(row);
  }

  setEnabled(id, enabled) {
    const row = this.find(id);
    row.enabled = enabled === true;
    row.updated = Date.now();
    this.save();
    return this.view(row);
  }

  remove(id) {
    const row = this.find(id);
    this.records = this.records.filter((r) => r !== row);
    this.history.delete(id);
    this.save();
    this.flush();
    rmSync(join(this.ws.dir, ".botkins-hook-data", id.replace(/[^\w-]/g, "_")), { recursive: true, force: true });
    return { removed: id };
  }

  /** A hook's own folder for its state, kept across runs and edits and removed with the hook. */
  dataDir(id) {
    const dir = join(this.ws.dir, ".botkins-hook-data", id.replace(/[^\w-]/g, "_"));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  scoped(row, botId) {
    return row.bots === "all" || (Array.isArray(row.bots) && row.bots.includes(botId));
  }

  /** The hooks that run for this bot now, in the order they were added. */
  forBot(botId) {
    return this.records.filter((row) => row.enabled !== false && this.scoped(row, botId));
  }

  runs(id, limit = HOOK_RUNS_KEPT) {
    this.find(id);
    const list = this.history.get(id) ?? [];
    return { runs: list.slice(-Math.max(1, Math.min(HOOK_RUNS_KEPT, Number(limit) || HOOK_RUNS_KEPT))).reverse() };
  }

  secrets() {
    try {
      const list = this.ws.activeSecrets?.() ?? [];
      return [...new Set(list.filter((value) => typeof value === "string" && value.length >= MIN_SECRET_LENGTH))].sort((a, b) => b.length - a.length);
    } catch {
      return null;
    }
  }

  redact(text, secrets) {
    if (typeof text !== "string" || !text) return text;
    if (secrets === null) return "[withheld: secrets could not be checked]";
    let out = text;
    for (const secret of secrets) out = out.split(secret).join("[redacted]");
    return out;
  }

  record(run) {
    // A run of skipped attempts in a row (a loop held back) is one record that counts them, not one line each.
    const last = this.history.get(run.hookId)?.at(-1);
    if (run.outcome === "skipped" && last?.outcome === "skipped" && last.note === run.note && last.chatId === run.chatId) {
      last.repeats = (last.repeats ?? 1) + 1;
      last.started = run.started;
      this.revision++;
      this.dirty = true;
      return;
    }
    // A run that ends after its hook was removed leaves no history behind.
    if (!this.records.some((row) => row.id === run.hookId)) return;
    this.keep(run);
    try {
      appendFileSync(this.runsFile, JSON.stringify(run) + "\n", { mode: 0o600 });
      // The file is written again with only the kept runs once it holds twice as many lines: it stays bounded.
      this.appended = (this.appended ?? 0) + 1;
      if (this.dirty || this.appended >= HOOK_RUNS_KEPT * Math.max(1, this.records.length)) {
        this.appended = 0;
        this.dirty = false;
        this.flush();
      }
    } catch {}
    this.revision++;
    this.ws.notify?.();
  }

  /** Runs one hook for one event and keeps the run. Resolves with what the hook answered (parsed), or null. */
  /** The hooks whose run holds this token now (with the ones that led to that run), or undefined. */
  chainOf(token) {
    return typeof token === "string" ? this.chains.get(token) : undefined;
  }

  async runOne(row, event, input, { chatId = "", botId = "", trigger = "event", folder, chain = [] } = {}) {
    const started = Date.now();
    const base = { id: randomUUID(), hookId: row.id, revision: row.revision, event, trigger, started, ...(chatId && { chatId }), ...(botId && { botId }), ...(typeof input?.toolName === "string" && { toolName: input.toolName.slice(0, 200) }) };
    // A guard before a tool call that Botkins held back (not the hook's own failure) denies the call:
    // a skipped "block edits to .env" must not let the edit through.
    const held = (note) => (event === "preToolUse" ? { permissionDecision: "deny", permissionDecisionReason: "The hook " + shownText(row.name).slice(0, 80) + " couldn't run: " + note } : null);
    // No volume limit: a hook runs for every event. It only doesn't run for a turn that its own run
    // started (it sent the message with its BOTKINS_HOOK_CHAIN): that would be a loop, by cause.
    if (chain.includes(row.id)) {
      const note = "This turn was started by this hook's own message, so it didn't run again.";
      this.record({ ...base, outcome: "skipped", ms: 0, note });
      return held(note);
    }
    const token = randomUUID();
    this.chains.set(token, [...chain, row.id]);
    const secrets = this.secrets();
    const data = this.dataDir(row.id);
    const cwd = typeof folder === "string" && folder && existsSync(folder) && statSync(folder).isDirectory() ? folder : data;
    let result;
    try {
      result = await this.run(row.command, input, {
        cwd,
        ...(secrets && secrets.length && { redact: (text) => this.redact(text, secrets), redactOverlap: secrets[0].length }),
        timeoutMs: Math.round(row.timeoutSec * 1000),
        env: environment({ HOOK_DATA: data, BOTKINS_HOOK_ID: row.id, BOTKINS_HOOK_EVENT: event, BOTKINS_CHAT_ID: chatId, BOTKINS_BOT_ID: botId, BOTKINS_HOOK_CHAIN: token }),
      });
    } catch (error) {
      result = { output: null, code: null, error: String(error?.message ?? error), ms: Date.now() - started, stderr: "" };
    } finally {
      this.chains.delete(token);
    }
    const parsed = secrets === null ? null : parseHookOutput(result?.output ?? "", event, secrets);
    const printed = typeof result?.output === "string" && result.output.trim();
    const outcome = result?.timedOut ? "timedOut" : result?.error ? "error" : result?.output == null ? "failed" : "ok";
    const error = outcome === "ok" ? undefined : cutEnd(this.redact(String(result?.error || result?.stderr || (outcome === "timedOut" ? "" : "The command ended with code " + result?.code + ".")).trim(), secrets), ERROR_KEPT, !result?.error && !!result?.stderr && result?.stderrCut === true);
    // Without the secrets to check, the answer is not read; a guard before a tool call then denies.
    if (outcome === "ok" && secrets === null) {
      this.record({ ...base, outcome: "skipped", ms: Number.isFinite(result?.ms) ? result.ms : Date.now() - started, note: "Botkins couldn't check the answer for secrets, so it was not used." });
      return held("its answer couldn't be checked for secrets.");
    }
    const said = summary(event, parsed);
    this.record({
      ...base,
      outcome,
      ms: Number.isFinite(result?.ms) ? result.ms : Date.now() - started,
      ...(result?.code != null && { code: result.code }),
      ...(error && { error }),
      ...(outcome === "timedOut" && { note: "Stopped after " + row.timeoutSec + " seconds." }),
      ...(outcome === "ok" && printed && !parsed && { note: "The hook printed no JSON object, so its output was ignored." }),
      ...(said && { result: said }),
    });
    return outcome === "ok" ? parsed : null;
  }

  /**
   * One turn's standalone hooks for a bot in a chat, as plugin hook handlers, or undefined when
   * none run. Each call checks the saved hook again: one switched off, removed, taken from this
   * bot or changed since the session opened doesn't run.
   */
  session(bot, chat, run) {
    const botId = String(bot?.id ?? "");
    // The hooks whose own messages started this turn (`run.hookChain`): they don't run in it.
    const chain = Array.isArray(run?.hookChain) ? run.hookChain.filter((id) => typeof id === "string") : [];
    const chatId = String(chat?.id ?? "");
    const held = this.forBot(botId).map((row) => ({ id: row.id, revision: row.revision, event: row.event }));
    if (!held.length) return undefined;
    const stops = this.ws.plugins?.stopsFor?.(chatId) ?? newStops();
    const handlers = {};
    for (const event of HOOK_EVENTS) {
      const mine = held.filter((h) => h.event === event);
      if (!mine.length) continue;
      handlers[EVENTS[event]] = async (input = {}) => {
        let combined = {};
        let current = { ...(plain(input) ? input : {}), ...(chatId && !Object.hasOwn(input ?? {}, "chatId") && { chatId }), ...(botId && !Object.hasOwn(input ?? {}, "botId") && { botId }) };
        for (const h of mine) {
          const row = this.records.find((r) => r.id === h.id);
          if (!row || row.enabled === false || row.revision !== h.revision || !this.scoped(row, botId) || !matches(row, current)) continue;
          let parsed = await this.runOne(row, event, current, { chatId, botId, folder: current.workingDirectory, chain });
          if (event === "agentStop" && parsed?.decision === "block") parsed = this.limitStop(row, stops, input, parsed, chatId, combined.decision === "block");
          combined = mergeHookOutput(event, combined, parsed);
          if (parsed?.permissionDecision === "deny") break;
          current = carried(current, parsed);
        }
        return Object.keys(combined).length ? combined : undefined;
      };
    }
    return { handlers, ids: held.map(({ id, revision }) => ({ id, revision })) };
  }

  /** The plugins' limit on a hook that keeps a turn going (plugin-runtime.mjs STOP_BLOCKS), shared with them for the turn. */
  limitStop(row, stops, input, parsed, chatId, counted = false) {
    const key = "hook:" + row.id;
    if (!stops.plugins.has(key)) stops.plugins.set(key, { blocks: 0, told: false });
    const own = stops.plugins.get(key);
    if (input?.stopHookActive === false) Object.assign(own, { blocks: 0, told: false });
    const { decision: _decision, reason: _reason, ...rest } = parsed;
    if (own.blocks >= STOP_BLOCKS) {
      if (!own.told) this.ws.pluginNote?.(chatId, "The hook " + shownText(row.name).slice(0, 80) + " kept this turn going " + STOP_BLOCKS + " times. Botkins did not let it do that again.");
      own.told = true;
      return rest;
    }
    if (stops.total >= TURN_STOP_BLOCKS) {
      if (!stops.toldTotal) this.ws.pluginNote?.(chatId, "Hooks kept this turn going " + TURN_STOP_BLOCKS + " times. Botkins did not let them do that again.");
      stops.toldTotal = true;
      return rest;
    }
    own.blocks++;
    // One end of a turn that hooks keep going is one continuation, however many of them said so.
    if (!counted) stops.total++;
    return parsed;
  }

  /** The person's Test: the hook's command with a sample event of its kind, in its own data folder. Nothing goes to a chat. */
  async test(id, sample) {
    const row = this.find(id);
    const input = { ...sampleInput(row.event, this.dataDir(row.id)), ...(plain(sample) ? sample : {}), botkinsTest: true };
    const parsed = await this.runOne(row, row.event, input, { trigger: "test" });
    const run = this.history.get(row.id)?.at(-1);
    return { outcome: run?.outcome ?? "failed", ms: run?.ms ?? 0, ...(parsed && { result: parsed }), ...(run?.error && { error: run.error }), ...(run?.note && { note: run.note }), ...(run?.code != null && { code: run.code }) };
  }
}

/** The Link and window calls (`hooks.*`) over a workspace's hooks. */
export function hookHandlers(hooks) {
  return {
    "hooks.list": () => ({ hooks: hooks.list(), events: HOOK_EVENTS }),
    "hooks.create": (input) => hooks.create(input, { by: "owner" }),
    "hooks.update": (id, patch) => hooks.update(id, patch),
    "hooks.setEnabled": (id, enabled) => hooks.setEnabled(id, enabled),
    "hooks.remove": (id) => hooks.remove(id),
    "hooks.test": (id) => hooks.test(id),
    "hooks.runs": (id, limit) => hooks.runs(id, limit),
  };
}
