//! Voice: the choices, the providers' keys and the local speech models (`control-voice.mjs`).
//!
//! Each call wraps the app's own call, which checks what it is given. Three rules hold here: a
//! provider's key goes in and never comes out; an address is where a provider's key goes, so setting
//! one needs the person's yes (the mark `{ agreed: true }`); and a provider is asked for its lists
//! only at the address the app has saved, never one that a caller gives.

use std::sync::LazyLock;

use bk_base::{Json, Result, Value, js, json};
use regex::Regex;

use crate::api::{Api, Req, bad, coded};

const KEY_PROVIDERS: [&str; 5] = ["openai", "azure", "elevenlabs", "gemini", "custom"];

/// What a refusal says when a caller sets an address with no mark.
pub const ADDRESS_NEEDS_A_YES: &str = "Setting a voice provider's address removes the key that is saved for it: a key is for the address that it was given for. Show that to the person, and give `{ \"agreed\": true }` after the choices (on the command line, `botkins voice set <provider> --address <url>`, which asks for the key for the new address next).";
const ADDRESS_PLACE: &str =
    "An address is set as { providers: { openai: { baseUrl }, azure: { endpoint }, custom: { baseUrl } } }. Nothing else of a provider is set here.";
/// The one field that is the address of each provider that has one.
const ADDRESS_FIELDS: [(&str, &str); 3] = [("openai", "baseUrl"), ("azure", "endpoint"), ("custom", "baseUrl")];
/// The sections and fields of `voice.set`: the choices. (An address is `providers`, with the mark.)
const VOICE_FIELDS: [(&str, &[&str]); 3] =
    [("stt", &["provider", "model", "language"]), ("tts", &["provider", "model", "voice", "speed", "auto"]), ("live", &["provider", "model", "voice"])];

/// A name that is, or could be, a place that a request goes to.
fn address_like(name: &str) -> bool {
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)url|uri|address|endpoint|host|region|server|domain|origin").expect("a fixed pattern"));
    PATTERN.is_match(name)
}

/// How a name is shown in a refusal: as it is when it is short and plain, else not at all.
fn shown<'a>(name: &'a str, otherwise: &'a str) -> &'a str {
    static PLAIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_.-]+$").expect("a fixed pattern"));
    if js::len(name) <= 40 && PLAIN.is_match(name) { name } else { otherwise }
}

fn refuse_address(agreed: bool) -> bk_base::Error {
    if agreed { bad(ADDRESS_PLACE) } else { coded("NEEDS_YES", ADDRESS_NEEDS_A_YES) }
}

/// An object with something in it.
fn filled(value: &Value) -> Option<&bk_base::Map> {
    value.as_object().filter(|fields| !fields.is_empty())
}

async fn has_key(req: &Req, provider: &str) -> Result<bool> {
    let settings = req.handler("voiceSettings", vec![]).await?;
    Ok(settings.at("providers").at(provider).at("hasKey") == &json!(true))
}

/// Checks a change before the app sees it.
fn check(patch: &bk_base::Map, agreed: bool) -> Result<()> {
    for (section, fields) in patch {
        if section == "providers" {
            if !agreed {
                return Err(coded("NEEDS_YES", ADDRESS_NEEDS_A_YES));
            }
            let Some(fields) = filled(fields) else { return Err(bad(ADDRESS_PLACE)) };
            for (provider, given) in fields {
                let field = ADDRESS_FIELDS.iter().find(|(name, _)| name == provider).map(|(_, field)| *field);
                let Some(field) = field.filter(|field| given.as_object().is_some_and(|own| own.len() == 1 && own.contains_key(*field))) else {
                    return Err(bad(ADDRESS_PLACE));
                };
                if !given.at(field).is_null() && !given.at(field).is_string() {
                    return Err(bad("The address is a web address as text, or null to take it away."));
                }
            }
            continue;
        }
        let Some((_, allowed)) = VOICE_FIELDS.iter().find(|(name, _)| name == section) else {
            if address_like(section) {
                return Err(refuse_address(agreed));
            }
            return Err(bad(format!("The command line does not change {}. It sets the choices of stt, tts and live.", shown(section, "that"))));
        };
        let Some(fields) = filled(fields) else { return Err(bad(format!("Give the choices of {section} as names with values."))) };
        for name in fields.keys() {
            if allowed.contains(&name.as_str()) {
                continue;
            }
            if address_like(name) {
                return Err(refuse_address(agreed));
            }
            return Err(bad(format!("{section} has no {} to change here. It has: {}.", shown(name, "field of that name"), allowed.join(", "))));
        }
    }
    Ok(())
}

