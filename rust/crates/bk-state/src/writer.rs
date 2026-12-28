//! The thread that writes what changed.
//!
//! What changes in a moment is written together, in one transaction. While the disk is slow, or
//! takes nothing, the newest version of every changed row waits in memory and the thread tries
//! again; whoever makes much of it can wait for room, with the state let go ([`Outbox::room`]).
//!
//! It is all or nothing: a message, its run and the queue it waited in are saved together, so a
//! restart never finds one without the others. When the database refuses a row, nothing is written,
//! everything stays in memory, and a save says that it failed. The chat of that row is then written
//! anew as a whole ([`Outbox::take_refused`]): what it was thought to have in the database may be
//! what is wrong.

use std::{
    collections::HashSet,
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use bk_base::{Error, Result};
use parking_lot::{Condvar, Mutex};
use rusqlite::{Connection, ErrorCode};
use tokio::sync::{Notify, oneshot};

use crate::{
    store::{Scrub, step_statement},
    waiting::{Statement, Waiting},
};

/// How long it waits for more to come before it writes.
const GATHER: Duration = Duration::from_millis(200);
/// It doesn't wait any longer when this much is there.
const PLENTY: usize = 4 << 20;
/// How long it waits after a failure (a full disk) before it tries again.
const AGAIN: Duration = Duration::from_secs(2);
/// Who makes changes should wait while this much isn't written.
const FULL: usize = 64 << 20;

type Told = oneshot::Sender<Result<()>>;

#[derive(Default)]
struct Queue {
    waiting: Waiting,
    /// Who waits until what is here now is written.
    asked: Vec<Told>,
    stop: bool,
    closed: bool,
}

/// What the state hands to the thread.
#[derive(Default)]
pub(crate) struct Outbox {
    queue: Mutex<Queue>,
    wake: Condvar,
    /// How much of it is being written now.
    writing: AtomicUsize,
    /// The last change that is in the database.
    written: AtomicU64,
    failing: AtomicBool,
    /// Chats with a row that the database refused.
    refused: Mutex<HashSet<String>>,
    emptied: Notify,
    /// Takes the secrets out of the steps, on this side of the state.
    scrub: Option<Scrub>,
}

impl Outbox {
    pub fn cleaning(scrub: Option<Scrub>) -> Self {
        Self { scrub, ..Self::default() }
    }

    /// Takes the secrets out of the steps that wait, before the database is held for writing. A scrubber that breaks
    /// leaves a step without its words: they are never written as they came, and the thread goes on writing the rest.
    fn clean(&self, waiting: &mut Waiting) {
        waiting.clean(|row, unit, step| {
            catch_unwind(AssertUnwindSafe(|| step_statement(row, unit, step, self.scrub.as_ref()))).unwrap_or_else(|_| {
                tracing::error!("secrets could not be taken out of a step, so it is saved without its words");
                let blank: Scrub = Arc::new(|_| Some(String::new()));
                step_statement(row, unit, step, Some(&blank))
            })
        });
    }

    pub fn push(&self, batch: u64, statements: Vec<Statement>) {
        let mut queue = self.queue.lock();
        if queue.closed {
            return;
        }
        let before = queue.waiting.bytes();
        for statement in statements {
            queue.waiting.push(statement);
        }
        queue.waiting.latest = batch;
        // It wakes for the first change, and once there is plenty.
        if before == 0 || (before < PLENTY && queue.waiting.bytes() >= PLENTY) {
            self.wake.notify_one();
        }
    }

    /// Asks for everything to be written now. The answer comes when it is, or can't be.
    pub fn ask(&self, stop: bool) -> Result<oneshot::Receiver<Result<()>>> {
        let (tell, told) = oneshot::channel();
        let mut queue = self.queue.lock();
        if queue.closed {
            return Err(closed());
        }
        queue.asked.push(tell);
        queue.stop |= stop;
        self.wake.notify_one();
        Ok(told)
    }

    /// Lets the thread end once it has written what is there.
    pub fn leave(&self) {
        self.queue.lock().stop = true;
        self.wake.notify_one();
    }

    pub fn written(&self) -> u64 {
        self.written.load(Ordering::Acquire)
    }

    pub fn is_failing(&self) -> bool {
        self.failing.load(Ordering::Relaxed)
    }

    /// The chats that have to be written anew as a whole.
    pub fn take_refused(&self) -> HashSet<String> {
        std::mem::take(&mut self.refused.lock())
    }

    pub fn has_refused(&self) -> bool {
        !self.refused.lock().is_empty()
    }

    /// How much isn't in the database yet, in bytes.
    pub fn unwritten(&self) -> usize {
        self.queue.lock().waiting.bytes() + self.writing.load(Ordering::Acquire)
    }

    /// Waits while too much isn't written. The state must not be held.
    pub async fn room(&self) {
        loop {
            let emptied = self.emptied.notified();
            if self.unwritten() < FULL {
                return;
            }
            emptied.await;
        }
    }

    fn work(&self, connection: &mut Connection, again_after: Duration) {
        let (mut again, mut failures): (Option<Instant>, u32) = (None, 0);
        loop {
            let (mut waiting, asked, stop) = {
                let mut queue = self.queue.lock();
                let mut due = None;
                while !queue.stop && queue.asked.is_empty() {
                    if queue.waiting.is_empty() {
                        self.wake.wait(&mut queue);
                        continue;
                    }
                    let now = Instant::now();
                    let due = again.unwrap_or_else(|| *due.get_or_insert(now + GATHER));
                    if now >= due || (again.is_none() && queue.waiting.bytes() >= PLENTY) {
                        break;
                    }
                    self.wake.wait_until(&mut queue, due);
                }
                self.writing.store(queue.waiting.bytes(), Ordering::Release);
                (std::mem::take(&mut queue.waiting), std::mem::take(&mut queue.asked), queue.stop)
            };
            self.clean(&mut waiting);
            let saved = if waiting.is_empty() { Ok(()) } else { write(connection, &waiting) };
            self.failing.store(saved.is_err(), Ordering::Relaxed);
            let saved = match saved {
                Ok(()) => {
                    (again, failures) = (None, 0);
                    self.written.fetch_max(waiting.latest, Ordering::AcqRel);
                    Ok(())
                }
                Err(Stopped { error, refused }) => {
                    tracing::error!(%error, chat = refused, "could not save the workspace");
                    // What was refused is refused again, until something changes.
                    failures = if refused.is_some() { failures + 1 } else { 0 };
                    again = Some(Instant::now() + again_after * 2_u32.pow(failures.min(5)));
                    self.refused.lock().extend(refused);
                    // What changed meanwhile is newer.
                    let mut queue = self.queue.lock();
                    let later = std::mem::replace(&mut queue.waiting, waiting);
                    queue.waiting.append(later);
                    Err(Error::system(format!("workspace database: {error}")))
                }
            };
            self.writing.store(0, Ordering::Release);
            self.emptied.notify_waiters();
            if stop {
                self.queue.lock().closed = true;
            }
            for tell in asked {
                let _ = tell.send(saved.clone());
            }
            if stop {
                return;
            }
        }
    }
}

pub(crate) fn closed() -> Error {
    Error::system("the workspace database is closed")
}

/// Why nothing was written, and the chat of the row that the database refused, when it did.
struct Stopped {
    error: rusqlite::Error,
    refused: Option<String>,
}

impl From<rusqlite::Error> for Stopped {
    fn from(error: rusqlite::Error) -> Self {
        Self { error, refused: None }
    }
}

fn write(connection: &mut Connection, waiting: &Waiting) -> Result<(), Stopped> {
    let transaction = connection.transaction()?;
    for statement in waiting.iter() {
        if let Err(error) = statement.run(&transaction) {
            let refusal = matches!(&error, rusqlite::Error::SqliteFailure(why, _) if matches!(why.code, ErrorCode::ConstraintViolation | ErrorCode::TooBig | ErrorCode::TypeMismatch));
            let refused = statement.unit().filter(|_| refusal).map(str::to_owned);
            return Err(Stopped { error, refused });
        }
    }
    Ok(transaction.commit()?)
}

/// Starts the thread.
pub(crate) fn start(outbox: &Arc<Outbox>, connection: Connection) -> std::io::Result<thread::JoinHandle<()>> {
    start_with(outbox, connection, AGAIN)
}

fn start_with(outbox: &Arc<Outbox>, mut connection: Connection, again: Duration) -> std::io::Result<thread::JoinHandle<()>> {
    let outbox = outbox.clone();
    thread::Builder::new().name("bk-workspace-db".into()).spawn(move || outbox.work(&mut connection, again))
}

#[cfg(test)]
mod tests {
    use rusqlite::types::Value as Sql;

    use super::*;
    use crate::{schema, waiting::Row};

    const KEY: &str = "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)";

    fn key(name: &str, value: String) -> Vec<Statement> {
        vec![Statement::Row { row: Row::own("kv", name), unit: None, sql: KEY, values: vec![name.to_owned().into(), Sql::Text(value)] }]
    }

    fn read(connection: &Connection, name: &str) -> Option<String> {
        connection.query_row("SELECT value FROM kv WHERE key = ?1", [name], |row| row.get(0)).ok()
    }

    #[tokio::test]
    async fn a_disk_that_takes_nothing_for_a_while_gets_the_latest_in_the_end() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("workspace.db");
        let (writing, other) = (schema::open(&path).unwrap(), schema::open(&path).unwrap());
        writing.busy_timeout(Duration::from_millis(5)).unwrap();
        let outbox = Arc::new(Outbox::default());
        let thread = start_with(&outbox, writing, Duration::from_millis(20)).unwrap();
        // Somebody else keeps the database to itself.
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        for number in 1..=20_000_u64 {
            outbox.push(number, key(&format!("k{}", number % 7), format!("{number:01000}")));
            assert!(outbox.unwritten() < 40_000, "only the newest versions wait: {}", outbox.unwritten());
            if number % 2_000 == 0 {
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        }
        assert!(outbox.ask(false).unwrap().await.unwrap().is_err(), "it says that it can't");
        assert!(outbox.is_failing() && outbox.written() == 0);
        other.execute_batch("COMMIT").unwrap();
        outbox.ask(false).unwrap().await.unwrap().unwrap();
        assert!(!outbox.is_failing());
        assert_eq!((outbox.written(), outbox.unwritten()), (20_000, 0));
        for number in 19_994..=20_000_u64 {
            assert_eq!(read(&other, &format!("k{}", number % 7)), Some(format!("{number:01000}")));
        }
        outbox.ask(true).unwrap().await.unwrap().unwrap();
        thread.join().unwrap();
        assert!(outbox.ask(false).is_err());
    }

    #[tokio::test]
    async fn a_stream_of_changes_is_written_on_the_way() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("workspace.db");
        let outbox = Arc::new(Outbox::default());
        start(&outbox, schema::open(&path).unwrap()).unwrap();
        let other = schema::open(&path).unwrap();
        let begun = Instant::now();
        let mut number = 0;
        // It never stops coming, and still something is written every moment.
        while outbox.written() == 0 {
            number += 1;
            outbox.push(number, key("k", number.to_string()));
            assert!(begun.elapsed() < Duration::from_secs(5), "nothing was written while changes came");
        }
        assert!(begun.elapsed() >= GATHER / 2);
        assert!(read(&other, "k").is_some());
        outbox.leave();
    }

    #[tokio::test]
    async fn who_makes_too_much_waits_for_room() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("workspace.db");
        let (writing, other) = (schema::open(&path).unwrap(), schema::open(&path).unwrap());
        writing.busy_timeout(Duration::from_millis(5)).unwrap();
        let outbox = Arc::new(Outbox::default());
        start_with(&outbox, writing, Duration::from_millis(20)).unwrap();
        outbox.room().await;
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        outbox.push(1, key("big", "x".repeat(FULL)));
        assert!(tokio::time::timeout(Duration::from_millis(80), outbox.room()).await.is_err());
        other.execute_batch("COMMIT").unwrap();
        tokio::time::timeout(Duration::from_secs(10), outbox.room()).await.expect("there is room again");
        outbox.leave();
    }
}
