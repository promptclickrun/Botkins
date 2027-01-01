//! Where a finished routine run's reply goes: the routine's own chat, a chat, the Feed, Ideas or Goals, or nowhere.
//!
//! Follows `deliver` and `chatTarget` of desktop/desktop/routines.mjs. Delivery never fails the run: a failure is
//! noted on it ("Not delivered: …").

use std::{collections::HashSet, sync::Arc};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, now_ms, refuse};
use bk_cards::path_detector::find_path_spans;
use bk_core::{Sender, Workspace};
use bk_state::{Chat, Message, State};

use crate::{
    cadence::{board_text, chat_problem},
    routines::{Routines, new_chat, person_of},
};

/// What the finished run's chat said, as a destination takes it.
struct Reply {
    text: String,
    surfaces: Option<Vec<Value>>,
    from_cards: bool,
}

/// The reply of a run: the closing message, the media its updates named, and the cards.
fn reply_of(chat: &Chat, run: &str) -> Option<Reply> {
    let of_run = |message: &&Message| message.run_id.as_deref() == Some(run) && message.role == "assistant";
    let closing = bk_core::rules::complete_answer(chat, run);
    let interims: Vec<&Message> =
        chat.messages.iter().filter(|message| of_run(message) && message.interim == Some(true) && !message.extra.truthy("voiceId")).collect();
    let base = closing.as_ref().map(|answer| js::trim(&answer.text()).to_owned()).unwrap_or_default();
    let mut seen: HashSet<String> =
        if base.contains("MEDIA:") { find_path_spans(&base).into_iter().filter(|span| span.media).map(|span| span.path).collect() } else { HashSet::new() };
    let mut media_lines = Vec::new();
    for message in &interims {
        let Some(text) = message.text.as_deref().filter(|text| text.contains("MEDIA:")) else { continue };
        for span in find_path_spans(text) {
            if !span.media || !seen.insert(span.path.clone()) {
                continue;
            }
            media_lines.push(js::slice(text, span.start, span.end).to_owned());
        }
    }
    // The cards of the updates and the reply, a later one of the same surface taking the place of the earlier.
    let mut surfaces: Vec<Value> = Vec::new();
    for message in interims.iter().copied().chain(closing.iter().flat_map(|answer| answer.parts.iter().copied())) {
        for surface in message.extra.list("a2uiSurfaces") {
            if surface.is_null() || surface.truthy("deleted") {
                continue;
            }
            match surfaces.iter_mut().find(|held| held.at("surfaceId") == surface.at("surfaceId")) {
                Some(held) => *held = surface.clone(),
                None => surfaces.push(surface.clone()),
            }
        }
    }
    let surfaces = (!surfaces.is_empty()).then_some(surfaces);
    let from_cards =
        closing.is_some_and(|answer| answer.parts.iter().all(|message| message.extra.truthy("textFromCards"))) && media_lines.is_empty() && surfaces.is_some();
    let mut parts = media_lines;
    if !base.is_empty() && !from_cards {
        parts.push(base.clone());
    }
    let joined = js::trim(&parts.join("\n\n")).to_owned();
    let text = if joined.is_empty() && from_cards { base } else { joined };
    (!text.is_empty() || surfaces.is_some()).then_some(Reply { text, surfaces, from_cards })
}

/// The chat a routine's reply goes to: the one chosen, else the bot's latest chat that the routine's creator is in.
/// Makes one, theirs, when there is none.
pub fn chat_target(ws: &Workspace, state: &mut State, bot: &str, deliver: &Value, title: &str, created_by: Option<&str>) -> Result<String> {
    let person = person_of(created_by).to_owned();
    let chosen = {
        let people = ws.people(state);
        if let Some(id) = deliver.text("chatId").filter(|id| !id.is_empty()) {
            if let Some(problem) = chat_problem(state.chat(id), bot, Some(&people), Some(&person)) {
                return Err(Error::new(problem));
            }
            Some(id.to_owned())
        } else {
            let mut latest: Option<&Chat> = None;
            for chat in state.chats() {
                if (chat.is_main() && chat.messages.is_empty()) || chat_problem(Some(chat), bot, Some(&people), Some(&person)).is_some() {
                    continue;
                }
                if latest.is_none_or(|held| chat.time > held.time) {
                    latest = Some(chat);
                }
            }
            latest.map(|chat| chat.id.clone())
        }
    };
    if let Some(id) = chosen {
        return Ok(id);
    }
    rules_bot(state, bot)?;
    let chat = new_chat(bot, title, now_ms(), created_by);
    let id = chat.id.clone();
    state.add_chat(chat);
    Ok(id)
}

