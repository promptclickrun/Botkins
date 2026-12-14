// Native React Native renderer for A2UI v1.0 Basic Catalog + Botkins Catalog surfaces on Botkins mobile.
// Supports per-component @catalogId mixing, Botkins UI kit components (BotAvatar, Badge, StatusBadge,
// Metric, Progress, Chart, Table, TaskCard, ApprovalCard), real inline AudioPlayer (via expo-audio)
// and Video (via react-native-webview HTML5 <video controls playsinline>, zero new native deps,
// single active player coordinator, https/Botkins-served URLs only, no autoplay with sound),
// bidirectional function calls, and safe plain-text-and-actions fallback for unknown catalogs or rich-cards-off.
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Bell,
  BellOff,
  Bot,
  Calendar,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  CreditCard,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Folder,
  Heart,
  Home,
  Image as ImageIcon,
  Info,
  Lock,
  LockOpen,
  Mail,
  MapPin,
  Menu,
  Minus,
  Paperclip,
  Pause,
  Pencil,
  Phone,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings,
  Share2,
  ShieldAlert,
  ShoppingCart,
  Square,
  Star,
  Trash2,
  Upload,
  User,
  UserCircle,
  Volume2,
  X,
} from "lucide-react-native";
import { BlurView } from "expo-blur";
import * as Clipboard from "expo-clipboard";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Image, Modal as RNModal, Platform, ScrollView, StyleSheet, TextInput, useWindowDimensions, View } from "react-native";
import { Svg, Circle, Line, Polyline } from "react-native-svg";
import type { A2uiActionPayload, A2uiComponent, A2uiFunctionRpcPayload, A2uiPatchDataPayload, A2uiSurface as A2uiSurfaceData } from "@/link/types";
import { type AvatarState, useBots, usePart } from "@/state/hooks";
import { chatA2uiAction, chatA2uiFunction, chatA2uiPatchData, walletActions } from "@/state/link";
import { showToast } from "@/state/store";
import { openLink } from "@/ui/LinkHold";
import { isLinkReview, linkReviewDestination, reviewWallet, type WalletSheet } from "../../../../desktop/src/shared/paymentReview";
import { WalletPanel } from "./WalletPanel";
import { Badge, BotAvatar, Button, FullTextScale, haptic, radius, space, T, Tap, useTheme } from "@/ui";
import { resolveA2uiAvatarState } from "../../../link-host/avatar-activity.mjs";
import { audioModule } from "@/features/voice/native";
import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_BOTKINS_CATALOG_ID,
  a2uiActionReceipt,
  a2uiAnswerField,
  evaluateChecks,
  executeRendererFunctionCall,
  findNextPendingCardDeckIndex,
  getDataAtPointer,
  hasUnsupportedA2uiComponent,
  interpolateA2uiTemplate,
  isCardDeckStepResolved,
  isDestructiveA2uiAction,
  isSafeA2uiMediaUrl,
  isSafeA2uiUrl,
  lookupCatalogFunction,
  normalizeA2uiTable,
  parseSpaceDeepLink,
  resolveAccessibleSpace,
  resolveActionConfirmConfig,
  stackA2uiTable,
  resolveActionEvent,
  resolveDecisionStatus,
  resolveQuestionCardState,
  resolveDynamicBoolean,
  resolveDynamicNumber,
  resolveDynamicString,
  resolveDynamicStringList,
  resolveDynamicValue,
  resolveNutritionFacts,
  setDataAtPointer,
  summarizeA2uiSurface,
} from "../../../link-host/a2ui.mjs";
import { claimMobileMedia, releaseMobileMedia } from "../artifacts/activeMedia";
import { openChat, openSpace } from "./navigate";

function loadWebView(): any | null {
  try {
    const mod = require("react-native-webview");
    return mod?.WebView ?? mod?.default ?? null;
  } catch {
    return null;
  }
}

const ICON_MAP: Record<string, typeof Info> = {
  accountCircle: UserCircle,
  add: Plus,
  arrowBack: ArrowLeft,
  arrowForward: ArrowRight,
  attachFile: Paperclip,
  calendarToday: Calendar,
  call: Phone,
  camera: Camera,
  check: Check,
  close: X,
  delete: Trash2,
  download: Download,
  edit: Pencil,
  event: Calendar,
  error: AlertCircle,
  favorite: Heart,
  folder: Folder,
  help: CircleHelp,
  home: Home,
  info: Info,
  locationOn: MapPin,
  lock: Lock,
  lockOpen: LockOpen,
  mail: Mail,
  menu: Menu,
  notificationsOff: BellOff,
  notifications: Bell,
  pause: Pause,
  payment: CreditCard,
  person: User,
  phone: Phone,
  photo: ImageIcon,
  play: Play,
  refresh: RefreshCw,
  search: Search,
  send: Send,
  settings: Settings,
  share: Share2,
  shoppingCart: ShoppingCart,
  star: Star,
  stop: Square,
  upload: Upload,
  visibility: Eye,
  visibilityOff: EyeOff,
  warning: AlertTriangle,
};

const ICON_ALIASES: Record<string, string> = {
  calendar: "event",
  creditcard: "payment",
  card: "payment",
  bell: "notifications",
  user: "person",
  trash: "delete",
  pencil: "edit",
  gear: "settings",
  cart: "shoppingCart",
  alert: "warning",
  pin: "locationOn",
  location: "locationOn",
  image: "photo",
};
const ICON_KEYS = new Map(Object.keys(ICON_MAP).map((k) => [k.toLowerCase(), k]));

/** The icon for a name, forgiving case, dashes and a few common aliases ("git-merge", "Calendar"). */
function lookupIcon(name: string): typeof Info | null {
  if (!name) return null;
  if (ICON_MAP[name]) return ICON_MAP[name];
  const flat = name.replace(/[-_\s]/g, "").toLowerCase();
  const key = ICON_KEYS.get(flat) ?? ICON_KEYS.get((ICON_ALIASES[flat] ?? "").toLowerCase());
  return key ? ICON_MAP[key] : null;
}

type RenderCtx = {
  scopePath: string;
  itemIndex?: number;
  modalOpener?: () => void;
  suppressTriggerAction?: boolean;
  inDeck?: boolean;
  isRoot?: boolean;
  onDeckStepComplete?: (outcome?: "done" | "skipped" | "confirmed" | "dismissed") => void;
};

const SELF_CONTAINED_ROOT_COMPONENTS = new Set(["CardDeck", "HeroArtifact", "NutritionFacts", "DailyBrief"]);

function normalizeHeroCheckStatus(raw: string): "pass" | "fail" | "running" | "neutral" {
  const s = raw.trim().toLowerCase();
  if (!s) return "neutral";
  if (
    s === "fail" ||
    s === "failed" ||
    s === "failure" ||
    s === "error" ||
    s === "errored" ||
    s === "negative" ||
    s === "cancelled" ||
    s === "canceled" ||
    s === "timed_out" ||
    s === "action_required"
  ) {
    return "fail";
  }
  if (
    s === "pass" ||
    s === "passed" ||
    s === "success" ||
    s === "succeeded" ||
    s === "ok" ||
    s === "positive" ||
    s === "green"
  ) {
    return "pass";
  }
  if (
    s === "running" ||
    s === "pending" ||
    s === "in_progress" ||
    s === "queued" ||
    s === "waiting" ||
    s === "warning"
  ) {
    return "running";
  }
  return "neutral";
}

type AccessibleSpace = {
  id: string;
  name?: string;
  builtin?: string;
  mine?: boolean;
  can?: string | null;
};

type Props = {
  chatId: string;
  surface: A2uiSurfaceData;
  rich: boolean;
  preview?: boolean;
  previewResetKey?: number | string;
  spaces?: AccessibleSpace[];
  onOpenChat?: (chatId: string) => void;
  onOpenSpace?: (spaceId: string, panelKey?: string) => void;
  onAction?: (chatId: string, payload: A2uiActionPayload) => Promise<unknown>;
  onFunctionRpc?: (chatId: string, payload: A2uiFunctionRpcPayload) => Promise<unknown>;
  onPatchData?: (chatId: string, payload: A2uiPatchDataPayload) => Promise<unknown>;
};

function metricTonePalette(
  tone: unknown,
  colors: { sunken: string; line: string; ink: string; muted: string; accent: string; danger: string },
  dark: boolean,
) {
  if (tone === "warning") {
    return dark
      ? { bg: "rgba(245, 158, 11, 0.12)", border: "rgba(245, 158, 11, 0.22)", figure: "#FBBF24", label: "#EAB364" }
      : { bg: "rgba(245, 158, 11, 0.08)", border: "rgba(217, 119, 6, 0.18)", figure: "#B76A09", label: "#8F5610" };
  }
  if (tone === "positive") {
    return dark
      ? { bg: "rgba(16, 185, 129, 0.12)", border: "rgba(16, 185, 129, 0.22)", figure: "#4ADE80", label: "#86EFAC" }
      : { bg: "rgba(16, 185, 129, 0.08)", border: "rgba(16, 185, 129, 0.18)", figure: "#15803D", label: "#1C6B3A" };
  }
  if (tone === "negative") {
    return dark
      ? { bg: "rgba(239, 68, 68, 0.12)", border: "rgba(239, 68, 68, 0.22)", figure: "#F87171", label: "#FCA5A5" }
      : { bg: "rgba(239, 68, 68, 0.07)", border: "rgba(220, 38, 38, 0.18)", figure: colors.danger, label: colors.danger };
  }
  if (tone === "accent") {
    return dark
      ? { bg: "rgba(129, 140, 248, 0.13)", border: "rgba(129, 140, 248, 0.22)", figure: colors.accent, label: colors.muted }
      : { bg: "rgba(79, 93, 140, 0.06)", border: "rgba(79, 93, 140, 0.16)", figure: colors.accent, label: colors.muted };
  }
  return {
    bg: dark ? "rgba(255, 255, 255, 0.04)" : "rgba(24, 24, 38, 0.03)",
    border: dark ? "rgba(255, 255, 255, 0.09)" : "rgba(24, 24, 38, 0.08)",
    figure: colors.ink,
    label: colors.muted,
  };
}

function heroTonePalette(
  tone: unknown,
  colors: { sunken: string; line: string; ink: string; muted: string; accent: string; surface: string },
  dark: boolean,
) {
  if (tone === "lavender") {
    return dark
      ? { bg: "rgba(139, 92, 246, 0.17)", border: "rgba(167, 139, 250, 0.24)", accent: "#C4B5FD", chipBg: "rgba(255, 255, 255, 0.06)" }
      : { bg: "#F6F1FE", border: "rgba(124, 58, 237, 0.14)", accent: "#6D28D9", chipBg: "rgba(255, 255, 255, 0.72)" };
  }
  if (tone === "sage") {
    return dark
      ? { bg: "rgba(16, 185, 129, 0.15)", border: "rgba(52, 211, 153, 0.22)", accent: "#6EE7B7", chipBg: "rgba(255, 255, 255, 0.06)" }
      : { bg: "#EFFAF4", border: "rgba(5, 150, 105, 0.14)", accent: "#047857", chipBg: "rgba(255, 255, 255, 0.72)" };
  }
  if (tone === "peach") {
    return dark
      ? { bg: "rgba(249, 115, 22, 0.15)", border: "rgba(251, 146, 60, 0.22)", accent: "#FDBA74", chipBg: "rgba(255, 255, 255, 0.06)" }
      : { bg: "#FFF7EE", border: "rgba(234, 88, 12, 0.14)", accent: "#C2410C", chipBg: "rgba(255, 255, 255, 0.72)" };
  }
  if (tone === "blue") {
    return dark
      ? { bg: "rgba(59, 130, 246, 0.16)", border: "rgba(96, 165, 250, 0.24)", accent: "#93C5FD", chipBg: "rgba(255, 255, 255, 0.06)" }
      : { bg: "#F0F6FE", border: "rgba(37, 99, 235, 0.14)", accent: "#1D4ED8", chipBg: "rgba(255, 255, 255, 0.72)" };
  }
  return {
    bg: colors.surface,
    border: dark ? "rgba(255, 255, 255, 0.09)" : "rgba(24, 24, 38, 0.08)",
    accent: colors.accent,
    chipBg: dark ? "rgba(255, 255, 255, 0.05)" : "rgba(24, 24, 38, 0.03)",
  };
}

function bannerTonePalette(
  tone: unknown,
  colors: { sunken: string; line: string; ink: string; muted: string; accent: string; surface: string; danger: string; warning: string },
  dark: boolean,
) {
  switch (tone) {
    case "dawn":
      return dark
        ? { bg: "rgba(245, 158, 108, 0.18)", glow: "rgba(196, 181, 253, 0.14)", border: "rgba(251, 191, 36, 0.28)" }
        : { bg: "#FFF4EC", glow: "rgba(196, 181, 253, 0.22)", border: "#FCD9BD" };
    case "day":
      return dark
        ? { bg: "rgba(59, 130, 246, 0.18)", glow: "rgba(186, 230, 253, 0.12)", border: "rgba(96, 165, 250, 0.30)" }
        : { bg: "#EFF6FF", glow: "rgba(186, 230, 253, 0.32)", border: "#BFDBFE" };
    case "dusk":
      return dark
        ? { bg: "rgba(129, 140, 248, 0.20)", glow: "rgba(249, 115, 22, 0.16)", border: "rgba(165, 180, 252, 0.30)" }
        : { bg: "#F5F3FF", glow: "rgba(253, 186, 116, 0.28)", border: "#DDD6FE" };
    case "night":
      return dark
        ? { bg: "rgba(49, 46, 129, 0.36)", glow: "rgba(99, 102, 241, 0.18)", border: "rgba(129, 140, 248, 0.34)" }
        : { bg: "#EEF2FF", glow: "rgba(99, 102, 241, 0.16)", border: "#C7D2FE" };
    case "clear":
      return dark
        ? { bg: "rgba(56, 189, 248, 0.18)", glow: "rgba(253, 230, 138, 0.14)", border: "rgba(125, 211, 252, 0.30)" }
        : { bg: "#F0F9FF", glow: "rgba(254, 240, 138, 0.30)", border: "#BAE6FD" };
    case "cloudy":
      return dark
        ? { bg: "rgba(148, 163, 184, 0.18)", glow: "rgba(203, 213, 225, 0.10)", border: "rgba(148, 163, 184, 0.28)" }
        : { bg: "#F8FAFC", glow: "rgba(203, 213, 225, 0.32)", border: "#E2E8F0" };
    case "rain":
      return dark
        ? { bg: "rgba(2, 132, 199, 0.22)", glow: "rgba(100, 116, 139, 0.16)", border: "rgba(56, 189, 248, 0.30)" }
        : { bg: "#ECFEFF", glow: "rgba(148, 163, 184, 0.22)", border: "#A5F3FC" };
    case "lavender":
      return dark
        ? { bg: "rgba(139, 92, 246, 0.20)", glow: "rgba(196, 181, 253, 0.14)", border: "rgba(167, 139, 250, 0.32)" }
        : { bg: "#F5F3FF", glow: "rgba(221, 214, 254, 0.34)", border: "#DDD6FE" };
    case "sage":
      return dark
        ? { bg: "rgba(16, 185, 129, 0.18)", glow: "rgba(110, 231, 183, 0.12)", border: "rgba(52, 211, 153, 0.30)" }
        : { bg: "#ECFDF5", glow: "rgba(187, 247, 208, 0.34)", border: "#BBF7D0" };
    case "peach":
      return dark
        ? { bg: "rgba(249, 115, 22, 0.18)", glow: "rgba(253, 186, 116, 0.14)", border: "rgba(251, 146, 60, 0.30)" }
        : { bg: "#FFF7ED", glow: "rgba(254, 215, 170, 0.34)", border: "#FED7AA" };
    case "slate":
    default:
      return {
        bg: colors.sunken,
        glow: dark ? "rgba(255, 255, 255, 0.05)" : "rgba(15, 23, 42, 0.04)",
        border: colors.line,
      };
  }
}

function isNoopA2uiAction(actionObj: any): boolean {
  if (!actionObj || typeof actionObj !== "object") return true;
  if (actionObj.functionCall && typeof actionObj.functionCall === "object") {
    const name = typeof actionObj.functionCall["@call"] === "string" ? actionObj.functionCall["@call"].trim() : "";
    return !name || name === "noop";
  }
  if (actionObj.event && typeof actionObj.event === "object") {
    const name = typeof actionObj.event.name === "string" ? actionObj.event.name.trim() : "";
    return !name || name === "noop";
  }
  return true;
}

function boundPathOf(v: unknown, scopePath: string): string | null {
  if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as Record<string, unknown>)["@path"] === "string") {
    const raw = (v as Record<string, string>)["@path"];
    if (raw.startsWith("/")) return raw;
    return scopePath ? `${scopePath.replace(/\/$/, "")}/${raw}` : `/${raw}`;
  }
  return null;
}

function justifyStyle(v: unknown) {
  switch (v) {
    case "center":
      return "center" as const;
    case "end":
      return "flex-end" as const;
    case "spaceBetween":
      return "space-between" as const;
    case "spaceAround":
      return "space-around" as const;
    case "spaceEvenly":
      return "space-evenly" as const;
    default:
      return "flex-start" as const;
  }
}

function alignStyle(v: unknown) {
  switch (v) {
    case "center":
      return "center" as const;
    case "end":
      return "flex-end" as const;
    case "stretch":
      return "stretch" as const;
    default:
      return "flex-start" as const;
  }
}

function MobileInlineAudioPlayer({ url, description }: { url: string; description?: string }) {
  const { colors } = useTheme();
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const playerRef = useRef<any>(null);

  const stopPlayer = () => {
    try {
      playerRef.current?.pause?.();
    } catch {
      // ignore
    }
    setPlaying(false);
  };

  useEffect(() => {
    return () => {
      try {
        playerRef.current?.pause?.();
        playerRef.current?.remove?.();
      } catch {
        // ignore
      }
      playerRef.current = null;
      releaseMobileMedia(stopPlayer);
    };
  }, [url]);

  const audio = audioModule();
  const canPlay = isSafeA2uiMediaUrl(url) && !!audio && !failed;
  const safeExternal = isSafeA2uiUrl(url);

  if (!canPlay) {
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
          padding: space.sm,
          borderRadius: radius.sm,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.line,
          backgroundColor: colors.sunken,
        }}
      >
        <T variant="footnote" color="muted" style={{ flex: 1 }}>
          {description || "Audio clip"}
        </T>
        {safeExternal && (
          <Button title="Open" icon={ExternalLink} variant="secondary" size="sm" onPress={() => openLink(url)} accessibilityLabel={`Open ${description || "audio"}`} />
        )}
      </View>
    );
  }

  const togglePlay = () => {
    try {
      if (!playerRef.current) {
        playerRef.current = audio.createAudioPlayer({ uri: url });
      }
      if (playing) {
        stopPlayer();
      } else {
        claimMobileMedia(stopPlayer);
        playerRef.current.play();
        setPlaying(true);
      }
    } catch {
      setFailed(true);
    }
  };

  return (
    <View
      accessibilityLabel={`Audio player ${description || ""}`}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        padding: space.sm,
        borderRadius: radius.sm,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.line,
        backgroundColor: colors.sunken,
      }}
    >
      <Button
        title={playing ? "Pause" : "Play"}
        icon={playing ? Pause : Play}
        variant="primary"
        size="sm"
        accessibilityLabel={playing ? "Pause audio" : "Play audio"}
        onPress={togglePlay}
      />
      <View style={{ flex: 1, gap: 2 }}>
        <T variant="footnote" weight="600" numberOfLines={1}>
          {description || "Audio track"}
        </T>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Volume2 size={12} color={colors.muted} />
          <T variant="caption" color="muted">
            {playing ? "Playing via expo-audio" : "Ready"}
          </T>
        </View>
      </View>
    </View>
  );
}

function MobileInlineVideoPlayer({ url, posterUrl, description }: { url: string; posterUrl?: string; description?: string }) {
  const { colors } = useTheme();
  const [failed, setFailed] = useState(false);
  const webRef = useRef<any>(null);
  const WebViewComp = useMemo(() => loadWebView(), []);

  const pauseVideo = () => {
    try {
      webRef.current?.injectJavaScript?.("document.querySelector('video')?.pause();true;");
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    return () => {
      releaseMobileMedia(pauseVideo);
    };
  }, [url]);

  const canPlay = isSafeA2uiMediaUrl(url) && !!WebViewComp && !failed;
  const safeExternal = isSafeA2uiUrl(url);
  const safePoster = posterUrl && isSafeA2uiUrl(posterUrl, { allowDataImage: true }) ? posterUrl : "";

  if (!canPlay) {
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
          padding: space.sm,
          borderRadius: radius.sm,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.line,
          backgroundColor: colors.sunken,
        }}
      >
        <T variant="footnote" color="muted" style={{ flex: 1 }}>
          {description || "Video clip"}
        </T>
        {safeExternal && (
          <Button title="Open" icon={ExternalLink} variant="secondary" size="sm" onPress={() => openLink(url)} accessibilityLabel={`Open ${description || "video"}`} />
        )}
      </View>
    );
  }

  const escapedSrc = JSON.stringify(url);
  const escapedPoster = safePoster ? JSON.stringify(safePoster) : "null";
  const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><style>html,body{margin:0;padding:0;background:#000;width:100%;height:100%;overflow:hidden}video{width:100%;height:100%;object-fit:contain;display:block}</style></head><body><video id="v" controls playsinline preload="metadata"></video><script>const v=document.getElementById('v');v.src=${escapedSrc};const p=${escapedPoster};if(p)v.poster=p;v.addEventListener('play',()=>window.ReactNativeWebView&&window.ReactNativeWebView.postMessage('play'));v.addEventListener('error',()=>window.ReactNativeWebView&&window.ReactNativeWebView.postMessage('error'));</script></body></html>`;

  return (
    <View
      accessibilityLabel={`Video player ${description || ""}`}
      style={{
        borderRadius: radius.sm,
        overflow: "hidden",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.line,
        backgroundColor: colors.sunken,
      }}
    >
      <View style={{ width: "100%", height: 200, backgroundColor: "#000" }}>
        <WebViewComp
          ref={webRef}
          source={{ html }}
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction
          javaScriptEnabled
          onMessage={(ev: any) => {
            const msg = ev?.nativeEvent?.data;
            if (msg === "play") claimMobileMedia(pauseVideo);
            else if (msg === "error") setFailed(true);
          }}
          onError={() => setFailed(true)}
        />
      </View>
      {!!description && (
        <View style={{ padding: space.xs }}>
          <T variant="caption" color="muted">
            {description}
          </T>
        </View>
      )}
    </View>
  );
}

export function A2uiSurface(props: Props) {
  // A follow-up can delete a card while its message stays mounted. Retire its effects with it.
  if (props.surface.deleted) return null;
  const walletCard = props.surface.surfaceId.startsWith("payment_approval_") && props.surface.components.some(c => c.id === "payment_wallet");
  const card = <LiveA2uiSurface key={walletCard ? props.surface.surfaceId : undefined} {...props} walletCard={walletCard} />;
  return walletCard ? <FullTextScale.Provider value>{card}</FullTextScale.Provider> : card;
}

