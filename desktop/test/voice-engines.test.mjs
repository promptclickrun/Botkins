import assert from "node:assert/strict";
import { test } from "node:test";

const {
  VOICE_ENGINES,
  VIBE_PRESETS,
  buildEnginePatch,
  describeCustomMix,
  engineReadiness,
  liveModelLabel,
  resolveVoiceEngine,
  suggestVoicesByVibe,
} = await import("../src/shared/voiceEngines.ts");

function makeSettings(overrides = {}) {
  return {
    stt: { provider: "device", model: "", language: "", ...(overrides.stt ?? {}) },
    tts: { provider: "device", model: "", voice: "", speed: 1, auto: false, ...(overrides.tts ?? {}) },
    live: { provider: null, model: "", voice: "", ...(overrides.live ?? {}) },
    providers: {
      openai: { hasKey: false, baseUrl: "", ...(overrides.providers?.openai ?? {}) },
      azure: { hasKey: false, kind: "openai", endpoint: "", region: "", ...(overrides.providers?.azure ?? {}) },
      elevenlabs: { hasKey: false, agentId: "", ...(overrides.providers?.elevenlabs ?? {}) },
      gemini: { hasKey: false, ...(overrides.providers?.gemini ?? {}) },
      custom: { hasKey: false, baseUrl: "", ...(overrides.providers?.custom ?? {}) },
      local: { available: true, models: [], ...(overrides.providers?.local ?? {}) },
      codex: { available: true, signedIn: false, ...(overrides.providers?.codex ?? {}) },
    },
  };
}

test("live model entry depends on the session provider, not the availability of suggestions", () => {
  assert.equal(liveModelLabel("azure"), "Deployment name");
  for (const provider of ["openai", "gemini"]) assert.equal(liveModelLabel(provider), "Model");
  for (const provider of [null, "elevenlabs", "codex"]) assert.equal(liveModelLabel(provider), null);
});

test("curated engine list covers on-device, local offline, and cloud engines with taglines and samples", () => {
  const categories = new Set(VOICE_ENGINES.map((e) => e.category));
  assert.equal(categories.has("on-device"), true);
  assert.equal(categories.has("offline"), true);
  assert.equal(categories.has("cloud"), true);
  for (const engine of VOICE_ENGINES) {
    assert.ok(engine.name.length > 0);
    assert.ok(engine.tagline.length > 10);
    assert.ok(engine.sampleLine.length > 10);
  }
});

test("settings migration maps curated presets and preserves mixed or custom setups losslessly", () => {
  assert.equal(resolveVoiceEngine(makeSettings()), "device");
  assert.equal(resolveVoiceEngine(makeSettings({ live: { provider: "codex" } })), "device");
  assert.equal(resolveVoiceEngine(makeSettings({ stt: { provider: "local" }, tts: { provider: "local" } })), "local");
  assert.equal(resolveVoiceEngine(makeSettings({ stt: { provider: "openai" }, tts: { provider: "openai" }, live: { provider: "openai" } })), "openai");
  assert.equal(resolveVoiceEngine(makeSettings({ stt: { provider: "openai" }, tts: { provider: "openai" }, live: { provider: "codex" } })), "openai");
  assert.equal(resolveVoiceEngine(makeSettings({ stt: { provider: "device" }, tts: { provider: "gemini" }, live: { provider: "gemini" } })), "gemini");
  assert.equal(resolveVoiceEngine(makeSettings({ stt: { provider: "elevenlabs" }, tts: { provider: "elevenlabs" }, live: { provider: "elevenlabs" } })), "elevenlabs");
  assert.equal(resolveVoiceEngine(makeSettings({ stt: { provider: "azure" }, tts: { provider: "azure" }, live: { provider: "azure" } })), "azure");

  // Mixed provider matrix (e.g. OpenAI dictation + ElevenLabs reading + Gemini live) resolves to "custom"
  // so no prior engine choice is overwritten or lost on load!
  const mixed = makeSettings({
    stt: { provider: "openai", model: "gpt-4o-transcribe" },
    tts: { provider: "elevenlabs", voice: "Rachel", speed: 1.15 },
    live: { provider: "gemini", voice: "Kore" },
  });
  assert.equal(resolveVoiceEngine(mixed), "custom");
  assert.equal(describeCustomMix(mixed), "Dictation: OpenAI · Reading: ElevenLabs · Live: Gemini");

  // Custom self-hosted server always resolves to "custom".
  const selfHosted = makeSettings({
    stt: { provider: "custom" },
    tts: { provider: "custom" },
    providers: { custom: { hasKey: true, baseUrl: "https://voice.internal" } },
  });
  assert.equal(resolveVoiceEngine(selfHosted), "custom");
  assert.equal(describeCustomMix(selfHosted), "Dictation: Custom server · Reading: Custom server");
});

