//! What the person sets up: the pool of models and the roles each has, the level, and the policy
//! a piece of routed work carries.
//!
//! Follows router.mjs (`entryRoles`, `normalizeRoles`, `withRoles`, `routerField`, `inferTier`,
//! `modelFamily`, `policyField`, `childPolicy`, `routerChoice`).

use std::sync::OnceLock;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use regex::Regex;

use crate::policy::{MAX_DEPTH, TIERS, rank};

/// The provider id of the virtual model. No real provider ever has it.
pub const ROUTER_PROVIDER: &str = "botkins-router";
/// The model id of the virtual model.
pub const ROUTER_MODEL: &str = "router";
/// The levels of the virtual model.
pub const ROUTER_LEVELS: [&str; 3] = ["lite", "balanced", "ultra"];
/// The scopes the virtual model can be chosen for.
pub const ROUTER_SCOPES: [&str; 5] = ["global", "bot", "chat", "routines", "subagents"];
/// The calls Settings and the phone make.
pub const ROUTER_CALLS: [&str; 2] = ["routerStatus", "setRouter"];
/// The most models a pool holds.
pub const MAX_POOL: usize = 48;

fn fail<T>(message: &str) -> Result<T> {
    Err(Error::new(message))
}

/// Whether a model choice is the Botkins Router.
pub fn is_router_choice(choice: &Value) -> bool {
    choice.text("provider") == Some(ROUTER_PROVIDER)
}

/// The level of a router choice (balanced when it names none).
pub fn level_of(choice: &Value) -> &'static str {
    ROUTER_LEVELS.iter().find(|level| choice.text("reasoningEffort") == Some(level)).copied().unwrap_or("balanced")
}

/// The virtual model choice for a level.
pub fn router_choice(level: &str) -> Result<Value> {
    if !ROUTER_LEVELS.contains(&level) {
        return fail("The Botkins Router level is lite, balanced or ultra.");
    }
    Ok(json!({"provider": ROUTER_PROVIDER, "model": ROUTER_MODEL, "reasoningEffort": level}))
}

/// "provider/model", the key a pool entry and a catalog entry share.
pub fn pool_key(entry: &Value) -> String {
    let provider = if entry.at("provider").is_null() { String::new() } else { js::string(entry.at("provider")) };
    let model = match (entry.at("model"), entry.at("id")) {
        (model, _) if !model.is_null() => js::string(model),
        (_, id) if !id.is_null() => js::string(id),
        _ => String::new(),
    };
    format!("{provider}/{model}")
}

/// The roles of a pool entry, in order, the first being its primary `tier`. An entry saved before
/// multi-role (`tier` only) has that one role.
pub fn entry_roles(entry: &Value) -> Vec<String> {
    let mut roles: Vec<String> = Vec::new();
    for role in entry.list("roles").iter().filter_map(Value::as_str).filter(|role| TIERS.contains(role)) {
        if !roles.iter().any(|seen| seen == role) {
            roles.push(role.to_owned());
        }
    }
    if !roles.is_empty() {
        return roles;
    }
    entry.text("tier").filter(|tier| TIERS.contains(tier)).map(|tier| vec![tier.to_owned()]).unwrap_or_default()
}

/// Whether a pool entry has a role.
pub fn has_role(entry: &Value, tier: &str) -> bool {
    entry_roles(entry).iter().any(|role| role == tier)
}

/// An entry's strongest ranked role (fast < balanced < frontier), or none when it is only a reviewer.
pub fn top_tier(entry: &Value) -> Option<&'static str> {
    let best = entry_roles(entry).iter().filter_map(|role| rank(role)).max()?;
    Some(crate::policy::tier_of_rank(best))
}

/// Roles as saved, checked: `roles` and the legacy `tier` read the same way every time. Values that
/// aren't roles are dropped, duplicates removed, first-seen order kept. When an older client changed
/// `tier` away from `roles[0]` (it doesn't know `roles`), its `tier` is the newer choice and stands
/// alone. None when neither is given; refuses when a role was given but none is valid.
pub fn normalize_roles(entry: &Value) -> Result<Option<Vec<String>>> {
    let has_roles = entry.has("roles") && entry.is_object();
    if has_roles && !entry.at("roles").is_array() {
        return fail("A pool model's roles are a list.");
    }
    let tier = entry.get("tier");
    if let Some(tier) = tier
        && !tier.as_str().is_some_and(|tier| TIERS.contains(&tier))
    {
        return fail("A pool model's role is fast, balanced, frontier or reviewer.");
    }
    let mut roles: Vec<String> = Vec::new();
    if has_roles {
        for role in entry.list("roles").iter().filter_map(Value::as_str).filter(|role| TIERS.contains(role)) {
            if !roles.iter().any(|seen| seen == role) {
                roles.push(role.to_owned());
            }
        }
        if roles.is_empty() {
            return fail("Give each pool model at least one role: fast, balanced, frontier or reviewer.");
        }
    }
    if let Some(tier) = tier.and_then(Value::as_str)
        && roles.first().map(String::as_str) != Some(tier)
    {
        return Ok(Some(vec![tier.to_owned()]));
    }
    Ok(if roles.is_empty() { None } else { Some(roles) })
}

