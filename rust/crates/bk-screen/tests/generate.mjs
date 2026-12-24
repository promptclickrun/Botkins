// Writes tests/golden/*.json from the real desktop/link modules. Run from the repository root:
//   node rust/crates/bk-screen/tests/generate.mjs
// The Rust tests replay these files; they never run JavaScript themselves. Nothing here touches a real screen: tools are stand-in scripts
// in a temporary folder, and an input injector only records what it was given.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../../..");
const load = (path) => import(pathToFileURL(join(root, "desktop/desktop", path)).href);
const input = await load("link/input.mjs");
const screenModule = await load("link/screen.mjs");
const screenshare = await load("screenshare.mjs");
const x11 = await load("host/x11screen.mjs");
const video = await load("host/screen-video.mjs");
const { Screen } = screenModule;
const out = join(here, "golden");
mkdirSync(out, { recursive: true });

const hex = (buf) => Buffer.from(buf).toString("hex");
const attempt = (fn) => {
  try {
    return { ok: fn() ?? null };
  } catch (error) {
    return { error: String(error.message) };
  }
};
const attemptAsync = async (fn) => {
  try {
    return { ok: (await fn()) ?? null };
  } catch (error) {
    return { error: String(error.message) };
  }
};
const reps = new Map();
const rep = (unit, n, head = "", tail = "") => {
  const text = head + unit.repeat(n) + tail;
  reps.set(text, { $rep: [head, unit, n, tail] });
  return text;
};
const write = (name, value) => writeFileSync(join(out, name + ".json"), JSON.stringify(value, (_k, item) => (typeof item === "string" && item.length >= 100 && reps.has(item) ? reps.get(item) : item)));

