// The typing bubble (LiveBubble.tsx) with its native drawing stubbed: a Tap with its marks inside.
import { createElement as el, Fragment, type ReactNode } from "react";
import { phoneModule } from "./render-phone";

export const NO_BOTS: never[] = [];
/** Draws the marks it is handed as the real dots would, then its children. */
const RippleMarks = ({ value, children }: { value: { icons: { key: string; icon: ReactNode }[]; more: number }; children: ReactNode }) =>
  el(Fragment, null, el("Marks", { more: value.more }, value.icons.map(({ key, icon }) => el("Mark", { key, name: key }, icon))), children);
export const liveBubble = phoneModule("../src/features/chat/LiveBubble", {
  "react-native": { View: "View" },
  "lucide-react-native": new Proxy({}, { get: (_target, key) => String(key) }),
  "@/features/market/art": { BrandIcon: "BrandIcon" },
  "@/composio/store": { useComposio: () => undefined },
  "@/ui": { AppLogo: "AppLogo", BotAvatar: "BotAvatar", Tap: "Tap", useTheme: () => ({ colors: {} }) },
  "./Ripple": { RippleMarks },
  "./WorkRows": { KIND_ICONS: { tool: "Wrench", read: "FileText", command: "Terminal", web: "Globe", helper: "Bot", "search-files": "Search" } },
});
