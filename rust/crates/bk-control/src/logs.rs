//! The host's log: the last lines in memory for `botkins logs`, the same lines in a file
//! (`<root>/logs/botkins.log`, readable by the host's user only) and on standard output. Follows
//! `desktop/desktop/terminal/logs.mjs`.
//!
//! No secret belongs in a log. The host never logs a pairing code, a token or a key on purpose;
//! [`scrub`] is the second line of defence, for a line written by a tool or a library the host
//! doesn't control: what looks like a credential is replaced before the line is kept anywhere.

use std::{
    collections::VecDeque,
    fs::OpenOptions,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::Duration,
};

use bk_base::{
    Value, js, json,
    os::{DirBuilderExt, OpenOptionsExt},
    time,
};
use parking_lot::Mutex;
use regex::Regex;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// The levels, from the one that is said most rarely.
pub const LEVELS: [&str; 3] = ["error", "info", "debug"];
const MAX_LINE: usize = 4000;
const MAX_FILE: u64 = 5 * 1024 * 1024;
const KEPT_FILES: usize = 3;
const HIDDEN: &str = "[hidden]";

/// JavaScript's `\s`, for the inside of a character class.
const SPACE: &str = r"\x{9}-\x{d}\x{20}\x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

fn pattern(text: &str) -> Regex {
    Regex::new(&text.replace("<S>", SPACE)).expect("a fixed pattern")
}

