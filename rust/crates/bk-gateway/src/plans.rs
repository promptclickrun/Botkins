//! Which connection, address, API and model list a selection gets. Follows
//! `desktop/desktop/harness/connections.mjs`, `engines.mjs`, `desktop/desktop/modelnames.mjs` and
//! the parts of `desktop/desktop/harness/index.mjs` that say where a chat's model requests go
//! (`PLANS`, `planModel`, `gatewayModel`, `via`, `session`).
//!
//! These are plain functions of what they are given: the person's catalog, the gateway's address
//! and secret. The harness that runs a chat reads the answer as its inference configuration.

use std::{collections::HashMap, sync::LazyLock};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, refuse};
use regex::Regex;

use crate::{
    copilot::{CopilotApi, copilot_api},
    keyed::{KEYED, KEYED_IDS},
};

/// The provider whose runtime is the one harness.
pub const HOST: &str = "copilot";
/// The harness provider Pi.
pub const PI: &str = "pi";
/// The built-in Botkins harness.
pub const BOTKINS: &str = "botkins";
/// Copilot's model that the runtime itself chooses a model for: only the runtime can run it.
pub const COPILOT_AUTO: &str = "auto";

/// The harness a selection's turns go to when it isn't the provider's own: Pi or Botkins built-in.
fn is_gateway_runner(id: &str) -> bool {
    id == PI || id == BOTKINS
}

/// A plan the gateway answers for: the connection a harness is given for it.
pub struct GatewayPlan {
    /// The provider whose plan it is (`codex`, `claude`, `opencode`).
    pub id: &'static str,
    pub name: &'static str,
    pub title: &'static str,
    pub api: &'static str,
    pub path: &'static str,
    pub compat: Option<Value>,
    pub speed: bool,
}

/// The gateway connection IDs, shared by both built-in harnesses and standalone Pi.
pub fn gateway_plans() -> Vec<GatewayPlan> {
    vec![
        GatewayPlan {
            id: "codex",
            name: "botkins-chatgpt",
            title: "ChatGPT",
            api: "openai-responses",
            path: "/chatgpt",
            compat: Some(json!({"supportsDeveloperRole": false, "supportsLongCacheRetention": false})),
            speed: true,
        },
        GatewayPlan { id: "claude", name: "botkins-claude", title: "Claude", api: "anthropic-messages", path: "/claude", compat: None, speed: true },
        GatewayPlan {
            id: "opencode",
            name: "botkins-opencode",
            title: "OpenCode",
            api: "openai-completions",
            path: "/opencode",
            compat: Some(json!({"supportsDeveloperRole": false, "supportsStore": false, "promptCacheKeyMode": "enabled"})),
            speed: false,
        },
    ]
}

/// GitHub Copilot's gateway connection for one API its models speak.
pub struct CopilotConnection {
    pub api: CopilotApi,
    pub name: &'static str,
    pub title: &'static str,
    /// The format the connection speaks.
    pub wire: &'static str,
    pub auth_header: bool,
    pub compat: Option<Value>,
}

/// One connection for each API Copilot's models speak, since a connection has one.
pub fn copilot_connections() -> Vec<CopilotConnection> {
    vec![
        CopilotConnection {
            api: CopilotApi::Messages,
            name: "botkins-copilot-claude",
            title: "GitHub Copilot (Claude)",
            wire: "anthropic-messages",
            auth_header: false,
            compat: None,
        },
        CopilotConnection {
            api: CopilotApi::Responses,
            name: "botkins-copilot",
            title: "GitHub Copilot",
            wire: "openai-responses",
            auth_header: true,
            compat: None,
        },
        CopilotConnection {
            api: CopilotApi::Completions,
            name: "botkins-copilot-chat",
            title: "GitHub Copilot (Chat Completions)",
            wire: "openai-completions",
            auth_header: true,
            compat: Some(json!({"supportsDeveloperRole": false, "supportsStore": false})),
        },
    ]
}

/// The connections of the key providers: one for each API a provider's models speak. Chat
/// Completions keeps the provider's own name and the Responses API adds `-responses`.
pub fn key_connection(id: &str, api: &str) -> String {
    if api == "responses" { format!("{id}-responses") } else { id.to_owned() }
}

