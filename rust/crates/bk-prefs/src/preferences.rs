//! What the person can set, with each setting's limits and its usual value (desktop/preferences.mjs).
//!
//! Settings are one JSON object. [`change_settings`] checks a patch the way the JavaScript host does,
//! in the order the patch names its keys, so a bad value gives the same sentence.

use std::sync::LazyLock;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse};

use crate::{
    extra_fields::{
        AUTO_SUMMARIZE_DEFAULT, DEFAULT_HARNESS, EARLIER_DEFAULT_HARNESS, HARNESSES, RuleAuthor, auto_summarize_field, default_hold_dictate, default_proactive,
        default_workspace_prune, harness_field, hold_dictate_field, max_changes_field, orchestration_rules, proactive_field, validate_extra_chromium_args,
        workspace_prune_field,
    },
    quick_chat::{default_quick_chat, quick_chat_field},
    startup::background_field,
    util::{coerced, entries, given, hex_color, in_range, integer, plain, spread},
};

/// The model meter's choices (Settings › General › Advanced).
pub const MODEL_METER_VALUES: [&str; 3] = ["auto", "on", "off"];
/// Whether continuity prompt parts are used.
pub const CONTINUITY_PARTS_VALUES: [&str; 2] = ["on", "off"];
/// Only the earlier move to Botkins changes defaults. Renaming values must not rerun it.
pub const HARNESS_DEFAULTS_VERSION: i64 = 1;
/// What the person is told when the default harness moved.
pub const HARNESS_MIGRATION_NOTICE: &str = "The Botkins harness is now the default. You can switch back in Settings > Harness.";
/// The usual choices of tool loading.
pub use bk_tools::search::{DEFAULT_TOOL_LOADING, TOOL_LOADING_VALUES, tool_loading_field};

pub use bk_models::engines::{DEFAULT_HARNESS_ENGINE, HARNESS_ENGINE_VALUES, LEGACY_HARNESS_ENGINE, normalize_harness_engine};

// ── harness and engine on load ──────────────────────────────────────────────────────────────────

/// A saved harness migration notice made whole, or nothing when it is absent or malformed.
pub fn valid_harness_migration_notice(value: &Value) -> Option<Value> {
    if !plain(value) {
        return None;
    }
    let version = integer(value.at("version")).filter(|version| *version > 0)?;
    let mut out = Map::new();
    out.put("version", version);
    for key in ["fromHarness", "fromEngine", "toHarness", "toEngine"] {
        let Some(raw) = value.text(key) else { continue };
        let kept = if key.ends_with("Engine") { normalize_harness_engine(raw).unwrap_or(raw) } else { raw };
        out.put(key, kept);
    }
    if let Some(at) = value.at("at").as_f64().filter(|at| at.is_finite()) {
        out.insert("at".into(), bk_base::json::number(at));
    }
    Some(Value::Object(out))
}

/// A workspace's harness and engine settings as they are on load.
#[derive(Clone, Debug, PartialEq)]
pub struct LoadedHarness {
    pub harness: &'static str,
    pub harness_picked: bool,
    pub harness_engine: &'static str,
    pub harness_engine_picked: bool,
    pub defaults_version: i64,
    pub notice: Option<Value>,
    /// The retired OMP harness was moved to Botkins.
    pub omp_migrated: bool,
}

/// Normalizes a workspace's harness and engine settings on load, before the defaults migration runs.
///
/// A new workspace starts on Botkins with both pick flags false and the current defaults version. An
/// existing one infers legacy pick flags: a saved harness other than "copilot" counts as picked, and
/// a saved engine selection is honored rather than silently promoted.
pub fn resolve_loaded_harness_settings(saved: &Value, is_new: bool) -> LoadedHarness {
    if is_new {
        return LoadedHarness {
            harness: DEFAULT_HARNESS,
            harness_picked: false,
            harness_engine: DEFAULT_HARNESS_ENGINE,
            harness_engine_picked: false,
            defaults_version: HARNESS_DEFAULTS_VERSION,
            notice: None,
            omp_migrated: false,
        };
    }
    let saved_version = integer(saved.at("harnessDefaultsVersion")).filter(|version| *version >= 0).unwrap_or(0);
    let saved_engine = saved.text("harnessEngine").and_then(normalize_harness_engine);
    // A partial snapshot may contain only the built-in selection. An explicit standalone provider
    // always takes precedence over the inactive engine setting.
    let saved_harness = if saved.at("harness").is_null() { saved_engine.map(|_| Value::from(DEFAULT_HARNESS)) } else { Some(saved.at("harness").clone()) };
    let harness_engine_picked = saved.flag("harnessEnginePicked").unwrap_or(saved_engine.is_some());
    let saved_harness_text = saved_harness.as_ref().and_then(Value::as_str);
    if saved_harness_text == Some("omp") {
        let engine = if harness_engine_picked && saved_engine.is_some() {
            saved_engine.unwrap_or(DEFAULT_HARNESS_ENGINE)
        } else if saved_version < HARNESS_DEFAULTS_VERSION {
            LEGACY_HARNESS_ENGINE
        } else {
            DEFAULT_HARNESS_ENGINE
        };
        return LoadedHarness {
            harness: DEFAULT_HARNESS,
            harness_picked: false,
            harness_engine: engine,
            harness_engine_picked,
            defaults_version: saved_version,
            notice: None,
            omp_migrated: true,
        };
    }
    let known = saved_harness_text.filter(|text| HARNESSES.contains(text) && *text != "copilot");
    let harness_picked = saved.flag("harnessPicked").unwrap_or(known.is_some());
    let harness: &'static str = if harness_picked {
        harness_field(saved_harness.as_ref().unwrap_or(&Value::Null))
    } else {
        known.and_then(|text| HARNESSES.iter().copied().find(|id| *id == text)).unwrap_or(EARLIER_DEFAULT_HARNESS)
    };
    // Deliberate non-Botkins workspaces keep whatever engine they saved. Before v1, unpicked
    // workspaces without a saved engine ran on Botkins legacy.
    let keep_earlier_engine = saved_version < HARNESS_DEFAULTS_VERSION && !(harness_picked && harness != DEFAULT_HARNESS);
    let harness_engine = saved_engine.unwrap_or(if keep_earlier_engine { LEGACY_HARNESS_ENGINE } else { DEFAULT_HARNESS_ENGINE });
    // A pre-v1 file with a saved engine alias must not trigger a second migration on this load.
    let renamed = harness == DEFAULT_HARNESS && saved_engine.is_some_and(|engine| saved.text("harnessEngine") != Some(engine));
    LoadedHarness {
        harness,
        harness_picked,
        harness_engine,
        harness_engine_picked,
        defaults_version: if renamed { saved_version.max(1) } else { saved_version },
        notice: valid_harness_migration_notice(saved.at("harnessMigrationNotice")),
        omp_migrated: saved.yes("ompMigrated"),
    }
}

