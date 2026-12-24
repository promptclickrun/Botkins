//! A bot as a portable file (`botkins bots export` and `botkins bots import-file`).
//!
//! Follows desktop/bot-export.mjs. The file is an envelope around a normal bot template file: the
//! template carries the name, role, about text, instructions, look and bundled skills; `agent`
//! adds the model choice, the profile files, the tool settings, references to marketplace skills,
//! the names of the MCP servers and projects the bot uses and, when asked for, its memory and
//! routines. It is built by allowlist, and a last pass removes absolute paths of this computer and
//! text shaped like a key or token, and refuses the export when a value kept in the vault still
//! appears in it.
//!
//! What lives beyond the state (the profile files, the tool policy, the memory, the vault, the
//! settings of a bot's integrations and access, its routines) is reached through [`AgentHost`].

use std::{
    cmp::Ordering,
    sync::{Arc, LazyLock},
};

use bk_base::{Json, JsonMut, Map, Result, Value, js, json, refuse};
use bk_core::{BoxFuture, Workspace, rules};
use bk_memory::{
    guard::{is_precise_location_text, strip_precise_location_lines},
    profile_files::PROFILE_FILES,
};
use bk_routines::cadence::{GOAL_CATEGORIES, MAX_ROUTINES_PER_BOT, cadence_field, script_field, zone_field};
use bk_state::State;
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::{
    bots::{AddOptions, Bots},
    extra_fields::DEFAULT_HARNESS,
    fields::bubble_color_field,
    template_bundle::current_bot_bundle,
    templates::{parse_template_file, template_file},
    util::{entries, given, plain},
};

/// The format of the file.
pub const AGENT_FORMAT: &str = "botkins.agent-bundle";
/// The schema version this Botkins writes. A reader takes this version and older ones.
pub const AGENT_VERSION: i64 = 1;
/// What a file's name ends with.
pub const AGENT_EXTENSION: &str = ".botkins-agent.json";
const MAX_FILE: usize = 2 * 1024 * 1024;
const MAX_LIST: usize = 200;
const SETTINGS: [&str; 3] = ["always", "deferred", "off"];
const FAST: [&str; 3] = ["off", "fast", "ultrafast"];
const FACES: [&str; 3] = ["idle", "coding", "searching"];
const MEMORY_MAX: usize = 24000;

const PATH_MARK: &str = "<path removed>";
const SECRET_MARK: &str = "<secret removed>";
/// What JavaScript's `\s` is: white space and line ends.
const SPACE: &str = r"\x09-\x0d\x20\xa0\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

fn pattern(text: &str) -> Regex {
    Regex::new(text).unwrap_or_else(|error| unreachable!("a fixed pattern: {error}"))
}

/// The start of an absolute path that names a place on a computer: home folders, service folders,
/// a Windows profile. JavaScript checks what follows with a look-ahead and what comes before with a
/// look-behind; [`host_path_at`] does both.
static HOST_HEAD: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"~/|/(?:opt|srv|home|Users|root|var/lib|private/var|mnt|Volumes)|[A-Za-z]:\\(?:Users|ProgramData)\\"));
/// Text shaped like a key or token from a well-known service, a private key, or an Authorization value.
static SECRET_SHAPES: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----(?s:.*?)-----END [A-Z ]*PRIVATE KEY-----".to_owned(),
        r"(?-u:\b)(?:sk|rk|pk)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}".to_owned(),
        r"(?-u:\b)gh[pousr]_[A-Za-z0-9]{20,}".to_owned(),
        r"(?-u:\b)github_pat_[A-Za-z0-9_]{20,}".to_owned(),
        r"(?-u:\b)xox[abposr]-[A-Za-z0-9-]{10,}".to_owned(),
        r"(?-u:\b)AKIA[0-9A-Z]{16}(?-u:\b)".to_owned(),
        r"(?-u:\b)AIza[0-9A-Za-z_-]{30,}".to_owned(),
        r"(?-u:\b)glpat-[A-Za-z0-9_-]{16,}".to_owned(),
        format!(r"(?-u:\b)(?:Bearer|Basic)[{SPACE}]+[A-Za-z0-9._~+/=-]{{20,}}"),
        r"(?-u:\b)eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}".to_owned(),
    ]
    .iter()
    .map(|text| pattern(text))
    .collect()
});

fn is_space(c: char) -> bool {
    js::is_space(c)
}

/// Whether a character ends a path: the ones the tail of a path stops at.
fn ends_path(c: char) -> bool {
    is_space(c) || matches!(c, '"' | '\'' | '`' | '<' | '>' | ')' | ']' | '}')
}

/// The end of a path that begins at `at` and runs through `head` more bytes: up to the first character that ends it.
fn path_end(text: &str, from: usize) -> usize {
    text[from..].char_indices().find(|(_, c)| ends_path(*c)).map_or(text.len(), |(at, _)| from + at)
}

/// Where the next host path begins at or after `from`, and where it ends.
fn host_path_at(text: &str, mut from: usize) -> Option<(usize, usize)> {
    while from <= text.len() {
        let found = HOST_HEAD.find_at(text, from)?;
        let start = found.start();
        // A path starts a word: "https://example.com/home/page" is a web address, not a folder.
        let behind = text[..start].chars().next_back();
        let word_before = behind.is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '/' | '~' | '-'));
        let after = text[found.end()..].chars().next();
        let folder_ends = after.is_none_or(|c| is_space(c) || matches!(c, '/' | '"' | '\'' | '`' | '<' | '>' | ')' | ']' | '}' | ',' | ';' | ':'));
        let fits = !word_before && (!text[start..].starts_with('/') || folder_ends);
        if fits {
            return Some((start, path_end(text, found.end())));
        }
        from = start + text[start..].chars().next().map_or(1, char::len_utf8);
    }
    None
}

/// Replaces every host path of this text by a mark.
fn without_host_paths(text: &str) -> String {
    let mut out = String::new();
    let mut from = 0;
    while let Some((start, end)) = host_path_at(text, from) {
        out.push_str(&text[from..start]);
        out.push_str(PATH_MARK);
        from = end;
    }
    out.push_str(&text[from..]);
    out
}

