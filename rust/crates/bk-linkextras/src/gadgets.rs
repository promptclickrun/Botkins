//! What the computer keeps for its gadgets, and what a gadget or the owner does with them. It follows the
//! `Gadgets` class of `mobile/link-host/gadget.mjs`: each gadget's view (the two parts it follows), the
//! recording it is sending, the samples of what is being read to it, the Wi-Fi changes waiting for it and a
//! restart it was asked for.
//!
//! Everything that belongs to the link itself (the paired devices, the app's state, the speech providers,
//! the drawing of faces) comes through [`GadgetHost`], with a do-nothing default for each method.

use std::{
    collections::HashMap,
    sync::{Arc, LazyLock},
};

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use bk_base::{Error, Json, Map, Result, Value, js, json, now_ms, random_bytes};
use bk_team::settings_sync::{AVATAR_MODEL_CAP, COMPUTER_USE_MODEL_CAP};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use indexmap::IndexMap;
use parking_lot::Mutex;
use regex::Regex;
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;

use crate::{
    gadget::{
        PartInput, RATES, WIFI_WAIT_MS, clean_hello, clean_introduction, clean_settings, clean_wifi_change, gadget_defaults, gadget_part, number_of, refuse,
    },
    speech::{LATER_PART_MAX, pcm_from_wav, resample, speakable, split_for_speech, wav_from_pcm},
};

/// One recording: a minute and a half at 24 kHz, in bytes.
const MAX_HEAR: usize = 4_500_000;
const HEAR_IDLE_MS: i64 = 60_000;
const MAX_WIFI_CHANGES: usize = 4;
/// Samples for one call: a second or so by default, so a gadget plays while it fetches.
const SLICE_MIN: usize = 2_000;
const SLICE_NORMAL: usize = 32_000;
const SLICE_MAX: usize = 512_000;
const SPOKEN_KEPT: usize = 12;
const SPOKEN_MS: i64 = 5 * 60_000;
/// The poses a Botkin takes.
pub const POSES: [&str; 7] = ["ready", "listening", "working", "speaking", "needs", "waiting", "sleepy"];

static TAKE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,40}$").expect("a fixed pattern"));
static LANGUAGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$").expect("a fixed pattern"));

/// Audio from a speech provider.
#[derive(Debug, Clone)]
pub struct Spoken {
    /// `wav` is the only format a gadget can play.
    pub format: String,
    /// The audio file's bytes.
    pub audio: Vec<u8>,
}

/// What the link does for its gadgets. Each method has a default that does nothing.
pub trait GadgetHost: Send + Sync {
    /// A paired device, as the link keeps it.
    fn device(&self, _id: &str) -> Option<Value> {
        None
    }
    /// Every paired device.
    fn devices(&self) -> Vec<Value> {
        Vec::new()
    }
    /// Changes a gadget's own fields (`device.gadget`): a field whose new value is null or `""` is taken
    /// away; nothing is written when nothing changed.
    fn set_gadget(&self, _id: &str, _patch: &Value) {}
    /// A part of the app's state the link keeps for its devices (`meta`, `bots`, `live`, `voice`,
    /// `run:<chat>`), parsed.
    fn part(&self, _name: &str) -> Option<Value> {
        None
    }
    /// A chat with its messages, or nothing. A long one may give its last messages alone, and says with
    /// `from` how many come before them.
    fn chat(&self, _id: &str) -> Option<Value> {
        None
    }
    /// A message by its place in the chat.
    fn message(&self, chat: &str, index: usize) -> Option<Value> {
        let chat = self.chat(chat)?;
        let from = chat.at("from").as_u64().unwrap_or(0) as usize;
        chat.at("messages").as_array()?.get(index.checked_sub(from)?).cloned()
    }
    /// Whether the bot exists.
    fn bot_exists(&self, _id: &str) -> bool {
        false
    }
    /// Whether a turn is under way in the chat.
    fn busy(&self, _chat: &str) -> bool {
        false
    }
    /// Starts a chat with a bot, for `person`; answers its id.
    fn create_chat(&self, _bot: &str, _person: &str) -> bk_core::BoxFuture<Result<Value>> {
        Box::pin(async { Err(Error::system("There is no host.")) })
    }
    /// Sends words to a chat as `person`. `busy`: a turn is under way, so the words steer it. The words are
    /// spoken and transcribed, so they are never a script command.
    fn send(&self, _chat: &str, _text: &str, _busy: bool, _person: &str) -> bk_core::BoxFuture<Result<()>> {
        Box::pin(async { Err(Error::system("There is no host.")) })
    }
    /// Speech to text for a recording (a WAV), in a language when one was named; answers the words.
    fn transcribe(&self, _wav: Vec<u8>, _language: Option<String>) -> bk_core::BoxFuture<Result<String>> {
        Box::pin(async { Err(Error::system("There is no host.")) })
    }
    /// Text to speech as samples, in the bot's own voice when it has one.
    fn speak(&self, _text: &str, _bot: Option<&str>) -> bk_core::BoxFuture<Result<Spoken>> {
        Box::pin(async { Err(Error::system("There is no host.")) })
    }
    /// Whether a session could ever be opened with this key (it is a point on the curve).
    fn can_agree(&self, _key: &[u8]) -> bool {
        true
    }
    /// Pairs a gadget: `{ name, platform: "esp32", kind: "gadget", publicKey }`; answers the device.
    fn add_device(&self, _name: &str, _key: &[u8]) -> Result<Value> {
        Err(Error::system("There is no host."))
    }
    /// Unpairs a device (an earlier entry of the same gadget).
    fn remove_device(&self, _id: &str) {}
    /// What a gadget is given when it is introduced: `{ deviceId, serverId, serverKey, name, hosts }`.
    fn introduction(&self, _device: &Value) -> Value {
        Value::Null
    }
    /// Whether this computer can draw Botkins (the design kit is there).
    fn draws(&self) -> bool {
        false
    }
    /// The name of a look's set of faces.
    fn look_id(&self, _look: &Value) -> Option<String> {
        None
    }
    /// A Botkin in a pose, as SVG text.
    fn svg(&self, _look: &Value, _pose: &str) -> Option<String> {
        None
    }
    /// The next version number of a part (shared with every other part the link sends).
    fn next_version(&self) -> u64 {
        0
    }
    /// What the owner's device list shows, for `link.gadgets.configure`'s answer.
    fn devices_view(&self, _asking: &str) -> Value {
        Value::Null
    }
    /// Something a device sees changed: tell the connected ones.
    fn changed(&self) {}
    /// A gadget was paired.
    fn paired(&self, _device: &Value) {}
    /// The app's own page (status) changed.
    fn status(&self) {}
    /// Now, in milliseconds.
    fn now(&self) -> i64 {
        now_ms()
    }
}

