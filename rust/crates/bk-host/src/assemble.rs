//! The workspace, put together from its features.
//!
//! Each feature is a crate that knows its neighbours only by small traits. Here is where they meet:
//! what one asks for is given by another, or by an adapter of `bk-integration`. The order matters in
//! one way only: a part that is handed to another one has to be made first.
//!
//! Follows the wiring of desktop/desktop/runtime.mjs.

use std::{
    path::Path,
    sync::{Arc, OnceLock, Weak},
};

use bk_base::{Error, Json, Result, Value};
use bk_cards::Cards;
use bk_care::{schedule::Power, updates::Updater};
use bk_core::{Feature, Host, Opening, Registry, Workspace};
use bk_credentials::{
    credentials::Credentials,
    grants::{CredentialGrants, GrantsOptions},
    keystore::KeyStore,
    recipients::RecipientGrants,
    vault::Vault,
};
use bk_engine::TurnEngine;
use bk_integration::{
    artifacts::ProjectArtifacts,
    board::{self, Bindings, Delivery, Installed},
    decisions::ModelDecisions,
    model_http::ModelHttp,
    prefs::PrefsNeighbours,
    providers::{Keyed, Routing},
    routines::RoutineOutside,
};
use bk_mcp::feature::McpFeature;
use bk_memory::Remembers;
use bk_plans::Plans;
use bk_plugins::feature::PluginFeature;
use bk_prefs::feature::{PrefsFeature, Setup};
use bk_projects::{browse::Folders, others::Others, prs::PullRequests};
use bk_router::host::{HubDrafts, RouterHost};
use bk_routines::install::Parts as RoutineParts;
use bk_secure::{Secure, scrub::Scrubbing, seams::Accounts, tools::Seams};
use bk_tasks::links::Links;
use bk_teamwork::port::Ports;
use bk_workflows::Workflows;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{
    harness_link::HarnessLink,
    link::{self, Linked},
    windows::{OwnComputer, OwnPages, ToWindows},
};

/// What a workspace is made of, beside its data.
pub struct Setting {
    pub host: Arc<dyn Host>,
    pub version: String,
    /// Wraps the keys that are kept on disk. Without it they are in files beside what they open.
    pub keys: Option<Arc<dyn KeyStore>>,
    /// A data folder that was named by hand, for a trial: nothing of it meets anybody else unless it
    /// is asked to.
    pub trial: bool,
    pub link: LinkSetting,
    pub app: AppParts,
    pub closing: CancellationToken,
}

/// What an app around the host gives beside its window.
#[derive(Clone, Default)]
pub struct AppParts {
    /// Replaces the app by a newer release.
    pub updater: Option<Arc<dyn Updater>>,
    /// Says when the computer woke.
    pub power: Option<Arc<dyn Power>>,
    /// What this host's own settings file says of telemetry.
    pub telemetry_config: Option<Arc<dyn Fn() -> Option<bool> + Send + Sync>>,
}

/// How phones reach a workspace.
#[derive(Clone, Debug, Default)]
pub struct LinkSetting {
    /// The port to listen on in place of the saved one.
    pub port: Option<u16>,
    /// The one address to listen on. Every one that the computer has when there is none.
    pub bind: Option<String>,
    /// The relay is this server's own, and the only way to it.
    pub own_relay: bool,
    /// The relay to use in place of the saved one. It is used in a trial too, which uses none
    /// otherwise.
    pub relay: Option<String>,
    /// More names or addresses to offer phones.
    pub addresses: Vec<String>,
    /// Whether the computer is announced on the local network. A trial isn't unless it asks to be.
    pub announce: Option<bool>,
}

/// The features, for the parts of the host that use them directly.
pub struct Assembly {
    pub ws: Arc<Workspace>,
    pub engine: Arc<TurnEngine>,
    pub harness: Arc<HarnessLink>,
    pub plans: Arc<Plans>,
    pub secure: Arc<Secure>,
    pub scrubbing: Arc<Scrubbing>,
    pub plugins: Arc<PluginFeature>,
    pub mcp: Arc<McpFeature>,
    pub memory: Arc<Remembers>,
    pub cards: Arc<Cards>,
    pub images: Arc<bk_images::feature::Images>,
    pub payments: Arc<bk_payments::feature::PaymentsFeature>,
    pub recipes: Arc<bk_recipes::feature::Recipes>,
    pub widgets: Arc<bk_recipes::widget::home::HomeWidgets>,
    pub wiki: Arc<bk_wiki::Feature>,
    pub inbox: Arc<bk_inbox::install::Hub>,
    pub voices: Arc<bk_voice::feature::Voices>,
    pub mac: Arc<bk_mac::feature::Mac>,
    pub connects: Arc<bk_connects::feature::ConnectsFeature>,
    pub spaces: Arc<bk_spaces::Spaces>,
    pub learning: Arc<bk_learning::feature::Learns>,
    pub proactive: Arc<bk_proactive::Proactively>,
    pub channels: Arc<bk_channels::ChannelManager>,
    pub upkeep: Arc<bk_upkeep::feature::Upkeeps>,
    pub board: Installed,
    pub router: Arc<RouterHost>,
    pub routines: Arc<RoutineParts>,
    pub workflows: Arc<Workflows>,
    pub prefs: Arc<PrefsFeature>,
    pub linked: Arc<Linked>,
    pub windows: Arc<ToWindows>,
    pub github: Arc<bk_github::feature::GithubFeature>,
    pub browser: Arc<bk_browser::feature::Browser>,
    pub computer: Arc<bk_computer::feature::ComputerFeature>,
    pub node: Arc<bk_node::host::NodeHost>,
    pub bundles: Arc<bk_bundles::Bundles>,
    pub care: Arc<bk_care::feature::CareFeature>,
}

