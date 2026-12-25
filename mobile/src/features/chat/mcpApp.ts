// The phone's host for an MCP App's view in a chat (the computer's desktop/mcp-apps.mjs keeps the
// view, the tool's input and its result). Plain logic, no React Native: tests/mcp-app.test.ts runs it.
//
// The view is one page in a web view, built by `mcpAppPage`: the app's own head comes first (the
// policy made from the origins the view's server declared, and a guard), then the view's markup. An
// MCP App talks to `window.parent` by postMessage; in a web view the page is its own parent, so
// `MCP_APP_BRIDGE` (run before the page's code: injected on iPhone, in the page's head on Android)
// sends what the page posts to the app instead, and the app answers with message events from that
// same parent. `createMcpHost` speaks the host's side of MCP Apps ("ui/initialize", then the tool's
// input and result, the view's tool calls and resource reads, links, size, display mode and theme),
// with the calls themselves given by the screen. `MCP_APP_MEASURE` also tells the screen how much of
// the page doesn't fit, since a page may never report a size, or report the room it was given while
// more of it is clipped. When a page can't be read in the chat, `resultLinks` finds a list of links in
// the tool's result to draw instead.
import type { McpAppView, McpToolResult } from "@/link/types";
import { REST_PAGE } from "../../ui/frame";

/** The MCP Apps protocol version this host speaks, as the official AppBridge does. */
export const MCP_APPS_PROTOCOL = "2026-01-26";
/** How tall a view may be, in points. */
export const VIEW_MIN = 80;
export const VIEW_MAX = 2000;

export type DisplayMode = "inline" | "fullscreen";
export type HostContext = {
  theme: "light" | "dark";
  platform: "mobile";
  displayMode: DisplayMode;
  availableDisplayModes: DisplayMode[];
  deviceCapabilities: { touch: true; hover: false };
  /** The room the page has: a fixed height full screen, at most so tall in the chat. */
  containerDimensions?: { width: number; height: number } | { width: number; maxHeight: number };
  /** What the page must keep clear of. The screen keeps the page inside the safe areas itself. */
  safeAreaInsets?: { top: number; right: number; bottom: number; left: number };
};

/** What the screen does for the view: its server's calls (through the computer), links, size, and "ready". */
export type HostCalls = {
  callTool: (name: string, args: Record<string, unknown>) => Promise<McpToolResult>;
  readResource: (uri: string) => Promise<unknown>;
  /** Asks the person, then opens it. Resolves whether it was opened. */
  openLink: (url: string) => Promise<boolean>;
  size: (height: number) => void;
  ready: () => void;
  /** The page asked to be shown another way. Answers how it is shown now. */
  displayMode?: (requested: DisplayMode) => DisplayMode;
  /** The page's own height, and how much more of it is out of view (`MCP_APP_MEASURE`). */
  measured?: (height: number, hidden: number) => void;
};

type Message = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const MAX_MESSAGE = 2_000_000;
const isMode = (value: unknown): value is DisplayMode => value === "inline" || value === "fullscreen";

/**
 * The host's side of one view. `post` sends a JSON-RPC message to the page. `receive` takes what the
 * page sent (a string from the web view) and answers it. The tool's input and its result go once,
 * after the view said it is initialized.
 */
