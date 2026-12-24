//! What may reach a model of a fill, and the sentences for what went wrong
//! (`desktop/desktop/secure-input.mjs`: `extensionOutcome`, `secureRefusal`, `safeOtpFillError`).
//!
//! Only allowed keys and known codes cross back. A message a page, a browser or a program wrote is
//! never passed on as it is, for it may hold the value that was filled.

use bk_base::{Json, JsonMut, Map, Value, js, json};

/// What a step hint may say.
const ALLOWED_STEP_HINTS: [&str; 1] = ["No password input visible; submit/continue then fill password."];

/// Why a form was filled but not submitted, in words for the bot.
const SUBMIT_REFUSED_MESSAGES: [(&str, &str); 3] = [
    (
        "cross_site_action",
        "The form was filled but not submitted: its action posts to a different site than the approved page. Submit it yourself only if you trust that destination.",
    ),
    ("origin_changed", "The form was filled but not submitted: the tab left the approved page before submit."),
    (
        "formless",
        "The fields were filled but not submitted: they are outside a <form>, so the browser cannot verify where submitting would send them without network-layer submit protection. Submit the page yourself if you trust it.",
    ),
];

/// A secure operation that did not happen. The words are the ones for the person and the model
/// only when it is made by Botkins itself: a code says what a browser or a page found.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SecureFailure {
    pub message: String,
    /// What a browser's or a page's check found (`origin_mismatch`, `ambiguous_field`, …).
    pub code: Option<String>,
    /// The keys of the fields an ambiguous or missing match was about.
    pub field_keys: Vec<String>,
    /// The work was stopped.
    pub aborted: bool,
    /// What a command that ran said of itself, without its output.
    pub exec: Option<Value>,
    /// The status a destination answered with, and what it said (scrubbed by the caller).
    pub status: Option<u16>,
    pub body: Option<String>,
}

impl SecureFailure {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), ..Self::default() }
    }

    pub fn coded(code: &str, message: impl Into<String>) -> Self {
        Self { code: Some(code.to_owned()), ..Self::new(message) }
    }

    pub fn aborted() -> Self {
        Self { aborted: true, ..Self::new("The operation was aborted.") }
    }
}

impl From<bk_base::Error> for SecureFailure {
    fn from(error: bk_base::Error) -> Self {
        Self::new(error.message())
    }
}

impl std::fmt::Display for SecureFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// A native fill that nothing confirms isn't called applied: the bot is told to look first. The words are the app's own and hold no value.
pub fn put_unproven(out: &mut Map, result: &Value) {
    if result.text("applied") == Some("unproven") {
        out.put("applied", "unproven");
        if let Some(message) = result.text("message") {
            out.put("message", message);
        }
    }
}

/// What a fill of a browser tab tells the bot: the keys it filled and missed, and why a submit was
/// refused, each from a fixed list.
pub fn extension_outcome(outcome: &Value, keys: &[String], submit_requested: bool) -> Value {
    let allowed = |list: &Value| -> Vec<Value> {
        list.as_array()
            .map_or(Vec::new(), |items| items.iter().filter(|item| item.as_str().is_some_and(|key| keys.iter().any(|known| known == key))).cloned().collect())
    };
    let mut out = Map::new();
    out.put("applied", true);
    out.put("filled", allowed(outcome.at("filled")));
    out.put("missing", allowed(outcome.at("missing")));
    if outcome.yes("backgroundRequestBlocked") {
        out.put("backgroundRequestBlocked", true);
    }
    if let Some(hint) = outcome.text("stepHint").filter(|hint| ALLOWED_STEP_HINTS.contains(hint)) {
        out.put("stepHint", hint);
    }
    if submit_requested {
        out.put("submitted", outcome.yes("submitted"));
        let refused = outcome.at("submitRefused");
        let said = (!refused.is_null())
            .then(|| js::string(refused))
            .and_then(|name| SUBMIT_REFUSED_MESSAGES.iter().find(|(known, _)| *known == name).map(|(_, words)| *words));
        if let Some(words) = said {
            out.put("submitRefused", refused.clone());
            out.put("message", words);
        }
    }
    Value::Object(out)
}