/// The accounts of the MCP servers, as the vault's page and a credential's removal touch them.
struct ServerAccounts(Weak<Workspace>);

impl Accounts for ServerAccounts {
    fn changed(&self) {
        if let Some(ws) = self.0.upgrade() {
            ws.mark("vault");
        }
    }
}

/// Opens the data folder and puts every feature in. Nothing runs yet: see [`Assembly::start`].
pub fn assemble(dir: &Path, setting: Setting) -> Result<Assembly> {
    let Setting { host, version, keys, trial, link, app, closing } = setting;
    // ── secrets come first: the store hides them from what it keeps ──
    let vault = Arc::new(Mutex::new(Vault::new(dir, keys.clone())?));
    let harness = Arc::new(HarnessLink::default());
    let scrubbing = Scrubbing::new(vault.clone(), {
        let harness = harness.clone();
        Box::new(move || harness.run_secrets())
    });
    let ws = Workspace::open(Opening { dir: dir.into(), version: version.clone(), host, scrub: Some(scrubbing.store_scrub()), closing })?;
    bk_prefs::boot::prepare_history(ws.store())?;
    let mut registry = Registry::default();
    let marks = |name: &'static str| {
        let ws = Arc::downgrade(&ws);
        move || {
            if let Some(ws) = ws.upgrade() {
                ws.mark(name);
            }
        }
    };
    let grants = CredentialGrants::new(GrantsOptions { dir: Some(dir.into()), on_change: Box::new(marks("credentials")), ..GrantsOptions::default() });
    let recipients = Arc::new(std::sync::Mutex::new(RecipientGrants::new(Some(dir), None, Some(Box::new(marks("credentials"))))));
    let settings = Arc::downgrade(&ws);
    let tools = bk_tools::install(&ws, &mut registry);
    let mac_policy = bk_integration::mac::MacPolicy::new(tools.tools.clone());
    let mac_reads = bk_integration::mac::MacReads::new(&ws);
    // The saved credentials are kept beside the Link, which is made later.
    let credentials: Arc<OnceLock<Arc<Credentials>>> = Arc::default();
    let saved = credentials.clone();
    let handles = Arc::new(bk_integration::payments::Handles::default());
    // What the secure inputs fill: a browser tab, an app's password field, or the page a chat shows.
    let reach = bk_integration::secure_reach::Reach::new(&ws);
    let secure = bk_secure::install(
        &ws,
        &mut registry,
        bk_secure::Options {
            vault,
            credentials: Arc::new(move || saved.get().cloned()),
            grants: Arc::new(std::sync::Mutex::new(grants)),
            recipient_grants: recipients.clone(),
            scrubbing: scrubbing.clone(),
            seams: Seams {
                scope: Some(mac_policy.clone()),
                mac: Some(mac_reads.clone()),
                payments: Some(handles.clone()),
                browser: Some(reach.clone()),
                computer: Some(reach.clone()),
                native: Some(reach.clone()),
                page: Some(reach.clone()),
                ..Seams::default()
            },
            accounts: Some(Arc::new(ServerAccounts(Arc::downgrade(&ws)))),
            settings: Box::new(move || settings.upgrade().map(|ws| ws.read().settings().clone()).unwrap_or_default()),
            allow_local_http: false,
            trusted_exec_dirs: None,
            page_unavailable: ws.host.headless().then(|| {
                "Browser form filling needs a connected Botkins browser extension tab, the desktop viewer, or the built-in Chromium browser (`botkins preferences set nativeBrowser on`).".to_owned()
            }),
            otp_issuers: None,
            inputs: None,
        },
    );

    // ── the turns ──
    let compute = bk_compute::feature::install(&ws, &mut registry, Default::default())?;
    // A script command of a chat runs under a lease of that compute.
    ws.services.put::<dyn bk_plugins::feature::services::ScriptRunner>(Arc::new(bk_integration::scripts::Scripts::new(compute.leases().clone())));
    let engine = bk_engine::install(&ws, &mut registry, harness.clone());
    bk_integration::reactions::install(&mut registry, &engine);
    let slot: Arc<OnceLock<Weak<TurnEngine>>> = Arc::default();
    let _ = slot.set(Arc::downgrade(&engine));

    // ── what a turn has ──
    let plugins = bk_plugins::feature::install(&ws, &mut registry)?;
    // The command line asks for a yes before it sends a script command, and keeps an ACP store's key.
    ws.services.put::<dyn bk_core::Scripts>(plugins.clone());
    ws.services.put::<dyn bk_core::Vault>(secure.vault.clone());
    let mcp_hooks = Arc::new(bk_integration::mcp::McpHooks::default());
    let release_sessions: Arc<dyn Fn() + Send + Sync> = {
        let (owner, turns) = (Arc::downgrade(&ws), Arc::downgrade(&engine));
        Arc::new(move || {
            if let (Some(ws), Some(engine)) = (owner.upgrade(), turns.upgrade()) {
                engine.release_servers(&ws);
            }
        })
    };
    // A server saved, switched or removed changes what the next menu of a bot lists.
    let new_menus: Arc<dyn Fn() + Send + Sync> = {
        let turns = Arc::downgrade(&engine);
        Arc::new(move || {
            if let Some(engine) = turns.upgrade() {
                engine.clear_menus();
            }
        })
    };
    // What a source may do in the background, and which records it reads, is told to a session when it starts.
    tools.release_with(release_sessions.clone());
    let mcp = bk_mcp::feature::install_with(
        &ws,
        &mut registry,
        bk_mcp::feature::Options {
            hooks: mcp_hooks.clone(),
            changed: new_menus,
            release_sessions: release_sessions.clone(),
            credentials: Some(secure.vault.clone()),
            unseal: keys
                .clone()
                .map(|keys| Arc::new(move |sealed: &str| keys.unwrap(sealed).map(|text| text.expose().to_owned())) as bk_mcp::integrations::Unseal),
            ..Default::default()
        },
    );
    // What a server may do in a turn comes from the tool policy, the plugins and their sign-ins.
    mcp_hooks.connect_policy(&tools.tools, &plugins, mcp.integrations.oauth.clone());
    let skills = bk_integration::skills::install(&ws, &mut registry, &engine, mcp.integrations.clone());
    let plugin_extras = bk_integration::plugin_extras::install(
        &ws,
        &engine,
        Folders::for_run(trial, dir, bk_rt::env::home_dir().unwrap_or_default(), bk_credentials::tools::this_platform()),
        &skills,
        &mcp,
        &secure.saved,
    );
    let inner = Arc::downgrade(&engine);
    bk_integration::tools::install(&ws, &mut registry, recipients.clone(), secure.inputs.clone(), move |ws, turn, event| {
        if let Some(engine) = inner.upgrade() {
            engine.inner_event(ws, turn, event);
        }
    });
    let views = bk_mcpapps::install(
        &ws,
        &mut registry,
        mcp.hub.clone(),
        bk_mcpapps::Options {
            recipients: Some(recipients.clone()),
            scopes: Arc::new(bk_integration::view_scopes::ComposioScopes::new(&tools.tools)),
            ..Default::default()
        },
    );
    mcp_hooks.connect(&views);
    let effects = bk_integration::memory::MemoryEvents::new(&ws, &engine);
    let reviewed = Arc::new(bk_integration::market::Reviewed::default());
    let memory = bk_memory::install_with(&ws, &mut registry, bk_memory::Links { neighbours: effects.clone(), market: reviewed.clone() });
    let workflows = bk_workflows::install(&ws, &mut registry);
    let recipes = bk_recipes::feature::install(&ws, &mut registry, bk_integration::recipes::Buttons::new(&workflows))?;
    let mut plan_config = bk_plans::Config { trial, ..bk_plans::Config::new(dir.into(), ws.version()) };
    plan_config.more = bk_acp::providers(bk_acp::ProviderOptions {
        data_dir: plan_config.data_dir.clone(),
        version: plan_config.version.clone(),
        machine: plan_config.machine.clone(),
    });
    let plans = bk_plans::install_with(&ws, &mut registry, plan_config)?;
    let letters = Arc::new(bk_integration::card_actions::GoalLetters::default());
    let attachments = Arc::new(bk_integration::card_actions::ProjectFiles::default());
    let cards = bk_cards::install_with(
        &ws,
        &mut registry,
        bk_cards::seams::Seams {
            recipes: Some(recipes.clone()),
            payments: Some(handles.clone()),
            checkout: Some(handles.clone()),
            workflows: Some(Arc::new(bk_integration::card_actions::WorkflowActions(Arc::downgrade(&workflows)))),
            plans: Some(Arc::new(bk_integration::card_actions::Plans(Arc::downgrade(&engine)))),
            board: Some(letters.clone()),
            session_folders: plans.providers().require("copilot").ok().map(|_| Arc::new(bk_integration::card_actions::SessionFiles) as _),
            project_files: Some(attachments.clone()),
        },
    )?;
    recipes.attach(cards.a2ui.clone());
    let widgets = bk_recipes::widget::home::install(&ws, &mut registry, Arc::new(bk_integration::recipes::WidgetTools));
    let wiki = bk_wiki::install(&ws, &mut registry);
    let images = bk_images::feature::install_with(&ws, &mut registry, bk_integration::pictures::setup(&ws, &plans, &cards)?);
    let router = bk_router::install::install(&ws, &mut registry, Arc::new(bk_router::fetch::HttpDecisionFetch::new()?));

    // ── projects, the Task Board and teamwork ──
    workflows.set_models(Arc::new(bk_integration::workflows::WorkflowModels::new(&ws, &plans)));
    let saved = credentials.clone();
    workflows.set_secrets(Arc::new(bk_integration::workflows::WorkflowSecrets::new(&ws, &secure.scrubbing, &secure.inputs, &secure.saved, move || {
        saved.get().cloned()
    })));
    let keyed = Keyed::new(&ws, &plans);
    let models = Arc::new(Routing::new(keyed.clone(), &engine));
    plans.set_uses(models.clone());
    // A turn, a menu or a backup on a provider the person switched off is refused.
    ws.services.put::<dyn bk_engine::Switches>(Arc::new(keyed.clone()));
    ws.services.put::<dyn bk_router::pick::Seams>(models);
    ws.put_isolation(Arc::new(keyed.isolation("docker")?));
    let routing = Arc::downgrade(&router);
    let http = ModelHttp::new().map_err(|error| Error::system(error.to_string()))?;
    bk_integration::prices::install(&ws, http.clone());
    let decisions = ModelDecisions::new(Arc::downgrade(&ws), http, keyed.decisions())
        .with_router_model(move |state, choice| routing.upgrade()?.resolve_choice(state, choice, None, None));
    let decisions = Arc::new(decisions);
    // A workflow's agent step with a gate asks the decision model whether it has to run.
    workflows.set_decisions(decisions.clone());
    let mut others = Others {
        artifacts: Arc::new(ProjectArtifacts::new(cards.artifacts.clone(), Arc::downgrade(&ws))),
        wiki: wiki.project_pages(),
        decisions,
        // A job's setup commands run under the computer's watch.
        supervisor: bk_integration::setup_runs::SetupRuns::new(compute.leases().clone()),
        conversations: bk_integration::channel_chats::ChannelChats::new(&engine),
        ..Others::default()
    };
    let (inbox_options, task_link) = bk_integration::inbox::options(&engine);
    let inbox = bk_inbox::install::Hub::install(&ws, &mut registry, inbox_options);
    wiki.set_reads_allowed(Arc::new(bk_integration::wiki::InboxReads(inbox.external_work())));
    // Access that is taken from a bot ends at once what outside agents could reach through it.
    let (rechecked, delivery) = (Arc::downgrade(&ws), Arc::downgrade(&inbox.delivery));
    others.recheck_access = Arc::new(move || {
        if let (Some(ws), Some(delivery)) = (rechecked.upgrade(), delivery.upgrade()) {
            bk_core::Feature::access_changed(&*delivery, &ws);
        }
    });
    // A plan's open draft becomes an earlier one, as where the engine leaves plan mode itself.
    others.leave_plan = Arc::new(bk_engine::leave_plan);
    let answered = Arc::downgrade(&engine);
    let outgoing = bk_integration::peers::Outgoing::new();
    // With a computer-use model set, work on another of the owner's computers goes through it (joined below).
    let node_tasks: Arc<bk_integration::node_tasks::NodeTasks> = Arc::default();
    let ports = Ports {
        computer: node_tasks.clone(),
        outside: inbox.outside(),
        peers: outgoing.clone(),
        // The calls MCP servers took on and finish later: their rows, and telling the bot how they ended.
        board: Arc::new(board::McpTaskRows(mcp.tasks.clone())),
        engine: engine.clone(),
        router: router.clone(),
        rules: router.clone(),
        // The plugins' profiles and hooks, and what the tool policy turns off, for helpers and teammates.
        hooks: plugins.clone(),
        delivery: Arc::new(Delivery(move |call: &str, then| {
            if let Some(engine) = answered.upgrade() {
                engine.after_response(call, then);
            }
        })),
        scrub: {
            let scrubbing = scrubbing.clone();
            Arc::new(move |text| scrubbing.scrub_output(text))
        },
        // A helper that could not do its work tells the bot what the computer said: no secrets, and none of its folders.
        explain: {
            let scrubbing = scrubbing.clone();
            let folders: Vec<String> =
                [Some(dir.to_path_buf()), bk_rt::env::home_dir()].into_iter().flatten().map(|folder| folder.to_string_lossy().into_owned()).collect();
            Arc::new(move |text| {
                let said = serde_json::Value::String(scrubbing.scrub_output(text));
                bk_prefs::bot_export::scrub_value(&said, &folders, &mut Vec::new(), "").as_str().unwrap_or_default().to_owned()
            })
        },
        ..Ports::default()
    };
    let approving = Arc::downgrade(&workflows);
    let board = board::install(
        &ws,
        &mut registry,
        Bindings {
            others,
            // A task whose text runs a script command is saved only with the person's yes, and runs it as typed.
            links: Links { external: inbox.external_work(), scripts: bk_integration::task_scripts::TaskScripts::new(&skills), ..Links::default() },
            ports,
            folders: Folders::for_run(trial, dir, bk_rt::env::home_dir().unwrap_or_default(), bk_credentials::tools::this_platform()),
            pull_requests: PullRequests::new(None, None),
            approve: Arc::new(move |run, node, decision, note, by| match approving.upgrade() {
                Some(workflows) => workflows.respond_approval(run, Some(node), decision, note, Some(by)),
                None => Err(Error::new("Botkins is closing")),
            }),
            router_ready: bk_router::pool::router_ready,
        },
    );
    task_link.set(Arc::downgrade(&board.tasks)).expect("a newly installed Inbox has no Task Board yet");
    // A workflow's task step works on the board: tasks, their pipelines and their notes.
    workflows.set_tasks(bk_integration::workflow_tasks::WorkflowTasks::new(&ws, &board.tasks, &board.projects));
    // A workflow's step for an outside agent goes through the Inbox.
    workflows.set_external(bk_integration::workflow_agents::WorkflowAgents::new(&inbox.delivery));
    router.put_drafts(Arc::new(HubDrafts(board.teamwork.clone())));
    bk_integration::wiki::connect(&wiki, &board.teamwork, &plans);

    let channels = bk_channels::install(
        &ws,
        &mut registry,
        bk_channels::Ports {
            remote: Some(outgoing.remote()),
            node: Some(outgoing.node(&ws)),
            workflows: Some(bk_integration::channels::ChannelTrigger::port(&workflows)),
            ..Default::default()
        },
    );
    let destinations = bk_integration::channels::WorkflowChannels::install(&workflows, &ws, &channels);

    let hooks = Arc::new(bk_integration::spaces::SpaceHooks::default());
    let spaces = bk_spaces::install_with(&ws, &mut registry, hooks.clone(), true);
    let _ = letters.0.set(Arc::downgrade(&spaces));
    let _ = attachments.0.set(Arc::downgrade(&board.projects));
    let boards = bk_integration::boards::Boards::new(&ws, &spaces);
    workflows.set_board(boards.clone());

    let ledger = bk_integration::learning::LearningUpkeep::new();
    let answers = bk_integration::proactive::Answers::new(&ws);
    let learning = bk_learning::feature::install_with(
        &ws,
        &mut registry,
        bk_learning::feature::Config {
            links: bk_learning::links::Links {
                board: boards.clone(),
                memory: effects.clone(),
                upkeep: ledger.clone(),
                skills: skills.clone(),
                replies: answers.clone(),
            },
            ..Default::default()
        },
    );
    // What plugins contribute to a turn depends on whether the bot learns.
    plugin_extras.learns(&learning.climber);
    let checks = bk_integration::proactive::RoutineChecks::new(&ws, boards, &learning);
    let reviewer = bk_integration::reviewer::Reviewer::new(&ws);
    let proactive =
        bk_proactive::install_with(&ws, &mut registry, bk_proactive::Links { around: checks.clone(), neighbours: effects.clone(), upkeep: reviewer.clone() });
    effects.connect(&memory, &proactive);
    bk_integration::sources::install(&ws, &proactive, &tools.tools, &scrubbing);

    let upkeep = bk_upkeep::adapters::install_all(
        &ws,
        &mut registry,
        bk_upkeep::adapters::Parts {
            learning: Some(learning.clone()),
            spaces: Some(spaces.clone()),
            proactive: Some(proactive.agent.clone()),
            neighbours: Some(effects.clone()),
            learned: Some(bk_integration::learning::learned_skills_changed(&skills, &engine)),
        },
        Default::default(),
    )?;
    hooks.connect(&proactive.agent, &upkeep.upkeep);
    ledger.connect(&upkeep.upkeep);
    reviewer.connect(&upkeep.upkeep);
    checks.connect_upkeep(&upkeep.upkeep);
    let feed = bk_integration::feed::install(&ws, &mut registry, &proactive, &spaces, checks.clone(), &upkeep.upkeep)?;

    let following = bk_following::install(
        &ws,
        &mut registry,
        bk_following::Options {
            enabled: None,
            upkeep: reviewer,
            exclusions: Some(Arc::new(bk_following::feature::ProactiveSilence { ws: Arc::downgrade(&ws), agent: proactive.agent.clone() })),
            keep: Default::default(),
        },
    );
    ws.services.put(following.clone());
    // The learner's examples take what became of the private matter of a delivery.
    checks.connect_following(&following);
    answers.connect(&following, &proactive.agent);
    let scripts = Arc::downgrade(&skills);
    let link_facts = bk_integration::routines::LinkFacts::default();
    let outside = RoutineOutside::new(Arc::downgrade(&engine), Arc::downgrade(&secure.hub))
        .with_work(&workflows, &inbox)
        .with_link_facts(link_facts.clone())
        .with_compute(compute.leases())
        .with_following(&following)
        .with_script_source(move |_, name| {
            scripts
                .upgrade()
                .and_then(|keeper| keeper.runnable_script(name))
                .and_then(|command| command.text("script").map(str::to_owned))
                .ok_or_else(|| Error::new("This command's script can't be reviewed on this host."))
        })
        .with_widgets(widgets.clone())
        .with_channels(destinations)
        .with_spaces(&spaces)
        .with_frames(Arc::new(bk_integration::frames::HostFrames::new(cards.frames.clone())))
        .with_checks(bk_integration::proactive::Checks::new(&ws, &proactive).with_feed(feed));
    let routines = bk_routines::install::install(&ws, &mut registry, Arc::new(outside));
    if following.enabled() {
        let clock = Arc::downgrade(&routines.routines);
        following.on_schedule(move || {
            if let Some(clock) = clock.upgrade() {
                clock.rearm();
            }
        });
    }
    widgets.attach(routines.routines.clone());
    checks.connect(&routines);

    let notes = bk_integration::voice_digest::LiveNotes::new(&ws);
    let chatgpt = bk_integration::speech_codex::ChatGptVoice::new(&ws, &plans);
    let mut speech = bk_integration::speech::config(&ws, keys.clone(), chatgpt.as_ref().map(|chatgpt| chatgpt.helper()))?;
    speech.notes = Some(notes.clone());
    // Computer use hears when the Gemini key changes.
    let gemini = bk_integration::computer_live::GeminiWatch::new(speech.adapter.clone());
    speech.adapter = gemini.clone();
    let voices = bk_voice::feature::install_with_home(&ws, &mut registry, speech, bk_integration::voice_digest::home(&ws, &upkeep.upkeep))?;
    notes.connect(&voices.context);
    if let Some(chatgpt) = &chatgpt {
        chatgpt.connect(&voices.desk);
    }
    bk_integration::voice_digest::register(&upkeep.upkeep, &voices.context)?;
    effects.connect_voice(&voices.context);

    // ── the paired devices ──
    let linked = link::install(
        link::Uses {
            ws: &ws,
            engine: &engine,
            secure: &secure,
            recipients: recipients.clone(),
            frames: cards.frames.clone(),
            proactive: &proactive.agent,
            routines: &routines.routines,
            workflows: &workflows,
            channels: &channels,
        },
        &mut registry,
        &credentials,
        link::Setup { version, keys, trial, link },
    )?;
    outgoing.connect(&linked.peers());
    // A phone names the computer it installs a recipe on.
    let named = Arc::downgrade(&linked.host);
    recipes.names_computer(move || named.upgrade().map(|link| link.store.read(|data| data.server_id.clone())).unwrap_or_default());

    // What the spaces reach into: a space's chats, tool scopes and learned skills, and the link for the owner's window.
    hooks.connect_work(&ws, &engine, &tools.tools, &learning.climber);
    hooks.connect_link(linked.window_spaces());

    // A routine notifies the devices the link knows.
    let phones = Arc::downgrade(&linked.host);
    let _ = link_facts.set(Box::new(move || phones.upgrade().map_or(bk_base::Value::Null, |link| link.notify_targets_context())));

    let github = bk_github::feature::install(&ws, &mut registry, &workflows);
    let (owner, reminders) = (Arc::downgrade(&ws), routines.reminders.clone());
    github.set_notice(Arc::new(move |key, title, body| {
        if let Some(ws) = owner.upgrade() {
            reminders.notice(&ws, key, title, body, bk_base::now_ms());
        }
    }));
    linked.join_github(&github);
    let browser =
        bk_browser::feature::install_for_wallet(&ws, &mut registry, bk_browser::feature::Links { directory: linked.browsers(), screen: linked.tab_screen() });
    linked.set_browser(&browser);
    reach.connect_browser(&browser);
    let (payments, wallet) = bk_integration::payments::install(&ws, &mut registry, &secure, &credentials, &handles, &browser)?;
    wallet.attach(&cards.a2ui);
    let mut computer_setup = bk_integration::computer::setup(&ws, &tools.tools, &browser, &payments, &linked.screen);
    computer_setup.neighbours.profiles = notes;
    // Computer use asks a plan's model through the chat process, and checks each step with the person's Decision model.
    let computer_models = bk_integration::computer_models::ComputerModels::new(&ws, &plans, &engine, harness.clone());
    let judge = ModelHttp::new().map_err(|error| Error::system(error.to_string()))?;
    computer_setup.neighbours.decisions = Arc::new(ModelDecisions::new(Arc::downgrade(&ws), judge, keyed.decisions()));
    computer_setup.neighbours.providers = computer_models.clone();
    computer_setup.neighbours.gateway = computer_models.clone();
    computer_setup.neighbours.usage = computer_models;
    // Computer use's live models: a socket to a provider, the ChatGPT subscription's channel, and Voice's Gemini Live.
    let live = bk_integration::computer_live::LiveConnections::new(chatgpt.as_ref().map(|chatgpt| chatgpt.sessions()), voices.voice.clone());
    computer_setup.neighbours.connect = live.clone();
    computer_setup.neighbours.chatgpt = live.clone();
    computer_setup.neighbours.voice = live;
    // A task on a paired computer is Teamwork's to allow and send; what paired computers do here is the node host's to end.
    let paired = bk_integration::computer_remote::PairedComputers::new(&ws, &board.teamwork);
    computer_setup.neighbours.remote = paired.clone();
    let computer = bk_computer::feature::install_with(&ws, &mut registry, computer_setup);
    node_tasks.connect(&computer, &board.teamwork);
    gemini.connect(&computer, &plans);
    linked.set_computer(&computer);
    reach.connect_computer(&computer);
    // People without Botkins who opened a link to one channel: a bot answers them with no session.
    let guests = bk_guests::install(
        &ws,
        &mut registry,
        bk_guests::Parts {
            artifacts: cards.artifacts.clone(),
            wiki: wiki.wiki().clone(),
            models: bk_integration::guests::GuestModels::new(&workflows, &computer),
        },
    );
    linked.set_guests(&ws, &guests);
    bk_integration::providers::set_model(&mut registry, &engine, keyed.clone(), Arc::downgrade(&computer));
    let (listing, computing) = (Arc::downgrade(&plans), Arc::downgrade(&computer));
    let owner = Arc::downgrade(&ws);
    harness.set_catalog(Arc::new(move |options: Value| {
        let (plans, computer, ws) = (listing.upgrade(), computing.upgrade(), owner.upgrade());
        Box::pin(async move {
            let (Some(plans), Some(ws)) = (plans, ws) else { return Err(bk_proto::RpcError::disconnected()) };
            let provider = options.at("provider").clone();
            let catalog = plans.models(options.yes("refresh"), Some(&provider)).await.map_err(|error| bk_proto::RpcError::new(error.message()))?;
            let catalog = match computer.filter(|_| options.yes("computerUse")) {
                Some(computer) => bk_computer::models::computer_catalog(computer.neighbours(), catalog).await,
                None => bk_router::install::with_router(&ws.read(), catalog),
            };
            Ok(Value::Array(catalog))
        })
    }));
    let simulators = bk_integration::simulators::install(&ws, &mut registry, cards.side_pane.clone(), linked.peers());
    // Conversions use the same Preferences feature as ordinary bot changes.
    let neighbours = PrefsNeighbours::new()
        .with_engine(&engine)
        .with_simulators(&simulators)
        .with_skills(&skills)
        .with_routines(&routines.routines)
        .with_providers(plans.providers())
        .with_harness(&(harness.clone() as Arc<dyn bk_engine::Harness>))
        // What a changed setting, bot or chat sets off in the other parts.
        .with_workspace(&ws)
        .with_decisions(keyed.clone())
        .with_computer(&computer)
        .with_browser(&browser)
        .with_proactive(&proactive)
        .with_learning(&learning)
        .with_tasks(&board.tasks)
        .with_teamwork(&board.teamwork)
        .with_inbox(&inbox.delivery)
        .with_mcp(&mcp)
        .with_voice(&voices.desk);
    // A host with no window and an X screen (Linux, with its private desktop or a given one) has the
    // built-in browser on, unless the person turned it off (desktop/runtime.mjs `hasLinuxX11Screen`).
    let screen = ws.host.display();
    let native_browser_default = ws.host.headless() && screen.yes("available") && screen.text("kind") == Some("x11");
    let prefs = bk_prefs::feature::install(
        &ws,
        &mut registry,
        Setup { neighbours: Arc::new(neighbours), native_browser_default, link_looks: bk_prefs::looks::link_looks(ws.dir()) },
    );
    let node_link = linked.node_link();
    let peers: Arc<dyn bk_teamwork::peers::Peers> = linked.peers();
    let moves = bk_integration::bundles::ConversionHooks::new(&secure.vault, &peers, &node_link, &voices.context);
    let conversions = bk_bundles::install(&ws, &mut registry, peers.clone(), moves, prefs.clone());
    let node = bk_node::host::NodeHost::install(
        &ws,
        &mut registry,
        peers,
        bk_node::ports::Adapters {
            link: Some(node_link),
            conversions: Some(conversions.clone()),
            simulators: Some(simulators.clone()),
            messages: Some(bk_node::messages::ImsgMessages::new(bk_channels::adapters::imessage::Options::system())),
            ..bk_integration::computer::connect(&ws, &browser, &computer)
        },
    );
    conversions.bind(&node);
    simulators.attach(&node);
    paired.connect(&node);
    linked.answer_peers(&node, &channels, &board.teamwork);
    let (local, visiting) = (Arc::downgrade(&computer), Arc::downgrade(&node));
    linked.on_takeover(move || {
        let (local, visiting) = (local.upgrade(), visiting.upgrade());
        Box::pin(async move {
            if let Some(node) = visiting {
                node.cancel_computer_jobs();
            }
            if let Some(computer) = local {
                let _ = computer.before_screen_input().await;
            }
        })
    });
    let care = bk_integration::care::install(
        &ws,
        &mut registry,
        trial,
        inbox.clone(),
        bk_integration::care::Ports {
            updater: app.updater,
            power: app.power,
            telemetry_config: app.telemetry_config,
            relay: Some(linked.signed()),
            notice: Some(bk_integration::care::reminder_notice(routines.reminders.clone())),
            automation: Some({
                let metrics = proactive.metrics.clone();
                Arc::new(move || metrics.snapshot(None))
            }),
            ..Default::default()
        },
    );
    linked.set_feedback(care.feedback.clone());
    // The owner's phones are told of a release newer than any found before.
    if let Some(updates) = &care.updates {
        let notices = Arc::downgrade(&linked.notices);
        // Nothing takes the listener off: it is heard for as long as the host runs.
        let _ = updates.on_available(move |version| {
            if let Some(notices) = notices.upgrade() {
                notices.update_available(&Value::from(version));
            }
        });
    }
    if let Some(faces) = &images.botkin {
        linked.set_faces(faces.clone());
    }
    linked.set_hearing(Arc::new(link::ByProviders(voices.clone())));
    bk_integration::wiki::connect_uploads(&wiki, &linked.extras.uploads);
    let devices = Arc::downgrade(&linked);
    let hub = Arc::downgrade(&mcp.hub);
    let mac = bk_mac::feature::install(
        &ws,
        &mut registry,
        bk_mac::feature::Options {
            link: Arc::new(move || devices.upgrade().map(|linked| linked.device_link())),
            around: Arc::new(move || mac_policy.clone()),
            released: Arc::new(move || {
                if let Some(hub) = hub.upgrade() {
                    hub.auth_changed(None);
                }
                release_sessions();
            }),
            ..bk_mac::feature::Options::new(&ws)
        },
    );
    mac_reads.connect(&mac.mac);
    if !ws.host.headless() {
        crate::local_device::install(&ws, &mut registry, &linked, &node, &mac.mac);
    }
    let places = routines.geofences.clone();
    let location = bk_integration::location::Location {
        engine: Arc::downgrade(&engine),
        phone: mac.phone.clone(),
        last_seen: Arc::new(move || places.lock().last_seen().unwrap_or_default()),
    };
    bk_integration::location::install(&mut registry, location);
    let sources = bk_integration::import_sources::ImportSources::new(&ws, &tools.tools, Some(&mac.mac), Some(&mcp));
    bk_memory_import::install(&ws, &mut registry, memory.clone(), upkeep.upkeep.clone(), bk_memory_import::Options { sources, ..Default::default() });
    bk_integration::computer::catalog(&tools.tools, &mac, &browser, &computer);
    let (owner, phones) = (Arc::downgrade(&ws), Arc::downgrade(&mac));
    linked.on_phones(move || {
        if let (Some(ws), Some(mac)) = (owner.upgrade(), phones.upgrade()) {
            mac.bump_phones(&ws);
        }
    });

    let artifacts = Arc::new(bk_integration::claude_artifacts::ClaudeLinks::new(cards.artifacts.clone()));
    artifacts.connect(&board.projects, &prefs);
    bk_integration::artifact_account::install(&ws, &mut registry, &plans, artifacts);
    let browsers = Arc::downgrade(browser.paired());
    let catalog = Arc::downgrade(&skills);
    let connects = bk_connects::feature::install(
        &ws,
        &mut registry,
        bk_connects::feature::Parts {
            integrations: mcp.integrations.clone(),
            plugins: plugins.clone(),
            extras: Arc::new(
                bk_integration::market::Market::new(&ws, &prefs)
                    .with_skills(Arc::new(move |bot, name| {
                        let keeper = catalog.upgrade().ok_or_else(|| Error::new("Botkins is closing"))?;
                        keeper.remove_bot_catalog_skill(bot, name)?;
                        keeper.rescan();
                        Ok(())
                    }))
                    .with_browser(Arc::new(move || browsers.upgrade().is_some_and(|paired| !paired.devices().is_empty()))),
            ),
            added: bk_integration::market::Market::added(&mcp.hub),
            installer: Some(bk_connects::mcp_catalog::download_himalaya()),
        },
    )?;
    reviewed.connect(&connects);
    // ── the app's windows ──
    let own = OwnComputer::new(&ws, &linked, &mac);
    let windows = bk_window::install(
        &ws,
        &mut registry,
        bk_window::Parts {
            around: own.clone(),
            pages: Arc::new(OwnPages { cards: cards.clone(), views: views.clone() }),
            engine: engine.clone(),
            fleet: linked.fleet.clone(),
            signal: linked.fleet_moved.clone(),
        },
    )?;
    let windows = Arc::new(ToWindows { windows, own });
    ws.set_registry(registry);
    Ok(Assembly {
        windows,
        ws,
        engine,
        harness,
        plans,
        secure,
        scrubbing,
        plugins,
        mcp,
        memory,
        cards,
        wiki,
        board,
        router,
        routines,
        workflows,
        prefs,
        spaces,
        learning,
        proactive,
        channels,
        upkeep,
        inbox,
        linked,
        github,
        mac,
        voices,
        connects,
        recipes,
        widgets,
        images,
        payments,
        browser,
        computer,
        node,
        bundles: conversions,
        care,
    })
}

