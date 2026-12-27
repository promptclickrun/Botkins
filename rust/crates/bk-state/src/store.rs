//! Keeping the state in the database.
//!
//! When a change is done, the rows it touched are turned into statements while the state is still
//! held, and a thread of its own runs them a moment later, many changes in one transaction. A row
//! that came out the same as last time is left out, so a change costs what it changed, however long
//! the history is.

use std::{
    cell::Cell,
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fmt::Write as _,
    hash::Hasher,
    ops::{Deref, DerefMut},
    panic::Location,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json::whole};
use parking_lot::{Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use rusqlite::{
    Connection, params_from_iter,
    types::{Value as Sql, ValueRef},
};

use crate::{
    doc::Doc,
    model::{Bot, Chat, Message, Run, Step},
    older,
    rows::{Rows, Source, Touched},
    schema,
    state::{Changes, Docs, State},
    waiting::{Row, Statement},
    writer::{self, Outbox},
};

/// How many messages of a chat stay in memory: enough for the list of chats.
const TAIL: usize = 6;

/// The messages that wait in each chat for the turn under way.
const QUEUES: &str = "pendingMessages";
/// The mark of a waiting message that no host sends by itself: only the person, by hand.
const BY_HAND: &str = "heldAfterStop";
/// The mark of a guest's waiting message that has the mark above for nothing but this: a version from before guests
/// (0.17.99) takes up every waiting message as the owner's, with the owner's tools. Here it goes on waiting its turn.
const GUEST_HELD: &str = "guestHeld";
/// What a guest's turn under way is. Its row says that it was stopped, so that such a version doesn't go on with it.
const GUEST_STATUS: &str = "guestStatus";

/// Takes secrets out of a text. Nothing when there are none in it.
pub type Scrub = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
type Listener = Arc<dyn Fn(&Changes) + Send + Sync>;

#[derive(Clone, Default)]
pub struct Options {
    /// Takes secrets out of what a tool was given or answered, before it is kept. Nothing when
    /// there are none in it.
    pub scrub: Option<Scrub>,
    /// Hears what changed, after each change, when the state is free again.
    pub changed: Option<Listener>,
}

struct Held {
    /// Whoever looks at a copy ([`Store::snapshot`]) has the same one. It is copied when it is changed meanwhile: a pointer to each document.
    state: Arc<State>,
    saved: Saved,
}

/// How long an answer waits for the disk.
const PATIENCE: std::time::Duration = std::time::Duration::from_secs(2);

pub struct Store {
    held: RwLock<Held>,
    options: Options,
    database: Arc<Database>,
    outbox: Arc<Outbox>,
    batch: AtomicU64,
    writer: Mutex<Option<thread::JoinHandle<()>>>,
}

impl Drop for Store {
    fn drop(&mut self) {
        self.outbox.leave();
    }
}

/// The state, to read.
pub struct Reading<'a> {
    held: Option<RwLockReadGuard<'a, Held>>,
    begun: Instant,
    holding: Holding,
}

impl Reading<'_> {
    /// The state as it is here, to go on with when it is let go ([`Store::snapshot`]).
    pub fn snapshot(&self) -> Arc<State> {
        self.held.as_ref().expect("held until it is dropped").state.clone()
    }
}

impl Deref for Reading<'_> {
    type Target = State;
    fn deref(&self) -> &State {
        &self.held.as_ref().expect("held until it is dropped").state
    }
}

impl Drop for Reading<'_> {
    fn drop(&mut self) {
        drop(self.held.take());
        self.holding.over(self.begun);
    }
}

/// The state, to change. What was changed is saved when this is dropped.
pub struct Writing<'a> {
    held: Option<RwLockWriteGuard<'a, Held>>,
    store: &'a Store,
    begun: Instant,
    holding: Holding,
}

/// Says that this thread has the state. Asking for it again would wait for itself forever, so that
/// is a panic with the place it was asked at, in every build.
///
/// It also says in the log who kept everybody waiting: nothing else of the host goes on while the state is held for long.
struct Holding {
    place: &'static Location<'static>,
    since: Instant,
    /// A thread keeps what it has: the mark is its own.
    _here: std::marker::PhantomData<*const ()>,
}

/// How long the state may be held before the log names the place.
const LONG: Duration = Duration::from_millis(250);

/// The same for work on the tables that aren't part of the state.
const LONG_QUERY: Duration = Duration::from_secs(1);

/// How many who hold the state read from the database at a time. Only who changes it is alone with it.
const HOLDERS: usize = 3;

/// What was read back of histories while this thread has the state.
#[derive(Clone, Copy, Debug, Default)]
struct ReadBack {
    /// For the connection, while somebody else read.
    waited: Duration,
    /// For the rows themselves: reading and parsing them.
    took: Duration,
    /// For what else was asked of the tables.
    asked: Duration,
    messages: usize,
    steps: usize,
}

impl ReadBack {
    fn note(with: impl FnOnce(&mut Self)) {
        if HELD.get() {
            let mut read = READ_BACK.get();
            with(&mut read);
            READ_BACK.set(read);
        }
    }
}

thread_local! {
    static READ_BACK: std::cell::Cell<ReadBack> = std::cell::Cell::new(ReadBack::default());
    static HELD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static INNER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

impl Holding {
    #[track_caller]
    fn new() -> Self {
        assert!(!INNER.get(), "the state is asked for by who has a lock that comes after it: ask for the state first");
        assert!(!HELD.replace(true), "the state is asked for again by who has it: pass it on");
        READ_BACK.take();
        Self { place: Location::caller(), since: Instant::now(), _here: std::marker::PhantomData }
    }

    /// The state is free again. The wait for it is not counted: whoever is waited for says so itself.
    fn over(&self, begun: Instant) {
        let took = begun.elapsed();
        if took >= LONG {
            let waited = begun.saturating_duration_since(self.since).as_millis();
            let read = READ_BACK.get();
            tracing::warn!(
                "[slow] the state was held for {} ms at {}:{} (after a wait of {waited} ms); in that time {} messages and {} steps were read back in {} ms, other tables were read for {} ms, and {} ms went by waiting for the database",
                took.as_millis(),
                self.place.file(),
                self.place.line(),
                read.messages,
                read.steps,
                read.took.as_millis(),
                read.asked.as_millis(),
                read.waited.as_millis()
            );
        }
    }
}

/// Goes with a lock that may be taken while the state is held, and so never the other way round:
/// two threads that took them in different order would wait for each other forever. Asking for the
/// state, or for another such lock, while there is one of these is a panic that names the place.
pub struct Inner(std::marker::PhantomData<*const ()>);

impl Inner {
    #[track_caller]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        assert!(!INNER.replace(true), "a second lock is asked for by who has one that comes after the state");
        Self(std::marker::PhantomData)
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        INNER.set(false);
    }
}

impl Drop for Holding {
    fn drop(&mut self) {
        HELD.set(false);
    }
}

impl Deref for Writing<'_> {
    type Target = State;
    fn deref(&self) -> &State {
        &self.held.as_ref().expect("held until it is dropped").state
    }
}

impl DerefMut for Writing<'_> {
    fn deref_mut(&mut self) -> &mut State {
        Arc::make_mut(&mut self.held.as_mut().expect("held until it is dropped").state)
    }
}

/// Has a change of the state that is cut off by a panic end the process. What is in memory is then
/// half of what was meant, and nothing of it is saved: the next start goes on from the last whole
/// change. For the process that has the state; a test wants its panic only.
pub fn end_on_a_half_change() {
    END.store(true, Ordering::Relaxed);
}

static END: AtomicBool = AtomicBool::new(false);

impl Drop for Writing<'_> {
    fn drop(&mut self) {
        let Some(mut held) = self.held.take() else { return };
        if std::thread::panicking() && END.load(Ordering::Relaxed) && !held.state.changes().is_empty() {
            eprintln!("A change of the state was cut off. Botkins starts again from what is saved.");
            std::process::abort();
        }
        let changes = self.store.commit(&mut held);
        drop(held);
        self.holding.over(self.begun);
        // What is told next may read the state.
        HELD.set(false);
        if let (Some(changes), Some(changed)) = (changes, &self.store.options.changed) {
            changed(&changes);
        }
    }
}

/// A connection for reading rows back, and for the tables that features keep for themselves.
pub(crate) struct Database {
    /// For the tables that aren't part of the state. Nothing here takes long.
    connection: Mutex<Connection>,
    /// For reading while the state is held: everyone waits for it, so it waits for nobody else. There are a few, for several can
    /// read the state at a time. They can't write.
    holders: [Mutex<Connection>; HOLDERS],
    /// For what is read back of a history while the state is free.
    histories: Mutex<Connection>,
    /// For what takes seconds in a large workspace, such as the sum of what is stored.
    long: Mutex<Connection>,
    /// For searches: a bot waits for one, and the sum of what is stored can take a minute.
    searches: Mutex<Connection>,
    /// More of a history is in memory than always is.
    kept: AtomicBool,
    /// Somebody should look whether it can go.
    pending: AtomicBool,
    retained: tokio::sync::Notify,
    #[cfg(debug_assertions)]
    page_reads: AtomicU64,
    #[cfg(debug_assertions)]
    step_reads: AtomicU64,
    #[cfg(debug_assertions)]
    document_texts: AtomicU64,
    #[cfg(debug_assertions)]
    held_page_reads: AtomicU64,
    #[cfg(debug_assertions)]
    held_step_reads: AtomicU64,
    #[cfg(debug_assertions)]
    rests: AtomicU64,
    /// How often the state was asked for, to read.
    #[cfg(debug_assertions)]
    holds: AtomicU64,
}

