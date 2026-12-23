// Preferences, usage, the cache and the Mac tools: the control socket's calls for the command line (desktop/terminal/control.mjs adds them).
// (Voice is its own area: desktop/terminal/control-voice.mjs.)
// A call is `"<area>.<verb>"([...args], context)`. `handlers` are the app's own calls.
//
// Each call wraps the app's own call, which checks what it is given. Two rules hold here:
//  - A preference is one of a fixed list (`PREFERENCES`). A key that is not in it is refused.
//  - A change that takes a question away or gives bots more room needs the mark `{ agreed: true }` from the
//    caller: a looser approval level, `access.allBots` switched on and `teamwork` switched on (`preferences.set`),
//    and a Mac tool given more (`macTools.set`). The mark says that the caller showed the person what it gives
//    and got a yes. The command line does that (`--yes`, or the question at a terminal). A caller that is the
//    person gives the mark itself.
import { MAX_CHANGES } from "../hill-climber.mjs";
import { backgroundField } from "../startup.mjs";
import { DOCK_PLACES, DOCK_STYLES, savedDock } from "../dock.mjs";
import { AGENT_MESSAGE_MODES, AUTO_COMPACT_PERCENT_MAX, AUTO_COMPACT_PERCENT_MIN, COMPACT_KEEP_PERCENT_MAX, COMPACT_KEEP_PERCENT_MIN, CONTINUITY_PARTS_VALUES, DEFAULT_HARNESS_ENGINE, MODEL_METER_VALUES, HARNESS_ENGINE_VALUES, normalizeHarnessEngine, appearanceField, BACKDROPS, clarificationPrompts, COMPACT_ON_RESUME_MAX, COMPACT_ON_RESUME_MIN, defaultSettings, FONT_IDS, sidebarField, SIDEBAR, TEXT_SIZES, THEME_IDS, THINKING_STYLES, TOOL_CALL_TIMEOUT_MAX } from "../preferences.mjs";
import { HARNESSES } from "../harness/index.mjs";
import { AUTO_SUMMARIZE_MAX, AUTO_SUMMARIZE_MIN } from "../summaries.mjs";
import { MAC_LEVELS, MAC_TOOLS } from "../mactools.mjs";
import { defaultProactive } from "../proactive-settings.mjs";
import { normalizeTimeZone, timezonesField } from "../time-location.mjs";
import { TASK_LIMITS, taskLimits } from "../task-limits.mjs";
import { REPLY_LIMIT } from "../host-capacity.mjs";
import { BILLING_KINDS, USAGE_GROUPS, usageCsv, withoutSamples } from "../usage.mjs";
import { defaultWorkspacePrune, MAX_KEEP_DAYS, MIN_KEEP_DAYS, PRUNE_MODES, workspacePruneField } from "../workspace-prune.mjs";
import { TOOL_LOADING_VALUES, toolLoadingField } from "../tool-defer.mjs";
import { CHAT_BOT_TAPS, CHAT_BUSY_DELIVERIES, CHAT_COMPLETION_POSITIONS, CHAT_STEPS, CHAT_THINKING, CHAT_USAGE_LINES, CHAT_WORK, carouselOrderField, chatChipOrderField, chatDisplayField, usageViewsField } from "../link/settings-sync.mjs";
import { ControlError } from "./socket.mjs";

const bad = (message, code = "BAD_ARGUMENT") => new ControlError(message, code);
/** The places a Mac tool is named by: its id, and the name a person says. */
export const MAC_TOOL_NAMES = { imessage: "iMessage", mail: "Mail" };
/** The days a usage report can cover: today (1), 7, 30 or 90. */
export const USAGE_DAYS = [1, 7, 30, 90];
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const ON = ["on", "true", "yes", "1"];
const OFF = ["off", "false", "no", "0"];
const switches = (about) => ({ type: "boolean", about });
const choice = (values, about) => ({ type: "choice", values, about });

/**
 * Every preference that `setPreferences` takes, by the name the command line uses (a dot goes one
 * level down). `type` says what a value is: "boolean" (on or off), "choice" (one of `values`),
 * "list" (some of `values`, or none), "color", "clock" (HH:MM), "turns" (off, or 5 to 30), "limit" (a whole number from `min` to `max`, "unlimited" for none, or "default" to clear it), "count" (a whole number from `min`
 * to `max`, or "default" to clear it) or "text" (up to `max` characters).
 * "macTools" is not here: the app changes it only through its own call (`macTools.set`).
 */
