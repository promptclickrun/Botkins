// The first page of the first launch: AI sharing, before Welcome, pairing, the demo or anything else
// (src/app/_layout.tsx shows it in place of the pages). An install from before it is asked once, at its
// next launch. It needs no connection. Once saved, the pages open on what the launch was for.
import { useEffect } from "react";
import { Platform, ScrollView, StatusBar, View } from "react-native";
import { useFaceType } from "@/features/face/tokens";
import { BotAvatar, space, T, useTheme } from "@/ui";
import { useShape } from "@/ui/useShape";
import { AI_CONSENT_TITLE } from "../../../../desktop/src/shared/aiConsent";
import { ConsentButtons, ConsentText, useConsentRoles } from "./ConsentBody";

export function LaunchConsent({ onLayout }: { onLayout?: () => void }) {
  const roles = useConsentRoles();
  const type = useFaceType();
  const shape = useShape();
  const { dark } = useTheme();
  // No page is up yet to say which clock can be read on this color. iOS chooses by itself.
  useEffect(() => {
    if (Platform.OS === "android") StatusBar.setBarStyle(dark ? "light-content" : "dark-content");
  }, [dark]);
  const { insets } = shape.viewport;
  const sides = { paddingLeft: space.xl + shape.left, paddingRight: space.xl + shape.right };
  const column = { width: "100%", maxWidth: 520, alignSelf: "center" } as const;
  return (
    <View onLayout={onLayout} accessibilityViewIsModal style={{ flex: 1, backgroundColor: roles.base }}>
      <View style={{ flex: 1, ...shape.margins }}>
        <ScrollView style={{ flex: 1 }} bounces={false} contentContainerStyle={{ flexGrow: 1, justifyContent: "center", paddingTop: insets.top + space.xl, paddingBottom: space.lg, ...sides }}>
          <View style={[column, { gap: space.lg }]}>
            <View style={{ flexDirection: "row", marginLeft: -space.xs }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              {["orbit", "clover", "mallow"].map((head) => <BotAvatar key={head} look={{ head, palette: "original" }} size={64} badge={false} still />)}
            </View>
            <T style={[type.title, { color: roles.ink }]} accessibilityRole="header">{AI_CONSENT_TITLE}</T>
            <ConsentText roles={roles} />
          </View>
        </ScrollView>
        <View style={{ paddingTop: space.md, paddingBottom: Math.max(insets.bottom, space.md) + space.sm, ...sides }}>
          <View style={column}><ConsentButtons roles={roles} /></View>
        </View>
      </View>
    </View>
  );
}
