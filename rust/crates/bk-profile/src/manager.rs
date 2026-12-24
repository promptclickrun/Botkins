//! The account profile that ties this installation to a hosted profile directory (`desktop/desktop/profile.mjs`).
//!
//! The session token and the verifier that finishes a browser sign-in are kept in one protected file
//! and are never part of what the window or the command line is answered. Only the person's identity
//! and the public directory are.
//!
//! JavaScript runs this on one thread, so a check that a sign-in "is still the same" after an `await`
//! is a comparison of two counters. Here too: the lock on the state is held for a moment and never
//! across an `.await`, and work that JavaScript starts and lets run on its own (a bind, a connect) is
//! a spawned task whose answer is shared by everyone who waits for it.

use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, refuse};
use bk_credentials::keystore::KeyStore;
use bk_linkclient::{keys::PairDevice, profile::ProfileAttempt, profile::ProfileError};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use parking_lot::Mutex;
use tokio::time::Instant;

use crate::{
    service::{Local, ProfileService, Remote},
    text::{EMAIL_LIMIT, HostView, PROFILE_AVATARS, PROFILE_NAME_LIMIT, avatar_text, host_view, public_profile, safe_code, start_url, text},
};

const VERSION: u32 = 1;
const SIGN_IN_FIRST: &str = "Sign in to manage your profile.";
const NOT_CONNECTED: &str = "Sign in to manage this computer's profile connection.";

type Bound = Shared<BoxFuture<'static, Result<Vec<String>>>>;
type Published = Shared<BoxFuture<'static, Result<Option<HostView>>>>;
type Connected = Shared<BoxFuture<'static, Result<Value>>>;

/// What the profile service listed last: the person's computers, devices and the devices that wait to be approved.
#[derive(Clone, Debug)]
struct Directory {
    hosts: Vec<HostView>,
    devices: Vec<Value>,
    pending: Vec<Value>,
}

struct Connecting {
    serial: u64,
    epoch: u64,
    token: String,
    promise: Connected,
}

/// How long a computer that couldn't be bound is left alone by events after the first failure, and at most.
const FIRST_WAIT: Duration = Duration::from_secs(30);
const LONGEST_WAIT: Duration = Duration::from_secs(10 * 60);

/// Why the computers are bound now.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Cause {
    /// Something changed. What failed a moment ago is left for later: the profile service may be refusing because it is asked
    /// too often, and an event may be what a failed try itself brought about.
    Event,
    /// The person or a start asked for it: everything is tried at once.
    Asked,
}

/// When events may try a computer again.
struct Wait {
    until: Instant,
    length: Duration,
}

#[derive(Default)]
struct Inner {
    /// The file has a sign-in that this start can't open.
    locked: bool,
    session: Option<Value>,
    pending: Option<Value>,
    /// Which sign-in attempt `pending` is: a new one is a different attempt even when it looks the same.
    pending_serial: u64,
    directory: Option<Directory>,
    opted_out: bool,
    migration_prompted: bool,
    local_link_disabled: bool,
    local_published: bool,
    local_disconnected: bool,
    pending_bindings: Vec<String>,
    /// What each computer was known as when it was bound: the name, key and routes its pairing had here, not those it answered
    /// with. An old pairing may differ from the answer for good, and would be bound again at every look.
    bound_hosts: Map,
    waits: HashMap<String, Wait>,
    binding: bool,
    bind_again: Option<Cause>,
    binding_promise: Option<Bound>,
    local_bind: Option<Published>,
    connecting: HashMap<String, Connecting>,
    connect_serial: u64,
    /// Goes up whenever the sign-in changes or is cancelled: work that started before it is dropped when it ends.
    generation: u64,
}

/// What the host gives the manager.
pub struct Options {
    /// The profile's file (`profile.json`).
    pub file: Option<PathBuf>,
    /// What wraps the file's content. Without it only the person's choices are kept, never a token.
    pub protect: Option<Arc<dyn KeyStore>>,
    pub api: Arc<dyn ProfileService>,
    pub local: Option<Arc<dyn Local>>,
    pub remote: Option<Arc<dyn Remote>>,
    /// Whether this computer is in use already: it has bots or chats, or is a node host.
    pub workspace: Box<dyn Fn() -> bool + Send + Sync>,
    /// Public facts of this device, sent to a computer when connecting to it.
    pub device: PairDevice,
    /// Called after the local profile state changed.
    pub changed: Box<dyn Fn() + Send + Sync>,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
}

/// The profile of the person on this computer.
pub struct ProfileManager {
    file: Option<PathBuf>,
    protect: Option<Arc<dyn KeyStore>>,
    api: Arc<dyn ProfileService>,
    local: Option<Arc<dyn Local>>,
    remote: Option<Arc<dyn Remote>>,
    workspace: Box<dyn Fn() -> bool + Send + Sync>,
    device: PairDevice,
    changed: Box<dyn Fn() + Send + Sync>,
    log: Box<dyn Fn(&str) + Send + Sync>,
    state: Mutex<Inner>,
}

/// Runs the work at once, as a JavaScript promise does, and lets everyone who waits for it share the answer.
fn spawn_shared<T: Clone + Send + Sync + 'static>(work: impl Future<Output = T> + Send + 'static, lost: T) -> Shared<BoxFuture<'static, T>> {
    let handle = tokio::spawn(work);
    async move { handle.await.unwrap_or(lost) }.boxed().shared()
}

fn lost<T>() -> Result<T> {
    Err(Error::system("profile work ended without an answer"))
}

