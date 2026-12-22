// The small pieces artifacts are drawn with: a type icon or a thumbnail, a row for a list,
// inline media previews, swipeable carousels for 2+ photos/videos, and chips for other files.
import { Image } from "expo-image";
import { CircleAlert, File, FileCode, FileText, Film, Folder, Image as ImageIcon, type LucideIcon, Maximize2, Music, Package, Play, Share } from "lucide-react-native";
import { useCallback, useContext, useRef, useState } from "react";
import { FlatList, type NativeScrollEvent, type NativeSyntheticEvent, View } from "react-native";
import type { Artifact } from "@/link/types";
import { isRecipeFile } from "@/features/market/recipeIntent";
import { shareLocalFile } from "@/state/files";
import { useCapability, useMember } from "@/state/hooks";
import { Button, Group, IconTile, Label, radius, Row, space, T, Tap, useTheme } from "@/ui";
import { TouchTargets } from "@/ui/touchTargets";
import { stopActiveMobileMedia } from "./activeMedia";
import { download, openArtifact, openArtifactList, openMediaGallery, reviewRecipeAttachment, stopDownload, useArtifactList, useDownload, useInlinePicture, useThumbnail } from "./data";
import { artifactKey } from "../../../../desktop/src/shared/artifactVersion";
import { clampVideoRatio, isVisualMedia, type PreviewKind, previewKind, rowLine, sizeWords } from "./logic";
import { NativeVideo } from "./NativeVideo";
import { GifControl, useGifMotion } from "../chat/GifMedia";
import { isGif } from "../../../../desktop/src/shared/chatGif";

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
export function ArtifactRow({ artifact, selected, onPress }: { artifact: Artifact; selected?: boolean; onPress?: () => void }) {
  return <Row leading={<ArtifactThumb artifact={artifact} />} title={artifact.name} subtitle={rowLine(artifact)}
    tone={selected ? "accent" : undefined} value={selected ? "Selected" : undefined} chevron={!onPress} onPress={onPress ?? (() => openArtifact(artifact))} />;
}

/** The most room inline media takes in a message, in points. */
const INLINE = { width: 420, height: 480 };
const fillFrame = { width: "100%", height: "100%" } as const;

// Cap the outer width first. Yoga calculates aspectRatio from the inner
// width in the same layout pass, including during rotation or a fold.
function mediaBounds(maxWidth: number, ratio: number, align: "flex-start" | "flex-end") {
  return { width: "100%", maxWidth: Math.min(maxWidth, INLINE.height * ratio), alignSelf: align } as const;
}

function openVisual(artifact: Artifact, gallery?: readonly Artifact[]) {
  if (gallery && gallery.length > 0) {
    const idx = gallery.findIndex((item) => item.id === artifact.id);
    openMediaGallery(gallery, idx >= 0 ? idx : 0);
  } else {
    openMediaGallery([artifact], 0);
  }
}

