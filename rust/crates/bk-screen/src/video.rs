//! One continuous encoded video stream for a viewer (`ScreenVideo` and `videoLimits` of `host/screen-video.mjs`).
//!
//! A full queue must end the stream, because skipping bytes corrupts the decoder. The startup timer and the stop signal need a Tokio runtime.

use std::{collections::VecDeque, sync::Arc, time::Duration};

use bk_base::{Error, Result};
use bk_linkextras::{AVC_31, VideoMedia};
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use tokio::{sync::oneshot, task::AbortHandle, time::Instant};
use tokio_util::sync::CancellationToken;

use crate::failure;

const READ_BYTES: usize = 256 * 1024;
const QUEUE_BYTES: usize = 2 * 1024 * 1024;
const MAX_LAG: Duration = Duration::from_millis(3000);
const STARTUP: Duration = Duration::from_millis(12_000);

/// What an encoder may produce for a format.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VideoLimits {
    /// The longest side the format allows.
    pub long: u32,
    /// The shorter side.
    pub short: u32,
    /// The width asked for, held to the format.
    pub width: u32,
    /// Frames per second, held to the format.
    pub fps: u32,
}

/// The limits for `mime_type`. The advertised AVC level must cover both the encoded dimensions and the macroblocks per second.
/// A width or rate that is zero or not a number gets the default.
pub fn video_limits(mime_type: &str, max_width: f64, fps: f64) -> VideoLimits {
    let level31 = mime_type == AVC_31;
    let (long, short) = if level31 { (1280, 720) } else { (1920, 1080) };
    let floor = max_width.floor();
    let wanted = if floor.is_finite() && floor != 0.0 { floor } else { f64::from(long) };
    let width = wanted.max(2.0).min(f64::from(long)) as u32;
    let rounded = bk_base::js::round(fps);
    let rate = if rounded.is_finite() && rounded != 0.0 { rounded } else { 24.0 };
    let cap = if level31 { 30.0 } else { 60.0 };
    VideoLimits { long, short, width, fps: rate.max(1.0).min(cap) as u32 }
}

struct Part {
    bytes: Vec<u8>,
    at: Instant,
}

#[derive(Default)]
struct State {
    parts: VecDeque<Part>,
    size: usize,
    error: Option<Error>,
    reader: Option<oneshot::Sender<Result<Vec<u8>>>>,
    opening: Option<oneshot::Sender<Result<Arc<dyn VideoMedia>>>>,
    startup: Option<AbortHandle>,
    dispose: Option<Box<dyn FnOnce() + Send>>,
    mime: String,
}

/// One continuous byte stream.
pub struct ScreenVideo {
    state: Mutex<State>,
    /// Cancelled when the stream ends, so the task that waits for the stop signal doesn't outlive it.
    ended: CancellationToken,
}

/// The media, once the first bytes have come.
pub type Opening = oneshot::Receiver<Result<Arc<dyn VideoMedia>>>;

impl ScreenVideo {
    /// A stream that ends when `stop` is cancelled, and runs `dispose` once when it ends. The returned future-like
    /// [`Opening`] gives the media at the first bytes, or why there will be none (nothing came in 12 seconds, or the stop came first).
    pub fn new(stop: CancellationToken, dispose: impl FnOnce() + Send + 'static) -> (Arc<Self>, Opening) {
        let (opened, opening) = oneshot::channel();
        let video = Arc::new(Self {
            state: Mutex::new(State { opening: Some(opened), dispose: Some(Box::new(dispose)), ..State::default() }),
            ended: CancellationToken::new(),
        });
        let late = Arc::downgrade(&video);
        let startup = tokio::spawn(async move {
            tokio::time::sleep(STARTUP).await;
            if let Some(video) = late.upgrade() {
                video.end(failure("The desktop video encoder didn't start."));
            }
        });
        video.state.lock().startup = Some(startup.abort_handle());
        let (watching, ended) = (Arc::downgrade(&video), video.ended.clone());
        tokio::spawn(async move {
            tokio::select! {
                () = stop.cancelled() => {
                    if let Some(video) = watching.upgrade() {
                        video.end(failure("Screen video stopped."));
                    }
                }
                () = ended.cancelled() => {}
            }
        });
        (video, opening)
    }

