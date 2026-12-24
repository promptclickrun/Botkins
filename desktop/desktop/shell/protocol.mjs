// The pages the app serves to its own windows (botkins-app://…), and the rules about what a page
// may load or ask for. All of it is what desktop/desktop/main.mjs did before, with the same
// strictness: the difference is that a bot's view, an MCP App's view and a file of a chat are now
// asked of the host (`window.frame`, `window.view`, `window.reaches`, `window.file`,
// `window.filePart`) instead of read from the workspace in this process.
//
// Nothing of Electron is imported: the rules are functions of what they are given.
import { VIEW_GUARD, guardedPage, unshadow } from "../view-guard.mjs";
import { FRAME_CSP, guardedFramePage } from "../frames.mjs";

const GUARDED = "<!doctype html><script>" + VIEW_GUARD;
const UUID = "[0-9a-f-]{36}";
const FRAME_HOST = new RegExp(`^frame-(${UUID})$`);
const VIEW_HOST = new RegExp(`^mcpview-(${UUID})$`);
const NO_STORE = { "cache-control": "no-store", "x-content-type-options": "nosniff", "x-dns-prefetch-control": "off", "referrer-policy": "no-referrer" };
const NOT_FOUND = () => new Response("Not found", { status: 404 });

/** The id in the address of a custom view's frame, or null. */
export function frameIdOf(address, scheme) {
  try {
    const url = new URL(address);
    return url.protocol === scheme + ":" ? (FRAME_HOST.exec(url.hostname)?.[1] ?? null) : null;
  } catch {
    return null;
  }
}

/** The id in the address of an MCP App's view, or null. */
export function viewIdOf(address, scheme) {
  try {
    const url = new URL(address);
    return url.protocol === scheme + ":" ? (VIEW_HOST.exec(url.hostname)?.[1] ?? null) : null;
  } catch {
    return null;
  }
}

/** Only a packaged editor, an HTML block or an MCP App may appear in these frames. */
export const isViewAddress = (address, scheme) =>
  address === scheme + "://pdf-editor/" || address.startsWith(scheme + "://frame-") || address.startsWith(scheme + "://mcpview-");

const guarded = (html) => (html.startsWith(GUARDED) ? html : guardedPage(unshadow(html)));
const guardedFrame = (html) => (html.startsWith(GUARDED) ? html : guardedFramePage(html, null));

/**
 * The handler of `botkins-app://`.
 * @param options.scheme       "botkins-app".
 * @param options.host         { frame(id), view(id) }: ask the host; each rejects when it has no such page.
 * @param options.media        ArtifactMedia (desktop/artifact-media.mjs).
 * @param options.filePages    FilePages (desktop/frames.mjs): HTML files the window shows rendered.
 * @param options.pdfEditor    () → the packaged editor's page, as bytes.
 * @param options.viewOpened   (id) → void. A view's page was served: what is held about its reach starts again.
 */
export function appProtocol({ scheme, host, media, filePages, pdfEditor, viewOpened = () => {} }) {
  return async (request) => {
    const url = new URL(request.url);
    if (url.hostname.startsWith("media-")) return media.response(request);
    if (url.href === scheme + "://pdf-editor/") {
      return new Response(await pdfEditor(), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "sandbox allow-scripts",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
        },
      });
    }
    const onlyHome = url.pathname === "/" || url.pathname === "/index.html";
    // An MCP App's view, with the policy made from what its server declared.
    const view = VIEW_HOST.exec(url.hostname)?.[1];
    if (view) {
      try {
        if (!onlyHome) throw new Error("Not found");
        const page = await host.view(view);
        viewOpened(view);
        return new Response(guarded(String(page.html)), { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": String(page.csp), ...NO_STORE } });
      } catch {
        return NOT_FOUND();
      }
    }
    // A bot's view, or an HTML file of a chat shown rendered.
    const id = FRAME_HOST.exec(url.hostname)?.[1];
    try {
      if (!id || !onlyHome) throw new Error("Not found");
      // Whatever the host says, a frame is shown under a frame's own rules: only an MCP App's view has rules of its server's making.
      const html = filePages.has(id) ? filePages.page(id) : guardedFrame(String((await host.frame(id)).html));
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": FRAME_CSP, ...NO_STORE } });
    } catch {
      return NOT_FOUND();
    }
  };
}

/**
 * What the network filter does with a request (`session.webRequest.onBeforeRequest`). Calls
 * `callback({ cancel })` once, now or when the host has said whether a view may reach an address.
 * @param options.scheme      "botkins-app".
 * @param options.reaches     async (viewId, url) → boolean: asks the host. Never allowed on a failure.
 */
export function requestFilter({ scheme, reaches }) {
  const known = new Map();
  const remembered = (view, url) => known.get(view + " " + url);
  const remember = (view, url, answer) => {
    if (known.size >= 500) known.delete(known.keys().next().value);
    known.set(view + " " + url, answer);
  };
  const filter = (details, callback) => {
    // Check every subframe request, whoever asks.
    if (details.resourceType === "subFrame" && !isViewAddress(details.url, scheme)) return callback({ cancel: true });
    const from = details.frame?.url ?? "";
    const own = from.split("/").slice(0, 3).join("/") + "/";
    // An MCP App's view reaches itself, inline data, and the https origins its server declared.
    const view = viewIdOf(from, scheme);
    if (view) {
      if (details.url.startsWith(own) || /^(data|blob):/i.test(details.url)) return callback({ cancel: false });
      const before = remembered(view, details.url);
      if (before !== undefined) return callback({ cancel: !before });
      Promise.resolve()
        .then(() => reaches(view, details.url))
        .then((answer) => answer === true, () => false)
        .then((answer) => {
          remember(view, details.url, answer);
          callback({ cancel: !answer });
        });
      return;
    }
    // Belt and braces with the frame's own rules: it loads itself and inline data, nothing else.
    if (from.startsWith(scheme + "://")) return callback({ cancel: !(details.url.startsWith(own) || /^(data|blob):/i.test(details.url)) });
    callback({});
  };
  /** A view's page was served again: its declared origins may have changed. */
  filter.forget = (view) => {
    for (const key of [...known.keys()]) if (key.startsWith(view + " ")) known.delete(key);
  };
  return filter;
}

/**
 * The microphone is for the app's own main page (dictation and Live Voice) and the dictation
 * capture window, and only for sound: no camera, and never for a frame or a guest webview.
 * @param options.ownAudioPage (contents, url) → boolean.
 */
export function permissionHandlers({ ownAudioPage }) {
  return {
    request(contents, permission, callback, details) {
      // Nothing in this window asks where the computer is.
      if (permission === "geolocation") return callback(false);
      if (permission !== "media") return callback(true);
      const kinds = details?.mediaTypes ?? [];
      callback(ownAudioPage(contents, details?.requestingUrl) && details?.isMainFrame !== false && kinds.length > 0 && kinds.every((kind) => kind === "audio"));
    },
    check(contents, permission, _origin, details) {
      if (permission === "geolocation") return false;
      if (permission !== "media") return true;
      return !!contents && ownAudioPage(contents, details?.requestingUrl ?? contents.getURL()) && details?.isMainFrame !== false && details?.mediaType !== "video";
    },
  };
}
