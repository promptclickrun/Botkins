// The settings each page holds, by the words on the screen, for Settings' search. Keyed as in
// directory.ts. tests/settings-face.test.ts fails when a control on a page is missing here.
export const CONTROLS: Readonly<Record<string, readonly string[]>> = {
  appearance: ["Mode", "Light", "Dark", "Home screen", "Theme", "Accent", "Backdrop", "Font", "Text size", "Bot replies", "Default bubble color", "Controls", "Animations"],
  chat: [
    "Work in chat", "Show name and role", "Show recent threads", "Updates", "Thinking", "Tool calls", "Real-time emoji reactions", "Text streaming", "Animate replies", "Timestamps", "Show model used under each turn", "Show usage under replies", "Usage shows",
    "Default project", "Send bot alerts to", "Show link previews", "Show routine chats", "When a reply finishes", "Markdown", "Color code", "Wrap code", "Composer style",
    "When sending during a reply", "Return sends", "Keep keyboard open after send", "Name chats automatically", "Bots learn from chats", "Background upkeep",
    "Changes per review", "Use what bots know about you",
  ],
  voice: ["Speed", "Find a voice by vibe", "Read replies aloud", "Working sound", "Bot voices"],
  people: ["Share across your bots"],
  notifications: [
    "On this phone", "Replies", "Questions and approvals", "Routines", "Spaces", "Goal Briefing Letters", "Botkins updates", "Show previews", "Live Activities", "Test notification", "Reminders",
  ],
  quiet: ["Silence notifications"],
  approvals: ["Forget remembered approvals"],
  about: ["Your computer", "Electron", "Chromium", "Platform", "Share usage and diagnostics", "Object ID", "Device ID", "Computer's Device ID", "Energy readout", "Diagnostics"],
  global: ["Default model", "Thinking level"],
  defaults: ["Auto-compact at", "Keep newest", "Compact on resume"],
  router: ["Use Botkins Router", "Prefer plan models", "Router effort"],
  decision: ["Sensitivity"],
  window: ["Font", "Avatar animations", "Use the theme's color", "Bubble color", "Default bubble color"],
  device: ["Desktop enrollment"],
  computers: [
    "Switch computer", "Computer in use", "Operate all bots in one view", "Pair a new device", "Connect a computer", "Join a team", "Set up a new Botkins",
    "Check for updates", "Last update", "Install updates automatically", "Preview builds", "Name", "Show the dock",
    "Volume", "Microphone off", "Brightness", "Dim after", "Turn off after", "Add a network…", "Rename", "Restart", "Firmware", "Remove gadget…",
  ],
  runtime: [
    "Keep running when the window is closed", "Run at startup", "Computer use on this computer", "Mode", "Built-in browser",
    "Keep cookies and logins", "Built-in browser display", "Clear built-in browser data",
  ],
  harness: ["Code Mode", "Keep chats warm", "Tool loading", "Model meter", "Keep prompt cache longer", "Stop a tool that runs longer than"],
  storage: ["Workspace size", "Clean up automatically", "Browser cache", "Clear cache"],
  images: ["Makes pictures", "Default shape", "ChatGPT sign-in", "Azure resource", "Remove key"],
  artifacts: ["Availability", "Artifact model", "Publish without asking"],
  usage: ["Context window", "Cache", "Full report"],
  teamwork: ["Bots ask each other for help"],
  github: ["Connection", "Events", "Last delivery", "Default bot", "Send your gh token to the relay"],
  access: ["Device simulators", "Allow bots to control simulators", "All bots can use every project"],
  location: ["Home time zone", "Work time zone", "Use this phone's time zone", "Places", "Monitor places on this phone", "Add place", "Delete place", "When I arrive", "When I leave", "Active"],
  experimental: ["Proactive agent"],
};

/** Settings that only the computer's owner sees, on a page that others can open too. */
const OWNER_ONLY: Readonly<Record<string, readonly string[]>> = {
  notifications: ["Goal Briefing Letters", "Botkins updates", "Reminders"],
  computers: ["Pair a new device", "Check for updates", "Last update", "Install updates automatically", "Preview builds",
    "Volume", "Microphone off", "Brightness", "Dim after", "Turn off after", "Add a network…", "Rename", "Restart", "Firmware", "Remove gadget…"],
  location: ["Home time zone", "Work time zone", "Use this phone's time zone", "Add place", "Delete place", "When I arrive", "When I leave", "Active"],
};
/** Settings an iPhone has and an Android phone doesn't. */
const IOS_ONLY: Readonly<Record<string, readonly string[]>> = { notifications: ["Live Activities"] };

/** Settings that move to a page only the owner opens, and stay on this one for everyone else. */
const MEMBER_ONLY: Readonly<Record<string, readonly string[]>> = { chat: ["Read replies aloud"] };

/** The settings on a page that this person sees on this phone. Search never points to one they don't have. */
export function controlsOn(key: string, { owner, ios }: { owner: boolean; ios: boolean }): readonly string[] {
  return [...(CONTROLS[key] ?? []), ...(owner ? [] : MEMBER_ONLY[key] ?? [])].filter((name) => (owner || !OWNER_ONLY[key]?.includes(name)) && (ios || !IOS_ONLY[key]?.includes(name)));
}

/** The one of these settings that a search means, to name it under its page. */
export function controlFor(controls: readonly string[], query: string): string | undefined {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return terms.length ? controls.find((name) => terms.every((term) => name.toLowerCase().includes(term))) : undefined;
}
