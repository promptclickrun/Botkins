import { router } from "expo-router";
import { usePart } from "@/state/hooks";
import { Group, Page, Row } from "@/ui";
import { destinations, directory, modelPicker } from "./directory";
import { HostComputerUse } from "./HostComputerUse";
import { HostRunning } from "./HostRunning";
import { harnessSummary } from "./harnessChoices";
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
  const summary = harnessSummary(settings);
  return <Page title="Runtime">
    <DirectoryRows rows={destinations(pages, "runtime")} summaries={{ harness: settings && summary }} />
    {meta && <HostRunning key={meta.serverId} serverId={meta.serverId} name={meta.name} />}
    {meta && <HostComputerUse key={"computer-use:" + meta.serverId} serverId={meta.serverId} name={meta.name}
      open={(page) => router.push(page === "model" ? modelPicker("computerUse") : "/models/decision")} />}
    <Group><Row title="Computer settings" subtitle={meta?.name} chevron onPress={() => router.push("/settings/desktop")} /></Group>
  </Page>;
}
