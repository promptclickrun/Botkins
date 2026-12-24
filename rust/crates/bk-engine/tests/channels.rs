//! Channels: who answers in one, bots that wake each other, what an edit keeps, and stopping one
//! message of a chat.

mod common;

use std::{collections::HashMap, sync::Arc};

use bk_base::{Json, Value, json};
use bk_core::Workspace;
use bk_proto::session::call;
use bk_state::{Bot, Chat};
use common::{Host, Play, Scripted, cut_off, open, pairs, says, start};
use parking_lot::Mutex;
use tokio::sync::Semaphore;

/// Each bot says its next line, and "ok" once it has none left.
fn lines(of: &[(&'static str, &[&'static str])]) -> impl Fn(&str, &str) -> Play + Send + Sync + 'static {
    let left: Mutex<HashMap<&'static str, Vec<&'static str>>> =
        Mutex::new(of.iter().map(|(bot, lines)| (*bot, lines.iter().rev().copied().collect())).collect());
    move |session, _| {
        let bot = session.rsplit('-').next().unwrap_or_default().to_owned();
        says(left.lock().get_mut(bot.as_str()).and_then(Vec::pop).unwrap_or("ok"))
    }
}

async fn channel(host: &Host, bots: Value, title: &str, purpose: &str) -> String {
    host.call("owner", "createTopicChannel", json!([bots, title, purpose])).await.unwrap().as_str().unwrap().to_owned()
}

/// Which bots replied in a chat, in order.
fn replies(ws: &Workspace, chat: &str) -> Vec<String> {
    let state = ws.read();
    let messages = &state.chat(chat).unwrap().messages;
    messages.iter().filter(|message| message.role == "assistant").filter_map(|message| message.bot_id.clone()).collect()
}

fn called(host: &Host, sent: &bk_core::Sent) -> Vec<(String, String, String)> {
    let word = |call: &Value, key: &str| call.text(key).unwrap_or_default().to_owned();
    host.run(sent).extra.list("calls").iter().map(|call| (word(call, "botId"), word(call, "fromBotId"), word(call, "status"))).collect()
}