/// What the one-time harness defaults migration should do for settings that are already normalized.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Migration {
    /// Already at or beyond [`HARNESS_DEFAULTS_VERSION`].
    Done,
    /// A deliberate choice, or already on Botkins: advance the version without moving or showing a notice.
    Stamp,
    /// A defaulted workspace, eligible to move to Botkins once it is available on this platform.
    Migrate,
}

/// Decides what the v1 harness and engine defaults migration does for `settings`.
pub fn harness_defaults_migration_state(settings: &Value) -> Migration {
    let version = integer(settings.at("harnessDefaultsVersion")).unwrap_or(0);
    if version >= HARNESS_DEFAULTS_VERSION {
        return Migration::Done;
    }
    let harness = harness_field(settings.at("harness"));
    let picked = settings.yes("harnessPicked");
    let engine = settings.text("harnessEngine").and_then(normalize_harness_engine).unwrap_or(LEGACY_HARNESS_ENGINE);
    let engine_picked = settings.yes("harnessEnginePicked");
    if picked && harness != DEFAULT_HARNESS {
        return Migration::Stamp;
    }
    if harness == DEFAULT_HARNESS {
        return if engine == DEFAULT_HARNESS_ENGINE || engine_picked { Migration::Stamp } else { Migration::Migrate };
    }
    Migration::Migrate
}

/// Applies the one-time v1 defaults migration once the Botkins harness is available. Records the
/// notice only when the workspace actually moved, and says whether it did.
pub fn apply_harness_defaults_migration(settings: &mut Map, now: i64) -> bool {
    // A field the settings never had is `undefined` in the notice, which is left out of what is saved.
    let from_harness = settings.get("harness").cloned();
    let from_engine = settings.get("harnessEngine").cloned();
    settings.put("harness", DEFAULT_HARNESS);
    if !settings.yes("harnessEnginePicked") {
        settings.put("harnessEngine", DEFAULT_HARNESS_ENGINE);
    }
    settings.put("harnessDefaultsVersion", HARNESS_DEFAULTS_VERSION);
    let moved = from_harness.as_ref() != settings.get("harness") || from_engine.as_ref() != settings.get("harnessEngine");
    if moved && settings.text("harness") == Some(DEFAULT_HARNESS) && settings.text("harnessEngine") == Some(DEFAULT_HARNESS_ENGINE) {
        let mut notice = json!({"version": HARNESS_DEFAULTS_VERSION});
        notice.set("fromHarness", from_harness);
        notice.set("fromEngine", from_engine);
        notice.put("toHarness", DEFAULT_HARNESS);
        notice.put("toEngine", DEFAULT_HARNESS_ENGINE);
        notice.put("at", now);
        settings.put("harnessMigrationNotice", notice);
    }
    moved
}

// ── the look of the app ─────────────────────────────────────────────────────────────────────────

/// The app's themes and fonts (desktop/themes.json, the same file as the phone app's).
pub struct Themes {
    raw: Value,
    /// Theme ids.
    pub theme_ids: Vec<String>,
    /// Font ids.
    pub font_ids: Vec<String>,
    /// The theme worn until the person picks one.
    pub default_theme: String,
    /// The font worn until the person picks one.
    pub default_font: String,
}

/// The app's themes.
pub static THEMES: LazyLock<Themes> = LazyLock::new(|| {
    let raw: Value = serde_json::from_str(include_str!("data/themes.json")).unwrap_or(Value::Null);
    let ids = |key: &str| raw.at(key).as_array().map(|list| list.iter().filter_map(|item| item.text("id")).map(str::to_owned).collect()).unwrap_or_default();
    Themes {
        theme_ids: ids("themes"),
        font_ids: ids("fonts"),
        default_theme: raw.text("default").unwrap_or("ink").to_owned(),
        default_font: raw.text("defaultFont").unwrap_or("system").to_owned(),
        raw,
    }
});

impl Themes {
    /// Whether this is the id of a theme.
    pub fn has_theme(&self, value: &Value) -> bool {
        value.as_str().is_some_and(|id| self.theme_ids.iter().any(|known| known == id))
    }

    fn has_font(&self, value: &Value) -> bool {
        value.as_str().is_some_and(|id| self.font_ids.iter().any(|known| known == id))
    }
}

/// The text sizes.
pub const TEXT_SIZES: [&str; 4] = ["small", "default", "large", "larger"];
/// The backdrops behind the glass.
pub const BACKDROPS: [&str; 4] = ["clean", "mesh", "botkins", "grid"];
/// The thinking styles.
pub use bk_team::settings_sync::{OLD_THINKING_STYLES, THINKING_STYLES};
/// The backdrop worn until the person picks one.
pub const DEFAULT_BACKDROP: &str = "clean";
/// How agent messages show.
pub const AGENT_MESSAGE_MODES: [&str; 2] = ["canvas", "bubbles"];
/// How agent messages show until the person picks.
pub const DEFAULT_AGENT_MESSAGES: &str = "canvas";

// The theme everyone had before Ink became the usual one. It was saved for everyone, so by itself it
// doesn't show that a person chose it. The same holds for the font everyone had before the system's own.
const OLD_DEFAULT: &str = "botkins";
const OLD_DEFAULT_FONT: &str = "botkins";
// Background presets from before themes, by the theme nearest to each.
const LIGHT_BACKGROUNDS: [(&str, Option<&str>); 3] = [("cream", None), ("paper", Some("paper")), ("sage", Some("fern"))];
const DARK_BACKGROUNDS: [(&str, Option<&str>); 3] = [("charcoal", None), ("midnight", Some("bluebell")), ("forest", Some("fern"))];

