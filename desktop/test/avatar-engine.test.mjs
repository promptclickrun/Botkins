import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AVATAR_STATES, isWorkingState, NEUTRAL_POSE, sampleAvatarFrame, STATE_META, typingDotSize } from "../src/avatarEngine.ts";

test("desktop and mobile avatar engines are byte-for-byte identical", () => {
  const desktop = readFileSync(new URL("../src/avatarEngine.ts", import.meta.url), "utf8");
  const mobile = readFileSync(new URL("../../mobile/src/ui/avatarEngine.ts", import.meta.url), "utf8");
  assert.equal(desktop, mobile);
});

test("every AvatarState produces expressive motion and finite geometry", () => {
  assert.equal(AVATAR_STATES.length, 21);
  const signatures = new Set();

  for (const state of AVATAR_STATES) {
    const meta = STATE_META[state];
    assert.ok(meta.durationMs >= 1000, `${state} has reasonable duration`);

    let maxMove = 0;
    let maxSquash = 0;
    let fxCount = 0;
    const samples = [0.08, 0.22, 0.4, 0.62, 0.85];
    const sigParts = [];

    for (const frac of samples) {
      const frame = sampleAvatarFrame(state, meta.durationMs * frac, { seed: 42 });
      const { pose } = frame;
      for (const [k, v] of Object.entries(pose)) {
        assert.ok(Number.isFinite(v), `${state} pose.${k} must be finite`);
      }
      maxMove = Math.max(maxMove, Math.hypot(pose.tx, pose.ty) + Math.abs(pose.rot));
      maxSquash = Math.max(maxSquash, Math.abs(pose.scaleX - 1) + Math.abs(pose.scaleY - 1));
      fxCount += frame.back.length + frame.front.length;
      sigParts.push(`${pose.tx.toFixed(1)},${pose.ty.toFixed(1)},${pose.rot.toFixed(1)},${frame.back.length}/${frame.front.length}`);
    }

    assert.ok(maxMove > 1.5, `${state} should visibly animate head position/tilt (got ${maxMove})`);
    assert.ok(maxSquash > 0.02, `${state} should apply squash-and-stretch (got ${maxSquash})`);
    assert.ok(fxCount > 0, `${state} should emit visual FX primitives`);
    signatures.add(sigParts.join("|"));
  }

  assert.equal(signatures.size, AVATAR_STATES.length, "each of the 21 states has its own distinct choreography");
});

test("3D orbital states split depth cleanly across back and front layers", () => {
  const orbitalStates = ["thinking", "planning", "browsing", "working", "retrying", "completed", "love"];
  for (const state of orbitalStates) {
    const meta = STATE_META[state];
    let sawBack = false;
    let sawFront = false;
    for (let i = 1; i <= 8; i++) {
      const frame = sampleAvatarFrame(state, (meta.durationMs * i) / 9, { seed: 13 });
      if (frame.back.length > 0) sawBack = true;
      if (frame.front.length > 0) sawFront = true;
    }
    assert.ok(sawBack && sawFront, `${state} should render both behind-head (back) and in-front (front) FX`);
  }
});

test("one-shot outcomes and reactions settle cleanly at durationMs", () => {
  const onceStates = AVATAR_STATES.filter((s) => STATE_META[s].mode === "once");
  assert.deepEqual(onceStates.sort(), ["completed", "error", "happy", "laugh", "like", "love", "sad", "wave"]);

  for (const state of onceStates) {
    const meta = STATE_META[state];
    const mid = sampleAvatarFrame(state, meta.durationMs * 0.35);
    const end = sampleAvatarFrame(state, meta.durationMs + 50);
    assert.equal(mid.settled, false, `${state} is active mid-clip`);
    assert.equal(end.settled, true, `${state} settles after durationMs`);
    assert.equal(end.progress, 1);
  }
});

test("reducedMotion returns neutral pose with zero FX", () => {
  for (const state of AVATAR_STATES) {
    const frame = sampleAvatarFrame(state, 500, { reducedMotion: true });
    assert.deepEqual(frame.pose, NEUTRAL_POSE);
    assert.equal(frame.back.length, 0);
    assert.equal(frame.front.length, 0);
    assert.equal(frame.settled, true);
  }
});

test("working states enable typing dots and corner badges are removed on desktop and mobile", () => {
  const working = AVATAR_STATES.filter(isWorkingState).sort();
  assert.deepEqual(working, ["browsing", "coding", "listening", "planning", "retrying", "talking", "thinking", "working"]);
  assert.equal(typingDotSize(16), null);
  assert.ok(typingDotSize(24) && typingDotSize(40) && typingDotSize(72) && typingDotSize(112));

  const desktopAvatar = readFileSync(new URL("../src/Avatar.tsx", import.meta.url), "utf8");
  const mobileAvatar = readFileSync(new URL("../../mobile/src/ui/BotAvatar.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(desktopAvatar, /botkin-badge|face\.badge/);
  assert.match(desktopAvatar, /botkin-typing/);
  assert.doesNotMatch(mobileAvatar, /BADGE_ICONS|FILLED_BADGES|clip\.badge/);
  assert.match(mobileAvatar, /isWorkingState/);
});
