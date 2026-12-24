// Whose a live voice is (desktop/voice-page.mjs): the main window's or the dock's.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createVoicePage } from "../desktop/voice-page.mjs";

const OPEN = "default_public_interface_only", SHUT = "disable_non_proxied_udp";
class Page extends EventEmitter {
  policy = SHUT;
  heard = [];
  gone = false;
  isDestroyed() { return this.gone; }
  setWebRTCIPHandlingPolicy(policy) { this.policy = policy; }
  send(channel, value) { this.heard.push([channel, value.type]); }
  destroy() { this.gone = true; this.emit("destroyed"); }
}
function setup() {
  const main = new Page(), dock = new Page(), ended = [];
  const voice = createVoicePage({ main: () => (main.gone ? null : main), end: (id) => ended.push(id) });
  let sessions = 0;
  // As the runtime does it: `prepare` opens the policy, an end closes it.
  const start = async (page, { webrtc = true } = {}) => {
    await voice.run(page, "beginLiveVoice", ["c"], async () => ({ handle: "bound" }));
    if (webrtc) await voice.run(page, "startLiveVoice", ["c", { prepare: true }], async () => voice.peerToPeer(true));
    const id = "s" + ++sessions;
    await voice.run(page, "startLiveVoice", ["c", {}], async () => ({ id }));
    return id;
  };
  const stop = (page, id) => voice.run(page, "endLiveVoice", [id], async () => voice.peerToPeer(false));
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  return { main, dock, voice, ended, start, stop, settled };
}

test("a call taken over leaves no open policy behind, and the old page hears of it", async () => {
  const { main, dock, voice, start, stop } = setup();
  const first = await start(main);
  assert.deepEqual([main.policy, dock.policy, voice.page() === main], [OPEN, SHUT, true]);
  const second = await start(dock);
  assert.deepEqual([main.policy, dock.policy, voice.page() === dock], [SHUT, OPEN, true]);
  assert.deepEqual(main.heard, [["live-voice", "taken"]]);
  // The old page ends its own session now, which is not the end of the new call.
  await stop(main, first);
  assert.deepEqual([main.policy, dock.policy, voice.page() === dock], [SHUT, OPEN, true]);
  await stop(dock, second);
  assert.deepEqual([main.policy, dock.policy, voice.page()], [SHUT, SHUT, null]);
});

test("a preview in Settings opens the policy where it was asked for, also after and during a dock call", async () => {
  const { main, dock, voice, start, stop } = setup();
  const preview = (options) => voice.run(main, "previewLiveVoice", [options], async () => options.prepare && voice.peerToPeer(true));
  await stop(dock, await start(dock));
  await preview({ prepare: true });
  assert.deepEqual([main.policy, dock.policy], [OPEN, SHUT]);
  await preview({ stop: true });
  assert.equal(main.policy, SHUT);
  await start(dock);
  await preview({ prepare: true });
  await preview({ stop: true });
  assert.deepEqual([main.policy, dock.policy, voice.page() === dock], [SHUT, OPEN, true]);
});

test("a page that goes away ends its call, also one that was still starting", async () => {
  const { dock, voice, ended, start, settled } = setup();
  const id = await start(dock);
  dock.destroy();
  await settled();
  assert.deepEqual([ended, voice.page()], [[id], null]);
  const other = new Page();
  await voice.run(other, "beginLiveVoice", ["c"], async () => ({ handle: "bound" }));
  await voice.run(other, "startLiveVoice", ["c", {}], async () => { other.destroy(); return { id: "late" }; });
  await settled();
  assert.deepEqual(ended, [id, "bound", "late"]);
  const crashed = new Page();
  await start(crashed);
  crashed.emit("render-process-gone");
  await settled();
  assert.equal(ended.length, 4);
});

test("a new call on the same page isn't ended by the end of the one before it", async () => {
  const { dock, voice, start } = setup();
  const id = await start(dock);
  let release;
  const ending = voice.run(dock, "endLiveVoice", [id], () => new Promise((resolve) => (release = resolve)));
  await voice.run(dock, "beginLiveVoice", ["c"], async () => ({ handle: "next" }));
  release();
  await ending;
  assert.equal(voice.page(), dock);
});

test("a start that failed closes the policy, and an end the host tells of closes the call's page", async () => {
  const { main, dock, voice, start } = setup();
  await voice.run(dock, "beginLiveVoice", ["c"], async () => ({ handle: "h" }));
  await voice.run(dock, "startLiveVoice", ["c", { prepare: true }], async () => voice.peerToPeer(true));
  await assert.rejects(voice.run(dock, "startLiveVoice", ["c", {}], async () => { throw new Error("no"); }));
  assert.equal(dock.policy, SHUT);
  await start(dock);
  voice.peerToPeer(false);
  assert.deepEqual([main.policy, dock.policy], [SHUT, SHUT]);
});
