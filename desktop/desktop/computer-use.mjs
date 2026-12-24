// Native desktop computer-use layer powered by bundled MIT cua-driver over stdio MCP.
//
// Design:
// - Off by default (`settings.computerUse === false`). Owner chats only (never member chats).
// - Lazy stdio MCP child process (`cua-driver mcp --direct`, embedded): never spawned at app startup,
//   closed on exit. The bundled driver owns its runtime inside Botkins' process tree, so macOS attributes
//   Accessibility and Screen Recording to Botkins and a standalone /Applications/CuaDriver.app (any
//   version, running or not) is never in the call path. Without --direct, `cua-driver mcp` on macOS
//   proxies to that standalone app's daemon and fails whenever the two versions differ.
// - Curated tools: computer_apps, computer_sequence, computer_observe (uses get_window_state, never
//   get_accessibility_tree), computer_act (background delivery default, secure-field refusal,
//   effect/escalation verbatim passthrough, Botkins approval gating), computer_desktop.
// - Vault-backed native fill (`secureSetValue`) for SecureInputs `native_fill` so secrets never
//   enter prompts, tool arguments, or logs.
// - Emits frames and action markers into the Screen stream (`onActivity`) so paired phones see
//   live activity and whether background delivery left the person's pointer untouched.
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { defineTool } from "./providers/provider.mjs";
import { COMPUTER_CONTROL, ComputerTasks, usesComputerModel } from "./computer-tasks.mjs";
import { CUA_DRIVER_LICENSE, resolveBundledCuaDriver } from "./cua-driver-bundle.mjs";
import { turnLive } from "./child-work.mjs";
import { requireSequenceAccess, runSequence, sequenceDescription, sequenceParameters, validateStep, verifyOutcome } from "./computer-sequence.mjs";

/** How Botkins runs the bundled driver: it owns the runtime itself and never hands calls to another copy. */
export const CUA_DRIVER_MCP_ARGS = Object.freeze(["mcp", "--direct"]);
/**
 * The driver's environment. CUA_DRIVER_EMBEDDED=1 keeps it inside Botkins' TCC responsibility chain and
 * stops it from launching or prompting for a standalone CuaDriver.app. Botkins ships the driver, so the
 * driver's own update notice and telemetry are off.
 */
export const CUA_DRIVER_EMBEDDED_ENV = Object.freeze({
  CUA_DRIVER_EMBEDDED: "1",
  CUA_DRIVER_RS_UPDATE_CHECK: "false",
  CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
});

const PROTOCOL_VERSION = "2024-11-05";
const CALL_TIMEOUT_MS = 30_000;
const MAX_TRACKED_TOKENS = 1000;
const DEFAULT_APPS_LIMIT = 50;
const MAX_APPS_LIMIT = 500;
const ACTIONS = ["click", "double_click", "right_click", "type_text", "press_key", "hotkey", "scroll", "drag", "set_value"];
const DELIVERY_MODES = ["background", "foreground"];
const NON_REMEMBERED_ACTIONS = new Set(["type_text", "set_value", "hotkey", "press_key"]);
const binding = Symbol("approved computer target");
const SECURE_ROLE_RE = /secure|password|secret/i;
const FOCUSED_SECURE_TTL_MS = 5 * 60_000;
const TURN_WATCH_MS = 200;

function hasVisibleWindow(app) {
  if (!app || typeof app !== "object") return false;
  if (Array.isArray(app.windows)) {
    return app.windows.some(
      (w) => w && typeof w === "object" && w.visible !== false && w.is_visible !== false && w.hidden !== true,
    );
  }
  if (typeof app.window_count === "number") return app.window_count > 0;
  if (typeof app.windowCount === "number") return app.windowCount > 0;
  if (app.running === false) return false;
  if (app.background === true) return false;
  return true;
}

const appsOf = (data) => (Array.isArray(data?.apps) ? data.apps : Array.isArray(data) ? data : []);
/** Whether the driver said which windows the apps have, as earlier ones did with the apps. */
const tellsWindows = (data) => appsOf(data).some((app) => Array.isArray(app?.windows) || app?.window_count !== undefined || app?.windowCount !== undefined);
/**
 * The windows a person would call an app's own, of those the driver lists (`list_windows`), the front one first:
 * ordinary ones and panels over them, not a menu, a tooltip or the mark that something records the screen.
 */
function ownWindows(listed, pid) {
  const rank = (window) => [window.is_on_screen === false ? 0 : 1, window.z_index ?? -Infinity, window.title ? 1 : 0];
  return (listed?.windows ?? [])
    .filter((window) => window?.pid === pid && [undefined, null, 0, 8].includes(window.layer) && window.kind !== "window_sharing_indicator")
    .map((window) => ({ window, rank: rank(window) }))
    .sort((a, b) => { const at = a.rank.findIndex((value, i) => value !== b.rank[i]); return at < 0 ? 0 : a.rank[at] < b.rank[at] ? 1 : -1; })
    .map(({ window }) => window);
}
/** Gives each app the windows that the driver lists apart from the apps. */
function withWindows(data, listed) {
  for (const app of appsOf(data)) {
    if (!app || typeof app !== "object") continue;
    app.windows = (app.pid > 0 ? ownWindows(listed, app.pid) : []).map((window) => ({ window_id: window.window_id, title: window.title, visible: window.is_on_screen !== false }));
  }
  return data;
}

function matchesAppQuery(app, q) {
  if (!app || typeof app !== "object") return false;
  if (typeof app.name === "string" && app.name.toLowerCase().includes(q)) return true;
  if (typeof app.bundle_id === "string" && app.bundle_id.toLowerCase().includes(q)) return true;
  if (typeof app.window_title === "string" && app.window_title.toLowerCase().includes(q)) return true;
  if (typeof app.title === "string" && app.title.toLowerCase().includes(q)) return true;
  if (Array.isArray(app.windows)) {
    for (const win of app.windows) {
      if (typeof win === "string" && win.toLowerCase().includes(q)) return true;
      if (win && typeof win === "object") {
        if (typeof win.title === "string" && win.title.toLowerCase().includes(q)) return true;
        if (typeof win.name === "string" && win.name.toLowerCase().includes(q)) return true;
        if (typeof win.app_name === "string" && win.app_name.toLowerCase().includes(q)) return true;
      }
    }
  }
  return false;
}

export function normalizeAppsArgs(args = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("computer_apps arguments must be an object.");
  }
  if (args.include_background !== undefined && typeof args.include_background !== "boolean") {
    throw new Error("include_background must be a boolean.");
  }
  const include_background = args.include_background === true;
  let query;
  if (args.query !== undefined && args.query !== null) {
    if (typeof args.query !== "string") throw new Error("query must be a string.");
    const trimmed = args.query.trim();
    if (trimmed) query = trimmed;
  }
  let limit = DEFAULT_APPS_LIMIT;
  if (args.limit !== undefined && args.limit !== null) {
    if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > MAX_APPS_LIMIT) {
      throw new Error(`limit must be an integer between 1 and ${MAX_APPS_LIMIT}.`);
    }
    limit = args.limit;
  }
  return {
    include_background,
    ...(query !== undefined && { query }),
    limit,
  };
}

export function filterComputerApps(data, rawArgs = {}) {
  const { include_background, query, limit } = normalizeAppsArgs(rawArgs);
  const rawApps = Array.isArray(data?.apps) ? data.apps : Array.isArray(data) ? data : [];
  const visibleApps = rawApps.filter(hasVisibleWindow);
  const omittedBackground = include_background ? 0 : rawApps.length - visibleApps.length;
  let candidates = include_background ? rawApps : visibleApps;
  if (query) {
    const q = query.toLowerCase();
    candidates = candidates.filter((app) => matchesAppQuery(app, q));
  }
  const sorted = [...candidates].sort((a, b) => {
    const activeDiff = Number(Boolean(b?.active)) - Number(Boolean(a?.active));
    if (activeDiff !== 0) return activeDiff;
    const winDiff = Number(hasVisibleWindow(b)) - Number(hasVisibleWindow(a));
    if (winDiff !== 0) return winDiff;
    const nameA = String(a?.name ?? "").toLowerCase();
    const nameB = String(b?.name ?? "").toLowerCase();
    if (nameA !== nameB) return nameA < nameB ? -1 : 1;
    return (Number(a?.pid) || 0) - (Number(b?.pid) || 0);
  });
  const apps = sorted.slice(0, limit);
  return {
    apps,
    totalCount: sorted.length,
    omittedBackground,
    ...(data && typeof data === "object" && data.driver_pid !== undefined && { driver_pid: data.driver_pid }),
  };
}

export function formatVisibleText(text, max = 200) {
  if (typeof text !== "string") return "";
  let escaped = "";
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (ch === "\n") escaped += "\\n";
    else if (ch === "\r") escaped += "\\r";
    else if (ch === "\t") escaped += "\\t";
    else if (ch === "\0") escaped += "\\0";
    else if (code < 0x20 || code === 0x7f) {
      escaped += `\\x${code.toString(16).padStart(2, "0")}`;
    } else {
      escaped += ch;
    }
  }
  if (escaped.length <= max) return escaped;
  return `${escaped.slice(0, max)}… (${text.length} chars)`;
}