test("buildEnginePatch switches providers cleanly without clobbering ChatGPT live or unrelated fields", () => {
  // Keeping ChatGPT sign-in live voice when picking OpenAI or device.
  const withCodex = makeSettings({ stt: { provider: "device" }, tts: { provider: "device" }, live: { provider: "codex" } });
  const toOpenAI = buildEnginePatch("openai", withCodex);
  assert.deepEqual(toOpenAI, { stt: { provider: "openai" }, tts: { provider: "openai" } });

  // Switching from ElevenLabs to Built-in clears the ElevenLabs live provider.
  const withEleven = makeSettings({ stt: { provider: "elevenlabs" }, tts: { provider: "elevenlabs" }, live: { provider: "elevenlabs" } });
  const toDevice = buildEnginePatch("device", withEleven);
  assert.deepEqual(toDevice, { stt: { provider: "device" }, tts: { provider: "device" }, live: { provider: null } });

  // Picking Local offline fills in installed local STT and TTS models when none were set.
  const toLocal = buildEnginePatch("local", makeSettings(), { localSttId: "parakeet-tdt-0.6b-v2", localTtsId: "phonon-31m-en" });
  assert.deepEqual(toLocal, {
    stt: { provider: "local", model: "parakeet-tdt-0.6b-v2" },
    tts: { provider: "local", model: "phonon-31m-en" },
  });
});

test("engineReadiness reports accurate status across device, local, cloud, and disconnected states", () => {
  assert.equal(engineReadiness("device", undefined).ready, true);
  assert.equal(engineReadiness("openai", undefined).ready, false);

  const partialLocal = makeSettings({
    providers: {
      local: {
        available: true,
        models: [
          { id: "phonon-31m-en", name: "Phonon", kind: "tts", installed: true },
          { id: "parakeet", name: "Parakeet", kind: "stt", installed: false },
        ],
      },
    },
  });
  const partialReadiness = engineReadiness("local", partialLocal);
  assert.equal(partialReadiness.ready, true);
  assert.equal(partialReadiness.badge, "Partial");

  const fullLocal = makeSettings({
    providers: {
      local: {
        available: true,
        models: [
          { id: "phonon-31m-en", name: "Phonon", kind: "tts", installed: true },
          { id: "parakeet", name: "Parakeet", kind: "stt", installed: true },
        ],
      },
    },
  });
  assert.equal(engineReadiness("local", fullLocal).badge, "Installed");

  const azureSpeechReady = makeSettings({
    providers: { azure: { hasKey: true, kind: "speech", region: "eastus", endpoint: "" } },
  });
  assert.equal(engineReadiness("azure", azureSpeechReady).ready, true);

  const azureOpenAiMissingEndpoint = makeSettings({
    providers: { azure: { hasKey: true, kind: "openai", region: "eastus", endpoint: "" } },
  });
  assert.equal(engineReadiness("azure", azureOpenAiMissingEndpoint).ready, false);
});

test("suggestVoicesByVibe ranks voices matching a vibe description and falls back cleanly", () => {
  assert.ok(VIBE_PRESETS.length >= 4);
  const openAiVoices = [
    { id: "marin", name: "Marin" },
    { id: "cedar", name: "Cedar" },
    { id: "alloy", name: "Alloy" },
    { id: "ballad", name: "Ballad" },
    { id: "coral", name: "Coral" },
  ];

  const british = suggestVoicesByVibe("british storyteller", openAiVoices, "openai", 3);
  assert.equal(british[0].id, "ballad");
  assert.equal(british[0].fallback, false);

  const steady = suggestVoicesByVibe("deep and steady", openAiVoices, "openai", 3);
  assert.equal(steady[0].id, "cedar");
  assert.equal(steady[0].fallback, false);

  // Unmatched query still returns a helpful shortlist flagged as fallback.
  const unknown = suggestVoicesByVibe("xyzzy-unmatched-vibe", openAiVoices, "openai", 3);
  assert.equal(unknown.length, 3);
  assert.equal(unknown.every((item) => item.fallback), true);

  // Works for dynamic device voices outside the curated catalog too.
  const deviceVoices = [
    { id: "com.apple.voice.compact.en-GB.Daniel", name: "Daniel (English (UK))", language: "en-GB" },
    { id: "com.apple.voice.compact.en-US.Samantha", name: "Samantha (English (US))", language: "en-US" },
  ];
  const ukDevice = suggestVoicesByVibe("british", deviceVoices, "device", 2);
  assert.equal(ukDevice[0].id, "com.apple.voice.compact.en-GB.Daniel");
});
