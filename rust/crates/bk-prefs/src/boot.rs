//! A workspace's settings as the host opens them: a new workspace gets the defaults, an old one is
//! brought up to date, with a damaged setting made whole again (the settings part of the
//! constructor in desktop/workspace.mjs).

use std::collections::HashMap;

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_core::people::{is_unread, mark_read};
use bk_models::engines::normalize_harness_engine;
use bk_state::{Bot, Chat, Docs, Message, Run, State};
use bk_talk::chat_times::backfill_chat_times;

use crate::{
    bots::migrate_main_chats,
    dock::saved_dock,
    extra_fields::{
        DEFAULT_HARNESS, default_hold_dictate, default_workspace_prune, hold_dictate_field, mac_tools_field, orchestration_rules, workspace_prune_field,
    },
    fields::migrate_agents,
    looks::migrate_looks,
    preferences::{
        self as prefs, AUTO_COMPACT_PERCENT_DEFAULT, COMPACT_KEEP_PERCENT_DEFAULT, COMPACT_ON_RESUME_DEFAULT, HARNESS_DEFAULTS_VERSION, Migration,
        TOOL_CALL_TIMEOUT_DEFAULT, appearance_field, default_settings, js_order,
    },
    quick_chat::{default_quick_chat, quick_chat_field},
    startup::background_field,
    util::spread,
};

/// What the host knows when it opens a workspace.
#[derive(Clone, Debug, Default)]
pub struct Opening {
    /// There was no workspace file before this start.
    pub is_new: bool,
    /// A Linux X11 terminal host turns the built-in Chromium browser on unless the person turned it off.
    pub native_browser_default: bool,
    /// The Botkins harness can be downloaded (or is bundled) on this platform.
    pub can_download_botkins: bool,
    /// The Botkins provider has its main engine wired, so a verified local copy may be found later.
    pub botkins_has_main_engine: bool,
}

/// What opening the settings found out.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Opened {
    /// The install was in use before this start (the learning policy migrates on it).
    pub loaded_in_use: bool,
    /// The defaults migration waits for the check of a local copy of the Botkins harness.
    pub harness_migration_pending: bool,
}

/// Older snapshots can carry the harness engine on a row or on its model. An engine is never
/// inferred from a model id, session reference, task title, or the current preference.
pub fn migrate_harness_row(row: &mut Map) -> bool {
    let mut changed = false;
    fn migrate(record: &mut Map) -> bool {
        let mut changed = false;
        for field in ["harnessEngine", "harness"] {
            if let Some(id) = record.get(field).and_then(Value::as_str).and_then(normalize_harness_engine)
                && record.get(field).and_then(Value::as_str) != Some(id)
            {
                record.put(field, id);
                changed = true;
            }
        }
        changed
    }
    changed |= migrate(row);
    if let Some(Value::Object(model)) = row.get_mut("model") {
        changed |= migrate(model);
    }
    changed
}

/// Moves the retired "omp" harness of a row, and of its model, to the default. True when it moved.
fn leave_omp(row: &mut Map) -> bool {
    let mut moved = false;
    if row.get("harness").and_then(Value::as_str) == Some("omp") {
        row.put("harness", DEFAULT_HARNESS);
        if row.get("harnessPicked").is_some_and(Value::is_boolean) {
            row.put("harnessPicked", false);
        }
        moved = true;
    }
    if let Some(Value::Object(model)) = row.get_mut("model")
        && model.get("harness").and_then(Value::as_str) == Some("omp")
    {
        model.put("harness", DEFAULT_HARNESS);
        moved = true;
    }
    moved
}

