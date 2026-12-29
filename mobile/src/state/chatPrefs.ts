// How chats look and behave on this phone: a turn's work, updates, rich cards, Markdown, code,
// typing and reading aloud. These choices stay on this phone when it connects to another computer.
import { type CompletionPosition, completionPositionOf } from "@/features/chat/completion";
import { settleWork, type WorkInChat } from "@/features/chat/fold";
import { isWorkInChat, settleWorkSwitches } from "../../../desktop/src/shared/workStory";
import { type BotTap, botTapOf } from "@/features/chat/habits";
import { keep, readKept } from "@/state/keep";
import { isTablet } from "@/ui/shape";
import { Dimensions, Platform } from "react-native";
import { create } from "zustand";
import { useApp } from "./store";
import { type PreferenceEdit, preferenceWrites } from "./preferenceWrites";
import { isScopedId } from "./unified";

const KEY = "botkins.chatPrefs.v1";

export type ChatPrefs = {
  /** Keep the bot's name and role alongside its avatar on this device. */
  showNameAndRole: boolean;
  /** List recent threads beneath their bot in this device's menu. */
  showRecentThreads: boolean;
  /**
   * Off keeps just the dots. Lines and Full start live work collapsed and
   * expanded respectively. The completed turn always starts collapsed.
   * The activity sheet has every step and thought either way.
   */
  work: WorkInChat;
  /** Interim assistant messages in the chat. */
  updates: boolean;
  /** Chain of thought / reasoning in the chat. */
  showThinking: boolean;
  /** Tool calls and code steps in the chat. */
  tools: boolean;
  /** Off shows replies as plain text. */
  markdown: boolean;
  /** Colors in code blocks. */
  highlight: boolean;
  /** Long code lines wrap instead of scrolling sideways. */
  wrapCode: boolean;
  /** A small time under each message. */
  timestamps: boolean;
  realtimeReactions: boolean;
  /** A faint line of the turn's tokens (and cost) under each finished reply. Never sent to the model, never in exports. */
  usageLine: boolean;
  /** Show the model tag even for turns that didn't use Botkins Router. */
  showModelUsed: boolean;
  /** What that line shows: tokens, or tokens and cost. */
  usageLineShows: "tokens" | "cost";
  /** Where a chat lands once a reply has finished: at its end (latest) or its beginning (src/features/chat/completion.ts). */
  completionPosition: CompletionPosition;
  /** The position was chosen: only then does "latest" stand against the default. */
  completionPicked?: boolean;
  /** What selecting a bot on Home opens: Main chat, its latest chat, or a new one each time (src/features/chat/habits.ts). */
  botTap: BotTap;
  /** A host-qualified project on this phone only, never a raw project ID. */
  defaultProject: string | null;
  /** Opening size for all Inbox chats. Keep the original key for existing devices. */
  inboxPinView: "half" | "full";
  /** Default action when sending a message while a reply is running: steer (default), queue, or interrupt. */
  busyDelivery: "steer" | "queue" | "interrupt";
  /** Return sends; off makes Return a new line. */
  enterSends: boolean;
  composerStyle: "compressed" | "full";
  keepKeyboardOpenAfterSend: boolean;
  /** Each finished reply in the open chat is read aloud. */
  readAloud: boolean;
  /** The person chose `readAloud` on this phone. Until then it follows the computer's Settings › Voice. */
  readAloudPicked?: boolean;
  /** Show the latest reply text as the host sends each batch. */
  textStreaming: boolean;
  /** A reply's words fade in as it is written. */
  animateReplies: boolean;
};

/** The host paces batches by route so painting a long reply leaves time to scroll. */
export function textMode(on: boolean, route: "direct" | "relay" | null, capabilities?: readonly string[]): "chunks" | "live" | "whole" {
  if (!on || !capabilities?.includes("stream-appends-v1")) return "whole";
  if (capabilities.includes("text-chunks-v1")) return "chunks";
  return route === "direct" ? "live" : "whole";
}

/** The window at launch is tablet sized (isTablet in src/ui/shape.ts): an iPad, an Android tablet or an opened foldable. */
function tabletAtStart(): boolean {
  try {
    const { width, height } = Dimensions.get("window");
    return isTablet({ width, height, ios: Platform.OS === "ios", pad: Platform.OS === "ios" && !!Platform.isPad });
  } catch {
    return false;
  }
}

