// What the dock hears from the Windows shell about apps in full screen (desktop/dock-win32.mjs), with
// a stand-in for shell32. The real one runs in test/dock-smoke.mjs on Windows.
import assert from "node:assert/strict";
import test from "node:test";
import { APPBAR_NOTICE, fullScreenNotices } from "../desktop/dock-win32.mjs";

/** shell32 as far as the dock asks it. `busy` is its answer to what the screen is doing now. */
function lab({ busy = 5 } = {}) {
  const sent = [], heard = [];
  const at = { hook: null };
  const koffi = {
    struct: (fields) => fields,
    pointer: (type) => type,
    inout: (type) => type,
    out: (type) => type,
    sizeof: () => 48,
    load: (library) => ({
      func: (name) => name === "SHQueryUserNotificationState"
        ? (state) => ((state[0] = busy), 0)
        : (message, data) => sent.push([library, name, message, data.hWnd, data.uCallbackMessage]),
    }),
  };
  const window = {
    getNativeWindowHandle: () => Buffer.from([0x34, 0x12, 0, 0, 0, 0, 0, 0]),
    hookWindowMessage: (message, fn) => (at.hook = { message, fn }),
    unhookWindowMessage: () => (at.hook = null),
    isDestroyed: () => false,
  };
  const stop = fullScreenNotices(window, (covered) => heard.push(covered), { koffi });
  return { sent, heard, at, stop };
}
const word = (value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32LE(value);
  return bytes;
};

test("it registers as a bar, hears full screen come and go, and unregisters", () => {
  const t = lab();
  assert.equal(t.at.hook.message, APPBAR_NOTICE);
  assert.deepEqual(t.heard, []);
  t.at.hook.fn(word(2), word(1));
  t.at.hook.fn(word(1), word(1));
  t.at.hook.fn(word(2), word(0));
  assert.deepEqual(t.heard, [true, false]);
  t.stop();
  assert.equal(t.at.hook, null);
  assert.deepEqual(t.sent, [["shell32.dll", "SHAppBarMessage", 0, 0x1234n, APPBAR_NOTICE], ["shell32.dll", "SHAppBarMessage", 1, 0x1234n, APPBAR_NOTICE]]);
});

test("an app or a game that had the screen before the dock came is heard of at once", () => {
  for (const busy of [2, 3]) assert.deepEqual(lab({ busy }).heard, [true], String(busy));
  // Quiet hours and presentation settings are no app in full screen.
  for (const busy of [1, 4, 5, 6, 7]) assert.deepEqual(lab({ busy }).heard, [], String(busy));
});
