// Settings › Voice: one grouped page with a curated Engine picker at the top, everyday voice and
// playback controls, per-bot voices one tap deeper, and a collapsible Advanced section for the full
// provider/model/live/keys matrix. Deep links to /settings/voice/* subpages remain intact.
import { type Href, router } from "expo-router";
import { ChevronDown, ChevronRight, Cpu, KeyRound, Play, SlidersHorizontal, Square } from "lucide-react-native";
import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import type { LiveProvider, SttProvider, TtsProvider, VoicePatch, VoiceSettings as LinkVoiceSettings } from "@/link/types";
import { setChatPrefs, useChatPrefs } from "@/state/chatPrefs";
import { useBots, useCapability, useOnline, usePart } from "@/state/hooks";
import { showToast } from "@/state/store";
import { Badge, BotAvatar, Button, Divider, Group, IconTile, Label, Loading, Page, Row, Segmented, Slider, space, T, useTheme } from "@/ui";
import { LANGUAGES, LIVE_PROVIDERS, missing, OTHER_LIVE_VOICE, OTHER_MODEL, OTHER_VOICE, providerName, STT_PROVIDERS, TTS_PROVIDERS } from "./choices";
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
import { Choice, LocalModelChoice, Note, type Option, ProviderMark, providerOptions, save, SetupRow, speedLabel, TypedChoice, useProviderSheet, useSpeed, withDefault, WorkingChoice } from "./settings/shared";
import { botVoiceSummary, dictationSummary, keysSummary, LIVE_INPUTS, liveInputLine, type LiveInput, readingSummary, UNBUILT } from "./settings/summary";
import { UPDATE_COMPUTER, useBotVoiceSupported, useLiveVoicePreviewSupported, useVoiceSettings, useVoiceSupported } from "./state";
import { canPreviewLiveProvider, type PhoneVoice, phoneLanguage, phoneVoices, previewLiveVoice, previewLocalModel, speakText, stopSpeech, useSpeakingNow } from "./tts";
import { planEnginePreview } from "./preview";
import { VibeShortlist } from "./VibeShortlist";

