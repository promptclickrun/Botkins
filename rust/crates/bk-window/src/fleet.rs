//! The other computers of the person, for a window and for a host that has none. It follows the
//! construction of `RemoteHosts` in `desktop/desktop/main.mjs`, and what `remotehosts.mjs` is given.
//!
//! [`open`] makes them from the real crates: the wrapped keys of the pairings, the voice rules, the
//! turns of a live call, the dialogs of this computer. [`RemoteProfile`] lets the profile bind a
//! paired computer to the person's account. [`Hosts`] is what the router of the window's calls asks.

use std::{path::PathBuf, sync::Arc};

use async_trait::async_trait;
use bk_base::{Error, Json, Result, Value};
use bk_core::Host;
use bk_credentials::keystore::KeyStore;
use bk_fleet::{
    Device, HostsOptions, PairInput, Pooled, Protect, RemoteHosts, VoiceRules,
    host_call::Answer,
    remote_dialogs::{Dialogs, Printer},
    remote_live::{LiveBound, Turns},
};
use bk_linkclient::{http::HttpFetch, keys::Pairing, socket::RelaySettings, wire::Fetch};
use bk_profile::{Remote, text::HostView};

use crate::seams::Fleet;

/// Keeps a pairing's secret key wrapped by the system's key store.
struct Wrapped(Arc<dyn KeyStore>);

impl Protect for Wrapped {
    fn wrap(&self, text: &str) -> String {
        // A key that can't be wrapped is never written as it is: what is read back is nothing, and
        // the computer is paired again.
        self.0.wrap(text).unwrap_or_else(|error| {
            tracing::warn!("a pairing could not be wrapped: {error}");
            String::new()
        })
    }

    fn unwrap(&self, wrapped: &str) -> Option<String> {
        self.0.unwrap(wrapped).map(|secret| secret.expose().to_owned())
    }
}

/// How a bot's voice and the shared one are read, by the rules of `bk-voice`.
struct Rules;

impl VoiceRules for Rules {
    fn clean_bot_voice(&self, voice: &Value) -> Option<Value> {
        bk_voice::rules::clean_bot_voice(voice)
    }

    fn tts_provider(&self, shared: &Value, own: Option<&Value>) -> Value {
        bk_voice::rules::effective_tts(shared, own).provider
    }
}

/// Says that something about the other computers changed. Whoever shows them waits on it.
pub struct Signal(tokio::sync::watch::Sender<u64>);

impl Default for Signal {
    fn default() -> Self {
        Self(tokio::sync::watch::channel(0).0)
    }
}

impl Signal {
    /// Tells that something changed.
    pub fn fire(&self) {
        self.0.send_modify(|count| *count = count.wrapping_add(1));
    }

    /// Waits for the next change.
    pub fn watch(&self) -> tokio::sync::watch::Receiver<u64> {
        self.0.subscribe()
    }
}

/// What the other computers are made from.
pub struct FleetSetup {
    /// Where the pairings are kept (`remote-hosts.json` in the data folder).
    pub file: PathBuf,
    /// Wraps the keys of the pairings. Without it they are kept in the file as they are, as a trial
    /// run does.
    pub keys: Option<Arc<dyn KeyStore>>,
    /// Whether the keys that came through the person's profile may be kept in the file.
    pub persist_profile_keys: bool,
    /// How this computer is listed on the others.
    pub device: Device,
    /// Told when what a window shows of the computers changed. The window's [`crate::Windows`] waits on the same one.
    pub signal: Arc<Signal>,
    /// Told when another computer has news.
    pub on_event: Arc<dyn Fn(Value) + Send + Sync>,
    /// Whether this computer's own dictation works.
    pub local_stt: Arc<dyn Fn() -> bool + Send + Sync>,
}

/// The other computers, as this computer reaches them. It needs a tokio runtime.
pub fn open(setup: FleetSetup) -> Result<Arc<RemoteHosts>> {
    // Not the transport of the messages between bots (`bk_profile::peer_http`): that one stops at 1 MB and can't stream, and a
    // computer that is used says more than that when it is first asked.
    let fetch: Arc<dyn Fetch> = Arc::new(HttpFetch::new().map_err(|error| Error::system(error.to_string()))?);
    let FleetSetup { file, keys, persist_profile_keys, device, signal, on_event, local_stt } = setup;
    let mut options = HostsOptions::new(fetch, Arc::new(Rules));
    options.file = Some(file);
    options.protect = keys.map(|keys| Arc::new(Wrapped(keys)) as Arc<dyn Protect>);
    options.persist_profile_keys = persist_profile_keys;
    options.relay = Some(RelaySettings::default());
    options.device = device;
    options.changed = Arc::new(move || signal.fire());
    options.on_event = on_event;
    options.log = Arc::new(|line| tracing::info!("{line}"));
    options.local_stt = local_stt;
    Ok(Arc::new(RemoteHosts::new(options)))
}

/// The paired computers for the profile, which binds them to the person's account.
pub struct RemoteProfile(pub Arc<RemoteHosts>);

#[async_trait]
impl Remote for RemoteProfile {
    fn list(&self) -> Vec<String> {
        self.0.list().iter().filter_map(|host| host.text("id").map(str::to_owned)).collect()
    }

