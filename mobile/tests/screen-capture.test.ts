// Screen capture sessions (modules/botkins-screen, src/state/screenCaptureLogic.ts) against a
// stand-in native module: who can start one, what a cancel leaves, generations and late frames,
// pausing and ending, replay that is off unless asked for, and the config plugin.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { FrameEvent, NativeFrame, NativeScreenModule, NativeScreenState, ReplayExport, ReturnedEvent, ScreenCapabilities } from "../modules/botkins-screen";
import { captureLink, createScreenCapture, ScreenCaptureError } from "../src/state/screenCaptureLogic";

const require = createRequire(import.meta.url);

type Listener = (body: any) => void;

/** The native module's behavior, kept to what the logic relies on. `answer` decides each picker. */
class FakeScreen implements NativeScreenModule {
  caps: ScreenCapabilities = { platform: "ios", osVersion: "27.1", supported: true, picker: true, inApp: true, fullDisplay: true, replay: true, replayMaxSeconds: 15, audio: false, camera: false, reason: null };
  answer: "pick" | "cancel" | "decline" | "fail" = "pick";
  generation = 0;
  status: NativeScreenState["status"] = "idle";
  scope: NativeScreenState["scope"] = null;
  replayState: NativeScreenState["replay"] = "off";
  frames: NativeFrame[] = [];
  begins: unknown[] = [];
  stops: unknown[] = [];
  files = new Set<string>();
  discarded: string[] = [];
  listeners = new Map<string, Set<Listener>>();

  addListener(name: string, listener: Listener) {
    const set = this.listeners.get(name) ?? new Set();
    set.add(listener);
    this.listeners.set(name, set);
    return { remove: () => void set.delete(listener) };
  }
  emit(name: string, body: unknown) {
    for (const listener of this.listeners.get(name) ?? []) listener(body);
  }
  snapshot(ended: string | null = null): NativeScreenState {
    return { status: this.status, generation: this.generation, scope: this.scope, replay: this.replayState, stills: this.frames.length, bytes: 0, ended };
  }
  async capabilities() {
    return this.caps;
  }
  async begin(options: { scope: "app" | "display"; replay: boolean; framesPerSecond: number; maxEdge: number }) {
    this.begins.push(options);
    this.generation++;
    this.status = "picking";
    this.emit("state", this.snapshot());
    if (this.answer !== "pick") {
      this.status = "idle";
      this.emit("state", this.snapshot(this.answer === "fail" ? "failed" : "cancelled"));
      const code = { cancel: "ERR_SCREEN_CANCELLED", decline: "ERR_SCREEN_DECLINED", fail: "ERR_SCREEN_FAILED" }[this.answer];
      throw Object.assign(new Error(code), { code });
    }
    this.status = "live";
    this.scope = options.scope;
    this.replayState = options.replay ? "buffering" : "off";
    this.emit("state", this.snapshot());
    return this.snapshot();
  }
  async pause() {
    if (this.status === "live") {
      this.status = "paused";
      this.frames = [];
      if (this.replayState === "buffering") this.replayState = "paused";
      this.emit("state", this.snapshot());
    }
    return this.snapshot();
  }
  async resume() {
    if (this.status === "paused") {
      this.status = "live";
      if (this.replayState === "paused") this.replayState = "buffering";
      this.emit("state", this.snapshot());
    }
    return this.snapshot();
  }
  async stop(options: { reason: string; keepExports: boolean }) {
    this.stops.push(options);
    this.end(options.reason);
  }
  /** The session ends on the native side (a lock, the system, the Control Center button). */
  end(reason: string) {
    if (this.status === "idle") return;
    this.status = "idle";
    this.scope = null;
    this.replayState = "off";
    this.frames = [];
    this.emit("state", this.snapshot(reason));
  }
  async state() {
    return this.snapshot();
  }
  async latestFrame() {
    return this.frames.at(-1) ?? null;
  }
  async holdLatest() {
    const last = this.frames.at(-1);
    return last ? { ...last, id: "held-" + last.id, kind: "held" as const, expiresInMs: 120_000 } : null;
  }
  async still(id: string) {
    return this.frames.find((frame) => frame.id === id) ?? null;
  }
  async markCandidate(id: string) {
    const found = this.frames.find((frame) => frame.id === id);
    return found ? { ...found, kind: "marked" as const } : null;
  }
  async release() {}
  async setReplay(on: boolean) {
    this.replayState = on ? "buffering" : "off";
    return this.snapshot();
  }
  async exportReplay({ seconds }: { seconds: number }): Promise<ReplayExport> {
    const uri = "file:///tmp/BotkinsScreenReplay/" + this.files.size + ".mp4";
    this.files.add(uri);
    return { uri, generation: this.generation, seconds: Math.min(15, seconds), bytes: 1000, expiresAt: 0 };
  }
  async discardReplay(uri: string) {
    this.discarded.push(uri);
    this.files.delete(uri);
  }

