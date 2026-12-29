// Choices that belong to this phone, not to the computer: how the app looks and feels.
import { keep, readKept } from "@/state/keep";
import { preferenceWrites } from "./preferenceWrites";
import { tabletAtStart } from "./tabletAtStart";
import { create } from "zustand";
import { type BackdropId, DEFAULT_BACKDROP, isBackdrop } from "@/ui/backdrops";
import { type ThinkingStyle, thinkingStyleOf } from "../features/models/thinkingScene";
import { cleanPicks, type ModelPicks } from "../../../desktop/src/shared/modelPicker";
import { DEFAULT_FONT, FONT_IDS, type FontId } from "@/ui/fonts";
import { DEFAULT_THEME, THEMES } from "@/ui/themes";
import { TEXT_SIZE_DEFAULT } from "@/ui/textSize";
import { normalizeAgentBubbleColor } from "@/features/chat/agentBubble";
import { cleanSavedFilters, isSwimlaneMode, type SavedTaskFilter, type SwimlaneMode } from "@/features/work/factory";
import { type KeptPrimary, readPrimaries } from "@/features/bots/primaries";
import { DEFAULT_AVATAR_ANIMATIONS, readAvatarAnimations } from "./avatarPrefs";

const KEY = "botkins.prefs.v1";

export type Prefs = {
  /** Follow the phone, or always light or dark. */
  mode: "system" | "light" | "dark";
  /** The theme used in light mode, and the one used in dark mode (ids from @/ui/themes). */
  lightTheme: string;
  darkTheme: string;
  /** Optional action palette for this phone. Empty follows the light or dark theme. */
  accentTheme?: string;
  /** The person picked a theme themselves. Until then the app wears the default one, whatever was saved. */
  themePicked: boolean;
  /** The backdrop behind screens so Liquid Glass surfaces refract color or texture. */
  backdrop: BackdropId;
  thinkingStyle: ThinkingStyle;
  /** The body text size, 13 to 20. The whole type scale follows it. */
  textSize: number;
  /** The person picked a text size themselves. Until then the app reads at the default size, whatever was saved. */
  textSizePicked: boolean;
  /** The font the app is read in (ids from @/ui/fonts). */
  font: FontId;
  /** The person picked a font themselves. Until then the app wears the default one (the phone's own), whatever was saved. */
  fontPicked: boolean;
  /** The height of buttons, fields, chips and rows. */
  controlSize: "compact" | "regular" | "large";
  haptics: boolean;
  /** What Home shows for people with bots (src/app/face.tsx). */
  homeScreen: "primary" | "faces" | "bots";
  homeScreenPicked?: boolean;
  /** Motion for bot avatars on this phone. Missing in older saved choices means off. */
  avatarAnimations: boolean;
  /** Whether Today is open on Home. */
  todayOpen: boolean;
  favoriteModels?: string[];
  /** The models set on this phone lately, each with when and at which level: the picker's quick picks. */
  modelPicks?: ModelPicks;
  /** What the Marketplace tab showed last: apps (Composio) or plugins. */
  /** Notices shown one time and closed (a plugin the computer switched off): one key for each computer, plugin and place. */
  toldNotices: string[];
  /** The bot /main shows: the one last opened from Home. None, or one that is gone: the primary bot. */
  homeBot: string | null;
  /** Display order for each person and computer, or their unified view. */
  carouselOrders: Record<string, string[]>;
  /** Section fingerprints for each computer and person on this phone. Independent of bots' own Hide flags. */
  hiddenBotSections: string[];
  /** The order of the old Inbox's bots. Nothing reads it; it is kept because every save writes these choices whole. */
  inboxOrders: Record<string, string[]>;
  /** Local, viewer-scoped event fingerprints. Clearing an update never changes its source. */
  inboxCleared: string[];
  /** Today's hidden decision rounds on this phone. No titles, answers or host requests. */
  inboxDismissed?: { day: number; refs: string[] };
  /** The spaces whose panels show open on the space's page. Every other space shows them as cards. */
  openSpaces: string[];
  /** Apps pinned in Spaces. Offline and inaccessible ones stay saved but are never shown. */
  homePanels: PanelPin[];
  computerOrder: string[];
  primaryHost: string | null;
  /** The order of the chips over the Chats list ("all", "unread", "running", "section:<id>"). The first opens when Chats does. Empty: the usual order. */
  chatChipOrder: string[];
  /** The person's saved task filters, synced with the computer as `settings.taskFilters` ("task-factory-v1"). */
  taskFilters: SavedTaskFilter[];
  /** The Tasks Board's swimlanes on this phone. */
  taskSwimlanes: SwimlaneMode;
  /** Operate bots from all connected computers together in one unified view. */
  unifiedHosts: boolean;
  /** Paired computer serverIds opted out of unified mode. */
  excludedUnifiedHosts: string[];
  /** Target computer for host-scoped settings while unified mode is active. */
  settingsHost: string | null;
  /** How agent replies render in chat: directly on the canvas or inside message bubbles. */
  agentMessages: "canvas" | "bubbles";
  /** Default bubble fill for agent replies ("theme" or #rrggbb). */
  agentBubbleColor: string;
  /** On iPad/wide Threads: auto-close the side menu when selecting a chat, or keep it open in sticky mode. */
  threadsMenuMode: "auto-close" | "sticky";
  /** Saved user-dragged width (in points) for the Threads side menu on iPad; null uses the default width. */
  threadsMenuWidth: number | null;
  /** The Botkin that Start session on the Apple Watch talks to, for each computer (serverId → bot id). Missing: the first visible bot. */
  watchPrimary: Record<string, string>;
  /** Opening Botkins in CarPlay starts a talk with the main bot. Off: it opens on the team and waits for a tap. */
  carListens: boolean;
  /** What this phone last knew of the person's primary bot, for each computer and person: a bot that is gone is asked about, never quietly replaced. */
  primaries?: Record<string, KeptPrimary>;
};
export type PanelPin = { spaceId: string; panelId: string };
const defaults: Prefs = { mode: "system", lightTheme: DEFAULT_THEME, darkTheme: DEFAULT_THEME, themePicked: false, backdrop: DEFAULT_BACKDROP, thinkingStyle: "bands", textSize: TEXT_SIZE_DEFAULT, textSizePicked: false, font: DEFAULT_FONT, fontPicked: false, controlSize: "regular", haptics: true, homeScreen: tabletAtStart ? "primary" : "bots", homeScreenPicked: false, avatarAnimations: DEFAULT_AVATAR_ANIMATIONS, todayOpen: true, toldNotices: [], homeBot: null, carouselOrders: {}, hiddenBotSections: [], inboxOrders: {}, inboxCleared: [], openSpaces: [], homePanels: [], computerOrder: [], primaryHost: null, chatChipOrder: [], taskFilters: [], taskSwimlanes: "none", unifiedHosts: false, excludedUnifiedHosts: [], settingsHost: null, agentMessages: "canvas", agentBubbleColor: "theme", threadsMenuMode: "auto-close", threadsMenuWidth: null, watchPrimary: {}, carListens: true };

