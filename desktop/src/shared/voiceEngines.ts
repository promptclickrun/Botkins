/**
 * Shared curated voice engine picker, lossless migration resolver, and vibe-based voice shortlist.
 *
 * Pure module with zero DOM, React, or Electron imports so desktop, mobile, and Node tests share
 * one source of truth for Voice settings.
 */

export type SttProvider = "device" | "openai" | "azure" | "elevenlabs" | "custom" | "local";
export type TtsProvider = "device" | "openai" | "azure" | "elevenlabs" | "gemini" | "custom" | "local";
export type LiveProvider = "codex" | "openai" | "azure" | "gemini" | "elevenlabs" | null;

/** Sessions with a model parameter accept typed names even when the host has no suggestions. */
export function liveModelLabel(provider: LiveProvider) {
  if (provider === "azure") return "Deployment name";
  if (provider === "openai" || provider === "gemini") return "Model";
  return null;
}

export type CuratedVoiceEngineId = "device" | "local" | "openai" | "gemini" | "elevenlabs" | "azure";
export type ResolvedVoiceEngineId = CuratedVoiceEngineId | "custom";

export type LocalVoiceModelSummary = {
  id: string;
  name: string;
  kind: "stt" | "tts";
  installed?: boolean;
};

export type VoiceConfigLike = {
  stt: { provider: SttProvider; model?: string; language?: string };
  tts: { provider: TtsProvider; model?: string; voice?: string; speed?: number; auto?: boolean };
  live: { provider: LiveProvider; model?: string; voice?: string };
  providers: {
    openai: { hasKey: boolean; baseUrl?: string };
    azure: { hasKey: boolean; kind?: "openai" | "speech"; endpoint?: string; region?: string };
    elevenlabs: { hasKey: boolean; agentId?: string };
    gemini: { hasKey: boolean };
    custom: { hasKey: boolean; baseUrl?: string };
    local: { available: boolean; models: readonly LocalVoiceModelSummary[] };
    codex: { available: boolean; signedIn: boolean };
  };
};

export type VoiceEnginePatch = {
  stt: { provider: SttProvider; model?: string };
  tts: { provider: TtsProvider; model?: string };
  live?: { provider: LiveProvider };
};

export type CuratedVoiceEngine = {
  id: CuratedVoiceEngineId;
  name: string;
  tagline: string;
  category: "on-device" | "offline" | "cloud";
  stt: SttProvider;
  tts: TtsProvider;
  live: LiveProvider;
  keyProvider?: "openai" | "gemini" | "elevenlabs" | "azure";
  defaultPreviewVoice?: string;
  sampleLine: string;
  localPreviewModelId?: string;
};

export const VOICE_ENGINES: readonly CuratedVoiceEngine[] = [
  {
    id: "device",
    name: "Built-in",
    tagline: "Uses your device's built-in dictation and reading voices. Free, no account needed.",
    category: "on-device",
    stt: "device",
    tts: "device",
    live: null,
    sampleLine: "Hi there. Built-in voice is ready whenever you want to listen or dictate.",
  },
  {
    id: "local",
    name: "Local offline",
    tagline: "Private speech models on your computer (Parakeet and Phonon). Nothing leaves your device.",
    category: "offline",
    stt: "local",
    tts: "local",
    live: null,
    defaultPreviewVoice: "default",
    localPreviewModelId: "phonon-31m-en",
    sampleLine: "Hi there. Everything you say and hear stays right on this computer.",
  },
  {
    id: "openai",
    name: "OpenAI",
    tagline: "Clear, expressive reading voices, fast dictation, and live voice conversations.",
    category: "cloud",
    stt: "openai",
    tts: "openai",
    live: "openai",
    keyProvider: "openai",
    defaultPreviewVoice: "marin",
    sampleLine: "Hi there. I'm ready to read replies aloud and talk things through with you.",
  },
  {
    id: "gemini",
    name: "Gemini",
    tagline: "Natural Gemini speech and live voice replies, paired with built-in dictation.",
    category: "cloud",
    stt: "device",
    tts: "gemini",
    live: "gemini",
    keyProvider: "gemini",
    defaultPreviewVoice: "Kore",
    sampleLine: "Hi there. Gemini speech is warm, natural, and ready for live conversation.",
  },
  {
    id: "elevenlabs",
    name: "ElevenLabs",
    tagline: "Studio-grade expressive voices, transcription, and conversational agents.",
    category: "cloud",
    stt: "elevenlabs",
    tts: "elevenlabs",
    live: "elevenlabs",
    keyProvider: "elevenlabs",
    sampleLine: "Hi there. ElevenLabs brings rich, studio-quality delivery to every reply.",
  },
  {
    id: "azure",
    name: "Azure",
    tagline: "Azure Speech and Azure OpenAI voice models running on your own endpoint.",
    category: "cloud",
    stt: "azure",
    tts: "azure",
    live: "azure",
    keyProvider: "azure",
    defaultPreviewVoice: "alloy",
    sampleLine: "Hi there. Azure voice is connected through your configured endpoint.",
  },
];

