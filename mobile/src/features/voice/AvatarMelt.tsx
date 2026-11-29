// Deform the actual face texture, including its eyes and custom colors. Each clipped
// strip shears between two samples of the same wave, so its edges join its neighbors.
import { Image, type ImageRef } from "expo-image";
import { useEffect, useMemo, useState } from "react";
import { Animated, PixelRatio, View } from "react-native";
import { lookOf, resolveLook } from "@/data/botLook";
import { useFaces, type FaceImage } from "@/data/downloadedFaces";
import type { Bot } from "@/link/types";
import { StillBotkin, type BotkinTexture } from "@/ui/BotAvatar";
import { type Flight, meltCenter, meltStrip } from "./meltGeometry";

const STRIPS = 24;
const samples = Array.from({ length: 49 }, (_, index) => index / 48);

/** Decode the selected head once. Every strip can then draw it on its very first frame. */
export function useMeltTexture(bot: Bot, enabled: boolean) {
  const installed = useFaces();
  const look = useMemo(() => resolveLook(lookOf(bot)), [bot.id, bot.look, installed]);
  const [texture, setTexture] = useState<BotkinTexture | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    const decoded = new Map<FaceImage, ImageRef>();
    const sources = look.custom ? Object.values(look.custom.layers) : [look.image];
    void Promise.all([...new Set(sources)].map(async source => {
      if (!source) return;
      const image = await Image.loadAsync(source, { maxWidth: 512, maxHeight: 512 });
      if (disposed) image.release();
      else decoded.set(source, image);
    })).then(() => {
      if (!disposed) setTexture({ look, decoded });
    }, () => {}); // A missing asset can still use the normal avatar's fade.
    return () => {
      disposed = true;
      for (const image of decoded.values()) image.release();
      decoded.clear();
    };
  }, [look, enabled]);
  return enabled && texture?.look === look && texture.decoded.size ? texture : null;
}

export function AvatarMelt({ texture, flight, progress }: { texture: BotkinTexture; flight: Flight; progress: Animated.Value }) {
  const size = flight.dock.size;
  const width = size / STRIPS;
  const { whole, strips } = useMemo(() => {
    const interpolate = (values: number[]) => progress.interpolate({ inputRange: samples, outputRange: values });
    const centers = samples.map(t => meltCenter(flight, t));
    const whole = [
      { translateX: interpolate(centers.map(center => center.x - size / 2)) },
      { translateY: interpolate(centers.map(center => center.y - size / 2)) },
      { scaleX: interpolate(centers.map(center => center.scaleX)) },
      { scaleY: interpolate(centers.map(center => center.scaleY)) },
    ];
    const strips = Array.from({ length: STRIPS }, (_, index) => {
      const frames = samples.map(t => meltStrip(flight, t, index, STRIPS));
      return [
        { translateY: interpolate(frames.map(frame => frame.offset)) },
        { skewY: progress.interpolate({ inputRange: samples, outputRange: frames.map(frame => Math.atan(frame.shear) + "rad") }) },
      ];
    });
    return { whole, strips };
  }, [flight, progress, size]);
  // A physical pixel of bleed covers antialiasing at shared edges.
  const bleed = 1 / PixelRatio.get();
  const artwork = <StillBotkin texture={texture} size={size} />;
  return (
    <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={{ position: "absolute", left: 0, top: 0, width: size, height: size, transform: whole }}>
      {strips.map((transform, index) => {
        const left = index * width - bleed;
        return (
          <Animated.View key={index} renderToHardwareTextureAndroid shouldRasterizeIOS
            style={{ position: "absolute", top: 0, left, width: width + 2 * bleed, height: size, overflow: "hidden", transform }}>
            <View style={{ position: "absolute", left: -left, top: 0 }}>{artwork}</View>
          </Animated.View>
        );
      })}
    </Animated.View>
  );
}