// ---------- cleanEvents ----------
const p = (type, x = 0.5, y = 0.5, more = {}) => ({ type, x, y, ...more });
const eventCases = [
  [[], false], [[p("move")], false], [[p("move")], true], [[p("down"), p("move"), p("move"), p("up")], false], [[p("down"), p("move")], false], [[p("move"), p("down"), p("click")], true],
  [[p("click"), p("move")], true], [[p("doubleClick"), p("move")], true], [[p("rightClick"), p("move")], true], [[p("up"), p("move")], true],
  [[p("move", -1, 2)], false], [[p("move", 0, 1)], false], [[p("move", 0.123456789, 0.987654321)], false], [[p("move", "0.5", 0.5)], false], [[p("move", null, 0.5)], false], [[{ type: "move", y: 0.5 }], false],
  [[{ type: "move", x: 0.5 }], false], [[p("move", 1e-300, 1 - 1e-16)], false], [[p("move", true, 0)], false], [[p("move", [0.5], 0)], false],
  [[{ type: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 120 }], false], [[{ type: "scroll", x: 0.5, y: 0.5, dx: 1500, dy: -1500 }], false], [[{ type: "scroll", x: 0.5, y: 0.5, dx: 0.5, dy: -0.5 }], false],
  [[{ type: "scroll", x: 0.5, y: 0.5, dx: 1.5, dy: -1.5 }], false], [[{ type: "scroll", x: 0.5, y: 0.5, dx: 2.4999, dy: 2.5 }], false], [[{ type: "scroll", x: 0.5, y: 0.5, dx: "1", dy: 1 }], false],
  [[{ type: "scroll", x: 0.5, y: 0.5, dx: 1 }], false], [[{ type: "scroll", x: 2, y: -2, dx: 1, dy: 1 }], false],
  [[{ type: "text", text: "hello" }], false], [[{ type: "text", text: "" }], false], [[{ type: "text", text: "\n" }], false], [[{ type: "text", text: "a\nb" }], false], [[{ type: "text", text: "a\r\nb\rc" }], false],
  [[{ type: "text", text: "a\tb\n\tc\t" }], false], [[{ type: "text", text: "a\u0000b\u0001c\u0008d\u000be\u000cf\u001fg\u007fh" }], false], [[{ type: "text", text: "tab\t\tdouble" }], false],
  [[{ type: "text", text: "\n\n" }], false], [[{ type: "text", text: "caf\u00e9 \ud83d\ude00" }], false], [[{ type: "text", text: rep("a", 2000) }], false], [[{ type: "text", text: rep("a", 2001) }], false],
  [[{ type: "text", text: rep("\ud83d\ude00", 1000) }], false], [[{ type: "text", text: rep("\ud83d\ude00", 1001) }], false], [[{ type: "text", text: 5 }], false], [[{ type: "text" }], false], [[{ type: "text", text: null }], false],
  [[{ type: "text", text: "\u0080\u0085\u009f\u00a0\u2028" }], false],
  [[{ type: "key", key: "enter" }], false], [[{ type: "key", key: "ENTER" }], false], [[{ type: "key", key: "PageUp" }], false], [[{ type: "key", key: "a" }], false], [[{ type: "key", key: "A", modifiers: ["cmd"] }], false],
  [[{ type: "key", key: "c", modifiers: ["cmd", "cmd", "shift"] }], false], [[{ type: "key", key: "c", modifiers: ["cmd", "ctrl"] }], false], [[{ type: "key", key: "c", modifiers: [] }], false],
  [[{ type: "key", key: "c", modifiers: null }], false], [[{ type: "key", key: "c", modifiers: "cmd" }], false], [[{ type: "key", key: "c", modifiers: ["meta"] }], false], [[{ type: "key", key: "c", modifiers: ["cmd", "ctrl", "alt", "shift", "super"] }], false],
  [[{ type: "key", key: "c", modifiers: ["cmd", "ctrl", "alt", "shift", "super", "cmd"] }], false], [[{ type: "key", key: "c", modifiers: [5] }], false],
  [[{ type: "key", key: "\u00e9" }], false], [[{ type: "key", key: "\ud83d\ude00" }], false], [[{ type: "key", key: "ab" }], false], [[{ type: "key", key: "" }], false], [[{ type: "key", key: " " }], false],
  [[{ type: "key", key: "\u0000" }], false], [[{ type: "key", key: "\u007f" }], false], [[{ type: "key", key: "\u0085" }], false], [[{ type: "key", key: "\u00a0" }], false], [[{ type: "key", key: 5 }], false], [[{ type: "key", key: null }], false],
  [[{ type: "key" }], false], [[{ type: "key", key: "." }], false], [[{ type: "key", key: "\\" }], false], [[{ type: "key", key: "`", modifiers: ["alt"] }], false], [[{ type: "key", key: "1", modifiers: ["super", "ctrl"] }], false],
  [[{ type: "key", key: "\u0130" }], false],
  [[{ type: "wiggle" }], false], [[{}], false], [[null], false], [["move"], false], [[5], false], [[[]], false], [[{ type: ["move"], x: 0, y: 0 }], false], [[{ type: "Move", x: 0, y: 0 }], false],
  [[p("move"), { type: "wiggle" }], false], [[p("move"), { type: "key", key: "enter" }, { type: "text", text: "x\ny" }], false],
  [Array.from({ length: 64 }, () => p("move")), false], [Array.from({ length: 65 }, () => p("move")), false], [Array.from({ length: 64 }, () => ({ type: "text", text: "a\nb\tc" })), false],
  [null, false], [undefined, false], ["move", false], [{}, false], [{ length: 1 }, false], [5, false],
];
const cleaned = eventCases.map(([events, pressed]) => ({ events: events === undefined ? null : events, pressed, ...attempt(() => input.cleanEvents(events, pressed)) }));
write("input-clean", cleaned);

