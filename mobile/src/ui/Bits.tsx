// Small pieces: chips, segmented control, badges, empty states, the connection pill.
import type { LucideIcon } from "lucide-react-native";
import { type ReactNode, useContext, useEffect } from "react";
import { type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { usePrefs } from "@/state/prefs";
import { Button } from "./Button";
import { PlainRows } from "./List";
import { Tap, type TapProps } from "./Tap";
import { T } from "./Text";
import { type Colors, radius, slopFor, space, tint, useTheme } from "./theme";

/** A pill a person picks: a filter, a choice. */
export function Chip({ label, selected, onPress, icon: Icon, leading, accessibilityLabel, accessibilityHint, accessibilityActions, onAccessibilityAction }: { label: string; selected?: boolean; onPress?: () => void; icon?: LucideIcon; leading?: ReactNode; /** What VoiceOver reads in place of the label, when the chip says more than its words (a dot). */ accessibilityLabel?: string } & Pick<TapProps, "accessibilityHint" | "accessibilityActions" | "onAccessibilityAction">) {
  const { colors, dark, control } = useTheme();
  const actions = accessibilityActions?.length ? { accessibilityActions, onAccessibilityAction } : {};
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const fg = selected ? colors.onPrimary : colors.ink;
  const body = (
    <>
      {leading}
      {Icon && <Icon size={15} color={fg} strokeWidth={2.2} />}
      <T variant="subhead" weight="600" color={fg} style={{ flexShrink: 1 }}>
        {label}
      </T>
    </>
  );

  // Scrolling filter chips use a crisp translucent fill over backdrops instead of mounting
  // a live BlurView / LiquidGlassView per pill.
  const backgroundColor = selected
    ? colors.primary
    : hasBackdrop
      ? tint(colors.surface, dark ? 0.62 : 0.82)
      : colors.surface;
  const borderColor = selected
    ? dark ? "rgba(255,255,255,0.22)" : colors.primary
    : hasBackdrop
      ? dark ? "rgba(255,255,255,0.16)" : "rgba(15,23,42,0.10)"
      : colors.line;

  return (
    <Tap
      onPress={onPress}
      feel="select"
      accessibilityState={{ selected: !!selected }}
      accessibilityHint={accessibilityHint}
      {...(accessibilityLabel && { accessibilityLabel })}
      {...actions}
      hitSlop={slopFor(control.chip)}
      style={{
        minHeight: control.chip,
        maxWidth: "100%",
        paddingHorizontal: 14,
        paddingVertical: 4,
        borderRadius: radius.pill,
        backgroundColor,
        borderWidth: 1,
        borderColor,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
      }}
    >
      {body}
    </Tap>
  );
}

type SegmentedProps<V extends string> = { options: { value: V; label: string }[]; value: V; onChange: (value: V) => void; style?: StyleProp<ViewStyle> };

/** Two to four choices side by side: words with a line under the chosen one on a Face page, a sliding thumb elsewhere. */
export function Segmented<V extends string>(props: SegmentedProps<V>) {
  return useContext(PlainRows) ? <Tabs {...props} /> : <Slider {...props} />;
}

function Tabs<V extends string>({ options, value, onChange, style }: SegmentedProps<V>) {
  const { colors } = useTheme();
  return (
    <View accessibilityRole="tablist" style={[{ flexDirection: "row", flexWrap: "wrap", columnGap: space.xl }, style]}>
      {options.map((option) => {
        const on = option.value === value;
        return (
          <Tap key={option.value} onPress={() => onChange(option.value)} feel="select" sink={1} hitSlop={0} accessibilityRole="tab" accessibilityState={{ selected: on }}
            style={{ minHeight: 48, minWidth: 44, justifyContent: "center", borderBottomWidth: 2, borderBottomColor: on ? colors.ink : "transparent" }}>
            <T variant="callout" weight="600" color={on ? "ink" : "muted"}>{option.label}</T>
          </Tap>
        );
      })}
    </View>
  );
}

/** The thumb slides with a spring lens lift to the chosen one. */
function Slider<V extends string>({ options, value, onChange, style }: SegmentedProps<V>) {
  const { colors, dark, control } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const slop = slopFor(control.segmented);
  const width = useSharedValue(0);
  const index = Math.max(0, options.findIndex((option) => option.value === value));
  const position = useSharedValue(index);
  const liftScale = useSharedValue(1);
  useEffect(() => {
    position.value = withSpring(index, { damping: 20, stiffness: 280 });
  }, [index, position]);
  const thumb = useAnimatedStyle(() => ({
    width: Math.max(0, width.value / options.length - 6),
    transform: [
      { translateX: position.value * (width.value / options.length) + 3 },
      { scale: liftScale.value },
    ],
  }));

  const thumbStyle: ViewStyle = hasBackdrop
    ? {
        backgroundColor: dark ? "rgba(255,255,255,0.22)" : "rgba(255,255,255,0.84)",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: dark ? "rgba(255,255,255,0.34)" : "rgba(255,255,255,0.95)",
        shadowColor: "#000",
        shadowOpacity: dark ? 0.24 : 0.12,
        shadowRadius: 6,
        shadowOffset: { width: 0, height: 2 },
        elevation: 2,
      }
    : {
        backgroundColor: colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.06)",
        shadowColor: "#000",
        shadowOpacity: 0.08,
        shadowRadius: 4,
        shadowOffset: { width: 0, height: 1 },
        elevation: 1,
      };

  const trackContent = (
    <>
      <Animated.View
        pointerEvents="none"
        style={[
          { position: "absolute", top: 3, bottom: 3, borderRadius: radius.md - 3 },
          thumbStyle,
          thumb,
        ]}
      />
      {options.map((option) => (
        <Tap
          key={option.value}
          onPress={() => onChange(option.value)}
          onPressIn={() => {
            liftScale.value = withSpring(1.04, { damping: 16, stiffness: 360 });
          }}
          onPressOut={() => {
            liftScale.value = withSpring(1, { damping: 18, stiffness: 300 });
          }}
          feel="select"
          sink={1}
          hitSlop={{ top: slop, bottom: slop }}
          accessibilityRole="tab"
          accessibilityState={{ selected: option.value === value }}
          style={{ flex: 1, alignSelf: "stretch", paddingVertical: 6, paddingHorizontal: 4, alignItems: "center", justifyContent: "center" }}
        >
          {/* Never cut: words take another line, and one word too wide for its share is drawn smaller. */}
          <T variant="subhead" weight="600" color={option.value === value ? "ink" : "muted"} center fit={!/\s/.test(option.label)}>
            {option.label}
          </T>
        </Tap>
      ))}
    </>
  );

  return (
    <View
      onLayout={(event) => (width.value = event.nativeEvent.layout.width)}
      style={[
        {
          minHeight: control.segmented,
          borderRadius: radius.md,
          backgroundColor: hasBackdrop ? tint(colors.surface, dark ? 0.56 : 0.72) : colors.sunken,
          borderWidth: hasBackdrop ? StyleSheet.hairlineWidth : 0,
          borderColor: dark ? "rgba(255,255,255,0.16)" : "rgba(15,23,42,0.10)",
          flexDirection: "row",
          alignItems: "center",
        },
        style,
      ]}
      accessibilityRole="tablist"
    >
      {trackContent}
    </View>
  );
}

