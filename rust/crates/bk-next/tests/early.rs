//! The workspace speaks as soon as the harness is connected, before the harness has made its host, and says each thing once.
//! Nothing of that may be lost: not the texts to hide, not what is switched off, not a message.

mod support;

use std::{path::Path, sync::Arc, time::Duration};

use bk_ipc::{Mute, Options, Peer};
use bk_next::{
    install::{Downloader, EngineInstall, Refused, VersionProbe},
    keys::Keys,
    serve::{Coming, served},
};
use bk_proto::session::call;
use serde_json::{Value, json};
use support::*;
use tokio_util::sync::CancellationToken;

const SECRET: &str = "sk-live-abcdef123456";

/// The workspace's end of a connection to a harness whose host is not there yet.
fn connected(coming: &Arc<Coming>) -> (Peer, Peer) {
    let (near, far) = tokio::io::duplex(1 << 16);
    let ((reads, writes), (their_reads, their_writes)) = (tokio::io::split(near), tokio::io::split(far));
    let workspace = Peer::connect(reads, writes, Mute, Options::default());
    let harness = Peer::connect(their_reads, their_writes, served(coming.clone(), Keys::default()), Options::default());
    (workspace, harness)
}

async fn told(workspace: &Peer, method: &str, params: Value) {
    let said: bool = tokio::time::timeout(Duration::from_secs(5), workspace.request(method, &params)).await.expect("at once").expect("taken in");
    assert!(said);
}

fn settings(disabled: &[&str]) -> Value {
    json!({"disabled": disabled, "enabled": [], "cacheWarming": true, "plans": {}})
}

fn asks(workspace: &Peer) -> tokio::task::JoinHandle<Result<Value, bk_ipc::RpcError>> {
    let workspace = workspace.clone();
    tokio::spawn(async move { workspace.request::<_, Value>(call::VERSION, &json!({})).await })
}

async fn answered(asked: tokio::task::JoinHandle<Result<Value, bk_ipc::RpcError>>) -> Result<Value, bk_ipc::RpcError> {
    tokio::time::timeout(Duration::from_secs(5), asked).await.expect("in time").expect("a task")
}

#[tokio::test]
async fn what_the_workspace_tells_before_the_host_is_there_reaches_it() {
    let rig = Rig::new().await;
    let coming = Arc::new(Coming::default());
    let (workspace, _harness) = connected(&coming);
    // It says that it has each, though there is no host yet.
    told(&workspace, call::SECRETS, json!({"texts": ["an older one"]})).await;
    told(&workspace, call::SECRETS, json!({"texts": [SECRET]})).await;
    told(&workspace, call::SETTINGS, settings(&["copilot"])).await;
    // A call that comes before the host waits for it, and finds a host that knows all of that.
    let asked = asks(&workspace);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!asked.is_finished(), "it is neither refused nor answered");
    assert!(!rig.host.secrets().iter().any(|text| text == SECRET));
    coming.arrive(rig.host.clone()).await;
    let version = answered(asked).await.expect("an answer");
    assert!(version.as_str().is_some_and(|said| said.starts_with("Botkins harness")), "{version}");
    let secrets = rig.host.secrets();
    assert!(secrets.iter().any(|text| text == SECRET) && !secrets.iter().any(|text| text == "an older one"), "the newest texts to hide");
    assert_eq!(rig.host.settings().disabled, ["copilot"]);
    assert!(rig.host.settings().cache_warming);

    // Later ones are there when they are answered.
    told(&workspace, call::SECRETS, json!({"texts": ["another secret"]})).await;
    assert!(rig.host.secrets().iter().any(|text| text == "another secret"));
}

#[tokio::test]
async fn a_computer_with_nothing_to_hide_answers_at_once() {
    let rig = Rig::new().await;
    let coming = Arc::new(Coming::default());
    let (workspace, _harness) = connected(&coming);
    let asked = asks(&workspace);
    let begun = std::time::Instant::now();
    told(&workspace, call::SECRETS, json!({"texts": []})).await;
    told(&workspace, call::SETTINGS, json!({})).await;
    coming.arrive(rig.host.clone()).await;
    answered(asked).await.expect("an answer");
    assert!(begun.elapsed() < Duration::from_secs(1), "{:?}", begun.elapsed());
}

