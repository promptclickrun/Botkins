// Settings › Voice: the voice and its speed, what happens in chat, the engine that speaks and listens,
// each bot's own voice, then a page each for dictation, reading, live voice, keys and local models.
import { type Href, router } from "expo-router";
import { ChevronDown, Play, Square } from "lucide-react-native";
import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import type { TtsProvider, VoicePatch } from "@/link/types";
import { setChatPrefs, useChatPrefs } from "@/state/chatPrefs";
import { useBots, useCapability, useOnline, usePart } from "@/state/hooks";
import { showToast } from "@/state/store";
import { Badge, BotAvatar, Button, Group, IconButton, Label, Loading, Page, Row, Slider, space, T, useTheme } from "@/ui";
import { OTHER_VOICE } from "./choices";
import {
  buildEnginePatch,
  describeCustomMix,
  engineReadiness,
  resolveVoiceEngine,
  VOICE_ENGINES,
  type CuratedVoiceEngine,
  type VoiceOptionLike,
  type VoiceVibeSuggestion,
} from "./engines";
import { useVoiceOptions } from "./options";
import { setPhoneVoice, usePhoneVoice } from "./prefs";
import { builtFor } from "./settings/LiveVoice";
import { LOCAL_MODELS } from "./settings/LocalModels";
import { Choice, InUse, Note, type Option, ProviderMark, save, speedLabel, TypedChoice, useProviderSheet, useSpeed, useWorkingSoundSupported, withDefault, WorkingChoice } from "./settings/shared";
import { botVoiceSummary, dictationSummary, keysSummary, liveSummary, readingSummary, SAME_VOICE, type Summary } from "./settings/summary";
import { UPDATE_COMPUTER, useBotVoiceSupported, useLiveVoicePreviewSupported, useVoiceSettings, useVoiceSupported } from "./state";
import { canPreviewLiveProvider, type PhoneVoice, phoneLanguage, phoneVoices, previewLiveVoice, previewLocalModel, speakText, stopSpeech, useSpeakingNow } from "./tts";
import { planEnginePreview } from "./preview";
import { VibeShortlist } from "./VibeShortlist";

const SAMPLE = "Hi, I'm your Botkin. This is how I sound.";
const SAMPLE_ID = "voice-sample";
const QUALITY = { premium: "Premium", enhanced: "Enhanced", default: undefined };

