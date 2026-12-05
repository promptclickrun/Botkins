import { isDeepStrictEqual } from 'node:util';
import { defineCapability } from './index.mjs';
// Use Pi registry metadata instead of parsing the shortened tool name.
export function mcpIdentity(session,info) {
  if (info?.sourceInfo?.path !== '<inline:mcp>') return null;
  const label = session.agentSession.getToolDefinition(info.name)?.label;
  const server = info.namespace?.aliases?.find(name => label?.startsWith(name + '/'));
  return server ? {server,tool:label.slice(server.length+1)} : null;
}
/**
 * Main side of `mcp.auth`. The host may ask whether a configured server of this turn is signed in.
 * The token itself stays in the main process: the relay in mcp.mjs adds it to each request, and
 * the host learns only yes or no. A server outside the turn, or a different address, is refused.
 */
export async function mcpAuth({server,url},session) {
  const {spec} = session, name = session.aliases?.get(server) ?? server, config = spec.mcpServers?.[name];
  const current = () => !spec.sourcesOnly && !!config && session.spec === spec && session.mcpRecords?.has(server) && isDeepStrictEqual(session.mcpRecords.get(server),config);
  if (!current() || config.url !== url || typeof spec.mcpAuth !== 'function') return {authorized:false};
  const token = await spec.mcpAuth({server:name,url,reason:'initial'}).catch(() => null);
  if (typeof token?.accessToken === 'string' && token.accessToken) session.mcpSecrets?.add(token.accessToken);
  return {authorized:current() && typeof token?.accessToken === 'string' && token.accessToken.length > 0};
}
export default defineCapability({id:'mcp', applies:t => !t.sourcesOnly, extension(pi,ctx) {for (const [name,config] of Object.entries(ctx.session.servers)) pi.registerMcpServer(name,config);}, host:{'mcp.auth':mcpAuth} });