const bounds = [{ width: 1920, height: 1080 }, { x: 100, y: 50, width: 800, height: 600 }, { width: 1, height: 1 }, { x: -1920, y: 0, width: 1920, height: 1080 }, { width: 2, height: 2 }];
const xdotool = [];
for (const row of cleaned) {
  if (!row.ok || !row.ok.events.length) continue;
  for (const box of row.ok.events.length <= 2 ? [bounds[0], bounds[1], bounds[3]] : bounds.slice(0, 1)) xdotool.push({ events: row.ok.events, bounds: { x: 0, y: 0, ...box }, commands: input.xdotoolCommands(row.ok.events, box) });
}
write("input-xdotool", xdotool);
write("input-scripts", { mac: input.MAC_SCRIPT, winTypes: input.WIN_TYPES, win: input.WIN_SCRIPT });

// ---------- jpegSize ----------
const sof = (marker, h, w, pre = []) => Buffer.from([0xff, 0xd8, ...pre, 0xff, marker, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
const app0 = [0xff, 0xe0, 0, 16, ...Array(14).fill(0)];
const jpegs = {
  "SOF0": sof(0xc0, 400, 640), "SOF1": sof(0xc1, 1, 2), "SOF2 progressive": sof(0xc2, 1080, 1920), "SOF3": sof(0xc3, 5, 6), "SOF15": sof(0xcf, 7, 8), "after APP0": sof(0xc0, 300, 500, app0),
  "after two segments": sof(0xc0, 9, 10, [...app0, 0xff, 0xdb, 0, 4, 0, 0]), "DHT is skipped, SOF after": sof(0xc0, 11, 12, [0xff, 0xc4, 0, 4, 0, 0]), "DAC is skipped": sof(0xc0, 13, 14, [0xff, 0xcc, 0, 4, 0, 0]),
  "JPG marker C8 is skipped": sof(0xc0, 15, 16, [0xff, 0xc8, 0, 4, 0, 0]), "wide": sof(0xc0, 65535, 65535), "zero size": sof(0xc0, 0, 0),
  "empty": Buffer.alloc(0), "one byte": Buffer.from([0xff]), "only SOI": Buffer.from([0xff, 0xd8]), "short after SOI": Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0]), "exactly 11": Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 1, 0, 2, 0]),
  "exactly 12": Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 1, 0, 2, 0, 0]), "not a marker": Buffer.from([0xff, 0xd8, 0x00, 0xc0, 0, 17, 8, 1, 0, 2, 0, 0, 0]), "text": Buffer.from("not a picture at all, really"),
  "zero length segment": Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xc0, 0, 17, 8, 0, 3, 0, 4, 1, 1, 1]), "SOS first": Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 12, 1, 1, 1, 1, 1, 1, 1, 1]),
  "marker D8 after SOI": Buffer.from([0xff, 0xd8, 0xff, 0xd8, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0]),
};
write("jpeg-size", Object.entries(jpegs).map(([name, bytes]) => ({ name, bytes: hex(bytes), ...attempt(() => screenModule.jpegSize(bytes)) })));

// ---------- captureCommand and videoLimits ----------
const captureRows = [];
for (const tool of ["ffmpeg", "import", "convert"]) {
  for (const display of [":0", ":20.1"]) {
    for (const width of [2, 1280]) {
      for (const quality of [null, 0, 1, 30, 33.5, 60, 85, 100, 150, -5, 49.5, 0.4, 0.5, "x"]) captureRows.push({ tool, display, width, quality, args: x11.captureCommand(tool, { display, width, quality }) });
    }
  }
}
write("capture-command", captureRows);
const AVC_42 = 'video/mp4; codecs="avc1.42C02A"', AVC_31 = 'video/mp4; codecs="avc1.42C01F"', VP8 = 'video/webm; codecs="vp8"';
const limits = [];
for (const mime of [AVC_42, AVC_31, VP8]) {
  for (const maxWidth of [null, 0, 2, 1279.9, 1920, -5, "x"]) {
    for (const fps of [null, 0, 0.4, 24, 31, 61]) limits.push({ mime, maxWidth, fps, limits: video.videoLimits(mime, maxWidth, fps) });
  }
}
write("video-limits", limits);

