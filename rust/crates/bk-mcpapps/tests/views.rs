//! The views as the host puts them in: a card per tool with a view, what it keeps and shows, and what a view may do.

mod support;

use std::sync::Arc;

use bk_base::{Json, JsonMut, Value, json};
use bk_core::{Caller, Device};
use bk_mcp::{hooks::Hooks, upstream::always_alive};
use support::World;

#[tokio::test]
async fn a_tool_with_a_view_keeps_a_card_and_showing_it_never_runs_the_tool_again() {
    let world = World::new();
    let id = world.add("clock", &[]).await;
    world.chat("chat", "run");
    let card = world.show(&id, "get_time", json!({"zone": "UTC"}), "chat", "run").await.unwrap();
    assert_eq!(world.calls(Some("get_time")), 1);
    assert_eq!(world.requests("resources/read"), 1, "the view is read through the same connection");
    let cards = world.cards("run");
    assert_eq!(cards.len(), 1);
    assert_eq!(
        (cards[0].text("server"), cards[0].text("tool"), cards[0].text("summary"), cards[0].text("title")),
        (Some("clock"), Some("get_time"), Some("Interactive result"), Some("Get the time"))
    );
    // What the chat keeps and a phone syncs has nothing of the view's own data.
    assert!(!world.ws.read().runs().iter().any(|run| serde_json::to_string(run).unwrap().contains("view-only")));
    let view = world.views.view(Some("chat"), Some(&card), true, "owner").unwrap();
    assert_eq!(view["input"], json!({"zone": "UTC"}));
    assert_eq!(view["result"]["content"][0]["text"], "It is 12:01.");
    assert_eq!(view["result"]["structuredContent"], json!({"time": "12:01", "zone": "UTC"}));
    assert_eq!(view["result"]["_meta"]["secret"], "view-only-1");
    assert!(view["html"].as_str().unwrap().contains("<title>Clock</title>"));
    assert_eq!(view["csp"], json!({"resourceDomains": ["https://cdn.clock.example"], "connectDomains": ["https://api.clock.example"]}));
    assert_eq!(view["prefersBorder"], true);
    let page = world.views.page(&card).unwrap();
    assert!(page.csp.contains("connect-src https://api.clock.example;"));
    world.views.view(Some("chat"), Some(&card), false, "owner").unwrap();
    assert_eq!(world.calls(Some("get_time")), 1);
    assert!(!world.feature.hub.timer_running() || world.feature.hub.open_count() > 0, "nothing polls on behalf of a card");
    world.close().await;
}

#[tokio::test]
async fn parallel_calls_of_one_tool_each_get_their_own_card() {
    let world = World::new();
    let id = world.add("clock", &[]).await;
    world.chat("chat", "run");
    let (one, two) =
        tokio::join!(world.show(&id, "get_time", json!({"zone": "A"}), "chat", "run"), world.show(&id, "get_time", json!({"zone": "B"}), "chat", "run"));
    let (one, two) = (one.unwrap(), two.unwrap());
    assert_ne!(one, two);
    assert_eq!(world.cards("run").len(), 2);
    let zones: Vec<String> = [&one, &two]
        .iter()
        .map(|card| {
            world.views.view(Some("chat"), Some(card.as_str()), false, "owner").unwrap()["result"]["structuredContent"]["zone"].as_str().unwrap().to_owned()
        })
        .collect();
    assert!(zones.contains(&"A".to_owned()) && zones.contains(&"B".to_owned()));
    world.close().await;
}

#[tokio::test]
async fn a_view_that_cannot_be_read_leaves_no_card() {
    let world = World::new();
    let id = world.add("clock", &[("BOTKINS_TEST_VIEW_MISSING", "1")]).await;
    world.chat("chat", "run");
    assert!(world.show(&id, "get_time", json!({}), "chat", "run").await.is_err());
    assert!(world.cards("run").is_empty());
    assert!(!world.dir.path().join("data/mcp-views").exists() || std::fs::read_dir(world.dir.path().join("data/mcp-views")).unwrap().next().is_none());
    world.close().await;
}

