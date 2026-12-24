//! Including migrations, subscriptions, and the first push. Testing Windows in isolation
//! cannot catch a feature that reads the full transcript before the page attaches.
use async_trait::async_trait;
use bk_base::{Json, Value, json};
use bk_core::Headless;
use bk_host::assemble::{Setting, assemble};
use bk_proto::shell::{Facts, Patch, Seen};
use bk_state::{Bot, Store};
use bk_upkeep::passes::{DueCtx, Pass};
use bk_window::Sink;
use std::{process::Command, sync::Arc, time::Duration};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

struct Page(mpsc::Sender<Patch>);

#[async_trait]
impl Sink for Page {
    async fn state(&self, patch: Patch) -> bk_base::Result<()> {
        let _ = self.0.send(patch).await;
        Ok(())
    }
    async fn hot(&self, _: Value) {}
    async fn facts(&self, _: Facts) {}
}

/// Set BOTKINS_LARGE_WINDOW=1 for 60 chats, 300,000 messages and 20,000 runs.
#[test]
fn unopened_transcripts_stay_cold() {
    const NAME: &str = "unopened_transcripts_stay_cold";
    let Some(home) = std::env::var_os("BOTKINS_COLD_TEST_HOME") else {
        // No account, installed CLI, key store or real home is visible to a feature.
        let dir = tempfile::tempdir().unwrap();
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", NAME, "--nocapture"])
            .env_clear()
            .env("BOTKINS_COLD_TEST_HOME", dir.path())
            .env("HOME", dir.path())
            .env("TMPDIR", dir.path())
            .env("USERPROFILE", dir.path())
            .env("PATH", dir.path())
            .env("BOTKINS_SIGNED_OUT", "1")
            .env("BOTKINS_KEY_SOURCE", "file")
            .env("BOTKINS_PROVIDERS", "botkins")
            .env("HTTPS_PROXY", "http://127.0.0.1:9")
            .env("HTTP_PROXY", "http://127.0.0.1:9")
            .envs(std::env::vars_os().filter(|(k, _)| k == "SystemRoot" || k == "BOTKINS_LARGE_WINDOW"))
            .status()
            .unwrap();
        assert!(status.success());
        return;
    };
    let folder = tempfile::tempdir_in(home).unwrap();
    tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap().block_on(check(folder.path()));
}

async fn check(dir: &std::path::Path) {
    let large = std::env::var_os("BOTKINS_LARGE_WINDOW").is_some();
    let sql = include_str!("../../../tests/integration_astra/window-seed.sql");
    let small = sql.replace("n<59)", "n<1)").replace("n<4999)", "n<599)").replace("n<19999)", "n<19)").replace("n%60", "n%2");
    {
        let store = Store::open(dir, Default::default()).unwrap();
        store.write().bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Default::default() });
        store.settle().await;
        store.with(|db| db.execute_batch(if large { sql } else { &small })).unwrap();
        // Restored rows can precede older timestamps. A previous People pass must not
        // hide a new mention just because the chat ends with a much older reply.
        store
            .with(|db| {
                db.execute(
            "UPDATE messages SET created_at = 1700000009000, data = json_set(data, '$.time', 1700000009000, '$.text', 'My wife Alice Smith loves hiking.')
             WHERE chat_id = 'large-1' AND seq = 2", [],
        )
            })
            .unwrap();
        store.stop().await.unwrap();
    }
    for restart in [false, true] {
        show(dir, large, restart).await;
    }
}