export function createMcpHost(view: McpAppView, context: HostContext, calls: HostCalls, post: (message: object) => void) {
  let initialized = false;
  let nextId = 1;
  let current = context;
  // What the view was told when it started, so changes made while it was starting still reach it.
  let told: HostContext | null = null;
  // The modes the view said it has. One that says nothing may be given any.
  let declared: DisplayMode[] | null = null;
  const supports = (mode: DisplayMode) => mode === "inline" || !declared || declared.includes(mode);
  const changed = (from: HostContext, to: HostContext) => Object.fromEntries(Object.entries(to).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(from[key as keyof HostContext])));
  const tell = (from: HostContext) => {
    const difference = changed(from, current);
    if (Object.keys(difference).length) notify("ui/notifications/host-context-changed", difference);
  };
  const reply = (id: unknown, result: unknown) => post({ jsonrpc: "2.0", id, result });
  const fail = (id: unknown, code: number, message: string) => post({ jsonrpc: "2.0", id, error: { code, message } });
  const notify = (method: string, params: object) => post({ jsonrpc: "2.0", method, params });

  async function request(id: unknown, method: string, params: Record<string, unknown>) {
    switch (method) {
      case "ui/initialize": {
        const modes = record(params.appCapabilities).availableDisplayModes;
        declared = Array.isArray(modes) ? modes.filter(isMode) : null;
        told = current;
        return reply(id, {
          protocolVersion: params.protocolVersion === MCP_APPS_PROTOCOL ? params.protocolVersion : MCP_APPS_PROTOCOL,
          hostInfo: { name: "Botkins", version: "1" },
          hostCapabilities: { openLinks: {}, serverTools: {}, serverResources: {} },
          hostContext: { ...current, toolInfo: { tool: { ...view.tool, inputSchema: { type: "object", ...view.tool.inputSchema } } } },
        });
      }
      case "ping":
        return reply(id, {});
      case "tools/call": {
        if (typeof params.name !== "string" || !params.name) return fail(id, -32602, "Name the tool.");
        return reply(id, await calls.callTool(params.name, record(params.arguments)));
      }
      case "resources/read":
        if (typeof params.uri !== "string" || !params.uri) return fail(id, -32602, "Name the resource.");
        return reply(id, await calls.readResource(params.uri));
      case "ui/open-link":
        if (typeof params.url !== "string") return fail(id, -32602, "Give the address.");
        return reply(id, (await calls.openLink(params.url)) ? {} : { isError: true });
      case "ui/request-display-mode":
        return reply(id, { mode: (isMode(params.mode) && supports(params.mode) && calls.displayMode?.(params.mode)) || current.displayMode });
      default:
        return fail(id, -32601, "Method not found: " + method);
    }
  }

  return {
    /** A message the page posted. Anything that isn't JSON-RPC 2.0 is ignored. */
    async receive(raw: string) {
      if (typeof raw !== "string" || raw.length > MAX_MESSAGE) return;
      let message: Message;
      try {
        message = JSON.parse(raw) as Message;
      } catch {
        return;
      }
      if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return;
      const params = record(message.params);
      if (message.id === undefined || message.id === null) {
        if (message.method === "ui/notifications/initialized" && !initialized) {
          initialized = true;
          notify("ui/notifications/tool-input", { arguments: view.input });
          notify("ui/notifications/tool-result", view.result);
          if (told) tell(told);
          calls.ready();
        } else if (message.method === "ui/notifications/size-changed" && typeof params.height === "number" && Number.isFinite(params.height)) calls.size(Math.round(Math.min(VIEW_MAX, Math.max(VIEW_MIN, params.height))));
        else if (message.method === "botkins/measure" && typeof params.height === "number" && typeof params.hidden === "number" && params.height >= 0 && params.hidden >= 0)
          calls.measured?.(Math.round(params.height), Math.round(Math.min(100_000, params.hidden)));
        return;
      }
      try {
        await request(message.id, message.method, params);
      } catch (error) {
        fail(message.id, -32603, error instanceof Error ? error.message : "That didn't work.");
      }
    },
    /** The app's look, room and display mode, before the view starts or as they change. */
    context(patch: Partial<HostContext>) {
      const before = current;
      current = { ...current, ...patch };
      if (initialized) tell(before);
    },
    supports,
    /** The card is going away: the view may save what it holds. */
    teardown() {
      if (initialized) post({ jsonrpc: "2.0", id: "teardown-" + nextId++, method: "ui/resource-teardown", params: {} });
    },
  };
}

