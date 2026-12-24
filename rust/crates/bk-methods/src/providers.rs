//! The provider sign-in and install calls ("provider-signin-v1"), the channel calls, the settings of a key
//! provider ("keyed-providers-v1") and the app update calls ("app-update-v1"). Ids and lines are strings of
//! a bounded length, a token is a string or a saved credential's reference, nothing else. It follows
//! `providerArgs`, `channelInput`, `keyedConfig` and `appUpdateArgs` in `mobile/link-host/methods.mjs`.

use bk_base::{Map, Result, Value, js};

use crate::access::{A, arg, g, is_safe_integer, len, num, number, obj, plain, refusal, s, text, yes};
use crate::methods::provider_limits;

/// `typeof value === "string" ? value.slice(0, limit) : ""`.
fn cut(value: A, limit: usize) -> String {
    text(value).map_or_else(String::new, |value| js::head(value, limit).to_owned())
}

/// `typeof value === "string" ? value.slice(0, limit) : undefined`.
fn cut_or_none(value: A, limit: usize) -> Option<Value> {
    text(value).map(|value| s(js::head(value, limit)))
}

/// What `value && typeof value === "object"` lets through: an object or an array.
fn object_like(value: A) -> bool {
    value.is_some_and(|value| value.is_object() || value.is_array())
}

/// `{ service }` of an options object that names one, otherwise nothing.
fn service(options: A) -> Value {
    let mut out = Map::new();
    if object_like(options)
        && let Some(service) = text(g(options, "service"))
    {
        out.insert("service".into(), s(js::head(service, provider_limits::SERVICE)));
    }
    Value::Object(out)
}

/// A line with a control character in it.
fn has_control(value: &str) -> bool {
    value.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}

/// `null`, or the value as is when the field is `null`; otherwise the text cut, or nothing.
fn null_or_cut(value: A, limit: usize) -> Option<Value> {
    if value == Some(&Value::Null) { Some(Value::Null) } else { cut_or_none(value, limit) }
}

fn put(out: &mut Map, key: &str, value: Option<Value>) {
    if let Some(value) = value {
        out.insert(key.into(), value);
    }
}

/// An owner's channel, as a phone sends it: short texts, a policy as it is, and up to ten secrets.
fn channel_input(value: A) -> Value {
    let object = value.filter(|value| plain(Some(value)));
    let secrets = g(object, "secrets").filter(|secrets| secrets.is_object()).map(|secrets| {
        let kept: Map = secrets
            .as_object()
            .into_iter()
            .flatten()
            .take(10)
            .filter(|(key, value)| len(key) <= 40 && value.as_str().is_some_and(|value| len(value) <= 4096))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        Value::Object(kept)
    });
    let mut out = Map::new();
    put(&mut out, "kind", cut_or_none(g(object, "kind"), 40));
    put(&mut out, "label", cut_or_none(g(object, "label"), 80));
    put(&mut out, "transport", cut_or_none(g(object, "transport"), 40));
    put(&mut out, "botId", null_or_cut(g(object, "botId"), 120));
    put(&mut out, "botHostId", null_or_cut(g(object, "botHostId"), 160));
    put(&mut out, "botName", cut_or_none(g(object, "botName"), 120));
    put(&mut out, "botHostName", cut_or_none(g(object, "botHostName"), 120));
    put(&mut out, "nodeHostId", null_or_cut(g(object, "nodeHostId"), 120));
    put(&mut out, "enabled", g(object, "enabled").filter(|enabled| enabled.is_boolean()).cloned());
    put(&mut out, "policy", g(object, "policy").filter(|policy| policy.is_object()).cloned());
    put(&mut out, "secrets", secrets);
    Value::Object(out)
}

