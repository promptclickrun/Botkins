//! One Copilot runtime lender for the gateway's existing relay (providers/copilot/relay.mjs).

use bk_gateway::{Borrow, CopilotLending, CopilotRelay, HttpClient, LendError, copilot::LendFuture};
use bk_plans::copilot_runtime::{Lender, Starts};
use std::{collections::BTreeMap, sync::Arc};

struct Runtime<S: Starts>(Arc<Lender<S>>);

impl<S: Starts> Borrow for Runtime<S> {
    fn borrow(&self, model: Option<String>) -> LendFuture<(String, BTreeMap<String, String>)> {
        let lender = self.0.clone();
        Box::pin(async move {
            let borrowed = lender
                .borrow(model.as_deref())
                .await
                .map_err(|error| LendError { status: error.code().and_then(|code| code.parse().ok()), message: error.message().to_owned() })?;
            Ok((borrowed.url, borrowed.headers))
        })
    }
}

/// Use the installed Copilot provider's lending() for starts. Stop the lender after the gateway,
/// and on account switches, so a new sign-in cannot inherit a previously borrowed request.
pub fn relay<S: Starts>(lender: Arc<Lender<S>>, http: Arc<dyn HttpClient>) -> Arc<dyn CopilotLending> {
    Arc::new(CopilotRelay::new(Runtime(lender), http))
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_gateway::seams::BoxFuture;
    use bk_plans::copilot_runtime::Launch;

    struct Missing;
    impl Starts for Missing {
        fn launch(&self) -> BoxFuture<bk_base::Result<Launch>> {
            Box::pin(async { Err(bk_base::Error::new("Fixture runtime unavailable.")) })
        }
    }

    #[tokio::test]
    async fn runtime_refusal_reaches_gateway_without_a_fallback() {
        let lender = Arc::new(Lender::new(Missing));
        let copilot = relay(lender.clone(), bk_plans::net::Net::shared());
        let error = copilot.credentials(Some("fixture".into()), false).await.unwrap_err();
        assert_eq!(error.message, "Fixture runtime unavailable.");
        assert_eq!(error.status, None);
        lender.stop().await;
    }
}
