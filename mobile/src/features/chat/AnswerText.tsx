// Only the computer loads remote content. The phone gets bounded data images over
// the paired link and goes to a site only after a tap.
import { Image } from "expo-image";
import { memo, useContext, useEffect, useMemo, useState } from "react";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { useMotion } from "@/ui/useMotion";
import { inkRuns } from "./replyStream";
import { StyleSheet, View } from "react-native";
import type { LinkPreview } from "@/link/types";
import { useAppActive } from "@/state/useAppActive";
import { MediaInView } from "./GifMedia";
import { useOnline } from "@/state/hooks";
import { api } from "@/state/link";
import { onComputerChange, useApp } from "@/state/store";
import { Markdown, type PathLinks, radius, space, T, Tap, useMessageLink, useOnShow, useTheme } from "@/ui";
import { domain, replyParts, writingMarkdown, type Photo } from "./replyParts";
import { previewCache } from "./previewCache";

const previews = previewCache<LinkPreview>(url => api.linkPreview(url));

onComputerChange(previews.clear);

function usePreview(url?: string) {
  const inView = useContext(MediaInView);
  const shown = useOnShow(!!url && inView);
  const active = useAppActive(!!url && inView && shown);
  const online = useOnline();
  const host = useApp(state => state.pairing?.serverId ?? "");
  const [result, setResult] = useState<{ url: string; host: string; page: LinkPreview | null }>();
  useEffect(() => {
    if (!url || !online || !active || !inView || !shown) return;
    let current = true;
    void previews.load(host, url).then(page => {
      if (current) setResult({ url, host, page });
    });
    return () => { current = false; };
  }, [online, url, host, active, inView, shown]);
  if (!url) return undefined;
  if (result?.url === url && result.host === host) return result.page;
  return previews.peek(host, url) ?? (online ? undefined : null);
}

function Preview({ url }: { url: string }) {
  const page = usePreview(url);
  const open = useMessageLink();
  const { colors } = useTheme();
  if (!page) return null;
  return (
    <Tap accessibilityRole="link" accessibilityLabel={page.title + ", " + domain(page.url)} onPress={() => open(page.url)}
      style={{ flexDirection: "row", borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, borderRadius: radius.md, overflow: "hidden", backgroundColor: colors.surface }}>
      {page.image && <Image autoplay={false} source={page.image} contentFit="cover" style={{ width: "28%", minHeight: 84 }} />}
      <View style={{ padding: space.md, flex: 1, gap: 3 }}>
        <T variant="caption" color="muted" numberOfLines={1}>{domain(page.url)}</T>
        <T variant="headline" numberOfLines={2}>{page.title}</T>
        {!!page.description && <T variant="footnote" color="muted" numberOfLines={2}>{page.description}</T>}
      </View>
    </Tap>
  );
}

/** One large picture plus up to two smaller ones. Keep the first photo mounted as the others arrive. */
function Mosaic({ photos, fallback, compact }: { photos: Photo[]; fallback?: Photo; compact?: boolean }) {
  const { colors } = useTheme();
  const open = useMessageLink();
  const first = photos[0] ?? fallback;
  const pages = [usePreview(first?.url), usePreview(photos[1]?.url), usePreview(photos[2]?.url)];
  if (!first || (!photos.length && pages[0] !== undefined && !pages[0]?.image)) return null;
  const tile = (photo: Photo, i: number) => (
    <Tap key={photo.url + i} accessibilityLabel={photo.label} accessibilityRole="link" onPress={() => open(photo.url)}
      style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: colors.sunken }}>
      {pages[i]?.image ? <Image autoplay={false} source={pages[i].image} contentFit="cover" style={StyleSheet.absoluteFill} /> :
        pages[i] !== undefined && <T variant="caption" numberOfLines={2} color="accentText">{photo.label}</T>}
    </Tap>
  );
  return (
    <View style={{ flexDirection: "row", gap: 2, overflow: "hidden", borderRadius: radius.md,
      ...(compact ? { width: "24%", maxWidth: 108, aspectRatio: 1 } : { width: "100%", aspectRatio: 1.82 }) }}>
      {tile(first, 0)}
      {photos.length > 1 && <View style={{ flex: 2 / 3, gap: 2 }}>{photos.slice(1).map((photo, i) => tile(photo, i + 1))}</View>}
    </View>
  );
}

// The Link already delivers small batches. Reveal the newest words natively
// without another clock, extra list updates, or delaying the next packet.
const previous = FadeIn.duration(120).withInitialValues({ opacity: .78 }).reduceMotion(ReduceMotion.System);
const arriving = FadeIn.duration(210).withInitialValues({ opacity: .43 }).reduceMotion(ReduceMotion.System);
function reveal(text: string) {
  const runs = inkRuns(text, 1);
  if (runs.length === 1) return text;
  return <>{runs[0]}<Animated.Text key={"previous" + runs[0].length} entering={previous}>{runs[1]}</Animated.Text><Animated.Text key={"new" + text.length} entering={arriving}>{runs[2]}</Animated.Text></>;
}

type AnswerProps = { text: string; plain: boolean; color?: string; paths?: PathLinks; streaming?: boolean; width?: number; cacheKey?: string; highlight?: boolean; wrapCode?: boolean };

export const AnswerText = memo(function AnswerText({ text: raw, plain, color, paths, streaming, cacheKey, ...layout }: AnswerProps) {
  const inView = useContext(MediaInView);
  const motion = useMotion(!!streaming && inView && !plain);
  const tail = motion ? reveal : undefined;
  const text = streaming && !plain ? writingMarkdown(raw) : raw;
  const enabled = useApp(state => state.parts.settings?.linkPreviews);
  const { colors } = useTheme();
  const open = useMessageLink();
  const answer = useMemo(() => enabled && !plain ? replyParts(text, streaming) : undefined, [text, streaming, enabled, plain]);
  if (!answer) return <Markdown {...layout} {...{ text, plain, color, paths, streaming, tail, cacheKey }} />;
  return (
    <View style={{ gap: space.md }}>
      {answer.parts.map((part, i) => {
        const props = { ...layout, color, paths, cacheKey: cacheKey && cacheKey + ":part:" + i, streaming: streaming && i === answer.parts.length - 1, tail: i === answer.parts.length - 1 ? tail : undefined };
        if (part.kind === "markdown") return <Markdown key={i} text={part.text} {...props} />;
        if (part.kind === "gallery") return <Mosaic key={i} photos={part.photos} />;
        const divider = part.compact && answer.parts[i - 1]?.kind === "place";
        return (
          <View key={i + part.url} style={{ flexDirection: part.compact ? "row" : "column", gap: space.sm,
            ...(divider && { paddingTop: space.md, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line }) }}>
            <Mosaic photos={part.photos} fallback={{ url: part.url, label: part.name }} compact={part.compact} />
            <View style={{ flex: part.compact ? 1 : undefined, gap: space.xs }}>
              <Tap accessibilityRole="link" accessibilityLabel={part.name + ", " + domain(part.url)} onPress={() => open(part.url)} hitSlop={10}>
                <T color={color} variant={part.compact ? "headline" : "title3"} style={{ textDecorationLine: "underline", textDecorationStyle: "dotted" }}>{part.name}</T>
              </Tap>
              {!!part.facts && <T variant="subhead" color={color}>{part.facts}</T>}
              {!!part.text && <Markdown text={part.text} {...props} />}
            </View>
          </View>
        );
      })}
      {answer.preview && <Preview key={answer.preview} url={answer.preview} />}
    </View>
  );
});
