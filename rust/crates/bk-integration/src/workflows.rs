//! What workflows ask of the secrets and of the model providers, answered by the parts that own them
//! (`desktop/desktop/workflows.mjs`: `secureInputs.scrubRecent`, `ws.scrubOutput`, `getStandingGrants`,
//! `getCredentials`; `ws.providers`).
//!
//! ```ignore
//! let credentials = || link.credentials();   // the same getter the secure feature was given
//! workflows.set_secrets(Arc::new(WorkflowSecrets::new(&ws, &secure.scrubbing, &secure.inputs, &secure.saved, credentials)));
//! workflows.set_models(Arc::new(WorkflowModels::new(&ws, &plans)));
//! ```
//!
//! Both hold their parts weakly: workflows live inside the workspace, and a part that held the workspace
//! back would keep it open. A part that is gone answers as a host that is closing does, and a secret that
//! can no longer be hidden is never handed on: a text that cannot be scrubbed comes back empty.
//!
//! Nothing here reads the workspace state, so every call is safe with it held (the store scrubs what it
//! keeps while it holds it). In particular the providers are looked up in the registry only: asking
//! whether one is switched on would read the settings again, from inside the model selection.
//!
//! What a step sees of a credential is its facts (id, name, kind, source), never a value, and the picker
//! gets what the page of saved credentials gets. The saved credentials stay readable when the store is
//! locked, as in the JavaScript: a locked store lists and names, and reports `locked`.

use std::sync::{Arc, Weak};

use bk_base::{Error, Result, Value, json};
use bk_core::{BoxFuture, Workspace};
use bk_credentials::{
    credentials::{Credentials, reason},
    saved::{NOT_READY, SavedCredentials},
};
use bk_plans::Plans;
use bk_secure::{inputs::SecureInputs, scrub::Scrubbing};
use bk_workflows::collab::{ModelCatalog, Secrets};

/// How many uses of credentials a step keeps (`summarizeCredentialAuditForStep`).
const AUDIT_LIMIT: u32 = 25;
/// What a step is told of a saved credential.
const FACTS: [&str; 4] = ["id", "name", "kind", "source"];
const CLOSING: &str = "Botkins is closing";

/// The saved credentials, once the link has made them.
pub type Credential = Box<dyn Fn() -> Option<Arc<Credentials>> + Send + Sync>;

/// The secrets a workflow step must not show, and the credentials it may be given.
pub struct WorkflowSecrets {
    ws: Weak<Workspace>,
    scrubbing: Weak<Scrubbing>,
    inputs: Weak<SecureInputs>,
    saved: Weak<SavedCredentials>,
    credentials: Credential,
}

impl WorkflowSecrets {
    /// `credentials` is how the host finds its saved credentials; it has to be the one the secure feature
    /// and `saved` were given, so the picker and the check of an id agree on whether they are there.
    pub fn new(
        ws: &Arc<Workspace>,
        scrubbing: &Arc<Scrubbing>,
        inputs: &Arc<SecureInputs>,
        saved: &Arc<SavedCredentials>,
        credentials: impl Fn() -> Option<Arc<Credentials>> + Send + Sync + 'static,
    ) -> Self {
        Self {
            ws: Arc::downgrade(ws),
            scrubbing: Arc::downgrade(scrubbing),
            inputs: Arc::downgrade(inputs),
            saved: Arc::downgrade(saved),
            credentials: Box::new(credentials),
        }
    }

    /// Whether the workspace is there and is not on its way down.
    fn open(&self) -> bool {
        self.ws.upgrade().is_some_and(|ws| !ws.is_closing())
    }
}

/// A saved credential as a step may see it: the facts only. Whatever else the store keeps of it stays there.
fn facts(entry: &Value) -> Value {
    Value::Object(FACTS.iter().filter_map(|key| entry.get(*key).filter(|fact| fact.is_string()).map(|fact| ((*key).to_owned(), fact.clone()))).collect())
}

impl Secrets for WorkflowSecrets {
    /// The secrets typed in lately, and the one-time codes in use. Without the secure inputs it is the
    /// whole scrub, which hides those too.
    fn scrub_recent(&self, text: &str) -> String {
        if text.is_empty() {
            return String::new();
        }
        match self.inputs.upgrade() {
            Some(inputs) => inputs.scrub_recent(text),
            None => self.scrub_output(text),
        }
    }

