import assert from "node:assert/strict";
import { test } from "node:test";
import { AVATAR_STATES, sampleAvatarFrame, STATE_META } from "../src/ui/avatarEngine";
import { avatarMotion } from "../src/ui/avatarRest";

test("mobile avatarEngine playback modes stay aligned with avatarRest", () => {
  for (const state of AVATAR_STATES) {
    assert.equal(STATE_META[state].mode, avatarMotion[state], `${state} playback mode matches avatarRest`);
  }
});

test("sampleAvatarFrame is deterministic and produces valid FX on mobile", () => {
  for (const state of AVATAR_STATES) {
    const a = sampleAvatarFrame(state, 420, { seed: 99, accent: "#d55d25" });
    const b = sampleAvatarFrame(state, 420, { seed: 99, accent: "#d55d25" });
    assert.deepEqual(a, b, `${state} is deterministic`);
    assert.ok(a.progress >= 0 && a.progress <= 1);
  }
});
