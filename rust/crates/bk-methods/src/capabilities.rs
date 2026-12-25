//! What a paired device is told this app supports. It follows the capability lists of
//! `desktop/desktop/runtime.mjs`: a feature whose calls the link does not carry is left out, so a device
//! never asks for what it cannot reach.

use crate::methods::{
    APP_ACCOUNT_METHODS, AVATAR_METHODS, CHANNEL_METHODS, CHANNEL_WORK_METHODS, CLAUDE_ARTIFACT_METHODS, CONTINUITY_MEMORY_METHODS, COORDINATOR_METHODS,
    DECISION_METHODS, EXTERNAL_AGENT_METHODS, FOLLOWING_METHODS, GOAL_METHODS, GUEST_METHODS, HOOK_METHODS, IMAGE_METHODS, JOB_METHODS, MARKET_V2_METHODS,
    MCP_APP_METHODS, MCP_CATALOG_METHODS, MEMORY_IMPORT_METHODS, NOTEBOOK_METHODS, OWNER_REMOTE_METHODS, PAYMENT_METHODS, PEOPLE_GRAPH_METHODS,
    PERMISSIONS_METHODS, PERSONALITY_METHODS, PI_PACKAGE_METHODS, PIPELINE_METHODS, PROJECT_ARTIFACT_METHODS, RECIPE_DRAFT_METHODS, RECIPE_MARKET_METHODS,
    ROUTER_METHODS, SHOP_WALLET_METHODS, SIMULATOR_METHODS, UPKEEP_METHODS, WALLET_PROFILE_METHODS, WORKFLOW_METHODS, WORKSPACE_FILE_METHODS, remote_methods,
};

/// The capability of following up, told to devices only once it is in force.
pub const IMPROVEMENT_CAPABILITY: &str = "continuous-improvement-v1";
/// The capability of the learning policy, told to devices only once it is in force.
pub const LEARNING_POLICY_CAPABILITY: &str = "learning-policy-v1";

/// The space calls ("spaces-v1").
pub const SPACE_CALLS: &[&str] = &[
    "spaces.read",
    "spaces.create",
    "spaces.rename",
    "spaces.remove",
    "spaces.setProject",
    "spaces.setPanelProject",
    "spaces.newPanel",
    "spaces.ask",
    "spaces.movePanel",
    "spaces.patchState",
    "spaces.note",
    "spaces.removeNote",
];

/// The per-panel SQLite, versions, rollback and snapshot calls ("panel-sqlite-v1").
pub const PANEL_SQLITE_CALLS: &[&str] = &["spaces.dbQuery", "spaces.dbExec", "spaces.versions", "spaces.rollback", "spaces.exportSnapshot"];

/// Which optional capabilities are in force on this computer. The app reads them from the environment
/// (`BOTKINS_ENABLE_FOLLOWING`, `BOTKINS_ENABLE_LEARNING_POLICY`); the caller says so here.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Switches {
    /// Following up is in force.
    pub following: bool,
    /// The learning policy is in force.
    pub learning_policy: bool,
}

