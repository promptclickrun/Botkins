//! Learning and workflows both write to the board owned by Spaces.

use std::sync::{Arc, Weak};

use bk_base::{Error, Json, Map, Result, Value, json};
use bk_core::Workspace;
use bk_learning::links::Board as LearningBoard;
use bk_routines::outside::Spaces as SpaceRules;
use bk_spaces::{
    Spaces, board,
    spaces::{OWNER, maker_of},
};
use bk_state::{Docs, State};
use bk_team::space_rules::space_share;
use bk_workflows::collab::Board as WorkflowBoard;

/// The workspace's installed board, shared by learning and workflows without owning either service.
pub struct Boards {
    ws: Weak<Workspace>,
    spaces: Weak<Spaces>,
}

impl Boards {
    pub fn new(ws: &Arc<Workspace>, spaces: &Arc<Spaces>) -> Arc<Self> {
        Arc::new(Self { ws: Arc::downgrade(ws), spaces: Arc::downgrade(spaces) })
    }

    fn spaces_for(&self, ws: &Arc<Workspace>) -> Result<Arc<Spaces>> {
        ws.open_for_work()?;
        if self.ws.as_ptr() != Arc::as_ptr(ws) {
            return Err(Error::new("This board belongs to another workspace."));
        }
        self.spaces.upgrade().ok_or_else(|| Error::new("Today isn't available here."))
    }

    fn post_to_owner(&self, ws: &Arc<Workspace>, bot: &str, card: &Value) -> Result<Value> {
        let spaces = self.spaces_for(ws)?;
        spaces.post(ws, &mut ws.write(), bot, card, None, &board::PostOpts::default())
    }

    /// Matches the desktop's `privateBoardItem`. The caller already holds state.
    pub fn is_private_space(&self, state: &State, id: &str) -> bool {
        if id.is_empty() {
            return false;
        }
        let (Some(ws), Some(spaces)) = (self.ws.upgrade(), self.spaces.upgrade()) else { return false };
        let Some(space) = state.doc(Docs::Spaces, id) else { return false };
        let team = ws.team();
        maker_of(space) == OWNER
            && space_share(&team, id).access == "private"
            && !team.list("members").iter().filter_map(|member| member.filled("id")).any(|person| person != OWNER && spaces.rules.can(space, person).is_some())
    }

    /// The owner's current Feed; it is created by Spaces at migration, not by a reader.
    pub fn owner_feed_space(&self, state: &State) -> Option<String> {
        let spaces = self.spaces.upgrade()?;
        SpaceRules::for_cards(&*spaces.rules, state, OWNER, "feed")?.filled("id").map(str::to_owned)
    }

    fn mark_promotion(&self, ws: &Arc<Workspace>, item: &str, promote: &Value) -> Result<()> {
        let spaces = self.spaces_for(ws)?;
        let mut state = ws.write();
        let card = board::item(&state, item)?;
        let ideas = SpaceRules::for_cards(&*spaces.rules, &state, OWNER, "idea");
        let (Some(bot), Some(name)) = (promote.filled("botId"), promote.filled("name")) else {
            return Err(Error::new("A skill promotion needs a bot and a skill name."));
        };
        if card.text("kind") != Some("idea")
            || card.text("botId") != Some(bot)
            || ideas.as_ref().and_then(|space| space.filled("id")).is_none_or(|id| card.text("spaceId") != Some(id))
        {
            return Err(Error::new("Only the bot's idea on the owner's board can offer a skill promotion."));
        }
        spaces.mark_card(&mut state, item, &json!({"promote": {"botId": bot, "name": name}}));
        Ok(())
    }
}

impl LearningBoard for Boards {
    fn is_private(&self, state: &State, item: &Value) -> bool {
        item.filled("spaceId").is_some_and(|id| self.is_private_space(state, id))
    }

    fn feed_space(&self, state: &State) -> Option<String> {
        self.owner_feed_space(state)
    }

    fn post(&self, ws: &Arc<Workspace>, bot: &str, card: Map) -> Option<Value> {
        match self.post_to_owner(ws, bot, &Value::Object(card)) {
            Ok(item) => Some(item),
            Err(error) => {
                tracing::warn!(%error, "Could not post a learning card");
                None
            }
        }
    }