export const usePrefs = create<Prefs>(() => defaults);
export const usePrefsReady = create<boolean>(() => false);

/** The text size everyone had before the default went up a step. It was saved for everyone, so by itself it doesn't show a choice. */
const OLD_DEFAULT_TEXT_SIZE = 16;
const MODES: Prefs["mode"][] = ["system", "light", "dark"];
const OLD_DEFAULT = "botkins";
const OLD_DEFAULT_FONT = "botkins";
const CONTROL_SIZES: Prefs["controlSize"][] = ["compact", "regular", "large"];
const isId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 100;
const ids = (saved: unknown) => (Array.isArray(saved) ? saved.filter(isId).slice(0, 200) : []);
const isTheme = (id: unknown): id is string => typeof id === "string" && THEMES.some((theme) => theme.id === id);

function botOrders(saved: unknown): Record<string, string[]> {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  return Object.fromEntries(Object.entries(saved).filter(([key]) => key.length <= 240).map(([key, list]) =>
    [key, Array.isArray(list) ? [...new Set(list.filter((id): id is string => typeof id === "string" && id.length <= 350))] : []]));
}

function fingerprints(value: unknown) {
  return Array.isArray(value) ? [...new Set(value.filter((key): key is string => typeof key === "string" && /^[0-9a-f]{32}$/.test(key)))] : [];
}

