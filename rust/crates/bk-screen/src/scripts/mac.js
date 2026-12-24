
ObjC.import("AppKit");
ObjC.import("ApplicationServices");
ObjC.import("CoreGraphics");
ObjC.import("Foundation");
ObjC.bindFunction("CGEventKeyboardSetUnicodeString", ["void", ["void *", "unsigned long", "void *"]]);

var FLAG = { cmd: 0x100000, super: 0x100000, ctrl: 0x40000, alt: 0x80000, shift: 0x20000 };
var NAMED = { enter: 36, tab: 48, space: 49, backspace: 51, escape: 53, "delete": 117, home: 115, end: 119, pageup: 116, pagedown: 121, left: 123, right: 124, down: 125, up: 126 };
var CODE = { a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30,
  o: 31, u: 32, "[": 33, i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40, ";": 41, ",": 43, "/": 44, n: 45, m: 46, ".": 47, "`": 50 };
CODE[String.fromCharCode(92)] = 42;

function frameOf(index) {
  var screens = $.NSScreen.screens;
  var count = Number(screens.count);
  var n = Math.min(Math.max(Math.floor(Number(index)) || 1, 1), count) - 1;
  // Cocoa measures up from the bottom of the main display; events are placed down from its top.
  var top = screens.objectAtIndex(0).frame.size.height;
  var f = screens.objectAtIndex(n).frame;
  return { x: f.origin.x, y: top - f.origin.y - f.size.height, w: f.size.width, h: f.size.height };
}
function at(f, e) {
  return { x: f.x + Math.min(e.x * f.w, f.w - 1), y: f.y + Math.min(e.y * f.h, f.h - 1) };
}
function post(ev) { $.CGEventPost($.kCGHIDEventTap, ev); }
function pause(seconds) { $.NSThread.sleepForTimeInterval(seconds); }
function mouse(type, p, button, clicks) {
  var ev = $.CGEventCreateMouseEvent(null, type, p, button);
  if (clicks) $.CGEventSetIntegerValueField(ev, $.kCGMouseEventClickState, clicks);
  post(ev);
}
function keyEvent(code, flags, down) {
  var ev = $.CGEventCreateKeyboardEvent(null, code, down);
  if (flags) $.CGEventSetFlags(ev, flags);
  post(ev);
}
function tap(code, flags) { keyEvent(code, flags, true); pause(0.004); keyEvent(code, flags, false); pause(0.004); }
function sendChunk(chunk) {
  var data = $.NSString.stringWithString(chunk).dataUsingEncoding(0x94000100);
  [true, false].forEach(function (down) {
    var ev = $.CGEventCreateKeyboardEvent(null, 0, down);
    $.CGEventKeyboardSetUnicodeString(ev, chunk.length, data.bytes);
    post(ev);
  });
  pause(0.004);
}
function typeText(text) {
  var chunk = "";
  Array.from(text).forEach(function (ch) {
    if (chunk.length + ch.length > 20) { sendChunk(chunk); chunk = ""; }
    chunk += ch;
  });
  if (chunk) sendChunk(chunk);
}
function click(f, e, down, up, button, count) {
  var p = at(f, e);
  mouse($.kCGEventMouseMoved, p, button);
  for (var i = 1; i <= count; i++) { mouse(down, p, button, i); pause(0.01); mouse(up, p, button, i); pause(0.01); }
}
function act(e, f) {
  var L = $.kCGMouseButtonLeft;
  if (e.type === "move") mouse(e.drag ? $.kCGEventLeftMouseDragged : $.kCGEventMouseMoved, at(f, e), L);
  else if (e.type === "down") { var d = at(f, e); mouse($.kCGEventMouseMoved, d, L); mouse($.kCGEventLeftMouseDown, d, L, 1); }
  else if (e.type === "up") mouse($.kCGEventLeftMouseUp, at(f, e), L, 1);
  else if (e.type === "click") click(f, e, $.kCGEventLeftMouseDown, $.kCGEventLeftMouseUp, L, 1);
  else if (e.type === "doubleClick") click(f, e, $.kCGEventLeftMouseDown, $.kCGEventLeftMouseUp, L, 2);
  else if (e.type === "rightClick") click(f, e, $.kCGEventRightMouseDown, $.kCGEventRightMouseUp, $.kCGMouseButtonRight, 1);
  else if (e.type === "scroll") {
    mouse($.kCGEventMouseMoved, at(f, e), L);
    // Positive means right and down, like the web's wheel; the system counts the other way.
    post($.CGEventCreateScrollWheelEvent2(null, $.kCGScrollEventUnitPixel, 2, -e.dy, -e.dx, 0));
  } else if (e.type === "text") typeText(e.text);
  else if (e.type === "key") {
    var flags = 0;
    (e.modifiers || []).forEach(function (m) { flags |= FLAG[m]; });
    var code = NAMED[e.key];
    if (code === undefined) {
      var lower = e.key.toLowerCase();
      code = CODE[lower];
      if (code !== undefined && lower !== e.key) flags |= FLAG.shift;
    }
    if (code === undefined) typeText(e.key); else tap(code, flags);
  }
}
function run(argv) {
  var job = JSON.parse(argv[0]);
  var trusted = $.AXIsProcessTrusted();
  if (job.action === "info") {
    var main = frameOf(1);
    return JSON.stringify({ accessibility: !!trusted, width: main.w, height: main.h });
  }
  if (!trusted) return JSON.stringify({ error: "accessibility" });
  var f = frameOf(job.display);
  for (var i = 0; i < job.events.length; i++) act(job.events[i], f);
  return JSON.stringify({ ok: true });
}
