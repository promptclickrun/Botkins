// Connector scope editor for one routine or Space (Inherit / Write / Read / Off).
// Routine options above the bot's baseline are visibly disabled (narrowing only).
import { useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { View } from "react-native";
import { api, attempt } from "@/state/link";
import { Group, Label, Page, Skeleton, space, T, Tap, useTheme } from "@/ui";
import {
  SCOPE_OPTIONS,
  connectorShortLabel,
  routineCapNote,
  scopeOptionAllowed,
  type ConnectorScopeLevel,
  type RoutineScopeSummary,
  type ScopeConnectorItem,
  type SpaceScopeSummary,
} from "./permissionsShared";

export default function PermissionsScope() {
  const { colors } = useTheme();
  const params = useLocalSearchParams<{ kind?: string; id?: string }>();
  const kind = params.kind === "space" ? "space" : "routine";
  const id = typeof params.id === "string" ? params.id : "";

  const [detail, setDetail] = useState<RoutineScopeSummary | SpaceScopeSummary | null>(null);
  const [busyId, setBusyId] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!id) return;
    const res =
      kind === "routine"
        ? ((await attempt(api.routineToolScopes(id))) as RoutineScopeSummary | undefined)
        : ((await attempt(api.spaceToolScopes(id))) as SpaceScopeSummary | undefined);
    if (res) setDetail(res);
  }, [id, kind]);

  useEffect(() => {
    void load();
  }, [load]);

  const reload = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const pick = async (item: ScopeConnectorItem, next: ConnectorScopeLevel) => {
    if (!id || busyId === item.id || item.scope === next) return;
    if (kind === "routine" && !scopeOptionAllowed(next, item.maxLevel)) return;
    setBusyId(item.id);
    const updated =
      kind === "routine"
        ? ((await attempt(api.setRoutineToolScope(id, item.id, next))) as RoutineScopeSummary | undefined)
        : ((await attempt(api.setSpaceToolScope(id, item.id, next))) as SpaceScopeSummary | undefined);
    if (updated) setDetail(updated);
    setBusyId("");
  };

  const title = detail?.name ?? (kind === "routine" ? "Routine" : "Space");
  const subtitle =
    kind === "routine"
      ? `It can do less than ${detail && "botName" in detail ? detail.botName : "its bot"}, never more.`
      : "Applies to every chat in this Space. A bot can do less here, never more.";

  return (
    <Page title={title} caption={subtitle} refreshing={refreshing} onRefresh={reload}>
      {detail === null ? (
        <Skeleton rows={5} />
      ) : (
        <View>
          <Label>Connectors</Label>
          <Group>
            {detail.connectors.map((item, idx) => {
              const capNote = kind === "routine" ? routineCapNote(item.maxLevel) : null;
              return (
                <View
                  key={item.id}
                  style={{
                    paddingHorizontal: space.md,
                    paddingVertical: space.sm + 2,
                    borderTopWidth: idx === 0 ? 0 : 1,
                    borderTopColor: colors.line,
                    gap: space.sm,
                  }}
                >
                  <View style={{ gap: 2 }}>
                    <T variant="body" weight="600">{item.label}</T>
                    <T variant="footnote" color="muted">{capNote || connectorShortLabel(item.id)}</T>
                  </View>
                  <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                    {SCOPE_OPTIONS.map((opt) => {
                      const active = item.scope === opt.value;
                      const allowed = kind === "routine" ? scopeOptionAllowed(opt.value, item.maxLevel) : true;
                      return (
                        <Tap
                          key={opt.value}
                          disabled={!allowed || busyId === item.id}
                          onPress={() => void pick(item, opt.value)}
                          feel="select"
                          accessibilityRole="radio"
                          accessibilityState={{ selected: active, disabled: !allowed }}
                          accessibilityLabel={`${item.label} ${opt.label}`}
                          style={{
                            minHeight: 44,
                            paddingHorizontal: 12,
                            borderRadius: 10,
                            justifyContent: "center",
                            alignItems: "center",
                            backgroundColor: active ? colors.accent : colors.sunken,
                            opacity: allowed ? 1 : 0.35,
                          }}
                        >
                          <T variant="footnote" weight={active ? "600" : "500"} color={active ? "onAccent" : "ink"}>
                            {opt.label}
                          </T>
                        </Tap>
                      );
                    })}
                  </View>
                </View>
              );
            })}
          </Group>
        </View>
      )}
    </Page>
  );
}
