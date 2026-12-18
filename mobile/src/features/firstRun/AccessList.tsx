// The first launch's device access (design B): grouped rows with an Allow button each, and Done in
// its own safe-area footer outside the list. Viewing the list asks nothing. Allow runs the same
// check, request and save as Tools › Device access (../device/grant.ts).
import { Check, CircleCheck, ExternalLink } from "lucide-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionSheetIOS, Alert, AppState, Linking, Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { levelsOf, SOURCE_NAMES } from "@/device/tools";
import type { DeviceLevel, DeviceSource } from "@/link/types";
import { useDevicePrefs } from "@/state/devicePrefs";
import { Button, IconTile, MascotPair, radius, space, T, Tap, tint, useTheme } from "@/ui";
import { groupSources } from "../../../../desktop/src/shared/guidedSetup";
import { grantSource, type Held, type On, usable } from "../device/grant";
import { SOURCE_UI } from "../device/sources";
import { ACCESS_FOOT, ACCESS_FOOT_IOS, ACCESS_SUBTITLE, ACCESS_TITLE, ROW_WORDS } from "./words";

const openSettings = () => void Linking.openSettings().catch(() => {});

/** The choice for a source with both levels, in its own words. Resolves null when dismissed. */
function chooseLevel(source: DeviceSource): Promise<On | null> {
  const name = SOURCE_NAMES[source];
  const read = ROW_WORDS[source].off;
  const both = ROW_WORDS[source].interact ?? "Read and change";
  return new Promise((resolve) => {
    if (Platform.OS === "ios")
      return ActionSheetIOS.showActionSheetWithOptions(
        { title: "Allow " + name, message: "Bots can only use what you allow here.", options: [read, both, "Cancel"], cancelButtonIndex: 2 },
        (i) => resolve(i === 0 ? "read" : i === 1 ? "interact" : null),
      );
    Alert.alert("Allow " + name, "Bots can only use what you allow here.", [
      { text: "Cancel", style: "cancel", onPress: () => resolve(null) },
      { text: read, onPress: () => resolve("read") },
      { text: both, onPress: () => resolve("interact") },
    ], { cancelable: true, onDismiss: () => resolve(null) });
  });
}

type RowHeld = Held & { saveFailed?: boolean };

function AccessRow({ source, level, held, busy, onAllow }: { source: DeviceSource; level: DeviceLevel; held: RowHeld; busy: boolean; onAllow: () => void }) {
  const { colors } = useTheme();
  const ui = SOURCE_UI[source];
  const name = SOURCE_NAMES[source];
  const words = ROW_WORDS[source];
  const state = held.access?.state;
  const on = level !== "off";
  const refused = held.refused || (on && state === "denied");
  const detail = refused ? (Platform.OS === "ios" ? "Off in iOS Settings" : "Off in Settings")
    : held.saveFailed ? "Couldn't save. Try again."
    : !on ? words.off
    : state === "limited" ? "Selected items only"
    : state === "asked" ? "Managed in Health"
    : level === "interact" && words.interact ? words.interact : words.off;
  const label = busy ? "Allow" : refused ? "Settings" : held.saveFailed ? "Retry" : on ? (state === "limited" ? "Limited" : "Allowed") : "Allow";
  const action = refused ? openSettings : on && !held.saveFailed ? undefined : onAllow;
  const result = refused ? "off" : on ? "allowed" : "not allowed";
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.md, paddingHorizontal: space.lg, minHeight: 64 }}>
      <IconTile icon={ui.icon} color={ui.color} size={36} />
      <View style={{ flex: 1, gap: 2 }}>
        <T variant="headline">{name}</T>
        <T variant="footnote" color={refused || held.saveFailed ? "danger" : "muted"}>{detail}</T>
      </View>
      <Tap
        onPress={action}
        disabled={busy || !action}
        accessibilityRole="button"
        accessibilityLabel={(on && !held.saveFailed && !refused ? name + ", " : label + " ") + (on && !held.saveFailed && !refused ? result : name)}
        accessibilityState={{ disabled: busy || !action, busy }}
        accessibilityHint={refused ? "Opens Settings" : undefined}
        style={{ minHeight: 44, minWidth: 76, paddingHorizontal: space.md, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: 4,
          backgroundColor: on && !held.saveFailed && !refused ? tint(colors.success, 0.14) : colors.canvas, borderWidth: on && !refused ? 0 : 1, borderColor: colors.line }}
      >
        {on && !held.saveFailed && !refused && <Check size={14} color={colors.success} strokeWidth={2.6} />}
        {refused && <ExternalLink size={13} color={colors.ink} strokeWidth={2.2} />}
        <T variant="subhead" weight="600" color={on && !held.saveFailed && !refused ? "success" : "ink"}>{label}</T>
      </Tap>
    </View>
  );
}

