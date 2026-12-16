// Non-CUA local screen capture and input transport for live computer use.
// Uses the host screenAdapter from a ComputerUse instance and Link's platform input injectors
// (macOS osascript, Windows PowerShell/user32, Linux X11 xdotool) without invoking cua-driver.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { cleanEvents, injectorFor, MAX_EXPANDED, NEED_ACCESSIBILITY } from "./link/input.mjs";
import { jpegSize } from "./link/screen.mjs";
import { Failure, searchDirs } from "./link/tools.mjs";

const NEED_RECORDING = "Allow screen recording for this app in System Settings › Privacy & Security.";
const NO_DISPLAY = "Viewing the screen isn't available on this computer.";
const CLOSED_ERROR = "Computer display is closed.";
const SUPPORTED_PLATFORMS = new Set(["darwin", "win32", "linux"]);
const X11_DISPLAY_RE = /^[\w.-]*:\d+(\.\d+)?$/;
const NUMERIC_DISPLAY_ID_RE = /^[1-9]\d?$/;
const DEFAULT_MAX_WIDTH = 1280;
const DEFAULT_QUALITY = 60;
const MAX_JPEG_BYTES = 3 * 1024 * 1024;

const clamp = (value, low, high, fallback) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(high, Math.max(low, Math.round(value))) : fallback;

function assertSignal(signal) {
  if (signal === undefined || signal === null) return null;
  if (typeof signal !== "object" || typeof signal.aborted !== "boolean" || typeof signal.addEventListener !== "function") {
    throw new TypeError("signal must be an AbortSignal.");
  }
  return signal;
}

function abortReason(signal) {
  return signal.reason !== undefined ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (typeof signal.throwIfAborted === "function") signal.throwIfAborted();
  throw abortReason(signal);
}

function combineSignals(sessionSignal, callSignal) {
  throwIfAborted(callSignal);
  throwIfAborted(sessionSignal);
  return callSignal ? AbortSignal.any([sessionSignal, callSignal]) : sessionSignal;
}

/** Resolves or rejects with `promise`, or rejects immediately if `signal` aborts first. */
function raceAbort(promise, signal) {
  throwIfAborted(signal);
  const task = Promise.resolve(promise);
  if (!signal) return task;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    task.then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

function resolveScreenAdapter(computer) {
  if (!computer || typeof computer !== "object") throw new Failure(NO_DISPLAY);
  const adapter = typeof computer.screenAdapter === "function" ? computer.screenAdapter() : computer.screenAdapter;
  if (!adapter || typeof adapter !== "object" || typeof adapter.displays !== "function" || typeof adapter.capture !== "function") {
    throw new Failure(NO_DISPLAY);
  }
  return adapter;
}

function resolveToolDirs(platform, env, dirs) {
  if (Array.isArray(dirs)) return dirs;
  const base = searchDirs();
  const extra = [];
  if (platform === "linux") {
    const home = (typeof env?.HOME === "string" && env.HOME) || homedir();
    const managedBin = join(home, ".local", "share", "botkins-desktop-tools", "bin");
    if (existsSync(managedBin)) extra.push(managedBin);
  }
  if (env && env !== process.env && typeof env.PATH === "string" && env.PATH) {
    extra.push(...env.PATH.split(delimiter).filter(Boolean));
  }
  return extra.length ? [...new Set([...extra, ...base])] : base;
}

function isWaylandSession(env) {
  if (!env || typeof env !== "object") return false;
  const sessionType = String(env.XDG_SESSION_TYPE ?? "").trim().toLowerCase();
  if (sessionType === "wayland") return true;
  return !sessionType && Boolean(env.WAYLAND_DISPLAY) && !env.DISPLAY;
}

function resolveInjector({ platform, env, explicitEnv, dirs, customInject }) {
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new Failure("Controlling the screen isn't available on this system yet.");
  }
  if (platform === "linux") {
    const sessionEnv = customInject ? (explicitEnv && explicitEnv !== process.env ? explicitEnv : null) : env;
    if (isWaylandSession(sessionEnv)) {
      throw new Failure("Controlling the screen needs an X11 session. It doesn't work on Wayland yet.");
    }
  }
  if (typeof customInject === "function") return customInject;

  const { inject, problem } = injectorFor(platform, dirs);
  if (problem || typeof inject !== "function") {
    throw new Failure(problem ?? "Controlling the screen isn't available on this system yet.");
  }
  if (platform === "linux") {
    const displayVar = String(env?.DISPLAY ?? "");
    if (!X11_DISPLAY_RE.test(displayVar)) {
      throw new Failure("No X11 display (DISPLAY) is available for screen control.");
    }
    // Link's linuxInjector reads DISPLAY and XAUTHORITY from process.env directly.
    // Refuse mismatched env values so input can never be sent to another X display.
    if (displayVar !== (process.env.DISPLAY ?? "") || String(env?.XAUTHORITY ?? "") !== (process.env.XAUTHORITY ?? "")) {
      throw new Failure("Linux screen control requires DISPLAY and XAUTHORITY to match the process environment.");
    }
  }
  return inject;
}

