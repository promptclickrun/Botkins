// The small pieces artifacts are drawn with: a type icon or a thumbnail, a row for a list,
// inline media previews, swipeable carousels for 2+ photos/videos, and chips for other files.
import { Image } from "expo-image";
import { File, FileCode, FileText, Film, Folder, Image as ImageIcon, type LucideIcon, Music, Package, Play } from "lucide-react-native";
import { useCallback, useRef, useState } from "react";
import { FlatList, type NativeScrollEvent, type NativeSyntheticEvent, View } from "react-native";
import type { Artifact } from "@/link/types";
import { useCapability } from "@/state/hooks";
import { Group, IconTile, Label, radius, Row, space, T, Tap, useTheme } from "@/ui";
import { openArtifact, openArtifactList, openMediaGallery, useArtifactList, useInlinePicture, useThumbnail } from "./data";
import { isVisualMedia, type PreviewKind, previewKind, rowLine, sizeWords } from "./logic";

export const KIND_ICON: Record<PreviewKind, LucideIcon> = {
  image: ImageIcon,
  video: Film,
  audio: Music,
  text: FileText,
  markdown: FileText,
  code: FileCode,
  pdf: FileText,
  folder: Folder,
  other: File,
};

/** A picture's or a video's thumbnail, or the type's icon on a tile. */
export function ArtifactThumb({ artifact, size = 40 }: { artifact: Artifact; size?: number }) {
  const { colors } = useTheme();
  const thumb = useThumbnail(artifact);
  const kind = previewKind(artifact);
  if (thumb)
    return <Image source={{ uri: thumb }} style={{ width: size, height: size, borderRadius: size * 0.22, backgroundColor: colors.sunken }} contentFit="cover" accessibilityIgnoresInvertColors />;
  const tone = kind === "folder" ? colors.info : kind === "image" || kind === "video" ? colors.success : kind === "audio" ? colors.warning : kind === "code" ? colors.accent : colors.ink2;
  return <IconTile icon={KIND_ICON[kind]} color={tone} size={size} />;
}

/** One artifact in a list: its picture or icon, its name, and size · when · chat. */
export function ArtifactRow({ artifact }: { artifact: Artifact }) {
  return <Row leading={<ArtifactThumb artifact={artifact} />} title={artifact.name} subtitle={rowLine(artifact)} chevron onPress={() => openArtifact(artifact)} />;
}

/** The most room inline media takes in a message, in points. */
const INLINE = { width: 420, height: 480 };

function openVisual(artifact: Artifact, gallery?: readonly Artifact[]) {
  if (gallery && gallery.length > 0) {
    const idx = gallery.findIndex((item) => item.id === artifact.id);
    openMediaGallery(gallery, idx >= 0 ? idx : 0);
  } else {
    openMediaGallery([artifact], 0);
  }
}

