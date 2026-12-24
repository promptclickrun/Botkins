//! By which way calls come in, counted since the start (`transportStats` in
//! desktop/desktop/link/server.mjs). The numbers stay on this computer: `botkins status --json`
//! shows them. An open way away from home says nothing of what goes over it; these do.

use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use bk_base::{Value, json};
use bk_linksync::sync::Via;
use parking_lot::Mutex;

/// The kinds of device, in the order they are shown.
const KINDS: [&str; 4] = ["phone", "desktop", "gadget", "browser"];

#[derive(Default)]
struct Count(AtomicU64);

impl Count {
    fn add(&self) {
        self.0.fetch_add(1, Ordering::Relaxed);
    }

    fn get(&self) -> u64 {
        self.0.load(Ordering::Relaxed)
    }
}

#[derive(Default)]
pub struct Traffic {
    direct: Count,
    tailnet: Count,
    relay: Count,
    peer: Count,
    offers: Count,
    polls: Count,
    signaling: Count,
    sync: Count,
    updates: Count,
    heartbeats: Count,
    /// How many devices of a kind follow now, by the way each does.
    follows: Mutex<BTreeMap<(String, &'static str), u64>>,
}

const fn way(via: Via) -> &'static str {
    match via {
        Via::Direct => "direct",
        Via::Peer => "peer",
        Via::Relay => "relay",
    }
}

/// A device that follows, for as long as it does.
pub struct Following(Arc<Traffic>, (String, &'static str));

impl Drop for Following {
    fn drop(&mut self) {
        if let Some(count) = self.0.follows.lock().get_mut(&self.1) {
            *count -= 1;
        }
    }
}

impl Traffic {
    /// A call that opened.
    pub fn call(&self, via: Via, tailnet: bool, method: &str, args: &[Value]) {
        match via {
            Via::Relay => self.relay.add(),
            Via::Peer => self.peer.add(),
            Via::Direct if tailnet => self.tailnet.add(),
            Via::Direct => self.direct.add(),
        }
        if via != Via::Relay {
            return;
        }
        if method.starts_with("link.peer.") {
            self.signaling.add();
            let asks_only = || {
                args.first()
                    .and_then(|asked| asked.get("candidates"))
                    .is_none_or(|candidates| candidates.is_null() || candidates.as_array().is_some_and(Vec::is_empty))
            };
            match method {
                "link.peer.offer" => self.offers.add(),
                "link.peer.candidate" if asks_only() => self.polls.add(),
                _ => {}
            }
        } else if matches!(method, "link.sync" | "link.follow") {
            self.sync.add();
        }
    }

    /// A piece of a follow that was sent: something new, or a sign of life.
    pub fn piece(&self, via: Via, news: bool) {
        if via == Via::Relay {
            if news { self.updates.add() } else { self.heartbeats.add() }
        }
    }

    pub fn follow(self: &Arc<Self>, kind: &str, via: Via) -> Following {
        let at = (kind.to_owned(), way(via));
        *self.follows.lock().entry(at.clone()).or_default() += 1;
        Following(self.clone(), at)
    }

    pub fn view(&self) -> Value {
        let follows = self.follows.lock();
        let of = |kind: &str, way: &'static str| follows.get(&(kind.to_owned(), way)).copied().unwrap_or(0);
        let follows = KINDS.map(|kind| (kind.to_owned(), json!({"direct": of(kind, "direct"), "peer": of(kind, "peer"), "relay": of(kind, "relay")})));
        json!({
            "calls": {"direct": self.direct.get(), "tailnet": self.tailnet.get(), "relay": self.relay.get(), "peer": self.peer.get()},
            "relay": {
                "offers": self.offers.get(), "candidatePolls": self.polls.get(), "signaling": self.signaling.get(),
                "sync": self.sync.get(), "updates": self.updates.get(), "heartbeats": self.heartbeats.get(),
            },
            "follows": Value::Object(follows.into_iter().collect()),
        })
    }
}

#[cfg(test)]
mod tests {
    use bk_base::{Json, js};

    use super::*;

    #[test]
    fn calls_are_counted_by_the_way_they_came() {
        let traffic = Arc::new(Traffic::default());
        traffic.call(Via::Direct, false, "send", &[]);
        traffic.call(Via::Direct, true, "send", &[]);
        traffic.call(Via::Peer, false, "link.follow", &[]);
        for (method, args) in [
            ("link.peer.offer", vec![]),
            ("link.peer.candidate", vec![json!({"candidates": []})]),
            ("link.peer.candidate", vec![json!({"candidates": ["one"]})]),
            ("link.peer.candidate", vec![]),
            ("link.sync", vec![]),
            ("send", vec![]),
        ] {
            traffic.call(Via::Relay, false, method, &args);
        }
        for (via, news) in [(Via::Relay, true), (Via::Relay, true), (Via::Relay, false), (Via::Direct, true)] {
            traffic.piece(via, news);
        }
        let follows = (traffic.follow("phone", Via::Relay), traffic.follow("phone", Via::Direct));
        let seen = traffic.view();
        assert_eq!(js::stringify(seen.at("calls")), r#"{"direct":1,"tailnet":1,"relay":6,"peer":1}"#);
        assert_eq!(js::stringify(seen.at("relay")), r#"{"offers":1,"candidatePolls":2,"signaling":4,"sync":1,"updates":2,"heartbeats":1}"#);
        assert_eq!(js::stringify(seen.at("follows").at("phone")), r#"{"direct":1,"peer":0,"relay":1}"#);
        drop(follows);
        assert_eq!(js::stringify(traffic.view().at("follows").at("phone")), r#"{"direct":0,"peer":0,"relay":0}"#);
    }
}
