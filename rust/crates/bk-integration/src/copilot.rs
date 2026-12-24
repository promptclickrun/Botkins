//! The gateway's Copilot relay (providers/copilot/relay.mjs) in the chats' process. The host's one Copilot runtime
//! is the workspace's: it is asked, over the role's link, for the headers that sign a request and for the models.

use bk_base::{Json, Value, json};
use bk_gateway::{Borrow, CopilotLending, CopilotRelay, HttpClient, LendError, copilot::LendFuture};
use bk_next::Asks;
use bk_proto::session::ask;
use std::{collections::BTreeMap, sync::Arc};

struct Workspace(Asks);

/// What was lent. An answer that isn't one is refused without saying what it held: it may sign as the person.
fn lent(value: &Value) -> Option<(String, BTreeMap<String, String>)> {
    let headers = value.at("headers").as_object()?;
    let headers = headers.iter().map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned()))).collect::<Option<_>>()?;
    Some((value.text("url")?.to_owned(), headers))
}

impl Borrow for Workspace {
    fn borrow(&self, model: Option<String>) -> LendFuture<(String, BTreeMap<String, String>)> {
        let asks = self.0.clone();
        Box::pin(async move {
            let value = asks
                .ask(ask::COPILOT_LEND, &json!({ "model": model }))
                .await
                .map_err(|error| LendError { status: error.code.and_then(|code| code.parse().ok()), message: error.message })?;
            lent(&value).ok_or_else(|| LendError { status: None, message: "GitHub Copilot lent nothing that can be used.".into() })
        })
    }
}

/// The relay the gateway sends Copilot's requests through.
pub fn relay(asks: Asks, http: Arc<dyn HttpClient>) -> Arc<dyn CopilotLending> {
    Arc::new(CopilotRelay::new(Workspace(asks), http))
}

/// The models of the plan, as the workspace's runtime lists them. None when it can't be asked.
pub async fn models(asks: Asks, refresh: bool) -> Vec<Value> {
    match asks.ask(ask::COPILOT_MODELS, &json!({ "refresh": refresh })).await {
        Ok(Value::Array(models)) => models,
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::Map;
    use bk_gateway::seams::BoxFuture;
    use bk_ipc::{Handler, Incoming, Mute, Options, Peer, RpcError, reply};
    use serde_json::value::RawValue;
    use tokio_util::sync::CancellationToken;

    /// A workspace that answers the first ask with a refusal and the next with something that is no loan.
    struct Stands(std::sync::atomic::AtomicBool);

    impl Handler for Stands {
        fn request(&self, asked: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
            assert_eq!(asked.method, ask::COPILOT_LEND);
            let first = !self.0.swap(true, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async move {
                if first {
                    return Err(RpcError::coded("401", "GitHub Copilot isn't signed in."));
                }
                let mut headers = Map::new();
                headers.insert("authorization".into(), json!(["Bearer made-up-secret"]));
                reply(&json!({ "url": "https://example.invalid", "headers": headers }))
            })
        }

        fn event(&self, _event: Incoming) -> BoxFuture<()> {
            Box::pin(async {})
        }
    }

    #[tokio::test]
    async fn a_refusal_reaches_the_gateway_and_nothing_lent_is_ever_said() {
        let (here, there) = tokio::io::duplex(64 * 1024);
        let ((read, write), (read2, write2)) = (tokio::io::split(here), tokio::io::split(there));
        let _workspace = Peer::connect(read2, write2, Stands(Default::default()), Options::default());
        let asks = Asks::default();
        let copilot = relay(asks.clone(), bk_plans::net::Net::shared());
        asks.connected(Peer::connect(read, write, Mute, Options::default()));
        let refused = copilot.credentials(Some("fixture".into()), false).await.unwrap_err();
        assert_eq!(refused.status, Some(401));
        assert_eq!(refused.message, "GitHub Copilot isn't signed in.");
        let unusable = copilot.credentials(Some("fixture".into()), false).await.unwrap_err();
        assert!(!format!("{unusable:?}").contains("made-up-secret"));
    }
}
