// A custom view (an html block): one page a bot wrote, drawn on the phone in a web view. This file
// builds the document the web view loads and reads what the page says back. No React Native
// imports, so tests/frames.test.ts runs it.
//
// The page is not trusted. It gets no network (the policy below, and the web view refuses every
// navigation), no way to reach the app except the few messages read here, and only the data its
// own bot gave it. The bridge is the same `window.botkins` the desktop app gives a page
// (desktop/desktop/frames.mjs), so a page written for the computer runs here unchanged.
import { type FrameLook, frameLook, lookStyle, schemeMeta } from "../../link-host/frame-look.mjs";
import { unshadow } from "../../link-host/unshadow.mjs";

export { type FrameLook, frameLook, unshadow };

/** What a view's page may do: run its own inline code and styles and show inline pictures. Nothing loads from anywhere. */
export const FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
].join("; ");

/**
 * Runs at the start of every frame of a view, before any of the page's code: the policy above has no
 * word for peer-to-peer connections (WebRTC), so the ways to open one are removed, here and in any
 * frame the page makes (a blank frame would otherwise have its own). iPhone injects it. Android may
 * inject a script after the page's own has run, so there `framePage` puts it in the page's head.
 */
export const FRAME_GUARD = String.raw`(() => {
  for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription", "RTCIceCandidate", "WebSocket", "EventSource", "WebTransport", "Worker", "SharedWorker"]) {
    try { Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false }); } catch (e) {}
  }
})();true;`;

/**
 * Runs first in a view's page: no frame is ever left inside it. FRAME_GUARD runs in every frame the
 * web view makes, but not in a frame whose address is code (`javascript:`): that one ran with WebRTC
 * still in it, and packets left (seen on a simulator, 2026-11-20). So each `iframe`, `frame`,
 * `object` and `embed` is taken out the moment it is put in, before anything in it can run, also
 * inside a shadow root; and the ways to make a shadow root from markup are removed. The functions
 * it uses are kept apart, so a page cannot swap them. The relay's frame for a shared space's panel
 * (relay/src/space-frame.js.txt) holds this block word for word; tests/space-page.test.ts fails
 * when the two differ.
 */
