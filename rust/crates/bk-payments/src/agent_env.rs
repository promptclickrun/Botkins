//! What the payment machine (`agent-payments.mjs`) asks of everything around it: the turn, the
//! browser, the cards the person saved, the cards of the chat, the merchants and the policy.
//!
//! Every method answers from the current state of the workspace, so the machine holds none of it. A
//! host that has none of a thing gives the do-nothing answer, and the machine refuses in the words
//! the JavaScript uses.

use std::{path::PathBuf, sync::Arc, time::Duration};

use bk_base::{Error, Value};
use tokio_util::sync::CancellationToken;

use crate::host::Fut;

/// An error with what the JavaScript hangs on it: a code, and whether a tab stayed protected.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Fail {
    pub message: String,
    pub code: Option<String>,
    pub secret_tab_protected: bool,
    pub secure_code: Option<String>,
}

impl Fail {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), ..Self::default() }
    }

    pub fn coded(message: impl Into<String>, code: &str) -> Self {
        Self { message: message.into(), code: Some(code.to_owned()), ..Self::default() }
    }

    pub fn protected(message: impl Into<String>) -> Self {
        Self { message: message.into(), secret_tab_protected: true, ..Self::default() }
    }
}

impl From<Error> for Fail {
    fn from(error: Error) -> Self {
        Self { message: error.message().to_owned(), code: error.code().map(str::to_owned), ..Self::default() }
    }
}

impl From<crate::link::LinkError> for Fail {
    fn from(error: crate::link::LinkError) -> Self {
        Self { message: error.message, code: Some(error.code), ..Self::default() }
    }
}

impl From<crate::profile::ProfileError> for Fail {
    fn from(error: crate::profile::ProfileError) -> Self {
        Error::from(error).into()
    }
}

impl From<Fail> for Error {
    fn from(fail: Fail) -> Self {
        match fail.code {
            Some(code) => Error::coded(code, fail.message),
            None => Error::new(fail.message),
        }
    }
}

/// What a machine step gives.
pub type Done<T> = Result<T, Fail>;

/// A model's turn: who asked for a payment and where. `task` is the identity of the turn itself, so
/// that an approval is never used by another one.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Turn {
    pub chat_id: String,
    pub bot_id: String,
    pub bot_name: String,
    pub fork_id: String,
    pub run_id: String,
    pub task: u64,
}

/// A browser the person has connected.
#[derive(Clone, Debug, Default)]
pub struct Device {
    pub id: String,
    pub name: Option<String>,
    pub profile: Option<String>,
    pub connected: bool,
    pub enabled: bool,
    pub native: bool,
}

/// A tab of a browser.
#[derive(Clone, Debug)]
pub struct Tab {
    pub id: i64,
    pub url: String,
    /// The browser holds the tab for a payment and may keep its address back.
    pub payment_locked: bool,
}

/// What a card the person saved shows, never its number.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct StoredCard {
    pub id: String,
    pub name: Option<String>,
    pub kind: String,
    pub source: String,
    pub brand: Option<String>,
    pub last4: Option<String>,
    pub expiry_month: Value,
    pub expiry_year: Value,
    pub cardholder_name: Option<String>,
    pub billing_zip: Option<String>,
    /// The secret fields the entry has ("number", "cvv").
    pub fields: Vec<String>,
    /// Changes whenever the entry is saved again.
    pub updated_at: f64,
}

/// The cards the person saved in Wallet.
pub trait CardStore: Send + Sync {
    /// Changes when the store is replaced (locked and opened again).
    fn identity(&self) -> u64;
    fn locked(&self) -> bool;
    fn list(&self) -> Vec<StoredCard>;
    fn find(&self, id: &str) -> Option<StoredCard>;
    /// One secret field of a card.
    fn read_field<'a>(&'a self, id: &'a str, field: &'a str) -> Fut<'a, Result<String, Error>>;
    /// The installed store compares the revision and opens the field under one hold.
    fn read_approved<'a>(&'a self, card: &'a StoredCard, field: &'a str) -> Fut<'a, Result<String, Error>> {
        Box::pin(async move {
            if self.find(&card.id).as_ref() != Some(card) {
                return Err(Error::new("Wallet card changed."));
            }
            self.read_field(&card.id, field).await
        })
    }
}

