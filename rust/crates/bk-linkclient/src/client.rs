//! The client's end of the link (`client.ts`: `LinkClient`).
//!
//! It opens encrypted sessions to the computer a [`Pairing`] names, makes calls, and follows the
//! computer's state: by long polls (`link.sync`), or by a pushed stream (`link.follow`) over the relay,
//! a direct stream or a peer channel. It keeps what the computer last said (versions, text so far,
//! page and run bases) so the computer only has to send what changed, and it tells its owner about
//! each batch through [`LinkOptions::on_parts`].
//!
//! Everything here is driven by tokio tasks; there is one follow task per started client, and a call
//! is just an async function. State sits behind one lock which is never held across an await or while
//! a callback runs.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use bk_base::{js, now_ms};
use bk_link::crypto::{INFO_TO_HOST, INFO_TO_PHONE, hkdf32, open, seal};
use serde_json::{Map, Value, json};
use tokio::sync::{Notify, watch};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::deltas::{patched_chat_page, patched_rows, patched_run, reasoning_preview};
use crate::error::{ErrorCode, Failure, LinkError};
use crate::keys::{INFO_SESSION, Pairing, agree, b64u, boxed, device_key_of, new_keys, push_nonce, seq_bytes, seq_nonce, unb64u, unbox};
use crate::peer::{LinkTransport, PEER_CAPABILITY, PeerChannel, PeerFailure, PeerOptions, PeerSignaling, PeerState, relay_host_of};
use crate::relay::is_relay_host;
use crate::upload::{RELAY_FILE_BYTES, UploadSource, pause_transfer, stream_upload};
use crate::wire::{BoxFut, Expect, Fetch, Method, PartSink, RELAY_HEAD_START_MS, Request, Response, find_host, merge_hosts, race_routes, timed, url_of};

/// How the client is connected to the computer: on its own network, or through the relay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkRoute {
    Direct,
    Relay,
}

impl LinkRoute {
    pub fn name(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::Relay => "relay",
        }
    }
}

/// `online`: in step with the computer. `offline`: it can't be reached. `revoked`: the computer no
/// longer knows this device.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkState {
    Connecting,
    Online,
    Offline,
    Revoked,
}

/// How a reply's text is followed: as it is written, in whole words now and then, or whole when it ends.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextMode {
    Live,
    Chunks,
    Whole,
}

/// Part versions by name, in the order the computer gave them.
pub type Versions = Map<String, Value>;

/// Authoritative epoch and version metadata delivered with each live `on_parts` batch.
#[derive(Clone, Debug, PartialEq)]
pub struct SyncBatchInfo {
    pub epoch: String,
    pub versions: Versions,
    /// True on the first live batch that resumed against a seeded cold-start checkpoint on the same epoch.
    pub resumed: bool,
    /// The exact part names acknowledged from that checkpoint (omitted from `parts` when unchanged).
    pub resumed_keys: Vec<String>,
    /// True when `chat-summary-deltas-v1` is active on this session.
    pub chat_summary_deltas: bool,
}

/// A persisted per-host sync baseline for cold resume: the host `epoch` it belongs to, the exact part
/// versions whose complete, unmodified values the caller already holds, and the raw `chats` rows when
/// chat summary deltas were negotiated.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LinkResumeState {
    pub epoch: String,
    pub have: Versions,
    pub chat_summary_deltas: bool,
    pub chat_rows: Option<Vec<Value>>,
}

/// What `checkpoint` hands back to be saved.
#[derive(Clone, Debug, PartialEq)]
pub struct Checkpoint {
    pub epoch: String,
    pub versions: Versions,
    pub chat_summary_deltas: bool,
}

type OnParts = Arc<dyn Fn(Map<String, Value>, Option<SyncBatchInfo>) -> Result<(), String> + Send + Sync>;

/// Says whether the owner's store still holds a chat's page, by chat id.
pub type HasChatPage = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// How a client is set up. Only `fetch`, `on_parts` and `on_state` are required.
#[derive(Clone)]
pub struct LinkOptions {
    pub fetch: Arc<dyn Fetch>,
    /// Parts that changed on the computer, by name. A chat's detail is `chat:<id>`, its running turn `run:<id>`.
    /// An error means the owner could not take them; the client then starts again from a whole snapshot.
    pub on_parts: OnParts,
    pub on_state: Arc<dyn Fn(LinkState) + Send + Sync>,
    /// Each failed attempt while offline, even when the state stayed the same.
    pub on_unreachable: Option<Arc<dyn Fn() + Send + Sync>>,
    /// The computer reported the addresses it can be reached on now.
    pub on_hosts: Option<Arc<dyn Fn(Vec<String>) + Send + Sync>>,
    pub on_route: Option<Arc<dyn Fn(Option<LinkRoute>) + Send + Sync>>,
    pub on_transport: Option<Arc<dyn Fn(Option<LinkTransport>) + Send + Sync>>,
    /// Each time a sync came back: the client is in step with the computer now.
    pub on_sync: Option<Arc<dyn Fn() + Send + Sync>>,
    /// Opt in to boolean live indicators and expanded `text:<chatId>` parts for watched chats.
    pub stream_appends: bool,
    /// Request detailed reasoning only for explicit consumers, independently of reply streaming.
    pub separate_thinking: bool,
    /// Ask for steps without their long input and output ("step-details-v1").
    pub light_steps: bool,
    /// Negotiate incremental working-run steps. Requires `light_steps`.
    pub run_step_deltas: bool,
    /// Receive keyed edits to the visible run summary list ("run-summary-deltas-v1").
    pub run_summary_deltas: bool,
    /// Receive keyed edits to the chat list ("chat-summary-deltas-v1").
    pub chat_summary_deltas: bool,
    /// Receive incremental updates to watched chat pages ("chat-page-deltas-v1").
    pub chat_page_deltas: bool,
    /// Whether the owner's store still holds the chat's page for a chat id.
    pub has_chat_page: Option<HasChatPage>,
    /// A persisted baseline from a previous launch for this pairing. Applied only when the epoch matches.
    pub resume: Option<LinkResumeState>,
    pub peer: PeerOptions,
    /// While connected through the relay, the first wait before looking for a direct address (default 5 s).
    pub probe_ms: Option<u64>,
    /// The longest wait between direct probes (default 60 s).
    pub probe_max_ms: Option<u64>,
    /// After a wake, how long the first answer may take before the path is given up (default 4 s).
    pub wake_ms: Option<u64>,
    /// Spread speculative relay opens across a unified pool. Calls and immediate failures never wait.
    pub hedge_offset_ms: Option<u64>,
    /// How a reply's text comes on this route (default live). Read on each sync; call
    /// [`LinkClient::text_streaming_changed`] when the answer may have changed.
    pub text_streaming: Option<Arc<dyn Fn(LinkRoute) -> TextMode + Send + Sync>>,
}

impl LinkOptions {
    /// Options with every feature off and no callbacks but the three that are required.
    pub fn new(fetch: Arc<dyn Fetch>, on_parts: OnParts, on_state: Arc<dyn Fn(LinkState) + Send + Sync>) -> Self {
        Self {
            fetch,
            on_parts,
            on_state,
            on_unreachable: None,
            on_hosts: None,
            on_route: None,
            on_transport: None,
            on_sync: None,
            stream_appends: false,
            separate_thinking: false,
            light_steps: false,
            run_step_deltas: false,
            run_summary_deltas: false,
            chat_summary_deltas: false,
            chat_page_deltas: false,
            has_chat_page: None,
            resume: None,
            peer: PeerOptions::default(),
            probe_ms: None,
            probe_max_ms: None,
            wake_ms: None,
            hedge_offset_ms: None,
            text_streaming: None,
        }
    }
}

/// After a direct stream failed, how long the client polls before it tries one again.
const STREAM_RETRY_MS: i64 = 5 * 60_000;
/// How long to wait after the n-th failure in a row, before the 0.75 to 1.25 spread.
pub const WAITS: [u64; 6] = [400, 1000, 2000, 4000, 8000, 15000];
/// How long a direct address that answered and then failed is left out, when there is a relay to use.
pub const DISTRUST_MS: i64 = 10 * 60_000;
/// How long a direct probe waits for its hello. Longer than the first look's 1.5 s: nobody waits on it.
pub const PROBE_HELLO_MS: u64 = 3000;
/// Bounded LRU of retained chat page baselines per client for zero-byte or delta re-opens.
const MAX_CHAT_PAGE_BASES: usize = 12;
const DEFAULT_PEER_RETRY_MS: u64 = 15_000;
const DEFAULT_PEER_MAX_RETRY_MS: u64 = 30 * 60_000;
const UPDATE_UPLOAD_HOST: &str = "Update Botkins on your computer to send files over 25 MB.";
const DIRECT_REQUIRED: &str = "Files over 25 MB need a direct connection. Connect over Wi-Fi, Tailscale or peer-to-peer.";
const OFFLINE: &str = "Your computer can't be reached right now.";
const LOST_REPLY: &str = "The computer's reply was lost. Your action may have gone through.";

/// A dropped reply doesn't tell us whether the computer already acted. Only these reads can be sent
/// again after a transport failure. A new method needs an explicit entry to be replayed.
pub const REPLAYABLE_READS: [&str; 5] = ["link.sync", "link.messages", "link.step", "link.devices.list", "link.team.get"];

/// Whole-part names safe to acknowledge from a persisted cold-resume checkpoint.
const RESUMABLE_PARTS: [&str; 7] = ["bots", "chats", "settings", "spaces", "sections", "chatSections", "projects"];

const PEER_SCREEN_METHODS: [&str; 5] = ["info", "tab", "frame", "input", "stop"];

/// Signaling and non-streaming screen admin calls always ride the base session transport, never peer.
fn is_base_only_method(method: &str) -> bool {
    if method.starts_with("link.peer.") {
        return true;
    }
    if let Some(rest) = method.strip_prefix("link.screen.") {
        return !method.starts_with("link.screen.video.") && !PEER_SCREEN_METHODS.contains(&rest);
    }
    false
}

/// An opened session: the keys and counters of one connection to the computer.
pub struct Session {
    pub id: String,
    to_host: [u8; 32],
    to_phone: [u8; 32],
    seq: AtomicU64,
    push_counter: AtomicU64,
    /// The address the session runs on.
    pub host: String,
    /// Whether the computer takes a part of a file at an offset.
    pub upload_offsets: bool,
    /// Whether the computer takes files over 25 MB on this session.
    pub direct_uploads: bool,
}

impl Session {
    fn route(&self) -> LinkRoute {
        if is_relay_host(&self.host) { LinkRoute::Relay } else { LinkRoute::Direct }
    }
}

struct Candidate {
    session: Arc<Session>,
    epoch: String,
    hosts: Option<Vec<String>>,
}

/// What a sync or follow answers with.
#[derive(Clone, Debug)]
struct SyncNews {
    epoch: String,
    v: Option<Versions>,
    version_changes: Option<Versions>,
    parts: Map<String, Value>,
}

impl SyncNews {
    fn from_json(value: Value) -> Option<Self> {
        let Value::Object(mut object) = value else { return None };
        let versions = |value: Option<Value>| match value {
            Some(Value::Object(map)) => Some(map),
            _ => None,
        };
        Some(Self {
            epoch: object.remove("epoch").and_then(|epoch| epoch.as_str().map(str::to_owned)).unwrap_or_default(),
            v: versions(object.remove("v")),
            version_changes: versions(object.remove("versionChanges")),
            parts: match object.remove("parts") {
                Some(Value::Object(parts)) => parts,
                _ => Map::new(),
            },
        })
    }
}

type OnNews = Arc<dyn Fn(SyncNews) -> Result<(), Failure> + Send + Sync>;

/// A sync or follow in flight: the session it runs on, the peer that carries it (if any) and where
/// pushed news goes. The same session can carry peer calls and a relay follow at the same time.
struct SyncAttempt {
    session: Arc<Session>,
    peer: parking_lot::Mutex<Option<Arc<dyn PeerChannel>>>,
    on_news: parking_lot::Mutex<Option<OnNews>>,
}

struct ActivePeer {
    session: Arc<Session>,
    peer: Arc<dyn PeerChannel>,
    unsub: Option<Box<dyn FnOnce() + Send + Sync>>,
}

struct Opening {
    id: u64,
    result: watch::Receiver<Option<Result<Arc<Session>, Failure>>>,
    cancel: CancellationToken,
    for_call: bool,
}

struct WakeCheck {
    id: u64,
    started: i64,
    deadline: Option<i64>,
    ready: watch::Sender<Option<bool>>,
}

#[derive(Clone)]
struct HeldText {
    id: Value,
    stream: String,
    thinking: String,
    preview: Option<Value>,
}

struct ReasoningView {
    run: Value,
    items: Vec<Value>,
}

struct PendingResume {
    epoch: String,
    keys: Vec<String>,
    chat_summary_deltas: bool,
}

type Base = (i64, Vec<Value>);
type Pages = VecDeque<(String, i64, Value)>;

