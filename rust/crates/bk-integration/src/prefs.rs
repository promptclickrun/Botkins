//! What the settings and the bots reach in the rest of the host (`bk_prefs::neighbours::Neighbours`),
//! answered by the services that are live in the workspace.
//!
//! Follows `workspace.mjs` (`installBot`, `isCompacting`, `copyBotToolPolicies`, `configureReplies`),
//! `agents.mjs` (`importable`, `deleteSessions`, `duplicateBot`) and `runtime.mjs`. A part that is not given, or that
//! is gone by the time it is asked, answers as a host without it, which is what
//! [`bk_prefs::neighbours::Alone`] does: nothing else is affected.
//!
//! Handles to the parts are weak, so that this adapter never keeps a part alive and no part keeps
//! this one alive. Nothing here holds the state across a call into another part or an `await`.
//!
//! A bot's skills are the [`SkillKeeper`]'s: [`PrefsNeighbours::with_skills`] hands it over, and the
//! methods that write a bot's skills, remove them, or ask whether it has marketplace skills call the
//! keeper of the same name. The keeper takes the state itself where it needs it
//! (`initialize_bots`), so those are called with the state free, which `bk_prefs::bots` does;
//! `copy_catalog_skills` is called by `duplicate_bot` while it holds a read of the state, so it
//! touches only folders, and the keeper looks at the disk again on a thread of its own.
//!
//! What a change of a setting, a bot or a chat sets off in another part (computer use, Proactive, tool loading, what is
//! shared, the built-in browser, the Inbox, frames, exports …) is told to the part that was given for it. Those are
//! called with the state free and take it themselves, but `check_decision_model`, which reads only the settings it gets.
//!
//! Every other method keeps the trait's answer.

use std::sync::{Arc, Weak};

use bk_base::{Error, Json, Result, Value, json, now_ms};
use bk_cards::artifacts::{Artifacts, Ctx, Record};
use bk_core::{BoxFuture, Engine, Feature, Workspace};
use bk_engine::Harness;
use bk_plans::registry::Providers;
use bk_prefs::{
    extra_fields::DEFAULT_HARNESS,
    neighbours::{Later, Neighbours, Session},
};
use bk_proto::session::call;
use bk_routines::routines::{Opts, Routines};
use bk_skills::SkillKeeper;
use bk_state::{Bot, Chat, State};
use bk_tools::ToolsFeature;
use tokio_util::sync::CancellationToken;

/// The neighbours of the settings and the bots that this host has. Each is optional.
#[derive(Default)]
pub struct PrefsNeighbours {
    engine: Weak<bk_engine::TurnEngine>,
    simulators: Weak<crate::simulators::Devices>,
    routines: Option<Weak<Routines>>,
    providers: Option<Weak<Providers>>,
    harness: Option<Weak<dyn Harness>>,
    skills: Option<Weak<SkillKeeper>>,
    ws: Weak<Workspace>,
    around: Around,
    decisions: Option<crate::providers::Keyed>,
}

/// The parts that a change of a setting, a bot or a chat is told to.
#[derive(Default)]
struct Around {
    computer: Weak<bk_computer::feature::ComputerFeature>,
    browser: Weak<bk_browser::feature::Browser>,
    proactive: Weak<bk_proactive::Proactively>,
    learning: Weak<bk_learning::feature::Learns>,
    tasks: Weak<bk_tasks::Tasks>,
    teamwork: Weak<bk_teamwork::Hub>,
    inbox: Weak<bk_inbox::delivery::Delivery>,
    mcp: Weak<bk_mcp::feature::McpFeature>,
    voice: Weak<bk_voice::desk::Desk>,
}

impl PrefsNeighbours {
    /// Nothing wired in yet: it answers as [`bk_prefs::neighbours::Alone`], except for what the
    /// workspace itself gives (the engine's compactions, the tool policy, the limit on replies).
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_engine(mut self, engine: &Arc<bk_engine::TurnEngine>) -> Self {
        self.engine = Arc::downgrade(engine);
        self
    }

    pub fn with_simulators(mut self, devices: &Arc<crate::simulators::Devices>) -> Self {
        self.simulators = Arc::downgrade(devices);
        self
    }

    /// The routines that make the chat of a bundle's routine.
    pub fn with_routines(mut self, routines: &Arc<Routines>) -> Self {
        self.routines = Some(Arc::downgrade(routines));
        self
    }

    /// The providers, whose default keeps the sessions of a chat that names none.
    pub fn with_providers(mut self, providers: &Arc<Providers>) -> Self {
        self.providers = Some(Arc::downgrade(providers));
        self
    }

    /// The harness that sessions are forgotten at.
    pub fn with_harness(mut self, harness: &Arc<dyn Harness>) -> Self {
        self.harness = Some(Arc::downgrade(harness));
        self
    }