impl Assembly {
    /// Brings old data to what this version keeps, starts the features, and goes on with what a
    /// restart cut off. The harness may come later: a turn waits for it.
    pub async fn start(&self) {
        // What background checks, requests from other computers and Claude runs left behind a crash or a kill.
        for (folder, prefix) in [("scratch/checks", ""), ("scratch/dispatch", "botkins-dispatch-"), ("harness/claude-tmp", "")] {
            bk_care::disk::sweep_old(&self.ws.dir().join(folder), bk_care::disk::LEFTOVER, prefix, std::time::SystemTime::now());
        }
        crate::windows::rest_history(&self.ws, &self.windows.windows, &self.linked);
        let features = self.ws.every_feature();
        // The settings come first: every other feature reads them as this version keeps them, and
        // whether a workspace is a new one can be told only before anything is written in it.
        let settings: Arc<dyn Feature> = self.prefs.clone();
        settings.migrate(&mut self.ws.write());
        // Each goes through what it keeps, which can be every chat or turn, so each has the state for itself.
        for feature in features.iter().filter(|feature| !Arc::ptr_eq(feature, &settings)) {
            feature.migrate(&mut self.ws.write());
        }
        // A bot that was on its way to another computer has left before anybody can write to it.
        self.bundles.settle().await;
        // The chats of the turns a restart cut off are theirs before a feature starts, and what a start finds waiting comes after.
        self.engine.take_up(&self.ws);
        for feature in &features {
            feature.start(&self.ws);
        }
        let resumed = self.engine.resume(&self.ws);
        if resumed > 0 {
            tracing::info!(resumed, "going on with the turns that were cut off");
        }
    }

    /// Ends everything in order, and saves what there is.
    pub async fn stop(&self) -> Result<()> {
        self.ws.closing().cancel();
        for feature in self.ws.every_feature().iter().rev() {
            feature.stop(&self.ws).await;
        }
        self.ws.store().stop().await
    }

    /// The computer woke. No timer ran while it slept, so whoever waits for a time of day looks at the
    /// clock again, and every way to this computer and from it is tried at once.
    pub fn woke(&self) {
        self.routines.scheduler.poke();
        self.board.tasks.wake();
        self.upkeep.upkeep.poke();
        self.linked.woke();
    }

    /// What the features' settings say of replies at once.
    pub fn configure(&self) {
        let limits = bk_core::work::reply_limits(self.ws.read().settings(), bk_core::work::replies_env().as_deref());
        self.ws.work.configure(limits.whole("repliesMax").and_then(|most| usize::try_from(most).ok()).unwrap_or(0));
    }
}
