// The desktop's data, as the phone sees it. These mirror the desktop app's own types
// (desktop/src/types.ts); a chat arrives as a summary and its messages come separately.
import type { PageScreen } from "../../../desktop/src/shared/pagePreview";
import type { DockSetting } from "../../../desktop/src/shared/dock";
import type { HistoryEntry as LearningHistoryEntry, KeptProposal } from "../../../desktop/src/shared/learningConsent";
import type {
  ExternalAgentDetail,
  ExternalAgentsOverview,
  ExternalAuditEvent,
  ExternalCreatedInvitation,
  ExternalIssuedCredential,
  ExternalPolicyPartial,
  ExternalRole,
  ExternalSetupPrefs,
} from "../../../desktop/src/shared/externalAgents";
import type { AgentCall } from "../../../desktop/src/shared/agentCalls";
import type { AppAccount, MailProvider, MailSettings } from "../../../desktop/src/shared/appAccounts";
import type { ChatGoal, ChatGoalChange } from "../../../desktop/src/shared/chatGoal";
import type { WalletProfile } from "../../../desktop/src/shared/walletProfile";
import type { ProviderCliRequest, ProviderCliScan } from "../../../desktop/src/shared/providerCli";
export type { ProviderCliAccess, ProviderCliCandidate, ProviderCliRequest, ProviderCliScan, ProviderCliState } from "../../../desktop/src/shared/providerCli";
import type { FollowingPart, ImprovementCommand, ImprovementMutationResult, ImprovementQuery, ImprovementReadResult } from "../../../desktop/src/shared/improvement";
import type { OrchestrationPreview, OrchestrationPreviewInput, OrchestrationRule } from "../../../desktop/src/shared/orchestrationRules";
import type { MarketPersonality, PersonalityAction, PersonalityLibrary } from "../../../desktop/src/shared/personalities";
import type { Hook, HookEvent, HookInput, HookRun, HookTestResult, MarketHookListing, MarketHookPreview } from "../../../desktop/src/shared/hooks";
export type { MarketPersonality, Personality, PersonalityAction, PersonalityLibrary } from "../../../desktop/src/shared/personalities";
import type { ProactiveAction, ProactiveAlert } from "../../../desktop/src/shared/proactiveCard";
export type { ProactiveAlert } from "../../../desktop/src/shared/proactiveCard";
import type { HomeWidget, WidgetDraft, WidgetReceipt, WidgetSave } from "../../../desktop/src/shared/homeWidgets";
export type { WalletProfile } from "../../../desktop/src/shared/walletProfile";
import type { ShopWalletAction, ShopWalletStatus } from "../../../desktop/src/shared/shopWallet";
export type { ShopOrder, ShopPeriod, ShopPermission, ShopWalletAction, ShopWalletStatus } from "../../../desktop/src/shared/shopWallet";
import type { A2uiRecipeEnvelope, MarketRecipeDraftPreview, MarketRecipeDraftInstallOptions, MarketRecipeDraftInstallResult } from "../../../desktop/src/shared/recipeDrafts";
export type { A2uiRecipeEnvelope, MarketRecipeDraftPreview, MarketRecipeDraftInstallOptions, MarketRecipeDraftInstallResult } from "../../../desktop/src/shared/recipeDrafts";
import type { InboxTodoRequest, InboxTodoView } from "../../../desktop/src/shared/inboxTodos";
export type { InboxTodo, InboxTodoRequest, InboxTodoView } from "../../../desktop/src/shared/inboxTodos";
import type { RouteStep, RouterModelEdit, RouterRun, RouterSetting, RouterStatus, RouterTrace, TurnMode } from "../../../desktop/src/shared/modelRouter";
import type { ChildWorkDetailView, ChildWorkRow, ChildWorkStepView, RequestWorker } from "../../../desktop/src/shared/childWork";
import type { PullRequestCheck, PullRequestMore } from "../../../desktop/src/shared/pullRequest";
import type { CoordinatorSetting, DecisionModel, DecisionModelEntry, DecisionSensitivity, ProjectBrief, ProjectCard, RoutedTrace, RoutingTest } from "../../../desktop/src/shared/projectCoordinator";
export type { CoordinatorSetting, DecisionModel, DecisionModelEntry, DecisionSensitivity, ProjectBrief, ProjectCard, RoutedTrace, RoutingTest } from "../../../desktop/src/shared/projectCoordinator";
import type { PipelineStage, StageHistoryEntry, TaskGate, TaskPipeline } from "../../../desktop/src/shared/taskPipelines";
import type { TaskMessageFields } from "../../../desktop/src/shared/taskChatCard";
export type { PipelineStage, StageHistoryEntry, TaskGate, TaskPipeline } from "../../../desktop/src/shared/taskPipelines";
import type { ChannelWorkCalls, ProjectChannel } from "../../../desktop/src/shared/channel";
import type { NotebookInput, NotebookNote, NotebookPage, NotebookQuery } from "../../../desktop/src/shared/projectNotebook";
export type { NotebookInput, NotebookKind, NotebookNote, NotebookPage, NotebookQuery } from "../../../desktop/src/shared/projectNotebook";
import type { ProtonCalls, ProtonStatusFields } from "./proton-pass";
type LinkProtonCall<K extends keyof ProtonCalls> = (...args: Parameters<ProtonCalls[K]>) => Awaited<ReturnType<ProtonCalls[K]>>;
import type { AskLink, AskOption, AskQuestion, AskSection, Risk } from "../../../desktop/src/shared/askCard";
import type { RoutineRunDetail, RoutineRunList } from "../../../desktop/src/shared/routineRuns";
import type { ImageGen, ImageSettings, ImageSettingsPatch, ImageTestResult } from "../../../desktop/src/shared/imageGen";

export type InstallBots = "all" | string[];
export type SkillUpload = { filename: string; data: string; replace?: string[] };
export type SkillImportResult = { added: string[]; conflicts: string[] };

export type McpCatalogAuth = "none" | "oauth" | "key" | "mail";
/** An app of the direct apps catalog, with where it stands on the computer. No value of a key is ever in it. */
export type McpCatalogEntry = {
  id: string;
  name: string;
  category: string;
  categoryName: string;
  /** One line, in Botkins' words. */
  description: string;
  transport: "http" | "stdio" | "program";
  auth: McpCatalogAuth;
  providers?: MailProvider[];
  /** The top-level state still describes the account used for this caller's turns. */
  accounts?: AppAccount[];
  /** http: the server's address. */
  url?: string;
  /** stdio: the npm package, its exact version and license, the line that runs, and the names of the values it gets. */
  package?: string;
  version?: string;
  license?: string;
  command?: string;
  env?: string[];
  /** The fields a key entry asks for, by label only. */
  keys: { id: string; label: string; hint?: string }[];
  docs: string;
  /** A letter tile: the app has no picture Botkins may show. */
  icon: { letter: string };
  /** A server on the computer that another app runs, and what it needs. */
  local?: string;
  added: boolean;
  serverId?: string;
  serverName?: string;
  enabled?: boolean;
  /** OAuth entries: signed in and not expired. */
  signedIn?: boolean;
  signingIn?: boolean;
  /** Key entries: every key is in the vault. */
  keysSet?: boolean;
  /** A program that holds this entry's keys but runs an older command: moving it to the catalog's version needs every key typed again. */
  commandChanged?: true;
};
export type McpCatalog = { entries: McpCatalogEntry[]; categories: { id: string; name: string; count: number }[] };
/** What adding an app answers: its tool server, and whether the browser sign-in (signInMcpServer) comes next. */
export type McpCatalogAdded = { serverId: string; next: "sign-in" | "done" };

export type ModelChoice = { model: string; provider?: string; source?: string; reasoningEffort?: string };
export type FastMode = "off" | "fast" | "ultrafast";
export type ModelInfo = {
  computerDuplex?: boolean;
  computerProbe?: boolean;
  fastModes?: Partial<Record<Exclude<FastMode, "off">, string>>;
  id: string;
  /** For a family alias ("opus"), the concrete model it stands for today ("claude-opus-5-5"). */
  resolvedModel?: string;
  name: string;
  provider?: string;
  providerName?: string;
  source?: string;
  /** A service inside the provider, when it holds several (OpenCode's "Anthropic", "Google"). */
  group?: string;
  description?: string;
  /** A listing Botkins adds that this account's access to hasn't been checked. */
  supplemental?: boolean;
  recommended?: boolean;
  /** The thinking levels the model takes, lowest first. Empty when the provider manages thinking. */
  efforts: string[];
  defaultEffort?: string;
  available: boolean;
  // What the provider that serves the model says about it ("models-v2"). Each is left out when it
  // is not known: nothing here is a guess.
  /** Tokens the model can hold in one conversation. */
  contextWindow?: number;
  /** The most tokens it writes in one reply. */
  maxOutput?: number;
  /** The most tokens of a conversation it reads, where the provider names a limit below the window. */
  maxPrompt?: number;
  /** It reads pictures. */
  vision?: boolean;
  /** It can call tools. */
  tools?: boolean;
  /** What each thinking level means, where the provider says. */
  effortNotes?: Record<string, string>;
  /** How recent its knowledge is, as the provider writes it. */
  knowledge?: string;
  /** Who made the model, such as "Anthropic". */
  vendor?: string;
  /** The provider's own price or speed class. */
  tier?: string;
};
/** A harness that is a program of its own (Pi), as harnesses() reports it. */
export type HarnessStatus = {
  id: string;
  name: string;
  description: string;
  harness: true;
  installed: boolean;
  version?: string;
  message?: string;
  error?: string;
  install?: { url: string; command?: string };
};
/** Which of OpenAI's APIs a model is spoken to in ("keyed-providers-v1"). */
export type KeyApi = "responses" | "completions";
/** Per-model API mode, including "decisions" for System One / Decisions models. */
export type KeyModelApi = KeyApi | "decisions" | "realtime";
/** A model a person names for Azure Foundry (a deployment) or an OpenAI endpoint. */
export type KeyedModel = { id: string; name?: string; api?: KeyModelApi; contextWindow?: number; maxOutput?: number; efforts?: string[] };
/** The settings of OpenRouter (none), Azure Foundry and an OpenAI endpoint. Never a key. */
export type KeyedConfig = { name?: string; endpoint?: string; baseUrl?: string; api?: KeyApi; apiVersion?: string; models?: KeyedModel[] };
/** What the app shows for a provider that answers on a key (`ProviderStatus.keyed`; its `signIn` is "key"). */
export type KeyedProvider = {
  realtime?: boolean;
  /** The settings this provider takes. OpenRouter: none; Azure Foundry: name, endpoint, apiVersion, models; an OpenAI endpoint: name, baseUrl, api, models. */
  fields: Array<"name" | "endpoint" | "baseUrl" | "api" | "apiVersion" | "models">;
  /** A key is kept on the computer (it is never sent back). */
  hasKey: boolean;
  /** True only for an OpenAI endpoint: a server on this computer or your own network needs no key. */
  keyOptional: boolean;
  config: KeyedConfig;
  /** What is still missing, in a sentence, or null when the provider is ready. */
  needs: string | null;
  /** Where to get a key. */
  keyUrl?: string;
};
/** The Copilot runtime (the CLI the SDK drives), from a host with runtime updates. Its presence turns on the runtime controls. */
export type ProviderRuntimeUpdate = {
  installedVersion?: string;
  latestVersion?: string;
  /** system: a Copilot CLI found on this computer; managed: installed by Botkins; bundled: shipped in the SDK. */
  source: "system" | "managed" | "bundled";
  /** stable by default; prerelease only when the owner opts in. */
  channel: "stable" | "prerelease";
  fallbackReason?: string;
  updateAvailable: boolean;
};
export type ProviderCliUpdateOptions = { channel?: "stable" | "prerelease" };
export type ProviderCliUpdate = {
  installedVersion?: string;
  latestVersion?: string;
  /** installedVersion and latestVersion are the SDK's; updateAvailable covers the SDK or the runtime. */
  updateAvailable: boolean;
  /** The SDK alone, when `runtime` is present. */
  sdkUpdateAvailable?: boolean;
  runtime?: ProviderRuntimeUpdate;
  binaryPath?: string;
  realPath?: string;
  binarySource: "npm" | "homebrew" | "native" | "bundled" | "unknown";
  canUpdate: boolean;
  checkedAt?: number;
  state?: "idle" | "waiting-for-idle" | "updating" | "restarting" | "error";
  message?: string;
  error?: string;
  updatedAt?: number;
};
export type ProviderCliUpdateResult = {
  id: string;
  name: string;
  state: "idle" | "waiting-for-idle" | "updating" | "restarting" | "error";
  message?: string;
  version?: string | null;
  previousVersion?: string | null;
  binaryPath?: string | null;
  binarySource?: string;
  modelsRefreshed?: boolean;
  modelCount?: number;
  /** The runtime after the update, from a host with runtime updates. */
  runtime?: ProviderRuntimeUpdate;
};
export type ProviderStatus = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  default: boolean;
  installed: boolean;
  version?: string;
  connected: boolean;
  account?: string;
  plan?: string;
  message?: string;
  signIn: "browser" | "services" | "key" | null;
  signOut: boolean;
  install?: { url: string; command?: string };
  starting?: boolean;
  error?: string;
  /**
   * How a phone can sign this provider in through the computer ("provider-signin-v1"): `guided`,
   * the provider's own sign-in run on the computer, its page and code shown on the phone
   * (providerSignInStart); `token`, a token or key pasted on the phone (providerUseToken). Missing
   * on a computer without the capability.
   */
  signInWays?: { guided: boolean; token: boolean };
  /** For a provider whose signIn is "key" (OpenRouter, Azure Foundry, an OpenAI endpoint): its settings and what is missing ("keyed-providers-v1"). */
  keyed?: KeyedProvider;
  /** Version check and wait-for-idle update state for CLI-backed providers ("provider-cli-update-v1"). */
  cliUpdate?: ProviderCliUpdate;
};
/**
 * What a sign-in or an install run on the computer says, in order ("provider-signin-v1"): a page
 * to open with a code to type there, a page to open, a line the tool printed, or the tool waiting
 * for a line from the person (`text` may be empty when the tool asked in its own output).
 */
export type ProviderSignInEvent =
  | { n: number; type: "code"; url: string; code: string }
  | { n: number; type: "open"; url: string }
  | { n: number; type: "output"; text: string }
  | { n: number; type: "prompt"; text: string };
/** A sign-in or an install as it stands: the events after the ones already read, and how it ended. */
export type ProviderSignInView = {
  events: ProviderSignInEvent[];
  /** The number of the newest event: read on from here. */
  next: number;
  done: boolean;
  /** Why it didn't finish, in a sentence. */
  error?: string;
  /** How it finished: signed in (and as whom), or installed. */
  result?: { connected?: boolean; installed?: boolean; account?: string | null; plan?: string | null; version?: string | null };
  /** The tool waits for a line from the person (providerSignInInput). */
  wantsInput: boolean;
};
export type ProviderService = {
  id: string;
  name: string;
  connected: boolean;
  via?: "opencode" | "environment";
  methods: { type: "key" | "oauth"; id?: string; label: string }[];
};

/** The picture the computer's own app draws for a bot. The phone draws a Botkin instead (`Bot.look`). */
export type BotAvatarSpec = { body: string; main?: string; accent?: string; eyes?: string; mouth?: string; cheeks?: boolean };
/** A Botkins character and palette, by id (src/data/botLook.ts). */
/** The eyes a Botkin has at rest. "oval" is every character's own. */
export type BotkinEyes = "oval" | "button" | "smile" | "sleepy" | "wink" | "curious";
/**
 * How a bot looks. `palette` is one of the kit's, or "custom" with `colors`
 * ([shell, accent, faceplate, eyes], each "#rrggbb"). `eyes` and "custom" need a computer whose
 * capabilities include "looks-v2". Drip, Orbit and Pebble were added in "botkin-heads-v2". All ten additional heads are available with "botkin-heads-v3".
 */
export type BotkinLook = { head: string; palette: string; eyes?: BotkinEyes; colors?: [string, string, string, string] };
export type BotAccessGrant = { all: boolean; projects: string[] };
export type Bot = {
  fastMode?: FastMode;
  id: string;
  name: string;
  role: string;
  instructions: string;
  bundle?: AgentTemplateBundle;
  clarificationInstructions?: string;
  face: string;
  model?: ModelChoice;
  /** This bot's own backup model ("model-failover-v1"), before Settings' Backup model. */
  backupModel?: ModelChoice;
  skillsOff?: string[];
  catalogSkills?: { name: string; description: string }[];
  mcpOff?: string[];
  teamwork?: boolean;
  /** Self-improvement and background upkeep: only overrides are kept; on is the default (the computer's desktop/hill-climber.mjs, desktop/upkeep.mjs). */
  learning?: { on?: false; report?: false; maxChanges?: number; protectedSkills?: string[]; upkeep?: false; passes?: Record<string, false> };
  /** Per-bot continuity bank sharing override ("continuity-v1"): "on", "off", or null/omitted to follow host preference. */
  continuityShare?: "on" | "off" | null;
  /** Skills this bot's self-improvement wrote for itself: in its sessions only, never in a template or a copy. */
  learnedSkills?: { name: string; description: string; instructions: string; at?: string }[];
  avatar?: BotAvatarSpec;
  /** The Botkin chosen for this bot on a phone. Without one, the bot shows its default character. */
  look?: BotkinLook;
  /** A voice of this bot's own ("bot-voice-v1"). A field it leaves out is the same as Settings › Voice. */
  voice?: BotVoice;
  /** Optional per-agent message bubble color (#rrggbb). */
  bubbleColor?: string;
  summary?: string;
  pinned?: boolean;
  hidden?: boolean;
  sectionId?: string | null;
  access?: BotAccessGrant;
  origin?: { provider: string; agent: string; file?: string };
  /** The starter this bot was made from (link-host/starters.mjs), kept after a rename. */
  starter?: string;
  /** Made from a starter that should be offered the Proactive agent (link-host/starters.mjs). */
  suggestProactive?: boolean;
  /** Unified multi-host metadata when viewing bots across connected computers. */
  hostId?: string;
  hostName?: string;
};
/** `starter` names the starter the bot was made from; an older computer leaves it out. */
export type BotInput = Pick<Bot, "name" | "role" | "instructions" | "face"> & Partial<Pick<Bot, "avatar" | "summary" | "starter" | "bundle">> & { hostId?: string; bubbleColor?: string | null };
/** An agent the person already has in a provider's own tool (a Copilot or Codex agent), which can become a bot. */
export type ImportableAgent = {
  key: string;
  provider: string;
  providerName: string;
  agent: string;
  name: string;
  role: string;
  summary: string;
  instructions: string;
  /** The agent's model, by name, when the account has it. */
  modelName?: string;
  /** The model the agent names when the account doesn't have it; the bot then uses the default model. */
  missingModel?: string;
  /** The agent names its own tools; the bot uses Botkins' skills, tools and approvals instead. */
  ownTools?: boolean;
  /** A bot was made from it already. */
  added?: boolean;
  /** Why it can't become a bot. */
  problem?: string;
};
/** What a web page says about itself, for a link's preview card. */
export type LinkPreview = { url: string; title: string; description: string; site: string; image?: string };
export type ChangedFile = { path: string; from?: string; kind: "modified" | "added" | "deleted" | "renamed" | "untracked"; staged: boolean; added: number; removed: number };
/** What changed in a project's folder since its last commit. `repo: false` when the folder isn't a git repository. */
export type ProjectChanges = { repo: false; files: [] } | { repo: true; root: string; branch: string; upstream: string; ahead: number; behind: number; files: ChangedFile[]; added: number; removed: number };
/** The computer's app, for About. */
export type AppInfo = { version: string; electron: string; chrome: string; platform: string };
export type Section = { id: string; name: string };
export type ChatSectionFilters = { keywords?: string[]; botIds?: string[] };
export type ChatSection = Section & { filters?: ChatSectionFilters };
/** Content copied to the new bot by a computer with agent-template-bundles-v1. */
export type AgentTemplateBundle = {
  skills?: { name: string; description: string; instructions: string }[];
  routines?: { name: string; instructions: string; cadence: Extract<Cadence, { kind: "daily" | "weekdays" | "weekly" }> }[];
};

export type BotTemplate = {
  bundle?: AgentTemplateBundle;
  id: string;
  name: string;
  role: string;
  summary: string;
  instructions: string;
  avatar?: BotAvatarSpec;
  source: "saved" | "imported";
  createdAt: number;
};
export type Scope = "agents" | "today" | "skills" | "mcp" | "plugins" | "settings" | "chats" | "routines" | "workflows" | "projects" | "tasks" | "wiki";
export type Role = {
  id: string;
  name: string;
  perms: Partial<Record<Scope, string[]>>; projects?: string[]; pages?: "all" | string[]; workflows?: "all" | string[]; isolated?: boolean;
  bots: "all" | string[];
};
export type Group = { id: string; name: string; roleId: string };
export type MemberDevice = { id: string; name: string; person?: string; kind: "phone" | "desktop"; platform: string; connected: boolean; canNotify?: boolean };
export type Member = { id: string; name: string; groupId: string; joinedAt: number; deviceIds: string[]; devices?: MemberDevice[]; canEnrollDevices?: boolean };
export type Invite = {
  id: string;
  code: string;
  groupId: string;
  createdAt: number;
  expiresAt: number;
  maxUses: number;
  uses: number;
  revoked?: true;
  published?: boolean;
  link?: string;
};
export type JoinRequest = { id: string; name: string; person?: string; platform: string; kind: "phone" | "desktop"; at: number; inviteId: string };
/**
 * Someone a chat can be shared with ("team-people-v1"): the owner (id "owner", named after the computer) or a member.
 * `avatar` is the picture they chose ("people-avatars-v1"): a square 256 × 256 JPEG as a data URL, at most 96 KB of base64.
 */
export type Person = { id: string; name: string; avatar?: string };
export type TeamPart =
  | { name: string; roles: Role[]; groups: Group[]; audit?: { id: string; at: number; actor: string; name: string; action: string; target: string }[]; members: Member[]; invites: Invite[]; requests: JoinRequest[]; people?: Person[]; /** "Members may share by link" ("spaces-v1"). */ linkSharing?: boolean }
  | {
      people?: Person[];
      linkSharing?: boolean;
      me: { memberId: string; name: string; canEnrollDevices?: boolean; group: { id: string; name: string }; role: { name: string; perms: Partial<Record<Scope, string[]>>; projects?: string[]; pages?: "all" | string[]; workflows?: "all" | string[]; isolated?: boolean; bots: "all" | string[] }; devices?: MemberDevice[] };
      team: { name: string };
    };

/**
 * What a message carried along, as the computer keeps it. A Today item ("board-mentions-v1") keeps
 * its title in `label` with its kind, the start of its text and its links, so the chat can show it
 * as a card after the item itself is cleared.
 */
export type Mention =
  | { kind: "label"; id: string; label: string } // Display only, for older messages.
  | { kind: "project"; id: string; label: string }
  | { kind: "task"; id: string; label: string; taskKind?: TaskKind; status?: TaskStatus | "archived" }
  | { kind: "file" | "wiki"; path: string; label: string }
  | { kind: "board"; id: string; label: string; board?: BoardItem["kind"]; body?: string; links?: { url: string; title?: string }[] };
/** Structured sender metadata for a bot-to-bot message (teamwork, a task handoff, a remote dispatch). */
export type BotMessageFrom = {
  kind: "bot";
  botId: string;
  name: string;
  hostId?: string;
  hostName?: string;
  chatId?: string;
  via: "teamwork" | "task" | "remote";
};
/**
 * Structured sender metadata for a message an agent outside Botkins sent from a terminal
 * (`botkins identity set`, desktop/docs/terminal.md). `agentId` is the sending computer's stable
 * id for that agent: clearing the identity keeps it, so setting one again is the same agent.
 * The name, role and about are what the sending computer says about itself; what the receiving
 * computer trusts is the device, which must be signed in as the owner. A bot is told this is an
 * external agent, never the owner.
 */
export type AgentMessageFrom = {
  kind: "agent";
  agentId: string;
  name: string;
  role?: string;
  about?: string;
  /** Where the agent lives, in its own words ("Muse"). */
  source?: string;
  emoji?: string;
  hostName?: string;
  via: "external";
};
/** Who sent a message nobody typed: another bot, or an agent outside Botkins. */
/** Someone who opened a channel's guest link ("channel-guests-v1"). `id` is theirs in that link alone. */
export type GuestMessageFrom = { kind: "guest"; id: string; linkId: string; name: string };
/** What nobody typed: a bot's or an outside agent's message. */
export type DeliveredFrom = BotMessageFrom | AgentMessageFrom;
export type MessageFrom = DeliveredFrom | GuestMessageFrom;
/** A project's thread and task states, as the coordinator's thread_status reads them. */
export type ProjectThreadStatus = {
  project: { id: string; name: string };
  coordinator: (CoordinatorSetting & { name: string | null }) | null;
  threads: { chatId: string; title: string; bot: string | null; botId: string; kind: "job" | "task" | "epic" | "chat"; state: string; startedBy?: "coordinator" | "person"; where?: string; branch?: string; lastReply?: string; updatedAt: number }[];
  tasks: { id: string; title: string; kind: string; status: string; bot: string | null; chatId?: string; problem?: string; result?: string }[];
};
export type Message = TaskMessageFields & {
  /** Host-assigned identity for multipart replies. Older hosts omit these. */
  answerId?: string;
  answerGroup?: string;
  segmentId?: string;
  /** Total visible segments, carried on the terminal part of a saved answer. */
  answerPartCount?: number;
  /** In a project chat: a result card about a thread or a task of the project ("project-coordinator-v1"). */
  projectCard?: ProjectCard;
  /** In a project chat: the agent (and model) the person handed this message to ("project-chat-v1"). */
  agent?: { botId: string; model?: ModelChoice };
  /** In a project chat: who a decision model routed this message to, and how sure it was ("decision-routing-v1"). */
  routed?: RoutedTrace;
  /** Botkins Router ("model-router-v1"): how this reply was made (pattern, models, estimated saving). */
  router?: RouterTrace;
  reactions?: { actor: string; emoji: string }[];
  clientMessageId?: string;
  promptTags?: string[];
  /** One utterance in live voice, identified across partials and the final transcript. */
  voiceId?: string;
  voicePartial?: true;
  voiceCaption?: string;
  /** The text only repeats this message's A2UI cards (for notifications and search): show just the cards. */
  textFromCards?: boolean;
  /** A "<previous> → <selected>" model-switch divider (a "command" line, never sent to a model). */
  modelSwitch?: { from: ModelSwitchSide; to: ModelSwitchSide; cause?: "picker" | "command" | "bot-default" | "router"; scope?: "chat" | "bot" | "lead" | "global" | "routines" | "kept"; next?: true };
  role: "assistant" | "user" | "command";
  text: string;
  /** Validated IANA time zone of the client device when the owner sent this message ("timezones-v1"). */
  tz?: string;
  mentions?: Mention[];
  plain?: boolean;
  runId?: string;
  time?: number;
  attachments?: { name: string; path: string; kind?: "file" | "directory" }[];
  quote?: string;
  /** In a group chat, the bot that wrote this reply. */
  botId?: string;
  /** The team member who sent this user message. Missing on the owner's messages. */
  author?: { memberId: string; name: string };
  /** Structured sender metadata when another bot, or an agent outside Botkins, sent this message. */
  from?: MessageFrom;
  /** Display only. A coordinator can start a thread on behalf of the original author. */
  handoffFrom?: Omit<BotMessageFrom, "via"> & { via: "thread" };
  /** A person's message delivered into a turn that was under way (a steer): that turn's run. The desktop app records it today. */
  steeredRunId?: string;
  /** A proactive alert the bot sent on its own: the run that made it (a 👍 or 👎 on it teaches the bot). */
  proactiveRunId?: string;
  /** That alert's actions ("proactive-team-v1"): what the bot offers to do, and what the person chose. */
  alert?: ProactiveAlert;
  /**
   * Text a bot wrote during a turn before a step, a steer or a request, or before the turn ended
   * without a reply ("turn-timeline-v1", docs/turn-timeline.md). `time` is when its first words came.
   */
  interim?: true;
  /** True when the message is a system receipt for a request answer (rendered as a muted line, not a person bubble). */
  receipt?: boolean;
  /** What the person answered to a request in a turn ("turn-timeline-v1"): `text` is the answer in words, never a secret. */
  answer?: { runId: string; requestId: string; kind: AgentRequest["kind"]; title: string; grouped?: true };
  /** A routine posted this into the chat ("chat-updates-v1"). */
  fromRoutine?: { id: string; name: string };
  /** Metadata when this message was posted by a Workflow Output step. */
  fromWorkflow?: { workflowId: string; workflowName: string; runId: string };
  /** Interactive action card attached by a Workflow Output step (dispatch/dismiss + needs-you badge). */
  actionCard?: WorkflowActionCard;
  /** Interactive A2UI v1.0 UI surfaces attached to this chat message. */
  a2uiSurfaces?: A2uiSurface[];
};

export type A2uiComponent = {
  id: string;
  component: string;
  "@catalogId"?: string;
  "@accessibility"?: {
    label?: unknown;
    description?: unknown;
    live?: "off" | "polite" | "assertive";
    hidden?: unknown;
  };
  "@metadata"?: { extensions?: Record<string, unknown> };
  "@checks"?: Array<{ condition: unknown; message?: string }>;
  weight?: number;
  [key: string]: unknown;
};

export type A2uiSurface = {
  hostPlan?: import("../../../desktop/src/shared/chatPlan").PlanReview;
  surfaceId: string;
  version: "1.0";
  catalogId?: string;
  sendDataModel?: boolean;
  components: A2uiComponent[];
  dataModel: Record<string, unknown>;
  metadata?: { extensions?: Record<string, unknown> };
  recipe?: { recipeId: string; version: string; sha256: string };
  ownerBotId?: string;
  workflow?: {
    workflowId: string;
    workflowName?: string;
    runId?: string;
    onAction?: "bot" | "resume" | "trigger";
    targetWorkflowId?: string;
  };
  dispatch?: {
    botId?: string;
    botName?: string;
    label?: string;
    chatTitle?: string;
    prompt: string;
  };
  state?: "open" | "dispatched" | "dismissed";
  /** With "dismissed": closing the card said no to what it asked. */
  declined?: boolean;
  dispatchedChatId?: string;
  dispatchedBotId?: string;
  dispatchedBotName?: string;
  acted?: Record<string, { route?: string; actionName?: string; state?: string; chatId?: string; workflowRunId?: string; actedBy?: string; actedAt?: number }>;
  allowMembers?: boolean;
  inlineCatalogs?: Array<Record<string, unknown>>;
  pendingRendererCalls?: Array<{ surfaceId?: string; functionCallId: string; callFunction: Record<string, unknown>; createdAt?: number }>;
  functionResults?: Record<string, { functionCallId: string; value?: unknown; error?: { code: string; message: string }; status?: string; updatedAt?: number }>;
  actedBy?: string;
  actedAt?: number;
  deleted?: boolean;
  createdAt?: number;
  updatedAt?: number;
};

export type A2uiFunctionRpcPayload =
  | {
      kind: "callAgentFunction";
      surfaceId: string;
      functionCallId: string;
      callFunction: { "@call": string; catalogId?: string; args?: Record<string, unknown> };
      timeoutMs?: number;
      dataModel?: Record<string, unknown>;
    }
  | {
      kind: "rendererFunctionResponse";
      surfaceId?: string;
      response: { functionCallId: string; value?: unknown; error?: { code: string; message: string } };
    };

export type ChatA2uiFunctionResult = {
  ok: boolean;
  idempotent: boolean;
  kind: "callAgentFunction" | "rendererFunctionResponse";
  functionCallId: string;
  status?: string;
  route?: "bot" | "workflow";
  envelope?: Record<string, unknown>;
};

export type A2uiDataPatch = {
  path: string;
  value: unknown;
};

export type A2uiPatchDataPayload = {
  version?: "1.0";
  surfaceId: string;
  path?: string;
  value?: unknown;
  patches?: A2uiDataPatch[];
};

export type ChatA2uiPatchDataResult = {
  ok: true;
  surfaceId: string;
  updatedAt: number;
  surface: A2uiSurface;
};

export type A2uiActionPayload = {
  version?: "1.0";
  surfaceId: string;
  sourceComponentId: string;
  name: string;
  actionId?: string;
  userMessage?: string;
  timestamp?: string;
  context?: Record<string, unknown>;
  dataModel?: Record<string, unknown>;
};

export type ChatA2uiActionResult = {
  ok: true;
  idempotent: boolean;
  actionId: string;
  route: "builtin" | "workflow" | "bot" | "payment" | "recipeWorkflow" | "plan";
  planDocument?: import("../../../desktop/src/shared/chatPlan").PlanDocument;
  request?: import("../../../desktop/src/shared/recipeDrafts").RecipeWorkflowRequest;
  reviewUrl?: string;
  walletReview?: import("../../../desktop/src/shared/paymentReview").WalletReview;
  state?: "dispatched" | "dismissed";
  chatId?: string;
  botId?: string;
  botName?: string;
  alreadyDispatched?: boolean;
  workflowId?: string;
  workflowRunId?: string;
  decision?: "approved" | "rejected";
  actionName?: string;
  surface: A2uiSurface;
};

export type WorkflowActionCard = {
  id: string;
  title: string;
  subtitle?: string;
  blocks: PanelBlock[];
  link?: { label: string; url: string };
  needsYou: boolean;
  dispatch?: {
    botId?: string;
    botName?: string;
    label?: string;
    chatTitle?: string;
    prompt: string;
  };
  state: "open" | "dispatched" | "dismissed";
  dispatchedChatId?: string;
  dispatchedBotId?: string;
  dispatchedBotName?: string;
  actedBy?: string;
  actedAt?: number;
};

