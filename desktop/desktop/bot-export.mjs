// A bot as a portable file (`botkins bots export` and `botkins bots import-file`).
//
// The file is an envelope around a normal bot template file (desktop/templates.mjs): the template
// carries the name, role, about text, instructions, look and bundled skills, checked by the same
// validators as a shared template. `agent` adds what a template leaves out: the model choice, the
// profile files, the tool settings, references to marketplace skills, the names of the MCP servers
// and projects the bot uses and, when asked for, its memory and routines.
//
// Built by allowlist: a field is copied only when it is named here. Nothing from the vault, no
// credential id, connection id, chat, device or pairing record is read for the file. A last pass
// removes absolute paths of this computer and text shaped like a key or token, and refuses the
// export when a value kept in the vault still appears in it.
//
// Import makes a new bot and never changes one that exists. Routines come in paused.
import { homedir } from "node:os";
import { parseTemplateFile, templateFile } from "./templates.mjs";
import { bubbleColorField } from "./agents.mjs";
import { textField } from "./panels.mjs";
import { profileFiles, readProfile, writeProfile } from "./bot-profile-files.mjs";
import { cadenceField, MAX_ROUTINES_PER_BOT, scriptField, zoneField } from "./routines.mjs";
import { botVoiceField } from "./link/voice.mjs";
import { GOAL_CATEGORIES } from "./board.mjs";
import { isPreciseLocationText, stripPreciseLocationLines } from "./continuity-guard.mjs";

export const AGENT_FORMAT = "botkins.agent-bundle";
/** The schema version this Botkins writes. A reader takes this version and older ones. */
export const AGENT_VERSION = 1;
export const AGENT_EXTENSION = ".botkins-agent.json";
const MAX_FILE = 2 * 1024 * 1024;
const MAX_ROUTINES = MAX_ROUTINES_PER_BOT;
const MAX_LIST = 200;
const SETTINGS = ["always", "deferred", "off"];
const FAST = ["off", "fast", "ultrafast"];
const PROFILE_MAX = 64 * 1024;
const MEMORY_MAX = 24000;

const PATH_MARK = "<path removed>";
const SECRET_MARK = "<secret removed>";
// Absolute paths that name a place on a computer: home folders, service folders, a Windows profile.
// A path starts a word: "https://example.com/home/page" is a web address, not a folder.
const HOST_PATH = /(?<![\w.:/~-])(?:~\/|\/(?:opt|srv|home|Users|root|var\/lib|private\/var|mnt|Volumes)(?=[/\s"'`<>)\]},;:]|$)|[A-Za-z]:\\(?:Users|ProgramData)\\)[^\s"'`<>)\]}]*/g;
// Text shaped like a key or token from a well-known service, a private key, or an Authorization value.
const SECRET_SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|rk|pk)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const plain = (value) => !!value && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const fields = (value, allowed, label) => {
  if (!plain(value)) throw new Error(label + " must be an object.");
  const extra = Object.keys(value).find((key) => !allowed.includes(key));
  if (extra) throw new Error(label + " has an unknown field: " + extra + ".");
};
const strings = (value, label, max = MAX_LIST, each = 200) => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > max || value.some((item) => typeof item !== "string" || !item.trim() || item.length > each)) throw new Error(label + " must be a list of up to " + max + " names.");
  return [...new Set(value.map((item) => item.trim()))];
};
const longText = (value, max, label) => {
  if (typeof value !== "string" || value.length > max) throw new Error(label + " must be text of up to " + max + " characters.");
  return value;
};