const SAMPLE = "Hi, I'm your Botkin. This is how I sound.";
const SAMPLE_ID = "voice-sample";
const LIVE_SAMPLE_ID = "voice-live-sample";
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
  const [openSheet, sheet] = useProviderSheet(voice);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const ttsProvider: TtsProvider = voice?.tts.provider ?? "device";
  const sttProvider: SttProvider = voice?.stt.provider ?? "device";
  const liveProvider: LiveProvider | null = voice?.live.provider ?? null;
  const onPhone = ttsProvider === "device";
  const hasSpeed = ttsProvider !== "gemini";

  const ttsOptions = useVoiceOptions("tts", ttsProvider, voice, voice?.tts.model);
  const sttOptions = useVoiceOptions("stt", sttProvider, voice);
  const liveOptions = useVoiceOptions("live", liveProvider, voice, voice?.live.model);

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
      if (id && (id === SAMPLE_ID || id === LIVE_SAMPLE_ID || id.startsWith("engine-preview:") || id.startsWith("vibe-preview:"))) {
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
  const localCount = localInstalled.length;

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

  const liveLack = liveProvider && voice ? (missing("live", liveProvider, voice) ?? (builtFor(liveProvider) ? null : UNBUILT)) : null;
  const canPreviewLive = livePreviewSupported && canPreviewLiveProvider(liveProvider) && !liveLack;
  const liveChoices: Option[] = voice
    ? [{ value: "", label: "Off" }, ...LIVE_PROVIDERS.map((item) => ({ value: item, label: providerName(item), subtitle: missing("live", item, voice) ?? (builtFor(item) ? undefined : UNBUILT) }))]
    : [{ value: "", label: "Off" }];

  const previewingVibeId = speakingId?.startsWith("vibe-preview:") ? speakingId.slice("vibe-preview:".length) : null;
  const visibleBots = bots.filter((bot) => !bot.hidden);

  return (
    <Page title="Voice">
      {supported && !voice && online && <Loading />}
      {supported && voice && <Group>
        <Row title="Dictation" value={dictationSummary(voice).value} chevron onPress={() => router.push("/settings/voice/dictation")} />
        <Row title="Reading aloud" value={readingSummary(voice, readAloud).value} chevron onPress={() => router.push("/settings/voice/reading")} />
        <Row title="Live voice" value={liveProvider ? providerName(liveProvider) : "Off"} chevron onPress={() => router.push("/settings/voice/live")} />
      </Group>}

      <View>
        <Label>Engine</Label>
        {resolvedEngine === "custom" && voice && (
          <Group style={{ marginBottom: space.sm }}>
            <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: 4 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                <T variant="body" weight="600">
                  Custom mix
                </T>
                <Badge label="Custom" tone="info" />
              </View>
              <T variant="footnote" color="muted">
                {customMixText}
              </T>
              <T variant="caption" color="muted">
                Your existing provider choices stay active. Pick a preset below only if you want to switch them together.
              </T>
            </View>
          </Group>
        )}

        <Group>
          {VOICE_ENGINES.map((engine, idx) => {
            const active = resolvedEngine === engine.id;
            const readiness = engineReadiness(engine.id, voice);
            const canUse = engine.id === "device" || (supported && !!voice);
            const previewId = `engine-preview:${engine.id}`;
            const playing = speakingId === previewId;
            const badgeTone = active ? "accent" : readiness.ready ? "success" : "warning";
            const badgeLabel = active ? "Active" : readiness.badge;
            const canPreviewEngine =
              engine.id === "device" ||
              engine.id === "local" ||
              (!!voice && readiness.ready);
            return (
              <View key={engine.id}>
                {idx > 0 && <Divider inset={space.lg} />}
                <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm }}>
                  <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.md }}>
                    <ProviderMark provider={engine.tts} />
                    <View style={{ flex: 1, gap: 2 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexWrap: "wrap" }}>
                        <T variant="body" weight="600">
                          {engine.name}
                        </T>
                        <Badge label={badgeLabel} tone={badgeTone} />
                      </View>
                      <T variant="footnote" color="muted">
                        {engine.tagline}
                      </T>
                      {!readiness.ready && !!readiness.setupHint && (
                        <T variant="caption" color={colors.warning}>
                          {readiness.setupHint}
                        </T>
                      )}
                    </View>
                  </View>

                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingLeft: 44 }}>
                    <Button
                      title={playing ? "Stop" : "Preview"}
                      icon={playing ? Square : Play}
                      variant="secondary"
                      size="sm"
                      disabled={!canPreviewEngine && !engine.keyProvider}
                      onPress={() => previewEngine(engine)}
                    />
                    <Button
                      title={active ? "Selected" : !readiness.ready && engine.keyProvider ? "Set up" : "Use"}
                      variant={active ? "primary" : "secondary"}
                      size="sm"
                      disabled={!canUse || active}
                      onPress={() => chooseEngine(engine)}
                    />
                  </View>
                </View>
              </View>
            );
          })}
        </Group>
        <Note>{supported ? "Saved on your computer, for every phone." : UPDATE_COMPUTER + " for more providers."}</Note>
      </View>

      <View style={{ gap: space.md }}>
        <View>
          <Label>Voice and playback</Label>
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
                  <T variant="body">Speed</T>
                  <T variant="body" color="muted">
                    {speedLabel(speed)}
                  </T>
                </View>
                <Slider value={speed} min={0.5} max={2} step={0.05} onChange={setSpeed} label="Speed" />
              </View>
            )}
            <Row
              title="Read replies aloud"
              subtitle="In the chat that is open"
              toggled={readAloud}
              onToggle={(on) => {
                setChatPrefs({ readAloud: on });
                if (voice) save({ tts: { auto: on } });
              }}
            />
          </Group>
          {onPhone ? <Note>Voice and speed are saved on this phone.</Note> : !hasSpeed ? <Note>Gemini reads at its own speed.</Note> : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
          <Button
            title={speakingId === SAMPLE_ID ? "Stop" : "Play sample"}
            icon={speakingId === SAMPLE_ID ? Square : Play}
            variant="secondary"
            size="sm"
            onPress={speakingId === SAMPLE_ID ? stopSpeech : playCurrentSample}
          />
        </View>

        <VibeShortlist
          provider={ttsProvider}
          voices={vibePool}
          selectedVoice={chosenVoice}
          previewingId={previewingVibeId}
          disabled={!onPhone && !voice}
          onPreview={previewVibe}
          onSelect={(voiceId) => (onPhone ? setPhoneVoice({ voice: voiceId }) : save({ tts: { voice: voiceId } }))}
        />

        <WorkingChoice voice={voice} />
      </View>

      {botVoiceSupported && visibleBots.length > 0 && (
        <View>
          <Label>Bot voices</Label>
          <Group>
            {visibleBots.map((bot) => (
              <Row
                key={bot.id}
                leading={<BotAvatar bot={bot} size={32} animated={false} />}
                title={bot.name}
                value={botVoiceSummary(bot.voice, voice, phone.bots?.[bot.id])}
                chevron
                onPress={() => router.push(`/bot/${bot.id}/voice` as unknown as Href)}
              />
            ))}
          </Group>
          <Note>Give any bot its own voice over the shared setting.</Note>
        </View>
      )}

      {supported && !!voice && (
        <View style={{ gap: space.md }}>
          <Group>
            <Row
              leading={<IconTile icon={SlidersHorizontal} color={colors.ink2} />}
              title="Advanced"
              subtitle="Dictation, reading, live voice, keys, and local models"
              trailing={advancedOpen ? <ChevronDown size={18} color={colors.faint} strokeWidth={2.2} /> : <ChevronRight size={18} color={colors.faint} strokeWidth={2.2} />}
              onPress={() => setAdvancedOpen((prev) => !prev)}
            />
          </Group>

          {advancedOpen && (
            <AdvancedMatrix
              voice={voice}
              sttProvider={sttProvider}
              ttsProvider={ttsProvider}
              liveProvider={liveProvider}
              sttOptions={sttOptions}
              ttsOptions={ttsOptions}
              liveOptions={liveOptions}
              liveChoices={liveChoices}
              liveLack={liveLack}
              canPreviewLive={canPreviewLive}
              livePlaying={speakingId === LIVE_SAMPLE_ID}
              liveInput={phone.liveInput}
              localModelsCap={localModelsCap}
              localCount={localCount}
              onOpenSheet={openSheet}
            />
          )}
        </View>
      )}

      {sheet}
    </Page>
  );
}

