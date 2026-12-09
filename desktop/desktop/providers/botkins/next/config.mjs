import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compactionSettingsForWindow } from "../micro-compaction.mjs";
import { botkinsHarnessPrompt } from "../prompt.mjs";
import { SHELL_GUIDELINES } from "../shell.mjs";

/** The agent every Next session runs as: Botkins' prompt, never the engine's own. */
export const AGENT = "botkins";
/**
 * The engine's own agents. Turned off, so no session or subagent call can reach their prompts.
 * `title` and `summary` are its hidden helpers (a chat's title, a summary): Botkins names chats
 * itself, and their prompts are the engine's own.
 */
export const BUILT_IN_AGENTS = ["build", "plan", "general", "explore", "title", "summary"];

/**
 * The system prompt of the engine's compaction agent: the Standard engine's own (Pi's
 * SUMMARIZATION_SYSTEM_PROMPT, which Pi doesn't export), so compaction on Next is told what it is
 * told on Standard and never the engine's own words.
 */
export const COMPACTION_SYSTEM = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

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

/** One model of a Botkins connection (the Pi model record harness/index.mjs piModel makes) as the engine's. */
function engineModel(model, maxOutputTokens) {
  const baseOutput = model.maxTokens ?? 16384;
  const output = Number.isInteger(maxOutputTokens) && maxOutputTokens > 0 ? Math.min(baseOutput, maxOutputTokens) : baseOutput;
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

/** A gateway address as its /next route: http://127.0.0.1:<port>/claude/s/x -> http://127.0.0.1:<port>/next[/b/<bridge>]/claude/s/x. */
export function nextRoute(baseUrl, bridge = "") {
  const url = new URL(baseUrl);
  // The session's bridge name rides in the route, so the gateway can give the model one stable
  // name for Botkins' tools (harness/next-names.mjs).
  url.pathname = "/next" + (bridge ? "/b/" + bridge : "") + url.pathname;
  return url.toString().replace(/\/$/, "");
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
  for (const [key, value] of Object.entries(base ?? {})) if (typeof value === "string" && SHELL_ALLOWED.test(key)) env[key] = value;
  return env;
}

/**
 * What the bot's shell gets from the app's environment: the Standard engine's allowlist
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
 *   scope  The session's own suffix (providerScope), so each session's connections are its own.
 * Returns { providers, unsupported }: a connection whose API the engine can't speak is left out by name.
 */
export function engineProviders(inference, scope = "", bridge = "", { maxOutputTokens } = {}) {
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
    // Through the gateway's /next routes, which take the engine's own prompt text and tools out
    // of each request (harness/next-scrub.mjs) before it goes to the plan or key.
    const gateway = nextRoute(config.baseUrl, bridge);
    const baseURL = config.api === "anthropic-messages" ? gateway.replace(/\/$/, "") + "/v1" : gateway;
    providers[engineProviderId(name, scope)] = {
      name: config.name ?? name,
      package: pkg,
      settings: { baseURL, apiKey: config.apiKey },
      models: Object.fromEntries(config.models.map((model) => [model.id, engineModel(model, maxOutputTokens)])),
    };
  }
  return { providers, unsupported };
}

/** The model the engine runs: { providerID, id, variant? } from a Botkins model selection. */
export function engineModelRef(model, scope = "") {
  const source = model?.source;
  const id = model?.model;
  if (!source || !id) throw new Error("No model selected for this session.");
  const effort = model.reasoningEffort === "off" ? "none" : model.reasoningEffort;
  return { providerID: engineProviderId(source, scope), id, ...(effort && EFFORTS.includes(effort) && { variant: effort }) };
}

/**
 * Botkins' compaction setting as the engine's: compact when the window is triggerPercent full
 * (the engine keeps the rest free, as `buffer`), on by default. With the model's window known
 * (`contextWindow`), the recent conversation kept verbatim is keepPercent of it, in tokens
 * (`keep.tokens`, the engine's preserve_recent_tokens), as the Standard engine's keepRecentTokens.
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

/** A short, stable id for one session's agent prompt. */
export function agentId(sessionId, prompt) {
  return AGENT + "-" + createHash("sha256").update(String(sessionId) + "\0" + prompt).digest("hex").slice(0, 12);
}

/**
 * The engine's file and shell tools, as the model sees them in the prompt. The rules are the
 * Standard engine's (Pi's own tool guidelines and Botkins' shell rules), with the engine's tool
 * names: shell for bash, glob for find. Only the tool names differ between the two engines.
 */