function InlineVideoCard({
  artifact,
  frame,
  active = true,
  rounded = true,
  expandPosition = "right",
  onExpand,
  onRatio,
}: {
  artifact: Artifact;
  frame: { width: number; height: number } | { width: "100%"; aspectRatio: number };
  active?: boolean;
  rounded?: boolean;
  expandPosition?: "left" | "right";
  onExpand: () => void;
  onRatio?: (ratio: number) => void;
}) {
  const { colors } = useTheme();
  const poster = useThumbnail(artifact, 512);
  const state = useDownload(artifact);
  const [armed, setArmed] = useState(false);
  const [playError, setPlayError] = useState("");
  const size = sizeWords(artifact.size);
  const cornerRadius = rounded ? radius.md : 0;

  const startPlay = () => {
    setPlayError("");
    setArmed(true);
    void download(artifact).catch(() => {});
  };

  const expand = () => {
    stopActiveMobileMedia();
    setArmed(false);
    onExpand();
  };

  const expandButton = (
    <Tap
      onPress={expand}
      feel="select"
      hitSlop={{ top: 6, right: 6, bottom: 6, left: 6 }}
      accessibilityRole="button"
      accessibilityLabel={"Open " + artifact.name + " in gallery"}
      style={{
        position: "absolute",
        top: 8,
        ...(expandPosition === "left" ? { left: 8 } : { right: 8 }),
        width: 32,
        height: 32,
        borderRadius: 10,
        backgroundColor: "rgba(0,0,0,0.58)",
        borderWidth: 1,
        borderColor: "rgba(255,255,255,0.24)",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Maximize2 size={15} color="#fff" strokeWidth={2.2} />
    </Tap>
  );

  // Active native inline playback once the file is downloaded to cache.
  if (armed && active && state?.uri && !playError) {
    return (
      <View style={{ ...frame, borderRadius: cornerRadius, overflow: "hidden", backgroundColor: "#000" }}>
        <NativeVideo
          id={artifact.id}
          uri={state.uri}
          name={artifact.name}
          active={active}
          autoPlay
          inline
          contentFit="contain"
          style={fillFrame}
          onAspectRatio={onRatio}
          onError={(message) => setPlayError(message)}
        />
        {expandButton}
      </View>
    );
  }

  // Download or native codec error fallback with direct recovery actions.
  if (armed && (state?.error || playError)) {
    const failedMessage = playError || state?.error || "Couldn't play this video.";
    return (
      <View
        style={{
          width: frame.width,
          minHeight: "height" in frame ? Math.min(frame.height, 148) : 148,
          borderRadius: cornerRadius,
          overflow: "hidden",
          backgroundColor: colors.sunken,
          borderWidth: 1,
          borderColor: colors.line,
          padding: space.md,
          justifyContent: "center",
          gap: space.sm,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <CircleAlert size={16} color={colors.muted} strokeWidth={2} />
          <T variant="footnote" weight="600" numberOfLines={1} style={{ flex: 1 }}>
            {artifact.name}
          </T>
          {!!size && (
            <T variant="caption" color="muted">
              {size}
            </T>
          )}
        </View>
        <T variant="caption" color="muted" numberOfLines={2}>
          {failedMessage}
        </T>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          {state?.uri ? (
            <Tap
              onPress={() => void shareLocalFile(state.uri!)}
              feel="select"
              accessibilityRole="button"
              accessibilityLabel={"Share " + artifact.name}
              style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: colors.raised, borderWidth: 1, borderColor: colors.lineStrong }}
            >
              <Share size={13} color={colors.ink} strokeWidth={2.2} />
              <T variant="caption" weight="600">
                Open / Share
              </T>
            </Tap>
          ) : (
            <Tap
              onPress={startPlay}
              feel="select"
              accessibilityRole="button"
              accessibilityLabel={"Try again " + artifact.name}
              style={{ paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: colors.raised, borderWidth: 1, borderColor: colors.lineStrong }}
            >
              <T variant="caption" weight="600">
                Try again
              </T>
            </Tap>
          )}
          <Tap
            onPress={expand}
            feel="select"
            accessibilityRole="button"
            accessibilityLabel={"Open " + artifact.name + " in gallery"}
            style={{ paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: colors.raised, borderWidth: 1, borderColor: colors.lineStrong }}
          >
            <T variant="caption" weight="600">
              Gallery
            </T>
          </Tap>
        </View>
      </View>
    );
  }

  // Downloading inline with immediate progress feedback and cancel control.
  if (armed && !state?.uri) {
    const percent = Math.round((state?.progress ?? 0) * 100);
    return (
      <View style={{ ...frame, borderRadius: cornerRadius, overflow: "hidden", backgroundColor: "#000", alignItems: "center", justifyContent: "center" }}>
        {poster ? (
          <Image source={{ uri: poster }} style={{ position: "absolute", ...fillFrame, opacity: 0.45 }} contentFit="cover" accessibilityIgnoresInvertColors />
        ) : (
          <Film size={28} color="rgba(255,255,255,0.45)" strokeWidth={1.8} />
        )}
        <View style={{ width: "68%", alignItems: "center", gap: 8 }}>
          <View style={{ width: "100%", height: 4, borderRadius: 2, backgroundColor: "rgba(255,255,255,0.24)", overflow: "hidden" }}>
            <View style={{ width: `${Math.max(10, percent)}%`, height: 4, backgroundColor: "#fff" }} />
          </View>
          <T variant="caption" weight="600" style={{ color: "#fff" }}>
            {percent > 0 ? `Downloading ${percent}%` : "Loading…"}
          </T>
          <Tap
            onPress={() => {
              stopDownload(artifact);
              setArmed(false);
            }}
            feel="select"
            accessibilityRole="button"
            accessibilityLabel={"Cancel downloading " + artifact.name}
            style={{ paddingHorizontal: 12, paddingVertical: 5, borderRadius: radius.pill, backgroundColor: "rgba(0,0,0,0.62)", borderWidth: 1, borderColor: "rgba(255,255,255,0.24)" }}
          >
            <T variant="caption" weight="600" style={{ color: "#fff" }}>
              Cancel
            </T>
          </Tap>
        </View>
      </View>
    );
  }

  // Idle poster state: tap anywhere to play inline; tap expand for fullscreen gallery/save/share.
  return (
    <View style={{ ...frame, borderRadius: cornerRadius, overflow: "hidden", backgroundColor: colors.sunken }}>
      <Tap style={fillFrame} onPress={startPlay} feel="select" sink={0.99} accessibilityRole="button" accessibilityLabel={"Play " + artifact.name}>
        <View style={{ ...fillFrame, alignItems: "center", justifyContent: "center" }}>
          {poster ? (
            <Image source={{ uri: poster }} style={fillFrame} contentFit="cover" transition={120} accessibilityIgnoresInvertColors />
          ) : (
            <Film size={28} color={colors.muted} strokeWidth={1.8} />
          )}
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
      {expandButton}
    </View>
  );
}

function CarouselSlide({
  artifact,
  width,
  height,
  active,
  onPress,
}: {
  artifact: Artifact;
  width: number;
  height: number;
  active: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  const kind = previewKind(artifact);
  const isVideo = kind === "video";
  const { visible, play, toggle } = useGifMotion(active && isGif(artifact), artifact.id);
  const picture = useInlinePicture(artifact, visible);

  if (isVideo) {
    return (
      <InlineVideoCard
        artifact={artifact}
        frame={{ width, height }}
        active={active}
        rounded={false}
        expandPosition="left"
        onExpand={onPress}
      />
    );
  }

  const image = (
    <Tap
      onPress={onPress}
      feel="select"
      sink={0.995}
      accessibilityRole="imagebutton"
      accessibilityLabel={"Open " + artifact.name}
    >
      <View style={{ width, height, backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
        {picture.uri ? (
          <Image
            key={String(play)} autoplay={!isGif(artifact) || play}
            source={{ uri: picture.uri }}
            style={{ width, height }}
            contentFit="contain"
            transition={120}
            accessibilityIgnoresInvertColors
          />
        ) : (
          <View style={{ alignItems: "center", gap: 6, paddingHorizontal: 16 }}>
            <ImageIcon size={26} color={colors.muted} strokeWidth={1.8} />
            <T variant="caption" color="muted" numberOfLines={1}>
              {artifact.name}
            </T>
          </View>
        )}
      </View>
    </Tap>
  );
  return isGif(artifact) && picture.original && visible
    ? <View style={{ width, height }}>{image}<GifControl play={play} toggle={toggle} /></View>
    : image;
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
  const targets = useContext(TouchTargets);
  const listRef = useRef<FlatList<Artifact>>(null);
  const count = items.length;
  const cardWidth = Math.min(room || maxWidth, maxWidth);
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
          maxWidth: "100%",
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
          // A swipe between pictures is not one between bots.
          onTouchStart={(event) => targets?.claim(event, { own: true })}
          pagingEnabled
          nestedScrollEnabled
          decelerationRate="fast"
          showsHorizontalScrollIndicator={false}
          keyExtractor={(item, idx) => artifactKey(item) + ":" + idx}
          getItemLayout={(_, index) => ({ length: cardWidth, offset: cardWidth * index, index })}
          onMomentumScrollEnd={onScroll}
          onScrollEndDrag={onScroll}
          renderItem={({ item, index }) => (
            <CarouselSlide
              artifact={item}
              width={cardWidth}
              height={cardHeight}
              active={index === active}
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
        <View style={{ width: cardWidth, maxWidth: "100%", alignItems: "center", marginTop: 8 }}>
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
  const { visible, play, toggle } = useGifMotion(isGif(artifact), artifact.id);
  const picture = useInlinePicture(artifact, visible);
  const [ratio, setRatio] = useState(4 / 3);
  const [brokenId, setBrokenId] = useState<string>();
  const key = artifactKey(artifact);

  const [videoRatio, setVideoRatio] = useState(16 / 10);

  if (kind === "video") {
    return (
      <View style={mediaBounds(Math.min(maxWidth, 380), videoRatio, align)}>
        <InlineVideoCard
          key={key}
          artifact={artifact}
          frame={{ width: "100%", aspectRatio: videoRatio }}
          onExpand={() => openVisual(artifact, gallery)}
          onRatio={(natural) => setVideoRatio(clampVideoRatio(natural, 1))}
        />
      </View>
    );
  }

  if (kind !== "image" || brokenId === key || (picture.settled && !picture.uri)) {
    return (
      <View style={{ alignItems: align }}>
        <Attachment artifact={artifact} />
      </View>
    );
  }

  return (
    <View style={mediaBounds(maxWidth, ratio, align)}>
      <Tap
        onPress={() => openVisual(artifact, gallery)}
        feel="select"
        sink={0.99}
        accessibilityRole="imagebutton"
        accessibilityLabel={"Open " + artifact.name}
        style={{ width: "100%", aspectRatio: ratio }}
      >
        <View style={{ ...fillFrame, borderRadius: radius.md, overflow: "hidden", backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center" }}>
          {picture.uri ? (
            <Image
              key={String(play)} autoplay={!isGif(artifact) || play}
              source={{ uri: picture.uri }}
              style={fillFrame}
              contentFit="contain"
              transition={120}
              accessibilityIgnoresInvertColors
              onLoad={(event) => event.source.width > 0 && event.source.height > 0 && setRatio(Math.min(4, Math.max(0.3, event.source.width / event.source.height)))}
              onError={() => setBrokenId(key)}
            />
          ) : (
            <ImageIcon size={22} color={colors.muted} strokeWidth={2} />
          )}
        </View>
      </Tap>
      {isGif(artifact) && picture.original && visible && <GifControl play={play} toggle={toggle} />}
    </View>
  );
}

function ReviewAttachment({ artifact }: { artifact: Artifact }) {
  const member = useMember();
  const [busy, setBusy] = useState(false);
  async function open() {
    setBusy(true);
    try {
      await reviewRecipeAttachment(artifact);
    } finally {
      setBusy(false);
    }
  }
  return member ? null : <Button variant="secondary" title={busy ? "Reading recipe…" : "Review recipe"} disabled={busy} onPress={open} />;
}

export function Attachment({ artifact }: { artifact: Artifact }) {
  const { colors } = useTheme();
  const Icon = KIND_ICON[previewKind(artifact)];
  const chip = (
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
  return isRecipeFile(artifact.name) ? (
    <View style={{ maxWidth: "100%", gap: space.sm }}>{chip}<ReviewAttachment artifact={artifact} /></View>
  ) : chip;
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
