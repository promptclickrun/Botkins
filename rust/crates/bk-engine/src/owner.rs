//! Going on with the person's own channel turn.
//!
//! A message from the person's own account on a channel has their approval level (`Engine::submit_from_owner`), and so
//! does what goes on with that turn: a helper's late result, the same turn after a failure or a restart, and the message
//! sent again. It is read from the messages and runs in the state, never from options.

use bk_base::Json;
use bk_core::{OUTSIDE_MESSAGE, OWNER, Workspace, queued, rules};
use bk_state::State;

/// On the run of a result's turn, which has no message in its chat: the run of the person's own channel message that it
/// goes back to. Only Botkins writes it (`send::NOT_KEPT`).
pub(crate) const OWNERS_RUN: &str = "ownersRun";

/// The run of the person's own channel message that `run` is, or goes back to, while going on with it is still theirs:
/// "Your account" is still filled in, and nobody else has written in the chat since that turn began.
pub(crate) fn owners_run(ws: &Workspace, state: &State, chat: &str, run: &str) -> Option<String> {
    let chat = state.chat(chat)?;
    let run = state.run(run)?;
    let message_of = |id: &str| {
        let run = state.run(id)?;
        rules::message_of_run(chat, run).map(|at| (at, run.id.as_str()))
    };
    let (at, origin) = message_of(&run.id).or_else(|| message_of(run.extra.text(OWNERS_RUN)?))?;
    if !chat.messages.get(at)?.extra.truthy("channelOwner") || ws.channels().owner_mark(chat).is_none() {
        return None;
    }
    let written = chat.messages.since(at).any(|message| message.role == "user" && is_someone_elses(&message.extra, message.words()));
    let waiting = queued(state, &chat.id).iter().any(|item| is_someone_elses(item, item.text("text").unwrap_or_default()));
    (!written && !waiting).then(|| origin.to_owned())
}

/// Whether a message is somebody else's: an outside sender's on the channel, a guest's, a team member's or another
/// agent's. What the person types in Botkins is theirs.
fn is_someone_elses(message: &impl Json, text: &str) -> bool {
    !message.truthy("channelOwner")
        && (message.at("author").filled("memberId").is_some_and(|member| member != OWNER)
            || message.truthy("from")
            || message.truthy("agentOrigin")
            || text.starts_with(OUTSIDE_MESSAGE))
}