export const CURATED_ENGINE_BY_ID: Record<CuratedVoiceEngineId, CuratedVoiceEngine> = Object.fromEntries(
  VOICE_ENGINES.map((engine) => [engine.id, engine]),
) as Record<CuratedVoiceEngineId, CuratedVoiceEngine>;

const PROVIDER_DISPLAY: Record<string, string> = {
  device: "Built-in",
  local: "Local offline",
  openai: "OpenAI",
  gemini: "Gemini",
  elevenlabs: "ElevenLabs",
  azure: "Azure",
  custom: "Custom server",
  codex: "ChatGPT sign-in",
};

export function providerDisplayName(provider: string | null | undefined): string {
  if (!provider) return "Off";
  return PROVIDER_DISPLAY[provider] ?? provider;
}

/**
 * Resolves an existing voice configuration to a curated engine id or "custom" without mutating or
 * losing any provider, model, voice, key, or preference.
 */
export function resolveVoiceEngine(settings: Pick<VoiceConfigLike, "stt" | "tts" | "live">): ResolvedVoiceEngineId {
  const stt = settings.stt.provider;
  const tts = settings.tts.provider;
  const live = settings.live.provider;

  if (stt === "custom" || tts === "custom") return "custom";
  if (stt === "device" && tts === "device" && (!live || live === "codex")) return "device";
  if (stt === "local" && tts === "local" && (!live || live === "codex")) return "local";
  if (stt === "openai" && tts === "openai" && (!live || live === "openai" || live === "codex")) return "openai";
  if (stt === "device" && tts === "gemini" && (!live || live === "gemini")) return "gemini";
  if (stt === "elevenlabs" && tts === "elevenlabs" && (!live || live === "elevenlabs")) return "elevenlabs";
  if (stt === "azure" && tts === "azure" && (!live || live === "azure")) return "azure";
  return "custom";
}

/**
 * Plain-word summary shown when the user has a custom server or mixed provider matrix so every
 * existing choice stays visible and untouched.
 */
export function describeCustomMix(settings: Pick<VoiceConfigLike, "stt" | "tts" | "live">): string {
  const parts = [
    `Dictation: ${providerDisplayName(settings.stt.provider)}`,
    `Reading: ${providerDisplayName(settings.tts.provider)}`,
  ];
  if (settings.live.provider) parts.push(`Live: ${providerDisplayName(settings.live.provider)}`);
  return parts.join(" · ");
}

/**
 * Builds the minimal provider patch for switching to a curated engine.
 * Preserves unrelated settings (speed, auto-read, language, working sound, and all saved keys/URLs)
 * and keeps ChatGPT sign-in Live voice intact when switching to device, local, or OpenAI.
 */
export function buildEnginePatch(
  engineId: CuratedVoiceEngineId,
  current: Pick<VoiceConfigLike, "stt" | "tts" | "live">,
  options?: { localSttId?: string; localTtsId?: string },
): VoiceEnginePatch {
  const engine = CURATED_ENGINE_BY_ID[engineId];
  const patch: VoiceEnginePatch = {
    stt: {
      provider: engine.stt,
      ...(engineId === "local" && options?.localSttId && (current.stt.provider !== "local" || !current.stt.model)
        ? { model: options.localSttId }
        : {}),
    },
    tts: {
      provider: engine.tts,
      ...(engineId === "local" && options?.localTtsId && (current.tts.provider !== "local" || !current.tts.model)
        ? { model: options.localTtsId }
        : {}),
    },
  };
  if (engine.live !== null) {
    if (!(engineId === "openai" && current.live.provider === "codex")) {
      patch.live = { provider: engine.live };
    }
  } else if (current.live.provider && current.live.provider !== "codex") {
    patch.live = { provider: null };
  }
  return patch;
}

