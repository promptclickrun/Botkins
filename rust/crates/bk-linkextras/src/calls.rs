//! The calls these features answer, what they show, and how they are put in a host. It follows the
//! `link.*` handlers of `mobile/link-host/server.mjs`, the window's handlers of `desktop/desktop/runtime.mjs`
//! (`exportChatText`, `exportChatHere`) and `desktop/desktop/chat-sections-ipc.mjs`.
//!
//! What a phone or window may call, by name:
//!
//! - `link.chats.addSection`, `renameSection`, `deleteSection`, `orderSections`, `setSection`: the caller's
//!   own sections (`Sections`). A window calls them as the owner, a paired device as its person.
//! - `link.chats.setMessagePin`: the caller's pins (`Pins`).
//! - `link.chat.typing`: `(chatId, active)`, for the caller's device (`Typing`).
//! - `link.upload`: a file of a paired device, in parts (`Uploads`).
//! - `link.device.sources` `(sources, policy)`, `link.device.answer` `(askId, answer)`, `link.device.file`
//!   `(askId)`: a phone's switches, its answer to a tool a bot ran on it, and the picture that tool sends it
//!   (`DeviceTools`). Only a paired device may call them.
//! - `exportChatText` `(chatId, options)`: a transcript as `{ name, text }`, at most 4 MB; the person is the
//!   caller's, never an argument a device sent. `exportChatHere` is the same for the computer's own window,
//!   with no limit.
//!
//! What they show: `chatSections` (the owner's list, as the window reads it) and `typing`. Each chat of the
//! window's snapshot also carries its `sectionId` and `matchedSectionIds`: whoever makes the snapshot passes
//! it through [`Extras::sections`]`.with_owner_sections`.

use std::{collections::HashMap, sync::Arc};

use bk_base::{Error, Json, Result, Value, js, json};
use bk_core::{Call, OWNER, Registry, Workspace, people::person_name};
use bk_state::{Chat, Doc, State};
use bk_team::{authorize::member_in_chat, views::team_people};

use crate::{
    device::{DeviceHost, DeviceTools, NoDevices},
    export::{Alerts, ChatInput, Context, RunInfo, export_options, export_to},
    gadgets::{GadgetHost, Gadgets, NoGadgets},
    link::{Link, NoLink, Route},
    pins::Pins,
    sections::Sections,
    typing::{Typing, TypingOptions},
    uploads::{Uploads, UploadsOptions, WorkspaceReferences},
};

/// The most one file may weigh when it is answered to a device, in bytes. The link carries 6 MB in a call,
/// and base64 adds a third.
pub const MAX_FILE: usize = 4_000_000;
const NO_CHAT: &str = "This chat no longer exists.";

/// What `install` puts in a host, for whoever needs to reach it (the link, tests).
pub struct Extras {
    ws: Arc<Workspace>,
    link: Arc<dyn Link>,
    pub sections: Sections,
    pub pins: Pins,
    pub typing: Typing,
    pub uploads: Arc<Uploads>,
    pub device: Arc<DeviceTools>,
    pub gadgets: Arc<Gadgets>,
}

/// Puts these features in a host with no link behind them: a link's defaults only.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<Extras> {
    install_with(ws, registry, Arc::new(NoLink))
}

/// Puts these features in a host. Needs a Tokio runtime: uploads sweep on a timer.
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, link: Arc<dyn Link>) -> Arc<Extras> {
    install_full(ws, registry, Hosts { link, ..Hosts::default() })
}

/// What the link provides to these features. Each part defaults to one that does nothing.
#[derive(Clone)]
pub struct Hosts {
    /// The link itself.
    pub link: Arc<dyn Link>,
    /// The paired phones behind the phone tools.
    pub devices: Arc<dyn DeviceHost>,
    /// The paired gadgets.
    pub gadgets: Arc<dyn GadgetHost>,
}

