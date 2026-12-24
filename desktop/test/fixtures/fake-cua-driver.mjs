#!/usr/bin/env node
// Fake stdio MCP server mimicking cua-driver for unit and integration tests.
// Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

// Tiny valid 1x1 JPEG (base64).
const TINY_JPEG_B64 =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

const logFile = process.env.FAKE_CUA_LOG || "";
const focusedByPid = new Map();
const searchValues = new Map();
let snapshotSeq = 0;
const latestSnapshotByPid = new Map();

const DELIVERY_MODES = new Set(["background", "foreground"]);
const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);
const SCROLL_BY = new Set(["line", "page"]);
const CAPTURE_MODES = new Set(["ax", "vision"]);
const TREE_FORMATS = new Set(["markdown", "elements", "both"]);

const isInt = (v) => typeof v === "number" && Number.isInteger(v);
const isNonNegInt = (v) => isInt(v) && v >= 0;
const isPosInt = (v) => isInt(v) && v >= 1;
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isBool = (v) => typeof v === "boolean";
const isStr = (v) => typeof v === "string";
const isStrArray = (v) => Array.isArray(v) && v.every(isStr);
const isObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));

// Strict cua-driver v0.63.2 argument schemas (additionalProperties: false).
const TOOL_SCHEMAS = {
  list_apps: {
    required: [],
    props: {
      session: isStr,
    },
  },
  get_desktop_state: {
    required: [],
    props: {
      max_image_dimension: isNonNegInt,
      screenshot_out_file: isStr,
      session: isStr,
    },
  },
  // The windows on their own, as the driver has them since 0.83 (FAKE_CUA_APART=1).
  ...(process.env.FAKE_CUA_APART === "1" && { list_windows: { required: [], props: { app: isStr, on_screen_only: isBool, pid: isNonNegInt, session: isStr } } }),
  get_window_state: {
    required: process.env.FAKE_CUA_APART === "1" ? ["pid", "window_id"] : ["pid"],
    props: {
      capture_mode: (v) => isStr(v) && CAPTURE_MODES.has(v),
      display_only: isBool,
      full_output: isBool,
      include_accessibility_tree: isBool,
      include_screenshot: isBool,
      max_depth: isPosInt,
      max_dimension: isPosInt,
      max_elements: isPosInt,
      max_image_dimension: isNonNegInt,
      pid: isNonNegInt,
      query: isStr,
      screenshot_out_file: isStr,
      session: isStr,
      since: isStr,
      timeout_ms: (v) => isInt(v) && v >= 100 && v <= 120000,
      tree_format: (v) => isStr(v) && TREE_FORMATS.has(v),
      verbose: isBool,
      window_id: isNonNegInt,
    },
  },
  click: {
    required: [],
    props: {
      button: isStr,
      capture_id: isStr,
      coordinate_frame: isStr,
      count: (v) => isInt(v) && v >= 1 && v <= 3,
      cursor_id: isStr,
      delivery_mode: (v) => isStr(v) && DELIVERY_MODES.has(v),
      element_token: isStr,
      from_zoom: isStr,
      modifier: isStrArray,
      pid: isNonNegInt,
      scope: isStr,
      session: isStr,
      target: isObj,
      ui_tree_revision: isNonNegInt,
      window_id: isNonNegInt,
      x: isNum,
      y: isNum,
    },
  },
  double_click: {
    required: [],
    props: {
      coordinate_frame: isStr,
      cursor_id: isStr,
      delivery_mode: (v) => isStr(v) && DELIVERY_MODES.has(v),
      element_token: isStr,
      from_zoom: isStr,
      pid: isNonNegInt,
      session: isStr,
      ui_tree_revision: isNonNegInt,
      window_id: isNonNegInt,
      x: isNum,
      y: isNum,
    },
  },
  right_click: {
    required: [],
    props: {
      coordinate_frame: isStr,
      cursor_id: isStr,
      delivery_mode: (v) => isStr(v) && DELIVERY_MODES.has(v),
      element_token: isStr,
      from_zoom: isStr,
      modifier: isStrArray,
      pid: isNonNegInt,
      session: isStr,
      ui_tree_revision: isNonNegInt,
      window_id: isNonNegInt,
      x: isNum,
      y: isNum,
    },
  },
  type_text: {
    required: ["text"],
    props: {
      coordinate_frame: isStr,
      delay_ms: (v) => isInt(v) && v >= 0 && v <= 200,
      delivery_mode: (v) => isStr(v) && DELIVERY_MODES.has(v),
      element_token: isStr,
      pid: isNonNegInt,
      scope: isStr,
      session: isStr,
      target: isObj,
      text: isStr,
      ui_tree_revision: isNonNegInt,
      window_id: isNonNegInt,
      x: isNum,
      y: isNum,
    },
  },
  press_key: {
    required: ["key"],
    props: {
      coordinate_frame: isStr,
      delivery_mode: (v) => isStr(v) && DELIVERY_MODES.has(v),
      element_token: isStr,
      key: isStr,
      modifiers: isStrArray,
      pid: isNonNegInt,
      scope: isStr,
      session: isStr,
      target: isObj,
      ui_tree_revision: isNonNegInt,
      window_id: isNonNegInt,
      x: isNum,
      y: isNum,
    },
  },
  hotkey: {
    required: ["keys"],
    props: {
      delivery_mode: (v) => isStr(v) && DELIVERY_MODES.has(v),
      element_token: isStr,
      keys: (v) => isStrArray(v) && v.length > 0,
      pid: isNonNegInt,
      scope: isStr,
      session: isStr,
      target: isObj,
      ui_tree_revision: isNonNegInt,
      window_id: isNonNegInt,
      x: isNum,
      y: isNum,
    },
  },
  scroll: {
    required: ["direction"],
    props: {
      amount: (v) => isInt(v) && v >= 1 && v <= 50,
      by: (v) => isStr(v) && SCROLL_BY.has(v),
      coordinate_frame: isStr,
      cursor_id: isStr,
      delivery_mode: (v) => isStr(v) && DELIVERY_MODES.has(v),
      direction: (v) => isStr(v) && SCROLL_DIRECTIONS.has(v),
      element_token: isStr,
      pid: isNonNegInt,
      scope: isStr,
      session: isStr,
      target: isObj,
      ui_tree_revision: isNonNegInt,
      window_id: isNonNegInt,
      x: isNum,
      y: isNum,
    },
  },
  drag: {
    required: ["from_x", "from_y", "to_x", "to_y"],
    props: {
      button: isStr,
      coordinate_frame: isStr,
      cursor_id: isStr,
      delivery_mode: (v) => isStr(v) && DELIVERY_MODES.has(v),
      duration_ms: (v) => isInt(v) && v >= 0 && v <= 10000,
      from_x: isNum,
      from_y: isNum,
      from_zoom: isStr,
      modifier: isStrArray,
      pid: isNonNegInt,
      scope: isStr,
      session: isStr,
      steps: (v) => isInt(v) && v >= 1 && v <= 200,
      target: isObj,
      to_x: isNum,
      to_y: isNum,
      ui_tree_revision: isNonNegInt,
      window_id: isNonNegInt,
    },
  },
  set_value: {
    required: ["value"],
    props: {
      delivery_mode: (v) => isStr(v) && DELIVERY_MODES.has(v),
      element_token: isStr,
      pid: isNonNegInt,
      session: isStr,
      ui_tree_revision: isNonNegInt,
      value: isStr,
      window_id: isNonNegInt,
    },
  },
};

