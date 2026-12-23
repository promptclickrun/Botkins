// The Face menu on the phone: five places (Face spec page 6, the desktop's src/face/FaceMenu.tsx).
// Home is the roster; this is the route to management and shared work, and from any other screen, back to Home.
// The primary bot is a shortcut on Home, never a sixth destination. Search, beside the title, finds the rest.
import { type Href, router, usePathname } from "expo-router";
import { ChevronRight, Hash, House, LayoutGrid, Search, SlidersHorizontal, Store, Workflow, X, type LucideIcon } from "lucide-react-native";
import { useRef } from "react";
import { I18nManager, Modal, Platform, ScrollView, StyleSheet, View } from "react-native";
import { openAllBots, openChannels, openPlace, openSearch } from "@/features/all/open";
import type { PlaceId } from "@/features/all/places";
import { usePlaces } from "@/features/all/usePlaces";
import { useCan } from "@/state/hooks";
import { FaceCover, Glass, IconButton, space, T, Tap, tint, useMotion, useTheme } from "@/ui";
import { goFaceHome } from "./navigation";
import { useFaceType } from "./tokens";
import { drawerPlace, faceLayout, place } from "./layout/geometry";
import { useFaceWindow } from "./layout/useFaceWindow";

export type FacePlace = "Bots" | "Channels" | "Flows" | "Marketplace" | "Settings";
const ICONS: Record<FacePlace, LucideIcon> = { Bots: LayoutGrid, Channels: Hash, Flows: Workflow, Marketplace: Store, Settings: SlidersHorizontal };

/** Where each place opens on the phone, and the existing place it needs to be allowed. */
const ROUTES: { place: FacePlace; needs?: PlaceId; open: () => void }[] = [
  { place: "Bots", open: openAllBots },
  { place: "Channels", needs: "chats", open: openChannels },
  { place: "Flows", needs: "routines", open: () => openPlace("routines") },
  { place: "Marketplace", needs: "market", open: () => openPlace("market") },
  { place: "Settings", open: () => router.navigate("/settings" as Href) },
];

/** The places this person may open, in the spec's order. */
export function useFacePlaces() {
  const available = usePlaces();
  const bots = useCan("agents", "view");
  return ROUTES.filter((route) => (route.place === "Bots" ? bots : !route.needs || available.includes(route.needs)));
}

export function FaceMenu({ visible, close }: { visible: boolean; close: () => void }) {
  const { colors } = useTheme();
  const box = useFaceWindow();
  const rtl = I18nManager.isRTL;
  const { drawer, pad } = drawerPlace(box, faceLayout(box, undefined, rtl), rtl);
  const motion = useMotion(visible);
  const places = useFacePlaces();
  const type = useFaceType();
  const home = usePathname() === "/face";
  const go = (run: () => void) => {
    close();
    run();
  };
  // Search is a sheet, and iOS presents none while the menu is still closing. Pages open under it at once.
  const afterClose = useRef<(() => void) | null>(null);
  const search = () => {
    if (Platform.OS !== "ios") return go(openSearch);
    afterClose.current = openSearch;
    close();
  };
  const closed = () => {
    const run = afterClose.current;
    afterClose.current = null;
    run?.();
  };
  const row = (title: string, Icon: LucideIcon, open: () => void) => (
    <Tap key={title} accessibilityRole="menuitem" accessibilityLabel={title} onPress={() => go(open)} feel="select"
      style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 56, paddingHorizontal: space.sm, borderRadius: 18 }}>
      <Icon size={22} color={colors.ink} />
      <T style={{ flex: 1, ...type.display, fontSize: 22, lineHeight: 28, letterSpacing: -0.4 }}>{title}</T>
      <ChevronRight size={18} color={colors.muted} />
    </Tap>
  );
  return (
    <Modal transparent visible={visible} animationType={motion ? "fade" : "none"} onRequestClose={close} onDismiss={closed}
      supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]}>
      {/* The faces behind it rest while it is open. */}
      <FaceCover>
      <View accessibilityViewIsModal onAccessibilityEscape={close} style={{ flex: 1 }}>
        <Tap accessibilityLabel="Close menu" onPress={close} feel="none" sink={1} hitSlop={0}
          style={[StyleSheet.absoluteFill, { backgroundColor: "rgba(0,0,0,0.28)" }]} />
        <Glass style={[place(drawer, box.width, rtl), { borderTopEndRadius: 32, borderBottomEndRadius: 32, overflow: "hidden", backgroundColor: tint(colors.surface, 0.96) }]}>
          <ScrollView contentContainerStyle={{ paddingTop: pad.top + space.sm, paddingBottom: pad.bottom + space.lg, paddingStart: pad.start + space.lg, paddingEnd: space.lg }}>
            <View style={{ flexDirection: "row", alignItems: "center", minHeight: 48 }}>
              <IconButton icon={Search} size={44} label="Search" onPress={search} />
              <T variant="headline" accessibilityRole="header" style={{ flex: 1, textAlign: "center" }}>Botkins</T>
              <IconButton icon={X} size={44} label="Close menu" onPress={close} />
            </View>
            <View accessibilityRole="menu" style={{ marginTop: space.md }}>
              {/* The way back, not a sixth place. */}
              {!home && row("Home", House, goFaceHome)}
              {places.map(({ place, open }) => row(place, ICONS[place], open))}
            </View>
          </ScrollView>
        </Glass>
      </View>
      </FaceCover>
    </Modal>
  );
}

/** Gabarito ExtraBold (assets/fonts, OFL). */
export const FACE_FONT = "Gabarito-ExtraBold";
