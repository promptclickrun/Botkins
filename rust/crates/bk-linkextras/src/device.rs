//! Tools that run on a paired phone ("device access"). It follows `mobile/link-host/device.mjs`.
//!
//! A person switches sources on in the phone app (Tools › Device access): each off, read, or read and
//! interact. The phone tells this computer its choices, and the app offers its bots the matching tools
//! ([`DeviceTools::tools`]). When a bot calls one ([`DeviceTools::call`]), the call waits among the "asks"
//! until the phone it is addressed to answers with `link.device.answer`. A phone that is asleep is woken
//! with a push it doesn't show; when that doesn't work, the person gets a notification that a bot is
//! waiting. Alarm and Apple tools need a live connection and never wake a phone.
//!
//! The switches are the consent: a tool exists only while some phone allows its source at the level it
//! needs. The phone checks again before it acts. What a tool returns is the person's own data, on its way
//! to a bot they chose to give it to: it is never written to disk or logged here.
//!
//! What the link keeps (the paired devices and their switches, push, which phones are connected, whether a
//! chat is private) comes through [`DeviceHost`], which has a do-nothing default for every method.

mod desktop_calendar;

use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use bk_base::{Error, Json, Map, Result, Value, js, json, now_ms, random_bytes};
use bk_core::OWNER;
use bk_methods::access::failure;
use bk_team::device_policy::{SOURCE_RULES, Who, allows_level, clean_policy, resolve};
use parking_lot::Mutex;
use std::sync::LazyLock;
use tokio::{sync::oneshot, time::Instant};
use tokio_util::sync::CancellationToken;

use crate::{
    apple_home::{HomeTool, home_reading, valid_home_request},
    phone_alarms::{ALARM_TITLE_MAX, alarm_id, alarm_time, is_alarm_id, is_phone_alarm},
    uploads::Uploads,
};

/// Every source a phone may share, in the order the phone lists them.
pub const DEVICE_SOURCES: [&str; 11] = ["alarms", "calendar", "reminders", "homekit", "contacts", "health", "location", "photos", "music", "mail", "messages"];
/// The levels a source has.
pub const DEVICE_LEVELS: [&str; 3] = ["off", "read", "interact"];

const ANSWER_MS: u64 = 45_000; // how long a phone has for a tool that needs no one's hands
const HANDS_MS: u64 = 150_000; // and for one the person finishes on the phone (a mail to send)
const NUDGE_MS: u64 = 9_000; // an ask still unanswered after this long gets a visible notification
const MAX_ASKS: usize = 16;
/// The most a phone's answer may weigh, in characters of its JSON.
pub const MAX_RESULT: usize = 256 * 1024;
/// The most a picture on its way to a phone may weigh, in bytes.
pub const MAX_SEND: u64 = 5 * 1024 * 1024;
const PICTURES: [&str; 7] = ["png", "jpg", "jpeg", "heic", "heif", "gif", "webp"];

/// One phone tool: its source, the level it needs, and what a bot is told.
#[derive(Debug, Clone)]
pub struct DeviceTool {
    /// The tool's name, `phone_…`.
    pub name: String,
    /// The source it needs (`alarms`, `homekit`, …).
    pub source: String,
    /// `read` or `interact`.
    pub level: String,
    /// A tool the person finishes on the phone, which only works while the app is open there.
    pub hands: bool,
    /// The argument that holds a picture on this computer to send to the phone.
    pub send: Option<String>,
    /// Whether the answer is a photo the phone sends as one of its own uploads.
    pub file: bool,
    /// What a bot is told.
    pub description: String,
    /// A JSON Schema object.
    pub parameters: Value,
}

static TOOLS: LazyLock<Vec<DeviceTool>> = LazyLock::new(|| {
    let list: Value = serde_json::from_str(include_str!("device_tools.json")).unwrap_or(Value::Null);
    list.as_array()
        .map(|list| {
            list.iter()
                .map(|tool| DeviceTool {
                    name: tool.text("name").unwrap_or_default().to_owned(),
                    source: tool.text("source").unwrap_or_default().to_owned(),
                    level: tool.text("level").unwrap_or_default().to_owned(),
                    hands: bk_base::json::truthy(tool.at("hands")),
                    send: tool.text("send").map(str::to_owned),
                    file: bk_base::json::truthy(tool.at("file")),
                    description: tool.text("description").unwrap_or_default().to_owned(),
                    parameters: tool.at("parameters").clone(),
                })
                .collect()
        })
        .unwrap_or_default()
});

/// Every phone tool.
pub fn device_tools() -> &'static [DeviceTool] {
    &TOOLS
}

fn tool_named(name: &str) -> Option<&'static DeviceTool> {
    TOOLS.iter().find(|tool| tool.name == name)
}

/// Whether a tool name is one that sets alarms.
pub fn is_alarm_tool(name: &str) -> bool {
    tool_named(name).is_some_and(|tool| tool.source == "alarms")
}

/// Whether a tool name is one of Apple Home's or Reminders'.
pub fn is_apple_device_tool(name: &str) -> bool {
    tool_named(name).is_some_and(|tool| apple(&tool.source))
}

fn rank(level: &str) -> u8 {
    match level {
        "interact" => 2,
        "read" => 1,
        _ => 0,
    }
}

fn source_name(source: &str) -> &'static str {
    match source {
        "alarms" => "Alarms",
        "calendar" => "Calendar",
        "reminders" => "Reminders",
        "homekit" => "Apple Home",
        "contacts" => "Contacts",
        "health" => "Health",
        "location" => "Location",
        "photos" => "Photos",
        "music" => "Apple Music",
        "mail" => "Mail",
        "messages" => "Messages",
        _ => "",
    }
}

fn apple(source: &str) -> bool {
    source == "reminders" || source == "homekit"
}

fn draft(name: &str) -> bool {
    matches!(name, "phone_mail_compose" | "phone_messages_compose")
}

