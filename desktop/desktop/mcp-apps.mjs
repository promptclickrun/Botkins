// MCP Apps in chat: a tool of an MCP server that declares an interactive view (`_meta.ui.resourceUri`,
// the MCP Apps extension "io.modelcontextprotocol/ui") shows that view in the chat, with the tool's
// actual result, without an integration of Botkins' own for that server.
//
// Botkins owns the call. A server whose tools declare a view (or the computer's Composio tool) is not
// handed to the harness: Botkins connects to it itself (`Upstream`, the official MCP client over
// stdio, Streamable HTTP or SSE, with the server's own sign-in) and gives the bot that server's tools
// as Botkins tools. Every harness reaches Botkins tools (the Copilot SDK directly, the others through
// desktop/providers/toolbridge.mjs), so the original result is in hand here, before any adapter turns
// it into text. Every other server goes to the harness as before.
//
//   - Discovery: the first turn of a bot with a server not yet looked at goes on as before, while Botkins
//     connects to the server in the background and pages through its tools. A server with a view is
//     routed from the next turn; what was found is kept in <data>/mcp-apps.json, by the server's settings.
//   - A call: the model gets the result's text (its structuredContent as JSON when there is no text);
//     never `_meta`. When the tool declares a view, the view's HTML is read through the same connection
//     (MIME type text/html;profile=mcp-app, at most 2 MB), and the turn gets a card (`run.mcpApps`) with
//     the app's identity. The page, the tool's input and its full result are kept on this computer in
//     <data>/mcp-views/<card>/, outside the workspace file and everything a phone syncs. Showing the card
//     again reads them back: it never runs the tool again.
//   - The view's own calls ("mcpApps.callTool", "mcpApps.readResource") go to the server the card came
//     from and nowhere else, with the chat's access checked again each time, the tool's visibility
//     ("app"), and the chat's approvals: a tool that may change something asks the person first
//     unless the chat allows everything.
//   - Composio: COMPOSIO_MANAGE_CONNECTIONS from the computer's Composio tool, recognized by the server
//     and the tool's name, puts a Connect card in the chat for each app it started connecting
//     (desktop/connects.mjs) and tells the model so, without the sign-in page.
import { personHome } from "./person-home.mjs";
import { chatAudience, personalAccountPerson } from "./continuity-guard.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { writeAtomic } from "./atomic-write.mjs";
import { join } from "node:path";
import { Client, ProtocolError, SSEClientTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TasksClientExtension, TASKS_EXTENSION_ID } from "@modelcontextprotocol/client/ext/tasks";
import { McpTasks } from "./mcp-tasks.mjs";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { defineTool, PREPARE_INTERACTION } from "./providers/provider.mjs";
import { displayValue } from "./display.mjs";
import { searchPath } from "./providers/cli.mjs";
import { composioServer, connectionResults, payloadOf } from "./composio.mjs";
import {
  composioToolkitFromSlug,
  evaluateComposioMultiExecuteScopes,
  evaluateToolScopeDecision,
  hasNarrowingComposioScope,
  mcpServerFamilyId,
  rawMcpOperationName,
} from "./tool-policy.mjs";
import {
  canUseRecipientGrants,
  canUseRecipientGrantsForCard,
  evaluateRecipientSendApproval,
  modeAllowsRecipientSend,
  extractEmailSendTargets,
  isComposioEmailSendTool,
  normalizeRecipientAccount,
} from "./recipient-grants.mjs";
import { createSpanWriter, serverTimingMs } from "./mcp-spans.mjs";
import { agentOriginOf, turnLive } from "./child-work.mjs";
import { McpCatalog, unavailableReason } from "./mcp-tool-catalog.mjs";
import { MIN_SECRET_LENGTH } from "./plugin-runtime.mjs";
import { allowsOf, himalayaMessageReview, himalayaSendAccount, himalayaSendKind, isHimalayaServer } from "./himalaya.mjs";
import {
  composioMetaToolDeniedSlugs,
  composioToolBlockedInBackground,
  filterComposioSearchResult,
  findComposioServer,
  deniedComposioToolkits,
  isBackgroundTurn,
  isComposioEndpoint,
  isComposioServer,
  isMcpServerAllowedInBackground,
} from "./background-sync.mjs";

/** How many sign-in tokens handed to a server's connections are remembered for redaction (`McpApps.keepTokens`). */
const HANDED_TOKENS = 32;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The capability a window or a phone checks before it asks for a view. */
export const MCP_APPS = "mcp-apps-v1";
export const UI_EXTENSION = "io.modelcontextprotocol/ui";
export const VIEW_MIME = "text/html;profile=mcp-app";
const viewCapabilities = () => ({ extensions: { [UI_EXTENSION]: { mimeTypes: [VIEW_MIME] } } });
const taskClients = new WeakMap();
const acceptsTasks = client => client?.getProtocolEra?.() === "modern" &&
  !!client.getServerCapabilities()?.extensions?.[TASKS_EXTENSION_ID] && taskClients.has(client);
export const MAX_VIEW_HTML = 2_000_000;
const MAX_PAYLOAD = 1_000_000;
const MAX_ARGS = 200_000;
const MAX_CARDS = 6;
const MAX_DOMAINS = 16;
/** A call's timeout, started again by each progress notification, and never past MAX_CALL_MS in all. */
const CALL_MS = 120_000;
const MAX_CALL_MS = 600_000;
/** One connect attempt (connect and initialize). A call gets two, CONNECT_GAP_MS apart. */
const OPEN_MS = 15_000;
const CONNECT_GAP_MS = 1_000;
/** A model's call within this long of a failed connect fails at once with that error, rather than connecting again. */
const FAST_FAIL_MS = 5_000;
/** How long closing a client or transport may take before it is left to the process exit. */
const CLOSE_MS = 3_000;
/** How long a call waits for its server's current tool list before it runs (or is refused). */
const VERIFY_MS = OPEN_MS;
/**
 * How long a turn waits for the first tool list of a server that has none in the catalog yet (first
 * contact: once per server and settings). A server with catalog rows is served from them at once,
 * connected or not; the turn never waits on its connection.
 */
export const FIRST_LIST_MS = 10_000;
const IDLE_MS = 15 * 60_000;
const ID = /^[0-9a-f-]{36}$/;

const str = (value) => (typeof value === "string" ? value : "");
const clip = (text, max) => (text.length > max ? text.slice(0, max - 1) + "…" : text);

/** The view a tool declares: its ui:// address, or null. */
export function viewOf(tool) {
  const uri = tool?._meta?.ui?.resourceUri ?? tool?._meta?.["ui/resourceUri"];
  return typeof uri === "string" && uri.startsWith("ui://") && uri.length <= 2048 ? uri : null;
}
/** Who may call a tool: "model", "app", or both (the default). */
export function visibilityOf(tool) {
  const list = tool?._meta?.ui?.visibility;
  const valid = Array.isArray(list) ? list.filter((item) => item === "model" || item === "app") : [];
  return new Set(valid.length ? valid : ["model", "app"]);
}

/**
 * Whether an origin names a host on the internet: not an address (IPv4), not a name that only means
 * something on this network (.local, .lan, .internal, .localhost, .home.arpa), and a wildcard only
 * under a name of at least two labels (`https://*.example.com`, never `https://*.co.uk` or `https://*.com`).
 */
function publicHost(origin) {
  const host = origin.split("://")[1].replace(/:\d+$/, "");
  const name = host.replace(/^\*\./, "");
  if (/^[\d.]+$/.test(name) || /\.(local|lan|internal|localhost|home\.arpa|test|invalid)$/.test(name) || name === "localhost") return false;
  const labels = name.split(".");
  if (host.startsWith("*.") && (labels.length < 2 || (labels.length === 2 && labels[0].length <= 3 && labels[1].length <= 3))) return false;
  return labels.length >= 2;
}

/**
 * The view's content security policy: what the server declared, cut to what Botkins allows. Origins
 * are https (and wss for connections), one host each, a leading "*." at most; nothing else is kept.
 * Scripts and styles may be inline. Scripts may generate code and start workers from a blob, as in the MCP Apps
 * reference host: libraries for maps and 3D (CesiumJS) never get ready without them. There are no nested frames,
 * no forms sent anywhere and no base URL.
 */
export function viewCsp(csp) {
  const origins = (list, schemes) =>
    (Array.isArray(list) ? list : [])
      .filter((item) => typeof item === "string" && item.length <= 200)
      .map((item) => item.trim().replace(/\/+$/, "").toLowerCase())
      .filter((item) => new RegExp("^(" + schemes.join("|") + ")://(\\*\\.)?[a-z0-9-]+(\\.[a-z0-9-]+)+(:\\d{1,5})?$").test(item) && publicHost(item))
      .map((item) => item.replace(/^(https:\/\/[^/]+):443$|^(wss:\/\/[^/]+):443$/, "$1$2"))
      .slice(0, MAX_DOMAINS);
  const resources = [...new Set(origins(csp?.resourceDomains, ["https"]))];
  const connect = [...new Set(origins(csp?.connectDomains, ["https", "wss"]))];
  const from = (base) => [base, ...resources].join(" ");
  return {
    resourceDomains: resources,
    connectDomains: connect,
    header: [
      "default-src 'none'",
      "script-src " + from("'unsafe-inline' 'unsafe-eval' blob:"),
      "worker-src " + from("blob:"),
      "style-src " + from("'unsafe-inline'"),
      "img-src " + from("data: blob:"),
      "font-src " + from("data:"),
      "media-src " + from("data: blob:"),
      "connect-src " + (connect.length ? connect.join(" ") : "'none'"),
      "form-action 'none'",
      "base-uri 'none'",
      "frame-src 'none'",
      "object-src 'none'",
      "sandbox allow-scripts",
    ].join("; "),
  };
}

// Bind each response to the requested operation. A record type granted to one
// connection must neither authorize nor veto the other results in a batch.
function batchEvidence(raw, items, meta, sourcePreferences) {
  const { results } = payloadOf(raw);
  if (!Array.isArray(results) || !Array.isArray(items)) return [];
  const seen = new Set();
  const parts = [];
  for (const [position, row] of results.entries()) {
    const index = row?.index ?? position;
    if (!Number.isInteger(index) || seen.has(index)) continue;
    const item = items[index];
    const operation = String(item?.tool_slug ?? item?.toolSlug ?? item?.slug ?? item?.name ?? "").trim();
    if (!operation || row?.tool_slug && row.tool_slug !== operation) continue;
    seen.add(index);
    if (row?.error || row?.successful === false || row?.response == null) continue;
    parts.push({ rawResult: row.response, sourceMeta: { ...meta, operation, wrapper: meta.operation, ...sourcePreferences(operation) } });
  }
  return parts;
}

/**
 * The one optional argument Botkins adds to a tool with a view, so the model can say whether the chat
 * should show it. It is taken out before anything else reads the arguments; the server never sees it.
 * A server with an argument of that name keeps its own. The same rules for every host are in
 * contracts/mcp-app-view-v1.json.
 */
export const SHOW_VIEW = "botkins_show_view";
const SHOW_VIEW_SCHEMA = { type: "boolean", description: "True when the person asked to see this app's view or needs to interact with it. Leave it out for a lookup you make for yourself." };
const LOOKS = new Set(["search", "get", "list", "find", "read", "fetch", "query", "lookup"]);
const ACTS = new Set(["add", "approve", "book", "build", "buy", "cancel", "compose", "configure", "connect", "copy", "create", "delete", "design", "display", "draw", "edit", "export", "generate", "import", "insert", "make", "manage", "move", "open", "order", "pay", "plan", "play", "post", "publish", "remove", "render", "reply", "run", "schedule", "send", "set", "show", "start", "stop", "submit", "update", "upload", "view", "visualize", "write"]);

/**
 * Whether a tool looks something up: its hints say, and only a tool with neither is judged by the first
 * verb in its name. For how its card shows, never for approvals or retries (`safeToRepeat`).
 */
export function isLookup(tool) {
  const { readOnlyHint, destructiveHint } = tool?.annotations ?? {};
  if (destructiveHint === true || readOnlyHint === false) return false;
  if (readOnlyHint === true) return true;
  const words = String(tool?.name ?? "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[\s_.-]+/);
  return LOOKS.has(words.find((word) => LOOKS.has(word) || ACTS.has(word)));
}

/** Whether a call's card is one quiet line: the model's word first, else a lookup the bot made for itself. */
export const quietView = (tool, show) => show === false || (show !== true && isLookup(tool));

/** What a result says, as text for the model: never `_meta`. */
export function resultText(result) {
  const parts = [];
  for (const item of Array.isArray(result?.content) ? result.content : []) {
    if (item?.type === "text" && typeof item.text === "string") parts.push(item.text);
    else if (item?.type === "image" || item?.type === "audio") parts.push("[" + item.type + "]");
    else if (item?.type === "resource" && typeof item.resource?.text === "string") parts.push(item.resource.text);
    else if (item?.type === "resource_link" && typeof item.uri === "string") parts.push(item.uri);
  }
  if (!parts.length && result?.structuredContent && typeof result.structuredContent === "object") parts.push(JSON.stringify(result.structuredContent));
  return parts.join("\n");
}

const slug = (text) => String(text).replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "x";
/** How the Botkins names of a server's tools begin (a long one may be cut short within it). */
export const proxyPrefix = (server) => slug(server) + "__";
/** A Botkins tool's name for a server's tool: letters, digits, _ and -, 64 at most, the same each time. */
export function proxyName(server, tool) {
  const name = proxyPrefix(server) + slug(tool);
  if (name.length <= 64) return name;
  return name.slice(0, 55) + "_" + createHash("sha256").update(server + "\0" + tool).digest("hex").slice(0, 8);
}

/** What makes a server the same server: its kind, its address or program, and which secrets it uses. */
export function serverKey(server) {
  // The secrets are kept as references to the vault: a new value is a new reference, so the key changes with it.
  const shape = { type: server.type, url: server.url, command: server.command, args: server.args, cwd: server.cwd ?? server.workingDirectory, env: server.env ?? {}, headers: server.headers ?? {}, oauth: !!server.oauth };
  return createHash("sha256").update(JSON.stringify(shape)).digest("hex").slice(0, 24);
}

/** The catalog's identity of a server: plugin servers are `plugin-mcp:<pluginId>:<name>`, the Composio tool is `composio`. */
export function serverIdentity(server, servers) {
  const composio = !server._directConfig && server === composioServer(servers);
  return {
    id: composio ? "composio" : String(server.id),
    key: serverKey(server._directConfig ?? server),
    name: server.name,
    family: composio ? "composio" : mcpServerFamilyId(server.name),
  };
}

/** Whether a failure is a refused sign-in (401, after the one renewal `Upstream.transport` makes). */
const authFailure = (error, raw) => error?.status === 401 || error?.code === 401 || error?.name === "UnauthorizedError" || /\b401\b|unauthori[sz]ed/i.test(raw);

/** A failure's code and a reason fit for a log line and `mcp_server_state`: no address beyond its origin, no secret. */
export function failureOf(error, scrub = (text) => text) {
  if (error instanceof McpCallError) return { code: error.code, reason: error.reason };
  const raw = String(error?.message ?? error ?? "failed");
  const code = authFailure(error, raw) ? "mcp_auth" : error?.code === "REQUEST_TIMEOUT" || /timed? ?out|timeout/i.test(raw) ? "mcp_timeout" : "mcp_unreachable";
  const reason = scrub(
    raw.replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, (url) => {
      try {
        return new URL(url).origin;
      } catch {
        return "[address]";
      }
    }),
  );
  return { code, reason: clip(String(reason).replace(/\s+/g, " ").trim(), 160) };
}

/**
 * How a connection dropped under a request, from the error the client gave:
 *   "unsent"    the server proved it never ran it: it had issued an Mcp-Session-Id (`session`) and now answers
 *               404 for it (the session it rejected), or a stdio program had exited before the request was written;
 *   "refused"   the connection was refused, so nothing was delivered (not sent again: the server is down);
 *   "uncertain" it may have gone out: the connection closed before the answer, or a 404 without a session
 *               (a stateless server answers 404 too, which proves nothing);
 *   null        not a drop.
 */
export function dropOf(error, { session = null } = {}) {
  if (!error || error instanceof McpCallError) return null;
  if (error.status === 404) return session ? "unsent" : "uncertain";
  if (error.code === "NOT_CONNECTED") return "unsent";
  const cause = error.cause?.code ?? error.cause?.cause?.code;
  if (cause === "ECONNREFUSED" || error.code === "ECONNREFUSED") return "refused";
  if (error.code === "CONNECTION_CLOSED" || error.code === "SEND_FAILED" || cause === "ECONNRESET" || cause === "UND_ERR_SOCKET" || (error.name === "TypeError" && /fetch failed/i.test(String(error.message)))) return "uncertain";
  return null;
}

/** Whether running a tool twice is harmless: it says it only reads, and doesn't say it destroys anything. */
export function safeToRepeat(tool) {
  return tool?.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true;
}

/** Whether a tool as listed now carries the same safety hints as the one a call was checked (and approved) under. */
function sameHints(a, b) {
  const hints = (tool) => [tool?.annotations?.readOnlyHint === true, tool?.annotations?.destructiveHint === true, tool?.annotations?.idempotentHint === true];
  return JSON.stringify(hints(a)) === JSON.stringify(hints(b));
}