/** Saved choices, checked one by one; anything unknown falls back to its default. Reads the old `appearance` too. */
export function readPrefs(saved: Record<string, unknown>): Prefs {
  const dismissed = saved.inboxDismissed as Partial<NonNullable<Prefs["inboxDismissed"]>> | undefined;
  const mode = saved.mode ?? saved.appearance;
  // Older builds stored Faces and later Main chat for everyone. Bots before
  // the choice marker was introduced could only have been a deliberate pick.
  const home = saved.homeScreen === "bots" && saved.homeScreenPicked !== false ? "bots"
    : saved.homeScreenPicked === true && (saved.homeScreen === "primary" || saved.homeScreen === "faces") ? saved.homeScreen : undefined;
  // A saved size counts when the person picked it. Before that was recorded, the old default (16)
  // was saved for everyone, so only another size shows a choice was made.
  const savedSize = typeof saved.textSize === "number" && Number.isFinite(saved.textSize) ? Math.max(13, Math.min(20, Math.round(saved.textSize))) : null;
  const sizePicked = savedSize !== null && (saved.textSizePicked === true || (saved.textSizePicked !== false && savedSize !== OLD_DEFAULT_TEXT_SIZE));
  // A saved theme counts when the person picked it. Before that was recorded, the old default
  // ("botkins") was saved for everyone, so only another theme shows a choice was made.
  const picked = saved.themePicked === true;
  const theme = (id: unknown) => (isTheme(id) && (picked || id !== OLD_DEFAULT) ? id : DEFAULT_THEME);
  const legacyTheme = [saved.lightTheme, saved.darkTheme].some(id => isTheme(id) && id !== OLD_DEFAULT);
  return {
    mode: MODES.includes(mode as Prefs["mode"]) ? (mode as Prefs["mode"]) : defaults.mode,
    lightTheme: theme(saved.lightTheme),
    darkTheme: theme(saved.darkTheme),
    accentTheme: isTheme(saved.accentTheme) ? saved.accentTheme : undefined,
    themePicked: picked || (saved.themePicked !== false && legacyTheme),
    backdrop: isBackdrop(saved.backdrop) ? saved.backdrop : defaults.backdrop,
    thinkingStyle: thinkingStyleOf(saved.thinkingStyle),
    textSize: sizePicked ? savedSize : defaults.textSize,
    textSizePicked: sizePicked,
    // A saved font counts when the person picked it. Before that was recorded, the old default
    // (the kit's pairing) was saved for everyone, so only another font shows a choice was made.
    font: FONT_IDS.includes(saved.font as FontId) && (saved.fontPicked === true || saved.font !== OLD_DEFAULT_FONT) ? (saved.font as FontId) : defaults.font,
    fontPicked: saved.fontPicked === true || (saved.fontPicked !== false && FONT_IDS.includes(saved.font as FontId) && saved.font !== OLD_DEFAULT_FONT),
    controlSize: CONTROL_SIZES.includes(saved.controlSize as Prefs["controlSize"]) ? (saved.controlSize as Prefs["controlSize"]) : defaults.controlSize,
    haptics: typeof saved.haptics === "boolean" ? saved.haptics : defaults.haptics,
    homeScreen: home ?? defaults.homeScreen,
    homeScreenPicked: home !== undefined,
    avatarAnimations: readAvatarAnimations(saved.avatarAnimations),
    todayOpen: typeof saved.todayOpen === "boolean" ? saved.todayOpen : defaults.todayOpen,
    toldNotices: Array.isArray(saved.toldNotices) ? saved.toldNotices.filter((key): key is string => typeof key === "string" && key.length <= 700).slice(-400) : defaults.toldNotices,
    carouselOrders: botOrders(saved.carouselOrders),
    hiddenBotSections: fingerprints(saved.hiddenBotSections),
    inboxOrders: botOrders(saved.inboxOrders),
    inboxCleared: fingerprints(saved.inboxCleared),
    inboxDismissed: dismissed?.day === new Date().setHours(0, 0, 0, 0) && Array.isArray(dismissed.refs)
      ? { day: dismissed.day, refs: fingerprints(dismissed.refs) } : undefined,
    carListens: saved.carListens !== false,
    homeBot: isId(saved.homeBot) ? saved.homeBot : null,
    openSpaces: ids(saved.openSpaces),
    computerOrder: ids(saved.computerOrder),
    chatChipOrder: ids(saved.chatChipOrder),
    taskFilters: cleanSavedFilters(saved.taskFilters),
    taskSwimlanes: isSwimlaneMode(saved.taskSwimlanes) ? saved.taskSwimlanes : "none",
    primaryHost: isId(saved.primaryHost) ? saved.primaryHost : null,
    unifiedHosts: saved.unifiedHosts === true,
    excludedUnifiedHosts: ids(saved.excludedUnifiedHosts),
    settingsHost: isId(saved.settingsHost) ? saved.settingsHost : null,
    homePanels: Array.isArray(saved.homePanels) ? saved.homePanels.filter((pin): pin is PanelPin => !!pin && isId((pin as PanelPin).spaceId) && isId((pin as PanelPin).panelId)).map(({ spaceId, panelId }) => ({ spaceId, panelId })).slice(0, 24) : defaults.homePanels,
    favoriteModels: Array.isArray(saved.favoriteModels) ? saved.favoriteModels.filter((key): key is string => typeof key === "string" && key.length <= 1024) : undefined,
    modelPicks: cleanPicks(saved.modelPicks),
    agentMessages: saved.agentMessages === "bubbles" ? "bubbles" : defaults.agentMessages,
    agentBubbleColor: normalizeAgentBubbleColor(saved.agentBubbleColor),
    threadsMenuMode: saved.threadsMenuMode === "sticky" ? "sticky" : defaults.threadsMenuMode,
    threadsMenuWidth:
      typeof saved.threadsMenuWidth === "number" && Number.isFinite(saved.threadsMenuWidth) && saved.threadsMenuWidth > 0
        ? Math.round(Math.max(200, Math.min(600, saved.threadsMenuWidth)))
        : defaults.threadsMenuWidth,
    primaries: readPrimaries(saved.primaries),
    watchPrimary: saved.watchPrimary && typeof saved.watchPrimary === "object" && !Array.isArray(saved.watchPrimary)
      ? Object.fromEntries(Object.entries(saved.watchPrimary).filter(([host, bot]) => isId(host) && isId(bot)).slice(0, 50)) as Record<string, string>
      : {},
  };
}