/// What was removed, and where: `{field, kind}` with the kind "path", "secret" or "location".
pub type Notes = Vec<(String, &'static str)>;

fn without_root(text: &str, root: &str) -> String {
    let mut out = String::new();
    let mut from = 0;
    while let Some(found) = text[from..].find(root) {
        let start = from + found;
        out.push_str(&text[from..start]);
        out.push_str(PATH_MARK);
        from = path_end(text, start + root.len());
    }
    out.push_str(&text[from..]);
    out
}

/// Removes what must not leave this computer from every text in a value: this computer's own
/// folders and any other absolute host path, and text shaped like a key or token. `notes` collects
/// where something was removed, by field, never the value.
pub fn scrub_value(value: &Value, roots: &[String], notes: &mut Notes, at: &str) -> Value {
    match value {
        Value::String(original) => {
            let mut text = original.clone();
            for root in roots.iter().filter(|root| js::len(root) > 3) {
                text = without_root(&text, root);
            }
            text = without_host_paths(&text);
            if &text != original {
                notes.push((at.to_owned(), "path"));
            }
            let mut secret = text.clone();
            for shape in SECRET_SHAPES.iter() {
                secret = shape.replace_all(&secret, SECRET_MARK).into_owned();
            }
            if secret != text {
                notes.push((at.to_owned(), "secret"));
            }
            if is_precise_location_text(&secret) {
                let stripped = strip_precise_location_lines(&secret);
                if stripped != secret {
                    notes.push((at.to_owned(), "location"));
                    return Value::String(stripped);
                }
            }
            Value::String(secret)
        }
        Value::Array(list) => Value::Array(list.iter().enumerate().map(|(index, item)| scrub_value(item, roots, notes, &format!("{at}[{index}]"))).collect()),
        Value::Object(map) => {
            let mut out = Map::new();
            for (key, item) in map {
                let field = if at.is_empty() { key.clone() } else { format!("{at}.{key}") };
                out.insert(key.clone(), scrub_value(item, roots, notes, &field));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// A file name from a bot's name: lowercase words joined by dashes.
pub fn agent_slug(name: &Value) -> String {
    let text = if name.is_null() { String::new() } else { js::string(name) };
    let folded: String = text.nfkd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).collect::<String>().to_lowercase();
    let mut slug = String::new();
    let mut dash = false;
    for c in folded.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if dash && !slug.is_empty() {
                slug.push('-');
            }
            dash = false;
            slug.push(c);
        } else {
            dash = true;
        }
    }
    let slug = js::head(&slug, 60).trim_matches('-').to_owned();
    if slug.is_empty() { "bot".to_owned() } else { slug }
}

fn fields(value: &Value, allowed: &[&str], label: &str) -> Result<()> {
    let Some(map) = value.as_object().filter(|_| plain(value)) else { refuse!("{label} must be an object.") };
    if let Some(extra) = map.keys().find(|key| !allowed.contains(&key.as_str())) {
        refuse!("{label} has an unknown field: {extra}.");
    }
    Ok(())
}

fn strings(value: Option<&Value>, label: &str, max: usize, each: usize) -> Result<Option<Vec<Value>>> {
    let Some(value) = value else { return Ok(None) };
    let list = value
        .as_array()
        .filter(|list| list.len() <= max && list.iter().all(|item| item.as_str().is_some_and(|text| !js::trim(text).is_empty() && js::len(text) <= each)));
    let Some(list) = list else { refuse!("{label} must be a list of up to {max} names.") };
    let mut kept: Vec<Value> = Vec::new();
    for item in list {
        let item = Value::from(js::trim(item.as_str().unwrap_or_default()));
        if !kept.contains(&item) {
            kept.push(item);
        }
    }
    Ok(Some(kept))
}

fn long_text(value: &Value, max: usize, label: &str) -> Result<String> {
    match value.as_str() {
        Some(text) if js::len(text) <= max => Ok(text.to_owned()),
        _ => refuse!("{label} must be text of up to {max} characters."),
    }
}

// ── making a file ──────────────────────────────────────────────────────────────────────────────

/// What a bot's export reaches beyond the state.
pub trait AgentHost: Send + Sync {
    /// This computer's own folders, which no text may keep: the workspace folder and the home folder.
    fn roots(&self, _ws: &Workspace) -> Vec<String> {
        Vec::new()
    }
    /// The text of one of the bot's profile files; empty when there is none.
    fn read_profile(&self, _ws: &Workspace, _bot: &str, _file: &str) -> Result<String> {
        Ok(String::new())
    }
    /// How the bot's tool families and tools are set: `(families, tools)`, each a map from name to setting.
    fn tool_policy(&self, _ws: &Workspace, _bot: &str) -> (Map, Map) {
        (Map::new(), Map::new())
    }
    /// The bot's memory (MEMORY.md).
    fn memory(&self, _ws: &Workspace, _bot: &str) -> String {
        String::new()
    }
    /// Every secret the vault keeps, with its label, for a last check that none is in the file.
    /// Never written anywhere. Nothing while the vault is locked.
    fn vault_secrets(&self, _ws: &Workspace) -> Vec<(String, String)> {
        Vec::new()
    }
    /// Chooses the bot's model (`setModel("bot", ...)`).
    fn set_model(&self, _ws: &Arc<Workspace>, _bot: &str, _model: Option<&Value>, _fast: Option<&Value>) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }
    /// Writes a profile file the bot starts with.
    fn write_profile(&self, _ws: &Arc<Workspace>, _bot: &str, _file: &str, _text: &str) -> Result<()> {
        Ok(())
    }
    /// Sets one tool family's or tool's policy (`setBotToolPolicy`).
    fn set_tool_policy(&self, _ws: &Arc<Workspace>, _bot: &str, _target: &str, _setting: &str, _family: bool) -> Result<()> {
        Ok(())
    }
    /// Sets the bot's integrations (`setBotIntegrations`): `skillsOff`, `mcpOff`, `mcpExposure`.
    fn set_integrations(&self, _ws: &Arc<Workspace>, _bot: &str, _patch: &Value) -> Result<()> {
        Ok(())
    }
    /// Sets what the bot may reach (`setBotAccess`).
    fn set_access(&self, _ws: &Arc<Workspace>, _bot: &str, _access: &Value) -> Result<()> {
        Ok(())
    }
    /// Writes the bot's memory.
    fn write_memory(&self, _ws: &Arc<Workspace>, _bot: &str, _text: &str) -> Result<()> {
        Ok(())
    }
    /// Makes a routine of the bot, paused, with its model when it names one. Gives the chat's id's
    /// reason when the routine can't be made; a model that can't be chosen is `Ok(false)`.
    fn make_routine(&self, _ws: &Arc<Workspace>, _bot: &str, _routine: &Value) -> BoxFuture<Result<bool>> {
        Box::pin(async { Ok(true) })
    }
}

/// The routines a bot has (not the ones Botkins keeps for its Proactive agent), as portable definitions.
fn bot_routines(state: &State, bot: &str, scripts: bool) -> (Vec<Value>, Vec<String>, bool) {
    let mut out: Vec<Value> = Vec::new();
    let mut skipped = Vec::new();
    let mut private_inputs = false;
    for chat in state.chats().iter().filter(|chat| chat.bot_id == bot && chat.created_by.is_none()) {
        for entry in chat.schedules.iter().flatten() {
            if !entry.truthy("routine") || entry.truthy("proactive") {
                continue;
            }
            if entry.truthy("scriptInput") {
                // Without its local approval this script would run on an empty input and could report false changes.
                private_inputs = true;
                continue;
            }
            if entry.truthy("script") && !scripts {
                skipped.push(js::string(entry.at("name")));
                continue;
            }
            let deliver = Some(entry.at("deliver")).filter(|deliver| deliver.truthy("to") && deliver.text("to") != Some("routine")).map(|deliver| {
                let mut kept = Map::new();
                kept.put("to", deliver.at("to").clone());
                if deliver.truthy("category") {
                    kept.put("category", deliver.at("category").clone());
                }
                Value::Object(kept)
            });
            let mut routine = Map::new();
            routine.put("name", entry.at("name").clone());
            routine.put("instructions", if entry.at("prompt").is_null() { Value::from("") } else { entry.at("prompt").clone() });
            routine.put("cadence", entry.at("cadence").clone());
            if entry.truthy("timezone") {
                routine.put("timezone", entry.at("timezone").clone());
            }
            if let Some(deliver) = deliver {
                routine.put("deliver", deliver);
            }
            if entry.at("notify") == &Value::Bool(false) {
                routine.put("notify", false);
            }
            if entry.truthy("script") {
                routine.put("script", entry.at("script").clone());
                routine.put("followUp", entry.at("followUp") == &Value::Bool(true));
            }
            if let Some(model) = chat.model.as_ref().and_then(|model| model_ref(&Value::Object(model.clone()))) {
                routine.put("model", model);
            }
            out.push(Value::Object(routine));
        }
    }
    // By name, so the same bot always gives the same file.
    out.sort_by(|a, b| collate(&js::string(a.at("name")), &js::string(b.at("name"))));
    out.truncate(MAX_ROUTINES_PER_BOT);
    (out, skipped, private_inputs)
}

/// How far a character sorts: white space, then punctuation and symbols, then digits, then letters.
fn rank(c: char) -> u8 {
    if c.is_whitespace() {
        0
    } else if c.is_alphabetic() {
        3
    } else if c.is_numeric() {
        2
    } else {
        1
    }
}

/// An approximation of `localeCompare` for names: by kind of character, then without regard to case
/// and accents, and where only the case differs, lowercase first.
fn collate(a: &str, b: &str) -> Ordering {
    let plain = |text: &str| -> Vec<char> { text.nfkd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).flat_map(char::to_lowercase).collect() };
    let (left, right) = (plain(a), plain(b));
    for (x, y) in left.iter().zip(&right) {
        let order = rank(*x).cmp(&rank(*y)).then(x.cmp(y));
        if order != Ordering::Equal {
            return order;
        }
    }
    left.len().cmp(&right.len()).then_with(|| {
        for (x, y) in a.chars().zip(b.chars()) {
            if x != y {
                return if x.is_lowercase() { Ordering::Less } else { Ordering::Greater };
            }
        }
        Ordering::Equal
    })
}

