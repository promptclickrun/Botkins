// The window a Face screen lays out for: the size, safe area, rail and fold as one coherent sample
// (settle in geometry.ts). Everything that arranges a screen reads this, so two parts of it can't
// answer for two different postures.
import { useMemo, useState } from "react";
import type { WindowBox } from "@/ui/duoLayout";
import { useShape } from "@/ui/useShape";
import { settle } from "./geometry";

export type FaceWindow = WindowBox & { shape: ReturnType<typeof useShape> };

export function useFaceWindow(): FaceWindow {
  const shape = useShape();
  const next = useMemo((): FaceWindow => ({ ...shape.viewport, shape }), [shape]);
  const [held, setHeld] = useState(next);
  const box = settle(held, next);
  if (box !== held) setHeld(box);
  return box;
}