async function checkPermissions(adapter, { screenRecording = false, accessibility = false }, signal) {
  throwIfAborted(signal);
  let rec;
  let acc;
  if (typeof adapter.granted === "function") {
    const granted = adapter.granted();
    if (!granted || typeof granted !== "object") {
      throw new Failure("Screen permissions could not be verified.");
    }
    if (typeof granted.screenRecording === "boolean") rec = granted.screenRecording;
    if (typeof granted.accessibility === "boolean") acc = granted.accessibility;
  }
  if (typeof adapter.permissions === "function") {
    const perms = await raceAbort(adapter.permissions(), signal);
    throwIfAborted(signal);
    if (!perms || typeof perms !== "object") {
      throw new Failure("Screen permissions could not be verified.");
    }
    if (typeof perms.screenRecording === "boolean") rec = rec === false ? false : perms.screenRecording;
    if (typeof perms.accessibility === "boolean") acc = acc === false ? false : perms.accessibility;
  }
  if (screenRecording && rec === false) throw new Failure(NEED_RECORDING);
  if (accessibility && acc === false) throw new Failure(NEED_ACCESSIBILITY);
}

function parseRequestedDisplay(display) {
  if (display === undefined || display === null) return null;
  if (typeof display === "string") {
    const trimmed = display.trim();
    if (!trimmed) throw new Failure("That display isn't available.");
    return trimmed;
  }
  if (typeof display === "number" && Number.isInteger(display) && display > 0) {
    return String(display);
  }
  throw new Failure("That display isn't available.");
}

function hasValidSize(entry) {
  return (
    typeof entry.width === "number" && Number.isFinite(entry.width) && entry.width > 0 &&
    typeof entry.height === "number" && Number.isFinite(entry.height) && entry.height > 0
  );
}

function normalizeDisplay(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = raw.id === undefined || raw.id === null ? "" : String(raw.id).trim();
  if (!id) return null;
  const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : undefined;
  return {
    id,
    ...(label !== undefined && { label }),
    width: typeof raw.width === "number" && Number.isFinite(raw.width) ? raw.width : 0,
    height: typeof raw.height === "number" && Number.isFinite(raw.height) ? raw.height : 0,
    primary: raw.primary === true,
  };
}

async function listDisplays(adapter, signal) {
  throwIfAborted(signal);
  const raw = await raceAbort(adapter.displays(), signal);
  throwIfAborted(signal);
  if (!Array.isArray(raw)) throw new Failure("The computer's displays couldn't be read.");
  const displays = [];
  const seen = new Set();
  for (const item of raw) {
    const entry = normalizeDisplay(item);
    if (!entry) continue;
    if (seen.has(entry.id)) throw new Failure("The computer's display list is inconsistent.");
    seen.add(entry.id);
    displays.push(entry);
  }
  return displays;
}

function readInputBounds(adapter, platform, display, displays) {
  if (platform !== "linux") return null;
  if (typeof adapter.inputBounds === "function") {
    const raw = adapter.inputBounds(display.id);
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof raw.x !== "number" || !Number.isFinite(raw.x) ||
      typeof raw.y !== "number" || !Number.isFinite(raw.y) ||
      typeof raw.width !== "number" || !Number.isFinite(raw.width) || raw.width <= 0 ||
      typeof raw.height !== "number" || !Number.isFinite(raw.height) || raw.height <= 0
    ) {
      throw new Failure("The coordinates for that display are unavailable.");
    }
    return { x: raw.x, y: raw.y, width: raw.width, height: raw.height };
  }
  // Managed/headless X11 (x11Screen) exposes one display without inputBounds;
  // Link's linuxInjector requires explicit bounds when multiple monitors exist.
  if (displays.length !== 1) {
    throw new Failure("The selected X11 monitor could not be located.");
  }
  return null;
}