export type EngineReadiness = {
  ready: boolean;
  badge: string;
  setupHint: string | null;
};

/** Checks whether a curated engine has its required key, endpoint, or local models ready. */
export function engineReadiness(
  engineId: CuratedVoiceEngineId,
  settings: Pick<VoiceConfigLike, "providers"> | undefined,
  options?: { deviceSttAvailable?: boolean },
): EngineReadiness {
  if (engineId === "device") {
    if (options?.deviceSttAvailable === false) {
      return {
        ready: true,
        badge: "Reading ready",
        setupHint: "Built-in dictation isn't available on this platform; choose a local or cloud engine in Advanced for dictation.",
      };
    }
    return { ready: true, badge: "Ready", setupHint: null };
  }
  if (!settings) {
    return { ready: false, badge: "Needs setup", setupHint: "Connect to your computer to configure this engine." };
  }
  switch (engineId) {
    case "local": {
      if (!settings.providers.local.available) {
        return { ready: false, badge: "Unavailable", setupHint: "Local speech models aren't available on this host." };
      }
      const installedStt = settings.providers.local.models.some((m) => m.kind === "stt" && m.installed);
      const installedTts = settings.providers.local.models.some((m) => m.kind === "tts" && m.installed);
      if (installedStt && installedTts) return { ready: true, badge: "Installed", setupHint: null };
      if (installedStt || installedTts) {
        return {
          ready: true,
          badge: "Partial",
          setupHint: installedTts
            ? "Reading model installed. Add a local dictation model under Advanced."
            : "Dictation model installed. Add a local reading model under Advanced.",
        };
      }
      return {
        ready: false,
        badge: "Download needed",
        setupHint: "Download a local speech model in Advanced › Local models.",
      };
    }

    case "openai":
      return settings.providers.openai.hasKey
        ? { ready: true, badge: "Key saved", setupHint: null }
        : { ready: false, badge: "Needs key", setupHint: "Add your OpenAI API key in Advanced › Keys and servers." };

    case "gemini":
      return settings.providers.gemini.hasKey
        ? { ready: true, badge: "Key saved", setupHint: null }
        : { ready: false, badge: "Needs key", setupHint: "Add your Gemini API key in Advanced › Keys and servers." };

    case "elevenlabs":
      return settings.providers.elevenlabs.hasKey
        ? { ready: true, badge: "Key saved", setupHint: null }
        : { ready: false, badge: "Needs key", setupHint: "Add your ElevenLabs API key in Advanced › Keys and servers." };

    case "azure": {
      const azure = settings.providers.azure;
      const hasAddress = azure.kind === "speech" ? !!(azure.region || azure.endpoint) : !!azure.endpoint;
      if (azure.hasKey && hasAddress) return { ready: true, badge: "Configured", setupHint: null };
      return {
        ready: false,
        badge: "Needs setup",
        setupHint: "Add your Azure key and endpoint or region in Advanced › Keys and servers.",
      };
    }
  }
}

// ── Vibe-based voice shortlist ──────────────────────────────────────────────────────────────────

export type VoiceOptionLike = {
  id: string;
  name: string;
  language?: string;
};

export type VoiceVibeEntry = {
  voiceId: string;
  voiceName: string;
  provider: TtsProvider | "codex";
  vibe: string;
  sampleLine: string;
  tags: readonly string[];
  accent?: string;
};

export const VIBE_PRESETS: readonly string[] = [
  "Warm & calm",
  "Crisp & clear",
  "British",
  "Deep & steady",
  "Upbeat & friendly",
  "Expressive storyteller",
];