function execProgram(file, args, { timeout = 10_000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile(file, args, { timeout, maxBuffer: 2 * 1024 * 1024, encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
        stdout: stdout ?? "",
        stderr: stderr ?? "",
        missing: error?.code === "ENOENT",
      });
    });
    child.stdin?.end();
  });
}

function isSecureNode(node) {
  if (!node || typeof node !== "object") return false;
  if (
    node.secure === true ||
    node.is_secure === true ||
    node.isSecure === true ||
    node.password === true ||
    node.is_password === true ||
    node.isPassword === true
  ) {
    return true;
  }
  for (const field of [node.role, node.subrole, node.control_type, node.type, node.ax_role, node.ax_subrole]) {
    if (typeof field === "string" && SECURE_ROLE_RE.test(field)) return true;
  }
  return false;
}

const SNAPSHOT_TOKEN_RE = /^(s[0-9a-f]{8,}):(\d+)$/i;

function driverWindowId(wid) {
  if (wid === undefined || wid === null) return undefined;
  const s = String(wid).trim();
  if (!s) return undefined;
  return /^\d+$/.test(s) ? Number(s) : s;
}

function normalizeRole(role) {
  return typeof role === "string" ? role.trim().toLowerCase().replace(/\s+/g, " ") : "";
}

/** What two controls that are alike have in common: the role, whether it is a secure field, the app's own name and the label. */
const kindOf = (node) => JSON.stringify([normalizeRole(node.role), node.secure, node.id, node.secure ? undefined : node.title]);

const LABEL_FLAGS = /^(?:\s*(?:not_|is_|has_)?(?:focused|keyboard_focus|secure|password|enabled|disabled|checked|selected)\s*(?:=\s*(?:true|false))?\s*[,;]?)+$/i;
/** What is written in parentheses right after a role: the control's label, or undefined for what earlier drivers have there, such as `(value="5", focused)`. */
function labelOf(meta) {
  if (!meta.startsWith("(")) return undefined;
  const before = meta.indexOf(") [");
  const end = before >= 0 ? before : meta.endsWith(")") && !meta.includes("=") ? meta.length - 1 : -1;
  const label = end > 0 ? meta.slice(1, end) : "";
  return label.trim() && !LABEL_FLAGS.test(label) ? label : undefined;
}
/** The app's own name for a control, without a value that is written behind it (`id=Input;value:5`). */
const idOf = (attrs) => /[[ ]id=([^;\]]*?)(?:;| [a-z_]+=|\]|$)/.exec(attrs)?.[1].trim() || undefined;

function parseTreeMarkdown(markdown, snapshotId) {
  if (typeof markdown !== "string" || !markdown || typeof snapshotId !== "string" || !snapshotId.trim()) return [];
  const prefix = snapshotId.trim();
  const nodes = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const lineMatch = /^\s*(?:-\s*)?\[(\d+)\]\s+(.+)$/.exec(rawLine);
    if (!lineMatch) continue;
    const index = Number(lineMatch[1]);
    const rest = lineMatch[2].trim();
    if (!rest) continue;

    let role = "";
    let title;
    let attrs = "";
    let label;

    const quoteIdx = rest.indexOf('"');
    const bracketIdx = rest.indexOf("[");
    const parenIdx = rest.indexOf("(");
    const metaIdx = [bracketIdx, parenIdx].filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? -1;
    if (quoteIdx >= 0 && (metaIdx < 0 || quoteIdx < metaIdx)) {
      role = rest.slice(0, quoteIdx).trim();
      let end = quoteIdx + 1;
      let unescaped = "";
      while (end < rest.length) {
        const ch = rest[end];
        if (ch === "\\" && end + 1 < rest.length) {
          unescaped += rest[end + 1];
          end += 2;
          continue;
        }
        if (ch === '"') break;
        unescaped += ch;
        end += 1;
      }
      title = unescaped;
      attrs = rest.slice(end + 1).trim();
    } else if (metaIdx >= 0) {
      role = rest.slice(0, metaIdx).trim();
      attrs = rest.slice(metaIdx).trim();
      title = label = labelOf(attrs);
    } else {
      role = rest;
    }

    // Quoted field contents are data, never state flags.
    const quoted = /\bvalue\s*=\s*("(?:[^"\\]|\\.)*")/.exec(attrs);
    attrs = attrs.replace(/"(?:[^"\\]|\\.)*"/g, "");
    const id = idOf(attrs);
    const attrSecure = Boolean(attrs) && /\b(?:secure|is_?secure|password|is_?password)\b(?!\s*=\s*false)/i.test(attrs);
    // A label is no flag. (One that speaks of a password still makes the field secure.)
    if (label !== undefined) attrs = attrs.slice(attrs.indexOf(") [") + 1 || attrs.length);
    const focused =
      Boolean(attrs) &&
      !/\b(?:focused|is_focused|has_keyboard_focus)\s*=\s*false\b|\bnot_focused\b/i.test(attrs) &&
      /\bfocused\b|\b(?:is_focused|has_keyboard_focus)\s*=\s*true\b/i.test(attrs);
    const secure = attrSecure || isSecureNode({ role });
    const flag = (name) => {
      const match = new RegExp(`\\b${name}\\s*=\\s*(true|false)\\b`, "i").exec(attrs);
      return match ? match[1].toLowerCase() === "true" : undefined;
    };
    let value;
    if (!secure && quoted) { try { value = JSON.parse(quoted[1]); } catch {} }

    nodes.push({
      token: `${prefix}:${index}`,
      index,
      secure,
      focused,
      value, checked: flag("checked"), enabled: flag("enabled"), selected: flag("selected"),
      role: role || undefined,
      title,
      id,
    });
  }
  return nodes;
}

function collectNodes(value, out = [], depth = 0, seenTokens = null) {
  if (!value || typeof value !== "object" || depth > 24) return out;
  const seen = seenTokens ?? new Set();
  if (Array.isArray(value)) {
    for (const item of value) collectNodes(item, out, depth + 1, seen);
    return out;
  }
  const token = value.element_token ?? value.token;
  if (typeof token === "string" && token && !seen.has(token)) {
    seen.add(token);
    const snapMatch = SNAPSHOT_TOKEN_RE.exec(token);
    const secure = isSecureNode(value);
    const flag = (v) => typeof v === "boolean" ? v : undefined;
    out.push({
      token,
      index: Number.isInteger(value.element_index) ? value.element_index : snapMatch ? Number(snapMatch[2]) : undefined,
      secure,
      value: !secure && typeof value.value === "string" ? value.value : undefined,
      checked: flag(value.checked ?? value.is_checked),
      selected: flag(value.selected ?? value.is_selected),
      enabled: flag(value.enabled ?? value.is_enabled) ?? (typeof value.disabled === "boolean" ? !value.disabled : undefined),
      focused:
        value.focused === true ||
        value.is_focused === true ||
        value.isFocused === true ||
        value.has_keyboard_focus === true ||
        value.hasKeyboardFocus === true,
      role: typeof value.role === "string" ? value.role : typeof value.subrole === "string" ? value.subrole : undefined,
      title: typeof value.title === "string" ? value.title : typeof value.label === "string" ? value.label : undefined,
      id: typeof value.id === "string" ? value.id : undefined,
    });
  }
  for (const key of ["children", "elements", "nodes", "tree", "root", "window", "windows"]) {
    if (value[key] !== undefined) collectNodes(value[key], out, depth + 1, seen);
  }
  if (typeof value.tree_markdown === "string" && typeof value.snapshot_id === "string") {
    for (const mdNode of parseTreeMarkdown(value.tree_markdown, value.snapshot_id)) {
      if (!seen.has(mdNode.token)) {
        seen.add(mdNode.token);
        out.push(mdNode);
      }
    }
  }
  return out;
}

function parseMcpResult(result) {
  if (!result || typeof result !== "object") return { data: result ?? null, image: null };
  let data = null;
  let image = null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    data = structuredClone(result.structuredContent);
  }
  const content = Array.isArray(result.content) ? result.content : [];
  const texts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    } else if (block.type === "image" && typeof block.data === "string" && block.data.length > 0) {
      image = {
        data: block.data,
        mimeType: typeof block.mimeType === "string" ? block.mimeType : "image/jpeg",
      };
    }
  }
  if (data === null && texts.length) {
    const joined = texts.join("\n").trim();
    try {
      data = JSON.parse(joined);
    } catch {
      data = { text: joined };
    }
  }
  if (!image && data && typeof data === "object") {
    const raw = data.screenshot_base64 ?? data.screenshot?.data ?? (typeof data.screenshot === "string" ? data.screenshot : null);
    if (typeof raw === "string" && raw.length > 0) {
      image = {
        data: raw,
        mimeType: data.screenshot?.mimeType ?? data.screenshot_mime_type ?? "image/jpeg",
        width: data.screenshot?.width ?? data.width,
        height: data.screenshot?.height ?? data.height,
      };
    }
  }
  if (result.isError) {
    const message =
      (data && typeof data === "object" && (data.error || data.message || data.text)) ||
      texts[0] ||
      "cua-driver tool call failed.";
    const err = new Error(String(message));
    err.driverResult = data;
    throw err;
  }
  return { data: data ?? {}, image };
}