/// What a connection is called when a person is told how a model is reached, by the gateway's own source ids.
pub fn transport_label(source: &str) -> Option<String> {
    match source {
        "botkins-claude" => return Some("Claude SDK".into()),
        "botkins-chatgpt" => return Some("ChatGPT".into()),
        "botkins-opencode" => return Some("OpenCode".into()),
        _ => {}
    }
    if copilot_connections().iter().any(|each| each.name == source) {
        return Some("GitHub Copilot".into());
    }
    let id = source.strip_prefix("botkins-")?;
    KEYED_IDS
        .iter()
        .find(|key| id == key_connection(key, "completions") || id == key_connection(key, "responses"))
        .and_then(|key| crate::keyed::spec(key))
        .map(|spec| spec.name.to_owned())
}

/// A plan the Copilot runtime can use for model requests.
pub struct Plan {
    /// The provider whose plan it is.
    pub id: &'static str,
    /// The name the runtime knows the connection by.
    pub name: &'static str,
    /// `openai` or `anthropic`.
    pub kind: &'static str,
    pub wire_api: Option<&'static str>,
    pub path: &'static str,
    pub speed: bool,
}

/// The plans the Copilot runtime can use for model requests.
pub const PLANS: [Plan; 3] = [
    Plan { id: "codex", name: "chatgpt", kind: "openai", wire_api: Some("responses"), path: "/chatgpt", speed: true },
    Plan { id: "claude", name: "claude", kind: "anthropic", wire_api: None, path: "/claude", speed: true },
    Plan { id: "opencode", name: "opencode", kind: "openai", wire_api: Some("completions"), path: "/opencode", speed: false },
];

fn plan(id: &str) -> Option<&'static Plan> {
    PLANS.iter().find(|plan| plan.id == id)
}

const FAMILIES: [(&str, &str); 5] =
    [("opus", "Claude Opus"), ("sonnet", "Claude Sonnet"), ("haiku", "Claude Haiku"), ("fable", "Claude Fable"), ("mythos", "Claude Mythos")];
const WORDS: [(&str, &str); 15] = [
    ("gpt", "GPT"),
    ("ai", "AI"),
    ("api", "API"),
    ("oss", "OSS"),
    ("xl", "XL"),
    ("llama", "Llama"),
    ("glm", "GLM"),
    ("qwen", "Qwen"),
    ("grok", "Grok"),
    ("gemini", "Gemini"),
    ("claude", "Claude"),
    ("codex", "Codex"),
    ("deepseek", "DeepSeek"),
    ("mistral", "Mistral"),
    ("kimi", "Kimi"),
];

static PLAN_PREFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)^[a-z0-9_.-]+/").expect("a fixed pattern"));
static CONTEXT_MARK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[[^\]]*\]$").expect("a fixed pattern"));
static DATE_STAMP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[-_@]20[0-9]{6}$").expect("a fixed pattern"));
static LATEST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)[-_]latest$").expect("a fixed pattern"));
static CLAUDE_NEW: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^claude-([a-z]+)-([0-9]+)(?:[-.]([0-9]+))?$").expect("a fixed pattern"));
static CLAUDE_OLD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^claude-([0-9]+)(?:[-.]([0-9]+))?-([a-z]+)$").expect("a fixed pattern"));
static GPT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^gpt-([0-9][0-9a-z.]*)(?:-(.+))?$").expect("a fixed pattern"));

fn word(text: &str) -> String {
    let lower = text.to_lowercase();
    if let Some((_, written)) = WORDS.iter().find(|(key, _)| *key == lower) {
        return (*written).to_owned();
    }
    let mut chars = text.chars();
    match chars.next() {
        Some(first) if first.is_ascii_lowercase() && !text.bytes().any(|byte| byte.is_ascii_digit()) => {
            format!("{}{}", first.to_ascii_uppercase(), chars.as_str())
        }
        _ => text.to_owned(),
    }
}

fn split_words(text: &str, pattern: impl Fn(char) -> bool) -> Vec<String> {
    text.split(pattern).filter(|part| !part.is_empty()).map(word).collect()
}

