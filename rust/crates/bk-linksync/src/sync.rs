//! Keeping devices in step: a device asks for what it hasn't got, and waits for it when there is
//! nothing yet, or follows and is sent it as it comes.
//!
//! One task makes the parts again when something changed, and only while somebody waits. Each wait
//! is a future of its own. It looks when the parts were made anew, when what it held back is due,
//! and at no other time.
//!
//! Follows `sync`, `follow`, `refresh` and `schedulePump` in desktop/desktop/link/server.mjs.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Result, Value, js, now_ms};
use bk_core::{BoxFuture, Following, Workspace};
use bk_engine::TurnEngine;
use bk_linkextras::PRESSURE_DECAY_MS;
use parking_lot::Mutex;
use tokio::{
    sync::watch,
    time::{Instant, sleep, sleep_until},
};
use tokio_util::sync::CancellationToken;

use crate::{
    inbox::Inbox,
    news::{News, Pace, news},
    pages::Transfer,
    parts::{Build, Parts},
    session::{Asked, MAX_WAIT_MS, Place, Session, Wait, Watch},
    side::Side,
    text::reply_pace_ms,
    views::Views,
};

/// Changes are gathered for this long before the parts are made again.
const GATHER: Duration = Duration::from_millis(60);
/// A build that costs this much is followed by a pause of several times as long, so that the parts
/// never take more than a fifth of the host's time. A cheaper one is not.
const COSTLY: Duration = Duration::from_millis(25);
const PAUSE_FACTOR: u32 = 4;
const LONGEST_PAUSE: Duration = Duration::from_secs(1);

/// Through the relay each answer costs messages: this is the shortest time between two.
const RELAY_POLL_MS: i64 = 250;
const RELAY_FOLLOW_MS: i64 = 100;
/// A follow says that it is there after so long with nothing to tell.
const FOLLOW_QUIET_MS: i64 = 25_000;
const BROWSER_FOLLOW_QUIET_MS: i64 = 32_000;
const FOLLOW_LIFE: Duration = Duration::from_secs(4 * 60);
/// For so long after a large transfer the way counts as busy.
const BULK_DECAY_MS: i64 = 1_500;

/// How a call came.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Via {
    Direct,
    Peer,
    Relay,
}

/// The way on which a follow is sent what is new.
pub trait Push: Send + Sync {
    /// Whether another piece can go now: the ones before it have left.
    fn is_ready(&self) -> bool;
    /// Waits until one can.
    fn ready(&self) -> BoxFuture<()>;
    /// Waits until none ever can again: the way the call came is gone, whether or not somebody still
    /// waits for its answer on another one.
    fn closed(&self) -> BoxFuture<()> {
        Box::pin(std::future::pending())
    }
    /// Sends a piece: the text of an answer. `news` is false for a sign of life.
    fn send(&self, text: String, news: bool);
    /// How congested the way is, from 0 to 1.
    fn pressure(&self) -> f64;
}

/// Who asks for news, and how.
pub struct Asking {
    pub session: Arc<Session>,
    /// The number of the call in its session: a later one stands above an earlier one, whichever
    /// comes first.
    pub seq: Option<u64>,
    pub via: Via,
    /// Fires when nobody waits for the answer any more.
    pub gone: CancellationToken,
}

/// The way an answer takes, and the shortest time between two on it.
#[derive(Clone, Copy)]
struct Way<'a> {
    place: Place,
    via: Via,
    push: Option<&'a dyn Push>,
    interval: i64,
}

/// What a follow waits for next.
enum Until {
    /// The device keeps up again.
    Ready,
    /// A time, whatever happens before it.
    Time(i64),
    /// Something new, or a time.
    News(i64),
}

struct Board {
    parts: Parts,
    views: Views,
    following: Following,
    side_rev: u64,
    /// A session looks at other things than before.
    stale: bool,
    built: bool,
    /// Which build this is.
    number: u64,
    pause: Pause,
}

/// When the parts may be made again for a change alone.
#[derive(Default)]
struct Pause {
    /// Not before this.
    next: Option<Instant>,
    /// Nobody brings that forward again before this.
    hurried: Option<Instant>,
}

