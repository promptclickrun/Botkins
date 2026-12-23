import { createContext, useContext } from "react";
import { StyleSheet, Text as NativeText, type TextProps as NativeTextProps, type TextStyle } from "react-native";
import { faceTracking } from "../../../desktop/src/shared/faceTokens";
import { NO_MEDIUM } from "./fonts";
import { BODY_FONT, type Colors, DISPLAY_FONT, type TypeVariant, useTheme } from "./theme";

export type TProps = NativeTextProps & {
  variant?: TypeVariant;
  /** A color token, or any color. */
  color?: keyof Colors | (string & {});
  weight?: "400" | "500" | "600" | "700" | "800";
  center?: boolean;
  /** A name as a title: one line that shrinks to fit, then an ellipsis, so a word is never broken. */
  fit?: boolean;
};

/** For scrollable content that can reflow at the full system text size. */
export const FullTextScale = createContext(false);

export function T({ variant = "body", color = "ink", weight, center, fit, style, ...props }: TProps) {
  const full = useContext(FullTextScale);
  const { colors, type } = useTheme();
  const resolved = color in colors ? colors[color as keyof Colors] : color;
  // The kit's display face comes in bold only, so a weight never applies to it. Its body face has
  // 400, 600 and 700. Any other font takes the weight as asked and the phone finds the nearest.
  const family = type[variant].fontFamily;
  const heavy =
    family === DISPLAY_FONT ? undefined : family === BODY_FONT ? (weight === "500" ? "600" : weight === "800" ? "700" : weight) : weight === "500" && family && NO_MEDIUM.has(family) ? "400" : weight;
  const styles = [type[variant], { color: resolved }, heavy && { fontWeight: heavy }, center && { textAlign: "center" as const }, style];
  const oneLine = fit ? { numberOfLines: 1, adjustsFontSizeToFit: true, minimumFontScale: 0.6 } : undefined;
  // iOS shrinks a fitted name's font but not its letter spacing, so it is spaced for the smallest it gets.
  const spaced = fit ? (StyleSheet.flatten(styles) as TextStyle) : undefined;
  const spacing = spaced?.fontSize && spaced.letterSpacing && spaced.letterSpacing < 0
    ? { letterSpacing: faceTracking(spaced.fontSize * (props.minimumFontScale ?? 0.6), spaced.letterSpacing / spaced.fontSize) } : undefined;
  return <NativeText maxFontSizeMultiplier={full ? 0 : 1.35} {...oneLine} {...props} style={spacing ? [...styles, spacing] : styles} />;
}
