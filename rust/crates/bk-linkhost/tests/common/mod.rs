//! What the tests of this crate share: a workspace with a Link in it, the fakes the Link is given instead of the network, and the
//! way a call reaches it (the rules first, as the dispatch of a device does, then the handler).

#![allow(dead_code)]

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Result, Value, json};
use bk_core::{Args, Call, Caller, Device, Headless, OWNER, Opening, Registry, Workspace};
use bk_credentials::{keystore::KeyStore, saved::SavedCredentials, secret::Secret};
use bk_linkhost::{
    Edge, LinkHost, LinkStore, People, install_people,
    neighbors::{Alone, Neighbors},
    secrets::Secrets,
    store::{NewDevice, Steps},
};
use bk_relay::net::{Answer, Call as Request, Net, Reply, Unreached};
use bk_team::{JsonLookups, authorize::authorize};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// The keychain of the tests: wraps a text in a way only this can open. The JavaScript generator makes the same (tests/generate.mjs).
pub struct FakeKeys;

impl KeyStore for FakeKeys {
    fn wrap(&self, text: &str) -> Result<String> {
        use base64::Engine;
        Ok(format!("fake-keychain:{}", base64::engine::general_purpose::STANDARD.encode(text)))
    }

    fn unwrap(&self, wrapped: &str) -> Option<Secret> {
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD.decode(wrapped.strip_prefix("fake-keychain:")?).ok()?;
        Some(Secret::new(String::from_utf8(bytes).ok()?))
    }
}

/// A network that answers from a list, and keeps what it was asked.
#[derive(Default)]
pub struct FakeNet {
    pub asked: Mutex<Vec<Request>>,
    pub answers: Mutex<Vec<(String, u16, Vec<u8>)>>,
}

impl FakeNet {
    /// Answers every address that contains `part` with this status and body.
    pub fn answer(&self, part: &str, status: u16, body: &str) {
        self.answers.lock().push((part.to_owned(), status, body.as_bytes().to_vec()));
    }
}

impl Net for FakeNet {
    fn send(&self, call: Request) -> Reply<'_> {
        let found =
            self.answers.lock().iter().find(|(part, ..)| call.url.contains(part)).map(|(_, status, body)| Answer { status: *status, body: body.clone() });
        self.asked.lock().push(call);
        Box::pin(async move { found.ok_or(Unreached) })
    }
}

/// The rest of the host, as far as a test needs it.
#[derive(Default)]
pub struct Rest {
    pub ended: Mutex<Vec<String>>,
    pub forgotten: Mutex<Vec<String>>,
    /// Whether every device has notifications on, and what was sent to them.
    pub pushes: std::sync::atomic::AtomicBool,
    pub pushed: Mutex<Vec<(String, Value)>>,
    pub typing_cleared: Mutex<Vec<(String, Option<String>)>>,
}

impl Neighbors for Rest {
    fn push_wants(&self, _: &Value, _: &str, _: Option<&str>) -> bool {
        self.pushes.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn push_notify(&self, device: &str, content: Value) -> bool {
        self.pushed.lock().push((device.to_owned(), content));
        true
    }

    fn end_activity(&self, device: &str, chat_id: &str) {
        self.ended.lock().push(format!("{device}:{chat_id}"));
    }

    fn forget_device(&self, device: &str) {
        self.forgotten.lock().push(device.to_owned());
    }

    fn clear_typing(&self, chat_id: &str, person: Option<&str>) {
        self.typing_cleared.lock().push((chat_id.to_owned(), person.map(str::to_owned)));
    }
}

/// The edge, as far as a test needs it: what it was told.
#[derive(Default)]
pub struct Told {
    pub ended: Mutex<Vec<String>>,
    pub configured: std::sync::atomic::AtomicUsize,
    /// When each device last called, and how often everything about the edge was asked for.
    pub live: Mutex<bk_base::Map>,
    pub asked: std::sync::atomic::AtomicUsize,
}

impl Edge for Told {
    fn configure(&self) {
        self.configured.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }

    fn end_sessions(&self, device: &str) {
        self.ended.lock().push(device.to_owned());
    }

    fn status(&self) -> bk_linkhost::EdgeStatus {
        self.asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        bk_linkhost::EdgeStatus { live: self.live(), ..Default::default() }
    }

