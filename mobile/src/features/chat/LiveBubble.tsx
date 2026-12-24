// The typing bubble as a control, in parent and worker chats: it opens the live log above it and shows
// the marks of the calls under way beside its dots. It is the turn's one live indicator, so a screen
// reader hears the current activity in its name. The dots stay mounted throughout.
import { Images, MapPin } from "lucide-react-native";
import { type ReactNode, useEffect } from "react";
import { View } from "react-native";
import { APP_ICONS } from "@/data/appIcons.generated";
import { useComposio } from "@/composio/store";
import { BrandIcon } from "@/features/market/art";
import type { Bot, Run, Step } from "@/link/types";
import { AppLogo, BotAvatar, Tap, useTheme } from "@/ui";
import { isLookupStep, stepHeadline } from "./activityModel";
import { brandId, toolLine } from "./chatActivity";
import { type ComposioKits, isComposioCall } from "./composioMark";
import { groupMarks, type LiveMark, liveMarks, markWords } from "./liveMark";
import { RippleMarks } from "./Ripple";
import { stepKind } from "./turn";
import { KIND_ICONS } from "./WorkRows";

const ICONS = { ...KIND_ICONS, images: Images, places: MapPin };
const iconOf = (name: string) => {
  const id = brandId(name);
  return Object.hasOwn(APP_ICONS, id) ? id : undefined;
};

/** The calls under way as marks, and the newest one in words. */
export function liveTools(active: readonly Step[], run: Run | undefined, bots: readonly Bot[], kits?: ComposioKits): { words: string; marks: LiveMark[] } {
  const lines = active.map(step => toolLine(step, stepHeadline(step)));
  const marks = active.map((step, i) => liveMarks(step, { run, bots, line: lines[i], iconOf, tool: isLookupStep(step) ? "search-files" : stepKind(step), kits }));
  return { words: markWords(marks.at(-1) ?? []) ?? lines.at(-1)?.label ?? "", marks: marks.flat() };
}

/** The apps of the Apps screen, for the logos of the calls under way. They load the first time a call needs them. */
export function useComposioKits(active: readonly Step[]): ComposioKits | undefined {
  const kits = useComposio((state) => state.catalog?.bySlug);
  const wanted = !kits && active.some(isComposioCall);
  useEffect(() => {
    if (wanted) void useComposio.getState().loadCatalog();
  }, [wanted]);
  return kits;
}

function MarkIcon({ mark, bots }: { mark: LiveMark; bots: readonly Bot[] }) {
  const { colors } = useTheme();
  if (mark.kind === "bot") return <BotAvatar bot={bots.find(bot => bot.id === mark.botId)} size={20} still />;
  if (mark.kind === "app" && mark.logo !== undefined) return <AppLogo name={mark.name} uri={mark.logo} size={20} />;
  if (mark.kind === "app") return <BrandIcon id={mark.id} name={mark.name} size={20} />;
  const Icon = ICONS[mark.tool as keyof typeof ICONS] ?? KIND_ICONS.tool;
  return <Icon size={18} color={colors.ink2} strokeWidth={2.1} />;
}

export function LiveBubble({ marks, bots, words, open, toggle, children }: { marks: readonly LiveMark[]; bots: readonly Bot[]; /** What the turn is doing, said by a screen reader. */ words: string; open: boolean; toggle?: () => void; /** Ripple. */ children: ReactNode }) {
  const { shown, more } = groupMarks(marks);
  const drawn = { key: shown.map(mark => mark.key).join(" ") + "+" + more, icons: shown.map(mark => ({ key: mark.key, icon: <MarkIcon mark={mark} bots={bots} /> })), more };
  return (
    // The same views with and without a log to open: a different parent would restart the dots.
    <View pointerEvents={toggle ? "auto" : "none"} style={{ alignSelf: "flex-start" }}>
      <Tap
        testID="live-bubble"
        onPress={toggle}
        feel="select"
        accessibilityRole={toggle ? "button" : "text"}
        accessibilityLabel={words}
        accessibilityHint={toggle && (open ? "Hides the work" : "Shows the work")}
        accessibilityState={toggle && { expanded: open }}
      >
        <RippleMarks value={drawn}>{children}</RippleMarks>
      </Tap>
    </View>
  );
}
