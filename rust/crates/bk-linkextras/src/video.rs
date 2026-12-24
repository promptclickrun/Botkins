//! A continuous video encoder for each viewer of the computer's screen. Retrying a read returns the same
//! bytes, and a late close or read from an old display selection can't affect its successor. It follows
//! `mobile/link-host/video.mjs`.
//!
//! A viewer is dropped ten seconds after its last read (fifteen while its encoder starts), so an app
//! that goes away leaves no encoder running. The timer needs a Tokio runtime and exists only while a
//! viewer does.

use std::{collections::HashMap, sync::Arc, sync::LazyLock, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Result, Value, js, json};
use bk_core::BoxFuture;
use bk_methods::access::failure;
use futures_util::{
    FutureExt,
    future::{BoxFuture as Boxed, Shared},
};
use parking_lot::Mutex;
use regex::Regex;
use tokio::task::AbortHandle;
use tokio_util::sync::CancellationToken;

pub const AVC_42: &str = "video/mp4; codecs=\"avc1.42C02A\"";
pub const AVC_31: &str = "video/mp4; codecs=\"avc1.42C01F\"";
pub const VP8: &str = "video/webm; codecs=\"vp8\"";
/// The formats a viewer may be given, best first.
pub const VIDEO_FORMATS: [&str; 3] = [AVC_42, AVC_31, VP8];
const MAX_BYTES: usize = 256 * 1024;
const START_MS: u64 = 15_000;
const RENEW_MS: u64 = 10_000;
const MAX_VIEWERS: usize = 4;

static SESSION_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$").expect("a fixed pattern"));

fn ended() -> bk_base::Error {
    failure("The desktop video session ended.")
}

/// An encoder the computer's screen source gives: the bytes it makes, a piece at a time.
pub trait VideoMedia: Send + Sync {
    /// What the bytes are: one of [`VIDEO_FORMATS`].
    fn mime_type(&self) -> String;
    /// The next piece of the encoded video.
    fn read(&self) -> Boxed<'_, Result<Vec<u8>>>;
    /// Stops the encoder. Called once, whoever ends the viewer.
    fn close(&self);
}

/// Starts an encoder; it must stop when the token is cancelled.
pub type Create = Box<dyn FnOnce(CancellationToken) -> BoxFuture<Result<Arc<dyn VideoMedia>>> + Send>;

type Answer = Shared<Boxed<'static, Result<Value, bk_base::Error>>>;
type Piece = Shared<Boxed<'static, Result<String, bk_base::Error>>>;

#[derive(Default)]
struct Progress {
    seq: i64,
    last: Option<String>,
    media: Option<Arc<dyn VideoMedia>>,
    reading: Option<Piece>,
    timer: Option<AbortHandle>,
}

struct Viewer {
    id: String,
    cancel: CancellationToken,
    progress: Mutex<Progress>,
    opened: Mutex<Option<Answer>>,
}

/// The viewers of the screen, by their owner (the device).
#[derive(Default)]
pub struct VideoStreams {
    viewers: Mutex<HashMap<String, Arc<Viewer>>>,
}

impl VideoStreams {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Opens (or, for the same id, returns the answer of) the owner's viewer: `{ mimeType }`.
    pub async fn open(self: &Arc<Self>, owner: &str, id: &Value, create: Create) -> Result<Value> {
        let Some(id) = id.as_str().filter(|id| SESSION_ID.is_match(id)) else { return Err(failure("Invalid desktop video session.")) };
        let previous = self.viewers.lock().get(owner).cloned();
        if let Some(previous) = previous {
            if previous.id == id {
                let opened = previous.opened.lock().clone();
                if let Some(opened) = opened {
                    return opened.await;
                }
            }
            self.close(owner, Some(&previous.id));
        }
        let viewer = {
            let mut viewers = self.viewers.lock();
            if viewers.len() >= MAX_VIEWERS {
                return Err(failure("The computer is already streaming to four viewers."));
            }
            let viewer = Arc::new(Viewer {
                id: id.to_owned(),
                cancel: CancellationToken::new(),
                progress: Mutex::new(Progress { seq: -1, ..Progress::default() }),
                opened: Mutex::new(None),
            });
            viewers.insert(owner.to_owned(), viewer.clone());
            viewer
        };
        self.renew(owner, &viewer, START_MS);
        let (streams, who, mine) = (self.clone(), owner.to_owned(), viewer.clone());
        let opened: Answer = async move {
            let made = create(mine.cancel.clone()).await;
            let result = match made {
                Ok(media) if mine.cancel.is_cancelled() => {
                    media.close();
                    Err(ended())
                }
                Ok(media) => {
                    let mime = media.mime_type();
                    mine.progress.lock().media = Some(media);
                    streams.renew(&who, &mine, RENEW_MS);
                    Ok(json!({ "mimeType": mime }))
                }
                Err(error) => Err(error),
            };
            if result.is_err() {
                streams.close(&who, Some(&mine.id));
            }
            result
        }
        .boxed()
        .shared();
        *viewer.opened.lock() = Some(opened.clone());
        // It runs on its own, as a promise does, so a viewer whose caller went away still starts or ends.
        tokio::spawn(opened.clone());
        opened.await
    }