function AdvancedMatrix({
  voice,
  sttProvider,
  ttsProvider,
  liveProvider,
  sttOptions,
  ttsOptions,
  liveOptions,
  liveChoices,
  liveLack,
  canPreviewLive,
  livePlaying,
  liveInput,
  localModelsCap,
  localCount,
  onOpenSheet,
}: {
  voice: LinkVoiceSettings;
  sttProvider: SttProvider;
  ttsProvider: TtsProvider;
  liveProvider: LiveProvider | null;
  sttOptions: ReturnType<typeof useVoiceOptions>;
  ttsOptions: ReturnType<typeof useVoiceOptions>;
  liveOptions: ReturnType<typeof useVoiceOptions>;
  liveChoices: Option[];
  liveLack: string | null;
  canPreviewLive: boolean;
  livePlaying: boolean;
  liveInput: LiveInput;
  localModelsCap: boolean;
  localCount: number;
  onOpenSheet: ReturnType<typeof useProviderSheet>[0];
}) {
  const { colors } = useTheme();
  const sttLack = missing("stt", sttProvider, voice);
  const ttsLack = missing("tts", ttsProvider, voice);
  const stopLiveSample = () => {
    if (useSpeakingNow.getState().id === LIVE_SAMPLE_ID) stopSpeech();
  };

  return (
    <View style={{ gap: space.md }}>
      <View>
        <Label>Dictation</Label>
        <Group>
          <Choice
            title="Provider"
            subtitle={sttLack ?? undefined}
            value={sttProvider}
            options={providerOptions("stt", STT_PROVIDERS, voice)}
            onChange={(next) => save({ stt: { provider: next as SttProvider } })}
          />
          {sttProvider === "local" ? (
            <LocalModelChoice use="dictation" voice={voice} />
          ) : sttProvider === "azure" ? (
            <TypedChoice title="Model" value={voice.stt.model ?? ""} items={withDefault(sttOptions?.models ?? [])} typing={OTHER_MODEL} onChange={(model) => save({ stt: { model } })} />
          ) : (
            !!sttOptions?.models.length && (
              <Choice title="Model" value={voice.stt.model ?? ""} options={withDefault(sttOptions.models)} onChange={(model) => save({ stt: { model: model || undefined } })} />
            )
          )}
          <Choice title="Language" value={voice.stt.language ?? ""} options={LANGUAGES} onChange={(language) => save({ stt: { language: language || undefined } })} />
        </Group>
      </View>
      <SetupRow kind="stt" provider={sttProvider} voice={voice} onOpen={onOpenSheet} />

      <View>
        <Label>Reading aloud</Label>
        <Group>
          <Choice
            title="Provider"
            subtitle={ttsLack ?? undefined}
            value={ttsProvider}
            options={providerOptions("tts", TTS_PROVIDERS, voice)}
            onChange={(next) => save({ tts: { provider: next as TtsProvider } })}
          />
          {ttsProvider === "local" ? (
            <LocalModelChoice use="reading" voice={voice} />
          ) : ttsProvider === "azure" ? (
            <TypedChoice title="Model" value={voice.tts.model ?? ""} items={withDefault(ttsOptions?.models ?? [])} typing={OTHER_MODEL} onChange={(model) => save({ tts: { model, voice: "" } })} />
          ) : (
            ttsProvider !== "device" &&
            !!ttsOptions?.models.length && (
              <Choice title="Model" value={voice.tts.model ?? ""} options={withDefault(ttsOptions.models)} onChange={(model) => save({ tts: { model: model || undefined } })} />
            )
          )}
        </Group>
      </View>
      <SetupRow kind="tts" provider={ttsProvider} voice={voice} onOpen={onOpenSheet} />

      <View>
        <Label>Live voice</Label>
        <Group>
          <Choice
            title="Provider"
            subtitle={liveLack ?? undefined}
            value={liveProvider ?? ""}
            options={liveChoices}
            onChange={(next) => {
              stopLiveSample();
              save({ live: { provider: (next || null) as LiveProvider | null } });
            }}
          />
          {liveProvider === "azure" ? (
            <TypedChoice title="Model" value={voice.live.model ?? ""} items={withDefault(liveOptions?.models ?? [])} typing={OTHER_MODEL} onChange={(model) => save({ live: { model } })} />
          ) : (
            !!liveProvider &&
            !!liveOptions?.models.length && (
              <Choice title="Model" value={voice.live.model ?? ""} options={withDefault(liveOptions.models)} onChange={(model) => save({ live: { model: model || undefined } })} />
            )
          )}
          {liveProvider === "azure" ? (
            <TypedChoice
              title="Voice"
              value={voice.live.voice ?? ""}
              items={withDefault(liveOptions?.voices ?? [])}
              typing={OTHER_LIVE_VOICE}
              onChange={(next) => {
                stopLiveSample();
                save({ live: { voice: next || undefined } });
              }}
            />
          ) : (
            !!liveProvider &&
            !!liveOptions?.voices.length && (
              <Choice
                title="Voice"
                value={voice.live.voice ?? ""}
                options={withDefault(liveOptions.voices)}
                onChange={(next) => {
                  stopLiveSample();
                  save({ live: { voice: next || undefined } });
                }}
              />
            )
          )}
        </Group>
      </View>
      {canPreviewLive && liveProvider && (
        <View style={{ alignItems: "flex-start" }}>
          <Button
            title={livePlaying ? "Stop" : "Play live sample"}
            icon={livePlaying ? Square : Play}
            variant="secondary"
            size="sm"
            onPress={livePlaying ? stopSpeech : () => previewLiveVoice(LIVE_SAMPLE_ID, { provider: liveProvider, ...(voice.live.voice && { voice: voice.live.voice }) })}
          />
        </View>
      )}
      <SetupRow kind="live" provider={liveProvider} voice={voice} onOpen={onOpenSheet} />

      {!!liveProvider && (
        <View>
          <Label>How you talk</Label>
          <Segmented options={LIVE_INPUTS} value={liveInput} onChange={(next) => setPhoneVoice({ liveInput: next })} />
          <Note>{liveInputLine(liveInput) + " Saved on this phone."}</Note>
        </View>
      )}

      <Group>
        <Row
          leading={<IconTile icon={KeyRound} color={colors.ink2} />}
          title="Keys and servers"
          subtitle={keysSummary(voice)}
          chevron
          onPress={() => router.push("/settings/voice/keys" as unknown as Href)}
        />
        {localModelsCap && (
          <Row
            leading={<IconTile icon={Cpu} color={colors.ink2} />}
            title="Local models"
            subtitle="Speech that runs on your computer"
            value={localCount ? localCount + " installed" : "None"}
            chevron
            onPress={() => router.push("/settings/voice/models" as unknown as Href)}
          />
        )}
      </Group>
    </View>
  );
}