  /** A frame the stream delivered: the native side keeps it and tells JavaScript. */
  deliver(partial: Partial<NativeFrame> & { seq: number }, generation = this.generation) {
    const frame: NativeFrame = {
      id: "f" + partial.seq, generation, capturedAt: partial.seq * 1000, seenAt: partial.seq * 1000, ageMs: 10,
      source: "app", change: "material", kind: "latest", width: 480, height: 1040, bytes: 20_000, expiresInMs: null, dwellMs: null, jpeg: "AAAA", ...partial,
    };
    if (generation === this.generation && this.status === "live") this.frames.push(frame);
    const { jpeg: _jpeg, ...meta } = frame;
    this.emit("frame", { ...meta, valid: true } satisfies FrameEvent);
    return frame;
  }
}

function setup() {
  const native = new FakeScreen();
  let active = true;
  const capture = createScreenCapture({ native, appActive: () => active, ownerLink: () => "online" });
  return { native, capture, background: (on: boolean) => void (active = !on) };
}
const owner = { host: "computer-a", chat: "chat-1" };
const start = { trigger: "tap", scope: "display", owner, replay: true } as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("a pending start is exclusive and loses authority on revoke, owner change or leaving the foreground", async () => {
  for (const reason of ["revoked", "mismatch", "background", "disconnected"]) {
    const { capture, native, background } = setup();
    const gate = deferred<ScreenCapabilities>();
    native.capabilities = () => gate.promise;
    const request = capture.start(start);
    const second = capture.start(start).catch((error) => error.code);
    if (reason === "background") background(true);
    else if (reason === "mismatch") await capture.ensureOwner({ host: "b" });
    else if (reason === "disconnected") await capture.suspend();
    else await capture.invalidate(reason);
    gate.resolve(native.caps);
    assert.equal(await second, "busy");
    assert.equal(await request, null);
    assert.equal(native.begins.length, 0, reason);
    assert.equal(capture.view().status, "idle");
  }
});

test("a late picker answer or queued live event cannot resurrect a stopped session", async () => {
  const { capture, native } = setup();
  const gate = deferred<NativeScreenState>();
  const picking = deferred<void>();
  native.begin = async () => {
    native.generation++;
    native.status = "picking";
    native.emit("state", native.snapshot());
    picking.resolve();
    return gate.promise;
  };
  const pending = capture.start(start);
  await picking.promise;
  await capture.invalidate("revoked");
  const stale = { ...native.snapshot(), status: "live", scope: "display" } as const;
  native.emit("state", stale);
  gate.resolve(stale);
  assert.equal(await pending, null);
  assert.equal(capture.view().status, "idle");
  assert.equal(capture.session(), null);
});

test("the owning computer alone controls a session, even with another computer online", async () => {
  const native = new FakeScreen();
  const a = { id: owner.host, state: "online" as NativeLink, included: true };
  const b = { id: "b", state: "online" as NativeLink, included: true };
  const state = { unified: true, pairing: { serverId: b.id }, link: "online" as const, unifiedHosts: [a, b] };
  const capture = createScreenCapture({ native, appActive: () => true, ownerLink: (host) => captureLink(state, host) });
  const session = (await capture.start(start))!;
  b.state = "revoked";
  await capture.checkOwnerLink();
  assert.equal(capture.view().status, "live");
  b.state = "online";
  a.state = "offline";
  await capture.checkOwnerLink();
  assert.equal(capture.view().status, "paused");
  await assert.rejects(session.resume());
  a.state = "online";
  await session.resume();
  a.state = "revoked";
  await capture.checkOwnerLink();
  assert.equal(session.current(), false);
  assert.equal(capture.view().ended, "revoked");
  await assert.rejects(capture.start(start));
  a.state = "online";
  await capture.start(start);
  a.included = false;
  await capture.checkOwnerLink();
  assert.equal(capture.view().status, "idle");
  state.unified = false;
  assert.equal(captureLink(state, owner.host), "missing");
  assert.equal(captureLink(state, b.id), "online");
});
type NativeLink = "online" | "offline" | "revoked";