impl Store {
    /// Opens the workspace in this folder. It is empty when there is none yet.
    pub fn open(folder: &Path, options: Options) -> Result<Arc<Self>> {
        std::fs::create_dir_all(folder)?;
        let path = folder.join("workspace.db");
        // What an earlier version kept in one file is brought over first. Opening an empty database
        // beside it would hide everything, so a file that can't be brought over stops the start.
        older::bring_in(folder)?;
        let connection = schema::open(&path).map_err(broken)?;
        let join = || schema::join(&path).map(Mutex::new).map_err(broken);
        let holder = || -> Result<Mutex<Connection>> {
            let connection = join()?;
            connection.lock().execute_batch("PRAGMA query_only = ON;").map_err(broken)?;
            Ok(connection)
        };
        let database = Arc::new(Database {
            connection: join()?,
            holders: [holder()?, holder()?, holder()?],
            histories: join()?,
            long: join()?,
            searches: join()?,
            kept: AtomicBool::new(false),
            pending: AtomicBool::new(false),
            retained: tokio::sync::Notify::new(),
            #[cfg(debug_assertions)]
            page_reads: AtomicU64::new(0),
            #[cfg(debug_assertions)]
            step_reads: AtomicU64::new(0),
            #[cfg(debug_assertions)]
            document_texts: AtomicU64::new(0),
            #[cfg(debug_assertions)]
            held_page_reads: AtomicU64::new(0),
            #[cfg(debug_assertions)]
            held_step_reads: AtomicU64::new(0),
            #[cfg(debug_assertions)]
            rests: AtomicU64::new(0),
            #[cfg(debug_assertions)]
            holds: AtomicU64::new(0),
        });
        let (state, saved) = load(&connection, &database).map_err(broken)?;
        let outbox = Arc::new(Outbox::default());
        let thread = writer::start(&outbox, connection)?;
        Ok(Arc::new(Self {
            held: RwLock::new(Held { state: Arc::new(state), saved }),
            options,
            database,
            outbox,
            batch: AtomicU64::new(0),
            writer: Mutex::new(Some(thread)),
        }))
    }

