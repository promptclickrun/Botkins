//! The id of a credential that points straight into a password manager's vault:
//! `mgr:<manager>:<vault>:<item>` with the last two in base64url (`credentials.mjs`).

use crate::{
    encoding::{b64u, unb64},
    tools::Failure,
};

/// The managers an id may name.
pub const MANAGER_IDS: [&str; 3] = ["onepassword", "bitwarden", "protonpass"];

/// Where a direct credential id points.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ManagerRef {
    pub manager: String,
    pub vault_id: String,
    pub item_id: String,
}

fn valid_token(value: &str) -> bool {
    let units = bk_base::js::len(value);
    (1..=200).contains(&units) && !value.starts_with('-') && !value.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}

/// A canonical id for an item inside a connected password manager vault.
pub fn make_manager_credential_id(manager: &str, vault_id: &str, item_id: &str) -> Result<String, Failure> {
    if !MANAGER_IDS.contains(&manager) || !valid_token(vault_id) || !valid_token(item_id) {
        return Err(Failure::new("That password manager item isn't valid."));
    }
    Ok(format!("mgr:{manager}:{}:{}", b64u(vault_id.as_bytes()), b64u(item_id.as_bytes())))
}

/// Where a direct id points, or nothing for the ids of saved or linked credentials.
pub fn parse_manager_credential_id(id: &str) -> Option<ManagerRef> {
    if !id.starts_with("mgr:") {
        return None;
    }
    let parts: Vec<&str> = id.split(':').collect();
    let [_, manager, vault_b64, item_b64] = parts[..] else { return None };
    let part = |text: &str| (1..=300).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
    if !MANAGER_IDS.contains(&manager) || !part(vault_b64) || !part(item_b64) {
        return None;
    }
    let vault_id = String::from_utf8_lossy(&unb64(vault_b64)).into_owned();
    let item_id = String::from_utf8_lossy(&unb64(item_b64)).into_owned();
    if !valid_token(&vault_id) || !valid_token(&item_id) {
        return None;
    }
    // Only the canonical encoding counts, so one item can't have two standing-grant keys.
    if b64u(vault_id.as_bytes()) != vault_b64 || b64u(item_id.as_bytes()) != item_b64 {
        return None;
    }
    Some(ManagerRef { manager: manager.to_owned(), vault_id, item_id })
}
