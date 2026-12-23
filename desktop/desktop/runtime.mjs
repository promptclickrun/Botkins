import { teamPeople } from "./link/team.mjs";
import { phoneAssist } from "./phone-assist.mjs";
import { GOAL_COMMAND } from "./chat-goals.mjs";
import { installBots } from "./link/install-bots.mjs";
import { ownerHandlers } from "./link/team-events.mjs";
import { reconcileTeamWork } from "./team-revocation.mjs";
// The workspace as one running thing: the model providers, the workspace itself, the calls the
// app's window and a paired phone make (`handlers`), and the phone link. Nothing here knows what
// program it runs in. Whatever needs a window, a dialog, the keychain or the screen is asked of
// `host` (desktop/host/index.mjs): Electron's in the desktop app (desktop/main.mjs builds it), a
// headless one in the terminal host (`botkins serve`). A host without something says so with
// `unavailable`, and the call fails with that sentence instead of a crash.
import { DEFAULT_HARNESS_ENGINE, validateSelection } from "./preferences.mjs";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { describe as describeDisk, disk } from "./disk-health.mjs";
import { basename, extname, join } from "node:path";
import { MAX_ZIP_BYTES as MAX_MEMORY_IMPORT_ZIP_BYTES, MEMORY_IMPORT_CAPABILITY } from "./memory-import.mjs";
import { Providers } from "./providers/index.mjs";
import { providerCliSetup } from "./providers/cli-resolver.mjs";
import { CopilotProvider } from "./providers/copilot/index.mjs";
import { CodexProvider } from "./providers/codex/index.mjs";
import { ClaudeProvider } from "./providers/claude/index.mjs";
import { OpenCodeProvider } from "./providers/opencode/index.mjs";
import { AcpProvider } from "./providers/acp/index.mjs";
import { PiProvider } from "./providers/pi/index.mjs";
import { BotkinsHarnessProvider } from "./providers/botkins/index.mjs";
import { BotkinsEngine } from "./providers/botkins/default/index.mjs";
import { keyedProviders } from "./providers/keyed/index.mjs";
import { ACP_AGENTS } from "./providers/acp/agents.mjs";
import { ToolBridge } from "./providers/toolbridge.mjs";
import { tickChatSchedules } from "./schedules.mjs";
import { Notifier } from "./notify.mjs";
import { chatUsage, jobUsage, usageCsv, usageFilters, usageReport, usageTurns } from "./usage.mjs";
import { priceInfo, pricer } from "./pricing/index.mjs";
import { USAGE_EXPORT, USAGE_RANGE, usageExportFile } from "./usage-export.mjs";
import { friendlyName as modelFriendlyName } from "./modelnames.mjs";
/** The harness a usage call is narrowed to, from its options: undefined for every harness. */
const usageHarness = (options) => (options && typeof options === "object" && typeof options.harness === "string" ? options.harness : undefined);
/** The custom range a usage call asks for ({ from, to }), or undefined for the days. */
const usageRange = (options) => (options && typeof options === "object" && options.range && typeof options.range === "object" ? options.range : undefined);
/** What a usage call is narrowed to and grouped by ("usage-cost-v2"): { harness?, botId?, chatId?, billing?, group? }. An older caller sends only a harness. */
const usageOptions = (options) => {
  const o = options && typeof options === "object" ? options : {};
  return { ...usageFilters({ harness: usageHarness(o), botId: o.botId, chatId: o.chatId, billing: o.billing }), ...(typeof o.group === "string" && { group: o.group }) };
};
/** The cost reports' capability: the report's groups, filters, top chats and tips, the turns, one chat, and the prices. */
export const USAGE_COST = "usage-cost-v2";
import { CHATGPT_BANKED_RESETS, PROVIDER_USAGE, ProviderUsage } from "./providerusage.mjs";
export { CHATGPT_BANKED_RESETS };
import { ARTIFACTS, SIDE_PANE } from "./sidepane.mjs";
import { cloneProjectRepository } from "./project-clone.mjs";
import { PROJECT_ARTIFACTS, PROJECT_CHAT, PROJECT_ARTIFACT_CALLS } from "./projects.mjs";
import { TASK_INTERJECT_CAPABILITY, TASK_ROLES_CAPABILITY } from "./tasks.mjs";
import { COORDINATOR_CALLS, PROJECT_COORDINATOR } from "./coordinator.mjs";
import { DECISION_ROUTING } from "./decisions.mjs";
/** The calls a paired device needs before decision-model routing means anything to it ("decision-routing-v1"). */
export const DECISION_CALLS = ["decisionModels", "testProjectRouting"];
import { PIPELINE_CALLS, TASK_PIPELINES_CAPABILITY } from "./pipelines.mjs";
import { TASK_FACTORY_CAPABILITY } from "./link/task-factory.mjs";
import { JOB_CALLS, PROJECT_JOBS } from "./jobs.mjs";
import { AGENT_SENDER_CAPABILITY, checkedAgentFrom, projectPromptOptions, CHANNEL_METHODS, CONTINUITY_MEMORY_METHODS, EXTERNAL_AGENT_METHODS, GOAL_METHODS, MCP_APP_METHODS, MEMORY_IMPORT_METHODS, OWNER_REMOTE_METHODS, PAYMENT_METHODS, PERMISSIONS_METHODS, PEOPLE_GRAPH_METHODS, PERSONALITY_METHODS, PI_PACKAGE_METHODS, PROJECT_NOTEBOOK, NOTEBOOK_METHODS, CHANNEL_WORK, CHANNEL_WORK_METHODS, RECIPE_DRAFT_METHODS, RECIPE_MARKET_METHODS, REMOTE_METHODS, SHOP_WALLET_METHODS, SIMULATOR_METHODS, UPKEEP_METHODS, WALLET_PROFILE_METHODS, WORKFLOW_METHODS } from "./link/methods.mjs";
import { walletProfile, walletSaveProfile } from "./wallet-profile.mjs";
import { sanitizeSpendRequestForModel } from "./link-wallet.mjs";
import { chunk, fileDetails, openChatPath, publicFile, thumbnail } from "./artifact-files.mjs";
import { REMOTE_HOSTS } from "./remotehosts.mjs";
import { FILES, fileAnswer, usageFile, wikiExportName, wikiFile } from "./phonefiles.mjs";
import { CHAT_EXPORT, exportChatFor } from "./chat-transcripts.mjs";
import { FOLDERS, Folders } from "./folders.mjs";
import { chatPlaces, WorkspaceFiles, WORKSPACE_FILE_METHODS, WORKSPACE_FILES } from "./workspace-files.mjs";
import { deviceCall } from "./device-call.mjs";
import { PLUGINS, PLUGIN_STARTS, pluginHandlers } from "./plugins.mjs";
import { HOOK_METHODS, HOOKS_CAPABILITY, hookHandlers } from "./hooks.mjs";
import { templateForReader } from "./link/template-bundle.mjs";
import { AGENT_TEMPLATES, MARKET_REFRESH } from "./plugin-catalog.mjs";
import { uploadReferences } from "./upload-references.mjs";
import { COMPOSIO_APPS, composioHandlers } from "./composio.mjs";
import { MCP_APPS, mcpAppHandlers } from "./mcp-apps.mjs";
import { CLAUDE_ARTIFACTS_CAPABILITY, CLAUDE_ARTIFACT_METHODS } from "./claude-artifacts.mjs";
import { IMAGE_GEN_CAPABILITY, IMAGE_METHODS } from "./images/index.mjs";
import { performSecureUse } from "./secure-input.mjs";
import { CredentialGrants } from "./credential-grants.mjs";
import { RecipientGrants } from "./recipient-grants.mjs";
import { PERMISSIONS_CAPABILITY } from "./tool-policy.mjs";
import { releasePage, scheduleUpdateChecks } from "./updates.mjs";
import { previewBackupPath, saveBeforePreview } from "./preview-backup.mjs";
import { Compute, key as computeKey } from "./compute/host.mjs";
import { gateway } from "./compute/system.mjs";
import { TELEMETRY_CAPABILITY, Telemetry } from "./telemetry.mjs";
import { COMPACTION_MODELS, Workspace } from "./workspace.mjs";
import { fetchHeadlines } from "./feed-headlines.mjs";
import { NativeBrowserEngine } from "./browser/native-engine.mjs";
import { BrowserRouter } from "./browser/router.mjs";
import { guardWorkingTools, WorkingTab } from "./browser/working-tab.mjs";
import { liveContextFor } from "./live-context.mjs";
import { externalPermission, PROJECT_SENDER } from "./terminal/identity.mjs";
import { PHONE_PATIENCE_MS, SignIns } from "./terminal/signin.mjs";
import {
  buildConversionPlan,
  inspectLocalWorkspace,
  listConversionTargets,
  runConversion,
  summarizeJob,
  undoConversion,
} from "./node-convert.mjs";
import { remoteNodeControl, remoteNodeStatus } from "./remote-teamwork.mjs";
import { validateAttachments } from "./canvas.mjs";
import { savePastedFile } from "./pasted-files.mjs";
import { wikiPath } from "./wiki.mjs";
import { pickedSkill, uploadSkill } from "./link/skill-import.mjs";
import { skillsCatalog } from "./skills-catalog.mjs";
import { MARKETPLACE_V2, MARKET_V2_METHODS, MarketV2 } from "./catalog-v2.mjs";
import { CURRENT_A2UI_CATALOG_VERSION } from "./link/recipe-market.mjs";
import { RecipeMarketHost } from "./recipe-market-host.mjs";
import { findChatSurface } from "./a2ui-host.mjs";
import { confirmRecipeWorkflow } from "./recipe-workflow.mjs";
import { BACKGROUND_SYNC_CAPABILITY } from "./background-sync.mjs";
import { PROACTIVE_TRACES_CAPABILITY } from "./proactive-traces.mjs";
import { APP_ACCOUNTS_CAPABILITY, MCP_CATALOG_CAPABILITY, MCP_CATALOG_METHODS, mcpCatalog } from "./mcp-catalog.mjs";
import { APP_ACCOUNT_METHODS } from "./link/methods.mjs";
import { zip } from "./zip.mjs";
import { LinkPreviews } from "./linkpreview.mjs";
// Phone access: the Botkins link, copied unchanged from the Botkins repo (desktop/link/README.md).
import { electronNodeExecutable } from "./electron-node.mjs";
import { LinkHost, PROTOCOL, qrPath } from "./link/index.mjs";
import { DEFAULT_RELAY_URL } from "./link/relay.mjs";
import { env } from "./home.mjs";
import { phonePage } from "./phonepage.mjs";
import { downloadedFaces } from "./downloaded-faces.mjs";
import { avatarStudio } from "./avatar-studio.mjs";
import { AVATAR_METHODS } from "./link/methods.mjs";
import { AVATAR_MODEL_CAP, CHAT_DISPLAY_SWITCHES_CAP, COMPUTER_USE_MODEL_CAP, SYNC_SETTINGS_CAP, WORK_IN_CHAT_CAP } from "./link/settings-sync.mjs";
import { botkinRenderer } from "./link/botkin-svg.mjs";
import { headCapabilities, LOOKS_CAPABILITY } from "./looks.mjs";
import { SCRIPT_COMMANDS_CAPABILITY } from "./script-commands.mjs";
import { SUBAGENT_MODELS } from "./subagents.mjs";
import { MODEL_FAILOVER } from "./providers/failover.mjs";
import { ROUTINE_RUNS, routineRunDetail, routineRuns } from "./link/routine-runs.mjs";
import { CHANNEL_NOTIFY, ROUTINE_DELIVERY, ROUTINE_LIGHT_CONTEXT, ROUTINE_MODELS, ROUTINE_NOTIFY_TARGETS, ROUTINE_OWNER, ROUTINE_SCRIPTS, ROUTINE_SELF_DESTRUCT, ROUTINE_SILENT } from "./routines.mjs";
import { PROACTIVE, PROACTIVE_LEARNING, PROACTIVE_TEAM } from "./proactive.mjs";
import { PROACTIVE_HOURS } from "./link/proactive-rules.mjs";
import { SELF_IMPROVEMENT } from "./hill-climber.mjs";
import { FOLLOWING_METHODS, followingEnabled } from "./improvement/following.mjs";
import { IMPROVEMENT } from "./improvement/contract.mjs";
import { LEARNING_POLICY_CAP, learningPolicyEnabled } from "./learning-policy.mjs";
import { UPKEEP_CAPABILITY } from "./upkeep.mjs";
import { BOT_PROFILE_FILES, botProfileView, setBotProfileFile } from "./bot-profile-files.mjs";
import { personalities, setPersonality } from "./personalities.mjs";
import { BOT_VOICE_CONTEXT } from "./voice-context.mjs";
import { GUEST_METHODS, GUESTS } from "./link/guests.mjs";
import { SPACES } from "./spaces.mjs";
import { HeldCut, teamFromCut } from "./headless/team-cut.mjs";
import { LoginLookups } from "./headless/login-lookups.mjs";
import { spaceEventQueue } from "./headless/space-events.mjs";
import { BOARD_MENTIONS } from "./mentions.mjs";
import { computerName, nearby } from "./nearby.mjs";
// Voice in the app's window (Settings › Voice, dictation, reading aloud, Live Voice): desktop/voicedesk.mjs.
import { VoiceDesk } from "./voicedesk.mjs";
import { CodexVoice } from "./codexvoice.mjs";
// Settings › Credentials: the link's saved credentials and password managers, for the app's window.
import { SavedCredentials, trialToolDirs } from "./savedcredentials.mjs";
import { forgetChatPeople, teamHandlers } from "./team-ipc.mjs";
import { externalAgentHandlers } from "./external-agents-ipc.mjs";
import { chatSectionHandlers, withOwnerChatSections } from "./chat-sections-ipc.mjs";
import { phoneSignIns } from "./phone-signin.mjs";
import { LocalSpeech } from "./speech/local-speech.mjs";
import { perfHealth, startPerfMonitor } from "./perf-monitor.mjs";
import { describeWorkspace, startStallWatch, tracked } from "./stall-watch.mjs";
import { AUTO_PRUNE_DELAY_MS, whenIdle } from "./workspace-prune.mjs";
import { DOCK_CAPABILITY, DOCK_PLATFORMS } from "./dock.mjs";
import { createSentinel } from "./sentinel.mjs";
import { MODEL_ROUTER, ROUTER_CALLS } from "./router.mjs";

/**
 * How a trial run's Copilot runtime signs in to GitHub without the keychain: with the token in
 * BOTKINS_COPILOT_TOKEN, else the one the GitHub CLI hands out (`gh auth token`, which reads only
 * the GitHub CLI's own entry, as the GitHub CLI), else not at all. With BOTKINS_SIGNED_OUT=1, not
 * at all.
 */
