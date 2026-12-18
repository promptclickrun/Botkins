import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { cliEnv } from "../cli.mjs";
import { isDeepStrictEqual } from "node:util";
import { serversWithTokens } from "../sessions.mjs";
import { pluginAlias } from "../shared/runtime.mjs";
import { DirectMcpOAuth, needsDirectMcpProxy } from "../shared/direct-mcp-oauth.mjs";
import { McpSse } from "../shared/sse.mjs";

// PiSession.describe and piServer. Only these fields go to pi-mcp.
function record(config) {
  const exposure = config.exposure ?? "direct";
  if (config.type === "stdio" && config.command) {
    const cwd = config.cwd ?? config.workingDirectory;
    return { command: config.command, args: config.args ?? [], ...(cwd && { cwd }), ...(config.env && { env: config.env }), exposure };
  }
  if (!config.url || ![undefined, "http", "sse"].includes(config.type)) return null;
  // The legacy adapter cannot renew OAuth or validate an OAuth challenge.
  if (config.type === "sse" && config.oauthId) return null;
  return { url: config.url, ...(config.headers && { headers: config.headers }), ...(config.oauthId && { oauthId: config.oauthId }),
    ...(config.type === "sse" && { type: "sse" }), exposure };
}

/** Expands home-relative paths the same way the Pi stdio transport does. */
function expandHome(path, home) {
  if (path === "~") return home;
  return path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\")) ? join(home, path.slice(2)) : path;
}

/** Passes resolved Botkins settings to the transport without inheriting the host environment. */
export async function mcpTransportFactory(shellHome) {
  const { StdioTransport, StreamableHttpTransport } = await import("@earendil-works/pi-mcp");
  return ({ config }, cwd, authProvider) => {
    if (config.url) return new StreamableHttpTransport({ url: config.url, headers: config.headers, authProvider });
    // Only a personal server receives the member's home from integrations. Shared servers keep their own paths.
    const home = shellHome && config.env?.HOME === shellHome.HOME ? shellHome.HOME : homedir();
    const expand = path => expandHome(path, home);
    return new StdioTransport({ command: expand(config.command), args: config.args?.map(expand), cwd: resolve(cwd, expand(config.cwd ?? ".")),
      env: config.env, inheritEnv: false, stderr: "pipe" });
  };
}

/** Register only these records. The calling extension must disable its default file config loader. */
export async function mcpServers(spec, session) {
  session.aliases = new Map();
  session.mcpRecords = new Map();
  session.mcpProxied = new Set();
  session.mcpSecrets = new Set();
  const entries = [];
  for (const [name, config] of Object.entries(spec.sourcesOnly ? {} : await serversWithTokens(spec))) {
    if (name === "botkins" || /^bkp_[a-z]{12}$/.test(name) || Object.hasOwn(Object.prototype, name)) continue;
    const native = record(config);
    if (!native) continue;
    if (native.command) native.env = await cliEnv(native.env, session.provider?.env);
    const shown = name.startsWith("plugin_") ? pluginAlias(name) : name;
    if (session.mcpRecords.has(shown)) throw new Error("Duplicate MCP server alias.");
    if (shown !== name) session.aliases.set(shown, name);
    for (const value of Object.values(config.headers ?? {})) {
      session.mcpSecrets.add(value);
      if (typeof value === "string" && /^Bearer /i.test(value)) session.mcpSecrets.add(value.slice(7));
    }
    session.mcpRecords.set(shown, structuredClone(spec.mcpServers[name]));
    if (needsDirectMcpProxy(native)) session.mcpProxied.add(shown);
    entries.push([shown, native]);
  }
  const realServerName = shown => session.aliases.get(shown) ?? shown;
  const admitted = shown => !session.closed && !session.spec.sourcesOnly && session.mcpRecords.has(shown) &&
    isDeepStrictEqual(session.mcpRecords.get(shown), session.spec.mcpServers?.[realServerName(shown)]);
  let records = Object.fromEntries(entries);
  if (session.mcpProxied.size || session.mcpRelay) {
    session.mcpRelay ??= await DirectMcpOAuth.listen();
    records = session.mcpRelay.project(entries, {
      auth: async request => {
        if (!admitted(request.server)) return null;
        const token = await session.spec.mcpAuth?.({ ...request, server: realServerName(request.server) });
        if (!admitted(request.server)) return null;
        if (token?.accessToken) session.mcpSecrets.add(token.accessToken);
        return token;
      },
      takeGrant: (server, params, id) => admitted(server) && session.gate?.takeGrant(server, params, id),
    });
  }
  if (session.mcpSse || entries.some(([, config]) => config.type === "sse")) {
    session.mcpSse ??= new McpSse();
    records = await session.mcpSse.records(records, () => ({
      spec: { mcpServers: Object.fromEntries([...session.mcpRecords.keys()].filter(admitted).map(shown => {
        const name = realServerName(shown);
        return [name, session.spec.mcpServers[name]];
      })) }, realServerName,
      takeSseGrant: (server, params) => admitted(server) && session.gate?.takeGrant(server, params),
    }));
  }
  return Object.fromEntries(Object.entries(records).map(([name, config]) => [name, { ...config, timeout: 600 }]));
}

/** Close the session's private listeners and any upstream SSE connection. */
export async function closeMcp(session) {
  session.gate?.cancel();
  session.mcpRecords?.clear();
  session.mcpRelay?.close();
  await session.mcpSse?.stop();
  session.mcpSecrets?.clear();
  session.mcpRelay = session.mcpSse = null;
}
