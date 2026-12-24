// Writes the golden vectors the Rust tests replay: what the real modules of desktop/desktop answer for a list of inputs.
// Run from anywhere: /opt/homebrew/opt/node@24/bin/node rust/crates/bk-mcpapps/tests/generate.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../../../../desktop/desktop");
const apps = await import(pathToFileURL(join(desktop, "mcp-apps.mjs")).href);
const out = join(here, "golden");
mkdirSync(out, { recursive: true });
const write = (name, cases) => writeFileSync(join(out, name + ".json"), JSON.stringify(cases));

// ── viewCsp ──
const host = (n) => `https://${"a".repeat(n)}.example.com`;
const cspInputs = [
  undefined,
  null,
  {},
  "text",
  { resourceDomains: "https://a.example.com", connectDomains: 5 },
  { resourceDomains: ["https://api.example.com", "wss://live.example.com", "http://plain.example.com", "*", "https://a.example.com/path"], connectDomains: ["wss://live.example.com", "https://api.example.com", "ws://x.example.com"] },
  { resourceDomains: ["https://cdn.example.com", "https://CDN.example.com", "https://cdn.example.com/", "  https://cdn.example.com//  "] },
  { resourceDomains: ["https://*.example.com", "https://*.co.uk", "https://*.com", "https://*.abc.de", "https://*.shop.co.uk", "https://*.a.b"] },
  { resourceDomains: ["https://localhost", "https://127.0.0.1", "https://10.0.0.1:8443", "https://printer.local", "https://nas.lan", "https://db.internal", "https://x.localhost", "https://router.home.arpa", "https://a.test", "https://a.invalid", "https://example.com"] },
  { connectDomains: ["https://api.example.com:443", "wss://live.example.com:443", "https://api.example.com:8443", "wss://live.example.com:80", "https://api.example.com:99999", "https://api.example.com:", "https://api.example.com:0"] },
  { resourceDomains: ["https://a.example.com:443", "https://a.example.com"] },
  { resourceDomains: [1, null, {}, ["https://a.example.com"], "https://ok.example.com"] },
  { resourceDomains: Array.from({ length: 20 }, (_, i) => `https://h${i}.example.com`) },
  { resourceDomains: Array.from({ length: 20 }, () => "https://same.example.com") },
  { connectDomains: Array.from({ length: 20 }, (_, i) => (i % 2 ? `wss://h${i}.example.com` : `https://h${i}.example.com`)) },
  { resourceDomains: ["https://" + "a".repeat(180) + ".com", "https://" + "a".repeat(190) + ".com", "https://" + "a".repeat(200) + ".com"] },
  { resourceDomains: [host(1), host(60), "https://a_b.example.com", "https://a b.example.com", "https://ünï.example.com", "https://a.example.com?x=1", "https://a.example.com#f", "https://user@a.example.com"] },
  { resourceDomains: ["HTTPS://A.EXAMPLE.COM", "Https://B.Example.Com"], connectDomains: ["WSS://C.EXAMPLE.COM"] },
  { resourceDomains: ["https://a.b.c.d.example.com", "https://-a.example.com", "https://a-.example.com", "https://a..example.com", "https://.example.com", "https://example"] },
  { resourceDomains: ["https://1.2.3.4", "https://1.2.3", "https://999.1", "https://1.example.com", "https://1.2"] },
  { resourceDomains: ["https://*.*.example.com", "https://*example.com", "https://*.a.com", "https://*.ab.cd", "https://*.abcd.cd"] },
  { resourceDomains: ["https://a.example.com\n", "https://a.example.com\t", "\nhttps://b.example.com"] },
];
write("view_csp", cspInputs.map((csp) => ({ csp: csp === undefined ? { __absent: true } : csp, out: apps.viewCsp(csp) })));

// ── what a window may load: the matcher `reaches` applies to a card's declared origins ──
// Copied from McpApps.reaches (mcp-apps.mjs), which reads the origins from a card on disk.
const reaches = (allowed, address) => {
  try {
    const url = new URL(address);
    return allowed.some((origin) => {
      const [scheme, host] = origin.split("://");
      if (url.protocol !== scheme + ":") return false;
      const [name, port = ""] = host.split(/:(?=\d+$)/);
      if (port !== url.port) return false;
      return name.startsWith("*.") ? url.hostname.endsWith(name.slice(1)) && url.hostname.length > name.length - 1 : url.hostname === name.toLowerCase();
    });
  } catch {
    return false;
  }
};
const origins = ["https://cdn.example.com", "https://*.assets.example.com", "wss://live.example.com", "https://api.example.com:8443", "https://MiXed.example.com"];
const addresses = [
  "https://cdn.example.com/a.js", "https://cdn.example.com:443/a.js", "https://cdn.example.com:8443/a.js", "http://cdn.example.com/a.js", "https://CDN.example.com/x",
  "https://x.assets.example.com/a.png", "https://assets.example.com/a.png", "https://a.b.assets.example.com/a.png", "https://evilassets.example.com/a.png", "https://x.assets.example.com.evil.com/a.png",
  "wss://live.example.com/socket", "ws://live.example.com/socket", "https://live.example.com/socket", "https://api.example.com:8443/v1", "https://api.example.com/v1", "https://api.example.com:9/v1",
  "https://mixed.example.com/", "data:text/plain,hi", "not a url", "", "https://cdn.example.com@evil.com/", "https://evil.com/?https://cdn.example.com", "https://.assets.example.com/",
];
write("reaches", addresses.map((address) => ({ origins, address, reaches: reaches(origins, address) })));