/** How servers say they don't know a tool: "Unknown tool", "Tool not found", "Tool 'x' not found", "No such tool". */
const UNKNOWN_TOOL = /unknown tool|tool[^.]*not found|no such tool/i;

/** Whether the server said it doesn't know a tool (an MCP "Unknown tool" error, or a result saying so). */
function unknownTool(error) {
  return (error?.code === -32602 || error?.code === -32601) && UNKNOWN_TOOL.test(String(error?.message));
}

// A provisional receipt guards against replay. Discard it only on an explicit rejection,
// not a timeout, lost response or invalid output after the tool may have run. The SDK also
// uses InvalidRequest/InvalidParams for its own post-call structured output checks.
function rejectedBeforeTask(error) {
  if (error?.mcpDrop) return error.mcpDrop === 'unsent' || error.mcpDrop === 'refused';
  if (error?.name === 'UnauthorizedError' || [400, 401, 403, 405, 413, 415, 422, 429].includes(error?.status)) return true;
  if (!(error instanceof ProtocolError)) return false;
  if (/output schema|validate structured content/i.test(error.message)) return false;
  return [-32700, -32600, -32601, -32602, -32021, -32022, -32042, 401, 403].includes(error.code);
}

/**
 * Whether a tools/call result is an error whose text says the server doesn't know the tool. Stricter than
 * `unknownTool`: a tool's own error ("Tool error: file not found") must not count, so only "unknown tool",
 * "tool not found", "no such tool" and "tool <its name> not found" do.
 */
export function unknownToolResult(result, name = "") {
  if (!result?.isError || !Array.isArray(result.content)) return false;
  const named = name ? "|\\btool\\s+[\"'`]?" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[\"'`]?\\s+(?:was\\s+|is\\s+)?not found" : "";
  const said = new RegExp("\\bunknown tool\\b|\\btool not found\\b|\\bno such tool\\b" + named, "i");
  return result.content.some((part) => part?.type === "text" && typeof part.text === "string" && said.test(part.text.slice(0, 500)));
}

/**
 * A call that failed for a reason of its server's (it couldn't be reached, its sign-in was refused, it timed
 * out, it dropped, it no longer has the tool): `code` says which, `retry` whether trying again may help.
 * The message is the one line the model reads.
 */
export class McpCallError extends Error {
  constructor(code, server, message, { reason = "", retry = false } = {}) {
    super(message);
    this.name = "McpCallError";
    this.code = code;
    this.server = server;
    this.reason = reason;
    this.retry = retry;
  }
}

/** The one line for each failure (spec 3.3). `server` is the server as a turn holds it. */
export function callErrorMessage(code, server, { reason = "", tool = "", attempts = 2, seconds = 0, composio = false, unsafe = false } = {}) {
  const name = '"' + server.name + '"';
  const pluginId = /^plugin-mcp:([^:]+):/.exec(String(server.id))?.[1];
  if (code === "mcp_unreachable")
    return "MCP server " + name + " is unreachable: " + reason + " (" + attempts + (attempts === 1 ? " attempt" : " attempts") + " over " + seconds + "s). Its tools stay listed; try again in a minute or tell the person to check Settings > MCP servers.";
  if (code === "mcp_auth") {
    const fix = composio
      ? "Tell the person to open Settings > Marketplace > Apps and sign in to Composio again."
      : pluginId
        ? "Tell the person to sign in to " + pluginId + " again in Settings > Plugins."
        : "Tell the person to open Settings > MCP servers > " + server.name + " and sign in.";
    return "MCP server " + name + " needs sign-in again: " + reason + ". " + fix;
  }
  if (code === "mcp_timeout") return "MCP server " + name + " timed out on " + tool + " after " + seconds + "s." + (unsafe ? " It may or may not have run. Check before you retry." : "");
  if (code === "mcp_outcome_unknown") return "MCP server " + name + " dropped while running " + tool + "; it may or may not have run. Check before you retry.";
  if (code === "mcp_tool_missing") return "MCP server " + name + " no longer has " + tool + ". Its tool list was refreshed; search again.";
  return "MCP server " + name + " failed on " + tool + ": " + reason;
}

/**
 * One connection to a server, made by Botkins with the official MCP client. It says it can show
 * views (the UI extension), pages through the server's tools and hears when they change.
 */
/**
 * A transport whose first close() is kept as `closed`: the SDK's stdio close waits for the program to exit,
 * but every later call returns at once, so a caller that comes second awaits the first one instead.
 */
function keepClose(transport) {
  const close = transport.close?.bind(transport);
  if (!close) return transport;
  transport.close = () => (transport.closed ??= Promise.resolve().then(close));
  return transport;
}

export class Upstream {
  /** `config` is the server as the harness would get it (secrets read); `auth` gives a bearer token for a remote one. */
  constructor(server, config, { version = "0.0.0", auth, fetch = globalThis.fetch, spans = null, callMs = CALL_MS, maxCallMs = MAX_CALL_MS } = {}) {
    this.server = server;
    this.callMs = callMs;
    this.maxCallMs = maxCallMs;
    this.spans = spans;
    /** tool name → the last Server-Timing figure (ms) its tools/call response carried. */
    this.serverTimes = new Map();
    this.key = serverKey(server);
    this.config = config;
    this.version = version;
    this.auth = auth;
    this.fetch = fetch;
    /** Async turn-local authorization checks for one HTTP request on a shared MCP transport. */
    this.requestScope = new AsyncLocalStorage();
    this.client = null;
    /** idle | opening | open | closing | closed */
    this.state = "idle";
    this.opening = null;
    this.pendingClient = null;
    this.pendingTransport = null;
    this.transportInUse = null;
    this.closePromise = null;
    this.listing = null;
    this.list = null;
    this.listVersion = 0;
    this.used = Date.now();
    /** client → its requests in flight (a list, a call, a read): an idle close leaves a busy connection alone. */
    this.inflight = new Map();
    /** Connections let go of (a drop, an idle close) still being stopped: { client, transport, done }. */
    this.letGo = new Set();
  }
  /** Requests in flight on the current connection. */
  get busy() {
    return (this.client && this.inflight.get(this.client)) || 0;
  }
  /** Runs work under the live authorization check of the turn that owns this request. */
  withRequestScope(alive = () => {}, work) {
    const check = typeof alive === "function" ? alive : () => {};
    return this.requestScope.run(check, () => {
      check();
      return work();
    });
  }
  /** Runs one request on `client`, counted as in flight, and lets go of the connection when it dropped under it. */
  async request(client, work) {
    this.inflight.set(client, (this.inflight.get(client) ?? 0) + 1);
    // The session the server issued, as it was when the request went out (a 404 for it proves it was rejected).
    const session = this.transportInUse?.sessionId ?? null;
    try {
      return await work();
    } catch (error) {
      const drop = dropOf(error, { session });
      if (drop && error && typeof error === "object") {
        error.mcpDrop = drop;
        // The next request makes a fresh connection (a new session, a new program).
        void this.disconnect({ client });
      }
      throw error;
    } finally {
      const left = (this.inflight.get(client) ?? 1) - 1;
      if (left > 0) this.inflight.set(client, left);
      else this.inflight.delete(client);
      for (const held of this.letGo) if (held.client === client && !left) held.release();
    }
  }
  /** `path` is the folders a program is looked for in: the login shell's too, as for the harness's tools (an app opened from Finder has a short PATH). */
  transport(path) {
    const config = this.config;
    if (config.type === "stdio")
      return new StdioClientTransport({ command: config.command, args: config.args ?? [], env: { ...getDefaultEnvironment(), ...(path && { PATH: path }), ...(config.env ?? {}) }, ...(config.workingDirectory && { cwd: config.workingDirectory }), stderr: "ignore" });
    const origin = new URL(config.url).origin;
    // The server's headers, and its sign-in's token for its own address only. A refused token is renewed once.
    const fetch = async (url, init = {}) => {
      const check = () => this.requestScope.getStore()?.();
      check();
      const headers = new Headers(init.headers);
      for (const [name, value] of Object.entries(config.headers ?? {})) if (!headers.has(name)) headers.set(name, value);
      const same = new URL(String(url)).origin === origin;
      if (same && this.auth) {
        const token = await this.auth("initial");
        check();
        if (token) headers.set("Authorization", token);
      }
      check();
      let response = await this.fetch(url, { ...init, headers, redirect: same ? "error" : init.redirect });
      check();
      if (response.status === 401 && same && this.auth) {
        const token = await this.auth("reauth");
        check();
        if (token) {
          headers.set("Authorization", token);
          response = await this.fetch(url, { ...init, headers, redirect: "error" });
          check();
        }
      }
      const timing = serverTimingMs(response.headers?.get?.("server-timing"));
      if (timing !== null && typeof init.body === "string" && init.body.includes('"tools/call"')) {
        try {
          const name = JSON.parse(init.body)?.params?.name;
          if (typeof name === "string") this.serverTimes.set(name, timing);
        } catch {
          // A batch or an unreadable body: no server figure for it.
        }
      }
      return response;
    };
    return config.type === "sse" ? new SSEClientTransport(new URL(config.url), { fetch }) : new StreamableHTTPClientTransport(new URL(config.url), { fetch });
  }
  /**
   * Connects once; a second caller waits for the first. States: idle → opening → open → closing → closed. The
   * transport is held from the moment it is made (before its program starts), so `close()` in any state stops
   * it, and a failed handshake cleans it up before the error is returned. A connection that dropped or was
   * closed for being idle (`disconnect`) opens again on the next request; one closed for good (`close`) never does.
   */
  open({ alive = () => {} } = {}) {
    this.used = Date.now();
    alive();
    if (this.state === "closing" || this.state === "closed") return Promise.reject(new Error(this.server.name + " was disconnected. Try again."));
    if (this.client) return Promise.resolve(this.client);
    this.opening ??= this.withRequestScope(alive, async () => {
      this.state = "opening";
      const extension = new TasksClientExtension();
      const client = new Client(
        { name: "Botkins", version: String(this.version) },
        {
          capabilities: viewCapabilities(),
          ...(this.config.type !== 'sse' && { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2500 } }, extensions: [extension] }),
          // The server's tools changed: they are listed again at once, and the catalog replaced (McpApps.relist).
          listChanged: {
            tools: {
              autoRefresh: false,
              onChanged: () => {
                this.list = null;
                this.listVersion++;
                this.onListChanged?.();
              },
            },
          },
        },
      );
      if (this.config.type !== 'sse') taskClients.set(client, extension);
      // The connection ended by itself (the program exited, the stream closed): the next request reconnects.
      client.onclose = () => {
        if (this.client !== client) return;
        void this.disconnect({ client });
      };
      const path = this.config.type === "stdio" ? await searchPath() : undefined;
      // Closed while it looked for the program: nothing is made or started.
      if (this.state !== "opening") throw new Error(this.server.name + " was disconnected. Try again.");
      const transport = keepClose(this.transport(path));
      this.pendingClient = client;
      this.pendingTransport = transport;
      try {
        // Bounded and cancellable: a server that starts a stream and never finishes the handshake (an SSE
        // server that sends no endpoint) is given up on at OPEN_MS, or at once when close() cancels it.
        let timer;
        let cancel;
        try {
          await Promise.race([
            client.connect(transport, { timeout: OPEN_MS }),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error(this.server.name + " didn't finish connecting within " + OPEN_MS / 1000 + "s.")), OPEN_MS);
              cancel = () => reject(new Error(this.server.name + " was disconnected. Try again."));
              this.cancelOpening = cancel;
            }),
          ]);
          alive();
        } finally {
          clearTimeout(timer);
          if (this.cancelOpening === cancel) this.cancelOpening = null;
        }
      } catch (error) {
        // A failed or timed-out handshake: the program it started is stopped before the error goes back.
        await this.stop(client, transport);
        throw error;
      } finally {
        this.pendingClient = null;
        this.pendingTransport = null;
      }
      if (this.state !== "opening") {
        await this.stop(client, transport);
        throw new Error(this.server.name + " was disconnected. Try again.");
      }
      this.client = client;
      this.transportInUse = transport;
      this.state = "open";
      return client;
    }).finally(() => {
      this.opening = null;
      if (this.state === "opening") this.state = "idle";
    });
    return this.opening;
  }
  /** Stops a client and its transport (a stdio program is killed), whatever state they are in, waiting at most CLOSE_MS for each. */
  async stop(client, transport) {
    const bounded = (work) => {
      let timer;
      return Promise.race([Promise.resolve().then(work).catch(() => {}), new Promise((resolve) => (timer = setTimeout(resolve, CLOSE_MS)))]).finally(() => clearTimeout(timer));
    };
    await bounded(() => client?.close());
    // The client's close called the transport's own (a stdio program's exit is awaited there); a second close
    // returns at once, so it is that first close, kept by keepClose, that is awaited.
    await bounded(() => transport?.closed ?? transport?.close?.());
  }
  /** The server's tools, every page of them (at most 20 pages). Concurrent callers share one pass. */
  async tools() {
    this.used = Date.now();
    if (this.list) return this.list;
    this.listing ??= (async () => {
      const version = this.listVersion;
      const client = await this.open();
      const out = [];
      await this.request(client, async () => {
        let cursor;
        for (let page = 0; page < 20; page++) {
          const answer = await client.listTools(cursor ? { cursor } : {}, { timeout: OPEN_MS });
          for (const tool of answer?.tools ?? []) if (tool && typeof tool.name === "string" && tool.name.length <= 128) out.push(tool);
          cursor = answer?.nextCursor;
          if (!cursor) break;
        }
      });
      if (this.closed || this.client !== client) throw new Error(this.server.name + " was disconnected. Try again.");
      if (this.listVersion === version) this.list = out;
      return out;
    })().finally(() => {
      this.listing = null;
    });
    return this.listing;
  }
  /**
   * One tools/call. The timeout starts again with each progress notification the server sends, up to
   * MAX_CALL_MS in all. A drop under it is marked on the error (`mcpDrop`) and the connection let go of, so
   * the caller (McpApps.call) can decide whether to send it again on a fresh one. The span is the caller's.
   */
  async call(name, args, { alive = () => {}, beforeSend, tracking } = {}) {
    return this.withRequestScope(alive, async () => {
      const client = await this.open({ alive });
      alive();
      this.serverTimes.delete(name);
      return this.request(client, async () => {
        // A wall clock of its own, apart from the SDK's timeout (which progress starts again): a call never runs past maxCallMs.
        const controller = new AbortController();
        let timer;
        const cap = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = Object.assign(new Error(name + " ran past " + Math.round(this.maxCallMs / 1000) + "s"), { code: "REQUEST_TIMEOUT" });
            controller.abort(error);
            reject(error);
          }, this.maxCallMs);
        });
        try {
          beforeSend?.();
          const options = { timeout: this.callMs, resetTimeoutOnProgress: true, maxTotalTimeout: MAX_CALL_MS, onprogress: () => {}, signal: controller.signal };
          const params = { name, arguments: args ?? {} };
          if (client.getProtocolEra?.() === 'modern') {
            // Capabilities are per request. Never detach a view, a scoped/background read or an
            // operation whose caller depends on an immediate result, even on a shared connection.
            const capabilities = viewCapabilities();
            const enabled = tracking && acceptsTasks(client);
            if (enabled) {
              capabilities.extensions[TASKS_EXTENSION_ID] = {};
              if (tracking.forms) capabilities.elicitation = { form: {} };
            }
            params._meta = { 'io.modelcontextprotocol/clientCapabilities': capabilities };
            if (enabled) {
              const receipt = tracking.begin();
              if (receipt?.uncertain) throw new McpCallError('mcp_outcome_unknown', this.config.name, 'No confirmed task receipt. Check the server before retrying.', { retry: false });
              if (receipt) return receipt;
              const answer = await Promise.race([taskClients.get(client).callTool(params, options), cap]);
              return tracking.accept(answer);
            }
          }
          const result = await Promise.race([client.callTool(params, options), cap]);
          if (result?.resultType === 'task') throw new Error('Unexpected MCP task handle. Check the server before retrying.');
          return result;
        } finally {
          clearTimeout(timer);
        }
      });
    });
  }
  async taskRequest(method, id, answers, { alive, signal }) {
    return this.withRequestScope(alive, async () => {
      const client = await this.open({ alive });
      alive();
      if (!acceptsTasks(client)) throw Object.assign(new Error('MCP Tasks unavailable on reconnect.'), { code: 'TASKS_UNAVAILABLE' });
      const api = taskClients.get(client);
      const options = { signal, timeout: OPEN_MS };
      return this.request(client, () => method === 'update' ? api.update(id, answers, options) :
        method === 'cancel' ? api.cancel(id, options) : api.get(id, options));
    });
  }
  /** `alive` runs after each transport wait and again after the resource response is parsed. */
  async read(uri, { alive = () => {} } = {}) {
    return this.withRequestScope(alive, async () => {
      const client = await this.open({ alive });
      alive();
      const result = await this.request(client, () => client.readResource({ uri }, { timeout: OPEN_MS }));
      alive();
      return result;
    });
  }
  /**
   * Closes the connection only (an idle sweep, a drop): the program stops or the HTTP session ends (with a
   * best-effort DELETE when `terminate`), and this Upstream stays as it is, cold, so the next request connects
   * again. A connection with requests in flight stops once they end. `client` lets go of that connection only
   * if it is still the current one.
   */
  disconnect({ client = this.client, terminate = false } = {}) {
    if (!client || client !== this.client) return Promise.resolve();
    const transport = this.transportInUse;
    this.client = null;
    this.transportInUse = null;
    if (this.state === "open") this.state = "idle";
    this.list = null;
    this.listVersion++;
    let release;
    const free = new Promise((resolve) => (release = resolve));
    const held = { client, transport, release };
    held.done = (async () => {
      if (this.inflight.get(client)) await free;
      if (terminate && typeof transport?.terminateSession === "function") {
        let timer;
        await Promise.race([transport.terminateSession().catch(() => {}), new Promise((resolve) => (timer = setTimeout(resolve, CLOSE_MS)))]).finally(() => clearTimeout(timer));
      }
      await this.stop(client, transport);
    })().finally(() => this.letGo.delete(held));
    this.letGo.add(held);
    return held.done;
  }
  /**
   * Closes for good, in any state: an open client, a connection still opening (its transport is stopped at
   * once, so a program that hangs in its handshake dies too), and settles once all of it is cleaned up.
   */
  close() {
    if (this.closePromise) return this.closePromise;
    this.state = "closing";
    const client = this.client;
    const transport = this.transportInUse;
    const pendingClient = this.pendingClient;
    const pendingTransport = this.pendingTransport;
    const opening = this.opening;
    this.client = null;
    this.transportInUse = null;
    this.list = null;
    this.listVersion++;
    // An open attempt still waiting on its handshake ends now, whatever the transport does.
    this.cancelOpening?.();
    // Connections let go of earlier stop now too, even with requests still in flight.
    const letGo = [...this.letGo];
    for (const held of letGo) held.release();
    this.closePromise = (async () => {
      await Promise.allSettled([this.stop(client, transport), this.stop(pendingClient, pendingTransport), ...letGo.map((held) => held.done)]);
      await opening?.catch(() => {});
      this.state = "closed";
    })();
    return this.closePromise;
  }
  /** Whether this Upstream was retired (closed for good, or closing): it never opens again. An idle close is not this. */
  get closed() {
    return this.state === "closing" || this.state === "closed";
  }

}

