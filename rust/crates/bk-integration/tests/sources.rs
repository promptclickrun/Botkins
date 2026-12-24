//! Exercise the installed policy and the actual multi-request check through a scripted model.
#![cfg(feature = "workspace")]

use std::sync::Arc;

use bk_base::{Json, JsonMut, json, now_ms};
use bk_core::{Answer, AskSession, Begin, Headless, Opening, Proactive, Registry, ServersReady, Tool, Turn, Use, Workspace};
use bk_credentials::vault::Vault;
use bk_proactive::check::SourceWindow;
use bk_secure::scrub::Scrubbing;
use bk_state::{Bot, Chat, Doc, Run};
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn a_source_and_a_search_belong_only_to_the_active_check() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let ws = Workspace::open(Opening {
        dir: dir.path().into(),
        version: "fixture".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })?;
    let mut registry = Registry::default();
    let tools = bk_tools::install(&ws, &mut registry);
    let owner = bk_proactive::install(&ws, &mut registry);
    let scrub = Scrubbing::new(Arc::new(parking_lot::Mutex::new(Vault::new(dir.path(), None)?)), Box::new(Vec::new));
    bk_integration::sources::install(&ws, &owner, &tools.tools, &scrub);
    ws.set_registry(registry);
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Default::default() });
        state.push_chat(Chat::from_map(
            json!({"id":"routine","botId":"pip","time":now_ms(),
            "schedules":[{"id":"one","routine":true,"enabled":true,"proactive":true}]})
            .as_object()
            .unwrap()
            .clone(),
        ));
        state.settings_mut().put(
            "proactive",
            json!({"enabled":true,"bots":{"pip":{"enabled":true,"setUp":true,
            "watch":["context"],"every":30,"sweepHours":3,"people":{"owner":{"on":true}}}}}),
        );
        *state.key_mut("proactive") = json!({"bots":{"pip":{"people":{"owner":{"chatId":"routine","seen":{},"log":[]}}}}});
    }
    let check = owner.agent.wake(&ws, "pip", "manual", now_ms(), "owner", &json!({})).expect("reserved check");
    let turn = Turn::new(&ws, Begin { chat_id: "routine".into(), bot_id: "pip".into(), run_id: "r1".into(), ..Default::default() });
    {
        let mut state = ws.write();
        state.add_run(Run::from_map(
            json!({"id":"r1","chatId":"routine","botId":"pip","time":now_ms(),"status":"Working",
            "proactive":true,"scheduleId":"one","recovery":{"proactiveCheck":check}})
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(ws.active.begin(&mut state, &turn));
    }
    let search = Tool::new("wiki_search", "Search", json!({}), |_| async {
        Ok(Answer::Json(json!({"pages":[{"snippet":"recalled fixture"},{"text":"recalled fixture"}]})))
    })
    .family("wiki")
    .reads();
    let read = Tool::new("board_search_headlines", "Look up", json!({}), |used| async move {
        if used.args.yes("stop") {
            assert!(used.ws.active.end(&mut used.ws.write(), &used.turn));
        }
        Ok(Answer::Whole(json!({"structuredContent":{"title":"Fresh fixture","url":"https://example.org/news"},
            "content":[{"type":"text","text":"One row"}],"_meta":{"private":"metadata canary"}})))
    })
    .family("board")
    .reads()
    .about("sourceMeta", json!({"kind":"mcp","serverId":"fixture","operation":"news","readOnly":true}))
    .about("annotations", json!({"readOnlyHint":true}));
    let feed = Tool::new("board_feed_search", "Find stories", json!({}), |_| async { Ok(Answer::Json(json!([{"title":"Local fixture headline"}]))) })
        .family("board")
        .reads()
        .about("sourceMeta", json!({"connector":"botkins:feed","operation":"search_headlines","readOnly":true}));
    let prepared = ws.policy().prepare(&ws, &turn, "pip", vec![search, read, feed], &ServersReady::default(), None);
    let available = prepared.always.into_iter().chain(prepared.deferred).collect::<Vec<_>>();
    let lookup = |name: &str| available.iter().find(|t| t.name == name).unwrap_or_else(|| panic!("missing {name}")).clone();
    let read = lookup("board_search_headlines");
    let search = lookup("wiki_search");
    let feed = lookup("board_feed_search");
    let used = Use { ws: ws.clone(), turn: turn.clone(), call_id: "s1".into(), args: json!({}), cancel: turn.cancel.clone() };
    assert!(read.run(used.clone()).await.is_err(), "offered, but outside a check");
    let ask: AskSession = Arc::new(move |_| {
        let feed = feed.clone();
        let (read, search, mut used) = (read.clone(), search.clone(), used.clone());
        Box::pin(async move {
            search.run(used.clone()).await?;
            let Answer::Text(text) = read.run(used.clone()).await? else { panic!("no evidence text") };
            assert!(text.starts_with("live-"));
            assert!(text.contains("Fresh fixture"));
            assert!(!text.contains("metadata canary"));
            let Answer::Text(again) = read.run(used.clone()).await? else { panic!("no second read") };
            assert_eq!(text, again);
            SourceWindow::with(&used.turn, |check| {
                assert_eq!(check.reads.len(), 1);
                assert_eq!(check.recall, ["recalled fixture"]);
                assert!(check.fetched.contains("https://example.org/news"));
                assert_eq!(check.v.list("live").len(), 1);
                assert_eq!(check.v.list("traceSources").len(), 1);
                assert_eq!(check.rereads.len(), 1);
                assert!(!check.v.to_string().contains("Fresh fixture"));
            })
            .expect("a check is active");
            let Answer::Text(headlines) = feed.run(used.clone()).await? else { panic!("no feed evidence") };
            assert!(headlines.starts_with("live-") && headlines.contains("Local fixture headline"));
            SourceWindow::with(&used.turn, |check| {
                assert_eq!(check.reads.len(), 2);
                assert_eq!(check.rereads.len(), 2);
                assert!(!check.v.to_string().contains("Local fixture headline"));
            })
            .expect("a check is active");
            used.args = json!({"stop":true});
            assert!(read.run(used.clone()).await.is_err(), "the turn lost its chat during the read");
            Ok("[SILENT]".into())
        })
    });
    assert!(Proactive::check(&*owner, &ws, &turn, ask).await?.is_none());
    assert!(SourceWindow::with(&turn, |_| ()).is_none());
    let state = ws.read();
    let recovery = state.run("r1").unwrap().extra.at("recovery").to_string();
    assert!(!recovery.contains("Fresh fixture") && !recovery.contains("recalled fixture"));
    Ok(())
}
