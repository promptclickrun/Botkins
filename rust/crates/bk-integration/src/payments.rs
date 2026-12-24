//! Payment tools are bound to one live turn. The agent owns the review and checkout state.
//! The workspace supplies the current people, tool policy, fork and secure inputs.

use crate::{
    payment_followup::{FollowupHost, fork_of, own},
    wallet_cards::WalletCards,
    wallet_events::WalletEvents,
};
use bk_base::{Error, Json, Result, Value};
use bk_browser::feature::Browser;
use bk_cards::a2ui_host::{A2ui, Who};
use bk_cards::{seams as cards, sidepane::SidePane};
use bk_checkout::{
    env::{BrowserBridge, MerchantBrowser, ShopHost, WithBrowser},
    handoff::Policy,
};
use bk_core::{Registry, Turn as ActiveTurn, Workspace, people::is_routine_chat};
use bk_credentials::credentials::Credentials;
use bk_payments::{
    agent::AgentConfig,
    agent_env::{CardStore, Env, Fail, Seller, ShopSeller, Turn},
    feature::{Bridge, Parts, PaymentsFeature},
    host::Host,
    http::Network,
    link::{LinkConfig, LinkWallet},
    merchant::{Merchant, MerchantEnv},
    shop_client::{Registration, ShopClient},
    shop_wallet::ShopWallet,
    storefront::{Direct, Net},
    terms::APPROVAL_WINDOW_MS,
};
use bk_secure::{
    Secure,
    inputs::SecureInputs,
    seams::{Checkout, CheckoutNeeds, Payments},
};
use bk_state::{Chat, State};
use std::{
    path::PathBuf,
    sync::{
        Arc, OnceLock, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

// SecureInputs and Cards precede the browser. Only the wallet installed on
// that browser may verify a handle or answer a button from those cards.
#[derive(Default)]
pub struct Handles(OnceLock<Weak<PaymentsFeature>>);
impl Handles {
    fn feature(&self) -> Option<Arc<PaymentsFeature>> {
        self.0.get().and_then(Weak::upgrade)
    }
}
impl cards::Payments for Handles {
    fn available(&self) -> bool {
        self.feature().is_some()
    }
    fn review_action(&self, ws: &Arc<Workspace>, chat: &str, surface: &Value, action: &Value) -> Result<Value> {
        let feature = self.feature().ok_or_else(|| Error::new("This payment review is no longer available."))?;
        cards::Payments::review_action(feature.as_ref(), ws, chat, surface, action)
    }
}
impl cards::Checkout for Handles {
    fn is_active(&self) -> bool {
        self.feature().is_some_and(|feature| cards::Checkout::is_active(feature.as_ref()))
    }
    fn dismiss(&self, ws: &Arc<Workspace>, chat: &str, panel: Option<&str>) {
        if let Some(feature) = self.feature() {
            cards::Checkout::dismiss(feature.as_ref(), ws, chat, panel);
        }
    }
}
impl Payments for Handles {
    fn verify_checkout_handle(&self, handle: &str, needs: &CheckoutNeeds) -> Result<Checkout> {
        self.feature().ok_or_else(|| Error::new("Payment handle verification is unavailable on this host."))?.verify_checkout_handle(handle, needs)
    }
    fn checkout_help(&self, code: Option<&str>) -> String {
        bk_checkout::handoff::checkout_handoff_help(code).unwrap_or_else(|| bk_payments::help::checkout_help(code))
    }
}

struct Task(u64);

pub struct Wallet {
    ws: Weak<Workspace>,
    host: Arc<FollowupHost>,
    inputs: Weak<SecureInputs>,
    credentials: Weak<OnceLock<Arc<Credentials>>>,
    merchant: OnceLock<Weak<Merchant>>,
    cards: OnceLock<Weak<A2ui>>,
    tasks: AtomicU64,
}

fn owner_turn(ws: &Workspace, state: &State, chat: &Chat, turn: &ActiveTurn, merchant: bool) -> bool {
    let people = ws.people(state);
    let access = people.access(chat, &turn.sender);
    if !own(ws, state, chat)
        || access.member
        || access.agent
        || turn.sender.member().is_some()
        || turn.sender.agent().is_some()
        || turn.child_id.is_some()
        || chat.extra.truthy("routerDraft")
    {
        return false;
    }
    {
        let held = turn.state();
        if held.stopped || held.ended || held.more.truthy("unattended") || (merchant && (held.more.truthy("readOnlyWorker") || held.more.truthy("subagent"))) {
            return false;
        }
    }
    if merchant
        && (chat.bot_id != turn.bot_id
            || chat.bot_ids.as_ref().is_some_and(|ids| !ids.is_empty())
            || chat.panel_id.is_some()
            || is_routine_chat(chat)
            || ["group", "isolated", "readOnlyWorker"].iter().any(|k| chat.extra.truthy(k)))
    {
        return false;
    }
    turn.run(state, |run| {
        run.panel_id.is_none()
            && run.task_id.is_none()
            && run.workflow_run_id.is_none()
            && run.extra.at("scheduleId").is_null()
            && !run.extra.truthy("reaction")
            && !run.extra.truthy("proactive")
            && !run.extra.at("recovery").truthy("proactiveCheck")
            && (!merchant
                || (bk_projects::notes::watched_turn(Some(chat), Some(run))
                    && run.extra.text("trigger") != Some("scheduled")
                    && !["agentOrigin", "workflowId", "routineId", "unattended"].iter().any(|key| run.extra.truthy(key))))
    })
    .unwrap_or(false)
}

impl Wallet {
    fn current<T>(&self, who: &Turn, f: impl FnOnce(&Arc<Workspace>, &State, &Chat, &Arc<ActiveTurn>) -> T) -> Option<T> {
        let ws = self.ws.upgrade()?;
        let state = ws.read();
        let turn = Self::current_in(&ws, &state, who)?;
        Some(f(&ws, &state, state.chat(&who.chat_id)?, &turn))
    }
    fn current_in(ws: &Workspace, state: &State, who: &Turn) -> Option<Arc<ActiveTurn>> {
        let chat = state.chat(&who.chat_id)?;
        let turn = ws.active.get(&who.chat_id)?;
        if ws.closing().is_cancelled()
            || turn.cancel.is_cancelled()
            || !turn.is_live()
            || who.task == 0
            || turn.parts.get::<Task>()?.0 != who.task
            || turn.run_id != who.run_id
            || turn.speaking() != who.bot_id
            || fork_of(chat) != who.fork_id
            || state.bot(&who.bot_id).is_none()
        {
            return None;
        }
        Some(turn)
    }
    fn seller(&self) -> Result<Arc<Merchant>> {
        self.merchant.get().and_then(Weak::upgrade).ok_or_else(|| Error::new("Merchant checkout isn't available."))
    }
    pub fn attach(&self, cards: &Arc<A2ui>) {
        let _ = self.cards.set(Arc::downgrade(cards));
    }
}

impl Bridge for Wallet {
    fn turn_of(&self, ws: &Arc<Workspace>, turn: &Arc<ActiveTurn>) -> Turn {
        let task = turn.parts.get_or_put(|| Task(self.tasks.fetch_add(1, Ordering::Relaxed))).0;
        let state = ws.read();
        let bot_id = turn.speaking();
        let bot_name = state.bot(&bot_id).map(|b| b.name.clone()).unwrap_or_default();
        let fork_id = state.chat(&turn.chat_id).map(fork_of).unwrap_or_default().to_owned();
        Turn { bot_id, bot_name, chat_id: turn.chat_id.clone(), run_id: turn.run_id.clone(), fork_id, task }
    }
    fn member(&self, ws: &Arc<Workspace>, turn: &Arc<ActiveTurn>) -> bool {
        let state = ws.read();
        state.chat(&turn.chat_id).is_none_or(|chat| ws.people(&state).access(chat, &turn.sender).member)
    }
    fn owner_only(&self, state: &State, chat: &Chat) -> bool {
        self.ws.upgrade().is_some_and(|ws| own(&ws, state, chat))
    }
    fn offer(&self) -> Option<(String, String, String, String)> {
        self.handoff_offer()
    }
    fn dismiss(&self, _ws: &Arc<Workspace>, _chat: &str) {} // bk-checkout owns the browser handoff.
}

impl MerchantEnv for Wallet {
    fn private_owner(&self, t: &Turn) -> bool {
        self.current(t, |ws, s, c, a| owner_turn(ws, s, c, a, true)).unwrap_or(false)
    }
    fn turn_live(&self, t: &Turn) -> bool {
        self.current(t, |_, _, _, _| ()).is_some()
    }
    fn allowed(&self, t: &Turn, tool: &str, family: &str) -> bool {
        self.current(t, |ws, s, _, active| matches!(ws.policy().of(ws, s, active, &t.bot_id, tool, Some(family)), "always" | "deferred")).unwrap_or(false)
    }
    fn remember_secrets(&self, secrets: &[String], ttl: i64) {
        Env::remember_secrets(self, secrets, ttl)
    }
}

impl Policy for Wallet {
    fn side_pane_allowed(&self, turn: &Turn) -> bool {
        self.allowed(turn, "side_pane_show", "sidepane")
    }
}

impl Env for Wallet {
    fn check_turn(&self, t: &Turn) -> std::result::Result<(), Fail> {
        match self.current(t, |ws, s, c, a| owner_turn(ws, s, c, a, false)) {
            Some(true) => Ok(()),
            Some(false) => Err(Fail::new("Agent payments require an interactive private owner chat.")),
            None => Err(Fail::new("This turn has ended.")),
        }
    }
    fn owner_turn(&self, t: &Turn) -> bool {
        self.current(t, |ws, state, chat, turn| {
            let subagent = turn.state().more.truthy("subagent");
            owner_turn(ws, state, chat, turn, false)
                && !subagent
                && turn.run(state, |run| !["workflowId", "routineId", "unattended"].iter().any(|key| run.extra.truthy(key))) == Some(true)
        })
        .unwrap_or(false)
    }
    fn can_show_browser(&self) -> bool {
        self.ws.upgrade().is_some_and(|ws| !ws.is_closing() && ws.get::<SidePane>().is_some())
    }
    fn show_browser(&self, t: &Turn, _device: &str, _tab: Option<i64>) -> std::result::Result<(), Fail> {
        let ended = || Fail::new("This turn has ended.");
        let ws = self.ws.upgrade().ok_or_else(ended)?;
        let pane = ws.get::<SidePane>().ok_or_else(|| Fail::new("Show browser is unavailable on this computer."))?;
        let mut state = ws.write();
        let turn = Self::current_in(&ws, &state, t).ok_or_else(ended)?;
        if !owner_turn(&ws, &state, state.chat(&t.chat_id).ok_or_else(ended)?, &turn, false) {
            return Err(Fail::new("Agent payments require an interactive private owner chat."));
        }
        pane.open_checkout_screen(&ws, &mut state, &turn, &t.bot_id).map_err(|error| Fail::new(error.message()))
    }
    fn turn_stopped(&self, t: &Turn) -> bool {
        !self.turn_live(t)
    }
    fn active_fork(&self, id: &str) -> Option<String> {
        Some(fork_of(self.ws.upgrade()?.read().chat(id)?).to_owned())
    }
    fn payments_allowed(&self, t: &Turn) -> bool {
        self.allowed(t, "payment_request", "payments")
    }
    fn bot_name(&self, id: &str) -> String {
        self.ws.upgrade().and_then(|ws| ws.read().bot(id).map(|b| b.name.clone())).unwrap_or_default()
    }
    fn shared_chat(&self, t: &Turn) -> bool {
        self.current(t, |_, _, c, _| {
            c.bot_ids.as_ref().is_some_and(|ids| !ids.is_empty()) || c.project_id.is_some() || c.extra.truthy("jobId") || c.extra.truthy("group")
        })
        .unwrap_or(true)
    }
    fn owner_only_chat(&self, t: &Turn) -> bool {
        self.current(t, |ws, s, c, _| own(ws, s, c)).unwrap_or(false)
    }
    fn plan_chat_visible(&self, id: &str, bot: &str, fork: &str) -> bool {
        self.ws.upgrade().is_some_and(|ws| {
            let s = ws.read();
            !ws.closing().is_cancelled() && s.chat(id).is_some_and(|chat| own(&ws, &s, chat) && chat.bot_id == bot && fork_of(chat) == fork)
        })
    }
    fn bot_present(&self, id: &str) -> bool {
        self.ws.upgrade().is_some_and(|ws| ws.read().bot(id).is_some())
    }
    fn chat_busy(&self, id: &str) -> bool {
        self.ws.upgrade().is_none_or(|ws| ws.active.has(id))
    }
    fn post_line(&self, id: &str, bot: &str, text: &str) {
        if let Some(fork) = self.active_fork(id) {
            self.host.post_assistant_line(id, bot, &fork, text);
        }
    }
    fn dir(&self) -> Option<PathBuf> {
        Some(self.host.dir())
    }
    fn post_review(&self, t: &Turn, messages: Vec<Value>) {
        let Some(cards) = self.cards.get().and_then(Weak::upgrade) else { return };
        let Some((ws, turn)) = self.current(t, |ws, s, c, a| owner_turn(ws, s, c, a, false).then(|| (ws.clone(), a.clone()))).flatten() else { return };
        let who = Who { bot: t.bot_id.clone(), chat: t.chat_id.clone(), run: t.run_id.clone(), turn: Some(turn) };
        if cards.apply_payment_review(&ws, &who, &Value::Array(messages)).is_err() {
            tracing::warn!("Could not display the payment review.");
        }
    }
    fn remember_secrets(&self, secrets: &[String], ttl: i64) {
        if let Some(inputs) = self.inputs.upgrade() {
            inputs.remember_secrets(&secrets.iter().map(String::as_str).collect::<Vec<_>>(), ttl);
        }
    }
    fn scrub_recent(&self, text: &str) -> String {
        self.inputs.upgrade().map(|i| i.scrub_recent(text)).unwrap_or_default()
    }
    fn card_store(&self) -> Option<Arc<dyn CardStore>> {
        Some(Arc::new(WalletCards::new(self.credentials.upgrade()?.get()?.clone())))
    }
    fn bind_seller(&self, id: &str, t: &Turn, receipt_only: bool) -> Result<Arc<dyn Seller>> {
        self.seller()?.bind_purchase(id, t, receipt_only)
    }
    fn bind_shop(&self, id: &str, t: &Turn) -> Result<Arc<dyn ShopSeller>> {
        self.seller()?.bind_shop(id, t)
    }
}

pub fn install(
    ws: &Arc<Workspace>,
    registry: &mut Registry,
    secure: &Secure,
    credentials: &Arc<OnceLock<Arc<Credentials>>>,
    handles: &Handles,
    browser: &Browser,
) -> Result<(Arc<PaymentsFeature>, Arc<Wallet>)> {
    let host = FollowupHost::new(ws, secure.vault.clone());
    let wallet = Arc::new(Wallet {
        ws: Arc::downgrade(ws),
        host: host.clone(),
        inputs: Arc::downgrade(&secure.inputs),
        credentials: Arc::downgrade(credentials),
        merchant: OnceLock::new(),
        cards: OnceLock::new(),
        tasks: AtomicU64::new(1),
    });
    bk_checkout::native::install(browser.engine(), browser.router(), None);
    let host = ShopHost::new(host, browser.router().clone());
    let env = WithBrowser::new(wallet.clone(), browser.router().clone(), browser.working().clone(), wallet.clone());
    let bridge = BrowserBridge::new(wallet.clone(), browser.working().clone());
    let http = Arc::new(Network::new()?);
    let option = |key: &str| std::env::var(key).ok().filter(|s| !s.is_empty());
    let link = Arc::new(LinkWallet::new(LinkConfig {
        dir: host.dir(),
        vault: host.vault(),
        http: http.clone(),
        auth_base_url: option("LINK_AUTH_BASE_URL"),
        api_base_url: option("LINK_API_BASE_URL"),
        client_id: option("BOTKINS_LINK_CLIENT_ID"),
        client_name: None,
        // What the approval page at Link calls this computer: its own host name.
        host_name: hostname::get().ok().map(|name| name.to_string_lossy().into_owned()).filter(|name| !name.is_empty()).unwrap_or_else(|| "Botkins".into()),
        now: Arc::new(bk_base::now_ms),
        events: Arc::new(WalletEvents::new(ws)),
    })?);
    let link = Arc::new(move || Some(link.clone()));
    let client = Arc::new(ShopClient::new(host.vault(), http, shop_registration(), ws.version(), Arc::new(bk_base::now_ms)));
    let shop = Arc::new(ShopWallet::new(host.clone(), client, Arc::new(bk_base::now_ms)));
    let handoff = MerchantBrowser::new(wallet.clone(), browser.router().clone(), browser.working().clone());
    let merchant = Merchant::new(host.clone(), handoff, Arc::new(Net::new(Arc::new(Direct), host.clone())), Some(shop.clone()));
    let _ = wallet.merchant.set(Arc::downgrade(&merchant));
    let agent = AgentConfig {
        env: env.clone(),
        host: host.clone(),
        link: link.clone(),
        shop: Some(shop.clone()),
        poll_interval: Duration::from_secs(2),
        poll_timeout_ms: APPROVAL_WINDOW_MS,
        now: Arc::new(bk_base::now_ms),
    };
    let feature = PaymentsFeature::new(Parts { host, env, bridge, link, shop, merchant, agent });
    handles.0.set(Arc::downgrade(&feature)).map_err(|_| Error::new("The payment service was already installed."))?;
    feature.install(ws, registry);
    Ok((feature, wallet))
}

/// The app that Botkins has registered with Shop, as the desktop app's package names it. Whoever runs
/// a host can name one of their own.
fn shop_registration() -> Option<Registration> {
    let given = |key: &str| std::env::var(key).ok();
    match (given("BOTKINS_SHOP_CLIENT_ID"), given("BOTKINS_SHOP_EXCHANGE_URL")) {
        (None, None) => {
            let package: Value = serde_json::from_str(include_str!("../../../../desktop/package.json")).ok()?;
            let shop = package.at("botkinsShop");
            Registration::new(shop.text("clientId")?, shop.text("exchangeUrl")?)
        }
        (id, url) => Registration::new(&id?, &url?),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::{JsonMut, json};
    use bk_core::{Begin, Headless, Opening};
    use bk_secure::vault::SharedVault;
    use bk_state::{Bot, Run};
    use tokio_util::sync::CancellationToken;

    struct Review {
        ws: Arc<Workspace>,
        browser: Arc<Browser>,
        env: Arc<WithBrowser>,
        turn: Turn,
        active: Arc<ActiveTurn>,
        _dir: tempfile::TempDir,
    }

    #[test]
    fn shop_can_be_connected_without_any_setting() {
        let shop = shop_registration().expect("the package names Botkins' own app");
        assert!(shop.base.starts_with("https://auth.botkins.app/"));
    }

    fn review() -> Review {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().join("workspace"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let store = bk_credentials::vault::Vault::new(dir.path().join("vault"), None).unwrap();
        let vault = Arc::new(SharedVault(Arc::new(parking_lot::Mutex::new(store)), Arc::new(|| {})));
        let wallet = Arc::new(Wallet {
            ws: Arc::downgrade(&ws),
            host: FollowupHost::new(&ws, vault),
            inputs: Weak::new(),
            credentials: Weak::new(),
            merchant: OnceLock::new(),
            cards: OnceLock::new(),
            tasks: AtomicU64::new(1),
        });
        let mut registry = Registry::default();
        let browser = bk_browser::feature::install_for_wallet(&ws, &mut registry, Default::default());
        ws.services.put(Arc::new(SidePane::new(None, None)));
        ws.set_registry(registry);
        let active = ActiveTurn::new(&ws, Begin { chat_id: "chat".into(), bot_id: "bot".into(), run_id: "run".into(), ..Default::default() });
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "bot".into(), name: "Robin".into(), ..Default::default() });
            state.push_chat(Chat { id: "chat".into(), bot_id: "bot".into(), ..Default::default() });
            state.add_run(Run { id: "run".into(), chat_id: "chat".into(), ..Default::default() });
            assert!(ws.active.begin(&mut state, &active));
        }
        let turn = wallet.turn_of(&ws, &active);
        let env = WithBrowser::new(wallet.clone(), browser.router().clone(), browser.working().clone(), wallet);
        Review { ws, browser, env, turn, active, _dir: dir }
    }

    #[tokio::test]
    async fn the_merchant_handoff_reaches_the_browser() {
        struct Bare;
        impl MerchantEnv for Bare {}
        let Review { ws, browser, turn, .. } = review();
        ws.write().settings_mut().put("nativeBrowser", true);
        let handoff = MerchantBrowser::new(Arc::new(Bare), browser.router().clone(), browser.working().clone());
        assert!(handoff.browser_ready() && handoff.working_tab());
        let listed = handoff.browsers(&turn, &CancellationToken::new()).await.unwrap();
        assert!(listed.iter().any(|found| found.id == "native" && found.enabled), "{listed:?}");
        handoff.target_tab(&turn, "fixture", 6, Some("Work"));
        assert_eq!(browser.working().target_of(), Some(("fixture".to_owned(), 6)));
    }

    #[tokio::test]
    async fn show_browser_opens_one_screen_for_the_reviewed_tab_only() {
        let Review { ws, browser, env, turn, .. } = review();
        assert!(env.owner_turn(&turn));
        assert!(env.can_show_browser());
        browser.working().target("fixture", Some(6), None, None);
        for (device, tab) in [("other", 6), ("fixture", 7)] {
            assert!(env.show_browser(&turn, device, Some(tab)).unwrap_err().message.contains("no longer the working tab"));
        }
        assert!(!ws.read().chat("chat").unwrap().extra.has("pane"));
        for seq in [1, 2] {
            env.show_browser(&turn, "fixture", Some(6)).unwrap();
            let state = ws.read();
            let pane = state.chat("chat").unwrap().extra.at("pane");
            assert_eq!(pane.list("panels").len(), 1);
            assert_eq!(pane.list("panels")[0].text("kind"), Some("screen"));
            assert_eq!(pane.at("active"), pane.list("panels")[0].at("id"));
            assert_eq!(pane.at("ask").whole("seq"), Some(seq));
            assert!(pane.at("ask").yes("byPerson"));
        }
    }

    #[tokio::test]
    async fn a_review_cannot_follow_a_changed_turn_fork_or_speaker() {
        let Review { ws, browser, env, turn, active, .. } = review();
        browser.working().target("fixture", Some(6), None, None);
        let refused = |t: &Turn| {
            assert!(!env.owner_turn(t));
            assert!(env.show_browser(t, "fixture", Some(6)).is_err());
            assert!(!ws.read().chat("chat").unwrap().extra.has("pane"));
        };
        refused(&Turn { task: turn.task + 1, ..turn.clone() });
        refused(&Turn { run_id: "another".into(), ..turn.clone() });
        active.state().live.speaker = Some("another".into());
        refused(&turn);
        active.state().live.speaker = None;
        ws.write().chat_mut("chat").unwrap().extra.put("activeFork", "new");
        refused(&turn);
        ws.write().chat_mut("chat").unwrap().extra.put("activeFork", "");
        assert!(env.owner_turn(&turn));
        ws.write().chat_mut("chat").unwrap().extra.put("externalAgentIds", json!(["other"]));
        refused(&turn);
        ws.write().chat_mut("chat").unwrap().extra.put("externalAgentIds", json!([]));
        active.cancel.cancel();
        refused(&turn);
    }
}