impl Pause {
    /// They were made, and that cost so much.
    fn made(&mut self, cost: Duration, now: Instant) {
        self.next = (cost >= COSTLY).then(|| now + (cost * PAUSE_FACTOR).min(LONGEST_PAUSE));
    }

    /// When what changed `now` is told.
    fn due(&self, now: Instant) -> Instant {
        self.next.map_or(now + GATHER, |next| next.max(now + GATHER))
    }

    /// Ends the pause, at most once in the time of the longest one. Whether it did.
    fn hurry(&mut self, now: Instant) -> bool {
        if self.due(now) <= now + GATHER || self.hurried.is_some_and(|until| until > now) {
            return false;
        }
        *self = Self { next: None, hurried: Some(now + LONGEST_PAUSE) };
        true
    }
}

pub struct LinkSync {
    ws: Arc<Workspace>,
    engine: Arc<TurnEngine>,
    pub(crate) side: Arc<dyn Side>,
    board: Mutex<Board>,
    /// The number of the last build.
    builds: watch::Sender<u64>,
    /// How many wait now.
    waiting: watch::Sender<usize>,
    /// What the parts are waited for was put off: the builder looks again.
    nudged: tokio::sync::Notify,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    count: AtomicU64,
    relay: std::sync::OnceLock<Box<dyn Fn() -> f64 + Send + Sync>>,
    pub(crate) bulk: Mutex<u32>,
}

/// CPU time of this thread. On a busy computer a build takes long and still costs little.
fn cpu_time() -> Duration {
    #[cfg(unix)]
    {
        let time = rustix::time::clock_gettime(rustix::time::ClockId::ThreadCPUTime);
        Duration::new(u64::try_from(time.tv_sec).unwrap_or(0), u32::try_from(time.tv_nsec).unwrap_or(0))
    }
    #[cfg(windows)]
    {
        bk_base::os::thread_cpu_time()
    }
}

/// A wait that is counted, and let go of however it ends.
struct Waiting<'a> {
    sync: &'a LinkSync,
    session: Arc<Session>,
    id: u64,
    end: CancellationToken,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        let mut watch = self.session.watch.lock();
        watch.waits.retain(|wait| wait.id != self.id);
        if watch.follow.as_ref().is_some_and(|follow| follow.id == self.id) {
            watch.follow = None;
        }
        drop(watch);
        self.sync.waiting.send_modify(|count| *count -= 1);
    }
}

async fn after(ms: i64) {
    sleep(Duration::from_millis(u64::try_from(ms).unwrap_or(0))).await;
}

impl LinkSync {
    /// `epoch` is new with every start of the host: what a device holds from before is not believed.
    pub fn new(ws: Arc<Workspace>, engine: Arc<TurnEngine>, side: Arc<dyn Side>, epoch: String, inbox: Inbox) -> Arc<Self> {
        let following = ws.notices.follow();
        let board = Board {
            parts: Parts::new(epoch, inbox),
            views: Views::default(),
            following,
            side_rev: 0,
            stale: false,
            built: false,
            number: 0,
            pause: Pause::default(),
        };
        Arc::new(Self {
            ws,
            engine,
            side,
            board: Mutex::new(board),
            builds: watch::channel(0).0,
            waiting: watch::channel(0).0,
            nudged: tokio::sync::Notify::new(),
            sessions: Mutex::default(),
            count: AtomicU64::new(0),
            relay: std::sync::OnceLock::new(),
            bulk: Mutex::new(0),
        })
    }

    pub fn epoch(&self) -> String {
        self.board.lock().parts.epoch.clone()
    }

    /// The value of a part of the owner's, as it was built last. Not for who builds the parts.
    pub fn part(&self, name: &str) -> Value {
        self.board.lock().parts.value(name)
    }

    pub fn session(&self, id: &str, device: &str) -> Arc<Session> {
        let mut sessions = self.sessions.lock();
        sessions.entry(id.to_owned()).or_insert_with(|| Session::new(id, device)).clone()
    }

    /// A session is over: whatever it has waiting ends.
    pub fn end_session(&self, id: &str) {
        let Some(session) = self.sessions.lock().remove(id) else { return };
        session.over.cancel();
        session.watch.lock().end_all();
        self.ws.store().look_again();
    }