// ---------- screenStatus ----------
const devices = [{ id: "d1", person: "Ada" }, { id: "d2" }, { id: "d3", person: "" }, { id: "d4", person: "Grace", name: "Phone" }];
const statuses = [
  undefined, null, {}, { mode: "view" }, { mode: "control" }, { mode: "off" }, { mode: "root" }, { mode: 5 }, { mode: "view", viewers: [] }, { mode: "view", viewers: "x" },
  { mode: "view", viewers: [{ deviceId: "d1", name: "Phone", since: 5 }, { deviceId: "d2", name: "Tablet" }, { deviceId: "d3" }, { deviceId: "d9" }, { deviceId: "d4", name: "Old" }, { name: "x" }] },
  { mode: "control", setBy: { deviceId: "d1", name: "Phone", at: 1 }, viewers: [] }, { mode: "control", setBy: null }, { mode: "control", setBy: "x" }, { mode: "control", setBy: {} }, { mode: "control", setBy: 0 },
  { mode: "view", setBy: { deviceId: "d4" } },
];
const grants = [{ system: true, screenRecording: true, accessibility: false }, { system: false, screenRecording: true, accessibility: true }, { system: true, screenRecording: false, accessibility: true }];
write("screen-status", statuses.flatMap((status) => grants.map((granted) => ({ status: status === undefined ? null : status, granted, devices, out: screenshare.screenStatus(status, { granted: () => granted }, devices) }))));

// ---------- the stand-in tools, run by the X11 source ----------
const jpegBytes = sof(0xc0, 480, 640);
const tools = mkdtempSync(join(tmpdir(), "botkins-screen-golden-"));
const logs = join(tools, "logs");
mkdirSync(logs);
writeFileSync(join(tools, "frame.jpg"), jpegBytes);
const script = (name, body) => {
  writeFileSync(join(tools, name), "#!/bin/sh\n" + body + "\n");
  chmodSync(join(tools, name), 0o755);
};
const logArgs = (name) => `printf '%s\\n' "$@" > ${logs}/${name}.args; printf '%s\\n' "$DISPLAY|$XAUTHORITY" > ${logs}/${name}.env`;
script("ffmpeg", `${logArgs("ffmpeg")}\ncase "$*" in *image2pipe*) cat ${tools}/frame.jpg;; *) printf 'FRAGMENT'; exec sleep 30;; esac`);
script("import", `${logArgs("import")}\ncat ${tools}/frame.jpg`);
script("xdotool", `${logArgs("xdotool")}\ncase "$1" in getdisplaygeometry) echo "1920 1080";; getmouselocation) printf 'X=960\\nY=540\\nSCREEN=0\\nWINDOW=123\\n1920 1080\\n';; esac`);
const readLog = (name) => readFileSync(join(logs, name), "utf8");
const x11Rows = {};
try {
  const screen = x11.x11Screen({ display: ":20.0", xauthority: "/tmp/x-auth", dirs: [tools] });
  x11Rows.displays = await screen.displays();
  x11Rows.geometryArgs = readLog("xdotool.args");
  x11Rows.pointer = await screen.pointer();
  x11Rows.pointerArgs = readLog("xdotool.args");
  const shot = await screen.capture({ display: "1", maxWidth: 800, quality: 70 });
  x11Rows.capture = { jpeg: hex(shot.jpeg), width: shot.width, height: shot.height, args: readLog("ffmpeg.args"), env: readLog("ffmpeg.env") };
  const videos = [];
  for (const [mimeTypes, maxWidth, fps] of [[[AVC_42], 1600, 60], [[AVC_31], 1600, 60], [[VP8, AVC_31, AVC_42], 640, 15], [[AVC_42], null, null], [[AVC_31], 100, 0.4]]) {
    const media = await screen.openVideo({ display: "1", mimeTypes, maxWidth, fps, signal: new AbortController().signal });
    videos.push({ mimeTypes, maxWidth, fps, mimeType: media.mimeType, first: hex(await media.read()), args: readLog("ffmpeg.args") });
    media.close();
  }
  x11Rows.videos = videos;
  x11Rows.videoRefusals = [];
  for (const options of [{ display: "2", mimeTypes: [AVC_42] }, { display: "1", mimeTypes: [VP8] }, { display: "1", mimeTypes: [] }, { display: "1" }]) {
    x11Rows.videoRefusals.push({ display: options.display, mimeTypes: options.mimeTypes ?? null, ...(await attemptAsync(() => screen.openVideo({ ...options, signal: new AbortController().signal }))) });
  }
  x11Rows.permissions = await screen.permissions();
  x11Rows.granted = screen.granted();
  const bare = x11.x11Screen({ display: ":1", dirs: [tools] });
  await bare.capture({ display: "1", maxWidth: 100, quality: 60 });
  x11Rows.bareEnv = readLog("ffmpeg.env");
  x11Rows.badDisplay = await attemptAsync(() => screen.capture({ display: "2", maxWidth: 100, quality: 60 }));
  const none = x11.x11Screen({ display: ":1", dirs: [join(tools, "nothing")] });
  x11Rows.noTools = { capture: await attemptAsync(() => none.capture({ display: "1", maxWidth: 100, quality: 60 })), displays: await attemptAsync(() => none.displays()), pointer: await none.pointer(), video: none.openVideo === undefined };
} finally {
  // Left for the replay below.
}
write("x11-tools", x11Rows);