/// A host with no link behind it.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoGadgets;

impl GadgetHost for NoGadgets {}

/// What a gadget follows: its parts, each with a version that changes only when its content does, and the
/// chats whose reply text it is sent as it is written.
#[derive(Debug, Clone, Default)]
pub struct GadgetView {
    /// `meta` and `gadget`.
    pub names: Vec<String>,
    /// Each part's JSON and version.
    pub parts: Vec<(String, String, u64)>,
    /// The chats whose streaming text goes to the gadget.
    pub texts: Vec<String>,
}

struct Take {
    take: String,
    rate: u32,
    chunks: Vec<Vec<u8>>,
    size: usize,
    at: i64,
}

type Pcm = Shared<BoxFuture<'static, std::result::Result<Arc<Vec<u8>>, Error>>>;

struct Kept {
    pcm: Pcm,
    at: i64,
    token: u64,
}

#[derive(Default)]
struct State {
    views: HashMap<String, IndexMap<String, (String, u64)>>,
    takes: HashMap<String, Take>,
    spoken: IndexMap<String, Kept>,
    saying: HashMap<String, Arc<AsyncMutex<()>>>,
    worded: (Option<String>, String, Vec<String>),
    wifi: HashMap<String, Vec<Value>>,
    restarts: HashMap<String, String>,
    token: u64,
}

/// The computer's side of its gadgets.
pub struct Gadgets {
    host: Arc<dyn GadgetHost>,
    state: Mutex<State>,
}

/// `randomUUID().slice(0, 12)`.
fn short_id() -> String {
    let bytes = random_bytes::<6>();
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{}-{}", &hex[..8], &hex[8..11])
}

fn gadget_field<'a>(device: &'a Value, key: &str) -> &'a Value {
    device.at("gadget").at(key)
}

impl Gadgets {
    /// Gadgets over a host.
    pub fn new(host: Arc<dyn GadgetHost>) -> Arc<Self> {
        Arc::new(Self { host, state: Mutex::new(State::default()) })
    }

