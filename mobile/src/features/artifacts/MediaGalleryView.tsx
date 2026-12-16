// Fullscreen swipeable media gallery modal for photos and videos sent in a chat message.
import { Image } from "expo-image";
import { router, useLocalSearchParams } from "expo-router";
import { CircleAlert, Download, Film, Image as ImageIcon, ImageDown, Play, Share, X } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, FlatList, type NativeScrollEvent, type NativeSyntheticEvent, ScrollView, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import type { Artifact } from "@/link/types";
import { shareLocalFile } from "@/state/files";
import { showToast } from "@/state/store";
import { EmptyState, radius, shouldDismissSheetDown, space, T, Tap } from "@/ui";
import { cachedUri, download, readMediaGallery, saveToPhotos, stopDownload, useDownload, useMessageAttachments, useThumbnail } from "./data";
import { artifactKey } from "../../../../desktop/src/shared/artifactVersion";
import { isBig, previewKind, sizeWords } from "./logic";
import { NativeVideo } from "./NativeVideo";
import { useGifMotion } from "../chat/GifMedia";

const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

function fetchFile(artifact: Artifact): Promise<string | undefined> {
  if (!isBig(artifact) || cachedUri(artifact)) return download(artifact);
  return new Promise((resolve, reject) =>
    Alert.alert("Download " + sizeWords(artifact.size) + "?", undefined, [
      { text: "Cancel", style: "cancel", onPress: () => resolve(undefined) },
      { text: "Download", onPress: () => download(artifact).then(resolve, reject) },
    ]),
  );
}

function VideoSlide({ artifact, uri, width, height, active }: { artifact: Artifact; uri: string; width: number; height: number; active: boolean }) {
  const poster = useThumbnail(artifact, 512);
  const [failed, setFailed] = useState("");

  if (!active) {
    return (
      <View style={{ width, height, alignItems: "center", justifyContent: "center", backgroundColor: "#000" }}>
        {poster ? <Image source={{ uri: poster }} style={{ width, height }} contentFit="contain" accessibilityIgnoresInvertColors /> : <Film size={36} color="rgba(255,255,255,0.5)" />}
        <View
          style={{
            position: "absolute",
            width: 56,
            height: 56,
            borderRadius: 28,
            backgroundColor: "rgba(0,0,0,0.6)",
            borderWidth: 1,
            borderColor: "rgba(255,255,255,0.3)",
            alignItems: "center",
            justifyContent: "center",
            paddingLeft: 3,
          }}
        >
          <Play size={24} color="#fff" fill="#fff" />
        </View>
      </View>
    );
  }

  if (failed) {
    return (
      <View style={{ width, height, justifyContent: "center", paddingHorizontal: space.xl, backgroundColor: "#000" }}>
        <EmptyState icon={CircleAlert} title="Couldn't play video" text={failed} action="Open / Share" onAction={() => void shareLocalFile(uri)} />
      </View>
    );
  }

  return (
    <NativeVideo
      id={artifact.id}
      uri={uri}
      name={artifact.name}
      active={active}
      autoPlay
      inline={false}
      contentFit="contain"
      backgroundColor="#000"
      style={{ width, height }}
      onError={(msg) => setFailed(msg)}
    />
  );
}

