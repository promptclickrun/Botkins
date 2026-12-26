//! "Approve all" means no approval cards. Every card that asks before a bot's own change goes
//! through [`Asks::approval`], and one that asks whatever the setting is through
//! [`Asks::always_ask`], which says why. [`Asks::request`] is for everything that isn't a
//! permission, so a new card can't forget the setting.
//!
//! The person's own Approvals instructions are the only exception, and the bot follows those by
//! asking. Payments, `use_credential` and a public recipe submission have their own rules.
//!
//! Follows desktop/desktop/approval-mode.mjs.

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_state::{Chat, Run, State};

use crate::{Asking, Asks, Sender, Workspace, people::agent_origin, rules, turns::Turn};

/// Whether the approvals of `chat` answer for the person, in a run that `sender` started.
///
/// Never infer this from the raw setting: channel caps and inheritance live in [`rules::approval`].
/// Member turns and other agents' turns can't borrow the owner's approval.
pub fn approves(ws: &Workspace, state: &State, chat: &Chat, run: Option<&Run>, sender: &Sender) -> bool {
    rules::approval(state, chat, sender, |chat| ws.channels().tool_profile(chat)) == "all"
        && run.is_none_or(|run| agent_origin(&run.extra).is_none())
        && sender.agent().is_none()
        && !ws.people(state).access(chat, sender).member
}

/// [`approves`] for a turn that is under way, a helper's too.
pub fn mode_approves(ws: &Workspace, turn: &Turn) -> bool {
    let state = ws.read();
    let run = turn.run(&state, Run::clone);
    turn.see(&state, |chat| approves(ws, &state, chat, run.as_ref(), &turn.sender))
}

impl Asks {
    /// The person's answer to a permission card, or a yes without one when the chat's approvals are
    /// set to Approve all.
    pub async fn approval(self: &Arc<Self>, ws: &Arc<Workspace>, asking: Asking) -> Value {
        if let Some(turn) = &asking.turn
            && turn.is_live()
            && !ws.is_closing()
            && !asking.cancel.is_cancelled()
            && mode_approves(ws, turn)
        {
            return json!({"action": "approve", "byMode": true});
        }
        self.put_up(ws, asking).await
    }

    /// The person's answer to a permission card that Approve all doesn't answer. `why` is for whoever
    /// reads the code: the rule that holds instead.
    pub async fn always_ask(self: &Arc<Self>, ws: &Arc<Workspace>, asking: Asking, why: &'static str) -> Value {
        debug_assert!(!why.is_empty(), "a card that always asks says why");
        self.put_up(ws, asking).await
    }

    /// Shows a question, a form or a request for secrets, and waits for the answer.
    pub async fn request(self: &Arc<Self>, ws: &Arc<Workspace>, asking: Asking) -> Value {
        debug_assert!(asking.view.text("kind") != Some("permission"), "a permission is asked with `approval`, or with `always_ask` and the reason");
        self.put_up(ws, asking).await
    }
}

#[cfg(test)]
mod tests {
    use bk_base::{JsonMut, Map, json};
    use bk_state::Bot;
    use tokio_util::sync::CancellationToken;

    use super::*;
    use crate::{Begin, Headless, Opening, Responder};

    struct World {
        ws: Arc<Workspace>,
        _dir: tempfile::TempDir,
    }

    fn world(mode: &str, chat: Chat, run: Run) -> World {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "1.2.3".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let mut state = ws.write();
        state.settings_mut().put("approval", mode);
        state.bots_mut().push(Bot { id: "bot".into(), ..Bot::default() });
        state.add_chat(Chat { id: "c".into(), bot_id: "bot".into(), ..chat });
        state.add_run(Run { id: "r".into(), chat_id: "c".into(), ..run });
        drop(state);
        World { ws, _dir: dir }
    }

    /// What a card answers when the person says no, and how many cards there were.
    async fn ask(world: &World, sender: Sender, always: bool) -> (String, usize) {
        let ws = &world.ws;
        let turn = Turn::new(ws, Begin { chat_id: "c".into(), run_id: "r".into(), bot_id: "bot".into(), sender, ..Begin::default() });
        let view = Map::from_iter([("kind".into(), json!("permission")), ("title".into(), json!("May it?"))]);
        let asking = Asking { chat: "c".into(), bot: "bot".into(), turn: Some(turn.clone()), view, cancel: turn.cancel.clone(), ..Asking::default() };
        let (asks, there) = (ws.asks.clone(), ws.clone());
        let answer = tokio::spawn(async move { if always { asks.always_ask(&there, asking, "a test").await } else { asks.approval(&there, asking).await } });
        let mut asked = 0;
        while !answer.is_finished() {
            for card in ws.asks.views() {
                asked += 1;
                ws.asks.respond(ws, card.text("id").unwrap(), json!({"action": "deny"}), &Responder::host()).unwrap();
            }
            tokio::task::yield_now().await;
        }
        (answer.await.unwrap().text("action").unwrap().to_owned(), asked)
    }

    #[tokio::test]
    async fn approve_all_answers_the_owners_card_and_only_that_one() {
        let of = |mode| world(mode, Chat::default(), Run::default());
        assert_eq!(ask(&of("all"), Sender::default(), false).await, ("approve".into(), 0));
        for mode in ["ask", "read", "assisted"] {
            assert_eq!(ask(&of(mode), Sender::default(), false).await, ("deny".into(), 1), "{mode}");
        }
        let member = Sender { author: Some(Map::from_iter([("memberId".into(), json!("sam"))])), ..Sender::default() };
        assert_eq!(ask(&of("all"), member, false).await, ("deny".into(), 1), "someone else in the chat");
        assert_eq!(ask(&of("all"), Sender::default(), true).await, ("deny".into(), 1), "a card with a rule of its own");
    }

    #[tokio::test]
    async fn the_chats_own_setting_counts_and_a_channel_never_borrows_it() {
        let chat = |mode: &str| Chat { approval: Some(mode.into()), ..Chat::default() };
        assert_eq!(ask(&world("ask", chat("all"), Run::default()), Sender::default(), false).await, ("approve".into(), 0));
        assert_eq!(ask(&world("all", chat("ask"), Run::default()), Sender::default(), false).await, ("deny".into(), 1));
        let mut channel = chat("all");
        channel.extra.insert("channel".into(), json!({"kind": "telegram"}));
        assert_eq!(ask(&world("all", channel, Run::default()), Sender::default(), false).await, ("deny".into(), 1));
    }

    #[tokio::test]
    async fn another_agents_turn_never_uses_the_owners_approve_all() {
        let from = || json!({"kind": "agent", "id": "t3", "name": "T3"}).as_object().unwrap().clone();
        let own = Sender { agent_origin: Some(from()), ..Sender::default() };
        assert_eq!(ask(&world("all", Chat::default(), Run::default()), own, false).await, ("deny".into(), 1));
        let run = Run { extra: Map::from_iter([("agentOrigin".into(), Value::Object(from()))]), ..Run::default() };
        assert_eq!(ask(&world("all", Chat::default(), run), Sender::default(), false).await, ("deny".into(), 1));
    }

    #[tokio::test]
    #[should_panic(expected = "a permission is asked with `approval`")]
    async fn a_permission_that_forgets_the_setting_fails_its_first_test() {
        let World { ws, _dir } = world("ask", Chat::default(), Run::default());
        let view = Map::from_iter([("kind".into(), json!("permission"))]);
        ws.asks.request(&ws, Asking { chat: "c".into(), view, ..Asking::default() }).await;
    }
}
