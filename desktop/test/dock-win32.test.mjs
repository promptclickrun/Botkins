// What the dock hears from Windows about apps in full screen (desktop/dock-win32.mjs), with a
// stand-in for shell32 and user32. The real ones run in test/dock-smoke.mjs on Windows.
import assert from "node:assert/strict";
import test from "node:test";
import { APPBAR_NOTICE, fullScreenNotices, LOOK_MS } from "../desktop/dock-win32.mjs";

const SCREEN = { left: 0, top: 0, right: 1920, bottom: 1080 };
/** The window in front: an app's, in full screen, unless a test says otherwise. */
const FULL = { at: SCREEN, style: 0x16000000, name: "Chrome_WidgetWin_1" };
const PLAIN = { at: { left: 100, top: 100, right: 900, bottom: 700 }, style: 0x14cf0000, name: "Notepad" };

function lab(front = PLAIN) {
  const sent = [], heard = [], timers = [];
  const at = { hook: null, front };
  const answers = {
    GetForegroundWindow: () => 7,
    GetWindowRect: (_, rect) => !!Object.assign(rect, at.front.at),
    MonitorFromWindow: () => 1,
    GetMonitorInfoW: (_, info) => !!Object.assign(info, { rcMonitor: SCREEN }),
    GetWindowLongW: () => at.front.style,
    GetClassNameW: (_, buffer) => buffer.write(at.front.name, "utf16le") / 2,
    SHAppBarMessage: (message, data) => sent.push([message, data.hWnd, data.uCallbackMessage]),
  };
  const koffi = {
    struct: (fields) => fields,
    pointer: (type) => type,
    inout: (type) => type,
    out: (type) => type,
    sizeof: () => 48,
    load: () => ({ func: (name) => answers[name] }),
  };
  const window = {
    getNativeWindowHandle: () => Buffer.from([0x34, 0x12, 0, 0, 0, 0, 0, 0]),
    hookWindowMessage: (message, fn) => (at.hook = { message, fn }),
    unhookWindowMessage: () => (at.hook = null),
    isDestroyed: () => false,
  };
  const stop = fullScreenNotices(window, (covered) => heard.push(covered), { koffi, later: (fn, ms) => timers.push({ fn, ms }), cancel: (id) => (timers[id - 1] = null) });
  return { sent, heard, timers, at, stop };
}
const word = (value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32LE(value);
  return bytes;
};
const NEW = [0, 0x1234n, APPBAR_NOTICE], REMOVE = [1, 0x1234n, APPBAR_NOTICE];

test("it registers as a bar, hears full screen come and go, and unregisters", () => {
  const t = lab();
  assert.equal(t.at.hook.message, APPBAR_NOTICE);
  assert.deepEqual([t.sent, t.heard, t.timers], [[NEW], [], []]);
  t.at.hook.fn(word(2), word(1));
  t.at.hook.fn(word(1), word(1));
  t.at.hook.fn(word(2), word(0));
  assert.deepEqual(t.heard, [true, false]);
  t.stop();
  assert.equal(t.at.hook, null);
  assert.deepEqual(t.sent, [NEW, REMOVE]);
});

test("an app that had the screen before the dock came is waited out, and only then does it register", () => {
  const t = lab(FULL);
  assert.deepEqual([t.sent, t.heard, t.timers.map((one) => one.ms)], [[], [true], [LOOK_MS]]);
  t.timers[0].fn();
  assert.deepEqual([t.sent, t.heard, t.timers.length], [[], [true], 2], "still there: said once, looked at again");
  t.at.front = PLAIN;
  t.timers[1].fn();
  assert.deepEqual([t.sent, t.heard, t.timers.length], [[NEW], [true, false], 2], "gone: no more looking");
  t.stop();
  assert.deepEqual(t.sent, [NEW, REMOVE]);
});

test("stopped while it waits, nothing of it is left", () => {
  const t = lab(FULL);
  t.stop();
  assert.deepEqual([t.sent, t.timers, t.at.hook], [[], [null], null]);
});

test("a maximized window and the desktop are no app in full screen", () => {
  // Maximized with the taskbar hidden, it reaches past every edge, and keeps its title bar.
  const maximized = { at: { left: -8, top: -8, right: 1928, bottom: 1088 }, style: 0x17cf0000, name: "Notepad" };
  for (const front of [maximized, { ...FULL, name: "Progman" }, { ...FULL, name: "WorkerW" }, { ...FULL, at: { ...SCREEN, bottom: 1040 } }]) assert.deepEqual(lab(front).heard, [], JSON.stringify(front));
});