export type ChatCardActionResult = {
  ok: true;
  state: "dispatched" | "dismissed";
  chatId?: string;
  botId?: string;
  botName?: string;
  alreadyDispatched?: boolean;
  card: WorkflowActionCard;
};
/**
 * What the composer sends for a mention; the computer checks it and fills in the label. "board" is a
 * Today card (a BoardItem's id) being discussed; only a computer with "board-mentions-v1" takes it.
 */
export type MentionInput = { kind: "project" | "board" | "task"; id: string } | { kind: "file" | "wiki"; path: string };
/** What can be mentioned in a chat (the computer's own list). Files are the bot's workspace and the project folder. */
export type Mentionables = {
  externalNames?: string[];
  projects: { id: string; name: string; hint: string; current?: boolean }[];
  tasks?: { id: string; title: string; kind: TaskKind; status: TaskStatus | "archived"; priority: TaskPriority; projectId?: string; hint: string }[];
  wiki: { path: string; title: string; hint: string; modified: number }[];
  files: { path: string; name: string; folder: string; where: string; modified: number; size: number }[];
  bots: { id: string; name: string; hint: string }[];
};
/** One entry of the "/" menu: a skill, a tool or a command of the chat's model provider. */
/** One subcommand in the "/" menu: its name, what it does, what to type after it, and its own subcommands. */
export type CommandOption = { name: string; description: string; hint?: string; options?: CommandOption[] };
export type Capability = { name: string; kind: "Skill" | "Tool" | "Command"; aliases?: string[]; hint?: string; duringTurn?: boolean; options?: CommandOption[]; command: string; source: string; description: string };
export type Catalog = { choices: Capability[]; servers: { name: string; status: string }[]; plugins: { name: string; enabled: boolean }[] };
/** A file the phone uploaded to the computer for a message. */
/** `uploadId` comes back from a host that keeps files by the phone's own id (a retry returns the same file). */
export type UploadedFile = { id: string; uploadId?: string; name: string; path: string; size: number; acceptsOffset?: boolean };
/** A pull request of the repository a chat's project works in. */
/** "pr-panel-v2" adds the optional fields of `PullRequestMore` and a check's `url`, times and workflow (desktop/src/shared/pullRequest.ts). */
export type PullRequestDetail = PullRequest & PullRequestMore & {
  body: string; createdAt: string; summary: string; review: string;
  checks: PullRequestCheck[];
  files: { path: string; additions: number; deletions: number }[];
};
export type PullAnswer<T> = ({ available: true } & T) | { available: false; reason: string };
export type PullRequest = { number: number; title: string; url: string; state: "open" | "closed" | "merged"; draft: boolean; author?: string; head?: string; base?: string; updatedAt?: string; repository?: string };

// Credentials. Values stay on the computer: the phone can save one, and can name one in a call
// with a CredentialRef, but can never read one back.
export type CredentialSource = "vault" | "onepassword" | "bitwarden" | "protonpass";
export type CredentialKind = "api-key" | "login" | "note" | "totp" | "payment-card" | "id-card";
export type PaymentCardType = "credit" | "debit" | "prepaid" | "other";
export type IdCardType = "drivers-license" | "state-id" | "passport" | "national-id" | "other";
export type PaymentCardMeta = {
  cardType?: PaymentCardType;
  brand?: string;
  cardholderName?: string;
  expiryMonth?: string;
  expiryYear?: string;
  billingZip?: string;
  billingAddress?: string;
  last4?: string;
};
export type IdCardMeta = {
  idType?: IdCardType;
  holderName?: string;
  issuer?: string;
  state?: string;
  country?: string;
  issueDate?: string;
  expiryDate?: string;
  dateOfBirth?: string;
  address?: string;
  last4?: string;
};
export type Credential = {
  id: string;
  name: string;
  kind: CredentialKind;
  username?: string;
  website?: string;
  aliases?: string[];
  notes?: string;
  /** "vault": kept encrypted on the computer. Otherwise the password manager it is read from at the moment of use. */
  source: CredentialSource;
  /** For a credential linked to a password manager: what is read, as text ("Work / GitHub / token"). Never the value. */
  reference?: string;
  hasTotp?: boolean;
  /** Non-secret display metadata for payment-card entries (never PAN, CVV, or PIN). */
  card?: PaymentCardMeta;
  /** Non-secret display metadata for id-card entries (never full license/ID/passport number). */
  idCard?: IdCardMeta;
  /** Available logical field names for multi-field payment-card / id-card entries. */
  fields?: string[];
  createdAt: number;
  updatedAt: number;
};
/** `value: null` keeps the saved value. */
export type CredentialInput = {
  id?: string;
  name: string;
  kind?: CredentialKind;
  username?: string;
  website?: string;
  aliases?: string[];
  notes?: string;
  value?: string | null;
  totpSecret?: string | null;
  card?: PaymentCardMeta;
  idCard?: IdCardMeta;
  fields?: Record<string, string | null | undefined>;
};
export type PasswordManagerId = Exclude<CredentialSource, "vault">;
export type PasswordManagerStatus = ProtonStatusFields & {
  id: PasswordManagerId;
  name: string;
  /** ready: signed in and readable. locked: needs unlocking. signed-out: needs a sign-in on the computer. missing: its command-line tool isn't installed. */
  state: "ready" | "locked" | "signed-out" | "missing" | "error" | "installing" | "signing-in" | "expiring" | "expired";
  version?: string;
  account?: string;
  /** One line about what to do next. */
  message?: string;
  install?: { url: string; command?: string };
  /** The phone can unlock it by sending the master password (Bitwarden). */
  canUnlock?: boolean;
};
export type PasswordManagerVault = { id: string; name: string; count?: number };
export type PasswordManagerItem = { id: string; title: string; subtitle?: string; fields?: { id: string; label: string; secret: boolean }[] };
/**
 * Stands in for a credential's value inside a call. The computer puts the value in; it never reaches
 * the phone. `prefix` is a scheme word and a space to put in front, as an Authorization header needs ("Bearer ").
 */
export type CredentialRef = { $credential: string; field?: string; prefix?: string };

// The computer's screen.
/** off: phones can't see the screen. view: they can watch. control: they can also click and type. Set on the computer. */
export type ScreenMode = "off" | "view" | "control";
/** Whether a headless host has a display to show now. `kind` says what it is ("xvfb"); `note` is one sentence a person reads. */
export type HostDisplay = { available: boolean; kind?: string; note?: string };
/** What the person lets phones do with the computer, and what kind of computer it is. */
export type HostPart = {
  screen: ScreenMode;
  /** The computer uses a relay (see `relay-v1`). */
  relay?: boolean;
  /** The computer has no window of its own (a server). Only then can a phone set `screen` ("screen-grant-v1"). */
  headless?: true;
  /** With `headless`: the display, as it is now. */
  display?: HostDisplay;
  /** The phone that last set `screen` from afar, and when. Missing when it was set on the computer itself. */
  screenSetBy?: { deviceId: string; name: string; at: number };
};
/** A ticket to turn the screen on: the phone signs it and sends it back within the minute it lasts. */
export type ScreenTicket = { ticket: string; expiresAt: number };
export type ScreenDisplay = { id: string; label: string; width: number; height: number; primary: boolean };
export type ScreenInfo = {
  mode: ScreenMode;
  displays: ScreenDisplay[];
  canView: boolean;
  canControl: boolean;
  /** The host offers a continuous encoded stream on this connection. */
  video?: boolean;
  /** The host accepts the Windows/Super modifier as a distinct key. */
  superKey?: boolean;
  pointer?: { display: string; x: number; y: number };
  /** The host's explanation when viewing or input is unavailable. */
  problem?: string;
};
/** Live bot action marker piggybacked on ScreenFrame while native computer use runs. */
export type ScreenBotActivity = {
  at: number;
  botId?: string;
  botName?: string;
  action: string;
  app?: string;
  windowTitle?: string;
  elementToken?: string;
  deliveryMode?: "background" | "foreground";
  pointerUntouched?: boolean;
  effect?: unknown;
  escalation?: unknown;
};
/** One picture of a display. `jpeg` (base64) is left out when nothing changed since frame `after`. */
export type ScreenFrame = { seq: number; display: string; width: number; height: number; jpeg?: string; activity?: ScreenBotActivity };
/** Positions are fractions (0 to 1) of the display, so the picture's size doesn't matter. */
export type ScreenInput =
  | { type: "move" | "down" | "up" | "click" | "doubleClick" | "rightClick"; x: number; y: number }
  | { type: "scroll"; x: number; y: number; dx: number; dy: number }
  | { type: "text"; text: string }
  | { type: "key"; key: string; modifiers?: ("cmd" | "ctrl" | "alt" | "shift" | "super")[] };

export type ChatMode = "default" | "plan" | "yolo";
export type Cadence =
  | { kind: "once"; date: string; time: string }
  | { kind: "daily" | "weekdays"; time: string }
  | { kind: "weekly"; time: string; days: number[] }
  | { kind: "custom"; cron: string }
  | { kind: "geofence"; label: string; event: "enter" | "exit" | "both" };
export type ChatSchedule = {
  createdBy?: string;
  id: number;
  prompt: string;
  nextAt: number | null;
  recurring: boolean;
  intervalMs?: number;
  cron?: string;
  timezone?: string;
  enabled?: boolean;
  /** Set on routines: named scheduled tasks in their own "Routine · <name>" chat. */
  routine?: boolean;
  name?: string;
  cadence?: Cadence;
  /** Where a routine's result lands; missing means its own chat. */
  deliver?: RoutineDelivery;
  /** False when the routine sends no notification. */
  notify?: boolean;
  /** Specific people ("owner" or member ids) and/or device ids ("host" or paired device ids) to notify ("routine-notify-targets-v1"). */
  notifyTargets?: RoutineNotifyTargets;
  /** Approved channel conversations also notified when a run finishes ("channel-notify-v1"). The owner's only. */
  notifyChannels?: ChannelNotifyTarget[];
  createdAt?: number;
  finishedAt?: number;
  /** A script routine's script: it runs on the computer with no model ("routine-scripts-v1"). */
  script?: string;
  scriptInput?: { credentialId: string; url: string; header?: string };
  /** On a script routine: after the script, the bot follows `prompt` with the script's output. */
  followUp?: boolean;
  /** Owner-approved opt-in: lets this routine create Ready tasks assigned to a bot. */
  allowReadyTasks?: boolean;
  /** On a one-time routine: delete the routine automatically after its scheduled run completes ("routine-self-destruct-v1"). */
  deleteAfterRun?: boolean;
  /** Timestamp when a completed self-destructing one-time routine is scheduled to be removed. */
  deleteAfterRunAt?: number;
  /** Skip profile files and memory ("routine-light-context-v1"). */
  lightContext?: boolean;
};
/** Explicit routine notification targets ("routine-notify-targets-v1"). Absent means everyone allowed. */
export type RoutineNotifyTargets = { people?: string[]; devices?: string[] };
/** Per-run notification override set by an agent via `routine_notify` ("routine-notify-targets-v1"). */
export type RunNotifyTargets = { mode: "only" | "none" | "default"; people?: string[]; devices?: string[]; message?: string };
/**
 * Where a routine's result lands when a run finishes. "routine" (and nothing) keeps it in the
 * routine's own chat; "chat" also posts it as a message from the bot in the person's chat with it
 * (`chatId` names one, else the bot's main chat); the rest post it to Today as that kind of item.
 * Needs the capability "routine-delivery-v1". "none" (the routine runs and keeps its history, and
 * publishes no reply and no notification) needs "routine-no-output-v1" as well.
 */
export type RoutineDelivery = { to: "none" | "routine" | "chat" | "feed" | "idea" | "goal"; chatId?: string; /** For "goal": which kind of goal. */ category?: string };
/** `notify: false` keeps a routine quiet: no notification when a run finishes, on the computer or a phone. */
export type RoutineInput = {
  botId: string;
  name: string;
  /** The instructions; on a script routine, its follow-up action's (needed only when `followUp` is on). */
  prompt: string;
  cadence: Cadence;
  timezone?: string;
  deliver?: RoutineDelivery;
  notify?: boolean;
  /** Specific notification targets ("routine-notify-targets-v1"). null resets to everyone; omitted on an edit keeps the existing targets. */
  notifyTargets?: RoutineNotifyTargets | null;
  /** Approved channel conversations to notify too ("channel-notify-v1"). null or [] removes them; omitted keeps them. Owner only. */
  notifyChannels?: ChannelNotifyTarget[] | null;
  /** A script that runs on the computer with no model ("routine-scripts-v1"; the owner's only). null on an edit takes it away. */
  script?: string | null;
  followUp?: boolean;
  /** The routine's own model, kept on its chat ("routine-models-v1"). null on an edit goes back to the Default routines model. */
  /** Owner-approved opt-in: lets this routine create Ready tasks assigned to a bot. */
  allowReadyTasks?: boolean;
  /** On a one-time routine: delete the routine automatically after its scheduled run completes ("routine-self-destruct-v1"). */
  deleteAfterRun?: boolean;
  /** Skip profile files and memory ("routine-light-context-v1"). */
  lightContext?: boolean;
  model?: ModelChoice | null;
};
export type ChatContext = {
  current: number;
  limit: number;
  system?: number;
  tools?: number;
  subagents?: number;
  conversation?: number;
  messages?: number;
  toolCount?: number;
  subagentCount?: number;
  cache?: import("../features/chat/cacheWindow").ChatCacheState;
  updatedAt?: number;
};
/** A person's saved message pin in a chat ("message-pins-v1"). */
export type MessagePin = { index: number; preview: string; time?: number; fork?: string; pinnedAt: number };
/** A chat as lists show it. Its messages arrive in a ChatDetail when the chat is open. */
export type ChatSummary = {
  canGoal?: boolean;
  chatGoal?: ChatGoal;
  acceptedPlan?: import("../../../desktop/src/shared/chatPlan").AcceptedPlan;
  /** Only navigation references to outstanding decisions, never the form or its data. */
  inboxActions?: import("../../../desktop/src/shared/inboxDecisions").InboxAction[];
  waitingForOwner?: boolean;
  hostDispatch?: true;
  externalTaskRequestId?: string;
  main?: boolean;
  activeFork?: string;
  canvasClear?: { before: number; at: number } | null;
  /** `model` is what this chat kept when its bot's default changed, not a choice made for it. An older computer leaves it out. */
  modelKept?: true;
  forks?: { id: string; name: string }[];
  fastMode?: FastMode;
  id: string;
  botId: string;
  /** How many tabs the chat's side pane has ("side-pane-v1"). The tabs come with the chat's detail. */
  panes?: number;
  /** Set on a group chat: its 2 to 6 members, in answer order. */
  botIds?: string[];
  /** Persistent topic chat ("topic-channel-v1"). The first bot in botIds is the Lead and matches botId. */
  /** How far this person has seen the chat's updates ("chat-updates-v1"). */
  updatesSeenAt?: number;
  topicChannel?: { purpose: string };
  /** A project's own chat ("project-chat-v1"): the person picks the agent, and its model, per message. */
  projectChat?: true;
  /** In a project chat: the agent of the last message, who answers the next by default. */
  lastAgent?: string;
  /** A project thread: who started it, the person or the project's coordinator ("project-coordinator-v1"). */
  thread?: { by: "person" | "coordinator" };
  /** The member who created it. Missing on an owner chat. */
  createdBy?: string;
  /** The people invited to it ("team-people-v1"): "owner" or a member's id. The owner and the chat's people get it. */
  invited?: string[];
  title: string;
  /** The chat's last change. */
  time: number;
  /** When the chat was made; never changes. An older computer leaves it out, and `time` stands in. */
  createdAt?: number;
  /** When the chat's last turn ended; set only as a turn ends. An older computer leaves it out, and `time` stands in. */
  completedAt?: number;
  pinned?: boolean;
  archived?: boolean;
  unread?: boolean;
  /** Of a routine's own chat, which is unread only for this: a run of it was cut off. */
  unreadFor?: "interrupted";
  /** The section the person put it in on their Chats screen ("chat-sections-v1"). Their own: nobody else sees it. */
  sectionId?: string;
  /** Automatic matches for this person (chat-section-filters-v1). */
  matchedSectionIds?: string[];
  /** The caller's private message pins. Capable hosts send an empty array when none are saved ("message-pins-v1"). */
  messagePins?: MessagePin[];
  projectId?: string;
  folder?: string;
  mode?: ChatMode;
  /** Set on a chat that a job started ("project-jobs-v1"). */
  job?: JobSummary;
  panelId?: string;
  model?: ModelChoice;
  forkedFrom?: { chatId: string; messageIndex: number };
  context?: ChatContext;
  schedules?: ChatSchedule[];
  count: number;
  /** An interim preview identifies its turn so a Live Activity never reuses a previous turn's update. */
  last?: Pick<Message, "role" | "text" | "time" | "botId" | "from" | "handoffFrom" | "interim" | "runId">;
  hostId?: string;
  hostName?: string;
};
/** A job ("project-jobs-v1"): a prompt that started its own chat, on its own branch in a git worktree, or in the checkout. Never a path on the computer. */
export type JobSummary = {
  where: "worktree" | "checkout";
  state: "open" | "brought-in" | "removed";
  createdAt: number;
  branch?: string;
  base?: string;
  /** 7 characters. */
  baseSha?: string;
  setup?: "waiting" | "running" | "done" | "failed" | "skipped" | "none";
  setupError?: string;
  mergedSha?: string;
  carryFailed?: true;
};
export type JobStart = { botIds: string[]; prompt: string; where?: "worktree" | "checkout"; folder?: string; mode?: ChatMode; carry?: boolean };
/** Where a project's jobs start: the checkout's branch and commit, and the setup commands from .botkins/worktrees.json. */
export type JobSetup =
  | { repo: false; folder?: string }
  | { repo: true; folder: string; root: string; base: string | null; sha: string | null; short: string | null; changed: number; setup: string[]; branch: string; file: boolean; hash: string; error?: string; approved: boolean };
/** What a job changed, how far the checkout's branch moved since, what clashes, and whether it can be brought in. */
export type JobStatus = {
  where: "worktree" | "checkout";
  state: JobSummary["state"];
  working: boolean;
  canBringIn: boolean;
  /** Why it can't be brought in yet, in words; "" when it can. */
  reason: string;
  branch?: string;
  base?: string;
  baseSha?: string;
  exists?: boolean;
  ahead?: number;
  behind?: number;
  uncommitted?: number;
  files?: { path: string; added: number; removed: number; new?: true }[];
  added?: number;
  removed?: number;
  conflicts?: string[];
  conflictsUnknown?: true;
  checkout?: string | null;
  checkoutChanged?: number;
  mergedSha?: string;
};
export type Step = {
  lastActivity?: number;
  background?: boolean;
  id: string;
  name: string;
  source?: string;
  label: string;
  input?: string;
  output?: string;
  progress?: string;
  status: string;
  started: number;
  finished?: number;
  botId?: string;
  /** The helper (`Subagent.id`) that ran this step ("turn-timeline-v1"). Missing: the turn's own step, or a computer that doesn't say. */
  agentId?: string;
  /** The step has a longer input or output than it carries here ("step-details-v1"): `link.step` reads them. */
  more?: boolean;
  /** The computer can stop this helper or background command on its own: `stopHelper` ("stop-helper-v1"). Set only while it runs. */
  stoppable?: boolean;
  /** How this step was invoked when run through a deferral bridge (e.g. "tool_call"). */
  via?: string;
};
/** One step's input and output, read when the step is opened (`link.step`). */
export type StepDetail = { input?: string; output?: string };
export type Todo ={ id: string; title: string; status: "pending" | "in_progress" | "done" | "blocked" | "cancelled" | "failed"; dependsOn?: string[] };
export type Reasoning = { id: string; text: string; started: number; finished?: number; botId?: string };
/** One reasoning item's wire suffix for a phone following a working turn. */
export type ReasoningAppend = Omit<Reasoning, "text"> & { from: number; add: string };
/** Snapshot-diff reasoning updates ("reasoning-appends-v1"). */
export type ReasoningDelta = { run: string; reset?: true; remove?: string[]; order?: string[]; items: ReasoningAppend[] };
/** The expanded reasoning state held by the phone for one running chat. */
export type ReasoningView = { run: string; items: Reasoning[] };
/**
 * A helper a turn started ("In the background"). `id` is the id of the step that started it. With
 * "turn-timeline-v1": `prompt` is what it was asked, `intent` what it says it is doing now, and
 * `result` what it came back with (each cut short by the computer).
 */
export type Subagent = { id: string; name: string; description?: string; status: "Running" | "Done" | "Failed" | "Stopped"; started: number; finished?: number; detail?: string; prompt?: string; intent?: string; result?: string; reasoning?: Reasoning[]; /** The computer can stop it on its own (`stopHelper`, "stop-helper-v1"). Set only while it runs. */ stoppable?: boolean };
/** `input` is the input that was neither read from nor written to the prompt cache. */
export type Usage = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** USD really charged: none for a plan or a local model (the computer leaves it out). */
  cost?: number;
  aiCredits?: number;
  model?: string;
  durationMs?: number;
  /** The turn's tokens at API list price in USD. Absent from an older computer or run. */
  apiCost?: number;
  /** False when a request's model had no known price. */
  priced?: boolean;
  billing?: "plan" | "api" | "credits" | "local";
  speed?: "fast" | "ultrafast";
};
export type TeamAsk = {
  id: string;
  toolCallId?: string;
  botId: string;
  fromBotId: string;
  from?: BotMessageFrom;
  remote?: { hostId: string; hostName: string; botName: string };
  message: string;
  expecting?: string;
  status: "waiting" | "working" | "answered" | "failed" | "stopped";
  started: number;
  finished?: number;
  reply?: string;
  error?: string;
  intent?: string;
  steps?: Step[];
  reasoning?: Reasoning[];
};
export type TaskHandoff = {
  id: string;
  taskId: string;
  toolCallId?: string;
  botId: string;
  fromBotId: string;
  from?: BotMessageFrom;
  title: string;
  details?: string;
  priority?: TaskPriority;
  status: TaskStatus | "archived";
  chatId?: string;
  started: number;
  /** When the task first ended (done, blocked, stopped or archived): where its end divider goes. */
  finished?: number;
  /** The person stopped the task's turn: the chat that handed it off says "stopped", in the board's grace period and after. */
  stopped?: boolean;
};
export type PanelBlock =
  | { type: "markdown"; text: string }
  | { type: "metric"; label: string; value: string; note?: string }
  | { type: "list"; items: string[] }
  | { type: "table"; columns: string[]; rows: string[][] }
  | { type: "bars"; label: string; items: { label: string; value: number }[] }
  | { type: "progress"; label: string; value: number; max: number; note?: string }
  | { type: "badges"; items: { label: string; tone: "neutral" | "positive" | "warning" | "negative" | "accent" }[] }
  | { type: "line"; label: string; labels: string[]; series: { name: string; values: number[] }[] }
  | { type: "html"; frame: string; height: number };
export type Card = { id: string; title: string; blocks: PanelBlock[]; replies: string[]; widget?: WidgetDraft };
/**
 * A bot asked the person to connect a Composio app (the computer's desktop/connects.mjs). The card
 * holds only the app and where it stands; the page to sign in on goes to the owner who presses Connect.
 * needed: not connected yet. waiting: a sign-in page is open. sign_in: the computer isn't signed in to
 * Composio. unavailable: the chat's bot can no longer use Composio.
 */
export type ConnectStatus = "needed" | "waiting" | "connected" | "failed" | "expired" | "sign_in" | "unavailable";
/** The person pressed Not now, or the bot took its card back ("connect-dismiss-v1"). `status` is then "unavailable", which older apps draw without a button. */
export type ConnectClosed = "dismissed" | "withdrawn";
export type ConnectCard = { id: string; toolkit: string; name: string; logo?: string; status: ConnectStatus; closed?: ConnectClosed; note?: string; updatedAt: number; resumed?: boolean };
export type ConnectCardState = { card: string; app: string; status: ConnectStatus; closed?: ConnectClosed; note?: string };
/** The card of a tool with an MCP App view (the computer's desktop/mcp-apps.mjs): what anyone in the chat may see. */
export type McpAppCard = {
  id: string; server: string; tool: string; title: string; summary: string; at: number;
  /** A lookup the bot made for itself: one line that opens the app, not a card. Older computers never say. */
  quiet?: boolean;
};
/** A tool's result as MCP gives it: `content` is what the model read; the view also gets the rest. */
export type McpToolResult = { content: Record<string, unknown>[]; structuredContent?: Record<string, unknown>; _meta?: Record<string, unknown>; isError?: boolean };
/** What a view is shown with: the tool, its input and its result as they were, the origins it may reach, and its page. */
export type McpAppView = {
  id: string;
  server: string;
  tool: { name: string; title?: string; description?: string; inputSchema: Record<string, unknown>; _meta?: Record<string, unknown> };
  input: Record<string, unknown>;
  result: McpToolResult;
  csp: { resourceDomains: string[]; connectDomains: string[] };
  prefersBorder?: boolean;
  html?: string;
};
export type RunSummary = {
  id: string;
  chatId: string;
  title: string;
  time: number;
  /** Milliseconds from send until the first visible token, thought, or tool call of this turn. */
  firstTokenMs?: number;
  /** "Working", "Completed", "Needs you" (failed), "Stopped" or "Interrupted". */
  status: string;
  detail?: string;
  trigger?: "manual" | "scheduled";
  finished?: number;
  summary?: string;
  stepKinds?: string[];
  stepCount?: number;
  failedCount?: number;
  panelId?: string;
  scheduleId?: number;
  notifyTargets?: RunNotifyTargets;
  usage?: Usage;
};
export type Run = RunSummary & {
  lastProgressAt?: number;
  liveCheck?: { at: number; status: "connected" | "unknown" };
  model?: ModelChoice;
  /** Persisted 4-part context breakdown snapshot for this turn (system, tools, subagents, conversation). */
  contextBreakdown?: { system: number; tools: number; subagents: number; conversation: number };
  /** Botkins Router ("model-router-v1"): what it decided and ran for this turn. */
  router?: RouterRun;
  /** Every handoff of this turn in order: router decisions and workers, a judge's verdict, failovers. */
  route?: RouteStep[];
  /** The chat's mode for this turn when it was not the default. */
  mode?: TurnMode;
  usedTools?: string[];
  steps?: Step[];
  cards?: Card[];
  a2uiSurfaces?: A2uiSurface[];
  apps?: { id: string; title: string; description: string; sendsAnswers: boolean }[];
  /** Composio apps the bot asked the person to connect in this turn. */
  connects?: ConnectCard[];
  /** Tools with an MCP App view that ran in this turn. */
  mcpApps?: McpAppCard[];
  /** Pictures a bot made in this turn ("image-gen-v1"; docs/link-contract.md, "Image generation"), in the order they started. */
  images?: ImageGen[];
  /** Private Claude artifacts published or updated in this turn. */
  claudeArtifacts?: { id: string; title: string; url: string; size?: number; action?: "publish" | "update"; time: number; private?: boolean }[];
  options?: { label: string; prompt: string; description?: string }[];
  /** The active run has reasoning available when its detail is opened. */
  hasReasoning?: boolean;
  reasoning?: Reasoning[];
  todos?: Todo[];
  agents?: Subagent[];
  speakers?: string[];
  failures?: { botId: string; detail: string }[];
  teamwork?: TeamAsk[];
  taskHandoffs?: TaskHandoff[];
  /** Bots called to answer this group or project turn (an @mention, a pick, the coordinator's routing). */
  calls?: AgentCall[];
  /** How a turn ended without finishing ("turn-timeline-v1"). Missing: the phone reads it from `status` and `detail`. */
  ending?: "failed" | "timed-out" | "interrupted" | "stopped";
  /** The turn's plan when it ended: how many steps are open, of how many. Older computers send none. */
  plan?: { open: number; total: number };
  /** The computer gave the bot more turns in this run by itself (it kept the work moving): how many so far (at most `limit`), why, and how many plan steps were open at the last one. */
  continued?: { count: number; limit: number; reason: "plan" | "next-step"; open?: number };
  /** The turn ended with plan steps open and nothing went on (the limit, the same steps again, Stop, a waiting message or request). */
  stoppedOpen?: true;
};
/**
 * A tab in the side pane a bot opened beside a chat ("side-pane-v1"; the contract is the desktop
 * app's docs/SIDE_PANE.md). `rich_ui` is a custom view (its page is read with "link.frame.page"),
 * `table` plain text cells, `web` an http or https address, `screen` the Screen view.
 */
export type PanePanel = {
  id: string;
  kind: "rich_ui" | "table" | "web" | "screen" | "device";
  title: string;
  botId: string;
  createdAt: number;
  updatedAt: number;
  pinned?: true;
  unseen?: true;
  frame?: string;
  columns?: string[];
  rows?: string[][];
  url?: string;
  hostId?: string;
  hostName?: string;
  deviceId?: string;
  deviceName?: string;
  platform?: "ios" | "android";
};
export type SimulatorHost = {
  id: string;
  name: string;
  local: boolean;
  platform: string;
  online: boolean;
  ios: boolean;
  android: boolean;
};
export type SimulatorDevice = {
  id: string;
  name: string;
  platform: "ios" | "android";
  state: string;
  os?: string;
  hostId: string;
  hostName: string;
  local: boolean;
  emulator?: boolean;
};
export type SimulatorStatus = {
  enabled: boolean;
  agentControl: boolean;
  platform: string;
  capabilities: {
    platform: string;
    ios: boolean;
    android: boolean;
    emulator: boolean;
    ffmpeg: boolean;
  };
  toolchain: {
    installed: boolean;
    installing: boolean;
    nativeTouch?: boolean;
    installedVersions?: Record<string, string | number> | null;
    error?: string;
  };
  hubRunning: boolean;
};
export type SimulatorFrame = {
  inputMode?: "touch" | "actions" | "preparing" | "unavailable";
  inputError?: string;
  mime: string;
  data: string;
  bytes: number;
  width: number;
  height: number;
  capturedAt: number;
  hostId: string;
  deviceId: string;
  platform: "ios" | "android";
};
export type SimulatorInputAction =
  | { kind: "touch"; phase: "begin" | "move" | "end" | "cancel"; gestureId: string; x: number; y: number }
  | { kind: "tap"; x: number; y: number }
  | { kind: "swipe"; x1: number; y1: number; x2: number; y2: number; durationMs?: number }
  | { kind: "text"; text: string }
  | { kind: "key"; key: "home" | "back" | "lock" | "enter" | "backspace" | "volume_up" | "volume_down" };
/** A chat's side pane: its tabs, the one in front (null: the chat's own details), the latest time a bot asked something of it, and whether the person closed it. */
export type ChatPane = {
  panels: PanePanel[];
  active: string | null;
  ask?: { seq: number; panelId?: string | null; close?: true; byPerson?: true; runId: string; botId: string; at: number };
  closed?: { runId: string | null; at: number };
};
/** One page of a chat's messages. `from` is the index of the first one in the whole chat. */
export type ChatDetail = { id: string; activeFork?: string; /** Goes up when a message was taken out (a project card moved to the end). */ layout?: number; from: number; total: number; messages: Message[]; runs: Run[]; todos?: Todo[]; pane?: ChatPane };

export type FormField = {
  type: string;
  title?: string;
  description?: string;
  enum?: string[];
  enumNames?: string[];
  oneOf?: { const: string; title?: string }[];
  default?: string | number | boolean | string[];
  minimum?: number;
  maximum?: number;
  format?: string;
};
/**
 * One field of a secure input ("secure-input-v1"). password: masked, the phone's password
 * autofill. code: a one-time passcode, its autofill, shown as typed. secret: masked, any token or
 * key. text: shown as typed (a username, an account id). Whatever the kind, the value goes to the
 * computer only and never lands in the chat.
 */
export type SecureFieldKind =
  | "password"
  | "code"
  | "secret"
  | "text"
  | "card-number"
  | "card-expiry"
  | "card-cvv"
  | "card-holder"
  | "id-number"
  | "date";
export type SecurePreset = "payment-card" | "id-card";
export type SecureField = {
  /** The name in the answer. */
  key: string;
  /** The field's header, as the bot wrote it: "Password", "One-time code". */
  label: string;
  kind: SecureFieldKind;
  /** One short line under the label. */
  hint?: string;
  optional?: true;
  /** Optional logical field on a payment-card or id-card credential (e.g. "number", "cvv", "expiry"). */
  credentialField?: string;
};
/** A cross-host or credential permission is scoped to the bot, credential and destination shown on the card. */
export type DispatchAction = "approve" | "today" | "remember" | "deny" | "deny_always";
export type RequestAnswer = {
  action: DispatchAction | "cancel" | "answer" | "accept" | "submitGroup" | "draftGroup";
  /** A saved credential's reference instead of text: the computer puts the value in. */
  value?: string | CredentialRef;
  content?: Record<string, unknown>;
  /** A card of several questions: each answer by its question's id. */
  answers?: Record<string, string>;
  /** Only the in-app request panel sends it, after it showed a `review` request whole (a script command's script). The computer refuses a yes to one without it. */
  reviewed?: true;
};
export type CredentialGrantLevel = "ask" | "today" | "always" | "deny";
export type CredentialGrant = {
  id: string;
  botId: string;
  botName?: string;
  credentialId: string;
  credentialName?: string;
  destination: string;
  destinationLabel?: string;
  operation: string;
  level: CredentialGrantLevel;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number | null;
  lastUsedAt?: number | null;
};
export type LinkSpendLimitWindow = {
  limit: number | null;
  used?: number;
  remaining?: number | null;
};

