import { router } from "expo-router";
import { usePart } from "@/state/hooks";
import { Group, Page, Row } from "@/ui";
import { destinations, directory } from "./directory";
import { HostRunning } from "./HostRunning";
import { harnessName } from "./harnessChoices";
import { DirectoryRows } from "./Settings";
import { useSettingsAccess } from "./SettingsGate";

export default function Advanced() {
  const pages = directory(useSettingsAccess());
  return <Page title="Advanced"><DirectoryRows rows={destinations(pages, "advanced")} /></Page>;
}

export function Runtime() {
  const pages = directory(useSettingsAccess());
  const meta = usePart("meta");
  const settings = usePart("settings");
  const next = settings?.harnessEngine === "next" && (!settings.harness || settings.harness === "botkins");
  return <Page title="Runtime">
    <DirectoryRows rows={destinations(pages, "runtime")} summaries={{ harness: settings && (next ? "Next engine" : harnessName(settings.harness)) }} />
    {meta && <HostRunning key={meta.serverId} serverId={meta.serverId} name={meta.name} />}
    <Group><Row title="Computer settings" subtitle={meta?.name} chevron onPress={() => router.push("/settings/desktop")} /></Group>
  </Page>;
}