/** A file name from a bot's name: lowercase words joined by dashes. */
export const agentSlug = (name) =>
  String(name ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "bot";

/**
 * Removes what must not leave this computer from every text in a value: this computer's own
 * folders and any other absolute host path, and text shaped like a key or token. `notes` collects
 * where something was removed, by field, never the value.
 */
export function scrubValue(value, { roots = [], notes = [], at = "" } = {}) {
  if (typeof value === "string") {
    let text = value;
    for (const root of roots) if (root && root.length > 3) text = text.replace(new RegExp(escape(root) + "[^\\s\"'`<>)\\]}]*", "g"), PATH_MARK);
    const pathed = text.replace(HOST_PATH, PATH_MARK);
    if (pathed !== text) text = pathed;
    if (text !== value) notes.push({ field: at, kind: "path" });
    let secret = text;
    for (const shape of SECRET_SHAPES) secret = secret.replace(shape, SECRET_MARK);
    if (secret !== text) notes.push({ field: at, kind: "secret" });
    if (isPreciseLocationText(secret)) {
      const stripped = stripPreciseLocationLines(secret);
      if (stripped !== secret) {
        notes.push({ field: at, kind: "location" });
        return stripped;
      }
    }
    return secret;
  }
  if (Array.isArray(value)) return value.map((item, index) => scrubValue(item, { roots, notes, at: at + "[" + index + "]" }));
  if (plain(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubValue(item, { roots, notes, at: at ? at + "." + key : key })]));
  return value;
}

/** Every secret the vault keeps, for a last check that none is in the file. Never written anywhere. */
function vaultSecrets(ws) {
  const vault = ws.vault;
  if (!vault || vault.locked || typeof vault.list !== "function") return [];
  const out = [];
  for (const entry of vault.list()) {
    const secret = vault.get(vault.ref(entry.id));
    if (typeof secret === "string" && secret.length >= 6) out.push({ secret, label: entry.label });
  }
  return out;
}

/** The routines a bot has (not the ones Botkins keeps for its Proactive agent), as portable definitions. */
function botRoutines(ws, bot, { scripts }) {
  const out = [];
  const skipped = [];
  let privateInputs = false;
  for (const chat of ws.state.chats) {
    if (chat.botId !== bot.id || chat.createdBy) continue;
    for (const entry of chat.schedules ?? []) {
      if (!entry.routine || entry.proactive) continue;
      if (entry.scriptInput) {
        // Without its local approval this script would run on an empty input and could report false changes.
        privateInputs = true;
        continue;
      }
      if (entry.script && !scripts) {
        skipped.push(entry.name);
        continue;
      }
      const deliver = entry.deliver && entry.deliver.to !== "routine" ? { to: entry.deliver.to, ...(entry.deliver.category && { category: entry.deliver.category }) } : undefined;
      out.push({
        name: entry.name,
        instructions: entry.prompt ?? "",
        cadence: entry.cadence,
        ...(entry.timezone && { timezone: entry.timezone }),
        ...(deliver && { deliver }),
        ...(entry.notify === false && { notify: false }),
        ...(entry.script && { script: entry.script, followUp: entry.followUp === true }),
        ...(chat.model && { model: modelRef(chat.model) }),
      });
    }
  }
  // By name, so the same bot always gives the same file.
  out.sort((a, b) => a.name.localeCompare(b.name));
  return { routines: out.slice(0, MAX_ROUTINES), skipped, privateInputs };
}

const modelRef = (selection) =>
  selection?.model
    ? { model: selection.model, ...(selection.provider && { provider: selection.provider }), ...(selection.source && { source: selection.source }), ...(selection.reasoningEffort && { reasoningEffort: selection.reasoningEffort }) }
    : undefined;

/**
 * A bot as an agent bundle: { name, file, text, warnings }.
 * @param options.memory    Add the bot's memory (MEMORY.md).
 * @param options.routines  Add the bot's routines, without scripts.
 * @param options.scripts   With routines, add their scripts too (they run on the computer that imports them).
 * @param options.userProfile  false leaves out USER.md, which describes the bot's owner.
 * @param options.format    "bundle" (the default) or "json": the plain template file only, for older readers.
 */