// ---------- Screen: info, input and frames, against a stand-in source ----------
const dirsWithXdotool = join(tools, "with-xdotool");
mkdirSync(dirsWithXdotool);
writeFileSync(join(dirsWithXdotool, "xdotool"), "#!/bin/sh\n");
chmodSync(join(dirsWithXdotool, "xdotool"), 0o755);
const emptyDir = join(tools, "empty");
mkdirSync(emptyDir);

const sourceFor = (desc) => {
  if (!desc) return undefined;
  const adapter = {};
  adapter.displays = async () => {
    if (typeof desc.displays === "string") throw new Error(desc.displays);
    return desc.displays;
  };
  if (desc.permissions !== undefined) adapter.permissions = async () => { if (desc.permissions === "throws") throw new Error("no"); return desc.permissions; };
  if (desc.video) adapter.openVideo = async () => ({ mimeType: VP8, read: async () => Buffer.from("x"), close() {} });
  if (desc.pointer !== undefined) adapter.pointer = async () => { if (desc.pointer === "throws") throw new Error("no"); return desc.pointer; };
  if (desc.superKey) adapter.superKey = true;
  if (desc.bounds) adapter.inputBounds = (id) => { const found = desc.bounds[id]; if (!found) throw new (class extends Error {})("The coordinates for that display are unavailable."); return found; };
  adapter.capture = async (request) => {
    const planned = desc.captures?.shift?.();
    if (planned === undefined) return { jpeg: jpegBytes, width: 640, height: 480 };
    if (typeof planned === "string") throw new Error(planned);
    return { jpeg: Buffer.from(planned.jpeg, "hex"), width: planned.width, height: planned.height };
  };
  return adapter;
};
const two = [{ id: "1", label: "Main", width: 1920, height: 1080, primary: true }, { id: "2", label: "Side", width: 800, height: 600 }];
const infoCases = [];
const addInfo = (c) => infoCases.push({ name: JSON.stringify(c).slice(0, 80), mode: "view", platform: "linux", override: true, xdotool: true, wayland: false, includePointer: false, ...c });
for (const mode of ["off", "view", "control"]) {
  addInfo({ mode, adapter: null });
  addInfo({ mode, adapter: { displays: two } });
  addInfo({ mode, adapter: { displays: [] } });
  addInfo({ mode, adapter: { displays: "boom" } });
  addInfo({ mode, adapter: { displays: two, permissions: { screenRecording: false, accessibility: true } } });
  addInfo({ mode, adapter: { displays: two, permissions: { screenRecording: true, accessibility: false } } });
  addInfo({ mode, adapter: { displays: two, permissions: { accessibility: false } } });
  addInfo({ mode, adapter: { displays: two, permissions: { screenRecording: true, accessibility: true } }, video: true });
  addInfo({ mode, adapter: { displays: two, permissions: "throws" } });
  addInfo({ mode, adapter: { displays: two, permissions: null } });
  addInfo({ mode, adapter: { displays: two, video: true }, includePointer: true, platform: "win32" });
  addInfo({ mode, adapter: { displays: two, pointer: { display: "2", x: 0.25, y: 1.5 } }, includePointer: true });
  addInfo({ mode, adapter: { displays: two, pointer: { display: "9", x: 0.25, y: 0.5 } }, includePointer: true });
  addInfo({ mode, adapter: { displays: two, pointer: null }, includePointer: true });
  addInfo({ mode, adapter: { displays: two, pointer: "throws" }, includePointer: true });
  addInfo({ mode, adapter: { displays: two, pointer: { display: "1", x: 0.5, y: 0.5 } }, includePointer: false });
  addInfo({ mode, adapter: { displays: two, superKey: true }, platform: "darwin" });
  addInfo({ mode, adapter: { displays: two }, platform: "darwin" });
  addInfo({ mode, adapter: { displays: two, superKey: true }, platform: "win32", override: false });
  addInfo({ mode, adapter: { displays: two }, platform: "win32" });
  addInfo({ mode, adapter: { displays: two }, platform: "linux", override: false, xdotool: false });
  addInfo({ mode, adapter: { displays: two }, platform: "linux", override: false, xdotool: true });
  addInfo({ mode, adapter: { displays: two }, platform: "linux", override: false, xdotool: true, wayland: true });
  addInfo({ mode, adapter: { displays: two }, platform: "freebsd", override: false });
}
const savedWayland = process.env.XDG_SESSION_TYPE;
const infoRows = [];
for (const c of infoCases) {
  if (c.wayland) process.env.XDG_SESSION_TYPE = "wayland";
  else delete process.env.XDG_SESSION_TYPE;
  const screen = new Screen({ adapter: () => sourceFor(c.adapter), mode: () => c.mode, inject: c.override ? async () => {} : undefined, dirs: [c.xdotool ? dirsWithXdotool : emptyDir], platform: c.platform });
  infoRows.push({ ...c, info: await screen.info(c.includePointer) });
  screen.dispose();
}
if (savedWayland === undefined) delete process.env.XDG_SESSION_TYPE; else process.env.XDG_SESSION_TYPE = savedWayland;
write("screen-info", infoRows);

