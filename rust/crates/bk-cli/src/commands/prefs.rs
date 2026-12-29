//! The commands of `desktop/cli/commands/prefs.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::{confirm, read_all},
    jsv::{self, field, get, items, length, safe, show, yes},
    output::{CliError, Exit, Result, table, usage},
    shared::{node_error, read_text},
};
use base64::{
    Engine, alphabet,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
use bk_base::{Map, Value, js, json, time};

/// The commands of `cli/commands/prefs.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("preferences", Node::group("Read and change the app's preferences: theme, approvals, notifications, and the rest of the Preferences page", vec![
                ("show", Node::leaf("Show the preferences, or one", "botkins preferences show [<key>]", preferences_show)
                    .details("`botkins help preferences set` lists the keys. The iMessage and Mail tools are `botkins mac-tools`.")
                    .arguments(json!([{"name":"key","required":false}]))),
                ("set", Node::leaf("Change one preference", "botkins preferences set <key> <value> [--file <path>] [--yes]", preferences_set)
                    .options(vec![Opt::text("file", "path", "Read the value from a file (for a text, such as clarificationInstructions). \"-\" as the value reads standard input"), Opt::flag("yes", "Do not ask first")])
                    .details("The keys, what each takes, and what it is:\n  appearance.theme                  Light, dark, or the computer's own\n                                    takes: system | light | dark\n  appearance.colorTheme             The color theme\n                                    takes: botkins, honey, fern, tidepool, bluebell, fig, paper, ink\n  appearance.backdrop               The backdrop behind the glass\n                                    takes: clean | mesh | botkins | grid\n  appearance.thinkingStyle          The scene on the thinking slider\n                                    takes: bands | peek | crew | juggle | melt\n  appearance.textSize               The size of the text\n                                    takes: small | default | large | larger\n  appearance.font                   The font\n                                    takes: system, botkins, rounded, avenir, georgia, lora, mono\n  appearance.bubble                 The color of your messages\n                                    takes: theme | #rrggbb\n  appearance.agentMessages          How agent messages are shown\n                                    takes: canvas | bubbles\n  appearance.agentBubble            The default color of agent message bubbles\n                                    takes: theme | #rrggbb\n  appearance.avatarAnimations       Animate bot avatars while they work\n                                    takes: on | off\n  appearance.homeScreen             What Home shows in the app's window: your primary bot's Main chat, your bots' faces, or the Bots list\n                                    takes: primary | faces | bots\n  foldTools                         Fold the steps of a finished reply into one line\n                                    takes: on | off\n  showThinking                      Show the bot's thinking\n                                    takes: on | off\n  aiSharing                         Whether AI providers may receive messages, files, tool results, voice and a shared screen from this computer (deny stops every bot here)\n                                    takes: allow | deny\n  onboarded                         The welcome is done\n                                    takes: on | off\n  linkPreviews                      Show a preview of a linked page (this computer fetches the page)\n                                    takes: on | off\n  readAloud                         Read replies aloud\n                                    takes: on | off\n  showRoutineChats                  Show routine-owned chats in the chat list\n                                    takes: on | off\n  teamwork                          Bots may ask each other for help from a chat\n                                    takes: on | off\n  selfImprovement                   Bots learn from your corrections and their own failures (each bot's own switch is `botkins bots learning`)\n                                    takes: on | off\n  upkeep                            Run background learning and memory upkeep passes when chats go quiet and overnight (each bot's own switch is `botkins bots learning`)\n                                    takes: on | off\n  continuityShare                   Whether bots stay separate (off), share people and group pages (people), or share non-sensitive bank memories too (all); sensitive memories are never shared\n                                    takes: off | people | all\n  continuityParts                   Include live personal continuity parts (tools, preferences, people, domains, synthesis) alongside MEMORY.md in owner chats\n                                    takes: on | off\n  computerUse                       Allow bots in owner chats to use native desktop apps on this computer\n                                    takes: on | off\n  realtimeComputerUse               Stream the selected display for real-time control (requires computer use and a Decision model)\n                                    takes: on | off\n  nativeBrowser                     Allow interactive owner chats to use the built-in isolated Chromium browser\n                                    takes: on | off\n  nativeBrowserDisplay              How the built-in Chromium browser displays (auto shows on Linux X11 Screen, headless elsewhere)\n                                    takes: auto | visible | headless\n  nativeBrowserArgs                 Extra Chromium flags for the built-in browser, separated by spaces (used from its next start; flags that weaken its isolation are refused)\n                                    takes: text\n  nativeBrowserPersist              Keep cookies, logins, and site data in the built-in Chromium profile across restarts\n                                    takes: on | off\n  deviceSimulators                  Run and interact with local or Node Host iOS/Android simulators in the chat side pane\n                                    takes: on | off\n  deviceSimulatorAgentControl       Allow interactive owner-chat bots to inspect and interact with device simulators\n                                    takes: on | off\n  selfImprovementMaxChanges         Changes one self-improvement review may make, for bots without their own number (default 3)\n                                    takes: 1 to 10 | default\n  codeMode                          Require native bots to use execute for all tool calls outside plan and sources-only modes (off by default)\n                                    takes: on | off\n  cacheWarming                      Keep chats warm with a model request every 5 minutes for up to an hour (uses tokens)\n                                    takes: on | off\n  longPromptCache                   Keep a chat's prompt cache for about an hour where the provider supports it\n                                    takes: on | off\n  toolCallTimeoutMinutes            Stop a tool that runs longer than this many minutes without progress\n                                    takes: off | 1 to 240\n  compactOnResumeMinutes            Compact a large chat on resume after being idle this many minutes (uses the Default compaction model)\n                                    takes: off | 5 to 1440\n  autoCompactPercent                Context window percentage that triggers auto-compaction (default 50)\n                                    takes: 25 to 95\n  compactKeepPercent                Context window percentage kept verbatim as the compaction retention floor (default 20)\n                                    takes: 5 to 50\n  autoSummarize                     Turns between a chat's summaries into a new title, on the Default routines model\n                                    takes: off | 5 to 30\n  tasksMax                          Task Board tasks that run at once on this computer (default: $BOTKINS_TASKS_MAX, else unlimited)\n                                    takes: a number | unlimited | default\n  tasksPerBot                       Task Board tasks that one bot runs at once, each in its own chat (default: $BOTKINS_TASKS_PER_BOT, else unlimited)\n                                    takes: a number | unlimited | default\n  repliesMax                        Replies that run at once on this computer, all chats together (default: $BOTKINS_REPLIES_MAX, else unlimited)\n                                    takes: a number | unlimited | default\n  tasksCreatorReviewExisting        Hand existing bot-created tasks currently in Review to their creator bot\n                                    takes: on | off\n  approval                          How tool requests are approved (see below)\n                                    takes: ask | read | assisted | all\n  clarify                           When a bot asks a clarifying question\n                                    takes: missing, choices, changes, or none\n  clarificationInstructions         Your own words for when a bot asks a clarifying question\n                                    takes: text (up to 4000 characters)\n  notifications.replies             Tell me when a bot replies\n                                    takes: on | off\n  notifications.routines            Tell me when a routine finishes\n                                    takes: on | off\n  notifications.requests            Tell me when a bot asks for something\n                                    takes: on | off\n  notifications.reminders           Remind me once when something is left waiting on me\n                                    takes: on | off\n  notifications.quietHours.enabled  Keep quiet during the quiet hours\n                                    takes: on | off\n  notifications.quietHours.from     The quiet hours start\n                                    takes: HH:MM\n  notifications.quietHours.to       The quiet hours end\n                                    takes: HH:MM\n  notifications.bots.mode           Notify for all bots or only selected bots\n                                    takes: all | only\n  notifications.bots.ids            Bot IDs to notify for when notifications.bots.mode is only\n                                    takes: id,id | none\n  notifications.mutedBots           Bot IDs muted from reply and routine notifications\n                                    takes: id,id | none\n  access.allBots                    Every bot can use every project\n                                    takes: on | off\n  background.keepRunning            For the desktop app's window (this host runs as a service)\n                                    takes: on | off\n  background.runAtStartup           For the desktop app's window (this host starts with `botkins service install`)\n                                    takes: on | off\n  dock.enabled                      Show the dock over other apps (the desktop app on a Mac or Windows)\n                                    takes: on | off\n  dock.style                        The dock's shape: one drop of glass, your primary bot on a message box, or every bot\n                                    takes: droplet | composer | roster\n  dock.place                        Where the dock sits; choosing one moves it to the middle of that edge\n                                    takes: top | left | right | bottom-left | bottom-right\n  sidebar.order                     The order of the places on the side menu\n                                    takes: Home, Today, Chats, Work, Projects, Tasks, Routines, Spaces, Wiki, Market, Activity, Usage\n  sidebar.hidden                    The places kept off the side menu, as tiles on the All page\n                                    takes: some of those places | none\n  sidebar.collapsed                 The side menu shows icons only\n                                    takes: on | off\n  chatDisplay.work                  Work in chat: no line under a reply, one quiet line a click opens, or that line open\n                                    takes: off | lines | full\n  chatDisplay.steps                 The older pair Work in chat replaced: how tool steps show on an older device\n                                    takes: open | folded | failed\n  chatDisplay.thinking              The older pair Work in chat replaced: how thinking shows on an older device\n                                    takes: open | folded | hidden\n  chatDisplay.updates               Show interim messages and status updates in chat\n                                    takes: on | off\n  chatDisplay.showThinking          Show chain of thought and reasoning in chat\n                                    takes: on | off\n  chatDisplay.tools                 Show tool calls and code steps in chat\n                                    takes: on | off\n  chatDisplay.foldFinishedSteps     Collapse finished work into one expandable line\n                                    takes: on | off\n  chatDisplay.completionPosition    Where a chat scrolls once a reply finishes\n                                    takes: latest | beginning\n  chatDisplay.botTap                What selecting a bot opens\n                                    takes: main | latest | new\n  chatDisplay.busyDelivery          What sending during an active reply does by default\n                                    takes: steer | queue | interrupt\n  chatDisplay.richCards             Show rich cards, charts, tables and suggested replies\n                                    takes: on | off\n  chatDisplay.markdown              Render replies as Markdown\n                                    takes: on | off\n  chatDisplay.highlight             Syntax highlight code blocks\n                                    takes: on | off\n  chatDisplay.wrapCode              Wrap long lines in code blocks\n                                    takes: on | off\n  chatDisplay.timestamps            Show timestamps under messages\n                                    takes: on | off\n  chatDisplay.realtimeReactions     Deliver emoji reactions immediately instead of with the next message\n                                    takes: on | off\n  chatDisplay.usageLine             Show a faint line of tokens and cost under each finished reply\n                                    takes: on | off\n  chatDisplay.usageLineShows        What the usage line under a reply shows: tokens, or cost (tokens and cost)\n                                    takes: tokens | cost\n  carouselOrder                     Synced agent carousel order (bot IDs or hostId::botId refs)\n                                    takes: id,id | none\n  chatChipOrder                     Synced Threads view order; the first is the default view (all, unread, running, archived, section:<id>)\n                                    takes: chip,chip | none\n  proactive.chatMode                Proactive signals: Main chat or New chat every time, for you on this computer\n                                    takes: main | new\n  proactive.enabled                 Experimental: the computer's switch for the Proactive agent (each bot's own is `botkins bots proactive`)\n                                    takes: on | off\n  workspacePrune.auto               Automatically prune old workspace runs at startup and once a day\n                                    takes: on | off\n  workspacePrune.keepDays           Days of run history to keep before auto-pruning\n                                    takes: 1 to 3650\n  workspacePrune.mode               How auto-pruning compacts old runs: trim or delete\n                                    takes: trim | delete\n  modelMeter                        The model meter after each tool round: auto (on for frontier models, the default), on or off\n                                    takes: auto | on | off\n  toolLoading                       How tools load on a turn: auto (default: on demand), always (every allowed tool up front) or deferred (on demand)\n                                    takes: auto | always | deferred\n  timezones.home                    Owner home IANA time zone (used as fallback for routines, quiet hours, and upkeep; none falls back to the computer's zone)\n                                    takes: IANA zone | none\n  timezones.work                    Owner work IANA time zone (optional; none clears it)\n                                    takes: IANA zone | none\n\nA key that is not in this list is refused. A switch takes on or off (true, false, yes, no and 1, 0 work too).\nA longer text (clarificationInstructions) comes from --file <path>, or from standard input with `-` as the value. An empty value (\"\") clears it.\n\napproval, access.allBots, teamwork: a switch that takes a question away or gives bots more room is shown first, with what it gives, and needs your yes (--yes when there is no terminal). That is a looser approval level, and access.allBots or teamwork switched on. What it gives is printed on standard error with --yes and --json too. A change that gives nothing more (a tighter level, a switch turned off) needs no yes.\nbackground.*: these two are for the desktop app's window. This host stores them and does nothing with them.\nproactive.enabled: Settings › Experimental › Proactive agent, the computer's switch. Off pauses every bot's agent without forgetting its settings; turning it on is shown first and needs your yes. Which bots are proactive, and how, is `botkins bots proactive <bot>`.")
                    .arguments(json!([{"name":"key","required":true},{"name":"value","required":false}]))),
            ])
                .details("These are the preferences of the app, the ones its Preferences page shows. The settings of this host (its port, relay and updates) are `botkins config`.")),
        ("orchestration", Node::group("List and preview the model and thinking rules for delegated work", vec![
                ("list", Node::leaf("List the orchestration rules", "botkins orchestration list", orchestration_list)),
                ("preview", Node::leaf("Show what delegated work would run on under the rules", "botkins orchestration preview [--bot <id>] [--role <role>] [--stage <key>] [--provider <id>] [--model <id>] [--effort <level>]", orchestration_preview)
                    .options(vec![Opt::text("bot", "id", "Only work handed to this bot"), Opt::text("role", "subagent|teammate|task|pipeline|draft|review|revise|escalate", "Only this kind of delegated work"), Opt::text("stage", "key", "Only this pipeline stage or work type"), Opt::text("provider", "id", "The provider the work would ask for"), Opt::text("model", "id", "The model the work would ask for"), Opt::text("effort", "level", "The thinking level the work would ask for")])),
            ])
                .details("Change these rules in Settings › All defaults or ask your bot in a private chat. They never apply to the main chat.")),
        ("usage", Node::group("Show what the bots used, and export it as a CSV file", vec![
                ("show", Node::leaf("Turns, tokens, API price and spend by billing kind over today, 7, 30 or 90 days, by model, bot and harness", "botkins usage show [--days <1|7|30|90>] [--harness <id>] [--group <day|week|month>] [--bot <id>] [--chat <id>] [--billing <plan|api|credits|local|unknown>]", usage_show)
                    .options(vec![Opt::text("days", "1|7|30|90", "How many days to cover: 1 (today), 7, 30 or 90 (the default is 30)"), Opt::text("harness", "id", "Count only the turns of one harness, by its ID: botkins, or one that an older version ran (legacy, copilot, pi, claude, codex, opencode, an agent's ID or unknown)"), Opt::text("group", "day|week|month", "Group the series by day (the default), week or month"), Opt::text("bot", "id", "Count only one bot's turns, by its id"), Opt::text("chat", "id", "Count only one chat's turns, by its id"), Opt::text("billing", "plan|api|credits|local|unknown", "Count only one kind of billing: a plan, an API key, Copilot credits, a local model, or turns from before it was recorded")])
                    .details("API price is each provider's public list price for the same tokens. Spend of different billing kinds is never added into one number. Decision routing shows the Decision model's calls and the estimated tokens and USD saved by the Coordinator and Workflow turns it let Botkins skip. `--json` adds the numbers for each day and group, the most expensive chats and the tips. The plans and limits of the model providers are `botkins providers`.")),
                ("turns", Node::leaf("The per-turn ledger, newest first: tokens, cache hit rate and API price of each turn", "botkins usage turns [--chat <id>] [--bot <id>] [--limit <n>]", usage_turns)
                    .options(vec![Opt::text("chat", "id", "Count only one chat's turns, by its id"), Opt::text("bot", "id", "Count only one bot's turns, by its id"), Opt::text("limit", "n", "How many turns, 1 to 500 (the default is 20)")])
                    .details("A turn whose model has no known price shows - for its API price, never $0.")),
                ("chat", Node::leaf("One chat's usage: its totals by billing kind and its last turns (what /cost shows)", "botkins usage chat <id> [--limit <n>]", usage_chat)
                    .options(vec![Opt::text("limit", "n", "How many of its turns, 1 to 500 (the default is 20)")])),
                ("cache", Node::leaf("Prompt cache window status and recent request rows for one chat", "botkins usage cache <chat> [--limit <n>]", usage_cache)
                    .options(vec![Opt::text("limit", "n", "How many rows, 1 to 500 (the default is 100)")])),
                ("job", Node::leaf("A Botkins Router job's whole cost: its turns, subagents, teammates, tasks and stages, counted once, with each step's trace", "botkins usage job <id>", usage_job)
                    .details("The id is the routed run that began the job. The saving is an estimate against the frontier pool model, includes router overhead and can be negative; a part with no known price makes it unknown (-), never $0.")),
                ("prices", Node::leaf("Where the prices come from, your price overrides, and one model's price; set or unset an override", "botkins usage prices [<model>] | botkins usage prices set <model> --input <usd> --output <usd> [--cache-read <usd>] [--cache-write <usd>] | botkins usage prices unset <model> [--yes]", usage_prices)
                    .options(vec![Opt::text("input", "usd", "For set: the input price per 1M tokens"), Opt::text("output", "usd", "For set: the output price per 1M tokens"), Opt::text("cache-read", "usd", "For set: the cache read price per 1M tokens (the default is the input price)"), Opt::text("cache-write", "usd", "For set: the cache write price per 1M tokens (the default is the input price)"), Opt::flag("yes", "Do not ask first")])
                    .details("Prices are LiteLLM's public list prices, refreshed once a day. An override wins over them for that model id, as the turn recorded it, from the next turn on.")),
                ("export", Node::leaf("Export usage as CSV, PNG or HTML: each turn, a tab of the Usage screen, or the full report", "botkins usage export [--days <1|7|30|90>] [--harness <id>] [--format <csv|png|html>] [--tab <tab>] [--scope <view|full>] [--orientation <portrait|landscape>] [--output <path>] [--yes]", usage_export)
                    .options(vec![Opt::text("days", "1|7|30|90", "How many days to cover: 1 (today), 7, 30 or 90 (the default is 30)"), Opt::text("harness", "id", "Count only the turns of one harness, by its ID: botkins, or one that an older version ran (legacy, copilot, pi, claude, codex, opencode, an agent's ID or unknown)"), Opt::text("format", "csv|png|html", "The kind of file. Without --format, --tab or --scope it is one CSV row for each turn"), Opt::text("tab", "overview|context|harnesses|models|bots|activity|limits", "The Usage tab to export (the default is overview)"), Opt::text("scope", "view|full", "view: the tab with --days and --harness. full: every tab, every harness"), Opt::text("orientation", "portrait|landscape", "For PNG and HTML: as the phone shows it (portrait) or as the computer does (landscape, the default)"), Opt::text("output", "path", "Write the file here. Without it a CSV or HTML goes to standard output; a PNG needs --output"), Opt::flag("yes", "Do not ask first")])
                    .details("Without --format, --tab or --scope, the rows hold the time, bot, chat, title, model, tokens, cost and harness of each turn. With --json and no --output the answer is { name, days, text } (a PNG has base64 in place of text). A file that is there already is overwritten only after a yes (--yes when there is no terminal). A new file can be read by you only.")),
            ])),
        ("cache", Node::group("Show and clear what Botkins keeps to be quick", vec![
                ("show", Node::leaf("Show the size of the cache and how many bot menus are kept", "botkins cache show", cache_show)),
                ("clear", Node::leaf("Clear the cache", "botkins cache clear [--yes]", cache_clear)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("The bot menus (what a chat offers when you type \"/\") are built again the next time they are used, so the first look is slower. Open chats stay open. No chat, bot or setting is touched.")),
            ])),
        ("browser", Node::group("Manage the built-in Chromium browser profile", vec![
                ("clear-profile", Node::leaf("Clear saved cookies, logins, and site data from the built-in Chromium profile", "botkins browser clear-profile [--yes]", browser_clear_profile)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("Stops the built-in Chromium browser if it is running and deletes its persistent profile folder. Your personal Chrome or Edge profile is never touched.")),
            ])),
        ("workspace", Node::group("Inspect workspace storage size and prune old run payloads", vec![
                ("stats", Node::leaf("Show workspace.json size, run count, and archive location", "botkins workspace stats", workspace_stats)),
                ("prune", Node::leaf("Trim tool payloads from old runs or delete old runs (writes a gzip archive first)", "botkins workspace prune --keep-days <N> [--keep-runs <N>] [--mode <trim|delete>] [--dry-run] [--yes]", workspace_prune)
                    .options(vec![Opt::text("keep-days", "days", "Keep runs from the last N days (1 to 3650, default 30)"), Opt::text("keep-runs", "count", "Also always keep the newest N runs overall (0 to 100000, default 200)"), Opt::text("mode", "trim|delete", "trim (drop step inputs/outputs, default) or delete (remove old runs)"), Opt::flag("dry-run", "Preview what would be pruned without changing workspace.json"), Opt::flag("yes", "Do not ask first")])
                    .details("Never touches working/queued runs, the newest run of each chat, or runs referenced by pending approvals, tasks, or workflow runs.\nBefore mutating workspace.json, writes a gzip archive under data/archive/workspace-runs-<timestamp>.json.gz.")),
            ])),
        ("mac-tools", Node::group("Let bots use iMessage and Mail on this Mac", vec![
                ("status", Node::leaf("Show the level of each tool, whether imsg is installed, and which permissions macOS has given", "botkins mac-tools status", mac_tools_status)
                    .details("The two tools work on a Mac only. On another computer the answer says so. For a tool that is on, the permission is checked by asking the app a harmless question with /usr/bin/osascript.")),
                ("set", Node::leaf("Set a tool to off, read, or interact", "botkins mac-tools set <tool> <off|on|read|interact> [--yes]", mac_tools_set)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("The tools are imessage and mail. A name that starts the same way works when only one tool starts so.\n  off        bots have no tool of it\n  read       bots can read\n  interact   bots can read, and can send and change (each send asks you first)\n  on         the same as read\nA level that gives bots more than the one now shows what it gives (on standard error, with --yes and --json too), and needs your yes (--yes when there is no terminal). Off, or a lower level, needs none. On another computer than a Mac the app refuses a level above off, and that is the answer.")
                    .arguments(json!([{"name":"tool","required":true},{"name":"level","required":true}]))),
            ])),
    ]
}

