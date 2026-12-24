//! A routine's API input: one fixed HTTPS resource a script gets as standard input, never the saved key (routine-input.mjs).
//!
//! Approval lives in the host's revocable grants, not in the transferable schedule or the tool arguments. What this part
//! decides is the shape of the input, who may have one and what a grant is bound to; the saved credentials and the grants
//! themselves are the host's (`SecureInputs`).

use bk_base::{Error, Json, Result, Value, js, json, refuse};
use bk_core::Workspace;
use bk_state::{Chat, State};
use sha2::{Digest, Sha256};

use crate::outside::Outside;

/// The `scriptInput` parameter of `routine_create` and `routine_update`.
pub fn input_property() -> Value {
    json!({
        "type": ["object", "null"],
        "description": "With a script only: Botkins makes one owner-approved HTTPS GET per run and pipes the response body to stdin. Use a saved API key ID from find_saved_credentials. Default: Bearer; set header for a raw key. Never put secrets in script, URL or arguments. null removes this input on update.",
        "properties": {"credentialId": {"type": "string"}, "url": {"type": "string"}, "header": {"type": "string"}},
        "required": ["credentialId", "url"],
        "additionalProperties": false,
    })
}

/// Refuses unless the chat is the owner's alone: a routine with a saved API key is made and changed only there.
pub fn require_private_owner(ws: &Workspace, state: &State, chat: &Chat) -> Result<()> {
    if !ws.people(state).is_owner_only(chat) {
        refuse!("Use a private owner chat for a routine with a saved API key.");
    }
    Ok(())
}

/// Checks the input's shape and then its credential and endpoint. Gives `{ credentialId, url, header? }`.
pub fn checked_input(ws: &Workspace, outside: &dyn Outside, bot: &str, input: &Value) -> Result<Value> {
    let allowed = ["credentialId", "url", "header"];
    if !input.is_object() || input.as_object().is_some_and(|fields| fields.keys().any(|key| !allowed.contains(&key.as_str()))) {
        return Err(Error::new("Give scriptInput a credentialId, an HTTPS url and optionally a header."));
    }
    outside.secure_inputs().checked(ws, bot, input)
}

/// What a routine's standing grant is bound to: the bot, the key, how it is sent, and a digest of everything the person reviewed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Binding {
    pub bot_id: String,
    pub credential_id: String,
    /// "https_header" for a raw header, else "bearer_get".
    pub operation: &'static str,
    /// `routine:` and the digest. A normal grant is keyed by an origin: this one can never authorize an interactive read (or
    /// the other way round), a different script, another path at the same site, or a copy on another computer.
    pub destination: String,
}

/// The binding of a routine's input grant. Anything in the routine that the person reviewed and then changes makes another one.
pub fn scope(chat: &Chat, entry: &Value) -> Binding {
    let input = entry.at("scriptInput");
    let field = |key: &str| entry.at(key).clone();
    let reviewed = Value::Array(vec![
        chat.id.as_str().into(),
        field("id"),
        input.at("credentialId").clone(),
        input.at("url").clone(),
        input.at("header").clone(),
        field("name"),
        field("script"),
        field("prompt"),
        field("followUp"),
        field("cadence"),
        field("timezone"),
        field("deliver"),
        field("notify"),
        field("notifyTargets"),
        field("notifyChannels"),
        field("allowReadyTasks"),
        field("lightContext"),
        field("deleteAfterRun"),
    ]);
    let digest = Sha256::digest(js::stringify(&reviewed).as_bytes());
    Binding {
        bot_id: chat.bot_id.clone(),
        credential_id: js::string(input.at("credentialId")),
        operation: if bk_base::json::truthy(input.at("header")) { "https_header" } else { "bearer_get" },
        destination: format!("routine:{}", digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>()),
    }
}
