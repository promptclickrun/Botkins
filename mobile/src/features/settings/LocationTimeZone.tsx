import { router, useLocalSearchParams } from "expo-router";
import { Check, Clock } from "lucide-react-native";
import { useMemo, useState } from "react";
import { View } from "react-native";
import { useHostView } from "./useFleet";
import { attempt, callHost } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import {
  describeTimeZone,
  detectClientTimeZone,
  filterTimeZones,
  listIanaTimeZones,
} from "@/state/timezones";
import { Field, Group, IconTile, Label, Page, Row, T, brand, space, useTheme } from "@/ui";

export default function LocationTimeZonePicker() {
  const { colors } = useTheme();
  const { field } = useLocalSearchParams<{ field?: string }>();
  const target: "home" | "work" = field === "work" ? "work" : "home";
  const unified = useApp((s) => s.unified);
  const settingsHostId = useApp((s) => s.settingsHostId);
  const primaryId = useApp((s) => s.pairing?.serverId ?? "");
  // Pin explicitly to the selected settings host; fail closed when absent rather than writing to another host.
  const targetHostId = unified ? (settingsHostId ?? primaryId) : primaryId;
  const host = useHostView(targetHostId);
  const hostReady = Boolean(
    targetHostId &&
      host.pairing &&
      host.parts.meta?.you?.kind === "owner" &&
      host.parts.meta?.capabilities?.includes("timezones-v1"),
  );
  const current = host.parts.settings?.timezones?.[target] ?? null;

  const [query, setQuery] = useState("");
  const allZones = useMemo(() => listIanaTimeZones(), []);
  const phoneZone = useMemo(() => detectClientTimeZone(), []);
  const matches = useMemo(() => filterTimeZones(allZones, query).slice(0, 80), [allZones, query]);

  const choose = async (zone: string | null) => {
    if (!hostReady || !targetHostId) {
      showToast("The selected computer is unavailable. Connect to it before changing time zones.", "error");
      return;
    }
    const ok = await attempt(
      callHost(targetHostId, "setPreferences", { timezones: { [target]: zone } }),
      zone
        ? `${target === "home" ? "Home" : "Work"} time zone set to ${zone}`
        : `${target === "home" ? "Home" : "Work"} time zone cleared`,
    );
    if (ok !== undefined) router.back();
  };

  if (!hostReady) {
    return (
      <Page title={target === "home" ? "Home time zone" : "Work time zone"}>
        <Group>
          <Row
            leading={<IconTile icon={Clock} color={brand.tide} />}
            title="Computer unavailable"
            subtitle="Reconnect to the selected owner computer (with time zone support) before changing time zones."
          />
        </Group>
      </Page>
    );
  }

  return (
    <Page title={target === "home" ? "Home time zone" : "Work time zone"} keyboard>
      <Field
        value={query}
        onChangeText={setQuery}
        placeholder="Search IANA time zone (e.g. Chicago, Tokyo)"
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel="Search time zones"
      />

      {!query.trim() && (
        <Group>
          {phoneZone && (
            <Row
              leading={<IconTile icon={Clock} color={brand.tide} />}
              title="Use this phone's time zone"
              subtitle={describeTimeZone(phoneZone)}
              trailing={current === phoneZone ? <Check size={18} color={colors.accent} /> : undefined}
              onPress={() => void choose(phoneZone)}
            />
          )}
          {current && (
            <Row
              title={target === "home" ? "Clear home time zone" : "Clear work time zone"}
              subtitle={target === "home" ? "Fall back to your computer's time zone" : "Leave work time zone unset"}
              tone="danger"
              onPress={() => void choose(null)}
            />
          )}
        </Group>
      )}

      <View>
        <Label>{query.trim() ? `Matches (${matches.length})` : "Time zones"}</Label>
        <Group>
          {matches.length === 0 ? (
            <Row title="No matching time zones" subtitle="Try a city or region such as New York, London, or Tokyo." />
          ) : (
            matches.map((zone) => (
              <Row
                key={zone}
                title={zone.replace(/_/g, " ")}
                subtitle={describeTimeZone(zone)}
                trailing={current === zone ? <Check size={18} color={colors.accent} /> : undefined}
                onPress={() => void choose(zone)}
              />
            ))
          )}
        </Group>
        {!query.trim() && allZones.length > matches.length && (
          <T variant="caption" color="muted" style={{ paddingHorizontal: space.md, paddingTop: space.xs }}>
            Search above to filter all {allZones.length} IANA time zones.
          </T>
        )}
      </View>
    </Page>
  );
}
