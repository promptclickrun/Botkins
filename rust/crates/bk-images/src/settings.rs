//! Image generation's settings (`images/settings.mjs`): which provider makes pictures, its model, the
//! default shape, and a server's address. Plain rules, no file, network or key.
//!
//! Kept in `<data>/images.json`. Keys are never here: each is in the credential vault under
//! [`key_id`], and Azure Foundry and the ChatGPT subscription reuse what their model providers
//! already keep. An address is where a key goes, so changing a server's address drops the key saved
//! for it.

use std::sync::LazyLock;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js};
use regex::Regex;

use crate::providers::{FAL_DEFAULT_MODEL, FAL_MODELS, GEMINI_DEFAULT_MODEL, GEMINI_MODELS, OPENAI_DEFAULT_MODEL, OPENAI_MODELS};

/// The five shapes a bot can ask for.
pub const IMAGE_ASPECTS: [&str; 5] = ["1:1", "3:2", "2:3", "16:9", "9:16"];
/// How Azure Foundry's models are reached.
pub const FOUNDRY_ROUTES: [&str; 3] = ["auto", "images", "mai"];
/// Where AUTOMATIC1111 / Forge listens unless the person says otherwise.
pub const A1111_DEFAULT: &str = "http://127.0.0.1:7860";
/// Where ComfyUI listens unless the person says otherwise.
pub const COMFY_DEFAULT: &str = "http://127.0.0.1:8188";

/// What the tool tells a bot when nothing makes pictures, in words it can pass on.
pub const NOT_SET_UP: &str = "Image making isn't set up on this computer. Tell the person to choose an image provider in Settings › Advanced › Image generation (OpenAI, a ChatGPT subscription, Azure Foundry, Gemini, fal, or a server of their own).";

/// What a provider needs for a key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyNeed {
    /// A key kept here.
    Own,
    /// A key only if the server needs one.
    Optional,
    /// Another provider's sign-in or key.
    Reuse,
    /// None.
    No,
}

/// What a provider's model has by default.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Model {
    /// This one.
    Is(&'static str),
    /// There is no default: the person names one.
    Required,
}

/// One way to make pictures.
#[derive(Clone, Copy, Debug)]
pub struct Provider {
    pub id: &'static str,
    pub name: &'static str,
    pub key: KeyNeed,
    /// The provider whose sign-in or key it uses.
    pub reuses: Option<&'static str>,
    /// It has an address the person sets, and this is where it starts.
    pub server: Option<&'static str>,
    pub model: Model,
    pub models: &'static [&'static str],
    /// It can change pictures it is given.
    pub edits: bool,
    pub key_url: Option<&'static str>,
    /// Its model is not the person's to choose.
    pub fixed_model: bool,
}

const fn provider(id: &'static str, name: &'static str, key: KeyNeed, model: Model, models: &'static [&'static str], edits: bool) -> Provider {
    Provider { id, name, key, reuses: None, server: None, model, models, edits, key_url: None, fixed_model: false }
}

/// The ways to make pictures, in the order settings lists them.
pub static PROVIDERS: [Provider; 8] = [
    Provider {
        key_url: Some("https://platform.openai.com/api-keys"),
        ..provider("openai", "OpenAI", KeyNeed::Own, Model::Is(OPENAI_DEFAULT_MODEL), &OPENAI_MODELS, true)
    },
    Provider {
        reuses: Some("codex"),
        fixed_model: true,
        ..provider("chatgpt", "ChatGPT subscription", KeyNeed::Reuse, Model::Is("gpt-image-2"), &["gpt-image-2"], true)
    },
    Provider { reuses: Some("foundry"), ..provider("foundry", "Azure Foundry", KeyNeed::Reuse, Model::Required, &[], true) },
    Provider {
        key_url: Some("https://aistudio.google.com/apikey"),
        ..provider("gemini", "Gemini", KeyNeed::Own, Model::Is(GEMINI_DEFAULT_MODEL), &GEMINI_MODELS, true)
    },
    Provider { key_url: Some("https://fal.ai/dashboard/keys"), ..provider("fal", "fal", KeyNeed::Own, Model::Is(FAL_DEFAULT_MODEL), &FAL_MODELS, true) },
    Provider { server: Some(""), ..provider("compatible", "OpenAI-compatible server", KeyNeed::Optional, Model::Required, &[], true) },
    Provider { server: Some(A1111_DEFAULT), ..provider("a1111", "AUTOMATIC1111 / Forge", KeyNeed::No, Model::Is(""), &[], true) },
    Provider { server: Some(COMFY_DEFAULT), ..provider("comfyui", "ComfyUI", KeyNeed::No, Model::Required, &[], false) },
];