test("pending pixels cannot cross a blank, pause, resume or stop, including delayed still reads", async () => {
  for (const reason of ["pause", "resume", "blank", "blank-then-valid", "stop"]) {
    const { capture, native } = setup();
    const s = (await capture.start(start))!;
    const f = native.deliver({ seq: 7 });
    const gate = deferred<void>();
    native.latestFrame = async () => { await gate.promise; return f; };
    native.still = async () => { await gate.promise; return { ...f, kind: "held" }; };
    const reads = Promise.all([s.frame(), s.still(f.id)]);
    if (reason.startsWith("blank")) {
      native.emit("frame", { generation: f.generation, valid: false, reason: "blank", at: 7100 });
      if (reason === "blank-then-valid") native.deliver({ seq: 8 });
    } else if (reason === "stop") await s.stop();
    else {
      await s.pause();
      if (reason === "resume") await s.resume();
    }
    gate.resolve();
    assert.deepEqual(await reads, [null, null], reason);
  }
});

test("a display session survives app switching without exposing a read from before the switch", async () => {
  const { capture, native, background } = setup();
  const s = (await capture.start(start))!;
  const first = native.deliver({ seq: 1 });
  const before = s.frame();
  background(true);
  await capture.phaseChanged();
  assert.equal(await before, null);
  assert.equal(capture.view().latest, null);
  assert.equal(await s.still(first.id), null, "latest is not a retained still");
  native.deliver({ seq: 2, source: "external" });
  assert.equal((await s.frame())?.source, "external");
  background(false);
  await capture.phaseChanged();
  assert.equal(s.current(), true);
  assert.equal(native.stops.length, 0);
  native.deliver({ seq: 3 });
  assert.equal((await s.frame())?.seq, 3);
});

test("an export is valid only in its original uninterrupted buffer, with a foreground tap", async () => {
  for (const reason of ["pause", "resume", "off", "off-on", "revoke"]) {
    const { capture, native, background } = setup();
    const s = (await capture.start(start))!;
    background(true);
    await assert.rejects(s.exportReplay({ trigger: "tap" }), (e: ScreenCaptureError) => e.code === "background");
    assert.equal(native.files.size, 0);
    background(false);
    await s.exportReplay({ trigger: "tap" });
    const gate = deferred<void>();
    const cleanup = deferred<void>();
    const save = native.exportReplay.bind(native);
    native.exportReplay = async (options) => { const clip = await save(options); await gate.promise; return clip; };
    const pending = s.exportReplay({ trigger: "tap" });
    let stopped: Promise<void> | undefined;
    if (reason === "revoke") {
      const discard = native.discardReplay.bind(native);
      native.discardReplay = async (uri) => { if (uri.endsWith("/0.mp4")) await cleanup.promise; await discard(uri); };
      stopped = capture.invalidate("revoked");
      assert.equal(s.current(), false);
      assert.equal(native.stops.length, 1, "stop must not wait for the old file");
    } else if (reason.startsWith("off")) {
      await s.setReplay(false);
      if (reason === "off-on") await s.setReplay(true);
    } else {
      await s.pause();
      if (reason === "resume") await s.resume();
    }
    gate.resolve();
    assert.equal(await pending, null, reason);
    assert.ok(native.discarded.some((uri) => uri.endsWith("/1.mp4")));
    cleanup.resolve();
    await stopped;
  }
});

test("only a tap in Botkins opens the picker, and a cancel or refusal leaves no session or frame", async () => {
  const { native, capture, background } = setup();
  await assert.rejects(capture.start({ trigger: "voice" as "tap", scope: "app", owner }), (error: ScreenCaptureError) => error.code === "not-tap");
  background(true);
  await assert.rejects(capture.start({ trigger: "tap", scope: "app", owner }), (error: ScreenCaptureError) => error.code === "background");
  background(false);
  assert.equal(native.begins.length, 0, "the picker never opened");

  for (const answer of ["cancel", "decline"] as const) {
    native.answer = answer;
    assert.equal(await capture.start({ trigger: "tap", scope: "app", owner }), null);
    assert.equal(capture.view().status, "idle");
    assert.equal(capture.view().ended, answer === "cancel" ? "cancelled" : "declined");
    assert.equal(capture.session(), null);
    assert.equal(native.frames.length, 0);
  }
  native.answer = "fail";
  await assert.rejects(capture.start({ trigger: "tap", scope: "app", owner }), (error: ScreenCaptureError) => error.code === "failed");
  assert.equal(capture.view().status, "idle");
});