impl Default for Hosts {
    fn default() -> Self {
        Self { link: Arc::new(NoLink), devices: Arc::new(NoDevices), gadgets: Arc::new(NoGadgets) }
    }
}

/// Puts these features in a host, with the link's phones and gadgets behind them.
pub fn install_full(ws: &Arc<Workspace>, registry: &mut Registry, hosts: Hosts) -> Arc<Extras> {
    let Hosts { link, devices, gadgets } = hosts;
    let typing_ws = Arc::downgrade(ws);
    let typing_link = link.clone();
    let typing = Typing::new(TypingOptions {
        changed: Arc::new(move || {
            if let Some(ws) = typing_ws.upgrade() {
                ws.mark("typing");
            }
            typing_link.typing_changed();
        }),
        ..TypingOptions::default()
    });
    let mut upload_options = UploadsOptions::new(ws.dir());
    upload_options.referenced = Some(Arc::new(WorkspaceReferences::new(ws)));
    upload_options.log = Arc::new(|line| tracing::info!("{line}"));
    let uploads = Uploads::open(upload_options);
    let device = DeviceTools::new(devices, Some(uploads.clone()));
    let extras = Arc::new(Extras {
        ws: ws.clone(),
        link: link.clone(),
        sections: Sections::new(ws, link.clone()),
        pins: Pins::new(ws, link),
        typing,
        uploads,
        device,
        gadgets: Gadgets::new(gadgets),
    });

    // The person is whoever called: a window is the owner, a device is the person it is paired for.
    let held = extras.clone();
    registry.answer("link.chats.addSection", move |call| held.sections.add(&call.caller.person, call.args.0.first(), call.args.0.get(1), call.args.0.get(2)));
    let held = extras.clone();
    registry
        .answer("link.chats.renameSection", move |call| held.sections.rename(&call.caller.person, call.args.0.first(), call.args.0.get(1), call.args.0.get(2)));
    let held = extras.clone();
    registry.answer("link.chats.deleteSection", move |call| held.sections.remove(&call.caller.person, call.args.0.first()));
    let held = extras.clone();
    registry.answer("link.chats.orderSections", move |call| held.sections.order(&call.caller.person, call.args.0.first()));
    let held = extras.clone();
    registry.answer("link.chats.setSection", move |call| held.sections.set(&call.caller.person, call.args.0.first(), call.args.0.get(1)));
    let held = extras.clone();
    registry.answer("link.chats.setMessagePin", move |call| {
        let a = &call.args.0;
        held.pins.set(&call.caller.person, a.first(), a.get(1), a.get(2), a.get(3), a.get(4))
    });
    let held = extras.clone();
    registry.answer("link.chat.typing", move |call| held.set_typing(call));
    let held = extras.clone();
    registry.call("link.upload", move |call| {
        let held = held.clone();
        async move { held.upload(&call).await }
    });
    let held = extras.clone();
    registry.answer("link.device.sources", move |call| {
        let device = paired(call)?;
        if call.args.at(0).has("desktopCalendar") {
            if call.args.0.len() != 1 {
                return Err(bk_methods::access::failure("Share only event creation from this Mac."));
            }
            return held.device.set_desktop(device, &call.caller.person, call.args.at(0));
        }
        held.device.set_sources(device, call.args.at(0), call.args.at(1)).map(|()| Value::Null)
    });
    let held = extras.clone();
    registry.answer("link.device.answer", move |call| {
        let device = paired(call)?;
        let answer = call.args.at(1);
        if answer.has("review") || answer.has("desktopGrant") {
            return held.device.desktop_answer(device, &call.caller.person, call.args.at(0), answer);
        }
        held.device.answer(device, call.args.at(0), answer).map(|()| Value::Null)
    });
    let held = extras.clone();
    registry.answer("link.device.file", move |call| {
        let device = paired(call)?;
        held.device.file(device, call.args.at(0))
    });
    // A gadget's own calls need a paired gadget; the owner's calls name one.
    let held = extras.clone();
    registry.answer("link.gadgets.add", move |call| held.gadgets.add(call.args.at(0)));
    let held = extras.clone();
    registry.answer("link.gadget.hello", move |call| {
        Ok(held.gadgets.hello(&held.gadgets.of(call.caller.device.as_ref().map(|device| device.id.as_str()))?, call.args.at(0)))
    });
    let held = extras.clone();
    registry.answer("link.gadget.set", move |call| {
        held.gadgets.set(&held.gadgets.of(call.caller.device.as_ref().map(|device| device.id.as_str()))?, call.args.at(0))
    });
    let held = extras.clone();
    registry.answer("link.gadget.face", move |call| {
        held.gadgets.face(&held.gadgets.of(call.caller.device.as_ref().map(|device| device.id.as_str()))?, call.args.at(0))
    });
    let held = extras.clone();
    registry.call("link.gadget.say", move |call| {
        let held = held.clone();
        async move {
            let device = held.gadgets.of(call.caller.device.as_ref().map(|device| device.id.as_str()))?;
            held.gadgets.say(&device, call.args.at(0).at("text"), &call.caller.person).await
        }
    });
    let held = extras.clone();
    registry.call("link.gadget.hear", move |call| {
        let held = held.clone();
        async move {
            let device = held.gadgets.of(call.caller.device.as_ref().map(|device| device.id.as_str()))?;
            held.gadgets.hear(&device, call.args.at(0), &call.caller.person).await
        }
    });
    let held = extras.clone();
    registry.call("link.gadget.speak", move |call| {
        let held = held.clone();
        async move {
            let device = held.gadgets.of(call.caller.device.as_ref().map(|device| device.id.as_str()))?;
            held.gadgets.speak(&device, call.args.at(0)).await
        }
    });
    let held = extras.clone();
    registry.answer("link.gadgets.configure", move |call| {
        held.gadgets.configure(call.args.at(0), call.args.at(1))?;
        Ok(held.gadgets.devices_view(call.caller.device.as_ref().map_or("", |device| device.id.as_str())))
    });
    let held = extras.clone();
    registry.answer("link.gadgets.wifi", move |call| held.gadgets.queue_wifi(call.args.at(0), call.args.at(1)));
    let held = extras.clone();
    registry.answer("link.gadgets.restart", move |call| held.gadgets.restart(call.args.at(0)).map(|()| Value::Null));
    registry.work("exportChatText", export_chat_text);
    registry.work("exportChatHere", export_chat_here);

    let held = extras.clone();
    registry.show("chatSections", &["team", "chats"], move |_, _| held.sections.owner_list());
    let held = extras.clone();
    registry.show("typing", &["typing", "team"], move |ws, _| held.typing_snapshot(ws));
    extras
}

