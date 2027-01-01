// A bot's own voice ("bot-voice-v1"): who reads its replies and who talks in live voice with it, when
// that isn't what Settings › Voice says. A choice left on "Same as Settings" follows Settings. The
// computer keeps the choices with the bot; keys stay shared. When the bot reads with "This phone"
// its system voice is kept on this phone, because a system voice isn't portable.
import { VoiceSetup } from "@/features/voice/settings/NeuPicker";
import { router, useLocalSearchParams } from "expo-router";
import { Play, RotateCw, Square } from "lucide-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import type { Bot, BotVoiceContext, LiveProvider, TtsProvider, VoiceSettings } from "@/link/types";
import { effectiveLive, effectiveTts, tidyVoice, unpinIfBare, withProvider, withSection, withWorking } from "@/features/voice/botVoice";
import { DEFAULT_WORKING_LEVEL, WORKING_LEVEL_NAMES, WORKING_LEVELS, type WorkingLevel } from "@/features/voice/workingSound";
import { LIVE_PROVIDERS, missing, providerName, TTS_PROVIDERS } from "@/features/voice/choices";
import { useVoiceOptions } from "@/features/voice/options";
import { neuModule } from "@/features/voice/neu";
import { tinyModule } from "@/features/voice/tinyAsr";
import { setBotDeviceVoice, setPhoneVoice, usePhoneVoice } from "@/features/voice/prefs";
import { Choice, Note, type Option, speedLabel, useSpeed, useWorkingSoundSupported } from "@/features/voice/settings/shared";
import { builtFor } from "@/features/voice/settings/LiveVoice";
import { liveModelRow } from "@/features/voice/settings/LiveModelField";
import { resolveVoiceHost, useBotVoiceSupported, useLiveVoicePreviewSupported, useVoiceCapability, useVoiceSettings, voiceSettings } from "@/features/voice/state";
import { canPreviewLiveProvider, type PhoneVoice, phoneLanguage, phoneVoices, previewLiveVoice, previewLocalModel, speakText, stopSpeech, useSpeakingNow } from "@/features/voice/tts";
import { planBotVibePreview } from "@/features/voice/preview";
import { VibeShortlist } from "@/features/voice/VibeShortlist";
import type { VoiceOptionLike, VoiceVibeSuggestion } from "@/features/voice/engines";
import { useBot, useMember, useOnline } from "@/state/hooks";
import { phoneModelVoices } from "@/features/voice/phone/engine";
import { applyBotPick } from "@/features/voice/phone/pick";
import { useBotLocalPicks, useHost } from "@/features/voice/phone/hooks";
import { LOCAL_MODELS } from "@/features/voice/settings/LocalModels";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { Button, EmptyState, Group, Label, Loading, More, Row, Sheet, Slider, space, T } from "@/ui";

const SAMPLE = "Hi, I'm your Botkin. This is how I sound.";
const QUALITY = { premium: "Premium", enhanced: "Enhanced", default: undefined };
const VOICE_CONTEXT_CAPABILITY = "bot-voice-context-v1";
const UPDATE_APP_ON_COMPUTER = "Update the app on your computer";

/** The shared choice, named, as the first row of a list. */
const same = (subtitle?: string): Option => ({ value: "", label: "Same as Settings", subtitle });
/** What a provider lists, under a first row that says what an empty choice means. */
const listed = (first: string, items: { id: string; name: string; subtitle?: string }[]): Option[] => [{ value: "", label: first }, ...items.map((item) => ({ value: item.id, label: item.name, subtitle: item.subtitle }))];

export default function BotVoice() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const bot = useBot(id);
  const synced = useApp((state) => state.synced);
  const supported = useBotVoiceSupported({ botId: id });
  const voice = useVoiceSettings({ botId: id });
  const online = useOnline();
  if (!bot) return <Sheet title="Voice">{synced ? <EmptyState title="This bot is gone" action="Go back" onAction={() => router.back()} /> : <Loading />}</Sheet>;
  if (!supported)
    return (
      <Sheet title="Voice">
        <Group>
          <Row title="Voice" subtitle={UPDATE_APP_ON_COMPUTER} disabled />
        </Group>
      </Sheet>
    );
  if (!voice) return <Sheet title="Voice">{online ? <Loading /> : <EmptyState title="Your computer isn't reachable" />}</Sheet>;
  return (
    <Sheet title="Voice">
      <Reading key={"reading:" + bot.id} bot={bot} voice={voice} />
      <PhoneRun bot={bot} voice={voice} />
      <Live key={bot.id} bot={bot} voice={voice} />
      <Working bot={bot} voice={voice} />
      <VoiceDigest bot={bot} />
    </Sheet>
  );
}

