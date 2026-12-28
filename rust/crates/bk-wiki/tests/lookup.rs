//! What the workspace looks up, in a workspace of its own: searching chats, the names chats get, the
//! records a message can name, Botkins' own help, the files people paste and the calls and tools that
//! are put in the host. Ported from `desktop/test` (session-search, summaries, how-to-botkins, mentions,
//! upload-references, wiki).

use std::{sync::Arc, time::Duration};

use bk_base::{Json, Value, json, time::parse};
use bk_core::{Answer, Args, Begin, Call, Caller, Engine, Headless, Opening, Registry, Tool, Turn, Use, Workspace};
use bk_state::{Bot, Chat, Docs, Message, Run};
use bk_wiki::{
    howto::HowTo,
    mentions::{Alone, Mentions},
    search::{self, Scope},
    titles::Summaries,
    uploads::upload_references,
    wiki::Wiki,
};
use tokio::{io::AsyncWriteExt, net::TcpListener};
use tokio_util::sync::CancellationToken;

fn workspace() -> (tempfile::TempDir, Arc<Workspace>) {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().to_path_buf(),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    {
        let mut state = ws.write();
        for (id, name) in [("pip", "Pip"), ("scout", "Scout"), ("patch", "Patch")] {
            state.bots_mut().push(Bot { id: id.into(), name: name.into(), ..Bot::default() });
        }
    }
    (dir, ws)
}

fn say(ws: &Workspace, bot: &str, id: &str, title: Option<&str>, lines: &[(&str, &str, i64)]) {
    let mut state = ws.write();
    let mut chat = Chat { id: id.into(), bot_id: bot.into(), title: title.map(str::to_owned), time: 1, ..Chat::default() };
    for (role, text, time) in lines {
        chat.messages.push(Message { role: (*role).into(), text: Some((*text).into()), time: Some(*time), ..Message::default() });
    }
    state.push_chat(chat);
}

fn scope(ws: &Workspace, bot: &str) -> Scope {
    Scope { bot: ws.read().bot(bot).cloned(), people: vec!["owner".into()], channel: None }
}

/// What a thread that may wait does, from one that answers.
fn apart<T: Send>(work: impl FnOnce() -> T + Send) -> T {
    std::thread::scope(|threads| threads.spawn(work).join()).expect("no panic")
}

fn search(ws: &Workspace, query: &Value, scope: &Scope, options: &Value, skip: Option<&str>, now: i64) -> bk_base::Result<Value> {
    apart(|| search::search(ws, query, scope, options, skip, now))
}

fn read(ws: &Workspace, chat: &Value, scope: &Scope, options: &Value) -> bk_base::Result<Value> {
    apart(|| search::read(ws, chat, scope, options))
}

fn hits(found: &Value) -> Vec<(String, i64)> {
    found.list("results").iter().map(|hit| (hit.text("chatId").unwrap_or_default().to_owned(), hit.at("index").as_i64().unwrap_or(-1))).collect()
}

fn day(text: &str) -> i64 {
    parse(&format!("{text}T00:00:00Z")).expect("a day")
}

#[tokio::test]
async fn a_bot_finds_its_own_past_chats_and_not_another_bots() {
    let (_dir, ws) = workspace();
    say(
        &ws,
        "pip",
        "old",
        Some("Botkins Browser Control Extension"),
        &[("user", "Build a Chromium browser extension for Botkins", 1000), ("assistant", "Merged PR #250 with the extension.", 2000)],
    );
    say(&ws, "scout", "other", Some("Scout's research"), &[("user", "browser extension research for scout only", 3000)]);
    say(&ws, "pip", "now", None, &[("user", "wait for the browser extension", 4000)]);
    ws.store().flush().await.expect("saved");
    let pip = scope(&ws, "pip");

    let found = search(&ws, &json!("browser extension"), &pip, &json!({}), Some("now"), 10_000).expect("a search");
    let chats: Vec<String> = hits(&found).into_iter().map(|hit| hit.0).collect();
    assert!(chats.iter().all(|id| id == "old"), "{chats:?}");
    assert_eq!(found.list("results")[0].text("title"), Some("Botkins Browser Control Extension"));
    assert!(found.list("results").iter().all(|hit| hit.at("index").is_number() && hit.truthy("snippet")));

    let with_this = search(&ws, &json!("browser extension"), &pip, &json!({"includeThisChat": true}), Some("now"), 10_000).expect("a search");
    assert!(hits(&with_this).iter().any(|hit| hit.0 == "now"));

    // A chat's title counts as a match: "#250" is only in a message, "control" only in the title.
    assert_eq!(search(&ws, &json!("control #250"), &pip, &json!({}), Some("now"), 10_000).expect("a search").list("results").len(), 1);
    assert_eq!(
        search(&ws, &json!("\"extension research\""), &pip, &json!({}), Some("now"), 10_000).expect("a search").list("results").len(),
        0,
        "Scout's chat is not Pip's"
    );

    let around = read(&ws, &json!("old"), &pip, &json!({"around": found.list("results")[0].at("index")})).expect("a read");
    assert_eq!(around.list("messages").len(), 2);
    assert!(around.list("messages")[1].text("text").is_some_and(|text| text.contains("PR #250")));
    let refused = read(&ws, &json!("other"), &pip, &json!({})).expect_err("another bot's chat");
    assert!(refused.message().contains("no chat"), "{}", refused.message());
}

