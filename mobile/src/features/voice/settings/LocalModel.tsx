// Settings › Voice › Local models › one model: its size and license, Preview (played on this phone),
// Install with live progress, Cancel, and Remove behind a confirmation. Install, cancel and remove
// change the computer and are the owner's; a member sees the model and can hear it.
import { router, useLocalSearchParams } from "expo-router";
import { Download, Play, Square, Trash2, X } from "lucide-react-native";
import { useState } from "react";
import { Alert, Linking, Platform, View } from "react-native";
import { usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Button, Group, Page, Row, space, T, useTheme } from "@/ui";
import { modelAction, modelPercent, modelSize, modelState } from "../localModels";
import { useVoiceSettings } from "../state";
import { previewLocalModel, useSpeakingNow } from "../tts";
import { Choice, Note } from "./shared";

export default function LocalModel() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { colors } = useTheme();
  const voice = useVoiceSettings();
  const owner = usePart("meta")?.you?.kind !== "member";
  const speaking = useSpeakingNow((state) => state.id);
  const [busy, setBusy] = useState(false);
  const model = voice?.providers.local.models.find((item) => item.id === id);
  const [chosenVoice, setChosenVoice] = useState("");
  if (!model) return <Page title="Local model">{null}</Page>;
  const previewId = "local-model-" + model.id;
  const action = modelAction(model);
  const pct = modelPercent(model);
  const run = async (work: Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await attempt(work, done);
    } finally {
      setBusy(false);
    }
  };
  const remove = () => {
    const go = () => void run(api["link.voice.models.remove"](model.id), model.name + " removed");
    if (Platform.OS === "web") return go();
    Alert.alert("Remove " + model.name + "?", "Its files (" + modelSize(model) + ") are deleted from your computer. Bots that read with it go back to the computer's own voice until you choose another.", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: go },
    ]);
  };
  return (
    <Page title={model.name}>
      <View>
        <Group>
          <Row title="Status" value={modelState(model)} />
          {action === "cancel" && (
            <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.xs }} accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: pct }}>
              <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.line, overflow: "hidden" }}>
                <View style={{ width: pct + "%", height: "100%", backgroundColor: colors.accent }} />
              </View>
              <T variant="footnote" color="muted">
                {Math.round((model.job?.received ?? 0) / 1e6)} of {Math.round((model.job?.total ?? 0) / 1e6)} MB
              </T>
            </View>
          )}
          {model.job?.state === "failed" && model.job.error ? <Row title="Problem" subtitle={model.job.error} subtitleLines={3} /> : null}
          <Row title="Download" value={modelSize(model)} />
          <Row title="License" value={model.license} chevron={!!model.licenseUrl} onPress={model.licenseUrl ? () => void Linking.openURL(model.licenseUrl!) : undefined} />
          {model.languages?.length ? <Row title="Languages" value={model.languages.length > 4 ? model.languages.length + " languages" : model.languages.join(", ")} /> : null}
          {model.installed && (model.voices?.length ?? 0) > 1 && (
            <Choice title="Voice to preview" value={chosenVoice} options={model.voices!.map((item) => ({ value: item.id === "default" ? "" : item.id, label: item.name }))} onChange={setChosenVoice} />
          )}
        </Group>
        <Note>
          {(model.supported === false
            ? "Your computer can't run " + model.name + " yet. You can still hear the sample."
            : model.installed
              ? "Choose it under Reading aloud, or as a bot's own reading voice."
              : "Every file is checked before the model is put in place. A download that stops picks up where it left off.") + (model.attribution ? " " + model.attribution : "")}
        </Note>
      </View>
      <View style={{ gap: space.sm, paddingHorizontal: space.lg }}>
        {model.preview && (
          <Button title={speaking === previewId ? "Stop" : "Preview"} icon={speaking === previewId ? Square : Play} variant="secondary" onPress={() => previewLocalModel(previewId, model.id, model.installed ? chosenVoice || undefined : undefined)} wide />
        )}
        {owner && action === "install" && <Button title={"Install (" + modelSize(model) + ")"} icon={Download} onPress={() => void run(api["link.voice.models.install"](model.id))} loading={busy} wide />}
        {owner && action === "retry" && <Button title="Try again" icon={Download} onPress={() => void run(api["link.voice.models.install"](model.id))} loading={busy} wide />}
        {owner && action === "cancel" && <Button title="Cancel download" icon={X} variant="secondary" onPress={() => void run(api["link.voice.models.cancel"](model.id))} loading={busy} wide />}
        {owner && action === "remove" && <Button title="Remove" icon={Trash2} variant="danger" onPress={remove} loading={busy} wide />}
        {!owner && action !== "none" && (
          <T variant="footnote" color="muted" center>
            Only the computer's owner installs or removes models.
          </T>
        )}
      </View>
    </Page>
  );
}

export const openLocalModels = () => router.push("/settings/voice/models" as never);
