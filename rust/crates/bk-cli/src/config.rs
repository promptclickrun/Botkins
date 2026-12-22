//! The host's settings as the command line reads and writes them (`desktop/terminal/config.mjs`): one JSON file,
//! `<root>/config.json`, checked whole before it is saved or used. Every setting has a default, so a file that is missing,
//! or names only some, is fine. A file that names something unknown, or gives a value of the wrong kind, is refused with one
//! line for each problem.

use std::{fs, io::Write, os::unix::fs::OpenOptionsExt, path::Path};

use bk_base::{Map, Value, js, json, json::whole};
use regex::Regex;

/// The port the phone link listens on.
pub const DEFAULT_PORT: i64 = 47610;
/// The relay a new install uses.
pub const DEFAULT_RELAY_URL: &str = "https://relay.botkins.app";
/// Where the host key that wraps secrets at rest may come from.
pub const SOURCES: [&str; 4] = ["auto", "systemd", "keychain", "file"];

/// What a setting is checked against.
enum Check {
    Text(usize),
    Flag,
    OneOf(&'static [&'static str]),
    Whole(i64, i64),
    Addresses,
    Providers,
    RelayUrl,
    /// null, or a line of text up to 1024 characters.
    NullableText,
}

/// A setting by its dotted name.
pub struct Setting {
    pub name: &'static str,
    check: Check,
    pub default: fn() -> Value,
    pub about: &'static str,
    /// The running service picks it up only when it starts.
    pub restart: bool,
}

fn empty_list() -> Value {
    json!([])
}

/// Every setting, in the order they are listed.
pub static SETTINGS: [Setting; 17] = [
    Setting {
        name: "name",
        check: Check::Text(60),
        default: || json!(""),
        about: "The name phones show for this computer. Empty: the computer's own name.",
        restart: false,
    },
    Setting {
        name: "link.enabled",
        check: Check::Flag,
        default: || json!(true),
        about: "Phone access: whether paired phones can reach this host.",
        restart: false,
    },
    Setting { name: "link.port", check: Check::Whole(1, 65535), default: || json!(DEFAULT_PORT), about: "The port the phone link listens on.", restart: true },
    Setting {
        name: "link.announce",
        check: Check::Flag,
        default: || json!(true),
        about: "Announce the host on the local network (Bonjour), so a phone finds it by itself.",
        restart: true,
    },
    Setting {
        name: "link.addresses",
        check: Check::Addresses,
        default: empty_list,
        about: "More names or addresses to offer phones in a pairing code, such as a public name or a tailnet address. Phones use the link's port at each.",
        restart: true,
    },
    Setting {
        name: "relay.enabled",
        check: Check::Flag,
        default: || json!(true),
        about: "Away from home: allow a phone on another network to reach this host through the relay while phone access is on.",
        restart: false,
    },
    Setting { name: "relay.url", check: Check::RelayUrl, default: || json!(DEFAULT_RELAY_URL), about: "The relay's address.", restart: false },
    Setting {
        name: "relay.own",
        check: Check::Flag,
        default: || json!(false),
        about: "The relay at relay.url runs on this server and is the only way phones reach it, so a phone may turn on screen access through it. Only for a server like that.",
        restart: true,
    },
    Setting {
        name: "providers.only",
        check: Check::Providers,
        default: empty_list,
        about: "Start only these model providers. Empty: all of them.",
        restart: true,
    },
    Setting {
        name: "secrets.source",
        check: Check::OneOf(&SOURCES),
        default: || json!("auto"),
        about: "Where the host key that wraps secrets at rest comes from: auto, systemd, keychain or file.",
        restart: true,
    },
    Setting {
        name: "secrets.keyFile",
        check: Check::NullableText,
        default: || Value::Null,
        about: "The key file for the source \"file\". Empty: host.key in the data folder.",
        restart: true,
    },
    Setting {
        name: "updates.check",
        check: Check::Flag,
        default: || json!(true),
        about: "Look for a new release now and then, and tell the paired phones when there is one.",
        restart: true,
    },
    Setting {
        name: "updates.auto",
        check: Check::Flag,
        default: || json!(false),
        about: "Install a new signed release without being asked, once no bot is in the middle of a turn.",
        restart: false,
    },
    Setting {
        name: "updates.preview",
        check: Check::Flag,
        default: || json!(false),
        about: "Preview builds: get new versions before they are finished, so they may have bugs.",
        restart: false,
    },
    Setting {
        name: "telemetry.enabled",
        check: Check::Flag,
        default: || json!(true),
        about: "Usage and diagnostics (docs/telemetry.md). false keeps it off for good: neither `botkins telemetry on` nor a phone can turn it on.",
        restart: false,
    },
    Setting {
        name: "logs.level",
        check: Check::OneOf(&["error", "info", "debug"]),
        default: || json!("info"),
        about: "How much the service logs.",
        restart: false,
    },
    Setting {
        name: "logs.lines",
        check: Check::Whole(100, 100_000),
        default: || json!(5000),
        about: "How many recent log lines the service keeps in memory for `botkins logs`.",
        restart: true,
    },
];

