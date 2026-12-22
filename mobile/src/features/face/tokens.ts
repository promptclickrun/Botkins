// Face's tokens on the phone: a bot's color roles for the appearance in use, the type styles and the
// smallest touch target. The values are the shared ones in desktop/src/shared/faceTokens.ts.
import { useFonts } from "expo-font";
import { useMemo, useSyncExternalStore } from "react";
import { AccessibilityInfo, Platform, type TextStyle } from "react-native";
import { useReduceTransparency, useTheme } from "@/ui";
import type { FaceColors } from "../../../../desktop/src/shared/face";
import { FACE_TARGET, FACE_TYPE, faceRoles, type FaceRoles } from "../../../../desktop/src/shared/faceTokens";

/** The least a control may measure on each side: 44 points on Apple, 48 dp on Android. */
export const FACE_TOUCH = Platform.OS === "android" ? FACE_TARGET.android : FACE_TARGET.ios;

/** Gabarito at the kit's weights (assets/fonts, OFL). */
const FAMILY = { display: "Gabarito-ExtraBold", title: "Gabarito-Bold", label: "Gabarito-Medium" } as const;
const FILES = {
  [FAMILY.display]: require("../../../assets/fonts/Gabarito-ExtraBold.ttf"),
  [FAMILY.title]: require("../../../assets/fonts/Gabarito-Bold.ttf"),
  [FAMILY.label]: require("../../../assets/fonts/Gabarito-Medium.ttf"),
};

export type FaceTypeStyles = Record<keyof typeof FAMILY, Pick<TextStyle, "fontFamily" | "fontWeight" | "fontSize" | "lineHeight" | "letterSpacing">>;
const styles = (ready: boolean) => Object.fromEntries((Object.keys(FAMILY) as (keyof typeof FAMILY)[]).map((name) => {
  const { size, line, weight, tracking } = FACE_TYPE[name];
  const system = String(Math.round(weight / 100) * 100) as TextStyle["fontWeight"];
  return [name, { fontSize: size, lineHeight: line, letterSpacing: size * tracking, ...(ready ? { fontFamily: FAMILY[name] } : { fontWeight: system }) }];
})) as FaceTypeStyles;
const LOADED = styles(true), WAITING = styles(false);

/** Face's type styles: Gabarito once it has loaded, and the system's matching weight until then. */
export function useFaceType(): FaceTypeStyles {
  const [ready] = useFonts(FILES);
  return ready ? LOADED : WAITING;
}

// One subscription to the phone's contrast setting: Increase Contrast on Apple, high contrast text on Android.
let more = false;
let subscription: { remove(): void } | undefined;
const listeners = new Set<() => void>();
function set(value: boolean) {
  if (more === !!value) return;
  more = !!value;
  for (const listener of [...listeners]) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!subscription) {
    const android = Platform.OS === "android";
    subscription = AccessibilityInfo.addEventListener(android ? "highTextContrastChanged" : "darkerSystemColorsChanged", set);
    void (android ? AccessibilityInfo.isHighTextContrastEnabled() : AccessibilityInfo.isDarkerSystemColorsEnabled()).then(set, () => {});
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    subscription?.remove();
    subscription = undefined;
  };
}
export const useMoreContrast = () => useSyncExternalStore(subscribe, () => more, () => false);

/** The roles of a bot's colors (faceColors) for the appearance, contrast and transparency in use. */
export function useFaceRoles(colors: Pick<FaceColors, "fill" | "ink" | "wash" | "washDark">): FaceRoles {
  const { dark } = useTheme();
  const contrast = useMoreContrast();
  const opaque = useReduceTransparency();
  const { fill, ink, wash, washDark } = colors;
  return useMemo(() => faceRoles({ fill, ink, wash, washDark }, { dark, contrast, opaque }), [fill, ink, wash, washDark, dark, contrast, opaque]);
}
