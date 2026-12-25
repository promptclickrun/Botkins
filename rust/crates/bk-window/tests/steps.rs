//! What a window is sent and when: only what changed, only while somebody looks, and at rest only now and then.

mod common;

use std::{sync::Arc, time::Duration};

use bk_base::json;
use bk_proto::shell::Seen;
use bk_state::Message;
use bk_window::{Bare, Sink};
use common::Event;

fn world(chats: usize, messages: usize) -> common::World {
    common::world(chats, messages, Arc::new(Bare), |_| {})
}

#[tokio::test]
async fn detail_panels_can_read_an_older_turn_without_receiving_the_others() {
    let world = world(2, 520);
    {
        let mut state = world.ws.write();
        let chat = state.chat_mut("chat-0").unwrap();
        for at in [23, 25, 27] {
            let message = chat.messages.get_mut(at).unwrap();
            message.run_id = Some("garden".into());
            message.interim = Some(at < 27);
        }
        chat.messages.get_mut(28).unwrap().extra.insert("projectCard".into(), json!({"title":"Tomatoes"}));
    }
    let cancel = tokio_util::sync::CancellationToken::new();
    for (select, expected) in [("updates", vec![23, 25]), ("reply", vec![27]), ("recent", vec![116, 117, 118, 119]), ("cards", vec![28])] {
        let page = world
            .windows
            .call("main", "artifactMessagePage", vec![json!("chat-0"), json!(0), json!({"before":120,"run":"garden","select":select,"fork":""})], &cancel)
            .await
            .unwrap()
            .into_json();
        let rows = page["messages"].as_array().unwrap();
        assert_eq!(rows.iter().map(|m| m["at"].as_i64().unwrap()).collect::<Vec<_>>(), expected);
        if select == "cards" {
            assert_eq!(rows[0]["projectCard"]["title"], "Tomatoes");
            assert!(rows[0].get("text").is_none());
        }
    }
    let stale =
        world.windows.call("main", "artifactMessagePage", vec![json!("chat-0"), json!(0), json!({"before":120,"select":"recent","fork":"old"})], &cancel).await;
    assert!(stale.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_is_made_while_no_window_is_visible_and_nothing_while_nothing_changed() {
    let world = world(5, 5);
    let windows = world.windows.clone();
    let sink: Arc<dyn Sink> = world.sink.clone();
    tokio::spawn(async move { windows.run(sink).await });
    // Hidden: changes are noticed and nothing is sent.
    {
        let mut state = world.ws.write();
        state.settings_mut()["theme"] = json!("dark");
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(world.sink.events.lock().is_empty(), "nothing is sent while no window is visible");
    // Shown: the state, as a whole one, with what changed meanwhile.
    world.windows.seen(Seen { open: true, visible: true, focused: true, ..Seen::default() });
    let count = world.sink.next(0).await;
    match &world.sink.events.lock()[count - 1] {
        Event::State { patch, .. } => {
            assert_eq!(patch.base, 0);
            assert_eq!(patch.set["settings"]["theme"], "dark");
        }
        other => panic!("{other:?}"),
    }
    // A mark that changes nothing sends nothing.
    world.ws.mark("settings");
    world.ws.mark("chats");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(world.sink.events.lock().len(), count, "nothing changed, so nothing is sent");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_state_is_sent_again_as_a_whole_one() {
    let world = world(3, 3);
    world.windows.seen(Seen { open: true, visible: true, focused: true, ..Seen::default() });
    let windows = world.windows.clone();
    let sink: Arc<dyn Sink> = world.sink.clone();
    tokio::spawn(async move { windows.run(sink).await });
    let count = world.sink.next(0).await;
    *world.sink.refuse_once.lock() = true;
    {
        let mut state = world.ws.write();
        state.settings_mut()["theme"] = json!("light");
    }
    let count = world.sink.next(count).await;
    match &world.sink.events.lock()[count - 1] {
        Event::State { patch, .. } => {
            assert_eq!(patch.base, 0, "the shell held nothing, so what follows is whole");
            assert_eq!(patch.set["settings"]["theme"], "light");
        }
        other => panic!("{other:?}"),
    }
    let whole = world.windows.whole().await.expect("whole");
    assert!(whole > 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_closed_chat_has_only_its_preview_and_only_the_open_tail_gets_edits() {
    use bk_base::Json;
    let world = world(3, 500);
    world.windows.seen(Seen { open: true, visible: true, focused: true, ..Seen::default() });
    let windows = world.windows.clone();
    let sink: Arc<dyn Sink> = world.sink.clone();
    tokio::spawn(async move { windows.run(sink).await });
    let mut count = world.sink.next(0).await;
    let list = |count: usize| {
        let events = world.sink.events.lock();
        let Event::State { patch, .. } = &events[count - 1] else { panic!("not a state") };
        patch.lists["chats"].clone()
    };
    let reset = list(count);
    for chat in reset.list("items") {
        assert_eq!(chat.list("messages").len(), 1);
        assert_eq!(chat["loaded"]["from"], 499);
    }
    let cancel = tokio_util::sync::CancellationToken::new();
    world.windows.call("main", "viewing", vec![json!("chat-1")], &cancel).await.unwrap();
    count = world.sink.next(count).await;
    let opened = list(count);
    assert_eq!(opened.list("items").len(), 1);
    let chat = &opened["items"][0];
    assert!(chat["loaded"]["open"] == true);
    assert!(chat.list("messages").len() <= 100);
    assert!(!opened.has("order"));
    {
        let mut state = world.ws.write();
        let chat = state.chat_mut("chat-1").unwrap();
        chat.messages.last_mut().unwrap().text = Some("corrected".into());
        chat.messages.push(Message::new("user", "next", 5000));
    }
    count = world.sink.next(count).await;
    let edited = list(count);
    let one = &edited["items"][0];
    assert!(!one.has("messages") && !edited.has("order"));
    assert_eq!(one["edits"][0]["at"], 499);
    assert_eq!(one["edits"][1]["at"], 500);
    assert_eq!(one["edits"][1]["message"]["text"], "next");
    assert!(edited.to_string().len() < 1024);
    world.ws.write().chat_mut("chat-2").unwrap().messages.push(Message::new("user", "background", 5000));
    count = world.sink.next(count).await;
    let background = list(count);
    assert!(!background["items"][0].has("edits"));
    assert_eq!(background["items"][0].list("messages").len(), 1);
}

/// A dock at rest is on the screen all day: it hears of changes at most every two seconds, and of the next one at once when it opens.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_dock_at_rest_hears_slowly_and_an_open_one_at_once() {
    let world = world(3, 2);
    let resting = Seen { visible: true, resting: true, ..Seen::default() };
    world.windows.seen(resting);
    let windows = world.windows.clone();
    let sink: Arc<dyn Sink> = world.sink.clone();
    tokio::spawn(async move { windows.run(sink).await });
    let first = world.sink.next(0).await;
    let say = |text: &str| world.ws.write().chat_mut("chat-2").unwrap().messages.push(Message::new("user", text, 5000));
    let begun = std::time::Instant::now();
    for n in 0..30 {
        say(&format!("change {n}"));
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(begun.elapsed().as_millis() < 1900, "the test itself was slow");
    assert_eq!(world.sink.events.lock().len(), first, "thirty changes in a second and a half, and none of them sent yet");
    // Nobody looks at the chat that was open last.
    assert_eq!(world.windows.visible_chat(), None);
    // It opens: what it missed is there now, not at the end of the two seconds.
    let opened = std::time::Instant::now();
    world.windows.seen(Seen { resting: false, ..resting });
    world.sink.next(first).await;
    assert!(opened.elapsed().as_millis() < 300, "{:?}", opened.elapsed());
    // Left at rest again, the changes come together.
    let before = world.sink.events.lock().len();
    world.windows.seen(resting);
    say("one more");
    world.sink.next(before).await;
    assert!(world.sink.events.lock().len() <= before + 2);
}
