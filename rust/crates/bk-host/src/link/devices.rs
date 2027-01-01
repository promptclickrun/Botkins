//! The paired devices as the phone's own tools, the gadgets and the small things around the Link
//! have them.
//!
//! Follows the options that `LinkHost` gives `DeviceTools` and `Gadgets` in
//! desktop/desktop/link/server.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json};
use bk_core::{BoxFuture, Call, Caller, Device, Workspace};
use bk_link::crypto::{KeyPair, b64u};
use bk_linkextras::{DeviceHost, GadgetHost, Route, Spoken};
use bk_linkhost::NewDevice;
use bk_linksync::{dispatch::came_by, sync::Via};
use bk_state::Doc;
use bk_team::routine_chat::is_routine_chat;
use tokio_util::sync::CancellationToken;

use super::Around;

/// Says in the log what of the Link could not be kept. Whoever changed it can't be told: it is work
/// beside a call.
pub(super) fn kept(what: &str, done: Result<bool>) -> bool {
    done.unwrap_or_else(|error| {
        tracing::warn!("{what} could not be kept: {error}");
        false
    })
}

impl Around {
    fn devices(&self) -> Vec<Value> {
        self.link().map(|link| link.store.read(|data| data.devices.iter().cloned().map(Value::Object).collect())).unwrap_or_default()
    }

    fn device(&self, id: &str) -> Option<Value> {
        self.link()?.store.device(id).map(Value::Object)
    }
}

// A paired phone needs the same current bot and private chat access as a
// desktop request. Only a desktop also needs a separate enrollment grant.
fn member_may_ask(team: &Value, person: &str, bot: &str) -> bool {
    use bk_team::roles;
    !team.at("views").at(person).at("bots").at(bot).yes("hidden")
        && roles::role_of_member(team, person).is_some_and(|role| roles::can_use_private_device(role) && roles::visible(role, &json!(bot)))
}

/// The phones, behind the tools that run on one.
pub struct Phones(pub Arc<Around>);

impl DeviceHost for Phones {
    fn session(&self) -> Option<String> {
        bk_linksync::dispatch::session_of_call()
    }

    fn private_bot_chat(&self, chat: Option<&str>, bot: &str, person: &str) -> bool {
        let (Some(ws), Some(id)) = (self.0.ws(), chat) else { return false };
        if !self.private_chat(chat, Some(bot), person) {
            return false;
        }
        if person != bk_core::OWNER && !self.0.link().is_some_and(|link| link.store.read(|data| member_may_ask(&data.team, person, bot))) {
            return false;
        }
        let state = ws.read();
        let Some(row) = state.chat(id) else { return false };
        row.bot_id == bot && !bk_core::rules::is_group(row) && ws.people(&state).is_private_chat_of(row, person)
    }

    fn desktop_allowed(&self, device: &str, person: &str, bot: &str) -> bool {
        use bk_team::roles;
        let (Some(link), Some(ws)) = (self.0.link(), self.0.ws()) else { return false };
        let allowed = link.store.read(|data| {
            let Some(row) = data.device(device) else { return false };
            if !row.yes("desktopEnrollment")
                || row.text("kind") != Some("desktop")
                || row.text("platform") != Some("darwin")
                || row.filled("memberId").unwrap_or(bk_core::OWNER) != person
            {
                return false;
            }
            person == bk_core::OWNER || roles::can_enroll_devices(&data.team, person) && member_may_ask(&data.team, person, bot)
        });
        allowed
            && ws.read().bot(bot).is_some_and(|row| {
                person != bk_core::OWNER
                    || (row.hidden != Some(true) && row.created_by.as_deref().is_none_or(|id| id == bk_core::OWNER) && !row.extra.no("teamwork"))
            })
    }

    fn devices(&self) -> Vec<Value> {
        self.0.devices()
    }

    fn device(&self, id: &str) -> Option<Value> {
        self.0.device(id)
    }

    fn sources(&self, device: &str) -> Value {
        self.0.link().map_or_else(|| json!({}), |link| link.store.sources(device))
    }

    fn set_sources(&self, device: &str, sources: Value) {
        if let Some(link) = self.0.link() {
            kept("what a phone shares", link.store.set_sources(device, sources));
        }
    }

    fn is_live(&self, device: &str) -> bool {
        self.0.link().is_some_and(|link| link.is_live(device))
    }

    fn present(&self, device: &str) -> bool {
        self.0.push().is_some_and(|push| push.with(|push| push.present(device, None)))
    }

    fn wake(&self, device: &str) {
        if let Some(push) = self.0.push() {
            push.with(|push| push.wake(device, false));
        }
    }

    fn notify(&self, device: &str, message: Value, urgent: bool, expiration: u64) {
        if let Some(push) = self.0.push() {
            push.with(|push| push.notify(device, &message, urgent, expiration as i64, None));
        }
    }