    /// Every secret of the host. A vault that is locked has none to read; the recent ones are still taken
    /// out. Without the scrubbing nothing can be told apart, so nothing is kept.
    fn scrub_output(&self, text: &str) -> String {
        if text.is_empty() {
            return String::new();
        }
        self.scrubbing.upgrade().map_or_else(String::new, |scrubbing| scrubbing.scrub_output(text))
    }

    /// Without a run and a step the log would not be told apart: every use of every step would answer.
    fn credential_audit(&self, run_id: &str, node_id: &str) -> Vec<Value> {
        if run_id.is_empty() || node_id.is_empty() || !self.open() {
            return Vec::new();
        }
        let Some(saved) = self.saved.upgrade() else { return Vec::new() };
        saved.audit(&json!({"workflowRunId": run_id, "workflowNodeId": node_id, "limit": AUDIT_LIMIT}))
    }

    fn credentials_ready(&self) -> bool {
        self.open() && (self.credentials)().is_some()
    }

    fn workflow_choices(&self, input: &Value) -> BoxFuture<Result<Value>> {
        let ws = self.ws.upgrade().filter(|ws| !ws.is_closing());
        let saved = self.saved.upgrade();
        let input = input.clone();
        Box::pin(async move {
            if ws.is_none() {
                return Err(Error::new(CLOSING));
            }
            let saved = saved.ok_or_else(|| Error::new(NOT_READY))?;
            saved.workflow_choices(&input).await.map_err(|failure| Error::new(reason(&failure)))
        })
    }

    fn credential(&self, id: &str) -> BoxFuture<Result<Option<Value>>> {
        let open = self.open();
        let store = if open { (self.credentials)() } else { None };
        let id = id.to_owned();
        Box::pin(async move {
            if !open {
                return Err(Error::new(CLOSING));
            }
            let store = store.ok_or_else(|| Error::new(NOT_READY))?;
            let entry = store.resolve_entry(&id).await.map_err(|failure| Error::new(reason(&failure)))?;
            Ok(entry.as_ref().map(facts))
        })
    }
}

/// What the model providers say to a step that names a model.
pub struct WorkflowModels {
    ws: Weak<Workspace>,
    plans: Weak<Plans>,
}

impl WorkflowModels {
    pub fn new(ws: &Arc<Workspace>, plans: &Arc<Plans>) -> Self {
        Self { ws: Arc::downgrade(ws), plans: Arc::downgrade(plans) }
    }

    fn plans(&self) -> Option<Arc<Plans>> {
        if self.ws.upgrade()?.is_closing() {
            return None;
        }
        self.plans.upgrade()
    }
}

impl ModelCatalog for WorkflowModels {
    /// The provider the registry lists first.
    fn default_provider(&self) -> Option<String> {
        self.plans()?.providers().list().first().map(|provider| provider.id().to_owned())
    }

    /// Whether the registry knows the id, switched on or not, as `providers.byId.has` does.
    fn has_provider(&self, id: &str) -> bool {
        self.plans().is_some_and(|plans| plans.providers().require(id).is_ok())
    }
}

#[cfg(test)]
mod tests {
    use std::{future::Future, path::Path, pin::Pin, sync::mpsc, time::Duration};

    use bk_base::Json;
    use bk_core::{Args, Call, Caller, Headless, Opening, Registry};
    use bk_credentials::{
        credentials::CredentialsOptions,
        grants::{CredentialGrants, GrantsOptions},
        proton::install::{Download, Fetch},
        vault::Vault,
    };
    use parking_lot::Mutex;
    use tokio_util::sync::CancellationToken;

    use super::*;

    const VAULT_SECRET: &str = "vault-secret-VALUE-8812";
    const RECENT_SECRET: &str = "recent-typed-VALUE-3341";
    const SAVED_VALUE: &str = "ghp_SAVED_credential_VALUE_99";

    struct NoFetch;

    impl Fetch for NoFetch {
        fn get<'a>(&'a self, _url: &'a str) -> Pin<Box<dyn Future<Output = std::io::Result<Download>> + Send + 'a>> {
            Box::pin(async { Err(std::io::Error::other("no network in tests")) })
        }
    }

    type Slot = Arc<Mutex<Option<Arc<Credentials>>>>;

    struct Rig {
        dir: tempfile::TempDir,
        closing: CancellationToken,
        ws: Arc<Workspace>,
        scrubbing: Arc<Scrubbing>,
        inputs: Arc<SecureInputs>,
        grants: Arc<std::sync::Mutex<CredentialGrants>>,
        slot: Slot,
        saved: Arc<SavedCredentials>,
        secrets: Arc<WorkflowSecrets>,
    }