function redactSecureFields(data) {
  if (!data || typeof data !== "object") return data;
  if (Array.isArray(data)) return data.map(redactSecureFields);
  const out = {};
  const secure = isSecureNode(data);
  for (const [key, value] of Object.entries(data)) {
    if (secure && !["role", "subrole", "element_token", "token", "element_index", "focused", "secure", "password", "is_secure", "is_password", "isSecure", "isPassword"].includes(key)) continue;
    if (key === "tree_markdown" && typeof value === "string") {
      out[key] = value.split("\n").map(line => {
        const [node] = parseTreeMarkdown(line, "private");
        return node?.secure ? `[${node.index}] secure field` : line;
      }).join("\n");
    } else out[key] = redactSecureFields(value);
  }
  return out;
}

function stripImageFields(data) {
  if (!data || typeof data !== "object") return data;
  const copy = Array.isArray(data) ? [...data] : { ...data };
  if (!Array.isArray(copy)) {
    delete copy.screenshot_base64;
    if (typeof copy.screenshot === "string") delete copy.screenshot;
    else if (copy.screenshot && typeof copy.screenshot === "object") {
      const { data: _ignored, base64: _b64, ...rest } = copy.screenshot;
      copy.screenshot = Object.keys(rest).length ? rest : undefined;
      if (!copy.screenshot) delete copy.screenshot;
    }
  }
  return copy;
}

function imageToJpegFrame(image) {
  if (!image?.data) return null;
  try {
    const buf = Buffer.from(image.data, "base64");
    if (buf.length > 2 && buf[0] === 0xff && buf[1] === 0xd8) {
      return { jpeg: buf, width: image.width, height: image.height };
    }
  } catch {
    // Non-JPEG or invalid base64: ignore frame attachment, still emit marker.
  }
  return null;
}

/**
 * Persistent stdio JSON-RPC 2.0 MCP client for a single cua-driver process.
 * Spawns lazily on first tool call and tears down cleanly on close().
 */
export class CuaDriverClient {
  #exits = new Set();
  #child = null;
  #rl = null;
  #ready = null;
  #nextId = 1;
  #pending = new Map();
  #closed = false;

  constructor({ resolveBinary = () => resolveBundledCuaDriver(), command, args, env, timeoutMs = CALL_TIMEOUT_MS } = {}) {
    this.resolveBinary = resolveBinary;
    this.command = command;
    this.args = args;
    this.env = env;
    this.timeoutMs = timeoutMs;
  }

  isRunning() {
    return Boolean(this.#child && !this.#child.killed && this.#child.exitCode === null);
  }

  #resolveLaunch() {
    if (this.command) {
      return { command: this.command, args: this.args ?? [...CUA_DRIVER_MCP_ARGS] };
    }
    const found = this.resolveBinary();
    if (!found?.path) {
      throw new Error(
        "The bundled cua-driver was not found on this computer. Reinstall Botkins or set BOTKINS_CUA_DRIVER_BIN.",
      );
    }
    return { command: found.path, args: this.args ?? [...CUA_DRIVER_MCP_ARGS] };
  }

  async #ensureStarted() {
    if (this.#closed) throw new Error("Computer use client is closed.");
    if (this.#ready && this.isRunning()) return this.#ready;
    const { command, args } = this.#resolveLaunch();
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...CUA_DRIVER_EMBEDDED_ENV, ...(this.env ?? {}) },
    });
    this.#child = child;
    // Driver diagnostics can contain a field value. Never put them in a tool error.
    child.stderr?.resume();
    const failAll = (reason) => {
      if (this.#child !== child) return;
      this.#child = null;
      this.#rl?.close();
      this.#rl = null;
      this.#ready = null;
      for (const entry of this.#pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      this.#pending.clear();
    };
    child.on("error", (err) => failAll(`Failed to start cua-driver: ${err.message}`));
    child.on("exit", (code, signal) => {
      failAll(`cua-driver exited (${signal ?? code ?? "unknown"})`);
    });
    this.#rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.#rl.on("line", (line) => {
      if (this.#child !== child) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      // Ignore server notifications; reject server-initiated requests with -32601 so they never collide with pending client calls.
      if (typeof msg.method === "string") {
        if (msg.id !== undefined && msg.id !== null && child.stdin?.writable) {
          try {
            child.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32601, message: `Method not found: ${msg.method}` },
              }) + "\n",
            );
          } catch {
            // ignore write error on closing stdin
          }
        }
        return;
      }
      if (msg.id == null) return;
      if (!Object.hasOwn(msg, "result") && !Object.hasOwn(msg, "error")) return;
      const entry = this.#pending.get(msg.id);
      if (!entry) return;
      this.#pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (Object.hasOwn(msg, "error") && msg.error != null) {
        const err = new Error(msg.error.message || "cua-driver RPC error");
        err.code = msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    });

    this.#ready = (async () => {
      await this.#request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "botkins", version: "1" },
      });
      this.#notify("notifications/initialized", {});
    })();

    try {
      await this.#ready;
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  #notify(method, params) {
    if (!this.#child?.stdin?.writable) return;
    this.#child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  #request(method, params, { signal, timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.#child?.stdin?.writable) {
        reject(new Error("cua-driver process is not running."));
        return;
      }
      if (signal?.aborted) {
        reject(new Error("Computer use request was aborted."));
        return;
      }
      const id = this.#nextId++;
      const onAbort = () => {
        const entry = this.#pending.get(id);
        if (!entry) return;
        this.#pending.delete(id);
        clearTimeout(entry.timer);
        reject(new Error("Computer use request was aborted."));
        // Dropping just the reply leaves queued native input running after Stop.
        if (method === "tools/call" && ACTIONS.includes(params.name)) this.stop();
      };
      const timer = setTimeout(() => {
        const entry = this.#pending.get(id);
        if (!entry) return;
        this.#pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error(`cua-driver timed out waiting for ${method}.`));
        this.stop();
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        timer,
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      });
      try {
        this.#child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        this.#pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      }
    });
  }

  async callTool(name, args = {}, { signal } = {}) {
    signal?.throwIfAborted();
    await this.#ensureStarted();
    const raw = await this.#request("tools/call", { name, arguments: args }, { signal });
    return parseMcpResult(raw);
  }

  stop() {
    const child = this.#child;
    this.#child = null;
    this.#ready = null;
    this.#rl?.close();
    this.#rl = null;
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("cua-driver stopped."));
    }
    this.#pending.clear();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => {
        const force = setTimeout(() => child.kill("SIGKILL"), 500);
        force.unref?.();
        child.once("close", () => { clearTimeout(force); resolve(); });
      });
      this.#exits.add(exited);
      void exited.finally(() => this.#exits.delete(exited));
      try {
        child.stdin?.end();
      } catch {}
      try {
        child.kill("SIGTERM");
      } catch {}
    }
  }

  drain() { return Promise.allSettled(this.#exits); }

  close() {
    this.#closed = true;
    this.stop();
  }
}

function summarizeAction(args) {
  const target = args.element_token
    ? `element ${args.element_token}`
    : args.x != null && args.y != null
      ? `(${Math.round(args.x)}, ${Math.round(args.y)})`
      : `PID ${args.pid}`;
  switch (args.action) {
    case "click":
      return `Click ${target}`;
    case "double_click":
      return `Double-click ${target}`;
    case "right_click":
      return `Right-click ${target}`;
    case "type_text":
      return `Type into ${target}`;
    case "set_value":
      return `Set value on ${target}`;
    case "press_key":
      return `Press ${args.key ?? "key"} in PID ${args.pid}`;
    case "hotkey":
      return `Press ${(args.keys ?? []).join("+")} in PID ${args.pid}`;
    case "scroll":
      return `Scroll ${target}`;
    case "drag":
      return `Drag in PID ${args.pid}`;
    default:
      return `${args.action} on ${target}`;
  }
}

function validateActArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Provide an action object.");
  if (!ACTIONS.includes(args.action)) throw new Error(`Unsupported action "${args.action}". Use one of: ${ACTIONS.join(", ")}.`);
  if (!Number.isInteger(args.pid) || args.pid < 1) throw new Error("pid must be a positive integer.");
  const deliveryMode = args.delivery_mode ?? "background";
  if (!DELIVERY_MODES.includes(deliveryMode)) throw new Error('delivery_mode must be "background" or "foreground".');
  if (args.element_token !== undefined && (typeof args.element_token !== "string" || !args.element_token.trim())) {
    throw new Error("element_token must be a non-empty string.");
  }
  if ((args.action === "type_text" || args.action === "set_value") && typeof args.text !== "string") {
    throw new Error(`${args.action} requires text.`);
  }
  if (args.action === "press_key" && (typeof args.key !== "string" || !args.key.trim())) {
    throw new Error("press_key requires key.");
  }
  if (args.action === "hotkey" && (!Array.isArray(args.keys) || !args.keys.length || args.keys.some((k) => typeof k !== "string" || !k.trim()))) {
    throw new Error("hotkey requires a non-empty keys array.");
  }
  if (
    args.action === "drag" &&
    (!Number.isFinite(args.x) || !Number.isFinite(args.y) || !Number.isFinite(args.to_x) || !Number.isFinite(args.to_y))
  ) {
    throw new Error("drag requires finite x, y, to_x, and to_y coordinates.");
  }
  if (NON_REMEMBERED_ACTIONS.has(args.action) && (args.x !== undefined || args.y !== undefined)) {
    throw new Error("Use an accessibility token or verified focus for keyboard input, not coordinates.");
  }
  if (args.action === "hotkey" && args.keys.length > 6) throw new Error("Use at most six keys.");
  return { ...args, ...(args.action === "hotkey" && { keys: [...args.keys] }), delivery_mode: deliveryMode };
}