/// A model id as a name: `gpt-6.2-sol` is "GPT-6.2 Sol", `claude-opus-5-5` is "Claude Opus 5.5". `alias`
/// says which model a family name stands for once a provider's catalog has said.
pub fn friendly_model(id: &str, alias: &dyn Fn(&str) -> Option<String>) -> String {
    let text = js::trim(id);
    if text.is_empty() {
        return String::new();
    }
    // The Copilot runtime's "<plan>/<model>", a route's context mark ("[1m]") and a date stamp are not part of the name.
    let text = PLAN_PREFIX.replace(text, "");
    let text = CONTEXT_MARK.replace(&text, "");
    let text = DATE_STAMP.replace(&text, "");
    let text = LATEST.replace(&text, "").into_owned();
    let lower = text.to_lowercase();
    if lower == "auto" {
        return "Auto".into();
    }
    if let Some((_, family)) = FAMILIES.iter().find(|(key, _)| *key == lower) {
        return match alias(&lower) {
            Some(known) => friendly_model(&known, alias),
            None => (*family).to_owned(),
        };
    }
    let family = |key: &str| FAMILIES.iter().find(|(name, _)| *name == key).map(|(_, family)| *family);
    if let Some(found) = CLAUDE_NEW.captures(&lower)
        && let Some(name) = family(&found[1])
    {
        return format!("{name} {}{}", &found[2], found.get(3).map_or(String::new(), |minor| format!(".{}", minor.as_str())));
    }
    if let Some(found) = CLAUDE_OLD.captures(&lower)
        && let Some(name) = family(&found[3])
    {
        return format!("{name} {}{}", &found[1], found.get(2).map_or(String::new(), |minor| format!(".{}", minor.as_str())));
    }
    if let Some(found) = GPT.captures(&lower) {
        let mut parts = vec![format!("GPT-{}", &found[1])];
        if let Some(rest) = found.get(2) {
            parts.extend(split_words(rest.as_str(), |char| char == '-' || char == '_'));
        }
        return parts.join(" ");
    }
    split_words(&text, |char| char == '-' || char == '_' || js::is_space(char)).join(" ")
}

/// JavaScript's `value?.length > 0`: a non-empty list, or a non-empty string.
fn has_length(value: &Value) -> bool {
    match value {
        Value::Array(list) => !list.is_empty(),
        Value::String(text) => !text.is_empty(),
        _ => false,
    }
}

/// A model's name: the one it has, else its id made readable.
fn name_of(model: &Value, alias: &dyn Fn(&str) -> Option<String>) -> Value {
    if model.at("name").is_null() { friendly_model(&js::string(model.at("id")), alias).into() } else { model.at("name").clone() }
}

/// A plan's model as the Copilot runtime is told of it. The runtime can't look these models up, and
/// what it isn't told it assumes. A value the provider doesn't state is left out.
pub fn plan_model(provider: &str, model: &Value, alias: &dyn Fn(&str) -> Option<String>) -> Value {
    let (window, output) = (model.at("contextWindow"), model.at("maxOutput"));
    let prompt = if !model.at("maxPrompt").is_null() {
        model.at("maxPrompt").clone()
    } else if truthy(window) && truthy(output) && js::to_number(window) > js::to_number(output) {
        json::number(js::to_number(window) - js::to_number(output))
    } else {
        window.clone()
    };
    let mut out = Map::new();
    out.insert("id".into(), model.at("id").clone());
    out.insert("provider".into(), provider.into());
    out.insert("name".into(), name_of(model, alias));
    for (key, value) in [("maxPromptTokens", &prompt), ("maxContextWindowTokens", window), ("maxOutputTokens", output)] {
        if truthy(value) {
            out.insert(key.into(), value.clone());
        }
    }
    let mut supports = Map::new();
    if let Some(vision) = model.flag("vision") {
        supports.insert("vision".into(), vision.into());
    }
    if let Some(tools) = model.flag("tools") {
        supports.insert("toolCalls".into(), tools.into());
    }
    supports.insert("reasoningEffort".into(), has_length(model.at("efforts")).into());
    out.insert("capabilities".into(), json!({"supports": supports}));
    Value::Object(out)
}

