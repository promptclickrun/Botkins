// Pure coordinate mapping and relay-aware frame pacing helpers for the mobile device simulator viewer.
import { fitPicture } from "../remote/gestures";

export function touchToNormalized(
  locationX: number,
  locationY: number,
  box: { width: number; height: number },
  frameSize: { width: number; height: number },
): { x: number; y: number } | null {
  if (!box.width || !box.height || !frameSize.width || !frameSize.height) return null;
  const fit = fitPicture(box, frameSize);
  if (!fit.imageWidth || !fit.imageHeight) return null;
  const x = (locationX - fit.left) / fit.imageWidth;
  const y = (locationY - fit.top) / fit.imageHeight;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) };
}

export function simulatorFeedPlan(route: string | undefined) {
  if (route === "relay") {
    return { maxWidth: 420, quality: 58, gapMs: 1100 };
  }
  return { maxWidth: 640, quality: 72, gapMs: 450 };
}