function checkMultiDisplayNumericId(platform, customInject, display, displays) {
  if (customInject || (platform !== "darwin" && platform !== "win32") || displays.length <= 1) return;
  if (!NUMERIC_DISPLAY_ID_RE.test(display.id)) {
    throw new Failure("That display ID is not supported by the input injector.");
  }
}

async function verifyDisplay(adapter, platform, opened, signal) {
  const displays = await listDisplays(adapter, signal);
  const current = displays.find((d) => d.id === opened.id);
  if (!current) throw new Failure(`Display "${opened.id}" is no longer available.`);
  if (!hasValidSize(current)) throw new Failure(`Display "${opened.id}" has invalid dimensions.`);
  if (current.width !== opened.width || current.height !== opened.height) {
    throw new Failure(
      `Display "${opened.id}" dimensions changed (${opened.width}x${opened.height} -> ${current.width}x${current.height}). Reopen the display.`,
    );
  }
  if (current.primary !== opened.primary || current.label !== opened.label) {
    throw new Failure(`Display "${opened.id}" changed. Reopen the display.`);
  }
  if (!opened.primary && displays.length !== opened.displayCount) {
    throw new Failure(`Display topology changed while using display "${opened.id}". Reopen the display.`);
  }
  const bounds = readInputBounds(adapter, platform, current, displays);
  if (opened.bounds) {
    if (
      !bounds ||
      bounds.x !== opened.bounds.x ||
      bounds.y !== opened.bounds.y ||
      bounds.width !== opened.bounds.width ||
      bounds.height !== opened.bounds.height
    ) {
      throw new Failure(`Display "${opened.id}" input bounds changed. Reopen the display.`);
    }
  } else if (bounds) {
    throw new Failure(`Display "${opened.id}" input bounds changed. Reopen the display.`);
  }
  return { current, displays, bounds };
}

/** Applies the live pointer-button state to already cleaned Link events so drags across batches stay tagged. */
function applyPressed(events, initialPressed) {
  let nextPressed = initialPressed;
  const out = events.map((event) => {
    if (event.type === "move") {
      return nextPressed ? { type: "move", x: event.x, y: event.y, drag: true } : { type: "move", x: event.x, y: event.y };
    }
    if (event.type === "down") nextPressed = true;
    else if (event.type === "up" || event.type === "click" || event.type === "doubleClick" || event.type === "rightClick") {
      nextPressed = false;
    }
    return event;
  });
  return { events: out, pressed: nextPressed };
}

/**
 * Opens a non-CUA local screen transport bound to one display from `computer.screenAdapter()`.
 * Validates display geometry, permissions and the Link input injector at open time, and rechecks
 * them before every capture and input send so stale coordinates or revoked access never reach the OS.
 */
