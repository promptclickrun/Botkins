// Grouped rows, the backbone of every settings-like screen.
import { ChevronRight, type LucideIcon } from "lucide-react-native";
import { Children, createContext, Fragment, isValidElement, type ReactNode, useContext } from "react";
import { type StyleProp, StyleSheet, Switch, View, type ViewStyle } from "react-native";
import { useFaceType } from "@/features/face/tokens";
import { usePrefs } from "@/state/prefs";
import { haptic } from "./haptics";
import { HOLD_MS, Tap } from "./Tap";
import { T } from "./Text";
import { radius, space, tint, useTheme } from "./theme";
import { type Colors, contrast } from "./themes";

/** A heading's type inside a page or sheet: Face's, at the size `variant` has in the text size in use. */
export function useHeadingFace() {
  const { fontFamily, fontWeight } = useFaceType().title;
  return { fontFamily, fontWeight, letterSpacing: -0.2 };
}

/** The heading above a group. */
export function Label({ children, style }: { children: string; style?: StyleProp<ViewStyle> }) {
  const face = useHeadingFace();
  return (
    <View style={[{ paddingHorizontal: space.xs, marginBottom: space.sm }, style]}>
      <T variant="title3" style={face} accessibilityRole="header">
        {children}
      </T>
    </View>
  );
}

/**
 * On a Face page every group's rows sit on the page with hairlines between them, and icons are line
 * drawings with no tile, whoever drew the rows (features/bots/FaceScroll.tsx sets it).
 */
export const PlainRows = createContext(false);

export type GroupProps = {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  /** No lines between rows. */
  flush?: boolean;
  /**
   * No card at all: rows sit on the page, with the faintest line between them. For lists of bots
   * and chats. The rows' own padding lines their content up with the rest of the page.
   */
  flat?: boolean;
  /** Where the line between rows starts, from the left edge. Set it to where the rows' text starts. */
  inset?: number;
};

/** Rows that belong together: on a quiet card (or frosted glass over a backdrop), or flat on the page. */
export function Group({ children, style, flush, flat: asked, inset = space.lg }: GroupProps) {
  const plainRows = useContext(PlainRows);
  const flat = asked || plainRows;
  const { colors, dark } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const items = Children.toArray(children).filter(isValidElement);
  const dividerColor = hasBackdrop ? (dark ? "rgba(255,255,255,0.12)" : "rgba(15,23,42,0.10)") : colors.line;
  const rows = items.map((child, index) => (
    <Fragment key={child.key ?? index}>
      {index > 0 && !flush && <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: dividerColor, marginLeft: inset }} />}
      {child}
    </Fragment>
  ));

  if (!flat && hasBackdrop) {
    return (
      <View
        style={[
          {
            borderRadius: radius.lg,
            overflow: "hidden",
            backgroundColor: tint(colors.surface, dark ? 0.62 : 0.84),
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: dark ? "rgba(255,255,255,0.14)" : "rgba(15,23,42,0.08)",
          },
          style,
        ]}
      >
        {rows}
      </View>
    );
  }

  const card = flat ? { marginHorizontal: -space.lg } : { backgroundColor: colors.surface, borderRadius: radius.lg, overflow: "hidden" as const };
  return <View style={[card, style]}>{rows}</View>;
}

/** An icon on a soft square of its own color. */
/** A switch's colors. Where the action color is too light for the white knob (Ink at night), the knob turns dark while it is on. */
export function switchColors(colors: Colors, on: boolean | undefined) {
  return { trackColor: { true: colors.accent, false: colors.lineStrong }, ...(on && contrast(colors.accent, "#FFFFFF") < 1.6 && { thumbColor: colors.onAccent }) };
}

export function IconTile({ icon: Icon, color, size = 32 }: { icon: LucideIcon; color?: string; size?: number }) {
  const theme = useTheme();
  // A theme without color (Ink) draws every tile in ink; only a status color still shows.
  const { success, warning, danger, info } = theme.colors;
  const plain = theme.mono && !(color && [success, warning, danger, info].includes(color));
  const main = plain ? theme.colors.ink : (color ?? theme.colors.accent);
  if (useContext(PlainRows)) {
    const status = !!color && [success, warning, danger, info].includes(color);
    return <View style={{ width: size, alignItems: "center" }}><Icon size={24} color={status ? main : theme.colors.ink} strokeWidth={1.9} /></View>;
  }
  return (
    <View style={{ width: size, height: size, borderRadius: size * 0.3, backgroundColor: plain ? theme.colors.sunken : tint(main, theme.dark ? 0.24 : 0.14), alignItems: "center", justifyContent: "center" }}>
      <Icon size={Math.round(size * 0.56)} color={main} strokeWidth={2.2} />
    </View>
  );
}

