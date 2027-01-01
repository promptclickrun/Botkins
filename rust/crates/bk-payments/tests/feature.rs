//! The feature as the host puts it in: the calls and tools it registers, and the answers of the
//! seams the cards and the secure input ask of it.

mod common;

use std::sync::Arc;

use bk_cards::seams::{Checkout as _, Payments as _};
use bk_core::Registry;
use bk_payments::{
    agent::AgentConfig,
    agent_env::{Env, Fail, Turn},
    feature::{Bridge, Parts, PaymentsFeature, wallet_managed},
    host::Host as _,
    http::Network,
    merchant::{Merchant, MerchantEnv},
    shop_client::ShopClient,
    shop_wallet::ShopWallet,
    storefront::{Direct, Net},
};
use bk_secure::seams::{CheckoutNeeds, Payments as _};

struct Quiet;
impl Env for Quiet {
    fn check_turn(&self, _: &Turn) -> Result<(), Fail> {
        Ok(())
    }
    fn owner_turn(&self, _: &Turn) -> bool {
        true
    }
}
impl MerchantEnv for Quiet {}

struct Nowhere;
impl Bridge for Nowhere {
    fn turn_of(&self, _: &Arc<bk_core::Workspace>, _: &Arc<bk_core::Turn>) -> Turn {
        Turn::default()
    }
    fn member(&self, _: &Arc<bk_core::Workspace>, _: &Arc<bk_core::Turn>) -> bool {
        false
    }
    fn owner_only(&self, _: &bk_state::State, _: &bk_state::Chat) -> bool {
        true
    }
    fn offer(&self) -> Option<(String, String, String, String)> {
        None
    }
    fn dismiss(&self, _: &Arc<bk_core::Workspace>, _: &str) {}
}

fn feature() -> Arc<PaymentsFeature> {
    let home = common::Home::new();
    let env: Arc<Quiet> = Arc::new(Quiet);
    let shop = Arc::new(ShopWallet::new(
        home.clone(),
        Arc::new(ShopClient::new(home.vault(), Arc::new(Network::new().expect("a network")), None, "test", Arc::new(bk_base::now_ms))),
        Arc::new(bk_base::now_ms),
    ));
    let merchant = Merchant::new(home.clone(), env.clone(), Arc::new(Net::new(Arc::new(Direct), home.clone())), None);
    PaymentsFeature::new(Parts {
        host: home.clone(),
        env: env.clone(),
        bridge: Arc::new(Nowhere),
        link: Arc::new(|| None),
        shop,
        merchant,
        agent: AgentConfig {
            env,
            host: home,
            link: Arc::new(|| None),
            shop: None,
            poll_interval: std::time::Duration::from_millis(10),
            poll_timeout_ms: 1000,
            now: Arc::new(bk_base::now_ms),
        },
    })
}

#[test]
fn the_twelve_owner_calls_and_the_tools_are_registered() {
    let mut registry = Registry::default();
    feature().register(&mut registry);
    assert_eq!(
        registry.methods(),
        [
            "linkWalletAudit",
            "linkWalletCancel",
            "linkWalletConnectCancel",
            "linkWalletConnectPoll",
            "linkWalletConnectStart",
            "linkWalletDisconnect",
            "linkWalletList",
            "linkWalletStatus",
            "shopWalletAction",
            "shopWalletStatus",
            "walletProfile",
            "walletSaveProfile",
        ]
    );
    assert_eq!(registry.tool_sources().len(), 1);
}

#[test]
fn the_wallet_keeps_its_own_vault_ids() {
    assert!(wallet_managed("wallet-profile") && wallet_managed("shop-wallet-session") && wallet_managed("shop-receipt-abc"));
    assert!(!wallet_managed("link-wallet-tokens") && !wallet_managed("receipt-abc"));
}

#[test]
fn the_seams_answer_for_the_payments() {
    let f = feature();
    assert!(f.available());
    assert!(!f.is_active());
    assert_eq!(f.checkout_help(Some("unknown-code")), "Open the merchant’s final order summary so Botkins can verify checkout.");
    let refused = f
        .verify_checkout_handle("pay_1", &CheckoutNeeds { chat_id: "c".into(), bot_id: "b".into(), origin: "https://shop.test".into(), ..Default::default() })
        .expect_err("unknown");
    assert_eq!(refused.message(), "Unknown or expired payment handle for this chat.");
}

#[tokio::test]
async fn a_model_can_prepare_through_the_registered_tool_with_only_partial_details() {
    use bk_base::{Json, Value, json};
    use bk_core::{Answer, Begin, Headless, Opening, Use, Workspace};
    use tokio_util::sync::CancellationToken;

    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::open(Opening {
        dir: dir.path().join("fixture"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .unwrap();
    let turn = bk_core::Turn::new(&ws, Begin { chat_id: "one".into(), bot_id: "pip".into(), run_id: "run".into(), ..Default::default() });
    let mut registry = Registry::default();
    feature().register(&mut registry);
    let tools = registry.tool_sources()[0].tools(&ws, &turn);
    let request = tools.iter().find(|tool| tool.name == "payment_request").unwrap();
    let args = json!({"intent":"prepare","credentialType":"wallet","amount":"4200","lineItems":[{"name":"Book"}]});
    let used = Use { ws, turn, call_id: "fixture".into(), args, cancel: CancellationToken::new() };
    let Answer::Text(text) = request.run(used).await.unwrap() else { panic!("expected JSON text") };
    let result: Value = serde_json::from_str(&text).unwrap();
    assert!(result.no("submitted") && result.no("ordered") && !result.has("handle"));
    assert!(result.list("missingFields").contains(&json!("currency")));
    assert!(!result.list("missingFields").contains(&json!("amount")));
}