/// What the page the person's browser shows gave back, or why not.
pub type Browsed = Result<Value, Fail>;

/// An order placed by a merchant's own protocol: a seller bound to this turn.
pub trait Seller: Send + Sync {
    fn network_id(&self) -> String;
    fn test(&self) -> bool;
    /// Holds the seller for this order. Refuses when the quote is no longer the turn's to use.
    fn reserve(&self) -> Result<(), Error> {
        Ok(())
    }
    /// The order as the seller shows it now (`phase`: review, fill or submit).
    fn inspect<'a>(&'a self, phase: &'a str, cancel: &'a CancellationToken) -> Fut<'a, Result<Value, Error>>;
    /// Sends the order. `before` runs when nothing is left to check, just before the request goes out.
    fn complete<'a>(
        &'a self,
        token: &'a str,
        key: &'a str,
        cancel: &'a CancellationToken,
        before: &'a (dyn Fn() -> Result<(), Fail> + Send + Sync),
    ) -> Fut<'a, Result<Value, Fail>>;
    /// The receipt for the order, when the seller has one.
    fn receipt<'a>(&'a self, deadline: Duration) -> Fut<'a, Result<Value, Error>>;
}

/// A Shop quote bound to this turn.
pub trait ShopSeller: Send + Sync {
    /// `{ shop, id, permission?, tabId?, origin? }`.
    fn source(&self) -> Value;
    fn fingerprint(&self) -> String;
    /// Refuses when the turn that asked is no longer live.
    fn active(&self) -> Result<(), Fail>;
    /// Lets go of the quote; `sent` says an order may have gone out, `escalation` a page to continue on.
    fn release(&self, sent: bool, escalation: Option<&str>);
}

/// What is going on around the payments.
pub trait Env: Send + Sync {
    /// Refuses unless the turn is live and is an interactive private owner chat.
    fn check_turn(&self, turn: &Turn) -> Result<(), Fail>;
    /// Whether the turn is the owner's, interactive and private.
    fn owner_turn(&self, turn: &Turn) -> bool;
    /// Whether the turn has stopped (`task.stopped`).
    fn turn_stopped(&self, _turn: &Turn) -> bool {
        false
    }
    /// The chat's fork that is open now.
    fn active_fork(&self, _chat_id: &str) -> Option<String> {
        None
    }
    /// Whether the `payment_request` tool is allowed or deferred in the turn.
    fn payments_allowed(&self, _turn: &Turn) -> bool {
        true
    }
    /// The bot's name, as the person knows it.
    fn bot_name(&self, _bot_id: &str) -> String {
        String::new()
    }
    /// Whether the chat has more than the owner and one bot in it (a group, a project's or a job's).
    fn shared_chat(&self, _turn: &Turn) -> bool {
        true
    }
    /// Whether the chat is the owner's own private chat.
    fn owner_only_chat(&self, _turn: &Turn) -> bool {
        false
    }
    /// An enrolled agent that may be told to buy once: its name, or None when it can't be.
    fn principal_name(&self, _principal_id: &str, _bot_id: &str) -> Option<String> {
        None
    }
    /// The chat is the person's own private chat with the bot, on this fork, not archived, and the
    /// workspace is not closing.
    fn plan_chat_visible(&self, _chat_id: &str, _bot_id: &str, _fork_id: &str) -> bool {
        false
    }
    fn bot_present(&self, _bot_id: &str) -> bool {
        false
    }
    /// A turn is running in the chat.
    fn chat_busy(&self, _chat_id: &str) -> bool {
        true
    }
    /// Adds a line from the bot to the chat, marked unread.
    fn post_line(&self, _chat_id: &str, _bot_id: &str, _text: &str) {}
    /// Whether this computer can bring a checkout tab in front of the person.
    fn can_show_browser(&self) -> bool {
        false
    }
    /// The folder of the workspace.
    fn dir(&self) -> Option<PathBuf> {
        None
    }
    /// Draws the review card in the chat (`applyPaymentReview`).
    fn post_review(&self, _turn: &Turn, _messages: Vec<Value>) {}
    /// Texts to keep out of every log and answer for a while (`rememberSecrets`).
    fn remember_secrets(&self, _secrets: &[String], _ttl_ms: i64) {}
    /// Cuts a recent secret out of a message (`scrubRecent`).
    fn scrub_recent(&self, text: &str) -> String {
        text.to_owned()
    }
    /// The cards in Wallet, or None when there is no store.
    fn card_store(&self) -> Option<Arc<dyn CardStore>> {
        None
    }