fn supports(policy: &Value, tool: &DeviceTool) -> bool {
    tool.source != "homekit" || tool.name == "phone_home_control" || policy.at("homekitV2") == &Value::Bool(true)
}

/// Whether a paired device belongs to `person`: "owner" or a team member's id.
fn owned_by(device: &Value, person: &str) -> bool {
    if !device.is_object() {
        return false;
    }
    if person == OWNER { !bk_base::json::truthy(device.at("memberId")) } else { device.at("memberId").as_str() == Some(person) }
}

fn person_iphone(device: &Value, person: &str) -> bool {
    device.text("kind") == Some("phone") && device.text("platform") == Some("ios") && owned_by(device, person)
}

/// The switches a phone may send: known sources and levels only. Mail has nothing to read. Location's
/// Always (interact) stays on the phone, so the computer keeps read.
pub fn clean_sources(sources: &Value) -> Value {
    let mut clean = Map::new();
    for source in DEVICE_SOURCES {
        let mut level = sources.at(source).as_str().filter(|level| DEVICE_LEVELS.contains(level)).unwrap_or("off");
        if source == "location" && level == "interact" {
            level = "read";
        }
        if (source == "mail" || source == "messages") && level == "read" {
            level = "off";
        }
        if level != "off" {
            clean.insert(source.into(), level.into());
        }
    }
    Value::Object(clean)
}

/// What the link keeps and does for the phone tools. Each method's default does nothing, as a link with no
/// phones would.
pub trait DeviceHost: Send + Sync {
    /// Every paired device, as the link keeps it: `{ id, name, kind, platform?, memberId?, lastSeenAt? }`.
    fn devices(&self) -> Vec<Value> {
        Vec::new()
    }
    /// One paired device.
    fn device(&self, id: &str) -> Option<Value> {
        self.devices().into_iter().find(|device| device.text("id") == Some(id))
    }
    /// A phone's switches, `{ source: level, _policy? }`; an object even when nothing is shared.
    fn sources(&self, _device: &str) -> Value {
        json!({})
    }
    /// Keeps a phone's cleaned switches (and its `_policy`).
    fn set_sources(&self, _device: &str, _sources: Value) {}
    /// The authenticated Link session calling from a paired Mac. Never supplied in the request body.
    fn session(&self) -> Option<String> {
        None
    }
    /// The current enrollment, membership and role allow this particular bot.
    fn desktop_allowed(&self, _device: &str, _person: &str, _bot: &str) -> bool {
        false
    }
    /// Bind a request to the chat’s actual bot and current private audience.
    fn private_bot_chat(&self, chat: Option<&str>, bot: &str, person: &str) -> bool {
        self.private_chat(chat, Some(bot), person)
    }
    /// Whether the phone has a live link session now.
    fn is_live(&self, _device: &str) -> bool {
        false
    }
    /// Whether the phone is awake with the app open (no push needed).
    fn present(&self, _device: &str) -> bool {
        false
    }
    /// Sends the phone a push it doesn't show, to wake it.
    fn wake(&self, _device: &str) {}
    /// Shows the phone a notification `{ t, m, c, k }` now (`urgent`, kept for `expiration` seconds).
    fn notify(&self, _device: &str, _message: Value, _urgent: bool, _expiration: u64) {}
    /// Whether `chat` is one only `person` is in, started by them, with this bot (no channel, no routine).
    fn private_chat(&self, _chat: Option<&str>, _bot: Option<&str>, _person: &str) -> bool {
        false
    }
    /// The "asks" part changed.
    fn changed(&self) {}
    /// The list of tools changed (a phone changed a switch, or was removed).
    fn on_tools(&self) {}
    /// The bot's name, for the notification.
    fn bot_name(&self, _bot: &str) -> Option<String> {
        None
    }
    /// Now, in milliseconds.
    fn now(&self) -> i64 {
        now_ms()
    }
}

/// A host with no phones.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoDevices;

impl DeviceHost for NoDevices {}

/// Who a call is for and where it runs (`call`'s options).
#[derive(Clone, Debug, Default)]
pub struct DeviceCall {
    /// Host-only calendar scope, pinned device and original request time.
    /// Never take these from the model's tool arguments.
    pub agenda: Option<Value>,
    /// The bot that calls.
    pub bot_id: Option<String>,
    /// The chat it is working in.
    pub chat_id: Option<String>,
    /// Ends the wait ("Stopped.").
    pub cancel: Option<CancellationToken>,
    /// Whether someone is watching this turn.
    pub attended: bool,
    /// "owner" or a member's id: whose phones the bot may reach. Empty means the owner.
    pub person: String,
}

type Outcome = std::result::Result<Value, String>;

struct Entry {
    desktop: Option<desktop_calendar::Request>,
    ask: Value,
    tool: &'static DeviceTool,
    file: Option<(String, Vec<u8>)>,
    reply: Option<oneshot::Sender<Outcome>>,
}

/// The phone tools: which exist now, and the calls waiting on a phone.
pub struct DeviceTools {
    host: Arc<dyn DeviceHost>,
    uploads: Option<Arc<Uploads>>,
    desktops: Mutex<HashMap<String, desktop_calendar::Selection>>,
    pending: Mutex<indexmap::IndexMap<String, Entry>>,
}

/// Settles an ask when its call is dropped before it finished, so nothing stays queued on a phone.
struct Guard<'a> {
    tools: &'a DeviceTools,
    id: String,
}

impl Drop for Guard<'_> {
    fn drop(&mut self) {
        self.tools.settle(&self.id, Err("Stopped.".into()));
    }
}

/// `JSON.stringify(value[key])`: nothing when the field is absent.
fn field_json(value: &Value, key: &str) -> Option<String> {
    value.as_object()?.get(key).map(js::stringify)
}

fn error(message: &str) -> Error {
    Error::new(message)
}

