// The gateway connection IDs are shared by both built-in harnesses and standalone Pi.
// Keep this module independent of the runners: it also loads in the legacy prompt hook.
import { KEYED, KEYED_IDS } from "../providers/keyed/config.mjs";

// Pi keeps a conversation's prompt cache for an hour (Settings › Keep prompt cache longer, which
// sets PI_CACHE_RETENTION) on a connection whose models don't say `supportsLongCacheRetention:
// false`. Measured live (2026-11-25): GitHub Copilot takes the longer cache on all three of its
// APIs; ChatGPT's plan endpoint refuses the request ("Unsupported parameter:
// prompt_cache_retention"); Claude Code decides a Claude plan's cache itself. A key provider's
// host may not know the field, and on a key a longer cache costs more to write: they keep the default.
export const GATEWAY_PLANS = {
  codex: { name: "botkins-chatgpt", title: "ChatGPT", api: "openai-responses", path: "/chatgpt", compat: { supportsDeveloperRole: false, supportsLongCacheRetention: false }, speed: true },
  claude: { name: "botkins-claude", title: "Claude", api: "anthropic-messages", path: "/claude", speed: true },
  // The relay reads every system message, and OpenCode keeps no store: Pi is told so. The relay
  // names its session after the cache key, which OpenCode makes its own cache key (opencode.mjs).
  opencode: { name: "botkins-opencode", title: "OpenCode", api: "openai-completions", path: "/opencode", compat: { supportsDeveloperRole: false, supportsStore: false, promptCacheKeyMode: "enabled" } },
};
/**
 * GitHub Copilot's gateway connections: one for each API Copilot's models speak, since a
 * connection has one (copilotApi in providers/copilot/relay.mjs says which a model speaks).
 */
export const COPILOT_CONNECTIONS = {
  messages: { name: "botkins-copilot-claude", title: "GitHub Copilot (Claude)", api: "anthropic-messages" },
  responses: { name: "botkins-copilot", title: "GitHub Copilot", api: "openai-responses", authHeader: true },
  completions: { name: "botkins-copilot-chat", title: "GitHub Copilot (Chat Completions)", api: "openai-completions", authHeader: true, compat: { supportsDeveloperRole: false, supportsStore: false } },
};

/**
 * The connections of the key providers (desktop/providers/keyed): one for each API a provider's
 * models speak, since a connection has one. Chat Completions keeps the provider's own name and
 * the Responses API adds "-responses" (`botkins-foundry`, `botkins-foundry-responses`).
 */
export const keyConnection = (id, api) => (api === "responses" ? id + "-responses" : id);

// Use only the gateway's own source IDs. A Claude model on Copilot or OpenRouter
// does not use the Claude SDK, and a custom connection's name may be private.
const TRANSPORTS = new Map([
  [GATEWAY_PLANS.claude.name, "Claude SDK"],
  [GATEWAY_PLANS.codex.name, "ChatGPT"],
  [GATEWAY_PLANS.opencode.name, "OpenCode"],
]);
for (const { name } of Object.values(COPILOT_CONNECTIONS)) TRANSPORTS.set(name, "GitHub Copilot");
for (const id of KEYED_IDS) {
  for (const api of ["completions", "responses"]) TRANSPORTS.set("botkins-" + keyConnection(id, api), KEYED[id].name);
}

export const transportLabel = (source) => TRANSPORTS.get(source);
