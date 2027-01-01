import type { DockSetting } from "./shared/dock";
import type { HistoryEntry as LearningHistoryEntry, KeptProposal } from "./shared/learningConsent";
import type { AppAccount, MailProvider, MailSettings } from "./shared/appAccounts";
import type { WalletProfile } from "./shared/walletProfile";
import type { ProviderCliRequest, ProviderCliScan } from "./shared/providerCli";
import type { FollowingPart, ImprovementCommand, ImprovementMutationResult, ImprovementQuery, ImprovementReadResult } from "./shared/improvement";
import type { OrchestrationPreview, OrchestrationPreviewInput, OrchestrationRule } from "./shared/orchestrationRules";
import type { MarketPersonality, PersonalityAction, PersonalityLibrary } from "./shared/personalities";
import type { Hook, HookEvent, HookInput, HookRun, HookTestResult, MarketHookListing, MarketHookPreview } from "./shared/hooks";
export type { MarketPersonality, Personality, PersonalityAction, PersonalityLibrary } from "./shared/personalities";
import type { ProactiveAction, ProactiveAlert } from "./shared/proactiveCard";
export type { ProactiveAlert } from "./shared/proactiveCard";
import type { PageScreen, PageVersion } from "./shared/pagePreview";
import type { ChatGoal, ChatGoalChange } from "./shared/chatGoal";
import type { WidgetDraft, WidgetReceipt, WidgetSave } from "./shared/homeWidgets";
import type { ShopWalletAction, ShopWalletStatus } from "./shared/shopWallet";
import type {
  ExternalAgentDetail,
  ExternalAgentsOverview,
  ExternalAuditEvent,
  ExternalCreatedInvitation,
  ExternalIssuedCredential,
  ExternalPolicyPartial,
  ExternalRole,
  ExternalSetupPrefs,
} from "./shared/externalAgents";
export type {
  ExternalAgentDetail,
  ExternalAgentsOverview,
  ExternalAuditEvent,
  ExternalCreatedInvitation,
  ExternalIssuedCredential,
  ExternalPolicyPartial,
  ExternalRole,
  ExternalSetupPrefs,
} from "./shared/externalAgents";
import type { PipelineStage, StageHistoryEntry, TaskGate, TaskPipeline } from "./shared/taskPipelines";
import type { ChannelWorkCalls, ProjectChannel } from "./shared/channel";
import type { GuestLink, GuestLinks, GuestPatch, GuestPreview, MadeGuestLink } from "./shared/guests";
import type { NotebookInput, NotebookNote, NotebookPage, NotebookQuery } from "./shared/projectNotebook";
export type { NotebookInput, NotebookKind, NotebookNote, NotebookPage, NotebookQuery } from "./shared/projectNotebook";
import type { TaskMessageFields } from "./shared/taskChatCard";
export type { PipelineStage, StageHistoryEntry, TaskGate, TaskPipeline } from "./shared/taskPipelines";
import type { A2uiRecipeEnvelope, MarketRecipeDraftPreview, MarketRecipeDraftInstallOptions, MarketRecipeDraftInstallResult } from "./shared/recipeDrafts";
export type { A2uiRecipeEnvelope, MarketRecipeDraftPreview, MarketRecipeDraftInstallOptions, MarketRecipeDraftInstallResult } from "./shared/recipeDrafts";
import type { ProviderResetCredit, ProviderResetCredits, ResetCreditOutcome } from "./shared/resetCredits";
export type { ProviderResetCredit, ProviderResetCredits, ResetCreditOutcome } from "./shared/resetCredits";
import type {
  ConnectorCapLevel,
  ConnectorScopeLevel,
  OtpHandleMeta,
  PermissionsOverview,
  RecipientAuditEntry,
  RecipientGrant,
  RoutineScopeSummary,
  ScopeConnectorItem,
  SpaceScopeSummary,
} from "./shared/permissions";
export type {
  ConnectorCapLevel,
  ConnectorScopeLevel,
  OtpHandleMeta,
  PermissionsOverview,
  RecipientAuditEntry,
  RecipientGrant,
  RoutineScopeSummary,
  ScopeConnectorItem,
  SpaceScopeSummary,
} from "./shared/permissions";
import type { AgentCall } from "./shared/agentCalls";
import type { CoordinatorSetting, DecisionModel, DecisionModelEntry, DecisionSensitivity, ProjectBrief, ProjectCard, RoutedTrace, RoutingTest } from "./shared/projectCoordinator";
export type { CoordinatorSetting, DecisionModel, DecisionModelEntry, DecisionSensitivity, ProjectBrief, ProjectCard, RoutedTrace, RoutingTest } from "./shared/projectCoordinator";
import type { RouteStep, RouterModelEdit, RouterRun, RouterSetting, RouterStatus, RouterTrace, TurnMode } from "./shared/modelRouter";
export type { RouterSetting, RouterStatus, RouterTrace } from "./shared/modelRouter";
import type { ChildWorkDetailView, ChildWorkRow, ChildWorkStepView, RequestWorker } from "./shared/childWork";
import type { RoutineRunDetail, RoutineRunList } from "./shared/routineRuns";
import type { FileListing, FilePlace } from "./shared/fileTree";
import type { AskLink, AskOption, AskQuestion, AskSection, Risk } from "./shared/askCard";
import type { ImageGen, ImageSettings, ImageSettingsPatch, ImageTestResult } from "./shared/imageGen";
import type { Calls, ScreenFrame, ScreenInfo, ScreenInput } from "../desktop/remote/client/types";
import type { CallToolResult, ReadResourceResult } from "@modelcontextprotocol/client";
import type { SpaceContent, SpaceNotify, SpaceShareInput, SpaceStart, SpaceSummary } from "./spaces";
import type { HotMessage } from "./hotState";
import type { ProtonCalls, ProtonStatusFields } from "./proton-pass";
import type { SyncedChatDisplay } from "../desktop/link/settings-sync.mjs";
/** Explicit bot scope for installing a new skill or tool ("install-bots-v1"): "all" (including future bots) or chosen bot IDs. */
export type InstallBotsScope = "all" | string[];
/** `hostId`: the computer in use when it was picked; the upload goes there or nowhere (desktop/remote-dialogs.mjs). */
export type SkillUpload = { filename: string; data: string; replace?: string[]; bots?: InstallBotsScope; hostId?: string };
export type SkillImportResult = { added: string[]; conflicts: string[] };
/** Where a marketplace's skill comes from: its repository at a pinned commit, its license and who wrote it. */
export type SkillSource = { author: string; license: string; repo: string; commit: string; path: string; url: string; pack?: string };
export type CatalogPreview = { name: string; description: string; text: string; token: string; installed?: string; /** Where a marketplace's skill comes from. */ source?: SkillSource; /** The skill's files, its license among them. */ files?: string[] };
/** Marketplace format version 2 ("marketplace-v2-v1", desktop/catalog-v2.mjs). */
export type MarketSkillTools = "shell" | "node" | "python" | "browser" | "network";
export type MarketSkillListing = {
  id: string; kind: "skill"; name: string; version: string; summary: string; category?: string; categoryName?: string; author?: string;
  license: string; requires: { tools: MarketSkillTools[]; optional: MarketSkillTools[] }; hasPreview: boolean;
  marketplace: string; marketplaceName: string; commit: string;
  installed?: { shared?: { version: string; commit: string }; bots: { id: string; name: string; version: string }[] };
  update?: boolean; warnings: string[];
};
export type MarketPackListing = { id: string; kind: "pack"; name: string; version: string; summary: string; skills: string[]; plugins: string[]; marketplace: string; marketplaceName: string; commit: string };
export type MarketTemplateListing = MarketAgent & { kind: "template"; format: 3; commit: string; requires?: { skills?: string[]; packs?: string[]; plugins?: string[] }; routines?: number };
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

export type MarketCatalog = { skills: MarketSkillListing[]; packs: MarketPackListing[]; templates: MarketTemplateListing[]; hooks?: MarketHookListing[]; errors?: { marketplace: string; error: string }[] };
export type MarketSkillReview = CatalogPreview & {
  source: SkillSource & { catalog: string; version: string };
  files: string[]; executable: string[]; size: number; listing: MarketSkillListing;
  update?: { from: string; to: string; added: string[]; changed: string[]; removed: string[] };
};
export type MarketPluginReview = { id: string; name: string; version?: string; description?: string; revision: string; contents?: { mcpServers?: { name: string; kind: string; url?: string; command?: string; args?: string[] }[]; hooks?: { event?: string; command?: string }[] }; warnings?: string[]; installed?: { bots: "all" | string[]; enabled: boolean; revision?: string; matchesRevision?: boolean } };
export type MarketPackReview = { id: string; name: string; version: string; summary: string; marketplaceName: string; commit: string; token: string; skills: MarketSkillReview[]; plugins: MarketPluginReview[] };
export type MarketRoutineReview = { name: string; instructions: string; cadence: NonNullable<AgentTemplateBundle["routines"]>[number]["cadence"]; active: boolean };
export type MarketTemplateReview = {
  id: string; token: string; commit: string; marketplaceName: string; version: string; name: string; role: string; summary: string; instructions: string; look?: MarketAgent["look"];
  packs: { name: string; version: string; summary: string }[]; skills: MarketSkillReview[]; privateSkills: { name: string; description: string; instructions: string }[];
  plugins: MarketPluginReview[]; routines: MarketRoutineReview[];
};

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

export type Bot = {
  fastMode?: FastMode;
  /** The member who made this bot, absent for the owner. */
  createdBy?: string;
  id: string;
  name: string;
  role: string;
  instructions: string;
  bundle?: AgentTemplateBundle;
  clarificationInstructions?: string;
  /** The Botkin this bot is drawn as (src/botkins.ts). Every bot has one; phones show the same. */
  look?: BotLook;
  model?: ModelChoice;
  /** This bot's own backup model ("model-failover-v1"), before Settings' Backup model. */
  backupModel?: ModelChoice;
  /** Skills (by name) and MCP servers (by id) from Settings that this bot leaves out. */
  skillsOff?: string[];
  catalogSkills?: { name: string; description: string }[];
  mcpOff?: string[];
  /** false keeps this bot out of Teamwork: it neither asks teammates nor is asked. */
  teamwork?: boolean;
  /** Self-improvement (desktop/hill-climber.mjs) and background upkeep (desktop/upkeep.mjs): only overrides are kept; on is the default. */
  learning?: { on?: false; report?: false; maxChanges?: number; protectedSkills?: string[]; upkeep?: false; passes?: Record<string, false> };
  /** Per-bot continuity bank sharing override ("continuity-v1"): "on", "off", or null/omitted to follow host preference. */
  continuityShare?: "on" | "off" | null;
  /** Skills this bot's self-improvement wrote for itself: in its sessions only, never in a template or a copy. */
  learnedSkills?: { name: string; description: string; instructions: string; at?: string }[];
  /** From earlier versions (a Lottie face and a silhouette). Still in the file; nothing draws them. */
  face?: string;
  avatar?: unknown;
  /** A short "About" line shown on the bot page. */
  summary?: string;
  pinned?: boolean;
  hidden?: boolean;
  sectionId?: string | null;
  /** The projects this bot may use when Settings › Access isn't global (desktop/access.mjs). */
  access?: BotAccessGrant;
  /** The existing agent this bot was made from (ImportableAgent). The bot is a copy of it. */
  origin?: { provider: string; agent: string; file?: string };
  /** The starter this bot was made from (desktop/starters.mjs), kept after a rename. */
  starter?: string;
  /** Made from a starter that should be offered the Proactive agent (desktop/starters.mjs). */
  suggestProactive?: boolean;
  /** A voice of this bot's own ("bot-voice-v1"). A field it leaves out is the same as Settings › Voice. */
  voice?: BotVoice;
  /** Optional per-agent message bubble color (#rrggbb) used when agent messages render as bubbles. */
  bubbleColor?: string;
  /** Unified multi-host mode: which computer owns this bot ("local" or remote host id). */
  hostId?: string;
  hostAllBots?: boolean;
  hostName?: string;
  hostMember?: boolean;
  hostTeam?: string;
};
/**
 * An agent the person already has with a model provider (for Copilot, ~/.copilot/agents), as the
 * bot Botkins would make of it.
 */
export type ImportableAgent = {
  key: string;
  provider: string;
  providerName: string;
  /** The agent's own name, such as "backend-development". */
  agent: string;
  name: string;
  role: string;
  summary: string;
  instructions: string;
  model?: ModelChoice;
  modelName?: string;
  /** The model the agent names when this account doesn't have it. The bot then uses the default model. */
  missingModel?: string;
  file?: string;
  /** The agent names its own tools or MCP servers; the bot uses Botkins' settings instead. */
  ownTools: boolean;
  /** A bot was already made of this agent. */
  added: boolean;
  /** Why this agent can't become a bot. */
  problem?: string;
};
/** One of the design kit's characters in one of its 7 palettes, by id: { head: "clover", palette: "original" }. */
/** A bot's eyes at rest. "oval" is each character's own and is not saved. */
export type LookEyes = "oval" | "button" | "smile" | "sleepy" | "wink" | "curious";
/**
 * A bot's look: a character in a kit palette, or in "custom" colors [shell, accent, faceplate,
 * eyes] ("#rrggbb"), with its eyes (desktop/looks.mjs).
 */
export type BotLook = { head: string; palette: string; eyes?: LookEyes; colors?: [string, string, string, string] };
export type Section = { id: string; name: string };
/** A chat section's rules ("chat-section-filters-v1"): chats whose title or messages hold a keyword, and/or with one of these bots, show in it too. */
export type ChatSectionFilters = { keywords?: string[]; botIds?: string[] };
/** A section on the Threads page, with its rules when it has any. */
export type ChatSection = Section & { filters?: ChatSectionFilters };
export type Attachment = {
  name: string;
  path: string;
  kind?: "file" | "directory";
};
export type DocumentGuard = { hostId: string; unified: boolean; selection: number };
export type ArtifactKind = "folder" | "file" | "image" | "audio" | "video";
export type ArtifactSource = "tool" | "media" | "upload" | "export" | "claude";
export type Artifact = {
  id: string;
  botId: string;
  chatId?: string;
  chatTitle?: string;
  messageIndex?: number;
  path: string;
  name: string;
  kind: ArtifactKind;
  mime: string;
  size: number | null;
  /** Current file version, independent of the message time. Absent on older hosts. */
  version?: string;
  time: number;
  source: ArtifactSource;
  /** How many versions of a page the computer keeps ("page-preview-v1", shared/pagePreview.ts). Absent when it keeps none. */
  pageVersions?: number;
  /** External URL for published Claude artifacts (private on claude.ai). */
  url?: string;
};
/** A record named in a message with "#" (a project, a wiki page, or a file in the bot's workspace). */
export type Mention =
  | { kind: "label"; id: string; label: string } // Display only, for older messages.
  | { kind: "project"; id: string; label: string }
  | { kind: "task"; id: string; label: string; taskKind?: TaskKind; status?: TaskStatus | "archived" }
  /** `path` is a file's full path, or a wiki page's path inside the wiki, such as "projects/website.md". */
  | { kind: "file" | "wiki"; path: string; label: string }
  /** An item from Today being discussed. The message keeps its text, so its card shows after the item is cleared. */
  | { kind: "board"; id: string; label: string; board?: "feed" | "idea" | "goal"; body?: string; links?: { url: string; title?: string }[] };
