// The first launch's device access (design B): grouped rows with an Allow button each, and Done in
// its own safe-area footer outside the list. Viewing the list asks nothing. Allow runs the same
// check, request and save as Settings › Device access (../device/grant.ts), with its Apple Home levels.
// A refusal remembers the level asked for: back from Settings, it is checked again and the row
// offers Allow anew. Nothing turns on until the person taps Allow again.
import { Check, CircleCheck, ExternalLink } from "lucide-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionSheetIOS, ActivityIndicator, Alert, AppState, Linking, Platform, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SOURCE_NAMES } from "@/device/tools";
import type { DeviceLevel, DeviceSource } from "@/link/types";
import { useDevicePrefs } from "@/state/devicePrefs";
import { useFaceRoles, useFaceType, FACE_TOUCH } from "@/features/face/tokens";
import { BotAvatar, IconTile, space, T, Tap } from "@/ui";
import { faceColors } from "../../../../desktop/src/shared/face";
import { FACE_RADIUS, type FaceRoles } from "../../../../desktop/src/shared/faceTokens";
import { groupSources } from "../../../../desktop/src/shared/guidedSetup";
import { grantSource, type Held, levelsFor, type On, usable } from "../device/grant";
import { SOURCE_UI } from "../device/sources";
import { ACCESS_FOOT, ACCESS_FOOT_IOS, ACCESS_SUBTITLE, ACCESS_TITLE, levelWords, ROW_WORDS } from "./words";

/** Clover's wash, as Welcome and the AI sharing page have. */
const PAGE = faceColors({ head: "clover", palette: "original" }, "");
const openSettings = () => void Linking.openSettings().catch(() => {});

/** The choice for a source with two levels, in its own words. Resolves null when dismissed. */
function chooseLevel(source: DeviceSource): Promise<On | null> {
  const name = SOURCE_NAMES[source];
  const read = levelWords(source, "read");
  const both = levelWords(source, "interact");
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

/** What a row knows: the phone's answer, the level last asked for, and whether saving failed. */
export type RowHeld = Held & { asked?: On; saveFailed?: boolean };

/** A row's button and line, from the saved level and what the phone said. Plain, for tests. */
export function rowState(source: DeviceSource, level: DeviceLevel, held: RowHeld, aiAllowed: boolean | undefined, homeV2 = true, homeLegacy = false) {
  const words = ROW_WORDS[source];
  const state = held.access?.state;
  const on = level !== "off";
  // Refused and still not allowed by the phone: Settings. Allowed since then: Allow again.
  const refused = !!held.refused || (on && state === "denied");
  const label = refused ? "Settings" : held.saveFailed ? "Retry" : on ? (state === "limited" ? "Limited" : "Allowed") : "Allow";
  const detail = refused ? (Platform.OS === "ios" ? "Off in iOS Settings" : "Off in Settings")
    : held.saveFailed ? "Couldn't save. Try again."
    : !on ? (held.asked && usable(held.access) ? "Allowed in Settings. Tap Allow to use it." : words.off)
    : aiAllowed === false ? "Waiting for AI sharing"
    : state === "limited" ? "Selected items only"
    : state === "asked" ? "Managed in Health"
    : source === "homekit" && (homeLegacy || !homeV2) ? words.legacy!
    : levelWords(source, level as On, homeV2);
  return { label, detail, refused, allowed: on && !held.saveFailed && !refused, pending: on && aiAllowed === false };
}

function AccessRow({ roles, source, level, held, busy, aiAllowed, homeV2, onAllow }: { roles: FaceRoles; source: DeviceSource; level: DeviceLevel; held: RowHeld; busy: boolean; aiAllowed: boolean | undefined; homeV2: boolean; onAllow: () => void }) {
  const type = useFaceType();
  const ui = SOURCE_UI[source];
  const name = SOURCE_NAMES[source];
  // Control by name, saved before v2 (Device access calls it "By name"), stays distinct.
  const homeLegacy = useDevicePrefs((state) => source === "homekit" && level === "interact" && !state.homekitV2);
  const row = rowState(source, level, held, aiAllowed, homeV2, homeLegacy);
  const action = row.refused ? openSettings : row.allowed ? undefined : onAllow;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.md, paddingHorizontal: space.lg, minHeight: 64 }}>
      <IconTile icon={ui.icon} color={ui.color} size={36} />
      <View style={{ flex: 1, gap: 2 }}>
        <T style={[type.label, { fontSize: 17, lineHeight: 22, color: roles.ink }]}>{name}</T>
        <T variant="footnote" color={row.refused || held.saveFailed ? "danger" : roles.muted}>{row.detail}</T>
      </View>
      <Tap
        onPress={action}
        disabled={busy || !action}
        accessibilityRole="button"
        accessibilityLabel={row.allowed ? name + ", " + (row.pending ? "allowed, waiting for AI sharing" : "allowed") : row.label + " " + name}
        accessibilityState={{ disabled: busy || !action, busy }}
        accessibilityHint={row.refused ? "Opens Settings" : undefined}
        style={{ minHeight: FACE_TOUCH, minWidth: 76, paddingHorizontal: space.md, borderRadius: FACE_RADIUS.pill, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: 4,
          backgroundColor: row.allowed ? roles.selection : roles.surface, borderWidth: row.allowed ? 0 : 1, borderColor: roles.boundary }}
      >
        {row.allowed && <Check size={14} color={roles.onSelection} strokeWidth={2.6} />}
        {row.refused && <ExternalLink size={13} color={roles.ink} strokeWidth={2.2} />}
        <T style={[type.label, { fontSize: 15, lineHeight: 20, color: row.allowed ? roles.onSelection : roles.ink }]}>{row.label}</T>
      </Tap>
    </View>
  );
}