fn person_of(person: &str) -> &str {
    if person.is_empty() { OWNER } else { person }
}

impl DeviceTools {
    /// Phone tools over a host; `uploads` receives a photo a phone sends.
    pub fn new(host: Arc<dyn DeviceHost>, uploads: Option<Arc<Uploads>>) -> Arc<Self> {
        Arc::new(Self { host, uploads, desktops: Mutex::default(), pending: Mutex::new(indexmap::IndexMap::new()) })
    }

    fn sources_of(&self, device: &str) -> Value {
        let sources = self.host.sources(device);
        if sources.is_object() { sources } else { json!({}) }
    }

    fn level_of(&self, device: &str, source: &str) -> u8 {
        rank(self.sources_of(device).at(source).as_str().unwrap_or("off"))
    }

    /// The phones of `person` that allow `source` at `level`, most recently seen first. A bot only ever
    /// reaches the phones of the person it is working for.
    pub fn phones(&self, source: &str, level: &str, person: &str) -> Vec<Value> {
        let mut phones: Vec<Value> = self
            .host
            .devices()
            .into_iter()
            .filter(|device| {
                // A desktop enrollment is independent of the phone tools, even if an
                // older host kept sources under this pairing.
                if device.text("kind") != Some("phone") || !owned_by(device, person) {
                    return false;
                }
                let id = device.text("id").unwrap_or_default();
                if apple(source) && (!person_iphone(device, person) || !self.host.is_live(id) || !bk_base::json::truthy(self.sources_of(id).at("_policy"))) {
                    return false;
                }
                self.level_of(id, source) >= rank(level) && (source != "alarms" || self.host.is_live(id))
            })
            .collect();
        // Keep schema choices stable as phones take turns syncing.
        if source != "alarms" && !apple(source) {
            phones.sort_by(|a, b| b.at("lastSeenAt").as_f64().unwrap_or(0.0).total_cmp(&a.at("lastSeenAt").as_f64().unwrap_or(0.0)));
        }
        phones
    }

    // Filter before counting eligible phones. A legacy iPhone cannot make a v2 request ambiguous.
    fn candidates(&self, tool: &DeviceTool, person: &str, bot: Option<&str>) -> Vec<Value> {
        let phones = self.phones(&tool.source, &tool.level, person);
        if !apple(&tool.source) {
            return phones;
        }
        phones
            .into_iter()
            .filter(|phone| {
                let id = phone.text("id").unwrap_or_default();
                match bot {
                    None => supports(self.sources_of(id).at("_policy"), tool),
                    Some(bot) => self.permitted(id, tool, Some(bot), true, person),
                }
            })
            .collect()
    }

    /// The one phone to open a sheet on. A phone that isn't connected doesn't count: an old one stays paired
    /// after its person moved to a new one. Of several, it is the one with Botkins open.
    fn phone_in_use(&self, mut phones: Vec<Value>, source: &str) -> Result<Vec<Value>> {
        let app = source_name(source);
        let id = |phone: &Value| phone.text("id").unwrap_or_default().to_owned();
        phones.retain(|phone| self.host.is_live(&id(phone)));
        if phones.len() > 1 {
            phones.retain(|phone| self.host.present(&id(phone)));
            if phones.len() != 1 {
                let kind = if source == "messages" { "iPhones" } else { "phones" };
                return Err(error(&format!("Several connected {kind} allow {app}. Botkins has to be open on just the one to use.")));
            }
        }
        if phones.is_empty() {
            let kind = if source == "messages" { "iPhone" } else { "phone" };
            return Err(error(&format!("No {kind} that allows {app} is connected. Open Botkins on it and try again.")));
        }
        Ok(phones)
    }

    /// The tools some phone of `person` allows now: `{ name, description, readOnly, source, parameters }`.
    pub fn tools(&self, bot: Option<&str>, person: &str) -> Vec<Value> {
        let person = person_of(person);
        let needs_selection = self.phones("alarms", "read", person).len() > 1;
        TOOLS
            .iter()
            .filter_map(|tool| {
                let phones = self.candidates(tool, person, bot);
                if tool.name == desktop_calendar::CREATE {
                    let macs = self.calendar_macs(person, bot);
                    if !macs.is_empty() {
                        return Some(self.calendar_schema(tool, phones, person, bot, macs));
                    }
                }
                if phones.is_empty() {
                    return None;
                }
                if draft(&tool.name) && bot.is_some() && !phones.iter().any(|d| self.permitted(d.text("id").unwrap_or_default(), tool, bot, true, person)) {
                    return None;
                }
                if tool.name == "phone_calendar_events" {
                    let device = phones.first()?.text("id")?;
                    let mut shown = json!({"name":tool.name,"source":tool.source,"readOnly":true,"parameters":tool.parameters,"description":tool.description});
                    let capable = self.sources_of(device).at("_policy").yes("calendarAgenda");
                    if capable && bk_base::experiments::enabled("agenda") {
                        // The device is private dispatch metadata, never a tool argument.
                        shown["agendaDevice"] = json!(device);
                    } else {
                        // Keep the ordinary absolute-date interface. A current
                        // phone can still prove coverage for that single page.
                        if capable {
                            shown["coverageDevice"] = json!(device);
                        } else {
                            shown["legacyAgenda"] = true.into();
                        }
                        let schema = &mut shown["parameters"];
                        schema.as_object_mut()?.shift_remove("oneOf");
                        schema["required"] = json!(["from","to"]);
                        let properties = schema["properties"].as_object_mut()?;
                        for key in ["view","cursor","day"] {properties.shift_remove(key);}
                        shown["description"] = json!("Read events on the phone between two dates. If the phone does not confirm calendar coverage, the list may be incomplete.");
                    }
                    return Some(shown);
                }
                let parameters = if tool.source == "alarms" {
                    phone_parameters(tool, &phones, needs_selection)
                } else if apple(&tool.source) {
                    phone_parameters(tool, &phones, phones.len() > 1)
                } else {
                    tool.parameters.clone()
                };
                Some(json!({ "name": tool.name, "description": tool.description, "readOnly": tool.level == "read", "source": tool.source, "parameters": parameters }))
            })
            .collect()
    }

