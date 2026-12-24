//! Why an upkeep call failed, in words that never carry the prompt (`upkeep-failure.mjs`).
//!
//! A provider's message can include what was sent, so only these categories leave the call.

use bk_base::{Json, Value, js};
use bk_models::{content_filter::is_content_filter_error, failover::hold_kind_of};

/// What a person is told for each category.
pub fn failure_words(reason: &str) -> Option<&'static str> {
    Some(match reason {
        "provider_setup" => "The upkeep session could not start.",
        "provider_timeout" => "The upkeep model timed out.",
        "provider_lost" => "The upkeep session disconnected.",
        "provider_limit" => "The provider reached its request limit.",
        "provider_access" => "The provider denied access to the upkeep model.",
        "provider_filtered" => "The provider blocked the reply.",
        "provider_failed" => "The upkeep model call failed.",
        "cancelled" => "The upkeep call was cancelled.",
        _ => return None,
    })
}

/// `Number(value)` of the first of these that is neither null nor missing (`a ?? b ?? c`).
fn first_status(error: &Value) -> f64 {
    let data = error.at("data");
    for value in [error.at("status"), error.at("statusCode"), data.at("status"), data.at("statusCode")] {
        if !value.is_null() {
            return js::to_number(value);
        }
    }
    f64::NAN
}

/// The category of an error, given as the object the JavaScript host throws (`name`, `code`, `status`, `data`).
/// `setup` says the failure happened while the session was opened.
pub fn upkeep_failure(error: &Value, setup: bool) -> &'static str {
    let name = error.text("name");
    let code = error.text("code");
    if name == Some("AbortError") || code == Some("ABORT_ERR") {
        return "cancelled";
    }
    if is_content_filter_error(error) {
        return "provider_filtered";
    }
    if name == Some("TimeoutError") || matches!(code, Some("BOTKINS_TURN_TIMEOUT" | "ETIMEDOUT")) {
        return "provider_timeout";
    }
    if matches!(code, Some("BOTKINS_SESSION_LOST" | "BOTKINS_PROVIDER_EXIT")) {
        return "provider_lost";
    }
    let hold = hold_kind_of(error, None);
    if hold == Some("quota") {
        return "provider_limit";
    }
    if hold == Some("signed_out") || first_status(error) == 403.0 {
        return "provider_access";
    }
    if setup || code == Some("UPKEEP_SETUP_FAILED") { "provider_setup" } else { "provider_failed" }
}

/// An error of this host as the object [`upkeep_failure`] reads.
pub fn error_value(error: &bk_base::Error) -> Value {
    let mut out = bk_base::json!({"message": error.message()});
    if let Some(code) = error.code() {
        bk_base::JsonMut::put(&mut out, "code", code);
    }
    out
}