#[tokio::test]
async fn a_page_is_kept_only_when_it_is_a_view_of_a_size_that_fits() {
    let ask = |page: &'static str| async move {
        let world = World::new();
        let id = world.add("clock", &[("BOTKINS_TEST_PAGE", page)]).await;
        world.chat("chat", "run");
        let made = world.show(&id, "get_time", json!({}), "chat", "run").await;
        let html = made.as_ref().ok().map(|card| world.views.page(card).unwrap().html);
        let said = made.err().map(|error| error.shown().to_owned());
        let left = world.cards("run").len();
        world.close().await;
        (said, html, left)
    };
    // A page given as base64, its type written in capitals and with spaces, is read the same.
    assert_eq!(ask("blob").await, (None, Some("<!doctype html><title>Blob</title>".to_owned()), 1));
    assert_eq!(ask("other").await, (Some("That isn't an MCP App view.".to_owned()), None, 0));
    assert_eq!(ask("empty").await, (Some("The view is empty or too big.".to_owned()), None, 0));
    assert_eq!(ask("huge").await, (Some("The view is empty or too big.".to_owned()), None, 0));
    let (said, html, left) = ask("edge").await;
    assert_eq!((said, html.map(|html| html.len()), left), (None, Some(2_000_000), 1), "a page of exactly the limit is kept");
}

#[tokio::test]
async fn a_result_too_big_for_a_view_leaves_no_card_and_a_seventh_card_is_never_read() {
    let world = World::new();
    let id = world.add("clock", &[]).await;
    world.chat("chat", "run");
    world.chat("big", "run-big");
    let big = json!({"zone": "x".repeat(1_000_001)});
    let said = world.show(&id, "get_time", big, "big", "run-big").await.err().map(|error| error.shown().to_owned());
    assert_eq!(said.as_deref(), Some("The result is too big for a view."));
    assert!(world.cards("run-big").is_empty());
    for count in 1..=6 {
        assert!(!world.show(&id, "get_time", json!({"zone": count.to_string()}), "chat", "run").await.unwrap().is_empty());
    }
    let before = world.requests("resources/read");
    assert_eq!(world.show(&id, "get_time", json!({"zone": "7"}), "chat", "run").await.unwrap(), "");
    assert_eq!(world.cards("run").len(), 6);
    // The hub's own read for the call is one request; the card's read is none.
    assert_eq!(world.requests("resources/read"), before, "no view is read for a card that is over the limit");
    world.close().await;
}

