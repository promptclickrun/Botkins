/**
 * Global hold-to-dictate manager (macOS first).
 *
 * Off by default. Uses a dedicated macOS key-down/key-up monitor (Electron globalShortcut emits
 * key-down only), checks Accessibility and Microphone permissions with plain-word prompts and
 * System Settings deep links (without prompt loops), and injects transcribed text into whichever
 * external app currently has focus via CGEvent Unicode typing.
 */
import { spawn } from "node:child_process";
import { HOLD_KEY_RULE, holdKeyCodes, holdKeyLabel } from "./hold-keys.mjs";
import { cleanEvents, macScript } from "./link/input.mjs";

export const DEFAULT_HOLD_KEY = "right-option";

export const HOLD_KEY_CHOICES = [
  {
    id: "right-option",
    label: "Right Option (⌥)",
    description: "Hold the right Option key to dictate into any app.",
    keyCodes: [61],
    altKeyCodes: null,
  },
  {
    id: "left-option",
    label: "Left Option (⌥)",
    description: "Hold the left Option key to dictate into any app.",
    keyCodes: [58],
    altKeyCodes: null,
  },
  {
    id: "fn",
    label: "Fn / Globe (🌐)",
    description: "Hold the Fn / Globe key to dictate into any app.",
    keyCodes: [63],
    altKeyCodes: null,
  },
  {
    id: "right-command",
    label: "Right Command (⌘)",
    description: "Hold the right Command key to dictate into any app.",
    keyCodes: [54],
    altKeyCodes: null,
  },
  {
    id: "right-control",
    label: "Right Control (⌃)",
    description: "Hold the right Control key to dictate into any app.",
    keyCodes: [62],
    altKeyCodes: null,
  },
  {
    id: "f5",
    label: "F5",
    description: "Hold the F5 key to dictate into any app.",
    keyCodes: [96],
    altKeyCodes: null,
  },
  {
    id: "option-space",
    label: "Option+Space",
    description: "Hold Option and Space together to dictate into any app.",
    keyCodes: [58, 49],
    altKeyCodes: [61, 49],
  },
];

const HOLD_KEY_BY_ID = new Map(HOLD_KEY_CHOICES.map((choice) => [choice.id, choice]));

export const SYSTEM_SETTINGS_URLS = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
};

const ACCESSIBILITY_BODY =
  "Botkins needs Accessibility access to hear when you hold your dictation key in other apps and type your words where your cursor is.";
const MICROPHONE_BODY =
  "Botkins needs Microphone access to hear your voice while you hold the dictation key.";

export const PERMISSION_PROMPTS = {
  accessibility: {
    title: "Allow Accessibility",
    body: ACCESSIBILITY_BODY,
    reason: ACCESSIBILITY_BODY,
    settingsLabel: "Open Accessibility settings",
    settingsUrl: SYSTEM_SETTINGS_URLS.accessibility,
  },
  microphone: {
    title: "Allow Microphone",
    body: MICROPHONE_BODY,
    reason: MICROPHONE_BODY,
    settingsLabel: "Open Microphone settings",
    settingsUrl: SYSTEM_SETTINGS_URLS.microphone,
  },
};

export const UNSUPPORTED_PLATFORM_MESSAGE = "Global hold-to-dictate is currently available on macOS.";

export function defaultHoldDictate() {
  return { enabled: false, key: DEFAULT_HOLD_KEY };
}

/** One of the choices above, or the person's own keys ("keys:58+2", hold-keys.mjs). */
export function holdKeyChoice(id) {
  const own = holdKeyCodes(id);
  if (own) return { id, label: holdKeyLabel(id), description: "Your own hold key.", keyCodes: own, altKeyCodes: null };
  return HOLD_KEY_BY_ID.get(id) ?? HOLD_KEY_BY_ID.get(DEFAULT_HOLD_KEY);
}

/** The key as it is saved, or null when it can't be one. */
const cleanHoldKey = (id) => {
  if (typeof id === "string" && HOLD_KEY_BY_ID.has(id)) return id;
  const own = holdKeyCodes(id);
  return own && "keys:" + own.join("+");
};

