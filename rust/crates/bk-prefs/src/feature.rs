//! Puts the settings and the bots in the host: the calls they answer, the field the apps are
//! shown, and what happens when a workspace is opened.
//!
//! Follows the handlers of runtime.mjs and `setPreferences` of workspace.mjs. The Electron parts
//! (the quick chat window and its shortcut, the hold-to-dictate key, the menu bar icon) are the
//! host's: they read the settings this feature keeps and are not here.

use std::{
    path::PathBuf,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, Ordering},
    },
};

use bk_base::{Json, JsonMut, Result, Value, js, json, now_ms, refuse, uuid};
use bk_core::{Call, Event, Feature, Registry, Workspace, ai_sharing, rules};
use bk_state::State;
use regex::Regex;

use crate::{
    boot::{self, Opening},
    bots::{self, Bots},
    extra_fields::{DEFAULT_HARNESS, RuleAuthor},
    neighbours::Neighbours,
    preferences::{DEFAULT_HARNESS_ENGINE, HARNESS_DEFAULTS_VERSION, Migration, change_settings, harness_defaults_migration_state},
    sections,
    templates::{self, MAX_FILE},
    util::given,
};

/// What the host tells when it puts the feature in.
#[derive(Clone)]
pub struct Setup {
    pub neighbours: Arc<dyn Neighbours>,
    /// A Linux X11 terminal host turns the built-in Chromium browser on unless the person turned it off.
    pub native_browser_default: bool,
    /// What a phone saved of a bot's look in the link's own file, by bot id (`looks::link_looks`).
    pub link_looks: Value,
}

/// The settings and the bots of a workspace.
pub struct PrefsFeature {
    setup: Setup,
    bots: Bots,
    /// The harness migration waits for the check of a local copy of the Botkins harness.
    pending: AtomicBool,
}

impl PrefsFeature {
    /// Use the installed bot lifecycle for template installation and rollback.
    pub fn bots(&self) -> &Bots {
        &self.bots
    }
}

/// Puts the feature in the host.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, setup: Setup) -> Arc<PrefsFeature> {
    let me = Arc::new(PrefsFeature { bots: Bots::new(setup.neighbours.clone()), setup, pending: AtomicBool::new(false) });
    ws.add_feature(me.clone());
    me.register(registry);
    me
}

static UNSAFE_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"[\\/:*?"<>|]+"#).unwrap_or_else(|_| unreachable!("a fixed pattern")));

fn id(call: &Call, index: usize) -> &str {
    call.args.text(index).unwrap_or_default()
}

fn nothing() -> Result<Value> {
    Ok(Value::Null)
}

fn is(value: &Value, wanted: bool) -> bool {
    value == &Value::Bool(wanted)
}

