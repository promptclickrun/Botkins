//! The peer entry point, using a fake local dialog and notification sink.
mod common;

use bk_base::{Json, JsonMut, Result, Value, json, now_ms};
use bk_core::{BoxFuture, Host, Opening, Workspace};
use bk_node::{
    host::NodeHost,
    sharing::{Consent, route_probe},
};
use bk_teamwork::peers::pin_for;
use common::{Owner, job, peer};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Desktop {
    prompts: AtomicUsize,
    delivered: AtomicUsize,
}

impl Host for Desktop {
    fn ask(&self, options: Value) -> BoxFuture<Result<usize>> {
        assert_eq!(options["defaultId"], 0);
        let index = self.prompts.fetch_add(1, SeqCst);
        Box::pin(async move { Ok(index.min(1)) })
    }
    fn notify(&self, _: Value) -> bool {
        self.delivered.fetch_add(1, SeqCst);
        true
    }
}

#[tokio::test]
async fn only_the_pinned_bot_can_ask_and_only_the_local_dialog_can_approve() {
    let dir = tempfile::tempdir().unwrap();
    let desktop = Arc::new(Desktop::default());
    let ws =
        Workspace::open(Opening { dir: dir.path().into(), version: "1.0.0".into(), host: desktop.clone(), scrub: None, closing: CancellationToken::new() })
            .unwrap();
    ws.write().settings_mut().put("approval", "all");
    let node = NodeHost::open(&ws, Arc::new(Owner { revoked: AtomicBool::new(false) }), Default::default());
    assert_eq!(node.answer(peer(), "capabilities".into(), route_probe()).await.unwrap(), true);
    let owner = peer();
    let online = Arc::new(AtomicBool::new(true));
    let allowed = Arc::new(AtomicBool::new(true));
    let consent = |scopes| Consent {
        pin: pin_for(&owner.profile_id, (&owner.target_id, &owner.target_key), (&owner.server_id, &owner.server_key)),
        bot: "pip".into(),
        scopes,
        connected: Arc::new({
            let live = online.clone();
            move || live.load(SeqCst)
        }),
        check: Arc::new({
            let current = allowed.clone();
            move |_| {
                let granted = current.load(SeqCst);
                Box::pin(async move { if granted { Ok(()) } else { Err(bk_base::Error::new("Revoked.")) } })
            }
        }),
    };
    node.start_sharing(consent(vec!["notify".into()])).unwrap();
    // A stale client cannot bundle a Messages channel with a valid tool or replace its grant.
    assert!(node.start_sharing(consent(vec!["notify".into(), "imessage".into()])).is_err());
    let mut wrong = peer();
    wrong.server_key = "different".into();
    assert!(node.answer(wrong.clone(), "capabilities".into(), route_probe()).await.is_err());
    assert!(node.answer(wrong, "capabilities".into(), json!({})).await.is_err());
    let call = |method: &str, payload| node.answer(peer(), method.into(), payload);
    assert_eq!(call("capabilities", route_probe()).await.unwrap(), true);
    let ops = call("capabilities", json!({})).await.unwrap();
    assert_eq!(ops.list("operations").len(), 1);
    assert_eq!(ops["operations"][0]["id"], "node.notify");
    let submit = |id, bot: &str, op: &str| {
        call(
            "job.submit",
            json!({
                "id":job(id), "sourceBotId":bot, "sourceBotName":"Pip", "operation":op,
                "createdAt":now_ms(), "params":{"title":"Hello"}, "relayApproval":true,
            }),
        )
    };
    node.start_sharing(Consent {
        pin: pin_for(&owner.profile_id, (&owner.target_id, &owner.target_key), (&owner.server_id, &owner.server_key)),
        bot: "nova".into(),
        scopes: vec!["screen".into()],
        connected: Arc::new(|| true),
        check: Arc::new(|_| Box::pin(async { Ok(()) })),
    })
    .unwrap();
    let for_bot = |bot: &str| call("capabilities", json!({"sourceBotId":bot}));
    assert!(for_bot("other").await.is_err());
    assert_eq!(for_bot("pip").await.unwrap()["operations"], ops["operations"]);
    assert_eq!(for_bot("nova").await.unwrap().list("operations").len(), 2);
    assert!(submit(1, "nova", "node.notify").await.is_err());
    assert!(submit(1, "pip", "screen.capture").await.is_err());
    assert!(submit(1, "other", "node.notify").await.is_err());
    assert!(submit(1, "pip", "system.run").await.is_err());
    for operation in ["channel.imessage.watch", "channel.imessage.send", "channel.imessage.presence"] {
        assert!(submit(1, "pip", operation).await.is_err());
    }
    assert_eq!(desktop.prompts.load(SeqCst), 0);
    assert!(call("job.answer", json!({"id":job(1),"action":"approve"})).await.is_err());
    for (id, outcome) in [(1, "denied"), (2, "completed"), (3, "failed")] {
        // The third native dialog also approves, but access has been withdrawn before dispatch.
        allowed.store(id != 3, SeqCst);
        submit(id, "pip", "node.notify").await.unwrap();
        let status = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                let row = call("job.status", json!({"id":job(id),"sourceBotId":"pip"})).await.unwrap();
                if !matches!(row.text("status"), Some("pending" | "working")) {
                    break row;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(status["status"], outcome, "{status}");
    }
    assert_eq!(desktop.prompts.load(SeqCst), 3);
    assert!(call("job.status", json!({"id":job(2),"sourceBotId":"nova"})).await.is_err());
    node.stop_bot("nova");
    assert!(for_bot("nova").await.is_err());
    assert_eq!(call("job.status", json!({"id":job(2),"sourceBotId":"pip"})).await.unwrap()["status"], "completed");
    allowed.store(true, SeqCst);
    submit(4, "pip", "node.notify").await.unwrap();
    online.store(false, SeqCst);
    assert!(!node.sharing());
    assert!(call("job.status", json!({"id":job(2)})).await.is_err());
    node.stop_sharing();
    online.store(true, SeqCst);
    assert!(submit(5, "pip", "node.notify").await.is_err());
    assert_eq!(desktop.delivered.load(SeqCst), 1);
    assert!(ws.read().key("nodeHost").is_null());
}
