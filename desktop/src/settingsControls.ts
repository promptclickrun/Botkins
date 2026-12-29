// The settings each page holds, by the words on the screen. Search finds a page by any of them and
// says which one matched. test/settings-face.test.mjs fails when a control on a page is missing here.
import type { SectionId } from "./settingsLayout";

export const CONTROLS: Partial<Record<SectionId, readonly string[]>> = {
  general: ["Default model", "Reasoning", "Thinking level", "Fast mode"],
  defaults: [
    "Backup model", "Routines model", "Subagents model", "Computer use model", "Avatar generation", "Upkeep model",
    "Compaction model", "Auto-compact at", "Keep newest", "Compact on resume", "Orchestration rules",
  ],
  decision: ["Sensitivity"],
  account: ["Account", "Prerelease runtimes"],
  router: ["Use Botkins Router", "Prefer plan models", "Router effort"],
  appearance: [
    "Mode", "Light", "Dark", "Theme", "Choose the theme for", "Use a different theme in dark mode", "Backdrop", "Text size", "Font", "Contrast",
    "Bot replies", "Use theme color for bot replies", "Default bubble color", "Use theme color for your messages", "Bubble color", "Home screen", "Avatar animations",
  ],
  sliders: ["Thinking style"],
  chats: [
    "Work in chat", "When sending during a reply", "When a reply finishes", "Default project", "Show name and role", "Show recent threads", "Updates", "Thinking", "Tool calls", "Show usage under replies", "Usage shows", "Show link previews", "Show routine chats",
    "Learn as you go", "Show learning updates", "Learning history", "Bots learn from chats",
    "Real-time emoji reactions", "Animate replies", "Send bot alerts to", "Name chats automatically", "Background upkeep", "Changes per review", "Use what bots know about you",
  ],
  notifications: ["Replies", "Questions and approvals", "Routines", "Reminders", "Goal Briefing Letters", "Muted bots", "Test notification"],
  quiet: ["Silence notifications"],
  voice: ["Working sound", "Voice", "Read replies aloud", "Hold key to dictate anywhere", "Hold key", "Speed", "Find a voice by vibe", "Bot voices", "How you talk", "Azure service"],
  people: ["Share across your bots", "Delete", "Erase permanently"],
  team: ["Admin mode", "Members may share by link", "Visible bots", "Permissions", "Group", "Expires", "Uses", "Name", "Isolated chats", "Find activity", "Check cadence", "Base template", "Expected check interval", "Include future bots"],
  teamwork: ["Bots ask each other for help"],
  zones: ["Home time zone", "Work time zone"],
  channels: [
    "Channel type", "Setup guide", "Name", "Answers as", "Mac host", "Last connection test", "Direct messages", "Who can DM", "Your account", "Tool profile", "Phone alerts", "Interim messages",
    "Groups", "Group replies", "Allowed group IDs", "Daily limit", "Signing secret", "Webhook secret token",
  ],
  github: ["Connection", "Events", "Last delivery", "Default bot", "Extra allowlist (optional)", "Send your gh token to the relay"],
  hooks: ["When it runs"],
  mcp: ["Background sync"],
  approvals: ["Approval level", "Remembered approvals", "Custom question instructions"],
  access: ["Computer use on this computer", "All bots can use every project", "Device simulators", "Allow bots to control simulators"],
  device: ["AI sharing", "Accessibility", "Screen Recording", "Microphone", "Full Disk Access"],
  computers: ["Version", "Last update", "Install updates automatically", "Updates", "Computer", "Pair a new device", "Connect another computer", "Join a team", "Operate all bots in one view"],
  this: ["Computer in use", "Switch computer", "All computers"],
  phone: ["Pair a phone", "Let a phone connect", "Use away from home", "Screen"],
  storage: ["Workspace size", "Keep the last", "Older runs", "Clean up automatically", "Browser cache", "Downloaded faces", "Estimated space saved"],
  harness: [
    "Code Mode", "Keep chats warm", "Tool loading", "Model meter", "Keep prompt cache longer", "Stop a tool that runs longer than",
    "Built-in browser", "Built-in browser display mode", "Keep cookies and logins", "Availability", "Claude artifact model", "Publish without asking",
  ],
  dock: ["Show the dock"],
  running: ["Keep running when the window is closed", "Run at startup", "Global Quick Chat shortcut", "Shortcut", "Replies at once", "Tasks at once", "Tasks at once per bot", "Bots review older tasks they made"],
  images: ["Makes pictures", "Default shape", "ChatGPT sign-in", "Azure resource", "Kind of deployment", "Server address"],
  node: ["Local workspace", "Interrupted conversion", "Status", "Node name", "Last completed request", "Backup location", "Commands", "Add allowlist rule", "Whole computer file access", "Stop being a node host"],
  experimental: ["Proactive agent"],
  feedback: ["Kind", "Title"],
  about: ["Version", "Updates", "Install updates automatically", "Preview builds", "Go back to an earlier version", "Data copy", "Electron", "Chromium", "Platform", "Share usage and diagnostics"],
};

/** The setting on a page that a search means, to name it under the page. */
export function controlFor(id: SectionId, query: string): string | undefined {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return terms.length ? CONTROLS[id]?.find((name) => terms.every((term) => name.toLowerCase().includes(term))) : undefined;
}
