// Settings › Safety › Permissions: one unified grouped overview (Bots, Routines, Spaces,
// Recipients, Codes) following the Channels pattern, plus This computer (Device simulators).
import { router } from "expo-router";
import { Bot, CalendarClock, KeyRound, Layers, MailCheck, Smartphone } from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { View } from "react-native";
import { useBots, useCapability, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { brand, Group, IconTile, Label, Page, Row, Skeleton, T } from "@/ui";
import { permissionsRows, type PermissionsOverview, type PermissionsSectionId } from "./permissionsShared";

const ICONS: Record<PermissionsSectionId, typeof Bot> = {
  bots: Bot,
  routines: CalendarClock,
  spaces: Layers,
  recipients: MailCheck,
  codes: KeyRound,
};

export default function Access() {
  const serverId = usePart("meta")?.serverId;
  const bots = useBots().filter(bot => !bot.hostId || bot.hostId === serverId);
  const settings = usePart("settings");
  const capable = useCapability("permissions-v1");
  const supportsSim = useCapability("simulators-v1");
  const [overview, setOverview] = useState<PermissionsOverview | null>(null);
  const [loading, setLoading] = useState(capable);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!capable) {
      setLoading(false);
      return;
    }
    const data = await attempt(api.permissionsOverview());
    if (data) setOverview(data);
    setLoading(false);
  }, [capable]);

  useEffect(() => {
    void load();
  }, [load, bots.length, settings?.access?.allBots]);

  const reload = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const fallbackOverview: PermissionsOverview = {
    bots: { count: bots.length, allProjects: settings?.access?.allBots !== false },
    routines: { count: 0, scopedCount: 0 },
    spaces: { count: 0, scopedCount: 0 },
    recipients: { count: 0 },
    codes: { count: 0 },
  };
  const rows = permissionsRows(overview ?? fallbackOverview);
  const simEnabled = settings?.deviceSimulators === true;
  const simAgent = settings?.deviceSimulatorAgentControl === true;

  return (
    <Page title="Permissions" refreshing={refreshing} onRefresh={reload}>
      {!capable && (
        <Group>
          <View style={{ padding: 14 }}>
            <T variant="subhead" color="muted">
              Update the app on your computer to manage routine scopes, Space scopes, standing recipient approvals, and verification codes from here.
            </T>
          </View>
        </Group>
      )}
      <View>
        <Label>Overview</Label>
        {loading && !overview ? (
          <Skeleton rows={5} />
        ) : (
          <Group>
            {rows.map((row) => (
              <Row
                key={row.id}
                leading={<IconTile icon={ICONS[row.id]} color={brand.honey} />}
                title={row.title}
                subtitle={row.subtitle}
                value={String(row.count)}
                chevron
                onPress={() => router.push({ pathname: "/settings/permissions/[section]", params: { section: row.id } })}
              />
            ))}
          </Group>
        )}
      </View>
      {supportsSim && (
        <View>
          <Label>Computer controls</Label>
          <Group>
            <Row
              leading={<IconTile icon={Smartphone} color={brand.honey} />}
              title="This computer"
              subtitle={
                simEnabled
                  ? simAgent
                    ? "Device simulators on · Bot control on"
                    : "Device simulators on · View only for bots"
                  : "Device simulators off"
              }
              chevron
              onPress={() => router.push({ pathname: "/settings/permissions/[section]", params: { section: "computer" } })}
            />
          </Group>
        </View>
      )}
    </Page>
  );
}