/// An error of the profile service. Its status is the error's code, so a 401 can be told from the rest.
pub(crate) fn api_error(error: ProfileError) -> Error {
    if error.status == 0 { Error::new(error.message) } else { Error::coded(error.status.to_string(), error.message) }
}

fn unauthorized(error: &Error) -> bool {
    error.code() == Some("401")
}

impl ProfileManager {
    /// Opens the profile, reading its file. A locked or damaged file is treated as signed out and left untouched.
    pub fn open(options: Options) -> Result<Arc<Self>> {
        let Options { file, protect, api, local, remote, workspace, device, changed, log } = options;
        let manager = Arc::new(Self { file, protect, api, local, remote, workspace, device, changed, log, state: Mutex::new(Inner::default()) });
        manager.load()?;
        Ok(manager)
    }

    fn load(&self) -> Result<()> {
        let Some(file) = &self.file else { return Ok(()) };
        let Some(saved) = std::fs::read_to_string(file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()) else { return Ok(()) };
        let wrapped = saved.at("protected");
        let plain = !truthy(wrapped) && truthy(saved.at("plain"));
        let value: Option<String> = match &self.protect {
            _ if plain => saved.at("plain").as_str().map(str::to_owned),
            Some(protect) if truthy(wrapped) => wrapped.as_str().and_then(|wrapped| protect.unwrap(wrapped)).map(|secret| secret.expose().to_owned()),
            _ => None,
        };
        let Some(value) = value else {
            if truthy(wrapped) {
                // The keychain may answer at the next start: until then nothing is written over what it can open.
                self.state.lock().locked = true;
                tracing::warn!("The profile's sign-in can't be opened on this start. It is kept as it is.");
            }
            return Ok(());
        };
        let Ok(state) = serde_json::from_str::<Value>(&value) else { return Ok(()) };
        if state.is_null() {
            return Ok(());
        }
        let mut inner = self.state.lock();
        if plain || self.protect.is_none() {
            // A development or trial folder may have no keychain, and a sign-out may have found it locked. Such a
            // file can remember the person's local-only choice, but never bring back a token, a verifier or a retry
            // that belongs to a profile.
            inner.opted_out = state.yes("optedOut");
            inner.migration_prompted = state.yes("migrationPrompted");
            inner.local_link_disabled = state.yes("localLinkDisabled");
            inner.local_disconnected = state.yes("localDisconnected");
            drop(inner);
            return self.save();
        }
        let object = |key: &str| Some(state.at(key).clone()).filter(|value| value.is_object() || value.is_array());
        inner.session = object("session");
        inner.pending = object("pending");
        inner.opted_out = state.yes("optedOut");
        inner.migration_prompted = state.yes("migrationPrompted");
        inner.local_link_disabled = state.yes("localLinkDisabled");
        inner.local_published = state.yes("localPublished");
        inner.local_disconnected = state.yes("localDisconnected");
        inner.pending_bindings = state.texts("pendingBindings").into_iter().map(str::to_owned).collect();
        inner.bound_hosts = state.object("boundHosts").cloned().unwrap_or_default();
        Ok(())
    }

    /// Writes the file: the whole state under one protected value, so neither secret can be read or logged from JSON.
    fn save(&self) -> Result<()> {
        let Some(file) = &self.file else { return Ok(()) };
        let (state, plain, secret) = {
            let mut inner = self.state.lock();
            if inner.locked {
                // Only the person's next sign-in takes the place of one that doesn't open.
                if self.protect.is_none() || inner.session.is_none() {
                    return Ok(());
                }
                inner.locked = false;
            }
            let state = js::stringify(&json!({
                "version": VERSION,
                "session": inner.session.clone().unwrap_or(Value::Null),
                "pending": inner.pending.clone().unwrap_or(Value::Null),
                "optedOut": inner.opted_out,
                "migrationPrompted": inner.migration_prompted,
                "localLinkDisabled": inner.local_link_disabled,
                "localPublished": inner.local_published,
                "localDisconnected": inner.local_disconnected,
                "pendingBindings": inner.pending_bindings,
                "boundHosts": inner.bound_hosts,
            }));
            let plain = js::stringify(&json!({
                "version": VERSION,
                "optedOut": inner.opted_out,
                "migrationPrompted": inner.migration_prompted,
                "localLinkDisabled": inner.local_link_disabled,
                "localDisconnected": inner.local_disconnected,
            }));
            (state, plain, inner.session.is_some() || inner.pending.is_some())
        };
        if let Some(parent) = file.parent().filter(|parent| !parent.as_os_str().is_empty()) {
            private_dir(parent)?;
        }
        let kept = match &self.protect {
            Some(protect) => match protect.wrap(&state) {
                Ok(wrapped) => json!({"protected": wrapped}),
                Err(error) if secret => return Err(error),
                // Signed out there is nothing to protect, and the sign-out also holds with a locked keychain.
                Err(_) => json!({"plain": plain}),
            },
            None => json!({"plain": plain}),
        };
        write_private(file, &(js::stringify(&kept) + "\n"))
    }

    fn changed(&self) {
        (self.changed)();
    }

    pub(crate) fn log(&self, line: &str) {
        (self.log)(line);
    }

    /// Whether this computer is in use already, so a sign-in makes it a host.
    pub fn workspace_in_use(&self) -> bool {
        (self.workspace)()
    }

    fn generation(&self) -> u64 {
        self.state.lock().generation
    }

