//! A data channel this computer offers itself: a provider's realtime session answers the offer over
//! WebRTC (`desktop/desktop/computer-rtc.mjs`). The offer asks to receive sound, which the answer
//! needs; nothing of it is read, played or recorded. No STUN or TURN server is asked: the provider's
//! own addresses come in its answer.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use parking_lot::Mutex;
use rtc::{peer_connection::configuration::setting_engine::SctpMaxMessageSize, rtp_transceiver::rtp_sender::RtpCodecKind};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore, mpsc};
use tokio_util::sync::CancellationToken;
use webrtc::{
    data_channel::{DataChannel, DataChannelEvent, RTCDataChannelInit},
    peer_connection::{
        MediaEngine, PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder, RTCIceGatheringState, RTCPeerConnectionState,
        RTCSessionDescription, SettingEngineBuilder,
    },
    rtp_transceiver::{RTCRtpTransceiverDirection, RTCRtpTransceiverInit},
};

use crate::rtc::WebRtc;

/// How long this computer's own addresses may take.
const GATHERING: Duration = Duration::from_secs(5);
/// What the other side takes when its answer doesn't say.
const DEFAULT_MESSAGE: usize = 65_536;
/// The largest message the stack carries.
const LARGEST_MESSAGE: usize = SctpMaxMessageSize::MAX_MESSAGE_SIZE as usize;
/// The most a line holds, each way: what came and was not read yet, and what was given to send and
/// the other side has not taken.
pub(crate) const MOST_HELD: usize = 8_000_000;
/// What a message counts for besides its bytes, so that many small ones are bounded too.
const EACH: usize = 256;

/// What happens on an offered line, in order.
#[derive(Debug)]
pub enum LineEvent {
    Open,
    Text(Said),
    /// More came than was read: the line ends here rather than go on with a hole in it.
    Overrun,
    Closed,
}

/// A text the other side said. It counts against the line's cap until `held` is let go.
#[derive(Debug)]
pub struct Said {
    pub text: String,
    pub held: OwnedSemaphorePermit,
}

/// An offer and the channel in it, not yet answered.
pub struct Offered {
    pub sdp: String,
    pub line: Arc<Line>,
    pub events: mpsc::UnboundedReceiver<LineEvent>,
}

/// The offered channel. It ends with [`Line::close`], with the other side, or when the last holder lets go.
pub struct Line {
    pc: Arc<dyn PeerConnection>,
    write: mpsc::UnboundedSender<String>,
    shared: Arc<Shared>,
}

/// What was given to the line and the other side has not taken. A text moves from the one to the other in one step,
/// so that it is never counted twice or not at all.
#[derive(Default)]
struct Held {
    /// Still waiting here.
    queued: usize,
    /// In the stack, as it last said.
    outstanding: usize,
}

/// What the connection's handler, the two tasks and the holder share.
struct Shared {
    events: mpsc::UnboundedSender<LineEvent>,
    open: AtomicBool,
    held: Mutex<Held>,
    /// Held while what is outstanding is asked and noted, so that an older answer never lands last.
    counting: tokio::sync::Mutex<()>,
    /// The room left for what has come and was not read.
    unread: Arc<Semaphore>,
    /// The most held each way.
    cap: usize,
    /// The largest text the other side takes.
    most: AtomicUsize,
    closed: CancellationToken,
    gathered: Notify,
}

impl Shared {
    /// Ends the line; the holder hears of it once.
    fn end(&self) {
        self.open.store(false, Ordering::Release);
        if !self.closed.is_cancelled() {
            self.closed.cancel();
            let _ = self.events.send(LineEvent::Closed);
        }
    }
}

struct Handler(Arc<Shared>);

#[async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            self.0.gathered.notify_one();
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        if matches!(state, RTCPeerConnectionState::Disconnected | RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed) {
            self.0.end();
        }
    }
}

impl WebRtc {
    /// An offer with one ordered data channel of this name.
    pub async fn offer(&self, label: &str) -> Result<Offered, String> {
        let (events, rx) = mpsc::unbounded_channel();
        let shared = Arc::new(Shared {
            events,
            open: AtomicBool::new(false),
            held: Default::default(),
            counting: Default::default(),
            unread: Arc::new(Semaphore::new(self.held())),
            cap: self.held(),
            most: AtomicUsize::new(DEFAULT_MESSAGE),
            closed: CancellationToken::new(),
            gathered: Notify::new(),
        });
        let mut tried = self.addresses().to_vec();
        let pc: Arc<dyn PeerConnection> = loop {
            let mut media = MediaEngine::default();
            media.register_default_codecs().map_err(|error| error.to_string())?;
            let made = PeerConnectionBuilder::new()
                .with_configuration(RTCConfigurationBuilder::new().build())
                .with_media_engine(media)
                .with_setting_engine(SettingEngineBuilder::new().with_sctp_max_message_size(SctpMaxMessageSize::Unbounded).build())
                .with_handler(Arc::new(Handler(shared.clone())))
                .with_udp_addrs(tried.clone())
                .build()
                .await;
            match made {
                Ok(pc) => break Arc::new(pc),
                // A computer without IPv6 can't bind the second family: the first alone will do.
                Err(_) if tried.len() > 1 => tried.truncate(1),
                Err(error) => return Err(error.to_string()),
            }
        };
        // From here the holder closes it, also when it gives up while the offer is made.
        let (write, waiting) = mpsc::unbounded_channel();
        let line = Arc::new(Line { pc: pc.clone(), write, shared: shared.clone() });
        let sound = RTCRtpTransceiverInit { direction: RTCRtpTransceiverDirection::Recvonly, streams: Vec::new(), send_encodings: Vec::new() };
        pc.add_transceiver_from_kind(RtpCodecKind::Audio, Some(sound)).await.map_err(|error| error.to_string())?;
        let channel =
            pc.create_data_channel(label, Some(RTCDataChannelInit { ordered: true, ..Default::default() })).await.map_err(|error| error.to_string())?;
        tokio::spawn(read(channel.clone(), shared.clone()));
        tokio::spawn(write_out(pc.clone(), channel, waiting, shared.clone()));
        let offer = pc.create_offer(None).await.map_err(|error| error.to_string())?;
        pc.set_local_description(offer).await.map_err(|error| error.to_string())?;
        // What is gathered by then is what the offer says.
        let _ = tokio::time::timeout(GATHERING, shared.gathered.notified()).await;
        let sdp = pc.local_description().await.map(|description| description.sdp).ok_or("The offer could not be made.")?;
        Ok(Offered { sdp, line, events: rx })
    }
}

