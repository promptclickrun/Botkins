import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compactionSettingsForWindow } from "../micro-compaction.mjs";
export { fileTools, projectContext, sessionPrompt, usesPatch } from "../session-prompt.mjs";
import { PROMPT_PLACEHOLDER, WARMING_PROMPT } from "../../../harness/botkins-sessions.mjs";

/** The agent every Botkins session runs as: Botkins' prompt, never the engine's own. */
export const AGENT = "botkins";
/**
 * Engine agents not used by Botkins. Plan uses the native agent with our own prompt and tool policy.
 * `title` and `summary` are its hidden helpers (a chat's title, a summary): Botkins names chats
 * itself, and their prompts are the engine's own.
 */
export const BUILT_IN_AGENTS = ["build", "general", "explore", "title", "summary"];

/**
 * The system prompt of the engine's compaction agent: the Botkins legacy harness's own (Pi's
 * SUMMARIZATION_SYSTEM_PROMPT, which Pi doesn't export), so compaction on Botkins is told what it is
 * told on Botkins legacy and never the engine's own words.
 */
export const COMPACTION_SYSTEM = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

/** Keep existing installs, absolute session paths, plans and context caches together, in place. */
export function engineDataDir(dataDir) {
  const previous = join(dataDir, "next");
  return existsSync(previous) ? previous : join(dataDir, "default");
}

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

/**
 * The engine's environment. Only the allowlisted keys of the parent come through (shellEnv: PATH,
 * locale, shell, system folders), so no key, token or OPENCODE_* setting reaches the engine; HOME
 * and the XDG folders point at Botkins' own engine folders, and the engine's project config,
 * Claude Code files, sharing, updates and free models are switched off.
 */
export function engineEnv(base, dirs, { password }) {
  // The same allowlist as the shell's: no key or token in the app's environment reaches the engine.
  const env = shellEnv(base);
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
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/** One model of a Botkins connection (the gatewayModel record from harness/index.mjs) as the engine's. */
function engineModel(model) {
  // A session's own cap on its reply (maxOutputTokens) is applied per request by the gateway.
  const output = model.maxTokens ?? 16384;
  return {
    name: model.name ?? model.id,
    capabilities: {
      tools: true,
      input: Array.isArray(model.input) && model.input.length ? model.input : ["text"],
      output: ["text"],
      ...(model.reasoning && { reasoning: { supported: true, effort: EFFORTS } }),
    },
    limit: { context: model.contextWindow ?? 128000, output },
    // The gateway's plan or key pays; Botkins prices each request itself (pricing/index.mjs).
    cost: { input: 0, output: 0 },
  };
}


/**
 * A connection's address in the engine's config: the gateway's /botkins/c/<name> route. It names no
 * session: the gateway finds the session from the engine's session header and sends the request
 * on to that session's own address (its Claude session, its speed: harness/botkins-sessions.mjs).
 */
export function connectionUrl(baseUrl, name) {
  const url = new URL(baseUrl);
  url.pathname = "/botkins/c/" + name;
  return url.toString().replace(/\/$/, "");
}

/** Each connection's own gateway path for one session (e.g. /claude/s/<chat>), by connection name. */
export function connectionRoutes(inference) {
  const routes = new Map();
  for (const { name, config } of inference?.providers ?? []) {
    if (!name || !config?.baseUrl) continue;
    routes.set(name, new URL(config.baseUrl).pathname.replace(/\/$/, ""));
  }
  return routes;
}

/**
 * The environment of the bot's shell commands: the person's own, as on the Botkins legacy harness, so git,
 * gh and other tools read the person's home folder and settings. Only the engine server runs in
 * Botkins' own folders. Values are strings, as the engine takes them.
 */
export function shellEnv(base, botId, shellHome) {
  const env = {};
  for (const [key, value] of Object.entries({ ...base, ...shellHome })) if (typeof value === "string" && SHELL_ALLOWED.test(key)) env[key] = value;
  if (botId) {
    env.BOTKINS_BOT_ID = botId;
    if (base?.BOTKINS_SOCKET) env.BOTKINS_SOCKET = base.BOTKINS_SOCKET;
  }
  return env;
}

/**
 * What the bot's shell gets from the app's environment: the Botkins legacy harness's allowlist
 * (providers/botkins/index.mjs launch), plus the person's XDG folders so git and gh find their
 * settings. Nothing else, so no key or token in the app's environment reaches a shell command.
 */
const SHELL_ALLOWED = /^(path|home|userprofile|systemroot|windir|comspec|pathext|appdata|localappdata|temp|tmp|tmpdir|lang|lc_.*|shell|xdg_(config|data|state|cache)_home|xdg_runtime_dir)$/i;

/**
 * The person's connected providers, as the engine's providers. Each is a connection to Botkins'
 * own gateway (desktop/harness/gateway.mjs), which signs requests with the plan's sign-in or the
 * vault's key: the engine holds only this run's gateway secret, never a real key, and the person
 * never signs in a second time.
 *   inference.providers  [{ name, config: { name, baseUrl, api, apiKey, models } }] (harness/index.mjs session)
 * Each connection is one entry for every session: its address is the gateway's /botkins/c/<name>.
 * Returns { providers, unsupported }: a connection whose API the engine can't speak is left out by name.
 */
export function engineProviders(inference) {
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
    // Through the gateway's /botkins routes, which take the engine's own prompt text and tools out
    // of each request (harness/botkins-scrub.mjs) before it goes to the plan or key.
    const gateway = connectionUrl(config.baseUrl, name);
    const baseURL = config.api === "anthropic-messages" ? gateway + "/v1" : gateway;
    providers[name] = {
      name: config.name ?? name,
      package: pkg,
      settings: { baseURL, apiKey: config.apiKey },
      models: Object.fromEntries(config.models.map((model) => [model.id, engineModel(model)])),
    };
  }
  return { providers, unsupported };
}

