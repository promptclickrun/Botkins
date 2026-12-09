import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { botkinsHarnessPrompt } from "../prompt.mjs";
import { SHELL_GUIDELINES } from "../shell.mjs";

/** The agent every Next session runs as: Botkins' prompt, never the engine's own. */
export const AGENT = "botkins";
/** The engine's own agents. Turned off, so no session or subagent call can reach their prompts. */
export const BUILT_IN_AGENTS = ["build", "plan", "general", "explore"];

/**
 * The engine's settings folders, all under the Botkins data folder. The engine reads its config,
 * agents, plugins and sign-ins only from these, never from the person's own (~/.config/opencode,
 * ~/.local/share/opencode, ~/.opencode).
 */
export function engineDirs(dataDir) {
  const root = join(dataDir, "engine");
  return {
    root,
    home: join(root, "home"),
    config: join(root, "config"),
    data: join(root, "data"),
    state: join(root, "state"),
    cache: join(root, "cache"),
    /** The folder the server starts in: empty, so it is no project. */
    server: join(root, "server"),
    /** The generated config (agents and providers, with this run's gateway secret). */
    file: join(root, "config", "opencode", "opencode.json"),
  };
}

/** The keys of the parent environment that are never passed on: the engine's own settings, and other tools' keys. */
const DROPPED = /^(OPENCODE_|XDG_|ANTHROPIC_|OPENAI_|OPENROUTER_|GEMINI_|GOOGLE_|AZURE_|AWS_|GROQ_|MISTRAL_|DEEPSEEK_|XAI_|TOGETHER_|FIREWORKS_|CEREBRAS_|GITHUB_TOKEN$|GH_TOKEN$|COPILOT_)/i;

/**
 * The engine's environment. The person's PATH, locale and shell come through for the bot's shell
 * commands; HOME and the XDG folders point at Botkins' own engine folders, every OPENCODE_* the
 * parent had is dropped, and the engine's project config, Claude Code files, sharing, updates and
 * free models are switched off.
 */
export function engineEnv(base, dirs, { password }) {
  const env = {};
  for (const [key, value] of Object.entries(base ?? {})) if (value !== undefined && !DROPPED.test(key)) env[key] = value;
  // Shell commands don't run in this environment: each session gives them the person's own (shellEnv).
  return {
    ...env,
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data,
    XDG_STATE_HOME: dirs.state,
    XDG_CACHE_HOME: dirs.cache,
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_FREE_MODELS: "1",
    OPENCODE_DISABLE_SHARE: "1",
    OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
  };
}

/** Pi's API names, as the engine's provider packages. */
const PACKAGES = {
  "openai-completions": "@opencode/ai/providers/openai-compatible",
  "openai-responses": "@opencode/ai/providers/openai-compatible-responses",
  "anthropic-messages": "@opencode/ai/providers/anthropic-compatible",
};
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** One model of a Botkins connection (the Pi model record harness/index.mjs piModel makes) as the engine's. */
function engineModel(model) {
  return {
    name: model.name ?? model.id,
    capabilities: {
      tools: true,
      input: Array.isArray(model.input) && model.input.length ? model.input : ["text"],
      output: ["text"],
      ...(model.reasoning && { reasoning: { supported: true, effort: EFFORTS } }),
    },
    limit: { context: model.contextWindow ?? 128000, output: model.maxTokens ?? 16384 },
    // The gateway's plan or key pays; Botkins prices each request itself (pricing/index.mjs).
    cost: { input: 0, output: 0 },
  };
}

/**
 * The engine's id for one session's connection. Each session has its own: the gateway's address is
 * the session's (Claude's /s/<chat>, a speed's path), so two chats never share one entry.
 */
export function engineProviderId(name, scope) {
  return scope ? name + "--" + scope : name;
}

/** A short id for a session's connections, from its conversation id. */
export function providerScope(sessionId) {
  return createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 10);
}

/**
 * The environment of the bot's shell commands: the person's own, as on the Standard engine, so git,
 * gh and other tools read the person's home folder and settings. Only the engine server runs in
 * Botkins' own folders. Values are strings, as the engine takes them.
 */
export function shellEnv(base) {
  const env = {};
  for (const [key, value] of Object.entries(base ?? {})) if (typeof value === "string" && !/^OPENCODE_/i.test(key)) env[key] = value;
  return env;
}

/**
 * The person's connected providers, as the engine's providers. Each is a connection to Botkins'
 * own gateway (desktop/harness/gateway.mjs), which signs requests with the plan's sign-in or the
 * vault's key: the engine holds only this run's gateway secret, never a real key, and the person
 * never signs in a second time.
 *   inference.providers  [{ name, config: { name, baseUrl, api, apiKey, models } }] (harness/index.mjs session)
 *   scope  The session's own suffix (providerScope), so each session's connections are its own.
 * Returns { providers, unsupported }: a connection whose API the engine can't speak is left out by name.
 */
