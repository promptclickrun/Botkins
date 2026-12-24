// Windows keeps a window that is always on top above an app in full screen. The shell tells the
// taskbar and the other bars registered with it when such an app comes and goes, so the dock's window
// registers as one of them, reserving no room, and hears it too (desktop/dock-window.mjs). No timer.
import { createRequire } from "node:module";

const ABM_NEW = 0;
const ABM_REMOVE = 1;
const ABN_FULLSCREENAPP = 2;
/** What the shell calls a full-screen app and a full-screen game. */
const FULL_SCREEN = [2, 3];
/** The message the shell sends a registered bar, in the range an app chooses for itself (WM_APP). */
export const APPBAR_NOTICE = 0x8000 + 0x1b0;

/**
 * Calls `covered(true)` when an app takes the whole screen and `covered(false)` when it gives it back.
 * Returns how to stop. `koffi` reaches the system's own shell32.
 */
export function fullScreenNotices(window, covered, { koffi = createRequire(import.meta.url)("koffi") } = {}) {
  const shell = koffi.load("shell32.dll");
  const rect = koffi.struct({ left: "int32_t", top: "int32_t", right: "int32_t", bottom: "int32_t" });
  const appBar = koffi.struct({ cbSize: "uint32_t", hWnd: "intptr_t", uCallbackMessage: "uint32_t", uEdge: "uint32_t", rc: rect, lParam: "intptr_t" });
  const send = shell.func("SHAppBarMessage", "uintptr_t", ["uint32_t", koffi.inout(koffi.pointer(appBar))]);
  const ask = shell.func("SHQueryUserNotificationState", "int32_t", [koffi.out(koffi.pointer("int32_t"))]);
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
  send(ABM_NEW, data);
  // The shell tells of a change only. An app that had the screen before the dock came is asked about once.
  const now = [0];
  if (ask(now) === 0 && FULL_SCREEN.includes(now[0])) covered(true);
  return () => {
    send(ABM_REMOVE, data);
    if (!window.isDestroyed()) window.unhookWindowMessage(APPBAR_NOTICE);
  };
}
