//! What the host puts in: the payments as a feature of the workspace (`agentPayments`,
//! `merchant`, `linkWallet` and `shopWallet` of `workspace.mjs`, and the calls of `runtime.mjs`).
//!
//! The twelve owner calls, the five payment tools and the eight merchant tools, the card review the
//! chat shows, the checks the secure input makes of a handle, and the offer to pay the person's
//! next instruction withdraws. The host gives what only it can: the turn as this crate knows it,
//! the browser and the person's cards, in [`Bridge`] and [`crate::agent_env::Env`].

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_cards::seams::{Checkout as CheckoutSeam, Payments as CardsPayments};
use bk_core::{Answer, BoxFuture, Call, Checkouts, Feature, Payments as CorePayments, Registry, Tool, ToolSource, Turn as CoreTurn, Use, Workspace};
use bk_secure::seams::{Checkout as SecureCheckout, CheckoutNeeds, Payments as SecurePayments};
use bk_state::{Chat, State};

use crate::{
    agent::{AgentConfig, AgentPayments},
    agent_env::{Env, Fail, Turn},
    help::checkout_help,
    host::Host,
    link::LinkWallet,
    merchant::Merchant,
    profile::{wallet_profile, wallet_save_profile},
    shop_wallet::ShopWallet,
    terms::sanitize_spend_request,
    util::first,
};

/// The vault ids the wallet keeps for itself: what the person's own secrets list must not show.
pub fn wallet_managed(id: &str) -> bool {
    id == "wallet-profile" || id == "shop-wallet-session" || id.starts_with("shop-receipt-")
}

/// What only the host can say of a turn.
pub trait Bridge: Send + Sync {
    /// The turn as the payments know it: who asked, where, on which fork.
    fn turn_of(&self, ws: &Arc<Workspace>, turn: &Arc<CoreTurn>) -> Turn;
    /// Whether the turn is a teammate's, whose tools leave out the merchant's.
    fn member(&self, ws: &Arc<Workspace>, turn: &Arc<CoreTurn>) -> bool;
    /// The person's own chat: only they read it, and no outside agent asked.
    fn owner_only(&self, state: &State, chat: &Chat) -> bool;
    /// The offer to pay that the working tab holds: `(id, bot id, chat id, fork id)`.
    fn offer(&self) -> Option<(String, String, String, String)>;
    /// Takes the offer back, with the tab it holds (the browser's part).
    fn dismiss(&self, ws: &Arc<Workspace>, chat: &str);
}

/// The payments of one workspace, as the host puts them in.
pub struct PaymentsFeature {
    host: Arc<dyn Host>,
    env: Arc<dyn Env>,
    bridge: Arc<dyn Bridge>,
    link: Arc<dyn Fn() -> Option<Arc<LinkWallet>> + Send + Sync>,
    shop: Arc<ShopWallet>,
    merchant: Arc<Merchant>,
    agent: Arc<AgentPayments>,
}

/// What the feature is made of.
pub struct Parts {
    pub host: Arc<dyn Host>,
    pub env: Arc<dyn Env>,
    pub bridge: Arc<dyn Bridge>,
    pub link: Arc<dyn Fn() -> Option<Arc<LinkWallet>> + Send + Sync>,
    pub shop: Arc<ShopWallet>,
    pub merchant: Arc<Merchant>,
    /// The time between two looks at a spend request, and how long a review waits for an answer.
    pub agent: AgentConfig,
}

fn refused<E: Into<Fail>>(failure: E) -> Error {
    Error::from(failure.into())
}

fn nothing(what: &str) -> Error {
    Error::new(format!("{what} isn't available on this computer."))
}

/// `a || b`: the first that isn't empty, null or zero.
fn either<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    [a, b].into_iter().flatten().find(|value| json::truthy(value))
}

