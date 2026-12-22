// The three faces of the Botkins icon (assets/brand), for the launch screen on the desktop and phone.
// Pure: no React or DOM. Lengths are in the icon's units, 1024 to its width.
export const CREW_COLORS = {
  light: { page: "#ff9dbd", ink: "#3a0f22", blue: "#7ba6ff", blueInk: "#0a1738", yellow: "#ffc658", yellowInk: "#3b2300" },
  dark: { page: "#4b1a30", ink: "#ff9dbd", blue: "#1c3270", blueInk: "#8fb4ff", yellow: "#7a4a06", yellowInk: "#ffc658" },
} as const;

export type CrewBand = {
  color: "blue" | "yellow";
  /** Where the head stands across the screen, and where its shoulders are down it, from 0 to 1. */
  x: number;
  y: number;
  /** Half the head's width at its shoulders, and its height above them. */
  half: number;
  rise: number;
  /** Its eyes: how far apart, and half their height. */
  gap: number;
  eye: number;
};
export const CREW_BANDS: readonly CrewBand[] = [
  { color: "blue", x: 0.34, y: 0.74, half: 500, rise: 236, gap: 170, eye: 88 },
  { color: "yellow", x: 0.68, y: 0.89, half: 470, rise: 222, gap: 152, eye: 78 },
];
/** How far under the shoulders' line the eyes are drawn from, as in the icon. */
export const CREW_EYE_DROP = 62;

/** A head's outline, in a box `2 * half` wide with its shoulders at the bottom. */
export function crewHead({ half, rise }: Pick<CrewBand, "half" | "rise">): string {
  return `M0 ${rise}C${half * 0.5} ${rise} ${half * 0.44} 0 ${half} 0C${half * 1.56} 0 ${half * 1.5} ${rise} ${half * 2} ${rise}Z`;
}
/** The size of one unit on a screen: the heads fit a narrow phone and don't crowd a short window. */
export const crewUnit = (width: number, height: number) => Math.min(width, height * 0.6) / 1024;
