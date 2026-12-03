// Settings › Voice › Local models › one model. On an iPhone that can run it: "Runs on" (This phone
// or the computer, for every bot on this computer; a bot's Voice sheet can pick another), then the
// model on this phone and the model on the computer, each with its state, Install with live
// progress, Cancel, and Remove behind a confirmation. Preview plays on this phone. Installing on the
// computer is the owner's; a member sees the model and can hear it, and may install it on their own
// phone. Elsewhere (Android, a phone without the memory, an older build) only the computer's part shows.
import { router, useLocalSearchParams } from "expo-router";
import { Download, Play, Square, Trash2, X } from "lucide-react-native";
import { useState } from "react";
import { Alert, Linking, Platform, View } from "react-native";
import type { LocalVoiceModel } from "@/link/types";
import { useCapability, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Button, Group, Label, Page, Row, space, T, useTheme } from "@/ui";
import { modelAction, modelPercent, modelSize, modelState } from "../localModels";
import { phoneModelBytes } from "../phone/catalog";
import { cancelOnPhone, installOnPhone, phoneModelHere, removeFromPhone } from "../phone/engine";
import { useHost, usePhoneInstalled, usePhoneJob, useRunsOn } from "../phone/hooks";
import { phoneModelAction, phoneModelState } from "../phone/view";
import { runLabel, setRunChoice } from "../phone/runLocation";
import { useVoiceSettings } from "../state";
import { previewLocalModel, useSpeakingNow } from "../tts";
import { Choice, Note } from "./shared";
import { LOCAL_MODELS } from "./LocalModels";

/** Asks before something is deleted. */
function confirmRemove(title: string, message: string, go: () => void) {
  if (Platform.OS === "web") return go();
  Alert.alert(title, message, [
    { text: "Cancel", style: "cancel" },
    { text: "Remove", style: "destructive", onPress: go },
  ]);
}

function Progress({ received, total }: { received: number; total: number }) {
  const { colors } = useTheme();
  const pct = Math.min(100, Math.floor((100 * received) / Math.max(1, total)));
  return (
    <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.xs }} accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: pct }}>
      <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.line, overflow: "hidden" }}>
        <View style={{ width: pct + "%", height: "100%", backgroundColor: colors.accent }} />
      </View>
      <T variant="footnote" color="muted">
        {Math.round(received / 1e6)} of {Math.round(total / 1e6)} MB
      </T>
    </View>
  );
}

export default function LocalModel() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const voice = useVoiceSettings();
  const speaking = useSpeakingNow((state) => state.id);
  const model = voice?.providers.local.models.find((item) => item.id === id);
  const [chosenVoice, setChosenVoice] = useState("");
  const phone = phoneModelHere(id);
  const runsHere = useCapability(LOCAL_MODELS) && !!phone;
  const phoneInstalled = usePhoneInstalled(id ?? "");
  if (!model) return <Page title="Local model">{null}</Page>;
  const previewId = "local-model-" + model.id;
  const installedSomewhere = model.installed || phoneInstalled;
  const canPreview = !!model.preview || (runsHere && phoneInstalled && model.kind === "tts");
  return (
    <Page title={model.name}>
      {runsHere && <RunsOn model={model} />}
      {runsHere && <OnPhone model={model} />}
      <OnComputer model={model} titled={runsHere} />
      <View>
        <Group>
          <Row title="License" value={model.license} chevron={!!model.licenseUrl} onPress={model.licenseUrl ? () => void Linking.openURL(model.licenseUrl!) : undefined} />
          {model.languages?.length ? <Row title="Languages" value={model.languages.length > 4 ? model.languages.length + " languages" : model.languages.join(", ")} /> : null}
          {installedSomewhere && (model.voices?.length ?? 0) > 1 && (
            <Choice title="Voice to preview" value={chosenVoice} options={model.voices!.map((item) => ({ value: item.id === "default" ? "" : item.id, label: item.name }))} onChange={setChosenVoice} />
          )}
        </Group>
        {model.attribution ? <Note>{model.attribution}</Note> : null}
      </View>
      {canPreview && (
        <View style={{ paddingHorizontal: space.lg }}>
          <Button title={speaking === previewId ? "Stop" : "Preview"} icon={speaking === previewId ? Square : Play} variant="secondary" onPress={() => previewLocalModel(previewId, model.id, installedSomewhere ? chosenVoice || undefined : undefined)} wide />
        </View>
      )}
    </Page>
  );
}