/** Validates and merges a computer-local hold-to-dictate preference patch. */
export function holdDictateField(value, current = defaultHoldDictate()) {
  const currentKey = current?.key ?? current?.holdKey;
  const base = {
    enabled: typeof current?.enabled === "boolean" ? current.enabled : false,
    key: cleanHoldKey(currentKey) ?? DEFAULT_HOLD_KEY,
  };
  if (value === undefined) return base;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Hold-to-dictate settings must be an object.");
  }
  const unknown = Object.keys(value).find((field) => field !== "enabled" && field !== "key" && field !== "holdKey");
  if (unknown) throw new Error(`Unknown hold-to-dictate setting "${unknown}".`);

  const enabled = value.enabled === undefined ? base.enabled : value.enabled;
  if (typeof enabled !== "boolean") throw new Error("Hold-to-dictate enabled must be true or false.");

  const rawKey = value.key !== undefined ? value.key : value.holdKey;
  const key = rawKey === undefined ? base.key : cleanHoldKey(rawKey);
  if (!key) throw new Error("Choose one of the supported hold keys. " + HOLD_KEY_RULE);
  return { enabled, key };
}

/**
 * macOS JXA key-down/key-up monitor script.
 *
 * Checks Accessibility permission once on start, then polls what is held and writes exact "ready",
 * "down" and "up" transitions to stdout, in any focused app.
 *
 * A modifier's side is read from the event flags. CGEventSourceKeyState can't tell it: macOS reports
 * Right Option (61) as Left Option (58), and the same for Control, Shift and Command, so a listener
 * that waits for key 61 waits forever. A keyboard that names no side (some remote ones) counts as either.
 * A choice of modifiers alone must be held for a moment first, so Command+C starts nothing.
 */
export const MAC_HOLD_MONITOR_SCRIPT = `
ObjC.import("ApplicationServices");
ObjC.import("CoreGraphics");
ObjC.import("Foundation");

var stdout = $.NSFileHandle.fileHandleWithStandardOutput;
function emit(line) {
  var data = $.NSString.stringWithString(line + "\\n").dataUsingEncoding($.NSUTF8StringEncoding);
  stdout.writeData(data);
}

// key code: [the bit of its side, both sides' bits, the modifier's bit]
var SIDES = {
  59: [0x1, 0x2001, 0x40000], 62: [0x2000, 0x2001, 0x40000],
  56: [0x2, 0x6, 0x20000], 60: [0x4, 0x6, 0x20000],
  55: [0x8, 0x18, 0x100000], 54: [0x10, 0x18, 0x100000],
  58: [0x20, 0x60, 0x80000], 61: [0x40, 0x60, 0x80000]
};
function keyDown(code, flags) {
  var side = SIDES[code];
  if (!side) return !!$.CGEventSourceKeyState(1, code);
  if (!(flags & side[2])) return false;
  return !!(flags & side[0]) || !(flags & side[1]);
}
function allDown(codes, flags) {
  for (var i = 0; i < codes.length; i++) if (!keyDown(codes[i], flags)) return false;
  return true;
}
function modifiersOnly(codes) {
  for (var i = 0; i < codes.length; i++) if (!SIDES[codes[i]]) return false;
  return true;
}

function run(argv) {
  var spec = JSON.parse(argv[0]);
  if (!$.AXIsProcessTrusted()) {
    emit("error:accessibility");
    return;
  }
  emit("ready");
  var pressed = false;
  var since = 0;
  var gone = 0;
  var wait = modifiersOnly(spec.keyCodes) ? 150 : 0;
  while (true) {
    var flags = Number($.CGEventSourceFlagsState(1));
    var held = allDown(spec.keyCodes, flags) || (spec.altKeyCodes ? allDown(spec.altKeyCodes, flags) : false);
    if (held) {
      gone = 0;
      if (!since) since = Date.now();
    } else {
      since = 0;
      if (!gone) gone = Date.now();
    }
    // Another key or a mouse event can clear the flags for one look, so a release counts after 80 ms.
    var now = pressed ? held || Date.now() - gone < 80 : held && Date.now() - since >= wait;
    if (now && !pressed) {
      pressed = true;
      emit("down");
    } else if (!now && pressed) {
      pressed = false;
      emit("up");
    }
    $.NSThread.sleepForTimeInterval(0.025);
  }
}
`;