struct State {
    pairing: Pairing,
    state: LinkState,
    session: Option<Arc<Session>>,
    opening: Option<Opening>,
    epoch: String,
    texts: HashMap<String, HeldText>,
    reasonings: HashMap<String, ReasoningView>,
    supports_appends: Option<bool>,
    supports_reasoning: Option<bool>,
    supports_step_deltas: Option<bool>,
    supports_summary_deltas: Option<bool>,
    summary_base: Option<Base>,
    supports_chat_deltas: Option<bool>,
    chat_base: Option<Base>,
    supports_chat_page_deltas: Option<bool>,
    chat_page_bases: Pages,
    run_bases: HashMap<String, (i64, Value)>,
    received_full_live: bool,
    sent_mode: TextMode,
    sent_text: TextMode,
    supports_push: bool,
    supports_stream: bool,
    supports_peer: bool,
    stream_off_until: i64,
    base_follow: Option<Arc<SyncAttempt>>,
    transport: Option<LinkTransport>,
    peer_state: PeerState,
    active_peer: Option<ActivePeer>,
    peer_negotiating: Option<(Arc<Session>, CancellationToken, u64)>,
    peer_retry_task: Option<JoinHandle<()>>,
    peer_retry_after: i64,
    peer_failures: u32,
    peer_retry_ms: u64,
    peer_max_retry_ms: u64,
    supports_chunks: Option<bool>,
    supports_text_watch: bool,
    supports_text_versions: bool,
    have: Versions,
    pending_resume: Option<PendingResume>,
    has_live_sync: bool,
    watching: Vec<String>,
    kept_page: Option<String>,
    reply_chats: Vec<String>,
    reasoning_watching: Vec<String>,
    running: bool,
    /// A late answer belongs to the lifetime that asked, even after a stop and restart.
    lifetime: Option<u64>,
    lifetimes: u64,
    openings: u64,
    negotiations: u64,
    wakes: u64,
    poll: Option<CancellationToken>,
    route: Option<LinkRoute>,
    probing: Option<(Arc<Session>, CancellationToken)>,
    relay_open_ms: Option<i64>,
    distrusted: HashMap<String, i64>,
    probe_task: Option<JoinHandle<()>>,
    probe_delay: u64,
    wake_check: Option<WakeCheck>,
    resting: bool,
    failures: u32,
    retried: bool,
}

struct Inner {
    options: LinkOptions,
    device_key: [u8; 32],
    probe_ms: u64,
    probe_max_ms: u64,
    state: parking_lot::Mutex<State>,
    /// Wakes the follow loop out of a pause (a wait before retrying, or rest).
    wake_up: Notify,
    /// Tells waiting uploads that the connection changed.
    changed: Notify,
    /// How many uploads wait for a direct connection.
    direct_waiters: std::sync::atomic::AtomicUsize,
}

/// The client's end of the link to one computer. Clones share it.
#[derive(Clone)]
pub struct LinkClient(Arc<Inner>);

fn versions_get(versions: &Versions, key: &str) -> Option<i64> {
    versions.get(key).and_then(Value::as_i64)
}

fn caps(parts: &Map<String, Value>) -> Option<Vec<String>> {
    let meta = parts.get("meta").filter(|meta| meta.is_object())?;
    Some(meta.get("capabilities").and_then(Value::as_array).map(|list| list.iter().filter_map(|c| c.as_str().map(str::to_owned)).collect()).unwrap_or_default())
}

fn offline(message: &str) -> Failure {
    Failure::Link(LinkError::new(ErrorCode::Offline, message))
}

/// A guard that cancels its token when it goes out of scope.
struct CancelOnDrop(CancellationToken);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

impl State {
    fn new(pairing: Pairing) -> Self {
        Self {
            pairing,
            state: LinkState::Connecting,
            session: None,
            opening: None,
            epoch: String::new(),
            texts: HashMap::new(),
            reasonings: HashMap::new(),
            supports_appends: None,
            supports_reasoning: None,
            supports_step_deltas: None,
            supports_summary_deltas: None,
            summary_base: None,
            supports_chat_deltas: None,
            chat_base: None,
            supports_chat_page_deltas: None,
            chat_page_bases: VecDeque::new(),
            run_bases: HashMap::new(),
            received_full_live: false,
            sent_mode: TextMode::Live,
            sent_text: TextMode::Live,
            supports_push: false,
            supports_stream: false,
            supports_peer: false,
            stream_off_until: 0,
            base_follow: None,
            transport: None,
            peer_state: PeerState::Idle,
            active_peer: None,
            peer_negotiating: None,
            peer_retry_task: None,
            peer_retry_after: 0,
            peer_failures: 0,
            peer_retry_ms: DEFAULT_PEER_RETRY_MS,
            peer_max_retry_ms: DEFAULT_PEER_MAX_RETRY_MS,
            supports_chunks: None,
            supports_text_watch: false,
            supports_text_versions: false,
            have: Map::new(),
            pending_resume: None,
            has_live_sync: false,
            watching: vec![],
            kept_page: None,
            reply_chats: vec![],
            reasoning_watching: vec![],
            running: false,
            lifetime: Some(1),
            lifetimes: 1,
            openings: 0,
            negotiations: 0,
            wakes: 0,
            poll: None,
            route: None,
            probing: None,
            relay_open_ms: None,
            distrusted: HashMap::new(),
            probe_task: None,
            probe_delay: 0,
            wake_check: None,
            resting: false,
            failures: 0,
            retried: false,
        }
    }

    /// Forget every version and delta base, so the next sync asks for a whole snapshot.
    fn drop_baselines(&mut self) {
        self.have = Map::new();
        self.pending_resume = None;
        self.has_live_sync = false;
        self.run_bases.clear();
        self.summary_base = None;
        self.chat_base = None;
        self.chat_page_bases.clear();
        self.texts.clear();
        self.reasonings.clear();
    }

    /// A part of this poll or pushed frame was lost. Replay everything in this batch from a fresh
    /// baseline, including any text cursor or reasoning already expanded before the failure.
    fn retry_run_sync<T>(&mut self) -> Result<T, Failure> {
        self.drop_baselines();
        Err(Failure::Retry)
    }

    fn peer_for(&self, session: &Arc<Session>) -> Option<Arc<dyn PeerChannel>> {
        self.active_peer.as_ref().filter(|active| Arc::ptr_eq(&active.session, session) && active.peer.is_open()).map(|active| active.peer.clone())
    }

    fn remember_chat_page(&mut self, chat: &str, entry: Option<(i64, Value)>) {
        self.chat_page_bases.retain(|(held, _, _)| held != chat);
        let Some((version, detail)) = entry else { return };
        self.chat_page_bases.push_back((chat.to_owned(), version, detail));
        while self.chat_page_bases.len() > MAX_CHAT_PAGE_BASES {
            self.chat_page_bases.pop_front();
        }
    }

    fn page_base(&self, chat: &str) -> Option<&(String, i64, Value)> {
        self.chat_page_bases.iter().find(|(held, _, _)| held == chat)
    }
}

impl LinkClient {
    /// A client for the computer `pairing` names. It does nothing until [`start`](Self::start) or a call.
    pub fn new(pairing: Pairing, options: LinkOptions) -> Result<Self, LinkError> {
        let device_key = device_key_of(&pairing)?;
        let probe_ms = options.probe_ms.unwrap_or(5_000);
        let probe_max_ms = probe_ms.max(options.probe_max_ms.unwrap_or(60_000));
        let mut state = State::new(pairing);
        state.probe_delay = probe_ms;
        let resume = options.resume.clone();
        let client = Self(Arc::new(Inner {
            options,
            device_key,
            probe_ms,
            probe_max_ms,
            state: parking_lot::Mutex::new(state),
            wake_up: Notify::new(),
            changed: Notify::new(),
            direct_waiters: std::sync::atomic::AtomicUsize::new(0),
        }));
        client.seed_resume(resume.as_ref());
        Ok(client)
    }

    fn lock(&self) -> parking_lot::MutexGuard<'_, State> {
        self.0.state.lock()
    }

    /// Where the link stands.
    pub fn state(&self) -> LinkState {
        self.lock().state
    }

    /// Lets local consent expire when this authenticated connection is replaced.
    /// Never include the session identifier in a window snapshot.
    pub fn current_session_id(&self) -> Option<String> {
        self.lock().session.as_ref().map(|session| session.id.clone())
    }

    /// How the current session reaches the computer.
    pub fn route(&self) -> Option<LinkRoute> {
        self.lock().route
    }

    /// The wire the current session uses.
    pub fn transport(&self) -> Option<LinkTransport> {
        self.lock().transport
    }

    pub fn peer_state(&self) -> PeerState {
        self.lock().peer_state
    }

    /// The pairing as it stands now: the addresses it has learned are in it.
    pub fn pairing(&self) -> Pairing {
        self.lock().pairing.clone()
    }

    /// The host's current epoch, authoritative part versions, and chat-delta negotiation state for
    /// persisting a cold-resume checkpoint. Nothing until a live sync has succeeded.
    pub fn checkpoint(&self) -> Option<Checkpoint> {
        let st = self.lock();
        if !st.has_live_sync || st.epoch.is_empty() || st.have.is_empty() {
            return None;
        }
        Some(Checkpoint {
            epoch: st.epoch.clone(),
            versions: st.have.clone(),
            chat_summary_deltas: st.supports_chat_deltas == Some(true) && self.0.options.chat_summary_deltas,
        })
    }

    fn seed_resume(&self, resume: Option<&LinkResumeState>) {
        let Some(resume) = resume else { return };
        if resume.epoch.is_empty() || js::len(&resume.epoch) > 64 {
            return;
        }
        let want_chat_deltas = self.0.options.chat_summary_deltas;
        let mut have = Map::new();
        let mut chat_base: Option<Base> = None;
        for (key, version) in &resume.have {
            let Some(version) = version.as_i64().filter(|v| *v > 0 && *v <= 9_007_199_254_740_991) else { continue };
            if !RESUMABLE_PARTS.contains(&key.as_str()) {
                continue;
            }
            if key == "chats" {
                if resume.chat_summary_deltas != want_chat_deltas {
                    continue;
                }
                if want_chat_deltas {
                    let Some(rows) =
                        resume.chat_rows.as_ref().filter(|rows| rows.iter().all(|row| row.get("id").and_then(Value::as_str).is_some_and(|id| !id.is_empty())))
                    else {
                        continue;
                    };
                    chat_base = Some((version, rows.clone()));
                }
            }
            have.insert(key.clone(), json!(version));
        }
        let keys: Vec<String> = have.keys().cloned().collect();
        if keys.is_empty() {
            return;
        }
        let mut st = self.lock();
        st.epoch = resume.epoch.clone();
        st.have = have;
        st.chat_base = chat_base.clone();
        st.pending_resume = Some(PendingResume { epoch: resume.epoch.clone(), keys, chat_summary_deltas: chat_base.is_some() });
    }

    fn peer_config(&self) -> Option<&PeerOptions> {
        let peer = &self.0.options.peer;
        (peer.enabled && peer.connector.is_some()).then_some(peer)
    }

    fn set_transport(&self, next: Option<LinkTransport>) {
        {
            let mut st = self.lock();
            if st.transport == next {
                return;
            }
            st.transport = next;
        }
        if matches!(next, Some(LinkTransport::Direct | LinkTransport::Peer)) {
            self.wake_uploads();
        }
        if let Some(callback) = &self.0.options.on_transport {
            callback(next);
        }
    }

    fn wake_uploads(&self) {
        self.0.changed.notify_waiters();
    }

    /// A new upload waits only for current connection attempts. A paused one waits for reconnection.
    async fn wait_for_direct(&self, cancel: Option<&CancellationToken>, preflight: Option<&Arc<Session>>) {
        struct Waiting<'a>(&'a std::sync::atomic::AtomicUsize);
        impl Drop for Waiting<'_> {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::Relaxed);
            }
        }
        self.0.direct_waiters.fetch_add(1, Ordering::Relaxed);
        let _waiting = Waiting(&self.0.direct_waiters);
        loop {
            let notified = self.0.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let st = self.lock();
                let connected = matches!(st.transport, Some(LinkTransport::Direct | LinkTransport::Peer));
                let pending = preflight.is_none_or(|session| {
                    st.probing.as_ref().is_some_and(|(held, _)| Arc::ptr_eq(held, session))
                        || st.peer_negotiating.as_ref().is_some_and(|(held, _, _)| Arc::ptr_eq(held, session))
                });
                if !(!connected && pending && !cancel.is_some_and(CancellationToken::is_cancelled) && st.lifetime.is_some() && st.state != LinkState::Revoked) {
                    return;
                }
            }
            match cancel {
                Some(token) => tokio::select! { () = &mut notified => {}, () = token.cancelled() => {} },
                None => notified.await,
            }
        }
    }

    fn set_peer_state(&self, next: PeerState) {
        {
            let mut st = self.lock();
            if st.peer_state == next {
                return;
            }
            st.peer_state = next;
        }
        if let Some(callback) = &self.0.options.peer.on_state {
            callback(next);
        }
    }

    fn sync_transport(&self) {
        let next = {
            let st = self.lock();
            st.session.as_ref().map(|session| {
                if st.route == Some(LinkRoute::Direct) {
                    LinkTransport::Direct
                } else if st.peer_for(session).is_some() {
                    LinkTransport::Peer
                } else {
                    LinkTransport::Relay
                }
            })
        };
        self.set_transport(next);
    }

    fn clear_peer_retry(&self) {
        if let Some(task) = self.lock().peer_retry_task.take() {
            task.abort();
        }
    }

    /// The relay is already carrying updates. After two quick retries, let a network change, explicit
    /// retry or long cooldown trigger another optional upgrade.
    fn back_off_peer(&self, disabled: bool) {
        {
            let mut st = self.lock();
            let delay = if disabled || st.peer_failures >= 2 {
                st.peer_max_retry_ms
            } else {
                st.peer_retry_ms.saturating_mul(1 << st.peer_failures).min(st.peer_max_retry_ms)
            };
            st.peer_failures += 1;
            st.peer_retry_after = now_ms() + delay as i64;
        }
        self.set_peer_state(PeerState::Failed);
        self.sync_transport();
        if !disabled {
            self.schedule_peer_retry();
        }
    }

    fn schedule_peer_retry(&self) {
        let mut st = self.lock();
        if st.peer_retry_task.is_some() {
            return;
        }
        if !st.running || st.resting || st.session.is_none() || st.route != Some(LinkRoute::Relay) || !st.supports_peer || self.peer_config().is_none() {
            return;
        }
        if st.active_peer.is_some() || st.peer_negotiating.is_some() {
            return;
        }
        let delay = (st.peer_retry_after - now_ms()).max(0) as u64;
        let client = self.clone();
        st.peer_retry_task = Some(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            client.lock().peer_retry_task = None;
            let session = client.lock().session.clone();
            client.maybe_upgrade_peer(session);
        }));
    }

    fn close_peer(&self, reason: &str) {
        self.clear_peer_retry();
        let (negotiating, active) = {
            let mut st = self.lock();
            (st.peer_negotiating.take(), st.active_peer.take())
        };
        if let Some((_, cancel, _)) = negotiating {
            cancel.cancel();
        }
        if let Some(mut active) = active {
            if let Some(unsub) = active.unsub.take() {
                unsub();
            }
            active.peer.close(reason, true);
        }
        self.set_peer_state(PeerState::Idle);
        self.sync_transport();
    }

    fn handle_peer_drop(&self, peer: &Arc<dyn PeerChannel>) {
        let current = {
            let mut st = self.lock();
            if !st.active_peer.as_ref().is_some_and(|active| Arc::ptr_eq(&active.peer, peer)) {
                return;
            }
            st.active_peer.take()
        };
        if let Some(mut current) = current
            && let Some(unsub) = current.unsub.take()
        {
            unsub();
        }
        self.back_off_peer(false);
    }

    fn maybe_upgrade_peer(&self, session: Option<Arc<Session>>) {
        let (lifetime, config) = {
            let mut st = self.lock();
            let Some(session) = session.as_ref().filter(|session| st.session.as_ref().is_some_and(|held| Arc::ptr_eq(held, session))) else { return };
            if !st.running || st.resting {
                return;
            }
            // Direct LAN/tailnet is always preferred; peer only upgrades a relay session.
            if session.route() != LinkRoute::Relay || !st.supports_peer || st.peer_for(session).is_some() {
                return;
            }
            if st.peer_negotiating.as_ref().is_some_and(|(held, _, _)| Arc::ptr_eq(held, session)) {
                return;
            }
            let Some(config) = self.peer_config() else { return };
            if st.peer_retry_after == 0 {
                st.peer_retry_ms = config.retry_ms.unwrap_or(DEFAULT_PEER_RETRY_MS);
                st.peer_max_retry_ms = st.peer_retry_ms.max(config.max_retry_ms.unwrap_or(DEFAULT_PEER_MAX_RETRY_MS));
                st.peer_failures = 0;
            }
            if now_ms() < st.peer_retry_after {
                drop(st);
                self.schedule_peer_retry();
                return;
            }
            (st.lifetime, config.clone())
        };
        let (Some(lifetime), Some(session)) = (lifetime, session) else { return };
        let client = self.clone();
        tokio::spawn(async move { client.upgrade_peer(session, lifetime, config).await });
    }

    async fn upgrade_peer(&self, session: Arc<Session>, lifetime: u64, config: PeerOptions) {
        let Some(connector) = config.connector.clone() else { return };
        let cancel = CancellationToken::new();
        let id = {
            let mut st = self.lock();
            st.negotiations += 1;
            let id = st.negotiations;
            st.peer_negotiating = Some((session.clone(), cancel.clone(), id));
            id
        };
        self.clear_peer_retry();
        self.set_peer_state(PeerState::Connecting);
        let mut verifying = false;
        let signaling: Arc<dyn PeerSignaling> = Arc::new(Signaling { client: self.clone(), session: session.clone() });
        let outcome: Result<(), PeerFailure> = async {
            let peer = connector.connect(&relay_host_of(&session.host), signaling, &cancel).await?;
            // An open channel is not proof that the paired host can answer a sealed request on this path.
            verifying = true;
            let proof = self.request("link.peer.config", vec![], 2500, Some(&cancel), &session, None, false, Some(peer.clone())).await;
            let enabled = proof.as_ref().ok().is_some_and(|config| config.get("enabled").is_some_and(|enabled| enabled.as_bool().unwrap_or(false)));
            if !enabled || !peer.is_open() {
                peer.close("verification-failed", false);
                return Err(match proof {
                    Err(Failure::Cancelled) => PeerFailure::Cancelled,
                    Err(other) => PeerFailure::Failed(other.to_string()),
                    Ok(_) => PeerFailure::Disabled,
                });
            }
            {
                let mut st = self.lock();
                // The negotiation is over, whatever follows.
                st.peer_negotiating = st.peer_negotiating.take().filter(|(_, _, held)| *held != id);
                let wanted = st.lifetime == Some(lifetime)
                    && st.running
                    && !st.resting
                    && st.session.as_ref().is_some_and(|held| Arc::ptr_eq(held, &session))
                    && session.route() == LinkRoute::Relay
                    && !cancel.is_cancelled();
                if !wanted {
                    drop(st);
                    peer.close("superseded", true);
                    return Ok(());
                }
                st.peer_failures = 0;
                st.peer_retry_after = 0;
            }
            let dropped = peer.clone();
            let client = self.clone();
            let unsub = peer.on_close(Box::new(move || client.handle_peer_drop(&dropped)));
            let wake_check = {
                let mut st = self.lock();
                st.active_peer = Some(ActivePeer { session: session.clone(), peer: peer.clone(), unsub: Some(unsub) });
                st.wake_check.is_none()
            };
            self.set_peer_state(PeerState::Open);
            self.sync_transport();
            // Move the waiting relay follow onto the open WebRTC DataChannel immediately.
            if wake_check {
                self.abort_poll();
            }
            Ok(())
        }
        .await;
        {
            let mut st = self.lock();
            st.peer_negotiating = st.peer_negotiating.take().filter(|(_, _, held)| *held != id);
        }
        if let Err(failure) = outcome {
            let current = {
                let st = self.lock();
                st.lifetime == Some(lifetime)
                    && st.running
                    && !st.resting
                    && st.session.as_ref().is_some_and(|held| Arc::ptr_eq(held, &session))
                    && !cancel.is_cancelled()
            };
            if current {
                let _ = verifying;
                self.back_off_peer(failure == PeerFailure::Disabled);
            }
        }
        self.wake_uploads();
    }

    fn abort_poll(&self) {
        if let Some(poll) = self.lock().poll.clone() {
            poll.cancel();
        }
    }
}

