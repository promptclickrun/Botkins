// Private Link asks, never browser tools. Only the host id survives a worker restart.
export const controlKey = tabId => `botkinsTabControl:${tabId}`;
const keys = {
  enter: ["Enter", 13], tab: ["Tab", 9], escape: ["Escape", 27], backspace: ["Backspace", 8],
  delete: ["Delete", 46], space: [" ", 32], left: ["ArrowLeft", 37], up: ["ArrowUp", 38],
  right: ["ArrowRight", 39], down: ["ArrowDown", 40], home: ["Home", 36], end: ["End", 35],
  pageup: ["PageUp", 33], pagedown: ["PageDown", 34],
};
const masks = { alt: 1, ctrl: 2, cmd: 4, super: 4, shift: 8 };
const requireView = ok => { if (!ok) throw new Error("Working tab unavailable."); };

export function clearEvents(events) {
  if (!Array.isArray(events)) return;
  for (const e of events) {
    if (e && typeof e === "object") {
      delete e.text;
      delete e.key;
    }
  }
  events.length = 0;
}

function validate(events) {
  requireView(Array.isArray(events) && events.length <= 64);
  let length = 0;
  for (const e of events) {
    if (e.type === "text") {
      requireView(typeof e.text === "string" && (length += e.text.length) <= 2000);
    } else if (e.type === "key") {
      requireView(typeof e.key === "string" && (Object.hasOwn(keys, e.key) || /^[^\x00-\x1f\x7f-\x9f]$/u.test(e.key)));
      requireView(e.modifiers === undefined || (Array.isArray(e.modifiers) && e.modifiers.length <= 5 &&
        e.modifiers.every(m => typeof m === "string" && Object.hasOwn(masks, m))));
    } else {
      requireView(["move", "down", "up", "click", "doubleClick", "rightClick", "scroll"].includes(e.type));
      requireView([e.x, e.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1));
      if (e.type === "scroll") requireView([e.dx, e.dy].every(n => Number.isInteger(n) && Math.abs(n) <= 1000));
    }
  }
}

async function release(view, send) {
  if (!view?.held) return;
  await send("Input.dispatchMouseEvent", { ...view.held, type: "mouseReleased", buttons: 0 });
  delete view.held;
}

async function input(view, events, send) {
  for (const e of events) {
    if (e.type === "text") {
      await send("Input.insertText", { text: e.text });
    } else if (e.type === "key") {
      const [key, windowsVirtualKeyCode] = keys[e.key] ?? [e.key, e.key.toUpperCase().charCodeAt(0)];
      const modifiers = (e.modifiers ?? []).reduce((v, m) => v | masks[m], 0);
      const params = { key, windowsVirtualKeyCode, modifiers };
      const text = modifiers & 7 ? undefined : key === "Enter" ? "\r" : key.length === 1 ? key : undefined;
      await send("Input.dispatchKeyEvent", { ...params, type: "keyDown", text });
      await send("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
    } else {
      const point = { x: Math.min(view.width - 1, e.x * view.width), y: Math.min(view.height - 1, e.y * view.height) };
      const mouse = params => send("Input.dispatchMouseEvent", { ...point, ...params });
      if (e.type === "scroll") await mouse({ type: "mouseWheel", deltaX: e.dx, deltaY: e.dy });
      else if (e.type === "move" || e.type === "up") {
        if (view.held) Object.assign(view.held, point);
        if (e.type === "up") await release(view, send);
        else await mouse({ type: "mouseMoved", button: view.held?.button ?? "none", buttons: view.held ? 1 : 0 });
      } else {
        await release(view, send);
        const right = e.type === "rightClick";
        view.held = { ...point, button: right ? "right" : "left", clickCount: e.type === "doubleClick" ? 2 : 1 };
        await mouse({ ...view.held, type: "mousePressed", buttons: right ? 2 : 1 });
        if (e.type !== "down") await release(view, send);
      }
    }
  }
}

// Actual image dimensions can differ from the CSS viewport on high-DPI screens.
function picture(jpeg) {
  requireView(typeof jpeg === "string" && jpeg.length <= 1.3 * 1024 * 1024 && jpeg.startsWith("/9j/"));
  const bytes = atob(jpeg);
  requireView(bytes.endsWith("\xff\xd9"));
  const word = i => bytes.charCodeAt(i) * 256 + bytes.charCodeAt(i + 1);
  for (let i = 2; i + 8 < bytes.length && bytes.charCodeAt(i) === 255; i += 2 + word(i + 2)) {
    if ([192, 193, 194].includes(bytes.charCodeAt(i + 1))) {
      const height = word(i + 5), width = word(i + 7);
      requireView(width && height);
      return { jpeg, width, height };
    }
  }
  throw new Error("Invalid picture.");
}

// Fixed isolated-world check. Only a boolean returns from each document.
function clearForHandBack() {
  const privateFields = 'input[type="password"],input[autocomplete*="cc-" i],input[autocomplete*="one-time-code" i],input[autocomplete*="password" i]';
  function clean(root) {
    for (const field of root.querySelectorAll(privateFields)) if (field.value) return false;
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot && !clean(el.shadowRoot)) return false;
    return true;
  }
  const refs = globalThis.__botkinsDomDriver?.refs;
  if (refs) {
    for (const el of refs.values()) el.removeAttribute("data-botkins-ref");
    refs.clear();
  }
  return clean(document);
}