export type LinkWalletStatus = {
  connected: boolean;
  vaultLocked?: boolean;
  email?: string | null;
  name?: string | null;
  scope?: string;
  connectedAt?: number | null;
  defaultCurrency?: string;
  spendLimits?: {
    per_transaction?: { limit: number | null };
    daily?: LinkSpendLimitWindow;
    thirty_day?: LinkSpendLimitWindow;
  } | null;
  verificationRequirement?: {
    status: string;
    actionUrl?: string | null;
  } | null;
  lastCheckedAt?: number | null;
  error?: string;
  toolPolicy?: HostToolFamilyPolicy;
  pending?: {
    id: string;
    userCode: string;
    verificationUrl: string;
    verificationUrlComplete: string;
    expiresAt: number;
    intervalSec: number;
    status: string;
    error?: string | null;
  } | null;
};

export type LinkPaymentAuditEntry = {
  id: string;
  spendRequestId: string;
  merchant: string;
  merchantUrl?: string;
  amount: number;
  currency: string;
  credentialType: "link_pay_token" | "card";
  status: string;
  action?: string;
  chatId?: string;
  botId?: string;
  botName?: string;
  cardBrand?: string;
  cardLast4?: string;
  note?: string;
  at: number;
};

export type CredentialAuditEntry = {
  id: string;
  at: number;
  botId: string;
  botName?: string;
  credentialId?: string;
  credentialName?: string;
  source?: string;
  destination?: string;
  operation: string;
  outcome: string;
  grantLevel?: string;
  reason?: string;
};
export type AgentRequest = {
  /** Attribution only. All answers use the original request id. */
  worker?: RequestWorker;
  restored?: true;
  group?: import("../../../desktop/src/shared/interactionGroup").Group;
  ownerOnly?: boolean;
  dispatch?: true;
  /** True on a bot credential-use approval card (scoped to bot, credential, destination and operation). */
  credentialGrant?: true;
  credentialName?: string;
  credentialSource?: string;
  destination?: string;
  /** What a choice for today or for always covers, as a sentence. */
  covers?: string;
  /** True on an outbound single-recipient standing approval card (email or iMessage). */
  recipientGrant?: true;
  recipient?: string;
  recipientLabel?: string;
  channel?: "email" | "imessage";
  connector?: string;
  account?: string;
  /** True on a one-tap protected OTP code fill approval card (single-use, never standing). */
  otpGrant?: true;
  otpSubmit?: true;
  otpOrigin?: string;
  otpSource?: string;
  otpSender?: string;
  artifactGrant?: true;
  rememberScope?: "bot";
  botName?: string;
  /** Raised by this computer's node host for an incoming remote node operation (not backed by a chat). */
  nodeJob?: true;
  operation?: string;
  resourceId?: string;
  resourceName?: string;
  sourceBotName?: string;
  sourceHostName?: string;
  targetHostName?: string;
  /** Its words (a script command's whole script) are read in the app: never answered from a notification, a card or a gadget. */
  review?: true;
  id: string;
  chatId: string;
  botId: string;
  /** "secure" needs "secure-input-v1": what is typed goes to the computer only, and the bot gets a handle it can pass to its tools, never the value. */
  kind: "permission" | "question" | "form" | "secure";
  preset?: SecurePreset;
  title: string;
  label?: string;
  preview?: string;
  detail?: string;
  /** Set when "Always allow in this chat" is on offer. */
  remember?: string;
  /** A rich question's and approval's optional fields (desktop/desktop/ask.mjs, approval-fields.mjs; src/shared/askCard.ts). */
  options?: AskOption[];
  questions?: AskQuestion[];
  multiSelect?: true;
  topic?: string;
  summary?: string;
  context?: AskSection[];
  links?: AskLink[];
  defaultIfSkipped?: string;
  risk?: Risk;
  toolName?: string;
  action?: string;
  cwd?: string;
  host?: string;
  reason?: string;
  undo?: string;
  changes?: string;
  expiresAt?: number;
  choices?: string[];
  freeform?: boolean;
  schema?: { properties: Record<string, FormField>; required?: string[] };
  url?: string;
  /** A secure input's fields: 1 is a single value, 2 to 8 a multi-value. Answered with `{ action: "accept", content: { [key]: string | CredentialRef } }`. */
  fields?: SecureField[];
  /** When the computer raised it (milliseconds). */
  time?: number;
  /** A question that waited ten minutes: its turn went on without an answer. It stays open as waiting, and an answer starts a new turn that quotes it. */
  detached?: true;
  hostId?: string;
  hostName?: string;
};
export type CompactionState = {
  status: "compacting" | "compacted" | "failed";
  startedAt: number;
  finishedAt?: number;
  error?: string;
};
export type QueuedMessage = Pick<Message, "from" | "handoffFrom" | "time" | "attachments"> & { clientMessageId?: string; id: string; text: string; steerFailed?: boolean };
/** What is happening right now, per chat. */
export type Live = {
  /**
   * The reply so far. An empty string means the bot is still thinking. With "turn-timeline-v1" it
   * holds only what came after the turn's last interim message.
   */
  streams: Record<string, string>;
  intents: Record<string, string>;
  thinking: Record<string, string>;
  speakers: Record<string, string>;
  /** Ephemeral avatar emotes per chat (bot `emote` tool, emoji reactions, greetings). */
  emotes?: Record<string, { state: string; botId?: string; at: number; seq: number; ttlMs?: number }>;
  /** People currently typing in a chat, per chat ("chat-typing-v1"). */
  typing?: Record<string, { id: string; name: string }[]>;
  /** Transient chat compaction status per chat (never persisted). */
  compactions?: Record<string, CompactionState>;
  queued: Record<string, QueuedMessage[]>;
  requests: AgentRequest[];
  active: string[];
  /** Whether a message sent now steers the turn under way ("Steer now") or waits for it ("Send next"). Missing on an older link. */
  steerable?: Record<string, boolean>;
};

export type Panel = {
  id: string;
  key: string;
  botId: string;
  chatId: string;
  title: string;
  blocks: PanelBlock[];
  hidden: boolean;
  size: "small" | "wide" | "tall";
  revision: number;
  updatedAt: number;
  routine: { cron: string; timezone: string; prompt: string; nextAt: number | null; enabled: boolean } | null;
  lastCheck?: { time: number; status: string; detail?: string };
  projectId?: string;
  /** The chat that holds the panel's refreshes (its "refresh history"), once it has refreshed. */
  refreshChatId?: string;
  /** The space it is in ("spaces-v1"). */
  spaceId?: string;
  /** The member who asked for it. Missing: the owner. */
  createdBy?: string;
  /** An app panel's saved state (`botkins.state`), and how many times it changed. */
  state?: Record<string, unknown>;
  stateRev?: number;
  /** Short notes people wrote on it. */
  notes?: PanelNote[];
  /** The last change a person made: "Maya ticked Press kit". `label` is the page's own words. */
  last?: { by: string; name: string; label?: string; at: number };
  /** Up to 3 things worth asking its bot next, in the bot's own words: plain text, at most 60 characters each. Never made up by an app. */
  asks?: string[];
  /** Unified multi-host metadata: which computer owns this panel. */
  hostId?: string;
  hostName?: string;
};
export type PanelNote = { id: string; by: string; name: string; text: string; at: number };
/**
 * A panel as a device is sent it ("spaces-v1"). A member gets it without its project, without its
 * chats unless they are in them, and without its routine's prompt unless they may change the space.
 */
export type PanelVersionEntry = {
  id: string;
  version: number;
  createdAt: number;
  title?: string;
  revision?: number;
  hasDbSnapshot: boolean;
  dbBytes?: number;
  live: boolean;
};
export type PanelVersionsResult = {
  frameId: string | null;
  liveVersion: number | null;
  hasSqlite: boolean;
  versions: PanelVersionEntry[];
};
export type PanelDbQueryResult = {
  rows: Record<string, unknown>[];
  columns: string[];
  truncated?: boolean;
};
export type PanelDbExecResult = {
  changes: number | string;
  lastInsertRowid: number | string | null;
};
export type PanelSnapshotExport = {
  name: string;
  title: string;
  html: string;
  capturedAt: number;
};
export type PanelView = Omit<Panel, "chatId" | "routine"> & {
  chatId?: string;
  routine: (Omit<NonNullable<Panel["routine"]>, "prompt"> & { prompt?: string; setBy?: string; promptBy?: string }) | null;
  sqlite?: boolean;
  liveVersion?: number;
  versionCount?: number;
  frameRev?: number;
};
/** One source host's built-in space rolled into a merged virtual space in unified mode. */
export type MergedSpaceSource = {
  hostId: string;
  hostName: string;
  /** Scoped space id on that host (raw on primary, `rh~...` on secondary). */
  spaceId: string;
  /** Raw space id on that host. */
  rawSpaceId: string;
  rev: number;
  online: boolean;
};
/** Who can open a space: only its maker, members the maker picked, all members, or anyone with the link. */
export type SpaceAccess = "private" | "members" | "team" | "link";
/** What a person may do with a space. A member's role narrows what each allows (`team.me.role`). */
export type SpaceCan = "own" | "edit" | "view";
export type SpaceNotify = "off" | "daily" | "all";
/** A space as one person is sent it in the `spaces` part ("spaces-v1"; docs/spaces.md): the spaces they can open, pinned first. */
export type SpaceSummary = import("../../../desktop/src/shared/spaceApps").AppSource & {
  id: string;
  name: string;
  /** One of the four every person has. Another person's is shown with its maker: "Maya's Today". */
  builtin?: "today" | "feed" | "ideas" | "goals";
  /** Who made it. */
  by: Person;
  mine: boolean;
  access: SpaceAccess;
  can: SpaceCan;
  /** With access "members": the people picked. */
  people?: (Person & { can: "view" | "edit" })[];
  /** With access "team" or "link": what every member may do. */
  teamCan?: "view" | "edit";
  /** The link, for its maker and the owner. Absent while links are off. */
  link?: string;
  /**
   * For its maker and the owner: "leaving" while an earlier link's copy is still being taken back
   * from the relay ("Taking the link back…"); "off" while it is shared by link and the relay is off
   * ("Links are off while the relay is off.").
   */
  linkState?: "leaving" | "off";
  /** Owner devices only. */
  projectId?: string;
  /** Panels and open cards the person is sent. */
  count: number;
  /** Of those, changed since the person last opened it (99 at most). */
  changed: number;
  pinned: boolean;
  /** Canonical cross-host pin order rank when synced across unified hosts. */
  pinRank?: number;
  notify: SpaceNotify;
  /** Other people looking at it now. */
  here: (Person & { panelId?: string })[];
  rev: number;
  updatedAt: number;
  /** Unified multi-host metadata: owning computer for single-host spaces. */
  hostId?: string;
  hostName?: string;
  /** Unified multi-host merged built-in space: the per-host spaces combined into this virtual space. */
  merged?: {
    sources: MergedSpaceSource[];
    offlineCount: number;
  };
};
/** A space's content, asked for with `spaces.read`. Read again when the `rev` in the `spaces` part passes this one. */
export type SpaceContent = {
  id: string;
  rev: number;
  /** When the person last opened it before this read. */
  seenAt: number;
  /** When they opened a panel or card on its own since (item id → time). Absent from an older computer. */
  seenItems?: Record<string, number>;
  panels: PanelView[];
  cards: BoardItem[];
  /** Unified merged built-in space metadata from `spaces.read` fan-out. */
  offlineCount?: number;
  contributingHosts?: number;
};
export type PanelStart = "checklist" | "tracker" | "chart" | "table" | "notes" | "app";
export type SpaceShareInput = { access: SpaceAccess; grants?: { id: string; can: "view" | "edit" }[]; teamCan?: "view" | "edit"; external?: boolean };
export type ProvenanceSource =
  | { type: "chat"; chatId: string; message: number; messageTime: number; botId: string; runId?: string }
  | { type: "import"; importId: string; provider: "summary" | "chatgpt" | "claude" | "gemini" | "mail" | "calendar"; file?: string; line?: number }
  | { type: "legacy"; file: "MEMORY.md" | "USER.md" | "AGENTS.md" | "IDENTITY.md" | "proactive.instructions"; line: number; botId: string }
  | { type: "derived"; from: string[] }
  | { type: "tool"; tool: string; evidenceId: string; at: number; url?: string };

export type CardProvenance = {
  rationale: string;
  evidence: ProvenanceSource[];
};

export type FeedBriefState = {
  text: string;
  updatedAt: number;
};

export type FeedBriefSaveResult = FeedBriefState & {
  changed: boolean;
  queued: boolean;
};

export type GoalLetterSummary = {
  latestBriefDate: string;
  latestBriefTitle: string;
  latestBriefPreview: string;
  latestBriefNextStep?: string;
  latestBriefRead: boolean;
  unreadBriefCount: number;
  briefCount: number;
};

export type GoalStudyState = {
  version?: number;
  goalId?: string;
  botId?: string;
  updatedAt?: number;
  standing?: string;
  category?: string;
  focus?: string;
  mastery?: string;
  mode?: string;
  nextStep?: string;
  nextReviewAt?: number | null;
  rationale?: string;
  valueContext?: string;
  lastStudiedAt?: number;
  lastLetterDate?: string | null;
  lastLetterAt?: number | null;
};

export type GoalProgressEntry = {
  id: string;
  v?: number;
  kind: string;
  text: string;
  confidence?: number;
  sensitivity?: "normal" | "sensitive";
  tags?: string[];
  source?: ProvenanceSource;
  by?: string;
  bots?: string[];
  observedAt?: number;
  createdAt: number;
  updatedAt?: number;
};

export type GoalBriefLetter = {
  date: string;
  filename: string;
  title: string;
  preview: string;
  nextStep?: string;
  bytes: number;
  updatedAt?: number;
  archived?: boolean;
  read: boolean;
  readAt?: number | null;
  content?: string;
};

export type GoalNoteFile = {
  path: string;
  bytes: number;
  updatedAt: number;
  content?: string;
};

export type GoalBinaryFile = {
  path: string;
  bytes: number;
  updatedAt: number;
};

export type GoalSubgoalSummary = {
  id: string;
  botId?: string;
  spaceId?: string;
  parentGoalId?: string;
  title: string;
  body?: string;
  status: BoardItem["status"];
  category?: string;
  progressCount: number;
  lastProgressAt: number | null;
  createdAt?: number;
  updatedAt: number;
};

export type GoalWorkspaceDetail = {
  goal: BoardItem;
  subgoals: GoalSubgoalSummary[];
  latestBrief: GoalLetterSummary | null;
  exists: boolean;
  goalId: string;
  goalMd: string;
  study: GoalStudyState | null;
  progress: { total: number; entries: GoalProgressEntry[] };
  briefs: GoalBriefLetter[];
  archivedBriefCount: number;
  unreadBriefCount: number;
  notes: { totalBytes: number; files: GoalNoteFile[] };
  files: { totalBytes: number; files: GoalBinaryFile[] };
};

export type GoalCreateInput = {
  title: string;
  body?: string;
  category?: string;
  parentGoalId?: string;
  linkedRoutineIds?: string[];
  spaceId?: string;
  botId?: string;
  links?: { url: string; title?: string }[];
  goalMd?: string;
};

export type GoalReadOptions = {
  progressLimit?: number;
  briefLimit?: number;
  includeBriefContent?: boolean;
  includeArchivedBriefs?: boolean;
  notesLimit?: number;
  includeNoteContent?: boolean;
  filesLimit?: number;
};

export type GoalProgressAddInput = {
  text: string;
  tags?: string[];
  sensitivity?: "normal" | "sensitive";
  source?: ProvenanceSource;
  botId?: string;
};

export type GoalProgressAddResult = {
  entry: GoalProgressEntry;
  progressCount: number;
  lastProgressAt: number;
};

export type GoalLeadEntry = {
  id: string;
  v?: number;
  kind: "goal-lead";
  botId?: string;
  text: string;
  title: string;
  rationale: string;
  confidence: number;
  category?: string;
  evidence?: ProvenanceSource[];
  whatWouldConfirm?: string[];
  whatWouldReject?: string[];
  gentleNextMoment?: string;
  leadState: "pending" | "offered" | "converted" | "dismissed";
  createdAt: number;
  updatedAt: number;
  offeredAt?: number;
  resolvedAt?: number;
  convertedGoalId?: string;
};

export type BoardItem = {
  id: string;
  botId: string;
  kind: "feed" | "idea" | "goal";
  title: string;
  body: string;
  links?: { url: string; title: string }[];
  category?: string;
  /** Optional space ID when the item lives in a space. */
  spaceId?: string;
  /** Optional level-1 parent goal ID (strictly 1 level deep). */
  parentGoalId?: string;
  /** Linked routine IDs working toward this goal. */
  linkedRoutineIds?: string[];
  /** Count of §4 progress entries in `<data>/goals/<id>/progress.jsonl`. */
  progressCount?: number;
  /** Epoch ms of the most recent progress entry. */
  lastProgressAt?: number;
  /** Number of level-1 subgoals under this top-level goal. */
  subgoalCount?: number;
  /** Summary of the latest Goal Briefing Letter and unread count. */
  latestBrief?: GoalLetterSummary | null;
  status: "open" | "done" | "cleared" | "retired";
  answer?: "yes" | "goal";
  read: boolean;
  rating?: "up" | "down";
  snoozedUntil?: number;
  /** Optional deadline timestamp in epoch ms. */
  deadlineAt?: number;
  /** Optional expiry timestamp in epoch ms (ideas default to 14 days). */
  expiresAt?: number;
  /** When an idea was quietly retired. */
  retiredAt?: number;
  /** Why an idea was quietly retired (expired, task_done, task_cancelled, event_passed). */
  retiredReason?: string;
  /** Linked task ID for early idea auto-retire. */
  linkedTaskId?: string;
  /** Linked calendar event timestamp in epoch ms for early idea auto-retire. */
  linkedEventAt?: number;
  /** Why this card appeared, using unified provenance sources. */
  provenance?: CardProvenance;
  /** A proactive alert's run and its actions ("proactive-team-v1"), as on a chat message. */
  proactiveRunId?: string;
  alert?: ProactiveAlert;
  createdAt: number;
  updatedAt: number;
  /** Unified multi-host metadata: which computer owns this card. */
  hostId?: string;
  hostName?: string;
};
export type TaskKind = "task" | "epic";
export type TaskStatus = "later" | "ready" | "working" | "review" | "blocked" | "done";
export type TaskPriority = "low" | "normal" | "high" | "urgent";
export type TaskReviewMode = "person" | "creator" | "auto" | "bot";
export type TaskActorKind = "bot" | "person" | "external";
export type TaskActor = { kind: TaskActorKind; id: string };
export type TaskReviewRule = "all" | "any";
export type TaskReviewDecision = {
  decision: "approved" | "changes_requested";
  note?: string;
  at: number;
  byName?: string;
};
export type TaskWorkingNote = {
  id: string;
  kind: "finding" | "decision" | "blocker" | "handoff";
  text: string;
  by: string;
  botId?: string;
  at: string;
  unattended?: boolean;
  task?: { id: string; title: string; status: string };
  project?: string;
  resolved?: { by: string; at: string; reason?: string };
};
export type TaskHistoryEntry = {
  at: number;
  by: string;
  byName?: string;
  from: TaskStatus | "archived";
  to: TaskStatus | "archived";
  note?: string;
};
export type TaskUpdateKind = "update" | "correction" | "details" | "priority" | "title" | "attachments" | "target_date" | "reviewers" | "gate" | "send_back";
export type TaskUpdateDelivery = "steered" | "queued" | "coalescing" | "next_turn";
export type TaskUpdate = {
  id: string;
  seq?: number;
  at: number;
  by: string;
  byName: string;
  byRole?: "owner" | "member" | "bot" | "system";
  roleDesc?: string;
  text: string;
  kind: TaskUpdateKind;
  delivery?: TaskUpdateDelivery;
  deliveryNote?: string;
};

export type BotTask = {
  id: string;
  kind?: TaskKind;
  title: string;
  body: string;
  botId: string | null;
  assignee?: TaskActor;
  orchestrator?: TaskActor;
  reviewers?: TaskActor[];
  reviewRule?: TaskReviewRule;
  reviewDecisions?: Record<string, TaskReviewDecision>;
  targetDate?: string;
  todoId?: string;
  priority: TaskPriority;
  status: TaskStatus | "archived";
  createdBy: string;
  createdByPerson?: string;
  proposedBy?: string;
  sharedReview?: boolean;
  createdChatId?: string;
  review?: TaskReviewMode;
  orchestratorBotId?: string;
  reviewerBotId?: string;
  orchestrationChatId?: string;
  reviewChatId?: string;
  projectId?: string;
  parentId?: string;
  dependsOn?: string[];
  attachments?: { name: string; path: string; kind?: "file" | "directory" }[];
  createdAt: number;
  updatedAt: number;
  chatId?: string;
  runId?: string;
  stoppedAt?: number;
  result?: string;
  problem?: string;
  pendingNote?: { text: string; by: string; byName?: string; from: TaskStatus | "archived"; at: number };
  history?: TaskHistoryEntry[];
  updates?: TaskUpdate[];
  seenUpdateId?: string;
  hostId?: string;
  hostName?: string;
  /** Its task pipeline ("task-pipelines-v1"), the stage it is in, every stage it entered, and an open gate. */
  pipelineId?: string;
  stageId?: string;
  stageHistory?: StageHistoryEntry[];
  gate?: TaskGate;
  /** Its worktree thread from a pipeline's Build stage, and that thread's branch. */
  threadChatId?: string;
  branch?: string;
  mergeCommit?: string;
  mergedSha?: string;
  /** The pull request Ship opened or reused for its branch (a GitHub link). */
  prUrl?: string;
  verifier?: TaskActor;
  /** Per-task override for autonomous Ship branch-rule bypass (`undefined` inherits the project's setting). */
  shipBypassRules?: boolean;
};
export type TaskInput = {
  id?: string;
  kind?: TaskKind;
  title: string;
  body?: string;
  botId?: string | null;
  assignee?: TaskActor | null;
  orchestratorBotId?: string | null;
  orchestrator?: TaskActor | null;
  reviewers?: TaskActor[];
  reviewRule?: TaskReviewRule | null;
  targetDate?: string | null;
  projectId?: string | null;
  parentId?: string | null;
  dependsOn?: string[];
  priority?: TaskPriority;
  status?: "later" | "ready";
  review?: TaskReviewMode;
  attachments?: { name: string; path: string; kind?: "file" | "directory" }[];
  pipelineId?: string | null;
  verifier?: TaskActor | null;
  /** Per-task override for Ship branch-rule bypass: `true` bypasses, `false` requires rules, `null` inherits the project setting. */
  shipBypassRules?: boolean | null;
};
export type ProjectTodo = { id: string; text: string; done: boolean; createdAt: number; doneAt?: number };
export type ProjectColor = "coral" | "amber" | "green" | "teal" | "blue" | "violet" | "pink" | "gray";
export type Project = ProjectChannel & {
  /** The bot wearing the project's Coordinator role, and its model and thinking ("project-coordinator-v1"). */
  coordinator?: CoordinatorSetting;
  /** The project's living Brief: goals, decisions and conventions ("project-coordinator-v1"). */
  brief?: ProjectBrief;
  /** The task pipeline new tasks in the project move through ("task-pipelines-v1"). */
  defaultPipelineId?: string;
  /** Opt-in: allow Ship to retry once via GitHub's merge API as a ruleset bypass actor after required checks pass. */
  shipBypassRules?: boolean;
  folders?: string[];
  mode?: ChatMode;
  id: string;
  name: string;
  description?: string;
  color?: ProjectColor;
  folder?: string;
  todos: ProjectTodo[];
  /** The artifacts attached to it, by id, newest attached first ("project-artifacts-v1"). Left out while there are none. */
  artifacts?: string[];
  lastUsed: number;
  createdAt: number;
};

export type McpAuth =
  | { type: "none" | "header" }
  | { type: "oauth"; signedIn: boolean; needsSignIn?: boolean; signingIn: boolean; expiresAt?: number; canRenew: boolean; scope?: string; issuer?: string; clientId?: string; clientSecret: boolean };
export type BackgroundSyncSetting = "allow" | "deny";
export type BackgroundSyncSettings = {
  mac?: { imessage?: BackgroundSyncSetting; mail?: BackgroundSyncSetting };
  composio?: Record<string, BackgroundSyncSetting>;
};
export type SourceRecordType = import("../../../desktop/src/shared/sourceTrust").SourceRecordType;
export type McpServer = {
  id: string;
  name: string;
  type: "stdio" | "http" | "sse";
  enabled: boolean;
  backgroundSync?: BackgroundSyncSetting;
  /** Source hints (omitted = automatic, empty = use caution). */
  recordTypes?: SourceRecordType[];
  command?: string;
  args?: string[];
  /** Names only, never values. */
  env?: string[];
  cwd?: string;
  url?: string;
  headers?: string[];
  needs?: string[];
  auth?: McpAuth;
};
export type McpServerInput = {
  bots?: InstallBots;
  id?: string;
  name: string;
  type: "stdio" | "http" | "sse";
  enabled?: boolean;
  backgroundSync?: BackgroundSyncSetting;
  recordTypes?: SourceRecordType[] | null;
  command?: string;
  args?: string[];
  /** null keeps the stored value. */
  env?: Record<string, string | null>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string | null>;
  /** Omit to keep what is stored; null turns sign-in off; {} turns it on. */
  oauth?: { clientId?: string; clientSecret?: string | null; scope?: string } | null;
};
export type SkillInfo = {
  name: string;
  description: string;
  path: string;
  /** botkins: kept and editable in the desktop app. folder: read from a linked folder. built-in: ships with it. */
  origin: "botkins" | "folder" | "built-in";
  enabled: boolean;
  editable?: boolean;
  folderId?: string;
  /** Why no bot gets this skill on the computer, as the computer says it. */
  unavailable?: string;
  /** "script": a slash command that runs a script on the computer with no model ("script-commands-v1"). */
  command?: "script";
};
export type SkillDetail = { name: string; description: string; instructions: string };
/** A script command, whole ("script-commands-v1"; the owner's alone): what /name runs on the computer. */
export type ScriptCommand = { name: string; description: string; script: string; hint?: string; options?: CommandOption[] };

/**
 * How the app on the computer looks (the phone has its own look, in `prefs.ts`). `colorTheme`,
 * `font` and `textSize` are missing on an older computer. `bubble` is "theme" or a `#rrggbb` color.
 */
export type Appearance = {
  theme: "system" | "light" | "dark";
  lightBackground: string;
  darkBackground: string;
  bubble: string;
  agentMessages?: "canvas" | "bubbles";
  agentBubble?: string;
  colorTheme?: string;
  darkColorTheme?: string | null;
  themePicked?: boolean;
  font?: string;
  fontPicked?: boolean;
  textSize?: "small" | "default" | "large" | "larger";
  /** Backdrop behind Liquid Glass surfaces, on computers that support it. */
  backdrop?: "clean" | "mesh" | "botkins" | "grid";
  thinkingStyle?: "bands" | "peek" | "crew" | "juggle" | "melt" | "coast" | "current" | "orbit";
  /** Missing on older computers means the desktop's usual default: on. */
  avatarAnimations?: boolean;
};
export type BotNotificationFilter = { mode: "all" | "only"; ids: string[] };
export type NotificationSettings = {
  replies: boolean;
  routines: boolean;
  requests: boolean;
  /** One plain reminder when something is left waiting on a person, with no model. On from the start. Missing on a computer without "proactive-team-v1". */
  reminders?: boolean;
  /** Opt-in alerts when an overnight Goal Briefing Letter arrives ("goal-workspaces-v1"). Defaults to off. */
  goalLetters?: boolean;
  quietHours: { enabled: boolean; from: string; to: string };
  bots?: BotNotificationFilter;
  mutedBots?: string[];
};
/** A model (quota) or provider (sign-out) the computer won't ask again until `until` ("model-failover-v1"). */
export type ModelHold = {
  kind: "quota" | "signed_out";
  key: string;
  provider: string;
  model?: string;
  since: number;
  resetAt?: number;
  until: number;
  strikes?: number;
  stretched?: boolean;
  reason?: string;
};

export type MessageLocation =
  | string
  | {
      label?: string;
      name?: string;
      city?: string;
      region?: string;
      country?: string;
      address?: string;
      street?: string;
      postalCode?: string;
      latitude?: number;
      longitude?: number;
    };
/** Owner home and optional work IANA time zones ("timezones-v1"). */
export type Timezones = { home?: string | null; work?: string | null };
/** Opt-in phone geofence transition event sent to host ("geofences-v1"). Never includes coordinates or radius. */
export type GeofenceEvent = { label: string; event: "enter" | "exit"; at: number };
export type GeofenceEventResult = {
  ok: boolean;
  deduped: boolean;
  event: GeofenceEvent;
  routines: string[];
  workflows: { workflowId: string; runId: string }[];
  proactive: { delivered: boolean; reason?: string; bots?: string[] };
};

