//! Pictures: one capture at a time per display, a number that goes up when the picture changes, and a phone that waits for a change
//! (`grab`, `capture`, `frame` and what they use in `link/screen.mjs`).

use std::{
    sync::{Arc, atomic::Ordering},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, Result, Value, js, json};
use futures_util::future::FutureExt;
use sha2::{Digest, Sha256};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::{
    Screen,
    capture::{Display, FrameRequest},
    failure,
    info::clamp,
    screen::{
        CONGESTED_STEP_MS, CONGESTED_WAIT_MS, Cursor, Frame, GrabFuture, Grabbed, Inflight, Inner, MAX_JPEG, MAX_POLL_MS, MAX_SIZES, MOTION_QUALITY,
        MOTION_SETTLE_MS, POLL_MS, Pressure, Reader, ShotEntry, WAIT_MS,
    },
};

/// Why a frame call stopped before it had a picture.
pub(crate) enum Halt {
    /// A newer request for the same display took its place.
    Superseded,
    Error(Error),
}

impl From<Error> for Halt {
    fn from(error: Error) -> Self {
        Self::Error(error)
    }
}

/// The size and quality of a capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Size {
    pub max_width: u32,
    pub quality: u32,
}

/// The size to ask for under pressure: from 0.35 smaller, from 0.7 smaller still.
pub(crate) fn pressure_sized(size: Size, level: f64) -> Size {
    if level.is_nan() || level < 0.35 {
        return size;
    }
    if level >= 0.7 {
        Size { max_width: size.max_width.min(640), quality: size.quality.min(34) }
    } else {
        Size { max_width: size.max_width.min(960), quality: size.quality.min(44) }
    }
}

/// What one frame call is, for as long as it runs.
struct Ctx {
    inner: Arc<Inner>,
    reader: Arc<Reader>,
    device_id: String,
    gone: Option<CancellationToken>,
}

/// Takes the reader out of the screen when the call ends, however it ends (also when the caller drops it).
struct Listed(Arc<Inner>, u64);

impl Drop for Listed {
    fn drop(&mut self) {
        self.0.state.lock().readers.remove(&self.1);
    }
}

/// A caller waiting on a capture: when the last one leaves, the capture is dropped, and with it the tool that takes it.
struct Waiting(Arc<Inner>, String, u64);

impl Drop for Waiting {
    fn drop(&mut self) {
        let mut state = self.0.state.lock();
        if let Some(entry) = state.shots.get_mut(&self.1)
            && let Some(flight) = &mut entry.inflight
            && flight.id == self.2
        {
            flight.waiters -= 1;
            if flight.waiters == 0 {
                entry.inflight = None;
            }
        }
    }
}

impl Ctx {
    fn check(&self) -> std::result::Result<(), Halt> {
        self.inner.still_allowed(&self.device_id)?;
        if self.reader.superseded.load(Ordering::SeqCst) {
            return Err(Halt::Superseded);
        }
        let listed = self.inner.state.lock().readers.contains_key(&self.reader.id);
        if !listed || self.gone.as_ref().is_some_and(CancellationToken::is_cancelled) {
            return Err(Halt::Error(failure("Screen viewing stopped.")));
        }
        Ok(())
    }

