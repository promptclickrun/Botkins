// One status above the dots in both parent and worker chats. A streaming thought
// supplies the words without displacing the active tool's site or service marks.
import { Globe, Images, MapPin } from "lucide-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";
import { BrandIcon } from "@/features/market/art";
import type { Step } from "@/link/types";
import { T, Tap, useTheme } from "@/ui";
import { Shimmer } from "@/ui/Shimmer";
import { workWidth } from "./bits";
import { brandId, toolLine } from "./chatActivity";
import { WORK_LINE } from "./fold";

export function LiveStatus({ headline, step, fallback, waiting, open, toggle, detail, children }: {
  headline: string;
  step?: Step;
  fallback: string;
  waiting?: boolean;
  open: boolean;
  toggle?: () => void;
  detail?: string;
  children?: ReactNode;
}) {
  const { colors } = useTheme();
  const summary = step && toolLine(step, fallback);
  const action = waiting ? fallback : headline || summary?.label || fallback;
  const Icon = summary?.icon === "images" ? Images : summary?.icon === "places" ? MapPin : summary?.icon === "web" ? Globe : undefined;
  const line = (color: "ink" | "muted" | "warning") => (
    <T variant="subhead" color={color} numberOfLines={headline || waiting ? undefined : 1} style={{ fontSize: 15, lineHeight: 21 }}>{action}</T>
  );
  const content = (
    <View style={{ ...workWidth, flexDirection: "row", alignItems: "center", gap: 6 }}>
      {summary?.marks.length ? (
        <View style={{ flexDirection: "row" }}>
          {summary.marks.map((mark, i) => <View key={mark} style={{ marginLeft: i ? -4 : 0 }}><BrandIcon name={mark} id={brandId(mark)} size={17} /></View>)}
        </View>
      ) : Icon ? <Icon size={15} color={colors.muted} /> : null}
      <View style={{ flexShrink: 1, minWidth: 0 }}>
        <Shimmer on={!waiting} lit={line("ink")}>{line(waiting ? "warning" : "muted")}</Shimmer>
        {children}
      </View>
    </View>
  );
  const style = { minHeight: WORK_LINE, justifyContent: "center" } as const;
  if (!toggle) return <View style={style} accessible accessibilityLabel={action} accessibilityLiveRegion="polite">{content}</View>;
  return (
    <Tap
      testID="live-action"
      onPress={toggle}
      feel="select"
      sink={0.99}
      accessibilityRole="button"
      accessibilityLiveRegion="polite"
      accessibilityLabel={detail ? action + ", " + detail : action}
      accessibilityHint={open ? "Hides the work" : "Shows the work"}
      accessibilityState={{ expanded: open }}
      style={style}
    >
      {content}
    </Tap>
  );
}
