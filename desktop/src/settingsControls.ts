// The settings each page holds, by the words on the screen. Search finds a page by any of them and
// says which one matched. test/settings-face.test.mjs fails when a control on a page is missing here.
import type { SectionId } from "./settingsLayout";

export const CONTROLS: Partial<Record<SectionId, readonly string[]>> = {
  general: ["Default model", "Thinking level", "Fast mode"],
  defaults: [
    "Backup model", "Routines model", "Subagents model", "Computer use model", "Avatar generation", "Upkeep model",
    "Compaction model", "Auto-compact at", "Keep newest", "Compact on resume",
  ],
  decision: ["Sensitivity"],
  account: ["Account", "Prerelease runtimes"],
  router: ["Use Botkins Router", "Prefer plan models", "Router effort"],
  appearance: [
    "Mode", "Light", "Dark", "Accent", "Backdrop", "Choose the theme for", "Text size", "Contrast", "Avatar animations", "Use a different theme in dark mode", "Font",
    "Use theme color for your messages", "Bubble color", "Agent message style", "Use theme color for agent replies", "Show link previews", "Read replies aloud",
  ],
  sliders: ["Thinking style"],
  chats: [
    "Bot replies in bubbles", "Work in chat", "Updates", "Thinking", "Tool calls", "Real-time emoji reactions", "Show routine chats", "Show usage under replies", "Show", "When sending during a reply",
    "Position after response completes", "Default project", "Proactive signals", "Auto-summarize", "Bots learn from chats", "Background upkeep", "Changes per review",
    "Share memory bank across bots", "Personal continuity context",
  ],
  notifications: ["Reminders", "Goal Briefing Letters"],
  quiet: ["Silence notifications"],
  voice: ["Working sound", "Voice", "Read replies aloud", "Hold key to dictate anywhere", "Hold key", "Speed", "How you talk", "Azure service"],
  people: ["Share across your bots", "Erase permanently"],
  team: ["Admin mode", "Members may share by link", "Group", "Expires", "Uses", "Name", "Isolated chats", "Find activity", "Check cadence", "Base template", "Expected check interval", "Include future bots"],
  teamwork: ["Bots ask each other for help"],
  zones: ["Home time zone", "Work time zone", "Phone geofences"],
  channels: [
    "Channel type", "Setup guide", "Name", "Answers as", "Mac host", "Last connection test", "Direct messages", "Who can DM", "Tool profile", "Phone alerts", "Interim messages",
    "Groups", "Group replies", "Allowed group IDs", "Daily limit",
  ],
  github: ["Connection", "Events", "Last delivery", "Default bot", "Extra allowlist (optional)", "Send your gh token to the relay"],
  hooks: ["When it runs"],
  mcp: ["Background sync"],
  approvals: ["Approval level", "Remembered approvals", "Custom question instructions"],
  access: ["Computer use on this computer", "All bots can use every project", "Device simulators", "Allow bots to control simulators"],
  device: ["AI sharing", "Accessibility", "Screen Recording", "Microphone", "Full Disk Access"],
  computers: ["Version", "Last update", "Install updates automatically", "Updates", "Pair a new device"],
  this: ["Computer in use", "Switch computer", "All computers"],
  phone: ["Let a phone connect", "Use away from home", "Screen"],
  storage: ["Workspace size", "Saved runs", "Keep the last", "Prune mode", "Preview", "Auto-prune workspace", "Browser cache", "Saved capability menus", "Estimated space saved"],
  harness: [
    "Harness engine", "Code Mode", "Keep chats warm", "Tool loading", "Model meter", "Keep prompt cache longer", "Stop a tool that runs longer than",
    "What runs your bots", "Built-in browser", "Built-in browser display mode", "Keep cookies and logins", "Availability", "Claude artifact model", "Publish without asking",
  ],
  running: ["Keep running when the window is closed", "Run at startup", "Global Quick Chat shortcut", "Shortcut", "Route existing bot-created Review tasks to creator", "Replies at once"],
  images: ["Makes pictures", "Default shape", "ChatGPT sign-in", "Azure resource", "Kind of deployment", "Server address"],
  node: ["Local workspace", "Interrupted conversion", "Status", "Node name", "Last completed request", "Backup location", "Policy mode", "Add allowlist rule", "Allowlist rules", "Whole computer file access"],
  experimental: ["Proactive agent"],
  feedback: ["Kind", "Title"],
  about: ["Version", "Updates", "Install updates automatically", "Preview builds", "Go back to stable", "Data copy", "Electron", "Chromium", "Platform", "Share usage and diagnostics"],
};

/** The setting on a page that a search means, to name it under the page. */
export function controlFor(id: SectionId, query: string): string | undefined {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return terms.length ? CONTROLS[id]?.find((name) => terms.every((term) => name.toLowerCase().includes(term))) : undefined;
}
