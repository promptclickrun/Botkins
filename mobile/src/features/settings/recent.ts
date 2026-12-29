import type { ChatPrefs } from "@/state/chatPrefs";
import type { Prefs } from "@/state/prefs";

// Only these fields can enter history. A compound choice (e.g. both themes) is one operation.
const labels = {
  appearance: {
    mode: "Mode", homeScreen: "Home screen", homeScreenPicked: "Home screen", lightTheme: "Light theme", darkTheme: "Dark theme", themePicked: "Theme", accentTheme: "Accent",
    backdrop: "Backdrop", thinkingStyle: "Thinking style", textSize: "Text size", textSizePicked: "Text size",
    font: "Font", fontPicked: "Font", controlSize: "Controls", haptics: "Haptics", avatarAnimations: "Animations",
    agentMessages: "Bot replies", agentBubbleColor: "Bubble color",
  } satisfies Partial<Record<keyof Prefs, string>>,
  chat: {
    showNameAndRole: "Show name and role",
    showRecentThreads: "Show recent threads",
    realtimeReactions: "Real-time emoji reactions",
    work: "Work in chat", updates: "Updates", showThinking: "Thinking", tools: "Tool calls", textStreaming: "Text streaming", animateReplies: "Animate replies",
    timestamps: "Timestamps", showModelUsed: "Show model used under each turn", usageLine: "Show usage under replies", usageLineShows: "Usage shows",
    completionPosition: "When a reply finishes", markdown: "Markdown", highlight: "Color code", wrapCode: "Wrap code", composerStyle: "Composer style",
    busyDelivery: "Send during a reply", enterSends: "Return sends", keepKeyboardOpenAfterSend: "Keep keyboard open",
    readAloud: "Read replies aloud", readAloudPicked: "Read replies aloud", defaultProject: "Default project",
  } satisfies Partial<Record<keyof ChatPrefs, string>>,
};

type Area = keyof typeof labels;
type Values = Partial<Prefs & ChatPrefs>;
export type Change = { area: Area; scope: string; title: string; before: Values; after: Values; when: number };

const keysOf = (values: Values) => Object.keys(values) as (keyof Values)[];

export function makeChange(area: Area, scope: string, saved: Values, patch: Values): Change | undefined {
  const keys = keysOf(patch);
  const names: Partial<Record<keyof Values, string>> = labels[area];
  if (!scope || !keys.every(key => Object.hasOwn(names, key)) || !keys.some(key => patch[key] !== saved[key])) return;
  const before = Object.fromEntries(keys.map(key => [key, saved[key]]));
  const title = "lightTheme" in patch && "darkTheme" in patch ? "Theme" : names[keys[0]];
  if (!title) return;
  return { area, scope, title, when: Date.now(), before, after: { ...patch } };
}

export function restoreLatest(changes: Change[], item: Change, scope: string, current: Values) {
  if (changes[0] !== item || item.scope !== scope || !keysOf(item.after).every(key => current[key] === item.after[key])) return;
  return item.before;
}