    /// The state, to read. Never keep it across an `await`, and never ask for it twice in one thread.
    #[track_caller]
    pub fn read(&self) -> Reading<'_> {
        #[cfg(debug_assertions)]
        self.database.holds.fetch_add(1, Ordering::Relaxed);
        let holding = Holding::new();
        let held = Some(self.held.read());
        Reading { held, begun: Instant::now(), holding }
    }

    /// The state, to change.
    #[track_caller]
    pub fn write(&self) -> Writing<'_> {
        let holding = Holding::new();
        let held = Some(self.held.write());
        Writing { held, store: self, begun: Instant::now(), holding }
    }

    /// The state as it is now, to look through while everyone else goes on: for who reads files or a history, or goes through
    /// everything, to decide something. Nothing is copied for it, and nothing that happens later is in it. Who needs that
    /// nothing changes meanwhile asks for [`Self::read`].
    #[track_caller]
    pub fn snapshot(&self) -> Arc<State> {
        self.read().snapshot()
    }

    /// A [`Self::snapshot`] for who goes through whole histories: what is read of them goes with it, where otherwise it stays in
    /// memory until [`Self::rest`]. The saved forks of the chats and the steps of the turns aren't in it, and a turn has the
    /// fields named here alone.
    #[track_caller]
    pub fn copy(&self, of_a_run: &[&str]) -> State {
        self.snapshot().reduced(of_a_run)
    }

    /// Whether this thread has the state. Who is about to read many files asks for a [`Self::snapshot`] instead.
    pub fn is_held() -> bool {
        HELD.get()
    }

    /// Reads messages that are on disk alone into memory while the state is free, so that whoever is about to look at them
    /// doesn't read them while everyone waits. `which` names chats and the places in them. They stay until nobody needs
    /// them ([`Self::rest`]).
    #[track_caller]
    pub fn read_ahead(&self, which: impl FnOnce(&State) -> Vec<(String, std::ops::Range<usize>)>) {
        let wanted: Vec<(String, Rows<Message>, Vec<std::ops::Range<usize>>)> = {
            let state = self.read();
            let mut places: HashMap<String, Vec<std::ops::Range<usize>>> = HashMap::new();
            which(&state).into_iter().for_each(|(chat, place)| places.entry(chat).or_default().push(place));
            let wanted = |chat: &Chat| places.remove(&chat.id).map(|places| (chat.id.clone(), chat.messages.clone(), places));
            state.chats().iter().filter_map(wanted).collect()
        };
        let read = wanted.into_iter().filter_map(|(id, rows, places)| {
            let found: Vec<bool> = places.into_iter().map(|place| rows.fetch(place.start, place.end)).collect();
            found.contains(&true).then_some((id, rows))
        });
        self.keep_read(read.collect());
    }

    /// Keeps what was read into clones of the messages of these chats, for whoever looks at them next. They stay until nobody
    /// needs them ([`Self::rest`]). The state must not be held.
    #[track_caller]
    pub fn keep_read(&self, read: HashMap<String, Rows<Message>>) {
        if read.is_empty() {
            return;
        }
        let state = self.read();
        for chat in state.chats() {
            if let Some(rows) = read.get(&chat.id) {
                chat.messages.adopt(rows);
            }
        }
        drop(state);
        self.database.history_retained();
    }

    /// Finds out about the steps of these turns what [`Rows::known`] answers, while the state is free. They can be thousands,
    /// each with its steps on disk.
    #[track_caller]
    pub fn learn_of_steps(&self, which: impl Fn(&Run) -> bool, find: impl Fn(&Rows<Step>)) {
        let asked: HashMap<String, Rows<Step>> =
            self.read().runs().iter().filter(|run| !run.steps.is_known() && which(run)).map(|run| (run.id.clone(), run.steps.clone())).collect();
        if asked.is_empty() {
            return;
        }
        asked.values().for_each(find);
        let state = self.read();
        for run in state.runs() {
            if let Some(steps) = asked.get(&run.id) {
                run.steps.learn(steps);
            }
        }
    }

    /// Works on the tables that aren't part of the state. What takes long goes to [`Self::with_long`], and what only reads to
    /// [`Self::look`].
    #[track_caller]
    pub fn with<T>(&self, work: impl FnOnce(&mut Connection) -> rusqlite::Result<T>) -> Result<T> {
        self.on(|| self.database.connection.lock(), work)
    }

    /// Reads those tables. Who has the state does it on a connection of its own, where nobody waits for a change of somebody
    /// else's to be written.
    #[track_caller]
    pub fn look<T>(&self, work: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T> {
        self.on(|| if HELD.get() { self.database.of_a_holder() } else { self.database.connection.lock() }, |connection| work(connection))
    }

    #[track_caller]
    fn on<'a, T>(&self, take: impl FnOnce() -> MutexGuard<'a, Connection>, work: impl FnOnce(&mut Connection) -> rusqlite::Result<T>) -> Result<T> {
        let place = Location::caller();
        let asked = Instant::now();
        let mut connection = take();
        let waited = asked.elapsed();
        let done = work(&mut connection).map_err(broken);
        drop(connection);
        let took = asked.elapsed() - waited;
        ReadBack::note(|read| {
            read.waited += waited;
            read.asked += took;
        });
        if took >= LONG_QUERY {
            tracing::warn!("[slow] a query on the shared connection took {} ms at {}:{}", took.as_millis(), place.file(), place.line());
        }
        done
    }

    /// The same for what goes through much of the database or tidies it up: nobody who holds the
    /// state waits for it. The state must not be held, and it is for a thread that may wait ([`Self::takes_long`]).
    #[track_caller]
    pub fn with_long<T>(&self, work: impl FnOnce(&mut Connection) -> rusqlite::Result<T>) -> Result<T> {
        Self::takes_long();
        work(&mut self.database.long.lock()).map_err(broken)
    }

    /// Said by what can take seconds. Only a few threads answer all calls, so work like that goes to a thread of its own
    /// (`spawn_blocking`): a few at once would stop everything else. In a debug build it is a panic to do it on one of them, and to
    /// do it while the state is held.
    #[track_caller]
    pub fn takes_long() {
        #[cfg(debug_assertions)]
        {
            assert!(!HELD.get(), "what takes long is done by who has the state: let it go first");
            // Tokio refuses to wait on a thread that answers, and on no other.
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.block_on(std::future::ready(()));
            }
        }
    }

    /// Includes transient reads, which cannot be detected by counting resident pages.
    #[cfg(debug_assertions)]
    pub fn message_page_reads(&self) -> u64 {
        self.database.page_reads.load(Ordering::Relaxed)
    }

    /// How many documents were turned into text to see whether they are to be written.
    #[cfg(debug_assertions)]
    pub fn document_texts(&self) -> u64 {
        self.database.document_texts.load(Ordering::Relaxed)
    }

    /// The same for the steps of turns.
    #[cfg(debug_assertions)]
    pub fn step_page_reads(&self) -> u64 {
        self.database.step_reads.load(Ordering::Relaxed)
    }

    /// The pages of messages that kept everyone waiting: the state was held meanwhile.
    #[cfg(debug_assertions)]
    pub fn message_page_reads_held(&self) -> u64 {
        self.database.held_page_reads.load(Ordering::Relaxed)
    }

    /// The same for the steps of turns.
    #[cfg(debug_assertions)]
    pub fn step_page_reads_held(&self) -> u64 {
        self.database.held_step_reads.load(Ordering::Relaxed)
    }

    /// How often the state was asked for, to read.
    #[cfg(debug_assertions)]
    pub fn holds(&self) -> u64 {
        self.database.holds.load(Ordering::Relaxed)
    }

    /// How often all histories were looked through for what can go.
    #[cfg(debug_assertions)]
    pub fn history_rests(&self) -> u64 {
        self.database.rests.load(Ordering::Relaxed)
    }

    /// The first prompt for a tool output. The database has an index on run_id.
    /// Rows that moved or have not reached the writer yet take precedence over it.
    pub fn prompt_index(&self, chat: &Chat, run: &str) -> Option<usize> {
        let matches = |message: &Message| message.role == "user" && message.run_id.as_deref() == Some(run);
        let memory = chat.messages.loaded().find(|(_, row)| matches(row)).map(|(at, _)| at);
        if chat.messages.in_memory() == chat.messages.len() {
            return memory;
        }
        let saved: Result<Option<usize>> = self.with(|db| {
            db.prepare_cached("SELECT min(seq) FROM messages WHERE run_id=?1 AND chat_id=?2 AND role='user'")?.query_row([run, &chat.id], |row| row.get(0))
        });
        if let Ok(Some(at)) = saved
            && at < memory.unwrap_or(usize::MAX)
            && chat.messages.read_window(at, at + 1).first().is_some_and(|row| matches(row))
        {
            return Some(at);
        }
        memory.or_else(|| chat.messages.scan_from(0).find(|(_, row)| matches(row)).map(|(at, _)| at))
    }

    /// A one-time repair before features start. The caller supplies only the turn name.
    /// Text, order, timestamps, the search index and every unrelated field stay intact.
    /// Cold rows never enter the cache or the writer's queue. Only the small resident
    /// tail follows the ordinary save path, together with the caller's completion marker.
    pub fn repair_turn_names(&self, chat: &mut Chat, mut name: impl FnMut(&Message) -> Option<Option<String>>) -> Result<()> {
        let messages = chat.messages.clone();
        for start in (0..messages.len()).step_by(128) {
            let end = (start + 128).min(messages.len());
            let rows = messages.read_window(start, end);
            if rows.len() != end - start {
                return Err(Error::new("A page of this chat could not be read."));
            }
            let mut changed = Vec::new();
            for (offset, row) in rows.into_iter().enumerate() {
                let Some(id) = name(&row) else { continue };
                let index = start + offset;
                let apply = |message: &mut Message| {
                    message.extra.shift_remove("runId");
                    message.extra.shift_remove("voiceCaption");
                    message.run_id = id;
                };
                if messages.resident(index) {
                    apply(chat.messages.get_mut(index).expect("resident row"));
                } else {
                    let mut message = Arc::unwrap_or_clone(row);
                    apply(&mut message);
                    changed.push((index, message));
                }
            }
            if !changed.is_empty() {
                self.with(|db| {
                    let tx = db.transaction()?;
                    {
                        let mut write = tx.prepare_cached("UPDATE messages SET run_id=?1, data=?2 WHERE chat_id=?3 AND seq=?4")?;
                        for (at, message) in changed {
                            if write.execute(rusqlite::params![message.run_id, message.to_text(), chat.id, at])? != 1 {
                                return Err(rusqlite::Error::QueryReturnedNoRows);
                            }
                        }
                    }
                    tx.commit()
                })?;
            }
        }
        Ok(())
    }

    /// Reads rows of the tables that aren't part of the state, each as the values of its columns.
    #[track_caller]
    pub fn query(&self, sql: &str, params: &[Value]) -> Result<Vec<Vec<Value>>> {
        self.look(|connection| values(connection, sql, params))
    }

    /// The same on the connection of [`Self::with_long`].
    pub fn query_long(&self, sql: &str, params: &[Value]) -> Result<Vec<Vec<Value>>> {
        self.with_long(|connection| values(connection, sql, params))
    }

    /// Changes those tables. Gives how many rows it changed.
    #[track_caller]
    pub fn execute(&self, sql: &str, params: &[Value]) -> Result<usize> {
        self.with(|connection| connection.prepare_cached(sql)?.execute(params_from_iter(params.iter().map(to_sql))))
    }

    /// True while the disk doesn't take what is to be saved.
    pub fn is_failing(&self) -> bool {
        self.outbox.is_failing()
    }

    /// Waits while the disk is far behind with what is to be saved. For whoever makes much of it,
    /// before it goes on. The state must not be held.
    pub async fn room(&self) {
        self.outbox.room().await;
    }

    /// Waits until everything changed so far is in the database.
    pub async fn flush(&self) -> Result<()> {
        self.ask(false).await
    }

    /// How many changes there have been.
    pub fn changes(&self) -> u64 {
        self.batch.load(Ordering::Acquire)
    }

    /// Waits until what was changed so far is in the database, so that what a person was told is
    /// done stays done when this process ends right after. A disk that takes nothing holds nobody
    /// up: what waits for it is kept in memory, and is told of elsewhere.
    pub async fn settle(&self) {
        if !self.is_failing() && self.outbox.written() < self.changes() {
            let _ = tokio::time::timeout(PATIENCE, self.flush()).await;
        }
    }

    /// Whether what was changed so far is in the database, waiting as long as [`Self::settle`] does.
    /// For what must not begin unless it is known after a crash, such as a call that is sent once.
    pub async fn settled(&self) -> bool {
        let written = !self.is_failing() && self.outbox.written() >= self.changes();
        written || matches!(tokio::time::timeout(PATIENCE, self.flush()).await, Ok(Ok(())))
    }

    /// Saves everything and closes the database. Changes after this are lost.
    pub async fn stop(&self) -> Result<()> {
        let saved = self.ask(true).await;
        let thread = self.writer.lock().take();
        if let Some(thread) = thread {
            let _ = tokio::task::spawn_blocking(move || thread.join()).await;
        }
        saved
    }

    async fn ask(&self, stop: bool) -> Result<()> {
        if self.outbox.has_refused() {
            // A change of nothing: what was refused is written anew with it.
            drop(self.write());
        }
        self.outbox.ask(stop)?.await.map_err(|_| writer::closed())?
    }

    /// Waits until there is a reason to look which histories can go: earlier rows came into memory,
    /// or [`Self::look_again`]. Many pages at once are one reason.
    pub async fn history_retained(&self) {
        while !self.database.pending.swap(false, Ordering::AcqRel) {
            self.database.retained.notified().await;
        }
    }

    /// Someone who needed a history may not any more: a chat went out of view, or its turn ended.
    /// Nothing happens while no more than the usual is in memory.
    pub fn look_again(&self) {
        if self.keeps_history() {
            self.database.look();
        }
    }

    /// Whether more of a history is in memory than always is.
    pub fn keeps_history(&self) -> bool {
        self.database.kept.load(Ordering::Acquire)
    }

    /// Lets go of messages and steps nobody needs. True when some stay.
    ///
    /// What isn't written yet is looked at again by itself. What `busy` kept is not: whoever needs
    /// it says when that ends, with [`Self::look_again`].
    pub fn rest(&self, busy: &HashSet<String>) -> bool {
        self.rest_except(|id| busy.contains(id))
    }

    /// The predicate runs under the state hold, so an active turn cannot
    /// start or end between checking it and releasing its rows.
    pub fn rest_except(&self, busy: impl Fn(&str) -> bool) -> bool {
        #[cfg(debug_assertions)]
        self.database.rests.fetch_add(1, Ordering::Relaxed);
        let written = self.outbox.written();
        let mut held = self.held.write();
        let Held { state, saved } = &mut *held;
        let (kept, unwritten) = (Cell::new(false), Cell::new(false));
        let goes = |chat: &str, saved_in: Option<u64>| {
            if busy(chat) {
                kept.set(true);
                return false;
            }
            let is_written = saved_in.is_some_and(|batch| batch <= written);
            unwritten.set(unwritten.get() || !is_written);
            is_written
        };
        let chat_goes = |chat: &Chat| chat.messages.can_rest(TAIL) && goes(&chat.id, saved.chats.get(&chat.id).map(|saved| saved.batch));
        let run_goes = |run: &Run| run.steps.can_rest(0) && goes(&run.chat_id, saved.runs.get(&run.id).map(|saved| saved.batch));
        // Nothing is changed, and so nothing copied for whoever looks at a copy, when there is nothing to let go of.
        if state.chats().iter().any(|chat| chat.messages.can_rest(TAIL)) || state.runs().iter().any(|run| run.steps.can_rest(0)) {
            let state = Arc::make_mut(state);
            state.chats_rows(chat_goes).for_each(|chat| chat.messages.rest(TAIL));
            state.runs_rows(run_goes).for_each(|run| run.steps.rest(0));
        }
        let (kept, unwritten) = (kept.get(), unwritten.get());
        self.database.kept.store(kept || unwritten, Ordering::Release);
        if unwritten {
            self.database.look();
        } else if !kept {
            self.database.pending.store(false, Ordering::Release);
        }
        kept || unwritten
    }

    /// Sends what changed to the writer. What really differs comes back.
    fn commit(&self, held: &mut Held) -> Option<Changes> {
        let refused = self.outbox.take_refused();
        if held.state.changes().is_empty() && refused.is_empty() {
            return None;
        }
        let state = Arc::make_mut(&mut held.state);
        let mut changes = state.take_changes();
        let batch = self.batch.fetch_add(1, Ordering::AcqRel) + 1;
        let mut work = Work { statements: Vec::new(), scrub: self.options.scrub.as_ref(), database: &self.database, batch };
        for chat in refused {
            held.saved.forget(state, &chat, &mut changes, &mut work);
        }
        held.saved.settle(state, &mut changes, &mut work);
        if !work.statements.is_empty() {
            self.outbox.push(batch, work.statements);
        }
        (!changes.is_empty()).then_some(changes)
    }

    /// Candidate ranges for a review since the last pass, without loading any
    /// text. An imported or edited message's timestamp need not be in sequence
    /// order. Include resident edits and recheck each row against current state.
    pub fn user_messages_after(&self, since: i64) -> Result<HashMap<String, std::ops::Range<usize>>> {
        self.with(|db| {
            db.prepare_cached(
                "SELECT chat_id, MIN(seq), MAX(seq) FROM messages INDEXED BY idx_messages_created
                 WHERE created_at > ?1 AND role = 'user' GROUP BY chat_id",
            )?
            .query_map([since], |row| Ok((row.get(0)?, row.get(1)?..row.get::<_, usize>(2)?.saturating_add(1))))?
            .collect()
        })
    }

    /// What the last message a person wrote in this chat with something in `field` has there. The
    /// history stays on disk. A change that isn't written yet is not seen: [`Self::settle`] first.
    pub fn last_written(&self, chat: &str, field: &str) -> Result<Option<Value>> {
        let marked = format!("\"{field}\":");
        self.look(|db| {
            let mut find = db.prepare_cached("SELECT data FROM messages WHERE chat_id = ?1 AND role = 'user' AND instr(data, ?2) > 0 ORDER BY seq DESC")?;
            let mut rows = find.query((chat, marked))?;
            while let Some(row) = rows.next()? {
                let message = parse(&row.get::<_, String>(0)?)?;
                if message.truthy(field) {
                    return Ok(Some(message.at(field).clone()));
                }
            }
            Ok(None)
        })
    }

    /// Messages with all of these words in them, as (chat, index). Words of under three letters
    /// can't be looked up, and nothing comes back when there are only such. It takes long in a large workspace
    /// ([`Self::takes_long`]).
    #[track_caller]
    pub fn search_messages(&self, words: &[&str], chat: Option<&str>) -> Option<Vec<(String, usize)>> {
        let words: Vec<String> = words.iter().map(|word| word.to_lowercase()).filter(|word| word.chars().count() >= 3 && !word.contains('\0')).collect();
        if words.is_empty() {
            return None;
        }
        let query = words.iter().map(|word| format!("\"{}\"", word.replace('"', "\"\""))).collect::<Vec<_>>().join(" ");
        let read = |row: &rusqlite::Row| Ok((row.get::<_, String>(0)?, usize::try_from(row.get::<_, i64>(1)?).unwrap_or(0)));
        Self::takes_long();
        let connection = self.database.searches.lock();
        let found: rusqlite::Result<Vec<(String, usize)>> = (|| match chat {
            Some(chat) => connection
                .prepare_cached("SELECT chat_id, seq FROM messages_fts WHERE messages_fts MATCH ?1 AND chat_id = ?2")?
                .query_map((&query, chat), read)?
                .collect(),
            None => connection.prepare_cached("SELECT chat_id, seq FROM messages_fts WHERE messages_fts MATCH ?1")?.query_map([&query], read)?.collect(),
        })();
        found.ok()
    }
}

