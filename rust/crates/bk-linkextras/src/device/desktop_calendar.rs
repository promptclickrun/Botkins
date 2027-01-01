//! A Mac may offer just the existing create-event action for a live Link session.
//! Never enter the phone sources store, where Calendar interact would also permit reads.

use super::{DeviceCall, DeviceTool, DeviceTools, Entry, Guard, MAX_ASKS, alarm_time, error, failure, owned_by, phone_parameters};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Error, Json, Map, Result, Value, is_uuid, js, json, random_bytes};
use bk_core::OWNER;
use std::sync::Arc;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

pub(super) const CREATE: &str = "phone_calendar_create_event";
const CHANGED: &str = "Calendar access changed. Review this Mac’s sharing choices.";
const CLOSED: &str = "That Calendar request is no longer open.";

struct Grant {
    person: String,
    session: String,
    id: String,
}

#[derive(Clone)]
pub(super) struct Selection {
    grant: Arc<Grant>,
    bots: Vec<String>,
}

#[derive(Clone)]
pub(super) struct Request {
    grant: Arc<Grant>,
    cancel: CancellationToken,
    reviewed: bool,
}

impl DeviceTools {
    fn mac(&self, device: &str, person: &str) -> bool {
        self.host.device(device).is_some_and(|d| d.text("kind") == Some("desktop") && d.text("platform") == Some("darwin") && owned_by(&d, person))
    }

    fn calendar_allowed(&self, device: &str, person: &str, bot: &str) -> bool {
        self.mac(device, person) && self.host.is_live(device) && self.host.desktop_allowed(device, person, bot)
    }

    /// The caller's authenticated device and person come from Link, never the payload.
    pub fn set_desktop(&self, device: &str, person: &str, sources: &Value) -> Result<Value> {
        let Some(session) = self.host.session().filter(|s| !s.is_empty()) else { return Err(failure(CHANGED)) };
        let calendar = sources.at("desktopCalendar");
        let Some(id) = calendar.filled("id").filter(|id| is_uuid(id)) else { return Err(failure(CHANGED)) };
        let bots = calendar.texts("bots");
        if sources.as_object().is_none_or(|o| o.len() != 1)
            || calendar.as_object().is_none_or(|o| o.len() != 2)
            || calendar.at("bots").as_array().is_none_or(|list| list.len() != bots.len() || list.len() > 400)
            || !self.mac(device, person)
            || bots.iter().any(|b| b.trim().is_empty() || js::len(b) > 200 || !self.calendar_allowed(device, person, b))
        {
            return Err(failure(CHANGED));
        }
        let mut held = self.desktops.lock();
        if bots.is_empty() {
            // A delayed cleanup of an old selection must never clear a newer one.
            if held.get(device).is_some_and(|s| s.grant.id == id && s.grant.person == person) {
                held.remove(device);
            }
        } else {
            let grant = Arc::new(Grant { person: person.into(), session, id: id.into() });
            held.insert(device.into(), Selection { grant, bots: bots.into_iter().map(String::from).collect() });
        }
        drop(held);
        self.prune_requests();
        self.host.on_tools();
        Ok(json!({"desktopGrant":id}))
    }

    /// A different session on the same device cannot keep an old grant alive.
    pub fn end_desktop(&self, session: &str, device: &str) {
        let mut held = self.desktops.lock();
        if held.get(device).is_some_and(|s| s.grant.session == session) {
            held.remove(device);
            drop(held);
            self.prune_requests();
            self.host.on_tools();
        }
    }

    /// Narrow in-memory selections on changes to enrollment, membership or role. Reauthorization
    /// can never reinstate a withdrawn bot. Do not call host methods under either device lock.
    pub fn prune_desktops(&self) {
        let mut changed = false;
        let selections = self.desktops.lock().clone();
        for (device, selection) in selections {
            let revoked: Vec<_> = selection.bots.iter().filter(|bot| !self.calendar_allowed(&device, &selection.grant.person, bot)).collect();
            if revoked.is_empty() {
                continue;
            }
            let mut held = self.desktops.lock();
            if let Some(current) = held.get_mut(&device).filter(|s| Arc::ptr_eq(&s.grant, &selection.grant)) {
                current.bots.retain(|bot| !revoked.contains(&bot));
                if current.bots.is_empty() {
                    held.remove(&device);
                }
                changed = true;
            }
        }
        self.prune_requests();
        if changed {
            self.host.on_tools();
        }
    }

