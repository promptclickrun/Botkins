//! Chats that are kept apart from the computer: a member whose role says so has their turns answered
//! in a container that reaches nothing, by a model with no tools.
//!
//! Follows desktop/desktop/team-isolation.mjs.

use bk_base::{Json, Map, Result, Value, js, refuse};
use bk_core::{OWNER, Workspace};
use bk_state::{Chat, State};

/// Whether a chat is kept apart: it was before, or one of its people has such a role.
pub(crate) fn is_isolated(ws: &Workspace, state: &State, chat: &Chat, writer: Option<&str>) -> bool {
    let people = ws.people(state);
    let of = people.of(chat);
    let apart = |id: &str| id != OWNER && bk_team::roles::role_of_member(&people.team, id).is_some_and(|role| role.truthy("isolated"));
    chat.extra.yes("isolated") || apart(&of.created_by) || writer.is_some_and(apart) || of.invited.iter().any(|id| apart(id))
}

/// Refuses a member's message in a chat that is no longer theirs, and what an isolated chat can't
/// take. Asked again when a waiting message is about to start: the team may have changed.
pub(crate) fn check(ws: &Workspace, state: &State, chat: &Chat, text: &str, options: &Map) -> Result<()> {
    let member = options.at("author").filled("memberId").filter(|id| *id != OWNER);
    let isolated = is_isolated(ws, state, chat, member);
    if let Some(member) = member {
        let team = ws.team();
        let there = bk_team::authorize::member_in_chat(&team, &bk_core::people::chat_card(chat), member);
        let may_chat = bk_team::roles::role_of_member(&team, member).is_some_and(|role| bk_team::roles::has_action(role.at("perms"), "agents", "chat"));
        if !there || !may_chat {
            refuse!("This chat is no longer shared with your role.");
        }
    }
    if !isolated {
        return Ok(());
    }
    let listed = |value: &Value| value.as_array().is_some_and(|list| !list.is_empty());
    let special = chat.bot_ids.as_ref().is_some_and(|bots| !bots.is_empty())
        || ["projectChat", "channel", "hostDispatch", "helper"].iter().any(|key| chat.extra.truthy(key))
        || chat.schedules.as_ref().is_some_and(|schedules| !schedules.is_empty());
    let more = listed(options.at("attachments"))
        || listed(options.at("mentions"))
        || options.truthy("agent")
        || !options.at("scheduleId").is_null()
        || options.truthy("workflowRunId")
        || options.text("delivery") == Some("interrupt")
        || js::trim_start(text).starts_with('/');
    if special || more {
        refuse!("Use a single-bot text chat without commands, mentions or uploads for isolated work.");
    }
    if ws.active.has(&chat.id) {
        refuse!("Wait for this isolated turn to finish before sending again.");
    }
    Ok(())
}
