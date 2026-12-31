//! Synthetic imsg RPC. No process, account or Messages database is needed for the send tests.
mod common;

use std::time::Duration;

use bk_base::{Json, Value, json};
use bk_channels::{
    adapters::imessage::run_imsg_send,
    imsg::{Imsg, Run, parse_imsg_status},
};
use bk_core::BoxFuture;
use parking_lot::Mutex;

#[derive(Default)]
struct Bridge {
    scenario: &'static str,
    attempts: Mutex<Vec<String>>,
    reads: Mutex<Vec<String>>,
    commands: Mutex<Vec<Vec<String>>>,
}

fn advanced() -> Value {
    parse_imsg_status(
        r#"{"advanced_features":true,"sip":"disabled","selectors":{"clientMessageGuidReservation":true,"sendMessage":true,"typing":true},"rpc_methods":["send.tracked","message.send_status"]}"#,
    )
}

impl Imsg for Bridge {
    fn find(&self) -> Option<String> {
        Some("/bin/sleep".into())
    }

    fn launch(&self, _: &str, args: Vec<String>, _: Duration) -> BoxFuture<Run> {
        let basic = args[0] == "send";
        self.commands.lock().push(args);
        if basic && self.scenario == "stall" {
            return Box::pin(std::future::pending());
        }
        Box::pin(async { Run::default() })
    }

    fn rpc(&self, _: &str, request: Value, _: Duration) -> BoxFuture<Run> {
        let params = request.at("params");
        let mut response = json!({"jsonrpc":"2.0","id":1});
        if request.text("method") == Some("message.send_status") {
            let guid = params.text("guid").unwrap();
            self.reads.lock().push(guid.to_owned());
            let state = match self.scenario {
                "failed" | "pending" | "sent" => self.scenario,
                "lost" => "pending",
                "late" if self.reads.lock().len() == 1 => "sent",
                _ => "delivered",
            };
            let returned = if self.scenario == "wrong" { "unrelated" } else { guid };
            response["result"] = json!({"ok":true,"guid":returned,"send_state":state});
        } else {
            assert_eq!(params.text("transport"), Some("bridge"));
            assert_eq!(params.at("chat_id"), 42);
            let guid = params.text("attempt_id").unwrap_or("untracked");
            if self.scenario == "legacy" {
                assert_eq!(request.text("method"), Some("send"));
                assert_eq!(guid, "untracked");
            } else {
                assert_eq!(request.text("method"), Some("send.tracked"));
                assert!(bk_base::is_uuid(guid));
            }
            let mut attempts = self.attempts.lock();
            attempts.push(guid.into());
            match self.scenario {
                "lost" | "ambiguous" => response["error"] = json!({"code":-32001,"data":{"retry_safe":false,"disposition":"may_have_completed"}}),
                "safe" if attempts.len() == 1 => response["error"] = json!({"code":-32603,"data":{"retry_safe":true,"disposition":"not_started"}}),
                "denied" => {
                    response["error"] = json!({"code":-32603,"data":{"detail":"Full Disk Access denied","disposition":"not_started","retry_safe":true}})
                }
                "stall" => return Box::pin(std::future::pending()),
                _ => response["result"] = json!({"ok":true,"transport":"bridge","guid":guid,"attempt_id":guid}),
            }
        }
        Box::pin(async move { Run { stdout: format!("{response}\n{response}\n"), ..Run::default() } })
    }
}