export function exportAgent(ws, botId, { memory = false, routines = false, scripts = false, userProfile = true, format = "bundle", now = Date.now() } = {}) {
  const bot = ws.bot(botId);
  if (scripts && !routines) throw new Error("Scripts travel with routines: add --include-routines too.");
  if (!["bundle", "json"].includes(format)) throw new Error("The format is bundle or json.");
  const warnings = [];
  const bundle = ws.bundleForBot(bot);
  // Routines travel in `agent.routines`, with their delivery and time zone; the template keeps only the skills.
  const skillsOnly = bundle?.skills?.length ? { skills: bundle.skills } : undefined;
  const template = templateFile({ name: bot.name, role: bot.role, summary: bot.summary ?? "", instructions: bot.instructions, look: bot.look, ...(skillsOnly && { bundle: skillsOnly }) });

  const roots = [ws.dir, homedir()].filter(Boolean);
  const notes = [];
  if (format === "json") {
    const clean = scrubValue(template, { roots, notes });
    return finish(ws, bot, clean, notes, warnings);
  }

  const profile = {};
  for (const file of profileFiles) {
    if (file === "USER.md" && !userProfile) continue;
    let text = "";
    try {
      text = readProfile(ws, bot.id, file);
    } catch {
      warnings.push(file + " couldn't be read, so it was left out.");
    }
    if (text.trim()) profile[file] = text;
  }
  if (profile["USER.md"]) warnings.push("USER.md is in the file. It describes you, the bot's owner. Leave it out with --no-user-profile before you share the file.");

  const policy = ws.getBotToolPolicy(bot.id);
  const servers = ws.state.mcpServers ?? [];
  const off = new Set(bot.mcpOff ?? []);
  const serverName = (id) => servers.find((server) => server.id === id)?.name;
  const exposure = Object.fromEntries(Object.entries(bot.mcpExposure ?? {}).map(([id, value]) => [serverName(id), value]).filter(([name]) => name));
  const access = bot.access ?? {};
  const projects = (access.projects ?? []).map((id) => ws.state.projects?.find((project) => project.id === id)?.name).filter(Boolean);

  const agent = {
    ...(modelRef(bot.model) && { model: modelRef(bot.model) }),
    ...(FAST.includes(bot.fastMode) && { fastMode: bot.fastMode }),
    ...(typeof ws.state.settings?.harness === "string" && { harness: ws.state.settings.harness }),
    ...(["idle", "coding", "searching"].includes(bot.face) && { face: bot.face }),
    ...(bot.voice && { voice: bot.voice }),
    ...(bot.bubbleColor && { bubbleColor: bot.bubbleColor }),
    ...(bot.teamwork === false && { teamwork: false }),
    ...(Object.keys(profile).length && { profile }),
    ...(profile["USER.md"] && { userProfileDescribesOwner: true }),
    tools: {
      families: { ...policy.families },
      tools: { ...policy.tools },
      ...(bot.skillsOff?.length && { skillsOff: [...bot.skillsOff] }),
    },
    ...(bot.catalogSkills?.length && { catalogSkills: bot.catalogSkills.map((skill) => ({ catalog: skill.catalog, name: skill.name, version: skill.version })) }),
    mcpServers: servers.filter((server) => server.enabled !== false && !off.has(server.id)).map((server) => server.name).filter(Boolean),
    ...(Object.keys(exposure).length && { mcpExposure: exposure }),
    projects: access.all === true ? { all: true } : { names: projects },
  };
  if (memory) {
    const text = ws.memory.read(bot.id);
    if (text.trim()) agent.memory = text;
  }
  if (routines) {
    const found = botRoutines(ws, bot, { scripts });
    if (found.privateInputs) warnings.push("Routines that use a saved API key stay on this computer. Approve them separately on another computer.");
    if (found.routines.length) agent.routines = found.routines;
    if (found.skipped.length) warnings.push("Left out " + found.skipped.length + " routine" + (found.skipped.length === 1 ? "" : "s") + " with a script: add --include-scripts to bring scripts.");
    if (scripts && found.routines.some((routine) => routine.script)) warnings.push("The file has routine scripts. A script runs on the computer that imports it, outside any sandbox.");
  }
  if (bot.learnedSkills?.length) warnings.push("Skills the bot learned by itself stay with it and are not in the file.");

  const document = { format: AGENT_FORMAT, version: AGENT_VERSION, exportedAt: new Date(now).toISOString(), template, agent };
  return finish(ws, bot, scrubValue(document, { roots, notes }), notes, warnings);
}