/// A key provider's settings as a phone sends them: strings of a bounded length and a short list of models, nothing else.
fn keyed_config(value: A) -> Value {
    let object = value.filter(|value| plain(Some(value)));
    let count = |item: A| number(item).map(num);
    let efforts = |item: A| {
        item.and_then(Value::as_array).map(|items| {
            let kept = items.iter().take(8).map(|effort| cut(Some(effort), 20)).filter(|effort| !effort.is_empty()).map(Value::String);
            Value::Array(kept.collect())
        })
    };
    let models = g(object, "models").and_then(Value::as_array).map(|models| {
        let kept = models.iter().take(51).map(|model| {
            let one = Some(model).filter(|model| object_like(Some(model)));
            let mut out = Map::new();
            put(&mut out, "id", cut_or_none(g(one, "id"), 200));
            put(&mut out, "name", cut_or_none(g(one, "name"), 200));
            put(&mut out, "api", cut_or_none(g(one, "api"), 20));
            put(&mut out, "contextWindow", count(g(one, "contextWindow")));
            put(&mut out, "maxOutput", count(g(one, "maxOutput")));
            if let Some(items) = g(one, "efforts") {
                put(&mut out, "efforts", efforts(Some(items)));
            }
            Value::Object(out)
        });
        Value::Array(kept.collect())
    });
    let mut out = Map::new();
    put(&mut out, "name", cut_or_none(g(object, "name"), 100));
    put(&mut out, "endpoint", cut_or_none(g(object, "endpoint"), provider_limits::ADDRESS));
    put(&mut out, "baseUrl", cut_or_none(g(object, "baseUrl"), provider_limits::ADDRESS));
    put(&mut out, "api", cut_or_none(g(object, "api"), 20));
    put(&mut out, "apiVersion", cut_or_none(g(object, "apiVersion"), 60));
    put(&mut out, "models", models);
    Value::Object(out)
}

/// The update calls: nothing at all, or exactly one boolean.
pub fn app_update_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if matches!(method, "appUpdateStatus" | "checkAppUpdate" | "installAppUpdate" | "goBackAppUpdate" | "dismissAppUpdateCopy") {
        return Ok(Some(Vec::new()));
    }
    if !matches!(method, "setAppUpdateAuto" | "setAppUpdatePreview") {
        return Ok(None);
    }
    match args {
        [Value::Bool(on)] => Ok(Some(vec![Value::Bool(*on)])),
        _ => Err(refusal("Say on or off, and nothing else.")),
    }
}