    /// Waits for `fut`, unless the call is stopped first, which says why.
    async fn within<T>(&self, fut: impl std::future::Future<Output = T>) -> std::result::Result<T, Halt> {
        let gone = async {
            match &self.gone {
                Some(gone) => gone.cancelled().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            out = fut => Ok(out),
            () = self.reader.cancel.cancelled() => Err(self.check().err().unwrap_or_else(|| Halt::Error(failure("Screen viewing stopped.")))),
            () = gone => Err(self.check().err().unwrap_or_else(|| Halt::Error(failure("Screen viewing stopped.")))),
        }
    }

    /// Sleeps; a stop cuts it short, and the next `check` says so.
    async fn sleep(&self, ms: u64) {
        if ms == 0 || self.reader.superseded.load(Ordering::SeqCst) {
            return;
        }
        let _ = self.within(tokio::time::sleep(Duration::from_millis(ms))).await;
    }

    async fn headroom(&self, via: &str) -> std::result::Result<Pressure, Halt> {
        let mut load = self.inner.read_pressure(via);
        if !load.congested {
            return Ok(load);
        }
        let deadline = Instant::now() + Duration::from_millis(CONGESTED_WAIT_MS);
        while load.congested && Instant::now() < deadline {
            self.check()?;
            let left = deadline.saturating_duration_since(Instant::now()).as_millis() as u64;
            self.sleep(CONGESTED_STEP_MS.min(left)).await;
            self.check()?;
            load = self.inner.read_pressure(via);
        }
        Ok(load)
    }

    /// One capture at a time per display: a caller with the same wishes shares it, another waits its turn.
    async fn grab(&self, display: &str, size: Size) -> std::result::Result<Arc<Frame>, Halt> {
        let key = format!("{}x{}", size.max_width, size.quality);
        loop {
            let joined = {
                let mut state = self.inner.state.lock();
                let entry = state.shots.entry(display.to_owned()).or_insert_with(new_entry);
                entry.inflight.as_mut().map(|flight| {
                    flight.waiters += 1;
                    (flight.id, flight.key.clone(), flight.fut.clone())
                })
            };
            let Some((id, other, fut)) = joined else { break };
            let _waiting = Waiting(self.inner.clone(), display.to_owned(), id);
            let out = self.within(fut).await?;
            if other == key {
                return out.map_err(Halt::from);
            }
        }
        self.check()?;
        let id = self.inner.next_id();
        let (inner, shown) = (self.inner.clone(), display.to_owned());
        let shot_key = key.clone();
        let fut: GrabFuture = async move {
            let out: Grabbed = inner.capture(&shown, size, &shot_key).await;
            let mut state = inner.state.lock();
            if let Some(entry) = state.shots.get_mut(&shown)
                && entry.inflight.as_ref().is_some_and(|flight| flight.id == id)
            {
                entry.inflight = None;
            }
            out
        }
        .boxed()
        .shared();
        {
            let mut state = self.inner.state.lock();
            let entry = state.shots.entry(display.to_owned()).or_insert_with(new_entry);
            entry.inflight = Some(Inflight { id, key, fut: fut.clone(), waiters: 1 });
        }
        let _waiting = Waiting(self.inner.clone(), display.to_owned(), id);
        self.within(fut).await?.map_err(Halt::from)
    }
}

fn new_entry() -> ShotEntry {
    let start = u32::from_le_bytes(bk_base::random_bytes::<4>()) % 1_000_000;
    ShotEntry { seq: i64::from(start), sizes: Vec::new(), inflight: None, unchanged: 0, last_width: 0, last_height: 0 }
}

/// A source's error as a phone may be told of it: a refusal as it is, anything else only if it is short.
fn told(error: Error) -> Error {
    if error.code() == Some("failure") {
        return error;
    }
    if js::len(error.message()) <= 200 && !error.is_system() { failure(error.message()) } else { failure("The screen couldn't be captured.") }
}

impl Inner {
    /// The mode may have been turned off, or the phone removed, while the picture was being taken: then it isn't sent.
    pub(crate) fn still_allowed(&self, device_id: &str) -> Result<()> {
        if let Some(tab) = self.host.tab() {
            tab.check_display()?;
        }
        self.need("view")?;
        if !self.host.paired(device_id) {
            return Err(failure("This phone isn't paired."));
        }
        Ok(())
    }

    pub(crate) fn read_pressure(&self, via: &str) -> Pressure {
        let raw = self.host.pressure(via);
        let level = if raw.level.is_finite() { raw.level.clamp(0.0, 1.0) } else { 0.0 };
        Pressure { level, congested: raw.congested }
    }

    /// Takes one picture and gives it its number.
    async fn capture(&self, display: &str, size: Size, key: &str) -> Grabbed {
        let Some(source) = self.source() else { return Err(failure(crate::capture::NO_VIEWING)) };
        let shot = source.frame(FrameRequest { display: display.to_owned(), max_width: size.max_width, quality: size.quality }).await.map_err(told)?;
        if shot.jpeg.is_empty() {
            return Err(failure("The screen couldn't be captured."));
        }
        // Only a picture that is a JPEG, and not huge, goes to a phone.
        if shot.jpeg.len() < 2 || shot.jpeg[0] != 0xff || shot.jpeg[1] != 0xd8 || shot.jpeg.len() > MAX_JPEG {
            return Err(failure("The screen's picture couldn't be used."));
        }
        let hash: String = Sha256::digest(&shot.jpeg).iter().map(|byte| format!("{byte:02x}")).collect();
        let mut state = self.state.lock();
        let entry = state.shots.entry(display.to_owned()).or_insert_with(new_entry);
        let before = entry.sizes.iter().position(|(name, _)| name == key).map(|at| entry.sizes.remove(at).1);
        let cursor = match before {
            Some(before) if before.hash == hash => before,
            _ => {
                entry.seq += 1;
                Cursor { hash, seq: entry.seq }
            }
        };
        let seq = cursor.seq;
        entry.sizes.push((key.to_owned(), cursor));
        if entry.sizes.len() > MAX_SIZES {
            entry.sizes.remove(0);
        }
        entry.last_width = shot.width;
        entry.last_height = shot.height;
        Ok(Arc::new(Frame { seq, jpeg: shot.jpeg, width: shot.width, height: shot.height }))
    }