/// The setting with this name.
pub fn setting(name: &str) -> Option<&'static Setting> {
    SETTINGS.iter().find(|setting| setting.name == name)
}

fn plain_line(value: &Value, max: usize) -> bool {
    value.as_str().is_some_and(|text| js::len(text) <= max && !text.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}'))
}

fn address_ok(value: &Value) -> bool {
    value.as_str().is_some_and(|text| Regex::new(r"^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$").expect("a fixed pattern").is_match(text))
}

fn provider_ok(value: &Value) -> bool {
    value.as_str().is_some_and(|text| Regex::new(r"^[a-z0-9-]{1,40}$").expect("a fixed pattern").is_match(text))
}

/// `new URL(value).origin` of a relay address, or none when it is not one the relay may have.
pub fn clean_relay_url(value: &Value) -> Option<String> {
    let text = js::string(value);
    let url = url::Url::parse(&text).ok()?;
    let host = url.host_str().unwrap_or("");
    let local = ["127.0.0.1", "localhost", "[::1]"].contains(&host);
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return None;
    }
    let path = url.path();
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some_and(|query| !query.is_empty())
        || url.fragment().is_some_and(|fragment| !fragment.is_empty())
        || (path != "/" && !path.is_empty())
    {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

impl Setting {
    /// Null when the value is right, else what it should be.
    pub fn check(&self, value: &Value) -> Option<String> {
        let list = |item: fn(&Value) -> bool, max: usize, each: &str| {
            let good = value.as_array().is_some_and(|items| items.len() <= max && items.iter().all(item));
            (!good).then(|| format!("a list of up to {max} entries, each {each}"))
        };
        match &self.check {
            Check::Text(max) => (!plain_line(value, *max)).then(|| format!("a line of text, {max} characters at most")),
            Check::Flag => (!value.is_boolean()).then(|| "true or false".to_owned()),
            Check::OneOf(choices) => (!value.as_str().is_some_and(|text| choices.contains(&text))).then(|| format!("one of: {}", choices.join(", "))),
            Check::Whole(low, high) => {
                (!whole(value).is_some_and(|number| (*low..=*high).contains(&number))).then(|| format!("a whole number from {low} to {high}"))
            }
            Check::Addresses => list(address_ok, 8, "a name or address a phone can reach, without a port, such as server.example.com"),
            Check::Providers => list(provider_ok, 20, "a provider's id, such as claude"),
            Check::RelayUrl => clean_relay_url(value).is_none().then(|| "the relay's https address".to_owned()),
            Check::NullableText => (!(value.is_null() || plain_line(value, 1024))).then(|| "a line of text, 1024 characters at most".to_owned()),
        }
    }
}

/// The value at a dotted name, or none.
pub fn read<'a>(config: &'a Value, key: &str) -> Option<&'a Value> {
    let mut value = config;
    for step in key.split('.') {
        value = value.as_object()?.get(step)?;
    }
    Some(value)
}

fn write(config: &mut Value, key: &str, value: Value) {
    let steps: Vec<&str> = key.split('.').collect();
    let mut at = config;
    for step in &steps[..steps.len() - 1] {
        let fields = fields_of(at);
        let held = fields.entry((*step).to_owned()).or_insert_with(|| json!({}));
        if !held.is_object() {
            *held = json!({});
        }
        at = held;
    }
    fields_of(at).insert(steps[steps.len() - 1].to_owned(), value);
}

