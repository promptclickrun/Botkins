// Usage › Export: what (the view that is open, or the full report), as what (CSV, PNG, HTML), and
// for a PNG or HTML, the layout (portrait as on the phone, landscape as on the computer). The
// computer makes the file ("usage-export-v1") and the phone's share sheet saves or sends it.
import { router, useLocalSearchParams } from "expo-router";
import { Check, FileOutput } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";
import { shareFile } from "@/state/files";
import { useHostCapability, useHostMember, useOnline } from "@/state/hooks";
import { api, callHost } from "@/state/link";
import { showToast } from "@/state/store";
import { EmptyState, Group, Label, Row, Sheet, useTheme } from "@/ui";
import { EXPORT_FORMATS, EXPORT_ORIENTATIONS, EXPORT_SCOPES, type ExportFormat, type ExportOrientation, type ExportScope, isUsageTab, rangeLabel, tabLabel } from "./view";

export default function UsageExport() {
  const params = useLocalSearchParams<{ days?: string; harness?: string; botId?: string; botLabel?: string; tab?: string; harnessLabel?: string; from?: string; to?: string; hostId?: string; hostName?: string }>();
  const { colors, dark } = useTheme();
  const member = useHostMember(params.hostId);
  const can = useHostCapability("usage-export-v1", params.hostId);
  const online = useOnline();
  const days = [1, 7, 30, 90].includes(Number(params.days)) ? Number(params.days) : 7;
  const tab = isUsageTab(params.tab) ? params.tab : "overview";
  const harness = params.harness || "";
  const botId = params.botId || "";
  const hostId = params.hostId || "";
  const hostName = params.hostName || "";
  const range = params.from && params.to && Number.isFinite(Number(params.from)) && Number.isFinite(Number(params.to)) ? { from: Number(params.from), to: Number(params.to) } : undefined;
  const [scope, setScope] = useState<ExportScope>("view");
  const [format, setFormat] = useState<ExportFormat>("csv");
  // The phone's own shape first.
  const [orientation, setOrientation] = useState<ExportOrientation>("portrait");
  const [busy, setBusy] = useState(false);
  const check = <Check size={18} color={colors.accentText} strokeWidth={2.6} />;

  const go = async () => {
    setBusy(true);
    try {
      const payload = {
        days: range && days === 1 ? 7 : days,
        tab,
        scope,
        format,
        ...(range && { range }),
        ...(harness && scope === "view" && { harness }),
        ...(botId && scope === "view" && { botId }),
        ...(format !== "csv" && { orientation }),
        ...(dark && format !== "csv" && { dark: true }),
      };
      const file = hostId
        ? await callHost<import("@/link/types").SharedFile>(hostId, "exportUsageFile", payload)
        : await api.exportUsageFile(payload);
      if (await shareFile(file)) {
        showToast("Exported.", "success");
        router.back();
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : "That didn't work.", "error");
    }
    setBusy(false);
  };

  const viewNote = [hostName, tabLabel(tab), range ? rangeLabel(range) : days === 1 ? "Today" : days + " days", harness ? params.harnessLabel || harness : "", botId ? params.botLabel || botId : ""].filter(Boolean).join(" · ");
  return (
    <Sheet title="Export usage" action="Export" onAction={() => void go()} actionDisabled={member || !can || !online || busy} actionLoading={busy}>
      {member ? (
        <EmptyState title="Only the owner can see usage" />
      ) : !can ? (
        <EmptyState icon={FileOutput} title="Update the app on your computer" />
      ) : (
        <>
          <View>
            <Label>What</Label>
            <Group>
              {EXPORT_SCOPES.map((item) => (
                <Row key={item.id} title={item.label} subtitle={item.id === "view" ? viewNote : item.note} trailing={item.id === scope ? check : undefined} onPress={() => setScope(item.id)} />
              ))}
            </Group>
          </View>
          <View>
            <Label>Export as</Label>
            <Group>
              {EXPORT_FORMATS.map((item) => (
                <Row key={item.id} title={item.label} subtitle={item.note} trailing={item.id === format ? check : undefined} onPress={() => setFormat(item.id)} />
              ))}
            </Group>
          </View>
          {format !== "csv" && (
            <View>
              <Label>Layout</Label>
              <Group>
                {EXPORT_ORIENTATIONS.map((item) => (
                  <Row key={item.id} title={item.label} subtitle={item.note} trailing={item.id === orientation ? check : undefined} onPress={() => setOrientation(item.id)} />
                ))}
              </Group>
            </View>
          )}
        </>
      )}
    </Sheet>
  );
}