    /// The next piece for the owner's viewer, as base64. Asking again for the same `seq` gives the same piece.
    pub async fn read(self: &Arc<Self>, owner: &str, id: &Value, seq: &Value) -> Result<String> {
        let viewer = self.viewers.lock().get(owner).cloned();
        let Some(viewer) = viewer.filter(|viewer| id.as_str() == Some(viewer.id.as_str()) && viewer.progress.lock().media.is_some()) else {
            return Err(ended());
        };
        let current = viewer.progress.lock().seq;
        let seq = match seq.as_f64() {
            Some(number) if number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0 => number as i64,
            _ => return Err(failure("Invalid desktop video sequence.")),
        };
        if seq < 0 || (seq != current && seq != current + 1) {
            return Err(failure("Invalid desktop video sequence."));
        }
        self.renew(owner, &viewer, RENEW_MS);
        if seq == current {
            let last = viewer.progress.lock().last.clone();
            return last.ok_or_else(ended);
        }
        let reading = {
            let mut progress = viewer.progress.lock();
            if let Some(reading) = &progress.reading {
                reading.clone()
            } else {
                let Some(media) = progress.media.clone() else { return Err(ended()) };
                let (streams, who, mine) = (self.clone(), owner.to_owned(), viewer.clone());
                let reading: Piece = async move {
                    let result = async {
                        let bytes = media.read().await?;
                        if mine.cancel.is_cancelled() {
                            return Err(ended());
                        }
                        if bytes.is_empty() || bytes.len() > MAX_BYTES {
                            return Err(failure("The desktop video could not be read."));
                        }
                        let text = STANDARD.encode(&bytes);
                        let mut progress = mine.progress.lock();
                        progress.seq = seq;
                        progress.last = Some(text.clone());
                        Ok(text)
                    }
                    .await;
                    if result.is_err() {
                        streams.close(&who, Some(&mine.id));
                    }
                    mine.progress.lock().reading = None;
                    result
                }
                .boxed()
                .shared();
                progress.reading = Some(reading.clone());
                tokio::spawn(reading.clone());
                reading
            }
        };
        reading.await
    }

    /// (Re)starts the viewer's timer: after `ms` it is closed.
    fn renew(self: &Arc<Self>, owner: &str, viewer: &Arc<Viewer>, ms: u64) {
        let (streams, who, id) = (self.clone(), owner.to_owned(), viewer.id.clone());
        let timer = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            streams.close(&who, Some(&id));
        });
        if let Some(old) = viewer.progress.lock().timer.replace(timer.abort_handle()) {
            old.abort();
        }
    }

    /// Ends the owner's viewer; with an `id`, only if that is the viewer, so a late close of an old
    /// selection leaves its successor alone.
    pub fn close(&self, owner: &str, id: Option<&str>) {
        let viewer = {
            let mut viewers = self.viewers.lock();
            if viewers.get(owner).is_none_or(|viewer| id.is_some_and(|id| viewer.id != id)) {
                return;
            }
            viewers.remove(owner)
        };
        let Some(viewer) = viewer else { return };
        let (timer, media) = {
            let mut progress = viewer.progress.lock();
            (progress.timer.take(), progress.media.take())
        };
        if let Some(timer) = timer {
            timer.abort();
        }
        viewer.cancel.cancel();
        if let Some(media) = media {
            media.close();
        }
    }

    /// Ends every viewer.
    pub fn close_all(&self) {
        let owners: Vec<String> = self.viewers.lock().keys().cloned().collect();
        for owner in owners {
            self.close(&owner, None);
        }
    }
}

/// Whether `text` is a desktop video session id (a UUID, any case).
pub fn is_session_id(text: &str) -> bool {
    SESSION_ID.is_match(text) && js::len(text) == 36
}
