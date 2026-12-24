//! Puts the secure inputs in the host: the traits other parts call, the calls of the apps, the
//! tools of the bots and what must never be shown.

use std::sync::{Arc, OnceLock};

use bk_base::{Result, Value};
use bk_core::{Feature, Registry, Workspace};
use bk_credentials::{grants::CredentialGrants, recipients::RecipientGrants, saved::SavedCredentials, secret::Secret, vault::Vault};
use bk_state::State;
use parking_lot::Mutex;

use crate::{
    handlers::{Calls, register},
    inputs::SecureInputs,
    recipients::Gate,
    scrub::Scrubbing,
    seams::{Accounts, NoAccounts},
    tools::{Hub, Seams, SecureTools},
    vault::SharedVault,
};

/// What the host gives the secure inputs. Everything but the stores is optional.
pub struct Options {
    /// The vault every secret of the host is kept in.
    pub vault: Arc<Mutex<Vault>>,
    /// The saved credentials, once the link has made them.
    pub credentials: crate::scrub::Saved,
    pub grants: Arc<std::sync::Mutex<CredentialGrants>>,
    pub recipient_grants: Arc<std::sync::Mutex<RecipientGrants>>,
    /// Hides the secrets: made before the workspace is, so the store can use it.
    pub scrubbing: Arc<Scrubbing>,
    pub seams: Seams,
    pub accounts: Option<Arc<dyn Accounts>>,
    pub settings: Box<dyn Fn() -> Value + Send + Sync>,
    pub allow_local_http: bool,
    pub trusted_exec_dirs: Option<Vec<String>>,
    pub page_unavailable: Option<String>,
    pub otp_issuers: Option<Value>,
    pub inputs: Option<Arc<SecureInputs>>,
}

/// The `SecureInputs` the rest of the host calls.
struct Facade(Arc<SecureInputs>);

impl bk_core::SecureInputs for Facade {
    fn cancel(&self, _ws: &Arc<Workspace>, chat: Option<&str>) {
        self.0.cancel(chat);
    }

    fn answer(&self, view: &Value, answer: &Value) -> Result<Value> {
        crate::plan::secure_answer(view, answer)
    }
}

/// The secure inputs of a host.
pub struct Secure {
    pub vault: Arc<SharedVault>,
    pub inputs: Arc<SecureInputs>,
    pub hub: Arc<Hub>,
    pub saved: Arc<SavedCredentials>,
    pub scrubbing: Arc<Scrubbing>,
    recipients: Arc<std::sync::Mutex<RecipientGrants>>,
    stopped: OnceLock<()>,
}

impl Feature for Secure {
    /// Every secret that must never be shown or kept: the vault's, the host's own and the ones just used.
    /// The host's trait asks for plain texts; whoever calls it keeps them as short a time as it can.
    fn secrets(&self) -> Vec<String> {
        let mut out: Vec<String> = self.scrubbing.active_secrets().iter().map(|secret: &Secret| secret.expose().to_owned()).collect();
        out.extend(self.inputs.hidden());
        out
    }

    fn chats_go(&self, _ws: &Arc<Workspace>, _state: &mut State, chats: &[String]) {
        for chat in chats {
            self.inputs.cancel(Some(chat));
        }
    }

    fn bot_goes(&self, _ws: &Arc<Workspace>, _state: &mut State, bot: &str) {
        let mut grants = crate::tools::locked(&self.recipients);
        if let Err(error) = grants.revoke_for_bot(&Value::from(bot)) {
            tracing::warn!(%error, "could not revoke a bot's standing grants");
        }
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> bk_core::BoxFuture<()> {
        // Nothing waits for the secure inputs to finish: a wiped handle is gone at once.
        let _ = self.stopped.set(());
        self.inputs.cancel(None);
        Box::pin(async {})
    }
}

/// Puts the secure inputs in the host: the vault, the recipient rules, the private entry of values,
/// the calls of the apps and the six tools.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, options: Options) -> Arc<Secure> {
    let inputs = options.inputs.unwrap_or_else(|| Arc::new(SecureInputs::new()));
    let weak = Arc::downgrade(ws);
    inputs.on_change(Arc::new(move || {
        if let Some(ws) = weak.upgrade() {
            ws.mark("otpHandles");
        }
    }));
    options.scrubbing.with_inputs(inputs.clone());
    options.scrubbing.with_saved(options.credentials.clone());
    let mut hub = Hub::new(inputs.clone());
    hub.seams = options.seams;
    hub.credentials = Box::new(move || (options.credentials)());
    hub.grants = Some(options.grants.clone());
    hub.settings = options.settings;
    hub.allow_local_http = options.allow_local_http;
    hub.trusted_exec_dirs = options.trusted_exec_dirs;
    hub.page_unavailable = options.page_unavailable;
    hub.otp_issuers = options.otp_issuers;
    let hub = Arc::new(hub);
    let saved_hub = hub.clone();
    let saved = Arc::new(SavedCredentials::new(Box::new(move || saved_hub.store()), Some(options.grants)));
    ws.put_secure_inputs(Arc::new(Facade(inputs.clone())));
    let weak = Arc::downgrade(ws);
    let changed = move || {
        if let Some(ws) = weak.upgrade() {
            ws.mark("vault");
        }
    };
    let vault = Arc::new(SharedVault(options.vault.clone(), Arc::new(changed)));
    ws.put_vault(vault.clone());
    ws.put_recipients(Arc::new(Gate { hub: hub.clone(), grants: options.recipient_grants.clone() }));
    let me = Arc::new(Secure {
        vault,
        inputs: inputs.clone(),
        hub: hub.clone(),
        saved: saved.clone(),
        scrubbing: options.scrubbing,
        recipients: options.recipient_grants.clone(),
        stopped: OnceLock::new(),
    });
    ws.add_feature(me.clone());
    let calls = Arc::new(Calls {
        saved,
        vault: options.vault,
        accounts: options.accounts.unwrap_or_else(|| Arc::new(NoAccounts)),
        recipients: options.recipient_grants,
        inputs,
    });
    register(registry, calls);
    registry.tools(SecureTools::new(hub));
    me
}
