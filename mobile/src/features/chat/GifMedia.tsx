import { Image } from "expo-image";
import { Pause, Play } from "lucide-react-native";
import { createContext, useContext, useEffect, useState } from "react";
import { Pressable, View } from "react-native";
import { useAppActive } from "@/state/useAppActive";
import { usePrefs } from "@/state/prefs";
import { useOnShow } from "@/ui";
import { useModalCovered } from "@/ui/cover";
import { useReducedMotion } from "@/ui/liquid-glass/useReducedMotion";

export const MediaInView = createContext(true);

export function LocalGif({ uri, size, corner }: { uri: string; size: number; corner: number }) {
  const { play } = useGifMotion();
  return <Image key={String(play)} autoplay={play} source={{ uri }} contentFit="cover" style={{ width: size, height: size, borderRadius: corner }} />;
}

export function useGifMotion(active = true, identity?: string) {
  // Playing is drawing, so it rests under a sheet or a modal too.
  const shown = useOnShow(active, true);
  const covered = useModalCovered(active);
  const inView = useContext(MediaInView);
  const visible = useAppActive(active && shown && !covered && inView);
  const reduced = useReducedMotion();
  const animations = usePrefs((prefs) => prefs.avatarAnimations);
  const [requested, request] = useState<boolean>();
  useEffect(() => request(undefined), [identity, reduced, animations]);
  const play = visible && (requested ?? (animations && !reduced));
  return { visible, play, toggle: () => request(!play) };
}

export function GifControl({ play, toggle }: { play: boolean; toggle: () => void }) {
  const Icon = play ? Pause : Play;
  return <Pressable accessibilityRole="button" accessibilityLabel={play ? "Pause GIF" : "Play GIF"} onPress={toggle}
    style={{ position: "absolute", left: 4, bottom: 4, width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
    <View style={{ padding: 8, backgroundColor: "rgba(0,0,0,0.75)", borderRadius: 18 }}><Icon size={16} color="white" /></View>
  </Pressable>;
}
