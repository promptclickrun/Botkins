//! Teamwork and Channels are installed before Link. Forward through the same
//! profile connection in both directions without keeping its handlers alive.
use std::sync::{Arc, OnceLock, Weak};

use async_trait::async_trait;
use bk_base::{Error, Result, Value};
use bk_channels::remote_bridge as channel;
use bk_core::{BoxFuture, Workspace};
use bk_teamwork::peers as team;

pub struct Outgoing<T>(OnceLock<Weak<T>>);

impl<T> Outgoing<T> {
    pub fn new() -> Arc<Self> {
        Arc::new(Self(OnceLock::new()))
    }

    pub fn connect(&self, link: &Arc<T>) {
        self.0.set(Arc::downgrade(link)).expect("one profile connection per workspace");
    }

    fn current(&self) -> Option<Arc<T>> {
        self.0.get()?.upgrade()
    }
}

impl<T: team::Peers> team::Peers for Outgoing<T> {
    fn available(&self) -> bool {
        self.current().is_some_and(|peers| peers.available())
    }

    fn self_id(&self) -> String {
        self.current().map(|peers| peers.self_id()).unwrap_or_default()
    }

    fn hosts(&self, with_pin: bool) -> BoxFuture<Result<Vec<team::PeerHost>>> {
        match self.current() {
            Some(link) => link.hosts(with_pin),
            None => Box::pin(async { Ok(Vec::new()) }),
        }
    }

    fn call(&self, server: &str, op: &str, payload: Value, pin: Option<&str>) -> BoxFuture<Result<Value>> {
        match self.current() {
            Some(link) => link.call(server, op, payload, pin),
            None => Box::pin(async { Err(Error::new("The profile connection is unavailable.")) }),
        }
    }
}

#[async_trait]
impl<T: channel::Peers> channel::Peers for Outgoing<T> {
    fn available(&self) -> bool {
        self.current().is_some_and(|peers| peers.available())
    }

    fn self_id(&self) -> String {
        self.current().map(|peers| peers.self_id()).unwrap_or_default()
    }

    async fn hosts(&self, with_pin: bool) -> Result<Vec<channel::PeerHost>> {
        match self.current() {
            Some(link) => link.hosts(with_pin).await,
            None => Ok(Vec::new()),
        }
    }

    async fn call(&self, server: &str, op: &str, payload: Value, pin: Option<&str>) -> Result<Value> {
        let link = self.current().ok_or_else(|| Error::new("The profile connection is unavailable."))?;
        link.call(server, op, payload, pin).await
    }
}

impl<T: channel::Peers + 'static> Outgoing<T> {
    pub fn remote(self: &Arc<Self>) -> Arc<channel::PeerRemoteTurns> {
        Arc::new(channel::PeerRemoteTurns::new(self.clone(), Default::default()))
    }

    pub fn node(self: &Arc<Self>, ws: &Arc<Workspace>) -> Arc<channel::PeerNodeBridge> {
        let owner = Arc::downgrade(ws);
        let names = Arc::new(move |id: &str| {
            let ws = owner.upgrade()?;
            let state = ws.read();
            let bot = state.bot(id)?;
            Some((bot.id.clone(), bot.name.clone()))
        });
        Arc::new(channel::PeerNodeBridge::new(self.clone(), names))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::{Json, json};
    use bk_channels::{adapter::NodeBridge, remote_bridge::RemoteTurns};
    use bk_core::{Headless, Opening};
    use std::sync::atomic::{AtomicBool, Ordering};

    #[derive(Default)]
    struct Profile(AtomicBool);

    impl team::Peers for Profile {
        fn available(&self) -> bool {
            self.0.load(Ordering::Relaxed)
        }

        fn self_id(&self) -> String {
            "local".into()
        }

        fn hosts(&self, with_pin: bool) -> BoxFuture<Result<Vec<team::PeerHost>>> {
            assert!(self.0.load(Ordering::Relaxed));
            Box::pin(async move { Ok(vec![team::PeerHost { server_id: "remote".into(), name: "Desk".into(), pin: with_pin.then(|| "fixture".into()) }]) })
        }

        fn call(&self, server: &str, op: &str, data: Value, pin: Option<&str>) -> BoxFuture<Result<Value>> {
            assert!(self.0.load(Ordering::Relaxed));
            assert_eq!((server, pin), ("remote", Some("fixture")));
            let response = match op {
                "channel.bots" => json!({"bots":[{"id":"other","name":"Other"}]}),
                "job.submit" => {
                    assert_eq!(data.text("sourceBotId"), Some("bot"));
                    assert_eq!(data.text("operation"), Some("channel.imessage.watch"));
                    json!({"status":"completed","result":{"name":data.at("sourceBotName")}})
                }
                "list" => json!({"result": data}),
                _ => panic!("unexpected peer operation {op}"),
            };
            Box::pin(async move { Ok(response) })
        }
    }

    #[async_trait]
    impl channel::Peers for Profile {
        fn available(&self) -> bool {
            team::Peers::available(self)
        }
        fn self_id(&self) -> String {
            team::Peers::self_id(self)
        }
        async fn hosts(&self, with_pin: bool) -> Result<Vec<channel::PeerHost>> {
            Ok(team::Peers::hosts(self, with_pin).await?.into_iter().map(|h| channel::PeerHost { server_id: h.server_id, name: h.name, pin: h.pin }).collect())
        }
        async fn call(&self, server: &str, op: &str, data: Value, pin: Option<&str>) -> Result<Value> {
            team::Peers::call(self, server, op, data, pin).await
        }
    }

    #[tokio::test]
    async fn personal_and_channel_calls_share_the_live_profile_and_preserve_pins() {
        let outgoing = Outgoing::new();
        let remote = outgoing.remote();
        assert!(!team::Peers::available(&*outgoing));
        assert!(!remote.check_bot("remote", "other").await.yes("ok"));
        let profile = Arc::new(Profile::default());
        outgoing.connect(&profile);
        assert!(!team::Peers::available(&*outgoing));
        profile.0.store(true, Ordering::Relaxed);
        assert!(team::Peers::available(&*outgoing));
        assert_eq!(remote.self_host_id(), "local");
        assert!(remote.check_bot("remote", "other").await.yes("ok"));
        let host = team::Peers::hosts(&*outgoing, true).await.unwrap().remove(0);
        let result = team::Peers::call(&*outgoing, &host.server_id, "list", json!(42), host.pin.as_deref()).await.unwrap();
        assert_eq!(result.at("result"), &json!(42));
        profile.0.store(false, Ordering::Relaxed);
        assert!(!remote.check_bot("remote", "other").await.yes("ok"));
        drop(profile);
        assert!(team::Peers::call(&*outgoing, "remote", "list", Value::Null, None).await.is_err());
        assert!(remote.self_host_id().is_empty());
    }

    #[tokio::test]
    async fn node_job_uses_the_current_bot_name() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            host: Arc::new(Headless::default()),
            version: "test".into(),
            scrub: None,
            closing: Default::default(),
        })
        .unwrap();
        ws.write().bots_mut().push(bk_state::Bot { id: "bot".into(), name: "A".into(), ..Default::default() });
        let outgoing = Outgoing::new();
        let node = outgoing.node(&ws);
        let profile = Arc::new(Profile(AtomicBool::new(true)));
        outgoing.connect(&profile);
        for name in ["A", "Renamed"] {
            ws.write().bot_mut("bot").unwrap().name = name.into();
            let answer = node.watch("remote", "imsg", "bot", "poll", 0.0).await.unwrap();
            assert_eq!(answer.text("name"), Some(name));
        }
    }
}