/// A provider by its id.
pub fn provider_of(id: &str) -> Option<&'static Provider> {
    PROVIDERS.iter().find(|provider| provider.id == id)
}

/// The ids of the providers, in order.
pub fn provider_ids() -> Vec<&'static str> {
    PROVIDERS.iter().map(|provider| provider.id).collect()
}

/// Where each provider's own key is kept in the vault.
pub fn key_id(provider: &str) -> Option<&'static str> {
    match provider {
        "openai" => Some("images-openai"),
        "gemini" => Some("images-gemini"),
        "fal" => Some("images-fal"),
        "compatible" => Some("images-compatible"),
        _ => None,
    }
}

fn bad(message: impl Into<String>) -> Error {
    Error::coded("BAD_CONFIG", message)
}

fn blank(value: Option<&Value>) -> bool {
    matches!(value, None | Some(Value::Null)) || value.and_then(Value::as_str) == Some("")
}

fn model_name(text: &str) -> bool {
    static NAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[0-9A-Za-z_.:/@+\- ]{1,160}$").unwrap_or_else(|error| panic!("a pattern of this crate is wrong: {error}")));
    NAME.is_match(text)
}

/// A fal model id: owner/app, maybe with a path after it.
pub fn fal_model_id(text: &str) -> bool {
    static ID: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[A-Za-z0-9][0-9A-Za-z_.-]*/[0-9A-Za-z_.-]+(/[0-9A-Za-z_.-]+)*$")
            .unwrap_or_else(|error| panic!("a pattern of this crate is wrong: {error}"))
    });
    ID.is_match(text)
}

/// True for this computer and the private network: a name that never leaves it, or a private address.
pub fn is_local_host(hostname: &str) -> bool {
    let host = hostname.strip_prefix('[').unwrap_or(hostname);
    let host = host.strip_suffix(']').unwrap_or(host).to_lowercase();
    if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") {
        return true;
    }
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() == 4 && parts.iter().all(|part| (1..=3).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_digit())) {
        let number = |at: usize| parts[at].parse::<u32>().unwrap_or(0);
        let (a, b) = (number(0), number(1));
        return a == 127 || a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168) || (a == 169 && b == 254);
    }
    let hex = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    let head = |count: usize| host.get(..count).filter(|_| host.as_bytes().get(count) == Some(&b':'));
    host == "::1"
        || head(4).is_some_and(|head| head.starts_with('f') && matches!(head.as_bytes()[1], b'c' | b'd') && hex(&head[2..]))
        || head(4).is_some_and(|head| head.starts_with("fe") && matches!(head.as_bytes()[2], b'8' | b'9' | b'a' | b'b') && hex(&head[3..]))
}

/// A server's address, checked: `http` or `https`, no login, query or fragment; `http` only on this
/// computer or the private network.
pub fn server_address(value: &Value) -> Result<String> {
    let Some(text) = value.as_str().map(js::trim).filter(|text| !text.is_empty() && js::len(text) <= 300) else {
        return Err(bad("The server's address is a web address of at most 300 characters."));
    };
    let Ok(url) = url::Url::parse(text) else {
        return Err(bad("The server's address isn't a web address."));
    };
    let local = url.host_str().is_some_and(is_local_host);
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return Err(bad("The server's address has to start with https:// (http:// works only for this computer or your own network)."));
    }
    if !url.username().is_empty() || url.password().is_some_and(|password| !password.is_empty()) {
        return Err(bad("The server's address can't hold a user name or password. The key is kept apart."));
    }
    if url.query().is_some_and(|query| !query.is_empty()) || url.fragment().is_some_and(|fragment| !fragment.is_empty()) {
        return Err(bad("The server's address can't hold a query or a fragment."));
    }
    let path = url.path().trim_end_matches('/');
    Ok(format!("{}{path}", url.origin().ascii_serialization()))
}

