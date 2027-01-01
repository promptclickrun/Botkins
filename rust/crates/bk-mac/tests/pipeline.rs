//! What a bot's turn sees of iMessage and Mail: the tools it is offered, what asks the person, what
//! stops a loop and what a refusal says (ported from `desktop/test/mactools.test.mjs`). Every
//! program is a stand-in; nothing reads or sends anyone's messages or mail.

mod common;

use bk_base::{Json, Value, json};
use common::{Gate, Rec, world};

const BRIDGE: &str = r#"{"version":"0.21.1","sip":"disabled","basic_features":true,"advanced_features":true,"bridge_version":2,"selectors":{"sendReaction":true,"emojiTapbackMessage":true,"sendMessage":true,"urlPreviewMessage":false,"pollPayloadMessage":true,"pollVoteMessage":true,"editMessage":false,"editMessageItem":false,"editMessageItemTranslation":true,"retractMessagePart":true,"read":true,"typing":true}}"#;
const SIP_ON: &str = r#"{"version":"0.21.1","sip":"enabled","basic_features":true,"advanced_features":false}"#;
const READ: [&str; 4] = ["imessage_chats", "imessage_history", "imessage_search", "imessage_capabilities"];
const MAIL_READ: [&str; 3] = ["mail_mailboxes", "mail_search", "mail_read"];

fn levels(imessage: &str, mail: &str) -> String {
    json!({"imessage": imessage, "mail": mail}).to_string()
}

fn names(world: &common::World) -> Vec<String> {
    world.tools().iter().map(|tool| tool.name.clone()).collect()
}

fn texts(list: &[&str]) -> Vec<String> {
    list.iter().map(|name| (*name).to_owned()).collect()
}

#[tokio::test]
async fn the_tools_offered_follow_each_tools_level_and_nothing_when_both_are_off() {
    let offered = |imessage: &str, mail: &str| {
        names(&world(&levels(imessage, mail), "darwin", &[], SIP_ON)).into_iter().filter(|name| !name.starts_with("phone_")).collect::<Vec<_>>()
    };
    assert_eq!(offered("off", "off"), Vec::<String>::new());
    assert_eq!(offered("read", "off"), texts(&READ));
    assert_eq!(offered("interact", "off"), [texts(&READ), texts(&["imessage_send"])].concat());
    assert_eq!(offered("off", "read"), texts(&MAIL_READ));
    assert_eq!(offered("off", "interact"), [texts(&MAIL_READ), texts(&["mail_send", "mail_mark_read"])].concat());
    assert_eq!(offered("read", "interact"), [texts(&READ), texts(&MAIL_READ), texts(&["mail_send", "mail_mark_read"])].concat());
}

#[tokio::test]
async fn mac_background_reads_need_opt_in_per_app_and_stop_on_revocation() {
    use bk_base::JsonMut;
    let world = common::world_with(&levels("interact", "interact"), "darwin", &[], SIP_ON, |_, _, run| {
        run.extra.put("inbox", json!({"unattended":true}));
    });
    assert!(names(&world).is_empty());
    world.ws.write().settings_mut().put("backgroundSync", json!({"mac":{"mail":"allow"}}));
    assert_eq!(names(&world), texts(&MAIL_READ));
    let stale = world.tools();
    world.ws.write().settings_mut().object_mut("backgroundSync").object_mut("mac").put("imessage", "allow");
    world.mac.mac.set(&world.ws, &json!("mail"), &json!("off"), || {}).await.unwrap();
    world.mac.mac.set(&world.ws, &json!("mail"), &json!("read"), || {}).await.unwrap();
    assert_eq!(names(&world), texts(&READ));
    assert!(world.call_in(&stale, "mail_mailboxes", json!({})).await.unwrap_err().contains("background"));
    assert!(world.rec.calls.lock().is_empty());
}

#[tokio::test]
async fn a_tool_that_is_not_on_a_mac_gets_nothing_whatever_was_saved() {
    for platform in ["linux", "win32", "headless"] {
        let world = world(&levels("interact", "interact"), platform, &[], SIP_ON);
        assert!(names(&world).iter().all(|name| name.starts_with("phone_")), "{platform}");
        assert_eq!(world.mac.mac.summary(), json!({"available": false}));
    }
}

