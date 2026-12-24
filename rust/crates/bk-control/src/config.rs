//! The terminal host's settings: one JSON file, `<root>/config.json`, that `botkins config get`,
//! `set` and `edit` read and write, checked whole before it is saved or used. Follows
//! `desktop/desktop/terminal/config.mjs`.
//!
//! Only what belongs to the host is here: how phones reach it, where its keys are kept, how much it
//! logs. Bots, chats, routines, tools and model choices are the workspace's own. Every setting has
//! a default, so a file that is missing, or names only some, is fine. A file that names something
//! unknown, or gives a value of the wrong kind, is refused with one line for each problem.

use std::{path::Path, sync::LazyLock};

use bk_base::{Error, Json, Map, Result, Value, js, json, json::whole};
use regex::Regex;

use crate::identity::write_atomic;

/// The port the phone link listens on unless it is told another.
pub const DEFAULT_PORT: i64 = 47610;
/// The relay phones reach this host through when they are away.
pub const DEFAULT_RELAY_URL: &str = "https://relay.botkins.app";
/// Where the host key that wraps secrets at rest may come from.
pub const SOURCES: [&str; 4] = ["auto", "systemd", "keychain", "file"];

/// One setting: how its value is checked, what it is at first, and what it is for.
pub struct Setting {
    pub key: &'static str,
    /// What the value should be, when it is not that; nothing when it is. `None` as the value is "nothing given".
    check: fn(Option<&Value>) -> Option<String>,
    pub default: fn() -> Value,
    pub about: &'static str,
    /// The running host picks it up only when it starts.
    pub restart: bool,
}

fn text_check(max: usize, value: Option<&Value>) -> Option<String> {
    let fine = value.and_then(Value::as_str).is_some_and(|text| js::len(text) <= max && !text.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}'));
    (!fine).then(|| format!("a line of text, {max} characters at most"))
}

fn flag(value: Option<&Value>) -> Option<String> {
    (!value.is_some_and(Value::is_boolean)).then(|| "true or false".into())
}

fn one_of(list: &[&str], value: Option<&Value>) -> Option<String> {
    (!value.and_then(Value::as_str).is_some_and(|text| list.contains(&text))).then(|| format!("one of: {}", list.join(", ")))
}

fn whole_between(low: i64, high: i64, value: Option<&Value>) -> Option<String> {
    (!value.and_then(whole).is_some_and(|number| (low..=high).contains(&number))).then(|| format!("a whole number from {low} to {high}"))
}

static ADDRESS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$").expect("a fixed pattern"));
static PROVIDER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9-]{1,40}$").expect("a fixed pattern"));

/// A name or an IPv4 address, with no port: phones use the link's own port at every address.
fn address(value: Option<&Value>) -> Option<String> {
    (!value.and_then(Value::as_str).is_some_and(|text| ADDRESS.is_match(text)))
        .then(|| "a name or address a phone can reach, without a port, such as server.example.com".into())
}

fn provider_id(value: Option<&Value>) -> Option<String> {
    (!value.and_then(Value::as_str).is_some_and(|text| PROVIDER.is_match(text))).then(|| "a provider's id, such as claude".into())
}

fn list_of(item: fn(Option<&Value>) -> Option<String>, max: usize, value: Option<&Value>) -> Option<String> {
    let fine = value.and_then(Value::as_array).is_some_and(|items| items.len() <= max && items.iter().all(|entry| item(Some(entry)).is_none()));
    (!fine).then(|| format!("a list of up to {max} entries, each {}", item(None).unwrap_or_default()))
}

/// A relay's address as its origin, or a sentence a person can read. Only https is accepted, and
/// http for this computer itself (local development).
pub fn clean_relay_url(value: &str) -> Result<String> {
    let bad = || Error::new("That relay address isn't valid. Use an https:// address.");
    let url = url::Url::parse(value).map_err(|_| bad())?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return Err(bad());
    }
    let named = !url.username().is_empty() || url.password().is_some();
    if named || url.query().is_some_and(|query| !query.is_empty()) || url.fragment().is_some_and(|hash| !hash.is_empty()) || !matches!(url.path(), "/" | "") {
        return Err(bad());
    }
    Ok(url.origin().ascii_serialization())
}

