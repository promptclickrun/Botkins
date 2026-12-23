// Shared cross-device sync logic for Botkins desktop and mobile:
// 1. Downloadable avatar faces referenced by bots (auto-install missing face-<sha256> IDs)
// 2. Menu layout / All-page arrangement mapping between desktop `settings.sidebar` and mobile `bar`/`allOrder`/`allHidden`
// 3. Appearance mapping between desktop `settings.appearance` and mobile `Prefs`
// 4. Chat display mapping between host `settings.chatDisplay` and desktop/mobile chat display preferences
// 5. Carousel order normalization (including unified cross-host canonical bot refs)
// 6. Threads chip order (`settings.chatChipOrder`: the chips over the chat list and the default view)
//
// No Node-only or React Native imports so both desktop and mobile (and tests) can import this directly.

import { isFaceId } from "./face-market.mjs";

export const SYNC_SETTINGS_CAP = "sync-settings-v1";
export const COMPUTER_USE_MODEL_CAP = "computer-use-model-v1";
export const AVATAR_MODEL_CAP = "avatar-generation-v2";
export function requiresAvatarCapability(method, args) {
  return (method === "setModel" && args[0] === "avatar") || (method === "avatars.generate" && Object.hasOwn(args[0] ?? {}, "refine"));
}
export const THINKING_STYLES = ["bands", "peek", "crew", "juggle", "melt"];
/** The styles before these. A saved one becomes Bands; one an older app sends is accepted and left alone. */
export const OLD_THINKING_STYLES = ["coast", "current", "orbit"];

function patchesComputerUse(method, args, key) {
  const patch = args[0];
  return method === "setPreferences" && !!patch && typeof patch === "object" && Object.hasOwn(patch, key);
}

export function requiresComputerUseModelCapability(method, args) {
  return (method === "setModel" && args[0] === "computerUse") || (method === "models" && args[0]?.computerUse === true) || patchesComputerUse(method, args, "realtimeComputerUse");
}

export function isComputerUseSettingsCall(method, args) {
  return requiresComputerUseModelCapability(method, args) || patchesComputerUse(method, args, "computerUse");
}

// ── Chat Display ────────────────────────────────────────────────────────────────────────────────

export const CHAT_STEPS = ["open", "folded", "failed"];
export const CHAT_THINKING = ["open", "folded", "hidden"];
export const CHAT_COMPLETION_POSITIONS = ["latest", "beginning"];
export const CHAT_BOT_TAPS = ["main", "latest", "new"];
/** What the usage line under each reply shows (Settings › Chat › Show usage under replies). */
export const CHAT_USAGE_LINES = ["tokens", "cost"];
/** What sending a message while a reply is running does by default (Settings › Chat). */
export const CHAT_BUSY_DELIVERIES = ["steer", "queue", "interrupt"];
/**
 * Settings › Chat › Work in chat ("work-in-chat-v1"), the one choice that replaced Steps and
 * Thinking: off, lines (the default) or full. An older device still reads and sends the pair, so
 * the pair follows `work` (WORK_PAIRS, the same table as desktop/src/shared/workStory.ts
 * `pairOfWork`), and a pair sent alone by an older device clears a `work` it no longer matches.
 */
export const CHAT_WORK = ["off", "lines", "full"];
export const WORK_IN_CHAT_CAP = "work-in-chat-v1";
/** Independent Settings › Chat visibility switches (`showThinking`, `tools`, alongside `updates`). */
export const CHAT_DISPLAY_SWITCHES_CAP = "chat-display-switches-v1";
export const WORK_PAIRS = Object.freeze({
  off: Object.freeze({ steps: "folded", thinking: "hidden" }),
  lines: Object.freeze({ steps: "folded", thinking: "folded" }),
  full: Object.freeze({ steps: "open", thinking: "open" }),
});

export const DEFAULT_CHAT_DISPLAY = Object.freeze({
  // Quiet turns (2026-12-05): one folded line per turn; Open, the live island, is a choice.
  steps: "folded",
  thinking: "folded",
  updates: true,
  foldFinishedSteps: true,
  completionPosition: "beginning",
  botTap: "main",
  busyDelivery: "steer",
  richCards: true,
  markdown: true,
  highlight: true,
  wrapCode: false,
  timestamps: false,
  realtimeReactions: true,
  // The faint usage line under each finished reply: off by default; "tokens" or "cost" (tokens and cost).
  usageLine: false,
  usageLineShows: "cost",
});