export const PREFERENCES = {
  "appearance.theme": choice(["system", "light", "dark"], "Light, dark, or the computer's own"),
  "appearance.colorTheme": choice(THEME_IDS, "The color theme"),
  "appearance.backdrop": choice(BACKDROPS, "The backdrop behind the glass"),
  "appearance.thinkingStyle": choice(THINKING_STYLES, "The scene on the thinking slider"),
  "appearance.textSize": choice(TEXT_SIZES, "The size of the text"),
  "appearance.font": choice(FONT_IDS, "The font"),
  "appearance.bubble": { type: "color", about: "The color of your messages: theme, or a color such as #3366cc" },
  "appearance.agentMessages": choice(AGENT_MESSAGE_MODES, "How agent messages are shown: canvas or bubbles"),
  "appearance.agentBubble": { type: "color", about: "The default color of agent message bubbles: theme, or a color such as #3366cc" },
  "appearance.avatarAnimations": switches("Animate bot avatars while they work"),
  foldTools: switches("For older apps: fold the steps of a finished reply into one line (each window's Steps setting is in Settings › Chat)"),
  showThinking: switches("Show the bot's thinking; off hides it in each window where nobody picked Thinking in Settings › Chat"),
  aiSharing: choice(["allow", "deny"], "Whether AI providers may receive messages, files, tool results, voice and a shared screen from this computer. deny stops every bot here"),
  onboarded: switches("The welcome is done"),
  linkPreviews: switches("Show a preview of a linked page (this computer fetches the page)"),
  readAloud: switches("Read replies aloud"),
  showRoutineChats: switches("Show routine-owned chats in the chat list"),
  teamwork: switches("Bots may ask each other for help from a chat"),
  selfImprovement: switches("Bots learn from your corrections and their own failures (each bot's own switch is `botkins bots learning`)"),
  upkeep: switches("Run background learning and memory upkeep passes when chats go quiet and overnight (each bot's own switch is `botkins bots learning`)"),
  continuityShare: choice(["off", "people", "all"], "Whether owner-scoped continuity is shared across bots: off (per bot, the default), people (people and group pages), or all (non-sensitive bank entries too)"),
  continuityParts: choice(CONTINUITY_PARTS_VALUES, "Include personal continuity context parts (tools, preferences, people, domains, synthesis, repairs, memory) in owner-only prompts: on (the default) or off"),
  computerUse: switches("Allow bots in owner chats to use native desktop apps on this computer"),
  realtimeComputerUse: switches("Use live computer use on this computer (requires Computer use and a Decision model)"),
  nativeBrowser: switches("Allow interactive owner chats to use the built-in isolated Chromium browser"),
  nativeBrowserDisplay: choice(["auto", "visible", "headless"], "How the built-in Chromium browser displays: auto (visible on Linux X11 Screen, headless elsewhere), visible, or headless"),
  nativeBrowserArgs: { type: "text", max: 2000, about: "Extra Chromium flags for the built-in browser, separated by spaces (used from its next start; flags that weaken its isolation are refused)" },
  nativeBrowserPersist: switches("Keep cookies, logins, and site data in Botkins' built-in Chromium profile across restarts"),
  deviceSimulators: switches("Allow running, viewing, and controlling local and paired Node Host iOS Simulators and Android Emulators"),
  deviceSimulatorAgentControl: switches("Allow attended owner-chat bots to inspect, screenshot, and send input to running device simulators"),
  selfImprovementMaxChanges: { type: "count", min: 1, max: 10, about: "Changes one self-improvement review may make, for bots without their own number (`botkins bots learning <bot> --max-changes`): 1 to 10, or default (3)" },
  codeMode: switches("Let the Botkins harness (not Botkins legacy) use the execute tool to combine allowed tool calls in a JavaScript program (off by default)"),
  cacheWarming: switches("Keep Botkins harness chats (not Botkins legacy) warm with a model request every 5 minutes for up to an hour (uses tokens)"),
  longPromptCache: switches("Keep a chat's prompt cache for about an hour where the provider supports it"),
  toolCallTimeoutMinutes: { type: "minutes", min: 1, max: TOOL_CALL_TIMEOUT_MAX, about: "Stop a tool that runs longer than this many minutes without progress: off, or 1 to " + TOOL_CALL_TIMEOUT_MAX },
  compactOnResumeMinutes: { type: "minutes", min: COMPACT_ON_RESUME_MIN, max: COMPACT_ON_RESUME_MAX, about: "Compact a large chat on resume after being idle this many minutes (uses the Default compaction model): off, or " + COMPACT_ON_RESUME_MIN + " to " + COMPACT_ON_RESUME_MAX },
  autoCompactPercent: { type: "int", min: AUTO_COMPACT_PERCENT_MIN, max: AUTO_COMPACT_PERCENT_MAX, about: "Context window percentage that triggers auto-compaction (" + AUTO_COMPACT_PERCENT_MIN + " to " + AUTO_COMPACT_PERCENT_MAX + ", default 50)" },
  compactKeepPercent: { type: "int", min: COMPACT_KEEP_PERCENT_MIN, max: COMPACT_KEEP_PERCENT_MAX, about: "Context window percentage kept verbatim as the compaction retention floor (" + COMPACT_KEEP_PERCENT_MIN + " to " + COMPACT_KEEP_PERCENT_MAX + ", default 20; at least 10% below autoCompactPercent)" },
  autoSummarize: { type: "turns", about: "Turns between a chat's summaries into a new title, on the Default routines model: off, or 5 to 30" },
  tasksMax: { type: "limit", min: TASK_LIMITS.tasksMax.min, max: TASK_LIMITS.tasksMax.max, about: "Task Board tasks that run at once on this computer: a number, unlimited, or default ($BOTKINS_TASKS_MAX, else unlimited)" },
  tasksPerBot: { type: "limit", min: TASK_LIMITS.tasksPerBot.min, max: TASK_LIMITS.tasksPerBot.max, about: "Task Board tasks that one bot runs at once, each in its own chat: a number, unlimited, or default ($BOTKINS_TASKS_PER_BOT, else unlimited)" },
  repliesMax: { type: "limit", min: REPLY_LIMIT.min, max: REPLY_LIMIT.max, about: "Replies that run at once on this computer, all chats together: a number, unlimited, or default ($BOTKINS_REPLIES_MAX, else unlimited)" },
  tasksCreatorReviewExisting: switches("Hand existing bot-created tasks currently in Review to their creator bot"),
  approval: choice(["ask", "read", "assisted", "all"], "How tool requests are approved: ask for each, read-only tools without asking, the provider decides, or all without asking"),
  clarify: { type: "list", values: Object.keys(clarificationPrompts), about: "When a bot asks a clarifying question: any of " + Object.keys(clarificationPrompts).join(", ") + ", or none" },
  clarificationInstructions: { type: "text", max: 4000, about: "Your own words for when a bot asks a clarifying question" },
  "notifications.replies": switches("Tell me when a bot replies"),
  "notifications.routines": switches("Tell me when a routine finishes"),
  "notifications.requests": switches("Tell me when a bot asks for something"),
  "notifications.reminders": switches("Remind me once when something is left waiting on me"),
  "notifications.quietHours.enabled": switches("Keep quiet during the quiet hours"),
  "notifications.quietHours.from": { type: "clock", about: "The quiet hours start, as HH:MM" },
  "notifications.quietHours.to": { type: "clock", about: "The quiet hours end, as HH:MM" },
  "notifications.bots.mode": { type: "choice", values: ["all", "only"], about: "Notify for all bots or only selected bots" },
  "notifications.bots.ids": { type: "ids", about: "Bot IDs to notify for when notifications.bots.mode is only, comma-separated or none" },
  "notifications.mutedBots": { type: "ids", about: "Bot IDs muted from reply/routine notifications, comma-separated or none" },
  "access.allBots": switches("Every bot can use every project"),
  harness: choice(HARNESSES, "What runs a bot's turn: botkins (built into Botkins, the default), provider (each provider's own tool), copilot (one for every plan) or pi (Pi). Deliberate choices stay when defaults update"),
  "background.keepRunning": switches("The desktop app keeps running when its window closes (for the app's window; this host runs as a service)"),
  "background.runAtStartup": switches("The desktop app starts with the computer (for the app's window; this host starts with `botkins service install`)"),
  "dock.enabled": switches("Show the dock over other apps (the desktop app on a Mac or Windows)"),
  "dock.style": choice(DOCK_STYLES, "The dock's shape: droplet (one drop of glass), composer (your primary bot on a message box) or roster (every bot)"),
  "dock.place": choice(DOCK_PLACES, "Where the dock sits: top, left, right, bottom-left or bottom-right. Choosing one moves it to the middle of that edge"),
  "sidebar.order": { type: "list", values: SIDEBAR, about: "The order of the places on the side menu: " + SIDEBAR.join(", ") },
  "sidebar.hidden": { type: "list", values: SIDEBAR, about: "The places kept off the side menu, as tiles on the All page: any of " + SIDEBAR.join(", ") + ", or none" },
  "sidebar.collapsed": switches("The side menu shows icons only"),
  "chatDisplay.work": choice(CHAT_WORK, "Work in chat: off (no line under a reply), lines (one quiet line a click opens), or full (that line open). It sets steps and thinking for an older device"),
  "chatDisplay.steps": choice(CHAT_STEPS, "The older pair, which Work in chat replaced: how tool steps show in chat on an older device: open, folded, or failed"),
  "chatDisplay.thinking": choice(CHAT_THINKING, "The older pair, which Work in chat replaced: how thinking shows in chat on an older device: open, folded, or hidden"),
  "chatDisplay.updates": switches("Show interim messages and status updates in chat"),
  "chatDisplay.showThinking": switches("Show chain of thought and reasoning in chat"),
  "chatDisplay.tools": switches("Show tool calls and code steps in chat"),
  "chatDisplay.foldFinishedSteps": switches("Collapse finished work into one expandable line"),
  "chatDisplay.completionPosition": choice(CHAT_COMPLETION_POSITIONS, "Where a chat scrolls once a reply finishes: latest or beginning"),
  "chatDisplay.botTap": choice(CHAT_BOT_TAPS, "What selecting a bot opens: main, latest, or new"),
  "chatDisplay.busyDelivery": choice(CHAT_BUSY_DELIVERIES, "What sending during an active reply does by default: steer, queue, or interrupt"),
  "chatDisplay.richCards": switches("Show rich cards, charts, tables and suggested replies"),
  "chatDisplay.markdown": switches("Render replies as Markdown"),
  "chatDisplay.highlight": switches("Syntax highlight code blocks"),
  "chatDisplay.wrapCode": switches("Wrap long lines in code blocks"),
  "chatDisplay.timestamps": switches("Show timestamps under messages"),
  "chatDisplay.realtimeReactions": switches("Deliver emoji reactions immediately instead of with the next message"),
  "chatDisplay.usageLine": switches("Show a faint line of tokens and cost under each finished reply"),
  "chatDisplay.usageLineShows": choice(CHAT_USAGE_LINES, "What the usage line under a reply shows: tokens, or cost (tokens and cost)"),
  carouselOrder: { type: "ids", about: "Synced agent carousel order (bot IDs or hostId::botId refs), comma-separated or none" },
  chatChipOrder: { type: "ids", about: "Synced Threads view order, the first is the default view (all, unread, running, archived, section:<id>), comma-separated or none" },
  "proactive.chatMode": choice(["main", "new"], "Where your proactive chat alerts land: Main chat or New chat every time"),
  "proactive.enabled": switches("Experimental: the computer's switch for the Proactive agent (each bot's own is `botkins bots proactive`)"),
  "workspacePrune.auto": switches("Automatically prune old workspace runs at startup and once a day"),
  "workspacePrune.keepDays": { type: "int", min: MIN_KEEP_DAYS, max: MAX_KEEP_DAYS, about: "Days of run history to keep before auto-pruning (1 to 3650)" },
  "workspacePrune.mode": choice(PRUNE_MODES, "How auto-pruning compacts old runs: trim (drop tool inputs/outputs) or delete (remove old runs)"),
  modelMeter: choice(MODEL_METER_VALUES, "The Botkins harness's model meter, a line about context, tokens and API price after each tool round: auto (on for frontier models, the default), on or off"),
  harnessEngine: choice(HARNESS_ENGINE_VALUES, "The engine that runs the Botkins harness: botkins (Botkins, the default) or legacy (Botkins legacy, the older Pi-based engine). The old names next and standard still work. A chat's next turn uses the new one"),
  toolLoading: choice(TOOL_LOADING_VALUES, "How tools load on a turn: auto (the default: on demand behind tool_search on the Botkins harness, all up front on other harnesses), always (all allowed tools up front on every harness) or deferred (on-demand tools behind tool_search on every harness)"),
  "timezones.home": { type: "timezone", about: "Owner home IANA time zone (for example America/Chicago, or clear)" },
  "timezones.work": { type: "timezone", about: "Optional owner work IANA time zone (for example America/New_York, or clear)" },
};
/** What each choice of the preference `harness` is, in a sentence. */
export const HARNESS_ABOUT = {
  copilot: "One harness runs every chat, and each plan answers its own model requests",
  provider: "Each provider's own tool runs its chats",
  botkins: "Botkins runs the chats itself, every model and plan (the default). Its engine is the preference harnessEngine: Botkins or Botkins legacy",
  pi: "The Pi program runs the chats of GitHub Copilot, ChatGPT, Claude, OpenCode and key-provider models",
};
/**
 * What each engine of the Botkins harness (the preference `harnessEngine`) is called, the same words as the app's
 * Settings › Harness. The ids are canonical; the old ids next and standard are read as botkins and legacy.
 */