fn background_of(list: &'static [(&'static str, Option<&'static str>)], value: &Value) -> Option<Option<&'static str>> {
    let key = coerced(value);
    list.iter().find(|(name, _)| *name == key).map(|(_, theme)| *theme)
}

fn is_contrast(value: &Value) -> bool {
    in_range(value, 0, 100)
}

fn is_bubble(value: &Value) -> bool {
    value.as_str() == Some("theme") || hex_color_text(value)
}

/// `/^#[0-9a-f]{6}$/i.test(value)`: the test makes text of what it is given.
fn hex_color_text(value: &Value) -> bool {
    hex_color(&Value::String(coerced(value)))
}

fn default_appearance() -> Value {
    json!({
        "theme": "system",
        "colorTheme": "ink",
        "themePicked": false,
        "darkColorTheme": null,
        "contrast": 0,
        "textSize": "default",
        "backdrop": "clean",
        "thinkingStyle": "bands",
        "font": "system",
        "fontPicked": false,
        "bubble": "theme",
        "agentMessages": DEFAULT_AGENT_MESSAGES,
        "agentBubble": "theme",
        "avatarAnimations": true,
        "lightBackground": "cream",
        "darkBackground": "charcoal",
    })
}

fn one_of(list: &[&str], value: &Value) -> bool {
    value.as_str().is_some_and(|text| list.contains(&text))
}

/// A saved appearance made whole.
///
/// The theme is the one the person picked, and Ink until they pick one, as on the phone. A pick is
/// recorded in `themePicked`. An appearance saved before that counts as a pick when it names a theme
/// other than the old usual one, or (before themes) a background preset other than the usual: the
/// light preset decides, else the dark one. The old preset names stay in the file, where an earlier
/// version still reads them.
pub fn appearance_field(saved: &Value) -> Value {
    let empty = json!({});
    let value = if plain(saved) { saved } else { &empty };
    let mut appearance = spread(&default_appearance(), value);
    let get = |map: &Map, key: &str| map.at(key).clone();
    if !one_of(&["system", "light", "dark"], &get(&appearance, "theme")) {
        appearance.put("theme", "system");
    }
    if background_of(&LIGHT_BACKGROUNDS, appearance.at("lightBackground")).is_none() {
        appearance.put("lightBackground", "cream");
    }
    if background_of(&DARK_BACKGROUNDS, appearance.at("darkBackground")).is_none() {
        appearance.put("darkBackground", "charcoal");
    }
    let named = if THEMES.has_theme(value.at("colorTheme")) { value.text("colorTheme") } else { None };
    let preset = background_of(&LIGHT_BACKGROUNDS, appearance.at("lightBackground"))
        .flatten()
        .or_else(|| background_of(&DARK_BACKGROUNDS, appearance.at("darkBackground")).flatten());
    // Said outright (true or false), `themePicked` decides. Only a file from before it was kept is read for signs of a pick.
    let picked: Option<&str> = match value.at("themePicked") {
        Value::Bool(true) => named.or(preset),
        Value::Bool(false) => None,
        _ => match named {
            Some(named) => (named != OLD_DEFAULT).then_some(named),
            None => preset,
        },
    };
    appearance.put("colorTheme", picked.unwrap_or(&THEMES.default_theme));
    appearance.put("themePicked", picked.is_some());
    // A theme for dark mode only, or null for the one theme in both.
    appearance.put("darkColorTheme", if THEMES.has_theme(value.at("darkColorTheme")) { value.at("darkColorTheme").clone() } else { Value::Null });
    if !is_contrast(appearance.at("contrast")) {
        appearance.put("contrast", 0);
    }
    if !one_of(&TEXT_SIZES, appearance.at("textSize")) {
        appearance.put("textSize", "default");
    }
    if !one_of(&BACKDROPS, appearance.at("backdrop")) {
        appearance.put("backdrop", DEFAULT_BACKDROP);
    }
    if !one_of(&THINKING_STYLES, appearance.at("thinkingStyle")) {
        appearance.put("thinkingStyle", "bands");
    }
    // The font works the same way, in `fontPicked`: the system's face until the person picks one.
    let font = if THEMES.has_font(value.at("font")) { value.text("font") } else { None };
    let font_pick = font.filter(|font| value.yes("fontPicked") || (*font != OLD_DEFAULT_FONT && !(value.no("fontPicked") && *font == THEMES.default_font)));
    appearance.put("font", font_pick.unwrap_or(&THEMES.default_font));
    appearance.put("fontPicked", font_pick.is_some());
    if !is_bubble(appearance.at("bubble")) {
        appearance.put("bubble", "theme");
    }
    if !one_of(&AGENT_MESSAGE_MODES, appearance.at("agentMessages")) {
        appearance.put("agentMessages", DEFAULT_AGENT_MESSAGES);
    }
    if !is_bubble(appearance.at("agentBubble")) {
        appearance.put("agentBubble", "theme");
    }
    if !appearance.at("avatarAnimations").is_boolean() {
        appearance.put("avatarAnimations", true);
    }
    Value::Object(appearance)
}

/// The window's color before its page has drawn: the canvas of the theme light or dark mode wears.
pub fn canvas_color(appearance: &Value, dark: bool) -> String {
    let id = if dark { appearance.text("darkColorTheme").filter(|id| !id.is_empty()) } else { None }.or_else(|| appearance.text("colorTheme"));
    let themes = THEMES.raw.list("themes");
    let theme =
        themes.iter().find(|theme| theme.text("id") == id).or_else(|| themes.iter().find(|theme| theme.text("id") == Some(THEMES.default_theme.as_str())));
    theme.map(|theme| theme.at(if dark { "dark" } else { "light" })).and_then(|mode| mode.text("canvas")).unwrap_or_default().to_owned()
}

// ── the side menu ───────────────────────────────────────────────────────────────────────────────

/// Every place the side menu can hold, in the usual order.
pub const SIDEBAR: [&str; 12] = ["Home", "Today", "Chats", "Work", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Market", "Activity", "Usage"];
/// Default desktop pins. A saved hidden list always wins, including an empty one.
pub const SIDEBAR_USUAL: [&str; 6] = ["Home", "Chats", "Work", "Projects", "Tasks", "Spaces"];
/// The six places of a side menu from before places could be taken off it.
const SIDEBAR_BEFORE: [&str; 6] = ["Home", "Today", "Chats", "Work", "Wiki", "Market"];

fn places<'a>(list: impl IntoIterator<Item = &'a str>) -> Vec<&'static str> {
    let mut out: Vec<&'static str> = Vec::new();
    for item in list {
        if let Some(place) = SIDEBAR.iter().copied().find(|place| *place == item)
            && !out.contains(&place)
        {
            out.push(place);
        }
    }
    out
}

fn texts_of(value: &Value) -> Vec<&str> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).collect()
}

/// The places off the menu for a setting saved before `hidden` was kept. A person who had put the six
/// places in their own order keeps all six on the menu; one who never did gets today's menu.
fn hidden_before(order: &Value) -> Vec<&'static str> {
    let six: Vec<&str> = places(texts_of(order)).into_iter().filter(|item| SIDEBAR_BEFORE.contains(item)).collect();
    let whole: Vec<&str> = six.iter().copied().chain(SIDEBAR_BEFORE.iter().copied().filter(|item| !six.contains(item))).collect();
    let kept: Vec<&str> = if whole == SIDEBAR_BEFORE { SIDEBAR_USUAL.to_vec() } else { SIDEBAR_BEFORE.iter().copied().chain(["Spaces"]).collect() };
    SIDEBAR.iter().copied().filter(|item| !kept.contains(item)).collect()
}

