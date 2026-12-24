// A bot's face and colors for the car. CarPlay draws pictures, not views, so the native half
// (plugins/carplay/CarFace.swift) puts the same layers and eyes together that BotAvatar.tsx draws.
import { Image } from "react-native";
import type { FaceImage } from "@/data/downloadedFaces";
import { colorOf, lookOf, resolveLook } from "@/data/botLook";
import type { Bot } from "@/link/types";
import { faceColors, mix } from "../../../../desktop/src/shared/face";

export type CarLook = {
  /** Bottom to top. `tint` paints the layer in one color. */
  layers: { uri: string; tint?: string }[];
  /** In the head's own 256-unit box. */
  eyes: { style: string; ink: string; left: number; right: number; y: number; tx: number; ty: number; scale: number };
  /** The background by day and by night (iOS 27). */
  day: string;
  night: string;
};

const uriOf = (image: FaceImage) => (typeof image === "number" ? Image.resolveAssetSource(image)?.uri : image.uri);

export function carLook(bot: Pick<Bot, "id" | "look">): CarLook {
  const look = lookOf(bot);
  const { head, image, custom, eyes, ink } = resolveLook(look);
  const parts: [FaceImage | null, string?][] = custom
    ? [[custom.layers.shell, custom.colors[0]], [custom.layers.accent, custom.colors[1]], [custom.layers.paper, custom.colors[2]], [custom.layers.shade], [custom.layers.rest]]
    : [[image]];
  const { fill } = faceColors(look, colorOf(bot));
  return {
    layers: parts.flatMap(([source, tint]) => {
      const uri = source == null ? undefined : uriOf(source);
      return uri ? [{ uri, ...(tint && { tint }) }] : [];
    }),
    eyes: { style: eyes, ink, left: head.left, right: head.right, y: head.y, tx: head.tx, ty: head.ty, scale: head.scale },
    day: fill,
    night: mix("#17151c", fill, 0.2),
  };
}
