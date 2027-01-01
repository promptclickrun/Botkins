// Which calls the shell answers and which go to the host (desktop/shell/routes.mjs), against the real preload.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SHOP_WALLET_METHODS, WALLET_PROFILE_METHODS } from "../desktop/link/methods.mjs";
import { MAIN_ONLY, DICTATION_CALLS, SHELL_CALLS, SHELL_FIRST, allowed, callNamesOf, decodeBytes, encodeBytes, routeOf, senderOf } from "../desktop/shell/routes.mjs";

const preload = readFileSync(new URL("../desktop/preload.cjs", import.meta.url), "utf8");
const names = callNamesOf(preload);

test("the preload's list of calls is read as it is", () => {
  assert.ok(names.length > 600);
  assert.ok(names.includes("send") && names.includes("snapshot"));
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(callNamesOf(preload.replace(/\r?\n/g, "\r\n")), names, "as Git checks it out on Windows");
  assert.throws(() => callNamesOf("nothing"), /not found/);
});

test("every call the shell answers or starts is one the page can make", () => {
  for (const name of [...SHELL_CALLS, ...SHELL_FIRST, ...DICTATION_CALLS]) assert.ok(names.includes(name), name);
});

test("a call belongs to one route", () => {
  assert.equal(new Set(SHELL_CALLS).size, SHELL_CALLS.length);
  for (const name of SHELL_FIRST) assert.ok(!SHELL_CALLS.includes(name), name);
  assert.equal(routeOf("snapshot"), "shell");
  assert.equal(routeOf("artifactCopy"), "shell");
  assert.equal(routeOf("viewing"), "first");
  assert.equal(routeOf("setPreferences"), "first");
  assert.equal(routeOf("openLink"), "first");
  assert.equal(routeOf("send"), "host");
  assert.equal(routeOf("nonsense"), "host");
});

test("most calls go on to the host", () => {
  const host = names.filter((name) => routeOf(name) === "host");
  assert.ok(host.length > names.length - SHELL_CALLS.length - SHELL_FIRST.length - 1);
  assert.ok(host.length > 600);
});

const win = (name) => ({ name, isDestroyed: () => false, webContents: { mainFrame: { name } } });
const windows = { main: win("main"), quick: win("quick"), dictation: win("dictation") };
const urls = { main: "app://botkins/index.html", quick: "app://botkins/quick.html", dictation: "app://botkins/dictate.html" };

test("the sender is the page's main frame at the address the app loaded it from", () => {
  for (const name of ["main", "quick", "dictation"]) {
    const event = { sender: windows[name].webContents, senderFrame: windows[name].webContents.mainFrame };
    windows[name].webContents.mainFrame.url = urls[name];
    assert.equal(senderOf(event, windows, urls), name);
  }
});

test("a sub frame, a wrong address, a gone window or another sender is nobody", () => {
  const main = windows.main;
  main.webContents.mainFrame.url = urls.main;
  assert.equal(senderOf({ sender: main.webContents, senderFrame: { url: urls.main } }, windows, urls), null);
  main.webContents.mainFrame.url = "https://evil.example/";
  assert.equal(senderOf({ sender: main.webContents, senderFrame: main.webContents.mainFrame }, windows, urls), null);
  main.webContents.mainFrame.url = urls.main;
  assert.equal(senderOf({ sender: {}, senderFrame: main.webContents.mainFrame }, windows, urls), null);
  assert.equal(senderOf({ sender: main.webContents, senderFrame: main.webContents.mainFrame }, { ...windows, main: { ...main, isDestroyed: () => true } }, urls), null);
  assert.equal(senderOf({ sender: main.webContents }, windows, urls), null);
});

test("who may make which call", () => {
  assert.deepEqual(allowed(null, "send"), { ok: false, message: "Unknown window" });
  assert.equal(allowed("main", "send").ok, true);
  assert.equal(allowed("quick", "send").ok, true);
  assert.equal(allowed("dictation", "snapshot").ok, true);
  assert.deepEqual(allowed("dictation", "send"), { ok: false, message: "Unknown window" });
  // The shell has the names itself: the list they come from brings most of the old host along.
  assert.deepEqual([...MAIN_ONLY], [...WALLET_PROFILE_METHODS, ...SHOP_WALLET_METHODS]);
  const [wallet] = MAIN_ONLY;
  assert.equal(allowed("main", wallet).ok, true);
  assert.deepEqual(allowed("quick", wallet), { ok: false, message: "Open Wallet in the main window." });
  for (const name of ["holdDictatePause", "holdDictateKeys"]) {
    assert.equal(allowed("main", name).ok, true);
    assert.equal(allowed("quick", name).ok, false);
    assert.equal(allowed("dictation", name).ok, false);
    assert.equal(routeOf(name), routeOf("holdDictateStatus"), "the shell answers it");
  }
});

test("bytes in a call's arguments go as base64 text", () => {
  const view = new Uint8Array([0, 1, 2, 255, 7, 8]).subarray(1, 5);
  assert.deepEqual(encodeBytes([{ file: view, ab: new Uint8Array([9]).buffer, n: 1, s: "x", z: null }]), [{ file: Buffer.from([1, 2, 255, 7]).toString("base64"), ab: "CQ==", n: 1, s: "x", z: null }]);
  assert.equal(encodeBytes(Buffer.from("hi")), "aGk=");
});

test("other values cross as JSON would: bigints as text, functions and undefined left out, loops as null", () => {
  const loop = { name: "a" };
  loop.self = loop;
  assert.deepEqual(encodeBytes({ big: 12n, f() {}, u: undefined, d: new Date(0), nested: { loop } }), { big: "12", f: null, d: "1970-01-01T00:00:00.000Z", nested: { loop: { name: "a", self: null } } });
});

test("the three answers with audio get their bytes back, and others are left alone", () => {
  const speak = decodeBytes("speak", { parts: [{ audio: "AQID", format: "wav" }, { text: "no audio" }] });
  assert.ok(speak.parts[0].audio instanceof Uint8Array);
  assert.deepEqual([...speak.parts[0].audio], [1, 2, 3]);
  assert.equal(speak.parts[1].audio, undefined);
  assert.deepEqual([...decodeBytes("previewLocalVoiceModel", { audio: "AQID" }).audio], [1, 2, 3]);
  assert.deepEqual([...decodeBytes("previewLiveVoice", { audio: "AQID" }).audio], [1, 2, 3]);
  assert.deepEqual(decodeBytes("send", { audio: "AQID" }), { audio: "AQID" });
  assert.equal(decodeBytes("speak", null), null);
});

test("only the local main window gets the desktop enrollment control", () => {
  for (const name of ["localDevice", "link.team.setDeviceEnrollment"]) {
    assert.ok(names.includes(name));
    for (const from of ["quick", "dictation", "dock", null]) assert.equal(allowed(from, name).ok, false);
    assert.equal(allowed("main", name).ok, true);
  }
});