/** Default macOS key monitor backed by /usr/bin/osascript -l JavaScript. */
export function spawnMacHoldMonitor(choice, { onReady, onDown, onUp, onError, onExit }) {
  const payload = JSON.stringify({
    keyCodes: choice.keyCodes,
    altKeyCodes: choice.altKeyCodes,
  });
  const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_HOLD_MONITOR_SCRIPT, payload], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stopped = false;
  let buffer = "";
  let stderr = "";

  child.stdout?.on("data", (chunk) => {
    if (stopped) return;
    buffer += chunk.toString("utf8");
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line === "ready") onReady();
      else if (line === "down") onDown();
      else if (line === "up") onUp();
      else if (line === "error:accessibility") {
        onError("accessibility", "Accessibility permission is turned off. Allow Botkins in System Settings › Privacy & Security › Accessibility.");
      }
    }
  });

  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  child.on("error", (err) => {
    if (stopped) return;
    onError("spawn", `Could not start the hold-to-dictate listener: ${err?.message || err}`);
  });

  child.on("exit", (code, signal) => {
    if (stopped) return;
    onExit(code, signal, stderr.trim());
  });

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // already gone
      }
      const killTimer = setTimeout(() => {
        try {
          if (!child.killed) child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, 500);
      killTimer.unref?.();
    },
  };
}

/** Inserts dictated text into the currently focused macOS app via CGEvent Unicode typing. */
export async function insertMacFocusedText(text, dirs = []) {
  const clean = typeof text === "string" ? text.trim() : "";
  if (!clean) return { ok: true, inserted: false, chars: 0 };
  const chunkLimit = 1500;
  for (let offset = 0; offset < clean.length; offset += chunkLimit) {
    const slice = clean.slice(offset, offset + chunkLimit);
    const { events } = cleanEvents([{ type: "text", text: slice }]);
    const reply = await macScript({ action: "input", display: 1, events }, dirs);
    if (reply?.error === "accessibility") {
      return {
        ok: false,
        inserted: false,
        permission: "accessibility",
        error: "Accessibility permission is needed to type dictated text into other apps.",
      };
    }
    if (!reply?.ok) {
      return { ok: false, inserted: false, error: "Could not insert the dictated text into the focused app." };
    }
  }
  return { ok: true, inserted: true, chars: clean.length };
}

function normalizePermissionState(value) {
  if (value === true || value === "granted") return "granted";
  if (value === "not-determined") return "not-determined";
  if (value === "restricted") return "restricted";
  if (value === false || value === "denied") return "denied";
  return "unknown";
}

/**
 * Coordinates global hold-to-dictate permissions, key-down/key-up monitor lifecycle, and text
 * insertion without stealing focus.
 */