fn triple(bot: &str, from: &str, status: &str) -> (String, String, String) {
    (bot.into(), from.into(), status.into())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bot_that_names_another_wakes_it_and_it_can_answer_back() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(
        folder.path(),
        &[],
        lines(&[("ada", &["@Bo can you check the price? Not me, @Ada, and `@Bo` in code calls nobody.", "Settled."]), ("bo", &["It is $40. @Ada your call."])]),
    );
    let id = channel(&host, json!(["ada", "bo"]), "Plans", "Set the prices").await;
    let sent = host.send(&id, "What should we charge?");
    sent.clone().finished().await.unwrap();
    assert_eq!(replies(&host.ws, &id), ["ada", "bo", "ada"]);
    assert_eq!(host.run(&sent).extra.at("speakers"), &json!(["ada", "bo", "ada"]));
    assert_eq!(called(&host, &sent), [triple("bo", "ada", "done"), triple("ada", "bo", "done")]);
    let run = host.run(&sent);
    let ids: Vec<&str> = run.extra.list("calls").iter().filter_map(|call| call.text("id")).collect();
    assert!(ids.len() == 2 && ids[0] != ids[1], "{ids:?}");
    let told = host.harness.called(call::OPEN)[0].at("spec").to_string();
    assert!(told.contains("in a persistent channel. The Lead is Ada.") && told.contains("Set the prices"), "{told}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bots_that_keep_calling_each_other_end_at_the_limit() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &[], |session, _| says(if session.ends_with("ada") { "@Bo again" } else { "@Ada again" }));
    host.ws.write().add_chat(Chat { id: "g".into(), bot_id: "ada".into(), bot_ids: Some(vec!["ada".into(), "bo".into()]), time: 1, ..Chat::default() });
    let sent = host.send("g", "@Ada start");
    sent.clone().finished().await.unwrap();
    assert_eq!(replies(&host.ws, "g").len(), bk_talk::groups::GROUP_REPLY_MAX);
    assert_eq!(host.run(&sent).status, "Completed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_in_the_middle_goes_on_with_the_woken_bots_second_turn() {
    let (folder, after) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let never = Arc::new(Semaphore::new(0));
    let first = start(folder.path(), &[], move |session, prompt| match session {
        bo if bo.ends_with("bo") => says("@Ada done."),
        _ if prompt.contains("Bo: @Ada done.") => says("never").when(&never),
        _ => says("@Bo check this."),
    });
    let id = channel(&first, json!(["ada", "bo"]), "Plans", "").await;
    first.send(&id, "Go");
    first.until("the third turn", |host| host.harness.prompts().len() == 3).await;
    first.ws.store().flush().await.unwrap();
    cut_off(&first, after.path());

    let second = open(after.path(), &Scripted::new(|_, _| says("Thanks.")));
    assert_eq!(second.engine.resume(&second.ws), 1);
    second.quiet().await;
    assert_eq!(replies(&second.ws, &id), ["ada", "bo", "ada"]);
    assert_eq!(second.said(&id).last(), Some(&("assistant".to_owned(), "Thanks.".to_owned())));
    assert_eq!(second.harness.prompts().len(), 1, "the turns that were answered aren't asked again");
    assert!(second.ws.read().runs().iter().all(|run| run.status == "Completed"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_edit_is_checked_as_a_whole_and_keeps_who_stays() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &[], |_, _| says("Done."));
    {
        let mut state = host.ws.write();
        for (id, hidden) in [("cy", None), ("gone", Some(true))] {
            state.bots_mut().push(Bot { id: id.into(), name: id.into(), hidden, ..Bot::default() });
        }
    }
    let id = channel(&host, json!(["ada"]), "  Shop  ", " Prepare to open ").await;
    let was = host.chat(&id);
    assert_eq!((was.text("title"), was.at("topicChannel"), was.at("titleSet")), (Some("Shop"), &json!({"purpose": "Prepare to open"}), &json!(true)));
    for (bots, title, purpose, why) in [
        (json!(["ada", "gone"]), "New", "", "Choose agents that are available"),
        (json!(["ada", "nobody"]), "New", "", "Unknown bot"),
        (json!([]), "New", "", "1 to 6"),
        (json!(["ada", "ada"]), "New", "", "once"),
        (json!(["ada"]), "  ", "", "name"),
        (json!(["ada"]), "New", &*"x".repeat(501), "500"),
    ] {
        let refused = host.call("owner", "updateTopicChannel", json!([id, bots, title, purpose])).await.unwrap_err();
        assert!(refused.message().contains(why), "{why}: {refused}");
    }
    assert_eq!(host.chat(&id), was);

    // The Lead changes, and the bot that stays goes on with its session.
    host.send(&id, "What should we do?").finished().await.unwrap();
    let ada = host.chat(&id).at("members").at("ada").clone();
    host.call("owner", "updateTopicChannel", json!([id, ["bo", "ada"], "Bike shop", ""])).await.unwrap();
    let now = host.chat(&id);
    assert_eq!((now.text("botId"), now.at("members").at("ada")), (Some("bo"), &ada));
    host.send(&id, "What else?").finished().await.unwrap();
    assert_eq!(replies(&host.ws, &id), ["ada", "bo"]);
    // A bot that leaves takes its session along, and one that comes back begins anew.
    host.call("owner", "updateTopicChannel", json!([id, ["bo"], "Bike shop", ""])).await.unwrap();
    let session = |host: &Host| host.chat(&id).at("members").at("ada").text("sessionId").map(str::to_owned);
    assert_eq!(session(&host), None);
    host.call("owner", "updateTopicChannel", json!([id, ["bo", "ada"], "Bike shop", ""])).await.unwrap();
    let anew = session(&host).expect("a session of its own");
    assert!(anew.ends_with("-ada") && anew != format!("{id}-ada"), "{anew}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_busy_channel_takes_no_edit_and_its_waiting_messages_reach_their_own_bots() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let waits = gate.clone();
    let host = start(folder.path(), &[], move |_, prompt| if prompt.contains("Start now.") { says("Done.").when(&waits) } else { says("Done.") });
    let id = channel(&host, json!(["ada", "bo"]), "Plans", "").await;
    host.send(&id, "Start now.");
    host.until("the first turn", |host| host.harness.prompts().len() == 1).await;
    let refused = host.call("owner", "updateTopicChannel", json!([id, ["bo"], "New", ""])).await.unwrap_err();
    assert!(refused.message().starts_with("Finish the reply"), "{refused}");
    host.send_with(&id, "@Bo research this", json!({"delivery": "queue"}));
    host.send_with(&id, "@Ada check it", json!({"delivery": "queue"}));
    gate.add_permits(8);
    host.quiet().await;
    // Two messages of one person for two bots aren't put together.
    assert_eq!(replies(&host.ws, &id), ["ada", "bo", "ada"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_ends_the_message_it_names_and_no_other() {
    let folder = tempfile::tempdir().unwrap();
    let never = Arc::new(Semaphore::new(0));
    let waits = never.clone();
    let host = start(folder.path(), &["c"], move |_, prompt| if prompt.contains("again") { says("Here.") } else { says("never").when(&waits) });
    let stop = |id: &'static str| host.call("owner", "stop", json!(["c", {"clientMessageId": id}]));
    host.send_with("c", "first", json!({"clientMessageId": "one"}));
    host.send_with("c", "second", json!({"clientMessageId": "two", "delivery": "queue"}));
    for other in ["", "nobody"] {
        assert_eq!(stop(other).await.unwrap(), json!(false), "{other}");
    }
    assert_eq!(stop("two").await.unwrap(), json!("unqueued"));
    assert!(host.ws.active.get("c").is_some(), "the first goes on");
    assert_eq!(stop("one").await.unwrap(), json!(true));
    host.quiet().await;
    // Its id stops nothing that came after it.
    host.send_with("c", "again", json!({"clientMessageId": "three"})).finished().await.unwrap();
    assert_eq!(stop("one").await.unwrap(), json!(false));
    assert_eq!(host.said("c"), pairs(&[("user", "first"), ("user", "again"), ("assistant", "Here.")]));
}