impl PrefsFeature {
    /// Changes settings. `author` names a bot that writes a delegation rule.
    pub fn set_preferences(&self, ws: &Arc<Workspace>, patch: &Value, author: Option<&RuleAuthor>) -> Result<()> {
        let nb = &self.setup.neighbours;
        let patch = &nb.legacy_preferences(ws, patch)?;
        // There is one. A device may offer others: it knows computers that have them.
        let other = |key: &str, ours: [&str; 2]| given(patch, key).is_some_and(|value| !value.as_str().is_some_and(|value| ours.contains(&value)));
        if other("harness", [DEFAULT_HARNESS, "omp"]) || other("harnessEngine", [DEFAULT_HARNESS_ENGINE, "next"]) {
            refuse!("This computer runs every bot on the Botkins harness.");
        }
        let (before, after, migrate) = {
            let mut state = ws.write();
            let before = state.settings().clone();
            let mut next = change_settings(&before, patch, author, now_ms())?;
            let realtime = is(next.at("realtimeComputerUse"), true);
            if is(patch.at("realtimeComputerUse"), true) || (is(patch.at("computerUse"), true) && !is(before.at("computerUse"), true) && realtime) {
                self.require_decision_model(&next)?;
            }
            if is(patch.at("computerUse"), false) {
                next.put("realtimeComputerUse", false);
            }
            *state.settings_mut() = next;
            let migrate = patch.text("harness") == Some("omp") && self.choose_engine(state.settings_mut());
            (before, state.settings().clone(), migrate)
        };
        if ai_sharing::denied(&after) && !ai_sharing::denied(&before) {
            nb.ai_sharing_denied(ws);
        }
        let changed = |key: &str| is(before.at(key), true) != is(after.at(key), true);
        if changed("computerUse") || changed("realtimeComputerUse") {
            nb.computer_use_changed(ws);
        }
        if given(patch.at("chatDisplay"), "realtimeReactions").is_some() {
            nb.reactions_changed(ws);
        }
        if is(patch.at("deviceSimulators"), false) {
            nb.close_simulators(ws);
        }
        if migrate {
            nb.migrate_harness_defaults(ws);
        }
        if ["cacheWarming", "harnessEngine"].iter().any(|key| given(patch, key).is_some()) || patch.text("harness") == Some("omp") {
            nb.warming_changed(ws);
        }
        if given(patch, "pricing").is_some() {
            nb.prices_changed(ws, after.at("pricing").at("overrides"));
        }
        if given(patch, "repliesMax").is_some() {
            nb.replies_changed(ws);
        }
        if given(patch, "proactive").is_some() || patch.truthy("timezones") || patch.at("notifications").truthy("quietHours") {
            nb.proactive_changed(ws);
        }
        if is(patch.at("tasksCreatorReviewExisting"), true) {
            nb.apply_creator_review_migration(ws);
        }
        if given(patch, "toolLoading").is_some() {
            nb.tool_loading_changed(ws, bk_tools::search::tool_loading_for(&after, DEFAULT_HARNESS) == "deferred");
        }
        let (share, parts) = (given(patch, "continuityShare").is_some(), given(patch, "continuityParts").is_some());
        if share || parts {
            nb.continuity_changed(ws, share, parts);
        }
        if given(patch, "access").is_some() {
            for feature in ws.every_feature() {
                feature.access_changed(ws);
            }
        }
        let keys: Vec<Value> = patch.as_object().map(|map| map.keys().map(|key| Value::from(key.as_str())).collect()).unwrap_or_default();
        ws.tell(Event::Told { name: "settings", about: Value::Array(keys) });
        Ok(())
    }

    /// Live computer use needs a Decision model that can be reached safely.
    fn require_decision_model(&self, settings: &Value) -> Result<()> {
        if !is(settings.at("computerUse"), true) {
            refuse!("Turn on Computer use on this computer first.");
        }
        if !settings.truthy("decisionModel") {
            refuse!("Choose a Decision model in Settings before turning on live computer use.");
        }
        self.setup.neighbours.check_decision_model(settings)
    }

    /// Turning on the retired "omp" harness picks the Botkins engine, as far as this computer can have it.
    /// Says whether the harness defaults are to be moved once the settings are saved.
    fn choose_engine(&self, settings: &mut Value) -> bool {
        let needs = !is(settings.at("harnessEnginePicked"), true) && settings.text("harnessEngine") != Some(DEFAULT_HARNESS_ENGINE);
        if needs {
            if self.setup.neighbours.can_download_botkins() {
                settings.put("harnessEngine", DEFAULT_HARNESS_ENGINE);
                settings.put("harnessDefaultsVersion", HARNESS_DEFAULTS_VERSION);
                settings.drop_field("harnessMigrationNotice");
            } else {
                settings.drop_field("harnessDefaultsVersion");
                if self.setup.neighbours.botkins_has_main_engine() {
                    return true;
                }
            }
        } else if harness_defaults_migration_state(settings) == Migration::Stamp {
            settings.put("harnessDefaultsVersion", HARNESS_DEFAULTS_VERSION);
        }
        false
    }