export function AccessList({ host, sources, homeV2 = false, aiAllowed, onDone, done }: { host: string; sources: DeviceSource[]; homeV2?: boolean; aiAllowed?: boolean; onDone: () => void; done: boolean }) {
  const roles = useFaceRoles(PAGE);
  const type = useFaceType();
  const insets = useSafeAreaInsets();
  const levels = useDevicePrefs((state) => state.sources);
  const [held, setHeld] = useState<Partial<Record<DeviceSource, RowHeld>>>({});
  const heldNow = useRef(held);
  heldNow.current = held;
  const [busy, setBusy] = useState<DeviceSource | null>(null);
  const pending = useRef(false);
  const [footer, setFooter] = useState(0);
  const groups = groupSources(sources);

  // Checks only sources already on, or asked for here. Never requests anything.
  const look = useCallback(async () => {
    const now = useDevicePrefs.getState().sources;
    const found = await Promise.all(sources.map(async (source) => {
      const level = now[source] ?? "off";
      const asked = heldNow.current[source]?.asked;
      if (level === "off" && !asked) return [source, undefined] as const;
      try {
        const access = await SOURCE_UI[source].check(level === "off" ? asked! : (level as On));
        // A refusal stands until the phone allows it; then the row offers Allow again.
        return [source, { access, refused: level === "off" && !usable(access) && !!heldNow.current[source]?.refused }] as const;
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
    const sub = AppState.addEventListener("change", (state) => state === "active" && void look());
    return () => sub.remove();
  }, [look]);

  async function allow(source: DeviceSource) {
    if (pending.current) return;
    pending.current = true;
    setBusy(source);
    try {
      const options = levelsFor(source, homeV2);
      const level = options.length > 1 ? await chooseLevel(source) : options[0];
      if (!level) return;
      const result = await grantSource(source, level, { homeV2 });
      setHeld((all) => ({ ...all, [source]: { access: result.access, refused: result.refused, asked: level, saveFailed: usable(result.access) && !result.saved } }));
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return (
    <View style={{ flex: 1, backgroundColor: roles.base }}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ width: "100%", maxWidth: 560, alignSelf: "center", paddingHorizontal: space.xl, paddingTop: insets.top + space.lg, paddingBottom: footer + space.lg, gap: space.lg }}
        accessibilityLabel="Device access">
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
            <CircleCheck size={17} color={roles.accentText} strokeWidth={2.2} />
            <T style={[type.label, { color: roles.accentText, flexShrink: 1 }]} numberOfLines={2}>{host} connected</T>
          </View>
          <View style={{ flexDirection: "row" }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            {["orbit", "clover"].map((head) => <BotAvatar key={head} look={{ head, palette: "original" }} size={48} badge={false} still />)}
          </View>
        </View>
        <View style={{ gap: space.sm }}>
          <T style={[type.title, { color: roles.ink }]} accessibilityRole="header">{ACCESS_TITLE}</T>
          <T variant="body" color={roles.muted}>{ACCESS_SUBTITLE}</T>
        </View>
        {groups.map((group) => (
          <View key={group.id} style={{ gap: space.sm }}>
            <T style={[type.label, { fontSize: 15, lineHeight: 20, color: roles.muted, paddingHorizontal: space.xs }]} accessibilityRole="header">{group.title}</T>
            <View style={{ backgroundColor: roles.surface, borderRadius: FACE_RADIUS.card, borderWidth: StyleSheet.hairlineWidth, borderColor: roles.hairline, overflow: "hidden" }}>
              {group.sources.map((source, i) => (
                <View key={source} style={i ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: roles.hairline } : undefined}>
                  <AccessRow roles={roles} source={source} level={levels[source] ?? "off"} held={held[source] ?? {}} busy={busy === source} aiAllowed={aiAllowed} homeV2={homeV2} onAllow={() => void allow(source)} />
                </View>
              ))}
            </View>
          </View>
        ))}
        <T variant="footnote" color={roles.muted}>{ACCESS_FOOT}{Platform.OS === "ios" ? ACCESS_FOOT_IOS : ""}</T>
      </ScrollView>
      <View onLayout={(e) => setFooter(e.nativeEvent.layout.height)} accessibilityLabel="Done footer"
        style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: space.xl, paddingTop: space.md, paddingBottom: Math.max(insets.bottom, space.md) + space.sm, backgroundColor: roles.base, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: roles.hairline }}>
        <Tap accessibilityRole="button" accessibilityLabel="Done, finish device access" accessibilityState={{ disabled: !!busy || done, busy: done }} disabled={!!busy || done} onPress={onDone}
          style={{ width: "100%", maxWidth: 520, alignSelf: "center", minHeight: 56, paddingVertical: space.md, borderRadius: FACE_RADIUS.pill, alignItems: "center", justifyContent: "center", backgroundColor: roles.solid }}>
          {done ? <ActivityIndicator color={roles.inverse} /> : <T style={[type.label, { fontSize: 18, lineHeight: 24, color: roles.inverse }]}>Done</T>}
        </Tap>
      </View>
    </View>
  );
}