/// Every key `botkins preferences set` takes (`PREFERENCE_KEYS` the dock's and the Home screen's; the service checks the same list).
const KEYS: &[&str] = &[
    "appearance.theme",
    "appearance.colorTheme",
    "appearance.backdrop",
    "appearance.thinkingStyle",
    "appearance.textSize",
    "appearance.font",
    "appearance.bubble",
    "appearance.agentMessages",
    "appearance.agentBubble",
    "appearance.avatarAnimations",
    "appearance.homeScreen",
    "foldTools",
    "showThinking",
    "aiSharing",
    "onboarded",
    "linkPreviews",
    "readAloud",
    "showRoutineChats",
    "teamwork",
    "selfImprovement",
    "upkeep",
    "continuityShare",
    "continuityParts",
    "computerUse",
    "realtimeComputerUse",
    "nativeBrowser",
    "nativeBrowserDisplay",
    "nativeBrowserArgs",
    "nativeBrowserPersist",
    "deviceSimulators",
    "deviceSimulatorAgentControl",
    "selfImprovementMaxChanges",
    "codeMode",
    "cacheWarming",
    "longPromptCache",
    "toolCallTimeoutMinutes",
    "compactOnResumeMinutes",
    "autoCompactPercent",
    "compactKeepPercent",
    "autoSummarize",
    "tasksMax",
    "tasksPerBot",
    "repliesMax",
    "tasksCreatorReviewExisting",
    "approval",
    "clarify",
    "clarificationInstructions",
    "notifications.replies",
    "notifications.routines",
    "notifications.requests",
    "notifications.reminders",
    "notifications.quietHours.enabled",
    "notifications.quietHours.from",
    "notifications.quietHours.to",
    "notifications.bots.mode",
    "notifications.bots.ids",
    "notifications.mutedBots",
    "access.allBots",
    "background.keepRunning",
    "background.runAtStartup",
    "dock.enabled",
    "dock.style",
    "dock.place",
    "sidebar.order",
    "sidebar.hidden",
    "sidebar.collapsed",
    "chatDisplay.work",
    "chatDisplay.steps",
    "chatDisplay.thinking",
    "chatDisplay.updates",
    "chatDisplay.showThinking",
    "chatDisplay.tools",
    "chatDisplay.foldFinishedSteps",
    "chatDisplay.completionPosition",
    "chatDisplay.botTap",
    "chatDisplay.busyDelivery",
    "chatDisplay.richCards",
    "chatDisplay.markdown",
    "chatDisplay.highlight",
    "chatDisplay.wrapCode",
    "chatDisplay.timestamps",
    "chatDisplay.realtimeReactions",
    "chatDisplay.usageLine",
    "chatDisplay.usageLineShows",
    "carouselOrder",
    "chatChipOrder",
    "proactive.chatMode",
    "proactive.enabled",
    "workspacePrune.auto",
    "workspacePrune.keepDays",
    "workspacePrune.mode",
    "modelMeter",
];
/// The keys that take a text, so that `--file` fits them.
const TEXT_KEYS: [&str; 2] = ["nativeBrowserArgs", "clarificationInstructions"];
/// Keys past the first 87 of the list the service checks.
const MORE_KEYS: [&str; 3] = ["toolLoading", "timezones.home", "timezones.work"];
/// The preferences that can give bots more room.
const WIDENING: [&str; 9] = [
    "computerUse",
    "realtimeComputerUse",
    "approval",
    "access.allBots",
    "teamwork",
    "nativeBrowser",
    "deviceSimulatorAgentControl",
    "proactive.enabled",
    "background.runAtStartup",
];
const TASK_LIMIT_KEYS: [&str; 2] = ["tasksMax", "tasksPerBot"];
const APPROVAL: [&str; 4] = ["ask", "read", "assisted", "all"];
const ON: [&str; 4] = ["on", "true", "yes", "1"];