/// A pool entry with its roles: `tier` is always `roles[0]`; `roles` is kept only when there is more
/// than one.
pub fn with_roles(entry: &Value, roles: &[String]) -> Value {
    let mut out = Map::new();
    for (key, value) in entry.as_object().into_iter().flatten() {
        if key != "roles" && key != "tier" {
            out.insert(key.clone(), value.clone());
        }
    }
    out.insert("tier".into(), roles.first().cloned().map_or(Value::Null, Value::from));
    if roles.len() > 1 {
        out.insert("roles".into(), json!(roles));
    }
    Value::Object(out)
}

/// What JavaScript's `\s` takes in a class.
const SPACE: &str = r"\u0009-\u000d \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

fn big() -> &'static Regex {
    static BIG: OnceLock<Regex> = OnceLock::new();
    BIG.get_or_init(|| {
        Regex::new(&format!(r"(?-u:\b)(?:opus|fable|ultra|frontier|o1|o3|max|astra)(?-u:\b)|[-{SPACE}](?:pro|carbon)(?-u:\b)|(?-u:\b)sol(?-u:\b)|405b"))
            .expect("a fixed pattern")
    })
}

fn small() -> &'static Regex {
    static SMALL: OnceLock<Regex> = OnceLock::new();
    SMALL.get_or_init(|| {
        Regex::new(
            r"(?-u:\b)(?:mini|nano|flash|haiku|lite|small|instant|hydrogen|argon|luna|[1-9]b|1[0-4]b)(?-u:\b)|[-_](?:mini|nano|flash|lite|small|instant|hydrogen|argon|luna)(?-u:\b)",
        )
        .expect("a fixed pattern")
    })
}

fn small_word() -> &'static Regex {
    static WORD: OnceLock<Regex> = OnceLock::new();
    WORD.get_or_init(|| Regex::new(r"(?-u:\b)(?:mini|nano|terra|luna)(?-u:\b)").expect("a fixed pattern"))
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// `/gpt-?[5-9](?:\.\d+)?(?![-\s]?(mini|nano|terra|luna))\b/`: the engine backtracks over the
/// optional parts, and the pattern has a look-ahead, so it is followed by hand.
fn new_gpt(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut from = 0;
    while let Some(found) = text[from..].find("gpt") {
        let start = from + found + 3;
        from = from + found + 1;
        let mut tries = vec![start];
        if bytes.get(start) == Some(&b'-') {
            tries.insert(0, start + 1);
        }
        for after_dash in tries {
            if !matches!(bytes.get(after_dash), Some(b'5'..=b'9')) {
                continue;
            }
            let digit_end = after_dash + 1;
            let mut ends = Vec::new();
            if bytes.get(digit_end) == Some(&b'.') {
                let mut stop = digit_end + 1;
                while bytes.get(stop).is_some_and(u8::is_ascii_digit) {
                    stop += 1;
                }
                for end in (digit_end + 2..=stop).rev() {
                    ends.push(end);
                }
            }
            ends.push(digit_end);
            for end in ends {
                let rest = &text[end..];
                let after_space = rest.chars().next().filter(|c| *c == '-' || js::is_space(*c)).map_or("", |c| &rest[c.len_utf8()..]);
                let words = ["mini", "nano", "terra", "luna"];
                if words.iter().any(|word| rest.starts_with(word) || after_space.starts_with(word) && !after_space.is_empty()) {
                    continue;
                }
                if bytes.get(end).is_none_or(|byte| !is_word(*byte)) {
                    return true;
                }
            }
        }
    }
    false
}