    /// Bytes from the encoder. A queue that is full, or has waited too long, ends the stream.
    pub fn push(self: &Arc<Self>, mime_type: &str, bytes: Vec<u8>) {
        if bytes.is_empty() {
            return;
        }
        let mut state = self.state.lock();
        if state.error.is_some() {
            return;
        }
        let now = Instant::now();
        if state.size + bytes.len() > QUEUE_BYTES || state.parts.front().is_some_and(|head| now.duration_since(head.at) > MAX_LAG) {
            drop(state);
            self.end(failure("The screen video fell behind."));
            return;
        }
        state.size += bytes.len();
        state.parts.push_back(Part { bytes, at: now });
        let opened = state.opening.take();
        if opened.is_some() {
            if let Some(startup) = state.startup.take() {
                startup.abort();
            }
            state.mime = mime_type.to_owned();
        }
        let waiting = state.reader.take();
        let piece = waiting.is_some().then(|| take(&mut state));
        drop(state);
        if let Some(opened) = opened {
            let _ = opened.send(Ok(self.clone() as Arc<dyn VideoMedia>));
        }
        if let (Some(reader), Some(piece)) = (waiting, piece) {
            let _ = reader.send(Ok(piece));
        }
    }

    /// Ends the stream for `reason`: whoever waits is told, and the encoder is stopped. Ending twice does nothing.
    pub fn end(&self, reason: Error) {
        let (opening, reader, startup, dispose) = {
            let mut state = self.state.lock();
            if state.error.is_some() {
                return;
            }
            state.error = Some(reason.clone());
            state.parts.clear();
            state.size = 0;
            (state.opening.take(), state.reader.take(), state.startup.take(), state.dispose.take())
        };
        if let Some(startup) = startup {
            startup.abort();
        }
        if let Some(opening) = opening {
            let _ = opening.send(Err(reason.clone()));
        }
        if let Some(reader) = reader {
            let _ = reader.send(Err(reason));
        }
        self.ended.cancel();
        if let Some(dispose) = dispose {
            dispose();
        }
    }
}

/// The next piece, at most [`READ_BYTES`].
fn take(state: &mut State) -> Vec<u8> {
    let length = state.size.min(READ_BYTES);
    let mut out = Vec::with_capacity(length);
    while out.len() < length {
        let Some(head) = state.parts.front_mut() else { break };
        let wanted = length - out.len();
        if head.bytes.len() <= wanted {
            let part = state.parts.pop_front().expect("the front was just seen");
            out.extend_from_slice(&part.bytes);
        } else {
            out.extend(head.bytes.drain(..wanted));
        }
    }
    state.size -= out.len();
    out
}

impl VideoMedia for ScreenVideo {
    fn mime_type(&self) -> String {
        self.state.lock().mime.clone()
    }

    fn read(&self) -> BoxFuture<'_, Result<Vec<u8>>> {
        Box::pin(async move {
            let waiting = {
                let mut state = self.state.lock();
                let lagging = state.parts.front().is_some_and(|head| Instant::now().duration_since(head.at) > MAX_LAG);
                if lagging {
                    drop(state);
                    self.end(failure("The screen video fell behind."));
                    state = self.state.lock();
                }
                if let Some(error) = &state.error {
                    return Err(error.clone());
                }
                if state.size > 0 {
                    return Ok(take(&mut state));
                }
                if state.reader.is_some() {
                    return Err(failure("A screen video read is already waiting."));
                }
                let (send, receive) = oneshot::channel();
                state.reader = Some(send);
                receive
            };
            waiting.await.unwrap_or_else(|_| Err(failure("Screen video stopped.")))
        })
    }

    fn close(&self) {
        self.end(failure("Screen video stopped."));
    }
}
