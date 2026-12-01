import type { ReactNode } from "react";

/** Wait before revealing loaders so fast transitions never flash. */
export const LIQUID_LOADER_DELAY_MS = 120;

/** Shared spring physics constants used across Reanimated (RN) and CSS curves (Web). */
export const LIQUID_SPRING = {
  /** Snappy press / release rebound for buttons and pills. */
  tactile: { damping: 18, stiffness: 340, mass: 0.9 },
  /** Smooth liquid glide for segmented lenses and toggle thumbs. */
  glide: { damping: 20, stiffness: 290, mass: 0.95 },
  /** Elastic micro-stretch for toggle pills and floating bubbles. */
  elastic: { damping: 15, stiffness: 310, mass: 0.85 },
} as const;

/** Radii ladder shared between desktop CSS and mobile points. */
export const LIQUID_RADIUS = {
  sm: 10,
  md: 14,
  lg: 20,
  xl: 26,
  pill: 999,
} as const;

export type LiquidRadius = keyof typeof LIQUID_RADIUS;
export type LiquidMaterial = "regular" | "clear" | "elevated";
export type LiquidSize = "sm" | "md" | "lg";
export type LiquidTone = "default" | "accent" | "success" | "warning" | "danger";

export interface LiquidSurfaceProps {
  children?: ReactNode;
  /** Glass density / refraction preset. Defaults to "regular". */
  material?: LiquidMaterial;
  /** Corner radius token. Defaults to "lg". */
  radius?: LiquidRadius;
  /** Enables reactive specular highlight (native iOS glass interaction / web pointer sheen). */
  interactive?: boolean;
  /** Optional tint color blended into the translucent glass body. */
  tintColor?: string;
  /** Draws a specular top-edge rim highlight. Defaults to true. */
  rim?: boolean;
  /** Forces an opaque themed surface (also triggered automatically by Reduce Transparency). */
  opaque?: boolean;
  /** Inner padding preset in pixels (or 0 for edge-to-edge). */
  padding?: number;
  accessibilityLabel?: string;
  testID?: string;
}

export interface LiquidOrbLoaderProps {
  /** Milliseconds before showing the loader (0 = immediate). Defaults to 120ms. */
  delay?: number;
  /** Visual size preset. Defaults to "md". */
  size?: LiquidSize;
  /** Color tone. Defaults to "accent". */
  tone?: LiquidTone;
  /** Screen-reader label. Defaults to "Loading". */
  label?: string;
  /** Optional visible caption below the orb. */
  caption?: string;
  testID?: string;
}

export interface LiquidPulseDotsProps {
  /** Milliseconds before showing the dots (0 = immediate). Defaults to 0 for inline usage. */
  delay?: number;
  /** Visual size preset. Defaults to "md". */
  size?: LiquidSize;
  /** Color tone. Defaults to "default" (inherits ink / currentColor). */
  tone?: LiquidTone;
  /** Screen-reader label. Defaults to "Loading". */
  label?: string;
  testID?: string;
}

export interface LiquidProgressBarProps {
  /** Completion percentage from 0 to 100. Ignored when `indeterminate` is true. */
  value?: number;
  /** Sweeping elastic specular bar when total progress is unknown. */
  indeterminate?: boolean;
  /** Visual height preset. Defaults to "md". */
  size?: LiquidSize;
  /** Color tone. Defaults to "accent". */
  tone?: LiquidTone;
  /** Screen-reader label. Defaults to "Progress". */
  label?: string;
  /** Optional percentage or status text displayed beside/above. */
  showValue?: boolean;
  testID?: string;
}

export interface LiquidSkeletonProps {
  /** Shape preset. Defaults to "text". */
  variant?: "text" | "card" | "circle" | "pill";
  /** Width in px or percentage string (e.g. "100%"). */
  width?: number | string;
  /** Height in px. */
  height?: number;
  /** Number of stacked lines when variant="text". Defaults to 1. */
  lines?: number;
  /** Accessible label when used as a standalone placeholder. */
  label?: string;
  testID?: string;
}

export type LiquidButtonVariant = "glass" | "primary" | "accent" | "subtle" | "danger";