export const VIBE_VOICE_CATALOG: readonly VoiceVibeEntry[] = [
  // OpenAI (TTS + Live)
  {
    voiceId: "marin",
    voiceName: "Marin",
    provider: "openai",
    vibe: "Warm, natural, and conversational",
    sampleLine: "Hey, I pulled everything together for you. Want to start with the quick version?",
    tags: ["warm", "calm", "natural", "friendly", "conversational", "balanced", "default", "american"],
    accent: "en-US",
  },
  {
    voiceId: "cedar",
    voiceName: "Cedar",
    provider: "openai",
    vibe: "Grounded, steady, and reassuring",
    sampleLine: "Take your time. Here is the clean path forward, one step at a time.",
    tags: ["deep", "steady", "grounded", "calm", "warm", "reassuring", "american"],
    accent: "en-US",
  },
  {
    voiceId: "alloy",
    voiceName: "Alloy",
    provider: "openai",
    vibe: "Crisp, clear, and neutral",
    sampleLine: "Your schedule is clear until two, and all three checks passed.",
    tags: ["crisp", "clear", "neutral", "clean", "professional", "balanced", "studio", "american"],
    accent: "en-US",
  },
  {
    voiceId: "ash",
    voiceName: "Ash",
    provider: "openai",
    vibe: "Direct, focused, and analytical",
    sampleLine: "Two items need your attention first; everything else can wait until tomorrow.",
    tags: ["crisp", "direct", "focused", "clear", "professional", "steady", "american"],
    accent: "en-US",
  },
  {
    voiceId: "ballad",
    voiceName: "Ballad",
    provider: "openai",
    vibe: "Expressive, melodic, and storyteller-like",
    sampleLine: "Once you see how the pieces fit together, the whole design makes sense.",
    tags: ["expressive", "storyteller", "warm", "gentle", "melodic", "british", "narrative"],
    accent: "en-GB",
  },
  {
    voiceId: "coral",
    voiceName: "Coral",
    provider: "openai",
    vibe: "Bright, upbeat, and approachable",
    sampleLine: "Good morning! Here are the highlights so you can jump right in.",
    tags: ["upbeat", "bright", "friendly", "warm", "energetic", "cheerful", "american"],
    accent: "en-US",
  },
  {
    voiceId: "echo",
    voiceName: "Echo",
    provider: "openai",
    vibe: "Smooth, resonant, and composed",
    sampleLine: "I checked the logs and narrowed it down to one clean fix.",
    tags: ["smooth", "deep", "steady", "calm", "composed", "clear", "american"],
    accent: "en-US",
  },
  {
    voiceId: "fable",
    voiceName: "Fable",
    provider: "openai",
    vibe: "Expressive British narrator with character",
    sampleLine: "Let's walk through the story behind this change before we dive into details.",
    tags: ["british", "expressive", "storyteller", "warm", "narrative", "character"],
    accent: "en-GB",
  },
  {
    voiceId: "nova",
    voiceName: "Nova",
    provider: "openai",
    vibe: "Energetic, crisp, and modern",
    sampleLine: "Done! Everything is synced and ready whenever you are.",
    tags: ["upbeat", "crisp", "energetic", "bright", "clear", "friendly", "modern", "american"],
    accent: "en-US",
  },
  {
    voiceId: "onyx",
    voiceName: "Onyx",
    provider: "openai",
    vibe: "Deep, authoritative, and broadcast-steady",
    sampleLine: "Here is the final status report before we ship.",
    tags: ["deep", "low", "steady", "authoritative", "broadcast", "serious", "grounded", "american"],
    accent: "en-US",
  },
  {
    voiceId: "sage",
    voiceName: "Sage",
    provider: "openai",
    vibe: "Gentle, thoughtful, and unhurried",
    sampleLine: "Let's pause and look at the simplest option before deciding.",
    tags: ["calm", "gentle", "warm", "thoughtful", "soft", "soothing", "relaxed", "american"],
    accent: "en-US",
  },
  {
    voiceId: "shimmer",
    voiceName: "Shimmer",
    provider: "openai",
    vibe: "Light, airy, and soft-spoken",
    sampleLine: "All quiet for now. I'll nudge you if anything changes.",
    tags: ["gentle", "soft", "light", "calm", "bright", "friendly", "american"],
    accent: "en-US",
  },
  {
    voiceId: "verse",
    voiceName: "Verse",
    provider: "openai",
    vibe: "Dynamic, articulate, and expressive",
    sampleLine: "Here is why that trade-off matters and what happens next.",
    tags: ["expressive", "articulate", "dynamic", "storyteller", "crisp", "clear", "american"],
    accent: "en-US",
  },

  // Gemini
  {
    voiceId: "Kore",
    voiceName: "Kore",
    provider: "gemini",
    vibe: "Firm, crisp, and confident",
    sampleLine: "Everything is lined up. Let's walk through the first step.",
    tags: ["crisp", "clear", "confident", "firm", "professional", "balanced", "default"],
  },
  {
    voiceId: "Zephyr",
    voiceName: "Zephyr",
    provider: "gemini",
    vibe: "Bright, breezy, and upbeat",
    sampleLine: "Ready when you are! Here is what stands out today.",
    tags: ["upbeat", "bright", "friendly", "energetic", "cheerful", "light"],
  },
  {
    voiceId: "Puck",
    voiceName: "Puck",
    provider: "gemini",
    vibe: "Playful, lively, and expressive",
    sampleLine: "Wait until you see how neatly this turned out.",
    tags: ["upbeat", "expressive", "playful", "lively", "energetic", "storyteller"],
  },
  {
    voiceId: "Charon",
    voiceName: "Charon",
    provider: "gemini",
    vibe: "Informative, deep, and steady",
    sampleLine: "Here are the three facts that actually move the needle.",
    tags: ["deep", "steady", "informative", "clear", "grounded", "calm"],
  },
  {
    voiceId: "Fenrir",
    voiceName: "Fenrir",
    provider: "gemini",
    vibe: "Bold, energetic, and expressive",
    sampleLine: "Let's tackle the hardest piece first and clear the board.",
    tags: ["deep", "expressive", "energetic", "bold", "upbeat", "storyteller"],
  },
  {
    voiceId: "Aoede",
    voiceName: "Aoede",
    provider: "gemini",
    vibe: "Warm, breezy, and natural",
    sampleLine: "Good to hear from you. Here is where things left off.",
    tags: ["warm", "calm", "natural", "friendly", "gentle", "breezy"],
  },
  {
    voiceId: "Enceladus",
    voiceName: "Enceladus",
    provider: "gemini",
    vibe: "Soft, gentle, and calm",
    sampleLine: "No rush at all. I kept your notes organized for later.",
    tags: ["calm", "gentle", "soft", "soothing", "warm", "relaxed"],
  },
  {
    voiceId: "Sulafat",
    voiceName: "Sulafat",
    provider: "gemini",
    vibe: "Warm, reassuring, and conversational",
    sampleLine: "You're all set. I'll keep an eye on it from here.",
    tags: ["warm", "friendly", "calm", "conversational", "reassuring"],
  },
  {
    voiceId: "Orus",
    voiceName: "Orus",
    provider: "gemini",
    vibe: "Steady, firm, and grounded",
    sampleLine: "The checks are green and nothing else is blocking us.",
    tags: ["deep", "steady", "firm", "clear", "grounded", "professional"],
  },
  {
    voiceId: "Leda",
    voiceName: "Leda",
    provider: "gemini",
    vibe: "Youthful, clear, and friendly",
    sampleLine: "Here is a quick summary of what changed since yesterday.",
    tags: ["bright", "friendly", "upbeat", "clear", "crisp"],
  },
  {
    voiceId: "Umbriel",
    voiceName: "Umbriel",
    provider: "gemini",
    vibe: "Easygoing, relaxed, and calm",
    sampleLine: "Nothing urgent right now; take it at your own pace.",
    tags: ["calm", "relaxed", "easygoing", "steady", "warm"],
  },
  {
    voiceId: "Despina",
    voiceName: "Despina",
    provider: "gemini",
    vibe: "Smooth, polished, and studio-clear",
    sampleLine: "Here is the clean breakdown, ready to share.",
    tags: ["smooth", "crisp", "clear", "polished", "studio", "professional"],
  },

  // Local offline (Phonon 31M)
  {
    voiceId: "default",
    voiceName: "Default",
    provider: "local",
    vibe: "Balanced local voice for everyday replies",
    sampleLine: "Hi there. I'm running right on your computer with zero cloud delay.",
    tags: ["balanced", "clear", "crisp", "natural", "default", "american"],
    accent: "en-US",
  },
  {
    voiceId: "Zoey",
    voiceName: "Zoey",
    provider: "local",
    vibe: "Warm, upbeat American voice",
    sampleLine: "Morning! Everything on your list is ready to go.",
    tags: ["warm", "upbeat", "friendly", "bright", "american"],
    accent: "en-US",
  },
  {
    voiceId: "Harper",
    voiceName: "Harper",
    provider: "local",
    vibe: "Crisp, clear, and modern American voice",
    sampleLine: "Here are the three key details you asked me to track.",
    tags: ["crisp", "clear", "professional", "calm", "american"],
    accent: "en-US",
  },
  {
    voiceId: "Easton",
    voiceName: "Easton",
    provider: "local",
    vibe: "Deep, steady American voice",
    sampleLine: "Everything is saved locally and ready whenever you want to review.",
    tags: ["deep", "steady", "grounded", "calm", "american"],
    accent: "en-US",
  },
  {
    voiceId: "Preston",
    voiceName: "Preston",
    provider: "local",
    vibe: "Friendly, relaxed storyteller voice",
    sampleLine: "Let's walk through what happened and pick the cleanest next move.",
    tags: ["friendly", "warm", "expressive", "storyteller", "relaxed", "american"],
    accent: "en-US",
  },
  {
    voiceId: "Maeve",
    voiceName: "Maeve",
    provider: "local",
    vibe: "Warm, articulate British voice",
    sampleLine: "Right then, here is the short version before your next meeting.",
    tags: ["british", "warm", "calm", "articulate", "clear", "gentle"],
    accent: "en-GB",
  },
  {
    voiceId: "Edwin",
    voiceName: "Edwin",
    provider: "local",
    vibe: "Steady, refined British voice",
    sampleLine: "All checks are complete and nothing needs your attention right now.",
    tags: ["british", "deep", "steady", "clear", "storyteller", "refined"],
    accent: "en-GB",
  },

  // Local offline (Kokoro)
  {
    voiceId: "af_heart",
    voiceName: "Heart",
    provider: "local",
    vibe: "Warm, expressive, and natural American voice",
    sampleLine: "I kept everything tidy for you. Ready to look it over?",
    tags: ["warm", "expressive", "calm", "friendly", "natural", "american"],
    accent: "en-US",
  },
  {
    voiceId: "af_bella",
    voiceName: "Bella",
    provider: "local",
    vibe: "Bright, crisp, and engaging American voice",
    sampleLine: "Here is what changed and why it matters.",
    tags: ["bright", "crisp", "upbeat", "clear", "friendly", "american"],
    accent: "en-US",
  },
  {
    voiceId: "af_sarah",
    voiceName: "Sarah",
    provider: "local",
    vibe: "Calm, gentle, and clear American voice",
    sampleLine: "Take a breath. Everything is saved and under control.",
    tags: ["calm", "gentle", "clear", "warm", "soft", "american"],
    accent: "en-US",
  },
  {
    voiceId: "am_michael",
    voiceName: "Michael",
    provider: "local",
    vibe: "Deep, steady, and clear American voice",
    sampleLine: "Here is the direct summary in two lines.",
    tags: ["deep", "steady", "clear", "crisp", "grounded", "american"],
    accent: "en-US",
  },
  {
    voiceId: "am_fenrir",
    voiceName: "Fenrir",
    provider: "local",
    vibe: "Resonant, expressive storyteller voice",
    sampleLine: "Let's look at the full picture before we make the call.",
    tags: ["deep", "expressive", "storyteller", "bold", "american"],
    accent: "en-US",
  },
  {
    voiceId: "bf_emma",
    voiceName: "Emma",
    provider: "local",
    vibe: "Warm, polished British voice",
    sampleLine: "Everything is sorted. Would you like the details now?",
    tags: ["british", "warm", "clear", "crisp", "calm"],
    accent: "en-GB",
  },
  {
    voiceId: "bm_george",
    voiceName: "George",
    provider: "local",
    vibe: "Deep, classic British narrator voice",
    sampleLine: "Here is the update, clear and unhurried.",
    tags: ["british", "deep", "steady", "storyteller", "calm"],
    accent: "en-GB",
  },
];