    /// A gadget as the device list shows it: its board, firmware and bot, its settings over the defaults, its
    /// Wi-Fi (names only), the changes it hasn't taken yet (by name) and a restart under way (`gadgetView`).
    /// Never its key or a password.
    pub fn device_view(&self, device: &Value) -> Value {
        let id = device.text("id").unwrap_or_default();
        let mine = device.at("gadget");
        let mut out = Map::new();
        for key in ["board", "firmware", "botId"] {
            if bk_base::json::truthy(mine.at(key)) {
                out.insert(key.into(), mine.at(key).clone());
            }
        }
        let mut settings = gadget_defaults();
        settings.extend(mine.at("settings").as_object().cloned().unwrap_or_default());
        out.insert("settings".into(), Value::Object(settings));
        if bk_base::json::truthy(mine.at("wifi")) {
            out.insert("wifi".into(), mine.at("wifi").clone());
        }
        let waiting = self.pending_wifi(id);
        if !waiting.is_empty() {
            let named: Vec<Value> = waiting
                .iter()
                .map(|change| {
                    if bk_base::json::truthy(change.at("add")) {
                        json!({ "add": change.at("add").at("ssid").clone() })
                    } else {
                        json!({ "forget": change.at("forget").clone() })
                    }
                })
                .collect();
            out.insert("wifiWaiting".into(), Value::Array(named));
        }
        if self.state.lock().restarts.contains_key(id) {
            out.insert("restarting".into(), true.into());
        }
        Value::Object(out)
    }

    /// What the owner's device list shows, asked by a device (or the window, with an empty id).
    pub fn devices_view(&self, asking: &str) -> Value {
        self.host.devices_view(asking)
    }

    /// The bot a gadget talks with now, as the "bots" part has it (with its look).
    pub fn bot_of(&self, device: &Value) -> Option<Value> {
        self.bot_in(device, self.host.part("bots"))
    }

    fn bot_in(&self, device: &Value, bots: Option<Value>) -> Option<Value> {
        let bots = bots.and_then(|bots| bots.as_array().cloned()).unwrap_or_default();
        let chat = self.chat_of(device);
        let wanted =
            chat.as_ref().and_then(|chat| Some(chat.at("botId")).filter(|id| !id.is_null()).cloned()).unwrap_or_else(|| gadget_field(device, "botId").clone());
        bots.iter()
            .find(|bot| !wanted.is_null() && bot.at("id") == &wanted)
            .or_else(|| bots.iter().find(|bot| !bk_base::json::truthy(bot.at("hidden"))))
            .or(bots.first())
            .cloned()
    }

    /// One gadget, by id, for an owner's call.
    pub fn gadget(&self, id: &Value) -> Result<Value> {
        id.as_str()
            .and_then(|id| self.host.device(id))
            .filter(|device| device.text("kind") == Some("gadget"))
            .ok_or_else(|| refuse("That gadget is no longer paired."))
    }

    /// The gadget a session belongs to. Only a gadget makes a gadget's calls.
    pub fn of(&self, device_id: Option<&str>) -> Result<Value> {
        device_id.and_then(|id| self.host.device(id)).filter(|device| device.text("kind") == Some("gadget")).ok_or_else(|| refuse("Only a gadget can do that."))
    }

    /// Waiting Wi-Fi changes for a gadget, without the ones that waited too long.
    pub fn pending_wifi(&self, device: &str) -> Vec<Value> {
        let now = self.host.now();
        let mut state = self.state.lock();
        let left: Vec<Value> =
            state.wifi.get(device).into_iter().flatten().filter(|change| now - change.at("at").as_i64().unwrap_or(0) < WIFI_WAIT_MS).cloned().collect();
        if left.is_empty() {
            state.wifi.remove(device);
        } else {
            state.wifi.insert(device.to_owned(), left.clone());
        }
        left
    }

    /// A reply as plain words and the parts it is read in. The newest one is kept, since every gadget's every
    /// sync asks.
    pub fn words(&self, markdown: &str) -> (String, Vec<String>) {
        {
            let state = self.state.lock();
            if state.worded.0.as_deref() == Some(markdown) {
                return (state.worded.1.clone(), state.worded.2.clone());
            }
        }
        let text = speakable(markdown);
        let parts = split_for_speech(&text, LATER_PART_MAX);
        self.state.lock().worded = (Some(markdown.to_owned()), text.clone(), parts.clone());
        (text, parts)
    }

    /// A device that was removed takes what was kept for it along.
    pub fn forget(&self, device: &str) {
        let mut state = self.state.lock();
        state.views.remove(device);
        state.takes.remove(device);
        state.saying.remove(device);
        state.wifi.remove(device);
        state.restarts.remove(device);
    }