function finish(ws, bot, document, notes, warnings) {
  const text = JSON.stringify(document, null, 2) + "\n";
  for (const { label } of vaultSecrets(ws).filter(({ secret }) => text.includes(secret)))
    throw new Error("The export stopped: the bot's text holds the value of the saved credential " + JSON.stringify(label) + ". Take it out of the bot's instructions, profile files or memory first.");
  const where = (kind) => [...new Set(notes.filter((note) => note.kind === kind).map((note) => note.field.replace(/^agent\./, "").replace(/^template\./, "")))];
  if (where("path").length) warnings.push("Removed paths of this computer from: " + where("path").join(", ") + ".");
  if (where("secret").length) warnings.push("Removed text that looks like a key or token from: " + where("secret").join(", ") + ".");
  if (where("location").length) warnings.push("Removed precise location from: " + where("location").join(", ") + ".");
  return { name: bot.name, file: agentSlug(bot.name) + (document.format === AGENT_FORMAT ? AGENT_EXTENSION : ".json"), text, warnings };
}

// ── Reading a file ──

function modelField(value, label) {
  if (value === undefined) return undefined;
  fields(value, ["model", "provider", "source", "reasoningEffort"], label);
  for (const key of ["model", "provider", "source", "reasoningEffort"]) if (value[key] !== undefined && (typeof value[key] !== "string" || !value[key] || value[key].length > 200)) throw new Error(label + " has an invalid " + key + ".");
  if (!value.model) throw new Error(label + " needs a model.");
  return { ...value };
}

function routineField(value, index) {
  const label = "Routine " + (index + 1);
  fields(value, ["name", "instructions", "cadence", "timezone", "deliver", "notify", "script", "followUp", "model"], label);
  const script = scriptField(value.script);
  const instructions = longText(value.instructions ?? "", 4000, label + " instructions");
  if (!script && !instructions.trim()) throw new Error(label + " needs instructions.");
  if (value.followUp !== undefined && typeof value.followUp !== "boolean") throw new Error(label + " followUp is true or false.");
  if (value.notify !== undefined && value.notify !== false) throw new Error(label + " notify can only be false.");
  let deliver;
  if (value.deliver !== undefined) {
    fields(value.deliver, ["to", "category"], label + " deliver");
    // No chat id travels: a result that goes to a chat goes to the new bot's own chat.
    if (!["none", "chat", "feed", "idea", "goal"].includes(value.deliver.to)) throw new Error(label + " delivers to none, chat, feed, idea or goal.");
    if (value.deliver.category !== undefined && (value.deliver.to !== "goal" || !GOAL_CATEGORIES.includes(value.deliver.category))) throw new Error(label + " has an invalid goal category.");
    deliver = { ...value.deliver };
  }
  return {
    name: textField(value.name, 80, label + " name"),
    instructions,
    cadence: cadenceField(value.cadence),
    ...(value.timezone !== undefined && { timezone: zoneField(value.timezone) }),
    ...(deliver && { deliver }),
    ...(value.notify === false && { notify: false }),
    ...(script && { script, followUp: value.followUp === true }),
    ...(value.model !== undefined && { model: modelField(value.model, label + " model") }),
  };
}

