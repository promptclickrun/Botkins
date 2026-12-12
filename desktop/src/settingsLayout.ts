// Settings' layout as plain data: the side list's groups, the entries that hold more than one page,
// each page's words for search, and where an older tab name opens. No React or DOM, so
// test/settings-layout.test.mjs reads it as it is. src/Settings.tsx draws it.
//
// The owner's cleanup (2026-12-05): the runtime plumbing (harness, tool loading, prompt cache, the
// node host and its kill switch, the built-in browser, Claude artifacts) is under Advanced, out of
// General; bots are set up on their own page, so there is no Settings › Bots section; permissions,
// approvals and the vault are grouped as Safety.

export type SectionId =
  | "general"
  | "profile"
  | "people"
  | "appearance"
  | "sidebar"
  | "chats"
  | "notifications"
  | "channels"
  | "github"
  | "skills"
  | "marketplace"
  | "mcp"
  | "credentials"
  | "teamwork"
  | "team"
  | "access"
  | "computers"
  | "node"
  | "phone"
  | "voice"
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

/** A group of the side list. One with no title is drawn with a gap, or a rule (`rule`). */
export type SectionGroup = { title?: string; tile?: string; rule?: boolean; ids: SectionId[] };

export const GROUPS: SectionGroup[] = [
  { title: "You", tile: "tide", ids: ["profile", "people", "appearance", "notifications"] },
  { title: "Computers", tile: "rose", ids: ["computers", "this", "team"] },
  { title: "Bots", tile: "fern", ids: ["general", "account", "chats", "teamwork", "voice"] },
  { title: "Safety", tile: "honey", ids: ["access", "credentials"] },
  { title: "Connections", tile: "clay", ids: ["tools", "channels", "github"] },
  { rule: true, ids: ["usage", "advanced", "experimental", "about"] },
];

/**
 * Side-list entries that hold more than one page, shown as tabs across the top. Each child keeps its
 * own id, so older callers that name a child ("Storage", "Node host", "MCP servers") still land on it.
 */
export const CHILDREN: Partial<Record<SectionId, SectionId[]>> = {
  this: ["running", "phone", "storage"],
  tools: ["skills", "mcp", "marketplace"],
  appearance: ["appearance", "sidebar"],
  advanced: ["harness", "images", "node"],
  // Botkins Router ("model-router-v1") sits one step under the default models.
  general: ["general", "router"],
  about: ["about", "feedback"],
};

export const TAB_LABELS: Partial<Record<SectionId, string>> = {
  running: "Running",
  phone: "Phones",
  storage: "Storage",
  node: "Node host",
  skills: "Skills",
  mcp: "MCP servers",
  marketplace: "Marketplace",
  appearance: "Appearance",
  sidebar: "Side menu",
  harness: "Runtime",
  images: "Image generation",
  general: "Default models",
  router: "Botkins Router",
  about: "About",
  feedback: "Send feedback",
};