export type Preferences = {
  /** Owner home and optional work IANA time zones ("timezones-v1", owner-only). */
  timezones?: Timezones;
  fastMode?: FastMode;
  model: ModelChoice;
  /** The Default routines model ("routine-models-v1"): routines without their own use it before their bot's. */
  routineModel?: ModelChoice;
  /** The Default subagents model ("subagent-models-v1"): a subagent uses it when its bot names no model, before the parent chat's. */
  subagentModel?: ModelChoice;
  /** The owner's orchestration rules for delegated work ("orchestration-rules-v1", owner-only; desktop/src/shared/orchestrationRules.ts). Missing on an older computer. */
  orchestrationRules?: OrchestrationRule[];
  /** Owner-only Default computer-use model ("computer-use-model-v1"); otherwise follows the current chat's model. */
  computerUseModel?: ModelChoice;
  /**
   * The owner's Avatar generation model ("avatar-generation-v2"): Bot Studio draws avatars on it. Unset is Automatic: a
   * faster model with Low thinking on the default model's provider and source when there is one, else the default model.
   */
  avatarModel?: ModelChoice;
  /** The Decision model ("decision-routing-v1"): routes project messages that name no bot. Off when unset. */
  decisionModel?: DecisionModel;
  decisionSensitivity?: DecisionSensitivity;
  /** Botkins Router ("model-router-v1"): off unless turned on, with its pool. */
  router?: RouterSetting;
  /** The Default compaction model ("compaction-models-v1"): compact-on-resume uses it before falling back to the chat's model. */
  compactionModel?: ModelChoice;
  /** The Default upkeep model ("upkeep-v1"): background upkeep passes use it before falling back to each bot's cheap model. */
  upkeepModel?: ModelChoice;
  /** The Backup model ("model-failover-v1"): a turn goes on with it when its model reaches a usage limit or its provider signs out. */
  backupModel?: ModelChoice;
  appearance: Appearance;
  /** Off by default: lets bots in owner chats inspect and click native apps on this computer via CUA driver. */
  computerUse?: boolean;
  /** Owner-only live computer use ("computer-use-model-v1"). Off by default; requires Computer use and a Decision model. */
  realtimeComputerUse?: boolean;
  /** Off by default: lets bots in interactive owner chats browse public web pages with the built-in isolated Chromium engine. */
  nativeBrowser?: boolean;
  /** Display mode for the built-in Chromium browser: "auto" (visible on Linux X11 Screen, headless elsewhere), "visible", or "headless". */
  nativeBrowserDisplay?: "auto" | "visible" | "headless";
  /** Keep cookies, logins, and site data in Botkins' built-in Chromium profile across restarts (default true). */
  nativeBrowserPersist?: boolean;
  /** Off by default: live iOS Simulator & Android Emulator viewer and Node Host forwarding. */
  deviceSimulators?: boolean;
  /** Off by default: opt-in bot tools (simulator_list/open/screenshot/input/close) in attended owner chats only. */
  deviceSimulatorAgentControl?: boolean;
  foldTools: boolean;
  showThinking: boolean;
  foldThinking?: boolean;
  showUpdates?: boolean;
  linkPreviews?: boolean;
  readAloud?: boolean;
  /** Whether AI providers may receive anything from that computer. Its own window decides; missing means nobody was asked. */
  aiSharing?: "allow" | "deny";
  /** Show routine-owned chats in the chat list (off by default; per person). */
  showRoutineChats?: boolean;
  onboarded?: boolean;
  /** ask: every request. read: reads are allowed. assisted: the model decides. all: nothing asks. */
  approval: "ask" | "read" | "assisted" | "all";
  clarify: string[];
  clarificationInstructions: string;
  notifications: NotificationSettings;
  access?: { allBots: boolean };
  /** The computer's app: keep running when its window is closed, and start with the computer. Missing on an older computer. */
  background?: { keepRunning: boolean; runAtStartup: boolean };
  /** The dock over that computer's other apps ("dock-v1"): the owner's, on a Mac or Windows PC. */
  dock?: DockSetting;
  /** The side menu of the computer's own window: the order of its places, hidden places, and icons only. */
  sidebar?: { order: string[]; hidden?: string[]; collapsed: boolean; picked?: boolean };
  /** Synced chat display choices across desktop and mobile ("sync-settings-v1"). */
  chatDisplay?: {
    /** The old pair, which an older device reads; Work in chat (`work`, "work-in-chat-v1") replaced it. */
    steps?: "open" | "folded" | "failed";
    thinking?: "open" | "folded" | "hidden";
    /** Settings › Chat › Work in chat ("work-in-chat-v1"). Absent when only the old pair was ever saved. */
    work?: "off" | "lines" | "full";
    updates?: boolean;
    /** Settings › Chat › Thinking ("chat-display-switches-v1"). Absent until set, migrating from `work`. */
    showThinking?: boolean;
    /** Settings › Chat › Tool calls ("chat-display-switches-v1"). Absent until set, migrating from `work`. */
    tools?: boolean;
    foldFinishedSteps?: boolean;
    completionPosition?: "latest" | "beginning";
    /** Someone chose the position; without it, "latest" was only the old default. */
    completionPicked?: boolean;
    botTap?: "main" | "latest" | "new";
    busyDelivery?: "steer" | "queue" | "interrupt";
    richCards?: boolean;
    markdown?: boolean;
    highlight?: boolean;
    wrapCode?: boolean;
    timestamps?: boolean;
    realtimeReactions?: boolean;
    /** The usage line under each reply ("usage-cost-v2"): off by default. */
    usageLine?: boolean;
    usageLineShows?: "tokens" | "cost";
  };
  /** Synced agent carousel order ("sync-settings-v1"): bot IDs or canonical `serverId::botId` refs. */
  carouselOrder?: string[];
  /** Saved views of the Usage screen, synced across devices: a name, tab, harness and range each. */
  usageViews?: import("../features/usage/view").UsageView[];
  /** Synced order of the chips over Threads ("sync-settings-v1"): "all", "unread", "running", "archived", "section:<id>". The leftmost is the view Threads opens on. */
  chatChipOrder?: string[];
  /** The person's saved task filters ("task-factory-v1"), synced with the desktop app. */
  taskFilters?: import("../features/work/factory").SavedTaskFilter[];
  teamwork?: boolean;
  /** On (the default): bots learn from the owner's corrections and their own failures. Each bot has its own switch too. Missing on an older computer. */
  selfImprovement?: boolean;
  /** The learning policy's revision ("learning-policy-v1"), -1 while held for recovery; the owner's only. Read learningPolicy() again when it moves. */
  learningRevision?: number;
  /** On (the default): background upkeep passes run on this computer. Each bot has its own switch too. Missing on an older computer. */
  upkeep?: boolean;
  /** Whether owner-scoped bank memories are shared across bots ("continuity-v1"): "off" (default), "people", or "all". */
  continuityShare?: "off" | "people" | "all";
  /** Include personal continuity context parts in owner-only prompts ("continuity-v1"): "on" (default) or "off". */
  continuityParts?: "on" | "off";
  /** Changes one self-improvement review may make, for bots without their own number (1 to 10). Missing until set or on an older computer. */
  selfImprovementMaxChanges?: number;
  /** Turns between a chat's summaries into a new title, on the Default routines model: 5 to 30, or 0 for off. Missing on an older computer. */
  autoSummarize?: number;
  /** Settings › Experimental › Proactive agent: the computer's switch. Each bot's own is the `proactive` part. Missing on a computer without "proactive-agent-v2". */
  proactive?: ProactiveSettings;
  workspacePrune?: WorkspacePruneSettings;
  providers?: Record<string, { enabled: boolean }>;
  /**
   * What runs a bot's turn around the model. "copilot": one harness (the Copilot SDK) for every plan.
   * "provider": each provider's own tool (Codex for ChatGPT, Claude Code for Claude). "botkins":
   * built into Botkins, running every model and plan with no extra program. "pi" runs
   * ChatGPT and Claude plans (harnesses() says whether it is installed). Missing on an older computer.
   */
  harness?: "copilot" | "provider" | "pi" | "botkins";
  /** Set once when a saved workspace, bot, or chat migrated off retired OMP onto the default harness. */
  ompMigrated?: boolean | null;
  /** Keep prompt cache longer: on (the default), a chat's prompt cache is kept for about an hour instead of five minutes where the provider supports it. Missing on an older computer. */
  longPromptCache?: boolean;
  codeMode?: boolean;
  cacheWarming?: boolean;
  /** Stop a tool that runs longer than this many minutes without progress (default 15, 0 = off). Missing on an older computer. */
  toolCallTimeoutMinutes?: number;
  /** Idle window in minutes before resuming a large chat compacts its prior context with the compaction model (default 60, 0 = off). Missing on an older computer. */
  compactOnResumeMinutes?: number;
  /** Context window percentage that triggers auto-compaction (25 to 95, default 50). Missing on an older computer. */
  autoCompactPercent?: number;
  /** Context window percentage kept verbatim as the compaction retention floor (5 to 50, default 20). Missing on an older computer. */
  compactKeepPercent?: number;
  /** How allowed tools load on each turn: "always" (default, all allowed tools up front) or "deferred" (on-demand tools behind tool_search). Missing on an older computer. */
  toolLoading?: "auto" | "always" | "deferred";
  /** The Botkins harness's model meter ("usage-cost-v2"): auto (frontier models), on or off. */
  modelMeter?: "auto" | "on" | "off";
  /** The harnesses this computer can run bots on. Only an app from before the harness choice went away reads it. */
  harnessOptions?: string[];
  /** The engine that runs the Botkins harness: botkins (the default) or legacy. An older computer says next or standard. Missing on an older computer. */
  harnessEngine?: import("../../../desktop/src/shared/harnessEngine").HarnessEngineValue;
  harnessPicked?: boolean;
  harnessEnginePicked?: boolean;
  harnessDefaultsVersion?: number;
  harnessMigrationNotice?: import("../../../desktop/src/shared/harnessEngine").HarnessMigrationNotice | null;
  /** Per-model price overrides, USD per 1M tokens ("usage-cost-v2"). */
  pricing?: { overrides?: Record<string, { input: number; output: number; cacheRead?: number; cacheWrite?: number }> };
  /** Tools that run in Botkins on a Mac, switched there only: iMessage and Mail. Missing on an older computer or one that isn't a Mac. */
  macTools?: { imessage?: DeviceLevel; mail?: DeviceLevel };
  /** Per-connector Background Sync ("background-sync-v1"): allow (default when omitted) or deny for Mac sources and Composio toolkits. */
  backgroundSync?: BackgroundSyncSettings;
  sourceRecordTypes?: { composio?: Record<string, SourceRecordType[]>; mac?: Partial<Record<"imessage" | "mail", SourceRecordType[]>> };
  /** Model used by headless Claude Code artifact sub-runs. */
  claudeArtifactModel?: "haiku" | "sonnet" | "opus";
};
/**
 * One limit of a provider's plan, as the provider reports it. `percentRemaining` is 0 to 100 and is
 * absent when the provider doesn't say: never a guess. `resetAt` is in milliseconds. `unlimited`
 * is an allowance the provider says has no limit (no percent, no bar). `model` is set when the limit
 * counts one model only. `used` and `limit` are the counts behind the percent, where the provider
 * gives them. `primary` marks the one limit to show where there is room for one.
 */
export type ProviderLimit = {
  id: string;
  label: string;
  percentRemaining?: number;
  percentUsed?: number;
  resetAt?: number;
  primary?: boolean;
  window?: "session" | "week" | "month";
  model?: string;
  used?: number;
  limit?: number;
  unit?: "requests" | "credits";
  unlimited?: boolean;
};
/**
 * A connected provider's plan and what is left of its limits (needs "provider-usage-v1"; the shape
 * is the desktop app's docs/PROVIDER_USAGE.md). The computer reads these from the provider with the
 * sign-in it already has; the phone only shows them. An API-key account has no plan limits.
 * `error` is one sentence when the lookup failed; `limits` may then be the last ones known, as old
 * as `updatedAt` says. `note` is one sentence when there is nothing to show and nothing went wrong.
 * `credits` is a bought balance, where the provider has one.
 */
export type ProviderResetCredit = {
  id: string;
  resetType: "codexRateLimits" | "unknown";
  status: "available" | "redeeming" | "redeemed" | "unknown";
  grantedAt?: number;
  expiresAt?: number;
  title?: string;
  description?: string;
};
export type ProviderResetCredits = {
  availableCount: number;
  credits?: ProviderResetCredit[];
};
export type ResetCreditOutcome = "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";
export type ConsumeResetCreditOptions = {
  provider: string;
  creditId?: string;
  idempotencyKey?: string;
};
export type ConsumeResetCreditResult = {
  outcome: ResetCreditOutcome;
  usage?: ProviderUsage;
};
export type ProviderUsage = {
  provider: string;
  name?: string;
  plan?: string;
  account?: "subscription" | "api-key";
  ordinaryUsageAllowed?: boolean;
  limits: ProviderLimit[];
  updatedAt?: number;
  error?: string;
  source?: string;
  note?: string;
  credits?: { label: string; amount: number; unit: string };
  resetCredits?: ProviderResetCredits;
};
/** A file the computer hands over for the phone to share or save: its text, or base64 when it is not text (a zip, a PDF). */
export type SharedFile = { name: string; text: string } | { name: string; base64: string };
/** What a wiki export would hold. `why` says how a page came in: it is the start, it is linked from it, or one step further. */
export type WikiExportPlan = { title: string; pages: { path: string; title: string; section: string; why: "start" | "linked" | "related" }[] };
export type WikiExportFormat = "zip" | "html" | "pdf";
/**
 * The folders inside one folder on the computer, by name only. `parent` is null at the top of a place.
 * `roots` lists the places when there is more than the home folder (a plugged-in disk is one);
 * `more` says the list was cut.
 */
export type FolderList = { path: string; parent: string | null; folders: { name: string; path: string }[]; more?: true; roots?: { name: string; path: string }[] };
/**
 * Something a bot made or was given ("artifacts-v1"): a file it wrote, a picture or sound it sent,
 * an upload the person gave it, an export. The computer keeps the index. `chatId`, `chatTitle` and
 * `messageIndex` are there only when it belongs to a chat; `messageIndex` (from 0) only when the
 * message is known. `size` is null for a folder.
 */
export type Artifact = {
  id: string;
  botId: string;
  chatId?: string;
  chatTitle?: string;
  /** Where it is on the computer. Shown, never used to read it: reading goes by `id`. */
  path: string;
  name: string;
  kind: "file" | "folder" | "image" | "video" | "audio";
  mime: string;
  size: number | null;
  /** Current file version, independent of the message time. Absent on older hosts. */
  version?: string;
  time: number;
  source: "tool" | "media" | "upload" | "export" | "claude";
  url?: string;
  messageIndex?: number;
  /** How many versions of an HTML page the computer keeps ("page-preview-v1"). */
  pageVersions?: number;
};
/** A page of artifacts, newest first. `nextCursor` asks for the page after it; null at the end. */
export type ArtifactPage = { items: Artifact[]; nextCursor: string | null };
/** A piece of a file, as base64. `nextOffset` is where the next piece starts; null at the end. A folder has no data. */
export type ArtifactChunk = { artifact: Artifact; data: string; encoding: "base64"; offset: number; nextOffset: number | null; markdownReadOnly?: boolean };

/**
 * A chat's workspace files, read-only ("workspace-files-v1"; docs/link-contract.md, "A chat's workspace
 * files"): a browser that opens at the chat's working folder and can go up to the top of the disk.
 * Every path is whole. A file is read with `artifacts.read` by its path.
 */
export type FilePlace = { path: string; name: string; kind: "working" | "project" | "home" | "disk" };
export type FilePlaces = { start: string; places: FilePlace[] };
/** An entry of a folder. Hidden: its name starts with a dot. Ignored: the folder's git repository ignores it. */
export type FileEntry = { name: string; path: string; kind: "file" | "folder"; size: number | null; mtime: number; hidden?: true; ignored?: true; link?: true };
/** A folder's entries, folders first, at most 2,000; `omitted` counts the rest. `parent` is null at the top of a disk. */
export type FileListing = { path: string; name: string; parent: string | null; repo: boolean; entries: FileEntry[]; omitted: number };
export type FileMatch = { name: string; path: string; kind: "file" | "folder" };
/** Best first. `more`: more matched than were sent. `partial`: the search stopped early. */
export type FileFind = { path: string; query: string; items: FileMatch[]; more: boolean; partial: boolean };
/** `cacheHitRate`: read from cache ÷ (uncached input + read + written), null when no run counts it. Both cache fields are absent from an older computer. */
/** How the turns of a usage row went. Absent from an older computer. */
export type UsagePerformance = { medianMs: number | null; firstTokenMs: number | null; firstTokenSamples?: number; toolsPerTurn: number | null; finished: number; failed: number; stopped: number; interrupted: number };
export type UsageTotals = { turns: number; input: number; output: number; cacheRead: number; cacheWrite?: number; cost: number; aiCredits?: number; priced: number; cacheHitRate?: number | null; performance?: UsagePerformance } & Partial<Pick<import("../features/usage/view").Totals, "apiCost" | "apiPriced" | "billing" | "fastTurns" | "fastApiCost" | "longContext" | "longContextCost" | "cacheSaved" | "unpriced">>;
export type UsageReport = {
  days: number;
  totals: UsageTotals;
  byDay: (UsageTotals & { date: string; harnessTokens?: Record<string, number>; avgFirstTokenMs?: number | null; ttftSamples?: number; ttftSumMs?: number })[];
  byModel: (UsageTotals & { model: string; provider?: string })[];
  byBot: (UsageTotals & { botId: string; name: string })[];
  /** Turns by the harness they ran in (`harness` is its id, "unknown" when a turn didn't record it). An older computer leaves it out. */
  byHarness?: (UsageTotals & { harness: string; label: string })[];
  /** Turns by what started them (chats, routines, tasks, workflows, panels). An older computer leaves it out. */
  bySource?: (UsageTotals & { source: string; label: string })[];
  /** Turns and tokens by the hour of the day they started, 0 to 23. An older computer leaves it out. */
  byHour?: { hour: number; turns: number; tokens: number }[];
  /** Every harness with turns in the range, whatever the filter, for the picker. An older computer leaves it out. */
  harnesses?: { id: string; label: string }[];
  /** Every bot with turns in the range, whatever the filter, for the picker. An older computer leaves it out. */
  bots?: { id: string; name: string }[];
  /** The harness the report was narrowed to, when one was. */
  harness?: string;
  /** The custom range the report covers, and whether its chart is by hour or by day. */
  range?: { from: number; to: number };
  bucket?: "hour" | "day";
} & Pick<import("../features/usage/view").Report, "group" | "byGroup" | "topChats" | "tips" | "botId" | "chatId" | "billing" | "decisions" | "context" | "byChatContext">;
/** What a usage report or its export is narrowed to, and its grouping ("usage-cost-v2": more than a harness). */
export type UsageFilter = { harness?: string; botId?: string; chatId?: string; billing?: import("../features/usage/view").BillingKind; group?: import("../features/usage/view").UsageGroup; /** A custom range ("usage-range-v1"): ms since 1970. */ range?: { from: number; to: number } };
/** One turn of the ledger ("usage-cost-v2", desktop/usage.mjs turnRow). `apiCost` null is unpriced. */
export type UsageTurn = { runId: string; chatId: string; title?: string; botId?: string; time: number; model: string; harness: string; billing: import("../features/usage/view").BillingKind; input: number; output: number; cacheRead: number; cacheWrite: number; cacheHitRate: number | null; requests: number | null; apiCost: number | null; cost: number | null; aiCredits?: number; speed?: "fast" | "ultrafast"; cacheSaved?: number; durationMs: number | null };
/** One chat's usage ("usage-cost-v2"): the /cost data. */
export type ChatUsage = { chatId: string; title: string; botId: string; botName: string; totals: UsageTotals; latest: UsageTurn | null; turns: UsageTurn[] };
/** The Usage screen's export ("usage-export-v1"): this view or the full report, as CSV, PNG or HTML, portrait or landscape. */
export type UsageExportRequest = { days: number; harness?: string; botId?: string; range?: { from: number; to: number }; tab: "overview" | "context" | "harnesses" | "models" | "bots" | "activity" | "limits"; scope: "view" | "full"; format: "csv" | "png" | "html"; orientation?: "portrait" | "landscape"; dark?: boolean };

/**
 * `capabilities` names what this computer's link can do beyond the basics: "credentials-v1",
 * "card-dismiss-v1" (every card that waits for an answer can be closed with `chat.a2uiAction`),
 * "computer-use-model-v1" (owner-only computer-use model and live toggle on the selected computer),
 * "avatar-generation-v2" (owner-only Avatar generation model, `setModel("avatar")`, and refining a finished preview; with "generated-avatars-v1"),
 * "wallet-profile-v1" (the owner's contact details and addresses, independent of Stripe Link),
 * "shop-wallet-v1" (owner-only native shop checkout: per-shop spending permissions and orders, in minor units),
 * "pr-panel-v1" (owner-only pull request details and per-file patches),
 * "pr-panel-v2" (the same details with mergeability, labels, reviewers, totals, check links and a timeline),
 * "direct-uploads-v1" (large staged files on direct paths with offset acknowledgements),
 * "screen-v1", "prs-v1", "uploads-v1", "relay-v1" (the computer keeps a relay open, so a phone away
 * from its network can reach it), "push-v1" (notifications and Live Activities), "device-v1" (tools
 * that run on a phone), "phone-alarms-v1" (Botkins alarms on a connected owner phone),
 * "voice-v1" (speech through the computer's providers, and live voice),
 * "frames-v1" (custom views: the page of an html block, for the phone to draw),
 * "provider-usage-v1" (each provider's plan and what is left of its limits),
 * "app-update-v1" (the app's: which Botkins the computer runs, checking for a newer release and
 * starting its install from a phone, and whether a host installs them by itself),
 * "devices-v1" (the list of paired devices, and renaming and removing one), "device-person-v1" (the
 * name of the person each device belongs to, and "link.devices.setPerson"),
 * "side-pane-v1" (a bot can open a pane beside a chat: a custom view, a table, a website, the screen),
 * "adoptMcpSignIn", and what the computer's app supports itself: "looks-v2" (eyes and custom colors),
 * "botkin-heads-v2" and "botkin-heads-v3" (the 23- and 30-character catalogs in Bot Studio),
 * "routine-delivery-v1" (where a routine's result lands, and whether it notifies), "models-v2"
 * (context window and other model details), "models-refresh-v1" (manual model list refresh via
 * `models({ refresh, provider })`), "provider-cli-update-v1" (CLI version check and wait-for-idle
 * update via `updateProviderCli`), "files-v1" (a file out or in without a dialog on the
 * computer: a template, the usage table, a wiki export), "folders-v1" (the folder browser, and
 * choosing a folder from it), the link's own "maintenance-v1" (clear the cache, and the
 * computer's own test notification), and "screen-grant-v1" (a headless host: a phone may set what
 * phones may do with its screen), and the app's "artifacts-v1" (what a bot made or was given: a
 * list, a file in pieces, a small picture of it, and the paths written in a chat), and the app's
 * "secure-input-v1" (a bot asks for a password, a code or another secret in a request of kind
 * "secure": the value goes to the computer only, and the bot gets a handle, never the value).
 * "bot-voice-v1" (the app's: a bot may have a voice of its own, `Bot.voice`, set with `updateBot`;
 * `link.voice.speak` takes a `botId` and `link.voice.live` applies the bot's live voice).
 * "provider-signin-v1" (the app's: a model provider signed in from a phone with no browser on the
 * computer, by its own page and code, its own questions, or a pasted token; and a provider's
 * command-line tool installed from a phone).
 * "spaces-v1" (pages of panels, private or shared: the `spaces` part, `spaces.*` and `link.spaces.*`;
 * the contract is docs/spaces.md).
 * "team-people-v1" (the people in a chat: `ChatSummary.invited`, `link.team.inviteToChat` and
 * `removeFromChat`, `team.people`; a chat's alerts go to its people only; and each member's own
 * view of bots and chats, kept by the computer for them).
 * "member-rename-v1" (the owner renames a member: `link.team.renameMember`).
 * "device-enrollment-v1" (the owner lets a member enroll their own computers).
 * "mac-background-opt-in-v1" (allow unattended Mail and Messages reads only on the Mac, stop them from the owner phone).
 * "desktop-enrollment-management-v1" (review and revoke your own desktop enrollments from your phone).
 * "host-rename-v1" (the owner renames the computer itself for every device: `link.host.rename`).
 * "project-folders-v1" (ordered folders and chat folder choice), "project-mode-v1" (saved project mode),
 * "project-clone-v1" (clone from GitHub on the computer),
 * "project-jobs-v1" (a project's jobs: a prompt per bot, each in its own chat and git worktree; `ChatSummary.job` and eight calls),
 * "project-artifacts-v1" (artifacts attached to a project: `Project.artifacts` and three calls).
 * "page-preview-v1" (an HTML page at full size: its saved versions, its card's picture and the screens it is shown on; ../desktop/src/shared/pagePreview.ts).
 * "workspace-files-v1" (a read-only file browser beside a chat, the owner's: it starts at the chat's working folder and reaches the top of the disk; `files.places`, `files.list`, `files.find`; contents through `artifacts.read`).
 * "topic-channel-v1" (persistent topic chats with a Lead: `createTopicChannel`, `updateTopicChannel`, `ChatSummary.topicChannel`).
 * "project-chat-v1" (a project's own chat: `projectChat`, `ChatSummary.projectChat` and `lastAgent`, and `send`'s `agent`: the agent, and its model, per message).
 * "project-coordinator-v1" (a project's Coordinator and Brief: `Project.coordinator` and `brief`, `ChatSummary.thread`, `Message.projectCard`, and five calls).
 * "model-router-v1" (Botkins Router: a virtual model `{ provider: "botkins-router", model: "router", reasoningEffort: lite|balanced|ultra }` for chats, bots and defaults; `Settings.router`, `Message.router`, `routerStatus` and `setRouter`),
 * "decision-routing-v1" (a Decision model routes un-addressed project-chat messages: `Settings.decisionModel`, `CoordinatorSetting.routing`, `Message.routed`, `setModel("decision")`, `decisionModels` and `testProjectRouting`).
 * "sync-push-v1" (sealed sync updates on an open relay request),
 * "sync-stream-v1" (sealed follow updates on one streamed direct HTTP response with x-botkins-stream: frames-v1),
 * "stream-appends-v1" (boolean indicators and cursor-based text), "text-chunks-v1" (word chunks), and
 * "text-watch-v1" (restrict text to the conversations that display replies).
 * "text-versions-v1" (omit unchanged version entries alongside text appends).
 * "widget-wakes-v1" (skip custom widget content pushes when none is installed).
 * "widget-icons-v1" (optional named Phosphor icon on chat.saveWidget; omit to preserve it).
 * "run-summary-deltas-v1" (incremental visible run summaries with runSummaries: "delta").
 * "chat-summary-deltas-v1" (only the changed chat rows with chatSummaries: "delta", rows without `context`,
 * and a watched chat's context window alone in "context:<chatId>").
 * "run-step-deltas-v1" (incremental working-run steps for a client that requests light steps and runSteps: "delta").
 * "step-details-v1" (steps without their long input and output for a client that asks; `link.step` reads one).
 * "turn-timeline-v1" (a turn in the order it happened: text before a step, a steer or a request
 * as interim messages, answers to requests as messages, a time on every reply, each helper's own
 * steps marked, and how a turn ended; docs/turn-timeline.md).
 * "plugins-v1" (the app's: plugins from GitHub's catalogs, other marketplaces or a folder on the
 * computer, each adding skills, tools, hooks, agents and commands to the person's bots; the part
 * `plugins` and the calls `plugins.*`; docs/plugins.md).
 * "agent-templates-v1" (the app's: agent templates from the plugin marketplaces, to start a bot
 * from: `agents.browse` and `agents.template`; docs/agent-templates.md).
 * "skill-upload-v1" accepts Markdown and zip files.
 * "script-commands-v1" (the owner's: a skill that is a slash command running a script on the computer with no model;
 * `skills.saveScript` and `skills.readScript`; the computer adds enabled ones to the "/" menu (`catalog`), source "Script").
 * "market-refresh-v1" (the app's: `plugins.refresh` reads every marketplace again now, so new
 * plugins and agent templates show without waiting for the hour; docs/plugins.md).
 * "people-avatars-v1" (each person may have a picture, `Person.avatar`, and sets their own with
 * `setMyAvatar`).
 */
export type Meta = {
  app: string;
  version: string;
  platform: string;
  name: string;
  serverId: string;
  protocol: number;
  capabilities: string[];
  /**
   * Who this device is. For an owner device, `admin` says whether Admin mode is on: with it off the
   * device is sent what the owner is part of, not every member's chats, spaces and bots.
   */
  you?: { kind: "owner"; admin?: boolean; avatar?: string } | { kind: "member"; memberId: string; name: string; avatar?: string };
};

/** Everything the phone keeps in step with the desktop, by part name. */
export type ProactiveWatch = "runs" | "tasks" | "requests" | "context";
/** The computer's switch for the Proactive agent. Off pauses every bot's agent without forgetting its settings. */
export type ProactiveSettings = { enabled: boolean };
export type WorkspacePruneMode = "trim" | "delete";
export type WorkspacePruneSettings = { auto: boolean; keepDays: number; mode: WorkspacePruneMode };
export type WorkspaceStats = {
  bytes: number;
  runsBytes: number;
  runCount: number;
  chatCount: number;
  trimmedRuns: number;
  oldestRunAt: number | null;
  newestRunAt: number | null;
  archiveDir: string | null;
};
export type WorkspacePruneOptions = {
  keepDays?: number;
  keepRuns?: number;
  mode?: WorkspacePruneMode;
  dryRun?: boolean;
};
export type WorkspacePruneResult = {
  mode: WorkspacePruneMode;
  keepDays: number;
  keepRuns: number;
  dryRun: boolean;
  beforeBytes: number;
  afterBytes: number;
  savedBytes: number;
  trimmedCount: number;
  deletedCount: number;
  affectedCount: number;
  archivePath: string | null;
};
/** One person a bot looks out for ("proactive-team-v1"): `on` is their own check, `notify: false` delivers their alerts with no notification. */
export type ProactivePerson = { on: boolean; notify: boolean };
/**
 * What a bot's Proactive agent is set to. Everything but `people` is shared by everyone the bot looks out for. With
 * "proactive-team-v1": `setUp` says its setup steps were finished (until then it never wakes), and `people` holds each
 * person's own entry, by "owner" or a member's id.
 */
export type ProactiveBotSettings = { enabled: boolean; pausedBy?: "owner"; setUp?: boolean; every: number; sweepHours: number; maxPerDay: number; deliver: "chat" | "feed"; watch: ProactiveWatch[]; instructions: string; people?: Record<string, ProactivePerson>; /** When it may check, in the computer's Proactive time zone ("proactive-active-hours-v1"). Missing is off. */ activeHours?: ProactiveActiveHours };
/** A change to a bot's agent: only what it names. In `people` an entry changes what it names, and null takes that person out. */
export type ProactivePatch = Partial<Omit<ProactiveBotSettings, "people" | "pausedBy">> & { people?: Record<string, Partial<ProactivePerson> | null> };
/**
 * One bot's agent as this phone is sent it. The owner is sent everyone in `people` and their own activity (`log`, `pings`…).
 * A member is sent the shared settings, only their own entry in `people`, and their own activity: never another person's.
 * Every field may be missing, and a computer may add more. `person` and `taken` are from a computer without
 * "proactive-team-v1", where a bot's agent worked for one person.
 */
export type ProactiveBot = Partial<ProactiveBotSettings> & {
  enabled: boolean;
  alertPolicy?: "agent";
  person?: string;
  mine?: boolean;
  taken?: boolean;
  /** The agent's routine's chat (Check now is `runRoutine` on it). */
  chatId?: string;
  lastSweepAt?: number;
  pings?: number;
  day?: string;
  log?: ProactiveLog[];
  nextReviewAt?: number;
  /** This person's next check and the zone `pings` counts in ("proactive-active-hours-v1"). */
  checkStatus?: ProactiveCheckStatus;
  learning?: { rated: number; preferred: string[]; retired: string[];
    evaluation?: { trained: number; tested: number; baseline: number; previous: number; challenger: number; promoted: boolean };
  };
};
export type ProactivePart = { chatMode?: "main" | "new"; enabled: boolean; bots: Record<string, ProactiveBot | undefined> };
export type ProactiveLog = import("../../../desktop/src/shared/proactiveLog").ProactiveLog;
export type ProactiveActiveHours = import("../../../desktop/src/shared/proactiveHours").ProactiveActiveHours;
export type ProactiveCheckStatus = import("../../../desktop/src/shared/proactiveHours").ProactiveCheckStatus;
export type ProactiveTraceSource = { tool: string; evidenceId: string; url?: string };
export type ProactiveTraceVerification = {
  status?: string;
  evidenceId?: string;
  pending?: boolean;
  rechecked?: boolean;
};
export type ProactiveTraceCandidate = {
  id: string;
  title?: string;
  body?: string;
  detailCode?: string;
  status: "selected" | "held" | "silenced" | "deduped" | "outranked" | "rejected";
  method?: string;
  refs?: string[];
  score?: number;
  verification?: ProactiveTraceVerification;
  filter?: string;
  reason?: string;
};
export type ProactiveTraceFilter = {
  name: string;
  result: "pass" | "hold" | "drop" | "defer";
  count?: number;
  stage?: string;
  reason?: string;
};
export type ProactiveTrace = {
  v: 1;
  id: string;
  kind: "trace";
  text: string;
  confidence: number;
  sensitivity: string;
  source: { type: "tool"; url?: string };
  by: string;
  bots: string[];
  createdAt: string;
  observedAt: string;
  updatedAt: string;
  runId: string;
  person: string;
  wakeReason: "signal" | "signals" | "sweep" | "check" | "brief" | "context" | "review" | "scheduled" | "manual" | "retry" | "geofence";
  sources: ProactiveTraceSource[];
  candidates: ProactiveTraceCandidate[];
  filters: ProactiveTraceFilter[];
  outcome: "alerted" | "silent" | "silenced" | "held" | "deferred" | "failed";
  delivery?: { to?: "chat" | "feed"; chatId?: string; itemId?: string };
};
export type ProactiveTraceQuery = {
  runId?: string;
  itemId?: string;
  cardId?: string;
  chatId?: string;
  query?: string;
  topic?: string;
  date?: string;
  outcome?: string;
  since?: string | number;
  until?: string | number;
  limit?: number;
};
export type ChannelKind = "slack" | "telegram" | "discord" | "imessage";
export type ChannelDmPolicy = "pairing" | "allowlist" | "open" | "off";
export type ChannelGroupMode = "mention" | "all";
export type ChannelToolProfile = "restricted" | "standard";
export type ChannelStatusState =
  | "connected"
  | "reconnecting"
  | "auth_error"
  | "disabled"
  | "paused"
  | "waiting_permission"
  | "disconnected";

export type ChannelPairing = {
  code: string;
  connectionId?: string;
  connectionLabel?: string;
  label?: string;
  kind?: ChannelKind;
  senderId: string;
  display?: string;
  conversationId: string;
  createdAt: number;
  expiresAt: number;
};

export type ChannelAllowlistEntry = {
  senderId: string;
  display?: string;
  addedAt?: number;
  source?: string;
};

/** An account the owner writes from on a connection; `id` is the service's fixed ID, once a username matched one. */
export type ChannelOwnerAccount = {
  account: string;
  id?: string;
};

export type ChannelLimits = {
  senderPerMinute: number;
  connectionPerMinute: number;
  maxInboundLength: number;
  maxAttachmentBytes: number;
  allowedAttachmentTypes: string[];
  dailyTurnCap: number;
};

export type ChannelPolicy = {
  dm: ChannelDmPolicy;
  allowlist: ChannelAllowlistEntry[];
  /** The owner's own accounts: their messages follow the owner's approval setting. */
  ownerAccounts?: ChannelOwnerAccount[];
  groups: {
    enabled: boolean;
    mode: ChannelGroupMode;
    channels: string[];
  };
  toolProfile: ChannelToolProfile;
  ignoreBots?: boolean;
  notifyPhone?: boolean;
  /** Send the bot's lines before tool calls as their own messages. Off by default on every channel. */
  interimMessages?: boolean;
  limits: ChannelLimits;
};

export type ChannelPolicyPatch = Partial<Omit<ChannelPolicy, "groups" | "limits">> & {
  groups?: Partial<ChannelPolicy["groups"]>;
  limits?: Partial<ChannelLimits>;
};

export type ChannelRemoteBot = {
  id: string;
  name: string;
  role?: string;
};

export type ChannelRemoteBotHost = {
  hostId: string;
  hostName: string;
  online: boolean;
  route?: string | null;
  error?: string | null;
  bots: ChannelRemoteBot[];
};

export type ChannelBindOptions = {
  botHostId?: string | null;
  botName?: string | null;
  botHostName?: string | null;
};

export type ChannelConnection = {
  id: string;
  kind: ChannelKind;
  label: string;
  transport: string;
  enabled: boolean;
  paused?: boolean;
  botId: string;
  botHostId?: string;
  botName?: string;
  botHostName?: string;
  hostId?: string;
  hostName?: string;
  nodeHostId?: string;
  webhookRouteId?: string;
  configuredSecrets?: string[];
  policy?: Partial<ChannelPolicy>;
  pendingPairings?: ChannelPairing[];
  dailyUsage?: { date: string; turns: number };
  status?: {
    state: ChannelStatusState;
    detail?: string;
    backoffMs?: number;
    nextRetryAt?: number;
    connectedAt?: number;
    lastEventAt?: number;
    updatedAt?: number;
  };
  createdAt?: number;
  updatedAt?: number;
};

export type ChannelInput = {
  kind?: ChannelKind;
  label?: string;
  transport?: string;
  botId?: string | null;
  botHostId?: string | null;
  botName?: string | null;
  botHostName?: string | null;
  nodeHostId?: string | null;
  enabled?: boolean;
  policy?: ChannelPolicyPatch;
  secrets?: Record<string, string>;
};

/** One approved conversation a routine or a workflow Notification step may notify ("channel-notify-v1"). */
export type ChannelNotifyTarget = { connectionId: string; conversationId: string; threadId?: string };
/** A conversation a connection serves: an allowlisted DM or a listed group channel. */
export type ChannelNotifyDestination = ChannelNotifyTarget & { kind: ChannelKind | string; label: string; type: "dm" | "group"; display: string; paused: boolean; hostId?: string };

export type ChannelAuditEntry = {
  time: number;
  connectionId: string;
  kind: ChannelKind | string;
  senderId?: string;
  conversationId?: string;
  threadId?: string;
  decision: string;
  reason?: string;
  turnId?: string;
  replyParts?: number;
};

export type WorkflowTriggerKind = "task" | "schedule" | "manual" | "routine" | "chat" | "webhook" | "github" | "channel" | "geofence";