    /// Ends what is kept for a device that isn't paired any more.
    pub fn forget_device(&self, device: &str) {
        let ids: Vec<String> = self.sessions.lock().values().filter(|session| session.device == device).map(|session| session.id.clone()).collect();
        for id in ids {
            self.end_session(&id);
        }
        self.board.lock().views.forget(device);
    }

    /// How often the parts were made, and how many wait for them now.
    pub fn builds(&self) -> u64 {
        *self.builds.borrow()
    }

    pub fn waiting(&self) -> usize {
        *self.waiting.borrow()
    }

    /// How many sessions are open.
    pub fn sessions(&self) -> usize {
        self.sessions.lock().len()
    }

    /// Who can say how congested the relay is now, from 0 to 1.
    pub fn set_relay_pressure(&self, level: impl Fn() -> f64 + Send + Sync + 'static) {
        let _ = self.relay.set(Box::new(level));
    }

    /// How loaded a way is for large things beside the replies: the relay's queue, and what large
    /// things are on their way now. From 0 to 1.
    pub fn load(&self, via: Via) -> f64 {
        let relay = via == Via::Relay;
        let large = if *self.bulk.lock() == 0 {
            0.0
        } else if relay {
            0.5
        } else {
            0.35
        };
        self.relay.get().filter(|_| relay).map_or(0.0, |level| level()).max(large)
    }

    /// A device was there just now.
    pub fn heard(&self, device: &str) {
        self.side.heard(device);
    }

    // ── making the parts ────────────────────────────────────────────────────────────────────────

    /// Makes the parts again when something changed, as long as somebody waits. Runs until the host
    /// closes.
    pub async fn run(self: Arc<Self>) {
        let closing = self.ws.closing().clone();
        let mut changes = self.ws.notices.changes();
        let mut side = self.side.changes();
        let mut waiting = self.waiting.subscribe();
        loop {
            // Nobody looks: nothing is made, however much happens.
            let somebody = async { waiting.wait_for(|count| *count > 0).await.is_ok() };
            let there = tokio::select! { there = somebody => there, () = closing.cancelled() => false };
            if !there {
                return;
            }
            changes.mark_unchanged();
            side.mark_unchanged();
            if !self.is_dirty() {
                tokio::select! {
                    changed = changes.changed() => if changed.is_err() { return },
                    _ = side.changed() => {}
                    () = self.nudged.notified() => {}
                    _ = waiting.wait_for(|count| *count == 0) => {}
                    () = closing.cancelled() => return,
                }
                continue;
            }
            // What changes together is told together, and a costly build has its pause.
            let due = self.board.lock().pause.due(Instant::now());
            tokio::select! {
                () = sleep_until(due) => {}
                // The pause may be over sooner.
                () = self.nudged.notified() => continue,
                () = closing.cancelled() => return,
            }
            let sync = self.clone();
            // The state of a large workspace takes a while to read: not on a thread that answers.
            let _ = tokio::task::spawn_blocking(move || {
                let mut board = sync.board.lock();
                if *sync.waiting.borrow() > 0 && sync.differs(&board) {
                    sync.build(&mut board, &[], &[]);
                }
            })
            .await;
        }
    }

    /// A device sent something to a chat it follows: the parts that show it don't wait for the end of
    /// the pause after a costly build. All devices together get this once a second, so many that send
    /// at once stay paced.
    pub(crate) fn hurry(&self, session: &Session, chat: &str) {
        let follows = {
            let watch = session.watch.lock();
            watch.waits.iter().chain(&watch.follow).any(|wait| wait.watching.iter().any(|watched| watched == chat))
        };
        if follows && self.board.lock().pause.hurry(Instant::now()) {
            self.nudged.notify_one();
        }
    }

    fn differs(&self, board: &Board) -> bool {
        board.stale || !board.built || board.following.has_changed() || board.side_rev != self.side.revision()
    }

    fn is_dirty(&self) -> bool {
        self.differs(&self.board.lock())
    }

