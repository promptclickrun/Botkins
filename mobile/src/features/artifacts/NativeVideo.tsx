// Native video player backed by expo-video (AVPlayer on iOS, Media3 ExoPlayer on Android), with a
// locked-down WebView <video> fallback when running on an older binary without the native module.
import { Directory, File, Paths } from "expo-file-system";
import type * as ExpoVideoType from "expo-video";
import { useEffect, useRef, useState } from "react";
import { type StyleProp, View, type ViewStyle } from "react-native";
import { WebView } from "react-native-webview";
import { Loading } from "@/ui";
import { claimMobileMedia, releaseMobileMedia } from "./activeMedia";

type ExpoVideoModule = typeof ExpoVideoType;

let cachedExpoVideo: ExpoVideoModule | null | undefined;
function loadExpoVideo(): ExpoVideoModule | null {
  if (cachedExpoVideo !== undefined) return cachedExpoVideo;
  try {
    const mod = require("expo-video") as ExpoVideoModule;
    // Probe the native module so a binary built without ExpoVideo falls back cleanly.
    mod.isPictureInPictureSupported();
    cachedExpoVideo = typeof mod?.VideoView === "function" && typeof mod?.useVideoPlayer === "function" ? mod : null;
  } catch {
    cachedExpoVideo = null;
  }
  return cachedExpoVideo;
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
const shelf = () => new Directory(Paths.cache, "botkins-artifacts");

export type NativeVideoProps = {
  id: string;
  uri: string;
  name: string;
  active?: boolean;
  autoPlay?: boolean;
  inline?: boolean;
  contentFit?: "contain" | "cover" | "fill";
  backgroundColor?: string;
  style?: StyleProp<ViewStyle>;
  onAspectRatio?: (ratio: number) => void;
  onError?: (message: string) => void;
};

function ExpoNativeVideo({
  mod,
  uri,
  name,
  active = true,
  autoPlay = false,
  inline = false,
  contentFit = "contain",
  backgroundColor = "#000",
  style,
  onAspectRatio,
  onError,
}: NativeVideoProps & { mod: ExpoVideoModule }) {
  const { VideoView, useVideoPlayer } = mod;
  const onRatioRef = useRef(onAspectRatio);
  const onErrorRef = useRef(onError);
  useEffect(() => {
    onRatioRef.current = onAspectRatio;
    onErrorRef.current = onError;
  }, [onAspectRatio, onError]);

  const player = useVideoPlayer(uri, (instance) => {
    instance.loop = false;
    if (autoPlay && active) {
      instance.play();
    }
  });

  useEffect(() => {
    const pauseSelf = () => {
      try {
        player.pause();
      } catch {
        // Player may already be released.
      }
    };
    const playingSub = player.addListener("playingChange", ({ isPlaying }) => {
      if (isPlaying) claimMobileMedia(pauseSelf);
      else releaseMobileMedia(pauseSelf);
    });
    const statusSub = player.addListener("statusChange", ({ status, error }) => {
      if (status === "error") {
        releaseMobileMedia(pauseSelf);
        onErrorRef.current?.(error?.message || "This video format can't play inline.");
      }
    });
    const loadSub = player.addListener("sourceLoad", ({ availableVideoTracks }) => {
      const size = availableVideoTracks?.[0]?.size;
      if (size && size.width > 0 && size.height > 0) {
        onRatioRef.current?.(size.width / size.height);
      }
    });
    if (player.playing) claimMobileMedia(pauseSelf);
    return () => {
      playingSub.remove();
      statusSub.remove();
      loadSub.remove();
      releaseMobileMedia(pauseSelf);
      pauseSelf();
    };
  }, [player]);

  useEffect(() => {
    if (!active) {
      try {
        player.pause();
      } catch {
        // ignore
      }
    }
  }, [active, player]);

  return (
    <View style={[{ backgroundColor, overflow: "hidden" }, style]} accessibilityLabel={name}>
      <VideoView
        player={player}
        nativeControls
        contentFit={contentFit}
        fullscreenOptions={{ enable: true }}
        allowsPictureInPicture
        surfaceType={inline ? "textureView" : "surfaceView"}
        style={{ flex: 1, width: "100%", height: "100%" }}
      />
    </View>
  );
}

function WebViewVideo({
  id,
  uri,
  name,
  active = true,
  autoPlay = false,
  backgroundColor = "#000",
  style,
}: NativeVideoProps) {
  const [page, setPage] = useState<{ uri: string; for: string }>();
  const root = shelf().uri;

  useEffect(() => {
    if (!active) return;
    try {
      const safeId = id.replace(/[^\w.-]/g, "_").slice(0, 64) || "video";
      const html = new File(shelf(), `player-${safeId}.html`);
      const auto = autoPlay ? " autoplay" : "";
      const tag = `<video controls playsinline${auto} preload="metadata" src="${escapeHtml(uri)}"></video>`;
      html.create({ overwrite: true });
      void html
        .write(
          '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
            "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; media-src file:; style-src 'unsafe-inline'\">" +
            "<style>html,body{margin:0;height:100%;background:" +
            backgroundColor +
            ";display:flex;align-items:center;justify-content:center}video{width:100%;max-height:100%}</style>" +
            tag,
        )
        .then(() => setPage({ uri: html.uri, for: uri }));
    } catch {
      setPage({ uri, for: uri });
    }
  }, [active, uri, id, autoPlay, backgroundColor]);

  const source = page?.for === uri ? page.uri : undefined;
  if (!source) {
    return (
      <View style={[{ backgroundColor, justifyContent: "center", alignItems: "center" }, style]}>
        <Loading />
      </View>
    );
  }

  return (
    <View style={[{ backgroundColor, overflow: "hidden" }, style]} accessibilityLabel={name}>
      <WebView
        source={{ uri: source }}
        allowingReadAccessToURL={root}
        allowFileAccess
        originWhitelist={["*"]}
        javaScriptEnabled={false}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction={!autoPlay}
        allowsLinkPreview={false}
        onShouldStartLoadWithRequest={(request) => request.url.startsWith(root) || request.url === source}
        style={{ flex: 1, backgroundColor }}
      />
    </View>
  );
}

/** Native inline or fullscreen video player (AVPlayer on iOS, ExoPlayer on Android, WebView fallback). */
export function NativeVideo(props: NativeVideoProps) {
  const mod = loadExpoVideo();
  if (mod) return <ExpoNativeVideo {...props} mod={mod} />;
  return <WebViewVideo {...props} />;
}