impl PaymentsFeature {
    pub fn new(parts: Parts) -> Arc<Self> {
        let Parts { host, env, bridge, link, shop, merchant, agent } = parts;
        Arc::new(Self { host, env, bridge, link, shop, merchant, agent: AgentPayments::new(agent) })
    }

    /// The payment machine, for the host's own wiring (`Env::bind_seller` and the like).
    pub fn agent(&self) -> &Arc<AgentPayments> {
        &self.agent
    }

    /// The merchant tools, for the same.
    pub fn merchant(&self) -> &Arc<Merchant> {
        &self.merchant
    }

    /// Puts the feature in the workspace: what it hears of, what asks it to cancel, and what
    /// offers to pay. The host gives it, too, to the seams of the cards and of the secure input.
    pub fn install(self: &Arc<Self>, ws: &Arc<Workspace>, registry: &mut Registry) {
        ws.put_payments(self.clone());
        ws.put_checkouts(self.clone());
        ws.add_feature(self.clone());
        self.register(registry);
    }

    fn link(&self) -> Result<Arc<LinkWallet>> {
        (self.link)().ok_or_else(|| nothing("Link Wallet"))
    }

    /// Puts the twelve owner calls and the tools in the registry. The calls refuse anyone but the
    /// owner at the door of the host (`device-call.mjs`), so what is answered here is for them.
    pub fn register(self: &Arc<Self>, registry: &mut Registry) {
        let me = self.clone();
        registry.answer("walletProfile", move |_| wallet_profile(Some(me.host.vault().as_ref())).map_err(refused));
        let me = self.clone();
        registry.answer("walletSaveProfile", move |call| wallet_save_profile(Some(me.host.vault().as_ref()), call.args.at(0)).map_err(refused));
        let me = self.clone();
        registry.call("shopWalletStatus", move |_| {
            let me = me.clone();
            async move { me.shop.status().await }
        });
        let me = self.clone();
        registry.call("shopWalletAction", move |call: Call| {
            let me = me.clone();
            async move { me.shop.action(call.args.at(0)).await }
        });
        let me = self.clone();
        registry.call("linkWalletStatus", move |call: Call| {
            let me = me.clone();
            async move { Ok(me.link()?.status(call.args.at(0).get("refresh") == Some(&Value::Bool(true))).await) }
        });
        let me = self.clone();
        registry.call("linkWalletConnectStart", move |_| {
            let me = me.clone();
            async move { me.link()?.start_connect(None).await.map_err(refused) }
        });
        let me = self.clone();
        registry.call("linkWalletConnectPoll", move |call: Call| {
            let me = me.clone();
            async move {
                let id = call.args.text(0).map(js::trim).filter(|id| !id.is_empty()).map(|id| js::head(id, 120).to_owned());
                me.link()?.poll_connect(id.as_deref()).await.map_err(refused)
            }
        });
        let me = self.clone();
        registry.call("linkWalletConnectCancel", move |_| {
            let me = me.clone();
            async move { Ok(me.link()?.cancel_connect()) }
        });
        let me = self.clone();
        registry.call("linkWalletDisconnect", move |_| {
            let me = me.clone();
            async move { me.link()?.disconnect().await.map_err(refused) }
        });
        let me = self.clone();
        registry.call("linkWalletList", move |call: Call| {
            let me = me.clone();
            async move {
                let history = call.args.at(0).get("includeHistory") != Some(&Value::Bool(false));
                Ok(Value::Array(me.link()?.list_spend_requests(history, None).await.map_err(refused)?))
            }
        });
        let me = self.clone();
        registry.call("linkWalletCancel", move |call: Call| {
            let me = me.clone();
            async move { me.cancel_spend_request(call.args.at(0)).await }
        });
        let me = self.clone();
        registry.answer("linkWalletAudit", move |call| {
            let limit = call.args.at(0).get("limit").and_then(Value::as_f64);
            Ok(Value::Array(me.link()?.list_audit(limit)))
        });
        registry.tools(Arc::new(Tools { feature: self.clone() }));
    }