    /// `setPreferences` as the window and the apps ask for it: the native browser, the theme and
    /// what starts with the computer follow the settings.
    fn set_preferences_call(&self, ws: &Arc<Workspace>, patch: &Value) -> Result<()> {
        let nb = &self.setup.neighbours;
        let (before, had_native, display, persist) = {
            let state = ws.read();
            let settings = state.settings();
            let display = settings.at("nativeBrowserDisplay");
            let display = if display.is_null() { Value::from("auto") } else { display.clone() };
            (settings.at("background").clone(), is(settings.at("nativeBrowser"), true), display, settings.at("nativeBrowserPersist") != &Value::Bool(false))
        };
        let moved = |key: &str, now: &Value| !patch.at(key).is_null() && patch.at(key) != now;
        if had_native
            && !is(patch.at("nativeBrowser"), false)
            && nb.native_browser_busy()
            && (moved("nativeBrowserDisplay", &display) || moved("nativeBrowserPersist", &Value::Bool(persist)))
        {
            refuse!("Finish the current browser handoff or checkout before changing its display or profile.");
        }
        self.set_preferences(ws, patch, None)?;
        let (settings, now_display, now_persist) = {
            let state = ws.read();
            let settings = state.settings().clone();
            let now_display = if settings.at("nativeBrowserDisplay").is_null() { Value::from("auto") } else { settings.at("nativeBrowserDisplay").clone() };
            let now_persist = settings.at("nativeBrowserPersist") != &Value::Bool(false);
            (settings, now_display, now_persist)
        };
        if had_native && (!is(settings.at("nativeBrowser"), true) || now_display != display || now_persist != persist) {
            nb.close_native_browser(ws);
        }
        if had_native != is(settings.at("nativeBrowser"), true) {
            nb.rebuild_tool_catalog(ws);
        }
        ws.host.set_theme(settings.at("appearance").text("theme").unwrap_or_default());
        if let Err(error) = ws.host.apply_background(settings.at("background")) {
            // The system refused "Run at startup": the setting goes back, so it never says more than is true.
            self.set_preferences(ws, &json!({"background": before}), None)?;
            nb.refresh_background();
            refuse!("This computer wouldn't change what starts with it. {}", error);
        }
        Ok(())
    }

