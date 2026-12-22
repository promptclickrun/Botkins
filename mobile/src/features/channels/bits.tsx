// What the parts of a channel's page share: a heading in Face's type, one call at a time with its failure in
// words, and the choice between two versions of the same thing.
import { useState, type ReactNode } from "react";
import { type StyleProp, View, type ViewStyle } from "react-native";
import { useFaceFont } from "@/features/face/FaceMenu";
import { Button, Group, radius, space, T, useTheme } from "@/ui";

export function Section({ title, action, children, style }: { title: string; action?: ReactNode; children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const font = useFaceFont();
  return (
    <View style={[{ gap: space.sm }, style]}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, minHeight: 44 }}>
        <T variant="title3" accessibilityRole="header" style={{ flexGrow: 1, flexShrink: 1, fontFamily: font, fontWeight: font ? undefined : "800" }}>{title}</T>
        {action}
      </View>
      {children}
    </View>
  );
}

export const Quiet = ({ children }: { children: ReactNode }) => <T variant="subhead" color="muted">{children}</T>;
export const Wrong = ({ children }: { children: string }) => children
  ? <T variant="subhead" color="danger" accessibilityRole="alert" accessibilityLiveRegion="polite">{children}</T> : null;

/** Runs one call at a time. What was typed stays with the caller, and a failure is said beside it. */
export function useRun() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (what: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await what();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn't work.");
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

/** Two versions of one thing, and the choice between them. `theirs` is null when it was removed. */
export function Clash({ theirs, mine, busy, keep, use }: { theirs: string | null; mine: string; busy?: boolean; keep: () => void; use: () => void }) {
  const { colors } = useTheme();
  const version = (label: string, text: string) => (
    <View accessible accessibilityLabel={label + ": " + (text || "Empty")} style={{ gap: 2 }}>
      <T variant="footnote" color="muted">{label}</T>
      <T variant="callout" selectable>{text || "Empty"}</T>
    </View>
  );
  return (
    <View accessibilityLiveRegion="assertive" style={{ gap: space.md, padding: space.lg, borderRadius: radius.lg, borderWidth: 2, borderColor: colors.warning, backgroundColor: colors.surface }}>
      <T variant="headline" accessibilityRole="alert">{theirs === null ? "Someone removed this while you were editing." : "Someone else changed this while you were editing."}</T>
      {theirs !== null && version("Now", theirs)}
      {version("Yours", mine)}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button title="Keep theirs" variant="secondary" disabled={busy} onPress={keep} />
        <Button title="Use mine" disabled={busy} onPress={use} />
      </View>
    </View>
  );
}

/** A quiet group with room for more than rows in it. */
export const Panel = ({ children }: { children: ReactNode }) => (
  <Group><View style={{ padding: space.lg, gap: space.md }}>{children}</View></Group>
);
