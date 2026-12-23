import { readFileSync } from "node:fs";
import { orchestrationRules } from './orchestration.mjs';
import { backgroundField } from "./startup.mjs";
import { defaultQuickChat, quickChatField } from "./quick-chat.mjs";
import { defaultHoldDictate, holdDictateField } from "./hold-dictate.mjs";
import { defaultDock, dockField, savedDock } from "./dock.mjs";
import { DEFAULT_HARNESS, EARLIER_DEFAULT_HARNESS, HARNESSES, harnessField } from "./harness/index.mjs";
import { DEFAULT_HARNESS_ENGINE, LEGACY_HARNESS_ENGINE, normalizeHarnessEngine } from "./harness/engines.mjs";
import { AUTO_SUMMARIZE_DEFAULT, autoSummarizeField } from "./summaries.mjs";
import { maxChangesField } from "./hill-climber.mjs";
import { defaultProactive, proactiveField } from "./proactive-settings.mjs";
import { taskLimitField } from "./task-limits.mjs";
import { replyLimitField } from "./host-capacity.mjs";
import { defaultWorkspacePrune, workspacePruneField } from "./workspace-prune.mjs";
import { validateExtraChromiumArgs } from "./browser/chromium.mjs";
import {
  DEFAULT_TOOL_LOADING,
  TOOL_LOADING_VALUES,
  toolLoadingField,
} from "./tool-defer.mjs";
import { carouselOrderField, chatChipOrderField, chatDisplayField, DEFAULT_CHAT_DISPLAY, OLD_THINKING_STYLES, THINKING_STYLES, usageViewsField } from "./link/settings-sync.mjs";
import { taskFiltersField } from "./link/task-factory.mjs";
import { BACKGROUND_SYNC_MAC_SOURCES, backgroundSyncField, defaultBackgroundSync } from "./background-sync.mjs";
import { normalizeRecordTypes } from "./link/proactive-rules.mjs";
import { DEFAULT_TIMEZONES, timezonesField } from "./time-location.mjs";

export { DEFAULT_TOOL_LOADING, TOOL_LOADING_VALUES, toolLoadingField };
/** The model meter's choices (Settings › General › Advanced). */
export const MODEL_METER_VALUES = ["auto", "on", "off"];
/** Continuity prompt-part injection kill switch (spec §5.3 / §11). */
export const CONTINUITY_PARTS_VALUES = ["on", "off"];
export { DEFAULT_HARNESS_ENGINE, HARNESS_ENGINE_VALUES, normalizeHarnessEngine } from "./harness/engines.mjs";
/** Only the earlier move to Botkins changes defaults. Renaming values must not rerun it. */
export const HARNESS_DEFAULTS_VERSION = 1;
export const HARNESS_MIGRATION_NOTICE = "The Botkins harness is now the default. You can switch back in Settings > Harness.";

/** Validates a saved harness migration notice object; returns undefined when absent or malformed. */
export function validHarnessMigrationNotice(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (!Number.isInteger(value.version) || value.version <= 0) return undefined;
  return {
    version: value.version,
    ...(typeof value.fromHarness === "string" && { fromHarness: value.fromHarness }),
    ...(typeof value.fromEngine === "string" && { fromEngine: normalizeHarnessEngine(value.fromEngine) ?? value.fromEngine }),
    ...(typeof value.toHarness === "string" && { toHarness: value.toHarness }),
    ...(typeof value.toEngine === "string" && { toEngine: normalizeHarnessEngine(value.toEngine) ?? value.toEngine }),
    ...(typeof value.at === "number" && Number.isFinite(value.at) && { at: value.at }),
  };
}

/**
 * Normalizes a workspace's harness and engine settings on load before the defaults migration runs.
 * - New workspaces start on Botkins with both pick flags false, current defaults version, and no notice.
 * - Existing workspaces infer legacy pick flags cleanly:
 *   - harnessPicked: explicit boolean, else any saved harness other than legacy "copilot" counts as picked.
 *   - harnessEnginePicked: preserve the flag. When absent, honor a saved selection rather than
 *     silently promoting an older workspace that explicitly saved the Pi-based engine.
 */
export function resolveLoadedHarnessSettings(saved = {}, { isNew = false } = {}) {
  if (isNew) {
    return {
      harness: DEFAULT_HARNESS,
      harnessPicked: false,
      harnessEngine: DEFAULT_HARNESS_ENGINE,
      harnessEnginePicked: false,
      harnessDefaultsVersion: HARNESS_DEFAULTS_VERSION,
      harnessMigrationNotice: undefined,
    };
  }
  const savedVersion = Number.isInteger(saved?.harnessDefaultsVersion) && saved.harnessDefaultsVersion >= 0
    ? saved.harnessDefaultsVersion
    : 0;
  const savedEngine = normalizeHarnessEngine(saved?.harnessEngine);
  // A partial snapshot may contain only the built-in selection. An explicit
  // standalone provider always takes precedence over the inactive engine setting.
  const savedHarness = saved?.harness ?? (savedEngine && DEFAULT_HARNESS);
  const harnessEnginePicked =
    typeof saved?.harnessEnginePicked === "boolean"
      ? saved.harnessEnginePicked
      : savedEngine !== undefined;
  if (savedHarness === "omp") {
    // Retired OMP moves to DEFAULT_HARNESS ("botkins"), leaving engine promotion to workspace.mjs's
    // availability check so unsupported hosts can run Botkins legacy and upgrade later.
    return {
      harness: DEFAULT_HARNESS,
      harnessPicked: false,
      harnessEngine: harnessEnginePicked && savedEngine
        ? savedEngine
        : savedVersion < HARNESS_DEFAULTS_VERSION
          ? LEGACY_HARNESS_ENGINE
          : DEFAULT_HARNESS_ENGINE,
      harnessEnginePicked,
      harnessDefaultsVersion: savedVersion,
      harnessMigrationNotice: undefined,
      ompMigrated: true,
    };
  }
  const harnessPicked =
    typeof saved?.harnessPicked === "boolean"
      ? saved.harnessPicked
      : HARNESSES.includes(savedHarness) && savedHarness !== "copilot";
  const harness = harnessPicked
    ? harnessField(savedHarness)
    : HARNESSES.includes(savedHarness) && savedHarness !== "copilot"
      ? savedHarness
      : EARLIER_DEFAULT_HARNESS;

  // Deliberate non-Botkins workspaces keep whatever engine they saved, or resolve missing engine to the new default.
  // Before v1, unpicked workspaces without a saved engine ran on Botkins legacy.
  const keepEarlierEngineFallback =
    savedVersion < HARNESS_DEFAULTS_VERSION && !(harnessPicked && harness !== DEFAULT_HARNESS);
  const harnessEngine =
    savedEngine ?? (keepEarlierEngineFallback ? LEGACY_HARNESS_ENGINE : DEFAULT_HARNESS_ENGINE);

  // A pre-v1 file with a saved engine alias must not trigger a second migration
  // on this load. A false pick flag stays false. The separate v1 upgrade still
  // applies to workspaces without a stored selection and unavailable-host retries.
  const renamed = harness === DEFAULT_HARNESS && savedEngine && savedEngine !== saved.harnessEngine;
  const harnessMigrationNotice = validHarnessMigrationNotice(saved?.harnessMigrationNotice);
  return {
    harness,
    harnessPicked,
    harnessEngine,
    harnessEnginePicked,
    harnessDefaultsVersion: renamed ? Math.max(savedVersion, 1) : savedVersion,
    harnessMigrationNotice,
    ompMigrated: saved?.ompMigrated === true,
  };
}

