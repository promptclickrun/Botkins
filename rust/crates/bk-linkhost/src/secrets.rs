//! The calls a paired phone makes about saved credentials, standing grants, recipient grants and
//! verification-code handles (`link.credentials.*`, `link.recipients.*`, `link.otp.*`,
//! `workflowCredentialChoices` of `desktop/desktop/link/server.mjs`).
//!
//! The work is done by the twins of the window's calls in `bk-credentials` and `bk-secure`; this file
//! only gives them the Link's names. None of them answers with a value: a list holds names and kinds,
//! a check says whether a value can be read.

use std::path::Path;
use std::sync::Arc;

use bk_base::{Json, Result, Value, json, refuse};
use bk_core::Registry;
use bk_credentials::{
    credentials::{Credentials, CredentialsOptions},
    keystore::KeyStore,
    proton::install::Fetch,
    recipients::{Audit, Grant, RecipientGrants},
    saved::SavedCredentials,
    secret::Secret,
};
use bk_secure::inputs::SecureInputs;

/// What the secret calls work on.
pub struct Secrets {
    /// The saved credentials and the standing grants.
    pub saved: Arc<SavedCredentials>,
    /// The recipient grants. Without them the calls answer an empty list, or refuse to change one.
    pub recipients: Option<Arc<std::sync::Mutex<RecipientGrants>>>,
    /// The waiting verification-code handles.
    pub inputs: Option<Arc<SecureInputs>>,
    /// Whether this computer can set Proton Pass up.
    pub proton: bool,
}

/// Opens the saved credentials in the Link's own folder. `wrap` keeps the data key in the keychain.
/// `search_path` is where the password managers' tools are looked for: `None` is where the Link
/// always looks, and a trial names its own folders (`trial_tool_dirs`).
pub fn open_credentials(
    dir: &Path,
    wrap: Option<Arc<dyn KeyStore>>,
    search_path: Option<Vec<std::path::PathBuf>>,
    fetcher: Arc<dyn Fetch>,
    on_change: Arc<dyn Fn() + Send + Sync>,
) -> Arc<Credentials> {
    Credentials::new(CredentialsOptions {
        dir: dir.to_path_buf(),
        wrap,
        search_path,
        platform: None,
        now: None,
        on_change: Some(on_change),
        on_proton_finished: None,
        fetcher,
        timer: None,
        installer: None,
    })
}

/// The words of a refusal when a store this call needs isn't there.
const NO_RECIPIENTS: &str = "Recipient grants are not available on this host.";
const NO_GRANTS: &str = "Credential grants are not available on this host.";
const NO_OTP: &str = "Verification code handles are not available on this host.";
const NO_PROTON: &str = "This computer doesn't support Proton Pass setup yet.";

fn filter_of(value: &Value) -> Value {
    if value.is_null() { json!({}) } else { value.clone() }
}

fn locked<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Secrets {
    fn recipients(&self) -> Result<&Arc<std::sync::Mutex<RecipientGrants>>> {
        match &self.recipients {
            Some(store) => Ok(store),
            None => refuse!("{NO_RECIPIENTS}"),
        }
    }

    fn proton(&self, method: &str) -> Result<()> {
        if !self.proton {
            refuse!("{NO_PROTON}");
        }
        let _ = method;
        Ok(())
    }
}