    /// Has the parts ready for a session that looks at these chats. A chat that is looked at for the
    /// first time never waits; a change can, for the pause after a costly build.
    fn refresh(&self, board: &mut Board, watching: &[String], reasoning: &[String]) {
        let missing = !board.parts.has(watching, reasoning);
        if !missing && !self.differs(board) {
            return;
        }
        if !missing && board.pause.next.is_some_and(|next| Instant::now() < next) {
            self.nudged.notify_one();
            return;
        }
        self.build(board, watching, reasoning);
    }

    /// The chats that a device shows or keeps warm, by the same leases that keep a page in the next
    /// build, each with the time its lease ends. One that a call waits for has no end.
    ///
    /// Read before taking workspace state: a device can be answering a call under its watch lock.
    pub fn watched_chats(&self) -> HashMap<String, i64> {
        let now = now_ms();
        let mut chats: HashMap<String, i64> = HashMap::new();
        let mut hold = |id: &String, until: i64| {
            let held = chats.entry(id.clone()).or_insert(until);
            *held = until.max(*held);
        };
        for session in self.sessions.lock().values() {
            let watch = session.watch.lock();
            if watch.watch_until > now {
                watch.watching.iter().chain(&watch.reasoning_watch).chain(&watch.keep_page).for_each(|id| hold(id, watch.watch_until));
            }
            for wait in watch.waits.iter().chain(&watch.follow) {
                wait.watching.iter().chain(&wait.reasoning).for_each(|id| hold(id, i64::MAX));
            }
        }
        chats
    }

    fn extend_watches(&self, watching: &mut HashSet<String>, reasoning: &mut HashSet<String>, pages: &mut HashSet<String>) {
        // A device is without a wait for a moment while its answer is on the way.
        let now = now_ms();
        for session in self.sessions.lock().values() {
            let watch = session.watch.lock();
            if watch.watch_until > now {
                watching.extend(watch.watching.iter().cloned());
                reasoning.extend(watch.reasoning_watch.iter().cloned());
                pages.extend(watch.keep_page.iter().cloned());
            }
            for wait in watch.waits.iter().chain(&watch.follow) {
                watching.extend(wait.watching.iter().cloned());
                reasoning.extend(wait.reasoning.iter().cloned());
            }
        }
    }

    fn build(&self, board: &mut Board, watching: &[String], reasoning: &[String]) {
        let begun = cpu_time();
        let mut build = Build {
            ws: &self.ws,
            engine: &self.engine,
            side: &*self.side,
            marks: self.ws.notices.take_all(&mut board.following),
            watching: watching.iter().cloned().collect(),
            reasoning: reasoning.iter().cloned().collect(),
            pages: HashSet::new(),
        };
        board.side_rev = self.side.revision();
        board.stale = false;
        board.built = true;
        self.extend_watches(&mut build.watching, &mut build.reasoning, &mut build.pages);
        build.pages.retain(|id| !build.watching.contains(id) && !build.reasoning.contains(id));
        board.parts.build(&build);
        let cost = cpu_time().saturating_sub(begun);
        board.pause.made(cost, Instant::now());
        board.number += 1;
        self.builds.send_replace(board.number);
    }

    // ── what a device is sent ───────────────────────────────────────────────────────────────────

    fn quiet(&self) -> String {
        format!("{{\"epoch\":{},\"v\":null,\"parts\":{{}}}}", js::quoted(&self.epoch()))
    }

    /// How congested the way of a session is: the relay's queue, its own stream's, and what large
    /// things it carries now or carried a moment ago.
    fn pressure(&self, watch: &Watch, way: Way<'_>) -> f64 {
        let now = now_ms();
        let relay = way.via == Via::Relay;
        let mut level = self.relay.get().filter(|_| relay).map_or(0.0, |level| level());
        level = level.max(way.push.map_or(0.0, Push::pressure));
        let fades =
            |since: Option<i64>, for_ms: i64| since.map(|since| now - since).filter(|age| *age < for_ms).map_or(0.0, |age| 1.0 - age as f64 / for_ms as f64);
        level = level.max(0.7 * fades(watch.last_stall, PRESSURE_DECAY_MS));
        if watch.bulk_in_flight > 0 || (relay && *self.bulk.lock() > 0) {
            level = level.max(if relay { 0.5 } else { 0.35 });
        } else {
            level = level.max(if relay { 0.35 } else { 0.25 } * fades(watch.last_bulk, BULK_DECAY_MS));
        }
        level.clamp(0.0, 1.0)
    }