    /// Names a gadget by its key, so it can open a session without a pairing code. Answers what the gadget
    /// needs to find and know this computer; the caller hands that to the gadget.
    pub fn add(&self, input: &Value) -> Result<Value> {
        let made = clean_introduction(input)?;
        if made.bot_id.as_deref().is_some_and(|bot| !self.host.bot_exists(bot)) {
            return Err(refuse("This bot no longer exists."));
        }
        // A key no session could ever be opened with (a low-order point) is refused here, in words.
        if !self.host.can_agree(&made.public_key) {
            return Err(refuse("That isn't a gadget's key."));
        }
        // A gadget that is introduced again (after a reset of its settings, or to another bot) replaces its own
        // earlier entry, and only that: a key some phone or computer paired with is not a gadget's to take.
        let key = URL_SAFE_NO_PAD.encode(&made.public_key);
        let same: Vec<Value> = self.host.devices().into_iter().filter(|device| device.text("publicKey") == Some(key.as_str())).collect();
        if same.iter().any(|device| device.text("kind") != Some("gadget") || bk_base::json::truthy(device.at("memberId"))) {
            return Err(refuse("That key belongs to another paired device."));
        }
        // What the owner set for it stays: its settings, and its bot unless another is named.
        let kept = same.last().map(|device| device.at("gadget").clone()).unwrap_or(Value::Null);
        for old in &same {
            self.host.remove_device(old.text("id").unwrap_or_default());
        }
        let name = if made.name.is_empty() { if made.board.is_empty() { "Gadget".to_owned() } else { made.board.clone() } } else { made.name.clone() };
        let device = self.host.add_device(&name, &made.public_key).map_err(|error| refuse(error.message()))?;
        let mut patch = Map::new();
        if bk_base::json::truthy(kept.at("settings")) {
            patch.insert("settings".into(), kept.at("settings").clone());
        }
        if bk_base::json::truthy(kept.at("botId")) {
            patch.insert("botId".into(), kept.at("botId").clone());
        }
        if !made.board.is_empty() {
            patch.insert("board".into(), made.board.clone().into());
        }
        if let Some(bot) = &made.bot_id {
            patch.insert("botId".into(), bot.clone().into());
        }
        self.host.set_gadget(device.text("id").unwrap_or_default(), &Value::Object(patch));
        self.host.changed();
        self.host.paired(&device);
        self.host.status();
        Ok(self.host.introduction(&device))
    }

    /// The gadget's chat as the app has it now, with its messages. Nothing when it has none, or it is gone.
    pub fn chat_of(&self, device: &Value) -> Option<Value> {
        let id = gadget_field(device, "chatId").as_str().filter(|id| !id.is_empty())?;
        self.host.chat(id).filter(|chat| !bk_base::json::truthy(chat.at("hostDispatch")))
    }

    /// The two parts a gadget follows, each with a version that changes only when its content does.
    pub fn view(&self, device: &Value) -> GadgetView {
        self.view_of(device, &|name| self.host.part(name))
    }

    /// The same for whoever makes the parts and has them in hand: `read` gives the value of one.
    pub fn view_of(&self, device: &Value, read: &dyn Fn(&str) -> Option<Value>) -> GadgetView {
        let id = device.text("id").unwrap_or_default().to_owned();
        let meta = read("meta").unwrap_or_else(|| json!({}));
        let chat = self.chat_of(device);
        let settings = read("voice").unwrap_or_else(|| json!({}));
        let run = chat.as_ref().and_then(|chat| read(&format!("run:{}", chat.text("id").unwrap_or_default())));
        let bot = if self.host.draws() { self.bot_in(device, read("bots")) } else { None };
        let capabilities: Vec<Value> = meta
            .at("capabilities")
            .as_array()
            .into_iter()
            .flatten()
            .filter(|name| !matches!(name.as_str(), Some(name) if name == COMPUTER_USE_MODEL_CAP || name == AVATAR_MODEL_CAP || name == "generated-avatars-v1"))
            .cloned()
            .collect();
        let mut shown = Map::new();
        for key in ["app", "version", "name", "serverId", "protocol"] {
            if !meta.at(key).is_null() {
                shown.insert(key.into(), meta.at(key).clone());
            }
        }
        shown.insert("capabilities".into(), Value::Array(capabilities));
        shown.insert("you".into(), json!({ "kind": "gadget", "deviceId": id }));
        let provider =
            |kind: &str| settings.at(kind).at("provider").as_str().is_some_and(|provider| provider != "device") && bk_base::json::truthy(settings.at(kind));
        let voice = json!({ "hear": provider("stt"), "speak": provider("tts"), "live": settings.at("live").at("provider").clone() });
        let steps = if run.as_ref().is_some_and(|run| run.text("status") == Some("Working")) {
            run.as_ref().and_then(|run| run.at("steps").as_array()).map_or(0, Vec::len)
        } else {
            0
        };
        let face = bot.as_ref().map(|bot| json!({ "look": self.host.look_id(bot.at("look")) }));
        let bots: Vec<Value> = read("bots").and_then(|bots| bots.as_array().cloned()).unwrap_or_default();
        let wifi = self.pending_wifi(&id);
        let restart = self.state.lock().restarts.get(&id).cloned();
        let words = |text: &str| {
            let (plain, parts) = self.words(text);
            (plain, parts.len())
        };
        let live = read("live").unwrap_or_else(|| json!({}));
        let part = gadget_part(&PartInput {
            device,
            bots: &bots,
            chat: chat.as_ref(),
            live: &live,
            voice: &voice,
            words: &words,
            steps,
            face: face.as_ref(),
            wifi: &wifi,
            restart: restart.as_deref(),
            now: self.host.now(),
        });
        let mut state = self.state.lock();
        let view = state.views.entry(id).or_default();
        let mut changed = Vec::new();
        for (name, value) in [("meta", Value::Object(shown)), ("gadget", part)] {
            let text = js::stringify(&value);
            if view.get(name).map(|(held, _)| held) != Some(&text) {
                changed.push((name, text));
            }
        }
        for (name, text) in changed {
            view.insert(name.to_owned(), (text, self.host.next_version()));
        }
        GadgetView {
            names: vec!["meta".into(), "gadget".into()],
            parts: ["meta", "gadget"].iter().filter_map(|name| view.get(*name).map(|(text, version)| ((*name).to_owned(), text.clone(), *version))).collect(),
            texts: chat.iter().filter_map(|chat| chat.text("id").map(str::to_owned)).collect(),
        }
    }

