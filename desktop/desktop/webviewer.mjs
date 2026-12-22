// The side pane's website viewer (docs/SIDE_PANE.md): a guest page inside the app's window
// (Electron's <webview>), for a website a bot showed with side_pane_web or the person went on to
// from there. The guest is somebody else's page, so it gets nothing of the app:
//
//   - its own storage, kept in memory and gone when the app quits (VIEWER_PARTITION);
//   - no preload, no Node, a sandbox, and no say over its own settings: whatever the page that
//     embeds it asked for is overwritten here, in the main process;
//   - http and https only, never an address literal on the local network, no sign-in in the address;
//   - no new windows (a link that wants one opens in the same viewer), no downloads, and no
//     permission of any kind (camera, microphone, location, notifications, clipboard, devices).
//
// Nothing else in the app may be a guest: an attach that isn't the viewer's is refused.
import { localNetworkLiteral } from "./linkpreview.mjs";
import { SECURE_WORLD_NAME, secureFillIsolatedFn } from "./browser/secure-fill-dom.mjs";

/** The viewer's storage. No "persist:" in the name, so Electron keeps it in memory only. */
export const VIEWER_PARTITION = "side-pane-web";

/** True for an address the viewer may load. */
export function viewable(address) {
  try {
    const url = new URL(String(address));
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && !localNetworkLiteral(url.hostname);
  } catch {
    return false;
  }
}

/** For the window's "will-attach-webview": lets the viewer's guest in, with settings set here, and nothing else. */
export function attachViewer(event, preferences, params) {
  if (params?.partition !== VIEWER_PARTITION || !viewable(params?.src)) return void event.preventDefault();
  for (const key of ["preload", "preloadURL"]) delete preferences[key];
  for (const key of ["preload", "allowpopups", "webpreferences", "nodeintegration", "nodeintegrationinsubframes", "disablewebsecurity", "enableblinkfeatures", "disableblinkfeatures", "plugins"]) delete params[key];
  Object.assign(preferences, {
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    plugins: false,
    experimentalFeatures: false,
  });
}

const guestOriginPins = new WeakMap();
const pinnedGuestIds = new Map();

/** True only for an HTTPS URL (or loopback HTTP when explicitly opted in for local tests) matching expectedOrigin with no embedded credentials. */
export function isApprovedHttpsUrl(address, expectedOrigin, { allowLocalHttp = false } = {}) {
  try {
    const url = new URL(String(address));
    if (url.username || url.password) return false;
    const isHttps = url.protocol === "https:";
    const isLocalHttp = allowLocalHttp && url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
    if (!isHttps && !isLocalHttp) return false;
    return typeof expectedOrigin === "string" && expectedOrigin.length > 0 && url.origin === expectedOrigin;
  } catch {
    return false;
  }
}

/** True when address is an HTTPS URL with no embedded credentials on expectedOrigin or its exact www/apex sibling (for example www.linkedin.com and linkedin.com). */
export function isWwwSiblingHttpsUrl(address, expectedOrigin) {
  try {
    const url = new URL(String(address));
    const expected = new URL(String(expectedOrigin));
    if (url.protocol !== "https:" || expected.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    if ((url.port || "") !== (expected.port || "")) return false;
    const hostA = url.hostname.toLowerCase();
    const hostB = expected.hostname.toLowerCase();
    if (hostA === hostB) return true;
    const stripWww = (host) => (host.startsWith("www.") && host.slice(4).includes(".") ? host.slice(4) : host);
    return stripWww(hostA) === stripWww(hostB);
  } catch {
    return false;
  }
}

export function pinGuestOrigin(guest, origin) {
  if (!guest || !origin) return;
  guestOriginPins.set(guest, { origin });
  if (typeof guest.id === "number") pinnedGuestIds.set(guest.id, origin);
}

export function clearGuestOriginPin(guest) {
  if (!guest) return;
  guestOriginPins.delete(guest);
  if (typeof guest.id === "number") pinnedGuestIds.delete(guest.id);
}

/** For the window's "did-attach-webview": the guest stays on the web, in its own view. */
export function guardGuest(guest) {
  const allowedByPin = (url) => {
    const pin = guestOriginPins.get(guest);
    return !pin || isApprovedHttpsUrl(url, pin.origin);
  };
  guest.setWindowOpenHandler(({ url }) => {
    // A link that asks for a new window is followed in the viewer itself, unless origin-pinned off-origin.
    if (viewable(url) && allowedByPin(url)) guest.loadURL(url).catch(() => {});
    return { action: "deny" };
  });
  const stop = (event, url) => {
    const target = event?.url ?? url;
    if (!viewable(target) || !allowedByPin(target)) event.preventDefault();
  };
  guest.on("will-navigate", stop);
  guest.on("will-redirect", stop);
  guest.once?.("destroyed", () => clearGuestOriginPin(guest));
  guest.setWebRTCIPHandlingPolicy?.("disable_non_proxied_udp");
}

/** Once, for the viewer's storage (session.fromPartition(VIEWER_PARTITION)): no permission and no download, ever. */
export function guardViewerSession(session) {
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
  session.setDevicePermissionHandler?.(() => false);
  session.on("will-download", (event) => event.preventDefault());
  session.webRequest?.onBeforeRequest?.((details, callback) => {
    const origin = typeof details?.webContentsId === "number" ? pinnedGuestIds.get(details.webContentsId) : undefined;
    if (origin && !isApprovedHttpsUrl(details.url, origin)) {
      return callback({ cancel: true });
    }
    callback({});
  });
}

/** Runs only our fixed function in the current main document, outside the website’s JS world. */
export async function callInPage(send, fn, args, signal) {
  const { frameTree } = await send("Page.getFrameTree");
  const { executionContextId } = await send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id, worldName: SECURE_WORLD_NAME,
  });
  signal?.throwIfAborted();
  const { result, exceptionDetails } = await send("Runtime.callFunctionOn", {
    executionContextId, functionDeclaration: fn.toString(), returnByValue: true,
    arguments: args.map(value => ({ value })),
  });
  if (exceptionDetails) throw new Error("The requested fields are unavailable.");
  return result?.value;
}

