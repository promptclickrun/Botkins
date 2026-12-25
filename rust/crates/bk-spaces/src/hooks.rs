//! What the spaces and the board ask of other parts of the host.
//!
//! The JavaScript host reaches them through the workspace (`ws.proactive`, `ws.hillClimber`, the link,
//! `feed-upkeep.mjs`). Their crates are not here, so this crate says what it needs in one trait whose
//! methods answer for a host without that part. Whoever wires the host implements it with the real ones.
//! A method that is given `state` is called while the state is held: it must not ask the workspace for it again.

use std::sync::Arc;

use bk_base::{Error, JsonMut, Result, Value};
use bk_core::{BoxFuture, Workspace};
use bk_state::State;

/// A host that has none of the other parts.
#[derive(Debug, Default, Clone, Copy)]
pub struct Alone;

impl Hooks for Alone {}

/// The link, the proactive helper, the hill climber and the upkeep of the Feed, as the spaces and the board see them.
pub trait Hooks: Send + Sync {
    // ── the link's part of what the owner's own window does with spaces ──

    /// What the owner is sent for a space they read: `answer` with what the link adds (when the owner last opened it).
    fn space_content(&self, _ws: &Arc<Workspace>, answer: Value) -> Value {
        answer
    }
    /// The owner made a space: the link pins it for them.
    fn space_made(&self, _ws: &Arc<Workspace>, _id: &str) {}
    /// The owner deleted a space: the link drops its sharing.
    fn space_removed(&self, _ws: &Arc<Workspace>, _id: &str) {}
    /// A panel became an app of its own (`to`) and takes the sharing of the space it was in (`from`).
    fn space_inherited(&self, _ws: &Arc<Workspace>, _from: &str, _to: &str) {}
    /// What a person did in a space, for the alerts. Whether the link took it; when it did not, the event waits in the queue of
    /// [`Spaces::take_space_events`](crate::Spaces::take_space_events).
    fn space_event(&self, _event: &Value) -> bool {
        false
    }

    /// The tool scopes a space had for a bot are no longer needed (`clearSpaceToolScopes`).
    fn clear_space_tool_scopes(&self, _state: &mut State, _id: &str) {}
    /// Takes a chat away with all that belongs to it. The default removes it from the state after every feature has been told.
    fn delete_chat(&self, ws: &Arc<Workspace>, chat: &str) -> BoxFuture<Result<()>> {
        let (ws, chat) = (ws.clone(), chat.to_owned());
        Box::pin(async move {
            let features = ws.every_feature();
            let mut state = ws.write();
            if state.chat(&chat).is_none() {
                return Err(Error::new("Unknown chat"));
            }
            for feature in &features {
                feature.chats_go(&ws, &mut state, std::slice::from_ref(&chat));
            }
            state.remove_chat(&chat);
            Ok(())
        })
    }

    // ── the board ──

    /// A Feed Brief changed: queues one background check for the person. Whether one was queued.
    fn queue_brief_check(&self, _ws: &Arc<Workspace>, _state: &State, _person: &str) -> bool {
        false
    }
    /// The bots of a person that are active in Proactive and watch the person's context.
    fn watching_bots(&self, _state: &State, _person: &str) -> Vec<String> {
        Vec::new()
    }
    /// Whether the person's learning policy is on.
    fn learning_enabled(&self) -> bool {
        false
    }
    /// Whether a card is in a space that only the owner has and nobody else can open: the only place a vote may train.
    fn private_board_item(&self, _state: &State, _item: &Value) -> bool {
        false
    }
    /// Records the owner's vote on a card for the Feed taste, when learning is on.
    fn record_board_rating(&self, _state: &State, _item: &Value, _person: &str) {}
    /// A vote on a card a proactive check posted.
    fn proactive_feedback(&self, _ws: &Workspace, _state: &mut State, _bot: &str, _run: &str, _person: &str, _rating: &Value) {}
    /// An answer to a recommendation a proactive check posted.
    fn proactive_action(&self, _bot: &str, _person: &str, _run: &str, _status: &str) {}
    /// A skill the hill climber learned becomes a skill of every bot, with the person's yes. Called with the state let go:
    /// sharing reads and writes it.
    fn promote(&self, _ws: &Arc<Workspace>, _skill: &Value) -> Result<()> {
        Ok(())
    }
    /// Brings a retired idea back (`undoRetiredIdea` of `feed-upkeep.mjs`), in two steps. This one does what takes long: call it
    /// with a copy of the state, while the state is free. Then [`Returning::make`] does the rest. The default does what is done
    /// without a ledger of upkeep: [`undo_retired_idea`].
    fn returning(&self, _state: &State, id: &str, now: i64, by: Option<&str>) -> Result<Box<dyn Returning>> {
        Ok(Box::new(Plain { id: id.to_owned(), now, by: by.map(str::to_owned) }))
    }
}

/// A retired idea on its way back. Let it go when the state is free again.
pub trait Returning {
    /// Opens the idea. False when it isn't retired: nothing has changed then.
    fn make(&mut self, state: &mut State) -> Result<bool>;
}

struct Plain {
    id: String,
    now: i64,
    by: Option<String>,
}

impl Returning for Plain {
    fn make(&mut self, state: &mut State) -> Result<bool> {
        undo_retired_idea(state, &self.id, self.now, self.by.as_deref())
    }
}

/// How long an idea lasts when its bot gave it no end: 14 days.
pub const IDEA_DEFAULT_TTL_MS: i64 = 14 * 24 * 60 * 60 * 1000;

/// The change a retired idea goes through when it is brought back, without the ledger of upkeep that would hold the exact
/// inverse of the retirement: it is open again, and not retired again at once. The space is touched. False when it isn't retired.
pub fn undo_retired_idea(state: &mut State, id: &str, now: i64, by: Option<&str>) -> Result<bool> {
    let board = state.key_mut("board").as_array_mut();
    let Some(item) = board.and_then(|items| items.iter_mut().find(|item| item.get("id").and_then(Value::as_str) == Some(id))) else {
        return Err(Error::new("Unknown board item."));
    };
    if item.get("status").and_then(Value::as_str) != Some("retired") {
        return Ok(false);
    }
    let reason = item.get("retiredReason").and_then(Value::as_str).map(str::to_owned);
    item.put("status", "open");
    item.drop_field("retiredAt");
    item.drop_field("retiredReason");
    // Prevents retiring it again on the next daily pass after an explicit undo.
    if item.get("expiresAt").and_then(Value::as_f64).is_some_and(|at| at <= now as f64) {
        item.put("expiresAt", now + IDEA_DEFAULT_TTL_MS);
    }
    if matches!(reason.as_deref(), Some("task_done" | "task_cancelled" | "event_passed")) {
        item.put("autoRetirePaused", true);
    }
    match by.filter(|by| !by.is_empty()) {
        Some(by) => item.put("by", by),
        None => item.drop_field("by"),
    }
    item.put("updatedAt", now);
    let space = item.get("spaceId").and_then(Value::as_str).map(str::to_owned);
    if let Some(space) = space {
        crate::spaces::touch(state, &space, now);
    }
    Ok(true)
}