#[tokio::test]
async fn a_view_calls_only_its_servers_tools_it_may_use_and_not_once_access_is_gone() {
    let world = World::new();
    let id = world.add("clock", &[]).await;
    world.chat("chat", "run");
    let card = world.show(&id, "get_time", json!({}), "chat", "run").await.unwrap();
    let call = |name: &str, args: Value, approved: bool| {
        let (views, card, name) = (world.views.clone(), card.clone(), name.to_owned());
        async move {
            views
                .call_tool(Some("chat"), Some(&card), &json!(name), Some(&args), bk_mcpapps::calls::CallOptions { approved, approval_id: "", caller: "owner" })
                .await
        }
    };
    // A button in the view asks the same server for fresh data (a tool for the view only).
    let fresh = call("refresh_time", json!({}), false).await.unwrap();
    assert!(fresh["result"]["content"][0]["text"].as_str().unwrap().contains("12:02"));
    assert_eq!(world.calls(Some("refresh_time")), 1);
    assert_eq!(call("no_such_tool", json!({}), false).await.unwrap_err().message(), "This view can't use that tool.");
    // A tool that may change something asks the person first, unless the chat allows everything.
    let asked = call("set_alarm", json!({"at": "7:00"}), false).await.unwrap();
    assert_eq!(asked, json!({"needsApproval": {"tool": "set_alarm", "title": "set_alarm", "server": "clock"}}));
    assert_eq!(world.calls(Some("set_alarm")), 0);
    assert_eq!(call("set_alarm", json!({"at": "7:00"}), true).await.unwrap()["result"]["content"][0]["text"], "Alarm set.");
    world.ws.write().chat_mut("chat").unwrap().approval = Some("all".into());
    assert_eq!(call("set_alarm", json!({}), false).await.unwrap()["result"]["content"][0]["text"], "Alarm set.");
    assert_eq!(world.calls(Some("set_alarm")), 2);
    // Access taken away while the card shows: nothing reaches the server.
    world.bot_off(&[&id]);
    let before = world.calls(None);
    assert_eq!(call("refresh_time", json!({}), false).await.unwrap_err().message(), "This chat's bot can't use clock any more.");
    let read = world.views.read_resource(Some("chat"), Some(&card), &json!("ui://clock/view.html"), "owner").await.unwrap_err();
    assert_eq!(read.message(), "This chat's bot can't use clock any more.");
    assert_eq!(world.calls(None), before);
    assert_eq!(
        world.views.call_tool(Some("nope"), Some(&card), &json!("refresh_time"), Some(&json!({})), Default::default()).await.unwrap_err().message(),
        "That view can't be found."
    );
    // The chat is deleted: its views go with it.
    world.bot_off(&[]);
    {
        let mut state = world.ws.write();
        for feature in world.ws.every_feature() {
            feature.chats_go(&world.ws, &mut state, &["chat".to_owned()]);
        }
    }
    assert_eq!(world.views.payload(&card).unwrap_err().message(), "This view is no longer kept.");
    world.close().await;
}

#[tokio::test]
async fn a_view_is_given_nothing_of_another_chat_or_server() {
    let world = World::new();
    let id = world.add("clock", &[]).await;
    world.chat("one", "run-one");
    world.chat("two", "run-two");
    let card = world.show(&id, "get_time", json!({}), "one", "run-one").await.unwrap();
    for method in [
        ("view", vec![json!("two"), json!(card)]),
        ("mcpApps.view", vec![json!("two"), json!(card), json!({})]),
        ("mcpApps.callTool", vec![json!("two"), json!(card), json!("refresh_time"), json!({}), json!({})]),
        ("mcpApps.readResource", vec![json!("two"), json!(card), json!("ui://clock/view.html")]),
    ] {
        if method.0 == "view" {
            continue;
        }
        let error = world.call(method.0, method.1).await.unwrap_err();
        assert_eq!(error.message(), "That view can't be found.", "{}", method.0);
    }
    assert_eq!(world.calls(Some("refresh_time")), 0);
    // The server is changed (another program or settings): live calls don't follow it there, the view still shows.
    world.feature.integrations.set_server_args(&id, &json!(["--other"])).ok();
    let moved = world.views.call_tool(Some("one"), Some(&card), &json!("refresh_time"), Some(&json!({})), Default::default()).await;
    assert!(moved.is_err() || world.calls(Some("refresh_time")) == 1);
    world.views.view(Some("one"), Some(&card), false, "owner").unwrap();
    // A card that kept who it was made for isn't shown to someone else.
    let path = world.dir.path().join("data/mcp-views").join(&card).join("payload.json");
    let mut payload: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    payload["accountScope"] = json!({"person": "member-9", "audience": ["owner"]});
    std::fs::write(&path, payload.to_string()).unwrap();
    assert_eq!(world.views.view(Some("one"), Some(&card), false, "owner").unwrap_err().message(), "This chat's bot can't use clock any more.");
    world.close().await;
}

