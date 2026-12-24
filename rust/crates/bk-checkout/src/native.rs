//! What the checkout gives the built-in browser (`paymentInspect`, `paymentLptFill`, `paymentCardFill`, `paymentShopCheckout` and
//! `paymentProfileFill` of `desktop/desktop/browser/native-engine.mjs`) and how it is put into the engine and the router.

use std::sync::Arc;

use async_trait::async_trait;
use bk_base::{Error, Value};
use bk_browser::{
    engine::NativeBrowserEngine,
    router::{BrowserRouter, Context, NativeCheckout},
};

use crate::{
    payments::{Action, NativePayments},
    profile::fill_checkout_profile,
    shop::run_shop_checkout,
};

/// The checkout of the built-in browser.
pub struct NativeCheckoutImpl {
    engine: Arc<NativeBrowserEngine>,
    payments: Arc<NativePayments>,
}

impl NativeCheckoutImpl {
    /// The payment lock this checkout works with.
    pub fn payments(&self) -> &Arc<NativePayments> {
        &self.payments
    }
}

#[async_trait]
impl NativeCheckout for NativeCheckoutImpl {
    async fn payment_inspect(&self, payload: &Value, context: &Context) -> Result<Value, Error> {
        self.payments.run(Action::Inspect, payload, context).await
    }

    async fn payment_lpt_fill(&self, payload: &Value, context: &Context) -> Result<Value, Error> {
        self.payments.run(Action::LinkPayToken, payload, context).await
    }

    async fn payment_card_fill(&self, payload: &Value, context: &Context) -> Result<Value, Error> {
        self.payments.run(Action::Card, payload, context).await
    }

    async fn payment_shop_checkout(&self, payload: &Value, context: &Context) -> Result<Value, Error> {
        run_shop_checkout(&self.engine, &self.payments, payload, context).await.map_err(Error::from)
    }

    async fn payment_profile_fill(&self, payload: &Value, context: &Context) -> Result<Value, Error> {
        Ok(fill_checkout_profile(&self.engine, &self.payments, payload, context).await)
    }
}

/// Puts the checkout into the engine (as its payment lock) and the router (as its checkout). `fixture_origin` is for a test whose processor
/// is served from a second local port; the app passes nothing.
pub fn install(engine: &Arc<NativeBrowserEngine>, router: &BrowserRouter, fixture_origin: Option<String>) -> Arc<NativeCheckoutImpl> {
    let payments = NativePayments::new(engine, fixture_origin);
    engine.set_payments(payments.clone());
    let checkout = Arc::new(NativeCheckoutImpl { engine: engine.clone(), payments });
    router.set_checkout(checkout.clone());
    checkout
}