    fn open_store(dir: &Path) -> Arc<Credentials> {
        Credentials::new(CredentialsOptions {
            dir: dir.to_path_buf(),
            wrap: None,
            // No folder: a test never starts the person's own password managers.
            search_path: Some(Vec::new()),
            platform: None,
            now: None,
            on_change: None,
            on_proton_finished: None,
            fetcher: Arc::new(NoFetch),
            timer: None,
            installer: None,
        })
    }

    impl Rig {
        /// `locked_vault` and `locked_store` leave a vault and saved credentials this run cannot open.
        fn build(locked_vault: bool, locked_store: bool) -> Self {
            let dir = tempfile::tempdir().expect("a temporary folder");
            let (vault_dir, store_dir) = (dir.path().join("vault"), dir.path().join("store"));
            std::fs::create_dir_all(&store_dir).expect("a folder");
            let vault = if locked_vault {
                std::fs::create_dir_all(&vault_dir).expect("a folder");
                let sealed = json!({"key": {"by": "os", "data": "not-ours"}, "entries": {}});
                std::fs::write(vault_dir.join("vault.json"), sealed.to_string()).expect("a vault");
                Vault::new(&vault_dir, None).expect("a vault")
            } else {
                let mut vault = Vault::new(&vault_dir, None).expect("a vault");
                vault.put(VAULT_SECRET, &json!({"name": "Vault one"}), Some("vault-one")).expect("a secret");
                vault
            };
            assert_eq!(vault.locked(), locked_vault);
            if locked_store {
                let sealed = json!({
                    "version": 1, "key": "AAAA", "wrapped": true,
                    "entries": [{"id": "old-1", "name": "Old key", "kind": "api-key", "source": "vault"}],
                });
                std::fs::write(store_dir.join("credentials.json"), sealed.to_string()).expect("a store");
            }
            let closing = CancellationToken::new();
            let ws = Workspace::open(Opening {
                dir: dir.path().join("data"),
                version: "test".into(),
                host: Arc::new(Headless::default()),
                scrub: None,
                closing: closing.clone(),
            })
            .expect("a workspace");
            let scrubbing = Scrubbing::new(Arc::new(Mutex::new(vault)), Box::new(Vec::new));
            let inputs = Arc::new(SecureInputs::new());
            scrubbing.with_inputs(inputs.clone());
            let store = open_store(&store_dir);
            assert_eq!(store.locked(), locked_store);
            let slot: Slot = Arc::new(Mutex::new(Some(store)));
            let grants =
                Arc::new(std::sync::Mutex::new(CredentialGrants::new(GrantsOptions { dir: Some(dir.path().join("grants")), ..GrantsOptions::default() })));
            let saved = Arc::new(SavedCredentials::new(
                Box::new({
                    let slot = slot.clone();
                    move || slot.lock().clone()
                }),
                Some(grants.clone()),
            ));
            let secrets = Arc::new(WorkflowSecrets::new(&ws, &scrubbing, &inputs, &saved, {
                let slot = slot.clone();
                move || slot.lock().clone()
            }));
            Self { dir, closing, ws, scrubbing, inputs, grants, slot, saved, secrets }
        }

        fn new() -> Self {
            Self::build(false, false)
        }

        fn store(&self) -> Arc<Credentials> {
            self.slot.lock().clone().expect("the saved credentials")
        }

        fn audit(&self, run: &str, node: &str, credential: &str, outcome: &str) {
            self.grants
                .lock()
                .expect("the grants")
                .record_audit(
                    &json!({"botId": "bot", "credentialId": credential, "operation": "http", "destination": "api.example.com", "outcome": outcome, "workflowRunId": run, "workflowNodeId": node}),
                    None,
                )
                .expect("an entry");
        }
    }

    #[test]
    fn output_loses_the_secrets_of_the_vault_and_the_ones_typed_in_lately() {
        let rig = Rig::new();
        rig.inputs.remember_secrets(&[RECENT_SECRET], 60_000);
        let text = format!("vault {VAULT_SECRET}, typed {RECENT_SECRET}, plain words");
        let out = rig.secrets.scrub_output(&text);
        assert!(!out.contains(VAULT_SECRET) && !out.contains(RECENT_SECRET), "{out}");
        assert!(out.contains("plain words"));
        // As `secureInputs.scrubRecent` does: only what was typed in lately.
        let recent = rig.secrets.scrub_recent(&text);
        assert!(!recent.contains(RECENT_SECRET) && recent.contains(VAULT_SECRET), "{recent}");
        assert_eq!(rig.secrets.scrub_output(""), "");
        assert_eq!(rig.secrets.scrub_recent(""), "");
    }