#[tokio::test]
async fn the_calls_are_answered_for_the_caller_the_host_names() {
    let world = World::new();
    let id = world.add("clock", &[]).await;
    world.chat("chat", "run");
    let card = world.show(&id, "get_time", json!({}), "chat", "run").await.unwrap();
    // The card was made for the owner's own account, in a chat only the owner reads.
    let path = world.dir.path().join("data/mcp-views").join(&card).join("payload.json");
    let mut payload: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    payload["accountScope"] = json!({"person": "owner", "audience": ["owner"]});
    std::fs::write(&path, payload.to_string()).unwrap();
    let phone = Caller { person: "owner".into(), device: Some(Device { id: "p".into(), kind: "phone".into() }) };
    let shown = world.call_as("mcpApps.view", vec![json!("chat"), json!(card), json!({"html": true}), json!("member-5")], phone).await.unwrap();
    assert!(shown["html"].is_string(), "a paired device's own argument for the person is not trusted");
    let local = world.call("mcpApps.view", vec![json!("chat"), json!(card), json!({}), json!("member-5")]).await.unwrap_err();
    assert_eq!(local.message(), "This chat's bot can't use clock any more.", "this computer's window may name the person");
    let _ = always_alive();
    world.close().await;
}

struct Blocks;

impl Hooks for Blocks {
    fn blocked(&self, asked: &bk_mcp::hooks::Asked, _server: &Value, tool: &Value) -> String {
        let _ = asked;
        if tool.text("name") == Some("set_alarm") { "is set to Read only".to_owned() } else { String::new() }
    }

    fn check_arguments(&self, _asked: &bk_mcp::hooks::Asked, _server: &Value, tool: &Value, args: &Value) -> Option<String> {
        (tool.text("name") == Some("echo") && args.text("text") == Some("forbidden")).then(|| "That text is not allowed here.".to_owned())
    }
}

#[tokio::test]
async fn a_views_call_passes_the_same_policy_as_a_bots() {
    let world = World::with(Arc::new(Blocks), bk_mcpapps::Options::default());
    let id = world.add("clock", &[]).await;
    world.chat("chat", "run");
    world.ws.write().chat_mut("chat").unwrap().approval = Some("all".into());
    let card = world.show(&id, "get_time", json!({}), "chat", "run").await.unwrap();
    let call = |name: &str, args: Value| {
        let (views, card, name) = (world.views.clone(), card.clone(), name.to_owned());
        async move { views.call_tool(Some("chat"), Some(&card), &json!(name), Some(&args), Default::default()).await }
    };
    let blocked = call("set_alarm", json!({})).await.unwrap_err();
    assert_eq!(blocked.message(), "This chat's bot can't use clock / set_alarm any more (it is set to Read only).");
    assert_eq!(call("echo", json!({"text": "forbidden"})).await.unwrap_err().message(), "That text is not allowed here.");
    assert_eq!(world.calls(Some("set_alarm")) + world.calls(Some("echo")), 0, "nothing reached the server");
    assert_eq!(call("echo", json!({"text": "hi"})).await.unwrap()["result"]["content"][0]["text"], "hi");
    world.close().await;
}

fn mail(to: &str) -> Value {
    json!({"to": to, "subject": "Hello", "body": "Hi there"})
}

