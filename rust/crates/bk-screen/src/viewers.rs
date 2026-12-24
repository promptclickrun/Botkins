//! Who is looking, and what a phone does: viewers with a short lease, input that runs one call at a time in the order it came, and
//! everything let go when the viewer leaves (`watch`, `stop`, `endViewer`, `cancelInput`, `release`, `input` and `post` of `link/screen.mjs`).

use std::{
    future::Future,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};

use bk_base::{Result, Value};
use bk_core::BoxFuture;
use futures_util::future::FutureExt;
use tokio::sync::oneshot;

use crate::{
    Screen, failure,
    input::{Event, InjectJob, MAX_EXPANDED, NEED_ACCESSIBILITY, Pointer, clean_events},
    screen::{Held, Inner, Job, MAX_PENDING, Tail, Viewer, event_at},
};

/// Takes a finished (or abandoned) input call out of the list, and lets the next one go.
struct Running {
    inner: Arc<Inner>,
    job: Arc<Job>,
    _next: oneshot::Sender<()>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.inner.state.lock().inputs.retain(|job| !Arc::ptr_eq(job, &self.job));
    }
}

impl Inner {
    /// Takes the place at the end of the queue. The returned future finishes when everything before it has.
    fn join_queue(&self) -> (Tail, oneshot::Sender<()>) {
        let (next, done) = oneshot::channel::<()>();
        let mut state = self.state.lock();
        let before = state.tail.replace(done.shared());
        let before = before.unwrap_or_else(|| {
            let (_, ready) = oneshot::channel::<()>();
            ready.shared()
        });
        (before, next)
    }

    /// A device asked for a frame: it is viewing until the lease passes without another.
    pub(crate) fn watch(self: &Arc<Self>, device_id: &str, lifetime_ms: u64) {
        let mut state = self.state.lock();
        let (since, started) = match state.viewing.remove(device_id) {
            Some(old) => {
                old.timer.abort();
                (old.since, false)
            }
            None => (bk_base::now_ms(), true),
        };
        let (weak, device) = (Arc::downgrade(self), device_id.to_owned());
        let timer = self.runtime.spawn(async move {
            tokio::time::sleep(Duration::from_millis(lifetime_ms)).await;
            if let Some(inner) = weak.upgrade() {
                // Expire the viewer and any held input. A slow first capture may still finish.
                inner.end_viewer(&device);
            }
        });
        state.viewing.insert(device_id.to_owned(), Viewer { since, timer: timer.abort_handle() });
        drop(state);
        if started {
            self.host.emit(device_id, true);
        }
    }

    pub(crate) fn watch_default(self: &Arc<Self>, device_id: &str) {
        self.watch(device_id, self.config.idle.as_millis() as u64);
    }

    /// Takes readers out and tells them to stop: all of them, or a device's.
    fn drop_readers(&self, device_id: Option<&str>) {
        let mut state = self.state.lock();
        let gone: Vec<u64> = state.readers.values().filter(|reader| device_id.is_none_or(|id| reader.device_id == id)).map(|reader| reader.id).collect();
        for id in gone {
            if let Some(reader) = state.readers.remove(&id) {
                reader.cancel.cancel();
            }
        }
    }

    pub(crate) fn stop(self: &Arc<Self>, device_id: &str) {
        self.drop_readers(Some(device_id));
        self.end_viewer(device_id);
    }

    pub(crate) fn end_viewer(self: &Arc<Self>, device_id: &str) {
        if let Some(tab) = self.host.tab() {
            tab.drop_viewer(Some(device_id));
        }
        self.video.close(device_id, None);
        // A phone that lets go of the screen lets go of the mouse button too.
        self.cancel_input(Some(device_id));
        let viewer = self.state.lock().viewing.remove(device_id);
        let Some(viewer) = viewer else { return };
        viewer.timer.abort();
        self.host.emit(device_id, false);
    }

    pub(crate) fn stop_all(self: &Arc<Self>) {
        if let Some(tab) = self.host.tab() {
            tab.drop_viewer(None);
        }
        self.video.close_all();
        self.drop_readers(None);
        let ids: Vec<String> = self.state.lock().viewing.keys().cloned().collect();
        for id in ids {
            self.stop(&id);
        }
        self.cancel_input(None);
    }

    /// Stops queued actions. A down can already be in the injector: its up goes after that batch and before input from any viewer
    /// opened later.
    pub(crate) fn cancel_input(self: &Arc<Self>, device_id: Option<&str>) {
        let release = {
            let state = self.state.lock();
            let mut release = state.held.as_ref().is_some_and(|held| device_id.is_none_or(|id| held.device_id == id));
            for job in &state.inputs {
                if device_id.is_some_and(|id| job.device_id != id) {
                    continue;
                }
                job.stopped.store(true, Ordering::SeqCst);
                release = true;
            }
            release
        };
        if release {
            let (before, next) = self.join_queue();
            let (inner, device) = (self.clone(), device_id.map(str::to_owned));
            self.runtime.spawn(async move {
                let _ = before.await;
                if let Err(error) = inner.release(device.as_deref()).await {
                    inner.log(&format!("screen: {}", error.message()));
                }
                drop(next);
            });
        }
    }

    /// Lets go of the button a phone holds (all phones' when no device is named).
    pub(crate) async fn release(&self, device_id: Option<&str>) -> Result<()> {
        let held = {
            let mut state = self.state.lock();
            if state.held.as_ref().is_none_or(|held| device_id.is_some_and(|id| held.device_id != id)) {
                return Ok(());
            }
            state.held.take()
        };
        let Some(held) = held else { return Ok(()) };
        let inject = self.injector()?;
        let job = InjectJob {
            display: held.display.clone(),
            displays: vec![held.display],
            bounds: None,
            events: vec![Event::Pointer { kind: Pointer::Up, x: held.x, y: held.y, drag: false }],
            release: true,
        };
        inject.inject(job).await
    }