function buildDriverActArgs(args, { effectiveToken, wid }) {
  const base = {
    pid: args.pid,
    delivery_mode: args.delivery_mode,
    ...(wid !== undefined && { window_id: wid }),
  };
  switch (args.action) {
    case "click":
    case "double_click":
    case "right_click":
      return {
        ...base,
        ...(effectiveToken !== undefined && { element_token: effectiveToken }),
        ...(args.x !== undefined && { x: args.x }),
        ...(args.y !== undefined && { y: args.y }),
      };
    case "type_text":
      return {
        ...base,
        text: args.text,
        ...(effectiveToken !== undefined && { element_token: effectiveToken }),
        ...(args.x !== undefined && { x: args.x }),
        ...(args.y !== undefined && { y: args.y }),
      };
    case "set_value":
      return {
        ...base,
        value: args.text,
        ...(effectiveToken !== undefined && { element_token: effectiveToken }),
      };
    case "press_key":
      return {
        ...base,
        key: args.key,
        ...(effectiveToken !== undefined && { element_token: effectiveToken }),
        ...(args.x !== undefined && { x: args.x }),
        ...(args.y !== undefined && { y: args.y }),
      };
    case "hotkey":
      return {
        ...base,
        keys: args.keys,
        ...(effectiveToken !== undefined && { element_token: effectiveToken }),
        ...(args.x !== undefined && { x: args.x }),
        ...(args.y !== undefined && { y: args.y }),
      };
    case "scroll": {
      const validDirections = new Set(["up", "down", "left", "right"]);
      const dx = Number.isFinite(args.delta_x) ? args.delta_x : 0;
      const dy = Number.isFinite(args.delta_y) ? args.delta_y : 0;
      let direction = typeof args.direction === "string" && validDirections.has(args.direction) ? args.direction : null;
      let primaryDelta = 0;
      if (!direction) {
        if (Math.abs(dx) > Math.abs(dy)) {
          direction = dx < 0 ? "left" : "right";
          primaryDelta = Math.abs(dx);
        } else {
          direction = dy < 0 ? "up" : "down";
          primaryDelta = Math.abs(dy);
        }
      } else {
        primaryDelta = direction === "up" || direction === "down" ? Math.abs(dy) : Math.abs(dx);
      }
      const rawMag = Number.isFinite(args.amount) ? args.amount : primaryDelta;
      const amount = rawMag > 0 ? Math.max(1, Math.min(50, Math.round(rawMag))) : 3;
      return {
        ...base,
        direction,
        amount,
        ...(effectiveToken !== undefined && { element_token: effectiveToken }),
        ...(args.x !== undefined && { x: args.x }),
        ...(args.y !== undefined && { y: args.y }),
      };
    }
    case "drag": {
      const fromX = args.from_x ?? args.x;
      const fromY = args.from_y ?? args.y;
      return {
        ...base,
        ...(fromX !== undefined && { from_x: fromX }),
        ...(fromY !== undefined && { from_y: fromY }),
        ...(args.to_x !== undefined && { to_x: args.to_x }),
        ...(args.to_y !== undefined && { to_y: args.to_y }),
      };
    }
    default:
      return base;
  }
}

export class ComputerUse {
  #observed = new Map(); // public observations only, never overwritten by internal validation
  #focusedSecure = new Map(); // `${pid}:${windowId ?? ""}` -> { pid, windowId, token, app, windowTitle, at }
  #generation = new AbortController();
  #pending = new Set();
  #draining = null;
  #pauseVersion = 0;

  constructor(
    ws,
    {
      client,
      command,
      args,
      resolveBinary,
      onActivity = () => {},
      hasScreenViewer = () => false,
      screenAdapter = () => null,
      platform = process.platform,
      arch = process.arch,
      env = process.env,
      exec = execProgram,
    } = {},
  ) {
    this.ws = ws;
    this.resolveBinary = resolveBinary ?? (() => resolveBundledCuaDriver({ platform, arch, env }));
    this.client = client ?? new CuaDriverClient({ resolveBinary: this.resolveBinary, command, args, env });
    this.sessions = new ComputerTasks(this);
    this.onActivity = onActivity;
    this.hasScreenViewer = hasScreenViewer;
    this.screenAdapter = typeof screenAdapter === "function" ? screenAdapter : () => screenAdapter;
    this.platform = platform;
    this.arch = arch;
    this.env = env;
    this.exec = exec;
  }

  enabled() {
    return this.ws?.state?.settings?.computerUse === true;
  }

  get controlling() {
    return this.#pending.size > 0 || this.#draining != null || this.#generation.signal.aborted;
  }

  cancelSessions() {
    this.sessions.cancel();
    this.ws.nodeHost?.cancelComputerJobs?.();
    // An already-open tool or approval must not outlive a mode/model change,
    // even if the owner flips it back again before the approval returns.
    if (!this.#generation.signal.aborted) {
      this.#generation.abort(new Error("Computer-use settings changed. Start a new task."));
      this.#generation = new AbortController();
    }
    this.client.stop?.();
    this.#observed.clear();
    this.#focusedSecure.clear();
  }