/// A tier the router would guess for a model it has not been told about, from its id and name.
pub fn infer_tier(model: &Value) -> &'static str {
    let named = |value: &Value| if value.is_null() { String::new() } else { js::string(value) };
    let id = if !model.at("id").is_null() { named(model.at("id")) } else { named(model.at("model")) };
    let text = format!("{id} {}", named(model.at("name"))).to_lowercase();
    if big().is_match(&text) {
        return "frontier";
    }
    if new_gpt(&text) && !small_word().is_match(&text) {
        return "frontier";
    }
    if small().is_match(&text) {
        return "fast";
    }
    "balanced"
}

/// The router setting as saved, checked: `{ enabled, pool: [{ provider, model, source?, tier }],
/// preferPlan }`. Refuses with a sentence.
pub fn router_field(value: &Value) -> Result<Value> {
    if value.is_null() {
        return Ok(json!({"enabled": false, "pool": [], "preferPlan": false}));
    }
    let Some(fields) = value.as_object() else { return fail("Botkins Router settings are an object.") };
    let extra: Vec<&str> = fields.keys().map(String::as_str).filter(|key| !["enabled", "pool", "preferPlan"].contains(key)).collect();
    if !extra.is_empty() {
        return fail(&format!("Botkins Router settings don't take {}.", extra.join(", ")));
    }
    if fields.get("enabled").is_some_and(|enabled| !enabled.is_boolean()) {
        return fail("Choose on or off for Botkins Router.");
    }
    if fields.get("preferPlan").is_some_and(|prefer| !prefer.is_boolean()) {
        return fail("Choose on or off for preferring plan models.");
    }
    let empty = Value::Array(Vec::new());
    let pool = match fields.get("pool") {
        Some(pool) if !pool.is_null() => pool,
        _ => &empty,
    };
    let Some(pool) = pool.as_array() else { return fail("The Botkins Router pool is a list.") };
    if pool.len() > MAX_POOL {
        return fail(&format!("Keep the Botkins Router pool to {MAX_POOL} models."));
    }
    let mut seen: Vec<String> = Vec::new();
    let mut out: Vec<Value> = Vec::new();
    let named = "Each pool model names its provider and model.";
    for entry in pool {
        if !bk_base::json::truthy(entry) || !(entry.is_object() || entry.is_array()) {
            return fail(named);
        }
        let provider = entry.text("provider").map(js::trim).unwrap_or_default();
        let model = entry.text("model").map(js::trim).unwrap_or_default();
        let controls = |text: &str| text.chars().any(|c| c <= '\u{1f}');
        if provider.is_empty() || model.is_empty() || js::len(provider) > 64 || js::len(model) > 200 || controls(provider) || controls(model) {
            return fail(named);
        }
        if provider == ROUTER_PROVIDER {
            return fail("Botkins Router can't be in its own pool.");
        }
        let roles = match normalize_roles(entry)? {
            Some(roles) => roles,
            None => vec![infer_tier(&json!({"id": model})).to_owned()],
        };
        if let Some(source) = entry.get("source")
            && source.as_str().is_none_or(|source| js::len(source) > 64)
        {
            return fail("A pool model's source is a short name.");
        }
        let key = format!("{provider}/{model}");
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        let mut kept = json!({"provider": provider, "model": model});
        if let Some(source) = entry.filled("source") {
            kept.put("source", source);
        }
        out.push(with_roles(&kept, &roles));
    }
    Ok(json!({"enabled": fields.get("enabled") == Some(&Value::Bool(true)), "pool": out, "preferPlan": fields.get("preferPlan") == Some(&Value::Bool(true))}))
}

/// Whether the router can be chosen: on, with at least one pool model.
pub fn router_ready(settings: &Value) -> bool {
    let router = settings.at("router");
    router.yes("enabled") && !router.list("pool").is_empty()
}

/// The policy a piece of routed work carries: `{ level, job, depth }`. `job` is the id of the routed
/// run that began the job, so its whole cost can be read back. None for anything else.
pub fn policy_field(value: &Value) -> Option<Value> {
    let level = value.text("level").filter(|level| ROUTER_LEVELS.contains(level))?;
    let job = value.text("job").filter(|job| !job.is_empty() && js::len(job) <= 80)?;
    let depth = bk_base::json::whole(value.at("depth")).filter(|depth| *depth >= 0).map_or(0, |depth| depth.min(MAX_DEPTH));
    Some(json!({"level": level, "job": job, "depth": depth}))
}

/// The policy a child of `policy` inherits. Once depth reaches the most, it stays there so model
/// routing still works while recursive Critique and Cascade stop.
pub fn child_policy(policy: &Value) -> Option<Value> {
    let mut own = policy_field(policy)?;
    let depth = (own.whole("depth").unwrap_or(0) + 1).min(MAX_DEPTH);
    own.put("depth", depth);
    Some(own)
}

