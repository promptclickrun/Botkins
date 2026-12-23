// Settings' layout as plain data: the side list's groups, the entries that hold more than one page,
// each page's words for search, and where an older tab name opens. No React or DOM, so
// test/settings-layout.test.mjs reads it as it is. src/Settings.tsx draws it.
//
// Top-level entries and drill-downs use stable ids, independent of the words on the screen.

import { CONTROLS } from "./settingsControls.ts";

export type SectionId =
  | "overview"
  | "history"
  | "defaults"
  | "decision"
  | "pool"
  | "limits"
  | "sliders"
  | "quiet"
  | "roster"
  | "permissions"
  | "zones"
  | "general"
  | "profile"
  | "people"
  | "appearance"
  | "dock"
  | "chats"
  | "notifications"
  | "channels"
  | "github"
  | "skills"
  | "hooks"
  | "marketplace"
  | "mcp"
  | "credentials"
  | "teamwork"
  | "team"
  | "access"
  | "device"
  | "computers"
  | "node"
  | "phone"
  | "voice"
  | "personalities"
  | "usage"
  | "storage"
  | "account"
  | "experimental"
  | "feedback"
  | "about"
  | "running"
  | "this"
  | "tools"
  | "advanced"
  | "harness"
  | "router"
  | "images";

/** The views of a bot's page that older callers opened in Settings ("Capabilities", "Bot", "Memory"…). */
export type BotView = "profile" | "model" | "tools" | "capabilities" | "memory";

export type SectionGroup = { title?: string; ids: SectionId[] };

export const GROUPS: SectionGroup[] = [
  { ids: ["overview"] },
  { title: "Intelligence", ids: ["general", "account", "router", "usage"] },
  { title: "You", ids: ["appearance", "dock", "chats", "personalities", "voice", "notifications"] },
  { title: "Bots and people", ids: ["roster", "tools", "permissions"] },
  { title: "This setup", ids: ["this", "advanced"] },
];

/**
 * Side-list entries that hold more than one page, shown as rows. Each child keeps its
 * own id, so older callers that name a child ("Storage", "Node host", "MCP servers") still land on it.
 */
export const CHILDREN: Partial<Record<SectionId, SectionId[]>> = {
  overview: ["history"],
  general: ["defaults", "decision"],
  account: ["limits"],
  router: ["pool"],
  appearance: ["sliders"],
  notifications: ["quiet"],
  roster: ["profile", "team", "people", "teamwork", "zones"],
  tools: ["channels", "github", "mcp", "skills", "hooks", "marketplace"],
  permissions: ["access", "device", "credentials"],
  this: ["computers", "phone", "storage"],
  advanced: ["harness", "running", "images", "node", "experimental", "about", "feedback"],
};