    /// Whether the sign-in the work started under has ended or been replaced.
    fn ended(&self, epoch: u64, token: &str) -> bool {
        let inner = self.state.lock();
        inner.generation != epoch || token_of(&inner) != Some(token)
    }

    // ── what is known ───────────────────────────────────────────────────────────────────────────

    /// The session token, when signed in.
    pub fn token(&self) -> Option<String> {
        token_of(&self.state.lock()).map(str::to_owned)
    }

    /// The signed-in profile's id, as the session has it.
    pub fn profile_id(&self) -> Option<String> {
        self.state.lock().session.as_ref().and_then(|session| session.text("profileId")).map(str::to_owned)
    }

    /// The signed-in person's public identity, without the token.
    pub fn profile(&self) -> Option<Value> {
        self.state.lock().session.as_ref().and_then(public_profile)
    }

    /// Whether the person disconnected this computer from their profile.
    pub fn local_disconnected(&self) -> bool {
        self.state.lock().local_disconnected
    }

    /// The hosted page of the sign-in that waits, when there is one.
    pub fn pending_url(&self) -> Option<String> {
        self.state.lock().pending.as_ref().map(start_url)
    }

    /// What the window and the command line are shown. `existing` is whether this computer is in use already.
    pub fn status(&self, existing: bool) -> Value {
        let inner = self.state.lock();
        let signed_in = token_of(&inner).is_some();
        let pending = inner.pending.as_ref().map(|pending| {
            let label = text(pending.at("label"), 120);
            json!({
                "id": text(pending.at("id"), 200),
                "code": safe_code(pending.at("code")),
                "url": start_url(pending),
                "label": if label.is_empty() { "This device".to_owned() } else { label },
            })
        });
        let directory = inner.directory.as_ref();
        json!({
            "signedIn": signed_in,
            "profile": inner.session.as_ref().and_then(public_profile),
            "pending": pending,
            "optedOut": inner.opted_out,
            "migration": {"needed": existing && !signed_in && !inner.opted_out && !inner.migration_prompted, "prompted": inner.migration_prompted},
            "hosts": directory.map(|directory| directory.hosts.iter().map(HostView::to_value).collect::<Vec<_>>()).unwrap_or_default(),
            "devices": directory.map(|directory| directory.devices.clone()).unwrap_or_default(),
            "pendingDevices": directory.map(|directory| directory.pending.clone()).unwrap_or_default(),
            "localDisconnected": inner.local_disconnected,
        })
    }

    /// The computers the profile lists, as the last answer of the service had them.
    pub fn hosts(&self) -> Vec<HostView> {
        self.state.lock().directory.as_ref().map(|directory| directory.hosts.clone()).unwrap_or_default()
    }

    // ── signing in ──────────────────────────────────────────────────────────────────────────────

    /// Starts a sign-in in the browser. Answers `{ id, url, code, label }`.
    pub async fn start(&self, label: Option<&str>) -> Result<Value> {
        let label_text = text(&label.map_or(Value::Null, Value::from), 120);
        let label = if label_text.is_empty() { "This device".to_owned() } else { label_text };
        let epoch = {
            let mut inner = self.state.lock();
            inner.generation += 1;
            inner.generation
        };
        let attempt = self.api.start(&label).await.map_err(api_error)?;
        if epoch != self.generation() {
            refuse!("Profile setup was cancelled.");
        }
        if text(&Value::from(attempt.id.as_str()), 200).is_empty() || text(&Value::from(attempt.verifier.as_str()), 4000).is_empty() {
            refuse!("The profile service did not start a sign-in.");
        }
        let pending = json!({
            "id": text(&Value::from(attempt.id.as_str()), 200),
            "verifier": attempt.verifier,
            "code": safe_code(&Value::from(attempt.code.as_str())),
            "label": label,
        });
        let answer = json!({"id": pending.at("id"), "url": start_url(&pending), "code": pending.at("code"), "label": pending.at("label")});
        {
            let mut inner = self.state.lock();
            inner.pending = Some(pending);
            inner.pending_serial += 1;
        }
        self.save()?;
        self.changed();
        Ok(answer)
    }

    /// Asks whether the browser sign-in was approved. When it was: signs in, binds this computer and the paired
    /// ones, makes this computer a host if it is in use, and reads the directory. Nothing while it waits.
    pub async fn finish(self: &Arc<Self>) -> Result<Option<Value>> {
        let (epoch, pending, serial) = {
            let inner = self.state.lock();
            let Some(pending) = inner.pending.clone() else { return Ok(None) };
            (inner.generation, pending, inner.pending_serial)
        };
        let attempt = ProfileAttempt {
            id: pending.text("id").unwrap_or_default().to_owned(),
            verifier: pending.text("verifier").unwrap_or_default().to_owned(),
            url: String::new(),
            code: String::new(),
        };
        let session = match self.api.finish(&attempt).await {
            Ok(session) => session,
            Err(error) => {
                let error = api_error(error);
                if self.attempt_over(epoch, serial) {
                    return Ok(None);
                }
                if unauthorized(&error) {
                    self.invalidate()?;
                }
                return Err(error);
            }
        };
        if self.attempt_over(epoch, serial) {
            return Ok(None);
        }
        let Some(session) = session else { return Ok(None) };
        if text(session.at("token"), 64).is_empty() || text(session.at("profileId"), 1).is_empty() {
            refuse!("The profile service returned an incomplete session.");
        }
        {
            let mut inner = self.state.lock();
            inner.session = Some(session);
            inner.pending = None;
            inner.pending_serial += 1;
            inner.opted_out = false;
            inner.migration_prompted = true;
            inner.directory = None;
        }
        self.save()?;
        self.changed();
        // Binding is best effort. A sleeping or offline computer is kept as a retry, while the sign-in
        // itself succeeds and can be used on this computer at once.
        self.bind_all().await?;
        if let Err(error) = self.ensure_local_host(None).await {
            self.log(&format!("Profile local host: {error}"));
        }
        if let Err(error) = self.refresh(true).await {
            self.log(&format!("Profile directory: {error}"));
        }
        Ok(self.profile())
    }