export class McpApps {
  /** `ws` is the workspace. `connect` makes an Upstream (tests give a stand-in). */
  constructor(ws, { connect, readyMs, firstListMs = readyMs ?? FIRST_LIST_MS, connectGapMs = CONNECT_GAP_MS, now = Date.now, random = Math.random, log = (line) => console.warn(line) } = {}) {
    this.ws = ws;
    this.tasks = new McpTasks(this, resultText, ws.state?.mcpTasks);
    if (ws.state?.mcpTasks) delete ws.state.mcpTasks;
    this.dir = join(ws.dir, "mcp-views");
    this.file = join(ws.dir, "mcp-apps.json");
    this.connect = connect ?? ((server) => this.upstreamFor(server));
    // Timing of each MCP tool call, a JSONL file a day (desktop/mcp-spans.mjs).
    this.spans = ws.dir ? createSpanWriter({ dir: join(ws.dir, "spans") }) : null;
    this.firstListMs = firstListMs;
    this.connectGapMs = connectGapMs;
    this.now = now;
    this.log = log;
    /** Each server's last good tool list (desktop/mcp-tool-catalog.mjs): what a turn serves. */
    this.catalog = new McpCatalog({ store: ws.sqlite ?? null, proxy: proxyName, now, random });
    /** server id → { key, at, error }: the last connect a call gave up on, so calls right after it fail fast. */
    this.connectFailures = new Map();
    /** "<id> <key>" → the tools/list in flight for that server and settings, shared by every caller. */
    this.listing = new Map();
    /** server id (or "plugin:<id>") → a count bumped on removal, so work that started before writes nothing after. */
    this.generations = new Map();
    /** Settings' Test connections (testConnection), closed on removal and shutdown. */
    this.tests = new Set();
    /** plugin id → the drain of its connections and lists (dropPlugin), awaited by uninstall. */
    this.draining = new Map();
    /** Bumped on every sign-in change (authChanged). */
    this.authGeneration = 0;
    /** server id → the start order of the newest list written for it. */
    this.lastListSeq = new Map();
    /** "<id> <key>" → the re-list a tools/list_changed queued behind the list in flight. */
    this.relisting = new Map();
    /** server id → the last sign-in tokens its connections were handed (a plugin's too), so a scrub knows them whatever their length. */
    this.handedTokens = new Map();
    this.prune();
    /** server id → Upstream */
    this.upstreams = new Map();
    /** approvalId → bound card send approval ticket ({ chatId, cardId, caller, serverId, toolName, argsDigest, expiresAt }) */
    this.pendingCardApprovals = new Map();
    /** server id → { key, views: boolean, tasks: boolean } */
    this.known = this.read();
    this.looking = new Map();
    /** run → how many views its calls started reading, kept here rather than in the synced run. */
    this.started = new WeakMap();
    this.timer = setInterval(() => this.sweep(), 60_000);
    this.timer.unref?.();
  }
  read() {
    try {
      const value = JSON.parse(readFileSync(this.file, "utf8"));
      return value && typeof value === "object" ? value : {};
    } catch {
      return {};
    }
  }
  remember(server, views, key = serverKey(server), tasks = false) {
    if (this.closing) return;
    this.known[server.id] = { key, views, tasks };
    try {
      mkdirSync(this.ws.dir, { recursive: true });
      writeAtomic(this.file, JSON.stringify(this.known));
    } catch {
      // Discovery runs again on the next start.
    }
  }
  /**
   * A sign-in token getter that also remembers what it hands out, for `serverSecrets`. Up to HANDED_TOKENS per
   * server, kept until the server is forgotten, so a late error that echoes a rotated token is still scrubbed.
   */
  keepTokens(server, auth) {
    if (typeof auth !== "function") return auth;
    const id = String(server.id);
    return async (reason) => {
      const token = await auth(reason);
      if (typeof token === "string" && token) {
        const held = this.handedTokens.get(id) ?? [];
        const raw = /^\s*(?:Bearer|Basic|Token)\s+(\S+)\s*$/i.exec(token)?.[1] ?? token;
        this.handedTokens.set(id, [...held.filter((item) => item !== raw), raw].slice(-HANDED_TOKENS));
      }
      return token;
    };
  }
  upstreamFor(server) {
    if (server._directConfig) {
      return new Upstream(server, server._directConfig, {
        version: this.ws.version,
        auth: this.keepTokens(server, server._auth),
        fetch: (url, init) => this.ws.fetch(url, init),
        spans: this.spans,
      });
    }
    const integrations = this.ws.integrations;
    const config = { ...(server.type === "stdio" ? { type: "stdio", command: server.command, args: [...(server.args ?? [])], env: server.person ? { ...personHome(this.ws.dir, server.person)?.env, ...integrations.open(server.env) } : integrations.open(server.env), ...(server.cwd && existsSync(server.cwd) && { workingDirectory: server.cwd }) } : { type: server.type, url: server.url, headers: integrations.open(server.headers) }) };
    const auth = server.oauth
      ? async (reason) => {
          const token = await integrations.oauth.token(server, { reason, client: integrations.client?.(server) });
          return token?.accessToken ? (token.tokenType || "Bearer") + " " + token.accessToken : null;
        }
      : undefined;
    return new Upstream(server, config, { version: this.ws.version, auth: this.keepTokens(server, auth), fetch: (url, init) => this.ws.fetch(url, init), spans: this.spans });
  }
  /** The connection to a server, made again when its settings changed or it was closed. */
  upstream(server) {
    if (this.closing) throw new Error(server.name + " was disconnected: Botkins is stopping.");
    // A server that was removed (or whose plugin was uninstalled) is never opened again.
    if (!this.configured(server)) throw new Error(server.name + " was removed, so it wasn't connected.");
    if (this.staleConfig(server)) throw new Error(server.name + " changed since this turn began, so it wasn't connected. Send the message again.");
    const held = this.upstreams.get(server.id);
    if (held && held.key === serverKey(server) && !held.closed) return held;
    if (held) void this.retire(held);
    const made = this.connect(server);
    if (isHimalayaServer(server)) made.himalayaAccountKey = himalayaSendAccount(this.ws.dir, server)?.key;
    // tools/list_changed lists the server again and replaces its catalog rows.
    made.onListChanged = () => {
      if (!this.closing && this.upstreams.get(server.id) === made) void this.relist(server).catch(() => {});
    };
    this.upstreams.set(server.id, made);
    return made;
  }
  identity(server) {
    return serverIdentity(server, this.ws.integrations?.servers);
  }
  /** Whether a server is still configured, so a list that finishes after its removal writes no rows. */
  configured(server) {
    if (server._directConfig) {
      const pluginId = /^plugin-mcp:([^:]+):/.exec(String(server.id))?.[1];
      const records = this.ws.plugins?.records;
      return !pluginId || !Array.isArray(records) || records.some((row) => row?.preview?.id === pluginId);
    }
    return (this.ws.integrations?.servers ?? []).some((item) => item.id === server.id);
  }
  /**
   * Lists a server's tools and, when the list succeeds, replaces its catalog rows. Concurrent callers for
   * the same server and settings share one pass. A failed list changes no row: it is logged and kept in
   * the server's state.
   */
  fetchList(server, upstream = null, { fresh = false } = {}) {
    if (this.closing) return Promise.reject(new Error(server.name + " was disconnected: Botkins is stopping."));
    const ident = this.identity(server);
    const slot = ident.id + " " + ident.key;
    const held = this.listing.get(slot);
    if (held) return held;
    let up;
    try {
      up = upstream ?? this.upstream(server);
    } catch (error) {
      return Promise.reject(error);
    }
    // A refresh (age, settings, list_changed) asks the server again rather than taking the connection's copy.
    if (fresh) up.list = null;
    const cached = up.list;
    const commit = this.commitGuard(server, ident, { ordered: true });
    const work = Promise.resolve()
      .then(() => up.tools())
      .then(
        (tools) => {
          // The connection's own copy, already in the catalog, is not a new list: it takes no turn in the order.
          const fromCache = tools === cached && this.catalog.has(ident.id) && !this.catalog.stale(ident.id, ident.key);
          if (!fromCache && commit()) this.catalog.replace(ident, this.cleanTools(tools, server));
          return tools;
        },
        (error) => {
          if (commit(false)) this.noteFailure(server, error);
          if (error && typeof error === "object") error.mcpLogged = true;
          throw error;
        },
      )
      .finally(() => {
        if (this.listing.get(slot) === work) this.listing.delete(slot);
      });
    this.listing.set(slot, work);
    return work;
  }
  /**
   * Whether work that started now may still write the catalog when it ends: the server is still
   * configured with the same settings, and was not removed (or its plugin uninstalled) meanwhile.
   */
  /**
   * The one generation token of a server: its removal generation, the sign-in generation, and the fingerprint
   * of its settings as saved now (a plugin's saved row, or the integration server's settings key). Every
   * connection, list, discovery result, catalog write and call compares a token taken when its work began with
   * this, before it connects and after each wait. A turn takes it with its plugin's `_directConfig`
   * (Plugins.session), so a plugin saved between the turn and the call is caught too.
   */
  token(server) {
    if (!this.configured(server)) return "removed";
    // Always the settings as they are now, never a key taken earlier.
    const now = this.identity(server);
    const settings = server._directConfig ? this.pluginPrint(now.id) : now.key;
    return this.generation(now.id) + "|" + this.authGeneration + "|" + settings;
  }
  /**
   * Whether work that began now may still act when it ends: Botkins is not stopping, and the server's token is
   * the one the work began with (a turn's plugin server: the one taken with its config). `ordered` lists also
   * keep their start order: a list started later wins over one started earlier that ends after it.
   */
  commitGuard(server, ident = this.identity(server), { ordered = false } = {}) {
    const token = typeof server?._token === "string" ? server._token : this.token(server);
    const seq = ordered ? (this.listSeq = (this.listSeq ?? 0) + 1) : 0;
    return (write = true) => {
      if (this.closing || token === "removed" || this.token(server) !== token) return false;
      if (!ordered) return true;
      if (!write) return (this.lastListSeq.get(ident.id) ?? 0) <= seq;
      if ((this.lastListSeq.get(ident.id) ?? 0) > seq) return false;
      this.lastListSeq.set(ident.id, seq);
      return true;
    };
  }
  /** A server as a turn holds it, whose token (taken with its config) is no longer current: it is never opened. */
  staleConfig(server) {
    return typeof server?._token === "string" && server._token !== this.token(server);
  }
  /** A plugin server's plugin as it is saved now (revision, scope, settings as vault references), "-" once uninstalled. */
  pluginPrint(id) {
    const pluginId = /^plugin-mcp:([^:]+):/.exec(String(id))?.[1];
    if (!pluginId) return "";
    const row = this.ws.plugins?.records?.find?.((r) => r?.preview?.id === pluginId);
    return row ? createHash("sha256").update(JSON.stringify(row)).digest("hex") : "-";
  }
  /**
   * A sign-in changed (signed in, out, or as another account): every connection and every list in flight was
   * made with the old one, so they go, and calls and approvals that started before it stop
   * (commitGuard compares this generation). The catalog's rows stay visible; a call checks its tool on a
   * list from a connection made with the new sign-in.
   */
  authChanged({ pluginId = null } = {}) {
    // One plugin saved, signed in or out: only its servers' connections, lists and calls are affected.
    if (pluginId) return this.dropPlugin(pluginId);
    this.authGeneration++;
    this.dropSlots("");
    for (const upstream of this.upstreams.values()) this.retire(upstream);
    this.upstreams.clear();
    this.connectFailures.clear();
    // Settings' Test connections were made with the old sign-in too.
    void this.closeTests();
    return this.idle();
  }
  /**
   * Every connection McpApps lets go of is closed here: the close lands in the drain of its plugin (if any)
   * and in the shutdown drain, whatever let it go (a save, a sign-in change, uninstall, removal, the sweep).
   */
  retire(upstream) {
    if (!upstream) return Promise.resolve();
    // Called now, not on a later tick: the connection is marked closing before anything else runs, so a PATH
    // lookup that resumes next finds it closed and starts no program.
    let closing;
    try {
      closing = Promise.resolve(upstream.close()).catch(() => {});
    } catch {
      closing = Promise.resolve();
    }
    const pluginId = /^plugin-mcp:([^:]+):/.exec(String(upstream.server?.id ?? upstream.testOf ?? ""))?.[1];
    if (pluginId) this.draining.set(pluginId, Promise.allSettled([this.draining.get(pluginId), closing]).then(() => {}));
    (this.pending ??= []).push(closing);
    return closing;
  }
  /** A plugin's servers: their guards fail, their lists in flight go, their connections close. Settles when they have. */
  dropPlugin(pluginId) {
    this.generations.set("plugin:" + pluginId, (this.generations.get("plugin:" + pluginId) ?? 0) + 1);
    const prefix = "plugin-mcp:" + pluginId + ":";
    const closing = [];
    for (const [id, upstream] of this.upstreams) {
      if (!String(id).startsWith(prefix)) continue;
      this.upstreams.delete(id);
      closing.push(this.retire(upstream));
    }
    // Lists and discovery of its servers still running end too (their connections just closed).
    for (const map of [this.listing, this.relisting, this.looking]) for (const [slot, work] of map) if (slot.startsWith(prefix)) closing.push(work);
    this.dropSlots(prefix);
    closing.push(this.closeTests((id) => String(id).startsWith(prefix)));
    for (const id of [...this.connectFailures.keys()]) if (String(id).startsWith(prefix)) this.connectFailures.delete(id);
    // Kept per plugin, so whoever started this (a save, or an uninstall after it) can await the same drain.
    const drain = Promise.allSettled([this.draining.get(pluginId), ...closing]).then(() => {});
    this.draining.set(pluginId, drain);
    (this.pending ??= []).push(drain);
    return drain;
  }
  generation(id) {
    const plugin = /^plugin-mcp:([^:]+):/.exec(id)?.[1];
    return (this.generations.get(id) ?? 0) + ":" + (plugin ? (this.generations.get("plugin:" + plugin) ?? 0) : 0);
  }
  /**
   * The values of a server's own secrets, whatever their length: its headers, all its environment values (each
   * is sealed in the vault, whatever its name), and its sign-in's access and refresh tokens (saved, a plugin's
   * too, and any the connection was handed). `scrubOutput` only knows secrets of 6 characters or more.
   */
  serverSecrets(server) {
    const out = new Set();
    const add = (value) => {
      // Any length but empty: an empty string would match everywhere.
      if (typeof value !== "string" || !value.trim()) return;
      out.add(value);
      const bearer = /^\s*(?:Bearer|Basic|Token)\s+(\S+)\s*$/i.exec(value)?.[1];
      if (bearer) out.add(bearer);
    };
    for (const token of this.handedTokens.get(String(server?.id)) ?? []) add(token);
    try {
      if (server?.oauth && !server._directConfig) {
        const saved = this.ws.integrations?.oauth?.read?.(server);
        add(saved?.accessToken);
        add(saved?.refreshToken);
      }
      if (typeof server?._savedTokens === "function") for (const token of server._savedTokens() ?? []) add(token);
    } catch {
      // A sign-in that can't be read: the tokens handed out above still count.
    }
    try {
      const direct = server?._directConfig;
      const open = (map) => (direct ? (map ?? {}) : (this.ws.integrations?.open?.(map) ?? {}));
      const env = open(direct ? direct.env : server?.env);
      const headers = open(direct ? direct.headers : server?.headers);
      for (const value of Object.values(headers)) add(value);
      for (const value of Object.values(env)) add(value);
    } catch {
      // A vault that can't be read: the general scrub still runs.
    }
    return [...out];
  }
  /** Text with this computer's secrets and the server's own (short ones too) taken out. */
  scrubFor(server) {
    const own = server ? this.serverSecrets(server) : [];
    return (text) => {
      const general = typeof text === "string" ? (this.ws.scrubOutput?.(text) ?? text) : text;
      if (!own.length || typeof general !== "string") return general;
      // Longest first, so a secret that holds a shorter one goes whole. Its JSON and URL forms too.
      const forms = [...new Set(own.flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]))].sort((a, b) => b.length - a.length);
      return forms.reduce((text, secret) => text.split(secret).join("•••"), general);
    };
  }
  /** What a server says of its tools, with any of this computer's secrets (and the server's own) taken out before it is stored. */
  cleanTools(tools, server = null) {
    const scrub = this.ws.scrubOutput || server ? this.scrubFor(server) : null;
    if (!scrub || !Array.isArray(tools)) return tools;
    // Only string values are redacted: keys and the tool's name stay, so a short secret that is also a word of
    // the schema ("type") can't break it.
    const clean = (value, depth = 0) => {
      if (typeof value === "string") return scrub(value);
      if (depth > 32 || value === null || typeof value !== "object") return value;
      if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1));
      return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, clean(inner, depth + 1)]));
    };
    return tools.map((tool) => (tool && typeof tool === "object" ? { ...clean(tool), name: tool.name } : tool));
  }
  /** A list Botkins made elsewhere (Settings' Test): into the catalog, if the server is still as it was when the list began (`commit`). */
  listed(server, tools, commit = this.commitGuard(server, undefined, { ordered: true })) {
    if (commit()) this.catalog.replace(this.identity(server), this.cleanTools(tools, server));
  }
  /**
   * tools/list_changed: one re-list per server. A list already in flight may predate the change, so the
   * re-list follows it; notifications that arrive meanwhile share that one re-list.
   */
  relist(server) {
    if (this.closing) return Promise.resolve(null);
    const ident = this.identity(server);
    const slot = ident.id + " " + ident.key;
    const queued = this.relisting?.get(slot);
    if (queued) return queued;
    const held = this.listing.get(slot);
    const commit = this.commitGuard(server, ident);
    const work = (held ? held.catch(() => {}) : Promise.resolve()).then(() => {
      if (this.relisting.get(slot) === work) this.relisting.delete(slot);
      // Removed (or its plugin reinstalled, or Botkins stopping) while it waited: nothing is listed for it.
      if (!commit()) return null;
      return this.fetchList(server, null, { fresh: true });
    });
    this.relisting.set(slot, work);
    return work;
  }
  /** One log line and the server's state (which backs off background work), for a failed connect, list or call. */
  noteFailure(server, error, code = null) {
    const failure = failureOf(error, this.scrubFor(server));
    const ident = this.identity(server);
    this.catalog.failed(ident, code ?? failure.code, failure.reason);
    this.log("mcp: " + server.name + " " + (code ?? failure.code) + " " + failure.reason);
  }
  /** Whether background work (a stale list, a first-contact retry, warm) waits for this server's backoff. Never a turn's tools. */
  backingOff(server) {
    return this.catalog.backingOff(this.identity(server));
  }
  /**
   * The connection a model's call runs on, open (spec 3.3, 3.5). A connect gets OPEN_MS; a failed one waits
   * `connectGapMs` and tries once more, so 2 attempts (1 while the server backs off), then `mcp_unreachable`.
   * Within FAST_FAIL_MS of a connect that failed so, a call fails at once with that error. A refused sign-in
   * (after the one renewal the transport makes) is `mcp_auth` at once. Logged once, when it gives up.
   */
  async connected(server, { alive = () => {} } = {}) {
    const ident = this.identity(server);
    const last = this.connectFailures.get(ident.id);
    if (last && last.key === ident.key && this.now() - last.at < FAST_FAIL_MS) throw last.error;
    const attempts = this.backingOff(server) ? 1 : 2;
    const started = Date.now();
    let failure;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      alive();
      const upstream = this.upstream(server);
      try {
        if (typeof upstream.open === "function") await upstream.open({ alive });
        alive();
        return upstream;
      } catch (error) {
        // Retired while it connected (removed, settings changed, Botkins stopping): not the server's failure.
        if (upstream.closed || this.closing) throw error;
        failure = error;
        if (authFailure(error, String(error?.message ?? ""))) break;
        if (attempt < attempts) await sleep(this.connectGapMs);
      }
    }
    const { code, reason } = failureOf(failure, this.scrubFor(server));
    const auth = code === "mcp_auth";
    const tries = auth ? 1 : attempts;
    const error = new McpCallError(auth ? "mcp_auth" : "mcp_unreachable", server.name, callErrorMessage(auth ? "mcp_auth" : "mcp_unreachable", server, { reason, attempts: tries, seconds: Math.round((Date.now() - started) / 1000), composio: ident.id === "composio" }), { reason, retry: !auth });
    this.connectFailures.set(ident.id, { key: ident.key, at: this.now(), error });
    if (this.commitGuard(server, ident)()) this.noteFailure(server, error);
    error.mcpLogged = true;
    throw error;
  }
  /**
   * Sends one tools/call on the server's connection, connecting first (`connected`). When the server proved it
   * never got the call (it rejected the session it had issued, or its program exited before the write), it
   * reconnects once and sends it again. When the call may have gone out, it is sent again only for a tool that
   * is safe to repeat (read-only and not destructive); otherwise the result is `mcp_outcome_unknown`. Before a
   * second send, the call passes the same checks as the first again (`recheck`). Other failures become an McpCallError.
   */
  async send(server, tool, args, { alive = () => {}, commit = () => true, onUpstream = () => {}, mailApproval, tracking } = {}) {
    if (this.checkHimalayaSend(server, tool, args) && !mailApproval) throw new Error("This Himalaya Mail send needs a host permission check.");
    const started = Date.now();
    for (let sent = 0; ; sent++) {
      const upstream = await this.connected(server, { alive });
      onUpstream(upstream);
      if (sent > 0) await this.recheck(server, tool, upstream, { alive, commit });
      alive();
      try {
        const result = await upstream.call(tool.name, args, { alive, beforeSend: mailApproval, tracking });
        alive();
        return result;
      } catch (error) {
        if (tracking?.sent && rejectedBeforeTask(error)) tracking.discard();
        if (tracking?.sent) {
          tracking.unknown();
          throw new McpCallError('mcp_outcome_unknown', server.name, 'No confirmed task receipt. Check the server before retrying.', { retry: false });
        }
        if (!mailApproval && sent === 0 && (error?.mcpDrop === "unsent" || (error?.mcpDrop === "uncertain" && safeToRepeat(tool)))) continue;
        throw this.callFailure(server, tool, error, started);
      }
    }
  }
  /**
   * Before a call is sent again on a new connection: A's guard once more. The turn still runs and may use the
   * server and tool (`alive`, with `blocked`), the server's token is the one the call began with (`commit`), and
   * the new connection's list still has the tool with the hints it was checked and approved under (a tool that
   * now may change something would need a new approval). It throws rather than send.
   */
  async recheck(server, tool, upstream, { alive, commit }) {
    alive();
    if (!commit()) throw new Error(server.name + " changed while this call waited, so " + tool.name + " wasn't run. Search for it again.");
    const live = await this.fetchList(server, upstream, { fresh: true });
    alive();
    if (!commit() || this.upstreams.get(server.id) !== upstream) throw new Error(server.name + " changed while this call waited, so " + tool.name + " wasn't run. Search for it again.");
    const now = live.find((item) => item?.name === tool.name);
    if (!now || (!visibilityOf(now).has("model") && !visibilityOf(now).has("app"))) throw new McpCallError("mcp_tool_missing", server.name, callErrorMessage("mcp_tool_missing", server, { tool: tool.name }), { reason: "not in its tool list" });
    if (!sameHints(now, tool)) throw new Error(server.name + " changed " + tool.name + " while this call waited, so it wasn't sent again. Try it again.");
  }
  /** The McpCallError for a failed call (a failure of Botkins' own, such as a turn that stopped, is passed on as it is). */
  callFailure(server, tool, error, started = Date.now()) {
    if (error instanceof McpCallError) return error;
    const ident = this.identity(server);
    const { code: kind, reason } = failureOf(error, this.scrubFor(server));
    const seconds = Math.round((Date.now() - started) / 1000);
    let code;
    if (error?.mcpDrop === "uncertain") code = "mcp_outcome_unknown";
    else if (error?.mcpDrop === "unsent" || error?.mcpDrop === "refused") code = "mcp_unreachable";
    else if (kind === "mcp_auth") code = "mcp_auth";
    else if (error?.code === "REQUEST_TIMEOUT") code = "mcp_timeout";
    else if (unknownTool(error)) code = "mcp_tool_missing";
    else code = "mcp_protocol";
    // A call that timed out may have run: only one that is safe to repeat may simply be tried again.
    const unsafe = !safeToRepeat(tool);
    const message = callErrorMessage(code, server, { reason, tool: tool.name, attempts: 2, seconds, composio: ident.id === "composio", unsafe });
    const failure = new McpCallError(code, server.name, message, { reason, retry: code === "mcp_unreachable" || (code === "mcp_timeout" && !unsafe) });
    if (error?.mcpLogged) failure.mcpLogged = true;
    return failure;
  }
  /**
   * A failed call or check: logged once (unless its list already was), into the server's state, and on its
   * span. A tool the server no longer has refreshes the server's catalog first.
   */
  async callFailed(server, tool, error, { commit }) {
    if (!(error instanceof McpCallError)) return error;
    if (error.code === "mcp_tool_missing") {
      // `relist` waits for a list already in flight (it may predate the drop) and then fetches a fresh one.
      const live = await this.relist(server).catch(() => null);
      // No fresh list: the row the server disowned goes anyway, so it isn't offered again.
      if (!Array.isArray(live) && commit()) this.catalog.dropTool?.(this.identity(server), tool.name);
    }
    if (!error.mcpLogged && commit()) this.noteFailure(server, error);
    error.mcpLogged = true;
    return error;
  }
  /** Records a model's or a view's call of one tool as a span (desktop/mcp-spans.mjs), with its error code when it failed. */
  span({ turn, server, tool }) {
    const start = this.now();
    const t0 = performance.now();
    const span = { error: null, upstream: null };
    span.end = (ok) => this.spans?.record({ turn, server: server.name, tool: tool.name, start, clientMs: performance.now() - t0, serverMs: span.upstream?.serverTimes?.get?.(tool.name) ?? null, ok, ...(span.error && { error: span.error }) });
    return span;
  }
  /**
   * Every call of a server's tool: connects on demand (`connected`), sends it with the retry rules of `send`,
   * and turns a failure into an McpCallError that is logged, stored and put on the span. A success sets the
   * server's last_ok_at and resets its failures.
   */
  async call(server, tool, args, { turn = null, alive = () => {}, commit = this.commitGuard(server), mailApproval, tracking } = {}) {
    const span = this.span({ turn, server, tool });
    let result;
    try {
      result = await this.send(server, tool, args, { alive, commit, mailApproval, tracking, onUpstream: (upstream) => (span.upstream = upstream) });
    } catch (error) {
      span.error = error instanceof McpCallError ? error.code : "failed";
      span.end(false);
      throw await this.callFailed(server, tool, error, { commit });
    }
    alive();
    // The server answered that it doesn't know the tool: its list is refreshed and the call fails as a tool it dropped.
    if (unknownToolResult(result, tool.name)) {
      span.error = "mcp_tool_missing";
      span.end(false);
      const missing = new McpCallError("mcp_tool_missing", server.name, callErrorMessage("mcp_tool_missing", server, { tool: tool.name }), { reason: "the server says it has no such tool" });
      throw await this.callFailed(server, tool, missing, { commit });
    }
    span.end(!result?.isError);
    if (commit()) {
      this.catalog.ok(this.identity(server));
      this.connectFailures.delete(this.identity(server).id);
    }
    return result;
  }
  /**
   * Settings added or edited a server: its list starts now, in the background. A remote server only: a
   * program on this computer starts only when it is tested or used (its first turn lists it, first contact).
   */
  refresh(server) {
    if (this.closing) return;
    if (!server?.enabled || server.type === "stdio") return;
    void this.fetchList(server, null, { fresh: true }).catch(() => {});
  }
  /** A list in the background, unless one runs or the server backs off (a failure is logged and backs it off further): never waited on by a turn. */
  background(server) {
    if (this.closing) return;
    const ident = this.identity(server);
    if (this.listing.has(ident.id + " " + ident.key) || this.backingOff(server)) return;
    void this.fetchList(server, null, { fresh: true }).catch(() => {});
  }
  /**
   * A connection for Settings' Test, owned like any other: removing the server or stopping Botkins closes it,
   * even while it is still looking for its program.
   */
  testConnection(server) {
    if (this.closing) throw new Error(server.name + " was disconnected: Botkins is stopping.");
    const upstream = this.connect(server);
    this.tests.add(upstream);
    upstream.testOf = String(server.id);
    return {
      upstream,
      release: () => {
        this.tests.delete(upstream);
        // Into the shutdown drain: Botkins doesn't finish stopping while the tested program still runs.
        return this.retire(upstream);
      },
    };
  }
  /** Closes Settings' Test connections: all, one server's (`id`), or those a function picks. */
  closeTests(id = null) {
    const closing = [];
    for (const upstream of this.tests) {
      if (typeof id === "function" ? !id(upstream.testOf) : id !== null && upstream.testOf !== id) continue;
      this.tests.delete(upstream);
      closing.push(this.retire(upstream));
    }
    (this.pending ??= []).push(...closing);
    return Promise.allSettled(closing).then(() => {});
  }
  /** A server was removed from integrations: its rows and state go. */
  forget(server) {
    if (!server) return;
    const ident = this.identity(server);
    this.handedTokens.delete(String(server.id));
    for (const id of new Set([ident.id, String(server.id)])) {
      this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
      this.catalog.remove(id);
      this.connectFailures.delete(id);
    }
    const held = this.upstreams.get(server.id);
    if (held) {
      this.upstreams.delete(server.id);
      void this.retire(held);
    }
    void this.closeTests(String(server.id));
    // Its lists in flight are dropped too: the same server added again lists from scratch, never joins them.
    for (const id of new Set([ident.id, String(server.id)])) this.dropSlots(id + " ");
  }
  dropSlots(prefix) {
    for (const map of [this.listing, this.relisting]) for (const slot of [...map.keys()]) if (slot.startsWith(prefix)) map.delete(slot);
  }
  /** A plugin was uninstalled: the rows of all its servers go. */
  forgetPlugin(pluginId) {
    // Its connections and their lists go too: a reinstall starts from first contact. Settles once they closed,
    // those an earlier save of it began closing included.
    const drained = this.dropPlugin(pluginId);
    this.catalog.removePrefix("plugin-mcp:" + pluginId + ":");
    return drained;
  }
  /** Rows of integration servers that no longer exist (removed while an older version ran) go at start. */
  prune() {
    const servers = this.ws.integrations?.servers;
    if (!Array.isArray(servers)) return;
    const live = new Set(servers.map((server) => this.identity(server).id));
    for (const id of this.catalog.ids()) if (!id.startsWith("plugin-mcp:") && !live.has(id)) this.catalog.remove(id);
  }
  /**
   * Every 60 s. A connection nobody used for IDLE_MS is closed (its program stopped, its HTTP session ended),
   * and only the connection: its Upstream stays, cold, and the next call connects again. The catalog, and so
   * what a turn serves, is never touched. A server that is gone, off or has other settings is retired. Plugin
   * servers follow the same rule (their removal and changes retire them through `dropPlugin`).
   */
  sweep(now = this.now()) {
    this.tasks.recheck();
    const servers = new Map((this.ws.integrations?.servers ?? []).map((server) => [server.id, server]));
    for (const [id, upstream] of this.upstreams) {
      const plugin = String(id).startsWith("plugin-mcp:");
      const server = plugin ? upstream.server : servers.get(id);
      const gone = plugin ? !this.configured(server) : !server?.enabled || upstream.key !== serverKey(server);
      // A stand-in connection (tests) that can't close only its connection is let go of whole.
      if (gone || (typeof upstream.disconnect !== "function" && now - upstream.used > IDLE_MS)) {
        this.upstreams.delete(id);
        void this.retire(upstream);
      } else if (now - upstream.used > IDLE_MS && !upstream.busy && upstream.client && !this.tasks.activeOn(id)) {
        (this.pending ??= []).push(Promise.resolve(upstream.disconnect({ terminate: true })).catch(() => {}));
      }
    }
  }
  /** A server's tools from the catalog (its last good list, connected or not), or null when it was never listed. */
  knownTools(server) {
    if (!server?.id) return null;
    return this.catalog.toolsFor(this.identity(server).id);
  }
  /**
   * Stops for good: no new connection or list starts after this, lists in flight write nothing when they end,
   * and every connection closes (a program's transport is stopped). Returns, as `idle()` does, a promise that
   * settles once those connections have closed and the lists in flight have ended (bounded).
   */
  close() {
    this.closing = true;
    this.tasks.close();
    clearInterval(this.timer);
    this.spans?.flush();
    this.pending = [...(this.pending ?? []), ...this.listing.values(), ...this.relisting.values(), ...this.looking.values()];
    this.dropSlots("");
    for (const upstream of this.upstreams.values()) this.retire(upstream);
    this.upstreams.clear();
    void this.closeTests();
    return this.idle();
  }
  /** Closes every connection, as the idle sweep would; the catalog and later calls are untouched. */
  disconnect() {
    for (const upstream of this.upstreams.values()) void this.retire(upstream);
    this.upstreams.clear();
  }
  /**
   * Settles when the lists in flight at close() have ended (each fails fast once its connection closed), or
   * after `ms` at most: a server that never answers can't hold up a shutdown. Their results are written nowhere.
   */
  idle(ms = 5_000) {
    let timer;
    return Promise.race([
      Promise.allSettled(this.pending ?? []),
      new Promise((resolve) => {
        // Kept referenced: whoever awaits the drain must get an answer even when nothing else keeps Node alive.
        timer = setTimeout(resolve, ms);
      }),
    ]).then(() => clearTimeout(timer));
  }

  /** Whether Botkins should own a server's calls: managed apps, views or durable tasks. */
  wanted(server) {
    if (isHimalayaServer(server) || server === composioServer(this.ws.integrations?.servers) || isComposioServer(server, this.ws.integrations?.servers)) return true;
    const known = this.known[server.id];
    return !!known && known.key === serverKey(server) && !!(known.views || known.tasks);
  }
  /** Looks at a server's tools in the background, once per settings, and keeps whether it has views. */
  discover(server) {
    if (this.closing) return;
    const settings = serverKey(server);
    const key = server.id + " " + settings;
    const known = this.known[server.id];
    if ((known?.key === settings && typeof known.tasks === 'boolean') || this.looking.has(key) || this.backingOff(server)) return;
    // Taken before it connects: what it finds is kept only for the settings (and sign-in) it looked with.
    const commit = this.commitGuard(server);
    const work = (async () => {
      let upstream;
      try {
        upstream = this.upstream(server);
        const tools = await this.fetchList(server, upstream);
        const views = tools.some((tool) => viewOf(tool));
        if (!commit()) return;
        const tasks = acceptsTasks(upstream.client);
        this.remember(server, views, settings, tasks);
        if (!views && !tasks && !upstream.usedForReads) {
          if (this.upstreams.get(server.id) === upstream) this.upstreams.delete(server.id);
          await this.retire(upstream);
        }
      } catch {
        // A server that can't be reached is looked at again a while later, not at every turn (its failure backs it off).
        if (upstream && this.upstreams.get(server.id) === upstream) this.upstreams.delete(server.id);
        await this.retire(upstream);
      }
    })().finally(() => {
      if (this.looking.get(key) === work) this.looking.delete(key);
    });
    this.looking.set(key, work);
  }

  /**
   * The servers Botkins runs for this bot's turn instead of the harness: { name → { server, tools } }.
   * When `routeAll` is true (Deferred tool loading), every allowed server is routed through Botkins so its tools
   * are family-tagged and partitioned under the same Always/On demand/Off policy as built-in tools.
   * The tools come from the catalog (each server's last good list), never from a connection: a cold or
   * idle-closed server is served at once, and its tools connect when called. Only a server with no rows
   * yet (first contact) is waited on, for at most `firstListMs`.
   */
  async prepare(bot, { routeAll = false, allowServer = null, mustRouteServer = null, extraServers = [], person = "owner", stored = true } = {}) {
    const off = new Set(bot?.mcpOff ?? []);
    // Only the servers of the person whose turn it is: the shared ones, and their own accounts (Integrations.serversOf).
    // `stored: false` routes only `extraServers` (a plugin pass), never a stored server that shares a name.
    const own = !stored ? [] : this.ws.integrations?.serversOf?.(person) ?? this.ws.integrations?.servers ?? [];
    const candidates = own.filter((server) => server.enabled && !off.has(server.id));
    const seenNames = new Set(candidates.map((s) => s.name));
    for (const extra of Array.isArray(extraServers) ? extraServers : []) {
      if (!extra?.name || seenNames.has(extra.name)) continue;
      seenNames.add(extra.name);
      // A plugin's server carries the token taken with its config (Plugins.session); one built without it takes it now.
      if (extra._directConfig && extra._token === undefined) extra._token = this.token(extra);
      candidates.push(extra);
    }
    const servers = typeof allowServer === "function" ? candidates.filter((server) => allowServer(server)) : candidates;
    const routed = new Map();
    const add = (server, tools) => routed.set(server.name, { server, tools });
    const firsts = [];
    for (const server of servers) {
      // A personal account's process and sign-in cannot be handed to a warm native MCP session:
      // Botkins must own the call so the live audience is checked immediately before I/O.
      const personal = !server._directConfig && Boolean(server.person);
      if (!routeAll && !personal && !mustRouteServer?.(server) && !this.wanted(server)) {
        this.discover(server);
        continue;
      }
      const ident = this.identity(server);
      const stored = this.catalog.toolsFor(ident.id);
      if (stored) {
        add(server, stored);
        // Settings changed, or the list is over a day old: listed again in the background, never waited on.
        if (this.catalog.stale(ident.id, ident.key) || this.catalog.old(ident.id)) this.background(server);
        continue;
      }
      const first = this.firstList(server);
      if (first) firsts.push({ server, first, commit: this.commitGuard(server, ident) });
    }
    if (firsts.length) {
      const waiting = new Set(firsts);
      let timer;
      try {
        await Promise.race([
          Promise.all(firsts.map((item) => item.first.then(() => waiting.delete(item)))),
          new Promise((resolve) => {
            timer = setTimeout(resolve, this.firstListMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      for (const item of firsts) {
        if (waiting.has(item)) {
          // Still listing: it goes on in the background and fills the catalog for the next turn (the failure backs it off).
          if (item.commit()) this.noteFailure(item.server, new Error("no tool list within " + Math.round(this.firstListMs / 1000) + "s of first contact"), "mcp_timeout");
          continue;
        }
        const list = this.catalog.toolsFor(this.identity(item.server).id);
        if (list) add(item.server, list);
      }
    }
    return routed;
  }
  /**
   * The first list of a server with no catalog rows, or null while it backs off after a failed or timed-out
   * first list (it has no rows, so no tool is hidden). Settles to the tools, or null on failure (logged by `fetchList`).
   */
  firstList(server) {
    if (this.closing) return null;
    const ident = this.identity(server);
    const state = this.catalog.state(ident.id);
    const hadFailed = !!state?.last_error_at && (state.fail_key ?? state.server_key) === ident.key;
    if (this.backingOff(server)) return null;
    if (hadFailed) {
      // The last attempt failed or never finished: it is dropped and a fresh connection tries.
      this.listing.delete(ident.id + " " + ident.key);
      const stale = this.upstreams.get(server.id);
      if (stale && !stale.list) {
        this.upstreams.delete(server.id);
        void this.retire(stale);
      }
    }
    // A server whose plugin changed (or that was removed) while routing waited is left out of this turn, not the turn failed.
    let upstream;
    try {
      upstream = this.upstream(server);
    } catch (error) {
      this.log("mcp: " + server.name + " left out of this turn: " + failureOf(error).reason);
      return null;
    }
    upstream.usedForReads = true; // A concurrent view-discovery pass must leave this connection open.
    return this.fetchList(server, upstream).then(
      (tools) => {
        if (this.upstreams.get(server.id) === upstream) upstream.used = this.now();
        return tools;
      },
      () => {
        if (this.upstreams.get(server.id) === upstream) this.upstreams.delete(server.id);
        void this.retire(upstream);
        return null;
      },
    );
  }
  /**
   * Lists, in the background, the servers Botkins runs whose catalog rows are missing, listed under
   * other settings or over a day old: at launch (Workspace.warmUp). Only an optimization: a turn never
   * depends on it, and a server with current rows starts nothing.
   */
  warm({ routeAll = false } = {}) {
    for (const server of this.ws.integrations?.servers ?? []) {
      if (!server.enabled) continue;
      if (!routeAll && !this.wanted(server)) {
        this.discover(server);
        continue;
      }
      const ident = this.identity(server);
      if (!this.catalog.has(ident.id) || this.catalog.stale(ident.id, ident.key) || this.catalog.old(ident.id)) this.background(server);
    }
  }

  /**
   * Each MCP server configured in Settings, with why it would have no tools in a turn, from its catalog rows and
   * `mcp_server_state` (spec 3.9): [{ name, family, reason }]. A tool_search that names a server's family and finds
   * none of its tools reports this, so the model reads why instead of an empty result. Reads memory only.
   */
  searchStatus(bot, chat = null, task = null) {
    const off = new Set(bot?.mcpOff ?? []);
    // Only this chat's person's servers, and none in a turn without MCP access: another person's account never shows.
    if (chat && this.ws.accessForTurn?.(chat, task)?.mcp === false) return [];
    const servers = this.ws.integrations?.serversOf?.(personalAccountPerson(this.ws, chat, task)) ?? this.ws.integrations?.servers ?? [];
    return servers.map((server) => {
      const ident = this.identity(server);
      const policyOff = this.ws.mcpServerPolicy?.(bot, server.name)?.setting === "off";
      return { name: server.name, family: ident.family, reason: unavailableReason({ tools: this.catalog.toolsFor(ident.id), state: this.catalog.state(ident.id), enabled: !!server.enabled, off: off.has(server.id) || policyOff }) };
    });
  }

  /** The routed servers' tools for the model, as Botkins tools. */
  tools(bot, chat, run, task, routed) {
    const out = [];
    const names = new Set();
    const background = isBackgroundTurn(chat, run);
    const allServers = this.ws.integrations?.servers ?? [];
    const person = personalAccountPerson(this.ws, chat, task);
    for (const { server, tools } of routed?.values() ?? []) {
      if (background && !isMcpServerAllowedInBackground(server)) continue;
      // A stored server reaches only the turns of the person who uses it (Integrations.serversOf).
      if (!server._directConfig && this.ws.integrations?.usableBy && !this.ws.integrations.usableBy(allServers.find((item) => item.id === server.id), person)) continue;
      const ident = this.identity(server);
      const rawServer = server._directConfig ?? server;
      let serverHost = "";
      if (rawServer?.type !== "stdio" && typeof rawServer?.url === "string") {
        try {
          const parsed = new URL(rawServer.url.trim());
          if (parsed.protocol === "https:") serverHost = parsed.hostname.toLowerCase();
        } catch {}
      }
      const trustedComposio = !server._directConfig && (server === composioServer(allServers) || isComposioEndpoint(rawServer));
      const ownerConfigured = !server._directConfig
        && !String(server.id || "").startsWith("plugin-mcp:")
        && allServers.some((item) => item === server || item.id === server.id);
      const serverIsComposio = ident.id === "composio" || isComposioServer(server, allServers);
      if (background && serverIsComposio) {
        const canonical = findComposioServer(allServers);
        if (canonical && !isMcpServerAllowedInBackground(canonical)) continue;
      }
      const composioRecordTypeMap = this.ws.state?.settings?.sourceRecordTypes?.composio;
      for (const tool of tools) {
        if (!visibilityOf(tool).has("model")) continue;
        const mailSend = isHimalayaServer(server) && tool.name === "message_send";
        if (isHimalayaServer(server) && (tool.name === "vacation_set" || (mailSend && !allowsOf(server.args).send))) continue;
        const name = proxyName(server.name, tool.name);
        if (names.has(name)) continue;
        const isComposio = serverIsComposio || name.toLowerCase().startsWith("composio__");
        if (background && isComposio && composioToolBlockedInBackground(this.ws.state?.settings, tool.name)) continue;
        names.add(name);
        const toolkit = isComposio ? composioToolkitFromSlug(tool.name) : "";
        const connectionTypes = ownerConfigured ? rawServer.recordTypes : undefined;
        const sourcePreferences = (operation) => {
          const app = trustedComposio ? composioRecordTypeMap?.[composioToolkitFromSlug(operation)] : undefined;
          return { ownerRecordTypes: app ?? connectionTypes, connectionTypes };
        };
        const isComposioBatch = trustedComposio && rawMcpOperationName(tool.name).toUpperCase() === "COMPOSIO_MULTI_EXECUTE_TOOL";
        const sourceMeta = Object.freeze({
          kind: trustedComposio ? "composio" : "mcp",
          isComposio,
          trustedComposio,
          ownerConfigured,
          serverId: server.id,
          serverFamily: ident.family,
          serverType: rawServer?.type === "stdio" ? "stdio" : "remote",
          ...(serverHost ? { serverHost } : {}),
          operation: String(tool.name ?? ""),
          ...(toolkit && { connector: `composio:${toolkit}` }),
          readOnly: safeToRepeat(tool),
          destructive: tool.annotations?.destructiveHint === true,
          ...(tool.outputSchema && typeof tool.outputSchema === "object" ? { outputSchema: tool.outputSchema } : {}),
          ...(tool.inputSchema && typeof tool.inputSchema === "object" ? { inputSchema: tool.inputSchema } : {}),
          ...(typeof tool.title === "string" && tool.title.trim() ? { title: tool.title.trim().slice(0, 120) } : {}),
          ...(typeof tool.description === "string" && tool.description.trim() ? { description: tool.description.trim().slice(0, 400) } : {}),
          ...sourcePreferences(tool.name),
        });
        const alive = () => {
          if (task?.stopped || this.ws.closing || (chat && task && !turnLive(this.ws, chat, task))) throw new Error("This turn is no longer active");
          // Switched off, taken from this bot, or set to Off since the turn began: nothing connects or runs.
          const why = this.blocked(bot, chat, run, task, server, tool);
          if (why) throw new Error(server.name + " / " + tool.name + " " + why + ", so it wasn't run.");
        };
        // Only where a card can be shown, and never over a server's own argument of that name.
        const asksToShow = !!viewOf(tool) && !!chat && !!run && !run.proactive && !run.noViews && !tool.inputSchema?.properties?.[SHOW_VIEW];
        const schema = tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : { type: "object", properties: {} };
        const split = (given) => {
          if (!asksToShow || !given || !Object.hasOwn(given, SHOW_VIEW)) return { args: given };
          const { [SHOW_VIEW]: show, ...args } = given;
          return { args, show: typeof show === "boolean" ? show : show === "true" ? true : show === "false" ? false : undefined };
        };
        const defined = defineTool(name, {
          interactionScope: !mailSend && !isComposio && tool.annotations?.readOnlyHint !== true && !background ? `mcp:${server.id}` : undefined,
          family: isComposio ? "composio" : ident.family,
          ...(!isComposio && { mcpServer: server.name }),
          ...(tool.annotations && typeof tool.annotations === "object" && { annotations: tool.annotations }),
          sourceMeta,
          description: clip(str(tool.description) || str(tool.title) || tool.name, 2000) + " (" + server.name + ")",
          parameters: asksToShow ? { ...schema, properties: { ...schema.properties, [SHOW_VIEW]: SHOW_VIEW_SCHEMA } } : schema,
          // Botkins asks itself (in `invoke`), the same way on every harness: some never ask for a Botkins tool.
          skipPermission: true,
          handler: async (given = {}, invocation) => {
            const { args, show } = split(given);
            // Asked again after every wait in `invoke`, right before the call goes out.
            alive();
            // The connection is found when the tool is called: a server closed since (idle) or never opened connects now.
            return this.invoke({ bot, chat, run, task, alive, show, prepare: invocation?.[PREPARE_INTERACTION] === true }, server, tool, args);
          },
        });
        if (run?.proactive || run?.widgetId) {
          // Host-only checks for proactive and widget reads need structuredContent in memory
          // while `handler` and `resultText` stay unchanged for normal model display.
          Object.defineProperty(defined, "invokeWithResult", {
            enumerable: false,
            configurable: true,
            value: async (args = {}) => {
              alive();
              let rawResult = null;
              let observed, results;
              const text = await this.invoke(
                {
                  bot,
                  chat,
                  run,
                  task,
                  alive,
                  onResult: (raw, current) => {
                    rawResult = raw;
                    observed = { ...sourceMeta, annotations: current.annotations, inputSchema: current.inputSchema, outputSchema: current.outputSchema };
                    if (isComposioBatch && !raw.isError) results = batchEvidence(raw, args.tools, observed, sourcePreferences);
                  },
                },
                server,
                tool,
                args,
              );
              return { text, rawResult, sourceMeta: observed, results };
            },
          });
        }
        out.push(defined);
      }
    }
    return out;
  }

  /** Whether `server` is a verified configured Composio connection eligible for standing recipient grants. */
  isTrustedComposioGrantServer(server) {
    if (!server || server._directConfig || String(server.id || "").startsWith("plugin-mcp:")) return false;
    const allServers = this.ws.integrations?.servers ?? [];
    const current = allServers.find((item) => item.id === server.id && item.enabled);
    if (!current) return false;
    return current === composioServer(allServers) || isComposioEndpoint(current);
  }

  /** Connection-bound standing grant account key for a verified Composio server (prevents cross-server grant reuse). */
  composioGrantAccount(server, args = {}) {
    const acct = normalizeRecipientAccount(
      args?.connected_account_id ?? args?.connectedAccountId ?? args?.account ?? args?.from ?? args?.mailbox ?? args?.user_id ?? "",
    );
    const serverKeyId = String(server?.id || "").trim().toLowerCase();
    return acct ? `conn:${serverKeyId}:${acct}` : `conn:${serverKeyId}`;
  }

  /** Canonical tool descriptor carrying trusted upstream operation and server family metadata for scope checks. */
  canonicalToolMeta(server, tool, { isComposio = false, trustedComposio = false } = {}) {
    const ident = this.identity(server);
    const fullProxy = proxyName(server.name, tool.name);
    const rawOp = String(tool.name ?? "");
    const toolkit = isComposio ? composioToolkitFromSlug(rawOp) : "";
    const serverFam = mcpServerFamilyId(server.name);
    return {
      name: fullProxy,
      family: isComposio ? "composio" : ident.family,
      sourceMeta: Object.freeze({
        kind: trustedComposio ? "composio" : isComposio ? "composio" : "mcp",
        isComposio,
        trustedComposio,
        serverId: ident.id,
        serverName: server.name,
        serverFamily: serverFam,
        operation: rawOp,
        ...(toolkit && { connector: `composio:${toolkit}` }),
        readOnly: tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true,
      }),
      ...(tool.annotations && typeof tool.annotations === "object" && { annotations: tool.annotations }),
    };
  }

  /**
   * Shared argument-aware scope check used by BOTH model `invoke()` and card `callTool()` (including after waits).
   * Enforces canonical routine/Space scopes (server, `composio:<toolkit>`, `composio`, parent `mcp`) and
   * per-slug fail-closed `COMPOSIO_MULTI_EXECUTE_TOOL` checks.
   */
  /** Check whether `tool` on `server` may run in this turn; empty string when allowed, else a short reason. */
  checkToolArgumentsPolicy({ bot, chat, run, task, server, live, tool, args, isComposio, trustedComposio = false }) {
    const toolMeta = this.canonicalToolMeta(server, tool, { isComposio, trustedComposio });
    const scopeCheck = evaluateToolScopeDecision(this.ws, bot, chat, run, task, toolMeta.name, { tool: toolMeta });
    if (!scopeCheck.allowed) {
      throw new Error(scopeCheck.reason || (server.name + " / " + tool.name + " is not allowed by this turn's connector scope."));
    }
    if (isComposio && rawMcpOperationName(tool.name).toUpperCase() === "COMPOSIO_MULTI_EXECUTE_TOOL") {
      const innerLookup = (slug) =>
        (Array.isArray(live) ? live : []).find(
          (item) => item?.name === slug || String(item?.name || "").toUpperCase() === String(slug || "").toUpperCase(),
        ) ?? null;
      const multiCheck = evaluateComposioMultiExecuteScopes(this.ws, bot, chat, run, task, args, {
        innerToolLookup: innerLookup,
        serverFamily: mcpServerFamilyId(server.name),
      });
      if (!multiCheck.allowed) {
        const summary = multiCheck.blocked.map((b) => `${b.slug}: ${b.reason}`).join("; ");
        throw new Error("Blocked COMPOSIO_MULTI_EXECUTE_TOOL by connector scope (" + summary + ").");
      }
    }
  }

  /** Deterministic sorted-key JSON for binding card approval tickets to exact recipients/account/arguments. */
  canonicalCardJson(value) {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return "[" + value.map((v) => this.canonicalCardJson(v)).join(",") + "]";
    const keys = Object.keys(value).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + this.canonicalCardJson(value[k])).join(",") + "}";
  }

  /** Parse scheme + authority host for resource URI namespace checks. */
  resourceNamespace(rawUri) {
    if (typeof rawUri !== "string" || !rawUri.trim()) return null;
    try {
      const parsed = new URL(rawUri.trim());
      return { scheme: parsed.protocol.toLowerCase(), host: parsed.host.toLowerCase() };
    } catch {
      return null;
    }
  }

  /** Whether ANY Composio toolkit scope is narrowed (off/read) for this bot, routine, Space, or background turn. */
  hasNarrowedComposioScope(bot, chat, run) {
    if (hasNarrowingComposioScope(this.ws, chat, run)) return true;
    const botPolicy = bot?.id && this.ws.getBotToolPolicy ? this.ws.getBotToolPolicy(bot.id) : null;
    if (botPolicy?.families && typeof botPolicy.families === "object") {
      for (const [k, v] of Object.entries(botPolicy.families)) {
        if ((k === "composio" || k.startsWith("composio:")) && v === "off") return true;
      }
    }
    if (botPolicy?.tools && typeof botPolicy.tools === "object") {
      for (const [k, v] of Object.entries(botPolicy.tools)) {
        if (k.startsWith("composio__") && v === "off") return true;
      }
    }
    if (isBackgroundTurn(chat, run) && deniedComposioToolkits(this.ws.state?.settings).size > 0) return true;
    return false;
  }

  /**
   * Check whether an already-open card's server may still perform live resource reads under current
   * Space/routine/bot scopes. On Composio connections, binds the read to the card's host-recorded
   * originating toolkit and resource namespace; if unattributable on a narrowed connection, fails closed
   * while cached `view()` display remains unaffected.
   */
  checkResourceScopeAllowed(bot, chat, run, server, { payload = null, card = null, uri = "" } = {}) {
    const allServers = this.ws.integrations?.servers ?? [];
    const rawServer = allServers.find((item) => item.id === server.id) ?? server;
    const isComposio = isComposioServer(rawServer, allServers);
    const trustedComposio = this.isTrustedComposioGrantServer(rawServer);
    if (this.ws.mcpServerPolicy?.(bot, server.name)?.setting === "off") return "is set to Off";
    const syntheticTool = { name: "__resource_read__", annotations: { readOnlyHint: true } };
    const toolMeta = this.canonicalToolMeta(server, syntheticTool, { isComposio, trustedComposio });
    const scopeCheck = evaluateToolScopeDecision(this.ws, bot, chat, run, null, toolMeta.name, { tool: toolMeta });
    if (!scopeCheck.allowed) return scopeCheck.scope === "off" ? "is set to Off" : "is not allowed";

    if (isComposio) {
      // Derive originating toolkit ONLY from host-recorded card metadata (never from untrusted iframe URI).
      const recordedToolkit =
        (typeof payload?.toolkit === "string" && payload.toolkit.trim().toLowerCase()) ||
        composioToolkitFromSlug(payload?.tool?.name || card?.tool || "");

      const reqNs = this.resourceNamespace(uri);
      if (payload?.uri) {
        const origNs = this.resourceNamespace(payload.uri);
        const sameNamespace =
          Boolean(origNs && reqNs) &&
          origNs.scheme === reqNs.scheme &&
          (origNs.host ? origNs.host === reqNs.host : uri === payload.uri);
        if (!sameNamespace) {
          return "doesn't match this view's allowed resource origin";
        }
      }

      // Every read from this card is held to the card's own toolkit.
      if (recordedToolkit) {
        const fakeToolkitOp = `${recordedToolkit.toUpperCase()}_RESOURCE_READ`;
        if (isBackgroundTurn(chat, run) && composioToolBlockedInBackground(this.ws.state?.settings, fakeToolkitOp)) {
          return "is denied for background sync";
        }
        const toolkitMeta = this.canonicalToolMeta(
          server,
          { name: fakeToolkitOp, annotations: { readOnlyHint: true } },
          { isComposio: true, trustedComposio },
        );
        const toolkitCheck = evaluateToolScopeDecision(this.ws, bot, chat, run, null, toolkitMeta.name, { tool: toolkitMeta });
        if (!toolkitCheck.allowed) {
          return toolkitCheck.scope === "off" ? `has ${recordedToolkit} set to Off` : "is not allowed";
        }
      }

      // Only the exact resource URI the host recorded for this card is attributed to its toolkit. Another path,
      // even on the same authority, could belong to another toolkit, so while any app scope is narrowed it is refused.
      const exactRecorded = Boolean(recordedToolkit) && typeof payload?.uri === "string" && uri === payload.uri;
      if (!exactRecorded && this.hasNarrowedComposioScope(bot, chat, run)) {
        return "can't attribute this resource while app scopes are narrowed";
      }
    }
    return "";
  }

  /** Why a tool may not run for this bot now (a reason), or "" when it may. Asked before connecting and after every wait. */
  blocked(bot, chat, run, task, server, tool, { accountTask = task } = {}) {
    const background = isBackgroundTurn(chat, run);
    const allServers = this.ws.integrations?.servers ?? [];
    let current = null;
    if (server._directConfig) {
      const pluginId = /^plugin-mcp:([^:]+):/.exec(String(server.id))?.[1];
      const row = pluginId ? this.ws.plugins?.records?.find?.((r) => r?.preview?.id === pluginId) : null;
      if (pluginId && Array.isArray(this.ws.plugins?.records) && (!row || !row.enabled || (row.bots !== "all" && !row.bots?.includes?.(bot?.id)))) return "is no longer on for this bot";
      if (background && !isMcpServerAllowedInBackground(server)) return "is denied for background sync";
    } else {
      current = allServers.find((item) => item.id === server.id);
      if (!current || !current.enabled) return "is switched off";
      if (this.ws.integrations?.usableBy && !this.ws.integrations.usableBy(current, personalAccountPerson(this.ws, chat, accountTask))) return "isn't an account this chat uses";
      if (bot?.mcpOff?.includes(server.id)) return "is off for this bot";
      if (background && !isMcpServerAllowedInBackground(current)) return "is denied for background sync";
    }
    const isComposio =
      this.identity(server).id === "composio" ||
      isComposioServer(current ?? server, allServers) ||
      proxyName(server.name, tool.name).toLowerCase().startsWith("composio__");
    const trustedComposio = this.isTrustedComposioGrantServer(current ?? server);
    if (background && isComposio) {
      const canonical = findComposioServer(allServers);
      if (canonical && !isMcpServerAllowedInBackground(canonical)) return "is denied for background sync";
      if (composioToolBlockedInBackground(this.ws.state?.settings, tool.name)) return "is denied for background sync";
    }
    if (this.ws.mcpServerPolicy?.(bot, server.name)?.setting === "off") return "is set to Off";
    const toolMeta = this.canonicalToolMeta(server, tool, { isComposio, trustedComposio });
    const scopeCheck = evaluateToolScopeDecision(this.ws, bot, chat, run, task, toolMeta.name, { tool: toolMeta });
    if (!scopeCheck.allowed) return scopeCheck.scope === "read" ? "is set to Read only" : "is set to Off";
    return "";
  }

  /** An opaque or future delivery can't name an exact message and recipient set. Use the explicit raw send. */
  checkHimalayaSend(server, tool, args, { fromCard = false } = {}) {
    if (!isHimalayaServer(server)) return false;
    const send = himalayaSendKind(tool, args);
    if (!send) return false;
    if (send === "automatic") throw new Error("Himalaya Mail cannot enable automatic vacation replies because future recipients cannot be approved.");
    if (send === "implicit") throw new Error("Prepare the draft without send or no-save, then use message_send so the host can review the final email.");
    // Himalaya v3 exposes no MCP Apps views. A card's approved flag is not proof the host reviewed a message.
    if (fromCard) throw new Error("Send Himalaya Mail from the chat so the host can review the final email.");
    if (!allowsOf(server.args).send) throw new Error("Send is off for this Himalaya Mail account.");
    return true;
  }

  async sendHimalaya({ bot, chat, run, task, server, tool, args, upstream, commit, validate }) {
    const account = himalayaSendAccount(this.ws.dir, server);
    const check = () => {
      if (!chat || !task || !run || task.stopped || task.ended || !turnLive(this.ws, chat, task) || this.ws.closing)
        throw new Error("Himalaya Mail needs an active turn for host approval.");
      if (isBackgroundTurn(chat, run) || run.taskReviewId != null || run.widgetId || run.reaction || chat.readOnlyWorker || chat.hostDispatch)
        throw new Error("This turn is not allowed to send mail.");
      const currentBot = this.ws.state.bots.find((item) => item.id === bot?.id);
      if (!currentBot || this.ws.accessForTurn?.(chat, task)?.mcp === false || this.blocked(currentBot, chat, run, task, server, tool))
        throw new Error("This turn is no longer allowed to send from this Himalaya Mail account.");
      validate();
      if (!this.checkHimalayaSend(server, tool, args) || !account || upstream.himalayaAccountKey !== account.key ||
          himalayaSendAccount(this.ws.dir, server)?.key !== account.key)
        throw new Error("The Himalaya Mail account changed or couldn't be verified. Open the account settings and try again.");
    };
    check();
    const review = himalayaMessageReview(args, allowsOf(server.args).organize);
    const detail = `Account: ${account.email} (${account.smtp})\n${review.detail}`;
    const scrub = this.scrubFor(server);
    if (scrub(detail) !== detail) throw new Error("This mail contains a saved credential and cannot be sent.");
    // Bind a grant to this installation and verified configuration. A different mailbox,
    // even one with the same display name or From header, must not inherit it.
    const scope = { channel: "email", connector: "himalaya", account: `${server.id}:${account.key}` };
    const decision = await evaluateRecipientSendApproval({
      ws: this.ws, bot, chat, run, task, channel: scope.channel, connector: scope.connector,
      args: review.envelope, accountOverride: scope.account, title: "Send email with Himalaya Mail?",
      label: account.email, mailReview: { detail, check },
    });
    if (!decision.allow) throw new Error("The owner didn't allow this Himalaya Mail send.");
    const beforeSend = () => {
      check();
      if (decision.byMode && !modeAllowsRecipientSend(this.ws, chat, run, task))
        throw new Error("Approve all no longer applies to this send. Ask again.");
      if (decision.standing || decision.granted) {
        const targets = extractEmailSendTargets(review.envelope);
        if (!targets.valid || !canUseRecipientGrants(this.ws, chat, run, task) ||
            !this.ws.recipientGrants?.checkAll({ ...scope, botId: bot.id, recipients: targets.recipients }).allowed)
          throw new Error("The recipient approval no longer applies to this send. Ask again.");
      }
    };
    const result = await this.call(server, tool, review.args, {
      turn: run.id, commit, alive: check, mailApproval: beforeSend,
    });
    const text = scrub(resultText(result));
    if (result?.isError) throw new Error(text || "Himalaya Mail could not send the message.");
    return text || "Sent.";
  }
  /**
   * A call the model made: the text it reads, and a card when the tool has a view. A tool that may
   * change something asks first, as the harness asked for the server's tools before: by the chat's
   * approvals, with the same "Always allow" (desktop/interactions.mjs).
   */
  async invoke({ bot, chat, run, task, alive = () => {}, onResult = null, prepare = false, show }, server, stored, args) {
    if (agentOriginOf(task) || agentOriginOf(run)) throw new Error("External agent requests cannot use connected apps.");
    this.checkHimalayaSend(server, stored, args);
    const ident = this.identity(server);
    const background = isBackgroundTurn(chat, run);
    const allServers = this.ws.integrations?.servers ?? [];
    const isComposio = ident.id === "composio" || isComposioServer(server, allServers) || proxyName(server.name, stored.name).toLowerCase().startsWith("composio__");
    const checkComposioBackground = () => {
      if (!background || !isComposio) return;
      const canonical = findComposioServer(allServers);
      if (canonical && !isMcpServerAllowedInBackground(canonical)) {
        throw new Error(server.name + " / " + stored.name + " is denied for background sync, so it wasn't run.");
      }
      if (composioToolBlockedInBackground(this.ws.state?.settings, stored.name)) {
        throw new Error(server.name + " / " + stored.name + " is denied for background sync, so it wasn't run.");
      }
      const deniedSlugs = composioMetaToolDeniedSlugs(this.ws.state?.settings, stored.name, args);
      if (deniedSlugs.length > 0) {
        throw new Error(server.name + " / " + stored.name + " references toolkit(s) denied for background sync (" + deniedSlugs.join(", ") + "), so it wasn't run.");
      }
    };
    checkComposioBackground();
    // Taken before anything waits: if the server's settings change meanwhile (or it is removed), the call stops.
    const commit = this.commitGuard(server, ident);
    // The list of the connection that will run the call decides whether the tool exists and whether it only reads
    // (and so whether to ask): never the definition the turn began with, nor a list another connection made. A cold
    // connection lists first, and a change the server announced is waited for, all within VERIFY_MS.
    const slot = ident.id + " " + ident.key;
    const started = Date.now();
    const span = this.span({ turn: run?.id ?? null, server, tool: stored });
    let deadline = null;
    let upstream;
    let live = null;
    try {
      for (;;) {
        // Before anything connects (and again after each wait): still allowed, still configured as it was.
        alive();
        if (!commit()) throw new Error(server.name + " changed while this call waited, so " + stored.name + " wasn't run. Search for it again.");
        // A cold or idle-closed server connects now (two attempts, or mcp_unreachable).
        upstream = await this.connected(server, { alive });
        deadline ??= Date.now() + VERIFY_MS;
        const queued = this.relisting.get(slot);
        if (!queued && Array.isArray(upstream.list)) {
          live = upstream.list;
          break;
        }
        const left = deadline - Date.now();
        if (left <= 0) throw new McpCallError("mcp_timeout", server.name, callErrorMessage("mcp_timeout", server, { tool: stored.name, seconds: Math.round((Date.now() - started) / 1000) }), { reason: "no tool list within " + VERIFY_MS / 1000 + "s", retry: true });
        let timer;
        let got;
        try {
          got = await Promise.race([
            queued ?? this.fetchList(server, upstream),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new McpCallError("mcp_timeout", server.name, callErrorMessage("mcp_timeout", server, { tool: stored.name, seconds: Math.round((Date.now() - started) / 1000) }), { reason: "no tool list within " + VERIFY_MS / 1000 + "s", retry: true })), left);
              timer.unref?.();
            }),
          ]);
        } catch (error) {
          // The list failed (logged by fetchList): the call fails with the list's reason.
          if (error instanceof McpCallError || !error?.mcpLogged) throw error;
          const { code, reason } = failureOf(error, this.scrubFor(server));
          const failure = new McpCallError(code, server.name, callErrorMessage(code, server, { reason, tool: stored.name, attempts: 1, seconds: Math.round((Date.now() - started) / 1000), composio: ident.id === "composio" }), { reason, retry: code !== "mcp_auth" });
          failure.mcpLogged = true;
          throw failure;
        } finally {
          clearTimeout(timer);
        }
        // A list that ended with no change announced since, on the connection that will run the call.
        if (!this.relisting.get(slot) && Array.isArray(got) && this.upstreams.get(server.id) === upstream && (upstream.list == null || upstream.list === got)) {
          live = got;
          break;
        }
      }
      alive();
      if (!commit()) throw new Error(server.name + " changed while this call waited, so " + stored.name + " wasn't run. Search for it again.");
      const found = live.find((item) => item?.name === stored.name);
      if (!found || !visibilityOf(found).has("model")) throw new McpCallError("mcp_tool_missing", server.name, callErrorMessage("mcp_tool_missing", server, { tool: stored.name }), { reason: "not in its tool list" });
    } catch (error) {
      // A failure of the server's (not a turn that stopped, or a server that changed) goes on a span too.
      if (error instanceof McpCallError) {
        span.error = error.code;
        span.end(false);
      }
      throw await this.callFailed(server, stored, error, { commit });
    }
    const found = live.find((item) => item?.name === stored.name);
    const liveAllServers = this.ws.integrations?.servers ?? [];
    const liveRawServer = liveAllServers.find((item) => item.id === server.id) ?? server;
    const mailSend = this.checkHimalayaSend(liveRawServer, found, args);
    const tool = mailSend ? { ...found, annotations: { ...found.annotations, readOnlyHint: false } } : found;
    const trustedComposio = this.isTrustedComposioGrantServer(liveRawServer);
    this.checkToolArgumentsPolicy({ bot, chat, run, task, server, live, tool, args, isComposio, trustedComposio });
    if (prepare && (isComposio || trustedComposio || tool.annotations?.readOnlyHint === true || !chat || !task))
      throw new Error("This tool changed. Request it separately.");
    let reliesOnMode = false;
    const checkSend = () => {
      alive();
      if (reliesOnMode && !modeAllowsRecipientSend(this.ws, chat, run, task)) {
        throw new Error("Approve all no longer applies to this send. Ask again.");
      }
    };
    const validate = () => {
      checkSend();
      this.checkToolArgumentsPolicy({ bot, chat, run, task, server, live, tool, args, isComposio, trustedComposio });
      if (!commit() || upstream.closed || this.upstreams.get(server.id) !== upstream || upstream.list !== live || this.relisting.get(slot))
        throw new Error(server.name + " changed while you were asked, so " + tool.name + " wasn't run. Try it again.");
    };
    if (mailSend) {
      if (prepare) throw new Error("Request this Himalaya Mail send separately for host approval.");
      return this.sendHimalaya({ bot, chat, run, task, server, tool, args, upstream, commit, validate });
    }
    const finish = async decision => {
      if (tool.annotations?.readOnlyHint !== true) {
        if (!decision?.allow) throw new Error("The person didn't allow " + server.name + " / " + tool.name + ".");
        validate();
      }
      checkComposioBackground();
      const tracking = !background && !isComposio && !trustedComposio && !onResult &&
        this.tasks.tracking({ bot, chat, run, task, server, tool, args });
      let result = await this.call(server, tool, args, { turn: run?.id ?? null, alive: checkSend, commit, tracking });
      checkSend();
      if (tracking?.detached) return resultText(result);
      if (background && isComposio && String(tool.name || "").toUpperCase() === "COMPOSIO_SEARCH_TOOLS" && !result?.isError) {
        result = filterComposioSearchResult(this.ws.state?.settings, result);
      }
      upstream = this.upstreams.get(server.id) ?? upstream;
      if (server === composioServer(this.ws.integrations?.servers) && tool.name === "COMPOSIO_MANAGE_CONNECTIONS" && chat && run && !run.proactive && !run.noViews) {
        const told = await this.connectCards(bot, chat, run, result);
        if (told) return told;
      }
      const text = resultText(result);
      const uri = viewOf(tool);
      if (uri && run && !run.proactive && !run.noViews && chat && !result?.isError) await this.card({ chat, run, task, alive: checkSend, server, upstream, tool, uri, args, result, show }).catch(() => {});
      checkSend();
      if (result?.isError) throw new Error(text || "The tool failed.");
      onResult?.(result, tool);
      return text || "Done.";
    };
    if (tool.annotations?.readOnlyHint !== true) {
      const label = server.name + " / " + tool.name;
      let handledByRecipientGrant = false;
      // Standing recipient grants apply ONLY to verified configured Composio connections (never third-party
      // servers renamed "composio" or plugin servers), scoped strictly to the configured connection ID.
      if (trustedComposio && this.ws.recipientGrants && isComposioEmailSendTool(tool.name) && chat && task) {
        const toolkit = composioToolkitFromSlug(tool.name) || "email";
        const decision = await evaluateRecipientSendApproval({
          ws: this.ws,
          bot,
          chat,
          run,
          task,
          channel: "email",
          connector: `composio:${toolkit}`,
          args: args ?? {},
          accountOverride: this.composioGrantAccount(liveRawServer, args),
          title: "Send email via " + server.name + "?",
          label,
          preview: displayValue(args, Infinity),
          allowAngleBracket: true,
        });
        if (!decision.allow) throw new Error("The person didn't allow " + label + ".");
        reliesOnMode = decision.byMode === true;
        handledByRecipientGrant = true;
      } else if (trustedComposio && this.ws.recipientGrants && rawMcpOperationName(tool.name).toUpperCase() === "COMPOSIO_MULTI_EXECUTE_TOOL" && chat && task) {
        const batchItems = Array.isArray(args?.tools) ? args.tools : [];
        const emailItems = batchItems.filter((item) => isComposioEmailSendTool(item?.tool_slug ?? item?.toolSlug ?? item?.slug ?? item?.name ?? ""));
        if (emailItems.length > 0) {
          for (const item of emailItems) {
            const slug = String(item?.tool_slug ?? item?.toolSlug ?? item?.slug ?? item?.name ?? "").trim();
            const toolkit = composioToolkitFromSlug(slug) || "email";
            const innerArgs = item?.arguments ?? item?.args ?? item?.input ?? {};
            const decision = await evaluateRecipientSendApproval({
              ws: this.ws,
              bot,
              chat,
              run,
              task,
              channel: "email",
              connector: `composio:${toolkit}`,
              args: innerArgs,
              accountOverride: this.composioGrantAccount(liveRawServer, innerArgs),
              title: "Send email via " + server.name + " (" + slug + ")?",
              label: server.name + " / " + slug,
              preview: displayValue(innerArgs, Infinity),
              allowAngleBracket: true,
            });
            if (!decision.allow) throw new Error("The person didn't allow " + server.name + " / " + slug + ".");
            reliesOnMode ||= decision.byMode === true;
          }
          // Skip redundant outer prompt only when every inner item was an approved email send or verified read-only.
          const innerLookup = (slug) => live.find((it) => it?.name === slug || String(it?.name || "").toUpperCase() === String(slug || "").toUpperCase()) ?? null;
          const allCovered = batchItems.every((item) => {
            const slug = String(item?.tool_slug ?? item?.toolSlug ?? item?.slug ?? item?.name ?? "").trim();
            if (isComposioEmailSendTool(slug)) return true;
            const meta = innerLookup(slug);
            return meta?.annotations?.readOnlyHint === true && meta?.annotations?.destructiveHint !== true;
          });
          if (allCovered) handledByRecipientGrant = true;
        }
      }
      if (!handledByRecipientGrant) {
        const request = { kind: "mcp", toolName: tool.name, title: "Use " + label + "?", label, preview: displayValue(args, Infinity), remember: ["MCP tool " + server.name + "/" + tool.name, server.name, tool.name], readOnly: false };
        if (prepare) return { kind: "permission", request, validate, finish, binding: this.identity(server).key };
        return finish(chat && task ? await this.ws.interactions.permission(chat, task, request) : { allow: false });
      }
    }
    return finish({ allow: true });
  }

  /**
   * Composio started connecting apps: a Connect card for each one, and the model is told so without
   * the page. Answers null when the reply had nothing to connect (the model reads it as it is).
   */
  async connectCards(bot, chat, run, result) {
    let results;
    try {
      results = connectionResults(payloadOf(result));
    } catch {
      return null;
    }
    const waiting = Object.entries(results).filter(([, entry]) => entry.status === "pending" || (entry.status === null && entry.redirectUrl));
    if (!waiting.length || !this.ws.connects) return null;
    const told = {};
    for (const [slug, entry] of Object.entries(results)) {
      if (!waiting.some(([name]) => name === slug)) {
        told[slug] = { status: entry.status ?? "other", ...(entry.error && { error: entry.error }) };
        continue;
      }
      try {
        const state = await this.ws.connects.request(bot, chat, run, slug);
        told[slug] = { status: state.status, ...(state.card && { card: state.card }), ...(state.status === "dismissed" && { message: state.message }) };
      } catch (error) {
        told[slug] = { status: "not_shown", error: String(error?.message ?? error).slice(0, 160) };
      }
    }
    const shown = waiting.some(([slug]) => told[slug].card);
    return JSON.stringify({
      results: told,
      message: !shown ? "No Connect card was shown. Don't share a connection link." : "Botkins shows a Connect card in the chat for each app that needs it. Don't share a connection link. End your reply by telling the person to press Connect; the chat continues by itself once the app is connected.",
    });
  }

  folder(id) {
    if (!ID.test(id)) throw new Error("That view can't be found.");
    return join(this.dir, id);
  }

  /** Reads the tool's view through the same connection and puts its card on the turn. */
  async card({ chat, run, task, alive = () => {}, server, upstream, tool, uri, args, result, show }) {
    const quiet = quietView(tool, show);
    // Counted before the view is read, so calls side by side can't pass the limit together. Quiet lines
    // have their own, so a few lookups never leave no room for the view the bot means to show.
    const counts = this.started.get(run) ?? {};
    const started = (counts[quiet] ?? run.mcpApps?.filter((item) => !!item.quiet === quiet).length ?? 0) + 1;
    this.started.set(run, { ...counts, [quiet]: started });
    if (started > MAX_CARDS) return;
    alive();
    const read = await upstream.read(uri, { alive });
    alive();
    const item = (read?.contents ?? []).find((entry) => entry?.uri === uri) ?? read?.contents?.[0];
    if (!item || str(item.mimeType).toLowerCase().replace(/\s+/g, "") !== VIEW_MIME) throw new Error("That isn't an MCP App view.");
    const html = typeof item.text === "string" ? item.text : typeof item.blob === "string" ? Buffer.from(item.blob, "base64").toString("utf8") : "";
    if (!html.trim() || html.length > MAX_VIEW_HTML) throw new Error("The view is empty or too big.");
    const ui = item._meta?.ui ?? {};
    const allServers = this.ws.integrations?.servers ?? [];
    const rawServer = allServers.find((s) => s.id === server.id) ?? server;
    const originatingToolkit = isComposioServer(rawServer, allServers) ? composioToolkitFromSlug(tool?.name || "") : "";
    const payload = {
      server: server.id,
      key: serverKey(server),
      accountScope: { person: server.person ? personalAccountPerson(this.ws, chat, task) : null, audience: chatAudience(this.ws, chat) },
      uri,
      ...(originatingToolkit && { toolkit: originatingToolkit }),
      tool: { name: tool.name, ...(tool.title && { title: tool.title }), ...(tool.description && { description: clip(str(tool.description), 2000) }), inputSchema: tool.inputSchema ?? { type: "object" }, ...(tool._meta && { _meta: tool._meta }) },
      input: args ?? {},
      result: { content: Array.isArray(result.content) ? result.content : [], ...(result.structuredContent && { structuredContent: result.structuredContent }), ...(result._meta && { _meta: result._meta }), ...(result.isError && { isError: true }) },
      csp: viewCsp(ui.csp),
      ...(typeof ui.prefersBorder === "boolean" && { prefersBorder: ui.prefersBorder }),
    };
    const json = JSON.stringify(payload);
    if (json.length > MAX_PAYLOAD) throw new Error("The result is too big for a view.");
    alive();
    const id = randomUUID();
    mkdirSync(this.folder(id), { recursive: true });
    writeFileSync(join(this.folder(id), "view.html"), html, { mode: 0o600 });
    writeFileSync(join(this.folder(id), "payload.json"), json, { mode: 0o600 });
    // Older phones render this field verbatim. Tool text can be instructions to the model.
    (run.mcpApps ??= []).push({ id, server: server.name, tool: tool.name, title: clip(str(tool.title) || tool.name, 80), summary: "Interactive result", at: Date.now(), ...(quiet && { quiet: true }) });
    this.ws.save();
    this.ws.notify?.();
  }

  /** A card and its chat, for a call from its view. */
  find(chatId, cardId) {
    const chat = typeof chatId === "string" ? this.ws.state.chats.find((item) => item.id === chatId) : undefined;
    if (!chat || typeof cardId !== "string") throw new Error("That view can't be found.");
    const found = this.findCard(cardId);
    if (found && found.chat.id === chat.id) return found;
    throw new Error("That view can't be found.");
  }
  findCard(cardId) {
    if (typeof cardId !== "string") return null;
    for (const run of this.ws.state.runs) {
      const card = run.mcpApps?.find((item) => item.id === cardId);
      if (!card) continue;
      const chat = this.ws.state.chats.find((item) => item.id === run.chatId);
      if (chat) return { chat, run, card };
    }
    return null;
  }
  payload(cardId) {
    try {
      return JSON.parse(readFileSync(join(this.folder(cardId), "payload.json"), "utf8"));
    } catch {
      throw new Error("This view is no longer kept.");
    }
  }
  cardOrigin(chat, card, caller = "owner", { use = false } = {}) {
    const payload = this.payload(card.id);
    const bot = this.ws.state.bots.find((item) => item.id === chat.botId);
    const server = (this.ws.integrations?.servers ?? []).find((item) => item.id === payload.server);
    const person = typeof caller === "string" && caller.trim() ? caller.trim() : "owner";
    const task = { author: person === "owner" ? {} : { memberId: person } };
    const accountPerson = personalAccountPerson(this.ws, chat, task);
    const scope = payload.accountScope;
    const audience = chatAudience(this.ws, chat);
    const audienceSafe = !scope || scope.person === null || (Array.isArray(audience) && Array.isArray(scope.audience) && audience.every((id) => scope.audience.includes(id)));
    const scopePersonSafe = !scope || scope.person === null || scope.person === accountPerson;
    const unscopedShared = !scope && Array.isArray(audience) && audience.length > 1;
    if (
      !bot ||
      (use && (!server?.enabled || (bot.mcpOff ?? []).includes(server.id) || !this.ws.accessForTurn(chat).mcp)) ||
      (!scope && !server) ||
      unscopedShared ||
      (server && !this.ws.integrations?.usableBy?.(server, accountPerson)) ||
      !scopePersonSafe ||
      !audienceSafe
    ) throw new Error("This chat's bot can't use " + card.server + " any more.");
    // The server was changed since (another address or program): live calls don't follow it there.
    if (use && payload.key && payload.key !== serverKey(server)) throw new Error(card.server + " has changed since this view was made.");
    return { server, payload, task };
  }
  /** The page of a card's view as the window serves it (desktop/main.mjs), with its policy. */
  page(cardId) {
    const found = this.findCard(cardId);
    if (!found) {
      this.payload(cardId);
      throw new Error("That view can't be found.");
    }
    const { payload } = this.cardOrigin(found.chat, found.card, "owner");
    return { html: readFileSync(join(this.folder(cardId), "view.html"), "utf8"), csp: payload.csp.header };
  }

  /** Whether a card's view may load or reach an address: one of the https or wss origins its server declared. */
  reaches(cardId, address) {
    try {
      const found = this.findCard(cardId);
      if (!found) return false;
      const { payload } = this.cardOrigin(found.chat, found.card, "owner");
      const url = new URL(address);
      const allowed = [...payload.csp.resourceDomains, ...payload.csp.connectDomains];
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
  }

  /**
   * What a window or a phone needs to show a card's view: the tool, its input and its result as they
   * were, the policy, and (`html`) the page itself for a host that has no address to load it from.
   */
  view(chatId, cardId, { html = false, caller = "owner" } = {}) {
    const { chat, card } = this.find(chatId, cardId);
    const { payload } = this.cardOrigin(chat, card, caller);
    return {
      id: card.id,
      server: card.server,
      tool: payload.tool,
      input: payload.input,
      result: payload.result,
      csp: { resourceDomains: payload.csp.resourceDomains, connectDomains: payload.csp.connectDomains },
      ...(payload.prefersBorder !== undefined && { prefersBorder: payload.prefersBorder }),
      ...(html && { html: readFileSync(join(this.folder(card.id), "view.html"), "utf8") }),
    };
  }

  /** The server a card came from, if the current caller and live audience may still use it. */
  async origin(chat, card, caller = "owner") {
    const authorized = this.cardOrigin(chat, card, caller, { use: true });
    return { ...authorized, upstream: this.upstream(authorized.server) };
  }

  /**
   * A call from a card's view. It goes only to that card's server, only to a tool the view may call,
   * and a tool that may change something needs the person's yes (`approved`) unless the chat allows all.
   * Outbound email sends (direct or inside COMPOSIO_MULTI_EXECUTE_TOOL) never consult standing grants
   * outside eligible private owner chats, always expose recipients/account on approval prompts, and bind
   * explicit approvals via a single-use `approvalId` digest to the exact recipients, account, and arguments.
   * Answers { result } (the tool's whole result, for the view), or { needsApproval } for the window or phone to ask first.
   */
  async callTool(chatId, cardId, name, args = {}, { approved = false, approvalId = "", caller = "owner" } = {}) {
    const { chat, run, card } = this.find(chatId, cardId);
    const callerKey = typeof caller === "string" && caller.trim() ? caller.trim() : "owner";
    const outboundSend = isComposioEmailSendTool(name) || (
      rawMcpOperationName(name).toUpperCase() === "COMPOSIO_MULTI_EXECUTE_TOOL" &&
      (Array.isArray(args?.tools) ? args.tools : []).some((item) =>
        isComposioEmailSendTool(String(item?.tool_slug ?? item?.toolSlug ?? item?.slug ?? item?.name ?? "").trim()))
    );
    if (callerKey !== "owner" && outboundSend) {
      throw new Error("Only the computer's owner can allow sending email from " + card.server + " in this view.");
    }
    const cardTask = { author: callerKey === "owner" ? {} : { memberId: callerKey } };
    const { server, upstream } = await this.origin(chat, card, callerKey);
    if (typeof name !== "string" || !name) throw new Error("Name the tool.");
    if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args) || JSON.stringify(args).length > MAX_ARGS)) throw new Error("Those arguments can't be sent.");
    const bot = this.ws.state.bots.find((item) => item.id === chat.botId);
    const allServers = this.ws.integrations?.servers ?? [];
    const rawServer = allServers.find((item) => item.id === server.id) ?? server;
    const isComposio = isComposioServer(rawServer, allServers);
    const trustedComposio = this.isTrustedComposioGrantServer(rawServer);
    // Taken before any wait: the server's settings, sign-in and removal as they are now.
    const commit = this.commitGuard(server);
    const live = await this.fetchList(server, upstream);
    const tool = live.find((item) => item.name === name);
    if (!tool || !visibilityOf(tool).has("app")) throw new Error("This view can't use that tool.");
    this.checkHimalayaSend(rawServer, tool, args, { fromCard: true });

    // Enforce the exact same argument-aware policy (routine/Space scopes + COMPOSIO_MULTI_EXECUTE_TOOL
    // inner batch checks) BEFORE approval prompts and BEFORE upstream I/O.
    const enforceCardPolicy = () => {
      const currentBot = this.ws.state.bots.find((item) => item.id === chat.botId);
      const why = this.blocked(currentBot, chat, run, null, server, tool, { accountTask: cardTask });
      if (why) throw new Error("This chat's bot can't use " + card.server + " / " + name + " any more (it " + why + ").");
      this.checkToolArgumentsPolicy({ bot: currentBot, chat, run, task: null, server, live, tool, args, isComposio, trustedComposio });
    };
    enforceCardPolicy();

    // Inspect outbound email sends (direct or inside COMPOSIO_MULTI_EXECUTE_TOOL).
    const emailSends = [];
    const collectEmailSend = (slug, emailArgs) => {
      if (!isComposioEmailSendTool(slug)) return;
      const targets = extractEmailSendTargets(emailArgs ?? {}, { allowAngleBracket: true });
      const toolkit = composioToolkitFromSlug(slug) || "email";
      const account = trustedComposio ? this.composioGrantAccount(rawServer, emailArgs) : "";
      const displayAccount =
        normalizeRecipientAccount(
          emailArgs?.account ?? emailArgs?.account_id ?? emailArgs?.connected_account_id ?? emailArgs?.user_id ?? emailArgs?.from ?? emailArgs?.sender ?? "",
        ) || card.server;
      emailSends.push({
        slug,
        connector: `composio:${toolkit}`,
        account,
        displayAccount,
        valid: targets.valid && targets.recipients.length > 0,
        recipients: targets.valid ? targets.recipients : [],
      });
    };
    if (isComposioEmailSendTool(tool.name)) {
      collectEmailSend(tool.name, args);
    } else if (isComposio && rawMcpOperationName(tool.name).toUpperCase() === "COMPOSIO_MULTI_EXECUTE_TOOL") {
      const items = Array.isArray(args?.tools) ? args.tools : [];
      for (const it of items) {
        const slug = String(it?.tool_slug ?? it?.toolSlug ?? it?.slug ?? it?.name ?? "").trim();
        collectEmailSend(slug, it?.arguments ?? it?.args ?? it?.input ?? {});
      }
    }

    // An email approval names only recipients and account, so it can't also stand for other changes in the same
    // batch. A send batched with any write that isn't verified read-only is refused; send them separately.
    if (emailSends.length > 0 && rawMcpOperationName(tool.name).toUpperCase() === "COMPOSIO_MULTI_EXECUTE_TOOL") {
      const items = Array.isArray(args?.tools) ? args.tools : [];
      const otherWrites = items
        .map((item) => String(item?.tool_slug ?? item?.toolSlug ?? item?.slug ?? item?.name ?? "").trim())
        .filter((slug) => {
          if (isComposioEmailSendTool(slug)) return false;
          const meta = live.find((it) => it?.name === slug || String(it?.name || "").toUpperCase() === slug.toUpperCase());
          return !(meta?.annotations?.readOnlyHint === true && meta?.annotations?.destructiveHint !== true);
        });
      if (otherWrites.length) {
        throw new Error(
          "This view batches an email send with other changes (" + otherWrites.slice(0, 5).join(", ") + "). Send the email and make the other changes separately.",
        );
      }
    }

    // A send whose recipients can't all be read and shown is refused: an approval of opaque arguments
    // is not an approval of the people it goes to.
    if (emailSends.some((send) => !send.valid || !send.recipients.length)) {
      throw new Error("This view's email send names recipients that can't be shown, so it can't be approved. Use plain email addresses.");
    }

    // Whether the owner's standing grants cover every send, as things are right now: only for the owner in an
    // eligible private chat, and only for exact recipient and account grants. Checked again at dispatch and retry.
    const standingGrantCoversSends = () => {
      if (!emailSends.length || !trustedComposio || !this.ws.recipientGrants) return false;
      if (!canUseRecipientGrantsForCard(this.ws, chat, run, callerKey)) return false;
      const currentBot = this.ws.state.bots.find((item) => item.id === chat.botId);
      return emailSends.every(
        (send) =>
          this.ws.recipientGrants.checkAll({
            botId: currentBot?.id ?? "",
            channel: "email",
            connector: send.connector,
            recipients: send.recipients,
            account: send.account,
          }).allowed === true,
      );
    };

    // A member cannot send from the owner's account, including when the owner chose Approve all.
    if (emailSends.length && callerKey !== "owner") {
      throw new Error("Only the computer's owner can allow sending email from " + card.server + " in this view.");
    }
    const byMode = emailSends.length > 0 && modeAllowsRecipientSend(this.ws, chat, run, null);
    const standingGrantUsed = !byMode && standingGrantCoversSends();
    const mustAskForEmail = emailSends.length > 0 && !byMode && !standingGrantUsed;

    const mode = this.ws.effectiveApproval ? this.ws.effectiveApproval(chat) : (chat.approval ?? this.ws.state.settings?.approval);
    const needsOrdinaryApproval = tool.annotations?.readOnlyHint !== true && mode !== "all";
    // For batches, a standing grant only satisfies ordinary approval if every non-email item is verified read-only.
    let standingCoversEntireCall = false;
    if (standingGrantUsed) {
      if (isComposioEmailSendTool(tool.name)) {
        standingCoversEntireCall = true;
      } else if (rawMcpOperationName(tool.name).toUpperCase() === "COMPOSIO_MULTI_EXECUTE_TOOL") {
        const items = Array.isArray(args?.tools) ? args.tools : [];
        const innerLookup = (slug) =>
          live.find((it) => it?.name === slug || String(it?.name || "").toUpperCase() === String(slug || "").toUpperCase()) ?? null;
        standingCoversEntireCall = items.every((item) => {
          const slug = String(item?.tool_slug ?? item?.toolSlug ?? item?.slug ?? item?.name ?? "").trim();
          if (isComposioEmailSendTool(slug)) return true;
          const meta = innerLookup(slug);
          return meta?.annotations?.readOnlyHint === true && meta?.annotations?.destructiveHint !== true;
        });
      }
    }

    const requiresExplicitApproval = mustAskForEmail || (needsOrdinaryApproval && !standingCoversEntireCall);
    if (emailSends.length > 0 && requiresExplicitApproval) {
      const now = this.now();
      for (const [k, ticket] of this.pendingCardApprovals) {
        if (ticket.expiresAt <= now) this.pendingCardApprovals.delete(k);
      }
      const argsDigest = createHash("sha256")
        .update(
          this.canonicalCardJson({
            serverId: server.id,
            toolName: tool.name,
            args: args ?? {},
            sends: emailSends.map((s) => ({
              slug: s.slug,
              connector: s.connector,
              account: s.account,
              recipients: s.recipients,
            })),
          }),
        )
        .digest("hex");

      if (approved !== true) {
        const ticketId = randomUUID();
        this.pendingCardApprovals.set(ticketId, {
          chatId: chat.id,
          cardId: card.id,
          caller: callerKey,
          serverId: server.id,
          toolName: tool.name,
          argsDigest,
          expiresAt: now + 5 * 60_000,
        });
        while (this.pendingCardApprovals.size > 128) {
          const oldest = this.pendingCardApprovals.keys().next().value;
          if (oldest === undefined) break;
          this.pendingCardApprovals.delete(oldest);
        }
        const recipients = [...new Set(emailSends.flatMap((s) => s.recipients))];
        const accounts = [...new Set(emailSends.map((s) => s.displayAccount).filter(Boolean))];
        return {
          needsApproval: {
            tool: tool.name,
            title: clip(str(tool.title) || tool.name, 80),
            server: card.server,
            recipients,
            ...(accounts.length && { account: accounts.join(", ") }),
            approvalId: ticketId,
          },
        };
      }

      // Explicit approval for any outbound email send MUST carry a valid, single-use ticket bound to the
      // exact caller, chat, card, server, tool, recipients, account, and arguments.
      const cleanApprovalId = typeof approvalId === "string" ? approvalId.trim() : "";
      const ticket = cleanApprovalId ? this.pendingCardApprovals.get(cleanApprovalId) : null;
      if (
        !ticket ||
        ticket.expiresAt <= now ||
        ticket.chatId !== chat.id ||
        ticket.cardId !== card.id ||
        ticket.caller !== callerKey ||
        ticket.serverId !== server.id ||
        ticket.toolName !== tool.name ||
        ticket.argsDigest !== argsDigest
      ) {
        throw new Error("Email send approval does not match the current recipients, account, or arguments; approve again.");
      }
      this.pendingCardApprovals.delete(cleanApprovalId);
    } else if (requiresExplicitApproval && approved !== true) {
      return { needsApproval: { tool: tool.name, title: clip(str(tool.title) || tool.name, 80), server: card.server } };
    }

    // Recheck the authority used for a silent send after connection waits and on retries.
    const standingOnly = standingGrantUsed && !requiresExplicitApproval;
    const recheckSend = () => {
      if (byMode && !modeAllowsRecipientSend(this.ws, chat, run, null)) {
        throw new Error("Approve all no longer applies to this send. Ask again.");
      }
      if (standingOnly && !standingGrantCoversSends()) {
        throw new Error("The standing approval for these recipients no longer applies here, so nothing was sent. Ask again.");
      }
    };

    // Right before the call: re-verify origin, scopes, batch policy, server state, held connection and recipients.
    await this.origin(chat, card, callerKey);
    enforceCardPolicy();
    recheckSend();
    if (!commit() || this.upstreams.get(server.id) !== upstream || upstream.closed) throw new Error("This chat's bot can't use " + card.server + " / " + name + " any more.");
    if ((byMode || standingOnly) && this.ws.recipientGrants?.recordAudit) {
      for (const send of emailSends) {
        for (const recipient of send.recipients) {
          this.ws.recipientGrants.recordAudit({
            botId: bot?.id ?? "",
            botName: bot?.name || bot?.id || "",
            channel: "email",
            connector: send.connector,
            recipient,
            ...(standingOnly && { account: send.account }),
            outcome: byMode ? "allowed_by_mode" : "standing_allow",
          });
        }
      }
    }
    // Asked again before any second send on a new connection, as it was right before this one.
    const alive = () => {
      const currentBot = this.ws.state.bots.find((item) => item.id === chat.botId);
      const currentServer = (this.ws.integrations?.servers ?? []).find((item) => item.id === server.id);
      if (
        currentServer?.enabled !== true ||
        currentBot?.mcpOff?.includes(server.id) ||
        !this.ws.accessForTurn?.(chat)?.mcp ||
        !this.ws.integrations?.usableBy?.(currentServer, personalAccountPerson(this.ws, chat, cardTask))
      ) throw new Error("This chat's bot can't use " + card.server + " / " + name + " any more.");
      enforceCardPolicy();
      recheckSend();
    };
    const result = await this.call(server, tool, args, { turn: run?.id ?? null, alive, commit });
    alive();
    return { result: { content: Array.isArray(result?.content) ? result.content : [], ...(result?.structuredContent && { structuredContent: result.structuredContent }), ...(result?._meta && { _meta: result._meta }), ...(result?.isError && { isError: true }) } };
  }

  /** A resource a card's view reads from its own server (checks current Space/routine/toolkit scopes BEFORE live I/O). */
  async readResource(chatId, cardId, uri, { caller = "owner" } = {}) {
    const { chat, run, card } = this.find(chatId, cardId);
    const callerKey = typeof caller === "string" && caller.trim() ? caller.trim() : "owner";
    const cardTask = { author: callerKey === "owner" ? {} : { memberId: callerKey } };
    if (typeof uri !== "string" || !uri || uri.length > 2048) throw new Error("That resource can't be read.");
    const payload = this.payload(card.id);
    const bot = this.ws.state.bots.find((item) => item.id === chat.botId);
    const currentServer = (this.ws.integrations?.servers ?? []).find((item) => item.id === payload.server);
    if (bot && currentServer) {
      const blocked = this.checkResourceScopeAllowed(bot, chat, run, currentServer, { payload, card, uri });
      if (blocked) {
        throw new Error("This chat's bot can't read resources from " + card.server + " any more (it " + blocked + ").");
      }
    }
    const { server, upstream } = await this.origin(chat, card, callerKey);
    const blockedAfter = this.checkResourceScopeAllowed(bot, chat, run, server, { payload, card, uri });
    if (blockedAfter) {
      throw new Error("This chat's bot can't read resources from " + card.server + " any more (it " + blockedAfter + ").");
    }
    // Checked again after the connection opens, right before the request goes out.
    const alive = () => {
      const currentBot = this.ws.state.bots.find((item) => item.id === chat.botId);
      const live = (this.ws.integrations?.servers ?? []).find((item) => item.id === server.id);
      if (
        !currentBot ||
        !live?.enabled ||
        (currentBot.mcpOff ?? []).includes(server.id) ||
        !this.ws.accessForTurn?.(chat)?.mcp ||
        !this.ws.integrations?.usableBy?.(live, personalAccountPerson(this.ws, chat, cardTask))
      ) {
        throw new Error("This chat's bot can't use " + card.server + " any more.");
      }
      const blockedNow = this.checkResourceScopeAllowed(currentBot, chat, run, live, { payload, card, uri });
      if (blockedNow) throw new Error("This chat's bot can't read resources from " + card.server + " any more (it " + blockedNow + ").");
    };
    const read = await upstream.read(uri, { alive });
    alive();
    if (JSON.stringify(read ?? {}).length > MAX_VIEW_HTML) throw new Error("That resource is too big.");
    return { contents: read?.contents ?? [] };
  }

  /** A chat is gone: its views go with it. */
  removeChats(chatIds) {
    const ids = new Set(chatIds);
    for (const run of this.ws.state.runs) if (ids.has(run.chatId)) for (const card of run.mcpApps ?? []) rmSync(this.folder(card.id), { recursive: true, force: true });
  }
}

/** The window's and the link's calls ("mcpApps.*"). */
export function mcpAppHandlers(workspace) {
  return {
    "mcpApps.view": (chatId, cardId, options, person = "owner") => workspace.mcpApps.view(chatId, cardId, {
      html: options?.html === true,
      caller: typeof person === "string" && person.trim() ? person.trim() : "owner",
    }),
    "mcpApps.callTool": (chatId, cardId, name, args, options, person = "owner") =>
      workspace.mcpApps.callTool(chatId, cardId, name, args, {
        approved: options?.approved === true,
        ...(typeof options?.approvalId === "string" && options.approvalId.trim() && { approvalId: options.approvalId.trim() }),
        caller: typeof person === "string" && person.trim() ? person.trim() : "owner",
      }),
    "mcpApps.readResource": (chatId, cardId, uri, person = "owner") =>
      workspace.mcpApps.readResource(chatId, cardId, uri, {
        caller: typeof person === "string" && person.trim() ? person.trim() : "owner",
      }),
  };
}