    /// `link.gadget.hello`: what a gadget said of itself.
    pub fn hello(&self, device: &Value, input: &Value) -> Value {
        self.host.set_gadget(device.text("id").unwrap_or_default(), &clean_hello(input));
        // The app's own page shows what the gadget reports (its Wi-Fi).
        self.host.status();
        self.settings(device)
    }

    /// What a gadget is told when it says hello or sets something: its bot, its chat and its speaker rate.
    pub fn settings(&self, device: &Value) -> Value {
        let now = self.host.device(device.text("id").unwrap_or_default()).unwrap_or(Value::Null);
        let mut out = Map::new();
        for key in ["botId", "chatId", "rate"] {
            if bk_base::json::truthy(gadget_field(&now, key)) {
                out.insert(key.into(), gadget_field(&now, key).clone());
            }
        }
        Value::Object(out)
    }

    /// The bot's Botkin in one pose, as SVG text, for the gadget to draw: `{ look, pose, svg }`.
    pub fn face(&self, device: &Value, input: &Value) -> Result<Value> {
        let Some(pose) = input.at("pose").as_str().filter(|pose| POSES.contains(pose)) else { return Err(refuse("That isn't a pose a Botkin takes.")) };
        if !self.host.draws() {
            return Err(refuse("This computer can't draw Botkins."));
        }
        let look = self.bot_of(device).map_or(Value::Null, |bot| bot.at("look").clone());
        Ok(json!({ "look": self.host.look_id(&look), "pose": pose, "svg": self.host.svg(&look, pose) }))
    }

    /// Changes the settings of a gadget and tells it at its next look.
    fn save_settings(&self, device: &Value, patch: &Value) -> Result<()> {
        let clean = clean_settings(patch)?;
        if clean.is_empty() {
            return Ok(());
        }
        let id = device.text("id").unwrap_or_default();
        let mut settings = self.host.device(id).map(|now| gadget_field(&now, "settings").as_object().cloned().unwrap_or_default()).unwrap_or_default();
        settings.extend(clean);
        self.host.set_gadget(id, &json!({ "settings": settings }));
        Ok(())
    }

    /// Settings and the bot, from the owner: `{ volume?, mic?, mute?, brightness?, dimAfter?, offAfter?, botId? }`.
    pub fn configure(&self, id: &Value, patch: &Value) -> Result<()> {
        let device = self.gadget(id)?;
        let mut rest = patch.as_object().cloned().unwrap_or_default();
        let bot = rest.shift_remove("botId");
        if let Some(bot) = &bot
            && !bot.as_str().is_some_and(|bot| self.host.bot_exists(bot))
        {
            return Err(refuse("This bot no longer exists."));
        }
        // Checked whole before anything is kept, so a bad value changes nothing.
        let clean = clean_settings(&Value::Object(rest))?;
        if !clean.is_empty() {
            self.save_settings(&device, &Value::Object(clean))?;
        }
        let device_id = device.text("id").unwrap_or_default();
        if let Some(bot) = bot.filter(|bot| gadget_field(&device, "botId") != bot) {
            self.host.set_gadget(device_id, &json!({ "botId": bot, "chatId": null }));
        }
        self.host.changed();
        self.host.status();
        Ok(())
    }

