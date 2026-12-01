// Settings › Access (the desktop's src/AccessSettings.tsx): whether every bot can use every
// project, and if not, who can use what. A bot's row opens its access card.
import { type Href, router } from "expo-router";
import { FolderLock, Smartphone } from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { View } from "react-native";
import type { SimulatorStatus } from "@/link/types";
import { useBots, useOnline, usePart, useSettings } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { BotAvatar, brand, Group, IconTile, Label, Loading, Page, Row, space, T } from "@/ui";
import { everyBotAllowed, grantSummary } from "./computer";
import { useHeld } from "./shared";

export default function Access() {
  const online = useOnline();
  const settings = useSettings();
  const meta = usePart("meta");
  const bots = useBots();
  const projects = usePart("projects") ?? [];
  const [access, hold] = useHeld(settings?.access);
  const [simPrefs, holdSim] = useHeld(
    settings ? { deviceSimulators: settings.deviceSimulators === true, deviceSimulatorAgentControl: settings.deviceSimulatorAgentControl === true } : undefined,
  );
  const [simStatus, setSimStatus] = useState<SimulatorStatus | null>(null);
  const [installingSim, setInstallingSim] = useState(false);

  const supportsSim = Boolean(meta?.capabilities.includes("simulators-v1")) && meta?.you?.kind !== "member";
  const simEnabled = simPrefs?.deviceSimulators === true;
  const simAgent = simPrefs?.deviceSimulatorAgentControl === true;

  const loadSimStatus = useCallback(async () => {
    if (!supportsSim || !online) return;
    try {
      setSimStatus(await api["simulators.status"]());
    } catch {
      // ignore if host doesn't expose it yet
    }
  }, [supportsSim, online]);

  useEffect(() => {
    if (simEnabled) void loadSimStatus();
  }, [simEnabled, loadSimStatus]);

  if (!settings || !access)
    return (
      <Page title="Access">
        <Loading />
      </Page>
    );
  const everyone = everyBotAllowed({ access });
  return (
    <Page title="Access">
      {supportsSim && (
        <View>
          <Label>Device simulators</Label>
          <Group>
            <Row
              leading={<IconTile icon={Smartphone} color={brand.tide} />}
              title="Device simulators (iOS & Android)"
              subtitle="Run and interact with local or Node Host simulators in the chat side pane"
              toggled={simEnabled}
              disabled={!online}
              onToggle={(on) => void holdSim({ deviceSimulators: on }, () => api.setPreferences({ deviceSimulators: on }))}
            />
            {simEnabled && (
              <Row
                title="Allow bots to control simulators"
                subtitle="Attended owner chats only; never offered to routines or background tasks"
                toggled={simAgent}
                disabled={!online}
                onToggle={(on) => void holdSim({ deviceSimulatorAgentControl: on }, () => api.setPreferences({ deviceSimulatorAgentControl: on }))}
              />
            )}
            {simEnabled && simStatus && !simStatus.toolchain.installed && (
              <Row
                title={installingSim ? "Installing simulator toolchain…" : "Install simulator toolchain (MIT)"}
                subtitle="Enables low-latency streaming and iOS touch input on this host"
                disabled={!online || installingSim}
                chevron
                onPress={async () => {
                  setInstallingSim(true);
                  try {
                    const next = await attempt(api["simulators.install"]());
                    if (next) setSimStatus(next);
                  } finally {
                    setInstallingSim(false);
                  }
                }}
              />
            )}
          </Group>
        </View>
      )}
      <Group>
        <Row
          leading={<IconTile icon={FolderLock} color={brand.fern} />}
          title="All bots can use every project"
          subtitle={everyone ? "Any bot can chat in any project" : "Each bot uses the projects on its page"}
          toggled={everyone}
          disabled={!online}
          onToggle={(allBots) => void hold({ allBots }, () => api.setPreferences({ access: { allBots } }))}
        />
      </Group>

      {!everyone && (
        <View>
          <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between" }}>
            <Label>Access by bot</Label>
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
              {projects.length + (projects.length === 1 ? " project" : " projects")}
            </T>
          </View>
          <Group flat inset={space.lg + 40 + space.md}>
            {bots.map((bot) => {
              const summary = grantSummary(false, bot, projects);
              return (
                <Row
                  key={bot.id}
                  leading={<BotAvatar bot={bot} size={40} badge={false} />}
                  title={bot.name}
                  subtitle={summary}
                  chevron
                  onPress={() => router.push({ pathname: "/bot/access" as Href, params: { id: bot.id } } as Href)}
                />
              );
            })}
          </Group>
        </View>
      )}
    </Page>
  );
}
