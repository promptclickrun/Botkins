//! Avatar, prompt and link functions.

use std::sync::Arc;

use bk_a2ui::avatar::{
    active_emote_state, busy_state_from_intent, emote_from_emoji, intent_from_tool_step, is_greeting_text, normalize_avatar_state, request_avatar_state,
    resolve_a2ui_avatar_state,
};
use bk_a2ui::prompt::{a2ui_action_prompt_label, a2ui_prompt_kind};
use bk_a2ui::url::{
    HostUrlPolicy, HostUrlPolicyOptions, OpenUrlOptions, RecipeUrlPolicy, UrlContext, UrlOptions, UrlPolicy, a2ui_url_issue, apply_a2ui_url_policy,
    check_a2ui_open_url, is_safe_a2ui_media_url, is_safe_a2ui_url, is_safe_public_https_url, parse_space_deep_link, redact_a2ui_url,
};
use serde_json::{Value, json};

use super::{Args, Out, ok, some_or_null};

fn nul(value: Option<String>) -> Value {
    some_or_null(value)
}

fn rewrite(name: &str) -> bk_a2ui::url::Rewrite {
    match name {
        "dropQuery" => Box::new(|raw| Some(raw.split('?').next().unwrap_or("").to_owned())),
        "http" => Box::new(|raw| Some(raw.strip_prefix("https:").map_or_else(|| raw.to_owned(), |rest| format!("http:{rest}")))),
        "internal" => Box::new(|_| Some("botkins://space/notes".to_owned())),
        "same" => Box::new(|raw| Some(raw.to_owned())),
        _ => Box::new(|_| None),
    }
}

pub(super) fn host_policy(desc: &Value) -> Result<HostUrlPolicy, bk_a2ui::A2uiError> {
    let list = |key: &str| {
        desc.get(key).and_then(Value::as_array).map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect()).unwrap_or_default()
    };
    let by = |key: &str| desc.get("rewrite").and_then(|rewrites| rewrites.get(key)).and_then(Value::as_str).map(rewrite);
    HostUrlPolicy::new(HostUrlPolicyOptions {
        media: list("media"),
        navigation: list("navigation"),
        embed: list("embed"),
        rewrite_media: by("media"),
        rewrite_navigation: by("navigation"),
        rewrite_embed: by("embed"),
    })
}

fn link(raw: &Value) -> Value {
    let apply = |context, data, deep| nul(apply_a2ui_url_policy(raw, context, UrlOptions { policy: None, allow_data_image: data, allow_deep_link: deep }));
    let open = |deep| match check_a2ui_open_url(raw, OpenUrlOptions { surface_id: Some("s1"), allow_deep_link: deep, ..OpenUrlOptions::default() }) {
        Ok(url) => json!({ "url": url }),
        Err(error) => json!({ "error": error.to_value() }),
    };
    json!([
        redact_a2ui_url(raw),
        parse_space_deep_link(raw).map_or(Value::Null, |link| link.to_value()),
        is_safe_a2ui_media_url(raw),
        is_safe_public_https_url(raw),
        is_safe_a2ui_url(raw, false, false),
        is_safe_a2ui_url(raw, true, false),
        is_safe_a2ui_url(raw, false, true),
        apply(UrlContext::Media, false, false),
        apply(UrlContext::Media, true, false),
        apply(UrlContext::Navigation, false, false),
        apply(UrlContext::Navigation, false, true),
        apply(UrlContext::Embed, false, false),
        open(true),
        open(false),
    ])
}

fn policy(desc: &Value, raw: &Value) -> Value {
    let host = (!desc.is_null()).then(|| host_policy(desc)).and_then(Result::ok).map(|policy| Arc::new(policy) as Arc<dyn UrlPolicy>);
    let recipe = RecipeUrlPolicy::new(host.clone());
    let mut out = Vec::new();
    for context in [UrlContext::Media, UrlContext::Navigation, UrlContext::Embed] {
        let options = |policy| UrlOptions { policy, allow_data_image: true, allow_deep_link: true };
        if let Some(host) = &host {
            out.push(nul(apply_a2ui_url_policy(raw, context, options(Some(host.as_ref())))));
        }
        out.push(nul(apply_a2ui_url_policy(raw, context, options(Some(&recipe)))));
    }
    if let Some(host) = &host {
        let options = OpenUrlOptions { policy: Some(host.as_ref()), surface_id: Some("s"), ..OpenUrlOptions::default() };
        out.push(match check_a2ui_open_url(raw, options) {
            Ok(url) => json!({ "url": url }),
            Err(error) => json!({ "error": error.to_value() }),
        });
    }
    Value::Array(out)
}

pub fn dispatch(f: &str, args: &Args) -> Option<Out> {
    let out = match f {
        "avatarText" => {
            let raw = args.val(0);
            ok(json!([some_or_null(normalize_avatar_state(raw)), some_or_null(emote_from_emoji(raw)), is_greeting_text(raw), busy_state_from_intent(raw)]))
        }
        "resolveA2uiAvatarState" => {
            let Some(input) = args.opt(0) else { return Some(ok(resolve_a2ui_avatar_state(&Value::Null, &Value::Null, &Value::Null))) };
            if input.is_null() {
                return Some(Err(bk_a2ui::A2uiError::new("TypeError")));
            }
            let part = |key: &str| input.get(key).unwrap_or(&Value::Null);
            ok(resolve_a2ui_avatar_state(part("expression"), part("state"), part("status")))
        }
        "intentFromToolStep" => ok(intent_from_tool_step(args.val(0), args.val(1))),
        "requestAvatarState" => ok(some_or_null(request_avatar_state(args.val(0)))),
        "activeEmoteState" => ok(some_or_null(active_emote_state(args.val(0), args.val(1).as_f64().unwrap_or(0.0)))),
        "applyA2uiUrlPolicy" => {
            // A context the host doesn't know refuses every link.
            let Some(context) = UrlContext::parse(args.text(1)) else { return Some(Ok(None)) };
            ok(nul(apply_a2ui_url_policy(
                args.val(0),
                context,
                UrlOptions { policy: None, allow_data_image: args.flag(2, "allowDataImage"), allow_deep_link: args.flag(2, "allowDeepLink") },
            )))
        }
        "prompt" => ok(json!([some_or_null(a2ui_prompt_kind(args.val(0))), some_or_null(a2ui_action_prompt_label(args.val(0)))])),
        "link" => ok(link(args.val(0))),
        "policy" => ok(policy(args.val(0), args.val(1))),
        "a2uiUrlIssue" => {
            let context = UrlContext::parse(args.text(1)).unwrap_or(UrlContext::Navigation);
            let severity = if args.text(2) == "error" { "error" } else { "warning" };
            ok(a2ui_url_issue(args.val(0), context, severity, args.opt(3).and_then(Value::as_str)).to_value())
        }
        "hostPolicyEntry" => {
            let policy = host_policy(&json!({ "media": [args.text(0)] }));
            match policy {
                Err(error) => Err(error),
                Ok(policy) => {
                    let probes = [
                        "https://example.com/",
                        "https://sub.example.com/",
                        "https://example.com:443/",
                        "https://example.com:80/",
                        "https://a.b/",
                        "https://x/",
                        "https://1.2.3.4/",
                        "https://[::1]/",
                        "https://ex.com:0443/",
                    ];
                    ok(Value::Array(probes.iter().map(|raw| nul(policy.sanitize(raw, UrlContext::Media))).collect()))
                }
            }
        }
        _ => return None,
    };
    Some(out)
}
