//! The calls of the secure inputs, the saved credentials and the grants
//! (`desktop/desktop/runtime.mjs`: `credentials` … `revokeOtpHandle`, and `respond`).
//!
//! None of them answers with a value: a list holds names and kinds, a check says whether a value can
//! be read, and an answer to a card that names a saved credential (`{ $credential: id }`) is filled
//! in here, on this computer, on its way to the waiting tool.

use std::sync::Arc;

use bk_base::{Json, JsonMut, Map, Result, Value, js, json, refuse};
use bk_core::{Registry, Responder};
use bk_credentials::{saved::SavedCredentials, secret::Secret, vault::Vault};
use parking_lot::Mutex;

use crate::seams::Accounts;

/// What the calls work on.
pub struct Calls {
    pub saved: Arc<SavedCredentials>,
    pub vault: Arc<Mutex<Vault>>,
    pub accounts: Arc<dyn Accounts>,
    pub recipients: Arc<std::sync::Mutex<bk_credentials::recipients::RecipientGrants>>,
    pub inputs: Arc<crate::inputs::SecureInputs>,
}

/// An entry the Wallet owns: settings for it are not here.
pub fn wallet_managed(id: &str) -> bool {
    id == "wallet-profile" || id == "shop-wallet-session" || id.starts_with("shop-receipt-")
}