    fn attempt_over(&self, epoch: u64, serial: u64) -> bool {
        let inner = self.state.lock();
        inner.generation != epoch || inner.pending_serial != serial
    }

    /// Forgets the sign-in and everything that came with it: the pairings the directory made, the retries, the directory.
    fn invalidate(&self) -> Result<()> {
        let dropping = {
            let mut inner = self.state.lock();
            // A sign-in that doesn't open on this start is kept, and so are the pairings that came with it.
            let kept = inner.locked;
            inner.generation += 1;
            inner.connecting.clear();
            inner.session = None;
            inner.directory = None;
            inner.pending = None;
            inner.pending_serial += 1;
            inner.pending_bindings.clear();
            inner.bound_hosts.clear();
            inner.waits.clear();
            inner.local_published = false;
            self.remote.clone().filter(|_| !kept)
        };
        if let Some(remote) = dropping {
            remote.drop_profile_bound();
        }
        self.save()?;
        self.changed();
        Ok(())
    }

    /// Reads the directory from the profile service. Nothing when signed out or when the sign-in changed meanwhile.
    pub async fn home(&self) -> Result<Option<Value>> {
        let Some(token) = self.token() else { return Ok(None) };
        let epoch = self.generation();
        match self.api.home(&token).await {
            Ok(answer) => {
                if self.ended(epoch, &token) {
                    return Ok(None);
                }
                let renamed = {
                    let mut inner = self.state.lock();
                    let profile = public_profile(answer.at("profile")).or_else(|| inner.session.as_ref().and_then(public_profile));
                    // The pending device's approval code is entered on that device and never copied into what the
                    // window shows, the command line answers or a log. The approver types it in privately.
                    let label = |device: &Value| Some(text(device.at("label"), 120)).filter(|label| !label.is_empty()).unwrap_or_else(|| "Device".to_owned());
                    let row = |device: &Value| Some(text(device.at("id"), 160)).filter(|id| !id.is_empty());
                    inner.directory = Some(Directory {
                        hosts: answer.list("hosts").iter().filter_map(host_view).collect(),
                        devices: answer
                            .list("devices")
                            .iter()
                            .filter_map(|device| Some(json!({"id": row(device)?, "label": label(device), "current": device.yes("current")})))
                            .collect(),
                        pending: answer.list("pending").iter().filter_map(|device| Some(json!({"id": row(device)?, "label": label(device)}))).collect(),
                    });
                    match (inner.session.as_mut(), profile) {
                        (Some(session), Some(profile)) => {
                            let fields = session.fields();
                            fields.drop_field("email");
                            fields.drop_field("avatar");
                            fields.put("name", profile.at("name").clone());
                            for key in ["email", "avatar"] {
                                if let Some(value) = profile.filled(key) {
                                    fields.put(key, value);
                                }
                            }
                            true
                        }
                        _ => false,
                    }
                };
                if renamed {
                    self.save()?;
                }
                self.changed();
                Ok(Some(self.status(false)))
            }
            Err(error) => {
                if self.ended(epoch, &token) {
                    return Ok(None);
                }
                let error = api_error(error);
                if unauthorized(&error) {
                    self.invalidate()?;
                }
                Err(error)
            }
        }
    }

    /// Reads the directory, binds what is still to bind, and makes this computer a host when it should be.
    pub async fn refresh(self: &Arc<Self>, retry: bool) -> Result<Value> {
        let answer = self.home().await?;
        if retry && self.token().is_some() {
            self.bind_all().await?;
        }
        if self.token().is_some()
            && let Err(error) = self.ensure_local_host(None).await
        {
            self.log(&format!("Profile local host: {error}"));
        }
        Ok(answer.unwrap_or_else(|| self.status(false)))
    }

    /// Signs out and keeps the person's choice not to use a profile.
    pub async fn opt_out(&self) -> Result<Value> {
        self.clear_account(true).await?;
        Ok(self.status(false))
    }

    pub async fn sign_out(&self) -> Result<Value> {
        self.clear_account(false).await?;
        Ok(self.status(false))
    }

    /// Account loss is a credential boundary too. The pairings the profile made go before any network call, then this
    /// device is revoked while the old token is still at hand. The hosted directory stays for the account and its other
    /// devices. An offline service is logged; no old token or pairing is kept for a later retry.
    async fn clear_account(&self, opted_out: bool) -> Result<()> {
        let (token, device_id) = {
            let mut inner = self.state.lock();
            let token = token_of(&inner).map(str::to_owned);
            let device = inner.session.as_ref().map(|session| session.at("deviceId").clone());
            inner.opted_out = opted_out;
            inner.migration_prompted = true;
            // Signing out also ends a sign-in that doesn't open on this start. Going on without a profile keeps it: the
            // person was asked because it didn't open, not because it is gone. A trial has no say in it.
            if !opted_out && self.protect.is_some() {
                inner.locked = false;
            }
            (token, device)
        };
        // The host's own binding belongs to the profile: other trusted installations still use it.
        self.invalidate()?;
        if let (Some(token), Some(device)) = (token, device_id.filter(bk_base::json::truthy))
            && let Err(error) = self.api.revoke(&token, &js::string(&device)).await
        {
            self.log(&format!("Could not revoke this installation on the profile service: {}", error.message));
        }
        Ok(())
    }

