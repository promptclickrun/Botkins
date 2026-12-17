// The renderer can read this inventory synchronously, including when the computer is offline.
import { useSyncExternalStore } from "react";
import type { BotkinHead, BotkinLayers } from "./botkins.generated";

export type FaceImage = number | { uri: string };
export type FaceLayers = { [K in keyof BotkinLayers]: FaceImage | null };
export type InstalledFace = { head: BotkinHead; image: FaceImage; layers: FaceLayers; generated?: boolean };
let faces = new Map<string, InstalledFace>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const getFaces = () => faces;
export const watchFaces = subscribe;
export const useFaces = () => useSyncExternalStore(subscribe, getFaces);
export function setFaces(rows: InstalledFace[]) {
  faces = new Map(rows.map((row) => [row.head.id, row]));
  for (const listener of listeners) listener();
}