    /// `linkWalletCancel`: cancels the request, and writes down who did.
    async fn cancel_spend_request(&self, id: &Value) -> Result<Value> {
        let link = self.link()?;
        let wanted = match id {
            Value::String(text) => text.clone(),
            other => js::string(other),
        };
        let raw = link.cancel_spend_request(&wanted, None).await.map_err(refused)?;
        let safe = sanitize_spend_request(&raw, None, None, None, None, link.allows_loopback_external_urls())?.unwrap_or(Value::Null);
        let text = |name: &str| safe.get(name);
        let id_value = either(text("id"), None).cloned().unwrap_or_else(|| Value::from(if json::truthy(id) { js::string(id) } else { String::new() }));
        let merchant = either(text("merchantName"), text("merchantAccountId")).cloned().unwrap_or_else(|| "Merchant".into());
        let mut entry = Map::new();
        entry.put("spendRequestId", id_value);
        entry.put("merchant", merchant);
        entry.put("merchantUrl", either(text("merchantUrl"), None).cloned().unwrap_or_else(|| "".into()));
        entry.put("amount", first(&[text("amount")]).cloned().unwrap_or_else(|| 0.into()));
        entry.put("currency", either(text("currency"), None).cloned().unwrap_or_else(|| "usd".into()));
        entry.put("credentialType", either(text("credentialType"), None).cloned().unwrap_or_else(|| "link_pay_token".into()));
        entry.put("status", either(text("status"), None).cloned().unwrap_or_else(|| "canceled".into()));
        entry.put("action", "canceled");
        entry.put("note", "Canceled by owner");
        link.record_audit(&Value::Object(entry));
        Ok(safe)
    }
}

impl Feature for PaymentsFeature {
    fn chats_go(&self, _ws: &Arc<Workspace>, _state: &mut State, chats: &[String]) {
        // Ending a payment changes its card in the chat, which needs the state that is held here.
        let (agent, chats) = (self.agent.clone(), chats.to_vec());
        tokio::spawn(async move {
            for chat in chats {
                agent.cancel(Some(&chat));
            }
        });
    }

    fn start(&self, _ws: &Arc<Workspace>) {
        self.agent.receipts.recover();
        self.shop.recover();
        self.agent.plans.recover();
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        self.agent.close();
        self.shop.close();
        Box::pin(async {})
    }
}

impl CorePayments for PaymentsFeature {
    fn cancel(&self, _ws: &Arc<Workspace>, chat: Option<&str>) {
        self.agent.cancel(chat);
    }

    fn disconnect_acp(&self, host: &str) {
        self.merchant.disconnect_acp(host);
    }
}

impl CardsPayments for PaymentsFeature {
    fn available(&self) -> bool {
        true
    }

    fn review_action(&self, _ws: &Arc<Workspace>, chat: &str, surface: &Value, action: &Value) -> Result<Value> {
        let fork = self.env.active_fork(chat).unwrap_or_default();
        let reviewed = self.agent.review_action(chat, &fork, surface, action).map_err(refused)?;
        if let Some(next) = reviewed.turn {
            // What the press goes on to do runs on its own: the answer is not held for it.
            tokio::spawn(next);
        }
        Ok(reviewed.answer)
    }
}

impl CheckoutSeam for PaymentsFeature {
    fn is_active(&self) -> bool {
        self.bridge.offer().is_some()
    }

    fn dismiss(&self, ws: &Arc<Workspace>, chat: &str, _panel: Option<&str>) {
        if self.bridge.offer().is_some_and(|(_, _, offered, _)| offered == chat) {
            self.bridge.dismiss(ws, chat);
        }
    }
}