export async function viewTab(controller, args, signal) {
  const { serverId, locks } = controller;
  const { action, tabId, events } = args ?? {};
  try {
    requireView(serverId && Number.isSafeInteger(tabId) && tabId > 0);
    requireView(["frame", "input", "release", "back"].includes(action));
    if (action === "input") validate(events);
    return await locks.withTabLock(tabId, async owner => {
      const view = locks.views.get(tabId);
      const check = async () => {
        requireView(!signal?.aborted);
        const tab = await controller.resolveTab(tabId);
        requireView(tab.id === tabId && /^https?:\/\//i.test(tab.url) && !tab.pendingUrl && !tab.discarded);
        await controller.assertNotSecretBearing(tab);
        const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
        requireView(!signal?.aborted && frame?.documentId && frame.url === tab.url);
        return frame.documentId;
      };
      let documentId;
      try { documentId = await check(); }
      catch (error) {
        // A protected, moved or temporarily unavailable tab is not a closed tab.
        if (action !== "back" || (await chrome.tabs.query({})).some(tab => tab.id === tabId)) throw error;
        requireView(!signal?.aborted);
        locks.views.delete(tabId);
        for (const refs of locks.refMaps) refs.delete(tabId);
        await chrome.storage.session.remove(controlKey(tabId));
        return { ok: true, closed: true };
      }
      const pinned = async () => requireView(await check() === documentId);
      const current = view?.serverId === serverId && view.documentId === documentId;
      // An empty input acquires the same lock at Take control. Release only lifts
      // a held button: closing a viewer must never implicitly resume automation.
      if (action === "input") {
        requireView(current);
        if (!owner) await chrome.storage.session.set({ [controlKey(tabId)]: serverId });
      }
      if (action === "frame" || (action === "input" && events.length) || (current && view.held)) {
        const result = await controller.withDebugger(tabId, async command => {
          const send = async (method, params) => {
            await pinned();
            return command(method, params);
          };
          if (action === "frame") {
            const { cssVisualViewport: box } = await send("Page.getLayoutMetrics", {});
            const { clientWidth: width, clientHeight: height, pageX: x, pageY: y } = box;
            requireView([width, height, x, y].every(Number.isFinite) && width >= 1 && height >= 1);
            const scale = Math.min(1, 1280 / width, 1280 / height);
            const { data } = await send("Page.captureScreenshot", { format: "jpeg", quality: 65,
              captureBeyondViewport: false, fromSurface: true, clip: { x, y, width, height, scale } });
            return { frame: picture(data), width, height };
          }
          if (action === "input") await input(view, events, send);
          else await release(view, send);
        }, "working tab", false);
        if (action === "frame") {
          await pinned();
          locks.views.set(tabId, { serverId, documentId, width: result.width, height: result.height, held: current && view.held });
          return result.frame;
        }
      }
      if (action === "back") {
        const frames = await chrome.webNavigation.getAllFrames({ tabId });
        const checks = await controller.executeScripting({ tabId, allFrames: true }, { world: "ISOLATED", func: clearForHandBack });
        const after = await chrome.webNavigation.getAllFrames({ tabId });
        requireView(frames.some(f => f.frameId === 0 && f.documentId === documentId) &&
          checks.every(c => c.result === true) && [...frames, ...after].every(f =>
            f.documentId && checks.some(c => c.documentId === f.documentId)));
        await pinned();
        for (const refs of locks.refMaps) refs.delete(tabId);
        await chrome.storage.session.remove(controlKey(tabId));
      }
      if (action !== "input") locks.views.delete(tabId);
      return { ok: true };
    }, serverId);
  } catch {
    // CDP error messages can contain the entire Input.insertText payload.
    throw new Error("Working tab unavailable or protected.");
  } finally {
    clearEvents(events);
  }
}
