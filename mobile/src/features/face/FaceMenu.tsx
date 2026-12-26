// The Face menu on the phone: five places (Face spec page 6, the desktop's src/face/FaceMenu.tsx).
// Home is the roster; this is the route to management and shared work, and from any other screen, back to Home.
// The primary bot is a shortcut on Home, never a sixth destination. Search, beside the title, finds the rest.
import { type Href, router, usePathname } from "expo-router";
import { ChevronRight, Hash, House, LayoutGrid, Search, SlidersHorizontal, Store, Workflow, X, type LucideIcon } from "lucide-react-native";
import { I18nManager, Keyboard, ScrollView, StyleSheet, View } from "react-native";
import { openAllBots, openChannels, openPlace, openSearch } from "@/features/all/open";
import type { PlaceId } from "@/features/all/places";
import { usePlaces } from "@/features/all/usePlaces";
import { useCan } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import { Glass, IconButton, space, T, Tap, tint, useTheme } from "@/ui";
import type { PullPanel } from "@/ui/PullPanel";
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

/** How far the menu slides to come in from its edge. */
export function useMenuTravel() {
  const box = useFaceWindow();
  const rtl = I18nManager.isRTL;
  const { drawer } = drawerPlace(box, faceLayout(box, undefined, rtl), rtl);
  return rtl ? box.width - drawer.x : drawer.x + drawer.width;
}

/** The menu as a panel: a tap or a pull on a Menu button opens it, and on Home a swipe from the edge (ui/PullPanel.tsx). */
export function menuPanel(onShow?: (shown: boolean) => void): PullPanel {
  return {
    edge: true,
    dismiss: "Close menu",
    render: (close) => <FaceMenuPanel close={close} />,
    onShow: (shown) => {
      if (shown) Keyboard.dismiss();
      onShow?.(shown);
    },
  };
}

export function FaceMenuPanel({ close }: { close: (then?: () => void) => void }) {
  const { colors } = useTheme();
  const box = useFaceWindow();
  const rtl = I18nManager.isRTL;
  const { drawer, pad } = drawerPlace(box, faceLayout(box, undefined, rtl), rtl);
  const places = useFacePlaces();
  const type = useFaceType();
  const home = usePathname() === "/face";
  // With the list of bots as Home, Bots is the way back there: one row, not two to the same page.
  const list = usePrefs((prefs) => prefs.homeScreen === "bots") && places.some(({ place }) => place === "Bots");
  const go = (run: () => void) => {
    close();
    run();
  };
  // Search is a sheet: it opens once the menu has gone back into its button.
  const search = () => close(openSearch);
  const row = (title: string, Icon: LucideIcon, open: () => void) => (
    <Tap key={title} accessibilityRole="menuitem" accessibilityLabel={title} onPress={() => go(open)} feel="select"
      style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 56, paddingHorizontal: space.sm, borderRadius: 18 }}>
      <Icon size={22} color={colors.ink} />
      <T style={[type.menu, { flex: 1 }]}>{title}</T>
      <ChevronRight size={18} color={colors.muted} />
    </Tap>
  );
  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      <Glass style={[place(drawer, box.width, rtl), { borderTopEndRadius: 32, borderBottomEndRadius: 32, overflow: "hidden", backgroundColor: tint(colors.surface, 0.96) }]}>
        <ScrollView contentContainerStyle={{ paddingTop: pad.top + space.sm, paddingBottom: pad.bottom + space.lg, paddingStart: pad.start + space.lg, paddingEnd: space.lg }}>
          <View style={{ flexDirection: "row", alignItems: "center", minHeight: 48 }}>
            <IconButton icon={Search} size={44} label="Search" onPress={search} />
            <T variant="headline" accessibilityRole="header" style={{ flex: 1, textAlign: "center" }}>Botkins</T>
            <IconButton icon={X} size={44} label="Close menu" onPress={() => close()} />
          </View>
          <View accessibilityRole="menu" style={{ marginTop: space.md }}>
            {/* The way back, not a sixth place. */}
            {!home && !list && row("Home", House, goFaceHome)}
            {places.map(({ place, open }) => row(place, ICONS[place], place === "Bots" && list ? goFaceHome : open))}
          </View>
        </ScrollView>
      </Glass>
    </View>
  );
}

/** Gabarito ExtraBold (assets/fonts, OFL). */
export const FACE_FONT = "Gabarito-ExtraBold";
