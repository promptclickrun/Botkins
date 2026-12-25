// Native React renderer for A2UI v1.0 Basic Catalog + Botkins Catalog surfaces on Botkins desktop.
// Supports per-component @catalogId mixing, Botkins UI components (BotAvatar, Badge, StatusBadge,
// Metric, Progress, Chart, Table, TaskCard, ApprovalCard), real inline HTML5 video/audio players
// (single active player, https/Botkins-served URLs only, no autoplay with sound), two-way function
// calls (callRendererFunction <-> rendererFunctionResponse, callAgentFunction <-> agentFunctionResponse),
// and a catalog summary with guarded actions for unknown components.
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { isLinkReview, linkReviewDestination, reviewWallet, type WalletSheet } from "./shared/paymentReview";
import { WalletPanel } from "./WalletPanel";
import { CardDismiss, ClosedCard } from "./CardDismiss";
import { recipeWorkflowPrompt } from "./shared/recipeDrafts";
import { cardTagTone } from "./shared/cardTone";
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
  ChevronRight,
  CircleHelp,
  CreditCard,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FastForward,
  Folder,
  Heart,
  HeartOff,
  Home,
  Image as ImageIcon,
  Info,
  Lock,
  LockOpen,
  Mail,
  MapPin,
  Menu,
  Minus,
  MoreHorizontal,
  MoreVertical,
  Paperclip,
  Pause,
  Pencil,
  Phone,
  Play,
  Plus,
  Printer,
  RefreshCw,
  Rewind,
  Search,
  Send,
  Settings,
  Share2,
  ShieldAlert,
  ShoppingCart,
  SkipBack,
  SkipForward,
  Square,
  Star,
  Trash2,
  Upload,
  User,
  UserCircle,
  Volume1,
  Volume2,
  VolumeOff,
  VolumeX,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_BOTKINS_CATALOG_ID,
  a2uiActionReceipt,
  a2uiAnswerField,
  a2uiCardTitle,
  a2uiWayOut,
  a2uiWayOutAction,
  evaluateChecks,
  executeRendererFunctionCall,
  findNextPendingCardDeckIndex,
  getDataAtPointer,
  hasUnsupportedA2uiComponent,
  interpolateA2uiTemplate,
  isA2uiAcknowledgement,
  isCardDeckStepResolved,
  createA2uiSurfaceUrls,
  type A2uiUrlOptions,
  type A2uiUrlIssue,
  isSafeA2uiUrl,
  lookupCatalogFunction,
  normalizeA2uiTable,
  parseSpaceDeepLink,
  recipeUrlPolicy,
  pendingA2uiDecisions,
  resolveAccessibleSpace,
  resolveActionConfirmConfig,
  stackA2uiTable,
  resolveActionEvent,
  resolveDecisionStatus,
  resolveDynamicBoolean,
  resolveDynamicNumber,
  resolveDynamicString,
  resolveDynamicStringList,
  resolveDynamicValue,
  resolveNutritionFacts,
  resolveQuestionCardState,
  setDataAtPointer,
  summarizeA2uiSurface,
} from "../desktop/link/a2ui.mjs";
import { resolveA2uiAvatarState } from "../desktop/link/avatar-activity.mjs";
import A2uiQuestionCard, {
  type A2uiQuestionAnswersMap,
  type A2uiQuestionItem,
  type A2uiQuestionOption,
} from "./A2uiQuestionCard";
import { BotAvatar, type AvatarState } from "./Avatar";
import { DecisionPages } from "./DecisionPages";
import { ApprovalCard, DecisionFields, QuestionCard } from "./AskCards";
import { bindGroupCard, type GroupBinding } from "./shared/interactionGroup";
import { statusSurface } from "./shared/statusSurface";
import { RichText } from "./RichText";
import { FrostCard, FrostSheet } from "./FrostSheet";
import { errorText } from "./SettingsRows";
import type {
  A2uiActionPayload,
  A2uiComponent,
  A2uiFunctionRpcPayload,
  A2uiPatchDataPayload,
  A2uiSurface as A2uiSurfaceData,
  Bot as BotRecord,
} from "./types";
import "./a2uiSurface.css";
import { PlanReview } from "./PlanReview";
import "./a2uiEditorial.css";
import { claimActiveMedia, releaseActiveMedia } from "./activeMedia";

const ICON_MAP: Record<string, LucideIcon> = {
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
  fastForward: FastForward,
  favorite: Heart,
  favoriteOff: HeartOff,
  folder: Folder,
  help: CircleHelp,
  home: Home,
  info: Info,
  locationOn: MapPin,
  lock: Lock,
  lockOpen: LockOpen,
  mail: Mail,
  menu: Menu,
  moreVert: MoreVertical,
  moreHoriz: MoreHorizontal,
  notificationsOff: BellOff,
  notifications: Bell,
  pause: Pause,
  payment: CreditCard,
  person: User,
  phone: Phone,
  photo: ImageIcon,
  play: Play,
  print: Printer,
  refresh: RefreshCw,
  rewind: Rewind,
  search: Search,
  send: Send,
  settings: Settings,
  share: Share2,
  shoppingCart: ShoppingCart,
  skipNext: SkipForward,
  skipPrevious: SkipBack,
  star: Star,
  starHalf: Star,
  starOff: Star,
  stop: Square,
  upload: Upload,
  visibility: Eye,
  visibilityOff: EyeOff,
  volumeDown: Volume1,
  volumeMute: VolumeX,
  volumeOff: VolumeOff,
  volumeUp: Volume2,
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
function lookupIcon(name: string): LucideIcon | null {
  if (!name) return null;
  if (ICON_MAP[name]) return ICON_MAP[name];
  const flat = name.replace(/[-_\s]/g, "").toLowerCase();
  const key = ICON_KEYS.get(flat) ?? ICON_KEYS.get((ICON_ALIASES[flat] ?? "").toLowerCase());
  return key ? ICON_MAP[key] : null;
}

/** What to show when no icon matches: an emoji or one or two glyphs as given, else the name's first letter. */
function iconGlyph(name: string): string {
  const glyphs = [...name.trim()];
  if (glyphs.length <= 2) return name.trim();
  return glyphs[0].toUpperCase();
}

const JUSTIFY_MAP: Record<string, CSSProperties["justifyContent"]> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  spaceBetween: "space-between",
  spaceAround: "space-around",
  spaceEvenly: "space-evenly",
  stretch: "stretch",
};

const ALIGN_MAP: Record<string, CSSProperties["alignItems"]> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  stretch: "stretch",
};