    #[test]
    fn a_locked_vault_reads_nothing_and_the_recent_secrets_are_still_hidden() {
        let rig = Rig::build(true, false);
        rig.inputs.remember_secrets(&[RECENT_SECRET], 60_000);
        let out = rig.secrets.scrub_output(&format!("a {VAULT_SECRET} b {RECENT_SECRET}"));
        assert!(!out.contains(RECENT_SECRET), "{out}");
        assert!(out.contains(VAULT_SECRET), "a locked vault is not opened to hide what is in it: {out}");
    }

    #[test]
    fn a_part_that_is_gone_hides_what_it_cannot_tell_apart() {
        let rig = Rig::new();
        let secrets = rig.secrets.clone();
        let text = format!("{VAULT_SECRET} and {RECENT_SECRET}");
        rig.inputs.remember_secrets(&[RECENT_SECRET], 60_000);
        let Rig { scrubbing, inputs, dir: _dir, .. } = rig;
        // The scrubbing keeps the inputs, so the inputs go with it.
        drop(inputs);
        drop(scrubbing);
        assert_eq!(secrets.scrub_output(&text), "");
        assert_eq!(secrets.scrub_recent(&text), "");
    }

    #[test]
    fn without_the_inputs_the_recent_scrub_is_the_whole_one() {
        let rig = Rig::new();
        let inputs = Arc::new(SecureInputs::new());
        let secrets = WorkflowSecrets::new(&rig.ws, &rig.scrubbing, &inputs, &rig.saved, || None);
        drop(inputs);
        let out = secrets.scrub_recent(&format!("kept {VAULT_SECRET}"));
        assert!(!out.contains(VAULT_SECRET), "{out}");
    }

    #[test]
    fn the_uses_of_a_step_are_its_own_and_newest_first() {
        let rig = Rig::new();
        rig.audit("run-1", "a", "cred-1", "allowed");
        rig.audit("run-1", "b", "cred-2", "allowed");
        rig.audit("run-2", "a", "cred-3", "allowed");
        rig.audit("run-1", "a", "cred-1", "denied");
        let uses = rig.secrets.credential_audit("run-1", "a");
        let seen: Vec<(&str, &str)> =
            uses.iter().map(|entry| (entry.text("credentialId").unwrap_or_default(), entry.text("outcome").unwrap_or_default())).collect();
        assert_eq!(seen, [("cred-1", "denied"), ("cred-1", "allowed")]);
        assert!(rig.secrets.credential_audit("run-9", "a").is_empty());
    }

    #[test]
    fn a_step_without_a_run_or_a_node_is_not_given_every_use() {
        let rig = Rig::new();
        rig.audit("run-1", "a", "cred-1", "allowed");
        assert!(rig.secrets.credential_audit("", "a").is_empty());
        assert!(rig.secrets.credential_audit("run-1", "").is_empty());
        assert!(rig.secrets.credential_audit("", "").is_empty());
        assert_eq!(rig.secrets.credential_audit("run-1", "a").len(), 1);
        rig.closing.cancel();
        assert!(rig.secrets.credential_audit("run-1", "a").is_empty());
    }

    #[test]
    fn the_uses_of_a_step_are_at_most_twenty_five() {
        let rig = Rig::new();
        for index in 0..30 {
            rig.audit("run-1", "a", &format!("cred-{index}"), "allowed");
        }
        let uses = rig.secrets.credential_audit("run-1", "a");
        assert_eq!(uses.len(), 25);
        assert_eq!(uses[0].text("credentialId"), Some("cred-29"));
    }

    #[tokio::test]
    async fn a_credential_is_known_by_its_facts_and_never_by_its_value() {
        let rig = Rig::new();
        let id = rig
            .store()
            .save(&json!({"name": "GitHub token", "kind": "api-key", "username": "octo", "website": "https://github.com", "notes": "private note", "value": SAVED_VALUE}))
            .expect("saved");
        let entry = rig.secrets.credential(&id).await.expect("an answer").expect("a credential");
        assert_eq!(entry.text("name"), Some("GitHub token"));
        assert_eq!(entry.text("kind"), Some("api-key"));
        assert_eq!(entry.text("id"), Some(id.as_str()));
        let keys: Vec<&String> = entry.as_object().expect("an object").keys().collect();
        assert!(keys.iter().all(|key| FACTS.contains(&key.as_str())), "{keys:?}");
        let shown = entry.to_string();
        for hidden in [SAVED_VALUE, "octo", "private note"] {
            assert!(!shown.contains(hidden), "{shown}");
        }
        assert!(rig.secrets.credential("no-such-credential").await.expect("an answer").is_none());
    }