/**
 * Decides what the v1 harness/engine defaults migration should do for normalized settings:
 *   "done"    already at or beyond HARNESS_DEFAULTS_VERSION
 *   "stamp"   deliberate choice or already on Botkins; advance version without moving or showing a notice
 *   "migrate" defaulted workspace eligible to move to Botkins once available on this platform
 */
export function harnessDefaultsMigrationState(settings) {
  const version = Number.isInteger(settings?.harnessDefaultsVersion) ? settings.harnessDefaultsVersion : 0;
  if (version >= HARNESS_DEFAULTS_VERSION) return "done";
  const harness = harnessField(settings?.harness);
  const harnessPicked = settings?.harnessPicked === true;
  const engine = normalizeHarnessEngine(settings?.harnessEngine) ?? LEGACY_HARNESS_ENGINE;
  const enginePicked = settings?.harnessEnginePicked === true;

  if (harnessPicked && harness !== DEFAULT_HARNESS) return "stamp";
  if (harness === DEFAULT_HARNESS) {
    if (engine === DEFAULT_HARNESS_ENGINE || enginePicked) return "stamp";
    return "migrate";
  }
  return "migrate";
}

/**
 * Applies the one-time v1 defaults migration once the Botkins harness is available.
 * Records harnessMigrationNotice only when the workspace actually moved.
 */
export function applyHarnessDefaultsMigration(settings, { now = Date.now() } = {}) {
  const fromHarness = settings.harness;
  const fromEngine = settings.harnessEngine;
  settings.harness = DEFAULT_HARNESS;
  if (settings.harnessEnginePicked !== true) {
    settings.harnessEngine = DEFAULT_HARNESS_ENGINE;
  }
  settings.harnessDefaultsVersion = HARNESS_DEFAULTS_VERSION;
  const moved = fromHarness !== settings.harness || fromEngine !== settings.harnessEngine;
  if (moved && settings.harness === DEFAULT_HARNESS && settings.harnessEngine === DEFAULT_HARNESS_ENGINE) {
    settings.harnessMigrationNotice = {
      version: HARNESS_DEFAULTS_VERSION,
      fromHarness,
      fromEngine,
      toHarness: settings.harness,
      toEngine: settings.harnessEngine,
      at: now,
    };
  }
  return moved;
}

// The app's themes, each in light and dark, and the fonts a person can read it in
// (desktop/themes.json, written by scripts/build-themes.mjs; the same as the phone app's). The
// app's page reads the same file (src/themes.ts).
export const THEMES = JSON.parse(readFileSync(new URL("./themes.json", import.meta.url), "utf8"));
export const THEME_IDS = THEMES.themes.map((theme) => theme.id);
/** What the app wears until the person picks a theme of their own: Ink. */
export const DEFAULT_THEME = THEMES.default;
export const FONT_IDS = THEMES.fonts.map((font) => font.id);
export const DEFAULT_FONT = THEMES.defaultFont;
export const TEXT_SIZES = ["small", "default", "large", "larger"];
export const BACKDROPS = ["clean", "mesh", "botkins", "grid"];
export { THINKING_STYLES };
export const DEFAULT_BACKDROP = "clean";
export const AGENT_MESSAGE_MODES = ["canvas", "bubbles"];
export const DEFAULT_AGENT_MESSAGES = "canvas";
// The theme everyone had before Ink became the usual one. It was saved for everyone, picked or
// not, so by itself it doesn't show that a person chose it.
const OLD_DEFAULT = "botkins";
// The font everyone had before the system's own face became the usual one. It was saved for
// everyone too, so without `fontPicked` it doesn't show that a person chose it.
const OLD_DEFAULT_FONT = "botkins";
// Background presets from before themes, by the theme nearest to each. The usual ones (cream,
// charcoal) were nobody's choice, so they name no theme.
const LIGHT_BACKGROUNDS = { cream: null, paper: "paper", sage: "fern" };
const DARK_BACKGROUNDS = { charcoal: null, midnight: "bluebell", forest: "fern" };

/**
 * A saved appearance made whole.
 *
 * The theme is the one the person picked, and Ink until they pick one, as on the phone. A pick is
 * recorded in `themePicked`. An appearance saved before that was recorded counts as a pick when
 * it names a theme other than the old usual one, or (before themes) a background preset other
 * than the usual: the light preset decides, else the dark one. The old preset names stay in the
 * file, where an earlier version still reads them.
 */