    /// A Wi-Fi network to add (with its password) or forget, for the gadget to take at its next look.
    pub fn queue_wifi(&self, id: &Value, change: &Value) -> Result<Value> {
        let device = self.gadget(id)?;
        let device_id = device.text("id").unwrap_or_default().to_owned();
        let clean = clean_wifi_change(change)?;
        let name = |value: &Value| -> Value {
            let add = value.at("add").at("ssid");
            if add.is_null() { value.at("forget").clone() } else { add.clone() }
        };
        let wanted = name(&clean);
        let mut waiting: Vec<Value> = self.pending_wifi(&device_id).into_iter().filter(|item| name(item) != wanted).collect();
        if waiting.len() >= MAX_WIFI_CHANGES {
            return Err(refuse("The gadget hasn't taken the last changes yet. Check that it is on."));
        }
        let mut entry = Map::new();
        entry.insert("id".into(), short_id().into());
        entry.extend(clean.as_object().cloned().unwrap_or_default());
        entry.insert("at".into(), self.host.now().into());
        waiting.push(Value::Object(entry));
        self.state.lock().wifi.insert(device_id, waiting);
        self.host.changed();
        self.host.status();
        Ok(json!({ "queued": true }))
    }

    /// Asks the gadget to restart. It says it is restarting, and its sessions come back by themselves.
    pub fn restart(&self, id: &Value) -> Result<()> {
        let device = self.gadget(id)?;
        self.state.lock().restarts.insert(device.text("id").unwrap_or_default().to_owned(), short_id());
        self.host.changed();
        self.host.status();
        Ok(())
    }

    /// `link.gadget.set`: another bot, another chat, or a new chat with the next thing said; the settings the
    /// person changed on the gadget; the Wi-Fi changes and the restart it took.
    pub fn set(&self, device: &Value, input: &Value) -> Result<Value> {
        let id = device.text("id").unwrap_or_default().to_owned();
        let mut patch = Map::new();
        if let Some(bot) = input.at("botId").as_str() {
            if !self.host.bot_exists(bot) {
                return Err(refuse("This bot no longer exists."));
            }
            patch.insert("botId".into(), bot.into());
            // The chat was with the bot before.
            patch.insert("chatId".into(), Value::Null);
        }
        if let Some(chat_id) = input.at("chatId").as_str() {
            let Some(chat) = self.host.chat(chat_id).filter(|chat| !bk_base::json::truthy(chat.at("hostDispatch"))) else {
                return Err(refuse("This chat no longer exists."));
            };
            patch.insert("chatId".into(), chat.at("id").clone());
            patch.insert("botId".into(), chat.at("botId").clone());
        }
        if input.at("newChat") == &Value::Bool(true) {
            patch.insert("chatId".into(), Value::Null);
        }
        // Settings the person changed on the gadget itself.
        if input.as_object().is_some_and(|input| input.contains_key("settings")) {
            self.save_settings(device, input.at("settings"))?;
        }
        // Wi-Fi changes and a restart the gadget took.
        if let Some(done) = input.at("wifiDone").as_array() {
            let done: Vec<&str> = done.iter().filter_map(Value::as_str).collect();
            let left: Vec<Value> =
                self.pending_wifi(&id).into_iter().filter(|change| !change.at("id").as_str().is_some_and(|item| done.contains(&item))).collect();
            let mut state = self.state.lock();
            if left.is_empty() {
                state.wifi.remove(&id);
            } else {
                state.wifi.insert(id.clone(), left);
            }
        }
        if let Some(restarting) = input.at("restarting").as_str() {
            let mut state = self.state.lock();
            if state.restarts.get(&id).map(String::as_str) == Some(restarting) {
                state.restarts.remove(&id);
            }
        }
        self.host.set_gadget(&id, &Value::Object(patch));
        self.host.changed();
        // The app's own page shows settings changed on the gadget, and Wi-Fi changes and restarts it took.
        self.host.status();
        Ok(self.settings(device))
    }

    /// Sends words to the gadget's chat, starting the chat when there is none. Answers `{ chatId }`. One at a
    /// time for each gadget.
    pub async fn say(&self, device: &Value, text: &Value, person: &str) -> Result<Value> {
        let id = device.text("id").unwrap_or_default().to_owned();
        let turn = self.state.lock().saying.entry(id).or_default().clone();
        let _held = turn.lock().await;
        self.send(device, text, person).await
    }