/** Choices this version doesn't have, such as the old tab bar and start screen. They are written back as they were, so another version finds them. */
let others: Record<string, unknown> = {};

export async function loadPrefs() {
  try {
    const saved = await readKept(KEY);
    if (saved) {
      const kept = JSON.parse(saved) as Record<string, unknown>;
      // A previous version could re-save a legacy Bots pick with a false marker.
      // This version omits automatic Home values on disk.
      if (kept.homeScreen === "bots" && kept.homeScreenPicked === false) kept.homeScreenPicked = true;
      const read = readPrefs(kept);
      others = Object.fromEntries(Object.entries(kept).filter(([key]) => !(key in read)));
      writes.hydrate(read);
    }
    usePrefsReady.setState(true);
  } catch {
    // Unreadable choices fall back to the defaults.
  }
}

type PrefsPatchListener = (patch: Partial<Prefs>, before: Prefs) => void;
const patchListeners = new Set<PrefsPatchListener>();
export function onPrefsPatch(listener: PrefsPatchListener) {
  patchListeners.add(listener);
  return () => {
    patchListeners.delete(listener);
  };
}
// Don't turn a layout default into a saved choice when an unrelated setting changes.
const writes = preferenceWrites(usePrefs, value => keep(KEY, JSON.stringify({
  ...others, ...value, homeScreen: value.homeScreenPicked ? value.homeScreen : undefined,
})), (patch, before) => {
  for (const listener of patchListeners) listener(patch, before);
});
export const setPrefs: typeof writes.write = writes.write;