/// The device that made a call, or a refusal: these calls are a phone's own.
fn paired(call: &Call) -> Result<&str> {
    call.caller.device.as_ref().map(|device| device.id.as_str()).ok_or_else(|| bk_methods::access::failure("That question is no longer open."))
}

impl Extras {
    /// The link these features were put in with.
    pub fn link(&self) -> &Arc<dyn Link> {
        &self.link
    }

    /// Chat id → the people typing now, each `{ id, name }` (the "typing" part of the snapshot).
    pub fn typing_snapshot(&self, ws: &Workspace) -> Value {
        let team = ws.team();
        let owner = person_name(&team, OWNER);
        let owner = (!owner.is_empty()).then(|| json!(owner));
        let names: HashMap<String, String> = team_people(&team, owner.as_ref())
            .iter()
            .filter_map(|person| Some((person.text("id")?.to_owned(), person.text("name").unwrap_or_default().to_owned())))
            .collect();
        self.typing.snapshot(&names)
    }

    /// `link.chat.typing(chatId, active)`: who is typing in a shared chat, kept in memory. Someone who is
    /// not in the chat is not shown as typing in it.
    fn set_typing(&self, call: &Call) -> Result<Value> {
        let Some(chat_id) = call.args.text(0).filter(|id| !id.is_empty()) else { return Ok(Value::Null) };
        let active = call.args.at(1) == &Value::Bool(true);
        let person = &call.caller.person;
        if active {
            let chat = self.ws.read().chat(chat_id).map(|chat| Value::Object(chat.to_map()));
            let Some(chat) = chat else { return Ok(Value::Null) };
            if !member_in_chat(&self.ws.team(), &chat, person) {
                return Ok(Value::Null);
            }
        }
        // A device is the source; the computer's own window is "host", and the person when that is empty.
        let source = call.caller.device.as_ref().map(|device| device.id.as_str()).unwrap_or("host");
        self.typing.set(chat_id, person, if source.is_empty() { person } else { source }, active);
        Ok(Value::Null)
    }