/// Task domains the decision model can name (shown on the trace).
pub const ROUTER_DOMAINS: [&str; 4] = ["frontend", "architecture", "debug_review", "general"];

/// The primary task domain from decision scores. Prefers the decision model's own choice when
/// confident, and falls back to the dimension scores.
pub fn task_domain(scores: &Value) -> &'static str {
    if scores.is_null() {
        return "general";
    }
    let number = |key: &str| scores.number(key).unwrap_or(0.0);
    let domain = scores.text("domain").and_then(|domain| ROUTER_DOMAINS.iter().find(|known| **known == domain)).copied();
    if let Some(domain) = domain.filter(|domain| *domain != "general") {
        let probability = scores.at("domainP").number(domain).unwrap_or(0.5);
        if probability >= 0.35 {
            return domain;
        }
    }
    if number("debugging") >= 0.45 {
        return "debug_review";
    }
    if number("reasoning") >= 0.5 && number("complexity") >= 0.45 && number("debugging") < 0.45 {
        return "architecture";
    }
    if number("code") >= 0.5 && number("debugging") >= 0.3 {
        return "debug_review";
    }
    domain.unwrap_or("general")
}

/// Hosts that sell many vendors' models: their provider id says nothing about the model's family.
const AGGREGATORS: [&str; 13] =
    ["openrouter", "copilot", "foundry", "azure", "bedrock", "vertex", "together", "fireworks", "groq", "ollama", "lmstudio", "keyed", "opencode"];

fn families() -> &'static Vec<(&'static str, Regex)> {
    static FAMILIES: OnceLock<Vec<(&'static str, Regex)>> = OnceLock::new();
    FAMILIES.get_or_init(|| {
        let b = r"(?-u:\b)";
        let make = |name: &'static str, pattern: String| (name, Regex::new(&format!("(?i){pattern}")).expect("a fixed pattern"));
        vec![
            make("anthropic", format!(r"{b}(?:claude|opus|sonnet|haiku|fable){b}|^anthropic/")),
            make("openai", format!(r"{b}(?:gpt|codex|chatgpt){b}|{b}o[134]{b}|^openai/|gpt-")),
            make("google", format!(r"{b}(?:gemini|gemma){b}|^google/")),
            make("xai", format!(r"{b}grok{b}|^x-?ai/")),
            make("deepseek", "deepseek".into()),
            make("qwen", format!(r"{b}qwen|^alibaba/")),
            make("meta", format!(r"{b}llama{b}|^meta(?:-llama)?/")),
            make("mistral", format!(r"{b}(?:mistral|mixtral|codestral|devstral){b}")),
            make("microsoft", format!(r"{b}(?:phi|mai)[-{SPACE}]")),
            make("moonshot", format!(r"{b}kimi{b}|moonshot")),
            make("zhipu", format!(r"{b}glm{b}")),
        ]
    })
}

fn provider_family(provider: &str) -> Option<&'static str> {
    Some(match provider {
        "claude" | "anthropic" => "anthropic",
        "codex" | "openai" | "chatgpt" => "openai",
        "gemini" | "google" => "google",
        "xai" | "grok" => "xai",
        "mistral" => "mistral",
        "deepseek" => "deepseek",
        _ => return None,
    })
}

/// The vendor family a model comes from (anthropic, openai, google, …), read from its id and name
/// first, so Claude on OpenRouter or Copilot is still Claude. A model nothing recognizes is a
/// family of its own (`model:<id>`).
pub fn model_family(model: &Value) -> String {
    let text_of = |value: &Value| if value.is_null() { String::new() } else { js::string(value) };
    let id = if !model.at("model").is_null() { text_of(model.at("model")) } else { text_of(model.at("id")) };
    let text = format!("{id} {}", text_of(model.at("name")));
    for (family, pattern) in families() {
        if pattern.is_match(&text) {
            return (*family).to_owned();
        }
    }
    let provider = text_of(model.at("provider")).to_lowercase();
    if !provider.is_empty()
        && !AGGREGATORS.contains(&provider.as_str())
        && let Some(family) = provider_family(&provider)
    {
        return family.to_owned();
    }
    format!("model:{}", id.to_lowercase())
}

/// The roles a catalog entry shows in Settings: its pool roles, else the tier it would be guessed at.
pub fn roles_or_guess(pool_entry: Option<&Value>, model: &Value) -> Vec<String> {
    match pool_entry {
        Some(entry) => entry_roles(entry),
        None => vec![infer_tier(model).to_owned()],
    }
}
