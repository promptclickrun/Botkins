//! The `resolve_location` tool: where the person of a turn is, by the first source that knows, and
//! which source that was. The order and the words are `bk_talk::time_location`'s; this brings the
//! sources: the message's own location (kept in memory for the turn), a fresh look on the person's
//! phone, the last place their phone passed, and the address they wrote in the bot's USER.md.
//!
//! Follows `resolveLocationTool` in desktop/desktop/workspace.mjs.

use std::sync::{Arc, Weak};

use bk_base::{Json, Value, js, json};
use bk_core::{Answer, OWNER, Registry, Tool, ToolSource, Turn, Use, Workspace, people::is_routine_chat};
use bk_engine::TurnEngine;
use bk_mac::phone::PhoneTools;
use bk_memory::profile_files::read_known_profile;
use bk_talk::time_location::{LocationContext, clean_stated_location, extract_home_address_from_user_md, resolve_location};

const RESOLVE_LOCATION: &str = "resolve_location";
const DESCRIPTION: &str = "Resolve the person's current location using Botkins' location resolution order: \
    (1) stated in chat, (2) location shared in a message, (3) fresh phone read (interactive chats only), \
    (4) last seen place, (5) home address. Always returns which source was used. Never save precise location to memory or cards.";

/// The last place the owner's phone came to or left: `{ label, event, at }`, or null.
pub type LastSeen = Arc<dyn Fn() -> Value + Send + Sync>;

/// Where the location comes from.
pub struct Location {
    pub engine: Weak<TurnEngine>,
    pub phone: Arc<PhoneTools>,
    pub last_seen: LastSeen,
}

/// Gives bots `resolve_location`.
pub fn install(registry: &mut Registry, location: Location) {
    registry.tools(Arc::new(Source(Arc::new(location))));
}

struct Source(Arc<Location>);

impl ToolSource for Source {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        if !offered(ws, turn) {
            return Vec::new();
        }
        let schema = json!({
            "type": "object",
            "properties": {
                "stated_in_chat": {"type": "string", "description": "Location explicitly stated by the person in this chat, if any."},
                "detail": {"type": "string", "enum": ["city", "exact"], "description": "Phone location granularity when step 3 runs (default city)."},
            },
            "additionalProperties": false,
        });
        let location = self.0.clone();
        let tool = Tool::new(RESOLVE_LOCATION, DESCRIPTION, schema, move |used: Use| {
            let location = location.clone();
            async move { Ok(Answer::Text(js::stringify(&location.resolve(&used).await))) }
        });
        vec![tool.family("profile")]
    }
}

/// What the turn is, as far as a location goes.
struct Standing {
    private: bool,
    owner: bool,
    interactive: bool,
}