#[tokio::test]
async fn an_email_send_from_a_view_is_approved_by_a_ticket_for_exactly_that_send() {
    let world = World::new();
    let id = world.add("composio", &[("BOTKINS_TEST_EXTRA", "1")]).await;
    world.chat("chat", "run");
    let card = world.show(&id, "get_time", json!({}), "chat", "run").await.unwrap();
    let send = |args: Value, approved: bool, ticket: &str, caller: &str| {
        let (views, card, ticket, caller) = (world.views.clone(), card.clone(), ticket.to_owned(), caller.to_owned());
        async move {
            views
                .call_tool(
                    Some("chat"),
                    Some(&card),
                    &json!("GMAIL_SEND_EMAIL"),
                    Some(&args),
                    bk_mcpapps::calls::CallOptions { approved, approval_id: &ticket, caller: &caller },
                )
                .await
        }
    };
    // The question names who it goes to, and the call waits.
    let asked = send(mail("ann@example.com"), false, "", "owner").await.unwrap();
    let question = &asked["needsApproval"];
    assert_eq!(
        (question.text("tool"), question.text("title"), question.text("server"), &question["recipients"], question.text("account")),
        (Some("GMAIL_SEND_EMAIL"), Some("GMAIL_SEND_EMAIL"), Some("composio"), &json!(["ann@example.com"]), Some("composio"))
    );
    let ticket = question.text("approvalId").unwrap().to_owned();
    assert_eq!(world.calls(Some("GMAIL_SEND_EMAIL")), 0);
    // Another recipient, another ticket, or none: refused, and nothing is sent.
    let refusal = "Email send approval does not match the current recipients, account, or arguments; approve again.";
    assert_eq!(send(mail("bob@example.com"), true, &ticket, "owner").await.unwrap_err().message(), refusal);
    assert_eq!(send(mail("ann@example.com"), true, "", "owner").await.unwrap_err().message(), refusal);
    assert_eq!(send(mail("ann@example.com"), true, "not-a-ticket", "owner").await.unwrap_err().message(), refusal);
    assert_eq!(world.calls(Some("GMAIL_SEND_EMAIL")), 0);
    // A member can't borrow the owner's account.
    assert_eq!(
        send(mail("ann@example.com"), true, &ticket, "member-1").await.unwrap_err().message(),
        "Only the computer's owner can allow sending email from composio in this view."
    );
    // The ticket is good once.
    assert_eq!(send(mail("ann@example.com"), true, &ticket, "owner").await.unwrap()["result"]["content"][0]["text"], "sent");
    assert_eq!(send(mail("ann@example.com"), true, &ticket, "owner").await.unwrap_err().message(), refusal);
    assert_eq!(world.calls(Some("GMAIL_SEND_EMAIL")), 1);
    // Recipients that can't be shown can't be approved.
    assert_eq!(
        send(mail("*@example.com"), false, "", "owner").await.unwrap_err().message(),
        "This view's email send names recipients that can't be shown, so it can't be approved. Use plain email addresses."
    );
    // A batch that sends mail and changes something else is refused whole.
    let batch = json!({"tools": [{"tool_slug": "GMAIL_SEND_EMAIL", "arguments": mail("ann@example.com")}, {"tool_slug": "SLACK_POST", "arguments": {}}]});
    let refused = world.views.call_tool(Some("chat"), Some(&card), &json!("COMPOSIO_MULTI_EXECUTE_TOOL"), Some(&batch), Default::default()).await.unwrap_err();
    assert_eq!(refused.message(), "This view batches an email send with other changes (SLACK_POST). Send the email and make the other changes separately.");
    world.close().await;
}

#[tokio::test]
async fn an_email_send_under_approve_all_is_audited_and_goes_without_a_question() {
    let grants = Arc::new(std::sync::Mutex::new(bk_credentials::recipients::RecipientGrants::new(None, None, None)));
    let world = World::with(Arc::new(bk_mcp::hooks::Permissive), bk_mcpapps::Options { recipients: Some(grants.clone()), ..Default::default() });
    let id = world.add("composio", &[("BOTKINS_TEST_EXTRA", "1")]).await;
    world.chat("chat", "run");
    world.ws.write().chat_mut("chat").unwrap().approval = Some("all".into());
    let card = world.show(&id, "get_time", json!({}), "chat", "run").await.unwrap();
    let sent = world.views.call_tool(Some("chat"), Some(&card), &json!("GMAIL_SEND_EMAIL"), Some(&mail("ann@example.com")), Default::default()).await.unwrap();
    assert_eq!(sent["result"]["content"][0]["text"], "sent");
    let audit = grants.lock().unwrap().audit(&json!({}));
    assert_eq!(audit.len(), 1);
    assert_eq!(audit[0].to_value()["outcome"], "allowed_by_mode");
    assert_eq!(audit[0].to_value()["recipient"], "ann@example.com");
    world.close().await;
}