    /// The next capture poll interval: it backs off while frames stay the same, and under transport pressure.
    pub(crate) fn poll_delay(&self, display: &str, level: f64) -> u64 {
        let unchanged = self.state.lock().shots.get(display).map_or(0, |entry| entry.unchanged);
        let base = if unchanged == 0 { POLL_MS } else { MAX_POLL_MS.min(POLL_MS * (1u64 << unchanged.min(4))) };
        if level >= 0.35 { MAX_POLL_MS.min(js::round(base as f64 * (1.0 + level)) as u64) } else { base }
    }

    /// A phone just acted on this display: look again at the normal pace, not the backed-off one.
    pub(crate) fn note_input(&self, display: &str, moving: bool) {
        let mut state = self.state.lock();
        if let Some(entry) = state.shots.get_mut(display) {
            entry.unchanged = 0;
        }
        if moving {
            state.motion.insert(display.to_owned(), Instant::now() + Duration::from_millis(MOTION_SETTLE_MS));
        }
    }

    /// The capture size for a display: lower quality while moving or under transport pressure.
    pub(crate) fn sized(&self, display: &str, size: Size, level: f64) -> Size {
        let next = pressure_sized(size, level);
        let mut state = self.state.lock();
        let Some(until) = state.motion.get(display).copied() else { return next };
        if Instant::now() >= until {
            state.motion.remove(display);
            return next;
        }
        if next.quality > MOTION_QUALITY { Size { quality: MOTION_QUALITY, ..next } } else { next }
    }

    fn count_unchanged(&self, display: &str, same: bool) {
        if let Some(entry) = self.state.lock().shots.get_mut(display) {
            entry.unchanged = if same { entry.unchanged + 1 } else { 0 };
        }
    }

    fn unchanged_reply(&self, display: &str, after: Option<f64>, activity: Option<Value>) -> Value {
        let (width, height) = self.state.lock().shots.get(display).map_or((0, 0), |entry| (entry.last_width, entry.last_height));
        let mut out = json!({ "seq": after.map_or(Value::Null, bk_base::json::number), "display": display, "width": width, "height": height });
        if let Some(activity) = activity {
            out["activity"] = activity;
        }
        out
    }
}

fn is_after(seq: i64, after: Option<f64>) -> bool {
    after == Some(seq as f64)
}

impl Screen {
    /// A frame for a viewer. An interactive viewer waits for a change; a paced preview (`wait: false`) samples once. `gone` is cancelled
    /// when the connection ends. `via` is how the call came (`"http"`, `"peer"` or `"relay"`).
    pub async fn frame(&self, device_id: &str, options: &Value, gone: Option<&CancellationToken>, via: &str) -> Result<Value> {
        let inner = &self.inner;
        inner.still_allowed(device_id)?;
        let size = Size { max_width: clamp(options.at("maxWidth"), 480.0, 1920.0, 1280), quality: clamp(options.at("quality"), 30.0, 85.0, 60) };
        let after = options.number("after").filter(|number| number.is_finite());
        let display_key = options.text("display").unwrap_or_default().to_owned();
        let reader = Arc::new(Reader {
            id: inner.next_id(),
            device_id: device_id.to_owned(),
            display_key,
            refresh: after.is_some(),
            superseded: false.into(),
            cancel: CancellationToken::new(),
        });
        {
            // Initial captures may be shared. Only supersede refreshes for the same display.
            let mut state = inner.state.lock();
            let older: Vec<u64> = state
                .readers
                .values()
                .filter(|old| old.device_id == device_id && old.display_key == reader.display_key && old.refresh)
                .map(|old| old.id)
                .collect();
            for id in older {
                if let Some(old) = state.readers.remove(&id) {
                    old.superseded.store(true, Ordering::SeqCst);
                    old.cancel.cancel();
                }
            }
            state.readers.insert(reader.id, reader.clone());
        }
        let _listed = Listed(inner.clone(), reader.id);
        let ctx = Ctx { inner: inner.clone(), reader, device_id: device_id.to_owned(), gone: gone.cloned() };
        let mut picked = options.text("display").filter(|id| !id.is_empty()).unwrap_or("1").to_owned();
        match self.frame_of(&ctx, options, size, after, via, &mut picked).await {
            Ok(answer) => Ok(answer),
            Err(Halt::Superseded) if after.is_some() => Ok(inner.unchanged_reply(&picked, after, inner.recent_activity())),
            Err(Halt::Superseded) => Err(failure("Screen frame superseded.")),
            Err(Halt::Error(error)) => Err(error),
        }
    }