/**
 * A saved record without a completion position nobody chose. Records are saved whole, so "latest" without
 * `completionPicked` was the old default: without it, the record takes today's.
 */
export function chosenChatDisplay(record) {
  if (!record || typeof record !== "object" || record.completionPicked === true) return record;
  const { completionPosition: _unchosen, ...rest } = record;
  return rest;
}

/** Validates and merges a partial `settings.chatDisplay` patch against `current`. */
export function chatDisplayField(value, current = DEFAULT_CHAT_DISPLAY) {
  const base = { ...DEFAULT_CHAT_DISPLAY, ...(current && typeof current === "object" && !Array.isArray(current) ? chosenChatDisplay(current) : {}) };
  if (value === undefined || value === null) return base;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid chat display setting");
  const next = { ...base };
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    switch (key) {
      case "steps": {
        const normalized = entry === "show" ? "open" : entry;
        if (!CHAT_STEPS.includes(normalized)) throw new Error("Choose open, folded, or failed for steps");
        next.steps = normalized;
        break;
      }
      case "thinking": {
        const normalized = entry === "show" ? "open" : entry === "hide" ? "hidden" : entry;
        if (!CHAT_THINKING.includes(normalized)) throw new Error("Choose open, folded, or hidden for thinking");
        next.thinking = normalized;
        break;
      }
      case "completionPosition":
        if (!CHAT_COMPLETION_POSITIONS.includes(entry)) throw new Error("Choose latest or beginning");
        next.completionPosition = entry;
        // Naming it is choosing it, from an older app too.
        next.completionPicked = true;
        break;
      case "botTap":
        if (!CHAT_BOT_TAPS.includes(entry)) throw new Error("Choose main, latest, or new");
        next.botTap = entry;
        break;
      case "busyDelivery":
        if (!CHAT_BUSY_DELIVERIES.includes(entry)) throw new Error("Choose steer, queue, or interrupt");
        next.busyDelivery = entry;
        break;
      case "usageLineShows":
        if (!CHAT_USAGE_LINES.includes(entry)) throw new Error("Choose tokens or cost for the usage line");
        next.usageLineShows = entry;
        break;
      case "work":
        if (!CHAT_WORK.includes(entry)) throw new Error("Choose off, lines, or full for work in chat");
        break;
      case "updates":
      case "showThinking":
      case "tools":
      case "foldFinishedSteps":
      case "richCards":
      case "markdown":
      case "highlight":
      case "wrapCode":
      case "timestamps":
      case "realtimeReactions":
      case "usageLine":
      case "completionPicked":
        if (typeof entry !== "boolean") throw new Error("Choose on or off for " + key);
        next[key] = entry;
        break;
      default:
        throw new Error("Unknown chat display setting: " + key);
    }
  }
  // Work in chat and the independent Thinking / Tool calls switches stay in sync with the legacy
  // pair an older device reads; a legacy pair sent alone by an older device clears `work` if it no
  // longer matches and updates explicit `showThinking` when `thinking` was changed.
  const hasWork = CHAT_WORK.includes(value.work);
  const hasSwitch = typeof value.showThinking === "boolean" || typeof value.tools === "boolean";
  const legacyPairSent = (value.steps !== undefined || value.thinking !== undefined) && !hasWork && !hasSwitch;

  if (hasWork) {
    next.work = value.work;
    next.steps = WORK_PAIRS[value.work].steps;
    next.thinking = WORK_PAIRS[value.work].thinking;
  }
  if (typeof next.showThinking === "boolean") {
    next.thinking = next.showThinking
      ? (next.work === "full" ? "open" : next.work ? "folded" : next.thinking === "hidden" ? "folded" : next.thinking)
      : "hidden";
  }
  if (typeof next.tools === "boolean") {
    // Off folds the steps an older device reads; back on restores what Work in chat says.
    if (!next.tools) next.steps = "folded";
    else if (CHAT_WORK.includes(next.work)) next.steps = WORK_PAIRS[next.work].steps;
  }
  if (legacyPairSent) {
    if (next.work !== undefined && (!CHAT_WORK.includes(next.work) || next.steps !== WORK_PAIRS[next.work].steps || next.thinking !== WORK_PAIRS[next.work].thinking)) {
      delete next.work;
    }
    if (value.thinking !== undefined && typeof next.showThinking === "boolean") {
      next.showThinking = next.thinking !== "hidden";
    }
  } else if (!hasWork && !hasSwitch && next.work !== undefined && !CHAT_WORK.includes(next.work)) {
    delete next.work;
  }
  return next;
}