/// A row of the state, as a plain object and back, written only when something changed.
fn migrate_rows(state: &mut State) {
    use bk_state::Doc;
    for task in state.docs(Docs::Tasks).to_vec().iter().enumerate().filter_map(|(at, task)| task.as_object().map(|map| (at, map.clone()))) {
        let (at, mut map) = task;
        if migrate_harness_row(&mut map) {
            state.docs_mut(Docs::Tasks)[at] = Value::Object(map);
        }
    }
    let ids: Vec<String> = state.bots().iter().map(|bot| bot.id.clone()).collect();
    for id in ids {
        let Some(bot) = state.bot(&id) else { continue };
        let mut map = bot.to_map();
        let moved = migrate_harness_row(&mut map) | leave_omp(&mut map);
        if moved && let Some(bot) = state.bot_mut(&id) {
            *bot = Bot::from_map(map);
        }
    }
    let ids: Vec<String> = state.chats().iter().map(|chat| chat.id.clone()).collect();
    for id in ids {
        let Some(chat) = state.chat(&id) else { continue };
        let mut map = chat.to_map();
        let mut moved = migrate_harness_row(&mut map);
        if let Some(Value::Array(schedules)) = map.get_mut("schedules") {
            for schedule in schedules.iter_mut().filter_map(Value::as_object_mut) {
                moved |= migrate_harness_row(schedule);
            }
        }
        moved |= leave_omp(&mut map);
        if moved && let Some(chat) = state.chat_mut(&id) {
            let rows = std::mem::take(&mut chat.messages);
            *chat = Chat::from_map(map);
            chat.messages = rows;
        }
    }
}

fn omp_rows(state: &State) -> bool {
    let omp = |value: &Value| value.text("harness") == Some("omp");
    state.bots().iter().any(|bot| bot.extra.get("harness").is_some_and(omp) || bot.model.as_ref().is_some_and(|model| model.get("harness").is_some_and(omp)))
        || state.chats().iter().any(|chat| {
            chat.extra.get("harness").is_some_and(|held| held.as_str() == Some("omp"))
                || chat.model.as_ref().is_some_and(|model| model.get("harness").is_some_and(omp))
        })
}