/** Stacked values for settings pages where Dynamic Type leaves little horizontal room. */
export const WrapRows = createContext(false);

export type RowProps = {
  title: string;
  subtitle?: string;
  /** Shown at the left: an IconTile, an avatar, a logo. */
  leading?: ReactNode;
  /** A short value at the right, before the chevron. */
  value?: string;
  /** A mark at the right: a badge, a check. Part of the row, so a control here can't be reached by VoiceOver. */
  trailing?: ReactNode;
  /** A button at the right with a job of its own, beside the part that opens the row. */
  action?: ReactNode;
  /** The same at the left: a check box, say. */
  leadingAction?: ReactNode;
  chevron?: boolean;
  onPress?: () => void;
  onLongPress?: () => void;
  /** Makes the row a switch. */
  toggled?: boolean;
  onToggle?: (next: boolean) => void;
  /** Tints the title: an action row such as "Remove". */
  tone?: "accent" | "danger";
  disabled?: boolean;
  /** For a row that opens something under itself: whether it is open, for VoiceOver. */
  expanded?: boolean;
  subtitleLines?: number;
  /** Two lines each unless the page says otherwise, so what a row is about isn't cut. */
  titleLines?: number;
};

export function Row({ title, subtitle, leading, value, trailing, action, leadingAction, chevron, onPress, onLongPress, toggled, onToggle, tone, disabled, expanded, subtitleLines = 2, titleLines = 2 }: RowProps) {
  const { colors, control } = useTheme();
  const isSwitch = toggled !== undefined;
  const wrap = useContext(WrapRows);
  const content = (
    <View style={{ minHeight: control.row, paddingStart: leadingAction ? space.md : space.lg, paddingEnd: action ? space.md : space.lg, paddingVertical: control.size === "compact" ? 6 : control.size === "large" ? 12 : 10, flexDirection: "row", alignItems: "center", gap: space.md }}>
      {leading}
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <T variant="callout" weight="500" color={tone === "danger" ? "danger" : tone === "accent" ? "accentText" : "ink"} numberOfLines={wrap ? 0 : titleLines}>
          {title}
        </T>
        {!!subtitle && (
          <T variant="footnote" color="muted" numberOfLines={wrap ? 0 : subtitleLines}>
            {subtitle}
          </T>
        )}
        {wrap && !!value && <T variant="subhead" color="muted">{value}</T>}
      </View>
      {!wrap && !!value && (
        <T variant="subhead" color="muted" numberOfLines={1} style={{ maxWidth: "45%" }}>
          {value}
        </T>
      )}
      {trailing}
      {isSwitch && (
        <Switch
          value={toggled}
          disabled={disabled}
          onValueChange={(next) => {
            haptic.select();
            onToggle?.(next);
          }}
          {...switchColors(colors, toggled)}
          style={{ alignSelf: "center" }}
          accessibilityLabel={title}
        />
      )}
      {chevron && <ChevronRight size={18} color={colors.faint} strokeWidth={2.2} />}
    </View>
  );
  const beside = !!(action || leadingAction);
  const row = !onPress && !onLongPress ? <View style={[beside && { flex: 1 }, disabled && { opacity: 0.5 }]}>{content}</View> : (
    <Tap
      style={beside && { flex: 1 }}
      onPress={onPress}
      onLongPress={onLongPress}
      delayLongPress={onLongPress ? HOLD_MS : undefined}
      disabled={disabled}
      sink={1}
      feel="select"
      hitSlop={0}
      accessibilityLabel={[title, subtitle, value].filter(Boolean).join(", ")}
      accessibilityState={expanded === undefined ? undefined : { expanded }}
    >
      {content}
    </Tap>
  );
  // A pressed row is one element to VoiceOver, which can't enter it: its other buttons stand beside it.
  return beside ? (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      {leadingAction && <View style={{ paddingStart: space.lg }}>{leadingAction}</View>}
      {row}
      {action && <View style={{ paddingEnd: space.lg }}>{action}</View>}
    </View>
  ) : row;
}
