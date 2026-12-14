// Pure coordinate mapping and relay-aware frame pacing helpers for the mobile device simulator viewer.
import { normalizedImagePoint } from "../../../../desktop/src/shared/simulatorInput";

export function touchToNormalized(
  locationX: number,
  locationY: number,
  box: { width: number; height: number },
  frameSize: { width: number; height: number },
  captured = false,
): { x: number; y: number } | null {
  return normalizedImagePoint(locationX, locationY, { ...box, left: 0, top: 0 }, frameSize.width, frameSize.height, captured);
}

export function simulatorFeedPlan(route: string | undefined) {
  if (route === "relay") {
    return { maxWidth: 420, quality: 58, gapMs: 1100 };
  }
  return { maxWidth: 640, quality: 72, gapMs: 450 };
}