    #[tokio::test]
    async fn the_picker_gets_what_the_page_of_saved_credentials_gets() {
        let rig = Rig::new();
        rig.store().save(&json!({"name": "GitHub token", "kind": "api-key", "notes": "private note", "value": SAVED_VALUE})).expect("saved");
        rig.store().save(&json!({"name": "Mail login", "kind": "login", "username": "me", "value": "another-VALUE-12345"})).expect("saved");
        let choices = rig.secrets.workflow_choices(&json!({"query": "github"})).await.expect("choices");
        assert_eq!(choices.at("locked"), &Value::Bool(false));
        let names: Vec<&str> = choices.list("items").iter().filter_map(|item| item.text("name")).collect();
        assert_eq!(names, ["GitHub token"]);
        let shown = choices.to_string();
        for hidden in [SAVED_VALUE, "private note", "another-VALUE-12345"] {
            assert!(!shown.contains(hidden), "{shown}");
        }
        let all = rig.secrets.workflow_choices(&json!({})).await.expect("choices");
        assert_eq!(all.list("items").len(), 2);
    }

    #[tokio::test]
    async fn locked_saved_credentials_list_and_name_but_say_so() {
        let rig = Rig::build(false, true);
        assert!(rig.secrets.credentials_ready());
        let entry = rig.secrets.credential("old-1").await.expect("an answer").expect("a credential");
        assert_eq!(entry.text("name"), Some("Old key"));
        let choices = rig.secrets.workflow_choices(&json!({})).await.expect("choices");
        assert_eq!(choices.at("locked"), &Value::Bool(true));
        assert_eq!(choices.list("items").len(), 1);
    }

    #[tokio::test]
    async fn saved_credentials_that_are_not_made_yet_are_not_ready() {
        let rig = Rig::new();
        let made = rig.slot.lock().take();
        assert!(!rig.secrets.credentials_ready());
        let error = rig.secrets.credential("anything").await.expect_err("not ready");
        assert_eq!(error.message(), NOT_READY);
        let error = rig.secrets.workflow_choices(&json!({})).await.expect_err("not ready");
        assert_eq!(error.message(), NOT_READY);
        *rig.slot.lock() = made;
        assert!(rig.secrets.credentials_ready());
    }

    #[tokio::test]
    async fn a_host_that_is_closing_or_gone_gives_no_credentials() {
        let rig = Rig::new();
        let id = rig.store().save(&json!({"name": "Key", "value": SAVED_VALUE})).expect("saved");
        rig.closing.cancel();
        assert!(!rig.secrets.credentials_ready());
        assert_eq!(rig.secrets.credential(&id).await.expect_err("closing").message(), CLOSING);
        assert_eq!(rig.secrets.workflow_choices(&json!({})).await.expect_err("closing").message(), CLOSING);
        // Scrubbing goes on while closing: the last texts are kept with the host's secrets out.
        rig.inputs.remember_secrets(&[RECENT_SECRET], 60_000);
        assert!(!rig.secrets.scrub_output(RECENT_SECRET).contains(RECENT_SECRET));

        let rig = Rig::new();
        let Rig { secrets, ws, dir: _dir, saved, .. } = rig;
        drop(saved);
        assert_eq!(secrets.workflow_choices(&json!({})).await.expect_err("gone").message(), NOT_READY);
        drop(ws);
        assert_eq!(secrets.credential("x").await.expect_err("gone").message(), CLOSING);
        assert!(!secrets.credentials_ready());
    }