/** Each page's name, one line about it, and the other words a search finds it by. */
export const SECTION_TEXT: Record<SectionId, { label: string; about: string; words?: string }> = {
  general: { label: "General", about: "Default models, home and work time zones, and upkeep.", words: "default model routines subagents compaction compact on resume upkeep background fast mode thinking time zone timezone home work location geofence places" },
  this: { label: "This computer", about: "How Botkins runs here, its phones and storage.", words: "background startup run keep running tray tasks parallel limits quick chat shortcut option space alt space" },
  running: { label: "Running", about: "Quick Chat, background, startup, and parallel tasks.", words: "background startup run keep running tray tasks parallel limits quick chat shortcut option space alt space" },
  tools: { label: "Apps & Skills", about: "Skills, MCP servers, and the marketplace.", words: "tools apps skills mcp servers marketplace" },
  profile: { label: "Profile", about: "Your name, photo, and bio.", words: "name picture photo about me account" },
  people: { label: "People", about: "People and groups your bots know about.", words: "people groups relationships aliases closeness contacts family" },
  appearance: { label: "Appearance", about: "Theme, color, font, and backdrop.", words: "theme dark light mode color backdrop font text size avatar animations motion thinking style coast current orbit" },
  sidebar: { label: "Side menu", about: "Sidebar places and order.", words: "places order hide show sidebar" },
  chats: { label: "Chat", about: "Chat display, titles, questions, and learning.", words: "work in chat updates thinking tool calls summary approvals clarification completion bubble questions self improvement learning upkeep" },
  notifications: { label: "Notifications", about: "Alerts and quiet hours.", words: "replies routines questions reminders quiet hours test" },
  channels: { label: "Channels", about: "Slack, Telegram, Discord, and iMessage.", words: "channel hooks slack telegram discord imessage pairing allowlist publish" },
  github: { label: "GitHub", about: "Botkins Agent installations and repos.", words: "github app botkins-agent mention repo install webhook pull request issue" },
  skills: { label: "Skills", about: "Installed skills and folders.", words: "skill scripts commands" },
  marketplace: { label: "Marketplace", about: "Bots, apps, skills, and more.", words: "market apps plugins agents bots pi packages recipes composio" },
  mcp: { label: "MCP servers", about: "Model Context Protocol tool servers.", words: "mcp server tools oauth catalog" },
  credentials: { label: "Credential Vault", about: "Encrypted API keys and logins.", words: "credentials vault keys secrets passwords proton pass 1password bitwarden" },
  teamwork: { label: "Teamwork", about: "Bot-to-bot handoffs.", words: "handoff delegate together" },
  team: { label: "Team", about: "Members, roles, and requests.", words: "requests invite members groups roles admin" },
  access: { label: "Permissions", about: "Bots, routines, Spaces, standing recipients and verification codes.", words: "access permissions bots routines spaces recipients codes otp verification approvals computer use simulators projects safety" },
  computers: { label: "All computers", about: "Every computer, its version, and its updates.", words: "computers and teams remote host pair join link update all version upgrade fleet" },
  node: { label: "Node host", about: "Run remote tasks on this computer.", words: "node host server headless kill switch pause shared folders grants audit" },
  phone: { label: "Phone", about: "Paired phones and devices.", words: "pair devices mobile qr" },
  voice: { label: "Voice", about: "Engine picker, dictation, reading aloud, and live calls.", words: "speech live voice microphone tts transcription engine picker vibe shortlist hold to dictate accessibility" },
  usage: { label: "Usage", about: "Token and spend breakdown.", words: "tokens cost spend runs" },
  storage: { label: "Storage", about: "Workspace history and cache.", words: "downloaded faces purge cache clear storage prune workspace trim runs archive" },
  // The id stays "account" so /login and older callers still land here.
  account: { label: "Model providers", about: "Provider sign-ins and API keys.", words: "login sign in api key copilot claude openai providers limits subscription" },
  advanced: { label: "Advanced", about: "What runs your bots, and this computer's node host.", words: "advanced" },
  harness: {
    label: "Runtime",
    about: "Harness, tool loading, prompt cache, built-in browser and Claude artifacts.",
    words: "harness botkins next standard engine pi copilot sdk provider cli codex claude code opencode tool loading deferred always on demand prompt cache keep longer tool timeout built-in browser native browser headless claude artifacts grants",
  },
  images: { label: "Image generation", about: "Which provider makes pictures when a bot is asked for one.", words: "image images picture pictures generation generate dall-e gpt image nano banana gemini imagen fal flux stable diffusion automatic1111 forge comfyui chatgpt subscription azure foundry mai" },
  router: { label: "Botkins Router", about: "Pick the cheapest model and pattern for each turn from a pool of your models.", words: "router botkins router fusion pool lite balanced ultra cascade critique cheapest model tier frontier reviewer decision" },
  experimental: { label: "Experimental", about: "Early features in preview.", words: "proactive beta" },
  feedback: { label: "Send feedback", about: "Report a bug or request a feature.", words: "bug feature issue report diagnostics" },
  about: { label: "About", about: "Version, updates, privacy, and feedback.", words: "version update electron chromium platform privacy telemetry analytics usage diagnostics object id device id" },
};

/** The side-list entry a page sits under. */
export function parentOf(id: SectionId): SectionId {
  for (const [parent, kids] of Object.entries(CHILDREN)) if (kids?.includes(id)) return parent as SectionId;
  return id;
}

/** The pages under an entry (itself when it has none). */
export const pagesOf = (id: SectionId): SectionId[] => CHILDREN[id] ?? [id];

/** What a search reads for one page: its name, its tab name and its words. */
export function searchText(id: SectionId): string {
  const s = SECTION_TEXT[id];
  return (s.label + " " + (TAB_LABELS[id] ?? "") + " " + (s.words ?? "")).toLowerCase();
}

/** Whether a page answers to a search: every word typed is in its text. Every page answers to an empty one. */
export function pageMatches(id: SectionId, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = searchText(id);
  return terms.every((term) => text.includes(term));
}

/**
 * The page a search jumps to under an entry, or undefined when nothing under it matches. The entry
 * itself counts, so "advanced" opens Advanced's first page.
 */
export function pageFor(entry: SectionId, query: string, pages: SectionId[] = pagesOf(entry)): SectionId | undefined {
  if (!query.trim()) return pages[0];
  return pages.find((page) => pageMatches(page, query)) ?? (pageMatches(entry, query) ? pages[0] : undefined);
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
    "side menu": "sidebar",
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
    safety: "access",
    harness: "harness",
    runtime: "harness",
    "claude artifacts": "harness",
    "built-in browser": "harness",
    "image generation": "images",
    images: "images",
    advanced: "harness",
    router: "router",
    "botkins router": "router",
    "model router": "router",
  };
  if (legacy[key]) return legacy[key];
  const match = (Object.keys(SECTION_TEXT) as SectionId[]).find((id) => id === key || SECTION_TEXT[id].label.toLowerCase() === key);
  return match ?? "general";
}