fn model_ref(selection: &Value) -> Option<Value> {
    if !selection.truthy("model") {
        return None;
    }
    let mut out = Map::new();
    out.put("model", selection.at("model").clone());
    for key in ["provider", "source", "reasoningEffort"] {
        if selection.truthy(key) {
            out.put(key, selection.at(key).clone());
        }
    }
    Some(Value::Object(out))
}

/// What to put in an export.
#[derive(Clone, Debug)]
pub struct ExportOptions {
    /// Add the bot's memory (MEMORY.md).
    pub memory: bool,
    /// Add the bot's routines, without scripts.
    pub routines: bool,
    /// With routines, add their scripts too (they run on the computer that imports them).
    pub scripts: bool,
    /// False leaves out USER.md, which describes the bot's owner.
    pub user_profile: bool,
    /// "bundle" (the default) or "json": the plain template file only, for older readers.
    pub format: String,
    pub now: i64,
}

impl Default for ExportOptions {
    fn default() -> Self {
        Self { memory: false, routines: false, scripts: false, user_profile: true, format: "bundle".into(), now: bk_base::now_ms() }
    }
}

/// A bot as an agent bundle: `{name, file, text, warnings}`.
pub fn export_agent(ws: &Workspace, state: &State, host: &dyn AgentHost, bot_id: &str, options: &ExportOptions) -> Result<Value> {
    let bot = rules::bot(state, bot_id)?;
    if options.scripts && !options.routines {
        refuse!("Scripts travel with routines: add --include-routines too.");
    }
    if !["bundle", "json"].contains(&options.format.as_str()) {
        refuse!("The format is bundle or json.");
    }
    let mut warnings: Vec<String> = Vec::new();
    let bundle = current_bot_bundle(bot, state.chats(), "owner")?;
    // Routines travel in `agent.routines`, with their delivery and time zone; the template keeps only the skills.
    let skills_only = bundle
        .as_ref()
        .map(|bundle| bundle.at("skills"))
        .filter(|skills| skills.as_array().is_some_and(|list| !list.is_empty()))
        .map(|skills| json!({"skills": skills}));
    let summary = bot.extra.get("summary").filter(|summary| !summary.is_null()).cloned().unwrap_or_else(|| Value::from(""));
    let mut parts = json!({
        "name": bot.name, "role": bot.role, "summary": summary,
        "instructions": bot.instructions, "look": bot.extra.get("look").cloned().unwrap_or(Value::Null),
    });
    if let Some(skills_only) = skills_only {
        parts.put("bundle", skills_only);
    }
    let template = template_file(&parts)?;
    let roots = host.roots(ws);
    let mut notes: Notes = Vec::new();
    if options.format == "json" {
        let clean = scrub_value(&template, &roots, &mut notes, "");
        return finish(ws, host, bot.name.as_str(), &clean, &notes, warnings);
    }

    let mut profile = Map::new();
    for file in PROFILE_FILES {
        if file == "USER.md" && !options.user_profile {
            continue;
        }
        let text = match host.read_profile(ws, &bot.id, file) {
            Ok(text) => text,
            Err(_) => {
                warnings.push(format!("{file} couldn't be read, so it was left out."));
                String::new()
            }
        };
        if !js::trim(&text).is_empty() {
            profile.put(file, text);
        }
    }
    if profile.contains_key("USER.md") {
        warnings.push("USER.md is in the file. It describes you, the bot's owner. Leave it out with --no-user-profile before you share the file.".into());
    }
    let (families, tools) = host.tool_policy(ws, &bot.id);
    let servers = state.key("mcpServers").as_array().cloned().unwrap_or_default();
    let off: Vec<&str> = bot.extra.get("mcpOff").map(|list| list.texts_of()).unwrap_or_default();
    let server_name = |id: &str| servers.iter().find(|server| server.text("id") == Some(id)).map(|server| server.at("name")).filter(|name| name.truthy_value());
    let mut exposure = Map::new();
    for (id, value) in bot.extra.get("mcpExposure").and_then(Value::as_object).into_iter().flatten() {
        if let Some(name) = server_name(id) {
            exposure.insert(js::string(name), value.clone());
        }
    }
    let access = bot.extra.get("access").cloned().unwrap_or(Value::Null);
    let project_names: Vec<Value> = access
        .at("projects")
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|id| {
            state.key("projects").as_array().and_then(|projects| projects.iter().find(|project| project.at("id") == id)).map(|project| project.at("name"))
        })
        .filter(|name| name.truthy_value())
        .cloned()
        .collect();

    let mut agent = Map::new();
    if let Some(model) = bot.model.as_ref().and_then(|model| model_ref(&Value::Object(model.clone()))) {
        agent.put("model", model);
    }
    if let Some(fast) = bot.extra.get("fastMode").filter(|fast| fast.as_str().is_some_and(|fast| FAST.contains(&fast))) {
        agent.put("fastMode", fast.clone());
    }
    if state.settings().at("harness").is_string() {
        agent.put("harness", DEFAULT_HARNESS);
    }
    if let Some(face) = bot.extra.get("face").filter(|face| face.as_str().is_some_and(|face| FACES.contains(&face))) {
        agent.put("face", face.clone());
    }
    if let Some(voice) = bot.extra.get("voice").filter(|voice| voice.truthy_value()) {
        agent.put("voice", voice.clone());
    }
    if let Some(color) = bot.extra.get("bubbleColor").filter(|color| color.truthy_value()) {
        agent.put("bubbleColor", color.clone());
    }
    if bot.extra.get("teamwork") == Some(&Value::Bool(false)) {
        agent.put("teamwork", false);
    }
    let has_user = profile.contains_key("USER.md");
    if !profile.is_empty() {
        agent.put("profile", Value::Object(profile));
    }
    if has_user {
        agent.put("userProfileDescribesOwner", true);
    }
    let mut tool_settings = Map::new();
    tool_settings.put("families", Value::Object(families));
    tool_settings.put("tools", Value::Object(tools));
    if let Some(off) = bot.extra.get("skillsOff").filter(|list| list.as_array().is_some_and(|list| !list.is_empty())) {
        tool_settings.put("skillsOff", off.clone());
    }
    agent.put("tools", Value::Object(tool_settings));
    if let Some(skills) = bot.extra.get("catalogSkills").and_then(Value::as_array).filter(|skills| !skills.is_empty()) {
        let kept: Vec<Value> = skills
            .iter()
            .map(|skill| {
                let mut out = Map::new();
                for key in ["catalog", "name", "version"] {
                    if let Some(held) = skill.as_object().and_then(|map| map.get(key)) {
                        out.insert(key.into(), held.clone());
                    }
                }
                Value::Object(out)
            })
            .collect();
        agent.put("catalogSkills", kept);
    }
    let enabled: Vec<Value> = servers
        .iter()
        .filter(|server| server.at("enabled") != &Value::Bool(false) && !off.contains(&server.text("id").unwrap_or_default()))
        .map(|server| server.at("name"))
        .filter(|name| name.truthy_value())
        .cloned()
        .collect();
    agent.put("mcpServers", enabled);
    if !exposure.is_empty() {
        agent.put("mcpExposure", Value::Object(exposure));
    }
    agent.put("projects", if access.at("all") == &Value::Bool(true) { json!({"all": true}) } else { json!({"names": project_names}) });
    if options.memory {
        let text = host.memory(ws, &bot.id);
        if !js::trim(&text).is_empty() {
            agent.put("memory", text);
        }
    }
    if options.routines {
        let (found, skipped, private_inputs) = bot_routines(state, &bot.id, options.scripts);
        if private_inputs {
            warnings.push("Routines that use a saved API key stay on this computer. Approve them separately on another computer.".into());
        }
        let scripted = found.iter().any(|routine| routine.truthy("script"));
        if !found.is_empty() {
            agent.put("routines", found);
        }
        if !skipped.is_empty() {
            let plural = if skipped.len() == 1 { "" } else { "s" };
            warnings.push(format!("Left out {} routine{plural} with a script: add --include-scripts to bring scripts.", skipped.len()));
        }
        if options.scripts && scripted {
            warnings.push("The file has routine scripts. A script runs on the computer that imports it, outside any sandbox.".into());
        }
    }
    if bot.extra.get("learnedSkills").and_then(Value::as_array).is_some_and(|list| !list.is_empty()) {
        warnings.push("Skills the bot learned by itself stay with it and are not in the file.".into());
    }
    let document =
        json!({"format": AGENT_FORMAT, "version": AGENT_VERSION, "exportedAt": bk_base::time::iso(options.now), "template": template, "agent": agent});
    let clean = scrub_value(&document, &roots, &mut notes, "");
    finish(ws, host, bot.name.as_str(), &clean, &notes, warnings)
}