    /// The keeper of the skills, which must be the one of the workspace that is asked about: it writes, removes and
    /// copies the skills of bots, and gives new bots their switches. Without it, or once it is gone, bots have no skills
    /// of their own to write or remove, and a bot's marketplace skills are none.
    pub fn with_skills(mut self, skills: &Arc<SkillKeeper>) -> Self {
        self.skills = Some(Arc::downgrade(skills));
        self
    }

    /// The workspace, for what is asked without naming it.
    pub fn with_workspace(mut self, ws: &Arc<Workspace>) -> Self {
        self.ws = Arc::downgrade(ws);
        self
    }

    /// The providers whose keys a Decision model is reached with.
    pub fn with_decisions(mut self, keyed: crate::providers::Keyed) -> Self {
        self.decisions = Some(keyed);
        self
    }

    pub fn with_computer(mut self, computer: &Arc<bk_computer::feature::ComputerFeature>) -> Self {
        self.around.computer = Arc::downgrade(computer);
        self
    }

    pub fn with_browser(mut self, browser: &Arc<bk_browser::feature::Browser>) -> Self {
        self.around.browser = Arc::downgrade(browser);
        self
    }

    pub fn with_proactive(mut self, proactive: &Arc<bk_proactive::Proactively>) -> Self {
        self.around.proactive = Arc::downgrade(proactive);
        self
    }

    pub fn with_learning(mut self, learning: &Arc<bk_learning::feature::Learns>) -> Self {
        self.around.learning = Arc::downgrade(learning);
        self
    }

    pub fn with_tasks(mut self, tasks: &Arc<bk_tasks::Tasks>) -> Self {
        self.around.tasks = Arc::downgrade(tasks);
        self
    }

    pub fn with_teamwork(mut self, hub: &Arc<bk_teamwork::Hub>) -> Self {
        self.around.teamwork = Arc::downgrade(hub);
        self
    }

    pub fn with_inbox(mut self, delivery: &Arc<bk_inbox::delivery::Delivery>) -> Self {
        self.around.inbox = Arc::downgrade(delivery);
        self
    }

    pub fn with_voice(mut self, desk: &Arc<bk_voice::desk::Desk>) -> Self {
        self.around.voice = Arc::downgrade(desk);
        self
    }

    pub fn with_mcp(mut self, mcp: &Arc<bk_mcp::feature::McpFeature>) -> Self {
        self.around.mcp = Arc::downgrade(mcp);
        self
    }

    /// Brings every Proactive routine in step with the settings and the bots (`proactive.sync`).
    fn sync_proactive(&self, ws: &Workspace) {
        if let Some(proactive) = self.around.proactive.upgrade() {
            proactive.agent.sync(ws, &mut ws.write(), now_ms());
        }
    }

    fn keeper(&self) -> Option<Arc<SkillKeeper>> {
        self.skills.as_ref().and_then(Weak::upgrade)
    }
}

/// Copies a bot's marketplace skills to its copy, which is not to have any yet: a folder that is there is not merged
/// into, a source that is a link is not followed, and a copy that fails halfway is taken away. Says whether the copy has
/// them now. Reads no state.
fn copy_catalog(keeper: &SkillKeeper, from: &Bot, to: &Bot) -> Result<bool> {
    if from.id == to.id {
        return Ok(false);
    }
    let source = keeper.bot_catalog_directory(&from.id)?;
    if !std::fs::symlink_metadata(&source).is_ok_and(|info| info.is_dir()) || keeper.has_catalog_skills(to) {
        return Ok(false);
    }
    if let Err(failed) = keeper.copy_catalog_skills(from, to) {
        let _ = keeper.remove_bot_catalog_skills(to);
        return Err(failed);
    }
    Ok(keeper.has_catalog_skills(to))
}

/// Makes the limit on replies at once what the settings say (`configureReplies`). `env` is the
/// environment's own limit, which the saved setting overrules.
pub fn configure_replies(ws: &Workspace, env: Option<&str>) {
    let limits = bk_core::work::reply_limits(ws.read().settings(), env);
    ws.work.configure(limits.whole("repliesMax").and_then(|most| usize::try_from(most).ok()).unwrap_or(0));
}

impl Neighbours for PrefsNeighbours {
    fn close_simulators(&self, _: &Arc<Workspace>) {
        if let Some(devices) = self.simulators.upgrade() {
            devices.close();
        }
    }

    fn reactions_changed(&self, ws: &Arc<Workspace>) {
        if let Some(engine) = self.engine.upgrade() {
            engine.reactions_chosen(ws, "owner");
        }
    }

    fn replies_changed(&self, ws: &Arc<Workspace>) {
        configure_replies(ws, bk_core::work::replies_env().as_deref());
    }

    fn routine_chat(&self, ws: &Arc<Workspace>, state: &State, data: &Value, now: i64, created_by: Option<&str>, active: bool) -> Result<Chat> {
        let Some(routines) = self.routines.as_ref().and_then(Weak::upgrade) else {
            return Err(Error::new("Routines are not available."));
        };
        routines.build_chat(ws, state, data, now, created_by, &mut Opts { from_template: true, active, ..Opts::default() })
    }