fn rules_bot(state: &State, bot: &str) -> Result<()> {
    bk_core::rules::bot(state, bot).map(|_| ())
}

/// What a delivery changed, for what has to happen once the state is let go.
#[derive(Default)]
pub struct Delivered {
    /// The chat a message was added to.
    pub posted_in: Option<String>,
}

impl Routines {
    /// Sends a finished routine run's reply where its routine says. A failure is noted on the run.
    pub fn deliver(&self, ws: &Arc<Workspace>, chat_id: &str, run_id: &str, check: Option<&Value>) {
        let done = {
            let mut state = ws.write();
            self.deliver_in(ws, &mut state, chat_id, run_id, check)
        };
        if let Some(chat) = done.posted_in {
            self.outside.messages_added(ws, &chat);
        }
    }

    fn deliver_in(&self, ws: &Arc<Workspace>, state: &mut State, chat_id: &str, run_id: &str, check: Option<&Value>) -> Delivered {
        let Some(run) = state.run(run_id) else { return Delivered::default() };
        let schedule = run.extra.at("scheduleId").clone();
        if schedule.is_null() || run.status != "Completed" || run.extra.truthy("delivery") {
            return Delivered::default();
        }
        let Some(chat) = state.chat(chat_id) else { return Delivered::default() };
        let Some(entry) = chat.schedules.iter().flatten().find(|entry| entry.at("id") == &schedule && entry.truthy("routine")).cloned() else {
            return Delivered::default();
        };
        let deliver = entry.at("deliver");
        if !bk_base::json::truthy(deliver) || deliver.text("to") == Some("none") {
            return Delivered::default();
        }
        let Some(reply) = reply_of(chat, run_id) else { return Delivered::default() };
        let (bot, chat_created_by) = (chat.bot_id.clone(), chat.created_by.clone());
        let maker = entry.text("createdBy").map(str::to_owned).or(chat_created_by);
        let proactive = run.extra.truthy("proactive");
        let mut done = Delivered::default();
        let outcome = self.deliver_try(ws, state, chat_id, run_id, &entry, &bot, maker.as_deref(), proactive, check, &reply, &mut done);
        if let Err(error) = outcome
            && let Some(run) = state.run_mut(run_id)
        {
            run.detail = Some(format!("Not delivered: {}", error.message()));
        }
        done
    }

