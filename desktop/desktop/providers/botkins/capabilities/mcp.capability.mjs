import { defineCapability } from './index.mjs';
// Use Pi registry metadata instead of parsing the shortened tool name.
export function mcpIdentity(session,info) {
  if (info?.sourceInfo?.path !== '<inline:mcp>') return null;
  const label = session.agentSession.getToolDefinition(info.name)?.label;
  const server = info.namespace?.aliases?.find(name => label?.startsWith(name + '/'));
  return server ? {server,tool:label.slice(server.length+1)} : null;
}
export default defineCapability({id:'mcp', applies:t => !t.sourcesOnly, extension(pi,ctx) {for (const [name,config] of Object.entries(ctx.session.servers)) pi.registerMcpServer(name,config);} });
