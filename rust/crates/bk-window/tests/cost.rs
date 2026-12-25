//! What a change costs: a workspace with 300 chats of 500 messages, a window that shows it, and the
//! bytes that are written for one new word, one new message and one setting.
//!
//! This is the only test of this file, and must stay so: `ser::written` counts for the whole process, so
//! another test that sends something in the same moment would be counted too. Others go to `steps.rs`.

mod common;

use std::sync::Arc;

use bk_base::json;
use bk_proto::shell::Seen;
use bk_state::Message;
use bk_window::{Bare, Sink, ser};
use common::Event;

const CHATS: usize = 300;
const MESSAGES: usize = 500;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_change_costs_what_it_touches() {
    let world = common::world(CHATS, MESSAGES, Arc::new(Bare), |_| {});
    world.windows.seen(Seen { open: true, visible: true, focused: true, ..Seen::default() });
    let windows = world.windows.clone();
    let sink: Arc<dyn Sink> = world.sink.clone();
    tokio::spawn(async move { windows.run(sink).await });

    // The first state is whole.
    let mut count = world.sink.next(0).await;
    let whole_bytes = match &world.sink.events.lock()[count - 1] {
        Event::State { patch, bytes } => {
            assert_eq!(patch.base, 0);
            assert_eq!(patch.lists["chats"]["items"].as_array().map(Vec::len), Some(CHATS));
            *bytes
        }
        other => panic!("{other:?}"),
    };

    // One new message in one chat: that chat, and the list of ids.
    {
        let mut state = world.ws.write();
        state.chat_mut("chat-7").expect("chat").messages.push(Message::new("user", "one more", 9_999));
    }
    count = world.sink.next(count).await;
    let message_bytes = match &world.sink.events.lock()[count - 1] {
        Event::State { patch, bytes } => {
            assert_ne!(patch.base, 0);
            assert!(patch.set.is_empty(), "no field changed: {:?}", patch.set.keys().collect::<Vec<_>>());
            assert_eq!(patch.lists["chats"]["items"].as_array().map(Vec::len), Some(1));
            assert_eq!(patch.lists["chats"]["items"][0]["id"], "chat-7");
            *bytes
        }
        other => panic!("{other:?}"),
    };

    // One setting: that field, and nothing else.
    {
        let mut state = world.ws.write();
        state.settings_mut()["theme"] = json!("dark");
    }
    count = world.sink.next(count).await;
    let setting_bytes = match &world.sink.events.lock()[count - 1] {
        Event::State { patch, bytes } => {
            assert!(patch.set.contains_key("settings"));
            assert!(patch.lists.is_empty(), "no list changed");
            *bytes
        }
        other => panic!("{other:?}"),
    };

    // A reply begins (the set of replies changes: a state), then grows by a word (a step of the live parts).
    *world.stream.lock() = "Hello".into();
    world.ws.mark("stream");
    count = world.sink.next(count).await;
    *world.stream.lock() = "Hello brave".into();
    world.ws.mark("stream");
    count = world.sink.next(count).await;
    let first_word_bytes = match &world.sink.events.lock()[count - 1] {
        Event::Hot { bytes, message } => {
            assert!(message.to_string().contains("brave"), "{message}");
            *bytes
        }
        other => panic!("a word is a step of the live parts: {other:?}"),
    };
    let before = ser::written();
    *world.stream.lock() = "Hello brave new".into();
    world.ws.mark("stream");
    count = world.sink.next(count).await;
    let word_bytes = match &world.sink.events.lock()[count - 1] {
        Event::Hot { bytes, .. } => *bytes,
        other => panic!("{other:?}"),
    };
    // What the sink wrote for it is all that was written for it.
    assert_eq!(ser::written() - before, word_bytes);
    println!("COST whole={whole_bytes} message={message_bytes} setting={setting_bytes} word={word_bytes} first_word={first_word_bytes}");

    // The whole state is hundreds of times what a word, a setting or a message costs.
    assert!(word_bytes < 600, "a word costs the word: {word_bytes}");
    assert!(setting_bytes < 20_000, "a setting costs its field and the ids: {setting_bytes}");
    assert!(message_bytes < 200_000, "a message costs its chat: {message_bytes}");
    assert!(whole_bytes > 100 * setting_bytes.max(word_bytes));
}