    fn register(self: &Arc<Self>, registry: &mut Registry) {
        macro_rules! answer {
            ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
                let $me = self.clone();
                registry.answer($name, move |$call| $body);
            }};
        }

        // ── settings ──
        answer!("setPreferences", |me, call| me.set_preferences_call(&call.ws, call.args.at(0)).map(|()| Value::Null));
        registry.show("settings", &["settings"], |_ws, state| {
            let settings = state.settings();
            let mut shown = settings.as_object().cloned().unwrap_or_default();
            shown.put("realtimeComputerUse", is(settings.at("realtimeComputerUse"), true));
            // What another app chose for this folder stays saved. Here is one harness, with no other
            // to go back to.
            shown.put("harness", DEFAULT_HARNESS);
            shown.put("harnessEngine", DEFAULT_HARNESS_ENGINE);
            shown.put("harnessOptions", vec![DEFAULT_HARNESS]);
            shown.drop_field("harnessMigrationNotice");
            Value::Object(shown)
        });

        // ── bots ──
        let me = self.clone();
        registry.call("addBot", move |call| {
            let me = me.clone();
            async move {
                let given = call.args.0.first();
                let agents = if given.is_some_and(|data| data.has("agent")) { me.bots.agents(&call.ws).await } else { Vec::new() };
                me.bots.create(&call.ws, given, &call.caller.person, &agents).map(Value::from)
            }
        });
        // Proactive takes up a new name at its next look, as in the JavaScript (only a deletion brings it in step at once).
        answer!("updateBot", |_me, call| {
            let mut state = call.ws.write();
            bots::update_bot(&mut state, id(call, 0), call.args.0.get(1))?;
            nothing()
        });
        answer!("setLook", |_me, call| {
            let mut state = call.ws.write();
            bots::update_bot(&mut state, &call.args.string(0), Some(&json!({"look": call.args.at(1)})))?;
            nothing()
        });
        answer!("setBotFlags", |_me, call| bots::set_bot_flags(&mut call.ws.write(), id(call, 0), call.args.at(1)).map(|()| Value::Null));
        answer!("makePrimary", |_me, call| bots::make_primary(&mut call.ws.write(), id(call, 0)).map(|()| Value::Null));
        answer!("reorderBots", |_me, call| bots::reorder_bots(&mut call.ws.write(), call.args.at(0)).map(|()| Value::Null));
        answer!("duplicateBot", |me, call| me.bots.duplicate_bot(&call.ws, id(call, 0), &call.caller.person).map(Value::from));
        answer!("mainChat", |_me, call| bots::main_chat(&mut call.ws.write(), id(call, 0), &call.caller.person).map(Value::from));
        let me = self.clone();
        registry.call("importableAgents", move |call| {
            let me = me.clone();
            async move {
                let agents = me.bots.agents(&call.ws).await;
                Ok(Value::Array(bots::importable(&call.ws.read(), &agents)))
            }
        });
        let me = self.clone();
        registry.call("importAgents", move |call| {
            let me = me.clone();
            async move {
                let agents = me.bots.agents(&call.ws).await;
                let ids = me.bots.import_agents(&call.ws, &agents, call.args.at(0), &call.caller.person)?;
                Ok(Value::Array(ids.into_iter().map(Value::from).collect()))
            }
        });
        let me = self.clone();
        registry.call("deleteBot", move |call| {
            let me = me.clone();
            async move {
                me.bots.delete_bot(&call.ws, id(&call, 0)).await?;
                nothing()
            }
        });

        // ── sections ──
        answer!("addSection", |_me, call| sections::add_section(&mut call.ws.write(), call.args.at(0)).map(Value::from));
        answer!("renameSection", |_me, call| sections::rename_section(&mut call.ws.write(), call.args.at(0), call.args.at(1)).map(|()| Value::Null));
        answer!("deleteSection", |_me, call| sections::delete_section(&mut call.ws.write(), call.args.at(0)).map(|()| Value::Null));
        answer!("orderSections", |_me, call| sections::order_sections(&mut call.ws.write(), call.args.at(0)).map(|()| Value::Null));

        // ── chats ──
        answer!("setChatFlags", |me, call| {
            let chat = id(call, 0);
            rules::chat(&call.ws.read(), chat)?;
            let next = sections::chat_flags(call.args.at(1))?;
            let recovered = next.at("archived") == &Value::Bool(false);
            {
                let ws = &call.ws;
                let mut state = ws.write();
                sections::set_chat_flags(&mut state, chat, next, || !ws.active.has(chat) && !me.setup.neighbours.is_compacting(ws, chat))?;
            }
            if recovered {
                me.setup.neighbours.chat_recovered(&call.ws);
            }
            nothing()
        });
        answer!("markChatsRead", |_me, call| sections::mark_chats_read(&mut call.ws.write(), call.args.at(0)).map(|_| Value::Null));
        answer!("renameChat", |_me, call| sections::rename_chat(&mut call.ws.write(), id(call, 0), call.args.at(1)).map(|()| Value::Null));

        // ── templates ──
        answer!("saveTemplate", |_me, call| {
            let name = call.args.0.get(1);
            templates::save_from_bot(&mut call.ws.write(), id(call, 0), name, uuid(), now_ms()).map(Value::from)
        });
        answer!("renameTemplate", |_me, call| templates::rename(&mut call.ws.write(), id(call, 0), call.args.at(1)).map(|()| Value::Null));
        answer!("deleteTemplate", |_me, call| templates::remove(&mut call.ws.write(), id(call, 0)).map(|()| Value::Null));
        answer!("exportTemplateText", |me, call| {
            let target = call.args.at(0);
            let file = templates::export_text(&call.ws.read(), given(target, "templateId"), given(target, "botId"))?;
            me.setup.neighbours.exported(&call.ws, &file, target.text("botId"))?;
            Ok(file)
        });
        answer!("importTemplateText", |_me, call| {
            let file = if call.args.at(0).is_null() { json!({}) } else { call.args.at(0).clone() };
            templates::import_text(&mut call.ws.write(), &file, uuid(), now_ms()).map(Value::from)
        });
        let me = self.clone();
        registry.call("exportTemplate", move |call| {
            let me = me.clone();
            async move { me.export_template(&call).await }
        });
        let me = self.clone();
        registry.call("importTemplate", move |call| {
            let me = me.clone();
            async move { me.import_template(&call).await }
        });
    }

    /// Saves a template, or a bot as one, to a file the person chooses.
    async fn export_template(&self, call: &Call) -> Result<Value> {
        let target = call.args.at(0);
        let name = {
            let state = call.ws.read();
            match given(target, "templateId").filter(|template| bk_base::json::truthy(template)) {
                Some(template) => templates::get(&state, &js::string(template))?.text("name").unwrap_or_default().to_owned(),
                None => rules::bot(&state, target.text("botId").unwrap_or_default())?.name.clone(),
            }
        };
        let file = format!("{}.json", js::trim(&UNSAFE_NAME.replace_all(&name, " ")));
        let options = json!({"title": "Export bot template", "defaultPath": file, "filters": [{"name": "Bot template", "extensions": ["json"]}]});
        let Some(path) = call.ws.host.choose_save(options).await? else { return Ok(Value::Bool(false)) };
        let text = templates::export_text(&call.ws.read(), given(target, "templateId"), given(target, "botId"))?;
        std::fs::write(&path, text.text("text").unwrap_or_default())?;
        self.setup.neighbours.export_saved(&call.ws, &path, target.text("botId"));
        Ok(Value::Bool(true))
    }

    /// Imports a template from a file the person chooses.
    async fn import_template(&self, call: &Call) -> Result<Value> {
        let options = json!({"title": "Import a bot template", "properties": ["openFile"], "filters": [{"name": "Bot template", "extensions": ["json"]}]});
        let Some(paths) = call.ws.host.choose_open(options).await? else { return Ok(Value::Null) };
        let Some(path) = paths.first() else { return Ok(Value::Null) };
        let path: PathBuf = path.clone();
        if std::fs::metadata(&path)?.len() > MAX_FILE as u64 {
            refuse!("That file is too large to be a bot template.");
        }
        let text = std::fs::read_to_string(&path)?;
        let file = json!({"name": path.to_string_lossy(), "text": text});
        templates::import_text(&mut call.ws.write(), &file, uuid(), now_ms()).map(Value::from)
    }
}

impl Feature for PrefsFeature {
    fn migrate(&self, state: &mut State) {
        let nb = &self.setup.neighbours;
        let opening = Opening {
            is_new: boot::is_new(state),
            native_browser_default: self.setup.native_browser_default,
            can_download_botkins: nb.can_download_botkins(),
            botkins_has_main_engine: nb.botkins_has_main_engine(),
        };
        let opened = boot::open_settings(state, &opening, now_ms());
        self.pending.store(opened.harness_migration_pending, Ordering::Relaxed);
        boot::migrate_chats(state);
        boot::migrate_bots(state, &self.setup.link_looks);
        boot::settle_providers(state);
        // The apps go through the list without asking whether there is one.
        if !state.key("templates").is_array() {
            *state.key_mut("templates") = Value::Array(Vec::new());
        }
    }

    fn start(&self, ws: &Arc<Workspace>) {
        if self.pending.load(Ordering::Relaxed) {
            self.setup.neighbours.migrate_harness_defaults(ws);
        }
    }
}