/// Extended thinking levels for Pi: `xhigh` and `max` are unsupported unless named, and `off` maps
/// to `none` when offered.
fn pi_thinking_level_map(efforts: &Value) -> Option<Value> {
    let list = efforts.as_array().filter(|list| !list.is_empty())?;
    let has = |level: &str| list.iter().any(|each| each.as_str() == Some(level));
    let mut map = Map::new();
    if has("none") {
        map.insert("off".into(), "none".into());
    }
    if has("xhigh") {
        map.insert("xhigh".into(), "xhigh".into());
    }
    if has("max") {
        map.insert("max".into(), "max".into());
    }
    (!map.is_empty()).then_some(Value::Object(map))
}

/// The model record shared by Botkins harnesses and Pi. Pi needs a window and a reply size; a model
/// that states neither gets Pi's own defaults. A model that thinks only adaptively says so.
pub fn gateway_model(model: &Value, compat: Option<&Value>, alias: &dyn Fn(&str) -> Option<String>) -> Value {
    let told = if truthy(model.at("adaptiveThinking")) {
        let mut told = compat.and_then(Value::as_object).cloned().unwrap_or_default();
        told.insert("forceAdaptiveThinking".into(), true.into());
        Some(Value::Object(told))
    } else {
        compat.cloned()
    };
    let mut out = Map::new();
    if let Some(told) = told {
        out.insert("compat".into(), told);
    }
    out.insert("id".into(), model.at("id").clone());
    out.insert("name".into(), name_of(model, alias));
    out.insert("reasoning".into(), has_length(model.at("efforts")).into());
    if let Some(map) = pi_thinking_level_map(model.at("efforts")) {
        out.insert("thinkingLevelMap".into(), map);
    }
    out.insert("input".into(), if model.no("vision") { json!(["text"]) } else { json!(["text", "image"]) });
    out.insert("contextWindow".into(), if model.at("contextWindow").is_null() { 128_000.into() } else { model.at("contextWindow").clone() });
    // What one prompt may hold, where the provider allows less than the window: a chat is compacted by it.
    if let Some(prompt) = model.at("maxPrompt").as_u64().filter(|prompt| *prompt > 0) {
        out.insert("maxPrompt".into(), prompt.into());
    }
    out.insert("maxTokens".into(), if model.at("maxOutput").is_null() { 16_384.into() } else { model.at("maxOutput").clone() });
    // The plan pays; Pi counts nothing.
    out.insert("cost".into(), json!({"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}));
    Value::Object(out)
}

/// Compatibility settings for key providers: the system role (every host takes it), and OpenRouter's reasoning format.
pub fn key_compat(id: &str) -> Value {
    let mut compat = json!({"supportsDeveloperRole": false, "supportsLongCacheRetention": false});
    if id == "openrouter" {
        compat.put("thinkingFormat", "openrouter");
    }
    compat
}

/// Both built-in harnesses share the `botkins` provider and its conversation ids.
pub const DEFAULT_HARNESS_ENGINE: &str = "botkins";
/// The older harness.
pub const LEGACY_HARNESS_ENGINE: &str = "legacy";
/// What a harness engine can be.
pub const HARNESS_ENGINE_VALUES: [&str; 2] = [DEFAULT_HARNESS_ENGINE, LEGACY_HARNESS_ENGINE];

/// Reads old workspaces, session ownership and older clients. Never defaults an invalid write.
pub fn normalize_harness_engine(value: &Value) -> Option<&'static str> {
    match value.as_str()? {
        "next" | DEFAULT_HARNESS_ENGINE => Some(DEFAULT_HARNESS_ENGINE),
        "standard" | LEGACY_HARNESS_ENGINE => Some(LEGACY_HARNESS_ENGINE),
        _ => None,
    }
}

/// Older snapshots can carry the selection on a row or on its model. An engine is never inferred
/// from a model id, session reference, task title, or the current preference.
pub fn migrate_harness_row(row: &mut Value) {
    if !row.is_object() {
        return;
    }
    fn migrate(record: &mut Value) {
        if !record.is_object() {
            return;
        }
        for field in ["harnessEngine", "harness"] {
            if let Some(id) = normalize_harness_engine(record.at(field))
                && record.text(field) != Some(id)
            {
                record.put(field, id);
            }
        }
    }
    migrate(row);
    if let Some(model) = row.get_mut("model") {
        migrate(model);
    }
}

/// What `via` needs to know of the app.
pub struct Via<'a> {
    /// Whether a provider (a harness) is registered.
    pub registered: &'a dyn Fn(&str) -> bool,
    /// Whether the Copilot runtime is there.
    pub host: bool,
    /// Whether the Copilot runtime can lend its sign-in.
    pub relay: bool,
}

/// The harnesses a person can choose between, in the order the next is tried when one's program is missing.
pub const HARNESSES: [&str; 4] = [BOTKINS, PI, "provider", "copilot"];

/// A stored harness choice, or the default when it names none of them.
pub fn harness_field(value: &str) -> &'static str {
    HARNESSES.iter().copied().find(|each| *each == value).unwrap_or(BOTKINS)
}