/// The sentence for a refusal a browser made, when it is one.
pub fn secure_refusal(failure: &SecureFailure) -> Option<&'static str> {
    Some(match failure.code.as_deref()? {
        "origin_mismatch" => "Refused secure fill: the tab navigated to a different origin after approval. Nothing was filled.",
        "https_required" => "Refused secure fill: the page is not served over HTTPS. Nothing was filled.",
        "cross_site_action" => "Refused secure fill: the form submits to a different origin than the approved page. Nothing was filled.",
        "cross_site_submit" => "Blocked cross-origin credential submission at the browser boundary.",
        "password_type_mismatch" => "Refused secure fill: a password value can only be filled into a password input. Nothing was filled.",
        "type_mismatch" => "Refused secure fill: the target input type does not match the requested field kind. Nothing was filled.",
        "native_target_mismatch" => {
            "Refused secure fill: the native target field is no longer a secure/password field in the approved window. Nothing was filled."
        }
        _ => return None,
    })
}

/// The fixed sentence for a failed fill of a verification code. It never repeats what an adapter said.
pub fn safe_otp_fill_error(failure: &SecureFailure) -> &'static str {
    if let Some(refusal) = secure_refusal(failure) {
        return refusal;
    }
    match failure.code.as_deref() {
        Some("ambiguous_field") => return "Refused verification code fill: multiple matching code inputs were found on the page.",
        Some("no_matching_field") => return "Refused verification code fill: no matching verification code input was found on the page.",
        Some("disallowed_payment_iframe") => return "Refused verification code fill: target iframe host is not allowed.",
        Some("frame_changed") => return "Refused verification code fill: target frame changed before filling.",
        Some("payment_lock_failed") => return "Refused verification code fill: browser could not persist the tab lock.",
        _ => {}
    }
    if failure.aborted { "Verification code fill was canceled." } else { "Could not fill the verification code." }
}

/// The kind of field a credential's part is filled into, for a browser extension.
pub fn extension_field_kind_for(entry_kind: &str, source: &str) -> &'static str {
    match source {
        "username" | "cardholderName" | "holderName" | "billingZip" | "billingAddress" | "brand" | "cardType" | "idType" | "issuer" | "state" | "country"
        | "address" | "last4" => "text",
        "totp" => "code",
        "expiry" | "expiryMonth" | "expiryYear" | "expiryYearShort" => "card-expiry",
        "cvv" | "pin" => "card-cvv",
        "issueDate" | "expiryDate" | "dateOfBirth" => "date",
        _ => match entry_kind {
            "payment-card" => {
                if source == "number" || source == "value" {
                    "card-number"
                } else {
                    "secret"
                }
            }
            "id-card" => {
                if source == "number" || source == "documentNumber" || source == "value" {
                    "id-number"
                } else {
                    "secret"
                }
            }
            "login" | "password" => "password",
            _ => "secret",
        },
    }
}

/// Whether a part of a credential is itself a secret (so it is hidden wherever it could appear).
pub fn is_secret_field_source(entry_kind: &str, source: &str) -> bool {
    matches!(source, "value" | "totp" | "number" | "cvv" | "pin" | "documentNumber") || (entry_kind == "id-card" && source == "dateOfBirth")
}

/// What a bot may see of a saved credential: its description, never a value.
pub fn sanitize_credential_hit(entry: &Value) -> Option<Value> {
    // JavaScript's `typeof [] === "object"`: a list is a hit with nothing to keep.
    if !(entry.is_object() || entry.is_array()) {
        return None;
    }
    let mut out = Map::new();
    for key in [
        "id", "name", "kind", "source", "website", "username", "aliases", "hasTotp", "card", "idCard", "fields", "copied", "linked", "manager", "vaultId",
        "itemId", "fieldId",
    ] {
        if entry.has(key) {
            out.put(key, entry.at(key).clone());
        }
    }
    Some(json!(out))
}

/// The fixed text of a submit that was refused, when the reason is known.
pub fn submit_refused_message(reason: &str) -> Option<&'static str> {
    SUBMIT_REFUSED_MESSAGES.iter().find(|(known, _)| *known == reason).map(|(_, words)| *words)
}

/// The step hint a result may carry, when it is one that is allowed.
pub fn allowed_step_hint(hint: &Value) -> Option<&'static str> {
    ALLOWED_STEP_HINTS.iter().find(|allowed| hint.as_str() == Some(**allowed)).copied()
}