/// `Number(value).toLocaleString("en-US")`.
fn grouped(value: Option<&Value>) -> String {
    js::grouped(jsv::number(value))
}

/// `value + " " + (value === 1 ? one : many)`.
fn count(value: Option<&Value>, one: &str, many: &str) -> String {
    format!("{} {}", show(value), if jsv::number(value) == 1.0 && matches!(value, Some(Value::Number(_))) { one } else { many })
}

/// What is said to a person who must see it, whatever --json is: on standard error.
fn said(context: &mut Context, text: &str) {
    context.err(text);
}

/// `safe(value ?? "")`.
fn safe_empty(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        value => safe(value),
    }
}

/// `value ?? fallback`, as text.
fn or_text(value: Option<&Value>, fallback: &str) -> String {
    jsv::show_or(value, fallback)
}

/// A value that counts as true, as text, or nothing (`list.filter(Boolean)`).
fn truthy_text(value: Option<&Value>) -> Option<String> {
    yes(value).then(|| show(value))
}

fn as_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::Null) => "not set".to_owned(),
        Some(Value::Array(list)) => {
            if list.is_empty() {
                "none".to_owned()
            } else {
                jsv::join(list, ", ")
            }
        }
        Some(Value::Bool(on)) => (if *on { "on" } else { "off" }).to_owned(),
        Some(Value::Object(fields)) => {
            if fields.is_empty() {
                "none".to_owned()
            } else {
                js::stringify(value.unwrap_or(&Value::Null))
            }
        }
        value => show(value),
    }
}

/// A preference as a table shows it: a plain word as it is, any other text quoted and cut.
fn pref_cell(value: Option<&Value>) -> String {
    let Some(Value::String(_)) = value else { return as_text(value) };
    let plain = safe(value);
    if !plain.is_empty() && plain.chars().all(|c| c.is_ascii_alphanumeric() || "_#.:-".contains(c)) {
        return plain;
    }
    let text = js::quoted(&plain);
    if js::len(&text) > 62 { format!("{}…\"", js::head(&text, 60)) } else { text }
}

/// A text from a file, or from standard input for "-".
fn text_from(context: &mut Context, path: &str, what: &str) -> Result<String> {
    if path == "-" {
        return read_all(context);
    }
    read_text(path).map_err(|why| CliError::new(format!("The {what} {path} cannot be read: {why}")))
}

/// A preference that gives bots more room: what it gives, and the question.
struct More {
    lead: &'static str,
    gives: String,
    question: String,
}

fn switched_on(now: Option<&Value>, word: &str, gives: &str, question: &str) -> Option<More> {
    (ON.contains(&word) && now != Some(&Value::Bool(true))).then(|| More {
        lead: "This gives bots more room.",
        gives: gives.to_owned(),
        question: question.to_owned(),
    })
}

fn position(list: &[&str], value: Option<&Value>) -> i32 {
    value.and_then(Value::as_str).and_then(|word| list.iter().position(|item| *item == word)).map_or(-1, |at| at as i32)
}

/// What a switch gives bots, for each preference that gives them more room.
fn widens(key: &str, now: Option<&Value>, word: &str) -> Option<More> {
    match key {
        "computerUse" => switched_on(now, word, "Bots in owner chats can inspect and control native apps on this computer.", "Turn on computer use?"),
        "realtimeComputerUse" => switched_on(
            now,
            word,
            "The computer-use model can receive changes to the selected display and control the foreground during an approved task.",
            "Turn on real-time computer use?",
        ),
        "approval" => {
            let at = APPROVAL.iter().position(|item| *item == word).map_or(-1, |at| at as i32);
            if at <= position(&APPROVAL, now) {
                return None;
            }
            let gives = match word {
                "read" => "Bots then use file reads and read-only tools without asking you. They ask for everything else.",
                "assisted" => "The model provider then decides which requests to ask you about. Bots may run requests without asking you.",
                _ => "Bots then run commands and change files on this computer, and use every tool, without asking you first.",
            };
            Some(More {
                lead: "This gives bots more room.",
                gives: gives.to_owned(),
                question: format!("Change the approval level from {} to {word}?", show(now)),
            })
        }
        "access.allBots" => switched_on(
            now,
            word,
            "Every bot can then use every project. The grant that each bot has in its own Access settings no longer limits it.",
            "Let every bot use every project?",
        ),
        "teamwork" => switched_on(
            now,
            word,
            "A bot can then bring other bots into a chat to work for it. A teammate works with its own tools, memory and model. What it needs approved is asked in the chat.",
            "Let bots ask each other for help from a chat?",
        ),
        "nativeBrowser" => switched_on(
            now,
            word,
            "Interactive owner-chat bots can then launch and drive an isolated headless Chromium browser on this computer for public web pages (private/local networks and vault fills remain blocked).",
            "Turn on the built-in browser on this computer?",
        ),
        "deviceSimulatorAgentControl" => switched_on(
            now,
            word,
            "Interactive owner-chat bots can then list, open, capture screenshots from, and send touch/text/key input to local or paired Node Host iOS/Android simulators (routines, tasks, and member chats stay blocked).",
            "Allow bots to control device simulators on this computer?",
        ),
        "proactive.enabled" => switched_on(
            now,
            word,
            "Every bot that has its own Proactive agent switched on then wakes on its own, reads what its tools reach (such as your inbox and calendar) and messages you, with nobody watching. Each wake uses the model.",
            "Turn on the Proactive agent for this computer?",
        ),
        "background.runAtStartup" => (ON.contains(&word) && now != Some(&Value::Bool(true))).then(|| More {
            lead: "This changes this computer.",
            gives: "Botkins then starts when you log in to this computer. This adds a login item to this computer.".to_owned(),
            question: "Make Botkins start when you log in to this computer?".to_owned(),
        }),
        _ => None,
    }
}

fn preferences_show(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage("Name one preference, or none."));
    }
    let key = context.args.first().cloned();
    let values = context.call_with("preferences.get", key.iter().map(|key| json!(key)).collect())?;
    // A task limit of 0 is no limit: the text says so, the JSON keeps the number.
    let limit = |name: &str, value: Option<&Value>| -> Option<Value> {
        if TASK_LIMIT_KEYS.contains(&name) && value.is_some_and(|value| value.as_f64() == Some(0.0)) { Some(json!("unlimited")) } else { value.cloned() }
    };
    let text = if context.json {
        String::new()
    } else if let Some(key) = &key {
        let found = get(&values, key);
        if TASK_LIMIT_KEYS.contains(&key.as_str()) {
            show(limit(key, found).as_ref())
        } else if let Some(Value::String(_)) = found {
            safe(found)
        } else {
            as_text(found)
        }
    } else {
        let rows: Vec<Vec<String>> = values
            .as_object()
            .map(|found| found.iter().map(|(name, value)| vec![name.clone(), pref_cell(limit(name, Some(value)).as_ref())]).collect())
            .unwrap_or_default();
        table(&["KEY", "VALUE"], &rows)
    };
    context.print(&values, text);
    Ok(Exit::OK)
}