    fn default_provider(&self, _ws: &Arc<Workspace>) -> String {
        let providers = self.providers.as_ref().and_then(Weak::upgrade);
        match providers.as_ref().and_then(|providers| providers.list().first()) {
            Some(provider) => provider.id().to_owned(),
            None => DEFAULT_HARNESS.to_owned(),
        }
    }

    fn initialize_bots(&self, _ws: &Arc<Workspace>, bots: &mut [Bot]) {
        let Some(keeper) = self.keeper() else { return };
        if let Err(failed) = keeper.initialize_bots(bots) {
            tracing::error!("Skills of the new bots: {failed}");
        }
    }

    fn install_bot_skills(&self, _ws: &Arc<Workspace>, bot: &Bot) -> Result<()> {
        match self.keeper() {
            Some(keeper) => keeper.install_bot_skills(bot),
            None => Ok(()),
        }
    }

    fn remove_bot_skills(&self, _ws: &Arc<Workspace>, bot: &Bot) {
        if let Some(keeper) = self.keeper()
            && let Err(failed) = keeper.remove_bot_skills(bot)
        {
            tracing::warn!("The skills of {} were not removed: {failed}", bot.id);
        }
    }

    fn remove_bot_catalog_skills(&self, _ws: &Arc<Workspace>, bot: &Bot) {
        if let Some(keeper) = self.keeper()
            && let Err(failed) = keeper.remove_bot_catalog_skills(bot)
        {
            tracing::warn!("The marketplace skills of {} were not removed: {failed}", bot.id);
        }
    }

    fn remove_learned_skills(&self, _ws: &Arc<Workspace>, bot: &Bot) {
        if let Some(keeper) = self.keeper()
            && let Err(failed) = keeper.remove_learned_skills(bot)
        {
            tracing::warn!("The learned skills of {} were not removed: {failed}", bot.id);
        }
    }

    fn copy_catalog_skills(&self, _ws: &Arc<Workspace>, from: &Bot, to: &Bot) -> bool {
        let Some(keeper) = self.keeper() else { return false };
        match copy_catalog(&keeper, from, to) {
            Ok(copied) => {
                if copied {
                    keeper.rescan_later();
                }
                copied
            }
            Err(failed) => {
                tracing::warn!("The marketplace skills of {} were not copied: {failed}", from.id);
                false
            }
        }
    }

    fn has_catalog_skills(&self, _ws: &Arc<Workspace>, bot: &Bot) -> bool {
        self.keeper().is_some_and(|keeper| keeper.has_catalog_skills(bot))
    }

    fn copy_tool_policies(&self, ws: &Arc<Workspace>, from: &str, to: &str) {
        let Some(tools) = ws.services.get::<ToolsFeature>() else { return };
        tools.bot_copied(&mut ws.write(), from, to);
    }

    fn is_compacting(&self, ws: &Arc<Workspace>, chat: &str) -> bool {
        ws.engine().is_compacting(chat)
    }

    fn prices_changed(&self, ws: &Arc<Workspace>, overrides: &Value) {
        crate::prices::apply(ws, overrides);
    }

    fn delete_sessions(&self, _ws: &Arc<Workspace>, sessions: Vec<Session>) -> Later {
        let harness = self.harness.as_ref().and_then(Weak::upgrade);
        let Some(harness) = harness.filter(|_| !sessions.is_empty()) else { return Box::pin(async {}) };
        Box::pin(async move {
            // The harness finds a session by its id: the provider that keeps it is the harness's to know.
            use futures_util::StreamExt;
            let mut deletes = futures_util::stream::iter(sessions)
                .map(|(id, _provider)| harness.call(call::DELETE, json!({"sessionId": id}), CancellationToken::new()))
                .buffer_unordered(4);
            while let Some(result) = deletes.next().await {
                if let Err(failed) = result
                    && !failed.message.to_lowercase().contains("not found")
                {
                    tracing::warn!("Session cleanup: {}", failed.message);
                }
            }
        })
    }

    fn write_starter_files(&self, ws: &Arc<Workspace>, bot: &str) -> Result<()> {
        use bk_memory::{
            preferences::{DEFAULT_PREFERENCES, PREFERENCES_FILE},
            profile_files::write_profile,
        };
        let Some(memory) = ws.services.get::<bk_memory::Remembers>() else { return Ok(()) };
        memory.reading(ws, |live, fx| write_profile(live, fx, bot, PREFERENCES_FILE, DEFAULT_PREFERENCES, Some(""))).map(|_| ()).map_err(Error::new)
    }

    fn agents(&self, _ws: &Arc<Workspace>) -> BoxFuture<Vec<Value>> {
        let providers = self.providers.as_ref().and_then(Weak::upgrade);
        Box::pin(async move {
            match providers {
                Some(providers) => providers.agents().await,
                None => Vec::new(),
            }
        })
    }