/// Who runs a selection's model turns: `pi` or `botkins` (the gateway's harnesses), `copilot` (the
/// Copilot runtime), or none (the provider runs them itself). `owner` is the provider the model
/// belongs to and `choice` the person's harness setting.
pub fn via(owner: &str, choice: &str, app: &Via) -> Option<&'static str> {
    let runner = |id: &str| match id {
        PI => Some(PI),
        BOTKINS => Some(BOTKINS),
        _ => None,
    };
    if KEYED_IDS.contains(&owner) {
        // A key provider has no program, so every choice has a route.
        return match (runner(choice), choice) {
            (Some(id), _) => (app.registered)(id).then_some(id),
            (None, "copilot") => app.host.then_some(HOST),
            _ => (app.registered)(PI).then_some(PI),
        };
    }
    if owner == HOST {
        let id = runner(choice).filter(|id| (app.registered)(id))?;
        // "Auto" too: the relay asks GitHub which model it is (`copilot.rs`).
        return app.relay.then_some(id);
    }
    plan(owner)?;
    if choice == "copilot" && app.host {
        return Some(HOST);
    }
    runner(choice).filter(|id| (app.registered)(id))
}

/// What `session` is given.
pub struct SessionInput<'a> {
    /// The gateway's address and this run's secret.
    pub base: &'a str,
    pub secret: &'a str,
    /// The selection: `{ model, reasoningEffort?, fastMode? }`.
    pub selection: &'a Value,
    /// The provider the model belongs to.
    pub owner: &'a str,
    /// The API the owner speaks the selected model in, when the owner is a key provider.
    pub owner_api: Option<&'a str>,
    /// Who runs the chat: `pi`, `botkins` or `copilot`.
    pub route: &'a str,
    /// The chat's session id, which a Claude plan's route carries.
    pub session_id: Option<&'a str>,
    /// Every provider's models: `{ provider, id, available?, … }`.
    pub catalog: &'a [Value],
    /// The registered key providers and their names.
    pub keyed: &'a [(String, String)],
    /// Whether the Copilot relay is there.
    pub copilot: bool,
    /// Which API each Copilot model speaks, as GitHub lists it.
    pub apis: &'a HashMap<String, CopilotApi>,
    pub alias: &'a dyn Fn(&str) -> Option<String>,
}

struct Group {
    id: String,
    api: &'static str,
    connection: String,
    title: String,
    models: Vec<Value>,
}