/** What the composer sends for a mention; the main process checks it and fills in the label. */
export type MentionInput = { kind: "project" | "board" | "task"; id: string } | { kind: "file" | "wiki"; path: string };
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
/** A chat transcript's format and what goes in it ("chat-export-v1"). */
export type ChatExportFormat = "md" | "txt" | "csv";
export type ChatExportOptions = { format?: ChatExportFormat; fork?: string; includeTools?: boolean; timeZone?: string };
/** The agent a person picked for one message in a project chat, and the model for it ("project-chat-v1"). */
export type MessageAgent = { botId: string; model?: ModelChoice };
export type Message = TaskMessageFields & {
  /** Host-assigned identity for multipart replies. Older hosts omit these. */
  answerId?: string;
  segmentId?: string;
  /** Total visible segments, carried on the terminal part of a saved answer. */
  answerPartCount?: number;
  /** In a project chat: a result card about a thread or a task of the project ("project-coordinator-v1"). */
  projectCard?: ProjectCard;
  /** In a project chat: the agent (and model) the person handed this message to. */
  agent?: MessageAgent;
  /** In a project chat: who a decision model routed this message to, and how sure it was ("decision-routing-v1"). */
  routed?: RoutedTrace;
  /** Botkins Router ("model-router-v1"): the pattern, models and estimated saving of a routed reply. */
  router?: RouterTrace;
  reactions?: { actor: string; emoji: string }[];
  clientMessageId?: string;
  promptTags?: string[];
  voiceId?: string;
  voiceCaption?: string;
  /** The text only repeats this message's A2UI cards (for notifications and search): show just the cards. */
  textFromCards?: boolean;
  /** A "<previous> → <selected>" model-switch divider (a "command" line, never sent to a model). */
  modelSwitch?: { from: ModelSwitchSide; to: ModelSwitchSide; cause?: "picker" | "command" | "bot-default" | "router"; scope?: "chat" | "bot" | "lead" | "global" | "routines" | "kept"; next?: true };
  role: "assistant" | "user" | "command";
  text: string;
  /** Validated IANA time zone of the client device when the owner sent this message ("timezones-v1"). */
  tz?: string;
  interim?: boolean;
  /** Adjacent parts of one reply from the same bot in the same run. */
  answerGroup?: string;
  steeredRunId?: string;
  receipt?: boolean;
  answer?: { runId: string; requestId: string; kind: string; title: string; grouped?: true };
  /** A routine posted this into the chat ("chat-updates-v1"). */
  fromRoutine?: { id: string; name: string };
  /** A proactive alert the bot sent on its own: the run that made it, and its actions ("proactive-team-v1"). */
  proactiveRunId?: string;
  alert?: ProactiveAlert;
  /** Records the person mentioned in this message, for display. */
  mentions?: Mention[];
  plain?: boolean;
  runId?: string;
  time?: number;
  attachments?: Attachment[];
  /** The quoted text a user reply answers. */
  quote?: string;
  /** In a group chat, the bot that wrote this reply. */
  botId?: string;
  /** A team member's stamped identity. The original displayed text is unchanged. */
  author?: { memberId: string; name: string };
  /** Structured sender metadata when another bot, or an agent outside Botkins, sent this message. */
  from?: MessageFrom;
  /** Display only. A coordinator can start a thread on behalf of the original author. */
  handoffFrom?: Omit<BotMessageFrom, "via"> & { via: "thread" };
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
  hostPlan?: import("./shared/chatPlan").PlanReview;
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
  /** With "dismissed": closing the card said no to what it asked. */
  declined?: boolean;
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
  planDocument?: import("./shared/chatPlan").PlanDocument;
  request?: import("./shared/recipeDrafts").RecipeWorkflowRequest;
  reviewUrl?: string;
  walletReview?: import("./shared/paymentReview").WalletReview;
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
export type Chat = {
  canGoal?: boolean;
  chatGoal?: ChatGoal;
  acceptedPlan?: import("./shared/chatPlan").AcceptedPlan;
  /** Pending interactive decisions, projected by the host even when the chat is not open. */
  inboxActions?: import("./shared/inboxDecisions").InboxAction[];
  /** Persistent topic chat ("topic-channel-v1"). The first bot in botIds is the Lead and matches botId. */
  /** How far this person has seen the chat's updates ("chat-updates-v1"). */
  updatesSeenAt?: number;
  topicChannel?: { purpose: string };
  /** A project's own chat ("project-chat-v1"): the person picks the agent, and its model, per message. */
  projectChat?: boolean;
  /** In a project chat: the agent of the person's last message there, who answers the next one by default. */
  lastAgent?: string;
  /** A project thread: who started it, the person or the project's coordinator ("project-coordinator-v1"). */
  thread?: { by: "person" | "coordinator" };
  waitingForOwner?: boolean;
  hostDispatch?: true;
  externalTaskRequestId?: string;
  main?: boolean;
  activeFork?: string;
  canvasClear?: { before: number; at: number } | null;
  forks?: { id: string; name: string }[];
  fastMode?: FastMode;
  /** Latest message count advertised by a paired computer, even before its chat page arrives. */
  count?: number;
  loaded?: { from: number; total: number; local?: boolean; open?: boolean; revision?: number } | null;
  id: string;
  /** Set on a group chat: its 2 to 6 members, in answer order. `botId` is the first. */
  botIds?: string[];
  /** Per group member: the message index it has read up to, and whether its session exists. */
  members?: Record<string, { seen: number; established: boolean }>;
  botId: string;
  /** The member who created this chat, when it did not come from the owner. */
  createdBy?: string;
  /** From another computer in use: the people invited into this chat ("owner" or a member's id). The window asks its own computer with chatPeople(). */
  invited?: string[];
  /** The project folder this chat works in, and how freely its bot acts there. */
  projectId?: string;
  /** Set on a chat that a job started (desktop/jobs.mjs). */
  job?: Job;
  folder?: string;
  mode?: ChatMode;
  panelId?: string;
  title: string;
  /** The chat's last change. */
  time: number;
  /** When the chat was made; never changes. An older computer leaves it out, and `time` stands in. */
  createdAt?: number;
  /** When the chat's last turn ended; set only as a turn ends. An older computer leaves it out, and `time` stands in. */
  completedAt?: number;
  model?: ModelChoice;
  /** `model` is what this chat kept when its bot's default changed, not a choice made for it. An older computer leaves it out. */
  modelKept?: true;
  messages: Message[];
  pinned?: boolean;
  archived?: boolean;
  unread?: boolean;
  /** Of a routine's own chat, which is unread only for this: a run of it was cut off. */
  unreadFor?: "interrupted";
  /** The section of the Chats page the person put this chat in ("chat-sections-v1"); left out for a chat in none. */
  sectionId?: string;
  /** The person's sections whose rules match this chat ("chat-section-filters-v1"). */
  matchedSectionIds?: string[];
  /** Set on a chat made by Fork from here. */
  forkedFrom?: { chatId: string; messageIndex: number };
  /** The last known context-window use, from session.usage_info. */
  context?: {
    current: number;
    limit: number;
    system?: number;
    tools?: number;
    subagents?: number;
    conversation?: number;
    messages?: number;
    toolCount?: number;
    subagentCount?: number;
    cache?: import("./shared/cacheWindow").ChatCacheState;
    updatedAt?: number;
  };
  /** The latest task list from session.todos_changed, kept after the turn. */
  todos?: Todo[];
  schedules?: ChatSchedule[];
  lastScheduleId?: number;
  /** The side pane a bot opened beside this chat (docs/SIDE_PANE.md). */
  pane?: {
    /** The tabs, oldest first. At most 8. */
    panels: PanePanel[];
    /** The id of the tab in front, or null for the chat's own Details. */
    active: string | null;
    /** The latest time a bot asked something of the pane. */
    ask?: { seq: number; panelId?: string | null; close?: true; byPerson?: true; runId: string; botId: string; at: number };
    /** The person closed the pane (runId: the turn that was running, if any). */
    closed?: { runId: string | null; at: number };
  };
  /** Unified multi-host mode: which computer owns this chat. */
  hostId?: string;
  hostName?: string;
  hostMember?: boolean;
  hostTeam?: string;
};
/** One tab of a chat's side pane, opened by a bot (docs/SIDE_PANE.md). */
export type PanePanel = {
  id: string;
  kind: "rich_ui" | "table" | "web" | "screen" | "device";
  title: string;
  /** The bot that opened it. */
  botId: string;
  createdAt: number;
  updatedAt: number;
  pinned?: true;
  /** Added while the person couldn't see it. */
  unseen?: true;
  /** rich_ui: the id of the stored page. */
  frame?: string;
  columns?: string[];
  rows?: string[][];
  /** web: an http or https address. */
  url?: string;
  /** device: simulator host, device id, display name, and platform. */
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
export type Run = {
  windowDetail?: boolean;
  lastProgressAt?: number;
  liveCheck?: { at: number; status: "connected" | "unknown" };
  forkId?: string;
  /** Botkins Router ("model-router-v1"): what it decided and ran for this turn. */
  router?: RouterRun;
  /** Every handoff of this turn in order: router decisions and workers, a judge's verdict, failovers. */
  route?: RouteStep[];
  /** The chat's mode for this turn when it was not the default. */
  mode?: TurnMode;
  ending?: "failed" | "timed-out" | "interrupted" | "stopped";
  /** The turn's plan when it ended: how many steps are open, of how many. */
  plan?: { open: number; total: number };
  /** Botkins gave the bot more turns in this run by itself: how many so far (at most `limit`), why, and how many plan steps were open at the last one. */
  continued?: { count: number; limit: number; reason: "plan" | "next-step"; open?: number };
  /** The turn ended with plan steps open and nothing went on (the limit, the same steps again, Stop, a waiting message or request). */
  stoppedOpen?: true;
  id: string;
  /** HTML apps the bot showed in this turn. */
  apps?: AppCard[];
  /** Composio apps the bot asked the person to connect in this turn. */
  connects?: ConnectCard[];
  /** Tools with an MCP App view that ran in this turn. */
  mcpApps?: McpAppCard[];
  /** Private Claude artifacts published or updated in this turn. */
  claudeArtifacts?: ClaudeArtifactCard[];
  /** Pictures a bot made in this turn ("image-gen-v1", desktop/images), in the order they started. */
  images?: ImageGen[];
  chatId: string;
  title: string;
  time: number;
  /** Milliseconds from send until the first visible token, thought, or tool call of this turn. */
  firstTokenMs?: number;
  /** Persisted 4-part context breakdown snapshot for this turn (system, tools, subagents, conversation). */
  contextBreakdown?: { system: number; tools: number; subagents: number; conversation: number };
  status: string;
  detail: string;
  model?: ModelChoice;
  usedTools?: string[];
  steps?: Step[];
  cards?: Card[];
  a2uiSurfaces?: A2uiSurface[];
  openModel?: boolean;
  options?: { label: string; prompt: string; description?: string }[];
  skill?: string;
  panelId?: string;
  trigger?: "manual" | "scheduled";
  reasoning?: Reasoning[];
  todos?: Todo[];
  agents?: Subagent[];
  usage?: Usage;
  /** The chat schedule or routine entry that started this run. */
  scheduleId?: number;
  /** Per-run notification override set by an agent via `routine_notify` ("routine-notify-targets-v1"). */
  notifyTargets?: RunNotifyTargets;
  /** What each channel destination of the routine got when the run finished ("channel-notify-v1"). */
  channelNotifications?: ChannelNotifyResult[];
  /** A routine completed without publishing a reply (explicitly quiet or no provider text). */
  noOutput?: boolean;
  /** When the turn ended. */
  finished?: number;
  /** Plain-language work summary, e.g. "Ran 3 commands, read 2 files". */
  summary?: string;
  /** Up to four distinct tool-step kinds used in this run, for Activity feed icon stacks. */
  stepKinds?: string[];
  stepCount?: number;
  failedCount?: number;
  /** In a group chat: who was asked to answer, and members that failed. */
  speakers?: string[];
  failures?: { botId: string; detail: string }[];
  /** Teammates the bot asked for help during this turn, in order (desktop/teamwork.mjs). */
  teamwork?: TeamAsk[];
  /** Task Board jobs this bot created for another bot during this turn (desktop/tasks.mjs). */
  taskHandoffs?: TaskHandoff[];
  /** Bots called to answer this group or project turn (an @mention, a pick, the coordinator's routing). */
  calls?: AgentCall[];
};
export type WorkflowNodeKind = "trigger" | "agent" | "model" | "condition" | "approval" | "output";
export type WorkflowTriggerKind = "task" | "schedule" | "manual" | "routine" | "chat" | "webhook" | "github" | "channel" | "geofence";
export type WorkflowWebhookAuthMode = "standard" | "none" | "legacy";

export interface WorkflowGithubSignIn {
  status: "idle" | "starting" | "waiting" | "done" | "failed";
  code: string | null;
  url: string | null;
  error: string | null;
  login: string | null;
}

export interface WorkflowGithubRepoAccess {
  fullName: string;
  writable?: boolean;
  events?: boolean;
  isPrivate?: boolean;
}

export interface WorkflowGithubLabelOption {
  name: string;
  color: string;
  description?: string;
}

export interface WorkflowGithubAssigneeOption {
  login: string;
  type?: string;
}

export interface WorkflowGithubCatalog {
  repos: string[];
  labels: WorkflowGithubLabelOption[];
  assignees: WorkflowGithubAssigneeOption[];
}

export interface WorkflowGithubDelivery {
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
}

export interface GithubAgentRepoPermission {
  fullName: string;
  pull: boolean;
  push: boolean;
  admin: boolean;
}

export interface GithubAgentInstallation {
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
}

export interface GithubAgentRepoConfig {
  fullName: string;
  installationId: number | null;
  accountLogin: string;
  canWrite?: boolean;
  answerMentions: boolean;
  defaultBotId: string | null;
  allowlist: string[];
}

export interface GithubAgentStatus {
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
}

export interface GithubAgentRevoked {
  installationId: number;
  accountLogin: string;
  reason: "removed" | "suspended";
  repos: string[];
  at: number;
}

export interface GithubAgentInstallUrl {
  url: string;
  expiresAt: number;
  appSlug: string;
}

export interface WorkflowGithubStatus {
  installed: boolean;
  authenticated: boolean;
  login: string | null;
  scopes: string[];
  repos: string[];
  repoAccess?: WorkflowGithubRepoAccess[];
  webhookEventsEnabled?: boolean;
  installUrl: string;
  signIn: WorkflowGithubSignIn;
}
export type WorkflowOutputDestination = "chat" | "feed" | "idea" | "goal" | "notification" | "github";

export interface WorkflowFieldDef {
  name: string;
  type?: "string" | "number" | "boolean";
  choices?: string[];
  description?: string;
  required?: boolean;
  path?: string;
}

export interface WorkflowConditionRule {
  field: string;
  op:
    | "equals"
    | "not_equals"
    | "contains"
    | "not_contains"
    | "starts_with"
    | "ends_with"
    | "matches"
    | "in"
    | "gt"
    | "gte"
    | "lt"
    | "lte"
    | "exists"
    | "empty";
  value?: string;
}

export interface WorkflowNode {
  id: string;
  kind: WorkflowNodeKind;
  triggerKind?: WorkflowTriggerKind;
  label: string;
  position: { x: number; y: number };
  config: Record<string, any>;
}

export interface WorkflowEdge {
  id: string;
  from: string;
  to: string;
  branch?: "default" | "yes" | "no" | "approved" | "rejected" | string;
}

export interface Workflow {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  pausedAt?: number | null;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  createdAt: number;
  updatedAt: number;
  /** Set when GitHub ended the binding this workflow's GitHub trigger rides on. */
  githubRevoked?: { installationId: number; accountLogin: string; reason: "removed" | "suspended" };
  /** The project it is scoped to: its task triggers hear only that project's tasks ("task-pipelines-v1"). */
  projectId?: string;
  /** A task pipeline: an ordered list of stages instead of a graph of steps. */
  mode?: "graph" | "pipeline";
  stages?: PipelineStage[];
}

export interface WorkflowInput {
  name: string;
  description?: string;
  enabled?: boolean;
  nodes: Array<Omit<WorkflowNode, "position"> & { position?: { x: number; y: number } }>;
  edges: Array<{ id?: string; from: string; to: string; branch?: string }>;
}

export type WorkflowStepStatus = "pending" | "running" | "waiting_approval" | "completed" | "failed" | "skipped" | "rejected";
export type WorkflowRunStatus = "running" | "waiting_approval" | "completed" | "failed" | "cancelled";

export interface WorkflowGithubUncertainInfo {
  nodeId?: string;
  stepLabel?: string;
  action: string;
  repository: string;
  number?: number | null;
  pullRequest?: boolean | null;
  url?: string | null;
}

export interface WorkflowCredentialAttachment {
  id: string;
  name: string;
  source: string;
  kind?: string;
  /** Hosts or https:// prefixes this step may send the credential to. Absent: anywhere the prompt names. */
  destinations?: string[];
}

export interface WorkflowCredentialChoice {
  id: string;
  name: string;
  kind: string;
  source: string;
  linked?: boolean;
  username?: string;
  website?: string;
  reference?: string;
  hasTotp?: boolean;
}

export interface WorkflowCredentialChoicesResponse {
  locked: boolean;
  items: WorkflowCredentialChoice[];
  managers: PasswordManagerStatus[];
}

export interface WorkflowCredentialUseAudit {
  id?: string;
  at?: number;
  credentialId: string;
  credentialName: string;
  source?: string;
  destination?: string;
  operation: string;
  operationLabel?: string;
  outcome: string;
  grantLevel?: string;
  reason?: string;
}

export interface WorkflowStepRun {
  nodeId: string;
  kind: WorkflowNodeKind;
  label: string;
  status: WorkflowStepStatus;
  startedAt?: number | null;
  finishedAt?: number | null;
  error?: string | null;
  errorCode?: string | null;
  githubUncertain?: WorkflowGithubUncertainInfo | null;
  summary?: string;
  branch?: string;
  decision?: "approved" | "rejected";
  note?: string;
  chatId?: string;
  outputs?: Record<string, unknown>;
  credentialUses?: WorkflowCredentialUseAudit[];
}

export interface WorkflowRun {
  hostId?: string;
  hostName?: string;
  id: string;
  workflowId: string;
  workflowName: string;
  triggerNodeId: string;
  triggerKind?: WorkflowTriggerKind;
  manual?: boolean;
  replay?: boolean;
  status: WorkflowRunStatus;
  startedAt: number;
  finishedAt?: number | null;
  retriedAt?: number | null;
  error?: string | null;
  errorCode?: string | null;
  githubUncertain?: WorkflowGithubUncertainInfo | null;
  pendingApproval?: {
    nodeId: string;
    label: string;
    message: string;
    requestedAt: number;
  } | null;
  context: Record<string, unknown>;
  steps: Record<string, WorkflowStepRun>;
}

/** What a notification without a chat opens (desktop/notify.mjs). */
export type NotificationItem = { kind: "workflow" | "goal"; id: string } | { kind: "todos" };

/** One request from a bot to a teammate, and what came of it. */
export type TeamAsk = {
  id: string;
  /** Tool step ID that triggered this ask, when correlated. */
  toolCallId?: string;
  /** The teammate that was asked. */
  botId: string;
  /** The bot that asked. */
  fromBotId: string;
  /** Structured sender metadata set by the backend. */
  from?: BotMessageFrom;
  remote?: { hostId: string; hostName: string; botName: string };
  message: string;
  expecting?: string;
  /** waiting: queued behind another ask to the same teammate. working: the teammate is on it. */
  status: "waiting" | "working" | "answered" | "failed" | "stopped";
  started: number;
  finished?: number;
  reply?: string;
  error?: string;
  /** What the teammate is doing right now, while working. */
  intent?: string;
  /** The tools the teammate used. */
  steps?: Step[];
  reasoning?: Reasoning[];
  usedTools?: string[];
};
/** A Task Board job a bot created for another bot during a turn. */
export type TaskHandoff = {
  id: string;
  taskId: string;
  /** Tool step ID that created this handoff, when correlated. */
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
export type Reasoning = {
  id: string;
  text: string;
  started: number;
  finished?: number;
  /** In a group chat, the member that thought this. */
  botId?: string;
};
export type Todo = {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "done" | "blocked" | "cancelled" | "failed";
  dependsOn?: string[];
};
export type Subagent = {
  reasoning?: Reasoning[];
  prompt?: string;
  intent?: string;
  result?: string;
  id: string;
  name: string;
  description?: string;
  /** Stopped: the reply ended while the helper still ran. */
  status: "Running" | "Done" | "Failed" | "Stopped";
  started: number;
  finished?: number;
  detail?: string;
  /** The computer can stop this helper or background command on its own: `stopHelper` ("stop-helper-v1"). Set only while it runs. */
  stoppable?: boolean;
};
export type Usage = {
  /** Input that was neither read from nor written to the prompt cache. */
  input: number;
  output: number;
  cacheRead?: number;
  /** Written to the prompt cache. Runs recorded before it was counted have none. */
  cacheWrite?: number;
  /** Cost in USD. */
  cost?: number;
  /** GitHub Copilot AI credits used ($0.01 USD per credit). */
  aiCredits?: number;
  model?: string;
  durationMs?: number;
  /** The turn's tokens at the provider's API list price, in USD (desktop/pricing). Absent from an older run. */
  apiCost?: number;
  /** False when a model request had no known price: the API price is then unknown, never $0. */
  priced?: boolean;
  /** Who paid: a subscription plan, a metered key, Copilot credits or a local model. Absent from an older run. */
  billing?: "plan" | "api" | "credits" | "local";
  /** The fastest speed tier a request of the turn really ran at. */
  speed?: "fast" | "ultrafast";
};
export type ComputerScreenInfo = ScreenInfo & { video?: boolean; superKey?: boolean };
export type ComputerScreenInput = ScreenInput | { type: "key"; key: string; modifiers: ("cmd" | "ctrl" | "alt" | "shift" | "super")[] };
type ComputerScreenCalls = {
  tab(...args: Parameters<import("./shared/tabViewer").TabCall>): import("./shared/tabViewer").TabStatus | void;
  start(): ComputerScreenInfo;
  frame(options: { display: string; maxWidth: number; quality: number; after?: number }): ScreenFrame;
  openVideo(options: { display: string; maxWidth: number; fps: number; mimeTypes: string[] }): { mimeType: string };
  readVideo(sequence: number): string;
  closeVideo(): void;
  input(display: string, events: ComputerScreenInput[]): void;
  stop(): void;
};

/** Another computer's Botkins this app is paired to (desktop/remotehosts.mjs). Nothing of its credential is here. */
export type RemoteHost = {
  id: string;
  name: string;
  addedAt: number;
  /** The one the window shows now. */
  current: boolean;
  pausedUpload?: string;
  /** "locked": the keychain can't open its pairing now. The host keeps the pairing and tries again; `id` is a stand-in until then. */
  state?: "idle" | "connecting" | "online" | "offline" | "revoked" | "locked";
  route?: "direct" | "relay" | null;
  version?: string;
  capabilities?: string[];
  member?: true;
  /** The team this host's member pairing belongs to. */
  team?: string;
  /** Whether this host is included when operating all computers in one view (default true). */
  included?: boolean;
};
export type UnifiedHostStatus = {
  id: string;
  name: string;
  state: "idle" | "connecting" | "online" | "offline" | "revoked";
  local?: boolean;
  route?: "direct" | "relay" | null;
  member?: boolean;
  team?: string;
  bots?: number;
  requests?: number;
  /** What that computer can do (its link's capabilities). */
  capabilities?: string[];
  /** That computer's State.providers.revision: goes up when its providers or models may have changed. */
  providersRevision?: number;
  /** The owner-only marker for an open bot's learning switch, independent of the Settings target. */
  learningRevision?: number;
};
/** One computer on Settings › Computers (desktop/fleet.mjs). "local" is this computer. */
export type FleetHost = {
  id: string;
  name: string;
  local: boolean;
  member?: boolean;
  team?: string;
  included?: boolean;
  state: UnifiedHostStatus["state"];
  route: "direct" | "relay" | null;
  version: string | null;
  canPair?: boolean;
  bots?: number;
};
export type FleetPairing = {
  code: string;
  expiresAt: number;
  url: string;
  qr: { size: number; d: string };
  name: string;
  port: number;
  addresses: { address: string; label?: string }[];
  relay: boolean;
};
export type FleetDevice = {
  id: string;
  name: string;
  person?: string;
  platform: string;
  kind: "phone" | "desktop" | "gadget" | "browser";
  connected: boolean;
  current?: boolean;
};
export type FleetView = { hosts: FleetHost[]; updates: Record<string, AppUpdate>; errors: Record<string, string> };
export type ProfileHost = {
  serverId: string;
  serverKey: string;
  name: string;
  hosts: string[];
  member?: true;
};
export type ProfileDevice = { id: string; label: string; current?: boolean; code?: string };
export type ProfileState = {
  signedIn: boolean;
  profile: { profileId: string; name: string; email?: string; avatar?: string; deviceId?: string } | null;
  pending: { id: string; code: string; url: string; label: string } | null;
  optedOut: boolean;
  migration: { needed: boolean; prompted: boolean };
  hosts: ProfileHost[];
  devices: ProfileDevice[];
  pendingDevices: ProfileDevice[];
  localDisconnected?: boolean;
};
export type TeamScope = "agents" | "today" | "skills" | "mcp" | "plugins" | "settings" | "chats" | "routines" | "workflows" | "projects" | "tasks" | "wiki";
export type TeamRole = {
  id: string;
  name: string;
  perms: Partial<Record<TeamScope, string[]>>; projects?: string[]; pages?: "all" | string[]; workflows?: "all" | string[]; isolated?: boolean;
  bots: "all" | string[];
};
export type TeamGroup = { id: string; name: string; roleId: string };
export type TeamDevice = { id: string; name: string; kind: string; platform: string; connected: boolean; canNotify?: boolean };
export type TeamMember = { id: string; name: string; groupId: string; joinedAt: number; deviceIds: string[]; devices: TeamDevice[]; canEnrollDevices?: boolean };
export type TeamInvite = {
  id: string;
  code: string;
  groupId: string;
  createdAt: number;
  expiresAt: number;
  maxUses: number;
  uses: number;
  revoked?: true;
  published?: boolean;
  link: string;
};
export type TeamRequest = { id: string; name: string; person?: string; platform: string; kind: string; at: number; inviteId: string };
/** Someone who can be in a chat: the computer's owner (id "owner") or a team member. */
export type TeamPerson = {
  id: string;
  name: string;
  /** Their own picture ("people-avatars-v1"): a data URL of a square JPEG or PNG, set by them alone. */
  avatar?: string;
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

export type OwnerTeam = { name: string; roles: TeamRole[]; groups: TeamGroup[]; audit?: { id: string; at: number; actor: string; name: string; action: string; target: string }[]; members: TeamMember[]; invites: TeamInvite[]; requests: TeamRequest[]; /** With "team-people-v1": the owner first, then each member. */ people?: TeamPerson[]; /** With "spaces-v1": members may share spaces by link. */ linkSharing?: boolean };
export type MemberTeam = {
  me: {
    memberId: string;
    canEnrollDevices?: boolean;
    name: string;
    group: { id: string; name: string };
    role: { name: string; perms: Partial<Record<TeamScope, string[]>>; projects?: string[]; pages?: "all" | string[]; workflows?: "all" | string[]; isolated?: boolean; bots: "all" | string[] };
    devices?: TeamDevice[];
  };
  team: { name: string };
  people?: TeamPerson[];
};
export type TeamJoinTarget = { code: string; serverId: string; serverKey: string; name: string; hosts: string[]; room?: string; relayBase?: string };
export type TeamJoinState = { id: string; team: string; status: "pending" | "approved" | "denied" | "closed" | "offline"; createdAt?: number; requestId?: string };
export type NodeHostProject = {
  id: string;
  name: string;
  path?: string;
  folder?: string;
  shared?: boolean;
};
export type NodeHostGrant = {
  id: string;
  sourceHostName: string;
  sourceBotId: string;
  sourceBotName: string;
  operation: string;
  resourceId: string;
  resourceName: string;
  scope?: "always" | "today";
  until: number | null;
  createdAt: number;
};
export type NodeHostLastCompleted = {
  id?: string;
  requestId?: string;
  operation: string;
  resourceId: string;
  resourceName: string;
  sourceHostName: string;
  sourceBotName: string;
  status: string;
  at?: number;
  finishedAt?: number;
  summary?: string;
};
export type NodeConversionAction = "move" | "keep" | "delete";
export type NodeConversionTarget = {
  serverId: string;
  name: string;
  role: string;
  online: boolean;
  unavailable?: boolean;
  paused?: boolean;
  botCount: number;
};
export type NodeConversionBotInventory = {
  id: string;
  name: string;
  role: string;
  summary: string;
  hidden: boolean;
  teamwork: boolean;
  chatCount: number;
  messageCount: number;
  groupChatCount: number;
  routineCount: number;
  activeRoutineCount: number;
  routineTimezones: string[];
  memoryBytes: number;
  memoryEntries: number;
  profileFiles: string[];
  panelCount: number;
  skillCount: number;
  skills: string[];
  plugins: Array<{ id: string; name: string }>;
  projectRefs: Array<{ id: string; name: string; folder: string; sharedOnSource: boolean }>;
};
export type NodeConversionSnapshotSummary = {
  id: string;
  path: string;
  createdAt: number;
  botCount: number;
  chatCount: number;
  nodeName: string;
};
export type NodeConversionJobItem = {
  botId: string;
  botName: string;
  action: NodeConversionAction;
  targetHostId: string | null;
  targetHostName: string | null;
  transferId: string | null;
  targetBotId: string | null;
  stage: string;
  error: string | null;
  verification: {
    chatCount: number;
    messageCount: number;
    routineCount: number;
    panelCount: number;
    contentSha256: string;
  } | null;
};
export type NodeConversionJob = {
  id: string;
  status: "running" | "completed" | "paused" | "failed" | "undone";
  nodeName: string;
  sharedProjects: string[];
  snapshotId: string | null;
  snapshotPath: string | null;
  createdAt: number;
  updatedAt: number;
  error: string | null;
  items: NodeConversionJobItem[];
};
export type NodeConversionInspect = {
  hasLocalData: boolean;
  suggestedName: string;
  bots: NodeConversionBotInventory[];
  targets: NodeConversionTarget[];
  shared: {
    wiki: { pageCount: number; pages: string[]; note: string };
    skills: { customCount: number; linkedCount: number; names: string[] };
    plugins: { count: number; items: Array<{ id: string; name: string; enabled: boolean; bots: "all" | string[] }> };
    panels: { count: number; botOwnedCount: number; otherCount: number };
    vault: { count: number; locked: boolean; entries: Array<{ id: string; label: string; kind: string; owner: string }>; note: string };
    projects: { count: number; items: Array<{ id: string; name: string; folder: string; hasFolder: boolean; shared: boolean }> };
    groupChats: { count: number; items: Array<{ id: string; title: string; botIds: string[]; messageCount: number }> };
  };
  snapshot: NodeConversionSnapshotSummary | null;
  activeJob: NodeConversionJob | null;
  nodeHost?: NodeHostState;
};
export type NodeConversionPlan = {
  valid: boolean;
  errors: string[];
  warnings: string[];
  nodeName: string;
  sharedProjects: string[];
  botPlans: Array<{
    botId: string;
    botName: string;
    role: string;
    action: NodeConversionAction;
    targetHostId: string | null;
    targetHostName: string | null;
    chatCount: number;
    messageCount: number;
    routineCount: number;
    activeRoutineCount: number;
    panelCount: number;
    memoryBytes: number;
    profileFileCount: number;
    skillCount: number;
    pluginCount: number;
    projectRefCount: number;
  }>;
  counts: {
    totalBots: number;
    moveBots: number;
    keepBots: number;
    deleteBots: number;
    chatsMoving: number;
    chatsKeeping: number;
    chatsDeleting: number;
    messagesMoving: number;
    routinesMoving: number;
    routinesKeeping: number;
    routinesDeleting: number;
    panelsMoving: number;
    panelsDeleting: number;
    memoryBotsMoving: number;
    profileFilesMoving: number;
    skillsMoving: number;
    pluginEnablementsMoving: number;
    projectRefsMoving: number;
    vaultEntriesLeftBehind: number;
    wikiPagesKept: number;
    projectsToShare: number;
  };
  requiresDeleteConfirmation: boolean;
  deleteConfirmationPhrase: string;
  deleteConfirmed: boolean;
  snapshotDir: string;
};
export type NodeConversionUndoResult = {
  undone: boolean;
  snapshotId: string;
  snapshotPath: string;
  restoredBots: number;
  restoredChats: number;
  nodeHost: NodeHostState;
  rolledBackRemoteBots: string[];
  unreachableTargets: Array<{ botId: string; botName: string; targetHostName: string }>;
  pausedToPreventDupes: Array<{ botId: string; routineName: string }>;
};
export type NodeHostAllowlistRule = {
  id: string;
  botId: string;
  pattern: string;
  createdAt: number;
};
export type NodeHostExecPolicy = {
  mode: "deny" | "allowlist" | "ask" | "full";
  allowlist: NodeHostAllowlistRule[];
};
export type NodeHostAuditEntry = {
  id: string;
  time: number;
  sourceHostId: string;
  sourceHostName: string;
  sourceBotId: string;
  sourceBotName: string;
  operation: string;
  resourceId: string;
  resourceName: string;
  argsSummary: string;
  status: string;
  exitCode?: number | null;
  error?: string;
  durationMs?: number;
};
export type NodeHostPendingApproval = {
  id: string;
  chatId: string;
  title: string;
  operation?: string;
  sourceBotName?: string;
  sourceHostName?: string;
  resourceName?: string;
  time?: number;
};
export type NodeHostState = {
  enabled: boolean;
  role?: "node" | "standard";
  name: string;
  status?: "off" | "online" | "paused";
  online?: boolean;
  paused: boolean;
  listening?: boolean;
  wholeComputer?: boolean;
  execPolicy?: NodeHostExecPolicy;
  capabilitiesVersion: number;
  remoteControlSupported?: boolean;
  hasLocalData?: boolean;
  sharedProjects: NodeHostProject[];
  availableProjects: NodeHostProject[];
  grants: NodeHostGrant[];
  pendingApprovals?: NodeHostPendingApproval[];
  auditLog?: NodeHostAuditEntry[];
  lastCompleted: NodeHostLastCompleted | null;
  conversion?: {
    activeJob: NodeConversionJob | null;
    snapshot: NodeConversionSnapshotSummary | null;
  };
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

/** An account the owner writes from on a connection; `id` is the service's fixed ID, once a username matched one. */
export interface ChannelOwnerAccount {
  account: string;
  id?: string;
}

export interface ChannelPolicy {
  dm: ChannelDmPolicy;
  allowlist: Array<string | { senderId: string; display?: string }>;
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
  limits?: {
    senderPerMinute?: number;
    connectionPerMinute?: number;
    maxInboundLength?: number;
    maxAttachmentBytes?: number;
    dailyTurnCap?: number;
  };
}

export interface ChannelRemoteBot {
  id: string;
  name: string;
  role?: string;
}

export interface ChannelRemoteBotHost {
  hostId: string;
  hostName: string;
  online: boolean;
  route?: string | null;
  error?: string | null;
  bots: ChannelRemoteBot[];
}

export interface ChannelBindOptions {
  botHostId?: string | null;
  botName?: string | null;
  botHostName?: string | null;
}

export interface ChannelConnection {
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
  policy: ChannelPolicy;
  configuredSecrets?: string[];
  pendingPairings?: Array<{
    code: string;
    senderId: string;
    display: string;
    conversationId: string;
    createdAt: number;
    expiresAt: number;
  }>;
  status?: {
    state: ChannelStatusState;
    detail?: string;
    updatedAt?: number;
  };
  /** Turns answered on the day `date` (YYYY-MM-DD, this computer's time). */
  dailyUsage?: { date: string; turns: number };
  createdAt?: number;
  updatedAt?: number;
}

export interface ChannelPairing {
  code: string;
  connectionId: string;
  label?: string;
  kind?: ChannelKind;
  channel?: ChannelKind;
  senderId: string;
  display?: string;
  senderDisplay?: string;
  conversationId: string;
  createdAt: number;
  expiresAt: number;
}

/** One approved conversation a routine or a workflow Notification step may notify ("channel-notify-v1"). */
export interface ChannelNotifyTarget {
  connectionId: string;
  conversationId: string;
  threadId?: string;
}
/** A conversation a connection serves: an allowlisted DM or a listed group channel. */
export interface ChannelNotifyDestination extends ChannelNotifyTarget {
  kind: ChannelKind;
  label: string;
  type: "dm" | "group";
  display: string;
  paused: boolean;
  hostId?: string;
}
/** What happened to one channel notification (kept on the run or the workflow step). */
export interface ChannelNotifyResult extends ChannelNotifyTarget {
  ok: boolean;
  reason?: string;
}

export interface ChannelAuditEntry {
  /** Unix milliseconds. */
  time: number;
  connectionId: string;
  kind: string;
  senderId?: string;
  conversationId?: string;
  decision: string;
  reason?: string;
}

/** A model (quota) or provider (sign-out) Botkins won't ask again until `until` (desktop/providers/failover.mjs). */
export type ModelHold = {
  kind: "quota" | "signed_out";
  key: string;
  provider: string;
  model?: string;
  since: number;
  resetAt?: number;
  until: number;
  strikes?: number;
  /** A repeated sign-out: held 30 days instead of 24 hours. */
  stretched?: boolean;
  reason?: string;
};

export type State = {
  /** The viewer's decision grants on each joined member computer, independent of Settings. */
  inboxMembers?: Record<string, import("./shared/inboxDecisions").InboxMember>;
  modelPickerHosts?: Record<string, { defaults: import("./shared/modelPicker").PickerDefaults; memberId?: string; agents?: string[]; today?: string[] }>;
  /** Models and providers on hold ("model-failover-v1"), soonest to end first. */
  modelHolds?: ModelHold[];
  /** Which computer's workspace this is: null for this one, else the paired computer in use. */
  remote?: {
    using: { id: string; name: string; state: "idle" | "connecting" | "online" | "offline" | "revoked"; route: "direct" | "relay" | null; version: string | null; capabilities: string[]; member?: true; team?: string } | null;
    /** Goes up when the window moves to another computer or view; a voice action begun in one view is refused in another. */
    selection?: number;
    /** True when operating all connected computers together in one view. */
    unified?: boolean;
    /** Saved user preference for operating all computers in one view. */
    unifiedEnabled?: boolean;
    /** Display name for this local computer. */
    localName?: string;
    /** This local computer's link serverId (for canonical cross-host carousel refs). */
    localServerId?: string;
    /** Target host for host-scoped Settings & creation while unified mode is active ("local" or a host id). */
    settingsHost?: string;
    /** Selected remote's Settings data, separate from the merged window's local defaults. */
    settingsView?: Pick<State, "settings" | "team" | "adminMode" | "mcpServers" | "plugins" | "skills" | "providers" | "remotePhones" | "macTools"> & {
      host: NonNullable<NonNullable<State["remote"]>["using"]>;
      proactive?: Pick<NonNullable<State["proactive"]>, "enabled" | "chatMode">;
    };
    /** Live status of each computer included in the unified view. */
    unifiedHosts?: UnifiedHostStatus[];
    hosts: RemoteHost[];
  };
  /** The hosted profile's public identity and computer directory; no token or verifier is sent. */
  profile?: ProfileState;
  /** Local node host role, shared folders, active job grants, and last completed request. */
  nodeHost?: NodeHostState;
  /** Published external messaging channels (owner view only). */
  channels?: ChannelConnection[];
  bots: Bot[];
  /** Full team management data for this computer's owner, or this member's filtered identity. */
  team?: OwnerTeam | MemberTeam;
  /** Synced paired devices on a remote host (owner view only); used for routine notification targeting. */
  remotePhones?: Array<{ id: string; name: string; kind?: string; platform?: string; canNotify?: boolean }>;
  chats: Chat[];
  runs: Run[];
  /** Subagents and teammate workers that run now or ended lately ("child-work-v1"). A computer without the list sends none. */
  childWork?: ChildWork[];
  panels: Panel[];
  streams: Record<string, string>;
  intents: Record<string, string>;
  settings: Preferences;
  taskLimits?: TaskLimits;
  replyLimits?: ReplyLimits;
  requests: AgentRequest[];
  sections: Section[];
  /** The person's own sections on the Chats page, in their order ("chat-sections-v1"). Left out when the computer in use has none. */
  chatSections?: ChatSection[];
  /** Bot templates the person saved or imported. */
  templates?: BotTemplate[];
  /** Feed posts, ideas and goals that bots publish to Today. */
  board?: BoardItem[];
  /** This person's plain-text Feed Brief ("feed-brief-v1"). */
  feedBrief?: FeedBriefState;
  /** The owner's private Goals > Following up rows ("continuous-improvement-v1"). Absent while off or for a member. */
  improvement?: FollowingPart;
  /** Bumped when this person's Feed Brief changes. */
  feedBriefRevision?: number;
  /** With "spaces-v1": the spaces this person can open, in their order (src/spaces.ts). Its content is asked for with spaces.read. */
  spaces?: SpaceSummary[];
  /**
   * Admin mode for the owner looking through this window: on, the window is shown every member's
   * spaces, bots and chats; off (as at first), only what the owner is part of. It changes what is
   * shown, never what the owner may do. Missing when the computer in use has no Admin mode, or the
   * person looking is a member.
   */
  adminMode?: boolean;
  /** The Kanban board of work for bots. */
  tasks?: BotTask[];
  /** Event-based Workflows in Routines (`workflows-v1`). */
  workflows?: Workflow[];
  /** Recent runs of event-based Workflows (`workflows-v1`). */
  workflowRuns?: WorkflowRun[];
  /** The Proactive agent: the computer's switch, and each bot's agent with what it did (desktop/proactive.mjs). Missing on an older computer. */
  proactive?: ProactivePart;
  /** Project workspaces. One with a folder is also a coding project. */
  projects?: Project[];
  /** MCP servers on this computer (Settings › MCP servers). Secret values never reach the page. */
  mcpServers?: McpServer[];
  /** Goes up whenever the wiki changes; read the wiki itself with wikiTree() and wikiPage(). */
  wiki?: { revision: number };
  /** Standalone hooks: read them with `hooks.list` when the revision changes ("hooks-v1"). */
  hooks?: { revision: number; count?: number };
  /** Goes up when a model provider's status or models may have changed (ask providers() and models() again). */
  providers?: {
    revision: number;
    cliUpdates?: Array<{
      id: string;
      name: string;
      installedVersion?: string;
      latestVersion?: string;
      updateAvailable: boolean;
      sdkUpdateAvailable?: boolean;
      runtime?: ProviderRuntimeUpdate;
      canUpdate: boolean;
      state: "idle" | "waiting-for-idle" | "updating" | "restarting" | "error";
      message?: string;
      error?: string;
    }>;
  };
  /** Goes up when indexed files, uploads or exports change. */
  artifacts?: { revision: number };
  /** Goes up when a phone pairs, connects or is removed (ask phoneLink() again). */
  phones?: { revision: number };
  /** False where iMessage and Mail tools can't exist (anything but a Mac). The choice itself is settings.macTools. */
  macTools?: { available: boolean };
  /** Linked skill folders, plugin folders and the names of skills that are switched off (Settings › Skills). */
  skills?: { folders: { id: string; path: string }[]; plugins: { id: string; path: string }[]; disabled: string[] };
  /** Plugins installed on this computer (`plugins-v1`). Secret settings only say whether they are set. */
  plugins?: InstalledPlugin[];
  /** Live reasoning text per chat while a turn runs. */
  thinking: Record<string, string>;
  /** Messages waiting to reach a busy chat, per chat. */
  steerable?: Record<string, boolean>;
  queued: Record<string, QueuedMessage[]>;
  /** In a group chat, the member replying right now. */
  speakers?: Record<string, string>;
  /** Ephemeral avatar emotes per chat (bot `emote` tool, emoji reactions, greetings). */
  emotes?: Record<string, { state: string; botId?: string; at: number; seq: number; ttlMs?: number }>;
  /** People currently typing in a chat, per chat ("chat-typing-v1"). */
  typing?: Record<string, { id: string; name: string }[]>;
  /** Transient chat compaction status per chat (never persisted). */
  compactions?: Record<string, CompactionState>;
  /** The number this whole state was sent under (desktop/window-push.mjs); the small updates name the one they apply to. */
  seq?: number;
};
export type CompactionState = {
  status: "compacting" | "compacted" | "failed";
  startedAt: number;
  finishedAt?: number;
  error?: string;
};
export type QueuedMessage = Pick<Message, "from" | "handoffFrom" | "time"> & {
  clientMessageId?: string;
  id: string;
  text: string;
  attachments?: Attachment[];
  steerFailed?: boolean;
};
export type ChatSchedule = {
  id: number;
  prompt: string;
  /** null once a one-time routine has run. */
  nextAt: number | null;
  recurring: boolean;
  intervalMs?: number;
  cron?: string;
  timezone?: string;
  /** false while paused. */
  enabled?: boolean;
  /** Set on routines: named scheduled tasks in their own "Routine · <name>" chat (desktop/routines.mjs). */
  routine?: boolean;
  /** A Proactive agent's routine: Botkins keeps it, and it is changed on the bot's profile. */
  proactive?: boolean;
  /** Where a routine's result goes besides its own chat. Missing means its own chat. */
  deliver?: RoutineDelivery;
  /** false when the routine runs quietly: no notification when a run finishes. Left out when it notifies. */
  notify?: boolean;
  /** Specific people ("owner" or member ids) and/or device ids ("host" or paired device ids) to notify ("routine-notify-targets-v1"). */
  notifyTargets?: RoutineNotifyTargets;
  /** Approved channel conversations also notified when a run finishes ("channel-notify-v1"). The owner's only. */
  notifyChannels?: ChannelNotifyTarget[];
  /** On a routine a team member made: that member's id. Its turns run under their limits. Left out for the owner's. */
  createdBy?: string;
  name?: string;
  cadence?: Cadence;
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
export type Cadence =
  | { kind: "once"; date: string; time: string }
  | { kind: "daily" | "weekdays"; time: string }
  | { kind: "weekly"; time: string; days: number[] }
  | { kind: "custom"; cron: string }
  | { kind: "geofence"; label: string; event: "enter" | "exit" | "both" };
/** Where a routine's finished reply is sent. Missing still means the historical routine chat. */
export type RoutineDelivery = {
  to: "none" | "routine" | "chat" | "feed" | "idea" | "goal";
  /** With to "chat": a chat of the bot. Without it, the bot's latest chat. */
  chatId?: string;
  /** With to "goal": one of the goal categories. */
  category?: string;
};
/** Explicit routine notification targets ("routine-notify-targets-v1"). Absent means everyone allowed. */
export type RoutineNotifyTargets = { people?: string[]; devices?: string[] };
/** Per-run notification override set by an agent via `routine_notify` ("routine-notify-targets-v1"). */
export type RunNotifyTargets = { mode: "only" | "none" | "default"; people?: string[]; devices?: string[]; message?: string };
export type RoutineInput = {
  botId: string;
  name: string;
  /** The instructions; on a script routine, its follow-up action's (needed only when `followUp` is on). */
  prompt: string;
  /** A script to run with no model. null on an edit takes it away. */
  script?: string | null;
  followUp?: boolean;
  /** The routine's own model (kept on its chat). null on an edit goes back to the Default routines model. */
  model?: ModelChoice | null;
  cadence: Cadence;
  timezone?: string;
  /** Leave out or null for the routine's own chat (on an edit, null clears a destination). */
  deliver?: RoutineDelivery | null;
  /** false to run quietly, with no notification when a run finishes. Left out, it notifies. */
  notify?: boolean;
  /** Specific notification targets ("routine-notify-targets-v1"). null resets to everyone; omitted on an edit keeps the existing targets. */
  notifyTargets?: RoutineNotifyTargets | null;
  /** Approved channel conversations to notify too ("channel-notify-v1"). null or [] removes them; omitted keeps them. Owner only. */
  notifyChannels?: ChannelNotifyTarget[] | null;
  /** Owner-approved opt-in: lets this routine create Ready tasks assigned to a bot. */
  allowReadyTasks?: boolean;
  /** On a one-time routine: delete the routine automatically after its scheduled run completes ("routine-self-destruct-v1"). */
  deleteAfterRun?: boolean;
  /** Skip profile files and memory ("routine-light-context-v1"). */
  lightContext?: boolean;
};
export type UsageTotals = {
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  /** Absent from an older computer. */
  cacheWrite?: number;
  cost: number;
  /** GitHub Copilot AI credits ($0.01 USD per credit). Absent from an older computer. */
  aiCredits?: number;
  /** Turns that reported a cost. */
  priced: number;
  /** The priced turns' tokens at API list price, in USD, and how many turns had one. Absent from an older computer. */
  apiCost?: number;
  apiPriced?: number;
  /** The same totals by billing kind ("plan", "api", "credits", "local", "unknown" for older runs); never added into one spend. Absent from an older computer. */
  billing?: Record<string, { turns: number; apiCost: number; apiPriced: number; cost: number; priced: number; aiCredits: number }>;
  /** Read from cache ÷ (uncached input + read + written), over runs that count it; null when none do, absent from an older computer. */
  cacheHitRate?: number | null;
  /** How the turns went: their typical time, first token, tools and how they ended. Absent from an older computer. */
  performance?: import("./shared/usageView").Performance;
};
export type UsageReport = {
  days: number;
  totals: UsageTotals;
  byDay: (UsageTotals & { date: string; harnessTokens?: Record<string, number>; avgFirstTokenMs?: number | null; ttftSamples?: number; ttftSumMs?: number })[];
  /** `provider` is the model's provider id, for turns made since a run records it. */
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
} & Pick<import("./shared/usageView").Report, "group" | "byGroup" | "topChats" | "tips" | "botId" | "chatId" | "billing" | "decisions" | "context" | "byChatContext">;
/** What a usage report or its export is narrowed to, and how its series is grouped ("usage-cost-v2"). */
export type UsageFilter = { harness?: string; botId?: string; chatId?: string; billing?: import("./shared/usageView").BillingKind; group?: import("./shared/usageView").UsageGroup; /** A custom range ("usage-range-v1"): ms since 1970. */ range?: { from: number; to: number } };
export type UsageExportRequest = import("./shared/usageView").UsageExportRequest;
/** One limit of a provider's plan, as the provider stated it (docs/PROVIDER_USAGE.md). */
export type ProviderLimit = {
  /** Stable: "weekly", "session", "premium", "weekly-fable", … */
  id: string;
  /** As shown: "Weekly", "5-hour session", "Premium requests". */
  label: string;
  /** 0 to 100. Absent when the provider doesn't say; never a guess. */
  percentRemaining?: number;
  percentUsed?: number;
  /** When the limit starts again (ms since 1970), when the provider gives it and it lies ahead. */
  resetAt?: number;
  /** The one limit shown under the provider in the model picker. */
  primary?: boolean;
  window?: "session" | "week" | "month";
  /** Set when the limit counts one model only. */
  model?: string;
  /** The counts behind the percent, where the provider gives them. */
  used?: number;
  limit?: number;
  unit?: "requests" | "credits";
  /** The provider says this allowance has no limit: no percent, no bar. */
  unlimited?: boolean;
};
/** A connected provider's plan and what is left of its limits (docs/PROVIDER_USAGE.md). */
export type ProviderUsage = {
  provider: string;
  name: string;
  /** "Claude Max 20x", "ChatGPT Pro". Absent when the provider doesn't say. */
  plan?: string;
  /** An API-key account is billed by use and has no plan limits. */
  account?: "subscription" | "api-key";
  /** Whether ordinary plan usage is currently allowed (reported by ChatGPT / Codex). */
  ordinaryUsageAllowed?: boolean;
  limits: ProviderLimit[];
  /** A bought balance, where the provider has one. */
  credits?: { label: string; amount: number; unit: string };
  /** Banked rate-limit reset credits available on this account (reported by ChatGPT / Codex). */
  resetCredits?: ProviderResetCredits;
  /** One plain sentence when there is nothing to show and it is not an error. */
  note?: string;
  /** Whose tool said it: "Claude Code", "Codex", "GitHub Copilot". */
  source?: string;
  /** When these numbers were read from the provider (ms since 1970). */
  updatedAt?: number;
  /** One plain sentence when the last read failed; the limits are then the last known ones. */
  error?: string;
};
export type BotNotificationFilter = { mode: "all" | "only"; ids: string[] };
export type NotificationSettings = {
  replies: boolean;
  routines: boolean;
  requests: boolean;
  /** One plain reminder when something is left waiting on a person, with no model (desktop/reminders.mjs). Missing on an older computer. */
  reminders?: boolean;
  /** Opt-in alert when overnight goal-study writes a new weekly Goal Briefing Letter (default false). */
  goalLetters?: boolean;
  quietHours: { enabled: boolean; from: string; to: string };
  bots?: BotNotificationFilter;
  mutedBots?: string[];
};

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

declare global {
  interface Window {
    /** The same bridge under the app's earlier name. Still there, so nothing that says it breaks. */
    /** The app, as its page reaches it (desktop/preload.cjs). */
    botkins: import("./shared/generatedAvatar").AvatarAPI & {
      renderGeneratedFace(id: string, drawing: unknown): Promise<import("./downloadedFaces").InstalledFace>;
      snapshot(): Promise<State>;
      installedFaces(): Promise<import("./downloadedFaces").InstalledFace[]>;
      faceCatalog(): Promise<import("../desktop/link/face-market.mjs").MarketFace[]>;
      installFace(id:string): Promise<import("./downloadedFaces").InstalledFace[]>;
      ensureFaces?(ids: string[]): Promise<import("./downloadedFaces").InstalledFace[]>;
      removeFace(id:string): Promise<import("./downloadedFaces").InstalledFace[]>;
      purgeFaces(): Promise<import("./downloadedFaces").InstalledFace[]>;
      profileStatus(): Promise<ProfileState>;
      /** Starts the HTTPS hosted profile page; only a short code and public URL are returned. */
      profileStart(label?: string): Promise<{ id: string; url: string; code: string; label: string }>;
      profileOpen(): Promise<void>;
      /** Checks the saved browser attempt once. A null result means the person has not finished yet. */
      profileFinish(): Promise<ProfileState["profile"]>;
      profileRefresh(): Promise<ProfileState>;
      profileHome(): Promise<ProfileState | null>;
      profileUpdate(name: string, avatar?: string): Promise<ProfileState>;
      profileDisconnect(): Promise<ProfileState>;
      profileReconnect(): Promise<ProfileState | null>;
      profileDeleteAccount(email: string): Promise<ProfileState>;
      profileOptOut(): Promise<ProfileState>;
      profileSignOut(): Promise<ProfileState>;
      profileApprove(id: string, code: string): Promise<ProfileState>;
      profileRevoke(id: string): Promise<ProfileState>;
      profileConnect(serverId: string): Promise<{ id: string; name: string; member?: true }>;
      profileMarkMigrationPrompted(): Promise<ProfileState>;
      /**
       * The models of every switched-on, connected provider. `hostId` asks one computer of the unified
       * view (a bot's or chat's own); without it, the computer Settings applies to.
       */
      models(options?: { refresh?: boolean; provider?: string; hostId?: string; computerUse?: boolean }): Promise<ModelInfo[]>;
      /**
       * "computerUse" is the Default computer-use model ("computer-use-model-v1", the owner's); null follows the current chat's model.
       * "avatar" is the owner's Avatar generation model ("avatar-generation-v2"): a regular model, never Router; null is Automatic.
       */
      setModel(
        scope: "global" | "routines" | "subagents" | "computerUse" | "avatar" | "compaction" | "upkeep" | "backup" | "botBackup" | "bot" | "chat",
        id: string | null | { hostId: string },
        value: ModelChoice | null,
        fastMode?: FastMode | null,
      ): Promise<void>;
      /** The Decision model ("decision-routing-v1"): a { provider, model } classifier, null to turn routing off. */
      setModel(scope: "decision", id: null, value: DecisionModel | null): Promise<void>;
      /** Models and providers on hold for a quota or a sign-out ("model-failover-v1"). */
      modelHolds(): Promise<ModelHold[]>;
      /** Ends one hold early; answers the holds left. */
      clearModelHold(key: string): Promise<ModelHold[]>;
      /** What delegated work would run on under the saved rules, or under `rules` when given ("orchestration-rules-v1", the owner's). */
      previewOrchestration(input: OrchestrationPreviewInput): Promise<OrchestrationPreview>;
      setPreferences(
        patch: Partial<Omit<Preferences, "model" | "computerUseModel" | "avatarModel" | "appearance" | "notifications" | "chatDisplay" | "proactive" | "workspacePrune" | "tasksMax" | "tasksPerBot" | "repliesMax" | "quickChat" | "holdDictate" | "dock">> & {
          notifications?: Partial<Omit<NotificationSettings, "quietHours">> & { quietHours?: Partial<NotificationSettings["quietHours"]> };
          appearance?: Partial<Appearance>;
          chatDisplay?: Partial<SyncedChatDisplay>;
          /** null clears the setting: the limit is then the environment's, else the default. */
          tasksMax?: number | null;
          tasksPerBot?: number | null;
          /** null clears the setting: the limit is then BOTKINS_REPLIES_MAX, else Auto. */
          repliesMax?: number | null;
          /** Only what changes: the computer lays it over what it has (desktop/proactive-settings.mjs). */
          proactive?: Partial<ProactiveSettings>;
          workspacePrune?: Partial<WorkspacePruneSettings>;
          quickChat?: Partial<{ enabled: boolean; shortcut: string }>;
          dock?: Partial<DockSetting>;
          holdDictate?: Partial<{ enabled: boolean; key: string }>;
        },
        guard?: { host: string } | Pick<import("./settingsHistory").PreferenceChange, "host" | "area" | "key" | "after">,
      ): Promise<void>;
      sideQuestion(id: string, question: string): Promise<string>;
      respond(id: string, answer: RequestAnswer): Promise<void>;
      clearApprovals(chatId?: string): Promise<void>;
      copyReply(chatId: string): Promise<void>;
      subscribe(fn: (state: State) => void): () => void;
      /** The small updates sent while a bot streams (src/hotState.ts); the whole states come through subscribe. */
      subscribeHot(fn: (message: HotMessage) => void): () => void;
      addBot(
        bot: Pick<Bot, "name" | "role" | "instructions"> &
          Partial<Pick<Bot, "look" | "summary" | "bundle">> & {
            bubbleColor?: string | null;
            /** The key of the existing agent the form started from. */
            agent?: string;
            /** The starter the form started from (desktop/starters.mjs). */
            starter?: string;
            /** Unified multi-host mode: target computer id ("local" or remote host id). */
            hostId?: string;
          },
      ): Promise<string>;
      /** The person's existing agents that can become bots. */
      importableAgents(target?: { hostId: string }): Promise<ImportableAgent[]>;
      /** Makes a bot of each agent, in the order given. Returns the new bots' ids. */
      importAgents(keys: string[]): Promise<string[]>;
      "link.pullRequests"(where: { chatId: string }, query?: string): Promise<ReturnType<Calls["link.pullRequests"]>>;
      "link.pullRequest"(input: { url: string }): Promise<ReturnType<Calls["link.pullRequest"]>>;
      "link.pullRequestDiff"(input: { url: string; path: string }): Promise<ReturnType<Calls["link.pullRequestDiff"]>>;
      openLink(url: string): Promise<void>;
      "artifacts.list": (input: { botId: string; chatId?: string; kind?: "files" | "media"; folder?: string; cursor?: string }) => Promise<{ items: Artifact[]; nextCursor: string | null }>;
      "artifacts.read": {
        (idOrPath: string, options?: { offset?: number; length?: number; /** A saved version, and the box this device draws the page in: only for a computer with "page-preview-v1". */ at?: number; screen?: PageScreen }, guard?: DocumentGuard): Promise<{ artifact: Artifact; data: string; encoding: "base64"; offset: number; nextOffset: number | null; markdownReadOnly?: boolean }>;
        (idOrPath: string, options: { versions: true }): Promise<{ versions: PageVersion[] }>;
      };
      "artifacts.saveMarkdown"(id: string, options: { version: string; markdown: string }, guard: DocumentGuard): Promise<{ version: string }>;
      // A chat's workspace files, read-only ("workspace-files-v1", desktop/workspace-files.mjs; src/FilesPanel.tsx). Optional: an older preload has none.
      "files.places"?: (chatId: string) => Promise<{ start: string; places: FilePlace[] }>;
      "files.list"?: (query: { chatId: string; path?: string; after?: { kind: "file" | "folder"; name: string }; offset?: number; limit?: number; prefetch?: boolean }) => Promise<FileListing>;
      "files.find"?: (query: { chatId: string; path?: string; query: string; limit?: number }) => Promise<{ path: string; query: string; items: { name: string; path: string; kind: "file" | "folder" }[]; more: boolean; partial: boolean }>;
      // Spaces ("spaces-v1", src/spaces.ts). The app's calls, then the link's.
      "spaces.read": (id: string) => Promise<SpaceContent>;
      "spaces.create": (input: { name: string }) => Promise<string>;
      "spaces.rename": (id: string, name: string) => Promise<void>;
      "spaces.remove": (id: string) => Promise<void>;
      "spaces.setProject": (id: string, projectId: string | null) => Promise<void>;
      "spaces.setPanelProject": (panelId: string, projectId: string | null) => Promise<void>;
      "spaces.newPanel": (input: { spaceId: string; standalone?: boolean; botId: string; prompt: string; start?: SpaceStart; refresh?: { cron: string; timezone: string }; projectId?: string; hostId?: string }) => Promise<{ chatId: string }>;
      "spaces.ask": (input: { spaceId: string; botId: string; text: string; panelId?: string; hostId?: string }) => Promise<{ chatId: string }>;
      "spaces.movePanel": (panelId: string, to: { spaceId: string; before: string | null; standalone?: boolean }) => Promise<{ id: string } | void>;
      "spaces.patchState": (panelId: string, patch: Record<string, unknown>, label?: string) => Promise<{ rev: number }>;
      "spaces.note": (panelId: string, text: string) => Promise<string>;
      "spaces.removeNote": (panelId: string, noteId: string) => Promise<void>;
      "spaces.dbQuery": (panelId: string, sql: string, params?: unknown[] | Record<string, unknown>) => Promise<{ rows: Record<string, unknown>[]; columns: string[]; truncated?: boolean }>;
      "spaces.dbExec": (panelId: string, sql: string, params?: unknown[] | Record<string, unknown>) => Promise<{ changes: number | string; lastInsertRowid: number | string | null }>;
      "spaces.versions": (panelId: string) => Promise<{ frameId: string | null; liveVersion: number | null; hasSqlite: boolean; versions: { id: string; version: number; createdAt: number; title?: string; revision?: number; hasDbSnapshot: boolean; dbBytes?: number; live: boolean }[] }>;
      "spaces.rollback": (panelId: string, versionId: string) => Promise<{ version: number; versionId: string; revision: number; frameRev: number; restoredDb: boolean }>;
      "spaces.exportSnapshot": (panelId: string) => Promise<{ name: string; title: string; html: string; capturedAt: number }>;
      "link.spaces.share": (id: string, input: SpaceShareInput) => Promise<{ link?: string }>;
      "link.spaces.newLink": (id: string) => Promise<{ link: string }>;
      "link.spaces.arrange": (input: { order: string[]; pinned: string[]; pinOrder?: string[] }) => Promise<void>;
      /** With `itemId`, only that panel or card was seen (opened). */
      "link.spaces.seen": (id: string, itemId?: string) => Promise<void>;
      "link.spaces.notify": (id: string, mode: SpaceNotify) => Promise<void>;
      "link.spaces.here": (id: string | null, panelId?: string) => Promise<void>;
      "link.team.setLinkSharing": (on: boolean) => Promise<void>;
      "link.team.setDeviceEnrollment"(memberId: string, allowed: boolean, serverId: string): Promise<OwnerTeam>;
      // Sections on the Chats page ("chat-sections-v1"): the link keeps them, for the owner here.
      /** `filters` needs "chat-section-filters-v1" on the computer in use; `chatId` files that chat in the new section. */
      "link.chats.addSection": (name: string, filters?: ChatSectionFilters, chatId?: string) => Promise<string>;
      /** `filters` left out keeps the rules; given, it replaces them. */
      "link.chats.renameSection": (id: string, name: string, filters?: ChatSectionFilters) => Promise<null>;
      "link.chats.deleteSection": (id: string) => Promise<null>;
      "link.chats.orderSections": (ids: string[]) => Promise<null>;
      "link.chats.setSection": (chatId: string, sectionId: string | null) => Promise<null>;
      "link.chat.typing": (chatId: string, typing: boolean) => Promise<null>;
      "artifacts.thumbnail": (id: string, options?: { size?: number }) => Promise<{ data: string; mime: string } | null>;
      "artifacts.resolve": (input: { chatId: string; paths: string[] }) => Promise<{ items: (Artifact | null)[] }>;
      inspectChatPaths(paths: string[]): Promise<(Pick<Artifact, "path" | "kind" | "name" | "mime" | "size" | "version"> | null)[]>;
      openChatPath(path: string, action: "open" | "reveal"): Promise<void>;
      artifactMessagePage(chatId: string, index: number, options: { runs: string[]; fork?: string }): Promise<{ runs: Run[] }>;
      artifactMessagePage(chatId: string, index: number, options: { select: "cards" | "recent" | "reply" | "updates"; run?: string; before: number; fork: string }): Promise<{ from: number; messages: (Message & { at: number })[] }>;
      artifactMessagePage(chatId: string, index: number, options: { search: string; palette: boolean; before: number; fork: string }): Promise<{ from: number; index?: number; text?: string }>;
      artifactMessagePage(chatId: string, index: number, options?: { before: number; fork: string; projection?: "rail" | "find" }): Promise<{ from: number; messages: Message[] } | null>;
      thumbnailChatPath(path: string, size?: number): Promise<{ data: string; mime: string } | null>;
      artifactMedia(id: string, localPath?: string): Promise<string>;
      closeArtifactMedia(url: string): Promise<void>;
      /** An HTML file's text, kept to be drawn in a view's sandbox while its preview is open: the frame id to load. */
      openFilePage(html: string): Promise<string>;
      closeFilePage(id: string): Promise<void>;
      /** Copies an artifact (also one on a paired computer) to this computer and opens it, or saves it where the person picks. */
      artifactCopy(id: string, action: "open" | "save", localPath?: string, guard?: DocumentGuard): Promise<{ saved: boolean; path?: string }>;
      /** Shares an artifact or local media file via native macOS ShareMenu, or reveals a local copy on other platforms. */
      artifactShare(id: string, localPath?: string): Promise<{ shared: boolean; method: "share-menu" | "reveal"; path?: string }>;
      /** The current PDF snapshot, exported on this device even when its source is remote. */
      exportPdf(name: string, bytes: Uint8Array, action: "save" | "share"): Promise<{ method: "saved" | "cancelled" | "share-menu" | "reveal" | "mail"; path?: string }>;
      setPdfDirty(dirty: boolean): void;
      previewChatPath(path: string, options?: { offset?: number; length?: number }): Promise<{ artifact: Artifact; data: string; encoding: "base64"; offset: number; nextOffset: number | null }>;
      updateBot(
        id: string,
        data: Partial<
          Pick<
            Bot,
            | "role"
            | "instructions"
            | "name"
            | "clarificationInstructions"
            | "summary"
            | "look"
          >
        > & { /** A voice of its own for this bot; null clears it. */ voice?: BotVoice | null; /** Per-bot message bubble color (#rrggbb); empty string or null resets to default. */ bubbleColor?: string | null },
      ): Promise<void>;
      // Agent management
      setBotFlags(
        id: string,
        patch: Partial<Pick<Bot, "pinned" | "hidden" | "sectionId" | "teamwork">>,
      ): Promise<void>;
      makePrimary(id: string): Promise<void>;
      reorderBots(ids: string[]): Promise<void>;
      duplicateBot(id: string): Promise<string>;
      deleteBot(id: string): Promise<void>;
      // Bot templates
      saveTemplate(botId: string, name?: string): Promise<string>;
      renameTemplate(id: string, name: string): Promise<void>;
      deleteTemplate(id: string): Promise<void>;
      /** Asks where to save, then writes the template or bot as a shareable file. False when cancelled. */
      exportTemplate(target: { templateId?: string; botId?: string }): Promise<boolean>;
      /** Asks for a template file someone shared and adds it. Null when cancelled. */
      importTemplate(): Promise<string | null>;
      addSection(name: string): Promise<string>;
      renameSection(id: string, name: string): Promise<void>;
      deleteSection(id: string): Promise<void>;
      orderSections(ids: string[]): Promise<void>;
      setChatFlags(
        id: string,
        patch: Partial<Pick<Chat, "pinned" | "archived" | "unread" | "updatesSeenAt">>,
      ): Promise<void>;
      markChatsRead(ids: string[]): Promise<void>;
      renameChat(id: string, title: string): Promise<void>;
      regenerateChatTitle(id: string): Promise<string>;
      /** A chat's transcript as a file ("chat-export-v1"): `{ name, text }`. The computer that holds the chat lays it out. */
      exportChatText(id: string, options?: ChatExportOptions): Promise<{ name: string; text: string }>;
      /** The same, for a chat on this computer, with no size limit (the window's own). */
      exportChatHere(id: string, options?: ChatExportOptions): Promise<{ name: string; text: string }>;
      deleteChat(id: string): Promise<void>;
      /** The person's answer to a Feed post, idea or goal. Returns a new goal's id for "goal". */
      // Projects and Project Changes
      addProject(): Promise<string | null>;
      renameProject(id: string, name: string): Promise<void>;
      removeProject(id: string): Promise<void>;
      setChatProject(chatId: string, projectId: string | null, mode?: ChatMode, folder?: string | null): Promise<void>;
      projectChanges(id: string, folder?: string): Promise<ProjectChanges>;
      projectDiff(id: string, file: string, folder?: string): Promise<{ text: string; truncated: boolean }>;
      projectCommit(id: string, message: string, folder?: string): Promise<string>;
      revealProject(id: string, folder?: string): Promise<string>;
      // Project workspaces, to-dos and agent access
      createProject(data: ProjectInput): Promise<string>;
      editProjectFolder(id: string, action: "add" | "remove" | "default", path: string): Promise<string[]>;
      chatProjectFolder(id: string): Promise<string | null>;
      setChatFolder(id: string, path: string | null): Promise<void>;
      cloneProjectRepository(repository: string, parent?: string, id?: string, data?: { name?: string; description?: string }): Promise<string>;
      updateProject(id: string, patch: Partial<Omit<ProjectInput, "folder">> & { folder?: string | null; mode?: ChatMode; shipBypassRules?: boolean }): Promise<void>;
      /** Asks for a folder and gives it to the project. Null when cancelled. */
      chooseProjectFolder(id: string, append?: boolean): Promise<string | null>;
      /** A new chat in a project with one bot, or 2 to 6 for a group. Every bot needs access. */
      startProjectChat(botIds: string[], projectId: string, mode?: ChatMode, folder?: string | null): Promise<string>;
      /** A project's own chat, made the first time ("project-chat-v1"). `botId` is the agent it starts with. Returns its id. */
      projectChat?(projectId: string, botId?: string): Promise<string>;
      setProjectCoordinator?(projectId: string, coordinator: CoordinatorSetting | null): Promise<CoordinatorSetting | null>;
      projectBrief?(projectId: string): Promise<ProjectBrief>;
      setProjectBrief?(projectId: string, text: string): Promise<ProjectBrief>;
      projectThreadStatus?(projectId: string): Promise<unknown>;
      /** Decision-model routing ("decision-routing-v1"): the decision models to pick from, and Test routing. */
      decisionModels?(): Promise<DecisionModelEntry[]>;
      /** Botkins Router ("model-router-v1"): its settings and pool, and changing them. */
      routerStatus?(): Promise<RouterStatus>;
      setRouter?(patch: Partial<RouterSetting> | { edit: RouterModelEdit }): Promise<RouterStatus>;
      testProjectRouting?(projectId: string, message: string, model?: DecisionModel): Promise<RoutingTest>;
      startProjectThread?(projectId: string, options: { botId: string; prompt: string; where?: "worktree" | "checkout" | "chat"; title?: string }): Promise<{ chatId: string; where: string; branch?: string }>;
      /** Jobs (desktop/jobs.mjs): where a project's jobs start, and the setup commands of its repository. */
      projectJobSetup(projectId: string, folder?: string): Promise<JobSetup>;
      /** The person saw the setup commands (`hash` is from projectJobSetup) and said yes. */
      approveJobSetup(projectId: string, folder: string | undefined, hash: string): Promise<string>;
      /** One job per bot: a chat, a worktree (unless where is "checkout"), the setup, then the prompt. The chats' ids. */
      startProjectJob(projectId: string, options: JobStart): Promise<string[]>;
      projectJobStatus(chatId: string): Promise<JobStatus>;
      bringInJob(chatId: string, message?: string): Promise<{ ok: true; commit: string } | { ok: false; conflicts: string[] }>;
      catchUpJob(chatId: string): Promise<void>;
      removeJobWorktree(chatId: string): Promise<void>;
      startJobTurn(chatId: string): Promise<void>;
      /** Attaches an artifact to a project; one already there moves to the front. Answers the project's list afterwards. */
      addProjectArtifact(projectId: string, artifactId: string): Promise<string[]>;
      removeProjectArtifact(projectId: string, artifactId: string): Promise<string[]>;
      /** A project's artifacts as they are now, newest attached first. One that is gone is not among them. */
      projectArtifacts(projectId: string): Promise<{ items: Artifact[] }>;
      /** A project's notebook ("project-notebook-v1"): the overview (default), the journal (newest first) or its wiki pages and suggestions. */
      projectNotebook(projectId: string, query?: NotebookQuery): Promise<NotebookPage>;
      /** Writes a note as the owner. The computer says who wrote it; `input` has no author. */
      saveProjectNote(projectId: string, input: NotebookInput): Promise<NotebookNote>;
      // A channel's shared work ("channel-work-v1", desktop/channel-work.mjs).
      "channelWork.repositories"(...args: Parameters<ChannelWorkCalls["channelWork.repositories"]>): Promise<ReturnType<ChannelWorkCalls["channelWork.repositories"]>>;
      "channelWork.grow"(...args: Parameters<ChannelWorkCalls["channelWork.grow"]>): Promise<ReturnType<ChannelWorkCalls["channelWork.grow"]>>;
      "channelWork.update"(...args: Parameters<ChannelWorkCalls["channelWork.update"]>): Promise<ReturnType<ChannelWorkCalls["channelWork.update"]>>;
      "channelWork.saveGoal"(...args: Parameters<ChannelWorkCalls["channelWork.saveGoal"]>): Promise<ReturnType<ChannelWorkCalls["channelWork.saveGoal"]>>;
      "channelWork.removeGoal"(...args: Parameters<ChannelWorkCalls["channelWork.removeGoal"]>): Promise<ReturnType<ChannelWorkCalls["channelWork.removeGoal"]>>;
      "channelWork.saveBrief"(...args: Parameters<ChannelWorkCalls["channelWork.saveBrief"]>): Promise<ReturnType<ChannelWorkCalls["channelWork.saveBrief"]>>;
      "channelWork.history"(...args: Parameters<ChannelWorkCalls["channelWork.history"]>): Promise<ReturnType<ChannelWorkCalls["channelWork.history"]>>;
      "channelWork.restore"(...args: Parameters<ChannelWorkCalls["channelWork.restore"]>): Promise<ReturnType<ChannelWorkCalls["channelWork.restore"]>>;
      "channelWork.attachRepo"(...args: Parameters<ChannelWorkCalls["channelWork.attachRepo"]>): Promise<ReturnType<ChannelWorkCalls["channelWork.attachRepo"]>>;
      "channelWork.detachRepo"(...args: Parameters<ChannelWorkCalls["channelWork.detachRepo"]>): Promise<ReturnType<ChannelWorkCalls["channelWork.detachRepo"]>>;
      "channelWork.syncRepo"(...args: Parameters<ChannelWorkCalls["channelWork.syncRepo"]>): Promise<ReturnType<ChannelWorkCalls["channelWork.syncRepo"]>>;
      "channelWork.resolveConflict"(...args: Parameters<ChannelWorkCalls["channelWork.resolveConflict"]>): Promise<ReturnType<ChannelWorkCalls["channelWork.resolveConflict"]>>;
      resolveProjectNote(projectId: string, noteId: string, reason?: string): Promise<NotebookNote>;
      /** A channel's guest links ("channel-guests-v1", shared/guests.ts): the owner's alone. */
      guestLinks(channel: string): Promise<GuestLinks>;
      createGuestLink(channel: string, input?: GuestPatch): Promise<MadeGuestLink>;
      updateGuestLink(channel: string, id: string, patch: GuestPatch): Promise<GuestLink>;
      renewGuestLink(channel: string, id: string): Promise<MadeGuestLink>;
      turnOffGuestLink(channel: string, id: string): Promise<GuestLink>;
      previewGuests(channel: string): Promise<GuestPreview>;
      addTodo(projectId: string, text: string): Promise<string>;
      updateTodo(projectId: string, todoId: string, patch: { text?: string; done?: boolean }): Promise<void>;
      deleteTodo(projectId: string, todoId: string): Promise<void>;
      moveTodo(projectId: string, todoId: string, delta: -1 | 1): Promise<void>;
      setBotAccess(botId: string, access: BotAccessGrant): Promise<void>;
      openApp(id: string): Promise<void>;
      takePrefill(): Promise<{ chatId?: string; text: string; panelId?: string; spaceId?: string } | null>;
      linkPreview(url: string): Promise<LinkPreview | null>;
      // Tasks board
      saveTask(data: TaskInput): Promise<string>;
      moveTask(id: string, status: TaskStatus | "archived", options?: { note?: string }): Promise<void>;
      reviewTask(id: string, decision: "approved" | "changes_requested", note?: string): Promise<BotTask>;
      interjectTask?(id: string, text: string, options?: { kind?: "update" | "correction" }): Promise<{ id: string; update: TaskUpdate; delivery: TaskUpdateDelivery; deliveryNote?: string }>;
      /** Task pipelines ("task-pipelines-v1"). */
      taskPipelines?(projectId?: string | null): Promise<TaskPipeline[]>;
      saveTaskPipeline?(pipeline: { id?: string; name: string; description?: string; projectId?: string | null; stages: PipelineStage[] }): Promise<TaskPipeline>;
      deleteTaskPipeline?(id: string): Promise<void>;
      setProjectPipeline?(projectId: string, pipelineId: string | null): Promise<string | null>;
      setProjectShipBypassRules?(projectId: string, enabled: boolean): Promise<boolean>;
      setTaskPipeline?(taskId: string, pipelineId: string | null): Promise<string>;
      moveTaskStage?(taskId: string, stageId: string, note?: string): Promise<string>;
      taskStageGate?(taskId: string, decision: "approve" | "send_back" | "ship", note?: string): Promise<string>;
      taskNotes(id: string): Promise<TaskWorkingNote[]>;
      startTask(id: string): Promise<void>;
      deleteTask(id: string): Promise<void>;
      // Event-based Workflows
      workflowsList(): Promise<{ workflows: Workflow[]; runs: WorkflowRun[] }>;
      workflowCreate(data: WorkflowInput): Promise<Workflow>;
      workflowUpdate(id: string, patch: Partial<WorkflowInput>): Promise<Workflow>;
      workflowCredentialChoices(input?: { query?: string; refresh?: boolean }): Promise<WorkflowCredentialChoicesResponse>;
      workflowDelete(id: string): Promise<boolean>;
      workflowPause(id: string): Promise<Workflow>;
      workflowResume(id: string): Promise<Workflow>;
      workflowRun(id: string, options?: { triggerNodeId?: string; inputs?: Record<string, unknown> }): Promise<WorkflowRun>;
      workflowRetryRun(runId: string, nodeId?: string | null, options?: { allowUncertainRetry?: boolean }): Promise<WorkflowRun>;
      workflowRespondApproval(runId: string, nodeId: string | null, decision: "approved" | "rejected", note?: string): Promise<WorkflowRun>;
      workflowCancelRun(runId: string): Promise<WorkflowRun>;
      workflowRotateWebhookSecret(workflowId: string, nodeId: string): Promise<{ routeId: string; secret: string }>;
      workflowSetWebhookSecret(workflowId: string, nodeId: string, secret: string): Promise<{ ok: boolean; routeId: string; hasSecret: boolean }>;
      workflowGithubStatus(options?: { includeRepos?: boolean }): Promise<WorkflowGithubStatus>;
      workflowGithubSignInStart(): Promise<WorkflowGithubSignIn>;
      workflowGithubSignInCancel(): Promise<WorkflowGithubStatus>;
      workflowGithubCatalog(options?: { repos?: string[]; repo?: string; includeLabels?: boolean; includeAssignees?: boolean }): Promise<WorkflowGithubCatalog>;
      workflowGithubDeliveries(workflowId: string, nodeId?: string): Promise<WorkflowGithubDelivery[]>;
      workflowGithubReplayLast(workflowId: string, nodeId?: string): Promise<WorkflowRun>;
      // Botkins Agent GitHub App (owner-only)
      githubAgentStatus(): Promise<GithubAgentStatus>;
      githubAgentInstallUrl(): Promise<GithubAgentInstallUrl>;
      githubAgentRefresh(): Promise<GithubAgentStatus>;
      githubAgentSetRepo(
        repo: string,
        patch: { answerMentions?: boolean; defaultBotId?: string | null; allowlist?: string[] | string },
      ): Promise<GithubAgentStatus>;
      githubAgentSetSettings(patch: { relayUserTokenFallback?: boolean }): Promise<GithubAgentStatus>;
      githubAgentUnbind(installationId: number): Promise<GithubAgentStatus>;
      workflowExport(id: string): Promise<boolean>;
      workflowImport(): Promise<{ workflow: Workflow; unresolvedAgents: string[] } | null>;
      workflowExportText(id: string): Promise<string>;
      workflowImportText(raw: string, agentMap?: Record<string, string>): Promise<{ workflow: Workflow; unresolvedAgents: string[] }>;
      // Channel Hooks (owner-only)
      channelsList(): Promise<ChannelConnection[]>;
      channelRemoteBots(ref?: string | { hostId?: string } | null): Promise<ChannelRemoteBotHost[]>;
      channelAdd(input: {
        kind: ChannelKind;
        label?: string;
        transport?: string;
        botId?: string;
        botHostId?: string | null;
        botName?: string | null;
        botHostName?: string | null;
        nodeHostId?: string;
        secrets?: Record<string, string>;
        policy?: Partial<ChannelPolicy>;
        enabled?: boolean;
      }): Promise<ChannelConnection>;
      channelUpdate(ref: string, patch: Record<string, unknown>): Promise<ChannelConnection>;
      channelRemove(ref: string): Promise<{ removed: boolean }>;
      channelBind(ref: string, botId: string, options?: ChannelBindOptions | string): Promise<ChannelConnection>;
      channelSetPolicy(ref: string, patch: Record<string, unknown>): Promise<ChannelConnection>;
      channelPause(ref: string): Promise<ChannelConnection>;
      channelResume(ref: string): Promise<ChannelConnection>;
      channelPairList(ref?: string | null): Promise<ChannelPairing[]>;
      channelPairApprove(code: string, ref?: string | null): Promise<{ approved: boolean; senderId: string; connectionId: string }>;
      channelPairDeny(code: string, ref?: string | null): Promise<{ denied: boolean; senderId: string; connectionId: string }>;
      channelTest(ref: string): Promise<{ ok: boolean; state: string; detail: string; identity?: string }>;
      channelLogs(ref?: string | null, options?: { limit?: number }): Promise<ChannelAuditEntry[]>;
      /** Approved conversations a routine or a workflow step may notify. `hint` (a bot id) routes the call in the unified view. Missing on an older main process. */
      channelNotifyDestinations?(ref?: string | null, hint?: string): Promise<ChannelNotifyDestination[]>;
      onPrefill(fn: (data: { chatId?: string; text: string; panelId?: string; spaceId?: string }) => void): () => void;
      /** The person really clicked or pressed a key inside a custom view (its id). Missing on an older main process. */
      onFrameGesture?(fn: (data: { frame: string }) => void): () => void;
      /** Real key press caught in the main process while focus is in a subframe ("toggle" or "escape"). */
      onPanelKey?(fn: (data: { key: "toggle" | "escape" }) => void): () => void;
      /** Tells the main window the opened space panel's active frame ids, or [] when none is open. */
      setPanelOpen?(frameIds: string[]): void;
      boardAct(id: string, action: "read" | "unread" | "clear" | "done" | "reopen" | "yes" | "goal" | "notToday" | "up" | "down" | "delete", value?: string): Promise<string | undefined>;
      /** Reads this person's steerable Feed Brief ("feed-brief-v1"). */
      feedBrief(): Promise<FeedBriefState>;
      inboxTodos(request: import("./shared/inboxTodos").InboxTodoRequest, guard: { hostId: string; selection: number }): Promise<import("./shared/inboxTodos").InboxTodoView>;
      /** Saves this person's steerable Feed Brief ("feed-brief-v1") and queues one fresh Feed post when text changed. */
      setFeedBrief(text: string): Promise<FeedBriefSaveResult>;
      /** A Following up row's source and history ("continuous-improvement-v1"). */
      improvementRead(input: ImprovementQuery): Promise<ImprovementReadResult>;
      /** One versioned Following up change. Retry the exact command after an interruption. */
      improvementMutate(input: ImprovementCommand): Promise<ImprovementMutationResult>;
      /** Creates a top-level goal or level-1 subgoal ("goal-workspaces-v1"). */
      goalCreate?(input: GoalCreateInput, guard?: { hostId: string; selection: number }): Promise<BoardItem>;
      /** Reads a goal's board record, subgoals, study state, progress log, briefing letters, notes, and files ("goal-workspaces-v1"). */
      goalRead?(goalId: string, opts?: GoalReadOptions): Promise<GoalWorkspaceDetail>;
      /** Appends a dated §4 provenance progress entry to a goal's progress.jsonl ("goal-workspaces-v1"). */
      goalProgressAdd?(goalId: string, input: GoalProgressAddInput): Promise<GoalProgressAddResult>;
      /** Saves a goal's GOAL.md workspace document ("goal-workspaces-v1"). */
      goalDocSave?(goalId: string, text: string): Promise<{ goalId: string; bytes: number; updatedAt: number }>;
      /** Saves a markdown note inside a goal's notes/ folder ("goal-workspaces-v1"). */
      goalNoteSave?(goalId: string, relPath: string, text: string): Promise<{ goalId: string; path: string; bytes: number; updatedAt: number }>;
      /** Marks a Goal Briefing Letter read or unread ("goal-workspaces-v1"). */
      goalLetterRead?(goalId: string, date: string, read?: boolean): Promise<{ goalId: string; date: string; read: boolean; readAt?: number }>;
      /** Lists owner-only S20 inferred goal leads for a bot ("goal-workspaces-v1"). */
      goalLeads?(botId: string, opts?: { includeResolved?: boolean }): Promise<GoalLeadEntry[]>;
      /** Converts or dismisses an owner-only S20 inferred goal lead ("goal-workspaces-v1"). */
      goalLeadRespond?(botId: string, leadId: string, decision: "convert" | "dismiss", opts?: { title?: string; category?: string; body?: string; parentGoalId?: string }): Promise<{ lead: GoalLeadEntry; goal?: BoardItem }>;
      // Chat canvas
      chooseFiles(): Promise<Attachment[]>;
      /** Keeps data pasted or dropped with no file behind it (a screenshot, "Copy image") and answers the file to attach. */
      savePastedFile(input: { name: string; type: string; bytes: Uint8Array }): Promise<Attachment>;
      /** The files copied in Finder or Explorer, read from the system clipboard in the main process. */
      clipboardFiles(): Promise<Attachment[]>;
      /** Resolves a dropped or pasted File to its path. Synchronous, in the preload. */
      pathForFile(file: File): string;
      reactToMessage(chatId: string, index: number, time: number | null, emoji: string, writeId?: string): Promise<NonNullable<Message["reactions"]>>;
      "chat.cardAction"(chatId: string, target: number | string, action: "dispatch" | "dismiss"): Promise<ChatCardActionResult>;
      "chat.a2uiAction"(chatId: string, payload: A2uiActionPayload, target?: { hostId: string | null; unified: boolean; selection?: number }): Promise<ChatA2uiActionResult>;
      "chat.confirmRecipeWorkflow"(chatId: string, token: string, approved: boolean): Promise<{ started: boolean }>;
      "chat.saveWidget"(chatId: string, cardId: string, options: WidgetSave): Promise<WidgetReceipt>;
      "chat.a2uiFunction"(chatId: string, payload: A2uiFunctionRpcPayload): Promise<ChatA2uiFunctionResult>;
      "chat.a2uiPatchData"(chatId: string, payload: A2uiPatchDataPayload): Promise<ChatA2uiPatchDataResult>;
      showEmojiPanel(): Promise<void>;
      forkChat(chatId: string, messageIndex: number): Promise<string>;
      retry(runId: string): Promise<void>;
      compact(chatId: string): Promise<void>;
      unqueue(chatId: string, itemId: string): Promise<void>;
      /** Steers the running turn if supported, otherwise interrupts and sends this message next (pass mode: "interrupt" to interrupt even when steerable). */
      sendNow(chatId: string, itemId: string, options?: { mode?: "steer" | "interrupt" }): Promise<void>;
      copyText(text: string): Promise<void>;
      saveCardImage(
        rect: { x: number; y: number; width: number; height: number },
        suggestedName?: string,
      ): Promise<{ saved: boolean; path?: string }>;
      saveMessagePdf(
        html: string,
        title?: string,
      ): Promise<{ saved: boolean; path?: string }>;
      /** Saves a chat's transcript on this computer, with the save dialog ("chat-export-v1"). */
      saveChatExport(file: { name: string; text: string }): Promise<{ saved: boolean; path?: string }>;
      // Skills and MCP servers (Settings)
      /** Adds a server, or changes one when `id` is set. Returns its id. */
      saveMcpServer(data: McpServerInput): Promise<string>;
      setMcpServerEnabled(id: string, enabled: boolean): Promise<void>;
      removeMcpServer(id: string): Promise<void>;
      /** Connects to one server and reports its status and tools. Takes a few seconds. */
      /** `status` is "connected", "needs-auth" (sign in first), "failed", "pending" and so on. */
      testMcpServer(id: string): Promise<{ status: string; tools: string[] }>;
      /**
       * Signs in to a remote server with OAuth: opens the person's browser and resolves when they
       * finish (rejects when they cancel, deny or it times out after five minutes). Turns OAuth on
       * for a server that turned out to need it.
       */
      signInMcpServer(id: string): Promise<McpAuth>;
      /** Stops waiting for a sign-in that is open in the browser. */
      cancelMcpSignIn(id: string): Promise<boolean>;
      signOutMcpServer(id: string): Promise<void>;
      /** The vault: every stored credential, without secrets. */
      credentials(): Promise<Credentials>;
      /** Removes one credential. An OAuth sign-in is signed out; a key must then be entered again on its server. */
      removeCredential(id: string): Promise<void>;
      /**
       * For a locked vault only: sets it aside (the file is renamed, not deleted) and starts an
       * empty one. Every key and sign-in then has to be entered again. Ask the person first.
       */
      resetVault(): Promise<void>;
      // Settings › Credentials: saved credentials and password managers (desktop/savedcredentials.mjs).
      // None of these ever returns a value.
      /** Every saved credential, by name. `locked`: they can be listed but not changed or read. */
      savedCredentials(): Promise<{ locked?: boolean; entries: SavedCredential[] }>;
      /** Adds one typed in here, or changes one (`id`). `value: null` keeps the saved value. Returns the id. */
      saveSavedCredential(input: SavedCredentialInput): Promise<string>;
      removeSavedCredential(id: string): Promise<void>;
      /** Whether it can be read right now. Never the value. */
      checkSavedCredential(id: string): Promise<{ ok: boolean; message?: string }>;
      /** 1Password, Bitwarden and Proton Pass, each with its state. `refresh` looks again now. */
      passwordManagers(refresh?: boolean): Promise<PasswordManagerStatus[]>;
      protonPassInstallPlan: ProtonCalls["plan"];
      protonPassInstall: ProtonCalls["install"];
      protonPassSignInStart: ProtonCalls["start"];
      protonPassSignInRead: ProtonCalls["read"];
      protonPassSignInInput: ProtonCalls["input"];
      protonPassSignInCancel: ProtonCalls["cancel"];
      protonPassDisconnect: ProtonCalls["disconnect"];
      /** Bitwarden: the master password goes to its tool and isn't kept. */
      unlockPasswordManager(manager: PasswordManagerId, password: string): Promise<PasswordManagerStatus>;
      lockPasswordManager(manager: PasswordManagerId): Promise<PasswordManagerStatus>;
      passwordManagerVaults(manager: PasswordManagerId): Promise<PasswordManagerVault[]>;
      passwordManagerItems(manager: PasswordManagerId, vaultId: string, query?: string): Promise<PasswordManagerItem[]>;
      /** One item with its fields, as labels only. */
      passwordManagerItem(manager: PasswordManagerId, vaultId: string, itemId: string): Promise<PasswordManagerItem>;
      /** Saves a field of a manager's item as a credential that is read from there each time. Returns its id. */
      linkPasswordManagerField(input: { manager: PasswordManagerId; vaultId: string; itemId: string; fieldId: string; name: string }): Promise<string>;
      /** Explicitly copies a field from a password manager into the Botkins vault (marked as a copy). Returns its id. */
      copyPasswordManagerField(input: { manager: PasswordManagerId; vaultId: string; itemId: string; fieldId: string; name: string }): Promise<string>;
      /** Lists standing bot credential grants (metadata only; never values). */
      credentialGrants(filter?: { botId?: string; credentialId?: string }): Promise<CredentialGrant[]>;
      /** Creates or updates a standing bot credential grant (owner only). */
      setCredentialGrant(input: {
        botId: string;
        botName?: string;
        credentialId: string;
        credentialName?: string;
        destination: string;
        operation: string;
        level: CredentialGrantLevel;
      }): Promise<CredentialGrant>;
      /** Revokes one standing credential grant by id. */
      revokeCredentialGrant(id: string): Promise<boolean>;
      /** Recent credential use audit entries (who, what, where, when, outcome — never values). */
      credentialAudit(options?: { limit?: number; botId?: string; credentialId?: string }): Promise<CredentialAuditEntry[]>;
      /** Lists standing per-recipient outbound email/iMessage approvals (owner-device-only). */
      recipientGrants(filter?: { botId?: string; channel?: "email" | "imessage"; connector?: string }): Promise<RecipientGrant[]>;
      /** Creates or updates a standing per-recipient approval (owner-device-only). */
      setRecipientGrant(input: {
        botId: string;
        botName?: string;
        channel: "email" | "imessage";
        connector: string;
        recipient: string;
        account?: string;
      }): Promise<RecipientGrant>;
      /** Immediately revokes one standing per-recipient approval by id. */
      revokeRecipientGrant(id: string): Promise<boolean>;
      /** Recent recipient approval audit entries (no message content). */
      recipientAudit(options?: { limit?: number; botId?: string; channel?: string; connector?: string }): Promise<RecipientAuditEntry[]>;
      /** Lists active in-memory protected OTP handles (safe metadata only — never digits). */
      otpHandles(): Promise<OtpHandleMeta[]>;
      /** Immediately wipes and discards one in-memory protected OTP handle. */
      revokeOtpHandle(id: string): Promise<boolean>;
      /** Grouped overview counts for the unified Permissions screen. */
      permissionsOverview(): Promise<PermissionsOverview>;
      /** Routine connector scopes (all routines, or one routine with bot narrowing caps). */
      routineToolScopes(routineId?: string): Promise<{ routines: RoutineScopeSummary[] } | RoutineScopeSummary>;
      /** Sets or clears one routine's connector scope (inherit, off, read, write). */
      setRoutineToolScope(routineId: string, target: string, level: ConnectorScopeLevel): Promise<RoutineScopeSummary>;
      /** Space connector scopes (all Spaces, or one Space). */
      spaceToolScopes(spaceId?: string): Promise<{ spaces: SpaceScopeSummary[] } | SpaceScopeSummary>;
      /** Sets or clears one Space's connector scope (inherit, off, read, write). */
      setSpaceToolScope(spaceId: string, target: string, level: ConnectorScopeLevel): Promise<SpaceScopeSummary>;
      /** External agents directory, templates, invitations, listener status and resource catalog ("external-agents-v1"). */
      externalAgentsOverview(): Promise<ExternalAgentsOverview>;
      externalAgentDetail(principalId: string): Promise<ExternalAgentDetail>;
      externalAgentCreateInvitation(input?: { roleId?: string; overrides?: ExternalPolicyPartial; note?: string; ttlMs?: number; setup?: ExternalSetupPrefs }): Promise<ExternalCreatedInvitation>;
      externalAgentRevokeInvitation(invitationId: string): Promise<ExternalAgentsOverview>;
      externalAgentSetRole(principalId: string, roleId: string): Promise<ExternalAgentDetail>;
      externalAgentSetOverrides(principalId: string, overrides: ExternalPolicyPartial): Promise<ExternalAgentDetail>;
      externalAgentSetSetup(principalId: string, setup: ExternalSetupPrefs): Promise<ExternalAgentDetail>;
      externalAgentRevoke(principalId: string): Promise<ExternalAgentsOverview>;
      externalAgentSaveRole(input: { id?: string; name: string; policy: ExternalPolicyPartial }): Promise<{ role: ExternalRole; roles: ExternalRole[] }>;
      externalAgentDeleteRole(roleId: string): Promise<{ roles: ExternalRole[] }>;
      externalAgentIssueCredential(principalId: string): Promise<ExternalIssuedCredential>;
      externalAgentRotateCredential(credentialId: string): Promise<ExternalIssuedCredential>;
      externalAgentRevokeCredential(credentialId: string): Promise<ExternalAgentDetail>;
      externalAgentAudit(options?: { principalId?: string; before?: number; limit?: number }): Promise<ExternalAuditEvent[]>;
      walletProfile(): Promise<WalletProfile>;
      walletSaveProfile(profile: WalletProfile): Promise<WalletProfile>;
      shopWalletStatus(): Promise<ShopWalletStatus>;
      shopWalletAction(input: ShopWalletAction): Promise<ShopWalletStatus>;
      /** Stripe Link Agent Wallet connection status, spend limits, and verification status (never tokens). */
      linkWalletStatus(options?: { refresh?: boolean }): Promise<LinkWalletStatus>;
      /** Start Link OAuth device-flow sign-in (returns public URL + user_code only). */
      linkWalletConnectStart(): Promise<NonNullable<LinkWalletStatus["pending"]>>;
      /** Poll active Link OAuth device-flow sign-in once. */
      linkWalletConnectPoll(id?: string): Promise<{ status: string; intervalSec?: number; error?: string; wallet?: LinkWalletStatus }>;
      /** Cancel pending Link OAuth device-flow sign-in. */
      linkWalletConnectCancel(): Promise<{ cancelled: boolean }>;
      /** Revoke and wipe connected Link wallet tokens from the vault. */
      linkWalletDisconnect(): Promise<{ disconnected: boolean; revoked: boolean; toolPolicy?: HostToolFamilyPolicy }>;
      /** List recent spend requests from Link (metadata only). */
      linkWalletList(options?: { includeHistory?: boolean }): Promise<Array<Record<string, unknown>>>;
      /** Cancel an open Link spend request by ID. */
      linkWalletCancel(id: string): Promise<Record<string, unknown>>;
      /** Local agent payment audit log entries (never contains PAN, CVC, or tokens). */
      linkWalletAudit(options?: { limit?: number }): Promise<LinkPaymentAuditEntry[]>;
      /** Adds the servers in pasted MCP JSON ({ "mcpServers": { … } }). */
      importMcpServers(json: string, options?: { bots?: InstallBotsScope }): Promise<{ added: string[]; skipped: string[] }>;
      /** Asks for a JSON file and adds its servers. null when the person cancels. */
      importMcpServerFile(options?: { bots?: InstallBotsScope }): Promise<{ added: string[]; skipped: string[] } | null>;
      /** Every skill Botkins can see, plus the linked skill folders and plugin folders. */
      skills(): Promise<{ skills: SkillInfo[] } & SkillFolders>;
      /** One of Botkins' own skills, for editing. */
      readSkill(name: string): Promise<{ name: string; description: string; instructions: string }>;
      /** Creates a skill, or rewrites one of Botkins' own when `original` is its current name. Returns its name. */
      saveSkill(data: { name: string; description: string; instructions: string; original?: string; bots?: InstallBotsScope }): Promise<string>;
      removeSkill(name: string): Promise<void>;
      /** Creates a script command, or rewrites one when `original` is its current name ("script-commands-v1"). Returns its name. */
      "skills.saveScript"(data: ScriptCommand & { original?: string }): Promise<string>;
      "skills.readScript"(name: string): Promise<ScriptCommand>;
      setSkillEnabled(name: string, enabled: boolean): Promise<void>;
      /** Asks for a folder: a skill is copied in; a folder of skills or a plugin is linked. null when cancelled. */
      /** A plugin folder is installed as a plugin, switched off (`id`, `enabled: false`); it is never linked as a folder of skills. */
      addSkillFolder(options?: { bots?: InstallBotsScope }): Promise<{ kind: "skill" | "plugin" | "folder"; name: string; count?: number; id?: string; enabled?: boolean } | null>;
      /** The same, for a folder chosen with the folder browser on the computer in use (another computer has no dialog here). */
      addSkillFolderAt(path: string, options?: { bots?: InstallBotsScope }): Promise<{ kind: "skill" | "plugin" | "folder"; name: string; count?: number; id?: string; enabled?: boolean } | null>;
      removeSkillFolder(id: string): Promise<void>;
      revealSkill(name: string): Promise<void>;
      /** Which skills (names) and MCP servers (ids) one bot leaves out. */
      setBotIntegrations(botId: string, patch: { skillsOff?: string[]; mcpOff?: string[] }): Promise<void>;
      /** Per-bot tool catalog grouped by family with effective Always / On demand / Off settings. */
      botTools(botId: string): Promise<BotToolsSummary>;
      /** Sets a bot's tool policy for a family or individual tool (always, deferred, off, or default/null to clear). */
      setBotToolPolicy(botId: string, target: string, setting: BotToolSetting | "default" | null, options?: { scope?: "family" | "tool" }): Promise<BotToolsSummary>;
      /** Reads the host-level default for one tool family (or all host family defaults when omitted). */
      hostToolPolicy(family: string): Promise<HostToolFamilyPolicy>;
      /** Sets or clears a host-level default for a tool family (always, deferred, off, or default/null to clear). */
      setHostToolPolicy(family: string, setting: BotToolSetting | "default" | null): Promise<HostToolFamilyPolicy>;
      /**
       * Changes what a bot's Proactive agent is set to (only what `patch` names), or with null forgets it. Needs "proactive-agent-v2";
       * `setUp` and `people` need "proactive-team-v1". The computer checks who calls (desktop/link/proactive-rules.mjs).
       */
      setBotProactive(botId: string, patch: ProactivePatch | null): Promise<void>;
      /**
       * "take" and "alternative" start a normal turn with the chosen offer. "later" snoozes the topic for a day.
       */
      proactiveAct(botId: string, runId: string, action: ProactiveAction): Promise<{ chatId?: string; until?: number }>;
      /** Sets per-connector Background Sync ("background-sync-v1", owner only). */
      setBackgroundSync(kind: "mcp" | "mac" | "composio", target: string, setting: BackgroundSyncSetting): Promise<void>;
      /** Sets or resets per-connection source guidance (owner only). */
      setSourceRecordTypes(kind: "mcp" | "mac" | "composio", target: string, recordTypes: SourceRecordType[] | null): Promise<void>;
      /** Queries proactive run traces for a bot ("proactive-traces-v1", owner only). */
      proactiveTraces(botId: string, query?: ProactiveTraceQuery): Promise<ProactiveTrace[]>;
      /** Looks up one proactive run trace by runId or trace id ("proactive-traces-v1", owner only). */
      proactiveTrace(botId: string, runId: string): Promise<ProactiveTrace | null>;
      // Marketplace plugins (`plugins-v1`, docs/plugins.md). Dotted names match the link contract.
      "plugins.marketplaces"(): Promise<PluginMarketplace[]>;
      "plugins.addMarketplace"(source: string): Promise<PluginMarketplace>;
      "plugins.removeMarketplace"(id: string): Promise<void>;
      "plugins.browse"(query: { marketplace?: string; query?: string; cursor?: string }): Promise<{ plugins: PluginListing[]; cursor?: string }>;
      "plugins.preview"(id: string): Promise<PluginPreview>;
      "plugins.install"(id: string, options?: { bots?: "all" | string[]; config?: Record<string, PluginConfigValue>; revision?: string }): Promise<InstalledPlugin>;
      "plugins.addFolder"(path: string): Promise<InstalledPlugin>;
      "plugins.configure"(id: string, values: Record<string, PluginConfigValue>): Promise<void>;
      "plugins.setBots"(id: string, bots: "all" | string[], options?: { revision?: string }): Promise<void>;
      "plugins.setEnabled"(id: string, on: boolean, options?: { revision?: string }): Promise<void>;
      "plugins.update"(id: string, options?: { revision?: string }): Promise<InstalledPlugin>;
      "plugins.uninstall"(id: string): Promise<void>;
      /** Reads every marketplace again now ("market-refresh-v1"). One that can't be read keeps its last list and has `error`. */
      "plugins.refresh"?(): Promise<PluginMarketplace[]>;
      // Agent templates in the marketplaces ("agent-templates-v1", the phone's docs/agent-templates.md)
      pickSkillUpload(): Promise<SkillUpload | null>;
      "skills.upload"(file: SkillUpload): Promise<SkillImportResult>;
      "market.catalog"(): Promise<MarketCatalog>;
      "market.skillImage"(id: string): Promise<string>;
      "market.skillPreview"(id: string): Promise<MarketSkillReview>;
      "market.skillInstall"(token: string, options?: { bots?: InstallBotsScope; replace?: string[] }): Promise<SkillImportResult>;
      "market.packPreview"(id: string): Promise<MarketPackReview>;
      "market.packInstall"(token: string, options?: { bots?: InstallBotsScope; replace?: string[]; commit?: string }): Promise<SkillImportResult & { plugins: string[] }>;
      "market.templatePreview"(id: string): Promise<MarketTemplateReview>;
      "market.templateInstall"(token: string, options?: { routines?: string[]; commit?: string; name?: string }): Promise<{ botId: string; skills: string[]; plugins: string[] }>;
      "market.recipeList"?(options?: { refresh?: boolean; clientCatalogVersion?: number }): Promise<MarketRecipeListResult>;
      "market.recipePreview"?(id: string, versionOrOpts?: string | { version?: string; clientCatalogVersion?: number }): Promise<MarketRecipePreview>;
      "market.recipeInstall"?(token: string, options?: { expectedHostId?: string }): Promise<MarketRecipeInstallResult>;
      "market.recipeUninstall"?(id: string): Promise<MarketRecipeUninstallResult>;
      "market.recipeDraftPreview"(rawJsonString: string): Promise<MarketRecipeDraftPreview>;
      "market.recipeDraftInstall"(reviewToken: string, options: MarketRecipeDraftInstallOptions): Promise<MarketRecipeDraftInstallResult>;
      "market.recipeDraftExport"(id: string): Promise<A2uiRecipeEnvelope>;
      "mcpCatalog.list"(): Promise<McpCatalog>;
      "mcpCatalog.add"(id: string, options?: { keys?: Record<string, string>; confirm?: string; bots?: InstallBotsScope; shared?: boolean; label?: string }): Promise<McpCatalogAdded>;
      "mcpCatalog.addMail"(mail: MailSettings, password?: string, options?: { shared?: boolean }): Promise<{ serverId: string; next: "done" }>;
      "mcpCatalog.removeAccount"(serverId: string): Promise<boolean>;
      "piPackages.list"(): Promise<InstalledPiPackage[]>;
      "piPackages.setEnabled"(name: string, version: string, enabled: boolean): Promise<InstalledPiPackage>;
      "piPackages.remove"(name: string, version: string): Promise<void>;
      "agents.browse"(query?: { query?: string; category?: string; marketplace?: string }): Promise<{ agents: MarketAgent[]; categories: MarketAgentCategory[] }>;
      "agents.template"(id: string, version?: 2): Promise<MarketAgentTemplate>;
      // Marketplace › Apps: the person's Composio apps, through the computer's Composio tool and its sign-in
      /** `fresh`: asks the catalog's server now (a person asked for the list again); a failure is thrown. */
      "composio.catalog"(options?: { fresh?: boolean }): Promise<ComposioCatalog>;
      /** The apps the person connected, as Composio's own tool names them; null when it doesn't say. */
      "composio.connected"(): Promise<string[] | null>;
      /** Each app's accounts, by slug (at most 50 apps). An app with none maps to []. */
      "composio.accounts"(slugs: string[]): Promise<Record<string, ComposioAccount[]>>;
      /** Starts connecting an app: the page to finish on (open it in the browser), and the account it will become. */
      "composio.connect"(slug: string): Promise<{ redirectUrl: string | null; pendingId?: string; accounts: ComposioAccount[]; status?: ComposioAccount["status"]; error?: string }>;
      "composio.removeAccount"(slug: string, accountId: string): Promise<void>;
      /** Connect on a chat's card: starts or joins the app's sign-in. `url` is the page to open while it waits. */
      "composio.cardOpen"(chatId: string, cardId: string): Promise<ConnectCardState & { url?: string }>;
      /** Looks at a chat's card again (back from the browser), and goes on with the chat once it is connected. */
      "composio.cardCheck"(chatId: string, cardId: string): Promise<ConnectCardState>;
      /** Not now: closes the card on every device, and stops its sign-in unless another card uses it. Never starts a turn. */
      "composio.cardDismiss"(chatId: string, cardId: string): Promise<ConnectCardState>;
      // An MCP App's view in a chat ("mcp-apps-v1"): what it shows, and its calls to the server its card came from
      "mcpApps.view"(chatId: string, cardId: string, options?: { html?: boolean }): Promise<McpAppView>;
      /** The tool's whole result for the view, or `needsApproval` when the person must allow it first (then call again with `approved`). */
      "mcpApps.callTool"(
        chatId: string,
        cardId: string,
        name: string,
        args: Record<string, unknown>,
        options?: { approved?: boolean; approvalId?: string },
      ): Promise<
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
          }
      >;
      "mcpApps.readResource"(chatId: string, cardId: string, uri: string): Promise<ReadResourceResult>;
      /** Native folder chooser for local plugin installs. Remote hosts do not expose this method. */
      pickPluginFolder?(): Promise<string | null>;
      /** Folder-browser fallback for a paired/remote host when no native chooser is available. */
      listFolders?(path?: string): Promise<{
        path: string;
        parent: string | null;
        folders: { name: string; path: string }[];
        roots?: { name: string; path: string }[];
        more?: boolean;
      }>;
      /** A bot's persistent memory (its MEMORY.md), as text. */
      botMemory(botId: string): Promise<string>;
      setBotMemory(botId: string, text: string): Promise<void>;
      /** Tiered memory history, search, explain, forget, undo, and owner-only permanent erase ("continuity-v1"). */
      botMemoryHistory(botId: string, options?: MemoryHistoryOptions): Promise<MemoryHistoryView>;
      botMemorySearch(botId: string, options?: MemorySearchOptions): Promise<MemorySearchView>;
      botMemoryExplain(botId: string, options?: MemoryExplainOptions): Promise<MemoryExplainView>;
      botMemoryForget(botId: string, entryId: string): Promise<MemoryForgetResult>;
      botMemoryUndoForget(botId: string, entryId: string): Promise<MemoryUndoForgetResult>;
      botMemoryErase(botId: string, target: string | { id?: string; text?: string }): Promise<MemoryEraseResult>;
      setBotContinuityShare(botId: string, share: "on" | "off" | "default" | null): Promise<{ botId: string; continuityShare: "on" | "off" | null }>;
      /** Memory import with owner review ("memory-import-v1"). */
      pickMemoryImportZip(botId: string): Promise<PickedMemoryImportZip | null>;
      botMemoryImportConnectors(botId: string): Promise<MemoryImportConnectorsStatus>;
      botMemoryImportUploadChunk(botId: string, chunk: MemoryImportUploadChunk): Promise<MemoryImportUploadChunkResult>;
      botMemoryImportParse(botId: string, input: MemoryImportParseInput): Promise<MemoryImportParseResult | MemoryImportPendingResult>;
      botMemoryImportStatus(botId: string, operationId: string): Promise<MemoryImportStatusResult>;
      botMemoryImportConfirm(botId: string, importId: string, acceptedIds: string[]): Promise<MemoryImportConfirmResult>;
      botMemoryImportCancel(botId: string, targetId: string): Promise<{ ok: true }>;
      /** Owner relationships graph (people/ and groups/, "people-graph-v1"). */
      peopleList(options?: PeopleListOptions): Promise<PeopleListView>;
      peopleRead(kind: PeopleEntityKind, slug: string): Promise<PersonPage>;
      peopleSearch(options?: PeopleSearchOptions): Promise<PeopleSearchView>;
      peopleSave(input: PeopleSaveInput): Promise<PeopleSaveResult>;
      peopleMerge(input: { kind?: PeopleEntityKind; sourceSlug: string; targetSlug: string }): Promise<{ ok: true; kind: PeopleEntityKind; mergedFrom: string; targetSlug: string }>;
      peopleForgetFact(entryId: string): Promise<{ ok: true; forgottenIds: string[]; affectedBots: string[] }>;
      peopleDelete(kind: PeopleEntityKind, slug: string): Promise<{ ok: true; kind: PeopleEntityKind; slug: string; deletedFacts: number }>;
      peopleErase(target: string | { id: string } | { kind: PeopleEntityKind; slug: string }): Promise<MemoryEraseResult>;
      peopleExplain(options?: MemoryExplainOptions): Promise<MemoryExplainView>;
      /** A bot's profile files (desktop/bot-profile-files.mjs). The owner's alone; from another computer, needs "bot-profile-files-v1". */
      botProfile(botId: string): Promise<BotProfileFiles>;
      /** Saves one profile file over the text it had when it was read; refused with a plain sentence when it changed since. */
      setBotProfile(botId: string, file: BotProfileFileName, previous: string, text: string): Promise<{ file: BotProfileFileName; text: string }>;
      personalities(botId: string | null): Promise<PersonalityLibrary>;
      setPersonality(botId: string | null, action: PersonalityAction): Promise<PersonalityLibrary>;
      "market.personalityList"(botId: string | null): Promise<{ items: MarketPersonality[]; errors: string[] }>;
      "market.personalityPreview"(botId: string | null, id: string): Promise<MarketPersonality & { text: string; token: string; current: string }>;
      /** Standalone hooks ("hooks-v1", desktop/hooks.mjs). The owner's alone. */
      "hooks.list"(): Promise<{ hooks: Hook[]; events: HookEvent[] }>;
      "hooks.create"(input: HookInput): Promise<Hook>;
      "hooks.update"(id: string, patch: Partial<HookInput>): Promise<Hook>;
      "hooks.setEnabled"(id: string, enabled: boolean): Promise<Hook>;
      "hooks.remove"(id: string): Promise<{ removed: string }>;
      "hooks.test"(id: string): Promise<HookTestResult>;
      "hooks.runs"(id: string, limit?: number): Promise<{ runs: HookRun[] }>;
      /** A Marketplace hook's review and install ("hooks-market-v1"). The install never runs it. */
      "market.hookPreview"(id: string): Promise<MarketHookPreview>;
      "market.hookInstall"(token: string, options?: { bots?: "all" | string[]; enabled?: boolean }): Promise<Hook>;
      /** A bot's compiled voice context digest (desktop/voice-context.mjs). Owner-only; from another computer, needs "bot-voice-context-v1". */
      botVoiceContext(botId: string): Promise<BotVoiceContext>;
      /** Rebuilds a bot's compiled voice context digest now. Owner-only; needs "bot-voice-context-v1". */
      rebuildBotVoiceContext(botId: string): Promise<BotVoiceContext & { rebuilt?: boolean }>;
      /** What a bot learned (desktop/hill-climber.mjs), and its switch. */
      botLearning(botId: string): Promise<BotLearning>;
      setBotLearning(botId: string, patch: LearningPatch): Promise<BotLearning>;
      /** The computer's learning consent, updates switch and per-agent opt-outs. Needs "learning-policy-v1". */
      learningPolicy(scopedBotId?: string): Promise<LearningPolicyView>;
      /** `host` must still be the target of this bot or Settings (checkLearningTarget). */
      setLearningPolicy(change: LearningPolicyChange, host: string): Promise<LearningPolicyResult>;
      /** Background upkeep runs, stop, and undo (desktop/upkeep.mjs). Needs "upkeep-v1". */
      upkeepRuns(botId?: string, limit?: number): Promise<UpkeepRunsView>;
      upkeepUndo(promoteId: string): Promise<UpkeepUndoResult>;
      upkeepStop(botId?: string): Promise<UpkeepStopResult>;
      // ---- Html blocks (frames). The frame's page asks through postMessage; the app's page relays here.
      /** Puts text from a frame into its chat's message box (the app then opens that chat). Not sent by itself. */
      frameAnswer(frame: string, text: string): Promise<void>;
      /** Asks the person whether to open a web page a frame wants. Resolves true when it was opened. */
      frameOpenLink(frame: string, url: string): Promise<boolean>;
      // ---- The wiki. Paths are relative to the wiki and use "/". Every change bumps State.wiki.revision.
      wikiTree(): Promise<WikiTree>;
      /** One page with its text. Also reads "index.md" (the catalog) and "log.md" (the change log). */
      wikiPage(path: string): Promise<WikiPage>;
      /**
       * Saves a page's Markdown. With `base`, fails with a message containing "changed while you were editing"
       * when the page changed since it was read; save again without `base` to overwrite.
       */
      saveWikiPage(path: string, content: string, base?: string): Promise<WikiPage>;
      /** A new page from the folder's template ("" is the top of the wiki). Returns its path. */
      createWikiPage(input: { folder: string; title: string }): Promise<string>;
      /** A page for a project record that has none. Returns its path. */
      createWikiPageFor(record: { kind: "project"; id: string }): Promise<string>;
      /** A new section, or a folder inside `parent`. The name becomes a lower-case folder name. Returns its path. */
      createWikiFolder(input: { parent: string; name: string }): Promise<string>;
      /** Moves or renames a page or a folder. Links to the moved pages follow. Returns the new path. */
      moveWiki(from: string, to: string): Promise<string>;
      /** Removes a page, or a folder with everything in it. Removed pages are kept in the wiki folder's .trash. */
      deleteWiki(path: string): Promise<void>;
      searchWiki(query: string): Promise<{ path: string; title: string; snippet: string }[]>;
      wikiHistory(path: string): Promise<WikiVersion[]>;
      /** The Markdown of an earlier version. */
      wikiVersion(path: string, id: string): Promise<string>;
      restoreWikiVersion(path: string, id: string): Promise<WikiPage>;
      /** Shows the wiki folder, or one page's file, in Finder or Explorer. */
      revealWiki(path?: string): Promise<void>;
      /**
       * The pages an export would hold. "all" is the whole wiki. "project" and "page" start from
       * the page at `path` and add what is related to it: `why` is "start", "linked" (linked with
       * the start page) or "related" (one step further).
       */
      wikiExportPlan(request: { scope: "all" | "project" | "page"; path?: string }): Promise<WikiExportPlan>;
      /** The Markdown of the given pages, to lay out as one document. */
      wikiExportPages(paths: string[]): Promise<{ path: string; title: string; section: string; content: string }[]>;
      /**
       * Saves an export where the person chooses (a save dialog opens). Resolves the saved file's
       * path, or null when they cancel.
       * - `{ format: "zip", paths, title }`: the pages as Markdown files with a contents page.
       *   `everything: true` takes the whole wiki folder instead (templates, guide, index and log too).
       * - `{ format: "html" | "pdf", html, title }`: one self-contained document laid out by the
       *   app's page (no scripts, no remote content). For "pdf" the app prints that document.
       */
      exportWiki(
        request:
          | { format: "zip"; paths?: string[]; title: string; everything?: boolean }
          | { format: "html" | "pdf"; html: string; title: string }
          // Another computer in use lays out its own pages (desktop/remote-dialogs.mjs): it is sent their paths.
          | { format: "zip" | "html" | "pdf"; paths: string[]; title: string },
      ): Promise<string | null>;
      /** Shows the file the last export saved, in Finder or Explorer. */
      revealWikiExport(): Promise<void>;
      /** What "@" and "#" can mention in a chat. Before the chat exists, pass undefined and the bot's id. */
      mentionables(chatId: string | undefined, botId?: string): Promise<Mentionables>;
      /** Readies a chat's session so its next message starts at once. Call when a chat is opened. */
      warmChat(chatId: string): Promise<void>;
      catalog(
        botId: string,
        chatId?: string,
        refresh?: boolean,
      ): Promise<Catalog>;
      routine(
        id: string,
        data: {
          action: "set" | "pause" | "resume" | "remove";
          cron?: string;
          prompt?: string;
          timezone?: string;
        },
      ): Promise<void>;
      changePanel(id: string, action: string): Promise<void>;
      refreshPanel(id: string): Promise<void>;
      cacheInfo(): Promise<{ bytes: number; catalogs: number }>;
      clearCache(guard?: { host: string }): Promise<void>;
      workspaceStats(): Promise<WorkspaceStats>;
      workspacePrune(options?: WorkspacePruneOptions, guard?: { host: string }): Promise<WorkspacePruneResult>;
      mainChat(botId: string): Promise<string>;
      changeMainFork(id: string, action: "reset" | "switch" | "clear" | "show", value?: number | string, expected?: string): Promise<string>;
      setProactiveChatMode(mode: "main" | "new"): Promise<void>;
      createChat(id: string): Promise<string>;
      /** A chat with 2 to 6 bots. Returns its id. */
      createGroupChat(botIds: string[], title?: string): Promise<string>;
      createTopicChannel(botIds: string[], title: string, purpose: string): Promise<string>;
      updateTopicChannel(chatId: string, botIds: string[], title: string, purpose: string): Promise<string>;
      /** Sends a message. While the chat is working, uses `delivery` or the chat setting default (`busyDelivery`, default "steer"). */
      send(
        id: string,
        text: string,
        options?: { clientMessageId?: string; promptTags?: string[]; attachments?: Attachment[]; quote?: string; mentions?: MentionInput[]; delivery?: "steer" | "queue" | "interrupt"; agent?: MessageAgent; tz?: string; location?: MessageLocation },
      ): Promise<void>;
      stop(id: string, externalTaskRequestId?: string): Promise<void>;
      /** Stops one helper or background command of the chat's turn, by its id (a helper's id is the id of the step that started it). "stop-helper-v1". */
      stopHelper(chatId: string, id: string): Promise<void>;
      changeChatGoal(chatId: string, change: ChatGoalChange): Promise<void>;
      /** One subagent or teammate worker in full, or null when it is gone ("child-work-v1"). */
      childWorkDetail?(chatId: string, id: string): Promise<ChildWorkDetail | null>;
      /** Writes to a subagent ("worker-message-v1"): it steers one that works, when its harness takes a message mid-turn, and continues one that finished. */
      messageWorker?(chatId: string, id: string, text: string): Promise<{ delivery: "steer" | "queue" | "follow-up" }>;
      /** On-demand step input/output when loaded lazily from the SQLite store. */
      stepDetail?(chatId: string, runId: string, stepId: string): Promise<{ input?: string; output?: string } | null>;
      /** The account behind one model provider. Without an id, the default provider (GitHub Copilot). */
      auth(providerId?: string): Promise<AuthStatus>;
      /** Starts that provider's sign-in in the person's browser and resolves when it is done. */
      signIn(providerId?: string): Promise<void>;
      /** Stops a sign-in that is waiting for the browser. */
      cancelSignIn(providerId?: string): Promise<void>;
      /** Signs the account out of that provider on this computer. */
      signOut(providerId?: string): Promise<void>;
      /**
       * Every model provider Botkins knows, with whether it is on, installed and connected.
       * Answers are kept for half a minute; pass true to ask each provider again.
       * State.providers.revision goes up when the answer may have changed.
       */
      providers(refresh?: boolean, options?: { hostId?: string }): Promise<ProviderStatus[]>;
      /** The harnesses that are programs of their own (Pi), with whether each is installed. Missing on an older app. */
      harnesses?(): Promise<HarnessStatus[]>;
      installProvider(id: string, hostId: string): Promise<{ session: string }>;
      /**
       * The provider's or harness's own command on the Settings computer ("provider-cli-setup-v1"):
       * scan it, select a path (null for automatic), or turn a confirmed outside-access scope on or off.
       * Null for a provider without a separate command. Every action answers the updated scan.
       */
      providerCliSetup(id: string, request: ProviderCliRequest, hostId: string): Promise<ProviderCliScan | null>;
      updateProviderCli(id: string, options?: ProviderCliUpdateOptions): Promise<ProviderCliUpdateResult>;
      providerSignInRead(session: string, after: number): Promise<ProviderSignInView>;
      providerSignInCancel(session: string): Promise<unknown>;
      providerSignInInput(session: string, text: string): Promise<void>;
      providerUseToken(id: string, token: string, options?: { service?: string }): Promise<{ connected: boolean; plan?: string | null; needs?: string }>;
      /** The settings of OpenRouter, Azure Foundry or an OpenAI endpoint: replaces all of them, and answers the provider's new status. Throws a sentence for a value that isn't acceptable. */
      providerConfigure(id: string, config: KeyedConfig): Promise<ProviderStatus>;
      /** Switches a provider on or off. At least one stays on. */
      setProviderEnabled(id: string, enabled: boolean): Promise<void>;
      /** For a provider whose signIn is "services" (OpenCode): the model services it can connect, best matches first. */
      providerServices(id: string, query?: string): Promise<ProviderService[]>;
      /**
       * Connects a model service with an API key ({ key }) or one of its sign-ins ({ method }).
       * A sign-in opens the browser and resolves { done: true } when it finished, or
       * { code } when the page gives the person a code to paste (then finishProviderService).
       */
      connectProviderService(
        id: string,
        serviceId: string,
        options: { key: string } | { method: string },
      ): Promise<{ done?: boolean; instructions?: string; code?: { attempt: string; instructions: string } }>;
      finishProviderService(id: string, serviceId: string, attempt: string, code: string): Promise<{ done: boolean }>;
      /** Stops a service sign-in that is waiting for the browser. */
      cancelProviderService(id: string, serviceId: string): Promise<void>;
      /** Removes the key or sign-in the provider stored for a service. */
      disconnectProviderService(id: string, serviceId: string): Promise<void>;
      setAppUpdateAuto(on: boolean): Promise<AppUpdate>;
      setAppUpdatePreview(on: boolean): Promise<AppUpdate>;
      goBackAppUpdate(): Promise<AppUpdate>;
      dismissAppUpdateCopy(): Promise<AppUpdate>;
      appUpdateStatus(): Promise<AppUpdate>;
      checkAppUpdate(): Promise<AppUpdate>;
      installAppUpdate(): Promise<AppUpdate>;
      /** The offered release's page, or with `true` the one of the earlier release to go back to. */
      openAppRelease(back?: boolean): Promise<void>;
      appInfo(): Promise<AppInfo>;
      /**
       * A bug report or feature request becomes an issue on the Botkins repo, sent by this computer. `diagnostics`
       * (default true: "You agree to include app analytics for diagnostics") adds the version, the OS, the Object ID
       * and the Device ID; false leaves all four out.
       */
      sendFeedback(report: { kind: "bug" | "feature"; title: string; body: string; diagnostics?: boolean }): Promise<{ number: number; url: string }>;
      /** Usage and diagnostics ("telemetry-v1", docs/telemetry.md): the switch and the random ids. */
      hostResources(): Promise<import("./shared/hostResources").HostResources>;
      telemetryStatus(): Promise<TelemetryStatus>;
      setTelemetry(on: boolean): Promise<TelemetryStatus>;
      // Phone access (Settings › Phone). State.phones.revision goes up when phoneLink() may have changed.
      phoneLink(): Promise<PhoneLink>;
      setPhoneLink(enabled: boolean): Promise<PhoneLink>;
      /** Opens a pairing code for a few minutes. */
      startPhonePairing(): Promise<PhoneLink>;
      cancelPhonePairing(): Promise<void>;
      removePhone(id: string): Promise<void>;
      renamePhoneLinkComputer(name: string): Promise<void>;
      /** A gadget's page ("gadget-settings-v1"): any of its settings and its bot, a Wi-Fi network to add or forget, a restart. Each answers what Settings › Phone shows. */
      configureGadget(id: string, patch: Partial<GadgetSettings> & { botId?: string }): Promise<PhoneLink>;
      gadgetWifi(id: string, change: GadgetWifiChange): Promise<PhoneLink>;
      restartGadget(id: string): Promise<PhoneLink>;
      /** What a paired phone may do with this screen. Only this window can change it. */
      setPhoneScreen(mode: PhoneLink["screen"]["mode"]): Promise<PhoneLink>;
      /** Away from home, on or off. Turning it on needs phone access on. Only this window can change it. */
      setPhoneRelay(enabled: boolean): Promise<PhoneLink>;
      /** Gives this computer a new place on the relay. Phones that are away find it again once they have been home. */
      resetPhoneRelay(): Promise<PhoneLink>;
      /** Asks macOS for a permission the screen needs, and opens the page of System Settings where it is switched on. */
      requestScreenPermission(kind: "screenRecording" | "accessibility"): Promise<PhoneLink>;
      /** Bundled CUA Driver availability and OS permission status for native computer use on this computer. */
      computerUseStatus(): Promise<ComputerUseStatus>;
      /** Asks macOS for Accessibility or Screen Recording for native computer use and opens System Settings. */
      requestComputerUsePermission(kind: "accessibility" | "screenRecording"): Promise<ComputerUseStatus>;
      /** Built-in isolated Chromium browser availability and running status on this computer. */
      nativeBrowserStatus(): Promise<NativeBrowserStatus>;
      /** Stop the built-in Chromium browser if running and delete its persistent profile data. */
      clearNativeBrowserProfile(): Promise<{ cleared: boolean; reason?: string }>;
      /** Live iOS Simulator and Android Emulator host/node management ("simulators-v1"). */
      "simulators.status"(options?: { chatId?: string; force?: boolean }): Promise<SimulatorStatus>;
      "simulators.install"(options?: { chatId?: string }): Promise<SimulatorStatus>;
      "simulators.hosts"(options?: { chatId?: string }): Promise<SimulatorHost[]>;
      "simulators.list"(options?: { chatId?: string; hostId?: string }): Promise<{ devices: SimulatorDevice[]; errors: { hostId: string; hostName: string; error: string }[] }>;
      "simulators.boot"(options: { chatId?: string; hostId?: string; deviceId: string; platform?: "ios" | "android" }): Promise<{ ok: boolean; hostId: string; deviceId: string; platform: "ios" | "android"; state: string }>;
      "simulators.shutdown"(options: { chatId?: string; hostId?: string; deviceId: string; platform?: "ios" | "android" }): Promise<{ ok: boolean; hostId: string; deviceId: string; platform: "ios" | "android"; state: string }>;
      "simulators.frame"(options: { chatId?: string; hostId?: string; deviceId: string; platform?: "ios" | "android"; maxWidth?: number; quality?: number }): Promise<SimulatorFrame>;
      "simulators.input"(options: { chatId?: string; hostId?: string; deviceId: string; platform?: "ios" | "android"; action: SimulatorInputAction }): Promise<{ ok: boolean; hostId: string; deviceId: string; action: SimulatorInputAction }>;
      "simulators.open"(options: { chatId: string; hostId?: string; hostName?: string; deviceId?: string; deviceName?: string; platform?: "ios" | "android"; query?: string; boot?: boolean }): Promise<{ panel: PanePanel }>;
      /** Opens the page of System Settings where macOS lets Botkins use the local network. */
      allowLocalNetwork(): Promise<PhoneLink>;
      // iMessage and Mail tools for bots (Settings › MCP servers › On this Mac). Only this window can make these calls.
      /** The permissions the switched-on tools need and whether macOS has allowed them, and whether imsg is installed. */
      macToolsStatus(): Promise<MacToolsStatus>;
      /** Switches a tool Off, to Read, or to Read and interact. Refused anywhere but a Mac. */
      setMacTool(tool: MacTool, level: MacToolLevel): Promise<MacToolsStatus>;
      /** Asks macOS for a permission and opens the page of System Settings where it is switched on. */
      grantMacTool(permission: "fullDisk" | "messagesAutomation" | "mailAutomation"): Promise<MacToolsStatus>;
      // Voice (Settings › Voice, desktop/voicedesk.mjs). Only this window can make these calls. No key ever comes back.
      voiceSettings(of?: { hostId: string }): Promise<DeskVoiceSettings>;
      setVoice(patch: VoicePatch): Promise<DeskVoiceSettings>;
      /** Saves a key (a string) or removes it (null). The answer only says whether one is saved. */
      setVoiceKey(provider: VoiceKeyProvider, key: string | null): Promise<DeskVoiceSettings>;
      /** For Azure, `model` is the model whose voices are wanted ("" is the standard voices); without it, the saved one. */
      voiceOptions(kind: "stt" | "tts" | "live", provider: string, model?: string): Promise<VoiceOptions>;
      /** A recording from the microphone, as text (not for "This computer"). */
      transcribe(bytes: Uint8Array, format: "wav" | "m4a" | "mp3" | "webm", language?: string, options?: { handle?: string }): Promise<{ text: string }>;
      /** Binds a recording before the microphone opens: to the computer shown now (another computer's speech-to-text), and its provider. */
      beginDictation(options: { provider: string; selection?: number }): Promise<{ handle: string }>;
      /** Lets go of a recording's binding (cancelled). */
      endDictation(handle: string): Promise<void>;
      /** { device: true }: speak it with the page's own voices. Otherwise the audio, in parts. */
      speak(text: string, options?: { voice?: string; speed?: number; botId?: string; hostId?: string }): Promise<{ device: true } | { parts: { audio: Uint8Array; format: "mp3" | "wav" }[] }>;
      /** Settings › Voice › Local models (desktop/desktop/speech/). */
      localVoiceModels(): Promise<LocalVoiceModel[]>;
      installLocalVoiceModel(id: string): Promise<{ jobId: string | null; installed?: boolean }>;
      cancelLocalVoiceModel(id: string): Promise<{ canceled: boolean }>;
      removeLocalVoiceModel(id: string): Promise<{ removed: boolean }>;
      /** The shipped sample before install, live synthesis after. Changes no setting. */
      previewLocalVoiceModel(id: string, options?: { voice?: string }): Promise<{ audio: Uint8Array; format: "wav"; source: "sample" | "live" }>;
      /** Previews a live voice: audio clip for Gemini/OpenAI/ElevenLabs, or recv-only WebRTC for Codex. */
      previewLiveVoice(options?: {
        prepare?: boolean;
        provider?: LiveProvider;
        voice?: string;
        text?: string;
        sdp?: string;
        botId?: string;
        id?: string;
        say?: string;
        stop?: boolean;
      }): Promise<{ kind: "audio"; audio: Uint8Array; format: "mp3" | "wav" } | { kind: "webrtc"; id: string; sdp: string } | { ok: boolean } | void>;
      /** Starts the system's own dictation into the focused field (macOS). started is false where there is none. */
      startDictation(): Promise<{ started: boolean; platform: string }>;
      quickChatStatus(): Promise<QuickChatStatus>;
      quickChatHide(): Promise<void>;
      quickChatOpenInBotkins(chatId?: string): Promise<void>;
      dockState(): Promise<DockState>;
      /** The dock's page has drawn this many bots and can be shown. */
      dockFit(bots: number): Promise<void>;
      dockOpen(open: boolean, options?: { focus?: boolean }): Promise<void>;
      /** `grip`: where on the resting glass it was taken hold of. */
      dockDrag(phase: "start" | "end" | "cancel", grip?: { x: number; y: number }): Promise<void>;
      /** Whether the pointer is over the glass: elsewhere in the dock's window, clicks go to what is behind it. */
      dockHit(over: boolean): Promise<void>;
      /** The person is done with the dock: the keyboard goes back to the app they came from. */
      dockLeave(): Promise<void>;
      /** Shows the main window, on a chat or on a page of Settings. */
      dockOpenInBotkins(chatId?: string, settings?: string): Promise<void>;
      computerAccess(scope?: "screen"): Promise<ComputerAccess[]>;
      requestComputerAccess(id: ComputerAccess["id"], scope?: "screen"): Promise<ComputerAccess[]>;
      /** Only this window can choose tools for each bot on the selected host. */
      localDevice(input: {
        hostId: string;
        selection: number;
        op: "status" | "enroll" | "share" | "pause" | "resume" | "disconnect" | "enablePhone" | "enableRelay" | "requestCalendar";
        checkRoute?: boolean;
        confirmed?: true;
        revision?: number;
        scopes?: LocalDeviceScope[];
        botId?: string;
      }): Promise<LocalDeviceStatus>;
      holdDictateStatus(): Promise<HoldDictateStatus>;
      holdDictateRequestPermission(kind: "accessibility" | "microphone"): Promise<{ granted: boolean; status: HoldDictateStatus }>;
      holdDictateOpenPermissionSettings(kind: "accessibility" | "microphone"): Promise<boolean>;
      holdDictateComplete(payload: { text?: string; error?: string; cancelled?: boolean }): Promise<{ ok: boolean; inserted?: boolean; error?: string }>;
      holdDictatePhase(payload: { phase: string; line?: string; detail?: string }): Promise<void>;
      /** While the person presses a new hold key in Settings, the old one starts nothing. */
      holdDictatePause(on: boolean): Promise<void>;
      /** Names keys held in Settings (`KeyboardEvent.code`), with the value to save when they can be the hold key. */
      holdDictateKeys(held: string[]): Promise<{ label: string; key: string | null; rule: string }>;
      /** { prepare: true } readies this window for WebRTC, before the offer is made. */
      /**
       * Binds a live call before the microphone opens: on another computer, to that computer and connection, the chat and the
       * chosen provider (and Azure resource). Its handle goes with the start; a switch or End before then makes the start fail.
       */
      beginLiveVoice(chatId: string, options: { provider: string; azureOrigin?: string; selection?: number }): Promise<{ handle: string }>;
      startLiveVoice(chatId: string, options?: { sdp?: string; prepare?: boolean; handle?: string }): Promise<DeskLiveSession>;
      /** Runs a tool the live voice called (ask_bot): resolves with the bot's reply, ready to speak. */
      liveVoiceTranscript(sessionId: string, text: string, final: boolean, options?: { item?: string; replace?: boolean; started?: boolean; role?: "user" | "assistant"; runId?: string }): Promise<void>;
      liveVoiceTool(sessionId: string, name: string, args: Record<string, unknown>): Promise<string>;
      endLiveVoice(sessionId: string): Promise<void>;
      /** What a live session in the main process (Codex) heard and said, and when it ended. */
      onLiveVoice(fn: (event: LiveVoiceEvent) => void): () => void;
      // Routines, notifications and usage
      createRoutine(data: RoutineInput): Promise<string>;
      updateRoutine(id: string, data: Partial<Omit<RoutineInput, "botId">>): Promise<void>;
      setRoutineEnabled(id: string, enabled: boolean): Promise<void>;
      deleteRoutine(id: string): Promise<void>;
      runRoutine(id: string): Promise<void>;
      duplicateRoutine(id: string, botId: string): Promise<string>;
      /** A routine's runs, newest first, for its Runs tab; null when the chat holds no routine ("routine-runs-v1"). */
      routineRuns?(id: string, limit?: number): Promise<RoutineRunList | null>;
      /** One of its runs in full: the script's output and the reply. */
      routineRunDetail?(id: string, runId: string): Promise<RoutineRunDetail | null>;
      previewCadence(cadence: Cadence, timezone?: string): Promise<{ nextAt: number; summary: string; timezone: string }>;
      changeSchedule(chatId: string, id: number, action: "pause" | "resume" | "delete"): Promise<void>;
      testNotification(): Promise<void>;
      /** Says which chat is open in the window (null for none), so a phone isn't pinged for it. */
      viewing(chatId: string | null): Promise<void>;
      usage(days: number, filter?: UsageFilter): Promise<UsageReport>;
      /** Prompt cache window state and recent request rows for one chat (#843). */
      chatCache?(chatId: string, options?: { limit?: number }): Promise<import("./shared/cacheWindow").ChatCacheReport>;
      /** The Prices view ("usage-cost-v2"): the source and its date, the overrides, and with a model its price. */
      usagePrices?(model?: string): Promise<import("./shared/usageView").PriceInfo>;
      /** What the person did with a chat's side pane (docs/SIDE_PANE.md): chose a tab (null: Details), closed or pinned a panel, closed or opened the pane. */
      sidePane(chatId: string, action: "select" | "remove" | "pin" | "unpin" | "closed" | "opened", panelId?: string | null): Promise<void>;
      /** The computers this app is paired to, and the one in use. */
      remoteHosts(): Promise<NonNullable<State["remote"]>>;
      cancelPausedUpload(id: string): Promise<void>;
      remoteScreen<K extends keyof ComputerScreenCalls>(hostId: string, viewerId: string, action: K, ...args: Parameters<ComputerScreenCalls[K]>): Promise<ReturnType<ComputerScreenCalls[K]>>;
      /** Pairs with another computer: its pairing link, or its address and the code it shows. */
      pairRemoteHost(input: { link?: string; address?: string; code?: string }): Promise<{ id: string; name: string }>;
      /** Finds a team from a ten-character code or Botkins join link. */
      findTeamInvite(input: string): Promise<TeamJoinTarget>;
      startTeamJoin(target: TeamJoinTarget): Promise<TeamJoinState>;
      checkTeamJoin(id: string): Promise<TeamJoinState>;
      teamJoins(): Promise<TeamJoinState[]>;
      cancelTeamJoin(id: string): Promise<void>;
      /** A join link received by the operating system before this window opened. */
      takeTeamJoin(): Promise<string | null>;
      /** A space deep link (`botkins://space/<id>?panel=<key>`) received before this window opened. */
      takeOpenSpace(): Promise<{ space: string; panel?: string } | null>;
      /** The owner view of this computer's team, managed by Settings › Team. */
      team(): Promise<OwnerTeam>;
      /** Who started a chat ("owner" or a member's id) and who was invited into it. */
      chatPeople(chatId: string): Promise<{ createdBy: string; invited: string[] }>;
      /** Invites a person into a chat, or takes one out. Each answers the invited list afterwards. */
      inviteToChat(chatId: string, personId: string): Promise<string[]>;
      removeFromChat(chatId: string, personId: string): Promise<string[]>;
      /** Turns Admin mode on or off for this window (the owner's own devices only). Answers how it is now. */
      "link.team.setAdminMode"(on: boolean): Promise<boolean>;
      saveTeamRole(role: TeamRole): Promise<OwnerTeam>;
      deleteTeamRole(id: string): Promise<OwnerTeam>;
      saveTeamGroup(group: TeamGroup): Promise<OwnerTeam>;
      deleteTeamGroup(id: string, moveTo?: string): Promise<OwnerTeam>;
      createTeamInvite(options: { groupId: string; days: number; maxUses: number }): Promise<TeamInvite>;
      revokeTeamInvite(id: string): Promise<OwnerTeam>;
      approveTeamRequest(id: string, groupId?: string): Promise<OwnerTeam>;
      denyTeamRequest(id: string): Promise<OwnerTeam>;
      moveTeamMember(id: string, groupId: string): Promise<OwnerTeam>;
      removeTeamMember(id: string): Promise<OwnerTeam>;
      renameTeam(name: string): Promise<OwnerTeam>;
      renameTeamMember(id: string, name: string): Promise<OwnerTeam>;
      /** Sets or clears the picture of whoever is using this window: the owner here, or the person paired on the computer in use ("people-avatars-v1"). */
      setMyAvatar(image: string | null): Promise<{ avatar?: string }>;
      /** Shows a paired computer's workspace in this window, or this computer's own (null). */
      useRemoteHost(id: string | null): Promise<unknown>;
      /** Enables or disables operating all connected computers together in one unified view. */
      setUnifiedHosts(enabled: boolean): Promise<boolean>;
      /** Includes or excludes a specific paired computer from the unified view. */
      setUnifiedHostIncluded(id: string, included: boolean): Promise<boolean>;
      /** Selects which computer host-scoped Settings target while unified view is active ("local" or host id). */
      setSettingsHost(id: string): Promise<string>;
      forgetRemoteHost(id: string): Promise<void>;
      /** Renames a paired computer. `synced`: the computer took the name itself, so every device shows it. */
      renameRemoteHost(id: string, name: string): Promise<{ name: string; synced: boolean }>;
      /** Renames this computer for every device and the profile directory. */
      renameLocalHost(name: string): Promise<string>;
      /** Settings › Computers: every computer this window reaches, with each one's update or why it couldn't be asked. */
      fleetStatus(): Promise<FleetView>;
      /** Asks every reachable computer to look for a newer release. */
      fleetCheck(): Promise<FleetView>;
      /** Installs the ready update on the given computers (all that can, when left out), this computer last. */
      fleetInstall(ids?: string[]): Promise<FleetView>;
      /** Turns installing by itself on or off on one computer ("local" for this one). */
      fleetSetAuto(id: string, on: boolean): Promise<AppUpdate>;
      /** Opens a single-use pairing QR code and link for a computer ("local" or paired owner host). */
      fleetPairStart(id: string): Promise<FleetPairing>;
      /** Cancels an active pairing code on a computer ("local" or paired owner host). */
      fleetPairCancel(id: string): Promise<{ ok: true }>;
      /** Lists devices currently paired with a computer ("local" or paired owner host). */
      fleetDevices(id: string): Promise<FleetDevice[]>;
      /** Renames a paired phone or computer as this computer lists it. */
      renamePhone(id: string, name: string): Promise<void>;
      setPhonePerson(id: string, person: string): Promise<void>;
      // Node host role and shared project folders (Settings › Node host).
      nodeStatus(): Promise<NodeHostState>;
      nodeSetup(input?: { name?: string }): Promise<NodeHostState>;
      nodeRename(name: string): Promise<NodeHostState>;
      nodePause(paused: boolean): Promise<NodeHostState>;
      nodeSetWholeComputer(enabled: boolean): Promise<NodeHostState>;
      nodeSetExecMode(mode: "deny" | "allowlist" | "ask" | "full"): Promise<NodeHostState>;
      nodeAddAllowlistRule(rule: { pattern: string; botId?: string }): Promise<NodeHostState>;
      nodeRemoveAllowlistRule(ruleId?: string | null): Promise<NodeHostState>;
      nodeAuditLog(limit?: number): Promise<NodeHostAuditEntry[]>;
      nodeShareProject(projectId: string, shared: boolean): Promise<NodeHostState>;
      nodeRevokeGrant(grantId?: string | null): Promise<NodeHostState>;
      nodeDisconnect(): Promise<NodeHostState>;
      nodeConvertInspect(): Promise<NodeConversionInspect>;
      nodeConvertPlan(input?: Record<string, unknown>): Promise<NodeConversionPlan>;
      nodeConvertRun(input?: Record<string, unknown>): Promise<{ job: NodeConversionJob; nodeHost: NodeHostState }>;
      nodeConvertStatus(): Promise<NodeHostState & { jobs: NodeConversionJob[] }>;
      nodeConvertUndo(input?: { snapshotId?: string }): Promise<NodeConversionUndoResult>;
      nodeRemoteStatus(hostId: string): Promise<{ hostId: string; hostName: string; nodeHost: NodeHostState }>;
      nodeRemoteControl(
        hostId: string,
        action: string,
        params?: Record<string, unknown>,
      ): Promise<{ hostId: string; hostName: string; action: string; nodeHost: NodeHostState }>;
      /** Each connected provider's plan and limits. `refresh` reads every provider again first. */
      providerUsage(options?: { refresh?: boolean; hostId?: string }): Promise<ProviderUsage[]>;
      /** Redeems a banked rate-limit reset credit for a provider (owner-only, "chatgpt-banked-resets-v1"). */
      consumeProviderResetCredit(options: {
        provider: string;
        creditId?: string;
        idempotencyKey?: string;
        hostId?: string;
      }): Promise<{ outcome: ResetCreditOutcome; usage?: ProviderUsage }>;
      /** A read that nobody waited for has come in: ask again. */
      onProviderUsage(fn: () => void): () => void;
      exportUsage(days: number, filter?: UsageFilter): Promise<boolean>;
      /** The Usage export ("usage-export-v1"): CSV, PNG or HTML, saved where the person chooses. Resolves false when they cancel. */
      saveUsageExport(request: UsageExportRequest): Promise<boolean>;
      "claudeArtifacts.status"(refresh?: boolean): Promise<ClaudeArtifactsStatus>;
      "claudeArtifacts.setModel"(model: "haiku" | "sonnet" | "opus"): Promise<ClaudeArtifactsStatus>;
      "claudeArtifacts.setBotApproval"(botId: string, allowed: boolean): Promise<ClaudeArtifactsStatus>;
      "claudeArtifacts.revokeBotApproval"(botId: string): Promise<ClaudeArtifactsStatus>;
      // Image generation ("image-gen-v1", desktop/images): its settings, a provider's key (in, never out), a test picture, and Try again.
      "images.settings"(refresh?: boolean): Promise<ImageSettings>;
      "images.set"(patch: ImageSettingsPatch): Promise<ImageSettings>;
      "images.setKey"(provider: "openai" | "gemini" | "fal" | "compatible", key: string | null): Promise<ImageSettings>;
      "images.test"(): Promise<ImageTestResult>;
      "images.retry"(chatId: string, runId: string, id: string): Promise<{ ok: true }>;
      /** A notification click asks to open a chat. */
      onOpenChat(fn: (chatId: string, requestId?: string) => void): () => void;
      onOpenSettings(fn: (tab: string) => void): () => void;
      /** A notification about something without a chat was clicked. */
      onOpenItem?(fn: (item: NotificationItem) => void): () => void;
      onTeamJoin(fn: (url: string) => void): () => void;
      onOpenSpace(fn: (target: { space: string; panel?: string }) => void): () => void;
      onQuickChatFocus(fn: () => void): () => void;
      onQuickChatStatus(fn: (status: QuickChatStatus) => void): () => void;
      onDockState(fn: (state: DockState) => void): () => void;
      onHoldDictateEvent(fn: (event: HoldDictateEvent) => void): () => void;
      onHoldDictateStatus(fn: (status: HoldDictateStatus) => void): () => void;
    };
  }
}

/** Whether background passes (proactive sweeps, unattended routines, upkeep) may read a connector. Unset defaults to "allow". */
export type BackgroundSyncSetting = "allow" | "deny";
export type BackgroundSyncSettings = {
  mac?: Partial<Record<MacTool, BackgroundSyncSetting>>;
  composio?: Record<string, BackgroundSyncSetting>;
};

/** Where the dock stands (desktop/dock-window.mjs). `rest` and `room` are its window at rest and open, and where the glass is in each. */
export type DockState = { supported: false } | {
  supported: true;
  style: DockSetting["style"];
  open: boolean;
  dir: "down" | "up";
  align: "center" | "start" | "end";
  /** A roster at the left or right of the screen stands on end. */
  vertical: boolean;
  pad: number;
  rest: DockWindow;
  room: DockWindow;
};
export type DockWindow = { width: number; height: number; bar: { x: number; y: number; width: number; height: number } };

export type QuickChatStatus = {
  supported: boolean;
  platform: string;
  enabled: boolean;
  shortcut: string;
  label: string;
  registered: boolean;
  registeredShortcut?: string | null;
  registeredLabel?: string | null;
  active?: boolean;
  conflict?: boolean;
  error: string;
  presets?: { accelerator: string; label: string }[];
};

/** One system permission this computer's features use (desktop/computer-access.mjs). */
export type ComputerAccess = {
  id: "accessibility" | "screenRecording" | "microphone" | "notifications" | "fullDisk";
  state: "granted" | "ask" | "denied" | "unknown";
};

export type LocalDeviceScope = "screen" | "input" | "notify" | "calendarCreate";
export type LocalDeviceStatus = {
  thisMac: boolean;
  revision: number;
  allowed: boolean;
  enrolled: boolean;
  member: boolean;
  sharing: boolean;
  paused: boolean;
  eligibleBots: string[];
  grants: { botId: string; scopes: LocalDeviceScope[] }[];
  calendarReason?: string | null;
  calendarAccess?: "ask" | "granted" | "denied" | "unavailable";
  reason?: string | null;
  available: LocalDeviceScope[];
  nextStep?: "aiSharing" | "phone" | "profile" | "relay" | "retry" | "locked" | "node" | null;
  routeReady: boolean;
};

export type HoldDictateStatus = {
  supported: boolean;
  platform: string;
  enabled: boolean;
  key: string;
  keyLabel?: string;
  active: boolean;
  armed: boolean;
  holding?: boolean;
  conflict?: boolean;
  error: string;
  unsupportedReason?: string | null;
  permissions: {
    accessibility: "granted" | "denied" | "not-determined" | "restricted" | "unsupported" | "unknown";
    microphone: "granted" | "denied" | "not-determined" | "restricted" | "unsupported" | "unknown";
  };
  prompts: {
    accessibility: { title: string; body: string; reason?: string; settingsLabel: string; settingsUrl?: string };
    microphone: { title: string; body: string; reason?: string; settingsLabel: string; settingsUrl?: string };
  };
  choices?: { id: string; label: string; description: string }[];
};

export type HoldDictateEvent = {
  type: "start" | "stop" | "cancel";
  key?: string;
  selection?: number;
  error?: string;
};

export type SourceRecordType = import("./shared/sourceTrust").SourceRecordType;

/** An MCP server as the page sees it: `env` and `headers` list names only, never values. */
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
  env?: string[];
  cwd?: string;
  url?: string;
  headers?: string[];
  /** Names in `env` or `headers` whose stored value is gone from the vault and must be entered again. */
  needs?: string[];
  /** How a remote server signs in. Local servers sign in with their environment values. */
  auth?: McpAuth;
};
/**
 * A remote MCP server's sign-in. "none": nothing is sent. "header": a key in one of `headers`
 * (an API key or token). "oauth": the person signs in through their browser and Botkins keeps
 * the tokens in its vault; the fields say how that sign-in stands. No token is ever sent to the page.
 */
export type McpAuth =
  | { type: "none" | "header" }
  | {
      type: "oauth";
      signedIn: boolean;
      /** The sign-in ended or needs more permission: the person has to sign in again. */
      needsSignIn?: boolean;
      /** A sign-in is waiting in the person's browser right now. */
      signingIn: boolean;
      /** When the current access token ends; Botkins renews it by itself when `canRenew`. */
      expiresAt?: number;
      canRenew: boolean;
      scope?: string;
      /** The sign-in server's address. */
      issuer?: string;
      /** A client ID entered by hand, for a server that doesn't let apps register themselves. */
      clientId?: string;
      /** True when a client secret is stored for that client ID. */
      clientSecret: boolean;
    };
/** One credential in the vault, without its secret. */
export type Credential = {
  id: string;
  /** Such as "tickets · API_KEY" or "docs sign-in". */
  label: string;
  kind: "environment" | "header" | "oauth" | "client-secret" | string;
  owner: string;
  createdAt: number;
  updatedAt: number;
  /** The MCP server that uses it. */
  serverId?: string;
  usedBy?: string;
};
// Saved credentials (the phone link's store, desktop/link/credentials.mjs), shown in Settings ›
// Credentials and offered where a bot asks for a secret. Not the MCP vault above. Never a value.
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
export type SavedCredential = {
  id: string;
  name: string;
  kind: CredentialKind;
  username?: string;
  website?: string;
  aliases?: string[];
  notes?: string;
  /** "vault": typed in and kept encrypted on this computer. Otherwise the password manager it is read from each time. */
  source: CredentialSource;
  /** For a linked one: what is read, as text ("Work / GitHub / token"). Never the value. */
  reference?: string;
  /** True when this entry has an associated TOTP secret for 2FA code generation. */
  hasTotp?: boolean;
  /** Non-secret display metadata for payment-card entries (never PAN, CVV, or PIN). */
  card?: PaymentCardMeta;
  /** Non-secret display metadata for id-card entries (never full license/ID/passport number). */
  idCard?: IdCardMeta;
  /** Available logical field names for multi-field payment-card / id-card entries. */
  fields?: string[];
  /** True when this entry was explicitly copied into the Botkins vault from a password manager. */
  copied?: boolean;
  copiedFrom?: { manager: string; reference: string };
  createdAt: number;
  updatedAt: number;
};
/** `value: null` (or none) keeps the saved value. */
export type SavedCredentialInput = {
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
  /** ready: signed in and readable. locked: needs unlocking. signed-out: needs a sign-in on this computer. missing: its command-line tool isn't installed. */
  state: "ready" | "locked" | "signed-out" | "missing" | "error" | "installing" | "signing-in" | "expiring" | "expired";
  version?: string;
  account?: string;
  /** One line about what to do next. */
  message?: string;
  install?: { url: string; command?: string };
  /** It can be unlocked here with the master password (Bitwarden). */
  canUnlock?: boolean;
};
export type PasswordManagerVault = { id: string; name: string; count?: number };
export type PasswordManagerItem = { id: string; title: string; subtitle?: string; fields?: { id: string; label: string; secret: boolean }[] };
/** Stands in for a saved credential's value (or one field of a payment/ID card) in an answer. The computer puts the value in. */
export type CredentialRef = { $credential: string; field?: string; prefix?: string };

export type Credentials = {
  /** "keychain": the vault's key is guarded by the operating system. "file": a development run. */
  protection: "keychain" | "file";
  /**
   * Set when a vault exists that this copy of Botkins can't open; nothing can be read or saved
   * until it opens again or is reset. "installed-app": this is a development run and the vault
   * belongs to the installed app. "key": the system keychain didn't give the vault's key (another
   * computer, or a keychain that was reset). "damaged": the vault file can't be read.
   */
  locked?: "installed-app" | "key" | "damaged";
  /** The address to register when creating a client ID by hand for a server's sign-in. */
  redirectUrl: string;
  entries: Credential[];
};
/** A server to save. In `env` and `headers`, null keeps the value already stored under that name. */
export type McpServerInput = {
  id?: string;
  name: string;
  type: "stdio" | "http" | "sse";
  enabled?: boolean;
  /** Explicit bot scope when creating a new server ("install-bots-v1"). Omit when editing an existing server. */
  bots?: InstallBotsScope;
  backgroundSync?: BackgroundSyncSetting;
  /** Source hints, or null to reset to auto. */
  recordTypes?: SourceRecordType[] | null;
  command?: string;
  args?: string[];
  env?: Record<string, string | null>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string | null>;
  /**
   * OAuth sign-in for a remote server. Omit to keep what is stored; null turns it off (and signs
   * out); {} turns it on with the server's own registration. `clientId`, `clientSecret` and
   * `scope` are only for a server that needs a client entered by hand; `clientSecret: null`
   * keeps the stored one.
   */
  oauth?: { clientId?: string; clientSecret?: string | null; scope?: string } | null;
};
export type SkillInfo = {
  name: string;
  description: string;
  /** The skill's folder. */
  path: string;
  /** botkins: kept and editable in Botkins. folder: read from a linked folder. built-in: ships with Botkins. */
  origin: "botkins" | "folder" | "built-in";
  enabled: boolean;
  editable?: boolean;
  folderId?: string;
  /** Why no bot gets this skill on this computer, as the computer says it ("Needs the botkins command line on this host."). */
  unavailable?: string;
  /** "script": a slash command that runs a script with no model ("script-commands-v1"). No bot is given it as a skill. */
  command?: "script";
};
/** A script command, whole: what it is for and the script that /name runs ("script-commands-v1"; the owner's alone). */
export type ScriptCommand = { name: string; description: string; script: string; hint?: string; options?: CommandOption[] };
export type SkillFolders = {
  folders: { id: string; path: string; missing: boolean; skills: number }[];
  plugins: { id: string; path: string; missing: boolean }[];
};

// Plugins (`plugins-v1`, docs/plugins.md). IDs are opaque: the renderer only displays names and
// marketplace labels and sends the id back unchanged to the bridge.
export type PluginMarketplace = {
  id: string;
  name: string;
  source: string;
  builtIn: boolean;
  count?: number;
  updatedAt?: number;
  error?: string;
};
/** An agent template in a marketplace ("agent-templates-v1"). The id is name@marketplace and opaque. */
export type InstalledPiPackage = { name: string; version: string; enabled: boolean };

export type MarketAgent = {
  id: string;
  /** The bot's name, shown as the title. */
  name: string;
  role: string;
  /** Shown as the description. */
  summary: string;
  look?: BotLook;
  category?: string;
  categoryName?: string;
  marketplace: string;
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
export type MarketAgentCategory = { id: string; name: string; count: number };
export type MarketAgentTemplate = MarketAgent & { instructions: string; bundle?: AgentTemplateBundle };

/** The public list of apps Composio connects, as the computer read it. */
export type ComposioToolkit = { slug: string; name: string; description: string; logo: string | null; categories: string[]; noAuth: boolean };
export type ComposioCatalog = { revision: string; /** Largest first. */ categories: { id: string; name: string; count: number }[]; /** Most used first. */ toolkits: ComposioToolkit[] };
export type ComposioAccount = { id: string; status: "active" | "pending" | "failed" | "other"; /** The account's email, or its alias. */ label?: string };

export type PluginListing = {
  id: string;
  name: string;
  marketplace: string;
  description?: string;
  version?: string;
  author?: string;
  homepage?: string;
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
/** An environment name or a header with its value as the plugin wrote it. A secret is never in it: the text then has `${NAME}` for a setting. */
export type PluginNamed = { name: string; value: string };
/** A name the plugin asked for that Botkins does not set, with the computer's reason as a sentence. */
export type PluginNotSet = { name: string; why: string };
/**
 * A tool of a plugin, by what the computer does with it ("plugins-v1", docs/PLUGINS.md). `local`:
 * the computer starts `command` with `args`, in `cwd`, with `env`. `remote`: it connects to `url`
 * and sends `headers`. A computer from before "plugin-starts-v1" sends only the name, the kind and
 * the command or address, so everything else can be missing.
 */
export type PluginTool =
  | { name: string; kind: "local"; command?: string; args?: string[]; env?: PluginNamed[]; envNotSet?: PluginNotSet[]; cwd?: string }
  | { name: string; kind: "remote"; type?: "http" | "sse"; url?: string; headers?: PluginNamed[]; oauth?: true; oauthClientId?: string; serverId?: string };
export type PluginHook = { event: PluginHookEvent | (string & {}); command: string; env?: PluginNamed[]; envNotSet?: PluginNotSet[]; timeoutSec?: number };
export type PluginContents = {
  /** Exactly the files that go to the runtime. */
  skills: string[];
  agents: string[];
  commands: string[];
  mcpServers: PluginTool[];
  hooks: PluginHook[];
  lspServers?: string[];
  /** The hooks and tools the computer does not run: how many, and the first of them with the reason. */
  notRun?: { count: number; items: { what: "hook" | "tool"; name: string; why: string }[] };
  /** The plugin's files that are not a skill, an agent or a command. `config`: a file that tools read by themselves. A folder of dependencies is one row whose path ends with "/". */
  otherFiles?: { count: number; bytes: number; files: { path: string; bytes: number; config?: true; files?: number }[] };
};
/** Where a setting's value goes: an environment name of a tool or of a hook (named by its event), or a header at an address. */
export type PluginSentTo = { tool: string; env: string } | { tool: string; header: string; url: string } | { hook: string; env: string };
export type PluginField = {
  key: string;
  label: string;
  description?: string;
  secret: boolean;
  required: boolean;
  default?: string;
  sentTo?: PluginSentTo[];
};
export type PluginPreview = PluginListing & {
  contents: PluginContents;
  config: PluginField[];
  postInstallMessage?: string;
  revision?: string;
  warnings?: string[];
  /** The mark of a description in which every command the computer starts is shown, whole. Without it, ask first. */
  starts?: 1;
};
export type InstalledPlugin = PluginListing & {
  installed: true;
  enabled: boolean;
  bots: "all" | string[];
  contents: PluginContents;
  config: (PluginField & { set: boolean; value?: string })[];
  status: "ready" | "needs-config" | "needs-sign-in" | "error";
  detail?: string;
  limits?: string;
  updateAvailable?: true;
  folder?: string;
  installedAt: number;
  /** The installed copy's revision: sent with a switch-on and a choice of bots, so the computer can refuse a plugin that is another one by then. */
  revision?: string;
  warnings?: string[];
  starts?: 1;
  /** An update is the way back (a changed or unreadable copy): offer Update, also when the source did not change. */
  repair?: "update";
};
export type PluginConfigValue = string | CredentialRef | null;
export type Mentionables = {
  externalNames?: string[];
  projects: { id: string; name: string; hint: string; current?: boolean }[];
  /** Epics and tasks from the Task Board. */
  tasks?: { id: string; title: string; kind: TaskKind; status: TaskStatus | "archived"; priority: TaskPriority; projectId?: string; hint: string }[];
  /** Wiki pages the chat's bots may use. Newest first. `hint` is the page's section. */
  wiki: { path: string; title: string; hint: string; modified: number }[];
  /** Files in the bot's own folder and, in a coding chat, the project folder. Newest first. */
  files: { path: string; name: string; folder: string; where: string; modified: number; size: number }[];
  /** A group chat's members, which "@" also addresses. */
  bots: { id: string; name: string; hint: string }[];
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
export type WikiExportPlan = {
  /** A name for the export: the start page's title, or "Wiki". */
  title: string;
  pages: { path: string; title: string; section: string; why: "start" | "linked" | "related" }[];
};
/** An earlier version: the page as it was until `by` changed it at `time`. */
export type WikiVersion = { id: string; time: number; by: string };
/** One subcommand in the "/" menu: its name, what it does, what to type after it, and its own subcommands. */
export type CommandOption = { name: string; description: string; hint?: string; options?: CommandOption[] };
export type Capability = {
  name: string;
  kind: "Skill" | "Tool" | "Command";
  aliases?: string[];
  hint?: string;
  duringTurn?: boolean;
  /** Subcommands the "/" menu suggests after the name (a skill's `options`, up to three levels deep). */
  options?: CommandOption[];
  command: string;
  source: string;
  description: string;
  /** How a Tool is offered to the model: directly in its tool schemas, or indirectly (e.g. codemode/tool commands). */
  exposure?: "direct" | "indirect";
};
export type Catalog = {
  choices: Capability[];
  servers: { name: string; status: string }[];
  plugins: { name: string; enabled: boolean }[];
};
export type Routine = {
  cron: string;
  timezone: string;
  prompt: string;
  nextAt: number | null;
  enabled: boolean;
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
  /**
   * A page the bot wrote, drawn in a sandboxed frame: `<iframe sandbox="allow-scripts"
   * src={"botkins-app://frame-" + frame + "/"}>`. `height` is its starting height in pixels;
   * the page reports its real height. See desktop/frames.mjs for the messages it exchanges.
   */
  | { type: "html"; frame: string; height: number };
/**
 * A panel as the shared card and its dialog draw it. In a space a team member is sent a panel
 * without its chat unless they are in it, and without its routine's prompt unless they may change
 * the space ("spaces-v1"), so both are optional here. A whole `Panel` fits.
 */
export type ShownPanel = Omit<Panel, "chatId" | "routine"> & {
  chatId?: string;
  routine: (Omit<NonNullable<Panel["routine"]>, "prompt"> & { prompt?: string }) | null;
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
  routine: Routine | null;
  refreshChatId?: string;
  lastCheck?: { time: number; status: string; detail?: string };
  /** Set when the panel was published from a chat in a project. */
  projectId?: string;
  /** Unified multi-host metadata: which computer owns this panel. */
  hostId?: string;
  hostName?: string;
  /** Per-panel SQLite and versioned build metadata (Continuity 13). */
  sqlite?: boolean;
  liveVersion?: number;
  versionCount?: number;
  frameRev?: number;
};

export type ModelChoice = {
  model: string;
  /** The model provider in Botkins' registry (desktop/providers), such as "copilot". */
  provider?: string;
  /** That provider's own reference for where the model comes from. */
  source?: string;
  reasoningEffort?: string;
  /** The harness that hosted the turn, when different from `provider` (e.g. "copilot"). */
  harness?: string;
};
export type FastMode = "off" | "fast" | "ultrafast";
export type ModelInfo = {
  computerDuplex?: boolean;
  computerProbe?: boolean;
  fastModes?: Partial<Record<Exclude<FastMode, "off">, string>>;
  id: string;
  /** For a family alias ("opus"), the concrete model it stands for today ("claude-opus-5-5"). */
  resolvedModel?: string;
  name: string;
  /** The provider's id ("copilot", "codex", "claude", "opencode") and its name for people ("ChatGPT"). */
  provider?: string;
  providerName?: string;
  source?: string;
  /** A service inside the provider, when it holds several (OpenCode's "Anthropic", "Google"). */
  group?: string;
  /** One line about the model, when the provider gives one. */
  description?: string;
  /** A listing Botkins adds that this account's access to hasn't been checked. */
  supplemental?: boolean;
  /** The provider's own pick. */
  recommended?: boolean;
  /** The thinking levels the model takes, lowest first. Empty when the provider manages thinking itself. */
  efforts: string[];
  defaultEffort?: string;
  /**
   * What the provider that serves the model states about it (desktop/modeldetails.mjs). Each is
   * absent when the provider doesn't say: nothing here is ever a default.
   */
  /** Tokens the model can hold at once. */
  contextWindow?: number;
  /** Tokens one request may hold, where the provider names a limit below the window. */
  maxPrompt?: number;
  /** Tokens one reply may hold. */
  maxOutput?: number;
  /** Whether it takes pictures, and whether it can call tools. */
  vision?: boolean;
  tools?: boolean;
  /** The provider's own line about each thinking level. */
  effortNotes?: Record<string, string>;
  /** Its knowledge cut-off, as the provider writes it. */
  knowledge?: string;
  /** Who made it, where a provider serves several makers' models. */
  vendor?: string;
  /** The provider's price or speed class, as it names it. */
  tier?: string;
  available: boolean;
};
/** One provider's account, from its own sign-in status. */
export type AuthStatus = {
  connected: boolean;
  login?: string;
  /** How the runtime is signed in: "user" for a Botkins or Copilot CLI sign-in, else env, gh-cli and so on. */
  type?: string;
  host?: string;
};
export type ProviderSignInView = {
  events: (
    | { n: number; type: "output"; text: string }
    | { n: number; type: "prompt"; text: string }
    | { n: number; type: "open"; url: string }
    | { n: number; type: "code"; url: string; code: string }
  )[];
  next: number;
  done: boolean;
  wantsInput: boolean;
  error?: string;
  result?: { installed?: boolean; connected?: boolean; version?: string | null; account?: string | null; plan?: string | null };
};
/** A model provider as Settings › Model providers shows it (desktop/providers). */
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
  signInWays?: { guided: boolean; token: boolean };
  id: string;
  name: string;
  /** One line under the name. */
  description: string;
  /** The person has this provider switched on. A provider that is off is asked nothing. */
  enabled: boolean;
  /** The provider used for model choices saved without one. */
  default: boolean;
  /** False when the provider needs a tool that isn't on this computer (see install). */
  installed: boolean;
  version?: string;
  /** True when the provider can answer: signed in, or needing no sign-in. */
  connected: boolean;
  /** Who is signed in, and the plan or kind of account behind it. */
  account?: string;
  plan?: string;
  /** What to do next when something is missing. */
  message?: string;
  /** "browser": signIn(id) opens a sign-in page. "services": the person connects model services (providerServices). "key": an API key and the settings in `keyed`. */
  signIn: "browser" | "services" | "key" | null;
  /** signOut(id) can remove the sign-in. */
  signOut: boolean;
  /** Where to get the tool the provider needs. */
  install?: { url: string; command?: string };
  /** The provider is still starting; ask again when State.providers.revision goes up. */
  starting?: boolean;
  /** The provider couldn't be asked. */
  error?: string;
  /** For a provider whose signIn is "key" (OpenRouter, Azure Foundry, an OpenAI endpoint): its settings and what is missing ("keyed-providers-v1"). */
  keyed?: KeyedProvider;
  /** Version check and wait-for-idle update state for CLI-backed providers ("provider-cli-update-v1"). */
  cliUpdate?: ProviderCliUpdate;
};
/** A model service a provider can connect (for OpenCode: OpenAI, Anthropic, an OpenCode account…). */
export type ProviderService = {
  id: string;
  name: string;
  connected: boolean;
  /** "environment" when it was found in the computer's environment and can't be removed here. */
  via?: "opencode" | "environment";
  methods: { type: "key" | "oauth"; id?: string; label: string }[];
};
/** Phone access as Settings › Phone shows it. */
/** A gadget's settings ("gadget-settings-v1", gadget/docs/contract.md "Settings"). The link keeps them; the gadget applies them. */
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
/** A gadget as the device list shows it: the same shape a phone gets from "link.devices.list". */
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
export type PhoneLink = {
  canSetPerson?: boolean;
  /** The server operator handles pairing outside this virtual workspace. */
  managed?: boolean;
  enabled: boolean;
  /** Set when this copy of the app can't open the link's key (it was set up by the installed app). */
  locked?: boolean;
  /** False while enabled when the port could not be opened. */
  listening: boolean;
  port: number;
  /** The name phones show for this computer. */
  name: string;
  addresses: { address: string; kind: "lan" | "tailnet" | "loopback" | "link"; interface: string }[];
  devices: { id: string; name: string; person?: string; platform: string; kind?: "phone" | "desktop" | "gadget" | "browser"; gadget?: GadgetInfo; browser?: { enabled: boolean; mode: "all" | "group"; browser?: string; profile?: string; version?: string }; createdAt: number; lastSeenAt: number; connected: boolean; canNotify?: boolean; /** The device this window is (another computer in use, "owner-host-v1"). */ current?: boolean }[];
  /** The link has "gadget-settings-v1": a gadget's page with its settings, Wi-Fi and restart, and `gadget` on each gadget above. */
  gadgetSettings?: boolean;
  /** An open pairing code. `qr` is the code's link as one SVG path in a square of `size` units. */
  pairing: { code: string; expiresAt: number; url: string; qr: { size: number; d: string } } | null;
  /**
   * Away from home: whether a phone that isn't on this network may reach this computer through the
   * Botkins relay, whether the computer's connection to the relay is up, and "taken" when another
   * computer is using this computer's place there.
   */
  relay: { enabled: boolean; connected: boolean; problem?: "taken" };
  /** The phones that get notifications, and what each wants to hear of. Never where they are sent. */
  push?: { deviceId: string; name: string; prefs: { replies?: boolean; requests?: boolean; routines?: boolean; previews?: boolean; activities?: boolean; updates?: boolean; spaces?: boolean; goalLetters?: boolean; bots?: BotNotificationFilter; mutedBots?: string[] } }[];
  /** What each phone lets bots use on it, by phone id and source: "read", or "interact" for read and change. */
  sources?: Record<string, Record<string, "off" | "read" | "interact" | { homekitV2?: boolean }>>;
  /**
   * Whether the computer is announced on the local network, so a phone finds it by name: "on",
   * "starting", "off", "failed", or "blocked" when macOS has not allowed Botkins to use the local network.
   */
  nearby?: "off" | "starting" | "on" | "blocked" | "failed";
  /**
   * Whether a paired phone may watch this screen, or watch and use it; who is watching now; and
   * what the system has allowed. `system` is true where the system asks for these at all (macOS).
   */
  screen: {
    mode: "off" | "view" | "control";
    setBy?: { deviceId: string; name: string; at: number };
    viewers: { deviceId: string; name: string; since: number }[];
    permissions: { system: boolean; screenRecording: boolean; accessibility: boolean };
  };
};
export type AppUpdate = {
  auto?: boolean;
  status: "idle" | "checking" | "current" | "available" | "downloading" | "restarting" | "error";
  current: string;
  latest?: string;
  message?: string;
  canInstall: boolean;
  /** How the last install ended, kept across the restart it caused. */
  last?: { at: string; from: string; to: string; ok: boolean; message?: string };
  /** The "Preview builds" switch. Left out by a computer that can't take one. */
  preview?: boolean;
  /** Why no preview is offered, said quietly. */
  previewNote?: string;
  /** `latest` is a preview: published, and not the latest release yet. */
  latestIsPreview?: boolean;
  /** The installed version is a preview. */
  currentIsPreview?: boolean;
  /** Where the last copy of the data is, made before a preview or before the release that changed the host. */
  backup?: string;
  /** The copy of the data made once after the release that changed the host. Left out when there is nothing to say of it. */
  dataCopy?: { state: "saving" | "failed"; message?: string };
  /** The earlier release that can be gone back to, and what to know before it. */
  back?: { version: string; canInstall: boolean; message?: string; warning?: string };
};
export type AppInfo = { version: string; electron: string; chrome: string; platform: string };
/** Usage and diagnostics on a computer (desktop/telemetry.mjs). `locked` names what keeps it off for good. */
export type TelemetryStatus = {
  enabled: boolean;
  chosen: boolean;
  locked: "DO_NOT_TRACK" | "BOTKINS_TELEMETRY" | "config" | null;
  objectId: string;
  deviceId: string;
  source: "desktop" | "host";
  trial?: boolean;
};
export type BackdropId = "clean" | "mesh" | "botkins" | "grid";
export type Appearance = {
  /** System, light or dark. */
  theme: "system" | "light" | "dark";
  /** One of the themes (src/themes.ts): Ink until the person picks one. */
  colorTheme: string;
  /** The person picked the theme themselves. */
  themePicked?: boolean;
  /** A theme dark mode wears instead of `colorTheme`, or null for one theme in both. */
  darkColorTheme: string | null;
  /** Stronger lines and quiet text, 0 (as the theme draws them) to 100. */
  contrast: number;
  /** One of the fonts (src/themes.ts): the system's face until the person picks one. "botkins" is the design kit's pairing. */
  font: string;
  /** The person picked the font themselves. */
  fontPicked?: boolean;
  textSize: "small" | "default" | "large" | "larger";
  /** Backdrop layer rendered behind the glass UI; "clean" keeps the solid theme surface. */
  backdrop?: BackdropId;
  thinkingStyle?: import("./shared/thinkingScene").ThinkingStyle;
  /** "theme", or a hex color for the person's own messages. */
  bubble: string;
  /** How agent messages display in chats: "canvas" (default) or "bubbles". */
  agentMessages?: "canvas" | "bubbles";
  /** "theme", or a hex color for agent message bubbles by default. */
  agentBubble?: string;
  /** Missing on an older computer means the usual desktop default: on. */
  avatarAnimations?: boolean;
  /** Main chat until the person chooses another Home. */
  homeScreen?: "primary" | "faces" | "bots";
  /** Background presets from before themes; kept as saved and no longer drawn. */
  lightBackground: string;
  darkBackground: string;
};
export type MacTool = "imessage" | "mail";
export type MacToolLevel = "off" | "read" | "interact";
export type MacToolLevels = Record<MacTool, MacToolLevel>;
/** Settings › MCP servers › On this Mac: what each tool needs and whether macOS has allowed it. A permission is absent while its tool is off. */
export type MacToolsStatus = {
  available: boolean;
  levels: MacToolLevels;
  imsg: { found: boolean; install: { command: string; url: string } };
  permissions: { fullDisk?: boolean; messagesAutomation?: boolean; mailAutomation?: boolean };
};

export type NativeBrowserStatus = {
  id: string;
  name: string;
  kind: "native";
  enabled: boolean;
  available: boolean;
  executable: string | null;
  running: boolean;
  tabs: number;
  headless: boolean;
  visible: boolean;
  persistent: boolean;
  displayMode: "auto" | "visible" | "headless";
  transport: string;
};

export type ComputerUseStatus = {
  enabled: boolean;
  bundled: boolean;
  binarySource: string | null;
  /** The bundled driver's version, from the manifest written when it was staged; null when unknown. */
  version: string | null;
  license: string;
  platform: string;
  supported: boolean;
  session: string;
  limited?: boolean;
  ready: boolean;
  checkedWith?: string;
  permissions: {
    accessibility: boolean;
    screenRecording: boolean;
  };
  notes: string[];
};

/** Owner home and optional work IANA time zones ("timezones-v1"). */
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

export type Timezones = { home?: string | null; work?: string | null };

export type Preferences = {
  /** Owner home and optional work IANA time zones ("timezones-v1", owner-only). */
  timezones?: Timezones;
  fastMode?: FastMode;
  model: ModelChoice;
  /** The Default routines model: routines without their own use it before their bot's (desktop/workspace.mjs, effectiveModel). */
  routineModel?: ModelChoice;
  /** The Default subagents model ("subagent-models-v1"): a subagent uses it when its bot names no model, before the parent chat's. */
  subagentModel?: ModelChoice;
  /** The owner's orchestration rules for delegated work ("orchestration-rules-v1", owner-only; src/shared/orchestrationRules.ts). Missing on an older computer. */
  orchestrationRules?: OrchestrationRule[];
  /** The Default computer-use model ("computer-use-model-v1", the owner's): standard and real-time computer use run on it, else on the current chat's model. */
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
  completionPosition?: import("./chatDisplay").ChatDisplay["completionPosition"];
  /** What selecting a bot does on this device: open Main chat (the usual), its latest chat, or a new one. */
  botTap?: import("./chatDisplay").ChatDisplay["botTap"];
  inboxPinView?: import("./chatDisplay").ChatDisplay["inboxPinView"];
  defaultProjectRef?: string;
  /** Default action when sending a message while a reply is running: steer (default), queue, or interrupt. */
  busyDelivery?: import("./chatDisplay").ChatDisplay["busyDelivery"];
  /** Settings › Chat › Animate replies, on this device. */
  animateReplies?: boolean;
  /** Device-local main chat identity label. */
  showNameAndRole?: boolean;
  /** List recent threads beneath their bot in this device's menu. */
  showRecentThreads?: boolean;
  /** Settings › Chat › Work in chat (chatDisplay.ts): how live work appears. */
  work?: import("./shared/workStory").WorkInChat;
  /** Settings › Chat › Tool calls (chatDisplay.ts): show tool calls and code steps in the chat. */
  tools?: boolean;
  steps?: "folded" | "open" | "failed";
  thinking?: "open" | "folded" | "hidden";
  /** Collapse finished work to one expandable elapsed-time/count line on this computer. */
  foldFinishedSteps?: boolean;
  foldTools: boolean;
  showThinking: boolean;
  foldThinking?: boolean;
  /** Show interim messages and status updates while a bot works. */
  showUpdates?: boolean;
  /** Show a card for the first web link in a reply. Private and local hosts are never fetched. */
  linkPreviews?: boolean;
  /** The Botkins harness's model meter (providers/botkins/capabilities/meter.capability.mjs). Absent from an older computer. */
  modelMeter?: "auto" | "on" | "off";
  /** The harnesses this computer can run bots on. Only an app from before the harness choice went away reads it. */
  harnessOptions?: string[];
  /** The engine that runs the Botkins harness: botkins (the default) or legacy. An older computer says next or standard. Absent from an older computer. */
  harnessEngine?: import("./shared/harnessEngine").HarnessEngineValue;
  harnessPicked?: boolean;
  harnessEnginePicked?: boolean;
  harnessDefaultsVersion?: number;
  harnessMigrationNotice?: import("./shared/harnessEngine").HarnessMigrationNotice | null;
  /** Per-model price overrides, USD per 1M tokens (desktop/pricing). */
  pricing?: { overrides?: Record<string, { input: number; output: number; cacheRead?: number; cacheWrite?: number }> };
  /** Speak each new reply aloud in the open chat. */
  readAloud?: boolean;
  /** Show routine-owned chats in the chat list (off by default). */
  showRoutineChats?: boolean;
  /** The person finished the welcome screen. */
  onboarded?: boolean;
  /** The person's AI sharing choice in this computer's window. Missing until they are asked (src/AIConsent.tsx). */
  aiSharing?: "allow" | "deny";
  /** A new workspace has no default model until a provider is connected (desktop/workspace.mjs firstDefaultModel). */
  modelUnset?: boolean;
  approval: "ask" | "read" | "assisted" | "all";
  clarify: string[];
  clarificationInstructions: string;
  notifications: NotificationSettings;
  /** On (the default): every bot can use every project. Off: each bot's grant applies. */
  access?: { allBots: boolean };
  /** Off by default: allows owner-chat bots (and approved node jobs) to inspect and act on native apps via bundled CUA Driver. */
  computerUse?: boolean;
  /** Off by default ("computer-use-model-v1", the owner's): stream the screen to the computer-use model; standard control is parked while on. Needs Computer use and a Decision model. */
  realtimeComputerUse?: boolean;
  /** Off by default: allows interactive owner-chat bots to browse public web pages with the built-in isolated Chromium engine. */
  nativeBrowser?: boolean;
  /** Display mode for the built-in Chromium browser: "auto" (visible on Linux X11 Screen, headless elsewhere), "visible", or "headless". */
  nativeBrowserDisplay?: "auto" | "visible" | "headless";
  /** Keep cookies, logins, and site data in Botkins' built-in Chromium profile across restarts (default true). */
  nativeBrowserPersist?: boolean;
  /** Extra Chromium flags for the built-in browser, separated by spaces (default ""). */
  nativeBrowserArgs?: string;
  /** Off by default: live iOS Simulator & Android Emulator viewer and Node Host forwarding. */
  deviceSimulators?: boolean;
  /** Off by default: opt-in bot tools (simulator_list/open/screenshot/input/close) in attended owner chats only. */
  deviceSimulatorAgentControl?: boolean;
  /** iMessage and Mail as bot tools, on a Mac. Only the app's own window changes it (setMacTool); a phone can read it to say "set up on your Mac". */
  macTools?: MacToolLevels;
  /** Per-connector Background Sync ("background-sync-v1"): allow (default when omitted) or deny for Mac sources and Composio toolkits. */
  backgroundSync?: BackgroundSyncSettings;
  sourceRecordTypes?: { composio?: Record<string, SourceRecordType[]>; mac?: Partial<Record<MacTool, SourceRecordType[]>> };
  /**
   * The side menu: every place once in the person's order (src/places.ts has the list), the places
   * kept off the menu (`hidden`: they are tiles on the All page), and whether the menu is collapsed
   * to icons, which is the usual menu. `picked` is there once the person has opened or collapsed it
   * themselves. Set any field alone with setPreferences({ sidebar: { order } }), ({ sidebar: {
   * hidden } }) or ({ sidebar: { collapsed } }); the others stay as they were.
   */
  sidebar?: { order: string[]; /** The places kept off the side menu: tiles on the All page. An older computer sends none. */ hidden?: string[]; collapsed: boolean; picked?: boolean };
  /** Synced chat display preferences across desktop and mobile. */
  chatDisplay?: SyncedChatDisplay;
  /** Synced agent carousel order (bot IDs or canonical `hostId::botId` refs for unified multi-host mode). */
  carouselOrder?: string[];
  /** Saved views of the Usage screen, synced across devices. */
  usageViews?: import("./shared/usageView").UsageView[];
  /** Synced order of the chips over the Threads list ("all", "unread", "running", "archived", "section:<id>"); the leftmost is the view Threads opens on. */
  chatChipOrder?: string[];
  /** The person's saved task filters ("task-factory-v1"), synced across the window and phones. */
  taskFilters?: import("./shared/taskFactory").SavedTaskFilter[];
  /** Model used by headless Claude Code artifact sub-runs. */
  claudeArtifactModel?: "haiku" | "sonnet" | "opus";
  /**
   * What runs a turn around the model (desktop/harness). "copilot": one harness, the Copilot
   * runtime, runs every chat it can, and the model's own plan answers (GitHub Copilot, ChatGPT,
   * Claude). "provider": each provider's own tool runs its chats. "botkins": built into Botkins,
   * running every model and plan with no extra program. "pi" runs ChatGPT and Claude plan
   * chats, and the Copilot runtime GitHub Copilot's.
   */
  harness?: "copilot" | "provider" | "pi" | "botkins";
  /** Set once when a saved workspace, bot, or chat migrated off retired OMP onto the default harness. */
  ompMigrated?: boolean | null;
  /**
   * Staying on (desktop/startup.mjs). keepRunning: closing the window leaves Botkins running, with
   * its icon in the menu bar or the taskbar's notification area. runAtStartup: Botkins starts,
   * without a window, when the person signs in to the computer.
   */
  background?: { keepRunning: boolean; runAtStartup: boolean };
  /** Desktop Quick Chat global launcher shortcut (computer-local, desktop/quick-chat.mjs). */
  quickChat?: { enabled: boolean; shortcut: string };
  /** The dock over other apps on this computer (desktop/dock.mjs). */
  dock?: DockSetting;
  /** Global hold-to-dictate into any focused app (macOS first, off by default, computer-local). */
  holdDictate?: { enabled: boolean; key: string };
  /** On (the default): a bot in a one-bot chat may ask other bots for help (desktop/teamwork.mjs). */
  teamwork?: boolean;
  /** On (the default): bots learn from the owner's corrections and their own failures (desktop/hill-climber.mjs). Each bot has its own switch too. Missing on an older computer. */
  selfImprovement?: boolean;
  /** The learning policy's revision ("learning-policy-v1"), -1 while held for recovery; the owner's only. Read learningPolicy() again when it moves. */
  learningRevision?: number;
  /** On (the default): background upkeep passes run on this computer (desktop/upkeep.mjs). Each bot has its own switch too. Missing on an older computer. */
  upkeep?: boolean;
  /** Whether owner-scoped bank memories are shared across bots ("continuity-v1"): "off" (default), "people", or "all". */
  continuityShare?: "off" | "people" | "all";
  /** Include personal continuity context parts in owner-only prompts ("continuity-v1"): "on" (default) or "off". */
  continuityParts?: "on" | "off";
  /** Changes one self-improvement review may make, for bots without their own number (1 to 10). Missing until set or on an older computer. */
  selfImprovementMaxChanges?: number;
  /** On (the default): ask providers that support it to keep a chat's prompt cache for about an hour instead of five minutes. Missing on an older computer. */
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
  /**
   * Turns between a chat's summaries into a new title, on the Default routines model: 5 to 30, or 0
   * for off (desktop/summaries.mjs). Missing on an older computer.
   */
  autoSummarize?: number;
  /** Settings › Experimental › Proactive agent: the computer's switch (desktop/proactive.mjs). Each bot's own is `State.proactive`. Missing on an older computer. */
  proactive?: ProactiveSettings;
  /** Settings › Storage › Automatic workspace pruning (desktop/workspace-prune.mjs). Off by default. */
  workspacePrune?: WorkspacePruneSettings;
  /** Task Board tasks that run at once on the computer when the person set a cap; 0 is unlimited (desktop/task-limits.mjs). Unset means the environment's, else unlimited. */
  tasksMax?: number;
  /** Task Board tasks that one bot runs at once when the person set a cap; 0 is unlimited. */
  tasksPerBot?: number;
  /** Opt-in migration: hand existing bot-created tasks in Review to their creator bot. */
  tasksCreatorReviewExisting?: boolean;
  /** Replies that run at once on the computer when the person chose a number (desktop/host-capacity.mjs). Unset means BOTKINS_REPLIES_MAX, else unlimited. */
  repliesMax?: number;
};
/** The Task Board's limits in force, and each one's value without the person's setting (the environment's, else unlimited). 0 is unlimited. Missing on an older computer. */
export type TaskLimits = { tasksMax: number; tasksPerBot: number; defaults: { tasksMax: number; tasksPerBot: number } };
/** Replies at once in force, what Auto allows on that computer, and the value without the person's setting. Missing on an older computer. */
/** Replies at once in force and without the person's setting; 0 is no limit. */
export type ReplyLimits = { repliesMax: number; defaults: { repliesMax: number } };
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
/** A change to a bot's agent: only what it names. In `people` an entry changes what it names, and null takes that person out. */
export type ProactivePatch = Partial<Omit<ProactiveBotSettings, "people" | "pausedBy">> & { people?: Record<string, Partial<ProactivePerson> | null> };
/** What a bot's Proactive agent is set to (desktop/proactive-settings.mjs). Everything but `people` is shared by everyone it looks out for. */
export type ProactiveBotSettings = {
  enabled: boolean;
  pausedBy?: "owner";
  /** Its setup steps were finished. Until then it never wakes. */
  setUp?: boolean;
  /** Who it looks out for, by "owner" or a member's id. */
  people?: Record<string, ProactivePerson>;
  /** Minutes between checks: 15, 30, 60 or 120. */
  every: number;
  /** Hours between looks around the bot's own sources; 0 for never. */
  sweepHours: number;
  maxPerDay: number;
  deliver: "chat" | "feed";
  watch: ProactiveWatch[];
  instructions: string;
  /** When it may check, in the computer's Proactive time zone ("proactive-active-hours-v1"). Missing is off. */
  activeHours?: import("./shared/proactiveHours").ProactiveActiveHours;
};
/**
 * One bot's agent as this window is sent it. The owner is sent everyone in `people` and their own activity (`log`, `pings`…);
 * a member is sent the shared settings, only their own entry in `people`, and their own activity. Every field may be missing.
 * `person` and `taken` are from a computer without "proactive-team-v1".
 */
export type ProactiveBot = Partial<ProactiveBotSettings> & {
  enabled: boolean;
  alertPolicy?: "agent";
  person?: string;
  mine?: boolean;
  taken?: boolean;
  /** The agent's routine's chat. */
  chatId?: string;
  lastSweepAt?: number;
  pings?: number;
  day?: string;
  log?: ProactiveLog[];
  nextReviewAt?: number;
  /** This person's next check and the zone `pings` counts in ("proactive-active-hours-v1"). */
  checkStatus?: import("./shared/proactiveHours").ProactiveCheckStatus;
  learning?: { rated: number; preferred: string[]; retired: string[];
    evaluation?: { trained: number; tested: number; baseline: number; previous: number; challenger: number; promoted: boolean };
  };
};
export type ProactivePart = { chatMode?: "main" | "new"; enabled: boolean; bots: Record<string, ProactiveBot | undefined> };
/** What the Proactive agent did at each wake (desktop/proactive.mjs), newest first. */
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
export type ProactiveLog = import("./shared/proactiveLog").ProactiveLog;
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
export type Step = {
  lastActivity?: number;
  background?: boolean;
  agentId?: string;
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
  /** In a group chat, the member that ran this step. */
  botId?: string;
  /** The computer can stop this helper or background command on its own: `stopHelper` ("stop-helper-v1"). Set only while it runs. */
  stoppable?: boolean;
  /** The step's full input or output lives in SQLite and is read on demand when opened. */
  more?: boolean;
  /** How this step was invoked when run through a deferral bridge (e.g. "tool_call"). */
  via?: string;
};
export type Card = {
  id: string;
  widget?: WidgetDraft;
  title: string;
  blocks: PanelBlock[];
  replies: string[];
};
export type FormField = {
  type: string;
  title?: string;
  description?: string;
  enum?: string[];
  enumNames?: string[];
  oneOf?: { const: string; title?: string }[];
  items?: { enum?: string[]; anyOf?: { const: string; title?: string }[] };
  default?: string | number | boolean | string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  format?: string;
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
export type AgentRequest = {
  /** Attribution only. All answers use the original request id. */
  worker?: RequestWorker;
  restored?: true;
  group?: import("./shared/interactionGroup").Group;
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
  /** Its words (a script command's whole script) are read in the app: never answered from a notification, a card or a gadget. */
  review?: true;
  nodeJob?: true;
  id: string;
  chatId: string;
  botId: string;
  kind: "permission" | "question" | "form" | "secure";
  preset?: SecurePreset;
  fields?: { key: string; label: string; kind: SecureFieldKind; hint?: string; optional?: true; credentialField?: string }[];
  title: string;
  label?: string;
  preview?: string;
  hostId?: string;
  hostName?: string;
  detail?: string;
  remember?: string;
  sourceBotName?: string;
  targetBotName?: string;
  sourceHostName?: string;
  targetHostName?: string;
  operation?: string;
  resourceId?: string;
  resourceName?: string;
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
  /** When the host raised it (milliseconds). Reminders and the Proactive agent wait on it. */
  time?: number;
  /** A request raised by a member's turn, shown and notified to the owner. */
  askedBy?: { memberId: string; name: string };
  /** A question that waited ten minutes: its turn went on without an answer. It stays open as waiting, and an answer starts a new turn that quotes it. */
  detached?: true;
};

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
  standing?: string;
  category?: string;
  focus?: string;
  mode?: string;
  nextStep?: string;
  nextReviewAt?: number;
  rationale?: string;
  valueContext?: string;
  lastStudiedAt?: number;
  lastLetterAt?: number;
  lastLetterDate?: string;
};

export type GoalProgressEntry = {
  id: string;
  v?: number;
  kind: "progress";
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
  nextStep?: string;
  preview: string;
  content?: string;
  bytes: number;
  updatedAt: number;
  archived: boolean;
  read: boolean;
  readAt?: number;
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
  botId: string;
  spaceId?: string;
  parentGoalId?: string;
  title: string;
  body?: string;
  status: "open" | "done" | "cleared" | "retired";
  category?: string;
  progressCount: number;
  lastProgressAt: number | null;
  snoozedUntil: number | null;
  createdAt: number;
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
  botId?: string;
  title: string;
  body?: string;
  category?: string;
  parentGoalId?: string;
  linkedRoutineIds?: string[];
  deadlineAt?: number | string;
  spaceId?: string;
};

export type GoalReadOptions = {
  progressLimit?: number;
  briefLimit?: number;
  includeBriefContent?: boolean;
  includeBriefText?: boolean;
  includeArchivedBriefs?: boolean;
  notesLimit?: number;
  includeNoteContent?: boolean;
  filesLimit?: number;
};

export type GoalProgressAddInput = {
  text: string;
  confidence?: number;
  sensitivity?: "normal" | "sensitive";
  tags?: string[];
  by?: "owner" | "bot";
};

export type GoalProgressAddResult = {
  goalId: string;
  entry: GoalProgressEntry;
  progressCount: number;
  lastProgressAt: number;
};

export type GoalLeadEntry = {
  id: string;
  kind: "goal-lead";
  title: string;
  category?: string;
  rationale: string;
  confidence: number;
  whatWouldConfirm: string;
  whatWouldReject: string;
  gentleNextMoment: string;
  leadState: "pending" | "offered" | "converted" | "dismissed";
  offeredAt?: number;
  resolvedAt?: number;
  convertedGoalId?: string;
  createdAt: number;
  updatedAt: number;
};

export type BoardItem = {
  id: string;
  botId: string;
  kind: "feed" | "idea" | "goal";
  title: string;
  body: string;
  links?: { url: string; title: string }[];
  category?: string;
  status: "open" | "done" | "cleared" | "retired";
  answer?: "yes" | "goal";
  read: boolean;
  rating?: "up" | "down";
  reason?: string;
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
  /** The routine that posted it. */
  source?: string;
  /** Optional top-level parent goal ID (strictly 1 level deep, "goal-workspaces-v1"). */
  parentGoalId?: string;
  /** Optional routine IDs linked to this goal ("goal-workspaces-v1"). */
  linkedRoutineIds?: string[];
  /** Number of progress entries logged in `<data>/goals/<id>/progress.jsonl`. */
  progressCount?: number;
  /** Timestamp (epoch ms) of the latest progress entry. */
  lastProgressAt?: number;
  /** Enriched count of level-1 subgoals under this top-level goal. */
  subgoalCount?: number;
  /** Enriched latest Goal Briefing Letter summary for this goal. */
  latestBrief?: GoalLetterSummary;
  /** A proactive alert's run and its actions ("proactive-team-v1"), as on a chat message. */
  proactiveRunId?: string;
  alert?: ProactiveAlert;
  createdAt: number;
  updatedAt: number;
  /** Unified multi-host metadata: which computer owns this card. */
  hostId?: string;
  hostName?: string;
};

export type ProjectTodo = { id: string; text: string; done: boolean; createdAt: number; doneAt?: number };
export type ProjectColor = "coral" | "amber" | "green" | "teal" | "blue" | "violet" | "pink" | "gray";
/** A project workspace. With a folder, its chats are coding chats with modes and Changes. */
export type Project = ProjectChannel & {
  /** The bot wearing the project's Coordinator role, and its model and thinking ("project-coordinator-v1"). */
  coordinator?: CoordinatorSetting;
  /** The project's living Brief: goals, decisions and conventions. */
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
  /** Artifacts a person attached, as their ids, newest first (capability "project-artifacts-v1"). Left out while there are none. */
  artifacts?: string[];
  lastUsed: number;
  createdAt: number;
  /** Unified multi-host metadata: which computer owns this project. */
  hostId?: string;
  hostName?: string;
};
/** A job: a prompt that started its own chat, in a git worktree of its own or in the checkout. */
export type Job = {
  prompt?: string;
  where: "worktree" | "checkout";
  state: "open" | "brought-in" | "removed";
  createdAt: number;
  branch?: string;
  base?: string;
  baseSha?: string;
  setup?: "waiting" | "running" | "done" | "failed" | "skipped" | "none";
  setupError?: string;
  mergedSha?: string;
  carryFailed?: true;
};
export type JobStart = { botIds: string[]; prompt: string; where?: "worktree" | "checkout"; folder?: string; mode?: ChatMode; carry?: boolean };
export type JobSetup =
  | { repo: false; folder?: string }
  | { repo: true; folder: string; root: string; base: string | null; sha: string | null; short: string | null; changed: number; setup: string[]; branch: string; file: boolean; hash: string; error?: string; approved: boolean };
export type JobStatus = {
  where: "worktree" | "checkout";
  state: Job["state"];
  working: boolean;
  canBringIn: boolean;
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
export type ProjectInput = { name?: string; description?: string; color?: ProjectColor | null; folder?: string };
export type BotAccessGrant = { all: boolean; projects: string[] };
/** How freely a coding chat's bot acts: ask before risky steps, plan first without changing code, or run without asking. */
export type ChatMode = "default" | "plan" | "yolo";
export type ChangedFile = { path: string; from?: string; kind: "modified" | "added" | "deleted" | "renamed" | "untracked"; staged: boolean; added: number; removed: number };
export type ProjectChanges =
  | { repo: false; files: [] }
  | { repo: true; root: string; branch: string; upstream: string; ahead: number; behind: number; files: ChangedFile[]; added: number; removed: number };

/** An HTML app a bot showed in a turn, as its card in the chat. */
export type AppCard = { id: string; title: string; description: string; sendsAnswers: boolean };
/** A Claude artifact published or updated in a turn, as its link card in the chat. */
export type ClaudeArtifactCard = { id: string; title: string; url: string; size?: number; action?: "publish" | "update"; time: number; private?: boolean };
/** Availability, model, and standing per-bot grants for Claude artifacts. */
export type ClaudeArtifactsStatus = {
  available: boolean;
  installed: boolean;
  signedIn: boolean;
  subscription: boolean;
  version?: string;
  account?: string;
  plan?: string;
  reason?: string;
  model: "haiku" | "sonnet" | "opus";
  models: ("haiku" | "sonnet" | "opus")[];
  grants: { botId: string; botName: string; grantedAt: number }[];
};
/**
 * A bot asked the person to connect a Composio app (desktop/connects.mjs). The card holds only the
 * app and where it stands; the page to sign in on is given to the owner who presses Connect.
 * needed: not connected yet. waiting: a sign-in page is open. sign_in: Botkins isn't signed in to
 * Composio. unavailable: the chat's bot can no longer use Composio.
 */
export type ConnectStatus = "needed" | "waiting" | "connected" | "failed" | "expired" | "sign_in" | "unavailable" | ConnectClosed;
/** The person pressed Not now, or the bot took its card back. Another computer sends it in `closed`, with a `status` that older apps can draw (shared/connectCard.ts). */
export type ConnectClosed = "dismissed" | "withdrawn";
export type ConnectCard = { id: string; toolkit: string; name: string; logo?: string; status: ConnectStatus; closed?: ConnectClosed; note?: string; updatedAt: number; resumed?: boolean };
export type ConnectCardState = { card: string; app: string; status: ConnectStatus; closed?: ConnectClosed; note?: string };

/** The card of a tool with an MCP App view (desktop/mcp-apps.mjs): what anyone in the chat may see. The view's data stays on the computer. */
export type McpAppCard = {
  id: string; server: string; tool: string; title: string; summary: string; at: number;
  /** A lookup the bot made for itself: one line that opens the app, not a card. Older computers never say. */
  quiet?: boolean;
};
/** A tool's result as MCP gives it: what the model read is `content`; the view also gets the rest. */
export type McpToolResult = CallToolResult;
/** What a view is shown with: the tool, its input and its result as they were, and the origins it may reach. */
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
  /** Chat where a bot created this task via task_create, for linking back. */
  createdChatId?: string;
  review?: TaskReviewMode;
  orchestratorBotId?: string;
  reviewerBotId?: string;
  orchestrationChatId?: string;
  reviewChatId?: string;
  projectId?: string;
  parentId?: string;
  dependsOn?: string[];
  attachments?: Attachment[];
  createdAt: number;
  updatedAt: number;
  chatId?: string;
  runId?: string;
  stoppedAt?: number;
  result?: string;
  hostId?: string;
  hostName?: string;
  problem?: string;
  pendingNote?: { text: string; by: string; byName?: string; from: TaskStatus | "archived"; at: number };
  history?: TaskHistoryEntry[];
  /** Its task pipeline ("task-pipelines-v1"): a pipeline's id, or on an Epic the pipeline its new child tasks follow. */
  pipelineId?: string;
  /** The pipeline stage it is in, every stage it entered, and what an open gate waits on. */
  stageId?: string;
  stageHistory?: StageHistoryEntry[];
  gate?: TaskGate;
  /** The worktree thread a pipeline's Build stage made for it, and that thread's branch. */
  threadChatId?: string;
  branch?: string;
  mergeCommit?: string;
  mergedSha?: string;
  /** The pull request Ship opened or reused for its branch (a GitHub link). */
  prUrl?: string;
  verifier?: TaskActor;
  /** Per-task override for autonomous Ship branch-rule bypass (`undefined` inherits the project's setting). */
  shipBypassRules?: boolean;
  /** Live updates, corrections, field diffs, gate events, and send-back notes on this task. */
  updates?: TaskUpdate[];
  /** Persisted cursor of the last update already delivered into a turn or stage prompt. */
  seenUpdateId?: string;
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
  attachments?: Attachment[];
  pipelineId?: string | null;
  verifier?: TaskActor | null;
  /** Per-task override for Ship branch-rule bypass: `true` bypasses, `false` requires rules, `null` inherits the project setting. */
  shipBypassRules?: boolean | null;
};

export type LinkPreview = { url: string; title: string; description: string; site: string; image?: string };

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
  look?: BotLook;
  source: "saved" | "imported";
  /** The file an imported template came from. */
  from?: string;
  createdAt: number;
};

// Voice (capability "voice-v1"), as in the Botkins link (desktop/link/VOICE.md). Keys stay in the main process.
export type SttProvider = "device" | "openai" | "azure" | "elevenlabs" | "custom" | "local";
export type TtsProvider = "device" | "openai" | "azure" | "elevenlabs" | "gemini" | "custom" | "local";
export type LiveProvider = "codex" | "openai" | "azure" | "gemini" | "elevenlabs";
export type WorkingLevel = "off" | "subtle" | "normal";
export type VoiceKeyProvider = "openai" | "azure" | "elevenlabs" | "gemini" | "custom";
/**
 * A voice of a bot's own ("bot-voice-v1"), saved with the bot. Every field is optional: one that is
 * absent means the same as the shared VoiceSettings. No key is ever in it. `speed` is 0.5 to 2.
 */
export type BotVoice = {
  tts?: { provider?: TtsProvider; model?: string; voice?: string; speed?: number };
  live?: { provider?: LiveProvider; model?: string; voice?: string };
  /** The working sound in voice mode ("voice-working-sound-v1"), over the shared level. */
  working?: WorkingLevel;
};
export type LocalVoiceModel = {
  id: string;
  name: string;
  kind: "stt" | "tts";
  installed: boolean;
  sizeMB?: number;
  voices?: { id: string; name: string; language?: string }[];
  /** From the app's local models (desktop/desktop/speech/): what Settings › Voice › Local models shows. */
  detail?: string;
  license?: string;
  licenseUrl?: string;
  attribution?: string;
  languages?: string[];
  sizeBytes?: number;
  /** This computer can run it (the engine is bundled for this OS and CPU). */
  supported?: boolean;
  preview?: boolean;
  /** A download that is running, or failed. */
  job?: { id: string; state: "downloading" | "failed" | "done" | "canceled"; received: number; total: number; error?: string };
};
export type VoiceSettings = {
  /** "device" is the computer's own speech, and the default. */
  stt: { provider: SttProvider; model?: string; language?: string };
  /** `auto` reads replies aloud (a phone's choice; this window uses Preferences.readAloud). `speed` runs from 0.5 to 2. */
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
/** The settings as this window gets them: whether they can be changed here, and what this computer does itself. */
export type DeskVoiceSettings = VoiceSettings & { ready: boolean; problem?: string; device: { stt: boolean; tts: true } };
export type VoicePatch = {
  stt?: Partial<VoiceSettings["stt"]>;
  tts?: Partial<VoiceSettings["tts"]>;
  live?: Partial<VoiceSettings["live"]>;
  working?: { level?: WorkingLevel | null };
  providers?: { openai?: { baseUrl?: string }; azure?: Partial<Omit<VoiceSettings["providers"]["azure"], "hasKey">>; elevenlabs?: { agentId?: string }; custom?: { baseUrl?: string } };
};
export type VoiceOptions = { models: { id: string; name: string }[]; voices: { id: string; name: string; language?: string; preview?: string }[] };
/** A tool the live voice may call. The page sends the call to liveVoiceTool and the answer back to the provider. */
export type LiveTool = { name: string; description: string; parameters: Record<string, unknown> };
/**
 * A live voice session. "webrtc": the answer to the page's offer. The others are a socket to open
 * with a short-lived token in its address or beside it, and the first message to send on it.
 */
export type LiveSession =
  | { id: string; kind: "webrtc"; sdp: string }
  | { id: string; kind: "openai-ws"; url: string; token: string; expiresAt: number; session: Record<string, unknown> }
  | { id: string; kind: "gemini-ws"; url: string; expiresAt: number; setup: Record<string, unknown>; input: { sampleRate: number }; output: { sampleRate: number } }
  | { id: string; kind: "elevenlabs-ws"; url: string; init: Record<string, unknown>; input: { sampleRate: number }; output: { sampleRate: number } };
export type DeskLiveSession = LiveSession & { tools: LiveTool[] };
export type LiveVoiceEvent = { sessionId: string } & (
  | { type: "transcript"; role: "user" | "assistant"; text: string; final: boolean }
  | { type: "ended"; reason?: string }
  /** Another of the app's windows began a call: the one here ends. */
  | { type: "taken" }
  /** Words to put into the session for the voice to say: a result, or what the bot needs. `runId`: the turn whose written reply they are. */
  | { type: "say"; text: string; runId?: string }
);

/** A pattern of friction a bot noted and has not reviewed yet (desktop/hill-climber.mjs). */
export type LearningPattern = { key: string; kind: "correction" | "preference" | "tool_failure" | "error"; count: number; chats: string[]; first: string; last: string; samples: string[]; rule?: boolean; costly?: boolean };
/** A change a bot made to improve, with its verdict: keep, revert or wait while it is watched; kept or reverted once decided. */
export type LearningChange = { id: string; at: string; target: string; change: string; undo?: string; scope: "own" | "shared"; verdict: "keep" | "revert" | "wait" | "kept" | "reverted"; reason?: string; note?: string };
/** One registered upkeep pass and its status for a bot (desktop/upkeep.mjs). */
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
/** A content-free repair thread record (desktop/hill-climber.mjs, §7.6). */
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
export type { HistoryEntry as LearningHistoryEntry, KeptProposal } from "./shared/learningConsent";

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
export type PickedMemoryImportZip = {
  path?: string;
  uploadId?: string;
  name: string;
  size: number;
  hostId?: string;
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
  | { mode: "zip"; path?: string; uploadId?: string; provider?: "auto" | "chatgpt" | "claude" | "gemini"; hostId?: string; operationId?: string; background?: boolean }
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