export const HARNESS_ENGINE_NAMES = { botkins: "Botkins", legacy: "Botkins legacy" };
/** What each engine of the Botkins harness is, in a sentence. */
export const HARNESS_ENGINE_ABOUT = {
  botkins: "The Botkins harness (default)",
  legacy: "The Botkins legacy harness, the older Pi-based engine",
};
/** The levels of "approval", from the one that asks the most to the one that asks nothing: a later one is looser. */
export const APPROVAL_ORDER = ["ask", "read", "assisted", "all"];
/**
 * What a switch gives bots, for each preference that gives them more room. `gives(now, next)` says what the new value gives
 * (a sentence), or null when it gives nothing more (a tighter level, the same value, or a switch turned off).
 * The command line shows the sentence first and asks (cli/commands/prefs.mjs), and the call refuses without the mark.
 */
export const WIDENS = {
  approval: (now, next) => (APPROVAL_ORDER.indexOf(next) > APPROVAL_ORDER.indexOf(now) ? "The approval level " + next + " is looser than " + now + ": bots get more room, and some of their requests get a yes with no question to the person." : null),
  "access.allBots": (now, next) => (next === true && now !== true ? "Turning on access for all bots lets every bot use every project: the grant that each bot has no longer limits it, so bots get more room." : null),
  teamwork: (now, next) => (next === true && now !== true ? "Turning teamwork on lets a bot bring other bots into a chat to work for it: bots get more room." : null),
  computerUse: (now, next) => (next === true && now !== true ? "Turning on computer use lets bots in owner chats inspect and interact with native apps on this computer." : null),
  realtimeComputerUse: (now, next) => (next === true && now !== true ? "Turning on live computer use allows streaming computer use in owner chats on this computer." : null),
  nativeBrowser: (now, next) => (next === true && now !== true ? "Turning on the built-in browser lets interactive owner-chat bots drive an isolated Chromium instance on this computer to browse public web pages." : null),
  deviceSimulatorAgentControl: (now, next) => (next === true && now !== true ? "Turning on bot simulator control lets attended owner-chat bots list, open, screenshot, and send tap/swipe/text/key input to booted iOS Simulators and Android Emulators." : null),
  // It makes a login item on this computer (desktop/runtime.mjs, setPreferences): a program that starts at each login.
  // An unattended bot that wakes on its own, reads the person's sources and spends their model.
  "proactive.enabled": (now, next) => (next === true && now !== true ? "Turning on the Proactive agent for this computer lets every bot that has its own Proactive agent switched on wake on its own, read what its tools reach (such as your inbox and calendar) and message you, with nobody watching. Each wake uses the model." : null),
  "background.runAtStartup": (now, next) => (next === true && now !== true ? "Turning on run at startup makes Botkins start when the person logs in to this computer: it adds a login item to this computer." : null),
};