export async function inspectForm(send) {
  const res = await callInPage(send, secureFillIsolatedFn, [{ action: "inspect", requireVisible: true }]);
  if (!res || res.ok === false) return false;
  return {
    url: res.url,
    fields: res.fields,
    ...(Array.isArray(res.buttons) && res.buttons.length ? { buttons: res.buttons } : {}),
  };
}

export async function bindForm(send, url) {
  let expectedOrigin = "";
  let expectedPath = "/";
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password) {
      expectedOrigin = parsed.origin;
      expectedPath = parsed.pathname || "/";
    }
  } catch {}
  if (!expectedOrigin) return false;
  const res = await callInPage(send, secureFillIsolatedFn, [{
    action: "bind",
    expectedOrigin,
    requireVisible: true,
  }]);
  if (!res) return false;
  if (res.ok === false) {
    if (res.reason === "origin_mismatch") {
      let currentUrl = res.liveOrigin || "";
      try {
        const live = new URL(String(res.liveUrl || ""));
        currentUrl = live.origin + live.pathname;
      } catch {}
      return { ok: false, reason: "url_mismatch", currentUrl };
    }
    return false;
  }
  if (expectedPath !== "/") {
    let livePath = "/";
    try {
      livePath = new URL(String(res.url)).pathname || "/";
    } catch {
      return false;
    }
    if (livePath.replace(/\/+$/, "") !== expectedPath.replace(/\/+$/, "")) {
      return { ok: false, reason: "url_mismatch", currentUrl: `${res.origin}${livePath}` };
    }
  }
  return { url: res.url, origin: res.origin, token: res.token };
}