    fn devices(&self) -> Vec<Device> {
        Vec::new()
    }
    fn tabs<'a>(&'a self, _device: &'a str) -> Fut<'a, Result<Vec<Tab>, Error>> {
        Box::pin(async { Err(Error::new("The browser isn't available.")) })
    }
    /// Whether the browser can read a checkout itemized.
    fn can_inspect(&self) -> bool {
        false
    }
    /// Reads the checkout page (`paymentInspect`). `purchase` is which purchase of the built-in browser
    /// this is for, when it is one. It stays on this host and is never written into a page.
    fn inspect<'a>(
        &'a self,
        _device: &'a str,
        _params: Value,
        _purchase: Option<&'a str>,
        _cancel: &'a CancellationToken,
        _deadline: Option<Duration>,
    ) -> Fut<'a, Browsed> {
        Box::pin(async { Err(Fail::new("Update the browser to verify itemized checkout before payment.")) })
    }
    /// Writes the card into the page (`paymentCardFill`). The card is a secret.
    fn fill_card<'a>(&'a self, _device: &'a str, _payload: Value, _purchase: Option<&'a str>, _cancel: &'a CancellationToken) -> Fut<'a, Browsed> {
        Box::pin(async { Err(Fail::new("The browser isn't available.")) })
    }
    /// Writes a Link Pay Token into the page (`paymentLptFill`). The token is a secret.
    fn fill_token<'a>(&'a self, _device: &'a str, _payload: Value, _purchase: Option<&'a str>, _cancel: &'a CancellationToken) -> Fut<'a, Browsed> {
        Box::pin(async { Err(Fail::new("The browser isn't available.")) })
    }
    /// Writes the saved contact and address into the page (`paymentProfileFill`), or None when the
    /// browser is too old for it.
    fn fill_profile<'a>(&'a self, _params: Value, _cancel: &'a CancellationToken, _deadline: Duration) -> Option<Fut<'a, Browsed>> {
        None
    }
    /// Shows the review's own checkout tab. Refuse a stale tab before acknowledging the button.
    fn show_browser(&self, _turn: &Turn, _device: &str, _tab: Option<i64>) -> Done<()> {
        Err(Fail::new("Show browser is unavailable on this computer."))
    }
    /// Whether the person has taken the tab back (Shop checkouts in a tab).
    fn tab_paused(&self) -> bool {
        false
    }
    /// Opens a page of Link for the person; `notify` is called when they come back.
    fn open_review<'a>(&'a self, _url: &'a str, _notify: Box<dyn Fn() + Send + Sync>) -> Fut<'a, Result<(), Error>> {
        Box::pin(async { Ok(()) })
    }
    /// Offers the person a way to finish a checkout the browser can't verify (`offerCheckoutHandoff`):
    /// `{ id, reason, ... }`.
    fn offer_handoff<'a>(&'a self, _turn: &'a Turn, _tab: Option<i64>, _code: Option<&'a str>) -> Fut<'a, Option<Value>> {
        Box::pin(async { None })
    }
    /// The handoff offer that is open, if it is this chat's: `(id, bot id, chat id, fork id)`.
    fn handoff_offer(&self) -> Option<(String, String, String, String)> {
        None
    }
    /// Gives the tab of a handoff back; true when it was released.
    fn release_handoff<'a>(&'a self, _id: &'a str) -> Fut<'a, bool> {
        Box::pin(async { false })
    }

    /// A seller of the merchant protocol, bound to this turn (`merchant.bindPurchase`).
    fn bind_seller(&self, _merchant: &str, _turn: &Turn, _receipt_only: bool) -> Result<Arc<dyn Seller>, Error> {
        Err(Error::new("Merchant checkout isn't available."))
    }
    /// A Shop quote bound to this turn (`merchant.bindShop`).
    fn bind_shop(&self, _merchant: &str, _turn: &Turn) -> Result<Arc<dyn ShopSeller>, Error> {
        Err(Error::new("Merchant checkout isn't available."))
    }
}