/// The settings as they are kept.
#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    pub provider: Option<String>,
    pub aspect: String,
    pub models: Map,
    pub servers: Map,
    pub foundry_route: String,
}

impl Settings {
    /// The settings as the file holds them.
    pub fn to_value(&self) -> Value {
        bk_base::json!({"provider": self.provider, "aspect": self.aspect, "models": self.models, "servers": self.servers, "foundryRoute": self.foundry_route})
    }

    pub fn model_of(&self, id: &str) -> Option<&str> {
        self.models.text(id)
    }

    pub fn server_of(&self, id: &str) -> Option<&str> {
        self.servers.text(id)
    }
}

/// The settings as they are kept: unknown fields and bad values are dropped (a damaged file is no settings).
pub fn normalise(raw: &Value) -> Settings {
    let given = if raw.is_object() { raw } else { &Value::Null };
    let mut out = Settings {
        provider: given.text("provider").filter(|id| provider_of(id).is_some()).map(str::to_owned),
        aspect: given.text("aspect").filter(|aspect| IMAGE_ASPECTS.contains(aspect)).unwrap_or("1:1").to_owned(),
        models: Map::new(),
        servers: Map::new(),
        foundry_route: given.text("foundryRoute").filter(|route| FOUNDRY_ROUTES.contains(route)).unwrap_or("auto").to_owned(),
    };
    for spec in &PROVIDERS {
        if let Some(model) = given.at("models").text(spec.id).map(js::trim).filter(|model| model_name(model)).filter(|_| !spec.fixed_model) {
            out.models.put(spec.id, model);
        }
        if spec.server.is_some()
            && let Some(server) = given.at("servers").at(spec.id).as_str()
            && let Ok(address) = server_address(&Value::from(server))
        {
            out.servers.put(spec.id, address);
        }
    }
    if out.models.text("fal").is_some_and(|model| !fal_model_id(model)) {
        out.models.drop_field("fal");
    }
    out
}

/// What a change in the settings did.
#[derive(Clone, Debug, PartialEq)]
pub struct Applied {
    pub settings: Settings,
    /// The providers whose address changed, so the key saved for them is dropped.
    pub key_dropped: Vec<&'static str>,
}

/// What `Object.entries(value)` gives for a patch's `models` or `servers`: the keys of an object,
/// the indexes of a list or a text, nothing for the rest.
fn entries_of(value: &Value) -> Vec<(String, Value)> {
    match value {
        Value::Object(fields) => {
            // Keys that are whole numbers come first, in order, as JavaScript lists them.
            let index = |key: &str| key.parse::<u32>().ok().filter(|number| number.to_string() == key && *number < u32::MAX);
            let mut entries: Vec<(String, Value)> = fields.iter().map(|(key, value)| (key.clone(), value.clone())).collect();
            entries.sort_by_key(|(key, _)| index(key).map_or((1, 0), |number| (0, number)));
            entries
        }
        Value::Array(items) => items.iter().enumerate().map(|(at, item)| (at.to_string(), item.clone())).collect(),
        Value::String(text) => text.chars().enumerate().map(|(at, c)| (at.to_string(), Value::from(c.to_string()))).collect(),
        _ => Vec::new(),
    }
}

