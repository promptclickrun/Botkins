// Settings › Voice › Live voice: who talks back, with which model and voice (the computer's,
// shared by every phone), and how this phone listens: a live conversation or push to talk (kept on
// this phone, prefs.ts).
import { Play, Square } from "lucide-react-native";
import { useEffect } from "react";
import { Switch, View } from "react-native";
import type { LiveProvider } from "@/link/types";
import { useOnline } from "@/state/hooks";
import { setPrefs, usePrefs } from "@/state/prefs";
import { Button, Group, Label, Loading, Page, Row, Segmented, switchColors, useTheme } from "@/ui";
import { Car } from "../../../../modules/botkins-car";
import { LIVE_PROVIDERS, missing, OTHER_LIVE_VOICE, providerName } from "../choices";
import { planFor } from "../live/index";
import { duplexAudio, webrtcModule } from "../native";
import { useVoiceOptions } from "../options";
import { setPhoneVoice, usePhoneVoice } from "../prefs";
import { UPDATE_COMPUTER, useLiveVoicePreviewSupported, useVoiceSettings, useVoiceSupported } from "../state";
import { canPreviewLiveProvider, previewLiveVoice, stopSpeech, useSpeakingNow } from "../tts";
import { Choice, Note, type Option, save, SetupRow, TypedChoice, useProviderSheet, withDefault, WorkingChoice } from "./shared";
import { LIVE_INPUTS, liveInputLine, UNBUILT } from "./summary";
import { liveModelRow } from "./LiveModelField";

const LIVE_SAMPLE_ID = "voice-live-sample";

/** Whether this build has what a live provider needs. */
export const builtFor = (provider: LiveProvider) => !!planFor(provider, { webrtc: webrtcModule(), duplex: duplexAudio() });

/** Only in a build with a CarPlay screen. */
export function CarListens() {
  const { colors } = useTheme();
  const on = usePrefs((prefs) => prefs.carListens);
  if (!Car) return null;
  const title = "Start listening when CarPlay opens";
  return (
    <View>
      <Label>CarPlay</Label>
      <Group>
        <Row title={title} trailing={<Switch value={on} onValueChange={(carListens) => setPrefs({ carListens })} {...switchColors(colors, on)} accessibilityLabel={title} />} />
      </Group>
      <Note>{on ? "Your main bot listens as soon as you open Botkins in the car. Saved on this phone." : "Botkins opens on your team in the car and waits for a tap. Saved on this phone."}</Note>
    </View>
  );
}

export default function LiveVoice() {
  const supported = useVoiceSupported();
  const previewSupported = useLiveVoicePreviewSupported();
  const voice = useVoiceSettings();
  const online = useOnline();
  const input = usePhoneVoice((prefs) => prefs.liveInput);
  const playing = useSpeakingNow((state) => state.id === LIVE_SAMPLE_ID);
  const [openSheet, sheet] = useProviderSheet(voice);
  const provider = voice?.live.provider ?? null;
  // Azure's live voices depend on the deployment (MAI-Realtime-1 lists none), so they are asked again when it changes.
  const options = useVoiceOptions("live", provider, voice, voice?.live.model);

  useEffect(() => () => {
    if (useSpeakingNow.getState().id === LIVE_SAMPLE_ID) stopSpeech();
  }, []);

  if (!supported)
    return (
      <Page title="Live voice">
        <Group>
          <Row title="Live voice" subtitle={UPDATE_COMPUTER} disabled />
        </Group>
      </Page>
    );
  if (!voice) return <Page title="Live voice">{online && <Loading />}</Page>;

  const lack = provider ? (missing("live", provider, voice) ?? (builtFor(provider) ? null : UNBUILT)) : null;
  const canPreview = previewSupported && canPreviewLiveProvider(provider) && !lack;
  const stopLiveSample = () => {
    if (useSpeakingNow.getState().id === LIVE_SAMPLE_ID) stopSpeech();
  };
  const choices: Option[] = [{ value: "", label: "Off" }, ...LIVE_PROVIDERS.map((item) => ({ value: item, label: providerName(item), subtitle: missing("live", item, voice) ?? (builtFor(item) ? undefined : UNBUILT) }))];
  return (
    <Page title="Live voice">
      <Group>
        <Choice
          title="Provider"
          subtitle={lack ?? undefined}
          value={provider ?? ""}
          options={choices}
          onChange={(next) => {
            stopLiveSample();
            save({ live: { provider: (next || null) as LiveProvider | null } });
          }}
        />
        {liveModelRow({ provider, model: voice.live.model, example: options?.models[0]?.id })}
        {/* On Azure a voice may be typed: MAI-Realtime-1 publishes none, so it lists only Default. */}
        {provider === "azure" ? (
          <TypedChoice
            title="Voice"
            value={voice.live.voice ?? ""}
            items={withDefault(options?.voices ?? [])}
            typing={OTHER_LIVE_VOICE}
            onChange={(next) => {
              stopLiveSample();
              save({ live: { voice: next || undefined } });
            }}
          />
        ) : !!provider && !!options?.voices.length && (
          <Choice
            title="Voice"
            value={voice.live.voice ?? ""}
            options={withDefault(options.voices)}
            onChange={(next) => {
              stopLiveSample();
              save({ live: { voice: next || undefined } });
            }}
          />
        )}
      </Group>
      {canPreview && provider && (
        <View style={{ alignItems: "flex-start" }}>
          <Button
            title={playing ? "Stop" : "Play sample"}
            icon={playing ? Square : Play}
            variant="secondary"
            size="sm"
            onPress={playing ? stopSpeech : () => previewLiveVoice(LIVE_SAMPLE_ID, { provider, ...(voice.live.voice && { voice: voice.live.voice }) })}
          />
        </View>
      )}
      <SetupRow kind="live" provider={provider} voice={voice} onOpen={openSheet} />
      {!!provider && (
        <View>
          <Label>How you talk</Label>
          <Segmented options={LIVE_INPUTS} value={input} onChange={(liveInput) => setPhoneVoice({ liveInput })} />
          <Note>{liveInputLine(input) + " Saved on this phone."}</Note>
        </View>
      )}
      {!!provider && <WorkingChoice voice={voice} />}
      {!!provider && <CarListens />}
      {sheet}
    </Page>
  );
}
