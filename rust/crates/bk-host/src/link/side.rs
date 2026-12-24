//! What the devices are sent of the Link itself, and what the dispatch of their calls asks of it.
//!
//! Follows `rebuild` and `dispatch` in desktop/desktop/link/server.mjs.

use std::{
    collections::BTreeSet,
    path::PathBuf,
    sync::{Arc, OnceLock},
};

use bk_base::{Error, Json, Map, Result, Value, json};
use bk_cards::frames::Frames;
use bk_core::BoxFuture;
use bk_credentials::credentials::Credentials;
use bk_linkextras::{Candidate, Sections};
use bk_linkhost::LinkHost;
use bk_linksync::{
    dispatch::{Desk, Filled, Folders},
    side::{Principal, Side, Small, SmallPart},
};
use bk_methods::folders::AllowedFolder;
use bk_projects::browse;
use bk_team::filter::Extra;
use parking_lot::Mutex;
use tokio::sync::watch;

use super::{Around, devices::kept, meta};

/// Which chats each person's sections take by their rules, kept until a chat or a rule changes.
#[derive(Default)]
struct Matched {
    team: Option<Arc<Value>>,
    matches: Arc<Value>,
}

pub struct Shown {
    around: Arc<Around>,
    link: Arc<LinkHost>,
    revision: watch::Sender<u64>,
    matched: Mutex<Matched>,
    credentials: Arc<Credentials>,
    frames: Arc<Frames>,
    folders: Arc<Folders>,
    uploads: OnceLock<Arc<OwnUploads>>,
}

/// Which files a device sent itself.
struct OwnUploads(Arc<bk_linkextras::Uploads>);

impl bk_methods::context::Uploads for OwnUploads {
    fn own_file(&self, device: Option<&str>, path: bk_methods::access::A) -> Option<String> {
        self.0.own_file(device?, path?.as_str()?)
    }
}

impl Shown {
    pub fn new(around: &Arc<Around>, link: &Arc<LinkHost>, credentials: Arc<Credentials>, frames: Arc<Frames>, browse: browse::Folders) -> Arc<Self> {
        let home = browse.home.clone();
        let browse = Arc::new(browse);
        let allowed = move |path: Value| -> BoxFuture<Result<AllowedFolder>> {
            let browse = browse.clone();
            Box::pin(async move {
                let (path, root) = browse.allowed(&path).await?;
                let text = |path: PathBuf| path.to_string_lossy().into_owned();
                Ok(AllowedFolder { path: text(path), root_name: root.name, root_path: text(root.path) })
            })
        };
        let me = Arc::new(Self {
            around: around.clone(),
            link: link.clone(),
            revision: watch::Sender::new(1),
            matched: Mutex::default(),
            credentials,
            frames,
            folders: Arc::new(Folders { home: home.to_string_lossy().into_owned(), allowed: Box::new(allowed) }),
            uploads: OnceLock::new(),
        });
        let weak = Arc::downgrade(&me);
        link.on_change(Arc::new(move || {
            if let Some(me) = weak.upgrade() {
                me.revision.send_modify(|revision| *revision += 1);
            }
        }));
        me
    }
}

fn principal(link: &LinkHost, device: &str) -> Option<Principal> {
    link.principal(device).map(|principal| Principal { value: principal.value })
}

impl Side for Shown {
    // A space shared by link changed: its copy on the relay follows.
    fn spaces_seen(&self, records: &[Value]) {
        self.link.spaces_seen(records);
    }

    fn principal(&self, device: &str) -> Option<Principal> {
        principal(&self.link, device)
    }

    fn device_kind(&self, device: &str) -> Option<String> {
        self.link.device_kind(device)
    }

    fn team(&self) -> Arc<Value> {
        self.link.store.team()
    }

    fn revision(&self) -> u64 {
        *self.revision.borrow()
    }

    fn changes(&self) -> watch::Receiver<u64> {
        self.revision.subscribe()
    }

    fn heard(&self, device: &str) {
        if let Some(push) = self.around.push() {
            push.with(|push| push.heard(device));
        }
    }

    fn part(&self, name: &str) -> Value {
        match name {
            "meta" => meta::of(&self.around, &self.link),
            "team" => self.link.team(),
            "phones" => self.link.phones_part(),
            "host" => self.link.host_part(),
            "asks" => self.around.extras().map_or_else(|| json!([]), |extras| extras.device.asks().into()),
            "voice" => self.around.voice_settings(),
            "credentials" => self.credentials.list().into(),
            "typing" => match (self.around.extras(), self.around.ws()) {
                (Some(extras), Some(ws)) => extras.typing_snapshot(&ws),
                _ => json!({}),
            },
            _ => Value::Null,
        }
    }

    fn member_devices(&self, member: &str) -> Value {
        self.link.member_devices(member).into()
    }

    /// Reading what people wrote for a keyword costs, so only the chats that changed are read again.
    fn section_matches(&self, touched: Option<&BTreeSet<String>>) -> Arc<Value> {
        let (Some(ws), Some(extras)) = (self.around.ws(), self.around.extras()) else { return Arc::new(json!({})) };
        let team = self.link.store.team();
        let mut held = self.matched.lock();
        if !Sections::take_chats_in(&team) {
            *held = Matched { team: Some(team), matches: Arc::new(json!({})) };
            return held.matches.clone();
        }
        let same_rules = held.team.as_ref().is_some_and(|before| Arc::ptr_eq(before, &team));
        held.team = Some(team);
        let Some(touched) = touched.filter(|_| same_rules) else {
            held.matches = Arc::new(Value::Object(extras.sections.matches(&extras.sections.candidates())));
            return held.matches.clone();
        };
        if touched.is_empty() {
            return held.matches.clone();
        }
        let candidates: Vec<Candidate> = {
            let state = ws.read();
            touched.iter().filter_map(|id| state.chat(id)).map(Candidate::of).collect()
        };
        let found = extras.sections.matches(&candidates);
        let mut people = held.matches.as_object().cloned().unwrap_or_default();
        for chats in people.values_mut().filter_map(Value::as_object_mut) {
            chats.retain(|id, _| !touched.contains(id));
        }
        for (person, chats) in found {
            let Value::Object(chats) = chats else { continue };
            match people.get_mut(&person).and_then(Value::as_object_mut) {
                Some(held) => held.extend(chats),
                None => drop(people.insert(person, Value::Object(chats))),
            }
        }
        held.matches = Arc::new(Value::Object(people));
        held.matches.clone()
    }