    /// Whether a bot may use a tool on a phone now: the phone's policy for this bot, and for Apple tools a
    /// private chat someone is watching.
    pub fn permitted(&self, device: &str, tool: &DeviceTool, bot: Option<&str>, attended: bool, person: &str) -> bool {
        self.permitted_for(device, &tool.source, &tool.name, &tool.level, bot, attended, person)
    }

    #[allow(clippy::too_many_arguments)]
    fn permitted_for(&self, device: &str, source: &str, name: &str, level: &str, bot: Option<&str>, attended: bool, person: &str) -> bool {
        let sources = self.sources_of(device);
        let policy = sources.at("_policy");
        // Mail on older phones has a source switch but no per-bot policy. Its
        // pairing, owner and switch still need to match when the sheet answers.
        if draft(name)
            && (!attended
                || bot.is_none_or(str::is_empty)
                || rank(sources.text(source).unwrap_or("off")) < rank(level)
                || !self.host.device(device).is_some_and(|d| d.text("kind") == Some("phone") && owned_by(&d, person)))
        {
            return false;
        }
        if !bk_base::json::truthy(policy) {
            return source != "messages" && !apple(source);
        }
        if source == "homekit" && name != "phone_home_control" && policy.at("homekitV2") != &Value::Bool(true) {
            return false;
        }
        let record = self.host.device(device);
        let named = bot.is_some_and(|bot| !bot.is_empty());
        if apple(source) && (!record.as_ref().is_some_and(|record| person_iphone(record, person)) || !self.host.is_live(device) || !named || !attended) {
            return false;
        }
        let agent = bot.map(|bot| Value::String(bot.to_owned()));
        let grant = resolve(Some(policy), source, &Who { agent: agent.as_ref(), ..Who::default() });
        allows_level(&grant, level) && (!grant.ask || (attended && named))
    }