fn values(connection: &Connection, sql: &str, params: &[Value]) -> rusqlite::Result<Vec<Vec<Value>>> {
    let mut statement = connection.prepare_cached(sql)?;
    let columns = statement.column_count();
    let rows = statement.query_map(params_from_iter(params.iter().map(to_sql)), |row| (0..columns).map(|at| Ok(from_sql(row.get_ref(at)?))).collect())?;
    rows.collect()
}

fn broken(error: rusqlite::Error) -> Error {
    Error::system(format!("workspace database: {error}"))
}

// ── what differs ────────────────────────────────────────────────────────────────────────────────

struct Work<'a> {
    statements: Vec<Statement>,
    scrub: Option<&'a Scrub>,
    database: &'a Arc<Database>,
    batch: u64,
}

impl Work<'_> {
    fn row(&mut self, row: Row, sql: &'static str, values: Vec<Sql>) {
        self.statements.push(Statement::Row { row, unit: None, sql, values });
    }

    /// A row that is saved with its chat, or not at all.
    fn row_of(&mut self, chat: &str, row: Row, sql: &'static str, values: Vec<Sql>) {
        self.statements.push(Statement::Row { row, unit: Some(chat.to_owned()), sql, values });
    }

    fn clean(&self, text: &str) -> String {
        self.scrub.and_then(|scrub| scrub(text)).unwrap_or_else(|| text.to_owned())
    }
}

/// What the database holds, as a mark for each row: enough to know which rows differ.
#[derive(Default)]
struct Saved {
    bots: HashMap<String, u64>,
    docs: BTreeMap<Docs, HashMap<String, u64>>,
    keys: HashMap<String, u64>,
    chats: HashMap<String, SavedChat>,
    runs: HashMap<String, SavedRun>,
    /// The order chats, runs and workflow runs have in the database. A new one in front gets a
    /// lower number, so the others keep theirs.
    chat_order: Order,
    run_order: Order,
    workflow_run_order: Order,
    task_order: Order,
    empty: HashSet<Docs>,
}

#[derive(Default)]
struct SavedChat {
    row: u64,
    schedules: u64,
    messages: usize,
    batch: u64,
}

#[derive(Default)]
struct SavedRun {
    row: u64,
    steps: usize,
    batch: u64,
}

#[derive(Default)]
struct Order(HashMap<String, i64>);

impl Order {
    /// The number of each, in order. Numbers go up; those that are there stay as they are when they can.
    fn settle(&mut self, ids: &[&str]) -> Vec<i64> {
        let known: Vec<Option<i64>> = ids.iter().map(|id| self.0.get(*id).copied()).collect();
        let first = known.iter().position(Option::is_some);
        let last = known.iter().rposition(Option::is_some);
        let in_order = match (first, last) {
            (Some(first), Some(last)) => known[first..=last].iter().all(Option::is_some) && known[first..=last].windows(2).all(|pair| pair[0] < pair[1]),
            _ => true,
        };
        let numbers: Vec<i64> = if in_order {
            let (first, last) = (first.unwrap_or(0), last.map_or(-1, |last| i64::try_from(last).unwrap_or(0)));
            let front = known.get(first).copied().flatten().unwrap_or(0);
            let back = if last < 0 { 0 } else { known[last as usize].unwrap_or(0) };
            known
                .iter()
                .enumerate()
                .map(|(at, number)| {
                    let at = at as i64;
                    number.unwrap_or(if last < 0 {
                        at + 1
                    } else if at < first as i64 {
                        front - (first as i64 - at)
                    } else {
                        back + (at - last)
                    })
                })
                .collect()
        } else {
            (0..ids.len() as i64).collect()
        };
        self.0 = ids.iter().zip(&numbers).map(|(id, number)| ((*id).to_owned(), *number)).collect();
        numbers
    }

    /// Like [`Self::settle`], and says what differs. A message a person sends adds a turn to thousands of others: those stay as they are, and
    /// nobody waits while they are copied and looked through.
    fn follow(&mut self, ids: &[&str]) -> Placed {
        if let Some(moved) = self.added(ids) {
            self.0.extend(moved.iter().map(|(id, number)| (id.clone(), *number)));
            return Placed { moved, gone: false };
        }
        let before = std::mem::take(&mut self.0);
        self.0.clone_from(&before);
        let numbers = self.settle(ids);
        let moved = ids.iter().zip(numbers).filter(|(id, number)| before.get(**id) != Some(number)).map(|(id, number)| ((*id).to_owned(), number)).collect();
        Placed { moved, gone: true }
    }

    /// The numbers of the new ones, when all others are still there, in the order they had, and the new ones came before or behind them.
    fn added(&self, ids: &[&str]) -> Option<HashMap<String, i64>> {
        let number = |id: &&str| self.0.get(*id).copied();
        let first = ids.iter().position(|id| number(id).is_some())?;
        let known: Vec<i64> = ids[first..].iter().map_while(number).collect();
        let (front, back) = (*known.first()?, *known.last()?);
        let behind = first + known.len();
        if known.len() != self.0.len() || known.windows(2).any(|pair| pair[0] >= pair[1]) || ids[behind..].iter().any(|id| number(id).is_some()) {
            return None;
        }
        let before = ids[..first].iter().enumerate().map(|(at, id)| (id, front - (first - at) as i64));
        let after = ids[behind..].iter().enumerate().map(|(at, id)| (id, back + 1 + at as i64));
        let moved: HashMap<String, i64> = before.chain(after).map(|(id, number)| ((*id).to_owned(), number)).collect();
        // One that is there twice is for the long way.
        (moved.len() == ids.len() - known.len()).then_some(moved)
    }
}

/// What [`Order::follow`] found.
#[derive(Default)]
struct Placed {
    /// The new ones, and those that have another number now.
    moved: HashMap<String, i64>,
    /// Whether one that had a number may not be there any more.
    gone: bool,
}

impl Saved {
    /// Takes a chat out of the database, to write all of it anew with these changes.
    fn forget(&mut self, state: &State, chat: &str, changes: &mut Changes, work: &mut Work<'_>) {
        if state.chat(chat).is_none() {
            return;
        }
        self.chats.remove(chat);
        changes.chats.insert(chat.to_owned());
        work.statements.push(Statement::Drop { table: "chats", unit: Some(chat.to_owned()), id: chat.to_owned() });
        for run in state.runs().iter().filter(|run| run.chat_id == chat) {
            self.runs.remove(&run.id);
            changes.runs.insert(run.id.clone());
            work.statements.push(Statement::Drop { table: "runs", unit: Some(chat.to_owned()), id: run.id.clone() });
        }
    }

    /// Turns the changes into statements, and leaves in `changes` only what really differs.
    fn settle(&mut self, state: &mut State, changes: &mut Changes, work: &mut Work<'_>) {
        self.bots(state, changes, work);
        let one_at_a_time = std::mem::take(&mut changes.doc_ids);
        for docs in std::mem::take(&mut changes.docs) {
            let differ = one_at_a_time.get(&docs).and_then(|ids| self.changed_docs(state, docs, ids, work));
            if differ.unwrap_or_else(|| self.docs(state, docs, work)) {
                changes.docs.insert(docs);
            }
        }
        self.chats(state, changes, work);
        self.runs(state, changes, work);
        changes.keys.retain(|key| self.key(state, key, work));
    }

