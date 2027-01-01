import NeuModel from "./NeuModel";
// Settings › Voice › Reading aloud: who reads replies, and with which model. The voice, its speed and
// whether replies are read by themselves are on Voice (VoiceSettings.tsx).
import type { TtsProvider } from "@/link/types";
import { useOnline } from "@/state/hooks";
import { Group, Loading, Page } from "@/ui";
import { missing, OTHER_MODEL, providerName, TTS_PROVIDERS } from "../choices";
import { useVoiceOptions } from "../options";
import { useVoiceSettings, useVoiceSupported } from "../state";
import { Choice, LocalModelChoice, providerOptions, save, SetupRow, TypedChoice, useProviderSheet, withDefault } from "./shared";

export default function Reading() {
  const supported = useVoiceSupported();
  const voice = useVoiceSettings();
  const online = useOnline();
  const [openSheet, sheet] = useProviderSheet(voice);
  const provider: TtsProvider = voice?.tts.provider ?? "device";
  const options = useVoiceOptions("tts", provider, voice, voice?.tts.model);
  const lack = voice ? missing("tts", provider, voice) : null;
  return (
    <Page title="Reading aloud">
      <Group>
        <Choice
          title="Provider"
          subtitle={lack ?? undefined}
          value={provider}
          options={voice ? providerOptions("tts", TTS_PROVIDERS, voice) : [{ value: "device", label: providerName("device") }]}
          onChange={(next) => save({ tts: { provider: next as TtsProvider } })}
          disabled={!voice}
        />
        {/* Azure's voices belong to its model, so a new model clears the voice, and Voice loads the ones that fit. */}
        {provider === "local" ? (
          <LocalModelChoice use="reading" voice={voice} />
        ) : provider === "azure" ? (
          <TypedChoice title="Model" value={voice?.tts.model ?? ""} items={withDefault(options?.models ?? [])} typing={OTHER_MODEL} onChange={(model) => save({ tts: { model, voice: "" } })} />
        ) : (
          provider !== "device" && !!options?.models.length && <Choice title="Model" value={voice?.tts.model ?? ""} options={withDefault(options.models)} onChange={(model) => save({ tts: { model: model || undefined } })} />
        )}
      </Group>
      <NeuModel />
      <SetupRow kind="tts" provider={provider} voice={voice} onOpen={openSheet} />
      {supported && !voice && online && <Loading />}
      {sheet}
    </Page>
  );
}