/// The signaling calls of a peer negotiation, carried on the base session.
struct Signaling {
    client: LinkClient,
    session: Arc<Session>,
}

#[async_trait::async_trait]
impl PeerSignaling for Signaling {
    async fn config(&self, cancel: &CancellationToken) -> Result<Value, Failure> {
        self.client.request("link.peer.config", vec![], 8_000, Some(cancel), &self.session, None, true, None).await
    }
    async fn offer(&self, input: Value, cancel: &CancellationToken) -> Result<Value, Failure> {
        self.client.request("link.peer.offer", vec![input], 12_000, Some(cancel), &self.session, None, true, None).await
    }
    async fn candidate(&self, input: Value, cancel: &CancellationToken) -> Result<Value, Failure> {
        self.client.request("link.peer.candidate", vec![input], 8_000, Some(cancel), &self.session, None, true, None).await
    }
    async fn close(&self, input: Value) -> Result<Value, Failure> {
        self.client.request("link.peer.close", vec![input], 4_000, None, &self.session, None, true, None).await
    }
}

/// Why the owner asks the client to try again now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WakeReason {
    /// The device is on another network.
    Network,
    /// A person asked to retry.
    Retry,
}

fn utf16_order(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

impl LinkClient {
    /// Starts following the computer. Keeps trying while it can't be reached.
    pub fn start(&self, resting: bool) {
        let lifetime = {
            let mut st = self.lock();
            if st.running {
                return;
            }
            st.running = true;
            st.resting = resting;
            if st.lifetime.is_none() {
                st.lifetimes += 1;
                st.lifetime = Some(st.lifetimes);
            }
            st.lifetime
        };
        self.schedule_probe();
        if let Some(lifetime) = lifetime {
            let client = self.clone();
            tokio::spawn(async move { client.follow(lifetime).await });
        }
    }

    fn end_push(&self) {
        let Some(follow) = self.lock().base_follow.take() else { return };
        let client = self.clone();
        tokio::spawn(async move {
            let _ = client.request("link.unfollow", vec![], 4000, None, &follow.session, None, true, None).await;
        });
    }

    /// Stops following. Calls made after this fail: the client has moved on to another computer.
    pub fn stop(&self) {
        self.end_push();
        self.close_peer("stop");
        let (poll, opening, probing) = {
            let mut st = self.lock();
            st.running = false;
            st.lifetime = None;
            let opening = st.opening.take();
            let probing = st.probing.take();
            if let Some(task) = st.probe_task.take() {
                task.abort();
            }
            st.probe_delay = self.0.probe_ms;
            (st.poll.clone(), opening, probing)
        };
        self.finish_wake(false);
        self.wake_uploads();
        if let Some(opening) = opening.filter(|opening| !opening.for_call) {
            opening.cancel.cancel();
        }
        if let Some((_, cancel)) = probing {
            cancel.cancel();
        }
        if let Some(poll) = poll {
            poll.cancel();
        }
        self.0.wake_up.notify_waiters();
        self.lock().session = None;
        self.set_route(None);
        self.sync_transport();
    }

    /// Try again now: the app came to the front, the network changed, or a person asked. The path in
    /// use is not trusted after that. The next sync asks for an answer at once and gives it a few
    /// seconds; when none comes the session is dropped and the computer is looked for afresh, on every
    /// address. So a client that was away comes back in seconds, not when a 40-second wait runs out.
    pub fn wake(&self, reason: Option<WakeReason>) {
        if self.lock().lifetime.is_none() {
            return;
        }
        // On another network, or a manual retry, an address that failed gets a fresh try.
        if reason.is_some() {
            {
                let mut st = self.lock();
                st.distrusted.clear();
                st.relay_open_ms = None;
            }
            self.clear_peer_retry();
            let mut st = self.lock();
            st.peer_failures = 0;
            st.peer_retry_after = 0;
        }
        if reason == Some(WakeReason::Network) {
            let busy = {
                let st = self.lock();
                st.active_peer.is_some() || st.peer_negotiating.is_some()
            };
            if busy {
                self.close_peer("network-change");
            }
        }
        // A manual retry while offline shows as connecting again until the next attempt settles.
        if reason == Some(WakeReason::Retry) && self.state() == LinkState::Offline {
            self.set_state(LinkState::Connecting);
        }
        let (relay_entries, poll, relay) = {
            let mut st = self.lock();
            // A burst of lifecycle events must not keep aborting the check and moving its deadline.
            if st.wake_check.is_some() {
                return;
            }
            st.resting = false;
            st.probe_delay = self.0.probe_ms;
            let (ready, _) = watch::channel(None);
            st.wakes += 1;
            let id = st.wakes;
            st.wake_check = Some(WakeCheck { id, started: now_ms(), deadline: None, ready });
            let mut entries: Vec<String> = Vec::new();
            for host in &st.pairing.hosts {
                if is_relay_host(host) && !entries.contains(host) {
                    entries.push(host.clone());
                }
            }
            (entries, st.poll.clone(), st.route == Some(LinkRoute::Relay))
        };
        // A previous relay socket can outlive its session, even after a switch to direct.
        // Only check this pairing's rooms. Other computers share the transport.
        for host in relay_entries {
            self.0.options.fetch.check(&host);
        }
        self.0.wake_up.notify_waiters();
        // The waiting sync may be on a path that just died (the device left the network).
        if let Some(poll) = poll {
            poll.cancel();
        }
        if relay {
            let client = self.clone();
            tokio::spawn(async move {
                client.probe_direct(false).await;
            });
        } else {
            self.schedule_probe();
        }
    }

    fn finish_wake(&self, verified: bool) {
        if let Some(check) = self.lock().wake_check.take() {
            let _ = check.ready.send(Some(verified));
        }
    }

    /// The app went to the background: stop following (no waiting request, no probe) until
    /// [`wake`](Self::wake). A client in the background does no work for the link; calls made
    /// meanwhile still go through.
    pub fn rest(&self) {
        {
            let st = self.lock();
            if st.lifetime.is_none() || st.resting {
                return;
            }
        }
        self.end_push();
        let probing = {
            let mut st = self.lock();
            st.resting = true;
            st.probing.take()
        };
        if let Some((_, cancel)) = probing {
            cancel.cancel();
        }
        self.finish_wake(false);
        self.close_peer("rest");
        self.cancel_follow_open();
        let poll = {
            let mut st = self.lock();
            if let Some(task) = st.probe_task.take() {
                task.abort();
            }
            st.poll.clone()
        };
        if let Some(poll) = poll {
            poll.cancel();
        }
        // Clear any pending reconnect wait immediately so the follow loop parks at rest.
        self.0.wake_up.notify_waiters();
    }

    /// An address for this computer that was found another way (it announced itself on the network).
    /// It is tried first from now on, saved, and the link looks again at once. The computer still has
    /// to prove who it is at that address, as at any other.
    pub fn learn(&self, host: &str) {
        let hosts = {
            let mut st = self.lock();
            if st.lifetime.is_none() || is_relay_host(host) {
                return;
            }
            if st.pairing.hosts.first().map(String::as_str) == Some(host) {
                let online = st.state == LinkState::Online;
                if online {
                    st.probe_delay = self.0.probe_ms;
                }
                drop(st);
                if online {
                    self.schedule_probe();
                } else {
                    self.wake(None);
                }
                return;
            }
            let hosts = merge_hosts(host, None, &st.pairing.hosts, 8);
            st.pairing.hosts = hosts.clone();
            st.distrusted.remove(host);
            hosts
        };
        if let Some(callback) = &self.0.options.on_hosts {
            callback(hosts);
        }
        self.wake(None);
    }

    /// The chats whose messages and running turn should be kept in step (the open ones).
    /// `kept_page` is a chat whose page is kept even when it is not watched; `reply_chats` are the
    /// watched chats whose reply text is followed (all of them when none is given).
    pub fn watch(&self, chat_ids: &[String], kept_page: Option<&str>, reply_chats: Option<&[String]>) {
        let mut next: Vec<String> = Vec::new();
        for id in chat_ids {
            if !next.contains(id) {
                next.push(id.clone());
            }
        }
        next.sort_by(|a, b| utf16_order(a, b));
        let reply_source = reply_chats.unwrap_or(chat_ids);
        let replies: Vec<String> = next.iter().filter(|id| reply_source.contains(id)).cloned().collect();
        let poll = {
            let mut st = self.lock();
            let watch_changed = next != st.watching;
            let kept_changed = kept_page != st.kept_page.as_deref();
            let replies_changed = replies != st.reply_chats;
            if !watch_changed && !kept_changed && !replies_changed {
                return;
            }
            st.reply_chats = replies;
            st.kept_page = kept_page.filter(|page| !page.is_empty()).map(str::to_owned);
            if watch_changed {
                st.watching = next;
            }
            if self.0.options.stream_appends && st.supports_appends == Some(true) {
                st.have.shift_remove("live");
            }
            // Do not abort an in-flight quick wake check when the watched chat set already matches:
            // it completes immediately with the page deltas and the following stream picks up `reply_chats`.
            (watch_changed || kept_changed || st.wake_check.is_none()).then(|| st.poll.clone()).flatten()
        };
        if let Some(poll) = poll {
            poll.cancel();
        }
    }

    /// Requests detailed reasoning for these chats even when reply text is whole/off.
    pub fn watch_reasoning(&self, chat_ids: &[String]) {
        let mut next: Vec<String> = Vec::new();
        for id in chat_ids {
            if !id.is_empty() && js::len(id) <= 128 && !next.contains(id) {
                next.push(id.clone());
            }
        }
        next.sort_by(|a, b| utf16_order(a, b));
        next.truncate(4);
        let poll = {
            let mut st = self.lock();
            if next == st.reasoning_watching {
                return;
            }
            st.reasoning_watching = next;
            st.poll.clone()
        };
        if let Some(poll) = poll {
            poll.cancel();
        }
    }

    /// The choice behind `text_streaming` changed: a waiting sync that asked otherwise asks again.
    pub fn text_streaming_changed(&self) {
        let (session, sent, poll) = {
            let st = self.lock();
            (st.session.clone(), st.sent_mode, st.poll.clone())
        };
        if let (Some(session), Some(poll)) = (session, poll)
            && self.text_for(&session) != sent
        {
            poll.cancel();
        }
    }

    fn text_for(&self, session: &Session) -> TextMode {
        self.0.options.text_streaming.as_ref().map_or(TextMode::Live, |choose| choose(session.route()))
    }

    fn set_route(&self, route: Option<LinkRoute>) {
        {
            let mut st = self.lock();
            if st.route == route {
                return;
            }
            st.route = route;
            if route == Some(LinkRoute::Direct) {
                st.probe_delay = self.0.probe_ms;
            }
        }
        self.schedule_probe();
        if let Some(callback) = &self.0.options.on_route {
            callback(route);
        }
    }

    /// Sets the session and reports how it connects.
    fn use_session(&self, session: Option<Arc<Session>>) {
        let same = |held: &Arc<Session>| session.as_ref().is_some_and(|new| Arc::ptr_eq(held, new));
        let (poll, end_push, close_peer) = {
            let st = self.lock();
            // A concurrent call can renew the session while the old follow is still waiting.
            let abort = st.session.as_ref().is_some_and(|held| !same(held));
            let end = st.base_follow.as_ref().is_some_and(|follow| !same(&follow.session));
            let close =
                st.active_peer.as_ref().is_some_and(|active| !same(&active.session)) || st.peer_negotiating.as_ref().is_some_and(|(held, _, _)| !same(held));
            (abort.then(|| st.poll.clone()).flatten(), end, close)
        };
        if let Some(poll) = poll {
            poll.cancel();
        }
        if end_push {
            self.end_push();
        }
        if close_peer {
            self.close_peer("session-change");
        }
        let route = session.as_ref().map(|session| session.route());
        self.lock().session = session;
        self.set_route(route);
        self.sync_transport();
    }

    fn schedule_probe(&self) {
        let mut st = self.lock();
        if let Some(task) = st.probe_task.take() {
            task.abort();
        }
        let probing_now = match (&st.probing, &st.session) {
            (Some((probing, _)), Some(session)) => Arc::ptr_eq(probing, session),
            _ => false,
        };
        if st.running && !st.resting && st.route == Some(LinkRoute::Relay) && !probing_now {
            let delay = st.probe_delay;
            let client = self.clone();
            st.probe_task = Some(tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(delay)).await;
                client.lock().probe_task = None;
                client.probe_direct(true).await;
            }));
        }
    }

    /// Keep following over the relay until a direct session opens. A public hello alone is not proof
    /// that the path works. Calls already in flight finish on their original session.
    pub async fn probe_direct(&self, back_off: bool) -> bool {
        let (seen, probe) = {
            let mut st = self.lock();
            let seen = st.session.clone();
            // Shortcuts open a session for individual calls without starting a background follow.
            let Some(seen) = seen else { return false };
            let probing_same = st.probing.as_ref().is_some_and(|(held, _)| Arc::ptr_eq(held, &seen));
            if st.lifetime.is_none() || (back_off && !st.running) || st.resting || probing_same || seen.route() != LinkRoute::Relay {
                return false;
            }
            let cancel = CancellationToken::new();
            st.probing = Some((seen.clone(), cancel.clone()));
            if let Some(task) = st.probe_task.take() {
                task.abort();
            }
            // Keep this wait if a direct hello answers but the next session still needs the relay.
            if back_off {
                st.probe_delay = (st.probe_delay * 2).min(self.0.probe_max_ms);
            }
            (seen, cancel)
        };
        let current = |client: &Self| {
            let st = client.lock();
            !probe.is_cancelled()
                && st.probing.as_ref().is_some_and(|(held, _)| Arc::ptr_eq(held, &seen))
                && st.session.as_ref().is_some_and(|held| Arc::ptr_eq(held, &seen))
                && st.opening.is_none()
        };
        let outcome: bool = async {
            let (saved, expect) = {
                let st = self.lock();
                (st.pairing.hosts.clone(), Expect { server_id: Some(st.pairing.server_id.clone()), server_key: Some(st.pairing.server_key.clone()) })
            };
            let saved_direct: Vec<String> = saved.into_iter().filter(|host| !is_relay_host(host)).collect();
            let direct = self.trusted(&saved_direct);
            if direct.is_empty() || self.active_peer_busy() {
                return false;
            }
            let started = now_ms();
            let Ok(found) = find_host(self.0.options.fetch.as_ref(), &direct, &expect, Some(PROBE_HELLO_MS), 8000, Some(&probe)).await else { return false };
            if !current(self) {
                return false;
            }
            let Ok(candidate) = self.handshake(&found.host, 4000, Some(&probe)).await else { return false };
            if !current(self) || self.active_peer_busy() {
                return false;
            }
            // A healthy relay beats a badly degraded direct route. During recovery, take any working path.
            {
                let st = self.lock();
                if back_off
                    && self.0.direct_waiters.load(Ordering::Relaxed) == 0
                    && st.wake_check.is_none()
                    && let Some(open) = st.relay_open_ms
                    && now_ms() - started > 500.max(2 * open)
                {
                    return false;
                }
            }
            self.adopt(candidate);
            self.0.wake_up.notify_waiters();
            true
        }
        .await;
        {
            let mut st = self.lock();
            let mine = st.probing.as_ref().is_some_and(|(held, _)| Arc::ptr_eq(held, &seen));
            if mine {
                st.probing = None;
                let again = st.running && st.session.as_ref().is_some_and(|held| Arc::ptr_eq(held, &seen)) && !st.resting;
                drop(st);
                if again {
                    self.schedule_probe();
                }
            }
        }
        self.wake_uploads();
        outcome
    }

    fn active_peer_busy(&self) -> bool {
        self.lock().active_peer.as_ref().is_some_and(|active| active.peer.has_active_calls())
    }

    fn set_state(&self, next: LinkState) {
        {
            let mut st = self.lock();
            if st.state == next {
                return;
            }
            st.state = next;
        }
        if next == LinkState::Revoked {
            self.wake_uploads();
        }
        (self.0.options.on_state)(next);
    }

    fn cancel_follow_open(&self) {
        // An explicit call (including a background upload) can share the follow's handshake.
        let cancel = {
            let mut st = self.lock();
            if st.opening.as_ref().is_some_and(|opening| !opening.for_call) { st.opening.take().map(|opening| opening.cancel) } else { None }
        };
        if let Some(cancel) = cancel {
            cancel.cancel();
        }
    }
}