/// A side menu setting made whole: every known place once, in the given order (places it doesn't name
/// keep their usual position after the named ones), the places kept off the menu, and whether the menu
/// is collapsed to icons. `picked` says the person chose open or collapsed themselves.
///
/// `value` is nothing, or null, for the usual menu. `current` is what the menu is now; nothing is the
/// usual order, with nothing known of hidden places.
pub fn sidebar_field(value: Option<&Value>, current: Option<&Value>) -> Result<Value> {
    let empty = json!({});
    let value = value.filter(|value| !value.is_null()).unwrap_or(&empty);
    if !plain(value) {
        refuse!("Invalid side menu setting");
    }
    let usual = json!({"order": SIDEBAR, "collapsed": false});
    let current = current.unwrap_or(&usual);
    let list = |items: &Value, what: &str| -> Result<Value> {
        let ok = items.as_array().is_some_and(|items| items.len() <= 50 && items.iter().all(Value::is_string));
        if !ok {
            refuse!("Invalid side menu {what}");
        }
        Ok(items.clone())
    };
    let order = if value.has("order") { list(value.at("order"), "order")? } else { current.at("order").clone() };
    let hidden = if value.has("hidden") { list(value.at("hidden"), "places")? } else { current.at("hidden").clone() };
    if value.has("collapsed") && !value.at("collapsed").is_boolean() {
        refuse!("Choose whether the side menu is collapsed");
    }
    if value.has("picked") && !value.at("picked").is_boolean() {
        refuse!("Invalid side menu setting");
    }
    let picked = value.flag("picked").unwrap_or(current.yes("picked"));
    let named = places(texts_of(&order));
    let order_out: Vec<&str> = named.iter().copied().chain(SIDEBAR.iter().copied().filter(|item| !named.contains(item))).collect();
    let hidden_out: Vec<&str> =
        if hidden.is_array() { SIDEBAR.iter().copied().filter(|item| texts_of(&hidden).contains(item)).collect() } else { hidden_before(&order) };
    let collapsed = if picked { value.flag("collapsed").unwrap_or_else(|| bk_base::json::truthy(current.at("collapsed"))) } else { false };
    let mut out = Map::new();
    out.put("order", order_out);
    out.put("hidden", hidden_out);
    out.put("collapsed", collapsed);
    if picked {
        out.put("picked", true);
    }
    Ok(Value::Object(out))
}

/// The saved model provider switches made whole: `{ [id]: { enabled } }`, and nothing else.
pub fn providers_field(value: &Value) -> Value {
    let mut out = Map::new();
    if !plain(value) {
        return Value::Object(out);
    }
    for (id, entry) in entries(value) {
        let valid_id = (1..=60).contains(&js::len(&id)) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-');
        if valid_id && let Some(enabled) = entry.flag("enabled") {
            out.insert(id, json!({"enabled": enabled}));
        }
    }
    Value::Object(js_order(out))
}

/// An object as JavaScript lists its keys: whole-number keys first, ascending, then the others in
/// the order they were added.
pub fn js_order(map: Map) -> Map {
    let index = |key: &str| key.parse::<u32>().ok().filter(|number| *number < u32::MAX && number.to_string() == key);
    let mut numbered: Vec<(u32, String, Value)> = Vec::new();
    let mut named: Vec<(String, Value)> = Vec::new();
    for (key, value) in map {
        match index(&key) {
            Some(number) => numbered.push((number, key, value)),
            None => named.push((key, value)),
        }
    }
    numbered.sort_by_key(|(number, _, _)| *number);
    numbered.into_iter().map(|(_, key, value)| (key, value)).chain(named).collect()
}

// ── limits ──────────────────────────────────────────────────────────────────────────────────────

/// Default tool-call time limit in minutes (0 = off).
pub const TOOL_CALL_TIMEOUT_DEFAULT: i64 = 15;
/// The longest tool-call time limit.
pub const TOOL_CALL_TIMEOUT_MAX: i64 = 240;

/// Checks `settings.toolCallTimeoutMinutes`: 0 (off) or a whole number 1 to 240.
pub fn tool_call_timeout_field(value: &Value) -> Result<Value> {
    if integer(value) == Some(0) {
        return Ok(0.into());
    }
    match integer(value).filter(|minutes| (1..=TOOL_CALL_TIMEOUT_MAX).contains(minutes)) {
        Some(minutes) => Ok(minutes.into()),
        None => refuse!("Choose off, or 1 to {TOOL_CALL_TIMEOUT_MAX} minutes."),
    }
}

/// Default idle window for compact-on-resume in minutes (0 = off).
pub const COMPACT_ON_RESUME_DEFAULT: i64 = 60;
const COMPACT_ON_RESUME_MIN: i64 = 5;
const COMPACT_ON_RESUME_MAX: i64 = 1440;

/// Checks `settings.compactOnResumeMinutes`: 0 (off) or a whole number 5 to 1440.
pub fn compact_on_resume_field(value: &Value) -> Result<Value> {
    if integer(value) == Some(0) {
        return Ok(0.into());
    }
    match integer(value).filter(|minutes| (COMPACT_ON_RESUME_MIN..=COMPACT_ON_RESUME_MAX).contains(minutes)) {
        Some(minutes) => Ok(minutes.into()),
        None => refuse!("Choose off, or {COMPACT_ON_RESUME_MIN} to {COMPACT_ON_RESUME_MAX} minutes."),
    }
}

/// Auto-compaction trigger threshold (% of the context window).
pub const AUTO_COMPACT_PERCENT_DEFAULT: i64 = 50;
const AUTO_COMPACT_PERCENT_MIN: i64 = 25;
const AUTO_COMPACT_PERCENT_MAX: i64 = 95;
/// The retention floor (% kept verbatim).
pub const COMPACT_KEEP_PERCENT_DEFAULT: i64 = 20;
const COMPACT_KEEP_PERCENT_MIN: i64 = 5;
const COMPACT_KEEP_PERCENT_MAX: i64 = 50;
const COMPACT_MIN_GAP_PERCENT: i64 = 10;

/// Checks `settings.autoCompactPercent`: a whole number 25 to 95.
pub fn auto_compact_percent_field(value: &Value) -> Result<i64> {
    match integer(value).filter(|percent| (AUTO_COMPACT_PERCENT_MIN..=AUTO_COMPACT_PERCENT_MAX).contains(percent)) {
        Some(percent) => Ok(percent),
        None => refuse!("Auto-compaction threshold must be a whole percentage from {AUTO_COMPACT_PERCENT_MIN}% to {AUTO_COMPACT_PERCENT_MAX}%."),
    }
}

/// Checks `settings.compactKeepPercent`: a whole number 5 to 50.
pub fn compact_keep_percent_field(value: &Value) -> Result<i64> {
    match integer(value).filter(|percent| (COMPACT_KEEP_PERCENT_MIN..=COMPACT_KEEP_PERCENT_MAX).contains(percent)) {
        Some(percent) => Ok(percent),
        None => refuse!("Compaction retention floor must be a whole percentage from {COMPACT_KEEP_PERCENT_MIN}% to {COMPACT_KEEP_PERCENT_MAX}%."),
    }
}

