export const SYNC_SETTINGS_CAP: "sync-settings-v1";
export const COMPUTER_USE_MODEL_CAP: "computer-use-model-v1";
export const AVATAR_MODEL_CAP: "avatar-generation-v2";
export function requiresAvatarCapability(method: string, args: readonly unknown[]): boolean;
export function requiresComputerUseModelCapability(method: string, args: readonly unknown[]): boolean;
export function isComputerUseSettingsCall(method: string, args: readonly unknown[]): boolean;
export const THINKING_STYLES: readonly ["bands", "peek", "crew", "juggle", "melt"];
export const OLD_THINKING_STYLES: readonly ["coast", "current", "orbit"];

export type SyncedChatDisplay = {
  steps: "open" | "folded" | "failed";
  thinking: "open" | "folded" | "hidden";
  updates: boolean;
  foldFinishedSteps: boolean;
  completionPosition: "latest" | "beginning";
  /** Someone chose the position; without it, "latest" was only the old default. */
  completionPicked?: boolean;
  botTap: "main" | "latest" | "new";
  busyDelivery: "steer" | "queue" | "interrupt";
  richCards: boolean;
  markdown: boolean;
  highlight: boolean;
  wrapCode: boolean;
  timestamps: boolean;
  realtimeReactions: boolean;
  usageLine: boolean;
  usageLineShows: "tokens" | "cost";
  /** Settings › Chat › Work in chat ("work-in-chat-v1"); absent when only the old pair was ever saved. */
  work?: "off" | "lines" | "full";
  /** Settings › Chat › Thinking ("chat-display-switches-v1"); absent until set, migrating from `work`. */
  showThinking?: boolean;
  /** Settings › Chat › Tool calls ("chat-display-switches-v1"); absent until set, migrating from `work`. */
  tools?: boolean;
};

export const CHAT_STEPS: readonly SyncedChatDisplay["steps"][];
export const CHAT_THINKING: readonly SyncedChatDisplay["thinking"][];
export const CHAT_COMPLETION_POSITIONS: readonly SyncedChatDisplay["completionPosition"][];
export const CHAT_BOT_TAPS: readonly SyncedChatDisplay["botTap"][];
export const CHAT_BUSY_DELIVERIES: readonly SyncedChatDisplay["busyDelivery"][];
export const CHAT_USAGE_LINES: readonly SyncedChatDisplay["usageLineShows"][];
export const CHAT_WORK: readonly NonNullable<SyncedChatDisplay["work"]>[];
export const WORK_IN_CHAT_CAP: "work-in-chat-v1";
export const CHAT_DISPLAY_SWITCHES_CAP: "chat-display-switches-v1";
export const WORK_PAIRS: Readonly<Record<NonNullable<SyncedChatDisplay["work"]>, { readonly steps: "open" | "folded"; readonly thinking: "open" | "folded" | "hidden" }>>;
export const DEFAULT_CHAT_DISPLAY: Readonly<SyncedChatDisplay>;

export function chatDisplayField(value?: Record<string, unknown> | null, current?: Partial<SyncedChatDisplay>): SyncedChatDisplay;
export function cleanChatDisplay(value: unknown): Partial<SyncedChatDisplay> | null;
export function chosenChatDisplay<T>(record: T): T;
export function carouselOrderField(value?: unknown): string[];
export function cleanCarouselOrder(value: unknown): string[];
export function chatChipOrderField(value?: unknown): string[];
export function cleanChatChipOrder(value: unknown): string[];
export function canonicalBotRef(serverId: string | null | undefined, rawBotId: string): string;
export function applyCanonicalCarouselOrder<T>(
  items: T[],
  savedOrder: readonly string[] | undefined,
  refOf: (item: T) => readonly string[],
  keepFirst?: boolean,
): T[];

export function sidebarToMobileMenu(
  sidebar: { order?: string[]; hidden?: string[] } | undefined,
  current?: { allOrder?: string[] },
): { bar: ("chats" | "spaces" | "work" | "market")[]; allOrder: string[] } | null;

export function mobileMenuToSidebar(
  mobile: { bar?: readonly string[]; allOrder?: readonly string[] },
  currentSidebar?: { order?: string[]; hidden?: string[] },
): { order: string[]; hidden: string[] };

export function desktopTextSizeToMobile(size: string | undefined): number;
export function mobileTextSizeToDesktop(size: number | undefined): "small" | "default" | "large" | "larger";

export function hostAppearanceToMobilePrefs(appearance: Record<string, unknown> | undefined): Record<string, unknown> | null;
export function mobilePrefsToHostAppearance(
  patch: Record<string, unknown> | undefined,
  currentMobile?: { lightTheme?: string; darkTheme?: string },
): Record<string, unknown> | null;

export function missingDownloadedFaceIds(
  bots: readonly { look?: { head?: string } }[] | undefined,
  installedIds: ReadonlySet<string> | ReadonlyMap<string, unknown> | readonly string[],
): string[];