impl LinkClient {
    /// The direct addresses that have not just failed to open a session.
    fn trusted(&self, direct: &[String]) -> Vec<String> {
        let mut st = self.lock();
        let now = now_ms();
        st.distrusted.retain(|_, until| *until > now);
        direct.iter().filter(|host| !st.distrusted.contains_key(*host)).cloned().collect()
    }

    async fn open_session(&self, for_call: bool) -> Result<Arc<Session>, Failure> {
        let mut result = {
            let mut st = self.lock();
            // A stopped client opens nothing more: the device has moved on to another computer, or to none.
            let Some(lifetime) = st.lifetime else { return Err(offline(OFFLINE)) };
            if let Some(session) = &st.session {
                return Ok(session.clone());
            }
            if let Some(opening) = &mut st.opening {
                if for_call {
                    opening.for_call = true;
                }
                opening.result.clone()
            } else {
                st.openings += 1;
                let id = st.openings;
                let cancel = CancellationToken::new();
                let (send, receive) = watch::channel(None);
                st.opening = Some(Opening { id, result: receive.clone(), cancel: cancel.clone(), for_call });
                let client = self.clone();
                tokio::spawn(async move {
                    let outcome = client.open_inner(lifetime, &cancel, for_call).await;
                    cancel.cancel();
                    {
                        let mut st = client.lock();
                        if st.opening.as_ref().is_some_and(|opening| opening.id == id) {
                            st.opening = None;
                        }
                    }
                    let _ = send.send(Some(outcome));
                });
                receive
            }
        };
        let done = result.wait_for(Option::is_some).await.map_err(|_| offline(OFFLINE))?;
        done.clone().unwrap_or_else(|| Err(offline(OFFLINE)))
    }

    async fn open_inner(&self, lifetime: u64, cancel: &CancellationToken, for_call: bool) -> Result<Arc<Session>, Failure> {
        let hosts = self.lock().pairing.hosts.clone();
        let relays: Vec<String> = hosts.iter().filter(|entry| is_relay_host(entry)).cloned().collect();
        // With a relay to fall back on, an address that let the device down a moment ago is left out.
        // When the relay was the last route that worked (it is saved first), it goes first here too,
        // so find_host asks it at once while the direct addresses still race.
        let saved_direct: Vec<String> = hosts.iter().filter(|entry| !is_relay_host(entry)).cloned().collect();
        let direct_hosts = self.trusted(&saved_direct);
        let direct_list = if relays.is_empty() { hosts.clone() } else { direct_hosts.clone() };
        let has_fallback = !relays.is_empty();
        let candidate = if relays.is_empty() {
            self.connect_route(direct_list, cancel, false).await?
        } else if direct_hosts.is_empty() {
            self.connect_route(relays, cancel, false).await?
        } else {
            let delay = if hosts.first().is_some_and(|first| is_relay_host(first)) { 0 } else { RELAY_HEAD_START_MS }
                + if for_call { 0 } else { self.0.options.hedge_offset_ms.unwrap_or(0) };
            let (a, b) = (self.clone(), self.clone());
            let (direct_cancel, relay_cancel) = (cancel.clone(), cancel.clone());
            let direct: BoxFut<'_, Result<Candidate, Failure>> = Box::pin(async move { a.connect_route(direct_list, &direct_cancel, has_fallback).await });
            race_routes(direct, move || Box::pin(async move { b.connect_route(relays, &relay_cancel, false).await }), delay, cancel).await?
        };
        let wanted = !cancel.is_cancelled() && self.lock().lifetime == Some(lifetime);
        let session = candidate.session.clone();
        if wanted {
            self.adopt(candidate);
        }
        Ok(session)
    }

    async fn connect_route(&self, hosts: Vec<String>, cancel: &CancellationToken, has_fallback: bool) -> Result<Candidate, Failure> {
        let lifetime = self.lock().lifetime;
        let started = now_ms();
        let expect = {
            let st = self.lock();
            Expect { server_id: Some(st.pairing.server_id.clone()), server_key: Some(st.pairing.server_key.clone()) }
        };
        let found = find_host(self.0.options.fetch.as_ref(), &hosts, &expect, has_fallback.then_some(1500), 8000, Some(cancel)).await?;
        if cancel.is_cancelled() {
            return Err(Failure::transport("The connection was cancelled"));
        }
        match self.handshake(&found.host, if has_fallback { 4000 } else { 10_000 }, Some(cancel)).await {
            Ok(candidate) => {
                if !cancel.is_cancelled() && self.lock().lifetime == lifetime && is_relay_host(&found.host) {
                    self.lock().relay_open_ms = Some((now_ms() - started).max(0));
                }
                Ok(candidate)
            }
            Err(error) => {
                if has_fallback && !cancel.is_cancelled() && self.lock().lifetime == lifetime && !error.is_revoked() {
                    self.lock().distrusted.insert(found.host.clone(), now_ms() + DISTRUST_MS);
                }
                Err(error)
            }
        }
    }