    fn live(&self) -> bk_base::Map {
        self.live.lock().clone()
    }
}

impl Told {
    pub fn configured(&self) -> usize {
        self.configured.load(std::sync::atomic::Ordering::SeqCst)
    }
}

/// A write that fails at one step once it is armed.
#[derive(Default)]
pub struct Failing {
    pub step: Mutex<Option<&'static str>>,
}

impl Steps for Failing {
    fn before(&self, step: &'static str) -> std::io::Result<()> {
        if *self.step.lock() == Some(step) { Err(std::io::Error::other(format!("{step} failed"))) } else { Ok(()) }
    }
}

/// A workspace in a folder of its own, with a Link in it.
pub struct World {
    pub ws: Arc<Workspace>,
    pub link: Arc<LinkHost>,
    pub net: Arc<FakeNet>,
    pub rest: Arc<Rest>,
    pub edge: Arc<Told>,
    pub dir: tempfile::TempDir,
}

impl World {
    /// A Link whose keys are wrapped (`wrapped`) or kept as they are.
    pub fn new(wrapped: bool) -> Self {
        let dir = tempfile::tempdir().expect("a folder");
        Self::open(dir, wrapped)
    }

    /// Opens a Link on a folder that may hold a `link.json` already.
    pub fn open(dir: tempfile::TempDir, wrapped: bool) -> Self {
        Self::open_with(dir, wrapped, Arc::new(bk_linkhost::store::Whole))
    }