  #viewing() {
    try { return this.hasScreenViewer() === true; } catch { return false; }
  }

  // Takeover closes the gate synchronously. A resumed session cannot revive an old
  // approval, in-flight validation, queued action, or vault fallback.
  pauseAndDrain() {
    this.#pauseVersion++;
    if (this.#draining) return this.#draining;
    this.#generation.abort(new Error("Computer use paused for takeover."));
    const paired = this.ws.nodeHost?.cancelComputerJobs?.();
    this.client.stop?.();
    this.#observed.clear();
    this.#draining = Promise.allSettled([...this.#pending, this.client.drain?.(), paired]);
    return this.#draining;
  }

  async resume() {
    const version = this.#pauseVersion;
    const generation = this.#generation;
    if (!generation.signal.aborted) return;
    await this.#draining;
    if (generation === this.#generation && version === this.#pauseVersion) {
      this.#generation = new AbortController();
      this.#draining = null;
    }
  }

  // Source-side node operations share the takeover gate even if this machine
  // doesn't have its own native driver enabled.
  async withControl(signal, work) {
    const combined = this.#signal(signal);
    const pending = Promise.resolve().then(() => {
      combined.throwIfAborted();
      return work(combined);
    });
    this.#pending.add(pending);
    try { return await pending; }
    finally { this.#pending.delete(pending); }
  }

  #signal(signal) {
    const gate = this.#generation.signal;
    gate.throwIfAborted();
    signal?.throwIfAborted();
    return signal ? AbortSignal.any([signal, gate]) : gate;
  }

  async #call(name, args, { signal } = {}) {
    signal = this.#signal(signal);
    if (!this.enabled()) throw new Error("Computer use was turned off in Settings.");
    if (this.ws.nodeHost?.computerView) throw new Error("A paired live session owns this display.");
    if (this.ws.state.settings.realtimeComputerUse) throw new Error("Standard control is parked during real-time computer use.");
    const call = this.client.callTool(name, args, { signal });
    this.#pending.add(call);
    try {
      const result = await call;
      signal.throwIfAborted();
      return result;
    } finally { this.#pending.delete(call); }
  }

  #normalizeWindowId(windowId, data) {
    if (windowId !== undefined && windowId !== null && String(windowId).trim() !== "") return String(windowId);
    const fromData = data?.window_id ?? data?.windowId;
    if (fromData !== undefined && fromData !== null && String(fromData).trim() !== "") return String(fromData);
    return undefined;
  }

  #setFocusedSecure(pid, windowId, { token, app, windowTitle }) {
    const wid = windowId !== undefined && windowId !== null && String(windowId).trim() !== "" ? String(windowId) : "";
    const focusKey = `${pid}:${wid}`;
    this.#focusedSecure.set(focusKey, { pid, windowId: wid || undefined, token, app, windowTitle, at: Date.now() });
  }

  #clearFocusedSecure(pid, windowId) {
    const wid = windowId !== undefined && windowId !== null && String(windowId).trim() !== "" ? String(windowId) : "";
    this.#focusedSecure.delete(`${pid}:${wid}`);
    this.#focusedSecure.delete(`${pid}:`);
    if (!wid) {
      for (const key of [...this.#focusedSecure.keys()]) {
        if (key.startsWith(`${pid}:`)) this.#focusedSecure.delete(key);
      }
    }
  }

  #findFocusedSecure(pid, windowId) {
    const now = Date.now();
    const fresh = (entry) => entry && now - entry.at < FOCUSED_SECURE_TTL_MS;
    const wid = windowId !== undefined && windowId !== null && String(windowId).trim() !== "" ? String(windowId) : undefined;
    if (wid !== undefined) {
      const exact = this.#focusedSecure.get(`${pid}:${wid}`);
      if (fresh(exact)) return exact;
      const wildcard = this.#focusedSecure.get(`${pid}:`);
      if (fresh(wildcard)) return wildcard;
      return null;
    }
    const wildcard = this.#focusedSecure.get(`${pid}:`);
    if (fresh(wildcard)) return wildcard;
    for (const [key, entry] of this.#focusedSecure.entries()) {
      if (key.startsWith(`${pid}:`) && fresh(entry)) return entry;
    }
    return null;
  }

  #rememberObserved(pid, windowId, data, { filtered = false, publicRead = false } = {}) {
    const app = typeof data?.app === "string" ? data.app : typeof data?.app_name === "string" ? data.app_name : undefined;
    const windowTitle = typeof data?.window_title === "string" ? data.window_title : typeof data?.title === "string" ? data.title : undefined;
    const resolvedWindowId = this.#normalizeWindowId(undefined, data);
    if (data?.pid != null && Number(data.pid) !== pid) throw new Error("Window PID changed. Observe again.");
    if (windowId != null && String(windowId) !== resolvedWindowId) throw new Error("Window changed. Observe again.");
    const snapshotId = typeof data?.snapshot_id === "string" && data.snapshot_id.trim() ? data.snapshot_id.trim() : undefined;
    const uiTreeRevision = Number.isInteger(data?.ui_tree_revision) ? data.ui_tree_revision : undefined;
    const nodes = collectNodes(data);
    const kinds = new Map();
    if (publicRead) for (const node of nodes) kinds.set(kindOf(node), (kinds.get(kindOf(node)) ?? 0) + 1);
    let sawSecureFocus = false;
    let sawNonSecureFocus = false;
    for (const node of nodes) {
      const key = `${pid}:${node.token}`;
      if (publicRead) {
        this.#observed.delete(key);
        this.#observed.set(key, { secure: node.secure, role: node.role, title: node.secure ? undefined : node.title,
          id: node.id, among: nodes.length, only: kinds.get(kindOf(node)) === 1, app, windowTitle, windowId: resolvedWindowId });
        if (this.#observed.size > MAX_TRACKED_TOKENS) this.#observed.delete(this.#observed.keys().next().value);
      }
      if (node.focused) {
        if (node.secure) {
          sawSecureFocus = true;
          this.#setFocusedSecure(pid, resolvedWindowId, { token: node.token, app, windowTitle });
        } else {
          sawNonSecureFocus = true;
        }
      }
    }
    // Never clear focused-secure on a filtered observe, nor when no non-secure node is positively focused.
    if (!filtered && !sawSecureFocus && sawNonSecureFocus) {
      this.#clearFocusedSecure(pid, resolvedWindowId);
    }
    return { app, windowTitle, windowId: resolvedWindowId, snapshotId, uiTreeRevision, nodes };
  }

  #resolveFreshNode(pid, requestedToken, fresh, cached = this.#observed.get(`${pid}:${requestedToken}`)) {
    const match = SNAPSHOT_TOKEN_RE.exec(requestedToken);
    const token = match && fresh.snapshotId && cached ? `${fresh.snapshotId}:${match[2]}` : requestedToken;
    const there = fresh.nodes.find(n => n.token === token);
    if (!cached) return there ?? null;
    if (cached.windowId !== fresh.windowId || cached.app !== fresh.app) return null;
    const same = (node) => normalizeRole(cached.role) === normalizeRole(node.role) && cached.secure === node.secure &&
      cached.id === node.id && (node.secure || cached.title === node.title);
    const here = there && same(there) ? there : null;
    // A driver whose tokens are the controls' own names one control with each.
    if (!match) return here;
    // Neither an unchanged index nor an unchanged revision proves identity. Its label or the app's own name for it does, when no
    // other had the same as it was seen and none has it now: then it is found where it is now. (The first digit in a calculator takes
    // a line away and moves every key by one.) One that had others like it, such as the "Delete" of each row of a list, and one
    // without a name, can only be where it was, among as many as there were: the one "Delete" that is left may be another row's.
    const named = !!cached.id || (!cached.secure && !!cached.title?.trim());
    const alike = fresh.nodes.filter(same);
    if (alike.length === 1 && named && cached.only) return alike[0];
    return cached.among === fresh.nodes.length ? here : null;
  }

  async #inspectWindowNoScreenshot(pid, windowId, { signal } = {}) {
    windowId = await this.#windowToRead(pid, windowId, { signal });
    const wid = driverWindowId(windowId);
    const callArgs = {
      pid,
      ...(wid !== undefined && { window_id: wid }),
      include_screenshot: false,
    };
    const { data } = await this.#call("get_window_state", callArgs, { signal });
    if (Number(data?.pid) !== pid || !this.#normalizeWindowId(undefined, data)) throw new Error("Missing or changed PID or window ID.");
    const observed = this.#rememberObserved(pid, windowId, data, { filtered: false });
    const dataPid = data?.pid !== undefined && data?.pid !== null ? Number(data.pid) : pid;
    const dataWindowId =
      data?.window_id !== undefined && data?.window_id !== null
        ? String(data.window_id)
        : data?.windowId !== undefined && data?.windowId !== null
          ? String(data.windowId)
          : undefined;
    return { ...observed, data, dataPid, dataWindowId };
  }

  /**
   * Verifies a `native_fill` target against the observed token cache before creating
   * a vault approval card. Never trusts model-supplied app/window titles.
   */
  resolveCachedSecureTarget(target) {
    if (!this.enabled()) throw new Error("Computer use is off on this computer. Turn it on in Settings › Bot access.");
    if (!target || typeof target !== "object" || Array.isArray(target)) {
      throw new Error("Invalid native secure field target.");
    }
    const { pid, element_token, window_id } = target;
    if (!Number.isInteger(pid) || pid < 1 || typeof element_token !== "string" || !element_token.trim()) {
      throw new Error("Invalid native secure field target.");
    }
    const meta = this.#observed.get(`${pid}:${element_token}`);
    if (!meta || meta.secure !== true) {
      throw new Error(
        `Refused native_fill: element "${element_token}" on PID ${pid} is not a verified secure/password field in the observed window state. Call computer_observe first.`,
      );
    }
    if (window_id !== undefined && meta.windowId !== undefined && String(window_id) !== String(meta.windowId)) {
      throw new Error(
        `Refused native_fill: element "${element_token}" does not belong to window "${window_id}".`,
      );
    }
    const effectiveWindowId = window_id !== undefined ? String(window_id) : meta.windowId;
    return {
      pid,
      element_token,
      ...(effectiveWindowId !== undefined && { window_id: effectiveWindowId }),
      ...(meta.app && { app: meta.app }),
      ...(meta.windowTitle && { window_title: meta.windowTitle }),
    };
  }

  /**
   * Resolve the target before permission and again immediately before input.
   * Bind tokenless keyboard actions to the original focused control, too.
   */
  async verifyWritableTarget(args, { signal } = {}) {
    const keyboard = NON_REMEMBERED_ACTIONS.has(args.action);
    const approved = args[binding];
    const cached = approved?.meta ?? this.#observed.get(`${args.pid}:${args.element_token}`);
    let fresh;
    try {
      fresh = await this.#inspectWindowNoScreenshot(args.pid, args.window_id ?? cached?.windowId, { signal });
    } catch (err) {
      throw new Error(
        `Refused ${args.action}: could not verify the target window state. Observe again.`,
      );
    }
    if (approved && (approved.app !== fresh.app || approved.windowTitle !== fresh.windowTitle))
      throw new Error("The approved window changed. Observe again.");
    const effectiveWindowId = args.window_id !== undefined ? String(args.window_id) : fresh.windowId;

    const requested = args.element_token ?? approved?.focused;
    if (requested) {
      const node = this.#resolveFreshNode(args.pid, requested, fresh, cached);
      if (!node) {
        throw new Error(
          `Refused ${args.action}: element_token "${args.element_token}" could not be resolved in the current window state (unknown or stale token). Call computer_observe first.`,
        );
      }
      if (node.secure && (keyboard || approved?.step)) {
        throw new Error(
          `Refused ${args.action} on secure/password field "${args.element_token}" (${node.role ?? "AXSecureTextField"}). ` +
            `Never type secrets directly; call request_secure_input with operation: "native_fill" and target: { pid: ${args.pid}, element_token: "${node.token}"${effectiveWindowId ? `, window_id: "${effectiveWindowId}"` : ""} } so the person fills it through the Botkins vault.`,
        );
      }
      if (approved?.focused && !node.focused) throw new Error("Keyboard focus changed after approval.");
      if (keyboard && (fresh.nodes.some(n => n.focused && n.secure) || this.#findFocusedSecure(args.pid, effectiveWindowId)))
        throw new Error("Refused keyboard input while a secure/password field has focus.");
      if (node.enabled === false) throw new Error("This control is disabled. Observe again.");
      return { ...fresh, target: node, resolvedToken: node.token };
    }
    if (!keyboard) return fresh;

    // No element_token: fail closed if the focused element is secure, previously clicked secure, or unresolvable.
    const focusedNodes = fresh.nodes.filter((n) => n.focused);
    const focusedSecureNode = focusedNodes.find((n) => n.secure);
    if (focusedSecureNode) {
      throw new Error(
        `Refused ${args.action} because the focused field (${focusedSecureNode.token}) is a secure/password field. ` +
          `Call request_secure_input with operation: "native_fill" and target: { pid: ${args.pid}, element_token: "${focusedSecureNode.token}"${effectiveWindowId ? `, window_id: "${effectiveWindowId}"` : ""} }.`,
      );
    }
    const cachedFocusedSecure = this.#findFocusedSecure(args.pid, effectiveWindowId);
    if (cachedFocusedSecure) {
      throw new Error(
        `Refused ${args.action} because the focused field (${cachedFocusedSecure.token}) is a secure/password field. ` +
          `Call request_secure_input with operation: "native_fill" and target: { pid: ${args.pid}, element_token: "${cachedFocusedSecure.token}"${effectiveWindowId ? `, window_id: "${effectiveWindowId}"` : ""} }.`,
      );
    }
    if (focusedNodes.length !== 1) {
      throw new Error(
        `Refused ${args.action}: the focused element could not be resolved in the current window state. Pass a non-secure element_token from computer_observe, or use request_secure_input with operation: "native_fill" for password fields.`,
      );
    }
    return { ...fresh, target: focusedNodes[0], resolvedToken: focusedNodes[0].token };
  }

  /**
   * Validates arguments and runs fail-closed secure-field checks before approval (used by node-host).
   */
  async preflightAct(rawArgs, { signal, step = false } = {}) {
    signal = this.#signal(signal);
    const validated = validateActArgs(step ? validateStep(rawArgs) : rawArgs);
    const observed = this.#observed.get(`${validated.pid}:${validated.element_token}`);
    if (step && !observed) throw new Error("Observe the window first. A sequence needs observed accessibility tokens.");
    const fresh = await this.verifyWritableTarget(validated, { signal });
    signal.throwIfAborted();
    if (step && observed.windowTitle !== fresh.windowTitle) throw new Error("The observed window changed. Observe again.");
    if (step && fresh.target.secure) throw new Error("Use native_fill for secure/password fields, outside a sequence.");
    validated.window_id = fresh.windowId;
    validated[binding] = {
      app: fresh.app, windowTitle: fresh.windowTitle, step, generation: this.#generation.signal,
      focused: validated.element_token ? undefined : fresh.resolvedToken,
      meta: fresh.target && { app: fresh.app, windowId: fresh.windowId, role: fresh.target.role,
        secure: fresh.target.secure, title: fresh.target.secure ? undefined : fresh.target.title, id: fresh.target.id, among: fresh.nodes.length,
        only: fresh.nodes.filter((node) => kindOf(node) === kindOf(fresh.target)).length === 1 },
    };
    return validated;
  }

  #emitActivity(marker, image) {
    try {
      const frame = this.#viewing() ? imageToJpegFrame(image) : null;
      this.onActivity(marker, frame);
    } catch {
      // Never let telemetry/stream emission break a tool call.
    }
  }

  async apps(rawArgs = {}, { signal } = {}) {
    const normalized = normalizeAppsArgs(rawArgs ?? {});
    const { data } = await this.#call("list_apps", {}, { signal });
    if (!tellsWindows(data)) {
      // An earlier driver has no such tool.
      const listed = await this.#call("list_windows", {}, { signal }).catch(() => null);
      if (listed) withWindows(data, listed.data);
    }
    return filterComputerApps(data, normalized);
  }

  /** The id of the window to read: the one that is named, or the app's front one. The driver takes none without it. */
  async #windowToRead(pid, windowId, { signal } = {}) {
    if (windowId !== undefined && windowId !== null) return windowId;
    const listed = await this.#call("list_windows", { pid }, { signal }).catch(() => null);
    const front = ownWindows(listed?.data, pid)[0]?.window_id;
    return front === undefined || front === null ? windowId : String(front);
  }

  async observe(args = {}, { botId, botName, signal } = {}) {
    if (!Number.isInteger(args.pid) || args.pid < 1) throw new Error("pid must be a positive integer.");
    const includeScreenshot = args.include_screenshot === true;
    const filtered = typeof args.query === "string" && args.query.trim().length > 0;
    const windowId = await this.#windowToRead(args.pid, args.window_id, { signal });
    const wid = driverWindowId(windowId);
    const callArgs = {
      pid: args.pid,
      ...(wid !== undefined && { window_id: wid }),
      ...(args.max_depth !== undefined && { max_depth: args.max_depth }),
      ...(args.query !== undefined && { query: String(args.query) }),
      include_screenshot: includeScreenshot || this.#viewing(),
    };
    const { data: raw, image } = await this.#call("get_window_state", callArgs, { signal });
    const meta = this.#rememberObserved(args.pid, windowId, raw, { filtered, publicRead: true });
    const data = redactSecureFields(raw);
    this.#emitActivity(
      {
        botId,
        botName,
        action: "observe",
        summary: `Observed ${meta.app ?? `PID ${args.pid}`}${meta.windowTitle ? ` — ${meta.windowTitle}` : ""}`,
        app: meta.app,
        windowTitle: meta.windowTitle,
        deliveryMode: "background",
        pointerUntouched: true,
      },
      image,
    );
    if (includeScreenshot) {
      return {
        ...data,
        ...(image && !data.screenshot_base64 && { screenshot: { mimeType: image.mimeType, data: image.data } }),
      };
    }
    return stripImageFields(data);
  }

  async desktop(args = {}, { botId, botName, signal } = {}) {
    const includeScreenshot = args?.include_screenshot === true;
    // get_desktop_state always captures pixels. Without an explicit screenshot
    // or live viewer, build the overview from metadata instead.
    let data, image;
    if (includeScreenshot || this.#viewing()) {
      ({ data, image } = await this.#call("get_desktop_state", {}, { signal }));
    } else {
      const { apps } = await this.apps({ limit: 500 }, { signal });
      const windows = apps.flatMap(app => Array.isArray(app.windows) ? app.windows
        .filter(w => w && w.visible !== false)
        .map(w => ({ pid: app.pid, app: app.name, window_id: w.window_id ?? w.id, title: w.title })) : []);
      let displays = [];
      try { displays = await this.screenAdapter()?.displays?.() ?? []; } catch { /* Optional metadata. */ }
      signal?.throwIfAborted();
      data = { windows, displays };
    }
    this.#emitActivity(
      {
        botId,
        botName,
        action: "desktop",
        summary: "Inspected desktop state",
        deliveryMode: "background",
        pointerUntouched: true,
      },
      image,
    );
    if (includeScreenshot) {
      return {
        ...data,
        ...(image && !data.screenshot_base64 && { screenshot: { mimeType: image.mimeType, data: image.data } }),
      };
    }
    return stripImageFields(data);
  }

  async act(rawArgs, { botId, botName, signal, checkActive } = {}) {
    signal = this.#signal(signal);
    const args = validateActArgs(rawArgs);
    const approved = args[binding];
    approved?.generation.throwIfAborted();
    const verified = await this.verifyWritableTarget(args, { signal });
    const effectiveToken = verified.resolvedToken;
    const meta = verified;
    const wid = driverWindowId(verified.windowId);
    const toolArgs = buildDriverActArgs(args, { effectiveToken, wid });
    if (verified.uiTreeRevision !== undefined) toolArgs.ui_tree_revision = verified.uiTreeRevision;
    const driverTool = args.action;
    checkActive?.();
    const { data, image } = await this.#call(driverTool, toolArgs, { signal }).catch(error => {
      if (approved?.step || NON_REMEMBERED_ACTIONS.has(driverTool)) throw new Error("Native input failed. Observe before retrying.");
      throw error;
    });
    // Clicking a secure field marks it focused-secure immediately so a subsequent token-less type_text is refused.
    if ((args.action === "click" || args.action === "double_click" || args.action === "right_click") && args.element_token && verified.target?.secure) {
      const effectiveWindowId = this.#normalizeWindowId(args.window_id ?? meta.windowId, data);
      this.#setFocusedSecure(args.pid, effectiveWindowId, {
        token: args.element_token,
        app: meta.app ?? data?.app,
        windowTitle: meta.windowTitle ?? data?.window_title,
      });
    }
    const actualDelivery =
      data?.delivery_mode === "foreground" || data?.used_foreground === true || args.delivery_mode === "foreground"
        ? "foreground"
        : "background";
    this.#emitActivity(
      {
        botId,
        botName,
        action: args.action,
        summary: summarizeAction(args),
        app: meta?.app ?? data?.app,
        windowTitle: meta?.windowTitle ?? data?.window_title,
        deliveryMode: actualDelivery,
        pointerUntouched: actualDelivery === "background",
        ...(args.x != null && args.y != null && { point: { x: args.x, y: args.y } }),
      },
      image,
    );
    if (approved?.step) {
      // A driver acknowledgement only proves delivery. Never replay an input to
      // obtain evidence. Read back the same window, without screenshot pixels.
      const failed = { outcome: args.expect, verified: false, changes: [] };
      if (actualDelivery !== "background" || data?.ok === false || data?.effect?.delivered === false || data?.escalation?.suggested ||
          (data?.pid != null && Number(data.pid) !== args.pid) || (data?.window_id != null && String(data.window_id) !== verified.windowId))
        return { ...failed, reason: "delivery_uncertain" };
      checkActive?.();
      let after;
      try { after = await this.#inspectWindowNoScreenshot(args.pid, args.window_id, { signal }); }
      catch { signal.throwIfAborted(); return { ...failed, reason: "window_unavailable" }; }
      checkActive?.();
      if (after.app !== verified.app || after.windowTitle !== verified.windowTitle)
        return { ...failed, reason: "window_changed" };
      const current = this.#resolveFreshNode(args.pid, effectiveToken, after, approved.meta);
      return verifyOutcome(args, verified, after, verified.target, current);
    }
    return redactSecureFields(stripImageFields(data));
  }

  /**
   * Vault-backed fill for SecureInputs (`operation: "native_fill"`).
   * Re-verifies the target via get_window_state (no screenshot) immediately before set_value,
   * fails closed unless the token still resolves to a secure node in the same pid/window,
   * falls back to foreground delivery when background set_value is unsupported (e.g. Linux X11 AT-SPI),
   * scrubs the secret from any error message, and never emits the value or a screenshot frame to the Screen stream.
   */
  async secureSetValue({ pid, window_id, element_token, value, allowForegroundFallback = true }, { botId, botName, signal } = {}) {
    signal = this.#signal(signal);
    if (!this.enabled()) throw new Error("Computer use is off on this computer. Turn it on in Settings › Bot access.");
    if (!Number.isInteger(pid) || pid < 1 || typeof element_token !== "string" || !element_token.trim()) {
      throw new Error("Invalid native secure field target.");
    }
    if (typeof value !== "string" || !value.length) throw new Error("Missing secure value.");

    const scrubValue = (text) => {
      const s = String(text ?? "");
      return value ? s.split(value).join("[REDACTED]") : s;
    };
    const isBackgroundUnsupported = (err) =>
      /background\s+delivery.*not\s+supported|background.*not\s+supported|requires?\s+foreground|delivery_mode.*foreground/i.test(
        String(err?.message ?? ""),
      );
    const failNativeTarget = (message) => {
      const err = new Error(scrubValue(message));
      err.secureCode = "native_target_mismatch";
      throw err;
    };
    const verifyFreshTarget = async () => {
      let fresh;
      try {
        fresh = await this.#inspectWindowNoScreenshot(pid, window_id, { signal });
      } catch (err) {
        failNativeTarget(
          `Refused native_fill: could not verify target window state (${err?.message || "window check failed"}). Nothing was filled.`,
        );
      }
      if (fresh.dataPid !== pid) {
        failNativeTarget(`Refused native_fill: window PID (${fresh.dataPid}) did not match approved PID (${pid}). Nothing was filled.`);
      }
      if (window_id !== undefined && fresh.dataWindowId !== undefined && String(window_id) !== fresh.dataWindowId) {
        failNativeTarget(`Refused native_fill: window changed after approval. Nothing was filled.`);
      }
      const node = this.#resolveFreshNode(pid, element_token, fresh);
      if (!node || node.secure !== true) {
        failNativeTarget(
          `Refused native_fill: element "${element_token}" no longer resolves to a secure/password field in the approved window. Nothing was filled.`,
        );
      }
      return { fresh, node };
    };

    let { fresh, node } = await verifyFreshTarget();
    let deliveryMode = "background";
    let data;
    const effectiveWindowId = driverWindowId(window_id !== undefined ? window_id : fresh.windowId);
    try {
      ({ data } = await this.#call(
        "set_value",
        {
          pid,
          ...(effectiveWindowId !== undefined && { window_id: effectiveWindowId }),
          element_token: node.token,
          value,
          delivery_mode: "background",
        },
        { signal },
      ));
    } catch (err) {
      if (!allowForegroundFallback || !isBackgroundUnsupported(err)) {
        const safe = new Error(scrubValue(err?.message || "native_fill failed."));
        if (err?.secureCode) safe.secureCode = err.secureCode;
        throw safe;
      }
      // Background set_value is unsupported on this platform/toolkit (e.g. Linux X11 AT-SPI).
      // Re-verify the secure node before retrying in foreground delivery mode.
      ({ fresh, node } = await verifyFreshTarget());
      const retryWindowId = driverWindowId(window_id !== undefined ? window_id : fresh.windowId);
      deliveryMode = "foreground";
      try {
        ({ data } = await this.#call(
          "set_value",
          {
            pid,
            ...(retryWindowId !== undefined && { window_id: retryWindowId }),
            element_token: node.token,
            value,
            delivery_mode: "foreground",
          },
          { signal },
        ));
      } catch (retryErr) {
        const safe = new Error(scrubValue(retryErr?.message || "native_fill failed."));
        if (retryErr?.secureCode) safe.secureCode = retryErr.secureCode;
        throw safe;
      }
    }
    // Never emit a screenshot frame or the filled value in the Screen stream for secure_fill.
    this.#emitActivity(
      {
        botId,
        botName,
        action: "secure_fill",
        summary: `Filled a secure field in ${fresh.app ?? `PID ${pid}`} from the vault`,
        app: fresh.app,
        windowTitle: fresh.windowTitle,
        deliveryMode,
        pointerUntouched: deliveryMode === "background",
      },
      null,
    );
    return {
      applied: true,
      deliveryMode,
      ...(typeof data?.effect?.delivered === "boolean" && { effect: { delivered: data.effect.delivered } }),
    };
  }

  /**
   * Curated local computer-use tools. Only exposed when `settings.computerUse === true`
   * and the turn belongs to an owner chat (never member/shared chats or helper chats).
   */
  tools(bot, chat, run, task, { catalog = false } = {}) {
    if (!catalog) {
      if (!this.enabled()) return [];
      if (!chat || chat.helper) return [];
      if (this.ws.accessForTurn(chat, task).member) return [];
    }
    const isActive = () =>
      !(task?.stopped || task?.ended || this.ws.closing || (run && !turnLive(this.ws, chat, task)));
    const checkActive = (control) => {
      if (!isActive()) throw new Error("This turn is no longer active.");
      if (this.ws.accessForTurn(chat, task).member) throw new Error("Computer use requires an owner chat.");
      if (!this.enabled()) throw new Error("Computer use was turned off in Settings.");
      if (this.ws.state.settings.realtimeComputerUse || (!control && usesComputerModel(this.ws.state.settings)))
        throw new Error("Use computer_task for the configured computer model.");
      control?.check();
    };
    const withTurnSignal = async (fn, invocation) => {
      const control = invocation?.[COMPUTER_CONTROL];
      checkActive(control);
      const gone = new AbortController();
      const onTaskAbort = () => gone.abort();
      if (task?.signal?.aborted) gone.abort();
      else task?.signal?.addEventListener?.("abort", onTaskAbort, { once: true });
      const watch = setInterval(() => {
        if (!isActive() || !this.enabled()) gone.abort();
      }, TURN_WATCH_MS);
      watch.unref?.();
      try {
        return await this.withControl(control ? AbortSignal.any([gone.signal, control.signal]) : gone.signal, signal => fn(signal, control));
      } finally {
        clearInterval(watch);
        task?.signal?.removeEventListener?.("abort", onTaskAbort);
      }
    };

    const approvedAct = async (args, signal, control, index, count) => {
      const check = () => {
        checkActive(control);
        if (index) requireSequenceAccess(this.ws, bot, chat, run, task);
      };
      check();
      const validated = await this.preflightAct(args, { signal, step: !!index });
      check();
      const meta = validated[binding];
      const summary = summarizeAction(validated);
      const typed = validated.action === "type_text" || validated.action === "set_value";
      const text = typed ? formatVisibleText(validated.text, 200) : "";
      const decision = await this.ws.interactions.permission(chat, task, {
        kind: "custom-tool", toolName: "computer_act", label: "Computer action", host: "This computer",
        title: index ? `Step ${index} of ${count}: ${summary}` : summary,
        ...(NON_REMEMBERED_ACTIONS.has(validated.action) && { risk: "high" }),
        detail: [
          meta.app ? `App: ${meta.app} (PID ${validated.pid})` : `PID: ${validated.pid}`,
          `Window: ${meta.windowTitle ?? validated.window_id}`,
          ...(typed ? [`Text: ${text}`] : []),
          ...(index ? [`Check: ${validated.expect}`] : []),
          `Delivery: ${validated.delivery_mode}${validated.delivery_mode === "background" ? " (leaves your pointer untouched)" : ""}`,
        ].join("\n"),
        preview: typed ? `${validated.action}: "${text}"` : summary,
        readOnly: false,
        ...(!index && !NON_REMEMBERED_ACTIONS.has(validated.action) && {
          remember: ["Allow computer actions in this chat", "computer_act"],
        }),
      }, { signal });
      signal.throwIfAborted();
      if (!decision?.allow) throw new Error("The person declined this computer action.");
      check();
      return this.act(validated, { botId: bot?.id, botName: bot?.name, signal, checkActive: check });
    };

    const tools = [
      defineTool("computer_apps", {
        family: "computerUse",
        description:
          "List running desktop applications and their PIDs/windows on this computer. Read-only. By default returns only apps with at least one visible window, sorted with the active app first, as { apps, totalCount, omittedBackground }. Pass query to filter by app name or window title (case-insensitive), limit to cap results (default 50), or include_background: true to include windowless daemons. Call this first to find an app's pid before computer_observe.",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            include_background: { type: "boolean", description: "Include background or windowless processes (default false)." },
            query: { type: "string", description: "Optional case-insensitive substring filter matching app name or window title." },
            limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum number of apps to return (default 50)." },
          },
        },
        skipPermission: true,
        handler: async (args, invocation) =>
          withTurnSignal(async (signal) => {
            const result = await this.apps(args ?? {}, { signal });
            return JSON.stringify(result);
          }, invocation),
      }),
      defineTool("computer_observe", {
        family: "computerUse",
        description:
          "Inspect one native desktop app window via its accessibility tree (get_window_state) and return element_token handles for computer_act. Snapshot-scoped tokens rotate on re-observation, so pass the latest element_token and re-observe if the UI changes. Pass window_id when an app has multiple windows. Omits screenshot pixels by default to save context; set include_screenshot: true only when you need to visually verify layout.",
        parameters: {
          type: "object",
          additionalProperties: false,
          required: ["pid"],
          properties: {
            pid: { type: "integer", minimum: 1, description: "Process ID from computer_apps." },
            window_id: { type: "string", description: "Optional window identifier when an app has multiple windows." },
            include_screenshot: { type: "boolean", description: "Include base64 screenshot image in the tool result (default false)." },
            max_depth: { type: "integer", minimum: 1, maximum: 20 },
            query: { type: "string", description: "Optional filter for matching elements." },
          },
        },
        skipPermission: true,
        handler: async (args, invocation) =>
          withTurnSignal(async (signal) => {
            const result = await this.observe(args, { botId: bot?.id, botName: bot?.name, signal });
            return JSON.stringify(result);
          }, invocation),
      }),
      defineTool("computer_act", {
        family: "computerUse",
        description:
          "Perform one native desktop UI action on an app window (click, double_click, right_click, type_text, press_key, hotkey, scroll, drag, set_value). Prefer an element_token from computer_observe over raw x/y pixels; tokens are tied to the observed window and pid, so re-observe if stale. Defaults to delivery_mode: \"background\" so the person's mouse and focus stay untouched; retry with delivery_mode: \"foreground\" only when escalation.suggested is true or the platform rejects background delivery. Never use type_text or set_value on password/secure fields: use use_credential with operation: \"native_fill\" for saved vault entries or request_secure_input with operation: \"native_fill\" for one-time secrets. Returns cua-driver effect and escalation fields verbatim.",
        parameters: {
          type: "object",
          additionalProperties: false,
          required: ["action", "pid"],
          properties: {
            action: { type: "string", enum: ACTIONS },
            pid: { type: "integer", minimum: 1 },
            window_id: { type: "string" },
            element_token: { type: "string" },
            x: { type: "number" },
            y: { type: "number" },
            to_x: { type: "number" },
            to_y: { type: "number" },
            text: { type: "string" },
            key: { type: "string" },
            keys: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 6 },
            delta_x: { type: "number" },
            delta_y: { type: "number" },
            delivery_mode: { type: "string", enum: DELIVERY_MODES },
            allow_fallback: { type: "boolean" },
          },
        },
        skipPermission: true,
        handler: (args, invocation) => withTurnSignal(async (signal, control) => JSON.stringify(await approvedAct(args, signal, control)), invocation),
      }),
      defineTool("computer_sequence", {
        family: "computerUse", description: sequenceDescription, parameters: sequenceParameters(), skipPermission: true,
        handler: (args, invocation) => withTurnSignal(async (signal, control) => JSON.stringify(await runSequence(args,
          (step, index, count) => approvedAct(step, signal, control, index, count))), invocation),
      }),
      defineTool("computer_desktop", {
        family: "computerUse",
        description:
          "Read visible windows and available display metadata. Set include_screenshot: true only when you need a full desktop image via get_desktop_state.",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            include_screenshot: { type: "boolean", description: "Include base64 screenshot image in the tool result (default false)." },
          },
        },
        skipPermission: true,
        handler: async (args, invocation) =>
          withTurnSignal(async (signal) => {
            const result = await this.desktop(args ?? {}, { botId: bot?.id, botName: bot?.name, signal });
            return JSON.stringify(result);
          }, invocation),
      }),
    ];
    return this.sessions.tools({ bot, chat, run, task }, tools, { catalog });
  }

  /**
   * Platform-aware status & permissions check for Settings onboarding.
   */
  async status() {
    const found = this.resolveBinary();
    const bundled = Boolean(found?.path);
    const enabled = this.enabled();
    const base = {
      enabled,
      bundled,
      binarySource: found?.source ?? null,
      version: found?.version ?? null,
      license: CUA_DRIVER_LICENSE,
      platform: this.platform,
    };

    if (this.platform === "darwin") {
      let accessibility = false;
      let screenRecording = false;
      let checkedWith = "electron";
      // The bundled driver runs embedded in Botkins' process tree, so macOS answers its permission
      // checks with Botkins' own grants: what Electron reports is what the driver gets. Never ask
      // `cua-driver permissions status`: outside embedded mode it starts the standalone
      // /Applications/CuaDriver.app, whose grants are not the ones Botkins' calls run with.
      const screen = this.screenAdapter();
      if (typeof screen?.granted === "function") {
        const g = screen.granted();
        accessibility = Boolean(g?.accessibility);
        screenRecording = Boolean(g?.screenRecording);
      } else if (bundled && enabled && !this.ws.state.settings.realtimeComputerUse) {
        // No window (the terminal host): ask the embedded driver itself, read-only and with no prompt.
        try {
          const { data } = await this.client.callTool("check_permissions", { prompt: false });
          if (typeof data?.accessibility === "boolean") accessibility = data.accessibility;
          if (typeof data?.screen_recording === "boolean") screenRecording = data.screen_recording;
          checkedWith = "cua-driver";
        } catch {
          // Report not granted; the Settings page offers the buttons.
        }
      }
      return {
        ...base,
        supported: true,
        session: "macos",
        ready: bundled && accessibility && screenRecording,
        checkedWith,
        permissions: { accessibility, screenRecording },
        notes: [
          "Botkins uses Accessibility to read app UI elements and send background clicks/keys, and Screen Recording to observe windows and stream live views to your phone.",
        ],
      };
    }

    if (this.platform === "linux") {
      const sessionType = (this.env.XDG_SESSION_TYPE || (this.env.WAYLAND_DISPLAY ? "wayland" : this.env.DISPLAY ? "x11" : "headless")).toLowerCase();
      const wayland = sessionType === "wayland";
      const headless = sessionType === "headless";
      return {
        ...base,
        supported: !headless,
        session: sessionType,
        limited: wayland || headless,
        ready: bundled && !headless,
        permissions: { accessibility: !headless, screenRecording: !headless },
        notes: wayland
          ? [
              "Wayland session detected: compositor isolation limits background input and window inspection for native Wayland apps. XWayland apps work best; use browser tools or node commands when available.",
            ]
          : headless
            ? ["No graphical display (DISPLAY / WAYLAND_DISPLAY) was detected in this session."]
            : ["X11 session detected: native desktop observation and input run directly inside your active display."],
      };
    }

    if (this.platform === "win32") {
      return {
        ...base,
        supported: true,
        session: "windows",
        ready: bundled,
        permissions: { accessibility: true, screenRecording: true },
        notes: [
          "Windows UI Automation works inside your signed-in desktop session. Administrator (UAC-elevated) windows cannot be controlled from a standard-privilege session.",
        ],
      };
    }

    return {
      ...base,
      supported: false,
      session: this.platform,
      ready: false,
      permissions: { accessibility: false, screenRecording: false },
      notes: ["Native computer use is not supported on this operating system."],
    };
  }

  async requestPermission(kind) {
    if (kind !== "accessibility" && kind !== "screenRecording") {
      throw new Error('Permission kind must be "accessibility" or "screenRecording".');
    }
    if (this.platform !== "darwin") return this.status();
    const screen = this.screenAdapter();
    if (typeof screen?.request === "function") {
      await screen.request(kind).catch(() => {});
    }
    // macOS gives a running process the grants it had at launch. Stop the embedded driver so the next
    // call starts a fresh one under the new grants. (`cua-driver permissions grant` is not used: it
    // opens the standalone CuaDriver.app, whose grants are not Botkins'.)
    this.client.stop();
    return this.status();
  }

  close() {
    this.sessions.cancel();
    this.#generation.abort();
    this.client.close();
    this.#observed.clear();
    this.#focusedSecure.clear();
  }
}
