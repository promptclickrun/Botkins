// Face Home for a phone that is paired but holds nothing of its computer: nothing has synced, and there is
// no copy from the last session to draw. It says how the connection is, keeps the menu, and gives way to
// the bots as soon as a sync arrives (src/app/face.tsx).
import { router, Stack } from "expo-router";
import { QrCode } from "lucide-react-native";
import { ScrollView, View } from "react-native";
import { useFaceInsets } from "@/features/bots/FaceScroll";
import { useRestarting } from "@/state/appUpdate";
import { useApp } from "@/state/store";
import { Button, LinkBanner, Loading, radius, space, T, useShape, useTheme } from "@/ui";
import { FacePage } from "./FacePage";

export default function FaceConnecting() {
  const { dark } = useTheme();
  const { paddingBottom, ...sides } = useFaceInsets();
  const link = useApp((state) => state.link);
  const name = useApp((state) => state.pairing?.name) ?? "your computer";
  const demo = useApp((state) => state.hostedDemo);
  const restarting = useRestarting()?.stage === "restarting";
  const removed = link === "revoked";
  // A phone can't tell a computer that is off from one whose address or identity changed, and only a new code helps then.
  const away = link === "offline" && !restarting;
  return (
    <FacePage title="Home" back={false} scroll={false}>
      {/* The bots' own colors may have set the clock's color on this screen before. */}
      <Stack.Screen options={{ statusBarStyle: dark ? "light" : "dark" }} />
      {/* The state, with Retry. Its spinner rests: the loader under it already moves. A retry connects for about
          as long as the grace period, so waiting it out here would leave only the loader. */}
      <View style={sides}><LinkBanner animate={false} atOnce /></View>
      <ScrollView style={{ flex: 1 }} contentInsetAdjustmentBehavior="never" alwaysBounceVertical={false}
        contentContainerStyle={{ ...sides, flexGrow: 1, justifyContent: "center", paddingTop: space.lg, paddingBottom }}>
        {removed || away ? (
          <View style={{ alignItems: "center", gap: space.md }}>
            <T variant="title3" center accessibilityRole="header">{removed ? "Pair this phone again" : "Your bots are on " + name}</T>
            <T variant="subhead" color="muted" center>
              {removed ? "On " + name + ", open Botkins, then Settings › Devices › Phone, and scan the code."
                : "It may be asleep or offline. Check that it is awake and Botkins is open. If that doesn't help, pair this phone again."}
            </T>
            {!demo && <Button title="Pair again" icon={QrCode} variant={removed ? "primary" : "secondary"} onPress={() => router.push("/pair/scan")} style={{ alignSelf: "center", marginTop: space.sm }} />}
          </View>
        ) : <Loading />}
      </ScrollView>
    </FacePage>
  );
}

/** Over the bots of the last session: says that the computer can't be reached, and nothing while it can. */
export function HomeLink() {
  const { colors } = useTheme();
  const { paddingBottom, ...sides } = useFaceInsets();
  const { margins } = useShape();
  return (
    <View pointerEvents="box-none" style={{ position: "absolute", left: 0, right: 0, bottom: 0, ...margins, ...sides, paddingBottom }}>
      <View style={{ borderRadius: radius.md, overflow: "hidden", backgroundColor: colors.canvas }}><LinkBanner animate={false} /></View>
    </View>
  );
}