    /// `link.upload(part)`: a file of the calling device, one part of it at a time.
    async fn upload(&self, call: &Call) -> Result<Value> {
        let Some(device) = call.caller.device.as_ref() else { return Err(bk_methods::access::failure("That file can't be sent.")) };
        let route: Route = self.link.route(call);
        self.uploads.put(&device.id, call.args.at(0), route).await
    }

    /// A person's typing in a chat ends (right after they send a message).
    pub fn clear_typing(&self, chat_id: &str, person: &str) {
        self.typing.clear_person(chat_id, person);
    }

    /// A chat is gone: nobody types in it, and nothing of it stays in anyone's sections or pins.
    pub fn forget_chat(&self, chat_id: &str) {
        self.typing.clear_chat(chat_id);
    }

    /// A member was removed.
    pub fn forget_person(&self, person: &str) {
        self.typing.forget_person(person);
    }

    /// A device was unpaired: its typing and its files go.
    pub fn forget_device(&self, device: &str) {
        self.device.forget(device);
        self.gadgets.forget(device);
        self.typing.forget_source(device);
        self.uploads.forget(device);
    }
}

/// What a chat export is made from, copied out of the state so nothing is held while it is written.
struct Prepared {
    input: ChatInput,
    format: String,
    fork: Option<String>,
    include_tools: bool,
    time_zone: Option<String>,
    bots: HashMap<String, String>,
    team: Arc<Value>,
    runs: Vec<RunInfo>,
    hide: Option<Alerts>,
}

fn chat_in(state: &State, id: &str) -> Option<Chat> {
    state.chat(id).cloned()
}

fn run_info(run: &bk_state::Run) -> Option<RunInfo> {
    let mut info = RunInfo::from_value(&Value::Object(run.to_map()))?;
    info.steps = run.steps.iter().map(|step| Value::Object(step.to_map())).collect();
    Some(info)
}

/// `exportChatFor`: the chat as `person` may read it, or a sentence.
fn prepare(ws: &Arc<Workspace>, chat_id: &Value, options: &Value, person: &str) -> Result<Prepared> {
    let team = ws.team();
    let (chat, bots, runs) = {
        let state = ws.read();
        let chat = chat_id.as_str().and_then(|id| chat_in(&state, id));
        let bots: HashMap<String, String> = state.bots().iter().map(|bot| (bot.id.clone(), bot.name.clone())).collect();
        let runs: Vec<RunInfo> = match &chat {
            Some(chat) => state.runs().iter().filter(|run| run.chat_id == chat.id).filter_map(run_info).collect(),
            None => Vec::new(),
        };
        (chat, bots, runs)
    };
    let Some(chat) = chat else { return Err(Error::new(NO_CHAT)) };
    let fields = Value::Object(chat.to_map());
    if fields.truthy("temporary") || fields.truthy("helper") {
        return Err(Error::new(NO_CHAT));
    }
    if person != OWNER && !member_in_chat(&team, &fields, person) {
        return Err(Error::new("That chat belongs to the owner or another member."));
    }
    let checked = export_options(options)?;
    // The owner looking at a member's chat sees it as the chat list does: no one else's alerts.
    let mine = member_in_chat(&team, &fields, person);
    let routine = fields.list("schedules").iter().any(|entry| entry.truthy("proactive"));
    Ok(Prepared {
        input: ChatInput::of(&chat),
        format: checked.format,
        fork: checked.fork,
        include_tools: checked.include_tools,
        time_zone: checked.time_zone,
        bots,
        team,
        runs,
        hide: (!mine).then_some(Alerts { routine }),
    })
}

