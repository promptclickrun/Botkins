// A small MCP server whose first tool has an interactive view (MCP Apps), over standard input and output.
// It never touches the network.
import { createInterface } from "node:readline";

const VIEW = "ui://parity/view";
const PAGE = "<!doctype html><html><body><div id=out>parity view</div></body></html>";
const TOOLS = [
  { name: "show", description: "Shows the view.", inputSchema: { type: "object", properties: { title: { type: "string" } } }, _meta: { ui: { resourceUri: VIEW } }, annotations: { readOnlyHint: true } },
  { name: "bump", description: "Adds one, for the view only.", inputSchema: { type: "object", properties: { n: { type: "number" } } }, _meta: { ui: { visibility: ["app"] } }, annotations: { readOnlyHint: true } },
  { name: "change", description: "Changes something.", inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["app"] } } },
  { name: "hidden", description: "For the model only.", inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["model"] } } },
];

function answer(message) {
  if (message.id === undefined) return null;
  const done = (result) => ({ jsonrpc: "2.0", id: message.id, result });
  const no = (code, text) => ({ jsonrpc: "2.0", id: message.id, error: { code, message: text } });
  const { name, arguments: args = {}, uri } = message.params ?? {};
  switch (message.method) {
    case "initialize":
      return done({ protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "parity-view", version: "1.0.0" } });
    case "ping":
      return done({});
    case "tools/list":
      return done({ tools: TOOLS });
    case "resources/list":
      return done({ resources: [{ uri: VIEW, name: "view", mimeType: "text/html;profile=mcp-app" }, { uri: "ui://parity/data", name: "data", mimeType: "application/json" }] });
    case "resources/templates/list":
      return done({ resourceTemplates: [] });
    case "resources/read":
      if (uri === VIEW) return done({ contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: PAGE }] });
      if (uri === "ui://parity/data") return done({ contents: [{ uri, mimeType: "application/json", text: '{"rows":2}' }] });
      return no(-32002, "Resource not found: " + uri);
    case "tools/call":
      if (name === "show") return done({ content: [{ type: "text", text: "Shown " + String(args.title ?? "") }], structuredContent: { title: String(args.title ?? "") } });
      if (name === "bump") return done({ content: [{ type: "text", text: String(Number(args.n ?? 0) + 1) }] });
      if (name === "change") return done({ content: [{ type: "text", text: "Changed" }] });
      if (name === "hidden") return done({ content: [{ type: "text", text: "Hidden" }] });
      return no(-32602, "Unknown tool: " + name);
    default:
      return no(-32601, "Method not found: " + message.method);
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    continue;
  }
  const said = answer(message);
  if (said) process.stdout.write(JSON.stringify(said) + "\n");
}
