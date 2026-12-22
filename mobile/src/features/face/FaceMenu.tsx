// The Face menu on the phone: five places (Face spec page 6, the desktop's src/face/FaceMenu.tsx).
// A chat goes back to Home with its own back button. Home is the roster; this is the route to management and shared work.
// The primary bot is a shortcut on Home, never a sixth destination.
import { type Href, router } from "expo-router";
import { ChevronRight, Hash, LayoutGrid, SlidersHorizontal, Store, Workflow, X, type LucideIcon } from "lucide-react-native";
import { Modal, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { openAllBots, openPlace } from "@/features/all/open";
import type { PlaceId } from "@/features/all/places";
import { usePlaces } from "@/features/all/usePlaces";
import { useCan } from "@/state/hooks";
import { Glass, IconButton, space, T, Tap, tint, useMotion, useTheme } from "@/ui";

export type FacePlace = "Bots" | "Channels" | "Flows" | "Marketplace" | "Settings";
const ICONS: Record<FacePlace, LucideIcon> = { Bots: LayoutGrid, Channels: Hash, Flows: Workflow, Marketplace: Store, Settings: SlidersHorizontal };

/** Where each place opens on the phone, and the existing place it needs to be allowed. */
const ROUTES: { place: FacePlace; needs?: PlaceId; open: () => void }[] = [
  { place: "Bots", open: openAllBots },
  { place: "Channels", needs: "chats", open: () => openPlace("chats") },
  { place: "Flows", needs: "routines", open: () => openPlace("routines") },
  { place: "Marketplace", needs: "market", open: () => openPlace("market") },
  { place: "Settings", open: () => router.push("/settings" as Href) },
];

/** The places this person may open, in the spec's order. */
export function useFacePlaces() {
  const available = usePlaces();
  const bots = useCan("agents", "view");
  return ROUTES.filter((route) => (route.place === "Bots" ? bots : !route.needs || available.includes(route.needs)));
}

export function FaceMenu({ visible, close }: { visible: boolean; close: () => void }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const motion = useMotion(visible);
  const places = useFacePlaces();
  const go = (run: () => void) => {
    close();
    run();
  };
  return (
    <Modal transparent visible={visible} animationType={motion ? "fade" : "none"} onRequestClose={close}
      supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]}>
      <View accessibilityViewIsModal onAccessibilityEscape={close} style={{ flex: 1, flexDirection: "row" }}>
        <Glass style={{ width: "86%", maxWidth: 380, height: "100%", borderTopRightRadius: 32, borderBottomRightRadius: 32, overflow: "hidden",
          backgroundColor: tint(colors.surface, 0.96) }}>
          <ScrollView contentContainerStyle={{ paddingTop: insets.top + space.sm, paddingBottom: insets.bottom + space.lg, paddingLeft: insets.left + space.lg, paddingRight: space.lg }}>
            <View style={{ flexDirection: "row", alignItems: "center", minHeight: 48 }}>
              <T variant="headline" accessibilityRole="header" style={{ flex: 1, textAlign: "center", marginLeft: 44 }}>Botkins</T>
              <IconButton icon={X} size={44} label="Close menu" onPress={close} />
            </View>
            <View accessibilityRole="menu" style={{ marginTop: space.md }}>
              {places.map(({ place, open }) => {
                const Icon = ICONS[place];
                return (
                  <Tap key={place} accessibilityRole="menuitem" accessibilityLabel={place} onPress={() => go(open)} feel="select"
                    style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 56, paddingHorizontal: space.sm, borderRadius: 18 }}>
                    <Icon size={22} color={colors.ink} />
                    <T style={{ flex: 1, fontFamily: FACE_FONT, fontSize: 22, lineHeight: 28 }}>{place}</T>
                    <ChevronRight size={18} color={colors.muted} />
                  </Tap>
                );
              })}
            </View>
          </ScrollView>
        </Glass>
        <Tap accessibilityLabel="Close menu" onPress={close} feel="none" sink={1} hitSlop={0}
          style={[StyleSheet.absoluteFill, { left: "86%", backgroundColor: "rgba(0,0,0,0.28)" }]} />
      </View>
    </Modal>
  );
}

/** Gabarito ExtraBold, loaded by FaceHome (assets/fonts, OFL). Falls back to the system's bold. */
export const FACE_FONT = "Gabarito-ExtraBold";
