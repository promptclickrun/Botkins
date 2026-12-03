// The working sound in voice mode (src/shared/workingSound.ts, shared with the phone) and where its
// level is kept (desktop/link/voice.mjs: Settings › Voice and a bot's own `voice.working`).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { botVoiceField, cleanBotVoice, effectiveWorking, Voice } from "../desktop/link/voice.mjs";

const { FADE_MS, GRACE_MS, WORKING_PROFILES, WorkingSound, workingLevelFor } = await import("../src/shared/workingSound.ts");

/** A clock a test moves by hand, and a player that writes down what it was asked. */
function rig() {
  let now = 0;
  let timers = [];
  const clock = {
    setTimeout(fn, ms) {
      const timer = { at: now + ms, fn };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      timers = timers.filter((item) => item !== timer);
    },
  };
  const log = [];
  const player = {
    play: (sound, volume) => log.push({ at: now, sound, volume }),
    fadeOut: (ms) => log.push({ at: now, fade: ms }),
  };
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      now = next.at;
      next.fn();
    }
    now = end;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { sound: new WorkingSound(player, clock), log, advance, now: () => now };
}

test("a reply inside the grace window is just said: no chime and no fade", async () => {
  const { sound, log, advance } = rig();
  sound.start("normal");
  await advance(GRACE_MS - 100);
  await sound.stop();
  await advance(20_000);
  assert.deepEqual(log, []);
});

test("past the grace window: a chime, then ticks, and the reply starts only after the fade", async () => {
  const { sound, log, advance, now } = rig();
  sound.start("normal");
  await advance(GRACE_MS);
  assert.deepEqual(log, [{ at: GRACE_MS, sound: "chime", volume: WORKING_PROFILES.normal.volume }]);
  await advance(WORKING_PROFILES.normal.tickEveryMs * 2);
  assert.deepEqual(log.slice(1).map((entry) => entry.sound), ["tick", "tick"]);
  const order = [];
  const stopping = sound.stop().then(() => order.push({ reply: now() }));
  await advance(FADE_MS);
  await stopping;
  const fade = log.find((entry) => entry.fade);
  assert.equal(fade.fade, FADE_MS);
  // The reply waits out the whole fade: it never plays over the sound.
  assert.equal(order[0].reply, fade.at + FADE_MS);
  await advance(20_000);
  assert.equal(log.filter((entry) => entry.sound).length, 3, "nothing plays after the stop");
});

test("Subtle is quieter and ticks less often than Normal; Off is silent", async () => {
  assert.ok(WORKING_PROFILES.subtle.volume < WORKING_PROFILES.normal.volume);
  assert.ok(WORKING_PROFILES.subtle.tickEveryMs > WORKING_PROFILES.normal.tickEveryMs);
  const count = async (level) => {
    const { sound, log, advance } = rig();
    sound.start(level);
    await advance(GRACE_MS + 28_000);
    const stopped = sound.stop();
    await advance(FADE_MS);
    await stopped;
    return log.filter((entry) => entry.sound);
  };
  const normal = await count("normal");
  const subtle = await count("subtle");
  assert.ok(subtle.length < normal.length);
  assert.ok(subtle.every((entry) => entry.volume === WORKING_PROFILES.subtle.volume));
  assert.deepEqual(await count("off"), []);
});

test("a level read late (a promise) still plays, and one wait at a time", async () => {
  const { sound, log, advance } = rig();
  sound.start(Promise.resolve("subtle"));
  sound.start("normal");
  await advance(GRACE_MS);
  assert.deepEqual(log, [{ at: GRACE_MS, sound: "chime", volume: WORKING_PROFILES.subtle.volume }]);
  const stopped = sound.stop();
  await advance(FADE_MS);
  await stopped;
});

test("the bot's level wins over the global one, which wins over the default", () => {
  assert.equal(workingLevelFor("off", "normal"), "normal");
  assert.equal(workingLevelFor("normal", "off"), "off");
  assert.equal(workingLevelFor("subtle", undefined), "subtle");
  assert.equal(workingLevelFor(undefined, undefined), "normal");
  assert.equal(workingLevelFor("loud", "louder"), "normal");
  // The computer resolves the same way.
  assert.equal(effectiveWorking({ level: "off" }, "subtle"), "subtle");
  assert.equal(effectiveWorking({ level: "subtle" }, undefined), "subtle");
  assert.equal(effectiveWorking(undefined, undefined), "normal");
});

test("a bot keeps its own level with its voice; anything else is refused", () => {
  assert.deepEqual(botVoiceField({ working: "off" }), { working: "off" });
  assert.deepEqual(botVoiceField({ tts: { speed: 1.2 }, working: "subtle" }), { tts: { speed: 1.2 }, working: "subtle" });
  assert.equal(botVoiceField({ working: "" }), null);
  assert.throws(() => botVoiceField({ working: "loud" }), /Off, Subtle or Normal/);
  assert.equal(cleanBotVoice({ working: 3 }), null);
});

test("the global level is Normal by default, saved in voice.json and read back", () => {
  const dir = mkdtempSync(join(tmpdir(), "working-sound-"));
  try {
    const voice = new Voice({ dir, fetch: async () => new Response("") });
    assert.deepEqual(voice.settings().working, { level: "normal" });
    voice.set({ working: { level: "subtle" } });
    assert.equal(JSON.parse(readFileSync(join(dir, "voice.json"), "utf8")).settings.working.level, "subtle");
    assert.deepEqual(new Voice({ dir, fetch: async () => new Response("") }).settings().working, { level: "subtle" });
    assert.throws(() => voice.set({ working: { level: "loud" } }), /Off, Subtle or Normal/);
    voice.set({ working: { level: null } });
    assert.deepEqual(voice.settings().working, { level: "normal" });
    voice.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
