import { useSyncExternalStore } from "react";
import type { FaceManifest } from "../desktop/link/face-market.mjs";

export type InstalledFace = {
  generated?: boolean;
  id: string;
  name: string;
  source: string;
  shell: string;
  own: FaceManifest["colors"]["own"];
  geometry: FaceManifest["geometry"];
  ink: string;
};
let faces = new Map<string, InstalledFace>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const getFaces = () => faces;
export const useFaces = () => useSyncExternalStore(subscribe, getFaces);
export function setFaces(rows: InstalledFace[]) {
  const keep = [...faces.values()].filter(face => face.generated);
  faces = new Map([...keep, ...rows].map((row) => [row.id, row]));
  for (const listener of listeners) listener();
}

export function addGeneratedFace(face: InstalledFace) {
  faces = new Map(faces).set(face.id, face);
  for (const listener of listeners) listener();
}