    fn hedge_wake(&self, session: &Arc<Session>, started: i64, poll: &CancellationToken) -> Option<CancelOnDrop> {
        let relays: Vec<String> = self.lock().pairing.hosts.iter().filter(|host| is_relay_host(host)).cloned().collect();
        if is_relay_host(&session.host) || relays.is_empty() {
            return None;
        }
        let controller = poll.child_token();
        let (client, session, cancel) = (self.clone(), session.clone(), controller.clone());
        let delay = (started + RELAY_HEAD_START_MS as i64 + self.0.options.hedge_offset_ms.unwrap_or(0) as i64 - now_ms()).max(0) as u64;
        tokio::spawn(async move {
            tokio::select! {
                () = cancel.cancelled() => return,
                () = tokio::time::sleep(Duration::from_millis(delay)) => {}
            }
            // Only the active sync can declare the host unreachable.
            if let Ok(candidate) = client.connect_route(relays, &cancel, false).await {
                let wanted = {
                    let st = client.lock();
                    !cancel.is_cancelled() && st.session.as_ref().is_some_and(|held| Arc::ptr_eq(held, &session)) && st.wake_check.is_some()
                };
                if wanted {
                    client.adopt(candidate);
                }
            }
        });
        Some(CancelOnDrop(controller))
    }

    /// Authentication has no side effects until the caller confirms the connection is still wanted.
    async fn handshake(&self, host: &str, timeout: u64, outer: Option<&CancellationToken>) -> Result<Candidate, Failure> {
        let (server_id, name, device_id) = {
            let st = self.lock();
            (st.pairing.server_id.clone(), st.pairing.name.clone(), st.pairing.device_id.clone())
        };
        let keys = new_keys()?;
        let nonce = bk_link::crypto::random::<16>().map_err(|_| Failure::transport("No secure random numbers are available"))?;
        let eph = b64u(&keys.public);
        let sealed = boxed(&self.0.device_key, &json!({"eph": eph, "nonce": b64u(&nonce)}), &format!("session:{server_id}"))?;
        let body = json!({"device": device_id, "eph": eph, "box": sealed}).to_string().into_bytes();
        let device_key = self.0.device_key;
        let fetch = self.0.options.fetch.clone();
        let url = url_of(host, "session");
        let reply = timed(timeout, outer, |cancel, _| async move {
            let response = fetch.send(Request::post(url, body, cancel)).await?;
            let answer = response.json().ok_or_else(|| Failure::transport("The computer's answer was not JSON"))?;
            let error = answer.get("error").and_then(Value::as_str);
            if response.status == 403 && error == Some("unknown_device") {
                return Err(LinkError::new(ErrorCode::Revoked, format!("This phone was removed from {name}.")).into());
            }
            if response.status == 403 && error == Some("profile_revoked") {
                return Err(LinkError::new(ErrorCode::Revoked, format!("This profile device is no longer active on {name}.")).into());
            }
            let Some(sealed) = answer.get("box").and_then(Value::as_str).filter(|text| response.ok && !text.is_empty()) else {
                return Err(LinkError::new(ErrorCode::Protocol, "Your computer refused the connection.").into());
            };
            Ok(unbox(&device_key, sealed, &format!("session-ok:{server_id}"))?)
        })
        .await?;
        let text = |key: &str| reply.get(key).and_then(Value::as_str).map(str::to_owned);
        let (Some(id), Some(their_eph), Some(their_nonce), Some(epoch)) = (text("session"), text("eph"), text("nonce"), text("epoch")) else {
            return Err(LinkError::new(ErrorCode::Protocol, "Your computer refused the connection.").into());
        };
        let mut salt = nonce.to_vec();
        salt.extend(unb64u(&their_nonce)?);
        let mut joined = agree(&keys.secret_bytes(), &their_eph)?.to_vec();
        joined.extend_from_slice(&self.0.device_key);
        let master = hkdf32(&joined, &salt, INFO_SESSION);
        let offsets = reply.get("uploadOffsets") == Some(&Value::Bool(true));
        let session = Session {
            id,
            to_host: hkdf32(&master, &salt, INFO_TO_HOST),
            to_phone: hkdf32(&master, &salt, INFO_TO_PHONE),
            seq: AtomicU64::new(0),
            push_counter: AtomicU64::new(0),
            host: host.to_owned(),
            upload_offsets: offsets,
            direct_uploads: reply.get("directUploads") == Some(&Value::Bool(true)) && offsets,
        };
        let hosts = reply.get("hosts").and_then(Value::as_array).map(|list| list.iter().filter_map(|host| host.as_str().map(str::to_owned)).collect());
        Ok(Candidate { session: Arc::new(session), epoch, hosts })
    }

    fn adopt(&self, candidate: Candidate) {
        {
            let mut st = self.lock();
            if candidate.epoch != st.epoch {
                st.epoch = candidate.epoch.clone();
                st.drop_baselines();
                st.supports_appends = None;
                st.supports_reasoning = None;
                st.supports_step_deltas = None;
                st.supports_summary_deltas = None;
                st.supports_chat_deltas = None;
                st.supports_chat_page_deltas = None;
                st.supports_push = false;
                st.supports_stream = false;
                st.supports_peer = false;
                st.supports_chunks = None;
                st.supports_text_versions = false;
            }
        }
        self.use_session(Some(candidate.session.clone()));
        let Some(fresh) = candidate.hosts else { return };
        let changed = {
            let mut st = self.lock();
            if !st.session.as_ref().is_some_and(|held| Arc::ptr_eq(held, &candidate.session)) {
                return;
            }
            let hosts = merge_hosts(&candidate.session.host, Some(&fresh), &st.pairing.hosts, 8);
            if hosts == st.pairing.hosts {
                None
            } else {
                st.pairing.hosts = hosts.clone();
                Some(hosts)
            }
        };
        if let (Some(hosts), Some(callback)) = (changed, &self.0.options.on_hosts) {
            callback(hosts);
        }
    }
}

impl LinkClient {
    /// One sealed call on `session`: seals it, sends it on the session's wire (or the peer's), reads and
    /// opens the answer. A follow gets its pushed parts through `sync`.
    #[allow(clippy::too_many_arguments)]
    async fn request(
        &self,
        method: &str,
        args: Vec<Value>,
        timeout: u64,
        cancel: Option<&CancellationToken>,
        session: &Arc<Session>,
        sync: Option<Arc<SyncAttempt>>,
        force_base: bool,
        candidate: Option<Arc<dyn PeerChannel>>,
    ) -> Result<Value, Failure> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(Failure::Cancelled);
        }
        let direct_only = method == "link.upload"
            && args.first().and_then(|part| part.get("totalBytes")).and_then(Value::as_f64).is_some_and(|total| total > RELAY_FILE_BYTES as f64);
        if direct_only && !session.direct_uploads {
            return Err(LinkError::new(ErrorCode::Remote, UPDATE_UPLOAD_HOST).into());
        }
        let seq = session.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let sealed = seal(&session.to_host, &seq_nonce(seq), json!({"m": method, "a": args}).to_string().as_bytes(), &format!("rpc:{}", session.id));
        let mut wire = seq_bytes(seq).to_vec();
        wire.extend(sealed);
        let peer = match &sync {
            Some(sync) => sync.peer.lock().clone(),
            None => candidate.clone().or_else(|| if force_base || is_base_only_method(method) { None } else { self.lock().peer_for(session) }),
        };
        let on_news = sync.as_ref().and_then(|sync| sync.on_news.lock().clone());
        let client = self.clone();
        let session_for_run = session.clone();
        let method_owned = method.to_owned();
        let body = timed(timeout, cancel, |inner, renew| async move {
            let session = session_for_run;
            let on_part: Option<PartSink> = on_news.map(|on_news| {
                let (client, session, inner, first) = (client.clone(), session.clone(), inner.clone(), Arc::new(AtomicBool::new(true)));
                let sink: PartSink = Arc::new(move |part: &[u8]| {
                    if inner.is_cancelled() || !client.lock().session.as_ref().is_some_and(|held| Arc::ptr_eq(held, &session)) {
                        return Ok(());
                    }
                    if part.len() < 24 {
                        return Err(Failure::Retry);
                    }
                    let counter = u64::from_be_bytes([part[0], part[1], part[2], part[3], part[4], part[5], part[6], part[7]]);
                    let held = session.push_counter.load(Ordering::SeqCst);
                    let is_first = first.load(Ordering::SeqCst);
                    if counter > 9_007_199_254_740_991 || counter <= held || (!is_first && counter != held + 1) {
                        return Err(Failure::Retry);
                    }
                    let aad = format!("push:{}:{}:{}", session.id, seq, if is_first { "first" } else { "more" });
                    let news = open(&session.to_phone, &push_nonce(counter), &part[8..], &aad)
                        .ok()
                        .and_then(|plain| serde_json::from_slice::<Value>(&plain).ok())
                        .and_then(SyncNews::from_json)
                        .ok_or(Failure::Retry)?;
                    session.push_counter.store(counter, Ordering::SeqCst);
                    first.store(false, Ordering::SeqCst);
                    renew.now();
                    on_news(news)
                });
                sink
            });
            let send_base = || {
                let (client, session, inner, on_part, sync, wire) =
                    (client.clone(), session.clone(), inner.clone(), on_part.clone(), sync.clone(), wire.clone());
                let method = method_owned.clone();
                async move {
                    // The same relay session can carry a verified peer. Guard both normal dispatch and
                    // fallback after the peer declines a request, before any bytes reach the base socket.
                    if direct_only && is_relay_host(&session.host) {
                        return Err(offline(DIRECT_REQUIRED));
                    }
                    if let Some(sync) = sync.as_ref().filter(|sync| sync.on_news.lock().is_some()) {
                        client.lock().base_follow = Some(sync.clone());
                    }
                    let mut request = Request { method: Method::Post, url: url_of(&session.host, "rpc"), headers: vec![], body: wire, cancel: inner, on_part };
                    request.headers.push(("content-type".into(), "application/octet-stream".into()));
                    request.headers.push(("x-botkins-session".into(), session.id.clone()));
                    if is_relay_host(&session.host) && matches!(method.as_str(), "link.screen.frame" | "link.screen.video.read" | "artifacts.thumbnail") {
                        request.headers.push(("x-botkins-priority".into(), "screen".into()));
                    }
                    client.0.options.fetch.send(request).await
                }
            };
            let response: Response = match peer {
                Some(peer) => match peer.request(&session.id, &wire, &inner, on_part.clone()).await {
                    Ok(response) => response,
                    Err(error) => {
                        if !peer.is_open() {
                            client.handle_peer_drop(&peer);
                        }
                        if !error.before_send || candidate.is_some() || inner.is_cancelled() {
                            return Err(Failure::Peer { before_send: error.before_send });
                        }
                        // The peer declined this request before enqueueing it. Keep the channel for its other calls.
                        if let Some(sync) = &sync {
                            *sync.peer.lock() = None;
                            if sync.on_news.lock().is_some()
                                && let Some(drained) = error.drained
                            {
                                // Restart only this follow, never the writes ahead of it or a newer watch.
                                let (client, sync, peer, session, inner) = (client.clone(), sync.clone(), peer.clone(), session.clone(), inner.clone());
                                tokio::spawn(async move {
                                    drained.await;
                                    let still = {
                                        let st = client.lock();
                                        !inner.is_cancelled()
                                            && st.base_follow.as_ref().is_some_and(|held| Arc::ptr_eq(held, &sync))
                                            && st.peer_for(&session).is_some_and(|open| Arc::ptr_eq(&open, &peer))
                                    };
                                    if still {
                                        client.end_push();
                                        client.abort_poll();
                                    }
                                });
                            }
                        }
                        send_base().await?
                    }
                },
                None => send_base().await?,
            };
            // Only a caller that still owns this request can retire its session.
            if response.status == 401 {
                return Err(Failure::SessionExpired);
            }
            if response.status == 403 && response.json().is_some_and(|denial| denial.get("error").and_then(Value::as_str) == Some("profile_revoked")) {
                return Err(LinkError::new(ErrorCode::Revoked, "This profile device is no longer active.").into());
            }
            if !response.ok {
                return Err(LinkError::new(ErrorCode::Protocol, format!("Your computer couldn't read that ({}).", response.status)).into());
            }
            Ok(response.body)
        })
        .await?;
        let plain = open(&session.to_phone, &seq_nonce(seq), &body, &format!("ok:{}", session.id))
            .map_err(|_| Failure::transport("The computer's answer could not be opened"))?;
        let mut answer: Value = serde_json::from_slice(&plain).map_err(|_| Failure::transport("The computer's answer could not be read"))?;
        if let Some(error) = answer.get("e").filter(|error| !error.is_null() && error.as_bool() != Some(false)) {
            let message = error.get("message").and_then(Value::as_str).unwrap_or("undefined").to_owned();
            return Err(LinkError::new(ErrorCode::Remote, message).into());
        }
        Ok(answer.get_mut("r").map(Value::take).unwrap_or(Value::Null))
    }

    /// One of the computer's calls. An error with code `Remote` carries the computer's own message.
    pub async fn call(&self, method: &str, args: Vec<Value>) -> Result<Value, LinkError> {
        self.call_with_signal(method, None, args).await
    }

    /// A call that its owner can cancel.
    ///
    /// A request that went out is not sent again unless it is a read that may be repeated
    /// ([`REPLAYABLE_READS`]) or a numbered part of an upload; when its answer is lost the caller is told
    /// the action may have gone through.
    pub async fn call_with_signal(&self, method: &str, cancel: Option<&CancellationToken>, args: Vec<Value>) -> Result<Value, LinkError> {
        let lifetime = self.lock().lifetime;
        let replayable = REPLAYABLE_READS.contains(&method);
        let numbered =
            method == "link.upload" && args.first().and_then(|part| part.get("offset")).and_then(Value::as_f64).is_some_and(|offset| offset.fract() == 0.0);
        // Don't commit a new action to a suspect socket while its replacement is opening.
        let ready = {
            let st = self.lock();
            match &st.wake_check {
                Some(check) if st.session.is_some() && st.running && !replayable => Some(check.ready.subscribe()),
                _ => None,
            }
        };
        if let Some(mut ready) = ready {
            let waited = timed(self.0.options.wake_ms.unwrap_or(4000), cancel, |_, _| async move {
                let verified = ready.wait_for(Option::is_some).await.map_err(|_| Failure::Retry)?;
                if *verified == Some(true) { Ok(()) } else { Err(Failure::Retry) }
            })
            .await;
            if waited.is_err() {
                return Err(LinkError::new(ErrorCode::Offline, "The connection wasn't ready. Your action wasn't sent."));
            }
            let st = self.lock();
            if st.lifetime != lifetime || st.state == LinkState::Revoked {
                return Err(LinkError::new(ErrorCode::Offline, "The connection changed. Your action wasn't sent."));
            }
        }
        let mut retried_transport = false;
        let mut attempt = 0;
        loop {
            let mut session: Option<Arc<Session>> = None;
            let result: Result<Value, Failure> = async {
                if cancel.is_some_and(CancellationToken::is_cancelled) {
                    return Err(Failure::Cancelled);
                }
                let opened = self.open_session(true).await?;
                session = Some(opened.clone());
                if numbered && !opened.upload_offsets {
                    return Err(LinkError::new(ErrorCode::Remote, "The computer changed. Send the file again.").into());
                }
                let timeout = if method == "cloneProjectRepository" { 300_000 } else { 60_000 };
                self.request(method, args.clone(), timeout, cancel, &opened, None, attempt > 0, None).await
            }
            .await;
            let error = match result {
                Ok(value) => return Ok(value),
                Err(Failure::Link(error)) => return Err(error),
                Err(error) => error,
            };
            if !cancel.is_some_and(CancellationToken::is_cancelled) {
                let can_retry = self.lock().lifetime == lifetime && attempt < 2;
                let current = |client: &Self| match (&session, &client.lock().session) {
                    (Some(mine), Some(held)) => Arc::ptr_eq(mine, held),
                    _ => false,
                };
                match &error {
                    // The peer channel dropped; keep the underlying relay session intact and retry only if safe.
                    Failure::Peer { before_send } => {
                        if (*before_send || replayable || numbered) && can_retry {
                            attempt += 1;
                            continue;
                        }
                        return Err(LinkError::new(ErrorCode::Offline, LOST_REPLY));
                    }
                    Failure::SessionExpired => {
                        if current(self) {
                            self.use_session(None);
                        }
                        // The host refused the session before dispatch.
                        if can_retry {
                            attempt += 1;
                            continue;
                        }
                    }
                    _ if session.is_some() => {
                        if current(self) {
                            self.use_session(None);
                        }
                        if !replayable && !numbered {
                            return Err(LinkError::new(ErrorCode::Offline, LOST_REPLY));
                        }
                        if !retried_transport && can_retry {
                            retried_transport = true;
                            attempt += 1;
                            continue;
                        }
                    }
                    _ => {}
                }
            }
            return Err(LinkError::new(ErrorCode::Offline, OFFLINE));
        }
    }

    /// Sends a file in parts. Files over 25 MB need a direct or peer connection and are kept through a
    /// reconnect: the part that was not acknowledged is sent again with the same offset.
    pub async fn upload_file(&self, source: Arc<dyn UploadSource>) -> Result<Value, Failure> {
        let cancel = source.cancel().cloned();
        let lifetime = self.lock().lifetime;
        let large = source.size() > RELAY_FILE_BYTES;
        let check = {
            let (client, cancel) = (self.clone(), cancel.clone());
            move || -> Result<(), Failure> {
                if cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
                    return Err(Failure::Cancelled);
                }
                let st = client.lock();
                if lifetime.is_none() || st.lifetime != lifetime || st.state == LinkState::Revoked {
                    return Err(offline("The computer changed. Attach the file again."));
                }
                Ok(())
            }
        };
        check()?;
        if large {
            let session = self.open_session(true).await?;
            check()?;
            if !session.direct_uploads {
                return Err(LinkError::new(ErrorCode::Remote, UPDATE_UPLOAD_HOST).into());
            }
            if is_relay_host(&session.host) && self.lock().peer_for(&session).is_none() {
                // Join any existing probe or peer negotiation. Cancelling this upload must not
                // cancel the connection another call is waiting for.
                let probe = self.clone();
                tokio::spawn(async move {
                    probe.probe_direct(false).await;
                });
                self.wait_for_direct(cancel.as_ref(), Some(&session)).await;
                check()?;
                if !matches!(self.transport(), Some(LinkTransport::Direct | LinkTransport::Peer)) {
                    return Err(LinkError::new(ErrorCode::Remote, DIRECT_REQUIRED).into());
                }
            }
        }
        // A dropped network can lose the cancellation too. The host also expires stale partials.
        let canceller = (large && cancel.is_some()).then(|| {
            let (client, cancel, id) = (self.clone(), cancel.clone().unwrap_or_default(), source.upload_id().to_owned());
            tokio::spawn(async move {
                cancel.cancelled().await;
                let usable = {
                    let st = client.lock();
                    st.session.as_ref().is_some_and(|session| session.direct_uploads) && st.lifetime == lifetime && st.state != LinkState::Revoked
                };
                if usable {
                    let _ = client.call("link.upload", vec![json!({"cancelUploadId": id})]).await;
                }
            })
        });
        let transport = {
            let client = self.clone();
            move || client.transport()
        };
        let pressure = {
            let client = self.clone();
            move || client.0.options.fetch.pressure().level
        };
        let sender = {
            let (client, source, check, cancel) = (self.clone(), source.clone(), check.clone(), cancel.clone());
            move |part: Value| -> BoxFut<'static, Result<Value, Failure>> {
                let (client, source, check, cancel) = (client.clone(), source.clone(), check.clone(), cancel.clone());
                Box::pin(async move {
                    let mut backoff: u64 = 100;
                    loop {
                        check()?;
                        if large && !matches!(client.transport(), Some(LinkTransport::Direct | LinkTransport::Peer)) {
                            // A one-shot shortcut normally has no follow. It needs the same reconnect events
                            // while paused; the shortcut owns and stops its client when it finishes.
                            if !client.lock().running {
                                client.start(false);
                            }
                            source.on_paused(true);
                            client.wait_for_direct(cancel.as_ref(), None).await;
                            check()?;
                            source.on_paused(false);
                            continue;
                        }
                        match client.call_with_signal("link.upload", cancel.as_ref(), vec![part.clone()]).await {
                            Ok(result) => {
                                check()?;
                                return Ok(result);
                            }
                            Err(error) => {
                                check()?;
                                // Large transfers always have a stable first-part id or an acknowledged offset.
                                // Keep that exact part through a reconnect; never replay a legacy append.
                                if !large || error.code != ErrorCode::Offline {
                                    return Err(error.into());
                                }
                                if matches!(client.transport(), Some(LinkTransport::Direct | LinkTransport::Peer)) {
                                    pause_transfer(backoff, cancel.as_ref()).await;
                                    backoff = (backoff * 2).min(2000);
                                }
                            }
                        }
                    }
                })
            }
        };
        let outcome = stream_upload(source.as_ref(), &transport, &pressure, &sender).await;
        if let Some(canceller) = canceller {
            canceller.abort();
        }
        outcome
    }
}