fn preferences_set(context: &mut Context) -> Result<i32> {
    let key = context.args.first().cloned();
    let given = context.args.get(1).cloned();
    let Some(key) = key else { return Err(usage("Name the preference. `botkins help preferences set` lists them.")) };
    if context.args.len() > 2 {
        return Err(usage("Give one value. A text with spaces goes in quotes."));
    }
    let known = KEYS.contains(&key.as_str()) || MORE_KEYS.contains(&key.as_str());
    let file = context.opt("file").map(str::to_owned);
    if file.is_some() && given.is_some() {
        return Err(usage("Give the value as a word, or with --file, not both."));
    }
    if file.is_some() && known && !TEXT_KEYS.contains(&key.as_str()) {
        return Err(usage("--file is for a text, such as clarificationInstructions."));
    }
    let strip = |text: String| text.strip_suffix("\r\n").or_else(|| text.strip_suffix('\n')).map(str::to_owned).unwrap_or(text);
    let mut value = given.clone();
    if let Some(path) = &file {
        value = Some(strip(text_from(context, path, "file")?));
    } else if given.as_deref() == Some("-") {
        value = Some(strip(read_all(context)?));
    }
    let Some(value) = value else { return Err(usage("Give the value. `botkins help preferences set` says what each key takes.")) };
    // A switch that gives bots more room is shown (on standard error, with --yes and --json too) and asked for. The call carries the mark of that.
    let mut agreed = false;
    if WIDENING.contains(&key.as_str()) {
        let word = js::trim(&value).to_lowercase();
        let current = context.call("preferences.get", [json!(key)])?;
        if let Some(more) = widens(&key, get(&current, &key), &word) {
            said(context, &format!("{} {}", more.lead, more.gives));
            if !confirm(context, &more.question)? {
                return Ok(Exit::FAILED);
            }
            agreed = true;
        }
    }
    let mut args = vec![json!(key), json!(value)];
    if agreed {
        args.push(json!({"agreed": true}));
    }
    let done = context.call_with("preferences.set", args)?;
    let text = {
        let now = get(&done, "value");
        let long = matches!(now, Some(Value::String(text)) if js::len(text) > 60);
        let tail = if long {
            ".".to_owned()
        } else {
            let said = if let Some(Value::String(_)) = now {
                let shown = safe(now);
                if shown.is_empty() { "(empty)".to_owned() } else { shown }
            } else {
                as_text(now)
            };
            format!(" to {said}.")
        };
        format!("Set {}{tail}", show(get(&done, "key")))
    };
    context.print(&done, text);
    Ok(Exit::OK)
}

// ── Usage ───────────────────────────────────────────────────────────────────────────────────────

/// `--days`, when it is given: one of the numbers.
fn days_of(context: &Context, allowed: &[i64]) -> Result<Option<i64>> {
    let Some(text) = context.opt("days") else { return Ok(None) };
    let days = js::parse_number(text);
    match allowed.iter().find(|day| **day as f64 == days) {
        Some(day) => Ok(Some(*day)),
        None => {
            let (last, rest) = allowed.split_last().unwrap_or((&0, &[]));
            let rest: Vec<String> = rest.iter().map(i64::to_string).collect();
            Err(usage(format!("--days is {} or {last}.", rest.join(", "))))
        }
    }
}

/// The arguments of a usage call: the days, then the harness when one is named.
fn usage_args(context: &Context, allowed: &[i64]) -> Result<Vec<Value>> {
    let days = days_of(context, allowed)?;
    let Some(harness) = context.opt("harness") else { return Ok(days.map(|days| vec![json!(days)]).unwrap_or_default()) };
    if js::trim(harness).is_empty() {
        return Err(usage("--harness names a harness, such as botkins or claude."));
    }
    Ok(vec![json!(days.unwrap_or(30)), json!(js::trim(harness).to_lowercase())])
}

const BILLINGS: [&str; 5] = ["plan", "api", "credits", "local", "unknown"];

fn billing_label(kind: Option<&Value>) -> String {
    let label = match kind.and_then(Value::as_str) {
        Some("plan") => Some("Plan"),
        Some("api") => Some("API key"),
        Some("credits") => Some("Copilot credits"),
        Some("local") => Some("Local"),
        Some("unknown") => Some("Not recorded"),
        _ => None,
    };
    label.map_or_else(|| show(kind), str::to_owned)
}

/// The filters of `usage show`: none when none was given.
fn filters_of(context: &Context) -> Result<Option<Value>> {
    let (group, bot, chat, billing) = (context.opt("group"), context.opt("bot"), context.opt("chat"), context.opt("billing"));
    if group.is_some_and(|group| !["day", "week", "month"].contains(&group)) {
        return Err(usage("--group is day, week or month."));
    }
    if billing.is_some_and(|billing| !BILLINGS.contains(&billing)) {
        return Err(usage(format!("--billing is {}.", BILLINGS.join(", "))));
    }
    for (name, value) in [("bot", bot), ("chat", chat)] {
        if value.is_some_and(|value| js::trim(value).is_empty()) {
            return Err(usage(format!("--{name} names one by its id.")));
        }
    }
    let mut out = Map::new();
    if let Some(group) = group.filter(|group| !group.is_empty()) {
        out.insert("group".to_owned(), json!(group));
    }
    if let Some(bot) = bot {
        out.insert("botId".to_owned(), json!(js::trim(bot)));
    }
    if let Some(chat) = chat {
        out.insert("chatId".to_owned(), json!(js::trim(chat)));
    }
    if let Some(billing) = billing {
        out.insert("billing".to_owned(), json!(billing));
    }
    Ok((!out.is_empty()).then(|| Value::Object(out)))
}

/// USD as the cost line reads it: "$0.082", "$1.94", "$212".
fn usd(value: Option<&Value>) -> String {
    if matches!(value, None | Some(Value::Null)) {
        return "-".to_owned();
    }
    let v = jsv::number(value);
    if v < 0.1 {
        format!("${}", js::fixed(v, 3))
    } else if v < 100.0 {
        format!("${}", js::fixed(v, 2))
    } else {
        format!("${}", js::number(js::round(v)))
    }
}

fn api_price(row: Option<&Value>) -> String {
    if yes(field(row, "apiPriced")) { usd(field(row, "apiCost")) } else { "-".to_owned() }
}

fn money(value: Option<&Value>) -> String {
    let v = jsv::number(value);
    format!("${}", if v >= 100.0 { js::fixed(v, 0) } else { js::fixed(v, 2) })
}

fn cost(row: Option<&Value>) -> String {
    if yes(field(row, "priced")) { money(field(row, "cost")) } else { "-".to_owned() }
}

/// A cache hit rate as a whole percent, "-" when no turn counted one.
fn cached(row: Option<&Value>) -> String {
    let Some(Value::Number(rate)) = field(row, "cacheHitRate") else { return "-".to_owned() };
    let rate = rate.as_f64().unwrap_or(f64::NAN);
    if rate > 0.0 && rate < 0.01 { "<1%".to_owned() } else { format!("{}%", js::number(js::round(rate * 100.0))) }
}

/// Each billing kind of a total on its own line, never added together.
fn billing_text(totals: Option<&Value>) -> Vec<String> {
    let mut lines = Vec::new();
    for kind in BILLINGS {
        let Some(k) = field(field(totals, "billing"), kind).filter(|k| yes(get(k, "turns"))) else { continue };
        let spend = if kind == "credits" && yes(get(k, "aiCredits")) {
            let credits = js::round(jsv::number(get(k, "aiCredits")) * 10.0) / 10.0;
            format!("{} credits ({})", js::grouped(credits), usd(get(k, "cost")))
        } else if kind == "api" && yes(get(k, "priced")) {
            format!("{} billed", usd(get(k, "cost")))
        } else {
            String::new()
        };
        lines.push(format!(
            "  {}: {}, API price {}{}",
            billing_label(Some(&json!(kind))),
            count(get(k, "turns"), "turn", "turns"),
            api_price(Some(k)),
            if spend.is_empty() { String::new() } else { format!(", {spend}") }
        ));
    }
    lines
}

fn time_text(value: Option<&Value>, length: usize) -> Result<String> {
    let iso = jsv::iso(value)?;
    Ok(js::head(&iso, length).replace('T', " "))
}

fn turns_table(rows: &[Value]) -> Result<String> {
    let mut cells = Vec::new();
    for row in rows {
        let total = jsv::number(get(row, "input")) + jsv::number(get(row, "cacheRead")) + jsv::number(get(row, "cacheWrite"));
        let title = if matches!(get(row, "title"), None | Some(Value::Null)) { get(row, "chatId") } else { get(row, "title") };
        cells.push(vec![
            time_text(get(row, "time"), 16)?,
            safe(title),
            format!("{}{}", safe(get(row, "model")), if yes(get(row, "speed")) { " (fast)" } else { "" }),
            billing_label(get(row, "billing")),
            js::grouped(total),
            grouped(get(row, "output")),
            cached(Some(row)),
            usd(get(row, "apiCost")),
        ]);
    }
    Ok(table(&["TIME", "CHAT", "MODEL", "BILLING", "IN", "OUT", "CACHED", "API PRICE"], &cells))
}

/// A token count as the context line writes it: 1.2k, 3.4M.
fn short_count(value: Option<&Value>) -> String {
    let n = jsv::number(value);
    let trim = |text: String| text.strip_suffix(".0").map(str::to_owned).unwrap_or(text);
    if n >= 1e6 {
        trim(js::fixed(n / 1e6, 1)) + "M"
    } else if n >= 1e3 {
        trim(js::fixed(n / 1e3, 1)) + "k"
    } else {
        js::number(js::round(n))
    }
}

fn seconds_text(value: Option<&Value>) -> String {
    if matches!(value, None | Some(Value::Null)) {
        return "-".to_owned();
    }
    let ms = jsv::number(value);
    if ms < 1000.0 { format!("{}ms", js::number(js::round(ms))) } else { format!("{}s", js::fixed(ms / 1000.0, 1)) }
}

fn context_text(ctx: Option<&Value>) -> Vec<String> {
    let Some(ctx) = ctx.filter(|ctx| yes(Some(ctx))) else { return Vec::new() };
    if !(jsv::number(get(ctx, "contextTurns")) > 0.0 || jsv::number(get(ctx, "ttftTurns")) > 0.0) {
        return Vec::new();
    }
    let mut parts = Vec::new();
    if get(ctx, "avgContext") != Some(&Value::Null) {
        parts.push(format!(
            "avg {} / turn (peak {}), overhead {}% ({} / turn)",
            short_count(get(ctx, "avgContext")),
            short_count(get(ctx, "peakContext")),
            show(get(ctx, "overheadPct")),
            short_count(get(ctx, "overheadTokens"))
        ));
    }
    if get(ctx, "avgFirstTokenMs") != Some(&Value::Null) {
        parts.push(format!(
            "avg TTFT {} (p50 {}, p95 {})",
            seconds_text(get(ctx, "avgFirstTokenMs")),
            seconds_text(get(ctx, "p50FirstTokenMs")),
            seconds_text(get(ctx, "p95FirstTokenMs"))
        ));
    }
    vec![format!(
        "Context: {} across {} ({}).",
        parts.join(", "),
        count(get(ctx, "measuredChats"), "chat", "chats"),
        count(get(ctx, "measuredTurns"), "turn", "turns")
    )]
}