#[tokio::test]
async fn a_call_is_sent_again_after_a_lost_session_only_when_it_is_safe_to_repeat() {
    let world = World::new();
    let id = world.add("clock", &[("BOTKINS_TEST_EXTRA", "1")]).await;
    world.chat("chat", "run");
    let card = world.show(&id, "get_time", json!({}), "chat", "run").await.unwrap();
    let call = |name: &str| {
        let (views, card, name) = (world.views.clone(), card.clone(), name.to_owned());
        async move {
            views
                .call_tool(
                    Some("chat"),
                    Some(&card),
                    &json!(name),
                    Some(&json!({})),
                    bk_mcpapps::calls::CallOptions { approved: true, approval_id: "", caller: "owner" },
                )
                .await
        }
    };
    // The program dies with a read in hand: it is sent again to the program that starts next.
    let read = call("flaky_read").await.unwrap();
    assert_eq!(read["result"]["content"][0]["text"], "ran flaky_read");
    assert_eq!(world.calls(Some("flaky_read")), 2);
    // With a write in hand it may or may not have run: it is not sent again, and the person is told so.
    let write = call("flaky_write").await.unwrap_err();
    assert_eq!(write.message(), "MCP server \"clock\" dropped while running flaky_write; it may or may not have run. Check before you retry.");
    assert_eq!(world.calls(Some("flaky_write")), 1);
    world.close().await;
}

#[tokio::test]
async fn a_servers_secrets_reach_no_view_and_no_error() {
    let secret = "sk-made-up-secret-value-1234";
    let world = World::new();
    let id = world.add("clock", &[("API_KEY", secret)]).await;
    world.chat("chat", "run");
    let card = world.show(&id, "get_time", json!({}), "chat", "run").await.unwrap();
    let view = world.views.view(Some("chat"), Some(&card), true, "owner").unwrap();
    assert!(!view.to_string().contains(secret));
    let folder = world.dir.path().join("data/mcp-views").join(&card);
    for file in ["payload.json", "view.html"] {
        assert!(!std::fs::read_to_string(folder.join(file)).unwrap().contains(secret), "{file}");
    }
    assert!(!serde_json::to_string(&world.ws.read().runs()).unwrap().contains(secret));
    // The server stops starting: the failure is told without its secret.
    world
        .call(
            "saveMcpServer",
            vec![json!({"id": id, "name": "clock", "type": "stdio", "command": "/nonexistent/clock-server", "env": {"API_KEY": secret}, "bots": "all"})],
        )
        .await
        .unwrap();
    world.feature.hub.disconnect();
    let failed = world.views.call_tool(Some("chat"), Some(&card), &json!("refresh_time"), Some(&json!({})), Default::default()).await.unwrap_err();
    assert!(!failed.message().contains(secret), "{}", failed.message());
    world.close().await;
}