export const chatPrefDefaults: ChatPrefs = {
  showNameAndRole: true,
  showRecentThreads: false,
  // One quiet line per turn (settleWork says how an older saved choice is read).
  work: "lines",
  updates: true,
  showThinking: true,
  tools: true,
  markdown: true,
  highlight: true,
  wrapCode: false,
  timestamps: false,
  realtimeReactions: true,
  usageLine: false,
  showModelUsed: false,
  usageLineShows: "cost",
  completionPosition: "beginning",
  botTap: "main",
  defaultProject: null,
  inboxPinView: "half",
  busyDelivery: "steer",
  // A phone has no Shift key, so Return makes a new line unless asked otherwise. A tablet with a keyboard may prefer sending.
  enterSends: tabletAtStart(),
  composerStyle: "full",
  keepKeyboardOpenAfterSend: false,
  readAloud: false,
  textStreaming: true,
  animateReplies: true,
};

export const useChatPrefs = create<ChatPrefs>(() => chatPrefDefaults);

let loading: Promise<void> | null = null;

/** Reads the saved choices once. Called by itself the first time this module is used. */
export function loadChatPrefs(): Promise<void> {
  loading ??= (async () => {
    try {
      const saved = await readKept(KEY);
      if (saved) {
        const read = JSON.parse(saved) as Partial<ChatPrefs> & Record<string, unknown>;
        // The old pair (and Fold finished steps) became Work in chat: read once, then saved no more.
        const { steps: _steps, stepsPicked: _stepsPicked, thinking: _thinking, thinkingPicked: _thinkingPicked, foldFinishedSteps: _fold, richCards: _rich, ...rest } = read;
        const switches = settleWorkSwitches({
          work: isWorkInChat(read.work) ? read.work : undefined,
          showThinking: read.showThinking,
          tools: read.tools,
          thinking: read.thinking,
          updates: read.updates,
        });
        writes.hydrate({
          ...chatPrefDefaults, ...rest,
          showNameAndRole: read.showNameAndRole !== false,
          showRecentThreads: read.showRecentThreads === true,
          work: settleWork(read),
          updates: switches.updates,
          showThinking: switches.showThinking,
          tools: switches.tools,
          showModelUsed: read.showModelUsed === true,
          completionPosition: completionPositionOf(read.completionPosition, read.completionPicked),
          botTap: botTapOf(read.botTap),
          defaultProject: read.defaultProject && isScopedId(read.defaultProject) ? read.defaultProject : null,
          inboxPinView: read.inboxPinView === "full" ? "full" : "half",
          busyDelivery: read.busyDelivery === "queue" || read.busyDelivery === "interrupt" ? read.busyDelivery : "steer",
          composerStyle: read.composerStyle === "compressed" ? "compressed" : chatPrefDefaults.composerStyle,
          keepKeyboardOpenAfterSend: read.keepKeyboardOpenAfterSend === true,
          textStreaming: typeof read.textStreaming === "boolean" ? read.textStreaming : chatPrefDefaults.textStreaming,
          animateReplies: read.animateReplies !== false,
        });
      }
    } catch {
      // Unreadable choices fall back to the defaults.
    }
  })();
  return loading;
}

type ChatPrefsPatchListener = (patch: Partial<ChatPrefs>, before: ChatPrefs) => void;
const chatPatchListeners = new Set<ChatPrefsPatchListener>();
export function onChatPrefsPatch(listener: ChatPrefsPatchListener) {
  chatPatchListeners.add(listener);
  return () => {
    chatPatchListeners.delete(listener);
  };
}

const writes = preferenceWrites(useChatPrefs, value => keep(KEY, JSON.stringify(value)), (patch, before) => {
  for (const listener of chatPatchListeners) listener(patch, before);
});

export function setChatPrefs(given: Partial<ChatPrefs>, edit?: PreferenceEdit<ChatPrefs>) {
  const patch = {
    ...given,
    ...("readAloud" in given && !("readAloudPicked" in given) && { readAloudPicked: true }),
    ...("completionPosition" in given && { completionPicked: true }),
  };
  writes.write(patch, edit, loadChatPrefs());
}

/** Without a choice of its own, the phone reads replies aloud when the computer's voice settings say so. */
function followComputer() {
  const prefs = useChatPrefs.getState();
  if (prefs.readAloudPicked) return;
  const auto = useApp.getState().parts.voice?.tts.auto;
  if (typeof auto === "boolean" && auto !== prefs.readAloud) useChatPrefs.setState({ readAloud: auto });
}

void loadChatPrefs().then(() => {
  followComputer();
  // Undo and a rejected override both restore inheritance, possibly after the computer changed.
  useChatPrefs.subscribe((prefs, before) => {
    if (before.readAloudPicked && !prefs.readAloudPicked) followComputer();
  });
  useApp.subscribe((state, before) => {
    if (state.parts.voice !== before.parts.voice) followComputer();
  });
});