function GallerySlide({ artifact, width, height, active, onZoom }: { artifact: Artifact; width: number; height: number; active: boolean; onZoom: (zoomed: boolean) => void }) {
  const kind = previewKind(artifact);
  const state = useDownload(artifact);
  const thumb = useThumbnail(artifact, 512);
  const big = isBig(artifact);
  const [asked, setAsked] = useState(!big);
  const [tries, setTries] = useState(0);
  const wanted = active && (asked || !!state?.uri);
  const { play } = useGifMotion(active);
  const [zoomed, setZoomed] = useState(false);
  useEffect(() => {
    if (active) onZoom(zoomed && !!state?.uri && !state.error);
  }, [active, zoomed, state?.uri, state?.error, onZoom]);

  useEffect(() => {
    if (wanted) download(artifact).catch(() => {});
  }, [wanted, artifact, tries]);

  if (big && !asked && !state?.uri) {
    return (
      <View style={{ width, height, justifyContent: "center", alignItems: "center", paddingHorizontal: space.xl }}>
        {thumb && <Image source={{ uri: thumb }} style={{ width: width - 48, height: 220, borderRadius: radius.md, opacity: 0.55, marginBottom: space.lg }} contentFit="contain" accessibilityIgnoresInvertColors />}
        <EmptyState icon={Download} title={sizeWords(artifact.size) || artifact.name} action="Download" onAction={() => setAsked(true)} />
      </View>
    );
  }

  if (state?.error) {
    return (
      <View style={{ width, height, justifyContent: "center", paddingHorizontal: space.xl }}>
        <EmptyState icon={CircleAlert} title="Couldn't load media" text={state.error} action="Try again" onAction={() => setTries((n) => n + 1)} />
      </View>
    );
  }

  if (!state?.uri) {
    const percent = Math.round((state?.progress ?? 0) * 100);
    return (
      <View style={{ width, height, alignItems: "center", justifyContent: "center", gap: space.md, paddingHorizontal: space.xl }}>
        {thumb && <Image source={{ uri: thumb }} style={{ width, height: height * 0.72, opacity: 0.72 }} contentFit="contain" accessibilityIgnoresInvertColors />}
        <View style={{ width: "55%", height: 4, borderRadius: 2, backgroundColor: "rgba(255,255,255,0.2)", overflow: "hidden" }}>
          <View style={{ width: `${Math.max(8, percent)}%`, height: 4, backgroundColor: "#fff" }} />
        </View>
        <T variant="caption" style={{ color: "rgba(255,255,255,0.72)" }}>
          {percent > 0 ? `Downloading ${percent}%` : "Loading…"}
        </T>
      </View>
    );
  }

  if (kind === "video") {
    return <VideoSlide artifact={artifact} uri={state.uri} width={width} height={height} active={active} />;
  }

  return (
    <ScrollView
      style={{ width, height }}
      maximumZoomScale={6}
      minimumZoomScale={1}
      onScroll={({ nativeEvent }) => setZoomed((nativeEvent.zoomScale ?? 1) > 1)}
      scrollEventThrottle={32}
      centerContent
      bouncesZoom
      showsHorizontalScrollIndicator={false}
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{ width, height, alignItems: "center", justifyContent: "center" }}
    >
      <Image key={String(play)} autoplay={play} source={{ uri: state.uri }} style={{ width, height }} contentFit="contain" accessible accessibilityLabel={artifact.name} accessibilityIgnoresInvertColors />
    </ScrollView>
  );
}