export type Tone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";
function toneColors(colors: Colors, tone: Tone) {
  return {
    neutral: [colors.sunken, colors.ink2],
    accent: [colors.accentSoft, colors.accentText],
    success: [colors.successSoft, colors.success],
    warning: [colors.warningSoft, colors.warning],
    danger: [colors.dangerSoft, colors.danger],
    info: [colors.infoSoft, colors.info],
  }[tone];
}

/** A tiny status label. */
export function Badge({ label, tone = "neutral", icon: Icon, wrap }: { label: string; tone?: Tone; icon?: LucideIcon; wrap?: boolean }) {
  const { colors } = useTheme();
  const [bg, fg] = toneColors(colors, tone);
  return (
    <View style={{ alignSelf: "flex-start", maxWidth: "100%", flexShrink: 1, minHeight: 22, paddingHorizontal: 8, borderRadius: 7, backgroundColor: bg, flexDirection: "row", alignItems: "center", gap: 4 }}>
      {Icon && <Icon size={12} color={fg} strokeWidth={2.4} />}
      <T variant="caption" weight="600" color={fg} numberOfLines={wrap ? undefined : 1} style={{ flexShrink: 1 }}>
        {label}
      </T>
    </View>
  );
}

/** A colored dot, for an unread chat or a live state. */
export function Dot({ tone = "accent", size = 8 }: { tone?: Tone; size?: number }) {
  const { colors } = useTheme();
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: toneColors(colors, tone)[1] }} />;
}

/** What a screen shows when it has nothing yet: one line and one thing to do. */
export function EmptyState({ icon: Icon, art, title, text, action, onAction, style }: { icon?: LucideIcon; art?: ReactNode; title: string; text?: string; action?: string; onAction?: () => void; style?: StyleProp<ViewStyle> }) {
  const { colors } = useTheme();
  return (
    <View style={[{ alignItems: "center", paddingHorizontal: space.huge, paddingVertical: 48, gap: space.md }, style]}>
      {art}
      {Icon && !art && (
        <View style={{ width: 64, height: 64, borderRadius: 22, backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center", marginBottom: space.xs }}>
          <Icon size={28} color={colors.muted} strokeWidth={1.9} />
        </View>
      )}
      <T variant="title3" center>
        {title}
      </T>
      {!!text && (
        <T variant="subhead" color="muted" center>
          {text}
        </T>
      )}
      {!!action && <Button title={action} onPress={onAction} style={{ alignSelf: "center", marginTop: space.sm }} />}
    </View>
  );
}

/** A thin line between two parts of a screen. */
export function Divider({ inset = 0 }: { inset?: number }) {
  const { colors } = useTheme();
  return <View style={{ height: 1, backgroundColor: colors.line, marginLeft: inset }} />;
}