    async fn send(&self, device: &Value, text: &Value, person: &str) -> Result<Value> {
        let words = text.as_str().map(js::trim).unwrap_or_default();
        if words.is_empty() {
            return Err(refuse("There was nothing to send."));
        }
        if js::len(words) > 8000 {
            return Err(refuse("That is too long to send from a gadget."));
        }
        let id = device.text("id").unwrap_or_default();
        let mut chat_id = self.chat_of(device).and_then(|chat| chat.text("id").map(str::to_owned));
        if chat_id.is_none() {
            let mine = self.host.device(id).unwrap_or(Value::Null);
            let bots = self.host.part("bots").and_then(|bots| bots.as_array().cloned()).unwrap_or_default();
            let bot = bots
                .iter()
                .find(|bot| bot.at("id") == gadget_field(&mine, "botId") && !gadget_field(&mine, "botId").is_null())
                .or_else(|| bots.iter().find(|bot| !bk_base::json::truthy(bot.at("hidden"))))
                .or(bots.first());
            let Some(bot) = bot else { return Err(refuse("Make a bot on your computer first.")) };
            let bot_id = bot.text("id").unwrap_or_default().to_owned();
            let made = self.host.create_chat(&bot_id, person).await?;
            let Some(made) = made.as_str().filter(|made| !made.is_empty()) else { return Err(refuse("That didn't work on your computer.")) };
            self.host.set_gadget(id, &json!({ "chatId": made, "botId": bot_id }));
            chat_id = Some(made.to_owned());
        }
        let chat_id = chat_id.unwrap_or_default();
        // A turn under way takes the words as a steer, as the apps' message boxes do.
        let busy = self.host.busy(&chat_id);
        self.host.send(&chat_id, words, busy, person).await?;
        self.host.changed();
        Ok(json!({ "chatId": chat_id }))
    }

    /// One piece of a recording: 16-bit mono samples. The last piece (`last`) turns the whole of it into words
    /// and sends them. Answers `{ got }` (bytes so far), then `{ text, chatId }`.
    pub async fn hear(&self, device: &Value, input: &Value, person: &str) -> Result<Value> {
        let Some(take) = input.at("take").as_str().filter(|take| TAKE.is_match(take)) else { return Err(refuse("That recording has no name.")) };
        let id = device.text("id").unwrap_or_default().to_owned();
        let now = self.host.now();
        let wav = {
            let mut state = self.state.lock();
            state.takes.retain(|_, old| now - old.at <= HEAR_IDLE_MS);
            if input.at("cancel") == &Value::Bool(true) {
                if state.takes.get(&id).is_some_and(|held| held.take == take) {
                    state.takes.remove(&id);
                }
                return Ok(json!({ "got": 0 }));
            }
            // A new name starts over: the recording before was given up.
            if state.takes.get(&id).map(|held| held.take.as_str()) != Some(take) {
                let rate = number_of(input.at("rate"));
                let Some(rate) = RATES.iter().copied().find(|known| f64::from(*known) == rate) else {
                    return Err(refuse("That recording's rate isn't one this computer takes."));
                };
                state.takes.insert(id.clone(), Take { take: take.to_owned(), rate, chunks: Vec::new(), size: 0, at: now });
            }
            let audio = crate::util::node_base64(input.at("audio").as_str().unwrap_or_default());
            if audio.len() % 2 == 1 {
                return Err(refuse("That recording is cut off."));
            }
            let size = state.takes.get(&id).map_or(0, |held| held.size);
            if size + audio.len() > MAX_HEAR {
                state.takes.remove(&id);
                return Err(refuse("That recording is too long. Say it in shorter parts."));
            }
            let Some(held) = state.takes.get_mut(&id) else { return Err(refuse("That recording has no name.")) };
            held.size += audio.len();
            if !audio.is_empty() {
                held.chunks.push(audio);
            }
            held.at = now;
            if input.at("last") != &Value::Bool(true) {
                return Ok(json!({ "got": held.size }));
            }
            let Some(held) = state.takes.remove(&id) else { return Err(refuse("That recording has no name.")) };
            // Under a quarter of a second is a slip of the button, not speech.
            if held.size < (held.rate / 2) as usize {
                return Err(refuse("That was too short to hear."));
            }
            wav_from_pcm(&held.chunks.concat(), held.rate)
        };
        let language = input.at("language").as_str().filter(|language| LANGUAGE.is_match(language)).map(str::to_owned);
        let text = self.host.transcribe(wav, language).await?;
        if text.is_empty() {
            return Err(refuse("I didn't catch that."));
        }
        let said = self.say(device, &Value::String(text.clone()), person).await?;
        Ok(json!({ "text": crate::gadget::clip(&text, 400), "chatId": said.at("chatId").clone() }))
    }

