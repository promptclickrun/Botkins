// Settings › Advanced, as on the computer (desktop Settings › Advanced): the runtime plumbing kept
// out of General (the owner's cleanup, 2026-12-05). What runs a bot's turn, how its tools load and
// its prompt cache, Claude artifacts, and the computer's built-in browser. Each opens the page it had
// before, so nothing is lost: Harness keeps tool loading, the prompt cache and the tool time limit;
// the computer's page keeps the built-in browser.
import { type Href, router } from "expo-router";
import { Cpu, Globe, ImagePlus, Sparkles } from "lucide-react-native";
import { useCapability, usePart, useSettings } from "@/state/hooks";
import { brand, Group, IconTile, Page, Row } from "@/ui";
import { harnessName } from "./Harness";

export default function Advanced() {
  const settings = useSettings();
  const meta = usePart("meta");
  const claudeArtifacts = useCapability("claude-artifacts-v1");
  const nativeBrowser = useCapability("native-browser-v1");
  const images = useCapability("image-gen-v1");
  const owner = meta?.you?.kind !== "member";
  const name = meta?.name?.trim() || "your computer";
  const loading = settings?.toolLoading === "deferred" ? "On demand" : settings?.toolLoading === "always" ? "Always" : settings?.toolLoading === "auto" ? "Auto" : undefined;
  return (
    <Page title="Advanced">
      <Group>
        {owner && !!settings?.harness && (
          <Row
            leading={<IconTile icon={Cpu} color={brand.rose} />}
            title="Harness"
            subtitle={"Tool loading" + (loading ? ": " + loading : "") + ", prompt cache"}
            value={harnessName(settings.harness)}
            chevron
            onPress={() => router.push("/settings/harness")}
          />
        )}
        {owner && claudeArtifacts && (
          <Row
            leading={<IconTile icon={Sparkles} color={brand.rose} />}
            title="Claude artifacts"
            value={settings?.claudeArtifactModel ? settings.claudeArtifactModel[0].toUpperCase() + settings.claudeArtifactModel.slice(1) : "Haiku"}
            chevron
            onPress={() => router.push("/settings/claude-artifacts" as Href)}
          />
        )}
        {owner && (
          <Row
            leading={<IconTile icon={ImagePlus} color={brand.rose} />}
            title="Image generation"
            subtitle={images ? "Which provider makes pictures" : "Update the app on your computer"}
            chevron
            onPress={() => router.push("/settings/images" as Href)}
          />
        )}
        {owner && nativeBrowser && (
          <Row
            leading={<IconTile icon={Globe} color={brand.rose} />}
            title="Built-in browser"
            value={settings?.nativeBrowser ? "On" : "Off"}
            subtitle={"On " + name}
            chevron
            onPress={() => router.push("/settings/desktop")}
          />
        )}
      </Group>
    </Page>
  );
}