    fn selected(&self, device: &str, person: &str, bot: &str) -> Option<Arc<Grant>> {
        let held = self.desktops.lock();
        let selection = held.get(device)?;
        (selection.grant.person == person && selection.bots.iter().any(|b| b == bot)).then(|| selection.grant.clone())
    }

    /// The person's current read-only view. Never reveal the session, authorization ID or any events.
    pub fn desktop_calendar_bots(&self, device: &str, person: &str) -> Vec<String> {
        let Some(selection) = self.desktops.lock().get(device).filter(|s| s.grant.person == person).cloned() else { return vec![] };
        selection
            .bots
            .into_iter()
            .filter(|bot| {
                self.calendar_allowed(device, person, bot) && self.selected(device, person, bot).is_some_and(|grant| Arc::ptr_eq(&selection.grant, &grant))
            })
            .collect()
    }

    pub(super) fn calendar_macs(&self, person: &str, bot: Option<&str>) -> Vec<String> {
        let Some(bot) = bot else { return vec![] };
        let mut ids: Vec<String> = self
            .desktops
            .lock()
            .iter()
            .filter(|(_, s)| s.grant.person == person && s.bots.iter().any(|b| b == bot))
            .map(|(device, _)| device.clone())
            .collect();
        ids.retain(|d| self.calendar_allowed(d, person, bot));
        ids.sort();
        ids
    }

    pub(super) fn calendar_schema(&self, tool: &DeviceTool, mut phones: Vec<Value>, person: &str, bot: Option<&str>, macs: Vec<String>) -> Value {
        phones.retain(|phone| phone.text("id").is_some_and(|device| self.permitted(device, tool, bot, true, person)));
        let only_macs = phones.is_empty();
        let mac_ids = macs.join(", ");
        phones.extend(macs.into_iter().map(|id| json!({"id":id,"name":"Mac"})));
        let mut schema = phone_parameters(tool, &phones, true);
        schema["properties"]["deviceId"]["description"] = json!(format!("Select the intended device by ID. Ask if unclear. Mac IDs: {mac_ids}."));
        if only_macs {
            if let Some(properties) = schema["properties"].as_object_mut() {
                properties.retain(|key, _| matches!(key.as_str(), "title" | "start" | "end" | "deviceId"));
            }
            for key in ["start", "end"] {
                schema["properties"][key]["description"] = json!("ISO date and time with Z or an explicit offset.");
            }
        }
        json!({"name":CREATE,"source":"calendar","readOnly":false,"desktopCalendar":true,"parameters":schema,
            "description":"Add an event to the selected device. On a Mac, provide only title, start and end with explicit time offsets. The person confirms on the Mac. A Mac returns only whether creation succeeded."})
    }

    pub(super) async fn call_desktop(&self, tool: &'static DeviceTool, device: &str, args: Map, options: DeviceCall) -> Result<Value> {
        let person = super::person_of(&options.person);
        let (Some(bot), Some(chat)) = (options.bot_id.as_deref(), options.chat_id.as_deref().filter(|s| !s.is_empty())) else { return Err(error(CHANGED)) };
        let grant = self.selected(device, person, bot).ok_or_else(|| error(CHANGED))?;
        if tool.name != CREATE || !options.attended || !self.calendar_allowed(device, person, bot) || !self.host.private_bot_chat(Some(chat), bot, person) {
            return Err(error("Use Calendar in an attended private chat with an authorized bot."));
        }
        let title = args.text("title").unwrap_or_default();
        let dates = alarm_time(args.at("start")).zip(alarm_time(args.at("end")));
        if args.len() != 3
            || title.trim().is_empty()
            || js::len(title.trim()) > 500
            || title.chars().any(char::is_control)
            || !dates.is_some_and(|(start, end)| start < end && end - start <= 3660 * 86_400_000)
        {
            return Err(error("Give only a title and a start and later end time with explicit time offsets."));
        }
        let cancel = options.cancel.unwrap_or_default();
        let id = URL_SAFE_NO_PAD.encode(random_bytes::<9>());
        let mut ask = json!({"id":id,"deviceId":device,"tool":CREATE,"desktopGrant":grant.id,"botId":bot,"chatId":chat,
            "args":{"title":title.trim(),"start":args.at("start"),"end":args.at("end")},"at":self.host.now(),"attended":true});
        if person != OWNER {
            ask["person"] = json!(person);
        }
        let (reply, answer) = oneshot::channel();
        let desktop = Some(Request { grant, cancel: cancel.clone(), reviewed: false });
        {
            let mut pending = self.pending.lock();
            if pending.len() >= MAX_ASKS || cancel.is_cancelled() || pending.contains_key(&id) {
                return Err(error("This Mac can’t take the Calendar request right now."));
            }
            pending.insert(id.clone(), Entry { ask, tool, desktop, file: None, reply: Some(reply) });
        }
        let _guard = Guard { tools: self, id };
        self.prune_requests();
        self.host.changed();
        // A local approval may take time. A stopped turn, session loss or revocation ends the wait.
        tokio::select! {
            biased;
            () = cancel.cancelled() => Err(error("Stopped.")),
            result = answer => result.unwrap_or_else(|_| Err(CLOSED.into())).map_err(Error::new),
        }
    }

