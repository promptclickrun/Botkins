//! Where a guest's browser comes in: what the phone link asks of the workspace. Follows the same part
//! of desktop/desktop/guests.mjs. Every request is checked again here.

use std::sync::Arc;

use bk_base::{Json, JsonMut as _, Value, json, now_ms, uuid};
use bk_core::{Workspace, people::person_name};

use crate::{
    Answer, Fail, Guests,
    owner::guest_name,
    refused, refused_saying,
    store::{Link, channel_for, random, same, secret_hash},
    view::{bot_ids, clean, fold},
};

/// For one link.
const MAX_GUESTS: usize = 20;

impl Guests {
    /// Where a link points, as the phone link says it: `{ url, room, key }`, or nothing while the relay is off.
    pub fn set_address(&self, ws: &Workspace, address: &Value) {
        let part = |key: &str| address.text(key);
        let next = match (part("url"), part("room"), part("key")) {
            (Some(url), Some(room), Some(key)) => json!({ "url": url, "room": room, "key": key }),
            _ => Value::Null,
        };
        let mut kept = self.kept.lock();
        if next == kept.address {
            return;
        }
        kept.address = next;
        if let Err(error) = self.save(ws, &kept) {
            tracing::warn!("Guest links could not be kept: {error}");
        }
    }

    /// A browser opened a link. `hash` is the secret's: the phone link never hands the secret on.
    /// Without a name, and with no `visitor` from an earlier visit, it answers what to show beside the
    /// question for one.
    pub fn enter(&self, ws: &Arc<Workspace>, asked: &Value) -> Answer<Value> {
        let id = asked.text("linkId").unwrap_or_default();
        let mut kept = self.kept.lock();
        // A wrong secret learns nothing, not even that the link was there.
        let known = kept.link(id).is_some_and(|link| link.text("hash").zip(asked.text("hash")).is_some_and(|(held, given)| same(held, given)));
        if !known {
            return refused("gone");
        }
        let link = kept.live(ws, id)?.clone();
        let visitor = asked.text("visitor").filter(|visitor| !visitor.is_empty()).map(secret_hash);
        let held = visitor.and_then(|visitor| {
            let guest = link.list("guests").iter().find(|guest| guest.text("key").is_some_and(|key| same(key, &visitor)))?;
            guest.text("id").map(str::to_owned)
        });
        let now = now_ms();
        let mut made = None;
        let guest = match held {
            Some(guest) => guest,
            None => {
                let wanted = guest_name(asked.at("name"));
                if wanted.is_empty() {
                    let (title, purpose) = {
                        let state = ws.read();
                        let Some(channel) = channel_for(&state, &link) else { return refused("gone") };
                        (channel.title.clone(), channel.purpose.clone())
                    };
                    let suggested = if link.list("guests").is_empty() { link.text("name").unwrap_or_default() } else { "" };
                    let access = link.get("access").cloned().unwrap_or(Value::Null);
                    let channel = json!({ "title": clean(ws, &title, 200), "purpose": clean(ws, &purpose, 2000) });
                    return Ok(json!({ "ask": true, "channel": channel, "access": access, "suggested": suggested }));
                }
                Self::free_name(ws, &kept.links, &link, &wanted)?;
                if link.list("guests").len() >= MAX_GUESTS {
                    return refused("full");
                }
                let key = random::<24>();
                let guest = uuid();
                let entry = json!({ "id": guest, "name": wanted, "key": secret_hash(&key), "firstVisitAt": now });
                if let Some(link) = kept.link_mut(id) {
                    let guests = link.entry("guests").or_insert_with(|| json!([]));
                    if let Value::Array(guests) = guests {
                        guests.push(entry);
                    }
                }
                made = Some(key);
                guest
            }
        };
        let mut epoch = Value::Null;
        if let Some(link) = kept.link_mut(id) {
            visit(link, &guest, now);
            epoch = link.get("epoch").cloned().unwrap_or(Value::Null);
        }
        self.save(ws, &kept)?;
        drop(kept);
        ws.mark("guests");
        let mut answer = json!({ "who": { "linkId": id, "guestId": guest, "epoch": epoch } });
        if let Some(key) = made {
            answer.put("visitor", key);
        }
        Ok(answer)
    }

