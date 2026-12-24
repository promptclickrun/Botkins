// What the host asks of the shell and tells it (rust/crates/bk-proto/src/shell.rs, "the workspace
// asks the shell"). Each answer is what desktop/desktop/host/electron.mjs, keychain.mjs,
// screenshare.mjs, host/electron-video.mjs, copied-files.mjs, startup.mjs and webviewer.mjs
// already do: this only wires their pieces to the messages.
//
// Nothing of Electron is imported. The app passes in the parts a service uses (`ports`), so that
// Node can run every service with fakes.
import { randomUUID } from "node:crypto";
import { fileDetails, openChatPath, thumbnail } from "../artifact-files.mjs";
import { Answer, RpcError } from "./ipc.mjs";

/** The kinds of address the host may open outside the app. */
const OPEN_SCHEMES = /^(https?:|mailto:|x-apple\.systempreferences:|ms-settings:)/i;
const THEMES = new Set(["light", "dark", "system"]);
const MOST_LIVE_NOTES = 100;

const text = (value, most) => (typeof value === "string" ? value.slice(0, most) : "");
const object = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});

/**
 * Wraps and opens keys with the system's key store (desktop/keychain.mjs, desktop/host/electron.mjs).
 * A key that this app's own entry cannot open may be wrapped under the app's earlier name: then a
 * helper process opens it, once the person has been told why the system is about to ask.
 *
 * @param ports.available  () → whether the key store can be used.
 * @param ports.own        { wrap(text) → base64, unwrap(base64) → text | null }.
 * @param ports.earlier    { has() → bool, confirm() → Promise<bool>, open(items) → Promise<Map> }.
 */
export function createKeys({ available, own, earlier, defer = setImmediate }) {
  const opened = new Map();
  let queue = [];
  let asked = false;
  let declined = false;

  async function flush() {
    const items = queue;
    queue = [];
    if (!items.length) return;
    const give = (value) => items.forEach((item) => item.resolve(value(item.data)));
    if (!asked) {
      asked = true;
      // Said first, so the system's question that follows makes sense.
      declined = !(await earlier.confirm());
    }
    if (declined) return give(() => ({ text: null }));
    // One helper for what arrived together: the system asks once, not once for each.
    const got = await earlier.open([...new Set(items.map((item) => item.data))]).catch(() => new Map());
    for (const [data, plain] of got) opened.set(data, plain);
    give((data) => (opened.has(data) ? { text: opened.get(data), earlier: true } : { text: null }));
  }

  return {
    /** Keys that the earlier entry opened in this run: what holds them is saved again. */
    get adopted() {
      return opened.size > 0;
    },
    wrap({ text: plain }) {
      if (!available()) throw new RpcError("The system's key store isn't available.", "UNAVAILABLE");
      if (typeof plain !== "string") throw new RpcError("There is nothing to wrap.", "INVALID");
      return { data: own.wrap(plain) };
    },
    /** Never an error for a key that cannot be opened: `text` is null. */
    unwrap({ data }) {
      if (typeof data !== "string") return { text: null };
      if (opened.has(data)) return { text: opened.get(data), earlier: true };
      const plain = available() ? own.unwrap(data) : null;
      // The wrong entry now and then "opens" a wrapping into junk, which has replacement marks in it.
      if (plain !== null && !plain.includes("\uFFFD")) return { text: plain };
      if (!available() || declined || !earlier.has()) return { text: null };
      return new Promise((resolve) => {
        queue.push({ data, resolve });
        if (queue.length === 1) defer(() => flush().catch(() => queue.splice(0).forEach((item) => item.resolve({ text: null }))));
      });
    },
  };
}

/**
 * The shell's services.
 * @param ports  see main.mjs, which builds each from Electron's parts; tests pass fakes.
 *   host()            the current connection (or null): { event(method, params) }.
 *   state             a ShellState.
 *   windows           { changed(state, patch), changedHot(message), tell(channel, value), show(options), dictate(),
 *                       peerToPeer(on), fillSecurePage(plan, values, signal), parent() }.
 *   keys              createKeys(...).
 *   Notification      Electron's class, or a fake.
 *   dialogs           { save(options), open(options), ask(options), error(title, text) }.
 *   clipboard         { writeText(text), readFilePaths() }.
 *   shell             { openExternal(url), openPath(path), showItemInFolder(path) }.
 *   theme             { set(source) }.
 *   background        { apply(setting) }.
 *   cache             { size(), clear() }.
 *   pdf(html), picture(html, { width, scale }).
 *   nativeImage       for thumbnails.
 *   screen            screenAdapter(...) (desktop/screenshare.mjs), or null.
 *   updates           createUpdates(...) (updates.mjs), or null for a copy that isn't replaced by itself.
 *   facts(value)      takes what `shell.facts` says.
 */