fn named(value: &Value, otherwise: &str) -> Result<String> {
    match value.as_str() {
        Some(id) if !id.is_empty() => Ok(id.to_owned()),
        _ => Err(bad(otherwise)),
    }
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    api.thin("voice.get", "voiceSettings", |_| Ok(vec![]));
    api.thin("voice.options", "voiceOptions", |req| {
        let (Some(kind), Some(provider)) = (req.arg(0).as_str(), req.arg(1).as_str()) else {
            return Err(bad("Give the kind (stt, tts or live) and the provider."));
        };
        Ok(vec![json!(js::trim(kind).to_lowercase()), json!(js::trim(provider).to_lowercase())])
    });
    api.add("voice.set", |req| async move {
        let patch = req.arg(0);
        let Some(fields) = filled(patch) else { return Err(bad("Give what to change.")) };
        let agreed = req.arg(1).get("agreed") == Some(&json!(true));
        check(fields, agreed)?;
        let settings = req.handler("setVoice", vec![patch.clone()]).await?;
        let mut answer = settings.as_object().cloned().unwrap_or_default();
        let changed: Vec<&str> = VOICE_FIELDS.iter().map(|(name, _)| *name).filter(|name| fields.contains_key(*name)).collect();
        answer.insert("changed".into(), json!(changed));
        answer.insert("addressChanged".into(), json!(patch.at("providers").as_object().map(|own| own.keys().cloned().collect::<Vec<_>>()).unwrap_or_default()));
        Ok(Value::Object(answer))
    });
    // The answer is { provider, hasKey }: the key is never in one, and only the provider's name reaches the log.
    api.add("voice.key", |req| async move {
        let wanted = req.arg(0).as_str().map(|given| js::trim(given).to_lowercase()).unwrap_or_default();
        if !KEY_PROVIDERS.contains(&wanted.as_str()) {
            return Err(bad(format!("A key is for one of {}.", KEY_PROVIDERS.join(", "))));
        }
        let key = req.arg(1);
        if !req.has(1) || (!key.is_null() && key.as_str().is_none_or(|text| js::trim(text).is_empty())) {
            return Err(bad("Give the key, or null to remove it."));
        }
        if req.arg(2).get("agreed") != Some(&json!(true)) && has_key(&req, &wanted).await? {
            return Err(coded(
                "NEEDS_YES",
                format!("Replacing or removing the {wanted} key that is saved loses the old one. That needs a yes. Show it to the person, and give `{{ \"agreed\": true }}` as the last argument (on the command line, `botkins voice key {wanted} --yes`)."),
            ));
        }
        req.handler("setVoiceKey", vec![json!(wanted), key.clone()]).await?;
        Ok(json!({"provider": wanted, "hasKey": has_key(&req, &wanted).await?}))
    });
    api.thin("voice.models.list", "localVoiceModels", |_| Ok(vec![]));
    api.thin("voice.models.install", "installLocalVoiceModel", |req| Ok(vec![json!(named(req.arg(0), "Name the model, such as phonon-31m-en.")?)]));
    api.thin("voice.models.cancel", "cancelLocalVoiceModel", |req| Ok(vec![json!(named(req.arg(0), "Name the model.")?)]));
    api.thin("voice.models.remove", "removeLocalVoiceModel", |req| {
        let id = named(req.arg(0), "Name the model.")?;
        if req.arg(1).get("agreed") != Some(&json!(true)) {
            return Err(coded("NEEDS_YES", format!("Removing a model deletes its files. Show that to the person and give `{{ \"agreed\": true }}` (on the command line, `botkins voice models remove {id} --yes`).")));
        }
        Ok(vec![json!(id)])
    });
}
