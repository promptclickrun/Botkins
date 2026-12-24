//! What the payments ask of the workspace (`payment-followup.mjs`, `shop-wallet.mjs` and
//! `purchase-plans.mjs` as they use `ws`): what the vault keeps for them, which chat may hear of an
//! order, and the line the bot writes there.
//!
//! Everything is looked up in the state as it is when it is asked, never from a copy kept earlier.
//! The workspace is held weakly. The assembly wraps this host in `ShopHost` for browser checkout.

use std::{
    path::PathBuf,
    sync::{Arc, Weak},
};

use bk_base::{Json, Value, json, now_ms};
use bk_core::{Vault, Workspace};
use bk_payments::{host::Host, util::digest};
use bk_secure::vault::SharedVault;
use bk_state::{Chat, Message, State};
/// The host around the payments.
pub struct FollowupHost {
    ws: Weak<Workspace>,
    dir: PathBuf,
    vault: Arc<SharedVault>,
}

impl FollowupHost {
    pub fn new(ws: &Arc<Workspace>, vault: Arc<SharedVault>) -> Arc<Self> {
        Arc::new(Self { ws: Arc::downgrade(ws), dir: ws.dir().to_path_buf(), vault })
    }

    /// Adds a line from the bot to the chat and marks it unread, but only while the chat is the
    /// person's own and on this fork. True when it was added.
    pub(crate) fn post_assistant_line(&self, chat_id: &str, bot_id: &str, fork_id: &str, text: &str) -> bool {
        let Some(ws) = self.ws.upgrade() else { return false };
        let mut state = ws.write();
        let fits = state.chat(chat_id).is_some_and(|chat| chat.bots().any(|bot| bot == bot_id) && fork_of(chat) == fork_id && own(&ws, &state, chat));
        fits && post(&mut state, chat_id, bot_id, text)
    }
}

/// The chat is the person's own: nobody else is in it, no channel and no outside agent.
pub(crate) fn own(ws: &Workspace, state: &State, chat: &Chat) -> bool {
    !chat.is_archived() && chat.extra.list("externalAgentIds").is_empty() && ws.people(state).is_owner_only(chat)
}

/// The fork the chat is on. A chat that was never forked is on "".
pub(crate) fn fork_of(chat: &Chat) -> &str {
    chat.extra.text("activeFork").unwrap_or("")
}

/// Whether `owner` is the digest of this chat, bot and fork. A chat that was never forked is
/// named with no fork or with an empty one, as the order was placed.
fn names(chat: &Chat, bot: &str, owner: &str) -> bool {
    let named = |fork: Value| digest(&json!([chat.id, bot, fork])) == owner;
    match chat.extra.text("activeFork") {
        Some(fork) => named(fork.into()),
        None => named(Value::Null) || named("".into()),
    }
}

fn post(state: &mut State, chat: &str, bot: &str, text: &str) -> bool {
    let Some(chat) = state.chat_mut(chat) else { return false };
    let time = now_ms();
    chat.messages.push(Message { role: "assistant".into(), text: Some(text.into()), time: Some(time), bot_id: Some(bot.into()), ..Message::default() });
    chat.time = time;
    chat.unread = Some(true);
    true
}

impl Host for FollowupHost {
    fn dir(&self) -> PathBuf {
        self.dir.clone()
    }

    fn vault(&self) -> Arc<dyn Vault> {
        self.vault.clone()
    }

    fn changed(&self) {
        if let Some(ws) = self.ws.upgrade() {
            ws.mark("live");
        }
    }

    fn tell_owner_chat(&self, chat_id: &str, bot_id: &str, owner: &str, text: &str) -> bool {
        let Some(ws) = self.ws.upgrade() else { return false };
        let mut state = ws.write();
        let fits =
            state.chat(chat_id).is_some_and(|chat| chat.bot_ids.is_none() && chat.bot_id == bot_id && own(&ws, &state, chat) && names(chat, bot_id, owner));
        fits && post(&mut state, chat_id, bot_id, text)
    }

    /// The vault gives no list of its own: this is what it keeps about each entry, never a secret.
    fn vault_ids(&self, owner: &str) -> Vec<String> {
        let held = self.vault.0.lock();
        held.list().iter().filter(|entry| entry.text("owner") == Some(owner)).filter_map(|entry| entry.text("id").map(str::to_owned)).collect()
    }
}

#[cfg(test)]
mod tests {
    use bk_base::{JsonMut, Map};
    use bk_core::{Headless, Opening};
    use bk_state::Bot;
    use tokio_util::sync::CancellationToken;

    use super::*;

    const RECEIPTS: &str = "checkout-receipts";

    struct World {
        ws: Arc<Workspace>,
        host: Arc<FollowupHost>,
        _dir: tempfile::TempDir,
    }