    #[test]
    fn nothing_waits_for_the_workspace_state() {
        let rig = Rig::new();
        rig.audit("run-1", "a", "cred-1", "allowed");
        let secrets = rig.secrets.clone();
        let held = rig.ws.write();
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            let answered = (
                secrets.scrub_output(VAULT_SECRET),
                secrets.scrub_recent(VAULT_SECRET),
                secrets.credential_audit("run-1", "a").len(),
                secrets.credentials_ready(),
            );
            let _ = sender.send(answered);
        });
        let answered = receiver.recv_timeout(Duration::from_secs(10)).expect("answers with the state held");
        drop(held);
        assert!(!answered.0.contains(VAULT_SECRET));
        assert_eq!((answered.2, answered.3), (1, true));
    }

    struct Models {
        _dir: tempfile::TempDir,
        closing: CancellationToken,
        ws: Arc<Workspace>,
        plans: Arc<Plans>,
        models: Arc<WorkflowModels>,
    }

    fn models() -> Models {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let closing = CancellationToken::new();
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: closing.clone(),
        })
        .expect("a workspace");
        let mut config = bk_plans::Config::new(dir.path().into(), "test");
        config.machine.home = dir.path().to_string_lossy().into_owned();
        config.machine.env.clear();
        config.only = vec!["codex".to_owned(), "claude".to_owned()];
        config.update_auto_check = false;
        let plans = bk_plans::install_with(&ws, &mut Registry::default(), config).expect("plans");
        let models = Arc::new(WorkflowModels::new(&ws, &plans));
        Models { _dir: dir, closing, ws, plans, models }
    }

    #[tokio::test]
    async fn the_default_provider_is_the_first_of_the_registry_and_the_known_ones_are_its_own() {
        let held = models();
        let (models, plans) = (&held.models, &held.plans);
        let first = plans.providers().list().first().expect("a provider").id().to_owned();
        assert_eq!(models.default_provider().as_deref(), Some(first.as_str()));
        assert!(models.has_provider("codex") && models.has_provider("claude"));
        assert!(!models.has_provider("opencode") && !models.has_provider("nope") && !models.has_provider(""));
    }

    #[tokio::test]
    async fn a_provider_that_is_switched_off_is_still_known() {
        let held = models();
        held.ws.write().settings_mut()["providers"]["codex"] = json!({"enabled": false});
        assert!(held.models.has_provider("codex"));
    }

    #[tokio::test]
    async fn models_are_nothing_when_the_host_is_closing_or_gone() {
        let held = models();
        held.closing.cancel();
        assert!(held.models.default_provider().is_none() && !held.models.has_provider("codex"));

        let Models { models, ws, _dir, .. } = models();
        assert!(models.default_provider().is_some());
        drop(ws);
        assert!(models.default_provider().is_none() && !models.has_provider("codex"));
    }

    #[tokio::test]
    async fn models_do_not_read_the_state_a_selection_holds() {
        let rig = models();
        let models = rig.models.clone();
        let held = rig.ws.write();
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = sender.send((models.default_provider(), models.has_provider("codex")));
        });
        let answered = receiver.recv_timeout(Duration::from_secs(10)).expect("answers with the state held");
        drop(held);
        assert!(answered.0.is_some() && answered.1);
    }

    #[tokio::test]
    async fn workflows_put_the_real_answers_in_place_of_their_own() {
        let rig = Rig::new();
        let id = rig.store().save(&json!({"name": "GitHub token", "kind": "api-key", "value": SAVED_VALUE})).expect("saved");
        rig.inputs.remember_secrets(&[RECENT_SECRET], 60_000);
        let mut registry = Registry::default();
        let workflows = bk_workflows::install(&rig.ws, &mut registry);
        let before = workflows.around();
        assert!(!before.secrets.credentials_ready() && before.models.default_provider().is_none());

        let provided = models();
        workflows.set_secrets(rig.secrets.clone());
        workflows.set_models(provided.models.clone());
        let around = workflows.around();
        assert!(around.secrets.credentials_ready());
        assert!(!around.secrets.scrub_output(&format!("x {RECENT_SECRET}")).contains(RECENT_SECRET));
        assert!(around.models.has_provider("codex") && around.models.default_provider().is_some());
        let named = around.secrets.credential(&id).await.expect("an answer").expect("a credential");
        assert_eq!(named.text("name"), Some("GitHub token"));

        let call = Call {
            ws: rig.ws.clone(),
            method: "workflowCredentialChoices".into(),
            args: Args(vec![json!({"query": "github"})]),
            caller: Caller::local(),
            cancel: CancellationToken::new(),
        };
        let choices = registry.dispatch(call).expect("a call of workflows").await.expect("choices");
        assert_eq!(choices.list("items").len(), 1);
        assert!(!choices.to_string().contains(SAVED_VALUE));
        provided.closing.cancel();
        assert!(workflows.around().models.default_provider().is_none());
    }
}