/// Said by what a chat and its run are, not by the chat's history: every turn asks.
fn standing(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Standing {
    let state = ws.read();
    let people = ws.people(&state);
    let run = turn.run(&state, |run| run.clone());
    let (private, person, own_chat) = turn.see(&state, |chat| {
        let person = people.turn_person(chat, &turn.sender, run.as_ref());
        (people.is_private_chat_of(chat, &person), person, !chat.extra.truthy("helper") && !is_routine_chat(chat))
    });
    // A run that nobody waits in front of never has the person's phone asked.
    let unattended = run.as_ref().map(bk_state::Doc::to_map).is_some_and(|run| {
        ["panelId", "taskId", "proactive", "workflowRunId"].iter().any(|field| run.truthy(field))
            || !run.at("scheduleId").is_null()
            || run.at("recovery").truthy("proactiveCheck")
    });
    Standing { private, owner: private && person == OWNER, interactive: private && own_chat && !unattended }
}

/// Only in a chat that the turn's person has to themselves, and not in a helper's or for a panel.
fn offered(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
    // The list of tools a bot can be set up with doesn't have this one: it is nobody's to switch.
    if turn.state().more.yes("catalog") || !standing(ws, turn).private {
        return false;
    }
    let state = ws.read();
    let helper = turn.see(&state, |chat| chat.extra.truthy("helper"));
    let panel = turn.run(&state, |run| run.panel_id.as_deref().is_some_and(|id| !id.is_empty()));
    !helper && panel != Some(true)
}

/// The last location written with a message of the chat: an earlier version kept it there. A long
/// history is looked through by the database, off this thread.
async fn written(ws: &Arc<Workspace>, chat: &str) -> Value {
    let (store, chat) = (ws.store().clone(), chat.to_owned());
    store.settle().await;
    let found = tokio::task::spawn_blocking(move || store.last_written(&chat, "location")).await;
    found.ok().and_then(Result::ok).flatten().unwrap_or_default()
}

impl Location {
    async fn resolve(&self, used: &Use) -> Value {
        let (ws, turn) = (&used.ws, &used.turn);
        let standing = standing(ws, turn);
        let stated = used.args.at("stated_in_chat");
        let shared = match self.engine.upgrade().filter(|_| standing.private).and_then(|engine| engine.location(&turn.run_id)) {
            Some(told) => told,
            None if standing.private && clean_stated_location(stated).is_none() => written(ws, &turn.chat_id).await,
            None => Value::Null,
        };
        let home = standing.owner.then(|| read_known_profile(ws.dir(), &turn.speaking(), "USER.md").ok()).flatten();
        let context = LocationContext {
            private_chat: standing.private,
            stated_in_chat: stated.clone(),
            message_location: shared,
            interactive: standing.interactive,
            last_seen: if standing.owner { (self.last_seen)() } else { Value::Null },
            home_address: home.and_then(|text| extract_home_address_from_user_md(&text)).map_or(Value::Null, Value::from),
            ..LocationContext::default()
        };
        let detail = if used.args.text("detail") == Some("exact") { "exact" } else { "city" };
        let read = standing.interactive.then_some(|| async move { Ok(self.phone.read_location(ws, turn, detail).await?.unwrap_or_default()) });
        resolve_location(&context, read).await
    }
}

#[cfg(test)]
mod tests {
    use bk_core::{Begin, Headless, Opening};
    use bk_state::{Bot, Chat, Message, Run};
    use tokio_util::sync::CancellationToken;

    use super::*;

    struct Alone;
    impl bk_mac::seams::Around for Alone {}

    fn open(folder: &std::path::Path) -> Arc<Workspace> {
        let host = Arc::new(Headless::default());
        Workspace::open(Opening { dir: folder.into(), version: "1.0.0".into(), host, scrub: None, closing: CancellationToken::new() }).expect("a workspace")
    }

    #[tokio::test]
    async fn a_long_history_is_not_read_to_offer_the_tool_nor_to_find_a_location_in_it() {
        let folder = tempfile::tempdir().expect("a folder");
        {
            let ws = open(folder.path());
            let mut chat = Chat { id: "c1".into(), bot_id: "pip".into(), ..Chat::default() };
            chat.messages =
                (0..100_000).map(|at| Message::new(if at % 2 == 0 { "user" } else { "assistant" }, format!("message {at}"), at)).collect::<Vec<_>>().into();
            for (at, location) in [(2, json!({"city": "Bergen"})), (40, json!({"city": "Oslo", "latitude": 59.9, "longitude": 10.7})), (60, Value::Null)] {
                chat.messages.get_mut(at).expect("the message").extra.insert("location".into(), location);
            }
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
            state.push_chat(chat);
            state.add_run(Run { id: "r1".into(), chat_id: "c1".into(), bot_id: Some("pip".into()), status: "Working".into(), ..Run::default() });
            drop(state);
            ws.store().stop().await.expect("saved");
        }
        let ws = open(folder.path());
        let turn = Turn::new(&ws, Begin { chat_id: "c1".into(), run_id: "r1".into(), bot_id: "pip".into(), ..Begin::default() });
        let around: Arc<dyn bk_mac::seams::Around> = Arc::new(Alone);
        let location =
            Location { engine: Weak::new(), phone: PhoneTools::new(Arc::new(|| None), Arc::new(move || around.clone())), last_seen: Arc::new(|| Value::Null) };
        let tools = Source(Arc::new(location)).tools(&ws, &turn);
        assert_eq!(tools.iter().map(|tool| tool.name.as_str()).collect::<Vec<_>>(), [RESOLVE_LOCATION]);
        let ask = |args: Value| {
            let used = Use { ws: ws.clone(), turn: turn.clone(), call_id: "1".into(), args, cancel: CancellationToken::new() };
            let answer = tools[0].run(used);
            async move {
                match answer.await.expect("an answer") {
                    Answer::Text(text) => js::parse(&text).expect("JSON"),
                    _ => panic!("the answer is text"),
                }
            }
        };
        let found = ask(json!({})).await;
        assert_eq!((found.text("source"), found.at("location").text("city")), (Some("message_location"), Some("Oslo")), "{found}");
        let stated = ask(json!({"stated_in_chat": "Lisbon"})).await;
        assert_eq!((stated.text("source"), stated.at("location").text("label")), (Some("stated_in_chat"), Some("Lisbon")), "{stated}");
        #[cfg(debug_assertions)]
        assert_eq!(ws.store().message_page_reads(), 0, "the history stays on disk");
        assert_eq!(ws.read().chat("c1").expect("the chat").messages.in_memory(), 6);
    }
}