type StagedPages = Vec<(String, Option<(i64, Value)>)>;

fn base_of(wire: &Value) -> Option<i64> {
    wire.get("base").and_then(Value::as_i64)
}

impl State {
    /// The chat list as rows by id ("chat-summary-deltas-v1"). A patch applies to the rows held at the
    /// version it names; any other base asks again from nothing. When only a chat's context changed the
    /// computer sends no list, and the rows held are the ones at the new version.
    fn expand_chat_summaries(&mut self, parts: &mut Map<String, Value>, versions: &Versions) -> Result<(), Failure> {
        if !parts.contains_key("chats") {
            match versions_get(versions, "chats") {
                None => self.chat_base = None,
                Some(version) => {
                    if let Some((held, rows)) = &self.chat_base
                        && Some(*held) == versions_get(&self.have, "chats")
                    {
                        self.chat_base = Some((version, rows.clone()));
                    }
                }
            }
            return Ok(());
        }
        let wire = parts["chats"].clone();
        let rows = if let Value::Array(rows) = wire {
            rows
        } else {
            let fits = wire.get("patch").and_then(Value::as_str) == Some("chats")
                && self.chat_base.as_ref().is_some_and(|(held, _)| Some(*held) == base_of(&wire) && versions_get(&self.have, "chats") == base_of(&wire));
            if !fits {
                return self.retry_run_sync();
            }
            let Some(rows) = self.chat_base.as_ref().and_then(|(_, rows)| patched_rows(rows, &wire)) else { return self.retry_run_sync() };
            parts.insert("chats".into(), Value::Array(rows.clone()));
            rows
        };
        self.chat_base = Some((versions_get(versions, "chats").unwrap_or(0), rows));
        Ok(())
    }

    fn expand_run_summaries(&mut self, parts: &mut Map<String, Value>, versions: &Versions) -> Result<(), Failure> {
        let Some(wire) = parts.get("runs").cloned() else { return Ok(()) };
        let rows = if let Value::Array(rows) = wire {
            rows
        } else {
            let fits = wire.get("patch").and_then(Value::as_str) == Some("summaries")
                && self.summary_base.as_ref().is_some_and(|(held, _)| Some(*held) == base_of(&wire) && versions_get(&self.have, "runs") == base_of(&wire));
            if !fits {
                return self.retry_run_sync();
            }
            let Some(rows) = self.summary_base.as_ref().and_then(|(_, rows)| patched_rows(rows, &wire)) else { return self.retry_run_sync() };
            parts.insert("runs".into(), Value::Array(rows.clone()));
            rows
        };
        self.summary_base = Some((versions_get(versions, "runs").unwrap_or(0), rows));
        Ok(())
    }

    fn expand_run_steps(&mut self, parts: &mut Map<String, Value>, versions: &Versions) -> Result<(), Failure> {
        let names: Vec<String> = parts.keys().filter(|name| name.starts_with("run:")).cloned().collect();
        for name in names {
            let chat = name[4..].to_owned();
            let wire = parts[&name].clone();
            let run = if wire.get("patch").and_then(Value::as_str) == Some("steps") {
                let base = self.run_bases.get(&chat);
                let patched = base
                    .filter(|(held, _)| versions_get(&self.have, &name) == base_of(&wire) && Some(*held) == base_of(&wire))
                    .and_then(|(_, run)| patched_run(run, &wire));
                let Some(run) = patched else { return self.retry_run_sync() };
                parts.insert(name.clone(), run.clone());
                run
            } else {
                wire
            };
            if run.get("status").and_then(Value::as_str) == Some("Working") && run.get("steps").is_some_and(Value::is_array) {
                self.run_bases.insert(chat, (versions_get(versions, &name).unwrap_or(0), run));
            } else {
                self.run_bases.remove(&chat);
            }
        }
        Ok(())
    }

    /// Expands incoming chat page patches ("chat-page-deltas-v1") against `acked` and returns staged
    /// baseline updates to commit only after the owner has taken the parts.
    fn expand_chat_pages(
        &mut self,
        parts: &mut Map<String, Value>,
        versions: &Versions,
        acked: &Versions,
        watching: &[String],
    ) -> Result<StagedPages, Failure> {
        let mut staged: StagedPages = Vec::new();
        let names: Vec<String> = parts.keys().filter(|name| name.starts_with("chat:")).cloned().collect();
        for name in names {
            let chat = name[5..].to_owned();
            let value = parts[&name].clone();
            if value.is_null() {
                staged.push((chat, None));
                continue;
            }
            let detail = if value.get("patch").and_then(Value::as_str) == Some("chat") {
                let base = self.page_base(&chat);
                let patched = base
                    .filter(|(_, held, _)| versions_get(acked, &name) == base_of(&value) && Some(*held) == base_of(&value))
                    .and_then(|(_, _, detail)| patched_chat_page(detail, &value));
                let Some(detail) = patched else { return self.retry_run_sync() };
                parts.insert(name.clone(), detail.clone());
                detail
            } else {
                value
            };
            if let Some(version) = versions_get(versions, &name) {
                staged.push((chat, Some((version, detail))));
            }
        }
        // Zero-change re-watch: the computer moved the page's version without sending bytes.
        for chat in watching.iter().take(4) {
            let key = format!("chat:{chat}");
            if parts.contains_key(&key) {
                continue;
            }
            let version = versions_get(versions, &key);
            if let (Some(version), Some((_, held, detail))) = (version, self.page_base(chat))
                && version != *held
                && versions_get(acked, &key) == Some(*held)
            {
                staged.push((chat.clone(), Some((version, detail.clone()))));
            }
        }
        Ok(staged)
    }