    /// Looks for what this wait hasn't got. Gives the number of the build it looked at. `fresh`:
    /// what is due now is told as it is now. Woken by a build, it is told of that build: otherwise
    /// each of many waits would have the parts made once more.
    fn look(&self, session: &Arc<Session>, asked: &mut Asked, way: Way<'_>, throttle: bool, fresh: bool) -> Result<(u64, News)> {
        let mut board = self.board.lock();
        if fresh {
            self.refresh(&mut board, &[], &[]);
        }
        self.look_at(&mut board, session, asked, way, throttle)
    }

    fn look_at(&self, board: &mut Board, session: &Arc<Session>, asked: &mut Asked, way: Way<'_>, throttle: bool) -> Result<(u64, News)> {
        let mut watch = session.watch.lock();
        let Board { parts, views, number, .. } = board;
        if watch.is_over(way.place) {
            // What it took of a thought that is told once would be missing for the later one.
            return Ok((*number, News::Nothing));
        }
        let reply = reply_pace_ms(way.via == Via::Relay, self.pressure(&watch, way));
        let news = news(parts, views, &*self.side, session, &mut watch, asked, Pace { throttle, interval: way.interval, reply })?;
        Ok((*number, news))
    }

    /// Whether a call is over before it was answered: a later one took its place, or its session ended.
    fn is_over(asking: &Asking, place: Place) -> bool {
        asking.session.over.is_cancelled() || asking.session.watch.lock().is_over(place)
    }

    /// Reads a request, has the parts ready for it and looks at them for the first time. Nothing when
    /// a later one was let in meanwhile.
    async fn begin(self: &Arc<Self>, asking: &Asking, request: &Value, way: Way<'_>, throttle: bool) -> Result<Option<(Asked, u64, News)>> {
        if !self.board.lock().built {
            // The first time every chat is looked at, on disk where it has to be.
            let sync = self.clone();
            let first = move || {
                let mut board = sync.board.lock();
                if !board.built {
                    sync.build(&mut board, &[], &[]);
                }
            };
            tokio::task::spawn_blocking(first).await.map_err(|error| Error::new(error.to_string()))?;
        }
        let session = &asking.session;
        let small = matches!(self.side.device_kind(&session.device).as_deref(), Some("gadget" | "browser"));
        let mut board = self.board.lock();
        let (mut asked, reasoning) = {
            let mut watch = session.watch.lock();
            // A call that comes after its session ended takes nothing in either.
            if watch.is_over(way.place) || session.over.is_cancelled() {
                return Ok(None);
            }
            let taken = watch.take(request, small, way.push.is_some(), &board.parts.epoch, board.parts.version, now_ms());
            board.stale |= taken.changes_parts;
            if taken.looks_away {
                self.ws.store().look_again();
            }
            (taken.asked, watch.reasoning_watch.clone())
        };
        let watching = asked.watching.clone();
        self.refresh(&mut board, &watching, &reasoning);
        let (number, news) = self.look_at(&mut board, session, &mut asked, way, throttle)?;
        Ok(Some((asked, number, news)))
    }