/// The capabilities the app has always had, up to the usage range.
const FIRST: &[&str] = &[
    "main-chat-v1",
    "message-reactions-v1",
    "client-message-id-v1",
    "voice-turns-v1",
    "voice-history-v1",
    "quiet-replies-v1",
    "models-v2",
    "models-refresh-v1",
    "provider-cli-update-v1",
    "fast-mode-v1",
    "looks-v2",
    "botkin-heads-v2",
    "botkin-heads-v3",
    "downloadable-faces-v1",
    "sync-settings-v1",
    "work-in-chat-v1",
    "chat-display-switches-v1",
    "bot-voice-v1",
    "voice-working-sound-v1",
    "routine-delivery-v1",
    "routine-no-output-v1",
    "routine-owner-v1",
    "routine-scripts-v1",
    "routine-models-v1",
    "routine-silent-v1",
    "routine-notify-targets-v1",
    "routine-self-destruct-v1",
    "routine-light-context-v1",
    "routine-runs-v1",
    "subagent-models-v1",
    "model-failover-v1",
    "compaction-models-v1",
    "workflows-v1",
    "channels-v1",
    "channel-notify-v1",
    "a2ui-v1",
    "a2ui-catalog-v3",
    "a2ui-recipes-market-v1",
    "workspace-prune-v1",
    "tool-policy-v1",
    "permissions-v1",
    "payments-v1",
    "simulators-v1",
    "node-remote-v1",
    "feed-brief-v1",
    "goal-workspaces-v1",
    "panel-sqlite-v1",
    "proactive-agent-v2",
    "proactive-learning-v1",
    "proactive-team-v1",
    "proactive-traces-v1",
    "background-sync-v1",
    "self-improvement-v1",
    "upkeep-v1",
    "continuity-v1",
    "memory-import-v1",
    "timezones-v1",
    "people-graph-v1",
    "bot-profile-files-v1",
    "bot-voice-context-v1",
    "board-mentions-v1",
    "provider-usage-v1",
    "chatgpt-banked-resets-v1",
    "side-pane-v1",
    "remote-hosts-v1",
    "files-v1",
    "folders-v1",
    "artifacts-v1",
    "project-artifacts-v1",
    "project-chat-v1",
    "project-coordinator-v1",
    "decision-routing-v1",
    "model-router-v1",
    "task-roles-v1",
    "task-interject-v1",
    "task-pipelines-v1",
    "task-factory-v1",
    "project-folders-v1",
    "workspace-files-v1",
    "project-mode-v1",
    "project-clone-v1",
    "project-jobs-v1",
    "secure-input-v1",
    "native-browser-v1",
    "turn-timeline-v1",
    "plugins-v1",
    "plugin-starts-v1",
    "hooks-v1",
    "hooks-market-v1",
    "provider-signin-v1",
    "spaces-v1",
    "agent-templates-v1",
    "agent-template-bundles-v1",
    "composio-apps-v1",
    "market-refresh-v1",
    "mcp-apps-v1",
    "pi-packages-v1",
    "pi-packages-remove-v1",
    "skill-upload-v1",
    "marketplace-v2-v1",
    "script-commands-v1",
    "mcp-catalog-v1",
    "app-accounts-v1",
    "chat-title-regeneration-v1",
    "chat-updates-v1",
    "chat-export-v1",
    "agent-sender-v1",
    "mark-chats-read-v1",
    "stop-helper-v1",
    "child-work-v1",
    "worker-message-v1",
    "keyed-providers-v1",
    "claude-artifacts-v1",
    "image-gen-v1",
    "usage-export-v1",
    "usage-cost-v2",
    "usage-range-v1",
];
/// The ones added next, in this order.
const SETUP: &[&str] = &[
    "stop-submission-v1",
    "proactive-active-hours-v1",
    "personalities-v1",
    "generated-avatars-v1",
    "avatar-generation-v2",
    "provider-cli-setup-v1",
    "connect-dismiss-v1",
    "orchestration-rules-v1",
    "topic-channel-v1",
];
/// The ones after the notebook, in this order.
const LAST: &[&str] = &[
    "inbox-todos-v1",
    "external-agents-v1",
    "simulator-touch-v1",
    "chat-goal-v1",
    "chat-plan-v1",
    "markdown-files-v1",
    "a2ui-recipe-drafts-v1",
    "a2ui-recipe-workflows-v1",
    "wallet-profile-v1",
    "shop-wallet-v1",
    "home-widgets-v1",
    "widget-icons-v1",
    "widget-layouts-v1",
    "install-bots-v1",
    "computer-use-model-v1",
    "card-dismiss-v1",
];

/// Every capability the app tells a device, in order.
pub fn capabilities(switches: Switches) -> Vec<&'static str> {
    let mut all: Vec<&'static str> = FIRST.iter().chain(SETUP).copied().collect();
    if switches.following {
        all.push(IMPROVEMENT_CAPABILITY);
    }
    if switches.learning_policy {
        all.push(LEARNING_POLICY_CAPABILITY);
    }
    all.push("project-notebook-v1");
    all.push("channel-work-v1");
    all.push("channel-guests-v1");
    all.extend(LAST);
    all
}