export default function VoiceSettings() {
  const { colors } = useTheme();
  const supported = useVoiceSupported();
  const botVoiceSupported = useBotVoiceSupported();
  const livePreviewSupported = useLiveVoicePreviewSupported();
  const voice = useVoiceSettings();
  const online = useOnline();
  const serverId = usePart("meta")?.serverId;
  const bots = useBots().filter(bot => !bot.hostId || bot.hostId === serverId);
  const readAloud = useChatPrefs((prefs) => prefs.readAloud);
  const phone = usePhoneVoice();
  const speakingId = useSpeakingNow((state) => state.id);
  const localModelsCap = useCapability(LOCAL_MODELS);
  const workingSound = useWorkingSoundSupported();
  const [openSheet, sheet] = useProviderSheet(voice);
  const [vibeOpen, setVibeOpen] = useState(false);
  const [botsOpen, setBotsOpen] = useState(false);

  const ttsProvider: TtsProvider = voice?.tts.provider ?? "device";
  const onPhone = ttsProvider === "device";
  const hasSpeed = ttsProvider !== "gemini";

  const ttsOptions = useVoiceOptions("tts", ttsProvider, voice, voice?.tts.model);

  const [deviceVoices, setDeviceVoices] = useState<PhoneVoice[] | undefined>();
  const language = voice?.stt.language || phoneLanguage();
  useEffect(() => {
    if (!onPhone) return;
    let live = true;
    void phoneVoices(language).then((found) => live && setDeviceVoices(found));
    return () => {
      live = false;
    };
  }, [onPhone, language]);

  useEffect(
    () => () => {
      const id = useSpeakingNow.getState().id;
      if (id && (id === SAMPLE_ID || id.startsWith("engine-preview:") || id.startsWith("vibe-preview:"))) {
        stopSpeech();
      }
    },
    [],
  );

  const [speed, setSpeed] = useSpeed(
    onPhone ? phone.speed : (voice?.tts.speed ?? 1),
    (next) => (onPhone ? setPhoneVoice({ speed: next }) : save({ tts: { speed: next } })),
  );

  const resolvedEngine = useMemo(() => (voice ? resolveVoiceEngine(voice) : "device"), [voice]);
  const customMixText = useMemo(() => (voice ? describeCustomMix(voice) : ""), [voice]);
  const localInstalled = voice?.providers.local.models.filter((model) => model.installed) ?? [];

  const ttsVoiceOptions: Option[] = onPhone
    ? withDefault((deviceVoices ?? []).map((item) => ({ id: item.id, name: item.name, subtitle: QUALITY[item.quality] })))
    : withDefault((ttsOptions?.voices ?? []).map((item) => ({ id: item.id, name: item.name, subtitle: item.language })));

  const vibePool: VoiceOptionLike[] = useMemo(() => {
    if (onPhone) {
      return (deviceVoices ?? []).map((item) => ({ id: item.id, name: item.name, language: item.language }));
    }
    return (ttsOptions?.voices ?? []).map((item) => ({ id: item.id, name: item.name, language: item.language }));
  }, [onPhone, deviceVoices, ttsOptions]);

  const chosenVoice = onPhone ? (phone.voice ?? "") : (voice?.tts.voice ?? "");
  const loadingTtsVoices = onPhone ? deviceVoices === undefined : ttsOptions === undefined;

  const chooseEngine = (engine: CuratedVoiceEngine) => {
    if (!voice) return;
    const readiness = engineReadiness(engine.id, voice);
    const localStt = localInstalled.find((model) => model.kind === "stt")?.id;
    const localTts = localInstalled.find((model) => model.kind === "tts")?.id;
    const patch = buildEnginePatch(engine.id, voice, { localSttId: localStt, localTtsId: localTts });
    save(patch as VoicePatch);
    if (!readiness.ready) {
      if (engine.keyProvider) openSheet(engine.keyProvider);
      else if (engine.id === "local" && localModelsCap) router.push("/settings/voice/models" as unknown as Href);
    }
  };

  const previewEngine = (engine: CuratedVoiceEngine) => {
    const id = `engine-preview:${engine.id}`;
    if (speakingId === id) {
      stopSpeech();
      return;
    }
    const plan = planEnginePreview({
      engine,
      ready: voice ? engineReadiness(engine.id, voice).ready : true,
      activeTtsProvider: voice?.tts.provider,
      phoneVoice: phone.voice,
      speed,
      localInstalledTtsId: localInstalled.find((model) => model.kind === "tts")?.id,
      livePreviewSupported,
      canPreviewLive: canPreviewLiveProvider,
    });
    if (plan.kind === "device") {
      speakText(id, plan.text, { provider: "device", voice: plan.voice, speed: plan.speed });
      return;
    }
    if (plan.kind === "local") {
      previewLocalModel(id, plan.modelId);
      return;
    }
    if (plan.kind === "setup") {
      if (plan.keyProvider) openSheet(plan.keyProvider);
      return;
    }
    if (plan.kind === "live") {
      previewLiveVoice(id, { provider: plan.provider, voice: plan.voice, text: plan.text });
      return;
    }
    if (plan.kind === "notice") {
      showToast(plan.message);
      return;
    }
    speakText(id, plan.text, {
      ...(plan.voice ? { voice: plan.voice } : {}),
    });
  };

  const previewVibe = (item: VoiceVibeSuggestion) => {
    const id = `vibe-preview:${item.id}`;
    if (speakingId === id) {
      stopSpeech();
      return;
    }
    speakText(
      id,
      item.sampleLine,
      onPhone
        ? { provider: "device", voice: item.id, speed }
        : { provider: ttsProvider, voice: item.id, speed: hasSpeed ? speed : undefined },
    );
  };

  const playCurrentSample = () => {
    speakText(
      SAMPLE_ID,
      SAMPLE,
      onPhone
        ? { provider: "device", voice: phone.voice, speed }
        : { provider: ttsProvider, voice: voice?.tts.voice, speed: hasSpeed ? speed : undefined },
    );
  };

  const previewingVibeId = speakingId?.startsWith("vibe-preview:") ? speakingId.slice("vibe-preview:".length) : null;
  const playingSample = speakingId === SAMPLE_ID;
  // The bots with a voice of their own come first: they are what this list is for.
  const botVoices = bots.filter((bot) => !bot.hidden).map((bot) => ({ bot, line: botVoiceSummary(bot.voice, voice, phone.bots?.[bot.id]) }));
  const custom = botVoices.filter(({ line }) => line !== SAME_VOICE);
  const fold = (open: boolean) => <ChevronDown size={18} color={colors.faint} strokeWidth={2.2} style={open ? { transform: [{ rotate: "180deg" }] } : undefined} />;
  /** A page of its own. What a provider still needs shows under its name. */
  const pageRow = (title: string, summary: Summary, href: string) => (
    <Row title={title} subtitle={summary.needs ? summary.subtitle : undefined} value={summary.value} chevron onPress={() => router.push(href as unknown as Href)} />
  );

  return (
    <Page title="Voice">
      {supported && !voice && online && <Loading />}

      <View>
        <Group>
          {loadingTtsVoices ? (
            <Row title="Voice" value="Loading…" disabled />
          ) : ttsProvider === "azure" ? (
            <TypedChoice title="Voice" value={chosenVoice} items={ttsVoiceOptions} typing={OTHER_VOICE} onChange={(next) => save({ tts: { voice: next } })} />
          ) : (
            ttsVoiceOptions.length > 1 && (
              <Choice
                title="Voice"
                value={chosenVoice}
                options={ttsVoiceOptions}
                onChange={(next) => (onPhone ? setPhoneVoice({ voice: next || undefined }) : save({ tts: { voice: next || undefined } }))}
              />
            )
          )}
          {hasSpeed && (
            <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                <T variant="callout" weight="500">Speed</T>
                <T variant="subhead" color="muted">
                  {speedLabel(speed)}
                </T>
              </View>
              <Slider value={speed} min={0.5} max={2} step={0.05} onChange={setSpeed} label="Speed" />
            </View>
          )}
          <Row title={playingSample ? "Stop" : "Play sample"} trailing={playingSample ? <Square size={18} color={colors.ink2} strokeWidth={2.2} /> : <Play size={18} color={colors.ink2} strokeWidth={2.2} />} onPress={playingSample ? stopSpeech : playCurrentSample} />
          {vibePool.length > 0 && <Row title="Find a voice by vibe" expanded={vibeOpen} trailing={fold(vibeOpen)} onPress={() => setVibeOpen(!vibeOpen)} />}
        </Group>
        {vibeOpen && vibePool.length > 0 && (
          <View style={{ marginTop: space.md }}>
            <VibeShortlist
              provider={ttsProvider}
              voices={vibePool}
              selectedVoice={chosenVoice}
              previewingId={previewingVibeId}
              disabled={!onPhone && !voice}
              onPreview={previewVibe}
              onSelect={(voiceId) => (onPhone ? setPhoneVoice({ voice: voiceId }) : save({ tts: { voice: voiceId } }))}
            />
          </View>
        )}
        {onPhone ? <Note>Voice and speed are saved on this phone.</Note> : !hasSpeed ? <Note>Gemini reads at its own speed.</Note> : null}
      </View>

      <View>
        <Label>In chat</Label>
        <Group>
          <Row
            title="Read replies aloud"
            subtitle="In the chat that is open"
            toggled={readAloud}
            onToggle={(on) => {
              setChatPrefs({ readAloud: on });
              if (voice) save({ tts: { auto: on } });
            }}
          />
          <Row title="Read interim messages aloud" subtitle="Include visible updates during Talk and automatic reading. Your voice provider may charge for more text." toggled={phone.speakUpdates === true} onToggle={on => setPhoneVoice({ speakUpdates: on })} />
          {workingSound && voice && <WorkingChoice voice={voice} />}
        </Group>
      </View>

      <View>
        <Label>Engine</Label>
        <Group>
          {resolvedEngine === "custom" && voice && <Row title="Custom mix" subtitle={customMixText + ". Choosing an engine below replaces it."} subtitleLines={0} trailing={<InUse />} />}
          {VOICE_ENGINES.map((engine) => {
            const active = resolvedEngine === engine.id;
            const readiness = engineReadiness(engine.id, voice);
            const canUse = engine.id === "device" || (supported && !!voice);
            const playing = speakingId === `engine-preview:${engine.id}`;
            const canPreviewEngine = engine.id === "device" || engine.id === "local" || (!!voice && readiness.ready);
            const setUp = !readiness.ready && (!!engine.keyProvider || localModelsCap);
            // Set up opens the key's sheet, so only an engine without one says what it is waiting for, or which half it still lacks.
            const hint = !engine.keyProvider || !voice ? readiness.setupHint?.replace(/Advanced › | under Advanced/, "") : undefined;
            return (
              <View key={engine.id} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.md }}>
                <ProviderMark provider={engine.tts} />
                <View style={{ flex: 1, minWidth: 0, gap: 2, paddingStart: space.xs }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexWrap: "wrap" }}>
                    <T variant="callout" weight="500">{engine.name}</T>
                    {/* A badge is for what is missing. Ready needs nothing from the person. */}
                    {(!readiness.ready || !!readiness.setupHint) && <Badge label={readiness.badge} tone="warning" />}
                  </View>
                  <T variant="footnote" color="muted">{engine.tagline}</T>
                  {!!hint && <T variant="caption" color={colors.warning}>{hint}</T>}
                </View>
                <IconButton icon={playing ? Square : Play} label={(playing ? "Stop " : "Preview ") + engine.name} size={36} color={colors.ink2} disabled={!canPreviewEngine && !engine.keyProvider} onPress={() => previewEngine(engine)} />
                {/* The same width for each, so the play buttons line up. */}
                <View style={{ minWidth: 72, alignItems: "flex-end" }}>
                  {active ? <InUse /> : <Button title={setUp ? "Set up" : "Use"} accessibilityLabel={(setUp ? "Set up " : "Use ") + engine.name} variant="secondary" size="sm" style={{ alignSelf: "flex-end" }} disabled={!canUse} onPress={() => chooseEngine(engine)} />}
                </View>
              </View>
            );
          })}
        </Group>
        <Note>{supported ? "Cloud engines receive what you say and the text they read. Your keys stay on your computer, which keeps this choice for every phone." : UPDATE_COMPUTER + " for more providers."}</Note>
      </View>

      {botVoiceSupported && botVoices.length > 0 && (
        <Group>
          <Row title="Bot voices" value={custom.length ? custom.length + " custom" : "All the same"} expanded={botsOpen} trailing={fold(botsOpen)} onPress={() => setBotsOpen(!botsOpen)} />
          {botsOpen && [...custom, ...botVoices.filter(({ line }) => line === SAME_VOICE)].map(({ bot, line }) => (
            <Row
              key={bot.id}
              leading={<BotAvatar bot={bot} size={32} animated={false} />}
              title={bot.name}
              value={line === SAME_VOICE ? undefined : line}
              chevron
              onPress={() => router.push(`/bot/${bot.id}/voice` as unknown as Href)}
            />
          ))}
        </Group>
      )}

      {supported && voice && (
        <Group>
          {pageRow("Dictation", dictationSummary(voice), "/settings/voice/dictation")}
          {pageRow("Reading aloud", readingSummary(voice, readAloud), "/settings/voice/reading")}
          {pageRow("Live voice", liveSummary(voice, phone.liveInput, builtFor), "/settings/voice/live")}
          <Row title="Keys and servers" value={keysSummary(voice)} chevron onPress={() => router.push("/settings/voice/keys")} />
          {localModelsCap && <Row title="Local models" value={localInstalled.length ? localInstalled.length + " installed" : "None"} chevron onPress={() => router.push("/settings/voice/models")} />}
        </Group>
      )}

      {sheet}
    </Page>
  );
}