// ── names and tools the views module shares with the hub ──
const viewTools = [
  {}, { _meta: { ui: { resourceUri: "ui://a/b" } } }, { _meta: { "ui/resourceUri": "ui://legacy" } }, { _meta: { ui: { resourceUri: "http://x" } } },
  { _meta: { ui: { resourceUri: "ui://" + "x".repeat(2043) } } }, { _meta: { ui: { resourceUri: "ui://" + "x".repeat(2044) } } }, { _meta: { ui: { resourceUri: 5 } } },
  { _meta: { ui: { resourceUri: "ui://new" }, "ui/resourceUri": "ui://old" } }, null, { _meta: null },
];
write("view_of", viewTools.map((tool) => ({ tool, view: apps.viewOf(tool) ?? null })));
const visible = [
  {}, null, { _meta: { ui: { visibility: ["model"] } } }, { _meta: { ui: { visibility: ["app"] } } }, { _meta: { ui: { visibility: ["model", "app"] } } }, { _meta: { ui: { visibility: [] } } },
  { _meta: { ui: { visibility: ["other"] } } }, { _meta: { ui: { visibility: "model" } } }, { _meta: { ui: { visibility: ["x", "app"] } } }, { _meta: { ui: { visibility: ["app", "app"] } } },
];
write("visibility", visible.map((tool) => ({ tool, set: [...apps.visibilityOf(tool)].sort() })));
write("proxy_name", [["files", "read"], ["My Server", "do thing"], ["a".repeat(40), "b".repeat(40)], ["", ""], ["s", "ü ñ"], ["-x-", "__y__"], ["a/b", "c.d"], ["s".repeat(70), "t"], ["x", "y".repeat(80)]].map(([server, tool]) => ({ server, tool, name: apps.proxyName(server, tool) })));
write("safe_to_repeat", [
  {}, { annotations: { readOnlyHint: true } }, { annotations: { readOnlyHint: true, destructiveHint: true } }, { annotations: { readOnlyHint: true, destructiveHint: false } },
  { annotations: { readOnlyHint: "true" } }, { annotations: { destructiveHint: true } }, { annotations: null }, { annotations: { readOnlyHint: false } }, null,
].map((tool) => ({ tool, safe: apps.safeToRepeat(tool) })));
write("result_text", [
  {}, { content: [] }, { content: [{ type: "text", text: "hi" }] }, { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] },
  { content: [{ type: "image", data: "x", mimeType: "image/png" }] }, { content: [{ type: "audio" }, { type: "text", text: "t" }] },
  { content: [{ type: "resource", resource: { uri: "u", text: "inside" } }] }, { content: [{ type: "resource", resource: { uri: "u", blob: "b" } }] },
  { content: [], structuredContent: { a: 1 } }, { content: [{ type: "text", text: "kept" }], structuredContent: { a: 1 } }, { content: "nope" }, { content: [null, 3, { type: "text" }] },
].map((result) => ({ result, text: apps.resultText(result) })));
write("unknown_tool_result", [
  [{ isError: true, content: [{ type: "text", text: "Unknown tool: x" }] }, "x"],
  [{ isError: true, content: [{ type: "text", text: "Tool 'x' not found" }] }, "x"],
  [{ isError: true, content: [{ type: "text", text: "file not found" }] }, "x"],
  [{ isError: false, content: [{ type: "text", text: "Unknown tool" }] }, "x"],
  [{ isError: true, content: [{ type: "text", text: "Tool axb not found" }] }, "a.b"],
].map(([result, name]) => ({ result, name, missing: apps.unknownToolResult(result, name) })));

// ── how a connection dropped under a view's call ──
const errors = [
  { status: 404 }, { status: 500 }, { status: 401 }, { code: "NOT_CONNECTED" }, { code: "ECONNREFUSED" }, { cause: { code: "ECONNREFUSED" } }, { code: "CONNECTION_CLOSED" }, { code: "SEND_FAILED" },
  { cause: { code: "ECONNRESET" } }, { cause: { code: "UND_ERR_SOCKET" } }, { name: "TypeError", message: "fetch failed" }, { name: "TypeError", message: "other" }, { message: "plain" }, { code: "REQUEST_TIMEOUT" },
];
const dropCases = [];
for (const spec of errors) {
  for (const session of [null, "s1"]) {
    const error = Object.assign(new Error(spec.message ?? "boom"), { ...(spec.name && { name: spec.name }) }, { ...spec, message: spec.message ?? "boom" });
    dropCases.push({ error: spec, session: session !== null, drop: apps.dropOf(error, { session }) });
  }
}
write("drop_of", dropCases);
console.log("golden written to", out);
