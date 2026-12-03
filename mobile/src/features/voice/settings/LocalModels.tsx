// Settings › Voice › Local models: speech models that run on the computer, with no key or account.
// A short list grouped like Channels (one row each, with a chevron); the model's own page is one tap
// deeper (LocalModel.tsx). The list is the `voice` part's providers.local.models, which the computer
// sends again as a download moves.
import { type Href, router } from "expo-router";
import { Mic, Volume2 } from "lucide-react-native";
import { View } from "react-native";
import { useCapability, useOnline } from "@/state/hooks";
import { Group, IconTile, Label, Loading, Page, Row, useTheme } from "@/ui";
import { modelSize, modelState } from "../localModels";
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
          <Group>
            {models
              .filter((model) => model.kind === kind)
              .map((model) => (
                <Row
                  key={model.id}
                  leading={<IconTile icon={icon} color={model.installed ? colors.accent : colors.ink2} />}
                  title={model.name}
                  subtitle={[model.detail, modelSize(model)].filter(Boolean).join(" · ")}
                  value={modelState(model)}
                  chevron
                  onPress={() => router.push(("/settings/voice/models/" + encodeURIComponent(model.id)) as unknown as Href)}
                />
              ))}
          </Group>
        </View>
      ))}
      <Note>These run on your computer, with no key or account, and nothing you say leaves it. A model is downloaded only when you install it.</Note>
    </Page>
  );
}