const STATIC_SUBRESOURCE_TYPES = new Set([
  "Stylesheet",
  "Image",
  "Media",
  "Font",
  "Script",
  "Manifest",
  "TextTrack",
  "Preflight",
]);
const SAFE_SUBRESOURCE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function isHttpsWithoutCredentials(address) {
  try {
    const url = new URL(String(address));
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function extractSecretNeedles(values) {
  if (!values || typeof values !== "object") return [];
  const needles = new Set();
  for (const [key, raw] of Object.entries(values)) {
    if (typeof raw !== "string") continue;
    const minLen = /pass|secret|token|pin|cvv|code|otp/i.test(key) ? 4 : 6;
    if (raw.length < minLen) continue;
    needles.add(raw);
    const encoded = encodeURIComponent(raw);
    if (encoded.length >= minLen) needles.add(encoded);
    const b64 = Buffer.from(raw, "utf8").toString("base64");
    if (b64.length >= 6) {
      needles.add(b64);
      const b64Unpadded = b64.replace(/=+$/, "");
      if (b64Unpadded.length >= 6) needles.add(b64Unpadded);
    }
  }
  return [...needles];
}

function carriesSecret(text, needles) {
  if (!text || !needles.length) return false;
  for (const needle of needles) {
    if (text.includes(needle)) return true;
  }
  return false;
}

/**
 * Installs a CDP Fetch browser-boundary guard that blocks cross-origin credential submission
 * and exfiltration while allowing benign HTTPS static subresources and auto-detaching once
 * the main frame navigates cleanly away from the sign-in document.
 */
export async function attachOriginBoundaryGuard(send, subscribe, expectedOrigin, options = {}) {
  const {
    secrets = [],
    detachOnNavigation = true,
    onDetach = null,
  } = options;
  let blocked = null;
  let onBlocked = null;
  let onDetached = null;
  let detached = false;
  let maxTimer = null;
  let detachPromise = null;
  const detachCallbacks = new Set();
  if (typeof onDetach === "function") detachCallbacks.add(onDetach);

  const detach = () => {
    if (detachPromise) return detachPromise;
    detached = true;
    if (maxTimer) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
    unsubscribe();
    onDetached?.();
    onDetached = null;
    for (const cb of detachCallbacks) {
      try { cb(); } catch {}
    }
    detachCallbacks.clear();
    detachPromise = Promise.resolve(send("Fetch.disable")).catch(() => {});
    return detachPromise;
  };

  const shouldAllowRequest = (params) => {
    const targetUrl = params?.request?.url || "";
    if (isApprovedHttpsUrl(targetUrl, expectedOrigin)) return true;
    if (!isHttpsWithoutCredentials(targetUrl)) return false;
    const method = String(params?.request?.method || "GET").toUpperCase();
    const hasPostData = Boolean(params?.request?.hasPostData || params?.request?.postData);
    if (!SAFE_SUBRESOURCE_METHODS.has(method) || hasPostData) return false;
    if (carriesSecret(targetUrl, secrets)) return false;
    const resourceType = String(params?.resourceType || "");
    if (STATIC_SUBRESOURCE_TYPES.has(resourceType)) return true;
    if (resourceType === "Document" && isWwwSiblingHttpsUrl(targetUrl, expectedOrigin)) return true;
    return false;
  };

  const unsubscribe = subscribe((method, params) => {
    if (detached) return;
    if (detachOnNavigation && method === "Page.frameNavigated") {
      const frame = params?.frame;
      if (frame && !frame.parentId && isWwwSiblingHttpsUrl(frame.url, expectedOrigin)) {
        void detach();
      }
      return;
    }
    if (method !== "Fetch.requestPaused") return;
    const requestId = params?.requestId;
    const targetUrl = params?.request?.url || "";
    if (!requestId) return;
    if (shouldAllowRequest(params)) {
      void send("Fetch.continueRequest", { requestId }).catch(() => {});
      return;
    }
    if (!blocked) {
      blocked = { url: targetUrl, method: params?.request?.method, resourceType: params?.resourceType };
      onBlocked?.(blocked);
    }
    void send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
  });
  try {
    if (detachOnNavigation) {
      await Promise.resolve(send("Page.enable")).catch(() => {});
    }
    await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  } catch (error) {
    detached = true;
    unsubscribe();
    throw error;
  }
  return {
    get blocked() { return blocked; },
    get active() { return !detached; },
    onDetach(cb) {
      if (typeof cb !== "function") return;
      if (detached) {
        try { cb(); } catch {}
        return;
      }
      detachCallbacks.add(cb);
    },
    armTimeout(ms) {
      if (detached || !Number.isFinite(ms) || ms <= 0) return;
      if (maxTimer) clearTimeout(maxTimer);
      maxTimer = setTimeout(() => { void detach(); }, ms);
      maxTimer.unref?.();
    },
    waitForBlock(ms, signal) {
      if (blocked) return Promise.resolve(blocked);
      if (detached) return Promise.resolve(null);
      return new Promise((resolve) => {
        const done = (value) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          onBlocked = null;
          onDetached = null;
          resolve(value);
        };
        const onAbort = () => done(blocked);
        const timer = setTimeout(() => done(blocked), ms);
        onBlocked = (info) => done(info);
        onDetached = () => done(blocked);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    detach,
  };
}

export async function fillPageFields(send, plan, values, signal, options = {}) {
  const targetUrl = plan.document?.url ?? plan.url;
  let expectedOrigin = "";
  try {
    const parsed = new URL(String(targetUrl));
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password) expectedOrigin = parsed.origin;
  } catch {}
  if (!expectedOrigin) throw new Error("Open an HTTPS sign-in page.");

  const { subscribe, keepGuard, settleMs = 150, maxGuardMs } = options;
  if (plan.submit && typeof subscribe !== "function") {
    throw new Error("Auto-submit is disabled because browser-boundary destination enforcement is unavailable.");
  }

  let guard = null;
  if (typeof subscribe === "function") {
    guard = await attachOriginBoundaryGuard(send, subscribe, expectedOrigin, {
      secrets: extractSecretNeedles(values),
      detachOnNavigation: true,
    });
  }
  let keepActive = false;
  try {
    const action = plan.submit ? "fill_submit" : "fill";
    const fillFields = (plan.fields ?? []).map((f) => ({
      key: f.key,
      ...(f.name && { name: f.name }),
      ...(f.id && { id: f.id }),
      ...(f.selector && { selector: f.selector }),
      ...(f.kind && { kind: f.kind }),
      ...(f.source && { source: f.source }),
      ...(f.autoMap === true && { autoMap: true }),
      value: values?.[f.key],
    }));
    const filled = await callInPage(send, secureFillIsolatedFn, [{
      action,
      expectedOrigin,
      docToken: plan.document?.token ?? null,
      fields: fillFields,
      ...(plan.autoMap === true && { autoMap: true }),
      submit: plan.submit ?? null,
      requireVisible: true,
      strictAllFields: plan.autoMap !== true,
      allowFormlessSubmit: Boolean(guard),
    }], signal);
    if (!filled || filled.ok !== true) {
      const code = filled && typeof filled === "object" ? (filled.secureCode || filled.reason || "fill_failed") : "fill_failed";
      const fieldKeys = Array.isArray(filled?.availableFieldKeys) ? filled.availableFieldKeys : [];
      if (code === "destination-denied") {
        const err = new Error("Refused to deliver credentials: effective submit destination is outside the approved HTTPS origin.");
        err.secureCode = "cross_site_action";
        throw err;
      }
      if (code === "ambiguous_field") {
        const role = filled.ambiguousRole || "login";
        const err = new Error(
          fieldKeys.length
            ? `Refused auto-mapped credential fill: multiple ${role} inputs match. Specify explicit fields using one of: ${fieldKeys.join(", ")}.`
            : `Refused auto-mapped credential fill: multiple ${role} inputs match. Specify explicit fields.`,
        );
        err.secureCode = "ambiguous_field";
        err.fieldKeys = fieldKeys;
        throw err;
      }
      if (code === "no_matching_field") {
        const err = new Error(
          fieldKeys.length
            ? `Refused auto-mapped credential fill: no matching login input found. Available field keys: ${fieldKeys.join(", ")}.`
            : "Refused auto-mapped credential fill: no matching login input found.",
        );
        err.secureCode = "no_matching_field";
        err.fieldKeys = fieldKeys;
        throw err;
      }
      if (code === "password_type_mismatch") {
        const err = new Error("Refused secure fill: a password value can only be filled into a password input.");
        err.secureCode = "password_type_mismatch";
        throw err;
      }
      if (code === "type_mismatch") {
        const err = new Error("Refused secure fill: target element type does not match the requested field kind.");
        err.secureCode = "type_mismatch";
        throw err;
      }
      const err = new Error(plan.submit ? "The requested fields or submit button are unavailable." : "The requested fields are unavailable.");
      if (code && code !== "fill_failed") err.secureCode = code;
      throw err;
    }
    if (guard) {
      const blocked = await guard.waitForBlock(settleMs, signal);
      if (blocked) {
        throw new Error("Blocked credential submission outside the approved HTTPS origin at the browser boundary.");
      }
      if (keepGuard && guard.active) {
        const ttl = Number.isFinite(maxGuardMs) ? maxGuardMs : (plan.submit ? 15_000 : 120_000);
        if (ttl > 0) guard.armTimeout(ttl);
        keepGuard(guard);
        keepActive = true;
      }
    }
    return {
      filled: Array.isArray(filled.filled) ? filled.filled : [],
      missing: Array.isArray(filled.missing) ? filled.missing : [],
      ...(typeof filled.stepHint === "string" && filled.stepHint && { stepHint: filled.stepHint }),
      ...(plan.submit && {
        submitted: Boolean(filled.submitted),
        ...(filled.submitRefused && { submitRefused: filled.submitRefused }),
      }),
    };
  } finally {
    if (guard && !keepActive) await guard.detach();
  }
}

export async function fillSecurePage(guest, plan, values, signal) {
  const debuggerApi = guest.debugger;
  let expectedOrigin = "";
  try {
    const parsed = new URL(String(plan.url));
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password) expectedOrigin = parsed.origin;
  } catch {}
  if (!expectedOrigin) throw new Error("Open an HTTPS sign-in page.");
  if (guest.isDestroyed() || !isApprovedHttpsUrl(guest.getURL(), expectedOrigin) || debuggerApi.isAttached()) {
    throw new Error("Open the requested page.");
  }
  debuggerApi.attach();
  pinGuestOrigin(guest, expectedOrigin);
  const subscribe = typeof debuggerApi.on === "function"
    ? (listener) => {
        const handler = (_event, method, params) => listener(method, params);
        debuggerApi.on("message", handler);
        return () => debuggerApi.removeListener?.("message", handler);
      }
    : undefined;
  try {
    return await fillPageFields(debuggerApi.sendCommand.bind(debuggerApi), plan, values, signal, { subscribe });
  } finally {
    if (!guest.isDestroyed() && debuggerApi.isAttached()) debuggerApi.detach();
  }
}