    fn bots(&mut self, state: &State, changes: &mut Changes, work: &mut Work<'_>) {
        if !changes.all_bots && changes.bots.is_empty() {
            return;
        }
        let mut differ = false;
        for (at, bot) in state.bots().iter().enumerate() {
            if !changes.all_bots && !changes.bots.contains(&bot.id) {
                continue;
            }
            let row = bot.to_text();
            if differs(self.bots.entry(bot.id.clone()).or_default(), mark(&row, at as i64)) {
                differ = true;
                work.row(
                    Row::own("bots", &bot.id),
                    "INSERT INTO bots (id, sort_order, name, data) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET sort_order=excluded.sort_order, name=excluded.name, data=excluded.data",
                    vec![bot.id.clone().into(), (at as i64).into(), text(&bot.name), row.into()],
                );
            } else {
                changes.bots.remove(&bot.id);
            }
        }
        if changes.all_bots {
            let kept: HashSet<&str> = state.bots().iter().map(|bot| bot.id.as_str()).collect();
            let before = self.bots.len();
            self.bots.retain(|id, _| keep(id, &kept, "bots", "DELETE FROM bots WHERE id = ?1", work));
            changes.all_bots = differ || self.bots.len() != before;
        }
    }

    /// The numbers a collection has in the database, where those that stay keep theirs: otherwise a number is the place.
    fn kept_order(&mut self, docs: Docs) -> Option<&mut Order> {
        match docs {
            Docs::Tasks => Some(&mut self.task_order),
            Docs::WorkflowRuns => Some(&mut self.workflow_run_order),
            _ => None,
        }
    }

    fn docs(&mut self, state: &State, docs: Docs, work: &mut Work<'_>) -> bool {
        let items = state.docs(docs);
        let ids = row_ids(items, docs);
        let numbers = match self.kept_order(docs) {
            Some(order) => order.settle(&ids.iter().map(String::as_str).collect::<Vec<_>>()),
            None => (0..items.len() as i64).collect(),
        };
        let saved = self.docs.entry(docs).or_default();
        let mut differ = false;
        for ((item, id), number) in items.iter().zip(&ids).zip(numbers) {
            differ |= write_doc(docs, item, id, number, saved.entry(id.clone()).or_default(), work);
        }
        let kept: HashSet<&str> = ids.iter().map(String::as_str).collect();
        let before = saved.len();
        saved.retain(|id, _| keep(id, &kept, table(docs), delete_doc(docs), work));
        differ |= saved.len() != before;
        // An empty collection is told from one that was never made.
        if items.is_empty() != self.empty.contains(&docs) {
            let key = format!("__empty_{}", docs.key());
            if items.is_empty() {
                self.empty.insert(docs);
                work.row(Row::own("kv", &key), "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, '1')", vec![key.into()]);
            } else {
                self.empty.remove(&docs);
                work.row(Row::own("kv", &key), "DELETE FROM kv WHERE key = ?1", vec![key.into()]);
            }
        }
        differ
    }

    /// Like [`Self::docs`] for documents that were changed or added one at a time: the others aren't turned into text to
    /// be compared, which in a large collection takes long with the state held. `None` when that isn't enough, and the
    /// whole collection is to be looked at.
    fn changed_docs(&mut self, state: &State, docs: Docs, ids: &BTreeSet<String>, work: &mut Work<'_>) -> Option<bool> {
        // Workflow runs are numbered by the order of all of them.
        if docs == Docs::WorkflowRuns || self.empty.contains(&docs) {
            return None;
        }
        let items = state.docs(docs);
        // All of them are found before one is written: what is written here the whole look would not report again.
        let found: Vec<(&str, usize, i64)> = if docs == Docs::Tasks {
            // A new task goes in front of the others, which keep their numbers: it alone is numbered.
            let all: Vec<&str> = items.iter().map(|item| item.text("id")).collect::<Option<_>>()?;
            let saved = self.docs.get(&docs)?;
            if self.task_order.follow(&all).gone || all.iter().any(|id| !saved.contains_key(*id) && !ids.contains(*id)) {
                return None;
            }
            ids.iter()
                .map(|id| {
                    let at = all.iter().position(|held| held == id)?;
                    Some((id.as_str(), at, *self.task_order.0.get(id)?))
                })
                .collect::<Option<_>>()?
        } else {
            let saved = self.docs.get(&docs)?;
            ids.iter()
                .map(|id| {
                    let at = items.iter().position(|item| item.text("id") == Some(id)).filter(|_| saved.contains_key(id))?;
                    Some((id.as_str(), at, i64::try_from(at).ok()?))
                })
                .collect::<Option<_>>()?
        };
        let saved = self.docs.get_mut(&docs)?;
        let mut differ = false;
        for (id, at, number) in found {
            differ |= write_doc(docs, &items[at], id, number, saved.entry(id.to_owned()).or_default(), work);
        }
        Some(differ)
    }

    fn key(&mut self, state: &State, key: &str, work: &mut Work<'_>) -> bool {
        let Some(value) = state.keys().get(key) else {
            if self.keys.remove(key).is_some() {
                work.row(Row::own("kv", key), "DELETE FROM kv WHERE key = ?1", vec![key.to_owned().into()]);
                return true;
            }
            return false;
        };
        let held = (key == QUEUES).then(|| hold_guests(value)).flatten();
        let value = held.as_ref().unwrap_or(value);
        let row = value.to_string();
        if !differs(self.keys.entry(key.to_owned()).or_default(), mark(&row, 0)) {
            return false;
        }
        if !OWN_TABLES.contains(&key) {
            work.row(Row::own("kv", key), "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)", vec![key.to_owned().into(), row.into()]);
        }
        true
    }

    fn chats(&mut self, state: &mut State, changes: &mut Changes, work: &mut Work<'_>) {
        let mut moved: HashMap<String, i64> = HashMap::new();
        if changes.chat_list {
            let ids: Vec<&str> = state.chats().iter().map(|chat| chat.id.as_str()).collect();
            let placed = self.chat_order.follow(&ids);
            let count = self.chats.len();
            if placed.gone {
                let kept: HashSet<&str> = ids.iter().copied().collect();
                self.chats.retain(|id, _| {
                    let stays = kept.contains(id.as_str());
                    if !stays {
                        work.statements.push(Statement::Drop { table: "chats", unit: Some(id.clone()), id: id.clone() });
                    }
                    stays
                });
            }
            moved = placed.moved;
            changes.chat_list = !moved.is_empty() || self.chats.len() != count;
        }
        let ids: Vec<String> = changes.chats.iter().chain(moved.keys()).cloned().collect::<HashSet<_>>().into_iter().collect();
        for id in ids {
            let number = self.chat_order.0.get(&id).copied().unwrap_or(0);
            let differ = state.chat_rows(&id).is_some_and(|chat| {
                if let Some(from) = chat.messages.changed_from() {
                    changes.messages_from.insert(id.clone(), from);
                }
                self.chat(chat, number, moved.contains_key(&chat.id), work)
            });
            if !differ {
                changes.chats.remove(&id);
                changes.messages_from.remove(&id);
            }
        }
    }