/// Turns the channel's events into the line's. It ends with the line.
async fn read(channel: Arc<dyn DataChannel>, shared: Arc<Shared>) {
    loop {
        let event = tokio::select! {
            biased;
            () = shared.closed.cancelled() => break,
            event = channel.poll() => event,
        };
        match event {
            Some(DataChannelEvent::OnOpen) => {
                shared.open.store(true, Ordering::Release);
                let _ = shared.events.send(LineEvent::Open);
            }
            Some(DataChannelEvent::OnMessage(message)) => match String::from_utf8(message.data.to_vec()) {
                Ok(text) if message.is_string => {
                    let cost = u32::try_from(text.len() + EACH).unwrap_or(u32::MAX);
                    let Ok(held) = shared.unread.clone().try_acquire_many_owned(cost) else {
                        let _ = shared.events.send(LineEvent::Overrun);
                        break;
                    };
                    let _ = shared.events.send(LineEvent::Text(Said { text, held }));
                }
                // Only text is said on this line.
                _ => break,
            },
            // The other side took what waited.
            Some(DataChannelEvent::OnBufferedAmountLow) => tokio::select! {
                () = shared.closed.cancelled() => break,
                () = count(&channel, &shared) => {}
            },
            Some(DataChannelEvent::OnClose | DataChannelEvent::OnError) | None => break,
            _ => {}
        }
    }
    shared.end();
}

/// Notes how much the other side has not taken.
async fn count(channel: &Arc<dyn DataChannel>, shared: &Shared) {
    let _counting = shared.counting.lock().await;
    let outstanding = channel.outstanding_bytes().await.unwrap_or(0);
    shared.held.lock().outstanding = outstanding;
}

/// Gives one waiting text to the stack.
async fn hand(channel: &Arc<dyn DataChannel>, shared: &Shared, text: &str) -> Result<(), webrtc::error::Error> {
    let _counting = shared.counting.lock().await;
    channel.send_text(text).await?;
    let outstanding = channel.outstanding_bytes().await.unwrap_or(0);
    let mut held = shared.held.lock();
    held.outstanding = outstanding;
    held.queued -= text.len();
    Ok(())
}

/// Sends what waits, in order, and closes the connection when the line ends.
async fn write_out(pc: Arc<dyn PeerConnection>, channel: Arc<dyn DataChannel>, mut waiting: mpsc::UnboundedReceiver<String>, shared: Arc<Shared>) {
    loop {
        let text = tokio::select! {
            biased;
            () = shared.closed.cancelled() => break,
            text = waiting.recv() => text,
        };
        // Nobody holds the line any more.
        let Some(text) = text else { break };
        tokio::select! {
            biased;
            () = shared.closed.cancelled() => break,
            sent = hand(&channel, &shared, &text) => if sent.is_err() { break },
        }
    }
    shared.end();
    let _ = pc.close().await;
}

impl Line {
    /// Takes the other side's answer.
    pub async fn answer(&self, sdp: String) -> Result<(), String> {
        self.shared.most.store(largest_message(&sdp), Ordering::Relaxed);
        let answer = RTCSessionDescription::answer(sdp).map_err(|error| error.to_string())?;
        self.pc.set_remote_description(answer).await.map_err(|error| error.to_string())
    }

    /// Queues one text. False when the line isn't open, the text is more than the other side takes, or
    /// with it more than the line holds would wait to be taken.
    pub fn send(&self, text: &str) -> bool {
        if !self.is_open() || text.len() > self.shared.most.load(Ordering::Relaxed) {
            return false;
        }
        {
            let mut held = self.shared.held.lock();
            if held.queued.saturating_add(held.outstanding).saturating_add(text.len()) > self.shared.cap {
                return false;
            }
            held.queued += text.len();
        }
        self.write.send(text.to_owned()).is_ok()
    }

    /// What was given to it that the other side has not taken.
    pub fn buffered(&self) -> usize {
        let held = self.shared.held.lock();
        held.queued + held.outstanding
    }

    pub fn is_open(&self) -> bool {
        self.shared.open.load(Ordering::Acquire)
    }

    pub fn close(&self) {
        self.shared.end();
    }
}

impl Drop for Line {
    fn drop(&mut self) {
        self.shared.end();
        // Before its tasks were started, nothing else would close the connection.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let pc = self.pc.clone();
            runtime.spawn(async move {
                let _ = pc.close().await;
            });
        }
    }
}

/// The `a=max-message-size` of an answer (0: no limit of its own), bounded by what the stack carries.
fn largest_message(sdp: &str) -> usize {
    let said = sdp.lines().find_map(|line| line.trim().strip_prefix("a=max-message-size:")).and_then(|value| value.parse::<usize>().ok());
    match said {
        Some(0) => LARGEST_MESSAGE,
        Some(said) => said.min(LARGEST_MESSAGE),
        None => DEFAULT_MESSAGE,
    }
}
