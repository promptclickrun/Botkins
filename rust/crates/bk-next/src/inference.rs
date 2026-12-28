//! Computer use asks a model of a plan through the harness, whose gateway has the sign-in
//! (`bk_proto::session::call::INFERENCE_OPEN`). The workspace reads the reply piece by piece, so it
//! comes no faster than it is used.

use std::{
    collections::{HashMap, hash_map::Entry},
    sync::{Mutex, MutexGuard},
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use futures_util::{FutureExt as _, StreamExt as _, stream::Peekable};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::{
    failure::{Failure, Outcome},
    gateway::{GatewayPort, InferredBody},
};

/// Replies open at once: one for each step of computer use under way.
const MOST: usize = 32;
/// One read gives the pieces that have already come, up to about this much.
const AT_ONCE: usize = 256 * 1024;

struct Open {
    /// Ends the work behind the reply.
    stop: CancellationToken,
    /// Away while a read waits for it.
    body: Option<Peekable<InferredBody>>,
}

#[derive(Default)]
pub struct Inferences {
    open: Mutex<HashMap<String, Open>>,
}

impl Inferences {
    fn held(&self) -> MutexGuard<'_, HashMap<String, Open>> {
        self.open.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Sends the request and answers when the reply began.
    pub async fn open(&self, gateway: &dyn GatewayPort, params: &Value, cancel: CancellationToken) -> Outcome<Value> {
        let text = |key: &str| params[key].as_str().unwrap_or_default().to_owned();
        let id = text("id");
        let stop = CancellationToken::new();
        {
            let mut held = self.held();
            if held.len() >= MOST {
                return Err(Failure::new("Too many computer-use requests are under way."));
            }
            match held.entry(id.clone()) {
                Entry::Occupied(_) => return Err(Failure::new("That request is already under way.")),
                Entry::Vacant(place) => place.insert(Open { stop: stop.clone(), body: None }),
            };
        }
        let (plan, api) = (text("plan"), text("api"));
        let asked = gateway.infer(&plan, &api, params["body"].clone(), stop.clone());
        let reply = tokio::select! {
            biased;
            () = cancel.cancelled() => Err(Failure::new("Computer use was stopped.")),
            // Closed while the reply had not begun.
            () = stop.cancelled() => Err(Failure::new("Computer use was stopped.")),
            reply = asked => reply,
        };
        match reply {
            Ok(reply) => {
                if let Some(open) = self.held().get_mut(&id) {
                    open.body = Some(reply.body.peekable());
                }
                Ok(json!({"status": reply.status, "contentType": reply.content_type}))
            }
            Err(error) => {
                self.close(&id);
                Err(error)
            }
        }
    }

    /// The next bytes of a reply, or null when it has ended.
    pub async fn read(&self, id: &str, cancel: CancellationToken) -> Outcome<Value> {
        let taken = self.held().get_mut(id).and_then(|open| Some((open.body.take()?, open.stop.clone())));
        let Some((mut body, stop)) = taken else { return Ok(Value::Null) };
        let next = tokio::select! {
            biased;
            () = cancel.cancelled() => None,
            () = stop.cancelled() => None,
            next = body.next() => next,
        };
        let mut data = match next {
            Some(Ok(piece)) => piece.to_vec(),
            Some(Err(error)) => {
                self.close(id);
                return Err(error);
            }
            None => {
                self.close(id);
                return Ok(Value::Null);
            }
        };
        // What has already come goes with it. An end or a failure waits for the next read.
        while data.len() < AT_ONCE {
            let waiting = std::pin::Pin::new(&mut body).next_if(Result::is_ok).now_or_never();
            let Some(Some(Ok(piece))) = waiting else { break };
            data.extend_from_slice(&piece);
        }
        if let Some(open) = self.held().get_mut(id) {
            open.body = Some(body);
        }
        Ok(json!({"data": STANDARD.encode(data)}))
    }

    /// Gives a reply up, and the work behind it.
    pub fn close(&self, id: &str) {
        let closed = self.held().remove(id);
        if let Some(open) = closed {
            open.stop.cancel();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{gateway::Inferred, registry::Registries};
    use std::sync::Arc;

    struct Pieces(Vec<&'static [u8]>);

    #[async_trait::async_trait]
    impl GatewayPort for Pieces {
        async fn start(&self, _registries: Arc<Registries>) -> Outcome<crate::gateway::Address> {
            Err(Failure::new("no"))
        }
        fn address(&self) -> Option<crate::gateway::Address> {
            None
        }
        async fn connections(&self, _selection: &serde_json::Map<String, Value>) -> Outcome<Vec<crate::gateway::Connection>> {
            Ok(Vec::new())
        }
        fn claude_policy(&self, _session_id: &str, _policy: Option<&Value>) {}
        fn clear_session(&self, _session_id: &str) {}
        async fn models(&self, _computer_use: bool, _refresh: bool, _settings: bk_proto::session::Settings) -> Outcome<Value> {
            Ok(Value::Null)
        }
        async fn plans(&self, _refresh: bool) -> Outcome<Value> {
            Ok(Value::Null)
        }
        async fn infer(&self, _plan: &str, _api: &str, _body: Value, _cancel: CancellationToken) -> Outcome<Inferred> {
            let pieces: Vec<Outcome<bytes::Bytes>> = self.0.iter().map(|piece| Ok(bytes::Bytes::from_static(piece))).collect();
            Ok(Inferred { status: 200, content_type: Some("text/event-stream".into()), body: Box::pin(futures_util::stream::iter(pieces)) })
        }
        async fn shutdown(&self) {}
    }

    #[tokio::test]
    async fn a_reply_is_read_to_its_end_and_forgotten() {
        let (table, gateway, cancel) = (Inferences::default(), Pieces(vec![b"one ", b"two"]), CancellationToken::new());
        let opened = table.open(&gateway, &json!({"id": "a", "plan": "codex", "api": "responses", "body": {}}), cancel.clone()).await.unwrap();
        assert_eq!(opened, json!({"status": 200, "contentType": "text/event-stream"}));
        // The same id can't be taken twice while it is open.
        assert!(table.open(&gateway, &json!({"id": "a"}), cancel.clone()).await.is_err());
        let first = table.read("a", cancel.clone()).await.unwrap();
        assert_eq!(STANDARD.decode(first["data"].as_str().unwrap()).unwrap(), b"one two");
        assert_eq!(table.read("a", cancel.clone()).await.unwrap(), Value::Null);
        assert!(table.held().is_empty());
        // A closed one reads as ended, and no more than the most are open at once.
        for at in 0..MOST {
            table.open(&gateway, &json!({"id": at.to_string()}), cancel.clone()).await.unwrap();
        }
        assert!(table.open(&gateway, &json!({"id": "more"}), cancel.clone()).await.is_err());
        table.close("0");
        assert_eq!(table.read("0", cancel.clone()).await.unwrap(), Value::Null);
        table.open(&gateway, &json!({"id": "more"}), cancel).await.unwrap();
    }
}