/** Saves the bot's voice on the computer. A voice with nothing set is cleared. */
const saveVoice = (bot: Bot, voice: Bot["voice"] | null) => void attempt(api.updateBot(bot.id, { voice: tidyVoice(voice ?? undefined) }));

export function Reading({ bot, voice }: { bot: Bot; voice: VoiceSettings }) {
  const own = bot.voice?.tts;
  const effective = effectiveTts(voice.tts, own);
  // Browsing a local model must not change this bot's configured route. NeuTTS
  // voices stay on this device and never become model ids on the computer.
  const synthetic = usePhoneVoice(prefs => prefs.synthetic?.[bot.id] ?? "");
  const neuAvailable = !!neuModule() && !!tinyModule();
  const [browse, setBrowse] = useState<"models" | "neu" | null>(null);
  const neu = browse === "neu" || !!synthetic;
  const provider: TtsProvider = neu || browse ? "local" : effective.provider;
  const onPhone = provider === "device";
  const options = useVoiceOptions("tts", neu || browse ? null : provider, voice, effective.model, { botId: bot.id });
  const local = usePhoneVoice((prefs) => prefs.bots?.[bot.id]);
  const phoneSpeed = usePhoneVoice((prefs) => prefs.speed);
  const [voices, setVoices] = useState<PhoneVoice[] | undefined>();
  const language = voice.stt.language || phoneLanguage();
  useEffect(() => {
    if (!onPhone) return;
    let live = true;
    void phoneVoices(language).then((found) => live && setVoices(found));
    return () => {
      live = false;
    };
  }, [onPhone, language]);
  const localRow = useBotLocalPicks(bot.id, "reading", voice.providers.local.models, own?.provider === "local" ? own.model : undefined);
  const models: Option[] = [...localRow.picks];
  if (neuAvailable || synthetic) models.unshift({ value: "neu", label: "NeuTTS Mini 1", subtitle: neuAvailable ? "This phone" : "Unavailable" });
  const needs = (item: TtsProvider) => item === "local" && models.length ? null : missing("tts", item, voice);
  const ready = TTS_PROVIDERS.filter(item => item === own?.provider || !needs(item));
  const providerChoices: Option[] = [same(providerName(voice.tts.provider)), ...ready.map(item => ({ value: item, label: providerName(item), subtitle: needs(item) ?? undefined }))];
  const lack = needs(provider);
  // Commit phone preferences only when the computer accepts the provider change.
  function changeRoute(next: Bot["voice"] | null, model: string) {
    stopSpeech();
    void attempt(api.updateBot(bot.id, { voice: tidyVoice(next ?? undefined) }).then(() => {
      localRow.pick(model);
      if (synthetic) setPhoneVoice({ synthetic: { ...usePhoneVoice.getState().synthetic, [bot.id]: "" } });
      setBrowse(null);
    }));
  }
  const fits = provider === voice.tts.provider;
  const none = fits ? "Same as Settings" : "Default";
  const hasSpeed = provider !== "gemini";
  const configured = !neu && !browse;
  const localModels = provider === "local";
  // Phonon on this phone has its own voices; the computer's list is for its models.
  const phonePick = configured && localModels && localRow.value.startsWith("phone:") ? localRow.value.slice("phone:".length) : null;
  const [phoneModelVoiceIds, setPhoneModelVoiceIds] = useState<string[] | undefined>();
  useEffect(() => {
    if (!phonePick) return;
    let live = true;
    void phoneModelVoices(phonePick).then((found) => live && setPhoneModelVoiceIds(found));
    return () => {
      live = false;
    };
  }, [phonePick]);
  const shown = onPhone ? (local?.speed ?? phoneSpeed) : (effective.speed ?? 1);
  // Saved a moment after the slider stops, into the bot's voice as it is then: a provider or voice
  // picked meanwhile is not undone.
  const [speed, setSpeed] = useSpeed(shown, (next) => {
    const now = useApp.getState().parts.bots?.find((item) => item.id === bot.id) ?? bot;
    if (effectiveTts(voiceSettings({ botId: bot.id })?.tts ?? voice.tts, now.voice?.tts).provider === "device") setBotDeviceVoice(bot.id, { speed: next });
    else saveVoice(now, withSection(now.voice, "tts", { speed: next }));
  });
  const voiceOptions: Option[] = onPhone
    ? listed("Default", (voices ?? []).map((item) => ({ id: item.id, name: item.name, subtitle: QUALITY[item.quality] })))
    : phonePick
      ? listed("Default", (phoneModelVoiceIds ?? []).map((id) => ({ id, name: id })))
      : listed(none, options?.voices ?? []);
  const loadingVoices = onPhone ? voices === undefined : phonePick ? phoneModelVoiceIds === undefined : options === undefined;
  const previewSupported = useLiveVoicePreviewSupported({ botId: bot.id });
  const speakingId = useSpeakingNow((state) => state.id);
  const playing = speakingId === "bot-voice-sample";
  const vibePool: VoiceOptionLike[] = useMemo(() => {
    if (onPhone) return (voices ?? []).map((item) => ({ id: item.id, name: item.name, language: item.language }));
    if (phonePick) return (phoneModelVoiceIds ?? []).map((id) => ({ id, name: id }));
    return (options?.voices ?? []).map((item) => ({ id: item.id, name: item.name, language: item.language }));
  }, [onPhone, phonePick, voices, phoneModelVoiceIds, options]);
  const selectedVoiceId = onPhone ? (local?.voice ?? "") : phonePick ? (localRow.voice ?? "") : (own?.voice ?? "");
  const previewVibe = (item: VoiceVibeSuggestion) => {
    const id = `bot-vibe:${bot.id}:${item.id}`;
    if (speakingId === id) {
      stopSpeech();
      return;
    }
    const plan = planBotVibePreview({
      item,
      botId: bot.id,
      provider,
      onPhone,
      phonePick,
      speed,
      hasSpeed,
      livePreviewSupported: previewSupported,
      canPreviewLive: canPreviewLiveProvider,
    });
    if (plan.kind === "device") {
      speakText(id, plan.text, { provider: "device", voice: plan.voice, speed: plan.speed });
      return;
    }
    if (plan.kind === "local") {
      previewLocalModel(id, plan.modelId, plan.voice);
      return;
    }
    if (plan.kind === "live") {
      previewLiveVoice(id, { provider: plan.provider, voice: plan.voice, botId: plan.botId, text: plan.text });
      return;
    }
    speakText(id, plan.text, { botId: plan.botId, voice: plan.voice, speed: plan.speed });
  };
  const previewingVibeId = speakingId?.startsWith(`bot-vibe:${bot.id}:`) ? speakingId.slice(`bot-vibe:${bot.id}:`.length) : null;
  return (
    <View>
      <Label>Reading aloud</Label>
      <Group>
        <Choice title="Provider" subtitle={lack ?? undefined} value={neu || browse ? "local" : own?.provider ?? ""} options={providerChoices} onChange={(next) => {
          if (next === "local" && models.length) {
            if (!neu && effective.provider !== "local") setBrowse("models");
          } else changeRoute(withProvider(bot.voice, "tts", next || undefined), "");
        }} />
        {localModels ? (
          <Choice
            title="Model"
            value={neu ? "neu" : browse ? "" : localRow.value}
            options={[fits ? same() : { value: "", label: "Choose a model" }, ...models]}
            onChange={(next) => {
              if (next === "neu") { setBrowse("neu"); return; }
              if (!next && !fits) { setBrowse(null); return; }
              const model = applyBotPick(next).hostModel || undefined;
              const section = withSection(bot.voice, "tts", { provider: next ? "local" : undefined, model, voice: undefined });
              changeRoute(section, next);
            }}
          />
        ) : !onPhone && !!options?.models.length && <Choice title="Model" value={own?.model ?? ""} options={listed(none, options.models.filter((item) => item.id))} onChange={(model) => saveVoice(bot, unpinIfBare(withSection(bot.voice, "tts", { ...(model ? { provider: own?.provider ?? provider } : {}), model: model || undefined }), "tts", voice.tts.provider))} />}
        {configured && (loadingVoices ? <Row title="Voice" value="Loading…" disabled /> : voiceOptions.length > 1 && <Choice title="Voice" value={selectedVoiceId} options={voiceOptions} onChange={(next) => (phonePick ? localRow.setVoice(next || undefined) : onPhone ? setBotDeviceVoice(bot.id, { voice: next || undefined }) : saveVoice(bot, unpinIfBare(withSection(bot.voice, "tts", { ...(next ? { provider: own?.provider ?? provider } : {}), voice: next || undefined }), "tts", voice.tts.provider)))} />)}
        {configured && hasSpeed && (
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
      </Group>
      {neu ? neuAvailable
        ? <VoiceSetup bot={bot.id} saved={synthetic} onChoose={() => setBrowse(null)} />
        : <Note>Voice unavailable on this phone. Choose another model or provider.</Note>
      : browse ? <Note>Choose a model to use for this bot.</Note> : null}
      {configured && <>
      {onPhone ? <Note>Voice and speed are saved on this phone.</Note> : !hasSpeed ? <Note>Gemini reads at its own speed.</Note> : null}
      <View style={{ alignItems: "flex-start", marginTop: space.md }}>
        <Button title={playing ? "Stop" : "Play a sample"} icon={playing ? Square : Play} variant="secondary" size="sm" onPress={playing ? stopSpeech : () => speakText("bot-voice-sample", SAMPLE, { botId: bot.id })} />
      </View>
      {vibePool.length > 0 && <View style={{ marginTop: space.md }}>
        <VibeShortlist
          provider={provider}
          voices={vibePool}
          selectedVoice={selectedVoiceId}
          previewingId={previewingVibeId}
          onPreview={previewVibe}
          onSelect={(next) =>
            phonePick
              ? localRow.setVoice(next || undefined)
              : onPhone
                ? setBotDeviceVoice(bot.id, { voice: next || undefined })
                : saveVoice(bot, unpinIfBare(withSection(bot.voice, "tts", { ...(next ? { provider: own?.provider ?? provider } : {}), voice: next || undefined }), "tts", voice.tts.provider))
          }
        />
      </View>}
      </>}
    </View>
  );
}

function Live({ bot, voice }: { bot: Bot; voice: VoiceSettings }) {
  const own = bot.voice?.live;
  const effective = effectiveLive(voice.live, own);
  const provider: LiveProvider | null = effective.provider;
  const options = useVoiceOptions("live", provider, voice, effective.model, { botId: bot.id });
  const previewSupported = useLiveVoicePreviewSupported({ botId: bot.id });
  const playing = useSpeakingNow((state) => state.id === "bot-live-voice-sample");
  const lackOf = (item: LiveProvider) => missing("live", item, voice) ?? (builtFor(item) ? null : "Update the app for this one");
  const ready = LIVE_PROVIDERS.filter((item) => item === own?.provider || !lackOf(item));
  const providerChoices: Option[] = [same(voice.live.provider ? providerName(voice.live.provider) : "Off"), ...ready.map((item) => ({ value: item, label: providerName(item), subtitle: lackOf(item) ?? undefined }))];
  const none = provider === voice.live.provider ? "Same as Settings" : "Default";
  const member = useMember();
  const sendsBrief = useVoiceCapability(VOICE_CONTEXT_CAPABILITY, { botId: bot.id }) && !member;
  const notes = [
    ...(sendsBrief && provider ? ["Live calls send " + providerName(provider) + " a brief from " + bot.name + "'s identity, your profile, preferences and memory."] : []),
    ...(ready.length < LIVE_PROVIDERS.length ? ["Add more providers in Settings › Voice."] : []),
  ];
  const canPreview = previewSupported && canPreviewLiveProvider(provider) && !lackOf(provider);
  useEffect(() => () => {
    if (useSpeakingNow.getState().id === "bot-live-voice-sample") stopSpeech();
  }, [bot.id]);
  const stopLiveSample = () => {
    if (useSpeakingNow.getState().id === "bot-live-voice-sample") stopSpeech();
  };
  return (
    <View>
      <Label>Live voice</Label>
      <Group>
        <Choice
          title="Provider"
          subtitle={provider ? (lackOf(provider) ?? undefined) : undefined}
          value={own?.provider ?? ""}
          options={providerChoices}
          onChange={(next) => {
            stopLiveSample();
            saveVoice(bot, withProvider(bot.voice, "live", next || undefined));
          }}
        />
        {liveModelRow({
          provider,
          model: own?.model,
          example: options?.models[0]?.id,
          placeholder: none,
          onSave: (model) => {
            const next = withSection(bot.voice, "live", { ...(model && { provider: provider ?? undefined }), model: model || undefined });
            return api.updateBot(bot.id, { voice: unpinIfBare(next, "live", voice.live.provider) });
          },
        })}
        {!!provider && !!options?.voices.length && (
          <Choice
            title="Voice"
            value={own?.voice ?? ""}
            options={listed(none, options.voices)}
            onChange={(next) => {
              stopLiveSample();
              saveVoice(bot, unpinIfBare(withSection(bot.voice, "live", { ...(next ? { provider: own?.provider ?? provider ?? undefined } : {}), voice: next || undefined }), "live", voice.live.provider));
            }}
          />
        )}
      </Group>
      {!!notes.length && <Note>{notes.join(" ")}</Note>}
      {canPreview && provider && (
        <View style={{ alignItems: "flex-start", marginTop: space.md }}>
          <Button
            title={playing ? "Stop" : "Play a sample"}
            icon={playing ? Square : Play}
            variant="secondary"
            size="sm"
            onPress={playing ? stopSpeech : () => previewLiveVoice("bot-live-voice-sample", { provider, ...(effective.voice && { voice: effective.voice }), botId: bot.id })}
          />
        </View>
      )}
    </View>
  );
}

/**
 * The bot's own dictation model when dictation uses Local models and this phone has one: "Same as
 * Settings", a model on this phone, or the computer. Kept on this phone (phone/runLocation.ts).
 */
function PhoneRun({ bot, voice }: { bot: Bot; voice: VoiceSettings }) {
  const supported = useVoiceCapability(LOCAL_MODELS, { botId: bot.id });
  const host = useHost(resolveVoiceHost({ botId: bot.id }));
  const dictation = useBotLocalPicks(bot.id, "dictation", voice.providers.local.models, undefined);
  const phoneDictation = dictation.picks.some((item) => item.value.startsWith("phone:"));
  // Reading's model is in Reading aloud above. Dictation has no provider of a bot's own, so its local model is picked here.
  if (!supported || !host.id || voice.stt.provider !== "local" || !phoneDictation) return null;
  return (
    <View>
      <Label>Dictation</Label>
      <Group>
        <Choice title="Model" value={dictation.value} options={[same(), ...dictation.picks]} onChange={(next) => void dictation.pick(next)} />
      </Group>
      <Note>{"Kept on this phone. If this phone can't, " + host.name + " does it, and says so."}</Note>
    </View>
  );
}

/** The bot's own working sound in voice mode, over Settings › Voice. "Same as Settings" follows it. */
function Working({ bot, voice }: { bot: Bot; voice: VoiceSettings }) {
  const supported = useWorkingSoundSupported({ botId: bot.id });
  if (!supported) return null;
  const shared: WorkingLevel = voice.working?.level ?? DEFAULT_WORKING_LEVEL;
  const options: Option[] = [{ value: "", label: "Same as Settings", subtitle: WORKING_LEVEL_NAMES[shared] }, ...WORKING_LEVELS.map((id) => ({ value: id, label: WORKING_LEVEL_NAMES[id] }))];
  return (
    <View>
      <Group>
        <Choice title="Working sound" value={bot.voice?.working ?? ""} options={options} onChange={(next) => saveVoice(bot, withWorking(bot.voice, (next || undefined) as WorkingLevel | undefined))} />
      </Group>
      <Note>Plays in voice mode while it works on a reply.</Note>
    </View>
  );
}

function formatDigestSize(bytes: number, maxBytes: number): string {
  const maxKb = Math.round(maxBytes / 1024);
  if (bytes < 1024) return `${bytes} B of ${maxKb} KB`;
  return `${(bytes / 1024).toFixed(1)} KB of ${maxKb} KB`;
}

function formatDigestTime(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Owner-only read-only view of the compiled voice context digest with manual Rebuild. */
function VoiceDigest({ bot }: { bot: Bot }) {
  const member = useMember();
  const supported = useVoiceCapability(VOICE_CONTEXT_CAPABILITY, { botId: bot.id });
  const [digest, setDigest] = useState<BotVoiceContext | null>(null);
  const [loading, setLoading] = useState(true);
  const [rebuilding, setRebuilding] = useState(false);
  const [error, setError] = useState("");
  const visible = !member && supported;
  const mountedRef = useRef(true);
  const activeBotRef = useRef(bot.id);
  const requestSeqRef = useRef(0);
  activeBotRef.current = bot.id;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);
  const isCurrent = (seq: number, targetBotId: string) =>
    mountedRef.current && activeBotRef.current === targetBotId && requestSeqRef.current === seq;
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    const targetBotId = bot.id;
    setDigest(null);
    setRebuilding(false);
    setError("");
    if (!visible) {
      setLoading(false);
      return;
    }
    setLoading(true);
    api
      .botVoiceContext(targetBotId)
      .then((next) => {
        if (isCurrent(seq, targetBotId)) setDigest(next);
      })
      .catch((e) => {
        if (isCurrent(seq, targetBotId)) setError(e instanceof Error ? e.message : "Couldn't read the voice digest.");
      })
      .finally(() => {
        if (isCurrent(seq, targetBotId)) setLoading(false);
      });
    return () => {
      if (requestSeqRef.current === seq) requestSeqRef.current += 1;
    };
  }, [bot.id, visible]);
  if (!visible) return null;
  const rebuild = async () => {
    const targetBotId = bot.id;
    const seq = ++requestSeqRef.current;
    setRebuilding(true);
    setError("");
    try {
      const next = await api.rebuildBotVoiceContext(targetBotId);
      if (!isCurrent(seq, targetBotId)) return;
      setDigest(next);
      if (next.lastError) setError(next.lastError);
    } catch (e) {
      if (!isCurrent(seq, targetBotId)) return;
      setError(e instanceof Error ? e.message : "Couldn't rebuild the voice digest.");
    } finally {
      if (isCurrent(seq, targetBotId)) setRebuilding(false);
    }
  };
  const updated = formatDigestTime(digest?.generatedAt ?? null);
  const metaParts = digest?.body
    ? [updated ? `Updated ${updated}` : null, formatDigestSize(digest.bytes, digest.maxBytes), digest.stale ? "Update scheduled" : null].filter(Boolean)
    : [];
  const shownError = error || digest?.lastError || "";
  return (
    <>
    {!!shownError && <T variant="footnote" color="danger" style={{ paddingHorizontal: space.xs }}>{shownError}</T>}
    <More title={"What " + bot.name + " knows in voice"}>
      <Group>
        <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm }}>
          {loading ? (
            <T variant="caption" color="muted">Loading…</T>
          ) : digest?.body ? (
            <>
              {metaParts.length > 0 && (
                <T variant="caption" color="muted">{metaParts.join(" · ")}</T>
              )}
              <T variant="body" selectable>{digest.body}</T>
            </>
          ) : (
            <T variant="caption" color="muted">
              Not built yet. Until then live voice uses IDENTITY.md and USER.md.
            </T>
          )}
        </View>
      </Group>
      <View style={{ alignItems: "flex-start" }}>
        <Button
          title={rebuilding ? "Rebuilding…" : "Rebuild"}
          icon={RotateCw}
          variant="secondary"
          size="sm"
          disabled={loading || rebuilding}
          onPress={() => void rebuild()}
        />
      </View>
    </More>
    </>
  );
}
