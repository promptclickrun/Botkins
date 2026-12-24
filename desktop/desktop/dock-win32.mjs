// Windows keeps a window that is always on top above an app in full screen. The shell tells the
// taskbar and the other bars registered with it when such an app comes and goes, so the dock's window
// registers as one of them, reserving no room, and hears it too (desktop/dock-window.mjs). It tells a
// new bar nothing of an app that has the screen already, so that one is waited out before registering.
import { createRequire } from "node:module";

const ABM_NEW = 0;
const ABM_REMOVE = 1;
const ABN_FULLSCREENAPP = 2;
const MONITOR_DEFAULTTONEAREST = 2;
const GWL_STYLE = -16;
/** A title bar and its frame: a maximized window has them, one in full screen doesn't. */
const WS_CAPTION = 0x00c00000;
/** The desktop covers the screen too, and is no app. */
const DESKTOP = ["Progman", "WorkerW"];
/** The message the shell sends a registered bar, in the range an app chooses for itself (WM_APP). */
export const APPBAR_NOTICE = 0x8000 + 0x1b0;
/** How often a dock that came up beside an app in full screen looks whether that is gone. */
export const LOOK_MS = 2000;

/** () → whether the window in front has its whole screen, as a video or a game in full screen does. */
function screenTaken(koffi, rect) {
  const user = koffi.load("user32.dll");
  const info = koffi.struct({ cbSize: "uint32_t", rcMonitor: rect, rcWork: rect, dwFlags: "uint32_t" });
  const front = user.func("GetForegroundWindow", "intptr_t", []);
  const bounds = user.func("GetWindowRect", "bool", ["intptr_t", koffi.out(koffi.pointer(rect))]);
  const screenOf = user.func("MonitorFromWindow", "intptr_t", ["intptr_t", "uint32_t"]);
  const about = user.func("GetMonitorInfoW", "bool", ["intptr_t", koffi.inout(koffi.pointer(info))]);
  const style = user.func("GetWindowLongW", "int32_t", ["intptr_t", "int32_t"]);
  const kind = user.func("GetClassNameW", "int32_t", ["intptr_t", koffi.out("uint8_t *"), "int32_t"]);
  return () => {
    const window = front(), at = {}, screen = { cbSize: koffi.sizeof(info) }, name = Buffer.alloc(128);
    if (!window || !bounds(window, at) || !about(screenOf(window, MONITOR_DEFAULTTONEAREST), screen)) return false;
    const whole = screen.rcMonitor;
    if (at.left > whole.left || at.top > whole.top || at.right < whole.right || at.bottom < whole.bottom) return false;
    if ((style(window, GWL_STYLE) & WS_CAPTION) === WS_CAPTION) return false;
    return !DESKTOP.includes(name.toString("utf16le", 0, kind(window, name, 64) * 2));
  };
}

/**
 * Calls `covered(true)` when an app takes the whole screen and `covered(false)` when it gives it back.
 * Returns how to stop. `koffi` reaches the system's own shell32 and user32.
 */
export function fullScreenNotices(window, covered, { koffi = createRequire(import.meta.url)("koffi"), later = setTimeout, cancel = clearTimeout } = {}) {
  const shell = koffi.load("shell32.dll");
  const rect = koffi.struct({ left: "int32_t", top: "int32_t", right: "int32_t", bottom: "int32_t" });
  const appBar = koffi.struct({ cbSize: "uint32_t", hWnd: "intptr_t", uCallbackMessage: "uint32_t", uEdge: "uint32_t", rc: rect, lParam: "intptr_t" });
  const send = shell.func("SHAppBarMessage", "uintptr_t", ["uint32_t", koffi.inout(koffi.pointer(appBar))]);
  const taken = screenTaken(koffi, rect);
  const handle = window.getNativeWindowHandle();
  const data = {
    cbSize: koffi.sizeof(appBar),
    hWnd: handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0)),
    uCallbackMessage: APPBAR_NOTICE,
    uEdge: 0,
    rc: { left: 0, top: 0, right: 0, bottom: 0 },
    lParam: 0,
  };
  // Both words arrive as the bytes of a pointer; what matters fits in the first four.
  window.hookWindowMessage(APPBAR_NOTICE, (wParam, lParam) => {
    if (wParam.readUInt32LE(0) === ABN_FULLSCREENAPP) covered(lParam.readUInt32LE(0) !== 0);
  });
  let looking = null;
  const register = (waited) => {
    if (taken()) {
      if (!waited) covered(true);
      looking = later(() => register(true), LOOK_MS);
      return;
    }
    looking = null;
    send(ABM_NEW, data);
    if (waited) covered(false);
  };
  register(false);
  return () => {
    if (looking === null) send(ABM_REMOVE, data);
    else cancel(looking);
    if (!window.isDestroyed()) window.unhookWindowMessage(APPBAR_NOTICE);
  };
}
