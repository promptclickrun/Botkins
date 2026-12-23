import assert from "node:assert/strict";
import { test } from "node:test";
import { AVATAR_STATES, isWorkingState, sampleAvatarFrame, STATE_META, typingDotSize } from "../src/ui/avatarEngine";
import { avatarMotion } from "../src/ui/avatarRest";

test("mobile avatarEngine playback modes stay aligned with avatarRest", () => {
  for (const state of AVATAR_STATES) {
    // The engine still has a sleeping pose to sample; the phone just never plays it.
    const mode = avatarMotion[state] === "still" ? "rest" : avatarMotion[state];
    assert.equal(STATE_META[state].mode, mode, `${state} playback mode matches avatarRest`);
    assert.equal(isWorkingState(state), avatarMotion[state] === "loop", `${state} working dot state matches loop mode`);
  }
  assert.equal(typingDotSize(16), null);
  assert.deepEqual(typingDotSize(64), { dot: 6, gap: 5 });
});

test("sampleAvatarFrame is deterministic and produces valid FX on mobile", () => {
  for (const state of AVATAR_STATES) {
    const a = sampleAvatarFrame(state, 420, { seed: 99, accent: "#d55d25" });
    const b = sampleAvatarFrame(state, 420, { seed: 99, accent: "#d55d25" });
    assert.deepEqual(a, b, `${state} is deterministic`);
    assert.ok(a.progress >= 0 && a.progress <= 1);
  }
});