/** Each page's name, one line about it, and the other words a search finds it by. */
export const SECTION_TEXT: Record<SectionId, { label: string; about: string; words?: string }> = {
  overview: { label: "Overview", about: "Team settings and shortcuts.", words: "home quick settings" },
  history: { label: "Recent changes", about: "Review and undo recent preferences.", words: "history undo clock restore" },
  general: { label: "Models & thinking", about: "The team default and thinking level.", words: "general default model fast mode effort reasoning" },
  defaults: { label: "All defaults", about: "Models for bots, background work and failover.", words: "override model backup failover hold orchestration rules delegation delegated reasoning effort allowed routines subagents compaction compact on resume upkeep background decision classifier routing avatar generation bot studio drawing" },
  sliders: { label: "Thinking style", about: "Choose how thinking levels look.", words: "slider scene coast current orbit animation" },
  quiet: { label: "Quiet hours", about: "Schedule when notifications are silent.", words: "notifications schedule silence start end overnight" },
  roster: { label: "Team & people", about: "Your bots and teammates.", words: "roster" },
  permissions: { label: "Permissions", about: "Access and sharing.", words: "safety" },
  zones: { label: "Time zones and location", about: "Your home and work clocks.", words: "timezone home work location geofence places" },
  this: { label: "Devices", about: "Computers, phones and storage.", words: "this computer" },
  running: { label: "Running", about: "Quick Chat, background, startup, parallel tasks and replies.", words: "background startup run keep running tray tasks parallel limits replies at once concurrent sessions capacity queue quick chat shortcut option space alt space" },
  tools: { label: "Apps & skills", about: "Connections for your bots.", words: "tools connections integrations connected apps" },
  profile: { label: "Profile", about: "Your name, photo, and bio.", words: "name picture photo about me account" },
  people: { label: "People", about: "People and groups your bots know about.", words: "people groups relationships aliases closeness contacts family" },
  appearance: { label: "Appearance", about: "Light and dark, color, text size and motion.", words: "accessibility a11y accent theme dark light mode contrast color backdrop mesh grid font text size bubble avatar animations reduce motion link previews" },
  dock: { label: "Dock", about: "Your bots over other apps: style and place.", words: "dock floating bar droplet composer roster widget desktop overlay always on top message talk anywhere" },
  chats: { label: "Chat", about: "Chat display, titles, questions, and learning.", words: "work in chat updates thinking tool calls summary approvals clarification completion position beginning bubble questions self improvement learning learn as you go show learning updates learning history undo upkeep queue steer interrupt usage tokens cost routine chats default project" },
  notifications: { label: "Notifications", about: "Alerts and per-bot filters.", words: "replies routines questions reminders test muted goal letters" },
  channels: { label: "Channels", about: "Slack, Telegram, Discord, and iMessage.", words: "channel hooks slack telegram discord imessage pairing allowlist publish" },
  github: { label: "GitHub", about: "Botkins Agent installations and repos.", words: "github app botkins-agent mention repo install webhook pull request issue" },
  skills: { label: "Skills", about: "Installed skills and folders.", words: "skill scripts commands" },
  hooks: { label: "Hooks", about: "Commands that run at chat events.", words: "hook hooks lifecycle pre tool post tool formatter lint prettier event command automation" },
  marketplace: { label: "Marketplace", about: "Bots, apps, plugins and flows.", words: "market apps plugins agents bots flows recipes composio" },
  mcp: { label: "MCP servers", about: "Model Context Protocol tool servers.", words: "mcp server tools oauth catalog" },
  credentials: { label: "Credential Vault", about: "Encrypted API keys and logins.", words: "credentials vault keys secrets passwords proton pass 1password bitwarden" },
  teamwork: { label: "Teamwork", about: "Bot-to-bot handoffs.", words: "handoff delegate together" },
  team: { label: "Team", about: "Members, roles, and requests.", words: "requests invite members groups roles admin" },
  access: { label: "Bot access", about: "Bots, routines, Spaces, standing recipients and verification codes.", words: "access permissions bots routines spaces recipients codes otp verification approvals computer use simulators projects safety" },
  device: { label: "Device access", about: "AI sharing, and what this computer lets Botkins use.", words: "ai sharing consent privacy accessibility screen recording microphone notifications full disk access permissions system" },
  computers: { label: "All computers", about: "Every computer, its version, and its updates.", words: "computers and teams remote host pair join link update all version upgrade fleet" },
  node: { label: "Node host", about: "Run remote tasks on this computer.", words: "node host server headless kill switch pause shared folders grants audit" },
  phone: { label: "Phone", about: "Paired phones and devices.", words: "pair devices mobile qr" },
  voice: { label: "Voice", about: "Engine picker, dictation, reading aloud, and live calls.", words: "speech live voice microphone tts transcription engine picker vibe shortlist hold to dictate accessibility read replies aloud speed playback audio system on device local models sample" },
  personalities: { label: "Personalities", about: "Choose how each bot sounds and writes.", words: "personality tone style voice bot profile library" },
  usage: { label: "Usage", about: "Token and spend breakdown.", words: "tokens cost spend runs" },
  decision: { label: "Decision model", about: "How Botkins routes requests.", words: "automatic classifier routing project coordinator sensitivity" },
  pool: { label: "Model pool", about: "Models available to Botkins Router.", words: "routing roles tier fast frontier reviewer" },
  limits: { label: "Plans & limits", about: "Provider allowances and reset times.", words: "provider usage plan subscription quota credits resets banked" },
  storage: { label: "Storage", about: "Workspace history and cache.", words: "downloaded faces purge cache clear storage prune workspace trim runs archive" },
  // The id stays "account" so /login and older callers still land here.
  account: { label: "Model providers", about: "Provider sign-ins and API keys.", words: "login sign in api key copilot claude openai providers limits subscription" },
  advanced: { label: "Advanced", about: "What runs your bots, and this computer's node host.", words: "advanced" },
  harness: {
    label: "Runtime",
    about: "Harness, tool loading, prompt cache, built-in browser and Claude artifacts.",
    words: "harness pi packages botkins legacy engine pi-based opencode latest next standard pi copilot sdk provider cli codex claude code tool loading deferred always on demand prompt cache keep longer tool timeout built-in browser native browser headless claude artifacts grants",
  },
  images: { label: "Image generation", about: "Which provider makes pictures when a bot is asked for one.", words: "image images picture pictures generation generate dall-e gpt image nano banana gemini imagen fal flux stable diffusion automatic1111 forge comfyui chatgpt subscription azure foundry mai" },
  router: { label: "Botkins Router", about: "Choose a model for each request from your pool.", words: "router botkins router pool lite balanced ultra cheapest model tier frontier reviewer decision" },
  experimental: { label: "Experimental", about: "Early features in preview.", words: "proactive beta" },
  feedback: { label: "Send feedback", about: "Report a bug or request a feature.", words: "bug feature issue report diagnostics" },
  about: { label: "About", about: "Version, updates, privacy, and feedback.", words: "version update preview beta prerelease go back electron chromium platform privacy telemetry analytics usage diagnostics object id device id" },
};

