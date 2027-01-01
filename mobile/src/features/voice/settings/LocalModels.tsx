import NeuModel from "./NeuModel";
import TinySettings from "./TinySettings";
// Settings › Voice › Local models: speech models that run on the computer or on this iPhone, with no
// key or account. A short list grouped like Channels: each row is the model's name, where it runs
// ("This phone" or the computer's name) and a chevron; install states and the Runs on choice are one
// tap deeper (LocalModel.tsx). The list is the `voice` part's providers.local.models, which the
// computer sends again as a download moves.
import { type Href, router } from "expo-router";
import { Mic, Volume2 } from "lucide-react-native";
import { View } from "react-native";
import type { LocalVoiceModel } from "@/link/types";
import { useCapability, useOnline } from "@/state/hooks";
import { Group, IconTile, Label, Loading, Page, Row, useTheme } from "@/ui";
import { phoneModelHere } from "../phone/engine";
import { useHost, usePhoneInstalled, useRunsOn } from "../phone/hooks";
import { runLabel } from "../phone/runLocation";
import { UPDATE_COMPUTER, useVoiceSettings } from "../state";
import { Note } from "./shared";

export const LOCAL_MODELS = "local-voice-models-v1";

export default function LocalModels() {
  const { colors } = useTheme();
  const voice = useVoiceSettings();
  const online = useOnline();
  const supported = useCapability(LOCAL_MODELS);
  if (!supported)
    return (
      <Page title="Local models">
        <Group>
          <Row title="Local models" subtitle={UPDATE_COMPUTER} disabled />
        </Group>
      </Page>
    );
  if (!voice) return <Page title="Local models">{online && <Loading />}</Page>;
  const models = voice.providers.local.models;
  const groups = [
    { kind: "tts" as const, title: "Reading aloud", icon: Volume2 },
    { kind: "stt" as const, title: "Dictation", icon: Mic },
  ];
  return (
    <Page title="Local models">
      {groups.map(({ kind, title, icon }) => (
        <View key={kind}>
          <Label>{title}</Label>
          {kind === "tts" ? <NeuModel /> : <TinySettings />}
          <Group>
            {models
              .filter((model) => model.kind === kind)
              .map((model) => (
                <ModelRow key={model.id} model={model} icon={icon} accent={colors.accent} muted={colors.ink2} />
              ))}
          </Group>
        </View>
      ))}
      <Note>These run with no key or account, and nothing you say leaves your devices. A model is downloaded only when you install it; one on this phone works with no network.</Note>
    </Page>
  );
}

/** One model: its name, where it runs and a chevron. */
function ModelRow({ model, icon, accent, muted }: { model: LocalVoiceModel; icon: typeof Mic; accent: string; muted: string }) {
  const voice = useVoiceSettings();
  const use = model.kind === "tts" ? "reading" : "dictation";
  const where = useRunsOn(model.id, use);
  const onPhone = usePhoneInstalled(model.id);
  const hostName = useHost().name;
  const ready = where === "phone" ? onPhone && !!phoneModelHere(model.id) : model.installed;
  return (
    <Row
      leading={<IconTile icon={icon} color={ready ? accent : muted} />}
      title={model.name}
      value={voice ? runLabel(where, hostName) : undefined}
      chevron
      onPress={() => router.push(("/settings/voice/models/" + encodeURIComponent(model.id)) as unknown as Href)}
    />
  );
}