export const NESTED_FRAME_GUARD = String.raw`  (() => {
    const un = (fn) => Function.prototype.call.bind(fn);
    const getter = (proto, name) => un(Object.getOwnPropertyDescriptor(proto, name).get);
    const matches = un(Element.prototype.matches);
    const queryAll = un(Element.prototype.querySelectorAll);
    const removeNode = un(Element.prototype.remove);
    const addedOf = getter(MutationRecord.prototype, "addedNodes");
    const countOf = getter(NodeList.prototype, "length");
    const itemOf = un(NodeList.prototype.item);
    const observe = un(MutationObserver.prototype.observe);
    const Observer = MutationObserver;
    const NESTED = "iframe,frame,object,embed,portal,fencedframe";
    const drop = (node) => {
      try {
        if (matches(node, NESTED)) return removeNode(node);
        const inside = queryAll(node, NESTED);
        for (let i = countOf(inside) - 1; i >= 0; i--) removeNode(itemOf(inside, i));
      } catch (e) {
        // Not an element (text, a comment): nothing to take out.
      }
    };
    const watch = (root) =>
      observe(
        new Observer((records) => {
          for (let r = 0; r < records.length; r++) {
            const added = addedOf(records[r]);
            for (let i = countOf(added) - 1; i >= 0; i--) drop(itemOf(added, i));
          }
        }),
        root,
        { childList: true, subtree: true },
      );
    watch(document);
    // What is inside a shadow root is not seen from the document, so each one made is watched too, and
    // the ways to make one from markup are removed.
    const attach = Element.prototype.attachShadow;
    if (attach) {
      const attachTo = un(attach);
      Object.defineProperty(Element.prototype, "attachShadow", {
        value: function attachShadow(init) {
          const root = attachTo(this, init);
          watch(root);
          return root;
        },
        writable: false,
        configurable: false,
      });
    }
    for (const [owner, name] of [[Element.prototype, "setHTMLUnsafe"], [typeof ShadowRoot === "function" ? ShadowRoot.prototype : null, "setHTMLUnsafe"], [Document, "parseHTMLUnsafe"]]) {
      try { if (owner && name in owner) Object.defineProperty(owner, name, { value: undefined, configurable: false, writable: false }); } catch (e) {}
    }
    // Markup that makes a shadow root would hide what is inside it from the watch above, so that
    // attribute is unnamed in everything written here. (It is done by hand: the usual ways to search a
    // string can be swapped by a page.)
    const codeAt = un(String.prototype.charCodeAt);
    const sliceOf = un(String.prototype.slice);
    const isSpace = (c) => c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
    const wordAt = (s, i, w) => {
      if (i + w.length > s.length) return false;
      for (let j = 0; j < w.length; j++) if ((codeAt(s, i + j) | 32) !== (codeAt(w, j) | 32)) return false;
      return true;
    };
    const TAG = "<template";
    // Written markup as the parser will read it: each <template> tag's shadowroot… attribute names get
    // "data-no-" before them; scripts and text are left alone. A tag that isn't ended yet (or the start
    // of "<template" at the very end) is never handed to the parser: it is held back and read again with
    // the next write, so neither a later write nor the page's markup after the script can finish it.
    let held = "";
    const plain = (value) => {
      const s = held + value;
      let out = "";
      let from = 0;
      let cut = s.length;
      for (let k = 1; k < TAG.length && k <= s.length; k++) if (wordAt(s, s.length - k, sliceOf(TAG, 0, k))) cut = s.length - k;
      for (let at = 0; at < s.length; at++) {
        if (!wordAt(s, at, TAG)) continue;
        let i = at + TAG.length;
        if (i < s.length) {
          const c = codeAt(s, i);
          if (!isSpace(c) && c !== 47 && c !== 62) continue;
        }
        const names = [];
        let ended = false;
        while (i < s.length) {
          const c = codeAt(s, i);
          if (c === 62) {
            ended = true;
            break;
          }
          if (isSpace(c) || c === 47) {
            i++;
            continue;
          }
          const start = i;
          i++;
          while (i < s.length) {
            const d = codeAt(s, i);
            if (isSpace(d) || d === 47 || d === 62 || d === 61) break;
            i++;
          }
          names[names.length] = start;
          let j = i;
          while (j < s.length && isSpace(codeAt(s, j))) j++;
          if (j >= s.length || codeAt(s, j) !== 61) {
            i = j;
            continue;
          }
          j++;
          while (j < s.length && isSpace(codeAt(s, j))) j++;
          if (j >= s.length) {
            i = j;
            break;
          }
          const q = codeAt(s, j);
          if (q === 34 || q === 39) {
            let e = j + 1;
            while (e < s.length && codeAt(s, e) !== q) e++;
            i = e < s.length ? e + 1 : s.length;
          } else {
            while (j < s.length && !isSpace(codeAt(s, j)) && codeAt(s, j) !== 62) j++;
            i = j;
          }
        }
        if (!ended) {
          cut = at;
          break;
        }
        for (let n = 0; n < names.length; n++) {
          if (!wordAt(s, names[n], "shadowroot")) continue;
          out += sliceOf(s, from, names[n]) + "data-no-";
          from = names[n];
        }
        at = i;
      }
      held = sliceOf(s, cut);
      return out + sliceOf(s, from, cut);
    };
    const writeTo = un(Document.prototype.write);
    for (const name of ["write", "writeln"]) {
      Object.defineProperty(Document.prototype, name, {
        value: function (...parts) {
          let text = "";
          for (let i = 0; i < parts.length; i++) text += parts[i];
          return writeTo(this, plain(name === "writeln" ? text + "\n" : text));
        },
        writable: false,
        configurable: false,
      });
    }
  })();`;

