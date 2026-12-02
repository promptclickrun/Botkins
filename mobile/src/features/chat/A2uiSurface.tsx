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
  ChevronUp,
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
import { LinearGradient } from "expo-linear-gradient";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Image, Linking, Modal as RNModal, ScrollView, StyleSheet, TextInput, useWindowDimensions, View } from "react-native";
import { Svg, Circle, Line, Polyline } from "react-native-svg";
import type { A2uiActionPayload, A2uiComponent, A2uiFunctionRpcPayload, A2uiPatchDataPayload, A2uiSurface as A2uiSurfaceData } from "@/link/types";
import { type AvatarState, useBots, usePart } from "@/state/hooks";
import { chatA2uiAction, chatA2uiFunction, chatA2uiPatchData } from "@/state/link";
import { showToast } from "@/state/store";
import { openLink } from "@/ui/LinkHold";
import { Badge, BotAvatar, Button, haptic, radius, space, T, Tap, useTheme } from "@/ui";
import { resolveA2uiAvatarState } from "../../../link-host/avatar-activity.mjs";
import { audioModule } from "@/features/voice/native";
import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_BOTKINS_CATALOG_ID,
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
  resolveDailyBrief,
  stackA2uiTable,
  resolveActionEvent,
  resolveDynamicBoolean,
  resolveDynamicNumber,
  resolveDynamicString,
  resolveDynamicStringList,
  resolveDynamicValue,
  resolveNutritionFacts,
  setDataAtPointer,
  summarizeA2uiSurface,
  type A2uiDailyBriefAction,
  type A2uiDailyBriefEvent,
  type A2uiDailyBriefGroup,
  type A2uiDailyBriefWeatherTone,
} from "../../../link-host/a2ui.mjs";
import { openChat, openSpace } from "./navigate";

// Single active media coordinator across all A2UI surfaces on the phone.
let activeMediaStop: (() => void) | null = null;
function claimMobileMedia(stopFn: () => void) {
  if (activeMediaStop && activeMediaStop !== stopFn) {
    try {
      activeMediaStop();
    } catch {
      // ignore stop errors on unmounted players
    }
  }
  activeMediaStop = stopFn;
}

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

type RenderCtx = {
  scopePath: string;
  itemIndex?: number;
  modalOpener?: () => void;
  suppressTriggerAction?: boolean;
  inDeck?: boolean;
  onDeckStepComplete?: (outcome?: "done" | "skipped" | "confirmed" | "dismissed") => void;
};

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
      ? { bg: "rgba(245, 158, 11, 0.15)", border: "rgba(245, 158, 11, 0.34)", figure: "#FBBF24", label: "#EAB364" }
      : { bg: "#FEF6E7", border: "#F4D399", figure: "#B76A09", label: "#8F5610" };
  }
  if (tone === "positive") {
    return dark
      ? { bg: "rgba(16, 185, 129, 0.15)", border: "rgba(16, 185, 129, 0.32)", figure: "#4ADE80", label: "#86EFAC" }
      : { bg: "#EAF8F0", border: "#A7DFC1", figure: "#15803D", label: "#1C6B3A" };
  }
  if (tone === "negative") {
    return dark
      ? { bg: "rgba(239, 68, 68, 0.15)", border: "rgba(239, 68, 68, 0.34)", figure: "#F87171", label: "#FCA5A5" }
      : { bg: "#FDECEC", border: "#F4B4B4", figure: colors.danger, label: colors.danger };
  }
  if (tone === "accent") {
    return dark
      ? { bg: "rgba(96, 165, 250, 0.16)", border: "rgba(96, 165, 250, 0.32)", figure: colors.accent, label: colors.muted }
      : { bg: "rgba(37, 99, 235, 0.08)", border: "rgba(37, 99, 235, 0.24)", figure: colors.accent, label: colors.muted };
  }
  return { bg: colors.sunken, border: colors.line, figure: colors.ink, label: colors.muted };
}