export function engineProviders(inference, scope = "") {
  const providers = {};
  const unsupported = [];
  for (const { name, config } of inference?.providers ?? []) {
    if (!name || !config) continue;
    const pkg = PACKAGES[config.api];
    if (!pkg || !Array.isArray(config.models) || !config.models.length) {
      unsupported.push(name);
      continue;
    }
    // The Anthropic package adds /messages to a base that ends in /v1, as Anthropic's own does.
    const baseURL = config.api === "anthropic-messages" ? config.baseUrl.replace(/\/$/, "") + "/v1" : config.baseUrl;
    providers[engineProviderId(name, scope)] = {
      name: config.name ?? name,
      package: pkg,
      settings: { baseURL, apiKey: config.apiKey },
      models: Object.fromEntries(config.models.map((model) => [model.id, engineModel(model)])),
    };
  }
  return { providers, unsupported };
}

/** The model the engine runs: { providerID, id, variant? } from a Botkins model selection. */
export function engineModelRef(model, scope = "") {
  const source = model?.source;
  const id = model?.model;
  if (!source || !id) throw new Error("No model selected for this session.");
  return { providerID: engineProviderId(source, scope), id, ...(model.reasoningEffort && EFFORTS.includes(model.reasoningEffort) && { variant: model.reasoningEffort }) };
}

/**
 * Botkins' compaction setting as the engine's: compact when the window is triggerPercent full
 * (the engine keeps the rest free, as `buffer`), on by default.
 */
export function engineCompaction(compaction) {
  const trigger = Number(compaction?.triggerPercent);
  if (!Number.isFinite(trigger) || trigger <= 0) return { auto: true };
  const free = Math.min(99, Math.max(1, Math.round(100 - trigger)));
  return { auto: true, buffer: free + "%" };
}

/** A short, stable id for one session's agent prompt. */
export function agentId(sessionId, prompt) {
  return AGENT + "-" + createHash("sha256").update(String(sessionId) + "\0" + prompt).digest("hex").slice(0, 12);
}

/**
 * The tools part of Botkins' prompt for the engine: its file and shell tools, named the engine's
 * way, and the bot's own tools on the bridge. The engine keeps the tool schemas.
 */
function toolsBlock(files, bridgeTools, prefix) {
  const lines = files
    ? [
        "- read: Read file contents",
        "- shell: Run a shell command (git, builds, tests, package managers, scripts)",
        "- edit: Make precise file edits with exact text replacement",
        "- write: Create or overwrite files",
        "- grep: Search file contents for patterns",
        "- glob: Find files by glob pattern",
      ]
    : [];
  for (const tool of bridgeTools ?? []) if (tool?.name) lines.push("- " + prefix + tool.name + ": " + String(tool.description ?? "").split("\n")[0].slice(0, 160));
  return lines.length ? "<tools>\n" + lines.join("\n") + "\n\nAdditional tools may be available.\n</tools>" : "";
}

/**
 * The system prompt of one Next session: botkinsHarnessPrompt for the session's model, coding,
 * unattended and autonomous flags, with the bot's instructions, skills and context. It is built
 * from the same parts Pi gives the Standard engine, so both engines send the same Botkins prompt.
 */
export function sessionPrompt(spec, { model, instructions, bridgeTools = [], toolPrefix = "" }) {
  // The engine's file and shell tools are in every session but a sources-only one, as Pi's are.
  const files = !spec.sourcesOnly;
  const rules = files
    ? "<rules>\n" + ["Use read, grep and glob to read, search and list files, not cat, grep, rg, find or ls in shell.", ...SHELL_GUIDELINES.map((rule) => rule.replaceAll("bash", "shell"))].map((rule) => "- " + rule).join("\n") + "\n</rules>"
    : "";
  const piShaped = [
    "You are an expert coding assistant operating inside pi, a coding agent harness.",
    toolsBlock(files, bridgeTools, toolPrefix),
    rules,
    spec.folder ? "<cwd>\n" + spec.folder + "\n</cwd>" : "",
  ].filter(Boolean).join("\n\n");
  return botkinsHarnessPrompt(piShaped, instructions, {
    model,
    coding: spec.coding,
    sourcesOnly: spec.sourcesOnly,
    unattended: Boolean(spec.unattended),
    autonomous: Boolean(spec.autonomous),
  });
}

/**
 * The engine's whole config: Botkins' connections, the agents of the open sessions (each its own
 * prompt), the engine's agents off, compaction as Botkins sets it, and nothing shared or updated.
 *   agents  Map of agent id -> system prompt.
 */
export function engineConfig({ providers, agents, compaction, defaultAgent }) {
  return {
    $schema: "https://opencode.ai/config.json",
    share: "disabled",
    update: "disable",
    ...(defaultAgent && { default_agent: defaultAgent }),
    providers,
    agents: {
      ...Object.fromEntries(BUILT_IN_AGENTS.map((id) => [id, { disabled: true }])),
      ...Object.fromEntries([...agents].map(([id, system]) => [id, { mode: "primary", hidden: true, system }])),
    },
    ...(compaction && { compaction }),
  };
}

/**
 * Writes the config where the engine reads it, readable by this user only (0600): it holds this
 * run's gateway secret. Written whole to a temporary file first, so the engine never reads half a file.
 */
export function writeEngineConfig(dirs, config) {
  mkdirSync(join(dirs.config, "opencode"), { recursive: true, mode: 0o700 });
  const temp = dirs.file + ".tmp-" + process.pid;
  writeFileSync(temp, JSON.stringify(config, null, 2), { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, dirs.file);
}

/** Removes the generated config (the provider was switched off or stopped): no secret stays on disk. */
export function removeEngineConfig(dirs) {
  rmSync(dirs.file, { force: true });
}