    /// A phone sent its switches (and its policy, when it has one). Calls that the change makes unusable
    /// fail at once.
    pub fn set_sources(&self, device_id: &str, sources: &Value, supplied: &Value) -> Result<()> {
        let policy = (!supplied.is_null()).then(|| clean_policy(Some(supplied), false));
        let mut clean = match &policy {
            Some(policy) => {
                let ceiling: Map = DEVICE_SOURCES
                    .iter()
                    .filter_map(|source| {
                        let level = policy.at("ceiling").at(source);
                        let rule = SOURCE_RULES.iter().find(|rule| rule.name == *source)?;
                        let level = if level.as_str() == Some("ask") {
                            Value::String(rule.levels.last().copied().unwrap_or_default().to_owned())
                        } else {
                            level.clone()
                        };
                        (!level.is_null()).then(|| ((*source).to_owned(), level))
                    })
                    .collect();
                clean_sources(&Value::Object(ceiling))
            }
            None => clean_sources(sources),
        };
        let mut fields = clean.as_object().cloned().unwrap_or_default();
        match &policy {
            Some(policy) => {
                fields.insert("_policy".into(), policy.clone());
            }
            None => {
                for key in ["messages", "reminders", "homekit"] {
                    fields.shift_remove(key);
                }
            }
        }
        clean = Value::Object(fields);
        let replaced = field_json(&self.sources_of(device_id), "_policy") != field_json(&clean, "_policy");
        let device = self.host.device(device_id);
        let member = device.as_ref().and_then(|device| device.at("memberId").as_str().filter(|member| !member.is_empty())).unwrap_or(OWNER);
        if (bk_base::json::truthy(clean.at("reminders")) || bk_base::json::truthy(clean.at("homekit")))
            && !device.as_ref().is_some_and(|device| person_iphone(device, member))
        {
            return Err(failure("Only an iPhone can share Apple Home or Reminders."));
        }
        if device.as_ref().and_then(|device| device.text("kind")) != Some("phone") {
            return Err(failure(if bk_base::json::truthy(clean.at("alarms")) {
                "Only a phone can share alarms."
            } else {
                "Share phone tools from a paired phone."
            }));
        }
        self.host.set_sources(device_id, clean.clone());
        let open: Vec<(String, String, &'static DeviceTool)> =
            self.pending.lock().iter().map(|(id, entry)| (id.clone(), entry.ask.text("deviceId").unwrap_or_default().to_owned(), entry.tool)).collect();
        for (id, owner, tool) in open {
            if owner != device_id {
                continue;
            }
            let held = rank(clean.at(&tool.source).as_str().unwrap_or("off"));
            if tool.source == "alarms" && held < rank(&tool.level) {
                self.settle(&id, Err("Alarm access was withdrawn on this phone.".into()));
            } else if replaced || held < rank(&tool.level) {
                self.settle(&id, Err("Access changed on this phone.".into()));
            }
        }
        self.host.changed();
        self.host.on_tools();
        Ok(())
    }

    fn draft_current(&self, ask: &Value, tool: &DeviceTool) -> bool {
        let person = ask.text("person").unwrap_or(OWNER);
        let (Some(bot), Some(device)) = (ask.filled("botId"), ask.filled("deviceId")) else { return false };
        self.host.is_live(device)
            && self.host.private_bot_chat(ask.filled("chatId"), bot, person)
            && self.permitted(device, tool, Some(bot), ask.yes("attended"), person)
            && (tool.source != "messages" || !ask.at("args").truthy("contact") || self.permitted_for(device, "contacts", "", "read", Some(bot), true, person))
    }

    /// The calls waiting on a phone, as the "asks" part carries them. A queued private action is dropped
    /// when its chat is no longer private or its permission changed.
    pub fn asks(&self) -> Vec<Value> {
        self.prune_requests();
        let open: Vec<(String, Value, &'static DeviceTool)> =
            self.pending.lock().iter().map(|(id, entry)| (id.clone(), entry.ask.clone(), entry.tool)).collect();
        for (id, ask, tool) in open {
            if draft(&tool.name) && !self.draft_current(&ask, tool) {
                self.settle(&id, Err("Device access changed.".into()));
            }
            if !apple(&tool.source) {
                continue;
            }
            let person = ask.text("person").unwrap_or(OWNER);
            if !self.host.private_chat(ask.text("chatId"), ask.text("botId"), person) {
                self.settle(&id, Err("This iPhone request is no longer private.".into()));
            } else if !self.permitted(ask.text("deviceId").unwrap_or_default(), tool, ask.text("botId"), ask.at("attended") == &Value::Bool(true), person) {
                self.settle(&id, Err("Device access changed.".into()));
            }
        }
        self.pending.lock().values().map(|entry| entry.ask.clone()).collect()
    }

    /// Ends an ask with an answer or an error, once. Whoever asked first wins; later ones find nothing.
    fn settle(&self, id: &str, outcome: Outcome) {
        let Some(mut entry) = self.pending.lock().shift_remove(id) else { return };
        self.host.changed();
        if let Some(reply) = entry.reply.take() {
            let _ = reply.send(outcome);
        }
    }

    /// Runs a tool on a phone and resolves with its result. Fails with a sentence a bot can read: no phone
    /// allows it, the phone didn't answer, or the phone said no.
    pub async fn call(&self, name: &str, args: &Value, options: DeviceCall) -> Result<Value> {
        let person = person_of(&options.person);
        let bot = options.bot_id.as_deref();

        let Some(tool) = tool_named(name) else { return Err(error(&format!("There is no phone tool named {}.", js::head(name, 60)))) };
        let Some(given) = args.as_object() else { return Err(error("The arguments must be an object.")) };
        let mut args = given.clone();
        let is_alarm = tool.source == "alarms";
        if is_alarm {
            args = alarm_args(tool, &args, &self.phones("alarms", "read", person), self.host.now())?;
        }
        let mut phones = self.candidates(tool, person, if args.contains_key("deviceId") { None } else { bot });
        if name == desktop_calendar::CREATE {
            if let Some(target) = args.shift_remove("deviceId") {
                let id = target.as_str().filter(|id| !id.is_empty()).ok_or_else(|| error("Choose the intended Calendar device."))?;
                phones.retain(|phone| phone.text("id") == Some(id));
                if phones.is_empty() {
                    return self.call_desktop(tool, id, args, options).await;
                }
            } else if !self.calendar_macs(person, bot).is_empty() {
                return Err(error("Choose the intended Calendar device by deviceId."));
            }
        } else if tool.source == "calendar" && args.contains_key("deviceId") {
            return Err(error("Only event creation accepts a Calendar deviceId."));
        }
        let person = person.to_owned();
        let DeviceCall { chat_id, cancel, attended, agenda, .. } = options;
        let is_apple = apple(&tool.source);
        let chat = chat_id.as_deref().filter(|chat| !chat.is_empty());
        if is_apple {
            if bot.is_none_or(str::is_empty) || chat.is_none() || !attended || !self.host.private_chat(chat, bot, &person) {
                return Err(error("Use this iPhone tool in a private chat."));
            }
            let known = tool.parameters.at("properties");
            if args.keys().any(|key| !known.has(key)) {
                return Err(error("Unknown iPhone tool argument."));
            }
            if tool.source == "homekit" {
                let required: Vec<&str> =
                    tool.parameters.at("required").as_array().map(|list| list.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
                if !valid_home_request(&HomeTool { name: &tool.name, level: &tool.level, required }, &Value::Object(args.clone())) {
                    return Err(error("Check the Apple Home target, action and value before trying again."));
                }
            }
            if !args.contains_key("deviceId") && phones.len() > 1 {
                return Err(error("Choose the intended iPhone by deviceId."));
            }
            let wanted = args.get("deviceId");
            let selected = match wanted {
                None => phones.first(),
                Some(wanted) => phones.iter().find(|phone| phone.at("id") == wanted),
            };
            let Some(selected) = selected else {
                if wanted.is_none() && !self.phones(&tool.source, &tool.level, &person).is_empty() {
                    return Err(error("This bot cannot use that phone permission here."));
                }
                return Err(error(&format!("Connect the selected iPhone and allow {} in Device access.", source_name(&tool.source))));
            };
            args.insert("deviceId".into(), selected.at("id").clone());
        }
        let named = bot.is_some_and(|bot| !bot.is_empty());
        if draft(name) {
            if !attended || !named || chat.is_none() || !self.host.private_bot_chat(chat, bot.unwrap_or_default(), &person) {
                return Err(error("Use this iPhone tool in a private chat."));
            }
            if args.contains_key("deviceId") {
                return Err(error("A draft cannot choose a different phone."));
            }
            if !phones.is_empty() {
                phones = self.phone_in_use(phones, &tool.source)?;
            }
        }
        let calendar = name == "phone_calendar_events";
        let continuation = calendar && args.contains_key("cursor");
        if calendar {
            if let Some(context) = agenda.as_ref() {
                let Some(pin) = context.filled("deviceId") else { return Err(error("Check the selected calendar phone.")) };
                if !self.sources_of(pin).at("_policy").yes("calendarAgenda")
                    || context.filled("scope").is_none()
                    || context.at("at").as_i64().is_none_or(|at| at <= 0)
                {
                    return Err(Error::coded("ACCESS_CHANGED", "Calendar access changed. Check the phone again."));
                }
                phones.retain(|phone| phone.at("id") == pin);
                if phones.is_empty() || continuation && !self.host.is_live(pin) {
                    return Err(Error::coded("ACCESS_CHANGED", "The phone with this calendar is no longer connected."));
                }
            } else if continuation || args.contains_key("day") || args.contains_key("view") {
                return Err(error("Use a start and end date on this phone."));
            }
        }
        let device = phones.iter().find(|phone| (!is_alarm && !is_apple) || args.get("deviceId").is_some_and(|wanted| phone.at("id") == wanted));
        if let Some(device) = device {
            let id = device.text("id").unwrap_or_default();
            if !self.permitted(id, tool, bot, attended, &person) {
                return Err(error("This bot cannot use that phone permission here."));
            }
            if tool.source == "messages"
                && args.get("contact").is_some_and(bk_base::json::truthy)
                && !self.permitted_for(id, "contacts", "", "read", bot, attended, &person)
            {
                return Err(error("Contact lookup is off. Leave the recipient blank for manual entry."));
            }
        }
        let Some(device) = device else {
            if is_alarm {
                return Err(error("The selected phone doesn't allow alarm changes. Choose Set and cancel in Device access on that phone."));
            }
            let need = if tool.level == "interact" { "Read and interact" } else { "Read" };
            return Err(error(&format!(
                "No phone allows this. The person can switch {} to {need} in Botkins on their phone, under Tools › Device access.",
                source_name(&tool.source)
            )));
        };
        let device_id = device.text("id").unwrap_or_default().to_owned();
        let mut file = None;
        if tool.source == "messages" && args.get("picture").is_some_and(|picture| !picture.is_null()) {
            let found = picture_at(args.get("picture").unwrap_or(&Value::Null))?;
            args.insert("picture".into(), Value::String(found.0.clone()));
            file = Some(found);
        }
        if let Some(key) = &tool.send {
            let found = picture_at(args.get(key).unwrap_or(&Value::Null))?;
            // The phone fetches the picture with "link.device.file"; the path on this computer stays here.
            args.insert(key.clone(), Value::String(found.0.clone()));
            file = Some(found);
        }
        if self.pending.lock().len() >= MAX_ASKS {
            return Err(error("Too many phone tools are waiting. Try again in a moment."));
        }
        if cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
            return Err(error("Stopped."));
        }

        let id = URL_SAFE_NO_PAD.encode(random_bytes::<9>());
        let mut ask = Map::new();
        ask.insert("id".into(), id.clone().into());
        ask.insert("deviceId".into(), device_id.clone().into());
        ask.insert("tool".into(), tool.name.clone().into());
        if calendar && let Some(context) = agenda {
            ask.insert("agenda".into(), json!({"at":context.at("at"),"scope":context.at("scope")}));
        }
        if tool.name == "phone_home_set" && bk_base::experiments::enabled("verified-home") && self.sources_of(&device_id).at("_policy").yes("homeReadback") {
            ask.insert("homeCheck".into(), URL_SAFE_NO_PAD.encode(random_bytes::<16>()).into());
        }
        ask.insert("args".into(), Value::Object(args));
        ask.insert("at".into(), self.host.now().into());
        if let Some(bot) = bot.filter(|bot| !bot.is_empty()) {
            ask.insert("botId".into(), bot.into());
        }
        if let Some(chat) = chat {
            ask.insert("chatId".into(), chat.into());
        }
        if person != OWNER {
            ask.insert("person".into(), person.clone().into());
        }
        if attended {
            ask.insert("attended".into(), true.into());
        }
        let ask = Value::Object(ask);
        if draft(name) && !self.draft_current(&ask, tool) {
            return Err(error("Device access changed."));
        }
        let (reply, mut answer) = oneshot::channel();
        let asleep = !is_alarm && !is_apple && !continuation && !self.host.present(&device_id);
        // A tool the person finishes by hand needs the app in front, so they are told at once.
        if asleep && tool.hands {
            self.nudge(&device_id, tool, bot, chat);
        }
        self.pending.lock().insert(id.clone(), Entry { desktop: None, ask, tool, file, reply: Some(reply) });
        self.host.changed();
        let _guard = Guard { tools: self, id: id.clone() };
        if asleep && !tool.hands {
            self.host.wake(&device_id);
        }

        let limit = Instant::now() + Duration::from_millis(if tool.hands { HANDS_MS } else { ANSWER_MS });
        let nudge_at = (asleep && !tool.hands).then(|| Instant::now() + Duration::from_millis(NUDGE_MS));
        let mut nudged = nudge_at.is_none();
        let never = CancellationToken::new();
        let cancel = cancel.unwrap_or(never);
        loop {
            tokio::select! {
                outcome = &mut answer => return outcome.unwrap_or_else(|_| Err("Stopped.".into())).map_err(Error::new),
                () = tokio::time::sleep_until(limit) => {
                    let message = if tool.hands { "The person didn't finish this on their phone in time." } else { "The phone didn't answer. It may be off, out of reach, or Botkins may need to be opened on it." };
                    self.settle(&id, Err(message.into()));
                    if continuation {
                        return Err(Error::coded("CALENDAR_PAGE_UNAVAILABLE", "The phone didn’t finish sending the remaining calendar events."));
                    }
                }
                () = cancel.cancelled() => self.settle(&id, Err("Stopped.".into())),
                () = async { tokio::time::sleep_until(nudge_at.unwrap_or(limit)).await }, if !nudged => {
                    nudged = true;
                    if self.pending.lock().contains_key(&id) {
                        self.nudge(&device_id, tool, bot, chat);
                    }
                }
            }
        }
    }

    fn nudge(&self, device: &str, tool: &DeviceTool, bot: Option<&str>, chat: Option<&str>) {
        let name = bot.and_then(|bot| self.host.bot_name(bot)).unwrap_or_else(|| "A bot".into());
        let message = json!({ "t": format!("{name} is waiting on your phone"), "m": format!("Open Botkins to let it use {}.", source_name(&tool.source)), "c": chat, "k": "device" });
        self.host.notify(device, message, true, 120);
    }

    /// The file an ask sends along, for the phone it is addressed to and while the ask is open:
    /// `{ name, data }` with the bytes in base64.
    pub fn file(&self, device: &str, id: &Value) -> Result<Value> {
        let key = js::string(id);
        // Recheck a draft attachment before returning it, outside the pending lock.
        let selected = self
            .pending
            .lock()
            .get(&key)
            .filter(|entry| entry.ask.text("deviceId") == Some(device) && draft(&entry.tool.name))
            .map(|entry| (entry.ask.clone(), entry.tool));
        if selected.is_some_and(|(ask, tool)| !self.draft_current(&ask, tool)) {
            self.settle(&key, Err("Device access changed.".into()));
            return Err(failure("That question is no longer open."));
        }
        let pending = self.pending.lock();
        match pending.get(&key) {
            Some(entry) if entry.ask.text("deviceId") == Some(device) && entry.file.is_some() => {
                let (name, data) = entry.file.as_ref().map_or((String::new(), Vec::new()), |(name, data)| (name.clone(), data.clone()));
                Ok(json!({ "name": name, "data": STANDARD.encode(data) }))
            }
            _ => Err(failure("That question is no longer open.")),
        }
    }

    /// A phone's answer to one of its asks. Anything else is refused.
    pub fn answer(&self, device: &str, id: &Value, answer: &Value) -> Result<()> {
        let key = js::string(id);
        let (ask, tool) = match self.pending.lock().get(&key) {
            Some(entry) if entry.desktop.is_none() && entry.ask.text("deviceId") == Some(device) => (entry.ask.clone(), entry.tool),
            _ => return Err(failure("That question is no longer open.")),
        };
        let reject = |message: &str| {
            self.settle(&key, Err(message.to_owned()));
            Ok(())
        };
        if draft(&tool.name) && !self.draft_current(&ask, tool) {
            return reject("Device access changed.");
        }
        if answer.at("ok") != &Value::Bool(true) {
            if tool.source == "homekit" {
                return reject(if tool.level == "read" {
                    "Apple Home couldn't read that data. Check access and keep Botkins open on the selected iPhone."
                } else {
                    "Apple Home couldn't verify the change. Check the target and access before trying again."
                });
            }
            return reject(
                &answer
                    .text("error")
                    .filter(|error| !error.is_empty())
                    .map_or_else(|| "The phone couldn't do that.".to_owned(), |error| js::head(error, 400).to_string()),
            );
        }
        let mut result = answer.at("result").clone();
        let person = ask.text("person").unwrap_or(OWNER);
        let (bot, chat) = (ask.text("botId"), ask.text("chatId"));
        if ask.has("agenda") && !self.sources_of(device).at("_policy").yes("calendarAgenda")
            || !self.permitted(device, tool, bot, ask.at("attended") == &Value::Bool(true), person)
            || (apple(&tool.source) && !self.host.private_chat(chat, bot, person))
        {
            return reject("Device access changed.");
        }
        if tool.source == "homekit" && tool.level == "read" {
            match home_reading(&ask, &result) {
                Ok(reading) => result = reading,
                Err(_) => return reject("The iPhone returned an invalid Apple Home reading."),
            }
        } else if tool.source == "homekit" {
            if ask.has("homeCheck") && (!self.sources_of(device).at("_policy").yes("homeReadback") || answer.at("homeCheck") != ask.at("homeCheck")) {
                return reject("Apple Home didn’t confirm that setting.");
            }
            if result.at("status").as_str() != Some("applied") {
                return reject("Apple Home didn't verify the change.");
            }
            result = json!({ "status": "applied" });
        }
        if tool.source == "reminders" {
            let Some(fields) = result.as_object() else { return reject("The phone didn't verify the Reminders result.") };
            let mut fields = fields.clone();
            fields.insert("deviceId".into(), device.into());
            result = Value::Object(fields);
        }
        if tool.source == "messages" {
            let status = result.at("status").as_str().filter(|status| ["submitted", "cancelled", "failed", "invalid", "unavailable", "busy"].contains(status));
            let Some(status) = status else { return reject("Invalid Messages result.") };
            result = json!({ "status": status });
        }
        if tool.source == "alarms" {
            if !confirmed_alarm(&ask, &result, self.host.now()) {
                return reject("The phone didn't confirm the alarm request. Check the alarm list before retrying.");
            }
            let mut fields = result.as_object().cloned().unwrap_or_default();
            fields.insert("deviceId".into(), device.into());
            result = Value::Object(fields);
        }
        if tool.file {
            // The phone sent the picture as one of its own uploads; a bot is given the real file's path.
            let path =
                result.as_object().zip(self.uploads.as_ref()).and_then(|(_, uploads)| result.text("path").and_then(|path| uploads.own_file(device, path)));
            let Some(path) = path else { return reject("The photo didn't arrive.") };
            let mut fields = result.as_object().cloned().unwrap_or_default();
            fields.insert("path".into(), path.into());
            result = Value::Object(fields);
        }
        if js::len(&js::stringify(&result)) > MAX_RESULT {
            return reject("The phone's answer was too large. Ask for less at a time.");
        }
        self.settle(&key, Ok(result));
        Ok(())
    }

    /// A phone was removed: its asks fail now, and its tools go.
    pub fn forget(&self, device: &str) {
        self.desktops.lock().remove(device);
        let open: Vec<String> = self.pending.lock().iter().filter(|(_, entry)| entry.ask.text("deviceId") == Some(device)).map(|(id, _)| id.clone()).collect();
        for id in open {
            self.settle(&id, Err("That phone was removed.".into()));
        }
        self.host.on_tools();
    }

    /// The host is closing: every ask fails.
    pub fn dispose(&self) {
        self.desktops.lock().clear();
        let open: Vec<String> = self.pending.lock().keys().cloned().collect();
        for id in open {
            self.settle(&id, Err("Botkins is closing.".into()));
        }
    }

    /// How many calls wait on a phone.
    pub fn waiting(&self) -> usize {
        self.pending.lock().len()
    }
}

fn phone_parameters(tool: &DeviceTool, phones: &[Value], needs_selection: bool) -> Value {
    let choices: Vec<String> =
        phones.iter().map(|phone| format!("{}: {}", field_json(phone, "name").unwrap_or_else(|| "undefined".into()), js::string(phone.at("id")))).collect();
    let ids: Vec<Value> = phones.iter().map(|phone| phone.at("id").clone()).collect();
    let device_id = json!({ "type": "string", "enum": ids, "description": format!("Select the intended phone by ID. Ask if unclear. Connected phones: {}.", choices.join(", ")) });
    let mut properties = tool.parameters.at("properties").as_object().cloned().unwrap_or_default();
    properties.insert("deviceId".into(), device_id);
    let mut required: Vec<Value> = tool.parameters.at("required").as_array().cloned().unwrap_or_default();
    if needs_selection {
        required.push("deviceId".into());
    }
    json!({ "type": "object", "properties": properties, "required": required, "additionalProperties": false })
}

fn alarm_args(tool: &DeviceTool, args: &Map, phones: &[Value], now: i64) -> Result<Map> {
    let known = tool.parameters.at("properties");
    if args.keys().any(|key| !known.has(key)) {
        return Err(error("Unknown phone alarm argument."));
    }
    let wanted = args.get("deviceId");
    if wanted.is_none() && phones.len() > 1 {
        return Err(error("Choose a connected phone by deviceId."));
    }
    let device = match wanted {
        None => phones.first(),
        Some(wanted) => phones.iter().find(|phone| phone.at("id") == wanted),
    };
    let Some(device) = device else { return Err(error("Connect the selected phone and allow Alarms in Botkins under Device access.")) };
    let mut out = Map::new();
    out.insert("deviceId".into(), device.at("id").clone());
    if tool.name == "phone_alarm_create" {
        let title = args.get("title").and_then(Value::as_str).filter(|title| !js::trim(title).is_empty() && js::len(title) <= ALARM_TITLE_MAX);
        let Some(title) = title else { return Err(error(&format!("Give the alarm a title of 1 to {ALARM_TITLE_MAX} characters."))) };
        let at = args.get("at").cloned().unwrap_or(Value::Null);
        if alarm_time(&at).is_none_or(|time| time <= now) {
            return Err(error("Give a future ISO date and time with Z or an explicit offset."));
        }
        out.insert("title".into(), js::trim(title).into());
        out.insert("at".into(), at);
    } else if tool.name == "phone_alarm_cancel" {
        let id = args.get("id").cloned().unwrap_or(Value::Null);
        let Some(text) = id.as_str().filter(|_| is_alarm_id(&id)) else { return Err(error("Use the ID from phone_alarm_list on this phone.")) };
        out.insert("id".into(), text.to_lowercase().into());
    }
    Ok(out)
}

fn confirmed_alarm(ask: &Value, result: &Value, now: i64) -> bool {
    let tool = ask.text("tool").unwrap_or_default();
    if tool == "phone_alarm_list" {
        return result.at("alarms").as_array().is_some_and(|alarms| alarms.iter().all(is_phone_alarm));
    }
    if tool == "phone_alarm_cancel" {
        return result.at("cancelled") == &Value::Bool(true) && result.at("id") == ask.at("args").at("id");
    }
    let (Some(at), Some(title)) = (result.at("at").as_i64(), result.text("title")) else { return false };
    if !is_phone_alarm(result) || at <= now || alarm_time(ask.at("args").at("at")) != Some(at) || ask.at("args").text("title") != Some(title) {
        return false;
    }
    result.text("id") == Some(&alarm_id(ask.text("deviceId").unwrap_or_default(), title, at))
}

/// A picture on this computer, read to be sent to a phone: its name and bytes. Fails with a sentence a bot
/// can read.
fn picture_at(path: &Value) -> Result<(String, Vec<u8>)> {
    let Some(path) = path.as_str().map(Path::new).filter(|path| path.is_absolute()) else {
        return Err(error("Give the picture's full path on this computer."));
    };
    let extension = path.extension().map(|extension| extension.to_string_lossy().to_lowercase()).unwrap_or_default();
    if !PICTURES.contains(&extension.as_str()) {
        return Err(error("Only a picture can be saved to Photos (PNG, JPEG, HEIC, GIF or WebP)."));
    }
    let missing = || error("There is no picture at that path.");
    let meta = std::fs::metadata(path).ok().filter(std::fs::Metadata::is_file).ok_or_else(missing)?;
    if meta.len() > MAX_SEND {
        return Err(error("That picture is over 5 MB. Make it smaller first."));
    }
    let name = path.file_name().map(|name| js::head(&name.to_string_lossy(), 120).to_string()).unwrap_or_default();
    Ok((name, std::fs::read(path).map_err(|_| missing())?))
}

/// Every phone's switches by device id, for a host that keeps them in memory (tests, a link that has no
/// store of its own).
#[derive(Default)]
pub struct MemoryDevices {
    devices: Mutex<Vec<Value>>,
    sources: Mutex<HashMap<String, Value>>,
}

impl MemoryDevices {
    /// Pairs a device: `{ id, name, kind, platform?, memberId?, lastSeenAt? }`.
    pub fn add(&self, device: Value) {
        self.devices.lock().push(device);
    }
}

impl DeviceHost for MemoryDevices {
    fn devices(&self) -> Vec<Value> {
        self.devices.lock().clone()
    }
    fn sources(&self, device: &str) -> Value {
        self.sources.lock().get(device).cloned().unwrap_or_else(|| json!({}))
    }
    fn set_sources(&self, device: &str, sources: Value) {
        self.sources.lock().insert(device.to_owned(), sources);
    }
}
