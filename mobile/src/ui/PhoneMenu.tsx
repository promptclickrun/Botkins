import { type Href, router, useIsFocused } from "expo-router";
import { Menu } from "lucide-react-native";
import { IconButton } from "./Button";
import { useEdgePaneRegistration } from "./EdgeSwipeHost";
import { usePageRoot } from "./pageRoot";
import { useShape } from "./useShape";

export const openDrawer = () => router.push("/drawer" as Href);

/** A pushed copy of a tab keeps Back. Wide layouts own their local side panels. */
export function PhoneMenu() {
  const { phoneDock } = useShape();
  const pushed = usePageRoot();
  const focused = useIsFocused();
  const show = phoneDock && !pushed;
  useEdgePaneRegistration({ active: show && focused, leading: { open: openDrawer, label: "Menu" } });
  return show ? <IconButton icon={Menu} label="Menu" variant="soft" size={44} onPress={openDrawer} /> : null;
}
