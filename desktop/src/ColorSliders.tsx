// A color in three horizontal sliders: Color, Strength and Brightness. The color math is the phone app's (src/data/lookTemplates.ts in the phone repo), so both apps
// read and write a color the same way.
import { useState, type CSSProperties } from "react";

/** Hue in degrees [0, 360), saturation and value in [0, 1]. */
export type Hsv = { h: number; s: number; v: number };

const clamp = (value: number, min: number, max: number) => (Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min);

/** Reads what a person typed ("C75E35", "#c75e35", "#c5e" or "c5e") as "#rrggbb", or null. */
export function parseHex(text: string): string | null {
  const raw = text.trim().replace(/^#/, "").toLowerCase();
  if (/^[0-9a-f]{3}$/.test(raw)) return "#" + [...raw].map((char) => char + char).join("");
  if (/^[0-9a-f]{6}$/.test(raw)) return "#" + raw;
  return null;
}

/** HSV to "#rrggbb". Any input gives a valid color: values are clamped and the hue wraps. */
export function hsvToHex({ h, s, v }: Hsv): string {
  const hue = ((((Number.isFinite(h) ? h : 0) % 360) + 360) % 360) / 60;
  const sat = clamp(s, 0, 1);
  const val = clamp(v, 0, 1);
  const chroma = val * sat;
  const x = chroma * (1 - Math.abs((hue % 2) - 1));
  const m = val - chroma;
  const sector = Math.floor(hue) % 6;
  const [r, g, b] = sector === 0 ? [chroma, x, 0] : sector === 1 ? [x, chroma, 0] : sector === 2 ? [0, chroma, x] : sector === 3 ? [0, x, chroma] : sector === 4 ? [x, 0, chroma] : [chroma, 0, x];
  return "#" + [r, g, b].map((unit) => Math.round(clamp((unit + m) * 255, 0, 255)).toString(16).padStart(2, "0")).join("");
}

/**
 * "#rrggbb" to HSV. A gray has no hue of its own and black no saturation, so `keep` (the hue
 * and saturation the picker had) stays where the color can't say.
 */
export function hexToHsv(hex: string, keep?: Partial<Hsv>): Hsv {
  const [r, g, b] = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  const s = max === 0 ? (keep?.s ?? 0) : delta / max;
  let h = keep?.h ?? 0;
  if (delta > 0) {
    if (max === r) h = 60 * (((g - b) / delta + 6) % 6);
    else if (max === g) h = 60 * ((b - r) / delta + 2);
    else h = 60 * ((r - g) / delta + 4);
  }
  return { h, s, v: max };
}

/**
 * Sliders for one color. `value` is "#rrggbb"; `onChange` gets a new one on every move, so what
 * shows it follows along. `onStart` and `onEnd` mark one drag or key press, for one undo step.
 */
export function ColorSliders({ value, label, onStart, onChange, onEnd }: {
  value: string;
  /** What the color is for, such as "Body". */
  label: string;
  onStart: () => void;
  onChange: (hex: string) => void;
  onEnd: () => void;
}) {
  // The hue and saturation are kept beside the color, so dragging through gray or black doesn't lose them.
  const [color, setColor] = useState(() => ({ hsv: hexToHsv(value), hex: value }));
  if (color.hex !== value) setColor({ hsv: hexToHsv(value, color.hsv), hex: value });
  const { h, s, v } = color.hsv;
  const pick = (next: Hsv) => {
    const hex = hsvToHex(next);
    setColor({ hsv: next, hex });
    if (hex !== value) onChange(hex);
  };
  const rows = [
    { name: "Color", at: Math.round(h) % 360, max: 359, set: (n: number) => ({ h: n, s, v }), thumb: hsvToHex({ h, s: 1, v: 1 }), track: "linear-gradient(90deg, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)" },
    { name: "Strength", at: Math.round(s * 100), max: 100, set: (n: number) => ({ h, s: n / 100, v }), thumb: value, track: `linear-gradient(90deg, ${hsvToHex({ h, s: 0, v })}, ${hsvToHex({ h, s: 1, v })})` },
    { name: "Brightness", at: Math.round(v * 100), max: 100, set: (n: number) => ({ h, s, v: n / 100 }), thumb: value, track: `linear-gradient(90deg, #000, ${hsvToHex({ h, s, v: 1 })})` },
  ];
  return (
    <div className="bs-sliders">
      {rows.map((row) => (
        <label key={row.name}>
          <span>{row.name}</span>
          <input
            type="range"
            aria-label={label + " " + row.name.toLowerCase()}
            min={0}
            max={row.max}
            step={1}
            value={row.at}
            style={{ "--track": row.track, "--thumb": row.thumb } as CSSProperties}
            onPointerDown={onStart}
            onKeyDown={onStart}
            onChange={(e) => pick(row.set(Number(e.target.value)))}
            onPointerUp={onEnd}
            onPointerCancel={onEnd}
            onKeyUp={onEnd}
            onBlur={onEnd}
          />
        </label>
      ))}
    </div>
  );
}