async fn show(dir: &std::path::Path, large: bool, restart: bool) {
    let host = assemble(
        dir,
        Setting {
            host: Arc::new(Headless::default()),
            version: "0.0.0".into(),
            trial: true,
            keys: None,
            app: Default::default(),
            link: Default::default(),
            closing: CancellationToken::new(),
        },
    )
    .unwrap();
    let cold = |stage| {
        let state = host.ws.read();
        let mut unopened = 0;
        let mut loaded = 0;
        for chat in state.chats().iter().filter(|chat| chat.id.starts_with("large-") && chat.id != "large-0") {
            unopened += 1;
            loaded += chat.messages.loaded().filter(|(index, _)| *index + 6 < chat.messages.len()).count();
        }
        println!("{stage}: {loaded} earlier rows in {unopened} unopened chats");
        assert_eq!(unopened, if large { 59 } else { 1 });
        assert_eq!(loaded, 0, "{stage}");
    };
    cold("assembly");
    host.start().await;
    cold("start");
    // The first daily due check can race the first screen. Drive the same
    // calculation explicitly so that a fast window cannot mask a full scan.
    assert!(bk_upkeep::feed::feed_taste_summary(&host.upkeep.upkeep, "pip", 1_700_000_010_000).unwrap().is_empty());
    cold("daily check");
    #[cfg(debug_assertions)]
    {
        let reads = host.ws.store().message_page_reads();
        println!("restart={restart} historical pages read during startup: {reads}");
        if restart {
            assert_eq!(reads, 0);
        }
    }
    // The first request and answer are named even though they were outside the live tail.
    let first_id = if large { "done-19981" } else { "done-19" };
    let names = host.ws.store().query("SELECT run_id FROM messages WHERE chat_id = 'large-1' AND seq < 2 ORDER BY seq", &[]).unwrap();
    assert_eq!(names, vec![vec![json!(first_id)], vec![json!(first_id)]]);
    let window = host.windows.windows.clone();
    window.seen(Seen { open: true, visible: true, focused: true, ..Seen::default() });
    let (tx, mut rx) = mpsc::channel(2);
    let shown = window.clone();
    let pump = tokio::spawn(async move { shown.run(Arc::new(Page(tx))).await });
    let first = tokio::time::timeout(Duration::from_secs(60), rx.recv()).await.unwrap().unwrap();
    assert_eq!(first.base, 0);
    assert!(!first.set.contains_key("turnNamesPass"));
    assert!(first.lists["chats"].list("items").iter().all(|row| row.list("messages").len() <= 1));
    cold("first screen");
    #[cfg(debug_assertions)]
    if restart {
        assert_eq!(host.ws.store().message_page_reads(), 0);
    }
    {
        let state = host.ws.read();
        let chat = state.chat("large-1").unwrap();
        assert_eq!(host.ws.store().prompt_index(chat, first_id), Some(0));
        let oldest = chat.messages.read_window(0, 2);
        assert_eq!(oldest.len(), 2);
        assert!(oldest.iter().all(|message| message.run_id.as_deref() == Some(first_id)));
        assert!(oldest[0].words().starts_with("Garden row 0000."));
    }
    cold("tool output lookup");
    let signal = CancellationToken::new();
    window.call("main", "viewing", vec![json!("large-0")], &signal).await.unwrap();
    tokio::time::timeout(Duration::from_secs(60), async {
        while let Some(next) = rx.recv().await {
            if next.lists.get("chats").is_some_and(|list| list.list("items").iter().any(|c| c.text("id") == Some("large-0") && c.at("loaded").yes("open"))) {
                return;
            }
        }
        panic!("the window stopped");
    })
    .await
    .unwrap();
    let page = window.call("main", "artifactMessagePage", vec![json!("large-0"), json!(0), json!({"before":120})], &signal).await.unwrap().into_json();
    assert_eq!(page["from"], 0);
    cold("first page");
    if restart {
        // Separate a scheduled pass from launch. Its first check may need
        // historical evidence, but must release every page when done.
        let due = DueCtx {
            upkeep: &host.upkeep.upkeep,
            bot_id: None,
            chat_id: None,
            now: 1_700_000_010_000,
            time_zone: "UTC",
            trigger: "hourly",
            last_run_at: 1_700_000_009_000,
        };
        #[cfg(debug_assertions)]
        let before = host.ws.store().message_page_reads();
        assert!(!bk_upkeep::people::People.due(&due).await.unwrap());
        #[cfg(debug_assertions)]
        assert_eq!(host.ws.store().message_page_reads(), before, "no new rows since the previous pass");
        let earlier = DueCtx { last_run_at: due.last_run_at - 1, ..due };
        assert!(bk_upkeep::people::People.due(&earlier).await.unwrap(), "an out-of-order mention");
        cold("hourly people check");
        if large {
            // A retained read (unlike read_window above) must survive while
            // visible and be released by the assembled host after hiding.
            assert_eq!(window.visible_chat().as_deref(), Some("large-0"));
            let resident = || host.ws.read().chat("large-0").unwrap().messages.in_memory();
            assert!(host.ws.read().chat("large-0").unwrap().messages.first().is_some());
            tokio::time::sleep(Duration::from_secs(11)).await;
            assert!(resident() > 6);
            #[cfg(debug_assertions)]
            {
                // A look that was under way when the page came can have one more behind it. After
                // that, open and idle, nothing looks through the histories.
                tokio::time::sleep(Duration::from_secs(12)).await;
                let rests = host.ws.store().history_rests();
                assert!(rests > 0);
                tokio::time::sleep(Duration::from_secs(60)).await;
                assert_eq!(host.ws.store().history_rests(), rests);
                assert!(resident() > 6);
            }
            window.seen(Seen { open: true, visible: false, focused: false, ..Seen::default() });
            assert!(window.visible_chat().is_none());
            tokio::time::timeout(Duration::from_secs(35), async {
                while resident() > 6 {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            })
            .await
            .expect("the hidden chat returned to its tail");
            assert_eq!(resident(), 6);
            assert!(host.ws.read().chat("large-0").unwrap().messages.read_window(0, 1)[0].words().starts_with("Garden row 0000."));
            assert_eq!(resident(), 6);
            cold("hidden window");
        }
    }
    pump.abort();
    let _ = pump.await;
    host.stop().await.unwrap();
}