/// What the harness is given to run a selection: `{ model, inference }`. `model` names the selection
/// the harness's way; `inference` is the connections to the gateway and the models each plan offers,
/// so a chat can change model without a new session.
pub fn session(input: &SessionInput) -> Result<Value> {
    let SessionInput { base, secret, selection, owner, route, alias, .. } = *input;
    let Some(model_id) = selection.text("model").filter(|model| !js::trim(model).is_empty()) else { refuse!("No model selected for this session.") };
    let keyed_owner = KEYED_IDS.contains(&owner);
    let speed = selection.text("fastMode");
    let speed_path = match speed {
        Some(speed @ ("fast" | "ultrafast")) => format!("/{speed}"),
        _ => String::new(),
    };
    let claude_session = input.session_id.map(js::trim).filter(|id| !id.is_empty()).map(|id| format!("/s/{}", js::encode_component(id))).unwrap_or_default();
    let listed = |id: &str| -> Vec<Value> {
        let mut list: Vec<Value> = input.catalog.iter().filter(|model| model.text("provider") == Some(id) && !model.no("available")).cloned().collect();
        // The chosen model is offered even when its provider's list couldn't be read just now.
        if id == owner && !list.iter().any(|model| model.text("id") == Some(model_id)) {
            let mut entry = Map::new();
            entry.insert("id".into(), model_id.into());
            entry.insert("name".into(), friendly_model(model_id, alias).into());
            entry.insert("efforts".into(), selection.filled("reasoningEffort").map(|effort| vec![Value::from(effort)]).unwrap_or_default().into());
            if keyed_owner {
                entry.insert("api".into(), input.owner_api.unwrap_or("completions").into());
            }
            list.push(Value::Object(entry));
        }
        list
    };
    let keyed = || -> Vec<Group> {
        let mut groups = Vec::new();
        for (id, name) in input.keyed.iter().filter(|(id, _)| KEYED_IDS.contains(&id.as_str())) {
            let label = if name.is_empty() { crate::keyed::spec(id).map_or("", |spec| spec.name) } else { name.as_str() };
            for api in ["completions", "responses"] {
                let models: Vec<Value> =
                    listed(id).into_iter().filter(|model| (if model.text("api") == Some("responses") { "responses" } else { "completions" }) == api).collect();
                if !models.is_empty() {
                    groups.push(Group {
                        id: id.clone(),
                        api,
                        connection: key_connection(id, api),
                        title: format!("{label}{}", if api == "responses" { " (Responses)" } else { "" }),
                        models,
                    });
                }
            }
        }
        groups
    };
    // The connection that serves the selected model, when its provider is a key provider.
    let key_source = || -> String {
        let api = input
            .owner_api
            .map(str::to_owned)
            .or_else(|| listed(owner).iter().find(|model| model.text("id") == Some(model_id)).and_then(|model| model.text("api").map(str::to_owned)))
            .unwrap_or_else(|| "completions".into());
        key_connection(owner, &api)
    };
    let effort = |model: &mut Map| {
        if let Some(effort) = selection.filled("reasoningEffort") {
            model.insert("reasoningEffort".into(), effort.into());
        }
    };
    if is_gateway_runner(route) {
        let copilot_models: Vec<Value> =
            // "Auto" speaks the API of the model GitHub chose, which is asked for when a chat is on it.
            if input.copilot {
                listed(HOST).into_iter().filter(|model| model.text("id") != Some(COPILOT_AUTO) || model_id == COPILOT_AUTO).collect()
            } else {
                Vec::new()
            };
        let api_of = |id: &str| input.apis.get(id).copied().unwrap_or_else(|| copilot_api(id, &[]));
        let mut providers: Vec<Value> = Vec::new();
        for each in gateway_plans() {
            let models = listed(each.id);
            if models.is_empty() {
                continue;
            }
            let mut config = Map::new();
            config.insert("name".into(), each.title.into());
            config.insert(
                "baseUrl".into(),
                format!(
                    "{base}{}{}{}",
                    each.path,
                    if each.id == "claude" { claude_session.as_str() } else { "" },
                    if each.speed { speed_path.as_str() } else { "" }
                )
                .into(),
            );
            config.insert("api".into(), each.api.into());
            config.insert("apiKey".into(), secret.into());
            if each.api != "anthropic-messages" {
                config.insert("authHeader".into(), true.into());
            }
            config.insert("models".into(), models.iter().map(|model| gateway_model(model, each.compat.as_ref(), alias)).collect::<Vec<_>>().into());
            providers.push(json!({"name": each.name, "config": config}));
        }
        // Copilot's connections: the harness header carries this run's secret; the gateway signs the request.
        for each in copilot_connections() {
            let models: Vec<&Value> = copilot_models.iter().filter(|model| api_of(model.text("id").unwrap_or_default()) == each.api).collect();
            if models.is_empty() {
                continue;
            }
            let mut config = Map::new();
            config.insert("name".into(), each.title.into());
            config.insert("baseUrl".into(), format!("{base}/copilot").into());
            config.insert("api".into(), each.wire.into());
            config.insert("apiKey".into(), secret.into());
            if each.auth_header {
                config.insert("authHeader".into(), true.into());
            }
            config.insert("models".into(), models.into_iter().map(|model| gateway_model(model, each.compat.as_ref(), alias)).collect::<Vec<_>>().into());
            providers.push(json!({"name": each.name, "config": config}));
        }
        // A key provider's connection to the gateway: the Bearer header carries this run's secret, never the key.
        for group in keyed() {
            let compat = key_compat(&group.id);
            providers.push(json!({"name": format!("botkins-{}", group.connection), "config": {
                "name": group.title,
                "baseUrl": format!("{base}/key/{}", group.id),
                "api": if group.api == "responses" { "openai-responses" } else { "openai-completions" },
                "apiKey": secret,
                "authHeader": true,
                "models": group.models.iter().map(|model| gateway_model(model, Some(&compat), alias)).collect::<Vec<_>>(),
            }}));
        }
        let source = if keyed_owner {
            format!("botkins-{}", key_source())
        } else if owner == HOST {
            copilot_connections().iter().find(|each| each.api == api_of(model_id)).map(|each| each.name.to_owned()).unwrap_or_default()
        } else {
            let Some(each) = gateway_plans().into_iter().find(|each| each.id == owner) else {
                return Err(Error::new(format!("No gateway connection for {owner}.")));
            };
            each.name.to_owned()
        };
        let mut model = Map::new();
        model.insert("model".into(), model_id.into());
        model.insert("source".into(), source.into());
        effort(&mut model);
        return Ok(json!({"model": model, "inference": {"providers": providers}}));
    }
    let mut models: Vec<Value> = Vec::new();
    for each in &PLANS {
        for model in listed(each.id) {
            models.push(plan_model(each.name, &model, alias));
        }
    }
    // The Copilot runtime reaches a key provider as an OpenAI connection, in the API the model speaks.
    let groups = keyed();
    for group in &groups {
        for model in &group.models {
            models.push(plan_model(&group.connection, model, alias));
        }
    }
    let named: Vec<&str> = models.iter().filter_map(|model| model.text("provider")).collect();
    let source = if keyed_owner {
        key_source()
    } else {
        let Some(own) = plan(owner) else { return Err(Error::new(format!("No plan connection for {owner}."))) };
        own.name.to_owned()
    };
    let mut providers: Vec<Value> = Vec::new();
    for each in PLANS.iter().filter(|each| named.contains(&each.name)) {
        let mut entry = Map::new();
        entry.insert("name".into(), each.name.into());
        entry.insert("type".into(), each.kind.into());
        if let Some(wire) = each.wire_api {
            entry.insert("wireApi".into(), wire.into());
        }
        entry.insert(
            "baseUrl".into(),
            format!(
                "{base}{}{}{}",
                each.path,
                if each.id == "claude" { claude_session.as_str() } else { "" },
                if each.speed { speed_path.as_str() } else { "" }
            )
            .into(),
        );
        entry.insert("bearerToken".into(), secret.into());
        providers.push(Value::Object(entry));
    }
    for group in &groups {
        providers.push(
            json!({"name": group.connection, "type": "openai", "wireApi": group.api, "baseUrl": format!("{base}/key/{}", group.id), "bearerToken": secret}),
        );
    }
    let mut model = Map::new();
    model.insert("model".into(), model_id.into());
    model.insert("source".into(), source.into());
    effort(&mut model);
    Ok(json!({"model": model, "inference": {"providers": providers, "models": models}}))
}

/// The name a key provider goes by when the person gave none.
pub fn keyed_name(id: &str) -> &'static str {
    KEYED.iter().find(|spec| spec.id == id).map_or("", |spec| spec.name)
}