#[tokio::test]
async fn filters_cover_the_role_dates_and_a_limit() {
    let (_dir, ws) = workspace();
    say(&ws, "pip", "old", Some("Relay"), &[("user", "relay cost at scale", day("2026-10-01")), ("assistant", "relay cost stays low", day("2026-11-20"))]);
    say(&ws, "pip", "now", None, &[]);
    ws.store().flush().await.expect("saved");
    let pip = scope(&ws, "pip");
    let run = |options: Value| search(&ws, &json!("relay cost"), &pip, &options, Some("now"), day("2026-12-01")).expect("a search");
    assert_eq!(run(json!({"role": "user"})).list("results")[0].text("role"), Some("user"));
    assert_eq!(run(json!({"since": "2026-11-01"})).list("results").len(), 1);
    assert_eq!(run(json!({"before": "2026-11-01"})).list("results").len(), 1);
    assert_eq!(run(json!({"limit": 1})).list("results").len(), 1);
    let bad = search(&ws, &json!("x"), &pip, &json!({"since": "soon"}), None, 0).expect_err("a bad date");
    assert!(bad.message().contains("ISO 8601"));
}

#[tokio::test]
async fn the_owner_sees_every_chat_but_not_scratch_spaces_and_a_bot_sees_the_tasks_it_handed_out() {
    let (_dir, ws) = workspace();
    say(&ws, "pip", "a", None, &[("user", "teal anvils", 1000)]);
    say(&ws, "scout", "b", None, &[("assistant", "more teal anvils", 2000)]);
    say(&ws, "patch", "scratch", None, &[("user", "teal anvils in a scratch space", 3000)]);
    ws.write().chat_mut("scratch").expect("a chat").extra.insert("temporary".into(), true.into());
    ws.store().flush().await.expect("saved");
    let everyone = Scope { bot: None, people: vec!["owner".into()], channel: None };
    let found = search(&ws, &json!("teal anvils"), &everyone, &json!({}), None, 10_000).expect("a search");
    assert_eq!(found.list("results").len(), 2);
    assert_eq!(found.at("chats"), &json!(2));

    say(&ws, "scout", "handed", Some("Task · Relay deploy"), &[("assistant", "Deployed relay worker version 42.", 1000)]);
    say(&ws, "scout", "not-mine", Some("Task · Other relay job"), &[("user", "relay worker cleanup for the person", 1000)]);
    ws.write().docs_mut(Docs::Tasks).extend([
        json!({"id": "t1", "title": "Relay deploy", "botId": "scout", "createdBy": "pip", "chatId": "handed", "status": "review"}),
        json!({"id": "t2", "title": "Other relay job", "botId": "scout", "createdBy": "person", "chatId": "not-mine", "status": "done"}),
    ]);
    ws.store().flush().await.expect("saved");
    let found = search(&ws, &json!("relay worker"), &scope(&ws, "pip"), &json!({}), None, 10_000).expect("a search");
    let chats: Vec<String> = hits(&found).into_iter().map(|hit| hit.0).collect();
    assert_eq!(chats, ["handed"]);
}