/// Opens the settings: the defaults under what was saved, every setting made whole, and the one-time
/// harness migration. Changes the state only when something differs from what is saved.
pub fn open_settings(state: &mut State, opening: &Opening, now: i64) -> Opened {
    let saved = state.settings().as_object().cloned().unwrap_or_default();
    // Whether this install was in use before this start (desktop/learning-policy.mjs migrates on it).
    let loaded_in_use = !opening.is_new && (saved.get("onboarded") == Some(&Value::Bool(true)) || !state.chats().is_empty());
    let saved_value = Value::Object(saved.clone());

    let mut settings = spread(&default_settings(), &saved_value);
    settings.insert("appearance".into(), appearance_field(saved.get("appearance").unwrap_or(&Value::Null)));
    // On a Linux X11 terminal host, enable the built-in Chromium browser by default unless the person explicitly turned it off.
    if opening.native_browser_default && saved.get("nativeBrowserPicked") != Some(&Value::Bool(true)) && saved.get("nativeBrowser") != Some(&Value::Bool(true))
    {
        settings.put("nativeBrowser", true);
    }
    // A new workspace has no default model yet: it becomes the recommended model of the provider the person connects first.
    if opening.is_new {
        settings.put("modelUnset", true);
    }
    // A corrupt snapshot must not become instructions, nor prevent the owner fixing it in Settings.
    let rules = settings.get("orchestrationRules").cloned().unwrap_or(Value::Null);
    match orchestration_rules(&rules, &[], true, None, now) {
        Ok(rules) => settings.put("orchestrationRules", rules),
        Err(error) => {
            tracing::error!(%error, "Invalid saved orchestration rules. Check delegation settings.");
            settings.put("orchestrationRules", Value::Array(Vec::new()));
        }
    }

    let loaded = prefs::resolve_loaded_harness_settings(&saved_value, opening.is_new);
    settings.put("harness", loaded.harness);
    settings.put("harnessPicked", loaded.harness_picked);
    settings.put("harnessEngine", loaded.harness_engine);
    settings.put("harnessEnginePicked", loaded.harness_engine_picked);
    if loaded.defaults_version > 0 {
        settings.put("harnessDefaultsVersion", loaded.defaults_version);
    } else {
        settings.drop_field("harnessDefaultsVersion");
    }
    match loaded.notice {
        Some(notice) => settings.put("harnessMigrationNotice", notice),
        None => settings.drop_field("harnessMigrationNotice"),
    }
    let moved_omp = loaded.omp_migrated | omp_rows(state);
    migrate_rows(state);
    if moved_omp {
        settings.put("ompMigrated", true);
        settings.drop_field("harnessMigrationNotice");
    } else {
        settings.drop_field("ompMigrated");
    }

    let mut pending = false;
    match prefs::harness_defaults_migration_state(&Value::Object(settings.clone())) {
        Migration::Stamp => settings.put("harnessDefaultsVersion", HARNESS_DEFAULTS_VERSION),
        Migration::Migrate => {
            if opening.can_download_botkins {
                prefs::apply_harness_defaults_migration(&mut settings, now);
                if settings.yes("ompMigrated") {
                    settings.drop_field("harnessMigrationNotice");
                }
            } else if opening.botkins_has_main_engine {
                // Botkins is wired without downloads (or on an unbundled platform): check for a verified local copy later.
                pending = true;
            }
        }
        Migration::Done => {}
    }

    // Staying on: a workspace from before the choice has the usual one, and a damaged one too.
    let held = |settings: &Map, key: &str| settings.get(key).cloned();
    let background = background_field(&held(&settings, "background").unwrap_or(Value::Null), None).or_else(|_| background_field(&Value::Null, None));
    settings.put("background", background.unwrap_or_default());
    let quick = quick_chat_field(held(&settings, "quickChat").as_ref(), &default_quick_chat()).unwrap_or_else(|_| default_quick_chat());
    settings.put("quickChat", quick);
    let hold = hold_dictate_field(held(&settings, "holdDictate").as_ref(), &default_hold_dictate()).unwrap_or_else(|_| default_hold_dictate());
    settings.put("holdDictate", hold);
    let dock = saved_dock(settings.get("dock"));
    settings.put("dock", dock);
    // The iMessage and Mail choice made whole: both tools, Off unless saved as a known level.
    settings.put("macTools", mac_tools_field(settings.get("macTools").unwrap_or(&Value::Null)));
    let sync = bk_tools::background::background_sync_field(settings.at("backgroundSync"), &prefs::default_background_sync())
        .unwrap_or_else(|_| prefs::default_background_sync());
    settings.put("backgroundSync", sync);
    let record_types =
        prefs::source_record_types_field(&held(&settings, "sourceRecordTypes").unwrap_or_else(|| json!({})), &prefs::default_source_record_types())
            .unwrap_or_else(|_| prefs::default_source_record_types());
    settings.put("sourceRecordTypes", record_types);
    // A side menu saved by an earlier version gains the places added since.
    let sidebar = prefs::sidebar_field(held(&settings, "sidebar").as_ref(), None).or_else(|_| prefs::sidebar_field(None, None)).unwrap_or_default();
    settings.put("sidebar", sidebar);
    let kept = held(&settings, "chatDisplay")
        .map(|kept| kept.as_object().map_or(kept.clone(), |kept| Value::Object(bk_team::settings_sync::chosen_chat_display(kept))));
    let display =
        bk_team::settings_sync::chat_display_field(kept.as_ref(), None).or_else(|_| bk_team::settings_sync::chat_display_field(None, None)).unwrap_or_default();
    settings.put("chatDisplay", display);
    let carousel = bk_team::settings_sync::carousel_order_field(held(&settings, "carouselOrder").as_ref()).unwrap_or_default();
    settings.put("carouselOrder", carousel);
    let chips = bk_team::settings_sync::chat_chip_order_field(held(&settings, "chatChipOrder").as_ref()).unwrap_or_default();
    settings.put("chatChipOrder", chips);
    let filters = bk_team::task_factory::task_filters_field(held(&settings, "taskFilters").as_ref()).unwrap_or_default();
    settings.put("taskFilters", filters);
    let views = bk_team::settings_sync::usage_views_field(held(&settings, "usageViews").as_ref()).unwrap_or_default();
    settings.put("usageViews", views);
    let prune = workspace_prune_field(held(&settings, "workspacePrune").as_ref(), &default_workspace_prune()).unwrap_or_else(|_| default_workspace_prune());
    settings.put("workspacePrune", prune);
    let zones = bk_talk::time_location::timezones_field(held(&settings, "timezones").as_ref(), &json!({"home": null, "work": null}))
        .map_or_else(|_| json!({"home": null, "work": null}), |zones| zones.to_json());
    settings.put("timezones", zones);
    let timeout = prefs::tool_call_timeout_field(settings.at("toolCallTimeoutMinutes")).unwrap_or_else(|_| TOOL_CALL_TIMEOUT_DEFAULT.into());
    settings.put("toolCallTimeoutMinutes", timeout);
    let resume = prefs::compact_on_resume_field(settings.at("compactOnResumeMinutes")).unwrap_or_else(|_| COMPACT_ON_RESUME_DEFAULT.into());
    settings.put("compactOnResumeMinutes", resume);
    let (auto, keep) = prefs::resolve_compaction_percents(&Value::Object(settings.clone()), None, None)
        .unwrap_or((AUTO_COMPACT_PERCENT_DEFAULT, COMPACT_KEEP_PERCENT_DEFAULT));
    settings.put("autoCompactPercent", auto);
    settings.put("compactKeepPercent", keep);
    // A saved Always or Deferred is kept; a missing or unknown value is Auto. Legacy per-model overrides go.
    settings.put("toolLoading", prefs::tool_loading_field(settings.at("toolLoading")));
    settings.drop_field("modelToolLoading");
    settings.drop_field("upkeepLimit");
    settings.drop_field("upkeepCapUsd");

    let settings = Value::Object(js_order(settings));
    if state.settings() != &settings {
        *state.settings_mut() = settings;
    }
    // Each bot's own learning settings lose the same two limits.
    let learning: Vec<String> = state
        .bots()
        .iter()
        .filter(|bot| bot.extra.get("learning").is_some_and(|held| held.has("upkeepLimit") || held.has("upkeepCapUsd")))
        .map(|bot| bot.id.clone())
        .collect();
    for id in learning {
        if let Some(bot) = state.bot_mut(&id)
            && let Some(Value::Object(held)) = bot.extra.get_mut("learning")
        {
            held.drop_field("upkeepLimit");
            held.drop_field("upkeepCapUsd");
        }
    }
    Opened { loaded_in_use, harness_migration_pending: pending }
}