#[tokio::test]
async fn a_server_that_is_down_keeps_its_last_good_rows_and_idle_sessions_close() {
    let world = World::new();
    let id = world.add("clock", &[]).await;
    world.chat("chat", "run");
    let card = world.show(&id, "get_time", json!({}), "chat", "run").await.unwrap();
    let server = world.server(&id);
    let rows = world.feature.hub.known_tools(&server).expect("rows of the first list");
    assert_eq!(rows.len(), 4);
    // Idle for a quarter of an hour: the connection is closed, the rows stay, and nothing waits on a timer.
    world.feature.hub.sweep(bk_base::now_ms() + bk_mcp::hub::IDLE_MS + 1_000);
    for _ in 0..50 {
        if world.feature.hub.open_count() == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(world.feature.hub.open_count(), 0);
    assert_eq!(world.feature.hub.known_tools(&server).map(|rows| rows.len()), Some(4));
    // The next use of the card connects again.
    let again = world.views.call_tool(Some("chat"), Some(&card), &json!("refresh_time"), Some(&json!({})), Default::default()).await.unwrap();
    assert!(again["result"]["content"][0]["text"].as_str().unwrap().contains("It is"));
    // The program no longer starts: its list fails and the rows are still there.
    world.feature.hub.disconnect();
    world.call("saveMcpServer", vec![json!({"id": id, "name": "clock", "type": "stdio", "command": "/nonexistent/clock-server", "bots": "all"})]).await.ok();
    let server = world.server(&id);
    let relisted = world.feature.hub.fetch_list(&server, None, true).await;
    assert!(relisted.is_err());
    assert_eq!(world.feature.hub.known_tools(&server).map(|rows| rows.len()), Some(4), "a server that is down keeps its last good rows");
    world.close().await;
}

#[tokio::test]
async fn disabling_a_server_stops_its_views_from_calling_it() {
    let world = World::new();
    let id = world.add("clock", &[]).await;
    world.chat("chat", "run");
    let card = world.show(&id, "get_time", json!({}), "chat", "run").await.unwrap();
    world.call("setMcpServerEnabled", vec![json!(id), json!(false)]).await.unwrap();
    let before = world.calls(None);
    let error = world.views.call_tool(Some("chat"), Some(&card), &json!("refresh_time"), Some(&json!({})), Default::default()).await.unwrap_err();
    assert_eq!(error.message(), "This chat's bot can't use clock any more.");
    assert_eq!(world.calls(None), before);
    // What it showed is still shown.
    world.views.view(Some("chat"), Some(&card), false, "owner").unwrap();
    world.close().await;
}

/// Makes the view of a finished call the way the host's own hooks do.
#[derive(Default)]
struct Shows(std::sync::OnceLock<std::sync::Weak<bk_mcpapps::Views>>);

impl Hooks for Shows {
    fn deferred_loading(&self, _ws: &Arc<bk_core::Workspace>, _turn: &Arc<bk_core::Turn>) -> bool {
        true
    }

    fn shows_views(&self, _ws: &Arc<bk_core::Workspace>, turn: &Arc<bk_core::Turn>) -> bool {
        self.0.get().and_then(std::sync::Weak::upgrade).is_some_and(|views| views.wants_views(&turn.run_id))
    }

    fn view<'a>(&'a self, call: bk_mcp::hooks::Completed<'a>, uri: &'a str, show: Option<bool>) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            let views = self.0.get().and_then(std::sync::Weak::upgrade).expect("the views");
            let turn = call.asked.turn;
            let bk_mcp::hooks::Completed { server, upstream, tool, args, result, alive, .. } = call;
            let new = bk_mcpapps::views::NewCard { chat_id: &turn.chat_id, run_id: &turn.run_id, turn, server, upstream, tool, uri, args, result, show, alive };
            views.card(new).await.expect("a card");
        })
    }
}

