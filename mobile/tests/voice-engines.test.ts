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
import { planBotVibePreview, planEnginePreview } from "../src/features/voice/preview";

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

test("planEnginePreview routes unselected cloud engines through previewLiveVoice and guards inactive Azure", () => {
  const gemini = VOICE_ENGINES.find((e) => e.id === "gemini")!;
  const openai = VOICE_ENGINES.find((e) => e.id === "openai")!;
  const eleven = VOICE_ENGINES.find((e) => e.id === "elevenlabs")!;
  const azure = VOICE_ENGINES.find((e) => e.id === "azure")!;
  const device = VOICE_ENGINES.find((e) => e.id === "device")!;
  const canPreviewLive = (p: string) => p === "openai" || p === "gemini" || p === "elevenlabs";

  // Unselected cloud engines use live preview with their own provider instead of active settings.tts.provider.
  assert.deepEqual(
    planEnginePreview({
      engine: gemini,
      ready: true,
      activeTtsProvider: "device",
      speed: 1,
      livePreviewSupported: true,
      canPreviewLive,
    }),
    { kind: "live", provider: "gemini", voice: "Kore", text: gemini.sampleLine },
  );
  assert.deepEqual(
    planEnginePreview({
      engine: openai,
      ready: true,
      activeTtsProvider: "device",
      speed: 1,
      livePreviewSupported: true,
      canPreviewLive,
    }),
    { kind: "live", provider: "openai", voice: "marin", text: openai.sampleLine },
  );
  assert.deepEqual(
    planEnginePreview({
      engine: eleven,
      ready: true,
      activeTtsProvider: "openai",
      speed: 1,
      livePreviewSupported: true,
      canPreviewLive,
    }),
    { kind: "live", provider: "elevenlabs", voice: undefined, text: eleven.sampleLine },
  );

  // Unready cloud engine routes to setup sheet.
  assert.deepEqual(
    planEnginePreview({
      engine: gemini,
      ready: false,
      activeTtsProvider: "device",
      speed: 1,
      livePreviewSupported: true,
      canPreviewLive,
    }),
    { kind: "setup", keyProvider: "gemini" },
  );

  // Inactive Azure returns a plain-word notice rather than sending to the wrong provider.
  const inactiveAzure = planEnginePreview({
    engine: azure,
    ready: true,
    activeTtsProvider: "device",
    speed: 1,
    livePreviewSupported: true,
    canPreviewLive,
  });
  assert.equal(inactiveAzure.kind, "notice");
  assert.match(inactiveAzure.message, /Select Azure first/i);

  // Active Azure previews via speakText cleanly using the configured Azure voice.
  assert.deepEqual(
    planEnginePreview({
      engine: azure,
      ready: true,
      activeTtsProvider: "azure",
      speed: 1,
      livePreviewSupported: true,
      canPreviewLive,
    }),
    { kind: "speak", text: azure.sampleLine },
  );

  // When host does not support live preview, unselected cloud engines show a notice; active ones speak.
  const unsupported = planEnginePreview({
    engine: gemini,
    ready: true,
    activeTtsProvider: "device",
    speed: 1,
    livePreviewSupported: false,
    canPreviewLive,
  });
  assert.equal(unsupported.kind, "notice");
  assert.deepEqual(
    planEnginePreview({
      engine: gemini,
      ready: true,
      activeTtsProvider: "gemini",
      speed: 1,
      livePreviewSupported: false,
      canPreviewLive,
    }),
    { kind: "speak", voice: "Kore", text: gemini.sampleLine },
  );

  // On-device always uses device TTS.
  assert.deepEqual(
    planEnginePreview({
      engine: device,
      ready: true,
      activeTtsProvider: "openai",
      phoneVoice: "com.apple.voice.samantha",
      speed: 1.1,
      livePreviewSupported: true,
      canPreviewLive,
    }),
    { kind: "device", text: device.sampleLine, voice: "com.apple.voice.samantha", speed: 1.1 },
  );
});

test("planBotVibePreview preserves bot provider overrides via previewLiveVoice or botId", () => {
  const canPreviewLive = (p: string) => p === "openai" || p === "gemini" || p === "elevenlabs";

  // Bot overrides TTS to Gemini while global TTS is OpenAI -> uses previewLiveVoice with botId and provider.
  assert.deepEqual(
    planBotVibePreview({
      item: { id: "Aoede", name: "Aoede", provider: "gemini", reason: "Warm", sampleLine: "Warm greeting.", fallback: false },
      botId: "bot-42",
      provider: "gemini",
      onPhone: false,
      phonePick: null,
      speed: 1,
      hasSpeed: false,
      livePreviewSupported: true,
      canPreviewLive,
    }),
    { kind: "live", provider: "gemini", voice: "Aoede", botId: "bot-42", text: "Warm greeting." },
  );

  // Bot overrides TTS to Azure (non-live-previewable) -> passes botId to speakText so host uses bot's provider.
  assert.deepEqual(
    planBotVibePreview({
      item: { id: "en-US-JennyNeural", name: "Jenny", provider: "azure", reason: "Clear", sampleLine: "Clear greeting.", fallback: false },
      botId: "bot-42",
      provider: "azure",
      onPhone: false,
      phonePick: null,
      speed: 1.2,
      hasSpeed: true,
      livePreviewSupported: true,
      canPreviewLive,
    }),
    { kind: "speak", botId: "bot-42", voice: "en-US-JennyNeural", text: "Clear greeting.", speed: 1.2 },
  );

  // Older host without live preview -> falls back to speakText with botId preserved.
  assert.deepEqual(
    planBotVibePreview({
      item: { id: "sage", name: "Sage", provider: "openai", reason: "Steady", sampleLine: "Steady greeting.", fallback: false },
      botId: "bot-42",
      provider: "openai",
      onPhone: false,
      phonePick: null,
      speed: 1,
      hasSpeed: true,
      livePreviewSupported: false,
      canPreviewLive,
    }),
    { kind: "speak", botId: "bot-42", voice: "sage", text: "Steady greeting.", speed: 1 },
  );

  // Phone on-device and local model paths stay distinct.
  assert.deepEqual(
    planBotVibePreview({
      item: { id: "com.apple.voice.samantha", name: "Samantha", provider: "device", reason: "Clear", sampleLine: "Hi.", fallback: false },
      botId: "bot-42",
      provider: "device",
      onPhone: true,
      phonePick: null,
      speed: 1,
      hasSpeed: true,
      livePreviewSupported: true,
      canPreviewLive,
    }),
    { kind: "device", voice: "com.apple.voice.samantha", text: "Hi.", speed: 1 },
  );
  assert.deepEqual(
    planBotVibePreview({
      item: { id: "af_heart", name: "Heart", provider: "local", reason: "Warm", sampleLine: "Hi.", fallback: false },
      botId: "bot-42",
      provider: "local",
      onPhone: false,
      phonePick: "kokoro-82m",
      speed: 1,
      hasSpeed: false,
      livePreviewSupported: true,
      canPreviewLive,
    }),
    { kind: "local", modelId: "kokoro-82m", voice: "af_heart" },
  );
});