fn decision_text(d: &Value) -> Vec<String> {
    let saved = |side: Option<&Value>| if yes(field(side, "savedPriced")) { usd(field(side, "routingSavedUsd")) } else { "-".to_owned() };
    let row = |label: &str, side: Option<&Value>| {
        let priced = json!({"apiPriced": field(side, "apiPriced"), "apiCost": field(side, "apiCost")});
        vec![
            label.to_owned(),
            jsv::cell(field(side, "calls")),
            jsv::cell(field(side, "avoided")),
            grouped(field(side, "routingSavedTokens")),
            saved(side),
            api_price(Some(&priced)),
        ]
    };
    let surfaces = get(d, "bySurface");
    let rows = vec![row("Coordinator", field(surfaces, "coordinator")), row("Workflows", field(surfaces, "workflow"))];
    vec![
        String::new(),
        format!(
            "Decision routing (savings are estimated): {} at API price {}, {} avoided, an estimated {} tokens and {} saved{}.",
            count(get(d, "calls"), "call", "calls"),
            api_price(Some(d)),
            count(get(d, "avoided"), "turn", "turns"),
            grouped(get(d, "routingSavedTokens")),
            saved(Some(d)),
            if yes(get(d, "savedUnpriced")) { format!(" ({} without a price)", show(get(d, "savedUnpriced"))) } else { String::new() }
        ),
        table(&["WHERE", "CALLS", "AVOIDED", "EST. TOKENS SAVED", "EST. USD SAVED", "CALL API PRICE"], &rows),
    ]
}

fn usage_text(report: &Value) -> String {
    let totals = get(report, "totals");
    let days = get(report, "days");
    let mut head = if days.is_some_and(|days| days.as_f64() == Some(1.0)) { "Today".to_owned() } else { format!("The last {} days", show(days)) };
    if yes(get(report, "harness")) {
        let wanted = get(report, "harness");
        let label =
            items(get(report, "harnesses")).iter().find(|item| get(item, "id") == wanted).and_then(|item| get(item, "label")).filter(|label| !label.is_null());
        head += &format!(", {} only", label.map_or_else(|| safe(wanted), js::string));
    }
    if yes(get(report, "botId")) {
        head += &format!(", bot {}", safe(get(report, "botId")));
    }
    if yes(get(report, "chatId")) {
        head += &format!(", chat {}", safe(get(report, "chatId")));
    }
    if yes(get(report, "billing")) {
        head += &format!(", {} only", billing_label(get(report, "billing")));
    }
    head += &format!(": {}.", count(field(totals, "turns"), "turn", "turns"));
    let mut lines = vec![head];
    if yes(field(totals, "billing")) {
        let priced = field(totals, "apiPriced");
        let partial = yes(priced) && jsv::number(priced) < jsv::number(field(totals, "turns"));
        lines.push(format!(
            "API price of all turns {}{}. By billing, never added together:",
            api_price(totals),
            if partial { format!(" (priced for {} of the {} turns)", show(priced), show(field(totals, "turns"))) } else { String::new() }
        ));
        lines.extend(billing_text(totals));
    }
    let priced = field(totals, "priced");
    lines.push(format!(
        "Tokens in {}, out {}, read from the cache {}{}. Cache hit rate {}. Cost {}{}.",
        grouped(field(totals, "input")),
        grouped(field(totals, "output")),
        grouped(field(totals, "cacheRead")),
        if yes(field(totals, "cacheWrite")) { format!(", written to the cache {}", grouped(field(totals, "cacheWrite"))) } else { String::new() },
        cached(totals),
        cost(totals),
        if yes(priced) && jsv::number(priced) < jsv::number(field(totals, "turns")) {
            format!(" (priced for {} of the {} turns)", show(priced), show(field(totals, "turns")))
        } else {
            String::new()
        }
    ));
    lines.extend(context_text(get(report, "context")));
    if let Some(decisions) = get(report, "decisions").filter(|d| yes(Some(d))) {
        lines.extend(decision_text(decisions));
    }
    let by_model = items(get(report, "byModel"));
    if !by_model.is_empty() {
        let rows: Vec<Vec<String>> = by_model
            .iter()
            .map(|row| {
                vec![
                    safe(get(row, "model")),
                    safe_empty(get(row, "provider")),
                    jsv::cell(get(row, "turns")),
                    grouped(get(row, "input")),
                    grouped(get(row, "output")),
                    cached(Some(row)),
                    cost(Some(row)),
                ]
            })
            .collect();
        lines.extend([String::new(), "By model:".to_owned(), table(&["MODEL", "PROVIDER", "TURNS", "IN", "OUT", "CACHED", "COST"], &rows)]);
    }
    let by_harness = items(get(report, "byHarness"));
    if !by_harness.is_empty() {
        let rows: Vec<Vec<String>> = by_harness
            .iter()
            .map(|row| {
                vec![
                    safe(get(row, "label")),
                    jsv::cell(get(row, "turns")),
                    grouped(get(row, "input")),
                    grouped(get(row, "output")),
                    cached(Some(row)),
                    cost(Some(row)),
                ]
            })
            .collect();
        lines.extend([String::new(), "By harness:".to_owned(), table(&["HARNESS", "TURNS", "IN", "OUT", "CACHED", "COST"], &rows)]);
    }
    let by_bot = items(get(report, "byBot"));
    if !by_bot.is_empty() {
        let rows: Vec<Vec<String>> = by_bot
            .iter()
            .map(|row| {
                let per_turn = if yes(get(row, "apiPriced")) {
                    let each = jsv::number(get(row, "apiCost")) / jsv::number(get(row, "apiPriced"));
                    usd(Some(&json::number(each)))
                } else {
                    "-".to_owned()
                };
                vec![
                    safe(get(row, "name")),
                    jsv::cell(get(row, "turns")),
                    grouped(get(row, "input")),
                    grouped(get(row, "output")),
                    cached(Some(row)),
                    cost(Some(row)),
                    api_price(Some(row)),
                    per_turn,
                ]
            })
            .collect();
        lines.extend([String::new(), "By bot:".to_owned(), table(&["BOT", "TURNS", "IN", "OUT", "CACHED", "COST", "API PRICE", "API / TURN"], &rows)]);
    }
    let by_group = items(get(report, "byGroup"));
    if !by_group.is_empty() && get(report, "group") != Some(&json!("day")) {
        let group = show(get(report, "group"));
        let rows: Vec<Vec<String>> = by_group
            .iter()
            .map(|row| {
                vec![jsv::cell(get(row, "key")), jsv::cell(get(row, "turns")), grouped(get(row, "input")), grouped(get(row, "output")), api_price(Some(row))]
            })
            .collect();
        lines.extend([String::new(), format!("By {group}:"), table(&[group.to_uppercase().as_str(), "TURNS", "IN", "OUT", "API PRICE"], &rows)]);
    }
    let top = items(get(report, "topChats"));
    if !top.is_empty() {
        let rows: Vec<Vec<String>> =
            top.iter().map(|row| vec![safe(get(row, "title")), safe(get(row, "botName")), jsv::cell(get(row, "turns")), api_price(Some(row))]).collect();
        lines.extend([String::new(), "Most expensive chats:".to_owned(), table(&["CHAT", "BOT", "TURNS", "API PRICE"], &rows)]);
    }
    let tips = items(get(report, "tips"));
    if !tips.is_empty() {
        lines.push(String::new());
        lines.push("Where to save:".to_owned());
        lines.extend(tips.iter().map(|tip| format!("- {}", safe(get(tip, "text")))));
    }
    lines.join("\n")
}

/// `"  ".repeat(n)`, with n as JavaScript turns it into a count.
fn indent(depth: f64) -> String {
    if depth.is_finite() && depth > 0.0 { "  ".repeat(depth as usize) } else { String::new() }
}

/// A Botkins Router job's usage as text: its totals, then one line per run with its level, depth, pattern and models.
fn job_text(job: &Value) -> String {
    let money = |value: Option<&Value>| -> String {
        if matches!(value, None | Some(Value::Null)) {
            return "-".to_owned();
        }
        let n = jsv::number(value);
        format!("${}", if n.abs() < 0.01 { js::fixed(n, 4) } else { js::fixed(n, 2) })
    };
    let totals = get(job, "totals");
    let runs = get(job, "runs");
    let priced_cost = |value: Option<&Value>| if yes(field(value, "apiPriced")) { field(value, "apiCost").cloned() } else { None };
    let mut lines = vec![format!(
        "Job {}: {} run{}, {} in, {} out, API price {}",
        show(get(job, "job")),
        show(runs),
        if runs == Some(&json!(1)) { "" } else { "s" },
        show(field(totals, "input")),
        show(field(totals, "output")),
        money(priced_cost(totals).as_ref())
    )];
    if let Some(Value::Object(kinds)) = field(totals, "billing") {
        for (kind, b) in kinds {
            lines.push(format!(
                "  {kind}: API price {}{}",
                money(priced_cost(Some(b)).as_ref()),
                if yes(get(b, "priced")) { format!(", charged {}", money(get(b, "cost"))) } else { String::new() }
            ));
        }
    }
    if let Some(estimate) = get(job, "estimate").filter(|e| yes(Some(e))) {
        lines.push(format!("  Estimated saving vs frontier: {} (estimate, includes router overhead; can be negative)", money(get(estimate, "savedUsd"))));
    }
    for step in items(get(job, "trace")) {
        let mut models: Vec<String> = truthy_text(field(get(step, "parent"), "model")).into_iter().collect();
        for w in items(get(step, "workers")) {
            models.push(format!(
                "{}{} {}",
                show(get(w, "model")),
                if yes(get(w, "reasoningEffort")) { format!("/{}", show(get(w, "reasoningEffort"))) } else { String::new() },
                show(get(w, "role"))
            ));
        }
        let models: Vec<String> = models.into_iter().filter(|m| !m.is_empty()).collect();
        let models = models.join(", ");
        let named = if yes(get(step, "taskId")) { format!("task {}", show(get(step, "taskId"))) } else { format!("run {}", show(get(step, "runId"))) };
        let mut facts: Vec<String> = [get(step, "level"), get(step, "pattern")].into_iter().filter_map(truthy_text).collect();
        if yes(get(step, "limit")) {
            facts.push(format!("limit {}", show(get(step, "limit"))));
        }
        if yes(get(step, "fallback")) {
            facts.push(format!("fallback {}", show(get(step, "fallback"))));
        }
        let depth = jsv::number(get(step, "depth"));
        let depth = if depth.is_nan() { 0.0 } else { depth };
        lines.push(format!("  {}{named}: {}{}", indent(depth), facts.join(" · "), if models.is_empty() { String::new() } else { format!(" · {models}") }));
        let children = items(get(step, "children")).iter().chain(items(get(step, "teammates")));
        for child in children {
            let named =
                if yes(get(child, "botId")) { format!("teammate {}", show(get(child, "botId"))) } else { format!("subagent {}", show(get(child, "id"))) };
            let mut facts: Vec<String> =
                [get(child, "pattern"), field(get(child, "parent"), "model"), get(child, "reason")].into_iter().filter_map(truthy_text).collect();
            if yes(get(child, "limit")) {
                facts.push(format!("limit {}", show(get(child, "limit"))));
            }
            lines.push(format!("  {}{named}: {}", indent(depth + 1.0), facts.join(" · ")));
        }
    }
    lines.join("\n")
}

fn chat_text(chat: &Value) -> Result<String> {
    let totals = get(chat, "totals");
    let mut lines = vec![format!(
        "{} ({}): {}, API price {}.",
        safe(get(chat, "title")),
        safe(get(chat, "botName")),
        count(field(totals, "turns"), "turn", "turns"),
        api_price(totals)
    )];
    lines.extend(billing_text(totals));
    let turns = items(get(chat, "turns"));
    if !turns.is_empty() {
        lines.push(String::new());
        lines.push(turns_table(turns)?);
    }
    Ok(lines.join("\n"))
}