function StripThumb({ artifact, active, onPress }: { artifact: Artifact; active: boolean; onPress: () => void }) {
  const thumb = useThumbnail(artifact);
  const isVideo = previewKind(artifact) === "video";
  return (
    <Tap onPress={onPress} feel="select" accessibilityRole="button" accessibilityLabel={artifact.name} accessibilityState={{ selected: active }}>
      <View
        style={{
          width: 48,
          height: 48,
          borderRadius: 8,
          overflow: "hidden",
          borderWidth: 2,
          borderColor: active ? "#fff" : "transparent",
          opacity: active ? 1 : 0.58,
          backgroundColor: "rgba(255,255,255,0.12)",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {thumb ? (
          <Image source={{ uri: thumb }} style={{ width: 48, height: 48 }} contentFit="cover" accessibilityIgnoresInvertColors />
        ) : isVideo ? (
          <Film size={18} color="rgba(255,255,255,0.75)" />
        ) : (
          <ImageIcon size={18} color="rgba(255,255,255,0.75)" />
        )}
        {isVideo && (
          <View style={{ position: "absolute", right: 3, bottom: 3, width: 16, height: 16, borderRadius: 8, backgroundColor: "rgba(0,0,0,0.68)", alignItems: "center", justifyContent: "center" }}>
            <Play size={9} color="#fff" fill="#fff" />
          </View>
        )}
      </View>
    </Tap>
  );
}

export default function MediaGalleryView() {
  const { key = "" } = useLocalSearchParams<{ key: string }>();
  const session = readMediaGallery(key);
  // The session fixes the order. Keep the contents current through the chat's batched resolver.
  const currentPaths = useMessageAttachments(session?.items[0]?.chatId ?? "", session?.items, true);
  const items = useMemo(() => session?.items.map((item) => currentPaths[item.path] ?? item) ?? [], [session, currentPaths]);
  const startIndex = session?.index ?? 0;
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const listRef = useRef<FlatList<Artifact>>(null);
  const [index, setIndex] = useState(startIndex);
  const [busy, setBusy] = useState<"save" | "share" | null>(null);
  const reduceMotion = !!useReducedMotion();
  const dragY = useSharedValue(0);
  const [zoomed, setZoomed] = useState(false);
  const closeGallery = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace("/artifacts");
  }, []);
  const dismissPan = usePanGesture({
    enabled: !zoomed,
    maxPointers: 1,
    activeOffsetY: 16,
    failOffsetY: -10,
    failOffsetX: [-16, 16],
    onUpdate: (event) => {
      "worklet";
      dragY.value = Math.max(0, event.translationY);
    },
    onDeactivate: (event) => {
      "worklet";
      if (!event.canceled && shouldDismissSheetDown(event.translationY, event.velocityY)) {
        scheduleOnRN(closeGallery);
      } else {
        dragY.value = reduceMotion
          ? withTiming(0, { duration: 120 })
          : withSpring(0, { damping: 24, stiffness: 320, mass: 0.7 });
      }
    },
    onFinalize: (event) => {
      "worklet";
      if (event.canceled) dragY.value = withTiming(0, { duration: 120 });
    },
  });
  const dismissStyle = useAnimatedStyle(() => {
    const fade = Math.max(0.25, 1 - dragY.value / Math.max(240, height * 0.6));
    if (reduceMotion) return { opacity: fade, transform: [{ translateY: 0 }] };
    return { opacity: fade, transform: [{ translateY: dragY.value }] };
  }, [height, reduceMotion]);

  const visibleItems = useRef(items);
  useEffect(() => { visibleItems.current = items; }, [items]);
  useEffect(() => () => {
    for (const item of visibleItems.current) stopDownload(item);
  }, [key]);

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (!width) return;
      const next = Math.round(event.nativeEvent.contentOffset.x / width);
      setIndex(Math.max(0, Math.min(next, Math.max(0, items.length - 1))));
    },
    [width, items.length],
  );

  const jumpTo = useCallback(
    (target: number) => {
      const clamped = Math.max(0, Math.min(target, items.length - 1));
      setIndex(clamped);
      listRef.current?.scrollToIndex({ index: clamped, animated: true });
    },
    [items.length],
  );

  const current = items[index];
  if (!current) {
    return (
      <View onAccessibilityEscape={closeGallery} style={{ flex: 1, backgroundColor: "#000", justifyContent: "center", alignItems: "center" }}>
        <EmptyState icon={CircleAlert} title="Gallery unavailable" action="Close" onAction={closeGallery} />
      </View>
    );
  }

  const topBarHeight = insets.top + 56;
  const bottomBarHeight = insets.bottom + (items.length > 1 ? 124 : 72);
  const stageHeight = Math.max(240, height - topBarHeight - bottomBarHeight);
  const size = sizeWords(current.size);

  async function handleSave() {
    if (busy || !current) return;
    setBusy("save");
    try {
      const uri = await fetchFile(current);
      if (!uri) return;
      await saveToPhotos(uri);
      showToast("Saved to Photos", "success");
    } catch (error) {
      showToast(errorText(error, "Couldn't save that to Photos."), "error");
    } finally {
      setBusy(null);
    }
  }

  async function handleShare() {
    if (busy || !current) return;
    setBusy("share");
    try {
      const uri = await fetchFile(current);
      if (uri) await shareLocalFile(uri);
    } catch (error) {
      showToast(errorText(error, "Couldn't share that file."), "error");
    } finally {
      setBusy(null);
    }
  }

  return (
    <GestureDetector gesture={dismissPan}>
    <Animated.View
      onAccessibilityEscape={() => {
        closeGallery();
        return true;
      }}
      style={[{ flex: 1, backgroundColor: "#000" }, dismissStyle]}
    >
      <View
        style={{
          paddingTop: insets.top + 8,
          paddingBottom: 10,
          paddingLeft: insets.left + space.md,
          paddingRight: insets.right + space.md,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
        }}
      >
        <Tap
          onPress={closeGallery}
          feel="select"
          accessibilityRole="button"
          accessibilityLabel="Close gallery"
          style={{
            width: 38,
            height: 38,
            borderRadius: 19,
            backgroundColor: "rgba(255,255,255,0.14)",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <X size={20} color="#fff" strokeWidth={2.2} />
        </Tap>

        <View style={{ flex: 1, alignItems: "center", minWidth: 0 }}>
          {items.length > 1 && (
            <T variant="caption" weight="700" style={{ color: "rgba(255,255,255,0.85)", fontVariant: ["tabular-nums"] }}>
              {`${index + 1} / ${items.length}`}
            </T>
          )}
          <T variant="footnote" weight="600" numberOfLines={1} style={{ color: "#fff" }}>
            {current.name}
          </T>
          {!!size && (
            <T variant="caption" style={{ color: "rgba(255,255,255,0.6)" }}>
              {size}
            </T>
          )}
        </View>

        <View style={{ width: 38 }} />
      </View>

      <View style={{ flex: 1, justifyContent: "center" }}>
        <FlatList
          ref={listRef}
          data={items}
          horizontal
          pagingEnabled
          showsHorizontalScrollIndicator={false}
          initialScrollIndex={startIndex}
          windowSize={3}
          maxToRenderPerBatch={2}
          keyExtractor={(item, idx) => artifactKey(item) + ":" + idx}
          getItemLayout={(_, i) => ({ length: width, offset: width * i, index: i })}
          onMomentumScrollEnd={onScroll}
          onScrollEndDrag={onScroll}
          renderItem={({ item, index: slideIndex }) => (
            <GallerySlide artifact={item} width={width} height={stageHeight} active={slideIndex === index} onZoom={setZoomed} />
          )}
        />
      </View>

      <View
        style={{
          paddingTop: 10,
          paddingBottom: Math.max(insets.bottom, 14) + 6,
          paddingLeft: insets.left + space.lg,
          paddingRight: insets.right + space.lg,
          gap: 12,
          backgroundColor: "rgba(18,20,26,0.72)",
        }}
      >
        {items.length > 1 && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingHorizontal: 4 }}>
            {items.map((item, idx) => (
              <StripThumb key={item.id + ":" + idx} artifact={item} active={idx === index} onPress={() => jumpTo(idx)} />
            ))}
          </ScrollView>
        )}

        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.md }}>
          <Tap
            onPress={() => void handleSave()}
            disabled={busy !== null}
            feel="select"
            accessibilityRole="button"
            accessibilityLabel="Save to Photos"
            style={{
              flex: 1,
              height: 44,
              borderRadius: radius.pill,
              backgroundColor: "rgba(255,255,255,0.16)",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              opacity: busy === "save" ? 0.55 : 1,
            }}
          >
            <ImageDown size={18} color="#fff" strokeWidth={2.1} />
            <T variant="subhead" weight="600" style={{ color: "#fff" }}>
              {busy === "save" ? "Saving…" : "Save"}
            </T>
          </Tap>

          <Tap
            onPress={() => void handleShare()}
            disabled={busy !== null}
            feel="select"
            accessibilityRole="button"
            accessibilityLabel="Share"
            style={{
              flex: 1,
              height: 44,
              borderRadius: radius.pill,
              backgroundColor: "rgba(255,255,255,0.16)",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              opacity: busy === "share" ? 0.55 : 1,
            }}
          >
            <Share size={18} color="#fff" strokeWidth={2.1} />
            <T variant="subhead" weight="600" style={{ color: "#fff" }}>
              {busy === "share" ? "Preparing…" : "Share"}
            </T>
          </Tap>
        </View>
      </View>
    </Animated.View>
    </GestureDetector>
  );
}