/** The settings made whole, as the app shows them. */
function wholeSettings(settings = {}, replies) {
  const notifications = { ...defaultSettings.notifications, ...settings.notifications };
  return {
    ...defaultSettings,
    ...settings,
    appearance: appearanceField(settings.appearance),
    notifications: {
      ...notifications,
      quietHours: { ...defaultSettings.notifications.quietHours, ...settings.notifications?.quietHours },
      bots: { ...defaultSettings.notifications.bots, ...settings.notifications?.bots },
      mutedBots: Array.isArray(settings.notifications?.mutedBots) ? settings.notifications.mutedBots : [],
    },
    access: { ...defaultSettings.access, ...settings.access },
    background: backgroundField(settings.background),
    dock: savedDock(settings.dock),
    sidebar: sidebarField(settings.sidebar),
    chatDisplay: chatDisplayField(settings.chatDisplay),
    carouselOrder: carouselOrderField(settings.carouselOrder),
    usageViews: usageViewsField(settings.usageViews),
    chatChipOrder: chatChipOrderField(settings.chatChipOrder),
    proactive: { ...defaultProactive, ...settings.proactive },
    timezones: timezonesField(settings.timezones),
    workspacePrune: workspacePruneField(settings.workspacePrune),
    toolLoading: toolLoadingField(settings.toolLoading),
    modelMeter: MODEL_METER_VALUES.includes(settings.modelMeter) ? settings.modelMeter : "auto",
    continuityShare: ["off", "people", "all"].includes(settings.continuityShare) ? settings.continuityShare : "off",
    continuityParts: CONTINUITY_PARTS_VALUES.includes(settings.continuityParts) ? settings.continuityParts : "on",
    // Never asked in this computer's window: listed, with no value.
    aiSharing: settings.aiSharing ?? null,
    // A saved old id (next, standard) reads as its canonical engine (botkins, legacy); anything else is the default.
    harnessEngine: normalizeHarnessEngine(settings.harnessEngine) ?? DEFAULT_HARNESS_ENGINE,
    // The limits in force: the person's setting, else the environment's, else unlimited (0).
    tasksMax: taskLimits(settings).tasksMax,
    tasksPerBot: taskLimits(settings).tasksPerBot,
    // Replies at once in force: the person's setting, else the environment's, else unlimited (0) (desktop/host-capacity.mjs).
    ...(replies !== undefined && { repliesMax: replies }),
    // The computer's number of changes per self-improvement review, else the built-in 3 (desktop/hill-climber.mjs).
    selfImprovementMaxChanges: settings.selfImprovementMaxChanges ?? MAX_CHANGES,
  };
}
const lookup = (settings, key) => {
  const value = key.split(".").reduce((at, part) => at?.[part], settings);
  // Work in chat is saved only once someone picks it; until then it is what the older pair says
  // (the same rule as `workFromPair` in src/shared/workStory.ts), so the list always has a value for it.
  if (key === "chatDisplay.work" && value === undefined) {
    const { steps, thinking } = settings?.chatDisplay ?? {};
    return steps === "open" || thinking === "open" ? "full" : "lines";
  }
  if (key === "chatDisplay.showThinking" && value === undefined) {
    const cd = settings?.chatDisplay ?? {};
    if (cd.work !== undefined) return cd.work !== "off";
    return cd.thinking !== "hidden" && settings?.showThinking !== false;
  }
  if (key === "chatDisplay.tools" && value === undefined) {
    return settings?.chatDisplay?.work !== "off";
  }
  return value;
};
/** A preference's own key: exactly one of the list. */
function preference(key) {
  if (typeof key !== "string" || !Object.hasOwn(PREFERENCES, key)) throw bad("There is no preference called " + (typeof key === "string" && key.length <= 60 && /^[\w.-]+$/.test(key) ? key : "that") + ". The keys are: " + Object.keys(PREFERENCES).join(", ") + ".", "NOT_FOUND");
  return PREFERENCES[key];
}
/** A value as the app takes it, or a refusal that says what the key takes. */
function parsePreference(key, spec, value) {
  const refuse = (what) => bad(key + " takes " + what + ".");
  switch (spec.type) {
    case "boolean": {
      if (typeof value === "boolean") return value;
      const word = typeof value === "string" ? value.trim().toLowerCase() : "";
      if (ON.includes(word)) return true;
      if (OFF.includes(word)) return false;
      throw refuse("on or off");
    }
    case "choice": {
      const word = typeof value === "string" ? value.trim().toLowerCase() : "";
      if (key === "harness" && word === "omp") return "omp";
      // An engine takes its canonical id (botkins, legacy) or an old one (next, standard) from an older script or client.
      if (key === "harnessEngine") {
        const engine = normalizeHarnessEngine(word);
        if (!engine) throw refuse("one of " + spec.values.join(", ") + " (the old names next and standard still work)");
        return engine;
      }
      const found = spec.values.find((item) => item.toLowerCase() === word);
      if (!found) throw refuse("one of " + spec.values.join(", "));
      return found;
    }
    case "list": {
      const words = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
      if (!words || words.some((item) => typeof item !== "string")) throw refuse("some of " + spec.values.join(", ") + ", or none");
      const items = words.map((item) => item.trim()).filter(Boolean);
      if (items.length === 1 && items[0].toLowerCase() === "none") return [];
      const found = items.map((item) => spec.values.find((entry) => entry.toLowerCase() === item.toLowerCase()));
      if (found.some((item) => !item)) throw refuse("some of " + spec.values.join(", ") + ", or none");
      return [...new Set(found)];
    }
    case "ids": {
      const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
      if (!raw || raw.some((item) => typeof item !== "string")) throw refuse("comma-separated IDs, or none");
      const items = raw.map((item) => item.trim()).filter(Boolean);
      if (items.length === 1 && items[0].toLowerCase() === "none") return [];
      if (items.length > 200 || items.some((id) => id.length > 128 || id.includes("\0"))) throw refuse("up to 200 IDs (max 128 characters each)");
      return [...new Set(items)];
    }
    case "color": {
      const word = typeof value === "string" ? value.trim() : "";
      if (word.toLowerCase() === "theme") return "theme";
      if (/^#[0-9a-f]{6}$/i.test(word)) return word;
      throw refuse("theme, or a color such as #3366cc");
    }
    case "clock": {
      const word = typeof value === "string" ? value.trim() : "";
      if (!CLOCK.test(word)) throw refuse("a time of day as HH:MM, such as 22:30");
      return word;
    }
    case "turns": {
      // A number, or its word: "off" (or 0) and 5 to 30. The app checks the range.
      const word = typeof value === "string" ? value.trim().toLowerCase() : value;
      const turns = OFF.includes(word) ? 0 : typeof word === "number" ? word : /^\d{1,2}$/.test(word) ? Number(word) : NaN;
      if (turns !== 0 && !(Number.isInteger(turns) && turns >= AUTO_SUMMARIZE_MIN && turns <= AUTO_SUMMARIZE_MAX)) throw refuse("off, or a number of turns from " + AUTO_SUMMARIZE_MIN + " to " + AUTO_SUMMARIZE_MAX);
      return turns;
    }
    case "minutes": {
      const word = typeof value === "string" ? value.trim().toLowerCase() : value;
      const minutes = OFF.includes(word) ? 0 : typeof word === "number" ? word : /^\d{1,4}$/.test(word) ? Number(word) : NaN;
      if (minutes !== 0 && !(Number.isInteger(minutes) && minutes >= spec.min && minutes <= spec.max)) throw refuse("off, or " + spec.min + " to " + spec.max + " minutes");
      return minutes;
    }
    case "count": {
      // "default" clears the person's setting: the limit is then the environment's, else the built-in one.
      if (value === null || (typeof value === "string" && value.trim().toLowerCase() === "default")) return null;
      const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,3}$/.test(value.trim()) ? Number(value.trim()) : NaN;
      if (!Number.isInteger(n) || n < spec.min || n > spec.max) throw refuse("a number from " + spec.min + " to " + spec.max + ", or default");
      return n;
    }
    case "limit": {
      // "default" clears the person's setting (the environment's limit, else none); "unlimited" (or 0) sets none.
      if (value === null || (typeof value === "string" && value.trim().toLowerCase() === "default")) return null;
      if (value === 0 || (typeof value === "string" && /^(unlimited|none|0)$/i.test(value.trim()))) return 0;
      const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,5}$/.test(value.trim()) ? Number(value.trim()) : NaN;
      if (!Number.isInteger(n) || n < spec.min || n > spec.max) throw refuse("a number from " + spec.min + " to " + spec.max + ", unlimited, or default");
      return n;
    }
    case "int": {
      const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,5}$/.test(value.trim()) ? Number(value.trim()) : NaN;
      if (!Number.isInteger(n) || n < spec.min || n > spec.max) throw refuse("a whole number from " + spec.min + " to " + spec.max);
      return n;
    }
    case "text":
      if (typeof value !== "string" || value.length > spec.max) throw refuse("text of up to " + spec.max + " characters");
      return value;
    case "number": {
      const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,4}$/.test(value.trim()) ? Number(value.trim()) : NaN;
      if (!spec.values.includes(n)) throw refuse("one of " + spec.values.join(", "));
      return n;
    }
    case "timezone": {
      if (value === null) return null;
      const word = typeof value === "string" ? value.trim() : "";
      if (!word || /^(none|clear|null|unset|default)$/i.test(word)) return null;
      const normalized = normalizeTimeZone(word);
      if (!normalized) throw refuse("an IANA time zone such as America/Chicago, or clear");
      return normalized;
    }
    default:
      throw refuse("a different value");
  }
}
/** The app's own patch for one key: "notifications.quietHours.from" is { notifications: { quietHours: { from } } }. */
const patchOf = (key, value) => key.split(".").reduceRight((inner, part) => ({ [part]: inner }), value);

