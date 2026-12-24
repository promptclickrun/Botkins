// Writes the golden vectors the Rust tests replay: what the real modules of desktop/desktop answer for a list of inputs.
// Run from anywhere: /opt/homebrew/opt/node@24/bin/node rust/crates/bk-mcp/tests/generate.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../../../../desktop/desktop");
const load = (name) => import(pathToFileURL(join(desktop, name)).href);
const apps = await load("mcp-apps.mjs");
const integrations = await load("integrations.mjs");
const oauth = await load("oauth.mjs");
const spans = await load("mcp-spans.mjs");
const out = join(here, "golden");
mkdirSync(out, { recursive: true });
const write = (name, cases) => writeFileSync(join(out, name + ".json"), JSON.stringify(cases));

const attempt = (work) => {
  try {
    return { ok: work() };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
// A seal that shows what was sealed, so the test can tell what was stored and under which name.
const seal = (value, key, kind) => `ref(${kind}|${key}|${value})`;

// ── serverField ──
const fieldCases = [
  [{ name: "files", type: "stdio", command: "npx", args: ["-y", "pkg"], env: { TOKEN: "abc", "BAD NAME": "x" } }, null],
  [{ name: "files", type: "stdio", command: "npx", args: ["-y", "pkg"], env: { TOKEN: "abc" }, cwd: "/tmp/work" }, null],
  [{ name: "remote", type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer xyz", "X-Key": "k" } }, null],
  [{ name: "remote", type: "sse", url: "https://example.com/sse" }, null],
  [{ name: "remote", url: "https://example.com/mcp" }, null],
  [{ name: "remote", type: "http", url: "ftp://example.com/mcp" }, null],
  [{ name: "remote", type: "http", url: "not a url" }, null],
  [{ name: "", type: "stdio", command: "x" }, null],
  [{ name: "a".repeat(49), type: "stdio", command: "x" }, null],
  [{ name: "bad name!", type: "stdio", command: "x" }, null],
  [{ name: "files", type: "stdio" }, null],
  [{ name: "files", type: "stdio", command: "x", args: "nope" }, null],
  [{ name: "files", type: "stdio", command: "x", args: [1, 2] }, null],
  [{ name: "files", type: "stdio", command: "x", env: { A: 1 } }, null],
  [{ name: "files", type: "stdio", command: "x", cwd: "relative/path" }, null],
  [{ name: "files", type: "stdio", command: "x", cwd: "/a\u202eb" }, null],
  [{ name: "remote", type: "http", url: "https://example.com/mcp", oauth: true }, null],
  [{ name: "remote", type: "http", url: "https://example.com/mcp", oauth: { clientId: "cid", clientSecret: "shh", scope: "a b" } }, null],
  [{ name: "remote", type: "http", url: "https://example.com/mcp", oauth: { clientSecret: "shh" } }, null],
  [{ name: "remote", type: "http", url: "https://example.com/mcp", oauth: { clientId: "x".repeat(600) } }, null],
  [{ name: "remote", type: "http", url: "https://example.com/mcp", oauth: true, headers: { Authorization: "Bearer a" } }, null],
  [{ name: "files", type: "stdio", command: "x", exposure: "Deferred" }, null],
  [{ name: "files", type: "stdio", command: "x", exposure: "everything" }, null],
  [{ name: "files", type: "stdio", command: "x", backgroundSync: "deny" }, null],
  [{ name: "files", type: "stdio", command: "x", enabled: false }, null],
  [{ name: "files", type: "stdio", command: "x", args: ["a"] }, { id: "old", name: "files", type: "stdio", command: "x", enabled: true, env: { K: "vault:keep" }, exposure: "direct" }],
  [{ name: "files", type: "stdio", command: "y", env: { K: "" } }, { id: "old", name: "files", type: "stdio", command: "x", enabled: true, env: { K: "vault:keep" } }],
  [{ name: "files", type: "stdio", command: "y", env: { K: "new" } }, { id: "old", name: "files", type: "stdio", command: "x", enabled: true, env: { K: "vault:keep" } }],
  [{ name: "remote", type: "http", url: "https://example.com/mcp", headers: { A: "vault:old" } }, { id: "old", name: "remote", type: "http", url: "https://example.com/mcp", enabled: true, headers: { A: "vault:old" } }],
  [{ name: "remote", type: "http", url: "https://example.com/mcp", exposure: null }, { id: "old", name: "remote", type: "http", url: "https://example.com/mcp", enabled: true, exposure: "direct" }],
  [null, null],
  ["text", null],
];
write("server_field", fieldCases.map(([data, existing]) => ({ data, existing, ...attempt(() => integrations.serverField(data, existing, seal)) })));

// ── parseServers ──
const parseInputs = [
  { mcpServers: { files: { command: "npx", args: ["-y", "pkg"], env: { TOKEN: "abc" } }, "my server": { url: "https://example.com/mcp", headers: { A: "b" } } } },
  { servers: { one: { type: "http", url: "https://example.com/mcp" } } },
  { mcpServers: { "-lead": { command: "x" } } },
  { mcpServers: { a: { command: "x", cwd: "rel" } } },
  { mcpServers: { a: { command: "x", workingDirectory: "/abs" } } },
  { mcpServers: { a: { command: "x", oauth: { clientId: "c" } } } },
  { mcpServers: { a: "text" } },
  { mcpServers: {} },
  {},
  "not json",
  JSON.stringify({ mcpServers: { s: { command: "x" } } }),
  { mcpServers: { "9": { command: "x" }, b: { command: "y" }, "1": { command: "z" } } },
];
const sealFor = (id, name) => (value, key, kind) => `ref(${name}|${kind}|${key}|${value})`;
const unid = (servers) => servers.map((server) => ({ ...server, id: "ID" }));
write("parse_servers", parseInputs.map((input) => ({ input, base: "/base/dir", ...attempt(() => unid(integrations.parseServers(input, "/base/dir", sealFor))) })));

// ── the sign-in rules ──
write("zone", ["localhost", "127.0.0.1", "10.1.2.3", "192.168.0.1", "169.254.1.1", "172.16.0.1", "172.32.0.1", "[::1]", "::1", "fe80::1", "fc00::1", "example.com", "a.local", "printer.lan", "foo.internal", "service.localhost", "100.64.0.1", "0.0.0.0", "8.8.8.8", "::ffff:10.0.0.1", "EXAMPLE.COM"].map((hostname) => ({ hostname, zone: oauth.zone(hostname) })));
const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const token = (claims) => `h.${b64(claims)}.s`;
write("account_of", [
  {},
  { id_token: token({ email: "a@b.c" }) },
  { id_token: token({ email: "  A@B.C  " }) },
  { id_token: token({ preferred_username: "user@x.y" }) },
  { id_token: token({ upn: "up@x.y" }) },
  { id_token: token({ sub: "only" }) },
  { id_token: "garbage" },
  { id_token: "a.b" },
  { id_token: token({ email: "x".repeat(300) }) },
  { id_token: token({ email: 42 }) },
  { id_token: 7 },
].map((reply) => ({ reply, account: oauth.accountOf(reply) ?? null })));
write("entra_reason", [
  ["AADSTS50011: The redirect URI does not match", "Mail"],
  ["AADSTS65001: The user or administrator has not consented", "Mail"],
  ["AADSTS700016: Application not found", "x"],
  ["AADSTS90002: tenant not found", "x"],
  ["AADSTS12345: other", "x"],
  ["invalid_grant", "x"],
  ["", "x"],
  ["AADSTS70000 something. Trace ID: abc", "Name"],
  ["AADSTS500113: No reply address", "Name"],
  ["AADSTS50020: user account does not exist in tenant", "Name"],
].map(([text, name]) => ({ text, name, reason: oauth.entraReason(text, name) ?? null })));
write("challenge_param", [
  ['Bearer resource_metadata="https://a.example/.well-known/x", scope="a b"', "resource_metadata"],
  ['Bearer resource_metadata="https://a.example/.well-known/x", scope="a b"', "scope"],
  ['Bearer error="invalid_token", error_description="expired"', "error_description"],
  ["Bearer scope=read", "scope"],
  ['Bearer SCOPE="up"', "scope"],
  ['Bearer realm="x"', "scope"],
  [null, "scope"],
  ["", "scope"],
  ['Basic realm="a", Bearer scope="b"', "scope"],
  ['Bearer xscope="no", scope="yes"', "scope"],
].map(([header, name]) => ({ header, name, value: oauth.challengeParam(header, name) ?? null })));
write("scheme", [null, "", "  ", "bearer", "BEARER", "Bearer", "  Bearer ", "DPoP", " mac ", "Basic"].map((type) => ({ type, scheme: oauth.scheme(type) })));

// ── timing ──
write("server_timing", ["", "total;dur=12.5", "db;dur=5, app;dur=40", "app;desc=x;dur=3", "dur=7", "cache;desc=hit", "a;dur=abc", "a;dur=-4", "x;dur=1e3", "total;dur=0", "a;dur=2, a;dur=9", "total ; dur = 8", "TOTAL;DUR=4"].map((header) => ({ header, ms: spans.serverTimingMs(header) ?? null })));
write("span_duration", [[100, 90, 3000], [100, 5000, 3000], [100, null, 3000], [1234.6, 1230.2, 3000], [10, -1, 3000], [10, Infinity, 3000], [0, 0, 3000], [4000, 1000, 3000], [4000, 1000, 3000.5], [99.5, 99.4, 3000]].map(([client, server, slack]) => ({ client, server, slack, ...spans.spanDuration(client, server, slack) })));

// ── names and failures ──
write("server_key", [
  { type: "stdio", command: "x" },
  { type: "stdio", command: "x", args: ["a", "b"], env: { K: "vault:1" } },
  { type: "stdio", command: "x", cwd: "/w" },
  { type: "stdio", command: "x", workingDirectory: "/w" },
  { type: "stdio", command: "x", cwd: "/a", workingDirectory: "/b" },
  { type: "http", url: "https://e.com/m", headers: { A: "vault:2" } },
  { type: "http", url: "https://e.com/m", oauth: { clientId: "c" } },
  { type: "http", url: "https://e.com/m", oauth: true },
  { type: "http", url: "https://e.com/m", oauth: false },
  { type: "http", url: "https://e.com/m", oauth: null },
  { type: "http", url: "https://e.com/m", enabled: false, name: "ignored" },
  { name: "n" },
].map((server) => ({ server, key: apps.serverKey(server) })));
const tools = [
  {}, { annotations: { readOnlyHint: true } }, { annotations: { readOnlyHint: true, destructiveHint: true } }, { annotations: { readOnlyHint: true, destructiveHint: false } },
  { annotations: { readOnlyHint: "true" } }, { annotations: { destructiveHint: true } }, { annotations: null }, { annotations: { readOnlyHint: false } },
];
write("safe_to_repeat", tools.map((tool) => ({ tool, safe: apps.safeToRepeat(tool) })));
const results = [
  {}, { content: [] }, { content: [{ type: "text", text: "hi" }] }, { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] },
  { content: [{ type: "image", data: "x", mimeType: "image/png" }] }, { content: [{ type: "audio" }, { type: "text", text: "t" }] },
  { content: [{ type: "resource", resource: { uri: "u", text: "inside" } }] }, { content: [{ type: "resource", resource: { uri: "u", blob: "b" } }] },
  { content: [{ type: "resource_link", uri: "file:///x" }] }, { content: [], structuredContent: { a: 1 } }, { content: [{ type: "text", text: "kept" }], structuredContent: { a: 1 } },
  { structuredContent: { nested: { list: [1, 2, "é"] } } }, { content: "nope" }, { content: [null, 3, { type: "text" }] }, { content: [{ type: "text", text: "" }] },
];
write("result_text", results.map((result) => ({ result, text: apps.resultText(result) })));
const missing = [
  [{ isError: true, content: [{ type: "text", text: "Unknown tool: x" }] }, "x"],
  [{ isError: true, content: [{ type: "text", text: "tool not found" }] }, "x"],
  [{ isError: true, content: [{ type: "text", text: "No such tool" }] }, "x"],
  [{ isError: true, content: [{ type: "text", text: "Tool 'x' not found" }] }, "x"],
  [{ isError: true, content: [{ type: "text", text: "Tool x was not found" }] }, "x"],
  [{ isError: true, content: [{ type: "text", text: "file not found" }] }, "x"],
  [{ isError: true, content: [{ type: "text", text: "Tool error: file not found" }] }, "x"],
  [{ isError: false, content: [{ type: "text", text: "Unknown tool" }] }, "x"],
  [{ isError: true, content: [{ type: "image" }] }, "x"],
  [{ isError: true, content: "Unknown tool" }, "x"],
  [{ isError: true, content: [{ type: "text", text: "unknown tooling" }] }, "x"],
  [{ isError: true, content: [{ type: "text", text: "a.b" }] }, "a.b"],
  [{ isError: true, content: [{ type: "text", text: "Tool a.b not found" }] }, "a.b"],
  [{ isError: true, content: [{ type: "text", text: "Tool axb not found" }] }, "a.b"],
  [{ isError: true, content: [{ type: "text", text: "x".repeat(600) + " Unknown tool" }] }, ""],
];
write("unknown_tool_result", missing.map(([result, name]) => ({ result, name, missing: apps.unknownToolResult(result, name) })));
const failures = [
  { message: "connect ECONNREFUSED 127.0.0.1:1234" },
  { message: "Request timed out" },
  { message: "MCP error -32001: Request timed out", code: "REQUEST_TIMEOUT" },
  { message: "HTTP 401 from https://secret.example/path?key=1", status: 401 },
  { message: "Unauthorized" },
  { message: "port 14010 busy" },
  { message: "see https://a.example/long/path?token=abc and http://b.example:8080/x" },
  { message: "line one\n  line two\ttabbed" },
  { message: "x".repeat(400) },
  { message: "bad url https://" },
  { message: "ETIMEDOUT while reading" },
  { message: "unauthorised access" },
  { message: "" },
];
write("failure_of", failures.map((error) => ({ error, ...apps.failureOf(Object.assign(new Error(error.message), { ...(error.status && { status: error.status }), ...(error.code && { code: error.code }) }), (text) => text.replaceAll("secret", "•••")) })));
const messages = [];
for (const code of ["mcp_unreachable", "mcp_auth", "mcp_timeout", "mcp_outcome_unknown", "mcp_tool_missing", "mcp_protocol", "other"]) {
  for (const server of [{ id: "s1", name: "Files" }, { id: "plugin-mcp:p1:x", name: "Plug" }]) {
    for (const opts of [{ reason: "boom", tool: "t", attempts: 2, seconds: 3 }, { reason: "r", tool: "t", attempts: 1, seconds: 0, composio: true, unsafe: true }, { reason: "", tool: "", attempts: 1, seconds: 12 }]) {
      messages.push({ code, server, opts, text: apps.callErrorMessage(code, server, opts) });
    }
  }
}
write("call_error_message", messages);
write("proxy_name", [["files", "read"], ["My Server", "do thing"], ["a".repeat(40), "b".repeat(40)], ["", ""], ["s", "ü ñ"], ["-x-", "__y__"], ["a/b", "c.d"], ["s".repeat(70), "t"], ["x", "y".repeat(80)]].map(([server, tool]) => ({ server, tool, name: apps.proxyName(server, tool) })));
write("view_of", [
  {}, { _meta: { ui: { resourceUri: "ui://a/b" } } }, { _meta: { "ui/resourceUri": "ui://legacy" } }, { _meta: { ui: { resourceUri: "http://x" } } },
  { _meta: { ui: { resourceUri: "ui://" + "x".repeat(2100) } } }, { _meta: { ui: { resourceUri: 5 } } }, { _meta: { ui: { resourceUri: "ui://new" }, "ui/resourceUri": "ui://old" } },
].map((tool) => ({ tool, view: apps.viewOf(tool) })));
write("visibility", [
  {}, { _meta: { ui: { visibility: ["model"] } } }, { _meta: { ui: { visibility: ["app"] } } }, { _meta: { ui: { visibility: ["model", "app"] } } }, { _meta: { ui: { visibility: [] } } },
  { _meta: { ui: { visibility: ["other"] } } }, { _meta: { ui: { visibility: "model" } } }, { _meta: { ui: { visibility: ["x", "app"] } } },
].map((tool) => ({ tool, set: [...apps.visibilityOf(tool)].sort() })));
console.log("golden written to", out);
