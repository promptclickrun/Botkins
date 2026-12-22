// The settings each page holds, by the words on the screen, for Settings' search. Keyed as in
// directory.ts. tests/settings-face.test.ts fails when a control on a page is missing here.
export const CONTROLS: Readonly<Record<string, readonly string[]>> = {
  appearance: ["Mode", "Light", "Dark", "Theme", "Accent", "Backdrop", "Font", "Text size", "Agent messages", "Default bubble color", "Controls", "Avatar animations", "Haptics"],
  chat: [
    "Work in chat", "Updates", "Thinking", "Tool calls", "Real-time emoji reactions", "Text streaming", "Timestamps", "Show model used under each turn", "Show usage under replies", "Show",
    "Default project", "Proactive signals", "Show routine chats", "Position after response completes", "Markdown", "Color code", "Wrap code", "Composer style",
    "When sending during a reply", "Return sends", "Keep keyboard open after send", "Read replies aloud", "Auto-summarize", "Bots learn from chats", "Background upkeep",
    "Changes per review", "Share memory bank across bots", "Personal continuity context",
  ],
  notifications: ["Send a test"],
  about: ["Your computer", "Electron", "Chromium", "Platform", "Share usage and diagnostics", "Object ID", "Device ID", "Computer's Device ID", "Energy readout", "Diagnostics"],
  global: ["Default model", "Thinking level"],
  window: ["Font", "Avatar animations", "Use the theme's color", "Bubble color", "Default bubble color", "Show link previews"],
  computers: ["Switch computer", "Computer in use"],
  teamwork: ["Teamwork"],
  github: ["Connection", "Events", "Last delivery", "Default bot", "Send your gh token to the relay"],
  access: ["Device simulators", "Allow bots to control simulators", "All bots can use every project"],
  location: ["When arriving (enter)", "When leaving (exit)", "Active"],
  experimental: ["Proactive agent"],
};

/** The setting on a page that a search means, to name it under the page. */
export function controlFor(key: string, query: string): string | undefined {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return terms.length ? CONTROLS[key]?.find((name) => terms.every((term) => name.toLowerCase().includes(term))) : undefined;
}