function heroTonePalette(
  tone: unknown,
  colors: { sunken: string; line: string; ink: string; muted: string; accent: string; surface: string },
  dark: boolean,
) {
  if (tone === "lavender") {
    return dark
      ? { bg: "rgba(139, 92, 246, 0.20)", border: "rgba(167, 139, 250, 0.34)", accent: "#C4B5FD", chipBg: "rgba(255, 255, 255, 0.08)" }
      : { bg: "#F3E8FF", border: "#DDD6FE", accent: "#7C3AED", chipBg: "rgba(255, 255, 255, 0.78)" };
  }
  if (tone === "sage") {
    return dark
      ? { bg: "rgba(16, 185, 129, 0.18)", border: "rgba(52, 211, 153, 0.32)", accent: "#6EE7B7", chipBg: "rgba(255, 255, 255, 0.08)" }
      : { bg: "#ECFDF5", border: "#BBF7D0", accent: "#059669", chipBg: "rgba(255, 255, 255, 0.78)" };
  }
  if (tone === "peach") {
    return dark
      ? { bg: "rgba(249, 115, 22, 0.18)", border: "rgba(251, 146, 60, 0.32)", accent: "#FDBA74", chipBg: "rgba(255, 255, 255, 0.08)" }
      : { bg: "#FFF7ED", border: "#FED7AA", accent: "#EA580C", chipBg: "rgba(255, 255, 255, 0.78)" };
  }
  if (tone === "blue") {
    return dark
      ? { bg: "rgba(59, 130, 246, 0.20)", border: "rgba(96, 165, 250, 0.34)", accent: "#93C5FD", chipBg: "rgba(255, 255, 255, 0.08)" }
      : { bg: "#EFF6FF", border: "#BAE6FD", accent: "#2563EB", chipBg: "rgba(255, 255, 255, 0.78)" };
  }
  return {
    bg: colors.sunken,
    border: colors.line,
    accent: colors.accent,
    chipBg: dark ? "rgba(255, 255, 255, 0.07)" : colors.surface,
  };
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
      if (activeMediaStop === stopPlayer) activeMediaStop = null;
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
      if (activeMediaStop === pauseVideo) activeMediaStop = null;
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

export function A2uiSurface({ chatId, surface, rich, spaces: spacesProp, onOpenChat, onOpenSpace, onAction, onFunctionRpc, onPatchData }: Props) {
  const { colors, dark } = useTheme();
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
  const [deckReviewMode, setDeckReviewMode] = useState<Record<string, boolean>>({});
  const [deckWidths, setDeckWidths] = useState<Record<string, number>>({});
  const deckScrollRefs = useRef<Map<string, { scrollTo?: (opts: { x: number; animated?: boolean }) => void } | null>>(new Map());
  const prevDeckStatusesRef = useRef<Record<string, string[]>>({});
  const [choiceFilter, setChoiceFilter] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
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
  }, [surface.updatedAt, surface.surfaceId]);

  const byId = useMemo(() => {
    const m = new Map<string, A2uiComponent>();
    for (const c of surface.components ?? []) m.set(c.id, c);
    return m;
  }, [surface.components]);

  const sendFunctionRpc = async (payload: A2uiFunctionRpcPayload) => {
    if (onFunctionRpc) return onFunctionRpc(chatId, payload);
    return chatA2uiFunction(chatId, payload);
  };

  useEffect(() => {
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
  }, [surface.pendingRendererCalls, surface.surfaceId]);

  if (surface.deleted) return null;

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
    if (!actionObj.event || busyId) return false;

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

    setBusyId(comp.id);
    markOptimisticButton(comp.id, "sending");
    setError("");
    haptic?.tap?.();
    try {
      if (onAction) await onAction(chatId, payload);
      else await chatA2uiAction(chatId, payload);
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
  };

  // Rich-cards-off mode OR unknown catalog/component fallback: plain text summary + interactive action buttons.
  const unsupported = hasUnsupportedA2uiComponent(surface);
  if (!rich || unsupported) {
    const summary = summarizeA2uiSurface({ ...surface, dataModel });
    return (
      <View
        accessible
        accessibilityLabel={`Interactive UI ${surface.surfaceId}`}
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
                    <View style={{ flexDirection: "row", gap: 6 }}>
                      <Button
                        title={activeConfirm.confirmLabel}
                        variant="primary"
                        size="sm"
                        style={{ borderRadius: 999 }}
                        loading={busyId === act.componentId}
                        disabled={busyId !== null}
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
                        title="Cancel"
                        variant="secondary"
                        size="sm"
                        style={{ borderRadius: 999 }}
                        accessibilityLabel="Cancel confirmation"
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
                  disabled={!isClientNav && busyId !== null}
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
        {!!error && (
          <T variant="footnote" color="danger">
            {error}
          </T>
        )}
      </View>
    );
  }

  const renderChildren = (children: unknown, ctx: RenderCtx, depth: number, itemStyle?: any): ReactNode => {
    if (Array.isArray(children)) {
      return children.map((cid, idx) => (
        <View key={`${String(cid)}-${idx}`} style={itemStyle}>{renderNode(String(cid), ctx, depth + 1)}</View>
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
        <View key={`${tpl.componentId}-${idx}`} style={itemStyle}>{renderNode(tpl.componentId, { ...ctx, scopePath: `${base}/${idx}`, itemIndex: idx }, depth + 1)}</View>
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
        return <Badge label={label} tone={badgeTone(comp.tone)} />;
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
                paddingVertical: 12,
                borderRadius: 14,
                borderWidth: 1,
                borderColor: palette.border,
                backgroundColor: palette.bg,
                gap: 4,
                minWidth: 96,
              },
              flexStyle,
            ]}
          >
            <T variant="caption" style={{ color: palette.label }}>
              {label}
            </T>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
              <T
                variant="headline"
                weight="700"
                style={{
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
              <T variant="caption" style={{ color: palette.label }}>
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
              <T variant="footnote" weight="600" style={{ flex: 1 }}>
                {label}
              </T>
              <T
                variant={valueLabel ? "footnote" : "caption"}
                weight={valueLabel ? "600" : undefined}
                color={valueLabel ? undefined : "muted"}
                style={{ fontVariant: ["tabular-nums"] }}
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
                  <View style={{ flex: 1, height: 8, borderRadius: 99, backgroundColor: colors.line, overflow: "hidden" }}>
                    <View style={{ height: "100%", width: `${Math.max(2, (Math.abs(item.value) / maxVal) * 100)}%`, backgroundColor: colors.accent }} />
                  </View>
                  <T variant="caption" weight="600">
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
              <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                {labels.map((l, i) => (
                  <T key={`${l}-${i}`} variant="caption" color="muted">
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
            <View accessibilityLabel={a11yLabel || title || "Table"} style={[{ gap: space.sm }, flexStyle]}>
              {!!title && (
                <T variant="footnote" weight="600">
                  {title}
                </T>
              )}
              {stacked.map((group, gi) => (
                <View
                  key={gi}
                  style={{
                    borderRadius: radius.sm,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: colors.line,
                    padding: space.sm,
                    gap: space.xs,
                  }}
                >
                  <T variant="footnote" weight="600">
                    {group.title}
                  </T>
                  {group.items.map((item, ii) => (
                    <View key={ii} style={{ flexDirection: "row", gap: space.sm, alignItems: "flex-start" }}>
                      <T variant="caption" color="muted" style={{ width: "38%", minWidth: 84 }}>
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
                  backgroundColor: colors.sunken,
                  paddingVertical: space.sm,
                  paddingHorizontal: space.sm,
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: colors.line,
                }}
              >
                {columns.map((c, idx) => (
                  <T key={`${c}-${idx}`} variant="caption" weight="600" color="muted" style={cellStyleFor(idx)}>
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
                  paddingVertical: space.sm,
                  paddingHorizontal: space.sm,
                  borderBottomWidth: ri < rows.length - 1 ? StyleSheet.hairlineWidth : 0,
                  borderBottomColor: colors.line,
                }}
              >
                {row.map((cell, ci) => (
                  <T
                    key={ci}
                    variant="footnote"
                    weight={compactFirst && ci === 0 ? "500" : undefined}
                    style={cellStyleFor(ci)}
                  >
                    {cell}
                  </T>
                ))}
              </View>
            ))}
          </View>
        );
        return (
          <View
            accessibilityLabel={a11yLabel || title || "Table"}
            style={[
              {
                borderRadius: radius.sm,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: colors.line,
                overflow: "hidden",
              },
              flexStyle,
            ]}
          >
            {!!title && (
              <View
                style={{
                  paddingVertical: space.sm,
                  paddingHorizontal: space.sm,
                  backgroundColor: colors.sunken,
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: colors.line,
                }}
              >
                <T variant="footnote" weight="600">
                  {title}
                </T>
              </View>
            )}
            {rows.length === 0 ? (
              <View style={{ padding: space.sm }}>
                <T variant="caption" color="muted">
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
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
              <T variant="body" weight="600" style={{ flex: 1 }}>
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
              <View style={{ alignItems: "flex-end", marginTop: 4 }}>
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
            <T variant="footnote" color={ink} style={{ flex: 1, fontVariant: ["tabular-nums"] }}>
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
                borderRadius: 6,
                paddingHorizontal: 12,
                paddingTop: 8,
                paddingBottom: 10,
              },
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
              <View style={{ flexDirection: "row", justifyContent: "space-between", paddingTop: 2 }}>
                <T variant="body" color={ink} weight="800">
                  Serving size
                </T>
                <T variant="body" color={ink} weight="800">
                  {nf.servingSize}
                </T>
              </View>
            )}
            {rule(10)}
            <T variant="caption" color={ink} weight="800">
              Amount per serving
            </T>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-end" }}>
              <T variant="headline" color={ink} weight="800" style={{ fontSize: 22, fontWeight: "900" }}>
                Calories
              </T>
              <T variant="headline" color={ink} weight="800" style={{ fontSize: 34, lineHeight: 38, fontWeight: "900", fontVariant: ["tabular-nums"] }}>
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
        const rawStatus = typeof comp.status === "string" ? comp.status : "pending";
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
                padding: 14,
                borderRadius: 14,
                borderWidth: 1,
                borderColor: approvalPalette.border,
                backgroundColor: approvalPalette.bg,
                gap: space.xs,
              },
              flexStyle,
            ]}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                <ShieldAlert size={15} color={status === "approved" ? approvalPalette.figure : status === "rejected" ? approvalPalette.figure : colors.accent} />
                <T variant="body" weight="600" style={{ flex: 1 }}>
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
              <View style={{ flexDirection: "row", gap: space.sm, marginTop: 4 }}>
                {!!comp.approveAction && (
                  <Button
                    title={approveLabel}
                    variant="primary"
                    size="sm"
                    style={{ borderRadius: 999 }}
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
                    size="sm"
                    style={{ borderRadius: 999 }}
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
              <T variant="caption" weight="600" color="muted">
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
                      paddingVertical: 11,
                      borderRadius: 14,
                      borderWidth: active ? 1.5 : 1,
                      borderColor: active ? colors.accent : pal.border,
                      backgroundColor: pal.bg,
                      gap: 4,
                    }}
                  >
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <T variant="caption" weight="700" style={{ color: colors.accent, fontVariant: ["tabular-nums"] }}>
                        {time}
                      </T>
                      {!!duration && (
                        <T variant="caption" color="muted" style={{ fontVariant: ["tabular-nums"] }}>
                          {duration}
                        </T>
                      )}
                    </View>
                    <T variant="footnote" weight="600" numberOfLines={2}>
                      {tileTitle}
                    </T>
                    {!!tag && (
                      <T variant="caption" color="muted" numberOfLines={1}>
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
          <View accessibilityLabel={a11yLabel || title || "Checklist"} style={[{ gap: 8 }, flexStyle]}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              {!!title && (
                <T variant="caption" weight="600" color="muted">
                  {title}
                </T>
              )}
              <Badge label={`${checkedCount}/${items.length}`} tone={checkedCount === items.length && items.length > 0 ? "success" : "accent"} />
            </View>
            <View style={{ gap: 6 }}>
              {items.map(({ item, srcIdx }) => {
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
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                      borderRadius: 12,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: colors.line,
                      backgroundColor: colors.sunken,
                      opacity: checked ? 0.72 : 1,
                    }}
                  >
                    <Tap
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked }}
                      accessibilityLabel={label}
                      onPress={() => toggleItem(item, srcIdx)}
                      style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}
                    >
                      <View
                        style={{
                          width: 21,
                          height: 21,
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
                      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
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
                          <T variant="caption" color="muted">
                            {note}
                          </T>
                        )}
                      </View>
                    </Tap>
                    {!!actionLabel && itemAction ? (
                      <View style={{ flexShrink: 0 }}>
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
                        <View style={{ flexShrink: 0 }}>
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
                        <View style={{ flexShrink: 0 }}>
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
        const resolvedStatus = comp.status !== undefined ? resolveDynamicString(comp.status, dataModel, ctx) : "";
        const status = (resolvedStatus || localActionRowStatus[compKey] || "pending") as "pending" | "confirmed" | "dismissed";
        const resolvedLabel = comp.resolvedLabel !== undefined ? resolveDynamicString(comp.resolvedLabel, dataModel, ctx) : "";
        const iconName = comp.icon !== undefined ? resolveDynamicString(comp.icon, dataModel, ctx) : "";
        const IconComp = iconName && ICON_MAP[iconName] ? ICON_MAP[iconName] : null;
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
                padding: 12,
                borderRadius: 14,
                borderWidth: 1,
                borderColor: rowPalette.border,
                backgroundColor: rowPalette.bg,
                gap: 8,
                opacity: status === "dismissed" ? 0.68 : 1,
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
                    backgroundColor: colors.surface,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <IconComp size={15} color={colors.accent} />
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
                  <T variant="caption" color="muted">
                    {subtitle}
                  </T>
                )}
              </View>
              {status !== "pending" && (
                <View style={{ flexShrink: 0 }}>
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
          <View accessibilityLabel={a11yLabel || title || "Triage list"} style={[{ gap: 8 }, flexStyle]}>
            {!!title && (
              <T variant="caption" weight="600" color="muted">
                {title}
              </T>
            )}
            {items.length === 0 ? (
              <T variant="footnote" color="muted">
                {emptyText}
              </T>
            ) : (
              <View style={{ gap: 8 }}>
                {items.map(({ item, srcIdx }) => {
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
                        padding: 12,
                        borderRadius: 14,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: colors.line,
                        backgroundColor: colors.sunken,
                        gap: 8,
                        opacity: isResolved ? 0.72 : 1,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
                        <View
                          style={{
                            width: 32,
                            height: 32,
                            borderRadius: 999,
                            backgroundColor: avatarPal.bg,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: avatarPal.border,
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
                            {!!badge && <Badge label={badge} tone={badgeTone(item.badgeTone)} />}
                            {!!meta && (
                              <T variant="caption" color="muted" style={{ fontVariant: ["tabular-nums"], flexShrink: 0 }}>
                                {meta}
                              </T>
                            )}
                          </View>
                          {!!subtitle && (
                            <T variant="caption" color="muted" numberOfLines={1}>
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
                const IconComp = iconName && ICON_MAP[iconName] ? ICON_MAP[iconName] : null;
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
                        <T variant="footnote" weight="700" style={{ fontVariant: ["tabular-nums"] }}>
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
                        <T variant="headline" weight="700" style={{ fontVariant: ["tabular-nums"] }}>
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
                      <T variant="footnote" weight="600" style={{ flex: 1 }}>
                        {label}
                      </T>
                      <T variant="caption" weight="700" style={{ fontVariant: ["tabular-nums"] }}>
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
        const compKey = scopedId(comp.id, ctx.scopePath);
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const rawCards = resolveDynamicValue(comp.options ?? comp.cards, dataModel, ctx);
        const cards = Array.isArray(rawCards) ? rawCards : [];
        const selectedRaw = comp.selected ?? comp.selectedId;
        const selectedPtr = boundPathOf(selectedRaw, ctx.scopePath);
        const boundSelectedId = selectedRaw !== undefined ? resolveDynamicString(selectedRaw, dataModel, ctx) : "";
        const selectedId = selectedPtr ? boundSelectedId : (localSelections[compKey] ?? boundSelectedId);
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
          const patches: Array<{ path: string; value: unknown }> = [];
          if (selectedPtr) patches.push({ path: selectedPtr, value: cardVal });
          else setLocalSelections((prev) => ({ ...prev, [compKey]: cardVal }));
          if (selectedLabelPtr) patches.push({ path: selectedLabelPtr, value: cardTitle });
          if (patches.length) void persistPointerPatches(patches);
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
        const compKey = scopedId(comp.id, ctx.scopePath);
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const rawDays = resolveDynamicValue(comp.days, dataModel, ctx);
        const days = Array.isArray(rawDays) ? rawDays : [];
        const selectedPtr = boundPathOf(comp.selected, ctx.scopePath);
        const boundSelectedVal = comp.selected !== undefined ? resolveDynamicString(comp.selected, dataModel, ctx) : "";
        const selectedVal = selectedPtr ? boundSelectedVal : (localSelections[compKey] ?? boundSelectedVal);
        const selectedLabelPtr =
          typeof comp.labelPath === "string" && comp.labelPath.startsWith("/")
            ? comp.labelPath
            : boundPathOf(comp.labelPath ?? comp.selectedLabelPath, ctx.scopePath);

        const selectSlot = (dayLabel: string, slot: Record<string, unknown>, sIdx: number) => {
          const slotId = String(slot.id ?? sIdx);
          const slotLabel = resolveDynamicString(slot.label, dataModel, ctx);
          const slotValue = slot.value !== undefined ? resolveDynamicString(slot.value, dataModel, ctx) : slotId;
          const patches: Array<{ path: string; value: unknown }> = [];
          if (selectedPtr) patches.push({ path: selectedPtr, value: slotValue });
          else setLocalSelections((prev) => ({ ...prev, [compKey]: slotValue }));
          if (selectedLabelPtr) patches.push({ path: selectedLabelPtr, value: `${dayLabel} ${slotLabel}`.trim() });
          if (patches.length) void persistPointerPatches(patches);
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
                    <T variant="caption" weight="700" color="muted">
                      {dayLabel.toUpperCase()}
                    </T>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 7 }}>
                      {slots.map((rawSlot, sIdx) => {
                        const slot = (rawSlot && typeof rawSlot === "object" ? rawSlot : {}) as Record<string, unknown>;
                        const slotId = String(slot.id ?? sIdx);
                        const slotLabel = resolveDynamicString(slot.label, dataModel, ctx);
                        const slotValue = slot.value !== undefined ? resolveDynamicString(slot.value, dataModel, ctx) : slotId;
                        const disabled = Boolean(slot.disabled);
                        const isSelected = selectedVal === slotValue || selectedVal === slotId;
                        const activeBg = dark ? "#a3e635" : "#d9f99d";
                        const activeBorder = dark ? "#bef264" : "#84cc16";
                        const activeText = dark ? "#1a2e05" : "#365314";
                        return (
                          <Tap
                            key={slotId}
                            disabled={disabled}
                            accessibilityRole="radio"
                            accessibilityState={{ selected: isSelected, disabled }}
                            accessibilityLabel={`${dayLabel} ${slotLabel}`}
                            onPress={() => selectSlot(dayLabel, slot, sIdx)}
                            style={{
                              paddingHorizontal: 13,
                              paddingVertical: 7,
                              borderRadius: 999,
                              maxWidth: "100%",
                              borderWidth: 1,
                              borderColor: isSelected ? activeBorder : colors.line,
                              backgroundColor: isSelected ? activeBg : colors.sunken,
                              opacity: disabled ? 0.42 : 1,
                            }}
                          >
                            <T
                              variant="footnote"
                              weight="600"
                              style={{
                                color: isSelected ? activeText : colors.ink,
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
                    <T variant="footnote" weight="700" numberOfLines={1}>
                      {title}
                    </T>
                  )}
                  {!!subtitle && (
                    <T variant="caption" color="muted" numberOfLines={1}>
                      {subtitle}
                    </T>
                  )}
                </View>
                <T variant="caption" weight="600" color="muted" style={{ fontVariant: ["tabular-nums"] }}>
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
                const IconComp = iconName && ICON_MAP[iconName] ? ICON_MAP[iconName] : null;
                const isDone = resolvedFlags[idx];
                const isActive = !allDone && idx === clampedIdx;
                const pillBg = isActive
                  ? (dark ? "#F4F4F5" : "#18181B")
                  : isDone
                    ? (dark ? "rgba(16, 185, 129, 0.14)" : "rgba(16, 185, 129, 0.10)")
                    : colors.sunken;
                const pillBorder = isActive
                  ? "transparent"
                  : isDone
                    ? (dark ? "rgba(52, 211, 153, 0.36)" : "rgba(16, 185, 129, 0.34)")
                    : colors.line;
                const pillInk = isActive
                  ? (dark ? "#18181B" : "#FFFFFF")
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
                      paddingHorizontal: 11,
                      paddingVertical: 6,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: pillBorder,
                      backgroundColor: pillBg,
                    }}
                  >
                    {IconComp && <IconComp size={12} color={pillInk} />}
                    <T variant="caption" weight={isActive ? "700" : "600"} style={{ color: pillInk }}>
                      {label}
                    </T>
                    {isActive && !isDone && (
                      <View
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: 999,
                          backgroundColor: "#A3E635",
                        }}
                      />
                    )}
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
                  padding: 18,
                  borderRadius: 20,
                  borderWidth: 1,
                  borderColor: dark ? "rgba(52, 211, 153, 0.36)" : "rgba(16, 185, 129, 0.34)",
                  backgroundColor: dark ? "rgba(16, 185, 129, 0.14)" : "rgba(16, 185, 129, 0.08)",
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
                <T variant="headline" weight="700" style={{ textAlign: "center" }}>
                  {completeTitle}
                </T>
                <T variant="caption" color="muted" style={{ textAlign: "center" }}>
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
                      style={{
                        width: slideWidth,
                        padding: 13,
                        borderRadius: 20,
                        borderWidth: 1,
                        borderColor: isActive ? colors.line : colors.line,
                        backgroundColor: colors.surface,
                        gap: 10,
                        opacity: isActive ? 1 : 0.65,
                        transform: [{ scale: isActive ? 1 : 0.96 }],
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <Tap
                          accessibilityRole="button"
                          accessibilityLabel={`Step ${idx + 1}: ${stepLabel}`}
                          onPress={() => {
                            if (!isActive) goToStep(idx, true);
                          }}
                          style={{ flex: 1, minWidth: 0, gap: 1 }}
                        >
                          <T variant="caption" weight="700" color="muted" numberOfLines={1}>
                            {stepLabel.toUpperCase()}
                          </T>
                          {!!stepSub && (
                            <T variant="caption" color="muted" numberOfLines={1}>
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
                      <View style={{ gap: 8, minWidth: 0 }}>
                        {childId ? renderNode(childId, stepCtx, depth + 1) : null}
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
        const IconComp = iconName && ICON_MAP[iconName] ? ICON_MAP[iconName] : null;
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
                padding: 13,
                borderRadius: 16,
                borderWidth: 1,
                borderColor: pal.border,
                backgroundColor: pal.bg,
                gap: 9,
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
                    <T variant="caption" weight="700" style={{ color: pal.accent, letterSpacing: 0.4 }}>
                      {eyebrow.toUpperCase()}
                    </T>
                  )}
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
                  {!!badge && <Badge label={badge} tone={badgeTone(comp.badgeTone)} />}
                  {!!meta && (
                    <T variant="caption" color="muted" style={{ fontVariant: ["tabular-nums"] }}>
                      {meta}
                    </T>
                  )}
                </View>
              </View>
            )}

            {(!!title || !!value || !!subtitle) && (
              <View style={{ flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  {!!title && (
                    <T variant="body" weight="700" style={{ color: colors.ink }}>
                      {title}
                    </T>
                  )}
                  {!!subtitle && (
                    <T variant="caption" color="muted">
                      {subtitle}
                    </T>
                  )}
                </View>
                {(!!value || !!delta) && (
                  <View style={{ alignItems: "flex-end", flexShrink: 0 }}>
                    {!!value && (
                      <T variant="title3" weight="700" style={{ color: colors.ink, fontVariant: ["tabular-nums"] }}>
                        {value}
                      </T>
                    )}
                    {!!delta && (
                      <T variant="caption" weight="600" style={{ color: pal.accent, fontVariant: ["tabular-nums"] }}>
                        {delta}
                      </T>
                    )}
                  </View>
                )}
              </View>
            )}

            {variant === "calendar" && items.length > 0 && (
              <View style={{ gap: 6 }}>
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
                        gap: 8,
                        paddingHorizontal: 10,
                        paddingVertical: 7,
                        borderRadius: 11,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: isConflict
                          ? (dark ? "rgba(248, 113, 113, 0.45)" : "rgba(220, 38, 38, 0.35)")
                          : isOpen
                            ? (dark ? "rgba(52, 211, 153, 0.42)" : "rgba(16, 185, 129, 0.35)")
                            : pal.border,
                        borderStyle: isOpen ? "dashed" : "solid",
                        backgroundColor: isConflict
                          ? (dark ? "rgba(239, 68, 68, 0.16)" : "rgba(254, 226, 226, 0.72)")
                          : pal.chipBg,
                      }}
                    >
                      {!!time && (
                        <T variant="caption" weight="700" style={{ color: pal.accent, fontVariant: ["tabular-nums"] }}>
                          {time}
                        </T>
                      )}
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <T variant="caption" weight="600" numberOfLines={1}>
                          {label}
                        </T>
                        {!!sub && (
                          <T variant="caption" color="muted" numberOfLines={1}>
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
                      }}
                    >
                      <T variant="caption" color="muted">
                        {label}
                      </T>
                      {!!val && (
                        <T variant="caption" weight="700" style={{ fontVariant: ["tabular-nums"] }}>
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
                      <T variant="caption" weight="700" style={{ fontVariant: ["tabular-nums"] }}>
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
                          <T variant="caption" weight="600">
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
                      <T variant="caption" weight="600">
                        {label}
                      </T>
                      {!!val && (
                        <T variant="caption" color="muted" style={{ fontVariant: ["tabular-nums"] }}>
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
                        <T variant="caption" weight="700" style={{ color: pal.accent, fontSize: 10 }}>
                          {avatarText}
                        </T>
                      </View>
                      <View style={{ minWidth: 0 }}>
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
        const selectedPtr = boundPathOf(comp.selected, ctx.scopePath);
        const boundSelected = comp.selected !== undefined ? resolveDynamicString(comp.selected, dataModel, ctx) : "";
        const selectedVal = selectedPtr ? boundSelected : (localSelections[compKey] ?? boundSelected);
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
          const patches: Array<{ path: string; value: unknown }> = [];
          if (selectedPtr) patches.push({ path: selectedPtr, value: optVal });
          else setLocalSelections((prev) => ({ ...prev, [compKey]: optVal }));
          if (labelPtr) patches.push({ path: labelPtr, value: optTitle });
          let nextModel = dataModelRef.current;
          for (const p of patches) {
            try {
              nextModel = setDataAtPointer(nextModel, p.path, p.value) as Record<string, unknown>;
            } catch {
              // ignore invalid pointer
            }
          }
          if (patches.length) {
            const patchOk = await persistPointerPatches(patches);
            if (!patchOk) return false;
          }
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

        const activeBg = dark ? "#A3E635" : "#D9F99D";
        const activeBorder = dark ? "#BEF264" : "#84CC16";
        const activeText = dark ? "#1A2E05" : "#365314";

        const renderOptionRows = (activeValue: string, onPick: (opt: Record<string, unknown>, idx: number) => void) => (
          <View style={{ gap: 7 }}>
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
                    paddingHorizontal: 12,
                    paddingVertical: 10,
                    borderRadius: 14,
                    borderWidth: 1,
                    borderColor: isSelected ? activeBorder : colors.line,
                    backgroundColor: isSelected
                      ? (dark ? "rgba(163, 230, 53, 0.14)" : "rgba(217, 249, 157, 0.42)")
                      : colors.sunken,
                    opacity: disabled ? 0.45 : 1,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <T variant="footnote" weight="600">
                      {optTitle}
                    </T>
                    {!!optSub && (
                      <T variant="caption" color="muted">
                        {optSub}
                      </T>
                    )}
                  </View>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    {!!optBadge && (
                      <View
                        style={{
                          paddingHorizontal: 9,
                          paddingVertical: 4,
                          borderRadius: 999,
                          backgroundColor: isSelected ? activeBg : colors.surface,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: isSelected ? activeBorder : colors.line,
                        }}
                      >
                        <T variant="caption" weight="700" style={{ color: isSelected ? activeText : colors.muted }}>
                          {optBadge}
                        </T>
                      </View>
                    )}
                    <View
                      style={{
                        width: 20,
                        height: 20,
                        borderRadius: 999,
                        borderWidth: 1.5,
                        borderColor: isSelected ? activeBorder : colors.line,
                        backgroundColor: isSelected ? activeBg : "transparent",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {isSelected && <Check size={12} color={activeText} />}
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
            <View accessibilityLabel={a11yLabel || title || "Options"} style={[{ gap: 8 }, flexStyle]}>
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
            if (selectedPtr) previewModel = setDataAtPointer(previewModel, selectedPtr, getOptVal(stagedOpt, stagedIdx));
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
      case "DailyBrief":
        return (
          <DailyBriefMobileView
            comp={comp}
            dataModel={dataModel}
            ctx={ctx}
            flexStyle={flexStyle}
            a11yLabel={a11yLabel}
            busyId={busyId}
            colors={colors}
            dark={dark}
            compact={screen.width < 385}
            onPatchPointer={(pointer, value) => persistPointerPatch(pointer, value)}
            onTriggerAction={(targetComp, action, actionCtx) =>
              triggerAction(targetComp as A2uiComponent, action, actionCtx as RenderCtx)
            }
            onOpenLink={openLink}
          />
        );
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
        const tVariant = variant === "caption" ? "caption" : variant === "h1" || variant === "h2" ? "headline" : "body";
        return (
          <T
            variant={tVariant}
            weight={variant.startsWith("h") ? "700" : undefined}
            color={variant === "caption" ? "muted" : undefined}
            accessibilityLabel={a11yLabel}
            style={flexStyle}
          >
            {text}
          </T>
        );
      }
      case "Icon": {
        const name = typeof comp.name === "string" ? comp.name : resolveDynamicString(comp.name, dataModel, ctx);
        const IconComp = ICON_MAP[name] ?? Info;
        return <IconComp size={16} color={colors.ink} accessibilityLabel={a11yLabel || name} />;
      }
      case "Image": {
        const url = resolveDynamicString(comp.url, dataModel, ctx);
        const desc = comp.description !== undefined ? resolveDynamicString(comp.description, dataModel, ctx) : "";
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
        return <MobileInlineVideoPlayer url={url} posterUrl={posterUrl} description={desc} />;
      }
      case "AudioPlayer": {
        const url = resolveDynamicString(comp.url, dataModel, ctx);
        const desc = comp.description !== undefined ? resolveDynamicString(comp.description, dataModel, ctx) : undefined;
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
                flexWrap: isMetricsRow ? "nowrap" : "wrap",
                gap: 10,
                justifyContent: justifyStyle(comp.justify),
                alignItems: isMetricsRow ? "stretch" : alignStyle(comp.align),
              },
              flexStyle,
            ]}
          >
            {renderChildren(comp.children, ctx, depth, isMetricsRow ? { flex: 1, minWidth: 0 } : undefined)}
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
                borderRadius: 14,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: colors.line,
                padding: 14,
              },
              flexStyle,
            ]}
          >
            {typeof comp.child === "string" ? renderNode(comp.child, ctx, depth + 1) : null}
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
        const disabled = (!hasModalOpener && !isClientNav && busyId !== null) || checkErrs.length > 0;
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
        if (activeConfirm) {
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
              <View style={{ flexDirection: "row", gap: 6 }}>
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
          );
        }
        return (
          <Button
            title={copiedId === comp.id ? "Copied" : optState === "sent" ? "Sent" : baseTitle}
            icon={optState === "sent" ? Check : undefined}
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
        const selected = resolveDynamicStringList(comp.value, dataModel, ctx);
        const pointer = boundPathOf(comp.value, ctx.scopePath);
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
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
              <T variant="footnote" color="muted" weight="600">
                {label}
              </T>
              <T variant="footnote" weight="600">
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

  const renderRootContent = () => {
    const rootComp = byId.get("root");
    if (rootComp?.component === "Card" && typeof rootComp.child === "string") {
      return renderNode(rootComp.child, { scopePath: "" }, 1);
    }
    return renderNode("root", { scopePath: "" }, 0);
  };

  if (surface.state === "dismissed") {
    const summary = summarizeA2uiSurface({ ...surface, dataModel });
    return (
      <View
        style={{
          backgroundColor: colors.sunken,
          borderRadius: 22,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.line,
          padding: 16,
          gap: space.sm,
          opacity: 0.72,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <Badge label="Dismissed" tone="neutral" />
          <T variant="footnote" color="muted" numberOfLines={1} style={{ flex: 1 }}>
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
      style={{
        backgroundColor: colors.surface,
        borderRadius: 22,
        borderWidth: 1,
        borderColor: colors.line,
        padding: 18,
        gap: 12,
      }}
    >
      {renderRootContent()}
      {surface.state === "dispatched" && (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm, paddingTop: space.xs, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <CheckCircle2 size={14} color={colors.accent} />
            <T variant="footnote" color="muted">
              {`Dispatched to ${surface.dispatchedBotName || "bot"}`}
            </T>
          </View>
          {!!surface.dispatchedChatId && (
            <Button
              title="Open chat"
              icon={ArrowUpRight}
              variant="secondary"
              size="sm"
              accessibilityLabel={`Open chat with ${surface.dispatchedBotName || "bot"}`}
              onPress={() => {
                if (onOpenChat) onOpenChat(surface.dispatchedChatId!);
                else openChat(surface.dispatchedChatId!);
              }}
            />
          )}
        </View>
      )}
      {!!error && (
        <T variant="footnote" color="danger">
          {error}
        </T>
      )}
    </View>
  );
}

// ---------------------------------------------------------------------------
// DailyBrief editorial primitive (isolated helper to keep diffs low-conflict)
// ---------------------------------------------------------------------------

function escapeBriefPointerSeg(seg: string): string {
  return String(seg).replace(/~/g, "~0").replace(/\//g, "~1");
}

function dailyBriefHorizonColors(tone: A2uiDailyBriefWeatherTone, dark: boolean): [string, string] {
  if (dark) {
    switch (tone) {
      case "dawn":
        return ["rgba(112, 66, 52, 0.48)", "rgba(52, 56, 86, 0.56)"];
      case "dusk":
        return ["rgba(96, 56, 68, 0.48)", "rgba(44, 46, 78, 0.58)"];
      case "night":
        return ["rgba(30, 42, 74, 0.62)", "rgba(24, 28, 44, 0.68)"];
      case "cloudy":
        return ["rgba(58, 64, 74, 0.54)", "rgba(38, 42, 48, 0.64)"];
      case "rain":
        return ["rgba(42, 62, 78, 0.56)", "rgba(32, 40, 50, 0.66)"];
      case "clear":
      case "day":
      default:
        return ["rgba(46, 72, 102, 0.46)", "rgba(34, 38, 48, 0.62)"];
    }
  }
  switch (tone) {
    case "dawn":
      return ["rgba(254, 232, 214, 0.84)", "rgba(229, 234, 250, 0.78)"];
    case "dusk":
      return ["rgba(248, 224, 212, 0.80)", "rgba(224, 220, 244, 0.80)"];
    case "night":
      return ["rgba(214, 222, 240, 0.82)", "rgba(228, 232, 244, 0.78)"];
    case "cloudy":
      return ["rgba(228, 232, 238, 0.84)", "rgba(242, 243, 245, 0.86)"];
    case "rain":
      return ["rgba(212, 226, 238, 0.86)", "rgba(226, 232, 239, 0.82)"];
    case "clear":
    case "day":
    default:
      return ["rgba(219, 238, 254, 0.82)", "rgba(246, 245, 239, 0.90)"];
  }
}

function DailyBriefMobileView({
  comp,
  dataModel,
  ctx,
  flexStyle,
  a11yLabel,
  readOnly,
  busyId,
  colors,
  dark,
  compact,
  onPatchPointer,
  onTriggerAction,
  onOpenLink,
}: {
  comp: Record<string, any>;
  dataModel: Record<string, unknown>;
  ctx: Record<string, any>;
  flexStyle?: { flex?: number };
  a11yLabel?: string;
  readOnly?: boolean;
  busyId: string | null;
  colors: ReturnType<typeof useTheme>["colors"];
  dark: boolean;
  compact: boolean;
  onPatchPointer: (pointer: string, value: unknown) => Promise<boolean> | void;
  onTriggerAction: (comp: Record<string, any>, action: any, ctx: Record<string, any>) => Promise<boolean> | void;
  onOpenLink: (url: string) => void;
}) {
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const [showQuiet, setShowQuiet] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [localConflicts, setLocalConflicts] = useState<Record<string, string | null>>({});
  const [localNotes, setLocalNotes] = useState<Record<string, boolean>>({});
  const [armedActionId, setArmedActionId] = useState<string | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const brief = useMemo(() => {
    const base = resolveDailyBrief(comp, dataModel, ctx, { now: new Date(nowTick) });
    const hasLocalConflicts = !base.selectedConflictsPath && Object.keys(localConflicts).length > 0;
    const hasLocalNotes = !base.notesStatePath && Object.keys(localNotes).length > 0;
    if (!hasLocalConflicts && !hasLocalNotes) return base;
    const mergedModel = JSON.parse(JSON.stringify(dataModel || {})) as Record<string, any>;
    const tempComp = { ...comp };
    if (hasLocalConflicts) {
      mergedModel.__dailyBriefLocalConflicts = localConflicts;
      tempComp.selectedConflictsPath = "/__dailyBriefLocalConflicts";
    }
    if (hasLocalNotes) {
      mergedModel.__dailyBriefLocalNotes = localNotes;
      tempComp.notesStatePath = "/__dailyBriefLocalNotes";
    }
    return resolveDailyBrief(tempComp, mergedModel, ctx, { now: new Date(nowTick) });
  }, [comp, dataModel, ctx, nowTick, localConflicts, localNotes]);

  const quietFolded = brief.hideQuietByDefault && brief.quietCount > 0 && !showQuiet;
  const visibleGroups = useMemo(
    () => (quietFolded ? brief.groups.filter((g) => !g.isQuietOnly) : brief.groups),
    [brief.groups, quietFolded],
  );

  const nowBeforeIndex = useMemo(() => {
    if (brief.nowMinutes === null || visibleGroups.length === 0) return -1;
    const firstFuture = visibleGroups.findIndex(
      (g) => g.startMin !== null && g.startMin > (brief.nowMinutes as number),
    );
    return firstFuture > 0 ? firstFuture : -1;
  }, [brief.nowMinutes, visibleGroups]);

  const amberColor = dark ? "#fbbf24" : "#b45309";
  const amberBar = dark ? "#f59e0b" : "#d97706";
  const greenColor = dark ? "#4ade80" : "#15803d";
  const greenSoft = dark ? "rgba(74, 222, 128, 0.16)" : "rgba(21, 128, 61, 0.11)";
  const inPersonBar = dark ? "#2dd4bf" : "#0f766e";
  const workBar = dark ? "rgba(244, 244, 245, 0.85)" : "rgba(24, 24, 27, 0.82)";
  const quietBar = dark ? "rgba(244, 244, 245, 0.28)" : "rgba(24, 24, 27, 0.24)";
  const nowRed = "#e11d48";
  const serifItalic = { fontFamily: "Lora", fontStyle: "italic" as const };
  const tabular = { fontVariant: ["tabular-nums" as const] };

  const toggleExpand = (evId: string) => {
    haptic.select();
    setExpandedIds((prev) => ({ ...prev, [evId]: !prev[evId] }));
  };

  const handleSelectConflict = (group: A2uiDailyBriefGroup, ev: A2uiDailyBriefEvent) => {
    if (readOnly || !group.conflictGroup) return;
    haptic.tap();
    const nextValue = group.selectedEventId === ev.id ? null : ev.id;
    if (brief.selectedConflictsPath) {
      const base = brief.selectedConflictsPath.replace(/\/$/, "");
      void onPatchPointer(`${base}/${escapeBriefPointerSeg(group.conflictGroup)}`, nextValue);
    } else {
      setLocalConflicts((prev) => ({ ...prev, [group.conflictGroup!]: nextValue }));
    }
  };

  const handleToggleNote = (noteId: string, currentDone: boolean) => {
    if (readOnly) return;
    haptic.select();
    const next = !currentDone;
    if (brief.notesStatePath) {
      const base = brief.notesStatePath.replace(/\/$/, "");
      void onPatchPointer(`${base}/${escapeBriefPointerSeg(noteId)}`, next);
    } else {
      setLocalNotes((prev) => ({ ...prev, [noteId]: next }));
    }
  };

  const handleActionPress = (act: A2uiDailyBriefAction) => {
    if (readOnly || busyId !== null) return;
    const confirmCfg = resolveActionConfirmConfig(
      {
        action: act.action,
        label: act.label,
        title: brief.title || act.label,
        id: `${comp.id}:${act.id}`,
        confirm: act.confirm,
      },
      dataModel,
      ctx,
    );
    if (confirmCfg && armedActionId !== act.id) {
      setArmedActionId(act.id);
      return;
    }
    setArmedActionId(null);
    haptic.tap();
    void onTriggerAction({ ...comp, id: `${comp.id}:${act.id}` }, act.action, ctx);
  };

  const armedAction = armedActionId ? brief.actions.find((a) => a.id === armedActionId) || null : null;
  const armedConfirmCfg = armedAction
    ? resolveActionConfirmConfig(
        {
          action: armedAction.action,
          label: armedAction.label,
          title: brief.title || armedAction.label,
          id: `${comp.id}:${armedAction.id}`,
          confirm: armedAction.confirm,
        },
        dataModel,
        ctx,
      )
    : null;

  const renderDetails = (ev: A2uiDailyBriefEvent) => (
    <View
      style={{
        marginTop: 6,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 10,
        backgroundColor: colors.sunken,
        borderLeftWidth: 2,
        borderLeftColor: colors.line,
        gap: 5,
      }}
    >
      {!!ev.location && (
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
          <MapPin size={12} color={colors.muted} style={{ marginTop: 2 }} />
          <T variant="caption" color="muted" style={{ flex: 1 }}>
            {ev.location}
          </T>
        </View>
      )}
      {!!ev.phone && (
        <Tap
          accessibilityRole="link"
          accessibilityLabel={`Call ${ev.phone}`}
          onPress={() => {
            const cleaned = ev.phone.replace(/[^\d+]/g, "");
            if (cleaned) void Linking.openURL?.(`tel:${cleaned}`)?.catch?.(() => {});
          }}
          style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <Phone size={12} color={colors.accent} />
          <T variant="caption" style={{ color: colors.accent, textDecorationLine: "underline" }}>
            {ev.phone}
          </T>
        </Tap>
      )}
      {!!ev.safeUrl && (
        <Tap
          accessibilityRole="link"
          accessibilityLabel={`Open ${ev.safeUrl}`}
          onPress={() => onOpenLink(ev.safeUrl)}
          style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <ExternalLink size={12} color={colors.accent} />
          <T
            variant="caption"
            numberOfLines={1}
            style={{ color: colors.accent, textDecorationLine: "underline", flex: 1 }}
          >
            {ev.safeUrl.replace(/^https?:\/\//i, "").replace(/\/$/, "")}
          </T>
        </Tap>
      )}
      {!!ev.notes && (
        <T variant="caption" color="muted" style={{ lineHeight: 17 }}>
          {ev.notes}
        </T>
      )}
    </View>
  );

  return (
    <View
      accessibilityLabel={a11yLabel || brief.title || brief.eyebrow}
      style={[{ gap: 12 }, flexStyle]}
    >
      {/* Quiet top row */}
      <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 10 }}>
        <T
          variant="caption"
          color="muted"
          weight="600"
          numberOfLines={1}
          style={{ textTransform: "uppercase", letterSpacing: 1.1, fontSize: 10.5 }}
        >
          {brief.eyebrow}
        </T>
        {!!brief.locationWeather && (
          <T
            variant="caption"
            color="muted"
            numberOfLines={1}
            style={[serifItalic, { fontSize: 12, flexShrink: 1, textAlign: "right" }]}
          >
            {brief.locationWeather}
          </T>
        )}
      </View>

      {/* Headline + lead */}
      <View style={{ gap: 4 }}>
        {!!brief.title && (
          <T
            variant="title2"
            weight="700"
            style={{ fontSize: 22, lineHeight: 27, letterSpacing: -0.6 }}
          >
            {brief.title}
          </T>
        )}
        {!!brief.lead && (
          <T variant="footnote" color="muted" style={{ lineHeight: 19 }}>
            {brief.lead}
          </T>
        )}
      </View>

      {/* Atmospheric Day Horizon banner */}
      {brief.horizon && (
        <LinearGradient
          colors={dailyBriefHorizonColors(brief.horizon.tone, dark)}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={{
            borderRadius: 15,
            paddingHorizontal: 13,
            paddingVertical: 11,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.line,
            gap: 10,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: compact ? 8 : 10,
            }}
          >
            {brief.weather ? (
              <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, flex: 1, minWidth: 0 }}>
                {!!brief.weather.temp && (
                  <T
                    weight="700"
                    numberOfLines={1}
                    style={[tabular, { fontSize: compact ? 20 : 22, lineHeight: 24, letterSpacing: -0.6 }]}
                  >
                    {brief.weather.temp}
                  </T>
                )}
                <T
                  variant="caption"
                  color="muted"
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={{ fontSize: compact ? 11.5 : 12, flexShrink: 1 }}
                >
                  {[brief.weather.condition, brief.weather.detail].filter(Boolean).join(" · ")}
                </T>
              </View>
            ) : (
              <T variant="caption" color="muted" numberOfLines={1} style={{ flex: 1 }}>
                Day overview
              </T>
            )}

            {brief.stats.length > 0 && (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "baseline",
                  gap: compact ? 8 : 11,
                  flexShrink: 0,
                }}
              >
                {brief.stats.map((st, idx) => (
                  <View
                    key={`${st.label}-${idx}`}
                    style={{ flexDirection: "row", alignItems: "baseline", gap: 3, flexShrink: 0 }}
                  >
                    <T
                      weight="700"
                      numberOfLines={1}
                      style={[
                        tabular,
                        {
                          fontSize: compact ? 13 : 14,
                          color:
                            st.tone === "warning"
                              ? amberColor
                              : st.tone === "positive"
                                ? greenColor
                                : colors.ink,
                        },
                      ]}
                    >
                      {st.value}
                    </T>
                    <T
                      variant="caption"
                      color="muted"
                      numberOfLines={1}
                      style={{ fontSize: compact ? 10.5 : 11 }}
                    >
                      {st.label}
                    </T>
                  </View>
                ))}
              </View>
            )}
          </View>

          {brief.horizon.showBar && (
            <View style={{ gap: 4 }}>
              <View
                style={{
                  height: 7,
                  borderRadius: 999,
                  backgroundColor: dark ? "rgba(255,255,255,0.10)" : "rgba(15,23,42,0.09)",
                  overflow: "hidden",
                  position: "relative",
                }}
              >
                {brief.horizon.segments.map((seg) => (
                  <View
                    key={seg.id}
                    style={{
                      position: "absolute",
                      top: 0,
                      bottom: 0,
                      left: `${seg.leftPct}%` as any,
                      width: `${seg.widthPct}%` as any,
                      borderRadius: 999,
                      backgroundColor:
                        seg.kind === "clash"
                          ? amberBar
                          : seg.kind === "in_person"
                            ? inPersonBar
                            : seg.kind === "quiet"
                              ? quietBar
                              : workBar,
                      zIndex: seg.kind === "clash" ? 2 : 1,
                    }}
                  />
                ))}
                {brief.horizon.nowPct !== null && (
                  <View
                    style={{
                      position: "absolute",
                      top: 0,
                      bottom: 0,
                      left: `${brief.horizon.nowPct}%` as any,
                      width: 2,
                      backgroundColor: nowRed,
                      zIndex: 3,
                    }}
                  />
                )}
              </View>
              <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                {brief.horizon.ticks.map((tick, ti) => (
                  <T
                    key={`${tick.minutes}-${ti}`}
                    variant="caption"
                    color="muted"
                    numberOfLines={1}
                    style={[tabular, { fontSize: 10 }]}
                  >
                    {tick.label}
                  </T>
                ))}
              </View>
            </View>
          )}
        </LinearGradient>
      )}

      {/* All-day items */}
      {brief.allDay.length > 0 && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <T variant="caption" color="muted" weight="600" style={{ width: 46, fontSize: 11 }}>
            All day
          </T>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, flex: 1 }}>
            {brief.allDay.map((item) => (
              <Badge
                key={item.id}
                label={item.title}
                tone={
                  item.tone === "accent" || item.tone === "positive" || item.tone === "warning" || item.tone === "negative"
                    ? (item.tone as any)
                    : "neutral"
                }
              />
            ))}
          </View>
        </View>
      )}

      {/* Hairline vertical timeline */}
      <View style={{ borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line }}>
        {visibleGroups.map((group, gIdx) => {
          const showNowRule = nowBeforeIndex === gIdx;

          if (group.isClash) {
            return (
              <View key={group.key}>
                {showNowRule && (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }}>
                    <T variant="caption" weight="700" style={[tabular, { width: 46, color: nowRed, fontSize: 10.5 }]}>
                      {brief.nowLabel}
                    </T>
                    <View style={{ flex: 1, height: 1.5, backgroundColor: nowRed, borderRadius: 999 }} />
                  </View>
                )}
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: 10,
                    paddingVertical: 10,
                    borderBottomWidth: StyleSheet.hairlineWidth,
                    borderBottomColor: colors.line,
                  }}
                >
                  <View style={{ width: 46, paddingTop: 2 }}>
                    <T variant="footnote" weight="600" style={[tabular, { fontSize: 12.5 }]}>
                      {group.anchorTime}
                    </T>
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
                    <T
                      variant="caption"
                      style={[serifItalic, { fontSize: 11.5, color: group.settled ? greenColor : amberColor }]}
                    >
                      {group.clashCaption}
                    </T>
                    {group.events.map((ev) => {
                      const expanded = Boolean(expandedIds[ev.id]);
                      return (
                        <View
                          key={ev.id}
                          style={{
                            paddingHorizontal: 10,
                            paddingVertical: 8,
                            borderRadius: 10,
                            backgroundColor: ev.isSelected ? greenSoft : colors.sunken,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: ev.isSelected ? greenColor : colors.line,
                            opacity: ev.isSkipped ? 0.5 : ev.isPast ? 0.62 : 1,
                          }}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                            <Tap
                              disabled={!ev.hasDetails}
                              onPress={() => toggleExpand(ev.id)}
                              accessibilityRole={ev.hasDetails ? "button" : undefined}
                              accessibilityLabel={ev.title}
                              style={{ flex: 1, minWidth: 0, gap: 2 }}
                            >
                              <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
                                <T
                                  variant="footnote"
                                  weight="600"
                                  style={{
                                    textDecorationLine: ev.isSkipped ? "line-through" : "none",
                                  }}
                                >
                                  {ev.title}
                                </T>
                                {!!ev.displayDuration && (
                                  <T variant="caption" color="muted" style={[serifItalic, { fontSize: 11 }]}>
                                    {ev.displayDuration}
                                  </T>
                                )}
                              </View>
                              {!!(ev.meta || ev.calendar) && (
                                <T variant="caption" color="muted" style={[serifItalic, { fontSize: 11.5 }]}>
                                  {[ev.meta, ev.calendar].filter(Boolean).join(" · ")}
                                </T>
                              )}
                            </Tap>

                            <Tap
                              disabled={readOnly}
                              accessibilityRole="button"
                              accessibilityState={{ selected: ev.isSelected }}
                              accessibilityLabel={`${ev.isSelected ? "Attending" : "Attend"} ${ev.title}`}
                              onPress={() => handleSelectConflict(group, ev)}
                              style={{
                                flexDirection: "row",
                                alignItems: "center",
                                gap: 4,
                                paddingHorizontal: 10,
                                paddingVertical: 5,
                                borderRadius: 999,
                                borderWidth: StyleSheet.hairlineWidth,
                                borderColor: ev.isSelected ? greenColor : colors.line,
                                backgroundColor: ev.isSelected ? greenColor : colors.surface,
                                flexShrink: 0,
                              }}
                            >
                              {ev.isSelected && <Check size={11} color="#ffffff" />}
                              <T
                                variant="caption"
                                weight="600"
                                style={{
                                  fontSize: 11,
                                  color: ev.isSelected ? "#ffffff" : colors.ink,
                                }}
                              >
                                {ev.isSelected ? "Attending" : "Attend"}
                              </T>
                            </Tap>
                          </View>
                          {ev.hasDetails && expanded && renderDetails(ev)}
                        </View>
                      );
                    })}
                  </View>
                </View>
              </View>
            );
          }

          const ev = group.events[0];
          if (!ev) return null;
          const expanded = Boolean(expandedIds[ev.id]);

          return (
            <View key={group.key}>
              {showNowRule && (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }}>
                  <T variant="caption" weight="700" style={[tabular, { width: 46, color: nowRed, fontSize: 10.5 }]}>
                    {brief.nowLabel}
                  </T>
                  <View style={{ flex: 1, height: 1.5, backgroundColor: nowRed, borderRadius: 999 }} />
                </View>
              )}
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: 10,
                  paddingVertical: 10,
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: colors.line,
                  opacity: ev.isPast ? 0.56 : ev.isQuiet ? 0.78 : 1,
                }}
              >
                <View style={{ width: 46, gap: 1, paddingTop: 1 }}>
                  <T variant="footnote" weight="600" style={[tabular, { fontSize: 12.5 }]}>
                    {group.anchorTime}
                  </T>
                  {!!group.anchorDuration && (
                    <T variant="caption" color="muted" style={[serifItalic, { fontSize: 11 }]}>
                      {group.anchorDuration}
                    </T>
                  )}
                </View>

                <View style={{ flex: 1, minWidth: 0 }}>
                  {ev.hasDetails ? (
                    <Tap
                      accessibilityRole="button"
                      accessibilityState={{ expanded }}
                      accessibilityLabel={ev.title}
                      onPress={() => toggleExpand(ev.id)}
                      style={{ gap: 2 }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <T variant="footnote" weight="600" style={{ flex: 1 }}>
                          {ev.title}
                        </T>
                        {expanded ? (
                          <ChevronUp size={13} color={colors.muted} />
                        ) : (
                          <ChevronDown size={13} color={colors.muted} />
                        )}
                      </View>
                      {!!(ev.meta || ev.calendar) && (
                        <T variant="caption" color="muted" style={[serifItalic, { fontSize: 11.5 }]}>
                          {[ev.meta, ev.calendar].filter(Boolean).join(" · ")}
                        </T>
                      )}
                    </Tap>
                  ) : (
                    <View style={{ gap: 2 }}>
                      <T variant="footnote" weight="600">
                        {ev.title}
                      </T>
                      {!!(ev.meta || ev.calendar) && (
                        <T variant="caption" color="muted" style={[serifItalic, { fontSize: 11.5 }]}>
                          {[ev.meta, ev.calendar].filter(Boolean).join(" · ")}
                        </T>
                      )}
                    </View>
                  )}
                  {ev.hasDetails && expanded && renderDetails(ev)}
                </View>
              </View>
            </View>
          );
        })}

        {brief.hideQuietByDefault && brief.quietCount > 0 && (
          <Tap
            accessibilityRole="button"
            accessibilityState={{ expanded: showQuiet }}
            accessibilityLabel={
              showQuiet
                ? `Hide ${brief.quietCount} focus, study & break ${brief.quietCount === 1 ? "block" : "blocks"}`
                : brief.quietToggleLabel
            }
            onPress={() => {
              haptic.select();
              setShowQuiet((prev) => !prev);
            }}
            style={{ paddingTop: 9, paddingBottom: 4, paddingLeft: 56 }}
          >
            <T variant="caption" color="muted" style={[serifItalic, { fontSize: 12 }]}>
              {showQuiet
                ? `Hide ${brief.quietCount} focus, study & break ${brief.quietCount === 1 ? "block" : "blocks"}`
                : brief.quietToggleLabel}
            </T>
          </Tap>
        )}
      </View>

      {/* Compact checkable footer */}
      {brief.notes.length > 0 && (
        <View
          style={{
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: colors.line,
            paddingTop: 8,
            gap: 2,
          }}
        >
          {brief.notes.map((note) => (
            <Tap
              key={note.id}
              disabled={readOnly}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: note.done }}
              accessibilityLabel={note.label}
              onPress={() => handleToggleNote(note.id, note.done)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 9,
                paddingVertical: 6,
                opacity: note.done ? 0.56 : 1,
              }}
            >
              <View
                style={{
                  width: 16,
                  height: 16,
                  borderRadius: 999,
                  borderWidth: 1.5,
                  borderColor: note.done ? colors.ink : colors.muted,
                  backgroundColor: note.done ? colors.ink : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {note.done && <Check size={10} color={colors.surface} />}
              </View>
              <T
                variant="footnote"
                style={{
                  flex: 1,
                  textDecorationLine: note.done ? "line-through" : "none",
                }}
              >
                {note.label}
              </T>
              {!!note.meta && (
                <T variant="caption" color="muted" style={[serifItalic, { fontSize: 11.5 }]}>
                  {note.meta}
                </T>
              )}
            </Tap>
          ))}
        </View>
      )}

      {/* Bottom action pills */}
      {brief.actions.length > 0 && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 2 }}>
          {armedAction && armedConfirmCfg ? (
            <View
              style={{
                flex: 1,
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 8,
                padding: 10,
                borderRadius: 12,
                backgroundColor: colors.sunken,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: colors.line,
              }}
            >
              <T variant="caption" style={{ flex: 1, minWidth: 140 }}>
                {armedConfirmCfg.prompt}
              </T>
              <Button
                title={armedConfirmCfg.cancelLabel}
                variant="secondary"
                size="sm"
                onPress={() => setArmedActionId(null)}
              />
              <Button
                title={armedConfirmCfg.confirmLabel}
                variant="primary"
                size="sm"
                disabled={readOnly || busyId !== null}
                onPress={() => handleActionPress(armedAction)}
              />
            </View>
          ) : (
            brief.actions.map((act) => (
              <Tap
                key={act.id}
                disabled={readOnly || busyId !== null}
                accessibilityRole="button"
                accessibilityLabel={act.label}
                onPress={() => handleActionPress(act)}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  borderRadius: 999,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: act.variant === "primary" ? colors.ink : colors.line,
                  backgroundColor: act.variant === "primary" ? colors.ink : "transparent",
                  opacity: readOnly || busyId !== null ? 0.5 : 1,
                }}
              >
                <T
                  variant="footnote"
                  weight="600"
                  style={{
                    fontSize: 12.5,
                    color: act.variant === "primary" ? colors.surface : colors.ink,
                  }}
                >
                  {act.label}
                </T>
              </Tap>
            ))
          )}
        </View>
      )}
    </View>
  );
}