    fn mark_promotable(&self, ws: &Arc<Workspace>, item: &str, promote: Value) {
        if let Err(error) = self.mark_promotion(ws, item, &promote) {
            tracing::warn!(%error, "Could not mark a learning card for promotion");
        }
    }
}

impl WorkflowBoard for Boards {
    fn post(&self, ws: &Arc<Workspace>, bot_id: &str, item: Value) -> Result<Value> {
        self.post_to_owner(ws, bot_id, &item)
    }
}

#[cfg(test)]
mod tests {
    use std::{path::Path, sync::Mutex};

    use bk_core::{Args, Call, Caller, Headless, Opening, Registry};
    use bk_spaces::{
        hooks::{Alone, Hooks},
        spaces::for_cards,
    };
    use bk_state::Bot;
    use tokio_util::sync::CancellationToken;

    use super::*;

    struct World {
        ws: Arc<Workspace>,
        spaces: Arc<Spaces>,
        boards: Arc<Boards>,
        workflows: Arc<bk_workflows::Workflows>,
        dir: tempfile::TempDir,
    }

    fn open(dir: &Path) -> Arc<Workspace> {
        Workspace::open(Opening {
            dir: dir.into(),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap()
    }

    impl World {
        fn new(hooks: Arc<dyn Hooks>, link: bool) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let ws = open(dir.path());
            let mut registry = Registry::default();
            let spaces = bk_spaces::install_with(&ws, &mut registry, hooks, link);
            let workflows = bk_workflows::install(&ws, &mut registry);
            let boards = Boards::new(&ws, &spaces);
            workflows.set_board(boards.clone());
            {
                let mut state = ws.write();
                for feature in ws.every_feature() {
                    feature.migrate(&mut state);
                }
                state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
            }
            ws.set_registry(registry);
            ws.set_team(json!({"members": [{"id": "member"}]}));
            Self { ws, spaces, boards, workflows, dir }
        }

        fn builtin(&self, person: &str, kind: &str) -> String {
            for_cards(&mut self.ws.write(), &self.ws.team(), person, kind).unwrap().text("id").unwrap().to_owned()
        }

        fn post_learning(&self, card: Value) -> Value {
            LearningBoard::post(&*self.boards, &self.ws, "pip", card.as_object().unwrap().clone()).unwrap()
        }
    }

    #[tokio::test]
    async fn both_boards_use_one_store_and_ignore_incoming_space_and_promotion_fields() {
        let w = World::new(Arc::new(Alone), true);
        let member_feed = w.builtin("member", "feed");
        let report = w.post_learning(json!({"kind": "feed", "title": "Learned", "source": "Self-improvement", "spaceId": member_feed}));
        assert_eq!(report.text("source"), Some("Self-improvement"));
        let board = w.workflows.around().board;
        let owner_goal = w.builtin(OWNER, "goal");
        let member_goal = w.builtin("member", "goal");
        let goal = board
            .post(
                &w.ws,
                "pip",
                json!({"kind": "goal", "title": "Read more", "category": "other", "spaceId": member_goal, "promote": {"botId": "pip", "name": "review"}}),
            )
            .unwrap();
        assert_eq!(goal.text("spaceId"), Some(owner_goal.as_str()));
        assert_eq!(goal.text("category"), Some("other"));
        assert!(!goal.has("promote"));
        assert_eq!(board.post(&w.ws, "pip", json!({"kind": "invalid", "title": "No"})).unwrap_err().message(), "Use feed, idea or goal.");
        assert_eq!(report.text("spaceId").map(str::to_owned), LearningBoard::feed_space(&*w.boards, &w.ws.read()));
        let expected = json!([goal, report]);
        assert_eq!(w.ws.read().key("board"), &expected);
        // Dropping the last handle signals the writer but doesn't join it.
        w.ws.store().stop().await.unwrap();
        let World { ws, spaces, boards, workflows, dir } = w;
        drop((ws, spaces, boards, workflows));
        let reopened = open(dir.path());
        assert_eq!(reopened.read().key("board"), &expected);
    }

    #[test]
    fn only_a_real_owner_space_without_other_readers_is_private() {
        let w = World::new(Arc::new(Alone), true);
        let member_feed = w.builtin("member", "feed");
        let state = w.ws.read();
        let owner_feed = LearningBoard::feed_space(&*w.boards, &state).unwrap();
        let owner_card = json!({"spaceId": owner_feed});
        assert!(LearningBoard::is_private(&*w.boards, &state, &owner_card));
        for item in [json!({"spaceId": member_feed}), json!({"spaceId": "missing"}), json!({})] {
            assert!(!LearningBoard::is_private(&*w.boards, &state, &item));
        }
        for access in ["members", "team", "link"] {
            w.ws.set_team(json!({"members": [{"id": "member"}], "spaces": {owner_feed.clone(): {"access": access}}}));
            assert!(!LearningBoard::is_private(&*w.boards, &state, &owner_card), "{access}");
        }
        drop(state);

        let plain = World::new(Arc::new(Alone), false);
        let state = plain.ws.read();
        let feed = plain.boards.owner_feed_space(&state).unwrap();
        assert!(!LearningBoard::is_private(&*plain.boards, &state, &json!({"spaceId": feed})), "members can edit built-ins without Link");
    }

    #[derive(Default)]
    struct Promotions(Mutex<Vec<Value>>);

    impl Hooks for Promotions {
        fn promote(&self, _: &Arc<Workspace>, skill: &Value) -> Result<()> {
            self.0.lock().unwrap().push(skill.clone());
            Ok(())
        }
    }

    #[tokio::test]
    async fn promotion_is_only_marked_on_the_owners_idea_and_requires_the_owners_yes() {
        let hooks = Arc::new(Promotions::default());
        let w = World::new(hooks.clone(), false);
        let idea = w.post_learning(json!({"kind": "idea", "title": "Share a learned skill?"}));
        let id = idea.text("id").unwrap();
        let member_ideas = w.builtin("member", "idea");
        let member_idea =
            w.spaces.post_card(&mut w.ws.write(), "pip", &json!({"kind": "idea", "title": "My idea"}), Some(&member_ideas), &Value::Null).unwrap();
        let promote = json!({"botId": "pip", "name": "review"});
        LearningBoard::mark_promotable(&*w.boards, &w.ws, &member_idea, promote.clone());
        assert!(!board::item(&w.ws.read(), &member_idea).unwrap().has("promote"));
        LearningBoard::mark_promotable(&*w.boards, &w.ws, id, promote.clone());
        assert_eq!(board::item(&w.ws.read(), id).unwrap().at("promote"), &promote);
        let act = |person: &str, action: &str| Call {
            ws: w.ws.clone(),
            method: "boardAct".into(),
            args: Args(vec![id.into(), action.into()]),
            caller: Caller { person: person.into(), device: None },
            cancel: CancellationToken::new(),
        };
        assert_eq!(w.ws.call(act("member", "yes")).await.unwrap_err().message(), "Only the owner shares a skill with every bot.");
        w.ws.call(act(OWNER, "read")).await.unwrap();
        assert!(hooks.0.lock().unwrap().is_empty());
        assert_eq!(board::item(&w.ws.read(), id).unwrap().text("status"), Some("open"));
        w.ws.call(act(OWNER, "yes")).await.unwrap();
        assert_eq!(*hooks.0.lock().unwrap(), vec![promote]);
        assert_eq!(board::item(&w.ws.read(), id).unwrap().text("status"), Some("done"));
    }

    #[test]
    fn a_retained_adapter_does_not_keep_its_services_alive() {
        let w = World::new(Arc::new(Alone), true);
        let boards = w.boards.clone();
        let ws = Arc::downgrade(&w.ws);
        let spaces = Arc::downgrade(&w.spaces);
        drop(w);
        assert!(ws.upgrade().is_none());
        assert!(spaces.upgrade().is_none());
        let other = World::new(Arc::new(Alone), true);
        assert!(WorkflowBoard::post(&*boards, &other.ws, "pip", json!({"kind": "feed", "title": "Wrong host"})).is_err());
        assert!(other.ws.read().key("board").as_array().unwrap().is_empty());
    }
}