export function trialGitHub() {
  // BOTKINS_SIGNED_OUT=1: not at all, whatever this computer is signed in to. The window's smokes
  // run so (test/run-smokes.mjs): they never use a person's own token, and they give the same
  // result on a computer that is signed in and on one that is not.
  if (env("SIGNED_OUT") === "1") return { useLoggedInUser: false };
  let token = env("COPILOT_TOKEN");
  if (!token) {
    for (const gh of ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"]) {
      try {
        token = execFileSync(gh, ["auth", "token"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
        if (token) break;
      } catch {
        // Not installed there, or not signed in.
      }
    }
  }
  return token ? { token } : { useLoggedInUser: false };
}
/** The host a request goes to, or "" for an address that isn't one. */
const hostOf = (url) => {
  try {
    return new URL(String(url?.url ?? url)).hostname;
  } catch {
    return "";
  }
};
// What this app supports that a phone has to ask about by name (the link adds them to its own):
// model details in the catalog, a Botkin's eyes and own colors, where a routine's result goes and
// whether it notifies, and a Today item carried by a message.
/** How long a restart for an update waits after the call that asked for it was answered. */
const REPLY_MS = 1500;
/** A paired phone can read how up to date this computer is, look for a release and start its install. */
export const APP_UPDATE = "app-update-v1";
/** A model provider signed in, and its tool installed, from a phone, with no browser here (desktop/terminal/signin.mjs). */
export const PROVIDER_SIGNIN = "provider-signin-v1";
/** OpenRouter, Azure Foundry and an OpenAI endpoint: a key and settings per provider (`providerConfigure`, desktop/providers/keyed). */
export const KEYED_PROVIDERS = "keyed-providers-v1";
/** A bot may have a voice of its own (`bot.voice`): reading aloud and live voice, over Settings › Voice. */
export const BOT_VOICE = "bot-voice-v1";
/** The working sound in voice mode: a shared level in Settings › Voice and a bot's own in `bot.voice.working` (link/VOICE.md). */
export const WORKING_SOUND = "voice-working-sound-v1";
const CHAT_TITLE_REGENERATION = "chat-title-regeneration-v1";
/** Updates kept out of the conversation, with how far they were seen (`chat.updatesSeenAt`). */
const CHAT_UPDATES = "chat-updates-v1";
const MARK_CHATS_READ = "mark-chats-read-v1";
/** One helper or background command of a turn can be stopped alone (`stopHelper`); each item says so with `stoppable`. */
const STOP_HELPER = "stop-helper-v1";
/** The workspace's list of subagents and teammate workers (`childWork` in the parts), with `childWorkDetail` to open one and `stopHelper` to stop one. */
export const CHILD_WORK = "child-work-v1";
/** A person can write to a subagent (`messageWorker`): it steers one that works and continues one that finished. A worker that takes messages says so with `messageable`. */
export const WORKER_MESSAGE = "worker-message-v1";
/** Event-based Workflows in the Routines area (`workflows-v1`). */
export const WORKFLOWS = "workflows-v1";
/** External messaging Channel Hooks (`channels-v1`). */
export const CHANNELS = "channels-v1";
/** A2UI v1.0 interactive surfaces, Botkins Catalog, and bidirectional function RPC (`a2ui-v1`). */
export const A2UI_CAPABILITY = "a2ui-v1";
/** Signed Marketplace A2UI recipes discovery, isolated preview, and atomic host install (`a2ui-recipes-market-v1`). */
export const RECIPE_MARKET_CAPABILITY = "a2ui-recipes-market-v1";
/** Standalone hooks from a Marketplace: listed in `market.catalog`, reviewed and installed (desktop/catalog-v2.mjs). */
export const HOOKS_MARKET_CAPABILITY = "hooks-market-v1";
export const RECIPE_DRAFT_CAPABILITY = "a2ui-recipe-drafts-v1";
export const RECIPE_WORKFLOW_CAPABILITY = "a2ui-recipe-workflows-v1";
/** Advertised Botkins A2UI catalog revision (`a2ui-catalog-v1`, `a2ui-catalog-v2`, ...). */
export const A2UI_CATALOG_CAPABILITY = `a2ui-catalog-v${CURRENT_A2UI_CATALOG_VERSION}`;
/** Workspace storage stats and run pruning (`workspace-prune-v1`). */
export const WORKSPACE_PRUNE = "workspace-prune-v1";
/** Per-bot tool policy (Always / On demand / Off) and catalog inspection (`tool-policy-v1`). */
export const TOOL_POLICY = "tool-policy-v1";
/** Link Agent Wallet connect, spend requests, and payment audit (`payments-v1`). */
export const PAYMENTS = "payments-v1";
export const WALLET_PROFILE_CAPABILITY = "wallet-profile-v1";
// The profile is not a tool credential. The terminal can list and remove those by ID.
const WALLET_PROFILE_ENTRY = "wallet-profile";
const walletManaged = id => id === WALLET_PROFILE_ENTRY || id === 'shop-wallet-session' || String(id).startsWith('shop-receipt-');
/** Native shop checkout permissions and orders (`shop-wallet-v1`, desktop/src/shared/shopWallet.ts). */
export const SHOP_WALLET_CAPABILITY = "shop-wallet-v1";
/** Live iOS Simulator & Android Emulator host/node viewer and control (`simulators-v1`). */
export const SIMULATORS_CAPABILITY = "simulators-v1";
/** The node host and the tool vault's reset from an owner's own phone or computer (link/methods.mjs OWNER_REMOTE_METHODS). */
export const NODE_REMOTE = "node-remote-v1";
/** Per-person steerable Feed Brief, card provenance, deadline ranking and idea auto-retire ("feed-brief-v1"). */
export const FEED_BRIEF = "feed-brief-v1";
/** Goal workspaces, subgoals, progress logs, Goal Briefing Letters and owner-only inferred goal leads ("goal-workspaces-v1"). */
export const GOAL_WORKSPACES = "goal-workspaces-v1";
/** Tiered personal continuity memory, search, explain, history, erase and bundle v2 ("continuity-v1"). */
export const CONTINUITY_CAPABILITY = "continuity-v1";
/** Per-panel SQLite, versioned builds, rollback, and static snapshot export ("panel-sqlite-v1"). */
export const PANEL_SQLITE = "panel-sqlite-v1";
/** Owner home/work time zones (`settings.timezones`) and per-message client time zone (`message.tz`). */
export const TIMEZONES_CAPABILITY = "timezones-v1";
/** Manual model catalog refresh across configured providers ("models-refresh-v1"). */
export const MODELS_REFRESH = "models-refresh-v1";
/** Provider CLI version check and wait-for-idle update install ("provider-cli-update-v1"). */
export const PROVIDER_CLI_UPDATE = "provider-cli-update-v1";
export const PROVIDER_CLI_SETUP = "provider-cli-setup-v1";
/** Owner relationships graph (people/ and groups/) and domain profiles ("people-graph-v1"). */
export const PEOPLE_GRAPH_CAPABILITY = "people-graph-v1";
export const CAPABILITIES = ["main-chat-v1", "message-reactions-v1", "client-message-id-v1", "voice-turns-v1", "voice-history-v1", "quiet-replies-v1", "models-v2", MODELS_REFRESH, PROVIDER_CLI_UPDATE, "fast-mode-v1", LOOKS_CAPABILITY, ...headCapabilities, SYNC_SETTINGS_CAP, WORK_IN_CHAT_CAP, CHAT_DISPLAY_SWITCHES_CAP, BOT_VOICE, WORKING_SOUND, ROUTINE_DELIVERY, "routine-no-output-v1", ROUTINE_OWNER, ROUTINE_SCRIPTS, ROUTINE_MODELS, ROUTINE_SILENT, ROUTINE_NOTIFY_TARGETS, ROUTINE_SELF_DESTRUCT, ROUTINE_LIGHT_CONTEXT, ROUTINE_RUNS, SUBAGENT_MODELS, MODEL_FAILOVER, COMPACTION_MODELS, WORKFLOWS, CHANNELS, CHANNEL_NOTIFY, A2UI_CAPABILITY, A2UI_CATALOG_CAPABILITY, RECIPE_MARKET_CAPABILITY, WORKSPACE_PRUNE, TOOL_POLICY, PERMISSIONS_CAPABILITY, PAYMENTS, SIMULATORS_CAPABILITY, NODE_REMOTE, FEED_BRIEF, GOAL_WORKSPACES, PANEL_SQLITE, PROACTIVE, PROACTIVE_LEARNING, PROACTIVE_TEAM, PROACTIVE_TRACES_CAPABILITY, BACKGROUND_SYNC_CAPABILITY, SELF_IMPROVEMENT, UPKEEP_CAPABILITY, CONTINUITY_CAPABILITY, MEMORY_IMPORT_CAPABILITY, TIMEZONES_CAPABILITY, PEOPLE_GRAPH_CAPABILITY, BOT_PROFILE_FILES, BOT_VOICE_CONTEXT, BOARD_MENTIONS, PROVIDER_USAGE, CHATGPT_BANKED_RESETS, SIDE_PANE, REMOTE_HOSTS, FILES, FOLDERS, ARTIFACTS, PROJECT_ARTIFACTS, PROJECT_CHAT, PROJECT_COORDINATOR, DECISION_ROUTING, MODEL_ROUTER, TASK_ROLES_CAPABILITY, TASK_INTERJECT_CAPABILITY, TASK_PIPELINES_CAPABILITY, TASK_FACTORY_CAPABILITY, "project-folders-v1", WORKSPACE_FILES, "project-mode-v1", "project-clone-v1", PROJECT_JOBS, "secure-input-v1", "native-browser-v1", "turn-timeline-v1", PLUGINS, PLUGIN_STARTS, HOOKS_CAPABILITY, HOOKS_MARKET_CAPABILITY, PROVIDER_SIGNIN, SPACES, AGENT_TEMPLATES, "agent-template-bundles-v1", COMPOSIO_APPS, MARKET_REFRESH, MCP_APPS, "pi-packages-v1", "pi-packages-remove-v1", "skill-upload-v1", MARKETPLACE_V2, SCRIPT_COMMANDS_CAPABILITY, MCP_CATALOG_CAPABILITY, APP_ACCOUNTS_CAPABILITY, CHAT_TITLE_REGENERATION, CHAT_UPDATES, CHAT_EXPORT, AGENT_SENDER_CAPABILITY, MARK_CHATS_READ, STOP_HELPER, CHILD_WORK, WORKER_MESSAGE, KEYED_PROVIDERS, CLAUDE_ARTIFACTS_CAPABILITY, IMAGE_GEN_CAPABILITY, USAGE_EXPORT, USAGE_COST, USAGE_RANGE];
CAPABILITIES.push("stop-submission-v1", PROACTIVE_HOURS, "personalities-v1", "generated-avatars-v1", AVATAR_MODEL_CAP, PROVIDER_CLI_SETUP);
export const INBOX_TODOS = "inbox-todos-v1";
export const HOME_WIDGETS = "home-widgets-v1";
const WIDGET_ICONS = "widget-icons-v1";
const WIDGET_LAYOUTS = "widget-layouts-v1";
export const EXTERNAL_AGENTS_CAPABILITY = "external-agents-v1";
const SIMULATOR_TOUCH = "simulator-touch-v1";
const TOPIC_CHANNEL = "topic-channel-v1";
const CHAT_GOAL = "chat-goal-v1";
const CHAT_PLAN = "chat-plan-v1";
const MARKDOWN_FILES = "markdown-files-v1";
/** A chat's Connect card can be dismissed, and its bot can take it back (desktop/connects.mjs). */
const CONNECT_DISMISS = "connect-dismiss-v1";
CAPABILITIES.push(CONNECT_DISMISS);
const ORCHESTRATION_RULES = 'orchestration-rules-v1';
CAPABILITIES.push(ORCHESTRATION_RULES);
CAPABILITIES.push(TOPIC_CHANNEL);
// Goals > Following up is told to devices only once it is in force (BOTKINS_ENABLE_FOLLOWING=1).
if (followingEnabled()) CAPABILITIES.push(IMPROVEMENT.capability);
// Told to devices only once the learning policy is in force (BOTKINS_ENABLE_LEARNING_POLICY=1).
if (learningPolicyEnabled()) CAPABILITIES.push(LEARNING_POLICY_CAP);
// A project's notebook: its working notes in one view, and the owner's own note and resolve (desktop/notes.mjs).
CAPABILITIES.push(PROJECT_NOTEBOOK, CHANNEL_WORK);
// People without Botkins in one channel, by a link (desktop/guests.mjs).
CAPABILITIES.push(GUESTS);
CAPABILITIES.push(INBOX_TODOS, EXTERNAL_AGENTS_CAPABILITY, SIMULATOR_TOUCH, CHAT_GOAL, CHAT_PLAN, MARKDOWN_FILES, RECIPE_DRAFT_CAPABILITY, RECIPE_WORKFLOW_CAPABILITY, WALLET_PROFILE_CAPABILITY, SHOP_WALLET_CAPABILITY, HOME_WIDGETS, WIDGET_ICONS, WIDGET_LAYOUTS, "install-bots-v1", COMPUTER_USE_MODEL_CAP);
/**
 * What a paired device is told this app supports. A feature whose calls the link does not carry
 * (desktop/link/methods.mjs) is left out, so a device never asks for what it cannot reach.
 */
export const linkCapabilities = (methods = REMOTE_METHODS) =>
  carriedCapabilities(methods).filter(name =>
    (name !== PROVIDER_CLI_SETUP || methods.has("providerCliSetup")) &&
    (name !== ORCHESTRATION_RULES || ['models', 'previewOrchestration', 'setPreferences'].every(call => methods.has(call))) &&
    (name !== "generated-avatars-v1" || AVATAR_METHODS.every(call => methods.has(call))) &&
    (name !== AVATAR_MODEL_CAP || [...AVATAR_METHODS, "models", "setModel"].every(call => methods.has(call))) &&
    (name !== "personalities-v1" || [...PERSONALITY_METHODS, "botProfile", "setBotProfile"].every(call => methods.has(call))) &&
    (name !== TOPIC_CHANNEL || (methods.has("createTopicChannel") && methods.has("updateTopicChannel"))) &&
    (name !== CHAT_GOAL || methods.has("changeChatGoal")) &&
    (name !== CHAT_PLAN || (methods.has("send") && methods.has("chat.a2uiAction"))) &&
    (name !== MARKDOWN_FILES || (methods.has("artifacts.read") && methods.has("artifacts.saveMarkdown"))) &&
    (name !== "install-bots-v1" || ["saveSkill", "skills.upload", "addSkillFolderAt", "saveMcpServer", "importMcpServers", "mcpCatalog.add"].every(call => methods.has(call))) &&
    (name !== WALLET_PROFILE_CAPABILITY || WALLET_PROFILE_METHODS.every(call => methods.has(call))) &&
    (name !== SHOP_WALLET_CAPABILITY || SHOP_WALLET_METHODS.every(call => methods.has(call))) &&
    (name !== COMPUTER_USE_MODEL_CAP || (methods.has("models") && methods.has("setModel") && methods.has("setPreferences"))) &&
    (name !== PROACTIVE_HOURS || methods.has("setBotProactive")) &&
    (name !== RECIPE_DRAFT_CAPABILITY || RECIPE_DRAFT_METHODS.every(call => methods.has(call))) &&
    (name !== RECIPE_WORKFLOW_CAPABILITY || [...RECIPE_DRAFT_METHODS, "chat.a2uiAction", "chat.confirmRecipeWorkflow"].every(call => methods.has(call))) &&
    (name !== INBOX_TODOS || methods.has("inboxTodos")) &&
    (name !== CONNECT_DISMISS || methods.has("composio.cardDismiss")) &&
    (name !== IMPROVEMENT.capability || FOLLOWING_METHODS.every(call => methods.has(call))) &&
    (name !== LEARNING_POLICY_CAP || ["learningPolicy", "setLearningPolicy"].every(call => methods.has(call))) &&
    (name !== CHANNEL_WORK || CHANNEL_WORK_METHODS.every(call => methods.has(call))) &&
    (name !== GUESTS || GUEST_METHODS.every(call => methods.has(call))) &&
    (name !== PROJECT_NOTEBOOK || NOTEBOOK_METHODS.every(call => methods.has(call))) &&
    (![HOME_WIDGETS, WIDGET_ICONS, WIDGET_LAYOUTS].includes(name) || methods.has("chat.saveWidget")) &&
    (name !== EXTERNAL_AGENTS_CAPABILITY || EXTERNAL_AGENT_METHODS.every(call => methods.has(call))) &&
    (name !== SIMULATOR_TOUCH || SIMULATOR_METHODS.every(call => methods.has(call))));
const carriedCapabilities = methods =>
  CAPABILITIES.filter((name) => (name !== "agent-template-bundles-v1" || (methods.has("addBot") && methods.has("agents.template"))) && (name !== "message-reactions-v1" || methods.has("reactToMessage")) && (!["voice-history-v1", "voice-turns-v1"].includes(name) || methods.has("recordVoiceLine")) && (name !== "project-folders-v1" || (methods.has("editProjectFolder") && methods.has("setChatFolder") && methods.has("chatProjectFolder"))) && (name !== "project-clone-v1" || methods.has("cloneProjectRepository")) && (name !== WORKSPACE_FILES || WORKSPACE_FILE_METHODS.every((call) => methods.has(call))) && (name !== PROJECT_JOBS || JOB_CALLS.every((call) => methods.has(call))) && (name !== "project-mode-v1" || methods.has("updateProject")) && (name !== PROJECT_ARTIFACTS || PROJECT_ARTIFACT_CALLS.every((call) => methods.has(call))) && (name !== PROJECT_CHAT || methods.has("projectChat")) && (name !== PROJECT_COORDINATOR || COORDINATOR_CALLS.every((call) => methods.has(call))) && (name !== DECISION_ROUTING || DECISION_CALLS.every((call) => methods.has(call))) && (name !== MODEL_ROUTER || ROUTER_CALLS.every((call) => methods.has(call))) && (name !== TASK_ROLES_CAPABILITY || (methods.has("reviewTask") && methods.has("taskNotes"))) && (name !== TASK_INTERJECT_CAPABILITY || methods.has("interjectTask")) && (name !== TASK_PIPELINES_CAPABILITY || PIPELINE_CALLS.every((call) => methods.has(call))) && (name !== SPACES || SPACE_CALLS.every((call) => methods.has(call))) && (name !== MARKET_REFRESH || methods.has("plugins.refresh")) && (name !== "pi-packages-v1" || PI_PACKAGE_METHODS.every((call) => methods.has(call))) && (name !== "pi-packages-remove-v1" || methods.has("piPackages.remove")) && (name !== "skill-upload-v1" || methods.has("skills.upload")) && (name !== MARKETPLACE_V2 || MARKET_V2_METHODS.every((call) => methods.has(call))) && (name !== RECIPE_MARKET_CAPABILITY || RECIPE_MARKET_METHODS.every((call) => methods.has(call))) && (name !== HOOKS_CAPABILITY || HOOK_METHODS.every((call) => methods.has(call))) && (name !== HOOKS_MARKET_CAPABILITY || (methods.has("market.hookPreview") && methods.has("market.hookInstall"))) && (name !== SCRIPT_COMMANDS_CAPABILITY || ["skills.saveScript", "skills.readScript"].every((call) => methods.has(call))) && (name !== MCP_CATALOG_CAPABILITY || MCP_CATALOG_METHODS.every((call) => methods.has(call))) && (name !== APP_ACCOUNTS_CAPABILITY || APP_ACCOUNT_METHODS.every((call) => methods.has(call))) && (name !== MCP_APPS || MCP_APP_METHODS.every((call) => methods.has(call))) && (name !== CLAUDE_ARTIFACTS_CAPABILITY || CLAUDE_ARTIFACT_METHODS.every((call) => methods.has(call))) && (name !== IMAGE_GEN_CAPABILITY || IMAGE_METHODS.every((call) => methods.has(call))) && (name !== CHAT_TITLE_REGENERATION || methods.has("regenerateChatTitle")) && (name !== CHAT_EXPORT || methods.has("exportChatText")) && (name !== AGENT_SENDER_CAPABILITY || methods.has("send")) && (name !== USAGE_EXPORT || methods.has("exportUsageFile")) && (name !== USAGE_COST || ["usageTurns", "chatUsage", "usagePrices"].every((call) => methods.has(call))) && (name !== MARK_CHATS_READ || methods.has("markChatsRead")) && (name !== STOP_HELPER || methods.has("stopHelper")) && (name !== CHILD_WORK || (methods.has("stopHelper") && methods.has("childWorkDetail"))) && (name !== WORKER_MESSAGE || methods.has("messageWorker")) && (name !== ROUTINE_RUNS || (methods.has("routineRuns") && methods.has("routineRunDetail"))) && (name !== WORKFLOWS || WORKFLOW_METHODS.every((call) => methods.has(call))) && (name !== CHANNELS || CHANNEL_METHODS.every((call) => methods.has(call))) && (name !== WORKSPACE_PRUNE || (methods.has("workspaceStats") && methods.has("workspacePrune"))) && (name !== TOOL_POLICY || (methods.has("botTools") && methods.has("setBotToolPolicy"))) && (name !== PAYMENTS || PAYMENT_METHODS.every((call) => methods.has(call))) && (name !== SIMULATORS_CAPABILITY || SIMULATOR_METHODS.every((call) => methods.has(call))) && (name !== NODE_REMOTE || OWNER_REMOTE_METHODS.every((call) => methods.has(call))) && (name !== BACKGROUND_SYNC_CAPABILITY || methods.has("setBackgroundSync")) && (name !== PROACTIVE_TRACES_CAPABILITY || (methods.has("proactiveTraces") && methods.has("proactiveTrace"))) && (name !== BOT_VOICE_CONTEXT || (methods.has("botVoiceContext") && methods.has("rebuildBotVoiceContext"))) && (name !== FEED_BRIEF || (methods.has("feedBrief") && methods.has("setFeedBrief"))) && (name !== GOAL_WORKSPACES || GOAL_METHODS.every((call) => methods.has(call))) && (name !== UPKEEP_CAPABILITY || UPKEEP_METHODS.every((call) => methods.has(call))) && (name !== CONTINUITY_CAPABILITY || CONTINUITY_MEMORY_METHODS.every((call) => methods.has(call))) && (name !== PERMISSIONS_CAPABILITY || PERMISSIONS_METHODS.every((call) => methods.has(call))) && (name !== PANEL_SQLITE || PANEL_SQLITE_CALLS.every((call) => methods.has(call))) && (name !== TIMEZONES_CAPABILITY || (methods.has("setPreferences") && methods.has("send"))) && (name !== MEMORY_IMPORT_CAPABILITY || MEMORY_IMPORT_METHODS.every((call) => methods.has(call))) && (name !== PEOPLE_GRAPH_CAPABILITY || PEOPLE_GRAPH_METHODS.every((call) => methods.has(call))) && (name !== CHATGPT_BANKED_RESETS || methods.has("consumeProviderResetCredit")) && (name !== MODELS_REFRESH || methods.has("models")) && (name !== PROVIDER_CLI_UPDATE || methods.has("updateProviderCli")));
/** The calls of spaces (docs/spaces.md). The capability is named to a device only when the link carries them all. */
export const SPACE_CALLS = ["read", "create", "rename", "remove", "setProject", "setPanelProject", "newPanel", "ask", "movePanel", "patchState", "note", "removeNote"].map((name) => "spaces." + name);
/** The Continuity 13 per-panel SQLite, versions, rollback, and snapshot calls ("panel-sqlite-v1"). */
export const PANEL_SQLITE_CALLS = ["dbQuery", "dbExec", "versions", "rollback", "exportSnapshot"].map((name) => "spaces." + name);

/**
 * Builds the workspace, its calls and the phone link on `host`.
 * @param options.host     What this program can do (desktop/host/index.mjs).
 * @param options.dataDir  Where the workspace keeps its files (<data folder>/data in the desktop app).
 * @param options.trial    A run on a folder of its own (the tests, a development copy): it never
 *   asks the keychain, browses a folder of its own, sends no notifications through the relay and
 *   stays quiet on the local network, unless an environment variable asks for one of those.
 * @param options.pushed   Called when the app's own view of things is out of date (the desktop
 *   app tells its window). Calls may come in bursts: the listener coalesces them.
 * @param options.link     For a host that sets the link up itself: { port?, extraHosts?, announce?, relayOwn?, deferStart? }.
 *   `relayOwn`: the relay in the link's settings is this server's own and phones' only way in (desktop/link/grant.mjs).
 * @param options.copilot  { github? }: () → { token } | undefined, for a host that keeps the
 *   GitHub sign-in of the Copilot runtime itself (the terminal host, for a pasted token).
 * @returns What the program around it uses: `handlers`, `workspace`, `providers`, `link`, `phone`,
 *   `listening` (settles when the link's first start is over), and `begin()` / `stop()`.
 */
/**
 * Whether this process is the workspace container of the two-container host: Linux, with the
 * socket that the link's container reaches it through. Only then is the team a cut that the link
 * tells (desktop/headless/team-cut.mjs). Everywhere else (the desktop app, `botkins serve`) the
 * link is in this process and is asked itself.
 */
export const isSplitHost = (platform = process.platform, env = process.env) => platform === "linux" && !!env.BOTKINS_WORKSPACE_SOCKET;

export async function createRuntime({ host, dataDir, trial = false, stallStacks, pushed = () => {}, link: linkOptions = {}, copilot: copilotOptions = {}, telemetryConfig = () => undefined }) {
  // Usage and diagnostics (desktop/telemetry.mjs, docs/telemetry.md): the Object ID, this computer's Device ID,
  // and the switch. A trial run keeps ids but never sends.
  const telemetry = new Telemetry({ dataDir, source: host.headless ? "host" : "desktop", version: host.version, channel: host.packaged ? "release" : "dev", config: telemetryConfig, trial });
  telemetry.watch();
  const compute = new Compute(dataDir, trial ? undefined : gateway());
  await compute.recover();
  // The two-container host: this process is the workspace, and the public link is another container.
  const splitHost = isSplitHost();
  const display = host.displayStatus?.();
  const hasLinuxX11Screen = Boolean(
    host.headless &&
      ((display?.available === true && display?.kind === "x11") ||
        (splitHost && process.platform === "linux" && /^[\w.-]*:\d+(\.\d+)?$/.test(process.env.DISPLAY ?? ""))),
  );
  let workspace,
    // Signing a provider in without a browser here, and installing its tool: from a phone, or the
    // terminal host's command line (desktop/terminal/signin.mjs). A token pasted there is kept in the vault.
    signIns,
    // The model providers (desktop/providers). To add one, construct it here and list it below.
    providers,
    providerUsage,
    // The folders a window without the system's chooser may browse and pick (desktop/folders.mjs).
    folders,
    // Botkins' tools as a local MCP server, for the providers built on command-line tools.
    bridge,
    // Phone access (desktop/link): one LinkHost, made once the handlers exist.
    link,
    timer;
  let stopAnnouncing = () => {};
  let nearbyState = () => "off";
  let retryAnnouncing = () => {};
  // Who wants to hear that the workspace changed, besides the app's own view: the phone link, which
  // also needs it while the window is closed to the tray.
  const changeListeners = new Set();
  // Goes up when a phone pairs, goes away or connects, so Settings › Phone asks phoneLink() again.
  let phoneRevision = 0;
  let external;
  // Frames of html blocks: when each last sent an answer, and whether a link question is open.
  const frameAnswers = new Map();
  const frameQuiet = new Map();
  let askingLink = false;
  let lastExport = null;
  const linkPreviews = new LinkPreviews();
  const push = (change) => pushed(change);
  function notify(change) {
    // Every time: the link coalesces by itself.
    for (const listener of changeListeners) listener();
    push(change);
  }
  /**
   * Saves a wiki export where the person chooses. Returns the saved file's path, or null when they cancel.
   *   { format: "zip", paths, title, everything? }   Markdown files in a .zip
   *   { format: "html" | "pdf", html, title }        one document the app's page laid out
   */
  async function exportWiki({ format, paths, title, everything, html }) {
    const name = wikiExportName(title);
    const kinds = { zip: ["Zip archive", "zip"], html: ["Web page", "html"], pdf: ["PDF", "pdf"] };
    if (!kinds[format]) throw new Error("Choose a format to export.");
    let data;
    if (format === "zip") data = zip(workspace.wiki.exportFiles({ paths, title, everything }).map((file) => ({ ...file, path: name + "/" + file.path })));
    else {
      if (typeof html !== "string" || !html.trim() || html.length > 40_000_000) throw new Error("There is nothing to export.");
      data = format === "html" ? Buffer.from(html, "utf8") : await host.pdf(html);
    }
    const filePath = await host.dialogs.save({
      title: "Export wiki",
      defaultPath: join(host.paths.documents(), name + "." + kinds[format][1]),
      filters: [{ name: kinds[format][0], extensions: [kinds[format][1]] }],
    });
    if (!filePath) return null;
    await writeFile(filePath, data);
    recordExport(filePath);
    lastExport = filePath;
    return filePath;
  }

  // What the usage export reads: the runs, the plans and limits, and how to draw a picture of a page.
  function usageExportTools() {
    return {
      state: workspace.state,
      timeZone: zone(),
      limits: () => providerUsage.list(),
      snapshot: (html, options) => host.snapshot(html, options),
      modelName: (id) => modelFriendlyName(undefined, id),
    };
  }
  function recordExport(path, owner) {
    const chat = workspace.state.chats.find((item) => item.id === host.window.viewing());
    const botId = owner || chat?.botId || workspace.state.bots[0]?.id;
    if (botId) workspace.artifacts.record(path, { botId, ...(chat?.botId === botId && { chatId: chat.id }), source: "export" });
    workspace.notify();
  }
  // A trial run (a data folder of its own: the tests, a development copy) never reads or writes
  // anything of the person's in the system keychain, so it can never put a keychain question on
  // their screen. Two things would: the Copilot sign-in, and the key that guards the vault and
  // the phone link. A deliberate check can ask for either: BOTKINS_COPILOT_SIGNIN=keychain, and
  // BOTKINS_KEYCHAIN=1 (a packaged build only, on a copy of real data).
  const copilot = new CopilotProvider({
    // Botkins keeps its own Copilot state, so sessions open without loading everything in ~/.copilot.
    baseDirectory: join(dataDir, "copilot"),
    // The person's Copilot sign-in is in the keychain. A trial run is given a token instead
    // (BOTKINS_COPILOT_TOKEN, else the GitHub CLI's), or runs signed out.
    // A Copilot token pasted on a phone or at the command line wins over that (signIns.copilotGitHub()).
    github: copilotOptions.github ?? (() => signIns?.copilotGitHub() ?? (trial && env("COPILOT_SIGNIN") !== "keychain" ? trialGitHub() : undefined)),
    userHome: process.env.COPILOT_HOME || join(homedir(), ".copilot"),
    workingDirectory: dataDir,
    // A chat's session stays open for half an hour after its last use, so follow-ups start at once
    // and sessions are rarely closed (see desktop/providers/copilot/index.mjs).
    keepWarmMs: 30 * 60 * 1000,
    maxWarm: 8,
    keepOne: true,
  });
  // The gateway may request a synchronous relay before the first provider status check.
  await copilot.selectSdk();
  // ChatGPT (through Codex), Claude (through Claude Code), OpenCode and the ACP agents run the tool
  // the person installed, with the sign-in that tool keeps. Each stores which conversation is whose in its
  // own folder. The first provider is the default for model choices saved without one.
  bridge = new ToolBridge({ version: host.version });
  const pi = new PiProvider({ dataDir: join(dataDir, "pi"), bridge });
  const every = [
    copilot,
    new CodexProvider({ dataDir: join(dataDir, "codex"), bridge, version: host.version }),
    new ClaudeProvider({ dataDir: join(dataDir, "claude"), bridge }),
    new OpenCodeProvider({ dataDir: join(dataDir, "opencode"), bridge }),
    // Agents that speak the Agent Client Protocol (desktop/providers/acp). Off until the person adds one.
    ...ACP_AGENTS.map((agent) => new AcpProvider({ ...agent, dataDir: join(dataDir, agent.id), bridge, version: host.version })),
    // OpenRouter, Azure Foundry and an OpenAI endpoint, on a key kept in the vault (desktop/providers/keyed). Off until set up.
    ...keyedProviders({ dataDir: join(dataDir, "keyed"), vault: () => workspace?.vault }),
    // Standalone Pi is independent of the two built-in harnesses.
    pi,
    // Botkins runs the customized OpenCode V2 engine by default. Only Botkins legacy runs on Pi.
    new BotkinsHarnessProvider({
      dataDir: join(dataDir, "botkins-harness"),
      packages: pi.packages,
      engine: () => workspace?.state?.settings?.harnessEngine ?? DEFAULT_HARNESS_ENGINE,
      mainEngine: new BotkinsEngine({ dataDir: join(dataDir, "botkins-harness"), bridge, compute }),
    }),
  ];
  // BOTKINS_PROVIDERS=copilot,claude keeps only those (in that list's order here), for tests
  // that must not depend on which tools this computer happens to have.
  const only = (env("PROVIDERS") ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  for (const provider of every) {
    if (provider === copilot || ["codex", "opencode", "claude", "pi"].includes(provider.id) || provider instanceof AcpProvider) provider.compute = compute;
  }
  const chosen = every.filter((provider) => only.includes(provider.id));
  providers = new Providers(chosen.length ? chosen : every);
  // Each connected provider's plan and what is left of its limits (desktop/providerusage.mjs).
  // The window hears when a read nobody waited for has come in, and asks again.
  providerUsage = new ProviderUsage({
    providers,
    file: join(dataDir, "provider-usage.json"),
    changed: () => host.window.send("provider-usage"),
  });
  // A trial run browses a folder of its own (BOTKINS_FOLDERS_HOME, or an empty one in its data
  // folder), so a test never reads the names of the person's folders.
  folders = trial ? new Folders({ home: env("FOLDERS_HOME") || join(dataDir, "folders-home"), volumes: [] }) : new Folders();
  if (trial && !env("FOLDERS_HOME")) mkdirSync(join(dataDir, "folders-home"), { recursive: true });
  // Credentials live in Botkins' vault (desktop/vault.mjs), and the vault's key is wrapped by
  // whatever the host guards secrets with: the system keychain in the installed desktop app, the
  // terminal host's key store on a server. A host with none (a development or trial run) answers
  // null, and the key is kept in a file in the run's own data folder.
  const keys = await host.keys({ dataDir, trial });
  const updates = host.updates({
    auto: {
      get: () => workspace?.state.settings.autoInstallUpdates === true,
      set: (on) => { workspace.state.settings.autoInstallUpdates = on; workspace.save(); },
    },
    // Preview builds (Settings › Updates). The setting is only there while on. A terminal host
    // keeps its own in config.json (desktop/terminal/updates.mjs).
    preview: {
      get: () => workspace?.state.settings.previewBuilds === true,
      set: (on) => { if (on) workspace.state.settings.previewBuilds = true; else delete workspace.state.settings.previewBuilds; workspace.save(); },
    },
    // Saved first, so the copy holds what is on screen now.
    backup: (from, to) => { workspace.save(); return saveBeforePreview({ dataDir, from, to }); },
    backupPath: () => previewBackupPath(dataDir),
    idle: () => !!workspace && !workspace.closing && workspace.active.size === 0,
  });
  /** The update service, for a call that needs one. A copy that can't look for updates says so. */
  const updating = () => {
    if (!updates) throw new Error("This copy of Botkins doesn't look for updates.");
    return updates;
  };
  // On the two-container host the team is in the link's container, and this process is told a cut
  // of it through the socket (desktop/headless/team-cut.mjs). It is kept in memory only, and what
  // the workspace asks about the team is answered from it. Everywhere else the link is here.
  const heldTeam = splitHost ? new HeldCut() : null;
  const loginLookups = splitHost ? new LoginLookups() : null;
  const spaceEvents = splitHost ? spaceEventQueue() : null;
  const credentialGrants = new CredentialGrants({ dir: dataDir, onChange: () => notify() });
  const recipientGrants = new RecipientGrants({ dir: dataDir, onChange: () => notify() });
  const nativeBrowser = new NativeBrowserEngine({
    dataDir,
    displayMode: () => workspace?.state?.settings?.nativeBrowserDisplay ?? "auto",
    persist: () => workspace?.state?.settings?.nativeBrowserPersist !== false,
    userArgs: () => workspace?.state?.settings?.nativeBrowserArgs ?? "",
    saveScreenshot: (bytes, { chatId } = {}) => {
      const folder = chatId && /^[\w-]{1,80}$/.test(chatId) ? join(dataDir, "files", chatId) : join(dataDir, "browser-shots");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const file = join(folder, `browser-shot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`);
      return writeFile(file, bytes, { mode: 0o600 }).then(() => file);
    },
  });
  const workingTab = new WorkingTab(nativeBrowser);
  workingTab.pairedTransport = (deviceId, tabId) => {
    const available = () => !!link?.browser?.workingTab && link.browserDevices().some(d =>
      d.id === deviceId && d.tabViewV1 === true && d.connected && d.enabled !== false);
    if (!available()) return null;
    const send = (args) => link.browser.workingTab(deviceId, { ...args, tabId });
    send.available = available;
    return send;
  };
  const browserRouter = new BrowserRouter({
    extension: () => (link ? {
      tools: () => link.browserTools(),
      call: (name, args, options) => {
        if (name === "browser_list") return link.callBrowserTool(name, args, options);
        // The router has already resolved a unique device. Do not reselect from a different list.
        const device = link.browserDevices().find(d => d.id === args?.browser && d.connected && d.enabled !== false);
        if (!device) throw new Error("The selected browser disconnected. Choose a connected browser.");
        return workingTab.browserStep(device, name, args, () => link.callBrowserTool(name, { ...args, browser: device.id }, options));
      },
      devices: () => link.browserDevices(),
      secureFill: (deviceId, payload, options) => link.secureFillBrowser(deviceId, payload, options),
      paymentInspect: (deviceId, payload, options) => link.paymentInspectBrowser(deviceId, payload, options),
      paymentLptFill: (deviceId, payload, options) => link.paymentLptFillBrowser(deviceId, payload, options),
      paymentCardFill: (deviceId, payload, options) => link.paymentCardFillBrowser(deviceId, payload, options),
    } : null),
    nativeEngine: nativeBrowser,
    nativeEnabled: () => workspace?.state?.settings?.nativeBrowser === true,
  });
  const told = heldTeam && teamFromCut(heldTeam, (chatId) => workspace.state.chats.find((chat) => chat.id === chatId));
  workspace = new Workspace(dataDir, providers, notify, {
    compute,
    fetchHeadlines,
    updates,
    team: told ? told.team : () => link && ({ ...link.teamForApp(), people: teamPeople(link.store.data.team, link.ownerName()) }),
    // A chat's people and whether its alerts are the owner's: the link keeps invites (capability
    // "team-people-v1"). A link without them answers nothing, and a chat has its creator only.
    people: told ? told.people : (chatId) => link?.chatPeople?.(chatId),
    ...(!splitHost && {
      startPairing: ({ minutes } = {}) => {
        if (!link) throw new Error("Phone pairing is still starting. Try again in a moment.");
        const st = link.status();
        if (st.locked) throw new Error("Phone access is managed by the installed Botkins app on this computer.");
        if (!st.enabled || !st.listening) {
          throw new Error("Phone access is off. Turn it on in Settings › Phone (or run `botkins config set link.enabled true`) first.");
        }
        const pairing = link.startPairing(minutes ? minutes * 60_000 : undefined);
        const next = link.status();
        return {
          ...pairing,
          hostName: next.name,
          addresses: next.addresses.map((entry) => `${entry.address}:${next.port}`),
          relayEnabled: next.relay.enabled,
          relayConnected: next.relay.connected,
        };
      },
    }),
    // What a person may do with a space: the link keeps who each one is shared with. A link from
    // before spaces answers nothing, and the app's own rules hold (desktop/spaces.mjs).
    spaceCan: told ? told.spaceCan : (space, person) => link?.spaceCan?.(space, person),
    // A person wrote a note or changed an app panel: the link picks who is told, and how often.
    // On the two-container host the link is in the other container: the event waits for its next look (headless/space-events.mjs).
    spaceEvent: spaceEvents ? spaceEvents.add : (event) => link?.spaceEvent?.(event),
    notifiesOwner: told ? told.notifiesOwner : (chatId) => link?.notifiesOwner?.(chatId),
    notifyTargets: told
      ? () => {
          const team = told.team();
          return {
            team,
            devices: [],
            host: { name: "This computer", platform: process.platform, headless: true, canNotify: false },
            ownerName: team?.people?.find((person) => person.id === "owner")?.name ?? "",
          };
        }
      : () => link?.notifyTargetsContext?.(),
    nativeBrowserDefault: hasLinuxX11Screen,
    savedLogins: (chatId, origin, options) => loginLookups ? loginLookups.find(chatId, origin) : link.loginNames(chatId, origin, options),
    credentials: () => link?.credentials ?? null,
    credentialGrants,
    recipientGrants,
    settings: () => workspace?.state?.settings ?? {},
    ...(host.headless && { pageUnavailable: "Browser form filling needs a connected Botkins browser extension tab, the desktop viewer, or the built-in Chromium browser (`botkins preferences set nativeBrowser on`)." }),
    secureUse: (plan, values, { signal, fillExtension, fillNative, appFill, settings } = {}) => performSecureUse(plan, values, {
      signal,
      fillExtension,
      fillNative,
      fillPage: () => host.window.fillSecurePage(plan, values, signal),
      appFill,
      settings: settings ?? workspace?.state?.settings ?? {},
    }),
    computerUse: {
      hasScreenViewer: () => (link?.screen?.viewing?.size ?? 0) > 0,
      onActivity: (activity, frame) => link?.screen?.noteBotActivity?.(activity, frame),
      screenAdapter: () => host.screen ?? link?.screen?.source(),
    },
    ...(keys && {
      vaultKey: keys,
      // Keys an earlier version encrypted into the workspace file are read once, to move them into the vault.
      secrets: { open: keys.unwrap },
    }),
    // An MCP server's sign-in opens in the person's browser and uses the system's network settings.
    openExternal: (url) => host.shell.openExternal(url),
    fetch: (url, init) => host.fetch(url, init),
    // For the one harness (desktop/harness): the tool server lists the runtime's tools to Claude Code.
    bridge,
    version: host.version,
    // iMessage and Mail tools need the desktop app on a Mac, where macOS can ask the person for
    // each permission. A host with no window says they aren't there, as any computer but a Mac does.
    ...(host.headless && { macTools: { platform: "headless" } }),
    // Tools a bot runs on a paired phone (desktop/phonetools.mjs). The link is made further down.
    phoneTools: () => (link ? { tools: (botId, person) => link.deviceTools(botId, person), call: (name, args, options) => link.callDeviceTool(name, args, options) } : null),
    // Tools a bot runs on paired Chromium extensions or the built-in isolated Chromium browser (desktop/browser/router.mjs).
    browserTools: () => browserRouter,
    // Host battery status probe for the background upkeep runner (desktop/upkeep.mjs).
    onBattery: host.power?.onBattery,
    // Skip automatic background npm/GitHub CLI update fetches during trial/unit-test runs.
    cliUpdateAutoCheck: !trial,
  });
  guardWorkingTools(workspace, workingTab, browserRouter);
  workspace.canControlBrowser = () => link?.screen?.mode?.() === "control";
  if (!trial) {
    setTimeout(() => void workspace.cliUpdates?.checkAll({ force: false }).catch(() => {}), 2000).unref?.();
  }
  // Conversations from builds that shared ~/.copilot keep their history.
  copilot.adoptSessions(workspace.sessionIds());
  // A reaction's turn reads the chat model's plan, as the provider reports it, before it spends a turn (desktop/reaction-turns.mjs).
  workspace.reactionTurns.usage = async (id) => (await providerUsage.list()).find((entry) => entry.provider === id) ?? null;
  // A turn used some of its provider's plan: read that one again, behind the turn.
  workspace.events.on("turn", ({ run }) => void providerUsage.turnEnded(run.router?.parent?.provider ?? run.provider).catch(() => {}));
  host.theme.set(workspace.state.settings.appearance.theme);
  // Routines and notifications (desktop/routines.mjs, desktop/notify.mjs)
  const notifier = new Notifier(workspace, {
    Notification: host.notifications,
    focused: () => host.window.focused(),
    open: (chatId, requestId) => host.window.openChat(chatId, requestId),
    openSettings: (tab) => host.window.openSettings(tab),
    openItem: (item) => host.window.openItem(item),
    // A proactive alert's buttons on the computer's own notification: the computer's notifications are the owner's.
    act: ({ botId, runId }, action) => {
      const { turn, ...result } = workspace.proactive.act(botId, runId, action, "owner");
      turn?.catch((error) => console.error("Workspace turn:", error.message));
      return result;
    },
  });
  // A sign-in page a provider asks for opens in the person's browser, and only a web page does.
  signIns = new SignIns({
    compute,
    providers: () => providers,
    vault: () => workspace.vault,
    changed: (id) => workspace.providerChanged(id),
    // A key provider is switched on when its key and settings are complete.
    enable: async (id) => {
      if (!providers.isEnabled(providers.require(id))) await workspace.setProviderEnabled(id, true);
    },
  });
  // Tokens kept from an earlier start go where the tools read them.
  signIns.restore();
  const phoneSignIn = phoneSignIns((id) => (id.startsWith("plugin-") ? workspace.plugins : workspace.integrations));
  const openSignIn = (url) => {
    if (new URL(url).protocol !== "https:") throw new Error("That sign-in page can't be opened.");
    return host.shell.openExternal(url);
  };
  const routines = workspace.panels.routines;
  const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
  const savedCredentials = new SavedCredentials({ get: () => link?.credentials ?? null, grants: credentialGrants });
  // A folder a person adds for its skills. A plugin folder goes the plugins' way instead, which
  // copies it and shows what it starts: a plugin has no other way in. It arrives switched on, as
  // an installed plugin does (the owner's rule in desktop/plugins.mjs, NOTES).
  const addFolderOrPlugin = async (path, options) => {
    const bots = installBots(workspace.state, options?.bots);
    try {
      return workspace.integrations.addFromFolder(path, { bots });
    } catch (error) {
      if (error?.code !== "PLUGIN_FOLDER" || options?.plugins === false) throw error;
      const added = await workspace.plugins.addFolder(error.folder, { bots });
      return { kind: "plugin", name: added.name, id: added.id, enabled: added.enabled === true };
    }
  };
  const catalog = skillsCatalog(() => workspace.integrations);
  const apps = mcpCatalog(() => workspace.integrations);
  // Marketplace format version 2 ("marketplace-v2-v1", desktop/catalog-v2.mjs): catalog skills, packs and version 3 templates.
  const market = new MarketV2({ ws: workspace, skills: catalog, plugins: workspace.plugins });
  const recipeMarket = new RecipeMarketHost({
    dir: workspace.dir,
    workspace,
    hostId: () => link?.status?.()?.serverId || workspace.dir,
    fetchImpl: (url, init) => host.fetch(url, init),
  });
  workspace.recipeMarket = recipeMarket;
  // Local speech models (desktop/desktop/speech/): installed from pinned files, run by the bundled ptts
  // (reading voices) and sherpa-onnx (Parakeet speech to text).
  // A change (a download's progress, an install, a removal) resends the voice settings to the window and phones.
  const localSpeech = new LocalSpeech({
    dataDir,
    fetcher: (url, init) => host.fetch(url, init),
    changed: () => notify("voice"),
    log: (line) => console.log(line),
  });
  // A chat's workspace files (desktop/workspace-files.mjs): where a chat's browser starts is read from the workspace at each call.
  const workspaceFiles = new WorkspaceFiles({ places: (chatId) => chatPlaces(workspace, chatId) });
  const sender = (raw) => checkedAgentFrom(raw, { bots: workspace.state.bots, team: workspace.teamOf() });
  const projectPrompt = (options) => {
    const { [PROJECT_SENDER]: raw, ...prompt } = projectPromptOptions(options);
    return { prompt, from: sender(raw) };
  };
  const avatars = avatarStudio({ dataDir, workspace });
  const handlers = {
    "avatars.generate": input => avatars.generate(input),
    "avatars.result": input => avatars.result(input),
    "avatars.cancel": input => avatars.cancel(input),
    "avatars.save": input => avatars.save(input),
    "avatars.list": () => avatars.list(),
    "avatars.read": input => avatars.read(input),
    pickSkillUpload: async () => {
      const paths = await host.dialogs.open({title: "Upload skill", properties: ["openFile"], filters: [{ name: "Skills", extensions: ["md", "zip"] }]});
      return paths?.length ? pickedSkill(paths[0]) : null;
    },
    "skills.upload": (file) => uploadSkill(workspace.integrations, { ...file, bots: installBots(workspace.state, file?.bots) }),
    "market.catalog": () => market.list(),
    "market.skillImage": (id) => market.image(id),
    "market.skillPreview": (id) => market.skillPreview(id),
    "market.skillInstall": (token, options) => market.skillInstall(token, options),
    "market.packPreview": (id) => market.packPreview(id),
    "market.packInstall": (token, options) => market.packInstall(token, options),
    "market.templatePreview": (id) => market.templatePreview(id),
    "market.templateInstall": (token, options) => market.templateInstall(token, options),
    "market.recipeList": (options) => recipeMarket.list(options),
    "market.recipePreview": (id, versionOrOpts, actor) => recipeMarket.preview(id, versionOrOpts, actor),
    "market.recipeInstall": (token, options, actor) => recipeMarket.install(token, options, actor),
    "market.recipeUninstall": (id, actor) => recipeMarket.uninstall(id, actor),
    "market.recipeDraftPreview": (json, actor) => recipeMarket.draftPreview(json, actor),
    "market.recipeDraftInstall": (token, options, actor) => recipeMarket.draftInstall(token, options, actor),
    "market.recipeDraftExport": (id, actor) => recipeMarket.draftExport(id, actor),
    // The direct apps catalog (desktop/mcp-catalog.mjs): a tool server added with a tap, a sign-in or a key.
    "mcpCatalog.list": (person) => apps.list(person),
    "mcpCatalog.add": (id, options, person) => {
      const added = apps.add(id, options, person);
      workspace.mcpApps.refresh(workspace.integrations.server(added.serverId));
      return added;
    },
    "mcpCatalog.addMail": async (mail, password, options, person) => {
      const added = await apps.addMail(mail, password, person, options ?? {});
      workspace.mcpApps.refresh(workspace.integrations.server(added.serverId));
      return added;
    },
    "mcpCatalog.removeAccount": (serverId, person) => apps.removeAccount(serverId, person),
    ...pluginHandlers(workspace.plugins, savedCredentials),
    // Standalone hooks (desktop/hooks.mjs): a person's own lifecycle hooks, with no plugin.
    ...hookHandlers(workspace.hooks),
    "piPackages.list": () => pi.packages.list(),
    "piPackages.setEnabled": (name, version, enabled) => {
      const pkg = pi.packages.setEnabled(name, version, enabled);
      workspace.clearCatalogs();
      return pkg;
    },
    "piPackages.remove": (name, version) => {
      pi.packages.remove(name, version);
      workspace.clearCatalogs();
    },
    // Agent templates in the marketplaces ("agent-templates-v1", docs/agent-templates.md in the phone's code): reads only.
    "agents.browse": (query) => workspace.plugins.catalog.agents(query),
    "agents.template": async (id, version) => templateForReader(await workspace.plugins.catalog.agentTemplate(id), version),
    // Marketplace › Apps: the person's Composio apps through this computer's Composio tool (desktop/composio.mjs).
    ...composioHandlers(workspace),
    // The view of an MCP App in a chat: what it shows, and the calls it makes to its own server (desktop/mcp-apps.mjs).
    ...mcpAppHandlers(workspace),
    ...teamHandlers(() => link),
    ...externalAgentHandlers({ workspace, getExternal: () => external, notify }),
    // The window's own person's picture ("people-avatars-v1"): the owner's, on this computer. A paired device
    // makes the same call, and the link answers it itself for whoever that device belongs to (link/server.mjs).
    setMyAvatar: (image) => {
      if (!link) throw new Error("Phone access is still opening. Try again.");
      return link.setAvatar("owner", image ?? null);
    },
    ...chatSectionHandlers(() => link),
    pickPluginFolder: async () => {
      const paths = await host.dialogs.open({ title: "Choose a plugin folder", properties: ["openDirectory"] });
      return paths ? paths[0] ?? null : null;
    },
    // `model` in data is the routine's own model, checked against the catalog (desktop/routines.mjs).
    createRoutine: (data) => routines.createWithModel(data),
    updateRoutine: (id, data) => routines.updateWithModel(id, data),
    setRoutineEnabled: (id, enabled) => routines.setEnabled(id, null, enabled),
    deleteRoutine: (id) => routines.remove(id),
    runRoutine: (id) => {
      routines
        .run(id)
        .catch((err) => console.error("Routine run:", err.message));
    },
    duplicateRoutine: (id, botId) => routines.duplicate(id, botId),
    // A routine's run history for its Runs tab ("routine-runs-v1", link/routine-runs.mjs).
    routineRuns: (id, limit) => routineRuns(workspace.state, String(id), limit),
    routineRunDetail: (id, runId) => routineRunDetail(workspace.state, String(id), String(runId), (run, step) => workspace.sqlite?.readStepPayload(run, step) ?? null),
    previewCadence: (cadence, timezone) => routines.preview(cadence, timezone),
    changeSchedule: (chatId, id, action) =>
      action === "delete"
        ? routines.removeSchedule(chatId, id)
        : void routines.setEnabled(chatId, id, action === "resume"),
    testNotification: () => notifier.test(),
    // `options.harness` narrows the report to one harness's turns; an older window or phone sends none.
    usage: (days, options) => tracked("usage.report", () => usageReport(workspace.state, { days, timeZone: zone(), ...usageOptions(options), range: usageRange(options), cacheWindows: workspace.cacheWindows })),
    // "usage-cost-v2": the per-turn ledger, one chat's breakdown (the /cost data) and the Prices view (desktop/usage.mjs, pricing/index.mjs).
    usageTurns: (options) => usageTurns(workspace.state, { chatId: options?.chatId, botId: options?.botId, limit: options?.limit }),
    jobUsage: (jobId) => jobUsage(workspace.state, jobId),
    chatUsage: (chatId, options) => {
      const found = chatUsage(workspace.state, String(chatId), { limit: options?.limit });
      if (!found) throw new Error("There is no chat with that id.");
      return found;
    },
    chatCache: (chatId, options) => {
      const found = workspace.chatCache(String(chatId), { limit: options?.limit });
      if (!found) throw new Error("There is no chat with that id.");
      return found;
    },
    usagePrices: (model) => priceInfo(model, pricer(), workspace.state.settings.pricing?.overrides),
    // What the person did with a chat's side pane: chose a tab, closed or pinned a panel, closed or opened the pane (docs/SIDE_PANE.md).
    sidePane: (chatId, action, panelId) => workspace.sidepane.act(String(chatId), String(action), panelId == null ? null : String(panelId)),
    // Stats every indexed file of the bot: on a large index this can hold the loop for a second or more.
    "artifacts.list": (query) => tracked("artifacts.list", () => workspace.artifacts.list(query)),
    // `memberId` is set only by a team member's call (desktop/device-call.mjs): it limits them to their chats' artifacts.
    "artifacts.read": (id, options, memberId) => workspace.artifacts.read(id, options, memberId),
    "artifacts.saveMarkdown": (id, options) => workspace.artifacts.saveMarkdown(id, options),
    "artifacts.resolve": (query, memberId) => workspace.artifacts.resolve(query, memberId),
    "artifacts.thumbnail": (id, options, memberId) => workspace.artifacts.thumbnail(id, options, host.images, memberId),
    inspectChatPaths: (paths) => {
      if (!Array.isArray(paths) || paths.length > 20) throw new Error("Check up to 20 paths.");
      return paths.map((path) => { const info = fileDetails(path); return info && publicFile(info); });
    },
    openChatPath: (path, action) => openChatPath(host.shell, path, action),
    thumbnailChatPath: (path, size) => {
      const info = fileDetails(path);
      return info ? thumbnail(info, size ?? 160, host.images) : null;
    },
    previewChatPath: (path, options) => {
      const info = fileDetails(path);
      if (!info) throw new Error("This file or folder is unavailable.");
      return chunk(info, { ...publicFile(info), id: info.path, botId: "", source: "tool", time: 0 }, options);
    },
    // Plans and limits, for the Usage page, the model picker and a paired phone (docs/PROVIDER_USAGE.md).
    providerUsage: (options) => providerUsage.list({ refresh: options?.refresh === true }),
    // Redeem a ChatGPT (Codex) banked reset credit (owner-only, "chatgpt-banked-resets-v1").
    consumeProviderResetCredit: async (options) => {
      const opts = options && typeof options === "object" && !Array.isArray(options) ? options : {};
      const providerId = typeof opts.provider === "string" ? opts.provider.trim() : "";
      if (providerId !== "codex") throw new Error("Choose a provider that supports banked resets.");
      return workspace.consumeProviderResetCredit(
        providerId,
        {
          ...(opts.creditId !== undefined && { creditId: opts.creditId }),
          ...(opts.idempotencyKey !== undefined && { idempotencyKey: opts.idempotencyKey }),
        },
        { refreshUsage: (id) => providerUsage.refreshOne(id) },
      );
    },
    exportUsageText: (days, options) => workspace.artifacts.exported(usageFile(days, (range) => usageCsv(workspace.state, { days: range, timeZone: zone(), harness: usageHarness(options), range: usageRange(options) }))),
    // The Usage screen's export ("usage-export-v1", desktop/usage-export.mjs): CSV, PNG or HTML of
    // the open view or the full report. A phone and another computer get the file; the window saves it.
    exportUsageFile: async (request) => workspace.artifacts.exported(await usageExportFile(request, usageExportTools())),
    // The same file for the command line, kept nowhere (the export above is kept as a file of the first bot).
    usageExportHere: (request) => usageExportFile(request, { ...usageExportTools(), maxBytes: Infinity }),
    saveUsageExport: async (request) => {
      const file = await usageExportFile(request, { ...usageExportTools(), maxBytes: Infinity });
      const ext = file.name.split(".").pop();
      const filePath = await host.dialogs.save({
        title: "Export usage",
        defaultPath: join(host.paths.documents(), file.name),
        filters: [{ name: { csv: "CSV", png: "PNG Image", html: "Web page" }[ext] ?? ext, extensions: [ext] }],
      });
      if (!filePath) return false;
      await writeFile(filePath, typeof file.text === "string" ? Buffer.from(file.text, "utf8") : Buffer.from(file.base64, "base64"));
      recordExport(filePath);
      return true;
    },
    exportUsage: async (days, options) => {
      const csv = usageCsv(workspace.state, { days, timeZone: zone(), harness: usageHarness(options), range: usageRange(options) });
      const filePath = await host.dialogs.save({
        title: "Export usage",
        defaultPath: "botkins-usage-" + days + "d.csv",
        filters: [{ name: "CSV", extensions: ["csv"] }],
      });
      if (!filePath) return false;
      await writeFile(filePath, csv, "utf8");
      recordExport(filePath);
      return true;
    },
    models: (options) =>
      workspace.models(
        options && typeof options === "object" && !Array.isArray(options)
          ? {
              ...(options.refresh === true && { refresh: true }),
              ...(options.computerUse === true && { computerUse: true }),
              ...(options.provider !== undefined && { provider: options.provider }),
            }
          : undefined,
      ),
    setModel: (scope, id, value, fastMode) => workspace.setModel(scope, id, value, fastMode),
    // Models and providers on hold for a quota or a sign-out, and ending one early ("model-failover-v1").
    modelHolds: () => workspace.modelHolds(),
    clearModelHold: (key) => workspace.clearModelHold(key),
    // What delegated work would run on under the orchestration rules ("orchestration-rules-v1"), saved or draft.
    previewOrchestration: (input) => workspace.previewOrchestration(input),
    setPreferences: (patch) => {
      const before = workspace.state.settings.background;
      const hadNativeBrowser = workspace.state.settings.nativeBrowser === true;
      const prevNativeDisplay = workspace.state.settings.nativeBrowserDisplay ?? "auto";
      const prevNativePersist = workspace.state.settings.nativeBrowserPersist !== false;
      if (hadNativeBrowser && patch?.nativeBrowser !== false && (nativeBrowser.workingTabPinned?.() || nativeBrowser.payments?.busy) &&
          ((patch?.nativeBrowserDisplay != null && patch.nativeBrowserDisplay !== prevNativeDisplay) ||
           (patch?.nativeBrowserPersist != null && patch.nativeBrowserPersist !== prevNativePersist))) {
        throw new Error("Finish the current browser handoff or checkout before changing its display or profile.");
      }
      workspace.setPreferences(patch);
      const nextNativeDisplay = workspace.state.settings.nativeBrowserDisplay ?? "auto";
      const nextNativePersist = workspace.state.settings.nativeBrowserPersist !== false;
      if (
        hadNativeBrowser &&
        (workspace.state.settings.nativeBrowser !== true ||
          nextNativeDisplay !== prevNativeDisplay ||
          nextNativePersist !== prevNativePersist)
      ) {
        void nativeBrowser.close().catch(() => {});
      }
      if (hadNativeBrowser !== (workspace.state.settings.nativeBrowser === true)) {
        workspace.rebuildToolCatalog?.();
      }
      host.theme.set(workspace.state.settings.appearance.theme);
      try {
        host.background.apply(workspace.state.settings.background);
      } catch (error) {
        // The system refused "Run at startup": the setting goes back, so it never says more than is true.
        workspace.setPreferences({ background: before });
        host.background.refresh();
        throw new Error("This computer wouldn't change what starts with it. " + (error?.message ?? ""));
      }
    },
    sideQuestion: (id, question) => workspace.sideQuestion(id, question),
    // An answer may name a saved credential ({ $credential: id }) instead of holding text: its value
    // is read here, on this computer, and goes to the bot without passing the page. A phone's
    // answer arrives here with its values already in (the link resolves it the same way).
    respond: async (...args) => {
      const [id, answer] = await savedCredentials.respondArgs(args);
      return workspace.interactions.respond(id, answer, true, args[2], args[3]);
    },
    clearApprovals: (id) => workspace.clearApprovals(id),
    copyReply: (id) => {
      const reply = workspace
        .chat(id)
        .messages.findLast((m) => m.role === "assistant" && !m.interim && m.text);
      if (!reply) throw new Error("This chat has no reply to copy.");
      host.clipboard.writeText(reply.text);
    },
    snapshot: () => snapshot(),
    // A frame (an html block) hands text to its chat's message box, where the person reviews and sends it.
    frameAnswer: (id, text) => {
      if (typeof text !== "string" || !text.trim()) throw new Error("Send a non-empty answer.");
      // Answers become ordinary message text: never a command. A page can't keep pulling the
      // person into its chat: one answer every five seconds from a frame, six a minute in all.
      if (/^\s*\//.test(text)) throw new Error("An answer can't start with a slash command.");
      const now = Date.now();
      const recent = [...frameAnswers.values()].filter((time) => now - time < 60000).length;
      if (now - (frameAnswers.get(id) ?? 0) < 5000 || recent >= 6) throw new Error("Wait a moment before sending another answer.");
      // A view in a panel: the text goes to the box of an ask about that panel, which is the
      // asker's own chat. It never goes to the chat the panel was made in, which may be another person's.
      const panel = workspace.frames.panelOf(id);
      const chatId = workspace.frames.chatFor(id);
      if (!panel && !chatId) throw new Error("This view's chat no longer exists.");
      frameAnswers.set(id, now);
      // This window is the owner's. The chat a panel was made in is named too when it is still
      // there and is the owner's own: a window that knows nothing of spaces puts the text there, as before.
      const own = panel && chatId && !workspace.state.chats.find((chat) => chat.id === chatId)?.createdBy;
      host.window.send("prefill", panel ? { panelId: panel.id, spaceId: panel.spaceId, ...(own && { chatId }), text: text.slice(0, 32000) } : { chatId, text: text.slice(0, 32000) });
    },
    // A frame asks to open a web page: the person decides, one question at a time.
    frameOpenLink: async (id, url) => {
      const frame = workspace.frames.get(id);
      if (typeof url !== "string" || !/^https?:\/\//i.test(url)) throw new Error("Only web links can be opened.");
      // What is shown is exactly what is opened.
      const target = new URL(url).href;
      // After a No, the same view stays quiet for a minute, so it can't hold the window with questions.
      if (askingLink || Date.now() < (frameQuiet.get(id) ?? 0)) return false;
      askingLink = true;
      try {
        const bot = workspace.state.bots.find((b) => b.id === frame.botId);
        const response = await host.dialogs.ask({
          type: "question",
          buttons: ["Open in browser", "Cancel"],
          defaultId: 1,
          cancelId: 1,
          message: "A view from " + (bot?.name ?? "a bot") + " wants to open a web page.",
          detail: target.length > 600 ? target.slice(0, 600) + "… (" + target.length + " characters)" : target,
        });
        if (response === 0) await host.shell.openExternal(target);
        else frameQuiet.set(id, Date.now() + 60000);
        return response === 0;
      } finally {
        askingLink = false;
      }
    },
    openLink: (url) => {
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol))
        throw new Error("Unsupported link");
      return host.shell.openExternal(parsed.href);
    },
    updateBot: (id, data) => workspace.updateBot(id, data),
    // A bot's Proactive agent, for the person who calls: the window and the command line are the owner's (desktop/device-call.mjs names a member).
    setProactiveChatMode: (mode, person) => workspace.proactive.setChatMode(mode, person),
    setBotProactive: (id, patch, person = "owner") => workspace.proactive.setBot(id, patch, person),
    // What a person does with an alert they were sent: "take" or "alternative" starts a normal turn with the chosen offer
    // and answers that chat's id, "later" holds what it was about back for a day. Only the person it was for has it.
    proactiveAct: (id, runId, action, person = "owner") => {
      const { turn, ...answer } = workspace.proactive.act(id, runId, action, person);
      turn?.catch((error) => console.error("Workspace turn:", error.message));
      return answer;
    },
    proactiveTraces: (botId, query) => workspace.proactiveTraces(botId, query),
    proactiveTrace: (botId, runId) => workspace.proactiveTrace(botId, runId),
    // Skills and MCP servers (desktop/integrations.mjs)
    // A server added or edited in Settings has its tool list read now, in the background (desktop/mcp-tool-catalog.mjs).
    // `person` is the calling member (desktop/device-call.mjs): what they add is their own account.
    saveMcpServer: (data, person = "owner") => {
      if (!data?.id) installBots(workspace.state, data?.bots);
      const id = workspace.integrations.saveServer(data, { by: person });
      workspace.mcpApps.refresh(workspace.integrations.server(id));
      return id;
    },
    setMcpServerEnabled: (id, enabled) => {
      workspace.integrations.setServerEnabled(id, enabled);
      if (enabled === true && !workspace.mcpApps.catalog.has(workspace.mcpApps.identity(workspace.integrations.server(id)).id)) workspace.mcpApps.refresh(workspace.integrations.server(id));
    },
    setBackgroundSync: (kind, target, setting) => workspace.setBackgroundSync(kind, target, setting),
    setSourceRecordTypes: (kind, target, recordTypes) => workspace.setSourceRecordTypes(kind, target, recordTypes),
    removeMcpServer: (id) => workspace.integrations.removeServer(id),
    testMcpServer: (id) => workspace.integrations.testServer(id),
    // Sign-in for a remote server (OAuth), and the vault that holds every credential.
    signInMcpServer: (id) => typeof id === "string" && id.startsWith("plugin-") ? workspace.plugins.signIn(id) : workspace.integrations.signIn(id),
    cancelMcpSignIn: (id) => typeof id === "string" && id.startsWith("plugin-") ? workspace.plugins.cancelSignIn(id) : workspace.integrations.cancelSignIn(id),
    signOutMcpServer: (id) => typeof id === "string" && id.startsWith("plugin-") ? workspace.plugins.signOut(id) : workspace.integrations.signOut(id),
    credentials: () => {
      const vault = workspace.integrations.credentials();
      return { ...vault, entries: vault.entries.filter(entry => !walletManaged(entry.id)) };
    },
    resetVault: () => workspace.integrations.resetVault(),
    removeCredential: async (id) => {
      if (walletManaged(id)) throw new Error("Manage Wallet details in Wallet settings.");
      return workspace.integrations.removeCredential(id);
    },
    // Settings › Credentials, the saved credentials and password managers (desktop/savedcredentials.mjs).
    // Only this window calls these: none is in REMOTE_METHODS. None returns a value.
    savedCredentials: () => savedCredentials.list(),
    saveSavedCredential: (input) => savedCredentials.save(input),
    removeSavedCredential: (id) => savedCredentials.remove(id),
    checkSavedCredential: (id) => savedCredentials.check(id),
    passwordManagers: (refresh) => savedCredentials.managers(refresh === true),
    protonPassInstallPlan: () => savedCredentials.protonPass("protonPassInstallPlan"),
    protonPassInstall: (input) => savedCredentials.protonPass("protonPassInstall", input),
    protonPassSignInStart: (input) => savedCredentials.protonPass("protonPassSignInStart", input),
    protonPassSignInRead: (input) => savedCredentials.protonPass("protonPassSignInRead", input),
    protonPassSignInInput: (input) => savedCredentials.protonPass("protonPassSignInInput", input),
    protonPassSignInCancel: (input) => savedCredentials.protonPass("protonPassSignInCancel", input),
    protonPassDisconnect: (input) => savedCredentials.protonPass("protonPassDisconnect", input),
    unlockPasswordManager: (manager, password) => savedCredentials.unlock(manager, password),
    lockPasswordManager: (manager) => savedCredentials.lock(manager),
    passwordManagerVaults: (manager) => savedCredentials.vaults(manager),
    passwordManagerItems: (manager, vaultId, query) => savedCredentials.items(manager, vaultId, query),
    passwordManagerItem: (manager, vaultId, itemId) => savedCredentials.item(manager, vaultId, itemId),
    linkPasswordManagerField: (input) => savedCredentials.link(input),
    copyPasswordManagerField: (input) => savedCredentials.copy(input),
    credentialGrants: (filter) => savedCredentials.listGrants(filter),
    setCredentialGrant: (input) => savedCredentials.setGrant(input),
    revokeCredentialGrant: (id) => savedCredentials.revokeGrant(id),
    credentialAudit: (options) => savedCredentials.audit(options),
    // Per-recipient standing approvals (desktop/recipient-grants.mjs) and active in-memory OTP handles (desktop/secure-input.mjs)
    recipientGrants: (filter) => recipientGrants.list(filter && typeof filter === "object" ? filter : {}),
    setRecipientGrant: (input) => recipientGrants.set(input ?? {}),
    revokeRecipientGrant: (id) => recipientGrants.revoke(id),
    recipientAudit: (options) => recipientGrants.audit(options && typeof options === "object" ? options : {}),
    otpHandles: () => workspace.secureInputs.listOtpHandles(),
    revokeOtpHandle: (id) => workspace.secureInputs.revokeOtpHandle(id),
    walletProfile: () => walletProfile(workspace),
    walletSaveProfile: (profile) => walletSaveProfile(workspace, profile),
    // Native shop checkout (desktop/src/shared/shopWallet.ts). Its tokens stay on this computer.
    shopWalletStatus: async () => workspace.shopWallet.status(),
    shopWalletAction: async (input) => workspace.shopWallet.action(input),
    // Link Agent Wallet (desktop/link-wallet.mjs): OAuth device-flow connect/status/disconnect and payment audit.
    // Tokens stay sealed in vault.mjs and never cross IPC or Link.
    linkWalletStatus: (opts) => workspace.linkWallet.status({ refresh: opts?.refresh === true }),
    linkWalletConnectStart: () => workspace.linkWallet.startConnect(),
    linkWalletConnectPoll: (id) => workspace.linkWallet.pollConnect(id),
    linkWalletConnectCancel: () => workspace.linkWallet.cancelConnect(),
    linkWalletDisconnect: () => workspace.linkWallet.disconnect(),
    linkWalletList: (opts) => workspace.linkWallet.listSpendRequests({ includeHistory: opts?.includeHistory !== false }),
    linkWalletCancel: async (id) => {
      const raw = await workspace.linkWallet.cancelSpendRequest(id);
      const safe = sanitizeSpendRequestForModel(raw);
      workspace.linkWallet.recordAudit({
        spendRequestId: safe.id || String(id || ""),
        merchant: safe.merchantName || safe.merchantAccountId || "Merchant",
        merchantUrl: safe.merchantUrl || "",
        amount: safe.amount ?? 0,
        currency: safe.currency || "usd",
        credentialType: safe.credentialType || "link_pay_token",
        status: safe.status || "canceled",
        action: "canceled",
        note: "Canceled by owner",
      });
      return safe;
    },
    linkWalletAudit: (opts) => workspace.linkWallet.listAudit({ limit: opts?.limit }),
    importMcpServers: (json, options) => workspace.integrations.importServers(String(json ?? "").slice(0, 1_000_000), undefined, installBots(workspace.state, options?.bots)),
    importMcpServerFile: async (options) => {
      const paths = await host.dialogs.open({
        title: "Import MCP servers",
        properties: ["openFile"],
        filters: [{ name: "MCP configuration", extensions: ["json"] }],
      });
      return paths ? workspace.integrations.importServerFile(paths[0], installBots(workspace.state, options?.bots)) : null;
    },
    skills: () => ({ skills: workspace.integrations.skills(), ...workspace.integrations.folders() }),
    readSkill: (name) => workspace.integrations.readSkill(name),
    saveSkill: (data) => {
      if (!data?.original) installBots(workspace.state, data?.bots);
      return workspace.integrations.saveSkill(data);
    },
    // A script command ("script-commands-v1", desktop/script-commands.mjs): the owner's alone. Its script is read and written whole.
    "skills.saveScript": async (data) => {
      // A name that a model provider's own command has can never run: it is refused here, not later (workspace.assertScriptName).
      await workspace.assertScriptName(data?.name, data?.original);
      return workspace.integrations.saveScriptCommand(data ?? {});
    },
    "skills.readScript": (name) => workspace.integrations.readScriptCommand(name),
    removeSkill: (name) => workspace.integrations.removeSkill(name),
    setSkillEnabled: (name, enabled) => workspace.integrations.setSkillEnabled(name, enabled === true),
    addSkillFolder: async (options) => {
      const paths = await host.dialogs.open({
        title: "Add a skill, a folder of skills or a plugin",
        buttonLabel: "Add",
        properties: ["openDirectory"],
      });
      return paths ? addFolderOrPlugin(paths[0], options) : null;
    },
    removeSkillFolder: (id) => workspace.integrations.removeFolder(id),
    revealSkill: (name) => {
      const skill = workspace.integrations.skills().find((s) => s.name === name);
      if (!skill) throw new Error("This skill no longer exists.");
      host.shell.showItemInFolder(join(skill.path, "SKILL.md"));
    },
    setBotIntegrations: (botId, patch) => workspace.integrations.setBotIntegrations(botId, patch ?? {}),
    // Per-bot and host-level tool policy (desktop/tool-policy.mjs)
    botTools: (botId) => workspace.botTools(botId),
    setBotToolPolicy: (botId, target, setting, options) => workspace.setBotToolPolicy(botId, target, setting, options ?? {}),
    hostToolPolicy: (family) => (family ? workspace.hostToolPolicyForFamily(family) : workspace.getHostToolPolicy()),
    setHostToolPolicy: (family, setting) => workspace.setHostToolPolicy(family, setting),
    // Per-routine and per-Space connector scopes + unified Permissions overview ("permissions-v1")
    permissionsOverview: () => workspace.permissionsOverview(),
    routineToolScopes: (id) => workspace.routineToolScopes(id ?? null),
    setRoutineToolScope: (id, target, level) => workspace.setRoutineToolScope(id, target, level),
    spaceToolScopes: (id) => workspace.spaceToolScopes(id ?? null),
    setSpaceToolScope: (id, target, level) => workspace.setSpaceToolScope(id, target, level),
    // Each bot's memory (desktop/memory.mjs + memory-tier.mjs)
    botMemory: (botId) => workspace.memory.read(botId),
    setBotMemory: (botId, text) => workspace.memory.write(botId, text),
    botMemoryHistory: (botId, opts) => workspace.memory.history(botId, opts ?? {}),
    botMemorySearch: (botId, opts) => workspace.memory.search(botId, opts ?? {}),
    botMemoryExplain: (botId, opts) => workspace.memory.explain(botId, { ...(opts ?? {}), caller: "owner" }),
    botMemoryForget: (botId, entryId) => {
      const targetId = entryId !== undefined ? entryId : botId;
      if (entryId !== undefined) workspace.bot(botId);
      return workspace.memory.forgetEntry(targetId, { by: "owner" });
    },
    botMemoryUndoForget: (botId, entryId) => {
      const targetId = entryId !== undefined ? entryId : botId;
      if (entryId !== undefined) workspace.bot(botId);
      return workspace.memory.undoForget(targetId);
    },
    botMemoryErase: (botId, target) => {
      if (target !== undefined) {
        workspace.bot(botId);
        const normalized = typeof target === "string" ? { id: target, botId } : { ...(target ?? {}), botId: target?.botId ?? botId };
        return workspace.memory.erase(normalized, { by: "owner" });
      }
      return workspace.memory.erase(botId, { by: "owner" });
    },
    setBotContinuityShare: (botId, share) => workspace.setBotContinuityShare(botId, share),
    // Memory import ("memory-import-v1", desktop/memory-import.mjs): paste summary, ChatGPT/Claude/Gemini ZIP, or optional 30-day mail/calendar pass with review.
    pickMemoryImportZip: async () => {
      const paths = await host.dialogs.open({
        title: "Choose an AI data export ZIP",
        properties: ["openFile"],
        filters: [{ name: "ZIP archive", extensions: ["zip"] }],
      });
      if (!paths?.length) return null;
      const chosen = paths[0];
      let st;
      try {
        st = lstatSync(chosen);
      } catch {
        throw new Error("Could not read that ZIP file.");
      }
      if (st.isSymbolicLink() || !st.isFile()) throw new Error("Choose a regular .zip file.");
      if (st.size <= 0) throw new Error("That ZIP file is empty.");
      if (st.size > MAX_MEMORY_IMPORT_ZIP_BYTES) throw new Error("That ZIP file is too big to import (100 MiB at most).");
      return { path: chosen, name: basename(chosen), size: st.size };
    },
    botMemoryImportConnectors: (botId) => workspace.memoryImport.connectorsStatus(botId),
    botMemoryImportUploadChunk: (botId, chunk) => workspace.memoryImport.uploadChunk(botId, chunk),
    botMemoryImportParse: (botId, input) => workspace.memoryImport.parse(botId, input, { allowLocalPath: true }),
    botMemoryImportStatus: (botId, operationId) => workspace.memoryImport.status(botId, operationId),
    botMemoryImportConfirm: (botId, importId, acceptedIds) => workspace.memoryImport.confirm(botId, importId, acceptedIds),
    botMemoryImportCancel: (botId, targetId) => workspace.memoryImport.cancel(botId, targetId),
    // Owner relationships graph (desktop/people-graph.mjs, "people-graph-v1")
    peopleList: (opts) => workspace.peopleList(opts ?? {}),
    peopleRead: (kind, slug) => workspace.peopleRead(kind, slug),
    peopleSearch: (opts) => workspace.peopleSearch(opts ?? {}),
    peopleSave: (input) => workspace.peopleSave(input ?? {}),
    peopleMerge: (input) => workspace.peopleMerge(input ?? {}),
    peopleForgetFact: (entryId) => workspace.peopleForgetFact(entryId),
    peopleDelete: (kind, slug, opts) => workspace.peopleDelete(kind, slug, opts),
    peopleErase: (target) => workspace.peopleErase(target),
    peopleExplain: (opts) => workspace.peopleExplain(opts ?? {}),
    // A profile save names the text it replaces, so an edit made meanwhile is never lost.
    botProfile: (botId) => botProfileView(workspace, botId),
    setBotProfile: (botId, file, previous, text) => setBotProfileFile(workspace, botId, file, previous, text),
    personalities: (botId) => personalities(workspace, botId),
    setPersonality: (botId, action) => setPersonality(workspace, market, botId, action),
    "market.personalityList": () => market.personalityList(),
    "market.hookPreview": (id) => market.hookPreview(id),
    "market.hookInstall": (token, options) => market.hookInstall(token, options),
    "market.personalityPreview": (botId, id) => market.personalityPreview(botId, id),
    // Each bot's compiled voice context digest (desktop/voice-context.mjs): owner-only read and manual rebuild.
    botVoiceContext: (botId) => workspace.voiceContext.view(botId),
    rebuildBotVoiceContext: (botId) => workspace.voiceContext.rebuild(botId),
    // Each bot's self-improvement (desktop/hill-climber.mjs): what it learned and its switch.
    botLearning: (botId) => workspace.hillClimber.view(botId),
    // Goals > Following up ("continuous-improvement-v1", desktop/improvement/following.mjs): the owner's private rows.
    improvementRead: (input) => workspace.following.improvementRead(input),
    improvementMutate: (input) => workspace.following.improvementMutate(input),
    // Under the learning policy, on and report from an older client are never an opt-out change or visibility.
    setBotLearning: (botId, patch) => workspace.hillClimber.set(botId, workspace.learningPolicy.legacyPatch("setBotLearning", patch, botId)),
    // The computer's learning policy ("learning-policy-v1", desktop/learning-policy.mjs). Inert until its gates clear.
    learningPolicy: () => workspace.learningPolicy.view(),
    setLearningPolicy: (change) => workspace.learningPolicy.set(change),
    // Per-host background upkeep runner ("upkeep-v1", desktop/upkeep.mjs): recent runs, undo and stop.
    upkeepRuns: (botId, options) => workspace.upkeep.view(botId ?? null, options ?? {}),
    upkeepUndo: (promoteId, maybeId) => (maybeId !== undefined ? workspace.upkeep.undo(promoteId, maybeId) : workspace.upkeep.undo(promoteId)),
    upkeepStop: (botId) => workspace.upkeep.stop(botId ?? undefined),
    // What "@" and "#" can mention in a chat (desktop/mentions.mjs)
    mentionables: (chatId, botId) => workspace.mentions.candidates(chatId, botId),
    // Agent management (desktop/agents.mjs)
    setBotFlags: (id, patch) => workspace.agents.setBotFlags(id, patch),
    makePrimary: (id) => workspace.agents.makePrimary(id),
    reorderBots: (ids) => workspace.agents.reorderBots(ids),
    duplicateBot: (id, person) => workspace.agents.duplicateBot(id, person),
    reloadBotTools: (id) => workspace.reloadBotTools(id),
    // Bot templates (desktop/templates.mjs)
    saveTemplate: (botId, name) => workspace.templates.saveFromBot(botId, name),
    renameTemplate: (id, name) => workspace.templates.rename(id, name),
    deleteTemplate: (id) => workspace.templates.remove(id),
    // The same without a dialog, for a window that has none (desktop/phonefiles.mjs): the file itself.
    exportTemplateText: (target) => workspace.artifacts.exported(workspace.templates.exportText(target ?? {}), target?.botId),
    importTemplateText: (file) => workspace.templates.importText(file ?? {}),
    exportTemplate: async (target) => {
      const name = target?.templateId ? workspace.templates.get(target.templateId).name : workspace.bot(target?.botId).name;
      const filePath = await host.dialogs.save({
        title: "Export bot template",
        defaultPath: name.replace(/[\\/:*?"<>|]+/g, " ").trim() + ".json",
        filters: [{ name: "Bot template", extensions: ["json"] }],
      });
      if (!filePath) return false;
      workspace.templates.exportTo(filePath, target);
      recordExport(filePath, target?.botId);
      return true;
    },
    importTemplate: async () => {
      const paths = await host.dialogs.open({
        title: "Import a bot template",
        properties: ["openFile"],
        filters: [{ name: "Bot template", extensions: ["json"] }],
      });
      return paths ? workspace.templates.importFrom(paths[0]) : null;
    },
    deleteBot: (id) => workspace.agents.deleteBot(id),
    addSection: (name) => workspace.agents.addSection(name),
    renameSection: (id, name) => workspace.agents.renameSection(id, name),
    deleteSection: (id) => workspace.agents.deleteSection(id),
    orderSections: (ids) => workspace.agents.orderSections(ids),
    setChatFlags: (id, patch) => workspace.agents.setChatFlags(id, patch),
    markChatsRead: (ids) => workspace.agents.markChatsRead(ids),
    renameChat: (id, title) => workspace.agents.renameChat(id, title),
    regenerateChatTitle: (id) => workspace.summaries.regenerate(id),
    // A chat's transcript as a file ("chat-export-v1", desktop/chat-transcripts.mjs), for the window's Export
    // menu (main.mjs saves it), a phone and another computer using this one. `person` is put in by the link (device-call.mjs).
    exportChatText: (id, options, person = "owner") => {
      const file = exportChatFor(workspace, id, options, person);
      return fileAnswer(file.name, file.text);
    },
    // The window on this computer, for its own chat: the same file with no link between, so no 4 MB limit.
    exportChatHere: (id, options) => {
      const file = exportChatFor(workspace, id, options, "owner");
      return { name: file.name, text: file.text };
    },
    deleteChat: async (id) => {
      const result = await workspace.agents.deleteChat(id);
      // The link keeps who was invited into a chat; a chat that is gone has no people.
      forgetChatPeople(() => link, id);
      return result;
    },
    boardAct: (id, action, value, person = "owner") => {
      workspace.spaces.need(workspace.spaces.of(workspace.board.item(id)), person, "change");
      return workspace.board.act(id, action, value, person);
    },
    feedBrief: (person = "owner") => workspace.board.getFeedBrief(person),
    inboxTodos: (request, person = "owner") => workspace.inboxTodos.call(request, person),
    setFeedBrief: (text, person = "owner") => workspace.board.setFeedBrief(text, person),
    goalCreate: (data, person = "owner") => workspace.board.createGoal(data, person),
    goalRead: (goalId, opts, person = "owner") => workspace.board.readGoal(goalId, person, opts),
    goalProgressAdd: (goalId, input, person = "owner") => workspace.board.addGoalProgress(goalId, input, person),
    goalDocSave: (goalId, text, person = "owner") => workspace.board.updateGoalDoc(goalId, text, person),
    goalNoteSave: (goalId, relPath, text, person = "owner") => workspace.board.saveGoalNote(goalId, relPath, text, person),
    goalLetterRead: (goalId, date, read = true, person = "owner") => workspace.board.markGoalLetterRead(goalId, date, read, person),
    goalLeads: (botId, includeResolved = false, person = "owner") => workspace.board.listGoalLeads(botId, person, { includeResolved: Boolean(includeResolved) }),
    goalLeadRespond: (botId, leadId, decision, opts, person = "owner") => workspace.board.respondGoalLead(botId, leadId, decision, opts, person),
    // Spaces (desktop/spaces.mjs; the contract is docs/spaces.md). The last argument is the person.
    // A device's call arrives with its person (desktop/device-call.mjs), and the link then does
    // its own part for that person. The owner's window names no one and has no device, so the
    // link's part is done here: when the owner last opened the space, a new space pinned for
    // its maker, and a deleted space's sharing dropped.
    "spaces.read": (id, person) => {
      const answer = workspace.spaces.read(id, person);
      return person === undefined && typeof link?.spaceContent === "function" ? link.spaceContent({ kind: "owner" }, answer, workspace.snapshot()) : answer;
    },
    "spaces.create": (data, person) => {
      const id = workspace.spaces.create(data, person);
      if (person === undefined && typeof link?.spacesFor === "function") {
        // The owner's own order, without the members' spaces: those are not the owner's to arrange by this.
        const mine = link.spacesFor("owner", { admin: false }) ?? [];
        link.arrangeSpaces("owner", { order: mine.map((space) => space.id), pinned: [...mine.filter((space) => space.pinned).map((space) => space.id), id] });
      }
      return id;
    },
    "spaces.rename": (id, name, person) => workspace.spaces.rename(id, name, person),
    "spaces.remove": async (id, person) => {
      await workspace.spaces.remove(id, person);
      if (person === undefined) link?.spaceRemoved?.(id);
    },
    "spaces.setProject": (id, projectId, person) => workspace.spaces.setProject(id, projectId, person),
    "spaces.setPanelProject": (panelId, projectId, person) => workspace.spaces.setPanelProject(panelId, projectId, person),
    "spaces.newPanel": (data, person) => workspace.spaces.newPanel(data, person),
    "spaces.ask": (data, person) => workspace.spaces.ask(data, person),
    "spaces.movePanel": (panelId, where, person) => {
      const result = workspace.spaces.movePanel(panelId, where, person);
      if (person === undefined && result?.id && where.standalone) link.spaces.inherit(where.spaceId, result.id);
      return result;
    },
    "spaces.patchState": (panelId, patch, label, person = "owner") => workspace.spaces.patchState(panelId, patch, label, person),
    "spaces.note": (panelId, text, person = "owner") => workspace.spaces.note(panelId, text, person),
    "spaces.removeNote": (panelId, noteId, person = "owner") => workspace.spaces.removeNote(panelId, noteId, person),
    "spaces.dbQuery": (panelId, sql, params, person = "owner") => workspace.spaces.dbQuery(panelId, sql, params, person),
    "spaces.dbExec": (panelId, sql, params, person = "owner") => workspace.spaces.dbExec(panelId, sql, params, person),
    "spaces.versions": (panelId, person = "owner") => workspace.spaces.versions(panelId, person),
    "spaces.rollback": (panelId, versionId, person = "owner") => workspace.spaces.rollback(panelId, versionId, person),
    "spaces.exportSnapshot": (panelId, person = "owner") => workspace.spaces.exportSnapshot(panelId, person),
    // What the link keeps about a space (who it is shared with, each person's order and pins,
    // who is looking): the owner's own window has no device, so it asks the link as the owner,
    // by the names a phone uses (desktop/link/SPACES.md, "For the app on the host").
    ...Object.fromEntries(
      Object.entries({
        "link.spaces.share": (id, input) => link.shareSpace("owner", id, input),
        "link.spaces.newLink": (id) => link.newSpaceLink("owner", id),
        "link.spaces.arrange": (input) => link.arrangeSpaces("owner", input),
        "link.spaces.seen": (id, itemId) => link.seenSpace("owner", id, itemId),
        "link.spaces.notify": (id, mode) => link.notifySpace("owner", id, mode),
        "link.spaces.here": (id, panelId) => link.hereInSpace("owner", id, panelId),
        "link.team.setLinkSharing": (on) => link.setLinkSharing(on),
      }).map(([name, ask]) => [
        name,
        (...args) => {
          if (typeof link?.spacesFor !== "function") throw new Error("Sharing a space needs a newer phone link than this copy of Botkins has.");
          return ask(...args);
        },
      ]),
    ),
    "link.chat.typing": (chatId, typing) => link?.setTyping?.("owner", "host", chatId, typing) ?? null,
    linkPreview: (url) => (workspace.state.settings.linkPreviews ? linkPreviews.preview(String(url)) : null),
    // Tasks board (desktop/tasks.mjs)
    // routerPolicy is Botkins' own (a routed job's task): the owner's app sets a model, checked against the catalog.
    saveTask: async (data) => {
      const { routerPolicy: _policy, ...rest } = data && typeof data === "object" && !Array.isArray(data) ? data : {};
      if (rest.model) rest.model = validateSelection(await workspace.models(), rest.model);
      return workspace.tasks.save(rest);
    },
    moveTask: (id, status, options, person = "owner") => workspace.tasks.move(id, status, { ...(options && typeof options === "object" ? options : {}), by: person === "owner" ? (options?.by ?? "person") : person }),
    reviewTask: (id, decision, note = "", person = "owner") => workspace.tasks.review(id, decision, { actor: { kind: "person", id: person || "owner" }, note }),
    interjectTask: async (id, text, options = {}, person = "owner") => {
      const res = await workspace.tasks.interject(id, text, {
        by: { kind: "person", id: person || "owner" },
        ...(options?.kind && { kind: options.kind }),
      });
      return {
        id: res.task.id,
        update: res.update,
        delivery: res.delivery,
        ...(res.deliveryNote && { deliveryNote: res.deliveryNote }),
      };
    },
    taskNotes: (id) => workspace.tasks.notesForTask(id),
    // Task pipelines ("task-pipelines-v1", desktop/pipelines.mjs): stages and gates for tasks bound to a project's or an Epic's pipeline.
    taskPipelines: (projectId) => workspace.pipelines.list(projectId ?? null),
    saveTaskPipeline: (data) => workspace.pipelines.save(data, { by: "owner" }),
    deleteTaskPipeline: (id) => workspace.pipelines.remove(id),
    setProjectPipeline: (projectId, pipelineId) => workspace.pipelines.setProject(projectId, pipelineId ?? null),
    setProjectShipBypassRules: (projectId, enabled) => {
      if (typeof enabled !== "boolean") throw new Error("Use true or false for shipBypassRules.");
      workspace.projects.update(projectId, { shipBypassRules: enabled });
      return Boolean(workspace.projects.get(projectId).shipBypassRules);
    },
    setTaskPipeline: (taskId, pipelineId) => workspace.pipelines.setTask(taskId, pipelineId ?? null, "person").id,
    moveTaskStage: (taskId, stageId, note = "", person = "owner") => workspace.pipelines.moveTo(taskId, stageId, { by: person === "owner" ? "person" : person, note: note ?? "" }).id,
    taskStageGate: async (taskId, decision, note = "", person = "owner") => (await workspace.pipelines.decide(taskId, decision, { actor: { kind: "person", id: person || "owner" }, note: note ?? "" })).id,
    startTask: (id) => workspace.tasks.start(id),
    deleteTask: (id) => workspace.tasks.remove(id),
    // A working note that bots left on a task or in a project (desktop/notes.mjs): the person's own delete.
    deleteNote: (id) => workspace.notes.remove(id).id,
    // Event-based Workflows (desktop/workflows.mjs)
    workflowsList: () => ({ workflows: workspace.workflows.list(), runs: workspace.workflows.listRuns(null, 100) }),
    workflowCreate: (data) => workspace.workflows.create(data),
    workflowUpdate: (id, patch) => workspace.workflows.update(id, patch),
    workflowCredentialChoices: (input) => savedCredentials.workflowChoices(input),
    workflowDelete: (id) => workspace.workflows.remove(id),
    workflowPause: (id) => workspace.workflows.pause(id),
    workflowResume: (id) => workspace.workflows.resume(id),
    workflowRun: (id, options) => workspace.workflows.runManual(id, options ?? {}),
    workflowRetryRun: (runId, nodeId, options) => workspace.workflows.retryRun(runId, nodeId ?? null, options && typeof options === "object" ? { allowUncertainRetry: options.allowUncertainRetry === true } : {}),
    workflowRespondApproval: (runId, nodeId, decision, note) => workspace.workflows.respondApproval(runId, nodeId ?? null, decision, note ?? ""),
    workflowCancelRun: (runId) => workspace.workflows.cancelRun(runId),
    workflowRotateWebhookSecret: (workflowId, nodeId) => workspace.workflows.rotateWebhookSecret(workflowId, nodeId),
    workflowSetWebhookSecret: (workflowId, nodeId, secret) => workspace.workflows.setWebhookSecret(workflowId, nodeId, secret),
    workflowGithubStatus: (options) => workspace.workflows.githubStatus(options ?? {}),
    workflowGithubSignInStart: () => workspace.workflows.githubSignInStart(),
    workflowGithubSignInCancel: () => workspace.workflows.githubSignInCancel(),
    workflowGithubCatalog: (options) => workspace.workflows.githubCatalog(options ?? {}),
    workflowGithubDeliveries: (workflowId, nodeId) => workspace.workflows.listGithubDeliveries(workflowId, nodeId ?? null),
    workflowGithubReplayLast: (workflowId, nodeId) => workspace.workflows.replayLastGithubEvent(workflowId, nodeId ?? null),
    // GitHub App ("Botkins Agent") settings & built-in @mention responder — strictly owner-only.
    githubAgentStatus: () => workspace.githubAgent.status(),
    githubAgentInstallUrl: () => workspace.githubAgent.installUrl(),
    githubAgentRefresh: () => workspace.githubAgent.refresh(),
    githubAgentSetRepo: (repo, patch) => workspace.githubAgent.setRepoConfig(repo, patch ?? {}),
    githubAgentSetSettings: (patch) => workspace.githubAgent.setSettings(patch ?? {}),
    githubAgentUnbind: (installationId) => workspace.githubAgent.unbind(installationId),
    workflowExportText: (id) => JSON.stringify(workspace.workflows.exportJson(id, host.version), null, 2),
    workflowImportText: (raw, agentMap) => workspace.workflows.importJson(raw, agentMap ?? {}),
    workflowExport: async (id) => {
      const doc = workspace.workflows.exportJson(id, host.version);
      const safeName = String(doc.workflow.name || "workflow").replace(/[\\/:*?"<>|]+/g, " ").trim() || "workflow";
      const filePath = await host.dialogs.save({
        title: "Export workflow",
        defaultPath: safeName + ".botkins-workflow.json",
        filters: [{ name: "Botkins Workflow", extensions: ["json"] }],
      });
      if (!filePath) return false;
      await writeFile(filePath, JSON.stringify(doc, null, 2) + "\n", "utf8");
      return true;
    },
    workflowImport: async () => {
      const paths = await host.dialogs.open({
        title: "Import workflow",
        properties: ["openFile"],
        filters: [{ name: "Botkins Workflow", extensions: ["json"] }],
      });
      if (!paths?.[0]) return null;
      const text = readFileSync(paths[0], "utf8");
      return workspace.workflows.importJson(text);
    },
    // External messaging Channel Hooks (desktop/channels/index.mjs) — strictly owner-only.
    channelsList: () => workspace.channels.list(),
    channelRemoteBots: () => workspace.channels.remoteBots(),
    channelAdd: (input) => workspace.channels.add(input),
    channelUpdate: (id, patch) => workspace.channels.update(id, patch),
    channelRemove: (id) => workspace.channels.remove(id),
    channelBind: (id, botId, options) => workspace.channels.bind(id, botId, options),
    channelSetPolicy: (id, policy) => workspace.channels.setPolicy(id, policy),
    channelPause: (id) => workspace.channels.pause(id),
    channelResume: (id) => workspace.channels.resume(id),
    channelPairList: (id) => workspace.channels.pairList(id ?? null),
    channelPairApprove: (code, id) => workspace.channels.pairApprove(code, id ?? null),
    channelPairDeny: (code, id) => workspace.channels.pairDeny(code, id ?? null),
    channelTest: (id) => workspace.channels.test(id),
    channelLogs: (id, options) => workspace.channels.logs(id ?? null, options ?? {}),
    // The second argument (a bot id) is only for routing in the unified view: the call goes to that bot's computer.
    channelNotifyDestinations: (id) => workspace.channels.notifyDestinations(typeof id === "string" && id ? id : null),
    // Projects and Project Changes (desktop/projects.mjs)
    // Folders for a window that can't show the system's chooser (desktop/folders.mjs). A folder
    // is taken only when the browser could have shown it.
    listFolders: (path) => folders.list(path),
    addProjectFolder: async (path) => workspace.projects.add((await folders.allowed(path)).path),
    // (`options.plugins: false` refuses a plugin folder: for a caller that shows nothing before it links.)
    addSkillFolderAt: async (path, options) => addFolderOrPlugin((await folders.allowed(path)).path, options),
    // A chat's workspace files, read-only and the owner's (desktop/workspace-files.mjs): it starts at the chat's working
    // folder and reaches any folder this computer lets the app read. A file's contents are read through artifacts.read.
    "files.places": (chatId) => workspaceFiles.places(chatId),
    "files.list": (query) => workspaceFiles.list(query ?? {}),
    "files.find": (query) => workspaceFiles.find(query ?? {}),
    addProject: async () => {
      const paths = await host.dialogs.open({ title: "Choose a project folder", properties: ["openDirectory", "createDirectory"] });
      return paths ? workspace.projects.add(paths[0]) : null;
    },
    renameProject: (id, name) => workspace.projects.rename(id, name),
    removeProject: (id) => workspace.projects.remove(id),
    editProjectFolder: (id, action, path) => workspace.projects.editFolder(id, action, path),
    chatProjectFolder: (id) => workspace.projects.folderFor(workspace.chat(id)),
    setChatFolder: (id, path) => {
      const chat = workspace.chat(id);
      if (!chat.projectId) throw new Error("Choose a project first.");
      workspace.projects.setChatProject(id, chat.projectId, chat.mode, path ?? null);
    },
    cloneProjectRepository: (repository, parent, id, data) => cloneProjectRepository(repository, parent, (folder) => {
      if (!id) return workspace.projects.create({ name: data?.name, description: data?.description, folder });
      workspace.projects.editFolder(id, "add", folder);
      return id;
    }),
    setChatProject: (...args) => workspace.projects.setChatProject(...args),
    projectChanges: (...args) => workspace.projects.changes(...args),
    projectDiff: (...args) => workspace.projects.diff(...args),
    projectCommit: (...args) => workspace.projects.commit(...args),
    revealProject: (id, path) => {
      const folder = workspace.projects.folderOf(id, path);
      // Opening a folder that is an app (or another bundle) would start it: such a folder is shown in its place.
      if (extname(folder) && existsSync(join(folder, "Contents"))) return void host.shell.showItemInFolder(folder);
      return host.shell.openPath(folder);
    },
    // Project workspaces, to-dos and agent access (desktop/projects.mjs, access.mjs)
    createProject: (data) => workspace.projects.create(data),
    updateProject: (id, patch) => workspace.projects.update(id, patch),
    chooseProjectFolder: async (id, append) => {
      const paths = await host.dialogs.open({ title: "Choose a folder for this project", properties: ["openDirectory", "createDirectory"] });
      if (!paths) return null;
      if (append) workspace.projects.editFolder(id, "add", paths[0]);
      else workspace.projects.update(id, { folder: paths[0] });
      return paths[0];
    },
    startProjectChat: (...args) => workspace.projects.startChat(...args),
    // Jobs from a project's page ("project-jobs-v1", desktop/jobs.mjs): a prompt, one chat and one worktree per bot.
    projectJobSetup: (projectId, folder) => workspace.jobs.setupOf(projectId, folder),
    approveJobSetup: (projectId, folder, hash) => workspace.jobs.approveSetup(projectId, folder, hash),
    startProjectJob: (projectId, options) => {
      const { prompt, from } = projectPrompt(options);
      return workspace.jobs.start(projectId, { ...prompt, ...(from && { from }) });
    },
    projectJobStatus: (chatId) => workspace.jobs.status(chatId),
    bringInJob: (chatId, message) => workspace.jobs.bringIn(chatId, message),
    catchUpJob: (chatId) => workspace.jobs.catchUp(chatId),
    removeJobWorktree: (chatId) => workspace.jobs.removeWorktree(chatId),
    startJobTurn: (chatId) => workspace.jobs.startTurn(chatId),
    // Artifacts a person attached to a project (capability "project-artifacts-v1").
    addProjectArtifact: (projectId, artifactId) => workspace.projects.addArtifact(projectId, artifactId),
    removeProjectArtifact: (projectId, artifactId) => workspace.projects.removeArtifact(projectId, artifactId),
    projectArtifacts: (projectId) => workspace.projects.artifacts(projectId),
    // A channel's shared work ("channel-work-v1", desktop/channel-work.mjs). `person` is who a paired device calls for.
    "channelWork.repositories": () => workspace.channelRepos.available(),
    "channelWork.grow": (ref) => workspace.channelWork.grow(ref),
    "channelWork.update": (ref, patch, base, person = "owner") => workspace.channelWork.update(ref, patch, base, person),
    "channelWork.saveGoal": (ref, input, person = "owner") => workspace.channelWork.saveGoal(ref, input, person),
    "channelWork.removeGoal": (ref, id, base, person = "owner") => workspace.channelWork.removeGoal(ref, id, base, person),
    "channelWork.saveBrief": (ref, text, base) => workspace.channelWork.saveBrief(ref, text, base),
    "channelWork.history": (ref) => workspace.channelWork.history(ref),
    "channelWork.restore": (ref, entryId) => workspace.channelWork.restore(ref, entryId),
    "channelWork.attachRepo": (ref, input) => workspace.channelWork.attachRepo(ref, input),
    "channelWork.detachRepo": (ref) => workspace.channelWork.detachRepo(ref),
    "channelWork.syncRepo": (ref, accept) => workspace.channelWork.syncRepo(ref, accept),
    "channelWork.resolveConflict": (ref, chatId) => workspace.channelWork.resolveConflict(ref, chatId),
    // A project's notebook ("project-notebook-v1", desktop/notes.mjs), the owner's alone (link/team.mjs). The owner writes and
    // resolves as themselves: the notes say who wrote them, never the caller.
    projectNotebook: (projectId, query) => workspace.notes.notebook(projectId, query),
    saveProjectNote: (projectId, input) => workspace.notes.saveForOwner(projectId, input),
    resolveProjectNote: (projectId, noteId, reason) => workspace.notes.resolveForOwner(projectId, noteId, reason),
    // A channel's guest links ("channel-guests-v1", desktop/guests.mjs), the owner's alone (link/team.mjs).
    guestLinks: (channel) => workspace.guests.list(channel),
    createGuestLink: (channel, input) => workspace.guests.create(channel, input),
    updateGuestLink: (channel, id, patch) => workspace.guests.update(channel, id, patch),
    renewGuestLink: (channel, id) => workspace.guests.renew(channel, id),
    turnOffGuestLink: (channel, id) => workspace.guests.turnOff(channel, id),
    previewGuests: (channel) => workspace.guests.preview(channel),
    addTodo: (projectId, text) => workspace.projects.addTodo(projectId, text).id,
    updateTodo: (projectId, todoId, patch) => void workspace.projects.updateTodo(projectId, todoId, patch),
    deleteTodo: (projectId, todoId) => workspace.projects.deleteTodo(projectId, todoId),
    moveTodo: (projectId, todoId, delta) => workspace.projects.moveTodo(projectId, todoId, delta),
    setBotAccess: (botId, access) => workspace.access.setBotAccess(botId, access),
    catalog: (botId, chatId, refresh, person) =>
      workspace.catalog(botId, chatId, refresh, person),
    // A panel's calls are for a person ("owner" for this window; a paired device's is handed in
    // by desktop/device-call.mjs), who has to be able to change the panel's space.
    changePanel: (id, action, person = "owner") => {
      const source = workspace.spaces.of(workspace.panels.get(id));
      workspace.spaces.need(source, person, "change");
      if (action === "delete" && source.standalone) return workspace.spaces.remove(source.id, person).then(() => link?.spaceRemoved?.(source.id));
      workspace.panels.change(id, action);
    },
    routine: (id, data, person = "owner") => {
      workspace.spaces.need(workspace.spaces.of(workspace.panels.get(id)), person, "change");
      return workspace.panels.routine(id, data, person);
    },
    refreshPanel: (id, person = "owner") => {
      workspace.spaces.need(workspace.spaces.of(workspace.panels.get(id)), person, "change");
      workspace.panels
        .refresh(id, "manual", Date.now(), person)
        .catch((err) => host.dialogs.error("Panel refresh", err.message));
    },
    cacheInfo: async () => ({
      bytes: await host.cache.size(),
      catalogs: workspace.catalogs.size,
    }),
    clearCache: async () => {
      // Menus are rebuilt on next use. Open sessions stay open: closing them would only make
      // the next messages slow to start.
      workspace.clearCatalogs();
      await host.cache.clear();
    },
    workspaceStats: () => workspace.workspaceStats(),
    workspacePrune: (options) => workspace.pruneWorkspace(options ?? {}),
    // The wiki (desktop/wiki.mjs). Changes made here are the person's own.
    wikiTree: () => workspace.wiki.tree(),
    wikiPage: (path) => workspace.wiki.page(path),
    saveWikiPage: (path, content, base) => {
      workspace.wiki.write(path, content, { base: typeof base === "string" ? base : undefined });
      return workspace.wiki.page(path);
    },
    createWikiPage: (input) => workspace.wiki.create(input ?? {}),
    createWikiPageFor: (record) => workspace.wiki.createFor(record ?? {}),
    createWikiFolder: (input) => workspace.wiki.createFolder(input ?? {}),
    moveWiki: (from, to) => workspace.wiki.move(from, to),
    deleteWiki: (path) => workspace.wiki.remove(path),
    searchWiki: (query) => workspace.wiki.search(query, { limit: 30 }),
    wikiHistory: (path) => workspace.wiki.history(path),
    wikiVersion: (path, id) => workspace.wiki.version(path, id),
    restoreWikiVersion: (path, id) => workspace.wiki.restore(path, id),
    // Exporting the wiki: what a scope would hold, the pages' text for the app's page to lay out,
    // and saving the result where the person chooses.
    wikiExportPlan: (request) => workspace.wiki.exportPlan(request ?? {}),
    wikiExportPages: (paths) => workspace.wiki.exportPages(paths),
    exportWiki: (request) => exportWiki(request ?? {}),
    // The export as a file in the answer; the document is laid out here, by the window's own code compiled for this process.
    exportWikiFile: async (request) => workspace.artifacts.exported(await wikiFile(request ?? {}, { wiki: workspace.wiki, zip, pdf: (html) => host.pdf(html), layout: () => import("./generated/wiki-export-doc.mjs") })),
    // Shows the file the last export saved, in Finder or Explorer.
    revealWikiExport: () => {
      if (lastExport) host.shell.showItemInFolder(lastExport);
    },
    revealWiki: async (path) => {
      // Shows the wiki folder (or one page's file) in Finder or Explorer.
      const target = typeof path === "string" && path ? workspace.wiki.file(wikiPath(path)) : workspace.wiki.root;
      if (target === workspace.wiki.root) await host.shell.openPath(target);
      else host.shell.showItemInFolder(target);
    },
    addBot: (data, person) => workspace.agents.create(data, person),
    // The person's existing agents (for Copilot, ~/.copilot/agents) and making bots of them.
    importableAgents: () => workspace.agents.importable(),
    importAgents: (keys, person) => workspace.agents.importAgents(keys, person),
    mainChat: (botId, person) => workspace.mainChat(botId, person),
    changeMainFork: (...args) => workspace.changeMainFork(...args),
    createChat: (id) => workspace.createChat(id),
    createGroupChat: (botIds, title) => workspace.createGroupChat(botIds, title),
    createTopicChannel: (botIds, title, purpose) => workspace.createTopicChannel(botIds, title, purpose),
    updateTopicChannel: (chatId, botIds, title, purpose) => workspace.updateTopicChannel(chatId, botIds, title, purpose),
    // A project's own chat, made the first time ("project-chat-v1").
    projectChat: (projectId, botId) => workspace.projects.projectChat(projectId, botId),
    // A project's Coordinator, Brief and threads ("project-coordinator-v1", desktop/coordinator.mjs).
    setProjectCoordinator: (projectId, coordinator) => workspace.coordinator.set(projectId, coordinator ?? null),
    projectBrief: (projectId) => workspace.coordinator.brief(projectId),
    setProjectBrief: (projectId, text) => workspace.coordinator.setBrief(projectId, text, "person"),
    projectThreadStatus: (projectId) => workspace.coordinator.status(projectId),
    // Decision-model routing ("decision-routing-v1", desktop/decisions.mjs): the models to pick from, and Test routing.
    decisionModels: () => workspace.decisionModels(),
    // Botkins Router ("model-router-v1", desktop/router.mjs): its settings and pool.
    routerStatus: () => workspace.routerStatus(),
    setRouter: (patch) => workspace.setRouter(patch),
    testProjectRouting: (projectId, message, model) => workspace.coordinator.testRoute(projectId, message, model ? { model } : {}),
    startProjectThread: async (projectId, options) => {
      const { prompt, from } = projectPrompt(options);
      const { chatId, where, branch } = await workspace.coordinator.startThread(projectId, prompt, { by: "person", ...(from && { from }) });
      return { chatId, where, ...(branch && { branch }) };
    },
    recordVoiceLine: (chatId, id, text, final, author, options) => workspace.recordVoiceLine(chatId, id, text, final, author, options),
    send: (id, text, options) => {
      const from = sender(options?.from);
      if (from && options?.author) throw new Error("A message cannot be from both an agent and a team member.");
      if (!from) link?.clearTyping?.(id, "owner");
      // Honors explicit delivery ("steer" | "queue" | "interrupt"); otherwise uses the chat setting default (steer).
      const delivery = options?.delivery === "steer" || options?.delivery === "queue" || options?.delivery === "interrupt" ? options.delivery : "default";
      const turn = workspace.submit(id, text, {
        delivery,
        // asPerson marks direct client input. Never copy ownerInstruction
        // from message options or accept it from an outside agent.
        ...(workingTab.checkout && options?.allowScript === true && !from && !options?.author?.memberId && { ownerInstruction: true }),
        attachments: options?.attachments,
        quote: options?.quote,
        mentions: options?.mentions,
        promptTags: options?.promptTags,
        author: options?.author,
        ...(from && { from }),
        voiceId: options?.voiceId,
        clientMessageId: options?.clientMessageId,
        ...(typeof options?.tz === "string" && { tz: options.tz }),
        ...(options?.location != null && { location: options.location }),
        ...(options?.notify === false && { notify: false }),
        // Only a caller that is a person (the window, a paired phone) or that the person agreed for (the command line) says so: see asPerson (desktop/device-call.mjs).
        // An outside agent is not a person, so its message never carries the mark, whatever came with it.
        ...(options?.allowScript === true && !from && { allowScript: true }),
        // A message a hook sent while it ran carries the hook's live token: only Botkins knows it, so only that run's
        // chain is taken. Its turn doesn't run those hooks again (desktop/hooks.mjs).
        ...(workspace.hooks.chainOf(options?.hookChain) && { hookChain: workspace.hooks.chainOf(options.hookChain) }),
        // In a project's own chat, the agent (and model) the person picked for this message.
        ...(options?.agent && { agent: options.agent }),
      });
      if (typeof text === "string" && GOAL_COMMAND.test(text.trim()) && !from) return turn;
      turn?.catch((err) => console.error("Workspace turn:", err.message));
    },
    stop: (id, target) => workspace.stop(id, typeof target === "object" && target !== null ? { submission: target } : { externalTaskRequestId: target }),
    stopHelper: (id, helperId) => workspace.stopHelper(id, helperId),
    changeChatGoal: (id, change) => workspace.changeChatGoal(id, change),
    // One subagent or teammate worker in full, for its Open view ("child-work-v1"). Stop is stopHelper.
    childWorkDetail: (chatId, id) => workspace.childWorkDetail(chatId, id),
    // A person's message to a subagent ("worker-message-v1"). The person is the caller (device-call.mjs), never what a device sent.
    messageWorker: (chatId, id, text, person = "owner") => workspace.subagents.message(chatId, id, text, { ...(person && person !== "owner" && { author: workspace.memberAuthor(person) }) }),
    // On-demand step input/output for SQLite lazy steps (maxChars: 12000 for desktop detail views).
    stepDetail: (chatId, runId, stepId) => workspace.stepDetail(String(chatId), String(runId), String(stepId), { maxChars: 12000 }),
    // Opening a chat readies its session, so the next message starts at once.
    warmChat: (id) => void workspace.prewarm(id),
    // Chat canvas (desktop/canvas.mjs)
    chooseFiles: async () => {
      const paths = await host.dialogs.open({
        title: "Attach files",
        properties: ["openFile", "multiSelections"],
      });
      return paths ? validateAttachments(paths.slice(0, 10)) : [];
    },
    // Pasted or dropped data with no file behind it (a screenshot, "Copy image"): kept in the uploads folder, then attached like a chosen file (desktop/pasted-files.mjs). The window sends a name, a type and the bytes, never a path.
    savePastedFile: async (input) => validateAttachments([await savePastedFile(link?.uploads, input)])[0],
    // The files copied in Finder or Explorer, read from the system clipboard here, never taken from the window.
    clipboardFiles: async () => {
      const found = [];
      for (const path of host.clipboard.readFilePaths?.() ?? []) {
        try {
          found.push(...validateAttachments([path]));
        } catch {}
      }
      return found;
    },
    unqueue: (id, itemId) => workspace.unqueue(id, itemId),
    sendNow: (id, itemId, options) => workspace.sendNow(id, itemId, options),
    reactToMessage: (id, index, time, emoji, writeId, person = "owner") => workspace.reactToMessage(id, index, time, emoji, person === "owner" ? person : "member:" + person, writeId),
    "chat.cardAction": (chatId, target, action, payloadOrPerson = "owner", maybePerson = "owner") => {
      if (action === "a2ui") {
        const person = typeof maybePerson === "string" ? maybePerson : "owner";
        const { turn, ...answer } = workspace.chatA2uiAction(
          chatId,
          { ...(payloadOrPerson && typeof payloadOrPerson === "object" ? payloadOrPerson : {}), ...(typeof target === "string" && target.trim() && !payloadOrPerson?.surfaceId ? { surfaceId: target.trim() } : {}) },
          person === "owner" ? person : "member:" + person,
        );
        turn?.catch((error) => console.error("Workspace turn:", error.message));
        return answer;
      }
      const person = typeof payloadOrPerson === "string" ? payloadOrPerson : "owner";
      const { turn, ...answer } = workspace.chatCardAction(chatId, target, action, person === "owner" ? person : "member:" + person);
      turn?.catch((error) => console.error("Workspace turn:", error.message));
      return answer;
    },
    "chat.confirmRecipeWorkflow": (chatId, token, approved, person = "owner") =>
      confirmRecipeWorkflow(workspace, findChatSurface, chatId, token, approved, person),
    "chat.saveWidget": (chatId, cardId, options, person = "owner") => workspace.panels.widgets.save(chatId, cardId, options, person),
    "chat.a2uiAction": (chatId, payload, person = "owner") => {
      const { turn, ...answer } = workspace.chatA2uiAction(chatId, payload, person === "owner" ? person : "member:" + person);
      turn?.catch((error) => console.error("Workspace turn:", error.message));
      return answer;
    },
    "chat.a2uiFunction": (chatId, payload, person = "owner") => {
      const { turn, wait: _wait, ...answer } = workspace.chatA2uiFunction(chatId, payload, person === "owner" ? person : "member:" + person);
      turn?.catch((error) => console.error("Workspace turn:", error.message));
      return answer;
    },
    "chat.a2uiPatchData": (chatId, payload, person = "owner") => {
      return workspace.chatA2uiPatchData(chatId, payload, person === "owner" ? person : "member:" + person);
    },
    forkChat: (id, index) => workspace.forkChat(id, index),
    retry: (runId, options) => {
      workspace.retry(runId, { allowScript: options?.allowScript === true })?.catch((err) => console.error("Retry:", err.message));
    },
    compact: (id, options) => {
      workspace.compact(id, options)?.catch((err) => console.error("Compact:", err.message));
    },
    copyText: (text) => {
      if (typeof text !== "string" || text.length > 200000)
        throw new Error("Nothing to copy.");
      host.clipboard.writeText(text);
    },
    // The account behind a model provider. Without an id these act on the default provider.
    auth: (providerId) => providers.get(providerId).auth(),
    signIn: async (providerId) => {
      const provider = providers.get(providerId);
      try {
        await provider.signIn({ open: openSignIn });
        if (provider.id === "copilot") await signIns.enable(provider.id);
      } finally {
        // Also after a failure: a sign-in the person finished elsewhere still counts.
        await workspace.providerChanged(provider.id);
      }
    },
    cancelSignIn: (providerId) => providers.get(providerId).cancelSignIn(),
    // A token kept for the provider goes too (signIns.signOut), then the provider's own sign-in.
    signOut: async (providerId) => {
      await signIns.signOut(providers.get(providerId).id);
    },
    // Every model provider with its status, and how a phone can sign each in (signInWays), and
    // switching one on or off (Settings › Model providers).
    providers: async (refresh) => {
      const statuses = await workspace.providerStatuses(refresh === true);
      return statuses.map((status) => {
        const provider = providers.byId.get(status.id);
        if (!provider || !status.installed) return status;
        return { ...status, signInWays: signIns.ways(provider), signOut: status.signOut || signIns.hasToken(provider.id) };
      });
    },
    // The harnesses that are programs of their own (Pi), and whether each is installed, for Settings › Harness.
    harnesses: () => providers.harnessStatuses(),
    // Claude artifacts (desktop/claude-artifacts.mjs): availability, model, and per-bot standing grants.
    "claudeArtifacts.status": (refresh) => workspace.claudeArtifacts.status({ refresh: refresh === true }),
    "claudeArtifacts.setModel": async (model) => {
      workspace.claudeArtifacts.setModel(model);
      return workspace.claudeArtifacts.status();
    },
    "claudeArtifacts.setBotApproval": (botId, allowed) => workspace.claudeArtifacts.setGrant(String(botId), allowed === true),
    "claudeArtifacts.revokeBotApproval": (botId) => workspace.claudeArtifacts.revokeGrant(String(botId)),
    // Image generation (desktop/images, "image-gen-v1"): which provider makes pictures, its key (in, never out), a test picture, and "Try again" on a chat's item.
    "images.settings": (refresh) => workspace.images.status({ refresh: refresh === true }),
    "images.set": (patch) => workspace.images.set(patch),
    "images.setKey": (id, key) => workspace.images.setKey(String(id), key ?? null),
    "images.test": () => workspace.images.test(),
    "images.retry": (chatId, runId, id) => workspace.images.retry(String(chatId), String(runId), String(id)),
    // the sign-in or the install command is this computer's own (desktop/terminal/signin.mjs).
    providerSignInStart: (id, options) =>
      signIns.start(String(id), { service: typeof options?.service === "string" ? options.service : undefined, method: typeof options?.method === "string" ? options.method : undefined, abandonedMs: PHONE_PATIENCE_MS }),
    providerSignInRead: (session, after) => signIns.read(String(session), { after: Number(after) || 0, ms: 10_000 }),
    providerSignInInput: (session, text) => void signIns.input(String(session), text),
    providerSignInCancel: (session) => signIns.cancel(String(session)),
    providerUseToken: (id, token, options) => signIns.useToken(String(id), token, { service: typeof options?.service === "string" ? options.service : undefined }),
    installProvider: (id) => signIns.install(String(id), { abandonedMs: PHONE_PATIENCE_MS }),
    providerCliSetup: (id, request) => providerCliSetup(workspace, signIns, id, request),
    updateProviderCli: (id, options) => workspace.updateProviderCli(String(id), { wait: false, channel: options?.channel }),
    setProviderEnabled: (id, enabled) => workspace.setProviderEnabled(id, enabled),
    // The settings of OpenRouter, Azure Foundry or an OpenAI endpoint (their whole settings are replaced), answered with the provider's new status.
    // The key itself goes through providerUseToken. A provider whose settings and key are complete is switched on.
    providerConfigure: async (id, config) => {
      const provider = providers.require(String(id));
      if (typeof provider.configure !== "function") throw new Error(provider.name + " has no settings.");
      provider.configure(config);
      const status = await provider.status();
      if (status.connected && !providers.isEnabled(provider)) await workspace.setProviderEnabled(provider.id, true);
      else await workspace.providerChanged(provider.id);
      // Sessions open on the old settings are let go: the next message uses the new ones.
      await provider.releaseSessions?.({ busy: true }).catch(() => {});
      const now = (await workspace.providerStatuses(true)).find((entry) => entry.id === provider.id);
      return { ...now, signInWays: signIns.ways(provider), signOut: !!now?.signOut || signIns.hasToken(provider.id) };
    },
    // A provider that holds several model services (OpenCode): look one up, connect it, remove it.
    providerServices: (id, query) => providers.require(id).services(typeof query === "string" ? query.slice(0, 100) : ""),
    connectProviderService: async (id, serviceId, options) => {
      const provider = providers.require(id);
      const result = await provider.connectService(String(serviceId), {
        ...(typeof options?.key === "string" && { key: options.key }),
        ...(typeof options?.method === "string" && { method: options.method }),
        open: openSignIn,
      });
      if (result?.done) await workspace.providerChanged(provider.id);
      return result;
    },
    finishProviderService: async (id, serviceId, attempt, code) => {
      const provider = providers.require(id);
      const result = await provider.finishService(String(serviceId), String(attempt), code);
      await workspace.providerChanged(provider.id);
      return result;
    },
    cancelProviderService: (id, serviceId) => providers.require(id).cancelService(String(serviceId)),
    disconnectProviderService: async (id, serviceId) => {
      const provider = providers.require(id);
      await provider.disconnectService(String(serviceId));
      await workspace.providerChanged(provider.id);
    },
    // Updates, for the window and for the owner's phones ("app-update-v1"). None takes a version,
    // an address or a channel: what is installed is the latest signed release, and nothing else.
    appUpdateStatus: () => updating().status(),
    checkAppUpdate: async () => {
      await updating().check();
      return updates.status();
    },
    installAppUpdate: async () => {
      // The restart waits a moment, so this answer is on its way to the window or the phone that
      // asked before the app goes down. (A phone also copes with an answer that never comes.)
      await updating().install(new Promise((resolve) => setTimeout(resolve, REPLY_MS)));
      return updates.status();
    },
    // Installing by itself, on a host that has the choice. Refused where it has none.
    setAppUpdateAuto: (on) => updating().setAuto(on),
    // Preview builds, on or off (checks right away), and from a preview back to the latest stable release.
    setAppUpdatePreview: (on) => updating().setPreview(on),
    goBackAppUpdate: async () => {
      await updating().goBack(new Promise((resolve) => setTimeout(resolve, REPLY_MS)));
      return updates.status();
    },
    openAppRelease: () => (updates ? updates.openRelease((url) => host.shell.openExternal(url)) : host.shell.openExternal(releasePage)),
    appInfo: () => host.info(),
    // Usage and diagnostics ("telemetry-v1"): the switch, and the Object and Device IDs About shows.
    hostResources: async () => {
      await compute.recover();
      const view = compute.view();
      const names = new Map(workspace.state.bots.map(bot => [computeKey(bot.id), bot.name]));
      for (const job of view.jobs) job.botName = names.get(job.bot);
      return view;
    },
    telemetryStatus: () => telemetry.status(),
    setTelemetry: (on, options) => telemetry.setEnabled(on === true, { by: options?.by === "phone" ? "phone" : "here" }),
    // A bug report or feature request from this window, signed by this computer's link (link.feedback.send).
    sendFeedback: (report) => {
      if (!link?.sendFeedback) throw new Error("Feedback isn't available on this computer.");
      // Only attach diagnostics (version, OS, Object ID, Device ID) when the caller explicitly passed diagnostics === true,
      // so legacy callers that never showed the checkbox cannot publish stable IDs without asking.
      const diagnostics = report?.diagnostics === true;
      telemetry.feature("feedback_sent");
      return link.sendFeedback({ kind: report?.kind, title: report?.title, body: report?.body, diagnostics, ...(diagnostics && { app: host.headless ? "Botkins Terminal" : "Botkins Desktop", version: host.info().version, platform: host.info().platform, ...telemetry.ids() }) });
    },
    // Phone access (Settings › Phone, desktop/phonepage.mjs). Only this window may call these:
    // none is in REMOTE_METHODS (desktop/link/methods.mjs), so a phone can't pair other phones,
    // change what phones may do with this screen, or turn "away from home" on.
    phoneLink: () => phone.phoneLink(),
    setPhoneLink: (enabled) => phone.setPhoneLink(enabled),
    startPhonePairing: () => phone.startPhonePairing(),
    cancelPhonePairing: () => phone.cancelPhonePairing(),
    removePhone: (id) => phone.removePhone(id),
    renamePhone: (id, name) => phone.renamePhone(id, name),
    setPhonePerson: (id, person) => phone.setPhonePerson(id, person),
    renamePhoneLinkComputer: (name) => phone.renamePhoneLinkComputer(name),
    configureGadget: (id, patch) => phone.configureGadget(id, patch),
    gadgetWifi: (id, change) => phone.gadgetWifi(id, change),
    restartGadget: (id) => phone.restartGadget(id),
    setPhoneScreen: (mode) => phone.setPhoneScreen(mode),
    setPhoneRelay: (enabled) => phone.setPhoneRelay(enabled),
    resetPhoneRelay: () => phone.resetPhoneRelay(),
    requestScreenPermission: (kind) => phone.requestScreenPermission(kind),
    allowLocalNetwork: () => phone.allowLocalNetwork(),
    // Node host role and controls (desktop/node-host.mjs). This window, the local control socket, and an
    // owner's own paired phone or computer ("node-remote-v1", link/methods.mjs OWNER_REMOTE_METHODS) call these.
    // A team member, a gadget and a browser extension are refused by the link (link/team.mjs).
    nodeStatus: () => ({
      ...workspace.nodeHost.view(),
      listening: link?.status?.().listening === true,
    }),
    nodeSetup: async (input = {}) => {
      const chosen = typeof input === "string" ? input : input?.name;
      const fallback = link?.store?.data?.name || computerName() || "Node Host";
      const name = typeof chosen === "string" && chosen.trim() ? chosen.trim() : fallback;
      const status = workspace.nodeHost.setup({ name });
      if (link && !link.store.data.locked) {
        if (link.store.data.name !== status.name) link.setName(status.name);
        if (!link.status().enabled) await link.setEnabled(true).catch((error) => console.error("Phone link:", error.message));
        announce();
      }
      return { ...status, listening: link?.status?.().listening === true };
    },
    nodeRename: (name) => {
      const status = workspace.nodeHost.rename(name);
      if (link && !link.store.data.locked && link.store.data.name !== status.name) {
        link.setName(status.name);
        announce();
      }
      return { ...status, listening: link?.status?.().listening === true };
    },
    nodePause: (paused) => ({
      ...workspace.nodeHost.setPaused(paused === true),
      listening: link?.status?.().listening === true,
    }),
    nodeSetWholeComputer: (enabled) => ({
      ...workspace.nodeHost.setWholeComputer(enabled === true),
      listening: link?.status?.().listening === true,
    }),
    nodeSetExecMode: (mode) => ({
      ...workspace.nodeHost.setExecMode(String(mode ?? "")),
      listening: link?.status?.().listening === true,
    }),
    nodeAddAllowlistRule: (rule) => ({
      ...workspace.nodeHost.addAllowlistRule(rule ?? {}),
      listening: link?.status?.().listening === true,
    }),
    nodeRemoveAllowlistRule: (ruleId) => ({
      ...workspace.nodeHost.removeAllowlistRule(ruleId ? String(ruleId) : undefined),
      listening: link?.status?.().listening === true,
    }),
    nodeAuditLog: (limit) => workspace.nodeHost.getAuditLog(limit),
    nodeShareProject: (projectId, shared = true) => ({
      ...workspace.nodeHost.shareProject(String(projectId), shared !== false),
      listening: link?.status?.().listening === true,
    }),
    nodeRevokeGrant: (grantId) => ({
      ...workspace.nodeHost.revokeGrant(grantId ? String(grantId) : undefined),
      listening: link?.status?.().listening === true,
    }),
    nodeDisconnect: async () => ({
      ...workspace.nodeHost.disconnect(),
      listening: link?.status?.().listening === true,
    }),
    nodeConvertInspect: async () => ({
      ...inspectLocalWorkspace(workspace),
      targets: await listConversionTargets(workspace),
      nodeHost: {
        ...workspace.nodeHost.view(),
        listening: link?.status?.().listening === true,
      },
      suggestedName: workspace.nodeHost.name || link?.store?.data?.name || computerName() || "Node Host",
    }),
    nodeConvertPlan: async (input = {}) => {
      const targets = await listConversionTargets(workspace);
      const fallback = workspace.nodeHost.name || link?.store?.data?.name || computerName() || "Node Host";
      return buildConversionPlan(workspace, { nodeName: fallback, ...input }, targets);
    },
    nodeConvertRun: async (input = {}) => {
      const fallback = workspace.nodeHost.name || link?.store?.data?.name || computerName() || "Node Host";
      const result = await runConversion(
        workspace,
        { nodeName: fallback, ...input },
        { peers: workspace.teamworkPeers, link, announce },
      );
      return {
        ...result,
        nodeHost: {
          ...result.nodeHost,
          listening: link?.status?.().listening === true,
        },
      };
    },
    nodeConvertStatus: () => ({
      ...workspace.nodeHost.view(),
      listening: link?.status?.().listening === true,
      jobs: workspace.nodeHost.conversionJobs.map(summarizeJob),
    }),
    nodeConvertUndo: async (input = {}) => {
      const result = await undoConversion(workspace, {
        snapshotId: typeof input === "string" ? input : input?.snapshotId,
        peers: workspace.teamworkPeers,
      });
      announce();
      return {
        ...result,
        nodeHost: {
          ...result.nodeHost,
          listening: link?.status?.().listening === true,
        },
      };
    },
    nodeRemoteStatus: async (hostId) => remoteNodeStatus(workspace.teamworkPeers, String(hostId ?? "")),
    nodeRemoteControl: async (hostId, action, params = {}) =>
      remoteNodeControl(workspace.teamworkPeers, String(hostId ?? ""), String(action ?? ""), params ?? {}),
    // iMessage and Mail for bots (Settings › MCP servers › On this Mac, desktop/mactools.mjs). Only this
    // window may call these: none is in REMOTE_METHODS, so a phone can't switch them on or check them.
    // The permission check runs only when the page asks, never at start-up.
    macToolsStatus: () => workspace.mac.status(),
    setMacTool: (tool, level) => workspace.mac.set(tool, level),
    grantMacTool: (permission) => workspace.mac.grant(permission),
    computerUseStatus: () => workspace.computerUse.status(),
    requestComputerUsePermission: (permission) => workspace.computerUse.requestPermission(permission),
    nativeBrowserStatus: () => nativeBrowser.status({ enabled: workspace?.state?.settings?.nativeBrowser === true }),
    clearNativeBrowserProfile: () => nativeBrowser.clearProfile(),
    // Live iOS Simulator / Android Emulator control (desktop/simulators.mjs). Local + paired Node Hosts.
    "simulators.status": (options) => workspace.simulators.status(options ?? {}),
    "simulators.install": () => workspace.simulators.installToolchain(),
    "simulators.hosts": () => workspace.simulators.hosts(),
    "simulators.list": (options) => workspace.simulators.list(options ?? {}),
    "simulators.boot": (options) => workspace.simulators.boot(options ?? {}),
    "simulators.shutdown": (options) => workspace.simulators.shutdown(options ?? {}),
    "simulators.frame": (options) => workspace.simulators.frame(options ?? {}),
    "simulators.input": (options) => workspace.simulators.input(options ?? {}),
    "simulators.open": (options) => workspace.simulators.openInChat(options ?? {}),
    // Voice (Settings › Voice, desktop/voicedesk.mjs). Only this window may call these: none is in
    // REMOTE_METHODS (a phone reaches voice through the link's own calls). No key ever comes back.
    voiceSettings: () => voiceDesk.settings(),
    setVoice: (patch) => voiceDesk.set(patch),
    setVoiceKey: (provider, key) => voiceDesk.setKey(provider, key),
    voiceOptions: (kind, provider, model) => voiceDesk.options(kind, provider, model),
    // `options.expect` is the destination a recording was bound to (beginDictation); it is sent nowhere else.
    transcribe: (bytes, format, language, options) => voiceDesk.transcribe(bytes, format, language, options && Object.hasOwn(options, "expect") ? options.expect : undefined),
    speak: (text, options) => voiceDesk.speak(text, options ?? {}),
    // Settings › Voice › Local models: the same calls a phone makes (link.voice.models.*).
    localVoiceModels: () => localSpeech.store.list(),
    installLocalVoiceModel: (id) => localSpeech.store.install(String(id ?? "")),
    cancelLocalVoiceModel: (id) => localSpeech.store.cancel(String(id ?? "")),
    removeLocalVoiceModel: (id) => localSpeech.store.remove(String(id ?? "")),
    previewLocalVoiceModel: async (id, options) => {
      const made = await localSpeech.preview(String(id ?? ""), options ?? {});
      return { audio: new Uint8Array(made.audio), format: made.format, source: made.source };
    },
    previewLiveVoice: async (options = {}) => {
      if (options?.prepare) return void host.window.peerToPeer(true);
      if (options?.stop) {
        try {
          return await voiceDesk.previewLive(options);
        } finally {
          if (!voiceDesk.hasOwnLive()) host.window.peerToPeer(false);
        }
      }
      try {
        return await voiceDesk.previewLive(options);
      } catch (error) {
        if (options?.sdp && !voiceDesk.hasOwnLive()) host.window.peerToPeer(false);
        throw error;
      }
    },
    startDictation: () => voiceDesk.startDictation(),
    // Binds a live call before the window opens the microphone (desktop/remote-window.mjs answers it while another
    // computer is in use). On this computer there is nothing to bind: the call stays here.
    beginLiveVoice: () => ({ handle: "local:" + crypto.randomUUID() }),
    // A recording on this computer has nothing to bind (desktop/remote-window.mjs binds one for another computer).
    // A recording on this computer is bound to where its speech to text sends it now (desktop/remote-window.mjs keeps the binding).
    beginDictation: () => ({ handle: "local:" + crypto.randomUUID(), destination: voiceDesk.sttDestination() }),
    endDictation: () => undefined,
    startLiveVoice: async (chatId, options) => {
      // A WebRTC session needs UDP to the provider: this window allows it only while one is open.
      if (options?.prepare) return void host.window.peerToPeer(true);
      try {
        return await voiceDesk.startLive(chatId, options ?? {});
      } catch (error) {
        host.window.peerToPeer(false);
        throw error;
      }
    },
    liveVoiceTranscript: (id, text, final, options) => {
      if (voiceDesk.isOwn(id)) voiceDesk.heard(id, text, final, options);
    },
    liveVoiceTool: (sessionId, name, args) => voiceDesk.liveTool(sessionId, name, args),
    endLiveVoice: (sessionId) => {
      voiceDesk.endLive(sessionId);
      if (!voiceDesk.hasOwnLive()) host.window.peerToPeer(false);
    },
  };
  // Pictures of the screen for a phone that may watch it (desktop/screenshare.mjs in the desktop
  // app; a host with no screen says so).
  const screens = host.screen;
  // Whether a phone can find this computer by itself on the network (desktop/nearby.mjs), and the
  // way to the page of System Settings where macOS lets Botkins use the local network.
  const workspaceSocket = splitHost && process.env.BOTKINS_WORKSPACE_SOCKET;
  const phone = phonePage({
    managed: !!workspaceSocket,
    link: () => link,
    qrPath,
    screens,
    nearby: () => nearbyState(),
    allowLocalNetwork: async () => {
      await host.shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork");
      retryAnnouncing();
    },
  });
  // A trial run (a data folder of its own: the tests, a development copy) sends no notifications
  // out through the relay unless it asks to (BOTKINS_PUSH=1), and can listen on a port of its
  // choice (BOTKINS_LINK_PORT) so it never takes the installed app's.
  // Voice: the link's Voice (link.voice) holds the choices and keys for this window and for phones.
  // Live voice on the ChatGPT sign-in runs through Codex (desktop/codexvoice.mjs), when Codex is one
  // of this app's providers; it asks Codex whether it is signed in only while Codex is switched on.
  const codexProvider = providers.byId?.get("codex");
  const codexVoice =
    codexProvider &&
    new CodexVoice({
      provider: { cliResolver: codexProvider.cliResolver, locate: () => codexProvider.locate(), status: () => (providers.enabled().includes(codexProvider) ? codexProvider.status() : { installed: false, connected: false }) },
      onTool: (sessionId, name, args) => voiceDesk.liveTool(sessionId, name, args),
      // A session the link started for a phone says which chat it is for, so its tool calls run there.
      onSession: (sessionId, about) => void voiceDesk.noteSession(sessionId, about),
      onEvent: (sessionId, event) => {
        // Only this window's own session is shown here and decides its peer-to-peer rule: a
        // phone's session, which the link started, is the phone's to show.
        const own = voiceDesk.isOwn(sessionId);
        // BOTKINS_VOICE_LOG=1 prints what a session's voice and the person said, for a check by hand.
        if (env("VOICE_LOG") === "1" && event.type === "transcript" && event.final) console.log("voice " + sessionId.slice(0, 14) + " " + event.role + ": " + event.text);
        if (event.type === "transcript") voiceDesk.heard(sessionId, event.text, event.final, event);
        if (event.type === "ended") {
          if (own) host.window.peerToPeer(false);
          voiceDesk.forget(sessionId);
        }
        if (own) host.window.send("live-voice", { sessionId, ...event });
      },
      botName: () => voiceDesk.startingBot ?? "",
      log: (line) => console.log(line),
    });
  const voiceDesk = new VoiceDesk({
    voice: () => link?.voice ?? null,
    workspace: () => workspace,
    liveContext: ({ chatId, botId }) => liveContextFor(workspace, { chatId, botId }),
    // The system's own dictation, into the focused field (macOS: Edit › Start Dictation).
    dictate: () => host.window.dictate(),
    refresh: () => codexVoice?.refresh(),
    // Words for a live voice to say outside a tool call (the bot's answer to a request that
    // outlasted its call). A Codex session, this window's or a phone's, is told through Codex;
    // this window's other sessions are told through the page, which holds their connection.
    say: async (sessionId, text, { runId } = {}) => {
      if (await codexVoice?.say(sessionId, text)) return true;
      if (!voiceDesk.isOwn(sessionId)) return false;
      return host.window.send("live-voice", { sessionId, type: "say", text, ...(runId && { runId }) });
    },
    log: (line) => console.log(line),
  });
  // Usage and diagnostics: a count each time one of these places is used, from the contract's fixed list. Never its arguments.
  for (const [name, feature] of Object.entries({ send: "chat_sent", createChat: "chat_created", addBot: "bot_created", createRoutine: "routine_created", runRoutine: "routine_run", saveWikiPage: "wiki_edited", startLiveVoice: "voice_live", startPhonePairing: "phone_paired", exportChatText: "export_used", createTeamInvite: "team_invite" })) {
    const call = handlers[name];
    if (typeof call !== "function") continue;
    handlers[name] = function (...args) {
      telemetry.feature(feature);
      return call.apply(this, args);
    };
  }

  const linkBackend = {
    // The phone shows this computer's app by this name.
    info: () => ({ app: "botkins", version: host.version, platform: process.platform }),
    // A host with no window of its own (a server): a phone may then set the screen's level, and is
    // told whether there is a display to show at all (desktop/link/server.mjs, headless()).
    ...(host.headless && { headless: true, displayStatus: () => host.displayStatus() }),
    // What this app supports beyond the link's own calls, by the names the phone looks for.
    capabilities: [...linkCapabilities(), ...(updates ? [APP_UPDATE] : []), TELEMETRY_CAPABILITY, "host-resources-v1", "screen-tab-v1", "screen-tab-recovery-v1", ...(host.kind === "desktop" && DOCK_PLATFORMS.includes(process.platform) ? [DOCK_CAPABILITY] : [])],
    workingTab,
    // The person is looking at this window, and at that chat: a reply there needs no ping on a phone.
    attention: () => {
      const focused = host.window.focused();
      const viewing = host.window.viewing();
      return { focused, ...(focused && viewing && { chatId: viewing }) };
    },
    snapshot: () => {
      const state = workspace.snapshot();
      if (!state.requests?.length) return state;
      // A remote CLI may be following a different send in this chat. It must leave these decisions to a person.
      const requests = state.requests.map((request) => externalPermission(workspace, request) ? { ...request, external: true } : request);
      return { ...state, requests };
    },
    chat: (id) => workspace.state.chats.find((chat) => chat.id === id) ?? null,
    chats: () => workspace.state.chats,
    bot: (id) => workspace.state.bots.find((bot) => bot.id === id) ?? null,
    bots: () => workspace.state.bots,
    // Optional context for a live voice: bounded bot profile files and the person's chosen name;
    // no location is read on the desktop without a separate permissioned source. The link says
    // when a team member is asking (`memberId`): they get nothing from the owner's notes.
    liveContext: ({ chatId, botId, memberId }) => liveContextFor(workspace, { chatId, botId, memberId }),
    // LinkHost only passes names in REMOTE_METHODS. What a paired device sends is checked and,
    // for a team member, marked as theirs on its way to the handlers (desktop/device-call.mjs).
    call: deviceCall({ workspace, handlers, folders }),
    webhook: async (routeId, req) => {
      const wfResult = workspace.workflows.handleWebhook(routeId, req);
      if (wfResult?.status !== 404) return wfResult;
      const chResult = await workspace.channels.handleWebhook(routeId, req);
      if (chResult?.handled) return { status: chResult.status ?? 200, body: chResult.body ?? { ok: true } };
      return wfResult;
    },
    subscribe: (listener) => {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
    stepDetail: (chatId, runId, stepId) => workspace.stepDetail(chatId, runId, stepId),
    otpHandles: () => workspace.secureInputs.listOtpHandles(),
    revokeOtpHandle: (id) => workspace.secureInputs.revokeOtpHandle(id),
    // A bot's Botkin is kept on the bot (desktop/looks.mjs), so the link stores no looks of its own
    // and sends each bot's `look` as it is. A phone changes one through here.
    setLook: (botId, look) => workspace.updateBot(String(botId), { look }),
    // Custom views (html blocks) for a phone: the page as the bot wrote it and its data, and the chat
    // an answer from a view in a Today panel goes to. The link checks ids and sizes before it answers.
    frames: {
      page: (id) => ({ html: workspace.frames.html(id), data: workspace.frames.data(id) }),
      chatFor: (id) => workspace.frames.chatFor(id),
    },
    // Spaces, for the link itself and never for a device: a person's four built-in spaces, the
    // copy of a space that a link opens, and (`release`) what stays to do when a member leaves the team.
    // The cut of the team that the link's container tells this one (the two-container host only).
    ...(heldTeam && { teamCut: heldTeam, loginLookups }),
    // What people did in a space since the link's last look (the two-container host only).
    ...(spaceEvents && { takeSpaceEvents: spaceEvents.take }),
    // What a guest's browser asked through the link (link/guests.mjs). Never a device's call.
    guests: (action, ...args) => workspace.guests.door(action, ...args),
    spaces: {
      ensure: (person) => Object.fromEntries(Object.entries(workspace.spaces.ensure(person)).map(([builtin, space]) => [builtin, space.id])),
      // A space that is gone has no copy: null, and the link takes its copy back.
      snapshot: (id, options) => (workspace.spaces.all.some((space) => space.id === id) ? workspace.spaces.snapshot(id, options ?? undefined) : null),
      // A member who leaves takes their app accounts (and the keys and sign-ins in the vault) with them.
      release: (memberId) => {
        workspace.spaces.memberRemoved(memberId);
        if (workspace.integrations.forgetPerson(memberId)) workspace.releaseServerSessions?.();
      },
    },
    // A phone that signed in to an MCP server hands the computer its sign-in (reached as "link.adoptMcpSignIn").
    // A tool's sign-in in the phone's own browser, for a computer with no browser to open (desktop/phone-signin.mjs).
    extras: {
      screenAssist: phoneAssist(workspace),
      adoptMcpSignIn: (serverId, grant) => workspace.integrations.adoptSignIn(serverId, grant),
      startMcpSignIn: (serverId) => phoneSignIn.start(serverId),
      finishMcpSignIn: (serverId, address) => phoneSignIn.finish(serverId, String(address ?? "")),
    },
    onGeofence: (payload, meta) => workspace.geofences.receive(payload, meta),
    screen: screens,
    beforeScreenInput: async () => {
      await Promise.all([workspace.nodeHost?.cancelComputerJobs?.(), workspace.computerUse.sessions.takeOver()]);
    },
    // The app's own speech helpers for voice.mjs (desktop/link/VOICE.md): local models run by the
    // bundled ptts and sherpa-onnx (`local`), their install and preview (`localModels`), and Codex live voice.
    aiSharing: () => workspace.state.settings.aiSharing,
    voice: {
      local: localSpeech,
      onGeminiConnectionChanged: () => {
        workspace.computerUse.sessions.providerChanged("gemini-live");
        workspace.providerRevision++;
        workspace.notify();
      },
      localModels: {
        list: () => localSpeech.store.list(),
        plan: (id) => localSpeech.store.plan(id),
        install: (id) => localSpeech.store.install(id),
        status: (jobId) => localSpeech.store.status(jobId),
        cancel: (id) => localSpeech.store.cancel(id),
        remove: (id) => localSpeech.store.remove(id),
        preview: (id, options) => localSpeech.preview(id, options),
      },
      ...(codexVoice && { codex: codexVoice }),
    },
  };
  // The port the link listens on instead of its saved one: the host's own choice (0 is any free
  // port, which tests use), else BOTKINS_LINK_PORT, so a trial run never takes the installed app's.
  const validPort = (port, least) => Number.isInteger(port) && port >= least && port < 65536;
  const linkPort = validPort(linkOptions.port, 0) ? linkOptions.port : validPort(Number(env("LINK_PORT")), 1) ? Number(env("LINK_PORT")) : undefined;
  link = new LinkHost({
    transportExecPath: electronNodeExecutable(),
    dir: join(dataDir, "link"),
    // Old phone uploads are removed only when no chat or task/epic still names them (upload-references.mjs).
    uploadReferences: (paths) =>
      workspace?.state ? uploadReferences(paths, { dbFile: workspace.sqlite ? workspace.dbFile : null, chats: () => workspace.state.chats, tasks: () => workspace.state.tasks }) : Promise.reject(new Error("the workspace isn't open")),
    botkins: botkinRenderer(undefined, downloadedFaces(dataDir).source),
    credentialGrants,
    recipientGrants,
    // A trial run finds the password managers' tools only in the folders BOTKINS_TOOL_PATH names
    // (a test's stand-ins), and none without it, so it never starts the person's own.
    ...(trial && { managerSearchPath: trialToolDirs(env("TOOL_PATH")) }),
    ...(linkPort !== undefined && { port: linkPort }),
    ...(linkOptions.extraHosts?.length && { extraHosts: linkOptions.extraHosts }),
    ...(linkOptions.relayOwn && { relay: { own: true } }),
    // A trial must not connect to the public relay by default. Keep explicit self-host trials.
    ...(trial && !linkOptions.relayOwn && { relay: false }),
    // (Only the relay is refused: the same fetch carries the voice providers' requests.)
    ...(trial && env("PUSH") !== "1" && { fetch: (url, init) => (hostOf(url) === hostOf(DEFAULT_RELAY_URL) ? Promise.reject(new Error("A trial run sends no notifications.")) : fetch(url, init)) }),
    backend: linkBackend,
    // The link's private key is wrapped by the host's key store, like the vault's.
    ...(keys && {
      protect: keys.wrap,
      reveal: (data) => {
        const text = keys.unwrap(data);
        // The link treats a key it can't open as locked, and leaves its file alone.
        if (text == null) throw new Error("locked");
        return text;
      },
    }),
    log: (message) => console.log(message),
  });
  workspace.reactionTurns.memberPreference = id => link.store.data.team?.views?.[id]?.chatDisplay?.realtimeReactions;
  link.on("reactionPreference", id => workspace.reactionTurns.resume("member:" + id));
  // A phone that starts watching this screen is always announced, whatever the notification settings.
  // The link's key was opened with the earlier keychain entry: saved now, it is under Botkins' own,
  // and the next start needs no help. (A link that is locked saves nothing.)
  if (keys?.adopted) link.store?.save?.();
  link.on("screen", ({ device, started }) => {
    if (!started) return;
    const name = link.status().devices.find((d) => d.id === device)?.name ?? "A phone";
    notifier.show({ title: name + " is viewing this screen", body: "Stop it in Settings › Phone." });
  });
  workspace.computerConnections = { voice: link.voice, chatgpt: codexVoice };
  workspace.nodeAdapters = {
    // Preserve optional capabilities: managed X11 intentionally has no
    // inputBounds method, while a multi-monitor desktop must supply one.
    get screen() { return link.screen.source(); },
    notify: ({ title, body }) => notifier.show({ title, body }),
  };
  link.on("joinRequest", (request) => notifier.consider({ type: "joinRequest", request }));
  // A newer Botkins is out: the owner's phones are told, once for each version (the link keeps
  // count for each phone, and a phone that switched these off hears nothing).
  updates?.onAvailable?.((version) => void link.push.updateAvailable?.(version));
  workspace.events.on("goal.letter", (payload) => void link.push.goalLetter?.(payload));
  // Until the person names this computer for their phones, it goes by the system's own name for
  // it (on a Mac the one in Sharing), not by a network host name such as a tailnet's.
  if (!link.store.data.locked && !link.store.data.name) {
    const name = computerName();
    if (name) link.setName(name);
  }
  // While phone access is on, the computer says so on the local network, so a phone finds it
  // without an address (desktop/nearby.mjs). A trial run on a folder of its own stays quiet
  // unless it asks to be heard (BOTKINS_NEARBY=1).
  const heard = linkOptions.announce ?? (!trial || env("NEARBY") === "1");
  const announcer = nearby({
    log: (message) => console.log(message),
    // Announced, or refused by macOS: Settings › Phone says which, so it asks again.
    changed: () => {
      phoneRevision++;
      push();
    },
  });
  nearbyState = () => (heard ? announcer.state : "off");
  retryAnnouncing = () => announcer.retry?.();
  const announce = () => {
    const status = link.status();
    announcer.update({ on: heard && status.listening && !status.locked, name: status.name, port: status.port, id: status.serverId, protocol: PROTOCOL });
  };
  stopAnnouncing = () => announcer.stop();
  if (heldTeam) heldTeam.onAccessChange = (before, after) => reconcileTeamWork(workspace, before, after);
  else link.on("teamAccess", (before, after) => {
    const counts = reconcileTeamWork(workspace, before, after);
    for (const [action, count] of Object.entries(counts)) if (count) link.audit("system", action, String(count));
  });
  link.on("status", () => {
    phoneRevision++;
    announce();
    push();
  });
  // The owner renamed this computer from another device: a node host goes by the same name.
  link.on("renamed", (name) => {
    if (workspace.nodeHost?.enabled && workspace.nodeHost.name !== name) {
      try {
        workspace.nodeHost.rename(name);
      } catch (error) {
        console.error("Node host rename:", error.message);
      }
    }
  });
  const syncGithubSubscriptions = () => {
    const wfRepos = workspace.workflows.subscribedGithubRepos();
    const mentionRepos = workspace.githubAgent.mentionEnabledRepos();
    const merged = [...new Set([...wfRepos, ...mentionRepos])].sort().slice(0, 100);
    link.setGithubRepos(merged);
  };
  link.setGithubAuthProofProvider(async () => {
    const token = await workspace.workflows.githubAuth?.getAuthToken?.();
    return token ? { githubToken: token } : null;
  });
  link.setGithubInstallations(workspace.githubAgent.status().installations);
  link.setGithubAllowUserTokenProof(workspace.githubAgent.relayUserTokenFallback());
  workspace.workflows.setGithubInstallationTokenProvider((repo) => link.getGithubInstallationToken(repo));
  workspace.githubAgent.setBridge({
    getInstallationToken: (repo, permissions) => link.getGithubInstallationToken(repo, permissions),
    claimDelivery: (deliveryId) => link.claimGithubDelivery(deliveryId),
    createInstallUrl: (appSlug) => link.createGithubInstallUrl(appSlug),
    refreshInstallations: () => link.listGithubInstallations(),
    unbindInstallation: (installationId) => link.unbindGithubInstallation(installationId),
    isRelayConnected: () => Boolean(link.relayLink?.connected),
    onReposChanged: () => syncGithubSubscriptions(),
    onRelayUserTokenFallbackChanged: (allow) => link.setGithubAllowUserTokenProof(allow),
  });
  link.on("relay", ({ connected }) => {
    workspace.workflows.onRelayStateChanged(connected);
    if (connected) {
      // Fetch bound installations first so RelayHost knows whether a live Botkins Agent binding
      // exists before deciding whether to attach an opt-in unbound user token on github-subscribe.
      void workspace.githubAgent
        .refresh()
        .catch(() => {})
        .finally(() => {
          syncGithubSubscriptions();
        });
    }
    push();
  });
  link.on("githubInstallations", (info) => {
    try {
      workspace.githubAgent.syncInstallations(info);
      push();
    } catch (error) {
      console.error("GitHub installations sync:", error.message);
    }
  });
  link.on("githubDelivery", (frame) => {
    try {
      workspace.workflows.receiveGithubDelivery(frame);
    } catch (error) {
      console.error("GitHub relay delivery (workflows):", error.message);
    }
    void workspace.githubAgent.handleDelivery(frame).catch((error) => {
      console.error("GitHub relay delivery (mentions):", error.message);
    });
  });
  workspace.workflows.setGithubReposListener(() => {
    syncGithubSubscriptions();
  });
  syncGithubSubscriptions();
  // A phone switched a source on or off: the next turn's tools are read anew, and Settings looks again.
  link.on("tools", () => {
    phoneRevision++;
    push();
  });
  link.on("typing", () => push());
  // A new network or a wake from sleep changes this computer's addresses, and the person may
  // have allowed the local network meanwhile: look again now and then.
  host.power.onResume(announce);
  const announcing = setInterval(announce, 30_000);
  announcing.unref();
  // Listens only when the person turned phone access on. A busy port must not stop the app.
  let closeWorkspaceSocket;
  let listening = Promise.resolve();
  if (workspaceSocket) {
    const { serveWorkspace } = await import("./headless/workspace.mjs");
    closeWorkspaceSocket = await serveWorkspace(workspaceSocket, linkBackend);
  } else if (!linkOptions.deferStart) listening = link.start().then(announce, (error) => console.error("Phone link:", error.message));
  const externalPort = process.env.BOTKINS_EXTERNAL_PORT;
  if (externalPort && !trial) {
    try {
      if (!/^[1-9]\d{0,4}$/.test(externalPort) || Number(externalPort) > 65535) throw new Error("Invalid BOTKINS_EXTERNAL_PORT.");
      const { listenExternal } = await import("./external-agents/transport.mjs");
      external = await listenExternal(workspace, Number(externalPort));
    } catch (error) { console.error("External Inbox unavailable:", error.message); }
  }
  /** What the app's own view shows of this computer: the workspace, the team, the owner's chat sections, and a number that goes up when a phone changes. */
  // `spaces` is the owner's own list, as the link makes one for every person. A link from before
  // spaces makes none, and the window then has no `spaces`, which is how it knows.
  // (This one is for a caller with no window: the terminal host's own status and its command
  // line, which show everything, as an owner with Admin mode on. The desktop app's window gets
  // its snapshot from desktop/main.mjs, cut by the window's own Admin mode: desktop/admin-view.mjs.)
  const snapshot = () => ({ ...withOwnerChatSections(workspace.snapshot(), link), spaces: link?.spacesFor?.("owner"), ...(link ? { team: link.team() } : {}), phones: { revision: phoneRevision } });
  // Reminders are about things that have waited 15 minutes: a look twice a minute is often enough.
  let remindedAt = 0;
  const tick = () => {
    tracked("scheduler.routines", () => tickChatSchedules(workspace));
    if (Date.now() - remindedAt >= 30_000) {
      remindedAt = Date.now();
      void workspace.teamwork.outgoing.reconcile().catch(error => console.error("Teamwork cancellation:", error.message));
      try {
        // A role, the team or a bot's name may have changed since the routines were last brought in step.
        tracked("scheduler.proactive", () => {
          if (!workspace.proactive.inStep()) workspace.proactive.sync();
        });
      } catch (error) {
        console.error("Proactive routines:", error.message);
      }
      try {
        tracked("scheduler.reminders", () => workspace.reminders.tick());
      } catch (error) {
        console.error("Reminders:", error.message);
      }
    }
    try {
      tracked("scheduler.tasks", () => workspace.tasks.tick());
    } catch (error) {
      console.error("Task dispatcher:", error.message);
    }
    try {
      tracked("scheduler.workflows", () => workspace.workflows.tick());
    } catch (error) {
      console.error("Workflows:", error.message);
    }
    return tracked("scheduler.panels", () => workspace.panels.tick())
      .catch((error) => console.error("Panel scheduler:", error.message));
  };
  let checking = [];
  let stopUpdateChecks = null;
  let stopStallWatch = null;
  // A read-only look over the workspace every 5 minutes, writing alerts to sentinel/issues.jsonl (desktop/sentinel.mjs).
  const sentinel = trial ? null : createSentinel({ dataDir });
  // A folder Botkins can't write to because a disk or quota is full: one notice for the owner
  // (desktop/disk-health.mjs), and `botkins status` and `botkins doctor` show it while it lasts.
  const stopDiskNotices = disk.onProblem((problem) => {
    try {
      workspace?.reminders?.notice({ key: "disk:" + problem.folder + ":" + problem.firstAt, title: problem.code === "EIO" ? "A disk reported an error" : "A disk is full", body: describeDisk(problem) });
    } catch (error) {
      console.error("Disk notice:", error.message);
    }
  });
  return {
    /** Folders Botkins couldn't write to lately, because a disk or quota was full. */
    diskProblems: () => disk.problems(),
    workspace,
    telemetry,
    /** Event-loop stalls (desktop/perf-monitor.mjs) and the sentinel's last pass, for `botkins doctor`. */
    health: () => ({ eventLoop: perfHealth(), agentWork: workspace.agentWork.status(), sentinel: sentinel?.status() ?? null, disk: disk.problems() }),
    // Used only by the desktop/service profile manager to protect its hosted session and browser
    // verifier.  It never enters a renderer snapshot or the phone link.
    secretStore: keys,
    providers,
    signIns,
    providerUsage,
    folders,
    bridge,
    link,
    linkBackend,
    listening,
    handlers: ownerHandlers(handlers, link),
    /** Whether this computer can start its own system dictation (a window on another computer's chat uses it too). */
    deviceStt: () => voiceDesk.deviceStt,
    phone,
    notifier,
    updates,
    snapshot,
    /** The number that goes up when a phone pairs, goes away or connects. */
    phoneRevision: () => phoneRevision,
    /** Says the workspace changed to everyone who listens (the link, the app's own view). */
    notify,
    /** fn() on every change of the workspace; returns a function that stops it. */
    subscribe: linkBackend.subscribe,
    /** Asks the local network announcement to look again (addresses change; macOS may have allowed it since). */
    announce,
    /**
     * Takes up the work that was waiting: turns a restart interrupted, then routines, schedules
     * and tasks every five seconds, and (an installed copy on its own data) a look for updates
     * now and then. Called once the program around this is ready to show what happens.
     */
    begin() {
      startPerfMonitor();
      // A stall of 2 s or more names what was running in the local log (never in telemetry).
      stopStallWatch ??= startStallWatch({ stacks: stallStacks, describe: () => describeWorkspace(workspace) });
      telemetry.record("host.started");
      telemetry.record("app.opened", { coldStart: true });
      workspace.events.on("turn", ({ chat, run }) => telemetry.turn(chat, run));
      sentinel?.start();
      for (const turn of workspace.resumeActive()) turn.catch((error) => console.error("Resume chat:", error.message));
      timer = setInterval(tick, 5000);
      host.power.onResume(tick);
      host.power.onResume(() => void workspace.upkeep?.tick().catch((error) => console.error("Upkeep:", error.message)));
      tick();
      void workspace.upkeep?.start().catch((error) => console.error("Upkeep:", error.message));
      void workspace.channels.startAll().catch((error) => console.error("Channels:", error.message));
      // The default harness's runtime starts now, in the background, instead of with the first message.
      checking.push(setTimeout(() => void workspace.warmUp(), 1500));
      // Check for source drift in each bot's compiled voice digest off the startup path.
      checking.push(setTimeout(() => workspace.voiceContext?.checkAllDrift(), 3000));
      // Warm marketplace catalogs and agent templates in the background so opening Marketplace is instant.
      if (!trial) {
        const warmCatalog = () => void workspace.plugins.catalog.warm().catch(() => {});
        checking.push(setTimeout(warmCatalog, 2000), setInterval(warmCatalog, 60 * 60 * 1000));
      }
      // Automatic workspace pruning: when enabled in settings.workspacePrune, runs a few minutes
      // after startup at the first moment no turn is running, and once every 24 hours the same way.
      // Turns a restart resumed, and the first messages after an update, go first.
      let pruning = false;
      const autoPrune = () => {
        if (pruning || !workspace.state?.settings?.workspacePrune?.auto) return;
        pruning = true;
        // A long-running turn is not permission to start a competing archive.
        void whenIdle(workspace, { maxWaitMs: Infinity })
          .then((go) => (go && workspace.state?.settings?.workspacePrune?.auto ? workspace.runAutoPrune() : null))
          .catch((error) => console.error("Auto-prune workspace:", error.message))
          .finally(() => (pruning = false));
      };
      checking.push(setTimeout(autoPrune, AUTO_PRUNE_DELAY_MS), setInterval(autoPrune, 24 * 60 * 60 * 1000));
      if (host.packaged && !trial && updates) {
        stopUpdateChecks = scheduleUpdateChecks(updates, { power: host.power });
      }
      for (const timer of checking) timer.unref?.();
    },
    /** Stops for good (the program is quitting). Resolves when the providers, the tools and the link have closed. */
    stop() {
      // session.ended leaves on a clean quit, raced with a short cap (telemetry.close) so quitting never hangs on it.
      const telemetryClosed = telemetry.close(1500).catch(() => {});
      stopAnnouncing();
      sentinel?.stop();
      stopDiskNotices();
      workspace.closing = true;
      avatars.close();
      workspace.agentWork.close();
      workspace.proactive.feed?.close();
      void workspace.channels.stopAll().catch(() => {});
      workspace.reactionTurns?.close();
      workspace.voiceContext?.close();
      workspace.hostDispatch.close();
      workspace.nodeHost.close();
      workspace.computerUse?.close();
      workspace.simulators?.close();
      workspace.upkeep?.close();
      updates?.stopAuto?.();
      stopUpdateChecks?.();
      stopUpdateChecks = null;
      stopStallWatch?.();
      stopStallWatch = null;
      // A routine's script stops with Botkins; its run is ended when Botkins opens again.
      routines.stopScripts();
      closeWorkspaceSocket?.();
      const externalClosed = external?.close();
      workspace.interactions.cancel(undefined, { detached: true, keep: true });
      workspace.connects.close();
      // MCP programs are stopped and their lists drained (at most 5 s) before Botkins exits.
      const mcpClosed = workspace.mcpApps.close();
      workspace.workflows?.githubAuth?.stop();
      clearInterval(timer);
      clearInterval(announcing);
      for (const timer of checking) clearTimeout(timer);
      voiceDesk.close();
      workspace.flushSave();
      return Promise.allSettled([nativeBrowser.close(), signIns.close(), providers.stop(), workspace.harness.stop(), bridge.stop(), link.stop(), codexVoice?.close(), telemetryClosed, mcpClosed, externalClosed]).then((results) => {
        // Turns that ended while everything stopped wrote with `save`; anything still waiting goes now.
        workspace.close();
        compute.close();
        return results;
      });
    },
  };
}