export const MIN_HEIGHT = 48;
export const MAX_HEIGHT = 4000;
/** The longest message a page may send (an answer's text is cut well below this). */
export const MAX_MESSAGE = 20_000;
export const MAX_ANSWER = 4000;

/** A height the page or the block asked for, kept within what a card can be. */
export function clampHeight(value: unknown, fallback: number): number {
  const height = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, height)));
}

export type FrameTheme = { mode: "light" | "dark"; colors: Record<string, string> };

/** The app's colors by the names a page uses (the desktop app's own names). */
export function frameColors(colors: Record<string, string>): Record<string, string> {
  const pick = (name: string) => colors[name] ?? "";
  return {
    "--ink": pick("ink"),
    "--muted": pick("muted"),
    "--faint": pick("faint"),
    "--line": pick("line"),
    "--line-strong": pick("lineStrong"),
    "--paper": pick("surface"),
    "--surface": pick("surface"),
    "--sunken": pick("sunken"),
    "--raised": pick("raised"),
    "--canvas": pick("canvas"),
    "--rail": pick("sunken"),
    "--accent": pick("accent"),
    "--on-accent": pick("onAccent"),
    "--accent-soft": pick("accentSoft"),
    "--active": pick("sunken"),
    "--success": pick("success"),
    "--warning": pick("warning"),
    "--danger": pick("danger"),
    "--info": pick("info"),
    "--bubble": pick("bubble"),
  };
}

/** JSON that is safe inside a <script>: no way to end the script or start a comment. */
const LINE_SEPARATORS = [String.fromCharCode(0x2028), String.fromCharCode(0x2029)];
export function inlineJson(value: unknown): string {
  return (JSON.stringify(value ?? null) ?? "null")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .split(LINE_SEPARATORS[0])
    .join("\\u2028")
    .split(LINE_SEPARATORS[1])
    .join("\\u2029");
}

// Out of view (covered, scrolled away, the app in the back) nothing of a page is drawn: CSS
// animations and requestAnimationFrame wait, and muted video pauses. Timers and sound carry on, so
// nothing the page counts or plays falls behind. Run before the page's own code, it evaluates to
// `rest(hidden)`. HTML frames and MCP App pages (features/chat/mcpApp.ts) share it.
export const REST_PAGE = String.raw`(() => {
  let hidden = false;
  let frames = 0;
  const waiting = new Map();
  const nativeFrame = window.requestAnimationFrame && window.requestAnimationFrame.bind(window);
  const nativeCancel = window.cancelAnimationFrame && window.cancelAnimationFrame.bind(window);
  const request = (id, entry) => {
    entry.handle = nativeFrame((time) => {
      waiting.delete(id);
      entry.fn(time);
    });
  };
  if (nativeFrame) {
    window.requestAnimationFrame = (fn) => {
      if (typeof fn !== "function") return nativeFrame(fn);
      const id = ++frames;
      const entry = { fn };
      waiting.set(id, entry);
      if (!hidden) request(id, entry);
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      const entry = waiting.get(id);
      if (entry && entry.handle !== undefined) nativeCancel(entry.handle);
      waiting.delete(id);
    };
  }
  let style = null;
  let resume = [];
  const still = (video) => {
    if (video.paused || !(video.muted || video.volume === 0) || video.webkitPresentationMode === "picture-in-picture") return;
    video.pause();
    resume.push(() => video.play());
  };
  addEventListener("play", (event) => { if (hidden && event.target && event.target.tagName === "VIDEO") still(event.target); }, true);
  const rest = (next) => {
    if (next === hidden) return;
    hidden = next;
    if (!hidden) {
      if (style) style.remove();
      style = null;
      for (const go of resume.splice(0)) { try { const done = go(); if (done && done.catch) done.catch(() => {}); } catch (e) {} }
      for (const [id, entry] of waiting) if (entry.handle === undefined) request(id, entry);
      return;
    }
    for (const entry of waiting.values()) {
      if (entry.handle !== undefined) nativeCancel(entry.handle);
      entry.handle = undefined;
    }
    style = document.createElement("style");
    style.textContent = "*,*::before,*::after{animation-play-state:paused!important}";
    (document.head || document.documentElement).appendChild(style);
    for (const svg of document.querySelectorAll("svg")) {
      if (!svg.pauseAnimations || svg.animationsPaused()) continue;
      svg.pauseAnimations();
      resume.push(() => svg.unpauseAnimations());
    }
    // Animations made by script. CSS ones follow the style above.
    for (const animation of document.getAnimations ? document.getAnimations() : []) {
      if (animation.playState !== "running" || animation.animationName || animation.transitionProperty) continue;
      animation.pause();
      resume.push(() => animation.play());
    }
    for (const video of document.querySelectorAll("video")) still(video);
  };
  return rest;
})()`;