fn relay_url(value: Option<&Value>) -> Option<String> {
    let given = value.map_or_else(|| "undefined".to_owned(), js::string);
    clean_relay_url(&given).is_err().then(|| "the relay's https address".into())
}

/// Every setting, by its dotted name, in the order the command line lists them.
pub static SETTINGS: &[Setting] = &[
    Setting {
        key: "name",
        check: |v| text_check(60, v),
        default: || json!(""),
        about: "The name phones show for this computer. Empty: the computer's own name.",
        restart: false,
    },
    Setting { key: "link.enabled", check: flag, default: || json!(true), about: "Phone access: whether paired phones can reach this host.", restart: false },
    Setting {
        key: "link.port",
        check: |v| whole_between(1, 65535, v),
        default: || json!(DEFAULT_PORT),
        about: "The port the phone link listens on.",
        restart: true,
    },
    Setting {
        key: "link.announce",
        check: flag,
        default: || json!(true),
        about: "Announce the host on the local network (Bonjour), so a phone finds it by itself.",
        restart: true,
    },
    Setting {
        key: "link.addresses",
        check: |v| list_of(address, 8, v),
        default: || json!([]),
        about: "More names or addresses to offer phones in a pairing code, such as a public name or a tailnet address. Phones use the link's port at each.",
        restart: true,
    },
    Setting {
        key: "relay.enabled",
        check: flag,
        default: || json!(true),
        about: "Away from home: allow a phone on another network to reach this host through the relay while phone access is on.",
        restart: false,
    },
    Setting { key: "relay.url", check: relay_url, default: || json!(DEFAULT_RELAY_URL), about: "The relay's address.", restart: false },
    Setting {
        key: "relay.own",
        check: flag,
        default: || json!(false),
        about: "The relay at relay.url runs on this server and is the only way phones reach it, so a phone may turn on screen access through it. Only for a server like that.",
        restart: true,
    },
    Setting {
        key: "providers.only",
        check: |v| list_of(provider_id, 20, v),
        default: || json!([]),
        about: "Start only these model providers. Empty: all of them.",
        restart: true,
    },
    Setting {
        key: "secrets.source",
        check: |v| one_of(&SOURCES, v),
        default: || json!("auto"),
        about: "Where the host key that wraps secrets at rest comes from: auto, systemd, keychain or file.",
        restart: true,
    },
    Setting {
        key: "secrets.keyFile",
        check: |v| if v == Some(&Value::Null) { None } else { text_check(1024, v) },
        default: || Value::Null,
        about: "The key file for the source \"file\". Empty: host.key in the data folder.",
        restart: true,
    },
    Setting {
        key: "updates.check",
        check: flag,
        default: || json!(true),
        about: "Look for a new release now and then, and tell the paired phones when there is one.",
        restart: true,
    },
    Setting {
        key: "updates.auto",
        check: flag,
        default: || json!(false),
        about: "Install a new signed release without being asked, once no bot is in the middle of a turn.",
        restart: false,
    },
    Setting {
        key: "updates.preview",
        check: flag,
        default: || json!(false),
        about: "Preview builds: get new versions before they are finished, so they may have bugs.",
        restart: false,
    },
    Setting {
        key: "telemetry.enabled",
        check: flag,
        default: || json!(true),
        about: "Usage and diagnostics (docs/telemetry.md). false keeps it off for good: neither `botkins telemetry on` nor a phone can turn it on.",
        restart: false,
    },
    Setting {
        key: "logs.level",
        check: |v| one_of(&["error", "info", "debug"], v),
        default: || json!("info"),
        about: "How much the service logs.",
        restart: false,
    },
    Setting {
        key: "logs.lines",
        check: |v| whole_between(100, 100_000, v),
        default: || json!(5000),
        about: "How many recent log lines the service keeps in memory for `botkins logs`.",
        restart: true,
    },
];

/// The setting of this name.
pub fn setting(key: &str) -> Option<&'static Setting> {
    SETTINGS.iter().find(|setting| setting.key == key)
}

/// The value at a dotted name, or nothing.
pub fn read<'a>(config: &'a Value, key: &str) -> Option<&'a Value> {
    key.split('.').try_fold(config, |at, step| at.as_object().and_then(|fields| fields.get(step)))
}