/// Keeps the retention floor at least 10 points below the auto-compaction trigger.
///
/// `auto` and `keep` are the patch's values when it names them (null counts as named).
pub fn resolve_compaction_percents(settings: &Value, auto: Option<&Value>, keep: Option<&Value>) -> Result<(i64, i64)> {
    let trigger = match auto {
        Some(value) => auto_compact_percent_field(value)?,
        None => integer(settings.at("autoCompactPercent")).unwrap_or(AUTO_COMPACT_PERCENT_DEFAULT),
    };
    let mut kept = match keep {
        Some(value) => compact_keep_percent_field(value)?,
        None => integer(settings.at("compactKeepPercent")).unwrap_or(COMPACT_KEEP_PERCENT_DEFAULT),
    };
    if kept > trigger - COMPACT_MIN_GAP_PERCENT {
        if keep.is_some() && auto.is_none() {
            refuse!("Retention floor must be at least {COMPACT_MIN_GAP_PERCENT}% below the auto-compaction threshold ({trigger}%).");
        }
        kept = COMPACT_KEEP_PERCENT_MIN.max(trigger - COMPACT_MIN_GAP_PERCENT);
    }
    Ok((trigger, kept))
}

/// What `settings.sourceRecordTypes` is when nothing was chosen.
pub use bk_tools::background::{default_background_sync, default_source_record_types, source_record_types_field};

// ── the usual settings ──────────────────────────────────────────────────────────────────────────

/// The settings of a workspace that has none, in the order the JavaScript host lists them.
pub fn default_settings() -> Value {
    let sidebar_hidden: Vec<&str> = SIDEBAR.iter().copied().filter(|item| !SIDEBAR_USUAL.contains(item)).collect();
    json!({
        "model": {"model": "auto"},
        "orchestrationRules": [],
        "appearance": default_appearance(),
        "foldTools": true,
        "showThinking": true,
        "foldThinking": true,
        "showUpdates": true,
        "linkPreviews": true,
        "readAloud": false,
        "showRoutineChats": false,
        "onboarded": false,
        "approval": "ask",
        "access": {"allBots": true},
        "teamwork": true,
        "selfImprovement": true,
        "upkeep": true,
        "continuityShare": "off",
        "continuityParts": "on",
        "computerUse": false,
        "realtimeComputerUse": false,
        "nativeBrowser": false,
        "nativeBrowserDisplay": "auto",
        "nativeBrowserPersist": true,
        "nativeBrowserArgs": "",
        "deviceSimulators": false,
        "deviceSimulatorAgentControl": false,
        "tasksCreatorReviewExisting": false,
        "longPromptCache": true,
        "toolCallTimeoutMinutes": TOOL_CALL_TIMEOUT_DEFAULT,
        "compactOnResumeMinutes": COMPACT_ON_RESUME_DEFAULT,
        "autoCompactPercent": AUTO_COMPACT_PERCENT_DEFAULT,
        "compactKeepPercent": COMPACT_KEEP_PERCENT_DEFAULT,
        "autoSummarize": AUTO_SUMMARIZE_DEFAULT,
        "sidebar": {"order": SIDEBAR, "hidden": sidebar_hidden, "collapsed": false},
        "chatDisplay": bk_team::settings_sync::default_chat_display(),
        "carouselOrder": [],
        "usageViews": [],
        "chatChipOrder": [],
        "taskFilters": [],
        "macTools": {"imessage": "off", "mail": "off"},
        "backgroundSync": default_background_sync(),
        "sourceRecordTypes": default_source_record_types(),
        "timezones": {"home": null, "work": null},
        "harness": DEFAULT_HARNESS,
        "claudeArtifactModel": "haiku",
        "background": {"keepRunning": true, "runAtStartup": false},
        "quickChat": default_quick_chat(),
        "holdDictate": default_hold_dictate(),
        "providers": {},
        "proactive": default_proactive(),
        "workspacePrune": default_workspace_prune(),
        "toolLoading": DEFAULT_TOOL_LOADING,
        "modelMeter": "auto",
        "harnessEngine": DEFAULT_HARNESS_ENGINE,
        "codeMode": false,
        "cacheWarming": false,
        "clarify": ["missing"],
        "clarificationInstructions": "",
        "notifications": {
            "replies": true,
            "routines": true,
            "requests": true,
            "reminders": true,
            "goalLetters": false,
            "quietHours": {"enabled": false, "from": "22:00", "to": "07:00"},
            "bots": {"mode": "all", "ids": []},
            "mutedBots": [],
        },
    })
}

/// What a bot is told to ask about, by scenario.
pub const CLARIFICATION_PROMPTS: [(&str, &str); 3] = [
    ("missing", "When a required detail is missing or a request has multiple materially different interpretations, ask the user to clarify."),
    ("choices", "Ask the user to choose when a significant design or implementation tradeoff depends on their preference."),
    ("changes", "Ask before making a consequential or difficult-to-reverse change."),
];

/// What a bot is told when approvals are set to approve everything. Said gently: a prompt that spells
/// out how to reach the person makes a model reach for them all the time.
pub const AUTONOMY_GUIDANCE: &str = "\n\n## Working on your own\nThe person has approved everything and may not be around to answer. Keep working until the task is done: decide instead of asking, make reasonable assumptions and say what you assumed, and when one approach fails, try another before calling it impossible. Ask only in the situations listed below, if any.";

fn clarification_prompt(key: &str) -> Option<&'static str> {
    CLARIFICATION_PROMPTS.iter().find(|(name, _)| *name == key).map(|(_, text)| *text)
}

/// When bots ask the person. `autonomous` (approvals set to approve everything) drops the stock
/// "missing detail" and "choices" prompts so a bot decides instead; a stock "changes" prompt and the
/// person's own written situations still hold, since the person chose those.
pub fn clarification_message(settings: &Value, autonomous: bool) -> String {
    let mut lines: Vec<String> = settings
        .list("clarify")
        .iter()
        .filter(|key| !autonomous || key.as_str() == Some("changes"))
        .filter_map(|key| key.as_str().and_then(clarification_prompt))
        .map(str::to_owned)
        .collect();
    if let Some(own) = settings.filled("clarificationInstructions") {
        lines.push(own.to_owned());
    }
    if lines.is_empty() {
        return String::new();
    }
    // Said without naming one program's tool: the Copilot runtime has ask_user, Claude Code and Codex have their own.
    format!(
        "\nAsk the person a question, with your tool for asking them (ask_user where you have it), in these situations:\n{}\nWhen the person needs context to decide (what you found, trade-offs, a recommendation) or you have several related questions, use ask_person where you have it: a short summary, options with descriptions and one marked recommended, and folded context.",
        lines.join("\n")
    )
}

// ── changing settings ───────────────────────────────────────────────────────────────────────────

fn boolean(value: &Value, refusal: &str) -> Result<Value> {
    if value.is_boolean() { Ok(value.clone()) } else { Err(Error::new(refusal)) }
}

const NOTIFICATION_KEYS: [&str; 8] = ["replies", "routines", "requests", "reminders", "goalLetters", "quietHours", "bots", "mutedBots"];