/** Leniently reads a saved `chatDisplay` record without throwing. */
export function cleanChatDisplay(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out = {};
  if (value.steps !== undefined) {
    const v = value.steps === "show" ? "open" : value.steps;
    if (CHAT_STEPS.includes(v)) out.steps = v;
  }
  if (value.thinking !== undefined) {
    const v = value.thinking === "show" ? "open" : value.thinking === "hide" ? "hidden" : value.thinking;
    if (CHAT_THINKING.includes(v)) out.thinking = v;
  }
  if (CHAT_COMPLETION_POSITIONS.includes(value.completionPosition)) out.completionPosition = value.completionPosition;
  if (CHAT_BOT_TAPS.includes(value.botTap)) out.botTap = value.botTap;
  if (CHAT_BUSY_DELIVERIES.includes(value.busyDelivery)) out.busyDelivery = value.busyDelivery;
  if (CHAT_USAGE_LINES.includes(value.usageLineShows)) out.usageLineShows = value.usageLineShows;
  if (CHAT_WORK.includes(value.work)) out.work = value.work;
  for (const key of ["updates", "showThinking", "tools", "foldFinishedSteps", "completionPicked", "richCards", "markdown", "highlight", "wrapCode", "timestamps", "usageLine", "realtimeReactions"]) {
    if (typeof value[key] === "boolean") out[key] = value[key];
  }
  return Object.keys(out).length ? out : null;
}

// ── Carousel Order ──────────────────────────────────────────────────────────────────────────────

const MAX_CAROUSEL_ENTRIES = 400;
const MAX_CAROUSEL_ID_LEN = 350;

/** Validates a carousel order list (an array of bot IDs or canonical `hostId::botId` refs). */
export function carouselOrderField(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_CAROUSEL_ENTRIES) throw new Error("Invalid carousel order");
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== "string" || !item || item.length > MAX_CAROUSEL_ID_LEN || /[\u0000-\u001f\u007f]/.test(item)) {
      throw new Error("Invalid bot id in carousel order");
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

// ── Usage views ─────────────────────────────────────────────────────────────────────────────────
// The Usage screen's saved views, synced across the person's devices: a name, the tab, the harness,
// and the range. A range is a preset ({ days: 7 | 30 | 90 }), a span back from now
// ({ last: <ms> }, "the last 6 hours"), or fixed ({ from, to }, ms since 1970).

export const MAX_USAGE_VIEWS = 30;
const USAGE_TABS = ["overview", "context", "harnesses", "models", "bots", "activity", "limits"];
const USAGE_MAX_MS = 90 * 86_400_000;

/** Validates the list of saved Usage views; throws a sentence for one that isn't right. */
export function usageViewsField(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_USAGE_VIEWS) throw new Error("Keep " + MAX_USAGE_VIEWS + " saved usage views at most.");
  const seen = new Set();
  return value.map((view) => {
    if (!view || typeof view !== "object" || Array.isArray(view)) throw new Error("A saved usage view isn't right.");
    const id = typeof view.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(view.id) ? view.id : null;
    const name = typeof view.name === "string" ? view.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60) : "";
    if (!id || seen.has(id)) throw new Error("A saved usage view needs its own id.");
    if (!name) throw new Error("Give the view a name.");
    seen.add(id);
    const tab = USAGE_TABS.includes(view.tab) ? view.tab : "overview";
    const harness = typeof view.harness === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(view.harness) ? view.harness : undefined;
    const r = view.range;
    let range;
    if (r && [1, 7, 30, 90].includes(r.days)) range = { days: r.days };
    else if (r && Number.isFinite(r.last) && r.last >= 5 * 60_000 && r.last <= USAGE_MAX_MS) range = { last: Math.round(r.last) };
    else if (r && Number.isFinite(r.from) && Number.isFinite(r.to) && r.to > r.from && r.to - r.from <= USAGE_MAX_MS + 3_600_000) range = { from: Math.floor(r.from), to: Math.floor(r.to) };
    else throw new Error("Choose a range for the view.");
    return { id, name, tab, ...(harness && { harness }), range };
  });
}