function VideoCard({ artifact, width, height, onPress }: { artifact: Artifact; width: number; height: number; onPress: () => void }) {
  const { colors } = useTheme();
  const poster = useThumbnail(artifact, 512);
  const size = sizeWords(artifact.size);
  return (
    <Tap onPress={onPress} feel="select" sink={0.99} accessibilityRole="button" accessibilityLabel={"Play " + artifact.name}>
      <View style={{ width, height, borderRadius: radius.md, overflow: "hidden", backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center" }}>
        {poster ? (
          <Image source={{ uri: poster }} style={{ width, height }} contentFit="cover" transition={120} accessibilityIgnoresInvertColors />
        ) : (
          <Film size={28} color={colors.muted} strokeWidth={1.8} />
        )}
        <View
          style={{
            position: "absolute",
            width: 46,
            height: 46,
            borderRadius: 23,
            backgroundColor: "rgba(0,0,0,0.58)",
            borderWidth: 1,
            borderColor: "rgba(255,255,255,0.28)",
            alignItems: "center",
            justifyContent: "center",
            paddingLeft: 2,
          }}
        >
          <Play size={20} color="#fff" fill="#fff" />
        </View>
        <View
          style={{
            position: "absolute",
            left: 8,
            right: 8,
            bottom: 8,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 10,
            paddingVertical: 4,
            borderRadius: 8,
            backgroundColor: "rgba(0,0,0,0.56)",
          }}
        >
          <T variant="caption" weight="600" numberOfLines={1} style={{ color: "#fff", flex: 1 }}>
            {artifact.name}
          </T>
          {!!size && (
            <T variant="caption" style={{ color: "rgba(255,255,255,0.8)" }}>
              {size}
            </T>
          )}
        </View>
      </View>
    </Tap>
  );
}

function CarouselSlide({ artifact, width, height, onPress }: { artifact: Artifact; width: number; height: number; onPress: () => void }) {
  const { colors } = useTheme();
  const kind = previewKind(artifact);
  const isVideo = kind === "video";
  const picture = useInlinePicture(artifact);
  const poster = useThumbnail(artifact, 512);
  const uri = isVideo ? poster : picture.uri;
  const size = sizeWords(artifact.size);

  return (
    <Tap
      onPress={onPress}
      feel="select"
      sink={0.995}
      accessibilityRole={isVideo ? "button" : "imagebutton"}
      accessibilityLabel={(isVideo ? "Play " : "Open ") + artifact.name}
    >
      <View style={{ width, height, backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
        {uri ? (
          <Image
            source={{ uri }}
            style={{ width, height }}
            contentFit={isVideo ? "cover" : "contain"}
            transition={120}
            accessibilityIgnoresInvertColors
          />
        ) : (
          <View style={{ alignItems: "center", gap: 6, paddingHorizontal: 16 }}>
            {isVideo ? <Film size={28} color={colors.muted} strokeWidth={1.8} /> : <ImageIcon size={26} color={colors.muted} strokeWidth={1.8} />}
            <T variant="caption" color="muted" numberOfLines={1}>
              {artifact.name}
            </T>
          </View>
        )}
        {isVideo && (
          <>
            <View
              style={{
                position: "absolute",
                width: 48,
                height: 48,
                borderRadius: 24,
                backgroundColor: "rgba(0,0,0,0.58)",
                borderWidth: 1,
                borderColor: "rgba(255,255,255,0.28)",
                alignItems: "center",
                justifyContent: "center",
                paddingLeft: 2,
              }}
            >
              <Play size={22} color="#fff" fill="#fff" />
            </View>
            <View
              style={{
                position: "absolute",
                left: 10,
                right: 10,
                bottom: 10,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 8,
                backgroundColor: "rgba(0,0,0,0.56)",
              }}
            >
              <T variant="caption" weight="600" numberOfLines={1} style={{ color: "#fff", flex: 1 }}>
                {artifact.name}
              </T>
              {!!size && (
                <T variant="caption" style={{ color: "rgba(255,255,255,0.8)" }}>
                  {size}
                </T>
              )}
            </View>
          </>
        )}
      </View>
    </Tap>
  );
}

/** Inline swipeable carousel for 2+ photos and/or videos in a chat message. */
export function MediaCarousel({
  items,
  allItems,
  maxWidth = INLINE.width,
  align = "flex-start",
}: {
  items: readonly Artifact[];
  allItems?: readonly Artifact[];
  maxWidth?: number;
  align?: "flex-start" | "flex-end";
}) {
  const { colors } = useTheme();
  const [room, setRoom] = useState(0);
  const [active, setActive] = useState(0);
  const listRef = useRef<FlatList<Artifact>>(null);
  const count = items.length;
  const cardWidth = Math.max(200, Math.min(room || maxWidth, maxWidth));
  const cardHeight = Math.max(200, Math.min(300, Math.round(cardWidth * 0.74)));

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (!cardWidth) return;
      const next = Math.round(event.nativeEvent.contentOffset.x / cardWidth);
      const clamped = Math.max(0, Math.min(next, count - 1));
      setActive(clamped);
    },
    [cardWidth, count],
  );

  if (!count) return null;
  const gallery = allItems && allItems.length >= count ? allItems : items;
  const dotCount = Math.min(count, 10);

  return (
    <View
      style={{ width: "100%", alignItems: align }}
      onLayout={(event) => {
        const w = Math.floor(event.nativeEvent.layout.width);
        if (w > 0 && w !== room) setRoom(w);
      }}
    >
      <View
        style={{
          width: cardWidth,
          height: cardHeight,
          borderRadius: radius.lg,
          overflow: "hidden",
          backgroundColor: colors.sunken,
        }}
      >
        <FlatList
          ref={listRef}
          data={items}
          horizontal
          pagingEnabled
          nestedScrollEnabled
          decelerationRate="fast"
          showsHorizontalScrollIndicator={false}
          keyExtractor={(item, idx) => item.id + ":" + idx}
          getItemLayout={(_, index) => ({ length: cardWidth, offset: cardWidth * index, index })}
          onMomentumScrollEnd={onScroll}
          onScrollEndDrag={onScroll}
          renderItem={({ item }) => (
            <CarouselSlide
              artifact={item}
              width={cardWidth}
              height={cardHeight}
              onPress={() => openVisual(item, gallery)}
            />
          )}
        />
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 10,
            right: 10,
            paddingHorizontal: 9,
            paddingVertical: 3,
            borderRadius: radius.pill,
            backgroundColor: "rgba(0,0,0,0.58)",
          }}
        >
          <T variant="caption" weight="600" style={{ color: "#fff", fontVariant: ["tabular-nums"] }}>
            {`${active + 1} / ${count}`}
          </T>
        </View>
      </View>
      {count > 1 && (
        <View style={{ width: cardWidth, alignItems: "center", marginTop: 8 }}>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "center",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: radius.pill,
              backgroundColor: colors.raised,
              borderWidth: 1,
              borderColor: colors.lineStrong,
            }}
          >
            {Array.from({ length: dotCount }, (_, i) => {
              const mapped = count <= dotCount ? i : Math.round((i / (dotCount - 1)) * (count - 1));
              const isCurrent = count <= dotCount ? i === active : Math.abs(mapped - active) <= Math.floor(count / dotCount / 2);
              return (
                <View
                  key={i}
                  style={{
                    width: isCurrent ? 16 : 6,
                    height: 6,
                    borderRadius: 3,
                    backgroundColor: isCurrent ? colors.accent : colors.muted,
                    opacity: isCurrent ? 1 : 0.8,
                  }}
                />
              );
            })}
          </View>
        </View>
      )}
    </View>
  );
}

