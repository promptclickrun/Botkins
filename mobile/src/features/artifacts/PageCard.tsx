// An HTML file a bot sent, as a card in its message: the top of the page, its title and its version. The
// picture is the computer's ("page-preview-v1"). Where it has none, a page of at most 512 KB is drawn
// here, in the sandbox a view gets, only while the card is in view. A larger one gets a plain sheet: the
// phone would have to read all of it for each card.
import { Image } from "expo-image";
import { AppWindow } from "lucide-react-native";
import { useContext, useEffect, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import type { Artifact } from "@/link/types";
import { useOnline } from "@/state/hooks";
import { ago } from "@/state/time";
import { HtmlFrame, lift, radius, space, T, Tap, useShape, useTheme } from "@/ui";
import { artifactKey } from "../../../../desktop/src/shared/artifactVersion";
import { pageLine, pageTitle } from "../../../../desktop/src/shared/pagePreview";
import { MediaInView } from "../chat/GifMedia";
import { cardPage, openArtifact, usePagePicture } from "./data";
import { TEXT_LIMIT } from "./logic";
import { cardScreen, cardWidth } from "./pages";
import { useScreenLabel } from "./useScreenLabel";

/** The picture's width by its height, as the page's own top. */
const RATIO = 1.72;

export function PageCard({ artifact, maxWidth = 420, align = "flex-start" }: { artifact: Artifact; maxWidth?: number; align?: "flex-start" | "flex-end" }) {
  const theme = useTheme();
  const { colors } = theme;
  const { viewport } = useShape();
  const label = useScreenLabel();
  const usable = viewport.width - viewport.insets.left - viewport.insets.right;
  const picture = usePagePicture(artifact, cardScreen(label, usable));
  const inView = useContext(MediaInView);
  const [width, setWidth] = useState(0);
  const title = pageTitle(artifact.name);
  const line = [pageLine(artifact.pageVersions), ago(artifact.time)].filter(Boolean).join(" · ");
  const live = picture.settled && !picture.uri && inView && width > 0 && (artifact.size ?? Infinity) <= TEXT_LIMIT;
  return (
    <Tap onPress={() => openArtifact(artifact)} feel="select" sink={0.99} accessibilityRole="button" accessibilityLabel={"Open " + title + ", " + line}
      style={[{ width: "100%", maxWidth, alignSelf: align, borderRadius: radius.lg, backgroundColor: colors.surface }, lift(theme)]}>
      <View style={{ borderRadius: radius.lg, overflow: "hidden", borderWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong }}>
        <View onLayout={(event) => setWidth(Math.round(event.nativeEvent.layout.width))}
          style={{ width: "100%", aspectRatio: RATIO, overflow: "hidden", backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center" }}>
          {picture.uri ? (
            <Image source={{ uri: picture.uri }} style={StyleSheet.absoluteFill} contentFit="cover" contentPosition="top" transition={120} accessibilityIgnoresInvertColors />
          ) : (
            <AppWindow size={26} color={colors.muted} strokeWidth={1.8} />
          )}
          {live && <LivePage key={artifactKey(artifact)} artifact={artifact} page={cardWidth(usable)} width={width} />}
        </View>
        <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line }}>
          <T variant="headline" numberOfLines={1}>{title}</T>
          <T variant="footnote" color="muted" numberOfLines={1}>{line}</T>
        </View>
      </View>
    </Tap>
  );
}

/** The page itself, drawn small. It takes no touches: a tap opens it. */
function LivePage({ artifact, page: pageWidth, width }: { artifact: Artifact; page: number; width: number }) {
  const online = useOnline();
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    if (!online) return;
    let live = true;
    void cardPage(artifact).then((text) => live && setHtml(text), () => {});
    return () => {
      live = false;
    };
  }, [online, artifact]);
  const page = useMemo(() => (html === null ? undefined : { html, data: null }), [html]);
  if (!page) return null;
  const scale = width / pageWidth;
  return (
    <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={{ position: "absolute", left: 0, top: 0, width: pageWidth, height: pageWidth * 1.25, transform: [{ scale }], transformOrigin: "top left" }}>
      <HtmlFrame frame={"card:" + artifact.id} page={page} height={480} title={artifact.name} fill inset={false} />
    </View>
  );
}