impl SecurePayments for PaymentsFeature {
    fn verify_checkout_handle(&self, handle: &str, needs: &CheckoutNeeds) -> Result<SecureCheckout> {
        let tab = needs.tab_id.as_ref().and_then(Value::as_i64);
        let found = self
            .agent
            .verify_checkout_handle(handle, &needs.chat_id, &needs.bot_id, &needs.origin, needs.browser_device_id.as_deref(), tab)
            .map_err(refused)?;
        Ok(SecureCheckout {
            browser_device_id: found.text("browserDeviceId").map(str::to_owned),
            tab_id: found.get("tabId").cloned(),
            origin: found.text("origin").map(str::to_owned),
        })
    }

    fn checkout_help(&self, code: Option<&str>) -> String {
        checkout_help(code)
    }
}

/// What a new instruction of the person's does to an offer to pay (`checkoutForInstruction` and
/// `withdrawCheckoutOffer`). The browser's own part, the tab, is the host's [`Bridge::dismiss`].
impl Checkouts for PaymentsFeature {
    fn offer_for(&self, state: &State, chat: &Chat, options: &Map) -> Option<String> {
        let (id, _, offered, fork) = self.bridge.offer()?;
        if offered != chat.id || Some(fork.as_str()) != chat.extra.text("activeFork").or(Some("")) || !self.bridge.owner_only(state, chat) {
            return None;
        }
        // A bubble from the person alone isn't a new instruction. Cards, jobs and the other
        // prompts the host makes for itself aren't either.
        let set = |name: &str| options.get(name).is_some_and(json::truthy);
        let others = [
            "author",
            "from",
            "agentOrigin",
            "recipeEvent",
            "taskId",
            "panelId",
            "proactiveCheck",
            "workflowRunId",
            "reaction",
            "internal",
            "trigger",
            "proactive",
            "unattended",
            "routineId",
            "workflowId",
            "taskReviewId",
            "goalRevision",
            "helper",
        ];
        let member = options.get("author").is_some_and(|author| json::truthy(author.at("memberId")));
        let blocked = member
            || others.iter().filter(|name| **name != "author").any(|name| set(name))
            || options.get("scheduleId").is_some_and(|id| !id.is_null())
            || options.get("also").and_then(Value::as_array).is_some_and(|rows| !rows.is_empty());
        (!blocked && (options.get("ownerInstruction") == Some(&Value::Bool(true)) || set("voiceId"))).then_some(id)
    }

    fn withdraw(&self, ws: &Arc<Workspace>, chat: &str, offer: &str) {
        if self.bridge.offer().is_some_and(|(id, _, offered, _)| id == offer && offered == chat) {
            self.bridge.dismiss(ws, chat);
        }
    }
}

/// The payment and merchant tools of a turn.
struct Tools {
    feature: Arc<PaymentsFeature>,
}

impl ToolSource for Tools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<CoreTurn>) -> Vec<Tool> {
        let feature = &self.feature;
        let catalog = turn.state().more.yes("catalog");
        let mine = feature.bridge.turn_of(ws, turn);
        let mut tools = Vec::new();
        for spec in feature.agent.tools_for(&mine, catalog) {
            let (agent, name, who) = (feature.agent.clone(), spec.name, mine.clone());
            tools.push(
                Tool::new(spec.name, spec.description, spec.parameters, move |used: Use| {
                    let (agent, who) = (agent.clone(), who.clone());
                    async move { agent.call_tool(&who, name, &used.args).await.map(Answer::Text).map_err(refused) }
                })
                .family("payments"),
            );
        }
        if catalog || !feature.bridge.member(ws, turn) {
            for spec in feature.merchant.tools_for(&mine, catalog) {
                let (merchant, name, who) = (feature.merchant.clone(), spec.name, mine.clone());
                let tool = Tool::new(spec.name, spec.description, spec.parameters, move |used: Use| {
                    let (merchant, who) = (merchant.clone(), who.clone());
                    async move { merchant.call_tool(&who, name, &used.args).await.map(Answer::Text) }
                })
                .family("merchant")
                .asks();
                tools.push(if spec.read_only { tool.reads() } else { tool.writes() });
            }
        }
        tools
    }
}
