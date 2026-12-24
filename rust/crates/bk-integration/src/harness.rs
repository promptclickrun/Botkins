//! The plan hooks of desktop/harness/index.mjs. The harness never opens a workspace or a vault.

use std::sync::Arc;

use bk_base::{Value, now_ms};
use bk_gateway::{ClaudePlan, CopilotLending, Credentials, Gateway, OpenCodeRelay, Pricing, SpeedRecord, keyed, seams::BoxFuture};
use bk_models::pricing::{ProviderBilling, Seen, set_provider_billing, speed_ledger};
use serde::{Deserialize, Serialize};

/// The current key for a keyed provider, from the harness's private key snapshot.
pub type KeySource = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
/// The selected provider's catalog entry at fastModes[speed], by provider, model id and speed.
pub type TierSource = Arc<dyn Fn(&str, &str, &str) -> Option<String> + Send + Sync>;

struct Keys {
    read: KeySource,
    copilot: Option<Arc<dyn CopilotLending>>,
}

impl Credentials for Keys {
    fn key(&self, provider: &str) -> BoxFuture<Option<String>> {
        let key = keyed::spec(provider).and_then(|_| (self.read)(provider)).filter(|key| !key.is_empty());
        Box::pin(async move { key })
    }

    fn copilot(&self) -> Option<Arc<dyn CopilotLending>> {
        self.copilot.clone()
    }

    fn refused(&self, plan: &str, status: u16) {
        if plan == "copilot"
            && matches!(status, 401 | 403)
            && let Some(relay) = &self.copilot
        {
            relay.forget();
        }
    }
}

/// One ordered plans.billing notification. Send this before the usage event that reads it.
/// Only the workspace updates the same ledger that its run recorder consults.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BillingUpdate {
    /// The actual speed after any fallback, and (for Claude) the resolved model.
    Speed { provider: String, model: String, session: Option<String>, speed: Option<String>, resolved: Option<String>, at: i64 },
    /// The selected OpenAI-compatible endpoint changed between local and metered.
    Local { provider: String, local: bool },
}

impl BillingUpdate {
    /// Apply at the receiving end, including in single-process mode.
    pub fn apply(self) {
        match self {
            Self::Speed { provider, model, session, speed, resolved, at } => {
                speed_ledger().record(
                    &Seen { provider: &provider, model: &model, session: session.as_deref(), speed: speed.as_deref(), resolved: resolved.as_deref() },
                    at,
                );
            }
            Self::Local { provider, local } => set_provider_billing(&provider, ProviderBilling { local, ..Default::default() }),
        }
    }
}

struct Prices {
    tiers: TierSource,
    billing: Arc<dyn Fn(BillingUpdate) + Send + Sync>,
}

impl Pricing for Prices {
    fn speed_tier(&self, provider: &str, model: &Value, speed: &str) -> BoxFuture<Option<String>> {
        let tier = model.as_str().and_then(|id| (self.tiers)(provider, id, speed));
        Box::pin(async move { tier })
    }

    fn record(&self, record: SpeedRecord) {
        let SpeedRecord { provider, model, session, speed, resolved } = record;
        let Some(model) = model.as_str() else { return };
        (self.billing)(BillingUpdate::Speed { provider, model: model.to_owned(), session, speed, resolved, at: now_ms() });
    }

    fn provider_local(&self, provider: &str, local: bool) {
        (self.billing)(BillingUpdate::Local { provider: provider.into(), local });
    }
}

/// Configure the gateway that Next has just bound, before it publishes the address.
/// The key and tier sources must read through to updates, including sign-out.
pub fn configure(
    gateway: &Gateway,
    keys: KeySource,
    tiers: TierSource,
    copilot: Option<Arc<dyn CopilotLending>>,
    claude: Option<Arc<dyn ClaudePlan>>,
    opencode: Option<Arc<dyn OpenCodeRelay>>,
    billing: Arc<dyn Fn(BillingUpdate) + Send + Sync>,
) {
    gateway.set_credentials(Arc::new(Keys { read: keys, copilot }));
    gateway.set_pricing(Arc::new(Prices { tiers, billing }));
    gateway.set_claude(claude);
    gateway.set_opencode(opencode);
}

/// Pass to Next's Plans::with_setup. Its key snapshot and ordered billing sink are shared
/// with the private workspace connection.
pub fn setup(
    copilot: Option<Arc<dyn CopilotLending>>,
    claude: Option<Arc<dyn ClaudePlan>>,
    opencode: Option<Arc<dyn OpenCodeRelay>>,
) -> bk_next::plans::SetupFn {
    Arc::new(move |bk_next::plans::Setup { gateway, keys, tier, tell_billing }| {
        configure(
            gateway,
            Arc::new(move |provider| keys.get(provider)),
            tier,
            copilot.clone(),
            claude.clone(),
            opencode.clone(),
            Arc::new(move |update| match serde_json::to_value(update) {
                Ok(notice) => tell_billing(notice),
                Err(error) => tracing::error!("Could not encode billing notice: {error}"),
            }),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::json;
    use bk_models::pricing::Speed;

    #[tokio::test]
    async fn tiers_come_from_the_selected_catalog_entry_and_actual_speed_reaches_usage() {
        let prices = Prices {
            tiers: Arc::new(|provider, model, speed| (provider == "codex" && model == "astra-fixture" && speed == "fast").then(|| "priority".into())),
            billing: Arc::new(|update| {
                let wire = serde_json::to_value(&update).unwrap();
                assert_eq!(wire["kind"], "speed");
                serde_json::from_value::<BillingUpdate>(wire).unwrap().apply();
            }),
        };
        let model = json!("astra-fixture");
        assert_eq!(prices.speed_tier("codex", &model, "fast").await.as_deref(), Some("priority"));
        assert_eq!(prices.speed_tier("claude", &model, "fast").await, None);
        let since = now_ms();
        for (session, speed) in [("a", Some("fast")), ("b", None)] {
            prices.record(SpeedRecord {
                provider: "codex".into(),
                model: model.clone(),
                session: Some(session.into()),
                speed: speed.map(String::from),
                resolved: None,
            });
        }
        let used = |session| speed_ledger().used("codex", "astra-fixture", Some(session), since).unwrap().speed;
        assert_eq!(used("a"), Some(Speed::Fast));
        assert_eq!(used("b"), None);
    }
}
