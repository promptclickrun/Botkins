import assert from "node:assert/strict";
import test from "node:test";
import {
  VOICE_ENGINES,
  buildEnginePatch,
  describeCustomMix,
  engineReadiness,
  resolveVoiceEngine,
  suggestVoicesByVibe,
  type VoiceConfigLike,
} from "../src/features/voice/engines";

const sampleSettings = (overrides: Partial<VoiceConfigLike> = {}): VoiceConfigLike => ({
  stt: { provider: "device", ...(overrides.stt ?? {}) },
  tts: { provider: "device", ...(overrides.tts ?? {}) },
  live: { provider: null, ...(overrides.live ?? {}) },
  providers: {
    openai: { hasKey: false, ...(overrides.providers?.openai ?? {}) },
    azure: { hasKey: false, kind: "openai", endpoint: "", region: "", ...(overrides.providers?.azure ?? {}) },
    elevenlabs: { hasKey: false, ...(overrides.providers?.elevenlabs ?? {}) },
    gemini: { hasKey: false, ...(overrides.providers?.gemini ?? {}) },
    custom: { hasKey: false, baseUrl: "", ...(overrides.providers?.custom ?? {}) },
    local: { available: true, models: [], ...(overrides.providers?.local ?? {}) },
    codex: { available: true, signedIn: false, ...(overrides.providers?.codex ?? {}) },
  },
});

test("phone re-exports the shared curated voice engines and lossless migration resolver", () => {
  assert.ok(VOICE_ENGINES.some((e) => e.id === "device"));
  assert.ok(VOICE_ENGINES.some((e) => e.id === "local"));
  assert.ok(VOICE_ENGINES.some((e) => e.id === "openai"));

  assert.equal(resolveVoiceEngine(sampleSettings()), "device");
  const mixed = sampleSettings({
    stt: { provider: "local" },
    tts: { provider: "gemini" },
    live: { provider: "openai" },
  });
  assert.equal(resolveVoiceEngine(mixed), "custom");
  assert.equal(describeCustomMix(mixed), "Dictation: Local offline · Reading: Gemini · Live: OpenAI");

  const patch = buildEnginePatch("gemini", sampleSettings());
  assert.deepEqual(patch, {
    stt: { provider: "device" },
    tts: { provider: "gemini" },
    live: { provider: "gemini" },
  });
});

test("phone readiness and vibe shortlist match desktop behavior", () => {
  assert.equal(engineReadiness("openai", sampleSettings({ providers: { openai: { hasKey: true } } as VoiceConfigLike["providers"] })).ready, true);
  assert.equal(engineReadiness("openai", sampleSettings()).ready, false);

  const shortlist = suggestVoicesByVibe(
    "warm calm",
    [
      { id: "Kore", name: "Kore" },
      { id: "Aoede", name: "Aoede" },
      { id: "Orus", name: "Orus" },
    ],
    "gemini",
    3,
  );
  assert.ok(shortlist.length >= 1);
  assert.equal(shortlist[0].id, "Aoede");
  assert.equal(shortlist[0].fallback, false);

  const fallbackList = suggestVoicesByVibe(
    "xylophone underwater",
    [
      { id: "Kore", name: "Kore" },
      { id: "Aoede", name: "Aoede" },
      { id: "Orus", name: "Orus" },
    ],
    "gemini",
    3,
  );
  assert.equal(fallbackList.length, 3);
  assert.equal(fallbackList[0].fallback, true);
});