/// The settings after a change, checked; refuses with a sentence for the first thing wrong.
///
/// `patch` is `{ provider?: id | null, aspect?, models?: { [id]: string | null }, servers?: { [id]: string | null }, foundryRoute? }`.
pub fn apply(current: &Value, patch: &Value) -> Result<Applied> {
    let Some(fields) = patch.as_object() else {
        return Err(bad("The change has to be an object."));
    };
    for key in fields.keys() {
        if !["provider", "aspect", "models", "servers", "foundryRoute"].contains(&key.as_str()) {
            return Err(bad(format!("Image settings don't take \"{key}\".")));
        }
    }
    let mut next = normalise(current);
    let mut key_dropped = Vec::new();
    if let Some(provider) = fields.get("provider") {
        match provider {
            Value::Null => next.provider = None,
            Value::String(id) if provider_of(id).is_some() => next.provider = Some(id.clone()),
            _ => return Err(bad(format!("The image provider is one of {}.", provider_ids().join(", ")))),
        }
    }
    if let Some(aspect) = fields.get("aspect") {
        match aspect.as_str().filter(|aspect| IMAGE_ASPECTS.contains(aspect)) {
            Some(aspect) => next.aspect = aspect.to_owned(),
            None => return Err(bad(format!("The shape is one of {}.", IMAGE_ASPECTS.join(", ")))),
        }
    }
    if let Some(route) = fields.get("foundryRoute") {
        match route.as_str().filter(|route| FOUNDRY_ROUTES.contains(route)) {
            Some(route) => next.foundry_route = route.to_owned(),
            None => return Err(bad("The Azure route is auto, images or mai.")),
        }
    }
    for (id, model) in entries_of(fields.get("models").unwrap_or(&Value::Null)) {
        let Some(spec) = provider_of(&id) else {
            return Err(bad(format!("Unknown image provider {id}.")));
        };
        if spec.fixed_model {
            return Err(bad(format!("{} has one model.", spec.name)));
        }
        if blank(Some(&model)) {
            next.models.drop_field(&id);
            continue;
        }
        let Some(model) = model.as_str().map(js::trim).filter(|model| model_name(model)) else {
            return Err(bad("A model is its name at the provider: letters, digits, spaces and . _ : / @ + - (at most 160)."));
        };
        if id == "fal" && !fal_model_id(model) {
            return Err(bad("A fal model is named like fal-ai/flux/dev."));
        }
        next.models.put(&id, model);
    }
    for (id, address) in entries_of(fields.get("servers").unwrap_or(&Value::Null)) {
        let Some(spec) = provider_of(&id).filter(|spec| spec.server.is_some()) else {
            let name = provider_of(&id).map(|spec| spec.name).unwrap_or(if id == "constructor" { "Object" } else { id.as_str() });
            return Err(bad(format!("{name} has no address to set.")));
        };
        let before = next.servers.text(&id).map(str::to_owned);
        if blank(Some(&address)) {
            next.servers.drop_field(&id);
        } else {
            next.servers.put(&id, server_address(&address)?);
        }
        if next.servers.text(&id).map(str::to_owned) != before && key_id(&id).is_some() {
            key_dropped.push(spec.id);
        }
    }
    Ok(Applied { settings: next, key_dropped })
}

/// The model a provider uses: what the person set, else its default (none for a provider that has none).
pub fn model_for(settings: &Settings, id: &str) -> String {
    let Some(spec) = provider_of(id) else { return String::new() };
    if spec.fixed_model {
        return match spec.model {
            Model::Is(model) => model.to_owned(),
            Model::Required => String::new(),
        };
    }
    match settings.model_of(id).filter(|model| !model.is_empty()) {
        Some(model) => model.to_owned(),
        None => match spec.model {
            Model::Is(model) => model.to_owned(),
            Model::Required => String::new(),
        },
    }
}

/// A server's address: what the person set, else where it starts.
pub fn server_for(settings: &Settings, id: &str) -> String {
    settings
        .server_of(id)
        .filter(|server| !server.is_empty())
        .map(str::to_owned)
        .or_else(|| provider_of(id).and_then(|spec| spec.server).map(str::to_owned))
        .unwrap_or_default()
}

/// What Azure Foundry's model provider has.
#[derive(Clone, Debug, Default)]
pub struct FoundryFacts {
    pub endpoint: String,
    pub has_key: bool,
}

/// What `needs_for` looks at.
#[derive(Clone, Debug, Default)]
pub struct Facts {
    pub has_key: bool,
    pub foundry: FoundryFacts,
    pub signed_in: bool,
}