    /// Deletes the profile at the service. The person types its email to say they mean it.
    pub async fn delete_account(&self, email: &Value) -> Result<Value> {
        let (token, expected, profile_id) = {
            let inner = self.state.lock();
            let expected = text(inner.session.as_ref().map_or(&Value::Null, |session| session.at("email")), EMAIL_LIMIT).to_lowercase();
            (token_of(&inner).map(str::to_owned), expected, inner.session.as_ref().map(|session| session.at("profileId").clone()))
        };
        let typed = text(email, EMAIL_LIMIT).to_lowercase();
        let Some(token) = token else { refuse!("{SIGN_IN_FIRST}") };
        if expected.is_empty() || typed != expected {
            refuse!("Type the signed-in profile email to delete this profile.");
        }
        let epoch = self.generation();
        self.api.delete_account(&token, &typed).await.map_err(api_error)?;
        if self.ended(epoch, &token) {
            return Ok(self.status(false));
        }
        if let (Some(link), Some(profile_id)) = (&self.local, profile_id.filter(truthy)) {
            let disconnected = self.state.lock().local_disconnected;
            if !disconnected {
                match link.unbind_owner_profile(&profile_id).await {
                    Ok(_) => {
                        let mut inner = self.state.lock();
                        inner.local_disconnected = true;
                        inner.local_published = false;
                    }
                    Err(error) => self.log(&format!("Profile host unbind after deletion failed: {error}")),
                }
            }
        }
        if self.ended(epoch, &token) {
            return Ok(self.status(false));
        }
        {
            let mut inner = self.state.lock();
            inner.opted_out = true;
            inner.migration_prompted = true;
        }
        self.invalidate()?;
        Ok(self.status(false))
    }

    /// Changes the name and avatar of the profile, for this installation and for future pairings.
    pub async fn update(&self, name: &Value, avatar: &Value) -> Result<Value> {
        let token = self.token();
        let epoch = self.generation();
        let Some(token) = token else { refuse!("{SIGN_IN_FIRST}") };
        let next_name = text(name, PROFILE_NAME_LIMIT);
        if next_name.is_empty() {
            refuse!("Give your profile a name.");
        }
        let next_avatar = avatar_text(avatar);
        if !PROFILE_AVATARS.contains(&next_avatar.as_str()) {
            refuse!("Choose one of the available profile avatars.");
        }
        match self.api.update(&token, &next_name, Some(next_avatar.as_str()).filter(|avatar| !avatar.is_empty())).await {
            Ok(_) => {
                if self.ended(epoch, &token) {
                    return Ok(self.status(false));
                }
                {
                    let mut inner = self.state.lock();
                    if let Some(session) = inner.session.as_mut() {
                        let fields = session.fields();
                        fields.put("name", next_name);
                        if next_avatar.is_empty() {
                            fields.drop_field("avatar");
                        } else {
                            fields.put("avatar", next_avatar);
                        }
                    }
                }
                self.save()?;
                self.changed();
                Ok(self.status(false))
            }
            Err(error) => {
                let error = api_error(error);
                if !self.ended(epoch, &token) && unauthorized(&error) {
                    self.invalidate()?;
                }
                Err(error)
            }
        }
    }

    /// Records the person's own choice for the local Link; setting up a profile never overrides it.
    pub fn note_local_link_setting(&self, enabled: bool) -> Result<Value> {
        {
            let mut inner = self.state.lock();
            inner.local_link_disabled = !enabled;
            if enabled {
                inner.local_disconnected = false;
            }
        }
        self.save()?;
        self.changed();
        Ok(self.status(false))
    }

    pub fn mark_migration_prompted(&self) -> Result<Value> {
        self.state.lock().migration_prompted = true;
        self.save()?;
        self.changed();
        Ok(self.status(false))
    }

    /// Approves a device that asked to join the profile, with the code it shows.
    pub async fn approve(self: &Arc<Self>, id: &Value, code: &Value) -> Result<Value> {
        self.manage(|token| async move { self.api.approve(&token, &text(id, 160), &safe_code(code)).await }).await
    }

    /// Takes a device out of the profile.
    pub async fn revoke(self: &Arc<Self>, id: &Value) -> Result<Value> {
        self.manage(|token| async move { self.api.revoke(&token, &text(id, 160)).await }).await
    }

    /// One change of the directory: it is done, and the directory is read again.
    async fn manage<F, Fut>(self: &Arc<Self>, change: F) -> Result<Value>
    where
        F: FnOnce(String) -> Fut,
        Fut: Future<Output = std::result::Result<Value, ProfileError>>,
    {
        let token = self.token();
        let epoch = self.generation();
        let Some(token) = token else { refuse!("{SIGN_IN_FIRST}") };
        match change(token.clone()).await {
            Ok(_) => {
                if self.ended(epoch, &token) {
                    return Ok(self.status(false));
                }
                self.refresh(false).await
            }
            Err(error) => {
                let error = api_error(error);
                if !self.ended(epoch, &token) && unauthorized(&error) {
                    self.invalidate()?;
                }
                Err(error)
            }
        }
    }