    /// [`open`](Self::open) where the writes of the Link's file go through `steps`.
    pub fn open_with(dir: tempfile::TempDir, wrapped: bool, steps: Arc<dyn Steps>) -> Self {
        std::fs::create_dir_all(dir.path().join("app")).expect("a folder");
        std::fs::create_dir_all(dir.path().join("link")).expect("a folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("app"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        let keys: Option<Arc<dyn KeyStore>> = wrapped.then(|| Arc::new(FakeKeys) as Arc<dyn KeyStore>);
        let link = LinkHost::new(&ws, LinkStore::open_with(&dir.path().join("link"), keys, steps));
        let edge = Arc::new(Told::default());
        link.set_edge(edge.clone());
        let (net, rest) = (Arc::new(FakeNet::default()), Arc::new(Rest::default()));
        let mut registry = Registry::default();
        bk_spaces::install(&ws, &mut registry);
        let saved = Arc::new(SavedCredentials::new(Box::new(|| None), None));
        install_people(
            &link,
            &mut registry,
            People { managed: false, neighbors: rest.clone(), net: net.clone(), secrets: Secrets { saved, recipients: None, inputs: None, proton: false } },
        );
        ws.set_registry(registry);
        Self { ws, link, net, rest, edge, dir }
    }

    pub fn link_dir(&self) -> std::path::PathBuf {
        self.dir.path().join("link")
    }

    /// Pairs a device (a member's when `member` is given) and answers its id.
    pub fn add_device(&self, name: &str, key: u8, member: Option<&str>, person: &str) -> String {
        self.add_device_on(name, "ios", key, member, person)
    }

    /// [`add_device`](Self::add_device) on a platform.
    pub fn add_device_on(&self, name: &str, platform: &str, key: u8, member: Option<&str>, person: &str) -> String {
        self.link
            .store
            .add_device(NewDevice {
                name: name.into(),
                platform: platform.into(),
                kind: None,
                public_key: bk_link::crypto::b64u(&[key; 32]),
                presence_key: None,
                member_id: member.map(str::to_owned),
                person: if person.is_empty() { Value::Null } else { Value::from(person) },
                profile: Value::Null,
            })
            .expect("a device")
            .text("id")
            .expect("an id")
            .to_owned()
    }

    /// Puts a member in the team.
    pub fn add_member(&self, id: &str, name: &str, group: &str) {
        let mut team = self.link.team_value();
        team.list_mut("members").push(json!({"id": id, "name": name, "groupId": group, "createdAt": bk_base::now_ms()}));
        self.link.set_team(team).expect("a team");
    }

    /// One call as the owner's own window makes it.
    pub async fn local(&self, method: &str, args: Vec<Value>) -> Result<Value> {
        self.run(Caller::local(), method, args).await
    }

    /// One call as a paired device makes it: the rules first, then the handler. A device that is gone gets nothing.
    pub async fn from(&self, device: &str, method: &str, args: Vec<Value>) -> Result<Value> {
        let Some(principal) = self.link.principal(device) else { return Err(Error::new("This device is no longer on the team.")) };
        let team = self.link.team_value();
        let lookups = {
            let state = self.ws.read();
            let spaces = self.ws.services.get::<bk_spaces::Spaces>().map(|app| app.part(&state));
            let chats: Vec<Value> = state.chats().iter().filter_map(|chat| serde_json::to_value(chat).ok()).collect();
            let bots: Vec<Value> = state.bots().iter().filter_map(|bot| serde_json::to_value(bot).ok()).collect();
            let mut found = json!({"chat": chats, "bot": bots});
            if let Some(spaces) = spaces {
                found.put("space", spaces);
            }
            JsonLookups::new(found)
        };
        let refusal = authorize(&principal.value, &team, method, &args, &lookups);
        if !refusal.is_empty() {
            // The dispatch writes down what a member was refused (it is the wirer's: `dispatchChecked` of the JavaScript host).
            if principal.member().is_some() && bk_team::team_events::operation(method, &args, None).is_some() {
                self.link.audit(&principal.person(), &format!("Denied · {method}"), None);
            }
            return Err(Error::new(refusal));
        }
        let caller = Caller { person: principal.person(), device: self.link.device(device) };
        self.run(caller, method, args).await
    }

    async fn run(&self, caller: Caller, method: &str, args: Vec<Value>) -> Result<Value> {
        let call = Call { ws: self.ws.clone(), method: method.into(), args: Args(args), caller, cancel: CancellationToken::new() };
        let person = call.caller.person.clone();
        let args = call.args.0.clone();
        let answer = match self.ws.registry().dispatch(call) {
            Some(answer) => answer.await?,
            None => return Err(Error::new("This computer's app doesn't support that yet.")),
        };
        // What the dispatch of the Link does once the app has answered one of a person's spaces calls.
        self.link.space_call_done(&person, method, &args, &answer)?;
        Ok(answer)
    }
}

pub fn device_of(id: &str) -> Device {
    Device { id: id.into(), kind: "phone".into() }
}

pub const OWNER_ID: &str = OWNER;

pub fn alone() -> Arc<dyn Neighbors> {
    Arc::new(Alone)
}

/// What a phone sends to join: its key, and a box that opens only under the code it was given.
pub struct Sealed {
    pub key: String,
    pub code: String,
    pub hello: Value,
}

impl Sealed {
    pub fn new(code: &str, key: u8, name: &str) -> Self {
        Self { key: bk_link::crypto::b64u(&[key; 32]), code: code.to_owned(), hello: json!({"name": name, "platform": "ios", "kind": "phone"}) }
    }
}

impl bk_linkhost::pairing::JoinBox for Sealed {
    fn public_key(&self) -> &str {
        &self.key
    }

    fn open(&self, code: &str) -> Option<Value> {
        (code == self.code).then(|| self.hello.clone())
    }
}

impl World {
    /// The owner makes an invite for a number of uses (1, 5 or 25): its id and its code.
    pub async fn invite(&self, uses: u32) -> (String, String) {
        let invite = self.local("link.team.createInvite", vec![json!({"maxUses": uses})]).await.expect("an invite");
        (invite.text("id").expect("an id").to_owned(), invite.text("code").expect("a code").to_owned())
    }

    /// A phone with `key` joins with a code: the id of its request.
    pub fn ask(&self, code: &str, key: u8, name: &str) -> std::result::Result<String, bk_linkhost::pairing::Refusal> {
        let joined = self.link.join(&Sealed::new(code, key, name), "somewhere", true)?;
        Ok(joined.answer.text("requestId").expect("a request").to_owned())
    }

    /// The members of the team, the devices that belong to a member, and the uses the invites count.
    pub fn counts(&self) -> (usize, usize, f64) {
        let team = self.link.team_value();
        let devices = self.link.store.read(|data| data.devices.iter().filter(|device| device.filled("memberId").is_some()).count());
        (team.list("members").len(), devices, team.list("invites").iter().map(|invite| invite.number("uses").unwrap_or(0.0)).sum())
    }
}