fn usage_cache_text(report: &Value) -> Result<String> {
    let current = get(report, "current").filter(|c| !c.is_null()).cloned().unwrap_or_else(|| json!({}));
    let cur = &current;
    let status = get(cur, "status").and_then(Value::as_str);
    let expires = match get(cur, "expiresAt") {
        Some(Value::Number(n)) => n.as_f64().filter(|n| n.is_finite()),
        _ => None,
    };
    let remain = match (status, expires) {
        (Some("warm"), Some(expires)) => {
            let now = match get(report, "now") {
                None | Some(Value::Null) => time::now_ms() as f64,
                value => jsv::number(value),
            };
            let ms = (expires - now).max(0.0);
            format!("{} left", if ms < 60_000.0 { "<1m".to_owned() } else { format!("{}m", js::number(js::round(ms / 60_000.0))) })
        }
        (Some("estimated"), _) => "est.".to_owned(),
        (Some("broken"), _) => {
            format!("broken{}", if yes(get(cur, "brokenReason")) { format!(" ({})", show(get(cur, "brokenReason"))) } else { String::new() })
        }
        (Some("expired"), _) => "expired".to_owned(),
        _ => "n/a".to_owned(),
    };
    let ttl_requested = match get(cur, "ttlRequestedMs").and_then(Value::as_f64) {
        Some(3_600_000.0) => "1h",
        Some(300_000.0) => "5m",
        Some(86_400_000.0) => "24h",
        _ => "n/a",
    };
    let title = if yes(get(report, "title")) { get(report, "title") } else { get(report, "chatId") };
    let mut lines = vec![
        format!(
            "{} ({}): cache {remain}, observed TTL {}, requested TTL {ttl_requested}.",
            safe(title),
            safe(get(report, "botName")),
            or_text(get(cur, "ttlObserved"), "unknown")
        ),
        format!(
            "Requests {}, cold misses {}, breaks {}.",
            grouped(get(report, "requests")),
            grouped(get(report, "coldMisses")),
            grouped(get(report, "breaks"))
        ),
    ];
    if yes(get(report, "ttlMismatch")) {
        lines.push(format!(
            "Warning: 1h cache was requested, but only 5m writes were observed ({}).",
            count(get(report, "ttlMismatchCount"), "request", "requests")
        ));
    }
    let rows = items(get(report, "rows"));
    if !rows.is_empty() {
        let mut cells = Vec::new();
        for r in rows {
            let broken = get(r, "eventKind") == Some(&json!("break"));
            let dash = || "-".to_owned();
            let note = if broken {
                safe(Some(jsv::or(get(r, "breakReason"), &json!("broken"))))
            } else {
                let notes: Vec<&str> = [(yes(get(r, "coldMiss")), "cold miss"), (yes(get(r, "ttlMismatch")), "1h->5m mismatch")]
                    .into_iter()
                    .filter(|(on, _)| *on)
                    .map(|(_, note)| note)
                    .collect();
                if notes.is_empty() { dash() } else { notes.join(", ") }
            };
            cells.push(vec![
                time_text(get(r, "at"), 19)?,
                (if broken { "break" } else { "req" }).to_owned(),
                safe(get(r, "model")),
                if broken { dash() } else { format!("{}{}", or_text(get(r, "ttlObserved"), "unknown"), if yes(get(r, "estimated")) { " (est.)" } else { "" }) },
                if broken { dash() } else { grouped(get(r, "writeTokens")) },
                if broken { dash() } else { grouped(get(r, "write1hTokens")) },
                if broken { dash() } else { grouped(get(r, "readTokens")) },
                note,
            ]);
        }
        lines.push(String::new());
        lines.push(table(&["WHEN", "KIND", "MODEL", "TTL", "WRITE", "WRITE 1H", "READ", "NOTE"], &cells));
    }
    Ok(lines.join("\n"))
}

fn per_million(value: Option<&Value>) -> String {
    if matches!(value, None | Some(Value::Null)) { "-".to_owned() } else { format!("${}", show(value)) }
}

fn prices_text(info: &Value) -> Result<String> {
    let source = get(info, "source");
    let fetched = match field(source, "fetchedAt") {
        value if yes(value) => format!(", fetched {}", js::head(&jsv::iso(value)?, 10)),
        _ => String::new(),
    };
    let mut lines = vec![format!("Prices: {}{fetched}, {} models. USD per 1M tokens.", show(field(source, "name")), grouped(get(info, "models")))];
    if yes(get(info, "model")) {
        lines.push(String::new());
        let model = get(info, "model");
        let line = match get(info, "price").filter(|price| yes(Some(price))) {
            Some(price) => {
                let tiers = items(get(price, "tiers"));
                format!(
                    "{}{}: input {}, output {}, cache read {}, cache write {}{}{}.",
                    safe(model),
                    if yes(get(price, "override")) { " (your override)".to_owned() } else { format!(" (as {})", safe(get(price, "key"))) },
                    per_million(get(price, "input")),
                    per_million(get(price, "output")),
                    per_million(get(price, "cacheRead")),
                    per_million(get(price, "cacheWrite")),
                    match get(price, "fast").filter(|fast| yes(Some(fast))) {
                        Some(fast) => format!(". Fast: input {}, output {}", per_million(get(fast, "input")), per_million(get(fast, "output"))),
                        None => String::new(),
                    },
                    match tiers.first() {
                        Some(tier) => format!(". Long context above {} tokens: input {}", grouped(get(tier, "above")), per_million(get(tier, "input"))),
                        None => String::new(),
                    }
                )
            }
            None => format!("{} has no known price. Set one with `botkins usage prices set`.", safe(model)),
        };
        lines.push(line);
    }
    lines.push(String::new());
    let overrides = items(get(info, "overrides"));
    if overrides.is_empty() {
        lines.push("No price overrides.".to_owned());
    } else {
        let rows: Vec<Vec<String>> = overrides
            .iter()
            .map(|row| {
                vec![
                    safe(get(row, "model")),
                    per_million(get(row, "input")),
                    per_million(get(row, "output")),
                    per_million(get(row, "cacheRead")),
                    per_million(get(row, "cacheWrite")),
                ]
            })
            .collect();
        lines.push(table(&["OVERRIDE", "INPUT", "OUTPUT", "CACHE READ", "CACHE WRITE"], &rows));
    }
    Ok(lines.join("\n"))
}

/// A price from an option, USD per 1M tokens.
fn price_option(context: &Context, name: &str, required: bool) -> Result<Option<f64>> {
    let Some(text) = context.opt(name) else {
        if required {
            return Err(usage(format!("--{name} is the price per 1M tokens, in USD.")));
        }
        return Ok(None);
    };
    let price = js::parse_number(text);
    if !price.is_finite() || !(0.0..=100_000.0).contains(&price) {
        return Err(usage(format!("--{name} is a price from 0 to 100000 USD per 1M tokens.")));
    }
    Ok(Some(price))
}

fn whole_in(text: Option<&str>, min: f64, max: f64) -> Option<usize> {
    let n = js::parse_number(text?);
    (n.is_finite() && n.fract() == 0.0 && (min..=max).contains(&n)).then_some(n as usize)
}

/// `--limit`: a whole number from 1 to 500, or none.
fn limit_of(context: &Context) -> Result<Option<usize>> {
    match context.opt("limit") {
        None => Ok(None),
        some => whole_in(some, 1.0, 500.0).map(Some).ok_or_else(|| usage("--limit is a whole number from 1 to 500.")),
    }
}

fn usage_show(context: &mut Context) -> Result<i32> {
    let args = usage_args(context, &[1, 7, 30, 90])?;
    let filters = filters_of(context)?;
    let args = match filters {
        Some(filters) => vec![args.first().cloned().unwrap_or(json!(30)), args.get(1).cloned().unwrap_or(Value::Null), filters],
        None => args,
    };
    let report = context.call_with("usage.report", args)?;
    let text = if context.json { String::new() } else { usage_text(&report) };
    context.print(&report, text);
    Ok(Exit::OK)
}

fn usage_turns(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("This command takes no words. Use --chat to name a chat."));
    }
    let limit = limit_of(context)?;
    let mut query = Map::new();
    if let Some(chat) = context.opt("chat").filter(|chat| !chat.is_empty()) {
        query.insert("chatId".to_owned(), json!(chat));
    }
    if let Some(bot) = context.opt("bot").filter(|bot| !bot.is_empty()) {
        query.insert("botId".to_owned(), json!(bot));
    }
    if let Some(limit) = limit {
        query.insert("limit".to_owned(), json!(limit));
    }
    let rows = context.call("usage.turns", [Value::Object(query)])?;
    let list = items(Some(&rows));
    let text = if context.json {
        String::new()
    } else if list.is_empty() {
        "No finished turns.".to_owned()
    } else {
        turns_table(list)?
    };
    context.print(&rows, text);
    Ok(Exit::OK)
}

fn usage_chat(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the chat by its id (`botkins chats list` shows them)."));
    }
    let limit = limit_of(context)?;
    let mut args = vec![json!(context.args[0])];
    if let Some(limit) = limit {
        args.push(json!({"limit": limit}));
    }
    let report = context.call_with("usage.chat", args)?;
    let text = if context.json { String::new() } else { chat_text(&report)? };
    context.print(&report, text);
    Ok(Exit::OK)
}

fn usage_cache(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the chat by its id (`botkins chats list` shows them)."));
    }
    let limit = limit_of(context)?;
    let mut args = vec![json!(context.args[0])];
    if let Some(limit) = limit {
        args.push(json!({"limit": limit}));
    }
    let report = context.call_with("usage.cache", args)?;
    let text = if context.json { String::new() } else { usage_cache_text(&report)? };
    context.print(&report, text);
    Ok(Exit::OK)
}

fn usage_job(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the job by its id (the routed run that began it)."));
    }
    let job = context.call("usage.job", [json!(context.args[0])])?;
    context.print_with(&job, job_text);
    Ok(Exit::OK)
}

fn usage_prices(context: &mut Context) -> Result<i32> {
    let verb = context.args.first().cloned();
    let model = context.args.get(1).cloned();
    let extra = context.args.len() > 2;
    if verb.as_deref() == Some("set") {
        let Some(model) = model.filter(|model| !model.is_empty()).filter(|_| !extra) else {
            return Err(usage("Name one model: botkins usage prices set <model> --input <usd> --output <usd>."));
        };
        let input = price_option(context, "input", true)?;
        let output = price_option(context, "output", true)?;
        let mut prices = Map::new();
        prices.insert("input".to_owned(), json::number(input.unwrap_or_default()));
        prices.insert("output".to_owned(), json::number(output.unwrap_or_default()));
        let read = price_option(context, "cache-read", false)?;
        let write = price_option(context, "cache-write", false)?;
        if let Some(read) = read {
            prices.insert("cacheRead".to_owned(), json::number(read));
        }
        if let Some(write) = write {
            prices.insert("cacheWrite".to_owned(), json::number(write));
        }
        let info = context.call("usage.prices.set", [json!(model), Value::Object(prices)])?;
        let text = if context.json { String::new() } else { prices_text(&info)? };
        context.print(&info, text);
        return Ok(Exit::OK);
    }
    if verb.as_deref() == Some("unset") {
        let Some(model) = model.filter(|model| !model.is_empty()).filter(|_| !extra) else {
            return Err(usage("Name one model: botkins usage prices unset <model>."));
        };
        if !confirm(context, &format!("Take away the price override for {}?", safe(Some(&json!(model)))))? {
            return Ok(Exit::FAILED);
        }
        let info = context.call("usage.prices.unset", [json!(model)])?;
        let text = if context.json { String::new() } else { prices_text(&info)? };
        context.print(&info, text);
        return Ok(Exit::OK);
    }
    if context.args.len() > 1 {
        return Err(usage("Name one model, or none."));
    }
    let info = context.call_with("usage.prices", verb.iter().map(|word| json!(word)).collect())?;
    let text = if context.json { String::new() } else { prices_text(&info)? };
    context.print(&info, text);
    Ok(Exit::OK)
}

