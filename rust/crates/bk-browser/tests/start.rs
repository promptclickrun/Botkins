//! A browser that closes its connection while it starts, played by a stand-in: a shell script that
//! speaks the DevTools pipe (commands on descriptor 3, answers on 4) as far as a start needs.

#![cfg(unix)]

use std::{
    future::{Future, poll_fn},
    io::Write,
    path::{Path, PathBuf},
    pin::pin,
    sync::{Arc, LazyLock, Mutex},
    task::Poll,
    time::Duration,
};

use bk_base::{Value, json};
use bk_browser::{
    cdp::SendOptions,
    engine::{EngineOptions, FixedSettings, NativeBrowserEngine},
};
use tokio_util::sync::CancellationToken;

const TOLD: &str = "The browser closed while it was starting, also on the second try. Try again in a moment.";

/// How the stand-in behaves. It closes on `closes_on` (or before it reads anything, when that is
/// empty) in each of its first `closing` starts: it ends, or when it `stays` it only lets go of the
/// pipe and goes on running. It answers `refuses` with an error and `ignores` not at all.
#[derive(Default)]
struct StandIn {
    closing: u32,
    closes_on: &'static str,
    stays: bool,
    refuses: &'static str,
    ignores: &'static str,
}

struct Browser {
    dir: tempfile::TempDir,
    executable: PathBuf,
}

impl Browser {
    fn new(stand_in: StandIn) -> Self {
        let dir = tempfile::tempdir().expect("a folder");
        let StandIn { closing, closes_on, stays, refuses, ignores } = stand_in;
        let ending = if stays { "exec 3<&- 4>&-; exec sleep 60" } else { "exit 7" };
        let script = format!(
            r#"#!/bin/bash
here='{here}'
echo "$$" >> "$here/pids"
for arg in "$@"; do case $arg in --user-data-dir=*) echo "${{arg#*=}}" >> "$here/profiles";; esac; done
start=0; while read -r _; do start=$((start + 1)); done < "$here/pids"
end() {{ echo "stand-in gave up at https://example.test/private?token=abc" >&2; {ending}; }}
closing=0; [ "$start" -le {closing} ] && closing=1
[ $closing = 1 ] && [ -z '{closes_on}' ] && end
id_re='"id":([0-9]+)'
method_re='"method":"([A-Za-z.]+)"'
while IFS= read -r -d '' line <&3; do
  [[ $line =~ $id_re ]] && id=${{BASH_REMATCH[1]}}
  [[ $line =~ $method_re ]] && method=${{BASH_REMATCH[1]}}
  echo "$start $method" >> "$here/commands"
  [ $closing = 1 ] && [ "$method" = '{closes_on}' ] && end
  result='"result":{{}}'
  case $method in
    Target.getTargets) result='"result":{{"targetInfos":[{{"type":"page","targetId":"T1"}}]}}' ;;
    Target.createTarget) result='"result":{{"targetId":"T2"}}' ;;
    Target.attachToTarget) result='"result":{{"sessionId":"S1"}}' ;;
    Browser.close) exit 0 ;;
  esac
  [ "$method" = '{refuses}' ] && result='"error":{{"code":-32000,"message":"Not allowed here"}}'
  [ "$method" = '{ignores}' ] && continue
  printf '{{"id":%s,%s}}\0' "$id" "$result" >&4
done
"#,
            here = dir.path().display(),
        );
        let executable = dir.path().join("chrome");
        // Written by a process of its own. While this one had it open for writing, a program that another test starts
        // would have it open too for a moment, and Linux starts no file that is ("Text file busy").
        let mut writer = std::process::Command::new("/bin/sh")
            .args(["-c", "cat > \"$0\" && chmod 755 \"$0\""])
            .arg(&executable)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .expect("a shell");
        writer.stdin.take().expect("its input").write_all(script.as_bytes()).expect("the script");
        assert!(writer.wait().expect("the shell ends").success());
        Self { dir, executable }
    }

    fn engine(&self) -> Arc<NativeBrowserEngine> {
        NativeBrowserEngine::new(EngineOptions {
            executable: Some(self.executable.clone()),
            settings: Arc::new(FixedSettings { display_mode: Some(json!("headless")), persist: false, ..FixedSettings::default() }),
            allow_private: true,
            ..EngineOptions::default()
        })
    }

    fn lines(&self, name: &str) -> Vec<String> {
        std::fs::read_to_string(self.dir.path().join(name)).unwrap_or_default().lines().map(str::to_owned).collect()
    }

    /// How often it was started.
    fn starts(&self) -> usize {
        self.lines("pids").len()
    }

    /// How often a command reached it, in all its starts.
    fn heard(&self, method: &str) -> usize {
        self.lines("commands").iter().filter(|line| line.split(' ').nth(1) == Some(method)).count()
    }

    /// The first `count` browsers are gone, and so are their private profiles.
    fn put_away(&self, count: usize) {
        for pid in &self.lines("pids")[..count] {
            assert!(!bk_browser::chromium::is_pid_alive(pid.parse().expect("a number")), "browser {pid} is still there");
        }
        for profile in &self.lines("profiles")[..count] {
            assert!(!Path::new(profile).exists(), "{profile} is still there");
        }
    }
}