const SYNONYMS: Record<string, readonly string[]> = {
  british: ["uk", "gb", "en-gb", "england", "london", "english"],
  american: ["us", "usa", "en-us"],
  warm: ["cozy", "kind", "friendly", "inviting", "comforting", "human"],
  calm: ["chill", "relaxed", "soothing", "gentle", "quiet", "peaceful", "slow", "soft", "unhurried"],
  crisp: ["clear", "clean", "sharp", "studio", "professional", "polished", "articulate", "neutral"],
  deep: ["low", "baritone", "grounded", "steady", "resonant", "serious", "broadcast", "rich"],
  upbeat: ["bright", "energetic", "lively", "cheerful", "happy", "peppy", "playful", "enthusiastic"],
  expressive: ["storyteller", "narrative", "dramatic", "character", "melodic", "dynamic"],
};

function expandTokens(query: string): string[] {
  const raw = query
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const expanded = new Set<string>(raw);
  for (const token of raw) {
    for (const [canon, alts] of Object.entries(SYNONYMS)) {
      if (token === canon || alts.includes(token)) {
        expanded.add(canon);
        for (const alt of alts) expanded.add(alt);
      }
    }
  }
  return [...expanded];
}

export type VoiceVibeSuggestion = {
  id: string;
  name: string;
  provider: TtsProvider | "codex";
  vibe: string;
  sampleLine: string;
  language?: string;
  score: number;
  fallback: boolean;
};