export function AccessList({ host, sources, onDone, done }: { host: string; sources: DeviceSource[]; onDone: () => void; done: boolean }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const levels = useDevicePrefs((state) => state.sources);
  const [held, setHeld] = useState<Partial<Record<DeviceSource, RowHeld>>>({});
  const [busy, setBusy] = useState<DeviceSource | null>(null);
  const pending = useRef(false);
  const [footer, setFooter] = useState(0);
  const groups = groupSources(sources);

  // Only sources the person already turned on, or refused here, are checked. Nothing is asked.
  const look = useCallback(async () => {
    const now = useDevicePrefs.getState().sources;
    const found = await Promise.all(sources.map(async (source) => {
      const level = now[source] ?? "off";
      if (level === "off") return [source, undefined] as const;
      try {
        return [source, { access: await SOURCE_UI[source].check(level as On) }] as const;
      } catch {
        return [source, undefined] as const;
      }
    }));
    setHeld((all) => {
      const next = { ...all };
      for (const [source, value] of found) if (value) next[source] = { ...next[source], ...value };
      return next;
    });
  }, [sources]);
  useEffect(() => {
    void look();
    const sub = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      // A refusal is cleared when Settings now allows it.
      setHeld((all) => Object.fromEntries(Object.entries(all).map(([k, v]) => [k, { ...v, refused: v?.refused && !usable(v.access) ? v.refused : false }])));
      void look();
    });
    return () => sub.remove();
  }, [look]);

  async function allow(source: DeviceSource) {
    if (pending.current) return;
    pending.current = true;
    setBusy(source);
    try {
      const options = levelsOf(source).filter((l): l is On => l !== "off");
      const level = options.length > 1 ? await chooseLevel(source) : options[0];
      if (!level) return;
      const result = await grantSource(source, level);
      setHeld((all) => ({ ...all, [source]: { access: result.access, refused: result.refused, saveFailed: usable(result.access) && !result.saved } }));
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return (
    <View style={{ flex: 1 }}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: space.xl, paddingTop: insets.top + space.lg, paddingBottom: footer + space.lg, gap: space.lg }}
        accessibilityLabel="Device access">
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
            <CircleCheck size={17} color={colors.success} strokeWidth={2.2} />
            <T variant="subhead" weight="600" color="success" numberOfLines={2} style={{ flexShrink: 1 }}>{host} connected</T>
          </View>
          <MascotPair size={44} />
        </View>
        <View style={{ gap: space.sm }}>
          <T variant="display" accessibilityRole="header">{ACCESS_TITLE}</T>
          <T variant="body" color="muted">{ACCESS_SUBTITLE}</T>
        </View>
        {groups.map((group) => (
          <View key={group.id} style={{ gap: space.sm }}>
            <T variant="headline" color="ink2" accessibilityRole="header" style={{ paddingHorizontal: space.xs }}>{group.title}</T>
            <View style={{ backgroundColor: colors.surface, borderRadius: radius.lg, overflow: "hidden" }}>
              {group.sources.map((source, i) => (
                <View key={source} style={i ? { borderTopWidth: 1, borderTopColor: colors.line, marginLeft: space.lg + 36 + space.md } : undefined}>
                  <View style={i ? { marginLeft: -(space.lg + 36 + space.md) } : undefined}>
                    <AccessRow source={source} level={levels[source] ?? "off"} held={held[source] ?? {}} busy={busy === source} onAllow={() => void allow(source)} />
                  </View>
                </View>
              ))}
            </View>
          </View>
        ))}
        <T variant="footnote" color="muted">{ACCESS_FOOT}{Platform.OS === "ios" ? ACCESS_FOOT_IOS : ""}</T>
      </ScrollView>
      <View onLayout={(e) => setFooter(e.nativeEvent.layout.height)} accessibilityLabel="Done footer"
        style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: space.xl, paddingTop: space.md, paddingBottom: Math.max(insets.bottom, space.md) + space.sm, backgroundColor: colors.canvas, borderTopWidth: 1, borderTopColor: colors.line }}>
        <Button title="Done" size="lg" wide wrapLabel loading={done} disabled={!!busy || done} onPress={onDone} accessibilityLabel="Done, finish device access" />
      </View>
    </View>
  );
}