    fn expand_reasoning(&mut self, parts: &mut Map<String, Value>) -> Result<(), Failure> {
        if let Some(capabilities) = caps(parts) {
            self.supports_reasoning = Some(capabilities.iter().any(|name| name == "reasoning-appends-v1"));
        }
        let names: Vec<String> = parts.keys().filter(|name| name.starts_with("reasoning:")).cloned().collect();
        for name in names {
            let chat = name[10..].to_owned();
            let value = parts[&name].clone();
            let truthy = !value.is_null() && value.as_bool() != Some(false);
            if !truthy {
                self.reasonings.remove(&chat);
                continue;
            }
            let reset = value.get("reset").is_some_and(|reset| !reset.is_null() && reset.as_bool() != Some(false));
            let previous = self.reasonings.get(&chat);
            let same_run = previous.is_some_and(|held| Some(&held.run) == value.get("run"));
            if !reset && !same_run {
                self.have.shift_remove(&name);
                return Err(Failure::Retry);
            }
            let mut rows: Vec<(String, Value)> = Vec::new();
            if !reset
                && same_run
                && let Some(held) = previous
            {
                for item in &held.items {
                    rows.push((item.get("id").and_then(Value::as_str).unwrap_or("undefined").to_owned(), item.clone()));
                }
            }
            for id in value.get("remove").and_then(Value::as_array).into_iter().flatten() {
                let key = id.as_str().unwrap_or("undefined");
                rows.retain(|(held, _)| held != key);
            }
            for item in value.get("items").and_then(Value::as_array).into_iter().flatten() {
                let id = item.get("id").and_then(Value::as_str).unwrap_or("undefined").to_owned();
                let from = item.get("from").and_then(Value::as_u64).unwrap_or(0);
                let held = rows.iter().find(|(key, _)| *key == id).map(|(_, held)| held.clone());
                if from != 0 && held.as_ref().is_none_or(|held| js::len(held.get("text").and_then(Value::as_str).unwrap_or("")) as u64 != from) {
                    self.have = Map::new();
                    self.pending_resume = None;
                    self.has_live_sync = false;
                    self.texts.clear();
                    self.reasonings.clear();
                    return Err(Failure::Retry);
                }
                let add = item.get("add").and_then(Value::as_str).unwrap_or("");
                let text = if from == 0 {
                    add.to_owned()
                } else {
                    format!("{}{add}", held.as_ref().and_then(|held| held.get("text")).and_then(Value::as_str).unwrap_or(""))
                };
                let mut next = Map::new();
                next.insert("id".into(), json!(id));
                next.insert("text".into(), json!(text));
                if let Some(started) = item.get("started") {
                    next.insert("started".into(), started.clone());
                }
                if let Some(finished) = item.get("finished") {
                    next.insert("finished".into(), finished.clone());
                }
                if let Some(bot) = item.get("botId").filter(|bot| bot.as_str().is_some_and(|text| !text.is_empty())) {
                    next.insert("botId".into(), bot.clone());
                }
                match rows.iter().position(|(key, _)| *key == id) {
                    Some(at) => rows[at].1 = Value::Object(next),
                    None => rows.push((id, Value::Object(next))),
                }
            }
            let items: Vec<Value> = match value.get("order").and_then(Value::as_array) {
                Some(order) => {
                    order.iter().filter_map(|id| rows.iter().find(|(key, _)| key == id.as_str().unwrap_or("undefined")).map(|(_, row)| row.clone())).collect()
                }
                None => rows.into_iter().map(|(_, row)| row).collect(),
            };
            let run = value.get("run").cloned().unwrap_or(Value::Null);
            parts.insert(name, json!({"run": run, "items": items}));
            self.reasonings.insert(chat, ReasoningView { run, items });
        }
        // A step may replace the compact run without changing its separately versioned reasoning.
        let held: Vec<(String, Value, Vec<Value>)> = self.reasonings.iter().map(|(chat, held)| (chat.clone(), held.run.clone(), held.items.clone())).collect();
        for (chat, run_id, items) in held {
            let run = parts.get(&format!("run:{chat}"));
            let working = run.is_some_and(|run| run.get("status").and_then(Value::as_str) == Some("Working") && run.get("id") == Some(&run_id));
            let key = format!("reasoning:{chat}");
            if working && !parts.contains_key(&key) {
                parts.insert(key, json!({"run": run_id, "items": items}));
            }
        }
        Ok(())
    }

    fn expand_text(&mut self, parts: &mut Map<String, Value>, watching: &[String], requested: bool) -> Result<(), Failure> {
        if let Some(capabilities) = caps(parts) {
            self.supports_appends = Some(capabilities.iter().any(|name| name == "stream-appends-v1"));
        }
        let live = parts.get("live").cloned().filter(Value::is_object);
        if !requested || self.supports_appends == Some(false) {
            self.texts.clear();
            if live.is_some() {
                self.received_full_live = true;
            }
            return Ok(());
        }
        let in_live = |live: &Value, chat: &str| {
            live.get("streams").and_then(Value::as_object).is_some_and(|map| map.contains_key(chat))
                || live.get("thinking").and_then(Value::as_object).is_some_and(|map| map.contains_key(chat))
        };
        if let (Some(live), true) = (&live, self.received_full_live) {
            // The previous full snapshot could include bodies for chats we have never watched.
            for field in ["streams", "thinking"] {
                for chat in live.get(field).and_then(Value::as_object).into_iter().flat_map(Map::keys) {
                    parts.entry(format!("text:{chat}")).or_insert(Value::Null);
                }
            }
            self.received_full_live = false;
        }
        let held: Vec<String> = self.texts.keys().cloned().collect();
        for chat in held {
            if !watching.contains(&chat) || live.as_ref().is_some_and(|live| !in_live(live, &chat)) {
                self.texts.remove(&chat);
                parts.insert(format!("text:{chat}"), Value::Null);
            }
        }
        let names: Vec<String> = parts.keys().filter(|name| name.starts_with("text:")).cloned().collect();
        for name in names {
            let chat = name[5..].to_owned();
            let delta = parts[&name].clone();
            if delta.is_null() || delta.as_bool() == Some(false) {
                self.texts.remove(&chat);
                continue;
            }
            let previous = self.texts.get(&chat).cloned();
            let mut expand = |field: &str| -> Result<String, Failure> {
                let from = delta.get(field).and_then(|f| f.get("from")).and_then(Value::as_u64).unwrap_or(0);
                let add = delta.get(field).and_then(|f| f.get("add")).and_then(Value::as_str).unwrap_or("");
                if from == 0 {
                    return Ok(add.to_owned());
                }
                let held = previous.as_ref().filter(|held| Some(&held.id) == delta.get("id"));
                let held = held.map(|held| if field == "stream" { &held.stream } else { &held.thinking }).filter(|held| js::len(held) as u64 == from);
                match held {
                    Some(held) => Ok(format!("{held}{add}")),
                    None => {
                        // Replay the entire answer, including other chats already expanded in this batch. The
                        // session is fine, so this asks again from zero and is not a lost connection.
                        self.have = Map::new();
                        self.pending_resume = None;
                        self.has_live_sync = false;
                        self.texts.clear();
                        Err(Failure::Retry)
                    }
                }
            };
            let stream = expand("stream")?;
            let thinking = expand("thinking")?;
            self.texts.insert(
                chat,
                HeldText {
                    id: delta.get("id").cloned().unwrap_or(Value::Null),
                    stream: stream.clone(),
                    thinking: thinking.clone(),
                    preview: delta.get("preview").cloned(),
                },
            );
            parts.insert(name, json!({"stream": stream, "thinking": thinking}));
        }
        Ok(())
    }

    fn publish_thinking_previews(&self, parts: &mut Map<String, Value>, watching: &[String]) {
        for chat in watching {
            let key = format!("text:{chat}");
            if !parts.contains_key(&key) && !parts.contains_key(&format!("reasoning:{chat}")) {
                continue;
            }
            let (held, reasoning) = (self.texts.get(chat), self.reasonings.get(chat));
            if let Some(preview) = held.and_then(|held| held.preview.as_ref().map(|preview| (held, preview))).filter(|(_, preview)| truthy_value(preview)) {
                let (held, preview) = preview;
                let thinking = match reasoning {
                    Some(reasoning) if Some(&reasoning.run) == preview.get("run") => {
                        reasoning_preview(&reasoning.items, preview.get("botId").and_then(Value::as_str))
                    }
                    _ => String::new(),
                };
                parts.insert(key, json!({"stream": held.stream, "thinking": thinking}));
            }
        }
    }
}

fn truthy_value(value: &Value) -> bool {
    !value.is_null() && value.as_bool() != Some(false)
}

/// What one round of the follow loop was set up with.
struct Round {
    lifetime: u64,
    poll: CancellationToken,
    session: Arc<Session>,
    watching: Vec<String>,
    detailed: Vec<String>,
    text: TextMode,
    request_text: bool,
    request_reasoning: bool,
    reuse_text_versions: bool,
    request_summary_deltas: bool,
    request_chat_deltas: bool,
    request_chat_page_deltas: bool,
    request_step_deltas: bool,
    acked: parking_lot::Mutex<Versions>,
}

impl LinkClient {
    /// Takes one batch of news from a sync or a pushed follow part.
    fn accept(&self, round: &Round, news: SyncNews) -> Result<(), Failure> {
        let alive = |client: &Self| client.lock().lifetime == Some(round.lifetime) && !round.poll.is_cancelled();
        if !alive(self) {
            return Ok(());
        }
        self.set_state(LinkState::Online);
        if !alive(self) {
            return Ok(());
        }
        let SyncNews { epoch, v, version_changes, mut parts } = news;
        let mut versions = v;
        let options = &self.0.options;
        let staged: StagedPages;
        let (info, versions) = {
            let mut st = self.lock();
            if let (Some(changes), true) = (&version_changes, round.reuse_text_versions && epoch == st.epoch) {
                let mut merged = round.acked.lock().clone();
                if !changes.is_empty() {
                    for (name, version) in changes {
                        merged.insert(name.clone(), version.clone());
                    }
                }
                versions = Some(merged);
            }
            if epoch != st.epoch {
                st.epoch = epoch.clone();
                st.drop_baselines();
                *round.acked.lock() = Map::new();
            }
            if (options.stream_appends || options.run_step_deltas) && (round.watching != st.watching || round.detailed != st.reasoning_watching) {
                return Ok(());
            }
            let Some(versions) = versions else {
                drop(st);
                return self.accepted(round);
            };
            if let Some(capabilities) = caps(&parts) {
                let has = |name: &str| capabilities.iter().any(|held| held == name);
                st.supports_push = has("sync-push-v1");
                st.supports_stream = has("sync-stream-v1");
                st.supports_peer = has(PEER_CAPABILITY);
                st.supports_text_watch = has("text-watch-v1");
                st.supports_text_versions = has("text-versions-v1");
                st.supports_chunks = Some(has("text-chunks-v1"));
                st.supports_step_deltas = Some(has("run-step-deltas-v1"));
                st.supports_summary_deltas = Some(has("run-summary-deltas-v1"));
                st.supports_chat_deltas = Some(has("chat-summary-deltas-v1"));
                st.supports_chat_page_deltas = Some(has("chat-page-deltas-v1"));
            }
            if st.pending_resume.as_ref().is_some_and(|resume| resume.chat_summary_deltas)
                && st.supports_chat_deltas == Some(false)
                && !parts.contains_key("chats")
            {
                return st.retry_run_sync();
            }
            if round.request_chat_deltas && st.supports_chat_deltas == Some(true) {
                st.expand_chat_summaries(&mut parts, &versions)?;
            }
            if round.request_summary_deltas && st.supports_summary_deltas == Some(true) {
                st.expand_run_summaries(&mut parts, &versions)?;
            }
            if round.request_step_deltas && st.supports_step_deltas == Some(true) {
                st.expand_run_steps(&mut parts, &versions)?;
            }
            let acked = round.acked.lock().clone();
            staged = if round.request_chat_page_deltas && st.supports_chat_page_deltas == Some(true) {
                st.expand_chat_pages(&mut parts, &versions, &acked, &round.watching)?
            } else {
                Vec::new()
            };
            let first_four: Vec<String> = round.watching.iter().take(4).cloned().collect();
            if options.stream_appends {
                st.expand_text(&mut parts, &first_four, round.request_text)?;
                st.expand_reasoning(&mut parts)?;
            }
            if round.request_reasoning && round.text != TextMode::Whole {
                st.publish_thinking_previews(&mut parts, &round.watching);
            }
            let resumed = st.pending_resume.as_ref().is_some_and(|resume| resume.epoch == epoch);
            let info = SyncBatchInfo {
                epoch: epoch.clone(),
                versions: versions.clone(),
                resumed,
                resumed_keys: if resumed { st.pending_resume.as_ref().map(|resume| resume.keys.clone()).unwrap_or_default() } else { vec![] },
                chat_summary_deltas: st.supports_chat_deltas == Some(true) && options.chat_summary_deltas,
            };
            (info, versions)
        };
        // The versions count as held only once the owner has taken the parts. If applying them fails, the
        // next sync starts from nothing, so the computer sends a whole snapshot instead of the next deltas.
        if let Err(message) = (options.on_parts)(parts, Some(info)) {
            self.lock().drop_baselines();
            return Err(Failure::transport(message));
        }
        {
            let mut st = self.lock();
            st.pending_resume = None;
            st.has_live_sync = true;
            for (chat, entry) in staged {
                st.remember_chat_page(&chat, entry);
            }
            st.have = versions.clone();
        }
        *round.acked.lock() = versions;
        self.accepted(round)
    }

    fn accepted(&self, round: &Round) -> Result<(), Failure> {
        {
            let mut st = self.lock();
            st.failures = 0;
            st.retried = false;
        }
        if let Some(callback) = &self.0.options.on_sync {
            callback();
        }
        self.maybe_upgrade_peer(Some(round.session.clone()));
        Ok(())
    }

    fn cursors(&self, st: &State) -> Value {
        let mut cursors = Map::new();
        for chat in st.watching.iter().take(4) {
            if let Some(held) = st.texts.get(chat) {
                cursors.insert(chat.clone(), json!({"id": held.id, "stream": js::len(&held.stream), "thinking": js::len(&held.thinking)}));
            }
        }
        Value::Object(cursors)
    }

    async fn pause(&self, ms: u64) {
        let notified = self.0.wake_up.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        tokio::select! {
            () = &mut notified => {}
            () = tokio::time::sleep(Duration::from_millis(ms)) => {}
        }
    }