    fn profile_descriptor(&self, id: &str) -> Result<HostView> {
        let held = self.0.profile_descriptor(id)?;
        Ok(HostView {
            server_id: held.text("serverId").unwrap_or_default().to_owned(),
            server_key: held.text("serverKey").unwrap_or_default().to_owned(),
            name: held.text("name").unwrap_or_default().to_owned(),
            hosts: held.list("hosts").iter().filter_map(|host| host.as_str().map(str::to_owned)).collect(),
            member: held.yes("member"),
        })
    }

    async fn bind_profile(&self, id: &str, ticket: &str) -> Result<Value> {
        self.0.bind_profile(id, Value::String(ticket.to_owned())).await
    }

    fn drop_profile_bound(&self) -> usize {
        self.0.drop_profile_bound()
    }

    fn transport(&self) -> Arc<dyn Fetch> {
        self.0.transport()
    }

    fn adopt_pairing(&self, pairing: Pairing, name: &str, member: bool) -> Result<Value> {
        self.0.adopt_pairing(pairing, &bk_fleet::Adopt { name: Some(name.to_owned()), member, team: None })
    }
}

/// The router's view of [`RemoteHosts`].
pub struct Hosts(pub Arc<RemoteHosts>);

#[async_trait]
impl Fleet for Hosts {
    fn in_use(&self) -> Option<Value> {
        self.0.in_use().ok().flatten()
    }

    fn is_unified(&self) -> bool {
        self.0.is_unified()
    }

    fn selection(&self) -> u64 {
        self.0.selection()
    }

    fn included_hosts(&self) -> Vec<String> {
        self.0.included_hosts()
    }

    fn online_hosts(&self) -> Vec<String> {
        self.0.unified_hosts_status().iter().filter(|row| row.text("state") == Some("online")).filter_map(|row| row.text("id").map(str::to_owned)).collect()
    }

    fn hosts(&self) -> Vec<Value> {
        self.0.list()
    }

    fn host_settings(&self, id: &str) -> Option<Value> {
        self.0.settings_of(id)
    }

    fn using_settings(&self, own: &Value) -> Value {
        self.0.snapshot(own).at("settings").clone()
    }

    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Answer> {
        self.0.call(name, args).await
    }

    async fn call_host(&self, host: &str, name: &str, args: Vec<Value>) -> Result<Answer> {
        self.0.call_host(host, name, args).await
    }

    fn bind(&self) -> Result<Arc<dyn LiveBound>> {
        Ok(self.0.bind()? as Arc<dyn LiveBound>)
    }

    fn bind_host(&self, host: &str) -> Result<Arc<dyn LiveBound>> {
        Ok(self.0.bind_host(host)? as Arc<dyn LiveBound>)
    }

    fn snapshot(&self, own: &Value) -> Value {
        self.0.snapshot(own)
    }

    fn unified_entries(&self, own: &Value) -> Vec<(Value, Value)> {
        self.0.unified_entries(own)
    }

    fn look_at_pooled(&self, look: &mut dyn FnMut(&[Pooled<'_>])) -> bool {
        self.0.look_at_pooled(|pooled| look(pooled));
        true
    }

    fn unified_status(&self) -> Vec<Value> {
        self.0.unified_hosts_status()
    }

    fn unified_enabled(&self) -> bool {
        self.0.unified_enabled()
    }
}

/// The dialogs of this computer's window, for a file that moves to or from another computer.
pub struct HostDialogs(pub Arc<dyn Host>);

#[async_trait]
impl Dialogs for HostDialogs {
    async fn open(&self, options: Value) -> Result<Option<Vec<String>>> {
        Ok(self.0.choose_open(options).await?.map(|paths| paths.iter().map(|path| path.to_string_lossy().into_owned()).collect()))
    }

    async fn save(&self, options: Value) -> Result<Option<String>> {
        Ok(self.0.choose_save(options).await?.map(|path| path.to_string_lossy().into_owned()))
    }
}

/// Prints a page to a PDF on this computer.
pub struct HostPrinter(pub Arc<dyn Host>);

#[async_trait]
impl Printer for HostPrinter {
    async fn pdf(&self, html: &str) -> Result<Vec<u8>> {
        self.0.pdf(html.to_owned()).await
    }
}

/// The turns of a live call, by the rules of `bk-voice`.
pub struct VoiceTurns(bk_voice::history::VoiceTurns);

impl VoiceTurns {
    /// A fresh set of turns for a session.
    pub fn boxed(session: &str) -> Box<dyn Turns> {
        Box::new(Self(bk_voice::history::VoiceTurns::new(session)))
    }
}

impl Turns for VoiceTurns {
    fn claim(&mut self) -> String {
        self.0.claim()
    }

    fn start(&mut self, item: &str) {
        self.0.start(item);
    }

    fn input(&mut self, item: &str) -> String {
        self.0.input(item)
    }

    fn output(&mut self, item: &str) -> Option<String> {
        self.0.output(item).after_voice_id
    }

    fn finish_output(&mut self, item: &str) {
        self.0.finish_output(item);
    }
}

/// What a pairing is made from, for a person who typed it.
pub fn pair_input(input: &Value, name: Option<String>) -> PairInput {
    let text = |key: &str| input.text(key).map(str::to_owned);
    PairInput { link: text("link"), address: text("address"), code: text("code"), name }
}