    fn spaces_of(&self, _records: &[Value], person: &str) -> Vec<Value> {
        self.link.spaces_for(person, true)
    }

    fn with_extra(&self, records: Option<&[Value]>, person: &str, cut: &mut dyn FnMut(&Extra<'_>)) {
        self.link.with_space_context(person, false, |context| {
            cut(&Extra { spaces: records, names: context.names, here: context.here, link_of: context.link_of, leaving: context.leaving, ..Extra::default() });
        });
    }

    fn small_view(&self, device: &str, part: &dyn Fn(&str) -> Value) -> Option<Small> {
        let record = Value::Object(self.link.store.device(device)?);
        if record.filled("memberId").is_some() {
            return None;
        }
        match record.text("kind") {
            Some("gadget") => {
                let view = self.around.extras()?.gadgets.view_of(&record, &|name| Some(part(name)).filter(|value| !value.is_null()));
                let named = |name: &str| if name == "meta" { "meta" } else { "gadget" };
                let parts = view.parts.into_iter().map(|(name, text, _)| SmallPart {
                    name: named(&name),
                    value: serde_json::from_str(&text).unwrap_or_default(),
                    secret: None,
                });
                Some(Small { parts: parts.collect(), texts: view.texts })
            }
            Some("browser") => Some(self.around.browser_view(device, &part("meta"))),
            _ => None,
        }
    }

    fn ready_spaces(&self, person: &str) -> BoxFuture<()> {
        let (link, person) = (self.link.clone(), person.to_owned());
        Box::pin(async move {
            if let Err(error) = link.move_spaces_once() {
                tracing::warn!("the spaces could not be shared with the team: {error}");
            }
            link.ensure_spaces(&person);
        })
    }
}

impl Desk for Shown {
    fn audit(&self, person: &str, what: &str, about: Option<&str>) {
        self.link.audit(person, what, about.map(Value::from));
    }

    fn keep_view(&self, member: &str, view: Value) -> Result<()> {
        let view: Map = view.as_object().cloned().unwrap_or_default();
        self.link.change_view(member, |held| held.clone_from(&view))
    }

    fn reactions_chosen(&self, member: &str) {
        if let (Some(ws), Some(engine)) = (self.around.ws(), self.around.engine()) {
            engine.reactions_chosen(&ws, &format!("member:{member}"));
        }
    }

    fn fill_in(&self, method: &str, args: Vec<Value>) -> BoxFuture<Result<Filled>> {
        let (credentials, method) = (self.credentials.clone(), method.to_owned());
        Box::pin(async move {
            let filled = credentials.resolve(&method, &Value::Array(args)).await.map_err(Error::from)?;
            let Value::Array(args) = filled.args else { return Err(Error::system("the arguments are not a list")) };
            Ok(Filled { args, secrets: filled.secrets.iter().map(|secret| secret.expose().to_owned()).collect() })
        })
    }

    fn uploads(&self) -> Option<Arc<dyn bk_methods::context::Uploads>> {
        if self.uploads.get().is_none() {
            let extras = self.around.extras()?;
            let _ = self.uploads.set(Arc::new(OwnUploads(extras.uploads.clone())));
        }
        self.uploads.get().cloned().map(|uploads| uploads as Arc<dyn bk_methods::context::Uploads>)
    }

    fn owns_voice_line(&self, device: &str, member: Option<&str>, args: &[Value]) -> bool {
        self.around.owns_voice_line(device, member, args)
    }

    fn frame(&self, id: &str) -> Option<(String, Value)> {
        let ws = self.around.ws()?;
        let state = ws.read();
        Some((self.frames.html(&state, id).ok()?, self.frames.data(&state, id).ok()?))
    }

    fn frame_chat(&self, id: &str) -> Option<String> {
        Frames::chat_for(&self.around.ws()?.read(), id).ok().flatten()
    }

    fn space_called(&self, person: &str, method: &str, args: &[Value], answer: &Value) -> Result<()> {
        self.link.space_call_done(person, method, args, answer)
    }

    fn space_content(&self, principal: &Principal, answer: Value) -> Value {
        let Some(ws) = self.around.ws() else { return answer };
        let principal = bk_linkhost::Principal { value: principal.value.clone() };
        self.link.space_content(&principal, &answer, &ws.read())
    }

    fn chat_deleted(&self, chat: &str) {
        kept("who was in a deleted chat", self.link.remove_chat_people(chat).map(|()| true));
        if let Some(extras) = self.around.extras() {
            extras.forget_chat(chat);
        }
    }

    fn stops_typing(&self, chat: &str, person: &str) {
        if let Some(extras) = self.around.extras() {
            extras.clear_typing(chat, person);
        }
    }

    fn unpair(&self, device: &str) {
        self.link.unpair(device);
    }

    fn folders(&self) -> Arc<Folders> {
        self.folders.clone()
    }
}