fn fields_of(value: &mut Value) -> &mut Map {
    if !value.is_object() {
        *value = json!({});
    }
    match value {
        Value::Object(fields) => fields,
        _ => unreachable!("made an object just above"),
    }
}

/// Every setting at its default.
pub fn defaults() -> Value {
    let mut config = json!({});
    for setting in &SETTINGS {
        write(&mut config, setting.name, (setting.default)());
    }
    config
}

/// Checks a whole config as it was read from a file: `(config, problems)`. `config` has every setting (what the file names,
/// else the default); `problems` is one sentence for each thing wrong, and empty for a good file.
pub fn validate(input: &Value) -> (Value, Vec<String>) {
    let mut problems = Vec::new();
    let mut config = defaults();
    // Partial configs predate the new-install default. Omission never grants consent.
    write(&mut config, "relay.enabled", json!(false));
    let Some(fields) = input.as_object() else {
        return (config, vec!["The config is one JSON object, such as { \"name\": \"Studio server\" }.".to_owned()]);
    };
    fn walk(fields: &Map, prefix: &str, config: &mut Value, problems: &mut Vec<String>) {
        for (name, inner) in fields {
            let key = if prefix.is_empty() { name.clone() } else { format!("{prefix}.{name}") };
            if let Some(known) = setting(&key) {
                match known.check(inner) {
                    Some(wanted) => problems.push(format!("{key} must be {wanted}.")),
                    None => write(config, &key, inner.clone()),
                }
            } else if let (Some(inner), true) = (inner.as_object(), SETTINGS.iter().any(|known| known.name.starts_with(&format!("{key}.")))) {
                walk(inner, &key, config, problems);
            } else {
                problems.push(format!("{key} is not a setting. Run `botkins config get` to see them all."));
            }
        }
    }
    walk(fields, "", &mut config, &mut problems);
    (config, problems)
}

/// A value typed on a command line, as the setting's kind: JSON when it reads as JSON, else the text itself.
pub fn parse_value(key: &str, raw: &str) -> Result<Value, String> {
    let Some(known) = setting(key) else { return Err(format!("{key} is not a setting. Run `botkins config get` to see them all.")) };
    let trimmed = js::trim(raw);
    let default = (known.default)();
    if default.is_array() {
        if trimmed.starts_with('[') {
            return serde_json::from_str(trimmed).map_err(|error| crate::client::json_message(trimmed, &error));
        }
        return Ok(Value::Array(if trimmed.is_empty() {
            Vec::new()
        } else {
            trimmed.split(',').map(|item| js::trim(item).to_owned()).filter(|item| !item.is_empty()).map(Value::from).collect()
        }));
    }
    if default.is_boolean() {
        let lower = trimmed.to_lowercase();
        if ["true", "on", "yes", "1"].contains(&lower.as_str()) {
            return Ok(json!(true));
        }
        if ["false", "off", "no", "0"].contains(&lower.as_str()) {
            return Ok(json!(false));
        }
        return Ok(json!(raw));
    }
    if default.is_number() {
        let digits = trimmed.strip_prefix('-').unwrap_or(trimmed);
        if !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return Ok(bk_base::json::number(js::parse_number(trimmed)));
        }
        return Ok(json!(raw));
    }
    if default.is_null() && ["null", "none", ""].contains(&trimmed.to_lowercase().as_str()) {
        return Ok(Value::Null);
    }
    Ok(json!(raw))
}

/// A config with one setting changed, or the one sentence that says why not.
pub fn with_setting(config: &Value, key: &str, value: Value) -> Result<Value, String> {
    let Some(known) = setting(key) else { return Err(format!("{key} is not a setting. Run `botkins config get` to see them all.")) };
    if let Some(wanted) = known.check(&value) {
        return Err(format!("{key} must be {wanted}."));
    }
    let mut next = config.clone();
    write(&mut next, key, value);
    Ok(next)
}

/// The settings whose values differ between two configs, by name.
pub fn changed(before: &Value, after: &Value) -> Vec<String> {
    SETTINGS.iter().filter(|setting| read(before, setting.name) != read(after, setting.name)).map(|setting| setting.name.to_owned()).collect()
}