    // ── this computer as a host ─────────────────────────────────────────────────────────────────

    /// This computer as the directory lists it. Nothing until the person switched phone access on and the listener is up:
    /// signing in alone does not publish an installation.
    fn local_descriptor(&self) -> Option<HostView> {
        let link = self.local.as_ref()?;
        let status = link.status();
        if !status.yes("enabled") || !status.yes("listening") {
            return None;
        }
        let key = match status.at("serverKey") {
            Value::Null => Value::from(link.server_key()),
            key => key.clone(),
        };
        // The Link's own list of routes, with the relay's room when the person turned the relay on. It is not rebuilt from
        // private listener state, which would miss a relay that changed and make a stale entry look current.
        let hosts: Vec<String> = link.hosts().into_iter().take(16).collect();
        host_view(&json!({"serverId": status.at("serverId"), "serverKey": key, "name": status.at("name"), "hosts": hosts}))
    }

    /// Makes this computer a host of the profile: phone access on, and bound. Only for a computer that is in use, only
    /// once, and never against the person's own choice. `existing` is whether it is in use (by default: asks the host).
    pub async fn ensure_local_host(self: &Arc<Self>, existing: Option<bool>) -> Result<Option<HostView>> {
        let existing = existing.unwrap_or_else(|| self.workspace_in_use());
        let (token, epoch, skip) = {
            let inner = self.state.lock();
            (token_of(&inner).map(str::to_owned), inner.generation, inner.local_link_disabled || inner.local_published)
        };
        let Some(link) = &self.local else { return Ok(None) };
        let Some(token) = token.filter(|_| existing && !skip) else { return Ok(None) };
        let status = link.status();
        if status.truthy("locked") || !status.truthy("serverId") {
            return Ok(None);
        }
        if !status.yes("enabled") || !status.yes("listening") {
            link.set_enabled(true).await?;
            if self.ended(epoch, &token) {
                return Ok(None);
            }
        }
        // The status event that turning it on raised may be binding already: the same queued work is reused, so
        // setup never asks for two proofs for one local host.
        self.bind_all().await?;
        Ok(self
            .local_descriptor()
            .and_then(|descriptor| self.state.lock().directory.as_ref()?.hosts.iter().find(|host| host.server_id == descriptor.server_id).cloned()))
    }

    /// Takes this computer out of the profile: unbinds it here and removes it from the directory.
    pub async fn disconnect_local(&self) -> Result<Option<Value>> {
        let token = self.token();
        let link = self.local.clone();
        let (Some(token), Some(link)) = (token, link) else { refuse!("{NOT_CONNECTED}") };
        let (profile_id, status) = (self.profile_id_text(), link.status());
        let server_id = text(status.at("serverId"), 160);
        if profile_id.is_empty() || server_id.is_empty() {
            refuse!("This computer has no profile connection.");
        }
        let epoch = self.generation();
        let (first, binding) = {
            let mut inner = self.state.lock();
            let first = !inner.local_disconnected;
            if first {
                inner.local_disconnected = true;
            }
            (first, inner.local_bind.clone())
        };
        if first {
            if let Some(binding) = binding {
                let _ = binding.await;
            }
            if let Err(error) = link.unbind_owner_profile(&Value::from(profile_id.as_str())).await {
                self.state.lock().local_disconnected = false;
                return Err(error);
            }
            self.state.lock().local_published = false;
            self.save()?;
        }
        if self.ended(epoch, &token) {
            return Ok(None);
        }
        self.api.remove_host(&token, &server_id).await.map_err(api_error)?;
        if self.ended(epoch, &token) {
            return Ok(None);
        }
        {
            let mut inner = self.state.lock();
            inner.bound_hosts.shift_remove(&server_id);
            inner.pending_bindings.retain(|id| *id != server_id);
            inner.waits.remove(&server_id);
            if let Some(directory) = inner.directory.as_mut() {
                directory.hosts.retain(|host| host.server_id != server_id);
            }
        }
        self.save()?;
        self.changed();
        Ok(Some(self.status(false)))
    }

    fn profile_id_text(&self) -> String {
        text(self.state.lock().session.as_ref().map_or(&Value::Null, |session| session.at("profileId")), 160)
    }

    /// Puts this computer back in the profile after it was disconnected.
    pub async fn reconnect_local(self: &Arc<Self>) -> Result<Option<HostView>> {
        if self.token().is_none() {
            refuse!("{NOT_CONNECTED}");
        }
        self.state.lock().local_disconnected = false;
        self.save()?;
        self.changed();
        self.ensure_local_host(None).await
    }

    fn remember_host(&self, descriptor: &HostView) {
        let mut inner = self.state.lock();
        if let Some(directory) = inner.directory.as_mut() {
            directory.hosts.retain(|host| host.server_id != descriptor.server_id);
            directory.hosts.push(descriptor.clone());
        }
    }

    // ── binding ─────────────────────────────────────────────────────────────────────────────────

    async fn bind_local(self: &Arc<Self>, epoch: u64) -> Result<Option<HostView>> {
        let work = {
            let mut inner = self.state.lock();
            if inner.local_disconnected {
                return Ok(None);
            }
            match &inner.local_bind {
                Some(work) => work.clone(),
                None => {
                    let me = self.clone();
                    let work = spawn_shared(
                        async move {
                            let bound = me.publish_local(epoch).await;
                            me.state.lock().local_bind = None;
                            bound
                        },
                        lost(),
                    );
                    inner.local_bind = Some(work.clone());
                    work
                }
            }
        };
        work.await
    }