    // ── what a change of a setting sets off ──────────────────────────────────────────────────────

    fn can_download_botkins(&self) -> bool {
        let provider = self.providers.as_ref().and_then(Weak::upgrade).is_some_and(|providers| providers.require(DEFAULT_HARNESS).is_ok());
        provider && matches!(std::env::consts::OS, "macos" | "linux" | "windows") && matches!(std::env::consts::ARCH, "aarch64" | "x86_64")
    }

    fn check_decision_model(&self, settings: &Value) -> Result<()> {
        let Some(keyed) = &self.decisions else { return Ok(()) };
        let Some(choice) = bk_models::decisions::decision_model_field(settings.at("decisionModel"))? else {
            return Err(Error::new("Choose a Decision model in Settings first."));
        };
        let id = choice.text("provider").unwrap_or_default().to_owned();
        let Some(connection) = keyed.decision_in(&id, Some(settings)) else {
            return Err(Error::new(format!("Switch on and set up {id} in Settings › Model providers first.")));
        };
        match bk_models::decisions::decision_endpoint(&id, &connection)? {
            Some(_) => Ok(()),
            None => Err(Error::new("The Decision model needs HTTPS or a loopback endpoint for live computer use.")),
        }
    }

    fn legacy_preferences(&self, ws: &Arc<Workspace>, patch: &Value) -> Result<Value> {
        match self.around.learning.upgrade() {
            Some(learning) => learning.legacy_preferences(&ws.read(), patch),
            None => Ok(patch.clone()),
        }
    }

    fn ai_sharing_denied(&self, ws: &Arc<Workspace>) {
        // What a person says goes on by itself in a call that is open, and a live task keeps sending the screen.
        if let Some(desk) = self.around.voice.upgrade() {
            tokio::spawn(async move { desk.turn_off().await });
        }
        if let Some(computer) = self.around.computer.upgrade() {
            computer.settings_changed();
        }
        let Some(engine) = self.engine.upgrade() else { return };
        for turn in ws.active.all() {
            tokio::spawn(Engine::stop(&*engine, ws, &turn.chat_id, bk_base::Map::new()));
        }
        engine.release_servers(ws);
    }

    fn computer_use_changed(&self, _ws: &Arc<Workspace>) {
        if let Some(computer) = self.around.computer.upgrade() {
            computer.settings_changed();
        }
    }

    fn proactive_changed(&self, ws: &Arc<Workspace>) {
        self.sync_proactive(ws);
    }

    fn apply_creator_review_migration(&self, _ws: &Arc<Workspace>) {
        if let Some(tasks) = self.around.tasks.upgrade() {
            tasks.apply_creator_review_migration(true);
        }
    }

    fn tool_loading_changed(&self, _ws: &Arc<Workspace>, deferred: bool) {
        if let Some(engine) = self.engine.upgrade() {
            engine.forget_told(None);
        }
        if deferred && let Some(mcp) = self.around.mcp.upgrade() {
            mcp.hub.warm(true);
        }
    }

    fn continuity_changed(&self, ws: &Arc<Workspace>, share: bool, parts: bool) {
        if share
            && let Some(memory) = ws.services.get::<bk_memory::Remembers>()
            && let Err(failed) = memory.rebuild_people_derived(ws, None)
        {
            tracing::warn!("What bots know of people was not made again: {failed}");
        }
        let Some(engine) = self.engine.upgrade() else { return };
        engine.forget_told(None);
        if parts {
            engine.release_servers(ws);
        }
    }

    fn native_browser_busy(&self) -> bool {
        self.around.browser.upgrade().is_some_and(|browser| browser.native_browser_busy())
    }

    fn close_native_browser(&self, _ws: &Arc<Workspace>) {
        if let Some(browser) = self.around.browser.upgrade() {
            browser.close_native_browser();
        }
    }

    fn rebuild_tool_catalog(&self, ws: &Arc<Workspace>) {
        if let Some(tools) = ws.services.get::<ToolsFeature>()
            && let Err(failed) = tools.tools.rebuild_catalog(ws, ws.version(), now_ms(), &[])
        {
            tracing::warn!("The list of tools was not made again: {failed}");
        }
    }

    fn refresh_background(&self) {
        // The setting went back after a refusal: the shell makes the system and its tray agree with it again.
        let Some(ws) = self.ws.upgrade() else { return };
        let background = ws.read().settings().at("background").clone();
        if let Err(failed) = ws.host.apply_background(&background) {
            tracing::warn!("What starts with the computer was not read again: {failed}");
        }
    }

    // ── what goes with a bot or a chat ───────────────────────────────────────────────────────────

    fn project_learning(&self, _ws: &Arc<Workspace>, bot: &mut Bot) {
        if let Some(learning) = self.around.learning.upgrade() {
            learning.project_new_bot(bot);
        }
    }

    fn bots_changed(&self, ws: &Arc<Workspace>) {
        self.sync_proactive(ws);
    }