/// What went wrong with a config file, and what to say of it.
pub struct Refused {
    pub message: String,
    pub problems: Vec<String>,
}

/// The config file, with the notes that reading it had for the person (to be shown on standard error).
pub fn load(file: &Path) -> Result<(Value, Vec<String>), Refused> {
    let name = file.display();
    let present = file.exists();
    let mut input = json!({});
    if present {
        let text = fs::read_to_string(file).unwrap_or_default();
        input = serde_json::from_str(&text).map_err(|error| {
            let why = crate::client::json_message(&text, &error);
            Refused { message: format!("The config file {name} is not JSON: {why}"), problems: vec![format!("The file is not JSON: {why}")] }
        })?;
    }
    let (mut config, problems) = validate(&input);
    if !problems.is_empty() {
        let count = if problems.len() == 1 { "a problem".to_owned() } else { format!("{} problems", problems.len()) };
        return Err(Refused { message: format!("The config file {name} has {count}:\n  {}", problems.join("\n  ")), problems });
    }
    let mut notes = Vec::new();
    let missing = |path: &[&str]| crate::jsv::at(&input, path).is_none();
    if missing(&["link", "enabled"]) || missing(&["relay", "enabled"]) || missing(&["relay", "url"]) {
        // Never copy the Link file into config: only these three public settings can carry over.
        let link = file.parent().unwrap_or(Path::new("")).join("data").join("link").join("link.json");
        let saved = match fs::read_to_string(&link) {
            Ok(text) => serde_json::from_str::<Value>(&text).unwrap_or_else(|_| json!({})),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok((if present { config } else { defaults() }, notes)),
            // Leave an unreadable identity to the host's locked-state handling.
            Err(_) => json!({}),
        };
        if missing(&["link", "enabled"]) {
            write(&mut config, "link.enabled", json!(saved.get("enabled") == Some(&json!(true))));
        }
        if missing(&["relay", "enabled"]) {
            write(&mut config, "relay.enabled", json!(crate::jsv::at(&saved, &["relay", "enabled"]) == Some(&json!(true))));
        }
        if missing(&["relay", "url"])
            && let Some(url) = crate::jsv::at(&saved, &["relay", "url"]).filter(|url| crate::jsv::yes(Some(url)))
        {
            match clean_relay_url(url) {
                Some(origin) => write(&mut config, "relay.url", json!(origin)),
                None => {
                    // A broken private relay address is not permission to connect to the public service.
                    write(&mut config, "relay.enabled", json!(false));
                    notes.push("Saved relay disabled: That relay address isn't valid. Use an https:// address.".to_owned());
                }
            }
        }
    }
    Ok((config, notes))
}

/// Writes the whole config, readable by the service's user only.
pub fn save(file: &Path, config: &Value) -> Result<Value, Refused> {
    let (whole, problems) = validate(config);
    if !problems.is_empty() {
        return Err(Refused { message: problems.join(" "), problems });
    }
    let system =
        |error: std::io::Error| Refused { message: crate::shared::node_error(&error, "open", Some(&file.display().to_string())), problems: Vec::new() };
    if let Some(parent) = file.parent() {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(parent).map_err(system)?;
    }
    // Written only while on: a version from before it refuses a setting it doesn't know.
    let mut written = whole.clone();
    if let Some(updates) = written.get_mut("updates").and_then(Value::as_object_mut)
        && updates.get("preview") != Some(&json!(true))
    {
        updates.shift_remove("preview");
    }
    write_atomic(file, &(js::stringify_indented(&written, 2) + "\n")).map_err(system)?;
    Ok(whole)
}

/// The data goes to a unique temp file next to the target, is flushed to the disk, and then replaces the target in one rename.
pub fn write_atomic(file: &Path, data: &str) -> std::io::Result<()> {
    let temp = format!("{}.{}.{}.tmp", file.display(), std::process::id(), bk_base::uuid());
    let result = (|| {
        let mut handle = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temp)?;
        handle.write_all(data.as_bytes())?;
        handle.sync_all()?;
        fs::rename(&temp, file)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}