/**
 * Matches a plain-language vibe description against the active provider's available voices and
 * returns a ranked shortlist with vibe descriptions and preview lines.
 */
export function suggestVoicesByVibe(
  query: string,
  availableVoices: readonly VoiceOptionLike[],
  provider: TtsProvider | "codex",
  limit = 5,
): VoiceVibeSuggestion[] {
  const catalogProvider: TtsProvider | "codex" = provider === "codex" || provider === "azure" ? "openai" : provider;
  const catalogById = new Map<string, VoiceVibeEntry>();
  for (const entry of VIBE_VOICE_CATALOG) {
    if (entry.provider === catalogProvider) {
      catalogById.set(entry.voiceId.toLowerCase(), entry);
    }
  }

  const pool: VoiceOptionLike[] =
    availableVoices.length > 0
      ? [...availableVoices]
      : VIBE_VOICE_CATALOG.filter((e) => e.provider === catalogProvider).map((e) => ({
          id: e.voiceId,
          name: e.voiceName,
          language: e.accent,
        }));

  if (pool.length === 0) return [];

  const trimmed = query.trim();
  const tokens = trimmed ? expandTokens(trimmed) : [];
  const rawTokens = trimmed
    ? trimmed
        .toLowerCase()
        .split(/[^a-z0-9-]+/)
        .filter((t) => t.length >= 2)
    : [];

  const scored = pool.map((voice, index) => {
    const meta = catalogById.get(voice.id.toLowerCase()) ?? catalogById.get(voice.name.toLowerCase());
    const language = voice.language ?? meta?.accent;
    const haystackParts = [
      voice.id.toLowerCase(),
      voice.name.toLowerCase(),
      (language ?? "").toLowerCase(),
      ...(meta ? [meta.vibe.toLowerCase(), ...meta.tags] : []),
    ];
    const haystack = haystackParts.join(" ");

    let score = 0;
    if (!trimmed) {
      // Curated default shortlist: favor cataloged picks first, preserving provider order.
      score = meta ? 10 - Math.min(index, 9) * 0.1 : 1 - Math.min(index, 9) * 0.05;
    } else {
      for (const token of rawTokens) {
        if (voice.name.toLowerCase() === token || voice.id.toLowerCase() === token) score += 8;
        else if (meta?.tags.includes(token)) score += 6;
        else if ((language ?? "").toLowerCase().includes(token)) score += 5;
        else if (haystack.includes(token)) score += 3;
      }
      for (const token of tokens) {
        if (rawTokens.includes(token)) continue;
        if (meta?.tags.includes(token)) score += 3;
        else if ((language ?? "").toLowerCase().includes(token)) score += 3;
        else if (haystack.includes(token)) score += 1;
      }
      // Slight tiebreaker for cataloged voices with richer descriptions.
      if (score > 0 && meta) score += 0.25;
    }

    const fallbackVibe = language ? `Voice (${language})` : `${providerDisplayName(provider)} voice`;
    return {
      id: voice.id,
      name: voice.name,
      vibe: meta?.vibe ?? fallbackVibe,
      sampleLine: meta?.sampleLine ?? `Hi, I'm ${voice.name}. Ready whenever you are.`,
      language,
      score,
      index,
      cataloged: !!meta,
    };
  });

  const matched = scored
    .filter((item) => (!trimmed ? true : item.score > 0))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit);

  if (matched.length > 0) {
    return matched.map(({ id, name, vibe, sampleLine, language, score }) => ({
      id,
      name,
      provider,
      vibe,
      sampleLine,
      language,
      score,
      fallback: false,
    }));
  }

  // Fallback shortlist so an uncommon vibe phrase still gives clickable voices to preview.
  return scored
    .sort((a, b) => Number(b.cataloged) - Number(a.cataloged) || a.index - b.index)
    .slice(0, limit)
    .map(({ id, name, vibe, sampleLine, language }) => ({
      id,
      name,
      provider,
      vibe,
      sampleLine,
      language,
      score: 0,
      fallback: true,
    }));
}