// Input: sequences of calls, with what the injector was given and what each call said.
const inputCases = [
  { name: "a click", calls: [{ display: "1", events: [p("click", 0.25, 0.75)] }] },
  { name: "default display", calls: [{ display: null, events: [p("click")] }] },
  { name: "second display", calls: [{ display: "2", events: [p("click")] }] },
  { name: "unknown display", calls: [{ display: "9", events: [p("click")] }] },
  { name: "number as display", calls: [{ display: 2, events: [p("click")] }] },
  { name: "empty events", calls: [{ display: "1", events: [] }] },
  { name: "bad events do nothing", calls: [{ display: "1", events: [p("click"), { type: "wiggle" }] }] },
  { name: "too many", calls: [{ display: "1", events: Array.from({ length: 65 }, () => p("move")) }] },
  { name: "too much to type", calls: [{ display: "1", events: Array.from({ length: 5 }, () => ({ type: "text", text: "a\n".repeat(60) })) }] },
  { name: "expanded at the limit", calls: [{ display: "1", events: Array.from({ length: 64 }, () => ({ type: "text", text: "a\nb\tc" })) }] },
  { name: "a drag across calls", calls: [{ display: "1", events: [p("down", 0.1, 0.2)] }, { display: "1", events: [p("move", 0.3, 0.4)] }, { display: "1", events: [p("up", 0.3, 0.4)] }, { display: "1", events: [p("move", 0.5, 0.5)] }] },
  { name: "a drag left held", calls: [{ display: "1", events: [p("down", 0.1, 0.2)] }, { display: "1", events: [p("move", 0.3, 0.4)] }], stop: true },
  { name: "a drag left held on the second display", calls: [{ display: "2", events: [p("down", 0.6, 0.7)] }], stop: true },
  { name: "nothing is held after a click", calls: [{ display: "1", events: [p("down"), p("click")] }], stop: true },
  { name: "scroll is motion", calls: [{ display: "1", events: [{ type: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 5 }] }] },
  { name: "view mode", mode: "view", calls: [{ display: "1", events: [p("click")] }] },
  { name: "off mode", mode: "off", calls: [{ display: "1", events: [p("click")] }] },
  { name: "unpaired", paired: false, calls: [{ display: "1", events: [p("click")] }] },
  { name: "accessibility refused", permissions: { screenRecording: true, accessibility: false }, calls: [{ display: "1", events: [p("click")] }] },
  { name: "accessibility refused but nothing to post", permissions: { screenRecording: true, accessibility: false }, calls: [{ display: "1", events: [] }] },
  { name: "bounds are passed on", bounds: { 1: { x: 10, y: 20, width: 300, height: 200 } }, calls: [{ display: "1", events: [p("click")] }, { display: "2", events: [p("click")] }] },
  { name: "key and text", calls: [{ display: "1", events: [{ type: "key", key: "c", modifiers: ["cmd"] }, { type: "text", text: "hi\nthere" }] }] },
];
const inputRows = [];
for (const c of inputCases) {
  const jobs = [];
  const mode = c.mode ?? "control";
  const screen = new Screen({
    adapter: () => sourceFor({ displays: two, permissions: c.permissions, bounds: c.bounds }),
    mode: () => mode, paired: () => c.paired !== false, dirs: [emptyDir], platform: "linux",
    inject: async (job) => { jobs.push({ display: job.display.id, displays: job.displays.map((d) => d.id), release: job.release === true, bounds: job.bounds ?? null, events: job.events }); },
  });
  const results = [];
  for (const call of c.calls) results.push(await attemptAsync(() => screen.input("phone", call.display, call.events)));
  const beforeStop = jobs.length;
  if (c.stop) { screen.stop("phone"); await screen.queue; }
  inputRows.push({ ...c, results, jobs, releasedAfter: jobs.slice(beforeStop) });
  screen.dispose();
}
write("screen-input", inputRows);

