/**
 * Desktop Quick Chat global shortcut validation, label formatting, and Electron globalShortcut
 * lifecycle manager with conflict preservation and clean quit teardown.
 */

export const DEFAULT_QUICK_CHAT_SHORTCUT = "Alt+Space";

export const QUICK_CHAT_PRESETS = [
  "Alt+Space",
  "CommandOrControl+Shift+Space",
  "CommandOrControl+Alt+Space",
  "Alt+Shift+Space",
  "CommandOrControl+Shift+K",
];

const MODIFIER_MAP = new Map([
  ["cmdorctrl", "CommandOrControl"],
  ["commandorcontrol", "CommandOrControl"],
  ["cmd", "Command"],
  ["command", "Command"],
  ["meta", "Command"],
  ["ctrl", "Control"],
  ["control", "Control"],
  ["alt", "Alt"],
  ["option", "Alt"],
  ["opt", "Alt"],
  ["shift", "Shift"],
  ["super", "Super"],
  ["win", "Super"],
]);

const MODIFIER_ORDER = ["CommandOrControl", "Command", "Control", "Alt", "Shift", "Super"];

const NAMED_KEYS = new Map([
  ["space", "Space"],
  ["tab", "Tab"],
  ["enter", "Enter"],
  ["return", "Return"],
  ["escape", "Escape"],
  ["esc", "Escape"],
  ["backspace", "Backspace"],
  ["delete", "Delete"],
  ["insert", "Insert"],
  ["home", "Home"],
  ["end", "End"],
  ["pageup", "PageUp"],
  ["pagedown", "PageDown"],
  ["up", "Up"],
  ["down", "Down"],
  ["left", "Left"],
  ["right", "Right"],
  ["plus", "Plus"],
  ["minus", "-"],
  ["`", "`"],
  ["-", "-"],
  ["=", "="],
  ["[", "["],
  ["]", "]"],
  ["\\", "\\"],
  [";", ";"],
  ["'", "'"],
  [",", ","],
  [".", "."],
  ["/", "/"],
]);

function normalizeKeyToken(token) {
  const raw = token.trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (NAMED_KEYS.has(lower)) return NAMED_KEYS.get(lower);
  if (/^[a-z]$/i.test(raw)) return raw.toUpperCase();
  if (/^[0-9]$/.test(raw)) return raw;
  const fn = /^f([1-9]|1[0-9]|2[0-4])$/i.exec(raw);
  if (fn) return `F${fn[1]}`;
  return null;
}

/**
 * Normalizes a shortcut string into a canonical Electron accelerator.
 * Requires at least one modifier (except function keys F1-F24) and exactly one main key.
 */
export function normalizeAccelerator(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Choose a keyboard shortcut for Quick Chat.");
  }
  const parts = value
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) throw new Error("Choose a keyboard shortcut for Quick Chat.");

  const modifiers = new Set();
  let mainKey = null;

  for (const part of parts) {
    const mod = MODIFIER_MAP.get(part.toLowerCase());
    if (mod) {
      modifiers.add(mod);
      continue;
    }
    const key = normalizeKeyToken(part);
    if (!key) {
      throw new Error(`"${value.trim()}" isn't a valid keyboard shortcut.`);
    }
    if (mainKey) {
      throw new Error("Use one main key with modifiers, like Option+Space or Cmd+Shift+Space.");
    }
    mainKey = key;
  }

  if (!mainKey) {
    throw new Error("Add a key alongside the modifier, like Option+Space.");
  }
  const isFunctionKey = /^F([1-9]|1[0-9]|2[0-4])$/.test(mainKey);
  if (modifiers.size === 0 && !isFunctionKey) {
    throw new Error("Include a modifier key (like Option, Alt, Ctrl, or Command) so typing isn't interrupted.");
  }

  const ordered = MODIFIER_ORDER.filter((mod) => modifiers.has(mod));
  return [...ordered, mainKey].join("+");
}

/** Human-readable shortcut label for the current platform (Option+Space on macOS, Alt+Space elsewhere). */
export function formatShortcutLabel(accelerator, platform = process.platform) {
  if (!accelerator || typeof accelerator !== "string") return "";
  const isMac = platform === "darwin";
  const isWin = platform === "win32";
  return accelerator
    .split("+")
    .map((part) => {
      switch (part) {
        case "Alt":
          return isMac ? "Option" : "Alt";
        case "CommandOrControl":
          return isMac ? "Command" : "Ctrl";
        case "Command":
          return isMac ? "Command" : "Super";
        case "Control":
          return isMac ? "Control" : "Ctrl";
        case "Super":
          return isMac ? "Command" : isWin ? "Win" : "Super";
        default:
          return part;
      }
    })
    .join("+");
}

export function defaultQuickChat() {
  return { enabled: true, shortcut: DEFAULT_QUICK_CHAT_SHORTCUT };
}

/** Validates and merges a computer-local Quick Chat preference patch. */
export function quickChatField(value, current = defaultQuickChat()) {
  const base = {
    enabled: typeof current?.enabled === "boolean" ? current.enabled : true,
    shortcut:
      typeof current?.shortcut === "string" && current.shortcut.trim()
        ? current.shortcut
        : DEFAULT_QUICK_CHAT_SHORTCUT,
  };
  if (value === undefined) return base;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Quick Chat settings must be an object.");
  }
  const unknown = Object.keys(value).find((key) => key !== "enabled" && key !== "shortcut");
  if (unknown) throw new Error(`Unknown Quick Chat setting "${unknown}".`);

  const enabled = value.enabled === undefined ? base.enabled : value.enabled;
  if (typeof enabled !== "boolean") throw new Error("Quick Chat enabled must be true or false.");

  let shortcut = base.shortcut;
  if (value.shortcut !== undefined) {
    shortcut = normalizeAccelerator(value.shortcut);
  } else {
    try {
      shortcut = normalizeAccelerator(shortcut);
    } catch {
      shortcut = DEFAULT_QUICK_CHAT_SHORTCUT;
    }
  }
  return { enabled, shortcut };
}

