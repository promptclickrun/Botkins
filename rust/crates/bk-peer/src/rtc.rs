//! The WebRTC stack under a peer: `webrtc` (webrtc-rs), used for its data channels alone.
//!
//! Why this one: it is pure Rust (its only native part is `ring`, which the host has already) and
//! it is a full ICE agent with STUN and TURN clients, which a phone away from home needs. `str0m`
//! is smaller but sans-IO: it has no STUN or TURN client, so it could not carry `iceServers`, and
//! its DTLS is OpenSSL or aws-lc unless a young pure-Rust backend is chosen. The stack is not
//! touched until a phone offers: [`WebRtc`] is a unit of settings, and each peer connection, with its
//! sockets and tasks, is made when it is asked for and ends when the peer closes. The media parts of
//! the crate are never started.
//!
//! No STUN or TURN server is contacted but those in the [`IceConfig`] of the connection; the
//! stack has no built-in one.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use bytes::BytesMut;
use tokio::sync::{Notify, mpsc};
use webrtc::{
    data_channel::{DataChannel, DataChannelEvent, RTCDataChannelState},
    peer_connection::{
        PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder, RTCIceCandidateInit, RTCIceConnectionState,
        RTCIceGatheringState, RTCIceServer, RTCIceTransportPolicy, RTCPeerConnectionIceEvent, RTCPeerConnectionState, RTCSessionDescription,
    },
};

use crate::{
    ice::IcePolicy,
    signal::Candidate,
    transport::{BoxFuture, ChannelEvent, ChannelIo, ConnState, Connected, Connection, Connector, IceConfig, IncomingChannel, PcEvent},
};

/// The channel's buffer counts as drained below this.
const SEND_LOW_WATER: u32 = 64 * 1024;

/// Makes peer connections on `webrtc`.
#[derive(Clone, Debug)]
pub struct WebRtc {
    bind: Vec<String>,
    /// The most an offered line holds, each way.
    held: usize,
}

impl Default for WebRtc {
    /// Every interface of both families; loopback and link-local addresses are left out by the stack.
    fn default() -> Self {
        Self { bind: vec!["0.0.0.0:0".to_owned(), "[::]:0".to_owned()], held: crate::offer::MOST_HELD }
    }
}

impl WebRtc {
    /// Binds only these addresses (`"127.0.0.1:0"` for a test on one computer).
    pub fn bound_to(addresses: Vec<String>) -> Self {
        Self { bind: addresses, held: crate::offer::MOST_HELD }
    }

    /// Holds no more than this of an offered line, each way.
    pub fn holding(mut self, bytes: usize) -> Self {
        self.held = bytes;
        self
    }

    pub(crate) fn held(&self) -> usize {
        self.held
    }

    pub(crate) fn addresses(&self) -> &[String] {
        &self.bind
    }
}

impl Connector for WebRtc {
    fn connect(&self, config: IceConfig) -> BoxFuture<Result<Connected, String>> {
        let bind = self.bind.clone();
        Box::pin(async move {
            let servers: Vec<RTCIceServer> = config
                .servers
                .iter()
                .map(|server| RTCIceServer {
                    urls: server.urls.clone(),
                    username: server.username.clone().unwrap_or_default(),
                    credential: server.credential.clone().unwrap_or_default(),
                })
                .collect();
            let mut builder = RTCConfigurationBuilder::new().with_ice_servers(servers);
            if config.policy == Some(IcePolicy::Relay) {
                builder = builder.with_ice_transport_policy(RTCIceTransportPolicy::Relay);
            }
            let configuration = builder.build();
            let (tx, rx) = mpsc::unbounded_channel();
            let mut tried = bind.clone();
            loop {
                let handler = Arc::new(Handler { events: tx.clone() });
                let made =
                    PeerConnectionBuilder::new().with_configuration(configuration.clone()).with_handler(handler).with_udp_addrs(tried.clone()).build().await;
                match made {
                    Ok(pc) => {
                        let pc: Arc<dyn PeerConnection> = Arc::new(pc);
                        return Ok((Arc::new(RtcConnection { pc }) as Arc<dyn Connection>, rx));
                    }
                    // A computer without IPv6 can't bind the second family: the first alone will do.
                    Err(_) if tried.len() > 1 => {
                        tried.truncate(1);
                    }
                    Err(error) => return Err(error.to_string()),
                }
            }
        })
    }
}

struct RtcConnection {
    pc: Arc<dyn PeerConnection>,
}

impl Connection for RtcConnection {
    fn accept(&self, sdp: String) -> BoxFuture<Result<(), String>> {
        let pc = self.pc.clone();
        Box::pin(async move {
            let offer = RTCSessionDescription::offer(sdp).map_err(|error| error.to_string())?;
            pc.set_remote_description(offer).await.map_err(|error| error.to_string())
        })
    }

    fn add_candidate(&self, candidate: Candidate) -> BoxFuture<Result<(), String>> {
        let pc = self.pc.clone();
        Box::pin(async move {
            let init = RTCIceCandidateInit {
                candidate: candidate.candidate,
                sdp_mid: candidate.sdp_mid.flatten(),
                sdp_mline_index: candidate.sdp_mline_index.flatten().and_then(|index| u16::try_from(index).ok()),
                username_fragment: None,
                url: None,
            };
            pc.add_ice_candidate(init).await.map_err(|error| error.to_string())
        })
    }

    fn answer(&self) -> BoxFuture<Result<String, String>> {
        let pc = self.pc.clone();
        Box::pin(async move {
            let answer = pc.create_answer(None).await.map_err(|error| error.to_string())?;
            pc.set_local_description(answer.clone()).await.map_err(|error| error.to_string())?;
            Ok(answer.sdp)
        })
    }