fn the_id(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

impl Calls {
    /// The vault as Settings shows it: how it is protected and what it holds, without any secret.
    pub fn credentials(&self) -> Value {
        let vault = self.vault.lock();
        let mut out = Map::new();
        out.put("protection", vault.protection());
        if vault.locked() {
            out.put("locked", vault.reason().map_or("", |reason| reason.as_str()));
        }
        if let Some(url) = self.accounts.redirect_url() {
            out.put("redirectUrl", url);
        }
        let entries: Vec<Value> = vault
            .list()
            .into_iter()
            .filter(|entry| !wallet_managed(entry.text("id").unwrap_or_default()))
            .map(|mut entry| {
                if let Some((id, name)) = self.accounts.server_of(entry.text("owner").unwrap_or_default()) {
                    entry.put("serverId", id);
                    entry.put("usedBy", name);
                }
                entry
            })
            .collect();
        out.put("entries", entries);
        Value::Object(out)
    }

    /// Sets a vault this computer can't open aside and starts an empty one.
    pub fn reset_vault(&self) -> Result<Value> {
        if !self.vault.lock().reset() {
            refuse!("The vault doesn't need resetting.");
        }
        self.accounts.changed();
        Ok(Value::Null)
    }

    /// Removes one credential. A sign-in is signed out; a key's name stays on its server so it can be entered again.
    pub async fn remove_credential(&self, id: &Value) -> Result<Value> {
        let id = the_id(id);
        if wallet_managed(&id) {
            refuse!("Manage Wallet details in Wallet settings.");
        }
        let owner = {
            let vault = self.vault.lock();
            if vault.locked() {
                refuse!("The vault can't be opened on this computer, so nothing in it can be removed. Reset it instead.");
            }
            let Some(entry) = vault.list().into_iter().find(|entry| entry.text("id") == Some(id.as_str())) else {
                refuse!("This credential no longer exists.")
            };
            (entry.text("owner").unwrap_or_default().to_owned(), entry.text("kind").unwrap_or_default().to_owned())
        };
        if let Some((server, _)) = self.accounts.server_of(&owner.0)
            && owner.1 == "oauth"
        {
            return self.accounts.sign_out(&server).await;
        }
        let reference = Vault::reference(&id);
        self.vault.lock().remove(&reference)?;
        self.accounts.removed(&owner.0, &reference);
        self.accounts.changed();
        Ok(Value::Null)
    }
}

fn secret_of(value: &Value) -> Secret {
    Secret::new(value.as_str().unwrap_or_default().to_owned())
}

/// Puts the calls in the registry, under the JavaScript's names.
pub fn register(registry: &mut Registry, calls: Arc<Calls>) {
    macro_rules! answer {
        ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
            let $me = calls.clone();
            registry.answer($name, move |$call| $body);
        }};
    }
    macro_rules! call {
        ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
            let $me = calls.clone();
            registry.call($name, move |$call| {
                let $me = $me.clone();
                async move { $body }
            });
        }};
    }
    answer!("credentials", |me, _call| Ok(me.credentials()));
    answer!("resetVault", |me, _call| me.reset_vault());
    call!("removeCredential", |me, call| me.remove_credential(call.args.at(0)).await);
    answer!("savedCredentials", |me, _call| Ok(me.saved.list()?));
    answer!("saveSavedCredential", |me, call| Ok(Value::from(me.saved.save(call.args.at(0))?)));
    answer!("removeSavedCredential", |me, call| {
        me.saved.remove(call.args.at(0))?;
        Ok(Value::Null)
    });
    call!("checkSavedCredential", |me, call| Ok(me.saved.check(call.args.at(0)).await?));
    call!("passwordManagers", |me, call| Ok(Value::Array(me.saved.managers(&Value::Bool(call.args.at(0) == &Value::Bool(true))).await?)));
    macro_rules! proton {
        ($name:literal) => {
            call!($name, |me, call| Ok(me.saved.proton_pass($name, call.args.at(0)).await?));
        };
    }
    proton!("protonPassInstallPlan");
    proton!("protonPassInstall");
    proton!("protonPassSignInStart");
    proton!("protonPassSignInRead");
    proton!("protonPassSignInInput");
    proton!("protonPassSignInCancel");
    proton!("protonPassDisconnect");
    call!("unlockPasswordManager", |me, call| Ok(me.saved.unlock(call.args.at(0), &secret_of(call.args.at(1))).await?));
    call!("lockPasswordManager", |me, call| Ok(me.saved.lock(call.args.at(0)).await?));
    call!("passwordManagerVaults", |me, call| Ok(Value::Array(me.saved.vaults(call.args.at(0)).await?)));
    call!("passwordManagerItems", |me, call| Ok(Value::Array(me.saved.items(call.args.at(0), call.args.at(1), call.args.at(2)).await?)));
    call!("passwordManagerItem", |me, call| Ok(me.saved.item(call.args.at(0), call.args.at(1), call.args.at(2)).await?));
    call!("linkPasswordManagerField", |me, call| Ok(Value::from(me.saved.link(call.args.at(0)).await?)));
    call!("copyPasswordManagerField", |me, call| Ok(Value::from(me.saved.copy(call.args.at(0)).await?)));
    answer!("credentialGrants", |me, call| Ok(Value::Array(me.saved.list_grants(call.args.at(0))?)));
    answer!("setCredentialGrant", |me, call| Ok(me.saved.set_grant(call.args.at(0))?));
    answer!("revokeCredentialGrant", |me, call| Ok(Value::Bool(me.saved.revoke_grant(call.args.at(0))?)));
    answer!("credentialAudit", |me, call| Ok(Value::Array(me.saved.audit(call.args.at(0)))));
    answer!("recipientGrants", |me, call| {
        let filter = if call.args.at(0).is_object() { call.args.at(0).clone() } else { json!({}) };
        let grants = crate::tools::locked(&me.recipients);
        Ok(Value::Array(grants.list(&filter).iter().map(bk_credentials::recipients::Grant::to_value).collect()))
    });
    answer!("setRecipientGrant", |me, call| {
        let input = if call.args.at(0).is_null() { json!({}) } else { call.args.at(0).clone() };
        let mut grants = crate::tools::locked(&me.recipients);
        Ok(grants.set(&input)?.to_value())
    });
    answer!("revokeRecipientGrant", |me, call| {
        let mut grants = crate::tools::locked(&me.recipients);
        Ok(Value::Bool(grants.revoke(call.args.at(0))?))
    });
    answer!("recipientAudit", |me, call| {
        let options = if call.args.at(0).is_object() { call.args.at(0).clone() } else { json!({}) };
        let grants = crate::tools::locked(&me.recipients);
        Ok(Value::Array(grants.audit(&options).iter().map(bk_credentials::recipients::Audit::to_value).collect()))
    });
    answer!("otpHandles", |me, _call| Ok(Value::Array(me.inputs.list_otp_handles())));
    answer!("revokeOtpHandle", |me, call| Ok(Value::Bool(me.inputs.revoke_otp_handle(call.args.at(0)))));
    // An answer may name a saved credential ({ $credential: id }) instead of holding text: its value
    // is read here, on this computer, and goes to the bot without passing the page.
    call!("respond", |me, call| {
        let resolved = me.saved.respond_args(&Value::Array(call.args.0.clone())).await?;
        let list = resolved.as_array().cloned().unwrap_or_default();
        let id = list.first().map(js::string).unwrap_or_default();
        let answer = list.get(1).cloned().unwrap_or(Value::Null);
        // A paired device's person and device come from the link; only this computer may name them.
        let local = call.caller.is_local();
        let named = |value: &Value| value.as_str().filter(|text| !text.is_empty()).map(str::to_owned);
        let options = call.args.at(3);
        let responder = Responder {
            person: if local { named(call.args.at(2)).unwrap_or_else(|| call.caller.person.clone()) } else { call.caller.person.clone() },
            device: if local { options.text("device").map(str::to_owned) } else { call.caller.device.as_ref().map(|device| device.id.clone()) },
            local: if local { options.flag("local").unwrap_or(true) } else { false },
            human: true,
        };
        call.ws.asks.respond(&call.ws, &id, answer, &responder)
    });
}