    /// Keeps a call among those that wait, so that what it looks at is built. Nothing when a later one
    /// took its place.
    fn wait(&self, session: &Arc<Session>, asked: &Asked, place: Place) -> Option<Waiting<'_>> {
        let id = self.count.fetch_add(1, Ordering::Relaxed);
        let end = CancellationToken::new();
        let mut watch = session.watch.lock();
        if watch.is_over(place) || session.over.is_cancelled() {
            return None;
        }
        let wait = Wait { id, watching: asked.watching.clone(), reasoning: watch.reasoning_watch.clone(), end: end.clone() };
        if place.exclusive {
            watch.follow = Some(wait);
        } else {
            watch.make_room();
            watch.waits.push(wait);
        }
        drop(watch);
        self.waiting.send_modify(|count| *count += 1);
        Some(Waiting { sync: self, session: session.clone(), id, end })
    }

    /// The four spaces of a person are there before their device is first sent its parts.
    async fn ready_spaces(&self, asking: &Asking) {
        if let Some(principal) = self.side.principal(&asking.session.device) {
            self.side.ready_spaces(principal.person()).await;
        }
    }

    /// Answers `link.sync`: at once when there is something, else when there is, or after `wait`.
    /// The answer is JSON.
    pub async fn sync(self: &Arc<Self>, asking: Asking, request: &Value) -> Result<String> {
        if request.yes("pages") && request.get("batch").is_some() {
            return Transfer::next(&asking.session, &*self.side, request);
        }
        let Some(place) = asking.session.watch.lock().admit(asking.seq, request.yes("pages")) else { return Ok(self.quiet()) };
        if request.yes("pages") && request.yes("probe") {
            return Ok(r#"{"awake":true}"#.into());
        }
        self.ready_spaces(&asking).await;
        let way = Way { place, via: asking.via, push: None, interval: if asking.via == Via::Relay { RELAY_POLL_MS } else { 0 } };
        let patience = js::to_number(request.get("wait").unwrap_or(&Value::Null));
        let waits = patience > 0.0;
        let throttle = waits || way.interval > 0;
        let Some((mut asked, mut number, mut news)) = self.begin(&asking, request, way, throttle).await? else { return Ok(self.quiet()) };
        let soon = match news {
            News::Text { text, .. } => return Ok(text),
            // One who doesn't wait asks only for what is there. What is due in a moment is given
            // too, before a device in the background goes back to sleep.
            News::Later(ms) if ms <= way.interval => Some(ms),
            _ => None,
        };
        if !waits && soon.is_none() {
            return Ok(self.quiet());
        }
        let Some(mine) = self.wait(&asking.session, &asked, place) else { return Ok(self.quiet()) };
        let mut builds = self.builds.subscribe();
        let until = if waits { patience.min(MAX_WAIT_MS as f64) as i64 } else { soon.unwrap_or(0) };
        let over = after(until);
        tokio::pin!(over);
        loop {
            let due = if let News::Later(ms) = news { Some(ms) } else { None };
            // Whether its own time came, and not another build.
            let own = tokio::select! {
                biased;
                () = mine.end.cancelled() => return Ok(self.quiet()),
                () = asking.gone.cancelled() => return Ok(self.quiet()),
                () = &mut over => {
                    // Whoever asked for what is due in a moment gets it now.
                    if !waits && let (_, News::Text { text, .. }) = self.look(&asking.session, &mut asked, way, throttle, true)? {
                        return Ok(text);
                    }
                    return Ok(self.quiet());
                }
                there = builds.wait_for(|build| *build != number) => {
                    if there.is_err() {
                        return Ok(self.quiet());
                    }
                    false
                }
                () = after(due.unwrap_or(0)), if due.is_some() => true,
            };
            (number, news) = self.look(&asking.session, &mut asked, way, throttle, own)?;
            if let News::Text { text, .. } = news {
                return Ok(text);
            }
        }
    }

    /// Answers `link.follow`: sends what is new on `push` as it comes, for some minutes. The answer
    /// comes at the end, either quiet or the first page of a large batch.
    pub async fn follow(self: &Arc<Self>, asking: Asking, request: &Value, push: &dyn Push) -> Result<String> {
        let Some(place) = asking.session.watch.lock().admit(asking.seq, true) else { return Ok(self.quiet()) };
        self.ready_spaces(&asking).await;
        if Self::is_over(&asking, place) || asking.gone.is_cancelled() {
            return Ok(self.quiet());
        }
        let session = &asking.session;
        let way = Way { place, via: asking.via, push: Some(push), interval: if asking.via == Via::Relay { RELAY_FOLLOW_MS } else { 0 } };
        let started = now_ms();
        let quiet_ms = if self.side.device_kind(&session.device).as_deref() == Some("browser") { BROWSER_FOLLOW_QUIET_MS } else { FOLLOW_QUIET_MS };
        let mut builds = self.builds.subscribe();
        let life = sleep(FOLLOW_LIFE);
        tokio::pin!(life);
        let Some((mut asked, mut number, first)) = self.begin(&asking, request, way, false).await? else { return Ok(self.quiet()) };
        let Some(mine) = self.wait(session, &asked, place) else { return Ok(self.quiet()) };
        // What the first look found, until it is sent.
        let mut found = Some(first);
        let mut own = true;
        let mut last: Option<i64> = None;
        let mut closed = push.closed();
        loop {
            let now = now_ms();
            let early = last.map_or(0, |last| last + way.interval - now);
            let until = if !push.is_ready() {
                // A device that doesn't keep up gets nothing on top: it gets the latest when it does.
                session.watch.lock().last_stall = Some(now);
                Until::Ready
            } else if way.interval > 0 && early > 0 {
                Until::Time(early)
            } else {
                let news = match found.take() {
                    Some(news) => news,
                    None => {
                        let news;
                        (number, news) = self.look(session, &mut asked, way, last.is_some(), own)?;
                        news
                    }
                };
                let heartbeat = last.unwrap_or(started) + quiet_ms - now;
                match news {
                    // End this follow with page zero. The next follow starts only after the
                    // phone has taken every page and can acknowledge the complete batch.
                    News::Text { text, paged: true, .. } => return Ok(text),
                    News::Text { text, next, .. } => {
                        push.send(text, true);
                        last = Some(now_ms());
                        self.side.heard(&session.device);
                        Until::News(next.map_or(quiet_ms, |next| next.max(way.interval)))
                    }
                    News::Later(ms) if heartbeat > 0 => Until::News(ms.min(heartbeat)),
                    News::Nothing if heartbeat > 0 => Until::News(heartbeat),
                    _ => {
                        push.send(self.quiet(), false);
                        last = Some(now_ms());
                        self.side.heard(&session.device);
                        Until::News(quiet_ms)
                    }
                }
            };
            let next = async {
                match until {
                    Until::Ready => {
                        push.ready().await;
                        true
                    }
                    Until::Time(ms) => {
                        after(ms).await;
                        true
                    }
                    Until::News(ms) => tokio::select! {
                        biased;
                        there = builds.wait_for(|build| *build != number) => there.is_err(),
                        () = after(ms) => true,
                    },
                }
            };
            own = tokio::select! {
                biased;
                () = mine.end.cancelled() => break,
                () = asking.gone.cancelled() => break,
                () = &mut closed => break,
                () = &mut life => break,
                own = next => own,
            };
        }
        Ok(self.quiet())
    }

    /// Answers `link.unfollow`.
    pub fn unfollow(&self, asking: &Asking) -> String {
        if asking.session.watch.lock().admit(asking.seq, true).is_some() { "null".into() } else { self.quiet() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_costly_build_has_a_pause_that_a_sent_message_ends_once_a_second() {
        let (mut pause, begun) = (Pause::default(), Instant::now());
        let at = |ms| begun + Duration::from_millis(ms);
        pause.made(Duration::from_millis(5), begun);
        assert_eq!(pause.due(begun), begun + GATHER);
        assert!(!pause.hurry(begun), "there is no pause to end");

        pause.made(Duration::from_millis(400), begun);
        assert_eq!(pause.due(at(100)), begun + LONGEST_PAUSE, "an ordinary change waits");
        assert!(pause.hurry(at(100)));
        assert_eq!(pause.due(at(100)), at(100) + GATHER);
        // Many devices that send at once don't leave the host without its pauses.
        pause.made(Duration::from_millis(400), at(200));
        assert!(!pause.hurry(at(300)));
        assert_eq!(pause.due(at(300)), at(1200));
        assert!(pause.hurry(at(1101)));
        // One that is about to be made is not brought forward, and nothing is used up.
        pause.made(Duration::from_millis(400), at(2000));
        assert!(!pause.hurry(at(2990)));
        assert_eq!(pause.hurried, Some(at(2101)));
    }

    #[test]
    fn a_build_that_waits_for_the_computer_has_not_cost_anything() {
        let before = cpu_time();
        std::thread::sleep(COSTLY * 4);
        assert!(cpu_time() - before < COSTLY, "{:?}", cpu_time() - before);
    }
}
