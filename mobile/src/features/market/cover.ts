import { hsl, mix, parseHex } from "../../data/marketColors";

/** Give each Bloub a complementary backdrop. Reserve the quiet tint for text. */
export function botCover(shell: string, surface: string, dark: boolean) {
  const [r, g, b] = parseHex(shell);
  const hue = Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b) * 180 / Math.PI;
  const opposite = Math.round(hue) + 180;
  const art = [
    hsl(opposite, 92, dark ? 54 : 72),
    hsl(opposite + 25, 80, dark ? 40 : 61),
    hsl(opposite + 52, 70, dark ? 24 : 49),
  ] as const;
  return { art, panel: [mix(surface, art[0], 0.25), mix(surface, art[2], 0.25)] as const };
}
