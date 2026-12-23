// The settings each page holds, by the words on the screen, for Settings' search. Keyed as in
// directory.ts. tests/settings-face.test.ts fails when a control on a page is missing here.
export const CONTROLS: Readonly<Record<string, readonly string[]>> = {
  appearance: ["Mode", "Light", "Dark", "Theme", "Accent", "Backdrop", "Font", "Text size", "Agent messages", "Default bubble color", "Controls", "Avatar animations", "Haptics"],
  chat: [
    "Work in chat", "Updates", "Thinking", "Tool calls", "Real-time emoji reactions", "Text streaming", "Animate replies", "Timestamps", "Show model used under each turn", "Show usage under replies", "Show",
    "Default project", "Proactive signals", "Show routine chats", "Position after response completes", "Markdown", "Color code", "Wrap code", "Composer style",
    "When sending during a reply", "Return sends", "Keep keyboard open after send", "Read replies aloud", "Auto-summarize", "Bots learn from chats", "Background upkeep",
    "Changes per review", "Share memory bank across bots", "Personal continuity context",
  ],
  notifications: [
    "A bot replies", "A bot needs me", "A routine finishes", "Spaces", "Goal Briefing Letters", "A Botkins update is out", "Show previews", "Live Activities", "Send a test",
    "Replies", "Routines", "Questions and approvals", "Reminders", "Send test",
  ],
  quiet: ["Silence notifications"],
  approvals: ["Forget remembered approvals"],
  about: ["Your computer", "Electron", "Chromium", "Platform", "Share usage and diagnostics", "Object ID", "Device ID", "Computer's Device ID", "Energy readout", "Diagnostics"],
  models: ["Harness and tool loading"],
  global: ["Default model", "Thinking level"],
  window: ["Font", "Avatar animations", "Use the theme's color", "Bubble color", "Default bubble color", "Show link previews"],
  computers: [
    "Switch computer", "Computer in use", "Operate all bots in one view", "Pair a new device", "Connect a computer", "Join a team", "Set up a new Botkins",
    "Check for updates", "Last update", "Install updates automatically", "Preview builds", "Name", "Show the dock",
    "Volume", "Microphone off", "Brightness", "Dim after", "Turn off after", "Add a network…", "Rename", "Restart", "Firmware", "Remove gadget…",
  ],
  runtime: [
    "Computer settings", "Keep running with its window closed", "Start when the computer starts", "Computer use on this computer", "Mode", "Built-in browser on this computer",
    "Keep cookies and logins", "Clear built-in browser data",
  ],
  harness: ["Harness engine", "Code Mode", "Keep chats warm", "Tool loading", "Model meter", "Keep prompt cache longer", "Stop a tool that runs longer than", "Other harnesses"],
  storage: ["Workspace size", "Saved runs", "Preview", "Auto-prune workspace", "Browser cache", "Saved capability menus", "Clear cache"],
  images: ["ChatGPT sign-in", "Azure resource", "Remove key"],
  artifacts: ["Availability", "Refresh status"],
  usage: ["Context window", "Cache", "Full report"],
  teamwork: ["Teamwork"],
  github: ["Connection", "Events", "Last delivery", "Default bot", "Send your gh token to the relay"],
  access: ["This computer", "Device simulators", "Allow bots to control simulators", "All bots can use every project"],
  location: ["Home time zone", "Work time zone", "Use this phone's time zone", "Places", "Monitor places on this phone", "Add place", "Delete place", "When arriving (enter)", "When leaving (exit)", "Active"],
  experimental: ["Proactive agent"],
};

/** Settings that only the computer's owner sees, on a page that others can open too. */
const OWNER_ONLY: Readonly<Record<string, readonly string[]>> = {
  notifications: ["Goal Briefing Letters", "A Botkins update is out", "Replies", "Routines", "Questions and approvals", "Reminders", "Send test"],
  models: ["Harness and tool loading"],
  computers: ["Pair a new device", "Check for updates", "Last update", "Install updates automatically", "Preview builds",
    "Volume", "Microphone off", "Brightness", "Dim after", "Turn off after", "Add a network…", "Rename", "Restart", "Firmware", "Remove gadget…"],
  location: ["Home time zone", "Work time zone", "Use this phone's time zone", "Add place", "Delete place", "When arriving (enter)", "When leaving (exit)", "Active"],
};
/** Settings an iPhone has and an Android phone doesn't. */
const IOS_ONLY: Readonly<Record<string, readonly string[]>> = { notifications: ["Live Activities"] };

/** The settings on a page that this person sees on this phone. Search never points to one they don't have. */
export function controlsOn(key: string, { owner, ios }: { owner: boolean; ios: boolean }): readonly string[] {
  return (CONTROLS[key] ?? []).filter((name) => (owner || !OWNER_ONLY[key]?.includes(name)) && (ios || !IOS_ONLY[key]?.includes(name)));
}

/** The one of these settings that a search means, to name it under its page. */
export function controlFor(controls: readonly string[], query: string): string | undefined {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return terms.length ? controls.find((name) => terms.every((term) => name.toLowerCase().includes(term))) : undefined;
}