const FIT_MAP: Record<string, CSSProperties["objectFit"]> = {
  contain: "contain",
  cover: "cover",
  fill: "fill",
  none: "none",
  scaleDown: "scale-down",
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

type Props = A2uiUrlOptions & {
  /** App-supplied rich content, never instantiated from the wire. */
  localContent?: { id: string; children: ReactNode };
  /** Locally projected cards can place their controls outside the scrolling content. Never read from the wire. */
  localCard?: (node: (id: string) => ReactNode, error: string, setError: (message: string) => void) => ReactNode;
  localActionPending?: () => boolean;
  panel?: "markdown" | "label" | "table";
  decision?: GroupBinding | ({ mode: "direct" } & Parameters<typeof ApprovalCard>[0]);
  inChat?: boolean;
  chatId: string;
  surface: A2uiSurfaceData;
  bots?: BotRecord[];
  author?: BotRecord;
  spaces?: AccessibleSpace[];
  rich?: boolean;
  readOnly?: boolean;
  preview?: boolean;
  previewResetKey?: number | string;
  openChat?: (chatId: string) => void;
  openSpace?: (spaceId: string, panelKey?: string) => void;
  onAction?: (chatId: string, payload: A2uiActionPayload) => Promise<unknown>;
  onFunctionRpc?: (chatId: string, payload: A2uiFunctionRpcPayload) => Promise<unknown>;
  onPatchData?: (chatId: string, payload: A2uiPatchDataPayload) => Promise<unknown>;
  onOpenLink?: (url: string) => void;
};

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

function activeThemeMode(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" || document.documentElement.classList.contains("dark")
    ? "dark"
    : "light";
}

function InlineMediaPlayer({
  kind,
  url,
  posterUrl,
  description,
  style,
  onOpenLink,
}: {
  kind: "Video" | "AudioPlayer";
  url?: string;
  posterUrl?: string;
  description?: string;
  style?: CSSProperties;
  onOpenLink: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);

  useEffect(() => {
    setFailed(false);
  }, [url]);

  useEffect(() => {
    return () => {
      releaseActiveMedia(mediaRef.current);
    };
  }, []);

  if (!url || failed) {
    return (
      <div className="a2ui-media-fallback" style={style}>
        <span className="a2ui-text caption">{description || (kind === "Video" ? "Video clip" : "Audio track")}</span>
        {url && isSafeA2uiUrl(url) ? (
          <button type="button" className="a2ui-btn borderless" onClick={onOpenLink}>
            <ExternalLink size={13} aria-hidden="true" /> Open link
          </button>
        ) : (
          <span className="a2ui-text caption">Unsupported media URL</span>
        )}
      </div>
    );
  }

  if (kind === "Video") {
    return (
      <figure className="a2ui-media-box" style={style}>
        <video
          ref={(el) => {
            mediaRef.current = el;
          }}
          className="a2ui-video"
          src={url}
          poster={posterUrl}
          controls
          playsInline
          preload="metadata"
          autoPlay={false}
          onPlay={(e) => claimActiveMedia(e.currentTarget)}
          onError={() => setFailed(true)}
        />
        {description && <figcaption className="a2ui-text caption">{description}</figcaption>}
      </figure>
    );
  }

  return (
    <div className="a2ui-media-box a2ui-audio-box" style={style}>
      {description && <div className="a2ui-audio-title">{description}</div>}
      <audio
        ref={(el) => {
          mediaRef.current = el;
        }}
        className="a2ui-audio"
        src={url}
        controls
        preload="metadata"
        autoPlay={false}
        onPlay={(e) => claimActiveMedia(e.currentTarget)}
        onError={() => setFailed(true)}
      />
    </div>
  );
}

export function pendingDecision(surface: A2uiSurfaceData) {
  return pendingA2uiDecisions(surface).length > 0;
}

export default function A2uiSurface(props: Props) {
  const { surface, chatId } = props;
  if (surface.hostPlan && !surface.deleted) {
    const card = <PlanReview key={surface.surfaceId} chatId={chatId} surfaceId={surface.surfaceId} plan={surface.hostPlan} readOnly={props.readOnly || props.preview}
      wayOut={busy => <CardDismiss chatId={chatId} label={member => a2uiWayOut(surface, undefined, member)} action={a2uiWayOutAction(surface)} disabled={busy} />} />;
    return surface.state === "dismissed" ? <ClosedCard title={surface.hostPlan.title}>{card}</ClosedCard> : card;
  }
  return <SurfaceBody {...props} />;
}

function SurfaceBody({
  localContent,
  localCard,
  localActionPending,
  panel,
  decision,
  inChat = false,
  chatId,
  surface,
  bots,
  author,
  spaces,
  readOnly: onlyShown = false,
  preview = false,
  previewResetKey,
  openChat,
  openSpace,
  onAction,
  onFunctionRpc,
  onPatchData,
  onOpenLink,
  urlPolicy,
  onUrlBlocked,
}: Props) {
  // A closed card can be read again. Its links work, and nothing in it can be answered.
  const readOnly = onlyShown || (surface.state === "dismissed" && !preview && !onAction);
  const policy = surface.recipe ? recipeUrlPolicy(urlPolicy) : urlPolicy;
  const urls = createA2uiSurfaceUrls({ surfaceId: surface.surfaceId, urlPolicy: policy, onUrlBlocked });
  const warnings = useRef<Map<string, A2uiUrlIssue> | undefined>(undefined);
  useEffect(() => { warnings.current = urls.flush(warnings.current); });
  const [dataModel, setDataModel] = useState<Record<string, unknown>>(() => structuredClone(surface.dataModel ?? {}));
  const dataModelRef = useRef<Record<string, unknown>>(dataModel);
  dataModelRef.current = dataModel;
  const prevDeckStatusesRef = useRef<Record<string, string[]>>({});
  const [tabSelection, setTabSelection] = useState<Record<string, number>>({});
  const [openModalId, setOpenModalId] = useState<string | null>(null);
  const surfaceRoot = useRef<HTMLElement>(null);
  const [openOptionSheetId, setOpenOptionSheetId] = useState<string | null>(null);
  const [stagedSheetValue, setStagedSheetValue] = useState<Record<string, string>>({});
  const [localDeckIndex, setLocalDeckIndex] = useState<Record<string, number>>({});
  const [localDeckStatus, setLocalDeckStatus] = useState<Record<string, string>>({});
  const [localCollapsibleOpen, setLocalCollapsibleOpen] = useState<Record<string, boolean>>({});
  const [deckReviewMode, setDeckReviewMode] = useState<Record<string, boolean>>({});
  const [choiceFilter, setChoiceFilter] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [wallet, setWallet] = useState<WalletSheet | null>(null);
  const walletPanel = wallet && surface.components.some(c => c.id === "payment_wallet") && <WalletPanel {...wallet} />;
  // Wallet may finish loading after the originating checkout has been minimized.
  const withWallet = (body: ReactElement) => walletPanel ? <>{body}{walletPanel}</> : body;
  const [optimisticButtons, setOptimisticButtons] = useState<Record<string, "sending" | "sent">>({});
  const [optimisticApprovals, setOptimisticApprovals] = useState<Record<string, { decision: "approved" | "rejected"; syncing: boolean }>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [previewNotice, setPreviewNotice] = useState("");
  const [localSelections, setLocalSelections] = useState<Record<string, string>>({});
  const [localCheckDone, setLocalCheckDone] = useState<Record<string, boolean>>({});
  const [localRowStatus, setLocalRowStatus] = useState<Record<string, { status: string; label?: string; tone?: string }>>({});
  const [armedConfirm, setArmedConfirm] = useState<Record<string, string>>({});
  const [openReplyRows, setOpenReplyRows] = useState<Record<string, boolean>>({});
  const [localDrafts, setLocalDrafts] = useState<Record<string, string>>({});
  const [localTileValues, setLocalTileValues] = useState<Record<string, unknown>>({});
  const handledCallsRef = useRef<Set<string>>(new Set());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const optimisticTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const sliderTimersRef = useRef<Map<string, { timer: ReturnType<typeof setTimeout>; flush: () => void }>>(new Map());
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
    let copied = false;
    if (typeof window !== "undefined" && window.botkins?.copyText) {
      await window.botkins.copyText(text);
      copied = true;
    } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
    if (copied && buttonId) {
      setCopiedId(buttonId);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedId((cur) => (cur === buttonId ? null : cur)), 1500);
    }
    return copied;
  };

  // Sync incoming live updates from updateDataModel / server state and reconcile optimistic feedback.
  useEffect(() => {
    const cloned = structuredClone(surface.dataModel ?? {});
    dataModelRef.current = cloned;
    setDataModel(cloned);
    setOptimisticApprovals((prev) => (Object.keys(prev).length ? {} : prev));
    setOptimisticButtons((prev) => {
      const next: Record<string, "sending" | "sent"> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (v === "sending") next[k] = v;
      }
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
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
      setLocalSelections({});
      setLocalCheckDone({});
      setLocalRowStatus({});
      setArmedConfirm({});
      setOpenReplyRows({});
      setLocalDrafts({});
      setLocalTileValues({});
      setError("");
      setPreviewNotice("");
    }
  }, [surface.updatedAt, surface.surfaceId, preview, previewResetKey]);

  useEffect(() => {
    if (inChat || (!openModalId && !openOptionSheetId) || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpenModalId(null);
        setOpenOptionSheetId(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [inChat, openModalId, openOptionSheetId]);

  const byId = useMemo(() => {
    const m = new Map<string, A2uiComponent>();
    for (const c of surface.components ?? []) m.set(c.id, c);
    return m;
  }, [surface.components]);

  const sendFunctionRpc = async (payload: A2uiFunctionRpcPayload) => {
    if (preview) return null;
    if (onFunctionRpc) return onFunctionRpc(chatId, payload);
    if (typeof window !== "undefined" && window.botkins?.["chat.a2uiFunction"]) {
      return window.botkins["chat.a2uiFunction"](chatId, payload);
    }
    return null;
  };

  // Automatically process pending non-side-effecting callRendererFunction requests pushed by the host.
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
            themeMode: activeThemeMode(),
            userActivated: false,
            surfaceId: surface.surfaceId,
            urlPolicy: policy,
            onUrlBlocked,
            handlers: {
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
          // ignore if host already timed out or settled this correlation id
        }
      })();
    }
  }, [surface.pendingRendererCalls, surface.surfaceId, preview]);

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
    const resolved = resolveAccessibleSpace(spaces ?? [], ref);
    if (!resolved) {
      setError(`Space "${ref}" was not found or you don't have access to it.`);
      return;
    }
    setError("");
    openSpace?.(resolved.id, panel);
  };

  const openExternal = async (raw: unknown, allowDeepLink = false) => {
    if (preview) {
      setPreviewNotice("Preview mode: external links are disabled.");
      return false;
    }
    const { url, error } = urls.navigation(raw, allowDeepLink);
    if (error) {
      setError("This card can't open that link.");
      return false;
    }
    setError("");
    const spaceLink = parseSpaceDeepLink(url);
    if (spaceLink) {
      const target = resolveAccessibleSpace(spaces ?? [], spaceLink.space);
      if (!target || !openSpace) {
        setError("This space isn't available.");
        return false;
      }
      openSpace(target.id, spaceLink.panel);
      return true;
    }
    try {
      if (onOpenLink) await onOpenLink(url);
      else await window.botkins.openLink(url);
      return true;
    } catch {
      setError("Could not open the link.");
      return false;
    }
  };

  const resolveDeckStepStatus = (
    step: Record<string, unknown>,
    compKey: string,
    completedPointer: string | null,
    completedVal: unknown,
    model: Record<string, unknown>,
    ctx: RenderCtx,
  ): string => {
    const stepId = String(step.id ?? "");
    const stepStatusPtr = boundPathOf(step.status, ctx.scopePath);
    const mapStatus = (() => {
      if (completedPointer && completedVal && typeof completedVal === "object") {
        if (Array.isArray(completedVal)) {
          if (completedVal.includes(stepId)) return "done";
        } else {
          const entry = (completedVal as Record<string, unknown>)[stepId];
          if (typeof entry === "string" && entry.trim()) return entry.trim();
          if (entry === true) return "done";
        }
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

  const persistPointerPatches = async (patches: Array<{ path: string; value: unknown }>): Promise<boolean> => {
    const valid = patches.filter((p) => typeof p.path === "string" && p.path.startsWith("/"));
    if (!valid.length) return true;
    const baseModel = dataModelRef.current;
    const prevSnapshot = valid.map((p) => ({ path: p.path, prev: getDataAtPointer(baseModel, p.path, ""), next: p.value }));
    let nextModel = baseModel;
    for (const p of valid) {
      try {
        nextModel = setDataAtPointer(nextModel, p.path, p.value) as Record<string, unknown>;
      } catch {
        // keep previous value on invalid pointer
      }
    }
    dataModelRef.current = nextModel;
    setDataModel(nextModel);
    if (preview || readOnly) return true;
    const payload: A2uiPatchDataPayload = valid.length === 1
      ? { version: "1.0", surfaceId: surface.surfaceId, path: valid[0].path, value: valid[0].value }
      : { version: "1.0", surfaceId: surface.surfaceId, patches: valid };
    const sendPatch = onPatchData
      ? () => onPatchData(chatId, payload)
      : typeof window !== "undefined" && typeof window.botkins?.["chat.a2uiPatchData"] === "function"
        ? () => window.botkins["chat.a2uiPatchData"](chatId, payload)
        : null;
    if (!sendPatch) return true;
    setError("");
    try {
      await Promise.resolve(sendPatch());
      return true;
    } catch (err) {
      let rolled = dataModelRef.current;
      for (const item of prevSnapshot) {
        try {
          if (JSON.stringify(getDataAtPointer(rolled, item.path, "")) !== JSON.stringify(item.next)) continue;
          rolled = setDataAtPointer(rolled, item.path, item.prev === undefined ? null : item.prev) as Record<string, unknown>;
        } catch {
          // ignore rollback error
        }
      }
      dataModelRef.current = rolled;
      setDataModel(rolled);
      setError(errorText(err));
      return false;
    }
  };

  const persistPointerPatch = (pointer: string | null, nextVal: unknown) => {
    if (!pointer) return;
    void persistPointerPatches([{ path: pointer, value: nextVal }]);
  };

  // Reconcile CardDeck active index when a live dataModel update resolves the currently active step.
  useEffect(() => {
    for (const comp of surface.components || []) {
      if (!comp || comp.component !== "CardDeck" || !Array.isArray(comp.steps)) continue;
      const steps = (comp.steps as Array<Record<string, unknown>>).filter((s) => s && typeof s === "object");
      if (steps.length === 0) continue;
      const ctx: RenderCtx = { scopePath: "" };
      const compKey = scopedId(comp.id, "");
      const activeIndexPointer = boundPathOf(comp.activeIndex, "");
      const completedPointer =
        typeof comp.completedPath === "string" && comp.completedPath.startsWith("/") ? comp.completedPath : null;
      const completedVal = completedPointer ? getDataAtPointer(dataModel, completedPointer, "") : null;
      const autoAdvance = comp.autoAdvance !== undefined ? resolveDynamicBoolean(comp.autoAdvance, dataModel, ctx) : true;
      const statuses = steps.map((step) =>
        resolveDeckStepStatus(step, compKey, completedPointer, completedVal, dataModel, ctx),
      );
      const prevStatuses = prevDeckStatusesRef.current[compKey];
      prevDeckStatusesRef.current[compKey] = statuses;
      if (!prevStatuses || !autoAdvance || deckReviewMode[compKey]) continue;

      const rawActiveIndex = activeIndexPointer
        ? Math.trunc(resolveDynamicNumber(comp.activeIndex, dataModel, ctx))
        : compKey in localDeckIndex
          ? localDeckIndex[compKey]
          : comp.activeIndex !== undefined
            ? Math.trunc(resolveDynamicNumber(comp.activeIndex, dataModel, ctx))
            : 0;
      const activeIdx = Math.max(0, Math.min(steps.length - 1, Number.isFinite(rawActiveIndex) ? rawActiveIndex : 0));
      const wasResolved = prevStatuses[activeIdx] !== undefined && isCardDeckStepResolved(prevStatuses[activeIdx]);
      const nowResolved = statuses[activeIdx] !== undefined && isCardDeckStepResolved(statuses[activeIdx]);
      if (!wasResolved && nowResolved) {
        const nextPending = findNextPendingCardDeckIndex(statuses, activeIdx);
        if (nextPending >= 0 && nextPending !== activeIdx) {
          if (activeIndexPointer) void persistPointerPatches([{ path: activeIndexPointer, value: nextPending }]);
          else setLocalDeckIndex((prev) => ({ ...prev, [compKey]: nextPending }));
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

  // A card can be deleted while it is on screen, so every hook stays above this return.
  if (surface.deleted) return null;

  const markOptimisticSent = (id: string) => {
    setOptimisticButtons((prev) => ({ ...prev, [id]: "sent" }));
    const existing = optimisticTimersRef.current.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      optimisticTimersRef.current.delete(id);
      setOptimisticButtons((prev) => {
        if (prev[id] !== "sent") return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }, 1400);
    optimisticTimersRef.current.set(id, timer);
  };

  const clearOptimisticButton = (id: string) => {
    const existing = optimisticTimersRef.current.get(id);
    if (existing) {
      clearTimeout(existing);
      optimisticTimersRef.current.delete(id);
    }
    setOptimisticButtons((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const conflictsWithHistory = (action: unknown) => {
    if (preview || onAction || !surface.state || surface.state === "open") return false;
    const name = (action as { event?: { name?: string } } | undefined)?.event?.name;
    return typeof name === "string" && ((surface.state === "dispatched" && name.trim().toLowerCase() === "dismiss") ||
      (surface.state === "dismissed" && name.trim().toLowerCase() === "dispatch"));
  };
  const triggerAction = async (
    comp: A2uiComponent,
    actionObj: any,
    ctx: RenderCtx,
    modelOverride?: Record<string, unknown>,
  ): Promise<boolean> => {
    if (!actionObj || typeof actionObj !== "object" || conflictsWithHistory(actionObj)) return false;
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
        return openExternal(resolveDynamicValue(fn.args?.url, activeModel, ctx), true);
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
      // Check if function is declared and routable to agent via callAgentFunction
      const found = lookupCatalogFunction(fnName, catalogId, {
        surfaceCatalogId: surface.catalogId || A2UI_BASIC_CATALOG_ID,
        inlineCatalogs: surface.inlineCatalogs || [],
      });
      if (!found || found.def.allowedCallers === "rendererOnly") {
        setError(`Function "${fnName}" is not callable on the agent.`);
        return false;
      }
      if (readOnly || busyId) return false;
      const resolvedArgs: Record<string, unknown> = {};
      if (fn.args && typeof fn.args === "object") {
        for (const [k, v] of Object.entries(fn.args)) {
          resolvedArgs[k] = resolveDynamicValue(v, activeModel, ctx);
        }
      }
      const callId = `${surface.surfaceId}:${comp.id}:${fnName}:${Date.now()}`;
      setBusyId(comp.id);
      setOptimisticButtons((prev) => ({ ...prev, [comp.id]: "sending" }));
      setError("");
      try {
        await sendFunctionRpc({
          kind: "callAgentFunction",
          surfaceId: surface.surfaceId,
          functionCallId: callId,
          callFunction: { "@call": fnName, catalogId, args: resolvedArgs },
          ...(surface.sendDataModel ? { dataModel: activeModel } : {}),
        });
        markOptimisticSent(comp.id);
        return true;
      } catch (e) {
        clearOptimisticButton(comp.id);
        setError(errorText(e));
        return false;
      } finally {
        setBusyId(null);
      }
    }

    if (!actionObj.event) return false;
    if (readOnly || busyId || localActionPending?.()) return false;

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
    setOptimisticButtons((prev) => ({ ...prev, [comp.id]: "sending" }));
    setError("");
    try {
      if (onAction) await onAction(chatId, payload);
      else if (surface.surfaceId.startsWith("payment_approval_") && resolved.name === "payment_wallet" && comp.id === resolved.name) {
        const host = await window.botkins.remoteHosts();
        const target = { hostId: host.using?.id ?? null, unified: !!host.unified };
        await reviewWallet(context => window.botkins["chat.a2uiAction"](chatId, { ...payload, context }, target), setWallet);
        clearOptimisticButton(comp.id);
        return true;
      } else if (isLinkReview(surface.surfaceId, comp.id, resolved.name)) {
        const result = await window.botkins["chat.a2uiAction"](chatId, { ...payload, context: { openOnDevice: true } });
        const url = linkReviewDestination(result);
        if (url) {
          // The payment provider pins this destination. Never rewrite it.
          if (urls.navigation(url).url !== url) throw new Error("Could not verify the Link review page.");
          try { await window.botkins.openLink(url); } catch { throw new Error("Could not open the Link review page."); }
        }
        clearOptimisticButton(comp.id);
        return true;
      } else {
        const result = await window.botkins["chat.a2uiAction"](chatId, payload);
        if (result?.route === "recipeWorkflow") {
          if (!result.request) throw new Error("Reopen this workflow request.");
          const approved = window.confirm(recipeWorkflowPrompt(result.request));
          const { started } = await window.botkins["chat.confirmRecipeWorkflow"](chatId, result.request.token, approved);
          if (!started) {
            clearOptimisticButton(comp.id);
            return false;
          }
        }
      }
      markOptimisticSent(comp.id);
      return true;
    } catch (e) {
      clearOptimisticButton(comp.id);
      setError(errorText(e));
      return false;
    } finally {
      setBusyId(null);
    }
  };

  const needsResponse = inChat && !preview && !readOnly && pendingA2uiDecisions(surface, dataModel).some(({ id, scopePath }) => {
    const key = scopedId(id, scopePath);
    const row = localRowStatus[key];
    return optimisticApprovals[key]?.syncing !== false && (!row || row.status === "pending");
  });
  // An answer that is on its way leaves nothing to close.
  const wayOut = inChat && !preview && !readOnly && (needsResponse || !pendingA2uiDecisions(surface, dataModel).length) &&
    <CardDismiss chatId={chatId} label={member => a2uiWayOut(surface, dataModel, member)} action={a2uiWayOutAction(surface)} disabled={busyId !== null} />;
  let historyFallback: ReactNode = null;
  if (hasUnsupportedA2uiComponent(surface)) {
    const summary = summarizeA2uiSurface({ ...surface, dataModel }, urls);
    const fallback = (
      <section className="a2ui-fallback" aria-label={`Interactive UI ${surface.surfaceId}`}>
        <A2uiSurface chatId={chatId} readOnly surface={statusSurface({ id: `summary-${surface.surfaceId}`,
          title: summary.lines[0] || "Interactive card", summary: summary.lines.slice(1).join("\n"), caption: "Some controls need a newer app." })} />
        {summary.actions.length > 0 && (
          <div className="a2ui-fallback-actions" role="group" aria-label="Surface actions">
            {summary.actions.map((act, idx) => {
              const comp = byId.get(act.componentId) ?? { id: act.componentId, component: "Button" };
              const fnCall = act.action?.functionCall as Record<string, unknown> | undefined;
              const fnName = fnCall?.["@call"];
              const isClientNav = fnName === "openUrl" || fnName === "openSpace" || fnName === "copyToClipboard";
              const actCtx = { scopePath: act.scopePath, itemIndex: act.itemIndex };
              const confirmCfg = !isClientNav && !isNoopA2uiAction(act.action)
                ? resolveActionConfirmConfig(
                    {
                      action: act.action,
                      label: act.label,
                      title: act.title || act.label,
                      id: act.componentId,
                      tone: act.tone,
                      confirm: act.confirm,
                    },
                    dataModel,
                    actCtx,
                  )
                : null;
              const fbKey = `fallback:${scopedId(act.componentId, act.scopePath)}:${idx}`;
              const isArmed = Boolean(confirmCfg && armedConfirm[fbKey] === "fallback");
              const blocked = conflictsWithHistory(act.action);
              if (!blocked && isArmed && confirmCfg) {
                return (
                  <div
                    key={`${act.componentId}-${idx}`}
                    className={`a2ui-confirm-inline tone-${confirmCfg.tone}`}
                    role="alertdialog"
                    aria-label={confirmCfg.prompt}
                  >
                    <span className="a2ui-confirm-prompt">{confirmCfg.prompt}</span>
                    <button
                      type="button"
                      className="a2ui-btn default a2ui-btn-sm"
                      onClick={() =>
                        setArmedConfirm((prev) => {
                          const n = { ...prev };
                          delete n[fbKey];
                          return n;
                        })
                      }
                    >
                      {confirmCfg.cancelLabel}
                    </button>
                    <button
                      type="button"
                      className={`a2ui-btn primary a2ui-btn-sm tone-${confirmCfg.tone}`}
                      disabled={readOnly || busyId !== null}
                      onClick={() => {
                        setArmedConfirm((prev) => {
                          const n = { ...prev };
                          delete n[fbKey];
                          return n;
                        });
                        void triggerAction(comp, act.action, actCtx);
                      }}
                    >
                      {confirmCfg.confirmLabel}
                    </button>
                  </div>
                );
              }
              return (
                <button
                  key={`${act.componentId}-${idx}`}
                  type="button"
                  className={"a2ui-btn " + (act.variant || "default")}
                  disabled={blocked || (!isClientNav && readOnly) || (!isClientNav && busyId !== null)}
                  onClick={() => {
                    if (confirmCfg) {
                      setArmedConfirm((prev) => ({ ...prev, [fbKey]: "fallback" }));
                      return;
                    }
                    void triggerAction(comp, act.action, actCtx);
                  }}
                >
                  {busyId === act.componentId ? "Working…" : copiedId === act.componentId ? "Copied" : act.label}
                </button>
              );
            })}
          </div>
        )}
        {error && (
          <p className="a2ui-error" role="alert">
            {error}
          </p>
        )}
        {wayOut}
      </section>
    );
    if (surface.state === "dismissed" || surface.state === "dispatched") historyFallback = fallback;
    else return withWallet(needsResponse && summary.actions.length
      ? <FrostCard liveId={`surface:${surface.surfaceId}`} title={summary.lines[0] || "Review request"} onMinimize={() => setArmedConfirm({})}>{fallback}</FrostCard>
      : fallback);
  }

  const unwrapCardId = (startId: string): string => {
    let cur = startId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const node = byId.get(cur);
      if (node?.component === "Card" && typeof node.child === "string" && node.child) {
        cur = node.child;
        continue;
      }
      break;
    }
    return cur;
  };

  const SELF_CONTAINED_ROOT_COMPONENTS = new Set(["CardDeck", "HeroArtifact", "NutritionFacts", "DailyBrief"]);
  const rootComp = byId.get("root");
  const rootRenderId = unwrapCardId("root");
  const unwrapRootCard = rootRenderId !== "root";
  const rootRenderComp = byId.get(rootRenderId);
  const checkout = surface.surfaceId.startsWith("payment_approval_") && rootRenderComp?.component === "Column" &&
    Array.isArray(rootRenderComp.children) && (rootRenderComp.children.includes("payment_review") || rootRenderComp.children.includes("payment_wallet"));
  const isFramelessRoot = checkout || Boolean(rootRenderComp && SELF_CONTAINED_ROOT_COMPONENTS.has(rootRenderComp.component));
  const rootA11yLabel =
    unwrapRootCard && rootComp?.["@accessibility"]?.label !== undefined
      ? resolveDynamicString(rootComp["@accessibility"].label, dataModel, { scopePath: "" })
      : undefined;

  if (surface.state === "dismissed") {
    return <ClosedCard title={a2uiCardTitle(surface, dataModel)} declined={surface.declined}>
      <section className="a2ui-surface dismissed" aria-label={`Dismissed UI ${surface.surfaceId}`}>
        {historyFallback ?? renderNode(rootRenderId, { scopePath: "" }, 0)}
      </section>
    </ClosedCard>;
  }

  function decisionContext(kind: string) {
    return <div className="decision-context">
      {author && <><BotAvatar bot={author} size={28} animated={false} /><strong>{author.name}</strong> · </>}
      {kind}
    </div>;
  }

  function renderChildren(children: unknown, ctx: RenderCtx, depth: number, inline = false): ReactNode {
    if (Array.isArray(children)) {
      return children.map((cid, idx) => (
        <span key={`${String(cid)}-${idx}`} style={{ display: "contents" }}>
          {renderNode(String(cid), ctx, depth + 1, inline)}
        </span>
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
        <span key={`${tpl.componentId}-${idx}`} style={{ display: "contents" }}>
          {renderNode(tpl.componentId, { ...ctx, scopePath: `${base}/${idx}`, itemIndex: idx }, depth + 1, inline)}
        </span>
      ));
    }
    return null;
  }

  function renderBotkinsComponent(comp: A2uiComponent, ctx: RenderCtx, depth: number, weightStyle: CSSProperties, a11yLabel?: string): ReactNode {
    const tone = typeof comp.tone === "string" ? comp.tone : "neutral";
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
          (botId ? bots?.find((b) => b.id === botId) : undefined) ??
          (nameLower ? bots?.find((b) => b.name.trim().toLowerCase() === nameLower) : undefined) ??
          { id: botId || nameLower || "bot" };
        const inner = (
          <>
            <BotAvatar bot={matchedBot} state={avatarState} size={px} animated={shouldAnimate} />
            <div className="a2ui-bot-avatar-meta">
              <span className="a2ui-bot-avatar-name">{name}</span>
              {role && <span className="a2ui-text caption">{role}</span>}
            </div>
            {status && <span className={`a2ui-badge tone-${status === "error" ? "negative" : status === "working" ? "accent" : status === "online" ? "positive" : "neutral"}`}>{status}</span>}
          </>
        );
        if (comp.action && !readOnly) {
          return (
            <button
              type="button"
              className={`a2ui-bot-avatar a2ui-bot-avatar-action ${size}`}
              style={weightStyle}
              aria-label={a11yLabel || name}
              disabled={busyId === comp.id}
              onClick={() => void triggerAction(comp, comp.action, ctx)}
            >
              {inner}
            </button>
          );
        }
        return (
          <div className={`a2ui-bot-avatar ${size}`} style={weightStyle} aria-label={a11yLabel || name}>
            {inner}
          </div>
        );
      }
      case "Badge": {
        const label = resolveDynamicString(comp.label, dataModel, ctx);
        const iconName = comp.icon !== undefined ? resolveDynamicString(comp.icon, dataModel, ctx) : "";
        const IconComp = lookupIcon(iconName);
        return (
          <span className={`a2ui-badge tone-${cardTagTone(tone)}`} style={weightStyle} aria-label={a11yLabel || label}>
            {IconComp && <IconComp size={12} aria-hidden="true" />}
            {label}
          </span>
        );
      }
      case "StatusBadge": {
        const label = resolveDynamicString(comp.label, dataModel, ctx);
        const pulse = comp.pulse !== undefined ? resolveDynamicBoolean(comp.pulse, dataModel, ctx) : false;
        return (
          <span className={`a2ui-badge a2ui-status-badge tone-${tone}`} style={weightStyle} aria-label={a11yLabel || label}>
            <span className={`a2ui-status-dot${pulse ? " pulse" : ""}`} aria-hidden="true" />
            {label}
          </span>
        );
      }
      case "Metric": {
        const label = resolveDynamicString(comp.label, dataModel, ctx);
        const value = resolveDynamicString(comp.value, dataModel, ctx);
        const note = comp.note !== undefined ? resolveDynamicString(comp.note, dataModel, ctx) : "";
        const delta = comp.delta !== undefined ? resolveDynamicString(comp.delta, dataModel, ctx) : "";
        return (
          <div className={`a2ui-metric tone-${tone}`} style={weightStyle} aria-label={a11yLabel || `${label}: ${value}`}>
            <span className="a2ui-metric-label">{label}</span>
            <div className="a2ui-metric-value-row">
              <span className="a2ui-metric-value">{value}</span>
              {delta && <span className={`a2ui-badge tone-${tone}`}>{delta}</span>}
            </div>
            {note && <span className="a2ui-text caption">{note}</span>}
          </div>
        );
      }
      case "Progress": {
        const label = resolveDynamicString(comp.label, dataModel, ctx);
        const val = resolveDynamicNumber(comp.value, dataModel, ctx);
        const max = Math.max(1e-6, resolveDynamicNumber(comp.max, dataModel, ctx) || 100);
        const pct = Math.max(0, Math.min(100, (val / max) * 100));
        const valueLabel = comp.valueLabel !== undefined ? resolveDynamicString(comp.valueLabel, dataModel, ctx) : "";
        const note = comp.note !== undefined ? resolveDynamicString(comp.note, dataModel, ctx) : "";
        const rightLabel = valueLabel || note || `${Math.round(pct)}%`;
        return (
          <div className={`a2ui-progress tone-${tone}`} style={weightStyle} role="progressbar" aria-label={a11yLabel || label} aria-valuenow={val} aria-valuemin={0} aria-valuemax={max}>
            <div className="a2ui-slider-head">
              <span className="a2ui-field-label">{label}</span>
              <span className={valueLabel ? "a2ui-progress-value-label" : "a2ui-text caption"}>{rightLabel}</span>
            </div>
            <div className="a2ui-progress-track">
              <div className="a2ui-progress-fill" style={{ width: `${pct}%` }} />
            </div>
            {valueLabel && note && <span className="a2ui-text caption">{note}</span>}
          </div>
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
            <div className="a2ui-chart" style={weightStyle} aria-label={a11yLabel || title || "Bar chart"}>
              {title && <div className="a2ui-chart-title">{title}</div>}
              <div className="a2ui-bars">
                {items.map((item, idx) => (
                  <div className="a2ui-bar-row" key={`${item.label}-${idx}`}>
                    <span className="a2ui-bar-label">{item.label}</span>
                    <div className="a2ui-bar-track">
                      <div className="a2ui-bar-fill" style={{ width: `${Math.max(2, (Math.abs(item.value) / maxVal) * 100)}%` }} />
                    </div>
                    <span className="a2ui-bar-val">
                      {item.value}
                      {unit ? ` ${unit}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          );
        }

        // Line chart rendered as responsive inline SVG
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
        const W = 320;
        const H = 120;
        const PAD = 14;
        const palette = ["var(--accent)", "#10b981", "#f59e0b", "#6366f1"];
        return (
          <div className="a2ui-chart" style={weightStyle} aria-label={a11yLabel || title || "Line chart"}>
            {title && <div className="a2ui-chart-title">{title}</div>}
            <svg viewBox={`0 0 ${W} ${H}`} className="a2ui-line-svg" role="img" aria-label={title || "Line chart"}>
              <line x1={PAD} y1={H - PAD} x2={W - PAD} y2={H - PAD} stroke="currentColor" strokeOpacity="0.16" />
              <line x1={PAD} y1={PAD} x2={W - PAD} y2={PAD} stroke="currentColor" strokeOpacity="0.08" />
              {seriesList.map((s, si) => {
                const count = Math.max(1, s.values.length - 1);
                const pts = s.values
                  .map((v, i) => {
                    const x = PAD + (i / count) * (W - PAD * 2);
                    const y = H - PAD - ((v - minV) / span) * (H - PAD * 2);
                    return `${x.toFixed(1)},${y.toFixed(1)}`;
                  })
                  .join(" ");
                return (
                  <g key={s.name}>
                    <polyline fill="none" stroke={palette[si % palette.length]} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" points={pts} />
                    {s.values.map((v, i) => {
                      const x = PAD + (i / count) * (W - PAD * 2);
                      const y = H - PAD - ((v - minV) / span) * (H - PAD * 2);
                      return <circle key={i} cx={x} cy={y} r="3" fill={palette[si % palette.length]} />;
                    })}
                  </g>
                );
              })}
            </svg>
            {labels.length > 0 && (
              <div className="a2ui-chart-axis">
                {labels.map((l, i) => (
                  <span key={`${l}-${i}`}>{l}</span>
                ))}
              </div>
            )}
          </div>
        );
      }
      case "Table": {
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const emptyText = comp.emptyText !== undefined ? resolveDynamicString(comp.emptyText, dataModel, ctx) : "No rows";
        const colsRaw = resolveDynamicValue(comp.columns, dataModel, ctx);
        const rowsRaw = resolveDynamicValue(comp.rows, dataModel, ctx);
        // Studio tables retain every supplied column, including intentionally blank ones.
        const { columns, rows, compactFirst } = panel === "table" && Array.isArray(colsRaw) && Array.isArray(rowsRaw)
          ? { columns: colsRaw.map(String), rows: rowsRaw.filter(Array.isArray).map(row => row.map(String)), compactFirst: false }
          : normalizeA2uiTable(colsRaw, rowsRaw);
        const stacked = panel !== "table" && stackA2uiTable(columns, rows);
        return (
          <div className="a2ui-table-wrap" style={weightStyle} aria-label={a11yLabel || title || "Table"}>
            {title && <div className="a2ui-chart-title">{title}</div>}
            {rows.length === 0 && panel !== "table" ? (
              <p className="a2ui-text caption">{emptyText}</p>
            ) : (
              <div className={`a2ui-table-frame${stacked ? " has-stacked" : ""}`}>
                <table className={`a2ui-table${compactFirst ? " compact-first" : ""}`}>
                  {columns.length > 0 && (
                    <thead>
                      <tr>
                        {columns.map((c, idx) => (
                          <th key={`${c}-${idx}`} scope="col">{c}</th>
                        ))}
                      </tr>
                    </thead>
                  )}
                  <tbody>
                    {rows.map((row, ri) => (
                      <tr key={ri}>
                        {row.map((cell, ci) => (
                          <td key={ci}>{cell}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {!rows.length && panel === "table" && <p className="pane-empty">No rows yet.</p>}
            {rows.length > 0 && stacked && (
              <div className="a2ui-table-stacked">
                {stacked.map((group, gi) => (
                  <section className="a2ui-table-group" key={gi}>
                    <strong className="a2ui-table-group-title">{group.title}</strong>
                    <dl>
                      {group.items.map((item, ii) => (
                        <div key={ii}>
                          <dt>{item.label}</dt>
                          <dd>{item.value}</dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                ))}
              </div>
            )}
          </div>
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
        const prioTone = priority === "urgent" ? "negative" : priority === "high" ? "warning" : "neutral";
        return (
          <div className="a2ui-botkins-card" style={weightStyle} aria-label={a11yLabel || title}>
            <div className="a2ui-botkins-card-head">
              <strong className="a2ui-botkins-card-title">{title}</strong>
              <div className="a2ui-row" style={{ gap: 6 }}>
                {priority && <span className={`a2ui-badge tone-${prioTone}`}>{priority}</span>}
                {status && <span className="a2ui-badge tone-accent">{status}</span>}
              </div>
            </div>
            {summary && <p className="a2ui-text">{summary}</p>}
            {(botName || due) && (
              <div className="a2ui-text caption">
                {[botName ? `Bot: ${botName}` : "", due ? `Due: ${due}` : ""].filter(Boolean).join(" · ")}
              </div>
            )}
            {typeof comp.child === "string" && renderNode(comp.child, ctx, depth + 1)}
            {Boolean(comp.action) && (() => {
              const optState = optimisticButtons[comp.id];
              const isSending = busyId === comp.id || optState === "sending";
              const isSent = !isSending && optState === "sent";
              const btnClass = `a2ui-btn primary${isSending ? " is-optimistic is-sending" : isSent ? " is-optimistic is-sent" : ""}`;
              return (
                <div className="a2ui-row" style={{ justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className={btnClass}
                    disabled={readOnly || busyId !== null}
                    onClick={() => void triggerAction(comp, comp.action, ctx)}
                  >
                    {isSending && <span className="a2ui-btn-spinner" aria-hidden="true" />}
                    {isSent && <Check size={13} className="a2ui-btn-check" aria-hidden="true" />}
                    <span>{actionLabel}</span>
                  </button>
                </div>
              );
            })()}
          </div>
        );
      }
      case "NutritionFacts": {
        const nf = resolveNutritionFacts(comp, dataModel, ctx);
        const renderRow = (row: (typeof nf.nutrients)[number], i: number, kind: "nutrient" | "vitamin") => (
          <div key={`${kind}-${i}`} className={`a2ui-nf-row indent-${row.indent}${row.bold ? " is-bold" : ""}`}>
            <span className="a2ui-nf-row-name">
              <span className="a2ui-nf-row-label">{row.name}</span>
              {row.amount && <span className="a2ui-nf-row-amount"> {row.amount}</span>}
            </span>
            {row.dailyValue && <span className="a2ui-nf-row-dv">{row.dailyValue}</span>}
          </div>
        );
        return (
          <section className="a2ui-nf" style={weightStyle} aria-label={a11yLabel || [nf.title, nf.subtitle].filter(Boolean).join(": ")}>
            <h3 className="a2ui-nf-title">{nf.title}</h3>
            {nf.subtitle && <div className="a2ui-nf-line">{nf.subtitle}</div>}
            {nf.servings && <div className="a2ui-nf-line">{nf.servings}</div>}
            {nf.servingSize && (
              <div className="a2ui-nf-serving">
                <span>Serving size</span>
                <span>{nf.servingSize}</span>
              </div>
            )}
            <div className="a2ui-nf-rule thick" />
            <div className="a2ui-nf-aps">Amount per serving</div>
            <div className="a2ui-nf-calories">
              <span>Calories</span>
              <span className="a2ui-nf-calories-value">{nf.calories}</span>
            </div>
            <div className="a2ui-nf-rule medium" />
            <div className="a2ui-nf-dv-head">% Daily Value*</div>
            {nf.nutrients.map((row, i) => renderRow(row, i, "nutrient"))}
            {nf.vitamins.length > 0 && <div className="a2ui-nf-rule thick" />}
            {nf.vitamins.map((row, i) => renderRow(row, i, "vitamin"))}
            <div className="a2ui-nf-rule medium" />
            <p className="a2ui-nf-footnote">
              {nf.footnote ||
                "* The % Daily Value (DV) tells you how much a nutrient in a serving of food contributes to a daily diet. 2,000 calories a day is used for general nutrition advice."}
            </p>
          </section>
        );
      }
      case "ApprovalCard": {
        if (decision?.mode === "group") {
          const card = bindGroupCard(decision, comp.id, "permission");
          return card && <DecisionFields {...card} />;
        }
        if (decision) return comp.id === "root" && decision.req.kind === "permission" && <ApprovalCard {...decision} />;
        const title = resolveDynamicString(comp.title, dataModel, ctx);
        const summary = comp.summary !== undefined ? resolveDynamicString(comp.summary, dataModel, ctx) : "";
        const serverStatus = resolveDecisionStatus(surface, comp, dataModel, ctx);
        const compKey = scopedId(comp.id, ctx.scopePath);
        const optimisticApproval = optimisticApprovals[compKey];
        const status = serverStatus !== "pending" ? serverStatus
          : surface.state === "dismissed" ? (surface.declined ? "declined" : "dismissed") : optimisticApproval?.decision ?? serverStatus;
        const isOptimisticPending = serverStatus === "pending" && Boolean(optimisticApproval);
        const risk = typeof comp.risk === "string" ? comp.risk : "";
        const approveLabel = comp.approveLabel !== undefined ? resolveDynamicString(comp.approveLabel, dataModel, ctx) : "Approve";
        const rejectLabel = comp.rejectLabel !== undefined ? resolveDynamicString(comp.rejectLabel, dataModel, ctx) : "Reject";
        const riskTone = risk === "high" ? "negative" : risk === "medium" ? "warning" : "positive";
        const child = typeof comp.child === "string" ? byId.get(comp.child) : undefined;
        const details = <>
          {summary && <p className="a2ui-text decision-summary">{summary}</p>}
          {status === "pending" && child?.component === "Column" && Array.isArray(child.children) ? (
            <div data-page-group="">
              {child.children.map((id, i) => <div key={i} className="decision-item">{renderNode(String(id), ctx, depth + 2)}</div>)}
            </div>
          ) : typeof comp.child === "string" && renderNode(comp.child, ctx, depth + 1)}
        </>;
        const handleDecision = async (decision: "approved" | "rejected", actionObj: any) => {
          if (readOnly || busyId !== null) return;
          setOptimisticApprovals((prev) => ({ ...prev, [compKey]: { decision, syncing: true } }));
          const ok = await triggerAction(
            { ...comp, id: `${comp.id}:${decision === "approved" ? "approve" : "reject"}` },
            actionObj,
            ctx,
          );
          if (ok) {
            setOptimisticApprovals((prev) => (prev[compKey] ? { ...prev, [compKey]: { decision, syncing: false } } : prev));
          } else {
            setOptimisticApprovals((prev) => {
              if (!(compKey in prev)) return prev;
              const next = { ...prev };
              delete next[compKey];
              return next;
            });
          }
        };
        return (
          <div
            className={`a2ui-botkins-card a2ui-approval-card status-${status}${status === "pending" ? " decision-sheet" : ""}${isOptimisticPending ? " is-optimistic" : ""}`}
            style={weightStyle}
            aria-label={a11yLabel || title}
          >
            {status === "pending" && decisionContext("Approval")}
            <div className="a2ui-botkins-card-head">
              <span className="a2ui-botkins-card-title" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <ShieldAlert size={15} aria-hidden="true" />
                {title}
              </span>
              <div className="a2ui-row" style={{ gap: 6 }}>
                {risk && <span className={`a2ui-badge tone-${riskTone}`}>{risk} risk</span>}
                <span className={`a2ui-badge tone-${status === "approved" ? "positive" : status === "rejected" ? "negative" : "accent"}`}>
                  {optimisticApproval?.syncing ? `${status}…` : status}
                </span>
              </div>
            </div>
            {status === "pending" && (summary || child) ? <DecisionPages label={title}>{details}</DecisionPages> : details}
            {status === "pending" && (Boolean(comp.approveAction) || Boolean(comp.rejectAction)) && (
              <div className="decision-actions">
                {Boolean(comp.rejectAction) && (
                  <button
                    type="button"
                    className="a2ui-btn default"
                    disabled={readOnly || busyId !== null}
                    onClick={() => void handleDecision("rejected", comp.rejectAction)}
                  >
                    {rejectLabel}
                  </button>
                )}
                {Boolean(comp.approveAction) && (
                  <button
                    type="button"
                    className="a2ui-btn primary"
                    disabled={readOnly || busyId !== null}
                    onClick={() => void handleDecision("approved", comp.approveAction)}
                  >
                    {approveLabel}
                  </button>
                )}
              </div>
            )}
          </div>
        );
      }
      case "ScheduleStrip": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const heading = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const rawItems = resolveDynamicValue(comp.items, dataModel, ctx);
        const items = Array.isArray(rawItems) ? rawItems.filter((it: any) => it && typeof it === "object") : [];
        const activePointer = boundPathOf(comp.activeId, ctx.scopePath);
        const boundActive = comp.activeId !== undefined ? resolveDynamicString(comp.activeId, dataModel, ctx) : "";
        const activeId = activePointer ? boundActive : (localSelections[compKey] ?? boundActive);
        return (
          <div className="a2ui-schedule-strip-wrap" style={weightStyle} aria-label={a11yLabel || heading || "Schedule"}>
            {heading && <div className="a2ui-section-head"><span className="a2ui-section-title">{heading}</span></div>}
            <div className="a2ui-schedule-strip" role="listbox" aria-label={heading || "Schedule items"}>
              {items.map((item: any, idx: number) => {
                const itemId = String(item.id ?? `slot-${idx}`);
                const time = resolveDynamicString(item.time, dataModel, ctx);
                const title = resolveDynamicString(item.title, dataModel, ctx);
                const duration = item.duration !== undefined ? resolveDynamicString(item.duration, dataModel, ctx) : "";
                const tag = item.tag !== undefined ? resolveDynamicString(item.tag, dataModel, ctx) : "";
                const itemTone = typeof item.tone === "string" ? item.tone : "neutral";
                const isActive = activeId === itemId;
                return (
                  <button
                    key={itemId}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    className={`a2ui-schedule-tile tone-${itemTone}${isActive ? " is-active" : ""}`}
                    onClick={() => {
                      if (activePointer) persistPointerPatch(activePointer, itemId);
                      else setLocalSelections((prev) => ({ ...prev, [compKey]: itemId }));
                      const baseAction = comp.action as any;
                      if (baseAction && !isNoopA2uiAction(baseAction)) {
                        const actionWithCtx = baseAction?.event
                          ? {
                              ...baseAction,
                              event: {
                                ...baseAction.event,
                                context: { ...(baseAction.event.context || {}), itemId, title, time },
                              },
                            }
                          : baseAction;
                        void triggerAction({ ...comp, id: `${comp.id}:${itemId}` }, actionWithCtx, ctx);
                      }
                    }}
                  >
                    <div className="a2ui-schedule-tile-top">
                      <span className="a2ui-schedule-time">{time}</span>
                      {duration && <span className="a2ui-schedule-dur">{duration}</span>}
                    </div>
                    <span className="a2ui-schedule-title">{title}</span>
                    {tag && <span className="a2ui-schedule-tag">{tag}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        );
      }
      case "Checklist": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const heading = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const showCount = comp.showCount !== undefined ? resolveDynamicBoolean(comp.showCount, dataModel, ctx) : true;
        const itemsPointer = boundPathOf(comp.items, ctx.scopePath);
        const rawItems = resolveDynamicValue(comp.items, dataModel, ctx);
        const items = Array.isArray(rawItems)
          ? rawItems
              .map((item: any, srcIdx: number) => ({ item, srcIdx }))
              .filter(({ item }) => item && typeof item === "object")
          : [];
        const isItemDone = (item: any, srcIdx: number) => {
          const itemId = String(item.id ?? srcIdx);
          const rawDone = item.done !== undefined ? item.done : item.checked;
          if (itemsPointer) return resolveDynamicBoolean(rawDone, dataModel, ctx);
          const localKey = `${compKey}:${itemId}`;
          return localKey in localCheckDone ? localCheckDone[localKey] : resolveDynamicBoolean(rawDone, dataModel, ctx);
        };
        const doneCount = items.filter(({ item, srcIdx }) => isItemDone(item, srcIdx)).length;
        return (
          <div className="a2ui-checklist" style={weightStyle} aria-label={a11yLabel || heading || "Checklist"}>
            {(heading || showCount) && (
              <div className="a2ui-section-head">
                <span className="a2ui-section-title">{heading || "Checklist"}</span>
                {showCount && (
                  <span className="a2ui-checklist-count" aria-live="polite">
                    {doneCount}/{items.length}
                  </span>
                )}
              </div>
            )}
            <div className="a2ui-checklist-items">
              {items.map(({ item, srcIdx }) => {
                const itemId = String(item.id ?? srcIdx);
                const label = resolveDynamicString(item.label, dataModel, ctx);
                const note = item.note !== undefined ? resolveDynamicString(item.note, dataModel, ctx) : "";
                const pill = item.pill !== undefined ? resolveDynamicString(item.pill, dataModel, ctx) : "";
                const pillTone = cardTagTone(item.pillTone);
                const done = isItemDone(item, srcIdx);
                const itemAction = item.action || item.pillAction || comp.action;
                const actionLabel = item.actionLabel !== undefined ? resolveDynamicString(item.actionLabel, dataModel, ctx) : "";
                const toggleItem = () => {
                  const next = !done;
                  const fieldName = "done" in item ? "done" : "checked" in item ? "checked" : "done";
                  if (itemsPointer) {
                    persistPointerPatch(`${itemsPointer}/${srcIdx}/${fieldName}`, next);
                  } else {
                    setLocalCheckDone((prev) => ({ ...prev, [`${compKey}:${itemId}`]: next }));
                  }
                };
                return (
                  <div key={itemId} className={`a2ui-checklist-row${done ? " is-checked" : ""}`}>
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={done}
                      className="a2ui-checklist-toggle"
                      disabled={readOnly}
                      onClick={toggleItem}
                    >
                      <span className="a2ui-checkbox-box" aria-hidden="true">
                        <svg viewBox="0 0 12 12" width="12" height="12" focusable="false">
                          <polyline points="2.2,6.2 4.8,8.8 9.8,3.4" />
                        </svg>
                      </span>
                      <span className="a2ui-checklist-body">
                        <span className="a2ui-checklist-label">{label}</span>
                        {note && <span className="a2ui-checklist-note">{note}</span>}
                      </span>
                    </button>
                    {pill && !actionLabel && <span className={`a2ui-badge tone-${pillTone}`}>{pill}</span>}
                    {actionLabel && itemAction && (
                      <button
                        type="button"
                        className="a2ui-pill-btn"
                        disabled={readOnly || busyId !== null}
                        onClick={() => {
                          const act = itemAction?.event
                            ? { ...itemAction, event: { ...itemAction.event, context: { ...(itemAction.event.context || {}), itemId, label, done } } }
                            : itemAction;
                          void triggerAction({ ...comp, id: `${comp.id}:${itemId}` }, act, ctx);
                        }}
                      >
                        {actionLabel}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      }
      case "ActionRow": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const title = resolveDynamicString(comp.title, dataModel, ctx);
        const subtitle = comp.subtitle !== undefined ? resolveDynamicString(comp.subtitle, dataModel, ctx) : "";
        const badge = comp.badge !== undefined ? resolveDynamicString(comp.badge, dataModel, ctx) : "";
        const badgeTone = cardTagTone(comp.badgeTone);
        const statusPointer = boundPathOf(comp.status, ctx.scopePath);
        const savedStatus = resolveDecisionStatus(surface, comp, dataModel, ctx);
        const status = statusPointer || savedStatus !== "pending" ? savedStatus : localRowStatus[compKey]?.status || savedStatus;
        const iconName = comp.icon !== undefined ? resolveDynamicString(comp.icon, dataModel, ctx) : "";
        const IconComp = lookupIcon(iconName);
        const rowActions = Array.isArray(comp.actions) ? comp.actions : [];
        const armedId = armedConfirm[compKey] || null;
        const armedEntry = armedId ? rowActions.find((a: any, ai: number) => String(a?.id ?? ai) === armedId) : null;
        const armedLabel = armedEntry
          ? (armedEntry.labelTemplate !== undefined
              ? interpolateA2uiTemplate(resolveDynamicString(armedEntry.labelTemplate, dataModel, ctx), dataModel, ctx)
              : resolveDynamicString(armedEntry.label, dataModel, ctx))
          : "";
        const armedConfig = armedEntry
          ? resolveActionConfirmConfig(
              {
                action: armedEntry.action,
                label: armedLabel,
                title,
                id: String(armedEntry.id ?? ""),
                tone: armedEntry.tone,
                confirm: armedEntry.confirm,
              },
              dataModel,
              ctx,
            )
          : null;

        const executeRowAction = async (act: any, ai: number, resolvedLbl: string) => {
          const actId = String(act?.id ?? ai);
          const nextStatus = typeof act.nextStatus === "string"
            ? act.nextStatus
            : typeof act.resolveStatus === "string"
              ? act.resolveStatus
              : act.action?.event?.name === "dismiss"
                ? "dismissed"
                : "confirmed";
          setArmedConfirm((prev) => {
            if (!(compKey in prev)) return prev;
            const n = { ...prev };
            delete n[compKey];
            return n;
          });
          // Following a reference is not a choice. Leave the other options available.
          if (act.action?.functionCall && !act.nextStatus && !act.resolveStatus) {
            await triggerAction({ ...comp, id: `${comp.id}:${actId}` }, act.action, ctx);
            return;
          }
          if (inChat && !preview && !readOnly && (!act.action || isNoopA2uiAction(act.action))) {
            const { path } = a2uiAnswerField(comp, "status", dataModel, ctx);
            if (await persistPointerPatches([{ path, value: nextStatus }])) ctx.onDeckStepComplete?.(nextStatus === "dismissed" ? "skipped" : "done");
            return;
          }
          if (statusPointer) persistPointerPatch(statusPointer, nextStatus);
          else setLocalRowStatus((prev) => ({ ...prev, [compKey]: { status: nextStatus, label: resolvedLbl } }));
          if (act.action && !isNoopA2uiAction(act.action)) {
            const ok = await triggerAction({ ...comp, id: `${comp.id}:${actId}` }, act.action, ctx);
            if (!ok) {
              if (statusPointer) persistPointerPatch(statusPointer, "pending");
              else setLocalRowStatus((prev) => ({ ...prev, [compKey]: { status: "pending" } }));
              return;
            }
          }
          if (ctx.onDeckStepComplete) {
            ctx.onDeckStepComplete(nextStatus === "dismissed" ? "skipped" : "done");
          }
        };

        return (
          <div className={`a2ui-action-row status-${status}`} style={weightStyle} aria-label={a11yLabel || title}>
            <div className="a2ui-action-row-main">
              {iconName && (
                <span className="a2ui-action-row-icon" aria-hidden="true">
                  {IconComp ? <IconComp size={15} /> : iconGlyph(iconName)}
                </span>
              )}
              <div className="a2ui-action-row-copy">
                <div className="a2ui-action-row-title-line">
                  <span className="a2ui-action-row-title">{title}</span>
                  {badge && <span className={`a2ui-badge tone-${badgeTone}`}>{badge}</span>}
                </div>
                {subtitle && <span className="a2ui-action-row-sub">{subtitle}</span>}
              </div>
              {status !== "pending" ? (
                <span className={`a2ui-badge tone-${status === "confirmed" ? "positive" : "neutral"}`}>
                  {status === "confirmed" ? "Confirmed" : "Dismissed"}
                </span>
              ) : !armedConfig ? (
                <div className="a2ui-action-row-btns">
                  {rowActions.map((act: any, ai: number) => {
                    const actId = String(act?.id ?? ai);
                    const rawLbl = act.labelTemplate !== undefined
                      ? interpolateA2uiTemplate(resolveDynamicString(act.labelTemplate, dataModel, ctx), dataModel, ctx)
                      : resolveDynamicString(act.label, dataModel, ctx);
                    const variant = typeof act.variant === "string" ? act.variant : ai === 0 ? "primary" : "default";
                    const actTone = typeof act.tone === "string" ? act.tone : "neutral";
                    const confirmCfg = resolveActionConfirmConfig(
                      { action: act.action, label: rawLbl, title, id: actId, tone: actTone, confirm: act.confirm },
                      dataModel,
                      ctx,
                    );
                    return (
                      <button
                        key={actId}
                        type="button"
                        className={`a2ui-btn ${variant} a2ui-btn-sm${actTone === "negative" ? " tone-negative" : ""}`}
                        disabled={readOnly || busyId !== null}
                        onClick={() => {
                          if (confirmCfg) {
                            setArmedConfirm((prev) => ({ ...prev, [compKey]: actId }));
                            return;
                          }
                          void executeRowAction(act, ai, rawLbl);
                        }}
                      >
                        {rawLbl || "Action"}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
            {status === "pending" && armedConfig && armedEntry && (
              <div className={`a2ui-confirm-bar tone-${armedConfig.tone}`} role="alertdialog" aria-label={armedConfig.prompt}>
                <span className="a2ui-confirm-prompt">{armedConfig.prompt}</span>
                <div className="a2ui-confirm-btns">
                  <button
                    type="button"
                    className="a2ui-btn default a2ui-btn-sm"
                    onClick={() =>
                      setArmedConfirm((prev) => {
                        const n = { ...prev };
                        delete n[compKey];
                        return n;
                      })
                    }
                  >
                    {armedConfig.cancelLabel}
                  </button>
                  <button
                    type="button"
                    className={`a2ui-btn primary a2ui-btn-sm tone-${armedConfig.tone}`}
                    disabled={readOnly || busyId !== null}
                    onClick={() => void executeRowAction(armedEntry, rowActions.indexOf(armedEntry), armedLabel)}
                  >
                    {armedConfig.confirmLabel}
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      }
      case "PipelineStepper": {
        const heading = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const subtitle = comp.subtitle !== undefined ? resolveDynamicString(comp.subtitle, dataModel, ctx) : "";
        const orientation = comp.orientation === "vertical" ? "vertical" : "horizontal";
        const rawSteps = resolveDynamicValue(comp.steps, dataModel, ctx);
        const steps = Array.isArray(rawSteps) ? rawSteps.filter((s: any) => s && typeof s === "object") : [];
        return (
          <div className={`a2ui-pipeline orientation-${orientation}`} style={weightStyle} aria-label={a11yLabel || heading || "Pipeline"}>
            {(heading || subtitle) && (
              <div className="a2ui-section-head">
                <span className="a2ui-section-title">{heading}</span>
                {subtitle && <span className="a2ui-text caption">{subtitle}</span>}
              </div>
            )}
            <ol className="a2ui-pipeline-rail">
              {steps.map((step: any, idx: number) => {
                const stepId = String(step.id ?? `step-${idx}`);
                const label = resolveDynamicString(step.label, dataModel, ctx);
                const sublabel = step.sublabel !== undefined ? resolveDynamicString(step.sublabel, dataModel, ctx) : "";
                const status = typeof step.status === "string" && ["idle", "running", "done", "failed"].includes(step.status) ? step.status : "idle";
                const progress = typeof step.progress === "number" && Number.isFinite(step.progress)
                  ? Math.max(0, Math.min(100, step.progress))
                  : null;
                return (
                  <li key={stepId} className={`a2ui-pipeline-step status-${status}`}>
                    <div className="a2ui-pipeline-node-row">
                      <span className="a2ui-pipeline-dot" aria-hidden="true">
                        {status === "done" ? <Check size={11} /> : status === "failed" ? <X size={11} /> : <span className="a2ui-pipeline-dot-core" />}
                      </span>
                      {idx < steps.length - 1 && <span className={`a2ui-pipeline-connector${status === "done" ? " is-done" : ""}`} aria-hidden="true" />}
                    </div>
                    <div className="a2ui-pipeline-copy">
                      <div className="a2ui-pipeline-label-row">
                        <span className="a2ui-pipeline-label">{label}</span>
                        {progress !== null && <span className="a2ui-pipeline-pct">{Math.round(progress)}%</span>}
                      </div>
                      {sublabel && <span className="a2ui-pipeline-sub">{sublabel}</span>}
                      {progress !== null && (
                        <div className="a2ui-pipeline-bar">
                          <div className="a2ui-pipeline-bar-fill" style={{ width: `${progress}%` }} />
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>
        );
      }
      case "TriageList": {
        const heading = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const itemsPointer = boundPathOf(comp.items, ctx.scopePath);
        const compKey = scopedId(comp.id, ctx.scopePath);
        const draftPrefix = typeof comp.draftPathPrefix === "string" ? comp.draftPathPrefix.replace(/\/$/, "") : "";
        const rawItems = resolveDynamicValue(comp.items, dataModel, ctx);
        const items = Array.isArray(rawItems)
          ? rawItems
              .map((item: any, srcIdx: number) => ({ item, srcIdx }))
              .filter(({ item }) => item && typeof item === "object")
          : [];
        return (
          <div className="a2ui-triage-list" style={weightStyle} aria-label={a11yLabel || heading || "Triage list"}>
            {heading && <div className="a2ui-section-head"><span className="a2ui-section-title">{heading}</span></div>}
            <div className="a2ui-triage-items">
              {items.map(({ item, srcIdx }) => {
                const itemId = String(item.id ?? `item-${srcIdx}`);
                const rowKey = `${compKey}:${itemId}`;
                const title = resolveDynamicString(item.title, dataModel, ctx);
                const subtitle = item.subtitle !== undefined ? resolveDynamicString(item.subtitle, dataModel, ctx) : "";
                const meta = item.meta !== undefined ? resolveDynamicString(item.meta, dataModel, ctx) : "";
                const badge = item.badge !== undefined ? resolveDynamicString(item.badge, dataModel, ctx) : "";
                const badgeTone = cardTagTone(item.badgeTone);
                const avatarTone = typeof item.avatarTone === "string" ? item.avatarTone : "accent";
                const rawAvatar = item.avatar !== undefined ? resolveDynamicString(item.avatar, dataModel, ctx) : "";
                const initials = item.initials !== undefined
                  ? resolveDynamicString(item.initials, dataModel, ctx)
                  : rawAvatar || title.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase() || "").join("") || "•";
                const boundStatus = item.status !== undefined ? resolveDynamicString(item.status, dataModel, ctx) : "";
                const boundResolvedLabel = item.resolvedLabel !== undefined ? resolveDynamicString(item.resolvedLabel, dataModel, ctx) : "";
                const localSt = localRowStatus[rowKey];
                const resolvedStatus = itemsPointer ? boundStatus : (localSt?.status || boundStatus);
                const isResolved = Boolean(resolvedStatus && resolvedStatus !== "open" && resolvedStatus !== "pending");
                const resolvedLabel = (itemsPointer ? boundResolvedLabel : localSt?.label) || boundResolvedLabel || resolvedStatus;
                const resolvedTone = (itemsPointer ? item.resolvedTone : localSt?.tone) || item.resolvedTone || "positive";
                const rowActions = Array.isArray(item.actions) ? item.actions : [];
                const replyObj = item.reply && typeof item.reply === "object" ? item.reply : null;
                const draftPointer =
                  boundPathOf(item.draft, ctx.scopePath) ||
                  (replyObj ? boundPathOf(replyObj.draft, ctx.scopePath) : null) ||
                  (draftPrefix ? `${draftPrefix}/${itemId}` : itemsPointer ? `${itemsPointer}/${srcIdx}/draft` : null);
                const boundDraftValue = draftPointer
                  ? resolveDynamicString(
                      item.draft !== undefined && typeof item.draft === "object"
                        ? item.draft
                        : replyObj?.draft !== undefined && typeof replyObj.draft === "object"
                          ? replyObj.draft
                          : { "@path": draftPointer },
                      dataModel,
                      ctx,
                    )
                  : resolveDynamicString(item.draft ?? replyObj?.draft, dataModel, ctx);
                const draftValue = rowKey in localDrafts ? localDrafts[rowKey] : boundDraftValue;
                const replyOpen = Boolean(openReplyRows[rowKey]);
                const armedActId = armedConfirm[rowKey] || null;
                const armedAct = armedActId ? rowActions.find((a: any, ai: number) => String(a?.id ?? ai) === armedActId) : null;
                const armedActLabel = armedAct
                  ? (armedAct.labelTemplate !== undefined
                      ? interpolateA2uiTemplate(resolveDynamicString(armedAct.labelTemplate, dataModel, ctx), dataModel, ctx)
                      : resolveDynamicString(armedAct.label, dataModel, ctx))
                  : "";
                const armedCfg = armedAct
                  ? resolveActionConfirmConfig(
                      { action: armedAct.action, label: armedActLabel, title, id: String(armedAct.id ?? ""), tone: armedAct.tone, confirm: armedAct.confirm },
                      dataModel,
                      ctx,
                    )
                  : null;

                const resolveItem = async (statusVal: string, badgeLbl: string, badgeT: string, actObj?: any, actSuffix?: string, draftOverride?: string) => {
                  const finalDraft = draftOverride !== undefined ? draftOverride : draftValue;
                  setArmedConfirm((prev) => {
                    if (!(rowKey in prev)) return prev;
                    const n = { ...prev };
                    delete n[rowKey];
                    return n;
                  });
                  setOpenReplyRows((prev) => (prev[rowKey] ? { ...prev, [rowKey]: false } : prev));
                  setLocalDrafts((prev) => {
                    if (!(rowKey in prev)) return prev;
                    const n = { ...prev };
                    delete n[rowKey];
                    return n;
                  });
                  const patches: Array<{ path: string; value: unknown }> = [];
                  if (draftOverride !== undefined && draftPointer) {
                    patches.push({ path: draftPointer, value: finalDraft });
                  }
                  if (itemsPointer) {
                    patches.push(
                      { path: `${itemsPointer}/${srcIdx}/status`, value: statusVal },
                      { path: `${itemsPointer}/${srcIdx}/resolvedLabel`, value: badgeLbl },
                    );
                  } else {
                    setLocalRowStatus((prev) => ({ ...prev, [rowKey]: { status: statusVal, label: badgeLbl, tone: badgeT } }));
                  }
                  if (patches.length) persistPointerPatches(patches);
                  if (actObj && !isNoopA2uiAction(actObj)) {
                    const mergedAct = actObj?.event
                      ? { ...actObj, event: { ...actObj.event, context: { ...(actObj.event.context || {}), itemId, title, draft: finalDraft } } }
                      : actObj;
                    await triggerAction({ ...comp, id: `${rowKey}:${actSuffix || statusVal}` }, mergedAct, ctx);
                  }
                };

                return (
                  <div key={itemId} className={`a2ui-triage-row${isResolved ? " is-resolved" : ""}`}>
                    <div className="a2ui-triage-main">
                      <span className={`a2ui-triage-avatar tone-${avatarTone}`} aria-hidden="true">
                        {initials.slice(0, 2)}
                      </span>
                      <div className="a2ui-triage-copy">
                        <div className="a2ui-triage-head">
                          <span className="a2ui-triage-title">{title}</span>
                          <div className="a2ui-triage-meta-group">
                            {badge && <span className={`a2ui-badge tone-${badgeTone}`}>{badge}</span>}
                            {meta && <span className="a2ui-triage-meta">{meta}</span>}
                          </div>
                        </div>
                        {subtitle && <p className="a2ui-triage-sub">{subtitle}</p>}
                      </div>
                    </div>

                    {isResolved ? (
                      <div className="a2ui-triage-resolved">
                        <span className={`a2ui-badge tone-${resolvedTone}`}>{resolvedLabel}</span>
                      </div>
                    ) : armedCfg && armedAct ? (
                      <div className={`a2ui-confirm-bar tone-${armedCfg.tone}`} role="alertdialog" aria-label={armedCfg.prompt}>
                        <span className="a2ui-confirm-prompt">{armedCfg.prompt}</span>
                        <div className="a2ui-confirm-btns">
                          <button
                            type="button"
                            className="a2ui-btn default a2ui-btn-sm"
                            onClick={() =>
                              setArmedConfirm((prev) => {
                                const n = { ...prev };
                                delete n[rowKey];
                                return n;
                              })
                            }
                          >
                            {armedCfg.cancelLabel}
                          </button>
                          <button
                            type="button"
                            className={`a2ui-btn primary a2ui-btn-sm tone-${armedCfg.tone}`}
                            disabled={readOnly || busyId !== null}
                            onClick={() => {
                              const nextLbl = armedAct.resolvedLabel
                                ? resolveDynamicString(armedAct.resolvedLabel, dataModel, ctx)
                                : armedActLabel || "Done";
                              const nextSt =
                                typeof armedAct.nextStatus === "string"
                                  ? armedAct.nextStatus
                                  : typeof armedAct.resolveStatus === "string"
                                    ? armedAct.resolveStatus
                                    : String(armedAct.id || "resolved");
                              void resolveItem(nextSt, nextLbl, armedAct.resolvedTone || armedAct.tone || "positive", armedAct.action, String(armedAct.id || "confirm"));
                            }}
                          >
                            {armedCfg.confirmLabel}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="a2ui-triage-actions">
                        {rowActions.map((act: any, ai: number) => {
                          const actId = String(act?.id ?? ai);
                          const lbl = act.labelTemplate !== undefined
                            ? interpolateA2uiTemplate(resolveDynamicString(act.labelTemplate, dataModel, ctx), dataModel, ctx)
                            : resolveDynamicString(act.label, dataModel, ctx);
                          const actTone = typeof act.tone === "string" ? act.tone : "neutral";
                          const isReply = act.kind === "reply" || actId === "reply";
                          const confirmCfg = !isReply
                            ? resolveActionConfirmConfig(
                                { action: act.action, label: lbl, title, id: actId, tone: actTone, confirm: act.confirm },
                                dataModel,
                                ctx,
                              )
                            : null;
                          return (
                            <button
                              key={actId}
                              type="button"
                              className={`a2ui-pill-btn${actTone !== "neutral" ? ` tone-${actTone}` : ""}${isReply && replyOpen ? " is-active" : ""}`}
                              disabled={readOnly || busyId !== null}
                              onClick={() => {
                                if (isReply) {
                                  setOpenReplyRows((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }));
                                  return;
                                }
                                if (confirmCfg) {
                                  setArmedConfirm((prev) => ({ ...prev, [rowKey]: actId }));
                                  return;
                                }
                                const nextLbl = act.resolvedLabel
                                  ? resolveDynamicString(act.resolvedLabel, dataModel, ctx)
                                  : lbl || "Done";
                                const nextSt =
                                  typeof act.nextStatus === "string"
                                    ? act.nextStatus
                                    : typeof act.resolveStatus === "string"
                                      ? act.resolveStatus
                                      : actId;
                                void resolveItem(nextSt, nextLbl, act.resolvedTone || "positive", act.action, actId);
                              }}
                            >
                              {lbl}
                            </button>
                          );
                        })}
                        {(item.replyAction || item.reply) && !rowActions.some((a: any) => a?.kind === "reply" || a?.id === "reply") && (
                          <button
                            type="button"
                            className={`a2ui-pill-btn${replyOpen ? " is-active" : ""}`}
                            disabled={readOnly || busyId !== null}
                            onClick={() => setOpenReplyRows((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }))}
                          >
                            Reply
                          </button>
                        )}
                      </div>
                    )}

                    {!isResolved && replyOpen && (
                      <div className="a2ui-triage-drawer">
                        <textarea
                          className="a2ui-input"
                          rows={2}
                          value={draftValue}
                          placeholder={item.replyPlaceholder ? resolveDynamicString(item.replyPlaceholder, dataModel, ctx) : replyObj?.placeholder ? resolveDynamicString(replyObj.placeholder, dataModel, ctx) : "Write a quick reply…"}
                          disabled={readOnly}
                          onChange={(e) => {
                            const nextText = e.target.value;
                            setLocalDrafts((prev) => ({ ...prev, [rowKey]: nextText }));
                          }}
                          onBlur={() => {
                            if (rowKey in localDrafts && draftPointer) {
                              const committed = localDrafts[rowKey];
                              persistPointerPatch(draftPointer, committed);
                              setLocalDrafts((prev) => {
                                if (!(rowKey in prev)) return prev;
                                const n = { ...prev };
                                delete n[rowKey];
                                return n;
                              });
                            }
                          }}
                        />
                        <div className="a2ui-triage-drawer-btns">
                          <button
                            type="button"
                            className="a2ui-btn default a2ui-btn-sm"
                            onClick={() => {
                              setLocalDrafts((prev) => {
                                if (!(rowKey in prev)) return prev;
                                const n = { ...prev };
                                delete n[rowKey];
                                return n;
                              });
                              setOpenReplyRows((prev) => ({ ...prev, [rowKey]: false }));
                            }}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="a2ui-btn primary a2ui-btn-sm"
                            disabled={readOnly || busyId !== null || !draftValue.trim()}
                            onClick={() => {
                              const replyAct = item.replyAction || replyObj?.sendAction || rowActions.find((a: any) => a?.kind === "reply" || a?.id === "reply")?.action;
                              const sendLbl = item.replyActionLabel ? resolveDynamicString(item.replyActionLabel, dataModel, ctx) : replyObj?.sendLabel ? resolveDynamicString(replyObj.sendLabel, dataModel, ctx) : "Replied";
                              void resolveItem("replied", sendLbl, "positive", replyAct, "reply", draftValue);
                            }}
                          >
                            {item.replyActionLabel ? resolveDynamicString(item.replyActionLabel, dataModel, ctx) : replyObj?.sendLabel ? resolveDynamicString(replyObj.sendLabel, dataModel, ctx) : "Send"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      }
      case "ControlGrid": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const heading = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const columns = typeof comp.columns === "number" ? comp.columns : 2;
        const tilesPointer = boundPathOf(comp.tiles, ctx.scopePath);
        const rawTiles = resolveDynamicValue(comp.tiles, dataModel, ctx);
        const tiles = Array.isArray(rawTiles)
          ? rawTiles
              .map((tile: any, srcIdx: number) => ({ tile, srcIdx }))
              .filter(({ tile }) => tile && typeof tile === "object")
          : [];
        const rawScenes = comp.scenes !== undefined ? resolveDynamicValue(comp.scenes, dataModel, ctx) : null;
        const scenes = Array.isArray(rawScenes) ? rawScenes.filter((s: any) => s && typeof s === "object") : [];
        const scenePointer = boundPathOf(comp.activeScene, ctx.scopePath);
        const activeScene = scenePointer
          ? resolveDynamicString(comp.activeScene, dataModel, ctx)
          : (localSelections[`${compKey}:scene`] ?? (comp.activeScene !== undefined ? resolveDynamicString(comp.activeScene, dataModel, ctx) : ""));

        return (
          <div className="a2ui-control-grid-wrap" style={weightStyle} aria-label={a11yLabel || heading || "Controls"}>
            {heading && <div className="a2ui-section-head"><span className="a2ui-section-title">{heading}</span></div>}
            {scenes.length > 0 && (
              <div className="a2ui-scene-pills" role="group" aria-label="Scenes">
                {scenes.map((sc: any, si: number) => {
                  const scId = String(sc.id ?? `scene-${si}`);
                  const scLabel = resolveDynamicString(sc.label, dataModel, ctx);
                  const isActive = activeScene ? activeScene === scId : Boolean(sc.active);
                  return (
                    <button
                      key={scId}
                      type="button"
                      className={`a2ui-scene-pill${isActive ? " is-active" : ""}`}
                      aria-pressed={isActive}
                      disabled={readOnly}
                      onClick={() => {
                        if (scenePointer) persistPointerPatch(scenePointer, scId);
                        else setLocalSelections((prev) => ({ ...prev, [`${compKey}:scene`]: scId }));
                        if (sc.action && !isNoopA2uiAction(sc.action)) {
                          void triggerAction({ ...comp, id: `${comp.id}:scene:${scId}` }, sc.action, ctx);
                        }
                      }}
                    >
                      {scLabel}
                    </button>
                  );
                })}
              </div>
            )}
            <div className={`a2ui-control-grid cols-${columns}`}>
              {tiles.map(({ tile, srcIdx }) => {
                const tileId = String(tile.id ?? `tile-${srcIdx}`);
                const tileKey = `${compKey}:${tileId}`;
                const kind = typeof tile.kind === "string" ? tile.kind : "toggle";
                const label = resolveDynamicString(tile.label, dataModel, ctx);
                const subtitle = tile.subtitle !== undefined ? resolveDynamicString(tile.subtitle, dataModel, ctx) : "";
                const unit = tile.unit !== undefined ? resolveDynamicString(tile.unit, dataModel, ctx) : "";
                const tileTone = typeof tile.tone === "string" ? tile.tone : "accent";
                const iconName = tile.icon !== undefined ? resolveDynamicString(tile.icon, dataModel, ctx) : "";
                const TileIcon = lookupIcon(iconName);
                const valuePointer = boundPathOf(tile.value, ctx.scopePath) || (tilesPointer ? `${tilesPointer}/${srcIdx}/value` : null);
                const rawVal = tileKey in localTileValues
                  ? localTileValues[tileKey]
                  : resolveDynamicValue(tile.value, dataModel, ctx);

                const commitTileValue = (nextVal: unknown, immediateAction = true) => {
                  setLocalTileValues((prev) => {
                    if (!(tileKey in prev)) return prev;
                    const n = { ...prev };
                    delete n[tileKey];
                    return n;
                  });
                  if (valuePointer) persistPointerPatch(valuePointer, nextVal);
                  else setLocalTileValues((prev) => ({ ...prev, [tileKey]: nextVal }));
                  if (immediateAction && tile.action && !isNoopA2uiAction(tile.action)) {
                    const act = tile.action?.event
                      ? { ...tile.action, event: { ...tile.action.event, context: { ...(tile.action.event.context || {}), tileId, value: nextVal } } }
                      : tile.action;
                    void triggerAction({ ...comp, id: `${comp.id}:${tileId}` }, act, ctx);
                  }
                };

                if (kind === "toggle" || kind === "confirmToggle") {
                  const isOn = Boolean(rawVal);
                  const onLabel = tile.onLabel !== undefined ? resolveDynamicString(tile.onLabel, dataModel, ctx) : "On";
                  const offLabel = tile.offLabel !== undefined ? resolveDynamicString(tile.offLabel, dataModel, ctx) : "Off";
                  const isLockLike = /lock|unlock|door|alarm|security|disarm/i.test(`${tileId} ${label} ${tile.action?.event?.name || ""}`);
                  const nextStateLabel = isOn ? offLabel : onLabel;
                  const confirmCfg = kind === "confirmToggle" || tile.confirm || isLockLike
                    ? resolveActionConfirmConfig(
                        {
                          action: tile.action,
                          label: nextStateLabel,
                          title: label,
                          id: tileId,
                          tone: tileTone === "negative" ? "negative" : "warning",
                          confirm: tile.confirm || {
                            prompt: isOn ? `Confirm changing ${label} to ${offLabel}?` : `Confirm changing ${label} to ${onLabel}?`,
                            confirmLabel: nextStateLabel,
                            tone: tileTone === "negative" ? "negative" : "warning",
                          },
                        },
                        dataModel,
                        ctx,
                      )
                    : null;
                  const isArmed = armedConfirm[tileKey] === "toggle";
                  return (
                    <div key={tileId} className={`a2ui-control-tile kind-${kind} tone-${tileTone}${isOn ? " is-on" : ""}`}>
                      <div className="a2ui-control-tile-head">
                        <span className="a2ui-control-tile-icon" aria-hidden="true">
                          {TileIcon ? <TileIcon size={16} /> : isLockLike ? (isOn ? <Lock size={16} /> : <LockOpen size={16} />) : null}
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={isOn}
                          aria-label={label}
                          className={`a2ui-switch${isOn ? " is-on" : ""}`}
                          disabled={readOnly}
                          onClick={() => {
                            if (confirmCfg) {
                              setArmedConfirm((prev) => ({ ...prev, [tileKey]: "toggle" }));
                              return;
                            }
                            commitTileValue(!isOn);
                          }}
                        >
                          <span className="a2ui-switch-thumb" />
                        </button>
                      </div>
                      <span className="a2ui-control-tile-label">{label}</span>
                      <span className="a2ui-control-tile-meta">{subtitle || (isOn ? onLabel : offLabel)}</span>
                      {isArmed && confirmCfg && (
                        <div className={`a2ui-tile-confirm tone-${confirmCfg.tone}`} role="alertdialog" aria-label={confirmCfg.prompt}>
                          <span className="a2ui-confirm-prompt">{confirmCfg.prompt}</span>
                          <div className="a2ui-confirm-btns">
                            <button
                              type="button"
                              className="a2ui-btn default a2ui-btn-xs"
                              onClick={() =>
                                setArmedConfirm((prev) => {
                                  const n = { ...prev };
                                  delete n[tileKey];
                                  return n;
                                })
                              }
                            >
                              {confirmCfg.cancelLabel}
                            </button>
                            <button
                              type="button"
                              className={`a2ui-btn primary a2ui-btn-xs tone-${confirmCfg.tone}`}
                              disabled={readOnly}
                              onClick={() => {
                                setArmedConfirm((prev) => {
                                  const n = { ...prev };
                                  delete n[tileKey];
                                  return n;
                                });
                                commitTileValue(!isOn);
                              }}
                            >
                              {confirmCfg.confirmLabel}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                }

                if (kind === "slider") {
                  const min = typeof tile.min === "number" ? tile.min : 0;
                  const max = typeof tile.max === "number" ? tile.max : 100;
                  const step = typeof tile.step === "number" && tile.step > 0 ? tile.step : 1;
                  const numVal = typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : Number(rawVal) || min;
                  const pct = max > min ? Math.max(0, Math.min(100, ((numVal - min) / (max - min)) * 100)) : 0;
                  return (
                    <div key={tileId} className={`a2ui-control-tile kind-slider tone-${tileTone}${numVal > min ? " is-on" : ""}`}>
                      <div className="a2ui-control-tile-head">
                        <span className="a2ui-control-tile-label">{label}</span>
                        <span className="a2ui-control-tile-readout">
                          {numVal}
                          {unit}
                        </span>
                      </div>
                      {subtitle && <span className="a2ui-control-tile-meta">{subtitle}</span>}
                      <input
                        type="range"
                        className="a2ui-tile-slider"
                        min={min}
                        max={max}
                        step={step}
                        value={numVal}
                        disabled={readOnly}
                        aria-label={label}
                        style={{ ["--slider-pct" as any]: `${pct}%` }}
                        onChange={(e) => {
                          const next = Number(e.target.value);
                          setLocalTileValues((prev) => ({ ...prev, [tileKey]: next }));
                          if (valuePointer) updatePointer(valuePointer, next);
                          const existing = sliderTimersRef.current.get(tileKey);
                          if (existing) clearTimeout(existing.timer);
                          const flush = () => {
                            sliderTimersRef.current.delete(tileKey);
                            commitTileValue(next, true);
                          };
                          const timer = setTimeout(flush, 250);
                          sliderTimersRef.current.set(tileKey, { timer, flush });
                        }}
                      />
                    </div>
                  );
                }

                if (kind === "stepper") {
                  const min = typeof tile.min === "number" ? tile.min : 0;
                  const max = typeof tile.max === "number" ? tile.max : 100;
                  const step = typeof tile.step === "number" && tile.step > 0 ? tile.step : 1;
                  const numVal = typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : Number(rawVal) || min;
                  const clamp = (n: number) => Math.max(min, Math.min(max, Math.round(n * 100) / 100));
                  return (
                    <div key={tileId} className={`a2ui-control-tile kind-stepper tone-${tileTone} is-on`}>
                      <div className="a2ui-control-tile-head">
                        <span className="a2ui-control-tile-label">{label}</span>
                        {TileIcon && <TileIcon size={15} aria-hidden="true" />}
                      </div>
                      {subtitle && <span className="a2ui-control-tile-meta">{subtitle}</span>}
                      <div className="a2ui-stepper-controls">
                        <button
                          type="button"
                          className="a2ui-stepper-btn"
                          aria-label={`Decrease ${label}`}
                          disabled={readOnly || numVal <= min}
                          onClick={() => commitTileValue(clamp(numVal - step))}
                        >
                          <Minus size={14} />
                        </button>
                        <span className="a2ui-stepper-value">
                          {numVal}
                          {unit}
                        </span>
                        <button
                          type="button"
                          className="a2ui-stepper-btn"
                          aria-label={`Increase ${label}`}
                          disabled={readOnly || numVal >= max}
                          onClick={() => commitTileValue(clamp(numVal + step))}
                        >
                          <Plus size={14} />
                        </button>
                      </div>
                    </div>
                  );
                }

                if (kind === "counter") {
                  const step = typeof tile.step === "number" && tile.step > 0 ? tile.step : 1;
                  const target = typeof tile.target === "number" && tile.target > 0
                    ? tile.target
                    : typeof tile.goal === "number" && tile.goal > 0
                      ? tile.goal
                      : typeof tile.max === "number" && tile.max > 0
                        ? tile.max
                        : null;
                  const cleanUnit = unit.trim();
                  const numVal = typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : Number(rawVal) || 0;
                  const incLabel = tile.incrementLabel !== undefined
                    ? resolveDynamicString(tile.incrementLabel, dataModel, ctx)
                    : `+${step}${cleanUnit ? ` ${cleanUnit}` : ""}`;
                  const pct = target ? Math.max(0, Math.min(100, (numVal / target) * 100)) : 0;
                  return (
                    <div key={tileId} className={`a2ui-control-tile kind-counter tone-${tileTone}${target && numVal >= target ? " is-complete" : ""}`}>
                      <div className="a2ui-control-tile-head">
                        <span className="a2ui-control-tile-label">{label}</span>
                        <span className="a2ui-control-tile-readout">
                          {numVal}
                          {target ? `/${target}` : ""}
                          {cleanUnit ? ` ${cleanUnit}` : ""}
                        </span>
                      </div>
                      {subtitle && <span className="a2ui-control-tile-meta">{subtitle}</span>}
                      {target && (
                        <div className="a2ui-progress-track">
                          <div className="a2ui-progress-fill" style={{ width: `${pct}%` }} />
                        </div>
                      )}
                      <button
                        type="button"
                        className="a2ui-pill-btn tone-accent"
                        disabled={readOnly}
                        onClick={() => commitTileValue(Math.round((numVal + step) * 100) / 100)}
                      >
                        {incLabel}
                      </button>
                    </div>
                  );
                }

                // scene tile
                const isActive = Boolean(rawVal) || (activeScene !== "" && activeScene === tileId);
                return (
                  <button
                    key={tileId}
                    type="button"
                    aria-pressed={isActive}
                    className={`a2ui-control-tile kind-scene tone-${tileTone}${isActive ? " is-on" : ""}`}
                    disabled={readOnly}
                    onClick={() => {
                      if (scenePointer) persistPointerPatch(scenePointer, tileId);
                      commitTileValue(!isActive);
                    }}
                  >
                    {TileIcon && <TileIcon size={16} aria-hidden="true" />}
                    <span className="a2ui-control-tile-label">{label}</span>
                    {subtitle && <span className="a2ui-control-tile-meta">{subtitle}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        );
      }
      case "CompareCards": {
        const heading = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const rawOptions = resolveDynamicValue(comp.options, dataModel, ctx);
        const options = Array.isArray(rawOptions) ? rawOptions.filter((o: any) => o && typeof o === "object") : [];
        const { path: selectedPointer, value } = a2uiAnswerField(comp, "selected", dataModel, ctx);
        const labelPointer = typeof comp.labelPath === "string" && comp.labelPath.startsWith("/") ? comp.labelPath : null;
        const selected = resolveDynamicString(value, dataModel, ctx);
        const colClass = options.length >= 3 ? "cols-3" : "cols-2";
        return (
          <div className="a2ui-compare-wrap" style={weightStyle} aria-label={a11yLabel || heading || "Compare options"}>
            {heading && <div className="a2ui-section-head"><span className="a2ui-section-title">{heading}</span></div>}
            <div className={`a2ui-compare-grid ${colClass}`} role="radiogroup" aria-label={heading || "Options"}>
              {options.map((opt: any, idx: number) => {
                const optId = String(opt.id ?? `opt-${idx}`);
                const optVal = typeof opt.value === "string" ? opt.value : optId;
                const title = resolveDynamicString(opt.title, dataModel, ctx);
                const price = opt.price !== undefined ? resolveDynamicString(opt.price, dataModel, ctx) : "";
                const tag = opt.tag !== undefined ? resolveDynamicString(opt.tag, dataModel, ctx) : "";
                const tagTone = cardTagTone(opt.tagTone);
                const note = opt.note !== undefined ? resolveDynamicString(opt.note, dataModel, ctx) : "";
                const specs = Array.isArray(opt.specs)
                  ? opt.specs.map((s: any) => resolveDynamicString(s, dataModel, ctx)).filter(Boolean)
                  : [];
                const isSelected = selected !== "" && (selected === optVal || selected === optId);
                return (
                  <button
                    key={optId}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    className={`a2ui-compare-card${isSelected ? " is-selected" : ""}`}
                    disabled={readOnly}
                    onClick={() => {
                      const patches = [{ path: selectedPointer, value: optVal }];
                      if (labelPointer) patches.push({ path: labelPointer, value: title });
                      void persistPointerPatches(patches);
                      const baseAction = comp.action as any;
                      if (baseAction && !isNoopA2uiAction(baseAction)) {
                        const act = baseAction?.event
                          ? { ...baseAction, event: { ...baseAction.event, context: { ...(baseAction.event.context || {}), id: optId, value: optVal, title } } }
                          : baseAction;
                        void triggerAction({ ...comp, id: `${comp.id}:${optId}` }, act, ctx);
                      }
                    }}
                  >
                    <div className="a2ui-compare-card-top">
                      {tag ? <span className={`a2ui-badge tone-${tagTone}`}>{tag}</span> : <span />}
                      <span className="a2ui-compare-check" aria-hidden="true">
                        {isSelected && <Check size={12} />}
                      </span>
                    </div>
                    <strong className="a2ui-compare-title">{title}</strong>
                    {price && <span className="a2ui-compare-price">{price}</span>}
                    {specs.length > 0 && (
                      <ul className="a2ui-compare-specs">
                        {specs.map((sp: string, si: number) => (
                          <li key={si}>{sp}</li>
                        ))}
                      </ul>
                    )}
                    {note && <span className="a2ui-compare-note">{note}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        );
      }
      case "SlotGrid": {
        const heading = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const rawDays = resolveDynamicValue(comp.days, dataModel, ctx);
        const days = Array.isArray(rawDays) ? rawDays.filter((d: any) => d && typeof d === "object") : [];
        const { path: selectedPointer, value } = a2uiAnswerField(comp, "selected", dataModel, ctx);
        const labelPointer = typeof comp.labelPath === "string" && comp.labelPath.startsWith("/") ? comp.labelPath : null;
        const selected = resolveDynamicString(value, dataModel, ctx);
        return (
          <div className="a2ui-slot-grid" style={weightStyle} aria-label={a11yLabel || heading || "Available time slots"}>
            {heading && <div className="a2ui-section-head"><span className="a2ui-section-title">{heading}</span></div>}
            <div className="a2ui-slot-days">
              {days.map((day: any, di: number) => {
                const dayLabel = resolveDynamicString(day.label, dataModel, ctx);
                const slots = Array.isArray(day.slots) ? day.slots.filter((s: any) => s && typeof s === "object") : [];
                return (
                  <div key={`${dayLabel}-${di}`} className="a2ui-slot-day">
                    <span className="a2ui-slot-day-label">{dayLabel}</span>
                    <div className="a2ui-slot-chips" role="radiogroup" aria-label={dayLabel}>
                      {slots.map((slot: any, si: number) => {
                        const slotId = String(slot.id ?? `${di}-${si}`);
                        const slotVal = typeof slot.value === "string" ? slot.value : slotId;
                        const slotLabel = resolveDynamicString(slot.label, dataModel, ctx);
                        const isSelected = selected !== "" && (selected === slotVal || selected === slotId);
                        const isDisabled = Boolean(slot.disabled) || readOnly;
                        return (
                          <button
                            key={slotId}
                            type="button"
                            role="radio"
                            aria-checked={isSelected}
                            className={`a2ui-slot-chip${isSelected ? " is-selected" : ""}`}
                            disabled={isDisabled}
                            onClick={() => {
                              const patches = [{ path: selectedPointer, value: slotVal }];
                              if (labelPointer) patches.push({ path: labelPointer, value: `${dayLabel} ${slotLabel}`.trim() });
                              void persistPointerPatches(patches);
                              const baseAction = comp.action as any;
                              if (baseAction && !isNoopA2uiAction(baseAction)) {
                                const act = baseAction?.event
                                  ? { ...baseAction, event: { ...baseAction.event, context: { ...(baseAction.event.context || {}), id: slotId, value: slotVal, label: slotLabel, day: dayLabel } } }
                                  : baseAction;
                                void triggerAction({ ...comp, id: `${comp.id}:${slotId}` }, act, ctx);
                              }
                            }}
                          >
                            {slotLabel}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      }
      case "CardDeck": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const heading = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const deckSubtitle = comp.subtitle !== undefined ? resolveDynamicString(comp.subtitle, dataModel, ctx) : "";
        const steps = Array.isArray(comp.steps)
          ? (comp.steps as Array<Record<string, unknown>>).filter((s) => s && typeof s === "object")
          : [];
        if (steps.length === 0) return null;

        const activeIndexPointer = boundPathOf(comp.activeIndex, ctx.scopePath);
        const completedPointer =
          typeof comp.completedPath === "string" && comp.completedPath.startsWith("/") ? comp.completedPath : null;
        const completedVal = completedPointer ? getDataAtPointer(dataModel, completedPointer, ctx.scopePath) : null;
        const autoAdvance =
          comp.autoAdvance !== undefined ? resolveDynamicBoolean(comp.autoAdvance, dataModel, ctx) : true;
        const deckAllowSkip =
          comp.allowSkip !== undefined ? resolveDynamicBoolean(comp.allowSkip, dataModel, ctx) : false;
        const skipLabel = comp.skipLabel !== undefined ? resolveDynamicString(comp.skipLabel, dataModel, ctx) : "Skip";
        const completeTitle =
          comp.completeTitle !== undefined ? resolveDynamicString(comp.completeTitle, dataModel, ctx) : "All done!";
        const completeSubtitle =
          comp.completeSubtitle !== undefined ? resolveDynamicString(comp.completeSubtitle, dataModel, ctx) : "";
        const completeActionLabel =
          comp.completeActionLabel !== undefined
            ? resolveDynamicString(comp.completeActionLabel, dataModel, ctx)
            : "Done";

        const getStepStatus = (step: Record<string, unknown>): string =>
          resolveDeckStepStatus(step, compKey, completedPointer, completedVal, dataModel, ctx);

        const statuses = steps.map((step) => getStepStatus(step));
        const resolvedCount = statuses.filter((st) => isCardDeckStepResolved(st)).length;
        const allDone = resolvedCount === steps.length;
        const rawActiveIndex = activeIndexPointer
          ? Math.trunc(resolveDynamicNumber(comp.activeIndex, dataModel, ctx))
          : compKey in localDeckIndex
            ? localDeckIndex[compKey]
            : comp.activeIndex !== undefined
              ? Math.trunc(resolveDynamicNumber(comp.activeIndex, dataModel, ctx))
              : 0;
        const activeIdx = Math.max(0, Math.min(steps.length - 1, Number.isFinite(rawActiveIndex) ? rawActiveIndex : 0));
        const showAllDone = allDone && !deckReviewMode[compKey];

        const goToStep = (nextIdx: number) => {
          const clamped = Math.max(0, Math.min(steps.length - 1, nextIdx));
          setDeckReviewMode((prev) => (allDone ? { ...prev, [compKey]: true } : prev));
          if (activeIndexPointer) persistPointerPatch(activeIndexPointer, clamped);
          else setLocalDeckIndex((prev) => ({ ...prev, [compKey]: clamped }));
        };

        const resolveStepAt = (stepIdx: number, outcome: "done" | "skipped" | "confirmed" | "dismissed" = "done") => {
          const step = steps[stepIdx];
          if (!step) return;
          const stepId = String(step.id ?? stepIdx);
          const stepStatusPtr = boundPathOf(step.status, ctx.scopePath);
          const patches: Array<{ path: string; value: unknown }> = [];
          if (stepStatusPtr) {
            patches.push({ path: stepStatusPtr, value: outcome });
          } else if (completedPointer) {
            if (Array.isArray(completedVal)) {
              const nextArr = completedVal.includes(stepId) ? completedVal : [...completedVal, stepId];
              patches.push({ path: completedPointer, value: nextArr });
            } else {
              const curMap =
                completedVal && typeof completedVal === "object"
                  ? { ...(completedVal as Record<string, unknown>) }
                  : {};
              curMap[stepId] = outcome;
              patches.push({ path: completedPointer, value: curMap });
            }
          } else {
            setLocalDeckStatus((prev) => ({ ...prev, [`${compKey}:${stepId}`]: outcome }));
          }

          const nextStatuses = statuses.slice();
          nextStatuses[stepIdx] = outcome;
          const willBeAllDone = nextStatuses.every((st) => isCardDeckStepResolved(st));
          if (willBeAllDone) {
            setDeckReviewMode((prev) => {
              const copy = { ...prev };
              delete copy[compKey];
              return copy;
            });
          }
          if (autoAdvance) {
            const nextPending = findNextPendingCardDeckIndex(nextStatuses, stepIdx);
            if (nextPending >= 0) {
              if (activeIndexPointer) patches.push({ path: activeIndexPointer, value: nextPending });
              else setLocalDeckIndex((prev) => ({ ...prev, [compKey]: nextPending }));
            }
          }
          if (patches.length) persistPointerPatches(patches);
        };

        const activeSub = deckSubtitle;
        const resolvedCompleteSub =
          completeSubtitle || `${steps.length} ${steps.length === 1 ? "step" : "steps"} handled cleanly.`;

        return (
          <div
            className="a2ui-card-deck"
            style={weightStyle}
            tabIndex={0}
            aria-label={a11yLabel || heading || "Card deck"}
          >
            {(heading || activeSub || steps.length > 1) && (
              <div className="a2ui-deck-header">
                <div className="a2ui-deck-heading">
                  {heading && <strong className="a2ui-deck-title">{heading}</strong>}
                  {activeSub && <span className="a2ui-deck-sub">{showAllDone ? resolvedCompleteSub : activeSub}</span>}
                </div>
                <div className="a2ui-deck-controls">
                  <span className="a2ui-deck-counter" aria-live="polite">
                    {resolvedCount} of {steps.length} complete
                  </span>
                </div>
              </div>
            )}

            {showAllDone ? (
              <div className="a2ui-deck-done-card" role="status" aria-live="polite">
                <div className="a2ui-deck-done-orb" aria-hidden="true">
                  <Check size={24} />
                </div>
                <strong className="a2ui-deck-done-title">{completeTitle}</strong>
                <span className="a2ui-deck-done-sub">{resolvedCompleteSub}</span>
                <div className="a2ui-deck-done-chips">
                  {steps.map((step, idx) => {
                    const stepId = String(step.id ?? idx);
                    const lbl = resolveDynamicString(step.label, dataModel, ctx);
                    const st = statuses[idx];
                    return (
                      <button
                        key={stepId}
                        type="button"
                        className={`a2ui-deck-done-chip${st === "skipped" || st === "dismissed" ? " is-skipped" : ""}`}
                        onClick={() => goToStep(idx)}
                      >
                        <Check size={11} aria-hidden="true" />
                        <span>{lbl}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="a2ui-deck-done-actions">
                  {Boolean(comp.completeAction) && !isNoopA2uiAction(comp.completeAction) && (() => {
                    const completeConfirmKey = `${compKey}:complete`;
                    const completeConfirmCfg = resolveActionConfirmConfig(
                      {
                        action: comp.completeAction,
                        label: completeActionLabel,
                        title: heading || completeTitle,
                        id: `${comp.id}:complete`,
                        tone: typeof comp.tone === "string" ? comp.tone : undefined,
                        confirm: comp.confirm,
                      },
                      dataModel,
                      ctx,
                    );
                    if (completeConfirmCfg && armedConfirm[completeConfirmKey] === "complete") {
                      return (
                        <div
                          className={`a2ui-confirm-inline tone-${completeConfirmCfg.tone}`}
                          role="alertdialog"
                          aria-label={completeConfirmCfg.prompt}
                        >
                          <span className="a2ui-confirm-prompt">{completeConfirmCfg.prompt}</span>
                          <button
                            type="button"
                            className="a2ui-btn default a2ui-btn-sm"
                            onClick={() =>
                              setArmedConfirm((prev) => {
                                const n = { ...prev };
                                delete n[completeConfirmKey];
                                return n;
                              })
                            }
                          >
                            {completeConfirmCfg.cancelLabel}
                          </button>
                          <button
                            type="button"
                            className={`a2ui-btn primary a2ui-btn-sm tone-${completeConfirmCfg.tone}`}
                            disabled={readOnly || busyId !== null}
                            onClick={() => {
                              setArmedConfirm((prev) => {
                                const n = { ...prev };
                                delete n[completeConfirmKey];
                                return n;
                              });
                              void triggerAction({ ...comp, id: `${comp.id}:complete` }, comp.completeAction, ctx);
                            }}
                          >
                            {completeConfirmCfg.confirmLabel}
                          </button>
                        </div>
                      );
                    }
                    return (
                      <button
                        type="button"
                        className="a2ui-btn primary"
                        disabled={readOnly || busyId !== null}
                        onClick={() => {
                          if (completeConfirmCfg) {
                            setArmedConfirm((prev) => ({ ...prev, [completeConfirmKey]: "complete" }));
                            return;
                          }
                          void triggerAction({ ...comp, id: `${comp.id}:complete` }, comp.completeAction, ctx);
                        }}
                      >
                        {completeActionLabel}
                      </button>
                    );
                  })()}
                  <button
                    type="button"
                    className="a2ui-btn default a2ui-btn-sm"
                    onClick={() => goToStep(0)}
                  >
                    Review steps
                  </button>
                </div>
              </div>
            ) : (
              <div className="a2ui-deck-list">
                  {steps.map((step, idx) => {
                    const stepId = String(step.id ?? idx);
                    const childId = typeof step.child === "string" ? step.child : "";
                    const isActive = idx === activeIdx;
                    const st = statuses[idx];
                    const isResolved = isCardDeckStepResolved(st);
                    const canSkip =
                      step.skippable !== undefined
                        ? resolveDynamicBoolean(step.skippable, dataModel, ctx)
                        : deckAllowSkip;
                    const stepCtx: RenderCtx = {
                      ...ctx,
                      inDeck: true,
                      onDeckStepComplete: (outcome = "done") => resolveStepAt(idx, outcome),
                    };
                    return (
                      <div
                        key={stepId}
                        role="group"
                        aria-label={resolveDynamicString(step.label, dataModel, ctx)}
                        className="a2ui-deck-entry"
                        aria-current={isActive ? "step" : undefined}
                      >
                        <strong>{resolveDynamicString(step.label, dataModel, ctx)}</strong>
                        {step.subtitle !== undefined && <small>{resolveDynamicString(step.subtitle, dataModel, ctx)}</small>}
                        <div>
                          {renderNode(unwrapCardId(childId), stepCtx, depth + 1)}
                        </div>
                        {(canSkip || isResolved) && (
                          <div className="a2ui-deck-slide-foot">
                            {isResolved ? (
                              <span className="a2ui-deck-resolved-pill">
                                <Check size={12} aria-hidden="true" />
                                {st === "skipped" || st === "dismissed" ? "Skipped" : "Completed"}
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="a2ui-deck-skip-btn"
                                disabled={readOnly}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  resolveStepAt(idx, "skipped");
                                }}
                              >
                                {skipLabel}
                              </button>
                            )}
                            {allDone && (
                              <button
                                type="button"
                                className="a2ui-deck-skip-btn"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setDeckReviewMode((prev) => {
                                    const copy = { ...prev };
                                    delete copy[compKey];
                                    return copy;
                                  });
                                }}
                              >
                                Summary
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>
            )}
          </div>
        );
      }
      case "HeroArtifact": {
        const variant = typeof comp.variant === "string" ? comp.variant : "metric-hero";
        const tone = typeof comp.tone === "string" ? comp.tone : "neutral";
        const eyebrow = comp.eyebrow !== undefined ? resolveDynamicString(comp.eyebrow, dataModel, ctx) : "";
        const meta = comp.meta !== undefined ? resolveDynamicString(comp.meta, dataModel, ctx) : "";
        const title = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const subtitle = comp.subtitle !== undefined ? resolveDynamicString(comp.subtitle, dataModel, ctx) : "";
        const value = comp.value !== undefined ? resolveDynamicString(comp.value, dataModel, ctx) : "";
        const delta = comp.delta !== undefined ? resolveDynamicString(comp.delta, dataModel, ctx) : "";
        const badge = comp.badge !== undefined ? resolveDynamicString(comp.badge, dataModel, ctx) : "";
        const badgeTone = variant === "alert" ? (comp.badgeTone ?? "warning") : cardTagTone(comp.badgeTone);
        const iconStr = comp.icon !== undefined ? resolveDynamicString(comp.icon, dataModel, ctx) : "";
        const IconComp = lookupIcon(iconStr);
        const additions = comp.additions !== undefined ? resolveDynamicNumber(comp.additions, dataModel, ctx) : null;
        const deletions = comp.deletions !== undefined ? resolveDynamicNumber(comp.deletions, dataModel, ctx) : null;
        const rawItems = comp.items !== undefined ? resolveDynamicValue(comp.items, dataModel, ctx) : [];
        const items = Array.isArray(rawItems)
          ? rawItems.filter((it: any) => Boolean(it) && typeof it === "object" && !Array.isArray(it))
          : [];

        const renderHeroHeader = () =>
          eyebrow || meta || badge ? (
            <div className="a2ui-hero-top">
              {eyebrow ? <span className="a2ui-hero-eyebrow">{eyebrow}</span> : <span />}
              <div className="a2ui-hero-top-right">
                {meta && <span className="a2ui-hero-meta">{meta}</span>}
                {badge && <span className={`a2ui-badge tone-${badgeTone}`}>{badge}</span>}
              </div>
            </div>
          ) : null;

        let inner: ReactNode = null;
        if (variant === "calendar") {
          const isDayGrid = items.some((it: any) => it.day !== undefined || it.date !== undefined);
          inner = (
            <>
              {renderHeroHeader()}
              {title && <strong className="a2ui-hero-title">{title}</strong>}
              {subtitle && <span className="a2ui-hero-sub">{subtitle}</span>}
              {isDayGrid ? (
                <div className="a2ui-hero-cal-grid">
                  {items.slice(0, 4).map((it: any, i: number) => {
                    const day = resolveDynamicString(it.day, dataModel, ctx);
                    const date = resolveDynamicString(it.date, dataModel, ctx);
                    const time = resolveDynamicString(it.time ?? it.slot, dataModel, ctx);
                    const conflict = Boolean(it.conflict);
                    return (
                      <div key={i} className={`a2ui-hero-cal-day${conflict ? " is-conflict" : ""}`}>
                        {day && <span className="a2ui-hero-cal-dow">{day}</span>}
                        {date && <strong className="a2ui-hero-cal-num">{date}</strong>}
                        {time && <span className={`a2ui-hero-cal-pill${conflict ? " is-conflict" : ""}`}>{time}</span>}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="a2ui-hero-timeline">
                  {items.slice(0, 4).map((it: any, i: number) => {
                    const evTitle = resolveDynamicString(it.title ?? it.label, dataModel, ctx);
                    const evTime = resolveDynamicString(it.time ?? it.subtitle, dataModel, ctx);
                    const evConflict = Boolean(it.conflict);
                    return (
                      <div key={i} className={`a2ui-hero-event${evConflict ? " is-conflict" : ""}`}>
                        <span className="a2ui-hero-event-bar" aria-hidden="true" />
                        <div className="a2ui-hero-event-copy">
                          <strong>{evTitle}</strong>
                          {evTime && <span>{evTime}</span>}
                        </div>
                        {evConflict && <span className="a2ui-badge tone-warning">Clash</span>}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          );
        } else if (variant === "weather" || variant === "alert") {
          inner = (
            <>
              {renderHeroHeader()}
              <div className="a2ui-hero-weather-row">
                <div className="a2ui-hero-weather-main">
                  {(IconComp || iconStr) && (
                    <span className="a2ui-hero-icon-badge" aria-hidden="true">
                      {IconComp ? <IconComp size={20} /> : iconGlyph(iconStr)}
                    </span>
                  )}
                  {value && <strong className="a2ui-hero-big-val">{value}</strong>}
                </div>
                <div className="a2ui-hero-weather-copy">
                  {title && <strong className="a2ui-hero-title">{title}</strong>}
                  {subtitle && <span className="a2ui-hero-sub">{subtitle}</span>}
                </div>
              </div>
              {items.length > 0 && (
                <div className="a2ui-hero-chip-row">
                  {items.slice(0, 4).map((it: any, i: number) => (
                    <span key={i} className="a2ui-hero-mini-chip">
                      <span className="a2ui-hero-mini-label">{resolveDynamicString(it.label ?? it.title, dataModel, ctx)}</span>
                      <strong>{resolveDynamicString(it.value, dataModel, ctx)}</strong>
                    </span>
                  ))}
                </div>
              )}
            </>
          );
        } else if (variant === "receipt" || variant === "bill") {
          inner = (
            <>
              {renderHeroHeader()}
              <div className="a2ui-hero-receipt-card">
                <div className="a2ui-hero-receipt-head">
                  <div className="a2ui-hero-receipt-copy">
                    {title && <strong className="a2ui-hero-title">{title}</strong>}
                    {subtitle && <span className="a2ui-hero-sub">{subtitle}</span>}
                  </div>
                  {value && <strong className="a2ui-hero-receipt-amt">{value}</strong>}
                </div>
                {items.length > 0 && (
                  <div className="a2ui-hero-receipt-lines">
                    {items.slice(0, 4).map((it: any, i: number) => (
                      <div key={i} className="a2ui-hero-receipt-line">
                        <span>{resolveDynamicString(it.label ?? it.title, dataModel, ctx)}</span>
                        <strong>{resolveDynamicString(it.value, dataModel, ctx)}</strong>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          );
        } else if (variant === "pr-checks") {
          inner = (
            <>
              {renderHeroHeader()}
              <div className="a2ui-hero-pr-head">
                <div className="a2ui-hero-pr-copy">
                  {title && <strong className="a2ui-hero-title">{title}</strong>}
                  {subtitle && <span className="a2ui-hero-sub">{subtitle}</span>}
                </div>
                <div className="a2ui-hero-diff-pills">
                  {additions !== null && <span className="a2ui-diff-pill is-add">+{Math.round(additions)}</span>}
                  {deletions !== null && <span className="a2ui-diff-pill is-del">-{Math.round(deletions)}</span>}
                  {additions === null && deletions === null && delta && (
                    <span className="a2ui-hero-mini-chip">{delta}</span>
                  )}
                </div>
              </div>
              {items.length > 0 && (
                <div className="a2ui-hero-checks-row">
                  {items.slice(0, 6).map((it: any, i: number) => {
                    const lbl = resolveDynamicString(it.label ?? it.title, dataModel, ctx);
                    const norm = normalizeHeroCheckStatus(resolveDynamicString(it.status, dataModel, ctx));
                    const stClass =
                      norm === "fail" ? "is-fail" : norm === "pass" ? "is-pass" : norm === "running" ? "is-run" : "is-neutral";
                    return (
                      <span key={i} className={`a2ui-hero-check-pill ${stClass}`}>
                        {stClass === "is-pass" ? (
                          <Check size={11} aria-hidden="true" />
                        ) : stClass === "is-fail" ? (
                          <X size={11} aria-hidden="true" />
                        ) : (
                          <span className="a2ui-hero-dot" aria-hidden="true" />
                        )}
                        <span>{lbl}</span>
                      </span>
                    );
                  })}
                </div>
              )}
            </>
          );
        } else if (variant === "home-scene") {
          inner = (
            <>
              {renderHeroHeader()}
              <div className="a2ui-hero-scene-head">
                {(IconComp || iconStr) && (
                  <span className="a2ui-hero-icon-badge" aria-hidden="true">
                    {IconComp ? <IconComp size={18} /> : iconGlyph(iconStr)}
                  </span>
                )}
                <div className="a2ui-hero-scene-copy">
                  {title && <strong className="a2ui-hero-title">{title}</strong>}
                  {subtitle && <span className="a2ui-hero-sub">{subtitle}</span>}
                </div>
                {value && <strong className="a2ui-hero-scene-val">{value}</strong>}
              </div>
              {items.length > 0 && (
                <div className="a2ui-hero-chip-row">
                  {items.slice(0, 6).map((it: any, i: number) => {
                    const on = it.active !== undefined ? Boolean(resolveDynamicValue(it.active, dataModel, ctx)) : true;
                    return (
                      <span key={i} className={`a2ui-hero-mini-chip${on ? " is-active" : ""}`}>
                        <span className="a2ui-hero-mini-label">{resolveDynamicString(it.label ?? it.title, dataModel, ctx)}</span>
                        {it.value !== undefined && <strong>{resolveDynamicString(it.value, dataModel, ctx)}</strong>}
                      </span>
                    );
                  })}
                </div>
              )}
            </>
          );
        } else if (variant === "habit-rings") {
          const r = 18;
          const circ = 2 * Math.PI * r;
          inner = (
            <>
              {renderHeroHeader()}
              {title && <strong className="a2ui-hero-title">{title}</strong>}
              {subtitle && <span className="a2ui-hero-sub">{subtitle}</span>}
              <div className="a2ui-hero-rings">
                {items.slice(0, 4).map((it: any, i: number) => {
                  const lbl = resolveDynamicString(it.label ?? it.title, dataModel, ctx);
                  const hasProgress = it.progress !== undefined;
                  const hasValue = it.value !== undefined;
                  const cur = hasValue ? resolveDynamicNumber(it.value, dataModel, ctx) : 0;
                  const max = Math.max(1, resolveDynamicNumber(it.max ?? 100, dataModel, ctx) || 100);
                  const ratio = hasProgress
                    ? Math.max(0, Math.min(1, resolveDynamicNumber(it.progress, dataModel, ctx) / 100))
                    : Math.max(0, Math.min(1, cur / max));
                  const pct = Math.round(ratio * 100);
                  const unit = it.unit !== undefined ? resolveDynamicString(it.unit, dataModel, ctx) : "";
                  const ringMeta = hasValue
                    ? it.max !== undefined
                      ? `${cur}/${max}${unit ? ` ${unit}` : ""}`
                      : `${cur}${unit ? ` ${unit}` : ""}`
                    : it.subtitle !== undefined
                      ? resolveDynamicString(it.subtitle, dataModel, ctx)
                      : `${pct}%`;
                  const ringTone = typeof it.tone === "string" ? it.tone : ["blue", "sage", "peach", "lavender"][i % 4];
                  return (
                    <div key={i} className={`a2ui-hero-ring-item ring-${ringTone}`}>
                      <div className="a2ui-hero-ring-svg-wrap">
                        <svg width="48" height="48" viewBox="0 0 48 48" aria-hidden="true">
                          <circle className="a2ui-hero-ring-track" cx="24" cy="24" r={r} strokeWidth="4.5" fill="none" />
                          <circle
                            className="a2ui-hero-ring-fill"
                            cx="24"
                            cy="24"
                            r={r}
                            strokeWidth="4.5"
                            fill="none"
                            strokeLinecap="round"
                            strokeDasharray={`${circ}`}
                            strokeDashoffset={`${circ * (1 - ratio)}`}
                            transform="rotate(-90 24 24)"
                          />
                        </svg>
                        <span className="a2ui-hero-ring-pct">{pct}%</span>
                      </div>
                      <strong className="a2ui-hero-ring-label">{lbl}</strong>
                      <span className="a2ui-hero-ring-meta">{ringMeta}</span>
                    </div>
                  );
                })}
              </div>
            </>
          );
        } else if (variant === "bot-team") {
          inner = (
            <>
              {renderHeroHeader()}
              {title && <strong className="a2ui-hero-title">{title}</strong>}
              {subtitle && <span className="a2ui-hero-sub">{subtitle}</span>}
              <div className="a2ui-hero-bots">
                {items.slice(0, 5).map((it: any, i: number) => {
                  const name = resolveDynamicString(it.name ?? it.label ?? it.title, dataModel, ctx);
                  const role = it.role !== undefined ? resolveDynamicString(it.role, dataModel, ctx) : "";
                  const st = resolveDynamicString(it.status, dataModel, ctx).toLowerCase() || "working";
                  const prog = it.progress !== undefined ? Math.max(0, Math.min(100, resolveDynamicNumber(it.progress, dataModel, ctx))) : null;
                  const initials = name.trim().slice(0, 2).toUpperCase() || "B";
                  return (
                    <div key={i} className="a2ui-hero-bot-chip">
                      <span className={`a2ui-hero-bot-avatar status-${st}`}>
                        {initials}
                        <span className={`a2ui-hero-bot-dot status-${st}`} aria-hidden="true" />
                      </span>
                      <div className="a2ui-hero-bot-copy">
                        <strong>{name}</strong>
                        {role && <span>{role}</span>}
                        {prog !== null && (
                          <div className="a2ui-hero-bot-bar">
                            <span style={{ width: `${prog}%` }} />
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          );
        } else {
          // metric-hero (default)
          inner = (
            <>
              {renderHeroHeader()}
              <div className="a2ui-hero-metric-row">
                {value && <strong className="a2ui-hero-big-val">{value}</strong>}
                {delta && <span className="a2ui-badge tone-positive">{delta}</span>}
              </div>
              {title && <strong className="a2ui-hero-title">{title}</strong>}
              {subtitle && <span className="a2ui-hero-sub">{subtitle}</span>}
              {items.length > 0 && (
                <div className="a2ui-hero-chip-row">
                  {items.slice(0, 4).map((it: any, i: number) => (
                    <span key={i} className="a2ui-hero-mini-chip">
                      <span className="a2ui-hero-mini-label">{resolveDynamicString(it.label ?? it.title, dataModel, ctx)}</span>
                      <strong>{resolveDynamicString(it.value, dataModel, ctx)}</strong>
                    </span>
                  ))}
                </div>
              )}
            </>
          );
        }

        return (
          <div
            className={`a2ui-hero-artifact variant-${variant} hero-tone-${tone}`}
            style={weightStyle}
            aria-label={a11yLabel || title || eyebrow || variant}
          >
            {inner}
          </div>
        );
      }
      case "OptionList": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const presentation = comp.presentation === "sheet" ? "sheet" : "inline";
        const heading = comp.title !== undefined ? resolveDynamicString(comp.title, dataModel, ctx) : "";
        const subtitle = comp.subtitle !== undefined ? resolveDynamicString(comp.subtitle, dataModel, ctx) : "";
        const rawOptions = resolveDynamicValue(comp.options, dataModel, ctx);
        const options = Array.isArray(rawOptions)
          ? rawOptions
              .filter((o: any) => o && typeof o === "object")
              .map((opt: any, idx: number) => {
                const id = String(opt.id ?? `opt-${idx}`);
                const title = resolveDynamicString(opt.title ?? opt.label, dataModel, ctx);
                const val =
                  opt.value !== undefined ? resolveDynamicString(opt.value, dataModel, ctx) : id;
                const sub =
                  opt.subtitle !== undefined
                    ? resolveDynamicString(opt.subtitle, dataModel, ctx)
                    : opt.sub !== undefined
                      ? resolveDynamicString(opt.sub, dataModel, ctx)
                      : "";
                const badge =
                  opt.badge !== undefined
                    ? resolveDynamicString(opt.badge, dataModel, ctx)
                    : opt.chip !== undefined
                      ? resolveDynamicString(opt.chip, dataModel, ctx)
                      : "";
                const cta =
                  opt.cta !== undefined
                    ? resolveDynamicString(opt.cta, dataModel, ctx)
                    : opt.confirmLabel !== undefined
                      ? resolveDynamicString(opt.confirmLabel, dataModel, ctx)
                      : "";
                const disabled = Boolean(opt.disabled);
                return { id, value: val, title: title || val, subtitle: sub, badge, cta, disabled };
              })
          : [];

        const { path: selectedPointer, value } = a2uiAnswerField(comp, "selected", dataModel, ctx);
        const labelPointer = typeof comp.labelPath === "string" && comp.labelPath.startsWith("/") ? comp.labelPath : null;
        const currentSelected = resolveDynamicString(value, dataModel, ctx);
        const selectedOption =
          options.find((o) => currentSelected !== "" && (o.value === currentSelected || o.id === currentSelected)) ||
          null;

        const commitOption = async (opt: (typeof options)[number]): Promise<boolean> => {
          if (opt.disabled) return false;
          const patches = [{ path: selectedPointer, value: opt.value }];
          if (labelPointer) patches.push({ path: labelPointer, value: opt.title });
          if (!await persistPointerPatches(patches)) return false;
          const nextModel = dataModelRef.current;
          const baseAction = comp.action as any;
          if (baseAction && !isNoopA2uiAction(baseAction)) {
            const act = baseAction?.event
              ? {
                  ...baseAction,
                  event: {
                    ...baseAction.event,
                    context: {
                      ...(baseAction.event.context || {}),
                      id: opt.id,
                      value: opt.value,
                      title: opt.title,
                      badge: opt.badge,
                    },
                  },
                }
              : baseAction;
            const ok = await triggerAction({ ...comp, id: `${comp.id}:${opt.id}` }, act, ctx, nextModel);
            if (!ok) return false;
          }
          const shouldComplete =
            comp.completeStep !== undefined
              ? resolveDynamicBoolean(comp.completeStep, nextModel, ctx)
              : presentation === "sheet";
          if (shouldComplete && ctx.onDeckStepComplete) {
            ctx.onDeckStepComplete("done");
          }
          return true;
        };

        const getOptionConfirmCfg = (opt: (typeof options)[number]) =>
          comp.action && !isNoopA2uiAction(comp.action)
            ? resolveActionConfirmConfig(
                {
                  action: comp.action,
                  label: opt.title,
                  title: heading || opt.title,
                  id: `${comp.id}:${opt.id}`,
                  tone: typeof comp.tone === "string" ? comp.tone : undefined,
                  confirm: comp.confirm,
                },
                dataModel,
                ctx,
              )
            : null;

        if (presentation === "inline") {
          const armedOptId = armedConfirm[compKey];
          const armedOpt = armedOptId ? options.find((o) => o.id === armedOptId) || null : null;
          const armedCfg = armedOpt ? getOptionConfirmCfg(armedOpt) : null;
          return (
            <div className="a2ui-option-list" style={weightStyle} aria-label={a11yLabel || heading || "Options"}>
              {(heading || subtitle) && (
                <div className="a2ui-option-head">
                  {heading && <span className="a2ui-section-title">{heading}</span>}
                  {subtitle && <span className="a2ui-option-sub">{subtitle}</span>}
                </div>
              )}
              <div className="a2ui-option-rows" role="radiogroup" aria-label={heading || "Options"}>
                {options.map((opt) => {
                  const isSel = currentSelected !== "" && (currentSelected === opt.value || currentSelected === opt.id);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={isSel}
                      disabled={opt.disabled || readOnly || busyId !== null}
                      className={`a2ui-option-row${isSel ? " is-selected" : ""}`}
                      onClick={() => {
                        const confirmCfg = getOptionConfirmCfg(opt);
                        if (confirmCfg) {
                          setArmedConfirm((prev) => ({ ...prev, [compKey]: opt.id }));
                          return;
                        }
                        void commitOption(opt);
                      }}
                    >
                      <div className="a2ui-option-row-copy">
                        <strong className="a2ui-option-row-title">{opt.title}</strong>
                        {opt.subtitle && <span className="a2ui-option-row-sub">{opt.subtitle}</span>}
                      </div>
                      {opt.badge && (
                        <span className={`a2ui-option-chip${isSel ? " is-selected" : ""}`}>{opt.badge}</span>
                      )}
                    </button>
                  );
                })}
              </div>
              {armedOpt && armedCfg && (
                <div
                  className={`a2ui-confirm-inline tone-${armedCfg.tone}`}
                  role="alertdialog"
                  aria-label={armedCfg.prompt}
                >
                  <span className="a2ui-confirm-prompt">{armedCfg.prompt}</span>
                  <button
                    type="button"
                    className="a2ui-btn default a2ui-btn-sm"
                    onClick={() =>
                      setArmedConfirm((prev) => {
                        const n = { ...prev };
                        delete n[compKey];
                        return n;
                      })
                    }
                  >
                    {armedCfg.cancelLabel}
                  </button>
                  <button
                    type="button"
                    className={`a2ui-btn primary a2ui-btn-sm tone-${armedCfg.tone}`}
                    disabled={readOnly || busyId !== null}
                    onClick={() => {
                      setArmedConfirm((prev) => {
                        const n = { ...prev };
                        delete n[compKey];
                        return n;
                      });
                      void commitOption(armedOpt);
                    }}
                  >
                    {armedCfg.confirmLabel}
                  </button>
                </div>
              )}
            </div>
          );
        }

        // presentation === "sheet" (Desktop blurred popover/modal picker)
        const isOpen = openOptionSheetId === compKey;
        const firstEnabled = options.find((o) => !o.disabled) || null;
        const activeStagedVal =
          stagedSheetValue[compKey] ??
          (selectedOption && !selectedOption.disabled ? selectedOption.value : firstEnabled?.value ?? "");
        const matchedStaged = options.find((o) => o.value === activeStagedVal || o.id === activeStagedVal) || null;
        const stagedOpt = matchedStaged && !matchedStaged.disabled ? matchedStaged : firstEnabled;

        const closeSheet = () => {
          setArmedConfirm((prev) => {
            if (!(compKey in prev)) return prev;
            const n = { ...prev };
            delete n[compKey];
            return n;
          });
          setOpenOptionSheetId(null);
        };

        const openSheet = () => {
          if (readOnly) return;
          const initial = selectedOption && !selectedOption.disabled ? selectedOption.value : (firstEnabled?.value || "");
          setStagedSheetValue((prev) => ({ ...prev, [compKey]: initial }));
          setArmedConfirm((prev) => {
            if (!(compKey in prev)) return prev;
            const n = { ...prev };
            delete n[compKey];
            return n;
          });
          setOpenOptionSheetId(compKey);
        };

        const rawTriggerLabel =
          comp.triggerLabelTemplate !== undefined
            ? interpolateA2uiTemplate(resolveDynamicString(comp.triggerLabelTemplate, dataModel, ctx), dataModel, ctx)
            : comp.triggerLabel !== undefined
              ? resolveDynamicString(comp.triggerLabel, dataModel, ctx)
              : selectedOption
                ? selectedOption.title
                : heading || "Choose an option";

        const confirmText = (() => {
          if (stagedOpt?.cta) return stagedOpt.cta;
          if (comp.confirmLabelTemplate !== undefined) {
            const tpl = resolveDynamicString(comp.confirmLabelTemplate, dataModel, ctx);
            let previewModel: Record<string, unknown> = {
              ...dataModel,
              selected: stagedOpt?.value ?? "",
              selectedLabel: stagedOpt?.title ?? "",
            };
            previewModel = setDataAtPointer(previewModel, selectedPointer, stagedOpt?.value ?? "");
            if (labelPointer) previewModel = setDataAtPointer(previewModel, labelPointer, stagedOpt?.title ?? "");
            return interpolateA2uiTemplate(tpl, previewModel, ctx);
          }
          if (comp.confirmLabel !== undefined) return resolveDynamicString(comp.confirmLabel, dataModel, ctx);
          return stagedOpt ? `Confirm ${stagedOpt.title}` : "Confirm";
        })();

        const triggerId = typeof comp.trigger === "string" ? comp.trigger : "";
        const triggerComp = triggerId ? byId.get(triggerId) : null;
        const triggerVariant = comp.triggerVariant === "row" ? "row" : "button";
        const triggerCtx: RenderCtx = { ...ctx, modalOpener: openSheet, suppressTriggerAction: true };
        const stagedConfirmCfg = stagedOpt ? getOptionConfirmCfg(stagedOpt) : null;
        const isSheetConfirmArmed = Boolean(stagedOpt && stagedConfirmCfg && armedConfirm[compKey] === stagedOpt.id);

        const pickerTitle = heading || a11yLabel || "Choose an option";
        const picker = isOpen ? (
            <div className="a2ui-option-sheet-panel">
              <div className="a2ui-option-sheet-handle" aria-hidden="true" />
              <div className="a2ui-option-sheet-head">
                <div className="a2ui-option-sheet-head-copy">
                  {heading && <span className="a2ui-option-sheet-tag">{heading}</span>}
                  {subtitle && <span className="a2ui-option-sheet-sub">{subtitle}</span>}
                </div>
                <button
                  type="button"
                  className="a2ui-option-sheet-close"
                  aria-label="Close picker"
                  onClick={closeSheet}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
              <div className="a2ui-option-rows" role="radiogroup" aria-label={heading || "Options"}>
                {options.map((opt) => {
                  const isSel = stagedOpt?.id === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={isSel}
                      disabled={opt.disabled}
                      className={`a2ui-option-row${isSel ? " is-selected" : ""}`}
                      onClick={() => {
                        setArmedConfirm((prev) => {
                          if (!(compKey in prev)) return prev;
                          const n = { ...prev };
                          delete n[compKey];
                          return n;
                        });
                        setStagedSheetValue((prev) => ({ ...prev, [compKey]: opt.value }));
                      }}
                    >
                      <div className="a2ui-option-row-copy">
                        <strong className="a2ui-option-row-title">{opt.title}</strong>
                        {opt.subtitle && <span className="a2ui-option-row-sub">{opt.subtitle}</span>}
                      </div>
                      {opt.badge && (
                        <span className={`a2ui-option-chip${isSel ? " is-selected" : ""}`}>{opt.badge}</span>
                      )}
                    </button>
                  );
                })}
              </div>
              {isSheetConfirmArmed && stagedOpt && stagedConfirmCfg ? (
                <div
                  className={`a2ui-confirm-inline tone-${stagedConfirmCfg.tone}`}
                  role="alertdialog"
                  aria-label={stagedConfirmCfg.prompt}
                >
                  <span className="a2ui-confirm-prompt">{stagedConfirmCfg.prompt}</span>
                  <button
                    type="button"
                    className="a2ui-btn default a2ui-btn-sm"
                    onClick={() =>
                      setArmedConfirm((prev) => {
                        const n = { ...prev };
                        delete n[compKey];
                        return n;
                      })
                    }
                  >
                    {stagedConfirmCfg.cancelLabel}
                  </button>
                  <button
                    type="button"
                    className={`a2ui-btn primary a2ui-btn-sm tone-${stagedConfirmCfg.tone}`}
                    disabled={stagedOpt.disabled || readOnly || busyId !== null}
                    onClick={async () => {
                      setArmedConfirm((prev) => {
                        const n = { ...prev };
                        delete n[compKey];
                        return n;
                      });
                      const ok = await commitOption(stagedOpt);
                      if (ok) closeSheet();
                    }}
                  >
                    {stagedConfirmCfg.confirmLabel}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="a2ui-option-sheet-cta"
                  disabled={!stagedOpt || stagedOpt.disabled || readOnly || busyId !== null}
                  onClick={async () => {
                    if (!stagedOpt || stagedOpt.disabled) return;
                    if (stagedConfirmCfg) {
                      setArmedConfirm((prev) => ({ ...prev, [compKey]: stagedOpt.id }));
                      return;
                    }
                    const ok = await commitOption(stagedOpt);
                    if (ok) closeSheet();
                  }}
                >
                  {confirmText}
                </button>
              )}
            </div>
        ) : null;
        const sheetOverlay = picker && !inChat && (
          <div className="a2ui-option-sheet-backdrop" role="dialog" aria-modal="true" aria-label={pickerTitle}
            onClick={e => { if (e.target === e.currentTarget) closeSheet(); }}>{picker}</div>
        );
        const portal = inChat && picker
          ? <FrostSheet title={pickerTitle} close={closeSheet}>{picker}</FrostSheet>
          : sheetOverlay && typeof document !== "undefined" && document.body
            ? createPortal(sheetOverlay, surfaceRoot.current?.closest("dialog[open]") ?? document.body)
            : sheetOverlay;

        return (
          <div className="a2ui-option-sheet-wrap" style={weightStyle}>
            {triggerId && triggerComp ? (
              triggerComp.component === "Button" ? (
                renderNode(triggerId, triggerCtx, depth + 1)
              ) : (
                <div onClick={openSheet} style={{ cursor: readOnly ? "default" : "pointer" }}>
                  {renderNode(triggerId, triggerCtx, depth + 1)}
                </div>
              )
            ) : triggerVariant === "row" ? (
              <button
                type="button"
                className="a2ui-option-trigger-row"
                disabled={readOnly}
                onClick={openSheet}
              >
                <div className="a2ui-option-row-copy">
                  <strong className="a2ui-option-row-title">{rawTriggerLabel}</strong>
                  {subtitle && <span className="a2ui-option-row-sub">{subtitle}</span>}
                </div>
                <div className="a2ui-option-trigger-right">
                  {selectedOption && (
                    <span className="a2ui-option-chip is-selected">{selectedOption.badge || selectedOption.title}</span>
                  )}
                  <ArrowRight size={14} aria-hidden="true" />
                </div>
              </button>
            ) : (
              <button
                type="button"
                className="a2ui-option-sheet-trigger"
                disabled={readOnly}
                onClick={openSheet}
              >
                <span>{rawTriggerLabel}</span>
                {selectedOption?.badge && (
                  <span className="a2ui-option-chip is-selected">{selectedOption.badge}</span>
                )}
              </button>
            )}
            {portal}
          </div>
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
          if (openPath) {
            void persistPointerPatches([{ path: openPath, value: next }]);
          } else {
            setLocalCollapsibleOpen((prev) => ({ ...prev, [compKey]: next }));
          }
        };

        return (
          <div
            className={`a2ui-collapsible is-${variant}${isOpen ? " is-open" : ""}`}
            style={weightStyle}
            aria-label={a11yLabel}
          >
            <button
              type="button"
              className="a2ui-collapsible-trigger"
              aria-expanded={isOpen}
              onClick={toggleOpen}
            >
              <span className="a2ui-collapsible-label">{displayLabel}</span>
              <ChevronRight size={14} className="a2ui-collapsible-chevron" aria-hidden="true" />
            </button>
            {isOpen && (
              <div className="a2ui-collapsible-body">
                {typeof comp.child === "string" ? renderNode(comp.child, ctx, depth + 1) : null}
                {comp.children !== undefined ? renderChildren(comp.children, ctx, depth + 1) : null}
              </div>
            )}
          </div>
        );
      }
      case "Banner": {
        const tone = typeof comp.tone === "string" ? comp.tone : "day";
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

        return (
          <div className={`a2ui-banner tone-${tone}`} style={weightStyle} aria-label={a11yLabel}>
            {(heroValue || heroSubtitle || stats.length > 0) && (
              <div className="a2ui-banner-top">
                {(heroValue || heroSubtitle) && (
                  <div className="a2ui-banner-hero">
                    {heroValue && <div className="a2ui-banner-hero-value">{heroValue}</div>}
                    {heroSubtitle && <div className="a2ui-banner-hero-sub">{heroSubtitle}</div>}
                  </div>
                )}
                {stats.length > 0 && (
                  <div className="a2ui-banner-stats">
                    {stats.map((st, idx) => (
                      <div key={idx} className="a2ui-banner-stat">
                        <span className="a2ui-banner-stat-value">{st.value}</span>
                        <span className="a2ui-banner-stat-label">{st.label}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            {(segments.length > 0 || axisLabels.length > 0) && (
              <div className="a2ui-banner-density">
                {segments.length > 0 && (
                  <div className="a2ui-banner-track" role="img" aria-label={segments.map((s) => s.label).filter(Boolean).join(", ") || "Density timeline"}>
                    {segments.map((seg, idx) => (
                      <div
                        key={idx}
                        className={`a2ui-banner-segment tone-${seg.tone}`}
                        style={{ left: `${seg.startPct}%`, width: `${seg.widthPct}%` }}
                        title={seg.label || undefined}
                      />
                    ))}
                  </div>
                )}
                {axisLabels.length > 0 && (
                  <div className="a2ui-banner-axis">
                    {axisLabels.map((lbl, idx) => (
                      <span key={idx} className="a2ui-banner-axis-label">
                        {lbl}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      }
      case "QuestionCard": {
        if (decision?.mode === "group") {
          const card = bindGroupCard(decision, comp.id, "question");
          return card && <DecisionFields {...card} />;
        }
        if (decision) return comp.id === "root" && decision.req.kind === "question" && <QuestionCard {...decision} />;
        const compKey = scopedId(comp.id, ctx.scopePath);
        const rawQuestionsVal = resolveDynamicValue(comp.questions, dataModel, ctx);
        const rawQuestions = Array.isArray(rawQuestionsVal) ? rawQuestionsVal : [];
        const questions: A2uiQuestionItem[] = [];
        for (let qi = 0; qi < Math.min(rawQuestions.length, 12); qi += 1) {
          const item = rawQuestions[qi];
          if (!item || typeof item !== "object") continue;
          const qObj = item as Record<string, unknown>;
          const qId = typeof qObj.id === "string" && qObj.id.trim() ? qObj.id.trim() : `q${qi + 1}`;
          const prompt = resolveDynamicString(qObj.prompt, dataModel, ctx).trim();
          if (!prompt) continue;
          const description = qObj.description !== undefined ? resolveDynamicString(qObj.description, dataModel, ctx).trim() : "";
          const rawOpts = Array.isArray(qObj.options) ? qObj.options : [];
          const options: A2uiQuestionOption[] = [];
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

        const { stepPath, answersPath, statusPath, activeIndex, answers, status, hasAnswers } =
          resolveQuestionCardState(surface, comp, dataModel, ctx);
        if (inChat && !preview && !ctx.onDeckStepComplete && status === "pending" && isA2uiAcknowledgement(surface, comp, dataModel, ctx)) {
          return <div>{questions.map(q => <div key={q.id} className="a2ui-text">{q.prompt}{q.description && <p>{q.description}</p>}</div>)}</div>;
        }

        const allowSkip = comp.allowSkip !== undefined ? resolveDynamicBoolean(comp.allowSkip, dataModel, ctx) : true;
        const allowDismiss = comp.allowDismiss !== undefined ? resolveDynamicBoolean(comp.allowDismiss, dataModel, ctx) : false;
        const backLabel = comp.backLabel !== undefined ? resolveDynamicString(comp.backLabel, dataModel, ctx) : "Back";
        const skipLabel = comp.skipLabel !== undefined ? resolveDynamicString(comp.skipLabel, dataModel, ctx) : "Skip";
        const continueLabel = comp.continueLabel !== undefined ? resolveDynamicString(comp.continueLabel, dataModel, ctx) : "Continue";
        const submitLabel = comp.submitLabel !== undefined ? resolveDynamicString(comp.submitLabel, dataModel, ctx) : "Send";
        const submittedTitle = comp.submittedTitle !== undefined ? resolveDynamicString(comp.submittedTitle, dataModel, ctx) : "Answers sent";
        const submittedSubtitle = comp.submittedSubtitle !== undefined ? resolveDynamicString(comp.submittedSubtitle, dataModel, ctx) : undefined;

        const handleSubmit = async (finalAnswers: A2uiQuestionAnswersMap) => {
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
          const rawAction: Record<string, any> =
            comp.submitAction && typeof comp.submitAction === "object"
              ? structuredClone(comp.submitAction)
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
          else persistPointerPatch(statusPath, "submitted");
        };

        const handleDismiss = async () => {
          if (!preview && comp.dismissAction && !await triggerAction(comp, comp.dismissAction, ctx)) return;
          persistPointerPatch(statusPath, "dismissed");
          if (preview) setPreviewNotice("Preview mode: dismissed locally without messaging a bot.");
        };

        const handleResetPreview = () => {
          updatePointer(statusPath, "pending");
          setPreviewNotice("");
        };

        return (
          <A2uiQuestionCard
            context={decisionContext("Question")}
            key={compKey}
            id={compKey}
            questions={questions}
            activeIndex={activeIndex}
            answers={answers}
            hasAnswers={hasAnswers}
            status={status}
            allowSkip={allowSkip}
            allowDismiss={allowDismiss}
            backLabel={backLabel || "Back"}
            skipLabel={skipLabel || "Skip"}
            continueLabel={continueLabel || "Continue"}
            submitLabel={submitLabel || "Send"}
            submittedTitle={submittedTitle || "Answers sent"}
            submittedSubtitle={submittedSubtitle}
            disabled={readOnly && !preview}
            busy={busyId === comp.id}
            preview={preview}
            previewResetKey={previewResetKey}
            ariaLabel={a11yLabel}
            style={weightStyle}
            onStepChange={(index) => persistPointerPatch(stepPath, index)}
            onAnswersChange={(next) => persistPointerPatch(answersPath, next)}
            onSubmit={handleSubmit}
            onDismiss={handleDismiss}
            onResetPreview={handleResetPreview}
          />
        );
      }
      default:
        return null;
    }
  }

  function renderNode(id: string, ctx: RenderCtx, depth: number, inline = false): ReactNode {
    if (depth > 24) return null;
    const comp = byId.get(id);
    if (!comp) return null;
    if (localContent?.id === id) return localContent.children;

    const a11y = comp["@accessibility"];
    const a11yLabel = a11y?.label !== undefined ? resolveDynamicString(a11y.label, dataModel, ctx) : undefined;
    const a11yHidden = a11y?.hidden !== undefined ? resolveDynamicBoolean(a11y.hidden, dataModel, ctx) : undefined;
    const a11yLive = a11y?.live && a11y.live !== "off" ? a11y.live : undefined;
    const weightStyle: CSSProperties = typeof comp.weight === "number" && comp.weight > 0 ? { flex: comp.weight } : {};

    const effectiveCatalog = comp["@catalogId"] || surface.catalogId || A2UI_BASIC_CATALOG_ID;
    if (effectiveCatalog === A2UI_BOTKINS_CATALOG_ID) {
      const botkinsNode = renderBotkinsComponent(comp, ctx, depth, weightStyle, a11yLabel);
      if (botkinsNode) return botkinsNode;
    }

    switch (comp.component) {
      case "Text": {
        const text = resolveDynamicString(comp.text, dataModel, ctx);
        const variant = typeof comp.variant === "string" ? comp.variant : "body";
        const Tag = inline ? "span" : "p";
        if (panel === "markdown" && depth === 0) return <div className="panel-prose"><RichText text={text} onNavigate={href => void openExternal(href)} /></div>;
        if (panel === "label" && depth === 0) return variant === "h3" ? <strong>{text}</strong> : <span>{text}</span>;
        return (
          <Tag
            className={`a2ui-text ${variant}`}
            style={weightStyle}
            aria-label={a11yLabel}
            aria-hidden={a11yHidden}
            aria-live={a11yLive}
          >
            {text}
          </Tag>
        );
      }
      case "Icon": {
        const name = typeof comp.name === "string" ? comp.name : resolveDynamicString(comp.name, dataModel, ctx);
        const IconComp = lookupIcon(name) ?? Info;
        return <IconComp size={16} aria-label={a11yLabel || name} aria-hidden={a11yHidden ?? !a11yLabel} />;
      }
      case "Image": {
        const desc = comp.description !== undefined ? resolveDynamicString(comp.description, dataModel, ctx) : "";
        if (preview) {
          return <div className="a2ui-placeholder">{desc || "Media preview disabled"}</div>;
        }
        const url = urls.media(comp, "url", dataModel, ctx);
        if (!url) {
          return <div className="a2ui-placeholder">{desc || "Image unavailable"}</div>;
        }
        const variant = typeof comp.variant === "string" ? comp.variant : "mediumFeature";
        const fit = typeof comp.fit === "string" ? FIT_MAP[comp.fit] : undefined;
        return (
          <img
            className={`a2ui-image ${variant}`}
            src={url}
            alt={desc || a11yLabel || ""}
            style={{ ...weightStyle, ...(fit ? { objectFit: fit } : {}) }}
            referrerPolicy="no-referrer"
          />
        );
      }
      case "Video":
      case "AudioPlayer": {
        const desc = comp.description !== undefined ? resolveDynamicString(comp.description, dataModel, ctx) : undefined;
        if (preview) {
          return <div className="a2ui-placeholder">{desc || `${comp.component} disabled in preview`}</div>;
        }
        return (
          <InlineMediaPlayer
            kind={comp.component}
            url={urls.media(comp, "url", dataModel, ctx)}
            posterUrl={comp.component === "Video" ? urls.media(comp, "posterUrl", dataModel, ctx) : undefined}
            description={desc}
            style={weightStyle}
            onOpenLink={() => void openExternal(resolveDynamicValue(comp.url, dataModel, ctx))}
          />
        );
      }
      case "Row": {
        const isMetricRow =
          !inline &&
          Array.isArray(comp.children) &&
          comp.children.length > 0 &&
          comp.children.every((cid) => typeof cid === "string" && byId.get(cid)?.component === "Metric");
        const style: CSSProperties = {
          ...weightStyle,
          ...(typeof comp.justify === "string" && JUSTIFY_MAP[comp.justify] ? { justifyContent: JUSTIFY_MAP[comp.justify] } : {}),
          ...(typeof comp.align === "string" && ALIGN_MAP[comp.align] ? { alignItems: ALIGN_MAP[comp.align] } : {}),
        };
        const Tag = inline ? "span" : "div";
        return (
          <Tag className={`a2ui-row${isMetricRow ? " a2ui-metrics-row" : ""}`} style={style} aria-label={a11yLabel} aria-live={a11yLive}>
            {renderChildren(comp.children, ctx, depth, inline)}
          </Tag>
        );
      }
      case "Column": {
        // The host sends checkout as Card > Column. Keep the catalog buttons
        // (including confirmation, read-only and Link routing) intact.
        if (checkout && comp === rootRenderComp && Array.isArray(comp.children)) {
          const children = comp.children.map(String);
          const actions = ["payment_cancel", "payment_wallet", "payment_review", "payment_show_browser"];
          const details = children.filter(child => child !== "title" && child !== "amount_metric" && !actions.includes(child));
          return <div className="a2ui-botkins-card decision-sheet checkout-review" style={weightStyle} aria-label={a11yLabel}>
            {decisionContext("Checkout")}
            <div className="decision-merchant">{renderNode("title", ctx, depth + 1)}</div>
            <DecisionPages label="Order details">
              {details.map(child => <div key={child} className="decision-item">{renderNode(child, ctx, depth + 1)}</div>)}
            </DecisionPages>
            {children.includes("amount_metric") && renderNode("amount_metric", ctx, depth + 1)}
            <div className="decision-actions">
              {actions.filter(action => children.includes(action)).map(action => <Fragment key={action}>{renderNode(action, ctx, depth + 1)}</Fragment>)}
            </div>
          </div>;
        }
        const style: CSSProperties = {
          ...weightStyle,
          ...(typeof comp.justify === "string" && JUSTIFY_MAP[comp.justify] ? { justifyContent: JUSTIFY_MAP[comp.justify] } : {}),
          ...(typeof comp.align === "string" && ALIGN_MAP[comp.align] ? { alignItems: ALIGN_MAP[comp.align] } : {}),
        };
        return (
          <div className="a2ui-column" style={style} aria-label={a11yLabel} aria-live={a11yLive}>
            {renderChildren(comp.children, ctx, depth)}
          </div>
        );
      }
      case "List": {
        const dir = comp.direction === "horizontal" ? "horizontal" : "vertical";
        const style: CSSProperties = {
          ...weightStyle,
          ...(typeof comp.align === "string" && ALIGN_MAP[comp.align] ? { alignItems: ALIGN_MAP[comp.align] } : {}),
        };
        return (
          <div className={`a2ui-list ${dir}`} style={style} role="list" aria-label={a11yLabel}>
            {renderChildren(comp.children, ctx, depth)}
          </div>
        );
      }
      case "Card":
        return (
          <div className="a2ui-card" style={weightStyle} aria-label={a11yLabel}>
            {typeof comp.child === "string" ? renderNode(comp.child, ctx, depth + 1) : null}
          </div>
        );
      case "Divider": {
        const axis = comp.axis === "vertical" ? "vertical" : "horizontal";
        return <hr className={`a2ui-divider ${axis}`} aria-orientation={axis} />;
      }
      case "Button": {
        const compKey = scopedId(comp.id, ctx.scopePath);
        const variant = typeof comp.variant === "string" ? comp.variant : "default";
        const fnName = (comp.action as any)?.functionCall?.["@call"];
        const isClientNav = fnName === "openUrl" || fnName === "openSpace" || fnName === "copyToClipboard";
        const hasModalOpener = typeof ctx.modalOpener === "function";
        const checkErrs = evaluateChecks(comp, dataModel, ctx);
        const answered = !hasModalOpener && Boolean(a2uiActionReceipt(surface, comp.id, comp.action, ctx));
        const disabled =
          answered || (!hasModalOpener && conflictsWithHistory(comp.action)) ||
          (!isClientNav && !hasModalOpener && readOnly) ||
          (!hasModalOpener && !isClientNav && busyId !== null) ||
          checkErrs.length > 0;
        const templatedLabel = comp.labelTemplate !== undefined
          ? interpolateA2uiTemplate(resolveDynamicString(comp.labelTemplate, dataModel, ctx), dataModel, ctx).trim()
          : "";
        const childNode = !templatedLabel && typeof comp.child === "string"
          ? renderNode(comp.child, { ...ctx, modalOpener: undefined }, depth + 1, true)
          : null;
        const childTextFallback = typeof comp.child === "string"
          ? (() => {
              const c = byId.get(comp.child);
              return c?.component === "Text" ? resolveDynamicString(c.text, dataModel, ctx).trim() : "";
            })()
          : "";
        const resolvedLabelText = templatedLabel || childTextFallback;
        const confirmCfg = !hasModalOpener && !isNoopA2uiAction(comp.action)
          ? resolveActionConfirmConfig(
              { action: comp.action, label: resolvedLabelText, id: comp.id, confirm: comp.confirm },
              dataModel,
              ctx,
            )
          : null;
        const isConfirmArmed = Boolean(confirmCfg && armedConfirm[compKey] === "button");
        const optState = optimisticButtons[comp.id];
        const isSending = busyId === comp.id || optState === "sending";
        const isSent = !isSending && (answered || optState === "sent");
        const btnClass = `a2ui-btn ${variant}${isSending ? " is-optimistic is-sending" : isSent ? " is-optimistic is-sent" : ""}`;
        if (!disabled && isConfirmArmed && confirmCfg) {
          return (
            <div className={`a2ui-confirm-inline tone-${confirmCfg.tone}`} style={weightStyle} role="alertdialog" aria-label={confirmCfg.prompt}>
              <span className="a2ui-confirm-prompt">{confirmCfg.prompt}</span>
              <button
                type="button"
                className="a2ui-btn default a2ui-btn-sm"
                onClick={() =>
                  setArmedConfirm((prev) => {
                    const n = { ...prev };
                    delete n[compKey];
                    return n;
                  })
                }
              >
                {confirmCfg.cancelLabel}
              </button>
              <button
                type="button"
                className={`a2ui-btn primary a2ui-btn-sm tone-${confirmCfg.tone}`}
                disabled={disabled}
                onClick={() => {
                  setArmedConfirm((prev) => {
                    const n = { ...prev };
                    delete n[compKey];
                    return n;
                  });
                  if (!isNoopA2uiAction(comp.action)) void triggerAction(comp, comp.action, ctx);
                }}
              >
                {confirmCfg.confirmLabel}
              </button>
            </div>
          );
        }
        return (
          <button
            type="button"
            className={btnClass}
            style={weightStyle}
            disabled={disabled}
            aria-label={a11yLabel || resolvedLabelText || undefined}
            aria-busy={isSending || undefined}
            onClick={() => {
              if (ctx.modalOpener && ctx.suppressTriggerAction) {
                ctx.modalOpener();
                return;
              }
              if (confirmCfg) {
                setArmedConfirm((prev) => ({ ...prev, [compKey]: "button" }));
                return;
              }
              if (ctx.modalOpener) ctx.modalOpener();
              if (!isNoopA2uiAction(comp.action)) void triggerAction(comp, comp.action, ctx);
            }}
          >
            {isSending && <span className="a2ui-btn-spinner" aria-hidden="true" />}
            {isSent && <Check size={13} className="a2ui-btn-check" aria-hidden="true" />}
            {copiedId === comp.id ? "Copied" : templatedLabel || childNode || "Action"}
          </button>
        );
      }
      case "TextField": {
        const label = resolveDynamicString(comp.label, dataModel, ctx);
        const field = a2uiAnswerField(comp, "value", dataModel, ctx);
        const value = resolveDynamicString(field.value, dataModel, ctx);
        const placeholder = comp.placeholder !== undefined ? resolveDynamicString(comp.placeholder, dataModel, ctx) : "";
        const variant = typeof comp.variant === "string" ? comp.variant : "shortText";
        const pointer = variant === "obscured" ? boundPathOf(comp.value, ctx.scopePath) : field.path;
        const checkErrs = evaluateChecks(comp, dataModel, ctx);
        return (
          <label className="a2ui-field" style={weightStyle}>
            <span className="a2ui-field-label">{label}</span>
            {variant === "longText" ? (
              <textarea
                className="a2ui-textarea"
                value={value}
                placeholder={placeholder}
                disabled={readOnly}
                aria-label={a11yLabel || label}
                onChange={(e) => updatePointer(pointer, e.target.value)}
              />
            ) : (
              <input
                className="a2ui-input"
                type={variant === "number" ? "number" : variant === "obscured" ? "password" : "text"}
                value={value}
                placeholder={placeholder}
                disabled={readOnly}
                aria-label={a11yLabel || label}
                onChange={(e) => updatePointer(pointer, e.target.value)}
              />
            )}
            {checkErrs.length > 0 && <span className="a2ui-check-error">{checkErrs[0]}</span>}
          </label>
        );
      }
      case "CheckBox": {
        const label = resolveDynamicString(comp.label, dataModel, ctx);
        const { path: pointer, value } = a2uiAnswerField(comp, "value", dataModel, ctx);
        const checked = resolveDynamicBoolean(value, dataModel, ctx);
        const checkErrs = evaluateChecks(comp, dataModel, ctx);
        return (
          <div className="a2ui-field" style={weightStyle}>
            <label className={`a2ui-checkbox${checked ? " is-checked" : ""}`}>
              <input
                type="checkbox"
                className="a2ui-checkbox-input"
                checked={checked}
                disabled={readOnly}
                aria-label={a11yLabel || label}
                onChange={(e) => persistPointerPatch(pointer, e.target.checked)}
              />
              <span className="a2ui-checkbox-box" aria-hidden="true">
                <svg className="a2ui-checkbox-mark" viewBox="0 0 12 12" fill="none">
                  <path d="M2.2 6.2L4.8 8.8L9.8 3.4" />
                </svg>
              </span>
              <span className="a2ui-checkbox-label">{label}</span>
            </label>
            {checkErrs.length > 0 && <span className="a2ui-check-error">{checkErrs[0]}</span>}
          </div>
        );
      }
      case "ChoicePicker": {
        const label = comp.label !== undefined ? resolveDynamicString(comp.label, dataModel, ctx) : "";
        const { path: pointer, value } = a2uiAnswerField(comp, "value", dataModel, ctx);
        const selected = resolveDynamicStringList(value, dataModel, ctx);
        const multiple = comp.variant === "multipleSelection";
        const displayStyle = comp.displayStyle === "chips" ? "chips" : "checkbox";
        const options = Array.isArray(comp.options) ? (comp.options as Array<{ label: unknown; value: string }>) : [];
        const filterText = (choiceFilter[comp.id] || "").trim().toLowerCase();
        const filtered = filterText
          ? options.filter((o) => resolveDynamicString(o.label, dataModel, ctx).toLowerCase().includes(filterText))
          : options;
        const toggle = (val: string) => {
          if (readOnly) return;
          const next = multiple
            ? selected.includes(val)
              ? selected.filter((s) => s !== val)
              : [...selected, val]
            : [val];
          persistPointerPatch(pointer, next);
        };
        const checkErrs = evaluateChecks(comp, dataModel, ctx);
        return (
          <fieldset className="a2ui-field" style={{ border: 0, padding: 0, margin: 0, ...weightStyle }}>
            {label && <legend className="a2ui-field-label">{label}</legend>}
            {comp.filterable === true && (
              <input
                type="search"
                className="a2ui-input"
                placeholder="Filter options…"
                value={choiceFilter[comp.id] || ""}
                onChange={(e) => setChoiceFilter((prev) => ({ ...prev, [comp.id]: e.target.value }))}
              />
            )}
            <div className={`a2ui-choices ${displayStyle}`}>
              {filtered.map((opt) => {
                const optLabel = resolveDynamicString(opt.label, dataModel, ctx);
                const isSelected = selected.includes(opt.value);
                if (displayStyle === "chips") {
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className={"a2ui-chip" + (isSelected ? " selected" : "")}
                      aria-pressed={isSelected}
                      disabled={readOnly}
                      onClick={() => toggle(opt.value)}
                    >
                      {optLabel}
                    </button>
                  );
                }
                return (
                  <label key={opt.value} className={`a2ui-checkbox a2ui-choice-item${isSelected ? " is-selected" : ""}`}>
                    <input
                      type={multiple ? "checkbox" : "radio"}
                      className="a2ui-checkbox-input"
                      name={`${surface.surfaceId}-${comp.id}`}
                      checked={isSelected}
                      disabled={readOnly}
                      onChange={() => toggle(opt.value)}
                    />
                    <span className={`a2ui-checkbox-box${multiple ? "" : " is-radio"}`} aria-hidden="true">
                      {multiple ? (
                        <svg className="a2ui-checkbox-mark" viewBox="0 0 12 12" fill="none">
                          <path d="M2.2 6.2L4.8 8.8L9.8 3.4" />
                        </svg>
                      ) : (
                        <span className="a2ui-radio-dot" />
                      )}
                    </span>
                    <span className="a2ui-choice-label">{optLabel}</span>
                  </label>
                );
              })}
            </div>
            {checkErrs.length > 0 && <span className="a2ui-check-error">{checkErrs[0]}</span>}
          </fieldset>
        );
      }
      case "Slider": {
        const label = comp.label !== undefined ? resolveDynamicString(comp.label, dataModel, ctx) : "";
        const min = typeof comp.min === "number" ? comp.min : 0;
        const max = typeof comp.max === "number" ? comp.max : 100;
        const { path: pointer, value } = a2uiAnswerField(comp, "value", dataModel, ctx);
        const val = resolveDynamicNumber(value, dataModel, ctx);
        const step = typeof comp.steps === "number" && comp.steps > 0 ? (max - min) / comp.steps : "any";
        const checkErrs = evaluateChecks(comp, dataModel, ctx);
        return (
          <label className="a2ui-field" style={weightStyle}>
            <div className="a2ui-slider-head">
              <span className="a2ui-field-label">{label}</span>
              <span className="a2ui-text caption">{val}</span>
            </div>
            <input
              type="range"
              className="a2ui-slider"
              min={min}
              max={max}
              step={step}
              value={val}
              disabled={readOnly}
              aria-label={a11yLabel || label}
              onChange={(e) => updatePointer(pointer, Number(e.target.value))}
            />
            {checkErrs.length > 0 && <span className="a2ui-check-error">{checkErrs[0]}</span>}
          </label>
        );
      }
      case "DateTimeInput": {
        const label = comp.label !== undefined ? resolveDynamicString(comp.label, dataModel, ctx) : "";
        const { path: pointer, value } = a2uiAnswerField(comp, "value", dataModel, ctx);
        const val = resolveDynamicString(value, dataModel, ctx);
        const enableDate = comp.enableDate === true;
        const enableTime = comp.enableTime === true;
        const inputType = enableDate && enableTime ? "datetime-local" : enableTime ? "time" : "date";
        const min = comp.min !== undefined ? resolveDynamicString(comp.min, dataModel, ctx) : undefined;
        const max = comp.max !== undefined ? resolveDynamicString(comp.max, dataModel, ctx) : undefined;
        const checkErrs = evaluateChecks(comp, dataModel, ctx);
        return (
          <label className="a2ui-field" style={weightStyle}>
            {label && <span className="a2ui-field-label">{label}</span>}
            <input
              type={inputType}
              className="a2ui-input"
              value={val}
              min={min || undefined}
              max={max || undefined}
              disabled={readOnly}
              aria-label={a11yLabel || label || "Date and time"}
              onChange={(e) => updatePointer(pointer, e.target.value)}
            />
            {checkErrs.length > 0 && <span className="a2ui-check-error">{checkErrs[0]}</span>}
          </label>
        );
      }
      case "Tabs": {
        const tabs = Array.isArray(comp.tabs) ? (comp.tabs as Array<{ title: unknown; child: string }>) : [];
        const activeIdx = Math.min(tabSelection[comp.id] ?? 0, Math.max(0, tabs.length - 1));
        const activeTab = tabs[activeIdx];
        return (
          <div className="a2ui-column" style={weightStyle}>
            <div className="a2ui-tabs-bar" role="tablist" aria-label={a11yLabel || "Tabs"}>
              {tabs.map((tab, idx) => (
                <button
                  key={idx}
                  type="button"
                  role="tab"
                  aria-selected={idx === activeIdx}
                  className={"a2ui-tab" + (idx === activeIdx ? " active" : "")}
                  onClick={() => setTabSelection((prev) => ({ ...prev, [comp.id]: idx }))}
                >
                  {resolveDynamicString(tab.title, dataModel, ctx)}
                </button>
              ))}
            </div>
            {activeTab && (
              <div className="a2ui-tab-panel" role="tabpanel">
                {renderNode(activeTab.child, ctx, depth + 1)}
              </div>
            )}
          </div>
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
        const modalBackdrop = isOpen && !inChat ? (
          <div
            className="a2ui-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={a11yLabel || "Dialog"}
            onClick={(e) => {
              if (e.target === e.currentTarget) setOpenModalId(null);
            }}
          >
            <div className="a2ui-modal-dialog">
              <button
                type="button"
                className="a2ui-modal-close"
                aria-label="Close dialog"
                onClick={() => setOpenModalId(null)}
              >
                <X size={15} aria-hidden="true" />
              </button>
              <div className="a2ui-modal-body">{renderNode(contentId, contentCtx, depth + 1)}</div>
            </div>
          </div>
        ) : null;
        const portal = inChat && isOpen
          ? <FrostSheet title={a11yLabel || "Dialog"} close={() => setOpenModalId(null)}>
              <div className="a2ui-modal-body">{renderNode(contentId, contentCtx, depth + 1)}</div>
            </FrostSheet>
          : modalBackdrop && typeof document !== "undefined" && document.body
            ? createPortal(modalBackdrop, surfaceRoot.current?.closest("dialog[open]") ?? document.body)
            : modalBackdrop;
        return (
          <div style={weightStyle}>
            {triggerComp?.component === "Button" ? (
              renderNode(triggerId, triggerCtx, depth + 1)
            ) : (
              <div onClick={openModal} style={{ display: "inline-block" }}>
                {renderNode(triggerId, triggerCtx, depth + 1)}
              </div>
            )}
            {portal}
          </div>
        );
      }
      default:
        return (
          <div className="a2ui-placeholder" aria-label={a11yLabel}>
            Unsupported component: {comp.component}
          </div>
        );
    }
  }

  if (localCard && onAction) return localCard(id => renderNode(id, { scopePath: "" }, 0), error, setError);
  if (panel && readOnly) return renderNode(rootRenderId, { scopePath: "" }, 0);
  const content = (
    <section
      className={`a2ui-surface${isFramelessRoot ? " is-frameless" : ""}${preview ? " a2ui-surface-preview" : ""}`}
      data-card-capture="true"
      data-card-title={surface.surfaceId}
      ref={surfaceRoot}
      data-frameless={isFramelessRoot ? "true" : undefined}
      data-a2ui-preview={preview ? "true" : undefined}
      aria-label={rootA11yLabel || `Interactive UI ${surface.surfaceId}`}
    >
      {historyFallback ?? renderNode(rootRenderId, { scopePath: "" }, 0)}
      {!preview && surface.state === "dispatched" && (
        <div className="a2ui-status-row">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <CheckCircle2 size={14} aria-hidden="true" />
            Dispatched to {surface.dispatchedBotName || "bot"}
          </span>
          {surface.dispatchedChatId && openChat && (
            <button type="button" className="a2ui-btn" onClick={() => openChat(surface.dispatchedChatId!)}>
              Open chat <ArrowUpRight size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      {preview && previewNotice && (
        <p className="a2ui-preview-notice" role="status">
          {previewNotice}
        </p>
      )}
      {error && (
        <p className="a2ui-error" role="alert">
          {error}
        </p>
      )}
      {wayOut}
    </section>
  );
  if (!needsResponse) return withWallet(content);
  const title = rootA11yLabel || summarizeA2uiSurface({ ...surface, dataModel }).lines[0] || (checkout ? "Checkout" : "Interactive card");
  return withWallet(<FrostCard title={title} liveId={`surface:${surface.surfaceId}`} key={surface.surfaceId} onMinimize={() => {
    setOpenModalId(null);
    setOpenOptionSheetId(null);
    setArmedConfirm({});
  }}>{content}</FrostCard>);
}