export function cleanCarouselOrder(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== "string" || !item || item.length > MAX_CAROUSEL_ID_LEN || /[\u0000-\u001f\u007f]/.test(item)) continue;
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
      if (out.length >= MAX_CAROUSEL_ENTRIES) break;
    }
  }
  return out;
}

// ── Threads chip order ──────────────────────────────────────────────────────────────────────────

const MAX_CHIP_ENTRIES = 120;
const MAX_CHIP_LEN = 400;

/**
 * Validates the Threads chip order (`settings.chatChipOrder`): the person's order of the chips over
 * the chat list, leftmost first, which is also the view Threads opens on. Values are "all",
 * "unread", "running", "archived" or "section:<id>". Duplicates are dropped; a chip the list no
 * longer has (a deleted section) is ignored where it is read, so it never breaks the default view.
 */
export function chatChipOrderField(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_CHIP_ENTRIES) throw new Error("Invalid chip order");
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== "string" || !item || item.length > MAX_CHIP_LEN || /[\u0000-\u001f\u007f]/.test(item)) throw new Error("Invalid chip in chip order");
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/** The chip order as read from anywhere: never throws, drops what isn't a chip value. */
export function cleanChatChipOrder(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== "string" || !item || item.length > MAX_CHIP_LEN || /[\u0000-\u001f\u007f]/.test(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_CHIP_ENTRIES) break;
  }
  return out;
}

/**
 * Canonical cross-host bot reference for synced unified carousel order:
 * `<serverId>::<rawBotId>` so desktop and phone agree on the same identifier
 * regardless of which computer is local/primary on each device.
 */
export function canonicalBotRef(serverId, rawBotId) {
  if (!rawBotId) return "";
  return serverId ? `${serverId}::${rawBotId}` : rawBotId;
}

/** Reorders `items` by `savedOrder` (which may hold raw IDs or `serverId::rawBotId` refs). */
export function applyCanonicalCarouselOrder(items, savedOrder, refOf, keepFirst = false) {
  if (!Array.isArray(savedOrder) || !savedOrder.length || items.length < 2) return items;
  const rank = new Map();
  savedOrder.forEach((entry, index) => {
    if (!rank.has(entry)) rank.set(entry, index);
  });
  const rankOf = (item) => {
    const refs = refOf(item);
    let best = Infinity;
    for (const ref of refs) {
      const r = rank.get(ref);
      if (r !== undefined && r < best) best = r;
    }
    return best;
  };
  if (keepFirst) {
    const [first, ...rest] = items;
    return [first, ...rest.sort((a, b) => rankOf(a) - rankOf(b))];
  }
  return [...items].sort((a, b) => rankOf(a) - rankOf(b));
}

// ── Menu / Sidebar <-> Mobile Bar & All Layout Mapping ──────────────────────────────────────────

const DESKTOP_TO_MOBILE_PLACE = {
  Chats: "chats",
  Work: "work",
  Spaces: "spaces",
  Market: "market",
  Projects: "projects",
  Tasks: "tasks",
  Routines: "routines",
  Activity: "activity",
  Wiki: "wiki",
  Usage: "usage",
};

const MOBILE_TO_DESKTOP_PLACE = {
  chats: "Chats",
  work: "Work",
  spaces: "Spaces",
  market: "Market",
  projects: "Projects",
  tasks: "Tasks",
  routines: "Routines",
  activity: "Activity",
  wiki: "Wiki",
  usage: "Usage",
};

const MOBILE_PINNABLE = new Set(["chats", "spaces", "work", "market"]);
const MOBILE_BAR_MAX = 3;

/**
 * Derives mobile `{ bar, allOrder }` from desktop `settings.sidebar` (`{ order, hidden }`).
 * Preserves mobile-only places (`models`, `tools`, `skills`, `settings`) in their existing relative order,
 * and preserves `allHidden` as a phone-local All-grid hiding list (since desktop `hidden` means "off menu / in All").
 */