#[tokio::test]
async fn only_the_tools_that_send_or_change_anything_go_through_approval() {
    let world = world(&levels("interact", "interact"), "darwin", &[], SIP_ON);
    for name in ["imessage_send", "mail_send", "mail_mark_read"] {
        let tool = world.tool(name);
        assert!(!tool.skip_permission, "{name}");
        assert_eq!(tool.read_only, Some(false), "{name}");
        assert_eq!(tool.family, Some("mac"));
    }
    for name in READ.iter().chain(MAIL_READ.iter()) {
        let tool = world.tool(name);
        assert!(tool.skip_permission, "{name}");
        assert_eq!(tool.read_only, Some(true), "{name}");
    }
    assert!(world.tool("imessage_send").description.to_lowercase().contains("who"));
    assert!(world.tool("mail_send").description.to_lowercase().contains("who"));
    assert!(!names(&world).contains(&"imessage_react".to_owned()));
}

#[tokio::test]
async fn a_tool_called_at_a_level_that_does_not_allow_it_refuses_in_a_sentence() {
    let world = world(&levels("interact", "interact"), "darwin", &[], SIP_ON);
    let list = world.tools();
    use bk_base::JsonMut;
    world.ws.write().settings_mut().put("macTools", serde_json::from_str::<Value>(&levels("read", "read")).unwrap_or(Value::Null));
    let refused = world.call_in(&list, "imessage_send", json!({"chat_id": 1, "text": "hi"})).await.expect_err("read only");
    assert!(refused.contains("set to Read only") && refused.contains("Settings › MCP servers"), "{refused}");
    let refused = world.call_in(&list, "mail_send", json!({"to": ["a@example.com"], "subject": "s", "body": "b"})).await.expect_err("read only");
    assert!(refused.contains("Read only"), "{refused}");
    let refused = world.call_in(&list, "mail_mark_read", json!({"id": 1, "mailbox": "INBOX"})).await.expect_err("read only");
    assert!(refused.contains("Read only"), "{refused}");
    world.ws.write().settings_mut().put("macTools", serde_json::from_str::<Value>(&levels("off", "off")).unwrap_or(Value::Null));
    assert!(world.call_in(&list, "imessage_chats", json!({})).await.expect_err("off").contains("iMessage isn't switched on"));
    assert!(world.call_in(&list, "mail_mailboxes", json!({})).await.expect_err("off").contains("Mail isn't switched on"));
    assert!(world.rec.calls.lock().is_empty(), "no program was started");
}

#[tokio::test]
async fn a_tool_does_nothing_once_its_turn_has_ended() {
    let world = world(&levels("read", "off"), "darwin", &[], SIP_ON);
    world.turn.state().stopped = true;
    let refused = world.call("imessage_chats", json!({})).await.expect_err("ended");
    assert!(refused.contains("no longer active"), "{refused}");
    assert!(world.rec.calls.lock().is_empty());
}

#[tokio::test]
async fn a_tool_does_nothing_once_the_turn_is_no_longer_the_chats() {
    let world = world(&levels("read", "off"), "darwin", &[], SIP_ON);
    {
        let mut state = world.ws.write();
        world.ws.active.end(&mut state, &world.turn);
    }
    let refused = world.call("imessage_chats", json!({})).await.expect_err("not active");
    assert!(refused.contains("no longer active"), "{refused}");
    assert!(world.rec.calls.lock().is_empty());
}

#[tokio::test]
async fn a_tool_is_refused_by_the_scope_in_the_words_it_gives_and_never_starts_a_program() {
    let world = world(&levels("interact", "interact"), "darwin", &[], SIP_ON);
    *world.around.refuse.lock() = Some("Not in this routine.".into());
    assert_eq!(world.call("imessage_chats", json!({})).await.expect_err("scope"), "Not in this routine.");
    *world.around.refuse.lock() = Some(String::new());
    assert_eq!(world.call("mail_mailboxes", json!({})).await.expect_err("scope"), "Tool \"mail_mailboxes\" is not allowed in this turn.");
    assert!(world.rec.calls.lock().is_empty());
    assert_eq!(world.around.scoped.lock().clone(), ["imessage_chats:mac:true", "mail_mailboxes:mac:true"]);
}