impl Prepared {
    fn write(&self, out: &mut dyn FnMut(&str) -> Result<()>) -> Result<crate::export::Head> {
        let bot_name = |id: &str| self.bots.get(id).cloned().unwrap_or_default();
        let person_name = |id: &str| person_name(&self.team, id);
        let cx = Context {
            bot_name: &bot_name,
            person_name: &person_name,
            runs: self.runs.clone(),
            time_zone: self.time_zone.as_deref(),
            include_tools: self.include_tools,
            fork: self.fork.as_deref(),
            now: bk_base::now_ms() as f64,
            hide_alerts: self.hide,
        };
        export_to(&self.input, &cx, &self.format, out)
    }
}

/// The person an export is made for: the one the link says made the call. Only the computer's own window may
/// name another (the owner looking at a member's chat).
fn person_of(call: &Call) -> String {
    if call.caller.is_local() {
        match call.args.at(2) {
            Value::String(person) if !person.is_empty() => person.clone(),
            _ => OWNER.to_owned(),
        }
    } else {
        call.caller.person.clone()
    }
}

fn megabytes(bytes: usize) -> String {
    let text = js::fixed(bytes as f64 / 1_000_000.0, 1);
    text.strip_suffix(".0").map(str::to_owned).unwrap_or(text)
}

/// `exportChatText`: `{ name, text }`, refused in words when it is too large to send in one piece.
fn export_chat_text(call: &Call) -> Result<Value> {
    let prepared = prepare(&call.ws, call.args.at(0), call.args.at(1), &person_of(call))?;
    // The size first, piece by piece, so a chat of 100,000 messages is never one string just to be refused.
    let mut bytes = 0usize;
    let head = prepared.write(&mut |piece| {
        bytes += piece.len();
        Ok(())
    })?;
    if bytes > MAX_FILE {
        return Err(Error::new(format!(
            "That file is {} MB, and at most {} MB can be sent in one piece. Export less at once, or export it on the computer itself.",
            megabytes(bytes),
            megabytes(MAX_FILE)
        )));
    }
    let mut text = String::with_capacity(bytes);
    prepared.write(&mut |piece| {
        text.push_str(piece);
        Ok(())
    })?;
    Ok(json!({ "name": head.name, "text": text }))
}

/// `exportChatHere`: the window on this computer, for its own chat: the same file with no link between, so no
/// 4 MB limit. Streamed by [`export_to`] for whoever writes it to a file instead.
fn export_chat_here(call: &Call) -> Result<Value> {
    let prepared = prepare(&call.ws, call.args.at(0), call.args.at(1), OWNER)?;
    let mut text = String::new();
    let head = prepared.write(&mut |piece| {
        text.push_str(piece);
        Ok(())
    })?;
    Ok(json!({ "name": head.name, "text": text }))
}

/// A chat of a workspace as the export reads it, for a test or a caller that writes the file itself.
pub fn export_input(ws: &Arc<Workspace>, chat_id: &str, options: &Value, person: &str) -> Result<(crate::export::Head, String)> {
    let prepared = prepare(ws, &Value::String(chat_id.to_owned()), options, person)?;
    let mut text = String::new();
    let head = prepared.write(&mut |piece| {
        text.push_str(piece);
        Ok(())
    })?;
    Ok((head, text))
}
