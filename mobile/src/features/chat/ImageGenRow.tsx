// A picture a bot made, as its own row of the open chat's list ("image-gen-v1"; the desktop app's
// src/ImageGenItem.tsx draws the same thing). A box at the picture's own shape: while it is made, the
// loading grid moves in it with the prompt and the provider's progress under it; then the picture
// takes the grid's place with a short fade, in the same box; or a failure takes its place in plain
// words, with Try again where it makes sense. Several pictures sit in a grid. A picture opens in the
// app's picture viewer (Save to Photos, Share), and its prompt is its description. With Reduce
// Motion nothing moves. The box's size is known from the row and the list's width before anything
// loads, so the row never changes height when the picture arrives. Rules: imageGen.ts (shared).
import { Image } from "expo-image";
import { type Href, router } from "expo-router";
import { ImageOff, RotateCcw, Settings2 } from "lucide-react-native";
import { memo, useState } from "react";
import { View } from "react-native";
import { api, attempt } from "@/state/link";
import { LoadingGrid, radius, space, T, Tap, useMotion, useTheme } from "@/ui";
import type { Artifact } from "@/link/types";
import { openMediaGallery, useInlinePicture, useMessageLinks } from "../artifacts/data";
import { useFeedWidth } from "./feedLook";
import { imageGenLayout, imageGenView } from "./imageGen";
import { type ImageItem, jobOf } from "./imageRow";

const MAX = 420;
const GAP = 6;

function Tile({ artifact, alt, width, height, fade, onOpen }: { artifact: Artifact | undefined; alt: string; width: number; height: number; fade: number; onOpen: () => void }) {
  const { colors } = useTheme();
  const picture = useInlinePicture(artifact ?? NO_ARTIFACT);
  return (
    <Tap onPress={onOpen} disabled={!artifact} feel="select" sink={0.99} accessibilityRole="imagebutton" accessibilityLabel={"Open picture: " + alt} style={{ width, height, borderRadius: radius.sm, overflow: "hidden", backgroundColor: "transparent" }}>
      {artifact && picture.uri ? (
        <Image source={{ uri: picture.uri }} style={{ width, height }} contentFit="cover" transition={fade} accessibilityIgnoresInvertColors accessibilityLabel={alt} />
      ) : (
        <View style={{ width, height, backgroundColor: colors.sunken }} />
      )}
    </Tap>
  );
}
const NO_ARTIFACT = { id: "", botId: "", kind: "file", name: "", path: "", mime: "", size: 0, time: 0, source: "media" } as unknown as Artifact;

export const ImageGenRow = memo(function ImageGenRow({ item, inView }: { item: ImageItem; inView: boolean }) {
  const { colors } = useTheme();
  const moving = useMotion();
  const view = imageGenView(jobOf(item), { runWorking: item.runWorking, runEnding: item.runEnding, reducedMotion: !moving });
  const feed = useFeedWidth();
  const layout = imageGenLayout(view, Math.min(MAX, feed > 0 ? feed : 320), { gap: GAP, maxHeight: MAX });
  // The pictures are the chat's artifacts, found the way a reply's MEDIA: pictures are.
  const media = useMessageLinks(item.chatId, view.images.map((image) => "MEDIA: " + image.path).join("\n"), view.state === "done").media;
  const [retrying, setRetrying] = useState(false);
  const retry = () => {
    setRetrying(true);
    void attempt(api["images.retry"](item.chatId, item.runId, item.id)).finally(() => setRetrying(false));
  };
  const box = { width: layout.width, height: layout.height, borderRadius: radius.md, overflow: "hidden" as const, backgroundColor: colors.sunken };
  return (
    <View style={{ marginBottom: space.xs }}>
      <View style={box} accessible={view.state !== "done"} accessibilityRole={view.state === "done" ? undefined : "image"} accessibilityLabel={view.state === "done" ? undefined : view.label} accessibilityState={{ busy: view.state === "working" }}>
        {view.state !== "failed" && (
          // The grid sits under the box until the pictures draw over it.
          <View pointerEvents="none" style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center" }}>
            {view.state === "working" && inView && <LoadingGrid delay={0} cellSize={layout.height < 140 ? 11 : 15} label="Making the image" />}
          </View>
        )}
        {view.state === "working" && view.tiles > 1 && (
          <View pointerEvents="none" style={{ flexDirection: "row", flexWrap: "wrap", gap: GAP, opacity: 0.5 }}>
            {Array.from({ length: view.tiles }, (_, index) => (
              <View key={index} style={{ width: layout.tileWidth, height: layout.tileHeight, borderRadius: radius.sm, backgroundColor: colors.line }} />
            ))}
          </View>
        )}
        {view.state === "done" && (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: GAP }}>
            {view.images.map((image, index) => (
              <Tile key={image.path} artifact={media[index]} alt={view.caption} width={layout.tileWidth} height={layout.tileHeight} fade={moving ? 240 : 0} onOpen={() => media.length && openMediaGallery(media, Math.min(index, media.length - 1))} />
            ))}
          </View>
        )}
        {view.state === "failed" && (
          <View accessibilityRole="alert" style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.xs, padding: space.md }}>
            <ImageOff size={22} color={colors.muted} strokeWidth={2} />
            <T variant="subhead" weight="600" color="ink2" style={{ textAlign: "center" }}>
              {view.title}
            </T>
            {view.detail ? (
              <T variant="footnote" color="muted" numberOfLines={3} style={{ textAlign: "center" }}>
                {view.detail}
              </T>
            ) : null}
            <View style={{ flexDirection: "row", gap: space.sm, marginTop: space.xs }}>
              {view.retry && (
                <Tap onPress={retry} disabled={retrying} feel="tap" accessibilityRole="button" accessibilityLabel="Try again" hitSlop={8} style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 32, paddingHorizontal: space.md, borderRadius: radius.pill, backgroundColor: colors.surface }}>
                  <RotateCcw size={13} color={colors.ink} strokeWidth={2.2} />
                  <T variant="footnote" weight="600">
                    Try again
                  </T>
                </Tap>
              )}
              {view.settings && (
                <Tap onPress={() => router.push("/settings/images" as Href)} feel="tap" accessibilityRole="button" accessibilityLabel="Image settings" hitSlop={8} style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 32, paddingHorizontal: space.md, borderRadius: radius.pill, backgroundColor: colors.surface }}>
                  <Settings2 size={13} color={colors.ink} strokeWidth={2.2} />
                  <T variant="footnote" weight="600">
                    Image settings
                  </T>
                </Tap>
              )}
            </View>
          </View>
        )}
      </View>
      <View style={{ marginTop: 6, gap: 4, maxWidth: layout.width || undefined }}>
        <T variant="footnote" color="muted" numberOfLines={2}>
          {view.caption}
        </T>
        {view.state === "working" && (
          <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <T variant="footnote" color="ink2">
              {view.progress ?? "Making the image"}
            </T>
            {view.percent !== undefined && (
              <View style={{ width: 72, height: 3, borderRadius: 2, backgroundColor: colors.line, overflow: "hidden" }}>
                <View style={{ width: Math.round(view.percent * 72), height: 3, backgroundColor: colors.accent }} />
              </View>
            )}
          </View>
        )}
      </View>
    </View>
  );
});