/// What Node's `Buffer.from(text, "base64")` makes of a text: it skips what is no digit and ignores the padding.
fn lenient_base64(text: &str) -> Vec<u8> {
    let mut digits: String = text
        .chars()
        .filter_map(|c| match c {
            '-' => Some('+'),
            '_' => Some('/'),
            c if c.is_ascii_alphanumeric() || c == '+' || c == '/' => Some(c),
            _ => None,
        })
        .collect();
    if digits.len() % 4 == 1 {
        digits.pop();
    }
    let engine = GeneralPurpose::new(
        &alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true),
    );
    engine.decode(digits).unwrap_or_default()
}

fn usage_export(context: &mut Context) -> Result<i32> {
    let (format, tab, scope, orientation) = (
        context.opt("format").map(str::to_owned),
        context.opt("tab").map(str::to_owned),
        context.opt("scope").map(str::to_owned),
        context.opt("orientation").map(str::to_owned),
    );
    let shaped = format.is_some() || tab.is_some() || scope.is_some() || orientation.is_some();
    if format.as_deref().is_some_and(|format| !["csv", "png", "html"].contains(&format)) {
        return Err(usage("--format is csv, png or html."));
    }
    if scope.as_deref().is_some_and(|scope| !["view", "full"].contains(&scope)) {
        return Err(usage("--scope is view or full."));
    }
    if orientation.as_deref().is_some_and(|orientation| !["portrait", "landscape"].contains(&orientation)) {
        return Err(usage("--orientation is portrait or landscape."));
    }
    if tab.as_deref().is_some_and(|tab| !["overview", "context", "harnesses", "models", "bots", "activity", "limits"].contains(&tab)) {
        return Err(usage("--tab is overview, context, harnesses, models, bots, activity or limits."));
    }
    let path = context.opt("output").map(str::to_owned);
    if format.as_deref() == Some("png") && path.is_none() && !context.json {
        return Err(usage("A PNG needs --output <path>."));
    }
    let args = usage_args(context, &[1, 7, 30, 90])?;
    let file = if shaped {
        let mut shape = Map::new();
        shape.insert("format".to_owned(), json!(format.as_deref().unwrap_or("csv")));
        shape.insert("tab".to_owned(), json!(tab.as_deref().unwrap_or("overview")));
        shape.insert("scope".to_owned(), json!(scope.as_deref().unwrap_or("view")));
        if let Some(orientation) = orientation.filter(|o| !o.is_empty()) {
            shape.insert("orientation".to_owned(), json!(orientation));
        }
        context.call("usage.export", [args.first().cloned().unwrap_or(json!(30)), args.get(1).cloned().unwrap_or(Value::Null), Value::Object(shape)])?
    } else {
        context.call_with("usage.export", args)?
    };
    let bytes: Vec<u8> = match get(&file, "text") {
        Some(Value::String(text)) => text.clone().into_bytes(),
        _ => lenient_base64(&get(&file, "base64").map(js::string).unwrap_or_default()),
    };
    let Some(path) = path else {
        if context.json {
            context.print(&file, Option::<String>::None);
        } else {
            context.stdout.write(&show(get(&file, "text")));
        }
        return Ok(Exit::OK);
    };
    if std::path::Path::new(&path).exists() && !confirm(context, &format!("Replace {path}?"))? {
        return Ok(Exit::FAILED);
    }
    write_private(&path, &bytes).map_err(|error| CliError::new(format!("The file {path} cannot be written: {}", node_error(&error, "open", Some(&path)))))?;
    let mut done = Map::new();
    for key in ["name", "days"] {
        if let Some(value) = get(&file, key) {
            done.insert(key.to_owned(), value.clone());
        }
    }
    done.insert("saved".to_owned(), json!(path));
    done.insert("bytes".to_owned(), json!(bytes.len()));
    let done = Value::Object(done);
    let text = format!("Saved {} ({} bytes) to {}.", show(get(&done, "name")), js::grouped(bytes.len() as f64), safe(Some(&json!(path))));
    context.print(&done, text);
    Ok(Exit::OK)
}

/// A file that only its owner reads (the mode matters when it is made new).
fn write_private(path: &str, bytes: &[u8]) -> std::io::Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
    file.write_all(bytes)
}

// ── The cache ───────────────────────────────────────────────────────────────────────────────────

fn cache_info_text(info: &Value) -> String {
    let bytes = get(info, "bytes");
    format!(
        "The window's cache: {} bytes{}. Bot menus kept: {}.",
        grouped(bytes),
        if bytes.is_some_and(|bytes| bytes.as_f64() == Some(0.0)) { " (this host has none)" } else { "" },
        show(get(info, "catalogs"))
    )
}

fn cache_show(context: &mut Context) -> Result<i32> {
    let info = context.call("cache.info", [])?;
    context.print_with(&info, cache_info_text);
    Ok(Exit::OK)
}

fn cache_clear(context: &mut Context) -> Result<i32> {
    if !confirm(context, "Clear the cache?")? {
        return Ok(Exit::FAILED);
    }
    let info = context.call("cache.clear", [])?;
    context.print_with(&info, |info| format!("The cache is clear. {}", cache_info_text(info)));
    Ok(Exit::OK)
}

// ── The Mac tools ───────────────────────────────────────────────────────────────────────────────

const MAC_TOOLS: [(&str, &str); 2] = [("imessage", "iMessage"), ("mail", "Mail")];
const LEVELS: [&str; 3] = ["off", "read", "interact"];

fn mac_text(status: &Value) -> String {
    if !yes(get(status, "available")) {
        return "iMessage and Mail tools work only in Botkins on a Mac. This computer is not one.".to_owned();
    }
    let missing: Vec<String> = get(status, "permissions")
        .and_then(Value::as_object)
        .map(|permissions| {
            permissions
                .iter()
                .filter(|(_, allowed)| !jsv::yes(Some(allowed)))
                .map(|(name, _)| match name.as_str() {
                    "fullDisk" => "Full Disk Access (to read Messages)".to_owned(),
                    "messagesAutomation" => "Automation of Messages".to_owned(),
                    "mailAutomation" => "Automation of Mail".to_owned(),
                    other => other.to_owned(),
                })
                .collect()
        })
        .unwrap_or_default();
    let mut lines: Vec<String> =
        MAC_TOOLS.iter().map(|(tool, name)| format!("{}{}", crate::output::pad_end(name, 9), or_text(field(get(status, "levels"), tool), "off"))).collect();
    lines.push(String::new());
    let imsg = get(status, "imsg");
    if yes(field(imsg, "found")) {
        lines.push("The imsg program is installed.".to_owned());
    } else {
        let command = field(field(imsg, "install"), "command");
        lines
            .push(format!("The imsg program is not installed. iMessage needs it: {}.", safe(Some(jsv::or(command, &json!("brew install steipete/tap/imsg"))))));
    }
    if !missing.is_empty() {
        lines.push(format!("macOS has not allowed Botkins: {}. Allow it in System Settings › Privacy & Security.", missing.join(", ")));
    }
    lines.join("\n")
}

fn mac_tools_status(context: &mut Context) -> Result<i32> {
    let status = context.call("macTools.status", [])?;
    context.print_with(&status, mac_text);
    Ok(Exit::OK)
}

fn mac_tools_set(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give the tool (imessage or mail) and the level (off, on, read or interact)."));
    }
    let (reference, word) = (context.args[0].clone(), context.args[1].clone());
    let level = match js::trim(&word).to_lowercase().as_str() {
        "on" | "read" => "read",
        "off" => "off",
        "interact" => "interact",
        _ => return Err(usage("A level is off, on, read or interact.")),
    };
    let status = context.call("macTools.status", [])?;
    // Which tool: the service finds it by name. Here only to show what it would give, so the same rule is used.
    let wanted = js::trim(&reference).to_lowercase();
    let exact = MAC_TOOLS.iter().find(|(id, name)| *id == wanted || name.to_lowercase() == wanted);
    let starts: Vec<&(&str, &str)> = MAC_TOOLS.iter().filter(|(id, _)| id.starts_with(&wanted)).collect();
    let tool = exact.or_else(|| (starts.len() == 1).then(|| starts[0]));
    // A computer that is not a Mac gets no question: the app's own refusal is the answer.
    // What it gives is shown on standard error with --yes and --json too. The call carries the mark of the yes.
    let mut agreed = false;
    if let Some((id, name)) = tool.filter(|_| yes(get(&status, "available"))) {
        let level_now = position(&LEVELS, field(get(&status, "levels"), id).or(Some(&json!("off"))).filter(|v| !v.is_null()).or(Some(&json!("off"))));
        let level_new = LEVELS.iter().position(|item| *item == level).map_or(-1, |at| at as i32);
        if level_new > level_now {
            let gives = match (*id, level) {
                ("imessage", "read") => {
                    "list your recent chats, read the messages of any chat, and search all of your message history (imessage_chats, imessage_history, imessage_search). They do not ask you first."
                }
                ("imessage", _) => {
                    "send an iMessage or SMS as you (imessage_send), and the same reading. A send asks you in the chat first, and a bot can send only a few in one reply."
                }
                (_, "read") => {
                    "list your mailboxes, search your mail, and read the text of any email (mail_mailboxes, mail_search, mail_read). They do not ask you first."
                }
                _ => {
                    "send email from your default account and mark email read or unread (mail_send, mail_mark_read), and the same reading. Each of these asks you in the chat first, and a bot can send only a few in one reply."
                }
            };
            let runs = if *id == "imessage" {
                "Botkins runs the imsg program on this Mac to do this."
            } else {
                "Botkins runs /usr/bin/osascript with its own fixed scripts on this Mac to do this."
            };
            said(context, &format!("This lets bots use {name} on this Mac. At the level {level}, bots can {gives}\n{runs}"));
            if !confirm(context, &format!("Let bots use {name} at the level {level}?"))? {
                return Ok(Exit::FAILED);
            }
            agreed = true;
        }
    }
    let mut args = vec![json!(reference), json!(level)];
    if agreed {
        args.push(json!({"agreed": true}));
    }
    let done = context.call_with("macTools.set", args)?;
    let tool_id = get(&done, "tool").and_then(Value::as_str).map(str::to_owned);
    let now = tool_id.as_deref().and_then(|tool| field(get(&done, "levels"), tool));
    let text = format!("{} is {}.\n\n{}", show(get(&done, "name")), or_text(now, level), mac_text(&done));
    context.print(&done, text);
    Ok(Exit::OK)
}

// ── Workspace storage & pruning ─────────────────────────────────────────────────────────────────