fn finish(ws: &Workspace, host: &dyn AgentHost, name: &str, document: &Value, notes: &Notes, mut warnings: Vec<String>) -> Result<Value> {
    let text = js::stringify_indented(document, 2) + "\n";
    if let Some((_, label)) = host.vault_secrets(ws).into_iter().find(|(secret, _)| js::len(secret) >= 6 && text.contains(secret.as_str())) {
        refuse!(
            "The export stopped: the bot's text holds the value of the saved credential {}. Take it out of the bot's instructions, profile files or memory first.",
            js::stringify(&Value::from(label))
        );
    }
    let where_of = |kind: &str| -> Vec<String> {
        let mut fields: Vec<String> = Vec::new();
        for (field, _) in notes.iter().filter(|(_, held)| *held == kind) {
            let field = field.strip_prefix("agent.").unwrap_or(field);
            let field = field.strip_prefix("template.").unwrap_or(field);
            if !fields.iter().any(|held| held == field) {
                fields.push(field.to_owned());
            }
        }
        fields
    };
    if !where_of("path").is_empty() {
        warnings.push(format!("Removed paths of this computer from: {}.", where_of("path").join(", ")));
    }
    if !where_of("secret").is_empty() {
        warnings.push(format!("Removed text that looks like a key or token from: {}.", where_of("secret").join(", ")));
    }
    if !where_of("location").is_empty() {
        warnings.push(format!("Removed precise location from: {}.", where_of("location").join(", ")));
    }
    let ends = if document.text("format") == Some(AGENT_FORMAT) { AGENT_EXTENSION } else { ".json" };
    Ok(json!({"name": name, "file": format!("{}{ends}", agent_slug(&Value::from(name))), "text": text, "warnings": warnings}))
}

