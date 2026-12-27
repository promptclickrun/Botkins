//! The browser's process and the DevTools pipe to it, as each system gives them. Follows the
//! spawn of `desktop/desktop/browser/native-engine.mjs`, where Node passes the pipe to the
//! browser as descriptors 3 and 4 on every system.

#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix::Tree;
#[cfg(unix)]
pub(crate) use unix::spawn;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows::Tree;
#[cfg(windows)]
pub(crate) use windows::spawn;

use std::{
    path::Path,
    sync::{Arc, LazyLock},
    time::Duration,
};

use parking_lot::Mutex;
use regex::Regex;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    sync::watch,
};

/// Most bytes kept of what the browser writes to its error output.
const SAID_BYTES: usize = 4096;
/// Most of its lines that go into the log, and most characters of each.
const SAID_LINES: usize = 8;
const SAID_LINE: usize = 300;

/// An address or an email: neither belongs in the log.
static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b(?:[a-z][a-z0-9+.-]*://|data:|blob:)[^\s"'<>]+|[^\s"'<>()=:]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+"#).expect("a valid pattern")
});

/// The browser and its helpers (renderers, network service), which end together.
pub(crate) struct ChildHandle {
    pub(crate) pid: u32,
    /// How the browser ended (its exit code or signal), once it has.
    pub(crate) exited: watch::Receiver<Option<String>>,
    pub(crate) said: Said,
    tree: Tree,
}

impl ChildHandle {
    fn new(mut child: tokio::process::Child, tree: Tree) -> Self {
        let pid = child.id().unwrap_or(0);
        let said = Said::hear(child.stderr.take());
        let (exited_tx, exited) = watch::channel(None);
        tokio::spawn(async move {
            let how = child.wait().await.map_or_else(|error| format!("not known: {error}"), |status| status.to_string());
            let _ = exited_tx.send(Some(how));
        });
        Self { pid, exited, said, tree }
    }

    /// Asks them to end, or ends them when `hard`. Windows has only the second.
    pub(crate) fn signal(&self, hard: bool) {
        self.tree.signal(hard);
    }
}

impl Drop for ChildHandle {
    fn drop(&mut self) {
        // The host is going: no browser process may outlive it.
        if self.exited.borrow().is_none() {
            self.signal(true);
        }
    }
}

/// The end of what the browser wrote to its error output, kept while it starts, for the log. The output is
/// read for as long as it is open, so that a full pipe never holds the browser up.
#[derive(Clone)]
pub(crate) struct Said {
    /// Nothing once it is no longer wanted.
    kept: Arc<Mutex<Option<Vec<u8>>>>,
    over: watch::Receiver<bool>,
}

impl Said {
    fn hear(from: Option<impl AsyncRead + Unpin + Send + 'static>) -> Self {
        let kept = Arc::new(Mutex::new(Some(Vec::new())));
        let (done, over) = watch::channel(false);
        let keeping = kept.clone();
        tokio::spawn(async move {
            if let Some(mut from) = from {
                let mut chunk = [0u8; 1024];
                while let Ok(count @ 1..) = from.read(&mut chunk).await {
                    if let Some(kept) = keeping.lock().as_mut() {
                        kept.extend_from_slice(&chunk[..count]);
                        let older = kept.len().saturating_sub(SAID_BYTES);
                        kept.drain(..older);
                    }
                }
            }
            let _ = done.send(true);
        });
        Self { kept, over }
    }

    /// The browser started: nothing it writes from here on is kept.
    pub(crate) fn forget(&self) {
        *self.kept.lock() = None;
    }

    /// Its last lines, fit for the log, with each folder of `hidden` under its other name. Waits up to `wait`
    /// for the browser and its helpers to let go of the output.
    pub(crate) async fn last_lines(&self, wait: Duration, hidden: &[(&Path, &str)]) -> String {
        let mut over = self.over.clone();
        let _ = tokio::time::timeout(wait, over.wait_for(|over| *over)).await;
        let written = self.kept.lock().take().unwrap_or_default();
        fit_for_log(&written, hidden)
    }
}

fn fit_for_log(written: &[u8], hidden: &[(&Path, &str)]) -> String {
    let mut text = String::from_utf8_lossy(written).into_owned();
    // When the output filled what is kept, its first line may have lost its start, and with it what shows that
    // it holds an address or a folder of the person's. It is left out, also when nothing follows it.
    if written.len() >= SAID_BYTES {
        text = text.split_once('\n').map_or_else(String::new, |(_, rest)| rest.to_owned());
    }
    for (folder, name) in hidden {
        // A very short one, such as `/`, would hide every path.
        if let Some(folder) = folder.to_str().filter(|folder| folder.len() > 3) {
            text = text.replace(folder, name);
        }
    }
    let text = PRIVATE.replace_all(&text, "<hidden>");
    let lines: Vec<String> =
        text.lines().map(|line| line.chars().filter(|c| !c.is_control()).take(SAID_LINE).collect::<String>()).filter(|line| !line.trim().is_empty()).collect();
    if lines.is_empty() { "nothing".to_owned() } else { lines[lines.len().saturating_sub(SAID_LINES)..].join(" | ") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_goes_into_the_log_has_no_address_email_or_folder_of_the_person() {
        let written = b"cannot open /home/ada/bots/browser-profile/default/Lock\n\
            failed https://user:pw@example.test/a?token=abc for ada@example.test\n\
            \x1b[31m/home/ada/.config is read-only\n\n";
        let hidden = [(Path::new("/home/ada/bots/browser-profile/default"), "<profile>"), (Path::new("/home/ada"), "~")];
        assert_eq!(fit_for_log(written, &hidden), "cannot open <profile>/Lock | failed <hidden> for <hidden> | [31m~/.config is read-only");
        assert_eq!(fit_for_log(b"", &[(Path::new("/"), "~")]), "nothing");
    }

    #[tokio::test]
    async fn an_address_or_path_that_lost_its_start_never_reaches_the_log() {
        for start in ["failed https://example.test/", "cannot open /home/ada/"] {
            // More than is kept comes before the marker, so what would show what this is falls out.
            let long = format!("{start}{}MARKER{}", "x/".repeat(SAID_BYTES), "y".repeat(SAID_BYTES - 100));
            for (after, expected) in [("", "nothing"), ("\n", "nothing"), ("\nthe next line\nand the last\n", "the next line | and the last")] {
                let said = Said::hear(Some(std::io::Cursor::new(format!("{long}{after}").into_bytes())));
                let lines = said.last_lines(Duration::from_secs(5), &[(Path::new("/home/ada"), "~")]).await;
                assert_eq!(lines, expected, "{start:?} {after:?}");
            }
        }
    }

    #[test]
    fn only_the_last_whole_lines_go_into_the_log() {
        let many: String = (0..20).map(|n| format!("line {n}\n")).collect();
        assert_eq!(fit_for_log(many.as_bytes(), &[]), (12..20).map(|n| format!("line {n}")).collect::<Vec<_>>().join(" | "));
        let cut = format!("{}\nlast\n", "x".repeat(SAID_BYTES));
        assert_eq!(fit_for_log(&cut.as_bytes()[cut.len() - SAID_BYTES..], &[]), "last");
    }
}