fn write(config: &mut Value, key: &str, value: Value) {
    let steps: Vec<&str> = key.split('.').collect();
    let mut at = config;
    for step in &steps[..steps.len() - 1] {
        let fields = match at {
            Value::Object(fields) => fields,
            other => {
                *other = Value::Object(Map::new());
                other.as_object_mut().expect("made just above")
            }
        };
        let held = fields.entry((*step).to_owned()).or_insert_with(|| Value::Object(Map::new()));
        if !held.is_object() {
            *held = Value::Object(Map::new());
        }
        at = held;
    }
    if let Value::Object(fields) = at {
        fields.insert(steps[steps.len() - 1].to_owned(), value);
    }
}

/// Every setting at its default.
pub fn defaults() -> Value {
    let mut config = Value::Object(Map::new());
    for setting in SETTINGS {
        write(&mut config, setting.key, (setting.default)());
    }
    config
}

/// A whole config as it was read from a file: every setting (what the file names, else the
/// default), and one sentence for each thing wrong (none for a good file).
pub struct Checked {
    pub config: Value,
    pub problems: Vec<String>,
}

/// Checks a whole config as it was read from a file.
pub fn validate(input: &Value) -> Checked {
    let mut problems = Vec::new();
    let mut config = defaults();
    // Partial configs predate the new-install default. Omission never grants consent.
    write(&mut config, "relay.enabled", json!(false));
    let Some(fields) = input.as_object() else {
        return Checked { config, problems: vec!["The config is one JSON object, such as { \"name\": \"Studio server\" }.".into()] };
    };
    fn walk(fields: &Map, prefix: &str, config: &mut Value, problems: &mut Vec<String>) {
        for (name, inner) in fields {
            let key = if prefix.is_empty() { name.clone() } else { format!("{prefix}.{name}") };
            if let Some(known) = setting(&key) {
                match (known.check)(Some(inner)) {
                    Some(wanted) => problems.push(format!("{key} must be {wanted}.")),
                    None => write(config, &key, inner.clone()),
                }
            } else if inner.is_object() && SETTINGS.iter().any(|known| known.key.starts_with(&format!("{key}."))) {
                walk(inner.as_object().expect("an object"), &key, config, problems);
            } else {
                problems.push(format!("{key} is not a setting. Run `botkins config get` to see them all."));
            }
        }
    }
    walk(fields, "", &mut config, &mut problems);
    Checked { config, problems }
}

/// A value typed on a command line, as the setting's kind: JSON when it reads as JSON, else the
/// text itself.
pub fn parse_value(key: &str, raw: &Value) -> Result<Value> {
    let Some(known) = setting(key) else { return Err(Error::new(format!("{key} is not a setting. Run `botkins config get` to see them all."))) };
    let Some(raw_text) = raw.as_str() else { return Ok(raw.clone()) };
    let trimmed = js::trim(raw_text);
    let default = (known.default)();
    if default.is_array() {
        if trimmed.starts_with('[') {
            return serde_json::from_str(trimmed)
                .map_err(|_| Error::new(crate::json_error::message(trimmed).unwrap_or_else(|| "Unexpected end of JSON input".into())));
        }
        let items =
            if trimmed.is_empty() { Vec::new() } else { trimmed.split(',').map(js::trim).filter(|item| !item.is_empty()).map(|item| json!(item)).collect() };
        return Ok(Value::Array(items));
    }
    if default.is_boolean() {
        let lower = trimmed.to_ascii_lowercase();
        if ["true", "on", "yes", "1"].contains(&lower.as_str()) {
            return Ok(json!(true));
        }
        if ["false", "off", "no", "0"].contains(&lower.as_str()) {
            return Ok(json!(false));
        }
        return Ok(raw.clone());
    }
    if default.is_number() {
        let digits = trimmed.strip_prefix('-').unwrap_or(trimmed);
        if !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return Ok(json::number(js::parse_number(trimmed)));
        }
        return Ok(raw.clone());
    }
    if default.is_null() && ["null", "none", ""].contains(&trimmed.to_ascii_lowercase().as_str()) {
        return Ok(Value::Null);
    }
    Ok(raw.clone())
}

/// A config with one setting changed. A refusal of one sentence when the value is not that
/// setting's kind.
pub fn with_setting(config: &Value, key: &str, value: Value) -> Result<Value> {
    let Some(known) = setting(key) else { return Err(Error::new(format!("{key} is not a setting. Run `botkins config get` to see them all."))) };
    if let Some(wanted) = (known.check)(Some(&value)) {
        return Err(Error::new(format!("{key} must be {wanted}.")));
    }
    let mut next = config.clone();
    write(&mut next, key, value);
    Ok(next)
}