fn clock_ok(value: &Value) -> bool {
    let text = coerced(value);
    let b = text.as_bytes();
    b.len() == 5
        && b[2] == b':'
        && matches!(b[0], b'0' | b'1' | b'2')
        && b[1].is_ascii_digit()
        && (b[0] != b'2' || b[1] <= b'3')
        && (b'0'..=b'5').contains(&b[3])
        && b[4].is_ascii_digit()
}

/// A list of ids as the notification settings keep them: trimmed, without repeats, each 1 to 128
/// characters without a NUL, at most 200. Nothing when it isn't one.
fn clean_ids(value: &Value) -> Option<Vec<Value>> {
    let items = value.as_array()?;
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let id = js::trim(item.as_str()?);
        if id.is_empty() || js::len(id) > 128 || id.contains('\0') {
            return None;
        }
        if !out.iter().any(|seen| seen == id) {
            out.push(id.to_owned());
        }
        if out.len() > 200 {
            return None;
        }
    }
    Some(out.into_iter().map(Value::from).collect())
}

fn notifications(settings: &Value, value: &Value) -> Result<Value> {
    let invalid = || Error::new("Invalid notification setting");
    let defaults = default_settings();
    let current = if settings.at("notifications").is_null() { defaults.at("notifications").clone() } else { settings.at("notifications").clone() };
    let empty_list = value.as_array().is_some_and(Vec::is_empty);
    if !(value.is_object() || empty_list) {
        return Err(invalid());
    }
    let mut merged = spread(&current, value);
    // `{ ...current.quietHours, ...value?.quietHours }`: only an object adds fields.
    let quiet = Value::Object(spread(current.at("quietHours"), value.at("quietHours")));
    merged.put("quietHours", quiet.clone());
    let n = Value::Object(merged);
    let bad = n.as_object().is_some_and(|map| map.keys().any(|key| !NOTIFICATION_KEYS.contains(&key.as_str())))
        || ["replies", "routines", "requests"].iter().any(|key| !n.at(key).is_boolean())
        || (n.has("reminders") && !n.at("reminders").is_boolean())
        || (n.has("goalLetters") && !n.at("goalLetters").is_boolean())
        || !quiet.at("enabled").is_boolean()
        || !clock_ok(quiet.at("from"))
        || !clock_ok(quiet.at("to"));
    if bad {
        return Err(invalid());
    }
    let mut bots = if current.at("bots").is_null() { json!({"mode": "all", "ids": []}) } else { current.at("bots").clone() };
    if let Some(given_bots) = given(value, "bots") {
        if !plain(given_bots) {
            return Err(invalid());
        }
        let mode = if given_bots.has("mode") {
            given_bots.at("mode").clone()
        } else if bots.at("mode").is_null() {
            "all".into()
        } else {
            bots.at("mode").clone()
        };
        if mode.as_str() != Some("all") && mode.as_str() != Some("only") {
            return Err(invalid());
        }
        let ids_raw = if given_bots.has("ids") {
            given_bots.at("ids").clone()
        } else if bots.at("ids").is_null() {
            json!([])
        } else {
            bots.at("ids").clone()
        };
        let ids = clean_ids(&ids_raw).ok_or_else(invalid)?;
        bots = json!({"mode": mode, "ids": ids});
    }
    let mut muted = if current.at("mutedBots").is_null() { json!([]) } else { current.at("mutedBots").clone() };
    if let Some(given_muted) = given(value, "mutedBots") {
        muted = Value::Array(clean_ids(given_muted).ok_or_else(invalid)?);
    }
    Ok(json!({
        "replies": n.at("replies"),
        "routines": n.at("routines"),
        "requests": n.at("requests"),
        // Saved before reminders, it is on.
        "reminders": !n.no("reminders"),
        // Goal Briefing Letter notifications stay opt-in.
        "goalLetters": n.yes("goalLetters"),
        "quietHours": {"enabled": quiet.at("enabled"), "from": quiet.at("from"), "to": quiet.at("to")},
        "bots": bots,
        "mutedBots": muted,
    }))
}

fn appearance_change(settings: &Value, value: &Value) -> Result<Value> {
    if !plain(value) {
        refuse!("Invalid appearance choice");
    }
    let before = appearance_field(settings.at("appearance"));
    let mut appearance = spread(&before, value);
    // An older app still offers the old thinking styles: accepted, and the computer keeps its own.
    if one_of(&OLD_THINKING_STYLES, value.at("thinkingStyle")) {
        appearance.put("thinkingStyle", before.at("thinkingStyle").clone());
    }
    let valid = one_of(&["system", "light", "dark"], appearance.at("theme"))
        && THEMES.has_theme(appearance.at("colorTheme"))
        && (appearance.at("darkColorTheme").is_null() || THEMES.has_theme(appearance.at("darkColorTheme")))
        && is_contrast(appearance.at("contrast"))
        && one_of(&TEXT_SIZES, appearance.at("textSize"))
        && one_of(&BACKDROPS, appearance.at("backdrop"))
        && one_of(&THINKING_STYLES, appearance.at("thinkingStyle"))
        && THEMES.has_font(appearance.at("font"))
        && appearance.at("avatarAnimations").is_boolean()
        && background_of(&LIGHT_BACKGROUNDS, appearance.at("lightBackground")).is_some()
        && background_of(&DARK_BACKGROUNDS, appearance.at("darkBackground")).is_some()
        && is_bubble(appearance.at("bubble"))
        && one_of(&AGENT_MESSAGE_MODES, appearance.at("agentMessages"))
        && is_bubble(appearance.at("agentBubble"));
    if !valid {
        refuse!("Invalid appearance choice");
    }
    // A background preset chosen by an earlier version, or by a phone that still offers them, picks
    // its theme, unless this change names a theme itself.
    let preset_changed = (value.has("lightBackground") && value.at("lightBackground") != before.at("lightBackground"))
        || (value.has("darkBackground") && value.at("darkBackground") != before.at("darkBackground"));
    if value.has("colorTheme") {
        appearance.put("themePicked", true);
    } else if preset_changed {
        appearance.drop_field("colorTheme");
        appearance.drop_field("themePicked");
    } else {
        appearance.put("themePicked", before.at("themePicked").clone());
    }
    // Choosing a font picks it. The font sent again unchanged (a client that sends the whole appearance) is not a pick.
    let font_picked = before.yes("fontPicked") || (value.has("font") && value.at("font") != before.at("font"));
    appearance.put("fontPicked", font_picked);
    Ok(appearance_field(&Value::Object(appearance)))
}

