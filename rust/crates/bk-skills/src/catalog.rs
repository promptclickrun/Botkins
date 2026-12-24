//! What the keeper knows of the disk: the skills in each folder, which folders are plugins, whether a path is there and which script a command has.
//!
//! The JavaScript walks the folders each time a list is asked for, in the one thread of its host. Here the state is held for moments only, and
//! a turn asks for its skills while it is held, so a turn never touches a disk: it is answered from what was seen last ([`Read::Cached`]). What was
//! seen is kept with a [`Stamp`] of every folder and file that was read, and a call that is made off the state ([`Read::Fresh`]) looks at the
//! stamps again, which is a `stat` for each, and walks again only what changed. The keeper makes such a pass after its own edits and from time
//! to time on its own thread, so a folder that is changed outside Botkins shows within a few seconds, and an edit shows at the next turn.

use std::{
    collections::HashMap,
    path::Path,
    sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    time::{Duration, Instant},
};

use bk_base::Value;
use bk_plugins::{reading::MANIFESTS, script_commands::SCRIPT_FILE};
use parking_lot::Mutex;

use crate::disk::{Stamp, lstat, skills_in_stamped};

/// How long what was seen is trusted before a pass looks at the stamps again.
const CHECK_EVERY: Duration = Duration::from_secs(3);

/// How a question about the disk is answered.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Read {
    /// From what was seen last, and no more: for a caller that holds the state. A question that was never asked gets the answer of a host where
    /// everything is as it should be, and the keeper is told to look.
    Cached,
    /// What the stamps say still holds is not read again; the rest is read now. Never with the state held.
    Fresh,
}

/// What lies at a path, as `lstat` says.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Kind {
    Missing,
    Dir,
    /// A link, a file or anything else.
    Other,
}

/// A question about the disk.
#[derive(Clone, PartialEq, Eq, Hash)]
enum Ask {
    Skills { folder: String, origin: String, standalone: Vec<String> },
    Plugin(String),
    Exists(String),
    Kind(String),
    Script(String),
}

#[derive(Clone)]
enum Answer {
    Skills(Vec<Value>),
    Flag(bool),
    Kind(Kind),
    Script(Option<String>),
}

impl Ask {
    /// The answer for a path nobody has looked at yet.
    fn unknown(&self) -> Answer {
        match self {
            Self::Skills { .. } => Answer::Skills(Vec::new()),
            Self::Plugin(_) => Answer::Flag(false),
            Self::Exists(_) => Answer::Flag(true),
            Self::Kind(_) => Answer::Kind(Kind::Dir),
            Self::Script(_) => Answer::Script(None),
        }
    }
}

struct Seen {
    answer: Answer,
    stamps: Vec<Stamp>,
    /// Set when the keeper changed files itself: the stamps are not trusted until it was read again.
    doubted: bool,
    /// The pass in which this was last looked at; what no pass looks at any more is let go.
    round: u64,
}

/// What was seen of the disk.
#[derive(Default)]
pub(crate) struct Catalog {
    seen: Mutex<HashMap<Ask, Seen>>,
    round: AtomicU64,
    /// How many folders were walked, for whoever wants to know that a turn walks none.
    walks: AtomicUsize,
    /// Set when a [`Read::Cached`] question was not known.
    cold: AtomicBool,
    /// When a pass ended.
    last: Mutex<Option<Instant>>,
    /// Whether a bot's shell can run `botkins`, as the last pass found it.
    reach: Mutex<Option<bool>>,
}

impl Catalog {
    /// How many folders were walked so far.
    pub(crate) fn walks(&self) -> usize {
        self.walks.load(Ordering::Relaxed)
    }

    /// A pass begins: what it looks at is kept.
    pub(crate) fn begin(&self) {
        self.round.fetch_add(1, Ordering::Relaxed);
    }

    /// A pass ended: what it did not look at is let go, and the time is taken.
    pub(crate) fn finish(&self) {
        let round = self.round.load(Ordering::Relaxed);
        self.seen.lock().retain(|_, seen| seen.round >= round);
        *self.last.lock() = Some(Instant::now());
    }

    /// Nothing seen is trusted any more, for a caller that knows files changed in a way a stamp cannot show (a rewrite in the tick of the last
    /// one). What was seen is still what a turn is told until it was read again, so a turn never sees a list that is empty for the while.
    pub(crate) fn doubt(&self) {
        for seen in self.seen.lock().values_mut() {
            seen.doubted = true;
        }
        *self.last.lock() = None;
    }