    /// Nobody in the channel is called this already: "Guest" is always beside the name, and the name
    /// misleads nobody either.
    fn free_name(ws: &Arc<Workspace>, links: &[Link], link: &Link, wanted: &str) -> Answer<()> {
        let mine = fold(wanted);
        if mine.is_empty() {
            return refused_saying("name", "Use letters or numbers in your name.");
        }
        let team = ws.team();
        let state = ws.read();
        let Some(channel) = channel_for(&state, link) else { return refused("gone") };
        let others = channel.chat.map(|chat| ws.people(&state).team_of(chat).invited).unwrap_or_default();
        let ids = bot_ids(&channel);
        let mut taken: Vec<String> = ["owner", "botkins", "guest"].map(str::to_owned).to_vec();
        taken.extend(state.bots().iter().filter(|bot| bot.hidden != Some(true) && ids.contains(&bot.id)).map(|bot| bot.name.clone()));
        taken.extend(std::iter::once("owner").chain(others.iter().map(String::as_str)).map(|person| person_name(&team, person)));
        let here = links.iter().filter(|other| channel_for(&state, other).is_some_and(|found| found.id == channel.id));
        taken.extend(here.flat_map(|other| other.list("guests")).filter_map(|guest| guest.text("name")).map(str::to_owned));
        if taken.iter().any(|name| !name.is_empty() && fold(name) == mine) {
            return refused_saying("name", "Someone here already uses that name. Add an initial or a last name.");
        }
        Ok(())
    }

    /// One request of a guest who is in. `who` is what [`Guests::enter`] gave the phone link.
    pub async fn call(self: &Arc<Self>, ws: &Arc<Workspace>, who: &Value, op: &str, args: &Value) -> Answer<Value> {
        let link_id = who.text("linkId").unwrap_or_default().to_owned();
        let (link, guest) = {
            let mut kept = self.kept.lock();
            let link = kept.live(ws, &link_id)?;
            // A replaced secret ends what the old one opened.
            if link.get("epoch") != who.get("epoch") {
                return refused("off");
            }
            let found = link.list("guests").iter().find(|guest| guest.text("id").is_some() && guest.text("id") == who.text("guestId"));
            let Some(guest) = found.cloned() else { return refused("gone") };
            let now = now_ms();
            if guest.at("lastVisitAt").as_f64().is_some_and(|last| now as f64 - last > 60_000.0)
                && let Some(link) = kept.link_mut(&link_id)
            {
                visit(link, guest.text("id").unwrap_or_default(), now);
                self.save(ws, &kept)?;
            }
            (kept.live(ws, &link_id)?.clone(), guest)
        };
        let empty = json!({});
        let input = if args.is_object() { args } else { &empty };
        match op {
            "view" if input.at("wait") == &Value::Bool(true) => self.news(ws, &link_id, who.at("epoch"), &guest, input).await,
            "view" => self.changes(ws, &link, &guest, input),
            "page" => self.page(ws, &link, input.at("id")),
            "file" => self.file(ws, &link, input),
            "send" => self.send(ws, &link_id, &guest, input),
            "upload" => self.upload(ws, &link_id, guest.text("id").unwrap_or_default(), input),
            _ => refused("bad"),
        }
    }

    /// What the phone link asks, answered as data: a refusal crosses by its code.
    pub fn answered(answer: Answer<Value>) -> Value {
        match answer {
            Ok(value) => json!({ "ok": value }),
            Err(Fail::Refused(code, message)) => {
                let mut out = json!({ "refused": code });
                if let Some(message) = message {
                    out.put("message", message);
                }
                out
            }
            Err(Fail::Broken(error)) => {
                tracing::warn!("A guest's request failed: {error}");
                json!({ "refused": "busy" })
            }
        }
    }
}

/// Notes that a guest of a link was here.
fn visit(link: &mut Link, guest: &str, now: i64) {
    link.insert("lastVisitAt".into(), now.into());
    if let Some(Value::Array(guests)) = link.get_mut("guests")
        && let Some(guest) = guests.iter_mut().find(|held| held.text("id") == Some(guest))
    {
        guest.put("lastVisitAt", now);
    }
}