    async fn publish_local(&self, epoch: u64) -> Result<Option<HostView>> {
        let (Some(token), Some(link)) = (self.token(), self.local.clone()) else { return Ok(None) };
        let Some(before) = self.local_descriptor() else { refuse!("This computer has no profile identity yet.") };
        let ticket = self.api.proof(&token, "bind", &before.server_id, &before.server_key, None).await.map_err(api_error)?;
        if self.state.lock().local_disconnected || self.ended(epoch, &token) {
            return Ok(None);
        }
        let Some(descriptor) = host_view(&link.bind_owner_profile(&ticket).await?) else { refuse!("This computer returned no profile identity.") };
        if self.state.lock().local_disconnected || self.ended(epoch, &token) {
            return Ok(None);
        }
        self.api.put_host(&token, &descriptor.to_profile_host()).await.map_err(api_error)?;
        if self.state.lock().local_disconnected || self.ended(epoch, &token) {
            return Ok(None);
        }
        self.remember_host(&descriptor);
        self.state.lock().local_published = true;
        self.changed();
        Ok(Some(descriptor))
    }

    /// Binds one paired computer to the profile, even when it isn't the one in use.
    pub async fn bind_remote(&self, id: &str, epoch: Option<u64>) -> Result<Option<HostView>> {
        let epoch = epoch.unwrap_or_else(|| self.generation());
        let (Some(token), Some(remote)) = (self.token(), self.remote.clone()) else { return Ok(None) };
        let before = remote.profile_descriptor(id)?;
        let ticket = self.api.proof(&token, "bind", &before.server_id, &before.server_key, None).await.map_err(api_error)?;
        if self.ended(epoch, &token) {
            return Ok(None);
        }
        let Some(descriptor) = host_view(&remote.bind_profile(id, &ticket).await?) else { refuse!("That computer returned no profile identity.") };
        if self.ended(epoch, &token) {
            return Ok(None);
        }
        self.api.put_host(&token, &descriptor.to_profile_host()).await.map_err(api_error)?;
        if self.ended(epoch, &token) {
            return Ok(None);
        }
        self.remember_host(&descriptor);
        self.changed();
        Ok(Some(descriptor))
    }