    fn local_sdp(&self) -> BoxFuture<Option<String>> {
        let pc = self.pc.clone();
        Box::pin(async move { pc.local_description().await.map(|description| description.sdp) })
    }

    fn close(&self) -> BoxFuture<()> {
        let pc = self.pc.clone();
        Box::pin(async move {
            let _ = pc.close().await;
        })
    }
}

struct Handler {
    events: mpsc::UnboundedSender<PcEvent>,
}

fn state_of_connection(state: RTCPeerConnectionState) -> ConnState {
    match state {
        RTCPeerConnectionState::Connected => ConnState::Connected,
        RTCPeerConnectionState::Disconnected => ConnState::Disconnected,
        RTCPeerConnectionState::Failed => ConnState::Failed,
        RTCPeerConnectionState::Closed => ConnState::Closed,
        _ => ConnState::Other,
    }
}

fn state_of_ice(state: RTCIceConnectionState) -> ConnState {
    match state {
        RTCIceConnectionState::Connected | RTCIceConnectionState::Completed => ConnState::Connected,
        RTCIceConnectionState::Disconnected => ConnState::Disconnected,
        RTCIceConnectionState::Failed => ConnState::Failed,
        RTCIceConnectionState::Closed => ConnState::Closed,
        _ => ConnState::Other,
    }
}

#[async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        let Ok(init) = event.candidate.to_json() else { return };
        if init.candidate.is_empty() {
            return;
        }
        let candidate =
            Candidate { candidate: init.candidate, sdp_mid: init.sdp_mid.map(Some), sdp_mline_index: init.sdp_mline_index.map(|index| Some(u32::from(index))) };
        let _ = self.events.send(PcEvent::Candidate(candidate));
    }

    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.events.send(PcEvent::GatheringDone);
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        let _ = self.events.send(PcEvent::State(state_of_connection(state)));
    }

    async fn on_ice_connection_state_change(&self, state: RTCIceConnectionState) {
        let _ = self.events.send(PcEvent::State(state_of_ice(state)));
    }

    async fn on_data_channel(&self, channel: Arc<dyn DataChannel>) {
        let label = channel.label().await.unwrap_or_default();
        let _ = channel.set_buffered_amount_low_threshold(SEND_LOW_WATER).await;
        let (tx, rx) = mpsc::unbounded_channel();
        let state = Arc::new(ChannelState { dc: channel.clone(), open: AtomicBool::new(false), outstanding: AtomicUsize::new(0), drained: Notify::new() });
        if channel.ready_state().await.is_ok_and(|state| state == RTCDataChannelState::Open) {
            state.open.store(true, Ordering::Release);
            let _ = tx.send(ChannelEvent::Open);
        }
        tokio::spawn(read_channel(state.clone(), tx));
        let _ = self.events.send(PcEvent::Channel(IncomingChannel { label, io: Arc::new(RtcChannel(state)), events: rx }));
    }
}

/// Turns the channel's events into a peer's: it ends with the channel.
async fn read_channel(io: Arc<ChannelState>, events: mpsc::UnboundedSender<ChannelEvent>) {
    while let Some(event) = io.dc.poll().await {
        match event {
            DataChannelEvent::OnOpen => {
                io.open.store(true, Ordering::Release);
                let _ = events.send(ChannelEvent::Open);
            }
            DataChannelEvent::OnMessage(message) => {
                let _ = events.send(if message.is_string { ChannelEvent::Text } else { ChannelEvent::Message(message.data.to_vec()) });
            }
            DataChannelEvent::OnBufferedAmountLow => {
                io.refresh().await;
                io.drained.notify_waiters();
            }
            DataChannelEvent::OnClose | DataChannelEvent::OnError => {
                io.open.store(false, Ordering::Release);
                io.drained.notify_waiters();
                let _ = events.send(ChannelEvent::Closed);
                break;
            }
            _ => {}
        }
    }
    io.open.store(false, Ordering::Release);
    let _ = events.send(ChannelEvent::Closed);
}

/// What the channel's reading task and its writer share.
struct ChannelState {
    dc: Arc<dyn DataChannel>,
    open: AtomicBool,
    outstanding: AtomicUsize,
    drained: Notify,
}

impl ChannelState {
    async fn refresh(&self) {
        self.outstanding.store(self.dc.outstanding_bytes().await.unwrap_or(0), Ordering::Relaxed);
    }
}

struct RtcChannel(Arc<ChannelState>);

impl ChannelIo for RtcChannel {
    fn send(&self, bytes: Vec<u8>) -> BoxFuture<bool> {
        let state = self.0.clone();
        Box::pin(async move {
            let sent = state.dc.send(BytesMut::from(&bytes[..])).await.is_ok();
            state.refresh().await;
            sent
        })
    }

    fn buffered(&self) -> usize {
        self.0.outstanding.load(Ordering::Relaxed)
    }

    fn is_open(&self) -> bool {
        self.0.open.load(Ordering::Acquire)
    }

    fn drained(&self) -> BoxFuture<()> {
        let state = self.0.clone();
        Box::pin(async move {
            tokio::select! {
                () = state.drained.notified() => {}
                () = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
            state.refresh().await;
        })
    }

    fn close(&self) -> BoxFuture<()> {
        let state = self.0.clone();
        Box::pin(async move {
            state.open.store(false, Ordering::Release);
            let _ = state.dc.close().await;
        })
    }
}