/** A message's MEDIA: attachments: a swipeable carousel for 2+ visual items, inline preview for 1, chips for other files. */
export function ArtifactChips({ items, align }: { items: Artifact[]; align: "flex-start" | "flex-end" }) {
  const visual = items.filter(isVisualMedia);
  const other = items.filter((item) => !isVisualMedia(item));
  return (
    <View style={{ width: "100%", alignItems: align, gap: space.sm }}>
      {visual.length >= 2 && <MediaCarousel items={visual} maxWidth={300} align={align} />}
      {visual.length === 1 && <InlineMedia artifact={visual[0]} gallery={visual} maxWidth={280} align={align} />}
      {other.length > 0 && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: align, gap: space.sm }}>
          {other.map((artifact) => (
            <Attachment key={artifact.id} artifact={artifact} />
          ))}
        </View>
      )}
    </View>
  );
}

/**
 * A MEDIA: attachment drawn in a message, where its line was. A picture or video is shown itself,
 * as wide as the message up to a limit; a tap opens the fullscreen swipeable gallery. Anything else
 * (a sound, a file), and a picture that can't be drawn, is a chip that opens it.
 */
export function InlineMedia({
  artifact,
  gallery,
  maxWidth = INLINE.width,
  align = "flex-start",
}: {
  artifact: Artifact;
  gallery?: readonly Artifact[];
  maxWidth?: number;
  align?: "flex-start" | "flex-end";
}) {
  const { colors } = useTheme();
  const kind = previewKind(artifact);
  const picture = useInlinePicture(artifact);
  const [room, setRoom] = useState(0);
  const [ratio, setRatio] = useState(4 / 3);
  const [broken, setBroken] = useState(false);

  if (kind === "video") {
    const wide = Math.max(200, Math.min(room || maxWidth, Math.min(maxWidth, 360)));
    const height = Math.round((wide * 10) / 16);
    return (
      <View style={{ width: "100%", alignItems: align }} onLayout={(event) => setRoom(event.nativeEvent.layout.width)}>
        <VideoCard artifact={artifact} width={wide} height={height} onPress={() => openVisual(artifact, gallery)} />
      </View>
    );
  }

  if (kind !== "image" || broken || (picture.settled && !picture.uri)) {
    return (
      <View style={{ alignItems: align }}>
        <Attachment artifact={artifact} />
      </View>
    );
  }

  // As wide as there is room, up to the limit; a tall picture is made narrower rather than cut.
  const wide = Math.min(room || maxWidth, maxWidth);
  const height = Math.min(wide / ratio, INLINE.height);
  const width = Math.min(wide, height * ratio);
  return (
    <View style={{ width: "100%", alignItems: align }} onLayout={(event) => setRoom(event.nativeEvent.layout.width)}>
      <Tap
        onPress={() => openVisual(artifact, gallery)}
        feel="select"
        sink={0.99}
        accessibilityRole="imagebutton"
        accessibilityLabel={"Open " + artifact.name}
        style={{ alignSelf: align }}
      >
        <View style={{ width, height, borderRadius: radius.md, overflow: "hidden", backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center" }}>
          {picture.uri ? (
            <Image
              source={{ uri: picture.uri }}
              style={{ width, height }}
              contentFit="contain"
              transition={120}
              accessibilityIgnoresInvertColors
              onLoad={(event) => event.source.width > 0 && event.source.height > 0 && setRatio(Math.min(4, Math.max(0.3, event.source.width / event.source.height)))}
              onError={() => setBroken(true)}
            />
          ) : (
            <ImageIcon size={22} color={colors.muted} strokeWidth={2} />
          )}
        </View>
      </Tap>
    </View>
  );
}

function Attachment({ artifact }: { artifact: Artifact }) {
  const { colors } = useTheme();
  const Icon = KIND_ICON[previewKind(artifact)];
  return (
    <Tap
      onPress={() => openArtifact(artifact)}
      feel="select"
      hitSlop={{ top: 6, bottom: 6 }}
      accessibilityRole="button"
      accessibilityLabel={"Open " + artifact.name}
      style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%", minHeight: 32, paddingHorizontal: space.md, borderRadius: radius.pill, backgroundColor: colors.sunken }}
    >
      <Icon size={14} color={colors.muted} strokeWidth={2.2} />
      <T variant="footnote" weight="600" color="ink2" numberOfLines={1} style={{ flexShrink: 1 }}>
        {artifact.name}
      </T>
    </Tap>
  );
}

/** The bot page's section: the newest three, and the way to all of them. One list call, read again when the index changes. */
export function BotArtifacts({ botId }: { botId: string }) {
  const { colors } = useTheme();
  const can = useCapability("artifacts-v1");
  const list = useArtifactList({ botId, enabled: can });
  const newest = list.items.slice(0, 3);
  return (
    <View>
      <Label>Artifacts</Label>
      <Group>
        {!can ? (
          <Row leading={<IconTile icon={Package} color={colors.ink2} />} title="Artifacts" subtitle="Update the app on your computer" disabled />
        ) : (
          [
            ...newest.map((artifact) => <ArtifactRow key={artifact.id} artifact={artifact} />),
            <Row
              key="all"
              leading={<IconTile icon={Package} color={colors.ink2} />}
              title="All artifacts"
              value={list.loaded && !list.error && newest.length === 0 ? "None yet" : undefined}
              chevron
              onPress={() => openArtifactList(botId)}
            />,
          ]
        )}
      </Group>
    </View>
  );
}
