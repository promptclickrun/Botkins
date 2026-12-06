// Settings › General, as on the computer: the default model. The harness, tool loading and Claude
// artifacts are under Settings › Advanced (Advanced.tsx). The computer's own background and storage
// are on its page in Settings › Computers.
import { type Href, router } from "expo-router";
import { SlidersHorizontal } from "lucide-react-native";
import { describeChoice, useDefaultProvider } from "@/features/models/shared";
import { useModels, usePart, useSettings } from "@/state/hooks";
import { brand, Group, IconTile, Page, ProviderIcon, Row } from "@/ui";

export default function General() {
  const settings = useSettings();
  const models = useModels();
  const defaultProvider = useDefaultProvider();
  const meta = usePart("meta");
  const owner = meta?.you?.kind !== "member";
  const model = describeChoice(settings?.model, models, defaultProvider);
  return (
    <Page title="General">
      <Group>
        <Row leading={<ProviderIcon provider={model.provider} name={model.providerLabel} size={32} tile />} title="Default model" value={models && settings ? model.name : undefined} chevron onPress={() => router.push("/models")} />
        {owner && <Row leading={<IconTile icon={SlidersHorizontal} color={brand.rose} />} title="Harness and tool loading" subtitle="In Advanced" chevron onPress={() => router.push("/settings/advanced" as Href)} />}
      </Group>
    </Page>
  );
}