    /// Binds this computer and every paired one that isn't bound as it is now, or whose binding failed before. One run at
    /// a time: a call that comes while one runs asks for another right after it, and waits for the one that runs.
    pub fn bind_all(self: &Arc<Self>) -> BoxFuture<'static, Result<Vec<String>>> {
        self.bind_because(Cause::Asked)
    }

    /// [`Self::bind_all`] because something changed: a computer whose binding failed is left alone for a while.
    pub fn bind_after_event(self: &Arc<Self>) -> BoxFuture<'static, Result<Vec<String>>> {
        self.bind_because(Cause::Event)
    }

    fn bind_because(self: &Arc<Self>, cause: Cause) -> BoxFuture<'static, Result<Vec<String>>> {
        self.clone().bind_now(cause).boxed()
    }

    async fn bind_now(self: Arc<Self>, cause: Cause) -> Result<Vec<String>> {
        let work = {
            let mut inner = self.state.lock();
            if inner.binding {
                inner.bind_again = inner.bind_again.max(Some(cause));
                match &inner.binding_promise {
                    Some(work) => work.clone(),
                    None => return Ok(Vec::new()),
                }
            } else {
                inner.binding = true;
                inner.bind_again = None;
                let me = self.clone();
                let work = spawn_shared(
                    async move {
                        let done = me.bind_pass(cause).await;
                        let again = {
                            let mut inner = me.state.lock();
                            inner.binding = false;
                            inner.binding_promise = None;
                            std::mem::take(&mut inner.bind_again)
                        };
                        if let Some(cause) = again.filter(|_| me.token().is_some()) {
                            let retry = me.clone();
                            tokio::spawn(async move {
                                if let Err(error) = retry.bind_because(cause).await {
                                    retry.log(&format!("Profile bind retry: {error}"));
                                }
                            });
                        }
                        done
                    },
                    lost(),
                );
                inner.binding_promise = Some(work.clone());
                work
            }
        };
        work.await
    }

    async fn bind_pass(self: &Arc<Self>, cause: Cause) -> Result<Vec<String>> {
        let (Some(token), epoch) = (self.token(), self.generation()) else { return Ok(Vec::new()) };
        let local = self.local_descriptor();
        let mut ids: Vec<String> = Vec::new();
        {
            let inner = self.state.lock();
            let mut add = |id: &str| {
                if !ids.iter().any(|known| known == id) {
                    ids.push(id.to_owned());
                }
            };
            for id in inner.pending_bindings.iter().filter(|id| !(inner.local_disconnected && local.as_ref().is_some_and(|local| local.server_id == **id))) {
                add(id);
            }
            if let Some(local) = local.as_ref().filter(|_| !inner.local_disconnected) {
                add(&local.server_id);
            }
        }
        for id in self.remote.as_ref().map(|remote| remote.list()).unwrap_or_default() {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        let (mut done, mut dirty) = (Vec::new(), false);
        for id in ids {
            if self.ended(epoch, &token) {
                break;
            }
            let attempt: Result<()> = async {
                let is_local = local.as_ref().is_some_and(|local| local.server_id == id);
                let before = match (&local, &self.remote) {
                    (Some(local), _) if is_local => local.clone(),
                    (_, Some(remote)) => remote.profile_descriptor(&id)?,
                    _ => return Ok(()),
                };
                let known = before.fingerprint();
                {
                    let inner = self.state.lock();
                    if inner.bound_hosts.text(&id) == Some(known.as_str()) && !inner.pending_bindings.contains(&id) {
                        return Ok(());
                    }
                    if cause == Cause::Event && inner.waits.get(&id).is_some_and(|wait| Instant::now() < wait.until) {
                        return Ok(());
                    }
                }
                let descriptor = if is_local { self.bind_local(epoch).await? } else { self.bind_remote(&id, Some(epoch)).await? };
                if let Some(descriptor) = descriptor {
                    let mut inner = self.state.lock();
                    inner.bound_hosts.put(&id, known);
                    inner.waits.remove(&id);
                    done.push(descriptor.server_id.clone());
                    inner.pending_bindings.retain(|value| *value != id);
                    dirty = true;
                }
                Ok(())
            }
            .await;
            if let Err(error) = attempt {
                if self.ended(epoch, &token) {
                    break;
                }
                {
                    let mut inner = self.state.lock();
                    let length = inner.waits.get(&id).map_or(FIRST_WAIT, |wait| (wait.length * 2).min(LONGEST_WAIT));
                    inner.waits.insert(id.clone(), Wait { until: Instant::now() + length, length });
                    if !inner.pending_bindings.contains(&id) {
                        inner.pending_bindings.push(id.clone());
                        dirty = true;
                    }
                }
                self.log(&format!("Profile bind for {id}: {error}"));
            }
        }
        if dirty {
            self.save()?;
            self.changed();
        }
        Ok(done)
    }

    // ── using another computer of the profile ───────────────────────────────────────────────────

    /// Connects to a computer the directory lists: enrolls this device with it through the profile's own sealed
    /// exchange, and keeps the pairing. A second call for the same computer in the same sign-in shares the first.
    pub async fn connect(self: &Arc<Self>, server_id: &str) -> Result<Value> {
        let id = server_id.to_owned();
        let work = {
            let mut inner = self.state.lock();
            let epoch = inner.generation;
            let Some(token) = token_of(&inner).map(str::to_owned) else { refuse!("Sign in to use profile computers.") };
            if let Some(existing) = inner.connecting.get(&id).filter(|entry| entry.epoch == epoch && entry.token == token) {
                existing.promise.clone()
            } else {
                let Some(host) = inner.directory.as_ref().and_then(|directory| directory.hosts.iter().find(|host| host.server_id == id)).cloned() else {
                    refuse!("That profile computer is no longer listed. Refresh the profile.")
                };
                let Some(remote) = self.remote.clone() else { refuse!("Connecting to another computer is not available on this host.") };
                inner.connect_serial += 1;
                let serial = inner.connect_serial;
                let me = self.clone();
                let (name, entry_token, key) = (host.name.clone(), token.clone(), id.clone());
                let promise = spawn_shared(
                    async move {
                        let connected = me.connect_to(remote, host, name, entry_token, epoch).await;
                        let mut inner = me.state.lock();
                        if inner.connecting.get(&key).is_some_and(|entry| entry.serial == serial) {
                            inner.connecting.remove(&key);
                        }
                        connected
                    },
                    lost(),
                );
                inner.connecting.insert(id.clone(), Connecting { serial, epoch, token, promise: promise.clone() });
                promise
            }
        };
        work.await
    }

    async fn connect_to(self: &Arc<Self>, remote: Arc<dyn Remote>, host: HostView, name: String, token: String, epoch: u64) -> Result<Value> {
        const ENDED: &str = "The profile session ended while connecting.";
        let issuing = self.clone();
        let (asked_token, asked_host) = (token.clone(), host.clone());
        let issue = move |public_key: String| -> bk_linkclient::wire::BoxFut<'static, std::result::Result<String, String>> {
            let (me, token, host) = (issuing.clone(), asked_token.clone(), asked_host.clone());
            Box::pin(async move {
                if me.ended(epoch, &token) {
                    return Err(ENDED.to_owned());
                }
                me.api.proof(&token, "connect", &host.server_id, &host.server_key, Some(&public_key)).await.map_err(|error| error.message)
            })
        };
        let pairing = remote.connect(&host.to_profile_host(), &self.device, &issue).await.map_err(|error| Error::new(error.message))?;
        if self.ended(epoch, &token) {
            refuse!("{ENDED}");
        }
        let result = remote.adopt_pairing(pairing, &name, host.member)?;
        self.changed();
        Ok(result)
    }
}

fn token_of(inner: &Inner) -> Option<&str> {
    inner.session.as_ref().and_then(|session| session.text("token")).filter(|token| !token.is_empty())
}

/// A folder that only the person may open.
fn private_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(dir)?;
    Ok(())
}

/// Writes the file through a temporary one beside it, which only the person may read.
fn write_private(file: &Path, content: &str) -> Result<()> {
    use std::io::Write;
    let mut name = file.as_os_str().to_owned();
    name.push(format!(".tmp-{}-{}", std::process::id(), bk_base::random_bytes::<6>().iter().map(|byte| format!("{byte:02x}")).collect::<String>()));
    let temporary = PathBuf::from(name);
    let written = (|| -> std::io::Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut handle = options.open(&temporary)?;
        handle.write_all(content.as_bytes())?;
        std::fs::rename(&temporary, file)
    })();
    let _ = std::fs::remove_file(&temporary);
    Ok(written?)
}