export function createServices(ports) {
  const { state, windows, keys, dialogs } = ports;
  const live = new Map();
  const videos = new Map();

  const tell = (method, params) => {
    try {
      ports.host()?.event(method, params);
    } catch {
      // The connection is gone; the host asks again when it is back.
    }
  };

  // ── notifications ─────────────────────────────────────────────────────────────────────────────
  function notify(params) {
    const { Notification } = ports;
    if (!Notification?.isSupported?.() || typeof params?.id !== "string") return;
    const { id } = params;
    const actions = Array.isArray(params.actions) ? params.actions.slice(0, 4).map((label) => text(label, 80)) : [];
    const note = new Notification({
      title: text(params.title, 200),
      body: text(params.body, 1000),
      silent: params.silent === true,
      ...(actions.length && { actions: actions.map((label) => ({ type: "button", text: label })) }),
    });
    // Electron drops the handlers of a notification that is collected: it is kept while it is shown.
    live.delete(id);
    while (live.size >= MOST_LIVE_NOTES) live.delete(live.keys().next().value);
    live.set(id, note);
    const once = (did, extra) => {
      if (live.get(id) !== note) return;
      live.delete(id);
      tell("shell.notified", { id, did, ...extra });
    };
    note.on("click", () => once("click"));
    note.on("action", (_event, index) => once("action", { action: Number.isInteger(index) ? index : 0 }));
    note.on("close", () => once("close"));
    note.on("failed", () => once("close"));
    note.show();
  }

  // ── pictures of the screen (desktop/screenshare.mjs) ──────────────────────────────────────────
  async function screen(message) {
    const adapter = ports.screen;
    const { op } = object(message);
    if (!adapter) throw new RpcError("This computer can't share its screen.", "UNAVAILABLE");
    switch (op) {
      case "displays": {
        const list = await adapter.displays();
        return {
          displays: list.map((display) => {
            let bounds;
            try {
              bounds = adapter.inputBounds?.(display.id);
            } catch {
              bounds = undefined;
            }
            return { ...display, ...(bounds && { bounds }) };
          }),
        };
      }
      case "capture": {
        const shot = await adapter.capture({ display: message.display, maxWidth: message.maxWidth, quality: message.quality });
        return { jpeg: Buffer.from(shot.jpeg).toString("base64"), width: shot.width, height: shot.height };
      }
      case "permissions":
        return adapter.permissions();
      case "granted":
        return adapter.granted();
      case "request":
        return adapter.request(message.permission);
      case "pointer":
        return (await adapter.pointer?.()) ?? null;
      case "openVideo": {
        if (!adapter.openVideo) throw new RpcError("This computer can't record its screen.", "UNAVAILABLE");
        const video = await adapter.openVideo({ display: message.display, maxWidth: message.maxWidth, fps: message.fps, mimeTypes: message.mimeTypes });
        const id = randomUUID();
        videos.set(id, video);
        return { id, mimeType: video.mimeType };
      }
      case "videoRead": {
        const video = videos.get(message.id);
        if (!video) throw new RpcError("That screen video is closed.", "GONE");
        return { bytes: Buffer.from(await video.read()).toString("base64") };
      }
      case "videoClose": {
        videos.get(message.id)?.close();
        videos.delete(message.id);
        return {};
      }
      default:
        throw new RpcError(`Unknown screen operation: ${op}`, "UNKNOWN_METHOD");
    }
  }

  function closeVideos() {
    for (const video of videos.values()) {
      try {
        video.close();
      } catch {
        // Already closed.
      }
    }
    videos.clear();
  }

  // ── the requests ──────────────────────────────────────────────────────────────────────────────
  const requests = {
    "shell.wrap": (params) => keys.wrap(object(params)),
    "shell.unwrap": (params) => keys.unwrap(object(params)),
    // Taken before anything else is handled: the page's next message builds on it.
    "shell.state": (patch) => {
      const held = state.apply(patch);
      if (patch.base) windows.changed(held, patch);
      else windows.changed(held);
      return true;
    },
    "shell.background": ({ setting } = {}) => {
      ports.background.apply(setting);
      return {};
    },
    "shell.copy": ({ text: value } = {}) => {
      if (typeof value !== "string") throw new RpcError("There is nothing to copy.", "INVALID");
      ports.clipboard.writeText(value);
      return {};
    },
    "shell.copiedFiles": () => ({ paths: ports.clipboard.readFilePaths() }),
    "shell.chooseSave": async ({ options } = {}) => ({ path: (await dialogs.save(object(options))) ?? null }),
    "shell.chooseOpen": async ({ options } = {}) => ({ paths: (await dialogs.open(object(options))) ?? null }),
    "shell.ask": async ({ options } = {}) => ({ button: await dialogs.ask(object(options)) }),
    "shell.fillPage": async ({ plan, values } = {}, { signal } = {}) => {
      await windows.fillSecurePage(plan, values, signal);
      return {};
    },
    "shell.open": async (params) => {
      const { url, path, reveal } = object(params);
      if (typeof url === "string") {
        if (!OPEN_SCHEMES.test(url)) throw new RpcError("That kind of address can't be opened from Botkins.", "INVALID");
        await ports.shell.openExternal(url);
      } else if (typeof path === "string") await openChatPath(ports.shell, path, "open");
      else if (typeof reveal === "string") await openChatPath(ports.shell, reveal, "reveal");
      else throw new RpcError("Say what to open.", "INVALID");
      return {};
    },
    "shell.pdf": async ({ html } = {}) => new Answer(null, await ports.pdf(String(html ?? ""))),
    "shell.picture": async ({ html, width, scale } = {}) => new Answer(null, await ports.picture(String(html ?? ""), { width, scale: scale === 1 ? 1 : 2 })),
    "shell.thumbnail": async ({ path, size } = {}) => {
      const info = typeof path === "string" ? fileDetails(path) : null;
      return info ? ((await thumbnail(info, size, ports.nativeImage)) ?? null) : null;
    },
    "shell.screen": (message) => screen(message),
    "shell.update": (params) => {
      if (!ports.updates) throw new RpcError("This copy of Botkins doesn't update itself.", "UNAVAILABLE");
      return ports.updates.update(object(params));
    },
    "shell.cache": async ({ clear } = {}) => {
      if (clear === true) await ports.cache.clear();
      return { bytes: await ports.cache.size() };
    },
  };

  // ── the events ────────────────────────────────────────────────────────────────────────────────
  const events = {
    // The live parts of what a page shows: it comes behind the `shell.state` it builds on.
    "shell.hot": (message) => windows.changedHot(message),
    "shell.facts": (facts) => ports.facts(object(facts)),
    "shell.tell": ({ channel, value } = {}) => {
      if (typeof channel === "string") windows.tell(channel, value);
    },
    "shell.show": (options) => windows.show(object(options)),
    "shell.dictate": () => windows.dictate(),
    "shell.peerToPeer": ({ on } = {}) => windows.peerToPeer(on === true),
    "shell.theme": ({ theme } = {}) => {
      if (THEMES.has(theme)) ports.theme.set(theme);
    },
    "shell.notify": notify,
    "shell.error": ({ title, text: body } = {}) => {
      void dialogs.error(text(title, 200) || "Botkins", text(body, 2000));
    },
    "shell.app": (change) => ports.apps?.changed(object(change)),
  };

  return {
    /** For the connection (ipc.mjs, Peer): what the host asks. */
    request(method, params, context) {
      const answer = requests[method];
      if (!answer) throw new RpcError(`Unknown method: ${method}`, "UNKNOWN_METHOD");
      return answer(params, context);
    },
    /** For the connection: what the host tells. */
    event(method, params) {
      return events[method]?.(params);
    },
    /** The connection ended: what was open for it is closed. */
    detached() {
      closeVideos();
      windows.peerToPeer(false);
    },
    /** Notifications the person has not yet dealt with, for a test. */
    get notifications() {
      return live;
    },
  };
}