#[tokio::test]
async fn a_host_that_is_told_nothing_works_after_a_moment_and_takes_in_the_rest_when_it_comes() {
    let rig = Rig::new().await;
    let coming = Arc::new(Coming::default());
    let (workspace, _harness) = connected(&coming);
    coming.arrive(rig.host.clone()).await;
    let begun = std::time::Instant::now();
    let asked = asks(&workspace);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!asked.is_finished(), "it waits for what it has to hide");
    answered(asked).await.expect("it goes on without");
    assert!(begun.elapsed() < Duration::from_secs(4), "{:?}", begun.elapsed());
    answered(asks(&workspace)).await.expect("and nobody waits again");
    told(&workspace, call::SECRETS, json!({"texts": [SECRET]})).await;
    assert!(rig.host.secrets().iter().any(|text| text == SECRET), "it hides it from then on");
}

#[tokio::test]
async fn a_secret_told_before_the_host_is_there_is_never_shown() {
    let rig = Rig::new().await;
    let coming = Arc::new(Coming::default());
    let (workspace, _harness) = connected(&coming);
    // The chat is opened before the host is there, and before it knows anything.
    let opening = tokio::spawn({
        let (workspace, spec) = (workspace.clone(), json!({"spec": rig.spec("chat-1")}));
        async move { workspace.request::<_, Value>(call::OPEN, &spec).await }
    });
    told(&workspace, call::SECRETS, json!({"texts": [SECRET]})).await;
    told(&workspace, call::SETTINGS, settings(&[])).await;
    rig.fake.script(reply(&format!("The key is {SECRET} ok")));
    coming.arrive(rig.host.clone()).await;
    opening.await.expect("a task").expect("the chat is open");
    let sent = rig.send("chat-1", "t1", "what is the key").await.expect("a reply");
    assert!(sent.text.contains("ok") && !sent.text.contains(SECRET), "{}", sent.text);
}

#[tokio::test]
async fn a_call_that_is_given_up_does_not_wait_for_a_host_that_never_comes() {
    let coming = Arc::new(Coming::default());
    let (workspace, harness) = connected(&coming);
    let cancel = CancellationToken::new();
    let asked = tokio::spawn({
        let (workspace, cancel) = (workspace.clone(), cancel.clone());
        async move { workspace.request_cancellable::<_, Value>(call::VERSION, &json!({}), &cancel).await }
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    cancel.cancel();
    assert!(tokio::time::timeout(Duration::from_secs(5), asked).await.expect("in time").expect("a task").is_err());
    let left = tokio::spawn(async move { workspace.request::<_, Value>(call::VERSION, &json!({})).await });
    tokio::time::sleep(Duration::from_millis(50)).await;
    harness.close();
    assert!(tokio::time::timeout(Duration::from_secs(5), left).await.expect("in time").expect("a task").is_err());
}

/// An engine that is not on this computer, and whose download never ends.
struct NoEnd(tokio::sync::Notify);

#[async_trait::async_trait]
impl Downloader for NoEnd {
    async fn download(&self, _url: &str, destination: &Path, _overall: Duration, _idle: Duration) -> Result<String, Refused> {
        std::fs::write(destination, "the first part of it").unwrap();
        self.0.notify_one();
        std::future::pending().await
    }
}

#[async_trait::async_trait]
impl VersionProbe for NoEnd {
    async fn version(&self, _binary: &Path) -> Option<String> {
        None
    }
}

#[tokio::test]
async fn a_harness_that_gets_its_engine_ends_at_once_when_it_is_told_to() {
    let bin = tempfile::tempdir().unwrap();
    // One that was killed over it before left its part behind.
    let before = bin.path().join(format!("{}.part-1", bk_next::install::VERSION));
    std::fs::create_dir_all(&before).unwrap();
    let engine = Arc::new(NoEnd(tokio::sync::Notify::new()));
    let hour = Duration::from_secs(3600);
    let install = EngineInstall::new(bin.path().to_owned()).unwrap().with_backends(engine.clone(), engine.clone(), "https://engine.invalid/v", hour, hour);
    let rig = Rig::with(|options| {
        options.install = Some(install);
        options.launcher = None;
    })
    .await;
    let host = rig.host.clone();
    let warming = tokio::spawn(async move { host.warm(true).await });
    engine.0.notified().await;
    tokio::time::timeout(Duration::from_secs(3), rig.host.shutdown()).await.expect("it doesn't wait for the download");
    assert!(tokio::time::timeout(Duration::from_secs(3), warming).await.expect("who waited for it hears").unwrap().is_err());
    let left: Vec<_> = std::fs::read_dir(bin.path()).unwrap().map(|entry| entry.unwrap().file_name()).collect();
    assert!(left.is_empty(), "the part that came is gone: {left:?}");
}