export type WorkflowGithubSignIn = {
  status: "idle" | "starting" | "waiting" | "done" | "failed";
  code: string | null;
  url: string | null;
  error: string | null;
  login: string | null;
};

export type WorkflowGithubRepoAccess = {
  fullName: string;
  writable?: boolean;
  events?: boolean;
  isPrivate?: boolean;
};

export type WorkflowGithubLabelOption = {
  name: string;
  color: string;
  description?: string;
};

export type WorkflowGithubAssigneeOption = {
  login: string;
  type?: string;
};

export type WorkflowGithubCatalog = {
  repos: string[];
  labels: WorkflowGithubLabelOption[];
  assignees: WorkflowGithubAssigneeOption[];
};

export type WorkflowGithubDelivery = {
  workflowId: string;
  nodeId: string;
  deliveryId: string;
  event: string;
  repository: string | null;
  number: number | null;
  pullRequest: boolean | null;
  title: string | null;
  url?: string | null;
  receivedAt: string;
  outcome: "waiting" | "started" | "skipped";
  reason: "filter" | "self" | "chain" | "offline" | "refused" | null;
  reasonDetail?: string | null;
  runId: string | null;
  waitsForRunId?: string | null;
  replayable?: boolean;
};

export type GithubAgentRepoPermission = {
  fullName: string;
  pull: boolean;
  push: boolean;
  admin: boolean;
};

export type GithubAgentInstallation = {
  installationId: number;
  accountLogin: string;
  accountType: string;
  installerLogin: string;
  repositorySelection: "all" | "selected";
  repos: string[];
  repoPermissions?: GithubAgentRepoPermission[];
  suspended: boolean;
  updatedAt: number;
  boundAt?: number;
  manageUrl?: string;
};

export type GithubAgentRepoConfig = {
  fullName: string;
  installationId: number | null;
  accountLogin: string;
  canWrite?: boolean;
  answerMentions: boolean;
  defaultBotId: string | null;
  allowlist: string[];
};

export type GithubAgentStatus = {
  appSlug: string;
  mentionHandle: string;
  relayConnected: boolean;
  eventsOn: boolean;
  /** True only when an installation is suspended or GitHub ended a binding ("revoked"). Bindings don't expire by age. */
  hasExpiredBindings?: boolean;
  /** Bindings GitHub ended (uninstall, suspension, member removal), until the installation is bound again. */
  revoked?: GithubAgentRevoked[];
  relayUserTokenFallback?: boolean;
  installations: GithubAgentInstallation[];
  repos: GithubAgentRepoConfig[];
  lastDelivery: {
    deliveryId: string;
    event: string;
    action: string | null;
    repository: string;
    receivedAt: string;
  } | null;
  manageAppUrl: string;
};

export type GithubAgentRevoked = {
  installationId: number;
  accountLogin: string;
  reason: "removed" | "suspended";
  repos: string[];
  at: number;
};

export type GithubAgentInstallUrl = {
  url: string;
  expiresAt: number;
  appSlug: string;
};

export type WorkflowGithubStatus = {
  installed: boolean;
  authenticated: boolean;
  login: string | null;
  scopes: string[];
  repos: string[];
  repoAccess?: WorkflowGithubRepoAccess[];
  webhookEventsEnabled?: boolean;
  installUrl: string;
  signIn: WorkflowGithubSignIn;
};
export type WorkflowNode = {
  id: string;
  kind: "trigger" | "agent" | "model" | "condition" | "approval" | "output";
  triggerKind?: WorkflowTriggerKind;
  label: string;
  position: { x: number; y: number };
  config: Record<string, any>;
};
export type WorkflowEdge = { id: string; from: string; to: string; branch?: string };
export type Workflow = {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number | null;
  /** Set when GitHub ended the binding this workflow's GitHub trigger rides on. */
  githubRevoked?: { installationId: number; accountLogin: string; reason: "removed" | "suspended" };
  /** Scoped to a project, and a task pipeline of stages ("task-pipelines-v1"). */
  projectId?: string;
  mode?: "graph" | "pipeline";
  stages?: PipelineStage[];
};
export type WorkflowGithubUncertainInfo = {
  nodeId?: string;
  stepLabel?: string;
  action: string;
  repository: string;
  number?: number | null;
  pullRequest?: boolean | null;
  url?: string | null;
};
export type WorkflowCredentialAttachment = {
  id: string;
  name: string;
  source: string;
  kind?: string;
  /** Hosts or https:// prefixes this step may send the credential to. Absent: anywhere the prompt names. */
  destinations?: string[];
};
export type WorkflowCredentialChoice = {
  id: string;
  name: string;
  source: CredentialSource | string;
  kind?: string;
  username?: string;
  website?: string;
  reference?: string;
  directPm?: boolean;
};
export type WorkflowCredentialChoicesResponse = {
  items: WorkflowCredentialChoice[];
  managers: PasswordManagerStatus[];
  locked?: boolean;
  vaultSupported?: boolean;
};
export type WorkflowCredentialUseAudit = {
  id?: string;
  at: number;
  credentialId: string;
  credentialName: string;
  operation: string;
  operationLabel?: string;
  destination?: string;
  outcome: string;
  grantLevel?: string;
  reason?: string;
};
export type WorkflowStepRun = {
  nodeId: string;
  kind: WorkflowNode["kind"];
  label: string;
  status: "pending" | "running" | "waiting_approval" | "completed" | "failed" | "skipped" | "cancelled";
  startedAt?: number | null;
  finishedAt?: number | null;
  summary?: string;
  outputs?: Record<string, unknown>;
  error?: string;
  errorCode?: string | null;
  githubUncertain?: WorkflowGithubUncertainInfo | null;
  credentialUses?: WorkflowCredentialUseAudit[];
  branch?: string | null;
};
export type WorkflowRun = {
  hostId?: string;
  hostName?: string;
  id: string;
  workflowId: string;
  workflowName: string;
  status: "running" | "waiting_approval" | "completed" | "failed" | "cancelled";
  triggerNodeId?: string | null;
  triggerKind?: string | null;
  manual?: boolean;
  replay?: boolean;
  startedAt: number;
  finishedAt?: number | null;
  error?: string | null;
  errorCode?: string | null;
  githubUncertain?: WorkflowGithubUncertainInfo | null;
  context?: Record<string, unknown>;
  steps: Record<string, WorkflowStepRun>;
  pendingApproval?: { nodeId: string; label: string; message: string; requestedAt?: number; noteField?: string | null } | null;
};

/**
 * A subagent or teammate worker that runs now or ended lately ("child-work-v1"): one row in Activity,
 * and a child of its parent chat in Threads. `chatId` is the chat that started it. Stop it with
 * `stopHelper(chatId, id)` while `stoppable`; open it with `childWorkDetail(chatId, id)`. The shape
 * is written once, in desktop/src/shared/childWork.ts.
 */
export type ChildWork = ChildWorkRow;
export type ChildWorkStep = ChildWorkStepView;
/** One worker in full, for its Open view. A step's tool text comes from `stepDetail` with the row's `runId`. */
export type ChildWorkDetail = ChildWorkDetailView;

export type Parts = {
  meta: Meta;
  settings: Preferences;
  bots: Bot[];
  sections: Section[];
  /** The person's own sections for their chats, in their order ("chat-sections-v1"). */
  chatSections?: ChatSection[];
  chats: ChatSummary[];
  live: Live;
  runs: RunSummary[];
  /** Subagents and teammate workers that run now or ended lately ("child-work-v1"). A computer without the list sends none. */
  childWork?: ChildWork[];
  panels: Panel[];
  homeWidgets?: HomeWidget[];
  /** Owner devices, "spaces-v1": every panel that has a project, in whichever space it is. A project's "Spaces and panels" is drawn from it. */
  projectPanels?: PanelView[];
  board: BoardItem[];
  /** The owner's private Goals > Following up rows ("continuous-improvement-v1"). Absent while off or for a member. */
  improvement?: FollowingPart;
  /** The spaces this person can open ("spaces-v1"). An app that has it ignores `panels` and `board`. */
  spaces?: SpaceSummary[];
  tasks: BotTask[];
  /** Event-based workflows and recent runs ("workflows-v1"). */
  workflows?: Workflow[];
  workflowRuns?: WorkflowRun[];
  /** External messaging Channel Hooks ("channels-v1", owner only). */
  channels?: ChannelConnection[];
  /** The Proactive agent: the computer's switch and each bot's agent ("proactive-agent-v2"). A member is sent only their own. */
  proactive?: ProactivePart;
  projects: Project[];
  mcp: McpServer[];
  skills: { folders: { id: string; path: string }[]; plugins: { id: string; path: string }[]; disabled: string[] };
  templates: BotTemplate[];
  /** Each number goes up when what it names changes. `artifacts` (what bots made, "artifacts-v1") is missing on a computer without that index. */
  revs: { wiki: number; providers: number; artifacts?: number; feedBrief?: number; /** Goes up with each hook saved or run ("hooks-v1"), the owner's only. */ hooks?: number; };
  /** The credentials saved or linked on the computer (never their values). */
  credentials?: Credential[];
  /** Choices made on the computer about what phones may do. */
  host?: HostPart;
  /** What the computer keeps for each paired phone, by the phone's device id (`push-v1`, `device-v1`). */
  phones?: Record<string, PhoneRecord>;
  /** What bots are asking phones for right now (`device-v1`). A phone answers the ones addressed to it. */
  asks?: DeviceAsk[];
  /** Speech settings, shared by the computer and every phone (`voice-v1`). Never a key. */
  voice?: VoiceSettings;
  /** The plugins installed on the computer (`plugins-v1`). A secret field says only whether it is set. */
  plugins?: InstalledPlugin[];
  /** The full team for an owner device, or this member's team identity. Needs "teams-v1". */
  team: TeamPart;
};

// ---------------------------------------------------------------------------------------------
// Plugins (capability "plugins-v1"; the contract is docs/plugins.md). A plugin adds skills, tools
// (MCP servers), hooks, agents and commands to the person's bots. The computer reads the catalogs;
// a phone never fetches them itself, and never receives a secret field's value.

/** A catalog of plugins: one of GitHub's two (`builtIn`), or one the person added. */
export type PluginMarketplace = {
  /** Its name from marketplace.json, e.g. "awesome-copilot". */
  id: string;
  /** Shown: "GitHub", "Copilot plugins", or the catalog's own name. */
  name: string;
  /** "github/awesome-copilot", a URL, or "Folder on your computer". */
  source: string;
  /** GitHub's two; can't be removed. */
  builtIn: boolean;
  count?: number;
  updatedAt?: number;
  /** A sentence when it couldn't be read. */
  error?: string;
};

/**
 * An agent template in a marketplace ("agent-templates-v1", docs/agent-templates.md). `id` is
 * opaque (`name@marketplace`): never read anything out of it. `name` is the bot's name and the title.
 */
export type InstalledPiPackage = { name: string; version: string; enabled: boolean };

export type MarketAgent = {
  id: string;
  name: string;
  role: string;
  /** Shown as the description. */
  summary: string;
  /** The look the bot starts with. */
  look?: BotkinLook;
  /** One of writing, research, productivity, work, dev, learning, health, finance, home, media, life, other. */
  category?: string;
  /** The category's words, such as "Productivity". */
  categoryName?: string;
  marketplace: string;
  /** Such as "Botkins". */
  marketplaceName: string;
  /** A marketplace that comes with Botkins. */
  builtIn: boolean;
  version?: string;
  author?: string;
  keywords?: string[];
  /** Botkins' own templates: the named deliverable, how it is useful on day one, what it asks before, and a suggested pairing. */
  deliverable?: string;
  dayOne?: string;
  approval?: string;
  group?: "everyday" | "builder";
  pairing?: { kind: "routine" | "proactive"; cadence?: string; note: string };
  /** Catalog ids of apps that help it (mcpCatalog). */
  apps?: string[];
  /** A Home starter: shown before every other template. */
  starter?: boolean;
};
/** A category's chip: how many templates the other filters leave in it. */
export type MarketAgentCategory = { id: string; name: string; count: number };
/** A template with what Create a bot is filled in with. */
export type MarketAgentTemplate = MarketAgent & { instructions: string; bundle?: AgentTemplateBundle };

/** A plugin in a catalog. `id` is opaque: never read anything out of it; show `name` and `marketplace`. */
export type PluginListing = {
  id: string;
  name: string;
  /** PluginMarketplace.id, or "folder". */
  marketplace: string;
  description?: string;
  version?: string;
  author?: string;
  /** https only. */
  homepage?: string;
  /** https only. */
  repository?: string;
  license?: string;
  keywords?: string[];
  installed?: true;
};

export type PluginHookEvent =
  | "sessionStart"
  | "userPromptSubmitted"
  | "preToolUse"
  | "postToolUse"
  | "postToolUseFailure"
  | "agentStop"
  | "subagentStart"
  | "subagentStop"
  | "sessionEnd"
  | "errorOccurred"
  | "preCompact"
  | "notification"
  | "permissionRequest";

/** A name and its value as the plugin wrote it. Never a secret: a secret comes from a setting, and the text then has `${NAME}`. */
export type PluginValue = { name: string; value: string };
/** A name the plugin asked for that the computer does not set, with the computer's sentence for why. */
export type PluginNotSet = { name: string; why: string };

/**
 * A tool (MCP server) of a plugin. `kind` is what the computer does with it: "local" starts
 * `command` with `args`, in `cwd` (a path that is not a full path is a folder in the plugin's own
 * copy; without one, the plugin's own folder), with the environment in `env`. "remote" connects to
 * `url` (`type` "sse" is a stream) and sends `headers`. A computer from before "plugin-starts-v1"
 * sends only `name`, `kind`, `command` or `url`, `oauth` and `serverId`.
 */
export type PluginTool = {
  name: string;
  kind: "local" | "remote";
  command?: string;
  args?: string[];
  env?: PluginValue[];
  envNotSet?: PluginNotSet[];
  cwd?: string;
  type?: "http" | "sse";
  url?: string;
  headers?: PluginValue[];
  oauth?: true;
  /** The client id the plugin names for the sign-in. */
  oauthClientId?: string;
  /** An installed plugin's tool with OAuth: the tool server to sign in with "signInMcpServer". */
  serverId?: string;
};

/** A hook: the whole command (up to 4,000 characters), its environment and how long it may run. */
export type PluginHook = { event: PluginHookEvent | (string & {}); command: string; env?: PluginValue[]; envNotSet?: PluginNotSet[]; timeoutSec?: number };

/** What a plugin adds, and with "plugin-starts-v1" everything it starts on the computer, whole. */
export type PluginContents = {
  skills: string[];
  agents: string[];
  commands: string[];
  mcpServers: PluginTool[];
  hooks: PluginHook[];
  lspServers?: string[];
  /** Hooks and tools the plugin has that the computer does not run, the first 40 with the reason. There only when `count` is more than zero. */
  notRun?: { count: number; items: { what: "hook" | "tool"; name: string; why: string }[] };
  /** The plugin's files that are not a skill, an agent or a command. `config`: a file tools read by themselves. A folder of dependencies is one row whose `path` ends with "/". */
  otherFiles?: { count: number; bytes: number; files: { path: string; bytes: number; config?: true; files?: number }[] };
};

/** Where a setting's value goes: an environment name of a tool or a hook (`hook` is its event), or a header at an address. */
export type PluginSentTo = { tool: string; env: string } | { tool: string; header: string; url: string } | { hook: string; env: string };

/** One of a plugin's settings: a `userConfig` entry, or a `${NAME}` in its tool and hook files. */
export type PluginField = {
  /** The placeholder or userConfig name, e.g. "HINDSIGHT_API_KEY". */
  key: string;
  /** userConfig's title, or the key made readable: "Hindsight API key". */
  label: string;
  description?: string;
  secret: boolean;
  /** userConfig's `required`; a placeholder is required. */
  required: boolean;
  /** Never for a secret. */
  default?: string;
  /** Each place that gets the value ("plugin-starts-v1"). */
  sentTo?: PluginSentTo[];
};

/** A plugin read before install: what it adds, its settings, and what it runs, in sentences. */
export type PluginPreview = PluginListing & {
  contents: PluginContents;
  config: PluginField[];
  postInstallMessage?: string;
  /** Sentences: "Runs a command on your computer at each prompt." */
  warnings?: string[];
  /** What was read, as an opaque tag. Install and update send it back; the computer refuses when the plugin changed since. */
  revision?: string;
  /**
   * The mark to trust ("plugin-starts-v1"): this description was made by the computer's one reading,
   * so every command it starts is in it, whole. Decide about one description from this mark. A
   * description without it asks first, always.
   */
  starts?: 1;
};

/** A plugin installed on the computer, as the part `plugins` holds it. */
export type InstalledPlugin = PluginListing & {
  installed: true;
  /** On at all. */
  enabled: boolean;
  /** Which bots use it. */
  bots: "all" | string[];
  contents: PluginContents;
  /** `value` only for a field that is not secret. */
  config: (PluginField & { set: boolean; value?: string })[];
  status: "ready" | "needs-config" | "needs-sign-in" | "error";
  /** A sentence for needs-sign-in and error. A computer up to 0.17.2 also gave one for a plugin it switched off itself (`enabled: false`); a newer one switches nothing off and puts its reason first in `warnings`. */
  detail?: string;
  /** "Hooks run only for bots on the Copilot SDK." */
  limits?: string;
  updateAvailable?: true;
  /** A folder plugin's path on the computer, to show. */
  folder?: string;
  installedAt: number;
  /** The installed copy's revision: sent with a switch-on and a choice of bots, as the person saw it. */
  revision?: string;
  /** See `PluginPreview.starts`. Not there when the installed copy could not be read or is not the reviewed files. */
  starts?: 1;
  /** An update is the repair (the copy is not the reviewed files, or could not be read): offer Update also when the source did not change. */
  repair?: "update";
  /** What it runs, in the computer's sentences. */
  warnings?: string[];
};

/** A plugin setting's value as a phone sends it: text, a saved credential the computer fills in, or null to clear it. */
export type PluginConfigValue = string | CredentialRef | null;

// ---------------------------------------------------------------------------------------------
// Notifications (capability "push-v1"). The computer sends them through the relay's push route;
// what a notification says is sealed for the phone, so the relay and Apple carry no message text.

/** What a phone wants to be told about. `previews` off shows "New message" with no text. */
/** `updates`: a newer Botkins for the computer is out ("app-update-v1"). A computer from before leaves it out; it counts as on. */
/** `spaces`: notes and changes in the person's spaces ("space-alerts-v1"). A computer from before leaves it out; it counts as on. */
export type PushPrefs = {
  replies: boolean;
  requests: boolean;
  routines: boolean;
  previews: boolean;
  activities: boolean;
  updates?: boolean;
  spaces?: boolean;
  goalLetters?: boolean;
  bots?: BotNotificationFilter;
  mutedBots?: string[];
};
/**
 * The computer's own Botkins and its updates ("app-update-v1"; docs/link-contract.md). `message` is
 * the computer's sentence (why it can't install, what failed), shown as it comes. `auto` is there
 * only on a host that can install by itself. `last` is how the last install ended, kept across the
 * restart it causes, a rollback too.
 */
export type AppUpdate = {
  status: "idle" | "checking" | "current" | "available" | "downloading" | "restarting" | "error";
  current: string;
  latest?: string;
  canInstall: boolean;
  installer?: string;
  message?: string;
  auto?: boolean;
  last?: { at: string; from: string; to: string; ok: boolean; message?: string };
  /** The "Preview builds" switch. Left out by a computer that can't take one, or from before them. */
  preview?: boolean;
  /** Why no preview is offered, said quietly. */
  previewNote?: string;
  /** `latest` is a preview: published, and not the latest release yet. Left out by a computer whose previews have a name of their own. */
  latestIsPreview?: boolean;
  /** The installed version is a preview. */
  currentIsPreview?: boolean;
  /** Where on the computer the last copy of the data is, made before a preview or before the release that changed the host. */
  backup?: string;
  /** The copy of the data made once after the release that changed the host. Left out when there is nothing to say of it. */
  dataCopy?: { state: "saving" | "failed"; message?: string };
  /** The earlier release that can be gone back to, and what to know before it. */
  back?: { version: string; canInstall: boolean; message?: string; warning?: string };
};
/** Where Apple delivers for this phone. `start` is the token that can start a Live Activity (iOS 17.2 or later). */
/**
 * `cards: "all"`: one Live Activity for all Botkins, sent only to a computer that names
 * "activity-all-v1". `cards: "bots"`: one per Botkin, for a computer that names only
 * "activity-bots-v1" (docs/live-cards.md).
 */
export type PushTarget = { token: string; env: "production" | "sandbox"; start?: string; cards?: "bots" | "all"; customWidget?: boolean };
/** A paired phone as the computer knows it. Tokens stay on the computer and are not in here. */
/**
 * A device paired with the computer (`devices-v1`, "link.devices.list"): a phone, or another
 * computer's Botkins app that uses this one. `connected` is true while it was heard from in the last
 * minute and a half. `current` marks the device that asked. Never a key or a notification address.
 * `name` describes the device ("iPhone 17 Pro"); `person` is who it belongs to ("Jordan"), given when
 * it paired or set by the owner ("device-person-v1"). A device paired before has none.
 */
export type PairedDevice = {
  id: string;
  name: string;
  person?: string;
  platform: string;
  kind: "phone" | "desktop" | "gadget";
  /** A gadget's board and firmware, as it said them, the bot it talks with ("gadgets-v1"), and its settings and Wi-Fi ("gadget-settings-v1"). */
  gadget?: GadgetInfo;
  createdAt: number;
  lastSeenAt: number;
  connected: boolean;
  canNotify?: boolean;
  current?: boolean;
};
/** The caller's own desktops. A pairing or enrollment alone says nothing about active sharing. */
export type DesktopEnrollment = {
  id: string;
  name: string;
  platform: string;
  connected: boolean;
  lastSeenAt?: number;
  enrolled: boolean;
  /** Bot IDs allowed to ask this Mac to add an event. Missing means unavailable. */
  calendarBots?: string[];
};
/**
 * A single-use pairing code opened from a trusted owner device ("device-pairing-v1",
 * "link.devices.pairStart"): its code, expiry, `botkins://pair?...` link, and network hints.
 */
export type RemotePairing = {
  code: string;
  expiresAt: number;
  url: string;
  name: string;
  port: number;
  addresses: { address: string; label?: string }[];
  relay: boolean;
};
/**
 * What a gadget is handed once a trusted device named it by its key ("gadgets-v1",
 * "link.gadgets.add"): who the computer is and where to find it. With its own secret key that is
 * a gadget's whole `Pairing`.
 */
export type GadgetIntroduction = { deviceId: string; serverId: string; serverKey: string; name: string; hosts: string[] };
/** A gadget's settings ("gadget-settings-v1"). The computer keeps them; the gadget applies them. */
export type GadgetSettings = {
  /** 0 to 100. */
  volume: number;
  mic: "low" | "normal" | "high";
  /** The microphone is off. */
  mute: boolean;
  /** 5 to 100. */
  brightness: number;
  /** Seconds idle before the screen dims, and before it goes dark. 0 is never. */
  dimAfter: number;
  offAfter: number;
};
/** A gadget as the device list shows it. */
export type GadgetInfo = {
  board?: string;
  firmware?: string;
  botId?: string;
  settings?: GadgetSettings;
  /** The network in use, the saved networks' names and the signal in dBm, as the gadget last said. Never a password. */
  wifi?: { network?: string; saved: string[]; signal?: number };
  /** Wi-Fi changes the gadget hasn't taken yet. */
  wifiWaiting?: ({ add: string } | { forget: string })[];
  /** A restart was asked for and hasn't happened yet. */
  restarting?: true;
};
/** A Wi-Fi change for a gadget: a network with its password, or one to forget. */
export type GadgetWifiChange = { add: { ssid: string; password: string } } | { forget: string };
/** The part a gadget follows in place of the app's parts (gadget/docs/contract.md). */
export type GadgetPart = {
  name: string;
  bot: { id: string; name: string; look?: BotkinLook } | null;
  bots: { id: string; name: string }[];
  chat: { id: string; title: string } | null;
  phase: "idle" | "working" | "writing" | "request";
  doing?: string;
  request?: { id: string; kind: AgentRequest["kind"]; title: string; preview?: string; choices?: string[]; remember?: true; freeform?: true };
  queued?: number;
  /** The newest reply, as plain words. `parts` is how many pieces "link.gadget.speak" reads it in. */
  reply?: { id: string; text: string; parts: number };
  voice: { hear: boolean; speak: boolean; live?: LiveProvider };
  /** While working: how many steps the turn has taken. */
  steps?: number;
  settings: GadgetSettings;
  /** Names the bot's Botkin: a new one means the faces ("link.gadget.face") are new. Absent on a computer without the design kit. */
  face?: { look: string };
  /** Wi-Fi changes for the gadget to take and then report done ("link.gadget.set" `wifiDone`). */
  wifi?: { changes: ({ id: string } & ({ add: { ssid: string; password: string } } | { forget: string }))[] };
  /** A restart the owner asked for: the gadget says `restarting` with this id, then restarts. */
  restart?: string;
};
export type PhoneRecord = {
  name: string;
  /** What the device is. Missing on an older computer, where every paired device is a phone. */
  kind?: "phone" | "desktop" | "gadget";
  platform?: string;
  /** The computer keeps this phone's presence key: it paired directly, with a build that has one ("screen-grant-v1"). */
  presence?: true;
  /** Notifications are set up for this phone. */
  push?: PushPrefs;
  /** What bots may use on this phone, by source. */
  sources?: DeviceSources;
};
/** What a Live Activity shows for a chat's running turn. */
/** What a chat's Live Activity shows. `startedAt` and `finishedAt` are in seconds; `finishedAt` is there once the turn is over. */
export type ActivityState = { phase: "thinking" | "working" | "waiting" | "needs-you" | "done" | "failed"; label: string; steps: number; startedAt: number; finishedAt?: number };

// ---------------------------------------------------------------------------------------------
// Device access (capability "device-v1"): tools a bot can call that run on a paired phone.

export type DeviceSource = "alarms" | "calendar" | "reminders" | "homekit" | "contacts" | "health" | "location" | "photos" | "music" | "mail" | "messages";
/** off: bots can't use it. read: look only. interact: look, and add or change. */
export type DeviceLevel = "off" | "read" | "interact";
export type DeviceSources = Partial<Record<DeviceSource, DeviceLevel>>;
/** One call of a phone tool, waiting for the phone named in `deviceId` to answer it. */
export type DeviceAsk = { homeCheck?: string; agenda?: { at: number; scope: string }; id: string; deviceId: string; tool: string; args: Record<string, unknown>; at: number; botId?: string; chatId?: string; attended?: boolean };
/** A phone's answer: `result` is what the bot gets (it must be JSON, and small); `error` is one plain sentence. */
export type DeviceAnswer = { ok: true; result: unknown; homeCheck?: string } | { ok: false; error: string };

// ---------------------------------------------------------------------------------------------
// Voice (capability "voice-v1"). Keys stay on the computer. See link-host/VOICE.md.

export type SttProvider = "device" | "openai" | "azure" | "elevenlabs" | "custom" | "local";
export type TtsProvider = "device" | "openai" | "azure" | "elevenlabs" | "gemini" | "custom" | "local";
export type LiveProvider = "codex" | "openai" | "azure" | "gemini" | "elevenlabs";
/**
 * A voice of a bot's own ("bot-voice-v1"), saved with the bot by the computer's app. Every field is
 * optional: one that is absent means the same as the shared VoiceSettings. No key is ever in it.
 * `updateBot(id, { voice })` sets it and `voice: null` clears it; the computer drops what isn't one
 * of its providers, and `speed` is 0.5 to 2.
 */
export type BotVoice = {
  tts?: { provider?: TtsProvider; model?: string; voice?: string; speed?: number };
  live?: { provider?: LiveProvider; model?: string; voice?: string };
  /** The working sound in voice mode ("voice-working-sound-v1"), over the shared level. */
  working?: WorkingLevel;
};
export type WorkingLevel = "off" | "subtle" | "normal";
export type VoiceKeyProvider = "openai" | "azure" | "elevenlabs" | "gemini" | "custom";
export type LocalVoiceModel = {
  id: string;
  name: string;
  kind: "stt" | "tts";
  installed: boolean;
  sizeMB?: number;
  voices?: { id: string; name: string; language?: string }[];
  /** With "local-voice-models-v1": what Settings › Voice › Local models shows. */
  detail?: string;
  license?: string;
  licenseUrl?: string;
  attribution?: string;
  languages?: string[];
  sizeBytes?: number;
  /** The computer can run it (its engine is bundled for that OS and CPU). */
  supported?: boolean;
  preview?: boolean;
  minPhoneRamMB?: number;
  /** A download that is running or failed; it moves with each new `voice` part. */
  job?: { id: string; state: "downloading" | "failed" | "done" | "canceled"; received: number; total: number; error?: string };
};
export type VoiceSettings = {
  /** "device" is the phone's or the computer's own speech, and the default. */
  stt: { provider: SttProvider; model?: string; language?: string };
  /** `auto` reads replies aloud. `speed` runs from 0.5 to 2. */
  tts: { provider: TtsProvider; model?: string; voice?: string; speed?: number; auto?: boolean };
  /** null until the person picks one. */
  live: { provider: LiveProvider | null; model?: string; voice?: string };
  /** The working sound in voice mode ("voice-working-sound-v1"): a soft chime, then a quiet tick, while the bot works. A computer without it sends none: Normal. */
  working?: { level: WorkingLevel };
  providers: {
    openai: { baseUrl: string; hasKey: boolean };
    azure: { kind: "openai" | "speech"; endpoint?: string; region?: string; sttDeployment?: string; ttsDeployment?: string; apiVersion?: string; hasKey: boolean };
    elevenlabs: { hasKey: boolean; agentId?: string };
    gemini: { hasKey: boolean };
    /** The person's own OpenAI-compatible server, such as one that runs local models. */
    custom: { baseUrl?: string; hasKey: boolean };
    /** Models the computer's app runs itself. */
    local: { available: boolean; models: LocalVoiceModel[] };
    codex: { available: boolean; signedIn: boolean };
  };
};
export type VoicePatch = { stt?: Partial<VoiceSettings["stt"]>; tts?: Partial<VoiceSettings["tts"]>; live?: Partial<VoiceSettings["live"]>; working?: { level?: WorkingLevel | null }; providers?: { openai?: { baseUrl?: string }; azure?: Partial<Omit<VoiceSettings["providers"]["azure"], "hasKey">>; elevenlabs?: { agentId?: string }; custom?: { baseUrl?: string } } };
export type VoiceOptions = { models: { id: string; name: string }[]; voices: { id: string; name: string; language?: string; preview?: string }[] };
/**
 * What a phone tells the computer about itself for a live call. `place` is at most 120 characters;
 * coordinates come as a pair, rounded to two decimals. Never logged.
 */
export type LiveContext = { location?: { place?: string; latitude?: number; longitude?: number } };
/** A tool the live voice may call. The phone runs it and sends the result back itself. */
export type LiveTool = { name: string; description: string; parameters: Record<string, unknown> };
/**
 * A live voice session the computer set up. "webrtc": the answer to the phone's offer (the computer
 * dealt with the provider, so no secret reaches the phone). The others are a socket to open with a
 * short-lived token in its address or beside it, and the first message to send on it.
 */
export type LiveSession =
  | { id: string; kind: "webrtc"; sdp: string }
  | { id: string; kind: "openai-ws"; url: string; token: string; expiresAt: number; session: Record<string, unknown> }
  | { id: string; kind: "gemini-ws"; url: string; expiresAt: number; setup: Record<string, unknown>; input: { sampleRate: number }; output: { sampleRate: number } }
  | { id: string; kind: "elevenlabs-ws"; url: string; init: Record<string, unknown>; input: { sampleRate: number }; output: { sampleRate: number } };

export type BotToolSetting = "always" | "deferred" | "off";

export type HostToolFamilyPolicy = {
  family: string;
  setting: BotToolSetting;
  source: "host" | "default";
  auto: boolean;
  reason: string | null;
  defaultSetting: BotToolSetting;
};

export type BotToolEntry = {
  name: string;
  family: string;
  shortDescription: string;
  setting: BotToolSetting;
  defaultSetting: BotToolSetting;
  source: "tool" | "family" | "host" | "default";
  auto?: boolean;
  autoReason?: string | null;
  usageCount: number;
  lastUsed: number | null;
};

export type BotToolFamilySummary = {
  id: string;
  label: string;
  setting: BotToolSetting | null;
  hostSetting?: BotToolSetting | null;
  hostAuto?: boolean;
  hostAutoReason?: string | null;
  autoEnabledByLink?: boolean;
  counts: {
    total: number;
    always: number;
    deferred: number;
    off: number;
  };
  tools: BotToolEntry[];
};

export type BotToolsSummary = {
  botId: string;
  families: BotToolFamilySummary[];
  counts: {
    total: number;
    always: number;
    deferred: number;
    off: number;
  };
};

export type MarketRecipeCompatibility = {
  compatible: boolean;
  hostSupported: boolean;
  clientSupported: boolean;
  minCatalogVersion: number;
  hostCatalogVersion: number;
  clientCatalogVersion: number;
  reason: string;
};

export type MarketRecipeSummary = {
  id: string;
  publisher: string;
  slug: string;
  version: string;
  versions: string[];
  title: string;
  description: string;
  author: { id: string; name: string };
  license: string;
  tags: string[];
  minCatalogVersion: number;
  publishedAt: string;
  sha256: string;
  bytes: number;
  installed: boolean;
  installedVersion: string | null;
  installedSha256: string | null;
  identicalInstalled: boolean;
  updateAvailable: boolean;
  delisted: boolean;
  compatible: boolean;
  updateRequired: boolean;
  compatibility: MarketRecipeCompatibility;
};