/// The provider, channel and key provider calls, cut to their shapes, or nothing when `method` is not one.
pub fn provider_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    let first = arg(args, 0);
    let id = || s(&cut(first, provider_limits::ID));
    let session = || s(&cut(first, provider_limits::SESSION));
    let optional_name = |value: A, limit: usize| text(value).filter(|value| !value.is_empty()).map_or(Value::Null, |value| s(js::head(value, limit)));
    Ok(Some(match method {
        "providerSignInStart" => {
            let options = arg(args, 1).filter(|options| object_like(Some(options)));
            let mut out = match service(options) {
                Value::Object(map) => map,
                _ => Map::new(),
            };
            if let Some(how) = text(g(options, "method")) {
                out.insert("method".into(), s(js::head(how, provider_limits::SERVICE)));
            }
            vec![id(), Value::Object(out)]
        }
        "providerSignInRead" => {
            let read = arg(args, 1).filter(|read| is_safe_integer(Some(read)) && number(Some(read)).is_some_and(|read| read > 0.0));
            vec![session(), read.cloned().unwrap_or_else(|| Value::from(0))]
        }
        "providerSignInInput" => {
            if text(arg(args, 1)).is_none_or(|code| len(code) > provider_limits::TEXT) {
                return Err(refusal("That is too long to be a code."));
            }
            vec![session(), args[1].clone()]
        }
        "providerSignInCancel" => vec![session()],
        "providerUseToken" => {
            let token = arg(args, 1);
            let reference = text(g(token, "$credential"));
            if reference.is_none() && !text(token).is_some_and(|token| !js::trim(token).is_empty() && len(token) <= provider_limits::TOKEN) {
                return Err(refusal("Paste the token or key."));
            }
            let token = match reference {
                Some(reference) => obj([("$credential", s(reference))]),
                None => args[1].clone(),
            };
            vec![id(), token, service(arg(args, 2))]
        }
        "installProvider" => vec![id()],
        "providerCliSetup" => {
            let request = arg(args, 1);
            let own = cut(first, provider_limits::ID);
            if args.len() != 2 || own.is_empty() || text(first) != Some(own.as_str()) || !plain(request) {
                return Err(refusal("Choose a valid model provider."));
            }
            let (action, path) = (text(g(request, "action")), g(request, "path"));
            let fine_path = path == Some(&Value::Null) || text(path).is_some_and(|path| !path.is_empty() && len(path) <= 4096 && !has_control(path));
            let revision = text(g(request, "revision")).filter(|revision| !revision.is_empty() && len(revision) <= 128);
            let scope = text(g(request, "scope")).filter(|scope| matches!(*scope, "user" | "system"));
            match action {
                Some("scan") => vec![id(), obj([("action", s("scan"))])],
                Some("select") if fine_path => vec![id(), obj([("action", s("select")), ("path", path.cloned().unwrap_or(Value::Null))])],
                Some(action @ ("enable" | "disable")) if scope.is_some() && yes(g(request, "confirmed")) && revision.is_some() => vec![
                    id(),
                    obj([
                        ("action", s(action)),
                        ("scope", s(scope.unwrap_or_default())),
                        ("confirmed", Value::Bool(true)),
                        ("revision", s(revision.unwrap_or_default())),
                    ]),
                ],
                _ => return Err(refusal("Choose a command path or confirm which accounts can use it.")),
            }
        }
        "updateProviderCli" => {
            let Some(provider) = text(first).filter(|_| (1..=2).contains(&args.len())).map(js::trim) else {
                return Err(refusal("Choose a valid model provider."));
            };
            if provider.is_empty() || len(provider) > provider_limits::ID || has_control(provider) {
                return Err(refusal("Choose a valid model provider."));
            }
            // The Copilot runtime's release channel; nothing else passes. Omitted keeps the saved channel.
            let options = arg(args, 1).filter(|options| !options.is_null());
            let Some(options) = options.filter(|_| args.len() == 2) else { return Ok(Some(vec![s(provider)])) };
            if !options.is_object() {
                return Err(refusal("Choose a valid model provider."));
            }
            let channel = g(Some(options), "channel");
            let stray = options.as_object().is_some_and(|map| map.keys().any(|key| key != "channel"));
            if stray || channel.is_some_and(|channel| provider != "copilot" || !matches!(channel.as_str(), Some("stable" | "prerelease"))) {
                return Err(refusal("Choose stable or prerelease updates."));
            }
            match channel {
                Some(channel) => vec![s(provider), obj([("channel", channel.clone())])],
                None => vec![s(provider)],
            }
        }
        "providerConfigure" => vec![id(), keyed_config(arg(args, 1))],
        "channelsList" | "channelRemoteBots" => Vec::new(),
        "channelAdd" => vec![channel_input(first)],
        "channelUpdate" => vec![id(), channel_input(arg(args, 1))],
        "channelRemove" | "channelPause" | "channelResume" | "channelTest" => vec![id()],
        "channelBind" => {
            let bot = cut(arg(args, 1), 120);
            let raw = arg(args, 2);
            if plain(raw) {
                let mut opts = Map::new();
                put(&mut opts, "botHostId", null_or_cut(g(raw, "botHostId"), 160));
                put(&mut opts, "botName", cut_or_none(g(raw, "botName"), 120));
                put(&mut opts, "botHostName", cut_or_none(g(raw, "botHostName"), 120));
                vec![id(), s(&bot), Value::Object(opts)]
            } else if let Some(host) = text(raw).filter(|host| !host.is_empty()) {
                vec![id(), s(&bot), obj([("botHostId", s(js::head(host, 160)))])]
            } else {
                vec![id(), s(&bot)]
            }
        }
        "channelSetPolicy" => vec![id(), arg(args, 1).filter(|policy| plain(Some(policy))).cloned().unwrap_or_else(|| Value::Object(Map::new()))],
        "channelPairList" | "channelNotifyDestinations" => vec![optional_name(first, 120)],
        "channelPairApprove" | "channelPairDeny" => vec![s(&cut(first, 32)), optional_name(arg(args, 1), 120)],
        "channelLogs" => {
            let options = arg(args, 1).filter(|options| plain(Some(options)));
            let limit = match options {
                Some(_) => {
                    let limit = number(g(options, "limit")).map_or(100.0, |limit| limit.floor().clamp(1.0, 200.0));
                    obj([("limit", num(limit))])
                }
                None => Value::Object(Map::new()),
            };
            vec![optional_name(first, 120), limit]
        }
        _ => return Ok(None),
    }))
}
