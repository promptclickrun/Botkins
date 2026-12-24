//! The owner's side of guest links: make, change, renew, turn off, look. Follows the same part of
//! desktop/desktop/guests.mjs. Every call here is the owner's: bk-team lets nobody else make them.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut as _, Map, Result, Value, json, now_ms};
use bk_core::{Call, QUEUES, Registry, Workspace, channel::channel_of, people::agent_text, queued};

use crate::{
    DAY, Guests,
    store::{Kept, Link, channel_for, id_of, random, secret_hash, state_of},
};

pub(crate) const DEFAULT_DAYS: i64 = 7;
pub(crate) const MAX_DAYS: i64 = 90;
/// For one channel, those that still work.
const MAX_LINKS: usize = 20;

/// A name as everyone sees it: one line, nothing invisible, up to 40 characters.
pub(crate) fn guest_name(value: &Value) -> String {
    agent_text(value.as_str(), 40)
}

/// "read" or "write", which is also what nothing said means.
pub(crate) fn access_of(value: Option<&Value>) -> Result<&'static str> {
    match value {
        None => Ok("write"),
        Some(Value::String(access)) if access == "write" => Ok("write"),
        Some(Value::String(access)) if access == "read" => Ok("read"),
        _ => Err(Error::new("Choose what the guest can do: read, or read and write.")),
    }
}

/// When a link ends.
pub(crate) fn expiry(value: Option<&Value>, now: i64) -> Result<i64> {
    let Some(value) = value.filter(|value| !value.is_null()) else { return Ok(now + DEFAULT_DAYS * DAY) };
    let Some(at) = value.as_f64().filter(|at| *at > now as f64) else { return Err(Error::new("Choose a time in the future for the link to expire.")) };
    if at > (now + MAX_DAYS * DAY + 60_000) as f64 {
        return Err(Error::new(format!("A guest link lasts up to {MAX_DAYS} days.")));
    }
    Ok((at + 0.5).floor() as i64)
}

pub(crate) fn register(registry: &mut Registry, guests: &Arc<Guests>) {
    fn channel(call: &Call) -> &str {
        call.args.text(0).unwrap_or_default()
    }
    fn link(call: &Call) -> &str {
        call.args.text(1).unwrap_or_default()
    }
    let me = guests.clone();
    registry.answer("guestLinks", move |call| me.list(&call.ws, channel(call)));
    let me = guests.clone();
    registry.answer("createGuestLink", move |call| me.create(&call.ws, channel(call), call.args.at(1), false));
    let me = guests.clone();
    registry.answer("updateGuestLink", move |call| me.update(&call.ws, channel(call), link(call), call.args.at(2)));
    let me = guests.clone();
    // Ending a link may stop a reply that runs, which needs the runtime these answers are on.
    registry.call("renewGuestLink", move |call| {
        let me = me.clone();
        async move { me.renew(&call.ws, channel(&call), link(&call)) }
    });
    let me = guests.clone();
    registry.call("turnOffGuestLink", move |call| {
        let me = me.clone();
        async move { me.turn_off(&call.ws, channel(&call), link(&call)) }
    });
    let me = guests.clone();
    registry.work("previewGuests", move |call| me.preview(&call.ws, channel(call)));
}

impl Guests {
    /// The id of the channel a name means.
    pub(crate) fn channel_id(ws: &Workspace, reference: &str) -> Result<String> {
        channel_of(&ws.read(), reference).map(|channel| channel.id.to_owned()).ok_or_else(|| Error::new("This channel no longer exists."))
    }

    /// A channel guests can join now: its conversation is there from the start, so the preview and the
    /// guest see the same one.
    pub(crate) fn open_channel(&self, ws: &Workspace, reference: &str) -> Result<String> {
        let project = {
            let state = ws.read();
            let channel = channel_of(&state, reference).ok_or_else(|| Error::new("This channel no longer exists."))?;
            let project = channel.project.and_then(|project| project.text("id")).map(str::to_owned);
            if let Some(chat) = channel.chat
                && !(chat.extra.truthy("projectChat") && project.is_some())
            {
                if chat.archived == Some(true) {
                    return Err(Error::new("This channel is archived. Take it out of the archive to invite guests."));
                }
                return Ok(channel.id.to_owned());
            }
            project.ok_or_else(|| Error::new("This channel no longer exists."))?
        };
        bk_projects::projects::project_chat(&mut ws.write(), &project, &Value::Null, now_ms())?;
        Self::channel_id(ws, reference)
    }