// ── reading a file ─────────────────────────────────────────────────────────────────────────────

fn model_field(value: &Value, label: &str) -> Result<Value> {
    fields(value, &["model", "provider", "source", "reasoningEffort"], label)?;
    for key in ["model", "provider", "source", "reasoningEffort"] {
        if let Some(held) = given(value, key)
            && !held.as_str().is_some_and(|text| !text.is_empty() && js::len(text) <= 200)
        {
            refuse!("{label} has an invalid {key}.");
        }
    }
    if !value.truthy("model") {
        refuse!("{label} needs a model.");
    }
    Ok(value.clone())
}

fn routine_field(value: &Value, index: usize) -> Result<Value> {
    let label = format!("Routine {}", index + 1);
    fields(value, &["name", "instructions", "cadence", "timezone", "deliver", "notify", "script", "followUp", "model"], &label)?;
    let script = script_field(value.at("script"))?;
    let instructions = long_text(given(value, "instructions").unwrap_or(&Value::from("")), 4000, &format!("{label} instructions"))?;
    if script.is_none() && js::trim(&instructions).is_empty() {
        refuse!("{label} needs instructions.");
    }
    if given(value, "followUp").is_some_and(|follow| !follow.is_boolean()) {
        refuse!("{label} followUp is true or false.");
    }
    if given(value, "notify").is_some_and(|notify| notify != &Value::Bool(false)) {
        refuse!("{label} notify can only be false.");
    }
    let mut deliver = None;
    if let Some(held) = given(value, "deliver") {
        fields(held, &["to", "category"], &format!("{label} deliver"))?;
        // No chat id travels: a result that goes to a chat goes to the new bot's own chat.
        if !held.at("to").as_str().is_some_and(|to| ["none", "chat", "feed", "idea", "goal"].contains(&to)) {
            refuse!("{label} delivers to none, chat, feed, idea or goal.");
        }
        if let Some(category) = given(held, "category")
            && (held.text("to") != Some("goal") || !category.as_str().is_some_and(|category| GOAL_CATEGORIES.contains(&category)))
        {
            refuse!("{label} has an invalid goal category.");
        }
        deliver = Some(held.clone());
    }
    let mut out = Map::new();
    out.put("name", rules::text_field(value.at("name"), 80, &format!("{label} name"))?);
    out.put("instructions", instructions);
    out.put("cadence", cadence_field(value.at("cadence"))?);
    if let Some(zone) = given(value, "timezone") {
        out.put("timezone", zone_field(zone)?);
    }
    if let Some(deliver) = deliver {
        out.put("deliver", deliver);
    }
    if value.at("notify") == &Value::Bool(false) {
        out.put("notify", false);
    }
    if let Some(script) = script {
        out.put("script", script);
        out.put("followUp", value.at("followUp") == &Value::Bool(true));
    }
    if let Some(model) = given(value, "model") {
        out.put("model", model_field(model, &format!("{label} model"))?);
    }
    Ok(Value::Object(out))
}

fn tool_settings(map: Option<&Value>, label: &str) -> Result<Value> {
    let Some(map) = map else { return Ok(json!({})) };
    let Some(entries) = map.as_object().filter(|entries| plain(map) && entries.len() <= 500) else { refuse!("{label} must be an object.") };
    for (key, setting) in entries {
        if key.is_empty() || js::len(key) > 200 || !setting.as_str().is_some_and(|setting| SETTINGS.contains(&setting)) {
            refuse!("{label} settings are always, deferred or off.");
        }
    }
    Ok(map.clone())
}