    fn chat(&mut self, chat: &mut Chat, number: i64, moved: bool, work: &mut Work<'_>) -> bool {
        let saved = self.chats.entry(chat.id.clone()).or_default();
        let schedules = chat.schedules.take();
        let row = chat.to_text();
        chat.schedules = schedules;
        let mut differ = false;
        if differs(&mut saved.row, mark(&row, number)) || moved {
            differ = true;
            work.row_of(
                &chat.id,
                Row::own("chats", &chat.id),
                "INSERT INTO chats (id, sort_order, bot_id, created_at, archived, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
                 ON CONFLICT(id) DO UPDATE SET sort_order=excluded.sort_order, bot_id=excluded.bot_id, created_at=excluded.created_at, archived=excluded.archived, data=excluded.data",
                vec![chat.id.clone().into(), number.into(), text(&chat.bot_id), chat.time.into(), i64::from(chat.is_archived()).into(), row.into()],
            );
        }
        let routines = chat.schedules.as_ref().map_or(0, |schedules| mark(&serde_json::to_string(schedules).unwrap_or_default(), 0));
        if saved.schedules != routines {
            differ = true;
            saved.schedules = routines;
            work.statements.push(Statement::Clear { table: "routines", unit: Some(chat.id.clone()), owner: chat.id.clone(), from: 0 });
            let schedules = chat.schedules.as_deref().unwrap_or_default();
            for (seq, (schedule, id)) in schedules.iter().zip(unique(schedules.iter().map(|schedule| schedule.text("id")), "sched")).enumerate() {
                work.row_of(
                    &chat.id,
                    Row::named("routines", &chat.id, &id, seq as i64),
                    "INSERT INTO routines (id, chat_id, seq, name, enabled, next_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    vec![
                        id.into(),
                        chat.id.clone().into(),
                        (seq as i64).into(),
                        maybe(schedule.text("name")),
                        i64::from(!schedule.no("enabled")).into(),
                        time(schedule.at("nextAt")),
                        schedule.to_string().into(),
                    ],
                );
            }
        }
        let touched = chat.messages.take_touched();
        let rows = touched_rows(&touched, saved.messages, chat.messages.len());
        if chat.messages.len() < saved.messages {
            work.statements.push(Statement::Clear { table: "messages", unit: Some(chat.id.clone()), owner: chat.id.clone(), from: chat.messages.len() as i64 });
            differ = true;
        }
        differ |= !rows.is_empty();
        for seq in rows {
            let Some(message) = chat.messages.get(seq) else { continue };
            work.row_of(
                &chat.id,
                Row::numbered("messages", &chat.id, seq as i64),
                "INSERT INTO messages (chat_id, seq, run_id, role, created_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
                 ON CONFLICT(chat_id, seq) DO UPDATE SET run_id=excluded.run_id, role=excluded.role, created_at=excluded.created_at, data=excluded.data",
                vec![
                    chat.id.clone().into(),
                    (seq as i64).into(),
                    maybe(message.run_id.as_deref()),
                    text(&message.role),
                    message.time.map_or(Sql::Null, Sql::from),
                    message.to_text().into(),
                ],
            );
            let words = message.text.clone().filter(|text| matches!(message.role.as_str(), "user" | "assistant") && !text.is_empty());
            work.statements.push(Statement::Words { chat: chat.id.clone(), seq: seq as i64, text: words });
        }
        saved.messages = chat.messages.len();
        if differ {
            saved.batch = work.batch;
        }
        let (database, id) = (work.database, chat.id.clone());
        chat.messages.saved_in(|| Arc::new(Messages { database: database.clone(), chat: id }));
        if differ && chat.messages.can_rest(TAIL) {
            database.history_retained();
        }
        differ
    }

    fn runs(&mut self, state: &mut State, changes: &mut Changes, work: &mut Work<'_>) {
        let mut moved: HashMap<String, i64> = HashMap::new();
        if changes.run_list {
            let ids: Vec<&str> = state.runs().iter().map(|run| run.id.as_str()).collect();
            let placed = self.run_order.follow(&ids);
            let count = self.runs.len();
            if placed.gone {
                let kept: HashSet<&str> = ids.iter().copied().collect();
                self.runs.retain(|id, _| {
                    let stays = kept.contains(id.as_str());
                    if !stays {
                        work.statements.push(Statement::Drop { table: "runs", unit: None, id: id.clone() });
                    }
                    stays
                });
            }
            moved = placed.moved;
            changes.run_list = !moved.is_empty() || self.runs.len() != count;
        }
        let ids: Vec<String> = changes.runs.iter().chain(moved.keys()).cloned().collect::<HashSet<_>>().into_iter().collect();
        for id in ids {
            let number = self.run_order.0.get(&id).copied().unwrap_or(0);
            let differ = state.run_rows(&id).is_some_and(|run| self.run(run, number, moved.contains_key(&run.id), work));
            if !differ {
                changes.runs.remove(&id);
            }
        }
    }

    fn run(&mut self, run: &mut Run, number: i64, moved: bool, work: &mut Work<'_>) -> bool {
        let saved = self.runs.entry(run.id.clone()).or_default();
        let (row, status) = run_row(run);
        let mut differ = false;
        if differs(&mut saved.row, mark(&row, number)) || moved {
            differ = true;
            work.row_of(
                &run.chat_id,
                Row::own("runs", &run.id),
                "INSERT INTO runs (id, sort_order, chat_id, status, created_at, finished_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
                 ON CONFLICT(id) DO UPDATE SET sort_order=excluded.sort_order, chat_id=excluded.chat_id, status=excluded.status, created_at=excluded.created_at, finished_at=excluded.finished_at, data=excluded.data",
                vec![run.id.clone().into(), number.into(), text(&run.chat_id), text(status), run.time.into(), run.finished.map_or(Sql::Null, Sql::from), row.into()],
            );
        }
        let touched = run.steps.take_touched();
        let rows = touched_rows(&touched, saved.steps, run.steps.len());
        // A step's key is its id, so steps that may have moved are taken away and written anew.
        let moved_from = match touched {
            Touched::All => 0,
            Touched::Some { from: Some(from), .. } => from.min(run.steps.len()),
            _ => run.steps.len(),
        };
        if moved_from < saved.steps {
            work.statements.push(Statement::Clear { table: "run_steps", unit: Some(run.chat_id.clone()), owner: run.id.clone(), from: moved_from as i64 });
            differ = true;
        }
        differ |= !rows.is_empty();
        if !rows.is_empty() {
            let ids = unique(run.steps.iter().map(|step| Some(step.id.as_str())), "step");
            for seq in rows {
                let Some(step) = run.steps.get(seq) else { continue };
                work.row_of(
                    &run.chat_id,
                    Row::named("run_steps", &run.id, &ids[seq], seq as i64),
                    "INSERT INTO run_steps (run_id, id, seq, name, status, started_at, finished_at, input, output, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10) \
                     ON CONFLICT(run_id, id) DO UPDATE SET seq=excluded.seq, name=excluded.name, status=excluded.status, started_at=excluded.started_at, finished_at=excluded.finished_at, \
                     input=excluded.input, output=excluded.output, data=excluded.data",
                    vec![
                        run.id.clone().into(),
                        ids[seq].clone().into(),
                        (seq as i64).into(),
                        maybe(step.name.as_deref()),
                        maybe(step.status.as_deref()),
                        step.started.map_or(Sql::Null, Sql::from),
                        step.finished.map_or(Sql::Null, Sql::from),
                        step.input.as_deref().map_or(Sql::Null, |text| work.clean(text).into()),
                        step.output.as_deref().map_or(Sql::Null, |text| work.clean(text).into()),
                        step_row(step, work).into(),
                    ],
                );
            }
        }
        saved.steps = run.steps.len();
        if differ {
            saved.batch = work.batch;
        }
        let (database, id) = (work.database, run.id.clone());
        run.steps.saved_in(|| Arc::new(Steps { database: database.clone(), run: id }));
        if differ && run.steps.can_rest(0) {
            database.history_retained();
        }
        differ
    }
}

/// Whether a waiting message or a turn is a guest's.
fn of_a_guest(marks: &Map) -> bool {
    marks.object("agentOrigin").or_else(|| marks.object("from")).is_some_and(|from| from.text("kind") == Some("guest"))
}

/// The waiting messages as their row has them, when that is another way: with the guests' held.
fn hold_guests(queues: &Value) -> Option<Value> {
    let waits = |item: &Value| item.as_object().is_some_and(of_a_guest) && !item.truthy(BY_HAND);
    if !queues.as_object()?.values().filter_map(Value::as_array).flatten().any(waits) {
        return None;
    }
    let mut queues = queues.clone();
    for item in waiting(&mut queues).filter(|item| waits(item)) {
        item.put(BY_HAND, true);
        item.put(GUEST_HELD, true);
    }
    Some(queues)
}

/// The waiting messages of every chat.
fn waiting(queues: &mut Value) -> impl Iterator<Item = &mut Value> {
    queues.as_object_mut().into_iter().flat_map(|queues| queues.values_mut()).filter_map(Value::as_array_mut).flatten()
}

/// A run as its row has it, and its status there.
fn run_row(run: &Run) -> (String, &str) {
    if run.status != "Working" || !of_a_guest(&run.extra) {
        return (run.to_text(), &run.status);
    }
    let mut row = run.to_map();
    row.put("status", "Stopped");
    row.put(GUEST_STATUS, run.status.as_str());
    (Value::Object(row).to_string(), "Stopped")
}

/// Keys of the state that have tables of their own.
const OWN_TABLES: [&str; 3] = ["toolPolicies", "toolUsage", "turnCheckpointBase"];

/// Which rows to write, given which were touched and how many the database has.
fn touched_rows(touched: &Touched, saved: usize, len: usize) -> Vec<usize> {
    match touched {
        Touched::No => (saved..len).collect(),
        Touched::All => (0..len).collect(),
        Touched::Some { rows, from } => {
            let from = from.unwrap_or(len).min(saved);
            rows.iter().copied().filter(|row| *row < from.min(len)).chain(from.min(len)..len).collect()
        }
    }
}

/// A step without what has columns of its own.
fn step_row(step: &Step, work: &Work<'_>) -> String {
    let mut map = step.to_map();
    for key in ["input", "output", "more"] {
        map.shift_remove(key);
    }
    for key in ["label", "progress"] {
        if let Some(Value::String(text)) = map.get_mut(key) {
            *text = work.clean(text);
        }
    }
    Value::Object(map).to_string()
}

/// A key for each row: its id, or its place when it has none, told apart when two are the same.
fn unique<'a>(ids: impl Iterator<Item = Option<&'a str>>, prefix: &str) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    ids.enumerate()
        .map(|(at, id)| {
            let base = id.filter(|id| !id.is_empty()).map_or_else(|| format!("{prefix}-{at}"), str::to_owned);
            let mut key = base.clone();
            let mut count = 2;
            while !seen.insert(key.clone()) {
                key.clone_from(&base);
                let _ = write!(key, "#{count}");
                count += 1;
            }
            key
        })
        .collect()
}

fn row_ids(items: &[Value], docs: Docs) -> Vec<String> {
    let prefix = match docs {
        Docs::Projects => "proj",
        Docs::Spaces => "space",
        Docs::Panels => "panel",
        Docs::Tasks => "task",
        Docs::Workflows => "wf",
        Docs::WorkflowRuns => "wfr",
    };
    unique(items.iter().map(|item| item.text("id")), prefix)
}

