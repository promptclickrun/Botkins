import type { CSSProperties, ReactNode } from "react";
import { SegmentedControl, TabBar, type SegmentedControlProps, type TabBarProps } from "glisse";

/**
 * Computes a comfortable equal tab width in px for glisse's SegmentedControl / TabBar
 * so multi-word desktop labels never clip or wrap awkwardly.
 */
export function tabWidthFor(labels: readonly string[], min = 74, max = 136): number {
  const longest = labels.reduce((best, label) => Math.max(best, label.length), 0);
  const ceiling = labels.length >= 4 ? Math.min(max, 118) : max;
  const floor = labels.length >= 5 ? Math.min(min, 72) : min;
  return Math.min(ceiling, Math.max(floor, Math.ceil(longest * 7.2 + 22)));
}

export function GlassSegmented({
  items,
  style,
  minTabWidth = 72,
  ...rest
}: SegmentedControlProps & { minTabWidth?: number }) {
  const textLabels = items.map((item) => (typeof item.label === "string" ? item.label : ""));
  const tabWidth = tabWidthFor(textLabels, minTabWidth);
  const merged = { "--lg-tab-width": `${tabWidth}px`, ...style } as CSSProperties;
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
  const tabWidth = tabWidthFor(texts, minTabWidth, 132);
  const merged = { "--lg-tab-width": `${tabWidth}px`, ...style } as CSSProperties;
  return <TabBar items={items} style={merged} {...tabProps} />;
}

export function buttonIcon(node: ReactNode) {
  return node;
}