fn agent_field(value: Option<&Value>) -> Result<Value> {
    let Some(value) = value else { return Ok(json!({})) };
    fields(
        value,
        &[
            "model",
            "fastMode",
            "harness",
            "face",
            "voice",
            "bubbleColor",
            "teamwork",
            "profile",
            "userProfileDescribesOwner",
            "tools",
            "catalogSkills",
            "mcpServers",
            "mcpExposure",
            "projects",
            "memory",
            "routines",
        ],
        "agent",
    )?;
    let mut out = Map::new();
    if let Some(model) = given(value, "model") {
        out.put("model", model_field(model, "The model")?);
    }
    if let Some(fast) = given(value, "fastMode") {
        if !fast.as_str().is_some_and(|fast| FAST.contains(&fast)) {
            refuse!("fastMode is off, fast or ultrafast.");
        }
        out.put("fastMode", fast.clone());
    }
    if let Some(harness) = given(value, "harness") {
        out.put("harness", rules::text_field(harness, 40, "harness")?);
    }
    if let Some(face) = given(value, "face") {
        if !face.as_str().is_some_and(|face| FACES.contains(&face)) {
            refuse!("face is idle, coding or searching.");
        }
        out.put("face", face.clone());
    }
    if let Some(voice) = given(value, "voice") {
        out.put("voice", bk_methods::voice::bot_voice_field(Some(voice))?);
    }
    if let Some(color) = given(value, "bubbleColor") {
        out.put("bubbleColor", bubble_color_field(color)?.map_or(Value::Null, Value::from));
    }
    if let Some(teamwork) = given(value, "teamwork") {
        if !teamwork.is_boolean() {
            refuse!("teamwork is true or false.");
        }
        out.put("teamwork", teamwork.clone());
    }
    if let Some(profile) = given(value, "profile") {
        fields(profile, &PROFILE_FILES, "profile")?;
        let mut files = Map::new();
        for (file, text) in entries(profile) {
            if !text.is_string() {
                refuse!("{file} must be text.");
            }
            files.insert(file, text);
        }
        out.put("profile", Value::Object(files));
    }
    if given(value, "userProfileDescribesOwner").is_some_and(|held| !held.is_boolean()) {
        refuse!("userProfileDescribesOwner is true or false.");
    }
    if let Some(tools) = given(value, "tools") {
        fields(tools, &["families", "tools", "skillsOff"], "tools")?;
        let mut kept = Map::new();
        kept.put("families", tool_settings(given(tools, "families"), "tools.families")?);
        kept.put("tools", tool_settings(given(tools, "tools"), "tools.tools")?);
        if let Some(off) = given(tools, "skillsOff") {
            kept.put("skillsOff", strings(Some(off), "tools.skillsOff", 10000, 200)?.map_or(Value::Null, Value::Array));
        }
        out.put("tools", Value::Object(kept));
    }
    if let Some(skills) = given(value, "catalogSkills") {
        let Some(list) = skills.as_array().filter(|list| list.len() <= MAX_LIST) else { refuse!("catalogSkills must be a list.") };
        let mut kept = Vec::new();
        for skill in list {
            fields(skill, &["catalog", "name", "version"], "A marketplace skill")?;
            for key in ["catalog", "name", "version"] {
                if given(skill, key).is_some_and(|held| !held.as_str().is_some_and(|text| !text.is_empty() && js::len(text) <= 200)) {
                    refuse!("A marketplace skill has an invalid {key}.");
                }
            }
            if !skill.truthy("name") {
                refuse!("A marketplace skill needs a name.");
            }
            kept.push(skill.clone());
        }
        out.put("catalogSkills", kept);
    }
    if let Some(servers) = given(value, "mcpServers") {
        out.put("mcpServers", strings(Some(servers), "mcpServers", MAX_LIST, 200)?.map_or(Value::Null, Value::Array));
    }
    if let Some(exposure) = given(value, "mcpExposure") {
        if !plain(exposure) {
            refuse!("mcpExposure must be an object.");
        }
        out.put("mcpExposure", exposure.clone());
    }
    if let Some(projects) = given(value, "projects") {
        fields(projects, &["all", "names"], "projects")?;
        if given(projects, "all").is_some_and(|all| all != &Value::Bool(true)) {
            refuse!("projects.all can only be true.");
        }
        if projects.truthy("all") {
            out.put("projects", json!({"all": true}));
        } else {
            let empty = json!([]);
            let names = strings(Some(given(projects, "names").unwrap_or(&empty)), "projects.names", MAX_LIST, 200)?;
            out.put("projects", json!({"names": names}));
        }
    }
    if let Some(memory) = given(value, "memory") {
        out.put("memory", long_text(memory, MEMORY_MAX, "memory")?);
    }
    if let Some(routines) = given(value, "routines") {
        let Some(list) = routines.as_array().filter(|list| list.len() <= MAX_ROUTINES_PER_BOT) else {
            refuse!("routines must be a list of up to {MAX_ROUTINES_PER_BOT}.")
        };
        let made = list.iter().enumerate().map(|(index, routine)| routine_field(routine, index)).collect::<Result<Vec<_>>>()?;
        out.put("routines", made);
    }
    Ok(Value::Object(out))
}

/// The checked parts of an agent file: its template, as a shared template file is read, and its agent.
#[derive(Clone, Debug)]
pub struct Parsed {
    pub template: Map,
    pub agent: Value,
}

/// Reads an agent bundle's text. A plain template file is taken too: it makes a bot with no
/// `agent` part.
pub fn parse_agent_file(text: &str) -> Result<Parsed> {
    if js::trim(text).is_empty() {
        refuse!("That file is empty.");
    }
    if text.len() > MAX_FILE {
        refuse!("That file is too large to be a Botkins agent.");
    }
    let Ok(data) = serde_json::from_str::<Value>(text) else {
        refuse!("That file isn't a Botkins agent. Agents are .botkins-agent.json files from `botkins bots export`.")
    };
    if data.text("format") != Some(AGENT_FORMAT) {
        // A plain template file (`botkins templates export`, or `bots export --format json`).
        return Ok(Parsed { template: parse_template_file(text, &[1, 2])?, agent: json!({}) });
    }
    fields(&data, &["format", "version", "exportedAt", "template", "agent"], "That agent file")?;
    let Some(version) = crate::util::integer(data.at("version")).filter(|version| *version >= 1) else { refuse!("That agent file has no valid version.") };
    if version > AGENT_VERSION {
        refuse!("This agent was exported by a newer Botkins. Update Botkins to import it.");
    }
    if !plain(data.at("template")) {
        refuse!("That agent file has no template.");
    }
    let template = parse_template_file(&js::stringify(data.at("template")), &[1, 2])?;
    if template.get("bundle").is_some_and(|bundle| bundle.truthy("routines")) {
        refuse!("An agent file keeps its routines in agent.routines.");
    }
    Ok(Parsed { template, agent: agent_field(given(&data, "agent"))? })
}