/** The view's policy, from the origins its server declared (the computer kept only https and wss ones). */
export function mcpAppCsp(csp: McpAppView["csp"]): string {
  const clean = (list: string[], scheme: RegExp) => list.filter((origin) => scheme.test(origin) && /^[a-z]+:\/\/[a-zA-Z0-9.*:-]+$/.test(origin));
  const resources = clean(csp.resourceDomains, /^https:\/\//);
  const connect = clean(csp.connectDomains, /^(https|wss):\/\//);
  const from = (base: string) => [base, ...resources].join(" ");
  return [
    "default-src 'none'",
    // Libraries for maps and 3D (CesiumJS) generate code and start workers from a blob, and never get ready without them.
    // The MCP Apps reference host allows both. What a page can reach is still only what its server declared.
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
    "child-src 'none'",
    "object-src 'none'",
  ].join("; ");
}

/**
 * Where the web view says the page is, as the computer gives each one its own address. Libraries compare it with where
 * their files come from: on "about:blank" CesiumJS can't find its workers and never draws the ground. Nothing is loaded
 * from it: ".invalid" never resolves, and each card's page has storage of its own.
 */
export const mcpAppUrl = (cardId: string) => "http://mcpview-" + cardId.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 48) + ".invalid/";

/**
 * The page the web view loads: the app's head first, so the policy holds before anything of the view's,
 * then the view's markup in the body (its own head and body tags are read there as their contents).
 * `scripts` is what must run before the view's own, where the web view can't be relied on to inject it.
 */
export function mcpAppPage(view: McpAppView, nestedGuard: string, scripts = ""): string {
  const head =
    '<meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="' + mcpAppCsp(view.csp) + '">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">' +
    // The app's theme reaches the view through MCP Apps' host context; the page's defaults follow the phone.
    "<style>:root{color-scheme:light dark}html,body{margin:0;background:transparent}</style>" +
    "<script>" + nestedGuard + "</script>" +
    (scripts && "<script>" + scripts + "</script>");
  // A shadow root made from markup would hide a frame from the guard: the attribute that makes one is renamed, as on the computer.
  return "<!doctype html><html><head>" + head + "</head><body>" + String(view.html ?? "").replace(/shadowroot/gi, "data-no-shadowroot") + "</body></html>";
}

/** Runs in the page beside the bridge: `__botkinsShown(false)` rests its motion while nobody can see it. */
export const MCP_APP_REST = "(() => { if (!window.ReactNativeWebView) return; const rest = " + REST_PAGE + "; Object.defineProperty(window, \"__botkinsShown\", { value: (shown) => rest(!shown), configurable: false, writable: false }); })();true;";

/**
 * Runs in the page beside the bridge: says how tall the page is shown and how much more of it is out of
 * view, in the page or in a list that scrolls inside it. In the chat those lists are held still, so a
 * swipe over the card scrolls the chat (`__botkinsInline`); full screen gives them back.
 */
export const MCP_APP_MEASURE = String.raw`(() => {
  const relay = window.ReactNativeWebView;
  if (!relay) return;
  const stringify = JSON.stringify;
  const held = new Map();
  let inline = true, timer = 0, last = "";
  const measure = () => {
    timer = 0;
    if (!document.body) return;
    const height = window.innerHeight;
    let hidden = document.documentElement.scrollHeight - height;
    const all = document.body.getElementsByTagName("*");
    for (let i = 0; i < all.length && i < 3000; i++) {
      const node = all[i];
      const more = node.scrollHeight - node.clientHeight;
      if (more <= 8 || !(held.has(node) || /auto|scroll/.test(getComputedStyle(node).overflowY))) continue;
      hidden = Math.max(hidden, more);
      if (inline && !held.has(node)) { held.set(node, node.style.overflowY); node.style.overflowY = "hidden"; }
    }
    const next = stringify({ jsonrpc: "2.0", method: "botkins/measure", params: { height, hidden: Math.max(0, Math.round(hidden)) } });
    if (next !== last) { last = next; try { relay.postMessage(next); } catch (e) {} }
  };
  const soon = () => { if (!timer) timer = setTimeout(measure, last ? 500 : 150); };
  Object.defineProperty(window, "__botkinsInline", { value: (on) => {
    inline = !!on;
    if (!inline) { for (const [node, was] of held) node.style.overflowY = was; held.clear(); }
    last = "";
    soon();
  }, configurable: false, writable: false });
  const start = () => {
    if (!document.body) return;
    new MutationObserver(soon).observe(document.body, { childList: true, subtree: true, characterData: true });
    if (window.ResizeObserver) { const sizes = new ResizeObserver(soon); sizes.observe(document.documentElement); sizes.observe(document.body); }
    window.addEventListener("resize", soon);
    window.addEventListener("load", soon);
    soon();
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();true;`;

/**
 * Runs in the page before its own code: what the page posts to its parent goes to the app, and the
 * app's messages arrive as message events from that parent. The ways to talk peer to peer are taken away.
 */
export const MCP_APP_BRIDGE = String.raw`(() => {
  for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription", "RTCIceCandidate", "WebTransport"]) {
    try { Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false }); } catch (e) {}
  }
  const relay = window.ReactNativeWebView;
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const Event = MessageEvent;
  const fire = EventTarget.prototype.dispatchEvent.bind(window);
  Object.defineProperty(window, "postMessage", { value: (message) => { try { relay.postMessage(stringify(message)); } catch (e) {} }, configurable: false, writable: false });
  Object.defineProperty(window, "__botkinsMcp", { value: (text) => { try { fire(new Event("message", { data: parse(text), source: window, origin: "null" })); } catch (e) {} }, configurable: false, writable: false });
})();true;`;

/** All that runs in the page before its own code. */
export const MCP_APP_SCRIPTS = MCP_APP_BRIDGE + MCP_APP_REST + MCP_APP_MEASURE;

/** The script the app runs in the page to hand it one message. */
export const deliver = (message: object) => "window.__botkinsMcp(" + JSON.stringify(JSON.stringify(message)) + ");true;";

/** How a page sits in the chat: the frame's height, and whether there is more of the page than it shows. */
export function inlineFit(reported: number | undefined, measured: { height: number; hidden: number } | undefined, cap: number) {
  const frame = Math.max(VIEW_MIN, Math.min(reported ?? cap, cap));
  const content = Math.max(reported ?? 0, measured ? measured.height + measured.hidden : 0);
  return { frame, content, more: content > frame + 8 };
}
/** Less than half of the page shows in its frame: at this width it isn't a usable view. */
export const unusable = (content: number, frame: number) => content > frame * 2;

/** One link of a tool's result, as plain words. */
export type ResultLink = { url: string; title: string; site: string; line: string };
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/** A result's text as words only: tags go and the common entities are read. It is never markup or instructions. */
function plain(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.slice(0, 2000).replace(/<[^<>]*>/g, "")
    .replace(/&(#x[0-9a-f]{1,5}|#\d{1,6}|[a-z]{2,6});/gi, (all, code: string) => {
      if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? all;
      const point = parseInt(code.slice(code[1] === "x" || code[1] === "X" ? 2 : 1), code[1] === "x" || code[1] === "X" ? 16 : 10);
      return point > 31 && point <= 0x10ffff ? String.fromCodePoint(point) : "";
    })
    .replace(/\s+/g, " ").trim().slice(0, max);
}
function linkOf(value: unknown): ResultLink | null {
  const item = record(value);
  const address = item.url ?? item.link ?? item.href;
  const title = plain(item.title ?? item.name ?? item.headline, 200);
  if (typeof address !== "string" || address.length > 2048 || !title) return null;
  try {
    const url = new URL(address);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return { url: url.href, title, site: url.host.replace(/^www\./, ""), line: plain(item.description ?? item.snippet ?? item.summary ?? item.text, 240) };
  } catch {
    return null;
  }
}
/** The longest list that is mostly links, anywhere in a value. */
function linkList(value: unknown, depth = 0): ResultLink[] {
  if (depth > 4 || !value || typeof value !== "object") return [];
  if (Array.isArray(value)) {
    const items = value.slice(0, 50);
    const links = items.map(linkOf).filter((link): link is ResultLink => !!link);
    if (links.length >= 2 && links.length * 2 >= items.length) return [...new Map(links.map((link) => [link.url, link])).values()];
  }
  let best: ResultLink[] = [];
  for (const child of Object.values(value).slice(0, 50)) {
    const found = linkList(child, depth + 1);
    if (found.length > best.length) best = found;
  }
  return best;
}
/** The list of links a tool answered with, from its structured result or from JSON in its text. Empty when it has none. */
export function resultLinks(result: McpToolResult): ResultLink[] {
  if (result.isError) return [];
  const texts: unknown[] = [];
  for (const part of result.content ?? []) {
    if (part.type !== "text" || typeof part.text !== "string" || !/^\s*[[{]/.test(part.text) || part.text.length > MAX_MESSAGE) continue;
    try {
      texts.push(JSON.parse(part.text));
    } catch {
      // Words that only look like JSON.
    }
  }
  for (const source of [result.structuredContent, result._meta, texts.length === 1 ? texts[0] : texts]) {
    const links = linkList(source);
    if (links.length) return links.slice(0, 20);
  }
  return [];
}