export type MarketRecipeListResult = {
  origin: string;
  revision: string;
  publishedAt: string;
  hostCatalogVersion: number;
  clientCatalogVersion: number;
  error?: string;
  recipes: MarketRecipeSummary[];
};

export type MarketRecipePreview = {
  reviewToken: string | null;
  expiresAt: number | null;
  hostId: string;
  actor: string;
  id: string;
  version: string;
  title: string;
  description: string;
  author: { id: string; name: string };
  license: string;
  tags: string[];
  minCatalogVersion: number;
  sha256: string;
  bytes: number;
  recipe: Record<string, unknown>;
  sampleData: Record<string, unknown>;
  surface: A2uiSurface | null;
  updateRequired: boolean;
  compatibility: MarketRecipeCompatibility;
  fallbackText: string;
  installed: boolean;
  installedVersion: string | null;
  installedSha256: string | null;
  identicalInstalled: boolean;
  updateAvailable: boolean;
  delisted: boolean;
};

export type MarketRecipeInstallResult = {
  status: "installed" | "updated" | "unchanged";
  unchanged: boolean;
  id: string;
  version: string;
  sha256: string;
  bytes: number;
  path: string;
};

export type MarketRecipeUninstallResult = {
  id: string;
  removed: boolean;
};

/** Usage and diagnostics on a computer (desktop/telemetry.mjs). `locked` names what keeps it off for good. */
export type TelemetryStatus = { enabled: boolean; chosen: boolean; locked: "DO_NOT_TRACK" | "BOTKINS_TELEMETRY" | "config" | null; objectId: string; deviceId: string; source: "desktop" | "host"; trial?: boolean };