/**
 * Manages globalShortcut registration for Quick Chat.
 *
 * Keeps the prior valid registration alive if a newly requested shortcut conflicts with another app
 * or OS shortcut, and unregisters cleanly when disabled or when the app quits.
 */
export function createQuickChatManager({
  globalShortcut,
  platform = process.platform,
  onTrigger = () => {},
  onStatusChange = () => {},
  log = () => {},
} = {}) {
  let config = defaultQuickChat();
  let registeredShortcut = null;
  let conflict = false;
  let error = null;
  let disposed = false;

  const isRegistered = (accelerator) => {
    if (!accelerator || !globalShortcut) return false;
    if (typeof globalShortcut.isRegistered === "function") {
      try {
        return !!globalShortcut.isRegistered(accelerator);
      } catch {
        return registeredShortcut === accelerator;
      }
    }
    return registeredShortcut === accelerator;
  };

  const unregisterSafe = (accelerator) => {
    if (!accelerator || !globalShortcut || typeof globalShortcut.unregister !== "function") return;
    try {
      globalShortcut.unregister(accelerator);
    } catch (err) {
      log(`quick-chat unregister failed (${accelerator}): ${err?.message || err}`);
    }
  };

  const status = () => {
    const active = !disposed && !!registeredShortcut && isRegistered(registeredShortcut);
    return {
      supported: !!globalShortcut && typeof globalShortcut.register === "function",
      platform,
      enabled: config.enabled,
      shortcut: config.shortcut,
      label: formatShortcutLabel(config.shortcut, platform),
      registered: active,
      registeredShortcut,
      registeredLabel: registeredShortcut ? formatShortcutLabel(registeredShortcut, platform) : null,
      active,
      conflict,
      error: error ?? "",
      presets: QUICK_CHAT_PRESETS.map((accelerator) => ({
        accelerator,
        label: formatShortcutLabel(accelerator, platform),
      })),
    };
  };

  const emit = () => {
    try {
      onStatusChange(status());
    } catch {
      // ignore listener errors
    }
  };

  const apply = (nextInput) => {
    if (disposed) {
      return { ok: false, conflict: false, error: "Quick Chat is shutting down.", status: status() };
    }
    let next;
    try {
      next = quickChatField(nextInput, config);
    } catch (err) {
      error = err?.message || "That shortcut couldn't be saved.";
      conflict = false;
      emit();
      return { ok: false, conflict: false, error, status: status() };
    }

    if (!next.enabled) {
      if (registeredShortcut) {
        unregisterSafe(registeredShortcut);
        registeredShortcut = null;
      }
      config = next;
      conflict = false;
      error = null;
      emit();
      return { ok: true, conflict: false, error: null, status: status() };
    }

    if (!globalShortcut || typeof globalShortcut.register !== "function") {
      config = next;
      conflict = false;
      error = "Global shortcuts aren't available in this environment.";
      emit();
      return { ok: false, conflict: false, error, status: status() };
    }

    // Already bound to the exact requested shortcut and still live in the OS.
    if (registeredShortcut === next.shortcut && isRegistered(registeredShortcut)) {
      config = next;
      conflict = false;
      error = null;
      emit();
      return { ok: true, conflict: false, error: null, status: status() };
    }

    // Register the new shortcut BEFORE releasing the prior valid binding so a conflict never drops it.
    let registered = false;
    let registerError = null;
    try {
      registered = !!globalShortcut.register(next.shortcut, () => {
        if (!disposed) onTrigger();
      });
    } catch (err) {
      registerError = err;
      registered = false;
    }

    if (!registered) {
      const requestedLabel = formatShortcutLabel(next.shortcut, platform);
      const priorLabel = registeredShortcut ? formatShortcutLabel(registeredShortcut, platform) : null;
      conflict = true;
      error = priorLabel
        ? `Could not register ${requestedLabel}. Another app or system shortcut may already be using it. Keeping ${priorLabel} active.`
        : `Could not register ${requestedLabel}. Another app or system shortcut may already be using it.`;
      if (registerError) {
        log(`quick-chat register threw for ${next.shortcut}: ${registerError?.message || registerError}`);
      }
      // If no prior binding was active (e.g. startup conflict), keep config reflecting the desired state
      // so Settings shows what conflicted. If a prior valid binding IS active, preserve it cleanly!
      if (!registeredShortcut) {
        config = next;
      }
      emit();
      return { ok: false, conflict: true, error, status: status() };
    }

    const previous = registeredShortcut;
    registeredShortcut = next.shortcut;
    if (previous && previous !== next.shortcut) {
      unregisterSafe(previous);
    }
    config = next;
    conflict = false;
    error = null;
    emit();
    return { ok: true, conflict: false, error: null, status: status() };
  };

  const dispose = () => {
    disposed = true;
    if (registeredShortcut) {
      unregisterSafe(registeredShortcut);
      registeredShortcut = null;
    }
    conflict = false;
    error = null;
  };

  return {
    apply,
    status,
    dispose,
    get config() {
      return { ...config };
    },
    get registeredShortcut() {
      return registeredShortcut;
    },
  };
}