/// The statement that writes a document, and the values of its columns between its number and its data.
fn doc_row(docs: Docs, item: &Value) -> (&'static str, Vec<Sql>) {
    let of = |key: &str| maybe(item.text(key));
    let at = |key: &str| time(item.at(key));
    match docs {
        Docs::Projects => (
            "INSERT INTO projects (id, sort_order, name, created_at, data) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(id) DO UPDATE SET sort_order=excluded.sort_order, name=excluded.name, created_at=excluded.created_at, data=excluded.data",
            vec![of("name"), at("createdAt")],
        ),
        Docs::Spaces => (
            "INSERT INTO spaces (id, sort_order, name, builtin, created_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(id) DO UPDATE SET sort_order=excluded.sort_order, name=excluded.name, builtin=excluded.builtin, created_at=excluded.created_at, data=excluded.data",
            vec![of("name"), i64::from(item.truthy("builtin")).into(), at("createdAt")],
        ),
        Docs::Panels => (
            "INSERT INTO panels (id, sort_order, space_id, bot_id, chat_id, updated_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT(id) DO UPDATE SET sort_order=excluded.sort_order, space_id=excluded.space_id, bot_id=excluded.bot_id, chat_id=excluded.chat_id, updated_at=excluded.updated_at, data=excluded.data",
            vec![of("spaceId"), of("botId"), of("chatId"), at("updatedAt")],
        ),
        Docs::Tasks => (
            "INSERT INTO tasks (id, sort_order, bot_id, chat_id, status, priority, created_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT(id) DO UPDATE SET sort_order=excluded.sort_order, bot_id=excluded.bot_id, chat_id=excluded.chat_id, status=excluded.status, priority=excluded.priority, created_at=excluded.created_at, data=excluded.data",
            vec![of("botId"), of("chatId"), of("status"), of("priority"), at("createdAt")],
        ),
        Docs::Workflows => (
            "INSERT INTO workflows (id, sort_order, name, enabled, created_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(id) DO UPDATE SET sort_order=excluded.sort_order, name=excluded.name, enabled=excluded.enabled, created_at=excluded.created_at, data=excluded.data",
            vec![of("name"), i64::from(!item.no("enabled")).into(), at("createdAt")],
        ),
        Docs::WorkflowRuns => (
            "INSERT INTO workflow_runs (id, sort_order, workflow_id, status, created_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(id) DO UPDATE SET sort_order=excluded.sort_order, workflow_id=excluded.workflow_id, status=excluded.status, created_at=excluded.created_at, data=excluded.data",
            vec![of("workflowId"), of("status"), at("startedAt")],
        ),
    }
}

/// Writes a document when it or its place differs from what is saved. True when it does.
fn write_doc(docs: Docs, item: &Value, id: &str, number: i64, saved: &mut u64, work: &mut Work<'_>) -> bool {
    #[cfg(debug_assertions)]
    work.database.document_texts.fetch_add(1, Ordering::Relaxed);
    let row = item.to_string();
    if !differs(saved, mark(&row, number)) {
        return false;
    }
    let (sql, mut own) = doc_row(docs, item);
    let mut values = vec![id.to_owned().into(), number.into()];
    values.append(&mut own);
    values.push(row.into());
    work.row(Row::own(table(docs), id), sql, values);
    true
}

fn delete_doc(docs: Docs) -> &'static str {
    match docs {
        Docs::Projects => "DELETE FROM projects WHERE id = ?1",
        Docs::Spaces => "DELETE FROM spaces WHERE id = ?1",
        Docs::Panels => "DELETE FROM panels WHERE id = ?1",
        Docs::Tasks => "DELETE FROM tasks WHERE id = ?1",
        Docs::Workflows => "DELETE FROM workflows WHERE id = ?1",
        Docs::WorkflowRuns => "DELETE FROM workflow_runs WHERE id = ?1",
    }
}

fn table(docs: Docs) -> &'static str {
    match docs {
        Docs::WorkflowRuns => "workflow_runs",
        other => other.key(),
    }
}

/// For `retain`: keeps what is still there, and deletes what is not.
fn keep(id: &str, kept: &HashSet<&str>, table: &'static str, sql: &'static str, work: &mut Work<'_>) -> bool {
    let stays = kept.contains(id);
    if !stays {
        work.row(Row::own(table, id), sql, vec![id.to_owned().into()]);
    }
    stays
}

fn differs(saved: &mut u64, now: u64) -> bool {
    std::mem::replace(saved, now) != now
}

/// A row's mark, with its place. Never 0, which stands for "not saved".
fn mark(row: &str, place: i64) -> u64 {
    let mut hasher = std::hash::DefaultHasher::new();
    hasher.write(row.as_bytes());
    hasher.write_i64(place);
    hasher.finish().max(1)
}

fn text(value: &str) -> Sql {
    maybe(Some(value).filter(|value| !value.is_empty()))
}

fn maybe(value: Option<&str>) -> Sql {
    value.map_or(Sql::Null, |value| value.to_owned().into())
}

fn time(value: &Value) -> Sql {
    match (whole(value), value.as_f64()) {
        (Some(whole), _) => whole.into(),
        (None, Some(number)) => number.into(),
        _ => Sql::Null,
    }
}

// ── reading back ────────────────────────────────────────────────────────────────────────────────

struct Messages {
    database: Arc<Database>,
    chat: String,
}

impl Source<Message> for Messages {
    fn retained(&self) {
        self.database.history_retained();
    }

    fn read(&self, from: usize, to: usize) -> Vec<Message> {
        #[cfg(debug_assertions)]
        self.database.page_reads.fetch_add(1, Ordering::Relaxed);
        #[cfg(debug_assertions)]
        self.database.held_page_reads.fetch_add(u64::from(HELD.get()), Ordering::Relaxed);
        ReadBack::note(|read| read.messages += to.saturating_sub(from));
        self.database.rows(from, to, "SELECT seq, data FROM messages WHERE chat_id = ?1 AND seq >= ?2 AND seq < ?3 ORDER BY seq", &self.chat, |row| {
            parse(&row.get::<_, String>(1)?).map(Message::from_map)
        })
    }

    fn filed(&self, run: &str, below: usize) -> Vec<usize> {
        // By the run's own index: by the chat's, every row of its history would be looked at.
        self.database.places(
            "SELECT seq FROM messages INDEXED BY idx_messages_run WHERE run_id = ?1 AND chat_id = ?2 AND seq < ?3 \
             AND role = 'assistant' AND json_extract(data, '$.interim') IS NOT 1 ORDER BY seq DESC",
            rusqlite::params![run, self.chat, i64::try_from(below).unwrap_or(i64::MAX)],
        )
    }
}

struct Steps {
    database: Arc<Database>,
    run: String,
}

impl Source<Step> for Steps {
    fn retained(&self) {
        self.database.history_retained();
    }

    fn read(&self, from: usize, to: usize) -> Vec<Step> {
        #[cfg(debug_assertions)]
        self.database.step_reads.fetch_add(1, Ordering::Relaxed);
        #[cfg(debug_assertions)]
        self.database.held_step_reads.fetch_add(u64::from(HELD.get()), Ordering::Relaxed);
        ReadBack::note(|read| read.steps += to.saturating_sub(from));
        self.database.rows(
            from,
            to,
            "SELECT seq, data, input, output FROM run_steps WHERE run_id = ?1 AND seq >= ?2 AND seq < ?3 ORDER BY seq",
            &self.run,
            |row| {
                let mut step = Step::from_map(parse(&row.get::<_, String>(1)?)?);
                step.input = row.get(2)?;
                step.output = row.get(3)?;
                Ok(step)
            },
        )
    }
}

impl Database {
    /// A connection for who has the state: a free one, as long as there is one.
    fn of_a_holder(&self) -> MutexGuard<'_, Connection> {
        self.holders.iter().find_map(Mutex::try_lock).unwrap_or_else(|| self.holders[0].lock())
    }

    fn history_retained(&self) {
        self.kept.store(true, Ordering::Release);
        self.look();
    }

    fn look(&self) {
        if !self.pending.swap(true, Ordering::AcqRel) {
            self.retained.notify_one();
        }
    }

    /// The places of the rows a query names, in its order, without reading the rows.
    fn places(&self, sql: &'static str, params: impl rusqlite::Params) -> Vec<usize> {
        let begun = Instant::now();
        let connection = if HELD.get() { self.of_a_holder() } else { self.histories.lock() };
        let waited = begun.elapsed();
        let found: rusqlite::Result<Vec<i64>> =
            connection.prepare_cached(sql).and_then(|mut statement| statement.query_map(params, |row| row.get(0))?.collect());
        drop(connection);
        ReadBack::note(|read| {
            read.waited += waited;
            read.took += begun.elapsed() - waited;
        });
        let found = found.unwrap_or_else(|error| {
            tracing::error!(%error, "could not look rows up");
            Vec::new()
        });
        found.into_iter().filter_map(|at| usize::try_from(at).ok()).collect()
    }

    /// Rows `from..to` in their places. One that is missing or broken is an empty one, so the
    /// others keep their place.
    fn rows<T: Default>(&self, from: usize, to: usize, sql: &'static str, of: &str, read: impl Fn(&rusqlite::Row) -> rusqlite::Result<T>) -> Vec<T> {
        let mut rows: Vec<T> = std::iter::repeat_with(T::default).take(to.saturating_sub(from)).collect();
        let begun = Instant::now();
        let connection = if HELD.get() { self.of_a_holder() } else { self.histories.lock() };
        let waited = begun.elapsed();
        let number = |at: usize| i64::try_from(at).unwrap_or(i64::MAX);
        let filled = connection.prepare_cached(sql).and_then(|mut statement| {
            let mut found = statement.query((of, number(from), number(to)))?;
            while let Some(row) = found.next()? {
                let at = usize::try_from(row.get::<_, i64>(0)?).unwrap_or(usize::MAX);
                match (at.checked_sub(from).and_then(|at| rows.get_mut(at)), read(row)) {
                    (Some(place), Ok(value)) => *place = value,
                    (_, Err(error)) => tracing::error!(%error, of, at, "could not read a row back"),
                    _ => {}
                }
            }
            Ok(())
        });
        if let Err(error) = filled {
            tracing::error!(%error, of, "could not read rows back");
        }
        drop(connection);
        ReadBack::note(|read| {
            read.waited += waited;
            read.took += begun.elapsed() - waited;
        });
        rows
    }
}

/// A row's JSON, as `JavaScript` reads it.
fn value(text: &str) -> rusqlite::Result<Value> {
    js::parse(text).map_err(|error| rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error)))
}