// Runs inside the page, before the bot's own code. It gives the page its data and the app's colors,
// and three things it may ask for: its height, text for the person's message box, and a web page
// opened in the browser (the app asks the person first). The app talks back through __botkinsIn.
const BRIDGE = String.raw`(() => {
  const root = document.documentElement;
  const data = __DATA__;
  const pending = new Map();
  const themed = new Set();
  const stated = new Set();
  let seq = 0;
  let mode = __MODE__;
  // Only a page that takes the app's look (frame-look.mjs) is given the app's scheme: a page's own stays its own.
  const look = __LOOK__;
  // Nothing here talks peer to peer either: the policy can't say so, so the ways in are removed.
  for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "WebSocket", "EventSource", "WebTransport", "Worker", "SharedWorker"]) {
    try { Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false }); } catch (e) {}
  }
  const post = (type, more) => {
    try { window.ReactNativeWebView.postMessage(JSON.stringify(Object.assign({ botkins: 1, type }, more))); } catch (e) {}
  };
  const ask = (type, more) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      post(type, Object.assign({ id }, more));
    });
  const rest = ${REST_PAGE};
  const receive = (m) => {
    if (!m || typeof m !== "object") return;
    if (m.type === "shown") {
      rest(m.shown === false);
    } else if (m.type === "theme") {
      mode = m.mode === "dark" ? "dark" : "light";
      root.dataset.theme = mode;
      if (look === "app") root.style.colorScheme = mode;
      if (look !== "own") for (const [name, value] of Object.entries(m.colors || {})) if (/^--[a-z-]+$/.test(name)) root.style.setProperty(name, String(value));
      for (const fn of themed) { try { fn(mode); } catch (e) {} }
      back();
    } else if (m.type === "insets") {
      // The room at the edges changed (a fold, a turn): the page is laid out again, never loaded again.
      const style = document.getElementById("botkins-insets");
      if (style) style.textContent = String(m.css);
    } else if (m.type === "state") {
      // Someone else changed the panel's state.
      for (const fn of stated) { try { fn(m.state && typeof m.state === "object" ? m.state : {}); } catch (e) {} }
    } else if (m.type === "result") {
      const waiting = pending.get(m.id);
      pending.delete(m.id);
      if (waiting) m.error ? waiting.reject(new Error(String(m.error))) : waiting.resolve(m.value);
    }
  };
  Object.defineProperty(window, "__botkinsIn", { value: receive });
  const api = {
    getData: () => Promise.resolve(data),
    onData: (fn) => (fn(data), () => {}),
    sendAnswer: (text) => ask("answer", { text: String(text) }),
    openLink: (url) => ask("open", { url: String(url) }),
    theme: () => mode,
    onTheme: (fn) => (themed.add(fn), () => themed.delete(fn)),
    close: () => {},
    // A panel's saved state ("spaces-v1"): what people did in an app, kept on the computer. The app
    // answers; outside a panel get() is {} and set() is false.
    state: Object.freeze({
      get: () => ask("state").then((value) => (value && typeof value === "object" ? value : {}), () => ({})),
      set: (patch, label) => ask("setState", { patch, label: label === undefined ? undefined : String(label) }).then((saved) => saved === true, () => false),
      onChange: (fn) => (stated.add(fn), () => stated.delete(fn)),
    }),
    // Opt-in per-panel SQLite bridge (Continuity 13): query is read-only SELECT/WITH;
    // exec is allowlisted table DML/DDL gated by user interaction and host pacing.
    db: Object.freeze({
      query: (sql, params) => ask("dbQuery", Object.assign({ sql: String(sql ?? "") }, params !== undefined ? { params } : {})),
      exec: (sql, params) => ask("dbExec", Object.assign({ sql: String(sql ?? "") }, params !== undefined ? { params } : {})),
    }),
  };
  api.query = api.db.query;
  api.exec = api.db.exec;
  api.sendMessage = api.sendAnswer;
  // Saved pages can also use either earlier spelling of the bridge.
  Object.defineProperty(window, "botkins", { value: Object.freeze(api) });
  Object.defineProperty(window, "commander", { value: window.botkins });
  Object.defineProperty(window, "bighelp", { value: window.botkins });
  root.dataset.theme = mode;
  // The page's own height, so the card is as tall as the page and the chat scrolls, not the view.
  let last = 0;
  const size = () => {
    const body = document.body;
    const height = Math.ceil(Math.max(body ? body.scrollHeight : 0, body ? body.offsetHeight : 0, root.offsetHeight, 1));
    if (height !== last) post("size", { height: (last = height) });
  };
  // The color behind the page, for the app's own edges around it.
  let behind = "";
  const back = () => {
    try {
      const solid = (el) => { const color = el ? getComputedStyle(el).backgroundColor : ""; return /^rgba\(.*, 0\)$|^transparent$/.test(color) ? "" : color; };
      const body = document.body;
      // At full size the body's own ground reaches the edges, as in a browser. The app's white (lookStyle)
      // stays only under a page that has none.
      if (look === "own" && body && !root.hasAttribute("data-bk-ground") && document.getElementById("botkins-insets")) {
        root.setAttribute("data-bk-ground", "");
        if (solid(root) || (!solid(body) && getComputedStyle(body).backgroundImage === "none")) root.removeAttribute("data-bk-ground");
      }
      const color = solid(root) || solid(body);
      if (color && color !== behind) post("background", { color: (behind = color) });
    } catch (e) {}
  };
  addEventListener("DOMContentLoaded", () => {
    back();
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(size).observe(root);
      if (document.body) new ResizeObserver(size).observe(document.body);
    }
    size();
  });
  addEventListener("load", () => { back(); size(); });
  // The view gets shorter when the keyboard opens: what is typed in stays in sight.
  addEventListener("resize", () => {
    const field = document.activeElement;
    if (field && field.matches && field.matches("input,textarea,select,[contenteditable]")) field.scrollIntoView({ block: "center" });
  });
  // A link to a web page asks the app instead of leaving the view.
  addEventListener(
    "click",
    (event) => {
      const link = event.target && event.target.closest ? event.target.closest("a[href]") : null;
      if (!link) return;
      event.preventDefault();
      if (/^https?:/i.test(link.href)) api.openLink(link.href).catch(() => {});
    },
    true,
  );
  // A page written on the computer can fail in a phone's browser engine. The first error is told to
  // the app, so a view that drew nothing says why it is empty.
  let told = false;
  addEventListener("error", (event) => {
    if (told || event.target !== window) return;
    told = true;
    post("error", { message: String((event && event.message) || "").slice(0, 200) });
  });
  post("ready");
})();`;