/// A name no bot has yet: the name, else "name 2", "name 3", … within 48 characters.
pub fn free_name(state: &State, wanted: &str) -> Result<String> {
    let taken: Vec<String> = state.bots().iter().map(|bot| bot.name.to_lowercase()).collect();
    let base = js::head(js::trim(wanted), 48);
    if !taken.contains(&base.to_lowercase()) {
        return Ok(base.to_owned());
    }
    for n in 2..1000 {
        let suffix = format!(" {n}");
        let name = format!("{}{suffix}", js::trim_end(js::head(base, 48 - js::len(&suffix))));
        if !taken.contains(&name.to_lowercase()) {
            return Ok(name);
        }
    }
    refuse!("Too many bots have this name. Give another with --name.")
}

/// What importing would do, before anything is made: the checked file, the name the bot gets, and
/// what doesn't map onto this computer (MCP servers, projects, marketplace skills).
pub fn preview_agent(state: &State, text: &str, name: Option<&Value>) -> Result<Value> {
    let parsed = parse_agent_file(text)?;
    let agent = &parsed.agent;
    let lower = |list: Vec<&Value>| -> Vec<String> {
        list.into_iter().map(|item| if item.is_null() { String::new() } else { js::string(item).to_lowercase() }).collect()
    };
    let server_names = lower(state.key("mcpServers").as_array().into_iter().flatten().map(|server| server.at("name")).collect());
    let project_names = lower(state.key("projects").as_array().into_iter().flatten().map(|project| project.at("name")).collect());
    let missing = |list: &[Value], known: &[String]| -> Vec<Value> {
        list.iter().filter(|item| !known.contains(&item.as_str().unwrap_or_default().to_lowercase())).cloned().collect()
    };
    let skills: Vec<Value> = agent
        .list("catalogSkills")
        .iter()
        .map(|skill| {
            let version = skill.text("version").filter(|version| !version.is_empty()).map(|version| format!("@{version}")).unwrap_or_default();
            let catalog = skill.text("catalog").filter(|catalog| !catalog.is_empty()).map(|catalog| format!(" ({catalog})")).unwrap_or_default();
            Value::from(format!("{}{version}{catalog}", js::string(skill.at("name"))))
        })
        .collect();
    let unmapped = json!({
        "mcpServers": missing(agent.list("mcpServers"), &server_names),
        "projects": missing(agent.at("projects").list("names"), &project_names),
        "catalogSkills": skills,
    });
    let template_name = parsed.template.get("name").map(js::string).unwrap_or_default();
    let wanted = match name {
        Some(name) if !name.is_null() => rules::text_field(name, 48, "name")?,
        _ => template_name,
    };
    let named = free_name(state, &wanted)?;
    let mut out = Map::new();
    out.put("template", Value::Object(parsed.template.clone()));
    out.put("agent", agent.clone());
    out.put("renamed", named != wanted);
    out.put("name", named);
    out.put("unmapped", unmapped);
    if agent.truthy("harness") && agent.at("harness") != &json!(DEFAULT_HARNESS) && state.settings().truthy("harness") {
        out.put("harnessDiffers", json!({"file": agent.at("harness"), "here": DEFAULT_HARNESS}));
    }
    let scripts: Vec<Value> = agent.list("routines").iter().filter(|routine| routine.truthy("script")).map(|routine| routine.at("name").clone()).collect();
    out.put("scripts", scripts);
    // Same order as the JavaScript's `{...parsed, name, renamed, unmapped, harnessDiffers?, scripts}`.
    let mut ordered = Map::new();
    for key in ["template", "agent", "name", "renamed", "unmapped", "harnessDiffers", "scripts"] {
        if let Some(held) = out.shift_remove(key) {
            ordered.insert(key.to_owned(), held);
        }
    }
    Ok(Value::Object(ordered))
}

/// For the command line: what a file holds, as the preview shows it.
pub fn preview_view(preview: &Value) -> Value {
    let (template, agent) = (preview.at("template"), preview.at("agent"));
    let mut out = Map::new();
    out.put("name", preview.at("name").clone());
    out.put("renamed", preview.at("renamed").clone());
    out.put("role", template.at("role").clone());
    if template.truthy("summary") {
        out.put("summary", template.at("summary").clone());
    }
    out.put("instructions", template.at("instructions").clone());
    out.put("skills", template.at("bundle").list("skills").iter().map(|skill| skill.at("name").clone()).collect::<Vec<_>>());
    if agent.truthy("model") {
        out.put("model", agent.at("model").at("model").clone());
    }
    out.put(
        "profileFiles",
        agent.at("profile").as_object().map(|files| files.keys().map(|key| Value::from(key.as_str())).collect::<Vec<_>>()).unwrap_or_default(),
    );
    out.put("userProfile", agent.at("profile").at("USER.md").truthy_value());
    out.put("memory", agent.truthy("memory"));
    let routines: Vec<Value> = agent
        .list("routines")
        .iter()
        .map(|routine| {
            let mut kept = Map::new();
            kept.put("name", routine.at("name").clone());
            kept.put("cadence", routine.at("cadence").clone());
            if routine.truthy("script") {
                kept.put("script", routine.at("script").clone());
            }
            Value::Object(kept)
        })
        .collect();
    out.put("routines", routines);
    out.put("mcpServers", agent.at("mcpServers").as_array().cloned().unwrap_or_default());
    out.put("projects", if agent.truthy("projects") { agent.at("projects").clone() } else { json!({"names": []}) });
    out.put("unmapped", preview.at("unmapped").clone());
    if preview.truthy("harnessDiffers") {
        out.put("harnessDiffers", preview.at("harnessDiffers").clone());
    }
    Value::Object(out)
}

// ── importing ──────────────────────────────────────────────────────────────────────────────────