/// Each pattern with what replaces it. Case does not matter in the ones that say so; a word is as
/// JavaScript has it: ASCII letters, digits and the underscore.
static PATTERNS: LazyLock<Vec<(Regex, String)>> = LazyLock::new(|| {
    let hidden = |before: &str, after: &str| format!("{before}{HIDDEN}{after}");
    vec![
        // A pairing or invite link: the code and the key it carries.
        (pattern(r#"(?i)(?-u:\b)botkins://[^<S>"'<>]+"#), hidden("botkins://", "")),
        // Authorization headers and bearer tokens.
        (pattern(r#"(?i)(?-u:\b)(authorization[<S>]*[:=][<S>]*)(?:bearer[<S>]+|basic[<S>]+)?[^<S>"',;]+"#), hidden("${1}", "")),
        (pattern(r"(?i)(?-u:\b)bearer[<S>]+[A-Za-z0-9._~+/=-]{8,}"), hidden("Bearer ", "")),
        // name=value and "name": "value" for names that hold secrets.
        (
            pattern(
                r#"(?i)((?:^|[<S>"'{,(?&])["']?[0-9A-Za-z_.-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|credential|cookie|session[_-]?id)[0-9A-Za-z_.-]*["']?[<S>]*[:=][<S>]*["']?)[^<S>"',;&})]{4,}"#,
            ),
            hidden("${1}", ""),
        ),
        // Well-known token shapes: OpenAI and Anthropic keys, GitHub, Slack, Google, AWS, JSON web tokens.
        (pattern(r"(?-u:\b)sk-[A-Za-z0-9_-]{16,}"), HIDDEN.into()),
        (pattern(r"(?-u:\b)(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}"), HIDDEN.into()),
        (pattern(r"(?-u:\b)xox[abposr]-[A-Za-z0-9-]{10,}"), HIDDEN.into()),
        (pattern(r"(?-u:\b)AIza[A-Za-z0-9_-]{30,}"), HIDDEN.into()),
        (pattern(r"(?-u:\b)AKIA[A-Z0-9]{16}(?-u:\b)"), HIDDEN.into()),
        (pattern(r"(?-u:\b)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"), HIDDEN.into()),
        // A sign-in in an address: https://user:password@host.
        (pattern(r"(?i)((?-u:\b)[a-z][a-z0-9+.-]*://)[^<S>/@:]+:[^<S>/@]+@"), hidden("${1}", "@")),
        // The host key store's own wrapped values.
        (pattern(r"(?-u:\b)bk1\.[A-Za-z0-9+/=]{20,}"), hidden("bk1.", "")),
    ]
});

/// A line with whatever looks like a credential replaced by "[hidden]".
pub fn scrub(line: &str) -> String {
    let mut text = line.to_owned();
    for (found, replacement) in PATTERNS.iter() {
        text = found.replace_all(&text, replacement.as_str()).into_owned();
    }
    text
}

struct Entry {
    n: u64,
    time: String,
    level: &'static str,
    text: String,
}

impl Entry {
    fn view(&self) -> Value {
        json!({"n": self.n, "time": self.time, "level": self.level, "text": self.text})
    }
}

struct Inner {
    kept: VecDeque<Entry>,
    serial: u64,
    threshold: usize,
    size: Option<u64>,
}

/// What a read answers: the entries after a number, and the number to ask after next.
pub struct Read {
    pub entries: Vec<Value>,
    pub next: u64,
}

impl Read {
    pub fn view(self) -> Value {
        json!({"entries": self.entries, "next": self.next})
    }
}

/// Where a line is also written, as it comes.
pub type Out = Box<dyn Fn(&str) + Send + Sync>;

/// Where lines go besides memory.
pub struct Sinks {
    /// The log file, or nothing to keep lines in memory only.
    pub file: Option<PathBuf>,
    /// Standard output, or nothing to stay quiet.
    pub out: Option<Out>,
}

pub struct Log {
    inner: Mutex<Inner>,
    lines: usize,
    file: Option<PathBuf>,
    out: Option<Out>,
    wake: watch::Sender<u64>,
}

impl Log {
    /// A log that keeps `lines` recent lines, and says what is at `level` or more rarely said.
    pub fn new(sinks: Sinks, lines: usize, level: &str) -> Arc<Self> {
        if let Some(parent) = sinks.file.as_deref().and_then(Path::parent) {
            let _ = std::fs::DirBuilder::new().recursive(true).mode(0o700).create(parent);
        }
        Arc::new(Self {
            inner: Mutex::new(Inner { kept: VecDeque::new(), serial: 0, threshold: LEVELS.iter().position(|known| *known == level).unwrap_or(0), size: None }),
            lines,
            file: sinks.file,
            out: sinks.out,
            wake: watch::channel(0).0,
        })
    }

    /// A log in memory only.
    pub fn in_memory(lines: usize) -> Arc<Self> {
        Self::new(Sinks { file: None, out: None }, lines, "info")
    }

    fn to_file(&self, inner: &mut Inner, text: &str) {
        let Some(file) = &self.file else { return };
        // A log that can't be written (a full disk) must not stop the host.
        let _ = (|| -> std::io::Result<()> {
            let size = match inner.size {
                Some(size) => size,
                None => std::fs::metadata(file).map_or(0, |meta| meta.len()),
            };
            let mut size = size;
            if size > MAX_FILE {
                // botkins.log → botkins.log.1 → … ; the oldest goes.
                let numbered = |index: usize| PathBuf::from(format!("{}.{index}", file.display()));
                let _ = std::fs::remove_file(numbered(KEPT_FILES));
                for index in (1..KEPT_FILES).rev() {
                    if numbered(index).exists() {
                        std::fs::rename(numbered(index), numbered(index + 1))?;
                    }
                }
                std::fs::rename(file, numbered(1))?;
                size = 0;
            }
            OpenOptions::new().create(true).append(true).mode(0o600).open(file)?.write_all(text.as_bytes())?;
            inner.size = Some(size + text.len() as u64);
            Ok(())
        })();
    }

    /// Writes what was said, one entry for each line of it. A blank line is left out.
    pub fn write(&self, kind: &str, said: &str) {
        let Some(level) = LEVELS.iter().position(|known| *known == kind) else { return };
        let mut inner = self.inner.lock();
        if level > inner.threshold {
            return;
        }
        let stamp = time::iso(time::now_ms());
        for raw in said.split('\n') {
            if js::trim(raw).is_empty() {
                continue;
            }
            inner.serial += 1;
            let entry = Entry { n: inner.serial, time: stamp.clone(), level: LEVELS[level], text: js::head(&scrub(raw), MAX_LINE).to_owned() };
            let line = format!("{stamp} {:<5} {}\n", entry.level, entry.text);
            inner.kept.push_back(entry);
            while inner.kept.len() > self.lines {
                inner.kept.pop_front();
            }
            self.to_file(&mut inner, &line);
            if let Some(out) = &self.out {
                out(&line);
            }
        }
        drop(inner);
        self.wake.send_modify(|count| *count = count.wrapping_add(1));
    }

    pub fn error(&self, said: &str) {
        self.write("error", said);
    }

    pub fn info(&self, said: &str) {
        self.write("info", said);
    }

    pub fn debug(&self, said: &str) {
        self.write("debug", said);
    }

    /// The entries after `after` (a number from an earlier read; 0 for all that are kept). `tail`
    /// keeps only the last so many.
    pub fn read(&self, after: u64, tail: Option<usize>) -> Read {
        let inner = self.inner.lock();
        let mut entries: Vec<&Entry> = inner.kept.iter().filter(|entry| entry.n > after).collect();
        // `slice(-tail || length)`: a tail of 0 is an empty list.
        if let Some(tail) = tail.filter(|tail| *tail < entries.len()) {
            entries = entries.split_off(entries.len() - tail);
        }
        Read { entries: entries.into_iter().map(Entry::view).collect(), next: inner.serial }
    }

    /// The entries after `after`: at once when there are some, else when one is written, `wait` has
    /// passed or the caller has gone.
    pub async fn wait(&self, after: u64, wait: Duration, gone: &CancellationToken) -> Read {
        let mut changed = self.wake.subscribe();
        let ready = self.read(after, None);
        if !ready.entries.is_empty() || gone.is_cancelled() {
            return ready;
        }
        tokio::select! {
            () = gone.cancelled() => {}
            () = tokio::time::sleep(wait) => {}
            _ = changed.changed() => {}
        }
        self.read(after, None)
    }

    /// How much is said from now on.
    pub fn set_level(&self, level: &str) {
        if let Some(at) = LEVELS.iter().position(|known| *known == level) {
            self.inner.lock().threshold = at;
        }
    }

    pub fn level(&self) -> &'static str {
        LEVELS[self.inner.lock().threshold]
    }
}