// In :where(), so any rule of the page's own wins.
const BASE_STYLE =
  ':where(:root){font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;-webkit-text-size-adjust:100%}' +
  ":where(html,body){margin:0;overflow-wrap:break-word}" +
  ":where(img,svg,canvas,video){max-width:100%}";

// Padding on the root element: a page rarely styles it, so the room stays when the bot's own body has padding of its own.
const clampInset = (value?: number) => (typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(400, Math.round(value))) : 0);
export const frameInsets = (top?: number, bottom?: number) => {
  const t = clampInset(top);
  const b = clampInset(bottom);
  const vars = [t && "--inset-top:" + t + "px", b && "--inset-bottom:" + b + "px"].filter(Boolean).join(";");
  const pad = [t && "padding-top:" + t + "px", b && "padding-bottom:" + b + "px"].filter(Boolean).join(";");
  return vars ? ":root{" + vars + "}html{" + pad + "}" : "";
};

/**
 * The document the web view loads: the policy, the app's colors and the bridge first, then what
 * the bot wrote. `fill` is the full-screen view, where the page scrolls by itself. `top` and
 * `bottom` reserve room at the edges in that view so content starts below floating controls and
 * scrolls above the home indicator; the page can read them as `--inset-top` and `--inset-bottom`.
 */
