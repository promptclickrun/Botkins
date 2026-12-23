// Which Botkins icon this phone's Home Screen shows. It belongs to the phone, not to the synced
// appearance: the phone keeps it, and it is read back from there.
import { Image } from "expo-image";
import { useEffect, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { AppIcon } from "../../../modules/botkins-app-icon";
import { showToast } from "@/state/store";
import { Label, space, T, Tap, useTheme } from "@/ui";
import { APP_ICONS, appIconTitle, type AppIconId } from "./appIcons";

const ART: Record<AppIconId, number> = {
  light: require("../../../assets/images/app-icons/light.png"),
  dark: require("../../../assets/images/app-icons/dark.png"),
  black: require("../../../assets/images/app-icons/black.png"),
  white: require("../../../assets/images/app-icons/white.png"),
};
/** Five fit across the narrowest iPhone at the usual text size. */
const SIZE = 54;

export function AppIconPicker() {
  const { colors } = useTheme();
  const [current, setCurrent] = useState<AppIconId | null>();
  useEffect(() => {
    let live = true;
    void AppIcon?.get().then((id) => live && setCurrent(id as AppIconId | null), () => {});
    return () => {
      live = false;
    };
  }, []);
  if (!AppIcon || current === undefined) return null;
  const pick = (id: AppIconId | null) => {
    if (id === current) return;
    setCurrent(id);
    AppIcon!.set(id).catch(() => {
      setCurrent(current);
      showToast("Couldn’t change the icon", "error");
    });
  };
  return (
    <View>
      <Label>App icon</Label>
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.xs, rowGap: space.sm }} accessibilityRole="radiogroup">
        {APP_ICONS(Platform.OS).map((id) => {
          const selected = id === current;
          const title = appIconTitle(id);
          return (
            <Tap
              key={title}
              onPress={() => pick(id)}
              feel="select"
              accessibilityRole="radio"
              accessibilityState={{ checked: selected }}
              accessibilityLabel={title + " app icon"}
              accessibilityHint={id ? undefined : "Follows light and dark mode"}
              style={{ alignItems: "center", gap: space.xs, minWidth: SIZE + 8 }}
            >
              <View style={{ padding: 2, borderRadius: 17, borderWidth: 2, borderColor: selected ? colors.accent : "transparent" }}>
                <View style={{ width: SIZE, height: SIZE, borderRadius: 13, overflow: "hidden", flexDirection: "row", borderWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong }}>
                  {id ? <Image source={ART[id]} style={{ width: SIZE, height: SIZE }} /> : (
                    <>
                      <View style={{ width: SIZE / 2, overflow: "hidden" }}><Image source={ART.light} style={{ width: SIZE, height: SIZE }} /></View>
                      <View style={{ width: SIZE / 2, overflow: "hidden" }}><Image source={ART.dark} style={{ width: SIZE, height: SIZE, marginLeft: -SIZE / 2 }} /></View>
                    </>
                  )}
                </View>
              </View>
              <T variant="footnote" weight="600" color={selected ? "accentText" : "ink"}>{title}</T>
            </Tap>
          );
        })}
      </View>
      {Platform.OS === "android" && <T variant="footnote" color="muted" style={{ marginTop: space.sm }}>Your Home screen changes when you leave the app.</T>}
    </View>
  );
}