    /// One bot "pip" and the owner's chat "c1" with it, on no fork.
    fn world() -> World {
        let dir = tempfile::tempdir().expect("a folder");
        let closing = CancellationToken::new();
        let opening = Opening { dir: dir.path().join("workspace"), version: "test".into(), host: Arc::new(Headless::default()), scrub: None, closing };
        let ws = Workspace::open(opening).expect("a workspace");
        let store = bk_credentials::vault::Vault::new(dir.path().join("vault"), None).expect("a vault");
        let vault = Arc::new(SharedVault(Arc::new(parking_lot::Mutex::new(store)), Arc::new(|| {})));
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
            state.push_chat(Chat { id: "c1".into(), bot_id: "pip".into(), ..Chat::default() });
        }
        let host = FollowupHost::new(&ws, vault);
        World { ws, host, _dir: dir }
    }

    impl World {
        fn change(&self, change: impl FnOnce(&mut Chat)) {
            change(self.ws.write().chat_mut("c1").expect("the chat"));
        }

        fn fork(&self, fork: &str) {
            self.change(|chat| {
                chat.extra.insert("activeFork".into(), fork.into());
            });
        }

        fn said(&self) -> Vec<String> {
            let state = self.ws.read();
            let chat = state.chat("c1").expect("the chat");
            chat.messages.iter().filter(|message| message.role == "assistant").filter_map(|message| message.text.clone()).collect()
        }

        fn tell(&self, fork: Value) -> bool {
            self.host.tell_owner_chat("c1", "pip", &digest(&json!(["c1", "pip", fork])), "Purchase: confirmed.")
        }
    }

    #[test]
    fn a_line_reaches_the_chat_the_order_was_placed_from() {
        let world = world();
        world.fork("f1");
        assert!(world.tell("f1".into()));
        assert_eq!(world.said(), ["Purchase: confirmed."]);
        let state = world.ws.read();
        let chat = state.chat("c1").expect("the chat");
        assert_eq!(chat.unread, Some(true));
        let last = chat.messages.last().expect("the line");
        assert_eq!((last.role.as_str(), last.bot_id.as_deref()), ("assistant", Some("pip")));
    }

    #[test]
    fn a_chat_that_was_never_forked_is_named_without_a_fork() {
        let world = world();
        assert!(world.tell(Value::Null));
        assert!(world.tell("".into()));
        assert_eq!(world.said().len(), 2);
        assert!(!world.tell("f1".into()));
    }

    #[test]
    fn a_stale_or_moved_chat_hears_nothing() {
        let world = world();
        world.fork("f1");
        let old = digest(&json!(["c1", "pip", "f1"]));
        world.fork("f2");
        assert!(!world.host.tell_owner_chat("c1", "pip", &old, "late"));
        assert!(!world.host.post_assistant_line("c1", "pip", "f1", "late"));
        assert!(!world.host.tell_owner_chat("c1", "other", &digest(&json!(["c1", "other", "f2"])), "wrong bot"));
        assert!(!world.host.post_assistant_line("c1", "other", "f2", "wrong bot"));
        assert!(!world.host.tell_owner_chat("gone", "pip", &digest(&json!(["gone", "pip", "f2"])), "no chat"));
        assert!(!world.host.post_assistant_line("gone", "pip", "f2", "no chat"));
        assert!(world.said().is_empty());
        assert!(world.host.post_assistant_line("c1", "pip", "f2", "now"));
        assert_eq!(world.said(), ["now"]);
    }

    #[test]
    fn a_chat_that_is_no_longer_private_hears_nothing() {
        type Change = fn(&mut Chat);
        let spoiled: [(&str, Change); 4] = [
            ("archived", |chat| chat.archived = Some(true)),
            ("a member's", |chat| chat.created_by = Some("member".into())),
            ("a channel", |chat| {
                chat.extra.insert("channel".into(), true.into());
            }),
            ("an outside agent", |chat| {
                chat.extra.insert("externalAgentIds".into(), json!(["agent"]));
            }),
        ];
        for (what, spoil) in spoiled {
            let world = world();
            world.change(spoil);
            assert!(!world.tell(Value::Null), "told {what} chat");
            assert!(!world.host.post_assistant_line("c1", "pip", "", "x"), "posted in {what} chat");
            assert!(world.said().is_empty(), "{what}");
        }
        let group = world();
        group.change(|chat| chat.bot_ids = Some(vec!["pip".into(), "wren".into()]));
        assert!(!group.tell(Value::Null), "a Shop order is told only in a chat of one bot");
        assert!(group.host.post_assistant_line("c1", "pip", "", "x"), "a plan's line reaches a group the bot is in");
        let world = world();
        world.ws.set_team(json!({"chats": {"c1": ["member"]}}));
        assert!(!world.tell(Value::Null));
        assert!(!world.host.post_assistant_line("c1", "pip", "", "x"));
        assert!(world.said().is_empty());
    }

    #[test]
    fn the_workspace_is_not_kept_alive_by_the_host() {
        let world = world();
        let host = world.host.clone();
        let ws = Arc::downgrade(&world.ws);
        drop(world.ws);
        assert!(ws.upgrade().is_none());
        assert!(!host.tell_owner_chat("c1", "pip", "", "x"));
        host.changed();
    }

    #[test]
    fn the_vault_lists_the_ids_of_one_owner() {
        let world = world();
        let keep = |id: &str, owner: &str| {
            let mut about = Map::new();
            about.put("owner", owner);
            about.put("kind", "payment-receipt");
            about.put("label", "Checkout status");
            world.host.vault().put(id, "secret", about).expect("kept");
        };
        keep("receipt-pay_a", RECEIPTS);
        keep("receipt-pay_b", RECEIPTS);
        keep("plan-one", "wallet-order-plans");
        let mut ids = world.host.vault_ids(RECEIPTS);
        ids.sort();
        assert_eq!(ids, ["receipt-pay_a", "receipt-pay_b"]);
        assert_eq!(world.host.vault_ids("wallet-order-plans"), ["plan-one"]);
        assert!(world.host.vault_ids("nobody").is_empty());
        assert_eq!(world.host.vault().get("receipt-pay_a").as_deref(), Some("secret"));
    }
}