function agentField(value) {
  if (value === undefined) return {};
  fields(value, ["model", "fastMode", "harness", "face", "voice", "bubbleColor", "teamwork", "profile", "userProfileDescribesOwner", "tools", "catalogSkills", "mcpServers", "mcpExposure", "projects", "memory", "routines"], "agent");
  const out = {};
  if (value.model !== undefined) out.model = modelField(value.model, "The model");
  if (value.fastMode !== undefined) {
    if (!FAST.includes(value.fastMode)) throw new Error("fastMode is off, fast or ultrafast.");
    out.fastMode = value.fastMode;
  }
  if (value.harness !== undefined) out.harness = textField(value.harness, 40, "harness");
  if (value.face !== undefined) {
    if (!["idle", "coding", "searching"].includes(value.face)) throw new Error("face is idle, coding or searching.");
    out.face = value.face;
  }
  if (value.voice !== undefined) out.voice = botVoiceField(value.voice);
  if (value.bubbleColor !== undefined) out.bubbleColor = bubbleColorField(value.bubbleColor);
  if (value.teamwork !== undefined) {
    if (typeof value.teamwork !== "boolean") throw new Error("teamwork is true or false.");
    out.teamwork = value.teamwork;
  }
  if (value.profile !== undefined) {
    fields(value.profile, profileFiles, "profile");
    out.profile = Object.fromEntries(Object.entries(value.profile).map(([file, text]) => {
      const checked = longText(text, PROFILE_MAX, file);
      if (Buffer.byteLength(checked) > PROFILE_MAX) throw new Error(file + " is larger than 64 KiB.");
      return [file, checked];
    }));
  }
  if (value.userProfileDescribesOwner !== undefined && typeof value.userProfileDescribesOwner !== "boolean") throw new Error("userProfileDescribesOwner is true or false.");
  if (value.tools !== undefined) {
    fields(value.tools, ["families", "tools", "skillsOff"], "tools");
    const settings = (map, label) => {
      if (map === undefined) return {};
      if (!plain(map) || Object.keys(map).length > 500) throw new Error(label + " must be an object.");
      for (const [key, setting] of Object.entries(map)) if (!key || key.length > 200 || !SETTINGS.includes(setting)) throw new Error(label + " settings are always, deferred or off.");
      return { ...map };
    };
    out.tools = { families: settings(value.tools.families, "tools.families"), tools: settings(value.tools.tools, "tools.tools"), ...(value.tools.skillsOff !== undefined && { skillsOff: strings(value.tools.skillsOff, "tools.skillsOff", 10000) }) };
  }
  if (value.catalogSkills !== undefined) {
    if (!Array.isArray(value.catalogSkills) || value.catalogSkills.length > MAX_LIST) throw new Error("catalogSkills must be a list.");
    out.catalogSkills = value.catalogSkills.map((skill) => {
      fields(skill, ["catalog", "name", "version"], "A marketplace skill");
      for (const key of ["catalog", "name", "version"]) if (skill[key] !== undefined && (typeof skill[key] !== "string" || !skill[key] || skill[key].length > 200)) throw new Error("A marketplace skill has an invalid " + key + ".");
      if (!skill.name) throw new Error("A marketplace skill needs a name.");
      return { ...skill };
    });
  }
  if (value.mcpServers !== undefined) out.mcpServers = strings(value.mcpServers, "mcpServers");
  if (value.mcpExposure !== undefined) {
    if (!plain(value.mcpExposure)) throw new Error("mcpExposure must be an object.");
    out.mcpExposure = { ...value.mcpExposure };
  }
  if (value.projects !== undefined) {
    fields(value.projects, ["all", "names"], "projects");
    if (value.projects.all !== undefined && value.projects.all !== true) throw new Error("projects.all can only be true.");
    out.projects = value.projects.all ? { all: true } : { names: strings(value.projects.names ?? [], "projects.names") };
  }
  if (value.memory !== undefined) out.memory = longText(value.memory, MEMORY_MAX, "memory");
  if (value.routines !== undefined) {
    if (!Array.isArray(value.routines) || value.routines.length > MAX_ROUTINES) throw new Error("routines must be a list of up to " + MAX_ROUTINES + ".");
    out.routines = value.routines.map(routineField);
  }
  return out;
}

/**
 * Reads an agent bundle's text: { template, agent }, checked. The template part is read as a shared
 * template file is (desktop/templates.mjs), with the template bundle's allowlist. A plain template
 * file is taken too: it makes a bot with no `agent` part.
 */
export function parseAgentFile(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("That file is empty.");
  if (Buffer.byteLength(text, "utf8") > MAX_FILE) throw new Error("That file is too large to be a Botkins agent.");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("That file isn't a Botkins agent. Agents are .botkins-agent.json files from `botkins bots export`.");
  }
  if (data?.format !== AGENT_FORMAT) {
    // A plain template file (`botkins templates export`, or `bots export --format json`).
    const template = parseTemplateFile(text, [1, 2]);
    return { template, agent: {} };
  }
  fields(data, ["format", "version", "exportedAt", "template", "agent"], "That agent file");
  if (!Number.isInteger(data.version) || data.version < 1) throw new Error("That agent file has no valid version.");
  if (data.version > AGENT_VERSION) throw new Error("This agent was exported by a newer Botkins. Update Botkins to import it.");
  if (!plain(data.template)) throw new Error("That agent file has no template.");
  const template = parseTemplateFile(JSON.stringify(data.template), [1, 2]);
  if (template.bundle?.routines) throw new Error("An agent file keeps its routines in agent.routines.");
  return { template, agent: agentField(data.agent) };
}