test("availability: a build without the module or a phone before iOS 27 never starts; full display needs its background mode", async () => {
  const none = createScreenCapture({ native: null, appActive: () => true, ownerLink: () => "online" });
  assert.deepEqual(await none.capabilities().then((caps) => [caps.supported, caps.reason, caps.audio, caps.camera]), [false, "build", false, false]);
  await assert.rejects(none.start({ trigger: "tap", scope: "app", owner }), (error: ScreenCaptureError) => error.code === "unsupported");

  const { native, capture } = setup();
  native.caps = { ...native.caps, supported: false, picker: false, inApp: false, fullDisplay: false, replay: false, reason: "os" };
  await assert.rejects(capture.start({ trigger: "tap", scope: "app", owner }), (error: ScreenCaptureError) => error.code === "unsupported");
  native.caps = { ...native.caps, supported: true, picker: true, inApp: true, fullDisplay: false, reason: "build" };
  await assert.rejects(capture.start({ trigger: "tap", scope: "display", owner }), (error: ScreenCaptureError) => error.code === "unsupported");
  assert.equal(native.begins.length, 0);
  assert.ok(await capture.start({ trigger: "tap", scope: "app", owner }));
});

test("live frames carry their session, sequence and change; late, stale and other-generation frames never count", async () => {
  const { native, capture } = setup();
  const session = (await capture.start({ trigger: "tap", scope: "display", owner, framesPerSecond: 9, maxEdge: 4000 }))!;
  assert.deepEqual(native.begins[0], { scope: "display", replay: false, framesPerSecond: 9, maxEdge: 4000 }, "the native side clamps rate and size");
  const seen: number[] = [];
  session.onFrame((frame) => seen.push(frame.seq));

  native.deliver({ seq: 1, change: "first" });
  native.deliver({ seq: 2, change: "minor" });
  native.deliver({ seq: 1, change: "material" }); // a late callback
  native.deliver({ seq: 7, change: "material" }, session.generation - 1); // an older session's
  assert.deepEqual(seen, [1, 2]);
  assert.equal(capture.view().latest?.seq, 2);
  assert.equal(session.changedSince({ generation: session.generation, seq: 1 }), false, "a minor change (a clock) is not a material one");
  native.deliver({ seq: 3, change: "lower" });
  assert.equal(session.changedSince({ generation: session.generation, seq: 1 }), false, "the keyboard rising is not a material change");
  native.deliver({ seq: 4, change: "material" });
  assert.equal(session.changedSince({ generation: session.generation, seq: 2 }), true);
  assert.equal(session.changedSince({ generation: session.generation + 1, seq: 2 }), null);

  const frame = await session.frame();
  assert.equal(frame?.seq, 4);
  assert.equal(frame?.jpeg, "AAAA");
  assert.equal(capture.view().latest && "jpeg" in capture.view().latest!, false, "the view never holds a picture");

  // The native side answering with an older frame than one already seen: refused.
  native.frames = [native.frames[0]!];
  assert.equal(await session.frame(), null);
  assert.ok(capture.dropped().late >= 1 && capture.dropped().stale >= 1);
});

test("a blank or protected view leaves no current frame until a good one arrives", async () => {
  const { native, capture } = setup();
  const session = (await capture.start({ trigger: "tap", scope: "app", owner }))!;
  native.deliver({ seq: 1, change: "first" });
  native.frames = [];
  native.emit("frame", { generation: session.generation, valid: false, reason: "blank", at: 5 } satisfies FrameEvent);
  assert.equal(capture.view().blocked, true);
  assert.equal(capture.view().latest, null);
  assert.equal(await session.frame(), null, "nothing older stands in for the blocked view");
  native.deliver({ seq: 2, change: "material" });
  assert.equal(capture.view().blocked, false);
  assert.equal((await session.frame())?.seq, 2);
});