/// What the engine writes to the log, in all tests of this file. One subscriber for all of them: one of a
/// single thread can miss a line that another test's thread reached first.
#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().expect("the log").extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Log {
    fn listen() -> &'static Self {
        static LOG: LazyLock<Log> = LazyLock::new(|| {
            let log = Log::default();
            let written = log.clone();
            tracing_subscriber::fmt().with_writer(move || written.clone()).init();
            log
        });
        &LOG
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().expect("the log")).into_owned()
    }
}

async fn start(engine: &NativeBrowserEngine) -> Result<(), String> {
    engine.resolve_tab(&Value::Null, None).await.map(|_| ()).map_err(|error| error.message().to_owned())
}

#[tokio::test]
async fn a_browser_that_closes_while_starting_is_started_once_more() {
    let log = Log::listen();
    // Once before it hears anything, and once in the middle, when its page is being opened.
    for closes_on in ["", "Target.setDiscoverTargets", "Page.enable"] {
        let browser = Browser::new(StandIn { closing: 1, closes_on, ..StandIn::default() });
        let engine = browser.engine();
        start(&engine).await.expect("the second one works");
        assert_eq!(browser.starts(), 2, "{closes_on}");
        assert_eq!(engine.tabs().len(), 1);
        assert_eq!(engine.browser_pid().map(|pid| pid.to_string()), browser.lines("pids").pop());
        browser.put_away(1);
        engine.close().await;
        browser.put_away(2);
    }
    let log = log.text();
    assert!(log.contains("How it ended: exit status: 7. Its last lines: stand-in gave up at <hidden>"), "{log}");
    assert!(log.contains("Starting Chromium once more."), "{log}");
    assert!(!log.contains("example.test"), "{log}");
}

#[tokio::test]
async fn a_browser_that_always_closes_is_tried_twice_and_the_person_is_told() {
    let browser = Browser::new(StandIn { closing: u32::MAX, ..StandIn::default() });
    let engine = browser.engine();
    assert_eq!(start(&engine).await.expect_err("it never works"), TOLD);
    assert_eq!(browser.starts(), 2);
    assert_eq!(engine.browser_pid(), None);
    assert!(engine.tabs().is_empty());
    browser.put_away(2);
    // The next call starts over, with its own two tries.
    assert_eq!(start(&engine).await.expect_err("still"), TOLD);
    assert_eq!(browser.starts(), 4);
}

#[tokio::test]
async fn a_start_that_fails_with_the_connection_open_is_not_tried_again() {
    let browser = Browser::new(StandIn { refuses: "Target.setDiscoverTargets", ..StandIn::default() });
    let engine = browser.engine();
    assert_eq!(start(&engine).await.expect_err("refused"), "Not allowed here");
    assert_eq!(browser.starts(), 1);
    browser.put_away(1);
}

#[tokio::test]
async fn what_was_asked_of_a_page_is_never_sent_twice() {
    let browser = Browser::new(StandIn { closing: 1, closes_on: "Page.navigate", ..StandIn::default() });
    let engine = browser.engine();
    let asked = json!({"url": "http://127.0.0.1:9/once"});
    engine.call("browser_open", &asked, None, None).await.expect_err("the browser closed on it");
    assert_eq!(browser.heard("Page.navigate"), 1);
    assert_eq!(browser.starts(), 1);
}

#[tokio::test]
async fn a_stop_while_the_browser_is_put_away_starts_no_other() {
    // While the first one is put away, and while the second one is.
    for closing in [1, 2] {
        let browser = Browser::new(StandIn { closing, closes_on: "Target.setDiscoverTargets", stays: true, ..StandIn::default() });
        let engine = browser.engine();
        let stop = CancellationToken::new();
        let told = {
            let mut starting = pin!(engine.ensure_started(Some(&stop)));
            poll_fn(|context| {
                let polled = starting.as_mut().poll(context);
                // This runtime has one thread, so nothing else ran since that poll: a connection that is closed now was
                // closed for the start too. It is past its first look at Stop and waits for the browser to end.
                if polled.is_pending() && engine.browser_pid().is_some() && engine.cdp().is_err() && browser.starts() == closing as usize {
                    stop.cancel();
                }
                polled
            })
            .await
        };
        assert!(stop.is_cancelled());
        assert_eq!(browser.starts(), closing as usize);
        assert_eq!(told.expect_err("stopped").message(), "Built-in browser launch was stopped.");
        assert_eq!(engine.browser_pid(), None);
        assert!(engine.tabs().is_empty());
        browser.put_away(closing as usize);
    }
}

#[tokio::test]
async fn a_start_dropped_on_the_way_still_forgets_a_browser_that_goes_away() {
    let browser = Browser::new(StandIn { ignores: "Target.setDiscoverTargets", ..StandIn::default() });
    let engine = browser.engine();
    {
        let mut starting = pin!(engine.ensure_started(None));
        poll_fn(|context| {
            assert!(starting.as_mut().poll(context).is_pending());
            Poll::Ready(())
        })
        .await;
    }
    let cdp = engine.cdp().expect("the browser is left running");
    cdp.send("Browser.close", json!({}), SendOptions::default()).await.expect_err("it goes without an answer");
    cdp.closed().await;
    assert_eq!(engine.browser_pid(), None);
    // The profile is removed on a thread of its own.
    let profile = browser.lines("profiles").pop().expect("its profile");
    tokio::time::timeout(Duration::from_secs(10), async {
        while Path::new(&profile).exists() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the private profile is removed");
}