/// Which model providers are on is the person's choice (Settings › Model providers).
pub fn settle_providers(state: &mut State) {
    let providers = prefs::providers_field(state.settings().at("providers"));
    if state.settings().at("providers") != &providers {
        state.settings_mut().put("providers", providers);
    }
}

/// What an earlier version left off its chats: the turn each message of a side chat belongs to,
/// when a chat was made and last finished, and no unread mark on a routine's chat but for a run that was cut off.
pub fn migrate_chats(state: &mut State) {
    if state.key("turnNamesPass").as_i64() != Some(1) {
        name_turns(state, None).expect("the in-memory repair does no database work");
    }
    state.change_chats(|chat| chat.unread == Some(true) && !is_unread(chat), mark_read);
    date_chats(state);
}

/// How far back a chat is looked at to see whether its messages name their turns: as far as they
/// are in memory anyway.
const RECENT: usize = 6;

/// Run once immediately after opening the store, before it is shared with any feature.
/// An old history can have fewer runs than questions. In that case the latest prompts
/// will still be unnamed after a successful repair and are not a completion marker.
pub fn prepare_history(store: &bk_state::Store) -> bk_base::Result<()> {
    let mut state = store.write();
    if state.key("turnNamesPass").as_i64() != Some(1) {
        name_turns(&mut state, Some(store))?;
        *state.key_mut("turnNamesPass") = json!(1);
    }
    Ok(())
}

