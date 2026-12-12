import type { FastMode } from "./types";
export * from "./shared/thinkingStops.ts";

/** Whether fast mode can be toggled (either supported on this model, or currently on so it can be turned off). */
export function fastCanChange(supportsFast: boolean, effectiveFast: FastMode): boolean {
  return supportsFast || effectiveFast !== "off";
}

/** Next fast-mode edit for one tap: toggles between `preferred` ("fast" or "ultrafast") and "off", collapsing back to null (inherit) when it matches inherited on non-global scopes. */
export function fastFlip(
  effectiveFast: FastMode,
  inherited: FastMode | undefined,
  scope: "global" | "bot" | "chat" | "routines",
  preferred: FastMode = "fast",
): FastMode | null {
  const target: FastMode = effectiveFast === "off" ? preferred : "off";
  if (scope !== "global") {
    const base = inherited ?? "off";
    if (target === base) return null;
  }
  return target;
}
