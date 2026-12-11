import { View } from "react-native";
import Svg, { Circle, Defs, G, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import { hashOf, mix } from "@/data/marketColors";
import type { Project } from "@/link/types";
import { brand, radius, useTheme } from "@/ui";
import { projectColor } from "./colors";

/** A small cut-paper landscape. The project keeps its silhouette across renames, themes and list/detail sizes. */
export function StudioCover({ project, thumbnail }: { project: Project; thumbnail?: boolean }) {
  const theme = useTheme();
  const seed = hashOf(project.id);
  const pigment = project.color ? projectColor(project.color, theme) : [brand.clay, brand.tide, brand.rose, brand.fern][seed % 4];
  const sky = mix(pigment, theme.dark ? theme.colors.canvas : brand.peach, theme.dark ? 0.68 : 0.38);
  const horizon = theme.dark ? mix(pigment, brand.rose, 0.35) : brand.oat;
  const shadow = mix(pigment, theme.dark ? theme.colors.canvas : brand.espresso, 0.64);
  const sun = theme.dark ? brand.cream : brand.peach;
  const x = 78 + seed % 78;
  const y = 29 + (seed >>> 8) % 22;
  const peak = 206 + (seed >>> 16) % 66;
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        { overflow: "hidden", borderCurve: "continuous", backgroundColor: sky },
        thumbnail ? { width: 80, height: 48, borderRadius: radius.sm } : { width: "100%", aspectRatio: 2.85, borderRadius: radius.lg },
      ]}
    >
      <Svg width="100%" height="100%" viewBox="0 0 360 128" preserveAspectRatio="xMidYMid slice">
        <Defs>
          <LinearGradient id="sky" x1="0%" y1="0%" x2="0%" y2="100%">
            <Stop offset="0" stopColor={sky} />
            <Stop offset="1" stopColor={horizon} />
          </LinearGradient>
        </Defs>
        <Rect width={360} height={128} fill="url(#sky)" />
        <G transform={seed % 2 ? "translate(360 0) scale(-1 1)" : undefined}>
          <Circle cx={x} cy={y} r={25} fill={sun} opacity={0.18} />
          <Circle cx={x} cy={y} r={16} fill={theme.dark ? sun : brand.cream} />
          <Path d="M0 36 Q53 22 120 32 L68 34 L40 38 Z M170 20 L229 14 L287 16 L211 21 Z" fill={horizon} opacity={0.5} />
          <Path d={`M0 74 L46 60 L98 70 L150 48 L173 54 L${peak} ${y - 8} L306 57 L360 34 V128 H0Z`} fill={mix(pigment, horizon, 0.42)} />
          <Path d="M0 64 Q54 55 134 82 Q180 89 223 61 Q279 28 360 66 V128 H0Z" fill={pigment} />
          <Path d="M0 79 C70 60 126 101 193 84 S280 63 360 76 V128 H0Z" fill={mix(pigment, shadow, 0.45)} />
          <Path d="M157 86 C284 82 107 101 212 104 Q311 108 254 128 H154 C293 94 64 118 180 91 Q202 86 157 86" fill={horizon} />
          <Path d="M0 84 Q72 93 131 128 H0Z M360 49 Q315 90 226 99 Q339 97 286 128 H360Z" fill={shadow} />
          {!thumbnail && [0, 1, 2, 3].map((i) => (
            <Path key={i} d="M0 0 l-7 20 h3 l-6 10 h8 v8 h4 v-8 h8 l-6-10 h3Z" fill={shadow} transform={`translate(${287 + i * 17} ${57 - i * 6}) scale(${0.78 + ((seed >>> (i * 4)) % 9) / 18})`} />
          ))}
        </G>
      </Svg>
    </View>
  );
}