test("pause flushes frames and only a tap in front resumes; stop ends the handle for good", async () => {
  const { native, capture, background } = setup();
  const session = (await capture.start({ trigger: "tap", scope: "app", owner }))!;
  native.deliver({ seq: 1 });
  await session.pause();
  assert.equal(capture.view().status, "paused");
  assert.equal(capture.view().latest, null);
  assert.equal(await session.frame(), null);
  native.deliver({ seq: 2 });
  assert.equal(capture.view().latest, null, "nothing is read while paused");

  background(true);
  await assert.rejects(session.resume(), (error: ScreenCaptureError) => error.code === "background");
  background(false);
  await session.resume();
  assert.equal(capture.view().status, "live");
  native.deliver({ seq: 1, change: "first" });
  assert.equal(capture.view().latest, null, "a pre-pause event cannot be replayed after resume");
  native.deliver({ seq: 3, change: "first" });
  assert.equal(capture.view().latest?.seq, 3, "the native sequence stays monotonic");

  await session.stop();
  assert.equal(capture.view().status, "idle");
  assert.equal(capture.view().ended, "user");
  assert.equal(session.current(), false);
  assert.equal(await session.frame(), null);
  assert.equal(await session.still("f1"), null);
  await assert.rejects(session.pause(), (error: ScreenCaptureError) => error.code === "stale");
  assert.equal(capture.session(), null);
});

test("a lock, the system, a revoked link or another computer end the session; a dropped link pauses it", async () => {
  for (const reason of ["locked", "system"]) {
    const { native, capture } = setup();
    const session = (await capture.start({ trigger: "tap", scope: "display", owner }))!;
    native.deliver({ seq: 1 });
    native.end(reason);
    assert.equal(capture.view().status, "idle");
    assert.equal(capture.view().ended, reason);
    assert.equal(capture.view().latest, null);
    assert.equal(session.current(), false);
  }

  const { native, capture } = setup();
  await capture.start({ trigger: "tap", scope: "display", owner });
  native.deliver({ seq: 1 });
  await capture.suspend();
  assert.equal(capture.view().status, "paused");
  assert.equal(capture.view().latest, null);
  await capture.invalidate("revoked");
  assert.equal(capture.view().ended, "revoked");
  assert.deepEqual(native.stops.at(-1), { reason: "revoked", keepExports: false });

  const first = (await capture.start({ trigger: "tap", scope: "app", owner }))!;
  assert.equal(capture.session({ host: "computer-b" }), null, "another computer can't read this session");
  await capture.ensureOwner(owner);
  assert.equal(first.current(), true);
  await capture.ensureOwner({ host: "computer-b" });
  assert.equal(capture.view().ended, "mismatch");
  assert.equal(first.current(), false);

  const second = (await capture.start({ trigger: "tap", scope: "app", owner }))!;
  assert.ok(second.generation > first.generation);
  native.deliver({ seq: 9 }, first.generation);
  assert.equal(capture.view().latest, null, "the old session's late frame is dropped");
  assert.equal(await first.frame(), null);
  await assert.rejects(capture.start({ trigger: "tap", scope: "app", owner }), (error: ScreenCaptureError) => error.code === "busy");
});

test("held and marked stills belong to their session, and the return to Botkins reaches only its listeners", async () => {
  const { native, capture } = setup();
  const session = (await capture.start({ trigger: "tap", scope: "display", owner }))!;
  native.deliver({ seq: 1, source: "external" });
  const held = await session.hold();
  assert.equal(held?.kind, "held");
  assert.equal(held?.generation, session.generation);

  const returned: ReturnedEvent[] = [];
  session.onReturned((event) => returned.push(event));
  const candidate = { ...native.frames[0]!, kind: "candidate" as const, dwellMs: 4000 };
  native.emit("returned", { generation: session.generation, marked: { ...candidate, kind: "marked" }, candidates: [candidate] } satisfies ReturnedEvent);
  native.emit("returned", { generation: session.generation + 5, marked: null, candidates: [] } satisfies ReturnedEvent);
  assert.equal(returned.length, 1);
  assert.equal((await session.mark("f1"))?.kind, "marked");

  await session.stop();
  assert.equal(await session.still(held!.id), null);
  assert.equal(await session.mark("f1"), null);
});