#[tokio::test]
async fn imsg_is_started_with_an_argument_array_and_the_bots_text_arrives_intact() {
    let said = json!({"stdoutJson": [{"id": 1}]});
    let world = world(&levels("interact", "off"), "darwin", &[said.clone(), said.clone(), said], SIP_ON);
    let awkward = "He said \"hi\" & 'bye'\nsecond line; rm -rf / && $(echo hacked) `id` | cat > x <y *";
    let sent = world.call("imessage_send", json!({"chat_id": 7, "text": awkward})).await.expect("sent");
    assert_eq!(serde_json::from_str::<Value>(&sent).unwrap_or(Value::Null).at("sent"), &json!(true));
    // A message that starts with a dash is joined to its option so it can't be read as another option.
    world.call("imessage_send", json!({"chat_id": 7, "text": "-rf"})).await.expect("sent");
    world.call("imessage_send", json!({"to": "+15551234567", "text": "x"})).await.expect("sent");
    let asked = world.rec.asked();
    assert_eq!(asked[0], json!({"imsg": ["send", "--chat-id", "7", "--text", awkward, "--json"], "timeout": 60000}));
    assert_eq!(asked[1], json!({"imsg": ["send", "--chat-id", "7", "--text=-rf", "--json"], "timeout": 60000}));
    assert_eq!(asked[2], json!({"imsg": ["send", "--to", "+15551234567", "--text", "x", "--json"], "timeout": 60000}));
}

#[tokio::test]
async fn a_stopped_loop_of_sends_ends_after_five_in_one_reply_and_a_refused_one_costs_nothing() {
    let said = json!({"stdoutJson": [{"id": 1}]});
    let world = world(&levels("interact", "interact"), "darwin", &vec![said; 12], SIP_ON);
    let list = world.tools();
    // A call refused for what it asked does not use up the count.
    for _ in 0..3 {
        world.call_in(&list, "imessage_send", json!({"chat_id": 7, "text": ""})).await.expect_err("refused");
    }
    for i in 0..5 {
        world.call_in(&list, "imessage_send", json!({"chat_id": 7, "text": format!("hi {i}")})).await.unwrap_or_else(|error| panic!("{i}: {error}"));
    }
    let limit = "You have already sent or changed 5 things in this reply. Ask the person before doing more.";
    assert_eq!(world.call_in(&list, "imessage_send", json!({"chat_id": 7, "text": "one more"})).await.expect_err("too many"), limit);
    // The count is shared by every tool that sends or changes something for the turn's tool list.
    assert_eq!(world.call_in(&list, "mail_send", json!({"to": ["a@example.com"], "subject": "s", "body": "b"})).await.expect_err("too many"), limit);
    // Reading is not counted.
    assert!(world.call_in(&list, "mail_mailboxes", json!({})).await.is_ok());
    assert_eq!(world.rec.asked().len(), 6);
}