    fn current(&self, ask: &Value, request: &Request) -> bool {
        let grant = &request.grant;
        let (Some(device), Some(bot)) = (ask.text("deviceId"), ask.text("botId")) else { return false };
        !request.cancel.is_cancelled()
            && self.calendar_allowed(device, &grant.person, bot)
            && self.host.private_bot_chat(ask.text("chatId"), bot, &grant.person)
            && self.selected(device, &grant.person, bot).is_some_and(|g| Arc::ptr_eq(&g, grant))
    }

    pub(super) fn prune_requests(&self) {
        let open: Vec<_> = self
            .pending
            .lock()
            .iter()
            .filter_map(|(id, e)| {
                let request = e.desktop.clone()?;
                Some((id.clone(), e.ask.clone(), request))
            })
            .collect();
        for (id, ask, request) in open {
            if !self.current(&ask, &request) {
                self.settle(&id, Err(CHANGED.into()));
            }
        }
    }

    /// One final permission check after the user approves, then a status-only reply.
    pub fn desktop_answer(&self, device: &str, person: &str, id: &Value, answer: &Value) -> Result<Value> {
        let key = id.as_str().ok_or_else(|| failure(CLOSED))?;
        let (ask, request) = {
            let pending = self.pending.lock();
            let entry = pending.get(key).filter(|e| e.ask.text("deviceId") == Some(device)).ok_or_else(|| failure(CLOSED))?;
            (entry.ask.clone(), entry.desktop.clone().ok_or_else(|| failure(CLOSED))?)
        };
        let grant = &request.grant;
        if grant.person != person || self.host.session().as_deref() != Some(grant.session.as_str()) {
            return Err(failure(CLOSED));
        }
        if !self.current(&ask, &request) {
            self.settle(key, Err(CHANGED.into()));
            return Err(failure(CHANGED));
        }
        // Serialize the one-use decision with a grant change or session ending.
        let held = self.desktops.lock();
        if !held.get(device).is_some_and(|s| Arc::ptr_eq(&s.grant, grant) && s.bots.iter().any(|bot| ask.text("botId") == Some(bot))) {
            return Err(failure(CHANGED));
        }
        let mut pending = self.pending.lock();
        let current = pending
            .get_mut(key)
            .and_then(|entry| entry.desktop.as_mut())
            .filter(|r| Arc::ptr_eq(&r.grant, grant) && !r.cancel.is_cancelled())
            .ok_or_else(|| failure(CLOSED))?;
        if answer.has("review") {
            if current.reviewed || answer.text("review") != Some(&grant.id) || answer.as_object().is_none_or(|m| m.len() != 1) {
                return Err(failure(CLOSED));
            }
            current.reviewed = true;
            return Ok(json!({"approved":true,"args":ask.at("args"),"botId":ask.at("botId")}));
        }
        if answer.text("desktopGrant") != Some(&grant.id) || !answer.at("ok").is_boolean() || (answer.yes("ok") && !current.reviewed) {
            return Err(failure(CLOSED));
        }
        let result = if answer.yes("ok") && answer.at("result").yes("created") {
            Ok(json!({"created":true}))
        } else {
            Err("The Mac did not confirm event creation.".into())
        };
        let reply = pending.shift_remove(key).and_then(|entry| entry.reply);
        drop(pending);
        drop(held);
        self.host.changed();
        if let Some(reply) = reply {
            let _ = reply.send(result);
        }
        Ok(Value::Null)
    }
}