struct Naming(&'static str);

impl Engine for Naming {
    fn ask(&self, _ws: &Arc<Workspace>, ask: bk_core::Ask) -> bk_core::BoxFuture<bk_base::Result<bk_core::Reply>> {
        let reply = self.0;
        assert_eq!(ask.purpose, "summary");
        assert!(ask.prompt.contains("<conversation>"), "{}", ask.prompt);
        Box::pin(async move { Ok(bk_core::Reply { text: reply.into(), usage: Vec::new() }) })
    }
}

#[tokio::test]
async fn a_chat_is_named_from_what_is_said_in_it() {
    let (_dir, ws) = workspace();
    ws.put_engine(Arc::new(Naming("Title: **Planning the launch.**\nsecond line")));
    say(&ws, "pip", "c1", None, &[("user", "Let's plan the launch", 1000), ("assistant", "Sure.", 2000)]);
    let summaries = Arc::new(Summaries::new(Duration::from_millis(1)));
    assert_eq!(summaries.regenerate(&ws, "c1").await.expect("a title"), "Planning the launch");
    assert_eq!(ws.read().chat("c1").and_then(|chat| chat.title.clone()).as_deref(), Some("Planning the launch"));
    // A chat nobody said anything in has nothing to be named from.
    say(&ws, "pip", "empty", None, &[]);
    let refused = summaries.regenerate(&ws, "empty").await.expect_err("nothing said");
    assert_eq!(refused.message(), "Send a message before regenerating the title.");
    let gone = summaries.regenerate(&ws, "nope").await.expect_err("no chat");
    assert_eq!(gone.message(), "This chat's title can't be regenerated.");
}

#[tokio::test]
async fn a_persons_title_wins_even_while_the_first_title_is_being_written() {
    struct Renamed;
    impl Engine for Renamed {
        fn ask(&self, ws: &Arc<Workspace>, ask: bk_core::Ask) -> bk_core::BoxFuture<bk_base::Result<bk_core::Reply>> {
            let mut state = ws.write();
            let chat = state.chat_mut("c1").unwrap();
            chat.title = Some("Mine".into());
            chat.extra.insert("titleSet".into(), true.into());
            drop(state);
            Naming("Generated").ask(ws, ask)
        }
    }
    let (_dir, ws) = workspace();
    ws.put_engine(Arc::new(Renamed));
    say(&ws, "pip", "c1", None, &[("user", "What is here?", 1000)]);
    let summaries = Summaries::default();
    assert_eq!(summaries.first_title(&ws, "c1").await, None);
    assert_eq!(ws.read().chat("c1").unwrap().title.as_deref(), Some("Mine"));
}

#[tokio::test]
async fn a_first_title_is_tried_again_after_a_failure() {
    struct Flaky(parking_lot::Mutex<u32>);
    impl Engine for Flaky {
        fn ask(&self, _ws: &Arc<Workspace>, _ask: bk_core::Ask) -> bk_core::BoxFuture<bk_base::Result<bk_core::Reply>> {
            let tries = {
                let mut tries = self.0.lock();
                *tries += 1;
                *tries
            };
            Box::pin(
                async move { if tries < 3 { Err(bk_base::Error::new("busy")) } else { Ok(bk_core::Reply { text: "Third time".into(), usage: Vec::new() }) } },
            )
        }
    }
    let (_dir, ws) = workspace();
    let engine = Arc::new(Flaky(parking_lot::Mutex::new(0)));
    ws.put_engine(engine.clone());
    say(&ws, "pip", "c1", None, &[("user", "hello there", 1000)]);
    let summaries = Summaries::new(Duration::from_millis(1));
    assert_eq!(summaries.first_title(&ws, "c1").await.as_deref(), Some("Third time"));
    assert_eq!(*engine.0.lock(), 3);
}

/// Serves one answer to every request, on a port of this computer.
async fn serve(body: &'static str) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let address = listener.local_addr().expect("an address");
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let response = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            tokio::spawn(async move {
                let mut buffer = [0u8; 2048];
                let _ = tokio::io::AsyncReadExt::read(&mut socket, &mut buffer).await;
                let _ = socket.write_all(response.as_bytes()).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    format!("http://{address}/faq.json")
}

const FAQ: &str = r#"{"botkinsVersion":"9.9.9","sections":[{"id":"phone","title":"Phone","items":[{"id":"install-phone","question":"How do I install the phone app?","answer":"Scan the code in Settings.","url":"https://botkins.app/faq#install-phone"}]}]}"#;
const BUNDLED: &str = r#"{"botkinsVersion":"1.0.0","sections":[{"id":"phone","title":"Phone","items":[{"id":"install-phone","question":"How do I install the phone app?","answer":"Old answer.","url":"https://botkins.app/faq#install-phone"}]}]}"#;

#[tokio::test]
async fn the_help_is_fetched_kept_and_falls_back_to_what_shipped() {
    let dir = tempfile::tempdir().expect("a folder");
    let url = serve(FAQ).await;
    let live = HowTo::new(dir.path(), "1.2.3").with(&url, BUNDLED);
    let answer = live.answer(&json!({"query": "install phone app"})).await.expect("an answer");
    assert_eq!(answer.text("from"), Some("live"));
    assert_eq!(answer.at("faqVersion"), &json!("9.9.9"));
    assert_eq!(answer.at("thisVersion"), &json!("1.2.3"));
    assert_eq!(answer.list("results")[0].text("answer"), Some("Scan the code in Settings."));
    assert!(dir.path().join("cache/faq.json").exists(), "a copy is kept");

    // Nobody answers: the kept copy, then (with none) the one that shipped.
    let silent = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let nowhere = format!("http://{}/faq.json", silent.local_addr().expect("an address"));
    drop(silent);
    let cached = HowTo::new(dir.path(), "1.2.3").with(&nowhere, BUNDLED).answer(&json!({"query": "phone"})).await.expect("an answer");
    assert_eq!(cached.text("from"), Some("cache"));
    assert!(cached.text("note").is_some_and(|note| note.starts_with("Offline: this is the copy fetched ")));
    let fresh = tempfile::tempdir().expect("a folder");
    let shipped = HowTo::new(fresh.path(), "1.2.3").with(&nowhere, BUNDLED).answer(&json!({"query": "phone"})).await.expect("an answer");
    assert_eq!(shipped.text("from"), Some("bundled"));
    assert_eq!(shipped.text("note"), Some("Offline: this is the copy that shipped with this version of Botkins."));
    assert_eq!(shipped.list("results")[0].text("answer"), Some("Old answer."));
}

/// The answers an older FAQ gets from the shipped copy.
const CORRECTED: [&str; 4] = ["what-is-a-harness", "runtime-architecture", "languages-and-frameworks", "harness-and-tool-protocols"];
const SHIPPED: &str = include_str!("../src/faq.json");

/// A FAQ of one version (none: it doesn't say) with the same `answer` to each corrected question.
fn page(version: Option<&str>, answer: &str) -> String {
    let mut items: Vec<Value> = CORRECTED.iter().map(|id| json!({"id": id, "question": id, "answer": answer})).collect();
    items.push(json!({"id": "limits", "question": "Built-in limits", "answer": "The Botkins harness and Pi send at most 8 images."}));
    items.push(json!({"id": "phone", "question": "Phones", "answer": "Scan the code."}));
    json!({"botkinsVersion": version, "sections": [{"id": "models", "title": "Models", "items": items}]}).to_string()
}

/// An address where nobody answers.
async fn nowhere() -> String {
    let silent = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    format!("http://{}/faq.json", silent.local_addr().expect("an address"))
}

/// The same FAQ as the page, as the copy kept from it, and as the copy that shipped.
async fn everywhere(text: &str, dir: &std::path::Path) -> [(&'static str, HowTo); 3] {
    let live = HowTo::new(&dir.join("kept"), "1.2.3").with(&serve(text.to_owned().leak()).await, BUNDLED);
    live.load().await.expect("a copy");
    let nowhere = nowhere().await;
    [
        ("live", live),
        ("cache", HowTo::new(&dir.join("kept"), "1.2.3").with(&nowhere, BUNDLED)),
        ("bundled", HowTo::new(&dir.join("new"), "1.2.3").with(&nowhere, text)),
    ]
}

/// The answer to one question, and whether the note about harnesses goes with it.
async fn told(how: &HowTo, from: &str, id: &str) -> (String, bool) {
    let said = how.answer(&json!({"id": id})).await.expect("an answer");
    assert_eq!(said.text("from"), Some(from));
    (said.list("results")[0].text("answer").unwrap_or_default().to_owned(), said.text("here").is_some())
}

/// Older pages describe harnesses to choose from and a JavaScript host. Here is one harness and none
/// of that host, whichever copy of the page answers.
#[tokio::test]
async fn an_older_faq_offers_no_other_harness() {
    let shipped = bk_wiki::howto::parse_faq(SHIPPED).expect("the shipped FAQ");
    let ours = |id: &str| shipped.sections.iter().flat_map(|section| &section.items).find(|item| item.id == id).expect("an answer").answer.clone();
    for version in [None, Some("0.17.68"), Some("0.18"), Some("0.18.2"), Some("0.18.3-preview.1"), Some("soon")] {
        let dir = tempfile::tempdir().expect("a folder");
        let old = page(version, "Choose Botkins legacy or Pi.\n- Runtime core, CLI and headless server: Node.js.");
        for (from, how) in everywhere(&old, dir.path()).await {
            for id in CORRECTED {
                assert_eq!(told(&how, from, id).await, (ours(id), false), "{version:?} {from} {id}");
            }
            // Another answer that compares them says what holds here; the rest need no such note.
            assert_eq!(told(&how, from, "limits").await, ("The Botkins harness and Pi send at most 8 images.".to_owned(), true));
            assert!(!told(&how, from, "phone").await.1);
        }
    }
}

/// From 0.18.3 the page is about this host: an edit on the website reaches the bot as it is.
#[tokio::test]
async fn a_current_faq_is_passed_on_unaltered() {
    let edited = "The harness, as edited on the website.\n- Runtime core, CLI and headless server: edited too.";
    for version in ["0.18.3", "0.18.10", "0.19", "1.0.0"] {
        let dir = tempfile::tempdir().expect("a folder");
        for (from, how) in everywhere(&page(Some(version), edited), dir.path()).await {
            for id in CORRECTED {
                assert_eq!(told(&how, from, id).await, (edited.to_owned(), false), "{version} {from} {id}");
            }
        }
    }
}

/// The two copies that ship are one FAQ, about this host, in Botkins' own names.
#[test]
fn the_shipped_copies_of_the_faq_are_the_same() {
    assert!(SHIPPED == include_str!("../../../../desktop/desktop/skills/how-to-botkins/faq.json"), "copy one faq.json over the other");
    assert!(!SHIPPED.to_lowercase().contains("opencode"), "say \"Next engine\" or \"the engine\"");
    let shipped = bk_wiki::howto::parse_faq(SHIPPED).expect("the shipped FAQ");
    let ids: Vec<&str> = shipped.sections.iter().flat_map(|section| &section.items).map(|item| item.id.as_str()).collect();
    assert!(CORRECTED.iter().all(|id| ids.contains(id)), "an older FAQ takes these answers from this copy");
}

#[tokio::test]
async fn an_answer_that_is_not_a_faq_is_not_kept() {
    let dir = tempfile::tempdir().expect("a folder");
    let url = serve(r#"{"sections":[]}"#).await;
    let answer = HowTo::new(dir.path(), "1").with(&url, BUNDLED).answer(&json!({"query": "phone"})).await.expect("an answer");
    assert_eq!(answer.text("from"), Some("bundled"));
    assert!(!dir.path().join("cache/faq.json").exists());
}

#[tokio::test]
async fn mentions_become_text_for_the_model_and_refuse_what_is_gone() {
    let (_dir, ws) = workspace();
    ws.write().docs_mut(Docs::Projects).push(json!({"id": "p1", "name": "Mail migration", "description": "Cutover code word: PELICAN-7", "folder": "/work/mail", "todos": [{"text": "Move mailboxes"}, {"text": "Done one", "done": true}]}));
    say(&ws, "pip", "c1", None, &[]);
    let wiki = Arc::new(Wiki::open(ws.dir(), || {}).expect("a wiki"));
    wiki.write("topics/acme.md", Some("# Acme\n\nMakes anvils.\n"), &Default::default()).expect("a page");
    let mentions = Mentions::new(wiki, Arc::new(Alone));

    let menus = mentions.candidates(&ws, Some("c1"), "pip", None).expect("candidates");
    assert_eq!(menus.list("projects")[0].text("name"), Some("Mail migration"));
    assert_eq!(menus.list("wiki")[0].text("path"), Some("topics/acme.md"));

    let state = ws.read();
    let chat = state.chat("c1").expect("a chat").clone();
    let given = json!([{"kind": "project", "id": "p1"}, {"kind": "project", "id": "p1"}, {"kind": "wiki", "path": "topics/acme.md"}]);
    let made = bk_core::Mentions::resolve(&mentions, &ws, &state, &chat, &given, None).expect("resolved");
    // A record named twice counts once.
    assert_eq!(made.list.len(), 2);
    assert!(
        made.context.contains("#Mail migration is a project.\nDescription: Cutover code word: PELICAN-7\nFolder: /work/mail\nOpen to-dos (1): Move mailboxes"),
        "{}",
        made.context
    );
    assert!(made.context.contains("Makes anvils."));
    let gone = bk_core::Mentions::resolve(&mentions, &ws, &state, &chat, &json!([{"kind": "project", "id": "nope"}]), None).expect_err("no project");
    assert_eq!(gone.message(), "A mentioned project no longer exists.");
    let many: Vec<Value> = (0..13).map(|n| json!({"kind": "project", "id": format!("p{n}")})).collect();
    assert!(bk_core::Mentions::resolve(&mentions, &ws, &state, &chat, &Value::Array(many), None).is_err());
}

#[tokio::test]
async fn files_named_in_messages_are_found_among_the_uploads_kept() {
    let (_dir, ws) = workspace();
    say(&ws, "pip", "c1", None, &[("user", "see this", 1000)]);
    ws.write().chat_mut("c1").expect("a chat").messages.push(Message {
        role: "user".into(),
        text: Some("a file".into()),
        time: Some(2000),
        attachments: Some(vec![json!({"name": "a.png", "path": "/data/uploads/a.png"})]),
        ..Message::default()
    });
    ws.write().docs_mut(Docs::Tasks).push(json!({"id": "t1", "attachments": [{"name": "b.pdf", "path": "/data/uploads/b.pdf"}]}));
    let wanted: Vec<String> = ["/data/uploads/a.png", "/data/uploads/b.pdf", "/data/uploads/c.txt"].iter().map(|path| (*path).to_owned()).collect();
    let found = upload_references(&ws, &wanted).await.expect("references");
    let mut found: Vec<String> = found.into_iter().collect();
    found.sort();
    assert_eq!(found, ["/data/uploads/a.png", "/data/uploads/b.pdf"]);
}

#[tokio::test]
async fn the_calls_are_answered_once_installed() {
    let (_dir, ws) = workspace();
    ws.write().docs_mut(Docs::Projects).push(json!({"id": "p1", "name": "Portal rebuild", "description": "New   portal for the site."}));
    let mut registry = Registry::default();
    let feature = bk_wiki::install(&ws, &mut registry);
    for method in [
        "wikiTree",
        "wikiPage",
        "saveWikiPage",
        "createWikiPage",
        "createWikiPageFor",
        "createWikiFolder",
        "moveWiki",
        "deleteWiki",
        "searchWiki",
        "wikiHistory",
        "wikiVersion",
        "restoreWikiVersion",
        "wikiExportPlan",
        "wikiExportPages",
        "exportWiki",
        "exportWikiFile",
        "revealWikiExport",
        "revealWiki",
        "mentionables",
        "regenerateChatTitle",
        "files.places",
        "files.list",
        "files.find",
        "savePastedFile",
        "clipboardFiles",
        "exportUsageText",
        "exportUsageFile",
        "usageExportHere",
        "saveUsageExport",
        "exportUsage",
    ] {
        assert!(registry.has(method), "{method} is not answered");
    }
    assert_eq!(registry.shown().iter().map(|shown| shown.name).collect::<Vec<_>>(), ["wiki"]);
    assert_eq!(registry.tool_sources().len(), 4);
    ws.set_registry(registry);
    let ask = |method: &'static str, args: Vec<Value>| {
        let ws = ws.clone();
        async move { ws.call(Call { ws: ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() }).await }
    };

    let made = ask("createWikiPageFor", vec![json!({"kind": "project", "id": "p1"})]).await.expect("a page");
    assert_eq!(made, json!("projects/portal-rebuild.md"));
    let page = ask("wikiPage", vec![json!("projects/portal-rebuild")]).await.expect("a page");
    assert_eq!(page.at("record"), &json!({"kind": "project", "id": "p1", "name": "Portal rebuild"}));
    let saved = ask("saveWikiPage", vec![json!("topics/acme"), json!("# Acme\n\nMakes anvils.\n"), Value::Null]).await.expect("saved");
    assert_eq!(saved.text("path"), Some("topics/acme.md"));
    assert_eq!(ask("searchWiki", vec![json!("anvils")]).await.expect("found").as_array().map(Vec::len), Some(1));
    assert_eq!(ask("searchWiki", vec![json!("  ")]).await.expect_err("no words").message(), "Give some words to search for.");
    assert_eq!(ask("wikiPage", vec![]).await.expect_err("no path").message(), "Give a wiki path, such as projects/website.md.");
    assert_eq!(ask("deleteWiki", vec![json!("topics/acme.md")]).await.expect("deleted"), Value::Null);
    assert_eq!(ask("wikiTree", vec![]).await.expect("a tree").at("suggested"), &json!({"projects": []}));
    assert_eq!(ask("mentionables", vec![Value::Null, json!("pip")]).await.expect("a menu").list("projects")[0].text("id"), Some("p1"));
    assert_eq!(ask("exportWiki", vec![json!({"format": "docx"})]).await.expect_err("a format").message(), "Choose a format to export.");
    assert_eq!(ask("exportWikiFile", vec![json!({"format": "html"})]).await.expect_err("no layout").message(), "This computer can't lay out a wiki export.");
    assert_eq!(ask("exportUsageText", vec![json!(5)]).await.expect_err("days").message(), "Choose today, 7, 30 or 90 days");
    assert_eq!(ask("revealWikiExport", vec![]).await.expect("nothing to show"), Value::Null);
    assert!(feature.wiki().root().ends_with("wiki"));
}

/// A turn of Pip's in a chat of Pip's, with the tools every source gives it.
fn a_turn(ws: &Arc<Workspace>, registry: &Registry) -> (Arc<Turn>, Vec<Tool>) {
    {
        let mut state = ws.write();
        state.push_chat(Chat { id: "work".into(), bot_id: "pip".into(), time: 1, ..Chat::default() });
        state.add_run(Run { id: "run-1".into(), chat_id: "work".into(), bot_id: Some("pip".into()), status: "Working".into(), ..Run::default() });
    }
    let turn = Turn::new(ws, Begin { chat_id: "work".into(), run_id: "run-1".into(), bot_id: "pip".into(), ..Begin::default() });
    assert!(ws.active.begin(&mut ws.write(), &turn));
    let tools = registry.tool_sources().iter().flat_map(|source| source.tools(ws, &turn)).collect();
    (turn, tools)
}

async fn used(ws: &Arc<Workspace>, turn: &Arc<Turn>, tools: &[Tool], name: &str, args: Value) -> Result<Value, String> {
    let tool = tools.iter().find(|tool| tool.name == name).unwrap_or_else(|| panic!("no tool {name}"));
    let answer = tool
        .run(Use { ws: ws.clone(), turn: turn.clone(), call_id: "call".into(), args, cancel: CancellationToken::new() })
        .await
        .map_err(|error| error.message().to_owned())?;
    match answer {
        Answer::Text(text) => Ok(serde_json::from_str(&text).unwrap_or(Value::String(text))),
        Answer::Json(value) | Answer::Whole(value) => Ok(value),
    }
}

#[tokio::test]
async fn a_bot_reads_searches_writes_edits_and_reshapes_the_wiki_with_its_tools() {
    let (_dir, ws) = workspace();
    let mut registry = Registry::default();
    let feature = bk_wiki::install(&ws, &mut registry);
    let (turn, tools) = a_turn(&ws, &registry);
    let mut names: Vec<&str> = tools.iter().map(|tool| tool.name.as_str()).collect();
    names.sort_unstable();
    assert_eq!(
        names,
        ["how_to_botkins", "session_read", "session_search", "usage_report", "wiki_edit", "wiki_organize", "wiki_read", "wiki_search", "wiki_write"]
    );

    feature.wiki().write("topics/acme.md", Some("# Acme\n\nMakes anvils.\n\n## Notes\n\n- Likes email.\n"), &Default::default()).expect("a page");
    let run = |name: &'static str, args: Value| {
        let (ws, turn, tools) = (ws.clone(), turn.clone(), &tools);
        async move { used(&ws, &turn, tools, name, args).await }
    };
    assert_eq!(
        run("wiki_search", json!({"query": "anvils"})).await.expect("found")["pages"],
        json!([{"path": "topics/acme.md", "title": "Acme", "snippet": "Makes anvils."}])
    );
    assert!(
        run("wiki_read", json!({"path": "index.md"})).await.expect("the index")["content"]
            .as_str()
            .is_some_and(|text| text.contains("- [Acme](topics/acme.md): Makes anvils."))
    );
    assert!(
        run("wiki_read", json!({"path": "WIKI"})).await.expect("the guide")["content"].as_str().is_some_and(|text| text.starts_with("# How this wiki works"))
    );
    let read = run("wiki_read", json!({"path": "topics/acme"})).await.expect("a page");
    assert_eq!((read["title"].clone(), read["linksTo"].clone(), read["linkedFrom"].clone()), (json!("Acme"), json!([]), json!([])));
    let wrote =
        run("wiki_write", json!({"path": "goals/cut-churn", "content": "# Cut churn\n\nFor [[Acme]].\n", "note": "from today's call"})).await.expect("written");
    assert_eq!(wrote, json!({"saved": "goals/cut-churn.md", "created": true, "title": "Cut churn", "linksTo": ["topics/acme.md"]}));
    let edited =
        run("wiki_edit", json!({"path": "topics/acme.md", "find": "- Likes email.", "replace": "- Likes email.\n- Renews in March.", "note": "renewal date"}))
            .await
            .expect("edited");
    assert_eq!(edited, json!({"saved": "topics/acme.md", "title": "Acme", "linksTo": []}));
    assert!(run("wiki_edit", json!({"path": "topics/acme.md", "find": "e", "replace": "E"})).await.expect_err("twice").contains("appears"));
    assert!(run("wiki_edit", json!({"path": "topics/acme.md", "find": "not there", "replace": "x"})).await.expect_err("missing").contains("isn't on the page"));
    assert_eq!(
        run("wiki_organize", json!({"action": "move", "path": "goals/cut-churn.md", "to": "goals/reduce-churn.md"})).await.expect("moved"),
        json!({"moved": "goals/reduce-churn.md"})
    );
    assert_eq!(run("wiki_organize", json!({"action": "add_section", "path": "risks"})).await.expect("added"), json!({"added": "risks"}));
    assert_eq!(
        run("wiki_organize", json!({"action": "delete", "path": "goals/reduce-churn.md"})).await.expect("deleted"),
        json!({"deleted": "goals/reduce-churn.md"})
    );
    assert!(run("wiki_read", json!({"path": "goals/reduce-churn.md"})).await.expect_err("gone").contains("There is no wiki page at goals/reduce-churn.md"));
    let several = run("wiki_read", json!({"paths": ["topics/acme.md", "nope.md", "WIKI.md"]})).await.expect("several");
    assert_eq!(several["pages"][0]["title"], json!("Acme"));
    assert!(several["pages"][1]["error"].as_str().is_some_and(|text| text.starts_with("There is no wiki page at n")));
    assert_eq!(several["pages"][2]["title"], json!("How this wiki works"));
    assert!(run("wiki_read", json!({})).await.expect_err("no path").contains("Give a wiki path"));
    let log = std::fs::read_to_string(feature.wiki().root().join("log.md")).expect("the log");
    assert!(log.contains("Pip created [Cut churn](goals/cut-churn.md): from today's call"), "{log}");
    assert!(log.contains("Pip updated [Acme](topics/acme.md): renewal date"));
    assert!(log.contains("Pip added the section Risks"));
}

#[tokio::test]
async fn session_search_advertises_the_rows_and_counts_all_matches_before_limits() {
    let (_dir, ws) = workspace();
    let mut registry = Registry::default();
    bk_wiki::install(&ws, &mut registry);
    say(&ws, "pip", "first", None, &[("user", "launch one", 1000), ("user", "launch two", 2000)]);
    say(&ws, "pip", "second", None, &[("user", "launch three", 3000)]);
    let (turn, tools) = a_turn(&ws, &registry);
    let description = &tools.iter().find(|tool| tool.name == "session_search").unwrap().description;
    // Discovery can show just the first sentence. It must still identify
    // the array when the model hasn't asked for the full definition.
    let first = description.split_once(". ").unwrap().0;
    assert!(first.contains("{results: Message[], matches: number, chats: number}"));
    assert!(description.contains("result.results"));

    let found = used(&ws, &turn, &tools, "session_search", json!({"query": "launch", "limit": 1})).await.unwrap();
    let rows = found["results"].as_array().expect("message rows");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["chatId"], "second");
    assert_eq!(found["matches"], 3);
    assert_eq!(found["chats"], 2);
    let empty = used(&ws, &turn, &tools, "session_search", json!({"query": "unmatched"})).await.unwrap();
    assert_eq!(empty, json!({"results": [], "matches": 0, "chats": 0}));
}

#[tokio::test]
async fn a_bot_asks_about_botkins_and_past_chats_with_its_tools() {
    let (_dir, ws) = workspace();
    let mut registry = Registry::default();
    bk_wiki::install(&ws, &mut registry);
    say(&ws, "pip", "past", Some("Launch"), &[("user", "the launch codes are tea", 1000)]);
    ws.store().flush().await.expect("saved");
    let (turn, tools) = a_turn(&ws, &registry);
    let found = used(&ws, &turn, &tools, "session_search", json!({"query": "launch codes"})).await.expect("found");
    assert_eq!(found["results"][0]["chatId"], json!("past"));
    assert!(used(&ws, &turn, &tools, "session_read", json!({"chatId": "scout-chat"})).await.expect_err("no chat").contains("There is no chat"));
    let help = used(&ws, &turn, &tools, "how_to_botkins", json!({"query": "phone"})).await.expect("help");
    assert!(help["from"].is_string());
    // Once the turn has ended, the tools refuse.
    assert!(ws.active.end(&mut ws.write(), &turn));
    assert_eq!(used(&ws, &turn, &tools, "session_search", json!({"query": "launch"})).await.expect_err("ended"), "This turn is no longer active");
}

/// A few threads answer everything. The Storage page goes through the whole database for a minute, and a bot that searches
/// meanwhile holds none of them: with as many searches as there are threads, everything else would stand still.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bots_search_while_the_whole_database_is_gone_through_and_everything_else_is_answered() {
    let (_dir, ws) = workspace();
    let mut registry = Registry::default();
    bk_wiki::install(&ws, &mut registry);
    say(&ws, "pip", "past", Some("Launch"), &[("user", "the launch codes are tea", 1000)]);
    ws.store().flush().await.expect("saved");
    let (turn, tools) = a_turn(&ws, &registry);
    let (begun, begins) = std::sync::mpsc::channel();
    let (end, ends) = std::sync::mpsc::channel::<()>();
    let page = std::thread::spawn({
        let store = ws.store().clone();
        move || {
            store.with_long(|_| {
                begun.send(()).unwrap();
                // Nobody is kept waiting for good, whatever fails here.
                let _ = ends.recv_timeout(Duration::from_secs(20));
                Ok(())
            })
        }
    });
    begins.recv().expect("the page counts");
    let tools = Arc::new(tools);
    let asked: Vec<_> = (0..8)
        .map(|at| {
            let (ws, turn, tools) = (ws.clone(), turn.clone(), tools.clone());
            tokio::spawn(async move {
                match at % 2 {
                    0 => used(&ws, &turn, &tools, "session_search", json!({"query": "launch codes"})).await.expect("found")["results"][0]["chatId"].clone(),
                    _ => used(&ws, &turn, &tools, "session_read", json!({"chatId": "past"})).await.expect("read")["chatId"].clone(),
                }
            })
        })
        .collect();
    // Another call, asked for from outside of the threads that answer.
    let (said, says) = std::sync::mpsc::channel();
    tokio::spawn({
        let ws = ws.clone();
        async move {
            tokio::task::yield_now().await;
            let _ = said.send(ws.read().chats().len());
        }
    });
    let answered = apart(move || says.recv_timeout(Duration::from_secs(5)));
    let mut found = Vec::new();
    for asked in asked {
        found.push(tokio::time::timeout(Duration::from_secs(5), asked).await.map(|found| found.expect("no panic")));
    }
    let _ = end.send(());
    page.join().expect("no panic").expect("counted");
    assert_eq!(answered, Ok(2), "nothing was answered while bots searched");
    assert!(found.iter().all(|found| found.as_ref().is_ok_and(|chat| chat == "past")), "a search waited for the page: {found:?}");
}

/// The ways a chat took before are searched too. A fork is a whole conversation, of which a search takes only what it reads.
#[tokio::test]
async fn a_search_finds_what_was_said_in_a_saved_fork() {
    let (_dir, ws) = workspace();
    say(&ws, "pip", "tea", Some("Tea"), &[("user", "Which kettle?", 1000)]);
    {
        let mut state = ws.write();
        let fork = json!({"activeFork": 2, "messages": [
            {"role": "user", "text": "Look for a copper kettle", "time": 2000, "runId": "r1", "from": {"kind": "bot", "name": "Scout", "id": "scout"}},
            {"role": "assistant", "text": "A copper kettle costs 40.", "time": 3000, "thoughts": "copper"},
            {"role": "tool", "text": "copper kettle", "time": 4000},
            {"role": "user", "text": "copper kettle, but no time"},
        ]});
        state.chat_mut("tea").expect("the chat").extra.insert("savedForks".into(), json!({"f1": fork}));
    }
    ws.store().flush().await.expect("saved");
    let found = search(&ws, &json!("copper kettle"), &scope(&ws, "pip"), &json!({}), None, 10_000).expect("a search");
    let seen: Vec<Value> = found
        .list("results")
        .iter()
        .map(|hit| {
            json!([
                hit.at("fork").clone(),
                hit.at("index").clone(),
                hit.at("role").clone(),
                hit.at("from").clone(),
                hit.at("time").clone(),
                hit.at("snippet").clone()
            ])
        })
        .collect();
    assert_eq!(
        Value::Array(seen),
        json!([
            [2, 1, "assistant", null, "1970-01-01T00:00:03.000Z", "A copper kettle costs 40."],
            [2, 0, "user", {"kind": "bot", "name": "Scout"}, "1970-01-01T00:00:02.000Z", "Look for a copper kettle"],
            [2, 3, "user", null, null, "copper kettle, but no time"],
        ])
    );
}