function LiveA2uiSurface({ chatId, surface, rich, walletCard, preview = false, previewResetKey, spaces: spacesProp, onOpenChat, onOpenSpace, onAction, onFunctionRpc, onPatchData }: Props & { walletCard: boolean }) {
  const theme = useTheme() as ReturnType<typeof useTheme> & { mono?: boolean };
  const { colors, dark } = theme;
  const isMono = Boolean(theme?.mono);
  const hairline = dark ? "rgba(255, 255, 255, 0.09)" : "rgba(24, 24, 38, 0.08)";
  const accentPrimaryBg = isMono ? (dark ? "#818CF8" : "#4F5D8C") : colors.accent;
  const accentPrimaryFg = isMono ? (dark ? "#0F1222" : "#FFFFFF") : colors.onAccent;
  const accentSoftBg = isMono
    ? (dark ? "rgba(129, 140, 248, 0.16)" : "rgba(79, 93, 140, 0.10)")
    : (dark ? "rgba(96, 165, 250, 0.14)" : "rgba(37, 99, 235, 0.08)");
  const accentRing = isMono ? (dark ? "rgba(129, 140, 248, 0.38)" : "rgba(79, 93, 140, 0.28)") : colors.accent;
  const editorialItalic = { fontFamily: "Lora", fontStyle: "italic" as const };
  const eyebrowStyle = { fontSize: 12, lineHeight: 16, fontWeight: "500" as const, letterSpacing: 0.1 };
  const cardShadow = {
    shadowColor: "#000",
    shadowOpacity: dark ? 0.24 : 0.06,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 2,
  };
  const bots = useBots();
  const storeSpaces = usePart?.("spaces") ?? [];
  const accessibleSpaces = spacesProp ?? storeSpaces;
  const screen = useWindowDimensions();
  const portrait = screen.height >= screen.width;
  const [dataModel, setDataModel] = useState<Record<string, unknown>>(() => structuredClone(surface.dataModel ?? {}));
  const dataModelRef = useRef<Record<string, unknown>>(dataModel);
  dataModelRef.current = dataModel;
  const [tabSelection, setTabSelection] = useState<Record<string, number>>({});
  const [openModalId, setOpenModalId] = useState<string | null>(null);
  const [openOptionSheetId, setOpenOptionSheetId] = useState<string | null>(null);
  const [stagedSheetValue, setStagedSheetValue] = useState<Record<string, string>>({});
  const [localDeckIndex, setLocalDeckIndex] = useState<Record<string, number>>({});
  const [localDeckStatus, setLocalDeckStatus] = useState<Record<string, string>>({});
  const [localCollapsibleOpen, setLocalCollapsibleOpen] = useState<Record<string, boolean>>({});
  const [deckReviewMode, setDeckReviewMode] = useState<Record<string, boolean>>({});
  const [deckWidths, setDeckWidths] = useState<Record<string, number>>({});
  const deckScrollRefs = useRef<Map<string, { scrollTo?: (opts: { x: number; animated?: boolean }) => void } | null>>(new Map());
  const prevDeckStatusesRef = useRef<Record<string, string[]>>({});
  const [choiceFilter, setChoiceFilter] = useState<Record<string, string>>({});
  const [choicePages, setChoicePages] = useState<Record<string, number>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [wallet, setWallet] = useState<WalletSheet | null>(null);
  const panel = wallet && walletCard && <WalletPanel {...wallet} />;
  const walletBusy = useRef(false);
  const [walletDone, setWalletDone] = useState(false);
  const confirmButtons = walletCard ? { width: "100%" as const, gap: space.sm } : { flexDirection: "row" as const, gap: 6 };
  const [optimisticButtons, setOptimisticButtons] = useState<Record<string, "sending" | "sent">>({});
  const [optimisticApprovals, setOptimisticApprovals] = useState<Record<string, "approved" | "rejected">>({});
  const [pendingConfirm, setPendingConfirm] = useState<
    Record<string, { prompt: string; confirmLabel: string; tone: "warning" | "negative"; optionId?: string }>
  >({});
  const [activeSchedule, setActiveSchedule] = useState<Record<string, string>>({});
  const [localSelections, setLocalSelections] = useState<Record<string, string>>({});
  const [localCheckDone, setLocalCheckDone] = useState<Record<string, boolean>>({});
  const [expandedReply, setExpandedReply] = useState<Record<string, boolean>>({});
  const [localDrafts, setLocalDrafts] = useState<Record<string, string>>({});
  const [localControlValues, setLocalControlValues] = useState<Record<string, unknown>>({});
  const [localActionRowStatus, setLocalActionRowStatus] = useState<Record<string, string>>({});
  const [localTriageStatus, setLocalTriageStatus] = useState<Record<string, { status: string; label?: string }>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [previewNotice, setPreviewNotice] = useState("");
  const [expandedDismissed, setExpandedDismissed] = useState(false);
  const handledCallsRef = useRef<Set<string>>(new Set());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const optimisticTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const sliderTimersRef = useRef<Map<string, { timer: ReturnType<typeof setTimeout>; flush: () => void }>>(new Map());
  const sliderOriginRef = useRef<Map<string, unknown>>(new Map());
  const scopedId = (id: string, scopePath: string) => `${id}@${scopePath}`;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      for (const timer of optimisticTimersRef.current.values()) clearTimeout(timer);
      optimisticTimersRef.current.clear();
      for (const entry of sliderTimersRef.current.values()) {
        clearTimeout(entry.timer);
        entry.flush();
      }
      sliderTimersRef.current.clear();
    };
  }, []);

  const copyTextValue = async (text: string, buttonId?: string): Promise<boolean> => {
    if (preview) {
      setPreviewNotice("Preview mode: clipboard writes are disabled.");
      return false;
    }
    await Clipboard.setStringAsync(text);
    haptic?.success?.();
    showToast?.("Copied", "success");
    if (buttonId) {
      setCopiedId(buttonId);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedId((cur) => (cur === buttonId ? null : cur)), 1500);
    }
    return true;
  };

  useEffect(() => {
    const next = structuredClone(surface.dataModel ?? {});
    dataModelRef.current = next;
    setDataModel(next);
    setOptimisticButtons((prev) => {
      const kept: Record<string, "sending" | "sent"> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (v === "sending") kept[k] = v;
        else {
          const timer = optimisticTimersRef.current.get(k);
          if (timer) {
            clearTimeout(timer);
            optimisticTimersRef.current.delete(k);
          }
        }
      }
      return kept;
    });
    setOptimisticApprovals({});
    setPendingConfirm({});
    setLocalActionRowStatus({});
    setLocalTriageStatus({});
    setLocalControlValues({});
    if (preview) {
      prevDeckStatusesRef.current = {};
      setTabSelection({});
      setOpenModalId(null);
      setOpenOptionSheetId(null);
      setStagedSheetValue({});
      setLocalDeckIndex({});
      setLocalDeckStatus({});
      setDeckReviewMode({});
      setChoiceFilter({});
      setActiveSchedule({});
      setLocalSelections({});
      setLocalCheckDone({});
      setExpandedReply({});
      setLocalDrafts({});
      setError("");
      setPreviewNotice("");
    }
  }, [surface.updatedAt, surface.surfaceId, preview, previewResetKey]);

  const byId = useMemo(() => {
    const m = new Map<string, A2uiComponent>();
    for (const c of surface.components ?? []) m.set(c.id, c);
    return m;
  }, [surface.components]);

  const unwrapCardId = (startId: string): string => {
    let curId = startId;
    const seen = new Set<string>();
    while (curId && !seen.has(curId)) {
      seen.add(curId);
      const c = byId.get(curId);
      if (c?.component === "Card" && typeof c.child === "string" && byId.has(c.child)) {
        curId = c.child;
        continue;
      }
      break;
    }
    return curId;
  };

  const sendFunctionRpc = async (payload: A2uiFunctionRpcPayload) => {
    if (preview) return null;
    if (onFunctionRpc) return onFunctionRpc(chatId, payload);
    return chatA2uiFunction(chatId, payload);
  };

  useEffect(() => {
    if (preview) return;
    const pending = surface.pendingRendererCalls ?? [];
    if (!pending.length) return;
    for (const call of pending) {
      if (!call?.functionCallId || handledCallsRef.current.has(call.functionCallId)) continue;
      handledCallsRef.current.add(call.functionCallId);
      void (async () => {
        const envelope = await executeRendererFunctionCall(
          { version: "1.0", callRendererFunction: call },
          {
            dataModel: surface.dataModel ?? {},
            surfaceCatalogId: surface.catalogId || A2UI_BASIC_CATALOG_ID,
            inlineCatalogs: surface.inlineCatalogs || [],
            themeMode: dark ? "dark" : "light",
            userActivated: false,
            handlers: {
              openUrl: (u) => {
                const spaceLink = parseSpaceDeepLink(u);
                if (spaceLink) {
                  handleOpenSpace(spaceLink.space, spaceLink.panel);
                  return;
                }
                if (isSafeA2uiUrl(u)) openLink(u);
              },
              openSpace: ({ space, panel }) => handleOpenSpace(space, panel),
              copyToClipboard: async (txt) => copyTextValue(txt),
            },
          },
        );
        try {
          await sendFunctionRpc({
            kind: "rendererFunctionResponse",
            surfaceId: surface.surfaceId,
            response: envelope.rendererFunctionResponse as { functionCallId: string; value?: unknown; error?: { code: string; message: string } },
          });
        } catch {
          // ignore if already settled
        }
      })();
    }
  }, [surface.pendingRendererCalls, surface.surfaceId, preview]);

  const updatePointer = (pointer: string | null, nextVal: unknown) => {
    if (!pointer) return;
    setDataModel((prev) => {
      try {
        const next = setDataAtPointer(prev, pointer, nextVal) as Record<string, unknown>;
        dataModelRef.current = next;
        return next;
      } catch {
        return prev;
      }
    });
  };

  const resolveDeckStepStatus = (
    step: Record<string, unknown>,
    idx: number,
    compKey: string,
    completedData: unknown,
    model: Record<string, unknown>,
    ctx: RenderCtx,
  ): string => {
    const stepId = String(step.id ?? idx);
    const stepStatusPtr = boundPathOf(step.status, ctx.scopePath);
    const mapStatus = (() => {
      if (Array.isArray(completedData) && completedData.includes(stepId)) return "done";
      if (completedData && typeof completedData === "object" && !Array.isArray(completedData)) {
        const v = (completedData as Record<string, unknown>)[stepId];
        if (typeof v === "string" && v.trim()) return v.trim();
        if (v === true) return "done";
      }
      return "";
    })();
    const localSt = localDeckStatus[`${compKey}:${stepId}`] || "";
    const rawStepStatus = step.status !== undefined ? resolveDynamicString(step.status, model, ctx).trim() : "";
    if (stepStatusPtr) {
      return rawStepStatus || mapStatus || localSt || "pending";
    }
    if (isCardDeckStepResolved(rawStepStatus)) return rawStepStatus;
    return mapStatus || localSt || rawStepStatus || "pending";
  };

  const persistPointerPatches = async (
    patches: Array<{ path: string; value: unknown }>,
    rollbackOverrides?: Record<string, unknown>,
  ): Promise<boolean> => {
    const valid = patches.filter((p) => typeof p.path === "string" && p.path.startsWith("/"));
    if (!valid.length) return true;
    const currentSnapshot = dataModelRef.current;
    const prevVals = valid.map((p) => ({
      path: p.path,
      prev: rollbackOverrides && p.path in rollbackOverrides
        ? rollbackOverrides[p.path]
        : getDataAtPointer(currentSnapshot, p.path, undefined),
      next: p.value,
    }));
    let nextSnapshot: Record<string, unknown> = currentSnapshot;
    try {
      for (const p of valid) {
        nextSnapshot = setDataAtPointer(nextSnapshot, p.path, p.value) as Record<string, unknown>;
      }
    } catch {
      return false;
    }
    dataModelRef.current = nextSnapshot;
    setDataModel(nextSnapshot);
    setError("");
    haptic?.tap?.();
    if (preview) return true;
    const payload: A2uiPatchDataPayload =
      valid.length === 1
        ? { surfaceId: surface.surfaceId, path: valid[0].path, value: valid[0].value }
        : { surfaceId: surface.surfaceId, patches: valid };
    try {
      if (onPatchData) await onPatchData(chatId, payload);
      else await chatA2uiPatchData(chatId, payload);
      return true;
    } catch (e) {
      setDataModel((cur) => {
        let rolled = cur;
        for (const item of prevVals) {
          if (JSON.stringify(getDataAtPointer(rolled, item.path, undefined)) !== JSON.stringify(item.next)) continue;
          try {
            rolled = setDataAtPointer(rolled, item.path, item.prev) as Record<string, unknown>;
          } catch {
            // ignore
          }
        }
        dataModelRef.current = rolled;
        return rolled;
      });
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
  };

  const persistPointerPatch = async (pointer: string | null, nextVal: unknown, rollbackVal?: { has: boolean; value: unknown }): Promise<boolean> => {
    if (!pointer) return true;
    return persistPointerPatches(
      [{ path: pointer, value: nextVal }],
      rollbackVal?.has ? { [pointer]: rollbackVal.value } : undefined,
    );
  };

  // Reconcile CardDeck active index when a live dataModel update resolves the currently active step.
  useEffect(() => {
    for (const comp of surface.components ?? []) {
      if (!comp || comp.component !== "CardDeck" || !Array.isArray(comp.steps)) continue;
      const steps = (comp.steps as Array<Record<string, unknown>>).filter((s) => Boolean(s) && typeof s === "object");
      if (steps.length === 0) continue;
      const ctx: RenderCtx = { scopePath: "" };
      const compKey = scopedId(comp.id, "");
      const activeIndexPtr = boundPathOf(comp.activeIndex, "");
      const completedPath =
        typeof comp.completedPath === "string" && comp.completedPath.startsWith("/") ? comp.completedPath : null;
      const completedData = completedPath ? getDataAtPointer(dataModel, completedPath, undefined) : null;
      const autoAdvance = comp.autoAdvance !== undefined ? resolveDynamicBoolean(comp.autoAdvance, dataModel, ctx) : true;
      const statuses = steps.map((step, idx) =>
        resolveDeckStepStatus(step, idx, compKey, completedData, dataModel, ctx),
      );
      const prevStatuses = prevDeckStatusesRef.current[compKey];
      prevDeckStatusesRef.current[compKey] = statuses;
      if (!prevStatuses || !autoAdvance || deckReviewMode[compKey]) continue;

      const rawActiveIdx = activeIndexPtr
        ? Math.trunc(resolveDynamicNumber(comp.activeIndex, dataModel, ctx))
        : compKey in localDeckIndex
          ? localDeckIndex[compKey]
          : comp.activeIndex !== undefined
            ? Math.trunc(resolveDynamicNumber(comp.activeIndex, dataModel, ctx))
            : 0;
      const clampedIdx = Math.max(0, Math.min(steps.length - 1, Number.isFinite(rawActiveIdx) ? rawActiveIdx : 0));
      const wasResolved = prevStatuses[clampedIdx] !== undefined && isCardDeckStepResolved(prevStatuses[clampedIdx]);
      const nowResolved = statuses[clampedIdx] !== undefined && isCardDeckStepResolved(statuses[clampedIdx]);
      if (!wasResolved && nowResolved) {
        const nextPending = findNextPendingCardDeckIndex(statuses, clampedIdx);
        if (nextPending >= 0 && nextPending !== clampedIdx) {
          if (activeIndexPtr) void persistPointerPatch(activeIndexPtr, nextPending);
          else setLocalDeckIndex((prev) => ({ ...prev, [compKey]: nextPending }));
          const measuredWidth = deckWidths[compKey] || Math.max(260, Math.min(screen.width - 40, 420));
          const slideGap = 10;
          const peekWidth = steps.length > 1 ? Math.max(18, Math.round(measuredWidth * 0.08)) : 0;
          const slideWidth = steps.length > 1 ? Math.max(220, measuredWidth - peekWidth - slideGap) : measuredWidth;
          const snapInterval = slideWidth + slideGap;
          const scroller = deckScrollRefs.current.get(compKey);
          if (scroller && typeof scroller.scrollTo === "function") {
            scroller.scrollTo({ x: nextPending * snapInterval, animated: true });
          }
        } else if (nextPending < 0 && statuses.every((st) => isCardDeckStepResolved(st))) {
          setDeckReviewMode((prev) => {
            if (!(compKey in prev)) return prev;
            const copy = { ...prev };
            delete copy[compKey];
            return copy;
          });
        }
      }
    }
  }, [dataModel, surface.components]);

  const scheduleSliderCommit = (key: string, fn: () => void, delayMs = 250) => {
    const existing = sliderTimersRef.current.get(key);
    if (existing) clearTimeout(existing.timer);
    const flush = () => {
      sliderTimersRef.current.delete(key);
      fn();
    };
    const timer = setTimeout(flush, delayMs);
    sliderTimersRef.current.set(key, { timer, flush });
  };

  const progressFillColor = (tone: unknown) => {
    if (tone === "positive") return "#10b981";
    if (tone === "warning") return "#f59e0b";
    if (tone === "negative") return colors.danger;
    if (tone === "neutral") return colors.muted;
    return colors.accent;
  };

  const scheduleTonePalette = (tone: unknown) => {
    if (tone === "lavender" || tone === "accent") {
      return dark
        ? { bg: "rgba(139, 92, 246, 0.16)", border: "rgba(139, 92, 246, 0.34)" }
        : { bg: "#F3EFFE", border: "#D5C6FA" };
    }
    if (tone === "sage" || tone === "positive") {
      return dark
        ? { bg: "rgba(16, 185, 129, 0.15)", border: "rgba(16, 185, 129, 0.34)" }
        : { bg: "#EAF8F0", border: "#B7E4C7" };
    }
    if (tone === "peach" || tone === "warning") {
      return dark
        ? { bg: "rgba(245, 158, 11, 0.16)", border: "rgba(245, 158, 11, 0.34)" }
        : { bg: "#FEF6E7", border: "#F4D399" };
    }
    if (tone === "negative") {
      return dark
        ? { bg: "rgba(239, 68, 68, 0.16)", border: "rgba(239, 68, 68, 0.34)" }
        : { bg: "#FDECEC", border: "#F4B4B4" };
    }
    return { bg: colors.sunken, border: colors.line };
  };

  const markOptimisticButton = (id: string, state: "sending" | "sent" | null) => {
    const existing = optimisticTimersRef.current.get(id);
    if (existing) {
      clearTimeout(existing);
      optimisticTimersRef.current.delete(id);
    }
    setOptimisticButtons((prev) => {
      if (state === null) {
        if (!(id in prev)) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      }
      return { ...prev, [id]: state };
    });
    if (state === "sent") {
      const timer = setTimeout(() => {
        optimisticTimersRef.current.delete(id);
        setOptimisticButtons((prev) => {
          if (prev[id] !== "sent") return prev;
          const copy = { ...prev };
          delete copy[id];
          return copy;
        });
      }, 1600);
      optimisticTimersRef.current.set(id, timer);
    }
  };

  const handleOpenSpace = (spaceRef: unknown, panelRaw?: unknown) => {
    if (preview) {
      setPreviewNotice("Preview mode: space navigation is disabled.");
      return;
    }
    const ref = typeof spaceRef === "string" ? spaceRef.trim() : "";
    if (!ref) {
      setError("Missing space target.");
      return;
    }
    const panel = typeof panelRaw === "string" && panelRaw.trim() ? panelRaw.trim() : undefined;
    const resolved = resolveAccessibleSpace(accessibleSpaces, ref);
    if (!resolved) {
      setError(`Space "${ref}" was not found or you don't have access to it.`);
      return;
    }
    setError("");
    (onOpenSpace ?? openSpace)(resolved.id, panel);
  };

  const triggerAction = async (
    comp: A2uiComponent,
    actionObj: any,
    ctx: RenderCtx,
    modelOverride?: Record<string, unknown>,
  ): Promise<boolean> => {
    if (!actionObj || typeof actionObj !== "object") return false;
    if (preview) {
      if (actionObj.functionCall) {
        const fnName = String(actionObj.functionCall["@call"] ?? "");
        if (fnName === "openUrl") setPreviewNotice("Preview mode: external links are disabled.");
        else if (fnName === "openSpace") setPreviewNotice("Preview mode: space navigation is disabled.");
        else if (fnName === "copyToClipboard") setPreviewNotice("Preview mode: clipboard writes are disabled.");
        else setPreviewNotice("Preview mode: host actions are disabled.");
      } else if (actionObj.event) {
        setPreviewNotice("Preview mode: actions run locally without messaging a bot.");
      }
      return false;
    }
    const activeModel = modelOverride ?? dataModelRef.current;
    if (actionObj.functionCall) {
      const fn = actionObj.functionCall as { "@call": string; catalogId?: string; args?: Record<string, unknown> };
      const fnName = fn["@call"];
      const catalogId = fn.catalogId || comp["@catalogId"] || surface.catalogId || A2UI_BASIC_CATALOG_ID;
      if (fnName === "openUrl") {
        const url = resolveDynamicString(fn.args?.url, activeModel, ctx);
        const spaceLink = parseSpaceDeepLink(url);
        if (spaceLink) {
          handleOpenSpace(spaceLink.space, spaceLink.panel);
          return true;
        }
        if (isSafeA2uiUrl(url)) openLink(url);
        return true;
      }
      if (fnName === "openSpace") {
        const rawSpace = resolveDynamicValue(fn.args?.space, activeModel, ctx);
        const rawPanel = fn.args?.panel !== undefined ? resolveDynamicValue(fn.args.panel, activeModel, ctx) : undefined;
        handleOpenSpace(rawSpace, rawPanel);
        return true;
      }
      if (fnName === "copyToClipboard") {
        const text = resolveDynamicString(fn.args?.text, activeModel, ctx);
        try {
          await copyTextValue(text, comp.id);
          setError("");
          return true;
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not copy to clipboard.");
          return false;
        }
      }
      const found = lookupCatalogFunction(fnName, catalogId, {
        surfaceCatalogId: surface.catalogId || A2UI_BASIC_CATALOG_ID,
        inlineCatalogs: surface.inlineCatalogs || [],
      });
      if (!found || found.def.allowedCallers === "rendererOnly") {
        setError(`Function "${fnName}" is not callable on the agent.`);
        return false;
      }
      if (busyId) return false;
      const resolvedArgs: Record<string, unknown> = {};
      if (fn.args && typeof fn.args === "object") {
        for (const [k, v] of Object.entries(fn.args)) {
          resolvedArgs[k] = resolveDynamicValue(v, activeModel, ctx);
        }
      }
      const callId = `${surface.surfaceId}:${comp.id}:${fnName}:${Date.now()}`;
      setBusyId(comp.id);
      markOptimisticButton(comp.id, "sending");
      setError("");
      haptic?.tap?.();
      try {
        await sendFunctionRpc({
          kind: "callAgentFunction",
          surfaceId: surface.surfaceId,
          functionCallId: callId,
          callFunction: { "@call": fnName, catalogId, args: resolvedArgs },
          ...(surface.sendDataModel ? { dataModel: activeModel } : {}),
        });
        markOptimisticButton(comp.id, "sent");
        haptic?.success?.();
        return true;
      } catch (e) {
        markOptimisticButton(comp.id, null);
        setError(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        setBusyId(null);
      }
    }
    if (!actionObj.event || busyId || walletBusy.current || walletDone) return false;

    const checkErrors = evaluateChecks(comp, activeModel, ctx);
    if (checkErrors.length) {
      setError(checkErrors[0]);
      return false;
    }

    const resolved = resolveActionEvent(actionObj, activeModel, ctx);
    if (!resolved) return false;
    const actionId = `${surface.surfaceId}:${comp.id}:${resolved.name}:${ctx.itemIndex ?? 0}`;
    const payload: A2uiActionPayload = {
      version: "1.0",
      surfaceId: surface.surfaceId,
      sourceComponentId: comp.id,
      name: resolved.name,
      actionId,
      ...(resolved.userMessage ? { userMessage: resolved.userMessage } : {}),
      timestamp: new Date().toISOString(),
      context: resolved.context,
      ...(surface.sendDataModel ? { dataModel: activeModel } : {}),
    };

    // Two presses can arrive before React commits the disabled state.
    walletBusy.current = walletCard;
    setBusyId(comp.id);
    markOptimisticButton(comp.id, "sending");
    setError("");
    haptic?.tap?.();
    try {
      if (onAction) await onAction(chatId, payload);
      else if (walletCard && resolved.name === "payment_wallet" && comp.id === resolved.name) {
        await reviewWallet(walletActions(chatId, payload), setWallet);
        // A burst can hit the underlying review button before the host replaces this card.
        setWalletDone(true);
        markOptimisticButton(comp.id, null);
        return true;
      } else if (isLinkReview(surface.surfaceId, comp.id, resolved.name)) {
        const result = await chatA2uiAction(chatId, { ...payload, context: { openOnDevice: true } });
        const url = linkReviewDestination(result);
        if (url) openLink(url);
        markOptimisticButton(comp.id, null);
        return true;
      } else {
        const result = await chatA2uiAction(chatId, payload, prompt => new Promise<boolean>(resolve => {
          Alert.alert("Run workflow?", prompt, [
            { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
            { text: "Run workflow", onPress: () => resolve(true) },
          ], { cancelable: true, onDismiss: () => resolve(false) });
        }));
        if (result === null) {
          markOptimisticButton(comp.id, null);
          return false;
        }
        if (walletCard && resolved.name === "payment_cancel") setWalletDone(true);
      }
      markOptimisticButton(comp.id, "sent");
      haptic?.success?.();
      return true;
    } catch (e) {
      markOptimisticButton(comp.id, null);
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      walletBusy.current = false;
      setBusyId(null);
    }
  };

  // Rich-cards-off mode OR unknown catalog/component fallback: plain text summary + interactive action buttons.
  const unsupported = hasUnsupportedA2uiComponent(surface);
  if (!rich || unsupported) {
    const summary = summarizeA2uiSurface({ ...surface, dataModel });
    return (
      <View
        accessible={!walletCard}
        accessibilityLabel={walletCard ? undefined : `Interactive UI ${surface.surfaceId}`}
        style={{
          backgroundColor: colors.sunken,
          borderRadius: radius.lg,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.line,
          padding: space.md,
          gap: space.sm,
        }}
      >
        {summary.lines.length > 0 ? (
          summary.lines.map((line, idx) => (
            <T key={idx} variant="footnote" color="muted">
              {line}
            </T>
          ))
        ) : (
          <T variant="footnote" color="muted">
            {`Interactive UI (${surface.surfaceId})`}
          </T>
        )}
        {summary.actions.length > 0 && (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            {summary.actions.map((act, idx) => {
              const comp = byId.get(act.componentId) ?? { id: act.componentId, component: "Button" };
              const fnName = (act.action?.functionCall as Record<string, unknown> | undefined)?.["@call"];
              const isClientNav = fnName === "openUrl" || fnName === "openSpace" || fnName === "copyToClipboard";
              const actCtx = { scopePath: act.scopePath, itemIndex: act.itemIndex };
              const confirmCfg = !isClientNav && !isNoopA2uiAction(act.action)
                ? resolveActionConfirmConfig(
                    {
                      confirm: act.confirm,
                      action: act.action,
                      label: act.label,
                      title: act.title || act.label,
                      id: act.componentId,
                      tone: act.tone,
                    },
                    dataModel,
                    actCtx,
                  )
                : null;
              const fbKey = `fallback:${scopedId(act.componentId, act.scopePath)}:${idx}`;
              const activeConfirm = pendingConfirm[fbKey];
              if (activeConfirm && confirmCfg) {
                const warnPal = metricTonePalette(activeConfirm.tone, colors, dark);
                return (
                  <View
                    key={`${act.componentId}-${idx}`}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: 8,
                      padding: 9,
                      borderRadius: 12,
                      borderWidth: 1,
                      borderColor: warnPal.border,
                      backgroundColor: warnPal.bg,
                      width: "100%",
                    }}
                  >
                    <T variant="caption" weight="600" style={{ flex: 1, minWidth: 110 }}>
                      {activeConfirm.prompt}
                    </T>
                    <View style={confirmButtons}>
                      <Button
                        title={activeConfirm.confirmLabel}
                        variant="primary"
                        size="sm"
                        style={{ borderRadius: 999 }}
                        loading={busyId === act.componentId}
                        disabled={busyId !== null || walletDone}
                        accessibilityLabel={activeConfirm.confirmLabel}
                        onPress={() => {
                          setPendingConfirm((prev) => {
                            const copy = { ...prev };
                            delete copy[fbKey];
                            return copy;
                          });
                          void triggerAction(comp, act.action, actCtx);
                        }}
                      />
                      <Button
                        title={walletCard ? "Keep request" : "Cancel"}
                        variant="secondary"
                        size="sm"
                        style={{ borderRadius: 999 }}
                        accessibilityLabel={walletCard ? "Keep request" : "Cancel confirmation"}
                        onPress={() =>
                          setPendingConfirm((prev) => {
                            const copy = { ...prev };
                            delete copy[fbKey];
                            return copy;
                          })
                        }
                      />
                    </View>
                  </View>
                );
              }
              return (
                <Button
                  key={`${act.componentId}-${idx}`}
                  title={copiedId === act.componentId ? "Copied" : act.label}
                  variant={act.variant === "primary" ? "primary" : "secondary"}
                  size="sm"
                  loading={busyId === act.componentId}
                  disabled={!isClientNav && (busyId !== null || walletDone)}
                  accessibilityLabel={act.label}
                  onPress={() => {
                    if (confirmCfg) {
                      setPendingConfirm((prev) => ({
                        ...prev,
                        [fbKey]: {
                          prompt: confirmCfg.prompt,
                          confirmLabel: confirmCfg.confirmLabel,
                          tone: confirmCfg.tone === "negative" ? "negative" : "warning",
                        },
                      }));
                      return;
                    }
                    void triggerAction(comp, act.action, actCtx);
                  }}
                />
              );
            })}
          </View>
        )}
        {panel}
        {!!error && (
          <T variant="footnote" color="danger">
            {error}
          </T>
        )}
      </View>
    );
  }

  const renderChildren = (children: unknown, ctx: RenderCtx, depth: number, itemStyle?: any): ReactNode => {
    const childCtx = ctx.isRoot ? { ...ctx, isRoot: false } : ctx;
    if (Array.isArray(children)) {
      return children.map((cid, idx) => (
        <View key={`${String(cid)}-${idx}`} style={itemStyle}>{renderNode(String(cid), childCtx, depth + 1)}</View>
      ));
    }
    if (children && typeof children === "object" && typeof (children as any).componentId === "string" && typeof (children as any).path === "string") {
      const tpl = children as { componentId: string; path: string };
      const arr = getDataAtPointer(dataModel, tpl.path, ctx.scopePath);
      if (!Array.isArray(arr)) return null;
      const base = tpl.path.startsWith("/")
        ? tpl.path.replace(/\/$/, "")
        : `${ctx.scopePath.replace(/\/$/, "")}/${tpl.path}`;
      return arr.slice(0, 50).map((_, idx) => (
        <View key={`${tpl.componentId}-${idx}`} style={itemStyle}>{renderNode(tpl.componentId, { ...childCtx, scopePath: `${base}/${idx}`, itemIndex: idx }, depth + 1)}</View>
      ));
    }
    return null;
  };

  const labelOfChild = (compId: string, ctx: RenderCtx): string => {
    const child = byId.get(compId);
    if (!child) return "";
    if (child.component === "Text") return resolveDynamicString(child.text, dataModel, ctx);
    if (child.component === "Row" && Array.isArray(child.children)) {
      return child.children.map((id) => labelOfChild(String(id), ctx)).filter(Boolean).join(" ");
    }
    return "";
  };

  const badgeTone = (t: unknown): "neutral" | "accent" | "success" | "warning" | "danger" => {
    if (t === "positive") return "success";
    if (t === "negative") return "danger";
    if (t === "warning") return "warning";
    if (t === "accent") return "accent";
    return "neutral";
  };

  const renderBotkinsComponent = (comp: A2uiComponent, ctx: RenderCtx, depth: number, flexStyle: any, a11yLabel?: string): ReactNode => {
    switch (comp.component) {
      case "BotAvatar": {
        const botId = comp.botId !== undefined ? resolveDynamicString(comp.botId, dataModel, ctx).trim() : "";
        const name = resolveDynamicString(comp.name, dataModel, ctx);
        const role = comp.role !== undefined ? resolveDynamicString(comp.role, dataModel, ctx) : "";
        const status = typeof comp.status === "string" ? comp.status : "";
        const expression = comp.expression !== undefined ? resolveDynamicString(comp.expression, dataModel, ctx).trim() : "";
        const stateProp = comp.state !== undefined ? resolveDynamicString(comp.state, dataModel, ctx).trim() : "";
        const animatedVal = comp.animated !== undefined ? resolveDynamicValue(comp.animated, dataModel, ctx) : undefined;
        const size = typeof comp.size === "string" ? comp.size : "md";
        const px = size === "sm" ? 32 : size === "lg" ? 64 : 44;
        const avatarState = resolveA2uiAvatarState({ expression, state: stateProp, status }) as AvatarState;
        const hasExplicitExpr = Boolean(expression || stateProp);
        const shouldAnimate = typeof animatedVal === "boolean"
          ? animatedVal
          : hasExplicitExpr
            ? avatarState !== "idle"
            : status === "working";
        const nameLower = name.trim().toLowerCase();
        const matchedBot =
          (botId ? bots.find((b) => b.id === botId) : undefined) ??
          (nameLower ? bots.find((b) => b.name.trim().toLowerCase() === nameLower) : undefined) ??
          { id: botId || nameLower || "bot" };
        const row = (
          <View accessibilityLabel={a11yLabel || name} style={[{ flexDirection: "row", alignItems: "center", gap: space.sm }, flexStyle]}>
            <BotAvatar bot={matchedBot} state={avatarState} size={px} animated={shouldAnimate} />
            <View style={{ flex: 1 }}>
              <T variant="footnote" weight="600">
                {name}
              </T>
              {!!role && (
                <T variant="caption" color="muted">
                  {role}
                </T>
              )}
            </View>
            {!!status && <Badge label={status} tone={status === "error" ? "danger" : status === "online" ? "success" : "accent"} />}
          </View>
        );
        if (comp.action) {
          return (
            <Tap
              accessibilityLabel={a11yLabel || name}
              disabled={busyId === comp.id}
              onPress={() => void triggerAction(comp, comp.action, ctx)}
              style={{ borderRadius: radius.md, padding: 4 }}
            >
              {row}
            </Tap>
          );
        }
        return row;
      }
      case "Badge":
      case "StatusBadge": {
        const label = resolveDynamicString(comp.label, dataModel, ctx);
        return <Badge label={label} tone={badgeTone(comp.tone)} wrap={walletCard} />;
      }
      case "Metric": {
        const label = resolveDynamicString(comp.label, dataModel, ctx);
        const value = resolveDynamicString(comp.value, dataModel, ctx);
        const note = comp.note !== undefined ? resolveDynamicString(comp.note, dataModel, ctx) : "";
        const delta = comp.delta !== undefined ? resolveDynamicString(comp.delta, dataModel, ctx) : "";
        const palette = metricTonePalette(comp.tone, colors, dark);
        return (
          <View
            accessibilityLabel={a11yLabel || `${label}: ${value}`}
            style={[
              {
                paddingHorizontal: 14,
                paddingVertical: 13,
                borderRadius: 14,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: palette.border,
                backgroundColor: palette.bg,
                gap: 4,
                minWidth: 0,
              },
              flexStyle,
            ]}
          >
            <T variant="caption" style={[{ color: palette.label }, editorialItalic, { fontWeight: "400" }]}>
              {label}
            </T>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, flexWrap: "wrap", minWidth: 0 }}>
              <T
                variant="headline"
                weight="700"
                style={{
                  flexShrink: 1,
                  minWidth: 0,
                  color: palette.figure,
                  fontSize: 24,
                  lineHeight: 28,
                  letterSpacing: -0.6,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {value}
              </T>
              {!!delta && <Badge label={delta} tone={badgeTone(comp.tone)} />}
            </View>
            {!!note && (
              <T variant="caption" style={[{ color: palette.label }, editorialItalic, { fontWeight: "400" }]}>
                {note}
              </T>
            )}
          </View>
        );
      }
      case "Progress": {
        const label = resolveDynamicString(comp.label, dataModel, ctx);
        const val = resolveDynamicNumber(comp.value, dataModel, ctx);
        const max = Math.max(1e-6, resolveDynamicNumber(comp.max, dataModel, ctx) || 100);
        const pct = Math.max(0, Math.min(100, (val / max) * 100));
        const valueLabel = comp.valueLabel !== undefined ? resolveDynamicString(comp.valueLabel, dataModel, ctx) : "";
        const note = comp.note !== undefined ? resolveDynamicString(comp.note, dataModel, ctx) : `${Math.round(pct)}%`;
        const rightText = valueLabel || note;
        const fill = progressFillColor(comp.tone);
        return (
          <View accessibilityLabel={a11yLabel || `${label} ${rightText}`} style={[{ gap: 5 }, flexStyle]}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
              <T variant="footnote" weight="600" style={{ flex: 1, minWidth: 0 }}>
                {label}
              </T>
              <T
                variant={valueLabel ? "footnote" : "caption"}
                weight={valueLabel ? "600" : undefined}
                color={valueLabel ? undefined : "muted"}
                style={{ fontVariant: ["tabular-nums"], flexShrink: 1, minWidth: 0, maxWidth: "50%", textAlign: "right" }}
              >
                {rightText}
              </T>
            </View>
            <View style={{ height: 7, borderRadius: 99, backgroundColor: colors.sunken, overflow: "hidden" }}>
              <View style={{ height: "100%", width: `${pct}%`, borderRadius: 99, backgroundColor: fill }} />
            </View>
            {!!valueLabel && comp.note !== undefined && (
              <T variant="caption" color="muted">
                {note}
              </T>
            )}
          </View>
        );
      }
      case "Chart": {
        const kind = comp.kind === "line" ? "line" : "bar";
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const unit = comp.unit !== undefined ? resolveDynamicString(comp.unit, dataModel, ctx) : "";
        const rawItems = comp.items !== undefined ? resolveDynamicValue(comp.items, dataModel, ctx) : null;
        const rawLabels = comp.labels !== undefined ? resolveDynamicValue(comp.labels, dataModel, ctx) : null;
        const rawSeries = comp.series !== undefined ? resolveDynamicValue(comp.series, dataModel, ctx) : null;

        if (kind === "bar") {
          const items: Array<{ label: string; value: number }> = Array.isArray(rawItems)
            ? rawItems.map((it: any) => ({ label: String(it?.label ?? ""), value: Number(it?.value ?? 0) || 0 }))
            : Array.isArray(rawSeries) && rawSeries[0]?.values
              ? (rawSeries[0].values as number[]).map((v, idx) => ({
                  label: Array.isArray(rawLabels) && rawLabels[idx] !== undefined ? String(rawLabels[idx]) : `#${idx + 1}`,
                  value: Number(v) || 0,
                }))
              : [];
          const maxVal = Math.max(1, ...items.map((i) => Math.abs(i.value)));
          return (
            <View
              accessibilityLabel={a11yLabel || title || "Bar chart"}
              style={[
                {
                  padding: space.sm,
                  borderRadius: radius.sm,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: colors.line,
                  backgroundColor: colors.sunken,
                  gap: 6,
                },
                flexStyle,
              ]}
            >
              {!!title && (
                <T variant="footnote" weight="600">
                  {title}
                </T>
              )}
              {items.map((item, idx) => (
                <View key={`${item.label}-${idx}`} style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                  <T variant="caption" color="muted" style={{ width: 68 }} numberOfLines={1}>
                    {item.label}
                  </T>
                  <View style={{ flex: 1, minWidth: 24, height: 8, borderRadius: 99, backgroundColor: colors.line, overflow: "hidden" }}>
                    <View style={{ height: "100%", width: `${Math.max(2, (Math.abs(item.value) / maxVal) * 100)}%`, backgroundColor: colors.accent }} />
                  </View>
                  <T variant="caption" weight="600" numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, maxWidth: "40%", fontVariant: ["tabular-nums"] }}>
                    {`${item.value}${unit ? ` ${unit}` : ""}`}
                  </T>
                </View>
              ))}
            </View>
          );
        }

        const seriesList: Array<{ name: string; values: number[] }> = Array.isArray(rawSeries)
          ? rawSeries.map((s: any, idx: number) => ({
              name: String(s?.name ?? `Series ${idx + 1}`),
              values: Array.isArray(s?.values) ? s.values.map((v: any) => Number(v) || 0) : [],
            }))
          : Array.isArray(rawItems)
            ? [{ name: title || "Value", values: rawItems.map((it: any) => Number(it?.value ?? 0) || 0) }]
            : [];
        const labels: string[] = Array.isArray(rawLabels)
          ? rawLabels.map(String)
          : Array.isArray(rawItems)
            ? rawItems.map((it: any) => String(it?.label ?? ""))
            : [];
        const allVals = seriesList.flatMap((s) => s.values);
        const minV = allVals.length ? Math.min(...allVals) : 0;
        const maxV = allVals.length ? Math.max(...allVals) : 1;
        const span = Math.max(1e-6, maxV - minV);
        const W = 280;
        const H = 110;
        const PAD = 12;
        const palette = [colors.accent, "#10b981", "#f59e0b", "#6366f1"];
        return (
          <View
            accessibilityLabel={a11yLabel || title || "Line chart"}
            style={[
              {
                padding: space.sm,
                borderRadius: radius.sm,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: colors.line,
                backgroundColor: colors.sunken,
                gap: 6,
              },
              flexStyle,
            ]}
          >
            {!!title && (
              <T variant="footnote" weight="600">
                {title}
              </T>
            )}
            <Svg width="100%" height={H} viewBox={`0 0 ${W} ${H}`}>
              <Line x1={PAD} y1={H - PAD} x2={W - PAD} y2={H - PAD} stroke={colors.line} strokeWidth={1} />
              {seriesList.map((s, si) => {
                const count = Math.max(1, s.values.length - 1);
                const pts = s.values
                  .map((v, i) => {
                    const x = PAD + (i / count) * (W - PAD * 2);
                    const y = H - PAD - ((v - minV) / span) * (H - PAD * 2);
                    return `${x.toFixed(1)},${y.toFixed(1)}`;
                  })
                  .join(" ");
                const stroke = palette[si % palette.length];
                return (
                  <View key={s.name}>
                    <Polyline fill="none" stroke={stroke} strokeWidth={2.2} points={pts} />
                    {s.values.map((v, i) => {
                      const x = PAD + (i / count) * (W - PAD * 2);
                      const y = H - PAD - ((v - minV) / span) * (H - PAD * 2);
                      return <Circle key={i} cx={x} cy={y} r={3} fill={stroke} />;
                    })}
                  </View>
                );
              })}
            </Svg>
            {labels.length > 0 && (
              <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 4 }}>
                {labels.map((l, i) => (
                  <T
                    key={`${l}-${i}`}
                    variant="caption"
                    color="muted"
                    numberOfLines={1}
                    style={{ flexShrink: 1, minWidth: 0, textAlign: i === 0 ? "left" : i === labels.length - 1 ? "right" : "center" }}
                  >
                    {l}
                  </T>
                ))}
              </View>
            )}
          </View>
        );
      }
      case "Table": {
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const emptyText = comp.emptyText !== undefined ? resolveDynamicString(comp.emptyText, dataModel, ctx) : "No rows";
        const colsRaw = resolveDynamicValue(comp.columns, dataModel, ctx);
        const rowsRaw = resolveDynamicValue(comp.rows, dataModel, ctx);
        const { columns, rows, maxLens, compactFirst, weights } = normalizeA2uiTable(colsRaw, rowsRaw);
        const colCount = Math.max(columns.length, rows.reduce((m, r) => Math.max(m, r.length), 0));
        // Portrait: stack the data as label/value groups. Landscape: the matrix.
        const stacked = portrait ? stackA2uiTable(columns, rows) : null;
        if (stacked && rows.length > 0) {
          return (
            <View accessibilityLabel={a11yLabel || title || "Table"} style={[{ gap: 2 }, flexStyle]}>
              {!!title && (
                <T variant="caption" color="muted" style={[eyebrowStyle, { marginBottom: 4 }]}>
                  {title}
                </T>
              )}
              {stacked.map((group, gi) => (
                <View
                  key={gi}
                  style={{
                    borderTopWidth: gi > 0 ? StyleSheet.hairlineWidth : 0,
                    borderTopColor: hairline,
                    paddingVertical: 12,
                    gap: 6,
                  }}
                >
                  <T variant="footnote" weight="600">
                    {group.title}
                  </T>
                  {group.items.map((item, ii) => (
                    <View key={ii} style={{ flexDirection: "row", gap: space.sm, alignItems: "flex-start" }}>
                      <T variant="caption" color="muted" style={[{ width: "38%", minWidth: 84, fontWeight: "400" }, editorialItalic]}>
                        {item.label}
                      </T>
                      <T variant="footnote" style={{ flex: 1, minWidth: 0 }}>
                        {item.value}
                      </T>
                    </View>
                  ))}
                </View>
              ))}
            </View>
          );
        }
        const horizontalScroll = colCount >= 4;
        const compactFirstWidth = Math.max(88, Math.min(132, Math.ceil((maxLens[0] || 8) * 8 + 20)));
        const cellStyleFor = (ci: number) => {
          if (horizontalScroll) {
            return {
              width: Math.max(96, Math.min(200, Math.ceil((maxLens[ci] || 8) * 7.5 + 24))),
              flexShrink: 0,
            } as const;
          }
          if (compactFirst && ci === 0) {
            return { width: compactFirstWidth, flexShrink: 0 } as const;
          }
          if (compactFirst && colCount === 2 && ci === 1) {
            return { flex: 1, minWidth: 0 } as const;
          }
          return { flex: weights[ci] ?? 1, minWidth: 0 } as const;
        };
        const tableBody = (
          <View>
            {columns.length > 0 && (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: space.sm,
                  paddingVertical: 10,
                  paddingHorizontal: 2,
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: hairline,
                }}
              >
                {columns.map((c, idx) => (
                  <T key={`${c}-${idx}`} variant="caption" color="muted" style={{ ...eyebrowStyle, ...cellStyleFor(idx) }}>
                    {c}
                  </T>
                ))}
              </View>
            )}
            {rows.map((row, ri) => (
              <View
                key={ri}
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: space.sm,
                  paddingVertical: 12,
                  paddingHorizontal: 2,
                  borderBottomWidth: ri < rows.length - 1 ? StyleSheet.hairlineWidth : 0,
                  borderBottomColor: hairline,
                }}
              >
                {row.map((cell, ci) => {
                  const isMutedCol = ci > 0 && ci === row.length - 1 && colCount >= 3;
                  return (
                    <T
                      key={ci}
                      variant="footnote"
                      weight={compactFirst && ci === 0 ? "500" : undefined}
                      color={isMutedCol ? "muted" : undefined}
                      style={isMutedCol ? { ...cellStyleFor(ci), ...editorialItalic } : cellStyleFor(ci)}
                    >
                      {cell}
                    </T>
                  );
                })}
              </View>
            ))}
          </View>
        );
        return (
          <View
            accessibilityLabel={a11yLabel || title || "Table"}
            style={[{ gap: 4 }, flexStyle]}
          >
            {!!title && (
              <T variant="caption" color="muted" style={[eyebrowStyle, { paddingVertical: 2 }]}>
                {title}
              </T>
            )}
            {rows.length === 0 ? (
              <View style={{ paddingVertical: 10 }}>
                <T variant="caption" color="muted" style={[editorialItalic, { fontWeight: "400" }]}>
                  {emptyText}
                </T>
              </View>
            ) : horizontalScroll ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                {tableBody}
              </ScrollView>
            ) : (
              tableBody
            )}
          </View>
        );
      }
      case "TaskCard": {
        const title = resolveDynamicString(comp.title, dataModel, ctx);
        const summary = comp.summary !== undefined ? resolveDynamicString(comp.summary, dataModel, ctx) : "";
        const status = comp.status !== undefined ? resolveDynamicString(comp.status, dataModel, ctx) : "";
        const priority = typeof comp.priority === "string" ? comp.priority : "";
        const botName = comp.botName !== undefined ? resolveDynamicString(comp.botName, dataModel, ctx) : "";
        const due = comp.due !== undefined ? resolveDynamicString(comp.due, dataModel, ctx) : "";
        const actionLabel = comp.actionLabel !== undefined ? resolveDynamicString(comp.actionLabel, dataModel, ctx) : "Open";
        const optState = optimisticButtons[comp.id];
        return (
          <View
            accessibilityLabel={a11yLabel || title}
            style={[
              {
                padding: 14,
                borderRadius: 14,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: colors.line,
                backgroundColor: colors.sunken,
                gap: space.xs,
              },
              flexStyle,
            ]}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: space.xs }}>
              <T variant="body" weight="600" style={{ flexGrow: 1, flexShrink: 1, flexBasis: 160, minWidth: 0 }}>
                {title}
              </T>
              {!!priority && <Badge label={priority} tone={priority === "urgent" ? "danger" : priority === "high" ? "warning" : "neutral"} />}
              {!!status && <Badge label={status} tone="accent" />}
            </View>
            {!!summary && (
              <T variant="footnote" color="muted">
                {summary}
              </T>
            )}
            {(!!botName || !!due) && (
              <T variant="caption" color="muted">
                {[botName ? `Bot: ${botName}` : "", due ? `Due: ${due}` : ""].filter(Boolean).join(" · ")}
              </T>
            )}
            {typeof comp.child === "string" && renderNode(comp.child, ctx, depth + 1)}
            {!!comp.action && (
              <View style={{ alignItems: "flex-end", marginTop: 4, minWidth: 0 }}>
                <Button
                  title={optState === "sent" ? "Sent" : actionLabel}
                  icon={optState === "sent" ? Check : undefined}
                  variant="primary"
                  size="sm"
                  style={{ borderRadius: 999 }}
                  loading={busyId === comp.id || optState === "sending"}
                  disabled={busyId !== null}
                  onPress={() => void triggerAction(comp, comp.action, ctx)}
                  accessibilityLabel={actionLabel}
                />
              </View>
            )}
          </View>
        );
      }
      case "NutritionFacts": {
        const nf = resolveNutritionFacts(comp, dataModel, ctx);
        const ink = "#111111";
        const rule = (h: number) => <View style={{ height: h, backgroundColor: ink, marginVertical: h > 6 ? 4 : 2 }} />;
        const renderRow = (row: (typeof nf.nutrients)[number], i: number, kind: string) => (
          <View
            key={`${kind}-${i}`}
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "baseline",
              gap: 12,
              paddingVertical: 3,
              paddingLeft: row.indent * 16,
              borderBottomWidth: 1,
              borderBottomColor: ink,
            }}
          >
            <T variant="footnote" color={ink} style={{ flex: 1, minWidth: 0, fontVariant: ["tabular-nums"] }}>
              <T variant="footnote" color={ink} weight={row.bold ? "800" : undefined}>
                {row.name}
              </T>
              {row.amount ? ` ${row.amount}` : ""}
            </T>
            {!!row.dailyValue && (
              <T variant="footnote" color={ink} weight="800" style={{ fontVariant: ["tabular-nums"] }}>
                {row.dailyValue}
              </T>
            )}
          </View>
        );
        return (
          <View
            accessible
            accessibilityLabel={a11yLabel || `${nf.title}${nf.subtitle ? `: ${nf.subtitle}` : ""}, ${nf.calories} calories`}
            style={[
              {
                backgroundColor: "#ffffff",
                borderWidth: 1.5,
                borderColor: ink,
                borderRadius: ctx.isRoot ? 14 : 6,
                paddingHorizontal: 14,
                paddingTop: 10,
                paddingBottom: 12,
              },
              ctx.isRoot ? cardShadow : undefined,
              flexStyle,
            ]}
          >
            <T variant="headline" color={ink} weight="800" style={{ fontSize: 28, lineHeight: 32, fontWeight: "900" }}>
              {nf.title}
            </T>
            {!!nf.subtitle && (
              <T variant="footnote" color={ink}>
                {nf.subtitle}
              </T>
            )}
            {!!nf.servings && (
              <T variant="footnote" color={ink}>
                {nf.servings}
              </T>
            )}
            {!!nf.servingSize && (
              <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12, paddingTop: 2 }}>
                <T variant="body" color={ink} weight="800">
                  Serving size
                </T>
                <T variant="body" color={ink} weight="800" style={{ flexShrink: 1, minWidth: 0, textAlign: "right" }}>
                  {nf.servingSize}
                </T>
              </View>
            )}
            {rule(10)}
            <T variant="caption" color={ink} weight="800">
              Amount per serving
            </T>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-end", gap: 12 }}>
              <T variant="headline" color={ink} weight="800" style={{ fontSize: 22, fontWeight: "900" }}>
                Calories
              </T>
              <T variant="headline" color={ink} weight="800" style={{ flexShrink: 1, minWidth: 0, textAlign: "right", fontSize: 34, lineHeight: 38, fontWeight: "900", fontVariant: ["tabular-nums"] }}>
                {nf.calories}
              </T>
            </View>
            {rule(5)}
            <View style={{ borderBottomWidth: 1, borderBottomColor: ink, paddingVertical: 2 }}>
              <T variant="caption" color={ink} weight="800" style={{ textAlign: "right" }}>
                % Daily Value*
              </T>
            </View>
            {nf.nutrients.map((row, i) => renderRow(row, i, "nutrient"))}
            {nf.vitamins.length > 0 && rule(10)}
            {nf.vitamins.map((row, i) => renderRow(row, i, "vitamin"))}
            {rule(5)}
            <T variant="caption" color={ink} style={{ fontSize: 11, lineHeight: 15 }}>
              {nf.footnote ||
                "* The % Daily Value (DV) tells you how much a nutrient in a serving of food contributes to a daily diet. 2,000 calories a day is used for general nutrition advice."}
            </T>
          </View>
        );
      }
      case "ApprovalCard": {
        const title = resolveDynamicString(comp.title, dataModel, ctx);
        const summary = comp.summary !== undefined ? resolveDynamicString(comp.summary, dataModel, ctx) : "";
        const rawStatus = resolveDecisionStatus(surface, comp, dataModel, ctx);
        const optimisticStatus = optimisticApprovals[comp.id];
        const status = rawStatus === "pending" && optimisticStatus ? optimisticStatus : rawStatus;
        const risk = typeof comp.risk === "string" ? comp.risk : "";
        const approveLabel = comp.approveLabel !== undefined ? resolveDynamicString(comp.approveLabel, dataModel, ctx) : "Approve";
        const rejectLabel = comp.rejectLabel !== undefined ? resolveDynamicString(comp.rejectLabel, dataModel, ctx) : "Reject";
        const approvalPalette =
          status === "approved"
            ? metricTonePalette("positive", colors, dark)
            : status === "rejected"
              ? metricTonePalette("negative", colors, dark)
              : { bg: colors.sunken, border: status === "pending" ? colors.accent : colors.line, figure: colors.ink, label: colors.muted };
        const runApproval = (decision: "approved" | "rejected", actionObj: unknown) => {
          const decisionId = `${comp.id}:${decision === "approved" ? "approve" : "reject"}`;
          setOptimisticApprovals((prev) => ({ ...prev, [comp.id]: decision }));
          void triggerAction({ ...comp, id: decisionId }, actionObj, ctx).then((ok) => {
            if (!ok) {
              setOptimisticApprovals((prev) => {
                if (prev[comp.id] !== decision) return prev;
                const copy = { ...prev };
                delete copy[comp.id];
                return copy;
              });
            }
          });
        };
        return (
          <View
            accessibilityLabel={a11yLabel || title}
            style={[
              {
                padding: space.lg,
                borderRadius: radius.lg,
                backgroundColor: status === "pending" ? colors.raised : approvalPalette.bg,
                gap: space.md,
              },
              flexStyle,
            ]}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: space.xs }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexGrow: 1, flexShrink: 1, flexBasis: 160, minWidth: 0 }}>
                <ShieldAlert size={15} color={status === "approved" ? approvalPalette.figure : status === "rejected" ? approvalPalette.figure : colors.accent} />
                <T variant="body" weight="600" style={{ flex: 1, minWidth: 0 }}>
                  {title}
                </T>
              </View>
              {!!risk && <Badge label={`${risk} risk`} tone={risk === "high" ? "danger" : risk === "medium" ? "warning" : "success"} />}
              <Badge label={status} tone={status === "approved" ? "success" : status === "rejected" ? "danger" : "warning"} />
            </View>
            {!!summary && (
              <T variant="footnote" color="muted">
                {summary}
              </T>
            )}
            {typeof comp.child === "string" && renderNode(comp.child, ctx, depth + 1)}
            {status === "pending" && (!!comp.approveAction || !!comp.rejectAction) && (
              <View style={{ flexDirection: "row-reverse", flexWrap: "wrap", gap: space.sm, marginTop: 4 }}>
                {!!comp.approveAction && (
                  <Button
                    title={approveLabel}
                    variant="primary"
                    style={{ borderRadius: radius.pill, flexGrow: 1, minHeight: 48 }}
                    loading={busyId === `${comp.id}:approve`}
                    disabled={busyId !== null}
                    onPress={() => runApproval("approved", comp.approveAction)}
                    accessibilityLabel={approveLabel}
                  />
                )}
                {!!comp.rejectAction && (
                  <Button
                    title={rejectLabel}
                    variant="secondary"
                    style={{ borderRadius: radius.pill, flexGrow: 1, minHeight: 48 }}
                    loading={busyId === `${comp.id}:reject`}
                    disabled={busyId !== null}
                    onPress={() => runApproval("rejected", comp.rejectAction)}
                    accessibilityLabel={rejectLabel}
                  />
                )}
              </View>
            )}
          </View>
        );
      }
      case "ScheduleStrip": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const rawItems = resolveDynamicValue(comp.items, dataModel, ctx);
        const items = Array.isArray(rawItems) ? rawItems : [];
        const activePointer = boundPathOf(comp.activeId, ctx.scopePath);
        const resolvedActive =
          comp.activeId !== undefined
            ? resolveDynamicString(comp.activeId, dataModel, ctx)
            : (activeSchedule[compKey] ?? "");
        const selectTile = (tile: Record<string, unknown>, idx: number) => {
          const tileId = String(tile.id ?? idx);
          if (activePointer) void persistPointerPatch(activePointer, tileId);
          else setActiveSchedule((prev) => ({ ...prev, [compKey]: tileId }));
          const tileAction = tile.action ?? comp.action;
          if (tileAction && !isNoopA2uiAction(tileAction)) {
            const tileCtx = { ...ctx, itemIndex: idx };
            const actCopy =
              (tileAction as any).event
                ? {
                    ...(tileAction as any),
                    event: {
                      ...(tileAction as any).event,
                      context: {
                        ...((tileAction as any).event.context ?? {}),
                        id: tileId,
                        time: resolveDynamicString(tile.time, dataModel, tileCtx),
                        title: resolveDynamicString(tile.title, dataModel, tileCtx),
                      },
                    },
                  }
                : tileAction;
            void triggerAction({ ...comp, id: `${comp.id}:${tileId}` }, actCopy, tileCtx);
          }
        };
        return (
          <View accessibilityLabel={a11yLabel || title || "Schedule"} style={[{ gap: 8 }, flexStyle]}>
            {!!title && (
              <T variant="caption" color="muted" style={eyebrowStyle}>
                {title}
              </T>
            )}
            <ScrollView
              horizontal
              nestedScrollEnabled
              showsHorizontalScrollIndicator={false}
              style={{ maxWidth: "100%" }}
              contentContainerStyle={{ gap: 10 }}
            >
              {items.map((raw, idx) => {
                const tile = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
                const tileId = String(tile.id ?? idx);
                const time = resolveDynamicString(tile.time, dataModel, ctx);
                const tileTitle = resolveDynamicString(tile.title, dataModel, ctx);
                const duration = tile.duration !== undefined ? resolveDynamicString(tile.duration, dataModel, ctx) : "";
                const tag = tile.tag !== undefined ? resolveDynamicString(tile.tag, dataModel, ctx) : "";
                const active = resolvedActive === tileId;
                const isClash = tile.tone === "warning" || tile.tone === "peach" || tile.tone === "negative";
                const pal = scheduleTonePalette(tile.tone);
                const compactTile = Boolean(ctx.inDeck) || screen.width < 390;
                return (
                  <Tap
                    key={tileId}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={`${time} ${tileTitle}`}
                    onPress={() => selectTile(tile, idx)}
                    style={{
                      minWidth: compactTile ? 132 : 152,
                      maxWidth: compactTile ? 176 : 204,
                      paddingHorizontal: 13,
                      paddingVertical: 12,
                      borderRadius: 14,
                      borderWidth: active ? 1 : StyleSheet.hairlineWidth,
                      borderColor: active ? accentRing : isClash ? pal.border : hairline,
                      backgroundColor: active ? accentSoftBg : isClash ? pal.bg : "transparent",
                      gap: 4,
                    }}
                  >
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <T variant="caption" numberOfLines={1} style={[{ flexShrink: 1, minWidth: 0, color: active ? accentPrimaryBg : colors.muted, fontVariant: ["tabular-nums"], fontWeight: "400" }, editorialItalic]}>
                        {time}
                      </T>
                      {!!duration && (
                        <T variant="caption" color="muted" numberOfLines={1} style={[{ flexShrink: 0, fontVariant: ["tabular-nums"], fontWeight: "400" }, editorialItalic]}>
                          {duration}
                        </T>
                      )}
                    </View>
                    <T variant="footnote" weight="600" numberOfLines={2}>
                      {tileTitle}
                    </T>
                    {!!tag && (
                      <T variant="caption" color="muted" numberOfLines={1} style={[editorialItalic, { fontWeight: "400" }]}>
                        {tag}
                      </T>
                    )}
                  </Tap>
                );
              })}
            </ScrollView>
          </View>
        );
      }
      case "Checklist": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const itemsPointer = boundPathOf(comp.items, ctx.scopePath);
        const rawItems = resolveDynamicValue(comp.items, dataModel, ctx);
        const items = Array.isArray(rawItems)
          ? rawItems
              .map((raw, srcIdx) => ({ item: raw as Record<string, unknown>, srcIdx }))
              .filter(({ item }) => item && typeof item === "object")
          : [];
        const isItemDone = (item: Record<string, unknown>, srcIdx: number) => {
          const itemId = String(item.id ?? srcIdx);
          const rawDone = item.checked ?? item.done;
          if (itemsPointer) return resolveDynamicBoolean(rawDone, dataModel, ctx);
          const localKey = `${compKey}:${itemId}`;
          return localKey in localCheckDone ? localCheckDone[localKey] : resolveDynamicBoolean(rawDone, dataModel, ctx);
        };
        const checkedCount = items.filter(({ item, srcIdx }) => isItemDone(item, srcIdx)).length;
        const toggleItem = (item: Record<string, unknown>, srcIdx: number) => {
          const itemId = String(item.id ?? srcIdx);
          const curChecked = isItemDone(item, srcIdx);
          const nextChecked = !curChecked;
          const itemPtr = boundPathOf(item.checked ?? item.done, ctx.scopePath);
          const fieldName = "done" in item ? "done" : "checked" in item ? "checked" : "done";
          const targetPtr = itemPtr || (itemsPointer ? `${itemsPointer}/${srcIdx}/${fieldName}` : null);
          if (targetPtr) void persistPointerPatch(targetPtr, nextChecked);
          else setLocalCheckDone((prev) => ({ ...prev, [`${compKey}:${itemId}`]: nextChecked }));
        };
        return (
          <View accessibilityLabel={a11yLabel || title || "Checklist"} style={[{ gap: 6 }, flexStyle]}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              {!!title && (
                <T variant="caption" color="muted" style={[eyebrowStyle, { flex: 1, minWidth: 0 }]}>
                  {title}
                </T>
              )}
              <Badge label={`${checkedCount}/${items.length}`} tone={checkedCount === items.length && items.length > 0 ? "success" : "accent"} />
            </View>
            <View>
              {items.map(({ item, srcIdx }, listIdx) => {
                const itemId = String(item.id ?? srcIdx);
                const label = resolveDynamicString(item.label ?? item.title, dataModel, ctx);
                const note = item.note !== undefined ? resolveDynamicString(item.note, dataModel, ctx) : "";
                const checked = isItemDone(item, srcIdx);
                const pill = item.pill !== undefined ? resolveDynamicString(item.pill, dataModel, ctx) : "";
                const itemAction = item.action ?? item.pillAction ?? comp.action;
                const actionLabel = item.actionLabel !== undefined ? resolveDynamicString(item.actionLabel, dataModel, ctx) : "";
                const triggerChecklistAction = (act: unknown) => {
                  const mergedAct =
                    act && typeof act === "object" && (act as any).event
                      ? {
                          ...(act as any),
                          event: {
                            ...(act as any).event,
                            context: { ...((act as any).event.context ?? {}), itemId, label, done: checked },
                          },
                        }
                      : act;
                  void triggerAction({ ...comp, id: `${comp.id}:${itemId}` }, mergedAct, { ...ctx, itemIndex: srcIdx });
                };
                return (
                  <View
                    key={itemId}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      paddingHorizontal: 2,
                      paddingVertical: 12,
                      borderTopWidth: listIdx > 0 ? StyleSheet.hairlineWidth : 0,
                      borderTopColor: hairline,
                      opacity: checked ? 0.65 : 1,
                    }}
                  >
                    <Tap
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked }}
                      accessibilityLabel={label}
                      onPress={() => toggleItem(item, srcIdx)}
                      style={{ flexDirection: "row", alignItems: "center", gap: 11, flex: 1, minWidth: 0 }}
                    >
                      <View
                        style={{
                          width: 21,
                          height: 21,
                          borderRadius: 6,
                          borderWidth: 1.5,
                          borderColor: checked ? accentPrimaryBg : hairline,
                          backgroundColor: checked ? accentPrimaryBg : "transparent",
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        {checked && (
                          <Svg width={13} height={13} viewBox="0 0 12 12">
                            <Polyline
                              points="2.2,6.2 4.8,8.8 9.8,3.4"
                              fill="none"
                              stroke={accentPrimaryFg}
                              strokeWidth={2.2}
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </Svg>
                        )}
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <T
                          variant="footnote"
                          weight="500"
                          style={{
                            color: checked ? colors.muted : colors.ink,
                            textDecorationLine: checked ? "line-through" : "none",
                          }}
                        >
                          {label}
                        </T>
                        {!!note && (
                          <T variant="caption" color="muted" style={[editorialItalic, { fontWeight: "400" }]}>
                            {note}
                          </T>
                        )}
                      </View>
                    </Tap>
                    {!!actionLabel && itemAction ? (
                      <View style={{ flexShrink: 1, minWidth: 0, maxWidth: "45%", alignItems: "flex-end" }}>
                        <Button
                          title={actionLabel}
                          variant="secondary"
                          size="sm"
                          style={{ borderRadius: 999 }}
                          disabled={busyId !== null}
                          onPress={() => triggerChecklistAction(itemAction)}
                          accessibilityLabel={actionLabel}
                        />
                      </View>
                    ) : !!pill &&
                      (item.pillAction ? (
                        <View style={{ flexShrink: 1, minWidth: 0, maxWidth: "45%", alignItems: "flex-end" }}>
                          <Button
                            title={pill}
                            variant="secondary"
                            size="sm"
                            style={{ borderRadius: 999 }}
                            disabled={busyId !== null}
                            onPress={() => triggerChecklistAction(item.pillAction)}
                            accessibilityLabel={pill}
                          />
                        </View>
                      ) : (
                        <View style={{ flexShrink: 1, minWidth: 0, maxWidth: "45%", alignItems: "flex-end" }}>
                          <Badge label={pill} tone={badgeTone(item.pillTone)} />
                        </View>
                      ))}
                  </View>
                );
              })}
            </View>
          </View>
        );
      }
      case "ActionRow": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const title = resolveDynamicString(comp.title, dataModel, ctx);
        const subtitle = comp.subtitle !== undefined ? resolveDynamicString(comp.subtitle, dataModel, ctx) : "";
        const badge = comp.badge !== undefined ? resolveDynamicString(comp.badge, dataModel, ctx) : "";
        const statusPointer = boundPathOf(comp.status, ctx.scopePath);
        const savedStatus = resolveDecisionStatus(surface, comp, dataModel, ctx);
        const status = statusPointer || savedStatus !== "pending" ? savedStatus : localActionRowStatus[compKey] || savedStatus;
        const resolvedLabel = comp.resolvedLabel !== undefined ? resolveDynamicString(comp.resolvedLabel, dataModel, ctx) : "";
        const iconName = comp.icon !== undefined ? resolveDynamicString(comp.icon, dataModel, ctx) : "";
        const IconComp = lookupIcon(iconName);
        const actions = Array.isArray(comp.actions) ? (comp.actions as Array<Record<string, unknown>>) : [];
        const rowPalette =
          status === "confirmed"
            ? metricTonePalette("positive", colors, dark)
            : { bg: colors.sunken, border: colors.line, figure: colors.ink, label: colors.muted };

        const resolveActLabel = (act: Record<string, unknown>) =>
          act.labelTemplate !== undefined
            ? interpolateA2uiTemplate(resolveDynamicString(act.labelTemplate, dataModel, ctx), dataModel, ctx)
            : resolveDynamicString(act.label, dataModel, ctx);

        const executeRowAction = (act: Record<string, unknown>, idx: number, bypassConfirm = false) => {
          const actId = String(act.id ?? idx);
          const actLabel = resolveActLabel(act);
          const nextStatus =
            typeof act.nextStatus === "string"
              ? act.nextStatus
              : typeof act.resolveStatus === "string"
                ? act.resolveStatus
                : /dismiss|cancel|skip|ignore|decline|reject/i.test(actLabel)
                  ? "dismissed"
                  : "confirmed";
          const confirmCfg = resolveActionConfirmConfig(
            {
              confirm: act.confirm,
              action: act.action,
              label: actLabel,
              title,
              id: actId,
              tone: typeof act.tone === "string" ? act.tone : undefined,
            },
            dataModel,
            ctx,
          );
          if (confirmCfg && !bypassConfirm) {
            setPendingConfirm((prev) => ({
              ...prev,
              [`${compKey}::${actId}`]: {
                prompt: confirmCfg.prompt,
                confirmLabel: confirmCfg.confirmLabel,
                tone: confirmCfg.tone === "negative" ? "negative" : "warning",
              },
            }));
            return;
          }
          setPendingConfirm((prev) => {
            const copy = { ...prev };
            delete copy[`${compKey}::${actId}`];
            delete copy[compKey];
            return copy;
          });
          if (statusPointer) void persistPointerPatch(statusPointer, nextStatus);
          else setLocalActionRowStatus((prev) => ({ ...prev, [compKey]: nextStatus }));
          const deckOutcome = nextStatus === "dismissed" ? "dismissed" : "confirmed";
          if (act.action && !isNoopA2uiAction(act.action)) {
            void triggerAction({ ...comp, id: `${comp.id}:${actId}` }, act.action, ctx).then((ok) => {
              if (!ok) {
                if (statusPointer) void persistPointerPatch(statusPointer, "pending");
                else {
                  setLocalActionRowStatus((prev) => {
                    const copy = { ...prev };
                    delete copy[compKey];
                    return copy;
                  });
                }
              } else {
                ctx.onDeckStepComplete?.(deckOutcome);
              }
            });
          } else {
            ctx.onDeckStepComplete?.(deckOutcome);
          }
        };

        const activeConfirmEntry = Object.entries(pendingConfirm).find(([k]) => k.startsWith(`${compKey}::`));

        return (
          <View
            accessibilityLabel={a11yLabel || title}
            style={[
              {
                paddingHorizontal: status === "confirmed" ? 12 : 2,
                paddingVertical: 12,
                borderRadius: status === "confirmed" ? 14 : 0,
                borderBottomWidth: status === "confirmed" ? 0 : StyleSheet.hairlineWidth,
                borderBottomColor: hairline,
                backgroundColor: status === "confirmed" ? rowPalette.bg : "transparent",
                gap: 8,
                opacity: status === "dismissed" ? 0.65 : 1,
              },
              flexStyle,
            ]}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              {IconComp && (
                <View
                  style={{
                    width: 30,
                    height: 30,
                    borderRadius: 9,
                    backgroundColor: accentSoftBg,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <IconComp size={15} color={accentPrimaryBg} />
                </View>
              )}
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <T variant="footnote" weight="600" style={{ flexShrink: 1 }}>
                    {title}
                  </T>
                  {!!badge && <Badge label={badge} tone={badgeTone(comp.badgeTone)} />}
                </View>
                {!!subtitle && (
                  <T variant="caption" color="muted" style={[editorialItalic, { fontWeight: "400" }]}>
                    {subtitle}
                  </T>
                )}
              </View>
              {status !== "pending" && (
                <View style={{ flexShrink: 1, minWidth: 0, maxWidth: "45%", alignItems: "flex-end" }}>
                  <Badge
                    label={resolvedLabel || (status === "confirmed" ? "Done" : "Dismissed")}
                    tone={status === "confirmed" ? "success" : "neutral"}
                  />
                </View>
              )}
            </View>
            {status === "pending" && !activeConfirmEntry && actions.length > 0 && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, justifyContent: "flex-end" }}>
                {actions.map((act, idx) => {
                  const actId = String(act.id ?? idx);
                  const actLabel = resolveActLabel(act);
                  const variant = act.variant === "primary" ? "primary" : act.variant === "borderless" ? "ghost" : "secondary";
                  return (
                    <Button
                      key={actId}
                      title={actLabel || "Action"}
                      variant={variant}
                      size="sm"
                      style={{ borderRadius: 999 }}
                      disabled={busyId !== null}
                      onPress={() => executeRowAction(act, idx, false)}
                      accessibilityLabel={actLabel || "Action"}
                    />
                  );
                })}
              </View>
            )}
            {status === "pending" && activeConfirmEntry && (() => {
              const [confirmKey, cfg] = activeConfirmEntry;
              const targetActId = confirmKey.slice(`${compKey}::`.length);
              const idx = actions.findIndex((a, i) => String(a.id ?? i) === targetActId);
              const targetAct = idx >= 0 ? actions[idx] : null;
              const warnPal = metricTonePalette(cfg.tone, colors, dark);
              return (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: 8,
                    padding: 9,
                    borderRadius: 12,
                    borderWidth: 1,
                    borderColor: warnPal.border,
                    backgroundColor: warnPal.bg,
                  }}
                >
                  <T variant="caption" weight="600" style={{ flex: 1, minWidth: 110 }}>
                    {cfg.prompt}
                  </T>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    <Button
                      title={cfg.confirmLabel}
                      variant="primary"
                      size="sm"
                      style={{ borderRadius: 999 }}
                      disabled={busyId !== null}
                      onPress={() => targetAct && executeRowAction(targetAct, idx, true)}
                      accessibilityLabel={cfg.confirmLabel}
                    />
                    <Button
                      title="Cancel"
                      variant="secondary"
                      size="sm"
                      style={{ borderRadius: 999 }}
                      onPress={() =>
                        setPendingConfirm((prev) => {
                          const copy = { ...prev };
                          delete copy[confirmKey];
                          return copy;
                        })
                      }
                      accessibilityLabel="Cancel confirmation"
                    />
                  </View>
                </View>
              );
            })()}
          </View>
        );
      }
      case "PipelineStepper": {
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const subtitle = comp.subtitle !== undefined ? resolveDynamicString(comp.subtitle, dataModel, ctx) : "";
        const rawSteps = resolveDynamicValue(comp.steps, dataModel, ctx);
        const steps = Array.isArray(rawSteps) ? rawSteps : [];
        return (
          <View
            accessibilityLabel={a11yLabel || title || "Pipeline"}
            style={[
              {
                padding: 12,
                borderRadius: 14,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: colors.line,
                backgroundColor: colors.sunken,
                gap: 10,
              },
              flexStyle,
            ]}
          >
            {(!!title || !!subtitle) && (
              <View style={{ gap: 2 }}>
                {!!title && (
                  <T variant="caption" weight="600" color="muted">
                    {title}
                  </T>
                )}
                {!!subtitle && (
                  <T variant="caption" color="muted">
                    {subtitle}
                  </T>
                )}
              </View>
            )}
            <View style={{ gap: 10 }}>
              {steps.map((raw, idx) => {
                const step = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
                const stepId = String(step.id ?? idx);
                const label = resolveDynamicString(step.label, dataModel, ctx);
                const sublabel = step.sublabel !== undefined ? resolveDynamicString(step.sublabel, dataModel, ctx) : "";
                const status = resolveDynamicString(step.status, dataModel, ctx) || "idle";
                const progress = step.progress !== undefined ? Math.max(0, Math.min(100, resolveDynamicNumber(step.progress, dataModel, ctx))) : null;
                const dotBg =
                  status === "done" ? "#10b981" : status === "failed" ? colors.danger : colors.surface;
                const dotBorder =
                  status === "done"
                    ? "#10b981"
                    : status === "running"
                      ? colors.accent
                      : status === "failed"
                        ? colors.danger
                        : colors.line;
                return (
                  <View key={stepId} style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
                    <View style={{ alignItems: "center", width: 22 }}>
                      <View
                        style={{
                          width: 22,
                          height: 22,
                          borderRadius: 999,
                          borderWidth: 2,
                          borderColor: dotBorder,
                          backgroundColor: dotBg,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        {status === "done" ? (
                          <Check size={12} color="#ffffff" />
                        ) : status === "failed" ? (
                          <X size={12} color="#ffffff" />
                        ) : (
                          <View
                            style={{
                              width: 7,
                              height: 7,
                              borderRadius: 999,
                              backgroundColor: status === "running" ? colors.accent : colors.muted,
                            }}
                          />
                        )}
                      </View>
                      {idx < steps.length - 1 && (
                        <View
                          style={{
                            width: 2,
                            flex: 1,
                            minHeight: 16,
                            marginTop: 3,
                            backgroundColor: status === "done" ? "#10b981" : colors.line,
                          }}
                        />
                      )}
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 2, paddingBottom: idx < steps.length - 1 ? 6 : 0 }}>
                      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: 6 }}>
                        <T variant="footnote" weight="600" style={{ flex: 1, flexShrink: 1 }}>
                          {label}
                        </T>
                        {progress !== null && (
                          <T variant="caption" color="muted" style={{ fontVariant: ["tabular-nums"] }}>
                            {`${Math.round(progress)}%`}
                          </T>
                        )}
                      </View>
                      {!!sublabel && (
                        <T variant="caption" color="muted">
                          {sublabel}
                        </T>
                      )}
                      {progress !== null && (
                        <View style={{ height: 4, borderRadius: 99, backgroundColor: colors.line, overflow: "hidden", marginTop: 3 }}>
                          <View
                            style={{
                              height: "100%",
                              width: `${progress}%`,
                              borderRadius: 99,
                              backgroundColor: status === "done" ? "#10b981" : status === "failed" ? colors.danger : colors.accent,
                            }}
                          />
                        </View>
                      )}
                    </View>
                  </View>
                );
              })}
            </View>
          </View>
        );
      }
      case "TriageList": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const itemsPointer = boundPathOf(comp.items, ctx.scopePath);
        const draftPrefix = typeof comp.draftPathPrefix === "string" ? comp.draftPathPrefix.replace(/\/$/, "") : "";
        const rawItems = resolveDynamicValue(comp.items, dataModel, ctx);
        const items = Array.isArray(rawItems)
          ? rawItems
              .map((raw, srcIdx) => ({ item: raw as Record<string, unknown>, srcIdx }))
              .filter(({ item }) => item && typeof item === "object")
          : [];
        const emptyText = comp.emptyText !== undefined ? resolveDynamicString(comp.emptyText, dataModel, ctx) : "All clear";

        const resolveTriageActLabel = (act: Record<string, unknown>) =>
          act.labelTemplate !== undefined
            ? interpolateA2uiTemplate(resolveDynamicString(act.labelTemplate, dataModel, ctx), dataModel, ctx)
            : resolveDynamicString(act.label, dataModel, ctx);

        const resolveRow = (item: Record<string, unknown>, srcIdx: number, act: Record<string, unknown>, actIdx: number, bypassConfirm = false) => {
          const itemId = String(item.id ?? srcIdx);
          const rowKey = `${compKey}:${itemId}`;
          const actId = String(act.id ?? actIdx);
          const actLabel = resolveTriageActLabel(act);
          const isReply = act.kind === "reply" || actId === "reply";
          if (isReply) {
            setExpandedReply((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }));
            return;
          }
          const confirmKey = `${rowKey}:${actId}`;
          const confirmCfg = resolveActionConfirmConfig(
            {
              confirm: act.confirm,
              action: act.action,
              label: actLabel,
              title: resolveDynamicString(item.title, dataModel, ctx),
              id: actId,
              tone: typeof act.tone === "string" ? act.tone : undefined,
            },
            dataModel,
            ctx,
          );
          if (confirmCfg && !bypassConfirm) {
            setPendingConfirm((prev) => ({
              ...prev,
              [confirmKey]: {
                prompt: confirmCfg.prompt,
                confirmLabel: confirmCfg.confirmLabel,
                tone: confirmCfg.tone === "negative" ? "negative" : "warning",
              },
            }));
            return;
          }
          setPendingConfirm((prev) => {
            const copy = { ...prev };
            delete copy[confirmKey];
            return copy;
          });
          const nextStatus =
            typeof act.nextStatus === "string"
              ? act.nextStatus
              : typeof act.resolveStatus === "string"
                ? act.resolveStatus
                : "resolved";
          const nextBadge =
            act.resolvedLabel !== undefined
              ? resolveDynamicString(act.resolvedLabel, dataModel, ctx)
              : actLabel;
          const statusPtr = boundPathOf(item.status, ctx.scopePath) || (itemsPointer ? `${itemsPointer}/${srcIdx}/status` : null);
          const badgePtr = itemsPointer ? `${itemsPointer}/${srcIdx}/resolvedLabel` : null;
          if (statusPtr) {
            const patches: Array<{ path: string; value: unknown }> = [{ path: statusPtr, value: nextStatus }];
            if (badgePtr) patches.push({ path: badgePtr, value: nextBadge });
            void persistPointerPatches(patches);
          } else {
            setLocalTriageStatus((prev) => ({ ...prev, [rowKey]: { status: nextStatus, label: nextBadge } }));
          }
          if (act.action && !isNoopA2uiAction(act.action)) {
            void triggerAction({ ...comp, id: `${comp.id}:${itemId}:${actId}` }, act.action, { ...ctx, itemIndex: srcIdx });
          }
        };

        return (
          <View accessibilityLabel={a11yLabel || title || "Triage list"} style={[{ gap: 4 }, flexStyle]}>
            {!!title && (
              <T variant="caption" color="muted" style={[eyebrowStyle, { marginBottom: 4 }]}>
                {title}
              </T>
            )}
            {items.length === 0 ? (
              <T variant="footnote" color="muted" style={editorialItalic}>
                {emptyText}
              </T>
            ) : (
              <View>
                {items.map(({ item, srcIdx }, listIdx) => {
                  const itemId = String(item.id ?? srcIdx);
                  const rowKey = `${compKey}:${itemId}`;
                  const itemTitle = resolveDynamicString(item.title, dataModel, ctx);
                  const subtitle = item.subtitle !== undefined ? resolveDynamicString(item.subtitle, dataModel, ctx) : "";
                  const meta = item.meta !== undefined ? resolveDynamicString(item.meta, dataModel, ctx) : "";
                  const avatar = item.avatar !== undefined ? resolveDynamicString(item.avatar, dataModel, ctx) : itemTitle.trim().slice(0, 2).toUpperCase();
                  const badge = item.badge !== undefined ? resolveDynamicString(item.badge, dataModel, ctx) : "";
                  const itemStatus = resolveDynamicString(item.status, dataModel, ctx) || localTriageStatus[rowKey]?.status || "open";
                  const resolvedLabel =
                    (item.resolvedLabel !== undefined ? resolveDynamicString(item.resolvedLabel, dataModel, ctx) : "") ||
                    localTriageStatus[rowKey]?.label ||
                    itemStatus;
                  const isResolved = itemStatus !== "open" && itemStatus !== "pending";
                  const rowActions = Array.isArray(item.actions) ? (item.actions as Array<Record<string, unknown>>) : [];
                  const replyCfg = item.reply && typeof item.reply === "object" ? (item.reply as Record<string, unknown>) : null;
                  const hasReplyActionBtn = rowActions.some((a, i) => a?.kind === "reply" || String(a?.id ?? i) === "reply");
                  const canReply = Boolean(replyCfg || item.replyAction || hasReplyActionBtn);
                  const replyOpen = Boolean(expandedReply[rowKey]);
                  const draftPointer =
                    boundPathOf(item.draft, ctx.scopePath) ||
                    (replyCfg ? boundPathOf(replyCfg.draft, ctx.scopePath) : null) ||
                    (draftPrefix ? `${draftPrefix}/${itemId}` : itemsPointer ? `${itemsPointer}/${srcIdx}/draft` : null);
                  const boundDraftVal = draftPointer
                    ? resolveDynamicString(
                        item.draft !== undefined && typeof item.draft === "object"
                          ? item.draft
                          : replyCfg?.draft !== undefined && typeof replyCfg.draft === "object"
                            ? replyCfg.draft
                            : { "@path": draftPointer },
                        dataModel,
                        ctx,
                      )
                    : resolveDynamicString(item.draft ?? replyCfg?.draft, dataModel, ctx);
                  const draftVal = rowKey in localDrafts ? localDrafts[rowKey] : boundDraftVal;
                  const pendingRowConfirm = Object.entries(pendingConfirm).find(([k]) => k.startsWith(`${rowKey}:`));
                  const avatarPal = metricTonePalette(item.avatarTone || "accent", colors, dark);
                  const replySendAction =
                    item.replyAction ??
                    replyCfg?.sendAction ??
                    rowActions.find((a, i) => a?.kind === "reply" || String(a?.id ?? i) === "reply")?.action;
                  const replyPlaceholder =
                    item.replyPlaceholder !== undefined
                      ? resolveDynamicString(item.replyPlaceholder, dataModel, ctx)
                      : replyCfg?.placeholder !== undefined
                        ? resolveDynamicString(replyCfg.placeholder, dataModel, ctx)
                        : "Write a quick reply...";
                  const replySendLabel =
                    item.replyActionLabel !== undefined
                      ? resolveDynamicString(item.replyActionLabel, dataModel, ctx)
                      : replyCfg?.sendLabel !== undefined
                        ? resolveDynamicString(replyCfg.sendLabel, dataModel, ctx)
                        : "Send";

                  const compactRow = Boolean(ctx.inDeck) || screen.width < 390;
                  const rowIndent = compactRow ? 0 : 42;
                  return (
                    <View
                      key={itemId}
                      style={{
                        paddingHorizontal: 2,
                        paddingVertical: 13,
                        borderTopWidth: listIdx > 0 ? StyleSheet.hairlineWidth : 0,
                        borderTopColor: hairline,
                        gap: 8,
                        opacity: isResolved ? 0.68 : 1,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
                        <View
                          style={{
                            width: 32,
                            height: 32,
                            borderRadius: 999,
                            backgroundColor: avatarPal.bg,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <T variant="caption" weight="700" style={{ color: avatarPal.figure }}>
                            {avatar}
                          </T>
                        </View>
                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                            <T variant="footnote" weight="600" numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>
                              {itemTitle}
                            </T>
                            {!!badge && (
                              <View style={{ flexShrink: 1, minWidth: 0, maxWidth: "40%" }}>
                                <Badge label={badge} tone={badgeTone(item.badgeTone)} />
                              </View>
                            )}
                            {!!meta && (
                              <T variant="caption" color="muted" numberOfLines={1} style={[{ fontVariant: ["tabular-nums"], flexShrink: 1, minWidth: 0, maxWidth: "40%", fontWeight: "400" }, editorialItalic]}>
                                {meta}
                              </T>
                            )}
                          </View>
                          {!!subtitle && (
                            <T variant="caption" color="muted" numberOfLines={1} style={[editorialItalic, { fontWeight: "400" }]}>
                              {subtitle}
                            </T>
                          )}
                        </View>
                      </View>
                      {isResolved ? (
                        <View style={{ paddingLeft: rowIndent }}>
                          <Badge label={resolvedLabel} tone={itemStatus === "flagged" ? "warning" : "success"} />
                        </View>
                      ) : pendingRowConfirm ? (() => {
                        const [cKey, cfg] = pendingRowConfirm;
                        const actId = cKey.slice(`${rowKey}:`.length);
                        const aIdx = rowActions.findIndex((a, i) => String(a.id ?? i) === actId);
                        const targetAct = aIdx >= 0 ? rowActions[aIdx] : null;
                        const warnPal = metricTonePalette(cfg.tone, colors, dark);
                        return (
                          <View
                            style={{
                              marginLeft: rowIndent,
                              padding: 9,
                              borderRadius: 12,
                              borderWidth: 1,
                              borderColor: warnPal.border,
                              backgroundColor: warnPal.bg,
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                              flexWrap: "wrap",
                              gap: 8,
                            }}
                          >
                            <T variant="caption" weight="600" style={{ flex: 1, minWidth: 110 }}>
                              {cfg.prompt}
                            </T>
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                              <Button
                                title={cfg.confirmLabel}
                                variant="primary"
                                size="sm"
                                style={{ borderRadius: 999 }}
                                disabled={busyId !== null}
                                onPress={() => targetAct && resolveRow(item, srcIdx, targetAct, aIdx, true)}
                                accessibilityLabel={cfg.confirmLabel}
                              />
                              <Button
                                title="Cancel"
                                variant="secondary"
                                size="sm"
                                style={{ borderRadius: 999 }}
                                onPress={() =>
                                  setPendingConfirm((prev) => {
                                    const copy = { ...prev };
                                    delete copy[cKey];
                                    return copy;
                                  })
                                }
                                accessibilityLabel="Cancel confirmation"
                              />
                            </View>
                          </View>
                        );
                      })() : (
                        <>
                          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingLeft: rowIndent }}>
                            {rowActions.map((act, aIdx) => {
                              const actId = String(act.id ?? aIdx);
                              const actLabel = resolveTriageActLabel(act);
                              const isReplyAct = act.kind === "reply" || actId === "reply";
                              return (
                                <Button
                                  key={actId}
                                  title={actLabel || "Action"}
                                  variant={isReplyAct && replyOpen ? "primary" : "secondary"}
                                  size="sm"
                                  style={{ borderRadius: 999 }}
                                  disabled={busyId !== null}
                                  onPress={() => resolveRow(item, srcIdx, act, aIdx, false)}
                                  accessibilityLabel={`${actLabel || "Action"} ${itemTitle}`}
                                />
                              );
                            })}
                            {Boolean(replyCfg || item.replyAction) && !hasReplyActionBtn && (
                              <Button
                                title={replyOpen ? "Close reply" : "Reply"}
                                variant={replyOpen ? "primary" : "secondary"}
                                size="sm"
                                style={{ borderRadius: 999 }}
                                onPress={() => setExpandedReply((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }))}
                                accessibilityLabel={`Reply to ${itemTitle}`}
                              />
                            )}
                          </View>
                          {canReply && replyOpen && (
                            <View style={{ paddingLeft: rowIndent, gap: 6 }}>
                              <TextInput
                                multiline
                                value={draftVal}
                                placeholder={replyPlaceholder}
                                placeholderTextColor={colors.muted}
                                onChangeText={(next) => {
                                  setLocalDrafts((prev) => ({ ...prev, [rowKey]: next }));
                                }}
                                onBlur={() => {
                                  if (rowKey in localDrafts && draftPointer) {
                                    const committed = localDrafts[rowKey];
                                    void persistPointerPatch(draftPointer, committed);
                                    setLocalDrafts((prev) => {
                                      if (!(rowKey in prev)) return prev;
                                      const copy = { ...prev };
                                      delete copy[rowKey];
                                      return copy;
                                    });
                                  }
                                }}
                                style={{
                                  borderRadius: radius.sm,
                                  borderWidth: StyleSheet.hairlineWidth,
                                  borderColor: colors.line,
                                  backgroundColor: colors.surface,
                                  color: colors.ink,
                                  paddingHorizontal: space.sm,
                                  paddingVertical: space.xs,
                                  minHeight: 62,
                                }}
                              />
                              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 6 }}>
                                <Button
                                  title="Cancel"
                                  variant="secondary"
                                  size="sm"
                                  style={{ borderRadius: 999 }}
                                  onPress={() => {
                                    setLocalDrafts((prev) => {
                                      if (!(rowKey in prev)) return prev;
                                      const copy = { ...prev };
                                      delete copy[rowKey];
                                      return copy;
                                    });
                                    setExpandedReply((prev) => ({ ...prev, [rowKey]: false }));
                                  }}
                                  accessibilityLabel="Cancel reply"
                                />
                                <Button
                                  title={replySendLabel}
                                  variant="primary"
                                  size="sm"
                                  style={{ borderRadius: 999 }}
                                  disabled={busyId !== null || !draftVal.trim()}
                                  onPress={() => {
                                    const finalDraft = draftVal;
                                    const patches: Array<{ path: string; value: unknown }> = [];
                                    if (draftPointer) patches.push({ path: draftPointer, value: finalDraft });
                                    const statusPtr = boundPathOf(item.status, ctx.scopePath) || (itemsPointer ? `${itemsPointer}/${srcIdx}/status` : null);
                                    if (statusPtr) patches.push({ path: statusPtr, value: "replied" });
                                    if (itemsPointer) patches.push({ path: `${itemsPointer}/${srcIdx}/resolvedLabel`, value: "Replied" });
                                    if (patches.length) void persistPointerPatches(patches);
                                    else setLocalTriageStatus((prev) => ({ ...prev, [rowKey]: { status: "replied", label: "Replied" } }));
                                    setLocalDrafts((prev) => {
                                      if (!(rowKey in prev)) return prev;
                                      const copy = { ...prev };
                                      delete copy[rowKey];
                                      return copy;
                                    });
                                    setExpandedReply((prev) => ({ ...prev, [rowKey]: false }));
                                    if (replySendAction && !isNoopA2uiAction(replySendAction)) {
                                      const sendAct =
                                        (replySendAction as any).event
                                          ? {
                                              ...(replySendAction as any),
                                              event: {
                                                ...(replySendAction as any).event,
                                                context: {
                                                  ...((replySendAction as any).event.context ?? {}),
                                                  id: itemId,
                                                  itemId,
                                                  title: itemTitle,
                                                  draft: finalDraft,
                                                },
                                              },
                                            }
                                          : replySendAction;
                                      void triggerAction({ ...comp, id: `${comp.id}:${itemId}:reply` }, sendAct, { ...ctx, itemIndex: srcIdx });
                                    }
                                  }}
                                  accessibilityLabel={`Send reply to ${itemTitle}`}
                                />
                              </View>
                            </View>
                          )}
                        </>
                      )}
                    </View>
                  );
                })}
              </View>
            )}
          </View>
        );
      }
      case "ControlGrid": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const tilesPointer = boundPathOf(comp.tiles, ctx.scopePath);
        const rawTiles = resolveDynamicValue(comp.tiles, dataModel, ctx);
        const tiles = Array.isArray(rawTiles)
          ? rawTiles
              .map((raw, srcIdx) => ({ tile: raw as Record<string, unknown>, srcIdx }))
              .filter(({ tile }) => tile && typeof tile === "object")
          : [];
        const rawScenes = comp.scenes !== undefined ? resolveDynamicValue(comp.scenes, dataModel, ctx) : null;
        const scenes = Array.isArray(rawScenes) ? rawScenes : [];
        const activeScenePtr = boundPathOf(comp.activeScene, ctx.scopePath);
        const activeScene = activeScenePtr
          ? resolveDynamicString(comp.activeScene, dataModel, ctx)
          : (localSelections[`${compKey}:scene`] ?? (comp.activeScene !== undefined ? resolveDynamicString(comp.activeScene, dataModel, ctx) : ""));
        const cols = typeof comp.columns === "number" && comp.columns >= 1 && comp.columns <= 3 ? comp.columns : 2;
        const compactGrid = Boolean(ctx.inDeck) || screen.width < 390;
        const effectiveCols = compactGrid ? Math.min(cols, 2) : cols;
        const tileWidth = effectiveCols === 1 ? "100%" : effectiveCols === 3 ? "31%" : "47%";
        const wideControlWidth = compactGrid ? "100%" : tileWidth;

        const tileValuePtr = (tile: Record<string, unknown>, srcIdx: number) =>
          boundPathOf(tile.value, ctx.scopePath) || (tilesPointer ? `${tilesPointer}/${srcIdx}/value` : null);

        const commitTileValue = (
          tile: Record<string, unknown>,
          srcIdx: number,
          nextVal: unknown,
          fireAction = true,
          rollbackVal?: { has: boolean; value: unknown },
        ) => {
          const tileId = String(tile.id ?? srcIdx);
          const tileKey = `${compKey}:${tileId}`;
          const ptr = tileValuePtr(tile, srcIdx);
          if (ptr) void persistPointerPatch(ptr, nextVal, rollbackVal);
          else setLocalControlValues((prev) => ({ ...prev, [tileKey]: nextVal }));
          if (fireAction && tile.action && !isNoopA2uiAction(tile.action)) {
            const act =
              (tile.action as any).event
                ? {
                    ...(tile.action as any),
                    event: {
                      ...(tile.action as any).event,
                      context: {
                        ...((tile.action as any).event.context ?? {}),
                        id: tileId,
                        value: nextVal,
                      },
                    },
                  }
                : tile.action;
            void triggerAction({ ...comp, id: `${comp.id}:${tileId}` }, act, { ...ctx, itemIndex: srcIdx });
          }
        };

        return (
          <View accessibilityLabel={a11yLabel || title || "Controls"} style={[{ gap: 10 }, flexStyle]}>
            {!!title && (
              <T variant="caption" weight="600" color="muted">
                {title}
              </T>
            )}
            {scenes.length > 0 && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {scenes.map((raw, sIdx) => {
                  const scene = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
                  const sceneId = String(scene.id ?? sIdx);
                  const sceneLabel = resolveDynamicString(scene.label, dataModel, ctx);
                  const isActive = activeScene === sceneId;
                  return (
                    <Tap
                      key={sceneId}
                      accessibilityRole="button"
                      accessibilityState={{ selected: isActive }}
                      accessibilityLabel={sceneLabel}
                      onPress={() => {
                        if (activeScenePtr) void persistPointerPatch(activeScenePtr, sceneId);
                        else setLocalSelections((prev) => ({ ...prev, [`${compKey}:scene`]: sceneId }));
                        if (scene.action && !isNoopA2uiAction(scene.action)) {
                          void triggerAction({ ...comp, id: `${comp.id}:scene:${sceneId}` }, scene.action, ctx);
                        }
                      }}
                      style={{
                        paddingHorizontal: 12,
                        paddingVertical: 6,
                        borderRadius: 999,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: isActive ? colors.accent : colors.line,
                        backgroundColor: isActive ? colors.accent : colors.sunken,
                      }}
                    >
                      <T variant="caption" weight="600" style={{ color: isActive ? colors.onAccent : colors.ink }}>
                        {sceneLabel}
                      </T>
                    </Tap>
                  );
                })}
              </View>
            )}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
              {tiles.map(({ tile, srcIdx }) => {
                const tileId = String(tile.id ?? srcIdx);
                const tileKey = `${compKey}:${tileId}`;
                const kind = typeof tile.kind === "string" ? tile.kind : "toggle";
                const label = resolveDynamicString(tile.label, dataModel, ctx);
                const subtitle = tile.subtitle !== undefined ? resolveDynamicString(tile.subtitle, dataModel, ctx) : "";
                const unit = tile.unit !== undefined ? resolveDynamicString(tile.unit, dataModel, ctx) : "";
                const tileTone = typeof tile.tone === "string" ? tile.tone : "accent";
                const iconName = tile.icon !== undefined ? resolveDynamicString(tile.icon, dataModel, ctx) : "";
                const IconComp = lookupIcon(iconName);
                const rawVal = tileKey in localControlValues ? localControlValues[tileKey] : resolveDynamicValue(tile.value, dataModel, ctx);
                const min = typeof tile.min === "number" ? tile.min : 0;
                const max = typeof tile.max === "number" ? tile.max : 100;
                const step = typeof tile.step === "number" && tile.step > 0 ? tile.step : 1;

                if (kind === "toggle" || kind === "confirmToggle") {
                  const isOn = Boolean(rawVal);
                  const confirmState = pendingConfirm[tileKey];
                  const isLockLike = /lock|unlock|door|alarm|security|disarm/i.test(`${tileId} ${label} ${(tile.action as any)?.event?.name || ""}`);
                  const needsConfirm =
                    kind === "confirmToggle" ||
                    Boolean(tile.confirm) ||
                    isLockLike ||
                    isDestructiveA2uiAction({ action: tile.action, label, title: subtitle, id: tileId });
                  const onLabel = tile.onLabel !== undefined ? resolveDynamicString(tile.onLabel, dataModel, ctx) : "On";
                  const offLabel = tile.offLabel !== undefined ? resolveDynamicString(tile.offLabel, dataModel, ctx) : "Off";

                  const handleToggle = (bypass = false) => {
                    const nextVal = !isOn;
                    const nextStateLabel = nextVal ? onLabel : offLabel;
                    if (needsConfirm && !bypass) {
                      const confirmCfg = resolveActionConfirmConfig(
                        {
                          confirm: tile.confirm || {
                            prompt: `Confirm changing ${label} to ${nextStateLabel}?`,
                            confirmLabel: nextStateLabel,
                            tone: tileTone === "negative" ? "negative" : "warning",
                          },
                          action: tile.action,
                          label: nextStateLabel,
                          title: label,
                          id: tileId,
                          tone: tileTone === "negative" ? "negative" : "warning",
                        },
                        dataModel,
                        ctx,
                      ) ?? {
                        prompt: `Confirm changing ${label} to ${nextStateLabel}?`,
                        confirmLabel: nextStateLabel,
                        tone: "warning" as const,
                      };
                      setPendingConfirm((prev) => ({
                        ...prev,
                        [tileKey]: {
                          prompt: confirmCfg.prompt,
                          confirmLabel: confirmCfg.confirmLabel,
                          tone: confirmCfg.tone === "negative" ? "negative" : "warning",
                        },
                      }));
                      return;
                    }
                    setPendingConfirm((prev) => {
                      const copy = { ...prev };
                      delete copy[tileKey];
                      return copy;
                    });
                    commitTileValue(tile, srcIdx, nextVal, true);
                  };

                  return (
                    <View
                      key={tileId}
                      style={{
                        width: tileWidth,
                        flexGrow: 1,
                        padding: 12,
                        borderRadius: 14,
                        borderWidth: 1,
                        borderColor: isOn ? colors.accent : colors.line,
                        backgroundColor: colors.sunken,
                        gap: 6,
                      }}
                    >
                      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                        {IconComp ? <IconComp size={15} color={colors.accent} /> : <View />}
                        <Tap
                          accessibilityRole="switch"
                          accessibilityState={{ checked: isOn }}
                          accessibilityLabel={label}
                          onPress={() => handleToggle(false)}
                          style={{
                            width: 38,
                            height: 22,
                            borderRadius: 999,
                            padding: 2,
                            backgroundColor: isOn ? colors.accent : colors.line,
                            justifyContent: "center",
                            alignItems: isOn ? "flex-end" : "flex-start",
                          }}
                        >
                          <View style={{ width: 18, height: 18, borderRadius: 999, backgroundColor: "#ffffff" }} />
                        </Tap>
                      </View>
                      <T variant="footnote" weight="600">
                        {label}
                      </T>
                      <T variant="caption" color="muted">
                        {subtitle || (isOn ? onLabel : offLabel)}
                      </T>
                      {confirmState && (
                        <View style={{ gap: 6, marginTop: 4 }}>
                          <T variant="caption" weight="600" color="danger">
                            {confirmState.prompt}
                          </T>
                          <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                            <Button
                              title={confirmState.confirmLabel}
                              variant="primary"
                              size="sm"
                              style={{ borderRadius: 999 }}
                              onPress={() => handleToggle(true)}
                              accessibilityLabel={confirmState.confirmLabel}
                            />
                            <Button
                              title="Cancel"
                              variant="secondary"
                              size="sm"
                              style={{ borderRadius: 999 }}
                              onPress={() =>
                                setPendingConfirm((prev) => {
                                  const copy = { ...prev };
                                  delete copy[tileKey];
                                  return copy;
                                })
                              }
                              accessibilityLabel="Cancel toggle"
                            />
                          </View>
                        </View>
                      )}
                    </View>
                  );
                }

                if (kind === "slider") {
                  const numVal = Number.isFinite(Number(rawVal)) ? Number(rawVal) : min;
                  const pct = max > min ? Math.max(0, Math.min(100, ((numVal - min) / (max - min)) * 100)) : 0;
                  const clamp = (n: number) => Math.max(min, Math.min(max, Math.round(n * 100) / 100));
                  const nudge = (delta: number) => {
                    const nextNum = clamp(numVal + delta);
                    const ptr = tileValuePtr(tile, srcIdx);
                    if (!sliderOriginRef.current.has(tileKey)) {
                      const initialVal = ptr ? getDataAtPointer(dataModelRef.current, ptr, undefined) : rawVal;
                      sliderOriginRef.current.set(tileKey, initialVal);
                    }
                    if (ptr) updatePointer(ptr, nextNum);
                    else setLocalControlValues((prev) => ({ ...prev, [tileKey]: nextNum }));
                    scheduleSliderCommit(
                      tileKey,
                      () => {
                        const hasOrigin = sliderOriginRef.current.has(tileKey);
                        const originVal = sliderOriginRef.current.get(tileKey);
                        sliderOriginRef.current.delete(tileKey);
                        commitTileValue(tile, srcIdx, nextNum, true, { has: hasOrigin, value: originVal });
                      },
                      250,
                    );
                  };
                  return (
                    <View
                      key={tileId}
                      style={{
                        width: wideControlWidth,
                        minWidth: 156,
                        flexGrow: 1,
                        padding: 12,
                        borderRadius: 14,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: colors.line,
                        backgroundColor: colors.sunken,
                        gap: 7,
                      }}
                    >
                      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                        <T variant="footnote" weight="600" style={{ flex: 1, minWidth: 0 }}>
                          {label}
                        </T>
                        <T variant="footnote" weight="700" numberOfLines={1} style={{ fontVariant: ["tabular-nums"], flexShrink: 1, minWidth: 0, maxWidth: "50%", textAlign: "right" }}>
                          {`${numVal}${unit}`}
                        </T>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Tap
                          accessibilityLabel={`Decrease ${label}`}
                          onPress={() => nudge(-step)}
                          style={{
                            width: 26,
                            height: 26,
                            borderRadius: 999,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: colors.line,
                            backgroundColor: colors.surface,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Minus size={13} color={colors.ink} />
                        </Tap>
                        <View style={{ flex: 1, height: 6, borderRadius: 99, backgroundColor: colors.line, overflow: "hidden" }}>
                          <View style={{ height: "100%", width: `${pct}%`, backgroundColor: colors.accent }} />
                        </View>
                        <Tap
                          accessibilityLabel={`Increase ${label}`}
                          onPress={() => nudge(step)}
                          style={{
                            width: 26,
                            height: 26,
                            borderRadius: 999,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: colors.line,
                            backgroundColor: colors.surface,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Plus size={13} color={colors.ink} />
                        </Tap>
                      </View>
                      {!!subtitle && (
                        <T variant="caption" color="muted">
                          {subtitle}
                        </T>
                      )}
                    </View>
                  );
                }

                if (kind === "stepper") {
                  const numVal = Number.isFinite(Number(rawVal)) ? Number(rawVal) : min;
                  const clamp = (n: number) => Math.max(min, Math.min(max, Math.round(n * 100) / 100));
                  return (
                    <View
                      key={tileId}
                      style={{
                        width: wideControlWidth,
                        minWidth: 156,
                        flexGrow: 1,
                        padding: 12,
                        borderRadius: 14,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: colors.line,
                        backgroundColor: colors.sunken,
                        gap: 6,
                      }}
                    >
                      <T variant="footnote" weight="600">
                        {label}
                      </T>
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <Tap
                          accessibilityLabel={`Decrease ${label}`}
                          disabled={numVal <= min}
                          onPress={() => commitTileValue(tile, srcIdx, clamp(numVal - step), true)}
                          style={{
                            width: 28,
                            height: 28,
                            borderRadius: 999,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: colors.line,
                            backgroundColor: colors.surface,
                            alignItems: "center",
                            justifyContent: "center",
                            opacity: numVal <= min ? 0.4 : 1,
                          }}
                        >
                          <Minus size={14} color={colors.ink} />
                        </Tap>
                        <T
                          variant="headline"
                          weight="700"
                          numberOfLines={1}
                          adjustsFontSizeToFit
                          minimumFontScale={0.6}
                          style={{ fontVariant: ["tabular-nums"], flexShrink: 1, minWidth: 0, textAlign: "center" }}
                        >
                          {`${numVal}${unit}`}
                        </T>
                        <Tap
                          accessibilityLabel={`Increase ${label}`}
                          disabled={numVal >= max}
                          onPress={() => commitTileValue(tile, srcIdx, clamp(numVal + step), true)}
                          style={{
                            width: 28,
                            height: 28,
                            borderRadius: 999,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: colors.line,
                            backgroundColor: colors.surface,
                            alignItems: "center",
                            justifyContent: "center",
                            opacity: numVal >= max ? 0.4 : 1,
                          }}
                        >
                          <Plus size={14} color={colors.ink} />
                        </Tap>
                      </View>
                      {!!subtitle && (
                        <T variant="caption" color="muted">
                          {subtitle}
                        </T>
                      )}
                    </View>
                  );
                }

                // kind === "counter"
                const numVal = Number.isFinite(Number(rawVal)) ? Number(rawVal) : 0;
                const goal =
                  typeof tile.target === "number" && tile.target > 0
                    ? tile.target
                    : typeof tile.goal === "number" && tile.goal > 0
                      ? tile.goal
                      : typeof tile.max === "number" && tile.max > 0
                        ? tile.max
                        : null;
                const pct = goal ? Math.max(0, Math.min(100, (numVal / goal) * 100)) : 0;
                const incrementLabel =
                  tile.incrementLabel !== undefined ? resolveDynamicString(tile.incrementLabel, dataModel, ctx) : `+${step}${unit}`;
                const completePal = goal && numVal >= goal ? metricTonePalette("positive", colors, dark) : null;
                return (
                  <View
                    key={tileId}
                    style={{
                      width: tileWidth,
                      flexGrow: 1,
                      padding: 12,
                      borderRadius: 14,
                      borderWidth: 1,
                      borderColor: completePal ? completePal.border : colors.line,
                      backgroundColor: completePal ? completePal.bg : colors.sunken,
                      gap: 7,
                    }}
                  >
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <T variant="footnote" weight="600" style={{ flex: 1, minWidth: 0 }}>
                        {label}
                      </T>
                      <T variant="caption" weight="700" numberOfLines={1} style={{ fontVariant: ["tabular-nums"], flexShrink: 1, minWidth: 0, maxWidth: "50%", textAlign: "right" }}>
                        {goal ? `${numVal}/${goal}${unit}` : `${numVal}${unit}`}
                      </T>
                    </View>
                    {goal !== null && (
                      <View style={{ height: 5, borderRadius: 99, backgroundColor: colors.line, overflow: "hidden" }}>
                        <View
                          style={{
                            height: "100%",
                            width: `${pct}%`,
                            borderRadius: 99,
                            backgroundColor: numVal >= goal ? "#10b981" : colors.accent,
                          }}
                        />
                      </View>
                    )}
                    <Button
                      title={incrementLabel}
                      variant="secondary"
                      size="sm"
                      style={{ borderRadius: 999 }}
                      onPress={() => commitTileValue(tile, srcIdx, Math.round((numVal + step) * 100) / 100, true)}
                      accessibilityLabel={`${label} ${incrementLabel}`}
                    />
                  </View>
                );
              })}
            </View>
          </View>
        );
      }
      case "CompareCards": {
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const rawCards = resolveDynamicValue(comp.options ?? comp.cards, dataModel, ctx);
        const cards = Array.isArray(rawCards) ? rawCards : [];
        const { path: selectedPtr, value } = a2uiAnswerField(comp, "selected", dataModel, ctx);
        const selectedId = resolveDynamicString(value, dataModel, ctx);
        const selectedLabelPtr =
          typeof comp.labelPath === "string" && comp.labelPath.startsWith("/")
            ? comp.labelPath
            : boundPathOf(comp.labelPath ?? comp.selectedLabelPath, ctx.scopePath);
        const cols = typeof comp.columns === "number" && (comp.columns === 2 || comp.columns === 3) ? comp.columns : cards.length >= 3 ? 3 : 2;
        const cardWidth = Boolean(ctx.inDeck) || screen.width < 390 ? "100%" : cols === 2 ? "47%" : "100%";

        const selectCard = (card: Record<string, unknown>, idx: number) => {
          const cardId = String(card.id ?? idx);
          const cardVal = typeof card.value === "string" ? card.value : cardId;
          const cardTitle = resolveDynamicString(card.title, dataModel, ctx);
          const patches = [{ path: selectedPtr, value: cardVal }];
          if (selectedLabelPtr) patches.push({ path: selectedLabelPtr, value: cardTitle });
          void persistPointerPatches(patches);
          if (comp.action && !isNoopA2uiAction(comp.action)) {
            const act =
              (comp.action as any).event
                ? {
                    ...(comp.action as any),
                    event: {
                      ...(comp.action as any).event,
                      context: { ...((comp.action as any).event.context ?? {}), id: cardId, value: cardVal, title: cardTitle },
                    },
                  }
                : comp.action;
            void triggerAction({ ...comp, id: `${comp.id}:${cardId}` }, act, { ...ctx, itemIndex: idx });
          }
        };

        return (
          <View accessibilityLabel={a11yLabel || title || "Compare options"} style={[{ gap: 8 }, flexStyle]}>
            {!!title && (
              <T variant="caption" weight="600" color="muted">
                {title}
              </T>
            )}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
              {cards.map((raw, idx) => {
                const card = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
                const cardId = String(card.id ?? idx);
                const cardVal = typeof card.value === "string" ? card.value : cardId;
                const cardTitle = resolveDynamicString(card.title, dataModel, ctx);
                const price = card.price !== undefined ? resolveDynamicString(card.price, dataModel, ctx) : "";
                const tag = card.tag !== undefined ? resolveDynamicString(card.tag, dataModel, ctx) : "";
                const note = card.note !== undefined ? resolveDynamicString(card.note, dataModel, ctx) : "";
                const specs = Array.isArray(card.specs) ? card.specs.map((s) => resolveDynamicString(s, dataModel, ctx)).filter(Boolean) : [];
                const selected = selectedId !== "" && (selectedId === cardVal || selectedId === cardId);
                return (
                  <Tap
                    key={cardId}
                    accessibilityRole="radio"
                    accessibilityState={{ selected }}
                    accessibilityLabel={cardTitle}
                    onPress={() => selectCard(card, idx)}
                    style={{
                      width: cardWidth,
                      flexGrow: 1,
                      padding: 13,
                      borderRadius: 14,
                      borderWidth: selected ? 1.5 : 1,
                      borderColor: selected ? colors.accent : colors.line,
                      backgroundColor: selected
                        ? (dark ? "rgba(96, 165, 250, 0.14)" : "rgba(37, 99, 235, 0.07)")
                        : colors.sunken,
                      gap: 5,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                      {tag ? <Badge label={tag} tone={badgeTone(card.tagTone)} /> : <View />}
                      <View
                        style={{
                          width: 20,
                          height: 20,
                          borderRadius: 999,
                          borderWidth: 1.5,
                          borderColor: selected ? colors.accent : colors.line,
                          backgroundColor: selected ? colors.accent : "transparent",
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        {selected && <Check size={12} color={colors.onAccent} />}
                      </View>
                    </View>
                    <T variant="footnote" weight="700">
                      {cardTitle}
                    </T>
                    {!!price && (
                      <T variant="body" weight="700" style={{ color: colors.accent, fontVariant: ["tabular-nums"] }}>
                        {price}
                      </T>
                    )}
                    {specs.map((sp, sIdx) => (
                      <T key={sIdx} variant="caption" color="muted">
                        {`• ${sp}`}
                      </T>
                    ))}
                    {!!note && (
                      <T variant="caption" color="muted" style={{ marginTop: 2 }}>
                        {note}
                      </T>
                    )}
                  </Tap>
                );
              })}
            </View>
          </View>
        );
      }
      case "SlotGrid": {
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const rawDays = resolveDynamicValue(comp.days, dataModel, ctx);
        const days = Array.isArray(rawDays) ? rawDays : [];
        const { path: selectedPtr, value } = a2uiAnswerField(comp, "selected", dataModel, ctx);
        const selectedVal = resolveDynamicString(value, dataModel, ctx);
        const selectedLabelPtr =
          typeof comp.labelPath === "string" && comp.labelPath.startsWith("/")
            ? comp.labelPath
            : boundPathOf(comp.labelPath ?? comp.selectedLabelPath, ctx.scopePath);

        const selectSlot = (dayLabel: string, slot: Record<string, unknown>, sIdx: number) => {
          const slotId = String(slot.id ?? sIdx);
          const slotLabel = resolveDynamicString(slot.label, dataModel, ctx);
          const slotValue = slot.value !== undefined ? resolveDynamicString(slot.value, dataModel, ctx) : slotId;
          const patches = [{ path: selectedPtr, value: slotValue }];
          if (selectedLabelPtr) patches.push({ path: selectedLabelPtr, value: `${dayLabel} ${slotLabel}`.trim() });
          void persistPointerPatches(patches);
          if (comp.action && !isNoopA2uiAction(comp.action)) {
            void triggerAction({ ...comp, id: `${comp.id}:${slotId}` }, comp.action, ctx);
          }
        };

        return (
          <View accessibilityLabel={a11yLabel || title || "Time slots"} style={[{ gap: 10 }, flexStyle]}>
            {!!title && (
              <T variant="caption" weight="600" color="muted">
                {title}
              </T>
            )}
            <View style={{ gap: 10 }}>
              {days.map((rawDay, dIdx) => {
                const day = (rawDay && typeof rawDay === "object" ? rawDay : {}) as Record<string, unknown>;
                const dayLabel = resolveDynamicString(day.label, dataModel, ctx);
                const slots = Array.isArray(day.slots) ? day.slots : [];
                return (
                  <View key={`${dayLabel}-${dIdx}`} style={{ gap: 6 }}>
                    <T variant="caption" color="muted" style={eyebrowStyle}>
                      {dayLabel}
                    </T>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 7 }}>
                      {slots.map((rawSlot, sIdx) => {
                        const slot = (rawSlot && typeof rawSlot === "object" ? rawSlot : {}) as Record<string, unknown>;
                        const slotId = String(slot.id ?? sIdx);
                        const slotLabel = resolveDynamicString(slot.label, dataModel, ctx);
                        const slotValue = slot.value !== undefined ? resolveDynamicString(slot.value, dataModel, ctx) : slotId;
                        const disabled = Boolean(slot.disabled);
                        const isSelected = selectedVal === slotValue || selectedVal === slotId;
                        return (
                          <Tap
                            key={slotId}
                            disabled={disabled}
                            accessibilityRole="radio"
                            accessibilityState={{ selected: isSelected, disabled }}
                            accessibilityLabel={`${dayLabel} ${slotLabel}`}
                            onPress={() => selectSlot(dayLabel, slot, sIdx)}
                            style={{
                              paddingHorizontal: 14,
                              paddingVertical: 7,
                              borderRadius: 999,
                              maxWidth: "100%",
                              borderWidth: StyleSheet.hairlineWidth,
                              borderColor: isSelected ? "transparent" : hairline,
                              backgroundColor: isSelected ? accentPrimaryBg : "transparent",
                              opacity: disabled ? 0.42 : 1,
                            }}
                          >
                            <T
                              variant="footnote"
                              weight={isSelected ? "600" : "500"}
                              style={{
                                color: isSelected ? accentPrimaryFg : colors.ink,
                                fontVariant: ["tabular-nums"],
                              }}
                            >
                              {slotLabel}
                            </T>
                          </Tap>
                        );
                      })}
                    </View>
                  </View>
                );
              })}
            </View>
          </View>
        );
      }
      case "CardDeck": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const subtitle = comp.subtitle !== undefined ? resolveDynamicString(comp.subtitle, dataModel, ctx) : "";
        const steps = Array.isArray(comp.steps) ? (comp.steps as Array<Record<string, unknown>>) : [];
        if (steps.length === 0) return null;

        const activeIndexPtr = boundPathOf(comp.activeIndex, ctx.scopePath);
        const rawActiveIndex = activeIndexPtr
          ? resolveDynamicNumber(comp.activeIndex, dataModel, ctx)
          : compKey in localDeckIndex
            ? localDeckIndex[compKey]
            : comp.activeIndex !== undefined
              ? resolveDynamicNumber(comp.activeIndex, dataModel, ctx)
              : 0;
        const clampedIdx = Math.max(0, Math.min(steps.length - 1, Math.round(Number.isFinite(rawActiveIndex) ? rawActiveIndex : 0)));
        const completedPath =
          typeof comp.completedPath === "string" && comp.completedPath.startsWith("/") ? comp.completedPath : null;
        const completedData = completedPath ? getDataAtPointer(dataModel, completedPath, undefined) : null;
        const autoAdvance = comp.autoAdvance !== undefined ? resolveDynamicBoolean(comp.autoAdvance, dataModel, ctx) : true;
        const allowSkip = comp.allowSkip !== undefined ? resolveDynamicBoolean(comp.allowSkip, dataModel, ctx) : false;
        const skipLabel = comp.skipLabel !== undefined ? resolveDynamicString(comp.skipLabel, dataModel, ctx) : "Skip for now";
        const completeTitle = comp.completeTitle !== undefined ? resolveDynamicString(comp.completeTitle, dataModel, ctx) : "All done!";
        const completeSubtitle = comp.completeSubtitle !== undefined ? resolveDynamicString(comp.completeSubtitle, dataModel, ctx) : "";
        const completeActionLabel =
          comp.completeActionLabel !== undefined ? resolveDynamicString(comp.completeActionLabel, dataModel, ctx) : "";

        const getStepStatus = (step: Record<string, unknown>, idx: number): string =>
          resolveDeckStepStatus(step, idx, compKey, completedData, dataModel, ctx);

        const statuses = steps.map((step, idx) => getStepStatus(step, idx));
        const resolvedFlags = statuses.map((s) => isCardDeckStepResolved(s));
        const resolvedCount = resolvedFlags.filter(Boolean).length;
        const allStepsResolved = resolvedCount === steps.length;
        const allDone = allStepsResolved && !deckReviewMode[compKey];

        const measuredWidth = deckWidths[compKey] || Math.max(260, Math.min(screen.width - 40, 420));
        const slideGap = 10;
        const peekWidth = steps.length > 1 ? Math.max(18, Math.round(measuredWidth * 0.08)) : 0;
        const slideWidth = steps.length > 1 ? Math.max(220, measuredWidth - peekWidth - slideGap) : measuredWidth;
        const snapInterval = slideWidth + slideGap;

        const goToStep = (nextIdx: number, shouldScroll = true) => {
          const bounded = Math.max(0, Math.min(steps.length - 1, nextIdx));
          setDeckReviewMode((prev) => (allStepsResolved ? { ...prev, [compKey]: true } : prev));
          if (activeIndexPtr) {
            void persistPointerPatch(activeIndexPtr, bounded);
          } else {
            setLocalDeckIndex((prev) => ({ ...prev, [compKey]: bounded }));
          }
          if (shouldScroll) {
            const scroller = deckScrollRefs.current.get(compKey);
            if (scroller && typeof scroller.scrollTo === "function") {
              scroller.scrollTo({ x: bounded * snapInterval, animated: true });
            }
          }
          try {
            haptic?.select?.();
          } catch {}
        };

        const resolveStep = (stepIdx: number, outcome: "done" | "skipped" | "confirmed" | "dismissed" = "done") => {
          const step = steps[stepIdx];
          if (!step) return;
          const stepId = String(step.id ?? stepIdx);
          const nextStatuses = [...statuses];
          nextStatuses[stepIdx] = outcome;
          const willBeAllDone = nextStatuses.every((st) => isCardDeckStepResolved(st));
          const nextIdx = autoAdvance ? findNextPendingCardDeckIndex(nextStatuses, stepIdx) : stepIdx;

          const patches: Array<{ path: string; value: unknown }> = [];
          const stepStatusPtr = boundPathOf(step.status, ctx.scopePath);
          if (stepStatusPtr) {
            patches.push({ path: stepStatusPtr, value: outcome });
          } else if (completedPath) {
            if (Array.isArray(completedData)) {
              const nextArr = completedData.includes(stepId) ? completedData : [...completedData, stepId];
              patches.push({ path: completedPath, value: nextArr });
            } else {
              const curMap =
                completedData && typeof completedData === "object" ? { ...(completedData as Record<string, unknown>) } : {};
              curMap[stepId] = outcome;
              patches.push({ path: completedPath, value: curMap });
            }
          } else {
            setLocalDeckStatus((prev) => ({ ...prev, [`${compKey}:${stepId}`]: outcome }));
          }

          if (willBeAllDone) {
            setDeckReviewMode((prev) => {
              const copy = { ...prev };
              delete copy[compKey];
              return copy;
            });
          } else if (autoAdvance && nextIdx >= 0 && nextIdx !== clampedIdx) {
            if (activeIndexPtr) patches.push({ path: activeIndexPtr, value: nextIdx });
            else setLocalDeckIndex((prev) => ({ ...prev, [compKey]: nextIdx }));
            const scroller = deckScrollRefs.current.get(compKey);
            if (scroller && typeof scroller.scrollTo === "function") {
              scroller.scrollTo({ x: nextIdx * snapInterval, animated: true });
            }
          }

          if (patches.length) void persistPointerPatches(patches);
          try {
            haptic?.select?.();
          } catch {}
        };

        return (
          <View
            accessibilityLabel={a11yLabel || title || "Focus deck"}
            style={[{ gap: 10 }, flexStyle]}
            onLayout={(e) => {
              const w = Math.floor(e.nativeEvent.layout.width);
              if (w > 120 && Math.abs((deckWidths[compKey] || 0) - w) >= 2) {
                setDeckWidths((prev) => ({ ...prev, [compKey]: w }));
              }
            }}
          >
            {(!!title || !!subtitle) && (
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  {!!title && (
                    <T variant="headline" weight="700" numberOfLines={1} style={{ letterSpacing: -0.4 }}>
                      {title}
                    </T>
                  )}
                  {!!subtitle && (
                    <T variant="caption" color="muted" numberOfLines={1} style={[editorialItalic, { fontWeight: "400" }]}>
                      {subtitle}
                    </T>
                  )}
                </View>
                <T variant="caption" color="muted" style={[{ fontVariant: ["tabular-nums"], fontWeight: "400" }, editorialItalic]}>
                  {allDone ? `${steps.length}/${steps.length} done` : `${clampedIdx + 1} / ${steps.length}`}
                </T>
              </View>
            )}

            <ScrollView
              horizontal
              nestedScrollEnabled
              showsHorizontalScrollIndicator={false}
              style={{ maxWidth: "100%" }}
              contentContainerStyle={{ gap: 6, paddingTop: 4, paddingBottom: 2 }}
            >
              {steps.map((step, idx) => {
                const stepId = String(step.id ?? idx);
                const label = resolveDynamicString(step.label, dataModel, ctx);
                const iconName = step.icon !== undefined ? resolveDynamicString(step.icon, dataModel, ctx) : "";
                const IconComp = lookupIcon(iconName);
                const isDone = resolvedFlags[idx];
                const isActive = !allDone && idx === clampedIdx;
                const pillBg = isActive
                  ? accentPrimaryBg
                  : isDone
                    ? (dark ? "rgba(16, 185, 129, 0.14)" : "rgba(16, 185, 129, 0.10)")
                    : colors.surface;
                const pillBorder = isActive
                  ? "transparent"
                  : isDone
                    ? "transparent"
                    : hairline;
                const pillInk = isActive
                  ? accentPrimaryFg
                  : isDone
                    ? (dark ? "#6EE7B7" : "#047857")
                    : colors.muted;
                return (
                  <Tap
                    key={stepId}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: isActive }}
                    accessibilityLabel={`${label}${isDone ? ", completed" : ""}`}
                    onPress={() => goToStep(idx, true)}
                    style={{
                      position: "relative",
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      paddingHorizontal: 12,
                      paddingVertical: 6,
                      borderRadius: 999,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: pillBorder,
                      backgroundColor: pillBg,
                    }}
                  >
                    {IconComp && <IconComp size={12} color={pillInk} />}
                    <T variant="caption" weight={isActive ? "600" : "500"} style={{ color: pillInk }}>
                      {label}
                    </T>
                    {isDone && (
                      <View
                        style={{
                          position: "absolute",
                          top: -4,
                          right: -3,
                          width: 15,
                          height: 15,
                          borderRadius: 999,
                          backgroundColor: "#10B981",
                          borderWidth: 1.5,
                          borderColor: colors.surface,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Check size={9} color="#FFFFFF" />
                      </View>
                    )}
                  </Tap>
                );
              })}
            </ScrollView>

            {allDone ? (
              <View
                style={{
                  padding: 20,
                  borderRadius: 23,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: dark ? "rgba(52, 211, 153, 0.24)" : "rgba(16, 185, 129, 0.20)",
                  backgroundColor: dark ? "rgba(16, 185, 129, 0.12)" : "rgba(16, 185, 129, 0.07)",
                  alignItems: "center",
                  gap: 10,
                }}
              >
                <View
                  style={{
                    width: 44,
                    height: 44,
                    borderRadius: 999,
                    backgroundColor: "#10B981",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Check size={22} color="#FFFFFF" />
                </View>
                <T variant="headline" weight="700" style={{ textAlign: "center", letterSpacing: -0.45 }}>
                  {completeTitle}
                </T>
                <T variant="caption" color="muted" style={[{ textAlign: "center", fontWeight: "400" }, editorialItalic]}>
                  {completeSubtitle || `${steps.length} of ${steps.length} steps resolved.`}
                </T>
                <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 6 }}>
                  {steps.map((step, idx) => {
                    const stepId = String(step.id ?? idx);
                    const label = resolveDynamicString(step.label, dataModel, ctx);
                    return (
                      <Tap
                        key={stepId}
                        accessibilityRole="button"
                        accessibilityLabel={`Review ${label}`}
                        onPress={() => goToStep(idx, true)}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 4,
                          paddingHorizontal: 10,
                          paddingVertical: 5,
                          borderRadius: 999,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: colors.line,
                          backgroundColor: colors.surface,
                        }}
                      >
                        <Check size={11} color="#10B981" />
                        <T variant="caption" weight="600">
                          {label}
                        </T>
                      </Tap>
                    );
                  })}
                </View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8, marginTop: 2 }}>
                  {Boolean(comp.completeAction) && !isNoopA2uiAction(comp.completeAction) && (() => {
                    const completeConfirmKey = `${compKey}:complete`;
                    const completeConfirmCfg = resolveActionConfirmConfig(
                      {
                        action: comp.completeAction,
                        label: completeActionLabel || "Continue",
                        title: title || completeTitle,
                        id: `${comp.id}:complete`,
                        tone: typeof comp.tone === "string" ? comp.tone : undefined,
                        confirm: comp.confirm,
                      },
                      dataModel,
                      ctx,
                    );
                    const activeCompleteConfirm = pendingConfirm[completeConfirmKey];
                    if (activeCompleteConfirm) {
                      const warnPal = metricTonePalette(activeCompleteConfirm.tone, colors, dark);
                      return (
                        <View
                          style={{
                            width: "100%",
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            flexWrap: "wrap",
                            gap: 8,
                            padding: 9,
                            borderRadius: 12,
                            borderWidth: 1,
                            borderColor: warnPal.border,
                            backgroundColor: warnPal.bg,
                          }}
                        >
                          <T variant="caption" weight="600" style={{ flex: 1, minWidth: 120 }}>
                            {activeCompleteConfirm.prompt}
                          </T>
                          <View style={{ flexDirection: "row", gap: 6 }}>
                            <Button
                              title={activeCompleteConfirm.confirmLabel}
                              variant="primary"
                              size="sm"
                              style={{ borderRadius: 999 }}
                              disabled={busyId !== null}
                              accessibilityLabel={activeCompleteConfirm.confirmLabel}
                              onPress={() => {
                                setPendingConfirm((prev) => {
                                  const copy = { ...prev };
                                  delete copy[completeConfirmKey];
                                  return copy;
                                });
                                void triggerAction({ ...comp, id: `${comp.id}:complete` }, comp.completeAction, ctx);
                              }}
                            />
                            <Button
                              title="Cancel"
                              variant="secondary"
                              size="sm"
                              style={{ borderRadius: 999 }}
                              accessibilityLabel="Cancel confirmation"
                              onPress={() =>
                                setPendingConfirm((prev) => {
                                  const copy = { ...prev };
                                  delete copy[completeConfirmKey];
                                  return copy;
                                })
                              }
                            />
                          </View>
                        </View>
                      );
                    }
                    return (
                      <Button
                        title={completeActionLabel || "Continue"}
                        variant="primary"
                        size="sm"
                        style={{ borderRadius: 999 }}
                        disabled={busyId !== null}
                        onPress={() => {
                          if (completeConfirmCfg) {
                            setPendingConfirm((prev) => ({
                              ...prev,
                              [completeConfirmKey]: {
                                prompt: completeConfirmCfg.prompt,
                                confirmLabel: completeConfirmCfg.confirmLabel,
                                tone: completeConfirmCfg.tone === "negative" ? "negative" : "warning",
                              },
                            }));
                            return;
                          }
                          void triggerAction({ ...comp, id: `${comp.id}:complete` }, comp.completeAction, ctx);
                        }}
                        accessibilityLabel={completeActionLabel || "Continue"}
                      />
                    );
                  })()}
                  <Button
                    title="Review steps"
                    variant="secondary"
                    size="sm"
                    style={{ borderRadius: 999 }}
                    onPress={() => goToStep(0, true)}
                    accessibilityLabel="Review steps"
                  />
                </View>
              </View>
            ) : (
              <ScrollView
                ref={(el) => {
                  deckScrollRefs.current.set(compKey, el);
                }}
                horizontal
                nestedScrollEnabled
                showsHorizontalScrollIndicator={false}
                snapToInterval={snapInterval}
                snapToAlignment="start"
                decelerationRate="fast"
                disableIntervalMomentum
                contentOffset={{ x: clampedIdx * snapInterval, y: 0 }}
                onMomentumScrollEnd={(ev) => {
                  const offsetX = ev.nativeEvent.contentOffset.x;
                  const snapped = Math.max(0, Math.min(steps.length - 1, Math.round(offsetX / snapInterval)));
                  if (snapped !== clampedIdx) {
                    goToStep(snapped, false);
                  }
                }}
                style={{ maxWidth: "100%" }}
                contentContainerStyle={{ gap: slideGap, paddingRight: peekWidth }}
              >
                {steps.map((step, idx) => {
                  const stepId = String(step.id ?? idx);
                  const stepLabel = resolveDynamicString(step.label, dataModel, ctx);
                  const stepSub = step.subtitle !== undefined ? resolveDynamicString(step.subtitle, dataModel, ctx) : "";
                  const childId = typeof step.child === "string" ? step.child : "";
                  const isActive = idx === clampedIdx;
                  const isDone = resolvedFlags[idx];
                  const canSkip =
                    step.skippable !== undefined ? resolveDynamicBoolean(step.skippable, dataModel, ctx) : allowSkip;
                  const stepCtx: RenderCtx = {
                    ...ctx,
                    inDeck: true,
                    onDeckStepComplete: (outcome = "done") => resolveStep(idx, outcome),
                  };

                  return (
                    <View
                      key={stepId}
                      style={[
                        {
                          width: slideWidth,
                          padding: 18,
                          borderRadius: 22,
                          borderWidth: 1,
                          borderColor: hairline,
                          backgroundColor: colors.surface,
                          gap: 12,
                          opacity: isActive ? 1 : 0.65,
                          transform: [{ scale: isActive ? 1 : 0.96 }],
                        },
                        cardShadow,
                      ]}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <Tap
                          accessibilityRole="button"
                          accessibilityLabel={`Step ${idx + 1}: ${stepLabel}`}
                          onPress={() => {
                            if (!isActive) goToStep(idx, true);
                          }}
                          style={{ flex: 1, minWidth: 0, gap: 2 }}
                        >
                          <T variant="caption" color="muted" numberOfLines={1} style={eyebrowStyle}>
                            {stepLabel}
                          </T>
                          {!!stepSub && (
                            <T variant="caption" color="muted" numberOfLines={1} style={[editorialItalic, { fontWeight: "400" }]}>
                              {stepSub}
                            </T>
                          )}
                        </Tap>
                        {isDone && (
                          <Badge
                            label={statuses[idx] === "skipped" ? "Skipped" : "Done"}
                            tone={statuses[idx] === "skipped" ? "neutral" : "success"}
                          />
                        )}
                      </View>
                      <View style={{ gap: 10, minWidth: 0 }}>
                        {childId ? renderNode(unwrapCardId(childId), { ...stepCtx, isRoot: false }, depth + 1) : null}
                      </View>
                      {(canSkip || isDone || steps.length > 1) && (
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            paddingTop: 6,
                            borderTopWidth: StyleSheet.hairlineWidth,
                            borderTopColor: colors.line,
                          }}
                        >
                          {canSkip && !isDone ? (
                            <Tap
                              accessibilityRole="button"
                              accessibilityLabel={`${skipLabel} ${stepLabel}`}
                              onPress={() => resolveStep(idx, "skipped")}
                              style={{ paddingVertical: 4, paddingHorizontal: 6 }}
                            >
                              <T variant="caption" weight="600" color="muted">
                                {skipLabel}
                              </T>
                            </Tap>
                          ) : (
                            <View />
                          )}
                          <View style={{ flexDirection: "row", gap: 6 }}>
                            {idx > 0 && (
                              <Tap
                                accessibilityRole="button"
                                accessibilityLabel="Previous step"
                                onPress={() => goToStep(idx - 1, true)}
                                style={{
                                  width: 28,
                                  height: 28,
                                  borderRadius: 999,
                                  borderWidth: StyleSheet.hairlineWidth,
                                  borderColor: colors.line,
                                  backgroundColor: colors.sunken,
                                  alignItems: "center",
                                  justifyContent: "center",
                                }}
                              >
                                <ArrowLeft size={13} color={colors.ink} />
                              </Tap>
                            )}
                            {idx < steps.length - 1 && (
                              <Tap
                                accessibilityRole="button"
                                accessibilityLabel="Next step"
                                onPress={() => goToStep(idx + 1, true)}
                                style={{
                                  width: 28,
                                  height: 28,
                                  borderRadius: 999,
                                  borderWidth: StyleSheet.hairlineWidth,
                                  borderColor: colors.line,
                                  backgroundColor: colors.sunken,
                                  alignItems: "center",
                                  justifyContent: "center",
                                }}
                              >
                                <ArrowRight size={13} color={colors.ink} />
                              </Tap>
                            )}
                          </View>
                        </View>
                      )}
                    </View>
                  );
                })}
              </ScrollView>
            )}
          </View>
        );
      }
      case "HeroArtifact": {
        const variant = typeof comp.variant === "string" ? comp.variant : "metric-hero";
        const defaultTone =
          variant === "calendar"
            ? "lavender"
            : variant === "weather" || variant === "alert" || variant === "receipt" || variant === "bill"
              ? "peach"
              : variant === "pr-checks" || variant === "habit-rings" || variant === "home-scene"
                ? "sage"
                : variant === "bot-team"
                  ? "blue"
                  : "neutral";
        const tone = typeof comp.tone === "string" ? comp.tone : defaultTone;
        const pal = heroTonePalette(tone, colors, dark);
        const eyebrow = comp.eyebrow !== undefined ? resolveDynamicString(comp.eyebrow, dataModel, ctx) : "";
        const meta = comp.meta !== undefined ? resolveDynamicString(comp.meta, dataModel, ctx) : "";
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const subtitle = comp.subtitle !== undefined ? resolveDynamicString(comp.subtitle, dataModel, ctx) : "";
        const value = comp.value !== undefined ? resolveDynamicString(comp.value, dataModel, ctx) : "";
        const delta = comp.delta !== undefined ? resolveDynamicString(comp.delta, dataModel, ctx) : "";
        const badge = comp.badge !== undefined ? resolveDynamicString(comp.badge, dataModel, ctx) : "";
        const iconName = comp.icon !== undefined ? resolveDynamicString(comp.icon, dataModel, ctx) : "";
        const IconComp = lookupIcon(iconName);
        const additions = comp.additions !== undefined ? resolveDynamicNumber(comp.additions, dataModel, ctx) : null;
        const deletions = comp.deletions !== undefined ? resolveDynamicNumber(comp.deletions, dataModel, ctx) : null;
        const rawItems = comp.items !== undefined ? resolveDynamicValue(comp.items, dataModel, ctx) : null;
        const items = Array.isArray(rawItems)
          ? rawItems.filter((it): it is Record<string, unknown> => Boolean(it) && typeof it === "object" && !Array.isArray(it))
          : [];

        return (
          <View
            accessibilityLabel={a11yLabel || title || eyebrow || variant}
            style={[
              {
                padding: ctx.isRoot ? 20 : 16,
                borderRadius: ctx.isRoot ? 22 : 18,
                borderWidth: 1,
                borderColor: pal.border,
                backgroundColor: pal.bg,
                gap: 11,
                ...(ctx.isRoot ? cardShadow : {}),
              },
              flexStyle,
            ]}
          >
            {(!!eyebrow || !!meta || !!badge || !!IconComp) && (
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 }}>
                  {IconComp && (
                    <View
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: 8,
                        backgroundColor: pal.chipBg,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <IconComp size={13} color={pal.accent} />
                    </View>
                  )}
                  {!!eyebrow && (
                    <T variant="caption" style={[eyebrowStyle, { color: pal.accent }]}>
                      {eyebrow}
                    </T>
                  )}
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, flexShrink: 1, minWidth: 0, maxWidth: "100%" }}>
                  {!!badge && <Badge label={badge} tone={badgeTone(comp.badgeTone)} />}
                  {!!meta && (
                    <T variant="caption" color="muted" style={[{ fontVariant: ["tabular-nums"], fontWeight: "400", flexShrink: 1, minWidth: 0 }, editorialItalic]}>
                      {meta}
                    </T>
                  )}
                </View>
              </View>
            )}

            {(!!title || !!value || !!subtitle) && (
              <View style={{ flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                  {!!title && (
                    <T variant="headline" weight="700" style={{ color: colors.ink, fontSize: 18, lineHeight: 23, letterSpacing: -0.45 }}>
                      {title}
                    </T>
                  )}
                  {!!subtitle && (
                    <T variant="caption" color="muted" style={[editorialItalic, { fontWeight: "400" }]}>
                      {subtitle}
                    </T>
                  )}
                </View>
                {(!!value || !!delta) && (
                  <View style={{ alignItems: "flex-end", flexShrink: 0 }}>
                    {!!value && (
                      <T variant="title3" weight="700" style={{ color: colors.ink, fontVariant: ["tabular-nums"], letterSpacing: -0.5 }}>
                        {value}
                      </T>
                    )}
                    {!!delta && (
                      <T variant="caption" style={[{ color: pal.accent, fontVariant: ["tabular-nums"], fontWeight: "400" }, editorialItalic]}>
                        {delta}
                      </T>
                    )}
                  </View>
                )}
              </View>
            )}

            {variant === "calendar" && items.length > 0 && (
              <View>
                {items.map((it, idx) => {
                  const label = resolveDynamicString(it.label ?? it.title, dataModel, ctx);
                  const time = it.time !== undefined ? resolveDynamicString(it.time, dataModel, ctx) : "";
                  const sub = it.subtitle !== undefined ? resolveDynamicString(it.subtitle, dataModel, ctx) : "";
                  const status = it.status !== undefined ? resolveDynamicString(it.status, dataModel, ctx) : "";
                  const isConflict = status === "conflict" || status === "warning" || status === "negative";
                  const isOpen = status === "open" || status === "positive";
                  return (
                    <View
                      key={String(it.id ?? idx)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 10,
                        paddingHorizontal: isConflict || isOpen ? 10 : 2,
                        paddingVertical: 10,
                        borderRadius: isConflict || isOpen ? 12 : 0,
                        borderTopWidth: idx > 0 && !isConflict && !isOpen ? StyleSheet.hairlineWidth : 0,
                        borderTopColor: pal.border,
                        borderWidth: isConflict || isOpen ? StyleSheet.hairlineWidth : 0,
                        borderColor: isConflict
                          ? (dark ? "rgba(248, 113, 113, 0.34)" : "rgba(220, 38, 38, 0.22)")
                          : isOpen
                            ? (dark ? "rgba(52, 211, 153, 0.30)" : "rgba(16, 185, 129, 0.24)")
                            : "transparent",
                        borderStyle: isOpen ? "dashed" : "solid",
                        backgroundColor: isConflict
                          ? (dark ? "rgba(239, 68, 68, 0.14)" : "rgba(254, 226, 226, 0.56)")
                          : isOpen
                            ? (dark ? "rgba(16, 185, 129, 0.10)" : "rgba(16, 185, 129, 0.06)")
                            : "transparent",
                        marginTop: (isConflict || isOpen) && idx > 0 ? 6 : 0,
                      }}
                    >
                      {!!time && (
                        <T variant="caption" style={[{ color: pal.accent, fontVariant: ["tabular-nums"], fontWeight: "400", flexShrink: 1, maxWidth: "34%" }, editorialItalic]}>
                          {time}
                        </T>
                      )}
                      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 64, gap: 1 }}>
                        <T variant="footnote" weight="600" numberOfLines={1}>
                          {label}
                        </T>
                        {!!sub && (
                          <T variant="caption" color="muted" numberOfLines={1} style={[editorialItalic, { fontWeight: "400" }]}>
                            {sub}
                          </T>
                        )}
                      </View>
                      {!!status && (
                        <Badge
                          label={status}
                          tone={isConflict ? "danger" : isOpen ? "success" : "neutral"}
                        />
                      )}
                    </View>
                  );
                })}
              </View>
            )}

            {(variant === "weather" || variant === "alert") && items.length > 0 && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {items.map((it, idx) => {
                  const label = resolveDynamicString(it.label ?? it.title, dataModel, ctx);
                  const val = it.value !== undefined ? resolveDynamicString(it.value, dataModel, ctx) : "";
                  return (
                    <View
                      key={String(it.id ?? idx)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        paddingHorizontal: 9,
                        paddingVertical: 5,
                        borderRadius: 999,
                        backgroundColor: pal.chipBg,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: pal.border,
                        maxWidth: "100%",
                        flexShrink: 1,
                        minWidth: 0,
                      }}
                    >
                      <T variant="caption" color="muted" style={{ flexShrink: 0 }}>
                        {label}
                      </T>
                      {!!val && (
                        <T variant="caption" weight="700" style={{ fontVariant: ["tabular-nums"], flexShrink: 1, minWidth: 0 }}>
                          {val}
                        </T>
                      )}
                    </View>
                  );
                })}
              </View>
            )}

            {(variant === "receipt" || variant === "bill") && items.length > 0 && (
              <View style={{ gap: 5, paddingTop: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: pal.border }}>
                {items.map((it, idx) => {
                  const label = resolveDynamicString(it.label ?? it.title, dataModel, ctx);
                  const val = it.value !== undefined ? resolveDynamicString(it.value, dataModel, ctx) : "";
                  return (
                    <View key={String(it.id ?? idx)} style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                      <T variant="caption" color="muted" style={{ flex: 1, minWidth: 0 }}>
                        {label}
                      </T>
                      <T variant="caption" weight="700" style={{ fontVariant: ["tabular-nums"], flexShrink: 1, minWidth: 0, maxWidth: "55%", textAlign: "right" }}>
                        {val}
                      </T>
                    </View>
                  );
                })}
              </View>
            )}

            {variant === "pr-checks" && (
              <View style={{ gap: 7 }}>
                {(additions !== null || deletions !== null) && (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {additions !== null && (
                      <Badge label={`+${Math.max(0, Math.round(additions))}`} tone="success" />
                    )}
                    {deletions !== null && (
                      <Badge label={`-${Math.max(0, Math.round(deletions))}`} tone="danger" />
                    )}
                  </View>
                )}
                {items.length > 0 && (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {items.map((it, idx) => {
                      const label = resolveDynamicString(it.label ?? it.title, dataModel, ctx);
                      const status = it.status !== undefined ? resolveDynamicString(it.status, dataModel, ctx) : "";
                      const norm = normalizeHeroCheckStatus(status);
                      const dotColor =
                        norm === "fail"
                          ? colors.danger
                          : norm === "pass"
                            ? "#10B981"
                            : norm === "running"
                              ? "#F59E0B"
                              : colors.muted;
                      return (
                        <View
                          key={String(it.id ?? idx)}
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 5,
                            paddingHorizontal: 9,
                            paddingVertical: 5,
                            borderRadius: 999,
                            backgroundColor: pal.chipBg,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: pal.border,
                            maxWidth: "100%",
                            flexShrink: 1,
                            minWidth: 0,
                          }}
                        >
                          <View
                            style={{
                              width: 7,
                              height: 7,
                              borderRadius: 999,
                              backgroundColor: dotColor,
                            }}
                          />
                          <T variant="caption" weight="600" style={{ flexShrink: 1, minWidth: 0 }}>
                            {label}
                          </T>
                        </View>
                      );
                    })}
                  </View>
                )}
              </View>
            )}

            {variant === "home-scene" && items.length > 0 && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {items.map((it, idx) => {
                  const label = resolveDynamicString(it.label ?? it.title, dataModel, ctx);
                  const val = it.value !== undefined ? resolveDynamicString(it.value, dataModel, ctx) : "";
                  const status = it.status !== undefined ? resolveDynamicString(it.status, dataModel, ctx) : "";
                  const isOn = status === "on" || status === "active" || status === "positive";
                  return (
                    <View
                      key={String(it.id ?? idx)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 12,
                        backgroundColor: pal.chipBg,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: isOn ? pal.accent : pal.border,
                        maxWidth: "100%",
                        flexShrink: 1,
                        minWidth: 0,
                      }}
                    >
                      <View
                        style={{
                          width: 7,
                          height: 7,
                          borderRadius: 999,
                          backgroundColor: isOn ? pal.accent : colors.muted,
                        }}
                      />
                      <T variant="caption" weight="600" style={{ flexShrink: 1, minWidth: 0 }}>
                        {label}
                      </T>
                      {!!val && (
                        <T variant="caption" color="muted" style={{ fontVariant: ["tabular-nums"], flexShrink: 1, minWidth: 0 }}>
                          {val}
                        </T>
                      )}
                    </View>
                  );
                })}
              </View>
            )}

            {variant === "habit-rings" && items.length > 0 && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10, justifyContent: "space-around" }}>
                {items.map((it, idx) => {
                  const label = resolveDynamicString(it.label ?? it.title, dataModel, ctx);
                  const hasProgress = it.progress !== undefined;
                  const hasValue = it.value !== undefined;
                  const curNum = hasValue ? resolveDynamicNumber(it.value, dataModel, ctx) : 0;
                  const maxNum = Math.max(1, resolveDynamicNumber(it.max ?? 100, dataModel, ctx) || 100);
                  const pct = hasProgress
                    ? Math.max(0, Math.min(100, resolveDynamicNumber(it.progress, dataModel, ctx)))
                    : hasValue
                      ? Math.max(0, Math.min(100, (curNum / maxNum) * 100))
                      : 0;
                  const val = hasValue ? resolveDynamicString(it.value, dataModel, ctx) : "";
                  const unit = it.unit !== undefined ? resolveDynamicString(it.unit, dataModel, ctx) : "";
                  const centerLabel =
                    hasValue && it.max !== undefined
                      ? `${Math.round(pct)}%`
                      : val || `${Math.round(pct)}%`;
                  const r = 18;
                  const circ = 2 * Math.PI * r;
                  const dashOffset = circ - (pct / 100) * circ;
                  return (
                    <View key={String(it.id ?? idx)} style={{ alignItems: "center", gap: 4, minWidth: 64 }}>
                      <View style={{ width: 46, height: 46, alignItems: "center", justifyContent: "center" }}>
                        <Svg width={46} height={46} viewBox="0 0 46 46">
                          <Circle
                            cx={23}
                            cy={23}
                            r={r}
                            stroke={dark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.08)"}
                            strokeWidth={4.5}
                            fill="none"
                          />
                          <Circle
                            cx={23}
                            cy={23}
                            r={r}
                            stroke={pal.accent}
                            strokeWidth={4.5}
                            strokeDasharray={`${circ} ${circ}`}
                            strokeDashoffset={dashOffset}
                            strokeLinecap="round"
                            rotation={-90}
                            origin="23, 23"
                            fill="none"
                          />
                        </Svg>
                        <T
                          variant="caption"
                          weight="700"
                          style={{ position: "absolute", fontSize: 10, fontVariant: ["tabular-nums"] }}
                        >
                          {centerLabel}
                        </T>
                      </View>
                      <T variant="caption" weight="600" color="muted" numberOfLines={1}>
                        {label}
                      </T>
                      {hasValue && it.max !== undefined && (
                        <T variant="caption" color="muted" style={{ fontSize: 10, fontVariant: ["tabular-nums"] }}>
                          {curNum}/{maxNum}
                          {unit ? ` ${unit}` : ""}
                        </T>
                      )}
                    </View>
                  );
                })}
              </View>
            )}

            {variant === "bot-team" && items.length > 0 && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 7 }}>
                {items.map((it, idx) => {
                  const label = resolveDynamicString(it.label ?? it.title, dataModel, ctx);
                  const role = it.subtitle !== undefined ? resolveDynamicString(it.subtitle, dataModel, ctx) : "";
                  const avatarText =
                    it.avatar !== undefined
                      ? resolveDynamicString(it.avatar, dataModel, ctx)
                      : label.trim().slice(0, 2).toUpperCase();
                  return (
                    <View
                      key={String(it.id ?? idx)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 7,
                        paddingHorizontal: 9,
                        paddingVertical: 6,
                        borderRadius: 12,
                        backgroundColor: pal.chipBg,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: pal.border,
                        maxWidth: "100%",
                        flexShrink: 1,
                        minWidth: 0,
                      }}
                    >
                      <View
                        style={{
                          width: 24,
                          height: 24,
                          borderRadius: 999,
                          backgroundColor: pal.bg,
                          borderWidth: 1,
                          borderColor: pal.border,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <T variant="caption" weight="700" style={{ color: pal.accent, fontSize: 10, lineHeight: 14 }}>
                          {avatarText}
                        </T>
                      </View>
                      <View style={{ minWidth: 0, flexShrink: 1 }}>
                        <T variant="caption" weight="700" numberOfLines={1}>
                          {label}
                        </T>
                        {!!role && (
                          <T variant="caption" color="muted" numberOfLines={1} style={{ fontSize: 10 }}>
                            {role}
                          </T>
                        )}
                      </View>
                    </View>
                  );
                })}
              </View>
            )}

            {variant === "metric-hero" && items.length > 0 && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {items.map((it, idx) => {
                  const label = resolveDynamicString(it.label ?? it.title, dataModel, ctx);
                  const val = it.value !== undefined ? resolveDynamicString(it.value, dataModel, ctx) : "";
                  return (
                    <View
                      key={String(it.id ?? idx)}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 12,
                        backgroundColor: pal.chipBg,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: pal.border,
                        gap: 1,
                        maxWidth: "100%",
                        flexShrink: 1,
                        minWidth: 0,
                      }}
                    >
                      <T variant="caption" color="muted" style={{ fontSize: 10 }}>
                        {label}
                      </T>
                      {!!val && (
                        <T variant="footnote" weight="700" style={{ fontVariant: ["tabular-nums"] }}>
                          {val}
                        </T>
                      )}
                    </View>
                  );
                })}
              </View>
            )}
          </View>
        );
      }
      case "OptionList": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const presentation = comp.presentation === "sheet" ? "sheet" : "inline";
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const subtitle = comp.subtitle !== undefined ? resolveDynamicString(comp.subtitle, dataModel, ctx) : "";
        const rawOptions = resolveDynamicValue(comp.options, dataModel, ctx);
        const options = Array.isArray(rawOptions)
          ? (rawOptions as Array<Record<string, unknown>>).filter((o) => o && typeof o === "object")
          : [];
        const { path: selectedPtr, value } = a2uiAnswerField(comp, "selected", dataModel, ctx);
        const selectedVal = resolveDynamicString(value, dataModel, ctx);
        const labelPtr =
          typeof comp.labelPath === "string" && comp.labelPath.startsWith("/")
            ? comp.labelPath
            : boundPathOf(comp.labelPath, ctx.scopePath);
        const completeStep =
          comp.completeStep !== undefined
            ? resolveDynamicBoolean(comp.completeStep, dataModel, ctx)
            : presentation === "sheet";

        const getOptVal = (opt: Record<string, unknown>, idx: number) =>
          opt.value !== undefined ? resolveDynamicString(opt.value, dataModel, ctx) : String(opt.id ?? idx);
        const getOptTitle = (opt: Record<string, unknown>, idx: number) =>
          resolveDynamicString(opt.title ?? opt.label ?? opt.value ?? opt.id ?? idx, dataModel, ctx);
        const getOptSub = (opt: Record<string, unknown>) =>
          opt.subtitle !== undefined
            ? resolveDynamicString(opt.subtitle, dataModel, ctx)
            : opt.sub !== undefined
              ? resolveDynamicString(opt.sub, dataModel, ctx)
              : "";
        const getOptBadge = (opt: Record<string, unknown>) =>
          opt.badge !== undefined
            ? resolveDynamicString(opt.badge, dataModel, ctx)
            : opt.chip !== undefined
              ? resolveDynamicString(opt.chip, dataModel, ctx)
              : "";
        const getOptCta = (opt: Record<string, unknown>) =>
          opt.cta !== undefined
            ? resolveDynamicString(opt.cta, dataModel, ctx)
            : opt.confirmLabel !== undefined
              ? resolveDynamicString(opt.confirmLabel, dataModel, ctx)
              : "";

        const commitSelection = async (
          opt: Record<string, unknown>,
          idx: number,
          shouldFireAction: boolean,
        ): Promise<boolean> => {
          if (opt.disabled) return false;
          const optVal = getOptVal(opt, idx);
          const optTitle = getOptTitle(opt, idx);
          const patches = [{ path: selectedPtr, value: optVal }];
          if (labelPtr) patches.push({ path: labelPtr, value: optTitle });
          if (!await persistPointerPatches(patches)) return false;
          const nextModel = dataModelRef.current;
          try {
            haptic?.select?.();
          } catch {}

          const finishDeck = () => {
            if (completeStep) ctx.onDeckStepComplete?.("confirmed");
          };

          if (shouldFireAction && comp.action && !isNoopA2uiAction(comp.action)) {
            const act =
              (comp.action as any).event
                ? {
                    ...(comp.action as any),
                    event: {
                      ...(comp.action as any).event,
                      context: {
                        ...((comp.action as any).event.context ?? {}),
                        id: String(opt.id ?? idx),
                        value: optVal,
                        title: optTitle,
                      },
                    },
                  }
                : comp.action;
            const ok = await triggerAction(
              { ...comp, id: `${comp.id}:${String(opt.id ?? idx)}` },
              act,
              { ...ctx, itemIndex: idx },
              nextModel,
            );
            if (!ok) return false;
            finishDeck();
            return true;
          }
          if (shouldFireAction) finishDeck();
          return true;
        };

        const getOptionConfirmCfg = (opt: Record<string, unknown>, idx: number) =>
          comp.action && !isNoopA2uiAction(comp.action)
            ? resolveActionConfirmConfig(
                {
                  action: comp.action,
                  label: getOptTitle(opt, idx),
                  title: title || getOptTitle(opt, idx),
                  id: `${comp.id}:${String(opt.id ?? idx)}`,
                  tone: typeof comp.tone === "string" ? comp.tone : undefined,
                  confirm: comp.confirm,
                },
                dataModel,
                ctx,
              )
            : null;

        const renderOptionRows = (activeValue: string, onPick: (opt: Record<string, unknown>, idx: number) => void) => (
          <View>
            {options.map((opt, idx) => {
              const optVal = getOptVal(opt, idx);
              const optTitle = getOptTitle(opt, idx);
              const optSub = getOptSub(opt);
              const optBadge = getOptBadge(opt);
              const disabled = Boolean(opt.disabled);
              const isSelected = activeValue !== "" && (activeValue === optVal || activeValue === String(opt.id ?? idx));
              return (
                <Tap
                  key={String(opt.id ?? idx)}
                  disabled={disabled}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: isSelected, disabled }}
                  accessibilityLabel={optTitle}
                  onPress={() => onPick(opt, idx)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    paddingHorizontal: isSelected ? 12 : 4,
                    paddingVertical: 13,
                    borderRadius: isSelected ? 14 : 0,
                    borderTopWidth: idx > 0 && !isSelected ? StyleSheet.hairlineWidth : 0,
                    borderTopColor: hairline,
                    borderWidth: isSelected ? StyleSheet.hairlineWidth : 0,
                    borderColor: isSelected ? accentRing : "transparent",
                    backgroundColor: isSelected ? accentSoftBg : "transparent",
                    opacity: disabled ? 0.45 : 1,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <T variant="footnote" weight="600">
                      {optTitle}
                    </T>
                    {!!optSub && (
                      <T variant="caption" color="muted" style={[editorialItalic, { fontWeight: "400" }]}>
                        {optSub}
                      </T>
                    )}
                  </View>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1, minWidth: 0, maxWidth: "45%" }}>
                    {!!optBadge && (
                      <View
                        style={{
                          paddingHorizontal: 9,
                          paddingVertical: 4,
                          borderRadius: 999,
                          backgroundColor: isSelected ? accentPrimaryBg : colors.sunken,
                          flexShrink: 1,
                          minWidth: 0,
                        }}
                      >
                        <T variant="caption" weight="600" numberOfLines={1} style={{ color: isSelected ? accentPrimaryFg : colors.muted }}>
                          {optBadge}
                        </T>
                      </View>
                    )}
                    <View
                      style={{
                        width: 20,
                        height: 20,
                        flexShrink: 0,
                        borderRadius: 999,
                        borderWidth: 1.5,
                        borderColor: isSelected ? accentPrimaryBg : hairline,
                        backgroundColor: isSelected ? accentPrimaryBg : "transparent",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {isSelected && <Check size={12} color={accentPrimaryFg} />}
                    </View>
                  </View>
                </Tap>
              );
            })}
          </View>
        );

        if (presentation === "inline") {
          const activeInlineConfirm = pendingConfirm[compKey];
          const armedInlineIdx = activeInlineConfirm?.optionId
            ? options.findIndex((o, i) => String(o.id ?? i) === activeInlineConfirm.optionId)
            : -1;
          const armedInlineOpt = armedInlineIdx >= 0 ? options[armedInlineIdx] : null;
          return (
            <View accessibilityLabel={a11yLabel || title || "Options"} style={[{ gap: 6 }, flexStyle]}>
              {(!!title || !!subtitle) && (
                <View style={{ gap: 2 }}>
                  {!!title && (
                    <T variant="caption" color="muted" style={eyebrowStyle}>
                      {title}
                    </T>
                  )}
                  {!!subtitle && (
                    <T variant="caption" color="muted" style={[editorialItalic, { fontWeight: "400" }]}>
                      {subtitle}
                    </T>
                  )}
                </View>
              )}
              {renderOptionRows(selectedVal, (opt, idx) => {
                const confirmCfg = getOptionConfirmCfg(opt, idx);
                if (confirmCfg) {
                  setPendingConfirm((prev) => ({
                    ...prev,
                    [compKey]: {
                      prompt: confirmCfg.prompt,
                      confirmLabel: confirmCfg.confirmLabel,
                      tone: confirmCfg.tone === "negative" ? "negative" : "warning",
                      optionId: String(opt.id ?? idx),
                    },
                  }));
                  return;
                }
                void commitSelection(opt, idx, true);
              })}
              {activeInlineConfirm && armedInlineOpt && (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: 8,
                    padding: 9,
                    borderRadius: 12,
                    borderWidth: 1,
                    borderColor: metricTonePalette(activeInlineConfirm.tone, colors, dark).border,
                    backgroundColor: metricTonePalette(activeInlineConfirm.tone, colors, dark).bg,
                  }}
                >
                  <T variant="caption" weight="600" style={{ flex: 1, minWidth: 120 }}>
                    {activeInlineConfirm.prompt}
                  </T>
                  <View style={{ flexDirection: "row", gap: 6 }}>
                    <Button
                      title={activeInlineConfirm.confirmLabel}
                      variant="primary"
                      size="sm"
                      style={{ borderRadius: 999 }}
                      disabled={busyId !== null}
                      accessibilityLabel={activeInlineConfirm.confirmLabel}
                      onPress={() => {
                        setPendingConfirm((prev) => {
                          const copy = { ...prev };
                          delete copy[compKey];
                          return copy;
                        });
                        void commitSelection(armedInlineOpt, armedInlineIdx, true);
                      }}
                    />
                    <Button
                      title="Cancel"
                      variant="secondary"
                      size="sm"
                      style={{ borderRadius: 999 }}
                      accessibilityLabel="Cancel confirmation"
                      onPress={() =>
                        setPendingConfirm((prev) => {
                          const copy = { ...prev };
                          delete copy[compKey];
                          return copy;
                        })
                      }
                    />
                  </View>
                </View>
              )}
            </View>
          );
        }

        // presentation === "sheet": translucent blurred bottom-sheet picker
        const isOpen = openOptionSheetId === compKey;
        const firstEnabledIdx = options.findIndex((o) => !o.disabled);
        const firstEnabledOpt = firstEnabledIdx >= 0 ? options[firstEnabledIdx] : null;
        const currentSelectedIdx = options.findIndex((opt, idx) => {
          const ov = getOptVal(opt, idx);
          return selectedVal !== "" && (selectedVal === ov || selectedVal === String(opt.id ?? idx));
        });
        const currentSelectedOpt = currentSelectedIdx >= 0 ? options[currentSelectedIdx] : undefined;
        const defaultEnabledVal =
          currentSelectedOpt && !currentSelectedOpt.disabled
            ? getOptVal(currentSelectedOpt, currentSelectedIdx)
            : firstEnabledOpt
              ? getOptVal(firstEnabledOpt, firstEnabledIdx)
              : "";
        const stagedVal = stagedSheetValue[compKey] ?? defaultEnabledVal;
        const matchedStagedIdx = options.findIndex(
          (opt, idx) => getOptVal(opt, idx) === stagedVal || String(opt.id ?? idx) === stagedVal,
        );
        const stagedIdx =
          matchedStagedIdx >= 0 && !options[matchedStagedIdx]?.disabled ? matchedStagedIdx : firstEnabledIdx;
        const stagedOpt = stagedIdx >= 0 ? options[stagedIdx] : undefined;

        const closeSheet = () => {
          setPendingConfirm((prev) => {
            if (!(compKey in prev)) return prev;
            const copy = { ...prev };
            delete copy[compKey];
            return copy;
          });
          setOpenOptionSheetId(null);
        };

        const openSheet = () => {
          setStagedSheetValue((prev) => ({ ...prev, [compKey]: defaultEnabledVal }));
          setPendingConfirm((prev) => {
            if (!(compKey in prev)) return prev;
            const copy = { ...prev };
            delete copy[compKey];
            return copy;
          });
          setOpenOptionSheetId(compKey);
          try {
            haptic?.select?.();
          } catch {}
        };

        const triggerLabel =
          comp.triggerLabelTemplate !== undefined
            ? interpolateA2uiTemplate(resolveDynamicString(comp.triggerLabelTemplate, dataModel, ctx), dataModel, ctx)
            : comp.triggerLabel !== undefined
              ? resolveDynamicString(comp.triggerLabel, dataModel, ctx)
              : currentSelectedOpt
                ? getOptTitle(currentSelectedOpt, currentSelectedIdx)
                : title || "Choose an option";

        let confirmLabel = "Confirm";
        if (stagedOpt) {
          const perOptCta = getOptCta(stagedOpt);
          if (perOptCta) {
            confirmLabel = perOptCta;
          } else if (comp.confirmLabelTemplate !== undefined) {
            let previewModel: Record<string, unknown> = {
              ...dataModel,
              selected: getOptVal(stagedOpt, stagedIdx),
              selectedLabel: getOptTitle(stagedOpt, stagedIdx),
            };
            previewModel = setDataAtPointer(previewModel, selectedPtr, getOptVal(stagedOpt, stagedIdx));
            if (labelPtr) previewModel = setDataAtPointer(previewModel, labelPtr, getOptTitle(stagedOpt, stagedIdx));
            confirmLabel = interpolateA2uiTemplate(
              resolveDynamicString(comp.confirmLabelTemplate, previewModel, ctx),
              previewModel,
              ctx,
            );
          } else if (comp.confirmLabel !== undefined) {
            confirmLabel = resolveDynamicString(comp.confirmLabel, dataModel, ctx);
          } else {
            confirmLabel = `Confirm · ${getOptTitle(stagedOpt, stagedIdx)}`;
          }
        }

        const triggerVariant = comp.triggerVariant === "row" ? "row" : "button";
        const triggerChildId = typeof comp.trigger === "string" ? comp.trigger : "";
        const triggerComp = triggerChildId ? byId.get(triggerChildId) : null;
        const stagedConfirmCfg = stagedOpt ? getOptionConfirmCfg(stagedOpt, stagedIdx) : null;
        const activeSheetConfirm =
          stagedOpt && stagedConfirmCfg && pendingConfirm[compKey]?.optionId === String(stagedOpt.id ?? stagedIdx)
            ? pendingConfirm[compKey]
            : null;

        return (
          <View style={[{ gap: 6 }, flexStyle]}>
            {triggerChildId && triggerComp ? (
              triggerComp.component === "Button" ? (
                renderNode(triggerChildId, { ...ctx, modalOpener: openSheet, suppressTriggerAction: true }, depth + 1)
              ) : (
                <Tap
                  accessibilityRole="button"
                  accessibilityLabel={triggerLabel}
                  onPress={openSheet}
                >
                  {renderNode(triggerChildId, { ...ctx, modalOpener: openSheet, suppressTriggerAction: true }, depth + 1)}
                </Tap>
              )
            ) : triggerVariant === "row" ? (
              <Tap
                accessibilityRole="button"
                accessibilityLabel={triggerLabel}
                onPress={openSheet}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  paddingHorizontal: 13,
                  paddingVertical: 11,
                  borderRadius: 14,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: colors.line,
                  backgroundColor: colors.sunken,
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <T variant="footnote" weight="600">
                    {triggerLabel}
                  </T>
                  {!!subtitle && (
                    <T variant="caption" color="muted" numberOfLines={1}>
                      {subtitle}
                    </T>
                  )}
                </View>
                <ArrowRight size={14} color={colors.muted} />
              </Tap>
            ) : (
              <Button
                title={triggerLabel}
                variant="primary"
                size="md"
                style={{ borderRadius: 999 }}
                onPress={openSheet}
                accessibilityLabel={triggerLabel}
              />
            )}

            <RNModal
              visible={isOpen}
              transparent
              animationType="slide"
              onRequestClose={closeSheet}
            >
              <View
                style={{
                  flex: 1,
                  justifyContent: "flex-end",
                  backgroundColor: "rgba(0, 0, 0, 0.42)",
                }}
              >
                <Tap
                  accessibilityLabel="Dismiss sheet"
                  onPress={closeSheet}
                  style={{ flex: 1 }}
                >
                  <View style={{ flex: 1 }} />
                </Tap>
                <View
                  style={{
                    borderTopLeftRadius: 26,
                    borderTopRightRadius: 26,
                    overflow: "hidden",
                    borderWidth: 1,
                    borderColor: dark ? "rgba(255,255,255,0.14)" : "rgba(255,255,255,0.8)",
                    maxHeight: "78%",
                  }}
                >
                  <BlurView
                    intensity={dark ? 55 : 70}
                    tint={dark ? "dark" : "light"}
                    style={{
                      backgroundColor: dark ? "rgba(24, 24, 27, 0.86)" : "rgba(255, 255, 255, 0.88)",
                      paddingHorizontal: 18,
                      paddingTop: 10,
                      paddingBottom: 24,
                      gap: 12,
                    }}
                  >
                    <View
                      style={{
                        width: 38,
                        height: 4,
                        borderRadius: 999,
                        backgroundColor: dark ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.16)",
                        alignSelf: "center",
                      }}
                    />
                    <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        {!!title && (
                          <T variant="headline" weight="700">
                            {title}
                          </T>
                        )}
                        {!!subtitle && (
                          <T variant="caption" color="muted">
                            {subtitle}
                          </T>
                        )}
                      </View>
                      <Tap
                        accessibilityRole="button"
                        accessibilityLabel="Close picker"
                        onPress={closeSheet}
                        style={{
                          width: 30,
                          height: 30,
                          borderRadius: 999,
                          backgroundColor: colors.sunken,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <X size={15} color={colors.ink} />
                      </Tap>
                    </View>
                    <ScrollView showsVerticalScrollIndicator={false} style={{ maxHeight: 320 }}>
                      {renderOptionRows(stagedVal, (opt, idx) => {
                        const ov = getOptVal(opt, idx);
                        setPendingConfirm((prev) => {
                          if (!(compKey in prev)) return prev;
                          const copy = { ...prev };
                          delete copy[compKey];
                          return copy;
                        });
                        setStagedSheetValue((prev) => ({ ...prev, [compKey]: ov }));
                        try {
                          haptic?.select?.();
                        } catch {}
                      })}
                    </ScrollView>
                    {activeSheetConfirm && stagedOpt ? (
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          flexWrap: "wrap",
                          gap: 8,
                          padding: 10,
                          borderRadius: 14,
                          borderWidth: 1,
                          borderColor: metricTonePalette(activeSheetConfirm.tone, colors, dark).border,
                          backgroundColor: metricTonePalette(activeSheetConfirm.tone, colors, dark).bg,
                        }}
                      >
                        <T variant="caption" weight="600" style={{ flex: 1, minWidth: 120 }}>
                          {activeSheetConfirm.prompt}
                        </T>
                        <View style={{ flexDirection: "row", gap: 6 }}>
                          <Button
                            title={activeSheetConfirm.confirmLabel}
                            variant="primary"
                            size="sm"
                            style={{ borderRadius: 999 }}
                            disabled={busyId !== null || Boolean(stagedOpt.disabled)}
                            accessibilityLabel={activeSheetConfirm.confirmLabel}
                            onPress={async () => {
                              setPendingConfirm((prev) => {
                                const copy = { ...prev };
                                delete copy[compKey];
                                return copy;
                              });
                              const ok = await commitSelection(stagedOpt, stagedIdx, true);
                              if (ok) closeSheet();
                            }}
                          />
                          <Button
                            title="Cancel"
                            variant="secondary"
                            size="sm"
                            style={{ borderRadius: 999 }}
                            accessibilityLabel="Cancel confirmation"
                            onPress={() =>
                              setPendingConfirm((prev) => {
                                const copy = { ...prev };
                                delete copy[compKey];
                                return copy;
                              })
                            }
                          />
                        </View>
                      </View>
                    ) : (
                      <Button
                        title={confirmLabel}
                        variant="primary"
                        size="md"
                        style={{ borderRadius: 999 }}
                        disabled={busyId !== null || !stagedOpt || Boolean(stagedOpt.disabled)}
                        onPress={async () => {
                          if (!stagedOpt || stagedOpt.disabled) return;
                          if (stagedConfirmCfg) {
                            setPendingConfirm((prev) => ({
                              ...prev,
                              [compKey]: {
                                prompt: stagedConfirmCfg.prompt,
                                confirmLabel: stagedConfirmCfg.confirmLabel,
                                tone: stagedConfirmCfg.tone === "negative" ? "negative" : "warning",
                                optionId: String(stagedOpt.id ?? stagedIdx),
                              },
                            }));
                            return;
                          }
                          const ok = await commitSelection(stagedOpt, stagedIdx, true);
                          if (ok) closeSheet();
                        }}
                        accessibilityLabel={confirmLabel}
                      />
                    )}
                  </BlurView>
                </View>
              </View>
            </RNModal>
          </View>
        );
      }
      case "Collapsible": {
        const compKey = `${comp.id}@${ctx.scopePath || ""}`;
        const openPath = typeof comp.openPath === "string" && comp.openPath.startsWith("/") ? comp.openPath : null;
        const defaultOpen = comp.defaultOpen !== undefined ? resolveDynamicBoolean(comp.defaultOpen, dataModel, ctx) : false;
        const boundVal = openPath ? getDataAtPointer(dataModel, openPath, ctx.scopePath) : undefined;
        const isOpen = openPath
          ? (typeof boundVal === "boolean" ? boundVal : defaultOpen)
          : (compKey in localCollapsibleOpen ? localCollapsibleOpen[compKey] : defaultOpen);
        const collapsedLabel = resolveDynamicString(comp.label, dataModel, ctx);
        const expandedLabel = comp.expandedLabel !== undefined ? resolveDynamicString(comp.expandedLabel, dataModel, ctx) : "";
        const displayLabel = isOpen && expandedLabel ? expandedLabel : collapsedLabel;
        const variant = comp.variant === "row" || comp.variant === "card" ? comp.variant : "subtle";

        const toggleOpen = () => {
          const next = !isOpen;
          haptic?.select?.();
          if (openPath) {
            void persistPointerPatch(openPath, next);
          } else {
            setLocalCollapsibleOpen((prev) => ({ ...prev, [compKey]: next }));
          }
        };

        const containerStyle =
          variant === "card"
            ? {
                borderWidth: 1,
                borderColor: colors.line,
                borderRadius: radius.md,
                backgroundColor: colors.sunken,
                overflow: "hidden" as const,
              }
            : variant === "row"
              ? {
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderColor: colors.line,
                }
              : undefined;

        return (
          <View style={[containerStyle, flexStyle]} accessibilityLabel={a11yLabel}>
            <Tap
              onPress={toggleOpen}
              accessibilityRole="button"
              accessibilityState={{ expanded: isOpen }}
              accessibilityLabel={displayLabel}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                paddingVertical: variant === "subtle" ? 6 : 10,
                paddingHorizontal: variant === "card" ? 12 : 2,
              }}
            >
              <T
                variant="footnote"
                weight="500"
                color={variant === "card" ? undefined : "muted"}
                style={{ flex: 1 }}
              >
                {displayLabel}
              </T>
              {isOpen ? (
                <ChevronDown size={14} color={colors.muted} />
              ) : (
                <ChevronRight size={14} color={colors.muted} />
              )}
            </Tap>
            {isOpen && (
              <View
                style={{
                  gap: 8,
                  paddingHorizontal: variant === "card" ? 12 : 0,
                  paddingTop: variant === "card" ? 10 : 4,
                  paddingBottom: variant === "subtle" ? 4 : 12,
                  borderTopWidth: variant === "card" ? StyleSheet.hairlineWidth : 0,
                  borderTopColor: colors.line,
                }}
              >
                {typeof comp.child === "string" ? renderNode(comp.child, ctx, depth + 1) : null}
                {comp.children !== undefined ? renderChildren(comp.children, ctx, depth + 1) : null}
              </View>
            )}
          </View>
        );
      }
      case "Banner": {
        const tone = typeof comp.tone === "string" ? comp.tone : "day";
        const pal = bannerTonePalette(tone, colors, dark);
        const heroValue = comp.heroValue !== undefined ? resolveDynamicString(comp.heroValue, dataModel, ctx) : "";
        const heroSubtitle = comp.heroSubtitle !== undefined ? resolveDynamicString(comp.heroSubtitle, dataModel, ctx) : "";
        const rawStats = comp.stats !== undefined ? resolveDynamicValue(comp.stats, dataModel, ctx) : [];
        const stats = Array.isArray(rawStats)
          ? rawStats
              .slice(0, 3)
              .filter((st): st is Record<string, unknown> => Boolean(st && typeof st === "object" && !Array.isArray(st)))
              .map((st) => ({
                value: resolveDynamicString(st.value, dataModel, ctx),
                label: resolveDynamicString(st.label, dataModel, ctx),
              }))
              .filter((st) => st.value || st.label)
          : [];
        const rawSegments = comp.segments !== undefined ? resolveDynamicValue(comp.segments, dataModel, ctx) : [];
        const segments = Array.isArray(rawSegments)
          ? rawSegments
              .slice(0, 32)
              .filter((seg): seg is Record<string, unknown> => Boolean(seg && typeof seg === "object" && !Array.isArray(seg)))
              .map((seg) => {
                const startPct = Math.max(0, Math.min(100, Number(seg.startPct) || 0));
                const maxWidth = Math.max(0, 100 - startPct);
                const widthPct = Math.max(0, Math.min(maxWidth, Number(seg.widthPct) || 0));
                const segTone = typeof seg.tone === "string" ? seg.tone : "accent";
                const segLabel = seg.label !== undefined ? resolveDynamicString(seg.label, dataModel, ctx) : "";
                return { startPct, widthPct, tone: segTone, label: segLabel };
              })
              .filter((seg) => seg.widthPct > 0)
          : [];
        const axisLabels = comp.axisLabels !== undefined ? resolveDynamicStringList(comp.axisLabels, dataModel, ctx).slice(0, 12) : [];

        const segColor = (segTone: string) => {
          if (segTone === "work") return colors.ink;
          if (segTone === "warning") return colors.warning;
          if (segTone === "negative") return colors.danger;
          if (segTone === "muted") return colors.muted;
          return colors.accent;
        };

        return (
          <View
            accessibilityLabel={a11yLabel || [heroValue, heroSubtitle].filter(Boolean).join(" ")}
            style={[
              {
                position: "relative",
                overflow: "hidden",
                padding: 14,
                borderRadius: 14,
                borderWidth: 1,
                borderColor: pal.border,
                backgroundColor: pal.bg,
                gap: 10,
              },
              flexStyle,
            ]}
          >
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                top: -32,
                right: -24,
                width: 148,
                height: 148,
                borderRadius: 74,
                backgroundColor: pal.glow,
              }}
            />
            {(heroValue || heroSubtitle) && (
              <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
                <View style={{ gap: 2, minWidth: 0, flex: 1 }}>
                  {heroValue ? (
                    <T
                      variant="title2"
                      weight="700"
                      numberOfLines={1}
                      style={{ fontSize: 28, lineHeight: 32, fontVariant: ["tabular-nums"] }}
                    >
                      {heroValue}
                    </T>
                  ) : null}
                  {heroSubtitle ? (
                    <T variant="caption" color="muted" numberOfLines={1} ellipsizeMode="tail">
                      {heroSubtitle}
                    </T>
                  ) : null}
                </View>
              </View>
            )}
            {stats.length > 0 && (
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "nowrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                {stats.map((st, idx) => (
                  <View key={idx} style={{ flex: 1, minWidth: 0 }}>
                    <T
                      variant="footnote"
                      weight="600"
                      numberOfLines={1}
                      ellipsizeMode="tail"
                      style={{ fontVariant: ["tabular-nums"] }}
                    >
                      {st.value}
                    </T>
                    <T variant="caption" color="muted" numberOfLines={1} ellipsizeMode="tail">
                      {st.label}
                    </T>
                  </View>
                ))}
              </View>
            )}
            {(segments.length > 0 || axisLabels.length > 0) && (
              <View style={{ gap: 5 }}>
                {segments.length > 0 && (
                  <View
                    style={{
                      position: "relative",
                      height: 9,
                      width: "100%",
                      borderRadius: 999,
                      backgroundColor: dark ? "rgba(255, 255, 255, 0.12)" : "rgba(15, 23, 42, 0.08)",
                      overflow: "hidden",
                    }}
                  >
                    {segments.map((seg, idx) => (
                      <View
                        key={idx}
                        style={{
                          position: "absolute",
                          top: 1,
                          bottom: 1,
                          left: `${seg.startPct}%`,
                          width: `${seg.widthPct}%`,
                          minWidth: 3,
                          borderRadius: 999,
                          backgroundColor: segColor(seg.tone),
                          opacity: seg.tone === "work" ? 0.72 : seg.tone === "muted" ? 0.55 : 0.92,
                        }}
                      />
                    ))}
                  </View>
                )}
                {axisLabels.length > 0 && (
                  <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                    {axisLabels.map((lbl, idx) => (
                      <T
                        key={idx}
                        variant="caption"
                        color="muted"
                        numberOfLines={1}
                        style={{ flexShrink: 1, minWidth: 0, fontSize: 10.5, fontVariant: ["tabular-nums"], textAlign: idx === 0 ? "left" : idx === axisLabels.length - 1 ? "right" : "center" }}
                      >
                        {lbl}
                      </T>
                    ))}
                  </View>
                )}
              </View>
            )}
          </View>
        );
      }
      case "QuestionCard": {
        const rawQuestionsVal = resolveDynamicValue(comp.questions, dataModel, ctx);
        const rawQuestions = Array.isArray(rawQuestionsVal) ? rawQuestionsVal : [];
        const questions: Array<{
          id: string;
          prompt: string;
          description?: string;
          options: Array<{ id: string; label: string; description?: string; badge?: string }>;
          allowCustom: boolean;
          customPlaceholder?: string;
          skippable: boolean;
        }> = [];
        for (let qi = 0; qi < Math.min(rawQuestions.length, 12); qi += 1) {
          const item = rawQuestions[qi];
          if (!item || typeof item !== "object") continue;
          const qObj = item as Record<string, unknown>;
          const qId = typeof qObj.id === "string" && qObj.id.trim() ? qObj.id.trim() : `q${qi + 1}`;
          const prompt = resolveDynamicString(qObj.prompt, dataModel, ctx).trim();
          if (!prompt) continue;
          const description = qObj.description !== undefined ? resolveDynamicString(qObj.description, dataModel, ctx).trim() : "";
          const rawOpts = Array.isArray(qObj.options) ? qObj.options : [];
          const options: Array<{ id: string; label: string; description?: string; badge?: string }> = [];
          for (let oi = 0; oi < Math.min(rawOpts.length, 9); oi += 1) {
            const o = rawOpts[oi];
            if (!o || typeof o !== "object") continue;
            const oObj = o as Record<string, unknown>;
            const oId = typeof oObj.id === "string" && oObj.id.trim() ? oObj.id.trim() : `opt${oi + 1}`;
            const label = resolveDynamicString(oObj.label, dataModel, ctx).trim();
            if (!label) continue;
            const oDesc = oObj.description !== undefined ? resolveDynamicString(oObj.description, dataModel, ctx).trim() : "";
            const badge = oObj.badge !== undefined ? resolveDynamicString(oObj.badge, dataModel, ctx).trim() : "";
            options.push({
              id: oId,
              label,
              ...(oDesc ? { description: oDesc } : {}),
              ...(badge ? { badge } : {}),
            });
          }
          if (options.length === 0) continue;
          questions.push({
            id: qId,
            prompt,
            ...(description ? { description } : {}),
            options,
            allowCustom: qObj.allowCustom === true,
            ...(typeof qObj.customPlaceholder === "string" && qObj.customPlaceholder.trim()
              ? { customPlaceholder: qObj.customPlaceholder.trim() }
              : {}),
            skippable: qObj.skippable !== false,
          });
        }
        if (questions.length === 0) return null;

        const { stepPath, answersPath, statusPath, activeIndex: step, answers, status: resolvedStatus, hasAnswers } =
          resolveQuestionCardState(surface, comp, dataModel, ctx);
        const activeIndex = Math.max(0, Math.min(questions.length - 1, step));

        const isAnswered = (ans: { optionId?: string; customText?: string } | undefined) =>
          Boolean(
            (typeof ans?.optionId === "string" && ans.optionId.trim().length > 0) ||
              (typeof ans?.customText === "string" && ans.customText.trim().length > 0),
          );

        const allowSkip = comp.allowSkip !== undefined ? resolveDynamicBoolean(comp.allowSkip, dataModel, ctx) : true;
        const allowDismiss = comp.allowDismiss !== undefined ? resolveDynamicBoolean(comp.allowDismiss, dataModel, ctx) : false;
        const backLabel = (comp.backLabel !== undefined ? resolveDynamicString(comp.backLabel, dataModel, ctx) : "Back") || "Back";
        const skipLabel = (comp.skipLabel !== undefined ? resolveDynamicString(comp.skipLabel, dataModel, ctx) : "Skip") || "Skip";
        const continueLabel =
          (comp.continueLabel !== undefined ? resolveDynamicString(comp.continueLabel, dataModel, ctx) : "Continue") || "Continue";
        const submitLabel = (comp.submitLabel !== undefined ? resolveDynamicString(comp.submitLabel, dataModel, ctx) : "Send") || "Send";
        const submittedTitle =
          (comp.submittedTitle !== undefined ? resolveDynamicString(comp.submittedTitle, dataModel, ctx) : "Answers sent") ||
          "Answers sent";
        const submittedSubtitle =
          comp.submittedSubtitle !== undefined ? resolveDynamicString(comp.submittedSubtitle, dataModel, ctx) : "";

        const setStep = (nextIdx: number) => {
          const bounded = Math.max(0, Math.min(questions.length - 1, nextIdx));
          if (preview) updatePointer(stepPath, bounded);
          else void persistPointerPatch(stepPath, bounded);
        };

        const setAnswers = (nextAnswers: typeof answers) => {
          if (preview) updatePointer(answersPath, nextAnswers);
          else void persistPointerPatch(answersPath, nextAnswers);
        };

        const submitAnswers = async (finalAnswers: typeof answers) => {
          if (preview) {
            updatePointer(answersPath, finalAnswers);
            updatePointer(statusPath, "submitted");
            setPreviewNotice("Preview mode: answers submitted locally without messaging a bot.");
            return;
          }
          const nextModel = setDataAtPointer(setDataAtPointer(dataModelRef.current, answersPath, finalAnswers), statusPath, "submitted");
          const summaryParts = questions.map((q) => {
            const ans = finalAnswers[q.id];
            const optLabel = ans?.optionId ? q.options.find((o) => o.id === ans.optionId)?.label : undefined;
            const valueText = optLabel || (ans?.customText?.trim() ? ans.customText.trim() : "Skipped");
            return `${q.prompt}: ${valueText}`;
          });
          const rawAction =
            comp.submitAction && typeof comp.submitAction === "object"
              ? JSON.parse(JSON.stringify(comp.submitAction))
              : { event: { name: "question_card.submit", context: {} } };
          if (rawAction.event && typeof rawAction.event === "object") {
            const existingCtx = rawAction.event.context && typeof rawAction.event.context === "object" ? rawAction.event.context : {};
            rawAction.event.context = {
              ...existingCtx,
              answers: finalAnswers,
              summary: summaryParts.join(" | "),
            };
            if (!rawAction.event.userMessage) {
              rawAction.event.userMessage = summaryParts.join("; ");
            }
          }
          if (!await triggerAction(comp, rawAction, ctx, nextModel)) return;
          if (surface.sendDataModel && rawAction.event) updatePointer(statusPath, "submitted");
          else void persistPointerPatch(statusPath, "submitted");
        };

        const resetPreview = () => {
          setAnswers({});
          setStep(0);
          updatePointer(statusPath, "pending");
          setPreviewNotice("");
        };

        if (resolvedStatus === "dismissed") {
          return (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <T variant="footnote" color="muted">
                Dismissed
              </T>
              {preview && (
                <Tap
                  onPress={resetPreview}
                  accessibilityRole="button"
                  accessibilityLabel="Start over"
                  style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 5, borderRadius: 8 }}
                >
                  <RefreshCw size={12} color={colors.muted} />
                  <T variant="caption" color="muted" weight="500">
                    Start over
                  </T>
                </Tap>
              )}
            </View>
          );
        }

        if (resolvedStatus === "submitted") {
          return (
            <View style={{ gap: 10 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <CheckCircle2 size={15} color="#10b981" />
                  <T variant="footnote" weight="600" style={{ color: "#10b981" }}>
                    {submittedTitle}
                  </T>
                </View>
                {preview && (
                  <Tap
                    onPress={resetPreview}
                    accessibilityRole="button"
                    accessibilityLabel="Start over"
                    style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 5, borderRadius: 8 }}
                  >
                    <RefreshCw size={12} color={colors.muted} />
                    <T variant="caption" color="muted" weight="500">
                      Start over
                    </T>
                  </Tap>
                )}
              </View>
              {submittedSubtitle ? (
                <T variant="caption" color="muted">
                  {submittedSubtitle}
                </T>
              ) : null}
              {hasAnswers && <View style={{ gap: 6, paddingTop: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line }}>
                {questions.map((q) => {
                  const ans = answers[q.id];
                  const optLabel = ans?.optionId ? q.options.find((o) => o.id === ans.optionId)?.label : undefined;
                  const valText = optLabel || (ans?.customText?.trim() ? ans.customText.trim() : "Skipped");
                  const isSkipped = valText === "Skipped";
                  return (
                    <View key={q.id} style={{ gap: 1 }}>
                      <T variant="caption" color="muted">
                        {q.prompt}
                      </T>
                      <T variant="footnote" weight={isSkipped ? "400" : "500"} color={isSkipped ? "muted" : "ink"}>
                        {valText}
                      </T>
                    </View>
                  );
                })}
              </View>}
            </View>
          );
        }

        const current = questions[activeIndex];
        const currentAns = answers[current.id];
        const currentAnswered = isAnswered(currentAns);
        const isFirst = activeIndex === 0;
        const isLast = activeIndex === questions.length - 1;
        const canSkip = allowSkip && current.skippable;
        const skippedIndices: number[] = [];
        for (let i = 0; i < questions.length - 1; i += 1) {
          if (!isAnswered(answers[questions[i].id])) skippedIndices.push(i);
        }
        const disabled = busyId === comp.id;
        const submitDisabled = disabled || !currentAnswered;
        const pageKey = scopedId(comp.id, ctx.scopePath) + ":" + current.id;
        const limit = screen.height < 700 || screen.fontScale > 1.2 ? 3 : 4;
        const count = Math.ceil(current.options.length / limit);
        const page = Math.min(choicePages[pageKey] ?? 0, count - 1);
        const turnPage = (index: number) => setChoicePages(old => ({ ...old, [pageKey]: index }));

        return (
          <View style={{ gap: 11 }}>
            <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <T variant="title2" weight="700">
                  {current.prompt}
                </T>
                {current.description ? (
                  <T variant="caption" color="muted">
                    {current.description}
                  </T>
                ) : null}
              </View>
              {allowDismiss && (
                <Tap
                  disabled={disabled}
                  onPress={async () => {
                    haptic.tap();
                    if (preview) {
                      updatePointer(statusPath, "dismissed");
                      setPreviewNotice("Preview mode: dismissed locally without messaging a bot.");
                      return;
                    }
                    if (comp.dismissAction && !await triggerAction(comp, comp.dismissAction, ctx)) return;
                    void persistPointerPatch(statusPath, "dismissed");
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Dismiss"
                  style={{ width: 44, height: 44, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: colors.sunken }}
                >
                  <X size={14} color={colors.muted} />
                </Tap>
              )}
            </View>

            <View style={{ backgroundColor: colors.sunken, borderRadius: radius.lg, paddingHorizontal: space.md }} accessibilityRole="radiogroup">
              {current.options.slice(page * limit, (page + 1) * limit).map((opt, idx) => {
                const selected = currentAns?.optionId === opt.id;
                return (
                  <Tap
                    key={opt.id}
                    disabled={disabled}
                    onPress={() => {
                      haptic.select();
                      setAnswers({ ...answers, [current.id]: { optionId: opt.id } });
                    }}
                    accessibilityRole="radio"
                    accessibilityState={{ selected, checked: selected, disabled }}
                    style={{
                      flexDirection: "row-reverse",
                      alignItems: "center",
                      gap: space.md,
                      paddingVertical: space.md,
                      minHeight: 54,
                      borderTopWidth: idx ? StyleSheet.hairlineWidth : 0,
                      borderColor: colors.lineStrong,
                    }}
                  >
                    <View
                      style={{
                        minWidth: 22,
                        minHeight: 22,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: selected ? colors.accent : colors.muted,
                        backgroundColor: selected ? colors.accent : "transparent",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {selected && <Check size={14} color={colors.onAccent} strokeWidth={2.75} />}
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <View style={{ gap: 2 }}>
                        <T variant="callout" weight="600">
                          {opt.label}
                        </T>
                        {opt.badge ? (
                          <T variant="footnote" color="accentText" weight="600">{opt.badge}</T>
                        ) : null}
                      </View>
                      {opt.description ? (
                        <T variant="subhead" color="muted">
                          {opt.description}
                        </T>
                      ) : null}
                    </View>
                  </Tap>
                );
              })}

            </View>
            {count > 1 && (
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Tap accessibilityRole="button" accessibilityLabel="Previous choices" disabled={!page} onPress={() => turnPage(page - 1)} style={{ padding: 12 }}><ArrowLeft color={page ? colors.ink : colors.faint} size={20} /></Tap>
                <T variant="footnote" color="muted">{`Page ${page + 1} of ${count}`}</T>
                <Tap accessibilityRole="button" accessibilityLabel="Next choices" disabled={page + 1 === count} onPress={() => turnPage(page + 1)} style={{ padding: 12 }}><ArrowRight color={page + 1 < count ? colors.ink : colors.faint} size={20} /></Tap>
              </View>
            )}
            <View>
              {current.allowCustom && (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 10,
                    paddingHorizontal: 11,
                    paddingVertical: 8,
                    borderRadius: radius.lg,
                    minHeight: 50,
                    borderWidth: 1,
                    borderColor: currentAns?.customText && !currentAns?.optionId ? colors.accent : colors.line,
                    backgroundColor: currentAns?.customText && !currentAns?.optionId ? colors.accentSoft : colors.sunken,
                  }}
                >
                  <View
                    style={{
                      minWidth: 19,
                      minHeight: 19,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: currentAns?.customText && !currentAns?.optionId ? colors.accent : colors.line,
                      backgroundColor: currentAns?.customText && !currentAns?.optionId ? colors.accent : colors.surface,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    {currentAns?.customText && !currentAns?.optionId ? (
                      <Check size={11} color={colors.onAccent} strokeWidth={2.75} />
                    ) : (
                      <T variant="caption" color="muted" weight="600" style={{ fontSize: 11, lineHeight: 14 }}>
                        +
                      </T>
                    )}
                  </View>
                  <TextInput
                    editable={!disabled}
                    value={currentAns?.customText ?? ""}
                    placeholder={current.customPlaceholder || "Something else…"}
                    placeholderTextColor={colors.muted}
                    onChangeText={(text) => {
                      const next = { ...answers };
                      if (text.length > 0) next[current.id] = { customText: text };
                      else if (next[current.id]?.customText !== undefined && !next[current.id]?.optionId) delete next[current.id];
                      setAnswers(next);
                    }}
                    style={{ flex: 1, color: colors.ink, fontSize: 13.5, paddingVertical: 2 }}
                  />
                </View>
              )}
            </View>

            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 8,
                paddingTop: 9,
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: colors.line,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                {questions.length > 1 && (
                  <>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }} accessibilityRole="tablist">
                      {questions.map((q, idx) => {
                        const isCur = idx === activeIndex;
                        const answered = isAnswered(answers[q.id]);
                        return (
                          <Tap
                            key={q.id}
                            disabled={disabled}
                            onPress={() => {
                              haptic.select();
                              setStep(idx);
                            }}
                            accessibilityRole="tab"
                            accessibilityState={{ selected: isCur }}
                            accessibilityLabel={`Question ${idx + 1} of ${questions.length}${answered ? ", answered" : ""}`}
                            style={{
                              width: isCur ? 18 : 7,
                              height: 7,
                              borderRadius: 999,
                              backgroundColor: isCur ? colors.accent : answered ? colors.accent : colors.line,
                              opacity: isCur ? 1 : answered ? 0.55 : 0.85,
                            }}
                          />
                        );
                      })}
                    </View>
                    <T variant="caption" color="muted" weight="500" style={{ fontVariant: ["tabular-nums"] }}>
                      {activeIndex + 1}/{questions.length}
                    </T>
                  </>
                )}
                {isLast && skippedIndices.length > 0 && (
                  <Tap
                    disabled={disabled}
                    onPress={() => {
                      haptic.tap();
                      setStep(skippedIndices[0]);
                    }}
                    accessibilityRole="button"
                    style={{
                      paddingHorizontal: 7,
                      paddingVertical: 2,
                      borderRadius: 999,
                      backgroundColor: dark ? "rgba(245,158,11,0.18)" : "rgba(217,119,6,0.12)",
                    }}
                  >
                    <T variant="caption" weight="500" style={{ color: colors.warning, fontSize: 11 }}>
                      {skippedIndices.length} skipped
                    </T>
                  </Tap>
                )}
              </View>

              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, marginLeft: "auto", maxWidth: "100%" }}>
                {!isFirst && (
                  <Tap
                    disabled={disabled}
                    onPress={() => {
                      haptic.tap();
                      setStep(activeIndex - 1);
                    }}
                    accessibilityRole="button"
                    style={{ paddingHorizontal: 14, justifyContent: "center", minHeight: 44, borderRadius: radius.pill, backgroundColor: colors.sunken }}
                  >
                    <T variant="footnote" color="muted" weight="500">
                      {backLabel}
                    </T>
                  </Tap>
                )}
                {canSkip && (
                  <Tap
                    disabled={disabled}
                    onPress={() => {
                      haptic.tap();
                      const next = { ...answers };
                      delete next[current.id];
                      setAnswers(next);
                      if (!isLast) setStep(activeIndex + 1);
                      else submitAnswers(next);
                    }}
                    accessibilityRole="button"
                    style={{ paddingHorizontal: 14, justifyContent: "center", minHeight: 44, borderRadius: radius.pill, backgroundColor: colors.sunken }}
                  >
                    <T variant="footnote" color="muted" weight="500">
                      {skipLabel}
                    </T>
                  </Tap>
                )}
                <Tap
                  disabled={submitDisabled}
                  preserveOpacity
                  onPress={() => {
                    haptic.tap();
                    if (!isLast) setStep(activeIndex + 1);
                    else submitAnswers(answers);
                  }}
                  accessibilityRole="button"
                  style={{
                    paddingHorizontal: space.lg,
                    paddingVertical: space.sm,
                    minHeight: 46,
                    justifyContent: "center",
                    borderRadius: radius.pill,
                    backgroundColor: submitDisabled ? colors.sunken : colors.accent,
                  }}
                >
                  <T variant="footnote" weight="600" color={submitDisabled ? "muted" : "onAccent"}>
                    {busyId === comp.id ? "Sending…" : isLast ? submitLabel : continueLabel}
                  </T>
                </Tap>
              </View>
            </View>
          </View>
        );
      }
      default:
        return null;
    }
  };

  const renderNode = (id: string, ctx: RenderCtx, depth: number): ReactNode => {
    if (depth > 24) return null;
    const comp = byId.get(id);
    if (!comp) return null;

    const a11y = comp["@accessibility"];
    const a11yLabel = a11y?.label !== undefined ? resolveDynamicString(a11y.label, dataModel, ctx) : undefined;
    const flexStyle = typeof comp.weight === "number" && comp.weight > 0 ? { flex: comp.weight } : undefined;

    const effectiveCatalog = comp["@catalogId"] || surface.catalogId || A2UI_BASIC_CATALOG_ID;
    if (effectiveCatalog === A2UI_BOTKINS_CATALOG_ID) {
      const botkinsNode = renderBotkinsComponent(comp, ctx, depth, flexStyle, a11yLabel);
      if (botkinsNode) return botkinsNode;
    }

    switch (comp.component) {
      case "Text": {
        const text = resolveDynamicString(comp.text, dataModel, ctx);
        const variant = typeof comp.variant === "string" ? comp.variant : "body";
        if (variant === "eyebrow") {
          return (
            <T
              variant="caption"
              weight="500"
              color="muted"
              accessibilityLabel={a11yLabel}
              style={[{ fontSize: 12, letterSpacing: 0.2 }, flexStyle]}
            >
              {text}
            </T>
          );
        }
        if (variant === "meta") {
          const serifFamily = Platform?.OS === "android" ? "serif" : "Georgia";
          return (
            <T
              variant="footnote"
              color="muted"
              accessibilityLabel={a11yLabel}
              style={[{ fontFamily: serifFamily, fontStyle: "italic" }, flexStyle]}
            >
              {text}
            </T>
          );
        }
        if (variant === "tabular") {
          return (
            <T
              variant="subhead"
              accessibilityLabel={a11yLabel}
              style={[{ fontVariant: ["tabular-nums"] }, flexStyle]}
            >
              {text}
            </T>
          );
        }
        const isEyebrow = variant === "h4" || variant === "h5";
        const tVariant = variant === "caption" || isEyebrow ? "caption" : variant === "h1" || variant === "h2" || variant === "h3" ? "headline" : "body";
        const editorialTextStyle =
          variant === "h1"
            ? { fontSize: 22, lineHeight: 27, letterSpacing: -0.55 }
            : variant === "h2"
              ? { fontSize: 18, lineHeight: 23, letterSpacing: -0.45 }
              : variant === "h3"
                ? { fontSize: 15.5, lineHeight: 20, letterSpacing: -0.3 }
                : isEyebrow
                  ? eyebrowStyle
                  : variant === "caption"
                    ? [editorialItalic, { fontWeight: "400" as const }]
                    : undefined;
        return (
          <T
            variant={tVariant}
            weight={variant === "h1" || variant === "h2" || variant === "h3" ? "700" : undefined}
            color={variant === "caption" || isEyebrow ? "muted" : undefined}
            accessibilityLabel={a11yLabel}
            style={[editorialTextStyle, flexStyle]}
          >
            {text}
          </T>
        );
      }
      case "Icon": {
        const name = typeof comp.name === "string" ? comp.name : resolveDynamicString(comp.name, dataModel, ctx);
        const IconComp = lookupIcon(name) ?? Info;
        return <IconComp size={16} color={colors.ink} accessibilityLabel={a11yLabel || name} />;
      }
      case "Image": {
        const url = resolveDynamicString(comp.url, dataModel, ctx);
        const desc = comp.description !== undefined ? resolveDynamicString(comp.description, dataModel, ctx) : "";
        if (preview) {
          return (
            <T variant="caption" color="muted">
              {desc || "Media preview disabled"}
            </T>
          );
        }
        if (!isSafeA2uiUrl(url, { allowDataImage: true })) {
          return (
            <T variant="caption" color="muted">
              {desc || "Image unavailable"}
            </T>
          );
        }
        const v = typeof comp.variant === "string" ? comp.variant : "mediumFeature";
        const sizeStyle =
          v === "icon"
            ? { width: 24, height: 24, borderRadius: 4 }
            : v === "avatar"
              ? { width: 40, height: 40, borderRadius: 20 }
              : v === "smallFeature"
                ? { width: "100%" as const, height: 110, borderRadius: radius.sm }
                : { width: "100%" as const, height: 180, borderRadius: radius.sm };
        const resizeMode = comp.fit === "contain" || comp.fit === "scaleDown" ? "contain" : comp.fit === "cover" ? "cover" : "stretch";
        return (
          <Image
            source={{ uri: url }}
            accessibilityLabel={desc || a11yLabel || "Image"}
            resizeMode={resizeMode}
            style={[sizeStyle, flexStyle]}
          />
        );
      }
      case "Video": {
        const url = resolveDynamicString(comp.url, dataModel, ctx);
        const posterUrl = comp.posterUrl !== undefined ? resolveDynamicString(comp.posterUrl, dataModel, ctx) : undefined;
        const desc = comp.description !== undefined ? resolveDynamicString(comp.description, dataModel, ctx) : undefined;
        if (preview) {
          return (
            <T variant="caption" color="muted">
              {desc || "Video disabled in preview"}
            </T>
          );
        }
        return <MobileInlineVideoPlayer url={url} posterUrl={posterUrl} description={desc} />;
      }
      case "AudioPlayer": {
        const url = resolveDynamicString(comp.url, dataModel, ctx);
        const desc = comp.description !== undefined ? resolveDynamicString(comp.description, dataModel, ctx) : undefined;
        if (preview) {
          return (
            <T variant="caption" color="muted">
              {desc || "AudioPlayer disabled in preview"}
            </T>
          );
        }
        return <MobileInlineAudioPlayer url={url} description={desc} />;
      }
      case "Row": {
        const isMetricsRow =
          Array.isArray(comp.children) &&
          comp.children.length > 1 &&
          comp.children.every((cid) => byId.get(String(cid))?.component === "Metric");
        return (
          <View
            accessibilityLabel={a11yLabel}
            style={[
              {
                flexDirection: "row",
                flexWrap: "wrap",
                gap: 10,
                justifyContent: justifyStyle(comp.justify),
                alignItems: isMetricsRow ? "stretch" : alignStyle(comp.align),
              },
              flexStyle,
            ]}
          >
            {renderChildren(comp.children, ctx, depth, isMetricsRow ? { flexGrow: 1, flexShrink: 1, flexBasis: 120, minWidth: 0 } : { flexShrink: 1, minWidth: 0, maxWidth: "100%" })}
          </View>
        );
      }
      case "Column":
        return (
          <View
            accessibilityLabel={a11yLabel}
            style={[
              {
                flexDirection: "column",
                gap: 12,
                justifyContent: justifyStyle(comp.justify),
                alignItems: alignStyle(comp.align ?? "stretch"),
              },
              flexStyle,
            ]}
          >
            {renderChildren(comp.children, ctx, depth)}
          </View>
        );
      case "List": {
        const horizontal = comp.direction === "horizontal";
        if (horizontal) {
          return (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10 }}>
              {renderChildren(comp.children, ctx, depth)}
            </ScrollView>
          );
        }
        return (
          <View style={[{ gap: 10, alignItems: alignStyle(comp.align ?? "stretch") }, flexStyle]} accessibilityLabel={a11yLabel}>
            {renderChildren(comp.children, ctx, depth)}
          </View>
        );
      }
      case "Card":
        return (
          <View
            accessibilityLabel={a11yLabel}
            style={[
              {
                backgroundColor: colors.sunken,
                borderRadius: 16,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: hairline,
                padding: 16,
              },
              flexStyle,
            ]}
          >
            {typeof comp.child === "string" ? renderNode(comp.child, { ...ctx, isRoot: false }, depth + 1) : null}
          </View>
        );
      case "Divider": {
        const vertical = comp.axis === "vertical";
        return (
          <View
            style={
              vertical
                ? { width: StyleSheet.hairlineWidth, alignSelf: "stretch", backgroundColor: colors.line }
                : { height: StyleSheet.hairlineWidth, width: "100%", backgroundColor: colors.line }
            }
          />
        );
      }
      case "Button": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const variant = comp.variant === "primary" ? "primary" : comp.variant === "borderless" ? "ghost" : "secondary";
        const label =
          comp.labelTemplate !== undefined
            ? interpolateA2uiTemplate(resolveDynamicString(comp.labelTemplate, dataModel, ctx), dataModel, ctx)
            : typeof comp.child === "string"
              ? labelOfChild(comp.child, ctx)
              : "";
        const fnName = (comp.action as any)?.functionCall?.["@call"];
        const isClientNav = fnName === "openUrl" || fnName === "openSpace" || fnName === "copyToClipboard";
        const hasModalOpener = typeof ctx.modalOpener === "function";
        const checkErrs = evaluateChecks(comp, dataModel, ctx);
        const answered = !hasModalOpener && Boolean(a2uiActionReceipt(surface, comp.id, comp.action, ctx));
        const disabled = answered || (!hasModalOpener && !isClientNav && (busyId !== null || walletDone)) || checkErrs.length > 0;
        const baseTitle = label || (comp.action as any)?.event?.name || (comp.action as any)?.functionCall?.["@call"] || "Action";
        const optState = optimisticButtons[comp.id];
        const confirmCfg =
          !(hasModalOpener && ctx.suppressTriggerAction) && !isNoopA2uiAction(comp.action)
            ? resolveActionConfirmConfig(
                {
                  confirm: comp.confirm,
                  action: comp.action,
                  label: baseTitle,
                  title: a11yLabel || baseTitle,
                  id: comp.id,
                  tone: typeof comp.tone === "string" ? comp.tone : undefined,
                },
                dataModel,
                ctx,
              )
            : null;
        const activeConfirm = pendingConfirm[compKey];
        if (!answered && activeConfirm) {
          const warnPal = metricTonePalette(activeConfirm.tone, colors, dark);
          return (
            <View
              style={[
                {
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: 8,
                  padding: 9,
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: warnPal.border,
                  backgroundColor: warnPal.bg,
                },
                flexStyle,
              ]}
            >
              <T variant="caption" weight="600" style={{ flex: 1, minWidth: 120 }}>
                {activeConfirm.prompt}
              </T>
              <View style={confirmButtons}>
                <Button
                  title={activeConfirm.confirmLabel}
                  variant="primary"
                  size="sm"
                  style={{ borderRadius: 999 }}
                  loading={busyId === comp.id || optState === "sending"}
                  disabled={disabled}
                  accessibilityLabel={activeConfirm.confirmLabel}
                  onPress={() => {
                    setPendingConfirm((prev) => {
                      const copy = { ...prev };
                      delete copy[compKey];
                      return copy;
                    });
                    if (ctx.modalOpener) ctx.modalOpener();
                    if (!isNoopA2uiAction(comp.action)) void triggerAction(comp, comp.action, ctx);
                  }}
                />
                <Button
                  title={walletCard ? "Keep request" : "Cancel"}
                  variant="secondary"
                  size="sm"
                  style={{ borderRadius: 999 }}
                  accessibilityLabel={walletCard ? "Keep request" : "Cancel confirmation"}
                  onPress={() =>
                    setPendingConfirm((prev) => {
                      const copy = { ...prev };
                      delete copy[compKey];
                      return copy;
                    })
                  }
                />
              </View>
            </View>
          );
        }
        return (
          <Button
            title={copiedId === comp.id ? "Copied" : !answered && optState === "sent" ? "Sent" : baseTitle}
            icon={answered || optState === "sent" ? Check : undefined}
            variant={variant}
            size="sm"
            style={{ borderRadius: 999 }}
            loading={busyId === comp.id || optState === "sending"}
            disabled={disabled}
            accessibilityLabel={a11yLabel || baseTitle}
            onPress={() => {
              if (ctx.modalOpener && ctx.suppressTriggerAction) {
                ctx.modalOpener();
                return;
              }
              if (confirmCfg) {
                setPendingConfirm((prev) => ({
                  ...prev,
                  [compKey]: {
                    prompt: confirmCfg.prompt,
                    confirmLabel: confirmCfg.confirmLabel,
                    tone: confirmCfg.tone === "negative" ? "negative" : "warning",
                  },
                }));
                return;
              }
              if (ctx.modalOpener) ctx.modalOpener();
              if (!isNoopA2uiAction(comp.action)) void triggerAction(comp, comp.action, ctx);
            }}
          />
        );
      }
      case "TextField": {
        const label = resolveDynamicString(comp.label, dataModel, ctx);
        const value = resolveDynamicString(comp.value, dataModel, ctx);
        const placeholder = comp.placeholder !== undefined ? resolveDynamicString(comp.placeholder, dataModel, ctx) : "";
        const variant = typeof comp.variant === "string" ? comp.variant : "shortText";
        const pointer = boundPathOf(comp.value, ctx.scopePath);
        const checkErrs = evaluateChecks(comp, dataModel, ctx);
        return (
          <View style={[{ gap: 4 }, flexStyle]}>
            <T variant="footnote" color="muted" weight="600">
              {label}
            </T>
            <TextInput
              value={value}
              placeholder={placeholder}
              placeholderTextColor={colors.muted}
              secureTextEntry={variant === "obscured"}
              multiline={variant === "longText"}
              keyboardType={variant === "number" ? "numeric" : "default"}
              accessibilityLabel={a11yLabel || label}
              onChangeText={(next) => updatePointer(pointer, next)}
              style={{
                borderRadius: radius.sm,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: colors.line,
                backgroundColor: colors.sunken,
                color: colors.ink,
                paddingHorizontal: space.sm,
                paddingVertical: space.xs,
                minHeight: variant === "longText" ? 72 : 38,
              }}
            />
            {checkErrs.length > 0 && (
              <T variant="caption" color="danger">
                {checkErrs[0]}
              </T>
            )}
          </View>
        );
      }
      case "CheckBox": {
        const label = resolveDynamicString(comp.label, dataModel, ctx);
        const checked = resolveDynamicBoolean(comp.value, dataModel, ctx);
        const pointer = boundPathOf(comp.value, ctx.scopePath);
        const checkErrs = evaluateChecks(comp, dataModel, ctx);
        return (
          <View style={[{ gap: 4 }, flexStyle]}>
            <Tap
              accessibilityRole="checkbox"
              accessibilityState={{ checked }}
              accessibilityLabel={a11yLabel || label}
              onPress={() => void persistPointerPatch(pointer, !checked)}
              style={{ flexDirection: "row", alignItems: "center", gap: 11, paddingVertical: 3 }}
            >
              <View
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 6,
                  borderWidth: 1.5,
                  borderColor: checked ? colors.accent : colors.line,
                  backgroundColor: checked ? colors.accent : colors.surface,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {checked && (
                  <Svg width={13} height={13} viewBox="0 0 12 12">
                    <Polyline
                      points="2.2,6.2 4.8,8.8 9.8,3.4"
                      fill="none"
                      stroke={colors.onAccent}
                      strokeWidth={2.2}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </Svg>
                )}
              </View>
              <T
                variant="body"
                style={{
                  flex: 1,
                  color: checked ? colors.muted : colors.ink,
                  textDecorationLine: checked ? "line-through" : "none",
                }}
              >
                {label}
              </T>
            </Tap>
            {checkErrs.length > 0 && (
              <T variant="caption" color="danger">
                {checkErrs[0]}
              </T>
            )}
          </View>
        );
      }
      case "ChoicePicker": {
        const label = comp.label !== undefined ? resolveDynamicString(comp.label, dataModel, ctx) : "";
        const { path: pointer, value } = a2uiAnswerField(comp, "value", dataModel, ctx);
        const selected = resolveDynamicStringList(value, dataModel, ctx);
        const multiple = comp.variant === "multipleSelection";
        const options = Array.isArray(comp.options) ? (comp.options as Array<{ label: unknown; value: string }>) : [];
        const filterText = (choiceFilter[comp.id] || "").trim().toLowerCase();
        const filtered = filterText
          ? options.filter((o) => resolveDynamicString(o.label, dataModel, ctx).toLowerCase().includes(filterText))
          : options;
        const toggle = (val: string) => {
          const next = multiple
            ? selected.includes(val)
              ? selected.filter((s) => s !== val)
              : [...selected, val]
            : [val];
          void persistPointerPatch(pointer, next);
        };
        const checkErrs = evaluateChecks(comp, dataModel, ctx);
        return (
          <View style={[{ gap: space.xs }, flexStyle]}>
            {!!label && (
              <T variant="footnote" color="muted" weight="600">
                {label}
              </T>
            )}
            {comp.filterable === true && (
              <TextInput
                value={choiceFilter[comp.id] || ""}
                placeholder="Filter options…"
                placeholderTextColor={colors.muted}
                onChangeText={(next) => setChoiceFilter((prev) => ({ ...prev, [comp.id]: next }))}
                style={{
                  borderRadius: radius.sm,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: colors.line,
                  backgroundColor: colors.sunken,
                  color: colors.ink,
                  paddingHorizontal: space.sm,
                  paddingVertical: space.xs,
                }}
              />
            )}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
              {filtered.map((opt) => {
                const optLabel = resolveDynamicString(opt.label, dataModel, ctx);
                const isSelected = selected.includes(opt.value);
                return (
                  <Tap
                    key={opt.value}
                    onPress={() => toggle(opt.value)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSelected }}
                    accessibilityLabel={optLabel}
                    style={{
                      paddingHorizontal: space.sm,
                      paddingVertical: 6,
                      borderRadius: 999,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: isSelected ? colors.accent : colors.line,
                      backgroundColor: isSelected ? colors.accent : colors.sunken,
                    }}
                  >
                    <T variant="footnote" weight="600" style={{ color: isSelected ? colors.onAccent : colors.ink }}>
                      {optLabel}
                    </T>
                  </Tap>
                );
              })}
            </View>
            {checkErrs.length > 0 && (
              <T variant="caption" color="danger">
                {checkErrs[0]}
              </T>
            )}
          </View>
        );
      }
      case "Slider": {
        const label = comp.label !== undefined ? resolveDynamicString(comp.label, dataModel, ctx) : "";
        const min = typeof comp.min === "number" ? comp.min : 0;
        const max = typeof comp.max === "number" ? comp.max : 100;
        const val = resolveDynamicNumber(comp.value, dataModel, ctx);
        const step = typeof comp.steps === "number" && comp.steps > 0 ? (max - min) / comp.steps : Math.max(1, Math.round((max - min) / 10));
        const pointer = boundPathOf(comp.value, ctx.scopePath);
        const clamp = (n: number) => Math.max(min, Math.min(max, Math.round(n * 100) / 100));
        const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
        const checkErrs = evaluateChecks(comp, dataModel, ctx);
        return (
          <View style={[{ gap: 6 }, flexStyle]}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <T variant="footnote" color="muted" weight="600" style={{ flex: 1, minWidth: 0 }}>
                {label}
              </T>
              <T variant="footnote" weight="600" numberOfLines={1} style={{ flexShrink: 0, fontVariant: ["tabular-nums"] }}>
                {String(val)}
              </T>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Tap
                onPress={() => updatePointer(pointer, clamp(val - step))}
                accessibilityLabel={`Decrease ${label || "slider"}`}
                style={{ padding: 6, borderRadius: radius.sm, backgroundColor: colors.sunken, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}
              >
                <Minus size={14} color={colors.ink} />
              </Tap>
              <View style={{ flex: 1, height: 6, borderRadius: 3, backgroundColor: colors.sunken, overflow: "hidden" }}>
                <View style={{ width: `${pct}%`, height: "100%", backgroundColor: colors.accent }} />
              </View>
              <Tap
                onPress={() => updatePointer(pointer, clamp(val + step))}
                accessibilityLabel={`Increase ${label || "slider"}`}
                style={{ padding: 6, borderRadius: radius.sm, backgroundColor: colors.sunken, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}
              >
                <Plus size={14} color={colors.ink} />
              </Tap>
            </View>
            {checkErrs.length > 0 && (
              <T variant="caption" color="danger">
                {checkErrs[0]}
              </T>
            )}
          </View>
        );
      }
      case "DateTimeInput": {
        const label = comp.label !== undefined ? resolveDynamicString(comp.label, dataModel, ctx) : "";
        const val = resolveDynamicString(comp.value, dataModel, ctx);
        const pointer = boundPathOf(comp.value, ctx.scopePath);
        const placeholder = comp.enableTime && !comp.enableDate ? "HH:MM" : comp.enableTime ? "YYYY-MM-DDTHH:MM" : "YYYY-MM-DD";
        const checkErrs = evaluateChecks(comp, dataModel, ctx);
        return (
          <View style={[{ gap: 4 }, flexStyle]}>
            {!!label && (
              <T variant="footnote" color="muted" weight="600">
                {label}
              </T>
            )}
            <TextInput
              value={val}
              placeholder={placeholder}
              placeholderTextColor={colors.muted}
              accessibilityLabel={a11yLabel || label || "Date and time"}
              onChangeText={(next) => updatePointer(pointer, next)}
              style={{
                borderRadius: radius.sm,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: colors.line,
                backgroundColor: colors.sunken,
                color: colors.ink,
                paddingHorizontal: space.sm,
                paddingVertical: space.xs,
              }}
            />
            {checkErrs.length > 0 && (
              <T variant="caption" color="danger">
                {checkErrs[0]}
              </T>
            )}
          </View>
        );
      }
      case "Tabs": {
        const tabs = Array.isArray(comp.tabs) ? (comp.tabs as Array<{ title: unknown; child: string }>) : [];
        const activeIdx = Math.min(tabSelection[comp.id] ?? 0, Math.max(0, tabs.length - 1));
        const activeTab = tabs[activeIdx];
        return (
          <View style={[{ gap: space.sm }, flexStyle]}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line, paddingBottom: space.xs }}>
              {tabs.map((tab, idx) => {
                const title = resolveDynamicString(tab.title, dataModel, ctx);
                const active = idx === activeIdx;
                return (
                  <Tap
                    key={idx}
                    onPress={() => setTabSelection((prev) => ({ ...prev, [comp.id]: idx }))}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={title}
                    style={{
                      paddingHorizontal: space.sm,
                      paddingVertical: 5,
                      borderRadius: radius.sm,
                      backgroundColor: active ? colors.accent : "transparent",
                    }}
                  >
                    <T variant="footnote" weight="600" style={{ color: active ? colors.onAccent : colors.muted }}>
                      {title}
                    </T>
                  </Tap>
                );
              })}
            </View>
            {activeTab && renderNode(activeTab.child, ctx, depth + 1)}
          </View>
        );
      }
      case "Modal": {
        const triggerId = typeof comp.trigger === "string" ? comp.trigger : "";
        const contentId = typeof comp.content === "string" ? comp.content : "";
        const isOpen = openModalId === comp.id;
        const openModal = () => setOpenModalId(comp.id);
        const triggerComp = byId.get(triggerId);
        const triggerCtx: RenderCtx = { ...ctx, modalOpener: openModal };
        const contentCtx: RenderCtx = { ...ctx, modalOpener: undefined };
        return (
          <View style={flexStyle}>
            {triggerComp?.component === "Button" ? (
              renderNode(triggerId, triggerCtx, depth + 1)
            ) : (
              <Tap onPress={openModal} accessibilityLabel={a11yLabel || "Open modal"}>
                {renderNode(triggerId, triggerCtx, depth + 1)}
              </Tap>
            )}
            {isOpen && (
              <RNModal visible transparent animationType="fade" onRequestClose={() => setOpenModalId(null)}>
                <View
                  style={{
                    flex: 1,
                    backgroundColor: dark ? "rgba(0, 0, 0, 0.56)" : "rgba(15, 23, 42, 0.28)",
                    justifyContent: "flex-end",
                    padding: space.md,
                  }}
                >
                  <BlurView
                    intensity={dark ? 45 : 32}
                    tint={dark ? "dark" : "light"}
                    style={StyleSheet.absoluteFill}
                  />
                  <View
                    style={{
                      backgroundColor: colors.surface,
                      borderRadius: 22,
                      borderWidth: 1,
                      borderColor: colors.line,
                      padding: 20,
                      gap: space.md,
                      maxHeight: "82%",
                    }}
                  >
                    <View style={{ alignItems: "flex-end" }}>
                      <Tap
                        onPress={() => setOpenModalId(null)}
                        accessibilityRole="button"
                        accessibilityLabel="Close dialog"
                        style={{
                          width: 32,
                          height: 32,
                          borderRadius: 999,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: colors.line,
                          backgroundColor: colors.sunken,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <X size={16} color={colors.muted} />
                      </Tap>
                    </View>
                    <ScrollView showsVerticalScrollIndicator={false}>
                      <View style={{ gap: 12 }}>
                        {renderNode(contentId, contentCtx, depth + 1)}
                      </View>
                    </ScrollView>
                  </View>
                </View>
              </RNModal>
            )}
          </View>
        );
      }
      default:
        return (
          <View
            style={{
              padding: space.sm,
              borderRadius: radius.sm,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: colors.line,
            }}
          >
            <T variant="caption" color="muted">
              {`Unsupported component: ${comp.component}`}
            </T>
          </View>
        );
    }
  };

  const effectiveRootId = unwrapCardId("root");
  const effectiveRootComp = byId.get(effectiveRootId);
  const isFramelessRoot = Boolean(effectiveRootComp && SELF_CONTAINED_ROOT_COMPONENTS.has(effectiveRootComp.component));

  const renderRootContent = () => {
    const startDepth = effectiveRootId === "root" ? 0 : 1;
    if (surface.surfaceId.startsWith("payment_approval_") && effectiveRootComp?.component === "Column" && Array.isArray(effectiveRootComp.children)) {
      const ids = effectiveRootComp.children.map(String);
      const details = ids.filter(id => id.startsWith("item_") || id.startsWith("cost_"));
      const actions = ["payment_cancel", "payment_wallet", "payment_review", "payment_show_browser"];
      const ctx = { scopePath: "" };
      const pageKey = `order:${surface.surfaceId}`;
      const count = Math.ceil(details.length / 3);
      const page = Math.max(0, Math.min(choicePages[pageKey] ?? 0, count - 1));
      const move = (next: number) => setChoicePages(old => ({ ...old, [pageKey]: next }));
      return <View style={{ gap: space.md }}>
        {renderChildren(ids.filter(id => ["title", "site", "status"].includes(id)), ctx, startDepth)}
        {count > 0 && <View style={{ borderRadius: radius.lg, backgroundColor: colors.sunken, paddingHorizontal: space.md }}>
          {details.slice(page * 3, page * 3 + 3).map((id, index) => <View key={id} style={{ paddingVertical: space.md, borderTopWidth: index ? StyleSheet.hairlineWidth : 0, borderTopColor: colors.lineStrong }}>{renderNode(id, ctx, startDepth + 1)}</View>)}
          {count > 1 && <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Tap accessibilityRole="button" accessibilityLabel="Previous items" disabled={!page} onPress={() => move(page - 1)} style={{ padding: 12 }}><ArrowLeft size={20} color={page ? colors.ink : colors.faint} /></Tap>
            <T variant="footnote" color="muted">{`Page ${page + 1} of ${count}`}</T>
            <Tap accessibilityRole="button" accessibilityLabel="Next items" disabled={page + 1 === count} onPress={() => move(page + 1)} style={{ padding: 12 }}><ArrowRight size={20} color={page + 1 < count ? colors.ink : colors.faint} /></Tap>
          </View>}
        </View>}
        {renderChildren(ids.filter(id => !["title", "site", "status"].includes(id) && !details.includes(id) && !actions.includes(id)), ctx, startDepth)}
        {renderChildren(actions.filter(id => ids.includes(id)), ctx, startDepth)}
      </View>;
    }
    return renderNode(effectiveRootId, { scopePath: "", isRoot: true }, startDepth);
  };

  if (surface.state === "dismissed") {
    const summary = summarizeA2uiSurface({ ...surface, dataModel });
    return (
      <View
        style={{
          backgroundColor: colors.sunken,
          borderRadius: 23,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: hairline,
          padding: 16,
          gap: space.sm,
          opacity: 0.72,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <Badge label="Dismissed" tone="neutral" />
          <T variant="footnote" color="muted" numberOfLines={1} style={[{ flex: 1 }, editorialItalic]}>
            {summary.lines[0] || surface.surfaceId}
          </T>
          <Tap onPress={() => setExpandedDismissed((v) => !v)} accessibilityLabel={expandedDismissed ? "Hide surface" : "Show surface"}>
            <T variant="caption" color="muted" weight="600">
              {expandedDismissed ? "Hide" : "Show"}
            </T>
          </Tap>
        </View>
        {expandedDismissed && renderRootContent()}
      </View>
    );
  }

  return (
    <View
      accessibilityLabel={`Interactive UI ${surface.surfaceId}`}
      testID={isFramelessRoot ? `a2ui-surface-frameless-${surface.surfaceId}` : `a2ui-surface-${surface.surfaceId}`}
      style={
        isFramelessRoot
          ? { gap: 10 }
          : {
              backgroundColor: colors.surface,
              borderRadius: 22,
              borderWidth: 1,
              borderColor: hairline,
              padding: 20,
              gap: 14,
              ...cardShadow,
            }
      }
    >
      {renderRootContent()}
      {!preview && surface.state === "dispatched" && (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
            paddingTop: isFramelessRoot ? 10 : space.sm,
            paddingHorizontal: isFramelessRoot ? 14 : 0,
            paddingBottom: isFramelessRoot ? 10 : 0,
            borderTopWidth: isFramelessRoot ? 0 : StyleSheet.hairlineWidth,
            borderTopColor: hairline,
            borderWidth: isFramelessRoot ? StyleSheet.hairlineWidth : 0,
            borderColor: isFramelessRoot ? hairline : "transparent",
            borderRadius: isFramelessRoot ? 16 : 0,
            backgroundColor: isFramelessRoot ? colors.surface : "transparent",
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <CheckCircle2 size={14} color={accentPrimaryBg} />
            <T variant="footnote" color="muted" style={editorialItalic}>
              {`Dispatched to ${surface.dispatchedBotName || "bot"}`}
            </T>
          </View>
          {!!surface.dispatchedChatId && (
            <Button
              title="Open chat"
              icon={ArrowUpRight}
              variant="secondary"
              size="sm"
              style={{ borderRadius: 999 }}
              accessibilityLabel={`Open chat with ${surface.dispatchedBotName || "bot"}`}
              onPress={() => {
                if (onOpenChat) onOpenChat(surface.dispatchedChatId!);
                else openChat(surface.dispatchedChatId!);
              }}
            />
          )}
        </View>
      )}
      {preview && !!previewNotice && (
        <View
          style={{
            backgroundColor: colors.sunken,
            borderRadius: radius.sm,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.line,
            paddingHorizontal: space.sm,
            paddingVertical: 6,
          }}
        >
          <T variant="caption" color="muted">
            {previewNotice}
          </T>
        </View>
      )}
      {panel}
      {!!error && (
        <T variant="footnote" color="danger">
          {error}
        </T>
      )}
    </View>
  );
}