    /// A chat only `person` is in, started by them: where their own phone's private tools may run.
    fn private_chat(&self, chat: Option<&str>, bot: Option<&str>, person: &str) -> bool {
        let (Some(link), Some(ws), Some(chat), Some(bot)) = (self.0.link(), self.0.ws(), chat, bot) else { return false };
        if ws.read().bot(bot).is_none() {
            return false;
        }
        let Some(card) = link.chat_of(chat) else { return false };
        let people = link.chat_people(chat);
        people.text("createdBy") == Some(person) && people.list("invited").is_empty() && !card.truthy("channel") && !is_routine_chat(&card)
    }

    fn changed(&self) {
        if let Some(link) = self.0.link() {
            link.changed();
        }
    }

    /// A phone switched something on or off: the tools of the next turn differ, and so does Settings.
    fn on_tools(&self) {
        if let Some(link) = self.0.link() {
            link.changed();
            link.status_changed();
        }
    }

    fn bot_name(&self, bot: &str) -> Option<String> {
        self.0.ws()?.read().bot(bot).map(|bot| bot.name.clone())
    }
}

/// The gadgets: a small display on a desk, with a microphone and a speaker.
pub struct Desks(pub Arc<Around>);

impl Desks {
    /// Makes a call of the app's, as this person on their gadget. What it says is spoken and
    /// transcribed, so it is never a command of a script.
    fn call(&self, method: &str, args: Vec<Value>, person: &str) -> BoxFuture<Result<Value>> {
        let (ws, method, person) = (self.0.ws(), method.to_owned(), person.to_owned());
        Box::pin(async move {
            let ws = ws.ok_or_else(|| Error::new("Botkins is closing"))?;
            let caller = Caller { person, device: Some(Device { id: String::new(), kind: "gadget".into() }) };
            ws.call(Call { ws: ws.clone(), method: method.into(), args: args.into(), caller, cancel: CancellationToken::new() }).await
        })
    }
}

impl GadgetHost for Desks {
    fn device(&self, id: &str) -> Option<Value> {
        self.0.device(id)
    }

    fn devices(&self) -> Vec<Value> {
        self.0.devices()
    }

    fn set_gadget(&self, id: &str, patch: &Value) {
        let Some(link) = self.0.link() else { return };
        let done = link.store.change_device(id, |device| {
            let mut gadget: Map = device.get("gadget").and_then(Value::as_object).cloned().unwrap_or_default();
            for (key, value) in patch.as_object().into_iter().flatten() {
                gadget.set(key, Some(value.clone()).filter(|value| !value.is_null() && value.as_str() != Some("")));
            }
            device.put("gadget", gadget);
        });
        kept("a gadget's settings", done);
    }

    fn draws(&self) -> bool {
        self.0.faces.get().is_some()
    }

    fn look_id(&self, look: &Value) -> Option<String> {
        self.0.faces.get().map(|faces| faces.look_id(look))
    }

    fn svg(&self, look: &Value, pose: &str) -> Option<String> {
        self.0.faces.get()?.svg(look, pose).ok().flatten()
    }

    fn part(&self, name: &str) -> Option<Value> {
        self.0.sync().map(|sync| sync.part(name)).filter(|value| !value.is_null())
    }

    /// The chat with what was said since the person's last message: a gadget shows the reply to it.
    fn chat(&self, id: &str) -> Option<Value> {
        let ws = self.0.ws()?;
        let state = ws.read();
        let chat = state.chat(id)?;
        let before = chat.messages.len();
        let from = chat.messages.iter().rev().position(|message| message.role == "user").map_or(0, |back| before - 1 - back);
        let mut shown = Map::new();
        shown.put("id", &*chat.id);
        shown.put("botId", &*chat.bot_id);
        shown.set("title", chat.title.as_deref());
        shown.set("hostDispatch", chat.extra.get("hostDispatch").cloned());
        shown.put("from", from);
        shown.put("messages", chat.messages.since(from).map(|message| Value::Object(message.to_map())).collect::<Vec<_>>());
        Some(Value::Object(shown))
    }

    fn message(&self, chat: &str, index: usize) -> Option<Value> {
        self.0.ws()?.read().chat(chat)?.messages.get(index).map(|message| Value::Object(message.to_map()))
    }

    fn bot_exists(&self, id: &str) -> bool {
        self.0.ws().is_some_and(|ws| ws.read().bot(id).is_some())
    }

    fn busy(&self, chat: &str) -> bool {
        self.0.ws().is_some_and(|ws| ws.active.get(chat).is_some())
    }

    fn create_chat(&self, bot: &str, person: &str) -> BoxFuture<Result<Value>> {
        self.call("createChat", vec![json!(bot)], person)
    }

    fn send(&self, chat: &str, text: &str, busy: bool, person: &str) -> BoxFuture<Result<()>> {
        let options = if busy { json!({"delivery": "steer"}) } else { json!({}) };
        let sent = self.call("send", vec![json!(chat), json!(text), options], person);
        Box::pin(async move { sent.await.map(|_| ()) })
    }

    fn transcribe(&self, wav: Vec<u8>, language: Option<String>) -> BoxFuture<Result<String>> {
        self.0.hearing().transcribe(wav, language)
    }