    fn chats_deleted(&self, ws: &Arc<Workspace>, chats: &[String], bot: Option<&str>) {
        if let Some(engine) = self.engine.upgrade() {
            engine.forget_chats(ws, chats, bot);
        }
        if let Some(bot) = bot
            && let Some(hub) = self.around.teamwork.upgrade()
        {
            hub.forget_scoped(ws, &mut ws.write(), None, None, Some(bot));
        }
    }

    fn panels_deleted(&self, ws: &Arc<Workspace>, panels: &[String]) {
        if panels.is_empty() {
            return;
        }
        let Some(cards) = ws.services.get::<bk_cards::install::Cards>() else { return };
        let mut state = ws.write();
        for panel in panels {
            cards.frames.remove_owner(&mut state, &format!("panel:{panel}"), &[]);
        }
    }

    fn clear_catalogs(&self, _ws: &Arc<Workspace>) {
        if let Some(engine) = self.engine.upgrade() {
            engine.clear_menus();
        }
    }

    fn chat_recovered(&self, ws: &Arc<Workspace>) {
        if let Some(delivery) = self.around.inbox.upgrade() {
            // What the Inbox held for the chat is looked at again, off this call.
            delivery.access_changed(ws);
        }
    }

    fn exported(&self, ws: &Arc<Workspace>, file: &Value, bot: Option<&str>) -> Result<()> {
        let Some(artifacts) = ws.services.get::<Artifacts>() else { return Ok(()) };
        let state = ws.read();
        artifacts.exported(&Ctx { ws, state: &state }, file, bot)
    }