/// A row that is an object.
fn parse(text: &str) -> rusqlite::Result<Map> {
    match value(text)? {
        Value::Object(map) => Ok(map),
        other => Err(rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, format!("a row holds {other}, not an object").into())),
    }
}

fn load(connection: &Connection, database: &Arc<Database>) -> rusqlite::Result<(State, Saved)> {
    let mut saved = Saved::default();

    let mut keys = Map::new();
    let mut statement = connection.prepare("SELECT key, value FROM kv ORDER BY rowid")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let (key, value): (String, String) = (row.get(0)?, row.get(1)?);
        if let Some(docs) = key.strip_prefix("__empty_").and_then(|name| Docs::ALL.into_iter().find(|docs| docs.key() == name)) {
            saved.empty.insert(docs);
        }
        if key.starts_with("__") {
            continue;
        }
        match js::parse(&value) {
            Ok(mut value) => {
                saved.keys.insert(key.clone(), mark(&value.to_string(), 0));
                if key == QUEUES {
                    for item in waiting(&mut value).filter(|item| item.truthy(GUEST_HELD)) {
                        item.drop_field(GUEST_HELD);
                        item.drop_field(BY_HAND);
                    }
                }
                keys.insert(key, value);
            }
            Err(error) => tracing::error!(%error, key, "a setting could not be read"),
        }
    }

    let mut bots = Vec::new();
    for (_, _, data) in listed(connection, "bots")? {
        let bot = Bot::from_map(parse(&data)?);
        saved.bots.insert(bot.id.clone(), mark(&bot.to_text(), bots.len() as i64));
        bots.push(bot);
    }

    let mut docs = BTreeMap::new();
    for kind in Docs::ALL {
        let mut items = Vec::new();
        let mut marks = HashMap::new();
        for (at, (id, number, data)) in listed(connection, table(kind))?.into_iter().enumerate() {
            let item = self::value(&data)?;
            let number = match saved.kept_order(kind) {
                Some(order) => {
                    order.0.insert(id.clone(), number);
                    number
                }
                None => at as i64,
            };
            marks.insert(id, mark(&item.to_string(), number));
            items.push(item);
        }
        saved.docs.insert(kind, marks);
        if !items.is_empty() {
            docs.insert(kind, items);
        }
    }

    let mut routines: HashMap<String, Vec<Value>> = HashMap::new();
    let mut statement = connection.prepare("SELECT chat_id, data FROM routines ORDER BY chat_id, seq")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        routines.entry(row.get(0)?).or_default().push(self::value(&row.get::<_, String>(1)?)?);
    }

    let mut chats = Vec::new();
    for (id, number, data) in listed(connection, "chats")? {
        let mut chat = Chat::from_map(parse(&data)?);
        // The row's key is what everything else of the chat is kept under.
        chat.id.clone_from(&id);
        let mut mine = SavedChat { row: mark(&chat.to_text(), number), ..SavedChat::default() };
        chat.schedules = routines.remove(&id);
        mine.schedules = chat.schedules.as_ref().map_or(0, |schedules| mark(&serde_json::to_string(schedules).unwrap_or_default(), 0));
        let (count, last): (i64, Option<i64>) =
            connection.prepare_cached("SELECT COUNT(*), MAX(seq) FROM messages WHERE chat_id = ?1")?.query_row([&id], |row| Ok((row.get(0)?, row.get(1)?)))?;
        let count = usize::try_from(count).unwrap_or(0);
        let whole = last.is_none_or(|last| usize::try_from(last + 1).is_ok_and(|end| end == count));
        let keep = if whole { TAIL } else { count };
        let mut tail: Vec<Message> = connection
            .prepare_cached("SELECT data FROM messages WHERE chat_id = ?1 ORDER BY seq DESC LIMIT ?2")?
            .query_and_then((&id, keep as i64), |row| parse(&row.get::<_, String>(0)?).map(Message::from_map))?
            .collect::<rusqlite::Result<_>>()?;
        tail.reverse();
        chat.messages = if whole {
            Rows::stored(count, tail, Arc::new(Messages { database: database.clone(), chat: id.clone() }))
        } else {
            // There is a hole in the numbers: the next change of the chat writes them all again.
            Rows::from(tail)
        };
        mine.messages = if whole { count } else { usize::try_from(last.unwrap_or(0) + 1).unwrap_or(0) };
        saved.chat_order.0.insert(id.clone(), number);
        saved.chats.insert(id, mine);
        chats.push(chat);
    }

    let mut steps: HashMap<String, usize> = HashMap::new();
    let mut statement = connection.prepare("SELECT run_id, COUNT(*) FROM run_steps GROUP BY run_id")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        steps.insert(row.get(0)?, usize::try_from(row.get::<_, i64>(1)?).unwrap_or(0));
    }
    let mut runs = Vec::new();
    for (id, number, data) in listed(connection, "runs")? {
        let mut run = Run::from_map(parse(&data)?);
        run.id.clone_from(&id);
        if let Some(Value::String(status)) = run.extra.shift_remove(GUEST_STATUS)
            && run.status == "Stopped"
        {
            run.status = status;
        }
        let count = steps.remove(&id).unwrap_or(0);
        saved.runs.insert(id.clone(), SavedRun { row: mark(&run_row(&run).0, number), steps: count, batch: 0 });
        saved.run_order.0.insert(id.clone(), number);
        run.steps = Rows::stored(count, Vec::new(), Arc::new(Steps { database: database.clone(), run: id }));
        runs.push(run);
    }

    Ok((State::new(bots, chats, runs, docs, keys), saved))
}

fn listed(connection: &Connection, table: &str) -> rusqlite::Result<Vec<(String, i64, String)>> {
    connection
        .prepare(&format!("SELECT id, sort_order, data FROM {table} ORDER BY sort_order, rowid"))?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect()
}

/// A value as the database takes it: a list or an object as its JSON.
fn to_sql(value: &Value) -> Sql {
    match value {
        Value::Null => Sql::Null,
        Value::Bool(yes) => Sql::Integer(i64::from(*yes)),
        Value::Number(number) => number.as_i64().map_or_else(|| Sql::Real(number.as_f64().unwrap_or(0.0)), Sql::Integer),
        Value::String(text) => Sql::Text(text.clone()),
        other => Sql::Text(bk_base::js::stringify(other)),
    }
}

fn from_sql(value: ValueRef) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(number) => number.into(),
        ValueRef::Real(number) => bk_base::json::number(number),
        ValueRef::Text(text) => String::from_utf8_lossy(text).into_owned().into(),
        ValueRef::Blob(bytes) => Value::Array(bytes.iter().map(|byte| (*byte).into()).collect()),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;

    use super::*;

    /// The short way for new ones must give what the long way gives.
    #[test]
    fn new_ones_get_the_numbers_they_always_got() {
        let start = || {
            let mut order = Order::default();
            order.settle(&["b", "c", "d"]);
            order
        };
        for (ids, short) in [
            (&["b", "c", "d"][..], true),
            (&["b", "c", "d", "e", "f"], true),
            (&["y", "z", "b", "c", "d"], true),
            (&["z", "b", "c", "d", "e"], true),
            (&["b", "c"], false),
            (&["b", "d", "c"], false),
            (&["b", "x", "c", "d"], false),
            (&["b", "c", "d", "e", "e"], false),
            (&["b", "c", "e"], false),
            (&[], false),
        ] {
            let (mut long, mut order) = (start(), start());
            let numbers = long.settle(ids);
            let differ: HashMap<String, i64> =
                ids.iter().zip(&numbers).filter(|(id, number)| start().0.get(**id) != Some(number)).map(|(id, number)| ((*id).to_owned(), *number)).collect();
            assert_eq!(order.added(ids).is_some(), short, "{ids:?}");
            let placed = order.follow(ids);
            assert_eq!((&placed.moved, &order.0), (&differ, &long.0), "{ids:?}");
            assert!(placed.gone || ["b", "c", "d"].iter().all(|id| ids.contains(id)), "{ids:?}");
        }
    }

    /// Everyone waits for who has the state, so that one waits for nobody: not for who reads a long history while the state is
    /// free, nor for a change of a table that is being written.
    #[tokio::test]
    async fn who_has_the_state_reads_while_every_other_connection_is_taken() {
        let folder = tempfile::tempdir().unwrap();
        let open = || Store::open(folder.path(), Options::default()).unwrap();
        {
            let store = open();
            let mut chat = Chat { id: "a".into(), ..Chat::default() };
            chat.messages = (0..200).map(|at| Message::new("user", format!("message {at}"), at)).collect::<Vec<_>>().into();
            store.write().add_chat(chat);
            store.stop().await.unwrap();
        }
        let store = open();
        let (said, says) = mpsc::channel();
        let taken = [&store.database.connection, &store.database.histories, &store.database.long, &store.database.searches].map(Mutex::lock);
        let reader = std::thread::spawn({
            let store = store.clone();
            move || {
                let state = store.read();
                let words = state.chat("a").unwrap().messages.get(3).unwrap().words().to_owned();
                let _ = said.send((words, store.query("SELECT COUNT(*) FROM messages", &[]).unwrap()));
            }
        });
        let first = says.recv_timeout(Duration::from_secs(5));
        drop(taken);
        reader.join().unwrap();
        assert_eq!(first, Ok(("message 3".to_owned(), vec![vec![Value::from(200)]])), "it waited for somebody, and everyone for it");
        // Several can read the state at a time: each has a connection as long as there is one.
        let first = store.database.of_a_holder();
        assert!(store.database.holders.iter().filter_map(Mutex::try_lock).count() == HOLDERS - 1);
        // They are for reading.
        assert!(first.execute("DELETE FROM messages", []).is_err());
    }
}
