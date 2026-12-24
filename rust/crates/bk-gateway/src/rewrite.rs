//! Changes the gateway makes to a request's own fields. Follows `clampOutput`, `applyLongCache` and
//! `applyLongCacheTtl` in `desktop/desktop/harness/gateway.mjs`.

use bk_base::{Json, JsonMut, Value, json};

use crate::request_prompt::Api;

/// Gives the cache marks of a request the one-hour life (`ttl: "1h"`) where they have none.
fn apply_long_cache_ttl(body: &mut Value) {
    fn upgrade(block: &mut Value) {
        if block.at("cache_control").text("type") == Some("ephemeral") && !bk_base::json::truthy(block.at("cache_control").at("ttl")) {
            // `{ ...cache_control, ttl: "1h" }`: the ttl goes after the mark's other fields.
            block.object_mut("cache_control").insert("ttl".into(), "1h".into());
        }
    }
    for key in ["system", "tools"] {
        for item in body.get_mut(key).and_then(Value::as_array_mut).into_iter().flatten().filter(|item| item.is_object()) {
            upgrade(item);
        }
    }
    for message in body.get_mut("messages").and_then(Value::as_array_mut).into_iter().flatten() {
        for part in message.get_mut("content").and_then(Value::as_array_mut).into_iter().flatten().filter(|part| part.is_object()) {
            upgrade(part);
        }
    }
}

/// Caps a request's reply length at a session's own limit (`maxOutputTokens`), in whichever field
/// the format uses.
pub fn clamp_output(body: &mut Value, max: Option<u64>) {
    let Some(max) = max.filter(|max| *max > 0) else { return };
    for field in ["max_tokens", "max_completion_tokens", "max_output_tokens"] {
        if body.at(field).as_f64().is_some_and(|value| value > max as f64) {
            body.put(field, max);
        }
    }
    // Anthropic refuses a thinking budget that isn't below max_tokens (Pi's rule: max - 1024 for the
    // reply) or is under its 1024 minimum: a reply cap too small for both goes without thinking.
    let thinking = body.at("thinking");
    let Some(reply) = body.at("max_tokens").as_f64() else { return };
    if !thinking.is_object() || thinking.text("type") != Some("enabled") {
        return;
    }
    if reply - 1024.0 < 1024.0 {
        body.drop_field("thinking");
    } else if thinking.at("budget_tokens").as_f64().is_some_and(|budget| budget > reply - 1024.0) {
        body.object_mut("thinking").insert("budget_tokens".into(), bk_base::json::number(reply - 1024.0));
    }
}

/// The longer prompt cache (Settings › Keep prompt cache longer) on a Botkins request:
/// `cache_control` ttl `1h` on Anthropic Messages (a Claude plan, Copilot's Claude),
/// `prompt_cache_retention` `24h` on Copilot's OpenAI APIs. ChatGPT's plan and key providers keep
/// the default.
pub fn apply_long_cache(body: &mut Value, api: Api, path: &str) {
    if api == Api::Messages && (path.starts_with("/claude") || path == "/copilot/v1/messages") {
        apply_long_cache_ttl(body);
    } else if (path == "/copilot/responses" || path == "/copilot/chat/completions") && !body.has("prompt_cache_retention") {
        body.put("prompt_cache_retention", json!("24h"));
    }
}