function validateToolArgs(name, args) {
  const schema = TOOL_SCHEMAS[name];
  if (!schema) return `unknown tool: ${name}`;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return `${name}: arguments must be an object`;
  }
  const accepted = Object.keys(schema.props).filter((k) => k !== "session").sort().join(", ");
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const validator = schema.props[key];
    if (!validator) {
      return `${name}: unknown argument ${key}; accepted: ${accepted}`;
    }
    if (!validator(value)) {
      if (key === "window_id") {
        return `${name}: invalid type for window_id (${JSON.stringify(value)}), expected u64`;
      }
      return `${name}: invalid argument ${key}`;
    }
  }
  for (const req of schema.required) {
    if (args[req] === undefined || args[req] === null) {
      return `${name}: missing required argument ${req}`;
    }
  }
  return null;
}

function logCall(entry) {
  if (!logFile) return;
  try {
    appendFileSync(logFile, JSON.stringify(entry) + "\n");
  } catch {
    // ignore
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function handleToolCall(name, args = {}) {
  logCall({ name, args, driver_pid: process.pid });

  const validationError = validateToolArgs(name, args);
  if (validationError) {
    return {
      isError: true,
      content: [{ type: "text", text: validationError }],
      structuredContent: {
        refusal: { code: "invalid_arguments", message: validationError },
      },
    };
  }

  if (name === "list_windows") {
    const row = (window_id, pid, title, more = {}) => ({ window_id, pid, title, layer: 0, is_on_screen: true, z_index: 1, ...more });
    const all = [
      row(1000, 4242, "", { layer: 103, z_index: 90 }), row(1001, 4242, "Safari - Sign In", { z_index: 3 }), row(1005, 4242, "Downloads", { z_index: 7 }),
      row(1002, 5151, "Notes - Main", { z_index: 5 }), row(1009, 8888, "Hidden Utility", { is_on_screen: false, z_index: null }), row(1010, 5151, "", { kind: "window_sharing_indicator", z_index: 99 }),
    ];
    const payload = { current_space_id: 1, windows: all.filter((window) => args.pid === undefined || window.pid === args.pid) };
    return { content: [{ type: "text", text: `Found ${payload.windows.length} window(s).` }], structuredContent: payload };
  }

  if (name === "list_apps") {
    const apps = [
      {
        pid: 4242,
        name: "Safari",
        bundle_id: "com.apple.Safari",
        kind: "window",
        active: true,
        running: true,
        windows: [{ window_id: 1001, title: "Safari - Sign In", visible: true }],
      },
      {
        pid: 5151,
        name: "Notes",
        bundle_id: "com.apple.Notes",
        kind: "window",
        active: false,
        running: true,
        windows: [{ window_id: 1002, title: "Notes - Main", visible: true }],
      },
      { pid: 1, name: "systemd", bundle_id: null, kind: "daemon", active: false, running: true, windows: [] },
      { pid: 2, name: "kthreadd", bundle_id: null, kind: "daemon", active: false, running: true, windows: [] },
      {
        pid: 8888,
        name: "HiddenAgent",
        bundle_id: "com.example.HiddenAgent",
        kind: "agent",
        active: false,
        running: true,
        windows: [{ window_id: 1009, title: "Hidden Utility", visible: false }],
      },
      {
        pid: 9999,
        name: "HelperDaemon",
        bundle_id: "com.example.Helper",
        kind: "daemon",
        active: false,
        running: true,
        windows: [],
      },
      {
        pid: 0,
        name: "About Xfce",
        bundle_id: "xfce4-about.desktop",
        kind: "installed",
        active: false,
        running: false,
        windows: [],
      },
    ];
    const extraCount = Number.parseInt(process.env.FAKE_CUA_EXTRA_APPS || "0", 10);
    if (Number.isInteger(extraCount) && extraCount > 0) {
      for (let i = 1; i <= extraCount; i += 1) {
        const idx = String(i).padStart(3, "0");
        apps.push({
          pid: 20000 + i,
          name: `ExtraApp-${idx}`,
          bundle_id: `com.example.extra.${idx}`,
          kind: "window",
          active: false,
          running: true,
          windows: [{ window_id: 20000 + i, title: `ExtraApp ${idx} Window`, visible: true }],
        });
      }
    }
    if (process.env.FAKE_CUA_APART === "1") for (const app of apps) delete app.windows;
    const processes = apps.filter((a) => a.running).map((a) => ({ pid: a.pid, name: a.name }));
    const payload = { apps, processes, driver_pid: process.pid };
    return {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
    };
  }

  if (name === "get_window_state") {
    const pid = Number(args.pid || 4242);
    const app = pid === 5151 ? "Notes" : "Safari";
    const mutated = Boolean(process.env.FAKE_CUA_MUTATE_SECURE_FILE && existsSync(process.env.FAKE_CUA_MUTATE_SECURE_FILE));
    const focusedToken = process.env.FAKE_CUA_NO_FOCUS_REPORT === "1" ? null : (focusedByPid.get(pid) ?? null);
    // The rows of a tree that a test gives and changes, as the driver writes them (FAKE_CUA_TREE_FILE).
    if (process.env.FAKE_CUA_TREE_FILE) {
      snapshotSeq += 1;
      const snapshotId = `s${String(snapshotSeq).padStart(8, "0")}`;
      latestSnapshotByPid.set(pid, snapshotId);
      const rows = readFileSync(process.env.FAKE_CUA_TREE_FILE, "utf8").trim().split("\n");
      const payload = { pid, app_name: "Calculator", window_id: 2002, title: "Calculator", snapshot_id: snapshotId, tree_markdown: rows.map((row, at) => `- [${at}] ${row}`).join("\n") };
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
    }
    if (process.env.FAKE_CUA_TREE_MARKDOWN === "1") {
      snapshotSeq += 1;
      const snapshotId = `s${String(snapshotSeq).padStart(8, "0")}`;
      latestSnapshotByPid.set(pid, snapshotId);
      const pwLine = mutated
        ? `  - [57] entry "Username"${focusedToken === `${snapshotId}:57` ? " (focused)" : ""}`
        : `  - [57] password text "Password"${focusedToken === `${snapshotId}:57` ? " (focused)" : ""}`;
      const treeLines = [
        `- [1] frame "LinkedIn Login - Chromium"`,
        `  - [54] entry "Email or phone" (value=${JSON.stringify(searchValues.get(pid) ?? "")}${focusedToken?.endsWith(":54") ? ", focused" : ""})`,
        pwLine,
        `  - [60] push button "Sign in"${focusedToken === `${snapshotId}:60` ? " (focused)" : ""}`,
      ];
      const payload = {
        pid,
        app: "Chromium",
        window_id: 23068674,
        window_title: "LinkedIn Login - Chromium",
        snapshot_id: snapshotId,
        ui_tree_revision: mutated ? 2 : 1,
        tree_markdown: treeLines.join("\n"),
      };
      const content = [{ type: "text", text: JSON.stringify(payload) }];
      if (args.include_screenshot) {
        content.push({ type: "image", mimeType: "image/jpeg", data: TINY_JPEG_B64 });
      }
      return { content, structuredContent: payload };
    }
    let elements = [
      { element_token: "tok-search", role: "AXTextField", label: "Search", value: searchValues.get(pid) ?? "", secure: false, focused: focusedToken === "tok-search" },
      { element_token: "tok-needs-escalation", role: "AXButton", label: "Open", secure: false },
      mutated
        ? { element_token: "tok-password", role: "AXTextField", label: "Username", value: "", secure: false, focused: focusedToken === "tok-password" }
        : { element_token: "tok-password", role: "AXSecureTextField", label: "Password", value: "", secure: true, focused: focusedToken === "tok-password" },
      { element_token: "tok-uia-pass", role: "Edit", label: "PIN", value: "", is_password: true, focused: focusedToken === "tok-uia-pass" },
      { element_token: "tok-uia-pass2", role: "Edit", label: "Passcode", value: "", isPassword: true, focused: focusedToken === "tok-uia-pass2" },
      { element_token: "tok-submit", role: "AXButton", label: "Sign In", secure: false, focused: focusedToken === "tok-submit" },
    ];
    if (typeof args.query === "string" && args.query.trim()) {
      const q = args.query.trim().toLowerCase();
      elements = elements.filter(
        (el) =>
          el.label.toLowerCase().includes(q) ||
          el.element_token.toLowerCase().includes(q) ||
          el.role.toLowerCase().includes(q),
      );
    }
    const payload = {
      pid,
      app,
      window_id: args.window_id ?? (pid === 5151 ? 1002 : 1001),
      window_title: `${app} - Sign In`,
      elements,
    };
    const content = [{ type: "text", text: JSON.stringify(payload) }];
    if (args.include_screenshot) {
      content.push({ type: "image", mimeType: "image/jpeg", data: TINY_JPEG_B64 });
    }
    return { content, structuredContent: payload };
  }

  if (name === "get_desktop_state") {
    const payload = {
      displays: [{ id: "main", width: 1440, height: 900, primary: true }],
      windows: [{ pid: 4242, app: "Safari", window_id: 1001, title: "Safari - Sign In" }],
    };
    // cua-driver v0.63.2 always attaches the desktop screenshot to get_desktop_state.
    const content = [
      { type: "text", text: JSON.stringify(payload) },
      { type: "image", mimeType: "image/jpeg", data: TINY_JPEG_B64 },
    ];
    return { content, structuredContent: payload };
  }

  if (process.env.FAKE_CUA_TREE_MARKDOWN === "1") {
    const pid = Number(args.pid || 4242);
    if (args.element_token) {
      const latest = latestSnapshotByPid.get(pid);
      const prefix = String(args.element_token).split(":")[0];
      if (!latest || prefix !== latest) {
        return {
          isError: true,
          content: [{ type: "text", text: `stale or unknown element_token ${args.element_token} (latest is ${latest ?? "none"})` }],
        };
      }
    }
  }

  if ((name === "click" || name === "double_click" || name === "right_click") && args.element_token) {
    focusedByPid.set(Number(args.pid || 4242), args.element_token);
  }

  const deliveryMode = args.delivery_mode || "background";
  if (name === "set_value" && process.env.FAKE_CUA_REJECT_BG_SET_VALUE === "1" && deliveryMode === "background") {
    return {
      isError: true,
      content: [{ type: "text", text: "background delivery not supported for set_value on AT-SPI" }],
    };
  }
  if (name === "set_value" && process.env.FAKE_CUA_FAIL_FG_WITH_SECRET === "1" && deliveryMode === "foreground") {
    return {
      isError: true,
      content: [{ type: "text", text: `foreground set_value failed while writing "${args.value}"` }],
    };
  }
  if (args.element_token === "tok-search" || args.element_token?.endsWith(":54")) {
    if (name === "set_value") searchValues.set(args.pid, args.value);
    if (name === "type_text") searchValues.set(args.pid, (searchValues.get(args.pid) ?? "") + args.text);
  }
  const payload = {
    ok: true,
    action: name,
    pid: args.pid,
    window_id: args.window_id ?? (Number(args.pid) === 5151 ? 1002 : 1001),
    app: Number(args.pid) === 5151 ? "Notes" : "Safari",
    window_title: Number(args.pid) === 5151 ? "Notes - Main" : "Safari - Sign In",
    element_token: args.element_token || null,
    delivery_mode: deliveryMode,
    effect: {
      delivered: true,
      method: deliveryMode === "background" ? "ax_action" : "cgevent",
      pointer_moved: deliveryMode === "foreground",
      focus_changed: deliveryMode === "foreground",
    },
    escalation:
      args.element_token === "tok-needs-escalation"
        ? { suggested: true, reason: "Control ignored background AXPress; retry with delivery_mode: foreground." }
        : { suggested: false },
  };
  const content = [
    { type: "text", text: JSON.stringify(payload) },
    { type: "image", mimeType: "image/jpeg", data: TINY_JPEG_B64 },
  ];
  return { content, structuredContent: payload };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  // Record client replies to server-initiated requests (no method field).
  if (typeof req.method !== "string") {
    logCall({ client_reply: req });
    return;
  }
  if (req.id === undefined || req.id === null) return; // notification

  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2024-11-05",
        serverInfo: { name: "fake-cua-driver", version: "0.63.2-test" },
        capabilities: { tools: {} },
      },
    });
    return;
  }

  if (req.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: Object.keys(TOOL_SCHEMAS).map((name) => ({ name })),
      },
    });
    return;
  }

  if (req.method === "tools/call") {
    const toolName = req.params?.name;
    if (toolName === "list_apps" && process.env.FAKE_CUA_HANG_ALWAYS === "1") {
      logCall({ name: toolName, hung: true, driver_pid: process.pid });
      return;
    }
    if (toolName === "list_apps" && process.env.FAKE_CUA_HANG_ONCE_FILE && !existsSync(process.env.FAKE_CUA_HANG_ONCE_FILE)) {
      writeFileSync(process.env.FAKE_CUA_HANG_ONCE_FILE, String(process.pid));
      logCall({ name: toolName, hung: true, driver_pid: process.pid });
      return;
    }
    const result = handleToolCall(toolName, req.params?.arguments || {});
    if (process.env.FAKE_CUA_COLLIDING_SERVER_REQ === "1") {
      // Emit a server-initiated request with the exact same id before the real reply.
      send({ jsonrpc: "2.0", id: req.id, method: "sampling/createMessage", params: { colliding: true } });
      setTimeout(() => send({ jsonrpc: "2.0", id: req.id, result }), 20);
      return;
    }
    send({ jsonrpc: "2.0", id: req.id, result });
    return;
  }

  send({
    jsonrpc: "2.0",
    id: req.id,
    error: { code: -32601, message: `Unknown method: ${req.method}` },
  });
});
