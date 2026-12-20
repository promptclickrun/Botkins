import { type Href, router, useIsFocused } from "expo-router";
import { ChevronLeft, Menu } from "lucide-react-native";
import { IconButton } from "./Button";
import { useEdgePaneRegistration } from "./EdgeSwipeHost";

export const openDrawer = () => router.push("/drawer" as Href);

/** A destination always has a menu button. Back and local pane gestures keep their own edge. */
export function PhoneMenu({ swipe = true, back = false }: { swipe?: boolean; back?: boolean }) {
  const focused = useIsFocused();
  useEdgePaneRegistration({ active: swipe && !back && focused, leading: { open: openDrawer, label: "Menu" } });
  return (
    <>
      <IconButton icon={Menu} label="Menu" size={44} onPress={openDrawer} />
      {back && <IconButton icon={ChevronLeft} label="Back" size={44} onPress={() => router.canGoBack() ? router.back() : router.replace("/")} />}
    </>
  );
}