/// What importing a file made: `{id, name, renamed, report}`.
pub async fn import_agent(ws: &Arc<Workspace>, bots: &Bots, host: &dyn AgentHost, text: &str, name: Option<&Value>, scripts: bool) -> Result<Value> {
    let preview = preview_agent(&ws.read(), text, name)?;
    let (template, agent) = (preview.at("template"), preview.at("agent"));
    if !preview.at("scripts").as_array().is_none_or(Vec::is_empty) && !scripts {
        refuse!("This agent has routines with scripts, which run on this computer outside any sandbox. Say yes to them to import it.");
    }
    let mut skipped: Vec<Value> = Vec::new();
    let mut data = Map::new();
    data.put("name", preview.at("name").clone());
    data.put("role", template.at("role").clone());
    data.put("instructions", template.at("instructions").clone());
    for key in ["summary", "look", "bundle"] {
        if template.truthy(key) {
            data.put(key, template.at(key).clone());
        }
    }
    for key in ["face", "voice", "bubbleColor"] {
        if agent.truthy(key) {
            data.put(key, agent.at(key).clone());
        }
    }
    let id = bots.add_bot(ws, Some(&Value::Object(data)), "owner", &AddOptions { starter_files: false, ..AddOptions::default() })?;
    let made = import_parts(ws, host, &id, agent, &mut skipped).await;
    match made {
        Ok(routines) => Ok(json!({
            "id": id, "name": preview.at("name"), "renamed": preview.at("renamed"),
            "report": {"skipped": skipped, "unmapped": preview.at("unmapped"), "routines": routines},
        })),
        Err(error) => {
            // A bot left half made is worse than none: take it away again, with its chats.
            if bots.delete_bot(ws, &id).await.is_err() {
                // The error that stopped the import is the one to tell.
            }
            Err(error)
        }
    }
}

async fn import_parts(ws: &Arc<Workspace>, host: &dyn AgentHost, id: &str, agent: &Value, skipped: &mut Vec<Value>) -> Result<Vec<String>> {
    if agent.at("teamwork") == &Value::Bool(false)
        && let Some(bot) = ws.write().bot_mut(id)
    {
        crate::util::edit_bot(bot, |map| map.put("teamwork", false));
    }
    if agent.truthy("model") || agent.truthy("fastMode") {
        let model = given(agent, "model");
        if let Err(error) = host.set_model(ws, id, model, given(agent, "fastMode")).await {
            skipped.push(Value::from(format!("model {}: {error}", model.map(|model| js::string(model.at("model"))).unwrap_or_default())));
        }
    }
    for (file, content) in entries(agent.at("profile")) {
        host.write_profile(ws, id, &file, content.as_str().unwrap_or_default())?;
    }
    for (family, map) in [(true, agent.at("tools").at("families")), (false, agent.at("tools").at("tools"))] {
        for (target, setting) in entries(map) {
            if host.set_tool_policy(ws, id, &target, setting.as_str().unwrap_or_default(), family).is_err() {
                skipped.push(Value::from(format!("tool setting {target}")));
            }
        }
    }
    let (servers, mut patch) = {
        let state = ws.read();
        let bot = rules::bot(&state, id)?;
        let servers = state.key("mcpServers").as_array().cloned().unwrap_or_default();
        let mut patch = Map::new();
        if let Some(off) = given(agent.at("tools"), "skillsOff") {
            let mut merged: Vec<Value> = bot.extra.get("skillsOff").and_then(Value::as_array).cloned().unwrap_or_default();
            for item in off.as_array().into_iter().flatten() {
                if !merged.contains(item) {
                    merged.push(item.clone());
                }
            }
            patch.put("skillsOff", merged);
        }
        if let Some(wanted) = given(agent, "mcpServers") {
            let wanted: Vec<String> = wanted.as_array().into_iter().flatten().map(|item| js::string(item).to_lowercase()).collect();
            // A reviewed file names the servers it uses, but cannot widen an exact local installation.
            let restricted: Vec<&Value> = state.key("newBotOff").at("mcpOff").as_array().into_iter().flatten().collect();
            let off: Vec<Value> = servers
                .iter()
                .filter(|server| {
                    restricted.contains(&server.at("id"))
                        || !wanted.contains(&if server.at("name").is_null() { String::new() } else { js::string(server.at("name")).to_lowercase() })
                })
                .map(|server| server.at("id").clone())
                .collect();
            patch.put("mcpOff", off);
        }
        (servers, patch)
    };
    if let Some(exposure) = given(agent, "mcpExposure") {
        let mut kept = Map::new();
        for (name, value) in entries(exposure) {
            if let Some(server) =
                servers.iter().find(|server| js::string(server.at("name")).to_lowercase() == name.to_lowercase()).and_then(|server| server.text("id"))
            {
                kept.insert(server.to_owned(), value);
            }
        }
        patch.put("mcpExposure", Value::Object(kept));
    }
    if !patch.is_empty() {
        host.set_integrations(ws, id, &Value::Object(patch))?;
    }
    if let Some(projects) = given(agent, "projects") {
        let access = if projects.truthy("all") {
            json!({"all": true})
        } else {
            let state = ws.read();
            let ids: Vec<Value> = projects
                .at("names")
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|name| {
                    state
                        .key("projects")
                        .as_array()
                        .and_then(|held| held.iter().find(|project| project.at("name").as_str().map(str::to_lowercase) == name.as_str().map(str::to_lowercase)))
                })
                .filter_map(|project| project.get_id())
                .collect();
            json!({"all": false, "projects": ids})
        };
        host.set_access(ws, id, &access)?;
    }
    if let Some(memory) = agent.text("memory").filter(|memory| !js::trim(memory).is_empty()) {
        host.write_memory(ws, id, memory)?;
    }
    let mut routines = Vec::new();
    for routine in agent.list("routines") {
        let name = js::string(routine.at("name"));
        match host.make_routine(ws, id, routine).await {
            Ok(true) => routines.push(name),
            Ok(false) => {
                skipped.push(Value::from(format!("model of the routine {name}")));
                routines.push(name);
            }
            Err(error) => skipped.push(Value::from(format!("routine {name}: {error}"))),
        }
    }
    Ok(routines)
}

trait Loose {
    fn truthy_value(&self) -> bool;
    fn texts_of(&self) -> Vec<&str>;
    fn get_id(&self) -> Option<Value>;
}

impl Loose for Value {
    fn truthy_value(&self) -> bool {
        bk_base::json::truthy(self)
    }

    fn texts_of(&self) -> Vec<&str> {
        self.as_array().into_iter().flatten().filter_map(Value::as_str).collect()
    }

    fn get_id(&self) -> Option<Value> {
        self.as_object().and_then(|map| map.get("id")).filter(|id| id.truthy_value()).cloned()
    }
}