fn name_turns(state: &mut State, store: Option<&bk_state::Store>) -> bk_base::Result<()> {
    let answers = |message: &Message| message.extra.truthy("answer") || message.extra.truthy("steeredRunId");
    let unnamed = |message: &Message| message.run_id.as_deref().is_none_or(str::is_empty);
    let mut histories: HashMap<String, Vec<String>> = HashMap::new();
    for chat in state.chats() {
        let recent = chat.messages.since(chat.messages.len().saturating_sub(RECENT));
        let mut recent = recent.filter(|message| message.role == "user" && !answers(message) && !message.extra.truthy("voiceId"));
        if chat.main != Some(true) && recent.any(unnamed) {
            histories.insert(chat.id.clone(), Vec::new());
        }
    }
    if histories.is_empty() {
        return Ok(());
    }
    for run in state.runs().iter().rev() {
        if let Some(names) = histories.get_mut(&run.chat_id) {
            names.push(run.id.clone());
        }
    }
    for (id, history) in histories {
        if history.is_empty() {
            continue;
        }
        let Some(chat) = state.chat_mut(&id) else { continue };
        let mut at = 0usize;
        let mut name = |message: &Message| {
            if answers(message) {
                return (message.run_id.is_some() || message.extra.has("runId")).then_some(None);
            }
            let turn = if message.extra.truthy("voiceId") && unnamed(message) {
                None
            } else {
                at += usize::from(message.role == "user");
                at.checked_sub(1).and_then(|at| history.get(at)).filter(|_| message.run_id.is_none())
            };
            (turn.is_some() || message.extra.has("voiceCaption")).then(|| turn.cloned().or_else(|| message.run_id.clone()))
        };
        if let Some(store) = store {
            store.repair_turn_names(chat, name)?;
        } else {
            // A feature running on its own may hold a state with no database.
            for (index, message) in chat.messages.clone().scan_from(0) {
                if let Some(run) = name(&message)
                    && let Some(message) = chat.messages.get_mut(index)
                {
                    message.extra.drop_field("runId");
                    message.extra.drop_field("voiceCaption");
                    message.run_id = run;
                }
            }
        }
    }
    Ok(())
}

/// `createdAt` and `completedAt` for the chats that have none.
fn date_chats(state: &mut State) {
    let lacking = |chat: &Chat| (chat.created_at.is_none() && !chat.extra.at("createdAt").is_number()) || !chat.extra.at("completedAt").is_number();
    if !state.chats().iter().any(lacking) {
        return;
    }
    let mut runs: HashMap<&str, Vec<&Run>> = HashMap::new();
    for run in state.runs() {
        runs.entry(&run.chat_id).or_default().push(run);
    }
    let dated: Vec<(String, Option<i64>, Option<Value>)> = state
        .chats()
        .iter()
        .filter(|chat| lacking(chat))
        .map(|chat| {
            let mut copy = chat.clone();
            backfill_chat_times(std::slice::from_mut(&mut copy), runs.get(chat.id.as_str()).map_or(&[][..], Vec::as_slice));
            (copy.id, copy.created_at, copy.extra.shift_remove("completedAt"))
        })
        .collect();
    for (id, created, completed) in dated {
        if let Some(chat) = state.chat_mut(&id) {
            chat.created_at = created;
            if let Some(completed) = completed {
                chat.extra.insert("completedAt".into(), completed);
            }
        }
    }
}

/// Every bot is a Botkin: a bot without a look takes the one a phone saved for it in the link's own
/// file (`link_looks`, by bot id), else a character few other bots have. The sections of an older
/// workspace are brought up to the agent-management model first, and every bot has a Main chat for
/// each person it talks with.
pub fn migrate_bots(state: &mut State, link_looks: &Value) {
    migrate_agents(state);
    migrate_main_chats(state);
    migrate_looks(state, link_looks);
}

/// Whether the state is of a workspace that was never used: it has no settings, no bots, no chats and no runs.
pub fn is_new(state: &State) -> bool {
    state.settings().is_null() && state.bots().is_empty() && state.chats().is_empty() && state.runs().is_empty()
}