/** The desktop's calls a phone may make (link-host/methods.mjs), with their arguments and answers. */
export type Calls = import("../../../desktop/src/shared/guests").GuestCalls & {
  setPreferences(patch: Partial<Omit<Preferences, "model" | "computerUseModel" | "avatarModel" | "appearance" | "sidebar" | "providers" | "proactive" | "workspacePrune" | "dock">> & { appearance?: Partial<Appearance>; dock?: Partial<DockSetting>; sidebar?: Partial<NonNullable<Preferences["sidebar"]>>; proactive?: Partial<ProactiveSettings>; workspacePrune?: Partial<WorkspacePruneSettings> }): void;
  appInfo(): { version: string; electron: string; chrome: string; platform: string };
  // ---- Usage and diagnostics ("telemetry-v1"; the owner's devices only).
  hostResources(): import("../../../desktop/src/shared/hostResources").HostResources;
  telemetryStatus(): TelemetryStatus;
  /** `by: "phone"` may turn it off, and back on only if a phone turned it off. A computer locked off stays off. */
  setTelemetry(on: boolean, options?: { by?: "phone" }): TelemetryStatus;
  // ---- The computer's own updates ("app-update-v1"; the owner's devices only). None takes a version or an address.
  appUpdateStatus(): AppUpdate;
  checkAppUpdate(): AppUpdate;
  /** Installs `latest` and restarts the computer's Botkins: the link drops and comes back. `last` says how it ended. */
  installAppUpdate(): AppUpdate;
  /** Installing by itself, on a host that can (`auto` present). Refused elsewhere. */
  setAppUpdateAuto(on: boolean): AppUpdate;
  /** Preview builds, on or off; on checks right away. Refused where `preview` is absent. */
  setAppUpdatePreview(on: boolean): AppUpdate;
  /** Installs `back.version` over a newer version. The data is opened as it is. */
  goBackAppUpdate(): AppUpdate;
  /** The person doesn't need the copy that `dataCopy` says couldn't be saved: it isn't mentioned nor tried again. */
  dismissAppUpdateCopy(): AppUpdate;
  addBot(bot: BotInput): string;
  updateBot(id: string, patch: Partial<Pick<Bot, "role" | "instructions" | "name" | "clarificationInstructions" | "summary" | "avatar">> & { voice?: BotVoice | null; bubbleColor?: string | null }): void;
  setBotFlags(id: string, flags: Partial<Pick<Bot, "pinned" | "hidden" | "sectionId" | "teamwork">>): void;
  makePrimary(id: string): void;
  reorderBots(ids: string[]): void;
  deleteBot(id: string): void;
  duplicateBot(id: string): string;
  setBotAccess(botId: string, grant: BotAccessGrant): void;
  setBotIntegrations(botId: string, off: { skillsOff?: string[]; mcpOff?: string[] }): void;
  botTools(botId: string): BotToolsSummary;
  setBotToolPolicy(botId: string, target: string, setting: BotToolSetting | "default" | null, options?: { scope?: "family" | "tool" }): BotToolsSummary;
  hostToolPolicy(family: string): HostToolFamilyPolicy;
  setHostToolPolicy(family: string, setting: BotToolSetting | "default" | null): HostToolFamilyPolicy;
  /**
   * Changes what a bot's Proactive agent is set to (only what `patch` names), or with null forgets it. Needs "proactive-agent-v2";
   * `setUp` and `people` need "proactive-team-v1". The computer checks who calls: the owner changes anything and adds or takes out
   * anyone whose role sees the bot; a member changes only their own entry in `people`, and adds themselves or changes what the
   * people share only when their role manages the bot (never look-around, the tasks watch or the bot's switch to off). A member's
   * null takes only that member out.
   */
  setBotProactive(botId: string, patch: ProactivePatch | null): void;
  /**
   * "take" and "alternative" start a normal turn with the chosen offer. "later" snoozes the topic for a day.
   */
  proactiveAct(botId: string, runId: string, action: ProactiveAction): { chatId?: string; until?: number };
  /** Sets per-connector Background Sync ("background-sync-v1", owner only). */
  setBackgroundSync(kind: "mcp" | "mac" | "composio", target: string, setting: BackgroundSyncSetting): void;
  /** Sets or resets per-connection source guidance (owner only). */
  setSourceRecordTypes(kind: "mcp" | "mac" | "composio", target: string, recordTypes: SourceRecordType[] | null): void;
  /** Queries proactive run traces for a bot ("proactive-traces-v1", owner only). */
  proactiveTraces(botId: string, query?: ProactiveTraceQuery): ProactiveTrace[];
  /** Looks up one proactive run trace by runId or trace id ("proactive-traces-v1", owner only). */
  proactiveTrace(botId: string, runId: string): ProactiveTrace | null;
  botMemory(botId: string): string;
  setBotMemory(botId: string, text: string): void;
  /** Tiered memory history, search, explain, forget, undo, and owner-only permanent erase ("continuity-v1"). */
  botMemoryHistory(botId: string, options?: MemoryHistoryOptions): MemoryHistoryView;
  botMemorySearch(botId: string, options?: MemorySearchOptions): MemorySearchView;
  botMemoryExplain(botId: string, options?: MemoryExplainOptions): MemoryExplainView;
  botMemoryForget(botId: string, entryId: string): MemoryForgetResult;
  botMemoryUndoForget(botId: string, entryId: string): MemoryUndoForgetResult;
  botMemoryErase(botId: string, target: string | { id?: string; text?: string }): MemoryEraseResult;
  setBotContinuityShare(botId: string, share: "on" | "off" | "default" | null): { botId: string; continuityShare: "on" | "off" | null };
  /** Memory import with owner review ("memory-import-v1"). */
  botMemoryImportConnectors(botId: string): MemoryImportConnectorsStatus;
  botMemoryImportUploadChunk(botId: string, chunk: MemoryImportUploadChunk): MemoryImportUploadChunkResult;
  botMemoryImportParse(botId: string, input: MemoryImportParseInput): MemoryImportParseResult | MemoryImportPendingResult;
  botMemoryImportStatus(botId: string, operationId: string): MemoryImportStatusResult;
  botMemoryImportConfirm(botId: string, importId: string, acceptedIds: string[]): MemoryImportConfirmResult;
  botMemoryImportCancel(botId: string, targetId: string): { ok: true };
  /** Owner relationships graph (people/ and groups/, "people-graph-v1"). */
  peopleList(options?: PeopleListOptions): PeopleListView;
  peopleRead(kind: PeopleEntityKind, slug: string): PersonPage;
  peopleSearch(options?: PeopleSearchOptions): PeopleSearchView;
  peopleSave(input: PeopleSaveInput): PeopleSaveResult;
  peopleMerge(input: { kind?: PeopleEntityKind; sourceSlug: string; targetSlug: string }): { ok: true; kind: PeopleEntityKind; mergedFrom: string; targetSlug: string };
  peopleForgetFact(entryId: string): { ok: true; forgottenIds: string[]; affectedBots: string[] };
  peopleDelete(kind: PeopleEntityKind, slug: string): { ok: true; kind: PeopleEntityKind; slug: string; deletedFacts: number };
  peopleErase(target: string | { id: string } | { kind: PeopleEntityKind; slug: string }): MemoryEraseResult;
  peopleExplain(options?: MemoryExplainOptions): MemoryExplainView;
  /** A bot's profile files, the owner's alone. Needs "bot-profile-files-v1". */
  botProfile(botId: string): BotProfileFiles;
  /**
   * Saves one profile file over the text it had when it was read (`previous`). When it changed since, the computer
   * refuses with a sentence that says to reload. Needs "bot-profile-files-v1".
   */
  setBotProfile(botId: string, file: BotProfileFileName, previous: string, text: string): { file: BotProfileFileName; text: string };
  personalities(botId: string | null): PersonalityLibrary;
  setPersonality(botId: string | null, action: PersonalityAction): PersonalityLibrary;
  "market.personalityList"(botId: string | null): { items: MarketPersonality[]; errors: string[] };
  "market.personalityPreview"(botId: string | null, id: string): MarketPersonality & { text: string; token: string; current: string };
  /** Standalone hooks ("hooks-v1"). The owner's alone. */
  "hooks.list"(): { hooks: Hook[]; events: HookEvent[] };
  "hooks.create"(input: HookInput): Hook;
  "hooks.update"(id: string, patch: Partial<HookInput>): Hook;
  "hooks.setEnabled"(id: string, enabled: boolean): Hook;
  "hooks.remove"(id: string): { removed: string };
  "hooks.test"(id: string): HookTestResult;
  "hooks.runs"(id: string, limit?: number): { runs: HookRun[] };
  /** A Marketplace hook's review and install ("hooks-market-v1"). The install never runs it. */
  /**
   * The Marketplace catalog ("marketplace-v2-v1"). The phone reads only its hooks ("hooks-market-v1");
   * an older computer lists none.
   */
  "market.catalog"(): { hooks?: MarketHookListing[]; errors?: { marketplace: string; error: string }[] };
  "market.hookPreview"(id: string): MarketHookPreview;
  "market.hookInstall"(token: string, options?: { bots?: "all" | string[]; enabled?: boolean }): Hook;
  /** A bot's compiled voice context digest, the owner's alone. Needs "bot-voice-context-v1". */
  botVoiceContext(botId: string): BotVoiceContext;
  /** Rebuilds a bot's compiled voice context digest now. Owner-only; needs "bot-voice-context-v1". */
  rebuildBotVoiceContext(botId: string): BotVoiceContext & { rebuilt?: boolean };
  /** What a bot learned, and its switch. Needs "self-improvement-v1". */
  botLearning(botId: string): BotLearning;
  setBotLearning(botId: string, patch: LearningPatch): BotLearning;
  /** The computer's learning consent, updates switch and per-agent opt-outs. Needs "learning-policy-v1". */
  learningPolicy(): LearningPolicyView;
  setLearningPolicy(change: LearningPolicyChange): LearningPolicyResult;
  /** Background upkeep runs, undo, and stop. Needs "upkeep-v1". */
  upkeepRuns(botId?: string, limit?: number): UpkeepRunsView;
  upkeepUndo(promoteId: string): UpkeepUndoResult;
  upkeepStop(botId?: string): UpkeepStopResult;
  saveTemplate(botId: string, name?: string): string;
  deleteTemplate(id: string): void;
  /** A template, or a bot as one, as the text of its file. Needs "files-v1". */
  exportTemplateText(target: { templateId: string } | { botId: string }): SharedFile;
  /** Makes a template from a shared file's text and answers its id. Needs "files-v1". */
  importTemplateText(file: { name?: string; text: string }): string;
  mainChat(botId: string): string;
  changeMainFork(id: string, action: "reset" | "switch" | "clear" | "show", value?: number | string, expected?: string): string;
  setProactiveChatMode(mode: "main" | "new"): void;
  createChat(botId: string): string;
  createGroupChat(botIds: string[], title?: string): string;
  createTopicChannel(botIds: string[], title: string, purpose: string): string;
  updateTopicChannel(chatId: string, botIds: string[], title: string, purpose: string): string;
  setChatFlags(id: string, flags: Partial<Pick<ChatSummary, "pinned" | "archived" | "unread" | "updatesSeenAt">>): void;
  markChatsRead(ids: string[]): void;
  renameChat(id: string, title: string): void;
  /** Generates and saves a title from the chat's messages ("chat-title-regeneration-v1"). */
  regenerateChatTitle(id: string): string;
  /** A chat's transcript as a file the phone shares ("chat-export-v1"). The computer lays it out; only a chat the caller is in. */
  exportChatText(id: string, options?: { format?: "md" | "txt" | "csv"; fork?: string; includeTools?: boolean; timeZone?: string }): SharedFile;
  deleteChat(id: string): void;
  reactToMessage(chatId: string, index: number, time: number | null, emoji: string, writeId?: string): NonNullable<Message["reactions"]>;
  "chat.cardAction"(chatId: string, target: number | string, action: "dispatch" | "dismiss"): ChatCardActionResult;
  "chat.a2uiAction"(chatId: string, payload: A2uiActionPayload): ChatA2uiActionResult;
  "chat.confirmRecipeWorkflow"(chatId: string, token: string, approved: boolean): { started: boolean };
  "chat.saveWidget"(chatId: string, cardId: string, options: WidgetSave): WidgetReceipt;
  "chat.a2uiFunction"(chatId: string, payload: A2uiFunctionRpcPayload): ChatA2uiFunctionResult;
  "chat.a2uiPatchData"(chatId: string, payload: A2uiPatchDataPayload): ChatA2uiPatchDataResult;
  forkChat(chatId: string, messageIndex: number): string;
  warmChat(chatId: string): void;
  startProjectChat(botIds: string[], projectId: string, mode?: ChatMode, folder?: string | null): string;
  /** A project's own chat, made the first time ("project-chat-v1"). Returns its id. */
  projectChat(projectId: string, botId?: string): string;
  /** A project's Coordinator ("project-coordinator-v1", owner only): the bot wearing the role, or null for none. */
  setProjectCoordinator(projectId: string, coordinator: CoordinatorSetting | null): CoordinatorSetting | null;
  /** Decision-model routing ("decision-routing-v1", owner only): the decision models to pick from, and Test routing (sends nothing). */
  decisionModels(): DecisionModelEntry[];
  /** Botkins Router ("model-router-v1", owner only): its settings and pool, and changing them. */
  routerStatus(): RouterStatus;
  setRouter(patch: Partial<RouterSetting> | { edit: RouterModelEdit }): RouterStatus;
  testProjectRouting(projectId: string, message: string, model?: DecisionModel): RoutingTest;
  projectBrief(projectId: string): ProjectBrief;
  /** Replaces the project's Brief ("" empties it). */
  setProjectBrief(projectId: string, text: string): ProjectBrief;
  projectThreadStatus(projectId: string): ProjectThreadStatus;
  /** Opens a thread for a bot in the project: a worktree (the default with a folder), the checkout, or a plain chat. */
  startProjectThread(projectId: string, options: { botId: string; prompt: string; where?: "worktree" | "checkout" | "chat"; title?: string }): { chatId: string; where: string; branch?: string };
  /** Jobs ("project-jobs-v1", owner only; docs/link-contract.md). */
  projectJobSetup(projectId: string, folder?: string): JobSetup;
  /** The person saw the setup commands and said yes: `hash` is from projectJobSetup. */
  approveJobSetup(projectId: string, folder: string | undefined, hash: string): string;
  /** One job per bot (1 to 6): the new chats' ids. */
  startProjectJob(projectId: string, options: JobStart): string[];
  projectJobStatus(chatId: string): JobStatus;
  bringInJob(chatId: string, message?: string): { ok: true; commit: string } | { ok: false; conflicts: string[] };
  catchUpJob(chatId: string): void;
  removeJobWorktree(chatId: string): void;
  startJobTurn(chatId: string): void;
  /** While the chat works, `delivery` picks "steer" (default), "queue", or "interrupt" (stops the active reply and sends right away). */
  recordVoiceLine(chatId: string, id: string, text: string, final: boolean, options?: { role: "assistant"; sessionId: string; afterVoiceId?: string; runId?: string }): void;
  send(chatId: string, text: string, options?: { clientMessageId?: string; promptTags?: string[]; voiceId?: string; notify?: false; quote?: string; mentions?: MentionInput[]; attachments?: { name: string; path: string }[]; delivery?: "steer" | "queue" | "interrupt"; agent?: { botId: string; model?: ModelChoice }; tz?: string; location?: MessageLocation }): void;
  mentionables(chatId: string | undefined, botId?: string): Mentionables;
  /** Sets or clears ("people-avatars-v1") the caller's own picture: a 256 × 256 JPEG data URL, or null. Answers what is kept. */
  setMyAvatar(image: string | null): { avatar?: string };
  catalog(botId: string, chatId?: string, refresh?: boolean): Catalog;
  stop(chatId: string, target?: string | { clientMessageId: string }): void | boolean | "unqueued";
  /** Stops one helper or background command of the chat's turn, by its id (a helper's id is the id of the step that started it). "stop-helper-v1". */
  stopHelper(chatId: string, id: string): void;
  changeChatGoal(chatId: string, change: ChatGoalChange): void;
  /** One subagent or teammate worker in full, or null when it is gone ("child-work-v1"). */
  childWorkDetail(chatId: string, id: string): ChildWorkDetail | null;
  /** Writes to a subagent ("worker-message-v1"): it steers one that works, when its harness takes a message mid-turn, and continues one that finished. */
  messageWorker(chatId: string, id: string, text: string): { delivery: "steer" | "queue" | "follow-up" };
  unqueue(chatId: string, itemId: string): void;
  sendNow(chatId: string, itemId: string, options?: { mode?: "steer" | "interrupt" }): void;
  retry(runId: string): void;
  compact(chatId: string): void;
  sideQuestion(chatId: string, question: string): string;
  /** A value (or a form field's value) may be a CredentialRef: the computer fills the secret in. */
  respond(requestId: string, answer: RequestAnswer): void;
  clearApprovals(chatId?: string): void;
  models(options?: { refresh?: boolean; provider?: string; computerUse?: boolean }): ModelInfo[];
  /** "routines" is the Default routines model ("routine-models-v1"), "subagents" the Default subagents model ("subagent-models-v1"), "compaction" the Default compaction model ("compaction-models-v1"), "upkeep" the Default upkeep model ("upkeep-v1"), "avatar" the owner's Avatar generation model ("avatar-generation-v2", never Router; null is Automatic), "backup" the Backup model and "botBackup" a bot's own ("model-failover-v1"); null clears them. */
  setModel(scope: "global" | "routines" | "subagents" | "computerUse" | "avatar" | "compaction" | "upkeep" | "backup" | "botBackup" | "bot" | "chat" | "decision", id: string | null, value: ModelChoice | DecisionModel | null, fastMode?: FastMode | null): void;
  /** Models and providers on hold for a quota or a sign-out ("model-failover-v1"), soonest to end first. */
  modelHolds(): ModelHold[];
  /** Ends one hold early, by its key (the owner's); answers the holds left. */
  clearModelHold(key: string): ModelHold[];
  /** What delegated work would run on under the saved rules, or under `rules` when given ("orchestration-rules-v1", the owner's). */
  previewOrchestration(input: OrchestrationPreviewInput): OrchestrationPreview;
  providers(refresh?: boolean): ProviderStatus[];
  /** The program harnesses (Pi): installed, version, and how to install. Unknown on an older computer. */
  harnesses(): HarnessStatus[];
  "claudeArtifacts.status"(refresh?: boolean): { available: boolean; installed: boolean; signedIn: boolean; subscription: boolean; version?: string; account?: string; plan?: string; reason?: string; model: "haiku" | "sonnet" | "opus"; models: ("haiku" | "sonnet" | "opus")[]; grants: { botId: string; botName: string; grantedAt: number }[] };
  "claudeArtifacts.setModel"(model: "haiku" | "sonnet" | "opus"): { available: boolean; installed: boolean; signedIn: boolean; subscription: boolean; version?: string; account?: string; plan?: string; reason?: string; model: "haiku" | "sonnet" | "opus"; models: ("haiku" | "sonnet" | "opus")[]; grants: { botId: string; botName: string; grantedAt: number }[] };
  "claudeArtifacts.setBotApproval"(botId: string, allowed: boolean): { available: boolean; installed: boolean; signedIn: boolean; subscription: boolean; version?: string; account?: string; plan?: string; reason?: string; model: "haiku" | "sonnet" | "opus"; models: ("haiku" | "sonnet" | "opus")[]; grants: { botId: string; botName: string; grantedAt: number }[] };
  "claudeArtifacts.revokeBotApproval"(botId: string): { available: boolean; installed: boolean; signedIn: boolean; subscription: boolean; version?: string; account?: string; plan?: string; reason?: string; model: "haiku" | "sonnet" | "opus"; models: ("haiku" | "sonnet" | "opus")[]; grants: { botId: string; botName: string; grantedAt: number }[] };
  /** Image generation ("image-gen-v1"): its settings, a provider's key (in, never out), a test picture, and Try again on a chat's item. */
  "images.settings"(refresh?: boolean): ImageSettings;
  /** With "avatar-generation-v2", `{ refine: token }` starts a new job from a finished preview on that computer. Send one field, never both. */
  "avatars.generate"(input: { description: string } | { refine: string }): import("../../../desktop/src/shared/generatedAvatar").AvatarJob;
  "avatars.result"(input: { token: string; stage: number }): import("../../../desktop/src/shared/generatedAvatar").AvatarResult;
  "avatars.save"(input: { token: string }): import("../../../desktop/src/shared/generatedAvatar").AvatarEntry;
  "avatars.cancel"(input: { token: string }): void;
  "avatars.list"(input: object): import("../../../desktop/src/shared/generatedAvatar").AvatarEntry[];
  "avatars.read"(input: { id: string; format: "layers" }): import("../../../desktop/src/shared/generatedAvatar").AvatarLayers | null;
  "images.set"(patch: ImageSettingsPatch): ImageSettings;
  "images.setKey"(provider: "openai" | "gemini" | "fal" | "compatible", key: string | null): ImageSettings;
  "images.test"(): ImageTestResult;
  "images.retry"(chatId: string, runId: string, id: string): { ok: true };
  /** Live iOS Simulator and Android Emulator host/node management ("simulators-v1", owner-only). */
  "simulators.status"(options?: { chatId?: string; force?: boolean }): SimulatorStatus;
  "simulators.install"(options?: { chatId?: string }): SimulatorStatus;
  "simulators.hosts"(options?: { chatId?: string }): SimulatorHost[];
  "simulators.list"(options?: { chatId?: string; hostId?: string }): { devices: SimulatorDevice[]; errors: { hostId: string; hostName: string; error: string }[] };
  "simulators.boot"(options: { chatId?: string; hostId?: string; deviceId: string; platform?: "ios" | "android" }): { ok: boolean; hostId: string; deviceId: string; platform: "ios" | "android"; state: string };
  "simulators.shutdown"(options: { chatId?: string; hostId?: string; deviceId: string; platform?: "ios" | "android" }): { ok: boolean; hostId: string; deviceId: string; platform: "ios" | "android"; state: string };
  "simulators.frame"(options: { chatId?: string; hostId?: string; deviceId: string; platform?: "ios" | "android"; maxWidth?: number; quality?: number }): SimulatorFrame;
  "simulators.input"(options: { chatId?: string; hostId?: string; deviceId: string; platform?: "ios" | "android"; action: SimulatorInputAction }): { ok: boolean; hostId: string; deviceId: string; action: SimulatorInputAction };
  "simulators.open"(options: { chatId: string; hostId?: string; hostName?: string; deviceId?: string; deviceName?: string; platform?: "ios" | "android"; query?: string; boot?: boolean }): { panel: PanePanel };
  setProviderEnabled(id: string, enabled: boolean): void;
  signIn(providerId?: string): void;
  cancelSignIn(providerId?: string): void;
  signOut(providerId?: string): void;
  // ---- Signing in and installing from a phone ("provider-signin-v1")
  /**
   * Starts the provider's own sign-in on the computer, with no browser there: a page and a code for
   * the person to open on the phone, or the tool's questions. `service` and `method`: one of
   * OpenCode's model services and its sign-in. Read it with providerSignInRead.
   */
  providerSignInStart(providerId: string, options?: { service?: string; method?: string }): { session: string };
  /** The events after `after`: at once when there are some or it is over, else within about ten seconds. */
  providerSignInRead(session: string, after?: number): ProviderSignInView;
  /** A line the person typed, for a sign-in that waits for one (a code the page showed). */
  providerSignInInput(session: string, text: string): void;
  /** Ends a sign-in or an install under way. False when it was already over. */
  providerSignInCancel(session: string): boolean;
  /**
   * Signs a provider in with a token or key the person pasted (or a saved credential, `{ $credential: id }`).
   * Sent once; the computer keeps it in its own vault or hands it to the tool, and never sends it back.
   */
  providerUseToken(providerId: string, token: string, options?: { service?: string }): { connected: boolean; account?: string | null; plan?: string | null; needs?: string };
  /**
   * The settings of OpenRouter, Azure Foundry or an OpenAI endpoint ("keyed-providers-v1"): replaces
   * all of them and answers the provider's new status. The key goes through providerUseToken. The
   * computer checks every value and throws a sentence for one that isn't acceptable.
   */
  providerConfigure(providerId: string, config: KeyedConfig): ProviderStatus;
  /** Installs a provider's command-line tool with the command the computer names for it (`install.command`). Read it like a sign-in. */
  installProvider(providerId: string): { session: string };
  /**
   * The provider's or harness's own command on the Settings computer ("provider-cli-setup-v1"; owner
   * only): `{action:"scan"}`, `{action:"select", path}` (an absolute path, or null for automatic), or a
   * confirmed `{action:"enable"|"disable", scope, revision, confirmed:true}` for outside access. The
   * computer picks every destination. Null for a provider without a separate command.
   */
  providerCliSetup(providerId: string, request: ProviderCliRequest): ProviderCliScan | null;
  /** Send options.channel only when cliUpdate.runtime is present. Omit it to keep the host's choice. */
  updateProviderCli(providerId: string, options?: ProviderCliUpdateOptions): ProviderCliUpdateResult;
  providerServices(id: string, query?: string): ProviderService[];
  connectProviderService(id: string, serviceId: string, how: { key: string } | { method: string }): { done?: boolean; instructions?: string; code?: { attempt: string; instructions: string } };
  disconnectProviderService(id: string, serviceId: string): void;
  createRoutine(input: RoutineInput): string;
  updateRoutine(id: string, patch: Partial<Omit<RoutineInput, "botId">>): void;
  setRoutineEnabled(id: string, enabled: boolean): void;
  deleteRoutine(id: string): void;
  runRoutine(id: string): void;
  duplicateRoutine(id: string, botId: string): string;
  /** A routine's runs, newest first, for its Runs tab; null when the chat holds no routine ("routine-runs-v1"). */
  routineRuns(id: string, limit?: number): RoutineRunList | null;
  /** One of its runs in full: the script's output and the reply. */
  routineRunDetail(id: string, runId: string): RoutineRunDetail | null;
  previewCadence(cadence: Cadence, timezone?: string): { nextAt: number | null; summary: string; timezone: string };
  saveTask(task: TaskInput): string;
  moveTask(id: string, status: TaskStatus | "archived", options?: { note?: string }): void;
  reviewTask(id: string, decision: "approved" | "changes_requested", note?: string): BotTask;
  interjectTask(id: string, text: string, options?: { kind?: "update" | "correction" }): { id: string; update: TaskUpdate; delivery: TaskUpdateDelivery; deliveryNote?: string };
  /** Task pipelines ("task-pipelines-v1"). */
  taskPipelines(projectId?: string | null): TaskPipeline[];
  saveTaskPipeline(pipeline: { id?: string; name: string; description?: string; projectId?: string | null; stages: PipelineStage[] }): TaskPipeline;
  deleteTaskPipeline(id: string): void;
  setProjectPipeline(projectId: string, pipelineId: string | null): string | null;
  setProjectShipBypassRules(projectId: string, enabled: boolean): boolean;
  setTaskPipeline(taskId: string, pipelineId: string | null): string;
  moveTaskStage(taskId: string, stageId: string, note?: string): string;
  taskStageGate(taskId: string, decision: "approve" | "send_back" | "ship", note?: string): string;
  taskNotes(id: string): TaskWorkingNote[];
  startTask(id: string): void;
  deleteTask(id: string): void;
  workflowsList(): { workflows: Workflow[]; runs: WorkflowRun[] };
  workflowCreate(data: { name: string; description?: string; enabled?: boolean; nodes: WorkflowNode[]; edges: WorkflowEdge[] }): Workflow;
  workflowUpdate(id: string, patch: { name?: string; description?: string; enabled?: boolean; nodes?: WorkflowNode[]; edges?: WorkflowEdge[] }): Workflow;
  workflowPause(id: string): Workflow;
  workflowResume(id: string): Workflow;
  workflowRun(id: string, options?: { triggerNodeId?: string; inputs?: Record<string, unknown> }): WorkflowRun;
  workflowRetryRun(runId: string, nodeId?: string | null, options?: { allowUncertainRetry?: boolean }): WorkflowRun;
  workflowRespondApproval(runId: string, nodeId: string | null, decision: "approved" | "rejected", note?: string): WorkflowRun;
  workflowCancelRun(runId: string): WorkflowRun;
  workflowDelete(id: string): boolean;
  workflowRotateWebhookSecret(workflowId: string, nodeId: string): { routeId: string; secret: string };
  workflowSetWebhookSecret(workflowId: string, nodeId: string, secret: string): { ok: boolean; routeId: string; hasSecret: boolean };
  workflowGithubStatus(options?: { includeRepos?: boolean }): WorkflowGithubStatus;
  workflowGithubSignInStart(): WorkflowGithubSignIn;
  workflowGithubSignInCancel(): WorkflowGithubStatus;
  workflowGithubCatalog(options?: { repos?: string[]; repo?: string; includeLabels?: boolean; includeAssignees?: boolean }): WorkflowGithubCatalog;
  workflowGithubDeliveries(workflowId: string, nodeId?: string): WorkflowGithubDelivery[];
  workflowGithubReplayLast(workflowId: string, nodeId?: string): WorkflowRun;
  workflowCredentialChoices(options?: { query?: string; refresh?: boolean }): WorkflowCredentialChoicesResponse;
  githubAgentStatus(): GithubAgentStatus;
  githubAgentInstallUrl(): GithubAgentInstallUrl;
  githubAgentRefresh(): GithubAgentStatus;
  githubAgentSetRepo(
    repo: string,
    patch: { answerMentions?: boolean; defaultBotId?: string | null; allowlist?: string[] | string },
  ): GithubAgentStatus;
  githubAgentSetSettings(patch: { relayUserTokenFallback?: boolean }): GithubAgentStatus;
  githubAgentUnbind(installationId: number): GithubAgentStatus;
  channelsList(): ChannelConnection[];
  channelRemoteBots(ref?: string | { hostId?: string } | null): ChannelRemoteBotHost[];
  channelAdd(input: ChannelInput): ChannelConnection;
  channelUpdate(id: string, patch: ChannelInput): ChannelConnection;
  channelRemove(id: string): { removed: boolean; id: string };
  channelBind(id: string, botId: string, options?: ChannelBindOptions | string): ChannelConnection;
  channelSetPolicy(id: string, policy: ChannelPolicyPatch): ChannelConnection;
  channelPause(id: string): ChannelConnection;
  channelResume(id: string): ChannelConnection;
  channelPairList(id?: string | null): ChannelPairing[];
  channelPairApprove(code: string, id?: string | null): { approved: boolean; senderId: string; display?: string; connectionId: string };
  channelPairDeny(code: string, id?: string | null): { denied: boolean; senderId: string; connectionId: string };
  channelTest(id: string): { ok: boolean; state: string; detail: string; identity?: string };
  channelLogs(id?: string | null, options?: { limit?: number }): ChannelAuditEntry[];
  /** The conversations a routine or a workflow step may notify ("channel-notify-v1"); owner only. `hint` routes the call to a bot's computer. */
  channelNotifyDestinations(id?: string | null, hint?: string): ChannelNotifyDestination[];
  refreshPanel(id: string): void;
  changePanel(id: string, action: "delete" | "hide" | "show" | "small" | "wide" | "tall" | "earlier" | "later"): void;
  boardAct(id: string, action: "read" | "unread" | "clear" | "done" | "reopen" | "yes" | "goal" | "notToday" | "up" | "down" | "delete", value?: string): string | undefined;
  /** Reads this person's steerable Feed Brief ("feed-brief-v1"). */
  feedBrief(): FeedBriefState;
  /** inbox-todos-v1. Use callHost on one live computer, never a merged list. */
  inboxTodos(request: InboxTodoRequest): InboxTodoView;
  /** Saves this person's steerable Feed Brief ("feed-brief-v1") and queues one fresh Feed post when text changed. */
  setFeedBrief(text: string): FeedBriefSaveResult;
  /** A Following up row's source and history ("continuous-improvement-v1"). */
  improvementRead(input: ImprovementQuery): ImprovementReadResult;
  /** One versioned Following up change. Retry the exact command after an interruption. */
  improvementMutate(input: ImprovementCommand): ImprovementMutationResult;
  /** Creates a top-level goal or 1-level subgoal ("goal-workspaces-v1"). */
  goalCreate(input: GoalCreateInput): BoardItem;
  /** Reads a goal's board record, subgoals, study state, progress, letters, notes and files ("goal-workspaces-v1"). */
  goalRead(goalId: string, options?: GoalReadOptions): GoalWorkspaceDetail;
  /** Appends a §4 provenance progress entry to a goal workspace ("goal-workspaces-v1"). */
  goalProgressAdd(goalId: string, input: GoalProgressAddInput): GoalProgressAddResult;
  /** Saves a goal's GOAL.md brief ("goal-workspaces-v1"). */
  goalDocSave(goalId: string, content: string): { goalId: string; path: string; bytes: number };
  /** Saves a markdown note inside a goal workspace ("goal-workspaces-v1"). */
  goalNoteSave(goalId: string, name: string, content: string): { goalId: string; name: string; bytes: number; totalBytes: number };
  /** Marks a Goal Briefing Letter as read or unread ("goal-workspaces-v1"). */
  goalLetterRead(goalId: string, date: string, read?: boolean): { goalId: string; date: string; read: boolean; readAt: number | null; unreadCount: number };
  /** Lists owner-only inferred goal leads ("goal-workspaces-v1"). */
  goalLeads(botId?: string | null, includeResolved?: boolean): GoalLeadEntry[];
  /** Converts or dismisses an inferred goal lead ("goal-workspaces-v1"). */
  goalLeadRespond(botId: string, leadId: string, decision: "convert" | "dismiss", options?: { category?: string; title?: string; body?: string; parentGoalId?: string }): { lead: GoalLeadEntry; goal?: BoardItem };
  skills(): { skills: SkillInfo[] };
  readSkill(name: string): SkillDetail;
  saveSkill(skill: SkillDetail & ({ original: string } | { bots: InstallBots })): string;
  removeSkill(name: string): void;
  /** Creates a script command, or rewrites one when `original` is its current name ("script-commands-v1"). Returns its name. */
  "skills.saveScript"(command: ScriptCommand & { original?: string }): string;
  "skills.readScript"(name: string): ScriptCommand;
  setSkillEnabled(name: string, enabled: boolean): void;
  saveMcpServer(server: McpServerInput): string;
  setMcpServerEnabled(id: string, enabled: boolean): void;
  removeMcpServer(id: string): void;
  testMcpServer(id: string): { status: string; tools: string[] };
  signInMcpServer(id: string): McpAuth;
  cancelMcpSignIn(id: string): boolean;
  signOutMcpServer(id: string): void;
  createProject(input: { name?: string; description?: string; color?: ProjectColor | null }): string;
  editProjectFolder(id: string, action: "add" | "remove" | "default", path: string): string[];
  chatProjectFolder(id: string): string | null;
  setChatFolder(id: string, path: string | null): void;
  cloneProjectRepository(repository: string, parent?: string, id?: string, data?: { name?: string; description?: string }): string;
  /** `folder: null` unlinks the project's folder (the folder itself is left alone). */
  updateProject(id: string, patch: { name?: string; description?: string; color?: ProjectColor | null; folder?: string | null; mode?: ChatMode; shipBypassRules?: boolean }): void;
  /** The folders inside `path`, or inside the home folder. Needs "folders-v1". */
  listFolders(path?: string): FolderList;
  /** A project for a folder chosen in the folder browser (or the one it already has); answers its id. Needs "folders-v1". */
  addProjectFolder(path: string): string;
  removeProject(id: string): void;
  /**
   * A project's artifacts ("project-artifacts-v1"). Adding one that is there moves it to the front;
   * each of the two answers the list of ids afterwards. `artifactId` is an artifact's id.
   */
  addProjectArtifact(projectId: string, artifactId: string): string[];
  removeProjectArtifact(projectId: string, artifactId: string): string[];
  /** The attached artifacts, described as `artifacts.list` describes them, newest attached first. One that is gone isn't among them. */
  projectArtifacts(projectId: string): { items: Artifact[] };
  /**
   * A project's notebook ("project-notebook-v1"), the owner's alone: the overview (the default), the
   * journal (every note, newest first) or the project's wiki pages and the notes suggested for it.
   */
  projectNotebook(projectId: string, query?: NotebookQuery): NotebookPage;
  /** Writes a note as the owner. The computer says who wrote it; `input` has no author. */
  saveProjectNote(projectId: string, input: NotebookInput): NotebookNote;
  // A channel's shared work ("channel-work-v1"). The first argument is a project's id or a topic channel's.
  "channelWork.repositories": ChannelWorkCalls["channelWork.repositories"];
  "channelWork.grow": ChannelWorkCalls["channelWork.grow"];
  "channelWork.update": ChannelWorkCalls["channelWork.update"];
  "channelWork.saveGoal": ChannelWorkCalls["channelWork.saveGoal"];
  "channelWork.removeGoal": ChannelWorkCalls["channelWork.removeGoal"];
  "channelWork.saveBrief": ChannelWorkCalls["channelWork.saveBrief"];
  "channelWork.history": ChannelWorkCalls["channelWork.history"];
  "channelWork.restore": ChannelWorkCalls["channelWork.restore"];
  "channelWork.attachRepo": ChannelWorkCalls["channelWork.attachRepo"];
  "channelWork.detachRepo": ChannelWorkCalls["channelWork.detachRepo"];
  "channelWork.syncRepo": ChannelWorkCalls["channelWork.syncRepo"];
  "channelWork.resolveConflict": ChannelWorkCalls["channelWork.resolveConflict"];
  resolveProjectNote(projectId: string, noteId: string, reason?: string): NotebookNote;
  addTodo(projectId: string, text: string): string;
  updateTodo(projectId: string, todoId: string, patch: { text?: string; done?: boolean }): void;
  deleteTodo(projectId: string, todoId: string): void;
  usage(days: number, filter?: UsageFilter): UsageReport;
  /** The per-turn ledger, newest first. Needs "usage-cost-v2". */
  usageTurns(options?: { chatId?: string; botId?: string; limit?: number }): UsageTurn[];
  /** One chat's usage, the /cost data. Needs "usage-cost-v2". */
  chatUsage(chatId: string, options?: { limit?: number }): ChatUsage;
  chatCache(chatId: string, options?: { limit?: number }): import("../features/chat/cacheWindow").ChatCacheReport;
  /** Where prices come from, the overrides, and with a model its price. Needs "usage-cost-v2". */
  usagePrices(model?: string): import("../features/usage/view").PriceInfo;
  /** The usage table of 7, 30 or 90 days as the text of a .csv file. Needs "files-v1". */
  exportUsageText(days: number, filter?: UsageFilter): SharedFile;
  /** The Usage screen's export as a file. Needs "usage-export-v1". */
  exportUsageFile(request: UsageExportRequest): SharedFile;
  // The calls below were always allowed to a phone; they got their types when the phone got their screens.
  /** Agents in the providers' own tools that can become bots, and making bots of some of them (answers the new bots' ids). */
  importableAgents(): ImportableAgent[];
  importAgents(keys: string[]): string[];
  /** Sections group bots in a list. */
  addSection(name: string): string;
  renameSection(id: string, name: string): void;
  deleteSection(id: string): void;
  /** Puts the bot sections on Home in this order. */
  orderSections(ids: string[]): void;
  renameTemplate(id: string, name: string): void;
  /** Changes a chat's project or mode. Moving a started chat carries its transcript into the next session. */
  setChatProject(chatId: string, projectId: string | null, mode?: ChatMode, folder?: string | null): void;
  linkPreview(url: string): LinkPreview | null;
  /** Pauses, resumes or deletes a schedule a bot made in a chat. */
  changeSchedule(chatId: string, id: number, action: "pause" | "resume" | "delete"): void;
  /** A Today panel's own routine: when it refreshes itself, and with what instructions. */
  routine(panelId: string, data: { action: "set" | "pause" | "resume" | "remove"; cron?: string; prompt?: string; timezone?: string }): void;
  /** Adds tool servers from pasted JSON (the `mcpServers` shape other apps use). */
  importMcpServers(json: string, options: { bots: InstallBots }): { added: string[]; skipped: string[] };
  /** The second step of connecting a model service that gives a code to type in. */
  finishProviderService(id: string, serviceId: string, attempt: string, code: string): { done: boolean };
  cancelProviderService(id: string, serviceId: string): void;
  /** Stops using a linked skills folder or plugin (the folder itself is left alone). */
  removeSkillFolder(id: string): void;
  /** Adds a skill, a plugin or a folder of skills from a folder chosen in the folder browser. Needs "folders-v1". */
  /** A plugin folder is never linked: it is installed as a plugin (`id`, `enabled`; "plugin-starts-v1"). It arrives on; a computer up to 0.17.2 added it off. */
  addSkillFolderAt(path: string, options: { bots: InstallBots }): { kind: "skill" | "plugin" | "folder"; name: string; count?: number; id?: string; enabled?: boolean };
  renameProject(id: string, name: string): void;
  /** What changed in a project's folder, one file's changes as text, and committing all of it. */
  projectChanges(id: string, folder?: string, detail?: "counts"): ProjectChanges;
  projectDiff(id: string, file: string, folder?: string): { text: string; truncated: boolean };
  projectCommit(id: string, message: string, folder?: string): string;
  moveTodo(projectId: string, todoId: string, delta: -1 | 1): void;
  /** Makes the wiki page for a project that has none yet; answers the page's path. */
  createWikiPageFor(record: { kind: "project"; id: string }): string;
  cacheInfo(): { bytes: number; catalogs: number };
  workspaceStats(): WorkspaceStats;
  workspacePrune(options?: WorkspacePruneOptions): WorkspacePruneResult;
  /** A bot's artifacts, newest first, 50 a page. `folder` (a folder artifact's id) lists what is directly in it. Needs "artifacts-v1". */
  "artifacts.list"(query: { botId: string; chatId?: string; kind?: "files" | "media"; folder?: string; cursor?: string }): ArtifactPage;
  /**
   * A piece of an artifact (512 KiB at most), by its id. With "page-preview-v1", for an HTML page: `at` reads
   * a saved version, `screen` notes the box the page is drawn in, and `versions` answers `{ versions }`
   * instead (readVersions in ../desktop/src/shared/pagePreview.ts).
   */
  "artifacts.read"(id: string, options?: { offset?: number; length?: number; at?: number; versions?: true; screen?: PageScreen }): ArtifactChunk;
  /** Replace the original Markdown on its computer, only at the version opened. Owner only, markdown-files-v1. */
  "artifacts.saveMarkdown"(id: string, options: { version: string; markdown: string }): { version: string };
  /** A small picture of an image or a video (its long edge `size`, 160 unless said, 512 at most), or null when the computer can't make one. With "page-preview-v1", also the top of an HTML page at `screen`'s width. */
  "artifacts.thumbnail"(id: string, options?: { size?: number; screen?: PageScreen }): { data: string; mime: string } | null;
  /** The artifacts behind paths written in a chat's messages, in the order asked (20 at most). Null: not available. */
  "artifacts.resolve"(query: { chatId: string; paths: string[] }): { items: (Artifact | null)[] };
  /** Where a chat's file browser starts, and its quick places ("workspace-files-v1", the owner's). */
  "files.places"(chatId: string): FilePlaces;
  /** One folder by its whole path; the chat's start without one. */
  "files.list"(query: { chatId: string; path?: string; after?: { kind: "file" | "folder"; name: string }; offset?: number; limit?: number; prefetch?: boolean }): FileListing;
  /** Files and folders found by name (1 to 200 characters) under a folder (the chat's start without one), best first; `limit` 1 to 200, 50 unless said. */
  "files.find"(query: { chatId: string; path?: string; query: string; limit?: number }): FileFind;
  /** Clears the workspace cache. Chats, bots, panels and routines stay. Needs "maintenance-v1". */
  clearCache(): void;
  /** Stops the built-in Chromium browser if running and deletes its persistent profile data. */
  clearNativeBrowserProfile(): { cleared: boolean; reason?: string };
  /** Shows a test notification on the computer. Needs "maintenance-v1". */
  testNotification(): void;
  /** What the computer's vault holds, never a value. The phone reads only `redirectUrl`: the address a tool's own OAuth app registers. */
  credentials(): { redirectUrl?: string };
  /** What the person does with a chat's side pane: choose a tab, remove or pin one, or say the pane was closed or opened. Needs "side-pane-v1". */
  sidePane(chatId: string, action: "select" | "remove" | "pin" | "unpin" | "closed" | "opened", panelId?: string): void;
  /** Each connected provider's plan and limits. `refresh` asks the computer to read the providers again now. */
  providerUsage(options?: { refresh?: boolean }): ProviderUsage[];
  /** Redeems a banked rate-limit reset credit for a provider (owner-only, "chatgpt-banked-resets-v1"). */
  consumeProviderResetCredit(options: ConsumeResetCreditOptions): ConsumeResetCreditResult;
  // ---- Plugins ("plugins-v1", docs/plugins.md)
  "plugins.marketplaces"(): PluginMarketplace[];
  /** `owner/repo`, `owner/repo#ref`, an https URL, or a folder path. */
  "plugins.addMarketplace"(source: string): PluginMarketplace;
  /** Not a built-in one. Installed plugins stay. */
  "plugins.removeMarketplace"(id: string): void;
  /** 50 a page, by name. `query` matches name, description and keywords. */
  "plugins.browse"(query: { marketplace?: string; query?: string; cursor?: string }): { plugins: PluginListing[]; cursor?: string };
  /** Reads the plugin's manifest and files before install. */
  "plugins.preview"(id: string): PluginPreview;
  /** Choose exact bot IDs or explicitly include future bots with "all". `config` as in "plugins.configure". */
  "plugins.install"(id: string, options?: { bots?: "all" | string[]; config?: Record<string, PluginConfigValue>; revision?: string }): InstalledPlugin;
  /** A folder on the computer, chosen in the folder browser ("folders-v1"). */
  "plugins.addFolder"(path: string): InstalledPlugin;
  /** `null` clears a value. A secret is kept in the computer's vault. */
  "plugins.configure"(id: string, values: Record<string, PluginConfigValue>): void;
  /** `revision` (both calls): the installed plugin's, as the person saw it. The computer refuses when it is another one now. */
  "plugins.setBots"(id: string, bots: "all" | string[], options?: { revision?: string }): void;
  "plugins.setEnabled"(id: string, on: boolean, options?: { revision?: string }): void;
  /** `revision` is the preview's the person reviewed; the computer refuses another. */
  "plugins.update"(id: string, options?: { revision?: string }): InstalledPlugin;
  "plugins.uninstall"(id: string): void;
  /** Reads every marketplace again now ("market-refresh-v1"). One that can't be read keeps its last list and has `error`. */
  "plugins.refresh"(): PluginMarketplace[];
  // ---- Agent templates ("agent-templates-v1", docs/agent-templates.md)
  /** In the catalogs' own order. `query` (at most 200 characters) matches name, role, summary, category and keywords. `categories` counts what the other filters leave. */
  "skills.upload"(file: SkillUpload & { bots: InstallBots }): SkillImportResult;
  /** Signed Marketplace A2UI recipes ("a2ui-recipes-market-v1"). */
  "market.recipeList"(options?: { refresh?: boolean; clientCatalogVersion?: number }): MarketRecipeListResult;
  "market.recipePreview"(id: string, versionOrOpts?: string | { version?: string; clientCatalogVersion?: number }): MarketRecipePreview;
  "market.recipeInstall"(token: string, options?: { expectedHostId?: string }): MarketRecipeInstallResult;
  "market.recipeUninstall"(id: string): MarketRecipeUninstallResult;
  /** Card Studio ("a2ui-recipe-drafts-v1"). Only the owner's phone or computer. */
  "market.recipeDraftPreview"(rawJsonString: string): MarketRecipeDraftPreview;
  "market.recipeDraftInstall"(reviewToken: string, options: MarketRecipeDraftInstallOptions): MarketRecipeDraftInstallResult;
  "market.recipeDraftExport"(id: string): A2uiRecipeEnvelope;
  /** The direct apps catalog ("mcp-catalog-v1"). */
  "mcpCatalog.list"(): McpCatalog;
  /** Adds an app as a tool server, or sets its keys again. A stdio app needs `confirm`: its exact `command`. Owner only. */
  "mcpCatalog.add"(id: string, options?: { keys?: Record<string, string>; confirm?: string; bots?: InstallBots; shared?: boolean; label?: string }): McpCatalogAdded;
  "mcpCatalog.addMail"(mail: MailSettings, password?: string, options?: { shared?: boolean }): { serverId: string; next: "done" };
  "mcpCatalog.removeAccount"(serverId: string): boolean;
  "piPackages.list"(): InstalledPiPackage[];
  "piPackages.setEnabled"(name: string, version: string, enabled: boolean): InstalledPiPackage;
  "piPackages.remove"(name: string, version: string): void;
  "agents.browse"(query?: { query?: string; category?: string; marketplace?: string }): { agents: MarketAgent[]; categories: MarketAgentCategory[] };
  /** Refused with a sentence when the template is gone. */
  "agents.template"(id: string, version?: 2): MarketAgentTemplate;
  // ---- A chat's Connect card (the computer's desktop/connects.mjs): the computer's own Composio account, so its owner only
  /** Connect: starts or joins the app's sign-in. `url` is the page to open while it waits. */
  "composio.cardOpen"(chatId: string, cardId: string): ConnectCardState & { url?: string };
  /** Looks at the card again (back from the browser); the computer goes on with the chat once the app is connected. */
  "composio.cardCheck"(chatId: string, cardId: string): ConnectCardState;
  /** Not now ("connect-dismiss-v1"): closes the card on every device, and stops its sign-in unless another card uses it. Never starts a turn. */
  "composio.cardDismiss"(chatId: string, cardId: string): ConnectCardState;
  // ---- The view of an MCP App in a chat ("mcp-apps-v1", the computer's desktop/mcp-apps.mjs)
  /** What the view is shown with; `html` asks for the page too. Showing it never runs the tool again. */
  "mcpApps.view"(chatId: string, cardId: string, options?: { html?: boolean }): McpAppView;
  /** A call from the view to its own server: the tool's result, or `needsApproval` when the person must allow it first (then call again with `approved`). */
  "mcpApps.callTool"(
    chatId: string,
    cardId: string,
    name: string,
    args: Record<string, unknown>,
    options?: { approved?: boolean; approvalId?: string },
  ):
    | { result: McpToolResult }
    | {
        needsApproval: {
          tool: string;
          title: string;
          server: string;
          recipients?: string[];
          account?: string;
          approvalId?: string;
        };
      };
  "mcpApps.readResource"(chatId: string, cardId: string, uri: string): { contents: Record<string, unknown>[] };
  // Spaces ("spaces-v1"; docs/spaces.md). The app's calls, then the link's own.
  "spaces.read"(id: string): SpaceContent;
  /** A new private space, pinned for its maker. Answers its id. */
  "spaces.create"(input: { name: string }): string;
  "spaces.rename"(id: string, name: string): void;
  /** The space, its panels, their routines, refresh chats and views. Not a built-in. */
  "spaces.remove"(id: string): void;
  /** Owner only. */
  "spaces.setProject"(id: string, projectId: string | null): void;
  "spaces.setPanelProject"(panelId: string, projectId: string | null): void;
  /** Starts a chat with the bot in that space and sends the sentence; the app opens the chat. */
  "spaces.newPanel"(input: { spaceId: string; standalone?: boolean; botId: string; prompt: string; start?: PanelStart; refresh?: { cron: string; timezone: string }; /** The new panel's project. Owner only. */ projectId?: string }): { chatId: string };
  "spaces.ask"(input: { spaceId: string; botId: string; text: string; panelId?: string }): { chatId: string };
  /** `before`: a panel id, or null for the end. */
  "spaces.movePanel"(panelId: string, to: { spaceId: string; before: string | null; standalone?: boolean }): { id: string } | void;
  /** An app panel's state: a shallow merge of top-level keys; null removes a key. `label` says what the person did. */
  "spaces.patchState"(panelId: string, patch: Record<string, unknown>, label?: string): { rev: number };
  "spaces.note"(panelId: string, text: string): string;
  "spaces.removeNote"(panelId: string, noteId: string): void;
  "spaces.dbQuery"(panelId: string, sql: string, params?: unknown[] | Record<string, unknown>): PanelDbQueryResult;
  "spaces.dbExec"(panelId: string, sql: string, params?: unknown[] | Record<string, unknown>): PanelDbExecResult;
  "spaces.versions"(panelId: string): PanelVersionsResult;
  "spaces.rollback"(panelId: string, versionId: string): { version: number; versionId: string; revision: number; frameRev: number; restoredDb: boolean };
  "spaces.exportSnapshot"(panelId: string): PanelSnapshotExport;
  /** Who can open a space. "link" makes a link when there is none. */
  /**
   * Sections on the Chats screen ("chat-sections-v1"): the caller's own way to group their chats.
   * A name is 1 to 40 characters and no two of a person's sections share one; 30 sections at most.
   */
  "link.chats.addSection"(name: string, filters?: ChatSectionFilters, chatId?: string): string;
  "link.chats.renameSection"(id: string, name: string, filters?: ChatSectionFilters): null;
  /** Its chats stay in the list, in no section. */
  "link.chats.deleteSection"(id: string): null;
  /** The caller's order of their sections. */
  "link.chats.orderSections"(ids: string[]): null;
  /** Puts one of the caller's chats in a section, or in none (`null`). */
  "link.chats.setSection"(chatId: string, sectionId: string | null): null;
  /** Adds or removes the caller's private pin for a message. Null optional args arrive as omitted values. */
  "link.chats.setMessagePin"(chatId: string, index: number, pinned: boolean, time?: number, fork?: string): null;
  /** Whether the caller is typing in this chat ("chat-typing-v1"). Ephemeral, in memory only. */
  "link.chat.typing"(chatId: string, typing: boolean): null;
  "link.spaces.share"(id: string, input: SpaceShareInput): { link?: string };
  /** A fresh link; the old one stops working. */
  "link.spaces.newLink"(id: string): { link: string };
  /** The caller's own order and pins. */
  "link.spaces.arrange"(input: { order: string[]; pinned: string[]; pinOrder?: string[] }): null;
  /** With `itemId`, only that panel or card was seen (opened). An older computer takes it as the whole space. */
  "link.spaces.seen"(id: string, itemId?: string): null;
  "link.spaces.notify"(id: string, mode: SpaceNotify): null;
  /** The caller is looking at this space (and panel) now; null on leaving. Sent every 30 seconds while it stays in view. */
  "link.spaces.here"(id: string | null, panelId?: string): null;
  /** Owner only: whether members may share by link. */
  "link.team.setLinkSharing"(on: boolean): boolean;
  /** Owner only, for this device: Admin mode. On: every member's spaces, bots and chats are listed. Answers what it is now. */
  "link.team.setAdminMode"(on: boolean): boolean;
  /** Invites a person ("owner" or a member's id) to a chat, or takes them out ("team-people-v1"). Each answers who is invited afterwards. The chat's starter or the owner invites; someone invited may take themselves out. */
  "link.team.inviteToChat"(chatId: string, personId: string): string[];
  "link.team.removeFromChat"(chatId: string, personId: string): string[];
  "link.messages"(chatId: string, before: number, limit?: number): ChatDetail | null;
  /** A step's input and output, for a step that says `more` ("step-details-v1"). Null when the step is gone. */
  "link.step"(chatId: string, runId: string, stepId: string): StepDetail | null;
  "link.unpair"(): boolean;
  /** Phone management never grants a desktop access or changes its OS permissions. */
  "link.device.enrollment"(...args: [operation: "list", serverId: string] | [operation: "revoke", serverId: string, deviceId: string]): DesktopEnrollment[];
  /** Sends a file to the computer for the next message. `data` is base64, at most about 3 MB a call; a larger file goes in parts with the same `id`. */
  /** The devices paired with the computer. Needs "devices-v1". */
  "link.devices.list"(): PairedDevice[];
  /** Pairs a gadget by introduction ("gadgets-v1"): its public key (X25519, base64url) as it gave it over a cable or Bluetooth. */
  "link.gadgets.add"(input: { publicKey: string; name?: string; board?: string; botId?: string }): GadgetIntroduction;
  /** A gadget's settings and its bot ("gadget-settings-v1"): any of them. Answers the device list afterwards. */
  "link.gadgets.configure"(id: string, patch: Partial<GadgetSettings> & { botId?: string }): PairedDevice[];
  /** A Wi-Fi network to add, with its password, or to forget. The gadget takes it at its next look (within 10 minutes). */
  "link.gadgets.wifi"(id: string, change: GadgetWifiChange): { queued: true };
  "link.gadgets.restart"(id: string): null;
  /** Renames a paired device (this one or another). Answers the list as it is afterwards. */
  "link.devices.rename"(id: string, name: string): PairedDevice[];
  /** Renames the computer itself, for every device and the profile directory. Owner only; needs "host-rename-v1". */
  "link.host.rename"(name: string): { name: string };
  /** Names the person a paired device belongs to (a team member's device names the member). Needs "device-person-v1". Answers the list as it is afterwards. */
  "link.devices.setPerson"(id: string, person: string): PairedDevice[];
  /** Removes a paired device: it can't reach the computer any more. Removing this device is unpairing. Answers the devices that are left. */
  "link.devices.remove"(id: string): PairedDevice[];
  /** Owner only: opens a single-use pairing code on this computer so another device can pair ("device-pairing-v1"). */
  "link.devices.pairStart"(): RemotePairing;
  /** Owner only: cancels an open pairing code on this computer ("device-pairing-v1"). */
  "link.devices.pairCancel"(): { ok: true };
  // ---- Teams ("teams-v1")
  "link.team.get"(): Extract<TeamPart, { roles: Role[] }>;
  "link.team.saveRole"(role: Role): Extract<TeamPart, { roles: Role[] }>;
  // ---- External agents ("external-agents-v1", owner-device-only)
  externalAgentsOverview(): ExternalAgentsOverview;
  externalAgentDetail(principalId: string): ExternalAgentDetail;
  externalAgentCreateInvitation(input?: { roleId?: string; overrides?: ExternalPolicyPartial; note?: string; ttlMs?: number; setup?: ExternalSetupPrefs }): ExternalCreatedInvitation;
  externalAgentRevokeInvitation(invitationId: string): ExternalAgentsOverview;
  externalAgentSetRole(principalId: string, roleId: string): ExternalAgentDetail;
  externalAgentSetOverrides(principalId: string, overrides: ExternalPolicyPartial): ExternalAgentDetail;
  externalAgentSetSetup(principalId: string, setup: ExternalSetupPrefs): ExternalAgentDetail;
  externalAgentRevoke(principalId: string): ExternalAgentsOverview;
  externalAgentSaveRole(input: { id?: string; name: string; policy: ExternalPolicyPartial }): { role: ExternalRole; roles: ExternalRole[] };
  externalAgentDeleteRole(roleId: string): { roles: ExternalRole[] };
  externalAgentIssueCredential(principalId: string): ExternalIssuedCredential;
  externalAgentRotateCredential(credentialId: string): ExternalIssuedCredential;
  externalAgentRevokeCredential(credentialId: string): ExternalAgentDetail;
  externalAgentAudit(options?: { principalId?: string; before?: number; limit?: number }): ExternalAuditEvent[];
  "link.team.deleteRole"(id: string): Extract<TeamPart, { roles: Role[] }>;
  "link.team.saveGroup"(group: Group): Extract<TeamPart, { roles: Role[] }>;
  "link.team.deleteGroup"(id: string, moveTo?: string): Extract<TeamPart, { roles: Role[] }>;
  "link.team.createInvite"(input: { groupId: string; days: 1 | 7 | 30; maxUses: 1 | 5 | 25 }): Invite & { link: string };
  "link.team.revokeInvite"(id: string): Extract<TeamPart, { roles: Role[] }>;
  "link.team.approve"(requestId: string, groupId?: string): Extract<TeamPart, { roles: Role[] }>;
  "link.team.deny"(requestId: string): Extract<TeamPart, { roles: Role[] }>;
  "link.team.moveMember"(memberId: string, groupId: string): Extract<TeamPart, { roles: Role[] }>;
  "link.team.removeMember"(memberId: string): Extract<TeamPart, { roles: Role[] }>;
  "link.team.rename"(name: string): Extract<TeamPart, { roles: Role[] }>;
  "link.team.renameMember"(memberId: string, name: string): Extract<TeamPart, { roles: Role[] }>;
  "link.team.setDeviceEnrollment"(memberId: string, allowed: boolean, serverId: string): Extract<TeamPart, { roles: Role[] }>;
  /** A custom view (an html block) as its bot wrote it, and its data. Needs "frames-v1". */
  "link.frame.page"(frame: string): { html: string; data: unknown };
  /** The chat a custom view's answer goes to, for a view in a Today panel. */
  "link.frame.chat"(frame: string): { chatId: string | null };
  "link.upload"(cancel: { cancelUploadId: string }): null;
  "link.upload"(file: { id?: string; uploadId?: string; offset?: number; totalBytes?: number; name: string; data: string; last?: boolean; type?: string }): UploadedFile;
  /** Pull requests of the repository behind a chat's project. `available: false` says why there are none to offer. */
  "link.pullRequest"(input: { url: string }): PullAnswer<{ pull: PullRequestDetail }>;
  "link.pullRequestDiff"(input: { url: string; path: string }): PullAnswer<{ text: string }>;
  "link.pullRequests"(where: { chatId?: string; projectId?: string }, query?: string): { available: boolean; reason?: string; items: PullRequest[] };
  "link.credentials.save"(input: CredentialInput): string;
  "link.credentials.remove"(id: string): void;
  /** Whether a credential can be read right now. Never returns the value. */
  "link.credentials.check"(id: string): { ok: boolean; message?: string };
  "link.credentials.managers"(refresh?: boolean): PasswordManagerStatus[];
  "link.credentials.protonPassInstallPlan": () => Awaited<ReturnType<ProtonCalls["plan"]>>;
  "link.credentials.protonPassInstall": LinkProtonCall<"install">;
  "link.credentials.protonPassSignInStart": LinkProtonCall<"start">;
  "link.credentials.protonPassSignInRead": LinkProtonCall<"read">;
  "link.credentials.protonPassSignInInput": LinkProtonCall<"input">;
  "link.credentials.protonPassSignInCancel": LinkProtonCall<"cancel">;
  "link.credentials.protonPassDisconnect": LinkProtonCall<"disconnect">;
  "link.credentials.unlock"(manager: PasswordManagerId, secret: { password: string }): PasswordManagerStatus;
  "link.credentials.lock"(manager: PasswordManagerId): PasswordManagerStatus;
  "link.credentials.vaults"(manager: PasswordManagerId): PasswordManagerVault[];
  "link.credentials.items"(manager: PasswordManagerId, vaultId: string, query?: string): PasswordManagerItem[];
  /** One item with its fields (labels only), to choose which field to link. */
  "link.credentials.item"(manager: PasswordManagerId, vaultId: string, itemId: string): PasswordManagerItem;
  /** Links a field of a password manager item as a credential. Returns the new credential's id. */
  "link.credentials.link"(input: { manager: PasswordManagerId; vaultId: string; itemId: string; fieldId: string; name: string }): string;
  /** Explicitly copies a field from a password manager into the Botkins vault. */
  "link.credentials.copy"(input: { manager: PasswordManagerId; vaultId: string; itemId: string; fieldId: string; name: string }): string;
  /** Lists standing bot credential grants (metadata only; never values). */
  "link.credentials.grants"(filter?: { botId?: string; credentialId?: string }): CredentialGrant[];
  /** Creates or updates a standing bot credential grant. */
  "link.credentials.setGrant"(input: { botId: string; botName?: string; credentialId: string; credentialName?: string; destination: string; operation: string; level: CredentialGrantLevel }): CredentialGrant;
  /** Revokes one standing credential grant. */
  "link.credentials.revokeGrant"(id: string): boolean;
  /** Lists recent credential use audit entries (never values). */
  "link.credentials.audit"(options?: { limit?: number; botId?: string; credentialId?: string }): CredentialAuditEntry[];
  /** Lists standing per-recipient outbound email/iMessage approvals (owner-device-only). */
  "link.recipients.grants"(filter?: { botId?: string; channel?: "email" | "imessage"; connector?: string }): Array<{
    id: string;
    botId: string;
    botName: string;
    channel: "email" | "imessage";
    connector: string;
    recipient: string;
    account?: string;
    createdAt: number;
    updatedAt: number;
    lastUsedAt: number | null;
    useCount: number;
  }>;
  /** Creates or updates a standing per-recipient approval (owner-device-only). */
  "link.recipients.setGrant"(input: {
    botId: string;
    botName?: string;
    channel: "email" | "imessage";
    connector: string;
    recipient: string;
    account?: string;
  }): {
    id: string;
    botId: string;
    botName: string;
    channel: "email" | "imessage";
    connector: string;
    recipient: string;
    account?: string;
    createdAt: number;
    updatedAt: number;
    lastUsedAt: number | null;
    useCount: number;
  };
  /** Immediately revokes one standing per-recipient approval. */
  "link.recipients.revokeGrant"(id: string): boolean;
  /** Lists recent recipient approval audit entries (no message content). */
  "link.recipients.audit"(options?: { limit?: number; botId?: string; channel?: string; connector?: string }): Array<{
    id: string;
    at: number;
    botId: string;
    botName: string;
    channel: string;
    connector: string;
    recipient: string;
    account?: string;
    outcome: string;
    grantId?: string;
    reason?: string;
  }>;
  /** Lists active in-memory protected OTP handles (safe metadata only — never digits). */
  "link.otp.list"(): Array<{
    id: string;
    handle: string;
    origin: string;
    source: string;
    sender: string;
    botId: string;
    botName: string;
    chatId: string;
    receivedAt: number;
    createdAt: number;
    expiresAt: number;
    paymentHandle?: string;
  }>;
  /** Immediately wipes and discards an active in-memory protected OTP handle. */
  "link.otp.revoke"(id: string): boolean;
  /** Grouped overview counts for the unified Permissions screen ("permissions-v1"). */
  permissionsOverview(): {
    bots: { count: number; allProjects: boolean };
    routines: { count: number; scopedCount: number };
    spaces: { count: number; scopedCount: number };
    recipients: { count: number };
    codes: { count: number };
  };
  /** Routine connector scopes (all routines or one routine with bot narrowing caps). */
  routineToolScopes(routineId?: string): Record<string, unknown>;
  /** Sets or clears one routine's connector scope (inherit, off, read, write). */
  setRoutineToolScope(routineId: string, target: string, level: "inherit" | "off" | "read" | "write"): Record<string, unknown>;
  /** Space connector scopes (all Spaces or one Space). */
  spaceToolScopes(spaceId?: string): Record<string, unknown>;
  /** Sets or clears one Space's connector scope (inherit, off, read, write). */
  setSpaceToolScope(spaceId: string, target: string, level: "inherit" | "off" | "read" | "write"): Record<string, unknown>;
  /** Owner devices only. The profile travels in these calls, never in a sync part. */
  walletProfile(): WalletProfile;
  walletSaveProfile(profile: WalletProfile): WalletProfile;
  /** Owner devices only ("shop-wallet-v1"). Native shop checkout status, spending permissions and recent orders (never tokens). */
  shopWalletStatus(): ShopWalletStatus;
  /** Owner devices only ("shop-wallet-v1"). Connects, grants, revokes or verifies, then returns the new status. */
  shopWalletAction(input: ShopWalletAction): ShopWalletStatus;
  /** Stripe Link Agent Wallet connection status, spend limits, and verification status (never tokens). */
  linkWalletStatus(options?: { refresh?: boolean }): LinkWalletStatus;
  /** Start Link OAuth device-flow sign-in (returns public URL + user_code only). */
  linkWalletConnectStart(): NonNullable<LinkWalletStatus["pending"]>;
  /** Poll active Link OAuth device-flow sign-in once. */
  linkWalletConnectPoll(id?: string): { status: string; intervalSec?: number; error?: string; wallet?: LinkWalletStatus };
  /** Cancel pending Link OAuth device-flow sign-in. */
  linkWalletConnectCancel(): { cancelled: boolean };
  /** Revoke and wipe connected Link wallet tokens from the vault. */
  linkWalletDisconnect(): { disconnected: boolean; revoked: boolean; toolPolicy?: HostToolFamilyPolicy };
  /** List recent spend requests from Link (metadata only). */
  linkWalletList(options?: { includeHistory?: boolean }): Array<Record<string, unknown>>;
  /** Cancel an open Link spend request by ID. */
  linkWalletCancel(id: string): Record<string, unknown>;
  /** Local agent payment audit log entries (never contains PAN, CVC, or tokens). */
  linkWalletAudit(options?: { limit?: number }): LinkPaymentAuditEntry[];
  "link.screen.video.open"(id: string, options: { display: string; maxWidth: number; fps: number; mimeTypes: string[] }): { mimeType: string };
  "link.screen.video.read"(id: string, sequence: number): string;
  "link.screen.video.close"(id: string): void;
  "link.screen.info"(options?: { pointer?: boolean }): ScreenInfo;
  /** The newest picture of a display. With `after`, waits a moment for a change and leaves `jpeg` out when there is none. */
  "link.screen.frame"(options: { display?: string; maxWidth?: number; quality?: number; after?: number; wait?: boolean }): ScreenFrame;
  "link.screen.input"(display: string, events: ScreenInput[]): void;
  "link.screen.tab"(...args: Parameters<import("../../../desktop/src/shared/tabViewer").TabCall>): import("../../../desktop/src/shared/tabViewer").TabStatus | void;
  /** The phone stopped watching. */
  "link.screen.stop"(): void;
  /**
   * Setting what phones may do with the screen, from a phone ("screen-grant-v1": a headless host only,
   * a phone only, over a direct connection only). `begin` answers a ticket; `confirm` takes it back
   * with the phone's signature over it, made after Face ID or the passcode; `revoke` turns the screen off.
   */
  "link.screen.grant.begin"(level: "view" | "control"): ScreenTicket;
  "link.screen.grant.confirm"(ticket: string, signature: string): { screen: ScreenMode };
  "link.screen.revoke"(): { screen: "off" };
  /** Saves the Botkin a bot is shown as. It is kept on the computer, so every paired phone sees it. */
  "link.setLook"(botId: string, look: BotkinLook): void;
  // ---- Notifications ("push-v1")
  /** Where Apple delivers for this phone, and what it wants to hear about. Turns notifications on. */
  "link.push.register"(target: PushTarget, prefs?: Partial<PushPrefs>): void;
  "link.push.prefs"(prefs: Partial<PushPrefs>): void;
  /** Turns notifications off for this phone and forgets its tokens. */
  "link.push.unregister"(): void;
  /** The app is in front (`chatId`: the chat on screen) or went to the background. A phone that is in front gets no notification for what it is showing. */
  "link.push.presence"(active: boolean, chatId?: string): void;
  /** The token Apple gave for the Live Activity of a chat's running turn; null when it ended. */
  "link.push.activity"(chatId: string, token: string | null): void;
  /** Sends one notification to this phone, to see that it arrives. */
  "link.push.test"(): void;
  /** Returns a sealed `{ probe: 1 }` card blob plus the 4-byte SHA-256 push-key fingerprint (never the raw key). */
  "link.push.sealTest"(): { sealed: string; fingerprint: string; aad: string; deviceId: string; serverId: string | null };
  // ---- Peer-to-peer WebRTC transport signaling ("peer-v1")
  "link.peer.config"(): { enabled: boolean; iceServers: { urls: string[]; username?: string; credential?: string }[]; iceTransportPolicy?: "all" | "relay"; maxChunkBytes: number; protocol: number };
  "link.peer.offer"(input: { type: "offer"; sdp: string; candidates?: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }[] }): { peerId: string; answer: { type: "answer"; sdp: string }; candidates: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }[]; done: boolean };
  "link.peer.candidate"(input: { peerId: string; candidates?: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }[]; done?: boolean }): { candidates: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }[]; done: boolean };
  "link.peer.close"(input: { peerId: string }): { closed: boolean };
  /** A bug report or feature request becomes an issue on the Botkins repo ("feedback-v1"). */
  /** With `diagnostics` (default true) the issue lists app, version, platform, Object ID and Device ID; false sends none of them. */
  "link.feedback.send"(report: { kind: "bug" | "feature"; title: string; body: string; app?: string; version?: string; platform?: string; diagnostics?: boolean; objectId?: string; deviceId?: string }): { number: number; url: string };
  // ---- Device access ("device-v1")
  /** What bots may use on this phone. The phone holds the switches; the computer offers bots the matching tools. */
  "link.device.sources"(sources: DeviceSources, policy?: unknown): void;
  "link.screenAssist"(input: unknown): {route:string; answer?:string};
  /** This phone's answer to one of `Parts.asks`. */
  "link.device.answer"(id: string, answer: DeviceAnswer): void;
  /** The file an ask sends along (a picture to save), as base64. Only for the phone the ask is addressed to, while it is open. */
  "link.device.file"(id: string): { name: string; data: string };
  /** Opt-in owner phone geofence transition ("geofences-v1"): carries only place label, enter/exit, and timestamp. */
  "link.device.geofence"(event: GeofenceEvent): GeofenceEventResult;
  // ---- Voice ("voice-v1")
  "link.voice.set"(patch: VoicePatch): void;
  /** Saves a provider's key on the computer (a string, or a saved credential), or removes it with null. It is never sent back. */
  "link.voice.key"(provider: VoiceKeyProvider, key: string | { $credential: string } | null): void;
  /** The models and voices a provider offers. For Azure, `model` is the model whose voices are wanted ("" is the standard voices); without it, the saved one. */
  "link.voice.options"(kind: "stt" | "tts" | "live", provider: string, model?: string): VoiceOptions;
  /** Speech to text on the computer's provider. `audio` is base64, at most about two minutes of 16 kHz WAV. */
  "link.voice.transcribe"(input: { audio: string; format: "wav" | "m4a" | "mp3" | "webm"; language?: string }): { text: string };
  /** Text to speech on the computer's provider: base64 audio to play. At most 4,000 characters; split long text by sentence. */
  "link.voice.speak"(input: { text: string; voice?: string; speed?: number; botId?: string }): { audio: string; format: "mp3" | "wav" };
  /** Local speech models ("local-voice-models-v1"). Install, cancel and remove are the owner's. */
  "link.voice.models.list"(): LocalVoiceModel[];
  "link.voice.models.plan"(id: string): { id: string; name: string; sizeBytes: number; destination: string; license: string; files: number; supported: boolean };
  /** Starts or resumes a download; progress is in the `voice` part (providers.local.models[].job). */
  "link.voice.models.install"(id: string): { jobId: string | null; installed?: boolean };
  "link.voice.models.status"(jobId: string): { jobId: string; model?: string; state: string; received?: number; total?: number; error?: string };
  "link.voice.models.cancel"(id: string): { canceled: boolean };
  "link.voice.models.remove"(id: string): { removed: boolean };
  /** base64 WAV: the verified sample before install, live synthesis after. */
  "link.voice.models.preview"(id: string, options?: { voice?: string }): { audio: string; format: "wav"; source: "sample" | "live" };
  /** Sets up a live voice session for a chat with a bot. `sdp` is this phone's WebRTC offer, for the providers that use WebRTC. */
  /**
   * `context` is what the phone says about itself for the voice: roughly where the person is, only
   * when Location is on in Device access. The computer adds the chat so far and what its app knows
   * (`backend.liveContext({ chatId, botId })` → `{ userName?, identity?, user? }`, each a string).
   */
  "link.voice.live"(input: { chatId: string; botId: string; provider?: LiveProvider; sdp?: string; context?: LiveContext; call?: true; delivery?: "steer" | "queue" | "interrupt"; /** "voice-place-v1" only (contracts/voice-place-v1.json). */ place?: "car" }): LiveSession & { tools: LiveTool[] };
  "link.voice.endLive"(id: string): void;
  /** Previews a live voice ("live-voice-preview-v1"): base64 audio for Gemini/OpenAI/ElevenLabs, or a short recv-only WebRTC session for Codex (`{ id, say }` to speak, `{ id, stop: true }` to close). */
  "link.voice.previewLive"(input: {
    provider?: LiveProvider;
    voice?: string;
    text?: string;
    sdp?: string;
    botId?: string;
    id?: string;
    say?: string;
    stop?: boolean;
  }): { kind: "audio"; audio: string; format: "mp3" | "wav" } | { kind: "webrtc"; id: string; sdp: string } | { ok: boolean };
  /** Hands the desktop a sign-in the phone finished, for an MCP server that signs in with OAuth. */
  "link.adoptMcpSignIn"(serverId: string, grant: { clientId: string; accessToken: string; refreshToken?: string; expiresIn?: number; scope?: string; redirectUri: string }): { status: string; tools: string[] };
  /** Starts a tool's OAuth sign-in for the phone's own browser (capability "startMcpSignIn"): the page to open and the app address it comes back to. */
  "link.startMcpSignIn"(serverId: string): { url: string; redirect: string; code?: string; expiresIn?: number };
  /**
   * The address the phone's browser came back to. Answers the tool's sign-in state once the computer keeps the tokens.
   * After a start that gave a `code` (Microsoft Entra), the address is "" and this waits a short while for the computer to see the
   * sign-in done: `{ pending: true }` means it hasn't yet, so ask again.
   */
  "link.finishMcpSignIn"(serverId: string, address: string): McpAuth | { pending: true } | undefined;
  // ---- The wiki. Paths are relative to the wiki and use "/". Every change bumps revs.wiki.
  wikiTree(): WikiTree;
  /** What an export of the whole wiki, or of one page and the pages around it, would hold. Needs "files-v1". */
  wikiExportPlan(request: { scope: "all" | "project" | "page"; path?: string }): WikiExportPlan;
  /** The export as a file: a zip of Markdown, one web page, or a PDF. At most 4 MB. Needs "files-v1". */
  exportWikiFile(request: { format: WikiExportFormat; paths: string[]; title?: string; everything?: boolean }): SharedFile;
  /** One page with its text. Also reads "index.md" (the catalog) and "log.md" (the change log). */
  wikiPage(path: string): WikiPage;
  /**
   * Saves a page's Markdown. With `base`, fails with a message containing "changed while you were editing"
   * when the page changed since it was read; save again without `base` to overwrite.
   */
  saveWikiPage(path: string, content: string, base?: string): WikiPage;
  /** A new page from the folder's template ("" is the top of the wiki). Returns its path. */
  createWikiPage(input: { folder: string; title: string }): string;
  /** A new section, or a folder inside `parent`. The name becomes a lower-case folder name. Returns its path. */
  createWikiFolder(input: { parent: string; name: string }): string;
  /** Moves or renames a page or a folder. Links to the moved pages follow. Returns the new path. */
  moveWiki(from: string, to: string): string;
  /** Removes a page, or a folder with everything in it. Removed pages are kept in the wiki folder's .trash. */
  deleteWiki(path: string): void;
  searchWiki(query: string): { path: string; title: string; snippet: string }[];
  wikiHistory(path: string): WikiVersion[];
  /** The Markdown of an earlier version. */
  wikiVersion(path: string, id: string): string;
  restoreWikiVersion(path: string, id: string): WikiPage;
};

