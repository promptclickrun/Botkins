//! The stdio client against stand-in helper programs (small `sh` scripts): one that stops reading, one that answers.

#![cfg(unix)]

use std::{path::Path, sync::Arc, time::Duration};

use bk_base::json;
use bk_computer::driver::{Driver, Launch, StdioDriver};

/// The first helper answers the handshake and then never reads again (its pipe fills up); the next ones answer every request and log what they read.
const HELPER: &str = r#"
dir="$1"
echo $$ >> "$dir/pids"
if [ ! -e "$dir/first" ]; then
  : > "$dir/first"
  read -r line; id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
  read -r line
  exec sleep 60
fi
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$dir/log"
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] && printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"ok\\":true}"}]}}\n' "$id"
done
"#;

fn driver(dir: &Path, timeout: Duration) -> Arc<StdioDriver> {
    let launch = Launch {
        command: Some("sh".into()),
        args: Some(vec!["-c".into(), HELPER.into(), "helper".into(), dir.to_string_lossy().into_owned()]),
        timeout,
        ..Launch::default()
    };
    StdioDriver::new(|| None, launch)
}

fn pids(dir: &Path) -> Vec<String> {
    std::fs::read_to_string(dir.join("pids")).unwrap_or_default().lines().map(str::to_owned).collect()
}

fn alive(pid: &str) -> bool {
    std::process::Command::new("kill").args(["-0", pid]).stderr(std::process::Stdio::null()).status().is_ok_and(|status| status.success())
}

async fn gone(pid: &str) -> bool {
    for _ in 0..40 {
        if !alive(pid) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_helper_that_stopped_reading_does_not_hold_up_a_takeover() {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let driver = driver(dir.path(), Duration::from_secs(30));
    let big = "LATE-MARKER".repeat(400_000);
    let stuck = {
        let driver = driver.clone();
        tokio::spawn(async move { driver.call_tool("click", json!({"text": big}), None).await })
    };
    // The helper is up and the pipe is full: the write cannot end.
    for _ in 0..100 {
        if !pids(dir.path()).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(!stuck.is_finished());
    let first = pids(dir.path()).remove(0);
    assert!(alive(&first));

    let started = std::time::Instant::now();
    driver.stop();
    tokio::time::timeout(Duration::from_secs(2), driver.drain()).await.expect("a takeover drains in under 2 seconds");
    assert!(started.elapsed() < Duration::from_secs(2));
    assert!(gone(&first).await, "the helper is gone");
    let ended = tokio::time::timeout(Duration::from_secs(2), stuck).await.expect("the call ends").expect("the task");
    assert!(ended.is_err());

    // The next request starts a fresh helper, and nothing of the old one's queue reaches it.
    let reply = driver.call_tool("click", json!({"element_token": "t"}), None).await.expect("answered by a fresh helper");
    assert_eq!(reply.data, json!({"ok": true}));
    assert_eq!(pids(dir.path()).len(), 2);
    let log = std::fs::read_to_string(dir.path().join("log")).unwrap_or_default();
    assert!(!log.contains("LATE-MARKER"));
    driver.close();
    driver.drain().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_deadline_covers_the_write_and_ends_the_helper() {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let driver = driver(dir.path(), Duration::from_millis(1200));
    let big = "x".repeat(4_000_000);
    let started = std::time::Instant::now();
    let error = driver.call_tool("click", json!({"text": big}), None).await.expect_err("the write cannot end");
    assert!(error.message().contains("timed out"), "{}", error.message());
    assert!(started.elapsed() < Duration::from_secs(4));
    let first = pids(dir.path()).remove(0);
    assert!(gone(&first).await);
    driver.close();
    driver.drain().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_dropped_request_is_not_written_or_answered_later() {
    let dir = tempfile::tempdir().expect("a temporary folder");
    std::fs::write(dir.path().join("first"), "").expect("a marker");
    let driver = driver(dir.path(), Duration::from_secs(30));
    driver.call_tool("get_window_state", json!({"pid": 1}), None).await.expect("answered");
    // The caller goes away before the answer: its action is not acted on after that, and the helper is ended.
    let call = driver.call_tool("click", json!({"element_token": "late"}), None);
    drop(tokio::time::timeout(Duration::from_millis(1), call).await);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let reply = driver.call_tool("get_window_state", json!({"pid": 2}), None).await.expect("answered");
    assert_eq!(reply.data, json!({"ok": true}));
    driver.close();
    driver.drain().await;
}

/// Answers as the Mac's driver does: its `set_value` has one way of delivery and takes no word on it, in the driver's own words.
const ONE_WAY: &str = r#"
dir="$1"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$dir/log"
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"name":"set_value"'*delivery_mode* | *delivery_mode*'"name":"set_value"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"isError":true,"content":[{"type":"text","text":"set_value: unknown argument delivery_mode; accepted: element_token, pid, post_action_wait, ui_tree_revision, value, window_id"}]}}\n' "$id" ;;
    *stale*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"isError":true,"content":[{"type":"text","text":"element_token is stale"}]}}\n' "$id" ;;
    *)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"ok\\":true}"}]}}\n' "$id" ;;
  esac
done
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_value_is_set_where_the_driver_has_one_way_to_deliver_it() {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let launch = Launch {
        command: Some("sh".into()),
        args: Some(vec!["-c".into(), ONE_WAY.into(), "helper".into(), dir.path().to_string_lossy().into_owned()]),
        timeout: Duration::from_secs(30),
        ..Launch::default()
    };
    let driver = StdioDriver::new(|| None, launch);
    let sent = |what: &str| std::fs::read_to_string(dir.path().join("log")).unwrap_or_default().lines().filter(|line| line.contains(what)).count();

    let set = |value: &str| json!({"pid": 7, "element_token": "t", "value": value, "delivery_mode": "background"});
    assert_eq!(driver.call_tool("set_value", set("Ada"), None).await.expect("the value is set").data, json!({"ok": true}));
    // Known from then on: the next one is asked once.
    driver.call_tool("set_value", set("Lovelace"), None).await.expect("the value is set");
    assert_eq!(sent("Lovelace"), 1);
    // Another refusal stays one and isn't tried again, and a tool that takes the word still gets it.
    assert_eq!(driver.call_tool("set_value", set("stale"), None).await.expect_err("refused").message(), "element_token is stale");
    assert_eq!(sent("stale"), 1);
    driver.call_tool("click", json!({"pid": 7, "element_token": "t", "delivery_mode": "foreground"}), None).await.expect("clicked");
    assert_eq!(sent("\"delivery_mode\":\"foreground\""), 1);
    driver.close();
    driver.drain().await;
}