export interface LiquidButtonProps {
  /** Visible label text. */
  title: string;
  onPress?: () => void;
  /** Visual style. Defaults to "glass". */
  variant?: LiquidButtonVariant;
  /** Size preset. Defaults to "md". */
  size?: LiquidSize;
  /** Leading icon element (e.g. Lucide icon). */
  icon?: ReactNode;
  /** Trailing icon element. */
  trailingIcon?: ReactNode;
  /** Morphs smoothly into inline animated pulse dots while busy. */
  loading?: boolean;
  disabled?: boolean;
  /** Stretches to fill parent width. */
  wide?: boolean;
  accessibilityLabel?: string;
  testID?: string;
}

export type LiquidIconButtonVariant = "glass" | "primary" | "accent" | "subtle";

export interface LiquidIconButtonProps {
  icon: ReactNode;
  onPress?: () => void;
  /** Accessible name (required for icon-only buttons). */
  label: string;
  variant?: LiquidIconButtonVariant;
  size?: LiquidSize;
  loading?: boolean;
  disabled?: boolean;
  /** Optional small unread/status dot indicator on top-right edge. */
  badge?: boolean;
  testID?: string;
}

export interface LiquidChipProps {
  label: string;
  selected?: boolean;
  onPress?: () => void;
  icon?: ReactNode;
  /** Optional small count pill displayed after the label. */
  count?: number;
  disabled?: boolean;
  accessibilityLabel?: string;
  testID?: string;
}

export interface LiquidFieldProps {
  /** Floating label that glides smoothly above the text on focus or value. */
  label?: string;
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  /** Validation error message; triggers a subtle horizontal shake when set. */
  error?: string;
  /** Helper caption shown below the field when no error is present. */
  hint?: string;
  leadingIcon?: ReactNode;
  trailingAction?: ReactNode;
  /** Shows a spring-animated clear pill when non-empty. */
  clearable?: boolean;
  multiline?: boolean;
  disabled?: boolean;
  secureTextEntry?: boolean;
  maxLength?: number;
  onSubmitEditing?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  accessibilityLabel?: string;
  testID?: string;
}

export interface LiquidSearchFieldProps {
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  /** Replaces the leading search icon with a compact LiquidOrbLoader. */
  loading?: boolean;
  disabled?: boolean;
  onSubmit?: () => void;
  onClear?: () => void;
  accessibilityLabel?: string;
  testID?: string;
}

export interface LiquidToggleProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
  description?: string;
  disabled?: boolean;
  size?: "sm" | "md";
  accessibilityLabel?: string;
  testID?: string;
}

export interface LiquidSegmentedOption<V extends string = string> {
  value: V;
  label: string;
  icon?: ReactNode;
  badge?: number;
}

export interface LiquidSegmentedProps<V extends string = string> {
  options: readonly LiquidSegmentedOption<V>[];
  value: V;
  onChange: (value: V) => void;
  size?: LiquidSize;
  fullWidth?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  testID?: string;
}

export interface LiquidSliderProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  /** Called once when the person releases the thumb or completes a tap/keyboard step. */
  onChangeEnd?: (value: number) => void;
  label: string;
  /** Shows a floating frosted glass pill with the live value while scrubbing. Defaults to true. */
  showValueBubble?: boolean;
  formatValue?: (value: number) => string;
  disabled?: boolean;
  testID?: string;
}

/** Clamps and snaps a numeric slider value cleanly onto its step grid. */
export function clampSliderValue(raw: number, min: number, max: number, step = 1): number {
  if (!Number.isFinite(raw)) return min;
  const safeStep = step > 0 ? step : 1;
  const clamped = Math.max(min, Math.min(max, raw));
  const snapped = min + Math.round((clamped - min) / safeStep) * safeStep;
  const precision = Math.max(0, (String(safeStep).split(".")[1] ?? "").length);
  const rounded = Number(snapped.toFixed(precision));
  return Math.max(min, Math.min(max, rounded));
}

/** Normalizes a progress percentage to [0, 100]. */
export function clampProgress(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}