// Frames: what is said when nothing may be sent, and what the numbers do.
const frameCases = [
  { name: "off", mode: "off", frames: [{}] },
  { name: "view then pictures change", frames: [{ wait: false }, { after: "seq0", wait: false }, { wait: false }, { after: "seq", wait: false }], captures: [null, null, { jpeg: hex(sof(0xc0, 100, 200)), width: 200, height: 100 }, null] },
  { name: "unpaired", paired: false, frames: [{}] },
  { name: "unknown display", frames: [{ display: "9" }] },
  { name: "named display", frames: [{ display: "2", wait: false }, { display: "1", wait: false }] },
  { name: "the source says no", frames: [{ wait: false }], captures: ["Allow screen recording for this app in System Settings › Privacy & Security."] },
  { name: "the source says something long", frames: [{ wait: false }], captures: [rep("x", 201)] },
  { name: "the source says something short", frames: [{ wait: false }], captures: ["short words"] },
  { name: "not a jpeg", frames: [{ wait: false }], captures: [{ jpeg: "0102030405", width: 1, height: 1 }] },
  { name: "empty picture", frames: [{ wait: false }], captures: [{ jpeg: "", width: 1, height: 1 }] },
  { name: "huge picture", frames: [{ wait: false }], captures: [{ jpeg: rep("00", 3 * 1024 * 1024 - 1, "ffd8"), width: 1, height: 1 }] },
  { name: "picture at the limit", frames: [{ wait: false }], captures: [{ jpeg: rep("00", 3 * 1024 * 1024 - 2, "ffd8"), width: 3, height: 4 }] },
  { name: "width and quality are held", frames: [{ wait: false, maxWidth: 100, quality: 5 }, { wait: false, maxWidth: 5000, quality: 500 }, { wait: false, maxWidth: "x", quality: null }] },
  { name: "size is zero", frames: [{ wait: false }], captures: [{ jpeg: hex(sof(0xc0, 1, 1)), width: 0, height: "x" }] },
];
const frameRows = [];
for (const c of frameCases) {
  const asked = [];
  const captures = (c.captures ?? []).map((item) => (item === null ? undefined : item));
  const queue = [...captures];
  const desc = { displays: two, captures: queue };
  const adapter = sourceFor(desc);
  const original = adapter.capture;
  adapter.capture = async (request) => { asked.push(request); const next = queue.length ? queue.shift() : undefined; if (next === undefined) return { jpeg: jpegBytes, width: 640, height: 480 }; if (typeof next === "string") throw new Error(next); return { jpeg: Buffer.from(next.jpeg, "hex"), width: next.width, height: next.height }; };
  void original;
  const screen = new Screen({ adapter: () => adapter, mode: () => c.mode ?? "view", paired: () => c.paired !== false, dirs: [emptyDir], platform: "linux" });
  const results = [];
  // The cursor of a display starts at a random number; every display is reported relative to its first answer.
  const bases = new Map();
  let base = null, last = null;
  for (const options of c.frames) {
    const asking = { ...options };
    if (asking.after === "seq0") asking.after = base;
    if (asking.after === "seq") asking.after = last;
    const result = await attemptAsync(() => screen.frame("phone", asking));
    if (result.ok?.jpeg && result.ok.jpeg.length > 1000) {
      // A big picture is recorded by length and hash so the file stays small; the Rust test computes the same two from what it sends.
      result.ok = { ...result.ok, jpegLength: result.ok.jpeg.length, jpegSha256: createHash("sha256").update(result.ok.jpeg).digest("hex") };
      delete result.ok.jpeg;
    }
    if (result.ok) {
      if (!bases.has(result.ok.display)) bases.set(result.ok.display, result.ok.seq);
      base ??= result.ok.seq;
      last = result.ok.seq;
      results.push({ ...result, ok: { ...result.ok, seq: result.ok.seq - bases.get(result.ok.display) } });
    } else results.push(result);
  }
  frameRows.push({ ...c, results, asked: asked.map((a) => ({ display: a.display, maxWidth: a.maxWidth, quality: a.quality })) });
  screen.dispose();
}
write("screen-frames", frameRows);
// What the bot did, as the marker a phone sees (the time is left out: it is the clock's).
const markers = [
  {}, { action: "click" }, null, "text", 5, [], { action: "  " }, { action: 5 }, { action: "a\n\tb\r\nc" }, { action: "x".repeat(60) }, { botId: "b\n1", botName: "  Bot  ", app: "A\tB", windowTitle: " w ", summary: "s" },
  { botId: "b".repeat(100), botName: "n".repeat(100), summary: "s".repeat(300), app: "a".repeat(100), windowTitle: "w".repeat(150) }, { summary: "\u00e9".repeat(200) }, { summary: "\u4e2d".repeat(200), app: "\ud83d\ude00".repeat(30) },
  { deliveryMode: "foreground" }, { deliveryMode: "other" }, { deliveryMode: 1 }, { pointerUntouched: false }, { pointerUntouched: 0 }, { pointerUntouched: null }, { point: { x: 1.5, y: 2.4 } }, { point: { x: "1", y: 2 } }, { point: { x: 1 } },
  { point: { x: -0.5, y: 2.5 } }, { point: null }, { point: 5 }, { botId: "", botName: "   ", summary: "", app: "\n", windowTitle: "\t" },
].map((activity) => {
  const screen = new Screen({ adapter: () => undefined, mode: () => "view", dirs: [emptyDir] });
  const marker = screen.noteBotActivity(activity);
  if (marker) delete marker.at;
  screen.dispose();
  return { activity, marker: marker ?? null };
});
write("bot-activity", markers);
rmSync(tools, { recursive: true, force: true });
console.log("golden written");