/** Fills the bridge's markers in one pass, so a marker's words inside the page's data are never replaced. */
export function fillBridge(template: string, values: Record<string, string>): string {
  return template.replace(/__([A-Z]+)__/g, (marker, name: string) => (Object.hasOwn(values, name) ? values[name]! : marker));
}

export function framePage(html: string, data: unknown, theme: FrameTheme, options: { fill?: boolean; top?: number; bottom?: number; guard?: boolean } = {}): string {
  const look: FrameLook = frameLook(html);
  const vars = Object.entries(theme.colors)
    .filter(([name, value]) => /^--[a-z-]+$/.test(name) && /^[#(),.%\sa-zA-Z0-9-]*$/.test(value))
    .map(([name, value]) => name + ":" + value)
    .join(";");
  const head =
    '<meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="' + FRAME_CSP + '">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1' + (options.fill ? "" : ", maximum-scale=1, user-scalable=no") + '">' +
    schemeMeta(html) +
    "<style>:root{" + vars + "}" + BASE_STYLE + lookStyle(look, theme.mode) + (options.fill ? ":where(html[data-bk-ground]){background:transparent}" : "html{overflow:hidden}") + "</style>" +
    (options.fill ? '<style id="botkins-insets">' + frameInsets(options.top, options.bottom) + "</style>" : "") +
    // Where the web view can't be relied on to inject FRAME_GUARD before the page's own code, it is part
    // of the page (Android, #1427).
    (options.guard ? "<script>" + FRAME_GUARD + "</script>" : "") +
    // The guard runs in a script of its own, so nothing in the bridge's script can stop it.
    "<script>" + NESTED_FRAME_GUARD + "</script>" +
    "<script>" + fillBridge(BRIDGE, { DATA: inlineJson(data), MODE: JSON.stringify(theme.mode), LOOK: JSON.stringify(look) }) + "</script>";
  // The policy has to come before anything of the bot's, so the head is always the app's own.
  return "<!doctype html><html><head>" + head + "</head><body>" + unshadow(html) + "</body></html>";
}

export type FrameMessage =
  | { type: "ready" }
  | { type: "background"; color: string }
  | { type: "error"; message: string }
  /** A request the page may make, but not like this: it is told no. */
  | { type: "refused"; id: number }
  | { type: "size"; height: number }
  | { type: "answer"; id: number; text: string }
  | { type: "open"; id: number; url: string }
  /** A panel's page asks for its saved state, or to change it ("spaces-v1"). */
  | { type: "state"; id: number }
  | { type: "setState"; id: number; patch: Record<string, unknown>; label?: string }
  /** A panel's page runs a read-only SQLite query or allowlisted DML/DDL write (Continuity 13). */
  | { type: "dbQuery"; id: number; sql: string; params?: unknown[] | Record<string, unknown> }
  | { type: "dbExec"; id: number; sql: string; params?: unknown[] | Record<string, unknown> };

/** A panel's state as the computer takes it: 64 KiB of JSON and 200 top-level keys at most. */
export const STATE_LIMITS = { bytes: 64 * 1024, keys: 200, label: 80 };
/** A view may save only within this long after a touch in it, and this often at most. */
export const STATE_TOUCH_MS = 3000;
export const STATE_PACE_MS = 1000;

/** A patch a page may send for its panel's state: a plain object within the limits. Anything else is refused. */
export function statePatch(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (!keys.length || keys.length > STATE_LIMITS.keys) return null;
  try {
    return JSON.stringify(value).length <= STATE_LIMITS.bytes ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** One change a second from a view, however fast its page asks. */
export class StatePace {
  private last = new Map<string, number>();
  allow(frame: string, now = Date.now()): boolean {
    const before = this.last.get(frame);
    if (before !== undefined && now - before < STATE_PACE_MS) return false;
    this.last.set(frame, now);
    return true;
  }
}

/** What a page said, when it is one of the few things a page may say. Anything else is null. */
export function readFrameMessage(raw: unknown): FrameMessage | null {
  if (typeof raw !== "string" || raw.length > MAX_MESSAGE) return null;
  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!message || typeof message !== "object") return null;
  const m = message as Record<string, unknown>;
  if (m.botkins !== 1) return null;
  if (m.type === "ready") return { type: "ready" };
  if (m.type === "error") return { type: "error", message: typeof m.message === "string" ? m.message.slice(0, 200) : "" };
  if (m.type === "background") return typeof m.color === "string" && m.color.length <= 64 && /^rgba?\([\d., ]+\)$/.test(m.color) ? { type: "background", color: m.color } : null;
  if (m.type === "size") return typeof m.height === "number" && Number.isFinite(m.height) ? { type: "size", height: m.height } : null;
  const id = typeof m.id === "number" && Number.isFinite(m.id) ? m.id : null;
  if (id === null) return null;
  if (m.type === "state") return { type: "state", id };
  if (m.type === "setState") {
    const patch = statePatch(m.patch);
    const label = typeof m.label === "string" && m.label.trim() ? m.label.trim().slice(0, STATE_LIMITS.label) : undefined;
    return patch ? { type: "setState", id, patch, ...(label && { label }) } : { type: "refused", id };
  }
  if (m.type === "dbQuery" || m.type === "dbExec") {
    const sql = typeof m.sql === "string" && m.sql.trim() && m.sql.length <= 16_384 && !m.sql.includes("\0") ? m.sql : null;
    if (!sql) return { type: "refused", id };
    const rawParams = m.params;
    if (rawParams !== undefined && rawParams !== null && typeof rawParams !== "object") return { type: "refused", id };
    return {
      type: m.type,
      id,
      sql,
      ...(rawParams !== undefined && rawParams !== null ? { params: rawParams as unknown[] | Record<string, unknown> } : {}),
    };
  }
  if (m.type === "answer") return typeof m.text === "string" && m.text.trim() ? { type: "answer", id, text: m.text.slice(0, MAX_ANSWER) } : { type: "refused", id };
  if (m.type === "open") return typeof m.url === "string" && m.url.length <= 2000 && /^https?:\/\/[^\s/?#]+/i.test(m.url) ? { type: "open", id, url: m.url } : { type: "refused", id };
  return null;
}

/** The script that hands the page a message from the app. */
export function frameScript(message: { type: "insets"; css: string } | { type: "shown"; shown: boolean } | { type: "theme"; mode: "light" | "dark"; colors: Record<string, string> } | { type: "result"; id: number; value?: unknown; error?: string } | { type: "state"; state: Record<string, unknown> }): string {
  return "try{window.__botkinsIn(" + inlineJson(message) + ")}catch(e){};true;";
}

/** The only place a view's web view may go: the address its own document is loaded on. */
export const allowsLoad = (url: string, topFrame: boolean, home = "about:blank") => topFrame && url === home;

/** One answer every five seconds from a view, and six a minute from all of them, as on the computer. */
export class AnswerPace {
  private last = new Map<string, number>();
  private recent: number[] = [];
  allow(frame: string, now = Date.now()): boolean {
    this.recent = this.recent.filter((time) => now - time < 60_000);
    const before = this.last.get(frame);
    if ((before !== undefined && now - before < 5000) || this.recent.length >= 6) return false;
    this.last.set(frame, now);
    this.recent.push(now);
    return true;
  }
}