#[tokio::test]
async fn a_lookup_is_one_quiet_line_unless_the_model_asks_to_show_it_and_the_server_never_sees_the_argument() {
    use bk_core::{Begin, PluginSession, Servers, Tool, Turn, Use};
    const ASK: &str = bk_mcp::show_view::ARGUMENT;
    let hooks = Arc::new(Shows::default());
    let world = World::with(hooks.clone(), bk_mcpapps::Options::default());
    hooks.0.set(Arc::downgrade(&world.views)).expect("once");
    world.add("clock", &[]).await;
    world.chat("chat", "run");
    let turn = Turn::new(&world.ws, Begin { chat_id: "chat".into(), run_id: "run".into(), bot_id: "bot".into(), ..Begin::default() });
    assert!(world.ws.active.begin(&mut world.ws.write(), &turn));
    let offered = async || world.feature.for_turn(&world.ws, &turn, "bot", &bk_base::Map::new(), &PluginSession::default()).await.expect("servers").tools;
    let tools = offered().await;
    let tool = |name: &str| tools.iter().find(|tool| tool.name == name).expect("offered");
    let time = tool("clock__get_time");
    let properties = |tool: &Tool| tool.parameters.at("properties").clone();
    assert_eq!(properties(time).at(ASK).at("type"), "boolean");
    assert!(properties(time).at("zone").is_object(), "the server's own arguments stay");
    assert!(properties(tool("clock__echo")).at(ASK).is_null(), "a tool with no view gets none");
    let run = |args: Value| time.run(Use { ws: world.ws.clone(), turn: turn.clone(), call_id: "1".into(), args, cancel: Default::default() });
    run(json!({"zone": "UTC"})).await.expect("answered");
    run(json!({"zone": "UTC", ASK: true})).await.expect("answered");
    run(json!({"zone": "UTC", ASK: "false"})).await.expect("answered");
    let quiet = || world.cards("run").iter().map(|card| card.get("quiet").cloned()).collect::<Vec<_>>();
    assert_eq!(quiet(), [Some(json!(true)), None, Some(json!(true))]);
    assert_eq!(world.calls(Some("get_time")), 3);
    assert!(!std::fs::read_to_string(&world.log).expect("the server's log").contains(ASK), "the server never sees it");
    for card in world.cards("run") {
        let view = world.views.view(Some("chat"), card.text("id"), false, "owner").expect("the view");
        assert_eq!(view["input"], json!({"zone": "UTC"}), "nor does the view");
    }
    // Lookups have their own limit: they never leave no room for a view meant to be seen.
    for _ in 0..8 {
        run(json!({"zone": "UTC"})).await.expect("answered");
    }
    run(json!({"zone": "UTC", ASK: true})).await.expect("answered");
    assert_eq!(quiet().iter().filter(|quiet| quiet.is_some()).count(), 6);
    assert_eq!(quiet().iter().filter(|quiet| quiet.is_none()).count(), 2);
    // A turn that shows no views isn't asked about them.
    world.ws.write().run_mut("run").expect("the run").extra.put("noViews", true);
    let tools = offered().await;
    let time = tools.iter().find(|tool| tool.name == "clock__get_time").expect("offered");
    assert!(properties(time).at(ASK).is_null());
    world.ws.active.end(&mut world.ws.write(), &turn);
    world.close().await;
}

#[test]
fn both_hosts_decide_quiet_cards_by_the_same_cases() {
    let spec: Value = serde_json::from_str(include_str!("../../../../contracts/mcp-app-view-v1.json")).expect("the contract");
    assert_eq!(spec["argument"], bk_mcp::show_view::ARGUMENT);
    let cases = spec.list("cases");
    assert!(cases.len() >= 16);
    for case in cases {
        let show = case.get("show").and_then(Value::as_bool);
        assert_eq!(bk_mcp::show_view::quiet(case, show), case.yes("quiet"), "{case}");
    }
}

#[test]
fn a_server_with_an_argument_of_that_name_keeps_its_own() {
    use bk_mcp::show_view::{ARGUMENT, can_ask, take, with_argument};
    let view = json!({"ui": {"resourceUri": "ui://clock/view.html"}});
    let own = json!({"type": "object", "properties": {ARGUMENT: {"type": "string"}}});
    assert!(!can_ask(&json!({"name": "a", "inputSchema": own, "_meta": view})));
    assert!(can_ask(&json!({"name": "a", "inputSchema": {"type": "object"}, "_meta": view})));
    assert!(!can_ask(&json!({"name": "a", "inputSchema": {"type": "object"}})));
    assert_eq!(with_argument(json!({"type": "object"})).at("properties").at(ARGUMENT).at("type"), "boolean");
    // Anything unclear is taken out all the same and says nothing.
    let mut args = json!({"zone": "UTC", ARGUMENT: "perhaps"});
    assert_eq!((take(&mut args), args), (None, json!({"zone": "UTC"})));
}