/** A name from a short list: exact (any capitals), then the one that starts with it. */
function named(list, ref, what, see) {
  const wanted = typeof ref === "string" ? ref.trim().toLowerCase() : "";
  if (!wanted || wanted.length > 60) throw bad("Give " + what + ". " + see);
  const exact = list.filter((entry) => entry.id === wanted || entry.name.toLowerCase() === wanted);
  const found = exact.length ? exact : list.filter((entry) => entry.id.startsWith(wanted) || entry.name.toLowerCase().startsWith(wanted));
  if (found.length > 1) throw bad("More than one " + what + " starts with " + wanted + ": " + found.map((entry) => entry.id).join(", ") + ".", "AMBIGUOUS");
  if (!found.length) throw bad("There is no " + what + " called " + wanted + ". " + see, "NOT_FOUND");
  return found[0];
}
const macTools = () => MAC_TOOLS.map((id) => ({ id, name: MAC_TOOL_NAMES[id] ?? id }));

/**
 * @param workspace  The app's workspace.
 * @param handlers   `runtime.handlers`.
 */
export function prefsApi({ workspace, handlers }) {
  const settings = () => {
    const prefs = wholeSettings(workspace.state.settings, workspace.replyLimits?.().repliesMax);
    prefs.proactive.chatMode = workspace.proactive.chatMode();
    return prefs;
  };
  const view = (only) => Object.fromEntries(Object.keys(PREFERENCES).filter((key) => !only || key === only).map((key) => [key, lookup(settings(), key)]));
  const days = (value, allowed = USAGE_DAYS) => {
    const count = value === undefined || value === null ? 30 : Number(value);
    if (!allowed.includes(count)) throw bad("Choose " + allowed.slice(0, -1).join(", ") + " or " + allowed.at(-1) + " days.");
    return count;
  };
  // A report's other filters and its grouping (usage.mjs usageFilters), each checked by the report itself.
  const reportFilters = (value) => {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) throw bad("Give the filters as { botId, chatId, billing, group }.");
    if (value.billing !== undefined && !BILLING_KINDS.includes(value.billing)) throw bad("--billing is " + BILLING_KINDS.join(", ") + ".");
    if (value.group !== undefined && !USAGE_GROUPS.includes(value.group)) throw bad("--group is day, week or month.");
    return Object.fromEntries(["botId", "chatId", "billing", "group"].filter((key) => typeof value[key] === "string" && value[key]).map((key) => [key, value[key]]));
  };
  // A harness to narrow a usage report to: none, or its id (usage.mjs harnessOf).
  const harnessOption = (value) => {
    if (value === undefined || value === null) return {};
    if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value)) throw bad("Choose a harness by its id, such as botkins, copilot or claude.");
    return { harness: value };
  };
  return {
    // The socket cannot attest an owner gesture. Edits go through Settings or a reviewed proposal.
    "orchestration.list": () => workspace.state.settings.orchestrationRules ?? [],
    /** What delegated work would run on: { botId?, role?, workType?, provider?, model?, effort? }. */
    "orchestration.preview": ([input]) => handlers.previewOrchestration(input && typeof input === "object" && !Array.isArray(input) ? input : {}),

    // ── Preferences ──
    /** The preferences by their keys: all of them, or the one named. */
    "preferences.get": ([key]) => {
      if (key !== undefined && key !== null) preference(key);
      return view(key ?? undefined);
    },
    /**
     * Sets one preference. The answer is { key, value }, the value as it is now.
     * `options`: { agreed?: true }. A switch that gives bots more room (`WIDENS`: a looser approval level, access for all bots
     * switched on, teamwork switched on, run at startup switched on) needs `agreed: true`: the caller showed the person what it gives and got a yes.
     * The command line does that (`--yes`, or the question at a terminal). A change that gives nothing more needs no mark.
     */
    async "preferences.set"([key, value, options]) {
      const spec = preference(key);
      const parsed = parsePreference(key, spec, value);
      const gives = Object.hasOwn(WIDENS, key) ? WIDENS[key](lookup(settings(), key), parsed) : null;
      if (gives && options?.agreed !== true) throw bad(gives + " Show that to the person, and give `{ \"agreed\": true }` after the value (on the command line, `--yes`).", "NEEDS_YES");
      if (key === "proactive.chatMode") await handlers.setProactiveChatMode(parsed);
      else await handlers.setPreferences(patchOf(key, parsed));
      return { key, value: lookup(settings(), key) };
    },

    /**
     * What can run a bot's turn: { chosen, choices: [{ id, about }], engines, programs: [...] }. `programs` are the harnesses that are a
     * program of their own (Pi), each with whether it is installed. The choice is the preference `harness`.
     * `engines` is { chosen, choices: [{ id, name, about }] }: the engines of the Botkins harness, the preference `harnessEngine`.
     */
    async "preferences.harnesses"() {
      const programs = await handlers.harnesses();
      return {
        chosen: lookup(settings(), "harness"),
        choices: HARNESSES.map((id) => ({ id, about: HARNESS_ABOUT[id] ?? "" })),
        engines: {
          chosen: lookup(settings(), "harnessEngine"),
          choices: HARNESS_ENGINE_VALUES.map((id) => ({ id, name: HARNESS_ENGINE_NAMES[id] ?? id, about: HARNESS_ENGINE_ABOUT[id] ?? "" })),
        },
        programs: (Array.isArray(programs) ? programs : []).map((entry) => ({
          id: entry.id,
          name: entry.name,
          installed: entry.installed !== false,
          ...(entry.version && { version: entry.version }),
          ...(entry.message && { message: entry.message }),
          ...(entry.error && { error: entry.error }),
          ...(entry.install && { install: entry.install }),
        })),
      };
    },

    // ── Usage ──
    /** Turns, tokens and cost over 7, 30 or 90 days, by day, model, bot and harness; of one harness when it is named. */
    /**
     * `filters` (optional, "usage-cost-v2"): { botId?, chatId?, billing?, group? }. The answer adds the series by
     * `group`, the ten most expensive chats and the rule-based tips (desktop/usage.mjs).
     */
    "usage.report": ([period, harness, filters]) => withoutSamples(handlers.usage(days(period), { ...harnessOption(harness), ...reportFilters(filters) })),
    /** The per-turn ledger, newest first: [{ chatId?, botId?, limit? }]. */
    "usage.turns": ([options]) => {
      const o = options && typeof options === "object" ? options : {};
      if (o.limit !== undefined && (!Number.isInteger(o.limit) || o.limit < 1 || o.limit > 500)) throw bad("--limit is a whole number from 1 to 500.");
      return handlers.usageTurns({ ...(typeof o.chatId === "string" && { chatId: o.chatId }), ...(typeof o.botId === "string" && { botId: o.botId }), ...(o.limit && { limit: o.limit }) });
    },
    /** A Botkins Router job's usage and trace (usage.mjs jobUsage): [jobId]. */
    "usage.job": ([jobId]) => {
      if (typeof jobId !== "string" || !jobId || jobId.length > 80) throw bad("Name the job by its id (the routed run that began it).");
      const report = handlers.jobUsage(jobId);
      if (!report) throw bad("There is no Botkins Router job with that id.");
      return report;
    },
    /** One chat's breakdown, the /cost data: [chatId, { limit? }]. */
    "usage.chat": ([chatId, options]) => {
      if (typeof chatId !== "string" || !chatId) throw bad("Name the chat by its id (`botkins chats list` shows them).");
      return handlers.chatUsage(chatId, options?.limit ? { limit: options.limit } : undefined);
    },
    /** One chat's prompt cache window status and recent request rows: [chatId, { limit? }]. */
    "usage.cache": ([chatId, options]) => {
      if (typeof chatId !== "string" || !chatId) throw bad("Name the chat by its id (`botkins chats list` shows them).");
      return handlers.chatCache(chatId, options?.limit ? { limit: options.limit } : undefined);
    },
    /** The Prices view: the source and its date, the overrides, and with a model its price. */
    "usage.prices": ([model]) => handlers.usagePrices(typeof model === "string" && model ? model : undefined),
    /** Sets a model's price override, USD per 1M tokens: [model, { input, output, cacheRead?, cacheWrite? }]. */
    async "usage.prices.set"([model, prices]) {
      if (typeof model !== "string" || !model.trim()) throw bad("Name the model.");
      const target = model.trim();
      const lower = target.toLowerCase();
      const overrides = Object.fromEntries(
        Object.entries(workspace.state.settings.pricing?.overrides ?? {}).filter(([k]) => k.toLowerCase() !== lower),
      );
      overrides[target] = prices;
      await handlers.setPreferences({ pricing: { overrides } });
      return handlers.usagePrices(target);
    },
    /** Takes a model's override away: [model]. */
    async "usage.prices.unset"([model]) {
      if (typeof model !== "string" || !model.trim()) throw bad("There is no price override for that model.", "NOT_FOUND");
      const overrides = { ...(workspace.state.settings.pricing?.overrides ?? {}) };
      const target = model.trim();
      const match = Object.hasOwn(overrides, target) ? target : Object.keys(overrides).find((k) => k.toLowerCase() === target.toLowerCase());
      if (!match) throw bad("There is no price override for that model.", "NOT_FOUND");
      delete overrides[match];
      await handlers.setPreferences({ pricing: { overrides } });
      return handlers.usagePrices();
    },
    /**
     * The same period as a CSV file: { name, days, text }. It is made from the recorded runs and
     * kept nowhere (the phone's export is kept as a file of the first bot; this one is not).
     */
    "usage.export": async ([period, harness, shape]) => {
      const range = days(period);
      // With a shape ({ format, tab, scope, orientation }), the Usage screen's export (usage-export.mjs).
      if (shape !== undefined && shape !== null) {
        const file = await handlers.usageExportHere({ days: range, ...harnessOption(harness), tab: "overview", scope: "view", format: "csv", ...(typeof shape === "object" ? shape : {}) });
        return { ...file, days: range };
      }
      return { name: "botkins-usage-" + range + "d.csv", days: range, text: usageCsv(workspace.state, { days: range, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...harnessOption(harness) }) };
    },

    // ── The cache ──
    /** { bytes, catalogs }: the window's cache (none on this host), and the bot menus kept. */
    "cache.info": () => handlers.cacheInfo(),
    /** Forgets the bot menus (they are built again at their next use) and the window's cache. */
    async "cache.clear"() {
      await handlers.clearCache();
      return { cleared: true, ...(await handlers.cacheInfo()) };
    },

    // ── Built-in browser profile ──
    /** Stops the built-in Chromium browser if running and deletes its persistent profile data. */
    "browser.clearProfile": () => handlers.clearNativeBrowserProfile(),

    // ── Workspace storage & pruning ──
    "workspace.stats": () => handlers.workspaceStats(),
    async "workspace.prune"([options]) {
      return handlers.workspacePrune(options ?? {});
    },

    // ── The Mac tools ──
    /** The level of each tool, whether imsg is installed, and which permissions macOS has allowed. Off a Mac, the app's own answer: not available. */
    "macTools.status": () => handlers.macToolsStatus(),
    /**
     * Sets one tool to off, read or interact. Off a Mac the app's own refusal is the answer.
     * `options`: { agreed?: true }. A level that gives bots more than the one now (read the mail, send as the person)
     * needs `agreed: true`: the caller showed the person what it gives and got a yes. The command line does that.
     */
    async "macTools.set"([ref, level, options]) {
      const found = named(macTools(), ref, "Mac tool", "They are: " + MAC_TOOLS.join(", ") + ".");
      if (!MAC_LEVELS.includes(level)) throw bad("A level is one of " + MAC_LEVELS.join(", ") + ".");
      // (A computer that is not a Mac gets no question: the app refuses any level above off, and that is the answer.)
      const now = workspace.mac.levels()[found.id];
      if (workspace.mac.available() && MAC_LEVELS.indexOf(level) > MAC_LEVELS.indexOf(now) && options?.agreed !== true) {
        throw bad("The level " + level + " gives bots more of " + found.name + " than " + now + ": they read or send as the person on this Mac. Show that to the person, and give `{ \"agreed\": true }` after the level (on the command line, `--yes`).", "NEEDS_YES");
      }
      return { tool: found.id, name: found.name, ...(await handlers.setMacTool(found.id, level)) };
    },
  };
}