const FILE_TOOLS = [
  ["read", "Read file contents", ["Use read to examine files instead of cat or sed."]],
  ["shell", "Run a shell command (git, builds, tests, package managers, scripts)", SHELL_GUIDELINES.map((rule) => rule.replaceAll("bash", "shell").replace("grep, find and ls", "grep and glob"))],
  ["edit", "Make precise file edits with exact text replacement, including multiple disjoint edits in one call", ["Use edit for targeted changes. Batch changes to one file in a single call.", "Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions."]],
  ["write", "Create or overwrite files", ["Use write only for new files or complete rewrites."]],
  ["grep", "Search file contents for patterns (respects .gitignore)", []],
  ["glob", "Find files by glob pattern (respects .gitignore)", []],
];

/**
 * GPT models get the engine's `patch` tool in place of `edit` and `write` (v2.3.2: a model id with
 * "gpt-" that isn't gpt-4 or an open-weight "oss" model), so their prompt names `patch`.
 */
const PATCH_TOOL = ["patch", "Edit, create or delete files with one patch in the engine's patch format", ["Use patch for every file change: edits, new files and deletions. Batch changes to several files in one patch."]];

export function usesPatch(modelId) {
  const id = String(modelId ?? "").toLowerCase();
  return id.includes("gpt-") && !id.includes("oss") && !id.includes("gpt-4");
}

/** The engine's file and shell tools this model gets. */
export function fileTools(modelId) {
  if (!usesPatch(modelId)) return FILE_TOOLS;
  return FILE_TOOLS.flatMap((tool) => (tool[0] === "edit" ? [PATCH_TOOL] : tool[0] === "write" ? [] : [tool]));
}

function toolsBlock(files, bridgeTools, prefix, tools = FILE_TOOLS) {
  const lines = files ? tools.map(([name, summary]) => "- " + name + ": " + summary) : [];
  for (const tool of bridgeTools ?? []) if (tool?.name) lines.push("- " + prefix + tool.name + ": " + String(tool.description ?? "").split("\n")[0].slice(0, 160));
  return "<tools>\n" + (lines.length ? lines.join("\n") : "(none)") + "\n\nAdditional tools may be available.\n</tools>";
}

/** Pi's rules section: its tool guidelines in tool order, then its two closing rules. */
function rulesBlock(files, tools = FILE_TOOLS) {
  const rules = [...new Set([...(files ? tools.flatMap(([, , guidelines]) => guidelines) : []), "Be concise in your responses", "Show file paths clearly when working with files"])];
  return "<rules>\n" + rules.map((rule) => "- " + rule).join("\n") + "\n</rules>";
}

/**
 * The project's own guidance (AGENTS.md or CLAUDE.md in the folder and its parents), found the
 * way the Standard engine finds it (Pi's loadProjectContextFiles) and shown the same way. Only a
 * coding session has it, as on Standard. `agentDir` is an empty folder: no global file.
 */
export async function projectContext(spec, agentDir) {
  if (!spec.coding || spec.sourcesOnly || !spec.folder) return "";
  const { loadProjectContextFiles } = await import("@earendil-works/pi-coding-agent");
  const files = loadProjectContextFiles({ cwd: spec.folder, agentDir });
  if (!files.length) return "";
  return "<project_context>\nProject-specific instructions and guidelines:\n\n" + files.map(({ path, content }) => '<project_instructions path="' + path + '">\n' + content + "\n</project_instructions>").join("\n\n") + "\n</project_context>";
}

/**
 * The system prompt of one Next session: botkinsHarnessPrompt for the session's model, coding,
 * unattended and autonomous flags, with the bot's instructions, skills and context. It is built
 * from the same sections Pi gives the Standard engine, so both engines send the same Botkins
 * prompt; only the tool list and its tool names differ.
 */
export function sessionPrompt(spec, { model, instructions, bridgeTools = [], toolPrefix = "", project = "" }) {
  // The engine's file and shell tools are in every session but a sources-only one, as Pi's are.
  const files = !spec.sourcesOnly;
  const piShaped = [
    "You are an expert coding assistant operating inside pi, a coding agent harness.",
    toolsBlock(files, bridgeTools, toolPrefix, fileTools(model?.model)),
    rulesBlock(files, fileTools(model?.model)),
    project,
    "<cwd>\n" + String(spec.folder ?? "").replace(/\\/g, "/") + "\n</cwd>",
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
      compaction: { system: COMPACTION_SYSTEM },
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