/// Puts the calls in the registry, under the JavaScript's names.
pub(crate) fn install(registry: &mut Registry, secrets: Arc<Secrets>) {
    macro_rules! answer {
        ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
            let $me = secrets.clone();
            registry.answer($name, move |$call| $body);
        }};
    }
    macro_rules! call {
        ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
            let $me = secrets.clone();
            registry.call($name, move |$call| {
                let $me = $me.clone();
                async move { $body }
            });
        }};
    }
    macro_rules! proton {
        ($name:literal, $method:literal) => {
            call!($name, |me, call| {
                me.proton($method)?;
                Ok(me.saved.proton_pass($method, call.args.at(0)).await?)
            });
        };
    }
    // A phone's calls go to the link's own store: none of the window's checks and cuts apply.
    call!("link.credentials.save", |me, call| Ok(Value::from(me.saved.credentials()?.save(call.args.at(0))?)));
    call!("link.credentials.remove", |me, call| {
        me.saved.credentials()?.remove(call.args.at(0).as_str().unwrap_or_default())?;
        if let (Some(grants), Some(id)) = (me.saved.grant_store(), call.args.at(0).as_str()) {
            let _ = locked(grants).revoke_for_credential(id);
        }
        Ok(Value::Null)
    });
    call!("link.credentials.check", |me, call| Ok(me.saved.credentials()?.check(call.args.at(0).as_str().unwrap_or_default()).await));
    call!("link.credentials.managers", |me, call| Ok(Value::Array(me.saved.credentials()?.managers(call.args.at(0) == &Value::Bool(true)).await)));
    call!("link.credentials.unlock", |me, call| {
        // The password is the `password` of the object that is sent, as the Link reads it.
        let secret = Secret::new(call.args.at(1).text("password").unwrap_or_default().to_owned());
        Ok(me.saved.credentials()?.unlock(call.args.at(0).as_str().unwrap_or_default(), &secret).await?)
    });
    call!("link.credentials.lock", |me, call| Ok(me.saved.credentials()?.lock(call.args.at(0).as_str().unwrap_or_default()).await?));
    call!("link.credentials.vaults", |me, call| Ok(Value::Array(me.saved.credentials()?.vaults(call.args.at(0).as_str().unwrap_or_default()).await?)));
    call!("link.credentials.items", |me, call| {
        Ok(Value::Array(me.saved.credentials()?.items(call.args.at(0).as_str().unwrap_or_default(), call.args.at(1), call.args.at(2)).await?))
    });
    call!("link.credentials.item", |me, call| {
        Ok(me.saved.credentials()?.item(call.args.at(0).as_str().unwrap_or_default(), call.args.at(1), call.args.at(2)).await?)
    });
    call!("link.credentials.link", |me, call| Ok(Value::from(me.saved.credentials()?.link(call.args.at(0)).await?)));
    call!("link.credentials.copy", |me, call| Ok(Value::from(me.saved.credentials()?.copy_from_manager(call.args.at(0)).await?)));
    answer!("link.credentials.grants", |me, call| {
        let Some(grants) = me.saved.grant_store() else { return Ok(Value::Array(Vec::new())) };
        Ok(Value::Array(locked(grants).list_grants(&filter_of(call.args.at(0)))?))
    });
    answer!("link.credentials.setGrant", |me, call| {
        let Some(grants) = me.saved.grant_store() else { refuse!("{NO_GRANTS}") };
        let mut input = filter_of(call.args.at(0)).as_object().cloned().unwrap_or_default();
        input.insert("isOwnerPrivateChat".into(), true.into());
        // The grants' own words are for the log: a phone is told only that it didn't work.
        let grant = locked(grants).set_grant(&Value::Object(input)).map_err(|error| bk_base::Error::system(error.message()))?;
        Ok(grant.unwrap_or(Value::Null))
    });
    answer!("link.credentials.revokeGrant", |me, call| {
        let Some(grants) = me.saved.grant_store() else { refuse!("{NO_GRANTS}") };
        Ok(Value::Bool(locked(grants).revoke(call.args.at(0).as_str())?))
    });
    answer!("link.credentials.audit", |me, call| {
        let Some(grants) = me.saved.grant_store() else { return Ok(Value::Array(Vec::new())) };
        Ok(Value::Array(locked(grants).list_audit(&filter_of(call.args.at(0)))))
    });
    answer!("link.recipients.grants", |me, call| {
        let Some(store) = &me.recipients else { return Ok(Value::Array(Vec::new())) };
        let filter = filter_of(call.args.at(0));
        Ok(Value::Array(locked(store).list(&filter).iter().map(Grant::to_value).collect()))
    });
    answer!("link.recipients.setGrant", |me, call| {
        let store = me.recipients()?;
        let input = filter_of(call.args.at(0));
        Ok(locked(store).set(&input)?.to_value())
    });
    answer!("link.recipients.revokeGrant", |me, call| {
        let store = me.recipients()?;
        Ok(Value::Bool(locked(store).revoke(call.args.at(0))?))
    });
    answer!("link.recipients.audit", |me, call| {
        let Some(store) = &me.recipients else { return Ok(Value::Array(Vec::new())) };
        let filter = filter_of(call.args.at(0));
        Ok(Value::Array(locked(store).audit(&filter).iter().map(Audit::to_value).collect()))
    });
    answer!("link.otp.list", |me, _call| Ok(Value::Array(me.inputs.as_ref().map(|inputs| inputs.list_otp_handles()).unwrap_or_default())));
    answer!("link.otp.revoke", |me, call| {
        let Some(inputs) = &me.inputs else { refuse!("{NO_OTP}") };
        Ok(Value::Bool(inputs.revoke_otp_handle(call.args.at(0))))
    });
    call!("workflowCredentialChoices", |me, call| Ok(me.saved.workflow_choices(&filter_of(call.args.at(0))).await?));
    proton!("link.credentials.protonPassInstallPlan", "protonPassInstallPlan");
    proton!("link.credentials.protonPassInstall", "protonPassInstall");
    proton!("link.credentials.protonPassSignInStart", "protonPassSignInStart");
    proton!("link.credentials.protonPassSignInRead", "protonPassSignInRead");
    proton!("link.credentials.protonPassSignInInput", "protonPassSignInInput");
    proton!("link.credentials.protonPassSignInCancel", "protonPassSignInCancel");
    proton!("link.credentials.protonPassDisconnect", "protonPassDisconnect");
}