#[tokio::test]
async fn a_send_goes_only_when_the_person_or_a_standing_grant_allowed_it() {
    let said = json!({"stdoutJson": [{"id": 1}]});
    let world = world(&levels("interact", "interact"), "darwin", &vec![said; 4], BRIDGE);
    let gate =
        std::sync::Arc::new(Gate { answers: parking_lot::Mutex::new([json!({"allow": false}), json!({"allow": true})].into()), asked: Default::default() });
    world.ws.put_recipients(gate.clone());
    let refused = world.call("imessage_send", json!({"chat_id": 7, "text": "hi"})).await.expect_err("not allowed");
    assert_eq!(refused, "The person didn't allow sending this message.");
    assert!(world.rec.calls.lock().is_empty(), "nothing was started for a send nobody allowed");
    world.call("mail_send", json!({"to": ["a@example.com"], "subject": "Hi", "body": "Hello"})).await.expect("allowed");
    let asked = gate.asked.lock().clone();
    assert_eq!(asked.len(), 2);
    assert_eq!(asked[0].at("toolName"), &json!("imessage_send"));
    assert_eq!(asked[0].at("title"), &json!("Send iMessage?"));
    assert_eq!(asked[0].at("label"), &json!("iMessage / imessage_send"));
    assert_eq!(asked[0].at("toolArgs"), &json!({"chat_id": 7, "text": "hi"}));
    assert!(asked[0].has("preview"));
    assert_eq!(asked[1].at("title"), &json!("Send email via Mail?"));
    assert_eq!(asked[1].at("label"), &json!("Mail / mail_send"));
    // Mutations that are not sends keep their own approval and never ask a standing grant.
    gate.answers.lock().push_back(json!({"allow": false}));
    world.call("imessage_mark_read", json!({"chat_id": 7})).await.ok();
    assert_eq!(gate.asked.lock().len(), 2, "a mutation is not a send");
}

#[tokio::test]
async fn a_decision_made_before_the_tool_ran_is_used_once_and_a_mode_only_decision_is_asked_again() {
    let said = json!({"stdoutJson": [{"id": 1}]});
    let world = world(&levels("interact", "off"), "darwin", &vec![said; 4], SIP_ON);
    let gate = std::sync::Arc::new(Gate { answers: parking_lot::Mutex::new([json!({"allow": false})].into()), asked: Default::default() });
    world.ws.put_recipients(gate.clone());
    *world.around.prior.lock() = Some(json!({"allow": true}));
    world.call("imessage_send", json!({"chat_id": 7, "text": "hi"})).await.expect("decided before");
    assert!(gate.asked.lock().is_empty(), "the earlier decision is the answer");
    *world.around.prior.lock() = Some(json!({"allow": true, "byMode": true}));
    let refused = world.call("imessage_send", json!({"chat_id": 7, "text": "hi again"})).await.expect_err("asked again");
    assert_eq!(refused, "The person didn't allow sending this message.");
    assert_eq!(gate.asked.lock().len(), 1);
}

#[tokio::test]
async fn the_phone_side_lists_nothing_while_the_link_is_not_up() {
    let world = world(&levels("off", "off"), "darwin", &[], SIP_ON);
    assert!(world.tools().is_empty());
    assert_eq!(world.mac.phone.summary(), json!({"tools": 0, "readOnly": 0}));
    let _ = Rec::with(&[]);
}

use bk_core::{Turn, Use, Workspace};
use std::sync::Arc;

/// The instruction or grant changes while the recipient prompt is on screen.
/// Even a late yes cannot let the old send through.
enum DuringConsent {
    Correct,
    Stop,
    Revoke(Arc<common::Stub>),
}

impl bk_core::Recipients for DuringConsent {
    fn decide(&self, _ws: &Arc<Workspace>, turn: &Arc<Turn>, _request: &Value) -> Option<bk_core::BoxFuture<bk_base::Result<Value>>> {
        let correct = matches!(self, Self::Correct);
        match self {
            Self::Revoke(scope) => *scope.refuse.lock() = Some("Grant withdrawn".into()),
            Self::Stop => turn.cancel.cancel(),
            Self::Correct => {}
        }
        let rules = turn.instructions();
        Some(Box::pin(async move {
            if correct {
                let _permit = rules.order.lock().await;
                rules.advance();
            }
            Ok(json!({"allow":true}))
        }))
    }
}

#[tokio::test]
async fn late_recipient_consent_cannot_overrule_a_correction_stop_or_revocation() {
    for change in ["draft only", "stop", "revoke"] {
        let world = world(&levels("interact", "interact"), "darwin", &[json!({"stdoutJson":[{"id":1}]})], BRIDGE);
        world.ws.put_recipients(Arc::new(match change {
            "stop" => DuringConsent::Stop,
            "revoke" => DuringConsent::Revoke(world.around.clone()),
            _ => DuringConsent::Correct,
        }));
        let result = world.call("imessage_send", json!({"chat_id":7,"text":"Hi"})).await;
        assert!(world.rec.calls.lock().is_empty(), "{change} should stop dispatch");
        assert!(result.is_err(), "{change} must not be reported as a send");
        assert!(!world.turn.instructions().operations.unsettled());
    }
}