/** Where the model runs for every bot on this computer. Kept on this phone. */
function RunsOn({ model }: { model: LocalVoiceModel }) {
  const host = useHost();
  const use = model.kind === "tts" ? "reading" : "dictation";
  const where = useRunsOn(model.id, use);
  const installed = usePhoneInstalled(model.id);
  return (
    <View>
      <Group>
        <Choice
          title="Runs on"
          value={where}
          options={[
            { value: "phone", label: runLabel("phone", host.name), subtitle: installed ? undefined : "Install it on this phone first" },
            { value: "host", label: runLabel("host", host.name) },
          ]}
          onChange={(next) => host.id && setRunChoice(host.id, "", use, next === "phone" ? { where: "phone", model: model.id } : null)}
        />
      </Group>
      <Note>{"For every bot on " + host.name + ". A bot's Voice page can pick another. If this phone can't run it, " + host.name + " does, and says so."}</Note>
    </View>
  );
}

function OnPhone({ model }: { model: LocalVoiceModel }) {
  const phone = phoneModelHere(model.id)!;
  const installed = usePhoneInstalled(model.id);
  const job = usePhoneJob(model.id);
  const view = { installed, job };
  const action = phoneModelAction(view);
  const size = Math.round(phoneModelBytes(phone) / 1e6) + " MB";
  const remove = () => confirmRemove("Remove " + model.name + " from this phone?", "Its files (" + size + ") are deleted from this phone. Bots set to run it here use your computer until you install it again.", () => removeFromPhone(model.id));
  return (
    <View>
      <Label>This phone</Label>
      <Group>
        <Row title="Status" value={phoneModelState(view)} />
        {action === "cancel" && job && <Progress received={job.received} total={job.total} />}
        {job?.state === "failed" && job.error ? <Row title="Problem" subtitle={job.error} subtitleLines={3} /> : null}
        <Row title="Download" value={size} />
      </Group>
      <View style={{ paddingHorizontal: space.lg, marginTop: space.md }}>
        {(action === "install" || action === "retry") && <Button title={action === "retry" ? "Try again" : "Install on this phone (" + size + ")"} icon={Download} onPress={() => void installOnPhone(model.id)} wide />}
        {action === "cancel" && <Button title="Cancel download" icon={X} variant="secondary" onPress={() => cancelOnPhone(model.id)} wide />}
        {action === "remove" && <Button title="Remove from this phone" icon={Trash2} variant="danger" onPress={remove} wide />}
      </View>
    </View>
  );
}

function OnComputer({ model, titled }: { model: LocalVoiceModel; titled: boolean }) {
  const host = useHost();
  const owner = usePart("meta")?.you?.kind !== "member";
  const [busy, setBusy] = useState(false);
  const action = modelAction(model);
  const run = async (work: Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await attempt(work, done);
    } finally {
      setBusy(false);
    }
  };
  const remove = () =>
    confirmRemove("Remove " + model.name + " from " + host.name + "?", "Its files (" + modelSize(model) + ") are deleted from " + host.name + ". Bots that read with it there go back to the computer's own voice until you choose another.", () => void run(api["link.voice.models.remove"](model.id), model.name + " removed"));
  return (
    <View>
      {titled && <Label>{host.name}</Label>}
      <Group>
        <Row title="Status" value={modelState(model)} />
        {action === "cancel" && <Progress received={model.job?.received ?? 0} total={model.job?.total ?? 0} />}
        {model.job?.state === "failed" && model.job.error ? <Row title="Problem" subtitle={model.job.error} subtitleLines={3} /> : null}
        <Row title="Download" value={modelSize(model)} />
      </Group>
      {model.supported === false ? <Note>{host.name + " can't run " + model.name + " yet."}</Note> : null}
      <View style={{ paddingHorizontal: space.lg, marginTop: space.md }}>
        {owner && action === "install" && <Button title={"Install on " + host.name + " (" + modelSize(model) + ")"} icon={Download} onPress={() => void run(api["link.voice.models.install"](model.id))} loading={busy} wide />}
        {owner && action === "retry" && <Button title="Try again" icon={Download} onPress={() => void run(api["link.voice.models.install"](model.id))} loading={busy} wide />}
        {owner && action === "cancel" && <Button title="Cancel download" icon={X} variant="secondary" onPress={() => void run(api["link.voice.models.cancel"](model.id))} loading={busy} wide />}
        {owner && action === "remove" && <Button title={"Remove from " + host.name} icon={Trash2} variant="danger" onPress={remove} loading={busy} wide />}
        {!owner && action !== "none" && (
          <T variant="footnote" color="muted" center>
            Only the computer's owner installs or removes models there.
          </T>
        )}
      </View>
    </View>
  );
}

export const openLocalModels = () => router.push("/settings/voice/models" as never);