/** A name no bot has yet: the name, else "name 2", "name 3", … within 48 characters. */
export function freeName(ws, wanted) {
  const taken = new Set(ws.state.bots.map((bot) => bot.name.toLowerCase()));
  const base = wanted.trim().slice(0, 48);
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; n < 1000; n++) {
    const suffix = " " + n;
    const name = base.slice(0, 48 - suffix.length).trimEnd() + suffix;
    if (!taken.has(name.toLowerCase())) return name;
  }
  throw new Error("Too many bots have this name. Give another with --name.");
}

/**
 * What importing would do, before anything is made: the checked file, the name the bot gets, and
 * what doesn't map onto this computer (MCP servers, projects, marketplace skills).
 */
export function previewAgent(ws, text, { name } = {}) {
  const parsed = parseAgentFile(text);
  const { template, agent } = parsed;
  const servers = ws.state.mcpServers ?? [];
  const projects = ws.state.projects ?? [];
  const lower = (list) => new Set(list.map((item) => String(item ?? "").toLowerCase()));
  const serverNames = lower(servers.map((server) => server.name));
  const projectNames = lower(projects.map((project) => project.name));
  const unmapped = {
    mcpServers: (agent.mcpServers ?? []).filter((item) => !serverNames.has(item.toLowerCase())),
    projects: (agent.projects?.names ?? []).filter((item) => !projectNames.has(item.toLowerCase())),
    catalogSkills: (agent.catalogSkills ?? []).map((skill) => skill.name + (skill.version ? "@" + skill.version : "") + (skill.catalog ? " (" + skill.catalog + ")" : "")),
  };
  const wanted = name !== undefined && name !== null ? textField(name, 48, "name") : template.name;
  return {
    ...parsed,
    name: freeName(ws, wanted),
    renamed: freeName(ws, wanted) !== wanted,
    unmapped,
    ...(agent.harness && ws.state.settings?.harness && agent.harness !== ws.state.settings.harness && { harnessDiffers: { file: agent.harness, here: ws.state.settings.harness } }),
    scripts: (agent.routines ?? []).filter((routine) => routine.script).map((routine) => routine.name),
  };
}

/**
 * Makes a new bot from an agent file. Never changes a bot that exists. Routines come in paused.
 * Routine scripts run on this computer, so they need `{ scripts: true }` (the person said yes to them).
 * The answer is { id, name, report }: `report` names each part that didn't map onto this computer.
 */