export function appearanceField(saved) {
  const value = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  const appearance = { ...defaultSettings.appearance, ...value };
  if (!["system", "light", "dark"].includes(appearance.theme)) appearance.theme = "system";
  if (!Object.hasOwn(LIGHT_BACKGROUNDS, appearance.lightBackground)) appearance.lightBackground = "cream";
  if (!Object.hasOwn(DARK_BACKGROUNDS, appearance.darkBackground)) appearance.darkBackground = "charcoal";
  const named = THEME_IDS.includes(value.colorTheme) ? value.colorTheme : null;
  const preset = LIGHT_BACKGROUNDS[appearance.lightBackground] ?? DARK_BACKGROUNDS[appearance.darkBackground] ?? null;
  // Said outright (true or false), `themePicked` decides. Only a file from before it was kept is read for signs of a pick.
  const picked = value.themePicked === true ? (named ?? preset) : value.themePicked === false ? null : named ? (named !== OLD_DEFAULT ? named : null) : preset;
  appearance.colorTheme = picked ?? DEFAULT_THEME;
  appearance.themePicked = picked != null;
  // A theme for dark mode only, or null for the one theme in both.
  appearance.darkColorTheme = THEME_IDS.includes(value.darkColorTheme) ? value.darkColorTheme : null;
  if (!isContrast(appearance.contrast)) appearance.contrast = 0;
  if (!TEXT_SIZES.includes(appearance.textSize)) appearance.textSize = "default";
  if (!BACKDROPS.includes(appearance.backdrop)) appearance.backdrop = DEFAULT_BACKDROP;
  if (!THINKING_STYLES.includes(appearance.thinkingStyle)) appearance.thinkingStyle = "bands";
  // The font works the same way, in `fontPicked`: the system's face until the person picks one.
  // Before that was kept, any saved font but the old usual one counts as a pick.
  const font = FONT_IDS.includes(value.font) ? value.font : null;
  const fontPick = font && (value.fontPicked === true || (font !== OLD_DEFAULT_FONT && !(value.fontPicked === false && font === DEFAULT_FONT))) ? font : null;
  appearance.font = fontPick ?? DEFAULT_FONT;
  appearance.fontPicked = fontPick != null;
  if (!(appearance.bubble === "theme" || /^#[0-9a-f]{6}$/i.test(appearance.bubble))) appearance.bubble = "theme";
  if (!AGENT_MESSAGE_MODES.includes(appearance.agentMessages)) appearance.agentMessages = DEFAULT_AGENT_MESSAGES;
  if (!(appearance.agentBubble === "theme" || /^#[0-9a-f]{6}$/i.test(appearance.agentBubble))) appearance.agentBubble = "theme";
  if (typeof appearance.avatarAnimations !== "boolean") appearance.avatarAnimations = true;
  return appearance;
}

/** How much stronger lines and quiet text are drawn: a whole number from 0 (as the theme draws them) to 100. */
const isContrast = (value) => Number.isInteger(value) && value >= 0 && value <= 100;

/** The window's color before its page has drawn: the canvas of the theme light or dark mode wears. */
export function canvasColor(appearance, dark) {
  const id = (dark && appearance?.darkColorTheme) || appearance?.colorTheme;
  const theme = THEMES.themes.find((t) => t.id === id) ?? THEMES.themes.find((t) => t.id === DEFAULT_THEME);
  return theme[dark ? "dark" : "light"].canvas;
}

/**
 * Every place the side menu can hold, in the usual order. The menu shows the ones a person keeps on
 * it (pins), in their order, and always ends with All: the page where every place is a tile. The
 * rest are `hidden`: off the menu, and still a tile there. "Spaces" is the menu's own section of
 * spaces, on a computer that has them. The person arranges all of it by dragging a tile onto the
 * menu, or in Settings › Side menu.
 */
export const SIDEBAR = ["Home", "Today", "Chats", "Work", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Market", "Activity", "Usage"];
/** Default desktop pins. A saved hidden list always wins, including an empty one. */
export const SIDEBAR_USUAL = ["Home", "Chats", "Work", "Projects", "Tasks", "Spaces"];
/** The six places of a side menu from before places could be taken off it: it showed them all, and the spaces. */
const SIDEBAR_BEFORE = ["Home", "Today", "Chats", "Work", "Wiki", "Market"];
const ICONS_ONLY = false;
const places = (list) => [...new Set(list.filter((item) => SIDEBAR.includes(item)))];

/**
 * The places off the menu for a setting saved before `hidden` was kept. A person who had put the
 * six places in their own order keeps all six on the menu; one who never did gets today's menu.
 */
function hiddenBefore(order) {
  const six = places(order).filter((item) => SIDEBAR_BEFORE.includes(item));
  const whole = [...six, ...SIDEBAR_BEFORE.filter((item) => !six.includes(item))];
  const kept = whole.join() === SIDEBAR_BEFORE.join() ? SIDEBAR_USUAL : [...SIDEBAR_BEFORE, "Spaces"];
  return SIDEBAR.filter((item) => !kept.includes(item));
}

/**
 * A side menu setting made whole: every known place once, in the given order (places it doesn't
 * name keep their usual position after the named ones), the places kept off the menu, and whether
 * the menu is collapsed to icons. `picked` says the person chose open or collapsed themselves.
 * Without it the menu is the usual one: a menu saved open before the choice was recorded was only
 * the usual menu of its day.
 */
export function sidebarField(value, current = { order: SIDEBAR, collapsed: ICONS_ONLY }) {
  value ??= {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid side menu setting");
  const list = (items, what) => {
    if (!Array.isArray(items) || items.length > 50 || items.some((item) => typeof item !== "string")) throw new Error("Invalid side menu " + what);
    return items;
  };
  const order = value.order !== undefined ? list(value.order, "order") : current.order;
  const hidden = value.hidden !== undefined ? list(value.hidden, "places") : current.hidden;
  if (value.collapsed !== undefined && typeof value.collapsed !== "boolean") throw new Error("Choose whether the side menu is collapsed");
  if (value.picked !== undefined && typeof value.picked !== "boolean") throw new Error("Invalid side menu setting");
  const picked = value.picked ?? current.picked === true;
  const named = places(order);
  return {
    order: [...named, ...SIDEBAR.filter((item) => !named.includes(item))],
    hidden: Array.isArray(hidden) ? SIDEBAR.filter((item) => hidden.includes(item)) : hiddenBefore(order),
    collapsed: picked ? (value.collapsed ?? !!current.collapsed) : ICONS_ONLY,
    ...(picked ? { picked: true } : {}),
  };
}

/** The saved model provider switches made whole: { [id]: { enabled } }, and nothing else. */
export function providersField(value) {
  const out = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [id, entry] of Object.entries(value))
    if (/^[\w.-]{1,60}$/.test(id) && typeof entry?.enabled === "boolean") out[id] = { enabled: entry.enabled };
  return out;
}

/** Default tool-call time limit in minutes (0 = off). */
export const TOOL_CALL_TIMEOUT_DEFAULT = 15;
export const TOOL_CALL_TIMEOUT_MIN = 0;
export const TOOL_CALL_TIMEOUT_MAX = 240;

/** Validates `settings.toolCallTimeoutMinutes`: 0 (off) or an integer 1..240 minutes. */
export function toolCallTimeoutField(value) {
  if (value === 0) return 0;
  if (!Number.isInteger(value) || value < 1 || value > TOOL_CALL_TIMEOUT_MAX)
    throw new Error("Choose off, or 1 to " + TOOL_CALL_TIMEOUT_MAX + " minutes.");
  return value;
}

/** Default idle window for compact-on-resume in minutes (0 = off). */
export const COMPACT_ON_RESUME_DEFAULT = 60;
export const COMPACT_ON_RESUME_MIN = 5;
export const COMPACT_ON_RESUME_MAX = 1440;

/** Validates `settings.compactOnResumeMinutes`: 0 (off) or an integer 5..1440 minutes. */
export function compactOnResumeField(value) {
  if (value === 0) return 0;
  if (!Number.isInteger(value) || value < COMPACT_ON_RESUME_MIN || value > COMPACT_ON_RESUME_MAX)
    throw new Error("Choose off, or " + COMPACT_ON_RESUME_MIN + " to " + COMPACT_ON_RESUME_MAX + " minutes.");
  return value;
}

/** Auto-compaction trigger threshold (% of context window, default 50%) and retention floor (% kept verbatim, default 20%). */
export const AUTO_COMPACT_PERCENT_DEFAULT = 50;
export const AUTO_COMPACT_PERCENT_MIN = 25;
export const AUTO_COMPACT_PERCENT_MAX = 95;
export const COMPACT_KEEP_PERCENT_DEFAULT = 20;
export const COMPACT_KEEP_PERCENT_MIN = 5;
export const COMPACT_KEEP_PERCENT_MAX = 50;
export const COMPACT_MIN_GAP_PERCENT = 10;

/** Validates `settings.autoCompactPercent`: an integer 25..95 (% of context window). */
export function autoCompactPercentField(value) {
  if (!Number.isInteger(value) || value < AUTO_COMPACT_PERCENT_MIN || value > AUTO_COMPACT_PERCENT_MAX)
    throw new Error("Auto-compaction threshold must be a whole percentage from " + AUTO_COMPACT_PERCENT_MIN + "% to " + AUTO_COMPACT_PERCENT_MAX + "%.");
  return value;
}

/** Validates `settings.compactKeepPercent`: an integer 5..50 (% of context window kept verbatim). */
export function compactKeepPercentField(value) {
  if (!Number.isInteger(value) || value < COMPACT_KEEP_PERCENT_MIN || value > COMPACT_KEEP_PERCENT_MAX)
    throw new Error("Compaction retention floor must be a whole percentage from " + COMPACT_KEEP_PERCENT_MIN + "% to " + COMPACT_KEEP_PERCENT_MAX + "%.");
  return value;
}

/** Ensures the retention floor stays at least 10 percentage points below the auto-compaction trigger. */
export function resolveCompactionPercents(settings = {}, patch = {}) {
  const trigger = patch.autoCompactPercent !== undefined
    ? autoCompactPercentField(patch.autoCompactPercent)
    : (Number.isInteger(settings.autoCompactPercent) ? settings.autoCompactPercent : AUTO_COMPACT_PERCENT_DEFAULT);
  let keep = patch.compactKeepPercent !== undefined
    ? compactKeepPercentField(patch.compactKeepPercent)
    : (Number.isInteger(settings.compactKeepPercent) ? settings.compactKeepPercent : COMPACT_KEEP_PERCENT_DEFAULT);
  if (keep > trigger - COMPACT_MIN_GAP_PERCENT) {
    if (patch.compactKeepPercent !== undefined && patch.autoCompactPercent === undefined) {
      throw new Error("Retention floor must be at least " + COMPACT_MIN_GAP_PERCENT + "% below the auto-compaction threshold (" + trigger + "%).");
    }
    keep = Math.max(COMPACT_KEEP_PERCENT_MIN, trigger - COMPACT_MIN_GAP_PERCENT);
  }
  return { autoCompactPercent: trigger, compactKeepPercent: keep };
}

export const defaultSourceRecordTypes = () => ({ composio: {}, mac: {} });

export function sourceRecordTypesField(value = {}, current = defaultSourceRecordTypes()) {
  const next = defaultSourceRecordTypes();
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid source record types setting.");
  for (const kind of Object.keys(value)) {
    if (!Object.hasOwn(next, kind)) throw new Error("Unknown source record types key: " + kind);
  }
  for (const kind of Object.keys(next)) {
    const patch = value[kind] === undefined ? {} : value[kind];
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Invalid record types for " + kind);
    const entries = Object.entries({ ...current[kind], ...patch });
    for (const [raw, types] of entries) {
      const id = raw.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id) || (kind === "mac" && !BACKGROUND_SYNC_MAC_SOURCES.includes(id))) {
        throw new Error("Invalid connection for record types: " + raw);
      }
      const normalized = normalizeRecordTypes(types);
      if (normalized === undefined) delete next[kind][id];
      else next[kind][id] = normalized;
    }
    if (Object.keys(next[kind]).length > 200) throw new Error("Too many record type overrides.");
  }
  return next;
}

export const defaultSettings = {
  model: { model: "auto" },
  orchestrationRules: [],
  appearance: {
    // System, light or dark.
    theme: "system",
    // One of the themes in desktop/themes.json: Ink until the person picks one (themePicked).
    colorTheme: "ink",
    themePicked: false,
    // A theme dark mode wears instead of colorTheme, or null for one theme in both.
    darkColorTheme: null,
    // Stronger lines and quiet text, 0 to 100 (src/themes.ts withContrast).
    contrast: 0,
    textSize: "default",
    // Selectable backdrop behind the glass UI: "clean" keeps the solid theme surface.
    backdrop: "clean",
    thinkingStyle: "bands",
    // One of the fonts in desktop/themes.json: the system's face until the person picks one
    // (fontPicked). "botkins" is the design kit's pairing.
    font: "system",
    fontPicked: false,
    bubble: "theme",
    // How agent messages are displayed in chats: "canvas" (default) or "bubbles".
    agentMessages: DEFAULT_AGENT_MESSAGES,
    // Default color for agent message bubbles: "theme" or a #rrggbb hex color.
    agentBubble: "theme",
    // Large avatars draw a still pose while idle; active and outcome states can move.
    avatarAnimations: true,
    // Background presets from before themes. Kept as saved, for an earlier version to read.
    lightBackground: "cream",
    darkBackground: "charcoal",
  },
  foldTools: true,
  showThinking: true,
  foldThinking: true,
  showUpdates: true,
  // Fetch public previews here for both clients. An existing saved choice still wins.
  linkPreviews: true,
  readAloud: false,
  // Off by default: routine-owned chats stay out of the chat list unless shown.
  showRoutineChats: false,
  // Set once the person finishes the welcome screen (desktop/main.mjs never sets it on its own).
  onboarded: false,
  // "aiSharing" ("allow" or "deny") has no default: missing means the person was never asked in this
  // computer's window. "deny" holds every turn on this computer (Workspace.requireAISharing).
  approval: "ask",
  // Agent access to projects (desktop/access.mjs). On by default so existing setups keep working.
  access: { allBots: true },
  // Bots may ask each other for help from a chat (desktop/teamwork.mjs).
  teamwork: true,
  // Each bot learns from the owner's corrections and its own failures (desktop/hill-climber.mjs). Each bot has its own switch too.
  selfImprovement: true,
  // Background continuity upkeep runner (desktop/upkeep.mjs). Each bot has its own switch too.
  upkeep: true,
  // Cross-bot owner bank visibility ("off" | "people" | "all"). Spec §6.3.
  continuityShare: "off",
  // Personal continuity prompt parts ("on" or "off" kill switch; "off" drops continuity parts without deleting files). Spec §6.4.
  continuityParts: "on",
  // Off by default: native desktop computer use via bundled cua-driver (desktop/computer-use.mjs).
  // Owner chats only; turns on curated computer_apps / computer_observe / computer_act / computer_desktop tools.
  computerUse: false,
  realtimeComputerUse: false,
  // Off by default: built-in isolated Chromium browser engine over --remote-debugging-pipe
  // (desktop/browser/native-engine.mjs). Interactive owner chats only; paired extensions still take precedence.
  nativeBrowser: false,
  // Display mode for the built-in Chromium browser: "auto" (visible on Linux X11 Screen, headless elsewhere), "visible", or "headless".
  nativeBrowserDisplay: "auto",
  // Keep cookies, logins, and site data in Botkins' isolated persistent Chromium profile across restarts.
  nativeBrowserPersist: true,
  // Extra Chromium flags for the built-in browser, separated by spaces. Flags that weaken its isolation are refused
  // (desktop/browser/chromium.mjs parseExtraChromiumArgs). Applied the next time the browser starts.
  nativeBrowserArgs: "",
  // Off by default: live iOS Simulator & Android Emulator host/node viewer (desktop/simulators.mjs).
  deviceSimulators: false,
  // Off by default: opt-in bot tools (simulator_list/open/screenshot/input/close) in attended owner chats only.
  deviceSimulatorAgentControl: false,
  // Opt-in migration: hand existing bot-created tasks in Review to their creator bot.
  tasksCreatorReviewExisting: false,
  // Ask providers that support it to keep a chat's prompt cache for about an hour, not five minutes (Botkins and Pi: PI_CACHE_RETENTION=long).
  longPromptCache: true,
  // Stop a single tool step that runs without progress longer than this many minutes (0 = off).
  toolCallTimeoutMinutes: TOOL_CALL_TIMEOUT_DEFAULT,
  // Idle window (in minutes) before resuming a large chat compacts its prior context with the compaction model (0 = off).
  compactOnResumeMinutes: COMPACT_ON_RESUME_DEFAULT,
  // Percentage of the model's context window that triggers auto-compaction (default 50%).
  autoCompactPercent: AUTO_COMPACT_PERCENT_DEFAULT,
  // Percentage of the model's context window kept verbatim as the retention floor during compaction (default 20%).
  compactKeepPercent: COMPACT_KEEP_PERCENT_DEFAULT,
  // Turns between a chat's summaries into a new title: 5 to 30, or 0 for off (desktop/summaries.mjs).
  autoSummarize: AUTO_SUMMARIZE_DEFAULT,
  sidebar: { order: [...SIDEBAR], hidden: SIDEBAR.filter((item) => !SIDEBAR_USUAL.includes(item)), collapsed: ICONS_ONLY },
  // Synced chat display choices across desktop and mobile (steps, thinking, updates, foldFinishedSteps, completionPosition, botTap, richCards, markdown, highlight, wrapCode, timestamps).
  chatDisplay: { ...DEFAULT_CHAT_DISPLAY },
  // Synced agent carousel order (bot IDs or canonical `<serverId>::<rawBotId>` refs for unified multi-host mode).
  carouselOrder: [],
  // Synced saved views of the Usage screen: a name, tab, harness and range each (link/settings-sync.mjs usageViewsField).
  usageViews: [],
  // Synced order of the chips over the Threads list ("all", "unread", "running", "archived", "section:<id>"); the leftmost is the view Threads opens on.
  chatChipOrder: [],
  // The person's saved task filters ("task-factory-v1"), synced like the chip order.
  taskFilters: [],
  // iMessage and Mail as bot tools, on a Mac only: "off", "read" or "interact" each (desktop/mactools.mjs).
  // Changed only by the app's own window (setMacTool), never by a phone.
  macTools: { imessage: "off", mail: "off" },
  backgroundSync: defaultBackgroundSync(),
  sourceRecordTypes: defaultSourceRecordTypes(),
  // Owner home and optional work IANA time zones (desktop/time-location.mjs, Spec §6.2 / §9).
  timezones: { ...DEFAULT_TIMEZONES },
  // What runs a turn around the model (desktop/harness): "botkins" (the default, built into
  // Botkins), "pi", "provider" (each provider's own tool), or "copilot" (one harness for every plan).
  harness: DEFAULT_HARNESS,
  // Model for headless Claude Code artifact sub-runs ("haiku" | "sonnet" | "opus").
  claudeArtifactModel: "haiku",
  background: backgroundField(),
  // Global Quick Chat launcher shortcut, computer-local (desktop/quick-chat.mjs).
  quickChat: defaultQuickChat(),
  // Global hold-to-dictate into any focused app (macOS first, off by default, computer-local).
  holdDictate: defaultHoldDictate(),
  // The dock over other apps, computer-local (desktop/dock.mjs). Off until the person turns it on.
  dock: defaultDock(),
  // Model providers the person switched on or off: { [id]: { enabled } }. A provider that isn't
  // named here is on or off as it comes (desktop/providers). Changed with Workspace.setProviderEnabled.
  providers: {},
  // The Proactive agent: the computer's switch, and each proactive bot's own settings (desktop/proactive.mjs). Off until the owner turns it on.
  proactive: defaultProactive,
  // Automatic workspace pruning (desktop/workspace-prune.mjs). Off by default.
  workspacePrune: { ...defaultWorkspacePrune },
  // Global tool loading mode: "auto" (default: on demand on the Botkins harness, all up front elsewhere), "always" or "deferred" on every harness.
  toolLoading: DEFAULT_TOOL_LOADING,
  // The Botkins harness's model meter: one line about the turn's context, tokens and API price at the end of
  // the last tool result of each round (providers/botkins/capabilities/meter.capability.mjs). "auto" (the
  // default) is on for frontier models (those with an xhigh or max thinking level), "on" or "off".
  modelMeter: "auto",
  // Botkins (default) or Botkins legacy (Pi-based).
  // Both keep the provider id `botkins`; a change takes effect on the chat's next turn.
  harnessEngine: DEFAULT_HARNESS_ENGINE,
  codeMode: false,
  // Botkins sends real, transient model requests while an interactive chat is idle.
  cacheWarming: false,
  clarify: ["missing"],
  clarificationInstructions: "",
  notifications: {
    replies: true,
    routines: true,
    requests: true,
    // One plain nudge when something is left waiting on a person (desktop/reminders.mjs). No model.
    reminders: true,
    // Opt-in alerts when the nightly goal-study pass writes a new Goal Briefing Letter.
    goalLetters: false,
    quietHours: { enabled: false, from: "22:00", to: "07:00" },
    bots: { mode: "all", ids: [] },
    mutedBots: [],
  },
};

export const clarificationPrompts = {
  missing:
    "When a required detail is missing or a request has multiple materially different interpretations, ask the user to clarify.",
  choices:
    "Ask the user to choose when a significant design or implementation tradeoff depends on their preference.",
  changes: "Ask before making a consequential or difficult-to-reverse change.",
};

// With approvals set to approve everything, a bot works as if the person is away. Said gently: a
// prompt that spells out how to reach the person makes a model reach for them all the time.
export const AUTONOMY_GUIDANCE =
  "\n\n## Working on your own\nThe person has approved everything and may not be around to answer. Keep working until the task is done: decide instead of asking, make reasonable assumptions and say what you assumed, and when one approach fails, try another before calling it impossible. Ask only in the situations listed below, if any.";

/**
 * When bots ask the person. `autonomous` (approvals set to approve everything) drops the stock
 * "missing detail" and "choices" prompts so a bot decides instead; a stock "changes" prompt and
 * the person's own written situations still hold, since the person chose those.
 */
export function clarificationMessage(settings, { autonomous = false } = {}) {
  const lines = settings.clarify
    .filter((key) => !autonomous || key === "changes")
    .map((key) => clarificationPrompts[key])
    .filter(Boolean);
  if (settings.clarificationInstructions)
    lines.push(settings.clarificationInstructions);
  return lines.length
    ? // Said without naming one program's tool: the Copilot runtime has ask_user, Claude Code and Codex have their own.
      "\nAsk the person a question, with your tool for asking them (ask_user where you have it), in these situations:\n" +
        lines.join("\n") +
        "\nWhen the person needs context to decide (what you found, trade-offs, a recommendation) or you have several related questions, use ask_person where you have it: a short summary, options with descriptions and one marked recommended, and folded context."
    : "";
}

export function changeSettings(settings, patch, { ruleAuthor } = {}) {
  const next = { ...settings };
  for (const [key, value] of Object.entries(patch)) {
    switch (key) {
      case 'orchestrationRules':
        next[key] = orchestrationRules(value, { previous: settings[key], author: ruleAuthor });
        break;
      case "appearance": {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid appearance choice");
        const appearance = { ...appearanceField(settings.appearance), ...value };
        // An older app still offers the old thinking styles: accepted, and the computer keeps its own.
        if (OLD_THINKING_STYLES.includes(value.thinkingStyle)) appearance.thinkingStyle = appearanceField(settings.appearance).thinkingStyle;
        if (
          !["system", "light", "dark"].includes(appearance.theme) ||
          !THEME_IDS.includes(appearance.colorTheme) ||
          !(appearance.darkColorTheme === null || THEME_IDS.includes(appearance.darkColorTheme)) ||
          !isContrast(appearance.contrast) ||
          !TEXT_SIZES.includes(appearance.textSize) ||
          !BACKDROPS.includes(appearance.backdrop) ||
          !THINKING_STYLES.includes(appearance.thinkingStyle) ||
          !FONT_IDS.includes(appearance.font) ||
          typeof appearance.avatarAnimations !== "boolean" ||
          !Object.hasOwn(LIGHT_BACKGROUNDS, appearance.lightBackground) ||
          !Object.hasOwn(DARK_BACKGROUNDS, appearance.darkBackground) ||
          !(
            appearance.bubble === "theme" ||
            /^#[0-9a-f]{6}$/i.test(appearance.bubble)
          ) ||
          !AGENT_MESSAGE_MODES.includes(appearance.agentMessages) ||
          !(
            appearance.agentBubble === "theme" ||
            /^#[0-9a-f]{6}$/i.test(appearance.agentBubble)
          )
        )
          throw new Error("Invalid appearance choice");
        // A background preset chosen by an earlier version, or by a phone that still offers them,
        // picks its theme, unless this change names a theme itself.
        const before = appearanceField(settings.appearance);
        const presetChanged = (value.lightBackground !== undefined && value.lightBackground !== before.lightBackground) || (value.darkBackground !== undefined && value.darkBackground !== before.darkBackground);
        if (value.colorTheme !== undefined) appearance.themePicked = true;
        else if (presetChanged) Object.assign(appearance, { colorTheme: undefined, themePicked: undefined });
        else appearance.themePicked = before.themePicked;
        // Choosing a font picks it. The font sent again unchanged (a client that sends the whole appearance) is not a pick.
        appearance.fontPicked = before.fontPicked || (value.font !== undefined && value.font !== before.font);
        next.appearance = appearanceField(appearance);
        break;
      }
      case "foldTools":
        if (typeof value !== "boolean")
          throw new Error("Choose a folding preference");
        next[key] = value;
        break;
      case "showThinking":
        if (typeof value !== "boolean")
          throw new Error("Choose whether to show thinking");
        next[key] = value;
        break;
      case "foldThinking":
        if (typeof value !== "boolean")
          throw new Error("Choose a thinking display preference");
        next[key] = value;
        break;
      case "showUpdates":
        if (typeof value !== "boolean")
          throw new Error("Choose whether to show updates");
        next[key] = value;
        break;
      case "aiSharing":
        if (value !== "allow" && value !== "deny") throw new Error("Choose allow or deny for AI sharing");
        next[key] = value;
        break;
      case "onboarded":
        if (typeof value !== "boolean") throw new Error("Choose whether the welcome is done");
        next[key] = value;
        break;
      case "linkPreviews":
      case "readAloud":
      case "showRoutineChats":
      case "teamwork":
      case "selfImprovement":
      case "upkeep":
      case "computerUse":
      case "realtimeComputerUse":
      case "nativeBrowserPersist":
      case "deviceSimulators":
      case "deviceSimulatorAgentControl":
      case "codeMode":
      case "cacheWarming":
      case "longPromptCache":
        if (typeof value !== "boolean") throw new Error("Choose on or off");
        next[key] = value;
        break;
      case "continuityShare":
        if (!["off", "people", "all"].includes(value))
          throw new Error("Choose off, people, or all");
        next[key] = value;
        break;
      case "nativeBrowser":
        if (typeof value !== "boolean") throw new Error("Choose on or off");
        next.nativeBrowser = value;
        next.nativeBrowserPicked = true;
        break;
      case "nativeBrowserArgs":
        next[key] = validateExtraChromiumArgs(value);
        break;
      case "nativeBrowserDisplay":
        if (!["auto", "visible", "headless"].includes(value))
          throw new Error("Choose auto, visible, or headless");
        next[key] = value;
        break;
      case "approval":
        if (!["ask", "read", "assisted", "all"].includes(value))
          throw new Error("Unknown approval level");
        next[key] = value;
        break;
      case "clarify":
        if (
          !Array.isArray(value) ||
          value.some((k) => !Object.hasOwn(clarificationPrompts, k))
        )
          throw new Error("Unknown clarification scenario");
        next[key] = [...new Set(value)];
        break;
      case "clarificationInstructions":
        if (typeof value !== "string" || value.length > 4000)
          throw new Error(
            "Use up to 4,000 characters for clarification instructions.",
          );
        next[key] = value.trim();
        break;
      case "notifications": {
        const current = settings.notifications ?? defaultSettings.notifications;
        const n = {
          ...current,
          ...value,
          quietHours: { ...current.quietHours, ...value?.quietHours },
        };
        const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
        const cleanIds = (arr) => {
          if (!Array.isArray(arr)) return null;
          const out = [];
          const seen = new Set();
          for (const item of arr) {
            if (typeof item !== "string") return null;
            const id = item.trim();
            if (!id || id.length > 128 || id.includes("\0")) return null;
            if (!seen.has(id)) {
              seen.add(id);
              out.push(id);
            }
            if (out.length > 200) return null;
          }
          return out;
        };
        if (
          !value ||
          typeof value !== "object" ||
          Object.keys(n).some(
            (k) => !["replies", "routines", "requests", "reminders", "goalLetters", "quietHours", "bots", "mutedBots"].includes(k),
          ) ||
          ["replies", "routines", "requests"].some((k) => typeof n[k] !== "boolean") ||
          (n.reminders !== undefined && typeof n.reminders !== "boolean") ||
          (n.goalLetters !== undefined && typeof n.goalLetters !== "boolean") ||
          typeof n.quietHours.enabled !== "boolean" ||
          !clock.test(n.quietHours.from) ||
          !clock.test(n.quietHours.to)
        )
          throw new Error("Invalid notification setting");
        let bots = current.bots ?? { mode: "all", ids: [] };
        if (value.bots !== undefined) {
          if (!value.bots || typeof value.bots !== "object" || Array.isArray(value.bots))
            throw new Error("Invalid notification setting");
          const mergedMode = value.bots.mode !== undefined ? value.bots.mode : (bots.mode ?? "all");
          if (mergedMode !== "all" && mergedMode !== "only")
            throw new Error("Invalid notification setting");
          const mergedIdsRaw = value.bots.ids !== undefined ? value.bots.ids : (bots.ids ?? []);
          const ids = cleanIds(mergedIdsRaw);
          if (!ids) throw new Error("Invalid notification setting");
          bots = { mode: mergedMode, ids };
        }
        let mutedBots = current.mutedBots ?? [];
        if (value.mutedBots !== undefined) {
          const ids = cleanIds(value.mutedBots);
          if (!ids) throw new Error("Invalid notification setting");
          mutedBots = ids;
        }
        next.notifications = {
          replies: n.replies,
          routines: n.routines,
          requests: n.requests,
          // Saved before reminders, it is on.
          reminders: n.reminders !== false,
          // Goal Briefing Letter notifications stay opt-in.
          goalLetters: n.goalLetters === true,
          quietHours: {
            enabled: n.quietHours.enabled,
            from: n.quietHours.from,
            to: n.quietHours.to,
          },
          bots,
          mutedBots,
        };
        break;
      }
      case "access":
        if (!value || typeof value !== "object" || typeof value.allBots !== "boolean" || Object.keys(value).some((k) => k !== "allBots"))
          throw new Error("Choose whether all bots can use every project");
        next.access = { allBots: value.allBots };
        break;
      case "autoSummarize":
        next.autoSummarize = autoSummarizeField(value);
        break;
      case "toolCallTimeoutMinutes":
        next.toolCallTimeoutMinutes = toolCallTimeoutField(value);
        break;
      case "compactOnResumeMinutes":
        next.compactOnResumeMinutes = compactOnResumeField(value);
        break;
      case "autoCompactPercent": {
        const resolved = resolveCompactionPercents(next, { autoCompactPercent: value });
        next.autoCompactPercent = resolved.autoCompactPercent;
        next.compactKeepPercent = resolved.compactKeepPercent;
        break;
      }
      case "compactKeepPercent": {
        const resolved = resolveCompactionPercents(next, {
          ...(patch.autoCompactPercent !== undefined && { autoCompactPercent: patch.autoCompactPercent }),
          compactKeepPercent: value,
        });
        next.compactKeepPercent = resolved.compactKeepPercent;
        break;
      }
      case "selfImprovementMaxChanges":
        // null clears it: each bot's own number, else 3 (desktop/hill-climber.mjs).
        if (value === null) delete next.selfImprovementMaxChanges;
        else next.selfImprovementMaxChanges = maxChangesField(value);
        break;
      case "tasksMax":
      case "tasksPerBot":
        // null clears the setting: the limit is then the environment's, else none. 0 is unlimited (desktop/task-limits.mjs).
        if (taskLimitField(key, value) === null) delete next[key];
        else next[key] = value;
        break;
      case "repliesMax":
        // null clears the setting: the limit is then BOTKINS_REPLIES_MAX, else none. 0 is unlimited (desktop/host-capacity.mjs).
        if (replyLimitField(value) === null) delete next.repliesMax;
        else next.repliesMax = value;
        break;
      case "decisionSensitivity":
        // How sure a decision model must be to send a project message straight to a specialist (desktop/decisions.mjs).
        if (value === null) delete next.decisionSensitivity;
        else if (value === "conservative" || value === "balanced") next.decisionSensitivity = value;
        else throw new Error("Choose conservative or balanced.");
        break;
      case "tasksCreatorReviewExisting":
        if (typeof value !== "boolean") throw new Error("Choose on or off");
        next.tasksCreatorReviewExisting = value;
        break;
      case "harness": {
        // Older phones and remote hosts may still send retired "omp"; map it to the default instead of failing.
        const mapped = value === "omp" ? DEFAULT_HARNESS : value;
        if (!HARNESSES.includes(mapped)) throw new Error("Choose a harness");
        next.harness = mapped;
        // From now on it is the person's own choice, kept when the default changes (desktop/harness).
        next.harnessPicked = value !== "omp";
        delete next.harnessMigrationNotice;
        if (value === "omp") {
          next.ompMigrated = true;
        } else {
          delete next.ompMigrated;
        }
        break;
      }
      case "background":
        next.background = backgroundField(value, backgroundField(settings.background));
        break;
      case "quickChat":
        next.quickChat = quickChatField(value, quickChatField(settings.quickChat));
        break;
      case "holdDictate":
        next.holdDictate = holdDictateField(value, holdDictateField(settings.holdDictate));
        break;
      case "dock":
        next.dock = dockField(value, savedDock(settings.dock));
        break;
      case "proactive":
        next.proactive = proactiveField(value, settings.proactive);
        break;
      case "workspacePrune":
        next.workspacePrune = workspacePruneField(value, settings.workspacePrune);
        break;
      case "sidebar":
        // Opening or collapsing the menu is the person's own choice from then on.
        next.sidebar = sidebarField(value?.collapsed === undefined ? value : { ...value, picked: true }, sidebarField(settings.sidebar));
        break;
      case "chatDisplay":
        next.chatDisplay = chatDisplayField(value, settings.chatDisplay);
        // Keep legacy top-level flags in sync so older clients also reflect the latest updates/thinking choices.
        if (value && typeof value === "object" && "updates" in value) next.showUpdates = next.chatDisplay.updates;
        // Work in chat and the Thinking switch keep the legacy flag in step for older devices.
        if (value && typeof value === "object" && ("thinking" in value || "work" in value || "showThinking" in value)) next.showThinking = next.chatDisplay.thinking !== "hidden";
        if (value && typeof value === "object" && "foldFinishedSteps" in value) next.foldTools = next.chatDisplay.foldFinishedSteps;
        break;
      case "carouselOrder":
        next.carouselOrder = carouselOrderField(value);
        break;
      case "usageViews":
        next.usageViews = usageViewsField(value);
        break;
      case "chatChipOrder":
        next.chatChipOrder = chatChipOrderField(value);
        break;
      case "taskFilters":
        next.taskFilters = taskFiltersField(value);
        break;
      case "claudeArtifactModel":
        if (!["haiku", "sonnet", "opus"].includes(value))
          throw new Error("Choose haiku, sonnet, or opus for Claude artifacts.");
        next.claudeArtifactModel = value;
        break;
      case "modelMeter":
        if (!MODEL_METER_VALUES.includes(value)) throw new Error("Choose auto, on or off for the model meter.");
        next.modelMeter = value;
        break;
      case "continuityParts":
        if (!CONTINUITY_PARTS_VALUES.includes(value)) throw new Error("Choose on or off for continuity prompt parts.");
        next.continuityParts = value;
        break;
      case "harnessEngine":
        next.harnessEngine = normalizeHarnessEngine(value);
        if (!next.harnessEngine) throw new Error("Choose botkins or legacy for the Botkins harness engine.");
        next.harnessEnginePicked = true;
        delete next.harnessMigrationNotice;
        delete next.ompMigrated;
        break;
      case "harnessMigrationNotice":
        if (value !== null && value !== false) throw new Error("Invalid harness migration notice.");
        delete next.harnessMigrationNotice;
        break;
      case "ompMigrated":
        if (value !== null && value !== false) throw new Error("Invalid OMP migration notice.");
        delete next.ompMigrated;
        break;
      case "toolLoading":
        if (!TOOL_LOADING_VALUES.includes(value))
          throw new Error("Choose auto, always or deferred for tool loading.");
        next.toolLoading = value;
        break;
      case "macTools":
        // A phone can ask for setPreferences, so this one is refused here: only the app's own window may change it.
        throw new Error("iMessage and Mail tools can be changed only in Botkins on the computer, under Settings › MCP servers.");
      case "backgroundSync":
        next.backgroundSync = backgroundSyncField(value, settings.backgroundSync);
        break;
      case "sourceRecordTypes":
        next.sourceRecordTypes = sourceRecordTypesField(value, settings.sourceRecordTypes);
        break;
      case "timezones":
        next.timezones = timezonesField(value, settings.timezones);
        break;
      case "pricing": {
        // Per-model price overrides, USD per 1M tokens: { overrides: { [model]: { input, output, cacheRead?, cacheWrite? } } } (desktop/pricing).
        const overrides = value?.overrides;
        if (!value || typeof value !== "object" || Array.isArray(value) || (overrides !== undefined && (typeof overrides !== "object" || overrides === null || Array.isArray(overrides))))
          throw new Error("Invalid price overrides");
        const price = (v, optional) => (optional && v === undefined) || (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100_000);
        const clean = {};
        for (const [model, prices] of Object.entries(overrides ?? {}).slice(0, 200)) {
          if (!model.trim() || model.length > 200 || !prices || typeof prices !== "object") throw new Error("Invalid price overrides");
          if (!price(prices.input) || !price(prices.output) || !price(prices.cacheRead, true) || !price(prices.cacheWrite, true)) throw new Error("Invalid price for " + model);
          clean[model.trim()] = { input: prices.input, output: prices.output, ...(prices.cacheRead !== undefined && { cacheRead: prices.cacheRead }), ...(prices.cacheWrite !== undefined && { cacheWrite: prices.cacheWrite }) };
        }
        next.pricing = { overrides: clean };
        break;
      }
      default:
        throw new Error("Unknown setting");
    }
  }
  return next;
}

/**
 * Checks a model choice against the catalog (every provider's models, desktop/providers).
 * `provider` names the Botkins provider; `source` is that provider's own reference for the model.
 */
export function validateSelection(catalog, selection) {
  const fits = (m) => (!selection.provider || m.provider === selection.provider) && (!selection.source || m.source === selection.source);
  // A model named by the id its provider lists it under, else by the concrete id an alias stands for
  // ("claude-opus-5-5" for Claude Code's "opus"), which is kept as the provider's own id.
  const m = catalog.find((m) => m.id === selection?.model && fits(m)) ?? (selection?.model ? catalog.find((m) => m.resolvedModel === selection.model && fits(m)) : undefined);
  if (!m?.available)
    throw new Error("That model is unavailable in your account.");
  if (
    selection.reasoningEffort != null &&
    !m.efforts.includes(selection.reasoningEffort)
  )
    throw new Error("That thinking level is unavailable for " + m.name + ".");
  return {
    model: m.id,
    ...(m.provider && { provider: m.provider }),
    ...(m.source && { source: m.source }),
    ...(selection.reasoningEffort && {
      reasoningEffort: selection.reasoningEffort,
    }),
  };
}