    async fn post(self: &Arc<Self>, job: &Arc<Job>, display_id: &Value, events: &Value) -> Result<()> {
        let device_id = job.device_id.as_str();
        let check = || -> Result<()> {
            if let Some(tab) = self.host.tab() {
                tab.check_display()?;
            }
            if !self.host.paired(device_id) {
                return Err(failure("This phone isn't paired."));
            }
            self.need("control")?;
            if job.stopped.load(Ordering::SeqCst) {
                return Err(failure("Screen control stopped."));
            }
            Ok(())
        };
        check()?;
        // Checked before anything is posted, so a call with one bad action does nothing at all.
        let held = self.state.lock().held.is_some();
        let clean = clean_events(events, held)?;
        if clean.events.len() > MAX_EXPANDED {
            return Err(failure("Too much to type at once."));
        }
        let display = self.pick(display_id).await?;
        if let Some(problem) = self.control_problem() {
            return Err(failure(&problem));
        }
        if !self.accessibility(self.source().as_ref(), None).await {
            return Err(failure(NEED_ACCESSIBILITY));
        }
        if clean.events.is_empty() {
            return Ok(());
        }
        check()?;
        self.host.before_input().await?;
        check()?;
        let inject = self.injector()?;
        let displays = self.displays().await?;
        check()?;
        let bounds = match self.source() {
            Some(source) => source.input_bounds(&display.id)?,
            None => None,
        };
        let moving = clean.events.iter().any(|event| matches!(event, Event::Scroll { .. } | Event::Pointer { kind: Pointer::Move, drag: true, .. }));
        let last = event_at(&clean.events);
        inject.inject(InjectJob { display: display.clone(), displays, bounds, events: clean.events, release: false }).await?;
        self.note_input(&display.id, moving);
        let held = clean.pressed.then_some(last).flatten().map(|(x, y)| Held { device_id: device_id.to_owned(), display, x, y });
        let holds = held.is_some();
        self.state.lock().held = held;
        // The phone left, or control was turned off, while this was being posted: let go at once.
        if holds && (self.host.mode() != "control" || !self.host.paired(device_id)) {
            self.release(Some(device_id)).await?;
        }
        Ok(())
    }
}

impl Screen {
    /// A device asked for something: it is viewing for `lifetime_ms` more (the lease when none is given).
    pub fn watch(&self, device_id: &str, lifetime_ms: Option<u64>) {
        match lifetime_ms {
            Some(ms) => self.inner.watch(device_id, ms),
            None => self.inner.watch_default(device_id),
        }
    }

    /// A device stops looking: its waiting frames end, its video and its held button are let go.
    pub fn stop(&self, device_id: &str) {
        self.inner.stop(device_id);
    }

    /// A device lost its right to the screen (unpaired, removed, its session ended): it sees and does nothing more from now.
    pub fn forget(&self, device_id: &str) {
        self.inner.stop(device_id);
    }

    /// Ends every viewer and stops everything.
    pub fn stop_all(&self) {
        self.inner.stop_all();
    }

    /// Who is viewing: `(device id, since in ms)`.
    pub fn viewers(&self) -> Vec<(String, i64)> {
        self.inner.state.lock().viewing.iter().map(|(id, viewer)| (id.clone(), viewer.since)).collect()
    }

    /// The person changed the mode.
    pub fn mode_changed(&self) {
        let inner = &self.inner;
        if let Some(tab) = inner.host.tab() {
            tab.drop_viewer(None);
        }
        {
            let mut state = inner.state.lock();
            state.displays = None;
            state.lookups = None;
        }
        if inner.host.mode() == "off" {
            inner.stop_all();
        } else {
            inner.cancel_input(None);
        }
    }

    /// Stops what the screen does while the browser is parked for private entry: pictures, video, input in the queue. The future ends when
    /// the queue is empty.
    pub fn pause(&self) -> BoxFuture<()> {
        let inner = &self.inner;
        inner.drop_readers(None);
        inner.video.close_all();
        inner.cancel_input(None);
        let before = {
            let mut state = inner.state.lock();
            state.cua_frame = None;
            state.bot_activity = None;
            state.tail.clone()
        };
        Box::pin(async move {
            if let Some(before) = before {
                let _ = before.await;
            }
        })
    }

    /// Posts a phone's clicks, scrolls and typing. Calls run one at a time, in the order they were made, and at most 8 wait. A call
    /// whose phone is gone, or whose mode is no longer "control", is skipped. The place in the queue is taken when this is called, not
    /// when the future is first polled.
    pub fn input(&self, device_id: &str, display_id: &Value, events: &Value) -> impl Future<Output = Result<()>> + Send + 'static + use<> {
        let inner = self.inner.clone();
        let registered = {
            let mut state = inner.state.lock();
            if state.inputs.len() >= MAX_PENDING {
                None
            } else {
                let job = Arc::new(Job { device_id: device_id.to_owned(), stopped: false.into() });
                state.inputs.push(job.clone());
                Some(job)
            }
        };
        let queued = registered.map(|job| {
            let (before, next) = inner.join_queue();
            (job, before, next)
        });
        let (display_id, events) = (display_id.clone(), events.clone());
        async move {
            let Some((job, before, next)) = queued else { return Err(failure("Too many actions are waiting. Try again in a moment.")) };
            let _running = Running { inner: inner.clone(), job: job.clone(), _next: next };
            let _ = before.await;
            inner.post(&job, &display_id, &events).await
        }
    }

    /// The screen's viewers and input stop; this is what to call when the screen goes away.
    pub fn dispose(&self) {
        self.inner.stop_all();
    }
}