    async fn follow(&self, lifetime: u64) {
        loop {
            let resting = {
                let st = self.lock();
                if st.lifetime != Some(lifetime) {
                    return;
                }
                st.resting
            };
            if resting {
                // At rest until a wake (or a stop, which wakes this too).
                let notified = self.0.wake_up.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if self.lock().resting {
                    notified.await;
                }
                continue;
            }
            let poll = CancellationToken::new();
            self.lock().poll = Some(poll.clone());
            let Err(error) = self.follow_once(lifetime, &poll).await else { continue };
            if self.lock().lifetime != Some(lifetime) {
                return;
            }
            // Cut short on purpose (the watched chats changed, or the app went to rest), or a session to renew: go again.
            if poll.is_cancelled() || self.lock().resting {
                continue;
            }
            if matches!(error, Failure::Peer { .. }) {
                continue;
            }
            if error == Failure::SessionExpired {
                self.lock().base_follow = None;
            }
            // Renew a forgotten session or repair a missing delta once. Repeated refusals must back off.
            if matches!(error, Failure::Retry | Failure::SessionExpired) {
                let again = {
                    let mut st = self.lock();
                    let first = !st.retried;
                    st.retried = true;
                    first
                };
                if again {
                    if error == Failure::SessionExpired {
                        self.use_session(None);
                    }
                    continue;
                }
            }
            self.finish_wake(false);
            self.lock().retried = false;
            self.use_session(None);
            if self.lock().lifetime != Some(lifetime) {
                return;
            }
            let revoked = error.is_revoked();
            // One missed answer after being in step is a blip; a second one means the computer is away.
            let (blip, failures) = {
                let mut st = self.lock();
                let blip = !revoked && st.state == LinkState::Online && st.failures == 0;
                // Why it went away is told once. It can be off for days, and each try after that would say the same.
                let (name, known) = (st.pairing.name.as_str(), matches!(st.state, LinkState::Offline | LinkState::Revoked));
                if blip || known {
                    tracing::debug!(computer = name, "the connection failed: {error}");
                } else {
                    tracing::info!(computer = name, "can't be reached: {error}");
                }
                if revoked {
                    st.drop_baselines();
                }
                (blip, st.failures)
            };
            self.set_state(if revoked {
                LinkState::Revoked
            } else if blip {
                LinkState::Connecting
            } else {
                LinkState::Offline
            });
            if self.lock().lifetime != Some(lifetime) {
                return;
            }
            if !revoked
                && !blip
                && let Some(callback) = &self.0.options.on_unreachable
            {
                callback();
            }
            if self.lock().lifetime != Some(lifetime) {
                return;
            }
            self.lock().failures = failures + 1;
            // After a blip the computer is looked for again at once: the old path died, another may be up.
            if blip {
                continue;
            }
            let wait = if revoked { 30_000 } else { WAITS[(failures as usize).min(WAITS.len() - 1)] };
            let spread = 0.75 + rand_unit() * 0.5;
            self.pause((wait as f64 * spread) as u64).await;
        }
    }

    /// One sync or follow: asks the computer what changed and takes the answer.
    async fn follow_once(&self, lifetime: u64, poll: &CancellationToken) -> Result<(), Failure> {
        // After a wake the path has to prove itself: no waiting on the computer's side, and a short deadline.
        let (check_id, check_started, failures, reusing) = {
            let st = self.lock();
            (st.wake_check.as_ref().map(|check| check.id), st.wake_check.as_ref().map(|check| check.started), st.failures, st.session.is_some())
        };
        // With unchanged versions a new follow could otherwise wait a full heartbeat to report recovery.
        let quick = check_id.is_some() || failures > 0;
        let session = self.open_session(false).await?;
        if poll.is_cancelled() {
            return Ok(());
        }
        let options = &self.0.options;
        let mode = self.text_for(&session);
        let (args, round, sync, push, streaming) = {
            let mut st = self.lock();
            let watching = st.watching.clone();
            let restricted = st.reply_chats.len() < watching.len();
            // Older computers can turn off text for all watches together. Keep a detail-only chat quiet there too.
            let text =
                if (restricted && (!st.supports_text_watch || st.reply_chats.is_empty())) || (mode == TextMode::Chunks && st.supports_chunks == Some(false)) {
                    TextMode::Whole
                } else {
                    mode
                };
            // Text back on: the computer sends each held body again from its start.
            if text != TextMode::Whole && st.sent_text == TextMode::Whole {
                st.texts.clear();
                st.have.shift_remove("live");
            }
            st.sent_mode = mode;
            st.sent_text = text;
            let detailed = st.reasoning_watching.clone();
            let request_text =
                options.stream_appends && st.supports_appends != Some(false) && watching.iter().take(4).all(|id| !id.is_empty() && js::len(id) <= 128);
            let reuse_text_versions = request_text && st.supports_text_versions;
            let appends = if request_text { Some(self.cursors(&st)) } else { None };
            let request_reasoning = request_text && st.supports_reasoning != Some(false);
            let reasoning_watch: Vec<String> = if request_reasoning {
                let mut list: Vec<String> = detailed.clone();
                if !options.separate_thinking && text != TextMode::Whole {
                    list.extend(watching.iter().take(4).cloned());
                }
                let mut unique: Vec<String> = Vec::new();
                for id in list {
                    if !unique.contains(&id) {
                        unique.push(id);
                    }
                }
                unique.truncate(4);
                unique
            } else {
                vec![]
            };
            // Release the reasoning no longer wanted, and the run bases of chats no longer watched.
            let stale: Vec<String> = st.reasonings.keys().filter(|chat| !reasoning_watch.contains(chat)).cloned().collect();
            let mut cleared = Map::new();
            for chat in stale {
                st.reasonings.remove(&chat);
                st.have.shift_remove(&format!("reasoning:{chat}"));
                cleared.insert(format!("reasoning:{chat}"), Value::Null);
            }
            let old_runs: Vec<String> = st.run_bases.keys().filter(|chat| !watching.contains(chat) && !reasoning_watch.contains(chat)).cloned().collect();
            for chat in old_runs {
                st.run_bases.remove(&chat);
                st.have.shift_remove(&format!("run:{chat}"));
            }
            drop(st);
            if !cleared.is_empty() {
                let _ = (options.on_parts)(cleared, None);
            }
            let mut st = self.lock();
            let request_summary_deltas = options.run_summary_deltas && st.supports_summary_deltas != Some(false);
            let request_chat_deltas = options.chat_summary_deltas && st.supports_chat_deltas != Some(false);
            let request_chat_page_deltas = options.chat_page_deltas && st.supports_chat_page_deltas != Some(false);
            let request_step_deltas = options.run_step_deltas && options.light_steps && st.supports_step_deltas != Some(false);
            if poll.is_cancelled() {
                return Ok(());
            }
            // Re-inject retained chat page versions for watched chats only when the owner's store still holds them.
            // Only strip an existing version when we held a non-null baseline that the store evicted:
            // never strip a version the host assigned to a deliberate `null` (missing/revoked chat), or
            // poll mode would spin re-fetching `null`.
            let mut acked = st.have.clone();
            if request_chat_page_deltas && !st.chat_page_bases.is_empty() {
                for chat in watching.iter().take(4) {
                    let Some(version) = st.page_base(chat).map(|(_, version, _)| *version) else { continue };
                    let key = format!("chat:{chat}");
                    if options.has_chat_page.as_ref().is_some_and(|has| !has(chat)) {
                        st.chat_page_bases.retain(|(held, _, _)| held != chat);
                        acked.shift_remove(&key);
                        continue;
                    }
                    if !acked.contains_key(&key) {
                        acked.insert(key, json!(version));
                    }
                }
            }
            // Pushed parts on one channel: an open peer channel, the relay's socket, or on a direct
            // address a streamed answer ("sync-stream-v1"). A wake's quick check always polls.
            let route = session.route();
            let peer = st.peer_for(&session);
            let push = !quick
                && if peer.is_some() {
                    true
                } else if route == LinkRoute::Relay {
                    st.supports_push && options.fetch.supports_push()
                } else {
                    st.supports_stream && options.fetch.supports_stream() && now_ms() >= st.stream_off_until
                };
            let streaming = push && route == LinkRoute::Direct;
            let sync = Arc::new(SyncAttempt { session: session.clone(), peer: parking_lot::Mutex::new(peer), on_news: parking_lot::Mutex::new(None) });
            let mut args = Map::new();
            args.insert("epoch".into(), json!(st.epoch));
            args.insert("have".into(), Value::Object(acked.clone()));
            args.insert("watch".into(), json!(watching));
            args.insert("templateVersion".into(), json!(2));
            if restricted && text != TextMode::Whole {
                args.insert("textWatch".into(), json!(st.reply_chats));
            }
            if let Some(page) = st.kept_page.as_ref().filter(|page| !page.is_empty()) {
                args.insert("keepPage".into(), json!(page));
            }
            if let Some(cursors) = appends {
                args.insert("appends".into(), cursors);
                if reuse_text_versions {
                    args.insert("reuseTextVersions".into(), json!(true));
                }
            }
            if request_reasoning {
                args.insert("reasoningWatch".into(), json!(reasoning_watch));
                if options.separate_thinking {
                    args.insert("separateThinking".into(), json!(true));
                }
            }
            if text != TextMode::Live {
                args.insert("text".into(), if text == TextMode::Chunks { json!("chunks") } else { json!(false) });
            }
            if options.light_steps {
                args.insert("steps".into(), json!("light"));
            }
            if request_step_deltas {
                args.insert("runSteps".into(), json!("delta"));
            }
            if request_summary_deltas {
                args.insert("runSummaries".into(), json!("delta"));
            }
            if request_chat_deltas {
                args.insert("chatSummaries".into(), json!("delta"));
            }
            if request_chat_page_deltas {
                args.insert("chatPages".into(), json!("delta"));
            }
            if !push {
                args.insert("wait".into(), json!(if quick { 0 } else { 25_000 }));
            }
            let round = Arc::new(Round {
                lifetime,
                poll: poll.clone(),
                session: session.clone(),
                watching,
                detailed,
                text,
                request_text,
                request_reasoning,
                reuse_text_versions,
                request_summary_deltas,
                request_chat_deltas,
                request_chat_page_deltas,
                request_step_deltas,
                acked: parking_lot::Mutex::new(acked),
            });
            (Value::Object(args), round, sync, push, streaming)
        };
        let streamed = Arc::new(AtomicBool::new(false));
        if push {
            let (client, round, sync_weak, streamed) = (self.clone(), round.clone(), Arc::downgrade(&sync), streamed.clone());
            let on_news: OnNews = Arc::new(move |news| {
                // The first authenticated peer part proves the host superseded the old follow.
                if let Some(sync) = sync_weak.upgrade()
                    && !streamed.load(Ordering::SeqCst)
                    && sync.peer.lock().is_some()
                {
                    let mut st = client.lock();
                    if st.base_follow.as_ref().is_some_and(|follow| Arc::ptr_eq(&follow.session, &round.session)) {
                        st.base_follow = None;
                    }
                }
                streamed.store(true, Ordering::SeqCst);
                client.accept(&round, news)
            });
            *sync.on_news.lock() = Some(on_news);
        }
        let hedge = match (check_id, check_started) {
            (Some(_), Some(started)) if reusing => self.hedge_wake(&session, started, poll),
            _ => None,
        };
        let outcome = async {
            // Watching another chat replaces this poll. Both attempts must fit in the same wake check.
            let mut timeout: i64 = 40_000;
            if check_id.is_some() {
                let mut st = self.lock();
                if let Some(check) = st.wake_check.as_mut() {
                    let deadline = *check.deadline.get_or_insert(now_ms() + options.wake_ms.unwrap_or(4000) as i64);
                    timeout = deadline - now_ms();
                }
                if timeout <= 0 {
                    return Err(Failure::transport("The wake check expired"));
                }
            }
            let method = if push { "link.follow" } else { "link.sync" };
            self.request(method, vec![args], timeout as u64, Some(poll), &session, Some(sync.clone()), false, None).await
        }
        .await;
        drop(hedge);
        let reply = match outcome {
            Ok(reply) => reply,
            Err(error) => {
                let stalled = error == Failure::Cancelled;
                let peer_in_use = sync.peer.lock().clone().or_else(|| self.lock().peer_for(&session));
                if stalled
                    && !poll.is_cancelled()
                    && let Some(peer) = peer_in_use
                {
                    // Only a stall on the peer itself is a drop. A stalled base follow can retry on the healthy peer.
                    let own = sync.peer.lock().clone();
                    if own.as_ref().is_some_and(|own| self.lock().active_peer.as_ref().is_some_and(|active| Arc::ptr_eq(&active.peer, own))) {
                        peer.close("follow-stalled", false);
                    }
                    if self.lock().base_follow.as_ref().is_some_and(|follow| Arc::ptr_eq(&follow.session, &session)) {
                        self.end_push();
                    }
                    return Err(Failure::Peer { before_send: false });
                }
                // A direct stream that could not open, carried nothing, or went silent past its deadline (it
                // stalled; the computer sends at least a heartbeat every 25 s): something on the way won't
                // stream. Poll on this path for a while. A stream that worked and then broke is a lost
                // connection, handled by the caller like any other.
                if streaming
                    && !poll.is_cancelled()
                    && error != Failure::Retry
                    && (error == Failure::StreamUnavailable || !streamed.load(Ordering::SeqCst) || stalled)
                {
                    let mut st = self.lock();
                    st.stream_off_until = now_ms() + STREAM_RETRY_MS;
                    if st.base_follow.as_ref().is_some_and(|follow| Arc::ptr_eq(follow, &sync)) {
                        st.base_follow = None;
                    }
                    if error == Failure::StreamUnavailable {
                        return Err(Failure::Retry);
                    }
                }
                return Err(error);
            }
        };
        if self.lock().lifetime != Some(lifetime) || poll.is_cancelled() {
            return Ok(());
        }
        {
            let mut st = self.lock();
            if st.base_follow.as_ref().is_some_and(|follow| Arc::ptr_eq(&follow.session, &session)) {
                st.base_follow = None;
            }
        }
        let news = SyncNews::from_json(reply).ok_or_else(|| Failure::transport("The computer's answer was not a sync"))?;
        self.accept(&round, news)?;
        if let Some(id) = check_id
            && self.lock().wake_check.as_ref().is_some_and(|check| check.id == id)
        {
            self.finish_wake(true);
        }
        Ok(())
    }
}

/// A number from 0 up to but not including 1.
fn rand_unit() -> f64 {
    let bytes = bk_base::random_bytes::<8>();
    (u64::from_le_bytes(bytes) >> 11) as f64 / (1u64 << 53) as f64
}