/** The model the engine runs: { providerID, id, variant? } from a Botkins model selection. */
export function engineModelRef(model) {
  const source = model?.source;
  const id = model?.model;
  if (!source || !id) throw new Error("No model selected for this session.");
  const effort = model.reasoningEffort === "off" ? "none" : model.reasoningEffort;
  return { providerID: source, id, ...(effort && EFFORTS.includes(effort) && { variant: effort }) };
}

/**
 * Botkins' compaction setting as the engine's: compact when the window is triggerPercent full
 * (the engine keeps the rest free, as `buffer`), on by default. With the model's window known
 * (`contextWindow`), the recent conversation kept verbatim is keepPercent of it, in tokens
 * (`keep.tokens`, the engine's preserve_recent_tokens), as the Botkins legacy harness's keepRecentTokens.
 */
export function engineCompaction(compaction) {
  const trigger = Number(compaction?.triggerPercent);
  const window = Number(compaction?.contextWindow);
  const keep = Number.isFinite(window) && window > 0 ? { keep: { tokens: compactionSettingsForWindow(window, compaction).keepRecentTokens } } : {};
  if (!Number.isFinite(trigger) || trigger <= 0) return { auto: true, ...keep };
  const free = Math.min(99, Math.max(1, Math.round(100 - trigger)));
  return { auto: true, buffer: free + "%", ...keep };
}

/**
 * The one compaction setting the engine gets for all its live sessions (each engineCompaction's,
 * newest last). The engine has a single keep (2.3.2 takes none per agent or session), so it is
 * kept only when every session's is the same: otherwise a chat would compact with another chat's
 * budget, and the engine's own default applies. Undefined with no session.
 */
export function sharedCompaction(list) {
  const all = (list ?? []).filter(Boolean);
  const latest = all.at(-1);
  if (!latest) return undefined;
  const tokens = latest.keep?.tokens;
  if (tokens !== undefined && all.every((each) => each.keep?.tokens === tokens)) return latest;
  const { keep: _keep, ...rest } = latest;
  return rest;
}

/**
 * The engine's config: Botkins' connections, normal and planning agents, and compaction.
 * Both modes use the chat's own instructions, without the engine's other helpers.
 */
export function engineConfig({ providers, compaction, cacheWarming = false }) {
  return {
    $schema: "https://opencode.ai/config.json",
    share: "disabled",
    update: "disable",
    // The engine owns scheduling, cancellation, cache-miss detection and the
    // transient generate request. Keep-alives never extend the hour.
    warming: cacheWarming === true && { interval: "5 minutes", duration: "1 hour", prompt: WARMING_PROMPT },
    default_agent: AGENT,
    providers,
    agents: {
      ...Object.fromEntries(BUILT_IN_AGENTS.map((id) => [id, { disabled: true }])),
      compaction: { system: COMPACTION_SYSTEM },
      // Both agents get the session's Botkins prompt from the gateway.
      plan: { mode: "primary", hidden: true, system: PROMPT_PLACEHOLDER },
      [AGENT]: { mode: "primary", hidden: true, system: PROMPT_PLACEHOLDER },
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