    fn export_saved(&self, ws: &Arc<Workspace>, path: &std::path::Path, bot: Option<&str>) {
        let Some(artifacts) = ws.services.get::<Artifacts>() else { return };
        let viewing = ws.host.window_viewing();
        let state = ws.read();
        let chat = viewing.as_deref().and_then(|id| state.chat(id));
        let bot_id = bot.map(str::to_owned).or_else(|| chat.map(|chat| chat.bot_id.clone())).or_else(|| state.bots().first().map(|bot| bot.id.clone()));
        let Some(bot_id) = bot_id.filter(|id| !id.is_empty()) else { return };
        let chat_id = chat.filter(|chat| chat.bot_id == bot_id).map(|chat| chat.id.clone());
        let record = Record { bot_id, chat_id, source: "export".into(), ..Record::default() };
        artifacts.record(&Ctx { ws, state: &state }, &path.to_string_lossy(), &record);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use bk_base::JsonMut;
    use bk_core::{BoxFuture, Headless, Opening, Registry};
    use bk_plans::provider::{Provider, ready};
    use bk_proto::RpcError;
    use bk_routines::outside::Alone;

    use super::*;

    fn workspace() -> (Arc<Workspace>, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("a folder");
        let opening =
            Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
        (Workspace::open(opening).expect("a workspace"), dir)
    }

    fn with_bot(ws: &Workspace, id: &str) {
        ws.write().bots_mut().push(Bot { id: id.into(), name: id.into(), ..Bot::default() });
    }

    struct Named(&'static str);

    impl Provider for Named {
        fn id(&self) -> &str {
            self.0
        }
        fn name(&self) -> String {
            self.0.into()
        }
        fn description(&self) -> String {
            String::new()
        }
        fn status(&self) -> BoxFuture<Result<Value>> {
            ready(Ok(json!({})))
        }
        fn models(&self) -> BoxFuture<Result<Vec<Value>>> {
            ready(Ok(Vec::new()))
        }
    }

    fn providers(ids: &[&'static str]) -> Arc<Providers> {
        let all = ids.iter().map(|id| Arc::new(Named(id)) as Arc<dyn Provider>).collect();
        Arc::new(Providers::new(all, Default::default()).expect("providers"))
    }

    #[tokio::test]
    async fn the_pages_of_a_deleted_chat_and_of_a_deleted_panel_go() {
        let (ws, _dir) = workspace();
        bk_cards::install(&ws, &mut Registry::default()).expect("cards");
        *ws.write().key_mut("frames") = json!([{"id": "a", "owner": "panel:p1"}, {"id": "b", "owner": "chat:c1"}, {"id": "c", "owner": "chat:c2"}]);
        let left = || ws.read().key("frames").as_array().into_iter().flatten().filter_map(|frame| frame.text("id").map(str::to_owned)).collect::<Vec<_>>();
        PrefsNeighbours::new().panels_deleted(&ws, &["p1".to_owned()]);
        assert_eq!(left(), ["b", "c"]);
        for feature in ws.every_feature() {
            feature.chats_go(&ws, &mut ws.write(), &["c1".to_owned()]);
        }
        assert_eq!(left(), ["c"]);
    }

    #[test]
    fn a_routine_of_a_bundle_is_paused_unless_it_is_to_be_active() {
        let (ws, _dir) = workspace();
        with_bot(&ws, "pip");
        let routines = Routines::new(Arc::new(Alone));
        let nb = PrefsNeighbours::new().with_routines(&routines);
        let data = json!({"botId": "pip", "name": "Digest", "prompt": "Summarize", "cadence": {"kind": "daily", "time": "09:00"}, "notify": false});
        let entry = |active| {
            let state = ws.read();
            let chat = nb.routine_chat(&ws, &state, &data, 1_794_916_800_000, None, active).expect("a routine chat");
            assert_eq!(chat.bot_id, "pip");
            chat.schedules.as_ref().and_then(|list| list.first().cloned()).expect("a schedule")
        };
        let (paused, active) = (entry(false), entry(true));
        assert_eq!((paused.at("enabled"), paused.at("fromTemplate")), (&json!(false), &json!(true)));
        assert_eq!((active.at("enabled"), active.at("fromTemplate")), (&json!(true), &json!(true)));
        assert!(ws.read().chats().is_empty(), "nothing is added: whoever asked publishes the chat");
    }

    #[test]
    fn a_routine_is_refused_when_the_routines_are_not_there_or_have_gone() {
        let (ws, _dir) = workspace();
        with_bot(&ws, "pip");
        let data = json!({"botId": "pip", "name": "Digest", "prompt": "Summarize", "cadence": {"kind": "daily", "time": "09:00"}});
        let routines = Routines::new(Arc::new(Alone));
        let stale = PrefsNeighbours::new().with_routines(&routines);
        drop(routines);
        for nb in [PrefsNeighbours::new(), stale] {
            let state = ws.read();
            assert_eq!(nb.routine_chat(&ws, &state, &data, 0, None, true).expect_err("refused").message(), "Routines are not available.");
        }
    }

    #[test]
    fn the_default_provider_is_the_first_one_or_the_default_harness_without_providers() {
        let (ws, _dir) = workspace();
        let all = providers(&["copilot", "claude"]);
        let nb = PrefsNeighbours::new().with_providers(&all);
        assert_eq!(nb.default_provider(&ws), "copilot");
        drop(all);
        assert_eq!(nb.default_provider(&ws), DEFAULT_HARNESS, "gone");
        assert_eq!(PrefsNeighbours::new().default_provider(&ws), DEFAULT_HARNESS, "not given");
    }

    #[test]
    fn the_limit_on_replies_follows_the_saved_setting() {
        let (ws, _dir) = workspace();
        let nb = PrefsNeighbours::new();
        let limit = || ws.work.status().at("limit").clone();
        for (saved, shown) in [(json!(5), json!(5)), (json!(0), Value::Null), (json!(2), json!(2))] {
            ws.write().settings_mut().put("repliesMax", saved);
            nb.replies_changed(&ws);
            assert_eq!(limit(), shown);
        }
        // Without a setting the environment's limit is used, and below two it is two.
        ws.write().settings_mut().drop_field("repliesMax");
        configure_replies(&ws, Some("7"));
        assert_eq!(limit(), json!(7));
        configure_replies(&ws, Some("1"));
        assert_eq!(limit(), json!(2));
        configure_replies(&ws, None);
        assert_eq!(limit(), Value::Null);
    }

    #[test]
    fn a_copy_of_a_bot_has_the_tool_policy_of_the_bot_it_was_copied_from() {
        let (ws, _dir) = workspace();
        let nb = PrefsNeighbours::new();
        *ws.write().key_mut("toolPolicies") = json!({"pip": {"families": {"web": "allow"}, "tools": {"search": "deny"}}});
        nb.copy_tool_policies(&ws, "pip", "copy");
        assert_eq!(ws.read().keys().get("toolPolicies").and_then(|all| all.get("copy")), None, "tool policy is not installed");

        bk_tools::install(&ws, &mut Registry::default());
        nb.copy_tool_policies(&ws, "pip", "copy");
        nb.copy_tool_policies(&ws, "", "empty");
        nb.copy_tool_policies(&ws, "nobody", "stranger");
        let state = ws.read();
        let all = state.keys().get("toolPolicies").expect("policies");
        assert_eq!(all.get("copy"), Some(&json!({"families": {"web": "allow"}, "tools": {"search": "deny"}})));
        assert_eq!(all.get("pip"), all.get("copy"));
        assert!(all.get("empty").is_none() && all.get("stranger").is_none());
    }

    #[test]
    fn without_an_engine_nothing_is_compacting() {
        let (ws, _dir) = workspace();
        assert!(!PrefsNeighbours::new().is_compacting(&ws, "any"));
    }

    #[derive(Default)]
    struct Recording {
        seen: Mutex<Vec<(String, Value)>>,
    }

    impl Harness for Recording {
        fn call(&self, method: &'static str, params: Value, _cancel: CancellationToken) -> BoxFuture<std::result::Result<Value, RpcError>> {
            self.seen.lock().unwrap().push((method.to_owned(), params.clone()));
            let said = match params.text("sessionId") {
                Some("gone") => Some("Session not found"),
                Some("broken") => Some("the provider is down"),
                _ => None,
            };
            let answer = match said {
                Some(message) => Err(RpcError { message: message.into(), code: None, data: None }),
                None => Ok(Value::Null),
            };
            Box::pin(async move { answer })
        }
    }

    #[tokio::test]
    async fn sessions_are_forgotten_at_the_harness_and_a_failure_does_not_stop_the_rest() {
        let (ws, _dir) = workspace();
        let recording = Arc::new(Recording::default());
        let harness: Arc<dyn Harness> = recording.clone();
        let nb = PrefsNeighbours::new().with_harness(&harness);
        let sessions = vec![("a".to_owned(), None), ("gone".to_owned(), None), ("broken".to_owned(), None), ("b".to_owned(), Some("copilot".to_owned()))];
        nb.delete_sessions(&ws, sessions).await;
        let seen = recording.seen.lock().unwrap().clone();
        assert!(seen.iter().all(|(method, _)| method == "session.delete"));
        let ids: Vec<&str> = seen.iter().filter_map(|(_, params)| params.text("sessionId")).collect();
        assert_eq!(ids, ["a", "gone", "broken", "b"]);

        nb.delete_sessions(&ws, Vec::new()).await;
        assert_eq!(recording.seen.lock().unwrap().len(), 4, "nothing to forget, nothing asked");
    }

    #[tokio::test]
    async fn sessions_are_left_alone_without_a_harness_or_when_it_is_gone() {
        let (ws, _dir) = workspace();
        PrefsNeighbours::new().delete_sessions(&ws, vec![("a".to_owned(), None)]).await;
        let recording = Arc::new(Recording::default());
        let harness: Arc<dyn Harness> = recording.clone();
        let nb = PrefsNeighbours::new().with_harness(&harness);
        drop(harness);
        drop(recording);
        nb.delete_sessions(&ws, vec![("a".to_owned(), None)]).await;
    }

    fn bot(id: &str) -> Bot {
        Bot { id: id.into(), name: id.into(), ..Bot::default() }
    }

    /// A workspace with the bots `pip` and `scout`, a keeper of its skills (nothing bundled) and neighbours that have it.
    fn skilled() -> (Arc<Workspace>, Arc<SkillKeeper>, PrefsNeighbours, tempfile::TempDir) {
        let (ws, dir) = workspace();
        with_bot(&ws, "pip");
        with_bot(&ws, "scout");
        let keeper = SkillKeeper::new(&ws, bk_skills::Options { bundled: Vec::new(), neighbours: Arc::new(bk_skills::Alone), mcp: None });
        let nb = PrefsNeighbours::new().with_skills(&keeper);
        (ws, keeper, nb, dir)
    }

    fn market_skill(keeper: &SkillKeeper, bot: &str) {
        let files = [("SKILL.md".to_owned(), b"---\nname: market\ndescription: d\n---\n\nbody\n".to_vec()), ("bin/run.sh".to_owned(), b"#!/bin/sh\n".to_vec())];
        let meta = json!({"catalog": "acme", "name": "market", "version": "1", "commit": "c", "files": ["SKILL.md", "bin/run.sh"]});
        keeper.install_bot_catalog_skill(bot, &files, &["bin/run.sh".to_owned()].into_iter().collect(), &meta).expect("an install");
    }

    #[test]
    fn a_new_bot_gets_the_opt_outs_of_the_defaults_and_is_not_added_to_the_state() {
        let (ws, keeper, nb, _dir) = skilled();
        keeper.save_skill(&json!({"name": "mine", "description": "d", "instructions": "i", "bots": ["pip"]})).expect("a skill");
        *ws.write().key_mut("mcpServers") = json!([{"id": "srv"}]);

        let mut made = vec![bot("new")];
        nb.initialize_bots(&ws, &mut made);
        assert_eq!(made[0].extra.get("skillsOff"), Some(&json!(["mine"])));
        assert_eq!(made[0].extra.get("mcpOff"), Some(&json!(["srv"])));
        assert!(ws.read().bot("new").is_none(), "whoever asked puts the bot in the state");

        let mut alone = vec![bot("other")];
        PrefsNeighbours::new().initialize_bots(&ws, &mut alone);
        assert!(alone[0].extra.get("skillsOff").is_none() && alone[0].extra.get("mcpOff").is_none(), "no keeper, no switches");

        let stale = PrefsNeighbours::new().with_skills(&keeper);
        drop(nb);
        drop(keeper);
        let mut late = vec![bot("late")];
        stale.initialize_bots(&ws, &mut late);
        assert!(late[0].extra.get("skillsOff").is_none(), "the keeper has gone");
    }

    #[test]
    fn the_skills_of_a_bot_are_written_once_and_removed_with_it() {
        let (ws, keeper, nb, _dir) = skilled();
        let mut pip = ws.read().bot("pip").cloned().expect("pip");
        pip.extra.insert("bundle".into(), json!({"skills": [{"name": "brief", "description": "Short notes", "instructions": "Answer in two lines."}]}));
        nb.install_bot_skills(&ws, &pip).expect("installed");
        let bundled = keeper.bot_skill_directory("pip").expect("a folder");
        assert!(bundled.join("brief/SKILL.md").is_file());
        assert!(nb.install_bot_skills(&ws, &pip).is_err(), "skills that are there are not written over");

        let learned = keeper.learned_skill_directory("pip").expect("a folder");
        std::fs::create_dir_all(learned.join("old")).expect("a folder");
        market_skill(&keeper, "pip");
        let market = keeper.bot_catalog_directory("pip").expect("a folder");
        let scout = ws.read().bot("scout").cloned().expect("scout");
        nb.remove_bot_skills(&ws, &scout);
        assert!(bundled.exists() && learned.exists() && market.exists(), "another bot's removal leaves these");

        nb.remove_bot_skills(&ws, &pip);
        nb.remove_learned_skills(&ws, &pip);
        assert!(!bundled.exists() && !learned.exists() && market.exists());
        assert!(nb.has_catalog_skills(&ws, &pip));
        nb.remove_bot_catalog_skills(&ws, &pip);
        assert!(!market.exists() && !nb.has_catalog_skills(&ws, &pip));

        let alone = PrefsNeighbours::new();
        alone.install_bot_skills(&ws, &pip).expect("nothing to write it with");
        alone.remove_bot_skills(&ws, &pip);
        assert!(!bundled.exists(), "not written by a host without the keeper");
    }

    #[cfg(unix)]
    #[test]
    fn marketplace_skills_are_copied_only_to_a_bot_that_has_none_and_never_through_a_link() {
        let (ws, keeper, nb, dir) = skilled();
        market_skill(&keeper, "pip");
        let (pip, scout) = {
            let state = ws.read();
            (state.bot("pip").cloned().expect("pip"), state.bot("scout").cloned().expect("scout"))
        };
        let from = keeper.bot_catalog_directory("pip").expect("a folder");
        let to = keeper.bot_catalog_directory("scout").expect("a folder");
        std::os::unix::fs::symlink(dir.path(), from.join("market/link")).expect("a link");
        assert!(nb.has_catalog_skills(&ws, &pip) && !nb.has_catalog_skills(&ws, &scout));

        assert!(!nb.copy_catalog_skills(&ws, &pip, &pip), "not onto itself");
        assert!(!nb.copy_catalog_skills(&ws, &scout, &pip), "nothing on disk to copy");
        assert!(!to.exists());
        // `duplicate_bot` asks while it holds a read of the state.
        let copied = {
            let _held = ws.read();
            nb.copy_catalog_skills(&ws, &pip, &scout)
        };
        assert!(copied);
        assert!(to.join("market/SKILL.md").is_file() && to.join("market/bin/run.sh").is_file());
        assert!(std::fs::symlink_metadata(to.join("market/link")).is_err(), "a link is not copied");
        assert!(nb.has_catalog_skills(&ws, &scout));

        std::fs::write(to.join("market/SKILL.md"), "mine").expect("an edit");
        assert!(!nb.copy_catalog_skills(&ws, &pip, &scout), "what the copy has is not merged into");
        assert_eq!(std::fs::read_to_string(to.join("market/SKILL.md")).expect("read"), "mine");

        let ghost = bot("ghost");
        let third = bot("third");
        let aside = dir.path().join("aside");
        std::fs::create_dir_all(&aside).expect("a folder");
        std::fs::write(aside.join("secret"), "x").expect("a file");
        std::os::unix::fs::symlink(&aside, keeper.bot_catalog_directory("ghost").expect("a folder")).expect("a link");
        assert!(!nb.copy_catalog_skills(&ws, &ghost, &third), "a source that is a link is not followed");
        assert!(!keeper.bot_catalog_directory("third").expect("a folder").exists());
        assert!(aside.join("secret").is_file());
    }

    #[test]
    fn marketplace_skills_are_none_without_the_keeper_or_when_it_has_gone() {
        let (ws, keeper, nb, _dir) = skilled();
        market_skill(&keeper, "pip");
        let (pip, scout) = {
            let state = ws.read();
            (state.bot("pip").cloned().expect("pip"), state.bot("scout").cloned().expect("scout"))
        };
        let to = keeper.bot_catalog_directory("scout").expect("a folder");
        let stale = PrefsNeighbours::new().with_skills(&keeper);
        drop(nb);
        drop(keeper);
        for nb in [PrefsNeighbours::new(), stale] {
            assert!(!nb.has_catalog_skills(&ws, &pip));
            assert!(!nb.copy_catalog_skills(&ws, &pip, &scout));
            nb.remove_bot_catalog_skills(&ws, &pip);
            assert!(nb.install_bot_skills(&ws, &pip).is_ok());
        }
        assert!(!to.exists());
    }
}
