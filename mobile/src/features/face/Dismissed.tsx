// The controls of a dismissal, wherever what needs you is listed (the desktop's are desktop/src/face/Dismissed.tsx).
import { X } from "lucide-react-native";
import { View } from "react-native";
import { useDismissals } from "@/state/dismissals";
import { Button, IconButton, space, T } from "@/ui";
import { DISMISSED_LINE } from "../../../../desktop/src/shared/dismissals";

export function DismissButton({ item, title }: { item: { ref?: string }; title: string }) {
  const { dismiss } = useDismissals();
  const { ref } = item;
  return ref ? <IconButton icon={X} size={44} label={"Dismiss " + title + " for today"} onPress={() => dismiss(ref)} /> : null;
}

/** The one to show for these: Undo right after, then "Restore dismissed". */
export function Dismissed({ items }: { items: readonly { ref?: string }[] }) {
  const { undo, restore } = useDismissals();
  const refs = items.flatMap((item) => item.ref ?? []);
  const recent = refs.filter((ref) => undo.includes(ref));
  if (recent.length) return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.md }}>
      <T variant="footnote" color="muted" accessibilityLiveRegion="polite" style={{ flex: 1 }}>{DISMISSED_LINE}</T>
      <Button title="Undo" variant="ghost" size="sm" style={{ minHeight: 44 }} onPress={() => restore(recent)} />
    </View>
  );
  return refs.length ? <Button title={`Restore dismissed (${refs.length})`} variant="ghost" size="sm" wrapLabel style={{ minHeight: 44 }} onPress={() => restore(refs)} /> : null;
}