/// The settings whose values differ between two configs, by name.
pub fn changed(before: &Value, after: &Value) -> Vec<&'static str> {
    let shown = |config: &Value, key: &str| read(config, key).map(js::stringify);
    SETTINGS.iter().filter(|known| shown(before, known.key) != shown(after, known.key)).map(|known| known.key).collect()
}

/// A config file that can't be used, and why.
#[derive(Debug)]
pub struct Unusable {
    pub message: String,
    pub problems: Vec<String>,
}

impl std::fmt::Display for Unusable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// Reads the config file. An existing link may predate the first config write. A file that can't be
/// read as JSON, or that has a problem, is refused with the list of them.
pub fn load_config(file: &Path) -> std::result::Result<Value, Unusable> {
    let present = file.exists();
    let mut input = json!({});
    if present {
        let parsed = std::fs::read_to_string(file)
            .map_err(|error| error.to_string())
            .and_then(|text| serde_json::from_str::<Value>(&text).map_err(|error| error.to_string()));
        match parsed {
            Ok(value) => input = value,
            Err(error) => {
                return Err(Unusable {
                    message: format!("The config file {} is not JSON: {error}", file.display()),
                    problems: vec![format!("The file is not JSON: {error}")],
                });
            }
        }
    }
    let Checked { mut config, problems } = validate(&input);
    if !problems.is_empty() {
        let count = if problems.len() == 1 { "a problem".to_owned() } else { format!("{} problems", problems.len()) };
        return Err(Unusable { message: format!("The config file {} has {count}:\n  {}", file.display(), problems.join("\n  ")), problems });
    }
    if input.at("link").get("enabled").is_none() || input.at("relay").get("enabled").is_none() || input.at("relay").get("url").is_none() {
        // Never copy the link file into config: only these three public settings can carry over.
        let link_file = file.parent().unwrap_or(Path::new("")).join("data").join("link").join("link.json");
        let saved = match std::fs::read_to_string(&link_file) {
            Ok(text) => serde_json::from_str::<Value>(&text).unwrap_or(Value::Null),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(if present { config } else { defaults() }),
            // Leave an unreadable identity to the link store's own handling.
            Err(_) => Value::Null,
        };
        if input.at("link").get("enabled").is_none() {
            write(&mut config, "link.enabled", json!(saved.yes("enabled")));
        }
        if input.at("relay").get("enabled").is_none() {
            write(&mut config, "relay.enabled", json!(saved.at("relay").yes("enabled")));
        }
        if input.at("relay").get("url").is_none() && saved.at("relay").truthy("url") {
            match clean_relay_url(&js::string(saved.at("relay").at("url"))) {
                Ok(url) => write(&mut config, "relay.url", json!(url)),
                Err(error) => {
                    // A broken private relay address is not permission to connect to the public service.
                    write(&mut config, "relay.enabled", json!(false));
                    tracing::warn!("Saved relay disabled: {}", error.message());
                }
            }
        }
    }
    Ok(config)
}

/// What the file holds of a config: `updates.preview` only while it is on, because a version from
/// before it refuses a setting it doesn't know.
fn written(config: &Value) -> Value {
    let mut written = config.clone();
    if let Some(updates) = written.get_mut("updates").and_then(Value::as_object_mut)
        && updates.get("preview") != Some(&json!(true))
    {
        updates.shift_remove("preview");
    }
    written
}

/// Writes the whole config, readable by the host's user only.
pub fn save_config(file: &Path, config: &Value) -> std::result::Result<Value, Unusable> {
    let Checked { config: whole_config, problems } = validate(config);
    if !problems.is_empty() {
        return Err(Unusable { message: problems.join(" "), problems });
    }
    let failed = |error: std::io::Error| Unusable { message: error.to_string(), problems: Vec::new() };
    if let Some(folder) = file.parent() {
        use bk_base::os::DirBuilderExt;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(folder).map_err(failed)?;
    }
    write_atomic(file, format!("{}\n", js::stringify_indented(&written(&whole_config), 2)).as_bytes()).map_err(failed)?;
    Ok(whole_config)
}