export async function importAgent(ws, text, { name, scripts = false } = {}) {
  const preview = previewAgent(ws, text, { name });
  const { template, agent } = preview;
  if (preview.scripts.length && !scripts) throw new Error("This agent has routines with scripts, which run on this computer outside any sandbox. Say yes to them to import it.");
  const report = { skipped: [], unmapped: preview.unmapped };
  const id = ws.addBot({
    name: preview.name,
    role: template.role,
    instructions: template.instructions,
    ...(template.summary && { summary: template.summary }),
    ...(template.look && { look: template.look }),
    ...(template.bundle && { bundle: template.bundle }),
    ...(agent.face && { face: agent.face }),
    ...(agent.voice && { voice: agent.voice }),
    ...(agent.bubbleColor && { bubbleColor: agent.bubbleColor }),
  }, "owner", { starterFiles: false });
  const bot = ws.bot(id);
  try {
    if (agent.teamwork === false) bot.teamwork = false;
    if (agent.model || agent.fastMode) {
      try {
        await ws.setModel("bot", id, agent.model, agent.fastMode);
      } catch (error) {
        report.skipped.push("model " + (agent.model?.model ?? "") + ": " + error.message);
      }
    }
    for (const [file, content] of Object.entries(agent.profile ?? {})) writeProfile(ws, id, { file, text: content, expectedText: "" });
    for (const [scope, map] of [["family", agent.tools?.families], ["tool", agent.tools?.tools]]) {
      for (const [target, setting] of Object.entries(map ?? {})) {
        try {
          ws.setBotToolPolicy(id, target, setting, { scope });
        } catch {
          report.skipped.push("tool setting " + target);
        }
      }
    }
    const servers = ws.state.mcpServers ?? [];
    const patch = {};
    if (agent.tools?.skillsOff) patch.skillsOff = [...new Set([...(bot.skillsOff ?? []), ...agent.tools.skillsOff])];
    if (agent.mcpServers) {
      const wanted = new Set(agent.mcpServers.map((item) => item.toLowerCase()));
      // A reviewed file names the servers it uses, but cannot widen an exact local installation.
      const restricted = new Set(ws.state.newBotOff?.mcpOff);
      patch.mcpOff = servers.filter((server) => restricted.has(server.id) || !wanted.has(String(server.name ?? "").toLowerCase())).map((server) => server.id);
    }
    if (agent.mcpExposure) {
      patch.mcpExposure = Object.fromEntries(Object.entries(agent.mcpExposure).map(([serverName, value]) => [servers.find((server) => String(server.name).toLowerCase() === serverName.toLowerCase())?.id, value]).filter(([serverId]) => serverId));
    }
    if (Object.keys(patch).length) ws.integrations.setBotIntegrations(id, patch);
    if (agent.projects) {
      const projects = ws.state.projects ?? [];
      const ids = (agent.projects.names ?? []).map((item) => projects.find((project) => project.name.toLowerCase() === item.toLowerCase())?.id).filter(Boolean);
      ws.access.setBotAccess(id, agent.projects.all ? { all: true } : { all: false, projects: ids });
    }
    if (agent.memory?.trim()) ws.memory.write(id, agent.memory);
    const routines = [];
    for (const routine of agent.routines ?? []) {
      try {
        const chatId = ws.panels.routines.create({ botId: id, name: routine.name, prompt: routine.instructions, cadence: routine.cadence, ...(routine.timezone && { timezone: routine.timezone }), ...(routine.deliver && { deliver: routine.deliver }), ...(routine.notify === false && { notify: false }), ...(routine.script && { script: routine.script, followUp: routine.followUp }) });
        ws.panels.routines.setEnabled(chatId, null, false);
        if (routine.model) {
          try {
            ws.panels.routines.setModel(ws.chat(chatId), await ws.panels.routines.modelField(routine.model));
          } catch {
            report.skipped.push("model of the routine " + routine.name);
          }
        }
        routines.push(routine.name);
      } catch (error) {
        report.skipped.push("routine " + routine.name + ": " + error.message);
      }
    }
    report.routines = routines;
    ws.save();
  } catch (error) {
    // A bot left half made is worse than none: take it away again, with its chats.
    try {
      await ws.agents.deleteBot(id);
    } catch {
      // The error that stopped the import is the one to tell.
    }
    throw error;
  }
  return { id, name: preview.name, renamed: preview.renamed, report };
}

/** For the command line: what a file holds, as the preview shows it. */
export function previewView(preview) {
  const { template, agent } = preview;
  return {
    name: preview.name,
    renamed: preview.renamed,
    role: template.role,
    ...(template.summary && { summary: template.summary }),
    instructions: template.instructions,
    skills: (template.bundle?.skills ?? []).map((skill) => skill.name),
    ...(agent.model && { model: agent.model.model }),
    profileFiles: Object.keys(agent.profile ?? {}),
    userProfile: !!agent.profile?.["USER.md"],
    memory: !!agent.memory,
    routines: (agent.routines ?? []).map((routine) => ({ name: routine.name, cadence: routine.cadence, ...(routine.script && { script: routine.script }) })),
    mcpServers: agent.mcpServers ?? [],
    projects: agent.projects ?? { names: [] },
    unmapped: preview.unmapped,
    ...(preview.harnessDiffers && { harnessDiffers: preview.harnessDiffers }),
  };
}