    #[allow(clippy::too_many_arguments)]
    fn deliver_try(
        &self,
        ws: &Arc<Workspace>,
        state: &mut State,
        chat_id: &str,
        run_id: &str,
        entry: &Value,
        bot: &str,
        maker: Option<&str>,
        proactive: bool,
        check: Option<&Value>,
        reply: &Reply,
        done: &mut Delivered,
    ) -> Result<()> {
        let deliver = entry.at("deliver");
        let mut to = deliver.text("to").unwrap_or_default().to_owned();
        let person = person_of(maker).to_owned();
        let outside = &self.outside;
        if proactive && (check.is_none() || !outside.proactive().delivery_allowed(state, bot, &person, run_id)) {
            if let Some(run) = state.run_mut(run_id) {
                run.extra.put("silent", true);
                run.extra.put("notify", false);
            }
            return Ok(());
        }
        if proactive {
            let allowed = state.chat(chat_id).is_some_and(|chat| outside.proactive().current(state, chat, &person));
            if !allowed {
                refuse!("This proactive check is no longer available.");
            }
            // A restored run may still carry the old overflow mute. The recipient's current notification setting
            // wins, including a mute set during the check.
            if let Some(run) = state.run_mut(run_id) {
                if entry.no("notify") {
                    run.extra.put("notify", false);
                } else if check.is_some_and(|check| check.truthy("capped")) {
                    run.extra.drop_field("notify");
                }
            }
        }
        if proactive && to == "feed" && !self.feed_is_private(ws, state, chat_id, bot, &person) {
            to = "chat".into();
        }
        let delivery = if to == "chat" {
            let target = if proactive {
                outside.proactive().chat_target(ws, state, bot, &person).ok_or_else(|| Error::new("This proactive check is no longer available."))?
            } else {
                chat_target(ws, state, bot, deliver, entry.text("name").unwrap_or_default(), maker)?
            };
            let time = now_ms();
            let alert = proactive.then(|| outside.proactive().alert_of(state, run_id, check));
            let mut message = Message {
                role: "assistant".into(),
                text: Some(if reply.text.is_empty() { "Interactive UI".into() } else { reply.text.clone() }),
                time: Some(time),
                ..Message::default()
            };
            if reply.from_cards {
                message.extra.insert("textFromCards".into(), true.into());
            }
            if let Some(surfaces) = &reply.surfaces {
                message.extra.insert("a2uiSurfaces".into(), surfaces.clone().into());
            }
            // Which routine sent it, so the chat can keep it with its other updates ("chat-updates-v1").
            if !proactive {
                message.extra.insert("fromRoutine".into(), json!({"id": entry.at("id"), "name": entry.at("name")}));
            }
            if let Some(alert) = alert {
                message.extra.insert("proactiveRunId".into(), run_id.into());
                message.extra.insert("alert".into(), alert);
            }
            let from = entry.text("name").unwrap_or_default().to_owned();
            let chat = state.chat_mut(&target).ok_or_else(|| Error::new("Unknown chat"))?;
            chat.messages.push(message);
            chat.time = time;
            chat.unread = Some(true);
            // The message was written in the routine's own chat, so the session behind this chat has not seen it.
            // It is told at its next turn, or the bot would not know what the person is answering.
            let mut posted: Vec<Value> = chat.extra.list("posted").to_vec();
            posted.push(json!({"text": js::head(&reply.text, 6000), "from": from, "time": time}));
            let keep = posted.len().saturating_sub(5);
            chat.extra.insert("posted".into(), posted.split_off(keep).into());
            done.posted_in = Some(target.clone());
            json!({"to": to, "chatId": target})
        } else {
            // The card goes to the Feed, Ideas or Goals of the person the routine is: a member's routine never writes
            // into the owner's. A proactive alert is the bot's own word: the card names the bot, not a routine.
            let (title, body) = board_text(&reply.text);
            let mut card = json!({"kind": to, "title": title, "body": body});
            if let Some(category) = deliver.as_object().and_then(|fields| fields.get("category")).cloned() {
                card.put("category", category);
            }
            if !proactive {
                card.put("source", entry.at("name").clone());
            }
            if proactive && let Some(check) = check {
                if !check.at("deliveryProvenance").is_null() {
                    card.put("provenance", check.at("deliveryProvenance").clone());
                }
                if check.number("deliveryDeadlineAt").is_some_and(f64::is_finite) {
                    card.put("deadlineAt", check.at("deliveryDeadlineAt").clone());
                }
            }
            let space = outside.spaces().for_cards(state, person_of(maker), &to).and_then(|space| space.text("id").map(str::to_owned));
            let extra = json!({"fetchedUrls": check.map_or(Value::Null, |check| check.at("fetchedUrls").clone()), "person": person, "isMember": person != bk_core::OWNER});
            let id = outside.post_card(state, bot, &card, space.as_deref(), &person, &extra)?;
            if proactive {
                let alert = outside.proactive().alert_of(state, run_id, check);
                outside.mark_card(state, &id, &json!({"proactiveRunId": run_id, "alert": alert}));
            }
            json!({"to": to, "itemId": id})
        };
        if let Some(run) = state.run_mut(run_id) {
            run.extra.put("delivery", delivery);
        }
        if proactive && let Some(keys) = check.map(|check| check.at("receiptKeys")).filter(|keys| bk_base::json::truthy(keys)) {
            outside.proactive().receipt(state, bot, &person, keys, now_ms());
        }
        Ok(())
    }

    /// Whether a proactive alert may go to the person's own Feed: a space only they can write in, of a bot they see.
    fn feed_is_private(&self, ws: &Arc<Workspace>, state: &State, chat_id: &str, bot: &str, person: &str) -> bool {
        let spaces = self.outside.spaces();
        let Some(space) = spaces.for_cards(state, person, "feed") else { return false };
        if !spaces.sees_bot(state, person, bot) {
            return false;
        }
        let team = ws.team();
        let id = space.text("id").unwrap_or_default();
        if bk_team::space_rules::space_share(&team, id).access != "private" {
            return false;
        }
        if team.list("members").iter().any(|member| member.text("id").is_some_and(|member| member != person && spaces.can(state, &space, member).is_some())) {
            return false;
        }
        if !matches!(spaces.can(state, &space, person), Some("own" | "edit")) {
            return false;
        }
        if person == bk_core::OWNER {
            return true;
        }
        state.chat(chat_id).is_some_and(|chat| ws.people(state).turn(chat, &Sender::default()).sees())
    }
}