    /// Whether a bot's shell can run `botkins`: asked of the host when it is a [`Read::Fresh`] question (the answer is kept), and what was
    /// kept otherwise, which is yes before the first time.
    pub(crate) fn reachable(&self, read: Read, ask: impl FnOnce() -> bool) -> bool {
        match read {
            Read::Fresh => {
                let now = ask();
                *self.reach.lock() = Some(now);
                now
            }
            Read::Cached => {
                let kept = *self.reach.lock();
                kept.unwrap_or_else(|| {
                    self.cold.store(true, Ordering::Relaxed);
                    true
                })
            }
        }
    }

    /// Whether a question was not known since the last time this was asked.
    pub(crate) fn take_cold(&self) -> bool {
        self.cold.swap(false, Ordering::Relaxed)
    }

    /// Whether it has been a while since a pass looked at the stamps.
    pub(crate) fn due(&self) -> bool {
        self.last.lock().is_none_or(|at| at.elapsed() >= CHECK_EVERY)
    }

    fn answer(&self, read: Read, ask: Ask, make: impl FnOnce() -> (Answer, Vec<Stamp>)) -> Answer {
        match read {
            Read::Cached => {
                let held = self.seen.lock().get(&ask).map(|seen| seen.answer.clone());
                held.unwrap_or_else(|| {
                    self.cold.store(true, Ordering::Relaxed);
                    ask.unknown()
                })
            }
            Read::Fresh => {
                let round = self.round.load(Ordering::Relaxed);
                let held = self.seen.lock().get(&ask).filter(|seen| !seen.doubted).map(|seen| (seen.answer.clone(), seen.stamps.clone()));
                if let Some((answer, stamps)) = held
                    && stamps.iter().all(Stamp::holds)
                {
                    if let Some(seen) = self.seen.lock().get_mut(&ask) {
                        seen.round = round;
                    }
                    return answer;
                }
                let (answer, stamps) = make();
                self.seen.lock().insert(ask, Seen { answer: answer.clone(), stamps, doubted: false, round });
                answer
            }
        }
    }

    /// `skills_in`.
    pub(crate) fn skills_in(&self, read: Read, folder: &str, origin: &str, standalone: &[String]) -> Vec<Value> {
        let ask = Ask::Skills { folder: folder.to_owned(), origin: origin.to_owned(), standalone: standalone.to_vec() };
        match self.answer(read, ask, || {
            self.walks.fetch_add(1, Ordering::Relaxed);
            let (found, stamps) = skills_in_stamped(folder, origin, standalone);
            (Answer::Skills(found), stamps)
        }) {
            Answer::Skills(found) => found,
            _ => Vec::new(),
        }
    }

    /// `is_plugin`.
    pub(crate) fn is_plugin(&self, read: Read, path: &str) -> bool {
        let made = || {
            let stamps: Vec<Stamp> = MANIFESTS.iter().map(|file| Stamp::of(&Path::new(path).join(file), true)).collect();
            (Answer::Flag(MANIFESTS.iter().any(|file| Path::new(path).join(file).exists())), stamps)
        };
        matches!(self.answer(read, Ask::Plugin(path.to_owned()), made), Answer::Flag(true))
    }

    /// `existsSync`.
    pub(crate) fn exists(&self, read: Read, path: &Path) -> bool {
        let made = || (Answer::Flag(path.exists()), vec![Stamp::of(path, true)]);
        matches!(self.answer(read, Ask::Exists(path.to_string_lossy().into_owned()), made), Answer::Flag(true))
    }

    /// What `lstat` says lies at the path.
    pub(crate) fn kind(&self, read: Read, path: &Path) -> Kind {
        let made = || {
            let kind = match lstat(path) {
                None => Kind::Missing,
                Some(info) if info.is_dir() => Kind::Dir,
                Some(_) => Kind::Other,
            };
            (Answer::Kind(kind), vec![Stamp::of(path, false)])
        };
        match self.answer(read, Ask::Kind(path.to_string_lossy().into_owned()), made) {
            Answer::Kind(kind) => kind,
            _ => Kind::Dir,
        }
    }

    /// The script in a command's folder, as `script_text` reads it.
    pub(crate) fn script(&self, read: Read, dir: &str) -> Option<String> {
        let made = || {
            let stamps = vec![Stamp::of(Path::new(dir), false), Stamp::of(&Path::new(dir).join(SCRIPT_FILE), false)];
            (Answer::Script(crate::keeper::script_text(dir)), stamps)
        };
        match self.answer(read, Ask::Script(dir.to_owned()), made) {
            Answer::Script(text) => text,
            _ => None,
        }
    }
}
