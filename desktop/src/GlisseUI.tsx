import type { CSSProperties, ReactNode } from "react";
import { SegmentedControl, TabBar, type SegmentedControlProps, type TabBarProps } from "glisse";

/**
 * Computes a comfortable equal tab width in px for glisse's SegmentedControl / TabBar
 * so multi-word desktop labels never clip or wrap awkwardly.
 */
export function tabWidthFor(labels: readonly string[], min = 74, max = 148): number {
  const longest = labels.reduce((best, label) => Math.max(best, label.length), 0);
  const ceiling = labels.length >= 5 ? Math.min(max, 114) : labels.length >= 4 ? Math.min(max, 134) : max;
  const floor = labels.length >= 5 ? Math.min(min, 68) : min;
  return Math.min(ceiling, Math.max(floor, Math.ceil(longest * 7.8 + 26)));
}

/** Scales tab width with --text-scale while shrinking to fit narrow containers before scrolling. */
export function tabWidthCss(labels: readonly string[], min = 74, max = 148): string {
  const base = tabWidthFor(labels, min, max);
  const floor = Math.max(60, Math.round(base * 0.72));
  const count = Math.max(1, labels.length);
  return `clamp(${floor}px, calc((100cqi - 8px) / ${count}), calc(${base}px * var(--text-scale, 1)))`;
}

export function GlassSegmented({
  items,
  style,
  minTabWidth = 72,
  ...rest
}: SegmentedControlProps & { minTabWidth?: number }) {
  const textLabels = items.map((item) => (typeof item.label === "string" ? item.label : ""));
  const merged = { "--lg-tab-width": tabWidthCss(textLabels, minTabWidth), ...style } as CSSProperties;
  return <SegmentedControl items={items} style={merged} {...rest} />;
}

export function GlassTabBar({
  items,
  style,
  minTabWidth = 80,
  labelTexts,
  ...tabProps
}: TabBarProps & { minTabWidth?: number; labelTexts?: string[] }) {
  const texts = labelTexts ?? items.map((item) => (typeof item.label === "string" ? item.label : ""));
  const merged = { "--lg-tab-width": tabWidthCss(texts, minTabWidth, 144), ...style } as CSSProperties;
  return <TabBar items={items} style={merged} {...tabProps} />;
}

export function buttonIcon(node: ReactNode) {
  return node;
}
