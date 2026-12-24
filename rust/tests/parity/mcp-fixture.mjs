// A small MCP server for the scenarios: two tools, over standard input and output or over HTTP.
//
//   node mcp-fixture.mjs stdio            a server that talks on its standard input and output
//   import { startMcp } from "./mcp-fixture.mjs"    an HTTP server on this computer
//
// `startMcp({ auth: true })` refuses every call without a sign-in (status 401), as a server that
// needs one does. It never leaves this computer: it listens on 127.0.0.1 only.
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const TOOLS = [
  { name: "echo", description: "Says the text back.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "add", description: "Adds two numbers.", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } },
];

/** An app search as Composio answers one: a tool of each of two apps. */
const SEARCH = { name: "COMPOSIO_SEARCH_TOOLS", description: "Finds tools of connected apps.", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } };
const FOUND = { results: [{ tool_slug: "GMAIL_SEND_EMAIL", toolkit: "gmail" }, { tool_slug: "SLACK_SEND_MESSAGE", toolkit: "slack" }] };

/** What the server answers to one JSON-RPC message, or nothing for a notification. */
export function answer(message, seen = [], tools = TOOLS) {
  seen.push(message.method);
  if (message.id === undefined) return null;
  const done = (result) => ({ jsonrpc: "2.0", id: message.id, result });
  switch (message.method) {
    case "initialize":
      return done({ protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "parity-mcp", version: "1.0.0" } });
    case "ping":
      return done({});
    case "tools/list":
      return done({ tools });
    case "tools/call": {
      const { name, arguments: args = {} } = message.params ?? {};
      if (name === SEARCH.name && tools.includes(SEARCH)) return done({ content: [{ type: "text", text: JSON.stringify(FOUND) }] });
      if (name === "echo") return done({ content: [{ type: "text", text: String(args.text ?? "") }] });
      if (name === "add") return done({ content: [{ type: "text", text: String(Number(args.a) + Number(args.b)) }] });
      return { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Unknown tool: " + name } };
    }
    default:
      return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found: " + message.method } };
  }
}

/** An HTTP MCP server on 127.0.0.1. `seen` collects the methods it was asked; `headers` the headers of its last call. */
export async function startMcp({ auth = false, search = false } = {}) {
  const tools = search ? [SEARCH] : TOOLS;
  const seen = [];
  const sockets = new Set();
  const state = { headers: {} };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    state.headers = req.headers;
    if (auth) return res.writeHead(401, { "www-authenticate": 'Bearer realm="parity"', "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
    if (req.method !== "POST") return res.writeHead(405).end();
    let message;
    try {
      message = JSON.parse(body);
    } catch {
      return res.writeHead(400).end();
    }
    const said = Array.isArray(message) ? message.map((one) => answer(one, seen, tools)).filter(Boolean) : answer(message, seen, tools);
    if (!said || (Array.isArray(said) && !said.length)) return res.writeHead(202).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(said));
  });
  server.on("connection", (socket) => (sockets.add(socket), socket.once("close", () => sockets.delete(socket))));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    seen,
    state,
    url: "http://127.0.0.1:" + server.address().port + "/mcp",
    close: () => (sockets.forEach((socket) => socket.destroy()), new Promise((done) => server.close(done))),
  };
}

/**
 * An HTTP MCP server with a browser sign-in of its own (OAuth), all on 127.0.0.1: discovery, registration, tokens
 * and revoking. `asked` collects what it was asked to do; `code` is the one code its sign-in page would hand back.
 */
export async function startOAuthMcp({ code = "parity-code", access = "parity-access-token-0001", refresh = "parity-refresh-token-0001" } = {}) {
  const asked = [];
  const sockets = new Set();
  const issued = new Set([access]);
  let base = "";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    const json = (status, value, headers = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(value));
    if (path.startsWith("/.well-known/oauth-protected-resource")) return json(200, { resource: base + "/mcp", authorization_servers: [base], scopes_supported: ["parity.read", "parity.write"] });
    if (path === "/.well-known/oauth-authorization-server")
      return json(200, { issuer: base, authorization_endpoint: base + "/authorize", token_endpoint: base + "/token", registration_endpoint: base + "/register", revocation_endpoint: base + "/revoke", response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
    if (path === "/register") {
      const wanted = JSON.parse(body);
      asked.push({ path, body: wanted });
      return json(201, { client_id: "parity-client", redirect_uris: wanted.redirect_uris });
    }
    if (path === "/token" || path === "/revoke") {
      const form = Object.fromEntries(new URLSearchParams(body));
      asked.push({ path, form: { ...form, ...(form.code_verifier && { code_verifier: "<verifier>" }), ...(form.token && { token: "<token>" }) } });
      if (path === "/revoke") return res.writeHead(200).end();
      if (form.grant_type === "authorization_code" && form.code !== code) return json(400, { error: "invalid_grant", error_description: "That code is not one of mine." });
      return json(200, { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refresh, scope: "parity.read parity.write" });
    }
    if (path !== "/mcp") return json(404, { error: "not_found" });
    const bearer = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!issued.has(bearer)) return json(401, { error: "unauthorized" }, { "www-authenticate": 'Bearer resource_metadata="' + base + '/.well-known/oauth-protected-resource"' });
    if (req.method !== "POST") return res.writeHead(405).end();
    const said = answer(JSON.parse(body));
    if (!said) return res.writeHead(202).end();
    json(200, said);
  });
  server.on("connection", (socket) => (sockets.add(socket), socket.once("close", () => sockets.delete(socket))));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  base = "http://127.0.0.1:" + server.address().port;
  return {
    asked,
    base,
    url: base + "/mcp",
    close: () => (sockets.forEach((socket) => socket.destroy()), new Promise((done) => server.close(done))),
  };
}

export const STDIO = fileURLToPath(import.meta.url);

if (process.argv[1] === STDIO && process.argv[2] === "stdio") {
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
}