#[tokio::test]
async fn a_different_provider_id_or_incidental_argument_cannot_resend_the_same_message() {
    for (name, first, again) in [
        ("imessage_send", json!({"to":" +15551234567 ","text":"Hi"}), json!({"to":"+15551234567","text":"Hi","ignored":true})),
        ("mail_send", json!({"to":["a@example.com"],"subject":"Hi","body":"Hello"}), json!({"to":["a@example.com"],"cc":[],"subject":"Hi","body":"Hello"})),
    ] {
        let world = world(&levels("interact", "interact"), "darwin", &vec![json!({"stdoutJson":[{"id":1}]}); 4], BRIDGE);
        world.call(name, first).await.expect("first send");
        let result = world
            .tool(name)
            .run(Use { ws: world.ws.clone(), turn: world.turn.clone(), call_id: "different".into(), args: again, cancel: Default::default() })
            .await;
        assert_eq!(world.rec.calls.lock().len(), 1, "{name} launched twice");
        assert!(result.is_err_and(|e| e.code() == Some("CHECK_EFFECT")));
    }
}

#[tokio::test]
async fn a_refused_send_can_be_requested_again_but_a_timed_out_send_is_not_replayed() {
    let world = world(&levels("interact", "off"), "darwin", &[json!({"timedOut":true})], BRIDGE);
    let gate = Arc::new(Gate { answers: parking_lot::Mutex::new([json!({"allow":false}), json!({"allow":true})].into()), asked: Default::default() });
    world.ws.put_recipients(gate.clone());
    let args = json!({"chat_id":7,"text":"Hi"});
    world.call("imessage_send", args.clone()).await.expect_err("refused");
    assert!(world.rec.calls.lock().is_empty());
    world.call("imessage_send", args.clone()).await.expect_err("lost answer");
    let repeated = world
        .tool("imessage_send")
        .run(Use { ws: world.ws.clone(), turn: world.turn.clone(), call_id: "different".into(), args, cancel: Default::default() })
        .await;
    assert!(repeated.is_err_and(|e| e.code() == Some("CHECK_EFFECT")));
    assert_eq!(gate.asked.lock().len(), 2, "do not ask to repeat an uncertain effect");
    assert_eq!(world.rec.calls.lock().len(), 1);
}

#[tokio::test]
async fn changing_the_request_during_a_bridge_lookup_blocks_the_actual_send() {
    use bk_mac::launch::{Launcher, Run};
    use tokio::sync::Notify;

    #[derive(Default)]
    struct Lookup {
        started: Arc<Notify>,
        answered: Arc<Notify>,
    }
    impl Launcher for Lookup {
        fn launch(&self, _file: &str, args: &[String], _timeout: std::time::Duration) -> bk_core::BoxFuture<Run> {
            assert_eq!(args[0], "group", "the only command allowed is a chat lookup");
            let answer = self.answered.clone();
            self.started.notify_one();
            Box::pin(async move {
                answer.notified().await;
                Run::ok(r#"[{"guid":"chat-7"}]"#)
            })
        }
    }
    let lookup = Arc::new(Lookup::default());
    let world = common::world_with(&levels("interact", "off"), "darwin", &[], BRIDGE, |options, _, _| options.mac.launcher = lookup.clone());
    let request = world.call("imessage_send_rich", json!({"chat_id":7,"text":"Hi","subject":"A subject"}));
    let change = async {
        lookup.started.notified().await;
        let rules = world.turn.instructions();
        let _order = rules.order.lock().await;
        rules.advance();
        lookup.answered.notify_one();
    };
    let (answer, ()) = tokio::time::timeout(std::time::Duration::from_secs(10), async { tokio::join!(request, change) }).await.expect("bridge lookup");
    assert!(answer.is_err());
    assert!(!world.turn.instructions().operations.unsettled());
}