export function createHoldDictateManager({
  platform = process.platform,
  systemPreferences = null,
  openExternal = null,
  spawnMonitor = spawnMacHoldMonitor,
  insertText = insertMacFocusedText,
  getQuickChatConfig = null,
  onKeyDown = () => {},
  onKeyUp = () => {},
  onError = () => {},
  onStatusChange = () => {},
  log = () => {},
} = {}) {
  const supported = platform === "darwin";
  let config = defaultHoldDictate();
  let monitor = null;
  let armed = false;
  let holding = false;
  let error = null;
  let conflict = false;
  let disposed = false;
  let paused = null;

  const checkPermissions = () => {
    if (!supported) {
      return { accessibility: "unsupported", microphone: "unsupported" };
    }
    let accessibility = "unknown";
    let microphone = "unknown";
    try {
      if (typeof systemPreferences?.isTrustedAccessibilityClient === "function") {
        // Always pass false here so checking never creates a macOS system prompt loop.
        accessibility = systemPreferences.isTrustedAccessibilityClient(false) ? "granted" : "denied";
      }
    } catch {
      accessibility = "unknown";
    }
    try {
      if (typeof systemPreferences?.getMediaAccessStatus === "function") {
        microphone = normalizePermissionState(systemPreferences.getMediaAccessStatus("microphone"));
      }
    } catch {
      microphone = "unknown";
    }
    return { accessibility, microphone };
  };

  const missingPermissions = (perms) => {
    const missing = [];
    if (perms.accessibility !== "granted") missing.push("accessibility");
    if (perms.microphone !== "granted") missing.push("microphone");
    return missing;
  };

  const permissionErrorFor = (missing) => {
    if (missing.includes("accessibility") && missing.includes("microphone")) {
      return "Allow Accessibility and Microphone access so Botkins can listen while you hold the key and type into other apps.";
    }
    if (missing.includes("accessibility")) {
      return PERMISSION_PROMPTS.accessibility.body;
    }
    if (missing.includes("microphone")) {
      return PERMISSION_PROMPTS.microphone.body;
    }
    return null;
  };

  const hasQuickChatConflict = (holdKey, quickChatOverride) => {
    if (!["option-space", "keys:58+49", "keys:61+49"].includes(holdKey)) return false;
    const qc = quickChatOverride ?? (typeof getQuickChatConfig === "function" ? getQuickChatConfig() : null);
    return !!(qc?.enabled && qc?.shortcut === "Alt+Space");
  };

  const stopMonitor = () => {
    if (monitor) {
      try {
        monitor.stop();
      } catch (err) {
        log(`hold-dictate monitor stop failed: ${err?.message || err}`);
      }
      monitor = null;
    }
    armed = false;
    holding = false;
  };

  const status = () => {
    const permissions = checkPermissions();
    const choice = holdKeyChoice(config.key);
    const active = supported && holding && !disposed;
    return {
      supported,
      platform,
      enabled: supported ? config.enabled : false,
      key: config.key,
      keyLabel: choice.label,
      armed: supported && armed && !disposed,
      active,
      holding: active,
      permissions,
      prompts: PERMISSION_PROMPTS,
      settingsUrls: SYSTEM_SETTINGS_URLS,
      choices: HOLD_KEY_CHOICES.map(({ id, label, description }) => ({ id, label, description })),
      conflict,
      error: error ?? "",
      unsupportedReason: supported ? null : UNSUPPORTED_PLATFORM_MESSAGE,
    };
  };

  const emit = () => {
    try {
      onStatusChange(status());
    } catch {
      // ignore listener errors
    }
  };

  const openPermissionSettings = async (kind) => {
    if (!supported) return { ok: false, error: UNSUPPORTED_PLATFORM_MESSAGE };
    const url = SYSTEM_SETTINGS_URLS[kind];
    if (!url) return { ok: false, error: "Unknown permission pane." };
    if (typeof openExternal !== "function") {
      return { ok: false, error: "Could not open System Settings from here.", url };
    }
    try {
      await openExternal(url);
      return { ok: true, url };
    } catch (err) {
      return { ok: false, error: err?.message || "Could not open System Settings.", url };
    }
  };

  const requestPermission = async (kind) => {
    if (!supported) {
      return { ok: false, status: "unsupported", error: UNSUPPORTED_PLATFORM_MESSAGE };
    }
    if (kind === "accessibility") {
      let granted = false;
      try {
        if (typeof systemPreferences?.isTrustedAccessibilityClient === "function") {
          granted = !!systemPreferences.isTrustedAccessibilityClient(true);
        }
      } catch {
        granted = false;
      }
      const next = {
        ok: granted,
        status: granted ? "granted" : "denied",
        prompt: PERMISSION_PROMPTS.accessibility,
        settingsUrl: SYSTEM_SETTINGS_URLS.accessibility,
      };
      // If user already had hold-to-dictate turned on and just granted permissions, re-arm automatically.
      if (granted && config.enabled && !armed) apply(config);
      else emit();
      return next;
    }

    if (kind === "microphone") {
      const current = checkPermissions().microphone;
      // Never prompt in a loop if macOS already recorded denied/restricted; guide to System Settings instead.
      if (current === "granted") {
        if (config.enabled && !armed) apply(config);
        return { ok: true, status: "granted", prompt: PERMISSION_PROMPTS.microphone, settingsUrl: SYSTEM_SETTINGS_URLS.microphone };
      }
      if (current === "denied" || current === "restricted") {
        emit();
        return {
          ok: false,
          status: current,
          needsSettings: true,
          prompt: PERMISSION_PROMPTS.microphone,
          settingsUrl: SYSTEM_SETTINGS_URLS.microphone,
        };
      }
      let granted = false;
      try {
        if (typeof systemPreferences?.askForMediaAccess === "function") {
          granted = !!(await systemPreferences.askForMediaAccess("microphone"));
        }
      } catch {
        granted = false;
      }
      const finalStatus = granted ? "granted" : checkPermissions().microphone;
      if (granted && config.enabled && !armed) apply(config);
      else emit();
      return {
        ok: granted,
        status: finalStatus,
        needsSettings: !granted,
        prompt: PERMISSION_PROMPTS.microphone,
        settingsUrl: SYSTEM_SETTINGS_URLS.microphone,
      };
    }

    return { ok: false, status: "unknown", error: "Unknown permission." };
  };

  const arm = () => {
    stopMonitor();
    const choice = holdKeyChoice(config.key);
    const handle = spawnMonitor(choice, {
      onReady() {
        if (monitor !== handle || disposed) return;
        armed = true;
        error = null;
        conflict = false;
        emit();
      },
      onDown() {
        if (monitor !== handle || disposed || paused) return;
        // Re-check permissions on trigger in case the person revoked them in System Settings.
        const perms = checkPermissions();
        const missing = missingPermissions(perms);
        if (missing.length > 0) {
          stopMonitor();
          error = permissionErrorFor(missing);
          emit();
          onError(error);
          return;
        }
        holding = true;
        emit();
        onKeyDown({ key: config.key });
      },
      onUp() {
        if (monitor !== handle || disposed) return;
        if (!holding) return;
        holding = false;
        emit();
        onKeyUp({ key: config.key });
      },
      onError(kind, message) {
        if (monitor !== handle || disposed) return;
        stopMonitor();
        error = kind === "accessibility" ? PERMISSION_PROMPTS.accessibility.body : message;
        emit();
        onError(error);
      },
      onExit(code, signal, stderr) {
        if (monitor !== handle || disposed) return;
        stopMonitor();
        if (code !== 0 && !signal) {
          error = stderr
            ? `Hold-to-dictate listener stopped unexpectedly: ${stderr}`
            : "Hold-to-dictate listener stopped unexpectedly. Turn it off and back on to retry.";
          emit();
          onError(error);
          return;
        }
        emit();
      },
    });
    monitor = handle;
  };

  const apply = (nextInput, opts = {}) => {
    if (disposed) {
      return { ok: false, error: "Hold-to-dictate is shutting down.", status: status() };
    }
    let next;
    try {
      next = holdDictateField(nextInput, config);
    } catch (err) {
      error = err?.message || "Hold-to-dictate settings couldn't be saved.";
      conflict = false;
      emit();
      return { ok: false, error, status: status() };
    }

    if (!supported) {
      stopMonitor();
      config = { enabled: false, key: next.key };
      conflict = false;
      error = next.enabled ? UNSUPPORTED_PLATFORM_MESSAGE : null;
      emit();
      return {
        ok: !next.enabled,
        unsupported: next.enabled,
        error,
        status: status(),
      };
    }

    if (!next.enabled) {
      stopMonitor();
      config = next;
      conflict = false;
      error = null;
      emit();
      return { ok: true, error: null, status: status() };
    }

    if (hasQuickChatConflict(next.key, opts?.quickChat)) {
      stopMonitor();
      config = next;
      conflict = true;
      error = "Option+Space is already used by Quick Chat. Pick a different hold key or change Quick Chat's shortcut.";
      emit();
      return { ok: false, conflict: true, error, status: status() };
    }

    const perms = checkPermissions();
    const missing = missingPermissions(perms);
    if (missing.length > 0) {
      stopMonitor();
      config = next;
      conflict = false;
      error = permissionErrorFor(missing);
      emit();
      return {
        ok: false,
        missingPermissions: missing,
        error,
        status: status(),
      };
    }

    const keyChanged = next.key !== config.key;
    config = next;
    conflict = false;
    error = null;

    if (!monitor || keyChanged) {
      try {
        arm();
      } catch (err) {
        stopMonitor();
        error = err?.message || "Could not arm global hold-to-dictate.";
        emit();
        return { ok: false, error, status: status() };
      }
    } else {
      emit();
    }
    return { ok: true, error: null, status: status() };
  };

  const deliverTranscript = async (text) => {
    if (!supported) return { ok: false, inserted: false, error: UNSUPPORTED_PLATFORM_MESSAGE };
    const perms = checkPermissions();
    if (perms.accessibility !== "granted") {
      error = PERMISSION_PROMPTS.accessibility.body;
      emit();
      return { ok: false, inserted: false, permission: "accessibility", error };
    }
    const result = await insertText(text);
    if (!result?.ok && result?.error) {
      error = result.error;
      emit();
    }
    return result;
  };

  /** While the person presses a new key in Settings the old one starts nothing. It ends by itself. */
  const pause = (on) => {
    clearTimeout(paused);
    paused = null;
    if (!on || disposed) return;
    paused = setTimeout(() => (paused = null), 30_000);
    paused.unref?.();
  };

  const dispose = () => {
    disposed = true;
    pause(false);
    stopMonitor();
    conflict = false;
    error = null;
  };

  return {
    supported,
    apply,
    pause,
    checkPermissions,
    requestPermission,
    openPermissionSettings,
    deliverTranscript,
    status,
    dispose,
    get config() {
      return { ...config };
    },
  };
}