/** A wiki page as the Wiki section lists it (desktop/wiki.mjs). Paths use "/" and are relative to the wiki. */
export type WikiPageInfo = {
  /** Such as "projects/website.md". The path stays the same when the title changes. */
  path: string;
  /** The page's first "# " heading, or a title made from its file name. */
  title: string;
  /** Its first sentence, for lists. May be empty. */
  summary: string;
  updatedAt: number;
  /** Paths of the pages this page links to, and of the pages that link to it. */
  links: string[];
  backlinks: string[];
  /** Links on this page to pages that don't exist yet. */
  missing: { path: string; label: string }[];
  /** True for a section's _template.md, the outline its new pages start from. */
  template?: boolean;
};
export type WikiTree = {
  /** Every folder, including empty ones and sub-folders: "projects", "projects/archive". A top-level folder is a section. */
  folders: string[];
  /** Every page, including the guide and the templates. index.md and log.md are not listed. */
  pages: WikiPageInfo[];
  /** The path of the guide page, "WIKI.md". It can be edited but not moved or removed. */
  guide: string;
  revision: number;
  /** Project records that have no wiki page yet. */
  suggested: { projects: { id: string; name: string }[] };
};
export type WikiPage = WikiPageInfo & {
  /** The page's Markdown. */
  content: string;
  /** Identifies this text. Pass it back when saving so a change made meanwhile isn't overwritten. */
  base: string;
  /** How many earlier versions are kept. */
  versions: number;
  /** The project record with this page's name, when the page is in projects/. */
  record?: { kind: "project"; id: string; name: string };
  /** True for index.md and log.md, which Botkins writes. They can't be edited. */
  generated?: boolean;
};
/** An earlier version: the page as it was until `by` changed it at `time`. */
export type WikiVersion = { id: string; time: number; by: string };

/** The files of a bot's profile, in the order the computer lists them (desktop/bot-profile-files.mjs). */
export type BotProfileFileName = "AGENTS.md" | "USER.md" | "IDENTITY.md" | "PERSONALITY.md" | "TOOLS.md" | "PROACTIVE_PREFERENCES.md";
/** A bot's profile files as `botProfile` answers them: each with what it is for, its text, and a sentence when it can't be read. */
export type BotProfileFiles = { maxBytes?: number; files: { file: BotProfileFileName; purpose: string; text: string; error?: string }[] };
/** A bot's compiled voice context digest (desktop/voice-context.mjs). */
export type BotVoiceContext = {
  body: string;
  generatedAt: string | null;
  formatVersion: number | null;
  bytes: number;
  maxBytes: number;
  stale: boolean;
  building: boolean;
  sourceKeys: string[];
  lastError: string | null;
};

/** A pattern of friction a bot noted and has not reviewed yet (the computer's desktop/hill-climber.mjs). */
export type LearningPattern = { key: string; kind: "correction" | "preference" | "tool_failure" | "error"; count: number; chats: string[]; first: string; last: string; samples: string[]; rule?: boolean; costly?: boolean };
/** A change a bot made to improve, with its verdict: keep, revert or wait while it is watched; kept or reverted once decided. */
export type LearningChange = { id: string; at: string; target: string; change: string; undo?: string; scope: "own" | "shared"; verdict: "keep" | "revert" | "wait" | "kept" | "reverted"; reason?: string; note?: string };
/** One registered upkeep pass and its status for a bot. */
export type UpkeepPassInfo = { id: string; scopes: ("bot" | "owner")[]; cadence: string; enabled: boolean; lastRun: string | null };
/** A currently running upkeep pass. */
export type UpkeepActiveRun = { passId: string; botId: string | null; startedAt: string; trigger: string };
/** One summarized change in a promoted upkeep run. */
export type UpkeepRunChange = { target: string; op: string; summary: string };
/** One file target touched by an upkeep run. */
export type UpkeepRunTarget = { path: string; op: string; created: boolean };
/** One entry in the background upkeep ledger as returned to the Learning inspector. */
export type UpkeepRun = {
  promoteId: string;
  runId: string;
  passId: string;
  botId: string | null;
  scope: string;
  at: string;
  status: string;
  reason: string | null;
  summary: string;
  model: string;
  cost: number;
  recovered: boolean;
  undone: boolean;
  canUndo: boolean;
  changes: UpkeepRunChange[];
  targets: UpkeepRunTarget[];
};
/** Full upkeep status and recent runs for a bot or the owner scope (`upkeepRuns`). */
export type UpkeepRunsView = {
  scope: string;
  botId: string | null;
  enabled: boolean;
  globalEnabled: boolean;
  botEnabled: boolean;
  onBattery: boolean;
  running: boolean;
  activePass: UpkeepActiveRun | null;
  dailySpendUsd: number;
  quietRunsToday: number;
  quietMaxPerDay: number;
  upkeepModel: ModelChoice | null;
  passes: UpkeepPassInfo[];
  runs: UpkeepRun[];
};
/** Result of `upkeepUndo(promoteId)`. */
export type UpkeepUndoResult = { ok: boolean; promoteId?: string; restored?: string[]; revertedOps?: number; reason?: string };
/** Result of `upkeepStop(botId?)`. */
export type UpkeepStopResult = { stopped: { passId: string; botId: string | null }[]; id?: string; name?: string };
/** A content-free repair thread record (the computer's desktop/hill-climber.mjs). */
export type RepairThread = {
  id: string;
  label: string;
  openedAt: string;
  status: string;
  closedAt?: string;
  changed?: string;
  source?: { type: string; chatId?: string; message?: number; messageTime?: number }[];
};
/** A bot's self-improvement and background upkeep view, as `botLearning` answers it. */
export type BotLearning = {
  id: string;
  name: string;
  on: boolean;
  report: boolean;
  hostOn: boolean;
  running: boolean;
  turns30: number;
  /** Changes one review may make (1 to 10), and whose number it is. Missing on an older computer. */
  maxChanges?: number;
  maxChangesFrom?: "bot" | "computer" | "default";
  learnedSkills?: LearnedSkill[];
  pending: LearningPattern[];
  open: LearningChange[];
  recent: LearningChange[];
  /** The on-demand learning history with Undo, newest first (src/shared/learningConsent.ts). Older computers leave it out. */
  history?: LearningHistoryEntry[];
  /** Suggestions kept in the history while learning updates are quiet. */
  proposals?: KeptProposal[];
  lastRetro?: { at: string; mode: "quick" | "full"; reasons: string[]; status: string; changes?: number; error?: string };
  reviewedThrough?: string;
  /** Background upkeep fields ("upkeep-v1"). */
  upkeep?: boolean;
  upkeepHostOn?: boolean;
  passes?: Record<string, false>;
  upkeepRunning?: boolean;
  upkeepActivePass?: UpkeepActiveRun | null;
  upkeepOnBattery?: boolean;
  /** What background upkeep spent today, in USD at API rates. */
  upkeepSpendToday?: number;
  upkeepRuns?: UpkeepRun[];
  upkeepPasses?: UpkeepPassInfo[];
  openRepairs?: RepairThread[];
  repairs?: RepairThread[];
};
/** A §4.2 provenance reference attached to a learned skill's measure.evidence. */
export type SkillEvidenceSource =
  | { type: "chat"; chatId: string; message: number; messageTime: number; botId: string; runId?: string }
  | { type: "tool"; tool: string; evidenceId: string; at: number }
  | { type: "import"; importId: string; provider: "summary" | "chatgpt" | "claude" | "gemini" | "mail" | "calendar"; file?: string; line?: number }
  | { type: "legacy"; file: "MEMORY.md" | "USER.md" | "AGENTS.md" | "IDENTITY.md" | "proactive.instructions"; line: number; botId: string }
  | { type: "derived"; from: string[] };
/** Measurement metadata stored on bot.learnedSkills[i].measure (§4, §9). */
export type SkillMeasure = {
  evidence: SkillEvidenceSource[];
  proxy: string;
  successCriterion: string;
  windowDays: number;
  reviewAfter: string;
  status: "trial" | "kept" | "retired";
  rationale: string;
};
/** Proxy-metric trend computed from Hill Climber's friction ledger. */
export type SkillTrend = {
  verdict: "keep" | "revert" | "wait";
  reason: string;
  metric: "watched" | "friction";
  beforeRate: number | null;
  afterRate: number | null;
  beforeCount: number;
  afterCount: number;
  beforeTurns: number;
  afterTurns: number;
  minTurns: number;
  summary: string;
};
/** Resolved evidence link for the Learning inspector (clickable when the owner chat message still exists). */
export type SkillEvidenceLink =
  | {
      type: "chat";
      chatId: string;
      chatTitle?: string;
      message: number;
      messageTime: number;
      botId: string;
      runId?: string;
      available: boolean;
      status?: string;
    }
  | {
      type: "tool" | "import" | "legacy" | "derived";
      label: string;
      available: false;
    };
/** A skill a bot's self-improvement wrote for itself, with measurement metadata, trend and evidence links. */
export type LearnedSkill = {
  name: string;
  description: string;
  instructions: string;
  at?: string;
  updatedAt?: string;
  measure?: SkillMeasure;
  trend?: SkillTrend;
  evidenceLinks?: SkillEvidenceLink[];
  nextReview?: string | null;
  verdict?: "watching" | "kept" | "reverted";
  changeId?: string;
};
/** The computer's learning policy ("learning-policy-v1", desktop/learning-policy.mjs), as `learningPolicy` answers it. */
export type LearningConsent = "unset" | "skipped" | "yes" | "no" | "legacy";
export type LearningReceipt = {
  id: string;
  at: string;
  kind: "migrate" | "setup" | "learn" | "showUpdates" | "agent" | "quiet-update";
  from?: LearningConsent;
  to?: LearningConsent | boolean;
  on?: boolean;
  botId?: string;
  revision?: number;
  update?: string;
  count?: number;
  changeIds?: string[];
};
export type LearningPolicyView =
  | { v: 1; available: false; recovery?: { reason: "unreadable" | "malformed" | "unsupported"; at: string; message: string } }
  | {
      v: 1;
      available: true;
      revision: number;
      consent: { state: LearningConsent; at?: string; source?: "setup" | "settings" | "migration" };
      /** Show the setup question only while this is true; another device's answer clears it everywhere. */
      needsAnswer: boolean;
      /** The computer's effective switch: consent yes, or a legacy install that was on. */
      on: boolean;
      /** Show learning updates (off by default): routine learning reports stay in history when off. */
      showUpdates: boolean;
      agents: { id: string; on: boolean; learning: boolean }[];
      receipts: LearningReceipt[];
    };
/** One write to the learning policy. Send a new requestId per intent and reuse it for retries, always with the revision it was made against. A setup answer goes alone. */
export type LearningPolicyChange = {
  requestId: string;
  expectedRevision: number;
  setup?: "yes" | "no" | "skip" | "skipped";
  /** The first agent of a setup answer. */
  botId?: string;
  learn?: boolean;
  showUpdates?: boolean;
  agent?: { botId: string; on: boolean };
};
export type LearningPolicyResult = { applied: boolean; reason?: "retry" | "answered" | "conflict"; revision?: number; view: LearningPolicyView };
/** What setBotLearning changes: only what it names. maxChanges null goes back to the default. */
export type LearningPatch = {
  on?: boolean;
  report?: boolean;
  maxChanges?: number | null;
  upkeep?: boolean;
  passes?: Record<string, boolean>;
  forgetSkill?: string;
  keepSkill?: string;
  retireSkill?: string;
  restoreSkill?: string;
  reset?: true;
  /** Takes back one learned change (sent alone); refused when what it added was changed since. Needs `history` in the view. */
  undo?: string;
};
export type { HistoryEntry as LearningHistoryEntry, KeptProposal } from "../../../desktop/src/shared/learningConsent";

/** One side of a model-switch divider: the choice and its label as the model picker names it. */
export type ModelSwitchSide = { model: string; provider?: string; reasoningEffort?: string; label: string };

/** Tiered personal memory types ("continuity-v1", desktop/memory-tier.mjs). */
export type MemoryKind = "world" | "experience" | "opinion" | "rule" | "reflection" | "episode" | "person";
export type MemorySensitivity = "normal" | "sensitive";
export type MemoryTombstone = { at: number; by: string; reason: "forget" | "erased"; textDroppedAt?: number };
export type MemorySourceView = {
  type: string;
  status: "found" | "missing";
  chatId?: string;
  chatTitle?: string;
  message?: number;
  messageTime?: number;
  botId?: string;
  excerpt?: string;
  file?: string;
  line?: number;
  provider?: string;
  importId?: string;
  from?: string[];
  note?: string;
};
export type MemoryHistoryEntry = {
  id: string;
  store: "bank" | "daily" | "people";
  kind: MemoryKind;
  text: string;
  confidence: number;
  sensitivity: MemorySensitivity;
  by?: string;
  bots?: string[];
  day?: string;
  createdAt: number;
  updatedAt: number;
  status: "live" | "forgotten" | "superseded" | "erased";
  canUndo: boolean;
  tombstone?: MemoryTombstone;
  supersedes?: string[];
  supersededBy?: string;
  source: MemorySourceView;
};
export type MemoryHistoryOptions = {
  query?: string;
  kind?: string;
  includeDaily?: boolean;
  includeForgotten?: boolean;
  includeSuperseded?: boolean;
  limit?: number;
};
export type MemoryHistoryView = {
  botId: string;
  total: number;
  entries: MemoryHistoryEntry[];
};
export type MemorySearchOptions = {
  query?: string;
  kind?: string;
  since?: string | number;
  until?: string | number;
  includeDaily?: boolean;
  includeSensitive?: boolean;
  limit?: number;
};
export type MemorySearchEntry = {
  id: string;
  store: "bank" | "daily" | "people";
  kind: MemoryKind;
  text: string;
  confidence: number;
  sensitivity: MemorySensitivity;
  day?: string;
  createdAt: number;
  updatedAt: number;
  source: MemorySourceView;
};
export type MemorySearchView = {
  note: string;
  query: string;
  mode: "fts" | "scan";
  count: number;
  entries: MemorySearchEntry[];
};
export type MemoryExplainOptions = {
  id?: string;
  query?: string;
  limit?: number;
};
export type MemoryExplainStep = {
  id: string;
  store: "bank" | "daily";
  kind: MemoryKind;
  text: string;
  confidence: number;
  sensitivity: MemorySensitivity;
  by?: string;
  createdAt: number;
  updatedAt: number;
  source: MemorySourceView;
  supersedes?: string[];
  supersededBy?: string;
  tombstone?: MemoryTombstone;
};
export type MemoryExplainEntry = {
  id: string;
  store: "bank" | "daily";
  kind: MemoryKind;
  text: string;
  status: "live" | "forget" | "superseded" | "erased";
  confidence: number;
  sensitivity: MemorySensitivity;
  by?: string;
  bots?: string[];
  day?: string;
  createdAt: number;
  updatedAt: number;
  source: MemorySourceView;
  chain: MemoryExplainStep[];
};
export type MemoryExplainView = {
  note: string;
  query: string;
  count: number;
  entries: MemoryExplainEntry[];
};
export type MemoryForgetResult = {
  ok: true;
  id: string;
  tombstone?: MemoryTombstone;
  alreadyForgotten?: boolean;
};
export type MemoryUndoForgetResult = {
  ok: true;
  entry: { id: string; text: string; kind: MemoryKind };
};
export type MemoryEraseResult = {
  ok: true;
  erasedIds?: string[];
  erasedId?: string;
  erasedCount?: number;
  restartedChats?: number;
};
export type MemoryImportConnectorsStatus = {
  available: boolean;
  mail: string[];
  calendar: string[];
  blockedByBackgroundSync: string[];
  modelLabel?: string;
};
export type MemoryImportUploadChunk = {
  uploadId: string;
  name: string;
  offset: number;
  data: string;
  last?: boolean;
};
export type MemoryImportUploadChunkResult = {
  uploadId: string;
  name: string;
  size: number;
  done: boolean;
};
export type MemoryImportParseInput =
  | { mode: "summary"; text: string; filename?: string; operationId?: string; background?: boolean }
  | { mode: "zip"; uploadId: string; provider?: "auto" | "chatgpt" | "claude" | "gemini"; operationId?: string; background?: boolean }
  | { mode: "connectors"; days?: number; operationId?: string; background?: boolean };
export type MemoryImportPendingResult = {
  pending: true;
  operationId: string;
  botId: string;
};
export type MemoryImportStatusResult = {
  status: "running" | "ready" | "error" | "cancelled" | "missing";
  operationId: string;
  result?: MemoryImportParseResult;
  error?: string;
};
export type MemoryImportCandidateView = {
  id: string;
  group: "facts" | "people" | "preferences" | "projects";
  kind: "world" | "experience" | "opinion" | "rule" | "person";
  text: string;
  confidence: number;
  sensitivity: "normal";
  source: {
    type: "import";
    importId: string;
    provider: "summary" | "chatgpt" | "claude" | "gemini" | "mail" | "calendar";
    file?: string;
    line?: number;
  };
  person?: { name: string; slug: string; relation?: string; aliases?: string[] };
  domain?: string;
};
export type MemoryImportStats = {
  chunksProcessed: number;
  totalExtracted: number;
  filteredGuard: number;
  filteredSensitive: number;
  filteredErased: number;
  filteredDuplicate: number;
  entriesScanned?: number;
  itemsScanned?: number;
  bytesRead?: number;
  connectorsUsed?: string[];
};
export type MemoryImportConnectorError = {
  connector: string;
  message: string;
};
export type MemoryImportParseResult = {
  importId: string;
  botId: string;
  mode: "summary" | "zip" | "connectors";
  provider: "summary" | "chatgpt" | "claude" | "gemini" | "mail" | "calendar" | "connectors";
  detectedProvider?: "chatgpt" | "claude" | "gemini" | "unknown";
  ambiguousProvider?: boolean;
  filename?: string;
  uploadId?: string;
  noConnectorsAvailable?: boolean;
  emptyReason?: string;
  connectorErrors?: MemoryImportConnectorError[];
  stats: MemoryImportStats;
  candidates: MemoryImportCandidateView[];
};
export type MemoryImportConfirmResult = {
  ok: true;
  importId: string;
  savedBank: number;
  savedPeople: number;
  duplicates: number;
  rejected: number;
  savedIds: string[];
};

/** Owner relationships graph types ("people-graph-v1", desktop/people-graph.mjs). */
export type PeopleEntityKind = "person" | "group";
export type PeopleClosenessTier = "Close" | "Regular" | "Occasional";
export type PeopleListOptions = { kind?: PeopleEntityKind | "all"; query?: string; botId?: string };
export type PersonSummary = {
  kind: PeopleEntityKind;
  slug: string;
  name: string;
  aliases: string[];
  relation: string;
  isChild: boolean;
  summary: string;
  lastSeen: number;
  mentionCount: number;
  closeness: number;
  closenessTier: PeopleClosenessTier;
  factCount: number;
  bots: string[];
};
export type PeopleListView = {
  total: number;
  peopleCount: number;
  groupsCount: number;
  items: PersonSummary[];
};
export type PersonFact = {
  id: string;
  kind: PeopleEntityKind;
  text: string;
  confidence: number;
  sensitivity: MemorySensitivity;
  by?: string;
  bots: string[];
  createdAt: number;
  updatedAt: number;
  observedAt?: number;
  supersedes?: string[];
  source: MemorySourceView;
};
export type PersonPage = {
  found: boolean;
  note: string;
  kind?: PeopleEntityKind;
  slug?: string;
  name?: string;
  aliases?: string[];
  relation?: string;
  isChild?: boolean;
  summary?: string;
  lastSeen?: number;
  mentionCount?: number;
  closeness?: number;
  closenessTier?: PeopleClosenessTier;
  bots?: string[];
  markdown?: string;
  facts?: PersonFact[];
  forgottenFacts?: { id: string; text: string; forgottenAt: number; bots: string[] }[];
};
export type PeopleSearchOptions = { query?: string; kind?: PeopleEntityKind | "all"; limit?: number };
export type PeopleSearchView = {
  note: string;
  total: number;
  results: (PersonSummary & { matchingFacts: { id: string; text: string; confidence: number; sensitivity: MemorySensitivity }[] })[];
};
export type PeopleSaveInput = {
  kind?: PeopleEntityKind;
  slug?: string;
  name?: string;
  aliases?: string[];
  relation?: string;
  isChild?: boolean;
  summary?: string;
  fact?: string;
  replaces?: string;
  confidence?: number;
  sensitivity?: MemorySensitivity;
  botId?: string;
  bots?: string[];
};
export type PeopleSaveResult = {
  ok: true;
  created: boolean;
  kind: PeopleEntityKind;
  slug: string;
};
