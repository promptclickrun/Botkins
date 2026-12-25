// Which parts a face has where: its color layers shrunk to a few pixels on the phone and read back.
// The same path serves the built-in characters, downloaded ones and generated ones.
import { Asset } from "expo-asset";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import type { FaceImage, FaceLayers } from "@/data/downloadedFaces";
import { type Mask, pngAlpha } from "@/data/pngAlpha";

const SIZE = 64;
const kept = new Map<string, Promise<(Mask | null)[]>>();

async function read(source: FaceImage | null): Promise<Mask | null> {
  if (source == null) return null;
  const uri = typeof source === "number" ? (await Asset.fromModule(source).downloadAsync()).localUri! : source.uri;
  const small = await ImageManipulator.manipulate(uri).resize({ width: SIZE, height: SIZE }).renderAsync();
  const saved = await small.saveAsync({ format: SaveFormat.PNG, base64: true });
  return pngAlpha(Uint8Array.from(atob(saved.base64!), (char) => char.charCodeAt(0)));
}

/** The shell, accent and faceplate masks of a head. Read once per head; a failed read is tried again. */
export function partMasks(head: string, layers: FaceLayers) {
  let masks = kept.get(head);
  if (!masks) {
    masks = Promise.all([layers.shell, layers.accent, layers.paper].map(read));
    masks.catch(() => kept.delete(head));
    kept.set(head, masks);
  }
  return masks;
}