test("replay is off unless asked for; export needs a tap and its files go with the session", async () => {
  const { native, capture } = setup();
  const plain = (await capture.start({ trigger: "tap", scope: "app", owner }))!;
  assert.equal(capture.view().replay, "off", "live help never turns replay on");
  await assert.rejects(plain.exportReplay({ trigger: "tap" }), (error: ScreenCaptureError) => error.code === "replay-off");
  await plain.stop();

  const session = (await capture.start({ trigger: "tap", scope: "display", owner, replay: true }))!;
  assert.equal(capture.view().replay, "buffering");
  await assert.rejects(session.exportReplay({ trigger: "auto" as "tap" }), (error: ScreenCaptureError) => error.code === "not-tap");
  const clip = (await session.exportReplay({ trigger: "tap", seconds: 60 }))!;
  assert.equal(clip.seconds, 15);
  const kept = (await session.exportReplay({ trigger: "tap", seconds: 5 }))!;
  await capture.discardReplay(kept.uri);
  assert.deepEqual(native.discarded, [kept.uri]);

  await session.pause();
  assert.equal(capture.view().replay, "paused");
  await session.resume();
  await session.setReplay(false);
  assert.equal(capture.view().replay, "off");
  await session.stop();
  assert.ok(native.discarded.includes(clip.uri), "an export not kept is removed when the session ends");
  assert.equal(native.files.size, 0);

  const again = (await capture.start({ trigger: "tap", scope: "app", owner, replay: true }))!;
  const saved = (await again.exportReplay({ trigger: "tap" }))!;
  await again.stop({ keepExports: true });
  assert.ok(native.files.has(saved.uri), "a caller that keeps its export owns removing it");
  native.end("system");
});

test("the config plugin adds the screen-capture background mode beside live voice's", () => {
  const plugin = require("../plugins/withScreenCapture.js");
  assert.deepEqual(plugin.addScreenCaptureMode({ UIBackgroundModes: ["audio"] }).UIBackgroundModes, ["audio", "screen-capture"]);
  assert.deepEqual(plugin.addScreenCaptureMode({}).UIBackgroundModes, ["screen-capture"]);
  assert.deepEqual(plugin.addScreenCaptureMode({ UIBackgroundModes: ["audio", "screen-capture"] }).UIBackgroundModes, ["audio", "screen-capture"]);
  const config = readFileSync(new URL("../app.config.ts", import.meta.url), "utf8");
  assert.match(config, /"\.\/plugins\/withScreenCapture\.js"/);
  assert.match(config, /deploymentTarget: "18\.0"/, "the app's minimum stays iOS 18");
  const podspec = readFileSync(new URL("../modules/botkins-screen/ios/BotkinsScreen.podspec", import.meta.url), "utf8");
  assert.match(podspec, /BOTKINS_SCREEN_LINK\[sdk=iphoneos\*\].*-weak_framework ScreenCaptureKit/);
  assert.match(podspec, /OTHER_LDFLAGS.*\$\(inherited\) \$\(BOTKINS_SCREEN_LINK\)/);
  assert.doesNotMatch(podspec, /s\.weak_frameworks\s*=/, "the Duo simulator SDK does not ship ScreenCaptureKit");
});

test("the native module never asks for audio, the microphone or the camera, and guards every iOS 27 use", () => {
  const source = readFileSync(new URL("../modules/botkins-screen/ios/BotkinsScreenModule.swift", import.meta.url), "utf8");
  assert.match(source, /showsMicrophoneControl = false/);
  assert.match(source, /showsCameraControl = false/);
  assert.match(source, /capturesAudio = false/);
  assert.doesNotMatch(source, /type: \.(audio|microphone)/);
  assert.doesNotMatch(source, /AVAudioSession|AVCaptureDevice|SCVideoEffectOutput|URLSession/);
  assert.match(source, /@available\(iOS 27\.0, \*\)\nfinal class ScreenEngine/);
});

// The plain Swift rules (FrameLogic.swift) on a Mac: blank frames, change kinds, the store's bounds
// and expiry, and the view marked at the return to Botkins.
test("FrameLogic.swift: blank and protected frames, change kinds, bounded stills and the marked view", { skip: process.platform !== "darwin" && "needs swiftc on a Mac" }, () => {
  const folder = mkdtempSync(join(tmpdir(), "botkins-screen-"));
  try {
    const binary = join(folder, "frames");
    const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));
    execFileSync("swiftc", [source("../modules/botkins-screen/ios/FrameLogic.swift"), source("./fixtures/screen-capture/main.swift"), "-o", binary]);
    assert.equal(execFileSync(binary, { encoding: "utf8" }).trim(), "ok");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