    fn speak(&self, text: &str, bot: Option<&str>) -> BoxFuture<Result<Spoken>> {
        self.0.hearing().speak(text, bot)
    }

    fn can_agree(&self, key: &[u8]) -> bool {
        KeyPair::generate().is_ok_and(|own| own.agree(key).is_ok())
    }

    fn add_device(&self, name: &str, key: &[u8]) -> Result<Value> {
        let link = self.0.link().ok_or_else(|| Error::new("Botkins is closing"))?;
        let new = NewDevice { name: name.into(), platform: "esp32".into(), kind: Some("gadget".into()), public_key: b64u(key), ..NewDevice::default() };
        link.store.add_device(new).map(Value::Object)
    }

    fn remove_device(&self, id: &str) {
        if let Some(link) = self.0.link() {
            kept("a gadget's removal", link.remove_device(id));
        }
    }

    fn introduction(&self, device: &Value) -> Value {
        let Some(link) = self.0.link() else { return Value::Null };
        let (server_id, server_key) = link.store.read(|data| (data.server_id.clone(), data.public_key.clone()));
        json!({"deviceId": device.at("id"), "serverId": server_id, "serverKey": server_key, "name": link.store.name(), "hosts": link.hosts()})
    }

    fn devices_view(&self, asking: &str) -> Value {
        self.0.link().map_or(Value::Null, |link| link.devices(Some(asking).filter(|asking| !asking.is_empty())))
    }

    fn changed(&self) {
        if let Some(link) = self.0.link() {
            link.changed();
        }
    }

    fn paired(&self, device: &Value) {
        if let Some(link) = self.0.link() {
            let mut shown = device.as_object().cloned().unwrap_or_default();
            shown.shift_remove("publicKey");
            link.emit(&bk_linkhost::LinkEvent::Paired(Value::Object(shown)));
        }
    }

    fn status(&self) {
        if let Some(link) = self.0.link() {
            link.status_changed();
        }
    }
}

/// The Link's own store of what each person set for themselves, and the way a call came.
pub struct Views(pub Arc<Around>);

impl bk_linkextras::Link for Views {
    fn team(&self, ws: &Workspace) -> Arc<Value> {
        self.0.link().map_or_else(|| ws.team(), |link| link.store.team())
    }

    fn change_view(&self, _ws: &Workspace, person: &str, change: &mut dyn FnMut(&mut Map)) -> Result<()> {
        self.0.link().ok_or_else(|| Error::new("Botkins is closing"))?.change_view(person, change)
    }

    fn route(&self, _call: &Call) -> Route {
        match came_by() {
            Some(Via::Direct) => Route::Http,
            Some(Via::Peer) => Route::Peer,
            _ => Route::Relay,
        }
    }

    fn typing_changed(&self) {
        if let Some(link) = self.0.link() {
            link.changed();
        }
    }
}

/// Speech by this computer's providers, as the Link uses it.
pub trait Hearing: Send + Sync {
    /// The words of a recording, for a gadget.
    fn transcribe(&self, _wav: Vec<u8>, _language: Option<String>) -> BoxFuture<Result<String>> {
        Box::pin(async { Err(Error::new("This computer's app doesn't support that yet.")) })
    }
    /// Words read aloud, for a gadget.
    fn speak(&self, _text: &str, _bot: Option<&str>) -> BoxFuture<Result<Spoken>> {
        Box::pin(async { Err(Error::new("This computer's app doesn't support that yet.")) })
    }
    /// Which providers are used for what: the "voice" part. Never a key.
    fn settings(&self) -> Value {
        Value::Null
    }
    fn has_local_models(&self) -> bool {
        false
    }
    /// Whether this computer can turn speech into words by itself.
    fn hears_here(&self) -> bool {
        false
    }
    /// Whether a line of a voice call was said by the voice that this device runs in that chat: the
    /// arguments are `recordVoiceLine`'s.
    fn owns_line(&self, _device: &str, _member: Option<&str>, _args: &[Value]) -> bool {
        false
    }
}

/// A computer without speech.
pub struct Deaf;
impl Hearing for Deaf {}

/// The tools that run on a phone, for the bots.
pub struct OnPhones(pub Arc<bk_linkextras::DeviceTools>);

impl bk_mac::device::DeviceLink for OnPhones {
    fn tools(&self, bot: Option<&str>, person: &str) -> Vec<Value> {
        self.0.tools(bot, person)
    }

    fn call(&self, name: &str, args: Value, options: bk_mac::device::CallOptions) -> BoxFuture<Result<Value>> {
        let (tools, name) = (self.0.clone(), name.to_owned());
        let options = bk_linkextras::DeviceCall {
            agenda: options.agenda,
            bot_id: options.bot_id,
            chat_id: options.chat_id,
            cancel: options.cancel,
            attended: options.attended,
            person: options.person.unwrap_or_default(),
        };
        Box::pin(async move { tools.call(&name, &args, options).await })
    }
}
