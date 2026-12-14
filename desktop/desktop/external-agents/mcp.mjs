import { CallToolRequestSchema, InitializeRequestSchema, JSONRPCNotificationSchema, JSONRPCRequestSchema } from "@modelcontextprotocol/core";
import { failure, invoke, tools } from "./inbox-api.mjs";

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
export const parseError = () => rpcError(null, -32700, "Parse error.");

export function mcp({ api, body, request, response }) {
  const version = request.headers["mcp-protocol-version"];
  if (version && !versions.includes(version)) {
    response.statusCode = 400;
    return rpcError(null, -32600, "Unsupported MCP version.");
  }
  if (JSONRPCNotificationSchema.safeParse(body).success) {
    response.writeHead(202).end();
    return;
  }
  if (!JSONRPCRequestSchema.safeParse(body).success) {
    response.statusCode = 400;
    return rpcError(null, -32600, "Invalid request.");
  }
  const { id, method, params } = body;
  const result = value => ({ jsonrpc: "2.0", id, result: value });
  switch (method) {
    case "initialize":
      if (!InitializeRequestSchema.safeParse(body).success) return rpcError(id, -32602, "Invalid initialization.");
      return result({ protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: "botkins-inbox", version: "1.0.0" } });
    case "ping": return result({});
    case "tools/list": return result({ tools });
    case "tools/call": {
      if (!CallToolRequestSchema.safeParse(body).success || !tools.some(tool => tool.name === params.name)) {
        return rpcError(id, -32602, "Invalid Inbox tool call.");
      }
      let value, isError = false;
      try { value = invoke(api, params.name.slice("inbox_".length), params.arguments ?? {}); }
      catch (error) { value = failure(error); isError = true; }
      return result({ isError, content: [{ type: "text", text: JSON.stringify(value) }] });
    }
    default: return rpcError(id, -32601, "Method not found.");
  }
}