export function sidebarToMobileMenu(sidebar, current = {}) {
  if (!sidebar || !Array.isArray(sidebar.order)) return null;
  const hiddenSet = new Set(Array.isArray(sidebar.hidden) ? sidebar.hidden : []);
  const mappedOrder = [];
  for (const place of sidebar.order) {
    const mobileId = DESKTOP_TO_MOBILE_PLACE[place];
    if (mobileId && !mappedOrder.includes(mobileId)) mappedOrder.push(mobileId);
  }
  // Pinned mobile tabs = pinnable places that are NOT hidden on desktop sidebar, in sidebar order, capped at 3.
  const bar = mappedOrder.filter((id) => MOBILE_PINNABLE.has(id) && !hiddenSet.has(MOBILE_TO_DESKTOP_PLACE[id])).slice(0, MOBILE_BAR_MAX);
  // Keep any mobile-only places (models, tools, skills, settings) in their prior relative positions after mapped places.
  const prevOrder = Array.isArray(current.allOrder) ? current.allOrder : [];
  const mobileOnly = prevOrder.filter((id) => !MOBILE_TO_DESKTOP_PLACE[id]);
  const allOrder = [...mappedOrder, ...mobileOnly.filter((id) => !mappedOrder.includes(id))];
  return { bar, allOrder };
}

/**
 * Applies a mobile `{ bar, allOrder }` change onto desktop `settings.sidebar`, returning `{ order, hidden }`.
 * Desktop-only places (`Home`, `Today`) and non-pinnable desktop places keep their pinned/hidden state
 * while the shared order and the 4 pinnable places (`Chats`, `Spaces`, `Work`, `Market`) stay in sync.
 */