export async function openComputerDisplay(computer, options) {
  const { display, signal, maxWidth = DEFAULT_MAX_WIDTH, quality = DEFAULT_QUALITY, dirs, inject: customInject } =
    options && typeof options === "object" ? options : {};
  const openSignal = assertSignal(signal);
  throwIfAborted(openSignal);

  const requestedId = parseRequestedDisplay(display);
  const captureMaxWidth = clamp(maxWidth, 320, 1920, DEFAULT_MAX_WIDTH);
  const captureQuality = clamp(quality, 25, 90, DEFAULT_QUALITY);

  const adapter = resolveScreenAdapter(computer);
  const platform = typeof computer.platform === "string" ? computer.platform : process.platform;
  const explicitEnv = computer.env && typeof computer.env === "object" ? computer.env : null;
  const env = explicitEnv ?? process.env;
  const resolvedDirs = resolveToolDirs(platform, env, dirs);

  const displays = await listDisplays(adapter, openSignal);
  if (!displays.length) throw new Failure("No display was found.");
  const picked = requestedId === null
    ? (displays.find((d) => d.primary) ?? displays[0])
    : displays.find((d) => d.id === requestedId);
  if (!picked) throw new Failure("That display isn't available.");
  if (!hasValidSize(picked)) throw new Failure(`Display "${picked.id}" has invalid dimensions.`);

  await checkPermissions(adapter, { screenRecording: true, accessibility: true }, openSignal);
  resolveInjector({ platform, env, explicitEnv, dirs: resolvedDirs, customInject });
  checkMultiDisplayNumericId(platform, customInject, picked, displays);
  const bounds = readInputBounds(adapter, platform, picked, displays);
  throwIfAborted(openSignal);

  const opened = Object.freeze({
    id: picked.id,
    width: picked.width,
    height: picked.height,
    primary: picked.primary,
    label: picked.label,
    displayCount: displays.length,
    bounds: bounds ? Object.freeze({ ...bounds }) : null,
  });
  if (typeof adapter.permissions === "function") {
    await verifyDisplay(adapter, platform, opened, openSignal);
  }
  throwIfAborted(openSignal);

  const session = new AbortController();
  let closed = false;
  let pressed = false;
  let sendQueue = Promise.resolve();

  const closeWith = (reason) => {
    if (closed) return;
    closed = true;
    openSignal?.removeEventListener("abort", onOpenAbort);
    session.abort(reason);
  };
  const onOpenAbort = () => closeWith(abortReason(openSignal));
  openSignal?.addEventListener("abort", onOpenAbort, { once: true });

  const close = () => {
    closeWith(new Failure(CLOSED_ERROR));
    // Aborting an OS injector only stops the wait. Hand control to the person
    // after any already-submitted batch has actually settled.
    return sendQueue;
  };

  async function capture(callSignal) {
    const sig = assertSignal(callSignal);
    const active = combineSignals(session.signal, sig);
    const currentAdapter = resolveScreenAdapter(computer);
    await checkPermissions(currentAdapter, { screenRecording: true }, active);
    await verifyDisplay(currentAdapter, platform, opened, active);
    throwIfAborted(active);

    const shot = await raceAbort(
      currentAdapter.capture({ display: opened.id, maxWidth: captureMaxWidth, quality: captureQuality }),
      active,
    );
    throwIfAborted(active);
    await verifyDisplay(resolveScreenAdapter(computer), platform, opened, active);
    throwIfAborted(active);

    const rawJpeg = shot?.jpeg;
    const jpeg = Buffer.isBuffer(rawJpeg)
      ? rawJpeg
      : rawJpeg instanceof Uint8Array
        ? Buffer.from(rawJpeg)
        : null;
    if (!jpeg || jpeg.length <= 2 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
      throw new Failure("The screen couldn't be captured.");
    }
    if (jpeg.length > MAX_JPEG_BYTES) {
      throw new Failure("The screen's picture is too large.");
    }
    const headerSize = jpegSize(jpeg);
    const width = typeof shot.width === "number" && Number.isFinite(shot.width) && shot.width > 0
      ? Math.round(shot.width)
      : (headerSize?.width ?? 0);
    const height = typeof shot.height === "number" && Number.isFinite(shot.height) && shot.height > 0
      ? Math.round(shot.height)
      : (headerSize?.height ?? 0);
    if (!(width > 0 && height > 0)) {
      throw new Failure("Screen capture returned invalid frame dimensions.");
    }
    return { jpeg, width, height };
  }

  async function send(events, callSignal, validate) {
    const sig = assertSignal(callSignal);
    const active = combineSignals(session.signal, sig);
    const preview = cleanEvents(events, false);
    if (preview.events.length > MAX_EXPANDED) {
      throw new Failure("Too much to type at once.");
    }

    const previous = sendQueue;
    let releaseTurn;
    const currentTurn = new Promise((resolve) => {
      releaseTurn = resolve;
    });
    sendQueue = previous.then(() => currentTurn);

    try {
      await raceAbort(previous, active);
    } catch (error) {
      releaseTurn();
      throw error;
    }

    let settled = null;
    try {
      throwIfAborted(active);
      const currentAdapter = resolveScreenAdapter(computer);
      const inject = resolveInjector({ platform, env, explicitEnv, dirs: resolvedDirs, customInject });
      await checkPermissions(currentAdapter, { accessibility: true }, active);
      const { current, displays: currentDisplays, bounds: currentBounds } = await verifyDisplay(
        currentAdapter,
        platform,
        opened,
        active,
      );
      checkMultiDisplayNumericId(platform, customInject, current, currentDisplays);
      throwIfAborted(active);

      const batch = applyPressed(preview.events, pressed);
      if (!batch.events.length) return;

      throwIfAborted(active);
      validate?.();
      const injection = Promise.resolve(
        inject({
          display: current,
          displays: currentDisplays,
          ...(currentBounds && { bounds: currentBounds }),
          events: batch.events,
        }),
      );
      settled = injection.then(
        () => {
          pressed = batch.pressed;
        },
        () => {},
      );
      await raceAbort(injection, active);
      await settled;
      throwIfAborted(active);
    } finally {
      if (settled) {
        settled.then(releaseTurn, releaseTurn);
      } else {
        releaseTurn();
      }
    }
  }

  return Object.freeze({
    id: opened.id,
    width: opened.width,
    height: opened.height,
    capture,
    send,
    close,
  });
}