fn format_bytes(value: Option<&Value>) -> String {
    let finite = matches!(value, Some(Value::Number(n)) if n.as_f64().is_some_and(f64::is_finite));
    let bytes = jsv::number(value);
    if !finite || bytes < 1024.0 {
        let rounded = if bytes.is_nan() || bytes == 0.0 { 0.0 } else { js::round(bytes) };
        return format!("{} B", js::number(rounded.max(0.0)));
    }
    if bytes < 1024.0 * 1024.0 { format!("{} KB", js::fixed(bytes / 1024.0, 1)) } else { format!("{} MB", js::fixed(bytes / 1024.0 / 1024.0, 1)) }
}

fn parse_whole(raw: &str, name: &str, min: usize, max: usize) -> Result<usize> {
    let word = js::trim(raw);
    let n = if !word.is_empty() && word.chars().all(|c| c.is_ascii_digit()) { js::parse_number(word) } else { f64::NAN };
    if !(n.is_finite() && n >= min as f64 && n <= max as f64) {
        return Err(usage(format!("--{name} must be a whole number from {min} to {max}.")));
    }
    Ok(n as usize)
}

fn workspace_stats_text(stats: &Value) -> Result<String> {
    let trimmed = get(stats, "trimmedRuns");
    let mut lines = vec![
        format!("Workspace file: {} ({} in runs)", format_bytes(get(stats, "bytes")), format_bytes(get(stats, "runsBytes"))),
        format!(
            "Runs: {} across {} chats{}",
            grouped(get(stats, "runCount")),
            grouped(get(stats, "chatCount")),
            if yes(trimmed) { format!(" ({} already trimmed)", grouped(trimmed)) } else { String::new() }
        ),
    ];
    if yes(get(stats, "oldestRunAt")) {
        lines.push(format!("Oldest run: {}", js::head(&jsv::iso(get(stats, "oldestRunAt"))?, 10)));
    }
    if yes(get(stats, "archiveDir")) {
        lines.push(format!("Archive folder: {}", safe(get(stats, "archiveDir"))));
    }
    Ok(lines.join("\n"))
}

fn plural(value: Option<&Value>) -> &'static str {
    if value.is_some_and(|value| value.as_f64() == Some(1.0)) { "" } else { "s" }
}

fn workspace_prune_text(result: &Value) -> String {
    let delete = get(result, "mode") == Some(&json!("delete"));
    let (verb, past) = if delete { ("delete", "Deleted") } else { ("trim", "Trimmed") };
    let affected = get(result, "affectedCount");
    let mode = show(get(result, "mode"));
    let (keep_days, keep_runs) = (show(get(result, "keepDays")), show(get(result, "keepRuns")));
    if yes(get(result, "dryRun")) {
        if !yes(affected) {
            return format!("Nothing to {verb} (keep {keep_days} days, newest {keep_runs} runs; workspace is {}).", format_bytes(get(result, "beforeBytes")));
        }
        let mut lines = vec![
            format!("Dry run ({mode}, keep {keep_days} days, newest {keep_runs} runs):"),
            format!("  Would {verb}: {} run{}", grouped(affected), plural(affected)),
            format!(
                "  Size: {} -> {} (saves {})",
                format_bytes(get(result, "beforeBytes")),
                format_bytes(get(result, "afterBytes")),
                format_bytes(get(result, "savedBytes"))
            ),
        ];
        if yes(get(result, "archivePath")) {
            lines.push(format!("  Archive would be written to: {}", safe(get(result, "archivePath"))));
        }
        return lines.join("\n");
    }
    if !yes(affected) {
        return format!("Nothing to {verb}. Workspace stays {}.", format_bytes(get(result, "beforeBytes")));
    }
    let mut lines = vec![
        format!("{past} {} run{} (mode: {mode}, keep {keep_days} days, newest {keep_runs} runs).", grouped(affected), plural(affected)),
        format!(
            "Size: {} -> {} (saved {}).",
            format_bytes(get(result, "beforeBytes")),
            format_bytes(get(result, "afterBytes")),
            format_bytes(get(result, "savedBytes"))
        ),
    ];
    if yes(get(result, "archivePath")) {
        lines.push(format!("Archive: {}", safe(get(result, "archivePath"))));
    }
    lines.join("\n")
}

fn workspace_stats(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("This command takes no arguments."));
    }
    let stats = context.call("workspace.stats", [])?;
    let text = if context.json { String::new() } else { workspace_stats_text(&stats)? };
    context.print(&stats, text);
    Ok(Exit::OK)
}

fn workspace_prune(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("Use options (--keep-days, --keep-runs, --mode, --dry-run, --yes) instead of positional arguments."));
    }
    let mut opts = Map::new();
    if let Some(days) = context.opt("keep-days") {
        opts.insert("keepDays".to_owned(), json!(parse_whole(days, "keep-days", 1, 3650)?));
    }
    if let Some(runs) = context.opt("keep-runs") {
        opts.insert("keepRuns".to_owned(), json!(parse_whole(runs, "keep-runs", 0, 100_000)?));
    }
    if let Some(mode) = context.opt("mode") {
        let mode = js::trim(mode).to_lowercase();
        if mode != "trim" && mode != "delete" {
            return Err(usage("--mode must be trim or delete."));
        }
        opts.insert("mode".to_owned(), json!(mode));
    }
    let with = |dry: bool| {
        let mut call = opts.clone();
        call.insert("dryRun".to_owned(), json!(dry));
        Value::Object(call)
    };
    let dry_run = context.flag("dry-run");
    // Preview first so the confirmation names the exact counts, bytes saved and archive path.
    let preview = context.call("workspace.prune", [with(true)])?;
    if dry_run {
        context.print_with(&preview, workspace_prune_text);
        return Ok(Exit::OK);
    }
    if !yes(get(&preview, "affectedCount")) {
        let mut quiet = preview.as_object().cloned().unwrap_or_default();
        quiet.insert("dryRun".to_owned(), json!(false));
        quiet.insert("archivePath".to_owned(), Value::Null);
        context.print_with(&Value::Object(quiet), workspace_prune_text);
        return Ok(Exit::OK);
    }
    let affected = get(&preview, "affectedCount");
    let verb = if get(&preview, "mode") == Some(&json!("delete")) { "Delete" } else { "Trim" };
    let archive = if yes(get(&preview, "archivePath")) { format!(" Archive: {}", safe(get(&preview, "archivePath"))) } else { String::new() };
    let question = format!("{verb} {} run{} to save ~{}?{archive}", grouped(affected), plural(affected), format_bytes(get(&preview, "savedBytes")));
    if !confirm(context, &question)? {
        return Ok(Exit::FAILED);
    }
    let result = context.call("workspace.prune", [with(false)])?;
    context.print_with(&result, workspace_prune_text);
    Ok(Exit::OK)
}

fn browser_clear_profile(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("This command takes no arguments."));
    }
    if !confirm(context, "Clear built-in browser data (cookies, logins, and site storage)?")? {
        return Ok(Exit::FAILED);
    }
    let done = context.call("browser.clearProfile", [])?;
    context.print(&done, "Built-in browser data cleared.");
    Ok(Exit::OK)
}

// ── Orchestration rules ─────────────────────────────────────────────────────────────────────────

const ORCHESTRATION_ROLES: [&str; 8] = ["subagent", "teammate", "task", "pipeline", "draft", "review", "revise", "escalate"];

fn rule_what(rule: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    parts.extend(truthy_text(get(rule, "role")));
    if yes(get(rule, "workType")) {
        parts.push(format!("stage {}", show(get(rule, "workType"))));
    }
    if yes(get(rule, "botId")) {
        parts.push(format!("bot {}", show(get(rule, "botId"))));
    }
    parts.extend(truthy_text(get(rule, "provider")));
    match get(rule, "model") {
        None | Some(Value::Null) => {
            if yes(get(rule, "family")) {
                parts.push(format!("{}*", show(get(rule, "family"))));
            }
        }
        model => parts.extend(truthy_text(model)),
    }
    let text = parts.iter().map(|part| crate::text::shown_text(part)).collect::<Vec<_>>().join(" ");
    if text.is_empty() { "all delegated work".to_owned() } else { text }
}

fn rule_prefers(rule: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if yes(get(rule, "preferredModel")) {
        parts.push(format!("use {}", show(get(rule, "preferredModel"))));
    }
    if yes(get(rule, "defaultEffort")) {
        parts.push(format!("{} by default", show(get(rule, "defaultEffort"))));
    }
    if jsv::filled(get(rule, "allowedEfforts")) {
        parts.push(format!("allows {}", jsv::join(items(get(rule, "allowedEfforts")), ",")));
    }
    parts.iter().map(|part| crate::text::shown_text(part)).collect::<Vec<_>>().join("; ")
}

fn orchestration_list(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("This command takes no words."));
    }
    let list = context.call("orchestration.list", [])?;
    let rules = items(Some(&list));
    let text = if rules.is_empty() {
        "No orchestration rules. Delegated work follows the usual model defaults.".to_owned()
    } else {
        let rows: Vec<Vec<String>> = rules
            .iter()
            .map(|rule| {
                let by = get(rule, "by");
                vec![
                    jsv::cell(get(rule, "id")),
                    rule_what(rule),
                    rule_prefers(rule),
                    (if get(rule, "enabled") == Some(&json!(false)) { "no" } else { "yes" }).to_owned(),
                    if field(by, "kind") == Some(&json!("bot")) {
                        safe(Some(jsv::or(field(by, "name"), field(by, "id").unwrap_or(&Value::Null))))
                    } else {
                        "you".to_owned()
                    },
                ]
            })
            .collect();
        table(&["ID", "COVERS", "PREFERS", "ON", "SAVED BY"], &rows)
    };
    context.print(&list, text);
    Ok(Exit::OK)
}

fn orchestration_preview(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("This command takes no words."));
    }
    if let Some(role) = context.opt("role")
        && !ORCHESTRATION_ROLES.contains(&role)
    {
        return Err(usage(format!("--role is {}.", ORCHESTRATION_ROLES.join(", "))));
    }
    let mut input = Map::new();
    for (key, option) in [("botId", "bot"), ("role", "role"), ("workType", "stage"), ("provider", "provider"), ("model", "model"), ("effort", "effort")] {
        if let Some(value) = context.opt(option) {
            input.insert(key.to_owned(), json!(value));
        }
    }
    let preview = context.call("orchestration.preview", [Value::Object(input)])?;
    let text = if context.json {
        String::new()
    } else if length(get(&preview, "matched")) == 0 {
        "No rule applies: it follows the usual model defaults.".to_owned()
    } else {
        let named: Vec<String> = [get(&preview, "provider"), get(&preview, "model")].into_iter().filter_map(truthy_text).collect();
        let named = if named.is_empty() { "the usual model".to_owned() } else { named.join("/") };
        let matched: Vec<String> = items(get(&preview, "matched")).iter().map(|rule| safe(Some(rule))).collect();
        format!(
            "Runs on {}{} · rules {}{}.",
            crate::text::shown_text(&named),
            if yes(get(&preview, "effort")) { format!(" · {}", safe(get(&preview, "effort"))) } else { String::new() },
            matched.join(", "),
            if yes(get(&preview, "fallback")) { format!(" · {}", safe(get(&preview, "fallback"))) } else { String::new() }
        )
    };
    context.print(&preview, text);
    Ok(Exit::OK)
}
