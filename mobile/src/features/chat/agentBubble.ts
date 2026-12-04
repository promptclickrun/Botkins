// Pure helpers for agent message bubble colors and auto-contrast ink.
// No React Native imports here, so unit tests can load this directly.
import { contrast } from "@/ui/themes";

export type BubbleSwatch = { name: string; hex: string };

export const AGENT_BUBBLE_SWATCHES: BubbleSwatch[] = [
  { name: "Slate", hex: "#475569" },
  { name: "Cobalt", hex: "#2563eb" },
  { name: "Teal", hex: "#0d9488" },
  { name: "Forest", hex: "#15803d" },
  { name: "Amber", hex: "#b45309" },
  { name: "Coral", hex: "#dc2626" },
  { name: "Rose", hex: "#be185d" },
  { name: "Plum", hex: "#7c3aed" },
];

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export function isValidHexColor(value: unknown): value is string {
  return typeof value === "string" && HEX_COLOR.test(value.trim());
}

export function normalizeAgentBubbleColor(value: unknown): string {
  if (typeof value !== "string") return "theme";
  const trimmed = value.trim();
  if (trimmed === "theme") return "theme";
  return HEX_COLOR.test(trimmed) ? trimmed.toLowerCase() : "theme";
}

export function swatchNameFor(hex?: string | null): string | undefined {
  if (!hex || !isValidHexColor(hex)) return undefined;
  const lower = hex.trim().toLowerCase();
  return AGENT_BUBBLE_SWATCHES.find((swatch) => swatch.hex.toLowerCase() === lower)?.name;
}

export function bubbleLabelFor(hex?: string | null): string {
  if (!hex || !isValidHexColor(hex)) return "Default";
  return swatchNameFor(hex) ?? hex.trim().toUpperCase();
}

/** Picks whichever of white or dark charcoal has higher WCAG contrast on the given #rrggbb color. */
export function contrastInk(hex: string): "#FFFFFF" | "#111827" {
  return contrast("#FFFFFF", hex) >= contrast("#111827", hex) ? "#FFFFFF" : "#111827";
}

const BLOCK_MARKDOWN = /\n\s*\n|^\s{0,3}(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>|```|~~~|\||[-*_]{3,}\s*$)/m;

/**
 * Whether a reply can shrink its bubble to the text. Yoga sizes a content-sized parent from its
 * children's measured width, so lists, tables and code (flex: 1 columns, measured widths) collapse
 * and spill out of a shrink-to-fit bubble. Those replies get a definite width instead.
 */
export function bubbleFitsContent(text: string, hasMedia = false): boolean {
  if (hasMedia) return false;
  return !BLOCK_MARKDOWN.test(text.trim());
}

export type ResolvedAgentBubble = {
  backgroundColor: string;
  textColor: string;
  isCustom: boolean;
};

/** Resolves the effective bubble fill and text color for an agent reply. */
export function resolveAgentBubble(
  botColor: string | undefined | null,
  defaultColor: string,
  surface: string,
  ink: string,
): ResolvedAgentBubble {
  const effective = isValidHexColor(botColor)
    ? botColor.trim().toLowerCase()
    : isValidHexColor(defaultColor)
      ? defaultColor.trim().toLowerCase()
      : null;
  if (!effective) return { backgroundColor: surface, textColor: ink, isCustom: false };
  return { backgroundColor: effective, textColor: contrastInk(effective), isCustom: true };
}