/// The calls a capability needs, as groups of names; the capability is told only when the link carries every one.
fn needs(name: &str) -> Vec<&'static [&'static str]> {
    match name {
        "agent-template-bundles-v1" => vec![&["addBot", "agents.template"]],
        "message-reactions-v1" => vec![&["reactToMessage"]],
        "voice-history-v1" | "voice-turns-v1" => vec![&["recordVoiceLine"]],
        "project-folders-v1" => vec![&["editProjectFolder", "setChatFolder", "chatProjectFolder"]],
        "project-clone-v1" => vec![&["cloneProjectRepository"]],
        "workspace-files-v1" => vec![WORKSPACE_FILE_METHODS],
        "project-jobs-v1" => vec![JOB_METHODS],
        "project-mode-v1" => vec![&["updateProject"]],
        "project-artifacts-v1" => vec![PROJECT_ARTIFACT_METHODS],
        "project-chat-v1" => vec![&["projectChat"]],
        "project-coordinator-v1" => vec![COORDINATOR_METHODS],
        "decision-routing-v1" => vec![DECISION_METHODS],
        "model-router-v1" => vec![ROUTER_METHODS],
        "task-roles-v1" => vec![&["reviewTask", "taskNotes"]],
        "task-interject-v1" => vec![&["interjectTask"]],
        "task-pipelines-v1" => vec![PIPELINE_METHODS],
        "spaces-v1" => vec![SPACE_CALLS],
        "market-refresh-v1" => vec![&["plugins.refresh"]],
        "pi-packages-v1" => vec![PI_PACKAGE_METHODS],
        "pi-packages-remove-v1" => vec![&["piPackages.remove"]],
        "skill-upload-v1" => vec![&["skills.upload"]],
        "marketplace-v2-v1" => vec![MARKET_V2_METHODS],
        "a2ui-recipes-market-v1" => vec![RECIPE_MARKET_METHODS],
        "hooks-v1" => vec![HOOK_METHODS],
        "hooks-market-v1" => vec![&["market.hookPreview", "market.hookInstall"]],
        "script-commands-v1" => vec![&["skills.saveScript", "skills.readScript"]],
        "mcp-catalog-v1" => vec![MCP_CATALOG_METHODS],
        "app-accounts-v1" => vec![APP_ACCOUNT_METHODS],
        "mcp-apps-v1" => vec![MCP_APP_METHODS],
        "claude-artifacts-v1" => vec![CLAUDE_ARTIFACT_METHODS],
        "image-gen-v1" => vec![IMAGE_METHODS],
        "chat-title-regeneration-v1" => vec![&["regenerateChatTitle"]],
        "chat-export-v1" => vec![&["exportChatText"]],
        "agent-sender-v1" => vec![&["send"]],
        "usage-export-v1" => vec![&["exportUsageFile"]],
        "usage-cost-v2" => vec![&["usageTurns", "chatUsage", "usagePrices"]],
        "mark-chats-read-v1" => vec![&["markChatsRead"]],
        "stop-helper-v1" => vec![&["stopHelper"]],
        "child-work-v1" => vec![&["stopHelper", "childWorkDetail"]],
        "worker-message-v1" => vec![&["messageWorker"]],
        "routine-runs-v1" => vec![&["routineRuns", "routineRunDetail"]],
        "workflows-v1" => vec![WORKFLOW_METHODS],
        "channels-v1" => vec![CHANNEL_METHODS],
        "workspace-prune-v1" => vec![&["workspaceStats", "workspacePrune"]],
        "tool-policy-v1" => vec![&["botTools", "setBotToolPolicy"]],
        "payments-v1" => vec![PAYMENT_METHODS],
        "simulators-v1" => vec![SIMULATOR_METHODS],
        "node-remote-v1" => vec![OWNER_REMOTE_METHODS],
        "background-sync-v1" => vec![&["setBackgroundSync"]],
        "proactive-traces-v1" => vec![&["proactiveTraces", "proactiveTrace"]],
        "bot-voice-context-v1" => vec![&["botVoiceContext", "rebuildBotVoiceContext"]],
        "feed-brief-v1" => vec![&["feedBrief", "setFeedBrief"]],
        "goal-workspaces-v1" => vec![GOAL_METHODS],
        "upkeep-v1" => vec![UPKEEP_METHODS],
        "continuity-v1" => vec![CONTINUITY_MEMORY_METHODS],
        "permissions-v1" => vec![PERMISSIONS_METHODS],
        "panel-sqlite-v1" => vec![PANEL_SQLITE_CALLS],
        "timezones-v1" => vec![&["setPreferences", "send"]],
        "memory-import-v1" => vec![MEMORY_IMPORT_METHODS],
        "people-graph-v1" => vec![PEOPLE_GRAPH_METHODS],
        "chatgpt-banked-resets-v1" => vec![&["consumeProviderResetCredit"]],
        "models-refresh-v1" => vec![&["models"]],
        "provider-cli-update-v1" => vec![&["updateProviderCli"]],
        "provider-cli-setup-v1" => vec![&["providerCliSetup"]],
        "orchestration-rules-v1" => vec![&["models", "previewOrchestration", "setPreferences"]],
        "generated-avatars-v1" => vec![AVATAR_METHODS],
        "avatar-generation-v2" => vec![AVATAR_METHODS, &["models", "setModel"]],
        "personalities-v1" => vec![PERSONALITY_METHODS, &["botProfile", "setBotProfile"]],
        "topic-channel-v1" => vec![&["createTopicChannel", "updateTopicChannel"]],
        "chat-goal-v1" => vec![&["changeChatGoal"]],
        "chat-plan-v1" => vec![&["send", "chat.a2uiAction"]],
        "markdown-files-v1" => vec![&["artifacts.read", "artifacts.saveMarkdown"]],
        "install-bots-v1" => vec![&["saveSkill", "skills.upload", "addSkillFolderAt", "saveMcpServer", "importMcpServers", "mcpCatalog.add"]],
        "wallet-profile-v1" => vec![WALLET_PROFILE_METHODS],
        "shop-wallet-v1" => vec![SHOP_WALLET_METHODS],
        "computer-use-model-v1" => vec![&["models", "setModel", "setPreferences"]],
        "proactive-active-hours-v1" => vec![&["setBotProactive"]],
        "a2ui-recipe-drafts-v1" => vec![RECIPE_DRAFT_METHODS],
        "a2ui-recipe-workflows-v1" => vec![RECIPE_DRAFT_METHODS, &["chat.a2uiAction", "chat.confirmRecipeWorkflow"]],
        "inbox-todos-v1" => vec![&["inboxTodos"]],
        IMPROVEMENT_CAPABILITY => vec![FOLLOWING_METHODS],
        LEARNING_POLICY_CAPABILITY => vec![&["learningPolicy", "setLearningPolicy"]],
        "card-dismiss-v1" => vec![&["chat.a2uiAction"]],
        "connect-dismiss-v1" => vec![&["composio.cardDismiss"]],
        "project-notebook-v1" => vec![NOTEBOOK_METHODS],
        "channel-work-v1" => vec![CHANNEL_WORK_METHODS],
        "channel-guests-v1" => vec![GUEST_METHODS],
        "home-widgets-v1" | "widget-icons-v1" | "widget-layouts-v1" => vec![&["chat.saveWidget"]],
        "external-agents-v1" => vec![EXTERNAL_AGENT_METHODS],
        "simulator-touch-v1" => vec![SIMULATOR_METHODS],
        _ => Vec::new(),
    }
}

/// What a paired device is told this app supports, given the calls the link carries. Pass `has` as a test
/// of the link's own list, such as [`crate::methods::is_remote_method`].
pub fn link_capabilities(has: &dyn Fn(&str) -> bool, switches: Switches) -> Vec<&'static str> {
    capabilities(switches).into_iter().filter(|name| needs(name).iter().all(|group| group.iter().all(|call| has(call)))).collect()
}

/// [`link_capabilities`] for the link's own list of calls.
pub fn remote_capabilities(switches: Switches) -> Vec<&'static str> {
    let carried = remote_methods();
    link_capabilities(&|call| carried.contains(&call), switches)
}