    /// The links of one channel.
    pub(crate) fn links_of<'a>(ws: &Workspace, kept: &'a Kept, reference: &str) -> Result<Vec<&'a Link>> {
        let id = Self::channel_id(ws, reference)?;
        let state = ws.read();
        Ok(kept.links.iter().filter(|link| channel_for(&state, link).is_some_and(|channel| channel.id == id)).collect())
    }

    pub(crate) fn find(ws: &Workspace, kept: &Kept, reference: &str, id: &str) -> Result<Link> {
        Self::links_of(ws, kept, reference)?.into_iter().find(|link| id_of(link) == id).cloned().ok_or_else(|| Error::new("This guest link no longer exists."))
    }

    /// A link as the owner sees it.
    pub(crate) fn shown(kept: &Kept, link: &Link) -> Value {
        let mut out = Map::new();
        let copy = |out: &mut Map, from: &str, to: &str| {
            if let Some(value) = link.get(from) {
                out.insert(to.into(), value.clone());
            }
        };
        for key in ["id", "name", "access"] {
            copy(&mut out, key, key);
        }
        out.insert("state".into(), state_of(link, now_ms()).into());
        copy(&mut out, "createdAt", "createdAt");
        copy(&mut out, "expiresAt", "expiresAt");
        if link.truthy("off") {
            copy(&mut out, "off", "offAt");
        }
        if link.truthy("lastVisitAt") {
            copy(&mut out, "lastVisitAt", "lastVisitAt");
        }
        if link.truthy("waiting") {
            out.insert("waiting".into(), true.into());
        }
        // The computer's address for guests changed since: the link opens nothing, and a new one is needed.
        if kept.address.is_object() && link.text("room") != kept.address.text("room") {
            out.insert("moved".into(), true.into());
        }
        let guests = link.list("guests").iter().map(|guest| {
            let mut shown = Map::new();
            for key in ["id", "name", "lastVisitAt"] {
                if let Some(value) = guest.get(key) {
                    shown.insert(key.into(), value.clone());
                }
            }
            Value::Object(shown)
        });
        out.insert("guests".into(), Value::Array(guests.collect()));
        Value::Object(out)
    }

    pub(crate) fn list(&self, ws: &Workspace, reference: &str) -> Result<Value> {
        let mut kept = self.kept.lock();
        self.prune(ws, &mut kept);
        let mut links: Vec<Value> = Self::links_of(ws, &kept, reference)?.into_iter().map(|link| Self::shown(&kept, link)).collect();
        let rank = |link: &Value| match link.text("state") {
            Some("on") => 0,
            Some("expired") => 1,
            _ => 2,
        };
        let made = |link: &Value| link.at("createdAt").as_f64().unwrap_or_default();
        links.sort_by(|a, b| rank(a).cmp(&rank(b)).then_with(|| made(b).total_cmp(&made(a))));
        Ok(json!({ "links": links, "ready": kept.address.is_object() }))
    }

    /// The address of a link. The secret is only ever in the part after "#", which a browser sends to nobody.
    fn url(kept: &Kept, link: &str, secret: &str) -> String {
        let part = |key: &str| kept.address.text(key).unwrap_or_default();
        format!("{}/g#{link}.{secret}.{}.{}", part("url").trim_end_matches('/'), part("key"), part("room"))
    }

    pub(crate) fn reachable(kept: &Kept) -> Result<()> {
        if !kept.address.is_object() {
            return Err(Error::new("Guests reach this computer through the relay, and it is off. Turn on the relay in Settings, then try again."));
        }
        Ok(())
    }

    /// A new link. `by_bot`: a bot made it, so nobody has its address yet. The owner gets one in the
    /// app (renew), so no bot, model or history holds it.
    pub(crate) fn create(&self, ws: &Workspace, reference: &str, input: &Value, by_bot: bool) -> Result<Value> {
        let mut kept = self.kept.lock();
        Self::reachable(&kept)?;
        let channel = self.open_channel(ws, reference)?;
        let now = now_ms();
        if Self::links_of(ws, &kept, reference)?.iter().filter(|link| state_of(link, now) == "on").count() >= MAX_LINKS {
            return Err(Error::new(format!("This channel has {MAX_LINKS} guest links. Turn one off first.")));
        }
        let secret = random::<32>();
        let id = random::<12>();
        let name = guest_name(input.at("name"));
        let access = access_of(input.get("access"))?;
        let expires = expiry(input.get("expiresAt"), now)?;
        let room = kept.address.at("room").clone();
        let Value::Object(mut link) = json!({
            "id": id, "ref": channel, "name": name, "access": access,
            "createdAt": now, "expiresAt": expires, "hash": secret_hash(&secret), "epoch": 1, "room": room, "guests": [],
        }) else {
            return Err(Error::system("a guest link is an object"));
        };
        if by_bot {
            link.insert("waiting".into(), true.into());
        }
        let shown = Self::shown(&kept, &link);
        kept.links.push(link);
        self.save(ws, &kept)?;
        let url = Self::url(&kept, &id, &secret);
        drop(kept);
        ws.mark("guests");
        Ok(json!({ "link": shown, "url": url }))
    }

    pub(crate) fn update(&self, ws: &Workspace, reference: &str, id: &str, patch: &Value) -> Result<Value> {
        let mut kept = self.kept.lock();
        let link = Self::find(ws, &kept, reference, id)?;
        if state_of(&link, now_ms()) == "off" {
            return Err(Error::new("This link is off. Make a new link instead."));
        }
        let mut next = Map::new();
        if let Some(name) = patch.get("name") {
            next.insert("name".into(), guest_name(name).into());
        }
        if let Some(access) = patch.get("access") {
            next.insert("access".into(), access_of(Some(access))?.into());
        }
        if let Some(expires) = patch.get("expiresAt") {
            next.insert("expiresAt".into(), expiry(Some(expires), now_ms())?.into());
        }
        let Some(link) = kept.link_mut(id) else { return Err(Error::new("This guest link no longer exists.")) };
        link.extend(next);
        let link = link.clone();
        self.save(ws, &kept)?;
        let shown = Self::shown(&kept, &link);
        drop(kept);
        ws.mark("guests");
        Ok(shown)
    }

    /// A new address for the same guests. The old one stops working at once, and so does everyone who had it open.
    pub(crate) fn renew(&self, ws: &Workspace, reference: &str, id: &str) -> Result<Value> {
        let mut kept = self.kept.lock();
        let found = Self::find(ws, &kept, reference, id)?;
        Self::reachable(&kept)?;
        self.open_channel(ws, reference)?;
        let secret = random::<32>();
        let now = now_ms();
        let ended = state_of(&found, now) != "on";
        let room = kept.address.at("room").clone();
        let Some(link) = kept.link_mut(id) else { return Err(Error::new("This guest link no longer exists.")) };
        if ended {
            link.insert("expiresAt".into(), (now + DEFAULT_DAYS * DAY).into());
        }
        link.shift_remove("off");
        link.shift_remove("waiting");
        let epoch = link.whole("epoch").unwrap_or_default() + 1;
        link.insert("hash".into(), secret_hash(&secret).into());
        link.insert("epoch".into(), epoch.into());
        link.insert("room".into(), room);
        let link = link.clone();
        self.save(ws, &kept)?;
        let (shown, url) = (Self::shown(&kept, &link), Self::url(&kept, id, &secret));
        drop(kept);
        ws.mark("guests");
        Ok(json!({ "link": shown, "url": url }))
    }

    pub(crate) fn turn_off(&self, ws: &Arc<Workspace>, reference: &str, id: &str) -> Result<Value> {
        let mut kept = self.kept.lock();
        let mut link = Self::find(ws, &kept, reference, id)?;
        let mut stop = None;
        if !link.truthy("off") {
            let now = now_ms();
            let epoch = link.whole("epoch").unwrap_or_default() + 1;
            let Some(held) = kept.link_mut(id) else { return Err(Error::new("This guest link no longer exists.")) };
            held.insert("off".into(), now.into());
            held.insert("epoch".into(), epoch.into());
            link = held.clone();
            self.save(ws, &kept)?;
            stop = self.drop_work(ws, &mut kept, &link);
        }
        let shown = Self::shown(&kept, &link);
        drop(kept);
        if let Some(chat) = stop {
            let stopping = ws.engine().stop(ws, &chat, Map::new());
            tokio::spawn(async move {
                if let Err(error) = stopping.await {
                    tracing::warn!("A guest's reply could not be stopped: {error}");
                }
            });
        }
        ws.mark("guests");
        Ok(shown)
    }

    /// A link that ended takes its unsent files, its waiting messages and its running answer with it.
    /// Returns the chat whose turn is one of them, to stop.
    fn drop_work(&self, ws: &Workspace, kept: &mut Kept, link: &Link) -> Option<String> {
        let id = id_of(link);
        let unsent: Vec<String> = kept.uploads.iter().filter(|(_, entry)| entry.link == id).map(|(upload, _)| upload.clone()).collect();
        for upload in unsent {
            self.drop_upload(ws, kept, &upload);
        }
        let chat = channel_for(&ws.read(), link).and_then(|channel| channel.chat.map(|chat| chat.id.clone()))?;
        let mine = |from: &Value| from.text("kind") == Some("guest") && from.text("linkId") == Some(id);
        {
            let mut state = ws.write();
            if queued(&state, &chat).iter().any(|item| mine(item.at("from"))) {
                let queues = state.key_mut(QUEUES);
                let list = queues.list_mut(&chat);
                list.retain(|item| !mine(item.at("from")));
                if queues.list(&chat).is_empty() {
                    queues.drop_field(&chat);
                }
            }
        }
        let running = ws.active.get(&chat)?;
        running.sender.from.as_ref().is_some_and(|from| from.text("kind") == Some("guest") && from.text("linkId") == Some(id)).then_some(chat)
    }

    /// What a guest would see, for the owner to look at before sharing.
    pub(crate) fn preview(&self, ws: &Arc<Workspace>, reference: &str) -> Result<Value> {
        let channel = Self::channel_id(ws, reference)?;
        let link = json!({ "id": "preview", "ref": channel, "access": "write", "expiresAt": now_ms() + DEFAULT_DAYS * DAY });
        let Value::Object(link) = link else { return Err(Error::system("a guest link is an object")) };
        self.view(ws, &link, &json!({ "id": "", "name": "Guest" })).map_err(|_| Error::new("This channel no longer exists."))
    }
}