fn pricing(value: &Value) -> Result<Value> {
    let overrides = value.at("overrides");
    let overrides_given = given(value, "overrides");
    if !plain(value) || overrides_given.is_some_and(|held| !plain(held)) {
        refuse!("Invalid price overrides");
    }
    let price = |held: &Value, optional: bool, present: bool| (optional && !present) || held.as_f64().is_some_and(|number| (0.0..=100_000.0).contains(&number));
    let mut clean = Map::new();
    for (model, prices) in entries(overrides).into_iter().take(200) {
        let prices_ok = prices.is_object() || prices.is_array();
        if js::trim(&model).is_empty() || js::len(&model) > 200 || !prices_ok {
            refuse!("Invalid price overrides");
        }
        let at = |key: &str| (prices.at(key).clone(), prices.has(key));
        let (input, output, read, write) = (at("input"), at("output"), at("cacheRead"), at("cacheWrite"));
        if !price(&input.0, false, input.1) || !price(&output.0, false, output.1) || !price(&read.0, true, read.1) || !price(&write.0, true, write.1) {
            refuse!("Invalid price for {model}");
        }
        let mut entry = Map::new();
        entry.put("input", input.0);
        entry.put("output", output.0);
        if read.1 {
            entry.put("cacheRead", read.0);
        }
        if write.1 {
            entry.put("cacheWrite", write.0);
        }
        clean.insert(js::trim(&model).to_owned(), Value::Object(entry));
    }
    Ok(json!({"overrides": Value::Object(js_order(clean))}))
}

/// Checks a patch of settings and gives the settings it makes. Nothing changes until it is saved.
///
/// The patch's keys are checked in the order it names them. `now` stamps a delegation rule a bot wrote.
pub fn change_settings(settings: &Value, patch: &Value, author: Option<&RuleAuthor>, now: i64) -> Result<Value> {
    if patch.is_null() {
        return Err(Error::new("Cannot convert undefined or null to object"));
    }
    let mut next: Map = settings.as_object().cloned().unwrap_or_default();
    for (key, value) in entries(patch) {
        let value = &value;
        match key.as_str() {
            "orchestrationRules" => {
                let previous = settings.list("orchestrationRules");
                next.put(&key, orchestration_rules(value, previous, false, author, now)?);
            }
            "appearance" => next.put("appearance", appearance_change(settings, value)?),
            "foldTools" => next.put(&key, boolean(value, "Choose a folding preference")?),
            // It has no default: missing means nobody was asked in this computer's window.
            "aiSharing" if matches!(value.as_str(), Some("allow" | "deny")) => next.put(&key, value.clone()),
            "aiSharing" => refuse!("Choose allow or deny for AI sharing"),
            "showThinking" => next.put(&key, boolean(value, "Choose whether to show thinking")?),
            "foldThinking" => next.put(&key, boolean(value, "Choose a thinking display preference")?),
            "showUpdates" => next.put(&key, boolean(value, "Choose whether to show updates")?),
            "onboarded" => next.put(&key, boolean(value, "Choose whether the welcome is done")?),
            "linkPreviews"
            | "readAloud"
            | "showRoutineChats"
            | "teamwork"
            | "selfImprovement"
            | "upkeep"
            | "computerUse"
            | "realtimeComputerUse"
            | "nativeBrowserPersist"
            | "deviceSimulators"
            | "deviceSimulatorAgentControl"
            | "codeMode"
            | "cacheWarming"
            | "longPromptCache" => next.put(&key, boolean(value, "Choose on or off")?),
            "continuityShare" => {
                if !one_of(&["off", "people", "all"], value) {
                    refuse!("Choose off, people, or all");
                }
                next.put(&key, value.clone());
            }
            "nativeBrowser" => {
                next.put("nativeBrowser", boolean(value, "Choose on or off")?);
                next.put("nativeBrowserPicked", true);
            }
            "nativeBrowserArgs" => next.put(&key, validate_extra_chromium_args(value)?),
            "nativeBrowserDisplay" => {
                if !one_of(&["auto", "visible", "headless"], value) {
                    refuse!("Choose auto, visible, or headless");
                }
                next.put(&key, value.clone());
            }
            "approval" => {
                if !one_of(&["ask", "read", "assisted", "all"], value) {
                    refuse!("Unknown approval level");
                }
                next.put(&key, value.clone());
            }
            "clarify" => {
                let known = |item: &Value| clarification_prompt(&coerced(item)).is_some();
                let Some(items) = value.as_array().filter(|items| items.iter().all(known)) else { refuse!("Unknown clarification scenario") };
                let mut kept: Vec<Value> = Vec::new();
                for item in items {
                    if !(item.is_string() && kept.contains(item)) {
                        kept.push(item.clone());
                    }
                }
                next.put(&key, Value::Array(kept));
            }
            "clarificationInstructions" => match value.as_str().filter(|text| js::len(text) <= 4000) {
                Some(text) => next.put(&key, js::trim(text)),
                None => refuse!("Use up to 4,000 characters for clarification instructions."),
            },
            "notifications" => next.put("notifications", notifications(settings, value)?),
            "access" => {
                let ok = plain(value) && value.at("allBots").is_boolean() && value.as_object().is_some_and(|map| map.keys().all(|key| key == "allBots"));
                if !ok {
                    refuse!("Choose whether all bots can use every project");
                }
                next.put("access", json!({"allBots": value.at("allBots")}));
            }
            "autoSummarize" => next.put(&key, auto_summarize_field(value)?),
            "toolCallTimeoutMinutes" => next.put(&key, tool_call_timeout_field(value)?),
            "compactOnResumeMinutes" => next.put(&key, compact_on_resume_field(value)?),
            "autoCompactPercent" => {
                let (trigger, keep) = resolve_compaction_percents(&Value::Object(next.clone()), Some(value), None)?;
                next.put("autoCompactPercent", trigger);
                next.put("compactKeepPercent", keep);
            }
            "compactKeepPercent" => {
                let (_, keep) = resolve_compaction_percents(&Value::Object(next.clone()), given(patch, "autoCompactPercent"), Some(value))?;
                next.put("compactKeepPercent", keep);
            }
            "selfImprovementMaxChanges" => {
                // null clears it: each bot's own number, else 3 (desktop/hill-climber.mjs).
                if value.is_null() {
                    next.drop_field(&key);
                } else {
                    next.put(&key, max_changes_field(value)?);
                }
            }
            "tasksMax" | "tasksPerBot" => {
                // null clears the setting: the limit is then the environment's, else none. 0 is unlimited.
                if bk_tasks::limits::task_limit_field(&key, value)?.is_null() {
                    next.drop_field(&key);
                } else {
                    next.put(&key, value.clone());
                }
            }
            "repliesMax" => {
                if bk_core::work::reply_limit_field(value)?.is_null() {
                    next.drop_field("repliesMax");
                } else {
                    next.put("repliesMax", value.clone());
                }
            }
            "decisionSensitivity" => {
                // How sure a decision model must be to send a project message straight to a specialist.
                if value.is_null() {
                    next.drop_field(&key);
                } else if one_of(&["conservative", "balanced"], value) {
                    next.put(&key, value.clone());
                } else {
                    refuse!("Choose conservative or balanced.");
                }
            }
            "tasksCreatorReviewExisting" => next.put(&key, boolean(value, "Choose on or off")?),
            "harness" => {
                // Older phones and remote hosts may still send retired "omp"; map it to the default instead of failing.
                let omp = value.as_str() == Some("omp");
                let mapped = if omp { &Value::from(DEFAULT_HARNESS) } else { value };
                if !one_of(&HARNESSES, mapped) {
                    refuse!("Choose a harness");
                }
                next.put("harness", mapped.clone());
                // From now on it is the person's own choice, kept when the default changes.
                next.put("harnessPicked", !omp);
                next.drop_field("harnessMigrationNotice");
                if omp {
                    next.put("ompMigrated", true);
                } else {
                    next.drop_field("ompMigrated");
                }
            }
            "background" => {
                let current = background_field(settings.at("background"), None)?;
                next.put("background", background_field(value, Some(&current))?);
            }
            "quickChat" => {
                let current = quick_chat_field(settings.get("quickChat"), &default_quick_chat())?;
                next.put("quickChat", quick_chat_field(Some(value), &current)?);
            }
            "holdDictate" => {
                let current = hold_dictate_field(settings.get("holdDictate"), &default_hold_dictate())?;
                next.put("holdDictate", hold_dictate_field(Some(value), &current)?);
            }
            "proactive" => next.put("proactive", proactive_field(value, settings.at("proactive"))?),
            "workspacePrune" => next.put("workspacePrune", workspace_prune_field(Some(value), settings.at("workspacePrune"))?),
            "sidebar" => {
                // Opening or collapsing the menu is the person's own choice from then on.
                let current = sidebar_field(settings.get("sidebar"), None)?;
                let chosen = if plain(value) && value.has("collapsed") {
                    let mut with = value.as_object().cloned().unwrap_or_default();
                    with.put("picked", true);
                    Value::Object(with)
                } else {
                    value.clone()
                };
                next.put("sidebar", sidebar_field(Some(&chosen), Some(&current))?);
            }
            "chatDisplay" => {
                let display = bk_team::settings_sync::chat_display_field(Some(value), settings.get("chatDisplay"))?;
                next.put("chatDisplay", display.clone());
                // Keep legacy top-level flags in sync so older clients also reflect the latest updates/thinking choices.
                if plain(value) && value.has("updates") {
                    next.put("showUpdates", display.at("updates").clone());
                }
                // Work in chat and the Thinking switch keep the legacy flag in step for older devices.
                if plain(value) && (value.has("thinking") || value.has("work") || value.has("showThinking")) {
                    next.put("showThinking", display.at("thinking").as_str() != Some("hidden"));
                }
                if plain(value) && value.has("foldFinishedSteps") {
                    next.put("foldTools", display.at("foldFinishedSteps").clone());
                }
            }
            "carouselOrder" => next.put(&key, bk_team::settings_sync::carousel_order_field(Some(value))?),
            "usageViews" => next.put(&key, bk_team::settings_sync::usage_views_field(Some(value))?),
            "chatChipOrder" => next.put(&key, bk_team::settings_sync::chat_chip_order_field(Some(value))?),
            "taskFilters" => next.put(&key, bk_team::task_factory::task_filters_field(Some(value))?),
            "claudeArtifactModel" => {
                if !one_of(&["haiku", "sonnet", "opus"], value) {
                    refuse!("Choose haiku, sonnet, or opus for Claude artifacts.");
                }
                next.put(&key, value.clone());
            }
            "modelMeter" => {
                if !one_of(&MODEL_METER_VALUES, value) {
                    refuse!("Choose auto, on or off for the model meter.");
                }
                next.put(&key, value.clone());
            }
            "continuityParts" => {
                if !one_of(&CONTINUITY_PARTS_VALUES, value) {
                    refuse!("Choose on or off for continuity prompt parts.");
                }
                next.put(&key, value.clone());
            }
            "harnessEngine" => {
                let Some(engine) = value.as_str().and_then(normalize_harness_engine) else {
                    refuse!("Choose botkins or legacy for the Botkins harness engine.")
                };
                next.put("harnessEngine", engine);
                next.put("harnessEnginePicked", true);
                next.drop_field("harnessMigrationNotice");
                next.drop_field("ompMigrated");
            }
            "harnessMigrationNotice" => {
                if !value.is_null() && *value != Value::Bool(false) {
                    refuse!("Invalid harness migration notice.");
                }
                next.drop_field("harnessMigrationNotice");
            }
            "ompMigrated" => {
                if !value.is_null() && *value != Value::Bool(false) {
                    refuse!("Invalid OMP migration notice.");
                }
                next.drop_field("ompMigrated");
            }
            "toolLoading" => {
                if !one_of(&TOOL_LOADING_VALUES, value) {
                    refuse!("Choose auto, always or deferred for tool loading.");
                }
                next.put(&key, value.clone());
            }
            "macTools" => {
                // A phone can ask for setPreferences, so this one is refused here: only the app's own window may change it.
                refuse!("iMessage and Mail tools can be changed only in Botkins on the computer, under Settings › MCP servers.")
            }
            "backgroundSync" => next.put(&key, bk_tools::background::background_sync_field(value, settings.at("backgroundSync"))?),
            "sourceRecordTypes" => next.put(&key, source_record_types_field(value, settings.at("sourceRecordTypes"))?),
            "timezones" => next.put(&key, bk_talk::time_location::timezones_field(Some(value), settings.at("timezones"))?.to_json()),
            "pricing" => next.put("pricing", pricing(value)?),
            _ => refuse!("Unknown setting"),
        }
    }
    Ok(Value::Object(next))
}