/// The one sentence on what a provider still needs, or nothing when it is ready.
pub fn needs_for(settings: &Settings, id: &str, facts: &Facts) -> Option<String> {
    let Some(spec) = provider_of(id) else {
        return Some("Unknown image provider.".into());
    };
    if id == "chatgpt" {
        return (!facts.signed_in).then(|| "Sign in to ChatGPT in Settings › Model providers › Codex.".into());
    }
    if id == "foundry" {
        if !facts.foundry.has_key || facts.foundry.endpoint.is_empty() {
            return Some("Set up Azure Foundry in Settings › Model providers (its endpoint and key).".into());
        }
        return model_for(settings, id).is_empty().then(|| "Name your Azure resource's image deployment.".into());
    }
    if spec.key == KeyNeed::Own && !facts.has_key {
        return Some(format!("Paste your {} key.", spec.name));
    }
    if id == "compatible" {
        let base = server_for(settings, id);
        if base.is_empty() {
            return Some("Add the server's address, like http://localhost:8080/v1.".into());
        }
        let local = url::Url::parse(&base).ok().and_then(|url| url.host_str().map(is_local_host)).unwrap_or(false);
        if !facts.has_key && !local {
            return Some("Paste the server's key. Only a server on this computer or your own network works without one.".into());
        }
    }
    if spec.model == Model::Required && model_for(settings, id).is_empty() {
        return Some(if id == "comfyui" { "Name the checkpoint ComfyUI should use." } else { "Name the model the server should use." }.into());
    }
    None
}

#[cfg(test)]
mod tests {
    use bk_base::json;

    use super::*;

    #[test]
    fn local_names_and_private_addresses_are_told_from_public_ones() {
        for local in [
            "localhost",
            "x.localhost",
            "box.local",
            "127.0.0.1",
            "10.0.0.5",
            "172.16.1.1",
            "172.31.0.1",
            "192.168.0.9",
            "169.254.1.1",
            "[::1]",
            "fd00::1",
            "fe80::1",
            "FC12::9",
        ] {
            assert!(is_local_host(local), "{local}");
        }
        for public in ["example.com", "172.32.0.1", "8.8.8.8", "fe70::1", "fcxx::1", "2001:db8::1", "localhost.example.com"] {
            assert!(!is_local_host(public), "{public}");
        }
    }

    #[test]
    fn a_server_address_keeps_its_origin_and_path_and_nothing_else() {
        assert_eq!(server_address(&json!(" http://localhost:8080/v1/ ")).unwrap(), "http://localhost:8080/v1");
        assert_eq!(server_address(&json!("https://api.example.com")).unwrap(), "https://api.example.com");
        for (given, said) in [
            (json!("http://example.com"), "The server's address has to start with https:// (http:// works only for this computer or your own network)."),
            (json!("https://u:p@example.com"), "The server's address can't hold a user name or password. The key is kept apart."),
            (json!("https://example.com/?a=1"), "The server's address can't hold a query or a fragment."),
            (json!("nope"), "The server's address isn't a web address."),
            (json!(5), "The server's address is a web address of at most 300 characters."),
        ] {
            assert_eq!(server_address(&given).unwrap_err().message(), said);
        }
    }

    #[test]
    fn a_change_is_checked_and_a_moved_server_loses_its_key() {
        let current = json!({"provider": "compatible", "servers": {"compatible": "http://localhost:1234/v1"}});
        let applied = apply(&current, &json!({"servers": {"compatible": "http://localhost:9999/v1"}, "aspect": "16:9"})).unwrap();
        assert_eq!(applied.key_dropped, vec!["compatible"]);
        assert_eq!(applied.settings.aspect, "16:9");
        assert!(apply(&current, &json!({"models": {"chatgpt": "x"}})).unwrap_err().message().contains("has one model"));
        assert_eq!(apply(&current, &json!({"zzz": 1})).unwrap_err().message(), "Image settings don't take \"zzz\".");
        assert_eq!(apply(&current, &json!([])).unwrap_err().message(), "The change has to be an object.");
    }
}
