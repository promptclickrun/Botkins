import { useState } from "react";
import { Alert, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { endHostedDemo } from "@/state/link";
import { useApp } from "@/state/store";
import { space, T, Tap, useTheme } from "@/ui";

export function DemoBanner() {
  const pairing = useApp(state => state.pairing);
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [ending, setEnding] = useState(false);
  if (!pairing) return null;
  const end = async () => {
    setEnding(true);
    try {
      await endHostedDemo(pairing);
    } catch {
      setEnding(false);
      Alert.alert("Couldn't end the demo", "Check your connection and try again.");
    }
  };
  const confirm = () => Alert.alert("End demo?", "This deletes the hosted workspace and removes this demo from your phone.", [
    { text: "Cancel", style: "cancel" }, { text: "End demo", style: "destructive", onPress: end },
  ]);
  return <View style={{ backgroundColor: colors.sunken, paddingTop: insets.top, paddingLeft: insets.left + space.lg, paddingRight: insets.right + space.lg,
    flexDirection: "row", alignItems: "center", gap: space.md }}>
    <T variant="subhead" weight="600" style={{ flex: 1 }}>Hosted demo</T>
    <Tap disabled={ending} onPress={confirm} style={{ minHeight: 44, justifyContent: "center" }}>
      <T variant="subhead" weight="600" color="danger">{ending ? "Ending demo..." : "End demo"}</T>
    </Tap>
  </View>;
}