export function mobileMenuToSidebar(mobile, currentSidebar = {}) {
  const currentOrder = Array.isArray(currentSidebar?.order) ? currentSidebar.order : ["Home", "Today", "Chats", "Work", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Market", "Activity", "Usage"];
  const currentHidden = new Set(Array.isArray(currentSidebar?.hidden) ? currentSidebar.hidden : ["Today", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Market", "Activity", "Usage"]);
  const bar = Array.isArray(mobile?.bar) ? mobile.bar : [];
  const allOrder = Array.isArray(mobile?.allOrder) ? mobile.allOrder : [];

  // Build desired desktop order: keep desktop-only places (Home, Today) anchored at front in their existing order,
  // then pinned mobile bar places in bar order, then remaining mapped allOrder places, then any leftover desktop places.
  const ordered = [];
  const push = (place) => {
    if (place && !ordered.includes(place)) ordered.push(place);
  };
  for (const place of currentOrder) {
    if (!DESKTOP_TO_MOBILE_PLACE[place]) push(place);
  }
  for (const id of bar) push(MOBILE_TO_DESKTOP_PLACE[id]);
  for (const id of allOrder) push(MOBILE_TO_DESKTOP_PLACE[id]);
  for (const place of currentOrder) push(place);

  // Update hidden for the 4 pinnable places based on mobile `bar`.
  const nextHidden = new Set(currentHidden);
  for (const mobileId of MOBILE_PINNABLE) {
    const desktopPlace = MOBILE_TO_DESKTOP_PLACE[mobileId];
    if (bar.includes(mobileId)) nextHidden.delete(desktopPlace);
    else nextHidden.add(desktopPlace);
  }
  return {
    order: ordered,
    hidden: currentOrder.filter((place) => nextHidden.has(place)).concat([...nextHidden].filter((p) => !currentOrder.includes(p))),
  };
}

// ── Appearance Mapping (Desktop <-> Mobile) ─────────────────────────────────────────────────────

// The desktop's "default" is one step over the scale as drawn (src/themes.ts, 1.06), as the phone's
// default is 17 over a scale drawn at 16. The two map to each other so neither moves the other.
const DESKTOP_SIZE_TO_MOBILE = { small: 14, default: 17, large: 18, larger: 20 };

export function desktopTextSizeToMobile(size) {
  return DESKTOP_SIZE_TO_MOBILE[size] ?? 17;
}

export function mobileTextSizeToDesktop(size) {
  if (typeof size !== "number" || !Number.isFinite(size)) return "default";
  if (size <= 15) return "small";
  if (size <= 17) return "default";
  if (size <= 18) return "large";
  return "larger";
}

/**
 * Converts host `settings.appearance` into a mobile `Prefs` patch.
 * Returns only the synced appearance fields. Animations (`avatarAnimations`) is left out on purpose:
 * each device keeps its own, so a phone can save battery while the computer still animates.
 */
export function hostAppearanceToMobilePrefs(appearance) {
  if (!appearance || typeof appearance !== "object") return null;
  const patch = {};
  if (appearance.theme === "system" || appearance.theme === "light" || appearance.theme === "dark") {
    patch.mode = appearance.theme;
  }
  if (typeof appearance.colorTheme === "string" && appearance.colorTheme) {
    patch.lightTheme = appearance.colorTheme;
    patch.darkTheme = typeof appearance.darkColorTheme === "string" && appearance.darkColorTheme ? appearance.darkColorTheme : appearance.colorTheme;
    patch.themePicked = appearance.themePicked === true || appearance.colorTheme !== "botkins";
  }
  if (typeof appearance.backdrop === "string" && ["clean", "mesh", "botkins", "grid"].includes(appearance.backdrop)) {
    patch.backdrop = appearance.backdrop;
  }
  // An older computer still holds an old style: the phone keeps its own pick.
  if (THINKING_STYLES.includes(appearance.thinkingStyle)) {
    patch.thinkingStyle = appearance.thinkingStyle;
  }
  if (typeof appearance.font === "string" && appearance.font) {
    patch.font = appearance.font;
    patch.fontPicked = appearance.fontPicked === true || appearance.font !== "botkins";
  }
  if (typeof appearance.textSize === "string" && appearance.textSize in DESKTOP_SIZE_TO_MOBILE) {
    patch.textSize = desktopTextSizeToMobile(appearance.textSize);
    // Any size but the default is the person's own pick, so the phone keeps it over its default.
    patch.textSizePicked = appearance.textSize !== "default";
  }
  if (appearance.agentMessages === "canvas" || appearance.agentMessages === "bubbles") {
    patch.agentMessages = appearance.agentMessages;
  }
  if (typeof appearance.agentBubble === "string" && (appearance.agentBubble === "theme" || /^#[0-9a-f]{6}$/i.test(appearance.agentBubble))) {
    patch.agentBubbleColor = appearance.agentBubble === "theme" ? "theme" : appearance.agentBubble.toLowerCase();
  }
  return Object.keys(patch).length ? patch : null;
}

/**
 * Converts a mobile `Prefs` patch into a host `settings.appearance` patch.
 * Returns null if the mobile patch contains no synced appearance keys.
 */
export function mobilePrefsToHostAppearance(patch, currentMobile = {}) {
  if (!patch || typeof patch !== "object") return null;
  const out = {};
  if (patch.mode !== undefined) out.theme = patch.mode;
  if (patch.lightTheme !== undefined || patch.darkTheme !== undefined) {
    const light = patch.lightTheme ?? currentMobile.lightTheme;
    const dark = patch.darkTheme ?? currentMobile.darkTheme;
    if (typeof light === "string" && light) out.colorTheme = light;
    if (typeof light === "string" && typeof dark === "string") {
      out.darkColorTheme = dark === light ? null : dark;
    }
  }
  if (patch.backdrop !== undefined) out.backdrop = patch.backdrop;
  if (THINKING_STYLES.includes(patch.thinkingStyle)) out.thinkingStyle = patch.thinkingStyle;
  if (patch.font !== undefined) out.font = patch.font;
  if (patch.textSize !== undefined) out.textSize = mobileTextSizeToDesktop(patch.textSize);
  if (patch.agentMessages !== undefined) out.agentMessages = patch.agentMessages;
  if (patch.agentBubbleColor !== undefined) out.agentBubble = patch.agentBubbleColor;
  return Object.keys(out).length ? out : null;
}

// ── Missing Downloadable Faces Discovery ────────────────────────────────────────────────────────

/**
 * Extracts unique downloadable `face-<sha256>` IDs referenced by `bots` that are not yet in `installedIds`.
 */
export function missingDownloadedFaceIds(bots, installedIds) {
  if (!Array.isArray(bots) || !bots.length) return [];
  const has = installedIds instanceof Set ? (id) => installedIds.has(id) : installedIds instanceof Map ? (id) => installedIds.has(id) : (id) => Array.isArray(installedIds) && installedIds.includes(id);
  const missing = [];
  const seen = new Set();
  for (const bot of bots) {
    const head = bot?.look?.head;
    if (isFaceId(head) && !has(head) && !seen.has(head)) {
      seen.add(head);
      missing.push(head);
    }
  }
  return missing;
}