    async fn frame_of(&self, ctx: &Ctx, options: &Value, size: Size, after: Option<f64>, via: &str, picked: &mut String) -> std::result::Result<Value, Halt> {
        let inner = &self.inner;
        let device_id = ctx.device_id.as_str();
        let activity = inner.recent_activity();
        if inner.source().is_none()
            && let Some(frame) = inner.fresh_cua(Duration::from_secs(20))
        {
            ctx.check()?;
            inner.watch_default(device_id);
            let mut out = json!({ "seq": frame.0, "display": "1", "width": frame.2, "height": frame.3 });
            if !is_after(frame.0, after) {
                out["jpeg"] = STANDARD.encode(&frame.1).into();
            }
            if let Some(activity) = activity {
                out["activity"] = activity;
            }
            return Ok(out);
        }
        let display: Display = ctx.within(inner.pick(options.at("display"))).await??;
        picked.clone_from(&display.id);
        ctx.check()?;
        inner.watch_default(device_id);
        let mut load = ctx.headroom(via).await?;
        if load.congested && after.is_some() {
            return Ok(inner.unchanged_reply(&display.id, after, activity));
        }
        let mut shot = ctx.grab(&display.id, inner.sized(&display.id, size, load.level)).await?;
        inner.count_unchanged(&display.id, is_after(shot.seq, after));
        let mut grabbed_at = Instant::now();
        let until = Instant::now() + Duration::from_millis(WAIT_MS);
        let start_activity = inner.state.lock().activity_seq;
        while !options.no("wait") && is_after(shot.seq, after) && inner.state.lock().activity_seq == start_activity && Instant::now() < until {
            ctx.check()?;
            // Wake at the normal pace, but capture only once the backed-off delay has passed, so input (which resets the delay through
            // `note_input`) shows within one POLL_MS on a quiet screen.
            ctx.sleep(POLL_MS.min(until.saturating_duration_since(Instant::now()).as_millis() as u64)).await;
            ctx.check()?;
            load = inner.read_pressure(via);
            if load.congested && after.is_some() {
                return Ok(inner.unchanged_reply(&display.id, after, inner.recent_activity()));
            }
            if Instant::now() < until && grabbed_at.elapsed().as_millis() < u128::from(inner.poll_delay(&display.id, load.level)) {
                continue;
            }
            shot = ctx.grab(&display.id, inner.sized(&display.id, size, load.level)).await?;
            grabbed_at = Instant::now();
            inner.count_unchanged(&display.id, is_after(shot.seq, after));
        }
        ctx.check()?;
        let latest = inner.recent_activity();
        let fresh = inner.fresh_background_cua(latest.as_ref());
        if let (Some((seq, jpeg, width, height)), Some(latest)) = (fresh, &latest)
            && is_after(shot.seq, after)
        {
            let seq = (shot.seq + 1).max(seq);
            return Ok(json!({
                "seq": seq,
                "display": display.id,
                "width": if width != 0 { width } else { shot.width },
                "height": if height != 0 { height } else { shot.height },
                "jpeg": STANDARD.encode(&jpeg),
                "activity": latest,
            }));
        }
        let mut out = json!({ "seq": shot.seq, "display": display.id, "width": shot.width, "height": shot.height });
        if !is_after(shot.seq, after) {
            out["jpeg"] = STANDARD.encode(&shot.jpeg).into();
        }
        if let Some(latest) = latest {
            out["activity"] = latest;
        }
        Ok(out)
    }
}