/// Checks a model choice against the catalog (every provider's models). `provider` names the Botkins
/// provider; `source` is that provider's own reference for the model.
pub fn validate_selection(catalog: &[Value], selection: &Value) -> Result<Value> {
    let fits = |model: &Value| {
        let wants = |key: &str| !bk_base::json::truthy(selection.at(key)) || model.at(key) == selection.at(key);
        wants("provider") && wants("source")
    };
    let wanted = selection.at("model");
    let found = catalog
        .iter()
        .find(|model| model.at("id") == wanted && !wanted.is_null() && fits(model))
        .or_else(|| if bk_base::json::truthy(wanted) { catalog.iter().find(|model| model.at("resolvedModel") == wanted && fits(model)) } else { None });
    let Some(model) = found.filter(|model| bk_base::json::truthy(model.at("available"))) else { refuse!("That model is unavailable in your account.") };
    let effort = selection.at("reasoningEffort");
    if !effort.is_null() && !model.list("efforts").contains(effort) {
        refuse!("That thinking level is unavailable for {}.", coerced(model.at("name")));
    }
    let mut out = Map::new();
    out.put("model", model.at("id").clone());
    for key in ["provider", "source"] {
        if bk_base::json::truthy(model.at(key)) {
            out.put(key, model.at(key).clone());
        }
    }
    if bk_base::json::truthy(effort) {
        out.put("reasoningEffort", effort.clone());
    }
    Ok(Value::Object(out))
}