/** The side-list entry a page sits under. */
export function parentOf(id: SectionId): SectionId {
  for (const [parent, kids] of Object.entries(CHILDREN)) if (kids?.includes(id)) return parent as SectionId;
  return id;
}

/** Search public labels only, never profile data, secrets or the contents of a form. */
export function searchText(id: SectionId): string {
  const s = SECTION_TEXT[id];
  return (s.label + " " + (s.words ?? "") + " " + (CONTROLS[id]?.join(" ") ?? "") + " " + (id === parentOf(id) ? "" : SECTION_TEXT[parentOf(id)].label)).toLowerCase();
}

/** Whether a page answers to a search: every word typed is in its text. Every page answers to an empty one. */
export function pageMatches(id: SectionId, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = searchText(id);
  return terms.every((term) => text.includes(term));
}

export function searchPages(query: string, allowed: SectionId[]): SectionId[] {
  const q = query.trim().toLowerCase();
  const rank = (id: SectionId) => {
    const label = SECTION_TEXT[id].label.toLowerCase();
    if (label === q) return 0;
    if (label.includes(q) || CONTROLS[id]?.some((name) => name.toLowerCase() === q)) return 1;
    return SECTION_TEXT[id].words?.includes(q) ? 2 : 3;
  };
  return GROUPS.flatMap(({ ids }) => ids.flatMap((id) => [id, ...(CHILDREN[id] ?? [])]))
    .filter((id) => allowed.includes(id) && pageMatches(id, q))
    .sort((a, b) => rank(a) - rank(b));
}

/** Minutes from midnight; as in desktop/notify.mjs, equal times mean no silence. */
export function quietRanges(from: string, to: string): [number, number][] {
  const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
  const start = minutes(from), end = minutes(to);
  return start === end ? [] : start < end ? [[start, end]] : [[0, end], [start, 1440]];
}

export function quietLabel(quiet: { enabled: boolean; from: string; to: string }) {
  if (!quiet.enabled || quiet.from === quiet.to) return "Off";
  const time = (value: string) => new Date("2000-01-01T" + value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return time(quiet.from) + " to " + time(quiet.to);
}

/** Older names for the bot views, which now open the bot's own page. */
const BOT_VIEWS: Record<string, BotView> = {
  bot: "model",
  "bot settings": "model",
  "bots & capabilities": "model",
  "bot profile": "profile",
  capabilities: "capabilities",
  "apps & skills": "capabilities",
  tools: "tools",
  "bot tools": "tools",
  "tool loading": "tools",
  memory: "memory",
  "bot memory": "memory",
};

/** The bot-page view an older Settings tab name meant, or undefined when it names a Settings page. */
export function botViewFor(tab: string): BotView | undefined {
  return BOT_VIEWS[tab.trim().toLowerCase()];
}

/** Where an older tab name, a section id or a section label opens. */
export function sectionFor(tab: string): SectionId {
  const key = tab.trim().toLowerCase();
  const legacy: Record<string, SectionId> = {
    general: "general",
    models: "general",
    "default models": "defaults",
    "backup model": "defaults",
    connections: "tools",
    devices: "this",
    profile: "profile",
    "user profile": "profile",
    "account profile": "profile",
    "botkins profile": "profile",
    "mcp servers": "mcp",
    "mcp server": "mcp",
    plugins: "marketplace",
    plugin: "marketplace",
    market: "marketplace",
    marketplace: "marketplace",
    vault: "credentials",
    keys: "credentials",
    credentials: "credentials",
    // Settings that went away with the screens they were for. Their links open the nearest page.
    "side menu": "appearance",
    sidebar: "appearance",
    "start screen": "appearance",
    accessibility: "appearance",
    motion: "appearance",
    behavior: "chats",
    "chats & approvals": "chats",
    approvals: "chats",
    login: "account",
    "github copilot": "account",
    account: "account",
    providers: "account",
    "model providers": "account",
    "phone access": "phone",
    computers: "computers",
    "computers and teams": "computers",
    "other computers": "computers",
    background: "running",
    "this computer": "running",
    "tools and skills": "skills",
    "join a team": "computers",
    node: "node",
    "node host": "node",
    channels: "channels",
    "channel hooks": "channels",
    github: "github",
    "botkins agent": "github",
    speech: "voice",
    "live voice": "voice",
    access: "access",
    "device access": "device",
    "ai sharing": "device",
    safety: "access",
    harness: "harness",
    runtime: "harness",
    "claude artifacts": "harness",
    "built-in browser": "harness",
    "image generation": "images",
    images: "images",
    advanced: "advanced",
    router: "router",
    "botkins router": "router",
    "model router": "router",
  };
  if (Object.hasOwn(legacy, key)) return legacy[key];
  const match = (Object.keys(SECTION_TEXT) as SectionId[]).find((id) => id === key || SECTION_TEXT[id].label.toLowerCase() === key);
  return match ?? "general";
}