    /// `link.gadget.speak`: a piece of a reply read aloud, 16-bit mono samples at the gadget's rate, from byte
    /// `from`. A reply is read in parts (`parts` in the gadget's part); a part's samples are made once and kept
    /// a few minutes, so a gadget fetches them a second at a time and plays as it goes.
    pub async fn speak(self: &Arc<Self>, device: &Value, input: &Value) -> Result<Value> {
        let id = if input.at("reply").is_null() { String::new() } else { js::string(input.at("reply")) };
        let colon = id.rfind(':').filter(|at| *at > 0);
        let chat = colon.and_then(|at| self.host.chat(&id[..at]));
        let index = colon.map(|at| number_of(&Value::String(id[at + 1..].to_owned())));
        let message =
            colon.zip(index).filter(|(_, index)| index.fract() == 0.0 && *index >= 0.0).and_then(|(at, index)| self.host.message(&id[..at], index as usize));
        let Some(message) = message.filter(|message| chat.is_some() && message.text("role") == Some("assistant")) else {
            return Err(refuse("That reply is gone."));
        };
        let (_, parts) = self.words(message.text("text").unwrap_or_default());
        let part = if input.at("part").is_null() { 0.0 } else { number_of(input.at("part")) };
        if part.fract() != 0.0 || part < 0.0 || part >= parts.len() as f64 {
            return Err(refuse("That reply has no more to read."));
        }
        let part = part as usize;
        let asked = number_of(input.at("rate"));
        let own = self.host.device(device.text("id").unwrap_or_default()).map(|now| number_of(gadget_field(&now, "rate")));
        let rate = RATES
            .iter()
            .copied()
            .find(|known| f64::from(*known) == asked)
            .unwrap_or_else(|| own.filter(|rate| rate.is_finite() && *rate > 0.0).map_or(16_000, |rate| rate as u32));
        let bot =
            if message.at("botId").is_null() { chat.as_ref().map(|chat| chat.at("botId").clone()).unwrap_or(Value::Null) } else { message.at("botId").clone() };
        let pcm = self.samples(&id, part, &parts, rate, bot.as_str().map(str::to_owned)).await?;
        let whole = |value: &Value| value.as_f64().filter(|number| number.fract() == 0.0);
        let from = whole(input.at("from")).filter(|from| *from >= 0.0).map_or(0, |from| (from as usize) - (from as usize) % 2);
        let max = whole(input.at("max")).unwrap_or(SLICE_NORMAL as f64).min(SLICE_MAX as f64).max(SLICE_MIN as f64) as usize;
        let start = from.min(pcm.len());
        let end = (from + max - max % 2).min(pcm.len());
        Ok(json!({ "audio": STANDARD.encode(&pcm[start..end]), "from": from, "total": pcm.len(), "rate": rate, "part": part, "parts": parts.len() }))
    }

    /// The samples of one part, made once. The part after it is started too, so it is ready when this one has
    /// played.
    async fn samples(self: &Arc<Self>, id: &str, part: usize, parts: &[String], rate: u32, bot: Option<String>) -> Result<Arc<Vec<u8>>> {
        let now = self.host.now();
        self.state.lock().spoken.retain(|_, kept| now - kept.at <= SPOKEN_MS);
        let wanted = self.make(id, part, parts, rate, &bot, now);
        if part + 1 < parts.len() {
            let next = self.make(id, part + 1, parts, rate, &bot, now);
            tokio::spawn(async move {
                let _ = next.await;
            });
        }
        wanted.await
    }

    fn make(self: &Arc<Self>, id: &str, index: usize, parts: &[String], rate: u32, bot: &Option<String>, now: i64) -> Pcm {
        let digest = URL_SAFE_NO_PAD.encode(Sha256::digest(parts[index].as_bytes()));
        let key = format!("{id}|{index}|{rate}|{}", &digest[..12]);
        let mut state = self.state.lock();
        if let Some(kept) = state.spoken.get_mut(&key) {
            kept.at = now;
            return kept.pcm.clone();
        }
        state.token += 1;
        let token = state.token;
        let (host, owner, text, bot, kept_key) = (self.host.clone(), Arc::downgrade(self), parts[index].clone(), bot.clone(), key.clone());
        let work: BoxFuture<'static, std::result::Result<Arc<Vec<u8>>, Error>> = async move {
            let made = async {
                let spoken = host.speak(&text, bot.as_deref()).await?;
                let cannot = || refuse("Your speech provider sent audio a gadget can't play.");
                if spoken.format != "wav" {
                    return Err(cannot());
                }
                let (pcm, from) = pcm_from_wav(&spoken.audio).map_err(|_| cannot())?;
                Ok(Arc::new(resample(&pcm, from, rate)))
            }
            .await;
            if made.is_err() {
                // A part that failed is asked for again, not remembered as failed.
                if let Some(gadgets) = owner.upgrade() {
                    let mut state = gadgets.state.lock();
                    if state.spoken.get(&kept_key).is_some_and(|kept| kept.token == token) {
                        state.spoken.shift_remove(&kept_key);
                    }
                }
            }
            made
        }
        .boxed();
        let pcm = work.shared();
        state.spoken.insert(key, Kept { pcm: pcm.clone(), at: now, token });
        while state.spoken.len() > SPOKEN_KEPT {
            state.spoken.shift_remove_index(0);
        }
        pcm
    }
}