#[tokio::test(start_paused = true)]
async fn only_explicit_pre_dispatch_failure_retries_and_reuses_the_id() {
    for scenario in ["safe", "ambiguous", "late", "lost", "denied", "sent", "failed", "pending", "wrong", "legacy"] {
        let bridge = Bridge { scenario, ..Default::default() };
        let mut status = advanced();
        if scenario == "legacy" {
            status["trackedSend"] = json!(false);
        }
        let result = run_imsg_send("42", "synthetic", &bridge, &status, Duration::from_secs(2), "").await;
        let attempts = bridge.attempts.lock().clone();
        let reads = bridge.reads.lock().clone();
        eprintln!("{scenario}: {} dispatch calls, {} reads, {result:?}", attempts.len(), reads.len());
        assert_eq!(attempts.len(), if scenario == "safe" { 2 } else { 1 });
        assert!(attempts.iter().chain(&reads).all(|id| id == &attempts[0]));
        assert!(bridge.commands.lock().is_empty());
        match scenario {
            "safe" | "ambiguous" | "legacy" | "late" => assert!(result.unwrap().delivered),
            "sent" => assert!(!result.unwrap().delivered),
            "denied" => {
                assert_eq!(result.unwrap_err().code(), Some("full_disk"));
                assert!(reads.is_empty());
            }
            "failed" => assert!(result.unwrap_err().message().contains("failed")),
            "lost" => assert!(result.unwrap_err().message().contains("unknown")),
            _ => assert!(result.unwrap_err().message().contains("pending")),
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_basic_timeout_has_no_receipt_and_is_not_a_permission_denial() {
    let bridge = Bridge { scenario: "stall", ..Default::default() };
    let result = run_imsg_send("42", "synthetic", &bridge, &json!({"tier":"basic"}), Duration::from_secs(2), "").await;
    assert!(result.unwrap_err().message().contains("unknown"));
    assert_eq!(bridge.commands.lock().len(), 1);
    assert!(bridge.attempts.lock().is_empty());
}

#[cfg(unix)]
mod channel {
    use super::*;
    use bk_channels::{
        adapter::{Adapter, Event},
        adapters::imessage::{IMessage, Options},
        imsg::ImsgStatusCache,
    };
    use bk_state::Message;
    use common::world::World;
    use std::sync::Arc;

    fn boot(bridge: &Arc<Bridge>, dir: tempfile::TempDir) -> World {
        World::on(dir, |ports| {
            let fake = bridge.clone();
            ports.adapters.retain(|(kind, _)| kind != "imessage");
            ports.adapters.push((
                "imessage".into(),
                Arc::new(move |_, node| {
                    let options = Options { watch_args: vec!["60".into()], status: Some(ImsgStatusCache::fixed(advanced())), ..Options::with(fake.clone()) };
                    Arc::new(IMessage::new(options, node)) as Arc<dyn Adapter>
                }),
            ));
        })
    }

    async fn until(done: impl Fn() -> bool) {
        tokio::time::timeout(Duration::from_secs(3), async {
            while !done() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    async fn add(world: &World) -> String {
        world.settle().await;
        let added = world.manager.add(&world.ws, &json!({"kind":"imessage","botId":"bot_a","policy":{"dm":"open"}})).await.unwrap();
        added.text("id").unwrap().into()
    }

    async fn incoming(world: &World, id: &str) -> String {
        let event = Event::new(json!({"conversationId":"42","sender":{"id":"fixture"},"text":"hello","isDirect":true}));
        world.manager.handle_inbound(id, event).await.unwrap().chat_id.unwrap()
    }

    fn finish(world: &World, chat: String) -> (String, String) {
        let run = world.engine.runs.lock()[&chat].clone();
        {
            let mut state = world.ws.write();
            state.chat_mut(&chat).unwrap().messages.push(Message {
                role: "assistant".into(),
                text: Some("same".into()),
                run_id: Some(run.clone()),
                ..Default::default()
            });
            state.run_mut(&run).unwrap().status = "Completed".into();
        }
        world.ws.tell(bk_core::Event::Turn { chat: chat.clone(), run: run.clone() });
        (chat, run)
    }

    #[tokio::test]
    async fn typing_stops_during_a_stall_and_does_not_follow_a_replacement_adapter() {
        let bridge = Arc::new(Bridge { scenario: "stall", ..Default::default() });
        let world = boot(&bridge, tempfile::tempdir().unwrap());
        let id = add(&world).await;
        let count = |flag: &str| bridge.commands.lock().iter().filter(|args| args.iter().any(|arg| arg == flag)).count();
        for n in 1..=3 {
            let chat = incoming(&world, &id).await;
            until(|| count("--duration") == n).await;
            if n == 1 {
                finish(&world, chat);
                until(|| !bridge.attempts.lock().is_empty() && count("--stop") == 1).await;
            } else if n == 2 {
                world.manager.start_connection(&world.ws, &id).await.unwrap();
            } else {
                world.manager.stop_all(&world.ws).await;
            }
            assert_eq!(count("--stop"), n);
        }
        assert_eq!(bridge.attempts.lock().len(), 1);
        assert!(bridge.reads.lock().is_empty());
    }

    #[tokio::test]
    async fn identical_replies_in_distinct_turns_send_once_each_even_after_restart() {
        let bridge = Arc::new(Bridge::default());
        let world = boot(&bridge, tempfile::tempdir().unwrap());
        let id = add(&world).await;
        let mut turns = vec![];
        for n in 1..=2 {
            turns.push(finish(&world, incoming(&world, &id).await));
            until(|| bridge.reads.lock().len() == n).await;
        }
        world.manager.stop_all(&world.ws).await;
        let restored = boot(&bridge, world.stopped().await);
        restored.settle().await;
        for (chat, run) in turns {
            assert_eq!(restored.ws.read().run(&run).unwrap().extra.get("imessageAttempted"), Some(&Value::Bool(true)));
            restored.ws.tell(bk_core::Event::Turn { chat, run });
        }
        restored.settle().await;
        restored.manager.stop_all(&restored.ws).await;
        let attempts = bridge.attempts.lock().clone();
        assert_eq!(attempts.len(), 2);
        assert_ne!(attempts[0], attempts[1]);
        assert_eq!(*bridge.reads.lock(), attempts);
    }
}
